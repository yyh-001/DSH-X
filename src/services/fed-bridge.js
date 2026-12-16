/**
 * 远端实例的本机回环透明代理（Loopback Bridge）。
 *
 * 为什么用本机 127.0.0.1 代理取代旧的 open-ticket + 跳外链：
 * 1. 对本机 Electron 外壳与内置标签页而言，远端实例就是一个普通 `http://127.0.0.1:<port>/`，
 *    `assertLocalUrl`、内置标签页、独立窗口、侧栏浏览器快捷键全部零改造无缝复用；
 * 2. 所有流量走已建立的 E2EE 加密 WS 通道多路复用，不暴露对端 dsh launchToken，也不在对端
 *    `deviceStore` 里留下临时管理员 Cookie；撤销设备时直接切断 WS 与本地端口，秒级断流；
 * 3. 同一 `(deviceId, instanceKey)` 复用固定本地端口，底层链路从 LAN 切到隧道/Relay 重连后
 *    本地端口不变，已经打开的 dsh 标签页自动恢复。
 */
import http from 'node:http'
import net from 'node:net'
import { createGzip } from 'node:zlib'

const HOP_BY_HOP_HTTP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])
const BRIDGE_AUTH_TIMEOUT_MS = 5000
const UPSTREAM_REQUEST_TIMEOUT_MS = 60_000
const HEADER_DELIM = Buffer.from('\r\n\r\n')
const COALESCE_MAX_BYTES = 64 * 1024
const GZIP_MIN_BYTES = 1024
const COMPRESSIBLE_CT_RE = /^(?:text\/(?!event-stream\b)|application\/(?:javascript|x-javascript|json|xml|xhtml\+xml|wasm)\b|image\/svg\+xml\b)/i

// 被控端到本机 dsh 实例复用 HTTP keep-alive 连接，避免加载 Web 界面时产生大量短连接握手与 TIME_WAIT
const upstreamHttpAgent = new http.Agent({ keepAlive: true, maxSockets: 64 })

function acceptsGzip(headers) {
  const raw = headers?.['accept-encoding']
  const text = Array.isArray(raw) ? raw.join(',') : String(raw || '')
  return /\bgzip\b/i.test(text)
}

function shouldBridgeGzip({ method, statusCode, clientAcceptsGzip, outHeaders }) {
  if (!clientAcceptsGzip || method === 'HEAD') return false
  if (statusCode < 200 || statusCode === 204 || statusCode === 304) return false
  if (outHeaders['content-encoding']) return false
  const ct = String(outHeaders['content-type'] || '')
  if (!COMPRESSIBLE_CT_RE.test(ct)) return false
  const cl = Number(outHeaders['content-length'])
  if (Number.isFinite(cl) && cl >= 0 && cl < GZIP_MIN_BYTES) return false
  return true
}

function appendVary(existing, token) {
  const raw = Array.isArray(existing) ? existing.join(', ') : String(existing || '')
  if (!raw) return token
  if (raw.split(',').some((p) => p.trim().toLowerCase() === token.toLowerCase())) return raw
  return `${raw}, ${token}`
}

function extractLaunchToken(instance) {
  if (typeof instance?.launchToken === 'string' && instance.launchToken.trim()) {
    return instance.launchToken.trim()
  }
  const rawUrl = String(instance?.url || '')
  if (!rawUrl) return ''
  try {
    return new URL(rawUrl).searchParams.get('token') || ''
  } catch {
    return ''
  }
}

function parseSetCookies(setCookieHeader, bucket) {
  const list = Array.isArray(setCookieHeader) ? setCookieHeader : (setCookieHeader ? [setCookieHeader] : [])
  let captured = 0
  for (const item of list) {
    const first = String(item || '').split(';')[0] || ''
    const eq = first.indexOf('=')
    if (eq <= 0) continue
    const name = first.slice(0, eq).trim()
    const value = first.slice(eq + 1).trim()
    if (!name.toLowerCase().startsWith('dsh-auth-')) continue
    if (!value) bucket.delete(name)
    else bucket.set(name, value)
    captured += 1
  }
  return captured
}

function mergeCookieHeader(clientCookie, authBucket) {
  const parts = []
  const raw = String(clientCookie || '').trim()
  if (raw) {
    for (const seg of raw.split(';')) {
      const trimmed = seg.trim()
      if (!trimmed) continue
      const eq = trimmed.indexOf('=')
      const name = eq > 0 ? trimmed.slice(0, eq).trim() : trimmed
      if (authBucket?.has(name)) continue
      parts.push(trimmed)
    }
  }
  if (authBucket) {
    for (const [name, value] of authBucket) {
      parts.push(`${name}=${value}`)
    }
  }
  return parts.join('; ')
}

function cleanHttpHeadersForMux(rawHeaders) {
  const out = {}
  for (const [rawKey, rawVal] of Object.entries(rawHeaders || {})) {
    if (rawVal === undefined) continue
    const key = rawKey.toLowerCase()
    if (HOP_BY_HOP_HTTP.has(key) || key === 'host' || key === 'origin' || key === 'referer') continue
    out[key] = rawVal
  }
  return out
}

function rewriteLocationHeader(location, upstreamHost, upstreamPort, localPort) {
  const text = String(location || '')
  if (!text) return text
  try {
    const parsed = new URL(text)
    const matchHost = parsed.hostname === upstreamHost || parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost'
    if (matchHost && Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80)) === upstreamPort) {
      parsed.protocol = 'http:'
      parsed.hostname = '127.0.0.1'
      parsed.port = String(localPort)
      return parsed.href
    }
  } catch { /* 相对路径直接原样返回 */ }
  return text
}

/** 服务端侧（被控端）：自动桥接本机 dsh 实例的 `dsh-auth-*` Cookie，不把 launchToken 传到对端。 */
export function createUpstreamAuthCache() {
  /** @type {Map<string, Map<string, string>>} cacheKey -> cookieMap */
  const cache = new Map()
  const inflight = new Map()

  async function ensureAuthCookies(instance, { force = false } = {}) {
    const token = extractLaunchToken(instance)
    if (!token) return null
    const host = instance.upstreamHost || '127.0.0.1'
    const port = Number(instance.port)
    const cacheKey = `${instance.key || ''}|${host}:${port}|${token}`
    const existing = cache.get(cacheKey)
    if (!force && existing && existing.size > 0) return existing
    if (!force && inflight.has(cacheKey)) return inflight.get(cacheKey)

    const task = new Promise((resolve) => {
      const req = http.request({
        hostname: host,
        port,
        method: 'GET',
        path: `/?token=${encodeURIComponent(token)}`,
        agent: upstreamHttpAgent,
        headers: { host: `${host}:${port}`, 'accept-encoding': 'identity' },
        timeout: BRIDGE_AUTH_TIMEOUT_MS,
      }, (res) => {
        res.resume()
        let bucket = cache.get(cacheKey)
        if (!bucket) {
          bucket = new Map()
          cache.set(cacheKey, bucket)
        }
        if (force) bucket.clear()
        parseSetCookies(res.headers['set-cookie'], bucket)
        res.once('end', () => resolve(bucket))
        res.once('close', () => resolve(bucket))
      })
      req.on('timeout', () => {
        req.destroy()
        resolve(cache.get(cacheKey) || null)
      })
      req.on('error', () => {
        resolve(cache.get(cacheKey) || null)
      })
      req.end()
    }).finally(() => {
      if (inflight.get(cacheKey) === task) inflight.delete(cacheKey)
    })
    inflight.set(cacheKey, task)
    return task
  }

  return {
    ensureAuthCookies,
    clear: () => cache.clear(),
  }
}

/**
 * 服务端侧（被控端）：处理对端通过 E2EE 通道发来的实例代理流（HTTP + WebSocket 升级）。
 */
export async function handleInstanceBridgeStream(stream, meta, { resolveInstance, authCache }) {
  const kind = String(meta?.kind || '')
  const instanceKey = String(meta?.instanceKey || '')
  const instance = await Promise.resolve(resolveInstance?.(instanceKey))

  if (!instance || !Number.isInteger(Number(instance.port)) || Number(instance.port) <= 0) {
    if (kind === 'ws') {
      stream.sendMeta({ ok: false, statusCode: 503, error: '远端实例未运行' })
      stream.end()
    } else {
      stream.sendMeta({
        statusCode: 503,
        headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
      })
      stream.end(Buffer.from('远端实例未运行，请先启动后再刷新。', 'utf8'))
    }
    return
  }

  const upstreamHost = instance.upstreamHost || '127.0.0.1'
  const upstreamPort = Number(instance.port)
  const authCookies = await authCache.ensureAuthCookies(instance)

  if (kind === 'http') {
    const method = String(meta.method || 'GET').toUpperCase()
    const path = String(meta.path || '/').startsWith('/') ? String(meta.path) : `/${String(meta.path || '')}`
    const headers = cleanHttpHeadersForMux(meta.headers)
    const clientAcceptsGzip = acceptsGzip(headers)
    headers.host = `${upstreamHost}:${upstreamPort}`
    headers.origin = `http://${upstreamHost}:${upstreamPort}`
    const cookie = mergeCookieHeader(headers.cookie, authCookies)
    if (cookie) headers.cookie = cookie
    else delete headers.cookie

    let responded = false
    const upReq = http.request({
      hostname: upstreamHost,
      port: upstreamPort,
      method,
      path,
      agent: upstreamHttpAgent,
      headers,
    }, (upRes) => {
      responded = true
      const statusCode = upRes.statusCode || 502
      const outHeaders = {}
      for (const [rawKey, rawVal] of Object.entries(upRes.headers || {})) {
        if (rawVal === undefined) continue
        const key = rawKey.toLowerCase()
        if (HOP_BY_HOP_HTTP.has(key)) continue
        outHeaders[key] = rawVal
      }
      // 顺手更新桥接缓存，保持 dsh 会话续期
      if (upRes.headers['set-cookie'] && authCookies) {
        parseSetCookies(upRes.headers['set-cookie'], authCookies)
      }

      const canGzip = shouldBridgeGzip({ method, statusCode, clientAcceptsGzip, outHeaders })
      if (canGzip) {
        outHeaders['content-encoding'] = 'gzip'
        outHeaders.vary = appendVary(outHeaders.vary, 'Accept-Encoding')
        delete outHeaders['content-length']
      }
      const respMeta = {
        statusCode,
        headers: outHeaders,
        upstreamHost,
        upstreamPort,
      }

      const knownLen = outHeaders['content-length'] !== undefined ? Number(outHeaders['content-length']) : NaN
      const isNoBody = method === 'HEAD' || statusCode === 204 || statusCode === 304 || knownLen === 0
      if (isNoBody && typeof stream.sendMetaAndEnd === 'function') {
        upRes.resume()
        if (!stream.isClosed()) stream.sendMetaAndEnd(respMeta)
        return
      }

      // 已知体积 ≤ 64KB 的小响应（且非流式压缩/SSE）合并进单帧发送，省去 2 次加密与中转帧
      const isEventStream = /^text\/event-stream\b/i.test(String(outHeaders['content-type'] || ''))
      if (!canGzip && !isEventStream && Number.isFinite(knownLen) && knownLen > 0 && knownLen <= COALESCE_MAX_BYTES && typeof stream.sendMetaAndEnd === 'function') {
        const parts = []
        upRes.on('data', (chunk) => parts.push(chunk))
        upRes.on('end', () => {
          if (!stream.isClosed()) stream.sendMetaAndEnd(respMeta, Buffer.concat(parts))
        })
        upRes.on('error', (err) => stream.destroy(err))
        return
      }

      stream.sendMeta(respMeta)
      if (canGzip) {
        const gz = createGzip({ level: 3 })
        upRes.pipe(gz)
        gz.on('data', (chunk) => {
          if (!stream.isClosed()) stream.write(chunk)
        })
        gz.on('end', () => {
          if (!stream.isClosed()) stream.end()
        })
        gz.on('error', (err) => stream.destroy(err))
        upRes.on('error', (err) => {
          gz.destroy(err)
          stream.destroy(err)
        })
        return
      }

      upRes.on('data', (chunk) => {
        if (!stream.isClosed()) stream.write(chunk)
      })
      upRes.on('end', () => {
        if (!stream.isClosed()) stream.end()
      })
      upRes.on('error', (err) => {
        stream.destroy(err)
      })
    })

    upReq.setTimeout(UPSTREAM_REQUEST_TIMEOUT_MS, () => {
      upReq.destroy(new Error('上游实例响应超时'))
    })
    upReq.on('error', (error) => {
      if (!responded && !stream.isClosed()) {
        stream.sendMeta({
          statusCode: 502,
          headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
        })
        stream.end(Buffer.from(`连接远端实例失败：${error?.message || error}`, 'utf8'))
      } else {
        stream.destroy(error)
      }
    })

    stream.onData((chunk) => {
      if (!upReq.destroyed) upReq.write(chunk)
    })
    stream.onEnd(() => {
      if (!upReq.destroyed) upReq.end()
    })
    stream.onError(() => {
      if (!upReq.destroyed) upReq.destroy()
    })
    return
  }

  if (kind === 'ws') {
    const path = String(meta.path || '/').startsWith('/') ? String(meta.path) : `/${String(meta.path || '')}`
    const rawHeaders = meta.headers && typeof meta.headers === 'object' ? meta.headers : {}
    const upSocket = net.connect({ host: upstreamHost, port: upstreamPort })
    upSocket.setNoDelay?.(true)

    let handshakeDone = false
    let headBuf = Buffer.alloc(0)

    const lines = [`GET ${path} HTTP/1.1`]
    const skip = new Set(['host', 'origin', 'cookie'])
    for (const [rawKey, rawVal] of Object.entries(rawHeaders)) {
      if (rawVal === undefined) continue
      const key = rawKey.toLowerCase()
      if (skip.has(key)) continue
      const val = Array.isArray(rawVal) ? rawVal.join(', ') : String(rawVal)
      lines.push(`${rawKey}: ${val}`)
    }
    lines.push(`Host: ${upstreamHost}:${upstreamPort}`)
    lines.push(`Origin: http://${upstreamHost}:${upstreamPort}`)
    const cookie = mergeCookieHeader(rawHeaders.cookie, authCookies)
    if (cookie) lines.push(`Cookie: ${cookie}`)
    lines.push('', '')

    upSocket.once('connect', () => {
      upSocket.write(lines.join('\r\n'))
    })

    upSocket.on('data', (chunk) => {
      if (stream.isClosed()) {
        upSocket.destroy()
        return
      }
      if (handshakeDone) {
        stream.write(chunk)
        return
      }
      headBuf = headBuf.length ? Buffer.concat([headBuf, chunk]) : Buffer.from(chunk)
      const split = headBuf.indexOf(HEADER_DELIM)
      if (split === -1) {
        if (headBuf.length > 64 * 1024) {
          stream.sendMeta({ ok: false, statusCode: 502, error: '上游升级头过大' })
          stream.end()
          upSocket.destroy()
        }
        return
      }
      handshakeDone = true
      const rawResponseHead = headBuf.subarray(0, split + 4).toString('latin1')
      const remainder = headBuf.subarray(split + 4)
      headBuf = Buffer.alloc(0)
      const statusMatch = /^HTTP\/1\.[01]\s+(\d{3})/i.exec(rawResponseHead)
      const statusCode = statusMatch ? Number(statusMatch[1]) : 502
      if (statusCode !== 101) {
        stream.sendMeta({ ok: false, statusCode, error: `上游拒绝升级（HTTP ${statusCode}）` })
        stream.end()
        upSocket.destroy()
        return
      }
      stream.sendMeta({ ok: true, statusCode: 101, responseHead: rawResponseHead })
      if (remainder.length) stream.write(remainder)
    })

    upSocket.on('end', () => {
      if (!stream.isClosed()) stream.end()
    })
    upSocket.on('close', () => {
      if (!handshakeDone && !stream.isClosed()) {
        stream.sendMeta({ ok: false, statusCode: 502, error: '上游实例连接关闭' })
        stream.end()
      } else if (!stream.isClosed()) {
        stream.end()
      }
    })
    upSocket.on('error', (error) => {
      if (!handshakeDone && !stream.isClosed()) {
        stream.sendMeta({ ok: false, statusCode: 502, error: error?.message || '上游连接失败' })
        stream.end()
      } else {
        stream.destroy(error)
      }
    })

    stream.onData((chunk) => {
      if (!upSocket.destroyed) upSocket.write(chunk)
    })
    stream.onEnd(() => {
      if (!upSocket.destroyed) upSocket.end()
    })
    stream.onError(() => {
      if (!upSocket.destroyed) upSocket.destroy()
    })
    return
  }

  stream.destroy(new Error(`未知代理流类型：${kind}`))
}

/**
 * 客户端侧（本机）：管理所有远端实例对应的 `127.0.0.1:<localPort>` 本地回环代理。
 */
export function createLocalBridgeManager({ getChannel }) {
  /** @type {Map<string, { deviceId: string, instanceKey: string, port: number, server: http.Server, sockets: Set<net.Socket> }>} */
  const bridges = new Map()

  function bridgeKey(deviceId, instanceKey) {
    return `${String(deviceId || '').toLowerCase()}|${String(instanceKey || '')}`
  }

  async function ensureBridge(deviceId, instanceKey) {
    const id = String(deviceId || '').toLowerCase()
    const key = String(instanceKey || '').trim()
    if (!id || !key) throw new Error('缺少设备或实例标识')
    const mapKey = bridgeKey(id, key)
    const existing = bridges.get(mapKey)
    if (existing) {
      return { port: existing.port, url: `http://127.0.0.1:${existing.port}/` }
    }

    const sockets = new Set()
    const server = http.createServer((req, res) => {
      const channel = getChannel(id)
      if (!channel || !channel.isReady()) {
        res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
        res.end('对端设备当前离线，连接恢复后刷新页面即可继续使用。')
        return
      }
      const reqMethod = String(req.method || 'GET').toUpperCase()
      const hasBody = Boolean(
        (req.headers['content-length'] && Number(req.headers['content-length']) > 0)
        || req.headers['transfer-encoding'],
      )
      const bodyless = !hasBody && (reqMethod === 'GET' || reqMethod === 'HEAD' || reqMethod === 'DELETE' || reqMethod === 'OPTIONS')
      let stream
      try {
        stream = channel.openStream({
          kind: 'http',
          instanceKey: key,
          method: reqMethod,
          path: req.url || '/',
          headers: cleanHttpHeadersForMux(req.headers),
        }, { end: bodyless })
      } catch (error) {
        res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
        res.end(`打开远端通道失败：${error?.message || error}`)
        return
      }

      const localPort = server.address()?.port || 0
      stream.onMeta((meta) => {
        if (res.headersSent || res.writableEnded) return
        const headers = { ...(meta?.headers || {}) }
        if (headers.location && meta?.upstreamPort) {
          headers.location = rewriteLocationHeader(headers.location, meta.upstreamHost || '127.0.0.1', meta.upstreamPort, localPort)
        }
        res.writeHead(Number(meta?.statusCode) || 502, headers)
      })
      stream.onData((chunk) => {
        if (!res.writableEnded) res.write(chunk)
      })
      stream.onEnd(() => {
        if (!res.writableEnded) res.end()
      })
      stream.onError((error) => {
        if (!res.headersSent && !res.writableEnded) {
          res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
          res.end(`远端连接中断：${error?.message || error}`)
        } else if (!res.writableEnded) {
          res.destroy()
        }
      })

      if (bodyless) {
        req.resume()
      } else {
        req.on('data', (chunk) => {
          if (!stream.isClosed()) stream.write(chunk)
        })
        req.on('end', () => {
          if (!stream.isClosed()) stream.end()
        })
      }
      req.on('error', (error) => {
        stream.destroy(error)
      })
      res.on('close', () => {
        if (!res.writableEnded && !stream.isClosed()) stream.destroy(new Error('client_aborted'))
      })
    })

    server.on('connection', (socket) => {
      sockets.add(socket)
      socket.once('close', () => sockets.delete(socket))
    })

    server.on('upgrade', (req, socket, head) => {
      sockets.add(socket)
      socket.once('close', () => sockets.delete(socket))
      socket.setNoDelay?.(true)

      const channel = getChannel(id)
      if (!channel || !channel.isReady()) {
        socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n')
        return
      }

      let stream
      try {
        stream = channel.openStream({
          kind: 'ws',
          instanceKey: key,
          path: req.url || '/',
          headers: req.headers,
        })
      } catch {
        socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n')
        return
      }

      let upgraded = false
      stream.onMeta((meta) => {
        if (socket.destroyed) {
          stream.destroy(new Error('client_socket_closed'))
          return
        }
        if (!meta?.ok || !meta.responseHead) {
          const code = Number(meta?.statusCode) || 502
          socket.end(`HTTP/1.1 ${code} Bad Gateway\r\nConnection: close\r\n\r\n`)
          stream.destroy(new Error(meta?.error || 'upgrade_failed'))
          return
        }
        upgraded = true
        socket.write(meta.responseHead, 'latin1')
        if (head && head.length) stream.write(head)
      })
      stream.onData((chunk) => {
        if (!socket.destroyed) socket.write(chunk)
      })
      stream.onEnd(() => {
        if (!socket.destroyed) socket.end()
      })
      stream.onError(() => {
        if (!upgraded && !socket.destroyed) {
          socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n')
        } else if (!socket.destroyed) {
          socket.destroy()
        }
      })

      socket.on('data', (chunk) => {
        if (upgraded && !stream.isClosed()) stream.write(chunk)
      })
      socket.on('end', () => {
        if (!stream.isClosed()) stream.end()
      })
      socket.on('error', (error) => {
        stream.destroy(error)
      })
      socket.on('close', () => {
        if (!stream.isClosed()) stream.destroy(new Error('client_socket_closed'))
      })
    })

    const port = await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject)
        resolve(server.address().port)
      })
    })

    bridges.set(mapKey, { deviceId: id, instanceKey: key, port, server, sockets })
    return { port, url: `http://127.0.0.1:${port}/` }
  }

  function closeEntry(mapKey) {
    const entry = bridges.get(mapKey)
    if (!entry) return
    bridges.delete(mapKey)
    for (const sock of entry.sockets) {
      try { sock.destroy() } catch { /* 已关 */ }
    }
    entry.sockets.clear()
    try { entry.server.close() } catch { /* 已关 */ }
  }

  function closeDevice(deviceId) {
    const prefix = `${String(deviceId || '').toLowerCase()}|`
    for (const mapKey of [...bridges.keys()]) {
      if (mapKey.startsWith(prefix)) closeEntry(mapKey)
    }
  }

  function closeAll() {
    for (const mapKey of [...bridges.keys()]) closeEntry(mapKey)
  }

  return {
    ensureBridge,
    closeDevice,
    closeAll,
    list: () => [...bridges.values()].map(({ deviceId, instanceKey, port }) => ({
      deviceId,
      instanceKey,
      port,
      url: `http://127.0.0.1:${port}/`,
    })),
  }
}
