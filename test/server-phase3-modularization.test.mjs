import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { cpSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { createSecretStore, isSecretEnvelope } from '../src/secret-store.js'
import {
  PrepareCancelledError,
  connectionPrepareTarget,
  createConnectionsPrepareService,
  newConnectionPrepare,
  publicPrepare,
  sameConnectionTarget,
} from '../src/services/connections-prepare.js'
import {
  createEnvironmentsOrchestrator,
  errorText,
  presetsEqual,
  splitPluginSpec,
  withEnvironmentVersions,
} from '../src/services/environments-orchestrator.js'
import {
  createPluginsPacksService,
  decodeProcessOutput,
  describeFetchError,
  describePluginFailure,
  githubReleasePack,
  looksLikeLinkFailure,
  looksLikePeerFailure,
  packAssetOf,
  pruneDanglingLinks,
} from '../src/services/plugins-packs.js'
import { DESKTOP_ENHANCE_ID, DESKTOP_PLUGINS } from '../src/desktop-plugins.js'
import { isolateUserHome } from './isolated-home.mjs'

function makeQueue() {
  let chain = Promise.resolve()
  return (fn) => {
    const next = chain.then(fn, fn)
    chain = next.catch(() => {})
    return next
  }
}

test('secret-store: protectAsync / revealAsync 在 AES-GCM 模式下往返一致且与同步接口互操作', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-secret-p3-'))
  try {
    const keyFile = join(dir, 'connection-key')
    const store = createSecretStore({ keyFile, forceFileKey: true })
    assert.equal(store.backend, 'aes-gcm')
    assert.equal(await store.protectAsync(''), '')
    assert.equal(await store.revealAsync(''), '')

    // 并发首次加密（wx 独占写 + EEXIST 重读）必须共用同一把密钥且全部可解回原文
    const [c1, c2, c3] = await Promise.all([
      store.protectAsync('alpha-secret-1'),
      store.protectAsync('beta-secret-2'),
      store.protectAsync('中文口令-3'),
    ])
    for (const cipher of [c1, c2, c3]) assert.equal(isSecretEnvelope(cipher), true)
    assert.equal(await store.revealAsync(c1), 'alpha-secret-1')
    assert.equal(store.reveal(c2), 'beta-secret-2', '异步加密结果可由同步 reveal 解开')
    assert.equal(await store.revealAsync(c3), '中文口令-3')

    const syncCipher = store.protect('sync-to-async')
    assert.equal(await store.revealAsync(syncCipher), 'sync-to-async', '同步加密结果可由异步 revealAsync 解开')

    await assert.rejects(() => store.revealAsync('not-an-envelope'), /无法解密/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('secret-store: Windows 原生 DPAPI 异步加解密不阻塞事件循环且与同步接口互操作', { skip: process.platform !== 'win32' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-dpapi-p3-'))
  try {
    const store = createSecretStore({ keyFile: join(dir, 'unused-key'), forceFileKey: false })
    assert.equal(store.backend, 'dpapi')

    // 验证 protectAsync 期间事件循环仍可触发定时器（非阻塞）
    let ticks = 0
    const timer = setInterval(() => { ticks += 1 }, 10)
    let cipher = ''
    try {
      cipher = await store.protectAsync('dpapi-async-口令-!@#')
    } finally {
      clearInterval(timer)
    }
    assert.equal(isSecretEnvelope(cipher), true)
    assert.ok(ticks >= 1, `期望异步 DPAPI 期间事件循环持续推进，实际 ticks=${ticks}`)
    assert.equal(await store.revealAsync(cipher), 'dpapi-async-口令-!@#')
    assert.equal(store.reveal(cipher), 'dpapi-async-口令-!@#')

    const syncCipher = store.protect('sync-dpapi-value')
    assert.equal(await store.revealAsync(syncCipher), 'sync-dpapi-value')

    await assert.rejects(() => store.revealAsync('bad-prefix'), /格式无法识别/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('connections-prepare.js: 异步凭据加密、保存更新与准备状态机确认/取消流转', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-conn-p3-'))
  try {
    const secretStore = createSecretStore({ keyFile: join(dir, 'key'), forceFileKey: true })
    let protectAsyncCalls = 0
    let revealAsyncCalls = 0
    const trackedStore = {
      ...secretStore,
      protectAsync: async (plain) => {
        protectAsyncCalls += 1
        return secretStore.protectAsync(plain)
      },
      revealAsync: async (value) => {
        revealAsyncCalls += 1
        return secretStore.revealAsync(value)
      },
    }

    let storedSettings = { connections: [], launchPresets: [], sshPorts: {} }
    let connections = []
    let stoppedCoreIds = []
    let droppedShadowIds = []
    const events = []
    const testsMap = new Map()
    const runtimeMap = new Map()
    const preparesMap = new Map()
    const logsMap = new Map()

    let installedOnRemote = false
    const fakeCore = {
      appliedHome: '',
      backend: {
        hostKeyFingerprint: 'SHA256:abc123',
        resolveIdentity: async () => ({ user: 'alice', home: '/home/alice' }),
        exec: async () => ({ stdout: 'gpu-box\n' }),
      },
      inspectInstall: async () => ({ installed: installedOnRemote, root: '/home/alice/.dsh-x' }),
      install: async ({ onProgress, onLog }) => {
        onProgress?.({ percent: 50, label: '解压中' })
        onLog?.('installing core')
        installedOnRemote = true
      },
      start: async () => {},
      stop: async () => {},
      json: async () => ({ ok: true }),
    }

    const svc = createConnectionsPrepareService({
      getDataDir: () => dir,
      getAppVersion: () => '0.5.0',
      getConnections: () => connections,
      setConnections: (list) => { connections = list },
      setSshPorts: () => {},
      getWslSettings: () => ({ defaultDistro: 'Ubuntu' }),
      connectionTests: testsMap,
      connectionRuntime: runtimeMap,
      connectionPrepares: preparesMap,
      connectionLogs: logsMap,
      connectionSecretsStore: () => trackedStore,
      connectionSecretsForAsync: async (conn) => ({
        password: conn.passwordSecret ? await trackedStore.revealAsync(conn.passwordSecret) : '',
        passphrase: conn.passphraseSecret ? await trackedStore.revealAsync(conn.passphraseSecret) : '',
      }),
      loadSettings: async () => storedSettings,
      loadSettingsSync: () => storedSettings,
      saveSettings: async (patch) => { storedSettings = { ...storedSettings, ...patch } },
      dropRemoteShadowInstances: (conn) => droppedShadowIds.push(conn.id),
      stopSshRemoteCore: async (id) => stoppedCoreIds.push(id),
      liveInstanceList: () => [],
      resolveProxy: () => ({ url: '' }),
      getWslRemoteCore: () => fakeCore,
      getSshRemoteCore: () => fakeCore,
      rememberSshHostKey: async () => {},
      listWslDistros: async () => ({ available: true, distros: [{ name: 'Ubuntu' }] }),
      pickDistro: (name) => ({ name, missing: false }),
      createWslBackend: () => fakeCore.backend,
      testSshConnection: async () => ({ ok: true, hostKeyFingerprint: 'SHA256:abc123' }),
      resolveRemoteHome: (value, home) => value.replace(/^~/, home),
      emit: (name, payload) => events.push({ name, payload }),
      emitState: async () => {},
    })

    assert.equal(sameConnectionTarget({ kind: 'ssh', host: 'a', port: 22, username: 'u' }, { kind: 'ssh', host: 'a', port: 22, username: 'u' }), true)
    assert.equal(connectionPrepareTarget({ kind: 'ssh', host: 'a', port: 2222, username: 'u' }).label, 'u@a:2222')
    assert.equal(new PrepareCancelledError().name, 'PrepareCancelledError')

    // 1. 保存 SSH 连接走异步 protectAsync，不落明文
    const saved = await svc.saveConnectionFromBody({
      kind: 'ssh',
      name: 'GPU',
      host: '10.0.0.8',
      port: 22,
      username: 'alice',
      authType: 'password',
      password: 'top-secret-password',
    })
    assert.equal(protectAsyncCalls, 1)
    assert.equal(isSecretEnvelope(saved.passwordSecret), true)
    assert.ok(!saved.passwordSecret.includes('top-secret-password'))

    // 2. connectionSecretsFromBody 异步解密已保存密文
    const resolved = await svc.connectionSecretsFromBody({}, saved)
    assert.equal(revealAsyncCalls, 1)
    assert.equal(resolved.password, 'top-secret-password')

    // 3. 修改主机触发旧 core 与影子实例清理
    await svc.saveConnectionFromBody({ ...saved, host: '10.0.0.9' })
    assert.deepEqual(droppedShadowIds, [saved.id])
    assert.deepEqual(stoppedCoreIds, [saved.id])

    // 4. 准备状态机：等待安装确认 -> 确认 -> ready
    const session = newConnectionPrepare(saved)
    preparesMap.set(saved.id, session)
    const runPromise = svc.runConnectionPrepare(session, saved)
    for (let i = 0; i < 40 && session.status !== 'awaiting-install'; i += 1) {
      await new Promise((r) => setTimeout(r, 10))
    }
    assert.equal(session.status, 'awaiting-install')
    svc.confirmConnectionPrepare(saved.id)
    await runPromise
    assert.equal(session.status, 'ready')
    assert.equal(publicPrepare(session).hostname, 'gpu-box')
    assert.equal(svc.publicConnectionRuntime()[saved.id].status, 'online')
    assert.ok(events.some((e) => e.name === 'connection' && e.payload.status === 'ready'))

    // 5. 准备状态机取消流转
    installedOnRemote = false
    const session2 = newConnectionPrepare(saved)
    preparesMap.set(saved.id, session2)
    const runPromise2 = svc.runConnectionPrepare(session2, saved)
    for (let i = 0; i < 40 && session2.status !== 'awaiting-install'; i += 1) {
      await new Promise((r) => setTimeout(r, 10))
    }
    svc.cancelConnectionPrepare(saved.id)
    await runPromise2
    assert.equal(session2.status, 'cancelled')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('environments-orchestrator.js: 路由表、创建/加插件/删环境、knownHomes 过滤远端键与上游缓存', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-env-orch-p3-'))
  try {
    const appDir = join(dir, 'app')
    const defaultDshHome = join(dir, 'dsh-home')
    mkdirSync(appDir, { recursive: true })
    mkdirSync(defaultDshHome, { recursive: true })

    let githubCalls = 0
    const logs = []
    const orch = createEnvironmentsOrchestrator({
      appDir,
      getRoot: () => dir,
      getLang: () => 'zh',
      getProfileName: () => 'web',
      getPluginBusy: () => false,
      setPluginBusy: () => {},
      getSyncRunning: () => false,
      maintainingProfiles: new Set(),
      createWriteQueue: makeQueue,
      withLaunchPresetWrite: makeQueue(),
      defaultHome: () => defaultDshHome,
      homeDir: () => defaultDshHome,
      instanceList: () => [{ home: 'ssh://0123456789abcdef/home/u/.dsh' }, { home: 'wsl://Ubuntu/home/u/.dsh' }],
      launchScope: { getStore: () => null, run: (_s, fn) => fn() },
      launchIsRemote: () => false,
      binPath: () => join(dir, 'missing-bin'),
      profileDirOf: (p) => join(defaultDshHome, 'profiles', p),
      profileKey: (p) => `${defaultDshHome}\0${p}`,
      packDataDir: () => join(dir, 'pack-data'),
      packDataDirFor: () => join(dir, 'pack-data'),
      loadConfig: async () => ({ versions: [] }),
      listedVersions: () => [],
      resolvePresetVersion: () => '0.2.1',
      unmatchedInstances: () => [],
      assertEntriesApart: () => {},
      stopInstancesOrphanedBy: async () => {},
      waitExit: async () => true,
      fetchRemote: async () => ({ versions: [] }),
      emitState: async () => {},
      pushLog: (line) => logs.push(line),
      loadSettings: async () => ({ launchPresets: [], dshHomes: [], pluginMarketSources: [] }),
      loadSettingsSync: () => ({ launchPresets: [], dshHomes: [], pluginMarketSources: [], lang: 'zh' }),
      saveSettings: async () => {},
      openPackSource: async () => { throw new Error('unused') },
      prunePackInbox: async () => {},
      marketEntries: async () => ({ entries: [] }),
      githubJson: async () => {
        githubCalls += 1
        return [{ tag_name: 'v1.0.0', assets: [] }]
      },
      packAssetOf: () => null,
      install: async () => {},
      runPluginCommand: async () => {},
      runProfileInstall: async () => {},
      editProfile: async (_p, fn) => fn(),
      withIdleProfile: async (_p, fn) => fn(),
      profileBusyReason: () => '',
      listProfiles: () => ['web'],
      snapshotProfileConfig: async () => {},
      pickDirectory: async () => '',
      pickPackFile: async () => '',
      listPackage: async (name) => ({ versions: ['1.2.3', '1.0.0'], tags: { latest: '1.2.3' }, name }),
    })

    // 纯工具导出检查
    assert.deepEqual(splitPluginSpec('@scope/pkg@^1.0.0'), { name: '@scope/pkg', spec: '^1.0.0' })
    assert.equal(errorText(new Error('boom')), 'boom')
    assert.equal(presetsEqual([{ id: 'a' }], [{ id: 'a' }]), true)
    const synced = withEnvironmentVersions(
      [{ id: 'p1', version: 'auto', environment: 'env1' }],
      new Map([['env1', { id: 'env1', base: { dshVersion: '0.2.5', dependencies: {}, bundles: [] }, delta: { dshVersion: null, dependencies: {}, bundlesAdded: [], removed: [] }, updateChannel: 'official' }]]),
    )
    assert.equal(synced[0].version, '0.2.5')

    // 17 条环境路由全部齐备
    assert.equal(Object.keys(orch.ENVIRONMENT_ROUTES).length, 17)
    assert.equal(typeof orch.ENVIRONMENT_ROUTES['/api/environments/plugins/versions'], 'function')
    assert.equal(typeof orch.ENVIRONMENT_ROUTES['/api/environments/plugins/version'], 'function')
    assert.equal(typeof orch.ENVIRONMENT_ROUTES['/api/environments/create'], 'function')
    assert.equal(typeof orch.ENVIRONMENT_ROUTES['/api/environments/history/restore'], 'function')

    // knownHomes 过滤掉 wsl:// 和 ssh:// 远端合成键
    const homes = orch.knownHomes({ dshHomes: [defaultDshHome], launchPresets: [] })
    assert.deepEqual(homes, [defaultDshHome])

    // 创建环境 -> 添加 npm 插件（按 registry 钉精确版本） -> 列表包含 -> 删除
    const created = await orch.createEnvironmentNow({ name: '研发实例', dshVersion: '0.2.5' })
    assert.equal(created.ok, true)
    const envId = created.environment.id

    const added = await orch.addEnvironmentPluginNow(envId, 'demo-plugin@^1.0.0')
    assert.equal(added.ok, true)
    assert.equal(added.plugin.spec, '1.2.3')

    const payload = await orch.environmentsPayload()
    const item = payload.environments.find((e) => e.id === envId)
    assert.ok(item)
    assert.equal(item.plugins.some((p) => p.name === 'demo-plugin' && p.spec === '1.2.3'), true)

    await orch.removeEnvironmentNow(envId)
    assert.equal(orch.environmentStore().get(envId), null)

    // upstreamReleases 缓存命中与 force 刷新
    const r1 = await orch.upstreamReleases('owner/repo')
    const r2 = await orch.upstreamReleases('owner/repo')
    assert.equal(r1.length, 1)
    assert.equal(r2.length, 1)
    assert.equal(githubCalls, 1)
    await orch.upstreamReleases('owner/repo', { force: true })
    assert.equal(githubCalls, 2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('plugins-packs.js: 纯函数、downloadToFile SHA-256 校验、市场缓存与 inbox 过期清理', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-pp-p3-'))
  try {
    // 纯函数断言
    assert.match(describePluginFailure('pnpm is not recognized', '安装', 1), /找不到 pnpm/)
    assert.match(
      describePluginFailure('Plugin foo is incompatible with dsh 0.1.9: peerDependencies {"@deepseek-ai/core":"^0.2.0"}', '安装', 1),
      /foo 与当前使用的 DSH 0\.1\.9 不兼容/,
    )
    assert.equal(decodeProcessOutput(Buffer.from('正常UTF8文本'), 'win32'), '正常UTF8文本')
    assert.equal(looksLikePeerFailure('ERR_PNPM_PEER_DEP missing'), true)
    assert.equal(looksLikePeerFailure('Plugin x is incompatible with dsh 0.2.0'), false)
    assert.equal(looksLikeLinkFailure('UNKNOWN: unknown error, open node_modules/foo/package.json'), true)
    assert.equal(pruneDanglingLinks(join(dir, 'nonexistent')), 0)
    assert.match(describeFetchError({ cause: { code: 'ENOTFOUND' } }, 'https://example.com/a'), /DNS/)
    assert.match(
      describeFetchError({ proxyError: { cause: { code: 'ECONNREFUSED' } }, proxyUrl: 'http://127.0.0.1:7890' }, 'https://example.com'),
      /走代理没通/,
    )
    assert.equal(packAssetOf({ assets: [{ name: 'a.zip' }, { name: 'b.dspack' }] })?.name, 'b.dspack')
    assert.equal(githubReleasePack('o/r', { tag_name: 'v2', assets: [{ name: 'p.dspack', browser_download_url: 'https://x/p.dspack', size: 12 }] }, 'o/r').version, 'v2')

    // 服务实例隔离测试
    const dataDir = join(dir, 'data')
    const home = join(dir, 'home')
    const webDir = join(home, 'profiles', 'web')
    mkdirSync(webDir, { recursive: true })
    const desktopPkg = DESKTOP_PLUGINS[0].name
    writeFileSync(join(webDir, 'package.json'), JSON.stringify({
      name: 'web',
      dependencies: { [desktopPkg]: '0.1.0', 'custom-plug': '1.0.0' },
      dsh: { profile: { bundles: [desktopPkg, 'custom-plug'] } },
    }))

    let marketFetches = 0
    const payloadBytes = Buffer.from('hello-pack-archive-content')
    const payloadSha = createHash('sha256').update(payloadBytes).digest('hex')

    const svc = createPluginsPacksService({
      root: dir,
      getDataDir: () => dataDir,
      homeDir: () => home,
      defaultHome: () => home,
      profileDirOf: (p) => join(home, 'profiles', p),
      listProfiles: () => ['web'],
      packDataDir: () => join(dataDir, 'packs'),
      loadSettingsSync: () => ({ launchPresets: [] }),
      loadConfig: async () => ({ versions: [] }),
      saveConfig: async () => {},
      listedVersions: () => [],
      resolvePresetVersion: () => '',
      liveInstanceList: () => [],
      profileDependencies: () => ({}),
      ensureProfileNpmrc: async () => {},
      ensureProfileAlias: (p) => p,
      preferredPnpmDir: async () => '',
      binPath: () => join(dir, 'missing'),
      versionDir: (v) => join(dataDir, 'versions', v),
      dshEnv: () => ({}),
      spawnDsh: () => { throw new Error('unused') },
      safeVersion: (v) => v,
      safeSpec: (s) => s,
      pruneVersions: async () => {},
      fetchPackCandidate: async () => ({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-length': String(payloadBytes.length) }),
        body: (async function* () { yield payloadBytes })(),
      }),
      netFetch: async () => {
        marketFetches += 1
        return {
          ok: true,
          status: 200,
          json: async () => ({
            generatedAt: '2026-12-04T00:00:00Z',
            modpacks: [{ id: 'u.demo', name: 'demo', version: '1.0.0', downloadUrl: 'https://example.com/demo.dspack' }],
          }),
        }
      },
    })

    // packsPayload 合成桌面增强分组 + packPluginSelection 正确选出桌面增强与其它插件
    const packs = svc.packsPayload()
    assert.equal(packs.packs.length, 1)
    assert.equal(packs.packs[0].records.some((r) => r.name === DESKTOP_ENHANCE_ID && r.synthetic === true), true)
    const plugins = packs.packs[0].plugins
    const desktopSel = svc.packPluginSelection('web', plugins, { pack: DESKTOP_ENHANCE_ID })
    assert.deepEqual(desktopSel.names, [desktopPkg])
    const otherSel = svc.packPluginSelection('web', plugins, { group: 'other' })
    assert.equal(otherSel.names.includes('custom-plug'), true)

    // downloadToFile: 正确 sha256 通过，错误 sha256 拒绝
    const dest = join(dir, 'out', 'pack.dspack')
    const dl = await svc.downloadToFile('https://example.com/pack.dspack', dest, { sha256: payloadSha })
    assert.equal(dl.bytes, payloadBytes.length)
    assert.deepEqual(readFileSync(dest), payloadBytes)
    await assert.rejects(
      () => svc.downloadToFile('https://example.com/pack.dspack', dest, { sha256: '0'.repeat(64) }),
      /校验对不上/,
    )

    // marketEntries 缓存命中与 force 刷新
    const m1 = await svc.marketEntries()
    const m2 = await svc.marketEntries()
    assert.equal(m1.entries.length, 1)
    assert.equal(m2.entries[0].name, 'demo')
    assert.equal(marketFetches, 1)
    await svc.marketEntries({ force: true })
    assert.equal(marketFetches, 2)

    // prunePackInbox 清掉过期目录，保留新目录
    const oldBox = join(svc.packInboxDir(), 'expired-token')
    const freshBox = join(svc.packInboxDir(), 'fresh-token')
    mkdirSync(oldBox, { recursive: true })
    mkdirSync(freshBox, { recursive: true })
    const past = new Date(Date.now() - 8 * 60 * 60 * 1000)
    utimesSync(oldBox, past, past)
    await svc.prunePackInbox()
    assert.equal(existsSync(oldBox), false)
    assert.equal(existsSync(freshBox), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('server.js: 首屏按语言动态剥离 /i18n-en.js（zh 不下发，en 保留）', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-i18n-strip-p3-'))
  const installDir = join(root, 'install')
  const app = isolateUserHome(join(root, 'user'))
  const savedPort = process.env.PORT
  let serverMod = null
  try {
    mkdirSync(installDir, { recursive: true })
    mkdirSync(app, { recursive: true })
    for (const file of readdirSync(new URL('../src', import.meta.url))) {
      if (/\.(js|mjs|cjs)$/.test(file)) copyFileSync(new URL(`../src/${file}`, import.meta.url), join(installDir, file))
    }
    for (const dir of ['compat', 'routes', 'services']) {
      cpSync(new URL(`../src/${dir}`, import.meta.url), join(installDir, dir), { recursive: true })
    }
    copyFileSync(new URL('../package.json', import.meta.url), join(installDir, 'package.json'))
    mkdirSync(join(installDir, 'public'))
    copyFileSync(new URL('../src/public/index.html', import.meta.url), join(installDir, 'public', 'index.html'))

    writeFileSync(join(app, 'settings.json'), JSON.stringify({
      dataDir: join(root, 'data'),
      dshHome: join(root, 'home'),
      seedMarket: false,
      lang: 'zh',
    }))

    process.env.PORT = String(await new Promise((resolve) => {
      const probe = createServer().listen(0, '127.0.0.1', () => {
        const { port } = probe.address()
        probe.close(() => resolve(port))
      })
    }))

    serverMod = await import(pathToFileURL(join(installDir, 'server.js')))
    const origin = await serverMod.startServer()

    const fetchIndex = async () => {
      const exchange = await fetch(serverMod.managerUrlWithToken(), { redirect: 'manual' })
      const cookie = String(exchange.headers.get('set-cookie') || '').split(';')[0]
      assert.match(cookie, /^dsh-x-manager-/)
      return (await fetch(origin, { headers: { cookie } })).text()
    }

    // 1. 中文首屏应剥离 <script src="/i18n-en.js...">
    const zhHtml = await fetchIndex()
    assert.match(zhHtml, /data-lang="zh"/)
    assert.doesNotMatch(zhHtml, /<script\b[^>]*src="\/i18n-en\.js/i, '中文首屏不应下发静态 i18n-en.js 标签')

    // 2. 切到英文后应保留 <script src="/i18n-en.js...">
    const toEn = await fetch(`${origin}/api/settings`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ lang: 'en' }),
    })
    assert.equal(toEn.status, 200)
    const enHtml = await fetchIndex()
    assert.match(enHtml, /data-lang="en"/)
    assert.match(enHtml, /<script\b[^>]*src="\/i18n-en\.js/i, '英文首屏应保留静态 i18n-en.js 标签')

    // 3. 切回中文后再次剥离
    const toZh = await fetch(`${origin}/api/settings`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ lang: 'zh' }),
    })
    assert.equal(toZh.status, 200)
    const zhAgain = await fetchIndex()
    assert.match(zhAgain, /data-lang="zh"/)
    assert.doesNotMatch(zhAgain, /<script\b[^>]*src="\/i18n-en\.js/i)
  } finally {
    if (serverMod) await serverMod.stopAll()
    if (savedPort === undefined) delete process.env.PORT
    else process.env.PORT = savedPort
    rmSync(root, { recursive: true, force: true })
  }
})
