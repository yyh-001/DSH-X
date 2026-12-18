/**
 * M1 版本管理后端：GET /api/versions/overview、POST /api/versions/cleanup、POST /api/uninstall 的保护判定。
 *
 * 用假 dsh + 临时数据目录跑真 HTTP 接口：保留规则（启动项钉住 / 回退 / 环境固定 / 运行中 / 保留名额）
 * 必须由 version-retention.js 一份规则同时喂给概述、自动清理、手动清理和卸载拦截；系统全局安装不能被清理。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import { isolateUserHome } from './isolated-home.mjs'
import { explainVersionsToKeep, isLocalVersionInstance, isLocalVersionLaunchPreset } from '../src/services/version-retention.js'

const FAKE_DSH = `import { createServer } from 'node:http'
const srv = createServer((req, res) => {
  res.setHeader('content-type', 'text/html; charset=utf-8')
  res.end('<!doctype html><html><body>fake dsh</body></html>')
})
const at = process.argv.indexOf('--port')
srv.listen(at >= 0 ? Number(process.argv[at + 1]) : 0, '127.0.0.1', () => {
  const { port } = srv.address()
  console.log(\`dsh web: http://127.0.0.1:\${port}/?token=fake\`)
})
`

function freePort() {
  return new Promise((resolve) => {
    const probe = createServer()
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address()
      probe.close(() => resolve(port))
    })
  })
}

const A = '0.3.0-rc.6' // 排最前（刚安装）→ 仅占保留名额
const B = '0.3.0-rc.5' // 环境固定 + 保留名额
const C = '0.3.0-rc.4' // 启动项钉住
const D = '0.3.0-rc.3' // 启动项最近使用（回退）
const E = '0.3.0-rc.2' // 启动项上一次使用（回退）
const F = '0.3.0-rc.1' // 未使用，可清理；后面拿来验证运行中保护
const G = '0.3.0-rc.0' // 未使用，可清理
const VERSIONS = [A, B, C, D, E, F, G]
const SYSTEM = '9.9.9'
const ROLLBACK_ID = 'a'.repeat(16)
const PIN_ID = 'b'.repeat(16)
const REMOTE_SSH_ID = 'c'.repeat(16)
const REMOTE_WSL_ID = 'd'.repeat(16)

test('保留规则 helper：各来源给出可读中文原因与引用；环境 / 名额 / 回退 / 运行分得清', () => {
  const versions = ['0.3.0-rc.7', '0.3.0-rc.6', '0.3.0-rc.5', '0.3.0-rc.4', '0.3.0-rc.3', '0.3.0-rc.2', '0.3.0-rc.1']
  const result = explainVersionsToKeep(versions, {
    running: [{ version: '0.3.0-rc.2', id: '0.3.0-rc.2@web', profile: 'web', status: 'running' }],
    launchPresets: [
      { id: ROLLBACK_ID, name: '日常', version: 'auto', usedVersion: '0.3.0-rc.3', prevVersion: '0.3.0-rc.2' },
      { id: PIN_ID, name: '旧版专用', version: '0.3.0-rc.4' },
    ],
    environments: [{ id: 'work-env', name: '工作环境', version: '0.3.0-rc.5' }],
    limit: 2,
  })
  // 名额：刚装的 rc.7 + 其余最高 rc.6；rc.1 没人用、不在名额里，才是真正可清理的。
  assert.deepEqual([...result.keep].sort(), ['0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.4', '0.3.0-rc.5', '0.3.0-rc.6', '0.3.0-rc.7'])
  const codes = (version) => (result.reasons.get(version) || []).map((reason) => reason.code)
  assert.deepEqual(codes('0.3.0-rc.7'), ['keep-quota'])
  assert.equal(result.reasons.get('0.3.0-rc.7')[0].label, '保留名额（刚安装的版本）')
  assert.deepEqual(codes('0.3.0-rc.6'), ['keep-quota'])
  assert.equal(result.reasons.get('0.3.0-rc.6')[0].label, '保留名额（保留最近 2 个版本）')
  assert.deepEqual(codes('0.3.0-rc.5'), ['environment'])
  assert.deepEqual(result.reasons.get('0.3.0-rc.5')[0], { code: 'environment', label: '被环境「工作环境」固定', refId: 'work-env', name: '工作环境' })
  assert.deepEqual(result.reasons.get('0.3.0-rc.4'), [{ code: 'launch-pinned', label: '被启动项「旧版专用」钉住', refId: PIN_ID, name: '旧版专用' }])
  assert.deepEqual(result.reasons.get('0.3.0-rc.3'), [{ code: 'launch-used', label: '启动项「日常」最近使用的版本（回退保留）', refId: ROLLBACK_ID, name: '日常' }])
  assert.deepEqual(codes('0.3.0-rc.2'), ['running', 'launch-prev'])
  assert.deepEqual(result.reasons.get('0.3.0-rc.2')[0], { code: 'running', label: '正在运行（实例「web」）', refId: '0.3.0-rc.2@web', name: 'web' })
  assert.deepEqual(result.reasons.get('0.3.0-rc.2')[1], { code: 'launch-prev', label: '启动项「日常」上一次使用的版本（回退保留）', refId: ROLLBACK_ID, name: '日常' })
  assert.equal(result.reasons.get('0.3.0-rc.1'), undefined)
  // usage 与原因同源：实例 / 启动项 / 回退 / 环境各有自己的 id 与名字。
  assert.deepEqual(result.usage.get('0.3.0-rc.7'), undefined)
  assert.deepEqual(result.usage.get('0.3.0-rc.6'), undefined)
  assert.deepEqual(result.usage.get('0.3.0-rc.5'), [{ kind: 'environment', id: 'work-env', name: '工作环境' }])
  assert.deepEqual(result.usage.get('0.3.0-rc.4'), [{ kind: 'launch-preset', id: PIN_ID, name: '旧版专用' }])
  assert.deepEqual(result.usage.get('0.3.0-rc.3'), [{ kind: 'rollback', id: ROLLBACK_ID, name: '日常' }])
  assert.deepEqual(result.usage.get('0.3.0-rc.2'), [
    { kind: 'instance', id: '0.3.0-rc.2@web', name: 'web', running: true },
    { kind: 'rollback', id: ROLLBACK_ID, name: '日常' },
  ])
  // 同一启动项同时钉住又「最近用过」同一个版本：只留钉住那一条，不重复显示。
  const same = explainVersionsToKeep(['0.2.0', '0.1.0'], {
    launchPresets: [{ id: PIN_ID, name: '旧版专用', version: '0.1.0', usedVersion: '0.1.0' }],
    limit: 2,
  })
  // 这里 0.1.0 同时也在保留名额里，所以先有 keep-quota；重点是同一个启动项只出了 launch-pinned 一条，没有再加回退。
  assert.deepEqual(same.reasons.get('0.1.0').map((reason) => reason.code), ['keep-quota', 'launch-pinned'])
  assert.deepEqual(same.usage.get('0.1.0'), [{ kind: 'launch-preset', id: PIN_ID, name: '旧版专用' }])
  // quota:false 只算保护，不排名额（给系统安装 / 手动卸载判定用）。
  const protectionOnly = explainVersionsToKeep(versions, {
    environments: [{ id: 'work-env', name: '工作环境', version: '0.3.0-rc.5' }],
    quota: false,
  })
  assert.deepEqual([...protectionOnly.keep], ['0.3.0-rc.5'])
  assert.deepEqual([...protectionOnly.reasons.keys()], ['0.3.0-rc.5'])
  // 名额排序按 semver 而不是字符串：alpha.10 比 alpha.2 新，优先占名额。
  assert.deepEqual([...explainVersionsToKeep(['0.1.6-alpha.2', '0.1.6-alpha.10', '0.1.5'], { limit: 2 }).keep].sort(), ['0.1.6-alpha.10', '0.1.6-alpha.2'])
})

test('本地版本信号过滤：SSH/WSL/远端 core 实例与远端启动项不参与本地版本保留', () => {
  assert.equal(isLocalVersionInstance({ version: '0.3.0-rc.1' }), true, '无 backend 的本机实例算本地')
  assert.equal(isLocalVersionInstance({ version: '0.3.0-rc.1', backend: 'local' }), true)
  assert.equal(isLocalVersionInstance({ version: '0.3.0-rc.1', backend: 'ssh' }), false)
  assert.equal(isLocalVersionInstance({ version: '0.3.0-rc.1', backend: 'wsl' }), false)
  assert.equal(isLocalVersionInstance({ version: '0.3.0-rc.1', remoteCore: {} }), false)
  assert.equal(isLocalVersionLaunchPreset({ id: 'x' }), true)
  assert.equal(isLocalVersionLaunchPreset({ id: 'x', backend: 'local' }), true)
  assert.equal(isLocalVersionLaunchPreset({ id: 'x', backend: 'ssh' }), false)
  assert.equal(isLocalVersionLaunchPreset({ id: 'x', backend: 'wsl' }), false)

  // 直接跑 server.js 的 versionRetentionSignals：远端实例与远端启动项都要被过滤掉
  const source = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8')
  const start = source.indexOf('function versionRetentionSignals(settings) {')
  const end = source.indexOf('\n}\n', start)
  assert.ok(start > 0 && end > start, 'server.js 应有 versionRetentionSignals')
  const ctx = vm.createContext({
    instanceList: () => [
      { version: '0.3.0-rc.1', profile: 'web', status: 'running' },
      { version: '0.3.0-rc.1', profile: 'web', status: 'running', backend: 'ssh', remoteCore: {} },
      { version: '0.3.0-rc.1', profile: 'web', status: 'starting', backend: 'wsl' },
      { version: '0.3.0-rc.1', profile: 'web', status: 'running', remoteCore: {} },
    ],
    safeLaunchPresets: (list) => list,
    environmentStore: () => ({ list: () => [] }),
    effectivePlugins: (env) => env,
    safeKeepVersions: () => 2,
    isLocalVersionInstance,
    isLocalVersionLaunchPreset,
  })
  vm.runInContext(source.slice(start, end + 3), ctx)
  const signals = ctx.versionRetentionSignals({
    keepVersions: 2,
    launchPresets: [
      { id: 'local-1', backend: 'local', version: '0.3.0-rc.1' },
      { id: 'local-old', version: '0.3.0-rc.1' },
      { id: 'remote-ssh', backend: 'ssh', version: '0.3.0-rc.1', usedVersion: '0.3.0-rc.1', prevVersion: '0.3.0-rc.1' },
      { id: 'remote-wsl', backend: 'wsl', version: '0.3.0-rc.1', usedVersion: '0.3.0-rc.1', prevVersion: '0.3.0-rc.1' },
    ],
  })
  assert.equal(signals.running.length, 1, '只有本机实例进入 running 信号')
  assert.deepEqual(signals.launchPresets.map((item) => item.id), ['local-1', 'local-old'], '只留本机启动项')
  assert.equal(signals.limit, 2)
})

// ---- 真接口：隔离数据目录、假 dsh、一个系统全局安装 ----
const appDir = mkdtempSync(join(tmpdir(), 'dsh-version-api-'))
const APP = isolateUserHome(appDir)
const DATA = join(appDir, 'data')
const HOME = join(appDir, 'home')
process.env.APPDATA = appDir
process.env.LOCALAPPDATA = appDir
process.env.npm_config_prefix = join(appDir, 'global')
// 管理页端口与假 dsh 的自动端口都别撞上机器上正在跑的服务
process.env.PORT = String(await freePort())
process.env.DSH_SKIP_RSS_PROBE = '1'
mkdirSync(APP, { recursive: true })
mkdirSync(HOME, { recursive: true })
mkdirSync(join(APP, 'envs', 'work-env'), { recursive: true })

const versionDir = (version) => join(DATA, 'versions', version)
for (const version of VERSIONS) {
  const lib = join(versionDir(version), 'node_modules', '@deepseek-ai', 'dsh', 'lib')
  mkdirSync(lib, { recursive: true })
  writeFileSync(join(lib, 'bin.js'), FAKE_DSH, 'utf8')
  // 给每个版本不同大小的可见文件，占用统计与 freedBytes 才有区分度
  writeFileSync(join(versionDir(version), 'payload.bin'), Buffer.alloc(VERSIONS.indexOf(version) * 128 + 64))
}
// 系统全局安装：不归启动器管，不进 reclaimable，也不能被 cleanup 删掉。
const globalDsh = join(process.env.npm_config_prefix, 'node_modules', '@deepseek-ai', 'dsh')
mkdirSync(join(globalDsh, 'lib'), { recursive: true })
writeFileSync(join(globalDsh, 'lib', 'bin.js'), '// 假的全局 dsh\n', 'utf8')
writeFileSync(join(globalDsh, 'package.json'), JSON.stringify({ version: SYSTEM }), 'utf8')

// 可清理版本 G 的编译缓存与固定端口：清理后要一起收走。
mkdirSync(join(DATA, 'compile-cache', G), { recursive: true })
writeFileSync(join(DATA, 'compile-cache', G, 'v8.bin'), 'cache', 'utf8')

writeFileSync(join(DATA, 'config.json'), JSON.stringify({ versions: VERSIONS }), 'utf8')
writeFileSync(join(APP, 'settings.json'), JSON.stringify({
  dataDir: DATA,
  dshHome: HOME,
  profile: 'web',
  seedMarket: false,
  autoCleanVersions: true,
  keepVersions: 2,
  instancePorts: { [`${G}@web`]: 45678 },
  launchPresets: [
    { id: ROLLBACK_ID, name: '日常', version: 'auto', profile: 'web', port: 0, usedVersion: D, prevVersion: E },
    { id: PIN_ID, name: '旧版专用', version: C, profile: 'web', port: 0 },
    // 远端启动项使用同名本地版本 F/G，记录的是远端版本，不能锁住本地 F/G。
    {
      id: REMOTE_SSH_ID, name: 'suki', version: F, usedVersion: G, prevVersion: G, profile: 'web', port: 0,
      backend: 'ssh', connectionId: 'e'.repeat(16), remoteHome: '~/.dsh', workdir: '~',
    },
    {
      id: REMOTE_WSL_ID, name: '远端 WSL', version: 'auto', usedVersion: F, prevVersion: G, profile: 'web', port: 0,
      backend: 'wsl', wslDistro: 'Ubuntu', remoteHome: '~/.dsh', workdir: '~',
    },
  ],
}), 'utf8')
writeFileSync(join(APP, 'envs', 'work-env', 'environment.json'), JSON.stringify({
  schema: 1,
  id: 'work-env',
  name: '工作环境',
  updateChannel: 'latest',
  base: { dshVersion: B, dependencies: {}, bundles: [] },
  delta: {},
}), 'utf8')

const { startServer, stopAll } = await import('../src/server.js')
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

test('overview：已装列表、占用、引用、保留原因、可清理集合与自动清理设置一次给齐', async () => {
  const overview = await api('/api/versions/overview')
  const by = Object.fromEntries(overview.installed.map((item) => [item.version, item]))
  assert.deepEqual(Object.keys(by).sort(), [...VERSIONS, SYSTEM].sort())
  assert.equal(overview.operation, null)
  assert.deepEqual(overview.autoClean, { enabled: true, keep: 2 })
  assert.equal(overview.versionInstallMethod, 'pnpm', '安装方式默认 pnpm 共享存储优先')

  // 系统全局安装：managed:false，不统计占用、不进入可清理集合，但允许走原有系统卸载。
  assert.deepEqual(by[SYSTEM], {
    version: SYSTEM, managed: false, installKind: 'system', installer: '', shared: false,
    sizeBytes: null, sizeState: 'fresh', sizeLogicalBytes: null, sizeExclusiveBytes: null, sizeSharedBytes: null,
    usage: [], protectReasons: [], canUninstall: true, canOptimize: false, pnpmEligible: false, canShareOptimize: false, canCleanup: false, running: false,
  })
  // 受管版本：占用来自 storage-stats 的 versionSizes（缓存），全部 fresh 正数。
  for (const version of VERSIONS) {
    const item = by[version]
    assert.equal(item.managed, true, version)
    assert.equal(item.installKind, 'managed', version)
    assert.equal(item.sizeState, 'fresh', version)
    assert.ok(Number.isFinite(item.sizeBytes) && item.sizeBytes > 0, `${version} 应有正数占用`)
    assert.equal(item.running, false, version)
  }
  assert.equal(overview.totalBytes, VERSIONS.reduce((sum, version) => sum + by[version].sizeBytes, 0))

  // 只有 F / G 未使用且不在保留名额里；系统安装不参与可回收字节。
  assert.deepEqual(overview.reclaimable.map((item) => item.version).sort(), [F, G].sort())
  assert.deepEqual(overview.reclaimable, [F, G].map((version) => ({ version, sizeBytes: by[version].sizeBytes })))
  assert.equal(overview.reclaimableBytes, by[F].sizeBytes + by[G].sizeBytes)

  // A：仅因保留名额在集合内 → 可显式卸载、但不能自动清理。
  assert.deepEqual(by[A].protectReasons, [{ code: 'keep-quota', label: '保留名额（刚安装的版本）' }])
  assert.equal(by[A].canUninstall, true)
  assert.equal(by[A].canCleanup, false)
  assert.equal(by[A].canOptimize, true)

  // B：环境固定 + 保留名额；usage 指到真实环境 id。
  assert.deepEqual(by[B].protectReasons, [
    { code: 'keep-quota', label: '保留名额（保留最近 2 个版本）' },
    { code: 'environment', label: '被环境「工作环境」固定', refId: 'work-env', name: '工作环境' },
  ])
  assert.deepEqual(by[B].usage, [{ kind: 'environment', id: 'work-env', name: '工作环境' }])
  assert.equal(by[B].canUninstall, false)
  assert.equal(by[B].canCleanup, false)
  assert.equal(by[B].canOptimize, true)

  // C：启动项钉住。
  assert.deepEqual(by[C].protectReasons, [{ code: 'launch-pinned', label: '被启动项「旧版专用」钉住', refId: PIN_ID, name: '旧版专用' }])
  assert.deepEqual(by[C].usage, [{ kind: 'launch-preset', id: PIN_ID, name: '旧版专用' }])
  assert.equal(by[C].canUninstall, false)
  assert.equal(by[C].canCleanup, false)

  // D / E：启动项的最近使用 / 上一次使用（回退保留）。
  assert.deepEqual(by[D].protectReasons, [{ code: 'launch-used', label: '启动项「日常」最近使用的版本（回退保留）', refId: ROLLBACK_ID, name: '日常' }])
  assert.deepEqual(by[D].usage, [{ kind: 'rollback', id: ROLLBACK_ID, name: '日常' }])
  assert.deepEqual(by[E].protectReasons, [{ code: 'launch-prev', label: '启动项「日常」上一次使用的版本（回退保留）', refId: ROLLBACK_ID, name: '日常' }])
  assert.deepEqual(by[E].usage, [{ kind: 'rollback', id: ROLLBACK_ID, name: '日常' }])
  assert.equal(by[D].canUninstall, false)
  assert.equal(by[E].canUninstall, false)

  // F / G：没有任何引用与保留原因。SSH 启动项 suki 与 WSL 远端启动项也引用了 F/G，但那是远端版本，
  // 不能占用/锁住本地同名版本（overview 与清理/卸载同源，因此 F/G 仍可手动卸载与清理）。
  for (const version of [F, G]) {
    assert.deepEqual(by[version].protectReasons, [], version)
    assert.deepEqual(by[version].usage, [], version)
    assert.equal(by[version].canUninstall, true, version)
    assert.equal(by[version].canCleanup, true, version)
    assert.equal(by[version].canOptimize, true, version)
  }
})

test('uninstall 保护：钉住 / 回退 / 环境固定都拦下并点名来源；仅占保留名额的版本允许显式卸载', async () => {
  for (const [version, pattern] of [
    [B, /不能卸载 0\.3\.0-rc\.5：.*被环境「工作环境」固定/],
    [C, /不能卸载 0\.3\.0-rc\.4：.*被启动项「旧版专用」钉住/],
    [D, /不能卸载 0\.3\.0-rc\.3：.*启动项「日常」最近使用的版本/],
    [E, /不能卸载 0\.3\.0-rc\.2：.*启动项「日常」上一次使用的版本/],
  ]) {
    const result = await call('/api/uninstall', { version })
    assert.equal(result.status, 500, `${version} 应被拦下`)
    assert.match(result.data.error, pattern)
    assert.ok(existsSync(versionDir(version)), `${version} 的目录不能被删`)
  }
  assert.deepEqual(JSON.parse(readFileSync(join(DATA, 'config.json'), 'utf8')).versions, VERSIONS, '被拦下时不改 config.versions')
  // A 只在保留名额里，没有被钉住/回退/环境固定：用户明确卸载就该放行，之后名额顺延给其他人。
  assert.equal((await call('/api/uninstall', { version: A })).status, 200)
  assert.equal(existsSync(versionDir(A)), false)
  const overview = await api('/api/versions/overview')
  const by = Object.fromEntries(overview.installed.map((item) => [item.version, item]))
  assert.equal(by[A], undefined)
  // 刚删了排最前的 A：B 变成「刚安装的版本」，仍被环境固定；名额第二席给版本号最高的 C（钉住）。
  assert.deepEqual(by[B].protectReasons.map((reason) => reason.code), ['keep-quota', 'environment'])
  assert.equal(by[B].protectReasons[0].label, '保留名额（刚安装的版本）')
  assert.equal(by[C].protectReasons.some((reason) => reason.code === 'keep-quota'), true)
  assert.deepEqual(overview.reclaimable.map((item) => item.version).sort(), [F, G].sort())
})

test('cleanup 重新校验：被保护 / 系统安装 / 未安装 / 非法入参整单拒绝，不做半截删除', async () => {
  const before = await api('/api/versions/overview')
  const rejected = async (body, status, pattern) => {
    const result = await call('/api/versions/cleanup', body)
    assert.equal(result.status, status, JSON.stringify(body))
    assert.match(result.data.error, pattern)
  }
  await rejected({ versions: [B] }, 409, /不能清理 0\.3\.0-rc\.5：.*被环境「工作环境」固定/)
  await rejected({ versions: [C] }, 409, /不能清理 0\.3\.0-rc\.4：.*被启动项「旧版专用」钉住/)
  await rejected({ versions: [D] }, 409, /不能清理 0\.3\.0-rc\.3：.*启动项「日常」最近使用的版本/)
  await rejected({ versions: [SYSTEM] }, 409, /系统全局安装/)
  await rejected({ versions: ['0.3.0-rc.99'] }, 409, /未安装或已不存在/)
  // 列表里只要混进一个不可清理的，整单拒绝：可清理的 G 也不能被顺手删掉。
  await rejected({ versions: [G, B] }, 409, /工作环境/)
  await rejected({ versions: '0.3.0-rc.0' }, 400, /版本号数组/)
  await rejected({ versions: ['../evil'] }, 400, /非法版本号/)
  assert.ok(existsSync(versionDir(G)), '整单拒绝时 G 必须还在')
  assert.deepEqual(await api('/api/versions/overview'), before, '拒绝的清理不改变任何版本状态')

  // 显式传空数组是什么都不删（与不传的区别在于：不传 = 清全部可安全清理的）。
  const empty = await api('/api/versions/cleanup', { versions: [] })
  assert.deepEqual(empty, { ok: true, removed: [], failed: [], freedBytes: 0, freedPhysicalBytes: 0, storePruned: false, storeFreedBytes: 0, storePruneReason: '' })
  assert.ok(existsSync(versionDir(G)))
})

test('运行中的版本：usage / 原因 / 按钮禁用正确；不带列表清理会跳过它；停止后才允许清理', async () => {
  const started = await api('/api/start', { version: F })
  assert.ok(started.url, '假 dsh 应已启动')
  try {
    const overview = await api('/api/versions/overview')
    const running = overview.installed.find((item) => item.version === F)
    assert.equal(running.running, true)
    assert.equal(running.canUninstall, false)
    assert.equal(running.canOptimize, false)
    assert.equal(running.canCleanup, false)
    const runningReason = running.protectReasons.find((reason) => reason.code === 'running')
    assert.equal(runningReason.label, '正在运行（实例「web」）')
    assert.equal(runningReason.refId, `${F}@web`)
    assert.equal(runningReason.name, 'web')
    assert.deepEqual(running.usage, [{ kind: 'instance', id: `${F}@web`, name: 'web', running: true }])
    assert.deepEqual(overview.reclaimable.map((item) => item.version), [G], '运行中的 F 不在可清理集合里')

    // 点名要清运行中的版本 → 409，且原因点名实例。
    const denied = await call('/api/versions/cleanup', { versions: [F] })
    assert.equal(denied.status, 409)
    assert.match(denied.data.error, new RegExp(`不能清理 ${F.replace(/\./g, '\\.')}：正在运行（实例「web」）`))
    assert.ok(existsSync(versionDir(F)))

    // 不传 versions：只清当前可安全清理的 G，运行的 F 自动跳过。
    const gSize = overview.installed.find((item) => item.version === G).sizeBytes
    const cleared = await api('/api/versions/cleanup', {})
    assert.deepEqual(cleared, { ok: true, removed: [{ version: G, bytes: gSize }], failed: [], freedBytes: gSize, freedPhysicalBytes: gSize, storePruned: false, storeFreedBytes: 0, storePruneReason: '' })
    assert.equal(existsSync(versionDir(G)), false)
    assert.equal(existsSync(join(DATA, 'compile-cache', G)), false, '编译缓存跟着删')
    assert.equal((await api('/api/state')).instancePorts[`${G}@web`], undefined, '固定端口记录跟着清')
    assert.ok(existsSync(versionDir(F)), '运行中的 F 不能被带走')
    const after = await api('/api/versions/overview')
    assert.equal(after.operation, null)
    assert.equal(after.installed.some((item) => item.version === G), false)
    assert.deepEqual(after.reclaimable, [])
    // size 缓存已刷新：被清掉的 G 不再出现，剩下的版本仍是 fresh 正数。
    assert.ok(after.installed.filter((item) => item.managed).every((item) => item.sizeState === 'fresh' && item.sizeBytes > 0))
    assert.equal(after.totalBytes, after.installed.reduce((sum, item) => sum + (Number.isFinite(item.sizeBytes) ? item.sizeBytes : 0), 0))
  } finally {
    await api('/api/stop', { version: F })
  }

  // 停下来之后 F 才进入可清理集合，点名清理返回字节数与释放合计。
  const before = await api('/api/versions/overview')
  const fEntry = before.installed.find((item) => item.version === F)
  assert.equal(fEntry.running, false)
  assert.equal(fEntry.canCleanup, true)
  const cleared = await api('/api/versions/cleanup', { versions: [F] })
  assert.deepEqual(cleared, { ok: true, removed: [{ version: F, bytes: fEntry.sizeBytes }], failed: [], freedBytes: fEntry.sizeBytes, freedPhysicalBytes: fEntry.sizeBytes, storePruned: false, storeFreedBytes: 0, storePruneReason: '' })
  assert.equal(existsSync(versionDir(F)), false)
  const final = await api('/api/versions/overview')
  assert.deepEqual(final.reclaimable, [])
  // 剩下的全是受保护版本 + 系统安装：清理可重复调用为空操作。
  assert.deepEqual(await api('/api/versions/cleanup', {}), { ok: true, removed: [], failed: [], freedBytes: 0, freedPhysicalBytes: 0, storePruned: false, storeFreedBytes: 0, storePruneReason: '' })
})
