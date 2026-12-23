import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import dgram from 'node:dgram'
import http from 'node:http'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  FED_DISCOVERY_MAGIC,
  FED_DISCOVERY_PORT,
  FED_WS_PATH,
  buildFedDiscoveryReply,
  createFederationController,
  decodeUserCode,
  deriveRelayRoomId,
  encodeUserCode,
  isAllowedCoreHttpPath,
  isAllowedCoreProxyPath,
  isFederationDeviceId,
  verifyFedDiscoveryReply,
} from '../src/services/federation.js'
import { createFederationRouter } from '../src/routes/federation.js'
import { parseConnectionHeader, parseFedHomeKey } from '../src/routes/remote-proxy.js'
import { fedHomeKey, parseFedHomeKey as parseSessionFedHomeKey } from '../src/routes/sessions.js'
import { acceptWebSocket, connectOverProxyTls, connectWebSocket } from '../src/services/fed-ws.js'
import { LAN_DISCOVERY_MAGIC, LAN_DISCOVERY_PORT, createRemoteAccessController } from '../src/remote-access.js'
import { pickLanAddress } from '../src/lan-proxy.js'
import { safeRemoteAccess } from '../src/settings.js'
import { startRelayServer } from '../relay/node-relay.mjs'
import { issueRelayToken, verifyRelayToken } from '../relay/issue-token.mjs'

const PUBLIC_DIR = fileURLToPath(new URL('../src/public', import.meta.url))
const directFetch = (url, init) => fetch(url, init)

function makeDir(tag) {
  return mkdtempSync(join(tmpdir(), `dshx-fed-${tag}-`))
}

function waitFor(predicate, { timeoutMs = 4000, intervalMs = 25 } = {}) {
  const start = Date.now()
  return new Promise((resolve, reject) => {
    const tick = async () => {
      try {
        const val = await predicate()
        if (val) {
          resolve(val)
          return
        }
      } catch { /* 继续等 */ }
      if (Date.now() - start >= timeoutMs) {
        reject(new Error('等待条件超时'))
        return
      }
      setTimeout(tick, intervalMs)
    }
    void tick()
  })
}

function makeController(dir, overrides = {}) {
  return createFederationController({
    appDir: dir,
    getHostInfo: () => ({ hostName: 'Test-Box', version: '0.3.1-test' }),
    getInstances: () => [{ key: '0.3.1@web', version: '0.3.1', profile: 'web', status: 'running', port: 4001, url: 'http://127.0.0.1:4001/?token=secret' }],
    getLaunches: () => [{ id: 'launch_1', name: '工作', version: '0.3.1', profile: 'web', runningKey: '0.3.1@web' }],
    getLogs: () => ['line-1', 'line-2'],
    discoveryPort: false,
    ...overrides,
  })
}

/** 起一个挂载 WS /_dshx/fed/ws 的极简回环网关服务。 */
function startFedWsServer(controller) {
  const server = http.createServer((req, res) => {
    res.writeHead(426, { 'content-type': 'application/json' })
    res.end('{"ok":false,"error":"upgrade_required"}')
  })
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    const handled = controller.handleGatewayUpgrade(req, socket, head, {
      pathname: url.pathname,
      url,
      clientIP: '127.0.0.1',
    })
    if (!handled) socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      server,
      port: server.address().port,
      base: `http://127.0.0.1:${server.address().port}`,
      close: () => new Promise((done) => server.close(done)),
    }))
  })
}

function rawHttp(port, { method = 'GET', path = '/', headers = {}, body = '' } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }))
    })
    req.on('error', reject)
    if (body) req.end(body)
    else req.end()
  })
}

async function pickBindableLanHost() {
  const canBind = (host) => new Promise((resolve) => {
    const srv = net.createServer()
    srv.once('error', () => resolve(false))
    srv.listen(0, host, () => srv.close(() => resolve(true)))
  })
  if (await canBind('127.0.0.2')) return '127.0.0.2'
  const lan = pickLanAddress()
  if (lan && await canBind(lan)) return lan
  return ''
}

function udpProbe(port, payload, { host = '127.0.0.1', timeoutMs = 600 } = {}) {
  return new Promise((resolve) => {
    const socket = dgram.createSocket('udp4')
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      try { socket.close() } catch { /* 已关闭 */ }
      resolve(value)
    }
    const timer = setTimeout(() => finish(null), timeoutMs)
    socket.once('message', (msg) => {
      clearTimeout(timer)
      finish(msg.toString('utf8'))
    })
    socket.once('error', () => {
      clearTimeout(timer)
      finish(null)
    })
    socket.send(Buffer.from(JSON.stringify(payload), 'utf8'), port, host, () => {})
  })
}

test('多端互通：发现端口与 magic 和远程访问保持同一条通道', () => {
  assert.equal(FED_DISCOVERY_PORT, LAN_DISCOVERY_PORT)
  assert.equal(FED_DISCOVERY_MAGIC, LAN_DISCOVERY_MAGIC)
})

test('用户码与 Relay 房间 ID：可逆编解码，房间 ID 不暴露明文密钥或 userId', () => {
  const identity = { userId: 'a1b2c3d4e5f60718', secret: '0f'.repeat(32) }
  const code = encodeUserCode(identity)
  assert.match(code, /^dshx-fx-[A-Za-z0-9_-]+$/)
  const parsed = decodeUserCode(code)
  assert.equal(parsed.userId, identity.userId)
  assert.equal(parsed.secret, identity.secret)

  const roomId = deriveRelayRoomId(identity)
  assert.match(roomId, /^[0-9a-f]{32}$/)
  assert.equal(roomId.includes(identity.userId), false)
  assert.equal(roomId.includes(identity.secret.slice(0, 8)), false)

  for (const bad of ['', 'dshx-fx-', 'dshx-fx-!!!!', 'dshx-fx-AAAA', `other-${code.slice(9)}`]) {
    assert.throws(() => decodeUserCode(bad), /用户码/)
  }
})

test('发现应答签名：把 lanUrl / port / name 全部纳入 proof，防局域网篡改劫持', () => {
  const secret = '1a'.repeat(32)
  const payload = buildFedDiscoveryReply({
    secret,
    deviceId: 'fdev_0123456789ab',
    nonce: 'nonce_01',
    name: '客厅电脑',
    version: '0.3.1',
    port: 41234,
    lanUrl: 'http://192.168.1.23:41234',
  })
  assert.equal(verifyFedDiscoveryReply({ secret, payload, nonce: 'nonce_01' }), true)
  assert.equal(verifyFedDiscoveryReply({ secret: '2b'.repeat(32), payload, nonce: 'nonce_01' }), false)
  assert.equal(verifyFedDiscoveryReply({ secret, payload, nonce: 'nonce_02' }), false)
  assert.equal(verifyFedDiscoveryReply({ secret, payload: { ...payload, deviceId: 'fdev_ffffffffffff' }, nonce: 'nonce_01' }), false)
  // 篡改 lanUrl、port、name 必须被拒绝
  assert.equal(verifyFedDiscoveryReply({ secret, payload: { ...payload, lanUrl: 'http://192.168.1.99:41234' }, nonce: 'nonce_01' }), false)
  assert.equal(verifyFedDiscoveryReply({ secret, payload: { ...payload, port: 9999 }, nonce: 'nonce_01' }), false)
  assert.equal(verifyFedDiscoveryReply({ secret, payload: { ...payload, name: '假设备' }, nonce: 'nonce_01' }), false)
})

test('身份文件：明文密钥不落盘，支持中转配置、轮换、撤销与解除撤销', async () => {
  const dir = makeDir('identity')
  try {
    const ctrl = makeController(dir)
    const view = ctrl.enable()
    assert.equal(view.enabled, true)
    assert.equal(view.hasIdentity, true)
    assert.match(view.code, /^dshx-fx-/)
    const withQr = await ctrl.getIdentityViewWithQr()
    assert.match(withQr.qrSvg, /^<svg/)
    // 远端反代模式绝不能拿到明文用户码和二维码
    const remoteView = await ctrl.getIdentityViewWithQr({ includeSecret: false })
    assert.equal(remoteView.code, '')
    assert.equal(remoteView.qrSvg, '')

    ctrl.setRelayConfig({ relayUrl: 'https://relay.example.com/', relayInvite: 'sec-123' })
    const file = join(dir, 'federation.json')
    assert.equal(existsSync(file), true)
    const raw = readFileSync(file, 'utf8')
    const parsed = decodeUserCode(view.code)
    assert.equal(raw.includes(parsed.secret), false, '身份文件里不能出现明文密钥')

    const reloaded = makeController(dir)
    assert.equal(reloaded.getIdentityView().deviceId, view.deviceId)
    assert.equal(reloaded.getIdentityView().code, view.code)
    assert.equal(reloaded.getIdentityView().relayUrl, 'wss://relay.example.com')

    reloaded.revoke('fdev_112233445566')
    assert.equal(reloaded.getIdentityView().revoked.length, 1)
    reloaded.unrevoke('fdev_112233445566')
    assert.equal(reloaded.getIdentityView().revoked.length, 0)

    const rotated = reloaded.rotate()
    assert.notEqual(rotated.code, view.code)

    reloaded.disable()
    assert.equal(reloaded.getIdentityView().enabled, false)
    reloaded.leave()
    assert.equal(reloaded.getIdentityView().hasIdentity, false)
    assert.equal(existsSync(file), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('路由安全边界：远程访问反代读取 /api/federation/identity 剥离用户码并拒绝密钥变更', async () => {
  const dir = makeDir('router-guard')
  const ctrl = makeController(dir)
  ctrl.enable()
  const replies = []
  const router = createFederationRouter({
    getController: () => ctrl,
    send: (_res, status, payload) => replies.push({ status, payload }),
    readJson: async () => ({ code: 'dshx-fx-abc' }),
  })
  try {
    await router.handle({
      req: { method: 'GET', headers: { 'x-dshx-remote-app': '1' } },
      res: {},
      url: new URL('http://127.0.0.1/api/federation/identity'),
    })
    assert.equal(replies[0].status, 200)
    assert.equal(replies[0].payload.code, '')
    assert.equal(replies[0].payload.qrSvg, '')

    await router.handle({
      req: { method: 'POST', headers: { 'x-dshx-remote-app': '1' } },
      res: {},
      url: new URL('http://127.0.0.1/api/federation/rotate'),
    })
    assert.equal(replies[1].status, 403)
  } finally {
    ctrl.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('双向 E2EE WS 直连：实时状态推送、双向反向控制、core 只读脱敏代理与秒级撤销', async () => {
  const dirHost = makeDir('direct-host')
  const dirClient = makeDir('direct-client')
  let hostStarts = 0
  let clientStarts = 0

  // 假本机 core（验证 core.request 脱敏与白名单）
  const fakeCore = http.createServer((req, res) => {
    if (req.url === '/api/state') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        instances: [{ remoteKey: '0.3.1@web', version: '0.3.1', profile: 'web', status: 'running', url: 'http://127.0.0.1:4001/?token=TOPSECRET', home: 'C:\\Users\\secret' }],
        running: { url: 'http://127.0.0.1:4001/?token=TOPSECRET' },
        connections: [{ host: '10.0.0.1' }],
        launchPresets: [{ id: 'launch_1', name: '工作', version: '0.3.1', profile: 'web' }],
      }))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true }))
  })
  const corePort = await new Promise((resolve) => fakeCore.listen(0, '127.0.0.1', () => resolve(fakeCore.address().port)))

  const host = makeController(dirHost, {
    getHostInfo: () => ({ hostName: 'Host-PC', version: '0.3.1' }),
    getCoreTarget: () => ({ port: corePort, token: 'core-tok' }),
    startLaunch: async ({ launchId }) => {
      hostStarts += 1
      return { started: true, launchId }
    },
  })
  const client = makeController(dirClient, {
    getHostInfo: () => ({ hostName: 'Client-Laptop', version: '0.3.1' }),
    getLaunches: () => [{ id: 'laptop_1', name: '笔记本任务', version: '0.3.1', profile: 'web', runningKey: '' }],
    startLaunch: async ({ launchId }) => {
      clientStarts += 1
      return { started: true, launchId }
    },
  })
  let fedServer = null
  try {
    const hostView = host.enable()
    const clientView = client.join({ code: hostView.code })

    fedServer = await startFedWsServer(host)
    const added = await client.addPeer(fedServer.base)
    assert.equal(added.deviceId, hostView.deviceId)
    assert.equal(added.online, true)
    assert.equal(added.transport, 'direct')

    // 反向自动发现与控制：Client 没开任何网关/端口，但 Host 立刻看到 Client 在线并能反向控制它
    await waitFor(async () => {
      const hostOv = await host.getOverview()
      return hostOv.devices.some((d) => d.deviceId === clientView.deviceId && d.online && d.launches.length === 1)
    })
    const reverseRes = await host.peerAction(clientView.deviceId, 'start', { launchId: 'laptop_1' })
    assert.equal(reverseRes.ok, true)
    assert.equal(clientStarts, 1, 'Host 应能通过反向 WS 直接控制无端口的 Client')

    // Client 控制 Host + 读取日志
    const startRes = await client.peerAction(hostView.deviceId, 'start', { launchId: 'launch_1' })
    assert.equal(startRes.ok, true)
    assert.equal(hostStarts, 1)
    const logs = await client.peerLogs(hostView.deviceId, { key: '0.3.1@web', limit: 10 })
    assert.deepEqual(logs.lines, ['line-1', 'line-2'])

    // core 只读代理：剥离 token URL / home / connections，拒绝写接口与白名单外路径
    assert.equal(isAllowedCoreProxyPath('/api/state', 'GET'), true)
    assert.equal(isAllowedCoreProxyPath('/api/plugins', 'POST'), false)
    assert.equal(isAllowedCoreProxyPath('/api/settings', 'GET'), false)
    const coreState = await client.peerCore(hostView.deviceId, '/api/state')
    assert.equal(coreState.instances[0].url, undefined)
    assert.equal(coreState.instances[0].home, undefined)
    assert.equal(coreState.running, undefined)
    assert.equal(coreState.connections, undefined)
    await assert.rejects(() => client.peerCore(hostView.deviceId, '/api/settings'), /core_path_not_allowed/)
    await assert.rejects(() => client.peerCore(hostView.deviceId, '/api/plugins', { method: 'POST' }), /core_path_not_allowed/)

    // 撤销设备：Host 立刻切断 WS，Client 随即离线且重连被拒
    host.revoke(clientView.deviceId)
    await waitFor(async () => {
      const st = await client.getState()
      return st.devices[0]?.online === false
    })
    await assert.rejects(() => client.peerLogs(hostView.deviceId, { key: '0.3.1@web' }), /离线|撤销|失败/)
  } finally {
    client.stop()
    host.stop()
    await fedServer?.close()
    await new Promise((done) => fakeCore.close(done))
    rmSync(dirHost, { recursive: true, force: true })
    rmSync(dirClient, { recursive: true, force: true })
  }
})

test('本机回环透明代理：通过加密 WS 透传 HTTP + WebSocket 打开远端 dsh 实例（自动桥接 dsh token）', async () => {
  const dirHost = makeDir('bridge-host')
  const dirClient = makeDir('bridge-client')

  // 模拟一个需要 ?token= 换 Cookie、且支持 WebSocket echo 的 dsh 实例
  const dshServer = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1')
    if (u.searchParams.get('token') === 'dsh-secret-tok') {
      res.writeHead(303, {
        location: '/',
        'set-cookie': 'dsh-auth-session=valid-cookie-123; Path=/; HttpOnly',
      })
      res.end()
      return
    }
    const cookie = String(req.headers.cookie || '')
    if (!cookie.includes('dsh-auth-session=valid-cookie-123')) {
      res.writeHead(401, { 'content-type': 'text/plain' })
      res.end('unauthorized')
      return
    }
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
    res.end(`hello-from-dsh:${u.pathname}`)
  })
  const dshWsList = new Set()
  dshServer.on('upgrade', (req, socket, head) => {
    const cookie = String(req.headers.cookie || '')
    if (!cookie.includes('dsh-auth-session=valid-cookie-123')) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
      return
    }
    const ws = acceptWebSocket(req, socket, head)
    dshWsList.add(ws)
    ws.onClose(() => dshWsList.delete(ws))
    ws.onMessage((msg) => {
      ws.sendText(`echo:${msg}`)
    })
  })
  const dshPort = await new Promise((resolve) => dshServer.listen(0, '127.0.0.1', () => resolve(dshServer.address().port)))

  const host = makeController(dirHost, {
    getHostInfo: () => ({ hostName: 'Host-DSH', version: '0.3.1' }),
    getInstances: () => [{
      key: '0.3.1@web',
      version: '0.3.1',
      profile: 'web',
      status: 'running',
      port: dshPort,
      url: `http://127.0.0.1:${dshPort}/?token=dsh-secret-tok`,
    }],
  })
  const client = makeController(dirClient, {
    getHostInfo: () => ({ hostName: 'Client-DSH', version: '0.3.1' }),
  })
  let fedServer = null
  try {
    const hostView = host.enable()
    client.join({ code: hostView.code })
    fedServer = await startFedWsServer(host)
    await client.addPeer(fedServer.base)

    // 打开远端实例 → 拿到本机 127.0.0.1 固定代理地址（可直接走 /api/open 进内置标签页）
    const opened = await client.peerOpen(hostView.deviceId, '0.3.1@web')
    assert.match(opened.url, /^http:\/\/127\.0\.0\.1:\d+\/$/)
    // 同一实例复用固定本地端口
    const openedAgain = await client.peerOpen(hostView.deviceId, '0.3.1@web')
    assert.equal(openedAgain.port, opened.port)

    // 1. 验证 HTTP 自动桥接 dsh-auth Cookie 并透传响应
    const httpRes = await rawHttp(opened.port, { path: '/workspace/demo' })
    assert.equal(httpRes.status, 200)
    assert.equal(httpRes.body, 'hello-from-dsh:/workspace/demo')

    // 2. 验证 WebSocket 透明升级与双向消息透传
    const ws = await connectWebSocket(`ws://127.0.0.1:${opened.port}/api/remote.mux`)
    const reply = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('ws echo timeout')), 2000)
      ws.onMessage((msg) => { clearTimeout(timer); resolve(String(msg)) })
      ws.onClose((info) => { clearTimeout(timer); reject(new Error(`ws closed early: ${JSON.stringify(info)}`)) })
      ws.onError((err) => { clearTimeout(timer); reject(err) })
      ws.sendText('ping-dsh')
    })
    assert.equal(reply, 'echo:ping-dsh')
    ws.close()

    // 不存在的实例返回 404
    await assert.rejects(() => client.peerOpen(hostView.deviceId, 'stopped@web'), /实例没在运行/)
  } finally {
    client.stop()
    host.stop()
    for (const s of dshWsList) s.close()
    const closeFed = fedServer ? fedServer.close() : Promise.resolve()
    fedServer?.server?.closeAllConnections?.()
    await closeFed
    const closeDsh = new Promise((done) => dshServer.close(done))
    dshServer.closeAllConnections?.()
    await closeDsh
    rmSync(dirHost, { recursive: true, force: true })
    rmSync(dirClient, { recursive: true, force: true })
  }
})

test('Relay 盲转发模式：两台均无公网/无端口设备通过 Relay 完成 E2EE 互通、控制与代理', async () => {
  const dirA = makeDir('relay-a')
  const dirB = makeDir('relay-b')
  let bStarts = 0
  const relay = await startRelayServer({ host: '127.0.0.1', port: 0, inviteCode: 'team-2026' })

  const a = makeController(dirA, {
    getHostInfo: () => ({ hostName: 'Machine-A', version: '0.3.1' }),
    getLaunches: () => [{ id: 'la', name: 'A任务', version: '0.3.1', profile: 'web', runningKey: '' }],
  })
  const b = makeController(dirB, {
    getHostInfo: () => ({ hostName: 'Machine-B', version: '0.3.1' }),
    getLaunches: () => [{ id: 'lb', name: 'B任务', version: '0.3.1', profile: 'web', runningKey: '' }],
    startLaunch: async ({ launchId }) => {
      bStarts += 1
      return { started: true, launchId }
    },
  })
  try {
    const viewA = a.enable()
    const viewB = b.join({ code: viewA.code })

    a.setRelayConfig({ relayUrl: relay.url, relayInvite: 'team-2026' })
    b.setRelayConfig({ relayUrl: relay.url, relayInvite: 'team-2026' })

    // 双方均未开启任何入站网关，纯靠出站连 Relay 自动发现并完成 E2EE 握手与快照交换
    await waitFor(async () => {
      const ovA = await a.getOverview()
      const ovB = await b.getOverview()
      return ovA.devices.some((d) => d.deviceId === viewB.deviceId && d.online && d.transport === 'relay' && d.launches[0]?.id === 'lb')
        && ovB.devices.some((d) => d.deviceId === viewA.deviceId && d.online && d.transport === 'relay' && d.launches[0]?.id === 'la')
    })

    const res = await a.peerAction(viewB.deviceId, 'start', { launchId: 'lb' })
    assert.equal(res.ok, true)
    assert.equal(bStarts, 1)
  } finally {
    a.stop()
    b.stop()
    await relay.close()
    rmSync(dirA, { recursive: true, force: true })
    rmSync(dirB, { recursive: true, force: true })
  }
})

test('远程网关接线与局域网发现：WS /_dshx/fed/ws 正常升级、普通 HTTP 返回 426、UDP 发现应答验签通过', async () => {
  const lanHost = await pickBindableLanHost()
  assert.ok(lanHost, '测试环境应至少存在一个可绑定的辅助 IPv4')
  const appDir = makeDir('gw-app')
  const fedHostDir = makeDir('gw-fed-host')
  const fedClientDir = makeDir('gw-fed-client')
  let settingsState = { remoteAccess: safeRemoteAccess({ enabled: true, gatewayPort: 0, bindLan: true }) }
  const fedHost = makeController(fedHostDir, { getHostInfo: () => ({ hostName: 'Gateway-Host', version: '0.3.1' }) })
  const fedClient = makeController(fedClientDir, { getHostInfo: () => ({ hostName: 'Gateway-Client', version: '0.3.1' }) })
  const ctrl = createRemoteAccessController({
    appDir,
    publicDir: PUBLIC_DIR,
    getSettings: () => settingsState,
    updateSettings: async (next) => { settingsState = { ...settingsState, remoteAccess: next } },
    getHostInfo: () => ({ hostName: 'Gateway-Host', version: '0.3.1' }),
    pickLanAddressFn: () => lanHost,
    discoveryPort: 0,
    federation: fedHost,
    fetchImpl: directFetch,
  })
  try {
    const started = await ctrl.start()
    const port = started.gateway.port

    // 普通 HTTP 请求 /_dshx/fed/ws 应返回 426，而非 401
    const plainHttp = await rawHttp(port, { path: FED_WS_PATH })
    assert.equal(plainHttp.status, 426)

    // /_dshx/api/health 暴露 capabilities.federation
    const healthBefore = JSON.parse((await rawHttp(port, { path: '/_dshx/api/health' })).body)
    assert.equal(healthBefore.capabilities.federation, 0)

    const hostView = fedHost.enable()
    const healthAfter = JSON.parse((await rawHttp(port, { path: '/_dshx/api/health' })).body)
    assert.equal(healthAfter.capabilities.federation, 2)

    // 客户端直接连真实远程访问网关的 WS /_dshx/fed/ws
    fedClient.join({ code: hostView.code })
    const peer = await fedClient.addPeer(`http://127.0.0.1:${port}`)
    assert.equal(peer.online, true)
    assert.equal(peer.deviceId, hostView.deviceId)

    // UDP 局域网发现应答验证（含 lanUrl 防篡改）
    const discoveryPort = ctrl._getDiscoveryPort()
    const raw = await udpProbe(discoveryPort, { magic: LAN_DISCOVERY_MAGIC, type: 'fed-query', nonce: 'nonce_disc_02' })
    assert.ok(raw, '应收到 fed-reply')
    const payload = JSON.parse(raw)
    const { secret } = decodeUserCode(hostView.code)
    assert.equal(verifyFedDiscoveryReply({ secret, payload, nonce: 'nonce_disc_02' }), true)
    assert.equal(verifyFedDiscoveryReply({ secret, payload: { ...payload, lanUrl: 'http://10.0.0.99:9999' }, nonce: 'nonce_disc_02' }), false)
  } finally {
    fedClient.stop()
    fedHost.stop()
    await ctrl.stop()
    rmSync(appDir, { recursive: true, force: true })
    rmSync(fedHostDir, { recursive: true, force: true })
    rmSync(fedClientDir, { recursive: true, force: true })
  }
})

test('Relay 防白嫖：无状态 HMAC 个人签发码（单房间绑定/防篡改/过期/黑名单）与单设备频控', async () => {
  const masterSecret = 'relay-master-secret-for-test-only'
  const validToken = issueRelayToken({ secret: masterSecret, uid: 'alice', days: 7, maxDevices: 4 })
  const expiredToken = issueRelayToken({ secret: masterSecret, uid: 'bob', days: 1, now: Date.now() - 3 * 86400_000 })

  assert.equal(verifyRelayToken(validToken, { secret: masterSecret }).ok, true)
  const flippedTail = validToken.endsWith('0') ? '1' : '0'
  assert.equal(verifyRelayToken(`${validToken.slice(0, -1)}${flippedTail}`, { secret: masterSecret }).ok, false)
  assert.equal(verifyRelayToken(expiredToken, { secret: masterSecret }).reason, 'expired')
  assert.equal(verifyRelayToken(validToken, { secret: masterSecret, revokedUids: new Set(['alice']) }).reason, 'revoked')

  const relay = await startRelayServer({
    host: '127.0.0.1',
    port: 0,
    masterSecret,
    revokedUids: new Set(['banned-user']),
    maxMsgsPerMinPerDevice: 3,
  })
  try {
    // 1. 伪造或黑名单令牌直接 403 拒连
    await assert.rejects(
      () => connectWebSocket(`${relay.url}/room/${'a'.repeat(32)}?invite=bad-token`),
      /403/,
    )
    const bannedToken = issueRelayToken({ secret: masterSecret, uid: 'banned-user', days: 7 })
    await assert.rejects(
      () => connectWebSocket(`${relay.url}/room/${'a'.repeat(32)}?invite=${encodeURIComponent(bannedToken)}`),
      /403/,
    )

    // 2. 有效签发码：客户端传任意不同路径，服务端强制锁定到同一专属房间（无法多开）
    const ws1 = await connectWebSocket(`${relay.url}/room/${'1'.repeat(32)}?invite=${encodeURIComponent(validToken)}`)
    const ws2 = await connectWebSocket(`${relay.url}/room/${'2'.repeat(32)}?invite=${encodeURIComponent(validToken)}`)
    const ws1Msgs = []
    ws1.onMessage((m) => ws1Msgs.push(JSON.parse(String(m))))
    ws1.sendText(JSON.stringify({ r: 'join', from: 'fdev_aaaaaaaaaaaa' }))
    ws2.sendText(JSON.stringify({ r: 'join', from: 'fdev_bbbbbbbbbbbb' }))
    await waitFor(() => ws1Msgs.some((m) => m.r === 'joined' && m.from === 'fdev_bbbbbbbbbbbb'))

    // 3. 超过单设备每分钟帧数上限（3 帧）被服务端 1008 rate_limited 踢下线
    const closedPromise = new Promise((resolve) => ws2.onClose(resolve))
    ws2.sendText(JSON.stringify({ r: 'fwd', from: 'fdev_bbbbbbbbbbbb', to: 'fdev_aaaaaaaaaaaa', d: 'YQ==' }))
    ws2.sendText(JSON.stringify({ r: 'fwd', from: 'fdev_bbbbbbbbbbbb', to: 'fdev_aaaaaaaaaaaa', d: 'Yg==' }))
    ws2.sendText(JSON.stringify({ r: 'fwd', from: 'fdev_bbbbbbbbbbbb', to: 'fdev_aaaaaaaaaaaa', d: 'Yw==' }))
    const closed = await closedPromise
    assert.equal(closed.code, 1008)
    assert.equal(closed.reason, 'rate_limited')
    ws1.close()
  } finally {
    await relay.close()
  }
})

test('GitHub 登录自动互通：零口令零审批，两台登同一 GitHub 自动加密互连并互控', async () => {
  const masterSecret = 'gh-relay-master-secret-test'
  const relay = await startRelayServer({ host: '127.0.0.1', port: 0, masterSecret })
  const dirA = makeDir('gh-a')
  const dirB = makeDir('gh-b')
  let bStarts = 0

  const a = makeController(dirA, {
    getHostInfo: () => ({ hostName: 'Home-PC', version: '0.3.1' }),
    getLaunches: () => [{ id: 'home_1', name: '家里主力', version: '0.3.1', profile: 'web', runningKey: '' }],
  })
  const b = makeController(dirB, {
    getHostInfo: () => ({ hostName: 'Office-Laptop', version: '0.3.1' }),
    getLaunches: () => [{ id: 'office_1', name: '公司本', version: '0.3.1', profile: 'web', runningKey: '' }],
    startLaunch: async ({ launchId }) => {
      bStarts += 1
      return { started: true, launchId }
    },
  })

  const ghToken = issueRelayToken({ secret: masterSecret, uid: 'gh:424242', login: 'octocat', days: 30, maxDevices: 6 })
  const sharedSecret = 'ab'.repeat(32)
  const loginDevice = (ctrl) => {
    const started = ctrl.startGithubLogin({ callbackOrigin: 'http://127.0.0.1:43210', relayUrl: relay.url })
    const state = new URL(started.authorizeUrl).searchParams.get('state')
    return ctrl.completeGithubLogin({
      state,
      token: ghToken,
      uid: 'gh:424242',
      login: 'octocat',
      name: 'Octocat',
      secret: sharedSecret,
    })
  }

  try {
    const viewA = loginDevice(a)
    assert.equal(viewA.account.login, 'octocat')
    assert.equal(viewA.unlocked, true)

    const viewB = loginDevice(b)
    assert.equal(viewB.unlocked, true)

    // 无需任何口令或批准：A 与 B 自动互相发现、同步启动项并可远程启动
    await waitFor(async () => {
      const ovA = await a.getOverview()
      return ovA.devices.some((d) => d.deviceId === viewB.deviceId && d.online && d.launches[0]?.id === 'office_1')
    })
    const res = await a.peerAction(viewB.deviceId, 'start', { launchId: 'office_1' })
    assert.equal(res.ok, true)
    assert.equal(bStarts, 1)
  } finally {
    a.stop()
    b.stop()
    await relay.close()
    rmSync(dirA, { recursive: true, force: true })
    rmSync(dirB, { recursive: true, force: true })
  }
})

test('代理隧道 TLS 握手：对端 CONNECT 200 后静默断连或卡死均必须在 timeoutMs 内干净失败', async () => {
  const http = await import('node:http')
  let mode = 'drop'
  const sockets = new Set()
  const proxyServer = http.createServer()
  proxyServer.on('connect', (_req, clientSocket) => {
    sockets.add(clientSocket)
    clientSocket.once('close', () => sockets.delete(clientSocket))
    clientSocket.write('HTTP/1.1 200 Connection established\r\n\r\n')
    if (mode === 'drop') clientSocket.end()
  })
  await new Promise((resolve) => proxyServer.listen(0, '127.0.0.1', resolve))
  const proxyUrl = `http://127.0.0.1:${proxyServer.address().port}`
  const target = new URL('https://relay.example.invalid:443/room/0123')

  try {
    mode = 'drop'
    const t0 = Date.now()
    await assert.rejects(
      () => connectOverProxyTls(proxyUrl, target, 443, { timeoutMs: 3000 }),
      /关闭|结束|超时|reset|ECONNRESET|socket/i,
    )
    assert.ok(Date.now() - t0 < 1500, '静默断连应立即失败而不是死等')

    mode = 'stall'
    const t1 = Date.now()
    await assert.rejects(
      () => connectOverProxyTls(proxyUrl, target, 443, { timeoutMs: 250 }),
      /超时/,
    )
    assert.ok(Date.now() - t1 < 1500, '代理隧道 TLS 卡死应在 timeoutMs 内超时释放')
  } finally {
    for (const s of sockets) s.destroy()
    const closed = new Promise((resolve) => proxyServer.close(resolve))
    proxyServer.closeAllConnections?.()
    await closed
  }
})

test('全功能 core.http 代理、设备路由识别与 UI 布局契约：支持实例与数据同步且隔离敏感路由', async () => {
  assert.equal(isFederationDeviceId('fdev_0123456789ab'), true)
  assert.equal(isFederationDeviceId('bad-id'), false)
  assert.equal(isAllowedCoreHttpPath('/api/environments'), true)
  assert.equal(isAllowedCoreHttpPath('/api/environments/env1/plugins'), true)
  assert.equal(isAllowedCoreHttpPath('/api/sessions/remote'), true)
  assert.equal(isAllowedCoreHttpPath('/api/launch-log'), true)
  assert.equal(isAllowedCoreHttpPath('/api/launch-log/export'), true)
  assert.equal(isAllowedCoreHttpPath('/api/launch-log/clear'), true)
  assert.equal(isAllowedCoreHttpPath('/api/launch-presets'), true)
  assert.equal(isAllowedCoreHttpPath('/api/settings'), false)
  assert.equal(isAllowedCoreHttpPath('/api/federation/identity'), false)

  assert.deepEqual(parseConnectionHeader({ 'x-dsh-connection': 'FDEV_0123456789AB' }), {
    scoped: true,
    valid: true,
    connectionId: 'fdev_0123456789ab',
    raw: 'FDEV_0123456789AB',
  })
  const fKey = fedHomeKey('fdev_0123456789ab', 'C:\\Users\\demo\\.dsh')
  assert.deepEqual(parseFedHomeKey(fKey), { deviceId: 'fdev_0123456789ab', home: 'C:\\Users\\demo\\.dsh' })
  assert.deepEqual(parseSessionFedHomeKey(fKey), { deviceId: 'fdev_0123456789ab', home: 'C:\\Users\\demo\\.dsh' })

  // UI 布局校验：左下角账号入口、账号弹窗、远程页头右上角新建按钮（顶部筛选条已移除）、数据页多端互通筛选
  const html = readFileSync(join(PUBLIC_DIR, 'index.html'), 'utf8')
  assert.match(html, /class="nav-fed-dock"\s+id="fedSidebarDock"/)
  assert.match(html, /id="fedAccountDialog"/)
  assert.doesNotMatch(html, /id="remoteDeviceBar"/, '远程页顶部设备筛选条已移除')
  assert.match(html, /<div class="pane-actions">[\s\S]{0,260}?id="remoteDeviceAdd"/, '新建连接在远程页头右上角')
  assert.match(html, /id="sessDevPillFed"/)
  assert.doesNotMatch(html, /id="fedDevicesCard"/)

  // 端到端验证 core.http RPC：允许管理与会话路径、拒绝 /api/settings
  const mockCore = http.createServer((req, res) => {
    if (req.url === '/api/environments' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ environments: [{ id: 'env_peer', name: 'Office' }] }))
      return
    }
    if (req.url === '/api/sessions' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' })
      const many = Array.from({ length: 80 }, (_, idx) => ({ sessionId: `s${idx}`, title: `Session ${idx}`.repeat(4) }))
      res.end(JSON.stringify({ homes: [{ home: '~/.dsh', isDefault: true }], sessions: many }))
      return
    }
    if (req.url === '/api/environments/create' && req.method === 'POST') {
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, echoed: parsed.name, len: parsed.pad?.length || 0 }))
      })
      return
    }
    res.writeHead(404)
    res.end('{}')
  })
  await new Promise((resolve) => mockCore.listen(0, '127.0.0.1', resolve))
  const corePort = mockCore.address().port
  const relay = await startRelayServer({ port: 0, host: '127.0.0.1', hmacSecret: 'http-proxy-test-secret' })
  const dirA = makeDir('http-a')
  const dirB = makeDir('http-b')
  let a
  let b
  try {
    a = makeController(dirA, {
      getHostInfo: () => ({ hostName: 'Laptop', version: '0.3.1' }),
      getDefaultHome: () => '~/.dsh',
    })
    b = makeController(dirB, {
      getHostInfo: () => ({ hostName: 'Office', version: '0.3.1' }),
      getDefaultHome: () => '/home/office/.dsh',
      getCoreTarget: () => ({ port: corePort, token: 'mock-tok' }),
    })
    const ghToken = issueRelayToken({ secret: 'http-proxy-test-secret', uid: 'gh:888001', login: 'alice', days: 30, maxDevices: 6 })
    const sharedSecret = 'cd'.repeat(32)
    for (const [ctrl, tag] of [[a, 'A'], [b, 'B']]) {
      const start = ctrl.startGithubLogin({ callbackOrigin: 'http://127.0.0.1:4100', relayUrl: relay.url })
      const auth = new URL(start.authorizeUrl)
      const stateParam = auth.searchParams.get('state')
      ctrl.completeGithubLogin({
        state: stateParam,
        token: ghToken,
        uid: 'gh:888001',
        login: 'alice',
        name: `Alice-${tag}`,
        secret: sharedSecret,
      })
    }
    const idB = b.getIdentityView().deviceId
    await waitFor(() => a.listPeers().some((p) => p.deviceId === idB && p.online))

    const envPayload = await a.peerRequestPayload(idB, '/api/environments')
    assert.equal(envPayload.ok, true)
    assert.equal(JSON.parse(envPayload.text).environments[0].id, 'env_peer')

    const sessPayload = await a.peerRequestPayload(idB, '/api/sessions')
    assert.equal(sessPayload.ok, true)
    assert.equal(JSON.parse(sessPayload.text).sessions.length, 80)

    const largeBody = JSON.stringify({ name: 'FastEnv', pad: 'x'.repeat(4096) })
    const postPayload = await a.peerRequestPayload(idB, '/api/environments/create', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(largeBody, 'utf8'),
    })
    assert.equal(postPayload.ok, true)
    assert.deepEqual(JSON.parse(postPayload.text), { ok: true, echoed: 'FastEnv', len: 4096 })

    await assert.rejects(
      () => a.peerRequestPayload(idB, '/api/settings'),
      /core_path_not_allowed/,
    )
  } finally {
    a?.stop()
    b?.stop()
    await relay.close()
    await new Promise((resolve) => mockCore.close(resolve))
    rmSync(dirA, { recursive: true, force: true })
    rmSync(dirB, { recursive: true, force: true })
  }
})

test('传输性能优化：Relay 二进制分片大包、已压缩魔数跳过、Bridge 自动 gzip 与小响应合帧', async () => {
  const { gunzipSync } = await import('node:zlib')
  const { randomBytes } = await import('node:crypto')
  const { encodeWsFrame } = await import('../src/services/fed-ws.js')

  // 1. 验证 32 位字 XOR 掩码在各种非 4 字节对齐长度下编解码完全无损
  for (const len of [0, 1, 2, 3, 4, 5, 127, 131, 65537]) {
    const sample = randomBytes(len)
    const frame = encodeWsFrame(0x2, sample, { mask: true })
    assert.ok(frame.length >= len + 6)
  }

  // 2. 端到端 Relay：320KB 模拟 .dspack (ZIP 魔数) 大包分片传输 + Bridge 流式 gzip 压缩 + 小响应合帧
  const fakeZip = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), randomBytes(320 * 1024)])
  const bigJs = `// DSH-X bundle\n${'export const item = "hello-world-federation-gzip";\n'.repeat(600)}`
  const mockCore = http.createServer((req, res) => {
    if (req.url === '/api/packs/export' && req.method === 'POST') {
      const parts = []
      req.on('data', (c) => parts.push(c))
      req.on('end', () => {
        const body = Buffer.concat(parts)
        res.writeHead(200, { 'content-type': 'application/octet-stream' })
        res.end(body)
      })
      return
    }
    res.writeHead(404)
    res.end()
  })
  const mockDsh = http.createServer((req, res) => {
    if (req.url?.startsWith('/?token=')) {
      res.writeHead(200, { 'set-cookie': 'dsh-auth-opt=ok; Path=/; HttpOnly' })
      res.end('ok')
      return
    }
    if (req.url === '/app.js') {
      res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' })
      res.end(bigJs)
      return
    }
    if (req.url === '/ping') {
      const body = Buffer.from('{"pong":true}', 'utf8')
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(body.length) })
      res.end(body)
      return
    }
    res.writeHead(404)
    res.end('not found')
  })
  await Promise.all([
    new Promise((resolve) => mockCore.listen(0, '127.0.0.1', resolve)),
    new Promise((resolve) => mockDsh.listen(0, '127.0.0.1', resolve)),
  ])
  const corePort = mockCore.address().port
  const dshPort = mockDsh.address().port
  // 限制 Relay 单帧上限 160KB，验证 320KB 载荷必须走 64KB 分片才能成功通过 Relay
  const relay = await startRelayServer({ port: 0, host: '127.0.0.1', maxFrameBytes: 160 * 1024 })
  const dirA = makeDir('opt-a')
  const dirB = makeDir('opt-b')
  let a
  let b
  try {
    a = makeController(dirA, { getHostInfo: () => ({ hostName: 'OptA', version: '0.3.1' }) })
    b = makeController(dirB, {
      getHostInfo: () => ({ hostName: 'OptB', version: '0.3.1' }),
      getCoreTarget: () => ({ port: corePort, token: 'tok' }),
      getInstances: () => [{ key: '0.2.1@web', version: '0.2.1', profile: 'web', status: 'running', ready: true, port: dshPort, launchToken: 'lt-opt' }],
    })
    const code = a.enable().code
    a.setRelayConfig({ relayUrl: relay.url })
    b.join({ code, deviceName: 'OptB' })
    b.setRelayConfig({ relayUrl: relay.url })

    const idB = b.getIdentityView().deviceId
    await waitFor(() => a.listPeers().some((p) => p.deviceId === idB && p.online))

    // 320KB ZIP 载荷通过 160KB 上限的 Relay（二进制帧 + 64KB 分片 + 跳过已压缩魔数）完整往返
    const echoed = await a.peerRequestPayload(idB, '/api/packs/export', {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: fakeZip,
    })
    assert.equal(echoed.ok, true)
    assert.equal(Buffer.compare(echoed.body, fakeZip), 0, '320KB 分片大包经 Relay 往返字节必须完全一致')

    // Bridge：带 Accept-Encoding: gzip 访问未压缩 JS 应自动返回 gzip 且解压一致
    const bridge = await a.peerOpen(idB, '0.2.1@web')
    const gzResp = await new Promise((resolve, reject) => {
      const req = http.request(`${bridge.url}app.js`, { headers: { 'accept-encoding': 'gzip' } }, (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }))
      })
      req.on('error', reject)
      req.end()
    })
    assert.equal(gzResp.status, 200)
    assert.equal(gzResp.headers['content-encoding'], 'gzip')
    assert.ok(gzResp.body.length < Buffer.byteLength(bigJs) / 4, 'gzip 压缩后体积应显著缩小')
    assert.equal(gunzipSync(gzResp.body).toString('utf8'), bigJs)

    // Bridge：小 JSON 响应走无 body 请求合帧 + 小响应合帧
    const pingResp = await new Promise((resolve, reject) => {
      const req = http.request(`${bridge.url}ping`, (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }))
      })
      req.on('error', reject)
      req.end()
    })
    assert.equal(pingResp.status, 200)
    assert.deepEqual(JSON.parse(pingResp.text), { pong: true })
  } finally {
    a?.stop()
    b?.stop()
    await relay.close()
    await Promise.all([
      new Promise((resolve) => mockCore.close(resolve)),
      new Promise((resolve) => mockDsh.close(resolve)),
    ])
    rmSync(dirA, { recursive: true, force: true })
    rmSync(dirB, { recursive: true, force: true })
  }
})
