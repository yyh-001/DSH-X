/**
 * `dshx` CLI 启动与运行期性能回归测试：
 * 1. 懒加载：`--version` / 裸命令 / `schema` / `--describe` / `--help` / 未知命令组绝不加载 client/resolvers/commands/settings/sync；
 * 2. 脱离 `settings.js -> sync.js`：`logs --offline` / `daemon status` / `status` / `settings` / `backup` / `api` / `instance` 均不拉入 `sync.js`；
 * 3. `resolveConfiguredPort()` 优先级与端口合法性校验与 `settings.js` 对齐；
 * 4. 4 并发分批端口发现（`scanManagerPorts` + `discoverManager`）的确定性最低端口优先、早停与 4x 耗时收益；
 * 5. `status` / `instance` / `resolveInstance` 默认带 `?icons=0`，`status` 默认跳过 `/api/sessions` 并从 `/api/state` 构建 `homes`；
 * 6. `resolveHome` 优先命中 `/api/state` 避免触发 `/api/sessions` 全盘扫描，仅未命中时回退 `/api/sessions`。
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer as createHttpServer } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgv } from '../src/cli/args.js'
import { discoverManager, scanManagerPorts } from '../src/cli/client.js'
import { runInstance } from '../src/cli/commands/instance.js'
import { runStatus } from '../src/cli/commands/status.js'
import { EXIT_CODES } from '../src/cli/errors.js'
import { buildHomesFromState, resolveHome, resolveInstance } from '../src/cli/resolvers.js'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const ROOT_URL = pathToFileURL(ROOT).href.replace(/\/+$/u, '')

/** 异步执行子进程，避免阻塞当前进程内的 mock HTTP 服务器事件循环。 */
function runNodeAsync(args, env = {}, timeoutMs = 20_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try { child.kill() } catch { /* ignore */ }
      reject(new Error(`Subprocess timed out after ${timeoutMs}ms\nstderr=${stderr}\nstdout=${stdout}`))
    }, timeoutMs)
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8') })
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8') })
    child.on('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (status) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ status, stdout, stderr })
    })
  })
}

/**
 * 在全新子进程中用 `module.registerHooks` 追踪本次 `executeCli(argv)` 加载的所有本地 ESM 文件。
 */
async function traceCliLoadedModules(argv, env = {}) {
  const cleanEnv = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith('DSH_') && k.toUpperCase() !== 'PORT'),
  )
  const runnerUrl = pathToFileURL(join(ROOT, 'src', 'cli', 'runner.js')).href
  const script = `
    import { registerHooks } from 'node:module'
    const loaded = []
    registerHooks({
      load(url, context, nextLoad) {
        loaded.push(url)
        return nextLoad(url, context)
      },
    })
    const { executeCli } = await import(${JSON.stringify(runnerUrl)})
    const result = await executeCli(${JSON.stringify(argv)})
    process.stdout.write(JSON.stringify({ exitCode: result.exitCode, payload: result.payload, loaded }))
  `
  const proc = await runNodeAsync(['--input-type=module', '-e', script], { ...cleanEnv, ...env })
  assert.equal(proc.status, 0, `trace subprocess failed: stderr=${proc.stderr}\nstdout=${proc.stdout}`)
  const parsed = JSON.parse(proc.stdout)
  const relLoaded = parsed.loaded
    .filter((u) => u.startsWith(ROOT_URL))
    .map((u) => u.slice(ROOT_URL.length + 1).toLowerCase())
  return { exitCode: parsed.exitCode, payload: parsed.payload, relLoaded }
}

/** 轻量 mock HTTP 管理器，记录收到的每个请求路径与查询串。 */
async function startMockManager(routes = {}) {
  const requests = []
  const server = createHttpServer((req, res) => {
    const parsed = new URL(req.url || '/', 'http://127.0.0.1')
    requests.push({
      method: req.method,
      pathname: parsed.pathname,
      search: parsed.search,
      query: Object.fromEntries(parsed.searchParams.entries()),
    })
    if (parsed.pathname === '/api/ping') {
      const addr = server.address()
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ app: 'dsh-x', port: addr.port, version: '0.0.0-test' }))
      return
    }
    const handler = routes[parsed.pathname]
    if (typeof handler === 'function') {
      const body = handler(parsed, req)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
      return
    }
    if (handler !== undefined) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(typeof handler === 'string' ? handler : JSON.stringify(handler))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true }))
  })
  await new Promise((resolve, reject) => server.on('error', reject).listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

/** 构造用于直测命令/解析器的 mock client，记录所有 GET/rawRequest 调用。 */
function createMockClient(responder) {
  const calls = []
  const dispatch = async (method, path, options = {}, scoped = false) => {
    const query = options?.query && typeof options.query === 'object' ? { ...options.query } : {}
    calls.push({ method, path, query, scoped })
    return await responder({ method, path, query, scoped, options })
  }
  return {
    baseUrl: 'http://127.0.0.1:3780',
    port: 3780,
    version: '0.0.0-test',
    autoStarted: false,
    calls,
    rawRequest: (method, path, options = {}) => dispatch(method, path, options, false),
    get: (path, options = {}) => dispatch('GET', path, options, true),
    post: (path, body = {}, options = {}) => dispatch('POST', path, { ...options, body }, true),
  }
}

/** 尝试在 127.0.0.1 上申请连续 3 个空闲端口，供真实 socket 发现测试使用。 */
async function listenOnConsecutivePorts() {
  for (let attempt = 0; attempt < 25; attempt += 1) {
    const probe = createHttpServer((_req, res) => { res.statusCode = 404; res.end() })
    await new Promise((resolve, reject) => probe.on('error', reject).listen(0, '127.0.0.1', resolve))
    const base = probe.address().port
    await new Promise((resolve) => probe.close(resolve))
    if (base > 65500) continue

    const s1 = createHttpServer()
    const s2 = createHttpServer()
    const ok1 = await new Promise((resolve) => {
      s1.once('error', () => resolve(false))
      s1.listen(base + 1, '127.0.0.1', () => resolve(true))
    })
    if (!ok1) continue
    const ok2 = await new Promise((resolve) => {
      s2.once('error', () => resolve(false))
      s2.listen(base + 2, '127.0.0.1', () => resolve(true))
    })
    if (!ok2) {
      await new Promise((resolve) => s1.close(resolve))
      continue
    }
    return { base, s1, s2 }
  }
  throw new Error('Could not allocate consecutive free localhost ports')
}

test('懒加载：--version / 裸命令 / schema / --describe / --help / 未知命令组绝不加载 client.js、resolvers.js、commands/*、settings.js 或 sync.js', async () => {
  const cases = [
    { argv: ['--version'], expectExit: EXIT_CODES.OK },
    { argv: [], expectExit: EXIT_CODES.OK },
    { argv: ['schema'], expectExit: EXIT_CODES.OK },
    { argv: ['schema', 'launch'], expectExit: EXIT_CODES.OK },
    { argv: ['instance', '--describe'], expectExit: EXIT_CODES.OK },
    { argv: ['--help'], expectExit: EXIT_CODES.OK },
    { argv: ['nonexistent-group'], expectExit: EXIT_CODES.USAGE },
  ]

  for (const { argv, expectExit } of cases) {
    const { exitCode, relLoaded } = await traceCliLoadedModules(argv)
    assert.equal(exitCode, expectExit, `argv=${JSON.stringify(argv)} exitCode mismatch`)
    assert.equal(relLoaded.includes('src/cli/client.js'), false, `${JSON.stringify(argv)} must not load client.js`)
    assert.equal(relLoaded.includes('src/cli/resolvers.js'), false, `${JSON.stringify(argv)} must not load resolvers.js`)
    assert.equal(relLoaded.includes('src/settings.js'), false, `${JSON.stringify(argv)} must not load settings.js`)
    assert.equal(relLoaded.includes('src/sync.js'), false, `${JSON.stringify(argv)} must not load sync.js`)
    assert.equal(
      relLoaded.some((p) => p.startsWith('src/cli/commands/')),
      false,
      `${JSON.stringify(argv)} must not load any command module, got: ${relLoaded.join(', ')}`,
    )
  }
})

test('脱离 settings.js -> sync.js：logs --offline / daemon status / status / settings / backup / api / instance 均不加载 sync.js', async (t) => {
  const tmpAppDir = mkdtempSync(join(tmpdir(), 'dshx-cli-perf-lazy-'))
  writeFileSync(join(tmpAppDir, 'manager.log'), '[info] hello\n')
  const mock = await startMockManager({
    '/api/state': { dshHome: '/tmp/home', dshHomes: [], dshHomeNames: {}, launchPresets: [], instances: [], installed: [], profile: 'web' },
    '/api/environments': { environments: [] },
    '/api/remote/overview': { connections: [] },
    '/api/remote-access/status': {},
    '/api/settings': { port: 3780, downloadSource: 'mirror' },
    '/api/profile-backups': { backups: [] },
    '/api/logs/export': 'line1\nline2\n',
  })
  t.after(async () => {
    await mock.close()
    rmSync(tmpAppDir, { recursive: true, force: true })
  })

  const env = { DSH_APP_DIR: tmpAppDir }

  // 1. logs --offline：只加载 ops.js，不加载 client.js / settings.js / sync.js
  const offlineLogs = await traceCliLoadedModules(['logs', '--offline'], env)
  assert.equal(offlineLogs.exitCode, EXIT_CODES.OK)
  assert.equal(offlineLogs.relLoaded.includes('src/cli/commands/ops.js'), true)
  assert.equal(offlineLogs.relLoaded.includes('src/cli/client.js'), false, 'logs --offline should not load client.js')
  assert.equal(offlineLogs.relLoaded.includes('src/settings.js'), false, 'logs --offline must not load settings.js')
  assert.equal(offlineLogs.relLoaded.includes('src/sync.js'), false, 'logs --offline must not load sync.js')

  // 2. daemon status：不加载 settings.js / sync.js
  const daemonStatus = await traceCliLoadedModules(['daemon', 'status', '--url', mock.baseUrl], env)
  assert.equal(daemonStatus.exitCode, EXIT_CODES.OK)
  assert.equal(daemonStatus.payload.data.running, true)
  assert.equal(daemonStatus.relLoaded.includes('src/settings.js'), false, 'daemon status must not load settings.js')
  assert.equal(daemonStatus.relLoaded.includes('src/sync.js'), false, 'daemon status must not load sync.js')

  // 3. 在线命令：status / settings / backup / api / logs / instance 均只加载各自命令模块，绝不加载 settings.js / sync.js
  const onlineCases = [
    { argv: ['status', '--url', mock.baseUrl], expectCmd: 'src/cli/commands/status.js' },
    { argv: ['settings', 'get', '--url', mock.baseUrl], expectCmd: 'src/cli/commands/ops.js' },
    { argv: ['backup', 'list', '--profile', 'web', '--url', mock.baseUrl], expectCmd: 'src/cli/commands/ops.js' },
    { argv: ['api', 'GET', '/api/ping', '--url', mock.baseUrl], expectCmd: 'src/cli/commands/ops.js' },
    { argv: ['logs', '--url', mock.baseUrl], expectCmd: 'src/cli/commands/ops.js' },
    { argv: ['instance', 'list', '--url', mock.baseUrl], expectCmd: 'src/cli/commands/instance.js' },
  ]
  for (const { argv, expectCmd } of onlineCases) {
    const traced = await traceCliLoadedModules(argv, env)
    assert.equal(traced.exitCode, EXIT_CODES.OK, `argv=${JSON.stringify(argv)} failed: ${JSON.stringify(traced.payload)}`)
    assert.equal(traced.relLoaded.includes(expectCmd), true, `expected ${expectCmd} to be loaded`)
    assert.equal(traced.relLoaded.includes('src/settings.js'), false, `${JSON.stringify(argv)} must not load settings.js`)
    assert.equal(traced.relLoaded.includes('src/sync.js'), false, `${JSON.stringify(argv)} must not load sync.js`)
    const loadedCommandFiles = traced.relLoaded.filter((p) => p.startsWith('src/cli/commands/'))
    assert.deepEqual(loadedCommandFiles, [expectCmd], `only target command module should load for ${JSON.stringify(argv)}`)
  }
})

test('resolveConfiguredPort() 遵循 PORT > APP_DIR/settings.json > 3780 且校验 1..65535 整数', async (t) => {
  const tmpAppDir = mkdtempSync(join(tmpdir(), 'dshx-cli-port-'))
  t.after(() => rmSync(tmpAppDir, { recursive: true, force: true }))
  const clientUrl = pathToFileURL(join(ROOT, 'src', 'cli', 'client.js')).href

  const evalPort = async (env = {}) => {
    const cleanEnv = Object.fromEntries(
      Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith('DSH_') && k.toUpperCase() !== 'PORT'),
    )
    const proc = await runNodeAsync(
      ['--input-type=module', '-e', `import { resolveConfiguredPort } from ${JSON.stringify(clientUrl)}; process.stdout.write(String(resolveConfiguredPort()))`],
      { ...cleanEnv, DSH_APP_DIR: tmpAppDir, ...env },
      10_000,
    )
    assert.equal(proc.status, 0, proc.stderr)
    return Number(proc.stdout)
  }

  // 无 settings.json 且无 PORT -> 3780
  assert.equal(await evalPort(), 3780)

  // settings.json 合法端口 -> 读取
  writeFileSync(join(tmpAppDir, 'settings.json'), JSON.stringify({ port: 4123 }))
  assert.equal(await evalPort(), 4123)

  // PORT 环境变量优先于 settings.json
  assert.equal(await evalPort({ PORT: '4567' }), 4567)

  // 非法 PORT 环境变量回退到 settings.json
  assert.equal(await evalPort({ PORT: '0' }), 4123)
  assert.equal(await evalPort({ PORT: '70000' }), 4123)
  assert.equal(await evalPort({ PORT: '3780.5' }), 4123)
  assert.equal(await evalPort({ PORT: 'invalid' }), 4123)

  // 非法 settings.json 端口回退 3780
  for (const badPort of [0, -1, 65536, 3780.25, 'nope', null]) {
    writeFileSync(join(tmpAppDir, 'settings.json'), JSON.stringify({ port: badPort }))
    assert.equal(await evalPort(), 3780, `bad settings.json port ${JSON.stringify(badPort)} should fallback to 3780`)
  }

  // 损坏 JSON 回退 3780
  writeFileSync(join(tmpAppDir, 'settings.json'), '{broken json')
  assert.equal(await evalPort(), 3780)
})

test('scanManagerPorts 4 并发分批探测：同批低端口确定性优先、命中后早停且 4x 加速', async () => {
  // 1. 同批多个命中且高端口更快返回时，仍必须返回最低端口，且绝不探测后续批次
  const probed1 = []
  const match1 = await scanManagerPorts(5000, {
    scanCount: 16,
    batchSize: 4,
    probe: async (url) => {
      const port = Number(new URL(url).port)
      probed1.push(port)
      if (port === 5002) {
        await new Promise((r) => setTimeout(r, 55))
        return { baseUrl: url, port, version: '1.0.0' }
      }
      if (port === 5003) {
        await new Promise((r) => setTimeout(r, 5))
        return { baseUrl: url, port, version: '1.0.0' }
      }
      return null
    },
  })
  assert.equal(match1?.port, 5002, 'lowest matching port in the batch must win even when higher port replies faster')
  assert.deepEqual(probed1.sort((a, b) => a - b), [5000, 5001, 5002, 5003], 'must stop after first matching batch without probing later chunks')

  // 2. 跨 4 个批次探测时并发度为 4，且总耗时约 4 批（远快于 16 串行）
  let inFlight = 0
  let maxInFlight = 0
  const batchOrder = []
  const t0 = performance.now()
  const match2 = await scanManagerPorts(6000, {
    scanCount: 16,
    batchSize: 4,
    probe: async (url) => {
      const port = Number(new URL(url).port)
      inFlight += 1
      if (inFlight > maxInFlight) maxInFlight = inFlight
      batchOrder.push(port)
      await new Promise((r) => setTimeout(r, 45))
      inFlight -= 1
      if (port === 6014) return { baseUrl: url, port, version: '2.0.0' }
      return null
    },
  })
  const elapsedMs = performance.now() - t0
  assert.equal(match2?.port, 6014)
  assert.equal(maxInFlight, 4, 'concurrency per batch must be 4')
  assert.equal(batchOrder.length, 16)
  // 第 1 批的 4 个端口都在第 2 批启动前发出
  assert.deepEqual(batchOrder.slice(0, 4).sort((a, b) => a - b), [6000, 6001, 6002, 6003])
  assert.deepEqual(batchOrder.slice(12, 16).sort((a, b) => a - b), [6012, 6013, 6014, 6015])
  // 16 串行需 >= 720ms，4 并发分批仅 ~180ms
  assert.ok(elapsedMs < 550, `4-concurrent batched scan should beat 16x sequential (~720ms), got ${elapsedMs.toFixed(1)}ms`)

  // 3. 超过 65535 端口上限时正确截断
  const probedEdge = []
  const matchEdge = await scanManagerPorts(65534, {
    scanCount: 16,
    batchSize: 4,
    probe: async (url) => {
      probedEdge.push(Number(new URL(url).port))
      return null
    },
  })
  assert.equal(matchEdge, null)
  assert.deepEqual(probedEdge, [65534, 65535])
})

test('discoverManager() 真实本地双端口并发发现：低端口延迟响应仍优先返回低端口', async (t) => {
  const { base, s1, s2 } = await listenOnConsecutivePorts()
  const slowPort = base + 1
  const fastPort = base + 2

  s1.on('request', (req, res) => {
    if (req.url === '/api/ping') {
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ app: 'dsh-x', port: slowPort, version: 'slow' }))
      }, 60)
      return
    }
    res.statusCode = 404
    res.end()
  })
  s2.on('request', (req, res) => {
    if (req.url === '/api/ping') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ app: 'dsh-x', port: fastPort, version: 'fast' }))
      return
    }
    res.statusCode = 404
    res.end()
  })

  const savedPort = process.env.PORT
  const savedMgrUrl = process.env.DSH_X_MANAGER_URL
  process.env.PORT = String(base)
  delete process.env.DSH_X_MANAGER_URL
  t.after(async () => {
    if (savedPort === undefined) delete process.env.PORT
    else process.env.PORT = savedPort
    if (savedMgrUrl === undefined) delete process.env.DSH_X_MANAGER_URL
    else process.env.DSH_X_MANAGER_URL = savedMgrUrl
    await Promise.all([
      new Promise((resolve) => s1.close(resolve)),
      new Promise((resolve) => s2.close(resolve)),
    ])
  })

  // 用独立子进程隔离 DSH_APP_DIR 确保干净走步骤 5 端口扫描，同时异步 spawn 不阻塞本地 mock server。
  const tmpAppDir = mkdtempSync(join(tmpdir(), 'dshx-discover-real-'))
  t.after(() => rmSync(tmpAppDir, { recursive: true, force: true }))
  const clientUrl = pathToFileURL(join(ROOT, 'src', 'cli', 'client.js')).href
  const proc = await runNodeAsync(
    [
      '--input-type=module',
      '-e',
      `import { discoverManager } from ${JSON.stringify(clientUrl)}; const r = await discoverManager({}); process.stdout.write(JSON.stringify(r))`,
    ],
    {
      ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith('DSH_'))),
      DSH_APP_DIR: tmpAppDir,
      PORT: String(base),
    },
    10_000,
  )
  assert.equal(proc.status, 0, proc.stderr)
  const found = JSON.parse(proc.stdout)
  assert.equal(found?.port, slowPort, 'discoverManager must deterministically pick lower port in batch')
  assert.equal(found?.version, 'slow')
  assert.equal(typeof discoverManager, 'function')
})

test('runStatus 默认使用 ?icons=0 且跳过 /api/sessions，仅 --full 时拉取 /api/sessions 且保留图标', async () => {
  const sampleState = {
    dataDir: 'C:\\data',
    dshHome: 'C:\\Users\\demo\\.dsh',
    dshHomes: ['C:\\Users\\demo\\.dsh', 'D:\\work-dsh'],
    dshHomeNames: { 'D:\\work-dsh': 'Work Space' },
    profile: 'web',
    installed: ['0.3.0'],
    channelPlans: {},
    connections: [
      { id: 'ssh-prod', name: 'Prod Linux', kind: 'ssh' },
      { id: 'wsl-u', name: 'Ubuntu Dev', kind: 'wsl', wslDistro: 'Ubuntu' },
    ],
    launchPresets: [
      { id: 'p-local', name: 'Local Box', backend: 'local', dshHome: 'D:\\work-dsh', profile: 'web' },
      { id: 'p-ssh', name: 'SSH Box', backend: 'ssh', connectionId: 'ssh-prod', remoteHome: '~/.dsh', profile: 'web' },
      { id: 'p-wsl', name: 'WSL Box', backend: 'wsl', connectionId: 'wsl-u', wslDistro: 'Ubuntu', remoteHome: '~/alt-dsh', profile: 'web' },
    ],
    instances: [
      { key: '0.3.0@web', version: '0.3.0', profile: 'web', home: 'D:\\work-dsh', backend: 'local', status: 'running', url: 'http://127.0.0.1:4001' },
      { key: 'ssh-1', version: '0.3.0', profile: 'web', home: 'ssh://ssh-prod/~%2F.dsh', backend: 'ssh', connectionId: 'ssh-prod', status: 'running', url: 'http://127.0.0.1:4002' },
    ],
  }

  const makeResponder = () => ({ path }) => {
    if (path === '/api/state') return sampleState
    if (path === '/api/environments') return { environments: [{ id: 'env-1', name: 'Default', plugins: [] }] }
    if (path === '/api/remote/overview?probe=0') return { connections: [] }
    if (path === '/api/remote-access/status') return { config: { enabled: false }, gateway: { running: false } }
    if (path === '/api/sessions') {
      return {
        homes: [
          { home: 'C:\\Users\\demo\\.dsh', label: '默认目录', deviceKind: 'local', isDefault: true, running: false, sessionCount: 12, activeCount: 9, archivedCount: 3 },
        ],
      }
    }
    return {}
  }

  // 默认紧凑模式
  const compactClient = createMockClient(makeResponder())
  const compact = await runStatus(compactClient, { full: false })
  assert.equal(compactClient.calls.some((c) => c.path === '/api/sessions'), false, 'default status must NOT call /api/sessions')
  const envCallCompact = compactClient.calls.find((c) => c.path === '/api/environments')
  assert.equal(envCallCompact?.query?.icons, '0', 'default status must request /api/environments?icons=0')
  assert.equal(compact.raw, undefined)

  // 验证从 state 构建的 compactHomes 覆盖默认本机、自定义命名本机及远端 SSH/WSL 预设
  assert.equal(compact.homes.length, 4)
  const defHome = compact.homes.find((h) => h.home === 'C:\\Users\\demo\\.dsh')
  assert.equal(defHome?.isDefault, true)
  assert.equal(defHome?.label, '默认目录')
  assert.equal(defHome?.running, false)
  assert.equal(defHome?.sessionCount, null)

  const workHome = compact.homes.find((h) => h.home === 'D:\\work-dsh')
  assert.equal(workHome?.label, 'Work Space')
  assert.equal(workHome?.isDefault, false)
  assert.equal(workHome?.running, true)

  const sshHome = compact.homes.find((h) => h.home === 'ssh://ssh-prod/~%2F.dsh')
  assert.equal(sshHome?.deviceKind, 'ssh')
  assert.equal(sshHome?.label, 'Prod Linux')
  assert.equal(sshHome?.running, true)

  const wslHome = compact.homes.find((h) => h.home === 'wsl://Ubuntu/~%2Falt-dsh')
  assert.equal(wslHome?.deviceKind, 'wsl')
  assert.equal(wslHome?.label, 'Ubuntu Dev · alt-dsh')
  assert.equal(wslHome?.running, false)

  // --full 模式
  const fullClient = createMockClient(makeResponder())
  const full = await runStatus(fullClient, { full: true })
  assert.equal(fullClient.calls.some((c) => c.path === '/api/sessions'), true, '--full status should fetch /api/sessions')
  const envCallFull = fullClient.calls.find((c) => c.path === '/api/environments')
  assert.equal(envCallFull?.query?.icons, undefined, '--full status should omit icons=0')
  assert.equal(full.homes[0]?.sessionCount, 12)
  assert.ok(full.raw?.state)
})

test('instance list / plugin list / resolveInstance 默认携带 ?icons=0，--full 时保留图标', async () => {
  const mkClient = () => createMockClient(({ path }) => {
    if (path === '/api/environments') {
      return { environments: [{ id: 'env-a', name: 'Alpha', dshVersion: 'auto', plugins: [{ name: 'p1', official: false }] }] }
    }
    if (path === '/api/plugins') {
      return { profile: 'web', plugins: [{ name: 'p1' }], packs: [] }
    }
    if (path === '/api/state') {
      return { profile: 'web' }
    }
    return {}
  })

  // instance list 默认 ?icons=0
  const c1 = mkClient()
  const { flags: emptyFlags } = parseArgv([])
  const listRes = await runInstance(c1, 'list', [], emptyFlags, { full: false })
  assert.equal(listRes.instances.length, 1)
  assert.equal(c1.calls.find((c) => c.path === '/api/environments')?.query?.icons, '0')

  // instance list --full 不带 icons=0
  const c2 = mkClient()
  await runInstance(c2, 'list', [], emptyFlags, { full: true })
  assert.equal(c2.calls.find((c) => c.path === '/api/environments')?.query?.icons, undefined)

  // instance plugin list 默认 ?icons=0
  const c3 = mkClient()
  const { flags: profileFlags } = parseArgv(['--profile', 'web'])
  await runInstance(c3, 'plugin', ['list'], profileFlags, { full: false })
  assert.deepEqual(c3.calls.find((c) => c.path === '/api/plugins')?.query, { profile: 'web', icons: '0' })

  // instance plugin list --full 不带 icons=0
  const c4 = mkClient()
  await runInstance(c4, 'plugin', ['list'], profileFlags, { full: true })
  assert.deepEqual(c4.calls.find((c) => c.path === '/api/plugins')?.query, { profile: 'web' })

  // resolveInstance 默认 ?icons=0（scoped 与 unscoped 均生效）
  const c5 = mkClient()
  const rScoped = await resolveInstance(c5, 'Alpha', { scoped: true })
  assert.equal(rScoped.instance.id, 'env-a')
  assert.equal(c5.calls[0].query.icons, '0')

  const c6 = mkClient()
  const rRaw = await resolveInstance(c6, 'Alpha', { scoped: false })
  assert.equal(rRaw.instance.id, 'env-a')
  assert.equal(c6.calls[0].query.icons, '0')
})

test('resolveHome 优先命中 /api/state（本机与预设远端均不调用 /api/sessions），未命中时回退 /api/sessions', async () => {
  const sampleState = {
    dshHome: 'C:\\Users\\demo\\.dsh',
    dshHomes: ['C:\\Users\\demo\\.dsh', 'D:\\work-dsh', 'E:\\lab-alpha'],
    dshHomeNames: { 'D:\\work-dsh': 'Work Home' },
    connections: [{ id: 'ssh-1', name: 'Build Server', kind: 'ssh' }],
    launchPresets: [
      { id: 'lp1', name: 'Remote Build', backend: 'ssh', connectionId: 'ssh-1', remoteHome: '~/.dsh' },
    ],
    instances: [],
  }
  const sampleSessions = {
    homes: [
      { home: 'C:\\Users\\demo\\.dsh', displayPath: 'C:\\Users\\demo\\.dsh', label: '默认目录', deviceKind: 'local' },
      { home: 'ssh://ssh-extra/~%2Fcustom', displayPath: '~/custom', label: 'Extra Remote', deviceKind: 'ssh', deviceName: 'Extra' },
    ],
  }

  const mkClient = () => createMockClient(({ path }) => {
    if (path === '/api/state') return sampleState
    if (path === '/api/sessions') return sampleSessions
    return {}
  })

  // 1. 精确路径命中默认本机目录：0 次 /api/sessions
  const c1 = mkClient()
  const h1 = await resolveHome(c1, 'C:\\Users\\demo\\.dsh')
  assert.equal(h1.home, 'C:\\Users\\demo\\.dsh')
  assert.deepEqual(c1.calls.map((c) => c.path), ['/api/state'])

  // 2. 自定义名称（dshHomeNames）命中本机目录：0 次 /api/sessions
  const c2 = mkClient()
  const h2 = await resolveHome(c2, 'Work Home')
  assert.equal(h2.home, 'D:\\work-dsh')
  assert.deepEqual(c2.calls.map((c) => c.path), ['/api/state'])

  // 3. 部分目录名命中本机目录：0 次 /api/sessions
  const c3 = mkClient()
  const h3 = await resolveHome(c3, 'lab-alpha')
  assert.equal(h3.home, 'E:\\lab-alpha')
  assert.deepEqual(c3.calls.map((c) => c.path), ['/api/state'])

  // 4. 远端启动项合成键 / 设备名命中：0 次 /api/sessions
  const c4 = mkClient()
  const h4 = await resolveHome(c4, 'Build Server')
  assert.equal(h4.home, 'ssh://ssh-1/~%2F.dsh')
  assert.deepEqual(c4.calls.map((c) => c.path), ['/api/state'])

  // 5. state 中已存在歧义时直接抛 AMBIGUOUS_TARGET，不扫描 /api/sessions
  const c5 = mkClient()
  await assert.rejects(
    () => resolveHome(c5, 'dsh'),
    (err) => err?.code === 'AMBIGUOUS_TARGET',
  )
  assert.deepEqual(c5.calls.map((c) => c.path), ['/api/state'])

  // 6. state 未命中（仅在 remoteDshHomes / /api/sessions 存在的远端目录）时回退 /api/sessions
  const c6 = mkClient()
  const h6 = await resolveHome(c6, 'Extra Remote')
  assert.equal(h6.home, 'ssh://ssh-extra/~%2Fcustom')
  assert.deepEqual(c6.calls.map((c) => c.path), ['/api/state', '/api/sessions'])

  // 7. allowRaw=true 在两处都未命中时返回原样 raw home
  const c7 = mkClient()
  const h7 = await resolveHome(c7, 'Z:\\custom-unregistered', { allowRaw: true })
  assert.deepEqual(h7, { home: 'Z:\\custom-unregistered', label: 'Z:\\custom-unregistered', raw: true })
  assert.deepEqual(c7.calls.map((c) => c.path), ['/api/state', '/api/sessions'])

  // 8. buildHomesFromState 健壮性：空输入不报错
  assert.deepEqual(buildHomesFromState(null), [])
  assert.deepEqual(buildHomesFromState({}), [])
})
