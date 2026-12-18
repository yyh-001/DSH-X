/**
 * 多端互通端到端加密（E2EE）双向通道：直连 WS 与 Relay 房间 WS 共用同一套协议。
 *
 * 为什么在应用层再做一层 AES-256-GCM 而不只依赖 TLS：
 * 1. 局域网网关是明文 HTTP/WS，没有应用层加密就等于在同 Wi-Fi 下裸传日志、状态与代理流量；
 * 2. 走第三方/官方 Relay 中转时，Relay 只拿到房间号和密文帧，永远看不到明文业务数据或 dsh 会话内容；
 * 3. 握手 1 RTT 完成双向挑战-响应并派生方向独立的会话密钥，后续 RPC、实时状态推送和实例字节流复用
 *    全部零重复 HMAC，延迟和 CPU 开销都远低于每次短连接 HTTP 签名。
 */
import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

const HELLO_VERSION = 1
const HELLO_PREFIX = 'dshx-fed-hello'
const SESSION_PREFIX = 'dshx-fed-session'
const HANDSHAKE_TIMEOUT_MS = 8000
const DEFAULT_RPC_TIMEOUT_MS = 15_000
const TS_WINDOW_MS = 120_000
const DEVICE_ID_RE = /^fdev_[0-9a-f]{12}$/i
const STREAM_CHUNK_BYTES = 64 * 1024
const FRAG_THRESHOLD_BYTES = 96 * 1024
const FRAG_CHUNK_BYTES = 64 * 1024
const MAX_FRAG_REASSEMBLE_BYTES = 8 * 1024 * 1024
const MAX_PENDING_FRAGS = 32

// 帧类型前缀字节：0x01 = 明文 hello 握手（仅握手阶段允许），0x02 = AES-256-GCM 密文业务帧
export const FED_WIRE_HELLO = 0x01
const WIRE_HELLO = FED_WIRE_HELLO
const WIRE_CIPHER = 0x02

function hmacBuffer(key, text) {
  return createHmac('sha256', key).update(text, 'utf8').digest()
}

function hmacHex(key, text) {
  return hmacBuffer(key, text).toString('hex')
}

function constantTimeEqualHex(a, b) {
  const left = Buffer.from(String(a || ''), 'utf8')
  const right = Buffer.from(String(b || ''), 'utf8')
  return left.byteLength === right.byteLength && timingSafeEqual(left, right)
}

export function computeHelloProof({ secret, deviceId, nonce, ts }) {
  return hmacHex(secret, `${HELLO_PREFIX}|${HELLO_VERSION}|${deviceId}|${nonce}|${ts}`)
}

export function deriveSessionKeys({ secret, selfDeviceId, peerDeviceId, selfNonce, peerNonce }) {
  const sortedNonces = [String(selfNonce), String(peerNonce)].sort().join('|')
  const master = hmacBuffer(secret, `${SESSION_PREFIX}|${HELLO_VERSION}|${sortedNonces}`)
  return {
    txKey: hmacBuffer(master, `tx|${selfDeviceId}|${peerDeviceId}`),
    rxKey: hmacBuffer(master, `tx|${peerDeviceId}|${selfDeviceId}`),
  }
}

/** 内部明文包封装：[4B JSON 长度][JSON header][可选原始二进制 payload]，零 base64 膨胀。 */
function packEnvelope(header, binary = null) {
  const headBuf = Buffer.from(JSON.stringify(header), 'utf8')
  const payload = binary && binary.length ? (Buffer.isBuffer(binary) ? binary : Buffer.from(binary)) : null
  const out = Buffer.allocUnsafe(4 + headBuf.length + (payload ? payload.length : 0))
  out.writeUInt32BE(headBuf.length, 0)
  headBuf.copy(out, 4)
  if (payload) payload.copy(out, 4 + headBuf.length)
  return out
}

function unpackEnvelope(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) throw new Error('无效的通道帧')
  const headLen = buf.readUInt32BE(0)
  if (headLen <= 0 || 4 + headLen > buf.length) throw new Error('无效的通道帧头长度')
  const header = JSON.parse(buf.subarray(4, 4 + headLen).toString('utf8'))
  const binary = 4 + headLen < buf.length ? buf.subarray(4 + headLen) : Buffer.alloc(0)
  return { header, binary }
}

/**
 * 在底层传输（直连 WS 或 Relay 路由出的单对端虚通道）上建立 E2EE 双向通道。
 *
 * @param {object} options
 * @param {(buf: Buffer) => boolean} options.sendRaw 发送原始二进制帧
 * @param {(fn: (buf: Buffer) => void) => () => void} options.onRaw 订阅对端原始二进制帧
 * @param {(code?: number, reason?: string) => void} options.closeRaw 关闭底层传输
 * @param {string|Buffer} options.secret 同一用户共享密钥
 * @param {() => { deviceId: string, deviceName: string, version: string, urls?: object }} options.getSelfInfo
 * @param {() => Set<string>} [options.getRevoked]
 * @param {() => number} [options.now]
 * @param {string} [options.transportKind='direct'] 'direct' | 'inbound' | 'relay'
 * @param {string} [options.transportUrl='']
 */
export function createFedChannel({
  sendRaw,
  onRaw,
  closeRaw,
  secret,
  getSelfInfo,
  getRevoked = () => new Set(),
  now = () => Date.now(),
  transportKind = 'direct',
  transportUrl = '',
}) {
  const selfInfo = getSelfInfo()
  const selfNonce = randomBytes(16).toString('hex')
  const txIvPrefix = randomBytes(4)

  let ready = false
  let closed = false
  let peerInfo = null
  let peerCaps = {}
  let txKey = null
  let rxKey = null
  let txSeq = 0
  let lastRxSeq = 0
  let nextRpcId = 1
  let nextStreamId = 1
  let nextFragId = 1
  let lastSnapshot = null

  const rpcHandlers = new Map()
  const pendingRpcs = new Map()
  const pendingFrags = new Map()
  const streams = new Map()
  const snapshotListeners = new Set()
  const streamListeners = new Set()
  const closeListeners = new Set()

  let readyResolve
  let readyReject
  const readyPromise = new Promise((resolve, reject) => {
    readyResolve = resolve
    readyReject = reject
  })
  // 防止调用方不 await readyPromise 时出现 unhandledRejection
  readyPromise.catch(() => {})

  const handshakeTimer = setTimeout(() => {
    if (!ready && !closed) {
      failAndClose(new Error('多端互通握手超时'))
    }
  }, HANDSHAKE_TIMEOUT_MS)
  handshakeTimer.unref?.()

  function failAndClose(error) {
    if (closed) return
    clearTimeout(handshakeTimer)
    if (!ready) readyReject(error)
    dispose(error?.message || 'error')
    try { closeRaw(1008, error?.message || 'error') } catch { /* 已关 */ }
  }

  function dispose(reason = 'closed') {
    if (closed) return
    closed = true
    clearTimeout(handshakeTimer)
    unsubscribeRaw?.()
    if (!ready) readyReject(new Error(reason))

    for (const pending of pendingRpcs.values()) {
      clearTimeout(pending.timer)
      pending.reject(new Error(`对端连接已断开（${reason}）`))
    }
    pendingRpcs.clear()

    for (const stream of streams.values()) {
      stream._abortLocal(new Error(`对端连接已断开（${reason}）`))
    }
    streams.clear()
    pendingFrags.clear()

    for (const fn of [...closeListeners]) {
      try { fn(reason) } catch { /* 忽略清理回调错误 */ }
    }
    closeListeners.clear()
    snapshotListeners.clear()
    streamListeners.clear()
  }

  function sendEncryptedFrame(header, binary = null) {
    if (!ready || closed || !txKey) return false
    txSeq += 1
    const seq = txSeq
    const iv = Buffer.allocUnsafe(12)
    txIvPrefix.copy(iv, 0)
    iv.writeBigUInt64BE(BigInt(seq), 4)

    const headBuf = Buffer.from(JSON.stringify(header), 'utf8')
    const lenPrefix = Buffer.allocUnsafe(4)
    lenPrefix.writeUInt32BE(headBuf.length, 0)
    const payload = binary && binary.length ? (Buffer.isBuffer(binary) ? binary : Buffer.from(binary)) : null

    // 分段送入 AES-256-GCM，避免先 packEnvelope 拼整块再 Buffer.concat([update, final]) 的多重全量拷贝
    const cipher = createCipheriv('aes-256-gcm', txKey, iv)
    cipher.setAAD(Buffer.from(`${HELLO_VERSION}|${selfInfo.deviceId}|${peerInfo.deviceId}|${seq}`, 'utf8'))
    const cLen = cipher.update(lenPrefix)
    const cHead = cipher.update(headBuf)
    const cBody = payload ? cipher.update(payload) : null
    cipher.final()
    const tag = cipher.getAuthTag()

    const encLen = cLen.length + cHead.length + (cBody ? cBody.length : 0)
    const wire = Buffer.allocUnsafe(1 + 4 + 12 + 16 + encLen)
    wire[0] = WIRE_CIPHER
    wire.writeUInt32BE(seq, 1)
    iv.copy(wire, 5)
    tag.copy(wire, 17)
    cLen.copy(wire, 33)
    cHead.copy(wire, 33 + cLen.length)
    if (cBody) cBody.copy(wire, 33 + cLen.length + cHead.length)
    return sendRaw(wire)
  }

  function sendEncrypted(header, binary = null) {
    if (!ready || closed || !txKey) return false
    const payload = binary && binary.length ? (Buffer.isBuffer(binary) ? binary : Buffer.from(binary)) : null
    // 大包（如 .dspack / 长会话）在双方支持 frag 能力时按 64KB 分片，避免撞穿 Cloudflare Worker 1MiB 单帧限制与队头阻塞
    if (peerCaps.frag === 1 && payload && payload.length > FRAG_THRESHOLD_BYTES) {
      const full = packEnvelope(header, payload)
      const fid = nextFragId++
      const total = Math.ceil(full.length / FRAG_CHUNK_BYTES)
      for (let i = 0; i < total; i += 1) {
        const start = i * FRAG_CHUNK_BYTES
        const slice = full.subarray(start, Math.min(full.length, start + FRAG_CHUNK_BYTES))
        if (!sendEncryptedFrame({ t: 'frag', fid, i, n: total }, slice)) return false
      }
      return true
    }
    return sendEncryptedFrame(header, payload)
  }

  function decryptWire(buf) {
    if (!ready || !rxKey || buf.length < 33) throw new Error('密文帧格式非法')
    const seq = buf.readUInt32BE(1)
    // 严格单调递增：零额外内存即可防止重放与乱序注入
    if (seq <= lastRxSeq) throw new Error('检测到重放或乱序密文帧')
    const iv = buf.subarray(5, 17)
    const tag = buf.subarray(17, 33)
    const ciphertext = buf.subarray(33)
    const decipher = createDecipheriv('aes-256-gcm', rxKey, iv)
    decipher.setAAD(Buffer.from(`${HELLO_VERSION}|${peerInfo.deviceId}|${selfInfo.deviceId}|${seq}`, 'utf8'))
    decipher.setAuthTag(tag)
    const plain = decipher.update(ciphertext)
    decipher.final()
    lastRxSeq = seq
    return unpackEnvelope(plain)
  }

  function createMuxStream(sid) {
    let streamClosed = false
    let localEnded = false
    let remoteEnded = false
    const dataListeners = new Set()
    const metaListeners = new Set()
    const endListeners = new Set()
    const errorListeners = new Set()
    const bufferedEvents = []

    function cleanupIfBothEnded() {
      if (localEnded && remoteEnded && !streamClosed) {
        streamClosed = true
        streams.delete(sid)
      }
    }

    function dispatchOrQueue(kind, arg) {
      const target = kind === 'data' ? dataListeners
        : kind === 'meta' ? metaListeners
        : kind === 'end' ? endListeners
        : errorListeners
      if (target.size === 0 && !streamClosed) {
        bufferedEvents.push([kind, arg])
        return
      }
      for (const fn of [...target]) {
        try { fn(arg) } catch { /* 忽略回调异常 */ }
      }
    }

    function flushKind(kind, fn) {
      if (!bufferedEvents.length) return
      const rest = []
      for (const item of bufferedEvents) {
        if (item[0] === kind) {
          try { fn(item[1]) } catch { /* 忽略回调异常 */ }
        } else {
          rest.push(item)
        }
      }
      bufferedEvents.length = 0
      bufferedEvents.push(...rest)
    }

    const stream = {
      id: sid,
      sendMeta(meta) {
        if (streamClosed || closed) return false
        return sendEncrypted({ t: 's-meta', sid, meta })
      },
      /** 把响应头、小体数据与结束标记合并进单帧发送（旧对端自动退回标准多帧）。 */
      sendMetaAndEnd(meta, chunk = null) {
        if (streamClosed || closed || localEnded) return false
        const buf = chunk && chunk.length ? (Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)) : null
        if (peerCaps.sEnd === 1 && (!buf || buf.length <= STREAM_CHUNK_BYTES)) {
          localEnded = true
          const ok = sendEncrypted({ t: 's-meta', sid, meta, end: true }, buf)
          cleanupIfBothEnded()
          return ok
        }
        if (!sendEncrypted({ t: 's-meta', sid, meta })) return false
        stream.end(buf)
        return true
      },
      write(chunk) {
        if (streamClosed || closed) return false
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        if (!buf.length) return true
        if (buf.length <= STREAM_CHUNK_BYTES) {
          return sendEncrypted({ t: 's-data', sid }, buf)
        }
        for (let off = 0; off < buf.length; off += STREAM_CHUNK_BYTES) {
          const slice = buf.subarray(off, Math.min(buf.length, off + STREAM_CHUNK_BYTES))
          if (!sendEncrypted({ t: 's-data', sid }, slice)) return false
        }
        return true
      },
      end(chunk) {
        if (streamClosed || localEnded) return
        const buf = chunk && chunk.length ? (Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)) : null
        if (buf && buf.length > 0 && buf.length <= STREAM_CHUNK_BYTES && peerCaps.sEnd === 1) {
          localEnded = true
          sendEncrypted({ t: 's-data', sid, end: true }, buf)
          cleanupIfBothEnded()
          return
        }
        if (buf && buf.length) stream.write(buf)
        localEnded = true
        sendEncrypted({ t: 's-end', sid })
        cleanupIfBothEnded()
      },
      _markLocalEnded() {
        localEnded = true
        cleanupIfBothEnded()
      },
      destroy(error) {
        if (streamClosed) return
        streamClosed = true
        streams.delete(sid)
        sendEncrypted({ t: 's-err', sid, error: error instanceof Error ? error.message : String(error || 'closed') })
      },
      isClosed: () => streamClosed || closed,
      onData(fn) {
        dataListeners.add(fn)
        flushKind('data', fn)
        return () => dataListeners.delete(fn)
      },
      onMeta(fn) {
        metaListeners.add(fn)
        flushKind('meta', fn)
        return () => metaListeners.delete(fn)
      },
      onEnd(fn) {
        endListeners.add(fn)
        flushKind('end', fn)
        return () => endListeners.delete(fn)
      },
      onError(fn) {
        errorListeners.add(fn)
        flushKind('error', fn)
        return () => errorListeners.delete(fn)
      },
      _onRemoteMeta(meta) {
        if (streamClosed) return
        dispatchOrQueue('meta', meta)
      },
      _onRemoteData(buf) {
        if (streamClosed) return
        dispatchOrQueue('data', buf)
      },
      _onRemoteEnd() {
        if (streamClosed || remoteEnded) return
        remoteEnded = true
        dispatchOrQueue('end')
        cleanupIfBothEnded()
      },
      _abortLocal(error) {
        if (streamClosed) return
        streamClosed = true
        streams.delete(sid)
        dispatchOrQueue('error', error)
      },
    }
    streams.set(sid, stream)
    return stream
  }

  function handleHello(buf) {
    if (ready) {
      failAndClose(new Error('重复的握手帧'))
      return
    }
    let parsed
    try {
      parsed = JSON.parse(buf.subarray(1).toString('utf8'))
    } catch {
      failAndClose(new Error('握手帧 JSON 损坏'))
      return
    }
    if (!parsed || parsed.t !== 'hello' || parsed.v !== HELLO_VERSION) {
      failAndClose(new Error('协议版本不兼容'))
      return
    }
    const peerDeviceId = String(parsed.deviceId || '').trim().toLowerCase()
    const peerNonce = String(parsed.nonce || '').trim()
    const ts = Number(parsed.ts)
    const proof = String(parsed.proof || '').trim().toLowerCase()
    if (!DEVICE_ID_RE.test(peerDeviceId)) {
      failAndClose(new Error('对端设备 ID 非法'))
      return
    }
    if (peerDeviceId === selfInfo.deviceId.toLowerCase()) {
      failAndClose(new Error('检测到回连本机'))
      return
    }
    if (getRevoked()?.has(peerDeviceId)) {
      failAndClose(new Error('设备已被撤销'))
      return
    }
    if (!/^[0-9a-f]{16,64}$/i.test(peerNonce)) {
      failAndClose(new Error('握手 nonce 非法'))
      return
    }
    if (!Number.isFinite(ts) || Math.abs(now() - ts) > TS_WINDOW_MS) {
      failAndClose(new Error('对端时钟偏差过大'))
      return
    }
    const expected = computeHelloProof({ secret, deviceId: peerDeviceId, nonce: peerNonce, ts })
    if (!constantTimeEqualHex(expected, proof)) {
      failAndClose(new Error('用户码校验失败'))
      return
    }

    const keys = deriveSessionKeys({
      secret,
      selfDeviceId: selfInfo.deviceId.toLowerCase(),
      peerDeviceId,
      selfNonce,
      peerNonce,
    })
    txKey = keys.txKey
    rxKey = keys.rxKey
    peerCaps = parsed.caps && typeof parsed.caps === 'object' ? parsed.caps : {}
    peerInfo = {
      deviceId: peerDeviceId,
      deviceName: String(parsed.deviceName || '').slice(0, 64),
      version: String(parsed.version || '').slice(0, 40),
      urls: parsed.urls && typeof parsed.urls === 'object' ? parsed.urls : {},
      caps: peerCaps,
    }
    ready = true
    clearTimeout(handshakeTimer)
    readyResolve(peerInfo)
  }

  async function handleEncryptedMessage(header, binary) {
    const type = header?.t
    if (type === 'frag') {
      const fid = Number(header.fid)
      const idx = Number(header.i)
      const total = Number(header.n)
      if (!Number.isInteger(fid) || !Number.isInteger(idx) || !Number.isInteger(total) || total < 1 || total > 256 || idx < 0 || idx >= total) {
        failAndClose(new Error('非法的分片帧'))
        return
      }
      let bucket = pendingFrags.get(fid)
      if (!bucket) {
        if (pendingFrags.size >= MAX_PENDING_FRAGS) {
          const oldest = pendingFrags.keys().next().value
          if (oldest !== undefined) pendingFrags.delete(oldest)
        }
        bucket = { total, parts: new Array(total), count: 0, bytes: 0 }
        pendingFrags.set(fid, bucket)
      }
      if (bucket.total !== total) {
        pendingFrags.delete(fid)
        failAndClose(new Error('分片总数不一致'))
        return
      }
      if (!bucket.parts[idx]) {
        bucket.parts[idx] = binary
        bucket.count += 1
        bucket.bytes += binary.length
        if (bucket.bytes > MAX_FRAG_REASSEMBLE_BYTES) {
          pendingFrags.delete(fid)
          failAndClose(new Error('分片重组体积超限'))
          return
        }
      }
      if (bucket.count === bucket.total) {
        pendingFrags.delete(fid)
        let inner
        try {
          inner = unpackEnvelope(Buffer.concat(bucket.parts, bucket.bytes))
        } catch (error) {
          failAndClose(error)
          return
        }
        await handleEncryptedMessage(inner.header, inner.binary)
      }
      return
    }
    if (type === 'snapshot') {
      lastSnapshot = header.data
      for (const fn of [...snapshotListeners]) {
        try { fn(header.data) } catch { /* 忽略监听器异常 */ }
      }
      return
    }
    if (type === 'rpc-req') {
      const { id, method, params } = header
      const handler = rpcHandlers.get(method)
      if (!handler) {
        sendEncrypted({ t: 'rpc-res', id, ok: false, statusCode: 404, error: `未知方法：${method}` })
        return
      }
      try {
        const result = await handler(params || {}, { peer: peerInfo, binary })
        if (result && typeof result === 'object' && result.__binary !== undefined) {
          sendEncrypted({ t: 'rpc-res', id, ok: true, result: result.meta ?? {} }, result.__binary)
        } else {
          sendEncrypted({ t: 'rpc-res', id, ok: true, result: result ?? {} })
        }
      } catch (error) {
        sendEncrypted({
          t: 'rpc-res',
          id,
          ok: false,
          statusCode: Number.isInteger(error?.statusCode) ? error.statusCode : 400,
          error: error instanceof Error ? error.message : String(error),
        })
      }
      return
    }
    if (type === 'rpc-res') {
      const pending = pendingRpcs.get(header.id)
      if (!pending) return
      pendingRpcs.delete(header.id)
      clearTimeout(pending.timer)
      if (header.ok) {
        pending.resolve(binary.length ? { ...header.result, __binary: binary } : header.result)
      } else {
        const error = new Error(String(header.error || '对端执行失败'))
        if (Number.isInteger(header.statusCode)) error.statusCode = header.statusCode
        pending.reject(error)
      }
      return
    }
    if (type === 's-open') {
      const sid = String(header.sid || '')
      if (!sid || streams.has(sid)) return
      const stream = createMuxStream(sid)
      if (streamListeners.size === 0) {
        stream.destroy(new Error('对端未注册流处理器'))
        return
      }
      for (const fn of [...streamListeners]) {
        try { fn(stream, header.meta || {}) } catch (error) { stream.destroy(error) }
      }
      if (header.end) stream._onRemoteEnd()
      return
    }
    if (type === 's-meta') {
      const stream = streams.get(String(header.sid || ''))
      if (!stream) return
      stream._onRemoteMeta(header.meta || {})
      if (binary.length) stream._onRemoteData(binary)
      if (header.end) stream._onRemoteEnd()
      return
    }
    if (type === 's-data') {
      const stream = streams.get(String(header.sid || ''))
      if (!stream) return
      if (binary.length) stream._onRemoteData(binary)
      if (header.end) stream._onRemoteEnd()
      return
    }
    if (type === 's-end') {
      streams.get(String(header.sid || ''))?._onRemoteEnd()
      return
    }
    if (type === 's-err') {
      const stream = streams.get(String(header.sid || ''))
      if (stream) stream._abortLocal(new Error(String(header.error || 'stream_closed')))
    }
  }

  const unsubscribeRaw = onRaw((raw) => {
    if (closed) return
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
    if (!buf.length) return
    const wireType = buf[0]
    if (wireType === WIRE_HELLO) {
      handleHello(buf)
      return
    }
    if (wireType === WIRE_CIPHER) {
      let decoded
      try {
        decoded = decryptWire(buf)
      } catch (error) {
        failAndClose(error)
        return
      }
      void handleEncryptedMessage(decoded.header, decoded.binary)
      return
    }
    failAndClose(new Error('未知通道帧类型'))
  })

  // 立即发出本方 hello（双端并发发送，1 RTT 完成握手）
  const ts = now()
  const helloPayload = Buffer.from(JSON.stringify({
    t: 'hello',
    v: HELLO_VERSION,
    deviceId: selfInfo.deviceId.toLowerCase(),
    deviceName: selfInfo.deviceName,
    version: selfInfo.version,
    nonce: selfNonce,
    ts,
    urls: selfInfo.urls || {},
    caps: { frag: 1, sEnd: 1 },
    proof: computeHelloProof({ secret, deviceId: selfInfo.deviceId.toLowerCase(), nonce: selfNonce, ts }),
  }), 'utf8')
  const helloWire = Buffer.allocUnsafe(1 + helloPayload.length)
  helloWire[0] = WIRE_HELLO
  helloPayload.copy(helloWire, 1)
  sendRaw(helloWire)

  return {
    ready: readyPromise,
    transportKind,
    transportUrl,
    getPeerInfo: () => peerInfo,
    isReady: () => ready && !closed,
    isClosed: () => closed,
    sendSnapshot(data) {
      return sendEncrypted({ t: 'snapshot', data })
    },
    call(method, params = {}, { timeoutMs = DEFAULT_RPC_TIMEOUT_MS, binary = null } = {}) {
      if (!ready || closed) return Promise.reject(new Error('对端未连接'))
      const id = nextRpcId++
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingRpcs.delete(id)
          reject(new Error(`对端响应超时（${method}）`))
        }, timeoutMs)
        timer.unref?.()
        pendingRpcs.set(id, { resolve, reject, timer })
        if (!sendEncrypted({ t: 'rpc-req', id, method, params }, binary)) {
          clearTimeout(timer)
          pendingRpcs.delete(id)
          reject(new Error('对端连接已断开'))
        }
      })
    },
    handleRpc(method, fn) {
      rpcHandlers.set(method, fn)
      return () => rpcHandlers.delete(method)
    },
    openStream(meta = {}, { end = false } = {}) {
      if (!ready || closed) throw new Error('对端未连接')
      const sid = `${selfInfo.deviceId}:${nextStreamId++}`
      const stream = createMuxStream(sid)
      if (end && peerCaps.sEnd === 1) {
        stream._markLocalEnded()
        sendEncrypted({ t: 's-open', sid, meta, end: true })
      } else {
        sendEncrypted({ t: 's-open', sid, meta })
        if (end) stream.end()
      }
      return stream
    },
    onSnapshot(fn) {
      snapshotListeners.add(fn)
      if (lastSnapshot !== null) {
        try { fn(lastSnapshot) } catch { /* 忽略 */ }
      }
      return () => snapshotListeners.delete(fn)
    },
    onStream(fn) {
      streamListeners.add(fn)
      return () => streamListeners.delete(fn)
    },
    onClose(fn) {
      closeListeners.add(fn)
      return () => closeListeners.delete(fn)
    },
    close(reason = 'closed') {
      dispose(reason)
      try { closeRaw(1000, reason) } catch { /* 已关 */ }
    },
    _notifyRawClosed(reason = 'closed') {
      dispose(reason)
    },
  }
}
