/**
 * 零依赖 RFC 6455 WebSocket 双向实现（服务端 upgrade 接管 + 客户端建连）。
 *
 * 为什么不用全局 WebSocket 或第三方 ws：
 * - DSH-X 核心层坚持极简运行时依赖（不拉 ws）；
 * - 浏览器/Node 原生 WebSocket 客户端不支持自定义升级头、也不走我们的代理/自选链路逻辑；
 * - 手写一套 ~260 行的 RFC 6455 帧编解码，服务端和客户端共用同一套连接抽象，支持原生 Binary 帧
 *   与协议级 Ping/Pong（接 Cloudflare Durable Objects Hibernation 时协议级心跳 0 计费）。
 */
import { createHash, randomBytes } from 'node:crypto'
import http from 'node:http'
import https from 'node:https'
import tls from 'node:tls'
import { hostBypassed, isLoopbackHost, resolveProxy } from '../proxy.js'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const OPCODE_CONT = 0x0
const OPCODE_TEXT = 0x1
const OPCODE_BINARY = 0x2
const OPCODE_CLOSE = 0x8
const OPCODE_PING = 0x9
const OPCODE_PONG = 0xa

const DEFAULT_MAX_PAYLOAD = 8 * 1024 * 1024
const DEFAULT_PING_INTERVAL_MS = 25_000
const DEFAULT_PONG_TIMEOUT_MS = 15_000
const DEFAULT_CONNECT_TIMEOUT_MS = 6000
const HAPPY_EYEBALLS_DELAY_MS = 300
const ROUTE_CACHE_TTL_MS = 5 * 60_000

// 4KB 掩码随机池：每 1024 帧批量补充一次，避免每帧触发 CSPRNG 系统调用
const MASK_POOL_SIZE = 4096
let maskPool = null
let maskPoolOffset = MASK_POOL_SIZE

function nextMaskKey() {
  if (!maskPool || maskPoolOffset + 4 > MASK_POOL_SIZE) {
    maskPool = randomBytes(MASK_POOL_SIZE)
    maskPoolOffset = 0
  }
  const key = maskPool.subarray(maskPoolOffset, maskPoolOffset + 4)
  maskPoolOffset += 4
  return key
}

/** 按 32 位字（4 字节步进）做 RFC 6455 掩码/解掩码，比逐字节 JS 循环快约 3~4 倍。 */
function applyMask(src, srcOffset, dst, dstOffset, len, maskKey, maskOffset = 0) {
  let i = 0
  const alignedEnd = len - 3
  if (alignedEnd > 0) {
    const m32 = maskKey.readUInt32LE(maskOffset)
    for (; i < alignedEnd; i += 4) {
      dst.writeUInt32LE((src.readUInt32LE(srcOffset + i) ^ m32) >>> 0, dstOffset + i)
    }
  }
  for (; i < len; i += 1) {
    dst[dstOffset + i] = src[srcOffset + i] ^ maskKey[maskOffset + (i & 3)]
  }
}

export function computeWsAccept(key) {
  return createHash('sha1').update(`${String(key || '').trim()}${WS_GUID}`, 'utf8').digest('base64')
}

/** 构造单帧 RFC 6455 数据；客户端必须掩码，服务端不掩码。 */
export function encodeWsFrame(opcode, payload, { mask = false } = {}) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload ?? '')
  const len = data.length
  let headerLen = 2
  if (len >= 65536) headerLen += 8
  else if (len >= 126) headerLen += 2
  if (mask) headerLen += 4

  const out = Buffer.allocUnsafe(headerLen + len)
  out[0] = 0x80 | (opcode & 0x0f)
  let offset = 2
  if (len < 126) {
    out[1] = (mask ? 0x80 : 0) | len
  } else if (len < 65536) {
    out[1] = (mask ? 0x80 : 0) | 126
    out.writeUInt16BE(len, 2)
    offset = 4
  } else {
    out[1] = (mask ? 0x80 : 0) | 127
    out.writeBigUInt64BE(BigInt(len), 2)
    offset = 10
  }

  if (mask) {
    const maskKey = nextMaskKey()
    maskKey.copy(out, offset)
    offset += 4
    if (len > 0) applyMask(data, 0, out, offset, len, maskKey, 0)
  } else if (len > 0) {
    data.copy(out, offset)
  }
  return out
}

/**
 * 把已升级的 TCP/TLS socket 包装成统一的双向 WebSocket 连接。
 *
 * @param {import('node:net').Socket} socket
 * @param {object} [options]
 * @param {boolean} [options.isClient=false]
 * @param {Buffer} [options.head]
 * @param {number} [options.maxPayloadBytes]
 * @param {number} [options.pingIntervalMs]
 * @param {number} [options.pongTimeoutMs]
 */
export function wrapWebSocket(socket, {
  isClient = false,
  head = null,
  maxPayloadBytes = DEFAULT_MAX_PAYLOAD,
  pingIntervalMs = DEFAULT_PING_INTERVAL_MS,
  pongTimeoutMs = DEFAULT_PONG_TIMEOUT_MS,
} = {}) {
  let closed = false
  let closeSent = false
  // O(N) 分片接收队列：避免大帧分批到达时每次 TCP data 都对整段 buffer 做 O(N²) 拷贝
  let rxChunks = []
  let rxHeadOffset = 0
  let rxBytes = 0
  let fragOpcode = 0
  let fragChunks = []
  let fragSize = 0
  let pingTimer = null
  let pongTimer = null

  const messageListeners = new Set()
  const closeListeners = new Set()
  const errorListeners = new Set()
  /** 在首个 onMessage 注册前到达的帧（常见于升级响应粘在 head 里的首包）先排队，避免竞态丢帧。 */
  const pendingMessages = []

  socket.setNoDelay?.(true)

  function clearTimers() {
    if (pingTimer) {
      clearInterval(pingTimer)
      pingTimer = null
    }
    if (pongTimer) {
      clearTimeout(pongTimer)
      pongTimer = null
    }
  }

  function finishClose(code = 1006, reason = '') {
    if (closed) return
    closed = true
    clearTimers()
    rxChunks = []
    rxHeadOffset = 0
    rxBytes = 0
    fragChunks = []
    fragSize = 0
    for (const fn of [...closeListeners]) {
      try { fn({ code, reason }) } catch { /* 回调异常不阻塞清理 */ }
    }
    closeListeners.clear()
    messageListeners.clear()
    errorListeners.clear()
    pendingMessages.length = 0
  }

  function emitError(error) {
    for (const fn of [...errorListeners]) {
      try { fn(error) } catch { /* 忽略监听器异常 */ }
    }
  }

  function rawWrite(frame) {
    if (closed || socket.destroyed || !socket.writable) return false
    try {
      socket.write(frame)
      return true
    } catch (error) {
      emitError(error)
      socket.destroy()
      finishClose(1006, error?.message || 'write_error')
      return false
    }
  }

  function close(code = 1000, reason = '') {
    if (closed) return
    if (!closeSent && !socket.destroyed && socket.writable) {
      closeSent = true
      const reasonBuf = Buffer.from(String(reason || '').slice(0, 120), 'utf8')
      const body = Buffer.allocUnsafe(2 + reasonBuf.length)
      body.writeUInt16BE(code, 0)
      reasonBuf.copy(body, 2)
      rawWrite(encodeWsFrame(OPCODE_CLOSE, body, { mask: isClient }))
    }
    try { socket.end() } catch { /* 已关 */ }
    setTimeout(() => {
      if (!socket.destroyed) socket.destroy()
    }, 300).unref?.()
    finishClose(code, reason)
  }

  function failProtocol(code, reason) {
    emitError(new Error(`WebSocket 协议错误(${code}): ${reason}`))
    close(code, reason)
  }

  // 对端还有任何字节到达就说明链路是活的：PONG 与普通数据帧排在同一条 TCP 流里，
  // 下载大资源时 PONG 可能被数据帧压后十几秒；只认 PONG 会把正在传输页面资源的连接直接判死。
  function markInboundActivity() {
    if (pongTimer) {
      clearTimeout(pongTimer)
      pongTimer = null
    }
  }

  function handleControlFrame(opcode, payload) {
    if (opcode === OPCODE_PING) {
      rawWrite(encodeWsFrame(OPCODE_PONG, payload, { mask: isClient }))
      return
    }
    if (opcode === OPCODE_PONG) {
      markInboundActivity()
      return
    }
    if (opcode === OPCODE_CLOSE) {
      let code = 1000
      let reason = ''
      if (payload.length >= 2) {
        code = payload.readUInt16BE(0)
        reason = payload.subarray(2).toString('utf8')
      }
      if (!closeSent) {
        closeSent = true
        rawWrite(encodeWsFrame(OPCODE_CLOSE, payload.subarray(0, 2), { mask: isClient }))
      }
      try { socket.end() } catch { /* 已关 */ }
      finishClose(code, reason)
    }
  }

  function deliverData(opcode, payload) {
    const isBinary = opcode === OPCODE_BINARY
    const value = isBinary ? payload : payload.toString('utf8')
    if (messageListeners.size === 0) {
      pendingMessages.push([value, isBinary])
      return
    }
    for (const fn of [...messageListeners]) {
      try { fn(value, isBinary) } catch (error) { emitError(error) }
    }
  }

  function peekBytes(n) {
    const first = rxChunks[0]
    if (first && first.length - rxHeadOffset >= n) {
      return first.subarray(rxHeadOffset, rxHeadOffset + n)
    }
    const out = Buffer.allocUnsafe(n)
    let copied = 0
    let idx = 0
    let off = rxHeadOffset
    while (copied < n && idx < rxChunks.length) {
      const chunk = rxChunks[idx]
      const take = Math.min(chunk.length - off, n - copied)
      chunk.copy(out, copied, off, off + take)
      copied += take
      idx += 1
      off = 0
    }
    return out
  }

  function takeBytes(n) {
    if (n === 0) return Buffer.alloc(0)
    const first = rxChunks[0]
    if (first && first.length - rxHeadOffset >= n) {
      const slice = first.subarray(rxHeadOffset, rxHeadOffset + n)
      rxHeadOffset += n
      rxBytes -= n
      if (rxHeadOffset >= first.length) {
        rxChunks.shift()
        rxHeadOffset = 0
      }
      return slice
    }
    const out = Buffer.allocUnsafe(n)
    let copied = 0
    while (copied < n && rxChunks.length > 0) {
      const chunk = rxChunks[0]
      const avail = chunk.length - rxHeadOffset
      const take = Math.min(avail, n - copied)
      chunk.copy(out, copied, rxHeadOffset, rxHeadOffset + take)
      copied += take
      rxHeadOffset += take
      rxBytes -= take
      if (rxHeadOffset >= chunk.length) {
        rxChunks.shift()
        rxHeadOffset = 0
      }
    }
    return out
  }

  function consumeBytes(n) {
    let left = n
    while (left > 0 && rxChunks.length > 0) {
      const chunk = rxChunks[0]
      const avail = chunk.length - rxHeadOffset
      if (avail <= left) {
        left -= avail
        rxBytes -= avail
        rxChunks.shift()
        rxHeadOffset = 0
      } else {
        rxHeadOffset += left
        rxBytes -= left
        left = 0
      }
    }
  }

  function drainFrames() {
    while (!closed && rxBytes >= 2) {
      const hdr2 = peekBytes(2)
      const b0 = hdr2[0]
      const b1 = hdr2[1]
      const fin = (b0 & 0x80) !== 0
      const rsv = b0 & 0x70
      const opcode = b0 & 0x0f
      const masked = (b1 & 0x80) !== 0
      let payloadLen = b1 & 0x7f
      let offset = 2

      if (rsv !== 0) {
        failProtocol(1002, 'unsupported_rsv')
        return
      }
      // 服务端收客户端帧必须带掩码，客户端收服务端帧不能带掩码（RFC 6455 §5.1）
      if (!isClient && !masked) {
        failProtocol(1002, 'unmasked_client_frame')
        return
      }
      if (isClient && masked) {
        failProtocol(1002, 'masked_server_frame')
        return
      }

      if (payloadLen === 126) {
        if (rxBytes < 4) return
        payloadLen = peekBytes(4).readUInt16BE(2)
        offset = 4
      } else if (payloadLen === 127) {
        if (rxBytes < 10) return
        const bigLen = peekBytes(10).readBigUInt64BE(2)
        if (bigLen > BigInt(maxPayloadBytes)) {
          failProtocol(1009, 'payload_too_large')
          return
        }
        payloadLen = Number(bigLen)
        offset = 10
      }

      if (payloadLen > maxPayloadBytes) {
        failProtocol(1009, 'payload_too_large')
        return
      }

      const maskBytes = masked ? 4 : 0
      const total = offset + maskBytes + payloadLen
      if (rxBytes < total) return

      consumeBytes(offset)
      let payload
      if (masked) {
        const maskKey = Buffer.from(takeBytes(4))
        const rawPayload = takeBytes(payloadLen)
        payload = Buffer.allocUnsafe(payloadLen)
        if (payloadLen > 0) applyMask(rawPayload, 0, payload, 0, payloadLen, maskKey, 0)
      } else {
        const rawPayload = takeBytes(payloadLen)
        // 复制出独立切片，避免上层异步持有整块 TCP 接收 slab
        payload = payloadLen > 0 ? Buffer.from(rawPayload) : Buffer.alloc(0)
      }

      // 控制帧（0x8 ~ 0xf）：不得分片，且载荷 ≤ 125 字节
      if (opcode >= 0x8) {
        if (!fin || payloadLen > 125) {
          failProtocol(1002, 'invalid_control_frame')
          return
        }
        handleControlFrame(opcode, payload)
        continue
      }

      if (opcode === OPCODE_CONT) {
        if (!fragOpcode) {
          failProtocol(1002, 'unexpected_continuation')
          return
        }
        fragSize += payload.length
        if (fragSize > maxPayloadBytes) {
          failProtocol(1009, 'fragment_too_large')
          return
        }
        fragChunks.push(payload)
        if (fin) {
          const full = Buffer.concat(fragChunks, fragSize)
          const doneOpcode = fragOpcode
          fragOpcode = 0
          fragChunks = []
          fragSize = 0
          deliverData(doneOpcode, full)
        }
      } else if (opcode === OPCODE_TEXT || opcode === OPCODE_BINARY) {
        if (fragOpcode) {
          failProtocol(1002, 'interleaved_data_frame')
          return
        }
        if (fin) {
          deliverData(opcode, payload)
        } else {
          fragOpcode = opcode
          fragChunks = [payload]
          fragSize = payload.length
        }
      } else {
        failProtocol(1002, 'unknown_opcode')
        return
      }
    }
  }

  socket.on('data', (chunk) => {
    if (closed) return
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    if (!buf.length) return
    markInboundActivity()
    rxChunks.push(buf)
    rxBytes += buf.length
    drainFrames()
  })

  socket.on('error', (error) => {
    if (closed) return
    emitError(error)
  })

  socket.on('close', () => {
    finishClose(1006, 'socket_closed')
  })

  socket.on('end', () => {
    finishClose(1000, 'socket_end')
  })

  if (pingIntervalMs > 0) {
    pingTimer = setInterval(() => {
      if (closed) return
      rawWrite(encodeWsFrame(OPCODE_PING, Buffer.alloc(0), { mask: isClient }))
      if (pongTimeoutMs > 0 && !pongTimer) {
        pongTimer = setTimeout(() => {
          pongTimer = null
          close(1001, 'pong_timeout')
        }, pongTimeoutMs)
        pongTimer.unref?.()
      }
    }, pingIntervalMs)
    pingTimer.unref?.()
  }

  // 把升级响应时已经粘在 head 里的首包字节立刻灌进帧解析器
  if (head && head.length > 0) {
    const initial = Buffer.from(head)
    rxChunks.push(initial)
    rxBytes += initial.length
    queueMicrotask(() => {
      if (!closed && rxBytes > 0) drainFrames()
    })
  }

  return {
    sendText(text) {
      return rawWrite(encodeWsFrame(OPCODE_TEXT, Buffer.from(String(text ?? ''), 'utf8'), { mask: isClient }))
    },
    sendBinary(buf) {
      return rawWrite(encodeWsFrame(OPCODE_BINARY, Buffer.isBuffer(buf) ? buf : Buffer.from(buf), { mask: isClient }))
    },
    ping(data = Buffer.alloc(0)) {
      return rawWrite(encodeWsFrame(OPCODE_PING, data, { mask: isClient }))
    },
    close,
    isOpen: () => !closed && !socket.destroyed && socket.writable,
    onMessage(fn) {
      messageListeners.add(fn)
      if (pendingMessages.length > 0) {
        const queued = pendingMessages.splice(0)
        for (const [val, isBin] of queued) {
          try { fn(val, isBin) } catch (error) { emitError(error) }
        }
      }
      return () => messageListeners.delete(fn)
    },
    onClose(fn) {
      closeListeners.add(fn)
      return () => closeListeners.delete(fn)
    },
    onError(fn) {
      errorListeners.add(fn)
      return () => errorListeners.delete(fn)
    },
  }
}

/** 服务端接管 HTTP Upgrade 并返回 WsConn；请求头不合法时返回 null。 */
export function acceptWebSocket(req, socket, head, options = {}) {
  const upgrade = String(req.headers?.upgrade || '').toLowerCase()
  const key = String(req.headers?.['sec-websocket-key'] || '').trim()
  if (upgrade !== 'websocket' || !key) return null

  const accept = computeWsAccept(key)
  const response = [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${accept}`,
    '',
    '',
  ].join('\r\n')
  try {
    socket.write(response)
  } catch {
    socket.destroy()
    return null
  }
  return wrapWebSocket(socket, { ...options, isClient: false, head })
}

/** 仅对公网域名走 HTTP CONNECT 代理；回环、内网 IP 与代理绕过列表始终直连。 */
function isPrivateOrLanHost(host) {
  const h = String(host || '').toLowerCase()
  if (isLoopbackHost(h)) return true
  if (/^10\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h)) return true
  const m172 = /^172\.(\d{1,3})\./.exec(h)
  if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return true
  const m100 = /^100\.(\d{1,3})\./.exec(h)
  if (m100 && Number(m100[1]) >= 64 && Number(m100[1]) <= 127) return true
  return false
}

function openConnectTunnel(proxyUrl, targetHost, targetPort, { timeoutMs, signal } = {}) {
  const proxy = new URL(proxyUrl)
  const isProxyTls = proxy.protocol === 'https:'
  const client = isProxyTls ? https : http
  const auth = proxy.username || proxy.password
    ? `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64')}`
    : ''
  return new Promise((resolve, reject) => {
    let settled = false
    const done = (fn, val) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (signal && onAbort) signal.removeEventListener('abort', onAbort)
      fn(val)
    }
    const req = client.request({
      hostname: proxy.hostname,
      port: proxy.port || (isProxyTls ? 443 : 80),
      method: 'CONNECT',
      path: `${targetHost}:${targetPort}`,
      headers: {
        host: `${targetHost}:${targetPort}`,
        ...(auth ? { 'proxy-authorization': auth } : {}),
      },
    })
    const onAbort = () => {
      req.destroy(new Error('代理隧道已取消'))
      done(reject, new Error('代理隧道已取消'))
    }
    if (signal) {
      if (signal.aborted) { onAbort(); return }
      signal.addEventListener('abort', onAbort, { once: true })
    }
    const timer = timeoutMs > 0
      ? setTimeout(() => {
        req.destroy(new Error('代理隧道连接超时'))
        done(reject, new Error('代理隧道连接超时'))
      }, timeoutMs)
      : null
    timer?.unref?.()

    req.once('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy()
        done(reject, new Error(`代理 CONNECT 失败（HTTP ${res.statusCode}）`))
        return
      }
      done(resolve, socket)
    })
    req.once('error', (err) => done(reject, err))
    req.end()
  })
}

function connectWebSocketDirect(parsed, {
  headers = {},
  timeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
  signal = null,
  maxPayloadBytes = DEFAULT_MAX_PAYLOAD,
  pingIntervalMs = DEFAULT_PING_INTERVAL_MS,
  pongTimeoutMs = DEFAULT_PONG_TIMEOUT_MS,
  createConnection = null,
} = {}) {
  const isTls = parsed.protocol === 'https:'
  const key = randomBytes(16).toString('base64')
  const expectedAccept = computeWsAccept(key)
  // 若外部已提供 createConnection（如代理 CONNECT 后的 TLS socket），用 http.request 避免二次套 TLS
  const client = createConnection ? http : (isTls ? https : http)

  return new Promise((resolve, reject) => {
    let settled = false
    const done = (fn, value) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (signal && onAbort) signal.removeEventListener('abort', onAbort)
      fn(value)
    }

    const req = client.request({
      hostname: parsed.hostname,
      port: parsed.port || (isTls ? 443 : 80),
      path: `${parsed.pathname || '/'}${parsed.search || ''}`,
      method: 'GET',
      ...(createConnection ? { createConnection, agent: false } : {}),
      headers: {
        ...headers,
        connection: 'Upgrade',
        upgrade: 'websocket',
        'sec-websocket-version': '13',
        'sec-websocket-key': key,
      },
    })

    const onAbort = () => {
      req.destroy(new Error('WebSocket 连接已取消'))
      done(reject, new Error('WebSocket 连接已取消'))
    }
    if (signal) {
      if (signal.aborted) {
        onAbort()
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }

    const timer = timeoutMs > 0
      ? setTimeout(() => {
        req.destroy(new Error('WebSocket 连接超时'))
        done(reject, new Error('WebSocket 连接超时'))
      }, timeoutMs)
      : null
    timer?.unref?.()

    req.once('upgrade', (res, socket, head) => {
      const accept = String(res.headers?.['sec-websocket-accept'] || '').trim()
      if (res.statusCode !== 101 || accept !== expectedAccept) {
        socket.destroy()
        done(reject, new Error(`WebSocket 握手失败（HTTP ${res.statusCode || 0}）`))
        return
      }
      const ws = wrapWebSocket(socket, {
        isClient: true,
        head,
        maxPayloadBytes,
        pingIntervalMs,
        pongTimeoutMs,
      })
      done(resolve, ws)
    })

    req.once('response', (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8').slice(0, 200)
        const error = new Error(text || `WebSocket 握手被拒绝（HTTP ${res.statusCode}）`)
        error.statusCode = res.statusCode
        done(reject, error)
      })
    })

    req.once('error', (error) => {
      done(reject, error)
    })

    req.end()
  })
}

/** 在已建立的 TCP/TLS socket 上直接完成 RFC 6455 HTTP/1.1 Upgrade（规避 http.request 等不到 TLSSocket connect 事件的问题）。 */
function upgradeOverSocket(socket, parsed, {
  headers = {},
  timeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
  signal = null,
  maxPayloadBytes = DEFAULT_MAX_PAYLOAD,
  pingIntervalMs = DEFAULT_PING_INTERVAL_MS,
  pongTimeoutMs = DEFAULT_PONG_TIMEOUT_MS,
} = {}) {
  const key = randomBytes(16).toString('base64')
  const expectedAccept = computeWsAccept(key)
  const path = `${parsed.pathname || '/'}${parsed.search || ''}`
  const headerLines = [
    `GET ${path} HTTP/1.1`,
    `Host: ${parsed.host}`,
    'Connection: Upgrade',
    'Upgrade: websocket',
    'Sec-WebSocket-Version: 13',
    `Sec-WebSocket-Key: ${key}`,
  ]
  for (const [k, v] of Object.entries(headers || {})) {
    if (v === undefined) continue
    const lower = k.toLowerCase()
    if (['host', 'connection', 'upgrade', 'sec-websocket-version', 'sec-websocket-key'].includes(lower)) continue
    headerLines.push(`${k}: ${Array.isArray(v) ? v.join(', ') : String(v)}`)
  }
  headerLines.push('', '')

  return new Promise((resolve, reject) => {
    let settled = false
    let buf = Buffer.alloc(0)
    const delim = Buffer.from('\r\n\r\n')

    const cleanup = () => {
      if (timer) clearTimeout(timer)
      if (signal && onAbort) signal.removeEventListener('abort', onAbort)
      socket.off('data', onData)
      socket.off('error', onError)
      socket.off('close', onClose)
    }
    const done = (fn, val) => {
      if (settled) return
      settled = true
      cleanup()
      fn(val)
    }

    const onAbort = () => {
      socket.destroy()
      done(reject, new Error('WebSocket 连接已取消'))
    }
    if (signal) {
      if (signal.aborted) { onAbort(); return }
      signal.addEventListener('abort', onAbort, { once: true })
    }
    const timer = timeoutMs > 0
      ? setTimeout(() => {
        socket.destroy()
        done(reject, new Error('WebSocket 握手超时'))
      }, timeoutMs)
      : null
    timer?.unref?.()

    const onError = (err) => done(reject, err)
    const onClose = () => done(reject, new Error('WebSocket 握手期间连接关闭'))
    const onData = (chunk) => {
      buf = buf.length ? Buffer.concat([buf, chunk]) : Buffer.from(chunk)
      const split = buf.indexOf(delim)
      if (split === -1) {
        if (buf.length > 64 * 1024) {
          socket.destroy()
          done(reject, new Error('WebSocket 响应头过大'))
        }
        return
      }
      const headText = buf.subarray(0, split).toString('latin1')
      const rest = buf.subarray(split + 4)
      const lines = headText.split('\r\n')
      const statusMatch = /^HTTP\/1\.[01]\s+(\d{3})/i.exec(lines[0] || '')
      const statusCode = statusMatch ? Number(statusMatch[1]) : 0
      const resHeaders = {}
      for (let i = 1; i < lines.length; i += 1) {
        const sep = lines[i].indexOf(':')
        if (sep > 0) resHeaders[lines[i].slice(0, sep).trim().toLowerCase()] = lines[i].slice(sep + 1).trim()
      }
      if (statusCode !== 101 || resHeaders['sec-websocket-accept'] !== expectedAccept) {
        socket.destroy()
        const err = new Error(`WebSocket 握手被拒绝（HTTP ${statusCode}）`)
        if (statusCode) err.statusCode = statusCode
        done(reject, err)
        return
      }
      const ws = wrapWebSocket(socket, {
        isClient: true,
        head: rest,
        maxPayloadBytes,
        pingIntervalMs,
        pongTimeoutMs,
      })
      done(resolve, ws)
    }

    socket.on('data', onData)
    socket.on('error', onError)
    socket.on('close', onClose)
    socket.write(headerLines.join('\r\n'))
  })
}

/** 通过 HTTP CONNECT 隧道建立 TCP/TLS 连接，全流程（含 TLS 握手与对端静默断连）统一受 timeoutMs 与 signal 约束。 */
export function connectOverProxyTls(proxyUrl, parsed, targetPort, { timeoutMs = DEFAULT_CONNECT_TIMEOUT_MS, signal = null } = {}) {
  return new Promise((resolve, reject) => {
    const controller = new AbortController()
    const onOuterAbort = () => controller.abort()
    if (signal) {
      if (signal.aborted) {
        reject(new Error('WebSocket 连接已取消'))
        return
      }
      signal.addEventListener('abort', onOuterAbort, { once: true })
    }

    let settled = false
    let tunnelSocket = null
    let tlsSocket = null
    const cleanup = () => {
      if (timer) clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onOuterAbort)
    }
    const fail = (err) => {
      if (settled) return
      settled = true
      cleanup()
      try { tlsSocket?.destroy?.() } catch { /* ignore */ }
      try { tunnelSocket?.destroy?.() } catch { /* ignore */ }
      reject(err instanceof Error ? err : new Error(String(err || '代理隧道连接失败')))
    }

    const onAbort = () => fail(new Error('WebSocket 连接已取消'))
    controller.signal.addEventListener('abort', onAbort, { once: true })

    const timer = timeoutMs > 0
      ? setTimeout(() => fail(new Error('代理隧道 TLS 握手超时')), timeoutMs)
      : null
    timer?.unref?.()

    void openConnectTunnel(proxyUrl, parsed.hostname, targetPort, {
      timeoutMs,
      signal: controller.signal,
    }).then((sock) => {
      if (settled) {
        sock.destroy()
        return
      }
      tunnelSocket = sock
      if (parsed.protocol !== 'https:') {
        settled = true
        cleanup()
        controller.signal.removeEventListener('abort', onAbort)
        resolve(sock)
        return
      }
      const ts = tls.connect({ socket: sock, servername: parsed.hostname, ALPNProtocols: ['http/1.1'] })
      tlsSocket = ts
      ts.once('secureConnect', () => {
        if (settled) {
          ts.destroy()
          return
        }
        settled = true
        cleanup()
        controller.signal.removeEventListener('abort', onAbort)
        resolve(ts)
      })
      ts.once('error', fail)
      // 代理在 CONNECT 200 后静默断流/发 FIN 时可能只触发 end/close 而没有 error，必须一并兜底否则 Promise 永不 settle
      ts.once('close', () => fail(new Error('代理隧道 TLS 握手期间关闭')))
      ts.once('end', () => fail(new Error('代理隧道 TLS 握手提前结束')))
    }).catch(fail)
  })
}

async function connectViaProxy(proxyUrl, parsed, targetPort, options) {
  const readySocket = await connectOverProxyTls(proxyUrl, parsed, targetPort, options)
  try {
    return await upgradeOverSocket(readySocket, parsed, options)
  } catch (error) {
    try { readySocket.destroy() } catch { /* ignore */ }
    throw error
  }
}

/** 记忆最近胜出的路径（direct / proxy），重连时优先直拨并在 300ms 未成时拉起备选（Happy Eyeballs）。 */
const preferredRouteCache = new Map()

/** 客户端发起 HTTP(S) Upgrade 建立 WebSocket 连接；配置了代理时按 Happy Eyeballs 策略直连/代理竞速，谁先握手成功用谁。 */
export async function connectWebSocket(rawUrl, options = {}) {
  const normalized = String(rawUrl || '')
    .trim()
    .replace(/^ws:/i, 'http:')
    .replace(/^wss:/i, 'https:')
  const parsed = new URL(normalized)
  const targetPort = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80))

  let proxy = null
  if (!isPrivateOrLanHost(parsed.hostname)) {
    try { proxy = resolveProxy() } catch { proxy = null }
  }
  const useProxy = Boolean(proxy?.url && /^https?:/i.test(proxy.url) && !hostBypassed(parsed.hostname, proxy))
  if (!useProxy) {
    return connectWebSocketDirect(parsed, options)
  }

  // 国内用户常见「本地代理连不上可直连的 CF 域名」与「直连不通必须走代理」两种相反环境：
  // 首次两条链路并行竞速并立即中止败者；记住胜出路径后，5 分钟内重连先拨胜出链路，300ms 未通再拉起备选。
  const routeKey = `${parsed.origin}|${proxy.url}`
  const cached = preferredRouteCache.get(routeKey)
  const preferred = cached && (Date.now() - cached.at < ROUTE_CACHE_TTL_MS) ? cached.route : ''

  const raceAc = new AbortController()
  const outerSignal = options.signal || null
  const onOuterAbort = () => raceAc.abort()
  if (outerSignal) {
    if (outerSignal.aborted) throw new Error('WebSocket 连接已取消')
    outerSignal.addEventListener('abort', onOuterAbort, { once: true })
  }

  const raceOpts = { ...options, signal: raceAc.signal }
  const startRoute = (name) => (
    name === 'proxy'
      ? connectViaProxy(proxy.url, parsed, targetPort, raceOpts)
      : connectWebSocketDirect(parsed, raceOpts)
  )

  try {
    return await new Promise((resolve, reject) => {
      let settled = false
      let pending = 2
      let serverError = null
      let lastError = null
      let fallbackTimer = null
      let fallbackStarted = false

      const clearFallback = () => {
        if (fallbackTimer) {
          clearTimeout(fallbackTimer)
          fallbackTimer = null
        }
      }

      const wireAttempt = (name, promise) => {
        promise.then((ws) => {
          if (settled) {
            try { ws.close(1000, 'lost_race') } catch { /* ignore */ }
            return
          }
          settled = true
          clearFallback()
          raceAc.abort()
          if (preferredRouteCache.size > 64) preferredRouteCache.clear()
          preferredRouteCache.set(routeKey, { route: name, at: Date.now() })
          resolve(ws)
        }).catch((err) => {
          if (settled) return
          if (Number.isInteger(err?.statusCode)) serverError = err
          else lastError = err
          pending -= 1
          if (!fallbackStarted && preferred) {
            launchBackup()
          }
          if (pending === 0) {
            clearFallback()
            preferredRouteCache.delete(routeKey)
            reject(serverError || lastError || new Error('WebSocket 连接失败'))
          }
        })
      }

      const backupRoute = preferred === 'proxy' ? 'direct' : 'proxy'
      const launchBackup = () => {
        if (fallbackStarted || settled) return
        fallbackStarted = true
        clearFallback()
        wireAttempt(backupRoute, startRoute(backupRoute))
      }

      if (preferred) {
        wireAttempt(preferred, startRoute(preferred))
        fallbackTimer = setTimeout(launchBackup, HAPPY_EYEBALLS_DELAY_MS)
        fallbackTimer.unref?.()
      } else {
        fallbackStarted = true
        wireAttempt('direct', startRoute('direct'))
        wireAttempt('proxy', startRoute('proxy'))
      }
    })
  } finally {
    if (outerSignal) outerSignal.removeEventListener('abort', onOuterAbort)
  }
}
