import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import {
  buildTunnelArgs,
  chooseEdgeIPVersion,
  cloudflaredAssetForPlatform,
  CloudflareTunnelManager,
  ensureCloudflaredBinary,
  findCloudflaredBinary,
  getStableMachineId,
  isBenignCloudflareLog,
  isCloudflareEdgeIP,
  isIpv6TlsEofLine,
  isProxyFakeIP,
  isTransientProxyAbortLog,
  parseFailedEdgeIP,
  parseOriginPortMismatch,
  parseQuickTunnelUrl,
  parseRegisteredLine,
  probeCloudflareEdge,
  registerOrFetchWorkerTunnel,
  supportsCustomDnsResolvers,
} from '../src/tunnel-cloudflare.js'
import workerHandler from '../docs/cloudflare-worker/worker.js'

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dshx-tunnel-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** 构造可控的假子进程，用于完全离线验证状态机、日志解析、IPv6 回落与优雅停机。 */
function createFakeChild({ pid = 4242, ignoreSigterm = false } = {}) {
  const child = new EventEmitter()
  child.pid = pid
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.exitCode = null
  child.signalCode = null
  child.killed = false
  child.killSignals = []
  child.kill = (signal = 'SIGTERM') => {
    child.killSignals.push(signal)
    child.killed = true
    if (ignoreSigterm && signal !== 'SIGKILL') return true
    queueMicrotask(() => {
      if (child.exitCode !== null || child.signalCode !== null) return
      child.signalCode = signal || 'SIGTERM'
      child.emit('exit', null, child.signalCode)
      child.emit('close', null, child.signalCode)
    })
    return true
  }
  child.crash = (code = 1) => {
    child.exitCode = code
    child.emit('exit', code, null)
    child.emit('close', code, null)
  }
  return child
}

/** 等待某个条件在合理时间内成立，避免测试写死脆弱的 sleep。 */
async function waitFor(predicate, timeoutMs = 2000, intervalMs = 10) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((r) => setTimeout(r, intervalMs))
  }
  throw new Error('waitFor timeout')
}

/* ---------------------------------------------------------- IP 分类与选路 */

test('isCloudflareEdgeIP: 准确匹配 IPv4/IPv6 官方段与 IPv4-mapped IPv6', () => {
  // IPv4 198.41.128.0/17 与 162.159.0.0/16
  assert.equal(isCloudflareEdgeIP('198.41.128.0'), true)
  assert.equal(isCloudflareEdgeIP('198.41.192.7'), true)
  assert.equal(isCloudflareEdgeIP('198.41.255.255'), true)
  assert.equal(isCloudflareEdgeIP('162.159.0.1'), true)
  assert.equal(isCloudflareEdgeIP('162.159.255.254'), true)
  assert.equal(isCloudflareEdgeIP('::ffff:198.41.192.7'), true)

  // 边界外与非 Cloudflare 地址
  assert.equal(isCloudflareEdgeIP('198.41.127.255'), false)
  assert.equal(isCloudflareEdgeIP('162.158.255.255'), false)
  assert.equal(isCloudflareEdgeIP('162.160.0.1'), false)
  assert.equal(isCloudflareEdgeIP('1.1.1.1'), false)
  assert.equal(isCloudflareEdgeIP('31.13.66.1'), false)

  // IPv6 2606:4700::/32 与 2803:f800::/32
  assert.equal(isCloudflareEdgeIP('2606:4700::1'), true)
  assert.equal(isCloudflareEdgeIP('2606:4700:ffff:1234::5'), true)
  assert.equal(isCloudflareEdgeIP('[2803:f800::42]'), true)
  assert.equal(isCloudflareEdgeIP('2606:4701::1'), false)
  assert.equal(isCloudflareEdgeIP('2001:4860:4860::8888'), false)
  assert.equal(isCloudflareEdgeIP('not-an-ip'), false)
  assert.equal(isCloudflareEdgeIP(''), false)
})

test('isProxyFakeIP: 豁免 Clash/Mihomo/Sing-box TUN Fake-IP 网段', () => {
  // IPv4 198.18.0.0/15
  assert.equal(isProxyFakeIP('198.18.0.1'), true)
  assert.equal(isProxyFakeIP('198.19.255.254'), true)
  assert.equal(isProxyFakeIP('::ffff:198.18.12.34'), true)
  assert.equal(isProxyFakeIP('198.17.255.255'), false)
  assert.equal(isProxyFakeIP('198.20.0.0'), false)

  // IPv6 fc00::/7 (fc00:: ~ fdff::)
  assert.equal(isProxyFakeIP('fc00::1'), true)
  assert.equal(isProxyFakeIP('fd12:3456:789a::1'), true)
  assert.equal(isProxyFakeIP('fbff:ffff::1'), false)
  assert.equal(isProxyFakeIP('fe00::1'), false)
  assert.equal(isProxyFakeIP('fe80::1%eth0'), false)
})

test('chooseEdgeIPVersion: 15% 阈值与单栈/不可达兜底', () => {
  assert.equal(chooseEdgeIPVersion(null, null), 'auto')
  assert.equal(chooseEdgeIPVersion(0, 0), 'auto')
  assert.equal(chooseEdgeIPVersion(NaN, Infinity), 'auto')
  assert.equal(chooseEdgeIPVersion(45, null), '4')
  assert.equal(chooseEdgeIPVersion(null, 38), '6')

  // 差距 >= 15% 时锁定更快一侧
  assert.equal(chooseEdgeIPVersion(80, 100), '4')
  assert.equal(chooseEdgeIPVersion(85, 100), '4')
  assert.equal(chooseEdgeIPVersion(100, 80), '6')
  assert.equal(chooseEdgeIPVersion(100, 85), '6')

  // 差距 < 15% 时保留双栈 auto
  assert.equal(chooseEdgeIPVersion(90, 100), 'auto')
  assert.equal(chooseEdgeIPVersion(100, 92), 'auto')
  assert.equal(chooseEdgeIPVersion(50, 50), 'auto')
})

test('probeCloudflareEdge: 过滤污染 IP、豁免 TUN Fake-IP 并择优选栈', async () => {
  const dialedIps = []
  const resolvedHosts = []

  const result = await probeCloudflareEdge({
    resolve: async (host) => {
      resolvedHosts.push(host)
      if (host === 'region1.v2.argotunnel.com') {
        return ['31.13.66.1', '198.41.192.7', '2606:4700::1']
      }
      return ['2001:db8::99', '162.159.192.1', '2803:f800::1']
    },
    dial: async ({ ip }) => {
      dialedIps.push(ip)
      if (ip === '198.41.192.7') return 42
      if (ip === '162.159.192.1') return 60
      if (ip === '2606:4700::1') return 120
      throw new Error('connect failed')
    },
    timeoutMs: 1000,
  })

  assert.deepEqual(resolvedHosts.sort(), ['region1.v2.argotunnel.com', 'region2.v2.argotunnel.com'])
  assert.deepEqual(result.polluted.sort(), ['2001:db8::99', '31.13.66.1'])
  assert.equal(dialedIps.includes('31.13.66.1'), false)
  assert.equal(dialedIps.includes('2001:db8::99'), false)
  assert.equal(result.v4RttMs, 42)
  assert.equal(result.v6RttMs, 120)
  assert.equal(result.chosen, '4')
  assert.equal(result.fakeIPDetected, false)

  // TUN Fake-IP 场景：198.18.x.x / fd00:: 不应被判成污染，且可正常探测
  const fakeDialed = []
  const fakeResult = await probeCloudflareEdge({
    resolve: async () => ['198.18.0.10', 'fd00::10'],
    dial: async ({ ip }) => {
      fakeDialed.push(ip)
      if (ip === '198.18.0.10') return 25
      throw new Error('v6 blocked')
    },
    timeoutMs: 1000,
  })
  assert.deepEqual(fakeResult.polluted, [])
  assert.equal(fakeResult.fakeIPDetected, true)
  assert.deepEqual(fakeDialed.sort(), ['198.18.0.10', 'fd00::10'])
  assert.equal(fakeResult.v4RttMs, 25)
  assert.equal(fakeResult.v6RttMs, null)
  assert.equal(fakeResult.chosen, '4')
})

/* ---------------------------------------------------------- 日志解析器 */

test('日志解析器：注册成功、失败边缘 IP、Quick Tunnel URL 与无害日志判定', () => {
  assert.deepEqual(
    parseRegisteredLine('2026-01-01T00:00:00Z INF Registered tunnel connection connIndex=2 connection=abc event=0 ip=198.41.192.7 location=hkg05 protocol=http2'),
    { connIndex: 2, location: 'hkg05' },
  )
  assert.equal(parseRegisteredLine('2026-01-01T00:00:00Z INF Starting tunnel'), null)

  assert.equal(
    parseFailedEdgeIP('2026-01-01T00:00:00Z ERR Failed to dial a quic connection ip=198.41.192.7 error="timeout"'),
    '198.41.192.7',
  )
  assert.equal(
    parseFailedEdgeIP('2026-01-01T00:00:00Z ERR dial tcp [2606:4700::1]:7844: unexpected EOF'),
    '2606:4700::1',
  )
  assert.equal(
    parseFailedEdgeIP('2026-01-01T00:00:00Z ERR Unable to establish connection to 31.13.66.1:7844'),
    '31.13.66.1',
  )
  assert.equal(
    parseFailedEdgeIP('2026-01-01T00:00:00Z INF Registered tunnel connection ip=198.41.192.7 location=hkg05'),
    null,
  )

  assert.equal(
    parseQuickTunnelUrl('2026-01-01T00:00:00Z INF |  https://cool-blue-fox-42.trycloudflare.com  |'),
    'https://cool-blue-fox-42.trycloudflare.com',
  )
  assert.equal(parseQuickTunnelUrl('https://example.com'), null)

  assert.equal(isBenignCloudflareLog('Cannot determine default origin certificate path. No file cert.pem in [~/.cloudflared]'), true)
  assert.equal(isBenignCloudflareLog('WRN failed to sufficiently increase receive buffer size'), true)
  assert.equal(isBenignCloudflareLog('ERR Failed to dial edge: unauthorized invalid tunnel token'), false)
  assert.equal(isIpv6TlsEofLine('ERR dial tcp [2606:4700::1]:7844: unexpected EOF'), true)
  assert.equal(isIpv6TlsEofLine('ERR dial tcp 198.41.192.7:7844: unexpected EOF'), false)
})

test('parseFailedEdgeIP & parseOriginPortMismatch: 忽略回源代理与本地回环，精准识别回源端口不一致', () => {
  const originServiceErrLine = '2026-12-07T13:59:31Z ERR  error="Unable to reach the origin service. The service may be down or it may not be responding to traffic from cloudflared: dial tcp 127.0.0.1:3334: connectex: No connection could be made because the target machine actively refused it." connIndex=2 event=1 ingressRule=0 originService=http://127.0.0.1:3334'
  const proxyHttpErrLine = '2026-12-07T13:59:31Z ERR failed to serve incoming request error="failed to proxy HTTP: Unable to reach the origin service. The service may be down or it may not be responding to traffic from cloudflared: dial tcp 127.0.0.1:3334: connectex: No connection could be made because the target machine actively refused it."'

  // a) 回源不可达日志与本地回环 IP 绝不能误判为失败边缘 IP
  assert.equal(parseFailedEdgeIP(originServiceErrLine), null)
  assert.equal(parseFailedEdgeIP(proxyHttpErrLine), null)
  assert.equal(parseFailedEdgeIP('2026-12-07T13:59:31Z ERR failed to proxy HTTP: dial tcp 192.168.1.20:3334: connect: connection refused'), null)
  assert.equal(parseFailedEdgeIP('2026-12-07T13:59:31Z ERR dial tcp 127.0.0.1:3334: connectex: connection refused'), null)
  assert.equal(parseFailedEdgeIP('2026-12-07T13:59:31Z ERR dial tcp 127.0.1.1:8080: connection refused'), null)
  assert.equal(parseFailedEdgeIP('2026-12-07T13:59:31Z ERR dial tcp [::1]:3334: unexpected EOF'), null)
  assert.equal(parseFailedEdgeIP('2026-12-07T13:59:31Z ERR Failed to dial edge ip=127.0.0.1 error="refused"'), null)
  assert.equal(parseFailedEdgeIP('2026-12-07T13:59:31Z ERR Failed to dial edge ip=::1 error="eof"'), null)
  assert.equal(isIpv6TlsEofLine('2026-12-07T13:59:31Z ERR dial tcp [::1]:3334: unexpected EOF'), false)

  // 真实非 Cloudflare 边缘 IP（DNS 污染场景）仍能正常捕获
  assert.equal(
    parseFailedEdgeIP('2026-12-07T13:59:31Z ERR Unable to establish connection to 31.13.66.1:7844 timeout'),
    '31.13.66.1',
  )
  assert.equal(
    parseFailedEdgeIP('2026-12-07T13:59:31Z ERR Failed to dial edge ip=203.0.113.5 error="timeout"'),
    '203.0.113.5',
  )

  // b) 回源端口不一致提取：支持 127.0.0.1 / localhost / [::1] 与两种真实日志格式
  assert.equal(parseOriginPortMismatch(originServiceErrLine, 3335), 3334)
  assert.equal(parseOriginPortMismatch(proxyHttpErrLine, 3335), 3334)
  assert.equal(parseOriginPortMismatch('ERR error="Unable to reach the origin service" originService=https://localhost:3334', 3335), 3334)
  assert.equal(parseOriginPortMismatch('ERR error="Unable to reach the origin service: dial tcp6 [::1]:3334: connect: connection refused"', 3335), 3334)

  // 端口一致、目标端口无效或无关日志均返回 null
  assert.equal(parseOriginPortMismatch(originServiceErrLine, 3334), null)
  assert.equal(parseOriginPortMismatch(proxyHttpErrLine, 3334), null)
  assert.equal(parseOriginPortMismatch(originServiceErrLine, 0), null)
  assert.equal(parseOriginPortMismatch(originServiceErrLine, undefined), null)
  assert.equal(parseOriginPortMismatch('2026-01-01T00:00:00Z ERR Failed to dial a quic connection ip=198.41.192.7 error="timeout"', 3335), null)
})

/* ---------------------------------------------------------- Machine ID & Worker */

test('getStableMachineId: 持久化 64 位 SHA-256 hex，后续读取不因网卡变动漂移', (t) => {
  const dir = makeTempDir(t)
  const id1 = getStableMachineId(dir, {
    hostname: 'workstation-1',
    interfaces: {
      eth0: [{ internal: false, mac: 'aa:bb:cc:dd:ee:ff' }],
      lo: [{ internal: true, mac: '00:00:00:00:00:00' }],
    },
    platform: 'win32',
    arch: 'x64',
  })
  assert.match(id1, /^[0-9a-f]{64}$/)

  const persisted = readFileSync(join(dir, 'machine-id'), 'utf8').trim()
  assert.equal(persisted, id1)
  if (process.platform !== 'win32') {
    assert.equal(statSync(join(dir, 'machine-id')).mode & 0o777, 0o600)
  }

  // 即使后续网卡/主机名改变，仍读回持久化 ID
  const id2 = getStableMachineId(dir, {
    hostname: 'different-host',
    interfaces: { eth1: [{ internal: false, mac: '11:22:33:44:55:66' }] },
  })
  assert.equal(id2, id1)
})

test('registerOrFetchWorkerTunnel: POST 注册、缓存复用、端口变更与强制刷新', async (t) => {
  const dir = makeTempDir(t)
  const calls = []
  const mockFetch = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) })
    return new Response(JSON.stringify({
      tunnel_id: 'tun-001',
      token: 'secret-token-from-worker',
      subdomain: 'dshx-1234567890',
      hostname: 'dshx-1234567890.tunnel.example.com',
      public_url: 'https://dshx-1234567890.tunnel.example.com',
      target_port: JSON.parse(init.body).target_port,
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }

  const first = await registerOrFetchWorkerTunnel({
    appDir: dir,
    workerUrl: 'https://dispatch.example.com/',
    inviteCode: 'my-invite',
    targetPort: 3781,
    fetchFn: mockFetch,
  })
  assert.equal(first.cached, false)
  assert.equal(first.token, 'secret-token-from-worker')
  assert.equal(first.publicUrl, 'https://dshx-1234567890.tunnel.example.com')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://dispatch.example.com/api/tunnel/register')
  assert.equal(calls[0].init.headers['x-invite-code'], 'my-invite')
  assert.equal(calls[0].body.invite_code, 'my-invite')
  assert.equal(calls[0].body.target_port, 3781)
  assert.match(calls[0].body.machine_id, /^[0-9a-f]{64}$/)

  // 第二次同参数命中缓存，不发网络请求
  const second = await registerOrFetchWorkerTunnel({
    appDir: dir,
    workerUrl: 'https://dispatch.example.com',
    inviteCode: 'my-invite',
    targetPort: 3781,
    fetchFn: mockFetch,
  })
  assert.equal(second.cached, true)
  assert.equal(second.token, 'secret-token-from-worker')
  assert.equal(calls.length, 1)

  // 本地网关端口变更时触发重新注册以同步 Ingress
  const portChanged = await registerOrFetchWorkerTunnel({
    appDir: dir,
    workerUrl: 'https://dispatch.example.com',
    inviteCode: 'my-invite',
    targetPort: 3799,
    fetchFn: mockFetch,
  })
  assert.equal(portChanged.cached, false)
  assert.equal(calls.length, 2)
  assert.equal(calls[1].body.target_port, 3799)

  // forceRefresh 强制刷新
  await registerOrFetchWorkerTunnel({
    appDir: dir,
    workerUrl: 'https://dispatch.example.com',
    inviteCode: 'my-invite',
    targetPort: 3799,
    forceRefresh: true,
    fetchFn: mockFetch,
  })
  assert.equal(calls.length, 3)

  // 邀请码错误返回明确中文提示
  await assert.rejects(
    registerOrFetchWorkerTunnel({
      appDir: dir,
      workerUrl: 'https://dispatch.example.com',
      inviteCode: 'wrong',
      targetPort: 3799,
      forceRefresh: true,
      fetchFn: async () => new Response(JSON.stringify({ error: '邀请码无效' }), { status: 401 }),
    }),
    /鉴权失败.*邀请码无效/,
  )
})

/* ---------------------------------------------------------- 二进制发现与按需下载 */

test('cloudflaredAssetForPlatform & findCloudflaredBinary: 多平台映射与查找优先级', () => {
  assert.equal(cloudflaredAssetForPlatform('win32', 'x64').asset, 'cloudflared-windows-amd64.exe')
  assert.equal(cloudflaredAssetForPlatform('win32', 'arm64').asset, 'cloudflared-windows-amd64.exe')
  assert.equal(cloudflaredAssetForPlatform('darwin', 'arm64').asset, 'cloudflared-darwin-arm64.tgz')
  assert.equal(cloudflaredAssetForPlatform('darwin', 'x64').asset, 'cloudflared-darwin-amd64.tgz')
  assert.equal(cloudflaredAssetForPlatform('linux', 'x64').asset, 'cloudflared-linux-amd64')
  assert.equal(cloudflaredAssetForPlatform('linux', 'arm64').asset, 'cloudflared-linux-arm64')
  assert.throws(() => cloudflaredAssetForPlatform('freebsd', 'x64'), /暂不支持/)

  const managedWin = join('/app', 'bin', 'cloudflared.exe')
  const pathWin = join('/usr/local/bin', 'cloudflared.exe')
  assert.equal(
    findCloudflaredBinary('/app', {
      platform: 'win32',
      envPath: '/usr/local/bin;/other',
      existsSync: (p) => p === managedWin || p === pathWin,
    }),
    managedWin,
  )
  assert.equal(
    findCloudflaredBinary('/app', {
      platform: 'win32',
      envPath: '/usr/local/bin;/other',
      existsSync: (p) => p === pathWin,
    }),
    pathWin,
  )
  assert.equal(
    findCloudflaredBinary('/app', {
      platform: 'linux',
      envPath: '/usr/bin:/usr/local/bin',
      existsSync: () => false,
    }),
    null,
  )
})

test('ensureCloudflaredBinary: 镜像回退直连、进度回调、原子落盘、macOS tgz 与 --version 校验', async (t) => {
  const dir = makeTempDir(t)
  const requestedUrls = []
  const progressEvents = []
  const verifiedCalls = []

  // Linux 原始二进制 + 镜像失败后回退直连
  const linuxBin = await ensureCloudflaredBinary(dir, {
    platform: 'linux',
    arch: 'x64',
    envPath: '',
    mirrorPrefix: 'https://gh-proxy.com/',
    fetchFn: async (url) => {
      requestedUrls.push(url)
      if (url.startsWith('https://gh-proxy.com/')) {
        return new Response('mirror down', { status: 502 })
      }
      const bytes = Buffer.from('#!/bin/sh\necho cloudflared 2026.1.0\n')
      return new Response(bytes, {
        status: 200,
        headers: { 'content-length': String(bytes.byteLength) },
      })
    },
    onProgress: (p) => progressEvents.push(p),
    execFileFn: async (bin, args) => {
      verifiedCalls.push({ bin, args })
      return { stdout: 'cloudflared version 2026.1.0', stderr: '' }
    },
  })

  assert.equal(linuxBin, join(dir, 'bin', 'cloudflared'))
  assert.equal(existsSync(linuxBin), true)
  assert.equal(requestedUrls.length, 2)
  assert.equal(requestedUrls[0].startsWith('https://gh-proxy.com/https://github.com/cloudflare/cloudflared/'), true)
  assert.equal(requestedUrls[1].startsWith('https://github.com/cloudflare/cloudflared/'), true)
  assert.ok(progressEvents.length >= 1)
  assert.deepEqual(verifiedCalls[0], { bin: linuxBin, args: ['--version'] })

  // macOS .tgz 解压路径验证
  const macDir = makeTempDir(t)
  let extractedArchive = false
  const macBin = await ensureCloudflaredBinary(macDir, {
    platform: 'darwin',
    arch: 'arm64',
    envPath: '',
    fetchFn: async () => new Response(Buffer.from('fake-tgz-bytes'), { status: 200 }),
    extractTgzFn: async (_archivePath, destDir) => {
      extractedArchive = true
      writeFileSync(join(destDir, 'cloudflared'), 'fake-mach-o')
    },
    execFileFn: async () => ({ stdout: 'cloudflared version 2026.1.0', stderr: '' }),
  })
  assert.equal(extractedArchive, true)
  assert.equal(macBin, join(macDir, 'bin', 'cloudflared'))
  assert.equal(existsSync(macBin), true)

  // --version 校验失败时必须清理已落盘的坏文件
  const badDir = makeTempDir(t)
  await assert.rejects(
    ensureCloudflaredBinary(badDir, {
      platform: 'win32',
      arch: 'x64',
      envPath: '',
      fetchFn: async () => new Response(Buffer.from('<html>502</html>'), { status: 200 }),
      execFileFn: async () => { throw new Error('not a valid executable') },
    }),
    /校验失败/,
  )
  assert.equal(existsSync(join(badDir, 'bin', 'cloudflared.exe')), false)
})

/* ---------------------------------------------------------- buildTunnelArgs */

test('buildTunnelArgs: 正确放置前置/后置参数且绝不将 token 放入 argv', () => {
  const secretToken = 'eyJhIjoiMTIzNDU2Nzg5MCIsInQiOiJ0b2tlbi1zZWNyZXQiLCJzIjoiYWJjIn0='
  const tokenArgs = buildTunnelArgs({
    mode: 'token',
    token: secretToken,
    edgeIPVersion: '4',
    region: 'us',
    protocol: 'http2',
    dnsResolverAddrs: ['1.1.1.1:53', '8.8.8.8:53'],
  })
  assert.deepEqual(tokenArgs, [
    'tunnel',
    '--edge-ip-version', '4',
    '--region', 'us',
    'run',
    '--protocol', 'http2',
    '--dns-resolver-addrs', '1.1.1.1:53,8.8.8.8:53',
  ])
  assert.equal(tokenArgs.includes('--token'), false)
  assert.equal(tokenArgs.some((arg) => arg.includes(secretToken)), false)

  const workerArgs = buildTunnelArgs({
    mode: 'worker',
    token: secretToken,
    edgeIPVersion: 'auto',
    protocol: 'http2',
  })
  assert.deepEqual(workerArgs, ['tunnel', '--edge-ip-version', 'auto', 'run', '--protocol', 'http2'])
  assert.equal(workerArgs.includes('--token'), false)

  const quickArgs = buildTunnelArgs({
    mode: 'quick',
    targetPort: 3781,
    edgeIPVersion: '6',
    protocol: 'http2',
  })
  assert.deepEqual(quickArgs, [
    'tunnel',
    '--edge-ip-version', '6',
    '--url', 'http://127.0.0.1:3781',
    '--protocol', 'http2',
  ])

  // Issue #173：quick 模式走顶层 `tunnel --url`，cloudflared 只在 `tunnel run` 上定义了
  // --dns-resolver-addrs，拼进去会直接 Incorrect Usage 退出，所以必须忽略该配置。
  assert.equal(supportsCustomDnsResolvers('quick'), false)
  assert.equal(supportsCustomDnsResolvers('token'), true)
  assert.equal(supportsCustomDnsResolvers('worker'), true)
  const quickWithDns = buildTunnelArgs({
    mode: 'quick',
    targetPort: 3781,
    edgeIPVersion: 'auto',
    protocol: 'http2',
    dnsResolverAddrs: '223.5.5.5:53,119.29.29.29:53',
  })
  assert.deepEqual(quickWithDns, [
    'tunnel',
    '--edge-ip-version', 'auto',
    '--url', 'http://127.0.0.1:3781',
    '--protocol', 'http2',
  ])
  assert.equal(quickWithDns.includes('--dns-resolver-addrs'), false)

  assert.throws(() => buildTunnelArgs({ mode: 'quick', targetPort: 0 }), /targetPort/)
  assert.throws(() => buildTunnelArgs({ mode: 'unknown' }), /不支持/)
})

/* ------------------------------------------------ CloudflareTunnelManager */

test('CloudflareTunnelManager: worker 模式完整启动、凭据仅在 env、就绪与干净停机', async (t) => {
  const dir = makeTempDir(t)
  const spawns = []
  const statuses = []
  const secretToken = 'worker-secret-token-xyz'

  const manager = new CloudflareTunnelManager({
    appDir: dir,
    onStatus: (s) => statuses.push(s),
    ensureBinaryFn: async () => '/fake/bin/cloudflared',
    registerWorkerFn: async () => ({
      tunnelId: 'tun-1',
      token: secretToken,
      subdomain: 'dshx-abc123',
      hostname: 'dshx-abc123.example.com',
      publicUrl: 'https://dshx-abc123.example.com',
      cached: false,
    }),
    probeFn: async () => ({
      v4RttMs: 40,
      v6RttMs: 130,
      polluted: ['31.13.66.1'],
      chosen: '4',
      fakeIPDetected: false,
    }),
    spawnFn: (bin, args, opts) => {
      const child = createFakeChild({ pid: 9001 })
      spawns.push({ bin, args, opts, child })
      return child
    },
  })

  await manager.start({
    mode: 'worker',
    workerUrl: 'https://dispatch.example.com',
    inviteCode: 'code-1',
    targetPort: 3781,
  })

  assert.equal(spawns.length, 1)
  assert.equal(spawns[0].bin, '/fake/bin/cloudflared')
  assert.equal(spawns[0].opts.windowsHide, true)
  assert.equal(spawns[0].opts.env.TUNNEL_TOKEN, secretToken)
  assert.equal(spawns[0].args.includes(secretToken), false)
  assert.equal(spawns[0].args.includes('--token'), false)
  assert.deepEqual(spawns[0].args, ['tunnel', '--edge-ip-version', '4', 'run', '--protocol', 'http2'])

  // 模拟 cloudflared 输出注册成功日志
  spawns[0].child.stderr.write('2026-01-01T00:00:00Z INF Registered tunnel connection connIndex=0 location=hkg05\n')
  spawns[0].child.stderr.write('2026-01-01T00:00:01Z INF Registered tunnel connection connIndex=1 location=sin02\n')
  await waitFor(() => manager.getStatus().locations.length === 2)

  const st = manager.getStatus()
  assert.equal(st.state, 'running')
  assert.equal(st.mode, 'worker')
  assert.equal(st.publicUrl, 'https://dshx-abc123.example.com')
  assert.equal(st.subdomain, 'dshx-abc123')
  assert.deepEqual(st.locations, ['hkg05', 'sin02'])
  assert.equal(st.pid, 9001)
  assert.equal(JSON.stringify(st).includes(secretToken), false)
  assert.ok(statuses.some((s) => s.state === 'probing'))
  assert.ok(statuses.some((s) => s.state === 'running'))

  await manager.stop()
  assert.equal(manager.getStatus().state, 'stopped')
  assert.equal(manager.getStatus().pid, null)
  assert.ok(spawns[0].child.killSignals.length >= 1)
})

test('CloudflareTunnelManager: Quick 模式解析临时域名 + IPv6 TLS EOF 自动回落 IPv4', async (t) => {
  const dir = makeTempDir(t)
  const spawns = []

  const manager = new CloudflareTunnelManager({
    appDir: dir,
    ensureBinaryFn: async () => '/fake/bin/cloudflared',
    probeFn: async () => ({
      v4RttMs: 95,
      v6RttMs: 90,
      polluted: [],
      chosen: 'auto',
      fakeIPDetected: false,
    }),
    spawnFn: (bin, args, opts) => {
      const child = createFakeChild({ pid: 7000 + spawns.length })
      spawns.push({ bin, args, opts, child })
      return child
    },
  })

  await manager.start({ mode: 'quick', targetPort: 3781 })
  assert.equal(spawns.length, 1)
  assert.equal(spawns[0].opts.env.TUNNEL_TOKEN, undefined)
  assert.deepEqual(spawns[0].args, ['tunnel', '--edge-ip-version', 'auto', '--url', 'http://127.0.0.1:3781', '--protocol', 'http2'])

  // 触发 IPv6 TLS 握手 EOF -> 自动切 IPv4 重拉
  spawns[0].child.stderr.write('2026-01-01T00:00:00Z ERR dial tcp [2606:4700::1]:7844: unexpected EOF\n')
  await waitFor(() => spawns.length === 2)
  assert.deepEqual(spawns[1].args, ['tunnel', '--edge-ip-version', '4', '--url', 'http://127.0.0.1:3781', '--protocol', 'http2'])

  // 第二次以 IPv4 成功拿到 Quick URL 并注册
  spawns[1].child.stderr.write('INF | https://lucky-pine-tree.trycloudflare.com |\n')
  spawns[1].child.stderr.write('INF Registered tunnel connection connIndex=0 location=nrt01\n')
  await waitFor(() => manager.getStatus().state === 'running')

  const st = manager.getStatus()
  assert.equal(st.publicUrl, 'https://lucky-pine-tree.trycloudflare.com')
  assert.equal(st.subdomain, 'lucky-pine-tree')
  assert.deepEqual(st.locations, ['nrt01'])

  await manager.stop()
})

test('CloudflareTunnelManager: Quick 模式配置 dnsResolvers 时不拼 --dns-resolver-addrs 并给出提示', async (t) => {
  const dir = makeTempDir(t)
  const spawns = []

  const manager = new CloudflareTunnelManager({
    appDir: dir,
    ensureBinaryFn: async () => '/fake/bin/cloudflared',
    probeFn: async () => ({ v4RttMs: 50, v6RttMs: null, polluted: [], chosen: '4', fakeIPDetected: false }),
    spawnFn: (bin, args, opts) => {
      const child = createFakeChild({ pid: 6000 + spawns.length })
      spawns.push({ bin, args, opts, child })
      return child
    },
  })

  await manager.start({
    mode: 'quick',
    targetPort: 3781,
    dnsResolverAddrs: '223.5.5.5:53,119.29.29.29:53',
  })

  assert.equal(spawns.length, 1)
  assert.deepEqual(spawns[0].args, [
    'tunnel',
    '--edge-ip-version', '4',
    '--url', 'http://127.0.0.1:3781',
    '--protocol', 'http2',
  ])
  assert.equal(spawns[0].args.includes('--dns-resolver-addrs'), false)

  const logs = manager.getLogs(50)
  assert.ok(
    logs.some((entry) => entry.level === 'warn' && entry.text.includes('--dns-resolver-addrs')),
    '应当提示自定义 DNS 解析器在 Quick 模式下被忽略',
  )

  await manager.stop()

  // token 模式仍然把该 flag 放在 run 子命令之后（cloudflared 只在 run 上定义它）
  const tokenSpawns = []
  const tokenManager = new CloudflareTunnelManager({
    appDir: makeTempDir(t),
    ensureBinaryFn: async () => '/fake/bin/cloudflared',
    spawnFn: (bin, args, opts) => {
      const child = createFakeChild({ pid: 6100 + tokenSpawns.length })
      tokenSpawns.push({ bin, args, opts, child })
      return child
    },
  })
  await tokenManager.start({
    mode: 'token',
    token: 'tok-abc',
    publicUrl: 'https://my.example.com',
    edgeIPVersion: '4',
    dnsResolverAddrs: '223.5.5.5:53,119.29.29.29:53',
  })
  assert.deepEqual(tokenSpawns[0].args, [
    'tunnel',
    '--edge-ip-version', '4',
    'run',
    '--protocol', 'http2',
    '--dns-resolver-addrs', '223.5.5.5:53,119.29.29.29:53',
  ])
  await tokenManager.stop()
})

test('CloudflareTunnelManager: 意外崩溃指数退避重拉与 stop() 超时强杀不留孤儿', async (t) => {
  const dir = makeTempDir(t)
  const spawns = []

  const manager = new CloudflareTunnelManager({
    appDir: dir,
    baseBackoffMs: 40,
    maxBackoffMs: 120,
    killGraceMs: 40,
    ensureBinaryFn: async () => '/fake/bin/cloudflared',
    spawnFn: (bin, args, opts) => {
      // 最后一个进程故意忽略 SIGTERM，用于验证 stop() 的 SIGKILL 兜底
      const child = createFakeChild({ pid: 8000 + spawns.length, ignoreSigterm: spawns.length === 1 })
      spawns.push({ bin, args, opts, child })
      return child
    },
  })

  await manager.start({
    mode: 'token',
    token: 'tok-abc',
    publicUrl: 'https://my.example.com',
    edgeIPVersion: '4',
  })
  assert.equal(spawns.length, 1)

  // 运行期检测到污染 IP 告警
  spawns[0].child.stderr.write('ERR Unable to connect to 31.13.66.9:7844 timeout\n')
  await waitFor(() => manager.getStatus().edgeProbe?.polluted?.includes('31.13.66.9'))

  // 子进程意外退出 -> 进入 error 并指数退避重拉
  spawns[0].child.crash(1)
  assert.equal(manager.getStatus().state, 'error')
  await waitFor(() => spawns.length === 2, 1000)

  // 第二次拉起后恢复 running
  spawns[1].child.stderr.write('INF Registered tunnel connection connIndex=0 location=lax02\n')
  await waitFor(() => manager.getStatus().state === 'running')

  // stop() 面对忽略 SIGTERM 的子进程必须升级 SIGKILL 并干净结束
  await manager.stop()
  assert.equal(manager.getStatus().state, 'stopped')
  assert.equal(spawns[1].child.killSignals.includes('SIGKILL'), true)

  // 停机后不再触发任何重启
  await new Promise((r) => setTimeout(r, 120))
  assert.equal(spawns.length, 2)
})

test('CloudflareTunnelManager: 回源端口不一致不误报 127.0.0.1 污染并推送去重的中文诊断', async (t) => {
  const dir = makeTempDir(t)
  const spawns = []
  const statuses = []
  const logs = []

  const manager = new CloudflareTunnelManager({
    appDir: dir,
    onStatus: (s) => statuses.push(s),
    onLog: (entry) => logs.push(entry),
    ensureBinaryFn: async () => '/fake/bin/cloudflared',
    spawnFn: (bin, args, opts) => {
      const child = createFakeChild({ pid: 9100 + spawns.length })
      spawns.push({ bin, args, opts, child })
      return child
    },
  })

  await manager.start({
    mode: 'token',
    token: 'tok-origin-mismatch',
    publicUrl: 'https://dsh.example.com',
    targetPort: 3335,
    edgeIPVersion: '4',
  })

  spawns[0].child.stderr.write('2026-12-07T13:59:20Z INF Registered tunnel connection connIndex=0 location=hkg05\n')
  await waitFor(() => manager.getStatus().state === 'running')

  const statusCountBefore = statuses.length
  const originServiceErrLine = '2026-12-07T13:59:31Z ERR  error="Unable to reach the origin service. The service may be down or it may not be responding to traffic from cloudflared: dial tcp 127.0.0.1:3334: connectex: No connection could be made because the target machine actively refused it." connIndex=2 event=1 ingressRule=0 originService=http://127.0.0.1:3334'
  const proxyHttpErrLine = '2026-12-07T13:59:31Z ERR failed to serve incoming request error="failed to proxy HTTP: Unable to reach the origin service. The service may be down or it may not be responding to traffic from cloudflared: dial tcp 127.0.0.1:3334: connectex: No connection could be made because the target machine actively refused it."'

  // 连续写入两次请求对应的四条报错日志，验证状态推送与中文告警均做了去重防刷屏
  spawns[0].child.stderr.write(`${originServiceErrLine}\n`)
  spawns[0].child.stderr.write(`${proxyHttpErrLine}\n`)
  spawns[0].child.stderr.write(`${originServiceErrLine}\n`)
  spawns[0].child.stderr.write(`${proxyHttpErrLine}\n`)

  await waitFor(() => manager.getStatus().lastError.includes('3334') && manager.getStatus().lastError.includes('3335'))

  // 等待流中后续 3 条重复日志也处理完毕
  await new Promise((r) => setTimeout(r, 30))

  const st = manager.getStatus()
  assert.equal(st.state, 'running')
  assert.equal(st.edgeProbe?.polluted?.includes('127.0.0.1') ?? false, false)
  assert.equal(logs.some((entry) => entry.text.includes('疑似被污染的边缘地址')), false)
  assert.match(st.lastError, /回源端口.*3334.*3335/)
  assert.match(st.lastError, /http:\/\/127\.0\.0\.1:3335/)

  const emittedSinceErr = statuses.slice(statusCountBefore)
  assert.equal(emittedSinceErr.length, 1)
  assert.equal(emittedSinceErr[0].lastError, st.lastError)

  const diagWarnLogs = logs.filter((entry) => entry.level === 'warn' && entry.text.includes('回源端口（3334）与当前远程网关端口（3335）不一致'))
  assert.equal(diagWarnLogs.length, 1)

  // 后续其它边缘连接注册（如 connIndex=1）不应抹掉已诊断出的回源端口不一致提示
  spawns[0].child.stderr.write('2026-12-07T13:59:32Z INF Registered tunnel connection connIndex=1 location=sin02\n')
  await waitFor(() => manager.getStatus().locations.includes('sin02'))
  assert.equal(manager.getStatus().lastError, st.lastError)

  await manager.stop()
})

test('isTransientProxyAbortLog & CloudflareTunnelManager: 静默过滤单次代理中断/EOF 噪音且保留 IPv6 回落与回源端口诊断', async (t) => {
  const transientLines = [
    '2026-12-07T14:21:23Z ERR failed to serve incoming request error="failed to proxy HTTP: context canceled"',
    '2026-12-07T14:21:23Z ERR  error="Incoming request ended abruptly: context canceled" connIndex=2 event=1 ingressRule=0 originService=http://127.0.0.1:3334',
    '2026-12-07T14:21:41Z ERR  error="unexpected EOF" connIndex=2 event=1 ingressRule=0 originService=http://127.0.0.1:3334',
    '2026-12-07T14:21:41Z ERR failed to serve incoming request error="failed to proxy HTTP: unexpected EOF"',
  ]
  const ipv6EdgeEofLine = '2026-12-07T14:22:00Z ERR dial tcp [2606:4700::1]:7844: unexpected EOF'
  const originMismatchLine = '2026-12-07T13:59:31Z ERR  error="Unable to reach the origin service. The service may be down or it may not be responding to traffic from cloudflared: dial tcp 127.0.0.1:3334: connectex: No connection could be made because the target machine actively refused it." connIndex=2 event=1 ingressRule=0 originService=http://127.0.0.1:3334'
  const originProxyRefusedLine = '2026-12-07T13:59:31Z ERR failed to serve incoming request error="failed to proxy HTTP: Unable to reach the origin service. dial tcp 127.0.0.1:3334: connection refused"'

  for (const line of transientLines) {
    assert.equal(isTransientProxyAbortLog(line), true, `应识别为单次代理中断噪音：${line}`)
    assert.equal(isBenignCloudflareLog(line), true, `应判定为无害日志以避免覆盖 lastError：${line}`)
  }

  // 真实隧道/回源故障绝不能被误判为瞬态代理中断噪音
  assert.equal(isTransientProxyAbortLog(ipv6EdgeEofLine), false)
  assert.equal(isBenignCloudflareLog(ipv6EdgeEofLine), false)
  assert.equal(isTransientProxyAbortLog(originMismatchLine), false)
  assert.equal(isBenignCloudflareLog(originMismatchLine), false)
  assert.equal(isTransientProxyAbortLog(originProxyRefusedLine), false)
  assert.equal(isBenignCloudflareLog(originProxyRefusedLine), false)
  assert.equal(isTransientProxyAbortLog('2026-12-07T14:21:41Z ERR  error="dial tcp 127.0.0.1:3334: connect: connection refused" ingressRule=0 originService=http://127.0.0.1:3334'), false)
  assert.equal(isTransientProxyAbortLog('2026-12-07T14:21:41Z ERR  error="context canceled" connIndex=0'), false)
  assert.equal(isBenignCloudflareLog('2026-12-07T14:21:41Z ERR  error="context canceled" connIndex=0'), true)

  // 运行期验证：4 条真实代理中断噪音不进入 onLog / getLogs、不写 lastError、不污染 edgeProbe.polluted
  const dir = makeTempDir(t)
  const spawns = []
  const logs = []
  const manager = new CloudflareTunnelManager({
    appDir: dir,
    onLog: (entry) => logs.push(entry),
    ensureBinaryFn: async () => '/fake/bin/cloudflared',
    probeFn: async () => ({
      v4RttMs: 90,
      v6RttMs: 88,
      polluted: [],
      chosen: 'auto',
      fakeIPDetected: false,
    }),
    spawnFn: (bin, args, opts) => {
      const child = createFakeChild({ pid: 9200 + spawns.length })
      spawns.push({ bin, args, opts, child })
      return child
    },
  })

  await manager.start({
    mode: 'token',
    token: 'tok-transient-noise',
    publicUrl: 'https://noise.example.com',
    targetPort: 3334,
    edgeIPVersion: 'auto',
  })

  spawns[0].child.stderr.write('2026-12-07T14:21:00Z INF Registered tunnel connection connIndex=0 location=hkg05\n')
  await waitFor(() => manager.getStatus().state === 'running')

  const logsBeforeNoise = logs.length
  for (const line of transientLines) {
    spawns[0].child.stderr.write(`${line}\n`)
  }
  // 追加一条正常注册日志作为栅栏，确认前面 4 条均已处理完毕
  spawns[0].child.stderr.write('2026-12-07T14:21:42Z INF Registered tunnel connection connIndex=1 location=sin02\n')
  await waitFor(() => manager.getStatus().locations.includes('sin02'))

  const addedDuringNoise = logs.slice(logsBeforeNoise)
  assert.equal(addedDuringNoise.length, 1, '4 条单次代理中断/EOF 噪音均不应进入 onLog')
  assert.match(addedDuringNoise[0].text, /Registered tunnel connection/)
  assert.equal(
    manager.getLogs(200).some((entry) => /failed to proxy HTTP|Incoming request ended abruptly|unexpected EOF/.test(entry.text)),
    false,
    'getLogs() 中不得残留单次代理中断/EOF 噪音',
  )
  assert.equal(manager.getStatus().lastError, '')
  assert.deepEqual(manager.getStatus().edgeProbe?.polluted || [], [])
  assert.equal(spawns.length, 1, '代理侧 unexpected EOF 不应误触发 IPv4 回落')

  // 真实 IPv6 边缘 TLS EOF 仍正常触发 IPv4 回落
  spawns[0].child.stderr.write(`${ipv6EdgeEofLine}\n`)
  await waitFor(() => spawns.length === 2)
  assert.deepEqual(spawns[1].args, ['tunnel', '--edge-ip-version', '4', 'run', '--protocol', 'http2'])
  await manager.stop()

  // 真实回源端口不一致（targetPort=3335 vs originService=3334）仍正常生成中文诊断
  const mismatchLogs = []
  const mismatchSpawns = []
  const mismatchMgr = new CloudflareTunnelManager({
    appDir: dir,
    onLog: (entry) => mismatchLogs.push(entry),
    ensureBinaryFn: async () => '/fake/bin/cloudflared',
    spawnFn: (bin, args, opts) => {
      const child = createFakeChild({ pid: 9300 + mismatchSpawns.length })
      mismatchSpawns.push({ bin, args, opts, child })
      return child
    },
  })
  await mismatchMgr.start({
    mode: 'token',
    token: 'tok-mismatch-still-works',
    publicUrl: 'https://mismatch.example.com',
    targetPort: 3335,
    edgeIPVersion: '4',
  })
  mismatchSpawns[0].child.stderr.write('2026-12-07T14:22:10Z INF Registered tunnel connection connIndex=0 location=hkg05\n')
  await waitFor(() => mismatchMgr.getStatus().state === 'running')
  mismatchSpawns[0].child.stderr.write(`${originMismatchLine}\n`)
  await waitFor(() => mismatchMgr.getStatus().lastError.includes('3334') && mismatchMgr.getStatus().lastError.includes('3335'))
  assert.match(mismatchMgr.getStatus().lastError, /回源端口（3334）与当前远程网关端口（3335）不一致/)
  assert.ok(mismatchLogs.some((entry) => entry.level === 'warn' && entry.text.includes('回源端口（3334）与当前远程网关端口（3335）不一致')))
  await mismatchMgr.stop()
})

/* ------------------------------------------------ Worker 模板离线验证 */

test('docs/cloudflare-worker/worker.js: 校验邀请码、动态端口与幂等创建流程', async () => {
  const prevFetch = globalThis.fetch
  const cfCalls = []
  globalThis.fetch = async (url, init = {}) => {
    cfCalls.push({ url: String(url), method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null })
    if (String(url).includes('/cfd_tunnel?')) {
      return new Response(JSON.stringify({ success: true, result: [] }), { status: 200 })
    }
    if (String(url).endsWith('/cfd_tunnel') && init.method === 'POST') {
      return new Response(JSON.stringify({ success: true, result: { id: 'cf-tun-99' } }), { status: 200 })
    }
    if (String(url).endsWith('/token')) {
      return new Response(JSON.stringify({ success: true, result: 'cf-token-99' }), { status: 200 })
    }
    if (String(url).endsWith('/configurations')) {
      return new Response(JSON.stringify({ success: true, result: {} }), { status: 200 })
    }
    if (String(url).includes('/dns_records?')) {
      return new Response(JSON.stringify({ success: true, result: [] }), { status: 200 })
    }
    if (String(url).endsWith('/dns_records') && init.method === 'POST') {
      return new Response(JSON.stringify({ success: true, result: { id: 'dns-1' } }), { status: 200 })
    }
    return new Response(JSON.stringify({ success: false }), { status: 404 })
  }

  try {
    const env = {
      CF_ACCOUNT_ID: 'acc-1',
      CF_ZONE_ID: 'zone-1',
      CF_API_TOKEN: 'api-tok',
      BASE_DOMAIN: 'tunnel.example.com',
      INVITE_CODE: 'secret-invite',
      TARGET_PORT: '3781',
    }

    // 1. /health 正常
    const healthRes = await workerHandler.fetch(new Request('https://w.example.com/health'), env)
    assert.equal(healthRes.status, 200)
    assert.equal((await healthRes.json()).ok, true)

    // 2. 邀请码错误 -> 401
    const badRes = await workerHandler.fetch(new Request('https://w.example.com/api/tunnel/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-invite-code': 'wrong' },
      body: JSON.stringify({ machine_id: 'a'.repeat(64), target_port: 3900 }),
    }), env)
    assert.equal(badRes.status, 401)

    // 3. 正确注册 -> dshx-<shortId> + 动态端口 3900 + Proxied CNAME
    const okRes = await workerHandler.fetch(new Request('https://w.example.com/api/tunnel/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-invite-code': 'secret-invite' },
      body: JSON.stringify({ machine_id: 'a'.repeat(64), target_port: 3900 }),
    }), env)
    assert.equal(okRes.status, 200)
    const body = await okRes.json()
    assert.equal(body.tunnel_id, 'cf-tun-99')
    assert.equal(body.token, 'cf-token-99')
    assert.match(body.subdomain, /^dshx-[0-9a-f]{10}$/)
    assert.equal(body.public_url, `https://${body.subdomain}.tunnel.example.com`)
    assert.equal(body.target_port, 3900)

    const ingressCall = cfCalls.find((c) => c.url.endsWith('/configurations'))
    assert.equal(ingressCall.body.config.ingress[0].service, 'http://127.0.0.1:3900')
    const dnsCall = cfCalls.find((c) => c.url.endsWith('/dns_records') && c.method === 'POST')
    assert.equal(dnsCall.body.proxied, true)
    assert.equal(dnsCall.body.content, 'cf-tun-99.cfargotunnel.com')
  } finally {
    globalThis.fetch = prevFetch
  }
})
