/**
 * 运行中 dsh 子进程的只读任务检查（退出确认 / 更新前保护）。
 *
 * 官方桌面端在同一个 Host 进程里读 ctx.agents / ctx.jobs，并用
 * workspace/session-activity 判断有没有已武装的定时提醒；DSH-X 的 dsh 是独立子进程，
 * 所以这里走实例自己的 loopback Remote API（用就绪地址里的一次性 token 换 cookie）：
 *
 * - `session/list`（一元）：返回所有可见 Session 的 `running`、`agentAvailable`。
 *   不激活冷 Session，也不会恢复 Agent。
 * - `session/state`（一元）：只对 `agentAvailable` 的 Session 查队列。`queue` 来自
 *   Agent 的 inbox.nextTurn + inbox.nextStep，`pendingInput` 是等待用户回答的审批/问题。
 * - `schedule/list`（一元，`{active:true, limit:1}`）：`total` 是 Host 上全部 active
 *   定时任务数；paused/ended 不算已武装。它比官方只统计「已加载 Session」的范围更宽，
 *   会把暂时没加载目标 Session 的 active 提醒也算风险，方向偏保守、不会漏。
 * - `job/list`（流）：没有等价的一元 HTTP 接口，只能走 `/api/remote.mux` WebSocket。
 *   每个 live Session 各开一条流（同时带回该 Session 自己的任务），再用一个不存在的
 *   Session 标识取无主任务；按 job id 去重后只把 `running` / `stopping` 算活动任务。
 *   Node 内置 WebSocket 不能带 Cookie，这里直接用 node:http(s) 做最小的 RFC 6455 客户端。
 *
 * 这些接口是 dsh 0.3.0-rc.3 的公开 Remote 面，不需要向 dsh 注入代码；旧版本缺少接口、
 * 超时、认证失败或响应不合法时一律返回 `unknown: true`，调用方必须按「仍有活动任务」
 * 处理（和官方壳把 quit-inspection 失败当成有任务一致），不能当成已确认空闲。
 *
 * 只读：不调用 create/edit/prompt/kill/cancel，不修改任何文件或实例状态。
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import http from 'node:http'
import https from 'node:https'

export const DEFAULT_INSPECTION_TIMEOUT_MS = 4000

/** 查无主任务时使用的 Session 标识；dsh 的 job/list 对任意非空标识都返回无主任务集合。 */
const UNOWNED_JOB_PROBE_SESSION = 'dsh-x-task-inspection-unowned'
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])
const JOB_STATUSES = new Set(['running', 'stopping', 'completed', 'killed', 'failed'])
const ACTIVE_JOB_STATUSES = new Set(['running', 'stopping'])
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const MAX_WS_PAYLOAD_BYTES = 4 * 1024 * 1024

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function inspectionError(code, message, cause) {
  const error = new Error(message, cause === undefined ? undefined : { cause })
  error.inspectionCode = code
  return error
}

/** 只接受带一次性 token 的 loopback http(s) 地址，避免把会话 cookie 发到别的主机。 */
function parseInstanceTarget(proc) {
  const raw = isRecord(proc) ? proc.url : undefined
  if (typeof raw !== 'string' || !raw) return null
  let url
  try {
    url = new URL(raw)
  } catch {
    return null
  }
  if (url.username || url.password) return null
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  if (!LOOPBACK_HOSTS.has(url.hostname)) return null
  const token = url.searchParams.get('token')
  if (!token) return null
  return { origin: url.origin, token }
}

function readSetCookie(response) {
  const headers = response?.headers
  if (!headers) return ''
  const list = typeof headers.getSetCookie === 'function'
    ? headers.getSetCookie()
    : (headers.get?.('set-cookie') ? [headers.get('set-cookie')] : [])
  return (Array.isArray(list) ? list : [])
    .map((item) => String(item).split(';', 1)[0].trim())
    .filter((item) => item && !/[\r\n]/.test(item))
    .join('; ')
}

async function exchangeCookie(origin, token, fetchImpl, signal) {
  const response = await fetchImpl(`${origin}/?token=${encodeURIComponent(token)}`, {
    redirect: 'manual',
    signal,
  })
  const cookie = readSetCookie(response)
  if (!cookie) throw inspectionError('auth', 'dsh 没有返回会话凭据')
  return cookie
}

async function rpc(fetchImpl, origin, cookie, namespace, method, args, signal) {
  const rpcId = randomUUID()
  const methodName = `${namespace}/${method}`
  const response = await fetchImpl(`${origin}/api/${methodName}`, {
    method: 'POST',
    redirect: 'error',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({
      type: 'client-request',
      rpcId,
      method: methodName,
      payload: { args },
    }),
    signal,
  })
  if (!response.ok) {
    const error = inspectionError('unavailable', `dsh RPC ${methodName} HTTP ${response.status}`)
    error.status = response.status
    throw error
  }
  let envelope
  try {
    envelope = await response.json()
  } catch (error) {
    throw inspectionError('malformed-response', `dsh RPC ${methodName} 返回了非 JSON 响应`, error)
  }
  if (!isRecord(envelope) || envelope.type !== 'server-response' || envelope.rpcId !== rpcId || !isRecord(envelope.result)) {
    throw inspectionError('malformed-response', `dsh RPC ${methodName} 返回不合法`)
  }
  if (envelope.result.ok !== true) {
    const remote = isRecord(envelope.result.error) ? envelope.result.error : {}
    const code = typeof remote.code === 'string' ? remote.code : ''
    const message = typeof remote.message === 'string' ? remote.message : 'Remote 调用失败'
    throw inspectionError(code === 'gateway/arguments-invalid' ? 'unsupported' : 'unavailable', `dsh RPC ${methodName}：${message}`)
  }
  return envelope.result.value
}

function parseSessionRows(value) {
  if (!isRecord(value) || !Array.isArray(value.items)) {
    throw inspectionError('unsupported', 'dsh session/list 响应缺少 items')
  }
  return value.items.map((item) => {
    if (!isRecord(item) || typeof item.sessionId !== 'string' || !item.sessionId
      || typeof item.agentAvailable !== 'boolean' || typeof item.running !== 'boolean') {
      throw inspectionError('unsupported', 'dsh session/list 响应不是预期的 SessionSummary')
    }
    return {
      sessionId: item.sessionId,
      agentAvailable: item.agentAvailable,
      running: item.running,
    }
  })
}

function stateHasActiveWork(value) {
  if (!isRecord(value) || typeof value.active !== 'boolean' || typeof value.running !== 'boolean'
    || !(value.queue === null || Array.isArray(value.queue))
    || !(value.pendingInput === undefined || Array.isArray(value.pendingInput))) {
    throw inspectionError('unsupported', 'dsh session/state 响应不是预期的被动状态')
  }
  return value.running
    || (Array.isArray(value.queue) && value.queue.length > 0)
    || (Array.isArray(value.pendingInput) && value.pendingInput.length > 0)
}

function parseArmedScheduleCount(value) {
  if (!isRecord(value) || !Array.isArray(value.items) || !Number.isSafeInteger(value.total) || value.total < 0) {
    throw inspectionError('unsupported', 'dsh schedule/list 响应缺少 items/total')
  }
  return value.total
}

function activeJobCount(views) {
  if (!Array.isArray(views)) throw inspectionError('unsupported', 'job/list 没有返回任务数组')
  const active = new Set()
  for (const job of views) {
    if (!isRecord(job) || typeof job.id !== 'string' || !job.id || typeof job.status !== 'string' || !JOB_STATUSES.has(job.status)) {
      throw inspectionError('unsupported', 'job/list 响应不是预期的 JobView')
    }
    if (ACTIVE_JOB_STATUSES.has(job.status)) active.add(job.id)
  }
  return active.size
}

/** 客户端帧必须掩码；服务端未协商压缩扩展，所以不会收到压缩帧。 */
function encodeClientFrame(opcode, payload = Buffer.alloc(0)) {
  const length = payload.length
  let header
  if (length < 126) {
    header = Buffer.alloc(2)
    header[1] = 0x80 | length
  } else if (length <= 0xffff) {
    header = Buffer.alloc(4)
    header[1] = 0x80 | 126
    header.writeUInt16BE(length, 2)
  } else {
    header = Buffer.alloc(10)
    header[1] = 0x80 | 127
    header.writeBigUInt64BE(BigInt(length), 2)
  }
  header[0] = 0x80 | (opcode & 0x0f)
  const mask = randomBytes(4)
  const masked = Buffer.allocUnsafe(length)
  for (let index = 0; index < length; index += 1) masked[index] = payload[index] ^ mask[index % 4]
  return Buffer.concat([header, mask, masked])
}

function abortError(signal) {
  const reason = signal?.reason
  if (reason instanceof Error) return reason
  const error = new Error('dsh 任务检查已取消')
  error.name = 'AbortError'
  return error
}

/**
 * 用一条已认证的 WebSocket 多路复用连接读取所有目标的初始 `job/list` 快照。
 * 只读首帧 rows；拿到后立即断开，不保持订阅，也不发 kill。
 *
 * @param {object} input
 * @param {string} input.origin 实例 origin。
 * @param {string} input.cookie token 换来的完整 Cookie 头。
 * @param {string[]} input.sessionIds 要查询的 Session；调用方会加入查无主任务用的探针。
 * @param {AbortSignal} [input.signal] 总截止信号。
 * @returns {Promise<object[]>} 原始 JobView 并集（未去重）。
 */
export function readJobsThroughMux({ origin, cookie, sessionIds, signal }) {
  return new Promise((resolve, reject) => {
    const ids = [...new Set(Array.isArray(sessionIds) ? sessionIds : [])]
    if (ids.length === 0) {
      resolve([])
      return
    }
    if (signal?.aborted === true) {
      reject(abortError(signal))
      return
    }

    const target = new URL('/api/remote.mux', origin)
    if (target.protocol !== 'http:' && target.protocol !== 'https:') {
      reject(inspectionError('invalid-instance', 'dsh 实例地址协议不支持'))
      return
    }
    const transport = target.protocol === 'https:' ? https : http
    const key = randomBytes(16).toString('base64')
    const expectedAccept = createHash('sha1').update(`${key}${WS_GUID}`).digest('base64')
    const streams = new Map(ids.map((sessionId, index) => [`dsh-task-jobs-${index}`, sessionId]))
    const pending = new Set(streams.keys())
    const jobs = []
    let request
    let socket
    let settled = false
    let buffer = Buffer.alloc(0)
    let fragmentOpcode = 0
    let fragmentBytes = 0
    let fragments = []

    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort)
      const current = socket
      socket = undefined
      try { current?.destroy() } catch { /* 已经断了 */ }
      try { request?.destroy() } catch { /* 已经结束 */ }
    }
    const finish = (error) => {
      if (settled) return
      settled = true
      cleanup()
      if (error === null) resolve(jobs)
      else reject(error)
    }
    const onAbort = () => finish(abortError(signal))
    signal?.addEventListener('abort', onAbort, { once: true })

    const failProtocol = (message) => finish(inspectionError('malformed-response', `dsh job/list WebSocket：${message}`))
    const send = (opcode, payload) => {
      if (settled || !socket) return
      try {
        socket.write(encodeClientFrame(opcode, payload))
      } catch (error) {
        finish(error)
      }
    }

    const handleText = (text) => {
      let message
      try {
        message = JSON.parse(text)
      } catch {
        failProtocol('收到非 JSON 消息')
        return
      }
      if (!isRecord(message) || typeof message.type !== 'string') {
        failProtocol('消息缺少 type')
        return
      }
      if (message.type === 'item') {
        const value = message.value
        if (value === null) return
        if (!isRecord(value) || value.type !== 'rows' || !Array.isArray(value.jobs)) {
          failProtocol('收到非 rows 的 job 数据')
          return
        }
        if (!pending.delete(message.streamId)) {
          failProtocol('收到未知 streamId 的 job 数据')
          return
        }
        for (const job of value.jobs) jobs.push(job)
        if (pending.size === 0) finish(null)
        return
      }
      if (message.type === 'error') {
        const remote = isRecord(message.error) ? message.error : {}
        const detail = typeof remote.message === 'string' ? remote.message : 'Remote 流失败'
        finish(inspectionError('unavailable', `dsh job/list 流失败：${detail}`))
        return
      }
      if (message.type === 'end') {
        finish(inspectionError('malformed-response', 'dsh job/list 流在返回 rows 前结束'))
        return
      }
      failProtocol('收到未知的消息类型')
    }

    const handleFrame = (fin, opcode, payload) => {
      if (opcode === 0x8) {
        finish(inspectionError('unavailable', 'dsh job/list WebSocket 已关闭'))
        return
      }
      if (opcode === 0x9) {
        send(0xa, payload)
        return
      }
      if (opcode === 0xa) return
      if (opcode === 0x1 || opcode === 0x2) {
        if (fragmentOpcode !== 0) {
          failProtocol('分片消息顺序错误')
          return
        }
        if (fin) {
          if (opcode !== 0x1) {
            failProtocol('收到二进制数据帧')
            return
          }
          handleText(payload.toString('utf8'))
          return
        }
        fragmentOpcode = opcode
        fragments = [payload]
        fragmentBytes = payload.length
        return
      }
      if (opcode === 0x0) {
        if (fragmentOpcode === 0) {
          failProtocol('收到不属于任何消息的续帧')
          return
        }
        fragmentBytes += payload.length
        if (fragmentBytes > MAX_WS_PAYLOAD_BYTES) {
          failProtocol('消息超过大小上限')
          return
        }
        fragments.push(payload)
        if (!fin) return
        const complete = Buffer.concat(fragments)
        const firstOpcode = fragmentOpcode
        fragments = []
        fragmentOpcode = 0
        fragmentBytes = 0
        if (firstOpcode !== 0x1) {
          failProtocol('收到二进制数据帧')
          return
        }
        handleText(complete.toString('utf8'))
        return
      }
      failProtocol(`未知 opcode ${String(opcode)}`)
    }

    const consume = () => {
      while (!settled && buffer.length >= 2) {
        const first = buffer[0]
        const second = buffer[1]
        const fin = (first & 0x80) !== 0
        const opcode = first & 0x0f
        const masked = (second & 0x80) !== 0
        let length = second & 0x7f
        let offset = 2
        if (length === 126) {
          if (buffer.length < offset + 2) return
          length = buffer.readUInt16BE(offset)
          offset += 2
        } else if (length === 127) {
          if (buffer.length < offset + 8) return
          const wide = buffer.readBigUInt64BE(offset)
          if (wide > BigInt(MAX_WS_PAYLOAD_BYTES)) {
            failProtocol('帧超过大小上限')
            return
          }
          length = Number(wide)
          offset += 8
        }
        if (length > MAX_WS_PAYLOAD_BYTES) {
          failProtocol('帧超过大小上限')
          return
        }
        let mask
        if (masked) {
          if (buffer.length < offset + 4) return
          mask = buffer.subarray(offset, offset + 4)
          offset += 4
        }
        if (buffer.length < offset + length) return
        const payload = Buffer.from(buffer.subarray(offset, offset + length))
        buffer = buffer.subarray(offset + length)
        if (masked) for (let index = 0; index < payload.length; index += 1) payload[index] ^= mask[index % 4]
        handleFrame(fin, opcode, payload)
      }
    }

    const attachSocket = (upgraded, head) => {
      socket = upgraded
      upgraded.on('data', (chunk) => {
        if (settled) return
        if (buffer.length === 0) buffer = chunk
        else buffer = Buffer.concat([buffer, chunk])
        try {
          consume()
        } catch (error) {
          finish(error)
        }
      })
      upgraded.on('error', (error) => finish(inspectionError('unavailable', `dsh job/list WebSocket 失败：${error.message}`, error)))
      upgraded.on('close', () => {
        if (!settled) finish(inspectionError('unavailable', 'dsh job/list WebSocket 在返回数据前关闭'))
      })
      if (head && head.length > 0) {
        buffer = Buffer.from(head)
        try { consume() } catch (error) { finish(error); return }
      }
      for (const [streamId, sessionId] of streams) {
        if (settled) return
        send(0x1, Buffer.from(JSON.stringify({
          type: 'open',
          streamId,
          endpoint: 'job/list',
          payload: { args: { request: { sessionId } } },
        }), 'utf8'))
      }
    }

    request = transport.request(target, {
      method: 'GET',
      agent: false,
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': key,
        'Sec-WebSocket-Version': '13',
        Cookie: cookie,
      },
    })
    request.on('upgrade', (response, upgraded, head) => {
      if (settled) {
        try { upgraded.destroy() } catch { /* ignore */ }
        return
      }
      const accept = response.headers['sec-websocket-accept']
      if (response.statusCode !== 101 || response.headers.upgrade?.toLowerCase() !== 'websocket' || accept !== expectedAccept) {
        try { upgraded.destroy() } catch { /* ignore */ }
        finish(inspectionError('unavailable', `dsh job/list WebSocket 握手不合法（HTTP ${response.statusCode}）`))
        return
      }
      attachSocket(upgraded, head)
    })
    request.on('response', (response) => {
      response.resume()
      finish(inspectionError('unavailable', `dsh job/list WebSocket 握手失败（HTTP ${response.statusCode}）`))
    })
    request.on('error', (error) => finish(inspectionError('unavailable', `无法连接 dsh job/list：${error.message}`, error)))
    request.end()
  })
}

async function inspectInstance(proc, { fetchImpl, jobReader, signal }) {
  const target = parseInstanceTarget(proc)
  if (target === null) throw inspectionError('invalid-instance', '实例没有可用的 loopback 就绪地址或 token')
  let cookie = await exchangeCookie(target.origin, target.token, fetchImpl, signal)
  let refreshed = false
  const call = async (namespace, method, args) => {
    try {
      return await rpc(fetchImpl, target.origin, cookie, namespace, method, args, signal)
    } catch (error) {
      // 实例可能正好重启换了签名密钥：只重换一次 cookie，再失败就按未知处理。
      if (!refreshed && (error?.status === 401 || error?.status === 403)) {
        refreshed = true
        cookie = await exchangeCookie(target.origin, target.token, fetchImpl, signal)
        return rpc(fetchImpl, target.origin, cookie, namespace, method, args, signal)
      }
      throw error
    }
  }

  const summaries = parseSessionRows(await call('session', 'list', { _request: {} }))
  const live = summaries.filter((item) => item.agentAvailable)
  const activeAgentIds = new Set(live.filter((item) => item.running).map((item) => item.sessionId))
  for (const item of live) {
    if (item.running) continue
    const state = await call('session', 'state', { request: { sessionId: item.sessionId } })
    if (stateHasActiveWork(state)) activeAgentIds.add(item.sessionId)
  }

  const armedSchedules = parseArmedScheduleCount(await call('schedule', 'list', {
    request: { active: true, limit: 1 },
  }))

  const liveSessionIds = [...new Set(live.map((item) => item.sessionId))]
  // 官方检查的是 jobs.list(undefined) 加每个 live Agent；探针查询覆盖无主任务，
  // 每个 live 会话各查一次自己的任务，结果按 job id 去重。
  const jobViews = await jobReader({
    origin: target.origin,
    cookie,
    sessionIds: [UNOWNED_JOB_PROBE_SESSION, ...liveSessionIds],
    signal,
  })
  const activeJobs = activeJobCount(jobViews)
  const activeAgents = activeAgentIds.size
  return {
    activeTasks: activeAgents > 0 || activeJobs > 0,
    scheduledTasks: armedSchedules > 0,
    unknown: false,
    activeAgents,
    activeJobs,
    armedSchedules,
  }
}

function failureResult(error, timedOut) {
  if (timedOut) {
    return {
      activeTasks: false,
      scheduledTasks: false,
      unknown: true,
      reason: 'timeout',
      detail: 'dsh 任务检查超时',
    }
  }
  const reason = typeof error?.inspectionCode === 'string' ? error.inspectionCode : 'unavailable'
  const message = error instanceof Error ? error.message : String(error)
  return {
    activeTasks: false,
    scheduledTasks: false,
    unknown: true,
    reason,
    detail: message.slice(0, 300),
  }
}

/**
 * 建一个只读检查器。每次 inspect 独立换 cookie，不缓存也不想实例状态；并发调用互不影响。
 *
 * @param {object} [options]
 * @param {typeof fetch} [options.fetchImpl] HTTP 实现（测试可注入）。
 * @param {number} [options.timeoutMs] 整次检查（换 cookie + 全部 RPC + 任务流）的总上限。
 * @param {(input: {origin:string,cookie:string,sessionIds:string[],signal?:AbortSignal}) => Promise<object[]>} [options.jobReader]
 *   任务流读取器；默认走 `/api/remote.mux`。单测可注入假实现，避免开真实 socket。
 * @returns {{ inspect(proc: {url?: string}): Promise<{
 *   activeTasks: boolean, scheduledTasks: boolean, unknown: boolean,
 *   activeAgents?: number, activeJobs?: number, armedSchedules?: number,
 *   reason?: string, detail?: string
 * }> }}
 */
export function createDshTaskInspector({
  fetchImpl = fetch,
  timeoutMs = DEFAULT_INSPECTION_TIMEOUT_MS,
  jobReader = readJobsThroughMux,
} = {}) {
  if (typeof fetchImpl !== 'function') throw new TypeError('fetchImpl 必须是函数')
  if (typeof jobReader !== 'function') throw new TypeError('jobReader 必须是函数')
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2147483647) {
    throw new TypeError('timeoutMs 必须是 1 到 2147483647 之间的有限毫秒数')
  }

  async function inspect(proc) {
    const controller = new AbortController()
    let timer
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const error = inspectionError('timeout', 'dsh 任务检查超时')
        controller.abort(error)
        reject(error)
      }, timeoutMs)
      // 检查可能只等这个超时（例如 fetch 永不返回）：不能让 unref 的定时器成为唯一句柄，
      // 否则事件循环会直接退出，调用方永远拿不到超时结果。
    })
    try {
      const result = await Promise.race([
        inspectInstance(proc, { fetchImpl, jobReader, signal: controller.signal }),
        timeout,
      ])
      return result
    } catch (error) {
      return failureResult(error, controller.signal.aborted)
    } finally {
      clearTimeout(timer)
    }
  }

  return { inspect }
}
