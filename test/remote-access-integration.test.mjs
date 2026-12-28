import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import dgram from 'node:dgram'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { isolateUserHome } from './isolated-home.mjs'

// 必须在导入 settings.js / server.js 前隔离用户目录，避免 APP_DIR 绑定到真实 %APPDATA%\DSH
const SUITE_ROOT = mkdtempSync(join(tmpdir(), 'dshx-remote-suite-'))
const SUITE_APP = isolateUserHome(SUITE_ROOT)
const SUITE_HOME = join(SUITE_ROOT, 'home')
const SUITE_DATA = join(SUITE_ROOT, 'data')
mkdirSync(SUITE_APP, { recursive: true })
mkdirSync(join(SUITE_HOME, 'profiles', 'web'), { recursive: true })
writeFileSync(join(SUITE_HOME, 'profiles', 'web', 'package.json'), JSON.stringify({ private: true, dsh: { profile: { bundles: [] } } }))
writeFileSync(join(SUITE_APP, 'settings.json'), JSON.stringify({ dataDir: SUITE_DATA, dshHome: SUITE_HOME, profile: 'web', seedMarket: false }))
process.env.DSH_VERSIONS_DATA = SUITE_DATA
process.env.DSH_AGENTS_HOME = join(SUITE_ROOT, 'agents')

const {
  LAN_DISCOVERY_MAGIC,
  LAN_DISCOVERY_PORT,
  createRemoteAccessController,
  rewriteDesktopAppCss,
  rewriteDesktopAppHtml,
  rewriteDesktopAppJs,
} = await import('../src/remote-access.js')
const { PILL_SCRIPT_TAG } = await import('../src/remote-gateway.js')
const { pickLanAddress } = await import('../src/lan-proxy.js')
const { safeRemoteAccess } = await import('../src/settings.js')

test.after(() => {
  try { rmSync(SUITE_ROOT, { recursive: true, force: true }) } catch { /* 忽略清理竞态 */ }
})

const PUBLIC_DIR = fileURLToPath(new URL('../src/public', import.meta.url))
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

/**
 * 启动一台模拟 dsh 实例的本地回环服务器：
 * - 校验 `GET /?token=<launchToken>` 并下发 `Set-Cookie: dsh-auth-<id>=<val>; HttpOnly`；
 * - 校验后续 HTTP / WS 请求必须携带该实例专属 `dsh-auth-<id>` Cookie 且不泄漏网关 `dsh-x-*` Cookie；
 * - 支持 `/api/ping`、HTML 首页 `/` 与 `/api/remote.mux` WebSocket 升级回显。
 */
function startFakeDshInstance({ id, launchToken }) {
  const cookieName = `dsh-auth-${id}`
  const cookieValue = `session-${id}-ok`
  const seenRequests = []
  const seenUpgrades = []
  const wsSockets = new Set()

  function hasValidCookie(cookieHeader) {
    return String(cookieHeader || '').split(';').some((part) => part.trim() === `${cookieName}=${cookieValue}`)
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    seenRequests.push({
      method: req.method,
      path: req.url,
      cookie: req.headers.cookie || '',
      authorization: req.headers.authorization || '',
      host: req.headers.host || '',
    })

    if (url.pathname === '/' && url.searchParams.get('token') === launchToken) {
      res.writeHead(303, {
        location: '/',
        'set-cookie': `${cookieName}=${cookieValue}; Path=/; HttpOnly; SameSite=Strict`,
      })
      res.end()
      return
    }

    if (!hasValidCookie(req.headers.cookie)) {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: 'dsh_unauthorized', instance: id }))
      return
    }

    if (url.pathname === '/api/ping') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, instance: id, cookie: req.headers.cookie || '' }))
      return
    }

    if (url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html><html><head><title>DSH ${id}</title></head><body><main>Instance ${id}</main></body></html>`)
      return
    }

    res.writeHead(404).end('not found')
  })

  server.on('upgrade', (req, socket) => {
    seenUpgrades.push({
      url: req.url,
      cookie: req.headers.cookie || '',
      host: req.headers.host || '',
    })
    if (!hasValidCookie(req.headers.cookie)) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
      return
    }
    const key = req.headers['sec-websocket-key'] || ''
    const accept = createHash('sha1').update(`${key}${WS_GUID}`).digest('base64')
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Upgrade: websocket\r\n'
      + 'Connection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    )
    wsSockets.add(socket)
    socket.once('close', () => wsSockets.delete(socket))
    socket.on('data', (chunk) => {
      if (!socket.destroyed) socket.write(chunk)
    })
    socket.on('error', () => {})
  })

  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      const { port } = server.address()
      resolve({
        id,
        port,
        launchToken,
        url: `http://127.0.0.1:${port}/?token=${launchToken}`,
        seenRequests,
        seenUpgrades,
        close: () => new Promise((done) => {
          for (const s of wsSockets) s.destroy()
          server.close(() => done())
          server.closeAllConnections()
        }),
      })
    })
  })
}

function rawHttpRequest(port, { method = 'GET', path = '/', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const buf = Buffer.concat(chunks)
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: buf.toString('utf8'),
          buffer: buf,
        })
      })
    })
    req.on('error', reject)
    if (body !== null) req.write(body)
    req.end()
  })
}

function openRawWebSocket(port, { path = '/api/remote.mux', cookie = '' } = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      const key = Buffer.from('dshx-test-ws-key').toString('base64')
      let reqHead = `GET ${path} HTTP/1.1\r\n`
        + `Host: 127.0.0.1:${port}\r\n`
        + 'Upgrade: websocket\r\n'
        + 'Connection: Upgrade\r\n'
        + `Sec-WebSocket-Key: ${key}\r\n`
        + 'Sec-WebSocket-Version: 13\r\n'
      if (cookie) reqHead += `Cookie: ${cookie}\r\n`
      reqHead += '\r\n'
      socket.write(reqHead)
    })

    let buf = Buffer.alloc(0)
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk])
      const idx = buf.indexOf('\r\n\r\n')
      if (idx === -1) return
      socket.off('data', onData)
      const headText = buf.subarray(0, idx).toString('utf8')
      const rest = buf.subarray(idx + 4)
      const statusMatch = /^HTTP\/1\.1 (\d+)/.exec(headText)
      resolve({
        status: statusMatch ? Number(statusMatch[1]) : 0,
        headText,
        rest,
        socket,
      })
    }
    socket.on('data', onData)
    socket.once('error', reject)
  })
}

function extractCookiePair(setCookieHeader, name) {
  const list = [].concat(setCookieHeader || [])
  for (const raw of list) {
    const first = String(raw).split(';', 1)[0].trim()
    if (first.startsWith(`${name}=`)) return first
  }
  return ''
}

function createFakeSpawn({ emitQuickUrl = 'https://demo-dshx.trycloudflare.com', emitLocation = 'hkg05' } = {}) {
  const spawned = []
  const spawnFn = (bin, args, opts) => {
    const child = new EventEmitter()
    child.pid = 42000 + spawned.length
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.exitCode = null
    child.signalCode = null
    child.kill = () => {
      if (child.exitCode === null) {
        child.exitCode = 0
        queueMicrotask(() => {
          child.emit('exit', 0, null)
          child.emit('close', 0, null)
        })
      }
      return true
    }
    spawned.push({ bin, args, env: opts?.env || {}, child })
    setTimeout(() => {
      if (child.exitCode !== null) return
      if (emitQuickUrl) {
        child.stderr.write(`INF |  ${emitQuickUrl}  |\n`)
      }
      child.stderr.write(`INF Registered tunnel connection connIndex=0 location=${emitLocation}\n`)
    }, 20)
    return child
  }
  return { spawnFn, spawned }
}

test('safeRemoteAccess：默认关闭、严格校验非法值并始终剥离 tunnel.token 防止明文落盘', () => {
  const def = safeRemoteAccess(undefined)
  assert.equal(def.enabled, false)
  assert.equal(def.gatewayPort, 0)
  assert.equal(def.bindLan, false)
  assert.equal(def.lanHost, '')
  assert.equal(def.tunnel.mode, 'quick')
  assert.equal('token' in def.tunnel, false)

  const stripped = safeRemoteAccess({
    enabled: true,
    gatewayPort: 3890,
    bindLan: true,
    customPublicUrl: 'https://dsh.example.com/',
    tunnel: {
      enabled: true,
      mode: 'token',
      token: 'SHOULD_NEVER_PERSIST',
      publicUrl: 'https://tun.example.com/',
      edgeIPVersion: '4',
      protocol: 'http2',
    },
  }, { strict: true })
  assert.equal(stripped.gatewayPort, 3890)
  assert.equal(stripped.customPublicUrl, 'https://dsh.example.com')
  assert.equal(stripped.tunnel.publicUrl, 'https://tun.example.com')
  assert.equal('token' in stripped.tunnel, false)

  assert.throws(() => safeRemoteAccess({ gatewayPort: 70000 }, { strict: true }))
  assert.throws(() => safeRemoteAccess({ customPublicUrl: 'ftp://bad.example.com' }, { strict: true }))
  assert.throws(() => safeRemoteAccess({ tunnel: { mode: 'bogus' } }, { strict: true }))

  // 局域网地址：合法的 IPv4 原样保留；回环 / 通配这些绑了也没人能连的值在读盘时退回自动、保存时拒掉
  assert.equal(safeRemoteAccess({ lanHost: '192.168.31.76' }, { strict: true }).lanHost, '192.168.31.76')
  assert.equal(safeRemoteAccess({ lanHost: ' 10.0.0.9 ' }).lanHost, '10.0.0.9')
  assert.equal(safeRemoteAccess({ lanHost: '127.0.0.1' }).lanHost, '')
  assert.equal(safeRemoteAccess({ lanHost: 'localhost' }).lanHost, '')
  assert.throws(() => safeRemoteAccess({ lanHost: '0.0.0.0' }, { strict: true }), /局域网地址/)

  // 自定义 DNS 解析器：cloudflared 只认 address:port（IPv6 需方括号），漏端口会直接起不来（Issue #173）
  const dns = (value, strict = true) => safeRemoteAccess({ tunnel: { dnsResolvers: value } }, { strict }).tunnel.dnsResolvers
  assert.equal(dns('223.5.5.5:53,119.29.29.29:53'), '223.5.5.5:53,119.29.29.29:53')
  assert.equal(dns(' 223.5.5.5:53 ,  119.29.29.29:53 '), '223.5.5.5:53,119.29.29.29:53')
  assert.equal(dns('1.1.1.1:53,1.1.1.1:53'), '1.1.1.1:53')
  assert.equal(dns('[2400:3200::1]:53'), '[2400:3200::1]:53')
  assert.equal(dns('   '), '')
  // 漏端口 / 写域名 / 裸 IPv6 / 端口越界：保存时报错，读盘时退回系统 DNS
  assert.throws(() => dns('223.5.5.5'), /DNS 解析器/)
  assert.throws(() => dns('dns.alidns.com:53'), /DNS 解析器/)
  assert.throws(() => dns('2400:3200::1:53'), /DNS 解析器/)
  assert.throws(() => dns('223.5.5.5:70000'), /DNS 解析器/)
  assert.equal(dns('223.5.5.5', false), '')
  assert.equal(dns('223.5.5.5:53,dns.alidns.com:53', false), '')
  // 超过 cloudflared 的 10 条上限
  const eleven = Array.from({ length: 11 }, (_, i) => `223.5.5.${i + 1}:53`).join(',')
  assert.throws(() => dns(eleven), /最多 10 条/)
  assert.equal(dns(eleven, false), '')
})

test('端到端离线集成：配对扫码 → 多实例切换与认证桥接 → 胶囊注入 → WS 短票据 → 吊销即断 → 静态壳与隧道托管', async () => {
  const appDir = mkdtempSync(join(tmpdir(), 'dshx-remote-int-'))
  const dshA = await startFakeDshInstance({ id: 'a', launchToken: 'tok-instance-a' })
  const dshB = await startFakeDshInstance({ id: 'b', launchToken: 'tok-instance-b' })

  let settingsState = { remoteAccess: safeRemoteAccess({ enabled: true, bindLan: false }) }
  const startCalls = []
  const stopCalls = []
  const { spawnFn, spawned } = createFakeSpawn()

  const fakeInstances = () => [
    {
      key: '0.2.2@web',
      version: '0.2.2',
      profile: 'web',
      name: 'DSH A',
      status: 'running',
      ready: true,
      port: dshA.port,
      url: dshA.url,
      startedAt: Date.now() - 5000,
      target: 'local',
    },
    {
      key: '0.2.2@work',
      version: '0.2.2',
      profile: 'work',
      name: 'DSH B',
      status: 'running',
      ready: true,
      port: dshB.port,
      url: dshB.url,
      startedAt: Date.now() - 2000,
      target: { type: 'wsl', label: 'Ubuntu' },
    },
  ]

  const fakeLaunches = () => [
    { id: '0000000000000000', name: 'DSH A', version: '0.2.2', profile: 'web', target: 'local', runningKey: '0.2.2@web' },
    { id: '1111111111111111', name: 'DSH Idle', version: '0.2.2', profile: 'idle', target: 'local', runningKey: '' },
  ]

  const ctrl = createRemoteAccessController({
    appDir,
    publicDir: PUBLIC_DIR,
    getSettings: () => settingsState,
    updateSettings: async (next) => { settingsState = { ...settingsState, remoteAccess: next } },
    getHostInfo: () => ({ hostName: 'Dev-Box', version: '0.9.9-test' }),
    getInstances: fakeInstances,
    getLaunches: fakeLaunches,
    startLaunch: async (params) => { startCalls.push(params); return { started: true } },
    stopInstance: async (params) => { stopCalls.push(params) },
    getLogs: ({ key, limit }) => [`[${key}] boot ok`, `[${key}] ready`].slice(-limit),
    pickLanAddressFn: () => '',
    probeEdgeFn: async () => ({ v4RttMs: 42, v6RttMs: 118, polluted: [], chosen: '4', fakeIPDetected: false }),
    tunnelOptions: {
      spawnFn,
      ensureBinaryFn: async () => '/fake/cloudflared',
      probeFn: async () => ({ v4RttMs: 42, v6RttMs: 118, polluted: [], chosen: '4', fakeIPDetected: false }),
    },
  })

  try {
    // 1. 启动控制器，确认网关监听就绪
    const started = await ctrl.start()
    assert.equal(started.gateway.running, true)
    assert.ok(started.gateway.port > 0)
    const gwPort = started.gateway.port

    // 2. 公开健康检查（带 CORS 测速头）与手机 PWA 静态壳（含 icon.png 与 sw.js 作用域头）
    const healthRes = await rawHttpRequest(gwPort, { path: '/_dshx/api/health' })
    assert.equal(healthRes.status, 200)
    assert.equal(healthRes.headers['access-control-allow-origin'], '*')
    const healthJson = JSON.parse(healthRes.body)
    assert.equal(healthJson.ok, true)
    assert.equal(healthJson.hostName, 'Dev-Box')
    assert.equal(healthJson.version, '0.9.9-test')

    const mRedirect = await rawHttpRequest(gwPort, { path: '/_dshx/m?pair=abc' })
    assert.equal(mRedirect.status, 302)
    assert.equal(mRedirect.headers.location, '/_dshx/app/?pair=abc')

    const mSlashRedirect = await rawHttpRequest(gwPort, { path: '/_dshx/m/' })
    assert.equal(mSlashRedirect.status, 302)
    assert.equal(mSlashRedirect.headers.location, '/_dshx/app/')
    assert.equal(mSlashRedirect.headers['cache-control'], 'no-store')
    assert.equal(mSlashRedirect.headers['referrer-policy'], 'no-referrer')
    assert.equal(mSlashRedirect.headers['x-frame-options'], 'DENY')
    assert.equal(mSlashRedirect.headers['x-content-type-options'], 'nosniff')

    // 未配对直接访问统一入口 `/_dshx/app/` 返回同一份桌面端 index.html + 未配对标志
    const appUnpaired = await rawHttpRequest(gwPort, { path: '/_dshx/app/' })
    assert.equal(appUnpaired.status, 200)
    assert.match(appUnpaired.headers['content-type'], /text\/html/i)
    assert.equal(appUnpaired.headers['cache-control'], 'no-store')
    assert.equal(appUnpaired.headers['referrer-policy'], 'no-referrer')
    assert.equal(appUnpaired.headers['x-frame-options'], 'DENY')
    assert.equal(appUnpaired.headers['x-content-type-options'], 'nosniff')
    assert.ok(appUnpaired.body.includes('window.__DSHX_REMOTE_DESKTOP__=true'))
    assert.ok(appUnpaired.body.includes('window.__DSHX_REMOTE_UNPAIRED__=true'))
    assert.ok(appUnpaired.body.includes('id="launcherBoot"'))
    assert.equal(appUnpaired.body.includes('__APP_VERSION__'), false)
    assert.equal(appUnpaired.body.includes('__APP_THEME__'), false)

    const mIcon = await rawHttpRequest(gwPort, { path: '/_dshx/m/icon.png' })
    assert.equal(mIcon.status, 200)
    assert.equal(mIcon.headers['content-type'], 'image/png')
    assert.ok(mIcon.buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])), 'icon.png 应为有效 PNG')

    const mSw = await rawHttpRequest(gwPort, { path: '/_dshx/m/sw.js' })
    assert.equal(mSw.status, 200)
    assert.equal(mSw.headers['service-worker-allowed'], '/')

    // 路径穿越必须被拦截
    const traversal = await rawHttpRequest(gwPort, { path: '/_dshx/m/..%2F..%2Fserver.js' })
    assert.ok(traversal.status === 403 || traversal.status === 404)

    // 未配对请求控制面 API 返回 401
    const unauthInst = await rawHttpRequest(gwPort, { path: '/_dshx/api/instances' })
    assert.equal(unauthInst.status, 401)

    // 3. 生成配对会话并校验紧凑低密度 QR URL（#pair=<code>，长度远低于旧 base64 JSON）与统一入口完全兼容
    const pairing = ctrl.createPairing()
    assert.ok(pairing.code.length >= 32)
    assert.ok(pairing.expiresAt > Date.now())
    assert.match(pairing.svg, /^<svg\b[\s\S]*<\/svg>$/)
    assert.ok(pairing.url.length < 240, `紧凑扫码链接应控制长度以保证低密度二维码，实际 ${pairing.url.length}`)
    const parsedUrl = new URL(pairing.url)
    assert.equal(parsedUrl.pathname, '/_dshx/app/')
    assert.equal(parsedUrl.search, '')
    const hashParams = new URLSearchParams(parsedUrl.hash.replace(/^#/, ''))
    assert.equal(hashParams.get('pair'), pairing.code)

    // 4. 完成配对，获取 HttpOnly 设备 Cookie，并验证一次性码防重放
    const pairRes = await rawHttpRequest(gwPort, {
      method: 'POST',
      path: '/_dshx/api/pair/complete',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        code: pairing.code,
        deviceName: 'iPhone 16 Pro',
        platform: 'ios',
        deviceKey: 'devkey_0123456789abcdef01234567',
      }),
    })
    assert.equal(pairRes.status, 200)
    const pairData = JSON.parse(pairRes.body)
    assert.equal(pairData.ok, true)
    assert.equal(pairData.device.deviceName, 'iPhone 16 Pro')
    assert.ok(pairData.token)
    assert.equal(pairData.host.hostName, 'Dev-Box')

    const deviceCookie = extractCookiePair(pairRes.headers['set-cookie'], 'dsh-x-device')
    assert.ok(deviceCookie.startsWith('dsh-x-device=tok_'))
    assert.match(String(pairRes.headers['set-cookie']), /HttpOnly/i)

    // 重放同一个配对码必须被拒绝
    const replayRes = await rawHttpRequest(gwPort, {
      method: 'POST',
      path: '/_dshx/api/pair/complete',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: pairing.code, deviceName: 'Evil' }),
    })
    assert.equal(replayRes.status, 401)

    // 5. 校验已鉴权控制面接口（session/bootstrap / me / instances / logs / start / stop / devices）
    const unauthBoot = await rawHttpRequest(gwPort, { method: 'POST', path: '/_dshx/api/session/bootstrap' })
    assert.equal(unauthBoot.status, 401)

    const cookieOnlyBoot = await rawHttpRequest(gwPort, {
      method: 'POST',
      path: '/_dshx/api/session/bootstrap',
      headers: { cookie: deviceCookie, origin: `http://127.0.0.1:${gwPort}` },
    })
    assert.equal(cookieOnlyBoot.status, 403)
    assert.equal(JSON.parse(cookieOnlyBoot.body).error, 'bearer_required')

    const bearerBoot = await rawHttpRequest(gwPort, {
      method: 'POST',
      path: '/_dshx/api/session/bootstrap',
      headers: { authorization: `Bearer ${pairData.token}` },
    })
    assert.equal(bearerBoot.status, 200)
    const bootData = JSON.parse(bearerBoot.body)
    assert.equal(bootData.ok, true)
    assert.equal(bootData.device.deviceId, pairData.device.deviceId)
    const bootstrappedCookie = extractCookiePair(bearerBoot.headers['set-cookie'], 'dsh-x-device')
    assert.ok(bootstrappedCookie.startsWith('dsh-x-device=tok_'))
    assert.match(String(bearerBoot.headers['set-cookie']), /HttpOnly/i)

    const meRes = await rawHttpRequest(gwPort, { path: '/_dshx/api/me', headers: { cookie: bootstrappedCookie } })
    assert.equal(meRes.status, 200)
    assert.equal(JSON.parse(meRes.body).device.deviceId, pairData.device.deviceId)

    // 5b. 校验原生通知队列：?init=1 基线游标、增量拉取、审批/错误分类、重启 boot 重置与测试通知接口
    const initNoticeRes = await rawHttpRequest(gwPort, {
      path: '/_dshx/api/notices?init=1',
      headers: { authorization: `Bearer ${pairData.token}` },
    })
    assert.equal(initNoticeRes.status, 200)
    const initNoticeData = JSON.parse(initNoticeRes.body)
    assert.equal(initNoticeData.ok, true)
    assert.ok(initNoticeData.boot)
    assert.deepEqual(initNoticeData.notices, [])

    ctrl.pushNotice({
      title: '等你确认',
      body: 'bash 需要你确认：运行部署脚本',
      instanceKey: '0.2.2@web',
      instanceName: 'DSH A',
    })
    ctrl.pushNotice({
      title: '任务失败',
      body: '错误：上游超时',
      instanceKey: '0.2.2@work',
    })

    const pullNoticeRes = await rawHttpRequest(gwPort, {
      path: `/_dshx/api/notices?boot=${encodeURIComponent(initNoticeData.boot)}&since=${initNoticeData.seq}`,
      headers: { authorization: `Bearer ${pairData.token}` },
    })
    assert.equal(pullNoticeRes.status, 200)
    const pullNoticeData = JSON.parse(pullNoticeRes.body)
    assert.equal(pullNoticeData.reset, false)
    assert.equal(pullNoticeData.notices.length, 2)
    assert.equal(pullNoticeData.notices[0].kind, 'approval')
    assert.equal(pullNoticeData.notices[0].instanceKey, '0.2.2@web')
    assert.equal(pullNoticeData.notices[1].kind, 'error')

    const testNoticeRes = await rawHttpRequest(gwPort, {
      method: 'POST',
      path: '/_dshx/api/notices/test',
      headers: { authorization: `Bearer ${pairData.token}` },
    })
    assert.equal(testNoticeRes.status, 200)
    assert.equal(JSON.parse(testNoticeRes.body).notice.kind, 'done')

    const resetNoticeRes = await rawHttpRequest(gwPort, {
      path: '/_dshx/api/notices?boot=stale_boot_id&since=9999',
      headers: { authorization: `Bearer ${pairData.token}` },
    })
    assert.equal(resetNoticeRes.status, 200)
    assert.equal(JSON.parse(resetNoticeRes.body).reset, true)
    assert.equal(JSON.parse(resetNoticeRes.body).notices.length, 3)

    const instRes = await rawHttpRequest(gwPort, { path: '/_dshx/api/instances', headers: { cookie: deviceCookie } })
    assert.equal(instRes.status, 200)
    const instData = JSON.parse(instRes.body)
    assert.equal(instData.instances.length, 2)
    assert.equal(instData.launches.length, 2)
    // 绝不把 dsh launchToken 或带 token 的原地址泄漏给手机前端
    assert.equal(instRes.body.includes('tok-instance-a'), false)
    assert.equal(instRes.body.includes('tok-instance-b'), false)

    const logsRes = await rawHttpRequest(gwPort, {
      path: `/_dshx/api/logs?key=${encodeURIComponent('0.2.2@web')}&limit=10`,
      headers: { cookie: deviceCookie },
    })
    assert.equal(logsRes.status, 200)
    assert.deepEqual(JSON.parse(logsRes.body).lines, ['[0.2.2@web] boot ok', '[0.2.2@web] ready'])

    const startRes = await rawHttpRequest(gwPort, {
      method: 'POST',
      path: '/_dshx/api/instances/start',
      headers: {
        cookie: deviceCookie,
        origin: `http://127.0.0.1:${gwPort}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ launchId: '1111111111111111' }),
    })
    assert.equal(startRes.status, 200)
    assert.equal(startCalls[0].launchId, '1111111111111111')

    const stopRes = await rawHttpRequest(gwPort, {
      method: 'POST',
      path: '/_dshx/api/instances/stop',
      headers: {
        cookie: deviceCookie,
        origin: `http://127.0.0.1:${gwPort}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ key: '0.2.2@work' }),
    })
    assert.equal(stopRes.status, 200)
    assert.equal(stopCalls[0].key, '0.2.2@work')

    // 6. 打开实例 A -> 代理 /api/ping 命中 A 且首页 HTML 自动注入 pill.js
    const openA = await rawHttpRequest(gwPort, {
      path: `/_dshx/open/${encodeURIComponent('0.2.2@web')}`,
      headers: { cookie: deviceCookie },
    })
    assert.equal(openA.status, 303)
    assert.equal(openA.headers.location, '/')
    const instACookie = extractCookiePair(openA.headers['set-cookie'], 'dsh-x-instance')
    assert.ok(instACookie.startsWith('dsh-x-instance='))

    const pingA = await rawHttpRequest(gwPort, {
      path: '/api/ping',
      headers: { cookie: `${deviceCookie}; ${instACookie}` },
    })
    assert.equal(pingA.status, 200)
    const pingAData = JSON.parse(pingA.body)
    assert.equal(pingAData.instance, 'a')
    // 网关必须剥离 dsh-x-* Cookie，只向上游发实例 A 自己的 dsh-auth-a
    assert.equal(pingAData.cookie.includes('dsh-x-device'), false)
    assert.equal(pingAData.cookie.includes('dsh-auth-a=session-a-ok'), true)

    const htmlA = await rawHttpRequest(gwPort, {
      path: '/',
      headers: {
        cookie: `${deviceCookie}; ${instACookie}`,
        accept: 'text/html',
      },
    })
    assert.equal(htmlA.status, 200)
    assert.ok(htmlA.body.includes('Instance a'))
    assert.ok(htmlA.body.includes(`${PILL_SCRIPT_TAG}</body>`))

    // 7. 切换到实例 B -> 代理 /api/ping 命中 B 且 Cookie 严格隔离
    const openB = await rawHttpRequest(gwPort, {
      path: `/_dshx/open/${encodeURIComponent('0.2.2@work')}`,
      headers: { cookie: deviceCookie },
    })
    assert.equal(openB.status, 303)
    const instBCookie = extractCookiePair(openB.headers['set-cookie'], 'dsh-x-instance')

    const pingB = await rawHttpRequest(gwPort, {
      path: '/api/ping',
      headers: { cookie: `${deviceCookie}; ${instBCookie}` },
    })
    assert.equal(pingB.status, 200)
    const pingBData = JSON.parse(pingB.body)
    assert.equal(pingBData.instance, 'b')
    assert.equal(pingBData.cookie.includes('dsh-auth-a'), false)
    assert.equal(pingBData.cookie.includes('dsh-auth-b=session-b-ok'), true)

    // 8. 签发一次性 WS 短票据并建立 /api/remote.mux 连接 -> 吊销设备后 WS 立刻断开且后续请求 401
    const ticketRes = await rawHttpRequest(gwPort, {
      method: 'POST',
      path: '/_dshx/api/ws-ticket',
      headers: {
        cookie: deviceCookie,
        origin: `http://127.0.0.1:${gwPort}`,
      },
    })
    assert.equal(ticketRes.status, 200)
    const { ticket } = JSON.parse(ticketRes.body)
    assert.ok(ticket && ticket.length === 40)

    const ws = await openRawWebSocket(gwPort, {
      path: `/api/remote.mux?ws_ticket=${ticket}`,
      cookie: instBCookie,
    })
    assert.equal(ws.status, 101)
    // 上游 dsh 不应收到 ws_ticket 参数
    assert.equal(dshB.seenUpgrades[0].url, '/api/remote.mux')

    // 验证双向数据通道正常
    const echoPromise = new Promise((resolve) => {
      if (ws.rest.length) { resolve(ws.rest.toString('utf8')); return }
      ws.socket.once('data', (chunk) => resolve(chunk.toString('utf8')))
    })
    ws.socket.write('hello-mux')
    assert.equal(await echoPromise, 'hello-mux')

    // 重命名设备 -> 再吊销设备，确认 WS 在极短时间内被网关主动断开
    const renamed = ctrl.renameDevice(pairData.device.deviceId, '我的主力手机')
    assert.equal(renamed.deviceName, '我的主力手机')

    const wsClosed = new Promise((resolve) => ws.socket.once('close', () => resolve(true)))
    ctrl.revokeDevice(pairData.device.deviceId)
    const closedResult = await Promise.race([
      wsClosed,
      new Promise((resolve) => setTimeout(() => resolve(false), 1500)),
    ])
    assert.equal(closedResult, true, '吊销设备后活跃 WebSocket 应立即断开')

    const afterRevokeMe = await rawHttpRequest(gwPort, { path: '/_dshx/api/me', headers: { cookie: deviceCookie } })
    assert.equal(afterRevokeMe.status, 401)
    const afterRevokeProxy = await rawHttpRequest(gwPort, {
      path: '/api/ping',
      headers: { cookie: `${deviceCookie}; ${instBCookie}` },
    })
    assert.equal(afterRevokeProxy.status, 401)

    // 9. 验证隧道敏感 Token 加密隔离（不进 settings、不进状态响应）+ 边缘测速 + 启停隧道
    const tokenStatus = await ctrl.applyConfig({
      tunnel: {
        mode: 'token',
        token: 'eyJhIjoiU0VDUkVUX1RPS0VOXzEyMzQ1In0=',
        publicUrl: 'https://my-dsh.example.com',
      },
    })
    assert.equal(tokenStatus.config.tunnel.hasToken, true)
    assert.equal(JSON.stringify(tokenStatus).includes('eyJhIjoiU0VDUkVUX1RPS0VOXzEyMzQ1In0='), false)
    assert.equal(JSON.stringify(settingsState).includes('eyJhIjoiU0VDUkVUX1RPS0VOXzEyMzQ1In0='), false)
    const tokenFilePath = join(appDir, 'cf-tunnel-token.json')
    assert.equal(existsSync(tokenFilePath), true)
    assert.equal(readFileSync(tokenFilePath, 'utf8').includes('eyJhIjoiU0VDUkVUX1RPS0VOXzEyMzQ1In0='), false, '落盘文件须加密而非明文')

    const probeRes = await ctrl.probeEdge()
    assert.equal(probeRes.ok, true)
    assert.equal(probeRes.edgeProbe.chosen, '4')

    const startTun = await ctrl.startTunnel()
    assert.equal(startTun.ok, true)
    assert.equal(spawned.length, 1)
    assert.equal(spawned[0].env.TUNNEL_TOKEN, 'eyJhIjoiU0VDUkVUX1RPS0VOXzEyMzQ1In0=')
    assert.equal(spawned[0].args.includes('eyJhIjoiU0VDUkVUX1RPS0VOXzEyMzQ1In0='), false)

    // 等假 cloudflared 输出注册日志
    await new Promise((r) => setTimeout(r, 60))
    assert.equal(ctrl.getStatus().tunnel.state, 'running')
    assert.deepEqual(ctrl.getStatus().tunnel.locations, ['hkg05'])

    await ctrl.stopTunnel()
    assert.equal(ctrl.getStatus().tunnel.state, 'stopped')

    const cleared = await ctrl.applyConfig({ tunnel: { clearToken: true } })
    assert.equal(cleared.config.tunnel.hasToken, false)
  } finally {
    await ctrl.stop()
    await dshA.close()
    await dshB.close()
    rmSync(appDir, { recursive: true, force: true })
  }
})

test('桌面管理页 /api/remote-access/* 路由端到端：默认关闭、CSRF 防护、配置与设备全生命周期、停服清理', async (t) => {
  const probe = net.createServer()
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const port = probe.address().port
  await new Promise((resolve) => probe.close(resolve))

  process.env.PORT = String(port)

  const server = await import('../src/server.js')
  const base = await server.startServer()
  t.after(async () => {
    await server.stopAll()
  })

  // 1. 默认状态：远程访问关闭，不监听网关端口
  const initialRes = await fetch(`${base}/api/remote-access/status`)
  assert.equal(initialRes.status, 200)
  const initial = await initialRes.json()
  assert.equal(initial.config.enabled, false)
  assert.equal(initial.gateway.running, false)
  assert.equal(initial.config.tunnel.hasToken, false)

  // 2. 跨站写请求必须被 sameSiteRequest 拦截返回 403
  const csrfRes = await fetch(`${base}/api/remote-access/config`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
    body: JSON.stringify({ enabled: true }),
  })
  assert.equal(csrfRes.status, 403)

  // 3. 启用远程网关并保存敏感 Tunnel Token（验证不进 settings.json 明文）
  const secretToken = 'eyJ0ZXN0Ijoic2VydmVyX3NlY3JldF90b2tlbiJ9'
  const cfgRes = await fetch(`${base}/api/remote-access/config`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({
      enabled: true,
      bindLan: false,
      customPublicUrl: 'https://dsh.example.com/',
      tunnel: { mode: 'token', token: secretToken, publicUrl: 'https://cf.example.com/' },
    }),
  })
  assert.equal(cfgRes.status, 200)
  const cfgData = await cfgRes.json()
  assert.equal(cfgData.config.enabled, true)
  assert.equal(cfgData.gateway.running, true)
  assert.ok(cfgData.gateway.port > 0)
  assert.equal(cfgData.config.tunnel.hasToken, true)
  assert.equal(JSON.stringify(cfgData).includes(secretToken), false)
  assert.equal(readFileSync(join(SUITE_APP, 'settings.json'), 'utf8').includes(secretToken), false)

  // 4. 生成配对二维码 -> 向真实启动的远程网关完成配对
  const pairCreateRes = await fetch(`${base}/api/remote-access/pair`, {
    method: 'POST',
    headers: { origin: base },
  })
  assert.equal(pairCreateRes.status, 200)
  const { pairing } = await pairCreateRes.json()
  assert.ok(pairing.code && pairing.svg.startsWith('<svg'))

  const mobilePairRes = await fetch(`${cfgData.gateway.localUrl}/_dshx/api/pair/complete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: pairing.code, deviceName: 'Pixel 9', platform: 'android' }),
  })
  assert.equal(mobilePairRes.status, 200)
  const mobilePaired = await mobilePairRes.json()
  const devId = mobilePaired.device.deviceId
  const mobileAuthHeaders = {
    authorization: `Bearer ${mobilePaired.token}`,
    'content-type': 'application/json',
  }

  // 4b. 真实 server.js 接线端到端：外观同步、启动项 CRUD、设备改名、版本/插件/MCP/技能/云同步脱敏与启动器日志
  const saveAppearanceRes = await fetch(`${base}/api/settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ themePreset: 'violet', fontPreset: 'mono', fontScale: 'compact' }),
  })
  assert.equal(saveAppearanceRes.status, 200)

  const serverMeRes = await fetch(`${cfgData.gateway.localUrl}/_dshx/api/me`, { headers: mobileAuthHeaders })
  assert.equal(serverMeRes.status, 200)
  const serverMe = await serverMeRes.json()
  assert.deepEqual(serverMe.host.appearance, {
    themePreset: 'violet',
    fontPreset: 'mono',
    fontScale: 'compact',
  })

  // 写入含密钥的 MCP、本地技能与 S3/WebDAV 同步配置，验证通过真实 server.js 读取时零敏感信息泄漏
  const mcpSaveRes = await fetch(`${base}/api/mcp/save`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({
      profile: 'web',
      serverName: 'demo-http',
      transport: 'streamable-http',
      url: 'https://mcpuser:mcppass@mcp.example.com/v1/mcp?token=SECRET_MCP_QUERY',
      headers: { Authorization: 'Bearer SECRET_MCP_HEADER_VAL' },
    }),
  })
  assert.equal(mcpSaveRes.status, 200)
  const mcpStdioRes = await fetch(`${base}/api/mcp/save`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({
      profile: 'web',
      serverName: 'demo-stdio',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '--api-key=SECRET_STDIO_ARG', 'demo-mcp'],
      env: { API_TOKEN: 'SECRET_STDIO_ENV_VAL' },
    }),
  })
  assert.equal(mcpStdioRes.status, 200)

  const remoteMcpRes = await fetch(`${cfgData.gateway.localUrl}/_dshx/api/mcp?profile=web`, { headers: mobileAuthHeaders })
  assert.equal(remoteMcpRes.status, 200)
  const remoteMcpText = await remoteMcpRes.text()
  for (const forbidden of ['mcppass', 'mcpuser', 'SECRET_MCP_QUERY', 'SECRET_MCP_HEADER_VAL', 'SECRET_STDIO_ARG', 'SECRET_STDIO_ENV_VAL', 'API_TOKEN']) {
    assert.equal(remoteMcpText.includes(forbidden), false, `真实 server.js /_dshx/api/mcp 不应泄漏 ${forbidden}`)
  }
  const remoteMcp = JSON.parse(remoteMcpText)
  const httpSrv = remoteMcp.servers.find((s) => s.serverName === 'demo-http')
  const stdioSrv = remoteMcp.servers.find((s) => s.serverName === 'demo-stdio')
  assert.equal(httpSrv.url, 'https://mcp.example.com/v1/mcp')
  assert.equal(httpSrv.enabled, true)
  assert.equal(stdioSrv.command, 'npx')
  assert.equal(stdioSrv.envCount, 1)

  const remoteMcpToggleRes = await fetch(`${cfgData.gateway.localUrl}/_dshx/api/mcp/toggle`, {
    method: 'POST',
    headers: mobileAuthHeaders,
    body: JSON.stringify({ serverName: 'demo-http', enabled: false, profile: 'web' }),
  })
  assert.equal(remoteMcpToggleRes.status, 200)
  const toggledMcp = await remoteMcpToggleRes.json()
  assert.equal(toggledMcp.ok, true)
  assert.equal(toggledMcp.servers.find((s) => s.serverName === 'demo-http').enabled, false)

  // 创建真实本地技能并验证零 OS 绝对路径泄漏 + 开关生效
  const skillDir = join(SUITE_HOME, 'profiles', 'web', 'skills', 'demo-skill')
  mkdirSync(skillDir, { recursive: true })
  writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: demo-skill\ndescription: Demo skill description\n---\n\nBody\n')

  const remoteSkillsRes = await fetch(`${cfgData.gateway.localUrl}/_dshx/api/skills?profile=web`, { headers: mobileAuthHeaders })
  assert.equal(remoteSkillsRes.status, 200)
  const remoteSkillsText = await remoteSkillsRes.text()
  assert.equal(remoteSkillsText.includes(SUITE_HOME), false, '真实 /_dshx/api/skills 不应泄漏 SUITE_HOME 路径')
  assert.equal(remoteSkillsText.includes(SUITE_ROOT), false, '真实 /_dshx/api/skills 不应泄漏 SUITE_ROOT 路径')
  const remoteSkills = JSON.parse(remoteSkillsText)
  assert.equal(remoteSkills.ok, true)
  const demoSkill = remoteSkills.skills.find((s) => s.name === 'demo-skill')
  assert.ok(demoSkill)
  assert.equal(demoSkill.path, 'demo-skill/SKILL.md')
  assert.equal(demoSkill.root, 'dsh')
  assert.equal(demoSkill.enabled, true)

  const toggleSkillRes = await fetch(`${cfgData.gateway.localUrl}/_dshx/api/skills/toggle`, {
    method: 'POST',
    headers: mobileAuthHeaders,
    body: JSON.stringify({ root: 'dsh', path: 'demo-skill/SKILL.md', enabled: false, profile: 'web' }),
  })
  assert.equal(toggleSkillRes.status, 200)
  const toggleSkillData = await toggleSkillRes.json()
  assert.equal(toggleSkillData.skills.find((s) => s.name === 'demo-skill').enabled, false)

  const localSkillRes = await fetch(`${cfgData.gateway.localUrl}/_dshx/api/skills/local`, {
    method: 'POST',
    headers: mobileAuthHeaders,
    body: JSON.stringify({ enabled: true, profile: 'web' }),
  })
  assert.equal(localSkillRes.status, 200)
  assert.equal((await localSkillRes.json()).localSkills, true)

  // 保存含 S3 与 WebDAV 凭据的同步配置，验证 /_dshx/api/sync 绝不泄漏凭据或本机路径
  const saveSyncRes = await fetch(`${base}/api/sync/save`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({
      s3: {
        endpoint: 'https://s3.example.com',
        bucket: 'dsh-bucket',
        prefix: 'team',
        accessKeyId: 'AKIA_SERVER_KEY_ID',
        secretAccessKey: 'SERVER_S3_SECRET_VALUE',
        sessionToken: 'SERVER_S3_SESSION_TOKEN',
      },
      webdav: {
        url: 'https://dav.example.com/dav/dsh',
        username: 'SERVER_DAV_USER',
        password: 'SERVER_DAV_PASSWORD',
      },
      sync: { store: 's3', scopes: ['sessions', 'plugins'], policy: 'skip' },
    }),
  })
  assert.equal(saveSyncRes.status, 200)

  const remoteSyncRes = await fetch(`${cfgData.gateway.localUrl}/_dshx/api/sync`, { headers: mobileAuthHeaders })
  assert.equal(remoteSyncRes.status, 200)
  const remoteSyncText = await remoteSyncRes.text()
  for (const forbidden of [
    'AKIA_SERVER_KEY_ID',
    'SERVER_S3_SECRET_VALUE',
    'SERVER_S3_SESSION_TOKEN',
    'SERVER_DAV_USER',
    'SERVER_DAV_PASSWORD',
    SUITE_HOME,
    SUITE_ROOT,
  ]) {
    assert.equal(remoteSyncText.includes(forbidden), false, `真实 /_dshx/api/sync 不应泄漏 ${forbidden}`)
  }
  const remoteSync = JSON.parse(remoteSyncText)
  assert.equal(remoteSync.ok, true)
  assert.equal(remoteSync.store, 's3')
  assert.equal(remoteSync.configured, true)
  assert.equal(remoteSync.remoteUrl, 'https://s3.example.com/dsh-bucket/team')
  assert.deepEqual(remoteSync.scopes, ['sessions', 'plugins'])

  const remoteSyncStopRes = await fetch(`${cfgData.gateway.localUrl}/_dshx/api/sync/stop`, {
    method: 'POST',
    headers: mobileAuthHeaders,
  })
  assert.equal(remoteSyncStopRes.status, 200)
  assert.equal((await remoteSyncStopRes.json()).stopped, false)

  // 版本、插件、启动项 CRUD、手机端设备重命名与启动器系统日志
  const remoteVerRes = await fetch(`${cfgData.gateway.localUrl}/_dshx/api/versions`, { headers: mobileAuthHeaders })
  assert.equal(remoteVerRes.status, 200)
  const remoteVer = await remoteVerRes.json()
  assert.equal(remoteVer.ok, true)
  assert.ok(Array.isArray(remoteVer.installed))
  assert.ok(remoteVer.profiles.includes('web'))
  assert.equal(remoteVer.activeProfile, 'web')

  const remotePluginsRes = await fetch(`${cfgData.gateway.localUrl}/_dshx/api/plugins?profile=web`, { headers: mobileAuthHeaders })
  assert.equal(remotePluginsRes.status, 200)
  const remotePlugins = await remotePluginsRes.json()
  assert.equal(remotePlugins.ok, true)
  assert.equal(remotePlugins.profile, 'web')
  assert.ok(Array.isArray(remotePlugins.plugins))

  const createLaunchRes = await fetch(`${cfgData.gateway.localUrl}/_dshx/api/launches`, {
    method: 'POST',
    headers: mobileAuthHeaders,
    body: JSON.stringify({ name: 'Mobile Work', version: 'auto', profile: 'mobile-work', autoLaunch: true }),
  })
  assert.equal(createLaunchRes.status, 200)
  const createdLaunch = await createLaunchRes.json()
  assert.equal(createdLaunch.ok, true)
  assert.equal(createdLaunch.launch.name, 'Mobile Work')
  assert.equal(createdLaunch.launch.profile, 'mobile-work')
  assert.equal(createdLaunch.launch.autoLaunch, true)
  assert.ok(createdLaunch.launch.id)

  const deleteLaunchRes = await fetch(`${cfgData.gateway.localUrl}/_dshx/api/launches/${encodeURIComponent(createdLaunch.launch.id)}`, {
    method: 'DELETE',
    headers: mobileAuthHeaders,
  })
  assert.equal(deleteLaunchRes.status, 200)
  assert.equal((await deleteLaunchRes.json()).ok, true)

  const mobileRenameRes = await fetch(`${cfgData.gateway.localUrl}/_dshx/api/devices/${encodeURIComponent(devId)}`, {
    method: 'PATCH',
    headers: mobileAuthHeaders,
    body: JSON.stringify({ deviceName: 'Pixel 手机端改名' }),
  })
  assert.equal(mobileRenameRes.status, 200)
  assert.equal((await mobileRenameRes.json()).device.deviceName, 'Pixel 手机端改名')

  const launcherLogsRes = await fetch(`${cfgData.gateway.localUrl}/_dshx/api/logs?key=__launcher__&limit=20`, {
    headers: mobileAuthHeaders,
  })
  assert.equal(launcherLogsRes.status, 200)
  const launcherLogs = await launcherLogsRes.json()
  assert.equal(launcherLogs.ok, true)
  assert.equal(launcherLogs.key, '__launcher__')
  assert.ok(Array.isArray(launcherLogs.lines) && launcherLogs.lines.length > 0)

  // 4c. 真实 server.js emitState() 联动移动端 SSE：触发桌面端状态变化时手机端应收到 state 事件
  const serverSse = await openSseStream(cfgData.gateway.port, {
    headers: { authorization: `Bearer ${mobilePaired.token}` },
  })
  try {
    const serverReady = await serverSse.waitForEvent((ev) => ev.event === 'ready')
    assert.equal(serverReady.data.ok, true)
    const beforeStateIdx = serverSse.events.length
    const triggerRes = await fetch(`${base}/api/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ themePreset: 'ocean' }),
    })
    assert.equal(triggerRes.status, 200)
    const statePush = await serverSse.waitForEvent((ev) => ev.event === 'state', {
      fromIndex: beforeStateIdx,
      timeoutMs: 1500,
    })
    assert.equal(typeof statePush.data.ts, 'number')
  } finally {
    serverSse.close()
  }

  // 4d. 统一原版控制台 `/_dshx/app/*` 端到端：未鉴权返回桌面壳+静态白名单、严禁越权 API、HTML/CSS/Booting 改写、SSE、防锁死护栏与本机弹窗屏蔽
  // 未配对浏览器直接访问 `/_dshx/app/` 返回同一份桌面端 index.html（含 __DSHX_REMOTE_UNPAIRED__ 标志），绝不再返回旧 mobile/index.html
  const unauthHtml = await fetch(`${cfgData.gateway.localUrl}/_dshx/app/`, {
    headers: { accept: 'text/html' },
    redirect: 'manual',
  })
  assert.equal(unauthHtml.status, 200)
  assert.equal(unauthHtml.headers.get('cache-control'), 'no-store')
  assert.equal(unauthHtml.headers.get('set-cookie'), null)
  const unauthHtmlBody = await unauthHtml.text()
  assert.ok(unauthHtmlBody.includes('id="launcherBoot"'), '未配对访问 /_dshx/app/ 应渲染原版桌面端 index.html')
  assert.ok(unauthHtmlBody.includes('window.__DSHX_REMOTE_DESKTOP__=true'))
  assert.ok(unauthHtmlBody.includes('window.__DSHX_REMOTE_UNPAIRED__=true'), '未配对访问 /_dshx/app/ 必须注入 __DSHX_REMOTE_UNPAIRED__')
  assert.equal(unauthHtmlBody.includes('window.__DSHX_REMOTE_ADD_HOST__=true'), false)
  assert.equal(unauthHtmlBody.includes('id="pairView"'), false, '不应再返回已退役的 mobile/index.html')
  assert.ok(unauthHtmlBody.includes('href="/_dshx/app/launcher.css'))
  assert.equal(unauthHtmlBody.includes('__APP_VERSION__'), false, '未配对桌面 HTML 不应残留原始模板占位符')
  assert.equal(unauthHtmlBody.includes(SUITE_ROOT), false, '未配对桌面 HTML 绝不能泄漏本机目录路径')
  assert.equal(unauthHtmlBody.includes(SUITE_HOME), false, '未配对桌面 HTML 绝不能泄漏本机 DSH 目录路径')

  // 未配对访问 `/_dshx/app/?add=1` 同时注入 __DSHX_REMOTE_UNPAIRED__ 与 __DSHX_REMOTE_ADD_HOST__
  const unauthHtmlAdd = await fetch(`${cfgData.gateway.localUrl}/_dshx/app/?add=1`, {
    headers: { accept: 'text/html' },
    redirect: 'manual',
  })
  assert.equal(unauthHtmlAdd.status, 200)
  const unauthHtmlAddBody = await unauthHtmlAdd.text()
  assert.ok(unauthHtmlAddBody.includes('window.__DSHX_REMOTE_UNPAIRED__=true'))
  assert.ok(unauthHtmlAddBody.includes('window.__DSHX_REMOTE_ADD_HOST__=true'))

  // 未配对 SW 预缓存拉取（无 Accept: text/html）同样返回 200 桌面外壳
  const unauthSwApp = await rawHttpRequest(cfgData.gateway.port, { path: '/_dshx/app/' })
  assert.equal(unauthSwApp.status, 200)
  assert.ok(unauthSwApp.body.includes('window.__DSHX_REMOTE_UNPAIRED__=true'))

  // 未配对访问裸根路径 `/` 应 302 导向统一入口 `/_dshx/app/`
  const unauthRoot = await fetch(`${cfgData.gateway.localUrl}/`, {
    headers: { accept: 'text/html' },
    redirect: 'manual',
  })
  assert.equal(unauthRoot.status, 302)
  assert.equal(unauthRoot.headers.get('location'), '/_dshx/app/')

  // 未配对访问所有控制面/桌面 API 与 /_dshx/open/* 必须 100% 返回 401（即使带 Accept: text/html 或编码斜杠）
  for (const [method, path, extraHeaders] of [
    ['GET', '/_dshx/app/api/state', {}],
    ['GET', '/_dshx/app/api/state', { accept: 'text/html' }],
    ['GET', '/_dshx/app/api/settings', {}],
    ['GET', '/_dshx/app/api/events', { accept: 'text/event-stream' }],
    ['GET', '/_dshx/app/api%2Fstate', {}],
    ['POST', '/_dshx/app/api/settings', { 'content-type': 'application/json' }],
    ['POST', '/_dshx/app/', {}],
    ['POST', '/_dshx/app/launcher.css', {}],
    ['GET', '/_dshx/api/me', {}],
    ['GET', '/_dshx/api/instances', {}],
    ['GET', '/_dshx/open/0.2.2%40web', {}],
  ]) {
    const res = await rawHttpRequest(cfgData.gateway.port, { method, path, headers: extraHeaders })
    assert.equal(res.status, 401, `未配对 ${method} ${path} 必须严格返回 401，实际 ${res.status}`)
  }

  // 未配对状态下白名单内的桌面端静态 UI 资产（GET / HEAD）必须全部可读并正确改写前缀
  const unauthCssRes = await rawHttpRequest(cfgData.gateway.port, { path: '/_dshx/app/launcher.css?v=test' })
  assert.equal(unauthCssRes.status, 200)
  assert.match(String(unauthCssRes.headers['content-type'] || ''), /text\/css/i)
  assert.ok(unauthCssRes.body.includes('url("/_dshx/app/background-character.webp")'))
  assert.ok(unauthCssRes.headers.etag)
  const unauthCss304 = await rawHttpRequest(cfgData.gateway.port, {
    path: '/_dshx/app/launcher.css',
    headers: { 'if-none-match': unauthCssRes.headers.etag },
  })
  assert.equal(unauthCss304.status, 304)
  const unauthCssHead = await rawHttpRequest(cfgData.gateway.port, { method: 'HEAD', path: '/_dshx/app/launcher.css' })
  assert.equal(unauthCssHead.status, 200)
  assert.equal(unauthCssHead.buffer.byteLength, 0)

  for (const staticPath of [
    '/_dshx/app/theme.css',
    '/_dshx/app/motion.css',
    '/_dshx/app/mascot.css',
    '/_dshx/app/launcher-boot.css',
    '/_dshx/app/launcher-boot.js',
    '/_dshx/app/motion.js',
    '/_dshx/app/launch-list.js',
    '/_dshx/app/remote-shell.js',
    '/_dshx/app/i18n-en.js',
    '/_dshx/app/icons.svg',
    '/_dshx/app/favicon.ico',
    '/_dshx/app/favicon.png',
    '/_dshx/app/icon.png',
    '/_dshx/app/background-character.webp',
    '/_dshx/app/water.js',
    '/_dshx/app/mascot.js',
    '/_dshx/app/idle.js',
    '/_dshx/app/ui-helpers.js',
    '/_dshx/app/mascot/bow.svg',
  ]) {
    const assetRes = await rawHttpRequest(cfgData.gateway.port, { path: staticPath })
    assert.equal(assetRes.status, 200, `未配对白名单静态资产 ${staticPath} 应返回 200，实际 ${assetRes.status}`)
  }

  // 非白名单桌面路径与路径穿越必须被拦截（401 / 403）
  for (const blockedNonWhitelist of ['/_dshx/app/booting', '/_dshx/app/booting.html', '/_dshx/app/tab-window.html', '/_dshx/app/mobile/sw.js']) {
    const blockedRes = await rawHttpRequest(cfgData.gateway.port, { path: blockedNonWhitelist })
    assert.equal(blockedRes.status, 401, `未配对非白名单路径 ${blockedNonWhitelist} 必须返回 401，实际 ${blockedRes.status}`)
  }
  for (const traversalPath of ['/_dshx/app/..%2Fserver.js', '/_dshx/app/mascot/..%2Findex.html']) {
    const travRes = await rawHttpRequest(cfgData.gateway.port, { path: traversalPath })
    assert.equal(travRes.status, 403, `未配对路径穿越 ${traversalPath} 必须返回 403，实际 ${travRes.status}`)
  }

  // `/_dshx/app` 缺尾斜杠时补齐尾斜杠到 `/_dshx/app/`（保留查询串）
  const appBareRedirect = await fetch(`${cfgData.gateway.localUrl}/_dshx/app?foo=1`, {
    headers: { authorization: `Bearer ${mobilePaired.token}` },
    redirect: 'manual',
  })
  assert.equal(appBareRedirect.status, 302)
  assert.equal(appBareRedirect.headers.get('location'), '/_dshx/app/?foo=1')

  // 已配对访问 `/_dshx/app/?add=1`（配对新主机）返回桌面控制台并注入 __DSHX_REMOTE_ADD_HOST__（不含 __DSHX_REMOTE_UNPAIRED__）
  const authedAppAdd = await rawHttpRequest(cfgData.gateway.port, {
    path: '/_dshx/app/?add=1',
    headers: { cookie: `dsh-x-device=${encodeURIComponent(mobilePaired.token)}`, accept: 'text/html', 'sec-fetch-mode': 'navigate' },
  })
  assert.equal(authedAppAdd.status, 200)
  assert.ok(authedAppAdd.body.includes('window.__DSHX_REMOTE_DESKTOP__=true'))
  assert.ok(authedAppAdd.body.includes('window.__DSHX_REMOTE_ADD_HOST__=true'))
  assert.equal(authedAppAdd.body.includes('window.__DSHX_REMOTE_UNPAIRED__=true'), false)

  const appHtmlRes = await fetch(`${cfgData.gateway.localUrl}/_dshx/app/`, {
    headers: { authorization: `Bearer ${mobilePaired.token}`, accept: 'text/html' },
  })
  assert.equal(appHtmlRes.status, 200)
  assert.equal(appHtmlRes.headers.get('set-cookie'), null, '绝不能把本机管理页 Set-Cookie 透传给远端')

  // 旧入口 `/_dshx/m`、`/_dshx/m/` 与 `/_dshx/m/index.html` 全部统一 302 重定向到 `/_dshx/app/`（未配对与 ?add=1 保留查询串；已配对剥离过期 ?pair=）
  const pairedCookie = `dsh-x-device=${encodeURIComponent(mobilePaired.token)}`
  const authedMRedirect = await rawHttpRequest(cfgData.gateway.port, {
    path: '/_dshx/m/',
    headers: { cookie: pairedCookie, accept: 'text/html', 'sec-fetch-mode': 'navigate' },
  })
  assert.equal(authedMRedirect.status, 302)
  assert.equal(authedMRedirect.headers.location, '/_dshx/app/')

  const authedMPairReclick = await rawHttpRequest(cfgData.gateway.port, {
    path: '/_dshx/m/?pair=EXPIRED_USED_CODE',
    headers: { cookie: pairedCookie, accept: 'text/html', 'sec-fetch-mode': 'navigate' },
  })
  assert.equal(authedMPairReclick.status, 302)
  assert.equal(authedMPairReclick.headers.location, '/_dshx/app/')

  const unauthMPair = await rawHttpRequest(cfgData.gateway.port, {
    path: '/_dshx/m/?pair=FRESH_CODE',
    headers: { accept: 'text/html', 'sec-fetch-mode': 'navigate' },
  })
  assert.equal(unauthMPair.status, 302)
  assert.equal(unauthMPair.headers.location, '/_dshx/app/?pair=FRESH_CODE')

  const unauthMIndex = await rawHttpRequest(cfgData.gateway.port, { path: '/_dshx/m/index.html' })
  assert.equal(unauthMIndex.status, 302)
  assert.equal(unauthMIndex.headers.location, '/_dshx/app/')

  // 共享视觉白名单兼容路由：放行白名单静态视觉资源，严禁越权读取管理页或父目录
  const sharedMascotCss = await rawHttpRequest(cfgData.gateway.port, { path: '/_dshx/m/shared/mascot.css' })
  assert.equal(sharedMascotCss.status, 200)
  assert.match(String(sharedMascotCss.headers['content-type'] || ''), /text\/css/i)
  const sharedWaterJs = await rawHttpRequest(cfgData.gateway.port, { path: '/_dshx/m/shared/water.js' })
  assert.equal(sharedWaterJs.status, 200)
  const sharedBlockedIndex = await rawHttpRequest(cfgData.gateway.port, { path: '/_dshx/m/shared/index.html' })
  assert.equal(sharedBlockedIndex.status, 403, '非白名单共享资源必须返回 403')
  const sharedBlockedTraversal = await rawHttpRequest(cfgData.gateway.port, { path: '/_dshx/m/shared/mascot/..%2Findex.html' })
  assert.equal(sharedBlockedTraversal.status, 403, '路径穿越必须返回 403')

  // /_dshx/api/health 附带公开外观视觉偏好供前端直接对齐宿主机主题与看板娘
  const healthPublic = await (await fetch(`${cfgData.gateway.localUrl}/_dshx/api/health`)).json()
  assert.equal(healthPublic.ok, true)
  assert.ok(healthPublic.appearance && typeof healthPublic.appearance.themePreset === 'string')
  assert.ok(healthPublic.visual && typeof healthPublic.visual.mascotStyle === 'string')

  // 已配对访问 `/_dshx/m/?add=1` 保留 `?add=1` 重定向到 `/_dshx/app/?add=1`
  const authedMAdd = await rawHttpRequest(cfgData.gateway.port, {
    path: '/_dshx/m/?add=1',
    headers: { cookie: pairedCookie, accept: 'text/html', 'sec-fetch-mode': 'navigate' },
  })
  assert.equal(authedMAdd.status, 302)
  assert.equal(authedMAdd.headers.location, '/_dshx/app/?add=1')

  const pillRes = await fetch(`${cfgData.gateway.localUrl}/_dshx/m/pill.js?v=2`)
  assert.equal(pillRes.status, 200)
  assert.equal(pillRes.headers.get('cache-control'), 'no-store')
  assert.ok((await pillRes.text()).includes("backLink.href = '/_dshx/app/'"))
  const appHtml = await appHtmlRes.text()
  assert.ok(appHtml.includes('window.__DSHX_REMOTE_DESKTOP__=true'))
  assert.equal(appHtml.includes('window.__DSHX_REMOTE_UNPAIRED__=true'), false)
  assert.equal(appHtml.includes('window.__DSHX_REMOTE_ADD_HOST__=true'), false)
  assert.ok(appHtml.includes('window.__DSHX_APP_BASE__=B'))
  assert.ok(appHtml.includes('<link rel="manifest" href="/_dshx/m/manifest.json?v=3" />'))
  assert.ok(appHtml.includes('href="/_dshx/app/launcher.css'))
  assert.ok(appHtml.includes('src="/_dshx/app/motion.js'))
  assert.ok(appHtml.includes('href="/_dshx/app/icons.svg#'))

  const appCssRes = await fetch(`${cfgData.gateway.localUrl}/_dshx/app/launcher.css`, {
    headers: { authorization: `Bearer ${mobilePaired.token}` },
  })
  assert.equal(appCssRes.status, 200)
  const appCss = await appCssRes.text()
  assert.ok(appCss.includes('url("/_dshx/app/background-character.webp")'))

  const appBootRes = await fetch(`${cfgData.gateway.localUrl}/_dshx/app/booting?version=0.2.1&profile=web`, {
    headers: { authorization: `Bearer ${mobilePaired.token}` },
  })
  assert.equal(appBootRes.status, 200)
  const appBootHtml = await appBootRes.text()
  assert.ok(appBootHtml.includes('window.__DSHX_REMOTE_DESKTOP__=true'))
  assert.ok(appBootHtml.includes('/_dshx/open/'))

  const appStateRes = await fetch(`${cfgData.gateway.localUrl}/_dshx/app/api/state`, {
    headers: { authorization: `Bearer ${mobilePaired.token}` },
  })
  assert.equal(appStateRes.status, 200)
  const appState = await appStateRes.json()
  assert.ok(Array.isArray(appState.instances))
  assert.ok(typeof appState.dshHome === 'string')

  // 远端防锁死护栏：禁止从 /_dshx/app/ 关掉远程访问或公网隧道
  const lockMasterRes = await fetch(`${cfgData.gateway.localUrl}/_dshx/app/api/remote-access/config`, {
    method: 'POST',
    headers: mobileAuthHeaders,
    body: JSON.stringify({ enabled: false }),
  })
  assert.equal(lockMasterRes.status, 403)

  const lockTunnelCfgRes = await fetch(`${cfgData.gateway.localUrl}/_dshx/app/api/remote-access/config`, {
    method: 'POST',
    headers: mobileAuthHeaders,
    body: JSON.stringify({ tunnel: { enabled: false } }),
  })
  assert.equal(lockTunnelCfgRes.status, 403)

  const lockTunnelStopRes = await fetch(`${cfgData.gateway.localUrl}/_dshx/app/api/remote-access/tunnel/stop`, {
    method: 'POST',
    headers: mobileAuthHeaders,
    body: JSON.stringify({}),
  })
  assert.equal(lockTunnelStopRes.status, 403)

  // 宿主机本地弹窗/资源管理器路由在远端必须被安全拦截，且 /api/open 不会在宿主机弹窗
  for (const hostOnlyPath of ['/api/pick-dir', '/api/pick-file', '/api/dsh-homes/open', '/api/skills/open-folder', '/api/open-manager']) {
    const blockedRes = await fetch(`${cfgData.gateway.localUrl}/_dshx/app${hostOnlyPath}`, {
      method: 'POST',
      headers: mobileAuthHeaders,
      body: JSON.stringify({}),
    })
    assert.equal(blockedRes.status, 400, `${hostOnlyPath} 在远端应被拦截返回 400`)
  }

  const remoteOpenNoop = await fetch(`${cfgData.gateway.localUrl}/_dshx/app/api/open`, {
    method: 'POST',
    headers: mobileAuthHeaders,
    body: JSON.stringify({ url: 'http://127.0.0.1:19999/' }),
  })
  assert.equal(remoteOpenNoop.status, 200)
  assert.equal((await remoteOpenNoop.json()).remote, true)

  // 桌面 SSE 流经 /_dshx/app/api/events 实时推送 state 事件
  const appSse = await openSseStream(cfgData.gateway.port, {
    path: '/_dshx/app/api/events',
    headers: { authorization: `Bearer ${mobilePaired.token}` },
  })
  try {
    const firstState = await appSse.waitForEvent((ev) => ev.event === 'state', { timeoutMs: 2000 })
    assert.ok(Array.isArray(firstState.data.instances))
  } finally {
    appSse.close()
  }

  // 5. 桌面端查询、重命名、单设备吊销与全量吊销
  const listRes = await (await fetch(`${base}/api/remote-access/devices`)).json()
  assert.equal(listRes.devices.length, 1)
  assert.equal(listRes.devices[0].deviceId, devId)

  const patchRes = await fetch(`${base}/api/remote-access/devices/${encodeURIComponent(devId)}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ deviceName: '工作手机' }),
  })
  assert.equal(patchRes.status, 200)
  assert.equal((await patchRes.json()).device.deviceName, '工作手机')

  const delOneRes = await fetch(`${base}/api/remote-access/devices/${encodeURIComponent(devId)}`, {
    method: 'DELETE',
    headers: { origin: base },
  })
  assert.equal(delOneRes.status, 200)

  const delAllRes = await fetch(`${base}/api/remote-access/devices`, {
    method: 'DELETE',
    headers: { origin: base },
  })
  assert.equal(delAllRes.status, 200)
  assert.equal((await delAllRes.json()).removed, 0)

  // 6. 远端主动登出 POST /_dshx/api/logout：下发清 Cookie 头并立即吊销本设备，后续 /_dshx/app/api/state 返回 401
  const pair2Res = await fetch(`${base}/api/remote-access/pair`, { method: 'POST', headers: { origin: base } })
  assert.equal(pair2Res.status, 200)
  const { pairing: pairing2 } = await pair2Res.json()
  const paired2Res = await fetch(`${cfgData.gateway.localUrl}/_dshx/api/pair/complete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: pairing2.code, deviceName: 'Logout Browser', platform: 'web' }),
  })
  assert.equal(paired2Res.status, 200)
  const paired2 = await paired2Res.json()

  const logoutRes = await fetch(`${cfgData.gateway.localUrl}/_dshx/api/logout`, {
    method: 'POST',
    headers: { authorization: `Bearer ${paired2.token}` },
  })
  assert.equal(logoutRes.status, 200)
  assert.equal((await logoutRes.json()).ok, true)
  assert.match(String(logoutRes.headers.get('set-cookie') || ''), /dsh-x-device=;.*Max-Age=0/i)

  const afterLogoutRes = await fetch(`${cfgData.gateway.localUrl}/_dshx/app/api/state`, {
    headers: { authorization: `Bearer ${paired2.token}` },
  })
  assert.equal(afterLogoutRes.status, 401)
})

test('手机端 PWA 清单图标拆分与区分临时/固定域名安装引导资产完整可用', async () => {
  const appDir = mkdtempSync(join(SUITE_ROOT, 'pwa-'))
  let settingsState = {
    remoteAccess: safeRemoteAccess({ enabled: true, gatewayPort: 0, bindLan: false }),
  }

  const ctrl = createRemoteAccessController({
    appDir,
    publicDir: PUBLIC_DIR,
    getSettings: () => settingsState,
    updateSettings: async (next) => { settingsState = { ...settingsState, remoteAccess: next } },
    getHostInfo: () => ({ hostName: 'PWA-Box', version: '0.1.27-rc.7' }),
    getInstances: () => [],
    getLaunches: () => [],
    startLaunch: async () => ({ started: false }),
    stopInstance: async () => {},
    getLogs: () => [],
    pickLanAddressFn: () => '',
  })

  try {
    const started = await ctrl.start()
    assert.equal(started.gateway.running, true)
    const gwPort = started.gateway.port

    const mManifest = await rawHttpRequest(gwPort, { path: '/_dshx/m/manifest.json' })
    assert.equal(mManifest.status, 200)
    assert.match(mManifest.headers['content-type'], /application\/manifest\+json/i)
    assert.equal(mManifest.headers['cache-control'], 'no-store')
    const manifest = JSON.parse(mManifest.body)
    assert.equal(manifest.scope, '/')
    assert.equal(manifest.start_url, '/_dshx/app/')
    assert.equal(manifest.id, '/_dshx/app/')
    assert.ok(Array.isArray(manifest.icons))
    assert.ok(manifest.icons.some((i) => i.sizes === '192x192' && i.purpose === 'any' && i.src === '/_dshx/m/icon-rounded-192.png'))
    assert.ok(manifest.icons.some((i) => i.sizes === '512x512' && i.purpose === 'any' && i.src === '/_dshx/m/icon-rounded-512.png'))
    assert.ok(manifest.icons.some((i) => i.sizes === '512x512' && i.purpose === 'maskable' && i.src === '/_dshx/m/icon-maskable.png'))

    // Windows 桌面浏览器请求 manifest.json 时应剔除 maskable 直角方图，确保 Edge/Chrome 只用圆角 any 图标生成桌面快捷方式
    const winManifestRes = await rawHttpRequest(gwPort, {
      path: '/_dshx/m/manifest.json?v=3',
      headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Edg/132.0.0.0' },
    })
    assert.equal(winManifestRes.status, 200)
    assert.equal(winManifestRes.headers['cache-control'], 'no-store')
    const winManifest = JSON.parse(winManifestRes.body)
    assert.equal(winManifest.icons.some((i) => i.purpose === 'maskable'), false, 'Windows 端不应下发 maskable 方图')
    assert.ok(winManifest.icons.some((i) => i.src === '/_dshx/m/icon-rounded-512.png' && i.purpose === 'any'))

    const mRounded512 = await rawHttpRequest(gwPort, { path: '/_dshx/m/icon-rounded-512.png' })
    assert.equal(mRounded512.status, 200)
    assert.equal(mRounded512.buffer[25], 6, 'icon-rounded-512.png 必须为 RGBA 圆角 PNG')

    const mRounded192 = await rawHttpRequest(gwPort, { path: '/_dshx/m/icon-rounded-192.png' })
    assert.equal(mRounded192.status, 200)
    assert.equal(mRounded192.buffer[25], 6, 'icon-rounded-192.png 必须为 RGBA 圆角 PNG')

    const mMaskableIcon = await rawHttpRequest(gwPort, { path: '/_dshx/m/icon-maskable.png' })
    assert.equal(mMaskableIcon.status, 200)
    assert.equal(mMaskableIcon.headers['content-type'], 'image/png')
    assert.ok(mMaskableIcon.buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])), 'icon-maskable.png 应为有效 PNG')

    // 已退役的 mobile/{index.html,style.css,app.js} 彻底删除，/_dshx/m/ 统一 302 到 /_dshx/app/
    assert.equal(existsSync(join(PUBLIC_DIR, 'mobile', 'index.html')), false)
    assert.equal(existsSync(join(PUBLIC_DIR, 'mobile', 'style.css')), false)
    assert.equal(existsSync(join(PUBLIC_DIR, 'mobile', 'app.js')), false)

    const mIndex = await rawHttpRequest(gwPort, { path: '/_dshx/m/' })
    assert.equal(mIndex.status, 302)
    assert.equal(mIndex.headers.location, '/_dshx/app/')

    const mApp = await rawHttpRequest(gwPort, { path: '/_dshx/m/app.js' })
    assert.equal(mApp.status, 404)
    const mStyle = await rawHttpRequest(gwPort, { path: '/_dshx/m/style.css' })
    assert.equal(mStyle.status, 404)

    const unifiedApp = await rawHttpRequest(gwPort, { path: '/_dshx/app/' })
    assert.equal(unifiedApp.status, 200)
    assert.ok(unifiedApp.body.includes('window.__DSHX_REMOTE_DESKTOP__=true'))
    assert.ok(unifiedApp.body.includes('window.__DSHX_REMOTE_UNPAIRED__=true'))
    assert.ok(unifiedApp.body.includes('id="launcherBoot"'))

    const mI18n = await rawHttpRequest(gwPort, { path: '/_dshx/m/i18n.js' })
    assert.equal(mI18n.status, 200)
    assert.match(mI18n.headers['content-type'], /javascript/i)
    const mRoutes = await rawHttpRequest(gwPort, { path: '/_dshx/m/routes.js' })
    assert.equal(mRoutes.status, 200)
    assert.match(mRoutes.headers['content-type'], /javascript/i)
    const mPwaGuide = await rawHttpRequest(gwPort, { path: '/_dshx/m/pwa-guide.js' })
    assert.equal(mPwaGuide.status, 200)
    assert.match(mPwaGuide.headers['content-type'], /javascript/i)
    const mobileBundle = `${mI18n.body}\n${mRoutes.body}\n${mPwaGuide.body}`
    for (const marker of ['trycloudflare.com', 'isEphemeralTunnelHost', 'findStableHttpsEndpoint']) {
      assert.ok(mobileBundle.includes(marker), `移动端工具模块应包含 ${marker}`)
    }

    const mSw = await rawHttpRequest(gwPort, { path: '/_dshx/m/sw.js' })
    assert.equal(mSw.status, 200)
    assert.ok(mSw.body.includes('dshx-mobile-shell-v13'))
    assert.ok(mSw.body.includes("'/_dshx/app/'"))
    assert.ok(mSw.body.includes("'/_dshx/app/launcher.css'"))
    assert.ok(mSw.body.includes("'/_dshx/app/remote-shell.js'"))
    assert.equal(mSw.body.includes('/_dshx/m/app.js'), false, 'sw.js 不应再预缓存已删除的 /_dshx/m/app.js')
    assert.equal(mSw.body.includes('/_dshx/m/style.css'), false, 'sw.js 不应再预缓存已删除的 /_dshx/m/style.css')
    assert.equal(mSw.body.includes('manage.js'), false, 'sw.js 不应再预缓存已删除的 manage.js')
  } finally {
    await ctrl.stop()
    rmSync(appDir, { recursive: true, force: true })
  }
})

test('自动端口稳定性：gatewayPort=0 重启控制器时复用同一端口并落盘 remote-gateway-port', async () => {
  const appDir = mkdtempSync(join(SUITE_ROOT, 'auto-port-reuse-'))
  const portFile = join(appDir, 'remote-gateway-port')
  let settingsState = {
    remoteAccess: safeRemoteAccess({ enabled: true, gatewayPort: 0, bindLan: false }),
  }

  const makeController = () => createRemoteAccessController({
    appDir,
    publicDir: PUBLIC_DIR,
    getSettings: () => settingsState,
    updateSettings: async (next) => { settingsState = { ...settingsState, remoteAccess: next } },
    getHostInfo: () => ({ hostName: 'Stable-Box', version: '0.1.27-test' }),
    pickLanAddressFn: () => '',
  })

  const firstCtrl = makeController()
  let secondCtrl = null
  try {
    const first = await firstCtrl.start()
    assert.equal(first.gateway.running, true)
    const firstPort = first.gateway.port
    assert.ok(Number.isInteger(firstPort) && firstPort >= 1024 && firstPort <= 65535)
    assert.equal(existsSync(portFile), true)
    assert.equal(readFileSync(portFile, 'utf8'), `${firstPort}\n`)

    await firstCtrl.stop()

    secondCtrl = makeController()
    const second = await secondCtrl.start()
    assert.equal(second.gateway.running, true)
    assert.equal(second.gateway.port, firstPort, '重启后应优先复用已记忆的自动网关端口')
    assert.equal(readFileSync(portFile, 'utf8'), `${firstPort}\n`)

    const healthRes = await rawHttpRequest(firstPort, { path: '/_dshx/api/health' })
    assert.equal(healthRes.status, 200)
    assert.equal(JSON.parse(healthRes.body).hostName, 'Stable-Box')
  } finally {
    await secondCtrl?.stop()
    await firstCtrl.stop()
    rmSync(appDir, { recursive: true, force: true })
  }
})

test('自动端口冲突回退：已记忆端口被占用时无缝改用新空闲端口并刷新 remote-gateway-port', async () => {
  const appDir = mkdtempSync(join(SUITE_ROOT, 'auto-port-fallback-'))
  const portFile = join(appDir, 'remote-gateway-port')
  let settingsState = {
    remoteAccess: safeRemoteAccess({ enabled: true, gatewayPort: 0, bindLan: false }),
  }
  const logs = []

  const makeController = () => createRemoteAccessController({
    appDir,
    publicDir: PUBLIC_DIR,
    getSettings: () => settingsState,
    updateSettings: async (next) => { settingsState = { ...settingsState, remoteAccess: next } },
    getHostInfo: () => ({ hostName: 'Fallback-Box', version: '0.1.27-test' }),
    onLog: (msg) => logs.push(msg),
    pickLanAddressFn: () => '',
  })

  const firstCtrl = makeController()
  let secondCtrl = null
  let thirdCtrl = null
  let blocker = null

  try {
    const first = await firstCtrl.start()
    assert.equal(first.gateway.running, true)
    const firstPort = first.gateway.port
    assert.equal(readFileSync(portFile, 'utf8').trim(), String(firstPort))
    await firstCtrl.stop()

    // 占用原先记忆的回环端口，模拟重启时端口已被其他进程抢占
    blocker = net.createServer()
    await new Promise((resolve, reject) => {
      blocker.once('error', reject)
      blocker.listen({ host: '127.0.0.1', port: firstPort, exclusive: true }, () => {
        blocker.off('error', reject)
        resolve()
      })
    })

    secondCtrl = makeController()
    const second = await secondCtrl.start()
    assert.equal(second.gateway.running, true)
    const fallbackPort = second.gateway.port
    assert.ok(Number.isInteger(fallbackPort) && fallbackPort >= 1024 && fallbackPort <= 65535)
    assert.notEqual(fallbackPort, firstPort, '原记忆端口被占用时应自动分配新的空闲端口')
    assert.equal(readFileSync(portFile, 'utf8'), `${fallbackPort}\n`, '落盘文件应同步刷新为新端口')
    assert.ok(
      logs.some((line) => line.includes(`上次自动分配的远程网关端口 ${firstPort} 已被占用，自动改用新空闲端口`)),
      '应记录自动回退日志提示',
    )

    const healthRes = await rawHttpRequest(fallbackPort, { path: '/_dshx/api/health' })
    assert.equal(healthRes.status, 200)
    await secondCtrl.stop()

    // 显式指定被占用端口（gatewayPort > 0）时保持原有严格报错行为，不静默回退
    settingsState = {
      remoteAccess: safeRemoteAccess({ enabled: true, gatewayPort: firstPort, bindLan: false }),
    }
    thirdCtrl = makeController()
    const explicitFail = await thirdCtrl.start()
    assert.equal(explicitFail.gateway.running, false)
    assert.ok(explicitFail.gateway.error.includes(String(firstPort)))
    assert.equal(readFileSync(portFile, 'utf8'), `${fallbackPort}\n`, '显式端口模式不应覆盖自动端口记忆文件')
  } finally {
    await thirdCtrl?.stop()
    await secondCtrl?.stop()
    await firstCtrl.stop()
    if (blocker) {
      await new Promise((resolve) => blocker.close(() => resolve()))
    }
    rmSync(appDir, { recursive: true, force: true })
  }
})

test('Wave 10 远程控制面全量接口：鉴权与 CSRF 防护、外观回显、启停/启动项/设备改名、版本/插件/MCP/技能/云同步严格脱敏', async () => {
  const appDir = mkdtempSync(join(SUITE_ROOT, 'wave10-ctrl-'))
  let settingsState = {
    remoteAccess: safeRemoteAccess({ enabled: true, gatewayPort: 0, bindLan: false }),
  }

  const calls = {
    restart: [],
    saveLaunch: [],
    removeLaunch: [],
    getVersions: [],
    installVersion: [],
    uninstallVersion: [],
    getPlugins: [],
    togglePlugin: [],
    updatePlugin: [],
    getMcp: [],
    toggleMcp: [],
    probeMcp: [],
    getSkills: [],
    toggleSkill: [],
    setLocalSkills: [],
    runSync: [],
    stopSync: 0,
  }

  let syncStoreMode = 's3'
  const ctrl = createRemoteAccessController({
    appDir,
    publicDir: PUBLIC_DIR,
    getSettings: () => settingsState,
    updateSettings: async (next) => { settingsState = { ...settingsState, remoteAccess: next } },
    getHostInfo: () => ({
      hostName: 'Studio-PC',
      version: '0.2.9-test',
      appearance: { themePreset: 'sakura', fontPreset: 'editorial', fontScale: 'comfortable' },
    }),
    restartInstance: async (params) => {
      calls.restart.push(params)
      // 模拟回调不慎返回了含 token 的 url：控制器必须自动剥离
      return {
        restarted: true,
        key: params.key || '0.2.2@web',
        url: 'http://127.0.0.1:41234/?token=LEAKED_LAUNCH_TOKEN',
        launchToken: 'LEAKED_RAW_TOKEN',
      }
    },
    saveLaunch: async (params) => {
      calls.saveLaunch.push(params)
      return {
        id: params.id || '2222222222222222',
        name: params.name,
        version: params.version || '0.2.2',
        profile: params.profile || 'web',
        autoLaunch: Boolean(params.autoLaunch),
        target: 'local',
        runningKey: '',
        dshHome: 'C:\\Users\\Alice\\.dsh',
      }
    },
    removeLaunch: async (id) => { calls.removeLaunch.push(id) },
    getVersions: async ({ check }) => {
      calls.getVersions.push(check)
      return {
        installed: [
          { version: '0.2.2', current: true, running: true },
          { version: '0.2.1', current: false, running: false },
        ],
        current: '0.2.2',
        latest: check ? '0.2.3' : '0.2.2',
        channel: 'stable',
        profiles: ['web', 'work'],
        activeProfile: 'web',
      }
    },
    installVersion: async (version) => { calls.installVersion.push(version); return { version } },
    uninstallVersion: async (version) => { calls.uninstallVersion.push(version); return { version } },
    getPlugins: async ({ profile }) => {
      calls.getPlugins.push(profile)
      return {
        profile: profile || 'web',
        profiles: ['web', 'work'],
        profileDir: 'C:\\Users\\Alice\\.dsh\\profiles\\web',
        patchPath: 'C:\\Users\\Alice\\.dsh\\profiles\\web\\cordis.patch.yml',
        plugins: [
          {
            name: '@deepseek-ai/dsh-web-app',
            title: 'Web App',
            version: '0.2.2',
            enabled: true,
            official: true,
            incompatible: false,
            description: 'Official web UI',
            icon: 'data:image/png;base64,HUGE_ICON_BLOB',
          },
          {
            name: 'dsh-plugin-demo',
            displayName: 'Demo Plugin',
            version: '1.0.0',
            latest: '1.1.0',
            enabled: true,
            official: false,
            incompatible: true,
            description: 'Community plugin',
          },
        ],
      }
    },
    togglePlugin: async (params) => {
      calls.togglePlugin.push(params)
      return {
        changed: true,
        profile: params.profile || 'web',
        plugins: [{ name: params.name, displayName: 'Demo Plugin', version: '1.0.0', latest: '1.1.0', enabled: params.enabled, official: false, incompatible: false, description: 'Community plugin' }],
      }
    },
    updatePlugin: async (params) => {
      calls.updatePlugin.push(params)
      return {
        profile: params.profile || 'web',
        updated: params.all
          ? { checked: 1, done: [{ name: 'dsh-plugin-demo', from: '1.0.0', to: '1.1.0', changed: true }], failed: [] }
          : { name: params.name, from: '1.0.0', to: '1.1.0', changed: true },
        plugins: [{ name: 'dsh-plugin-demo', displayName: 'Demo Plugin', version: '1.1.0', latest: '', enabled: true, official: false, incompatible: false, description: 'Community plugin' }],
      }
    },
    getMcp: async ({ profile }) => {
      calls.getMcp.push(profile)
      return {
        profile: profile || 'web',
        profiles: ['web', 'work'],
        servers: [
          {
            id: 'mcp-1',
            serverName: 'github',
            transport: 'stdio',
            disabled: false,
            command: 'npx',
            args: ['-y', '--token=SECRET_ARG_VALUE', '@modelcontextprotocol/server-github'],
            env: { GITHUB_PERSONAL_ACCESS_TOKEN: 'ghp_SUPER_SECRET_ENV', EXTRA: 'SECRET_2' },
            cwd: 'C:\\Users\\Alice\\secret-work',
            config: { rawSecret: 'RAW_CONFIG_SECRET' },
            description: 'GitHub MCP',
          },
          {
            id: 'mcp-2',
            serverName: 'remote-api',
            transport: 'streamable-http',
            disabled: true,
            url: 'https://admin:hunter2@api.mcp.example.com:8443/v2/mcp?api_key=TOP_SECRET_QUERY#hash',
            headers: { Authorization: 'Bearer SECRET_HEADER_BEARER', 'X-Api-Key': 'SECRET_X_KEY' },
            description: 'Remote HTTP MCP',
          },
        ],
      }
    },
    toggleMcp: async (params) => {
      calls.toggleMcp.push(params)
      return {
        changed: true,
        profile: params.profile || 'web',
        servers: [
          {
            id: params.id || 'mcp-2',
            serverName: params.serverName,
            transport: 'streamable-http',
            disabled: !params.enabled,
            url: 'https://admin:hunter2@api.mcp.example.com:8443/v2/mcp?api_key=TOP_SECRET_QUERY',
            headers: { Authorization: 'Bearer SECRET_HEADER_BEARER' },
          },
        ],
      }
    },
    probeMcp: async (params) => {
      calls.probeMcp.push(params)
      return {
        results: [
          {
            serverName: 'github',
            ok: true,
            stage: 'ok',
            ms: 128,
            tools: ['create_issue'],
            url: 'https://user:pass@should-not-appear.example.com/secret?k=1',
          },
          {
            serverName: 'remote-api',
            ok: false,
            stage: 'auth',
            ms: 45,
            detail: 'Failed calling https://admin:hunter2@api.mcp.example.com/v2/mcp?api_key=TOP_SECRET_QUERY (401)',
          },
        ],
      }
    },
    getSkills: async ({ profile }) => {
      calls.getSkills.push(profile)
      return {
        profile: profile || 'web',
        profiles: ['web', 'work'],
        localSkills: true,
        roots: [
          { key: 'dsh', dir: 'C:\\Users\\Alice\\.dsh\\profiles\\web\\skills' },
          { key: 'agents', dir: 'C:\\Users\\Alice\\.agents\\skills' },
        ],
        skills: [
          {
            name: 'code-review',
            relPath: 'code-review/SKILL.md',
            root: 'dsh',
            dir: 'C:\\Users\\Alice\\.dsh\\profiles\\web\\skills',
            file: 'C:\\Users\\Alice\\.dsh\\profiles\\web\\skills\\code-review\\SKILL.md',
            disableModelInvocation: false,
            description: 'Code review checklist',
          },
          {
            name: 'disabled-one',
            relPath: 'disabled-one.md',
            root: 'agents',
            file: 'C:\\Users\\Alice\\.agents\\skills\\disabled-one.md',
            disableModelInvocation: true,
            description: 'Muted skill',
          },
        ],
      }
    },
    toggleSkill: async (params) => {
      calls.toggleSkill.push(params)
      return {
        profile: params.profile || 'web',
        localSkills: true,
        skills: [
          {
            name: 'code-review',
            relPath: params.path,
            root: params.root,
            file: 'C:\\Users\\Alice\\.dsh\\profiles\\web\\skills\\code-review\\SKILL.md',
            disableModelInvocation: !params.enabled,
            description: 'Code review checklist',
          },
        ],
      }
    },
    setLocalSkills: async (params) => {
      calls.setLocalSkills.push(params)
      return {
        profile: params.profile || 'web',
        localSkills: params.enabled,
        skills: [],
      }
    },
    getSync: () => ({
      store: syncStoreMode,
      configured: true,
      missing: [],
      remoteUrl: syncStoreMode === 'folder'
        ? 'C:\\Users\\Alice\\Desktop\\my-backup-folder'
        : 'https://davuser:davpass@s3.example.com/my-bucket/dsh?token=SYNC_URL_SECRET',
      running: false,
      state: { phase: 'done', mode: 'up', at: 1700000000000 },
      scopes: ['sessions', 'plugins'],
      policy: 'skip',
      s3: { accessKeyId: 'AKIA_SHOULD_NOT_LEAK', secretAccessKey: 'SECRET_ACCESS_KEY_LEAK', sessionToken: 'SESSION_TOK_LEAK' },
      webdav: { username: 'WEBDAV_USER_LEAK', password: 'WEBDAV_PASSWORD_LEAK' },
      homes: [{ id: 'sessions', dir: 'C:\\Users\\Alice\\.dsh\\sessions' }],
      home: 'C:\\Users\\Alice\\.dsh',
    }),
    runSync: async (params) => {
      calls.runSync.push(params)
      return {
        summary: { mode: params.mode, uploaded: 3, downloaded: 0, merged: 1, skipped: 2, seconds: 1, stopped: false },
        store: 's3',
        configured: true,
        missing: [],
        remoteUrl: 'https://s3.example.com/my-bucket/dsh',
        running: false,
        state: { phase: 'done', mode: params.mode, at: 1700000001000 },
        scopes: params.scopes || ['sessions', 'plugins'],
        policy: params.policy || 'skip',
        s3: { secretAccessKey: 'SECRET_ACCESS_KEY_LEAK' },
        webdav: { password: 'WEBDAV_PASSWORD_LEAK' },
      }
    },
    stopSync: () => {
      calls.stopSync += 1
      return {
        stopped: true,
        store: 's3',
        configured: true,
        missing: [],
        remoteUrl: 'https://s3.example.com/my-bucket/dsh',
        running: false,
        state: null,
        scopes: ['sessions'],
        policy: 'skip',
        s3: { secretAccessKey: 'SECRET_ACCESS_KEY_LEAK' },
      }
    },
    pickLanAddressFn: () => '',
  })

  try {
    const started = await ctrl.start()
    assert.equal(started.gateway.running, true)
    const gwPort = started.gateway.port

    // 1. 全部 19 个新端点在未鉴权时必须一律返回 401
    const unauthEndpoints = [
      ['POST', '/_dshx/api/instances/restart'],
      ['POST', '/_dshx/api/launches'],
      ['DELETE', '/_dshx/api/launches/1111111111111111'],
      ['PATCH', '/_dshx/api/devices/dev_nonexistent'],
      ['GET', '/_dshx/api/versions'],
      ['POST', '/_dshx/api/versions/install'],
      ['POST', '/_dshx/api/versions/uninstall'],
      ['GET', '/_dshx/api/plugins'],
      ['POST', '/_dshx/api/plugins/toggle'],
      ['POST', '/_dshx/api/plugins/update'],
      ['GET', '/_dshx/api/mcp'],
      ['POST', '/_dshx/api/mcp/toggle'],
      ['POST', '/_dshx/api/mcp/probe'],
      ['GET', '/_dshx/api/skills'],
      ['POST', '/_dshx/api/skills/toggle'],
      ['POST', '/_dshx/api/skills/local'],
      ['GET', '/_dshx/api/sync'],
      ['POST', '/_dshx/api/sync/run'],
      ['POST', '/_dshx/api/sync/stop'],
    ]
    for (const [method, path] of unauthEndpoints) {
      const hasBody = method === 'POST' || method === 'PATCH'
      const bodyStr = hasBody ? '{}' : null
      const res = await rawHttpRequest(gwPort, {
        method,
        path,
        headers: hasBody
          ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(bodyStr)), connection: 'close' }
          : { connection: 'close' },
        body: bodyStr,
      })
      assert.equal(res.status, 401, `未鉴权 ${method} ${path} 必须返回 401，实际 ${res.status}`)
    }

    // 配对一台设备获取 Cookie 与 Bearer
    const pairing = ctrl.createPairing()
    const pairRes = await rawHttpRequest(gwPort, {
      method: 'POST',
      path: '/_dshx/api/pair/complete',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: pairing.code, deviceName: 'Wave10 Phone', platform: 'android' }),
    })
    assert.equal(pairRes.status, 200)
    const pairData = JSON.parse(pairRes.body)
    const deviceCookie = extractCookiePair(pairRes.headers['set-cookie'], 'dsh-x-device')
    const sameOriginHeaders = {
      cookie: deviceCookie,
      origin: `http://127.0.0.1:${gwPort}`,
      'content-type': 'application/json',
    }

    // 2. Cookie 写接口必须拦截跨站 CSRF（返回 403），含 POST / PATCH / DELETE
    for (const [method, path, payload] of [
      ['POST', '/_dshx/api/instances/restart', { key: '0.2.2@web' }],
      ['POST', '/_dshx/api/launches', { name: 'Evil', version: '0.2.2', profile: 'web' }],
      ['DELETE', '/_dshx/api/launches/2222222222222222', null],
      ['PATCH', `/_dshx/api/devices/${encodeURIComponent(pairData.device.deviceId)}`, { deviceName: 'Hijacked' }],
      ['POST', '/_dshx/api/plugins/toggle', { name: 'dsh-plugin-demo', enabled: false }],
      ['POST', '/_dshx/api/mcp/toggle', { serverName: 'github', enabled: false }],
      ['POST', '/_dshx/api/skills/toggle', { root: 'dsh', path: 'code-review/SKILL.md', enabled: false }],
      ['POST', '/_dshx/api/sync/run', { mode: 'up' }],
    ]) {
      const bodyStr = payload ? JSON.stringify(payload) : null
      const csrfRes = await rawHttpRequest(gwPort, {
        method,
        path,
        headers: {
          cookie: deviceCookie,
          origin: 'https://evil.example',
          connection: 'close',
          ...(bodyStr ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(bodyStr)) } : {}),
        },
        body: bodyStr,
      })
      assert.equal(csrfRes.status, 403, `跨站 ${method} ${path} 应被 CSRF 拦截返回 403，实际 ${csrfRes.status}`)
    }

    // 3. /_dshx/api/me 返回桌面外观配置
    const meRes = await rawHttpRequest(gwPort, { path: '/_dshx/api/me', headers: { cookie: deviceCookie } })
    assert.equal(meRes.status, 200)
    assert.deepEqual(JSON.parse(meRes.body).host.appearance, {
      themePreset: 'sakura',
      fontPreset: 'editorial',
      fontScale: 'comfortable',
    })

    // 4. 实例重启（并验证绝不泄漏 launchToken / url）
    const restartRes = await rawHttpRequest(gwPort, {
      method: 'POST',
      path: '/_dshx/api/instances/restart',
      headers: sameOriginHeaders,
      body: JSON.stringify({ key: '0.2.2@web', launchId: '0000000000000000' }),
    })
    assert.equal(restartRes.status, 200)
    assert.equal(restartRes.body.includes('LEAKED_LAUNCH_TOKEN'), false)
    assert.equal(restartRes.body.includes('LEAKED_RAW_TOKEN'), false)
    assert.equal(JSON.parse(restartRes.body).restarted, true)
    assert.equal(calls.restart[0].launchId, '0000000000000000')

    // 5. 启动项创建与删除（拒绝非法 ID，剥离 dshHome）
    const createLaunchRes = await rawHttpRequest(gwPort, {
      method: 'POST',
      path: '/_dshx/api/launches',
      headers: sameOriginHeaders,
      body: JSON.stringify({ name: 'Work Tab', version: '0.2.2', profile: 'work', autoLaunch: true }),
    })
    assert.equal(createLaunchRes.status, 200)
    assert.equal(createLaunchRes.body.includes('Alice'), false)
    const launchData = JSON.parse(createLaunchRes.body)
    assert.equal(launchData.ok, true)
    assert.equal(launchData.launch.id, '2222222222222222')
    assert.equal(launchData.launch.autoLaunch, true)

    const badDelLaunch = await rawHttpRequest(gwPort, {
      method: 'DELETE',
      path: '/_dshx/api/launches/bad%2Fid',
      headers: sameOriginHeaders,
    })
    assert.equal(badDelLaunch.status, 400)

    const delLaunchRes = await rawHttpRequest(gwPort, {
      method: 'DELETE',
      path: '/_dshx/api/launches/2222222222222222',
      headers: sameOriginHeaders,
    })
    assert.equal(delLaunchRes.status, 200)
    assert.deepEqual(calls.removeLaunch, ['2222222222222222'])

    // 6. 设备 PATCH 重命名（空名 400、不存在 404、成功 200）
    const emptyRename = await rawHttpRequest(gwPort, {
      method: 'PATCH',
      path: `/_dshx/api/devices/${encodeURIComponent(pairData.device.deviceId)}`,
      headers: sameOriginHeaders,
      body: JSON.stringify({ deviceName: '   ' }),
    })
    assert.equal(emptyRename.status, 400)

    const missingRename = await rawHttpRequest(gwPort, {
      method: 'PATCH',
      path: '/_dshx/api/devices/dev_missing_123',
      headers: sameOriginHeaders,
      body: JSON.stringify({ deviceName: 'New Name' }),
    })
    assert.equal(missingRename.status, 404)

    const okRename = await rawHttpRequest(gwPort, {
      method: 'PATCH',
      path: `/_dshx/api/devices/${encodeURIComponent(pairData.device.deviceId)}`,
      headers: sameOriginHeaders,
      body: JSON.stringify({ deviceName: '我的主用安卓' }),
    })
    assert.equal(okRename.status, 200)
    assert.equal(JSON.parse(okRename.body).device.deviceName, '我的主用安卓')

    // 7. 版本管理（列表 / 查更新 / 安装 / 卸载）
    const verRes = await rawHttpRequest(gwPort, { path: '/_dshx/api/versions?check=1', headers: { cookie: deviceCookie } })
    assert.equal(verRes.status, 200)
    const verData = JSON.parse(verRes.body)
    assert.equal(verData.ok, true)
    assert.equal(verData.current, '0.2.2')
    assert.equal(verData.latest, '0.2.3')
    assert.equal(verData.installed.length, 2)
    assert.equal(verData.installed[0].running, true)
    assert.deepEqual(calls.getVersions, [true])

    const instVerRes = await rawHttpRequest(gwPort, {
      method: 'POST',
      path: '/_dshx/api/versions/install',
      headers: sameOriginHeaders,
      body: JSON.stringify({ version: '0.2.3' }),
    })
    assert.equal(instVerRes.status, 200)
    assert.equal(JSON.parse(instVerRes.body).version, '0.2.3')

    const uninstVerRes = await rawHttpRequest(gwPort, {
      method: 'POST',
      path: '/_dshx/api/versions/uninstall',
      headers: sameOriginHeaders,
      body: JSON.stringify({ version: '0.2.1' }),
    })
    assert.equal(uninstVerRes.status, 200)
    assert.deepEqual(calls.uninstallVersion, ['0.2.1'])

    // 8. 插件管理（无 icon / 无路径 + 开关 + 单/全量更新）
    const plugRes = await rawHttpRequest(gwPort, { path: '/_dshx/api/plugins?profile=work', headers: { cookie: deviceCookie } })
    assert.equal(plugRes.status, 200)
    assert.equal(plugRes.body.includes('HUGE_ICON_BLOB'), false)
    assert.equal(plugRes.body.includes('profileDir'), false)
    assert.equal(plugRes.body.includes('patchPath'), false)
    assert.equal(plugRes.body.includes('Alice'), false)
    const plugData = JSON.parse(plugRes.body)
    assert.equal(plugData.plugins.length, 2)
    assert.deepEqual(Object.keys(plugData.plugins[1]).sort(), [
      'description', 'displayName', 'enabled', 'incompatible', 'latest', 'name', 'official', 'version',
    ])

    const plugToggleRes = await rawHttpRequest(gwPort, {
      method: 'POST',
      path: '/_dshx/api/plugins/toggle',
      headers: sameOriginHeaders,
      body: JSON.stringify({ name: 'dsh-plugin-demo', enabled: false, profile: 'work' }),
    })
    assert.equal(plugToggleRes.status, 200)
    assert.equal(JSON.parse(plugToggleRes.body).changed, true)

    const plugUpdateRes = await rawHttpRequest(gwPort, {
      method: 'POST',
      path: '/_dshx/api/plugins/update',
      headers: sameOriginHeaders,
      body: JSON.stringify({ all: true, profile: 'work' }),
    })
    assert.equal(plugUpdateRes.status, 200)
    assert.equal(JSON.parse(plugUpdateRes.body).updated.done.length, 1)

    // 9. MCP 管理 + 严格脱敏断言（env / headers / url 凭据与 query / args / cwd / config 零泄漏）
    const mcpRes = await rawHttpRequest(gwPort, { path: '/_dshx/api/mcp?profile=work', headers: { cookie: deviceCookie } })
    assert.equal(mcpRes.status, 200)
    for (const secret of [
      'ghp_SUPER_SECRET_ENV', 'GITHUB_PERSONAL_ACCESS_TOKEN', 'SECRET_2',
      'SECRET_ARG_VALUE', 'secret-work', 'RAW_CONFIG_SECRET',
      'hunter2', 'admin', 'TOP_SECRET_QUERY', 'SECRET_HEADER_BEARER', 'SECRET_X_KEY', 'Authorization',
    ]) {
      assert.equal(mcpRes.body.includes(secret), false, `/_dshx/api/mcp 绝不能泄漏 ${secret}`)
    }
    const mcpData = JSON.parse(mcpRes.body)
    assert.equal(mcpData.servers.length, 2)
    assert.deepEqual(mcpData.servers[0], {
      id: 'mcp-1',
      serverName: 'github',
      transport: 'stdio',
      enabled: true,
      command: 'npx',
      url: '',
      description: 'GitHub MCP',
      envCount: 2,
    })
    assert.deepEqual(mcpData.servers[1], {
      id: 'mcp-2',
      serverName: 'remote-api',
      transport: 'streamable-http',
      enabled: false,
      command: '',
      url: 'https://api.mcp.example.com:8443/v2/mcp',
      description: 'Remote HTTP MCP',
      envCount: 0,
    })

    const mcpToggleRes = await rawHttpRequest(gwPort, {
      method: 'POST',
      path: '/_dshx/api/mcp/toggle',
      headers: sameOriginHeaders,
      body: JSON.stringify({ serverName: 'remote-api', id: 'mcp-2', enabled: true, profile: 'work' }),
    })
    assert.equal(mcpToggleRes.status, 200)
    assert.equal(mcpToggleRes.body.includes('hunter2'), false)
    assert.equal(mcpToggleRes.body.includes('SECRET_HEADER_BEARER'), false)
    assert.equal(JSON.parse(mcpToggleRes.body).servers[0].enabled, true)

    const mcpProbeRes = await rawHttpRequest(gwPort, {
      method: 'POST',
      path: '/_dshx/api/mcp/probe',
      headers: sameOriginHeaders,
      body: JSON.stringify({ serverNames: ['github', 'remote-api'], profile: 'work' }),
    })
    assert.equal(mcpProbeRes.status, 200)
    assert.equal(mcpProbeRes.body.includes('hunter2'), false)
    assert.equal(mcpProbeRes.body.includes('TOP_SECRET_QUERY'), false)
    assert.equal(mcpProbeRes.body.includes('should-not-appear'), false)
    const probeData = JSON.parse(mcpProbeRes.body)
    assert.deepEqual(probeData.results[0], { serverName: 'github', ok: true, stage: 'ok', latencyMs: 128, error: '' })
    assert.equal(probeData.results[1].ok, false)
    assert.equal(probeData.results[1].stage, 'auth')
    assert.equal(probeData.results[1].latencyMs, 45)
    assert.ok(probeData.results[1].error.includes('https://api.mcp.example.com/v2/mcp'))

    // 10. Skills 管理 + 严格脱敏断言（零 OS dir / file / roots 路径泄漏）
    const skillsRes = await rawHttpRequest(gwPort, { path: '/_dshx/api/skills?profile=web', headers: { cookie: deviceCookie } })
    assert.equal(skillsRes.status, 200)
    for (const forbidden of ['C:\\Users\\Alice', 'Alice', '"dir"', '"file"', '"roots"']) {
      assert.equal(skillsRes.body.includes(forbidden), false, `/_dshx/api/skills 绝不能泄漏 ${forbidden}`)
    }
    const skillsData = JSON.parse(skillsRes.body)
    assert.equal(skillsData.localSkills, true)
    assert.deepEqual(skillsData.skills, [
      { name: 'code-review', path: 'code-review/SKILL.md', root: 'dsh', enabled: true, description: 'Code review checklist' },
      { name: 'disabled-one', path: 'disabled-one.md', root: 'agents', enabled: false, description: 'Muted skill' },
    ])

    const skillToggleRes = await rawHttpRequest(gwPort, {
      method: 'POST',
      path: '/_dshx/api/skills/toggle',
      headers: sameOriginHeaders,
      body: JSON.stringify({ root: 'dsh', path: 'code-review/SKILL.md', enabled: false, profile: 'web' }),
    })
    assert.equal(skillToggleRes.status, 200)
    assert.equal(skillToggleRes.body.includes('Alice'), false)
    assert.equal(JSON.parse(skillToggleRes.body).skills[0].enabled, false)

    const localSkillRes = await rawHttpRequest(gwPort, {
      method: 'POST',
      path: '/_dshx/api/skills/local',
      headers: sameOriginHeaders,
      body: JSON.stringify({ enabled: false, profile: 'web' }),
    })
    assert.equal(localSkillRes.status, 200)
    assert.equal(JSON.parse(localSkillRes.body).localSkills, false)

    // 11. Cloud Sync + 严格脱敏断言（S3 密钥 / WebDAV 帐密 / URL 凭据 / OS 路径零泄漏）+ run/stop
    const syncRes = await rawHttpRequest(gwPort, { path: '/_dshx/api/sync', headers: { cookie: deviceCookie } })
    assert.equal(syncRes.status, 200)
    for (const secret of [
      'AKIA_SHOULD_NOT_LEAK', 'SECRET_ACCESS_KEY_LEAK', 'SESSION_TOK_LEAK',
      'WEBDAV_USER_LEAK', 'WEBDAV_PASSWORD_LEAK', 'davuser', 'davpass',
      'SYNC_URL_SECRET', 'Alice', '"homes":', '"s3":', '"webdav":',
    ]) {
      assert.equal(syncRes.body.includes(secret), false, `/_dshx/api/sync 绝不能泄漏 ${secret}`)
    }
    const syncData = JSON.parse(syncRes.body)
    assert.equal('s3' in syncData, false)
    assert.equal('webdav' in syncData, false)
    assert.equal('homes' in syncData, false)
    assert.deepEqual(Object.keys(syncData).sort(), [
      'configured', 'missing', 'ok', 'policy', 'remoteUrl', 'running', 'scopes', 'state', 'store',
    ])
    assert.equal(syncData.remoteUrl, 'https://s3.example.com/my-bucket/dsh')

    // 本地目录/ZIP 同步模式也绝不能通过 remoteUrl 泄漏本机绝对路径
    syncStoreMode = 'folder'
    const folderSyncRes = await rawHttpRequest(gwPort, { path: '/_dshx/api/sync', headers: { cookie: deviceCookie } })
    assert.equal(folderSyncRes.status, 200)
    assert.equal(folderSyncRes.body.includes('Alice'), false)
    assert.equal(JSON.parse(folderSyncRes.body).remoteUrl, '')
    syncStoreMode = 's3'

    const badSyncRun = await rawHttpRequest(gwPort, {
      method: 'POST',
      path: '/_dshx/api/sync/run',
      headers: sameOriginHeaders,
      body: JSON.stringify({ mode: 'invalid' }),
    })
    assert.equal(badSyncRun.status, 400)

    const syncRunRes = await rawHttpRequest(gwPort, {
      method: 'POST',
      path: '/_dshx/api/sync/run',
      headers: sameOriginHeaders,
      body: JSON.stringify({ mode: 'up', scopes: ['sessions'], policy: 'skip' }),
    })
    assert.equal(syncRunRes.status, 200)
    assert.equal(syncRunRes.body.includes('SECRET_ACCESS_KEY_LEAK'), false)
    assert.equal(syncRunRes.body.includes('WEBDAV_PASSWORD_LEAK'), false)
    const syncRunData = JSON.parse(syncRunRes.body)
    assert.equal(syncRunData.ok, true)
    assert.equal(syncRunData.summary.uploaded, 3)

    const syncStopRes = await rawHttpRequest(gwPort, {
      method: 'POST',
      path: '/_dshx/api/sync/stop',
      headers: sameOriginHeaders,
    })
    assert.equal(syncStopRes.status, 200)
    assert.equal(syncStopRes.body.includes('SECRET_ACCESS_KEY_LEAK'), false)
    assert.equal(JSON.parse(syncStopRes.body).stopped, true)
    assert.equal(calls.stopSync, 1)
  } finally {
    await ctrl.stop()
    rmSync(appDir, { recursive: true, force: true })
  }
})

function openSseStream(port, { path = '/_dshx/api/events', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const events = []
    const waiters = []
    let buffer = ''
    let closed = false
    let closeResolve = null
    const closedPromise = new Promise((r) => { closeResolve = r })

    const notifyWaiters = () => {
      for (let i = waiters.length - 1; i >= 0; i--) {
        const w = waiters[i]
        const idx = events.findIndex((ev, pos) => pos >= w.fromIndex && w.predicate(ev))
        if (idx !== -1) {
          waiters.splice(i, 1)
          clearTimeout(w.timer)
          w.resolve(events[idx])
        }
      }
    }

    const req = http.request({
      host: '127.0.0.1',
      port,
      method: 'GET',
      path,
      headers: {
        accept: 'text/event-stream',
        'accept-encoding': 'br, gzip',
        ...headers,
      },
    }, (res) => {
      res.setEncoding('utf8')
      res.on('data', (chunk) => {
        buffer += chunk
        let sepIdx
        while ((sepIdx = buffer.indexOf('\n\n')) !== -1) {
          const block = buffer.slice(0, sepIdx)
          buffer = buffer.slice(sepIdx + 2)
          if (!block.trim() || block.startsWith(':')) continue
          let event = 'message'
          const dataLines = []
          for (const line of block.split('\n')) {
            if (line.startsWith('event:')) event = line.slice(6).trim()
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim())
          }
          const rawData = dataLines.join('\n')
          let data = rawData
          try { data = JSON.parse(rawData) } catch { /* 保留原始文本 */ }
          events.push({ event, data })
          notifyWaiters()
        }
      })
      const markClosed = () => {
        if (closed) return
        closed = true
        for (const w of waiters.splice(0)) {
          clearTimeout(w.timer)
          w.reject(new Error('SSE stream closed before expected event'))
        }
        closeResolve(true)
      }
      res.once('end', markClosed)
      res.once('close', markClosed)
      res.once('error', markClosed)

      resolve({
        status: res.statusCode,
        headers: res.headers,
        events,
        closedPromise,
        waitForEvent(predicate, { timeoutMs = 2000, fromIndex = 0 } = {}) {
          const existing = events.slice(fromIndex).find(predicate)
          if (existing) return Promise.resolve(existing)
          if (closed) return Promise.reject(new Error('SSE stream already closed'))
          return new Promise((resEv, rejEv) => {
            const entry = {
              predicate,
              fromIndex,
              resolve: resEv,
              reject: rejEv,
              timer: setTimeout(() => {
                const pos = waiters.indexOf(entry)
                if (pos !== -1) waiters.splice(pos, 1)
                rejEv(new Error(`Timed out waiting for SSE event (${timeoutMs}ms)`))
              }, timeoutMs),
            }
            waiters.push(entry)
          })
        },
        close() {
          req.destroy()
          res.destroy()
        },
      })
    })
    req.on('error', (err) => {
      if (!closed) reject(err)
    })
    req.end()
  })
}

test('Wave 11 实时推送：SSE (/_dshx/api/events) 鉴权/不压缩/状态防抖/通知直推/吊销即断 + 通知长轮询 (?wait=N) 与停服清理', async () => {
  const appDir = mkdtempSync(join(tmpdir(), 'dshx-remote-w11-'))
  let settingsState = { remoteAccess: safeRemoteAccess({ enabled: true, bindLan: false }) }
  const ctrl = createRemoteAccessController({
    appDir,
    publicDir: PUBLIC_DIR,
    getSettings: () => settingsState,
    updateSettings: async (next) => { settingsState = { ...settingsState, remoteAccess: next } },
    getHostInfo: () => ({ hostId: 'host_wave11_test', hostName: 'Wave11-Host', version: '0.9.9-w11' }),
    pickLanAddressFn: () => '',
  })

  const openStreams = []
  try {
    const started = await ctrl.start()
    assert.equal(started.gateway.running, true)
    const gwPort = started.gateway.port

    // 1. 未鉴权请求 /_dshx/api/events 必须返回 401
    const unauthEvents = await rawHttpRequest(gwPort, {
      path: '/_dshx/api/events',
      headers: { accept: 'text/event-stream', connection: 'close' },
    })
    assert.equal(unauthEvents.status, 401)
    assert.equal(JSON.parse(unauthEvents.body).error, 'unauthorized')

    // 配对两台设备：Device A（验证吊销即断）与 Device B（验证隔离且持续在线）
    const pairDevice = async (name) => {
      const pairing = ctrl.createPairing()
      const res = await rawHttpRequest(gwPort, {
        method: 'POST',
        path: '/_dshx/api/pair/complete',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: pairing.code, deviceName: name, platform: 'android' }),
      })
      assert.equal(res.status, 200)
      const data = JSON.parse(res.body)
      const cookie = extractCookiePair(res.headers['set-cookie'], 'dsh-x-device')
      return { deviceId: data.device.deviceId, token: data.token, cookie }
    }

    const devA = await pairDevice('Phone A')
    const devB = await pairDevice('Phone B')

    // 非 GET 请求 /_dshx/api/events 返回 405
    const postEvents = await rawHttpRequest(gwPort, {
      method: 'POST',
      path: '/_dshx/api/events',
      headers: { authorization: `Bearer ${devA.token}`, connection: 'close' },
    })
    assert.equal(postEvents.status, 405)

    // 2. 建立两条 SSE 流：校验响应头、绝不压缩、立即下发 ready
    const sseA = await openSseStream(gwPort, { headers: { cookie: devA.cookie } })
    openStreams.push(sseA)
    const sseB = await openSseStream(gwPort, { headers: { authorization: `Bearer ${devB.token}` } })
    openStreams.push(sseB)

    assert.equal(sseA.status, 200)
    assert.equal(sseA.headers['content-type'], 'text/event-stream; charset=utf-8')
    assert.equal(sseA.headers['cache-control'], 'no-cache, no-transform')
    assert.equal(sseA.headers['x-accel-buffering'], 'no')
    assert.equal(sseA.headers['content-encoding'], undefined, 'SSE 响应绝不能被压缩')

    const readyA = await sseA.waitForEvent((ev) => ev.event === 'ready')
    assert.equal(readyA.data.ok, true)
    assert.equal(readyA.data.hostId, 'host_wave11_test')
    assert.ok(readyA.data.boot)
    assert.equal(readyA.data.seq, 0)
    const readyB = await sseB.waitForEvent((ev) => ev.event === 'ready')
    assert.equal(readyB.data.boot, readyA.data.boot)
    assert.equal(ctrl._getRealtimeCounts().sse, 2)

    // 3. notifyStateChanged() 200ms 防抖合并突发调用并推送 state 事件
    const stateStartIdx = sseA.events.length
    ctrl.notifyStateChanged()
    ctrl.notifyStateChanged()
    ctrl.notifyStateChanged()
    const stateEvA = await sseA.waitForEvent((ev) => ev.event === 'state', { fromIndex: stateStartIdx, timeoutMs: 1200 })
    assert.equal(typeof stateEvA.data.ts, 'number')
    assert.equal(stateEvA.data.seq, 0)
    await new Promise((r) => setTimeout(r, 260))
    const stateCountA = sseA.events.filter((ev) => ev.event === 'state').length
    assert.equal(stateCountA, 1, '200ms 内的多次 notifyStateChanged 应防抖合并为一次 state 广播')

    // 4. pushNotice() 立即向所有在线 SSE 客户端推送 notice 事件
    const noticeIdxA = sseA.events.length
    const pushed1 = ctrl.pushNotice({
      title: '等你确认',
      body: '是否允许执行 git push',
      instanceKey: '0.2.2@web',
      instanceName: 'DSH A',
    })
    const noticeEvA = await sseA.waitForEvent((ev) => ev.event === 'notice', { fromIndex: noticeIdxA, timeoutMs: 600 })
    assert.equal(noticeEvA.data.boot, readyA.data.boot)
    assert.equal(noticeEvA.data.seq, pushed1.seq)
    assert.equal(noticeEvA.data.notice.title, '等你确认')
    assert.equal(noticeEvA.data.notice.kind, 'approval')

    // 5. 长轮询既有即时分支校验：?init=1&wait=25 / ?boot=stale&wait=25 / 已有未读时 ?since=0&wait=25 均应立即返回
    const tInit = Date.now()
    const initWaitRes = await rawHttpRequest(gwPort, {
      path: '/_dshx/api/notices?init=1&wait=25',
      headers: { authorization: `Bearer ${devB.token}` },
    })
    assert.equal(initWaitRes.status, 200)
    assert.ok(Date.now() - tInit < 400, 'init=1 即使带 wait=25 也必须立即返回')
    const initWaitData = JSON.parse(initWaitRes.body)
    assert.deepEqual(initWaitData.notices, [])
    assert.equal(initWaitData.seq, pushed1.seq)

    const tUnread = Date.now()
    const unreadWaitRes = await rawHttpRequest(gwPort, {
      path: `/_dshx/api/notices?boot=${encodeURIComponent(readyA.data.boot)}&since=0&wait=25`,
      headers: { authorization: `Bearer ${devB.token}` },
    })
    assert.equal(unreadWaitRes.status, 200)
    assert.ok(Date.now() - tUnread < 400, '已有未读通知时即使带 wait=25 也必须立即返回')
    assert.equal(JSON.parse(unreadWaitRes.body).notices.length, 1)

    const tReset = Date.now()
    const resetWaitRes = await rawHttpRequest(gwPort, {
      path: '/_dshx/api/notices?boot=stale_boot&since=999&wait=25',
      headers: { authorization: `Bearer ${devB.token}` },
    })
    assert.equal(resetWaitRes.status, 200)
    assert.ok(Date.now() - tReset < 400, 'boot 重置时即使带 wait=25 也必须立即返回')
    assert.equal(JSON.parse(resetWaitRes.body).reset, true)

    // 6. 长轮询即时唤醒：since=currentSeq&wait=5 在 pushNotice() 触发后 < 500ms 立即返回新通知
    const wakeStart = Date.now()
    const wakePromise = rawHttpRequest(gwPort, {
      path: `/_dshx/api/notices?boot=${encodeURIComponent(readyA.data.boot)}&since=${pushed1.seq}&wait=5`,
      headers: { authorization: `Bearer ${devB.token}` },
    })
    await new Promise((r) => setTimeout(r, 60))
    assert.equal(ctrl._getRealtimeCounts().noticeWaiters, 1)
    const pushed2 = ctrl.pushNotice({
      title: '任务完成',
      body: '构建与测试全部通过',
      instanceKey: '0.2.2@web',
    })
    const wakeRes = await wakePromise
    const wakeElapsed = Date.now() - wakeStart
    assert.equal(wakeRes.status, 200)
    assert.ok(wakeElapsed < 500, `长轮询应在 pushNotice 后迅速唤醒（< 500ms），实际 ${wakeElapsed}ms`)
    const wakeData = JSON.parse(wakeRes.body)
    assert.equal(wakeData.ok, true)
    assert.equal(wakeData.reset, false)
    assert.equal(wakeData.seq, pushed2.seq)
    assert.equal(wakeData.notices.length, 1)
    assert.equal(wakeData.notices[0].seq, pushed2.seq)
    assert.equal(wakeData.notices[0].title, '任务完成')
    assert.equal(ctrl._getRealtimeCounts().noticeWaiters, 0)

    // 7. 长轮询超时返回空数组：wait=1 在无新通知时干净返回 200 notices: []
    const timeoutStart = Date.now()
    const timeoutRes = await rawHttpRequest(gwPort, {
      path: `/_dshx/api/notices?boot=${encodeURIComponent(readyA.data.boot)}&since=${pushed2.seq}&wait=1`,
      headers: { authorization: `Bearer ${devB.token}` },
    })
    const timeoutElapsed = Date.now() - timeoutStart
    assert.equal(timeoutRes.status, 200)
    assert.ok(timeoutElapsed >= 850 && timeoutElapsed < 2500, `wait=1 应在约 1s 后超时返回，实际 ${timeoutElapsed}ms`)
    const timeoutData = JSON.parse(timeoutRes.body)
    assert.equal(timeoutData.ok, true)
    assert.equal(timeoutData.reset, false)
    assert.deepEqual(timeoutData.notices, [])
    assert.equal(ctrl._getRealtimeCounts().noticeWaiters, 0)

    // 8. 吊销设备 A 时：设备 A 的 SSE 流立刻断开、设备 A 正在等待的 long-poll 立刻返回 401，且不影响设备 B
    const revokePollStart = Date.now()
    const revokePollPromise = rawHttpRequest(gwPort, {
      path: `/_dshx/api/notices?boot=${encodeURIComponent(readyA.data.boot)}&since=${pushed2.seq}&wait=5`,
      headers: { authorization: `Bearer ${devA.token}` },
    })
    await new Promise((r) => setTimeout(r, 60))
    assert.equal(ctrl._getRealtimeCounts().noticeWaiters, 1)

    ctrl.revokeDevice(devA.deviceId)

    const [sseAClosed, revokePollRes] = await Promise.all([
      Promise.race([
        sseA.closedPromise,
        new Promise((resolve) => setTimeout(() => resolve(false), 1000)),
      ]),
      revokePollPromise,
    ])
    const revokeElapsed = Date.now() - revokePollStart
    assert.equal(sseAClosed, true, '吊销设备 A 后其 SSE 连接应立即关闭')
    assert.equal(revokePollRes.status, 401, '吊销设备 A 后其挂起的长轮询应立即返回 401')
    assert.equal(JSON.parse(revokePollRes.body).error, 'unauthorized')
    assert.ok(revokeElapsed < 600, `吊销唤醒长轮询应即时完成，实际 ${revokeElapsed}ms`)
    assert.equal(ctrl._getRealtimeCounts().sse, 1, '设备 B 的 SSE 仍应保持活跃')
    assert.equal(ctrl._getRealtimeCounts().noticeWaiters, 0)

    // 设备 B 仍能收到后续通知
    const idxB = sseB.events.length
    const pushed3 = ctrl.pushNotice({ title: '设备 B 专属验证', body: 'ok' })
    const noticeEvB = await sseB.waitForEvent((ev) => ev.event === 'notice' && ev.data.seq === pushed3.seq, {
      fromIndex: idxB,
      timeoutMs: 600,
    })
    assert.equal(noticeEvB.data.notice.title, '设备 B 专属验证')

    // 9. ctrl.stop() 在存在活跃 SSE 与挂起长轮询时绝不卡死并彻底释放计数
    const stopPollPromise = rawHttpRequest(gwPort, {
      path: `/_dshx/api/notices?boot=${encodeURIComponent(readyA.data.boot)}&since=${pushed3.seq}&wait=25`,
      headers: { authorization: `Bearer ${devB.token}` },
    }).catch(() => null)
    await new Promise((r) => setTimeout(r, 60))
    assert.equal(ctrl._getRealtimeCounts().sse, 1)
    assert.equal(ctrl._getRealtimeCounts().noticeWaiters, 1)

    const stopStart = Date.now()
    await ctrl.stop()
    const stopElapsed = Date.now() - stopStart
    assert.ok(stopElapsed < 1000, `存在活跃 SSE 与长轮询时 stop() 不应挂起，实际 ${stopElapsed}ms`)
    assert.deepEqual(ctrl._getRealtimeCounts(), { sse: 0, noticeWaiters: 0 })
    const stopPollRes = await Promise.race([
      stopPollPromise,
      new Promise((resolve) => setTimeout(() => resolve('timeout'), 1000)),
    ])
    assert.notEqual(stopPollRes, 'timeout', 'stop() 后挂起的长轮询请求应立即收尾')
  } finally {
    for (const s of openStreams) {
      try { s.close() } catch { /* ignore */ }
    }
    await ctrl.stop()
    rmSync(appDir, { recursive: true, force: true })
  }
})

async function pickBindableTestLanHost() {
  const canBind = (host) => new Promise((resolve) => {
    const srv = net.createServer()
    srv.once('error', () => resolve(false))
    srv.listen(0, host, () => {
      srv.close(() => resolve(true))
    })
  })
  if (await canBind('127.0.0.2')) return '127.0.0.2'
  const lan = pickLanAddress()
  if (lan && await canBind(lan)) return lan
  return ''
}

function sendUdpDiscoveryProbe(port, payload, { host = '127.0.0.1', timeoutMs = 400 } = {}) {
  return new Promise((resolve, reject) => {
    const client = dgram.createSocket('udp4')
    let settled = false
    let timer = null

    const finish = (result, err = null) => {
      if (settled) return
      settled = true
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      const done = () => {
        if (err) reject(err)
        else resolve(result)
      }
      try {
        client.close(done)
      } catch {
        done()
      }
    }

    client.once('error', (err) => finish(null, err))
    client.once('message', (msg, rinfo) => {
      const raw = msg.toString('utf8')
      let json = null
      try { json = JSON.parse(raw) } catch { /* 保留原始文本 */ }
      finish({ raw, json, rinfo })
    })

    timer = setTimeout(() => finish(null), timeoutMs)
    const buf = Buffer.isBuffer(payload)
      ? payload
      : Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload), 'utf8')
    client.send(buf, port, host, (err) => {
      if (err) finish(null, err)
    })
  })
}

test('Wave 12 局域网 UDP 自动发现：匹配/通配/失配过滤、恶意包丢弃、零密钥泄漏、限流与停服清理', async () => {
  assert.equal(LAN_DISCOVERY_PORT, 41982)
  assert.equal(LAN_DISCOVERY_MAGIC, 'DSHX_DISCOVER_V1')

  const lanHost = await pickBindableTestLanHost()
  assert.ok(lanHost, '测试环境应至少存在一个可绑定的辅助 IPv4 地址（127.0.0.2 或本机 LAN IP）')

  const appDir = mkdtempSync(join(SUITE_ROOT, 'wave12-lan-disc-'))
  let settingsState = {
    remoteAccess: safeRemoteAccess({ enabled: true, gatewayPort: 0, bindLan: true }),
  }
  let fakeNow = Date.now()
  const secretTunnelToken = 'eyJ3YXZlMTIiOiJTRUNSRVRfVFVOTkVMX1RPS0VOX1dBVEVIIn0='

  const ctrl = createRemoteAccessController({
    appDir,
    publicDir: PUBLIC_DIR,
    getSettings: () => settingsState,
    updateSettings: async (next) => { settingsState = { ...settingsState, remoteAccess: next } },
    getHostInfo: () => ({ hostId: 'host_wave12_lan', hostName: 'Wave12-LAN-Host', version: '0.12.0-test' }),
    pickLanAddressFn: () => lanHost,
    discoveryPort: 0,
    now: () => fakeNow,
  })

  try {
    const started = await ctrl.start()
    assert.equal(started.gateway.running, true)
    assert.equal(started.gateway.lanUrl, `http://${lanHost}:${started.gateway.port}`)
    const discPort = ctrl._getDiscoveryPort()
    assert.ok(Number.isInteger(discPort) && discPort > 0, 'bindLan=true 且存在 lanUrl 时应启动 UDP 发现端口')

    // 配对真实设备并保存隧道 Token，确保发现响应绝不泄漏任何敏感信息
    await ctrl.applyConfig({
      tunnel: { mode: 'token', token: secretTunnelToken, publicUrl: 'https://secret-tun.example.com' },
    })
    const pairing = ctrl.createPairing()
    const pairRes = await rawHttpRequest(started.gateway.port, {
      method: 'POST',
      path: '/_dshx/api/pair/complete',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: pairing.code, deviceName: 'Pixel LAN', platform: 'android' }),
    })
    assert.equal(pairRes.status, 200)
    const pairData = JSON.parse(pairRes.body)

    // 1. 精确匹配 hostId：返回完整公开字段、回显 nonce，且零敏感字段
    const exactRes = await sendUdpDiscoveryProbe(discPort, {
      magic: LAN_DISCOVERY_MAGIC,
      hostId: 'host_wave12_lan',
      nonce: 'nonce_exact_01',
    })
    assert.ok(exactRes && exactRes.json, '匹配 hostId 应收到 UDP 发现应答')
    assert.deepEqual(Object.keys(exactRes.json).sort(), [
      'hostId', 'hostName', 'lanUrl', 'magic', 'nonce', 'port', 'type', 'version',
    ])
    assert.deepEqual(exactRes.json, {
      magic: LAN_DISCOVERY_MAGIC,
      type: 'reply',
      nonce: 'nonce_exact_01',
      hostId: 'host_wave12_lan',
      hostName: 'Wave12-LAN-Host',
      port: started.gateway.port,
      lanUrl: `http://${lanHost}:${started.gateway.port}`,
      version: '0.12.0-test',
    })
    for (const secret of [
      pairData.token,
      pairData.device.deviceId,
      secretTunnelToken,
      'secret-tun.example.com',
      'devices',
      'token',
    ]) {
      assert.equal(exactRes.raw.includes(secret), false, `UDP 发现响应绝不能泄漏 ${secret}`)
    }

    // 2. 通配空 hostId 与省略 hostId 均应答，且超长 nonce 截断至 32 字符
    const longNonce = 'n'.repeat(48)
    const wildcardEmpty = await sendUdpDiscoveryProbe(discPort, {
      magic: LAN_DISCOVERY_MAGIC,
      hostId: '',
      nonce: longNonce,
    })
    assert.ok(wildcardEmpty?.json)
    assert.equal(wildcardEmpty.json.hostId, 'host_wave12_lan')
    assert.equal(wildcardEmpty.json.nonce, 'n'.repeat(32))

    const wildcardOmitted = await sendUdpDiscoveryProbe(discPort, {
      magic: LAN_DISCOVERY_MAGIC,
      nonce: 'wild_2',
    })
    assert.ok(wildcardOmitted?.json)
    assert.equal(wildcardOmitted.json.hostId, 'host_wave12_lan')
    assert.equal(wildcardOmitted.json.nonce, 'wild_2')

    // 3. 失配 hostId、超 256B 载荷、非法 JSON、错误 magic 与 type=reply 回环包均必须静默丢弃
    const ignoredPayloads = [
      { magic: LAN_DISCOVERY_MAGIC, hostId: 'other_host_999', nonce: 'mismatch' },
      { magic: LAN_DISCOVERY_MAGIC, hostId: '', nonce: 'oversized', pad: 'x'.repeat(260) },
      '{invalid json payload',
      { magic: 'WRONG_MAGIC_V1', hostId: '', nonce: 'bad_magic' },
      { magic: LAN_DISCOVERY_MAGIC, type: 'reply', hostId: 'host_wave12_lan', nonce: 'loop' },
    ]
    const ignoredReplies = await Promise.all(
      ignoredPayloads.map((p) => sendUdpDiscoveryProbe(discPort, p, { timeoutMs: 180 })),
    )
    for (let i = 0; i < ignoredReplies.length; i++) {
      assert.equal(ignoredReplies[i], null, `非法/失配探测包 #${i} 不应收到应答`)
    }

    // 4. 滑动 1000ms 窗口限流（每窗口最多 20 次应答），窗口滑过后自动恢复
    fakeNow += 2000
    for (let i = 0; i < 20; i++) {
      const okReply = await sendUdpDiscoveryProbe(discPort, {
        magic: LAN_DISCOVERY_MAGIC,
        hostId: 'host_wave12_lan',
        nonce: `rl_${i}`,
      }, { timeoutMs: 300 })
      assert.ok(okReply?.json, `限流窗口内第 ${i + 1} 次请求应收到应答`)
      assert.equal(okReply.json.nonce, `rl_${i}`)
    }
    const throttledReply = await sendUdpDiscoveryProbe(discPort, {
      magic: LAN_DISCOVERY_MAGIC,
      hostId: 'host_wave12_lan',
      nonce: 'rl_over',
    }, { timeoutMs: 180 })
    assert.equal(throttledReply, null, '超过单秒 20 次限流阈值后应静默丢弃防放大')

    fakeNow += 1001
    const recoveredReply = await sendUdpDiscoveryProbe(discPort, {
      magic: LAN_DISCOVERY_MAGIC,
      hostId: 'host_wave12_lan',
      nonce: 'rl_after',
    }, { timeoutMs: 300 })
    assert.ok(recoveredReply?.json, '滑动窗口过期后应恢复正常应答')
    assert.equal(recoveredReply.json.nonce, 'rl_after')

    // 5. 关闭 bindLan 会同步关闭 UDP 发现端口；重新开启后再 stop() 不挂起且彻底释放
    await ctrl.applyConfig({ bindLan: false })
    assert.equal(ctrl._getDiscoveryPort(), 0)
    const afterDisable = await sendUdpDiscoveryProbe(discPort, {
      magic: LAN_DISCOVERY_MAGIC,
      hostId: 'host_wave12_lan',
      nonce: 'after_off',
    }, { timeoutMs: 150 })
    assert.equal(afterDisable, null)

    await ctrl.applyConfig({ bindLan: true })
    assert.ok(ctrl._getDiscoveryPort() > 0)

    const stopStart = Date.now()
    await ctrl.stop()
    assert.ok(Date.now() - stopStart < 1000, 'stop() 应立即关闭 UDP 发现套接字且不挂起')
    assert.equal(ctrl._getDiscoveryPort(), 0)
  } finally {
    await ctrl.stop()
    rmSync(appDir, { recursive: true, force: true })
  }
})

test('Wave 12 局域网 UDP 发现守卫：bindLan=false / 无 lanUrl / 显式禁用时不监听，端口被占用时优雅降级不阻断网关', async () => {
  const lanHost = await pickBindableTestLanHost()
  assert.ok(lanHost)

  // 1. bindLan: false 时绝不打开 UDP 发现端口
  const dirNoLan = mkdtempSync(join(SUITE_ROOT, 'wave12-nolan-'))
  let stNoLan = { remoteAccess: safeRemoteAccess({ enabled: true, gatewayPort: 0, bindLan: false }) }
  const ctrlNoLan = createRemoteAccessController({
    appDir: dirNoLan,
    publicDir: PUBLIC_DIR,
    getSettings: () => stNoLan,
    updateSettings: async (next) => { stNoLan = { ...stNoLan, remoteAccess: next } },
    pickLanAddressFn: () => lanHost,
    discoveryPort: 0,
  })

  // 2. bindLan: true 但无可用 LAN IP（lanUrl 为空）时也不打开 UDP 发现端口
  const dirEmptyLan = mkdtempSync(join(SUITE_ROOT, 'wave12-emptylan-'))
  let stEmptyLan = { remoteAccess: safeRemoteAccess({ enabled: true, gatewayPort: 0, bindLan: true }) }
  const ctrlEmptyLan = createRemoteAccessController({
    appDir: dirEmptyLan,
    publicDir: PUBLIC_DIR,
    getSettings: () => stEmptyLan,
    updateSettings: async (next) => { stEmptyLan = { ...stEmptyLan, remoteAccess: next } },
    pickLanAddressFn: () => '',
    discoveryPort: 0,
  })

  // 3. discoveryPort: false 或负数显式禁用 UDP 发现
  const dirDisabled = mkdtempSync(join(SUITE_ROOT, 'wave12-disc-off-'))
  let stDisabled = { remoteAccess: safeRemoteAccess({ enabled: true, gatewayPort: 0, bindLan: true }) }
  const ctrlDisabled = createRemoteAccessController({
    appDir: dirDisabled,
    publicDir: PUBLIC_DIR,
    getSettings: () => stDisabled,
    updateSettings: async (next) => { stDisabled = { ...stDisabled, remoteAccess: next } },
    pickLanAddressFn: () => lanHost,
    discoveryPort: false,
  })
  const dirNegPort = mkdtempSync(join(SUITE_ROOT, 'wave12-disc-neg-'))
  let stNegPort = { remoteAccess: safeRemoteAccess({ enabled: true, gatewayPort: 0, bindLan: true }) }
  const ctrlNegPort = createRemoteAccessController({
    appDir: dirNegPort,
    publicDir: PUBLIC_DIR,
    getSettings: () => stNegPort,
    updateSettings: async (next) => { stNegPort = { ...stNegPort, remoteAccess: next } },
    pickLanAddressFn: () => lanHost,
    discoveryPort: -1,
  })

  // 4. UDP 发现端口冲突（EACCES / EADDRINUSE）时仅记录一次日志，绝不拖垮网关启动
  const blocker = dgram.createSocket('udp4')
  await new Promise((resolve, reject) => {
    blocker.once('error', reject)
    blocker.bind(0, '0.0.0.0', () => {
      blocker.off('error', reject)
      resolve()
    })
  })
  const blockedPort = blocker.address().port
  const conflictLogs = []
  const dirConflict = mkdtempSync(join(SUITE_ROOT, 'wave12-disc-conflict-'))
  let stConflict = { remoteAccess: safeRemoteAccess({ enabled: true, gatewayPort: 0, bindLan: true }) }
  const ctrlConflict = createRemoteAccessController({
    appDir: dirConflict,
    publicDir: PUBLIC_DIR,
    getSettings: () => stConflict,
    updateSettings: async (next) => { stConflict = { ...stConflict, remoteAccess: next } },
    pickLanAddressFn: () => lanHost,
    onLog: (msg) => conflictLogs.push(msg),
    discoveryPort: blockedPort,
  })

  try {
    const resNoLan = await ctrlNoLan.start()
    assert.equal(resNoLan.gateway.running, true)
    assert.equal(resNoLan.gateway.lanUrl, '')
    assert.equal(ctrlNoLan._getDiscoveryPort(), 0)

    const resEmptyLan = await ctrlEmptyLan.start()
    assert.equal(resEmptyLan.gateway.running, true)
    assert.equal(resEmptyLan.gateway.lanUrl, '')
    assert.equal(ctrlEmptyLan._getDiscoveryPort(), 0)

    const resDisabled = await ctrlDisabled.start()
    assert.equal(resDisabled.gateway.running, true)
    assert.ok(resDisabled.gateway.lanUrl)
    assert.equal(ctrlDisabled._getDiscoveryPort(), 0)

    const resNegPort = await ctrlNegPort.start()
    assert.equal(resNegPort.gateway.running, true)
    assert.ok(resNegPort.gateway.lanUrl)
    assert.equal(ctrlNegPort._getDiscoveryPort(), 0)

    const resConflict = await ctrlConflict.start()
    assert.equal(resConflict.gateway.running, true, 'UDP 发现端口冲突绝不能影响远程网关启动')
    assert.equal(resConflict.gateway.lanUrl, `http://${lanHost}:${resConflict.gateway.port}`)
    assert.equal(resConflict.gateway.error, '')
    assert.equal(ctrlConflict._getDiscoveryPort(), 0)
    const warnLines = conflictLogs.filter((line) => line.includes(`UDP ${blockedPort}`))
    assert.equal(warnLines.length, 1, 'UDP 发现绑定失败应优雅降级并仅记录一次日志')
  } finally {
    await ctrlConflict.stop()
    await ctrlNegPort.stop()
    await ctrlDisabled.stop()
    await ctrlEmptyLan.stop()
    await ctrlNoLan.stop()
    await new Promise((resolve) => {
      try { blocker.close(() => resolve()) } catch { resolve() }
    })
    for (const d of [dirConflict, dirNegPort, dirDisabled, dirEmptyLan, dirNoLan]) {
      rmSync(d, { recursive: true, force: true })
    }
  }
})

test('局域网地址手动指定：网关绑设置里点名的那张网卡，网卡不在了退回自动并在状态里说明', { skip: !pickLanAddress() && '这台机器没有局域网 IPv4' }, async () => {
  const lanHost = pickLanAddress()
  assert.ok(lanHost)
  const appDir = mkdtempSync(join(SUITE_ROOT, 'lan-pick-'))
  // 网卡列表是可变的：模拟用户换 Wi-Fi / 组网工具退出后那条地址消失
  let visibleAddresses = [{ address: lanHost, name: 'WLAN', recommended: true }]
  let settingsState = {
    remoteAccess: safeRemoteAccess({ enabled: true, gatewayPort: 0, bindLan: true, lanHost }),
  }
  const ctrl = createRemoteAccessController({
    appDir,
    publicDir: PUBLIC_DIR,
    getSettings: () => settingsState,
    updateSettings: async (next) => { settingsState = { ...settingsState, remoteAccess: next } },
    // 自动选择给同一个地址：指定地址没生效时用例也不会「碰巧」通过
    pickLanAddressFn: () => lanHost,
    listLanAddressesFn: () => visibleAddresses,
    discoveryPort: 0,
  })

  try {
    const started = await ctrl.start()
    assert.equal(started.gateway.running, true)
    assert.equal(started.gateway.error, '', '指定的地址还在网卡上，不该报错')
    assert.equal(started.gateway.lanUrl, `http://${lanHost}:${started.gateway.port}`)
    assert.equal(started.config.lanHost, lanHost)
    assert.equal(started.lan.auto, lanHost)
    assert.deepEqual(started.lan.addresses, visibleAddresses)

    // 换成一条已经不在本机的地址：网关重绑到自动选出的地址，并把原因挂进 gateway.error
    visibleAddresses = []
    const switched = await ctrl.applyConfig({ lanHost: '192.168.250.250' })
    assert.equal(switched.gateway.running, true)
    assert.equal(switched.gateway.lanUrl, `http://${lanHost}:${switched.gateway.port}`)
    assert.match(switched.gateway.error, /192\.168\.250\.250/)
    assert.match(switched.gateway.error, /已自动改用/)
    assert.equal(switched.config.lanHost, '192.168.250.250')
    assert.deepEqual(switched.lan.addresses, [])
  } finally {
    await ctrl.stop()
    rmSync(appDir, { recursive: true, force: true })
  }
})

test('桌面端反代改写器：rewriteDesktopAppHtml / Css / Js 正确补全 /_dshx/app 前缀且不误伤外部与已带前缀路径', () => {
  const html = rewriteDesktopAppHtml(
    '<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1" /><link rel="stylesheet" href="/launcher.css?v=1" /><script src="/motion.js"></script></head><body><svg><use href="/icons.svg#lucide-settings"/></svg><a href="//cdn.example/a.js"></a><img data-src="/keep.png" src="/logo.png" /><a href="/_dshx/m/">m</a><script>const x = \'/icons.svg#lucide-check\'</script></body></html>',
  )
  assert.ok(html.includes('viewport-fit=cover'))
  assert.ok(html.includes('window.__DSHX_REMOTE_DESKTOP__=true'))
  assert.equal(html.includes('window.__DSHX_REMOTE_UNPAIRED__=true'), false)
  assert.equal(html.includes('window.__DSHX_REMOTE_ADD_HOST__=true'), false)
  assert.ok(html.includes('<link rel="manifest" href="/_dshx/m/manifest.json?v=3" />'))
  assert.ok(html.includes('href="/_dshx/app/launcher.css?v=1"'))
  assert.ok(html.includes('src="/_dshx/app/motion.js"'))
  assert.ok(html.includes('href="/_dshx/app/icons.svg#lucide-settings"'))
  assert.ok(html.includes("const x = '/_dshx/app/icons.svg#lucide-check'"))
  assert.ok(html.includes('src="/_dshx/app/logo.png"'))
  assert.ok(html.includes('data-src="/keep.png"'), '不改写 data-src 自定义属性')
  assert.ok(html.includes('href="//cdn.example/a.js"'), '不改写协议相对外链')
  assert.ok(html.includes('href="/_dshx/m/"'), '不重复改写已带 /_dshx/ 前缀的路径')

  const htmlUnpaired = rewriteDesktopAppHtml('<head></head>', { unpaired: true })
  assert.ok(htmlUnpaired.includes('window.__DSHX_REMOTE_UNPAIRED__=true'))
  assert.equal(htmlUnpaired.includes('window.__DSHX_REMOTE_ADD_HOST__=true'), false)

  const htmlUnpairedAdd = rewriteDesktopAppHtml('<head></head>', { unpaired: true, addHost: true })
  assert.ok(htmlUnpairedAdd.includes('window.__DSHX_REMOTE_UNPAIRED__=true'))
  assert.ok(htmlUnpairedAdd.includes('window.__DSHX_REMOTE_ADD_HOST__=true'))

  const htmlPairedAdd = rewriteDesktopAppHtml('<head></head>', { addHost: true })
  assert.equal(htmlPairedAdd.includes('window.__DSHX_REMOTE_UNPAIRED__=true'), false)
  assert.ok(htmlPairedAdd.includes('window.__DSHX_REMOTE_ADD_HOST__=true'))

  const css = rewriteDesktopAppCss(
    '.bg{background:url("/background-character.webp")} .b{background:url(\'/a.png\')} .c{background:url(data:image/png;base64,AA)} .d{background:url("/_dshx/m/icon.png")}',
  )
  assert.ok(css.includes('url("/_dshx/app/background-character.webp")'))
  assert.ok(css.includes("url('/_dshx/app/a.png')"))
  assert.ok(css.includes('url(data:image/png;base64,AA)'))
  assert.ok(css.includes('url("/_dshx/m/icon.png")'))

  const js = rewriteDesktopAppJs(
    'el.innerHTML = `<use href="/icons.svg#lucide-plus"/>`; icon.setAttribute("href", \'/icons.svg#lucide-server\')',
  )
  assert.ok(js.includes('href="/_dshx/app/icons.svg#lucide-plus"'))
  assert.ok(js.includes("'/_dshx/app/icons.svg#lucide-server'"))
})

test('实况胶囊通知（Live Updates）：/_dshx/api/notices 实时同步 idle → running → approval → done 状态', async () => {
  const appDir = mkdtempSync(join(SUITE_ROOT, 'live-activity-'))
  let settingsState = {
    remoteAccess: safeRemoteAccess({ enabled: true, gatewayPort: 0, bindLan: false }),
  }
  let instancesState = []
  const ctrl = createRemoteAccessController({
    appDir,
    publicDir: PUBLIC_DIR,
    getSettings: () => settingsState,
    updateSettings: async (next) => { settingsState = { ...settingsState, remoteAccess: next } },
    getHostInfo: () => ({ hostName: 'Island-Box', version: '0.2.1-rc.9' }),
    getInstances: () => instancesState,
    getLaunches: () => [],
    startLaunch: async () => ({ started: false }),
    stopInstance: async () => {},
    getLogs: () => [],
    pickLanAddressFn: () => '',
  })
  try {
    const started = await ctrl.start()
    const gwPort = started.gateway.port
    const pair = ctrl.createPairing()
    const claim = await rawHttpRequest(gwPort, {
      method: 'POST',
      path: '/_dshx/api/pair/complete',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: pair.code, deviceName: 'Pixel-16' }),
    })
    assert.equal(claim.status, 200)
    const token = JSON.parse(claim.body).token
    const authHeaders = { Authorization: `Bearer ${token}` }

    // 1. 初始无运行实例且无通知：live.status === 'idle'
    const initRes = await rawHttpRequest(gwPort, { path: '/_dshx/api/notices?init=1', headers: authHeaders })
    assert.equal(initRes.status, 200)
    const initJson = JSON.parse(initRes.body)
    assert.equal(initJson.live.status, 'idle')

    // 2. 启动运行中实例：live 自动切为 running 并携带短文案与实例键
    instancesState = [{ key: 'inst-1', name: 'DSH Web', status: 'running', port: 4123, startedAt: Date.now() - 5000 }]
    const runningRes = await rawHttpRequest(gwPort, { path: `/_dshx/api/notices?boot=${initJson.boot}&since=${initJson.seq}`, headers: authHeaders })
    const runningJson = JSON.parse(runningRes.body)
    assert.equal(runningJson.live.status, 'running')
    assert.equal(runningJson.live.shortText, '运行中')
    assert.equal(runningJson.live.instanceKey, 'inst-1')
    assert.equal(runningJson.live.runningCount, 1)

    // 3. 推送工具审批通知：live 提升为高优 approval（「待确认」）
    ctrl.pushNotice({ title: '等你确认', body: 'run_command 需要确认', instanceKey: 'inst-1', instanceName: 'DSH Web' })
    const approvalRes = await rawHttpRequest(gwPort, { path: `/_dshx/api/notices?boot=${initJson.boot}&since=${runningJson.seq}`, headers: authHeaders })
    const approvalJson = JSON.parse(approvalRes.body)
    assert.equal(approvalJson.live.status, 'approval')
    assert.equal(approvalJson.live.shortText, '待确认')
    assert.equal(approvalJson.live.progress, 85)

    // 4. 调用测试通知接口：返回 done 状态实况载荷
    const testRes = await rawHttpRequest(gwPort, { method: 'POST', path: '/_dshx/api/notices/test', headers: authHeaders })
    assert.equal(testRes.status, 200)
    const testJson = JSON.parse(testRes.body)
    assert.equal(testJson.live.status, 'done')
    assert.equal(testJson.live.shortText, '已完成')
    assert.equal(testJson.live.progress, 100)
  } finally {
    await ctrl.stop()
    rmSync(appDir, { recursive: true, force: true })
  }
})

test('同主机跨链路切换一次性会话交接：签发、CSRF 防护、免重配种新 Cookie、防重放与吊销联动', async () => {
  const appDir = mkdtempSync(join(SUITE_ROOT, 'handoff-'))
  let settingsState = {
    remoteAccess: safeRemoteAccess({ enabled: true, gatewayPort: 0, bindLan: false }),
  }

  const ctrl = createRemoteAccessController({
    appDir,
    publicDir: PUBLIC_DIR,
    getSettings: () => settingsState,
    updateSettings: async (next) => { settingsState = { ...settingsState, remoteAccess: next } },
    getHostInfo: () => ({ hostName: 'Handoff-Box', version: '0.2.1-rc.8' }),
    getInstances: () => [],
    getLaunches: () => [],
    startLaunch: async () => ({ started: false }),
    stopInstance: async () => {},
    getLogs: () => [],
    pickLanAddressFn: () => '',
  })

  try {
    await ctrl.start()
    const status = ctrl.getStatus()
    const gwOrigin = status.gateway.localUrl
    assert.ok(gwOrigin, '网关应正常监听')

    // 1. 未鉴权请求签发票据返回 401
    const unauthHandoff = await fetch(`${gwOrigin}/_dshx/api/session/handoff`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    assert.equal(unauthHandoff.status, 401)

    // 2. 先配对一台设备拿到 Cookie
    const pairing = ctrl.createPairing()
    const pairRes = await fetch(`${gwOrigin}/_dshx/api/pair/complete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: pairing.code, deviceName: 'Edge Laptop', platform: 'web' }),
    })
    assert.equal(pairRes.status, 200)
    const pairBody = await pairRes.json()
    const setCookie = String(pairRes.headers.get('set-cookie') || '')
    const cookiePair = setCookie.split(';')[0]
    assert.match(cookiePair, /^dsh-x-device=tok_/)

    // 3. 跨站伪造 Origin 用 Cookie 请求签发必须被 CSRF 拦截（403）
    const csrfBlocked = await fetch(`${gwOrigin}/_dshx/api/session/handoff`, {
      method: 'POST',
      headers: {
        cookie: cookiePair,
        origin: 'https://evil.example',
        'content-type': 'application/json',
      },
      body: JSON.stringify({}),
    })
    assert.equal(csrfBlocked.status, 403)

    // 4. 同源有效 Cookie 请求签发一次性交接票据
    const issueRes = await fetch(`${gwOrigin}/_dshx/api/session/handoff`, {
      method: 'POST',
      headers: {
        cookie: cookiePair,
        origin: gwOrigin,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ targetOrigin: 'https://demo.trycloudflare.com' }),
    })
    assert.equal(issueRes.status, 200)
    const issued = await issueRes.json()
    assert.equal(issued.ok, true)
    assert.match(String(issued.ticket), /^[0-9a-f]{64}$/)

    // 5. 模拟切到公网隧道新 Origin（请求不带旧 Cookie），使用 ticket 静默兑换新 Origin 的 Cookie
    const redeemRes = await fetch(`${gwOrigin}/_dshx/api/session/handoff/redeem`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ticket: issued.ticket }),
    })
    assert.equal(redeemRes.status, 200)
    const redeemed = await redeemRes.json()
    assert.equal(redeemed.ok, true)
    assert.equal(redeemed.device.deviceId, pairBody.device.deviceId, '应复用同一台已配对设备，不创建重复记录')
    assert.equal(ctrl.listDevices().length, 1, '切换链路后设备数保持为 1')
    const newCookiePair = String(redeemRes.headers.get('set-cookie') || '').split(';')[0]
    assert.equal(newCookiePair, cookiePair)

    // 6. 使用兑换出的 Cookie 访问 /_dshx/api/me 直接鉴权成功
    const meRes = await fetch(`${gwOrigin}/_dshx/api/me`, {
      headers: { cookie: newCookiePair },
    })
    assert.equal(meRes.status, 200)
    assert.equal((await meRes.json()).device.deviceId, pairBody.device.deviceId)

    // 7. 同一票据严禁二次重放（401）
    const replayRes = await fetch(`${gwOrigin}/_dshx/api/session/handoff/redeem`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ticket: issued.ticket }),
    })
    assert.equal(replayRes.status, 401)

    // 8. 签发新票据后若设备被吊销，尚未消费的票据必须立刻作废（401）
    const issue2Res = await fetch(`${gwOrigin}/_dshx/api/session/handoff`, {
      method: 'POST',
      headers: {
        cookie: cookiePair,
        origin: gwOrigin,
        'content-type': 'application/json',
      },
      body: JSON.stringify({}),
    })
    assert.equal(issue2Res.status, 200)
    const { ticket: ticket2 } = await issue2Res.json()
    assert.equal(ctrl.revokeDevice(pairBody.device.deviceId).ok, true)

    const revokedRedeem = await fetch(`${gwOrigin}/_dshx/api/session/handoff/redeem`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ticket: ticket2 }),
    })
    assert.equal(revokedRedeem.status, 401)
  } finally {
    await ctrl.stop()
    rmSync(appDir, { recursive: true, force: true })
  }
})
