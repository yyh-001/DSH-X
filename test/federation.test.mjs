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
  FED_HEADER,
  FED_PREFIX,
  buildFedDiscoveryReply,
  createFederationController,
  decodeUserCode,
  encodeUserCode,
  fedRequestSignature,
  signFedRequest,
  verifyFedDiscoveryReply,
  verifyFedRequest,
} from '../src/services/federation.js'
import { LAN_DISCOVERY_MAGIC, LAN_DISCOVERY_PORT, createRemoteAccessController } from '../src/remote-access.js'
import { pickLanAddress } from '../src/lan-proxy.js'
import { safeRemoteAccess } from '../src/settings.js'

const PUBLIC_DIR = fileURLToPath(new URL('../src/public', import.meta.url))
const directFetch = (url, init) => fetch(url, init)

function makeDir(tag) {
  return mkdtempSync(join(tmpdir(), `dshx-fed-${tag}-`))
}

function makeController(dir, overrides = {}) {
  return createFederationController({
    appDir: dir,
    getHostInfo: () => ({ hostName: 'Test-Box', version: '0.3.1-test' }),
    getInstances: () => [{ key: '0.3.1@web', version: '0.3.1', profile: 'web', status: 'running', port: 4001, url: 'http://127.0.0.1:4001/?token=secret' }],
    getLaunches: () => [{ id: 'launch_1', name: '工作', version: '0.3.1', profile: 'web', runningKey: '0.3.1@web' }],
    getLogs: () => ['line-1', 'line-2'],
    fetchImpl: directFetch,
    discoveryPort: false,
    ...overrides,
  })
}

/** 起一个把 fed 请求交给控制器的回环 HTTP 服务。 */
function startFedServer(controller) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    controller.handleGatewayRequest(req, res, { pathname: url.pathname, url, clientIP: '127.0.0.1' })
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

/** 探测本机第二个可绑定 IPv4：Linux 用 127.0.0.2，Windows 多半退回真实 LAN 地址。 */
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

/** 发一包 UDP 发现查询，返回对端应答原文（超时返回 null）。 */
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

test('用户码：编解码可逆，坏码统一拒绝', () => {
  const identity = { userId: 'a1b2c3d4e5f60718', secret: '0f'.repeat(32) }
  const code = encodeUserCode(identity)
  assert.match(code, /^dshx-fx-[A-Za-z0-9_-]+$/)
  const parsed = decodeUserCode(code)
  assert.equal(parsed.userId, identity.userId)
  assert.equal(parsed.secret, identity.secret)

  for (const bad of ['', 'dshx-fx-', 'dshx-fx-!!!!', 'dshx-fx-AAAA', `other-${code.slice(9)}`]) {
    assert.throws(() => decodeUserCode(bad), /用户码/)
  }
})

test('签名：正确签名通过，改路径/过期/重放/撤销都拒绝', () => {
  const secret = '0f'.repeat(32)
  const deviceId = 'fdev_0123456789ab'
  const seen = new Map()
  const now = 1_700_000_000_000
  const headers = signFedRequest({
    secret,
    deviceId,
    method: 'POST',
    path: '/_dshx/fed/start',
    body: '{"launchId":"x"}',
    ts: now,
    nonce: 'abcdef0123456789',
  })
  assert.equal(headers[FED_HEADER.device], deviceId)

  const bodyHash = 'f'.repeat(64)
  const signature = fedRequestSignature({
    secret,
    deviceId,
    method: 'POST',
    path: '/_dshx/fed/start',
    ts: now,
    nonce: 'abcdef0123456789',
    bodyHash,
  })
  const good = verifyFedRequest({
    secret,
    method: 'POST',
    path: '/_dshx/fed/start',
    headers: { ...headers, [FED_HEADER.sig]: signature },
    bodyHash,
    now,
    seenNonces: seen,
  })
  assert.equal(good.ok, true)

  // 同一个 nonce 再来一次 = 重放
  const replay = verifyFedRequest({
    secret,
    method: 'POST',
    path: '/_dshx/fed/start',
    headers: { ...headers, [FED_HEADER.sig]: signature },
    bodyHash,
    now,
    seenNonces: seen,
  })
  assert.deepEqual(replay, { ok: false, code: 'replay' })

  // 换路径、换 body、超时、撤掉设备都不认
  const wrongPath = fedRequestSignature({
    secret,
    deviceId,
    method: 'POST',
    path: '/_dshx/fed/stop',
    ts: now,
    nonce: 'aaaaaaaaaaaaaaaa',
    bodyHash,
  })
  assert.equal(verifyFedRequest({
    secret, method: 'POST', path: '/_dshx/fed/start', headers: {
      ...headers,
      [FED_HEADER.nonce]: 'aaaaaaaaaaaaaaaa',
      [FED_HEADER.sig]: wrongPath,
    }, bodyHash, now, seenNonces: new Map(),
  }).code, 'bad-signature')

  assert.equal(verifyFedRequest({
    secret,
    method: 'POST',
    path: '/_dshx/fed/start',
    headers: { ...headers, [FED_HEADER.nonce]: 'bbbbbbbbbbbbbbbb' },
    bodyHash,
    now: now + 10 * 60_000,
    seenNonces: new Map(),
  }).code, 'bad-ts')

  assert.equal(verifyFedRequest({
    secret,
    method: 'POST',
    path: '/_dshx/fed/start',
    headers: { ...headers, [FED_HEADER.nonce]: 'cccccccccccccccc' },
    bodyHash,
    now,
    seenNonces: new Map(),
    revoked: new Set([deviceId]),
  }).code, 'revoked')

  assert.equal(verifyFedRequest({
    secret,
    method: 'POST',
    path: '/_dshx/fed/start',
    headers: { ...headers, [FED_HEADER.nonce]: 'dddddddddddddddd' },
    bodyHash: '0'.repeat(64),
    now,
    seenNonces: new Map(),
  }).code, 'bad-signature')
})

test('发现应答：同密钥验过，换密钥或换 nonce 不认', () => {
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
})

test('身份文件：明文密钥不落盘，同目录可重新加载', async () => {
  const dir = makeDir('identity')
  try {
    const ctrl = makeController(dir)
    const view = ctrl.enable()
    assert.equal(view.enabled, true)
    assert.equal(view.hasIdentity, true)
    assert.match(view.code, /^dshx-fx-/)
    const withQr = await ctrl.getIdentityViewWithQr()
    assert.match(withQr.qrSvg, /^<svg/)

    const file = join(dir, 'federation.json')
    assert.equal(existsSync(file), true)
    const raw = readFileSync(file, 'utf8')
    const parsed = decodeUserCode(view.code)
    assert.equal(raw.includes(parsed.secret), false, '身份文件里不能出现明文密钥')
    assert.equal(raw.includes(parsed.secret.slice(0, 16)), false)

    const reloaded = makeController(dir)
    assert.equal(reloaded.getIdentityView().deviceId, view.deviceId)
    assert.equal(reloaded.getIdentityView().code, view.code)

    ctrl.disable()
    assert.equal(ctrl.getIdentityView().enabled, false)
    assert.equal(ctrl.getIdentityView().hasIdentity, true)
    ctrl.leave()
    assert.equal(ctrl.getIdentityView().hasIdentity, false)
    assert.equal(existsSync(file), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('加入与轮换：同码同身份，轮换只换密钥不换用户', () => {
  const dirA = makeDir('join-a')
  const dirB = makeDir('join-b')
  try {
    const a = makeController(dirA)
    const b = makeController(dirB)
    const aView = a.enable()
    const bView = b.join({ code: aView.code })
    assert.equal(bView.hasIdentity, true)
    assert.equal(decodeUserCode(bView.code).userId, decodeUserCode(aView.code).userId)
    assert.equal(decodeUserCode(bView.code).secret, decodeUserCode(aView.code).secret)

    const rotated = a.rotate()
    assert.equal(decodeUserCode(rotated.code).userId, decodeUserCode(aView.code).userId)
    assert.notEqual(decodeUserCode(rotated.code).secret, decodeUserCode(aView.code).secret)
    assert.notEqual(rotated.code, aView.code)

    assert.throws(() => b.join({ code: 'dshx-fx-bad' }), /用户码/)
  } finally {
    rmSync(dirA, { recursive: true, force: true })
    rmSync(dirB, { recursive: true, force: true })
  }
})

test('两台设备互认：设备列表、状态、日志、启停与撤销', async () => {
  const dirHost = makeDir('host')
  const dirClient = makeDir('client')
  let started = 0
  const host = makeController(dirHost, {
    getHostInfo: () => ({ hostName: 'Host-PC', version: '0.3.1' }),
    startLaunch: async ({ launchId }) => {
      started += 1
      return { started: true, launchId }
    },
  })
  const client = makeController(dirClient, {
    getHostInfo: () => ({ hostName: 'Client-PC', version: '0.3.1' }),
  })
  let fedServer = null
  try {
    const hostView = host.enable()
    client.join({ code: hostView.code })

    fedServer = await startFedServer(host)
    const device = await client.addPeer(fedServer.base)
    assert.equal(device.deviceId, hostView.deviceId)
    assert.equal(device.online, true)
    assert.equal(device.name, 'Host-PC')

    const state = await client.getState()
    assert.equal(state.enabled, true)
    assert.equal(state.devices.length, 1)
    assert.equal(state.devices[0].online, true)
    assert.equal(state.devices[0].version, '0.3.1')

    const peerState = await client.peerState(hostView.deviceId)
    assert.equal(peerState.instances.length, 1)
    assert.equal(peerState.instances[0].key, '0.3.1@web')
    assert.equal(peerState.instances[0].url, undefined, '实例地址与 token 不能出网')
    assert.equal(peerState.launches[0].name, '工作')

    const logs = await client.peerLogs(hostView.deviceId, { key: '0.3.1@web', limit: 10 })
    assert.deepEqual(logs.lines, ['line-1', 'line-2'])

    const action = await client.peerAction(hostView.deviceId, 'start', { launchId: 'launch_1' })
    assert.equal(action.ok, true)
    assert.equal(started, 1)

    // 主机撤销客户端设备：之后的请求 403，客户端设备列表也清空
    const clientDeviceId = client.getIdentityView().deviceId
    host.revoke(clientDeviceId)
    await assert.rejects(() => client.peerState(hostView.deviceId, { refresh: true }), /unauthorized|403/)
    assert.equal(host.getIdentityView().peers.length, 0)
  } finally {
    await fedServer?.close()
    rmSync(dirHost, { recursive: true, force: true })
    rmSync(dirClient, { recursive: true, force: true })
  }
})

test('网关接线：fed 路径在设备鉴权之前，未开启时回 404、无签名回 403、签名正确回 200', async () => {
  const appDir = makeDir('gateway')
  const fedDir = makeDir('gateway-fed')
  const noFedDir = makeDir('gateway-nofed')
  let settingsState = { remoteAccess: safeRemoteAccess({ enabled: true, gatewayPort: 0, bindLan: false }) }
  const fed = makeController(fedDir)
  const ctrl = createRemoteAccessController({
    appDir,
    publicDir: PUBLIC_DIR,
    getSettings: () => settingsState,
    updateSettings: async (next) => { settingsState = { ...settingsState, remoteAccess: next } },
    getHostInfo: () => ({ hostName: 'Gateway-Box', version: '0.3.1' }),
    pickLanAddressFn: () => '',
    federation: fed,
    fetchImpl: directFetch,
  })
  const noFed = createRemoteAccessController({
    appDir: noFedDir,
    publicDir: PUBLIC_DIR,
    getSettings: () => settingsState,
    updateSettings: async (next) => { settingsState = { ...settingsState, remoteAccess: next } },
    getHostInfo: () => ({ hostName: 'Gateway-NoFed', version: '0.3.1' }),
    pickLanAddressFn: () => '',
  })
  try {
    const started = await ctrl.start()
    const port = started.gateway.port
    const plain = await rawHttp(port, { path: `${FED_PREFIX}info` })
    assert.equal(plain.status, 404, '多端互通没开启时应该 404（和网关没开的 401 区分开）')

    const view = fed.enable()
    // 没带签名：403，而不是走设备 Cookie 的 401
    const unsigned = await rawHttp(port, { path: `${FED_PREFIX}info` })
    assert.equal(unsigned.status, 403)

    const secret = decodeUserCode(view.code).secret
    const path = `${FED_PREFIX}info`
    const headers = signFedRequest({
      secret,
      deviceId: view.deviceId,
      method: 'GET',
      path,
      ts: Date.now(),
      nonce: '1234abcd5678ef90',
    })
    const ok = await rawHttp(port, { path, headers })
    assert.equal(ok.status, 200)
    const payload = JSON.parse(ok.body)
    assert.equal(payload.deviceId, view.deviceId)
    assert.equal(payload.deviceName, 'Test-Box')
    assert.equal(payload.capabilities.federation, 1)

    const startedNoFed = await noFed.start()
    const missing = await rawHttp(startedNoFed.gateway.port, { path })
    assert.equal(missing.status, 404)
  } finally {
    await ctrl.stop()
    await noFed.stop()
    rmSync(appDir, { recursive: true, force: true })
    rmSync(fedDir, { recursive: true, force: true })
    rmSync(noFedDir, { recursive: true, force: true })
  }
})

test('局域网发现应答：远程访问网关回 fed-reply，同密钥验过、异密钥不认', async () => {
  const lanHost = await pickBindableLanHost()
  assert.ok(lanHost, '测试环境应至少存在一个可绑定的辅助 IPv4')
  const appDir = makeDir('disc-gateway')
  const fedDir = makeDir('disc-fed')
  let settingsState = { remoteAccess: safeRemoteAccess({ enabled: true, gatewayPort: 0, bindLan: true }) }
  const fed = makeController(fedDir)
  const ctrl = createRemoteAccessController({
    appDir,
    publicDir: PUBLIC_DIR,
    getSettings: () => settingsState,
    updateSettings: async (next) => { settingsState = { ...settingsState, remoteAccess: next } },
    getHostInfo: () => ({ hostName: 'Discover-Box', version: '0.3.1' }),
    pickLanAddressFn: () => lanHost,
    discoveryPort: 0,
    federation: fed,
  })
  try {
    const started = await ctrl.start()
    assert.equal(started.gateway.running, true)
    const fedView = fed.enable()
    const discoveryPort = ctrl._getDiscoveryPort()
    assert.ok(Number.isInteger(discoveryPort) && discoveryPort > 0)

    const raw = await udpProbe(discoveryPort, { magic: LAN_DISCOVERY_MAGIC, type: 'fed-query', nonce: 'nonce_disc_01' })
    assert.ok(raw, '应收到 fed-reply')
    const payload = JSON.parse(raw)
    assert.equal(payload.type, 'fed-reply')
    assert.equal(payload.magic, LAN_DISCOVERY_MAGIC)
    assert.equal(payload.deviceId, fedView.deviceId)
    assert.equal(payload.name, 'Test-Box')

    const { secret } = decodeUserCode(fedView.code)
    assert.equal(verifyFedDiscoveryReply({ secret, payload, nonce: 'nonce_disc_01' }), true)
    assert.equal(verifyFedDiscoveryReply({ secret: 'ff'.repeat(32), payload, nonce: 'nonce_disc_01' }), false)
    // 普通发现包（没有 fed-query 标记）不能得到 fed 应答
    const plain = await udpProbe(discoveryPort, { magic: LAN_DISCOVERY_MAGIC, nonce: 'plain_02' }, { timeoutMs: 300 })
    assert.ok(plain)
    assert.notEqual(JSON.parse(plain).type, 'fed-reply')
  } finally {
    await ctrl.stop()
    rmSync(appDir, { recursive: true, force: true })
    rmSync(fedDir, { recursive: true, force: true })
  }
})

test('fed 代理 core：/api/state 原样返回、白名单外拒绝、core 收到 Bearer 与回环 Host', async () => {
  const appDir = makeDir('proxy-gw')
  const fedDir = makeDir('proxy-fed')
  const clientDir = makeDir('proxy-client')
  const seen = []
  const core = http.createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = Buffer.concat(chunks).toString('utf8')
    seen.push({
      url: req.url,
      method: req.method,
      auth: req.headers.authorization,
      host: req.headers.host,
      body,
    })
    if (req.headers.authorization !== 'Bearer test-core-token') {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end('{"error":"unauthorized"}')
      return
    }
    if (String(req.url || '').startsWith('/api/state')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        profile: 'web',
        instances: [{ version: '0.3.1', profile: 'web', status: 'running', remoteKey: '0.3.1@web' }],
        launchPresets: [{ id: 'launch_1', name: '工作', version: '0.3.1', profile: 'web' }],
      }))
      return
    }
    if (String(req.url || '').startsWith('/api/start')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, echo: body }))
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end('{"error":"not found"}')
  })
  const corePort = await new Promise((resolve) => {
    core.listen(0, '127.0.0.1', () => resolve(core.address().port))
  })

  const fedHost = makeController(fedDir, {
    getCoreTarget: () => ({ port: corePort, token: 'test-core-token' }),
  })
  const client = makeController(clientDir)
  let settingsState = { remoteAccess: safeRemoteAccess({ enabled: true, gatewayPort: 0, bindLan: false }) }
  const gw = createRemoteAccessController({
    appDir,
    publicDir: PUBLIC_DIR,
    getSettings: () => settingsState,
    updateSettings: async (next) => { settingsState = { ...settingsState, remoteAccess: next } },
    getHostInfo: () => ({ hostName: 'Proxy-Box', version: '0.3.1' }),
    pickLanAddressFn: () => '',
    federation: fedHost,
    getManagerTarget: () => ({ port: corePort, token: 'test-core-token' }),
  })
  try {
    const started = await gw.start()
    const hostView = fedHost.enable()
    client.join({ code: hostView.code })
    await client.addPeer(`http://127.0.0.1:${started.gateway.port}`)

    const state = await client.peerCore(hostView.deviceId, '/api/state')
    assert.equal(state.launchPresets[0].name, '工作')
    assert.equal(state.instances[0].status, 'running')

    const overview = await client.getOverview({ refresh: true })
    assert.equal(overview.enabled, true)
    assert.equal(overview.devices[0].online, true)
    assert.equal(overview.devices[0].launches[0].name, '工作')
    assert.equal(overview.devices[0].launches[0].profile, 'web')
    assert.equal(overview.devices[0].instances[0].status, 'running')
    assert.equal(overview.devices[0].instances[0].key, '0.3.1@web')

    const stateCall = seen.find((item) => item.url.startsWith('/api/state'))
    assert.equal(stateCall.auth, 'Bearer test-core-token')
    assert.equal(stateCall.host, `127.0.0.1:${corePort}`)

    const startedRes = await client.peerCore(hostView.deviceId, '/api/start', {
      method: 'POST',
      body: JSON.stringify({ version: '0.3.1', profile: 'web' }),
    })
    assert.equal(startedRes.ok, true)
    assert.match(startedRes.echo, /0\.3\.1/)

    await assert.rejects(
      () => client.peerCore(hostView.deviceId, '/api/settings'),
      /core_path_not_allowed/,
    )

    // 打开远端实例：一次性票据 → 兑换成受限设备 Cookie → 303 到实例页
    const ticket = await client.peerOpenTicket(hostView.deviceId, '0.3.1@web')
    assert.match(ticket.url, /\/_dshx\/fed\/open\?t=/)
    const redeemPath = ticket.url.replace(/^https?:\/\/[^/]+/, '')
    const redeemed = await rawHttp(started.gateway.port, { path: redeemPath })
    assert.equal(redeemed.status, 303)
    assert.match(redeemed.headers.location || '', /\/_dshx\/open\//)
    const cookie = Array.isArray(redeemed.headers['set-cookie'])
      ? redeemed.headers['set-cookie'].join(';')
      : String(redeemed.headers['set-cookie'] || '')
    assert.match(cookie, /dsh-x-device=/)
    const replay = await rawHttp(started.gateway.port, { path: redeemPath })
    assert.equal(replay.status, 403)
    await assert.rejects(
      () => client.peerOpenTicket(hostView.deviceId, 'not-running@web'),
      /实例没在运行/,
    )
  } finally {
    await gw.stop()
    await new Promise((resolve) => core.close(resolve))
    rmSync(appDir, { recursive: true, force: true })
    rmSync(fedDir, { recursive: true, force: true })
    rmSync(clientDir, { recursive: true, force: true })
  }
})
