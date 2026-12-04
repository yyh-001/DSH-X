import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { I18N, detectInitialLang, linkTypeLabel, translate } from '../src/public/mobile/i18n.js'
import {
  buildCandidateEndpoints,
  canAutoRedirectNow,
  classifyEndpointType,
  decodeBase64UrlJson,
  hostContainsOrigin,
  isEphemeralTunnelHost,
  isMixedContentUrl,
  isPrivateLanHost,
  isTailscaleHost,
  normalizeOrigin,
  parsePairingText,
  parseUrlPairing,
  probeSingleEndpoint,
  rankProbeResults,
  selectSmartRoute,
  upsertSavedHost,
} from '../src/public/mobile/routes.js'
import {
  buildHttpsSwitchUrl,
  buildPwaScenarioDescriptor,
  detectPwaScenario,
  findStableHttpsEndpoint,
  isSecurePwaOrigin,
  isStandalonePwa,
} from '../src/public/mobile/pwa-guide.js'

test('mobile/i18n.js：zh/en 键集合 100% 对齐且占位符一致', () => {
  const zhKeys = Object.keys(I18N.zh).sort()
  const enKeys = Object.keys(I18N.en).sort()
  assert.deepEqual(enKeys, zhKeys, 'zh 与 en 键集合必须完全一致')

  const phOf = (s) => [...new Set([...String(s).matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1]))].sort()
  for (const key of zhKeys) {
    assert.ok(I18N.zh[key].trim().length > 0, `zh.${key} 不能为空`)
    assert.ok(I18N.en[key].trim().length > 0, `en.${key} 不能为空`)
    assert.deepEqual(phOf(I18N.en[key]), phOf(I18N.zh[key]), `占位符不一致：${key}`)
  }

  assert.equal(detectInitialLang('en', 'zh-CN'), 'en')
  assert.equal(detectInitialLang('zh', 'en-US'), 'zh')
  assert.equal(detectInitialLang('', 'zh-CN'), 'zh')
  assert.equal(detectInitialLang('', 'en-US'), 'en')
  assert.equal(translate('en', 'linesCount', { n: 42 }), '42 lines')
  assert.equal(translate('zh', 'linesCount', { n: 42 }), '42 行')
  assert.equal(linkTypeLabel('en', 'lan'), 'LAN')
  assert.equal(linkTypeLabel('zh', 'tunnel'), '公网隧道')
})

test('mobile/routes.js：原点规范化、端点分类与混合内容检测', () => {
  assert.equal(normalizeOrigin('https://Host.Example:8443/path?a=1#b'), 'https://host.example:8443')
  assert.equal(normalizeOrigin('http://192.168.1.10:3456/'), 'http://192.168.1.10:3456')
  assert.equal(normalizeOrigin('javascript:alert(1)'), '')
  assert.equal(normalizeOrigin('ftp://example.com'), '')
  assert.equal(normalizeOrigin('not a url'), '')

  assert.equal(isPrivateLanHost('192.168.1.10'), true)
  assert.equal(isPrivateLanHost('10.0.0.5'), true)
  assert.equal(isPrivateLanHost('172.20.1.2'), true)
  assert.equal(isPrivateLanHost('172.32.1.2'), false)
  assert.equal(isPrivateLanHost('my-box.local'), true)
  assert.equal(isEphemeralTunnelHost('foo-bar.trycloudflare.com'), true)
  assert.equal(isEphemeralTunnelHost('dsh.example.com'), false)
  assert.equal(isTailscaleHost('box.tail123.ts.net'), true)
  assert.equal(isTailscaleHost('100.100.1.2'), true)
  assert.equal(isTailscaleHost('100.200.1.2'), false)

  assert.equal(classifyEndpointType('http://192.168.1.10:9000'), 'lan')
  assert.equal(classifyEndpointType('https://box.tail123.ts.net'), 'custom')
  assert.equal(classifyEndpointType('https://dsh.example.com'), 'tunnel')
  assert.equal(isMixedContentUrl('http://192.168.1.10:9000', 'https:'), true)
  assert.equal(isMixedContentUrl('https://dsh.example.com', 'https:'), false)
})

test('mobile/routes.js：#pair= 优先、?pair= 兼容回退及 replaceState 地址栏清理', () => {
  const payload = {
    code: 'CODE_777',
    hostId: 'h-1',
    hostName: 'Lab-PC',
    endpoints: { lan: 'http://192.168.1.20:3000', tunnel: 'https://lab.example.com' },
  }
  const b64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  assert.deepEqual(decodeBase64UrlJson(b64), payload)
  assert.equal(decodeBase64UrlJson('invalid!!!'), null)

  const makeLoc = (href) => {
    const u = new URL(href)
    return { href: u.href, origin: u.origin, search: u.search, hash: u.hash }
  }

  const hashReplaced = []
  const fromHash = parseUrlPairing(
    makeLoc(`https://lab.example.com/_dshx/m/#pair=${b64}&name=Pixel`),
    { replaceState: (_s, _t, u) => hashReplaced.push(u) }
  )
  assert.equal(fromHash.code, 'CODE_777')
  assert.equal(fromHash.deviceName, 'Pixel')
  assert.equal(fromHash.hostName, 'Lab-PC')
  assert.equal(fromHash.endpoints.lan, 'http://192.168.1.20:3000')
  assert.deepEqual(hashReplaced, ['/_dshx/m/'])

  const queryReplaced = []
  const fromQuery = parseUrlPairing(
    makeLoc(`https://lab.example.com/_dshx/m/?pair=${b64}&name=iPhone&keep=1`),
    { replaceState: (_s, _t, u) => queryReplaced.push(u) }
  )
  assert.equal(fromQuery.code, 'CODE_777')
  assert.equal(fromQuery.deviceName, 'iPhone')
  assert.deepEqual(queryReplaced, ['/_dshx/m/?keep=1'])

  const bothReplaced = []
  const both = parseUrlPairing(
    makeLoc('https://lab.example.com/_dshx/m/?pair=OLD#pair=FRESH&name=Tab'),
    { replaceState: (_s, _t, u) => bothReplaced.push(u) }
  )
  assert.equal(both.code, 'FRESH')
  assert.equal(both.deviceName, 'Tab')
  assert.deepEqual(bothReplaced, ['/_dshx/m/'])

  // Android 扫码 / 手动粘贴完整链接与紧凑 #pair= 码解析
  const fromScanUrl = parsePairingText('https://lab.example.com/_dshx/m/#pair=COMPACT_CODE_99')
  assert.equal(fromScanUrl.code, 'COMPACT_CODE_99')
  assert.equal(fromScanUrl.serverUrl, 'https://lab.example.com')
  const fromRawCode = parsePairingText('RAW_CODE_123')
  assert.equal(fromRawCode.code, 'RAW_CODE_123')
  assert.equal(fromRawCode.serverUrl, '')
})

test('mobile/routes.js：候选链路构建、测速排序、智能选路与防循环跳板', async () => {
  const hosts = []
  const saved = upsertSavedHost(hosts, {
    hostId: 'host-1',
    hostName: 'Home',
    endpoints: { lan: 'http://192.168.1.5:3000', tunnel: 'https://home.example.com' },
  }, 'https://home.example.com')
  assert.equal(hosts.length, 1)
  assert.equal(hostContainsOrigin(saved, 'http://192.168.1.5:3000'), true)

  const candidates = buildCandidateEndpoints(saved, 'https://home.example.com')
  assert.equal(candidates.length, 2)
  assert.equal(candidates.find((c) => c.url === 'https://home.example.com').isCurrent, true)

  // HTTPS 页面探测 HTTP 局域网应返回 mixed-content 而不发请求
  let fetchCalled = false
  const mixedRes = await probeSingleEndpoint(
    { url: 'http://192.168.1.5:3000', type: 'lan', isCurrent: false },
    {
      currentProtocol: 'https:',
      fetchImpl: async () => { fetchCalled = true; return new Response('{}') },
    }
  )
  assert.equal(mixedRes.status, 'mixed-content')
  assert.equal(fetchCalled, false)

  // 正常健康检查探测返回 ok 与 rttMs
  let tick = 100
  const okRes = await probeSingleEndpoint(
    { url: 'https://home.example.com', type: 'tunnel', isCurrent: true },
    {
      currentProtocol: 'https:',
      now: () => { tick += 15; return tick },
      fetchImpl: async () => new Response(JSON.stringify({ ok: true, hostId: 'host-1' }), { status: 200 }),
    }
  )
  assert.equal(okRes.status, 'ok')
  assert.equal(okRes.rttMs, 15)

  // 排序与智能选路决策
  const ranked = rankProbeResults([
    { url: 'https://home.example.com', type: 'tunnel', isCurrent: true, status: 'ok', rttMs: 120 },
    { url: 'http://192.168.1.5:3000', type: 'lan', isCurrent: false, status: 'ok', rttMs: 8 },
    { url: 'https://bad.example.com', type: 'custom', isCurrent: false, status: 'error', rttMs: null },
  ])
  assert.deepEqual(ranked.map((r) => r.url), ['http://192.168.1.5:3000', 'https://home.example.com'])

  const faster = selectSmartRoute([
    { url: 'https://home.example.com', type: 'tunnel', isCurrent: true, status: 'ok', rttMs: 120 },
    { url: 'http://192.168.1.5:3000', type: 'lan', isCurrent: false, status: 'ok', rttMs: 10 },
  ])
  assert.equal(faster.kind, 'faster-route')
  assert.equal(faster.best.url, 'http://192.168.1.5:3000')

  const fallback = selectSmartRoute([
    { url: 'http://192.168.1.5:3000', type: 'lan', isCurrent: true, status: 'timeout', rttMs: null },
    { url: 'https://home.example.com', type: 'tunnel', isCurrent: false, status: 'ok', rttMs: 80 },
  ])
  assert.equal(fallback.kind, 'offline-fallback')
  assert.equal(fallback.best.url, 'https://home.example.com')

  // 30 秒内阻止重复自动跳转
  const mem = new Map([['dshx_mobile_route_redirected', JSON.stringify({ from: 'https://a.example', to: 'https://b.example', ts: 1000 })]])
  const fakeSession = { getItem: (k) => mem.get(k) ?? null }
  assert.equal(canAutoRedirectNow('https://c.example', fakeSession, 10_000), false)
  assert.equal(canAutoRedirectNow('https://a.example', fakeSession, 60_000), false)
  assert.equal(canAutoRedirectNow('https://c.example', fakeSession, 60_000), true)

  // 原生 App 模式：显式传空 currentOrigin 时绝不能回落到 window.location.origin，且探测走 nativeBridge
  const prevWin = globalThis.window
  globalThis.window = { location: { origin: 'https://appassets.androidplatform.net', protocol: 'https:' } }
  try {
    const nativeHosts = []
    const nativeSaved = upsertSavedHost(nativeHosts, {
      hostId: 'native-1',
      hostName: 'Workstation',
      endpoints: { lan: 'http://192.168.1.9:3000' },
    }, '')
    assert.equal(nativeSaved.activeEndpoint, 'http://192.168.1.9:3000')
    assert.equal(nativeSaved.endpoints.tunnel, '')
    const nativeCandidates = buildCandidateEndpoints(nativeSaved, '')
    assert.deepEqual(nativeCandidates.map((c) => c.url), ['http://192.168.1.9:3000'])
    assert.equal(nativeCandidates[0].isCurrent, false)
  } finally {
    if (prevWin === undefined) delete globalThis.window
    else globalThis.window = prevWin
  }

  let bridgedUrl = ''
  const nativeProbe = await probeSingleEndpoint(
    { url: 'http://192.168.1.9:3000', type: 'lan', isCurrent: false },
    {
      nativeBridge: {
        probeHealth: async (url) => {
          bridgedUrl = url
          return { ok: true, rttMs: 6, data: { ok: true } }
        },
      },
    }
  )
  assert.equal(bridgedUrl, 'http://192.168.1.9:3000')
  assert.equal(nativeProbe.status, 'ok')
  assert.equal(nativeProbe.rttMs, 6)
})

test('mobile/pwa-guide.js：场景判定、稳定 HTTPS 查找与 hash 切换链接', () => {
  assert.equal(isStandalonePwa({ matchMedia: () => ({ matches: true }), navigator: {} }), true)
  assert.equal(isSecurePwaOrigin({ protocol: 'https:', hostname: 'dsh.example.com' }), true)
  assert.equal(isSecurePwaOrigin({ protocol: 'http:', hostname: '127.0.0.1' }), true)
  assert.equal(isSecurePwaOrigin({ protocol: 'http:', hostname: '192.168.1.5' }), false)

  assert.equal(
    findStableHttpsEndpoint({
      host: { endpoints: { tunnel: 'https://abc.trycloudflare.com', custom: 'https://box.tail.ts.net' } },
    }),
    'https://box.tail.ts.net'
  )
  assert.equal(
    findStableHttpsEndpoint({
      host: { endpoints: { tunnel: 'https://abc.trycloudflare.com' } },
    }),
    ''
  )

  // 切往固定 HTTPS 时通过 URL hash 携带一次性配对码，并支持透传既有 hash
  const switchUrl = buildHttpsSwitchUrl('https://box.tail.ts.net', { pendingCode: 'XYZ', deviceName: 'iPhone' })
  assert.equal(switchUrl, 'https://box.tail.ts.net/_dshx/m/#pair=XYZ&name=iPhone')
  assert.equal(
    buildHttpsSwitchUrl('https://box.tail.ts.net', { fallbackHash: '#pair=KEEP' }),
    'https://box.tail.ts.net/_dshx/m/#pair=KEEP'
  )

  assert.equal(detectPwaScenario({ isNativeApp: true }), 'installed')
  assert.equal(detectPwaScenario({ pwaInstalled: true }), 'installed')
  assert.equal(detectPwaScenario({ userAgent: 'MicroMessenger/8.0' }), 'inApp')
  assert.equal(detectPwaScenario({ hostname: 'x.trycloudflare.com', secureOrigin: true }), 'ephemeral')
  assert.equal(detectPwaScenario({ hostname: '192.168.1.5', secureOrigin: false }), 'insecure')
  assert.equal(detectPwaScenario({ hostname: 'dsh.example.com', secureOrigin: true, hasDeferredPrompt: true }), 'native')
  assert.equal(
    detectPwaScenario({
      hostname: 'dsh.example.com',
      secureOrigin: true,
      platform: 'ios',
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) AppleWebKit/605.1.15 Version/17.0 Mobile Safari/604.1',
    }),
    'iosSafari'
  )

  const desc = buildPwaScenarioDescriptor('ephemeral', {
    t: (k, v) => translate('en', k, v),
    stableHttps: 'https://box.tail.ts.net',
  })
  assert.equal(desc.warn, true)
  assert.match(desc.dialog.note, /https:\/\/box\.tail\.ts\.net/)
})

test('mobile/sw.js：SHELL_CORE_URLS 预缓存全部拆分出的移动端 ES 模块且已升级缓存版本', () => {
  const sw = readFileSync(new URL('../src/public/mobile/sw.js', import.meta.url), 'utf8')
  assert.match(sw, /SHELL_CACHE = 'dshx-mobile-shell-v3'/)
  for (const url of ['/_dshx/m/app.js', '/_dshx/m/i18n.js', '/_dshx/m/routes.js', '/_dshx/m/pwa-guide.js']) {
    assert.ok(sw.includes(`'${url}'`), `SW 必须预缓存 ${url}`)
  }
})
