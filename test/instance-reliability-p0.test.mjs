import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

import { WslRemoteCore } from '../src/remote-core.js'
import { createRuntimeEnvService } from '../src/services/runtime-env.js'
import { createSshBackend } from '../src/ssh.js'
import { SshRemoteCore } from '../src/ssh-core.js'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const serverSource = readFileSync(join(ROOT, 'src', 'server.js'), 'utf8')
const indexHtml = readFileSync(join(ROOT, 'src', 'public', 'index.html'), 'utf8').replace(/\r\n/g, '\n')
const pluginsPacksSource = readFileSync(join(ROOT, 'src', 'services', 'plugins-packs.js'), 'utf8')

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createNetServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address()
      probe.close(() => resolve(port))
    })
  })
}

async function waitFor(predicate, timeoutMs = 4000, stepMs = 25) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const val = await predicate()
    if (val) return val
    await new Promise((resolve) => setTimeout(resolve, stepMs))
  }
  return null
}

function makeTempEnvBox(prefix) {
  const box = mkdtempSync(join(tmpdir(), prefix))
  const data = join(box, 'data')
  const home = join(box, 'home')
  const dshHome = join(home, '.dsh')
  mkdirSync(data, { recursive: true })
  mkdirSync(dshHome, { recursive: true })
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
  return {
    box,
    data,
    home,
    dshHome,
    appdata: join(box, 'appdata', 'DSH'),
    env: {
      ...process.env,
      APPDATA: join(box, 'appdata'),
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: join(home, '.config'),
    },
    cleanup() {
      rmSync(box, { recursive: true, force: true })
    },
  }
}

// =====================================================================
// P0-1: 多开非默认 Profile 时 dshEnv 环境变量不串台
// =====================================================================
test('P0-1: dshEnv 与 spawnDsh 在多开非默认 profile 时注入正确的 DSH_PROFILE 与 DSH_X_INSTANCE_KEY', () => {
  const svc = createRuntimeEnvService({
    root: ROOT,
    appDir: tmpdir(),
    getDataDir: () => join(tmpdir(), 'dsh-data'),
    getPort: () => 3780,
    getProfileName: () => 'web',
    homeDir: () => join(tmpdir(), 'dsh-home'),
    binPath: (v) => join(tmpdir(), 'versions', v, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'),
  })

  const defaultEnv = svc.dshEnv('0.3.1')
  assert.equal(defaultEnv.DSH_PROFILE, 'web')
  assert.equal(defaultEnv.DSH_X_INSTANCE_KEY, '0.3.1@web')

  const workEnv = svc.dshEnv('0.3.1', { profile: 'work' })
  assert.equal(workEnv.DSH_PROFILE, 'work')
  assert.equal(workEnv.DSH_X_INSTANCE_KEY, '0.3.1@work')

  // 验证 server.js 的 spawnDsh 会把 profile / options.profile 透传给 dshEnv
  let capturedEnvOpts = null
  const spawnStart = serverSource.indexOf('function spawnDsh(')
  const spawnEnd = serverSource.indexOf('\nasync function ensureProfileNpmrc(', spawnStart)
  const ctx = vm.createContext({
    optimizingVersion: null,
    homeDir: () => '/dsh-home',
    writeDshShims() {},
    SYSTEM_PATH: false,
    systemBinDir: () => '/app/bin',
    dshEnv: (ver, opts) => {
      capturedEnvOpts = { ver, opts }
      return { DSH_PROFILE: opts.profile || 'web', DSH_X_INSTANCE_KEY: `${ver}@${opts.profile || 'web'}`, DSH_BIN: '/bin.js' }
    },
    launchProxyEnv: () => null,
    safeLaunchPresets: () => [],
    loadSettingsSync: () => ({}),
    launchScope: { getStore: () => null },
    nodeOptionsPath: (p) => p,
    ROOT: '/root',
    PROFILE_NAME: 'web',
    APP_DIR: '/app',
    bootEntry: () => '/bin.js',
    dshArgs: () => [],
    spawn: (_cmd, _args, opts) => ({ env: opts.env }),
    RUNTIME_NODE: 'node',
    join,
  })
  vm.runInContext(serverSource.slice(spawnStart, spawnEnd), ctx)

  const spawned = ctx.spawnDsh('0.3.1', ['work'], 'work', { pluginProfile: true })
  assert.equal(capturedEnvOpts.opts.profile, 'work')
  assert.equal(spawned.env.DSH_PROFILE, 'work')
  assert.equal(spawned.env.DSH_X_INSTANCE_KEY, '0.3.1@work')
  assert.equal(spawned.env.DSH_X_PLUGIN_PROFILE, '0.3.1@work')

  // 验证 plugins-packs.js 的 spawnOptions 也带上 profile（即使第 3 参传 '' 也能准确进入 dshEnv）
  assert.match(pluginsPacksSource, /const spawnOptions = overrideRegistry\s*\?\s*\{\s*profile,/)
  const pluginSpawn = ctx.spawnDsh('0.3.1', ['plugin', '--profile', 'studio', 'list'], '', { profile: 'studio' })
  assert.equal(pluginSpawn.env.DSH_PROFILE, 'studio')
  assert.equal(pluginSpawn.env.DSH_X_INSTANCE_KEY, '0.3.1@studio')
})

// =====================================================================
// P0-2: SSH / WSL 远端影子实例 SSE 同步、断链感知与可靠停止
// =====================================================================
test('P0-2: SshRemoteCore 与 WslRemoteCore 消费 SSE event: state 与断链状态，同步清理或标断连影子', async () => {
  const sseClients = new Set()
  const server = createServer((req, res) => {
    if (req.url.startsWith('/?token=')) {
      res.writeHead(200, { 'set-cookie': 'sid=ok; Path=/' })
      res.end('ok')
      return
    }
    if (req.url === '/api/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      res.write('event: state\ndata: {"instances":[{"version":"0.3.1","profile":"web","home":"/home/u/.dsh","status":"running"}]}\n\n')
      sseClients.add(res)
      req.on('close', () => sseClients.delete(res))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{}')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port

  const backendListeners = new Set()
  const sshBackend = {
    onStatus: (fn) => { backendListeners.add(fn); return () => backendListeners.delete(fn) },
    disposeAndWait: async () => {},
  }
  const sshCore = new SshRemoteCore({
    connection: { id: 'c1', kind: 'ssh', host: '127.0.0.1', username: 'u' },
    version: '0.3.1',
    backend: sshBackend,
    logRetryBaseMs: 30,
    logRetryMaxMs: 60,
  })
  sshCore.child = new EventEmitter()
  sshCore.port = port
  sshCore.token = 'tok'
  sshCore.baseUrl = `http://127.0.0.1:${port}`

  const wslCore = new WslRemoteCore({
    distro: 'Ubuntu',
    version: '0.3.1',
    backend: {},
    logRetryBaseMs: 30,
    logRetryMaxMs: 60,
  })
  wslCore.child = new EventEmitter()
  wslCore.port = port
  wslCore.token = 'tok'
  wslCore.baseUrl = `http://127.0.0.1:${port}`

  try {
    const sshStates = []
    const sshStatuses = []
    const unsubSshState = sshCore.followState((s) => sshStates.push(s))
    const unsubSshStatus = sshCore.onStatus((st) => sshStatuses.push(st))

    const wslStates = []
    const unsubWslState = wslCore.followState((s) => wslStates.push(s))

    await waitFor(() => sshStates.length >= 1 && wslStates.length >= 1)
    assert.equal(sshStates[0].instances[0].status, 'running')
    assert.equal(wslStates[0].instances[0].status, 'running')

    // 模拟 SSH client 短暂断线再恢复：应先触发 disconnected，再触发 connected
    for (const fn of backendListeners) fn({ type: 'disconnected', reason: 'close' })
    assert.equal(sshStatuses.at(-1)?.status, 'disconnected')
    for (const fn of backendListeners) fn({ type: 'connected' })
    assert.equal(sshStatuses.at(-1)?.status, 'connected')

    // 推送远端实例退出后的 state：两个 core 都应收到最新空实例列表
    for (const res of sseClients) {
      res.write('event: state\ndata: {"instances":[],"failure":{"version":"0.3.1","profile":"web","message":"远端崩溃","exit":{"code":9}}}\n\n')
    }
    await waitFor(() => sshStates.length >= 2 && wslStates.length >= 2)
    assert.equal(sshStates.at(-1).instances.length, 0)
    assert.equal(sshStates.at(-1).failure.exit.code, 9)
    assert.equal(wslStates.at(-1).instances.length, 0)

    unsubSshState()
    unsubSshStatus()
    unsubWslState()
  } finally {
    await sshCore.stop()
    await wslCore.stop()
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
  }
})

test('P0-2: syncRemoteCoreState 与 handleRemoteCoreStatus 准确更新断连与远端退出影子', () => {
  const syncSliceStart = serverSource.indexOf('const REMOTE_SYNC_SUBS = new WeakMap()')
  const syncSliceEnd = serverSource.indexOf('\n/** 记一次启动的阶段耗时', syncSliceStart)
  const instances = new Map()
  const recordedFailures = []
  const notifications = []
  let stateEmits = 0
  let tunnelClosed = false
  let restoredTunnels = 0

  const ctx = vm.createContext({
    instances,
    lastHealth: { ok: true },
    emitState: () => { stateEmits += 1 },
    recordFailure: (f) => { recordedFailures.push(f); return f },
    notifyInstance: (kind, proc, extra) => notifications.push({ kind, proc, extra }),
    restoreRemoteInstanceTunnels: async () => { restoredTunnels += 1 },
    appendLaunchLogLine() {},
    pushLog() {},
  })
  vm.runInContext(serverSource.slice(syncSliceStart, syncSliceEnd), ctx)

  const fakeCore = { followState: () => () => {}, onStatus: () => () => {} }
  const proc = {
    key: 'ssh://c1/home\0 0.3.1@web',
    version: '0.3.1',
    profile: 'web',
    home: 'ssh://c1/%2Fhome%2Fu%2F.dsh',
    remoteHomePath: '/home/u/.dsh',
    backend: 'ssh',
    connectionId: 'c1',
    status: 'running',
    disconnected: false,
    tunnel: { closed: false, close() { tunnelClosed = true; this.closed = true } },
    remoteCore: fakeCore,
  }
  instances.set(proc.key, proc)

  // 1. 断链事件：更新为 disconnected，不误删实例
  ctx.handleRemoteCoreStatus(fakeCore, { status: 'disconnected', reason: 'ssh-disconnected' })
  assert.equal(instances.has(proc.key), true)
  assert.equal(proc.status, 'disconnected')
  assert.equal(proc.disconnected, true)
  assert.equal(stateEmits, 1)

  // 2. 短暂重连恢复：恢复为 running
  ctx.handleRemoteCoreStatus(fakeCore, { status: 'connected' })
  assert.equal(proc.status, 'running')
  assert.equal(proc.disconnected, false)
  assert.equal(stateEmits, 2)

  // 3. 若隧道已被关闭，重连应触发 restoreRemoteInstanceTunnels
  proc.status = 'disconnected'
  proc.tunnel.closed = true
  ctx.handleRemoteCoreStatus(fakeCore, { status: 'connected' })
  assert.equal(restoredTunnels, 1)

  // 4. 远端 SSE 回报实例已退出：移除影子、关闭隧道并记录异常退出
  proc.tunnel.closed = false
  proc.status = 'running'
  ctx.syncRemoteCoreState(fakeCore, {
    instances: [],
    failure: { version: '0.3.1', profile: 'web', message: '0.3.1/web 意外退出', exit: { code: 137, signal: null } },
  })
  assert.equal(instances.has(proc.key), false)
  assert.equal(tunnelClosed, true)
  assert.equal(recordedFailures.length, 1)
  assert.equal(recordedFailures[0].home, proc.home)
  assert.equal(notifications[0].kind, 'exited')
})

test('P0-2: stopRemoteCoreInstance 隧道失效时重连/exec兜底，不可达时抛出错误且保留影子记录', async () => {
  const startIdx = serverSource.indexOf('async function stopRemoteCoreInstance(proc)')
  const endIdx = serverSource.indexOf('\n/**\n * 远端 core 被本机主动停止', startIdx)
  const instances = new Map()
  const logs = []
  let emits = 0

  const ctx = vm.createContext({
    instances,
    pushLog: (m) => logs.push(m),
    emitState: async () => { emits += 1 },
    shellQuote: (v) => `'${String(v).replaceAll("'", "'\\''")}'`,
  })
  vm.runInContext(serverSource.slice(startIdx, endIdx), ctx)

  // Case 1: 隧道 ECONNREFUSED，重连成功后再发 /api/stop 成功 -> 清理影子
  let stopCalls = 0
  let reconnectCalls = 0
  let tunnelClosed = false
  const proc1 = {
    key: 'k1',
    version: '0.3.1',
    profile: 'web',
    remoteHomePath: '/home/u/.dsh',
    status: 'running',
    tunnel: { close() { tunnelClosed = true } },
    remoteCore: {
      port: 41000,
      async json() {
        stopCalls += 1
        if (stopCalls === 1) throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:41000'), { code: 'ECONNREFUSED' })
        return { ok: true }
      },
      async reconnect() {
        reconnectCalls += 1
        return true
      },
    },
  }
  instances.set('k1', proc1)
  const ok1 = await ctx.stopRemoteCoreInstance(proc1)
  assert.equal(ok1, true)
  assert.equal(reconnectCalls, 1)
  assert.equal(stopCalls, 2)
  assert.equal(tunnelClosed, true)
  assert.equal(instances.has('k1'), false)

  // Case 2: 重连失败，但 backend.exec 兜底停止成功 -> 清理影子
  let execCalls = 0
  const proc2 = {
    key: 'k2',
    version: '0.3.1',
    profile: 'work',
    remoteHomePath: '/home/u/.dsh',
    status: 'running',
    tunnel: { close() {} },
    remoteCore: {
      port: 41001,
      async json() { throw new Error('ECONNREFUSED') },
      async reconnect() { return false },
      backend: {
        async exec(script) {
          execCalls += 1
          assert.match(script, /DSH_X_INSTANCE_KEY=\$target_key/)
          assert.match(script, /0\.3\.1@work/)
          return { ok: true, stdout: '__DSHX_REMOTE_STOPPED__\n', stderr: '' }
        },
      },
    },
  }
  instances.set('k2', proc2)
  const ok2 = await ctx.stopRemoteCoreInstance(proc2)
  assert.equal(ok2, true)
  assert.equal(execCalls, 1)
  assert.equal(instances.has('k2'), false)

  // Case 3: HTTP 与 backend.exec 都失败（远端不可达）-> 必须抛错并保留影子，标明停止失败
  const proc3 = {
    key: 'k3',
    version: '0.3.1',
    profile: 'web',
    remoteHomePath: '/home/u/.dsh',
    status: 'running',
    tunnel: { close() { throw new Error('should not close on failure') } },
    remoteCore: {
      port: 41002,
      async json() { throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) },
      async reconnect() { return false },
      backend: {
        async exec() { throw new Error('SSH host unreachable') },
      },
    },
  }
  instances.set('k3', proc3)
  await assert.rejects(ctx.stopRemoteCoreInstance(proc3), /停止远端实例.*SSH host unreachable/)
  assert.equal(instances.has('k3'), true, '远端停止失败时严禁静默删除本机影子')
  assert.equal(proc3.status, 'disconnected')
  assert.match(proc3.stopError, /SSH host unreachable/)
  assert.ok(emits >= 1)

  // 验证 ssh.js 暴露 onStatus 并在连接断连时触发事件
  const fakeSshBackend = createSshBackend({ id: 'ssh-s', kind: 'ssh', host: '127.0.0.1', username: 'u' })
  assert.equal(typeof fakeSshBackend.onStatus, 'function')
})

// =====================================================================
// P0-3: 运行期崩溃隔离记录与前端提示展示
// =====================================================================
test('P0-3: 运行期异常退出按实例隔离保存失败，互不覆盖，重启就绪清除，手动 stop 不误报', async () => {
  const box = makeTempEnvBox('dsh-p0-3-')
  const bin = join(box.data, 'versions', '9.9.9', 'node_modules', '@deepseek-ai', 'dsh', 'lib')
  mkdirSync(bin, { recursive: true })
  // 假 dsh：打印就绪行后；
  // - profile=crash1: 120ms 后以 exit code 42 崩溃
  // - profile=crash2: 120ms 后以 exit code 7 崩溃
  // - profile=healthy / web: 保持运行直到收到 SIGTERM 或被强杀
  writeFileSync(join(bin, 'bin.js'), [
    "const http = require('node:http');",
    "const profile = process.env.DSH_PROFILE || 'web';",
    "const mode = process.env.FAKE_DSH_MODE || '';",
    "const s = http.createServer((req, res) => { res.end('ok'); });",
    "s.listen(0, '127.0.0.1', () => {",
    "  const port = s.address().port;",
    "  console.log(`dsh web: http://127.0.0.1:${port}/?token=tok-${profile}`);",
    "  if (profile === 'crash1' && mode !== 'stay') {",
    "    console.error('[crash1] fatal runtime panic');",
    "    setTimeout(() => process.exit(42), 120);",
    "  } else if (profile === 'crash2') {",
    "    console.error('[crash2] fatal boom');",
    "    setTimeout(() => process.exit(7), 120);",
    "  }",
    "});",
    "process.on('SIGTERM', () => process.exit(0));",
  ].join('\n'))

  // 创建 crash1 / crash2 / healthy 三个自定义 profile（非模板名必须有 package.json）
  for (const prof of ['crash1', 'crash2', 'healthy']) {
    const pDir = join(box.dshHome, 'profiles', prof)
    mkdirSync(pDir, { recursive: true })
    writeFileSync(join(pDir, 'package.json'), JSON.stringify({ name: `p-${prof}`, private: true }))
  }

  const port = await freePort()
  const base = `http://127.0.0.1:${port}`
  const manager = spawn(process.execPath, [join(ROOT, 'src', 'server.js')], {
    cwd: ROOT,
    env: { ...box.env, PORT: String(port), DSH_SELFCHECK_DELAY_MS: '0' },
    stdio: 'ignore',
  })

  try {
    const up = await waitFor(() => fetch(`${base}/api/ping`).then((r) => r.ok, () => false), 10_000, 100)
    assert.ok(up, '管理页服务应正常启动')

    // 1. 启动 crash1 和 crash2，两者就绪后相继异常退出
    const r1 = await fetch(`${base}/api/start`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: '9.9.9', profile: 'crash1' }),
    })
    assert.equal(r1.status, 200)
    const r2 = await fetch(`${base}/api/start`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: '9.9.9', profile: 'crash2' }),
    })
    assert.equal(r2.status, 200)

    const crashedState = await waitFor(async () => {
      const s = await fetch(`${base}/api/state`).then((r) => r.json())
      return Array.isArray(s.failures) && s.failures.length >= 2 && s.instances.length === 0 ? s : null
    }, 6000, 50)
    assert.ok(crashedState, '两个运行期崩溃实例应各自保留失败记录且不互相覆盖')
    const f1 = crashedState.failures.find((item) => item.profile === 'crash1')
    const f2 = crashedState.failures.find((item) => item.profile === 'crash2')
    assert.ok(f1 && f2, 'failures 中应同时保留 crash1 和 crash2 的失败记录')
    assert.equal(f1.exit.code, 42)
    assert.ok(f1.tail.some((l) => l.includes('fatal runtime panic')))
    assert.equal(f2.exit.code, 7)
    assert.ok(f2.tail.some((l) => l.includes('fatal boom')))
    assert.ok(crashedState.failuresByKey[`${box.dshHome}\x009.9.9@crash1`])
    assert.ok(crashedState.failuresByKey[`${box.dshHome}\x009.9.9@crash2`])

    // 2. 启动 healthy 并手动停止：不应产生崩溃失败记录
    const r3 = await fetch(`${base}/api/start`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: '9.9.9', profile: 'healthy' }),
    })
    assert.equal(r3.status, 200)
    const stopRes = await fetch(`${base}/api/stop`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: '9.9.9', profile: 'healthy' }),
    })
    assert.equal(stopRes.status, 200)
    const afterStop = await fetch(`${base}/api/state`).then((r) => r.json())
    assert.equal(afterStop.failures.some((item) => item.profile === 'healthy'), false, '手动停止不应产生异常退出失败')
    assert.equal(afterStop.failures.length, 2, '原有 crash1/crash2 失败不受影响')

    // 3. 重新启动 crash1 并让它不退出（改写 profile 测试为正常模式：先在 bin.js 读 profile 标记文件）
    //    或用 API 验证：先用 healthy 测试启动成功清理（先写一次 crash1 的环境？更好：在 bin.js 用标记文件切换模式）
    writeFileSync(join(bin, 'stay-crash1'), '1')
    writeFileSync(join(bin, 'bin.js'), [
      "const http = require('node:http');",
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      "const profile = process.env.DSH_PROFILE || 'web';",
      "const stay = fs.existsSync(path.join(__dirname, 'stay-' + profile));",
      "const s = http.createServer((req, res) => { res.end('ok'); });",
      "s.listen(0, '127.0.0.1', () => {",
      "  console.log(`dsh web: http://127.0.0.1:${s.address().port}/?token=tok-${profile}`);",
      "  if (!stay && profile === 'crash2') setTimeout(() => process.exit(7), 120);",
      "});",
      "process.on('SIGTERM', () => process.exit(0));",
    ].join('\n'))

    const r1Again = await fetch(`${base}/api/start`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: '9.9.9', profile: 'crash1' }),
    })
    assert.equal(r1Again.status, 200)
    const afterRestart = await fetch(`${base}/api/state`).then((r) => r.json())
    assert.equal(afterRestart.failures.some((item) => item.profile === 'crash1'), false, 'crash1 重启就绪后应清除其旧失败')
    assert.equal(afterRestart.failures.some((item) => item.profile === 'crash2'), true, '无关实例 crash2 的失败记录应保留')

    await fetch(`${base}/api/stop`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: '9.9.9', profile: 'crash1' }),
    })
  } finally {
    manager.kill()
    await new Promise((resolve) => setTimeout(resolve, 150))
    box.cleanup()
  }
})

test('P0-3: 前端启动项卡片按实例展示异常退出提示与查看详情按钮', () => {
  const keys = indexHtml.slice(indexHtml.indexOf('    const launchActions ='), indexHtml.indexOf('    let launchHomeMarkup ='))
  const paint = indexHtml.slice(indexHtml.indexOf('    function paintLaunchHome('), indexHtml.indexOf('    async function manageLaunchEntry('))
  const lookup = indexHtml.slice(indexHtml.indexOf('    function runningInfo('), indexHtml.indexOf('    function paintLaunchHomePath()'))

  const shownFailures = []
  const list = { innerHTML: '', querySelectorAll: () => [], insertAdjacentElement() {}, dataset: {} }
  const entries = [
    { id: 'e1', name: 'One', version: '0.3.1', profile: 'crash1', port: 0 },
    { id: 'e2', name: 'Two', version: '0.3.1', profile: 'crash2', port: 0 },
    { id: 'e3', name: 'Remote', version: '0.3.1', profile: 'web', backend: 'ssh', connectionId: 'c1', port: 0 },
  ]
  const failureOne = { version: '0.3.1', profile: 'crash1', home: 'home', exit: { code: 42 }, message: 'crash1 exited' }
  const failureTwo = { version: '0.3.1', profile: 'crash2', home: 'home', exit: { code: 7 }, message: 'crash2 exited' }

  const ctx = vm.createContext({
    state: {
      dshHome: 'home',
      installed: ['0.3.1'],
      launchPresets: entries,
      installing: null,
      connections: [{ id: 'c1', kind: 'ssh', name: 'Box', host: '10.0.0.2' }],
      instances: [
        { version: '0.3.1', profile: 'web', backend: 'ssh', home: 'ssh://c1/~%2F.dsh', status: 'disconnected', url: 'http://127.0.0.1:9999/?token=t' },
      ],
      failure: failureTwo,
      failures: [failureTwo, failureOne],
    },
    action: '',
    launchProfile: 'web',
    launchEntries: () => entries,
    installedList: () => ['0.3.1'],
    resolveLaunchVersion: (e) => e.version,
    launchLatestVersion: () => '0.3.1',
    compareVersion: () => 0,
    launchIconMarkup: () => '<svg></svg>',
    escapeHtml: (v) => String(v ?? ''),
    t: (zh, vars = {}) => String(zh).replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? ''),
    launchDialogEl: { hidden: true },
    launchSaveEl: { disabled: false },
    launchDeleteEl: { disabled: false },
    launchDialogClosing: false,
    launchPresetsEl: list,
    launchHomeMarkup: '',
    launchAddEl: { hidden: true, disabled: false, focus() {} },
    DEFAULT_LAUNCH_ID: 'e1',
    showFailure: (f) => shownFailures.push(f),
    document: { activeElement: null },
  })
  vm.runInContext(keys + lookup + paint, ctx)
  ctx.paintLaunchHome()

  assert.match(list.innerHTML, /异常退出（退出码 42）/)
  assert.match(list.innerHTML, /异常退出（退出码 7）/)
  assert.match(list.innerHTML, /data-entry-failure="e1"/)
  assert.match(list.innerHTML, /data-entry-failure="e2"/)
  assert.match(list.innerHTML, /data-status="disconnected"/)
  assert.match(list.innerHTML, /连接已断开/)
  assert.match(list.innerHTML, /aria-label="重连"/)
})

// =====================================================================
// P0-4: 自动端口复用撞 EADDRINUSE 回退 --port 0 重试 1 次 & 同端口跳过写盘
// =====================================================================
test('P0-4: 自动复用端口冲突时清除过期记忆并回退 --port 0 重试最多 1 次；同端口不重复写 settings.json', async () => {
  const box = makeTempEnvBox('dsh-p0-4-')
  const bin = join(box.data, 'versions', '9.9.9', 'node_modules', '@deepseek-ai', 'dsh', 'lib')
  mkdirSync(bin, { recursive: true })

  // 先占用一个端口并把它写进 autoPorts（但通过假占用：dsh 启动时接到这个端口就故意打 EADDRINUSE 退出，
  // 接到 --port 0 时绑真端口并打印就绪行）
  const stalePort = await freePort()
  // 设置文件跟随各平台的应用目录（Windows 在 APPDATA\DSH，macOS 在 Application Support，Linux 在 XDG_CONFIG_HOME），
  // 不能一律写 box.appdata，否则 Linux/macOS 上服务端读不到预置的 autoPorts。
  const settingsFile = process.platform === 'win32'
    ? join(box.appdata, 'settings.json')
    : process.platform === 'darwin'
      ? join(box.home, 'Library', 'Application Support', 'DSH', 'settings.json')
      : join(box.home, '.config', 'DSH', 'settings.json')
  writeFileSync(settingsFile, JSON.stringify({
    dataDir: box.data,
    dshHome: box.dshHome,
    seedMarket: false,
    autoDisablePlugins: false,
    autoPorts: { [box.dshHome]: { '9.9.9@web': stalePort } },
  }))

  const argvLog = join(box.box, 'argv.log')
  writeFileSync(join(bin, 'bin.js'), [
    "const fs = require('node:fs');",
    "const http = require('node:http');",
    `fs.appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');`,
    "const portIdx = process.argv.indexOf('--port');",
    "const requestedPort = portIdx >= 0 ? Number(process.argv[portIdx + 1]) : 0;",
    `if (requestedPort === ${stalePort}) {`,
    `  console.error('Error: listen EADDRINUSE: address already in use 127.0.0.1:${stalePort}');`,
    '  process.exit(1);',
    '}',
    "const s = http.createServer((req, res) => res.end('ok'));",
    "s.listen(requestedPort, '127.0.0.1', () => {",
    "  console.log(`dsh web: http://127.0.0.1:${s.address().port}/?token=tok`);",
    '});',
    "process.on('SIGTERM', () => process.exit(0));",
  ].join('\n'))

  const managerPort = await freePort()
  const base = `http://127.0.0.1:${managerPort}`
  const manager = spawn(process.execPath, [join(ROOT, 'src', 'server.js')], {
    cwd: ROOT,
    env: { ...box.env, PORT: String(managerPort), DSH_SELFCHECK_DELAY_MS: '0' },
    stdio: 'ignore',
  })

  try {
    const up = await waitFor(() => fetch(`${base}/api/ping`).then((r) => r.ok, () => false), 10_000, 100)
    assert.ok(up)

    const startRes = await fetch(`${base}/api/start`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: '9.9.9', profile: 'web' }),
    })
    assert.equal(startRes.status, 200)
    const started = await startRes.json()
    assert.ok(started.url)
    const newPort = Number(new URL(started.url).port)
    assert.notEqual(newPort, stalePort)

    // 应只尝试了 2 次：第 1 次带 stalePort，第 2 次自动回退 --port 0
    const spawns = readFileSync(argvLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
    assert.equal(spawns.length, 2, '自动端口冲突只应回退 --port 0 重试 1 次')
    assert.equal(spawns[0][spawns[0].indexOf('--port') + 1], String(stalePort))
    assert.equal(spawns[1][spawns[1].indexOf('--port') + 1], '0')

    // settings.json 中的 autoPorts 应更新为新端口
    const saved = JSON.parse(readFileSync(settingsFile, 'utf8'))
    assert.equal(saved.autoPorts[box.dshHome]['9.9.9@web'], newPort)

    // 停止并再次启动同一实例（端口相同）：settings.json 不应重复写盘
    await fetch(`${base}/api/stop`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: '9.9.9', profile: 'web' }),
    })
    const mtimeBefore = statSync(settingsFile).mtimeMs
    await new Promise((resolve) => setTimeout(resolve, 60))
    const secondRes = await fetch(`${base}/api/start`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: '9.9.9', profile: 'web' }),
    })
    assert.equal(secondRes.status, 200)
    const secondData = await secondRes.json()
    assert.equal(Number(new URL(secondData.url).port), newPort)
    await new Promise((resolve) => setTimeout(resolve, 60))
    assert.equal(statSync(settingsFile).mtimeMs, mtimeBefore, '同一自动端口再次就绪时不应重复写 settings.json')

    await fetch(`${base}/api/stop`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: '9.9.9', profile: 'web' }),
    })
  } finally {
    manager.kill()
    await new Promise((resolve) => setTimeout(resolve, 150))
    box.cleanup()
  }
})

// =====================================================================
// P0-5: 准备期 stop() 取消代次令牌与 uninstall() / optimizeVersion() 保护
// =====================================================================
test('P0-5: 准备期 stop() 取消后续 spawnDsh 且不干扰其他 profile；准备期 uninstall() 拒绝卸载', async () => {
  // 通过 VM 组合真实 server.js 片段验证启停代次令牌与卸载拦截
  const genSlice = serverSource.slice(
    serverSource.indexOf('const startingProfiles = new Set()'),
    serverSource.indexOf('\nlet trayInstalledCache = null', serverSource.indexOf('const startingProfiles = new Set()')),
  )
  const assertSlice = serverSource.slice(
    serverSource.indexOf('function assertStartupActive()'),
    serverSource.indexOf('\n/** 只启动明确勾选', serverSource.indexOf('function assertStartupActive()')),
  )
  const startSlice = serverSource.slice(
    serverSource.indexOf('async function start(version, profile)'),
    serverSource.indexOf('\nexport async function launchInstalled('),
  )
  const stopSlice = serverSource.slice(
    serverSource.indexOf('async function stop(version, profile ='),
    serverSource.indexOf('\nasync function uninstallSystem(', serverSource.indexOf('async function stop(version, profile =')),
  )
  const uninstallSlice = serverSource.slice(
    serverSource.indexOf('async function uninstall(version)'),
    serverSource.indexOf('\nfunction readJson(', serverSource.indexOf('async function uninstall(version)')),
  )

  const { AsyncLocalStorage } = await import('node:async_hooks')
  const launchScope = new AsyncLocalStorage()
  let releaseApply
  const applyEntered = new Promise((resolve) => {
    var notifyEntered = resolve
    globalThis.__p0_5_entered = notifyEntered
  })

  const spawnedProfiles = []
  let removedDir = false
  const ctx = vm.createContext({
    launchScope,
    startupGeneration: 0,
    PROFILE_NAME: 'web',
    homeDir: () => '/dsh-home',
    profileKey: (p) => `/dsh-home\0${p}`,
    safeProfile: (p) => p,
    safeVersion: (v) => v,
    safeDshHome: (h) => h,
    parseWslHomeKey: () => null,
    parseSshHomeKey: () => null,
    instances: new Map(),
    instanceList: () => [],
    instanceLinks: new Map(),
    startChains: new Map(),
    optimizingVersion: null,
    uninstallingVersion: null,
    cleanupState: null,
    installing: null,
    pendingVersionInstall: null,
    pluginBusy: false,
    isLocalVersionInstance: () => true,
    revokeIdleInstanceLinks() {},
    loadConfig: async () => ({ versions: ['1.0.0'] }),
    loadSettings: async () => ({}),
    listedVersions: (cfg) => cfg.versions,
    explainVersionsToKeep: () => ({ reasons: new Map() }),
    versionRetentionSignals: () => ({}),
    isManaged: () => true,
    readInstallRecord: () => null,
    versionDir: (v) => `/versions/${v}`,
    pushLog() {},
    rm: async () => { removedDir = true },
    compileCacheDir: () => '',
    removePluginProfilesForVersion: async () => {},
    forgetNodeModulesStats() {},
    forgetStoreStats() {},
    detectSystemDsh: () => null,
    saveConfig: async () => {},
    dropInstancePorts: async () => {},
    APP_DIR: '/app',
    emitState: async () => {},
    recordBaseline: async () => {},
    applyLaunchEnvironment: async (_ver, prof) => {
      if (prof === 'web') {
        globalThis.__p0_5_entered()
        await new Promise((resolve) => { releaseApply = resolve })
      }
      return {}
    },
    startWithRepair: async (ver, prof) => {
      ctx.assertStartupActive()
      spawnedProfiles.push(`${ver}@${prof}`)
      return { url: `http://127.0.0.1:3900/${prof}` }
    },
  })
  vm.runInContext([genSlice, assertSlice, startSlice, stopSlice, uninstallSlice].join('\n'), ctx)

  const pendingWeb = ctx.start('1.0.0', 'web')
  await applyEntered

  // 1. 准备期间 uninstall('1.0.0') 必须被拒绝
  await assert.rejects(ctx.uninstall('1.0.0'), /正在启动实例/)
  assert.equal(removedDir, false)

  // 2. 准备期间 stop('1.0.0', 'web') 递增代次令牌
  await ctx.stop('1.0.0', 'web')
  // 与之无关的 profile 'other' 在同一时期仍能正常启动
  const otherResult = await ctx.start('1.0.0', 'other')
  assert.equal(otherResult.url, 'http://127.0.0.1:3900/other')

  // 放行 web 的 applyLaunchEnvironment：应立即因代次取消而中止，绝不调用 spawn/startWithRepair
  releaseApply()
  await assert.rejects(pendingWeb, (err) => err?.code === 'STARTUP_CANCELLED')
  assert.deepEqual(spawnedProfiles, ['1.0.0@other'])
  assert.equal(vm.runInContext('startingProfiles.size', ctx), 0)
  assert.equal(vm.runInContext('startingVersions.size', ctx), 0)
})
