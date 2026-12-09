import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

import { I18N, detectInitialLang, linkTypeLabel, translate } from '../src/public/mobile/i18n.js'
import {
  FONT_PRESETS,
  FONT_SCALES,
  LAYOUT_MODES,
  MAX_SNAPSHOT_HOSTS,
  PROBE_LAN_TIMEOUT_MS,
  PROBE_REMOTE_TIMEOUT_MS,
  PROBE_TIMEOUT_MS,
  SNAPSHOT_STORAGE_KEY,
  THEME_PALETTES,
  THEME_PRESETS,
  buildCandidateEndpoints,
  buildHostFromFallback,
  canAutoRedirectNow,
  classifyEndpointType,
  classifyLogLine,
  clearHostSnapshot,
  decodeBase64UrlJson,
  filterLogLines,
  getEndpointTimeouts,
  getThemeColors,
  hostContainsOrigin,
  isEphemeralTunnelHost,
  isGenuineDshxUnauthorized,
  isMixedContentUrl,
  isPrivateLanHost,
  isTailscaleHost,
  isTransientNetworkError,
  loadHostSnapshot,
  normalizeFontPreset,
  normalizeFontScale,
  normalizeLayoutMode,
  normalizeOrigin,
  normalizeThemeMode,
  normalizeThemePreset,
  parseAppearanceJson,
  parseHostsJson,
  parsePairingText,
  parseQuickEndpointUpdate,
  parseUrlPairing,
  probeSingleEndpoint,
  raceEndpointProbes,
  rankProbeResults,
  resolveEffectiveLayout,
  saveHostSnapshot,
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

test('mobile/routes.js：每主机快照缓存仅保留展示字段、上限 8 台并支持按主机或全量清除', () => {
  assert.equal(SNAPSHOT_STORAGE_KEY, 'dshx_mobile_snapshot_v1')
  assert.equal(MAX_SNAPSHOT_HOSTS, 8)

  const backing = new Map()
  const storage = {
    getItem: (k) => (backing.has(k) ? backing.get(k) : null),
    setItem: (k, v) => backing.set(k, String(v)),
    removeItem: (k) => backing.delete(k),
  }

  // 保存时应剥离所有敏感/非展示字段（token、secret、env 等）
  saveHostSnapshot(
    'host-1',
    {
      instances: [
        {
          key: '0.2.1@dev',
          version: '0.2.1',
          profile: 'dev',
          name: 'Dev Box',
          ready: true,
          active: true,
          startedAt: 1700000000000,
          target: { type: 'wsl', distro: 'Ubuntu', secretToken: 'MUST_DROP' },
          token: 'bearer-leak',
          cookie: 'dsh-x-device=leak',
        },
      ],
      launches: [
        {
          id: 'launch-1',
          name: 'Main',
          version: '0.2.1',
          profile: 'main',
          runningKey: '',
          target: 'local',
          env: { API_KEY: 'MUST_DROP' },
        },
      ],
      activeInstanceKey: '0.2.1@dev',
    },
    storage,
    { nowMs: 1000 }
  )

  const rawJson = backing.get(SNAPSHOT_STORAGE_KEY)
  assert.ok(rawJson && !rawJson.includes('MUST_DROP') && !rawJson.includes('bearer-leak') && !rawJson.includes('dsh-x-device'))

  const loaded = loadHostSnapshot('host-1', storage)
  assert.equal(loaded.activeInstanceKey, '0.2.1@dev')
  assert.equal(loaded.instances.length, 1)
  assert.equal(loaded.instances[0].key, '0.2.1@dev')
  assert.deepEqual(loaded.instances[0].target, { type: 'wsl', distro: 'Ubuntu' })
  assert.equal('token' in loaded.instances[0], false)
  assert.equal(loaded.launches.length, 1)
  assert.equal('env' in loaded.launches[0], false)

  // 写入 10 台主机，只应保留最近更新的 8 台
  for (let i = 2; i <= 10; i += 1) {
    saveHostSnapshot(`host-${i}`, { instances: [], launches: [], activeInstanceKey: '' }, storage, { nowMs: i * 1000 })
  }
  const mapAfterCap = JSON.parse(backing.get(SNAPSHOT_STORAGE_KEY))
  assert.equal(Object.keys(mapAfterCap).length, 8)
  assert.equal(loadHostSnapshot('host-1', storage), null)
  assert.equal(loadHostSnapshot('host-2', storage), null)
  assert.ok(loadHostSnapshot('host-3', storage))
  assert.ok(loadHostSnapshot('host-10', storage))

  // 单主机清除与无参全量清除
  clearHostSnapshot('host-10', storage)
  assert.equal(loadHostSnapshot('host-10', storage), null)
  assert.ok(loadHostSnapshot('host-9', storage))
  clearHostSnapshot('', storage)
  assert.equal(backing.has(SNAPSHOT_STORAGE_KEY), false)

  // 损坏 JSON 不抛异常
  backing.set(SNAPSHOT_STORAGE_KEY, '{broken-json')
  assert.equal(loadHostSnapshot('host-9', storage), null)
})

test('mobile/routes.js：raceEndpointProbes 快速故障转移、hostId 隔离与并发取消保护', async () => {
  // 场景 1：Wi-Fi 切 4G — 当前 LAN 卡死超时，隧道先返回 ok → 必须不等 LAN 立即触发一次 failover
  let releaseLan
  const lanDeferred = new Promise((resolve) => {
    releaseLan = resolve
  })
  const failoverHits = []
  const racePromise = raceEndpointProbes(
    [
      { url: 'http://192.168.1.10:3790', type: 'lan', isCurrent: true },
      { url: 'https://box.example.com', type: 'tunnel', isCurrent: false },
    ],
    async (c) => {
      if (c.type === 'lan') {
        await lanDeferred
        return { ...c, status: 'timeout', rttMs: null, data: null }
      }
      return { ...c, status: 'ok', rttMs: 42, data: { ok: true, hostId: 'host-A' } }
    },
    {
      expectedHostId: 'host-A',
      onFastFailover: (res) => failoverHits.push(res.url),
    }
  )

  // 在 LAN 仍未释放时，tunnel 已立即触发 fast failover
  await new Promise((r) => setTimeout(r, 15))
  assert.deepEqual(failoverHits, ['https://box.example.com'])
  releaseLan()
  const allRes = await racePromise
  assert.equal(allRes.length, 2)
  assert.deepEqual(failoverHits, ['https://box.example.com'])

  // 场景 2：当前链路先成功 → 不应触发 failover
  let curOkUrl = ''
  const noFailoverHits = []
  await raceEndpointProbes(
    [
      { url: 'http://192.168.1.10:3790', type: 'lan', isCurrent: true },
      { url: 'https://box.example.com', type: 'tunnel', isCurrent: false },
    ],
    async (c) => {
      if (c.type === 'tunnel') await new Promise((r) => setTimeout(r, 25))
      return { ...c, status: 'ok', rttMs: c.type === 'lan' ? 5 : 80, data: { ok: true, hostId: 'host-A' } }
    },
    {
      expectedHostId: 'host-A',
      onCurrentOk: (r) => { curOkUrl = r.url },
      onFastFailover: (r) => noFailoverHits.push(r.url),
    }
  )
  assert.equal(curOkUrl, 'http://192.168.1.10:3790')
  assert.deepEqual(noFailoverHits, [])

  // 场景 3：备选链路返回不同 hostId → 拒绝错误切到其他主机
  const wrongHostHits = []
  await raceEndpointProbes(
    [
      { url: 'http://192.168.1.10:3790', type: 'lan', isCurrent: true },
      { url: 'http://192.168.1.99:3790', type: 'custom', isCurrent: false },
    ],
    async (c) => {
      if (c.isCurrent) return { ...c, status: 'error', rttMs: null, data: null }
      return { ...c, status: 'ok', rttMs: 4, data: { ok: true, hostId: 'host-OTHER' } }
    },
    {
      expectedHostId: 'host-A',
      onFastFailover: (r) => wrongHostHits.push(r.url),
    }
  )
  assert.deepEqual(wrongHostHits, [])

  // 场景 4：已取消（快速切换主机代次变化）→ 不触发任何回调
  const cancelledHits = []
  let cancelled = false
  await raceEndpointProbes(
    [
      { url: 'http://192.168.1.10:3790', type: 'lan', isCurrent: true },
      { url: 'https://box.example.com', type: 'tunnel', isCurrent: false },
    ],
    async (c) => {
      await new Promise((r) => setTimeout(r, 15))
      cancelled = true
      return { ...c, status: 'ok', rttMs: 12, data: { ok: true, hostId: 'host-A' } }
    },
    {
      expectedHostId: 'host-A',
      isCancelled: () => cancelled,
      onCurrentOk: () => cancelledHits.push('cur'),
      onFastFailover: () => cancelledHits.push('failover'),
    }
  )
  assert.deepEqual(cancelledHits, [])
})

test('mobile/sw.js：/_dshx/m/* 采用 Stale-While-Revalidate，/_dshx/api/* 保持网络优先且绝不拦截上游路径', async () => {
  const swCode = readFileSync(new URL('../src/public/mobile/sw.js', import.meta.url), 'utf8')
  const listeners = new Map()
  const store = new Map() // cacheName -> Map(url -> Response)

  const getCache = (name) => {
    if (!store.has(name)) store.set(name, new Map())
    const m = store.get(name)
    const keyOf = (req) => {
      const raw = typeof req === 'string' ? req : req.url
      return raw.startsWith('/') ? `https://box.example.com${raw}` : raw
    }
    return {
      async match(req) {
        const hit = m.get(keyOf(req))
        return hit ? hit.clone() : undefined
      },
      async put(req, res) {
        m.set(keyOf(req), res.clone())
      },
      async addAll() {},
    }
  }

  let releaseBgFetch
  const bgFetchDeferred = new Promise((resolve) => {
    releaseBgFetch = resolve
  })
  const fetchedUrls = []

  const sandbox = {
    URL,
    Request,
    Response,
    caches: {
      async open(name) { return getCache(name) },
      async match(req) {
        for (const name of store.keys()) {
          const hit = await getCache(name).match(req)
          if (hit) return hit
        }
        return undefined
      },
      async keys() { return [...store.keys()] },
      async delete(name) { return store.delete(name) },
    },
    fetch: async (req) => {
      const url = typeof req === 'string' ? req : req.url
      fetchedUrls.push(url)
      if (url.endsWith('/_dshx/m/app.js')) {
        await bgFetchDeferred
        return new Response('console.log("v2")', { status: 200, headers: { 'Content-Type': 'application/javascript' } })
      }
      if (url.endsWith('/_dshx/m/')) {
        return new Response('<html>v2</html>', { status: 200, headers: { 'Content-Type': 'text/html' } })
      }
      if (url.endsWith('/_dshx/api/instances')) {
        return new Response(JSON.stringify({ ok: true, live: true }), { status: 200 })
      }
      return new Response('not found', { status: 404 })
    },
    self: {
      location: { origin: 'https://box.example.com' },
      addEventListener(type, fn) { listeners.set(type, fn) },
      skipWaiting: async () => {},
      clients: { claim: async () => {} },
    },
  }
  sandbox.globalThis = sandbox
  vm.runInNewContext(swCode, sandbox)

  const onFetch = listeners.get('fetch')
  assert.equal(typeof onFetch, 'function')

  // 预置旧缓存
  const shellCache = await sandbox.caches.open('dshx-mobile-shell-v12')
  await shellCache.put('https://box.example.com/_dshx/m/app.js', new Response('console.log("v1")', { status: 200 }))
  await shellCache.put('https://box.example.com/_dshx/m/', new Response('<html>v1</html>', { status: 200 }))

  // 1. 静态壳命中缓存时应 0ms 立即返回 v1，并通过 waitUntil 后台静默刷新为 v2
  let respondPromise = null
  const waitUntilTasks = []
  onFetch({
    request: new Request('https://box.example.com/_dshx/m/app.js', { method: 'GET' }),
    respondWith(p) { respondPromise = p },
    waitUntil(p) { waitUntilTasks.push(p) },
  })
  assert.ok(respondPromise, '/_dshx/m/app.js 必须由 SW 接管')
  const immediateRes = await respondPromise
  assert.equal(await immediateRes.text(), 'console.log("v1")', '应立即返回缓存的 v1，不等待网络响应')
  assert.equal(waitUntilTasks.length, 1, '后台刷新必须注册到 event.waitUntil')

  releaseBgFetch()
  await Promise.all(waitUntilTasks)
  const refreshed = await shellCache.match('https://box.example.com/_dshx/m/app.js')
  assert.equal(await refreshed.text(), 'console.log("v2")', '后台刷新完成后缓存应更新为 v2')

  // 2. 带 ?pair= 查询参数的壳页导航命中无参缓存，且不得将一次性配对链接写入 CacheStorage
  let pairResp = null
  const pairWait = []
  onFetch({
    request: new Request('https://box.example.com/_dshx/m/?pair=SECRET_ONE_TIME', { method: 'GET' }),
    respondWith(p) { pairResp = p },
    waitUntil(p) { pairWait.push(p) },
  })
  const pairNavRes = await pairResp
  assert.equal(await pairNavRes.text(), '<html>v1</html>')
  await Promise.all(pairWait)
  const shellKeys = [...store.get('dshx-mobile-shell-v12').keys()]
  assert.equal(shellKeys.some((k) => k.includes('SECRET_ONE_TIME')), false, '绝不能将 ?pair= 参数写入静态缓存')

  // 2b. 浏览器顶层导航（mode === 'navigate'）到旧 /_dshx/m/ 时采用网络优先，确保已配对服务端 302 直达 /_dshx/app/ 不被旧缓存吞掉
  let navResp = null
  onFetch({
    request: { url: 'https://box.example.com/_dshx/m/', method: 'GET', mode: 'navigate' },
    respondWith(p) { navResp = p },
    waitUntil() {},
  })
  const liveNavRes = await navResp
  assert.equal(await liveNavRes.text(), '<html>v2</html>', 'navigate 请求必须网络优先返回实时服务端响应')

  // 3. /_dshx/api/instances 保持网络优先
  const apiCache = await sandbox.caches.open('dshx-mobile-api-v1')
  await apiCache.put('https://box.example.com/_dshx/api/instances', new Response(JSON.stringify({ ok: true, live: false }), { status: 200 }))
  let apiResp = null
  onFetch({
    request: new Request('https://box.example.com/_dshx/api/instances', { method: 'GET' }),
    respondWith(p) { apiResp = p },
    waitUntil() {},
  })
  const apiData = await (await apiResp).json()
  assert.equal(apiData.live, true, '/_dshx/api/* 必须保持网络优先')

  // 4. 根路径 /、/_dshx/app/*、/_dshx/open/* 与 SSE /_dshx/api/events 绝不拦截
  for (const passthroughUrl of [
    'https://box.example.com/',
    'https://box.example.com/_dshx/app/',
    'https://box.example.com/_dshx/open/0.2.1%40dev',
    'https://box.example.com/_dshx/api/events',
  ]) {
    let intercepted = false
    onFetch({
      request: new Request(passthroughUrl, { method: 'GET' }),
      respondWith() { intercepted = true },
      waitUntil() {},
    })
    assert.equal(intercepted, false, `SW 不得拦截 ${passthroughUrl}`)
  }
})

test('mobile/routes.js：isGenuineDshxUnauthorized 精准放行网关真实 401 并拦截门户/代理伪 401', () => {
  // 真实 DSH-X 网关 JSON 401
  assert.equal(isGenuineDshxUnauthorized({ status: 401, data: { ok: false, error: 'unauthorized' } }), true)
  assert.equal(isGenuineDshxUnauthorized({ status: 401, data: { ok: false } }), true)
  assert.equal(isGenuineDshxUnauthorized({ status: 401, data: { error: 'device revoked' } }), true)

  // 酒店 Wi-Fi 认证页 / 反代 HTML / 空响应体 / 第三方服务占用旧端口的伪 401
  assert.equal(isGenuineDshxUnauthorized({ status: 401, data: null }), false)
  assert.equal(isGenuineDshxUnauthorized({ status: 401, data: undefined }), false)
  assert.equal(isGenuineDshxUnauthorized({ status: 401, data: {} }), false)
  assert.equal(isGenuineDshxUnauthorized({ status: 401, data: [] }), false)
  assert.equal(isGenuineDshxUnauthorized({ status: 401, data: { error: '   ' } }), false)
  assert.equal(isGenuineDshxUnauthorized({ status: 401, data: { code: 401, message: 'login required' } }), false)

  // 非 401 状态或异常输入
  assert.equal(isGenuineDshxUnauthorized({ status: 403, data: { ok: false, error: 'forbidden' } }), false)
  assert.equal(isGenuineDshxUnauthorized({ status: 500, data: { ok: false, error: 'boom' } }), false)
  assert.equal(isGenuineDshxUnauthorized({ status: 0, data: { ok: false } }), false)
  assert.equal(isGenuineDshxUnauthorized(null), false)
  assert.equal(isGenuineDshxUnauthorized(undefined), false)
})

test('mobile/routes.js：parseHostsJson 安全规范化、去重并剥离非白名单字段', () => {
  const raw = JSON.stringify([
    {
      hostId: 'host-1',
      hostName: ' Dev PC ',
      endpoints: {
        lan: 'http://192.168.1.10:3790/extra',
        tunnel: 'https://demo.trycloudflare.com/',
        custom: 'javascript:alert(1)',
      },
      activeEndpoint: 'http://192.168.1.10:3790/',
      token: 'MUST_STRIP',
      cookie: 'MUST_STRIP',
    },
    {
      hostId: 'host-1',
      hostName: 'Duplicate Should Drop',
      activeEndpoint: 'http://192.168.1.11:3790',
    },
    {
      hostName: 'Fallback Id Host',
      endpoints: { lan: 'http://10.0.0.8:3790' },
    },
    {},
    null,
    'bad-item',
  ])

  const parsed = parseHostsJson(raw)
  assert.equal(parsed.length, 2)
  assert.deepEqual(parsed[0], {
    hostId: 'host-1',
    hostName: 'Dev PC',
    endpoints: {
      lan: 'http://192.168.1.10:3790',
      tunnel: 'https://demo.trycloudflare.com',
      custom: '',
    },
    activeEndpoint: 'http://192.168.1.10:3790',
  })
  assert.equal('token' in parsed[0], false)
  assert.equal('cookie' in parsed[0], false)
  assert.equal(parsed[1].hostId, 'http://10.0.0.8:3790')
  assert.equal(parsed[1].endpoints.lan, 'http://10.0.0.8:3790')

  assert.deepEqual(parseHostsJson(''), [])
  assert.deepEqual(parseHostsJson('{broken'), [])
  assert.deepEqual(parseHostsJson('{"not":"array"}'), [])
  assert.deepEqual(parseHostsJson('[{}]'), [])
  assert.deepEqual(parseHostsJson(null), [])
})

test('mobile/routes.js：buildHostFromFallback 按端点类型重建主机并保留全部有效地址', () => {
  const rebuilt = buildHostFromFallback({
    hostId: 'host-stable-1',
    hostName: ' Studio PC ',
    origins: [
      'http://192.168.1.20:3790/',
      'https://studio.tail123.ts.net/path',
      'https://quick-abc.trycloudflare.com',
      'http://192.168.1.20:3790',
      'javascript:alert(1)',
    ],
  })
  assert.deepEqual(rebuilt, {
    hostId: 'host-stable-1',
    hostName: 'Studio PC',
    endpoints: {
      lan: 'http://192.168.1.20:3790',
      custom: 'https://studio.tail123.ts.net',
      tunnel: 'https://quick-abc.trycloudflare.com',
    },
    activeEndpoint: 'http://192.168.1.20:3790',
  })

  // 同时存在自定义固定反代与临时 trycloudflare 隧道时，两条地址都保留且临时隧道归入 tunnel 槽位
  const dualHttps = buildHostFromFallback({
    hostId: 'host-2',
    hostName: 'Dual',
    origins: ['https://dsh.mydomain.com', 'https://temp-xyz.trycloudflare.com'],
  })
  assert.equal(dualHttps.endpoints.tunnel, 'https://temp-xyz.trycloudflare.com')
  assert.equal(dualHttps.endpoints.custom, 'https://dsh.mydomain.com')
  assert.equal(dualHttps.activeEndpoint, 'https://dsh.mydomain.com')

  assert.equal(buildHostFromFallback(null), null)
  assert.equal(buildHostFromFallback({ hostId: '', origins: ['http://192.168.1.1:3790'] }), null)
  assert.equal(buildHostFromFallback({ hostId: 'h-1', origins: [] }), null)
  assert.equal(buildHostFromFallback({ hostId: 'h-1', origins: ['ftp://bad.example'] }), null)
})

test('mobile/routes.js：raceEndpointProbes 在当前局域网端口被其他 DSH-X 主机占用时立即故障转移', async () => {
  const failoverHits = []
  const currentOkHits = []
  await raceEndpointProbes(
    [
      { url: 'http://192.168.1.10:3790', type: 'lan', isCurrent: true },
      { url: 'https://my-host.example.com', type: 'tunnel', isCurrent: false },
    ],
    async (c) => {
      if (c.isCurrent) {
        return { ...c, status: 'ok', rttMs: 3, data: { ok: true, hostId: 'host-OTHER' } }
      }
      await new Promise((r) => setTimeout(r, 10))
      return { ...c, status: 'ok', rttMs: 40, data: { ok: true, hostId: 'host-MINE' } }
    },
    {
      expectedHostId: 'host-MINE',
      onCurrentOk: (r) => currentOkHits.push(r.url),
      onFastFailover: (r) => failoverHits.push(r.url),
    }
  )
  assert.deepEqual(currentOkHits, [])
  assert.deepEqual(failoverHits, ['https://my-host.example.com'])
})

test('Wave 9：routes.js 自适应 LAN/远端超时与 isTransientNetworkError 瞬时网络错误判定', async () => {
  assert.equal(PROBE_LAN_TIMEOUT_MS, 1200)
  assert.equal(PROBE_REMOTE_TIMEOUT_MS, 2500)
  assert.equal(PROBE_TIMEOUT_MS, 2500)

  // LAN 端点使用快失败超时（1200 / 1800 / 5000）
  for (const lanOrigin of [
    'http://192.168.1.10:3790',
    'http://10.0.0.5:3790',
    'http://172.16.8.1:3790',
    'http://127.0.0.1:3790',
    'http://localhost:3790',
    'http://dev-box.local:3790',
  ]) {
    assert.deepEqual(getEndpointTimeouts(lanOrigin), {
      probeMs: 1200,
      connectMs: 1800,
      readMs: 5000,
    })
  }

  // 公网隧道 / Tailscale / 非法空地址使用远端超时（2500 / 4000 / 8500）
  for (const remoteOrigin of [
    'https://demo.trycloudflare.com',
    'https://box.tail123.ts.net',
    'https://dsh.example.com',
    '',
    'not-a-url',
  ]) {
    assert.deepEqual(getEndpointTimeouts(remoteOrigin), {
      probeMs: 2500,
      connectMs: 4000,
      readMs: 8500,
    })
  }

  // probeSingleEndpoint 未显式传 timeoutMs 时按 LAN=1200ms / 远端=2500ms 自动选择
  const seenTimeouts = []
  await probeSingleEndpoint(
    { url: 'http://192.168.1.20:3790', type: 'lan', isCurrent: false },
    {
      nativeBridge: {
        probeHealth: async (_url, ms) => {
          seenTimeouts.push(ms)
          return { ok: true, rttMs: 5, data: { ok: true } }
        },
      },
    }
  )
  await probeSingleEndpoint(
    { url: 'https://dsh.example.com', type: 'tunnel', isCurrent: false },
    {
      nativeBridge: {
        probeHealth: async (_url, ms) => {
          seenTimeouts.push(ms)
          return { ok: true, rttMs: 45, data: { ok: true } }
        },
      },
    }
  )
  assert.deepEqual(seenTimeouts, [1200, 2500])

  // isTransientNetworkError：网络/超时/中止与网关瞬断状态返回 true
  assert.equal(isTransientNetworkError(new TypeError('Failed to fetch')), true)
  assert.equal(isTransientNetworkError({ name: 'AbortError', message: 'aborted' }), true)
  assert.equal(isTransientNetworkError({ status: 0, message: 'Network error' }), true)
  for (const status of [502, 503, 504, 520, 522, 524, 530]) {
    assert.equal(isTransientNetworkError({ status }), true, `HTTP ${status} 应判定为瞬时网关错误`)
  }

  // 4xx 客户端/鉴权错误、500、200 及空值返回 false
  for (const status of [200, 400, 401, 403, 404, 422, 429, 500]) {
    assert.equal(isTransientNetworkError({ status }), false, `HTTP ${status} 不应判定为瞬时网络错误`)
  }
  assert.equal(isTransientNetworkError(null), false)
  assert.equal(isTransientNetworkError(undefined), false)
})

test('Wave 10：routes.js 外观预设规范化、6 套明暗色板与日志关键词过滤', () => {
  assert.deepEqual(THEME_PRESETS, ['ocean', 'graphite', 'sakura', 'forest', 'amber', 'violet'])
  assert.deepEqual(FONT_PRESETS, ['system', 'editorial', 'rounded', 'mono'])
  assert.deepEqual(FONT_SCALES, ['compact', 'default', 'comfortable'])

  assert.equal(normalizeThemeMode('DARK'), 'dark')
  assert.equal(normalizeThemeMode('light'), 'light')
  assert.equal(normalizeThemeMode('invalid'), 'auto')

  for (const preset of THEME_PRESETS) {
    assert.equal(normalizeThemePreset(` ${preset.toUpperCase()} `), preset)
    const light = getThemeColors(preset, false)
    const dark = getThemeColors(preset, true)
    assert.match(light.bg, /^#[0-9a-f]{6}$/i)
    assert.match(light.barBg, /^#[0-9a-f]{6}$/i)
    assert.match(light.accent, /^#[0-9a-f]{6}$/i)
    assert.match(dark.bg, /^#[0-9a-f]{6}$/i)
    assert.match(dark.barBg, /^#[0-9a-f]{6}$/i)
    assert.match(dark.accent, /^#[0-9a-f]{6}$/i)
    assert.notEqual(light.bg, dark.bg)
  }
  assert.equal(normalizeThemePreset('neon-bad'), 'ocean')
  assert.equal(normalizeFontPreset('EDITORIAL'), 'editorial')
  assert.equal(normalizeFontPreset('comic-sans'), 'system')
  assert.equal(normalizeFontScale('comfortable'), 'comfortable')
  assert.equal(normalizeFontScale('huge'), 'default')

  // 与桌面端 theme.css 色值严格 1:1 对齐
  assert.equal(THEME_PALETTES.ocean.light.bg, '#eef3fd')
  assert.equal(THEME_PALETTES.ocean.dark.bg, '#0f1624')
  assert.equal(THEME_PALETTES.sakura.light.accent, '#c9466d')
  assert.equal(THEME_PALETTES.sakura.dark.accent, '#f07fa1')
  assert.equal(THEME_PALETTES.forest.light.accent, '#1d7f57')
  assert.equal(THEME_PALETTES.forest.dark.accent, '#4ad295')
  assert.equal(THEME_PALETTES.amber.light.accent, '#a65a0e')
  assert.equal(THEME_PALETTES.violet.dark.accent, '#a78bfa')

  assert.deepEqual(
    parseAppearanceJson(JSON.stringify({ theme: 'dark', themePreset: 'sakura', fontPreset: 'mono', fontScale: 'compact' })),
    { theme: 'dark', themePreset: 'sakura', fontPreset: 'mono', fontScale: 'compact' }
  )
  assert.deepEqual(
    parseAppearanceJson(JSON.stringify({ themePreset: 'bad', fontPreset: 'rounded' })),
    { themePreset: 'ocean', fontPreset: 'rounded' }
  )
  assert.equal(parseAppearanceJson('{broken'), null)
  assert.equal(parseAppearanceJson('[]'), null)

  const sampleLogs = ['[INFO] Server ready on 3790', '[WARN] Retry tunnel', '[ERROR] Timeout on LAN']
  assert.deepEqual(filterLogLines(sampleLogs, ''), sampleLogs)
  assert.deepEqual(filterLogLines(sampleLogs, '   '), sampleLogs)
  assert.deepEqual(filterLogLines(sampleLogs, 'tunnel'), ['[WARN] Retry tunnel'])
  assert.deepEqual(filterLogLines(sampleLogs, 'LAN'), ['[ERROR] Timeout on LAN'])
  assert.deepEqual(filterLogLines(sampleLogs, 'missing'), [])
})

test('Wave 10：index.html Frame-0 首帧完整水合 6 套色彩主题 × 明暗底色 + 4 套字体 + 3 档密度', () => {
  const html = readFileSync(new URL('../src/public/mobile/index.html', import.meta.url), 'utf8')
  const inlineScripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1])
  const [themeScript] = inlineScripts
  assert.equal(themeScript.includes('innerHTML'), false)
  assert.equal(themeScript.includes('/_dshx/m/'), false)

  const runHead = (ls = {}, systemDark = false) => {
    const docEl = { dataset: {}, style: {} }
    const metaAttrs = {}
    const sandbox = {
      localStorage: {
        getItem: (k) => (Object.prototype.hasOwnProperty.call(ls, k) ? ls[k] : null),
      },
      document: {
        documentElement: docEl,
        getElementById: (id) =>
          id === 'metaThemeColor' ? { setAttribute: (k, v) => { metaAttrs[k] = String(v) } } : null,
      },
      window: {
        matchMedia: () => ({ matches: systemDark }),
      },
    }
    sandbox.globalThis = sandbox
    vm.runInNewContext(themeScript, sandbox)
    return { docEl, metaContent: metaAttrs.content }
  }

  for (const preset of THEME_PRESETS) {
    const lightRun = runHead({
      dshx_mobile_theme: 'light',
      dshx_mobile_theme_preset: preset,
      dshx_mobile_font_preset: 'editorial',
      dshx_mobile_font_scale: 'comfortable',
    })
    assert.equal(lightRun.docEl.dataset.colorScheme, 'light')
    assert.equal(lightRun.docEl.dataset.themePreset, preset)
    assert.equal(lightRun.docEl.dataset.fontPreset, 'editorial')
    assert.equal(lightRun.docEl.dataset.fontScale, 'comfortable')
    assert.equal(lightRun.docEl.style.backgroundColor, THEME_PALETTES[preset].light.bg)
    assert.equal(lightRun.metaContent, THEME_PALETTES[preset].light.bg)

    const darkRun = runHead({
      dshx_mobile_theme: 'dark',
      dshx_mobile_theme_preset: preset,
      dshx_mobile_font_preset: 'mono',
      dshx_mobile_font_scale: 'compact',
    })
    assert.equal(darkRun.docEl.dataset.colorScheme, 'dark')
    assert.equal(darkRun.docEl.dataset.themePreset, preset)
    assert.equal(darkRun.docEl.dataset.fontPreset, 'mono')
    assert.equal(darkRun.docEl.dataset.fontScale, 'compact')
    assert.equal(darkRun.docEl.style.backgroundColor, THEME_PALETTES[preset].dark.bg)
    assert.equal(darkRun.metaContent, THEME_PALETTES[preset].dark.bg)
  }

  // 非法本地值安全回退默认预设
  const dirty = runHead({
    dshx_mobile_theme: 'bogus',
    dshx_mobile_theme_preset: 'rainbow',
    dshx_mobile_font_preset: 'papyrus',
    dshx_mobile_font_scale: 'giant',
  }, true)
  assert.equal(dirty.docEl.dataset.theme, 'auto')
  assert.equal(dirty.docEl.dataset.colorScheme, 'dark')
  assert.equal(dirty.docEl.dataset.themePreset, 'ocean')
  assert.equal(dirty.docEl.dataset.fontPreset, 'system')
  assert.equal(dirty.docEl.dataset.fontScale, 'default')
  assert.equal(dirty.docEl.style.backgroundColor, THEME_PALETTES.ocean.dark.bg)
})

test('Wave 11：routes.js parseQuickEndpointUpdate 精准提取裸地址、完整扫码链接与多链路端点', () => {
  // 1. 裸临时隧道地址
  assert.deepEqual(parseQuickEndpointUpdate('  https://fresh-cat.trycloudflare.com/  '), {
    origin: 'https://fresh-cat.trycloudflare.com',
    type: 'tunnel',
    endpoints: { lan: '', tunnel: 'https://fresh-cat.trycloudflare.com', custom: '' },
    hostId: '',
    hostName: '',
  })

  // 2. 裸局域网地址
  assert.deepEqual(parseQuickEndpointUpdate('http://192.168.1.42:3790/_dshx/m/'), {
    origin: 'http://192.168.1.42:3790',
    type: 'lan',
    endpoints: { lan: 'http://192.168.1.42:3790', tunnel: '', custom: '' },
    hostId: '',
    hostName: '',
  })

  // 3. Tailscale 自定义地址
  assert.deepEqual(parseQuickEndpointUpdate('https://studio.tail99.ts.net'), {
    origin: 'https://studio.tail99.ts.net',
    type: 'custom',
    endpoints: { lan: '', tunnel: '', custom: 'https://studio.tail99.ts.net' },
    hostId: '',
    hostName: '',
  })

  // 4. 完整 /_dshx/m/#pair=... 扫码链接（剥离一次性码，保留 origin 与附带 lan 地址）
  const fromCompactQr = parseQuickEndpointUpdate(
    'https://new-box.trycloudflare.com/_dshx/m/#pair=ONE_TIME_999&lan=http%3A%2F%2F192.168.1.25%3A3790'
  )
  assert.deepEqual(fromCompactQr, {
    origin: 'https://new-box.trycloudflare.com',
    type: 'tunnel',
    endpoints: {
      lan: 'http://192.168.1.25:3790',
      tunnel: 'https://new-box.trycloudflare.com',
      custom: '',
    },
    hostId: '',
    hostName: '',
  })

  // 5. Base64URL 载荷扫码链接与带中文句号的聊天粘贴文本
  const b64 = Buffer.from(
    JSON.stringify({
      code: 'C1',
      hostId: 'host-xyz',
      hostName: 'Work PC',
      endpoints: { lan: 'http://10.0.0.9:3790' },
    }),
    'utf8'
  ).toString('base64url')
  const fromB64 = parseQuickEndpointUpdate(`https://work.example.com/_dshx/m/#pair=${b64}`)
  assert.equal(fromB64.origin, 'https://work.example.com')
  assert.equal(fromB64.hostId, 'host-xyz')
  assert.equal(fromB64.hostName, 'Work PC')
  assert.equal(fromB64.endpoints.lan, 'http://10.0.0.9:3790')
  assert.equal(fromB64.endpoints.tunnel, 'https://work.example.com')

  const fromChat = parseQuickEndpointUpdate('电脑新地址：https://chat-paste.trycloudflare.com。')
  assert.equal(fromChat?.origin, 'https://chat-paste.trycloudflare.com')

  // 6. 非法或危险协议全部拒绝
  for (const bad of ['', '   ', 'not a url', 'ftp://example.com', 'javascript:alert(1)', null, undefined]) {
    assert.equal(parseQuickEndpointUpdate(bad), null)
  }
})

test('Wave 12：routes.js classifyLogLine 精准分级 error / warn / success / info', () => {
  assert.equal(typeof classifyLogLine, 'function')

  // error（含英文关键词、异常类型、错误码、中文关键词及优先级高于 warn/success）
  for (const line of [
    '[ERROR] Failed to connect',
    'TypeError: Cannot read properties of undefined',
    'Uncaught Exception in worker',
    'FATAL: out of memory',
    'connect ECONNREFUSED 127.0.0.1:3790',
    'Task fail after 3 attempts',
    '实例启动失败',
    '网关运行异常退出',
    '插件初始化报错',
    '[ERROR] Timeout ready started', // error 优先级最高
  ]) {
    assert.equal(classifyLogLine(line), 'error', `应分类为 error: ${line}`)
  }

  // warn
  for (const line of [
    '[WARN] High latency on tunnel',
    'Request timeout after 2500ms',
    'Connection timed out, retrying…',
    'Retry probe in 3s',
    '警告：检测到配置过旧',
    '请求超时，准备切换链路',
  ]) {
    assert.equal(classifyLogLine(line), 'warn', `应分类为 warn: ${line}`)
  }

  // success
  for (const line of [
    '[INFO] Server ready on port 3790',
    'Instance started (0.3.0@web)',
    'DSH-X listening on http://127.0.0.1:3790',
    '云同步上传成功',
    '实例已就绪',
    '本地服务已启动',
  ]) {
    assert.equal(classifyLogLine(line), 'success', `应分类为 success: ${line}`)
  }

  // info & 边界空值
  for (const line of [
    '[INFO] Loading profile config',
    'GET /_dshx/api/instances 200 4ms',
    '',
    '   ',
    null,
    undefined,
  ]) {
    assert.equal(classifyLogLine(line), 'info', `应分类为 info: ${String(line)}`)
  }
})

test('mobile/sw.js：SHELL_CORE_URLS 预缓存统一轻壳模块、升级至 v12 且不再包含已删除的 manage.js', () => {
  const sw = readFileSync(new URL('../src/public/mobile/sw.js', import.meta.url), 'utf8')
  assert.match(sw, /SHELL_CACHE = 'dshx-mobile-shell-v12'/)
  for (const url of ['/_dshx/m/app.js', '/_dshx/m/i18n.js', '/_dshx/m/routes.js', '/_dshx/m/pwa-guide.js']) {
    assert.ok(sw.includes(`'${url}'`), `SW 必须预缓存 ${url}`)
  }
  assert.equal(sw.includes('manage.js'), false, 'SW 不应再预缓存已删除的旧版 manage.js')
})

test('mobile/index.html：首帧主题底色脚本与 Frame-0 路由预判无 XSS/路径污染，且彻底移除旧版四栏 #consoleShell', () => {
  const html = readFileSync(new URL('../src/public/mobile/index.html', import.meta.url), 'utf8')
  const css = readFileSync(new URL('../src/public/mobile/style.css', import.meta.url), 'utf8')
  const appJs = readFileSync(new URL('../src/public/mobile/app.js', import.meta.url), 'utf8')
  const inlineScripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1])
  assert.ok(inlineScripts.length >= 2, 'index.html 应包含 <head> 主题防闪脚本与 Frame-0 预启动脚本')
  const [themeScript, prebootScript] = inlineScripts

  assert.equal(prebootScript.includes('innerHTML'), false, 'Frame-0 脚本严禁使用 innerHTML')
  assert.equal(prebootScript.includes('/_dshx/m/'), false, 'Frame-0 脚本不得包含 /_dshx/m/，避免 Capacitor 路径替换污染')
  assert.equal(appJs.includes('innerHTML'), false, 'mobile/app.js 严禁使用 innerHTML')
  assert.equal(appJs.includes('window.prompt'), false, 'mobile/app.js 严禁使用 window.prompt')
  assert.ok(html.includes('<script type="module" src="/_dshx/m/app.js"></script>'))

  // 彻底删除旧版四栏控制台（#consoleShell / 底栏 / manage.js / 旧四面板）
  for (const legacy of ['id="consoleShell"', 'id="panel-instances"', 'id="panel-manage"', 'id="panel-logs"', 'id="panel-settings"', 'class="tab-bar"', 'manage.js']) {
    assert.equal(html.includes(legacy), false, `mobile/index.html 不应残留旧版四栏元素 ${legacy}`)
  }
  assert.equal(css.includes('#consoleShell'), false, 'mobile/style.css 不应残留旧版 #consoleShell 样式')
  assert.equal(appJs.includes('manage.js'), false, 'mobile/app.js 不应再引用已删除的 manage.js')

  const runFrame0 = ({ ls = {}, href = 'https://box.example.com/_dshx/m/', isNative = false, dark = false } = {}) => {
    const makeEl = (id, { hidden = false } = {}) => ({
      id,
      hidden,
      textContent: '',
      attrs: {},
      setAttribute(k, v) { this.attrs[k] = String(v) },
    })
    const els = {
      metaThemeColor: makeEl('metaThemeColor'),
      pairView: makeEl('pairView', { hidden: true }),
      reconnectView: makeEl('reconnectView', { hidden: true }),
      pairScanQrBtn: makeEl('pairScanQrBtn', { hidden: true }),
      pairManualToggle: makeEl('pairManualToggle', { hidden: true }),
      pairForm: makeEl('pairForm', { hidden: false }),
      reconnectHostBadge: makeEl('reconnectHostBadge'),
    }
    const u = new URL(href)
    const docEl = { lang: 'zh-CN', dataset: {}, style: {} }
    const sandbox = {
      URL,
      URLSearchParams,
      localStorage: { getItem: (k) => (Object.prototype.hasOwnProperty.call(ls, k) ? ls[k] : null) },
      document: { documentElement: docEl, getElementById: (id) => els[id] || null },
      window: {
        location: { origin: u.origin, hash: u.hash, search: u.search, href: u.href },
        matchMedia: () => ({ matches: dark }),
        Capacitor: isNative ? { isNativePlatform: () => true } : undefined,
      },
    }
    sandbox.globalThis = sandbox
    vm.runInNewContext(themeScript, sandbox)
    vm.runInNewContext(prebootScript, sandbox)
    return { docEl, els }
  }

  // 1. 已有保存主机时 Frame-0 直接展示统一重连卡（不再闪现旧四栏壳）
  const paired = runFrame0({
    ls: {
      dshx_mobile_hosts_v1: JSON.stringify([{ hostId: 'h1', hostName: 'Office PC', activeEndpoint: 'https://box.example.com' }]),
      dshx_mobile_active_host_id: 'h1',
    },
  })
  assert.equal(paired.els.reconnectView.hidden, false)
  assert.equal(paired.els.pairView.hidden, true)
  assert.equal(paired.els.reconnectHostBadge.textContent, 'Office PC')

  // 2. 原生 App 首次未配对时展示扫码配对卡且折叠手动表单
  const nativeFresh = runFrame0({ isNative: true })
  assert.equal(nativeFresh.els.pairView.hidden, false)
  assert.equal(nativeFresh.els.reconnectView.hidden, true)
  assert.equal(nativeFresh.els.pairScanQrBtn.hidden, false)
  assert.equal(nativeFresh.els.pairManualToggle.hidden, false)
  assert.equal(nativeFresh.els.pairForm.hidden, true)
})

test('PWA 透明圆角图标资产完整，电脑/平板不挂载悬浮窗、手机端正常挂载并指向 /_dshx/app/', () => {
  const html = readFileSync(new URL('../src/public/mobile/index.html', import.meta.url), 'utf8')
  const manifest = JSON.parse(readFileSync(new URL('../src/public/mobile/manifest.json', import.meta.url), 'utf8'))
  const anyIcon512 = manifest.icons.find((i) => i.purpose === 'any' && i.sizes === '512x512')
  const anyIcon192 = manifest.icons.find((i) => i.purpose === 'any' && i.sizes === '192x192')
  const maskableIcon = manifest.icons.find((i) => i.purpose === 'maskable')
  assert.equal(anyIcon512?.src, '/_dshx/m/icon-rounded-512.png')
  assert.equal(anyIcon192?.src, '/_dshx/m/icon-rounded-192.png')
  assert.equal(maskableIcon?.src, '/_dshx/m/icon-maskable.png')
  assert.ok(html.includes('rel="apple-touch-icon" href="/_dshx/m/icon-maskable.png"'))
  const roundedPng = readFileSync(new URL('../src/public/mobile/icon.png', import.meta.url))
  assert.equal(roundedPng.readUInt32BE(16), 512)
  assert.equal(roundedPng.readUInt32BE(20), 512)
  assert.equal(roundedPng[25], 6)
  const roundedPng192 = readFileSync(new URL('../src/public/mobile/icon-192.png', import.meta.url))
  assert.equal(roundedPng192.readUInt32BE(16), 192)
  assert.equal(roundedPng192.readUInt32BE(20), 192)
  assert.equal(roundedPng192[25], 6)

  const pillCode = readFileSync(new URL('../src/public/mobile/pill.js', import.meta.url), 'utf8')
  const appJs = readFileSync(new URL('../src/public/mobile/app.js', import.meta.url), 'utf8')

  function runPill({ width, height, ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }) {
    const appended = []
    const listeners = new Map()
    const makeEl = (tag) => {
      const el = {
        tagName: tag.toUpperCase(),
        style: {},
        attrs: {},
        hidden: false,
        children: [],
        offsetWidth: 72,
        offsetHeight: 36,
        classList: { add() {}, remove() {} },
        setAttribute(k, v) { this.attrs[k] = String(v) },
        attachShadow() { return { append(...nodes) { el.shadowChildren = nodes } } },
        append(...nodes) { this.children.push(...nodes) },
        appendChild(node) { this.children.push(node); return node },
        replaceChildren(...nodes) { this.children = nodes },
        addEventListener() {},
      }
      return el
    }
    const win = {
      innerWidth: width,
      innerHeight: height,
      location: { pathname: '/' },
      matchMedia: () => ({ matches: false }),
      addEventListener(type, fn) { listeners.set(type, fn) },
    }
    win.self = win
    win.top = win
    const sandbox = {
      window: win,
      navigator: { userAgent: ua, language: 'zh-CN' },
      localStorage: { getItem: () => null, setItem() {} },
      document: {
        readyState: 'complete',
        body: { appendChild(node) { appended.push(node); return node } },
        createElement: makeEl,
        addEventListener() {},
        removeEventListener() {},
      },
      fetch: async () => ({ ok: false }),
      requestAnimationFrame: () => 0,
      setTimeout,
    }
    sandbox.globalThis = sandbox
    vm.runInNewContext(pillCode, sandbox)
    return { appended, win, listeners }
  }

  assert.equal(runPill({ width: 1440, height: 900 }).appended.length, 0)
  assert.equal(runPill({ width: 768, height: 1024 }).appended.length, 0)
  const mobileRun = runPill({ width: 390, height: 844, ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)' })
  assert.equal(mobileRun.appended.length, 1)
  assert.ok(pillCode.includes("backLink.href = '/_dshx/app/'"))
  assert.ok(pillCode.includes("window.location.pathname.startsWith('/_dshx/app')"))
  mobileRun.win.innerWidth = 1280
  mobileRun.win.innerHeight = 800
  mobileRun.listeners.get('resize')?.()
  assert.equal(mobileRun.appended[0].hidden, true)

  assert.ok(appJs.includes("window.location.replace('/_dshx/app/')"))
  assert.ok(appJs.includes('if (me?.device && !isDifferentHost)'))
  assert.match(appJs, /addEventListener\?\.\('controllerchange'[\s\S]*window\.location\.reload\(\)/)
})

test('统一原版桌面 UI：断连原地重连、无旧四栏残留、窄屏适配、Android 16 实况胶囊与跨链路交接', () => {
  const indexHtml = readFileSync(new URL('../src/public/index.html', import.meta.url), 'utf8')
  const launcherCss = readFileSync(new URL('../src/public/launcher.css', import.meta.url), 'utf8')
  const remoteShellJs = readFileSync(new URL('../src/public/remote-shell.js', import.meta.url), 'utf8')
  const mobileHtml = readFileSync(new URL('../src/public/mobile/index.html', import.meta.url), 'utf8')
  const mobileCss = readFileSync(new URL('../src/public/mobile/style.css', import.meta.url), 'utf8')
  const mobileAppJs = readFileSync(new URL('../src/public/mobile/app.js', import.meta.url), 'utf8')

  // 1. 保持原版极简无底栏画布，同时提供移动 App 返回协同与断连原地重连条
  assert.equal(indexHtml.includes('id="mobileTabbar"'), false)
  assert.ok(indexHtml.includes('window.__dshxHandleAppBack ='))
  assert.ok(indexHtml.includes('id="remoteOfflineBanner"'))
  assert.ok(indexHtml.includes('dshx:remote-conn'))
  assert.ok(indexHtml.includes('dshx:remote-reconnected'))
  assert.ok(remoteShellJs.includes('remoteOfflineBanner'))
  assert.ok(remoteShellJs.includes('scheduleReconnectProbe'))
  assert.ok(launcherCss.includes('.remote-offline-banner'))

  // 2. 壳能力探测与远程专属功能
  assert.ok(indexHtml.includes('id="appShellHostsBtn"'))
  assert.ok(indexHtml.includes('id="remoteHostChip"'))
  assert.ok(indexHtml.includes('id="remoteHostDialog"'))
  assert.ok(indexHtml.includes('id="remoteInstallBtn"'))
  assert.ok(indexHtml.includes('id="remotePwaDialog"'))
  assert.ok(indexHtml.includes('/remote-shell.js'))
  assert.ok(indexHtml.includes('remoteLogoutBtnEl.hidden = isMobileAppShell()'))
  assert.ok(remoteShellJs.includes('dshx_mobile_hosts_v1'))
  assert.ok(remoteShellJs.includes('/_dshx/api/health'))
  assert.ok(remoteShellJs.includes('beforeinstallprompt'))
  assert.ok(remoteShellJs.includes("serviceWorker.register('/_dshx/m/sw.js', { scope: '/_dshx/' })"))
  assert.ok(launcherCss.includes('.remote-host-chip'))
  assert.ok(launcherCss.includes('.app-ver { display: none; }'))
  assert.ok(launcherCss.includes('@supports (color: color-mix(in srgb, red, blue))'))

  // 3. 轻壳配对/离线重连/原生主机中心复用原版背景，包含 Android 16 实况胶囊设置入口
  assert.ok(mobileHtml.includes('class="backdrop dshx-pair-backdrop"'))
  assert.ok(mobileHtml.includes('class="water-surface"'))
  assert.ok(mobileHtml.includes('id="reconnectView"'))
  assert.ok(mobileHtml.includes('id="hubView"'))
  assert.ok(mobileHtml.includes('id="liveUpdatesToggle"'))
  assert.ok(mobileHtml.includes('id="liveUpdatesPermBtn"'))
  assert.ok(mobileHtml.includes('id="liveUpdatesTestBtn"'))
  assert.ok(mobileCss.includes('.dshx-pair-backdrop'))
  assert.ok(mobileCss.includes('backdrop-filter: blur(12px)'))
  assert.ok(mobileCss.includes('.pwa-banner.warn'))
  assert.equal(mobileCss.includes('var(--surface)'), false)
  assert.equal(mobileCss.includes('var(--border-strong)'), false)
  assert.ok(mobileAppJs.includes("t('openConsole')"))
  assert.ok(mobileAppJs.includes('openLiveUpdateSettings'))
  assert.ok(mobileAppJs.includes('/_dshx/api/pair/complete'))

  // 4. 跨链路一次性 #handoff= 交接完整闭环
  assert.ok(remoteShellJs.includes('/_dshx/api/session/handoff'))
  assert.ok(remoteShellJs.includes('#handoff='))
  assert.ok(mobileAppJs.includes('/_dshx/api/session/handoff/redeem'))
  assert.ok(mobileAppJs.includes('consumeUrlHandoffTicket'))
  assert.ok(mobileHtml.includes("hashParams.get('handoff')"))
})
