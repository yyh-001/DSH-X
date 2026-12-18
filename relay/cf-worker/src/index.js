/**
 * DSH-X 多端互通 Cloudflare Worker + Durable Objects（WebSocket Hibernation）盲转发中转。
 *
 * 认证与安全模型：
 * 1. GitHub OAuth（`/auth/github/start` & `/auth/github/callback`）：
 *    - 仅请求最小 `read:user` 权限获取公开 `id / login`，不保存 GitHub access_token；
 *    - 验证通过后用 `RELAY_MASTER_SECRET` 签发无状态个人令牌（强制按 GitHub 用户 ID 锁死唯一房间
 *      与最大设备数），并回调本机 `127.0.0.1` 写回 DSH-X；
 * 2. 真端到端加密（E2EE）：
 *    - Relay 既不生成也不接触用户的 32 字节加密根密钥；
 *    - 房间内只负责按 deviceId 盲转发密文帧（`fwd`）与新设备 X25519 临时公钥审批信令（`pair-*`）；
 * 3. 防白嫖：
 *    - SQLite Durable Objects + WebSocket Hibernation（空挂 0 时长计费，Free 计划可用）；
 *    - 支持 `MIN_GITHUB_ACCOUNT_DAYS` 拦截全新小号、`REVOKED_UIDS` 秒封单人、以及每台设备每分钟帧数/流量硬限速。
 */

const ROOM_PATH_RE = /^\/room\/([0-9a-f]{16,64})$/i
const DEVICE_ID_RE = /^fdev_[0-9a-f]{12}$/i
const DEFAULT_MAX_ROOM_PEERS = 8
const MAX_FRAME_BYTES = 1024 * 1024
const BIN_FWD = 0x01
const RATE_WINDOW_MS = 60_000
const DEFAULT_MAX_MSGS_PER_MIN = 2400
const DEFAULT_MAX_BYTES_PER_MIN = 24 * 1024 * 1024
const OAUTH_STATE_TTL_MS = 5 * 60_000
const DEFAULT_TOKEN_DAYS = 90
const TEXT_ENCODER = new TextEncoder()
const TEXT_DECODER = new TextDecoder()

function bytesToHex(buf) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

function base64UrlEncodeText(text) {
  const bytes = new TextEncoder().encode(String(text))
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function base64UrlDecodeText(input) {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(input.length / 4) * 4, '=')
  const raw = atob(padded)
  const bytes = Uint8Array.from(raw, (c) => c.charCodeAt(0))
  return new TextDecoder().decode(bytes)
}

async function hmacHex(secret, text) {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(String(secret)),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(text))
  return bytesToHex(sig)
}

async function hmacHex32(secret, text) {
  return (await hmacHex(secret, text)).slice(0, 32)
}

function safeEqual(a, b) {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

function isAllowedLoopbackCallback(raw) {
  try {
    const parsed = new URL(String(raw || ''))
    if (parsed.protocol !== 'http:') return false
    if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') return false
    if (parsed.pathname !== '/api/federation/oauth/callback') return false
    return true
  } catch {
    return false
  }
}

async function signOAuthState(payload, secret) {
  const encoded = base64UrlEncodeText(JSON.stringify(payload))
  const sig = await hmacHex32(secret, `dshx-oauth-state|1|${encoded}`)
  return `${encoded}.${sig}`
}

async function verifyOAuthState(raw, secret) {
  const parts = String(raw || '').split('.')
  if (parts.length !== 2) return null
  const [encoded, sig] = parts
  if (!encoded || !/^[0-9a-f]{32}$/i.test(sig)) return null
  const expected = await hmacHex32(secret, `dshx-oauth-state|1|${encoded}`)
  if (!safeEqual(expected, sig.toLowerCase())) return null
  let parsed
  try { parsed = JSON.parse(base64UrlDecodeText(encoded)) } catch { return null }
  if (!parsed || !Number.isFinite(parsed.ts) || Date.now() - parsed.ts > OAUTH_STATE_TTL_MS) return null
  if (!isAllowedLoopbackCallback(parsed.cb)) return null
  return parsed
}

async function issueMasterToken({ secret, uid, login = '', days = DEFAULT_TOKEN_DAYS, maxDevices = DEFAULT_MAX_ROOM_PEERS }) {
  const exp = Math.floor(Date.now() / 1000) + Math.max(3600, Math.round(days * 86400))
  const encoded = base64UrlEncodeText(JSON.stringify({
    u: String(uid).toLowerCase(),
    ...(login ? { l: String(login).slice(0, 48) } : {}),
    e: exp,
    m: Math.max(2, Math.min(32, maxDevices)),
  }))
  const sig = await hmacHex32(secret, `dshx-relay-token|v1|${encoded}`)
  return `v1.${encoded}.${sig}`
}

async function verifyMasterToken(token, env) {
  const parts = String(token || '').trim().split('.')
  if (parts.length !== 3 || parts[0] !== 'v1') return null
  const [, encoded, sig] = parts
  if (!encoded || !/^[0-9a-f]{32}$/i.test(sig)) return null
  const expected = await hmacHex32(env.RELAY_MASTER_SECRET, `dshx-relay-token|v1|${encoded}`)
  if (!safeEqual(expected, sig.toLowerCase())) return null
  let payload
  try { payload = JSON.parse(base64UrlDecodeText(encoded)) } catch { return null }
  const uid = String(payload?.u || '').trim().toLowerCase()
  const exp = Number(payload?.e || 0)
  const maxDevices = Math.max(2, Math.min(32, Number(payload?.m || DEFAULT_MAX_ROOM_PEERS)))
  if (!uid || !Number.isFinite(exp) || Math.floor(Date.now() / 1000) > exp) return null
  const revoked = new Set(String(env.REVOKED_UIDS || '').split(/[\s,;]+/).map((s) => s.trim().toLowerCase()).filter(Boolean))
  if (revoked.has(uid)) return null
  const boundRoomId = await hmacHex32(env.RELAY_MASTER_SECRET, `dshx-relay-bound-room|${uid}`)
  return { uid, login: String(payload?.l || ''), maxDevices, boundRoomId }
}

function htmlError(status, title, detail) {
  const esc = (s) => String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
  return new Response(
    `<!doctype html><meta charset="utf-8"><title>${esc(title)}</title>`
    + `<body style="font-family:system-ui,sans-serif;max-width:460px;margin:64px auto;padding:0 20px;line-height:1.6">`
    + `<h2>${esc(title)}</h2><p>${esc(detail)}</p></body>`,
    { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } },
  )
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url)

    if (url.pathname === '/health' && request.method === 'GET') {
      return Response.json({
        ok: true,
        mode: 'cf-do-hibernation',
        githubOAuth: Boolean(env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET && env.RELAY_MASTER_SECRET),
      })
    }

    // 1. GitHub OAuth 入口：校验本机回调地址后重定向到 GitHub 授权页
    if (url.pathname === '/auth/github/start' && request.method === 'GET') {
      if (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET || !env.RELAY_MASTER_SECRET) {
        return htmlError(503, '中转未配置 GitHub 登录', '请联系管理员在 Cloudflare Worker 中配置 GITHUB_CLIENT_ID / GITHUB_CLIENT_SECRET / RELAY_MASTER_SECRET。')
      }
      const cb = url.searchParams.get('callback') || ''
      const clientState = (url.searchParams.get('state') || '').trim()
      if (!isAllowedLoopbackCallback(cb) || !/^[0-9a-f]{16,64}$/i.test(clientState)) {
        return htmlError(400, '登录参数无效', '请回到 DSH-X 重新发起 GitHub 登录。')
      }
      const signedState = await signOAuthState({ cb, cs: clientState, ts: Date.now() }, env.RELAY_MASTER_SECRET)
      const ghUrl = new URL('https://github.com/login/oauth/authorize')
      ghUrl.searchParams.set('client_id', String(env.GITHUB_CLIENT_ID))
      ghUrl.searchParams.set('redirect_uri', `${url.origin}/auth/github/callback`)
      ghUrl.searchParams.set('scope', 'read:user')
      ghUrl.searchParams.set('state', signedState)
      return Response.redirect(ghUrl.href, 302)
    }

    // 2. GitHub OAuth 回调：换取公开 user id/login，签发无状态中转令牌后跳回本机 DSH-X
    if (url.pathname === '/auth/github/callback' && request.method === 'GET') {
      if (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET || !env.RELAY_MASTER_SECRET) {
        return htmlError(503, '中转未配置 GitHub 登录', '缺少必要的 OAuth 环境变量。')
      }
      const code = (url.searchParams.get('code') || '').trim()
      const stateRaw = (url.searchParams.get('state') || '').trim()
      const st = await verifyOAuthState(stateRaw, env.RELAY_MASTER_SECRET)
      if (!st || !code) {
        return htmlError(400, '登录已过期或参数无效', '请回到 DSH-X 重新点击「使用 GitHub 登录」。')
      }

      const tokenRes = await fetch('https://github.com/login/oauth/access_token', {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          'user-agent': 'dsh-x-fed-relay',
        },
        body: JSON.stringify({
          client_id: String(env.GITHUB_CLIENT_ID),
          client_secret: String(env.GITHUB_CLIENT_SECRET),
          code,
          redirect_uri: `${url.origin}/auth/github/callback`,
        }),
      })
      const tokenJson = await tokenRes.json().catch(() => ({}))
      const accessToken = String(tokenJson?.access_token || '').trim()
      if (!accessToken) {
        return htmlError(401, 'GitHub 授权失败', String(tokenJson?.error_description || tokenJson?.error || '未能换取授权凭证'))
      }

      const userRes = await fetch('https://api.github.com/user', {
        headers: {
          authorization: `Bearer ${accessToken}`,
          accept: 'application/vnd.github+json',
          'user-agent': 'dsh-x-fed-relay',
        },
      })
      if (!userRes.ok) {
        return htmlError(502, '读取 GitHub 用户信息失败', `GitHub 返回 HTTP ${userRes.status}`)
      }
      const ghUser = await userRes.json().catch(() => ({}))
      const ghId = String(ghUser?.id || '').trim()
      const ghLogin = String(ghUser?.login || '').trim()
      if (!ghId || !ghLogin) {
        return htmlError(502, 'GitHub 用户信息不完整', '未能识别 GitHub 账号 ID。')
      }

      // 可选防新号白嫖：账号注册天数低于阈值时拒绝
      const minDays = Number(env.MIN_GITHUB_ACCOUNT_DAYS || 0)
      if (minDays > 0 && ghUser?.created_at) {
        const ageDays = (Date.now() - Date.parse(ghUser.created_at)) / 86_400_000
        if (Number.isFinite(ageDays) && ageDays < minDays) {
          return htmlError(403, '暂不支持新注册账号', `为防止公共中转被滥用，需要注册满 ${minDays} 天的 GitHub 账号。`)
        }
      }

      const uid = `gh:${ghId}`
      const revoked = new Set(String(env.REVOKED_UIDS || '').split(/[\s,;]+/).map((s) => s.trim().toLowerCase()).filter(Boolean))
      if (revoked.has(uid) || revoked.has(ghLogin.toLowerCase())) {
        return htmlError(403, '该账号已被停用中转服务', '如有疑问请联系中转管理员。')
      }

      const maxDevices = Number(env.MAX_ROOM_PEERS || DEFAULT_MAX_ROOM_PEERS)
      const tokenDays = Number(env.TOKEN_TTL_DAYS || DEFAULT_TOKEN_DAYS)
      const relayToken = await issueMasterToken({
        secret: env.RELAY_MASTER_SECRET,
        uid,
        login: ghLogin,
        days: tokenDays,
        maxDevices,
      })
      // 为同一 GitHub 账号派生稳定的 32 字节通信密钥，让多台设备登录后无需口令或审批即可自动加密互通
      const fedSecret = await hmacHex(env.RELAY_MASTER_SECRET, `dshx-fed-user-key|v1|${uid}`)

      const target = new URL(st.cb)
      target.searchParams.set('state', st.cs)
      target.searchParams.set('token', relayToken)
      target.searchParams.set('uid', uid)
      target.searchParams.set('login', ghLogin)
      target.searchParams.set('secret', fedSecret)
      if (ghUser?.name) target.searchParams.set('name', String(ghUser.name).slice(0, 64))
      return Response.redirect(target.href, 302)
    }

    // 3. WebSocket 房间路由
    const match = ROOM_PATH_RE.exec(url.pathname)
    if (!match) {
      return Response.json({ ok: false, error: 'not_found' }, { status: 404 })
    }
    let roomId = match[1].toLowerCase()
    let maxPeers = Number(env.MAX_ROOM_PEERS || DEFAULT_MAX_ROOM_PEERS)
    const provided = (url.searchParams.get('invite') || '').trim()

    if (env.RELAY_MASTER_SECRET) {
      const verified = await verifyMasterToken(provided, env)
      if (!verified) return Response.json({ ok: false, error: 'forbidden' }, { status: 403 })
      roomId = verified.boundRoomId
      maxPeers = Math.min(maxPeers, verified.maxDevices)
    } else if (env.INVITE_CODE) {
      if (provided !== String(env.INVITE_CODE).trim()) {
        return Response.json({ ok: false, error: 'forbidden' }, { status: 403 })
      }
    }

    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
      return Response.json({ ok: false, error: 'upgrade_required' }, { status: 426 })
    }
    const stub = env.FED_ROOM.get(env.FED_ROOM.idFromName(roomId))
    const forwarded = new Request(request, {
      headers: new Headers([
        ...request.headers.entries(),
        ['x-fed-max-peers', String(maxPeers)],
      ]),
    })
    return stub.fetch(forwarded)
  },
}

export class FedRoom {
  constructor(ctx, env) {
    this.ctx = ctx
    this.env = env
    /** @type {WeakMap<WebSocket, { winStart: number, winMsgs: number, winBytes: number }>} 内存热路径限流表，避免每帧写 serializeAttachment */
    this.rates = new WeakMap()
    /** @type {WeakMap<WebSocket, { deviceId: string, ready: boolean, name: string, maxPeers: number }>} */
    this.metaCache = new WeakMap()
    /** @type {Map<string, WebSocket> | null} 休眠唤醒后按需重建的 O(1) 设备路由表 */
    this.byDevice = null
  }

  getMeta(ws) {
    let meta = this.metaCache.get(ws)
    if (!meta) {
      meta = ws.deserializeAttachment() || { deviceId: '', ready: false, name: '', maxPeers: DEFAULT_MAX_ROOM_PEERS }
      this.metaCache.set(ws, meta)
    }
    return meta
  }

  ensureDeviceIndex() {
    if (this.byDevice) return this.byDevice
    const map = new Map()
    for (const sock of this.ctx.getWebSockets()) {
      const meta = this.getMeta(sock)
      if (meta?.deviceId) map.set(meta.deviceId, sock)
    }
    this.byDevice = map
    return map
  }

  checkRateLimit(ws, byteSize) {
    const nowMs = Date.now()
    let rate = this.rates.get(ws)
    if (!rate || nowMs - rate.winStart >= RATE_WINDOW_MS) {
      rate = { winStart: nowMs, winMsgs: 0, winBytes: 0 }
      this.rates.set(ws, rate)
    }
    rate.winMsgs += 1
    rate.winBytes += byteSize
    const maxMsgs = Number(this.env.MAX_MSGS_PER_MIN || DEFAULT_MAX_MSGS_PER_MIN)
    const maxBytes = Number(this.env.MAX_BYTES_PER_MIN || DEFAULT_MAX_BYTES_PER_MIN)
    return rate.winMsgs <= maxMsgs && rate.winBytes <= maxBytes
  }

  async fetch(request) {
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('Upgrade Required', { status: 426 })
    }
    const maxPeers = Math.max(2, Math.min(32, Number(request.headers.get('x-fed-max-peers') || DEFAULT_MAX_ROOM_PEERS)))
    const pair = new WebSocketPair()
    const [client, server] = Object.values(pair)
    this.ctx.acceptWebSocket(server)
    // cid 标记这一条 WebSocket 连接；同设备重连替换旧连接后，旧连接迟到关闭触发的 left 带着旧 cid，
    // 客户端可以据此忽略，避免把刚刚在线的新连接误判为离线。
    const meta = { deviceId: '', ready: false, name: '', maxPeers, cid: bytesToHex(crypto.getRandomValues(new Uint8Array(8))) }
    server.serializeAttachment(meta)
    this.metaCache.set(server, meta)
    return new Response(null, { status: 101, webSocket: client })
  }

  async webSocketMessage(ws, message) {
    const isBinary = message instanceof ArrayBuffer || ArrayBuffer.isView(message)
    const msgSize = isBinary ? message.byteLength : (typeof message === 'string' ? message.length : -1)
    if (msgSize < 0 || msgSize > MAX_FRAME_BYTES) {
      ws.close(1009, 'frame_too_large')
      return
    }
    if (!this.checkRateLimit(ws, msgSize)) {
      ws.close(1008, 'rate_limited')
      return
    }

    const att = this.getMeta(ws)

    // 原生二进制直通转发帧：[0x01][1B toIdLen][toId ASCII][E2EE 密文]，零 JSON / 零 Base64
    if (isBinary) {
      if (!att.deviceId) return
      const bytes = message instanceof ArrayBuffer
        ? new Uint8Array(message)
        : new Uint8Array(message.buffer, message.byteOffset, message.byteLength)
      if (bytes.length < 3 || bytes[0] !== BIN_FWD) return
      const idLen = bytes[1]
      if (idLen <= 0 || idLen > 64 || 2 + idLen > bytes.length) return
      const to = TEXT_DECODER.decode(bytes.subarray(2, 2 + idLen)).toLowerCase()
      const target = this.ensureDeviceIndex().get(to)
      if (!target || target === ws) return
      const fromBytes = TEXT_ENCODER.encode(att.deviceId)
      const payload = bytes.subarray(2 + idLen)
      const out = new Uint8Array(2 + fromBytes.length + payload.length)
      out[0] = BIN_FWD
      out[1] = fromBytes.length
      out.set(fromBytes, 2)
      out.set(payload, 2 + fromBytes.length)
      try { target.send(out) } catch { /* ignore */ }
      return
    }

    let msg
    try { msg = JSON.parse(message) } catch { return }
    if (!msg || typeof msg !== 'object') return

    const allSockets = this.ctx.getWebSockets()

    if (msg.r === 'join') {
      const devId = String(msg.from || '').trim().toLowerCase()
      if (!DEVICE_ID_RE.test(devId)) {
        ws.close(1008, 'bad_device_id')
        return
      }
      const index = this.ensureDeviceIndex()
      const activePeers = []
      const replacedSockets = []
      for (const sock of allSockets) {
        if (sock === ws) continue
        const peerAtt = this.getMeta(sock)
        if (peerAtt?.deviceId === devId) {
          replacedSockets.push(sock)
        } else if (peerAtt?.deviceId) {
          activePeers.push({
            id: peerAtt.deviceId,
            ready: Boolean(peerAtt.ready),
            name: String(peerAtt.name || ''),
            ...(peerAtt.cid ? { cid: peerAtt.cid } : {}),
          })
        }
      }
      if (activePeers.length >= Number(att.maxPeers || DEFAULT_MAX_ROOM_PEERS)) {
        ws.close(1013, 'room_full')
        return
      }
      att.deviceId = devId
      att.ready = msg.ready !== false
      att.name = String(msg.name || '').slice(0, 64)
      if (!att.cid) att.cid = bytesToHex(crypto.getRandomValues(new Uint8Array(8)))
      ws.serializeAttachment(att)
      this.metaCache.set(ws, att)
      // 替换旧连接时先按旧 cid 广播 left，再广播新连接的 joined：顺序固定成 left -> joined，
      // 旧版本客户端也能拆掉旧虚通道重新握手；新客户端用 cid 忽略任何迟到/乱序的旧 left。
      for (const oldSock of replacedSockets) {
        const oldAtt = this.getMeta(oldSock)
        if (!oldAtt?.cid) continue
        const leftOld = JSON.stringify({ r: 'left', from: devId, cid: oldAtt.cid })
        for (const sock of allSockets) {
          if (sock === ws || replacedSockets.includes(sock)) continue
          if (this.getMeta(sock)?.deviceId) {
            try { sock.send(leftOld) } catch { /* ignore */ }
          }
        }
      }
      // 先登记当前连接，再关闭同设备的旧连接：旧连接 close 触发 webSocketClose 时会发现
      // 自己已不是当前连接，于是不会重复广播误导性的 left。
      index.set(devId, ws)
      for (const sock of replacedSockets) {
        try { sock.close(1000, 'replaced') } catch { /* ignore */ }
      }

      ws.send(JSON.stringify({
        r: 'peers',
        bin: 1,
        peers: activePeers.map((p) => p.id),
        details: activePeers,
      }))
      const joined = JSON.stringify({
        r: 'joined',
        from: devId,
        ready: att.ready,
        name: att.name,
        cid: att.cid,
      })
      for (const sock of allSockets) {
        if (sock === ws || replacedSockets.includes(sock)) continue
        const peerAtt = this.getMeta(sock)
        if (peerAtt?.deviceId) {
          try { sock.send(joined) } catch { /* ignore */ }
        }
      }
      return
    }

    // 兼容旧版客户端 JSON 转发帧（fwd）及审批信令（pair-req / pair-grant / pair-deny）
    if (att.deviceId && (msg.r === 'fwd' || msg.r === 'pair-req' || msg.r === 'pair-grant' || msg.r === 'pair-deny')) {
      const to = typeof msg.to === 'string' ? msg.to.trim().toLowerCase() : ''
      const out = JSON.stringify({ ...msg, from: att.deviceId })
      if (to) {
        const target = this.ensureDeviceIndex().get(to)
        if (target && target !== ws) {
          try { target.send(out) } catch { /* ignore */ }
        }
      } else if (msg.r === 'pair-req') {
        for (const sock of allSockets) {
          if (sock === ws) continue
          const peerAtt = this.getMeta(sock)
          if (peerAtt?.deviceId && peerAtt.ready) {
            try { sock.send(out) } catch { /* ignore */ }
          }
        }
      }
    }
  }

  async webSocketClose(ws) {
    const att = this.getMeta(ws)
    this.rates.delete(ws)
    this.metaCache.delete(ws)
    if (!att?.deviceId) return
    const sockets = this.ctx.getWebSockets()
    if (this.byDevice?.get(att.deviceId) === ws) {
      this.byDevice.delete(att.deviceId)
    }
    // 同一设备已有新连接在线（例如旧连接刚被替换关闭）时，这条 close 是迟到的：
    // 不能广播 left，否则对端会把仍在线的新连接直接拆线并一直显示离线。
    const replaced = sockets.some((sock) => sock !== ws && this.getMeta(sock)?.deviceId === att.deviceId)
    if (replaced) return
    const left = JSON.stringify({ r: 'left', from: att.deviceId, ...(att.cid ? { cid: att.cid } : {}) })
    for (const sock of sockets) {
      if (sock === ws) continue
      const peerAtt = this.getMeta(sock)
      if (peerAtt?.deviceId) {
        try { sock.send(left) } catch { /* ignore */ }
      }
    }
  }
}
