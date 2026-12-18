/**
 * DSH-X 多端互通盲转发 Relay（纯 Node.js 零依赖生产版）。
 *
 * 运行示例（放在 Nginx / Caddy TLS 反代后）：
 *   PORT=8787 TRUST_PROXY=1 RELAY_MASTER_SECRET=your-secret node relay/node-relay.mjs
 *
 * 防白嫖与安全机制：
 * 1. 盲转发 E2EE 密文帧，Relay 无法解密或篡改业务内容；
 * 2. 支持两种准入：简单静态 INVITE_CODE，或无状态 HMAC 个人签发码（RELAY_MASTER_SECRET + REVOKED_UIDS）；
 *    个人签发码按 uid 强制锁死单一房间与最大设备数，防止单人无限开房间或分享给千人共用；
 * 3. 内置 IP 建连频率限制 + 单设备每分钟帧数/流量硬限速，防止死循环脚本或被当成大流量隧道。
 */
import http from 'node:http'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { acceptWebSocket } from '../src/services/fed-ws.js'
import { verifyRelayToken } from './issue-token.mjs'

const ROOM_PATH_RE = /^\/room\/([0-9a-f]{16,64})$/i
const DEVICE_ID_RE = /^fdev_[0-9a-f]{12}$/i
const RATE_WINDOW_MS = 60_000
const BIN_FWD = 0x01

function parseRevoked(raw) {
  return new Set(
    String(raw || '')
      .split(/[\s,;]+/)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  )
}

function clientIpOf(req, trustProxy) {
  if (trustProxy) {
    const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()
    if (xff) return xff
    const real = String(req.headers['x-real-ip'] || '').trim()
    if (real) return real
  }
  return String(req.socket?.remoteAddress || 'unknown')
}

export function startRelayServer({
  host = '0.0.0.0',
  port = 8787,
  inviteCode = '',
  masterSecret = '',
  revokedUids = new Set(),
  trustProxy = false,
  maxRoomPeers = 16,
  maxFrameBytes = 1024 * 1024,
  maxConnectsPerMinPerIp = 30,
  maxMsgsPerMinPerDevice = 2400,
  maxBytesPerMinPerDevice = 24 * 1024 * 1024,
} = {}) {
  const revokedSet = revokedUids instanceof Set ? revokedUids : parseRevoked(revokedUids)
  /** @type {Map<string, Map<string, object>>} roomId -> (deviceId -> ws) */
  const rooms = new Map()
  const memberMeta = new Map() // `${roomId}|${deviceId}` -> { ready, name, cid }
  /** 每条 WS 连接的唯一 cid：重连替换后旧连接迟到的 left 会带着旧 cid，客户端据此忽略 */
  const socketCids = new WeakMap()
  /** @type {Map<string, { start: number, count: number }>} */
  const ipBuckets = new Map()

  function allowIpConnect(ip) {
    const t = Date.now()
    const bucket = ipBuckets.get(ip)
    if (!bucket || t - bucket.start >= RATE_WINDOW_MS) {
      if (ipBuckets.size >= 4096) {
        for (const [k, b] of ipBuckets) {
          if (t - b.start >= RATE_WINDOW_MS) ipBuckets.delete(k)
        }
        if (ipBuckets.size >= 4096) ipBuckets.clear()
      }
      ipBuckets.set(ip, { start: t, count: 1 })
      return true
    }
    bucket.count += 1
    return bucket.count <= maxConnectsPerMinPerIp
  }

  function getRoom(roomId) {
    let room = rooms.get(roomId)
    if (!room) {
      room = new Map()
      rooms.set(roomId, room)
    }
    return room
  }

  function removeMember(roomId, deviceId, ws) {
    const room = rooms.get(roomId)
    if (!room || room.get(deviceId) !== ws) return
    room.delete(deviceId)
    memberMeta.delete(`${roomId}|${deviceId}`)
    const cid = socketCids.get(ws) || ''
    const leftMsg = JSON.stringify({ r: 'left', from: deviceId, ...(cid ? { cid } : {}) })
    for (const peerWs of room.values()) {
      peerWs.sendText(leftMsg)
    }
    if (room.size === 0) rooms.delete(roomId)
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://relay.local')
    if (url.pathname === '/health' && req.method === 'GET') {
      let devices = 0
      for (const room of rooms.values()) devices += room.size
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ ok: true, rooms: rooms.size, devices }))
      return
    }
    res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ ok: false, error: 'not_found' }))
  })

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url || '/', 'http://relay.local')
    const match = ROOM_PATH_RE.exec(url.pathname)
    if (!match) {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
      return
    }
    const ip = clientIpOf(req, trustProxy)
    if (!allowIpConnect(ip)) {
      socket.end('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n')
      return
    }

    let roomId = match[1].toLowerCase()
    let roomPeerLimit = maxRoomPeers
    const provided = String(url.searchParams.get('invite') || '').trim()

    if (masterSecret) {
      const verified = verifyRelayToken(provided, { secret: masterSecret, revokedUids: revokedSet })
      if (!verified.ok) {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
        return
      }
      // 个人签发模式：按 uid 强制锁定唯一房间与最大设备数，防止单人多开刷房间
      roomId = verified.boundRoomId
      roomPeerLimit = Math.min(maxRoomPeers, verified.maxDevices)
    } else if (inviteCode) {
      if (provided !== inviteCode) {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
        return
      }
    }

    const ws = acceptWebSocket(req, socket, head, { maxPayloadBytes: maxFrameBytes })
    if (!ws) {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
      return
    }

    const connCid = randomBytes(8).toString('hex')
    socketCids.set(ws, connCid)
    let joinedId = ''
    let winStart = Date.now()
    let winMsgs = 0
    let winBytes = 0

    ws.onMessage((raw, isBinary) => {
      const nowMs = Date.now()
      if (nowMs - winStart >= RATE_WINDOW_MS) {
        winStart = nowMs
        winMsgs = 0
        winBytes = 0
      }
      winMsgs += 1
      winBytes += isBinary ? raw.length : Buffer.byteLength(raw, 'utf8')
      if (winMsgs > maxMsgsPerMinPerDevice || winBytes > maxBytesPerMinPerDevice) {
        ws.close(1008, 'rate_limited')
        return
      }

      if (isBinary) {
        if (!joinedId || !Buffer.isBuffer(raw) || raw.length < 3 || raw[0] !== BIN_FWD) return
        const idLen = raw[1]
        if (idLen <= 0 || idLen > 64 || 2 + idLen > raw.length) return
        const to = raw.subarray(2, 2 + idLen).toString('ascii').toLowerCase()
        const room = rooms.get(roomId)
        const target = room?.get(to)
        if (!target || target === ws) return
        const fromBuf = Buffer.from(joinedId, 'ascii')
        const payload = raw.subarray(2 + idLen)
        const out = Buffer.allocUnsafe(2 + fromBuf.length + payload.length)
        out[0] = BIN_FWD
        out[1] = fromBuf.length
        fromBuf.copy(out, 2)
        payload.copy(out, 2 + fromBuf.length)
        target.sendBinary(out)
        return
      }

      let msg
      try { msg = JSON.parse(raw) } catch { return }
      if (!msg || typeof msg !== 'object') return

      if (msg.r === 'join') {
        const devId = String(msg.from || '').trim().toLowerCase()
        if (!DEVICE_ID_RE.test(devId)) {
          ws.close(1008, 'bad_device_id')
          return
        }
        const room = getRoom(roomId)
        if (!room.has(devId) && room.size >= roomPeerLimit) {
          ws.close(1013, 'room_full')
          return
        }
        const prev = room.get(devId)
        joinedId = devId
        // 替换旧连接时先按旧 cid 广播一次 left，再广播新连接的 joined：顺序固定成 left -> joined，
        // 旧版本客户端（不认识 cid）也能把旧虚通道拆掉并给新连接重新握手；新客户端则凭 cid 区分迟到的 left。
        if (prev && prev !== ws) {
          const prevCid = socketCids.get(prev) || ''
          const leftForReplace = JSON.stringify({ r: 'left', from: devId, ...(prevCid ? { cid: prevCid } : {}) })
          for (const [id, peerWs] of room) {
            if (id !== devId && peerWs !== ws) peerWs.sendText(leftForReplace)
          }
        }
        // 先登记新连接再关旧连接：wrapWebSocket.close() 会同步触发旧连接的 onClose，
        // 若顺序反过来，旧连接 removeMember 时 room 里还是它自己，会误以为设备离开并向全房间广播 left。
        room.set(devId, ws)
        const readyFlag = msg.ready !== false
        const nameText = String(msg.name || '').slice(0, 64)
        memberMeta.set(`${roomId}|${devId}`, { ready: readyFlag, name: nameText, cid: connCid })
        if (prev && prev !== ws) prev.close(1000, 'replaced')

        const details = [...room.keys()]
          .filter((id) => id !== devId)
          .map((id) => {
            const m = memberMeta.get(`${roomId}|${id}`) || { ready: true, name: '', cid: '' }
            return { id, ready: m.ready, name: m.name, ...(m.cid ? { cid: m.cid } : {}) }
          })
        ws.sendText(JSON.stringify({ r: 'peers', bin: 1, peers: details.map((d) => d.id), details }))
        const joinedMsg = JSON.stringify({ r: 'joined', from: devId, ready: readyFlag, name: nameText, cid: connCid })
        for (const [id, peerWs] of room) {
          if (id !== devId) peerWs.sendText(joinedMsg)
        }
        return
      }

      if (joinedId && (msg.r === 'fwd' || msg.r === 'pair-req' || msg.r === 'pair-grant' || msg.r === 'pair-deny')) {
        const room = rooms.get(roomId)
        if (!room) return
        const to = typeof msg.to === 'string' ? msg.to.trim().toLowerCase() : ''
        const out = JSON.stringify({ ...msg, from: joinedId })
        if (to) {
          const target = room.get(to)
          if (target) target.sendText(out)
        } else if (msg.r === 'pair-req') {
          for (const [id, peerWs] of room) {
            if (id === joinedId) continue
            const m = memberMeta.get(`${roomId}|${id}`)
            if (m?.ready) peerWs.sendText(out)
          }
        }
      }
    })

    ws.onClose(() => {
      if (joinedId) removeMember(roomId, joinedId, ws)
    })
  })

  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => {
      server.off('error', reject)
      const actualPort = server.address().port
      resolve({
        server,
        port: actualPort,
        url: `ws://${host === '0.0.0.0' ? '127.0.0.1' : host}:${actualPort}`,
        close: () => new Promise((done) => {
          for (const room of rooms.values()) {
            for (const ws of room.values()) ws.close(1001, 'shutdown')
          }
          rooms.clear()
          server.close(() => done())
          server.closeAllConnections?.()
        }),
      })
    })
  })
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]
if (isMain) {
  const port = Number(process.env.PORT || 8787)
  const host = String(process.env.HOST || '0.0.0.0')
  const inviteCode = String(process.env.INVITE_CODE || '').trim()
  const masterSecret = String(process.env.RELAY_MASTER_SECRET || '').trim()
  const revokedUids = parseRevoked(process.env.REVOKED_UIDS || '')
  const trustProxy = process.env.TRUST_PROXY === '1'
  const maxMsgsPerMinPerDevice = Number(process.env.MAX_MSGS_PER_MIN || 2400)
  const maxBytesPerMinPerDevice = Number(process.env.MAX_BYTES_PER_MIN || (24 * 1024 * 1024))
  const maxFrameBytes = Number(process.env.MAX_FRAME_BYTES || (1024 * 1024))
  startRelayServer({
    host,
    port,
    inviteCode,
    masterSecret,
    revokedUids,
    trustProxy,
    maxMsgsPerMinPerDevice,
    maxBytesPerMinPerDevice,
    maxFrameBytes,
  }).then((srv) => {
    const authMode = masterSecret ? 'hmac-token' : (inviteCode ? 'invite-code' : 'open')
    console.log(`[dsh-x relay] listening on ${srv.url} (auth=${authMode})`)
  })
}
