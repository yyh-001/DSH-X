/**
 * item 42：用户主动取消正在启动的实例，不能被当成「启动失败」。
 * 这里用真管理服务 + 假 dsh 覆盖两条路：
 *   1. 启动中（子进程已拉起、还没打出就绪地址）被 /api/stop 取消 → 返回 cancelled，状态里不留 failure；
 *   2. 同一版本真正退出失败 → 仍然返回 500 + failure（不能把真失败也吞掉）。
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const indexHtml = readFileSync(join(ROOT, 'src', 'public', 'index.html'), 'utf8')
const bootingHtml = readFileSync(join(ROOT, 'src', 'public', 'booting.html'), 'utf8')

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address()
      probe.close(() => resolve(port))
    })
  })
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(check, message, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await check()
    if (value) return value
    await delay(30)
  }
  assert.fail(message)
}

test('启动中取消返回 cancelled 且不留启动失败；真正启动失败仍保留诊断', async (t) => {
  const box = mkdtempSync(join(tmpdir(), 'dsh-startup-cancel-'))
  const data = join(box, 'data')
  const bin = join(data, 'versions', '7.7.7', 'node_modules', '@deepseek-ai', 'dsh', 'lib')
  const home = join(box, 'home')
  const dshHome = join(home, '.dsh')
  mkdirSync(bin, { recursive: true })
  mkdirSync(dshHome, { recursive: true })
  const failMarker = join(box, 'fail-now')
  writeFileSync(join(bin, 'bin.js'), [
    "import { existsSync } from 'node:fs'",
    'if (process.argv.includes(\'plugin\')) process.exit(0)',
    `if (existsSync(${JSON.stringify(failMarker)})) {`,
    "  console.error('Error: simulated startup failure')",
    '  process.exit(4)',
    '}',
    "console.log('fake dsh booting...')",
    'setInterval(() => {}, 1000)',
  ].join('\n'))
  for (const dir of [
    join(box, 'appdata', 'DSH'),
    join(home, 'Library', 'Application Support', 'DSH'),
    join(home, '.config', 'DSH'),
  ]) {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({
      dataDir: data,
      dshHome,
      seedMarket: false,
      autoDisablePlugins: false,
    }))
  }

  const port = await freePort()
  const base = `http://127.0.0.1:${port}`
  const manager = spawn(process.execPath, [join(ROOT, 'src', 'server.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      APPDATA: join(box, 'appdata'),
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: join(home, '.config'),
    },
    stdio: 'ignore',
  })
  t.after(async () => {
    manager.kill()
    await delay(150)
    try { rmSync(box, { recursive: true, force: true }) } catch { /* 子进程可能还占着目录 */ }
  })

  await waitFor(async () => fetch(`${base}/api/ping`).then((res) => res.ok, () => false), '管理页应该起得来')

  // 1. 启动中取消：先让假 dsh 停在 starting 阶段
  const pendingStart = fetch(`${base}/api/start`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ version: '7.7.7', profile: 'web' }),
  })
  const startingState = await waitFor(async () => {
    const state = await fetch(`${base}/api/state`).then((res) => res.json())
    return state.instances?.some((item) => item.version === '7.7.7' && item.status === 'starting') ? state : null
  }, '假 dsh 应进入启动中状态')

  const stopRes = await fetch(`${base}/api/stop`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ version: '7.7.7', profile: 'web', home: startingState.dshHome }),
  })
  assert.equal(stopRes.status, 200)
  const startRes = await pendingStart
  const startBody = await startRes.json()
  assert.equal(startRes.status, 200, `取消启动不该回 500：${JSON.stringify(startBody)}`)
  assert.equal(startBody.cancelled, true)
  assert.equal(startBody.code, 'STARTUP_CANCELLED')
  assert.equal(startBody.failure, undefined, '取消启动不能带 failure 诊断')

  const cancelledState = await fetch(`${base}/api/state`).then((res) => res.json())
  assert.equal(cancelledState.instances.length, 0, '取消后不应残留实例')
  assert.equal(cancelledState.failure, null, '取消不是上次启动失败')
  assert.equal(cancelledState.failures.length, 0)
  assert.equal(cancelledState.cancelled?.version, '7.7.7', '进度页据此显示「已取消」')
  assert.equal(cancelledState.cancelled?.profile, 'web')
  const logs = await fetch(`${base}/api/logs/export`).then((res) => res.text())
  assert.doesNotMatch(logs, /7\.7\.7\/web 启动失败/, '日志里不能把取消记成启动失败')
  assert.match(logs, /启动已取消/)

  // 2. 真正失败：假 dsh 打一行报错后退出码 4，仍按失败处理并带上诊断
  writeFileSync(failMarker, '')
  const failedRes = await fetch(`${base}/api/start`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ version: '7.7.7', profile: 'web' }),
  })
  const failedBody = await failedRes.json()
  assert.equal(failedRes.status, 500)
  assert.equal(failedBody.error, '7.7.7/web 启动失败')
  assert.equal(failedBody.failure?.version, '7.7.7')
  assert.equal(failedBody.failure?.profile, 'web')
  assert.equal(failedBody.failure?.exit?.code, 4)
  assert.ok(failedBody.failure?.tail?.includes('Error: simulated startup failure'))
  assert.notEqual(failedBody.cancelled, true)
  const failedState = await fetch(`${base}/api/state`).then((res) => res.json())
  assert.equal(failedState.failure?.version, '7.7.7')
  assert.equal(failedState.cancelled, null, '新的启动尝试会清掉旧取消记录')
})

test('前端：取消启动不弹错误横幅，进度页显示「已取消」而不是「启动失败」', () => {
  assert.match(indexHtml, /if \(error\?\.failure\) showFailure\(error\.failure\)\s*\n\s*\/\/[^\n]*取消启动[^\n]*\n\s*else if \(error\?\.code !== 'STARTUP_CANCELLED' && !error\?\.cancelled\) notify\(error\.message\)/)
  assert.match(indexHtml, /if \(data\.cancelled\) return/, '启动接口返回 cancelled 后不再兜底打开或报错')
  assert.match(indexHtml, /if \(data\.code\) error\.code = data\.code/)
  assert.match(indexHtml, /if \(data\.cancelled\) error\.cancelled = true/)
  assert.match(bootingHtml, /'cancelledTitle': '已取消'/)
  assert.match(bootingHtml, /'cancelledHint': '已取消启动。'/)
  assert.match(bootingHtml, /function findCancellation\(\)/)
  assert.match(bootingHtml, /function showCancelled\(\)/)
  assert.match(bootingHtml, /if \(findCancellation\(\)\) \{ showCancelled\(\); return \}/)
  assert.match(bootingHtml, /snapshot\?\.cancellations/)
})
