/**
 * 独立 dsh 子进程的只读任务检查。
 *
 * 用假 fetch 钉住 token 换 cookie、三个一元 RPC 的参数包装、只对 live Session 查队列、
 * 任务流失败/超时/畸形响应一律 unknown；另起一个最小的本机 WebSocket 服务验证
 * 默认 `/api/remote.mux` 客户端（job/list 只有流接口，没有一元 HTTP）。
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import http from 'node:http'
import test from 'node:test'
import {
  createDshTaskInspector,
  readJobsThroughMux,
} from '../src/services/dsh-task-inspection.js'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

function rpcResponse(body, value) {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      type: 'server-response',
      rpcId: body.rpcId,
      result: { ok: true, value },
    }),
  }
}

function cookieResponse(cookie = 'dsh-auth-abc=v1; Path=/; HttpOnly') {
  return {
    status: 303,
    headers: { getSetCookie: () => [cookie] },
  }
}

test('只对 live Session 查状态，合并且去重 agent/job/schedule 风险', async () => {
  const calls = []
  let jobInput = null
  const fetchImpl = async (url, options = {}) => {
    const href = String(url)
    calls.push({ href, options })
    if (href.includes('/?token=')) {
      assert.equal(href, 'http://127.0.0.1:4321/?token=secret-token')
      assert.equal(options.redirect, 'manual')
      return cookieResponse()
    }
    assert.equal(options.method, 'POST')
    assert.equal(options.headers.cookie, 'dsh-auth-abc=v1')
    assert.equal(options.headers['content-type'], 'application/json')
    const body = JSON.parse(options.body)
    assert.equal(body.type, 'client-request')
    assert.equal(body.method, `${href.split('/api/')[1]}`)
    assert.equal(body.payload && typeof body.payload, 'object')
    if (body.method === 'session/list') {
      assert.deepEqual(body.payload.args, { _request: {} })
      return rpcResponse(body, {
        items: [
          { sessionId: 's-running', agentAvailable: true, running: true },
          { sessionId: 's-idle', agentAvailable: true, running: false },
          { sessionId: 's-queued', agentAvailable: true, running: false },
          { sessionId: 's-cold', agentAvailable: false, running: false },
        ],
      })
    }
    if (body.method === 'session/state') {
      const id = body.payload.args.request.sessionId
      if (id === 's-idle') {
        return rpcResponse(body, { cursor: 1, active: true, running: false, queue: [], pendingInput: [] })
      }
      assert.equal(id, 's-queued')
      return rpcResponse(body, {
        cursor: 2,
        active: true,
        running: false,
        queue: [{ id: 'm1', placement: 'queued', content: [] }],
        pendingInput: ['approval'],
      })
    }
    if (body.method === 'schedule/list') {
      assert.deepEqual(body.payload.args, { request: { active: true, limit: 1 } })
      return rpcResponse(body, { items: [{ id: 'schedule-1', status: 'active' }], shown: 1, total: 2, limit: 1, offset: 0 })
    }
    throw new Error(`unexpected RPC ${body.method}`)
  }
  const inspector = createDshTaskInspector({
    fetchImpl,
    timeoutMs: 1000,
    jobReader: async (input) => {
      jobInput = input
      return [
        { id: 'job-a', status: 'running' },
        { id: 'job-a', status: 'running' },
        { id: 'job-b', status: 'stopping' },
        { id: 'job-c', status: 'completed' },
      ]
    },
  })
  const result = await inspector.inspect({ url: 'http://127.0.0.1:4321/?token=secret-token' })
  assert.deepEqual(result, {
    activeTasks: true,
    scheduledTasks: true,
    unknown: false,
    activeAgents: 2,
    activeJobs: 2,
    armedSchedules: 2,
  })
  const rpcMethods = calls.slice(1).map((call) => JSON.parse(call.options.body).method)
  assert.deepEqual(rpcMethods, ['session/list', 'session/state', 'session/state', 'schedule/list'])

  assert.ok(jobInput)
  assert.equal(jobInput.origin, 'http://127.0.0.1:4321')
  assert.equal(jobInput.cookie, 'dsh-auth-abc=v1')
  assert.deepEqual(jobInput.sessionIds.slice(1), ['s-running', 's-idle', 's-queued'])
  assert.ok(!jobInput.sessionIds.includes('s-cold'), '冷 Session 不查队列也不查任务')
  assert.equal(jobInput.sessionIds.length, 4, '另有一个无主任务探针会话')
  assert.ok(jobInput.sessionIds[0])
  assert.ok(jobInput.signal instanceof AbortSignal)
})

test('只有 idle Agent 且任务已结束时返回确定的空闲', async () => {
  let jobCalls = 0
  const fetchImpl = async (url, options = {}) => {
    if (String(url).includes('/?token=')) return cookieResponse()
    const body = JSON.parse(options.body)
    if (body.method === 'session/list') {
      return rpcResponse(body, { items: [{ sessionId: 's-idle', agentAvailable: true, running: false }] })
    }
    if (body.method === 'session/state') {
      return rpcResponse(body, { cursor: 3, active: true, running: false, queue: [], pendingInput: [] })
    }
    if (body.method === 'schedule/list') return rpcResponse(body, { items: [], shown: 0, total: 0, limit: 1, offset: 0 })
    throw new Error(`unexpected RPC ${body.method}`)
  }
  const inspector = createDshTaskInspector({
    fetchImpl,
    timeoutMs: 1000,
    jobReader: async () => {
      jobCalls += 1
      return [{ id: 'job-done', status: 'completed' }, { id: 'job-killed', status: 'killed' }]
    },
  })
  const result = await inspector.inspect({ url: 'http://127.0.0.1:4321/?token=t' })
  assert.deepEqual(result, {
    activeTasks: false,
    scheduledTasks: false,
    unknown: false,
    activeAgents: 0,
    activeJobs: 0,
    armedSchedules: 0,
  })
  assert.equal(jobCalls, 1)
})

test('等待审批的 pendingInput 也算活动任务', async () => {
  const fetchImpl = async (url, options = {}) => {
    if (String(url).includes('/?token=')) return cookieResponse()
    const body = JSON.parse(options.body)
    if (body.method === 'session/list') return rpcResponse(body, { items: [{ sessionId: 's1', agentAvailable: true, running: false }] })
    if (body.method === 'session/state') return rpcResponse(body, { cursor: 1, active: true, running: false, queue: [], pendingInput: ['question'] })
    if (body.method === 'schedule/list') return rpcResponse(body, { items: [], total: 0 })
    throw new Error(`unexpected RPC ${body.method}`)
  }
  const inspector = createDshTaskInspector({ fetchImpl, timeoutMs: 1000, jobReader: async () => [] })
  const result = await inspector.inspect({ url: 'http://127.0.0.1:4321/?token=t' })
  assert.equal(result.unknown, false)
  assert.equal(result.activeTasks, true)
  assert.equal(result.activeAgents, 1)
  assert.equal(result.activeJobs, 0)
  assert.equal(result.scheduledTasks, false)
})

test('非法实例地址不发任何请求，直接 unknown', async () => {
  let calls = 0
  const inspector = createDshTaskInspector({
    fetchImpl: async () => { calls += 1; throw new Error('should not fetch') },
    timeoutMs: 200,
    jobReader: async () => [],
  })
  for (const proc of [
    null,
    {},
    { url: 'http://127.0.0.1:4321/' },
    { url: 'http://example.com/?token=x' },
    { url: 'http://user:pass@127.0.0.1:4321/?token=x' },
    { url: 'ftp://127.0.0.1:4321/?token=x' },
  ]) {
    const result = await inspector.inspect(proc)
    assert.equal(result.unknown, true)
    assert.equal(result.reason, 'invalid-instance')
    assert.equal(result.activeTasks, false)
    assert.equal(result.scheduledTasks, false)
  }
  assert.equal(calls, 0)
})

test('总超时即使 fetch 永不返回也降级 unknown=true（按活动风险处理）', async () => {
  const inspector = createDshTaskInspector({
    fetchImpl: () => new Promise(() => {}),
    timeoutMs: 30,
    jobReader: async () => [],
  })
  const started = Date.now()
  const result = await inspector.inspect({ url: 'http://127.0.0.1:4321/?token=t' })
  assert.equal(result.unknown, true)
  assert.equal(result.reason, 'timeout')
  assert.equal(result.activeTasks, false)
  assert.equal(result.scheduledTasks, false)
  assert.ok(Date.now() - started < 1000)
})

test('换 cookie、RPC、任务流任一失败都返回 unknown 而不是假空闲', async () => {
  const instance = { url: 'http://127.0.0.1:4321/?token=t' }

  const missingCookie = createDshTaskInspector({
    fetchImpl: async () => ({ status: 401, headers: { getSetCookie: () => [] } }),
    timeoutMs: 1000,
    jobReader: async () => [],
  })
  assert.equal((await missingCookie.inspect(instance)).unknown, true)
  assert.equal((await missingCookie.inspect(instance)).reason, 'auth')

  const rpcHttp500 = createDshTaskInspector({
    fetchImpl: async (url) => {
      if (String(url).includes('/?token=')) return cookieResponse()
      return { ok: false, status: 500 }
    },
    timeoutMs: 1000,
    jobReader: async () => [],
  })
  const httpFailure = await rpcHttp500.inspect(instance)
  assert.equal(httpFailure.unknown, true)
  assert.equal(httpFailure.activeTasks, false)
  assert.match(httpFailure.detail, /HTTP 500/)

  const malformed = createDshTaskInspector({
    fetchImpl: async (url, options = {}) => {
      if (String(url).includes('/?token=')) return cookieResponse()
      const body = JSON.parse(options.body)
      return rpcResponse(body, { items: [{ sessionId: 's1', agentAvailable: true }] })
    },
    timeoutMs: 1000,
    jobReader: async () => [],
  })
  const malformedResult = await malformed.inspect(instance)
  assert.equal(malformedResult.unknown, true)
  assert.equal(malformedResult.reason, 'unsupported')

  let jobFailed = false
  const jobFailure = createDshTaskInspector({
    fetchImpl: async (url, options = {}) => {
      if (String(url).includes('/?token=')) return cookieResponse()
      const body = JSON.parse(options.body)
      if (body.method === 'session/list') return rpcResponse(body, { items: [] })
      if (body.method === 'schedule/list') return rpcResponse(body, { items: [], total: 0 })
      throw new Error(`unexpected RPC ${body.method}`)
    },
    timeoutMs: 1000,
    jobReader: async () => { jobFailed = true; throw new Error('job/list unavailable') },
  })
  const jobResult = await jobFailure.inspect(instance)
  assert.equal(jobFailed, true)
  assert.equal(jobResult.unknown, true)
  assert.equal(jobResult.reason, 'unavailable')
  assert.equal(jobResult.activeTasks, false)
})

test('一元 RPC 首次 401 时重新换一次 cookie', async () => {
  let exchanges = 0
  let listings = 0
  const cookiesSeen = []
  const fetchImpl = async (url, options = {}) => {
    if (String(url).includes('/?token=')) {
      exchanges += 1
      return cookieResponse(`dsh-auth-next=v${exchanges}; Path=/; HttpOnly`)
    }
    const body = JSON.parse(options.body)
    cookiesSeen.push(options.headers.cookie)
    if (body.method === 'session/list') {
      listings += 1
      if (listings === 1) return { ok: false, status: 401 }
      return rpcResponse(body, { items: [] })
    }
    if (body.method === 'schedule/list') return rpcResponse(body, { items: [], total: 0 })
    throw new Error(`unexpected RPC ${body.method}`)
  }
  const inspector = createDshTaskInspector({ fetchImpl, timeoutMs: 1000, jobReader: async () => [] })
  const result = await inspector.inspect({ url: 'http://127.0.0.1:4321/?token=t' })
  assert.equal(result.unknown, false)
  assert.equal(exchanges, 2)
  assert.deepEqual(cookiesSeen, ['dsh-auth-next=v1', 'dsh-auth-next=v2', 'dsh-auth-next=v2'])
})

function serverFrame(opcode, payload = Buffer.alloc(0)) {
  const length = payload.length
  let header
  if (length < 126) {
    header = Buffer.alloc(2)
    header[1] = length
  } else {
    header = Buffer.alloc(4)
    header[1] = 126
    header.writeUInt16BE(length, 2)
  }
  header[0] = 0x80 | (opcode & 0x0f)
  return Buffer.concat([header, payload])
}

function consumeClientFrames(buffer) {
  const frames = []
  let offset = 0
  while (buffer.length >= offset + 2) {
    const opcode = buffer[offset] & 0x0f
    const masked = (buffer[offset + 1] & 0x80) !== 0
    let length = buffer[offset + 1] & 0x7f
    let cursor = offset + 2
    if (length === 126) {
      if (buffer.length < cursor + 2) break
      length = buffer.readUInt16BE(cursor)
      cursor += 2
    } else if (length === 127) {
      throw new Error('test frame too large')
    }
    const maskOffset = cursor
    if (masked) cursor += 4
    if (buffer.length < cursor + length) break
    const payload = Buffer.from(buffer.subarray(cursor, cursor + length))
    if (masked) for (let index = 0; index < payload.length; index += 1) payload[index] ^= buffer[maskOffset + (index % 4)]
    frames.push({ opcode, payload })
    offset = cursor + length
  }
  return { frames, rest: buffer.subarray(offset) }
}

test('默认 job 流客户端：Cookie 升级、多路 job/list、ping 与 rows 解析', { timeout: 5000 }, async () => {
  let cookieSeen = ''
  const opens = []
  let serverSocket
  const server = http.createServer()
  server.on('upgrade', (req, socket) => {
    serverSocket = socket
    cookieSeen = String(req.headers.cookie || '')
    assert.equal(req.url, '/api/remote.mux')
    assert.equal(req.headers.upgrade.toLowerCase(), 'websocket')
    const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}${WS_GUID}`).digest('base64')
    socket.write([
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '',
      '',
    ].join('\r\n'))
    let buffer = Buffer.alloc(0)
    let sent = false
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk])
      let parsed
      try {
        parsed = consumeClientFrames(buffer)
      } catch {
        return
      }
      buffer = parsed.rest
      for (const frame of parsed.frames) {
        if (frame.opcode !== 0x1) continue
        opens.push(JSON.parse(frame.payload.toString('utf8')))
        if (opens.length !== 2 || sent) continue
        sent = true
        socket.write(serverFrame(0x9))
        const rowsBySession = {
          'session-a': [
            { id: 'job-owned', status: 'running' },
            { id: 'job-shared', status: 'completed' },
          ],
          'session-b': [
            { id: 'job-owned', status: 'running' },
            { id: 'job-shared', status: 'completed' },
            { id: 'job-stopping', status: 'stopping' },
          ],
        }
        for (const open of opens) {
          const sessionId = open.payload.args.request.sessionId
          const text = Buffer.from(JSON.stringify({
            type: 'item',
            streamId: open.streamId,
            value: { type: 'rows', jobs: rowsBySession[sessionId] },
          }))
          // 拆成两段 TCP 写入，覆盖帧缓冲。
          const frame = serverFrame(0x1, text)
          socket.write(frame.subarray(0, 5))
          socket.write(frame.subarray(5))
        }
      }
    })
    socket.on('error', () => {})
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const { port } = server.address()
    const views = await readJobsThroughMux({
      origin: `http://127.0.0.1:${port}`,
      cookie: 'dsh-auth-abc=v1',
      sessionIds: ['session-a', 'session-b'],
    })
    assert.equal(cookieSeen, 'dsh-auth-abc=v1')
    assert.equal(opens.length, 2)
    for (const open of opens) {
      assert.equal(open.type, 'open')
      assert.equal(open.endpoint, 'job/list')
    }
    assert.deepEqual(opens.map((open) => open.payload.args.request.sessionId).sort(), ['session-a', 'session-b'])
    assert.deepEqual(views.map((job) => job.id), ['job-owned', 'job-shared', 'job-owned', 'job-shared', 'job-stopping'])
  } finally {
    serverSocket?.destroy()
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
  }
})
