/**
 * M2 服务端集成：pnpm 共享存储版本的保护 / 禁用 npm dedupe / 清理时回收专用 store / overview 新字段。
 *
 * 用假 dsh + 隔离数据目录跑真模块：安装记录 `.dsh-install.json` 认 pnpm 版本，硬链接造出「共享字节」与
 * store 里的孤立内容；store 回收通过导出函数注入假的 prune（真 pnpm 在单测环境不存在，不能真跑）。
 * 另验证：只认当前 DATA/pnpm-store，不按记录里的旧 storeDir（可能是用户全局 store）去 prune。
 */
import assert from 'node:assert/strict'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import { isolateUserHome } from './isolated-home.mjs'

function freePort() {
  return new Promise((resolve) => {
    const probe = createServer()
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address()
      probe.close(() => resolve(port))
    })
  })
}

const SHARED_BYTES = 4096
const ORPHAN_BYTES = 5000
const SEED_BYTES = 256

const PIN_ID = 'c'.repeat(16)
const P1 = '0.3.0-rc.5' // pnpm，排最前 + 启动项钉住 → 保留
const N1 = '0.3.0-rc.4' // 无安装记录（老 npm）→ npm；保留名额第二席
const P2 = '0.3.0-rc.3' // pnpm，可清理
const N2 = '0.2.3' // npm，低于 pnpm 门控（< 0.3.0-rc.1），可清理
const P3 = '0.3.0-rc.1' // pnpm，安装记录里的 storeDir 指向 DATA 之外（旧数据目录 / 用户全局 store）
const P0 = '0.3.0-rc.0' // pnpm，可清理；用来测 prune 抛错不拖垮清理
const INITIAL = [P1, N1, P2, N2, P3, P0]

// ---- 纯函数切片：optimizeVersion 对 pnpm / npm / 无记录的分支（与 optimize-version.test.mjs 同一切法）----
test('optimizeVersion：pnpm 记录版本直接拒绝且不占锁、不调 optimizeDependencies；npm/无记录版本照旧', async () => {
  const source = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8')
  const code = source.slice(source.indexOf('async function optimizeVersion('), source.indexOf('\nasync function killTree('))
  const make = (record) => {
    let calls = 0
    const ctx = vm.createContext({
      installing: null, optimizingVersion: null, installProgress: null, pluginBusy: false,
      startChains: new Map(), startingProfiles: new Set(), safeVersion: value => value,
      readInstallRecord: () => record, versionDir: version => '/versions/' + version,
      revokeIdleInstanceLinks() {}, instanceList: () => [], isManaged: () => true, existsSync: () => true,
      binPath: version => version, pushLog() {}, emit() {}, emitState: async () => {},
      optimizeDependencies: async () => { calls += 1 },
    })
    vm.runInContext(code, ctx)
    return { ctx, calls: () => calls }
  }
  const pnpm = make({ installer: 'pnpm' })
  await assert.rejects(pnpm.ctx.optimizeVersion('0.3.0-rc.3'), /共享存储/)
  assert.equal(pnpm.calls(), 0, 'pnpm 版本绝不能走 npm dedupe')
  assert.equal(pnpm.ctx.optimizingVersion, null, '拒绝要在占锁之前')
  assert.equal(pnpm.ctx.installing, null)
  for (const record of [{ installer: 'npm' }, null]) {
    const target = make(record)
    await target.ctx.optimizeVersion('0.3.0-rc.4')
    assert.equal(target.calls(), 1, 'npm 与无记录的老版本行为不变')
    assert.equal(target.ctx.optimizingVersion, null)
    assert.equal(target.ctx.installProgress, null)
  }
})

// ---- 隔离 fixture ----
const appDir = mkdtempSync(join(tmpdir(), 'dsh-version-pnpm-'))
const APP = isolateUserHome(appDir)
const DATA = join(appDir, 'data')
const HOME = join(appDir, 'home')
const STORE = join(DATA, 'pnpm-store')
const OUTSIDE_STORE = join(appDir, 'user-global-store')
process.env.APPDATA = appDir
process.env.LOCALAPPDATA = appDir
process.env.npm_config_prefix = join(appDir, 'global')
process.env.PORT = String(await freePort())
process.env.DSH_SKIP_RSS_PROBE = '1'
mkdirSync(APP, { recursive: true })
mkdirSync(HOME, { recursive: true })

const versionDir = (version) => join(DATA, 'versions', version)

function writeVersion(version, { installer = '', storeDir = '' } = {}) {
  const dir = versionDir(version)
  const lib = join(dir, 'node_modules', '@deepseek-ai', 'dsh', 'lib')
  mkdirSync(lib, { recursive: true })
  writeFileSync(join(lib, 'bin.js'), `// fake dsh ${version}\n`, 'utf8')
  writeFileSync(join(dir, 'seed.bin'), Buffer.alloc(SEED_BYTES, version.charCodeAt(version.length - 1) % 200))
  if (installer === 'pnpm' || installer === 'npm') {
    writeFileSync(join(dir, '.dsh-install.json'), JSON.stringify({
      schema: 1,
      installer,
      ...(installer === 'pnpm' ? { pnpmVersion: '11.28.5', storeDir } : {}),
      package: `@deepseek-ai/dsh@${version}`,
      installedAt: '2026-12-18T00:00:00.000Z',
    }), 'utf8')
  }
  return dir
}

for (const [version, record] of [
  [P1, { installer: 'pnpm', storeDir: STORE }],
  [N1, {}], // 无记录：storage-stats / overview 都按 npm
  [P2, { installer: 'pnpm', storeDir: STORE }],
  [N2, { installer: 'npm' }],
  [P3, { installer: 'pnpm', storeDir: OUTSIDE_STORE }],
  [P0, { installer: 'pnpm', storeDir: STORE }],
]) writeVersion(version, record)

// store：一个与 P1 硬链接共享的文件（nlink=2 → 共享字节）+ 一个无人引用的孤立文件（fake prune 会删它）。
mkdirSync(join(STORE, 'v11', 'files'), { recursive: true })
mkdirSync(OUTSIDE_STORE, { recursive: true })
writeFileSync(join(STORE, 'v11', 'index.db'), 'idx')
writeFileSync(join(STORE, 'v11', 'files', 'shared.bin'), Buffer.alloc(SHARED_BYTES, 7))
writeFileSync(join(STORE, 'v11', 'files', 'orphan.bin'), Buffer.alloc(ORPHAN_BYTES, 9))
linkSync(join(STORE, 'v11', 'files', 'shared.bin'), join(versionDir(P1), 'shared.bin'))
// 旧记录指向的「用户全局 store」：任何清理/回收都不能碰它。
writeFileSync(join(OUTSIDE_STORE, 'marker.bin'), Buffer.alloc(1024, 3))

writeFileSync(join(DATA, 'config.json'), JSON.stringify({ versions: INITIAL }), 'utf8')
writeFileSync(join(APP, 'settings.json'), JSON.stringify({
  dataDir: DATA,
  dshHome: HOME,
  profile: 'web',
  seedMarket: false,
  autoCleanVersions: true,
  keepVersions: 2,
  launchPresets: [{ id: PIN_ID, name: '共享存储版', version: P1, profile: 'web', port: 0 }],
}), 'utf8')

const {
  startServer, stopAll, cleanupVersions, convertVersionToPnpm, defaultShareVersionInstall, pruneVersions, pruneVersionStore, reconcileStartupNpmBackups, runVersionInstall,
} = await import('../src/server.js')
const { readInstallRecord } = await import('../src/registry.js')
const base = await startServer()

async function call(path, body) {
  const response = await fetch(`${base}${path}`, body === undefined
    ? undefined
    : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  return { status: response.status, data: await response.json() }
}
async function api(path, body) {
  const result = await call(path, body)
  if (result.status < 200 || result.status >= 300) throw new Error(result.data?.error || `HTTP ${result.status}`)
  return result.data
}
const overviewNow = () => api('/api/versions/overview')
const byVersion = (overview) => Object.fromEntries(overview.installed.map((item) => [item.version, item]))

test.after(async () => {
  await stopAll()
  for (let i = 0; i < 10; i += 1) {
    try {
      rmSync(appDir, { recursive: true, force: true })
      return
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
  }
})

test('overview：installer / shared / 逻辑·独占·共享字节 / 去重合计与 sizes 同源；pnpm 版本 canOptimize=false', async () => {
  const overview = await overviewNow()
  const sizes = await api('/api/versions/sizes')
  const by = byVersion(overview)
  assert.deepEqual(Object.keys(by).sort(), [...INITIAL].sort())

  for (const version of [P1, P2, P3, P0]) {
    const item = by[version]
    assert.equal(item.installer, 'pnpm', version)
    assert.equal(item.shared, true, version)
    assert.equal(item.canOptimize, false, `${version} 共享存储版本不能优化依赖`)
    assert.equal(item.sizeState, 'fresh', version)
    assert.equal(item.sizeLogicalBytes, sizes.details[version].logicalBytes, version)
    assert.equal(item.sizeExclusiveBytes, sizes.details[version].exclusiveBytes, version)
    assert.equal(item.sizeSharedBytes, sizes.details[version].sharedBytes, version)
    // 旧字段 sizeBytes 保持逻辑大小口径
    assert.equal(item.sizeBytes, item.sizeLogicalBytes, version)
    assert.equal(item.sizeBytes, sizes.versions[version], version)
  }
  for (const version of [N1, N2]) {
    const item = by[version]
    assert.equal(item.installer, 'npm', version)
    assert.equal(item.shared, false, version)
    assert.equal(item.canOptimize, true, `${version} npm 版本照旧可优化`)
    assert.equal(item.pnpmEligible, false, '测试环境没有内置 pnpm 11：不能提示转为共享存储')
    assert.equal(item.canShareOptimize, false)
    assert.equal(item.sizeState, 'fresh', version)
    assert.equal(item.sizeLogicalBytes, item.sizeBytes, version)
    assert.equal(item.sizeSharedBytes, 0, version)
    assert.equal(item.sizeExclusiveBytes, item.sizeLogicalBytes, version)
  }
  // P1 有一个与 store 硬链接的文件：逻辑大小里含它，但只算共享字节，独占字节更小。
  assert.equal(by[P1].sizeSharedBytes, SHARED_BYTES)
  assert.ok(by[P1].sizeExclusiveBytes > 0 && by[P1].sizeExclusiveBytes < by[P1].sizeLogicalBytes)
  assert.ok(by[P1].sizeSharedBytes + by[P1].sizeExclusiveBytes <= by[P1].sizeLogicalBytes, '共享 + 独占不超过逻辑大小')

  // 顶层去重口径与 /api/versions/sizes 完全一致。
  assert.equal(overview.totalBytes, INITIAL.reduce((sum, version) => sum + sizes.versions[version], 0))
  assert.equal(overview.dedupedTotalBytes, sizes.dedupedTotalBytes)
  assert.equal(overview.storeBytes, sizes.storeBytes)
  assert.equal(overview.sharedSavedBytes, sizes.sharedSavedBytes)
  assert.ok(overview.storeBytes >= SHARED_BYTES + ORPHAN_BYTES)
  assert.ok(overview.dedupedTotalBytes > 0 && overview.dedupedTotalBytes < overview.totalBytes + overview.storeBytes)
  assert.equal(overview.sharedSavedBytes, 0, '只有 P1 一个版本引用 store 文件且 store 还有孤立内容，不能虚报节省')
  assert.ok(overview.dedupedTotalBytes > overview.totalBytes, '单版本共享且 store 自身占用更大时物理占用高于版本逻辑和')
  assert.equal(overview.storePrunePending, false)
  assert.equal(overview.operation, null)

  // M1 的保护语义保持：P1 钉住不可卸载/不可清理；N1 只占名额不可清理；P2/N2/P3/P0 可清理。
  assert.equal(by[P1].canUninstall, false)
  assert.equal(by[P1].canCleanup, false)
  assert.equal(by[N1].canCleanup, false)
  assert.equal(by[N1].canUninstall, true)
  assert.deepEqual([...overview.reclaimable.map((item) => item.version)].sort(), [P0, P2, N2, P3].sort())
})

/** 临时造一个含内置 pnpm 11 的 resources 目录，验证「转为共享存储」资格判定（不跑真 pnpm）。 */
async function withFakeBundledPnpm(fn) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-fake-resources-'))
  const home = join(root, 'node', 'node_modules', 'pnpm')
  mkdirSync(join(home, 'bin'), { recursive: true })
  writeFileSync(join(home, 'bin', 'pnpm.cjs'), '// fake pnpm cli\n')
  writeFileSync(join(home, 'package.json'), JSON.stringify({ name: 'pnpm', version: '11.28.5' }))
  const previous = process.resourcesPath
  const previousDisable = process.env.DSH_X_PNPM_INSTALL
  process.resourcesPath = root
  delete process.env.DSH_X_PNPM_INSTALL
  try {
    return await fn()
  } finally {
    process.resourcesPath = previous
    if (previousDisable === undefined) delete process.env.DSH_X_PNPM_INSTALL
    else process.env.DSH_X_PNPM_INSTALL = previousDisable
    rmSync(root, { recursive: true, force: true })
  }
}

test('条件满足的 npm 版本标出 pnpmEligible/canShareOptimize；低于门控版本不标；/api/versions/share 拒绝共享版本', async () => {
  await withFakeBundledPnpm(async () => {
    const overview = await overviewNow()
    const by = byVersion(overview)
    assert.equal(by[N1].pnpmEligible, true, '0.3.0-rc.4 npm 版本可转为 pnpm 共享存储')
    assert.equal(by[N1].canShareOptimize, true)
    assert.equal(by[N2].pnpmEligible, false, '0.2.3 低于 0.3.0-rc.1 门控')
    assert.equal(by[N2].canShareOptimize, false)
    assert.equal(by[N2].canOptimize, true, '老 npm 版本仍可走 npm dedupe')
    assert.equal(by[P1].pnpmEligible, false, '已是 pnpm 共享存储')
    assert.equal(by[P1].canShareOptimize, false)

    const shared = await call('/api/versions/share', { version: P2 })
    assert.notEqual(shared.status, 200)
    assert.match(shared.data.error, /已经使用 pnpm 共享存储/)
    const old = await call('/api/versions/share', { version: N2 })
    assert.notEqual(old.status, 200)
    assert.match(old.data.error, /不能转为共享存储/)
  })
})

test('convertVersionToPnpm：失败保留原版本并释放锁；成功时 overview.operation 报 kind=share；已共享版本拒绝', async () => {
  await withFakeBundledPnpm(async () => {
    const beforeBin = readFileSync(join(versionDir(N1), 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'), 'utf8')
    await assert.rejects(convertVersionToPnpm(N1, async () => { throw new Error('下载中断') }), /下载中断/)
    assert.equal(readFileSync(join(versionDir(N1), 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'), 'utf8'), beforeBin, '失败不破坏原版本目录')
    assert.equal(readInstallRecord(versionDir(N1)), null, '失败不写错安装记录')
    assert.equal((await overviewNow()).operation, null, '失败后锁释放')

    let during = null
    try {
      const result = await convertVersionToPnpm(N1, async (ver) => {
        during = await overviewNow()
        writeFileSync(join(versionDir(ver), '.dsh-install.json'), JSON.stringify({
          schema: 1, installer: 'pnpm', pnpmVersion: '11.28.5', storeDir: STORE,
        }))
      })
      assert.deepEqual(result, { ok: true, version: N1, installer: 'pnpm' })
      assert.equal(during?.operation?.kind, 'share')
      assert.equal(during?.operation?.version, N1)
      const after = byVersion(await overviewNow())
      assert.equal(after[N1].installer, 'pnpm')
      assert.equal(after[N1].shared, true)
      assert.equal(after[N1].canShareOptimize, false)
      assert.equal((await overviewNow()).operation, null)
      await assert.rejects(convertVersionToPnpm(N1, async () => {}), /已经使用 pnpm 共享存储/)
    } finally {
      // 还原 N1 的无记录状态，避免影响后续测试 fixture
      rmSync(join(versionDir(N1), '.dsh-install.json'), { force: true })
    }
  })
})

test('POST /api/versions/optimize：pnpm 版本被拒（中文原因、不调用 npm dedupe、不留操作状态）', async () => {
  const before = await overviewNow()
  const result = await call('/api/versions/optimize', { version: P2 })
  assert.notEqual(result.status, 200)
  assert.match(result.data.error, /共享存储/)
  assert.match(result.data.error, /pnpm/)
  assert.equal(existsSync(join(versionDir(P2), 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')), true)
  assert.deepEqual(await overviewNow(), before, '被拒绝的优化不改变任何状态')
})

test('cleanup 只删 npm 版本：不触发 store 回收，结果带回收说明字段且旧字段不变', async () => {
  const before = await overviewNow()
  const n2 = byVersion(before)[N2]
  const result = await api('/api/versions/cleanup', { versions: [N2] })
  assert.deepEqual(result, {
    ok: true,
    removed: [{ version: N2, bytes: n2.sizeBytes }],
    failed: [],
    freedBytes: n2.sizeBytes,
    freedPhysicalBytes: n2.sizeBytes,
    storePruned: false,
    storeFreedBytes: 0,
    storePruneReason: '',
  })
  assert.equal(existsSync(versionDir(N2)), false)
  assert.ok(existsSync(join(STORE, 'v11', 'files', 'orphan.bin')), '没有删 pnpm 版本就不该回收 store')
  const after = await overviewNow()
  assert.equal(byVersion(after)[N2], undefined)
  assert.equal(after.storeBytes, before.storeBytes)
  assert.equal(after.storePrunePending, false)
})

test('cleanup 删 pnpm 版本：循环后只对当前 DATA/store 调一次 prune，返回释放量并刷新去重占用', async () => {
  const before = await overviewNow()
  const by = byVersion(before)
  const calls = []
  const fakePrune = async (storeDir, onLog) => {
    calls.push(storeDir)
    if (typeof onLog === 'function') onLog('fake pnpm store prune')
    // 模拟 pnpm store prune 清掉孤立内容（nlink=1）；与 P1 硬链接的 shared.bin 不能被清。
    rmSync(join(storeDir, 'v11', 'files', 'orphan.bin'), { force: true })
    return { pruned: true }
  }
  const result = await cleanupVersions([P2, P3], { pruneStore: fakePrune })
  assert.equal(calls.length, 1, '一次清理只回收一次 store')
  assert.equal(calls[0], join(DATA, 'pnpm-store'), '只按当前 DATA 的专用 store 回收')
  assert.notEqual(calls[0], OUTSIDE_STORE, '不能按记录里的旧 storeDir 去 prune 用户全局 store')
  assert.equal(result.ok, true)
  assert.deepEqual(result.removed.map((item) => item.version).sort(), [P2, P3].sort())
  assert.equal(result.failed.length, 0)
  assert.equal(result.freedBytes, by[P2].sizeBytes + by[P3].sizeBytes)
  assert.equal(result.storePruned, true)
  assert.equal(result.storeFreedBytes, ORPHAN_BYTES, '回收释放量 = prune 前后 store 逻辑字节之差')
  assert.equal(result.storePruneReason, '')
  assert.equal(existsSync(versionDir(P2)), false)
  assert.equal(existsSync(versionDir(P3)), false)
  // DATA 之外的「旧 store / 用户全局 store」必须原封不动。
  assert.equal(existsSync(join(OUTSIDE_STORE, 'marker.bin')), true)
  // 仍被 P1 硬链接的内容还在。
  assert.equal(existsSync(join(STORE, 'v11', 'files', 'shared.bin')), true)

  const after = await overviewNow()
  assert.equal(after.operation, null)
  assert.equal(after.storePrunePending, false)
  assert.deepEqual(after.reclaimable.map((item) => item.version), [P0])
  assert.equal(after.storeBytes, before.storeBytes - ORPHAN_BYTES, 'overview 的 storeBytes 已按回收后的磁盘刷新')
  assert.equal(byVersion(after)[P1].sizeSharedBytes, SHARED_BYTES, '保留的 pnpm 版本共享字节不受影响')
  assert.equal(byVersion(after)[P1].canOptimize, false)
  // 配置里去掉了已删版本。
  const config = JSON.parse(readFileSync(join(DATA, 'config.json'), 'utf8'))
  assert.deepEqual(config.versions.slice().sort(), [P1, N1, P0].sort())
})

test('cleanup 回收 store 抛错：版本照删、整单不失败、原因写进结果与日志，锁正常释放', async () => {
  const p0 = byVersion(await overviewNow())[P0]
  const result = await cleanupVersions([P0], { pruneStore: async () => { throw new Error('pnpm store prune 崩了') } })
  assert.equal(result.ok, true)
  assert.deepEqual(result.removed, [{ version: P0, bytes: p0.sizeBytes }])
  assert.equal(result.freedBytes, p0.sizeBytes)
  assert.equal(result.storePruned, false)
  assert.equal(result.storeFreedBytes, 0)
  assert.match(result.storePruneReason, /error:.*pnpm store prune 崩了/)
  assert.equal(existsSync(versionDir(P0)), false)
  const after = await overviewNow()
  assert.equal(after.operation, null, '失败路径不能卡住 cleanupState')
  assert.equal(after.storePrunePending, true, '回收失败置 pending，可稍后手动重试')
  assert.equal(after.installed.some((item) => item.version === P0), false)
})

test('pruneVersions 自动清理：只删 npm 不调 prune；删了 pnpm 才回收一次；回收失败不影响清理结果', async () => {
  // 清掉前面 mark 的 pending，单看自动清理本身的行为。
  assert.equal((await overviewNow()).storePrunePending, true)

  // Round A：只删 npm 版本 → 不调用 prune。
  const N3 = '0.2.0'
  const N4 = '0.1.9'
  writeVersion(N3)
  writeVersion(N4)
  const configA = { versions: [P1, N1, N3, N4] }
  writeFileSync(join(DATA, 'config.json'), JSON.stringify(configA), 'utf8')
  let calls = []
  const removedA = await pruneVersions(configA, { pruneStore: async (dir) => { calls.push(dir); return { pruned: true } } })
  assert.deepEqual(removedA.slice().sort(), [N3, N4].sort())
  assert.equal(calls.length, 0, '没有删 pnpm 版本就不回收 store')
  assert.deepEqual(configA.versions, [P1, N1])
  assert.equal(existsSync(versionDir(N3)), false)
  assert.equal(existsSync(versionDir(N4)), false)

  // Round B：删了 pnpm 版本 P4 → 回收一次，目标是当前 DATA/pnpm-store。
  const P4 = '0.2.1'
  const N5 = '0.1.8'
  writeVersion(P4, { installer: 'pnpm', storeDir: STORE })
  writeVersion(N5)
  const configB = { versions: [P1, N1, P4, N5] }
  writeFileSync(join(DATA, 'config.json'), JSON.stringify(configB), 'utf8')
  calls = []
  const removedB = await pruneVersions(configB, { pruneStore: async (dir) => { calls.push(dir); return { pruned: true } } })
  assert.deepEqual(removedB.slice().sort(), [P4, N5].sort())
  assert.deepEqual(calls, [STORE])
  assert.deepEqual(configB.versions, [P1, N1])
  assert.equal(existsSync(versionDir(P4)), false)

  // Round C：回收失败只写日志，不影响自动清理返回值与配置更新。
  const P5 = '0.2.2'
  writeVersion(P5, { installer: 'pnpm', storeDir: OUTSIDE_STORE })
  const configC = { versions: [P1, N1, P5] }
  writeFileSync(join(DATA, 'config.json'), JSON.stringify(configC), 'utf8')
  calls = []
  const removedC = await pruneVersions(configC, { pruneStore: async (dir) => { calls.push(dir); throw new Error('离线了') } })
  assert.deepEqual(removedC, [P5])
  assert.deepEqual(calls, [STORE], '记录里的外部 storeDir 只用于识别安装器，不拿来当 prune 目标')
  assert.deepEqual(configC.versions, [P1, N1])
  assert.equal(existsSync(join(OUTSIDE_STORE, 'marker.bin')), true)
  assert.equal(existsSync(versionDir(P5)), false)
  assert.equal((await overviewNow()).storePrunePending, true)
})

test('pruneVersionStore：占锁回收当前 store、待回收标记复位、释放量按前后字节差计算', async () => {
  const before = await overviewNow()
  assert.equal(before.storePrunePending, true)
  const calls = []
  const result = await pruneVersionStore({
    pruneStore: async (storeDir) => {
      calls.push(storeDir)
      rmSync(join(storeDir, 'v11', 'files', 'shared.bin'), { force: true })
      return { pruned: true }
    },
  })
  assert.deepEqual(calls, [STORE])
  assert.equal(result.ok, true)
  assert.equal(result.storePruned, true)
  assert.equal(result.storePruneReason, '')
  assert.equal(result.storeFreedBytes, SHARED_BYTES)
  assert.equal(result.storeBytes, before.storeBytes - SHARED_BYTES)
  const after = await overviewNow()
  assert.equal(after.storePrunePending, false)
  assert.equal(after.storeBytes, result.storeBytes)
  assert.equal(after.operation, null)
  // P1 的硬链接文件本体还在版本里（没被回收误删）。
  assert.equal(existsSync(join(versionDir(P1), 'shared.bin')), true)
  assert.equal(existsSync(join(OUTSIDE_STORE, 'marker.bin')), true)
})

test('POST /api/versions/store/prune：store 不存在时软跳过并返回说明；短时间重复调用被限流', async () => {
  const moved = `${STORE}-moved`
  renameSync(STORE, moved)
  try {
    const first = await call('/api/versions/store/prune', {})
    assert.equal(first.status, 200)
    assert.equal(first.data.ok, true)
    assert.equal(first.data.storePruned, false)
    assert.equal(first.data.storePruneReason, 'store-missing')
    assert.equal(first.data.storeFreedBytes, 0)
    assert.equal(first.data.storeBytes, 0)
    assert.equal((await overviewNow()).operation, null)
    const second = await call('/api/versions/store/prune', {})
    assert.equal(second.status, 429)
    assert.match(second.data.error, /刚回收过/)
    assert.equal(existsSync(moved), true, 'store 不存在时不会误删/误建别的东西')
  } finally {
    renameSync(moved, STORE)
  }
})

test('uninstall 删 pnpm 版本：只删目录与置待回收标记（不立刻 prune），之后可由手动回收复位', async () => {
  await api('/api/launch-presets/remove', { id: PIN_ID })
  const before = await overviewNow()
  const p1 = byVersion(before)[P1]
  assert.equal(p1.canUninstall, true, '解除钉住后仅占保留名额的版本可显式卸载')
  assert.equal(p1.canOptimize, false, 'pnpm 版本即使可卸载也仍不能优化依赖')
  const result = await api('/api/uninstall', { version: P1 })
  assert.deepEqual(result, { ok: true })
  assert.equal(existsSync(versionDir(P1)), false)
  const after = await overviewNow()
  assert.equal(byVersion(after)[P1], undefined)
  assert.equal(after.storePrunePending, true, '卸载 pnpm 版本后提示还有孤立 store 内容可回收')
  assert.ok(existsSync(join(STORE, 'v11', 'index.db')), '卸载本身不立刻回收 store')
  // 手动回收一次复位（注入成功结果；store 目录仍在所以不会走 store-missing）。
  const pruned = await pruneVersionStore({ pruneStore: async () => ({ pruned: true }) })
  assert.equal(pruned.storePruned, true)
  assert.equal((await overviewNow()).storePrunePending, false)
})

test('并发竞态：安装占位窗口内 cleanup / prune-store / optimize / uninstall / start 都被挡；反向清理中安装也被挡；释放后恢复', async () => {
  // 准备：N1 已装；补 npm 版本 R1 占满保留名额，R2 可清理（用来验证占位窗口内 cleanup 不会删它），
  // P9 是可清理的 pnpm 版本，稍后让 cleanup 卡在 prune 阶段来构造「先 cleanup 再 install」。
  const R1 = '0.2.0'
  const R2 = '0.1.0'
  const P9 = '0.1.5'
  writeVersion(R1)
  writeVersion(R2)
  writeVersion(P9, { installer: 'pnpm', storeDir: STORE })
  writeFileSync(join(DATA, 'config.json'), JSON.stringify({ versions: [N1, R1, R2, P9] }), 'utf8')
  const roster = await overviewNow()
  assert.deepEqual(roster.reclaimable.map((item) => item.version).sort(), [P9, R2].sort())

  // ---- 方向一：安装已进入包装但还卡在 await（模拟 plugins-packs await loadConfig 的窗口）----
  const PENDING = '0.3.0-rc.99'
  let releaseInner
  const innerGate = new Promise((resolve) => { releaseInner = resolve })
  const innerCalls = []
  const pendingPromise = runVersionInstall(PENDING, async (ver) => {
    innerCalls.push(ver)
    await innerGate
    return { ok: true }
  })
  try {
    assert.deepEqual(innerCalls, [PENDING], '占位必须在进入 inner 前同步建立')
    // overview：operation 反映安装占位；冲突期间可清理集合为空、按钮全部禁用。
    const during = await overviewNow()
    assert.equal(during.operation?.kind, 'install')
    assert.equal(during.operation?.version, PENDING)
    assert.equal(during.operation?.phase, 'resolve')
    assert.deepEqual(during.reclaimable, [])
    const duringBy = byVersion(during)
    assert.equal(duringBy[R2].canCleanup, false)
    assert.equal(duringBy[R2].canUninstall, false)
    assert.equal(duringBy[R1].canOptimize, false)

    // cleanup：点名与自动清理都 409，目录一个都不能少。
    for (const body of [{ versions: [R2] }, {}]) {
      const denied = await call('/api/versions/cleanup', body)
      assert.equal(denied.status, 409)
      assert.match(denied.data.error, new RegExp(`正在安装 ${PENDING.replace(/\./g, '\\.')}`))
      assert.equal(existsSync(versionDir(R2)), true)
      assert.equal(existsSync(versionDir(P9)), true)
    }

    // 手动回收 store 也被占位挡住（直接调导出函数，不经过路由层节流）。
    await assert.rejects(pruneVersionStore(), /正在安装/)

    // optimize（npm 版本）：被挡，不占锁、不跑 npm dedupe。
    const deniedOptimize = await call('/api/versions/optimize', { version: R1 })
    assert.notEqual(deniedOptimize.status, 200)
    assert.match(deniedOptimize.data.error, /正在安装/)

    // uninstall：被挡，可清理的 R2 也不能被删。
    const deniedUninstall = await call('/api/uninstall', { version: R2 })
    assert.notEqual(deniedUninstall.status, 200)
    assert.match(deniedUninstall.data.error, /正在安装/)
    assert.equal(existsSync(versionDir(R2)), true)

    // start：被挡，不拉起任何实例。
    const deniedStart = await call('/api/start', { version: R2 })
    assert.notEqual(deniedStart.status, 200)
    assert.match(deniedStart.data.error, /正在安装/)
    assert.deepEqual((await api('/api/state')).instances, [])

    // 重复安装：pending 期间直接拒绝，不进入第二个 inner。
    let secondInner = 0
    await assert.rejects(
      runVersionInstall('0.3.0-rc.98', async () => { secondInner += 1 }),
      new RegExp(`正在安装 ${PENDING.replace(/\./g, '\\.')}`),
    )
    assert.equal(secondInner, 0)
    // 真实 HTTP /api/install 也走同一占位拒绝，不创建目标目录。
    const deniedInstall = await call('/api/install', { version: '0.3.0-rc.97' })
    assert.notEqual(deniedInstall.status, 200)
    assert.match(deniedInstall.data.error, /正在安装/)
    assert.equal(existsSync(versionDir('0.3.0-rc.97')), false)
    assert.equal(existsSync(versionDir(R2)), true)
  } finally {
    releaseInner()
    assert.deepEqual(await pendingPromise, { ok: true })
  }

  // ---- 占位释放后恢复正常 ----
  await new Promise((resolve) => setImmediate(resolve))
  const afterRelease = await overviewNow()
  assert.equal(afterRelease.operation, null, '安装结束后必须清掉 pendingVersionInstall')
  assert.deepEqual(afterRelease.reclaimable.map((item) => item.version).sort(), [P9, R2].sort())

  // ---- 方向二：先 cleanup（卡在回收 store 阶段）再 install → 安装被拒，不进入 inner ----
  let releasePrune
  const pruneGate = new Promise((resolve) => { releasePrune = resolve })
  const cleanupPromise = cleanupVersions([P9], {
    pruneStore: async () => {
      await pruneGate
      return { pruned: false, reason: 'skipped' }
    },
  })
  try {
    // 等 cleanup 走到被 prune gate 卡住的阶段（loadConfig / 删除 / 保存都完成后才会进 prune-store）。
    let duringCleanup = null
    const deadline = Date.now() + 5000
    while (Date.now() < deadline) {
      duringCleanup = await overviewNow()
      if (duringCleanup.operation?.phase === 'prune-store') break
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    assert.equal(duringCleanup.operation?.kind, 'cleanup')
    assert.equal(duringCleanup.operation?.phase, 'prune-store')
    let reverseInner = 0
    await assert.rejects(
      runVersionInstall('0.3.0-rc.96', async () => { reverseInner += 1 }),
      /正在清理旧版本/,
    )
    assert.equal(reverseInner, 0, '清理持锁时不能进入安装 inner')
    const reverseHttp = await call('/api/install', { version: '0.3.0-rc.96' })
    assert.notEqual(reverseHttp.status, 200)
    assert.match(reverseHttp.data.error, /正在清理旧版本/)
    assert.equal(existsSync(versionDir('0.3.0-rc.96')), false, '被拒的安装不能落目录')
    assert.equal(existsSync(versionDir(R2)), true)
  } finally {
    releasePrune()
    const cleanupResult = await cleanupPromise
    assert.equal(cleanupResult.ok, true)
    assert.deepEqual(cleanupResult.removed.map((item) => item.version), [P9])
  }

  // ---- 清理结束后：安装可为（注入替身验证占位已清）；换回失败的 inner 也必须清占位 ----
  let recoveredInner = 0
  await runVersionInstall('0.3.0-rc.96', async () => { recoveredInner += 1 })
  assert.equal(recoveredInner, 1)
  await assert.rejects(runVersionInstall('0.3.0-rc.95', async () => { throw new Error('模拟安装失败') }), /模拟安装失败/)
  assert.equal((await overviewNow()).operation, null, '安装失败路径也必须清掉占位')

  // ---- 最终恢复正常清理：R2 没有 pnpm 记录，不会被回收失败影响 ----
  const cleaned = await api('/api/versions/cleanup', { versions: [R2] })
  assert.equal(cleaned.ok, true)
  assert.deepEqual(cleaned.removed.map((item) => item.version), [R2])
  assert.equal(existsSync(versionDir(R2)), false)
  assert.equal((await overviewNow()).operation, null)
})

test('defaultShareVersionInstall：直接在最终目录安装以保住 pnpm 绝对链接，失败时恢复原 npm 版本', async () => {
  const T1 = '0.3.1-share-a'
  const T2 = '0.3.1-share-b'
  writeVersion(T1, { installer: 'npm' })
  writeVersion(T2, { installer: 'npm' })
  const installed = []
  const fakePnpmInstall = async (root, name, range, onLog, options) => {
    installed.push({ root, name, range, options })
    // 模拟 pnpm 在 Windows 上的 .pnpm 布局：顶层包是指向安装根目录内绝对路径的目录链接。
    // 只有安装根 root 就是最终版本目录（不能是装完再 rename 的暂存目录）时链接才解析得到。
    const real = join(root, 'node_modules', '.pnpm', `dsh@${range}`, 'node_modules', '@deepseek-ai', 'dsh')
    mkdirSync(join(real, 'lib'), { recursive: true })
    writeFileSync(join(real, 'lib', 'bin.js'), `// shared ${range}\n`)
    mkdirSync(join(root, 'node_modules', '@deepseek-ai'), { recursive: true })
    symlinkSync(real, join(root, 'node_modules', '@deepseek-ai', 'dsh'), process.platform === 'win32' ? 'junction' : 'dir')
    writeFileSync(join(root, '.dsh-install.json'), JSON.stringify({
      schema: 1, installer: 'pnpm', pnpmVersion: '11.28.5', storeDir: STORE,
    }))
    onLog?.('staged install', { phase: 'download', done: 1, total: 1 })
  }
  await defaultShareVersionInstall(T1, fakePnpmInstall)
  assert.equal(installed.length, 1)
  assert.equal(installed[0].root, versionDir(T1), '必须直接在最终版本目录安装，链接目标才不会在换目录后失效')
  assert.equal(installed[0].range, T1)
  assert.equal(installed[0].options.installer, 'pnpm')
  const sharedBin = join(versionDir(T1), 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
  assert.equal(existsSync(sharedBin), true, '转换成功后 lib/bin.js 必须真实存在且链接有效')
  assert.equal(readFileSync(sharedBin, 'utf8'), `// shared ${T1}\n`)
  assert.equal(readInstallRecord(versionDir(T1)).installer, 'pnpm')

  const oldBinPath = join(versionDir(T2), 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
  const oldBin = readFileSync(oldBinPath, 'utf8')
  await assert.rejects(defaultShareVersionInstall(T2, async (root) => {
    mkdirSync(join(root, 'node_modules', '.pnpm', 'half'), { recursive: true })
    writeFileSync(join(root, 'partial'), 'half')
    throw new Error('下载中断')
  }), /下载中断/)
  assert.equal(readFileSync(oldBinPath, 'utf8'), oldBin, '失败保留原 npm 版本入口与内容')
  assert.equal(readInstallRecord(versionDir(T2)).installer, 'npm', '失败保留原 npm 安装记录')
  assert.equal(existsSync(join(versionDir(T2), 'partial')), false, '失败清掉装了一半的新目录')
  const leftovers = existsSync(join(DATA, 'tmp')) ? readdirSync(join(DATA, 'tmp')).filter((name) => name.includes(T2)) : []
  assert.deepEqual(leftovers, [], '失败后不留备份或暂存目录')
  // defaultShareVersionInstall 失败会标待回收，清掉以便后续孤儿阈值测试从干净状态开始
  await pruneVersionStore({ pruneStore: async () => ({ pruned: true }) })
})

test('P0/P1 服务端集成：磁盘孤儿阈值持久化 pending、plugin-profile 随删同步、外围缓存 HTTP 接口与隔离缓存不计入版本占用', async () => {
  // 1) pnpm-cache / npm-cache 不计入版本占用，外围缓存接口能统计并安全清理
  const cachePnpm = join(DATA, 'pnpm-cache', 'v11', 'meta.json')
  const cacheNpm = join(DATA, 'npm-cache', '_cacache', 'entry')
  mkdirSync(join(cachePnpm, '..'), { recursive: true })
  mkdirSync(join(cacheNpm, '..'), { recursive: true })
  writeFileSync(cachePnpm, Buffer.alloc(1234, 2))
  writeFileSync(cacheNpm, Buffer.alloc(2345, 3))

  const beforeOverview = await overviewNow()
  const beforeCache = await api('/api/versions/peripheral-cache')
  assert.ok(beforeCache.items.some((item) => item.key === 'pnpm-cache' && item.bytes === 1234))
  assert.ok(beforeCache.items.some((item) => item.key === 'npm-cache' && item.bytes === 2345))
  // 加上隔离缓存后，versions totalBytes / storeBytes 仍不受影响
  assert.equal(beforeOverview.storeBytes, (await overviewNow()).storeBytes)

  const cleanedCache = await api('/api/versions/peripheral-cache/cleanup', { keys: ['pnpm-cache', 'npm-cache'] })
  assert.equal(cleanedCache.ok, true)
  assert.equal(cleanedCache.freedBytes, 1234 + 2345)
  assert.equal(existsSync(join(DATA, 'pnpm-cache')), false)
  assert.equal(existsSync(join(DATA, 'npm-cache')), false)

  // 2) 磁盘孤儿超过阈值（> 4 MiB）即使 storePrunePending 内存标记为 false 也应感知并透出 storeOrphanBytes
  assert.equal(beforeOverview.storePrunePending, false)
  const bigOrphan = join(STORE, 'v11', 'files', 'zz', 'big-orphan.bin')
  mkdirSync(join(bigOrphan, '..'), { recursive: true })
  writeFileSync(bigOrphan, Buffer.alloc(4 * 1024 * 1024 + 1024, 5))
  // 更新 index.db 刷新 store 指纹（模拟上次进程残留）
  writeFileSync(join(STORE, 'v11', 'index.db'), 'idx-big-orphan')
  const withOrphan = await overviewNow()
  assert.equal(withOrphan.storePrunePending, true, '磁盘孤儿超阈值必须自动提示待回收')
  assert.ok(withOrphan.storeOrphanBytes > 4 * 1024 * 1024)
  assert.ok(withOrphan.storeOrphanFiles >= 1)
  await pruneVersionStore({
    pruneStore: async (dir) => {
      rmSync(bigOrphan, { force: true })
      writeFileSync(join(dir, 'v11', 'index.db'), 'idx-after-prune')
      return { pruned: true }
    },
  })
  assert.equal((await overviewNow()).storePrunePending, false)

  // 3) 清理版本同步删除 APP_DIR/plugin-profile/<ver>@*.json，且不影响其他版本
  const ppDir = join(APP, 'plugin-profile')
  mkdirSync(ppDir, { recursive: true })
  const V_DEL = '0.3.1-pp-del'
  const V_KEEP = '0.3.1-pp-keep'
  writeVersion(V_DEL, { installer: 'npm' })
  writeVersion(V_KEEP, { installer: 'npm' })
  writeFileSync(join(ppDir, `${V_DEL}@web.json`), '{}')
  writeFileSync(join(ppDir, `${V_KEEP}@web.json`), '{}')
  const cfg = JSON.parse(readFileSync(join(DATA, 'config.json'), 'utf8'))
  writeFileSync(join(DATA, 'config.json'), JSON.stringify({ versions: [V_KEEP, ...cfg.versions.filter((v) => v !== V_DEL), V_DEL] }))
  await api('/api/uninstall', { version: V_DEL })
  assert.equal(existsSync(join(ppDir, `${V_DEL}@web.json`)), false, '卸载时同步删 plugin-profile')
  assert.equal(existsSync(join(ppDir, `${V_KEEP}@web.json`)), true, '保留版本的 plugin-profile 不受影响')

  // 4) reconcileStartupNpmBackups 可恢复缺失版本
  const V_REC = '0.3.1-rec'
  const recBak = join(DATA, 'tmp', `npm-backup-${V_REC}-999999-1700000000`)
  mkdirSync(join(recBak, 'node_modules', '@deepseek-ai', 'dsh', 'lib'), { recursive: true })
  writeFileSync(join(recBak, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'), '// recovered\n')
  const recRes = await reconcileStartupNpmBackups({ isPidAlive: () => false })
  assert.deepEqual(recRes.restored, [V_REC])
  assert.equal(existsSync(join(versionDir(V_REC), 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')), true)
  assert.equal(existsSync(recBak), false)
})
