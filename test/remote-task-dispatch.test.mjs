/**
 * 跨节点任务派活测试：
 * 1. `services/task-rpc.js` 白名单校验、loopback SSRF 护栏、Cookie 缓存与 401 自动刷新；
 * 2. `routes/remote-proxy.js` 允许 `/api/task/rpc`、`/api/start` 与 `x-dsh-launch-id` 转发；
 * 3. `dshx task --device <federation-device>` 端到端经由 `x-dsh-connection` 驱动远端 DSH 实例。
 */
import assert from 'node:assert/strict'
import http from 'node:http'
import test from 'node:test'
import { executeCli } from '../src/cli/runner.js'
import { buildForwardHeaders, isConnectionProxyRoute } from '../src/routes/remote-proxy.js'
import { createTaskRpcHandler } from '../src/services/task-rpc.js'

function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      resolve({
        server,
        port: addr.port,
        origin: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((done) => server.close(done)),
      })
    })
  })
}

function readJson(req) {
  return new Promise((resolve) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      try { resolve(raw ? JSON.parse(raw) : {}) } catch { resolve({}) }
    })
  })
}

test('remote-proxy 允许 /api/task/rpc 与 /api/start 转发并透传 x-dsh-launch-id', () => {
  assert.equal(isConnectionProxyRoute('/api/task/rpc'), true)
  assert.equal(isConnectionProxyRoute('/api/start'), true)
  const headers = buildForwardHeaders({
    'x-dsh-connection': 'fdev_aabbccddeeff',
    'x-dsh-launch-id': 'launch-remote-1',
    cookie: 'secret=1',
    'content-type': 'application/json',
  }, { connectionId: 'fdev_aabbccddeeff' })
  assert.equal(headers['x-dsh-launch-id'], 'launch-remote-1')
  assert.equal(headers['x-dsh-connection'], undefined)
  assert.equal(headers.cookie, undefined)
})

test('services/task-rpc: 白名单拦截、SSRF 护栏、Cookie 复用与 401 刷新重试', async () => {
  let tokenVersion = 1
  let authExchanges = 0
  let rpcAttempts = 0

  const fakeDsh = await startServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    if (req.method === 'GET' && url.pathname === '/') {
      authExchanges += 1
      const token = url.searchParams.get('token')
      res.writeHead(302, {
        location: '/',
        'set-cookie': `dsh-auth-1=session-${token}; Path=/; HttpOnly`,
      })
      res.end()
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/session/list') {
      rpcAttempts += 1
      const cookie = String(req.headers.cookie || '')
      if (rpcAttempts === 2 && !cookie.includes('tok-2')) {
        tokenVersion = 2
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'expired' }))
        return
      }
      const body = await readJson(req)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        type: 'server-response',
        rpcId: body.rpcId,
        result: { ok: true, value: { items: [{ sessionId: 'sess-1', running: false }] } },
      }))
      return
    }
    res.writeHead(404)
    res.end()
  })

  try {
    const handler = createTaskRpcHandler({
      getLaunchPresets: () => [
        { id: 'loc-1', name: 'Local Coder', backend: 'local', profile: 'web', dshHome: '/work' },
        { id: 'ssrf-1', name: 'Evil', backend: 'local', profile: 'evil', dshHome: '/evil' },
        { id: 'ssh-1', name: 'Nested SSH', backend: 'ssh', profile: 'web' },
      ],
      getRunningInstances: () => [
        {
          backend: 'local',
          profile: 'web',
          home: '/work',
          status: 'running',
          url: `${fakeDsh.origin}/?token=tok-${tokenVersion}`,
        },
        {
          backend: 'local',
          profile: 'evil',
          home: '/evil',
          status: 'running',
          url: 'http://192.168.1.99:9999/?token=evil',
        },
      ],
    })

    // 1. 非法方法被白名单拒绝
    const badMethod = await handler.invoke({ launchId: 'loc-1', namespace: 'shell', method: 'exec', args: {} })
    assert.equal(badMethod.status, 400)
    assert.equal(badMethod.body.code, 'INVALID_ARGUMENT')

    // 2. SSRF 非 loopback URL 被拒绝
    const ssrf = await handler.invoke({ launchId: 'ssrf-1', namespace: 'session', method: 'list', args: {} })
    assert.equal(ssrf.status, 403)
    assert.match(ssrf.body.error, /Non-loopback/)

    // 3. 非本机启动项被拒绝
    const nonLocal = await handler.invoke({ launchId: 'ssh-1', namespace: 'session', method: 'list', args: {} })
    assert.equal(nonLocal.status, 400)
    assert.equal(nonLocal.body.code, 'REMOTE_BACKEND_UNSUPPORTED')

    // 4. 首次调用换取 Cookie 并成功
    const ok1 = await handler.invoke({ launchId: 'loc-1', namespace: 'session', method: 'list', args: {} })
    assert.equal(ok1.status, 200)
    assert.equal(ok1.body.ok, true)
    assert.equal(ok1.body.value.items[0].sessionId, 'sess-1')
    assert.equal(authExchanges, 1)

    // 5. 第二次遇到 401 自动刷新实例 token 与 Cookie 重试成功
    const ok2 = await handler.invoke({ launchId: 'loc-1', namespace: 'session', method: 'list', args: {} })
    assert.equal(ok2.status, 200)
    assert.equal(ok2.body.ok, true)
    assert.equal(authExchanges, 2)
  } finally {
    await fakeDsh.close()
  }
})

test('dshx task --device 支持按多端互通设备名跨机派活且不泄露远端 token', async () => {
  const SECRET_REMOTE_TOKEN = 'secret-remote-dsh-token-9999'
  const receivedConnectionHeaders = []

  // 1. 远端机上的模拟 DSH 0.3.x 实例
  const remoteDsh = await startServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(302, {
        location: '/',
        'set-cookie': 'dsh-auth-remote=cookie-secret-xyz; Path=/; HttpOnly',
      })
      res.end()
      return
    }
    const body = await readJson(req)
    const reply = (value) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ type: 'server-response', rpcId: body.rpcId, result: { ok: true, value } }))
    }
    if (url.pathname === '/api/session/create') return reply({ sessionId: 'remote-sess-42', agentPreset: 'standard' })
    if (url.pathname === '/api/session/state') return reply({ running: false, active: false, cursor: 3, pendingInput: [] })
    if (url.pathname === '/api/session/prompt') return reply({ accepted: true })
    if (url.pathname === '/api/session/wait') {
      return reply({
        reason: 'completed',
        state: { running: false, active: false, cursor: 5, pendingInput: [] },
        output: {
          truncated: false,
          records: [
            {
              type: 'event',
              event: {
                seq: 4,
                type: 'assistant/message',
                data: { message: { content: 'Done on remote MacBook!' } },
              },
            },
          ],
        },
      })
    }
    res.writeHead(404)
    res.end()
  })

  const remoteTaskRpc = createTaskRpcHandler({
    getLaunchPresets: () => [
      { id: 'remote-coder', name: 'Coder', backend: 'local', profile: 'web', dshHome: '/Users/dev/.dsh' },
    ],
    getRunningInstances: () => [
      {
        backend: 'local',
        profile: 'web',
        home: '/Users/dev/.dsh',
        version: '0.3.1',
        status: 'running',
        url: `${remoteDsh.origin}/?token=${SECRET_REMOTE_TOKEN}`,
      },
    ],
  })

  // 2. 模拟本机管理器（含 /api/federation/state 与 x-dsh-connection 代理到远端）
  const manager = await startServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const connHeader = String(req.headers['x-dsh-connection'] || '').trim()

    if (req.method === 'GET' && url.pathname === '/api/ping') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ app: 'dsh-x', port: manager.port, version: '0.3.1' }))
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/connections') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ connections: [] }))
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/federation/state') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        devices: [
          { id: 'fdev_aabbccddeeff', name: 'MacBook-Pro', hostname: 'mbp.local', online: true },
        ],
      }))
      return
    }

    if (connHeader === 'fdev_aabbccddeeff') {
      receivedConnectionHeaders.push(`${req.method} ${url.pathname}`)
      if (req.method === 'GET' && url.pathname === '/api/state') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          profile: 'web',
          dshHome: '/Users/dev/.dsh',
          launchPresets: [
            { id: 'remote-coder', name: 'Coder', backend: 'local', profile: 'web', dshHome: '/Users/dev/.dsh' },
          ],
          instances: [
            {
              backend: 'local',
              profile: 'web',
              home: '/Users/dev/.dsh',
              version: '0.3.1',
              status: 'running',
              url: `${remoteDsh.origin}/`,
            },
          ],
        }))
        return
      }
      if (req.method === 'POST' && url.pathname === '/api/task/rpc') {
        const body = await readJson(req)
        const result = await remoteTaskRpc.invoke(body)
        res.writeHead(result.status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(result.body))
        return
      }
    }

    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'not found' }))
  })

  try {
    // 异步模式：验证 nextCommand 自动携带 --device
    const asyncRes = await executeCli([
      'task', 'send',
      '--url', manager.origin,
      '--device', 'MacBook-Pro',
      '--launch', 'Coder',
      '--prompt', 'check repo',
    ])
    assert.equal(asyncRes.exitCode, 0, asyncRes.stdout)
    assert.equal(asyncRes.payload.ok, true)
    assert.equal(asyncRes.payload.data.sessionId, 'remote-sess-42')
    assert.match(asyncRes.payload.data.nextCommand, /--device fdev_aabbccddeeff/)
    assert.equal(asyncRes.stdout.includes(SECRET_REMOTE_TOKEN), false)
    assert.equal(asyncRes.stdout.includes('cookie-secret-xyz'), false)

    // 同步等待模式：验证拿到远端 DSH 回复
    const waitRes = await executeCli([
      'task', 'send',
      '--url', manager.origin,
      '--device', 'fdev_aabbccddeeff',
      '--launch', 'remote-coder',
      '--prompt', 'run build',
      '--wait',
    ])
    assert.equal(waitRes.exitCode, 0, waitRes.stdout)
    assert.equal(waitRes.payload.ok, true)
    assert.equal(waitRes.payload.data.status, 'completed')
    assert.equal(waitRes.payload.data.assistantText, 'Done on remote MacBook!')
    assert.ok(receivedConnectionHeaders.includes('GET /api/state'))
    assert.ok(receivedConnectionHeaders.includes('POST /api/task/rpc'))
  } finally {
    await manager.close()
    await remoteDsh.close()
  }
})
