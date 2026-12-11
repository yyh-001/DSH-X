import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createServer as createHttpServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'

import { dispatchRoutes, HttpError, matchRoute, readJson, send, sendJson } from '../src/routes/http.js'
import {
  createSessionsRouter,
  executeSessionBatch,
  parseSshHomeKey,
  partitionSessionItemsByTarget,
  sshHomeKey,
} from '../src/routes/sessions.js'
import {
  createRuntimeEnvService,
  findSystemNode,
  manualDshHomeCommand,
  manualDshHomeMessage,
  manualPathCommand,
  manualPathMessage,
  orderRuntimePaths,
  parseNodeRange,
  pathWithEntry,
  profileStoreVersion,
  withVersionBin,
} from '../src/services/runtime-env.js'
import {
  createSelfUpdateService,
  isNewer,
  latestRemoteFor,
  macSignatureAllowsIncremental,
  parseNotes,
  parseReleaseAtom,
} from '../src/services/self-update.js'
import {
  createProfilesService,
  initializedProfiles,
  rebaseLocalDeps,
  TEMPLATE_PROFILES,
} from '../src/services/profiles.js'
import { WslRemoteCore } from '../src/remote-core.js'
import { SshRemoteCore } from '../src/ssh-core.js'

const root = mkdtempSync(join(tmpdir(), 'dsh-modularization-'))
test.after(() => rmSync(root, { recursive: true, force: true }))

function makeMockRes() {
  const res = {
    statusCode: 0,
    headers: {},
    body: Buffer.alloc(0),
    writeHead(status, headers = {}) {
      this.statusCode = status
      this.headers = { ...headers }
    },
    end(payload = Buffer.alloc(0)) {
      this.body = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload))
    },
    json() {
      return JSON.parse(this.body.toString('utf8'))
    },
  }
  return res
}

test('routes/http: HttpError、send/sendJson keep-alive 策略、readJson 上限校验与 dispatchRoutes', async () => {
  const err = new HttpError(413, 'too big', { code: 'LIMIT' })
  assert.equal(err.statusCode, 413)
  assert.equal(err.code, 'LIMIT')

  const okRes = makeMockRes()
  sendJson(okRes, 200, { ok: true })
  assert.equal(okRes.statusCode, 200)
  assert.equal(okRes.headers.connection, undefined)
  assert.deepEqual(okRes.json(), { ok: true })

  const deniedRes = makeMockRes()
  send(deniedRes, 401, { error: 'no' })
  assert.equal(deniedRes.headers.connection, 'close')

  const shutdownRes = makeMockRes()
  sendJson(shutdownRes, 200, { ok: true }, {}, { shuttingDown: true })
  assert.equal(shutdownRes.headers.connection, 'close')

  assert.deepEqual(await readJson(Readable.from([])), {})
  assert.deepEqual(await readJson(Readable.from([Buffer.from('{"a":1}')])), { a: 1 })
  await assert.rejects(() => readJson(Readable.from([Buffer.from('{bad')])), (e) => e instanceof HttpError && e.statusCode === 400)
  await assert.rejects(
    () => readJson(Readable.from([Buffer.from('1234567890')]), { maxBytes: 4, tooLargeMessage: '超过限制' }),
    (e) => e instanceof HttpError && e.statusCode === 413 && e.message === '超过限制',
  )

  assert.equal(matchRoute({ method: 'GET', path: '/a' }, 'GET', '/a'), true)
  assert.equal(matchRoute({ method: ['GET', 'POST'], path: /^\/api\/x/ }, 'POST', '/api/xy'), true)
  assert.equal(matchRoute({ method: 'POST', path: '/a' }, 'GET', '/a'), false)

  const seen = []
  const routes = [
    { method: 'GET', path: '/api/ping', handle: () => seen.push('ping') },
    { method: 'POST', match: (p) => p.startsWith('/api/item/'), handle: ({ url }) => seen.push(url.pathname) },
  ]
  assert.equal(await dispatchRoutes(routes, { req: { method: 'GET' }, url: new URL('http://127.0.0.1/api/ping') }), true)
  assert.equal(await dispatchRoutes(routes, { req: { method: 'POST' }, url: new URL('http://127.0.0.1/api/item/9') }), true)
  assert.equal(await dispatchRoutes(routes, { req: { method: 'DELETE' }, url: new URL('http://127.0.0.1/api/none') }), false)
  assert.deepEqual(seen, ['ping', '/api/item/9'])
})

test('routes/sessions: 独立路由单元测试（本地+远端汇总、远端 404 降级、混合批量路由）', async () => {
  const connId = '0123456789abcdef'
  const sshKey = sshHomeKey(connId, '~/.dsh')
  assert.deepEqual(parseSshHomeKey(sshKey), { connectionId: connId, home: '~/.dsh' })
  assert.equal(parseSshHomeKey('ssh://bad-id/~%2F.dsh'), null)

  const localHome = join(root, 'sessions-local-home')
  mkdirSync(join(localHome, 'sessions'), { recursive: true })
  mkdirSync(join(localHome, 'storages'), { recursive: true })
  writeFileSync(join(localHome, 'storages', 'workspace.json'), JSON.stringify({
    unit: { name: 'workspace', version: 2 },
    global: { initialized: true, workspaceIds: [], archivedSessionIds: [], pinnedSessionIds: [] },
    tables: { workspaces: {} },
  }))

  const remoteCalls = []
  const fakeSshCore = {
    async requestPayload(path, options) {
      remoteCalls.push({ path, method: options?.method || 'GET', body: options?.body ? JSON.parse(options.body) : null })
      if (path === '/api/sessions') {
        return {
          status: 200,
          ok: true,
          contentType: 'application/json',
          headers: {},
          text: JSON.stringify({
            homes: [{ home: '/home/dev/.dsh' }],
            sessions: [{ sessionId: 'rem-1', home: '/home/dev/.dsh', bytes: 512, archived: false, isSubagent: false }],
            workspaces: [{ workspaceId: 'ws-1', home: '/home/dev/.dsh' }],
          }),
        }
      }
      if (path === '/api/sessions/state') {
        return {
          status: 200,
          ok: true,
          contentType: 'application/json',
          headers: {},
          text: JSON.stringify({
            succeeded: [{ home: '/home/dev/.dsh', sessionId: 'rem-1' }],
            skipped: [],
            failed: [],
            reasons: {},
          }),
        }
      }
      return { status: 404, ok: false, contentType: 'application/json', headers: {}, text: '{}' }
    },
  }

  const samePath = (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase()
  const router = createSessionsRouter({
    send,
    fileManager: { samePath, pathKey: (p) => String(p || '').toLowerCase(), revealPath: async () => {} },
    loadSettings: async () => ({
      dshHomeNames: {},
      launchPresets: [],
      connections: [{ id: connId, kind: 'ssh', name: 'ProdBox', host: '10.0.0.2', port: 22, username: 'dev' }],
      remoteDshHomes: [{ id: '1111222233334444', kind: 'ssh', connectionId: connId, remoteHome: '~/.dsh', name: 'Prod DSH' }],
    }),
    loadConfig: async () => ({ versions: [] }),
    knownHomes: () => [localHome],
    defaultHome: () => localHome,
    getProfileName: () => 'web',
    getWslSettings: () => ({ defaultDistro: '', defaultHome: '~/.dsh' }),
    getConnectionRuntime: () => new Map([[connId, { status: 'online' }]]),
    environmentStore: () => ({ list: () => [] }),
    instanceList: () => [],
    listProfiles: () => ['web'],
    remoteCoreForSsh: async () => ({ core: fakeSshCore, home: '/home/dev/.dsh' }),
    remoteCoreForTarget: async () => { throw new Error('unused') },
    presetScope: () => ({}),
    resolvePresetVersion: () => '',
    launchScope: { run: (_s, fn) => fn() },
    start: async () => ({}),
    stop: async () => {},
    openLocalUrl: async () => {},
    pushLog: () => {},
  })

  // GET /api/sessions 同时列出本机与远端已登记目录
  const listRes = makeMockRes()
  const handledList = await router.handle({
    req: { method: 'GET' },
    res: listRes,
    url: new URL('http://127.0.0.1/api/sessions'),
    body: {},
  })
  assert.equal(handledList, true)
  assert.equal(listRes.statusCode, 200)
  const listed = listRes.json()
  assert.equal(listed.homes.some((h) => samePath(h.home, localHome) && h.deviceKind === 'local'), true)
  assert.equal(listed.homes.some((h) => h.home === sshKey && h.label === 'Prod DSH'), true)

  // GET /api/sessions/remote 走 requestPayload 并把远端条目映射到合成键
  const remRes = makeMockRes()
  await router.handle({
    req: { method: 'GET' },
    res: remRes,
    url: new URL(`http://127.0.0.1/api/sessions/remote?home=${encodeURIComponent(sshKey)}`),
    body: {},
  })
  assert.equal(remRes.statusCode, 200)
  const remData = remRes.json()
  assert.equal(remData.unsupported, false)
  assert.equal(remData.sessions[0].home, sshKey)
  assert.equal(remData.sessions[0].remoteRawHome, '/home/dev/.dsh')

  // POST /api/sessions/state 混合本机与远端批量拆组并合并
  const stateRes = makeMockRes()
  await router.handle({
    req: { method: 'POST' },
    res: stateRes,
    url: new URL('http://127.0.0.1/api/sessions/state'),
    body: {
      action: 'archive',
      items: [
        { home: localHome, sessionId: 'loc-1' },
        { home: sshKey, sessionId: 'rem-1', remoteRawHome: '/home/dev/.dsh' },
      ],
    },
  })
  assert.equal(stateRes.statusCode, 200)
  const stateData = stateRes.json()
  assert.equal(stateData.succeeded.length, 2)
  assert.equal(stateData.succeeded.some((item) => item.sessionId === 'rem-1' && item.home === sshKey), true)

  // 纯函数校验 partitionSessionItemsByTarget / executeSessionBatch 保持可独立调用
  const parts = partitionSessionItemsByTarget([{ home: localHome, sessionId: 'a' }, { home: sshKey, sessionId: 'b' }])
  assert.equal(parts.localItems.length, 1)
  assert.equal(parts.remoteGroups.get(sshKey).length, 1)
  const batch = await executeSessionBatch({
    kind: 'state',
    items: [{ home: sshKey, sessionId: 'b' }],
    runLocal: async () => ({ succeeded: [], skipped: [], failed: [], reasons: {} }),
    runRemote: async () => ({ entry: { home: sshKey }, data: { succeeded: [{ home: '/raw', sessionId: 'b' }], skipped: [], failed: [], reasons: {} } }),
  })
  assert.equal(batch.succeeded[0].home, sshKey)
})

test('services/runtime-env: 纯函数与隔离工厂单测（PATH 排序、store 缓存驱逐、shim、非 Windows 手动提示）', async () => {
  const ordered = orderRuntimePaths(
    ['/usr/bin', '/tools/pnpm', '/tools/node'],
    '/bundled/node',
    '',
    (dir, name) => (dir === '/tools/pnpm' && name === 'pnpm') || (dir === '/tools/node' && name === 'node'),
  )
  assert.deepEqual(ordered.slice(0, 3), ['/tools/pnpm', '/tools/node', '/bundled/node'])

  const yamlDir = join(root, 'store-yaml')
  mkdirSync(join(yamlDir, 'node_modules'), { recursive: true })
  writeFileSync(join(yamlDir, 'node_modules', '.modules.yaml'), 'storeDir: C:\\Users\\me\\.pnpm-store\\v3\n')
  assert.equal(profileStoreVersion(yamlDir), 'v3')

  const jsonDir = join(root, 'store-json')
  mkdirSync(join(jsonDir, 'node_modules'), { recursive: true })
  writeFileSync(join(jsonDir, 'node_modules', '.modules.yaml'), '"storeDir": "C:\\\\pnpm\\\\v11"\n')
  assert.equal(profileStoreVersion(jsonDir), 'v11')

  assert.equal(pathWithEntry(['/a', '/b'].join(delimiter), '/c', true).endsWith('/c'), true)
  assert.equal(pathWithEntry(['/a', '/c', '/b'].join(delimiter), '/c', false).includes('/c'), false)
  assert.match(manualPathCommand("/tmp/a'b"), /a'\\''b/)
  assert.match(manualPathMessage(true, '/tmp/bin'), /手动添加/)
  assert.equal(manualDshHomeCommand(''), 'unset DSH_HOME')
  assert.match(manualDshHomeMessage('/tmp/dsh'), /export DSH_HOME=/)
  assert.equal(parseNodeRange('>=22.12.0'), '22.12.0')
  assert.equal(parseNodeRange('^24.22.3 || >=26.13.1'), '24.22.3')
  assert.equal(parseNodeRange('~22.0.0'), '')

  assert.equal(findSystemNode('', {
    platform: 'linux',
    env: { PATH: '/opt/a:/opt/b' },
    exists: (p) => p === join('/opt/b', 'node'),
  }), join('/opt/b', 'node'))

  const existingBin = join(root, 'existing-bin')
  mkdirSync(existingBin, { recursive: true })
  assert.ok(withVersionBin('/usr/bin', existingBin).includes(existingBin))

  let probeAttempts = 0
  const fakeBin = join(root, 'fake-dsh-bin.js')
  writeFileSync(fakeBin, '// bin\n')
  const runtimeSvc = createRuntimeEnvService({
    root,
    appDir: join(root, 'app'),
    isWindows: false,
    inElectron: true,
    runtimeNode: '/fake/electron',
    runtimeNodeEnv: { ELECTRON_RUN_AS_NODE: '1' },
    getDataDir: () => join(root, 'data'),
    getPort: () => 4321,
    getProfileName: () => 'dev',
    getHost: () => ({ desktop: {} }),
    homeDir: () => join(root, 'home'),
    binPath: () => fakeBin,
    loadSettingsSync: () => ({ pluginMarketSources: ['https://example.com/index.json'] }),
    currentRegistry: () => 'https://registry.example.test',
    proxyEnv: () => ({ HTTP_PROXY: 'http://127.0.0.1:7890' }),
    execFile: (_cmd, _args, _opts, cb) => {
      probeAttempts += 1
      if (probeAttempts === 1) cb(new Error('transient'), '')
      else cb(null, '/store/v10\n')
    },
    spawnSync: (_file, args) => ({ status: 0, stdout: args[0] === '--version' ? 'v22.19.0\n' : '' }),
  })

  const env = runtimeSvc.dshEnv('0.2.1')
  assert.equal(env.DSH_X_MANAGER_URL, 'http://127.0.0.1:4321')
  assert.equal(env.DSH_X_DESKTOP, '1')
  assert.equal('DSH_X_COMPUTER_USE' in env, false)
  assert.equal(env.npm_config_registry, 'https://registry.example.test')
  assert.equal(env.HTTP_PROXY, 'http://127.0.0.1:7890')

  // 第一次失败不缓存，第二次成功命中 v10，第三次命中缓存不再探测
  assert.equal(await runtimeSvc.pnpmStoreVersion(root), '')
  assert.equal(await runtimeSvc.pnpmStoreVersion(root), 'v10')
  assert.equal(await runtimeSvc.pnpmStoreVersion(root), 'v10')
  assert.equal(probeAttempts, 2)

  const shimDir = runtimeSvc.writeDshShims('0.2.1')
  assert.equal(existsSync(join(shimDir, 'dsh.cmd')), true)
  assert.match(readFileSync(join(shimDir, 'dsh.cmd'), 'utf8'), /ELECTRON_RUN_AS_NODE=1/)
  assert.equal(runtimeSvc.applySystemPath(true).ok, false)
  assert.equal(runtimeSvc.applyUserDshHome(join(root, 'home')).mode, 'manual')
  assert.equal(runtimeSvc.nodeVersionOf('/fake/node'), '22.19.0')
  runtimeSvc.clearNodeVersionCache()
})

test('services/self-update: 纯函数、核心更新检查/并发去重下载与 Atom 更新日志解析', async () => {
  assert.deepEqual(macSignatureAllowsIncremental('Signature=adhoc'), { ok: true, identity: '-' })
  assert.equal(macSignatureAllowsIncremental('Authority=Developer ID').ok, false)
  assert.equal(latestRemoteFor({ tags: { latest: '0.2.0', alpha: '0.2.1-alpha.2' }, versions: ['0.1.9', '0.2.1-alpha.1'] }), '0.2.1-alpha.2')
  assert.equal(isNewer('0.2.1', '0.2.0'), true)
  assert.equal(isNewer('0.2.0', '0.2.0'), false)

  const parsedBlocks = parseNotes('<h2>新增</h2><ul><li>特性 <b>A</b></li></ul><p>说明</p>')
  assert.deepEqual(parsedBlocks, [
    { type: 'h', text: '新增' },
    { type: 'li', text: '特性 A' },
    { type: 'p', text: '说明' },
  ])

  const atomXml = `
    <feed>
      <entry>
        <title>DSH-X v0.5.0</title>
        <link rel="alternate" href="https://github.com/yyh-001/DSH-X/releases/tag/v0.5.0" />
        <updated>2026-12-01T00:00:00Z</updated>
        <content>&lt;p&gt;中文 | English&lt;/p&gt;&lt;h2&gt;新增功能&lt;/h2&gt;&lt;ul&gt;&lt;li&gt;模块化拆分&lt;/li&gt;&lt;/ul&gt;&lt;a id="user-content-en"&gt;&lt;/a&gt;&lt;h2&gt;Features&lt;/h2&gt;&lt;p&gt;English only&lt;/p&gt;</content>
      </entry>
    </feed>
  `
  assert.equal(parseReleaseAtom(atomXml).length, 1)

  let downloadCalls = 0
  let skippedSaved = null
  const updateSvc = createSelfUpdateService({
    root,
    appDir: join(root, 'upd-app'),
    appVersion: '0.4.0',
    shellVersion: '0.4.0',
    packaged: true,
    isWindows: true,
    isMac: false,
    isLinux: false,
    electronVersion: '44.0.0',
    isSplitCore: () => true,
    listPackage: async () => ({ tags: { latest: '0.3.0' }, versions: ['0.3.0'] }),
    loadConfig: async () => ({ versions: ['0.2.0'] }),
    loadSettings: async () => ({ launchPresets: [], skippedUpdate: {} }),
    saveSettings: async (patch) => { skippedSaved = patch; return patch },
    channelPlans: () => ({
      official: { channel: 'official', installed: ['0.2.0'], latest: '0.3.0' },
      rc: { channel: 'rc', installed: ['0.2.0'], latest: '0.3.0' },
      alpha: { channel: 'alpha', installed: ['0.2.0'], latest: '0.3.0' },
    }),
    checkCoreUpdate: async () => ({
      available: true,
      latest: '0.5.0',
      release: { electron: '44.0.0', tarball: 'https://example.test/core.tgz', integrity: 'sha512-x', shasum: 'abc' },
    }),
    downloadCoreTarball: async (_url, dest) => {
      downloadCalls += 1
      await new Promise((r) => setTimeout(r, 20))
      writeFileSync(dest, 'fake-tarball')
      return { bytes: 1024 }
    },
    extractCoreTarball: (_tarball, staging) => {
      mkdirSync(staging, { recursive: true })
      return { version: '0.5.0' }
    },
    stagingExists: (dir) => existsSync(dir),
    fetchFeed: async () => ({ ok: true, status: 200, text: async () => atomXml }),
  })

  const appCheck = await updateSvc.checkAppUpdate({ force: true })
  assert.equal(appCheck.available, true)
  assert.equal(appCheck.version, '0.5.0')

  // 并发触发 downloadAppUpdateDedup 必须合并为一次底层下载
  const [d1, d2] = await Promise.all([updateSvc.downloadAppUpdateDedup(), updateSvc.downloadAppUpdateDedup()])
  assert.equal(downloadCalls, 1)
  assert.equal(d1.version, '0.5.0')
  assert.equal(d2.version, '0.5.0')
  assert.equal(updateSvc.statusSummary().appStaged, '0.5.0')

  // pendingUpdate 识别出 dsh 有更新，skipPendingUpdate 过滤非法版本号
  const pending = await updateSvc.pendingUpdate()
  assert.deepEqual(pending?.dsh, { current: '0.2.0', latest: '0.3.0' })
  await updateSvc.skipPendingUpdate({ dsh: '0.3.0', self: '../bad' })
  assert.deepEqual(skippedSaved, { skippedUpdate: { dsh: '0.3.0' } })

  // Atom 更新日志解析剔除英文段与语言导航行
  const notes = await updateSvc.releaseNotes('self', '0.5.0')
  assert.equal(notes.found, true)
  assert.deepEqual(notes.blocks, [
    { type: 'h', text: '新增功能' },
    { type: 'li', text: '模块化拆分' },
  ])
})

test('services/profiles: 列举、创建/复制重定向本地依赖、重命名与落盘失败回滚', async () => {
  assert.ok(TEMPLATE_PROFILES.includes('web'))
  const home = join(root, 'profiles-home')
  const profilesRoot = join(home, 'profiles')
  const srcProfile = join(profilesRoot, 'alpha')
  mkdirSync(join(srcProfile, 'local-pkg'), { recursive: true })
  writeFileSync(join(srcProfile, 'package.json'), JSON.stringify({
    name: 'dsh-profile-alpha',
    private: true,
    dependencies: {
      'internal-plugin': 'file:./local-pkg',
      'external-plugin': `link:${join(root, 'shared-ext')}`,
    },
  }, null, 2))

  assert.deepEqual(initializedProfiles(profilesRoot), ['alpha'])

  const manifestSample = { dependencies: { a: 'file:./sub', b: `file:${join(root, 'outside')}` } }
  assert.equal(rebaseLocalDeps(manifestSample, srcProfile, join(profilesRoot, 'beta')), true)
  assert.equal(manifestSample.dependencies.a, `file:${join(profilesRoot, 'beta', 'sub').replaceAll('\\', '/')}`)
  assert.equal(manifestSample.dependencies.b, `file:${join(root, 'outside').replaceAll('\\', '/')}`)

  let activeProfile = 'alpha'
  let failNextSave = false
  const installCalls = []
  const profilesSvc = createProfilesService({
    getProfileName: () => activeProfile,
    setProfileName: (v) => { activeProfile = v },
    homeDir: () => home,
    defaultHome: () => home,
    packDataDir: () => join(root, 'pack-data'),
    saveSettings: async (fn) => {
      if (failNextSave) throw new Error('simulated save failure')
      const patch = fn({ profile: activeProfile, launchPresets: [], instancePorts: {}, environmentPorts: {}, autoPorts: {} })
      return { profile: patch.profile || activeProfile, instancePorts: {}, environmentPorts: {}, autoPorts: {} }
    },
    runProfileInstall: async (_ver, opts) => { installCalls.push(opts.profile) },
    pluginCommandVersion: async () => '0.2.0',
  })

  assert.deepEqual(profilesSvc.listProfiles(), ['alpha'])

  // 复制配置：自动 rebase 本地依赖并触发依赖安装
  const copied = await profilesSvc.createProfile('beta', 'alpha')
  assert.equal(copied.createdProfile, 'beta')
  assert.deepEqual(installCalls, ['beta'])
  const betaPkg = JSON.parse(readFileSync(join(profilesRoot, 'beta', 'package.json'), 'utf8'))
  assert.equal(betaPkg.name, 'dsh-profile-beta')
  assert.equal(betaPkg.dependencies['internal-plugin'], `file:${join(profilesRoot, 'beta', 'local-pkg').replaceAll('\\', '/')}`)

  // 重命名时若 saveSettings 失败，必须完整回滚目录与 package.json
  failNextSave = true
  await assert.rejects(() => profilesSvc.renameProfile('beta', 'gamma'), /simulated save failure/)
  assert.equal(existsSync(join(profilesRoot, 'beta', 'package.json')), true)
  assert.equal(existsSync(join(profilesRoot, 'gamma')), false)
  assert.equal(JSON.parse(readFileSync(join(profilesRoot, 'beta', 'package.json'), 'utf8')).name, 'dsh-profile-beta')

  // 正常重命名成功
  failNextSave = false
  const renamed = await profilesSvc.renameProfile('beta', 'gamma')
  assert.equal(renamed.renamedProfile, 'gamma')
  assert.equal(existsSync(join(profilesRoot, 'gamma', 'package.json')), true)
  assert.equal(existsSync(join(profilesRoot, 'beta')), false)
})

test('remote-core 与 ssh-core: 统一 requestPayload 响应形态，server.js 消除 response.text 鸭子类型，且远程模块复用 fs-utils', async () => {
  const fakeCore = createHttpServer((req, res) => {
    if (req.url?.startsWith('/?token=')) {
      res.writeHead(303, { 'set-cookie': 'dsh-x-session=tok1; Path=/' })
      res.end()
      return
    }
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ ok: true, path: req.url }))
  })
  await new Promise((resolve) => fakeCore.listen(0, '127.0.0.1', resolve))
  const port = fakeCore.address().port
  try {
    const wslCore = new WslRemoteCore({ distro: 'Ubuntu', version: '0.2.1', backend: {} })
    wslCore.baseUrl = `http://127.0.0.1:${port}`
    wslCore.token = 't'
    const wslPayload = await wslCore.requestPayload('/api/ping')

    const sshCore = new SshRemoteCore({
      connection: { id: '0123456789abcdef', kind: 'ssh', host: '127.0.0.1', username: 'u' },
      version: '0.2.1',
      backend: { disposeAndWait: async () => {} },
    })
    sshCore.child = new EventEmitter()
    sshCore.port = port
    sshCore.baseUrl = `http://127.0.0.1:${port}`
    sshCore.token = 't'
    const sshPayload = await sshCore.requestPayload('/api/ping')

    for (const payload of [wslPayload, sshPayload]) {
      assert.equal(payload.status, 200)
      assert.equal(payload.ok, true)
      assert.equal(typeof payload.text, 'string')
      assert.match(payload.contentType, /application\/json/)
      assert.deepEqual(JSON.parse(payload.text), { ok: true, path: '/api/ping' })
    }
  } finally {
    fakeCore.closeAllConnections?.()
    await new Promise((resolve) => fakeCore.close(resolve))
  }

  const serverSrc = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8')
  assert.ok(!serverSrc.includes("typeof response.text === 'function'"), 'server.js 不应残留 response.text 鸭子类型判断')

  const remoteAccessSrc = readFileSync(new URL('../src/remote-access.js', import.meta.url), 'utf8')
  assert.match(remoteAccessSrc, /from '\.\/fs-utils\.js'/)
  assert.match(remoteAccessSrc, /writeJsonAtomicSync\(filePath, data, \{ mode: 0o600 \}\)/)

  const tunnelSrc = readFileSync(new URL('../src/tunnel-cloudflare.js', import.meta.url), 'utf8')
  assert.match(tunnelSrc, /writeFileAtomicSync\(filePath, `\$\{id\}\\n`, \{ encoding: 'utf8', mode: 0o600 \}\)/)
})
