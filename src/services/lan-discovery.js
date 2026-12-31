/**
 * 局域网 UDP 自动发现响应器（独立入站发现 Provider）。
 *
 * 从 src/remote-access.js 拆出：
 * - 响应局域网扫码/客户端的 `DSHX_DISCOVER_V1` 探测包（仅返回公开元数据，绝不返回凭据）；
 * - 透传多端互通同用户探测（`fed-query`）给 federation 控制器签名应答；
 * - 内置滑动窗口限流与端口占用静默降级，不阻塞主网关启停。
 */
import dgram from 'node:dgram'

export const LAN_DISCOVERY_PORT = 41982
export const LAN_DISCOVERY_MAGIC = 'DSHX_DISCOVER_V1'
const LAN_DISCOVERY_MAX_PACKET_BYTES = 256
const LAN_DISCOVERY_MAX_NONCE_LEN = 32
const LAN_DISCOVERY_RATE_WINDOW_MS = 1000
const LAN_DISCOVERY_RATE_MAX_REPLIES = 20

function closeDiscoverySocket(sock) {
  if (!sock) return Promise.resolve()
  return new Promise((resolveClose) => {
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      sock.off('close', finish)
      resolveClose()
    }
    sock.once('close', finish)
    try {
      sock.close(finish)
    } catch {
      finish()
    }
  })
}

export function createLanDiscoveryResponder({
  port = LAN_DISCOVERY_PORT,
  enabled = true,
  getGatewayState,
  resolveHostMeta,
  federation = null,
  onLog = () => {},
  now = () => Date.now(),
} = {}) {
  let socket = null
  let boundPort = 0
  let replyTimestamps = []

  function allowReply() {
    const ts = now()
    const cutoff = ts - LAN_DISCOVERY_RATE_WINDOW_MS
    while (replyTimestamps.length > 0 && replyTimestamps[0] <= cutoff) {
      replyTimestamps.shift()
    }
    if (replyTimestamps.length >= LAN_DISCOVERY_RATE_MAX_REPLIES) return false
    replyTimestamps.push(ts)
    return true
  }

  function handleMessage(sock, msg, rinfo) {
    if (sock !== socket) return
    const gw = getGatewayState?.()
    if (!gw?.running || !gw?.lanUrl || !gw?.port) return
    if (!rinfo || !rinfo.address || !Number.isInteger(rinfo.port) || rinfo.port <= 0 || rinfo.port > 65535) return
    if (!Buffer.isBuffer(msg) || msg.byteLength === 0 || msg.byteLength > LAN_DISCOVERY_MAX_PACKET_BYTES) return

    let parsed
    try {
      parsed = JSON.parse(msg.toString('utf8'))
    } catch {
      return
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
    if (parsed.magic !== LAN_DISCOVERY_MAGIC) return

    // 多端互通：同用户设备发现。应答用共享密钥对 deviceId+nonce 签名，凭据一点不出网。
    if (parsed.type === 'fed-query') {
      if (!federation || typeof federation.discoveryReply !== 'function' || !federation.isEnabled?.()) return
      if (!allowReply()) return
      const fedReply = federation.discoveryReply({
        nonce: typeof parsed.nonce === 'string' ? parsed.nonce.slice(0, LAN_DISCOVERY_MAX_NONCE_LEN) : '',
        port: gw.port,
        lanUrl: gw.lanUrl,
      })
      if (!fedReply) return
      try {
        sock.send(Buffer.from(JSON.stringify(fedReply), 'utf8'), rinfo.port, rinfo.address, () => {})
      } catch { /* 忽略关闭竞态 */ }
      return
    }

    if (parsed.type === 'reply') return
    if (parsed.hostId !== undefined && parsed.hostId !== null && typeof parsed.hostId !== 'string') return

    const meta = resolveHostMeta()
    const requestedHostId = typeof parsed.hostId === 'string' ? parsed.hostId.trim() : ''
    if (requestedHostId && requestedHostId !== meta.hostId) return

    if (!allowReply()) return

    const nonce = typeof parsed.nonce === 'string'
      ? parsed.nonce.slice(0, LAN_DISCOVERY_MAX_NONCE_LEN)
      : ''

    // 仅返回公开元数据，绝不包含任何 token、设备列表或私有凭据
    const replyPayload = Buffer.from(JSON.stringify({
      magic: LAN_DISCOVERY_MAGIC,
      type: 'reply',
      nonce,
      hostId: meta.hostId,
      hostName: meta.hostName,
      port: gw.port,
      lanUrl: gw.lanUrl,
      version: meta.version,
    }), 'utf8')

    try {
      sock.send(replyPayload, rinfo.port, rinfo.address, () => {})
    } catch { /* 忽略关闭竞态 */ }
  }

  async function stop() {
    const prev = socket
    socket = null
    boundPort = 0
    replyTimestamps = []
    await closeDiscoverySocket(prev)
  }

  async function start() {
    await stop()
    if (!enabled) return 0

    let sock
    try {
      sock = dgram.createSocket({ type: 'udp4', reuseAddr: true })
    } catch (err) {
      onLog(`局域网发现服务初始化失败（UDP ${port}）：${err?.message || err}`)
      return 0
    }

    let loggedError = false
    const logErrorOnce = (err) => {
      if (loggedError) return
      loggedError = true
      const code = err?.code || ''
      if (code === 'EADDRINUSE' || code === 'EACCES') {
        onLog(`局域网发现端口 UDP ${port} 不可用（${code}），已跳过局域网自动发现`)
      } else {
        onLog(`局域网发现服务异常（UDP ${port}）：${err?.message || err}`)
      }
    }

    const actualPort = await new Promise((resolveBind) => {
      let settled = false
      const settle = (portNum) => {
        if (settled) return
        settled = true
        resolveBind(portNum)
      }

      const onBindError = (err) => {
        sock.off('listening', onListening)
        logErrorOnce(err)
        closeDiscoverySocket(sock).finally(() => settle(0))
      }

      const onListening = () => {
        sock.off('error', onBindError)
        let p = 0
        try { p = sock.address()?.port || 0 } catch { p = 0 }
        settle(p)
      }

      sock.once('error', onBindError)
      sock.once('listening', onListening)

      try {
        sock.bind(port, '0.0.0.0')
      } catch (err) {
        onBindError(err)
      }
    })

    const gw = getGatewayState?.()
    if (!actualPort || !gw?.running || !gw?.lanUrl) {
      if (actualPort) await closeDiscoverySocket(sock)
      return 0
    }

    sock.unref?.()
    sock.on('error', (err) => {
      logErrorOnce(err)
      const code = err?.code || ''
      if (code === 'EBADF' || code === 'ENOTSOCK' || code === 'ERR_SOCKET_DGRAM_NOT_RUNNING') {
        if (socket === sock) {
          socket = null
          boundPort = 0
          replyTimestamps = []
        }
        void closeDiscoverySocket(sock)
      }
    })
    sock.on('message', (msg, rinfo) => handleMessage(sock, msg, rinfo))

    socket = sock
    boundPort = actualPort
    onLog(`局域网发现服务已监听 UDP 0.0.0.0:${actualPort}`)
    return actualPort
  }

  return {
    start,
    stop,
    getBoundPort: () => boundPort,
  }
}
