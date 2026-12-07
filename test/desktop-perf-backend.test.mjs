import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import fs, { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { createServer as createNetServer } from 'node:net'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { clearPluginMetaCache, listPlugins, readPluginPackageMeta } from '../src/plugins.js'
import { isolateUserHome } from './isolated-home.mjs'

// 必须在导入任何依赖 filemanager.js / settings.js / server.js 的模块前隔离用户目录，
// 否则 APP_DIR 会在模块顶层冻结到本机真实用户目录。
const prevEnv = {
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  APPDATA: process.env.APPDATA,
  XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
  PORT: process.env.PORT,
  DSH_VERSIONS_DATA: process.env.DSH_VERSIONS_DATA,
  DSH_AGENTS_HOME: process.env.DSH_AGENTS_HOME,
}

const httpRoot = mkdtempSync(join(tmpdir(), 'dsh-perf-backend-'))
const httpApp = isolateUserHome(httpRoot)
const httpHome = join(httpRoot, 'home')
const httpData = join(httpRoot, 'data')
const httpProfileDir = join(httpHome, 'profiles', 'web')
mkdirSync(httpApp, { recursive: true })
mkdirSync(join(httpProfileDir, 'node_modules'), { recursive: true })

const httpPort = await new Promise((resolve, reject) => {
  const probe = createNetServer().on('error', reject).listen(0, '127.0.0.1', () => {
    const port = probe.address().port
    probe.close(() => resolve(port))
  })
})
process.env.PORT = String(httpPort)
process.env.DSH_VERSIONS_DATA = httpData
process.env.DSH_AGENTS_HOME = join(httpRoot, 'agents')

writeFileSync(join(httpApp, 'settings.json'), JSON.stringify({
  dataDir: httpData,
  dshHome: httpHome,
  profile: 'web',
  seedMarket: false,
}))

const { createEnvironmentsOrchestrator } = await import('../src/services/environments-orchestrator.js')
const { createRuntimeEnvService } = await import('../src/services/runtime-env.js')
const { fileManager } = await import('../src/filemanager.js')

test.after(async () => {
  clearPluginMetaCache()
  for (const [k, v] of Object.entries(prevEnv)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  try { rmSync(httpRoot, { recursive: true, force: true }) } catch { /* ignore */ }
})

function makeQueue() {
  let chain = Promise.resolve()
  return (fn) => {
    const next = chain.then(fn, fn)
    chain = next.catch(() => {})
    return next
  }
}

function createDeferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function writeFakePlugin(pkgDir, { name, version = '1.0.0', title = '', description = '', iconFile = '', iconBytes = null, localeZh = null, localeEn = null } = {}) {
  mkdirSync(pkgDir, { recursive: true })
  const manifest = {
    name,
    version,
    ...(description ? { description } : {}),
    ...(title ? { meta: { title, description } } : {}),
    ...(iconFile ? { icon: iconFile } : {}),
  }
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify(manifest))
  if (iconFile && iconBytes) {
    writeFileSync(join(pkgDir, iconFile), iconBytes)
  }
  if (localeZh) {
    mkdirSync(join(pkgDir, 'locale'), { recursive: true })
    writeFileSync(join(pkgDir, 'locale', 'zh.json'), JSON.stringify({ meta: localeZh }))
  }
  if (localeEn) {
    mkdirSync(join(pkgDir, 'locale'), { recursive: true })
    writeFileSync(join(pkgDir, 'locale', 'en.json'), JSON.stringify({ meta: localeEn }))
  }
}

test('readPluginPackageMeta 缓存命中跳过读盘/base64，mtime 变化与 clearPluginMetaCache 准确失效', (t) => {
  clearPluginMetaCache()
  const root = mkdtempSync(join(tmpdir(), 'dsh-perf-meta-cache-'))
  t.after(() => {
    clearPluginMetaCache()
    t.mock.restoreAll()
    syncBuiltinESMExports()
    rmSync(root, { recursive: true, force: true })
  })

  const pkgDir = join(root, 'demo-plugin')
  const iconV1 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4])
  writeFakePlugin(pkgDir, {
    name: 'demo-plugin',
    version: '1.0.0',
    description: 'Initial desc',
    iconFile: './logo.png',
    iconBytes: iconV1,
    localeZh: { title: '中文标题', description: '中文描述' },
    localeEn: { title: 'English Title', description: 'English desc' },
  })

  const origReadFileSync = fs.readFileSync
  const origRealpathSync = fs.realpathSync
  let readCalls = 0
  let realpathCalls = 0
  t.mock.method(fs, 'readFileSync', (...args) => {
    readCalls += 1
    return origReadFileSync(...args)
  })
  t.mock.method(fs, 'realpathSync', (...args) => {
    realpathCalls += 1
    return origRealpathSync(...args)
  })
  syncBuiltinESMExports()

  // 1. 首次读取（缓存未命中）
  const first = readPluginPackageMeta(pkgDir, 'zh')
  assert.equal(first.version, '1.0.0')
  assert.equal(first.title, '中文标题')
  assert.equal(first.description, '中文描述')
  assert.equal(first.icon, `data:image/png;base64,${iconV1.toString('base64')}`)
  assert.ok(readCalls >= 3, '首次应读 package.json、locale 与图标')
  assert.ok(realpathCalls >= 2, '首次读取图标应校验 realpath')

  // 2. 再次读取相同目录和语言（缓存命中：0 次 readFileSync、0 次 realpathSync）
  readCalls = 0
  realpathCalls = 0
  const second = readPluginPackageMeta(pkgDir, 'zh')
  assert.deepEqual(second, first)
  assert.notEqual(second, first, '返回独立对象，调用方修改不污染缓存')
  assert.equal(readCalls, 0, '缓存命中不应再调用 readFileSync')
  assert.equal(realpathCalls, 0, '缓存命中不应再调用 realpathSync')

  // 3. includeIcons: false 命中文本缓存、不返回 icon，且不破坏已缓存的图标
  const noIcon = readPluginPackageMeta(pkgDir, 'zh', { includeIcons: false })
  assert.equal(noIcon.title, '中文标题')
  assert.equal(noIcon.icon, '')
  assert.equal(readCalls, 0)
  const third = readPluginPackageMeta(pkgDir, 'zh')
  assert.equal(third.icon, first.icon)
  assert.equal(readCalls, 0)

  // 4. 修改图标文件并推进 mtime → 缓存失效并读回新图标
  const iconV2 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 9, 8, 7, 6])
  const iconPath = join(pkgDir, 'logo.png')
  writeFileSync(iconPath, iconV2)
  const futureIcon = new Date(Date.now() + 5000)
  utimesSync(iconPath, futureIcon, futureIcon)
  const afterIcon = readPluginPackageMeta(pkgDir, 'zh')
  assert.equal(afterIcon.icon, `data:image/png;base64,${iconV2.toString('base64')}`)
  assert.ok(readCalls > 0, '图标 mtime 变化应触发重新读取')

  // 5. 修改 locale 文件并推进 mtime → 缓存失效并读回新文案
  readCalls = 0
  const zhFile = join(pkgDir, 'locale', 'zh.json')
  writeFileSync(zhFile, JSON.stringify({ meta: { title: '新标题', description: '新描述' } }))
  const futureLoc = new Date(Date.now() + 10000)
  utimesSync(zhFile, futureLoc, futureLoc)
  const afterLoc = readPluginPackageMeta(pkgDir, 'zh')
  assert.equal(afterLoc.title, '新标题')
  assert.equal(afterLoc.description, '新描述')
  assert.ok(readCalls > 0, 'locale mtime 变化应触发重新读取')

  // 6. 修改 package.json 并推进 mtime → 缓存失效并读回新版本
  readCalls = 0
  const pkgFile = join(pkgDir, 'package.json')
  writeFileSync(pkgFile, JSON.stringify({ name: 'demo-plugin', version: '2.0.0', icon: './logo.png' }))
  const futurePkg = new Date(Date.now() + 15000)
  utimesSync(pkgFile, futurePkg, futurePkg)
  const afterPkg = readPluginPackageMeta(pkgDir, 'zh')
  assert.equal(afterPkg.version, '2.0.0')
  assert.ok(readCalls > 0, 'package.json mtime 变化应触发重新读取')

  // 7. 不同语言独立缓存键
  const enMeta = readPluginPackageMeta(pkgDir, 'en')
  assert.equal(enMeta.title, 'English Title')

  // 8. clearPluginMetaCache() 强制清缓存后重新读盘
  readCalls = 0
  clearPluginMetaCache()
  const reloaded = readPluginPackageMeta(pkgDir, 'zh')
  assert.equal(reloaded.version, '2.0.0')
  assert.ok(readCalls > 0, '清空缓存后应重新读盘')

  // 9. 冷缓存先以 includeIcons: false 读入，再以默认 includeIcons: true 读入必须补齐图标
  clearPluginMetaCache()
  readCalls = 0
  realpathCalls = 0
  const coldNoIcon = readPluginPackageMeta(pkgDir, 'zh', { includeIcons: false })
  assert.equal(coldNoIcon.icon, '')
  assert.equal(coldNoIcon.title, '新标题')
  assert.equal(realpathCalls, 0, 'includeIcons: false 不应解析图标 realpath')
  const upgraded = readPluginPackageMeta(pkgDir, 'zh', { includeIcons: true })
  assert.equal(upgraded.icon, `data:image/png;base64,${iconV2.toString('base64')}`, '随后需要图标时必须补读图标')

  // 10. 图标被删除后再新建：缓存均能感知并刷新
  rmSync(iconPath)
  const afterDelete = readPluginPackageMeta(pkgDir, 'zh')
  assert.equal(afterDelete.icon, '', '删除图标文件后缓存应立即失效')
  writeFileSync(iconPath, iconV1)
  const afterRecreate = readPluginPackageMeta(pkgDir, 'zh')
  assert.equal(afterRecreate.icon, `data:image/png;base64,${iconV1.toString('base64')}`, '重新补回图标文件后缓存应刷新')
})

test('listPlugins({ includeIcons: false }) 跳过图标读取并省略 icon 字段', (t) => {
  clearPluginMetaCache()
  const root = mkdtempSync(join(tmpdir(), 'dsh-perf-list-plugins-'))
  t.after(() => {
    clearPluginMetaCache()
    rmSync(root, { recursive: true, force: true })
  })

  const profileDir = join(root, 'profile')
  mkdirSync(join(profileDir, 'node_modules'), { recursive: true })
  writeFileSync(join(profileDir, 'package.json'), JSON.stringify({
    dependencies: { 'heavy-icon-plugin': '1.0.0' },
    dsh: { profile: { bundles: ['heavy-icon-plugin'] } },
  }))
  writeFileSync(join(profileDir, 'cordis.patch.yml'), '[]\n')
  writeFakePlugin(join(profileDir, 'node_modules', 'heavy-icon-plugin'), {
    name: 'heavy-icon-plugin',
    version: '1.0.0',
    title: 'Heavy Icon',
    description: 'Large PNG icon',
    iconFile: './icon.png',
    iconBytes: Buffer.alloc(16 * 1024, 0x42),
  })

  const compact = listPlugins(profileDir, { includeIcons: false })
  assert.equal(compact.plugins.length, 1)
  assert.equal(compact.plugins[0].title, 'Heavy Icon')
  assert.equal(compact.plugins[0].description, 'Large PNG icon')
  assert.equal('icon' in compact.plugins[0], false, 'includeIcons: false 时不包含 icon 字段')

  const full = listPlugins(profileDir)
  assert.match(full.plugins[0].icon, /^data:image\/png;base64,/)
  assert.ok(JSON.stringify(compact).length < JSON.stringify(full).length * 0.1, '去掉 base64 图标后载荷显著缩小')
})

test('environmentsPayload：同 profile 目录按 target.dir 去重只调用一次 listPlugins，且透传 includeIcons', async (t) => {
  clearPluginMetaCache()
  const dir = mkdtempSync(join(tmpdir(), 'dsh-perf-orch-dedup-'))
  t.after(() => {
    clearPluginMetaCache()
    rmSync(dir, { recursive: true, force: true })
  })

  const appDir = join(dir, 'app')
  const dshHome = join(dir, 'home')
  const webDir = join(dshHome, 'profiles', 'web')
  const workDir = join(dshHome, 'profiles', 'work')
  mkdirSync(appDir, { recursive: true })

  for (const profileDir of [webDir, workDir]) {
    mkdirSync(join(profileDir, 'node_modules'), { recursive: true })
    writeFileSync(join(profileDir, 'package.json'), JSON.stringify({
      dependencies: { 'alpha-plugin': '1.0.0' },
      dsh: { profile: { bundles: ['alpha-plugin'] } },
    }))
    writeFileSync(join(profileDir, 'cordis.patch.yml'), '[]\n')
    writeFakePlugin(join(profileDir, 'node_modules', 'alpha-plugin'), {
      name: 'alpha-plugin',
      version: '1.0.0',
      title: 'Alpha',
      description: 'Alpha desc',
      iconFile: './alpha.png',
      iconBytes: Buffer.alloc(12 * 1024, 0x33),
    })
  }

  const listCalls = []
  let marketIconCalls = 0
  let storedPresets = []

  const orch = createEnvironmentsOrchestrator({
    appDir,
    getRoot: () => dir,
    getLang: () => 'zh',
    getProfileName: () => 'web',
    getPluginBusy: () => false,
    setPluginBusy: () => {},
    getSyncRunning: () => false,
    maintainingProfiles: new Set(),
    getPluginMarketClient: () => ({
      cachedIcons: () => {
        marketIconCalls += 1
        return { 'remote-plugin': 'https://market.example/remote.png' }
      },
    }),
    createWriteQueue: makeQueue,
    withLaunchPresetWrite: makeQueue(),
    defaultHome: () => dshHome,
    homeDir: () => dshHome,
    instanceList: () => [],
    launchScope: { getStore: () => null, run: (_s, fn) => fn() },
    launchIsRemote: () => false,
    binPath: () => join(dir, 'missing-bin'),
    profileDirOf: (p) => join(dshHome, 'profiles', p),
    profileKey: (p) => `${dshHome}\0${p}`,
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
    pushLog: () => {},
    loadSettings: async () => ({ launchPresets: storedPresets, dshHomes: [], pluginMarketSources: [] }),
    loadSettingsSync: () => ({ launchPresets: storedPresets, dshHomes: [], pluginMarketSources: [], lang: 'zh' }),
    saveSettings: async () => {},
    openPackSource: async () => { throw new Error('unused') },
    prunePackInbox: async () => {},
    marketEntries: async () => ({ entries: [] }),
    githubJson: async () => [],
    packAssetOf: () => null,
    install: async () => {},
    runPluginCommand: async () => {},
    runProfileInstall: async () => {},
    editProfile: async (_p, fn) => fn(),
    withIdleProfile: async (_p, fn) => fn(),
    profileBusyReason: () => '',
    listProfiles: () => ['web', 'work'],
    snapshotProfileConfig: async () => {},
    pickDirectory: async () => '',
    pickPackFile: async () => '',
    listPlugins: (profileDir, opts) => {
      listCalls.push({ profileDir, opts })
      return listPlugins(profileDir, opts)
    },
  })

  // 建 4 个实例：3 个共用默认 web 目录，1 个绑定到 work 目录
  const e1 = (await orch.createEnvironmentNow({ name: 'Env 1', dshVersion: '1.0.0' })).environment
  const e2 = (await orch.createEnvironmentNow({ name: 'Env 2', dshVersion: '1.0.0' })).environment
  const e3 = (await orch.createEnvironmentNow({ name: 'Env 3', dshVersion: '1.0.0' })).environment
  const e4 = (await orch.createEnvironmentNow({ name: 'Env Work', dshVersion: '1.0.0' })).environment
  for (const e of [e1, e2, e3, e4]) {
    await orch.addEnvironmentPluginNow(e.id, 'alpha-plugin@1.0.0')
    await orch.addEnvironmentPluginNow(e.id, 'remote-plugin@1.0.0')
  }
  storedPresets = [
    { id: '1111111111111111', name: 'Work', version: '1.0.0', profile: 'work', environment: e4.id },
  ]

  // 1. 默认 includeIcons: true → web 只调 1 次、work 只调 1 次（总计 2 次，而非 4 次）
  listCalls.length = 0
  marketIconCalls = 0
  const fullPayload = await orch.environmentsPayload()
  assert.equal(fullPayload.environments.length, 4)
  assert.equal(listCalls.length, 2, `4 个实例共享 2 个 profile 目录应只调用 2 次 listPlugins，实际 ${listCalls.length}`)
  assert.equal(listCalls.filter((c) => c.profileDir === webDir).length, 1)
  assert.equal(listCalls.filter((c) => c.profileDir === workDir).length, 1)
  assert.equal(listCalls.every((c) => c.opts?.includeIcons === true), true)
  assert.equal(marketIconCalls, 1)
  const fullEnv1 = fullPayload.environments.find((item) => item.id === e1.id)
  assert.match(fullEnv1.plugins.find((p) => p.name === 'alpha-plugin').icon, /^data:image\/png;base64,/)
  assert.equal(fullEnv1.plugins.find((p) => p.name === 'remote-plugin').icon, 'https://market.example/remote.png')

  // 2. includeIcons: false → 依然去重为 2 次、透传 includeIcons: false，并省略全部 icon 字段
  listCalls.length = 0
  marketIconCalls = 0
  const compactPayload = await orch.environmentsPayload({ includeIcons: false })
  assert.equal(listCalls.length, 2)
  assert.equal(listCalls.every((c) => c.opts?.includeIcons === false), true)
  assert.equal(marketIconCalls, 0, 'includeIcons: false 不必读取市场图标表')
  for (const envItem of compactPayload.environments) {
    for (const plugin of envItem.plugins) {
      assert.equal('icon' in plugin, false, `includeIcons: false 时 ${plugin.name} 不应带 icon`)
    }
  }
  const compactEnv1 = compactPayload.environments.find((item) => item.id === e1.id)
  assert.equal(compactEnv1.plugins.find((p) => p.name === 'alpha-plugin').title, 'Alpha')
  assert.ok(JSON.stringify(compactPayload).length < JSON.stringify(fullPayload).length * 0.15, '?icons=0 体积应远小于完整载荷')
})

test('runtime-env: readUserDshHomeAsync / currentUserDshHomeAsync 异步探测、单飞去重、防过期写回与 spawnSync 回退', async () => {
  // 1. 注入 execFile：异步探测 + 并发单飞 + applyUserDshHome 后不回写旧值
  let execCalls = 0
  let pendingCb = null
  const pendingStarted = createDeferred()
  const targetA = process.platform === 'win32' ? 'C:\\dsh-async-a' : '/tmp/dsh-async-a'
  const targetB = process.platform === 'win32' ? 'C:\\dsh-async-b' : '/tmp/dsh-async-b'

  const svcAsync = createRuntimeEnvService({
    isWindows: true,
    execFile: (cmd, args, opts, cb) => {
      assert.equal(cmd, 'reg')
      assert.deepEqual(args, ['query', 'HKCU\\Environment', '/v', 'DSH_HOME'])
      assert.equal(opts.encoding, 'buffer')
      assert.equal(opts.windowsHide, true)
      execCalls += 1
      pendingCb = cb
      pendingStarted.resolve()
    },
    spawnSync: (cmd, args) => {
      if (cmd === 'reg' && args[0] === 'add') return { status: 0, stdout: '' }
      return { status: 1, stdout: '' }
    },
  })

  // 并发 3 次调用只触发 1 次 reg 探测
  const p1 = svcAsync.currentUserDshHomeAsync({ refresh: true })
  const p2 = svcAsync.currentUserDshHomeAsync({ refresh: true })
  const p3 = svcAsync.currentUserDshHomeAsync()
  await pendingStarted.promise
  assert.equal(execCalls, 1, '并发异步读取应合并为 1 次 execFile')
  pendingCb(null, Buffer.from(`    DSH_HOME    REG_SZ    ${targetA}\r\n`, 'utf8'))
  assert.deepEqual(await Promise.all([p1, p2, p3]), [targetA, targetA, targetA])

  // 命中缓存不再触发 execFile
  assert.equal(await svcAsync.currentUserDshHomeAsync(), targetA)
  assert.equal(execCalls, 1)

  // 竞态防护：refresh 在途时 applyUserDshHome 写入新值，旧探测回来不能覆盖新值
  const staleStarted = createDeferred()
  let staleCb = null
  const svcRace = createRuntimeEnvService({
    isWindows: true,
    execFile: (_cmd, _args, _opts, cb) => {
      staleCb = cb
      staleStarted.resolve()
    },
    spawnSync: (cmd, args) => {
      if (cmd === 'reg' && args[0] === 'add') return { status: 0, stdout: '' }
      return { status: 1, stdout: '' }
    },
  })
  const refreshPromise = svcRace.currentUserDshHomeAsync({ refresh: true })
  await staleStarted.promise
  const applied = svcRace.applyUserDshHome(targetB)
  assert.equal(applied.ok, true)
  staleCb(null, Buffer.from(`    DSH_HOME    REG_SZ    ${targetA}\r\n`, 'utf8'))
  assert.equal(await refreshPromise, targetB, '过期的异步探测结果不能覆盖后写入的 DSH_HOME')
  assert.equal(await svcRace.currentUserDshHomeAsync(), targetB)

  // 2. 仅注入 spawnSync（未注入 execFile）时自动走 spawnSync 兼容旧测试
  let syncCalls = 0
  const svcSyncFallback = createRuntimeEnvService({
    isWindows: true,
    spawnSync: (cmd, args) => {
      if (cmd === 'reg' && args[0] === 'query') {
        syncCalls += 1
        return { status: 0, stdout: Buffer.from(`    DSH_HOME    REG_SZ    ${targetA}\r\n`, 'utf8') }
      }
      return { status: 1, stdout: '' }
    },
  })
  assert.equal(await svcSyncFallback.currentUserDshHomeAsync({ refresh: true }), targetA)
  assert.equal(syncCalls, 1)

  // 3. 非 Windows 直接返回空串
  let nonWinCalls = 0
  const svcNonWin = createRuntimeEnvService({
    isWindows: false,
    execFile: () => { nonWinCalls += 1 },
  })
  assert.equal(await svcNonWin.readUserDshHomeAsync(), '')
  assert.equal(await svcNonWin.currentUserDshHomeAsync({ refresh: true }), '')
  assert.equal(nonWinCalls, 0)
})

test('createStateEmitter：并发 emitState 合并为首轮 + 尾轮单飞广播，含错误恢复与重入保护', async () => {
  const { createStateEmitter } = await import('../src/server.js')

  let version = 0
  const gates = []
  const emitted = []
  const emitState = createStateEmitter(async () => {
    const gate = createDeferred()
    gates.push(gate)
    const seen = version
    await gate.promise
    emitted.push(seen)
  })

  // 首轮开始后涌入 5 个并发调用（期间状态推进到 version=5）
  version = 1
  const p1 = emitState()
  assert.equal(gates.length, 1, '首轮应立即开始')

  version = 2
  const p2 = emitState()
  version = 3
  const p3 = emitState()
  version = 4
  const p4 = emitState()
  version = 5
  const p5 = emitState()
  assert.equal(gates.length, 1, '并发调用期间不应启动第二轮')

  let p2Done = false
  p2.then(() => { p2Done = true })

  // 放行第 1 轮：p1 应 resolve，p2..p5 合并进第 2 轮（带着最新的 version=5）
  gates[0].resolve()
  await p1
  await Promise.resolve()
  assert.equal(p2Done, false, '首轮结束时合并调用方尚未等到最新快照广播')
  assert.equal(gates.length, 2, '首轮结束后应合并启动唯一一轮尾部广播')

  // 在第 2 轮进行期间再触发一次（version=6），应进入第 3 轮
  version = 6
  const p6 = emitState()
  assert.equal(gates.length, 2)

  // 放行第 2 轮：p2..p5 全部 resolve，自动启动第 3 轮
  gates[1].resolve()
  await Promise.all([p2, p3, p4, p5])
  assert.equal(gates.length, 3)

  gates[2].resolve()
  await p6
  assert.deepEqual(emitted, [1, 5, 6], '6 次调用收敛为 3 轮快照：首轮(1)、合并尾轮(5)、后续轮(6)')

  // 验证异常恢复：第 1 轮抛错时第 1 轮 reject，但合并中的第 2 轮仍继续成功且不锁死
  let attempt = 0
  const errGate = createDeferred()
  const errEmit = createStateEmitter(async () => {
    attempt += 1
    if (attempt === 1) {
      await errGate.promise
      throw new Error('snapshot boom')
    }
  })
  const failP = errEmit()
  const okP = errEmit()
  errGate.resolve()
  await assert.rejects(failP, /snapshot boom/)
  await okP
  assert.equal(attempt, 2)
  await errEmit()
  assert.equal(attempt, 3, '异常后调度器恢复空闲状态，后续调用正常执行')

  // 验证同步重入：runOnce 同步再次触发 emitState 不会并发重入，而是排进尾轮
  let reentrantRuns = 0
  let inFlight = 0
  let maxInFlight = 0
  const reentrantEmit = createStateEmitter(async () => {
    reentrantRuns += 1
    inFlight += 1
    maxInFlight = Math.max(maxInFlight, inFlight)
    if (reentrantRuns === 1) void reentrantEmit()
    await Promise.resolve()
    inFlight -= 1
  })
  await reentrantEmit()
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(reentrantRuns, 2)
  assert.equal(maxInFlight, 1, '同步重入时严格保持单飞，不并发重叠')
})

test('HTTP 集成：?icons=0 缩减 /api/plugins 与 /api/environments 载荷、并行 publicSettings 与 .webp MIME', async (t) => {
  clearPluginMetaCache()

  const pluginNames = ['big-icon-a', 'big-icon-b', 'big-icon-c']
  writeFileSync(join(httpProfileDir, 'package.json'), JSON.stringify({
    dependencies: Object.fromEntries(pluginNames.map((n) => [n, '1.0.0'])),
    dsh: { profile: { bundles: pluginNames } },
  }))
  writeFileSync(join(httpProfileDir, 'cordis.patch.yml'), '[]\n')
  for (const name of pluginNames) {
    writeFakePlugin(join(httpProfileDir, 'node_modules', name), {
      name,
      version: '1.0.0',
      title: `Title ${name}`,
      description: `Description for ${name}`,
      iconFile: './icon.png',
      iconBytes: Buffer.alloc(24 * 1024, 0x55),
    })
  }

  // 在 Windows 下为 reg 异步查询与 autoStartEnabled 注入可控延迟，验证 publicSettings 并行探测而非串行叠加
  const DELAY_MS = 90
  const origExecFile = childProcess.execFile
  const probeEvents = []
  t.mock.method(childProcess, 'execFile', (cmd, args, opts, cb) => {
    if (cmd === 'reg' && Array.isArray(args) && args.includes('DSH_HOME')) {
      const callback = typeof opts === 'function' ? opts : cb
      probeEvents.push({ name: 'reg', phase: 'start', at: Date.now() })
      setTimeout(() => {
        probeEvents.push({ name: 'reg', phase: 'end', at: Date.now() })
        callback(null, Buffer.from(`    DSH_HOME    REG_SZ    ${httpHome}\r\n`, 'utf8'), Buffer.alloc(0))
      }, DELAY_MS)
      return {}
    }
    return origExecFile(cmd, args, opts, cb)
  })
  syncBuiltinESMExports()

  const origAutoStart = fileManager.autoStartEnabled
  fileManager.autoStartEnabled = async () => {
    probeEvents.push({ name: 'autoStart', phase: 'start', at: Date.now() })
    await new Promise((resolve) => setTimeout(resolve, DELAY_MS))
    probeEvents.push({ name: 'autoStart', phase: 'end', at: Date.now() })
    return true
  }

  const server = await import('../src/server.js')
  const base = await server.startServer()
  t.after(async () => {
    fileManager.autoStartEnabled = origAutoStart
    await server.stopAll()
    t.mock.restoreAll()
    syncBuiltinESMExports()
    clearPluginMetaCache()
  })

  // 1. GET /api/plugins 默认带 base64 图标，?icons=0 省略图标并大幅缩减体积
  const pluginsFullText = await (await fetch(`${base}/api/plugins?profile=web`)).text()
  const pluginsCompactText = await (await fetch(`${base}/api/plugins?profile=web&icons=0`)).text()
  const pluginsFull = JSON.parse(pluginsFullText)
  const pluginsCompact = JSON.parse(pluginsCompactText)
  assert.equal(pluginsFull.plugins.length, 3)
  assert.equal(pluginsCompact.plugins.length, 3)
  assert.ok(pluginsFull.plugins.every((p) => /^data:image\/png;base64,/.test(p.icon || '')))
  assert.ok(pluginsCompact.plugins.every((p) => !('icon' in p)), '/api/plugins?icons=0 不返回 icon')
  assert.ok(pluginsCompact.packs.every((card) => card.plugins.every((p) => !('icon' in p))), '/api/plugins?icons=0 的 packs 卡片也不返回 icon')
  assert.ok(pluginsCompactText.length < pluginsFullText.length * 0.1, `期望 ?icons=0 载荷远小于全量 (${pluginsCompactText.length} vs ${pluginsFullText.length})`)

  // 2. GET /api/environments 默认带图标，?icons=0 省略图标并大幅缩减体积
  const createRes = await fetch(`${base}/api/environments/create`, {
    method: 'POST',
    headers: { origin: base, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'perf-env' }),
  })
  assert.equal(createRes.status, 200)
  const envId = (await createRes.json()).environment.id
  for (const name of pluginNames) {
    const addRes = await fetch(`${base}/api/environments/plugins/add`, {
      method: 'POST',
      headers: { origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ id: envId, spec: `${name}@1.0.0` }),
    })
    assert.equal(addRes.status, 200)
  }

  const envFullText = await (await fetch(`${base}/api/environments`)).text()
  const envCompactText = await (await fetch(`${base}/api/environments?icons=0`)).text()
  const envFull = JSON.parse(envFullText).environments.find((item) => item.id === envId)
  const envCompact = JSON.parse(envCompactText).environments.find((item) => item.id === envId)
  assert.ok(envFull.plugins.every((p) => /^data:image\/png;base64,/.test(p.icon || '')))
  assert.ok(envCompact.plugins.every((p) => !('icon' in p)), '/api/environments?icons=0 不返回 icon')
  assert.ok(envCompactText.length < envFullText.length * 0.15, `期望 /api/environments?icons=0 远小于全量 (${envCompactText.length} vs ${envFullText.length})`)

  // 3. GET /api/settings 并行执行 autoStartEnabled 与异步 DSH_HOME（验证两者重叠执行而非串行）
  probeEvents.length = 0
  let eventLoopTicks = 0
  const tickTimer = setInterval(() => { eventLoopTicks += 1 }, 15)
  let settingsRes
  try {
    settingsRes = await fetch(`${base}/api/settings`)
  } finally {
    clearInterval(tickTimer)
  }
  assert.equal(settingsRes.status, 200)
  const settingsData = await settingsRes.json()
  assert.equal(settingsData.autoStart, true)
  assert.ok(eventLoopTicks >= 2, `期望 /api/settings 期间事件循环持续推进，实际 ticks=${eventLoopTicks}`)
  if (process.platform === 'win32') {
    assert.equal(settingsData.userDshHome, httpHome)
    const regStart = probeEvents.find((e) => e.name === 'reg' && e.phase === 'start')?.at
    const regEnd = probeEvents.find((e) => e.name === 'reg' && e.phase === 'end')?.at
    const autoStartBegin = probeEvents.find((e) => e.name === 'autoStart' && e.phase === 'start')?.at
    const autoStartEnd = probeEvents.find((e) => e.name === 'autoStart' && e.phase === 'end')?.at
    assert.ok(regStart && regEnd && autoStartBegin && autoStartEnd, '应同时触发 reg 与 autoStartEnabled 探测')
    // 重叠判据：两者的开始时间均早于对方的结束时间
    assert.ok(autoStartBegin < regEnd && regStart < autoStartEnd, `期望 reg 与 autoStart 并行重叠执行，事件：${JSON.stringify(probeEvents)}`)
  }

  // 4. 静态 .webp 资源返回 image/webp MIME，且 publicSettings 源码并行三个探测
  if (fs.existsSync(new URL('../src/public/background-character.webp', import.meta.url))) {
    const webpRes = await fetch(`${base}/background-character.webp`)
    assert.equal(webpRes.status, 200)
    assert.equal(webpRes.headers.get('content-type'), 'image/webp')
  }
  const serverSrc = fs.readFileSync(new URL('../src/server.js', import.meta.url), 'utf8')
  const pubStart = serverSrc.indexOf('async function publicSettings')
  const pubBody = serverSrc.slice(pubStart, serverSrc.indexOf('\n}\n', pubStart))
  assert.match(pubBody, /Promise\.all\(\[[\s\S]*listWslDistros\(\{ waitMs: WSL_SETTINGS_WAIT_MS \}\)[\s\S]*fileManager\.autoStartEnabled\(\)[\s\S]*currentUserDshHomeAsync\(\{ refresh: true \}\)/)
  assert.match(serverSrc, /if \(path\.endsWith\('\.webp'\)\) return 'image\/webp'/)
})
