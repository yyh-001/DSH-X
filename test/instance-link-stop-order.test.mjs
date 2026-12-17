/**
 * 停止顺序：先撤销继任者入场 → 发停止状态 → 再经实例管道请实例自己退出（#145）。
 * EP：原生根、已接管根、已连接但未接管的继任者、尚未握手的延迟根、忽略首轮 SIGTERM 的顽固根。
 * 决策表：stop / stopAll × 有管道且会退出 => 经管道发停止请求，不 taskkill；
 *   无管道（delayed-root）或优雅退出超时（stubborn）=> 根仍活着时 taskkill /T /F，之后才断管道；
 *   revoke / expiry × 晚到继任者 => 拒绝连接且 preload 自行退出。
 * 状态迁移：运行→禁止继任→发状态→优雅请求→退出；运行→禁止继任→发状态→优雅超时→taskkill 中→断管道→（重复信号升级）退出。
 * macOS 无法执行 taskkill，所以只替换其 OS 边界；真实 TCP 和 preload 决定根是否仍然活着。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { EventEmitter, once } from 'node:events'
import { spawn } from 'node:child_process'
import { createConnection } from 'node:net'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { createInstanceLink } from '../src/instance-link.js'
import LINK from '../src/compat/instance-link.cjs'

const C = Object.freeze({ version: '0.1.6', profile: 'web', home: '/stop-order-home',
  deadlineMs: 5000, leaseMs: 2000, expiryMs: 80, pollMs: 10, quietMs: 100,
  url: 'http://127.0.0.1:43210/?token=stop-order' })
const source = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8')
const preload = fileURLToPath(new URL('../src/compat/instance-link.cjs', import.meta.url))
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done }); return { promise, resolve } }

async function until(check, message) {
  const end = Date.now() + C.deadlineMs
  while (!check()) {
    assert.ok(Date.now() < end, message)
    await delay(C.pollMs)
  }
}

function functionSource(name) {
  const start = source.indexOf('async function ' + name + '(')
  const end = source.indexOf('\n}', start) + 2
  assert.ok(start >= 0 && end > start, name + ' must remain extractable')
  return source.slice(start, end)
}

async function fixture(t, kind = 'native', timeoutMs = C.leaseMs) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-stop-order-'))
  const entry = join(dir, 'entry.cjs')
  const announce = 'console.log(' + JSON.stringify('dsh web: ' + C.url) + ')'
  // stubborn 模拟真 dsh 的 shutdown 控制器：第一次 SIGTERM 开始 dispose（这里故意卡住），
  // 重复信号视为升级、立刻退出。
  const stubborn = kind === 'stubborn'
    ? 'let signals = 0; process.on("SIGTERM", () => { signals += 1; if (signals > 1) process.exit(0) }); '
    : ''
  writeFileSync(entry, 'setInterval(() => {}, 1000); ' + stubborn +
    'if (process.env.DSH_TEST_DELAY_LINK) process.once("message", () => { require(' + JSON.stringify(preload) + '); ' + announce + ' }); else ' + announce)
  const children = []
  const sockets = []
  const adopted = []
  const disposed = deferred()
  const link = await createInstanceLink({ entry, profile: C.profile, timeoutMs,
    onSuccessor: child => adopted.push(child), onDispose: disposed.resolve })
  Object.assign(link, { version: C.version, profile: C.profile, home: C.home })
  const config = JSON.parse(link.env[LINK.env])
  const launch = (delayed = false) => {
    const child = spawn(process.execPath, [...(delayed ? [] : ['--require', preload]), entry, C.profile], {
      env: { ...process.env, [LINK.env]: link.env[LINK.env], DSH_TEST_DELAY_LINK: delayed ? '1' : '' },
      stdio: delayed ? ['ignore', 'ignore', 'ignore', 'ipc'] : 'ignore',
    })
    children.push(child)
    return child
  }
  t.after(async () => {
    link.revoke()
    for (const socket of sockets) socket.destroy()
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    }
    await Promise.all(children.map(child => child.exitCode !== null || child.signalCode !== null ? undefined : once(child, 'exit')))
    rmSync(dir, { recursive: true, force: true })
  })
  const native = launch(kind === 'delayed-root')
  link.bind(native)
  if (kind === 'delayed-root') await once(native, 'spawn')
  else await until(() => native.readyLine, 'native lifecycle handshake accepted')
  let root = native
  if (kind === 'adopted') {
    native.kill('SIGKILL')
    await once(native, 'exit')
    link.exited(native)
    launch()
    await until(() => adopted.length === 1, 'successor adopted after old root exit')
    root = adopted[0]
  }
  let pending
  if (kind === 'pending') {
    launch()
    await until(() => link.pending().length === 1, 'connected successor is pending while native root lives')
    pending = link.pending()[0]
  }
  const record = child => ({ key: 'root', version: C.version, profile: C.profile,
    home: C.home, status: 'running', url: C.url, child, instanceLink: link })
  const queued = createConnection({ host: LINK.host, port: config.port })
  queued.on('error', () => {})
  sockets.push(queued)
  await once(queued, 'connect')
  // TCP connect 已完成不等于服务端已接收；留出一次事件循环，覆盖停止前排队的未认证连接。
  await delay(C.pollMs)
  return { link, config, root, pending, children, adopted, disposed, launch,
    proc: record(root), queued,
    async connectRoot() {
      native.send('connect')
      await until(() => native.readyLine, 'current root can establish lifecycle after admission is revoked')
    },
    isAlive(child) { return children.some(native => native.pid === child.pid && native.exitCode === null && native.signalCode === null) },
  }
}

/** 记录每个 root 收到的优雅停止请求（发没发出去、发的时候根还活着没有）。 */
function spyShutdown(f) {
  const requests = []
  const original = f.link.requestShutdown.bind(f.link)
  f.link.requestShutdown = child => {
    const sent = original(child)
    requests.push({ child, sent, aliveAtStart: f.isAlive(child) })
    return sent
  }
  return requests
}

function stopHarness(f, { exitTimeoutMs = C.deadlineMs, killGraceMs = C.deadlineMs } = {}) {
  const emitted = deferred()
  const stateGate = deferred()
  const attempts = []
  const instances = new Map([['root', f.proc]])
  const context = vm.createContext({
    process: { platform: 'win32' }, setTimeout, clearTimeout,
    STOP_COMMAND_TIMEOUT_MS: C.deadlineMs, STOP_EXIT_TIMEOUT_MS: exitTimeoutMs, STOP_KILL_GRACE_MS: killGraceMs,
    instanceLinks: new Map([['root', f.link]]), instances, instanceList: () => [...instances.values()],
    safeVersion: value => value, safeProfile: value => value, safeDshHome: value => value, homeDir: () => C.home,
    shuttingDown: false, startupGeneration: 0, pushLog() {}, logWriter: { flush() {} }, flushLogEvents() {}, clients: new Set(), server: null,
    async emitState() { emitted.resolve(); await stateGate.promise },
    async waitExit(child, timeoutMs) {
      const end = Date.now() + (timeoutMs || C.deadlineMs)
      while (f.isAlive(child) && Date.now() < end) await delay(C.pollMs)
      return !f.isAlive(child)
    },
    spawn(command, args) {
      assert.equal(command, 'taskkill')
      assert.ok(args.includes('/T'), 'Windows termination must target descendants')
      assert.ok(args.includes('/F'), 'Windows force termination must use /F')
      const child = [f.root, f.pending].find(child => child?.pid === Number(args[1]))
      assert.ok(child, 'tree termination targets a tracked native/adopted/pending root')
      const task = new EventEmitter()
      attempts.push({ child, task, aliveAtStart: f.isAlive(child) })
      return task
    },
  })
  vm.runInContext(['killTree', 'terminateProcess', 'stop', 'stopAll'].map(functionSource).join('\n') + '\nthis.runStop = stop; this.runStopAll = stopAll', context)
  return { context, attempts, emitted, stateGate }
}

for (const method of ['stop', 'stopAll']) {
  for (const kind of ['native', 'adopted', 'pending']) {
    test(method + ' 先撤销继任者入场，再经实例管道请 ' + kind + ' 优雅退出', async t => {
      const f = await fixture(t, kind)
      const requests = spyShutdown(f)
      const h = stopHarness(f)
      let finished = false
      let failure = null
      const stopping = (method === 'stop' ? h.context.runStop(C.version, C.profile) : h.context.runStopAll())
      stopping.then(() => { finished = true }, (error) => { finished = true; failure = error })
      t.after(async () => {
        h.stateGate.resolve()
        await delay(C.pollMs)
        for (const { task } of h.attempts) task.emit('exit', 1)
        await stopping.catch(() => {})
      })
      // stop() 的第一个 await 尚未完成，stopAll() 的停止请求已经发出时也必须先禁止新继任者。
      f.queued.write(JSON.stringify({ secret: f.config.secret, pid: process.pid }) + '\n')
      await until(() => f.queued.destroyed, 'queued successor handshake rejected during stop')
      const late = f.launch()
      await until(() => late.exitCode !== null || late.signalCode !== null, 'late preload successor must self-terminate')
      if (method === 'stop') {
        await h.emitted.promise
        assert.equal(requests.length, 0, 'state emission remains awaited before asking the instance to exit')
        assert.equal(h.attempts.length, 0, 'state emission remains awaited before any force kill')
        assert.equal(f.proc.status, 'stopping')
        assert.ok(f.isAlive(f.root), 'live root survives asynchronous stopping-state emission')
        if (f.pending) assert.ok(f.isAlive(f.pending), 'pending root survives asynchronous stopping-state emission')
        h.stateGate.resolve()
      }
      const roots = [f.root, f.pending].filter(Boolean)
      await until(() => requests.length >= roots.length, 'every connected root is asked to exit through its lifecycle link')
      await until(() => finished, 'stop resolves once every root exits after the graceful request')
      assert.equal(failure, null, failure?.message)
      for (const request of requests) {
        assert.equal(request.sent, true, 'shutdown request must be written into the authenticated link')
        assert.ok(request.aliveAtStart, 'request is sent to a living root')
      }
      assert.equal(h.attempts.length, 0, 'a root that exits on the graceful request needs no taskkill /F')
      for (const child of roots) assert.equal(f.isAlive(child), false, 'every root really exits')
      assert.equal(f.adopted.length, kind === 'adopted' ? 1 : 0, 'stop does not promote a pending or late successor')
    })
  }
}

for (const method of ['stop', 'stopAll']) {
  test(method + ' 在根尚未握手时退回 taskkill /T /F，且根活着时才开始杀树', async t => {
    const f = await fixture(t, 'delayed-root')
    const requests = spyShutdown(f)
    const h = stopHarness(f)
    let finished = false
    const stopping = (method === 'stop' ? h.context.runStop(C.version, C.profile) : h.context.runStopAll())
    stopping.then(() => { finished = true }, () => { finished = true })
    t.after(async () => {
      h.stateGate.resolve()
      await delay(C.pollMs)
      for (const { task } of h.attempts) task.emit('exit', 1)
      await stopping.catch(() => {})
    })
    f.queued.write(JSON.stringify({ secret: f.config.secret, pid: process.pid }) + '\n')
    await until(() => f.queued.destroyed, 'queued successor handshake rejected during stop')
    const late = f.launch()
    await until(() => late.exitCode !== null || late.signalCode !== null, 'late preload successor must self-terminate')
    if (method === 'stop') {
      await h.emitted.promise
      assert.equal(h.attempts.length, 0, 'state emission remains awaited before tree termination')
      assert.equal(f.proc.status, 'stopping')
      assert.ok(f.isAlive(f.root), 'live root survives asynchronous stopping-state emission')
      h.stateGate.resolve()
    }
    await until(() => h.attempts.length === 1, 'delayed root without a live link must get a tree termination attempt')
    assert.equal(requests.length, 1, 'graceful request was attempted before the link connected')
    assert.equal(requests[0].sent, false, 'link had not connected yet, so no shutdown frame could be written')
    // 根在 taskkill 挂起期间才连上生命周期管道：杀树必须先看到活根，断开管道只能发生在杀树之后。
    await f.connectRoot()
    const attempt = h.attempts[0]
    await delay(C.quietMs)
    assert.ok(attempt.aliveAtStart, 'taskkill /T sees a living root, not a socket-induced orphan tree')
    assert.ok(f.isAlive(attempt.child), 'lifecycle socket stays open while taskkill is unresolved')
    assert.equal(finished, false, 'stop awaits the OS tree operation')
    // 这里的 taskkill 故意只回报完成、不杀真实根；随后必须断管道，让 preload 退出，不能把保活变成永久泄漏。
    attempt.task.emit('exit', 0)
    await stopping
    assert.equal(f.isAlive(f.root), false, 'lifecycle closes only after the awaited tree attempt')
  })
}

test('优雅退出超时后 taskkill /T /F 强杀仍活着的根，断管道后的重复信号按 dsh 语义升级退出', async t => {
  const f = await fixture(t, 'stubborn')
  const requests = spyShutdown(f)
  const h = stopHarness(f, { exitTimeoutMs: 150, killGraceMs: 2000 })
  let finished = false
  let failure = null
  const stopping = h.context.runStop(C.version, C.profile)
  stopping.then(() => { finished = true }, (error) => { finished = true; failure = error })
  t.after(async () => {
    h.stateGate.resolve()
    await delay(C.pollMs)
    for (const { task } of h.attempts) task.emit('exit', 1)
    await stopping.catch(() => {})
  })
  await h.emitted.promise
  h.stateGate.resolve()
  await until(() => h.attempts.length === 1, 'stubborn root gets taskkill /T /F after the graceful budget')
  assert.equal(requests.length, 1)
  assert.equal(requests[0].sent, true)
  assert.equal(requests[0].aliveAtStart, true)
  const attempt = h.attempts[0]
  assert.ok(attempt.aliveAtStart, 'root is still alive when taskkill starts')
  await delay(C.quietMs)
  assert.ok(f.isAlive(f.root), 'lifecycle socket stays open while taskkill is unresolved')
  assert.equal(finished, false, 'stop awaits the force termination')
  attempt.task.emit('exit', 0)
  await stopping
  assert.equal(failure, null, failure?.message)
  assert.equal(finished, true)
  assert.equal(f.isAlive(f.root), false, 'disconnect after taskkill lets preload escalate the second SIGTERM')
})

for (const reason of ['revoke', 'expiry']) {
  test('ordinary ' + reason + ' still closes lifecycle and rejects late preload successors', async t => {
    const f = await fixture(t, 'native', reason === 'expiry' ? C.expiryMs : C.leaseMs)
    if (reason === 'expiry') {
      f.root.kill('SIGKILL')
      await once(f.root, 'exit')
      f.link.exited(f.root)
      await f.disposed.promise
    } else {
      f.link.revoke()
      await until(() => !f.isAlive(f.root), 'ordinary revoke terminates current preload root')
    }
    const late = f.launch()
    await until(() => late.exitCode !== null || late.signalCode !== null, 'late successor exits after full capability disposal')
    assert.equal(f.adopted.length, 0, 'disposed launch cannot be adopted')
  })
}
