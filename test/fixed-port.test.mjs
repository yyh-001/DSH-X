/**
 * 固定端口：在控制页给一个「版本 × profile」钉死端口，之后每次启动都落在它上面。
 *
 * 自动端口首次由系统挑选后记住，重启优先复用，保留浏览器权限和站点数据。
 * 手工钉住之后：启动参数里带的是那个端口、链接不变、重启还在原地；钉重了 /
 * 钉到管理页的端口上 / 钉给不起 web 的 profile 都要当场拒绝；端口被别的程序占着时，
 * 启动失败的原因要说得清是哪个端口（这正是这个功能最可能出的岔子）。
 *
 * 用假 dsh 跑：它把自己收到的 argv 记一行（证明启动器真的传了 --port）、按 --port 监听、
 * 打印真实的那行就绪输出，绑定失败就让 Node 的 EADDRINUSE 原样打出来。这条链路上只有
 * 启动器与 dsh 之间的协议是真的。
 */
import assert from 'node:assert/strict'
import { readEnDict } from './helpers/frontend-source.mjs'
import { isolateUserHome } from './isolated-home.mjs'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const page = readFileSync(fileURLToPath(new URL('../src/public/index.html', import.meta.url)), 'utf8')
  + '\n' + readFileSync(fileURLToPath(new URL('../src/public/version-manager.js', import.meta.url)), 'utf8')

const FAKE_DSH = `import { appendFileSync } from 'node:fs'
import { createServer } from 'node:http'
const argv = process.argv.slice(2)
try { appendFileSync(process.env.DSH_TEST_ARGV_LOG, JSON.stringify(argv) + '\\n') } catch {}
const at = argv.indexOf('--port')
const want = at >= 0 ? Number(argv[at + 1]) : 0
const srv = createServer((req, res) => {
  res.setHeader('content-type', 'text/html; charset=utf-8')
  res.end('<!doctype html><html><body>fake dsh</body></html>')
})
srv.listen(want, '127.0.0.1', () => {
  const { port } = srv.address()
  console.log(\`dsh web: http://127.0.0.1:\${port}/?token=fake\`)
})
`

const A = '0.1.6'
const B = '0.1.7'

/** 挑一个当前没人用的端口。 */
function freePort() {
  return new Promise((resolve) => {
    const probe = createServer()
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address()
      probe.close(() => resolve(port))
    })
  })
}

/** 占住一个端口当「别的程序」，返回它的端口和放手的方法。 */
function holdPort(port = 0) {
  return new Promise((resolve) => {
    const held = createServer()
    held.listen(port, '127.0.0.1', () => {
      resolve({ port: held.address().port, release: () => new Promise((done) => held.close(done)) })
    })
  })
}

/** 造一份会起 web 的自定义 profile（清单里有 dsh-web-app）。 */
function makeWebProfile(name) {
  const dir = join(HOME, 'profiles', name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name: `dsh-profile-${name}`,
    private: true,
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'] } },
  }), 'utf8')
  return name
}

// 环境要在 import server.js 之前摆好：APP_DIR / 版本目录 / dsh 用户目录都是模块加载时定的
const appDir = mkdtempSync(join(tmpdir(), 'dsh-fixed-port-'))
const APP = isolateUserHome(appDir)
const DATA = join(appDir, 'data')
const HOME = join(appDir, 'home')
const ARGV_LOG = join(appDir, 'argv.log')
process.env.APPDATA = appDir
// 假 dsh 靠它把收到的 argv 记下来（子进程环境是 dshEnv 拼的，进程环境变量会继承过去）
process.env.DSH_TEST_ARGV_LOG = ARGV_LOG
const MANAGER_PORT = await freePort()
process.env.PORT = String(MANAGER_PORT)
mkdirSync(APP, { recursive: true })
mkdirSync(HOME, { recursive: true })
for (const version of [A, B]) {
  const lib = join(DATA, 'versions', version, 'node_modules', '@deepseek-ai', 'dsh', 'lib')
  mkdirSync(lib, { recursive: true })
  writeFileSync(join(lib, 'bin.js'), FAKE_DSH, 'utf8')
}
makeWebProfile('work')
// 一个不起 web 的 profile（headless 那种：清单里没有 dsh-web-app）
const headless = join(HOME, 'profiles', 'headless')
mkdirSync(headless, { recursive: true })
writeFileSync(join(headless, 'package.json'), JSON.stringify({
  name: 'dsh-profile-headless',
  private: true,
  dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
}), 'utf8')
writeFileSync(join(APP, 'settings.json'), JSON.stringify({
  dataDir: DATA,
  dshHome: HOME,
  profile: 'web',
  seedMarket: false,
}), 'utf8')

const { startServer, stopAll } = await import('../src/server.js')
const { safeInstancePorts, safeLaunchPresets } = await import('../src/settings.js')
let base = await startServer()

async function api(path, body) {
  const response = await fetch(`${base}${path}`, body === undefined
    ? undefined
    : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const data = await response.json()
  if (!response.ok) throw new Error(data?.error || `HTTP ${response.status}`)
  return data
}

/** 带启动项身份发请求（x-dsh-launch-id）：和页面里点这个启动项走同一条路。 */
async function scopedApi(launchId, path, body) {
  const response = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-dsh-launch-id': launchId },
    body: JSON.stringify(body),
  })
  const data = await response.json()
  if (!response.ok) throw new Error(data?.error || `HTTP ${response.status}`)
  return data
}

const state = () => api('/api/state')
const pin = (version, port, profile = 'web') => api('/api/instance-port', { version, profile, port })
const portOf = (url) => Number(new URL(url).port)

test('托盘启动和重启沿用启动项固定端口', async () => {
  const port = await freePort()
  const saved = await api('/api/launch-presets', { name: '托盘固定端口', version: A, profile: 'work', port })
  try {
    const first = await api('/api/tray/action', { id: saved.entry.id, action: 'start', targetId: '' })
    assert.equal(portOf(first.url), port)
    const text = await (await fetch(`${base}/api/tray`)).text()
    const rows = JSON.parse(text.split('\n').find((line) => line.startsWith('launches=')).slice(9))
    const row = rows.find((item) => item.id === saved.entry.id)
    const restarted = await api('/api/tray/action', { id: row.id, action: 'restart', targetId: row.target.id })
    assert.equal(portOf(restarted.url), port)
    assert.ok(launchedWithPort(port))
    await api('/api/tray/action', { id: row.id, action: 'stop', targetId: row.target.id })
  } finally {
    await api('/api/stop', {})
    await api('/api/launch-presets/remove', { id: saved.entry.id })
    await pin(A, 0, 'work')
  }
})

test('启动项换了版本：固定端口跟着挪到新版，标签标题用启动项名称', async () => {
  const port = await freePort()
  const saved = await api('/api/launch-presets', { name: '换版本环境', version: A, profile: 'work', port })
  const scoped = (path, body) => scopedApi(saved.entry.id, path, body)
  try {
    await scoped('/api/instance-port', { version: A, profile: 'work', port })
    const first = await scoped('/api/start', { version: A, profile: 'work' })
    assert.equal(portOf(first.url), port)
    const text = await (await fetch(`${base}/api/tray`)).text()
    const tabs = JSON.parse(text.split('\n').find((line) => line.startsWith('instances=')).slice(10))
    assert.deepEqual(tabs.map((tab) => tab.title), ['换版本环境'], '标签显示启动项名称，不是版本号')
    await scoped('/api/stop', { version: A, profile: 'work' })
    await api('/api/launch-presets', { ...saved.entry, version: B })
    await scoped('/api/instance-port', { version: B, profile: 'work', port })
    const ports = (await state()).instancePorts
    assert.equal(ports[`${B}@work`], port, '端口跟着启动项挪到新版本')
    assert.equal(ports[`${A}@work`], undefined, '旧版本不再占着这个端口')
    const second = await scoped('/api/start', { version: B, profile: 'work' })
    assert.equal(portOf(second.url), port)
    await scoped('/api/stop', { version: B, profile: 'work' })
    await assert.rejects(pin(A, port, 'work'), /已经钉给/, '不经启动项手工钉同一个端口照旧拒绝')
  } finally {
    await api('/api/stop', {})
    await api('/api/launch-presets/remove', { id: saved.entry.id })
    await pin(A, 0, 'work')
    await pin(B, 0, 'work')
  }
})

/** 假 dsh 收到的 argv（每次启动一行）。 */
function launches() {
  try {
    return readFileSync(ARGV_LOG, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
  } catch {
    return []
  }
}

/** 启动时是不是传了这个端口（argv 里 `--port` 后面的那个值）。 */
function launchedWithPort(port) {
  return launches().some((argv) => {
    const at = argv.indexOf('--port')
    return at >= 0 && argv[at + 1] === String(port)
  })
}

test.after(async () => {
  await stopAll()
  // 刚被 taskkill 的 dsh 还占着 home 目录（它的 cwd 就是那儿），Windows 上要等它真的放手
  for (let i = 0; i < 10; i += 1) {
    try {
      rmSync(appDir, { recursive: true, force: true })
      return
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
  }
})

test('固定端口表只留形状对的键与端口，脏值丢掉', () => {
  assert.deepEqual(safeInstancePorts(undefined), {})
  assert.deepEqual(safeInstancePorts([]), {}, '数组不算一张表')
  assert.deepEqual(safeInstancePorts('0.1.7@web'), {})
  assert.deepEqual(
    safeInstancePorts({
      '0.1.7@web': 3790,
      '0.1.7@work': '3800',
      // 历史文件里可能出现的脏值：键的形状、端口范围、非整数都不放行
      '0.1.7': 3791,
      '0.1.7@': 3792,
      '0.1.7@a@b': 3793,
      '@web': 3794,
      '0.1.7@../etc': 3795,
      '0.1.7@web ': 3796,
      '0.1.7@sdk': 0,
      '0.1.7@acp': 70000,
      '0.1.7@cli': 'abc',
      '0.1.7@x': 3797.5,
    }),
    { '0.1.7@web': 3790, '0.1.7@work': 3800 },
  )
})

test('钉了端口：启动参数里带它，链接也落在它上面', async () => {
  const port = await freePort()
  await pin(A, port)
  const { url } = await api('/api/start', { version: A, profile: 'web' })
  assert.equal(portOf(url), port, '实例就该落在这个端口上')
  assert.ok(launchedWithPort(port), '命令行里要真的带上 --port <钉的端口>')
  assert.ok(!launchedWithPort(0), '钉住时不该再让系统挑')
  const snap = await state()
  assert.equal(snap.instancePorts[`${A}@web`], port, '状态里带着这张表，页面靠它回显')
  await api('/api/stop', {})
  await pin(A, '')
})

test('自动端口首次由系统挑，重启实例与管理器后复用，不混入手工端口', async () => {
  const { url } = await api('/api/start', { version: A, profile: 'web' })
  assert.ok(launchedWithPort(0), '没钉就是 --port 0')
  assert.ok(!(await state()).instancePorts[`${A}@web`], '表里不该凭空多一条')
  assert.ok(portOf(url) > 0)
  await api('/api/stop', {})
  // UI 和托盘每次启动都会重申 port: 0，不能因此删除自动端口记录。
  await pin(A, 0)
  const restarted = await api('/api/start', { version: A, profile: 'web' })
  assert.equal(new URL(restarted.url).origin, new URL(url).origin)
  const stored = JSON.parse(readFileSync(join(APP, 'settings.json'), 'utf8'))
  assert.equal(stored.autoPorts[HOME][`${A}@web`], portOf(url))
  await api('/api/stop', {})
  await stopAll()
  base = await startServer()
  const afterManager = await api('/api/start', { version: A, profile: 'web' })
  assert.equal(new URL(afterManager.url).origin, new URL(url).origin)
  const last = launches().at(-1)
  assert.equal(last[last.indexOf('--port') + 1], String(portOf(url)))
  await api('/api/stop', {})
})

test('自动端口被占用时重新分配，下一次记住新端口', async () => {
  const stored = JSON.parse(readFileSync(join(APP, 'settings.json'), 'utf8'))
  const previous = stored.autoPorts[HOME][`${A}@web`]
  const held = await holdPort(previous)
  try {
    const first = await api('/api/start', { version: A, profile: 'web' })
    assert.notEqual(portOf(first.url), previous)
    // 换端口就是换 origin：页面里的本地状态会从默认值重来。日志要提前说清，
    // 免得用户把它当成「分组方式被重置」这种界面 bug 来报。
    const log = readFileSync(join(APP, 'manager.log'), 'utf8')
    assert.match(log, new RegExp(`自动端口 ${previous} 已被占用或保留，将重新分配；页面地址会变`))
    await api('/api/stop', {})
    const next = await api('/api/start', { version: A, profile: 'web' })
    assert.equal(portOf(next.url), portOf(first.url))
    assert.ok(!(await state()).instancePorts[`${A}@web`])
  } finally {
    await api('/api/stop', {})
    await held.release()
  }
})

test('换版本沿用同一个自动端口，页面地址（和本地状态）都不变', async () => {
  // 前面几条用例已经在 autoPorts 里给 A@web 留了记录
  const previous = JSON.parse(readFileSync(join(APP, 'settings.json'), 'utf8')).autoPorts[HOME][`${A}@web`]
  assert.ok(previous, '前置用例留了一条自动端口记录')
  const first = await api('/api/start', { version: A, profile: 'web' })
  assert.equal(portOf(first.url), previous)
  await api('/api/stop', {})
  // 换到 B：B 自己没有端口记录，但同一个 profile 的旧版本记过。dsh 升级后
  // auto 启动项走的就是这条路（版本键变了），端口要是跟着变，页面就被重置了。
  const second = await api('/api/start', { version: B, profile: 'web' })
  assert.equal(new URL(second.url).origin, new URL(first.url).origin, '换版本不该换 origin')
  assert.ok(launchedWithPort(previous), '命令行里带的是旧版本记下的端口')
  const stored = JSON.parse(readFileSync(join(APP, 'settings.json'), 'utf8'))
  assert.equal(stored.autoPorts[HOME][`${B}@web`], previous, '新版本接着记住同一个端口')
  const log = readFileSync(join(APP, 'manager.log'), 'utf8')
  assert.match(log, new RegExp(`复用自动端口：${A}@web → ${previous}`), '日志里留下「端口是从哪个版本沿用来的」')
  await api('/api/stop', {})
})

test('启动项换版本（auto 通道升级后的那条路）：沿用换版本前的自动端口', async () => {
  const saved = await api('/api/launch-presets', { name: '换版本自动端口', version: A, profile: 'work', port: 0 })
  try {
    const first = await scopedApi(saved.entry.id, '/api/start', { version: A, profile: 'work' })
    const origin = new URL(first.url).origin
    await scopedApi(saved.entry.id, '/api/stop', { version: A, profile: 'work' })
    await api('/api/launch-presets', { ...saved.entry, version: B })
    const second = await scopedApi(saved.entry.id, '/api/start', { version: B, profile: 'work' })
    assert.equal(new URL(second.url).origin, origin, '同一个启动项换版本，页面地址不该变')
    const log = readFileSync(join(APP, 'manager.log'), 'utf8')
    assert.match(log, /沿用换版本前的端口/, '沿着启动项的版本变更找回了旧端口')
    await scopedApi(saved.entry.id, '/api/stop', { version: B, profile: 'work' })
  } finally {
    await api('/api/stop', {})
    await api('/api/launch-presets/remove', { id: saved.entry.id })
  }
})

test('手工固定端口优先，切回自动后保留原自动端口', async () => {
  const previous = JSON.parse(readFileSync(join(APP, 'settings.json'), 'utf8')).autoPorts[HOME][`${A}@web`]
  const fixed = await freePort()
  await pin(A, fixed)
  assert.equal(portOf((await api('/api/start', { version: A, profile: 'web' })).url), fixed)
  await api('/api/stop', {})
  await pin(A, 0)
  assert.equal(portOf((await api('/api/start', { version: A, profile: 'web' })).url), previous)
  await api('/api/stop', {})
})

test('同一版本的两个 profile 各钉各的，同时跑互不干扰', async () => {
  const webPort = await freePort()
  const workPort = await freePort()
  await pin(A, webPort, 'web')
  await pin(A, workPort, 'work')
  const web = await api('/api/start', { version: A, profile: 'web' })
  const work = await api('/api/start', { version: A, profile: 'work' })
  assert.equal(portOf(web.url), webPort)
  assert.equal(portOf(work.url), workPort)
  const snap = await state()
  assert.equal(snap.instancePorts[`${A}@web`], webPort)
  assert.equal(snap.instancePorts[`${A}@work`], workPort)
  await api('/api/stop', {})
})

test('钉重了 / 钉到管理页 / 钉给不起 web 的 profile：都当场拒', async () => {
  const first = await freePort()
  await pin(A, first)
  await assert.rejects(pin(B, first), /已经钉给/, '同一个端口不能钉给两个组合')
  await assert.rejects(pin(B, MANAGER_PORT), /管理页/, '管理页自己在用的端口要让开')
  await assert.rejects(pin(A, await freePort(), 'headless'), /不起 web/, '不起 web 的 profile 没有端口可钉')
  await assert.rejects(pin(A, 70000), /1-65535/, '端口范围照旧收口')
  await assert.rejects(pin(A, 1, 'ghost/../profile'), /配置名只能用字母、数字、点、下划线、连字符/, '配置名（dsh profile 名）照旧只认目录安全字符')
  // 留空 = 取消钉：不留残余，也不因为 profile 不起 web 而拒绝（清掉总是对的）
  assert.deepEqual(await pin(A, ''), { key: `${A}@web`, port: 0, busy: false })
  assert.ok(!(await state()).instancePorts[`${A}@web`])
  await pin(A, '', 'headless')
})

test('端口被别的程序占着：保存时回 busy，启动失败点名这个端口', async () => {
  const held = await holdPort()
  const result = await pin(A, held.port)
  assert.equal(result.busy, true, '现在就被占着要如实告诉页面（不是保存失败）')
  await assert.rejects(api('/api/start', { version: A, profile: 'web' }), /被占用/, '起不来时要说清是端口的事')
  const snap = await state()
  assert.deepEqual(snap.instances, [], '失败的实例不该留在列表里')
  await api('/api/stop', {})
  await pin(A, '')
  await held.release()
})

test('占着端口的是自己人：报错里点名是哪个实例', async () => {
  // A 不钉端口，先起来（系统挑一个 P）；再把 P 钉给 B，B 一启动就撞上 A
  const mine = await api('/api/start', { version: A, profile: 'web' })
  const held = portOf(mine.url)
  const result = await pin(B, held)
  assert.equal(result.busy, false, '自己实例占着的端口不算「别人的程序占着」')
  await assert.rejects(
    api('/api/start', { version: B, profile: 'web' }),
    new RegExp(`${A}/web 正在用它`),
    '要说清是哪个实例占着',
  )
  await api('/api/stop', {})
  await pin(B, '')
})

test('重启后还在原来那个端口上', async () => {
  const port = await freePort()
  await pin(B, port)
  const first = await api('/api/start', { version: B, profile: 'web' })
  assert.equal(portOf(first.url), port)
  await api('/api/restart', {})
  const snap = await state()
  assert.equal(snap.instances.length, 1, '重启把它拉回来了')
  assert.equal(portOf(snap.instances[0].url), port, '钉住的端口重启后不该变（这正是钉它的意义）')
  await api('/api/stop', {})
  await pin(B, '')
})

test('版本卸掉之后，它的固定端口跟着清掉', async () => {
  const webPort = await freePort()
  const workPort = await freePort()
  await pin(A, webPort, 'web')
  await pin(A, workPort, 'work')
  await api('/api/uninstall', { version: A })
  const snap = await state()
  const left = Object.keys(snap.instancePorts).filter((key) => key.startsWith(`${A}@`))
  assert.deepEqual(left, [], '卸掉的版本不该继续占着端口号（留着会挡住以后钉同一个端口）')
})

test('内置项始终存在，编辑启动项不提前改变实例端口', async () => {
  const builtin = safeLaunchPresets()[0]
  assert.equal(builtin.name, 'DSH')
  assert.equal(builtin.version, 'auto')
  assert.equal((await state()).launchPresets[0].id, builtin.id)
  const port = await freePort()
  const created = await api('/api/launch-presets', { name: '工作', version: B, profile: 'work', port })
  assert.match(created.entry.id, /^[a-f0-9]{16}$/)
  const find = (snap) => snap.launchPresets.find((item) => item.id === created.entry.id)
  assert.equal(find(await state()).name, '工作')
  assert.equal((await state()).instancePorts[`${B}@work`], undefined, '保存只是保存入口，端口在启动时应用')
  const stored = JSON.parse(readFileSync(join(APP, 'settings.json'), 'utf8'))
  assert.equal(find(stored).port, port)
  await assert.rejects(api('/api/launch-presets', { name: '重复', version: B, profile: 'work' }), /已有启动项/)
  // auto 跟随内置项的版本类型，不能拿本机更高的其他通道版本来断言它重复。
  const automaticVersion = (await state()).channelPlans.official.installed[0]
  await assert.rejects(api('/api/launch-presets', { name: '自动重复', version: automaticVersion, profile: 'web' }), /已有启动项/)
  await assert.rejects(api('/api/launch-presets', { name: '无效端口', version: B, profile: 'web', port: 70000 }), /端口要填/)
  await pin(B, created.entry.port, created.entry.profile)
  const run = await api('/api/start', { version: B, profile: 'work' })
  assert.equal(portOf(run.url), port)
  await api('/api/stop', { version: B, profile: 'work' })
  await api('/api/launch-presets', { ...created.entry, name: '工作环境', port: 0 })
  assert.equal(find(await state()).name, '工作环境')
  assert.equal((await state()).instancePorts[`${B}@work`], port, '编辑也不改已生效的端口')
  await pin(B, '', 'work')
  await api('/api/launch-presets/remove', { id: created.entry.id })
  assert.equal((await state()).launchPresets.length, 1)
  await assert.rejects(api('/api/launch-presets/remove', { id: builtin.id }), /默认启动项不能删除/)
  await api('/api/launch-presets', { ...builtin, version: B })
  assert.equal((await state()).launchPresets[0].version, B, '普通用户可以编辑内置项来选版本')
  await api('/api/launch-presets', builtin)
  assert.deepEqual(safeLaunchPresets([{ id: 'bad', name: 'x', version: B, profile: 'web', port: 0 }]), [builtin])
})

test('控制页有端口输入框，文案有英文', () => {
  assert.match(page, /<div class="home-field port">[\s\S]{0,200}?<input id="launchPort" type="number" min="1" max="65535"/, '端口输入框在控制页的版本/Profile 旁边')
  assert.doesNotMatch(page, /launchPortEl\.onchange/, '弹窗里的端口是草稿，取消无需回滚已保存参数')
  assert.match(page, /await post\('\/api\/instance-port', \{ version, profile, port: presetPort \}, \{ launchId \}\)/, '启动前应用并等待目标环境的端口保存')
  assert.match(page, /launchFormEl\.onsubmit/, '所有参数统一由保存动作提交')
  const dict = readEnDict()
  for (const text of [
    '端口',
    '端口被占用',
    '端口 {port} 现在被别的程序占着：这次启动会失败，先让出它或换一个。',
    '留空自动分配并记住端口，被占用时重新分配。固定端口在下次启动时生效。',
  ]) {
    assert.ok(dict[text], `「${text}」缺英文`)
  }
})
