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
import {
  MANAGE_SUBTAB_ORDER,
  createManageController,
  filterManageItems,
  formatInstanceOptionLabel,
  formatInstanceTriggerSummary,
  mergeInstanceProfiles,
  pickInitialManageProfile,
} from '../src/public/mobile/manage.js'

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
  assert.match(sw, /SHELL_CACHE = 'dshx-mobile-shell-v11'/)
  for (const url of ['/_dshx/m/app.js', '/_dshx/m/manage.js', '/_dshx/m/i18n.js', '/_dshx/m/routes.js', '/_dshx/m/pwa-guide.js']) {
    assert.ok(sw.includes(`'${url}'`), `SW 必须预缓存 ${url}`)
  }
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

test('mobile/index.html：首帧主题底色脚本与 Frame-0 同步骨架屏脚本行为正确且无 XSS / 路径污染', () => {
  const html = readFileSync(new URL('../src/public/mobile/index.html', import.meta.url), 'utf8')
  const inlineScripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1])
  assert.ok(inlineScripts.length >= 2, 'index.html 应包含 <head> 主题防闪脚本与 Frame-0 预启动脚本')
  const [themeScript, prebootScript] = inlineScripts

  assert.equal(prebootScript.includes('innerHTML'), false, 'Frame-0 脚本严禁使用 innerHTML')
  assert.equal(prebootScript.includes('/_dshx/m/'), false, 'Frame-0 脚本不得包含 /_dshx/m/，避免 Capacitor 路径替换污染')
  assert.ok(html.includes('<script type="module" src="/_dshx/m/app.js"></script>'))

  const runFrame0 = ({ ls = {}, href = 'https://box.example.com/_dshx/m/', isNative = false, dark = false, navLang = 'zh-CN' } = {}) => {
    const makeEl = (id, { hidden = false } = {}) => ({
      id,
      hidden,
      textContent: '',
      value: '',
      className: '',
      selected: false,
      attrs: {},
      children: [],
      get childElementCount() { return this.children.length },
      setAttribute(k, v) { this.attrs[k] = String(v) },
      replaceChildren(...nodes) { this.children = nodes },
    })

    const els = {
      metaThemeColor: makeEl('metaThemeColor'),
      consoleShell: makeEl('consoleShell', { hidden: true }),
      pairView: makeEl('pairView', { hidden: true }),
      hostSelect: makeEl('hostSelect'),
      connLabel: makeEl('connLabel'),
      runningList: makeEl('runningList'),
      launchesList: makeEl('launchesList'),
      pairScanQrBtn: makeEl('pairScanQrBtn', { hidden: true }),
      pairManualToggle: makeEl('pairManualToggle', { hidden: true }),
      pairForm: makeEl('pairForm', { hidden: false }),
    }

    const u = new URL(href)
    const docEl = { lang: 'zh-CN', dataset: {}, style: {} }
    const sandbox = {
      URL,
      URLSearchParams,
      navigator: { language: navLang },
      localStorage: {
        getItem: (k) => (Object.prototype.hasOwnProperty.call(ls, k) ? ls[k] : null),
      },
      document: {
        documentElement: docEl,
        getElementById: (id) => els[id] || null,
        createElement: (tag) => makeEl(tag),
      },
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

  // 1. 原生 App 且已有保存主机：暗色底色防白闪 + 立即展示控制台外壳 + XSS 安全 hostName + 骨架卡
  const xssName = '<img src=x onerror=alert(1)>'
  const nativeSaved = runFrame0({
    isNative: true,
    dark: true,
    navLang: 'en-US',
    ls: {
      dshx_mobile_theme: 'dark',
      dshx_mobile_lang: 'en',
      dshx_mobile_active_host_id: 'h-2',
      dshx_mobile_hosts_v1: JSON.stringify([
        { hostId: 'h-1', hostName: 'Old', activeEndpoint: 'http://192.168.1.2:3790' },
        { hostId: 'h-2', hostName: xssName, activeEndpoint: 'https://box.example.com' },
      ]),
    },
  })
  assert.equal(nativeSaved.docEl.dataset.themePreset, 'ocean')
  assert.equal(nativeSaved.docEl.dataset.fontPreset, 'system')
  assert.equal(nativeSaved.docEl.dataset.fontScale, 'default')
  assert.equal(nativeSaved.docEl.style.backgroundColor, '#0f1624')
  assert.equal(nativeSaved.els.metaThemeColor.attrs.content, '#0f1624')
  assert.equal(nativeSaved.els.consoleShell.hidden, false)
  assert.equal(nativeSaved.els.pairView.hidden, true)
  assert.equal(nativeSaved.els.hostSelect.children.length, 1)
  assert.equal(nativeSaved.els.hostSelect.children[0].textContent, xssName)
  assert.equal(nativeSaved.els.connLabel.textContent, 'Connecting')
  assert.equal(nativeSaved.els.runningList.children.length, 2)
  assert.equal(nativeSaved.els.runningList.children[0].className, 'skeleton-card')
  assert.equal(nativeSaved.els.launchesList.children.length, 1)
  assert.equal(nativeSaved.els.launchesList.children[0].className, 'skeleton-card')

  // 2. 原生 App 无保存主机：首帧直接展示配对页 + 扫码按钮可见 + 手动表单折叠
  const nativeEmpty = runFrame0({ isNative: true, dark: false })
  assert.equal(nativeEmpty.docEl.style.backgroundColor, '#eef3fd')
  assert.equal(nativeEmpty.els.metaThemeColor.attrs.content, '#eef3fd')
  assert.equal(nativeEmpty.els.consoleShell.hidden, true)
  assert.equal(nativeEmpty.els.pairView.hidden, false)
  assert.equal(nativeEmpty.els.pairScanQrBtn.hidden, false)
  assert.equal(nativeEmpty.els.pairManualToggle.hidden, false)
  assert.equal(nativeEmpty.els.pairManualToggle.attrs['aria-expanded'], 'false')
  assert.equal(nativeEmpty.els.pairForm.hidden, true)

  // 3. 浏览器/PWA 有匹配当前 origin 的已保存主机且无 URL 配对参数：首帧秒开控制台
  const webSaved = runFrame0({
    isNative: false,
    href: 'https://box.example.com/_dshx/m/',
    ls: {
      dshx_mobile_hosts_v1: JSON.stringify([
        { hostId: 'h-1', hostName: 'Home PC', endpoints: { tunnel: 'https://box.example.com' } },
      ]),
    },
  })
  assert.equal(webSaved.els.consoleShell.hidden, false)
  assert.equal(webSaved.els.pairView.hidden, true)
  assert.equal(webSaved.els.connLabel.textContent, '连接中')
  assert.equal(webSaved.els.hostSelect.children[0].textContent, 'Home PC')

  // 4. 浏览器/PWA 携带 #pair= 参数：即使存在匹配主机也必须首帧展示配对页
  const webPairing = runFrame0({
    isNative: false,
    href: 'https://box.example.com/_dshx/m/#pair=ONE_TIME_CODE',
    ls: {
      dshx_mobile_hosts_v1: JSON.stringify([
        { hostId: 'h-1', hostName: 'Home PC', endpoints: { tunnel: 'https://box.example.com' } },
      ]),
    },
  })
  assert.equal(webPairing.els.consoleShell.hidden, true)
  assert.equal(webPairing.els.pairView.hidden, false)
  assert.equal(webPairing.els.pairScanQrBtn.hidden, true)
  assert.equal(webPairing.els.pairForm.hidden, false)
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
  const shellCache = await sandbox.caches.open('dshx-mobile-shell-v11')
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
  const shellKeys = [...store.get('dshx-mobile-shell-v11').keys()]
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

test('mobile/app.js：快照缓存与登出/吊销/移除清理钩子完整落位', () => {
  const appJs = readFileSync(new URL('../src/public/mobile/app.js', import.meta.url), 'utf8')
  assert.ok(appJs.includes("snapshot: 'dshx_mobile_snapshot_v1'"))
  assert.ok(appJs.includes('loadHostSnapshot('))
  assert.ok(appJs.includes('saveHostSnapshot('))
  assert.ok(appJs.includes('clearHostSnapshot('))
  assert.ok(appJs.includes('raceEndpointProbes('))
  assert.ok(appJs.includes('nextSessionGen('))

  // 校验 handleSessionUnauthorized / revokeDevice / unpairSelf / 移除主机均同步清快照与 API 缓存
  const unauthBlock = appJs.slice(appJs.indexOf('function handleSessionUnauthorized'), appJs.indexOf('// ===== 主机与多链路并发测速选路'))
  assert.ok(unauthBlock.includes('clearCurrentHostSnapshot('))
  assert.ok(unauthBlock.includes('clearMobileApiCache()'))

  const revokeBlock = appJs.slice(appJs.indexOf('async function revokeDevice'), appJs.indexOf('async function unpairSelf'))
  assert.ok(revokeBlock.includes('clearCurrentHostSnapshot()'))
  assert.ok(revokeBlock.includes('clearMobileApiCache()'))

  const unpairBlock = appJs.slice(appJs.indexOf('async function unpairSelf'), appJs.indexOf('// ===== 配对视图与提交'))
  assert.ok(unpairBlock.includes('clearCurrentHostSnapshot()'))
  assert.ok(unpairBlock.includes('clearMobileApiCache()'))
  assert.ok(unpairBlock.includes("saveActiveHostId('')"))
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

test('mobile/app.js：Wave 8 原生状态镜像、冷启动恢复、Token 迁移、真实 401 保护与离线横幅钩子完整落位', () => {
  const appJs = readFileSync(new URL('../src/public/mobile/app.js', import.meta.url), 'utf8')

  // 1. 原生状态镜像白名单与特性检测（严禁写入 token）
  const syncBlock = appJs.slice(appJs.indexOf('function syncNativeAppState'), appJs.indexOf('function getActiveOrigin'))
  assert.ok(syncBlock.includes("typeof native.saveAppState !== 'function'"))
  for (const field of ['hostsJson', 'activeHostId', 'deviceKey', 'snapshotJson']) {
    assert.ok(syncBlock.includes(`'${field}'`), `syncNativeAppState 必须镜像 ${field}`)
  }
  assert.equal(syncBlock.includes('activeToken'), false, 'syncNativeAppState 绝不能写入 Bearer Token')

  // saveHosts / saveActiveHostId / saveHostSnapshot / clearHostSnapshot 均镜像到原生状态
  const persistHelpersBlock = appJs.slice(appJs.indexOf('function saveHosts'), appJs.indexOf('function restoreSnapshotJsonToLocal'))
  assert.ok(persistHelpersBlock.includes('syncNativeAppState({ hostsJson:'))
  assert.ok(persistHelpersBlock.includes('syncNativeAppState({ activeHostId:'))
  assert.ok(persistHelpersBlock.includes('syncNativeAppState({ snapshotJson:'))

  // 2. bootstrapNative 支持 hostsJson 与 fallbackHost 双层恢复，且有 hosts 时保持 Frame-0 同步首屏不阻塞
  const bootNativeBlock = appJs.slice(appJs.indexOf('async function bootstrapNative'), appJs.indexOf('async function bootstrap()'))
  assert.ok(bootNativeBlock.includes("typeof native.loadAppState === 'function'"))
  assert.ok(bootNativeBlock.includes('parseHostsJson(saved.hostsJson)'))
  assert.ok(bootNativeBlock.includes('buildHostFromFallback(saved.fallbackHost)'))

  const activateBlock = appJs.slice(appJs.indexOf('async function activateNativeHost'), appJs.indexOf('async function bootstrapNative'))
  const activateCode = activateBlock.replace(/\/\/[^\n]*/g, '')
  const shellRevealIdx = activateCode.indexOf('el.consoleShell.hidden = false')
  const firstAwaitIdx = activateCode.indexOf('await ')
  assert.ok(shellRevealIdx > 0 && firstAwaitIdx > shellRevealIdx, 'activateNativeHost 必须在首个 await 之前同步展示 #consoleShell')
  assert.ok(activateBlock.includes('resolveNativeHostToken(native, host)'))
  assert.ok(activateBlock.includes('syncNativeStateOnBoot('))

  // 3. Token 兜底查找与 hostId 漂移迁移
  const tokenBlock = appJs.slice(appJs.indexOf('async function resolveNativeHostToken'), appJs.indexOf('function reconcileActiveHostId'))
  assert.ok(tokenBlock.includes('native.getHostToken(primaryId)'))
  assert.ok(tokenBlock.includes('storedTokenHostIds'))
  assert.ok(tokenBlock.includes('native.setHostToken(primaryId, token)'))

  const reconcileBlock = appJs.slice(appJs.indexOf('function reconcileActiveHostId'), appJs.indexOf('function buildHostCandidateOrigins'))
  assert.ok(reconcileBlock.includes('saveActiveHostId(nextId)'))
  assert.ok(reconcileBlock.includes('native.setHostToken(nextId, state.activeToken)'))
  assert.ok(reconcileBlock.includes('syncNativeAppState('))
  assert.ok(reconcileBlock.includes('syncNativeNotifications()'))

  // 4. 真实 401 守卫覆盖 apiFetch / connectNativeHostLive / bootstrap，不再使用裸 status === 401 踢出
  assert.equal(appJs.includes('res.status === 401'), false)
  assert.equal(appJs.includes('status === 401'), false)
  const apiFetchBlock = appJs.slice(appJs.indexOf('async function apiFetch'), appJs.indexOf('function clearMobileApiCache'))
  assert.ok(apiFetchBlock.includes('isGenuineDshxUnauthorized(apiErr)'))
  const connectBlock = appJs.slice(appJs.indexOf('async function connectNativeHostLive'), appJs.indexOf('async function syncNativeStateOnBoot'))
  assert.ok(connectBlock.includes('isGenuineDshxUnauthorized(err)'))
  assert.ok(connectBlock.includes('pendingUnauthorized'))
  assert.ok(connectBlock.includes('reconcileActiveHostId('))
  assert.ok(connectBlock.includes('showUnreachableBanner('))
  assert.ok(connectBlock.includes('clearUnreachableBanner()'))

  // 5. 离线恢复横幅：区分临时隧道文案并提供重试 + 弹层扫码更新
  const bannerBlock = appJs.slice(appJs.indexOf('function showUnreachableBanner'), appJs.indexOf('function showRouteBanner'))
  assert.ok(bannerBlock.includes("t('hostUnreachableTitle')"))
  assert.ok(bannerBlock.includes("t('hostUnreachableEphemeralSub')"))
  assert.ok(bannerBlock.includes("t('hostUnreachableSub')"))
  assert.ok(bannerBlock.includes("t('retry')"))
  assert.ok(bannerBlock.includes("t('rescanUpdate')"))
  assert.ok(bannerBlock.includes('showPairView({ modal: true })'))

  // 6. 新双语文案存在且可翻译
  assert.equal(translate('zh', 'hostUnreachableTitle'), '无法连接到电脑端')
  assert.equal(translate('en', 'hostUnreachableTitle'), 'Cannot reach host')
  assert.ok(translate('zh', 'hostUnreachableEphemeralSub').includes('trycloudflare.com'))
  assert.ok(translate('en', 'hostUnreachableEphemeralSub').includes('trycloudflare.com'))
  assert.equal(translate('zh', 'rescanUpdate'), '扫码更新')
  assert.equal(translate('en', 'rescanUpdate'), 'Scan to Update')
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

test('Wave 9：彻底移除系统悬浮窗 UI、保留折叠设备区并落位 CSS 性能与动画减缓规则', () => {
  const html = readFileSync(new URL('../src/public/mobile/index.html', import.meta.url), 'utf8')
  const i18nJs = readFileSync(new URL('../src/public/mobile/i18n.js', import.meta.url), 'utf8')
  const appJs = readFileSync(new URL('../src/public/mobile/app.js', import.meta.url), 'utf8')
  const css = readFileSync(new URL('../src/public/mobile/style.css', import.meta.url), 'utf8')

  // 1. 悬浮窗 UI、存储键、翻译键与方法均已彻底移除
  assert.equal(html.includes('nativePillRow'), false)
  assert.equal(html.includes('nativePillToggle'), false)
  assert.equal(html.includes('nativePillTitle'), false)
  assert.equal(i18nJs.includes('nativePill'), false)
  assert.equal('nativePillTitle' in I18N.zh, false)
  assert.equal('nativePillTitle' in I18N.en, false)
  for (const removedToken of [
    'nativeOverlayPending',
    'nativePillRow',
    'nativePillToggle',
    'FloatingWindow',
    'getFloatingWindowState',
    'requestOverlayPermission',
    'setFloatingWindowEnabled',
  ]) {
    assert.equal(appJs.includes(removedToken), false, `app.js 不得再包含已移除符号 ${removedToken}`)
  }

  // 2. 设置页折叠已配对设备保留完整功能 ID
  assert.ok(html.includes('id="devicesSection"'))
  assert.ok(html.includes('class="card list-card disclosure-card"'))
  assert.ok(html.includes('id="devicesCount"'))
  assert.ok(html.includes('id="devicesList"'))
  assert.ok(html.includes('id="connChip"'))
  assert.ok(html.includes('data-state="probing"'))

  // 3. CSS 性能优化与无障碍动画降级
  assert.equal(css.includes('blur(20px)'), false, '不应保留高开销 blur(20px)')
  assert.equal(css.includes('blur(18px)'), false, '不应保留高开销 blur(18px)')
  assert.ok(css.includes('blur(10px)'))
  assert.ok(css.includes('contain: layout style'))
  assert.ok(css.includes('@media (prefers-reduced-motion: reduce)'))
  assert.ok(css.includes('.conn-chip[data-state="online"]'))
  assert.ok(css.includes('.conn-chip[data-state="probing"]'))
  assert.ok(css.includes('.conn-chip[data-state="offline"]'))
  assert.ok(css.includes('.disclosure-card'))
})

test('Wave 9：app.js 稳定性自愈、预热、自适应退避轮询、单飞故障转移与 DOM 签名去重钩子完整落位', () => {
  const appJs = readFileSync(new URL('../src/public/mobile/app.js', import.meta.url), 'utf8')

  // 1. 自适应连接/读取超时与透明 GET 单飞故障转移
  const apiFetchBlock = appJs.slice(appJs.indexOf('async function apiFetch'), appJs.indexOf('function clearMobileApiCache'))
  assert.ok(apiFetchBlock.includes('getEndpointTimeouts(targetOrigin)'))
  assert.ok(apiFetchBlock.includes('connectTimeoutMs: effectiveConnectMs'))
  assert.ok(apiFetchBlock.includes('readTimeoutMs: effectiveReadMs'))
  assert.ok(apiFetchBlock.includes('isTransientNetworkError(err)'))
  assert.ok(apiFetchBlock.includes('failoverNativeOrigin('))
  assert.ok(apiFetchBlock.includes('skipFailover: true'))
  assert.ok(appJs.includes('async function failoverNativeOrigin'))
  assert.ok(appJs.includes('state.failoverPromise'))

  // 2. 原生网络变更推送 + 浏览器 online/offline 250ms 防抖自愈
  assert.ok(appJs.includes('native.onNetworkChange'))
  assert.ok(appJs.includes("window.addEventListener('online'"))
  assert.ok(appJs.includes("window.addEventListener('offline'"))
  assert.ok(appJs.includes('NETWORK_HEAL_DEBOUNCE_MS = 250'))
  assert.ok(appJs.includes('function scheduleNetworkHeal'))

  // 3. 自适应 setTimeout 链式轮询、并发防重入、有界指数退避与 45s 局域网静默回切
  assert.equal(appJs.includes('setInterval('), false, '轮询必须使用 setTimeout 链式调度而非 setInterval')
  assert.ok(appJs.includes('POLL_BACKOFF_STEPS_MS = [3000, 6000, 12000, 20000]'))
  assert.ok(appJs.includes('LAN_UPGRADE_POLL_MS = 45000'))
  assert.ok(appJs.includes('ROUTE_SWITCH_COOLDOWN_MS = 15000'))
  assert.ok(appJs.includes('state.instancesInFlight'))
  assert.ok(appJs.includes('state.logsInFlight'))
  assert.ok(appJs.includes('state.consecutivePollFailures'))
  assert.ok(appJs.includes('async function maybeProbeLanUpgrade'))

  // 4. WebView 会话 Cookie 预热（带特性检测）
  assert.ok(appJs.includes("typeof native.prewarmSession !== 'function'"))
  assert.ok(appJs.includes('native.prewarmSession({ origin: targetOrigin, token: targetToken })'))
  assert.ok(appJs.includes('prewarmNativeSession('))

  // 5. QR 配对多候选竞速选路（不再串行等待死 LAN）
  const pairSubmitBlock = appJs.slice(appJs.indexOf('async function submitPairNow'), appJs.indexOf('// ===== 渲染函数'))
  assert.ok(pairSubmitBlock.includes('raceEndpointProbes('))
  assert.equal(pairSubmitBlock.includes('Promise.all(candidates.map'), false)

  // 6. DOM 渲染签名去重与语言/主题失效重置
  for (const sigField of [
    'lastInstancesRenderSig',
    'lastHostSelectSig',
    'lastLogsRenderSig',
    'lastEndpointsSig',
  ]) {
    assert.ok(appJs.includes(sigField), `app.js 必须维护渲染签名 ${sigField}`)
  }
  assert.ok(appJs.includes('function invalidateRenderSignatures'))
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

test('Wave 10：style.css 完整移植 6 主题 × 明暗色板、4 套字体、3 档字号密度与 4-Tab 布局', () => {
  const css = readFileSync(new URL('../src/public/mobile/style.css', import.meta.url), 'utf8')
  const desktopTheme = readFileSync(new URL('../src/public/theme.css', import.meta.url), 'utf8')

  for (const preset of THEME_PRESETS) {
    assert.ok(css.includes(`html[data-theme-preset="${preset}"]`), `style.css 必须包含浅色 ${preset}`)
    assert.ok(css.includes(`html[data-color-scheme="dark"][data-theme-preset="${preset}"]`), `style.css 必须包含深色 ${preset}`)
    assert.ok(css.includes(THEME_PALETTES[preset].light.bg), `style.css 浅色 ${preset} 必须含精确 --bg`)
    assert.ok(css.includes(THEME_PALETTES[preset].dark.bg), `style.css 深色 ${preset} 必须含精确 --bg`)
    assert.ok(css.includes(THEME_PALETTES[preset].light.accent), `style.css 浅色 ${preset} 必须含精确 --accent`)
    assert.ok(css.includes(THEME_PALETTES[preset].dark.accent), `style.css 深色 ${preset} 必须含精确 --accent`)
    assert.ok(desktopTheme.includes(THEME_PALETTES[preset].light.bg))
    assert.ok(desktopTheme.includes(THEME_PALETTES[preset].dark.bg))
  }

  for (const font of FONT_PRESETS) {
    assert.ok(css.includes(`html[data-font-preset="${font}"]`), `style.css 必须包含字体预设 ${font}`)
  }
  assert.ok(css.includes('html[data-font-scale="compact"] { --font-scale: 0.93; }'))
  assert.ok(css.includes('html[data-font-scale="default"] { --font-scale: 1; }'))
  assert.ok(css.includes('html[data-font-scale="comfortable"] { --font-scale: 1.07; }'))
  assert.ok(css.includes('calc(14.5px * var(--font-scale, 1))'))
  assert.ok(css.includes('var(--font-sans)'))
  assert.ok(css.includes('var(--font-ui-control)'))
  assert.ok(css.includes('var(--font-mono)'))
  assert.ok(css.includes('grid-template-columns: repeat(4, 1fr)'))
  assert.ok(css.includes('.theme-swatch-grid'))
})

test('Wave 10：4-Tab 导航、管理 5 子视图、404 兼容回退、日志搜索与自定义弹窗完整接线且零 XSS/window.prompt', () => {
  const html = readFileSync(new URL('../src/public/mobile/index.html', import.meta.url), 'utf8')
  const appJs = readFileSync(new URL('../src/public/mobile/app.js', import.meta.url), 'utf8')
  const manageJs = readFileSync(new URL('../src/public/mobile/manage.js', import.meta.url), 'utf8')

  // 1. 4-Tab 导航与管理子视图 DOM
  for (const id of [
    'tab-instances',
    'tab-manage',
    'tab-logs',
    'tab-settings',
    'panel-instances',
    'panel-manage',
    'panel-logs',
    'panel-settings',
    'manageSubNav',
    'manageProfileSelect',
    'manageContent',
    'addLaunchBtn',
    'launchDialog',
    'inputDialog',
    'logSearchInput',
    'themePresetGrid',
    'syncDesktopThemeBtn',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `index.html 必须包含 #${id}`)
  }
  for (const sub of ['versions', 'plugins', 'mcp', 'skills', 'sync']) {
    assert.ok(html.includes(`data-manage-tab="${sub}"`), `管理子导航必须包含 ${sub}`)
  }
  for (const preset of THEME_PRESETS) {
    assert.ok(html.includes(`data-theme-preset="${preset}"`), `色板网格必须包含 ${preset}`)
  }

  // 2. 严禁 innerHTML 与 window.prompt
  assert.equal(appJs.includes('innerHTML'), false, 'app.js 严禁使用 innerHTML')
  assert.equal(appJs.includes('window.prompt'), false, 'app.js 严禁使用 window.prompt')
  assert.equal(manageJs.includes('innerHTML'), false, 'manage.js 严禁使用 innerHTML')
  assert.equal(manageJs.includes('window.prompt'), false, 'manage.js 严禁使用 window.prompt')

  // 3. 外观持久化与原生桥接透传
  for (const token of [
    "themePreset: 'dshx_mobile_theme_preset'",
    "fontPreset: 'dshx_mobile_font_preset'",
    "fontScale: 'dshx_mobile_font_scale'",
    "appearanceCustomized: 'dshx_mobile_appearance_customized'",
    'appearanceJson',
    'maybeAdoptDesktopAppearance(',
    'themePreset: state.themePreset',
    'bgColor: colors.bg',
    'barBgColor: colors.barBg',
    'accentColor: colors.accent',
  ]) {
    assert.ok(appJs.includes(token), `app.js 必须包含外观同步/桥接项 ${token}`)
  }

  // 4. 全部 Wave 10 远端控制面 API 与 404 优雅降级（管理子视图已按需拆分至 manage.js）
  for (const apiPath of [
    '/_dshx/api/instances/restart',
    '/_dshx/api/launches',
    '/_dshx/api/devices/',
    '/_dshx/api/versions',
  ]) {
    assert.ok(appJs.includes(apiPath), `app.js 必须接线端点 ${apiPath}`)
  }
  for (const apiPath of [
    '/_dshx/api/versions',
    '/_dshx/api/versions/install',
    '/_dshx/api/versions/uninstall',
    '/_dshx/api/plugins',
    '/_dshx/api/plugins/toggle',
    '/_dshx/api/plugins/update',
    '/_dshx/api/mcp',
    '/_dshx/api/mcp/toggle',
    '/_dshx/api/mcp/probe',
    '/_dshx/api/skills',
    '/_dshx/api/skills/toggle',
    '/_dshx/api/skills/local',
    '/_dshx/api/sync',
    '/_dshx/api/sync/run',
    '/_dshx/api/sync/stop',
  ]) {
    assert.ok(manageJs.includes(apiPath), `manage.js 必须接线端点 ${apiPath}`)
  }

  assert.ok(appJs.includes("value: '__launcher__'"))
  assert.ok(appJs.includes('filterLogLines('))
  assert.ok(manageJs.includes('state.manage.legacyUnsupported = true'))
  assert.ok(manageJs.includes("t('manageUpgradeHint')"))
  assert.equal(
    translate('zh', 'manageUpgradeHint'),
    '电脑端 DSH-X 版本较旧，升级后即可在手机管理版本、插件、MCP、技能与云同步'
  )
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

test('Wave 11：manage.js 独立导出 createManageController / filterManageItems 并支持 404 降级与实时筛选', async () => {
  assert.equal(typeof createManageController, 'function')
  assert.equal(typeof filterManageItems, 'function')

  const samplePlugins = [
    { name: 'dsh-x-desktop-notify', displayName: 'Desktop Notify', description: 'Send alerts on finish', enabled: true },
    { name: 'git-lens', displayName: 'Git Lens', description: 'Inspect commits and blame', enabled: false },
    { name: 'memory-pack', displayName: 'Memory Sync', description: 'Persistent notes', enabled: true },
  ]
  assert.equal(filterManageItems(samplePlugins, '').length, 3)
  assert.deepEqual(filterManageItems(samplePlugins, 'NOTIFY').map((p) => p.name), ['dsh-x-desktop-notify'])
  assert.deepEqual(filterManageItems(samplePlugins, 'blame').map((p) => p.name), ['git-lens'])
  assert.deepEqual(filterManageItems(samplePlugins, 'nonexistent'), [])

  // 运行时校验 createManageController：404 兼容降级 + 插件搜索输入框渲染
  const makeNode = (tag, attrs = {}, children = []) => {
    const listeners = new Map()
    const node = {
      tag,
      className: attrs.class || '',
      id: attrs.id || '',
      value: attrs.value ?? '',
      textContent: attrs.text ?? '',
      hidden: false,
      children: [],
      attrs: { ...attrs },
      addEventListener(type, fn) { listeners.set(type, fn) },
      dispatch(type) { listeners.get(type)?.() },
      appendChild(c) { this.children.push(c) },
      replaceChildren(...nodes) { this.children = nodes.filter(Boolean) },
    }
    for (const c of children) if (c) node.children.push(c)
    return node
  }
  const findById = (node, id) => {
    if (!node || typeof node !== 'object') return null
    if (node.id === id) return node
    for (const c of node.children || []) {
      const hit = findById(c, id)
      if (hit) return hit
    }
    return null
  }
  const collectText = (node) => {
    if (!node || typeof node !== 'object') return ''
    return [node.textContent || '', ...(node.children || []).map(collectText)].filter(Boolean).join(' ')
  }

  const manageContent = makeNode('div', { id: 'manageContent' })
  const state = {
    authenticated: true,
    sessionGen: 1,
    manage: {
      subTab: 'versions',
      profile: 'web',
      profiles: ['web'],
      filter: '',
      legacyUnsupported: false,
      loading: false,
      error: '',
      versions: null,
      versionsChecking: false,
      versionsBusy: false,
      plugins: null,
      pluginsUpdating: false,
      mcp: null,
      mcpProbes: {},
      mcpProbingAll: false,
      mcpProbingNames: new Set(),
      skills: null,
      sync: null,
      syncBusy: false,
    },
  }

  let mode = 'legacy404'
  const ctrl = createManageController({
    state,
    el: {
      manageProfileBar: makeNode('div'),
      manageProfileSelect: makeNode('select'),
      manageContent,
    },
    t: (k, v) => translate('zh', k, v),
    apiFetch: async (path) => {
      if (mode === 'legacy404') {
        const err = new Error('Not found')
        err.status = 404
        throw err
      }
      if (path.startsWith('/_dshx/api/plugins')) {
        return { ok: true, profile: 'web', profiles: ['web'], plugins: samplePlugins }
      }
      return { ok: true }
    },
    isGenuineDshxUnauthorized: () => false,
    askConfirm: async () => true,
    showToast: () => {},
    createEl: makeNode,
    createSvgIcon: () => makeNode('svg'),
    formatRelativeDuration: () => '刚刚',
    compareSemver: () => 0,
    loadInstances: async () => {},
  })

  await ctrl.loadVersions()
  assert.equal(state.manage.legacyUnsupported, true)
  assert.ok(collectText(manageContent).includes(translate('zh', 'manageUpgradeHint')))

  mode = 'plugins'
  state.manage.subTab = 'plugins'
  state.manage.legacyUnsupported = false
  await ctrl.loadPlugins()
  const filterInput = findById(manageContent, 'manageFilterInput')
  assert.ok(filterInput, 'plugins 视图必须渲染 #manageFilterInput')
  assert.ok(collectText(manageContent).includes('Desktop Notify'))
  assert.ok(collectText(manageContent).includes('Git Lens'))

  filterInput.value = 'blame'
  filterInput.dispatch('input')
  assert.equal(state.manage.filter, 'blame')
  assert.equal(collectText(manageContent).includes('Desktop Notify'), false)
  assert.ok(collectText(manageContent).includes('Git Lens'))
})

test('Wave 11：app.js 懒加载 manage.js、SSE 实时推送、下拉刷新、启动项编辑与免重扫更新地址完整落位', () => {
  const html = readFileSync(new URL('../src/public/mobile/index.html', import.meta.url), 'utf8')
  const css = readFileSync(new URL('../src/public/mobile/style.css', import.meta.url), 'utf8')
  const appJs = readFileSync(new URL('../src/public/mobile/app.js', import.meta.url), 'utf8')

  // 1. 管理 Tab 懒加载（首屏 app.js 不再内联 plugins/mcp/skills/sync 逻辑）
  assert.ok(appJs.includes("import('./manage.js')"))
  assert.ok(appJs.includes('manageModulePromise'))
  assert.ok(appJs.includes('mod.createManageController('))
  assert.equal(appJs.includes('/_dshx/api/plugins/toggle'), false, '插件管理逻辑应拆分出 app.js')
  assert.equal(appJs.includes('/_dshx/api/sync/run'), false, '云同步管理逻辑应拆分出 app.js')

  // 2. 浏览器/PWA 实时 SSE 推送与 30s 降频轮询 + 旧服务端 404 防刷屏退回
  assert.ok(appJs.includes("new EventSource('/_dshx/api/events')"))
  assert.ok(appJs.includes('INSTANCES_POLL_SSE_MS = 30000'))
  assert.ok(appJs.includes('SSE_STATE_DEBOUNCE_MS = 150'))
  assert.ok(appJs.includes('state.sseConnected ? INSTANCES_POLL_SSE_MS : INSTANCES_POLL_MS'))
  assert.ok(appJs.includes('manageController.loadSync({ silent: true })'))
  assert.ok(appJs.includes('state.sseDisabled = true'))
  assert.ok(appJs.includes('if (document.hidden) {\n      closeMobileSse()') || appJs.includes('if (document.hidden) {\r\n      closeMobileSse()'))

  // 3. 被动下拉刷新
  assert.ok(html.includes('id="ptrIndicator"'))
  assert.ok(html.includes('id="ptrText"'))
  assert.ok(css.includes('.ptr-indicator'))
  assert.ok(appJs.includes('function bindPullToRefresh()'))
  assert.ok(appJs.includes('{ passive: true }'))
  assert.ok(appJs.includes("t('ptrPull')"))
  assert.ok(appJs.includes("t('ptrRelease')"))
  assert.ok(appJs.includes("t('ptrRefreshing')"))

  // 4. 启动项编辑
  assert.ok(appJs.includes('state.editingLaunchId'))
  assert.ok(appJs.includes("t('editLaunch')"))
  assert.ok(appJs.includes('openLaunchDialog(launch)'))
  assert.ok(appJs.includes("t('launchEditDialogTitle')"))
  assert.ok(appJs.includes("t('launchUpdated')"))

  // 5. 免重扫粘贴更新主机地址
  assert.ok(html.includes('id="updateAddressBtn"'))
  assert.ok(appJs.includes('async function promptUpdateHostEndpoint'))
  assert.ok(appJs.includes('parseQuickEndpointUpdate('))
  assert.ok(appJs.includes("t('updateAddress')"))
  assert.ok(appJs.includes("t('updateAddressHostMismatch'"))
  assert.ok(css.includes('.manage-filter-input'))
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

test('Wave 12：原生前台 SSE、分层返回手势、LAN 自动发现、WebView 缓存清理与着色日志完整落位', () => {
  const html = readFileSync(new URL('../src/public/mobile/index.html', import.meta.url), 'utf8')
  const css = readFileSync(new URL('../src/public/mobile/style.css', import.meta.url), 'utf8')
  const appJs = readFileSync(new URL('../src/public/mobile/app.js', import.meta.url), 'utf8')

  // 1. 原生前台 SSE 集成与 404/401/瞬断降级钩子
  assert.ok(appJs.includes('native.startEventStream({ origin: streamOrigin, token })'))
  assert.ok(appJs.includes('native.stopEventStream()'))
  assert.ok(appJs.includes('native.onServerEvent('))
  assert.ok(appJs.includes('state.sseUnsupportedOrigin = streamOrigin'))
  assert.ok(appJs.includes('async function verifyNativeSseUnauthorized'))
  assert.equal(appJs.includes('status === 401'), false, '仍严禁使用裸 status === 401 踢出会话')
  assert.equal(appJs.includes('innerHTML'), false, '严禁使用 innerHTML')
  assert.equal(appJs.includes('window.prompt'), false, '严禁使用 window.prompt')

  // 2. Android 分层硬件返回手势（按弹窗 -> 配对弹层 -> 非首页 Tab -> 2s 双击最小化顺序）
  const backBlock = appJs.slice(appJs.indexOf('function handleNativeBackPress'), appJs.indexOf('function bindEvents'))
  const orderedSteps = [
    'closeConfirm(false)',
    'closeInputDialog(null)',
    'closeLaunchDialog()',
    'closePwaGuideDialog()',
    'hidePairView()',
    "switchTab('instances')",
    'minimizeApp?.()',
    "t('backAgainToExit')",
  ]
  let prevIdx = -1
  for (const step of orderedSteps) {
    const idx = backBlock.indexOf(step)
    assert.ok(idx > prevIdx, `handleNativeBackPress 必须按序包含 ${step}`)
    prevIdx = idx
  }
  assert.ok(appJs.includes('BACK_EXIT_WINDOW_MS = 2000'))
  assert.ok(appJs.includes("typeof native.onBackButton === 'function'"))
  assert.ok(appJs.includes('native.onBackButton(handleNativeBackPress)'))
  assert.equal(translate('zh', 'backAgainToExit'), '再按一次返回桌面')
  assert.equal(translate('en', 'backAgainToExit'), 'Press back again to minimize')

  // 3. clearRetainedWebView 清理钩子落位于 401 登出、吊销本机、主动退出与切换主机
  const unauthBlock = appJs.slice(appJs.indexOf('function handleSessionUnauthorized'), appJs.indexOf('// ===== 主机与多链路并发测速选路'))
  assert.ok(unauthBlock.includes('clearRetainedWebView?.()'))

  const revokeBlock = appJs.slice(appJs.indexOf('async function revokeDevice'), appJs.indexOf('async function unpairSelf'))
  assert.ok(revokeBlock.includes('clearRetainedWebView?.()'))

  const unpairBlock = appJs.slice(appJs.indexOf('async function unpairSelf'), appJs.indexOf('// ===== 配对视图与提交'))
  assert.ok(unpairBlock.includes('clearRetainedWebView?.()'))

  const switchHostBlock = appJs.slice(appJs.indexOf('async function switchToSavedHost'), appJs.indexOf('function findStableHttpsEndpoint'))
  assert.ok(switchHostBlock.includes('clearRetainedWebView?.()'))

  // 4. LAN DHCP 自动发现 + 1-Tap 手动扫描入口
  assert.ok(appJs.includes('LAN_DISCOVER_COOLDOWN_MS = 15000'))
  assert.ok(appJs.includes('async function tryDiscoverLanHost'))
  assert.ok(appJs.includes('native.discoverLanHosts({ hostId: expectedHostId, timeoutMs: 900 })'))
  assert.ok(appJs.includes("t('lanDiscoveredToast')"))
  assert.ok(html.includes('id="discoverLanBtn"'))
  const connectBlock = appJs.slice(appJs.indexOf('async function connectNativeHostLive'), appJs.indexOf('async function syncNativeStateOnBoot'))
  assert.ok(connectBlock.includes('tryDiscoverLanHost(currentHost, { manual: false })'))
  const unreachableBlock = appJs.slice(appJs.indexOf('function showUnreachableBanner'), appJs.indexOf('function showRouteBanner'))
  assert.ok(unreachableBlock.includes('tryDiscoverLanHost(host, { manual: true })'))
  assert.equal(translate('zh', 'lanDiscoveredToast'), '已发现局域网地址并自动切换')
  assert.equal(translate('en', 'lanDiscoveredToast'), 'Found host on LAN and reconnected')

  // 5. 着色日志渲染与悬浮回底胶囊
  assert.ok(html.includes('id="logScrollBottomBtn"'))
  assert.ok(html.includes('class="log-scroll-bottom-btn"'))
  assert.ok(css.includes('.log-line.is-error'))
  assert.ok(css.includes('.log-line.is-warn'))
  assert.ok(css.includes('.log-line.is-success'))
  assert.ok(css.includes('.log-scroll-bottom-btn'))
  const logRenderBlock = appJs.slice(appJs.indexOf('function renderLogsOutput'), appJs.indexOf('function renderEndpointsPanel'))
  assert.ok(logRenderBlock.includes('classifyLogLine(line)'))
  assert.ok(logRenderBlock.includes('log-line is-${level}'))
  assert.ok(logRenderBlock.includes("document.createElement('span')"))
  assert.ok(logRenderBlock.includes('span.textContent = line'))
  assert.ok(appJs.includes('LOG_BOTTOM_THRESHOLD_PX = 24'))
  assert.ok(appJs.includes("behavior: 'smooth'"))
})

test('Wave 14：全面改名为「实例」/「实例配置」、置顶实例选择器与桌面端对齐子导航顺序', () => {
  const html = readFileSync(new URL('../src/public/mobile/index.html', import.meta.url), 'utf8')
  const css = readFileSync(new URL('../src/public/mobile/style.css', import.meta.url), 'utf8')
  const i18nJs = readFileSync(new URL('../src/public/mobile/i18n.js', import.meta.url), 'utf8')
  const appJs = readFileSync(new URL('../src/public/mobile/app.js', import.meta.url), 'utf8')
  const manageJs = readFileSync(new URL('../src/public/mobile/manage.js', import.meta.url), 'utf8')

  // 1. 手机端 UI 中零残留「配置集」
  for (const [name, content] of [
    ['index.html', html],
    ['i18n.js', i18nJs],
    ['app.js', appJs],
    ['manage.js', manageJs],
  ]) {
    assert.equal(content.includes('配置集'), false, `${name} 不得再包含「配置集」`)
  }

  // 2. 核心文案更新（中英文）
  assert.equal(translate('zh', 'tabManage'), '实例配置')
  assert.equal(translate('en', 'tabManage'), 'Config')
  assert.equal(translate('zh', 'manageProfileLabel'), '实例')
  assert.equal(translate('en', 'manageProfileLabel'), 'Instance')
  assert.equal(translate('zh', 'launchProfileLabel'), '实例标识（Profile）')
  assert.equal(translate('en', 'launchProfileLabel'), 'Instance ID (Profile)')
  assert.equal(translate('zh', 'manageVersions'), '配置')
  assert.equal(translate('en', 'manageVersions'), 'Config')
  assert.equal(translate('zh', 'pluginsEmpty'), '当前实例暂无已安装插件')
  assert.equal(translate('en', 'pluginsEmpty'), 'No plugins installed for this instance')
  assert.equal(translate('zh', 'mcpEmpty'), '当前实例暂无已配置的 MCP 服务')
  assert.equal(translate('en', 'mcpEmpty'), 'No MCP servers configured for this instance')
  assert.equal(translate('zh', 'skillsEmpty'), '当前实例暂无可用技能')
  assert.equal(translate('en', 'skillsEmpty'), 'No skills found for this instance')

  // 3. #manageProfileBar 置顶位于 #manageSubNav 之前，aria-label="选择实例" 且 sticky 吸顶
  const profileBarIdx = html.indexOf('id="manageProfileBar"')
  const subNavIdx = html.indexOf('id="manageSubNav"')
  assert.ok(profileBarIdx > 0 && subNavIdx > profileBarIdx, '#manageProfileBar 必须位于 #manageSubNav 之前')
  assert.ok(
    html.includes('id="manageProfileSelect" class="sr-only-select" aria-label="选择实例" tabindex="-1" aria-hidden="true"'),
    '#manageProfileSelect 必须保留 aria-label="选择实例" 并以 sr-only-select 隐藏同步'
  )
  assert.ok(
    html.includes('id="manageProfileTrigger"') && html.includes('aria-haspopup="listbox"'),
    '#manageProfileBar 必须包含自定义实例选择触发器 #manageProfileTrigger'
  )
  assert.ok(css.includes('.manage-header-stack {\n  position: sticky;') || css.includes('.manage-header-stack {\r\n  position: sticky;'))

  // 4. #manageSubNav 顺序严格对齐桌面端：plugins(默认选中) / mcp / skills / versions(配置) / sync
  const subNavBlock = html.slice(subNavIdx, html.indexOf('</div>', subNavIdx) + 6)
  const tabMatches = [...subNavBlock.matchAll(/data-manage-tab="([^"]+)"/g)].map((m) => m[1])
  assert.deepEqual(tabMatches, ['plugins', 'mcp', 'skills', 'versions', 'sync'])
  assert.match(subNavBlock, /aria-selected="true"[^>]*data-manage-tab="plugins"/)
  assert.equal(/aria-selected="true"[^>]*data-manage-tab="(?!plugins)/.test(subNavBlock), false)
  assert.ok(appJs.includes("subTab: 'plugins'"), 'app.js 默认管理子页签应为 plugins')

  // 5. Tab 1 卡片一键跳转 openInstanceConfig(profile) 与 launchDialog 预填接线
  assert.ok(appJs.includes('function openInstanceConfig(profile)'))
  assert.ok(appJs.includes('openInstanceConfig(inst.profile)'))
  assert.ok(appJs.includes('openInstanceConfig(launch.profile)'))
  assert.ok(appJs.includes('openLaunchDialog,'))
  assert.ok(appJs.includes('openDshInstance,'))
  assert.ok(appJs.includes('startLaunch,'))
  assert.ok(appJs.includes('restartInstance,'))
})

test('Wave 14：createManageController 置顶实例下拉、友好标签、初始选中优先级与「配置」当前实例配置卡', async () => {
  // 1. 纯函数校验：合并去重、初始选中优先级与友好选项标签
  const merged = mergeInstanceProfiles({
    apiProfiles: ['web', 'sandbox'],
    instances: [{ key: '0.2.1@dev', profile: 'dev', status: 'running' }],
    launches: [
      { id: 'l1', name: 'DSH-X', profile: 'web' },
      { id: 'l2', name: 'Work', profile: 'work' },
    ],
    activeProfile: 'web',
  })
  assert.deepEqual(merged, ['web', 'sandbox', 'dev', 'work'])

  // 初始选中优先级：活跃运行中实例 > 运行中实例 > 首个启动项 > activeProfile > profiles[0]
  assert.equal(
    pickInitialManageProfile({
      profiles: ['web', 'work', 'dev'],
      instances: [
        { key: '0.2.1@work', profile: 'work', status: 'running', active: false },
        { key: '0.2.1@dev', profile: 'dev', status: 'running', active: true },
      ],
      launches: [{ id: 'l1', name: 'DSH-X', profile: 'web' }],
      activeProfile: 'web',
    }),
    'dev'
  )
  assert.equal(
    pickInitialManageProfile({
      profiles: ['web', 'work'],
      instances: [],
      launches: [{ id: 'l2', name: 'Work', profile: 'work' }],
      activeProfile: 'web',
    }),
    'work'
  )
  assert.equal(
    pickInitialManageProfile({
      profiles: ['alpha', 'beta'],
      instances: [],
      launches: [],
      activeProfile: 'beta',
    }),
    'beta'
  )
  assert.equal(
    pickInitialManageProfile({
      profiles: ['alpha', 'beta'],
      instances: [],
      launches: [],
      activeProfile: '',
    }),
    'alpha'
  )

  const tZh = (k, v) => translate('zh', k, v)
  const labelState = {
    instances: [
      { key: '0.2.1@web', profile: 'web', name: 'DSH-X', status: 'running', ready: true, active: true },
      { key: '0.2.1@solo', profile: 'solo', name: 'solo', status: 'running', ready: true, active: false },
    ],
    launches: [
      { id: 'default', name: 'DSH-X', version: 'auto', profile: 'web', autoLaunch: true, runningKey: '0.2.1@web' },
      { id: 'work', name: 'Work', version: '0.2.1', profile: 'work', autoLaunch: false, runningKey: '' },
      { id: 'solo', name: 'solo', version: '0.2.1', profile: 'solo', autoLaunch: false, runningKey: '0.2.1@solo' },
    ],
  }
  assert.equal(formatInstanceOptionLabel('web', labelState, tZh), 'DSH-X · web (运行中)')
  assert.equal(formatInstanceOptionLabel('work', labelState, tZh), 'Work · work')
  assert.equal(formatInstanceOptionLabel('solo', labelState, tZh), 'solo (运行中)')
  assert.equal(formatInstanceOptionLabel('sandbox', labelState, tZh), 'sandbox')

  // 2. 完整控制器运行时校验：子页签可见性、友好选项文本与「配置」子页签当前实例配置卡交互
  const makeNode = (tag, attrs = {}, children = []) => {
    const listeners = new Map()
    const node = {
      tag,
      className: attrs.class || '',
      id: attrs.id || '',
      value: attrs.value ?? '',
      textContent: attrs.text ?? '',
      hidden: false,
      disabled: Boolean(attrs.disabled),
      children: [],
      attrs: { ...attrs },
      addEventListener(type, fn) { listeners.set(type, fn) },
      dispatch(type) { listeners.get(type)?.() },
      click() { attrs.onClick?.() },
      appendChild(c) { this.children.push(c) },
      replaceChildren(...nodes) { this.children = nodes.filter(Boolean) },
    }
    for (const c of children) if (c) node.children.push(c)
    return node
  }
  const collectText = (node) => {
    if (!node || typeof node !== 'object') return ''
    return [node.textContent || '', ...(node.children || []).map(collectText)].filter(Boolean).join(' ')
  }
  const findButtons = (node, out = []) => {
    if (!node || typeof node !== 'object') return out
    if (node.tag === 'button') out.push(node)
    for (const c of node.children || []) findButtons(c, out)
    return out
  }

  const manageProfileBar = makeNode('div', { id: 'manageProfileBar' })
  const manageProfileSelect = makeNode('select', { id: 'manageProfileSelect' })
  const manageContent = makeNode('div', { id: 'manageContent' })

  const state = {
    authenticated: true,
    sessionGen: 1,
    activeInstanceKey: '0.2.1@web',
    instances: [
      { key: '0.2.1@web', version: '0.2.1', profile: 'web', name: 'DSH-X', status: 'running', ready: true, active: true },
    ],
    launches: [
      { id: 'default', name: 'DSH-X', version: 'auto', profile: 'web', autoLaunch: true, runningKey: '0.2.1@web' },
      { id: 'work', name: 'Work', version: '0.2.1', profile: 'work', autoLaunch: false, runningKey: '' },
    ],
    pendingStartIds: new Set(),
    pendingStopKeys: new Set(),
    pendingRestartKeys: new Set(),
    manage: {
      subTab: 'plugins',
      profile: '',
      profiles: [],
      filter: '',
      legacyUnsupported: false,
      loading: false,
      error: '',
      versions: null,
      versionsChecking: false,
      versionsBusy: false,
      plugins: null,
      pluginsUpdating: false,
      mcp: null,
      mcpProbes: {},
      mcpProbingAll: false,
      mcpProbingNames: new Set(),
      skills: null,
      sync: null,
      syncBusy: false,
    },
  }

  const dialogCalls = []
  const openCalls = []
  const startCalls = []
  const restartCalls = []

  const ctrl = createManageController({
    state,
    el: { manageProfileBar, manageProfileSelect, manageContent },
    t: tZh,
    apiFetch: async (path) => {
      if (path.startsWith('/_dshx/api/plugins')) {
        return { ok: true, profile: 'web', profiles: ['web', 'sandbox'], plugins: [] }
      }
      if (path.startsWith('/_dshx/api/versions')) {
        return {
          ok: true,
          current: '0.2.1',
          latest: '0.2.2',
          installed: [{ version: '0.2.1', current: true, running: true }],
          profiles: ['web', 'sandbox'],
          activeProfile: 'web',
        }
      }
      if (path.startsWith('/_dshx/api/sync')) {
        return { ok: true, configured: false, running: false }
      }
      return { ok: true, profile: state.manage.profile, profiles: ['web', 'sandbox'], servers: [], skills: [] }
    },
    isGenuineDshxUnauthorized: () => false,
    askConfirm: async () => true,
    showToast: () => {},
    createEl: makeNode,
    createSvgIcon: () => makeNode('svg'),
    formatRelativeDuration: () => '刚刚',
    compareSemver: (a, b) => (a === b ? 0 : a > b ? 1 : -1),
    loadInstances: async () => {},
    openLaunchDialog: (arg) => dialogCalls.push(arg),
    openDshInstance: (inst, title) => openCalls.push({ key: inst.key, title }),
    startLaunch: (launch) => startCalls.push(launch.id),
    restartInstance: (inst) => restartCalls.push(inst.key),
  })

  // 加载 plugins：应合并 data.profiles + instances + launches，默认选中运行中实例 web，展示友好标签
  await ctrl.loadPlugins()
  assert.equal(manageProfileBar.hidden, false, 'plugins 子页签必须展示置顶实例选择器')
  assert.equal(state.manage.profile, 'web')
  assert.deepEqual(
    manageProfileSelect.children.map((o) => ({ value: o.value, text: o.textContent })),
    [
      { value: 'web', text: 'DSH-X · web (运行中)' },
      { value: 'sandbox', text: 'sandbox' },
      { value: 'work', text: 'Work · work' },
    ]
  )

  // mcp / skills / versions 子页签全部展示 #manageProfileBar，仅 sync 隐藏
  for (const sub of ['plugins', 'mcp', 'skills', 'versions']) {
    state.manage.subTab = sub
    ctrl.renderProfileBar()
    assert.equal(manageProfileBar.hidden, false, `${sub} 子页签必须保留置顶实例选择器`)
  }
  state.manage.subTab = 'sync'
  ctrl.renderProfileBar()
  assert.equal(manageProfileBar.hidden, true, 'sync 子页签应隐藏实例选择器')

  // 切回 versions（「配置」子页签）：渲染「当前实例配置」卡片 + 「DSH 版本管理」区块
  state.manage.subTab = 'versions'
  await ctrl.loadVersions()
  assert.equal(manageProfileBar.hidden, false)
  const webConfigText = collectText(manageContent)
  assert.ok(webConfigText.includes('当前实例配置'))
  assert.ok(webConfigText.includes('DSH 版本管理'))
  assert.ok(webConfigText.includes('DSH-X'))
  assert.ok(webConfigText.includes('web'))
  assert.ok(webConfigText.includes('自动最新'))
  assert.ok(webConfigText.includes('运行中'))
  assert.ok(webConfigText.includes('已开启'))

  const webBtns = findButtons(manageContent)
  webBtns.find((b) => b.textContent === '进入')?.click()
  webBtns.find((b) => b.textContent === '编辑配置')?.click()
  webBtns.find((b) => b.textContent === '重启')?.click()
  assert.equal(openCalls.length, 1)
  assert.equal(openCalls[0].key, '0.2.1@web')
  assert.equal(dialogCalls.at(-1)?.id, 'default')
  assert.deepEqual(restartCalls, ['0.2.1@web'])

  // 在「配置」子页签直接切换置顶实例下拉到未运行启动项 work：立即重绘为「未运行」+「启动」/「编辑配置」
  ctrl.selectProfile('work')
  const workConfigText = collectText(manageContent)
  assert.ok(workConfigText.includes('Work'))
  assert.ok(workConfigText.includes('work'))
  assert.ok(workConfigText.includes('0.2.1'))
  assert.ok(workConfigText.includes('未运行'))
  assert.ok(workConfigText.includes('未开启'))
  const workBtns = findButtons(manageContent)
  workBtns.find((b) => b.textContent === '启动')?.click()
  workBtns.find((b) => b.textContent === '编辑配置')?.click()
  assert.deepEqual(startCalls, ['work'])
  assert.equal(dialogCalls.at(-1)?.id, 'work')

  // 切换到无启动项的游离实例 sandbox：展示「未创建启动项」+「创建启动项」并预填 profile
  ctrl.selectProfile('sandbox')
  const sandboxText = collectText(manageContent)
  assert.ok(sandboxText.includes('sandbox'))
  assert.ok(sandboxText.includes('未创建启动项'))
  const sandboxBtns = findButtons(manageContent)
  sandboxBtns.find((b) => b.textContent === '创建启动项')?.click()
  assert.deepEqual(dialogCalls.at(-1), { profile: 'sandbox', name: 'sandbox' })
})

test('MuMu 真机 UI 打磨：运行中实例统一友好命名、静默检查更新不污染错误态、原生配对文案与默认设备名', async () => {
  const appJs = readFileSync(new URL('../src/public/mobile/app.js', import.meta.url), 'utf8')

  // 1. i18n 原生与浏览器配对文案校验（中英键对齐由顶部 i18n 单测全量保障）
  assert.equal(translate('zh', 'serverUrlLabel'), '服务器地址（可选）')
  assert.equal(translate('en', 'serverUrlLabel'), 'Server URL (optional)')
  assert.equal(translate('zh', 'serverUrlLabelNative'), '服务器地址')
  assert.equal(translate('en', 'serverUrlLabelNative'), 'Server URL')
  assert.equal(
    translate('zh', 'serverUrlPlaceholder', { origin: 'http://192.168.1.10:3790' }),
    '留空使用当前地址：http://192.168.1.10:3790'
  )
  assert.equal(
    translate('en', 'serverUrlPlaceholder', { origin: 'http://192.168.1.10:3790' }),
    'Default: http://192.168.1.10:3790'
  )
  assert.equal(
    translate('zh', 'serverUrlPlaceholderNative'),
    '例如：http://192.168.1.10:3334 或 https://your.domain'
  )
  assert.equal(
    translate('en', 'serverUrlPlaceholderNative'),
    'e.g. http://192.168.1.10:3334 or https://your.domain'
  )

  // 2. 运行中实例友好命名纯函数行为校验（卡片标题/副标题、Console Bar、快切条、日志下拉完全一致）
  const instanceHelpersCode = appJs.slice(
    appJs.indexOf('function formatRunningInstanceTitle'),
    appJs.indexOf('async function openNativeDshInstance')
  )
  const instSandbox = {}
  vm.runInNewContext(instanceHelpersCode, instSandbox)

  const namedInst = { key: '0.2.3-alpha.3@web', name: 'DSH-X', version: '0.2.3-alpha.3', profile: 'web' }
  assert.equal(instSandbox.formatRunningInstanceTitle(namedInst), 'DSH-X')
  assert.deepEqual(
    Array.from(instSandbox.formatRunningInstanceSubParts(namedInst, '本机', '已运行 7 分钟')),
    ['0.2.3-alpha.3', 'web', '本机', '已运行 7 分钟']
  )
  assert.equal(instSandbox.formatRunningInstanceLabel(namedInst), 'DSH-X · web')

  const sameNameProfile = { key: '0.2.3@web', name: 'web', version: '0.2.3', profile: 'web' }
  assert.equal(instSandbox.formatRunningInstanceTitle(sameNameProfile), 'web')
  assert.deepEqual(
    Array.from(instSandbox.formatRunningInstanceSubParts(sameNameProfile, '本机', '已运行 2 分钟')),
    ['0.2.3', '本机', '已运行 2 分钟']
  )
  assert.equal(instSandbox.formatRunningInstanceLabel(sameNameProfile), 'web')

  const unnamedInst = { key: '0.2.3-alpha.3@web', name: '   ', version: '0.2.3-alpha.3', profile: 'web' }
  assert.equal(instSandbox.formatRunningInstanceTitle(unnamedInst), '0.2.3-alpha.3 · web')
  assert.deepEqual(
    Array.from(instSandbox.formatRunningInstanceSubParts(unnamedInst, '本机', '已运行 7 分钟')),
    ['本机', '已运行 7 分钟']
  )
  assert.equal(instSandbox.formatRunningInstanceLabel(unnamedInst), '0.2.3-alpha.3 · web')

  const keyOnlyInst = { key: 'custom-key', name: '', version: '', profile: '' }
  assert.equal(instSandbox.formatRunningInstanceTitle(keyOnlyInst), 'custom-key')
  assert.equal(instSandbox.formatRunningInstanceLabel(keyOnlyInst), 'custom-key')
  assert.equal(instSandbox.formatRunningInstanceTitle({}), 'DSH')
  assert.equal(instSandbox.formatRunningInstanceLabel({}), 'DSH')

  // 校验全部调用点接线：卡片、快切条、WebView Console Bar、日志下拉
  const instancesTabBlock = appJs.slice(
    appJs.indexOf('function renderInstancesTab()'),
    appJs.indexOf('function renderLogInstanceSelect()')
  )
  assert.ok(instancesTabBlock.includes('formatRunningInstanceTitle(inst)'))
  assert.ok(instancesTabBlock.includes('formatRunningInstanceSubParts(inst, target.label, statusText)'))
  assert.ok(instancesTabBlock.includes('formatRunningInstanceLabel(inst)'))
  const openDshBlock = appJs.slice(
    appJs.indexOf('async function openNativeDshInstance'),
    appJs.indexOf('function renderInstancesLoading')
  )
  assert.ok(openDshBlock.includes('formatRunningInstanceLabel('))
  const logSelectBlock = appJs.slice(
    appJs.indexOf('function renderLogInstanceSelect()'),
    appJs.indexOf('function getDisplayedLogLines()')
  )
  assert.ok(logSelectBlock.includes('formatRunningInstanceLabel(inst)'))

  // 3. 原生 App 手动配对表单文案与默认设备名（区分 Native APK vs 浏览器/PWA）
  const deviceDetectCode = appJs.slice(
    appJs.indexOf('function detectDeviceProfile()'),
    appJs.indexOf('function syncNativeAppState')
  )
  const pairWordingCode = appJs.slice(
    appJs.indexOf('function updatePairServerFieldWording()'),
    appJs.indexOf('function updatePairServerHint()')
  )

  const runPairWording = ({ isNative, lang, origin = 'https://box.example.com' }) => {
    const labelEl = { textContent: '' }
    const inputEl = { placeholder: '' }
    const sandbox = {
      navigator: {
        userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36',
        maxTouchPoints: 5,
      },
      window: {
        DSHXNative: isNative ? { isNative: true, platform: 'android' } : undefined,
      },
      document: {
        querySelector: (sel) => (sel === 'label[for="pairServerUrlInput"]' ? labelEl : null),
      },
      el: { pairServerUrlLabel: labelEl, pairServerUrlInput: inputEl },
      t: (k, v) => translate(lang, k, v),
      getActiveOrigin: () => (isNative ? '' : origin),
    }
    vm.runInNewContext(`${deviceDetectCode}\nconst deviceProfile = detectDeviceProfile()\n${pairWordingCode}`, sandbox)
    sandbox.updatePairServerFieldWording()
    return {
      defaultDeviceName: sandbox.detectDefaultDeviceName(),
      labelText: labelEl.textContent,
      placeholder: inputEl.placeholder,
    }
  }

  const nativeZh = runPairWording({ isNative: true, lang: 'zh' })
  assert.equal(nativeZh.defaultDeviceName, 'DSH-X Android')
  assert.equal(nativeZh.labelText, '服务器地址')
  assert.equal(nativeZh.placeholder, '例如：http://192.168.1.10:3334 或 https://your.domain')

  const nativeEn = runPairWording({ isNative: true, lang: 'en' })
  assert.equal(nativeEn.defaultDeviceName, 'DSH-X Android')
  assert.equal(nativeEn.labelText, 'Server URL')
  assert.equal(nativeEn.placeholder, 'e.g. http://192.168.1.10:3334 or https://your.domain')

  const pwaZh = runPairWording({ isNative: false, lang: 'zh', origin: 'http://192.168.1.10:3790' })
  assert.equal(pwaZh.defaultDeviceName, 'Android Chrome')
  assert.equal(pwaZh.labelText, '服务器地址（可选）')
  assert.equal(pwaZh.placeholder, '留空使用当前地址：http://192.168.1.10:3790')

  const pwaEn = runPairWording({ isNative: false, lang: 'en', origin: 'https://dsh.example.com' })
  assert.equal(pwaEn.defaultDeviceName, 'Android Chrome')
  assert.equal(pwaEn.labelText, 'Server URL (optional)')
  assert.equal(pwaEn.placeholder, 'Default: https://dsh.example.com')

  const applyLangBlock = appJs.slice(appJs.indexOf('function applyLanguage('), appJs.indexOf('// ===== 辅助 UI'))
  assert.ok(applyLangBlock.includes('updatePairServerFieldWording()'))
  const showPairBlock = appJs.slice(appJs.indexOf('function showPairView('), appJs.indexOf('function hidePairView('))
  assert.ok(showPairBlock.includes('detectDefaultDeviceName()'))
  assert.ok(showPairBlock.includes('updatePairServerFieldWording()'))

  // 4. 静默后台检查更新失败（如 GitHub API 匿名限流 HTTP 403）不得写入 state.appUpdate.error 或弹 Toast；手动触发才展示
  const updateCode = appJs.slice(
    appJs.indexOf('function renderAppUpdateUI()'),
    appJs.indexOf('async function startAppUpdateDownload()')
  )
  const toasts = []
  const updateSandbox = {
    APP_RELEASES_API: 'https://api.github.com/repos/example/dsh-x/releases',
    state: {
      authenticated: true,
      pairModalOpen: false,
      appVersion: '0.2.1-rc.7',
      appUpdate: {
        status: 'idle',
        latestVersion: '',
        downloadUrl: '',
        expectedSha256: '',
        releaseUrl: '',
        size: 0,
        percent: -1,
        dismissedVersion: '',
        error: '',
      },
    },
    el: {
      nativeUpdateRow: { hidden: false },
      nativeUpdateDesc: { textContent: '' },
      nativeUpdateBtn: { textContent: '', className: '', disabled: false },
      appUpdateBanner: { hidden: true },
      appUpdateBannerTitle: { textContent: '' },
      appUpdateBannerSub: { textContent: '' },
      appUpdateBannerActions: { replaceChildren() {} },
    },
    isNativeApp: () => true,
    getNativeBridge: () => ({
      getAppInfo: async () => ({ versionName: '0.2.1-rc.7' }),
      fetchJson: async () => ({ status: 403, data: { message: 'API rate limit exceeded' } }),
    }),
    compareSemver: () => 0,
    formatFileSize: () => '',
    createEl: () => ({}),
    t: (k, v) => translate('zh', k, v),
    showToast: (msg, opts) => toasts.push({ msg, opts }),
  }
  vm.runInNewContext(updateCode, updateSandbox)

  await updateSandbox.checkAppUpdate({ silent: true })
  assert.equal(updateSandbox.state.appUpdate.error, '', '静默检查失败不得写入 state.appUpdate.error')
  assert.equal(updateSandbox.state.appUpdate.status, 'idle', '静默检查失败应回落到 idle')
  assert.equal(updateSandbox.el.nativeUpdateDesc.textContent, '当前版本 0.2.1-rc.7')
  assert.equal(toasts.length, 0, '静默检查失败不得弹出 Toast')

  await updateSandbox.checkAppUpdate({ silent: false })
  assert.equal(updateSandbox.state.appUpdate.status, 'error')
  assert.equal(updateSandbox.state.appUpdate.error, '检查更新失败：HTTP 403')
  assert.equal(updateSandbox.el.nativeUpdateDesc.textContent, '检查更新失败：HTTP 403')
  assert.equal(toasts.length, 1)
  assert.equal(toasts[0].msg, '检查更新失败：HTTP 403')
  assert.equal(toasts[0].opts.error, true)
})

test('Wave 16：克制磨砂单槽 Toast、网络错误人性化映射、离线切换零刷屏与 360-392dp 窄屏排版', async () => {
  const css = readFileSync(new URL('../src/public/mobile/style.css', import.meta.url), 'utf8')
  const appJs = readFileSync(new URL('../src/public/mobile/app.js', import.meta.url), 'utf8')

  // 1. 新增网络错误双语文案校验（全量 zh/en 键与占位符对齐由首个 i18n 单测保障）
  assert.equal(translate('zh', 'networkUnreachable'), '无法连接到电脑端')
  assert.equal(translate('en', 'networkUnreachable'), 'Unable to reach host')
  assert.equal(translate('zh', 'networkTimeout'), '连接超时，请稍后重试')
  assert.equal(translate('en', 'networkTimeout'), 'Connection timed out')

  // 2. showToast 单槽替换（绝不叠罗汉，且忽略空白消息并清理旧计时器）
  const toastCode = appJs.slice(
    appJs.indexOf('let activeToastTimer = null'),
    appJs.indexOf('let confirmResolver = null')
  )
  const timers = new Map()
  let nextTimerId = 1
  const clearedIds = []
  const toastContainer = {
    children: [],
    replaceChildren(...nodes) {
      this.children = nodes.filter(Boolean)
    },
  }
  const toastSandbox = {
    el: { toastContainer },
    document: {
      createElement(tag) {
        const node = {
          tag,
          className: '',
          textContent: '',
          remove() {
            const idx = toastContainer.children.indexOf(node)
            if (idx >= 0) toastContainer.children.splice(idx, 1)
          },
        }
        return node
      },
    },
    setTimeout(fn, ms) {
      const id = nextTimerId++
      timers.set(id, { fn, ms })
      return id
    },
    clearTimeout(id) {
      clearedIds.push(id)
      timers.delete(id)
    },
  }
  vm.runInNewContext(toastCode, toastSandbox)

  toastSandbox.showToast('   ')
  toastSandbox.showToast('')
  toastSandbox.showToast(null)
  assert.equal(toastContainer.children.length, 0, '空白或空消息不得渲染 Toast')
  assert.equal(timers.size, 0)

  toastSandbox.showToast('第一条错误', { error: true, duration: 2600 })
  assert.equal(toastContainer.children.length, 1)
  assert.equal(toastContainer.children[0].className, 'toast error')
  assert.equal(toastContainer.children[0].textContent, '第一条错误')
  const firstTimerId = [...timers.keys()][0]

  toastSandbox.showToast('第二条提示', { error: false, duration: 1800 })
  assert.equal(toastContainer.children.length, 1, '连续触发 showToast 必须单槽替换，绝不堆叠')
  assert.equal(toastContainer.children[0].className, 'toast')
  assert.equal(toastContainer.children[0].textContent, '第二条提示')
  assert.ok(clearedIds.includes(firstTimerId), '新 Toast 必须清除旧计时器')
  assert.equal(timers.size, 1)

  const secondTimer = [...timers.values()][0]
  assert.equal(secondTimer.ms, 1800)
  secondTimer.fn()
  assert.equal(toastContainer.children.length, 0, '到期后应自动移除 Toast 节点')

  // 3. isNetworkError / formatErrorMessage 人性化映射（杜绝裸 OkHttp/Java 错误串）
  const errHelperCode = appJs.slice(
    appJs.indexOf('const NETWORK_ERROR_PATTERN'),
    appJs.indexOf('function invalidateRenderSignatures')
  )
  const makeErrSandbox = (lang) => {
    const sb = { t: (k, v) => translate(lang, k, v) }
    vm.runInNewContext(errHelperCode, sb)
    return sb
  }
  const errZh = makeErrSandbox('zh')
  const errEn = makeErrSandbox('en')

  const rawConnectErr = new Error('Failed to connect to /127.0.0.1:18432')
  const rawTimeoutErr = new Error('SocketTimeoutException: timeout')
  const abortErr = { name: 'AbortError', message: 'The operation was aborted.' }
  const server500Err = { status: 500, message: 'Internal Server Error' }
  const legacy404Err = { status: 404, message: 'Not Found' }

  assert.equal(errZh.isNetworkError(rawConnectErr), true)
  assert.equal(errZh.isNetworkError({ status: 0, message: 'Failed to connect to /127.0.0.1:18432' }), true)
  assert.equal(errZh.isNetworkError({ status: 502, message: 'connect ECONNREFUSED 127.0.0.1:18432' }), true)
  assert.equal(errZh.isNetworkError(rawTimeoutErr), true)
  assert.equal(errZh.isNetworkError(abortErr), true)
  assert.equal(errZh.isNetworkError(server500Err), false)
  assert.equal(errZh.isNetworkError(legacy404Err), false)
  assert.equal(errZh.isNetworkError(null), false)

  assert.equal(errZh.formatErrorMessage(rawConnectErr), '无法连接到电脑端')
  assert.equal(errEn.formatErrorMessage(rawConnectErr), 'Unable to reach host')
  assert.equal(errZh.formatErrorMessage({ status: 0, message: 'Unable to resolve host "abc.trycloudflare.com"' }), '无法连接到电脑端')
  assert.equal(errZh.formatErrorMessage(rawTimeoutErr), '连接超时，请稍后重试')
  assert.equal(errEn.formatErrorMessage(rawTimeoutErr), 'Connection timed out')
  assert.equal(errZh.formatErrorMessage(abortErr), '连接超时，请稍后重试')
  assert.equal(errZh.formatErrorMessage(server500Err), 'Internal Server Error')
  assert.equal(errZh.formatErrorMessage(legacy404Err), 'Not Found')
  assert.equal(errZh.formatErrorMessage(legacy404Err, { legacy404: true }), translate('zh', 'legacyServerUnsupported'))

  // 校验 app.js 被动读取（loadInstances / loadLogs / loadDevices）不因断网弹 Toast 且接入 manage.js
  const passiveReadBlock = appJs.slice(
    appJs.indexOf('async function loadInstances('),
    appJs.indexOf('async function refreshCurrentTab(')
  )
  assert.ok(passiveReadBlock.includes('state.instancesError = formatErrorMessage(err)'))
  assert.equal((passiveReadBlock.match(/!isNetworkError\(err\)/g) || []).length >= 3, true, 'loadInstances/loadLogs/loadDevices 均须在断网时静默不弹 Toast')
  assert.ok(appJs.includes('isNetworkError,\n          formatErrorMessage,') || appJs.includes('isNetworkError,\r\n          formatErrorMessage,'))

  // 4. createManageController：离线切换子页签零 Toast、内联卡片中文提示、写操作弹友好错误、当前实例配置「运行状态」不冗余截断
  const makeNode = (tag, attrs = {}, children = []) => {
    const listeners = new Map()
    const node = {
      tag,
      className: attrs.class || '',
      id: attrs.id || '',
      value: attrs.value ?? '',
      textContent: attrs.text ?? '',
      checked: Boolean(attrs.checked),
      hidden: false,
      disabled: Boolean(attrs.disabled),
      children: [],
      attrs: { ...attrs },
      addEventListener(type, fn) { listeners.set(type, fn) },
      dispatch(type) { listeners.get(type)?.() },
      click() { attrs.onClick?.() },
      appendChild(c) { this.children.push(c) },
      replaceChildren(...nodes) { this.children = nodes.filter(Boolean) },
    }
    for (const c of children) if (c) node.children.push(c)
    return node
  }
  const collectText = (node) => {
    if (!node || typeof node !== 'object') return ''
    return [node.textContent || '', ...(node.children || []).map(collectText)].filter(Boolean).join(' ')
  }
  const findByClass = (node, cls, out = []) => {
    if (!node || typeof node !== 'object') return out
    if (String(node.className || '').split(/\s+/).includes(cls)) out.push(node)
    for (const c of node.children || []) findByClass(c, cls, out)
    return out
  }

  const manageContent = makeNode('div', { id: 'manageContent' })
  const manageState = {
    authenticated: true,
    sessionGen: 1,
    activeInstanceKey: '0.2.3-alpha.3@web',
    instances: [
      { key: '0.2.3-alpha.3@web', version: '0.2.3-alpha.3', profile: 'web', name: 'DSH-X', status: 'running', ready: true, active: true },
    ],
    launches: [
      { id: 'default', name: 'DSH-X', version: '0.2.3-alpha.3', profile: 'web', autoLaunch: true, runningKey: '0.2.3-alpha.3@web' },
    ],
    pendingStartIds: new Set(),
    pendingStopKeys: new Set(),
    pendingRestartKeys: new Set(),
    manage: {
      subTab: 'plugins',
      profile: 'web',
      profiles: ['web'],
      filter: '',
      legacyUnsupported: false,
      loading: false,
      error: '',
      versions: null,
      versionsChecking: false,
      versionsBusy: false,
      plugins: null,
      pluginsUpdating: false,
      mcp: null,
      mcpProbes: {},
      mcpProbingAll: false,
      mcpProbingNames: new Set(),
      skills: null,
      sync: null,
      syncBusy: false,
    },
  }

  const manageToasts = []
  let apiMode = 'offline'
  // 故意不传 formatErrorMessage / isNetworkError，同时校验 manage.js 内部安全回退
  const ctrl = createManageController({
    state: manageState,
    el: {
      manageProfileBar: makeNode('div'),
      manageProfileSelect: makeNode('select'),
      manageContent,
    },
    t: (k, v) => translate('zh', k, v),
    apiFetch: async (path, opts = {}) => {
      if (apiMode === 'offline') {
        throw new Error('Failed to connect to /127.0.0.1:18432')
      }
      if (apiMode === 'timeout') {
        throw new Error('SocketTimeoutException: timed out')
      }
      if (apiMode === 'server500') {
        const err = new Error('Plugin store corrupted')
        err.status = 500
        throw err
      }
      if (opts.method === 'POST') {
        throw new Error('Failed to connect to /127.0.0.1:18432')
      }
      if (path.startsWith('/_dshx/api/plugins')) {
        return { ok: true, profile: 'web', profiles: ['web'], plugins: [{ name: 'demo-plugin', enabled: true }] }
      }
      if (path.startsWith('/_dshx/api/versions')) {
        return { ok: true, current: '0.2.3-alpha.3', latest: '0.2.3-alpha.3', installed: ['0.2.3-alpha.3'], profiles: ['web'], activeProfile: 'web' }
      }
      return { ok: true }
    },
    isGenuineDshxUnauthorized: () => false,
    askConfirm: async () => true,
    showToast: (msg, opts) => manageToasts.push({ msg, opts }),
    createEl: makeNode,
    createSvgIcon: () => makeNode('svg'),
    formatRelativeDuration: () => '刚刚',
    compareSemver: () => 0,
    loadInstances: async () => {},
  })

  // 被动加载全部 5 个子页签遇断网：0 Toast + 内联显示「无法连接到电脑端」（绝不泄露 127.0.0.1）
  for (const [sub, loader] of [
    ['plugins', () => ctrl.loadPlugins()],
    ['mcp', () => ctrl.loadMcp()],
    ['skills', () => ctrl.loadSkills()],
    ['versions', () => ctrl.loadVersions()],
    ['sync', () => ctrl.loadSync()],
  ]) {
    manageState.manage.subTab = sub
    await loader()
    assert.equal(manageToasts.length, 0, `离线被动加载 ${sub} 绝不能弹 Toast`)
    assert.equal(manageState.manage.error, '无法连接到电脑端')
    const rendered = collectText(manageContent)
    assert.ok(rendered.includes('无法连接到电脑端'))
    assert.equal(rendered.includes('Failed to connect'), false)
    assert.equal(rendered.includes('127.0.0.1'), false)
  }

  // 超时同样静默不弹 Toast，内联显示超时文案
  apiMode = 'timeout'
  manageState.manage.subTab = 'plugins'
  await ctrl.loadPlugins()
  assert.equal(manageToasts.length, 0)
  assert.equal(manageState.manage.error, '连接超时，请稍后重试')

  // 非网络 500 服务端错误才弹一次 Toast
  apiMode = 'server500'
  await ctrl.loadPlugins()
  assert.equal(manageToasts.length, 1)
  assert.equal(manageToasts[0].msg, '操作失败：Plugin store corrupted')
  assert.equal(manageToasts[0].opts.error, true)
  manageToasts.length = 0

  // 正常加载插件后，显式写操作（切换开关）遇断网：弹出 1 条克制且人性化的错误 Toast
  apiMode = 'onlineGetOfflinePost'
  await ctrl.loadPlugins()
  const checkboxes = []
  const walkInputs = (n) => {
    if (!n || typeof n !== 'object') return
    if (n.tag === 'input' && n.attrs?.type === 'checkbox') checkboxes.push(n)
    for (const c of n.children || []) walkInputs(c)
  }
  walkInputs(manageContent)
  assert.equal(checkboxes.length, 1)
  checkboxes[0].checked = false
  checkboxes[0].dispatch('change')
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(manageToasts.length, 1, '显式写操作失败应提示 1 条 Toast')
  assert.ok(manageToasts[0].msg.includes('无法连接到电脑端'))
  assert.equal(manageToasts[0].msg.includes('Failed to connect'), false)
  assert.equal(manageToasts[0].opts.error, true)

  // 「配置」页当前实例配置卡片：「运行状态」tile 展示精简「运行中」，不再冗余拼接版本号导致 392dp 截断
  manageState.manage.subTab = 'versions'
  await ctrl.loadVersions()
  const kvTiles = findByClass(manageContent, 'manage-kv')
  const statusTile = kvTiles.find((tile) => collectText(tile).includes('运行状态'))
  assert.ok(statusTile, '必须渲染「运行状态」kv 磁贴')
  const statusValNode = findByClass(statusTile, 'manage-kv-val')[0]
  assert.equal(statusValNode?.textContent, '运行中', '运行状态磁贴应精简为「运行中」避免与 DSH 版本磁贴重复与截断')
  assert.equal(collectText(manageContent).includes('运行中 ·'), false)

  // 5. CSS 断言：克制深色磨砂 Toast（不再使用刺眼 var(--danger) 实心红）+ @media (max-width: 440px) 实例双行排版
  const toastCssBlock = css.slice(css.indexOf('/* ===== Toast 轻提示 ===== */'), css.indexOf('@keyframes spin'))
  assert.ok(toastCssBlock.includes('background: rgba(20, 25, 36, 0.92);'))
  assert.ok(toastCssBlock.includes('html[data-color-scheme="dark"] .toast'))
  assert.ok(toastCssBlock.includes('background: rgba(38, 45, 62, 0.95);'))
  assert.ok(toastCssBlock.includes('color: #f8fafc;'))
  assert.ok(toastCssBlock.includes('backdrop-filter: blur(12px);'))
  assert.ok(toastCssBlock.includes('border-radius: 12px;'))
  assert.ok(toastCssBlock.includes('max-width: min(340px, calc(100vw - 32px));'))
  assert.ok(toastCssBlock.includes('.toast::before'))
  assert.ok(toastCssBlock.includes('background: #22c55e;'))
  assert.ok(toastCssBlock.includes('border-color: rgba(244, 63, 94, 0.38);'))
  assert.ok(toastCssBlock.includes('.toast.error::before'))
  assert.ok(toastCssBlock.includes('background: #fb7185;'))
  const toastErrorRule = toastCssBlock.slice(
    toastCssBlock.indexOf('.toast.error {'),
    toastCssBlock.indexOf('}', toastCssBlock.indexOf('.toast.error {')) + 1
  )
  assert.equal(toastErrorRule.includes('background: var(--danger)'), false, '.toast.error 严禁使用高饱和实心 var(--danger) 背景')

  const narrowMediaIdx = css.indexOf('@media (max-width: 440px)')
  assert.ok(narrowMediaIdx > 0, 'style.css 必须包含 @media (max-width: 440px) 窄屏媒体查询')
  const narrowBlock = css.slice(narrowMediaIdx, css.indexOf('@media (prefers-reduced-motion: reduce)'))
  assert.ok(narrowBlock.includes('.instance-card'))
  assert.ok(narrowBlock.includes('flex-direction: column;'))
  assert.ok(narrowBlock.includes('align-items: stretch;'))
  assert.ok(narrowBlock.includes('.instance-actions'))
  assert.ok(narrowBlock.includes('justify-content: flex-end;'))
  assert.ok(narrowBlock.includes('#launchesList .list-row'))
})

test('Wave 17：自定义主题实例选择器底部抽屉、滑块动效、硬件返回优先关闭与降级无障碍完整落位', async () => {
  const html = readFileSync(new URL('../src/public/mobile/index.html', import.meta.url), 'utf8')
  const css = readFileSync(new URL('../src/public/mobile/style.css', import.meta.url), 'utf8')
  const appJs = readFileSync(new URL('../src/public/mobile/app.js', import.meta.url), 'utf8')

  // 1. HTML 结构：自定义实例触发器、隐藏同步 select、底部抽屉与双滑动胶囊
  for (const id of [
    'manageProfileTrigger',
    'manageProfileDot',
    'manageProfileName',
    'manageProfileMeta',
    'manageProfileSelect',
    'instancePickerSheet',
    'instancePickerTitle',
    'instancePickerCount',
    'instancePickerCloseBtn',
    'instancePickerList',
    'tabBarPill',
    'manageSubnavPill',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `index.html 必须包含 #${id}`)
  }
  assert.ok(html.includes('class="sr-only-select"'))
  assert.ok(html.includes('role="listbox"'))
  assert.equal(html.includes('配置集'), false)

  // 2. 双语新文案对齐
  assert.equal(translate('zh', 'selectInstanceTitle'), '选择实例')
  assert.equal(translate('en', 'selectInstanceTitle'), 'Select Instance')
  assert.equal(translate('zh', 'closeLabel'), '关闭')
  assert.equal(translate('en', 'closeLabel'), 'Close')
  assert.deepEqual(MANAGE_SUBTAB_ORDER, ['plugins', 'mcp', 'skills', 'versions', 'sync'])

  // 3. formatInstanceTriggerSummary 纯函数校验
  const tZh = (k, v) => translate('zh', k, v)
  const sampleState = {
    activeInstanceKey: '0.2.3-alpha.3@web',
    instances: [
      { key: '0.2.3-alpha.3@web', version: '0.2.3-alpha.3', profile: 'web', name: 'DSH-X', status: 'running', ready: true, active: true },
    ],
    launches: [
      { id: 'default', name: 'DSH-X', version: '0.2.3-alpha.3', profile: 'web', autoLaunch: true, runningKey: '0.2.3-alpha.3@web' },
      { id: 'dsbot', name: 'ds-bot', version: 'auto', profile: 'dsbot', autoLaunch: false, runningKey: '' },
      { id: 'work', name: 'Work', version: '0.2.1', profile: 'work', autoLaunch: false, runningKey: '' },
    ],
  }
  assert.deepEqual(formatInstanceTriggerSummary('web', sampleState, tZh), {
    name: 'DSH-X',
    metaText: 'web · 0.2.3-alpha.3 · 运行中',
    statusKind: 'running',
    versionText: '0.2.3-alpha.3',
    statusText: '运行中',
    profile: 'web',
  })
  assert.deepEqual(formatInstanceTriggerSummary('dsbot', sampleState, tZh), {
    name: 'ds-bot',
    metaText: 'dsbot · 未运行',
    statusKind: 'stopped',
    versionText: '',
    statusText: '未运行',
    profile: 'dsbot',
  })
  assert.deepEqual(formatInstanceTriggerSummary('sandbox', sampleState, tZh), {
    name: 'sandbox',
    metaText: '未运行',
    statusKind: 'stopped',
    versionText: '',
    statusText: '未运行',
    profile: 'sandbox',
  })

  // 4. createManageController 自定义触发器渲染、打开底部抽屉、点击切换实例、滑动子导航与轮询防重播
  const makeNode = (tag, attrs = {}, children = []) => {
    const listeners = new Map()
    const classes = new Set(String(attrs.class || '').split(/\s+/).filter(Boolean))
    const styles = new Map()
    const node = {
      tag,
      id: attrs.id || '',
      value: attrs.value ?? '',
      textContent: attrs.text ?? '',
      hidden: Boolean(attrs.hidden),
      disabled: Boolean(attrs.disabled),
      dataset: { ...(attrs.dataset || {}) },
      children: [],
      attrs: { ...attrs },
      get className() {
        return [...classes].join(' ')
      },
      set className(val) {
        classes.clear()
        for (const c of String(val || '').split(/\s+/).filter(Boolean)) classes.add(c)
      },
      classList: {
        add(...list) { for (const c of list) classes.add(c) },
        remove(...list) { for (const c of list) classes.delete(c) },
        contains(c) { return classes.has(c) },
      },
      style: {
        setProperty(k, v) { styles.set(k, String(v)) },
        getPropertyValue(k) { return styles.get(k) || '' },
      },
      setAttribute(k, v) { this.attrs[k] = String(v) },
      getAttribute(k) { return this.attrs[k] ?? null },
      addEventListener(type, fn) { listeners.set(type, fn) },
      dispatch(type) { listeners.get(type)?.() },
      click() { attrs.onClick?.() },
      appendChild(c) { this.children.push(c) },
      replaceChildren(...nodes) { this.children = nodes.filter(Boolean) },
    }
    for (const c of children) if (c) node.children.push(c)
    return node
  }
  const collectText = (node) => {
    if (!node || typeof node !== 'object') return ''
    return [node.textContent || '', ...(node.children || []).map(collectText)].filter(Boolean).join(' ')
  }

  const manageSubNav = makeNode('div', { id: 'manageSubNav' })
  const manageProfileBar = makeNode('div', { id: 'manageProfileBar' })
  const manageProfileTrigger = makeNode('button', { id: 'manageProfileTrigger', 'aria-expanded': 'false' })
  const manageProfileDot = makeNode('span', { id: 'manageProfileDot', class: 'picker-status-dot' })
  const manageProfileName = makeNode('span', { id: 'manageProfileName' })
  const manageProfileMeta = makeNode('span', { id: 'manageProfileMeta' })
  const manageProfileSelect = makeNode('select', { id: 'manageProfileSelect' })
  const manageContent = makeNode('div', { id: 'manageContent' })
  const instancePickerSheet = makeNode('div', { id: 'instancePickerSheet', hidden: true })
  const instancePickerCount = makeNode('span', { id: 'instancePickerCount' })
  const instancePickerList = makeNode('div', { id: 'instancePickerList' })

  const state = {
    authenticated: true,
    sessionGen: 1,
    activeInstanceKey: sampleState.activeInstanceKey,
    instances: sampleState.instances,
    launches: sampleState.launches,
    pendingStartIds: new Set(),
    pendingStopKeys: new Set(),
    pendingRestartKeys: new Set(),
    manage: {
      subTab: 'plugins',
      profile: '',
      profiles: [],
      filter: '',
      legacyUnsupported: false,
      loading: false,
      error: '',
      versions: null,
      versionsChecking: false,
      versionsBusy: false,
      plugins: null,
      pluginsUpdating: false,
      mcp: null,
      mcpProbes: {},
      mcpProbingAll: false,
      mcpProbingNames: new Set(),
      skills: null,
      sync: null,
      syncBusy: false,
    },
  }

  const ctrl = createManageController({
    state,
    el: {
      manageSubNav,
      manageProfileBar,
      manageProfileTrigger,
      manageProfileDot,
      manageProfileName,
      manageProfileMeta,
      manageProfileSelect,
      manageContent,
      instancePickerSheet,
      instancePickerCount,
      instancePickerList,
    },
    t: tZh,
    apiFetch: async (path) => {
      if (path.startsWith('/_dshx/api/plugins')) {
        return { ok: true, profile: state.manage.profile || 'web', profiles: ['web', 'dsbot', 'work'], plugins: [] }
      }
      if (path.startsWith('/_dshx/api/mcp')) {
        return { ok: true, profile: state.manage.profile || 'web', profiles: ['web', 'dsbot', 'work'], servers: [] }
      }
      if (path.startsWith('/_dshx/api/sync')) {
        return { ok: true, configured: false, running: false }
      }
      return { ok: true, profile: state.manage.profile || 'web', profiles: ['web', 'dsbot', 'work'] }
    },
    isGenuineDshxUnauthorized: () => false,
    askConfirm: async () => true,
    showToast: () => {},
    createEl: makeNode,
    createSvgIcon: () => makeNode('svg'),
    formatRelativeDuration: () => '刚刚',
    compareSemver: () => 0,
    loadInstances: async () => {},
  })

  await ctrl.loadPlugins()
  assert.equal(state.manage.profile, 'web')
  assert.equal(manageProfileName.textContent, 'DSH-X')
  assert.equal(manageProfileMeta.textContent, 'web · 0.2.3-alpha.3 · 运行中')
  assert.equal(manageProfileDot.classList.contains('is-running'), true)
  assert.equal(manageProfileSelect.value, 'web')
  assert.equal(manageSubNav.style.getPropertyValue('--active-subtab-idx'), '0')

  // 打开自定义底部抽屉：展示 3 个实例选项，web 选中
  ctrl.openInstancePicker()
  assert.equal(instancePickerSheet.hidden, false)
  assert.equal(ctrl.isPickerOpen(), true)
  assert.equal(manageProfileTrigger.getAttribute('aria-expanded'), 'true')
  assert.equal(instancePickerCount.textContent, '3')
  assert.equal(instancePickerList.children.length, 3)
  assert.equal(instancePickerList.children[0].getAttribute('role'), 'option')
  assert.equal(instancePickerList.children[0].getAttribute('aria-selected'), 'true')
  assert.equal(instancePickerList.children[2].getAttribute('aria-selected'), 'false')
  assert.ok(collectText(instancePickerList.children[0]).includes('DSH-X'))
  assert.ok(collectText(instancePickerList.children[0]).includes('0.2.3-alpha.3'))
  assert.ok(collectText(instancePickerList.children[2]).includes('Work'))

  // 点击第 3 个选项 work：同步 state.manage.profile 与隐藏 select、更新触发器文本与状态点、平滑关闭抽屉
  manageContent.classList.remove('is-entering')
  instancePickerList.children[2].click()
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(state.manage.profile, 'work')
  assert.equal(manageProfileSelect.value, 'work')
  assert.equal(manageProfileName.textContent, 'Work')
  assert.equal(manageProfileMeta.textContent, 'work · 0.2.1 · 未运行')
  assert.equal(manageProfileDot.classList.contains('is-running'), false)
  assert.equal(instancePickerSheet.hidden, true)
  assert.equal(ctrl.isPickerOpen(), false)
  assert.equal(manageProfileTrigger.getAttribute('aria-expanded'), 'false')
  assert.equal(manageContent.classList.contains('is-entering'), true, '切换实例后应触发 #manageContent 入场动效')

  // 后台静默轮询刷新不得重复触发 #manageContent 入场动效
  manageContent.classList.remove('is-entering')
  await ctrl.loadPlugins({ silent: true })
  assert.equal(manageContent.classList.contains('is-entering'), false, '后台静默刷新绝不得重播入场动效')

  // 切换子页签更新滑动胶囊索引，切到 sync 自动隐藏/关闭实例选择器
  ctrl.switchSubTab('mcp')
  assert.equal(manageSubNav.style.getPropertyValue('--active-subtab-idx'), '1')
  ctrl.openInstancePicker()
  assert.equal(instancePickerSheet.hidden, false)
  ctrl.switchSubTab('sync')
  assert.equal(manageSubNav.style.getPropertyValue('--active-subtab-idx'), '4')
  assert.equal(manageProfileBar.hidden, true)
  assert.equal(instancePickerSheet.hidden, true)

  // 5. Android 硬件返回键（handleNativeBackPress）优先关闭 #instancePickerSheet，而非切 Tab 或最小化
  const backFnCode = appJs.slice(appJs.indexOf('function handleNativeBackPress'), appJs.indexOf('function bindEvents'))
  assert.ok(
    backFnCode.indexOf('closeInstancePicker()') > 0 &&
    backFnCode.indexOf('closeInstancePicker()') < backFnCode.indexOf('closeConfirm(false)'),
    'handleNativeBackPress 必须最先检查并关闭 #instancePickerSheet'
  )
  let pickerOpen = true
  const switchedTabs = []
  let minimized = 0
  const backSandbox = {
    BACK_EXIT_WINDOW_MS: 2000,
    state: { authenticated: true, activeTab: 'manage', pairModalOpen: false, lastBackPressAt: 0 },
    el: {
      confirmDialog: { hidden: true },
      inputDialog: { hidden: true },
      launchDialog: { hidden: true },
      pwaGuideDialog: { hidden: true },
      pairView: { hidden: true },
    },
    isInstancePickerOpen: () => pickerOpen,
    closeInstancePicker: () => { pickerOpen = false },
    closeConfirm: () => {},
    closeInputDialog: () => {},
    closeLaunchDialog: () => {},
    closePwaGuideDialog: () => {},
    hidePairView: () => {},
    switchTab: (tab) => {
      switchedTabs.push(tab)
      backSandbox.state.activeTab = tab
    },
    getNativeBridge: () => ({ minimizeApp: () => { minimized += 1 } }),
    showToast: () => {},
    t: tZh,
  }
  vm.runInNewContext(backFnCode, backSandbox)

  backSandbox.handleNativeBackPress()
  assert.equal(pickerOpen, false, '第一次按返回键必须先关闭实例底部抽屉')
  assert.deepEqual(switchedTabs, [], '关闭抽屉时不得同时切换 Tab')
  assert.equal(minimized, 0)

  backSandbox.handleNativeBackPress()
  assert.deepEqual(switchedTabs, ['instances'], '抽屉关闭后再按返回键才切回首页 Tab')
  assert.equal(minimized, 0)

  // 校验 Escape 键与滑动 Tab 胶囊接线
  const keydownBlock = appJs.slice(appJs.indexOf("document.addEventListener('keydown'"), appJs.indexOf("window.addEventListener('beforeinstallprompt'"))
  assert.ok(keydownBlock.includes('if (isInstancePickerOpen()) closeInstancePicker()'))
  assert.ok(appJs.includes("setProperty('--active-tab-idx'"))
  assert.ok(appJs.includes("setProperty('--active-subtab-idx'"))
  assert.ok(appJs.includes("classList.add('is-entering')"))

  // 6. CSS 动效令牌、自定义下拉美化、底部抽屉、双滑动胶囊与 prefers-reduced-motion 降级
  assert.ok(css.includes('--ease-out: cubic-bezier(0.22, 1, 0.36, 1);'))
  assert.ok(css.includes('--ease-spring: cubic-bezier(0.34, 1.45, 0.64, 1);'))
  assert.ok(css.includes('.sr-only-select'))
  assert.ok(css.includes('.instance-picker-trigger'))
  assert.ok(css.includes('.picker-chevron'))
  assert.ok(css.includes('.sheet-backdrop'))
  assert.ok(css.includes('.sheet-panel'))
  assert.ok(css.includes('.instance-picker-option'))
  assert.ok(css.includes('transform: translateX(calc(var(--active-tab-idx, 0) * 100%));'))
  assert.ok(css.includes('transform: translateX(calc(var(--active-subtab-idx, 0) * 100%));'))
  assert.ok(css.includes('@keyframes panelEnter'))
  assert.ok(css.includes('@keyframes contentEnter'))
  assert.ok(css.includes('@keyframes dialogCardIn'))
  assert.ok(css.includes('@keyframes sheetSlideUp'))
  assert.ok(css.includes('@keyframes sheetSlideDown'))
  assert.ok(css.includes('220ms var(--ease-spring)'))
  assert.ok(css.includes('.select-input {\n  appearance: none;') || css.includes('.select-input {\r\n  appearance: none;'))

  const reducedMotionBlock = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce)'))
  for (const selector of [
    '.tab-panel.is-entering',
    '.manage-content.is-entering',
    '.dialog-backdrop',
    '.dialog-card',
    '.sheet-backdrop',
    '.sheet-panel',
  ]) {
    assert.ok(reducedMotionBlock.includes(selector), `prefers-reduced-motion 必须禁用 ${selector} 动效`)
  }
})

test('远程访问桌面端/手机端自适应布局：路由判定、Frame-0 零闪烁水合、切换控件与独立桌面样式', () => {
  const html = readFileSync(new URL('../src/public/mobile/index.html', import.meta.url), 'utf8')
  const css = readFileSync(new URL('../src/public/mobile/style.css', import.meta.url), 'utf8')
  const appJs = readFileSync(new URL('../src/public/mobile/app.js', import.meta.url), 'utf8')

  // 1. 纯函数布局模式规范化与自动判定
  assert.deepEqual(LAYOUT_MODES, ['auto', 'desktop', 'mobile'])
  assert.equal(normalizeLayoutMode('DESKTOP'), 'desktop')
  assert.equal(normalizeLayoutMode('mobile'), 'mobile')
  assert.equal(normalizeLayoutMode('invalid'), 'auto')

  // 电脑端宽屏浏览器自动进入 desktop 布局
  assert.equal(
    resolveEffectiveLayout('auto', {
      isNative: false,
      width: 1440,
      height: 900,
      coarsePointer: false,
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0.0.0',
    }),
    'desktop'
  )
  // 电脑端窄窗口自动回落 mobile 布局
  assert.equal(
    resolveEffectiveLayout('auto', {
      isNative: false,
      width: 640,
      height: 800,
      coarsePointer: false,
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0.0.0',
    }),
    'mobile'
  )
  // 手机竖屏 / 横屏（即使宽 >= 900）保持 mobile 布局
  assert.equal(
    resolveEffectiveLayout('auto', {
      isNative: false,
      width: 390,
      height: 844,
      coarsePointer: true,
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) Mobile Safari/604.1',
    }),
    'mobile'
  )
  assert.equal(
    resolveEffectiveLayout('auto', {
      isNative: false,
      width: 932,
      height: 430,
      coarsePointer: true,
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) Mobile Safari/604.1',
    }),
    'mobile'
  )
  // 原生移动 App 自动模式固定 mobile
  assert.equal(
    resolveEffectiveLayout('auto', { isNative: true, width: 1200, height: 800 }),
    'mobile'
  )
  // 手动覆盖模式优先于自动检测
  assert.equal(resolveEffectiveLayout('desktop', { width: 420, height: 800 }), 'desktop')
  assert.equal(resolveEffectiveLayout('mobile', { width: 1920, height: 1080 }), 'mobile')

  // 2. Frame-0 <head> 脚本同步写入 data-layout 与 data-layout-mode（无闪烁）
  const [themeScript] = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1])
  const runHeadLayout = ({ ls = {}, width = 1440, height = 900, ua = 'Windows NT 10.0 Chrome', isNative = false } = {}) => {
    const docEl = { dataset: {}, style: {} }
    const sandbox = {
      navigator: { userAgent: ua },
      localStorage: {
        getItem: (k) => (Object.prototype.hasOwnProperty.call(ls, k) ? ls[k] : null),
      },
      document: {
        documentElement: docEl,
        getElementById: () => ({ setAttribute() {} }),
      },
      window: {
        innerWidth: width,
        innerHeight: height,
        matchMedia: () => ({ matches: false }),
        Capacitor: isNative ? { isNativePlatform: () => true } : undefined,
      },
    }
    sandbox.globalThis = sandbox
    vm.runInNewContext(themeScript, sandbox)
    return docEl.dataset
  }

  assert.equal(runHeadLayout({ width: 1440, height: 900 }).layout, 'desktop')
  assert.equal(runHeadLayout({ width: 1440, height: 900 }).layoutMode, 'auto')
  assert.equal(runHeadLayout({ width: 390, height: 844 }).layout, 'mobile')
  assert.equal(runHeadLayout({ width: 1440, height: 900, ls: { dshx_mobile_layout: 'mobile' } }).layout, 'mobile')
  assert.equal(runHeadLayout({ width: 400, height: 800, ls: { dshx_mobile_layout: 'desktop' } }).layout, 'desktop')
  assert.equal(runHeadLayout({ width: 1200, height: 800, isNative: true }).layout, 'mobile')

  // 3. HTML / JS / CSS 接线完整性
  assert.ok(html.includes('<title>DSH-X</title>'))
  assert.ok(html.includes('id="layoutToggleBtn"'))
  assert.ok(html.includes('id="layoutModeRow"'))
  assert.ok(html.includes('data-layout-opt="auto"'))
  assert.ok(html.includes('data-layout-opt="desktop"'))
  assert.ok(html.includes('data-layout-opt="mobile"'))
  assert.ok(html.includes('class="desktop-pane-head"'))
  assert.ok(html.includes('class="sidebar-section-label"'))
  assert.ok(appJs.includes("layoutMode: 'dshx_mobile_layout'"))
  assert.ok(appJs.includes('applyLayoutMode('))
  assert.ok(css.includes('html[data-layout="desktop"] #consoleShell'))
  assert.ok(css.includes('html[data-layout="desktop"] .tab-bar'))
  assert.ok(css.includes('transform: translateY(calc(var(--active-tab-idx, 0) * 100%));'))
  assert.ok(css.includes('html[data-layout="desktop"] #runningList'))
  assert.ok(css.includes('html[data-layout="desktop"] #launchesList'))
  assert.ok(css.includes('#runningList:has(> .instance-card:only-child) > .instance-card'))
  assert.ok(css.includes('#launchesList:has(> .list-row:only-child) > .list-row'))
  assert.ok(css.includes('html[data-layout="desktop"] .manage-section-head'))
  assert.ok(css.includes('html[data-layout="desktop"] .sheet-backdrop'))

  // 4. PWA 图标拆分：any 用带透明圆角的 192/512 RGBA PNG（独立新路径穿透 CDN 旧缓存），maskable 与 apple-touch-icon 用满幅方图
  const manifest = JSON.parse(readFileSync(new URL('../src/public/mobile/manifest.json', import.meta.url), 'utf8'))
  const anyIcon512 = manifest.icons.find((i) => i.purpose === 'any' && i.sizes === '512x512')
  const anyIcon192 = manifest.icons.find((i) => i.purpose === 'any' && i.sizes === '192x192')
  const maskableIcon = manifest.icons.find((i) => i.purpose === 'maskable')
  assert.equal(anyIcon512?.src, '/_dshx/m/icon-rounded-512.png')
  assert.equal(anyIcon192?.src, '/_dshx/m/icon-rounded-192.png')
  assert.equal(maskableIcon?.src, '/_dshx/m/icon-maskable.png')
  assert.ok(html.includes('rel="apple-touch-icon" href="/_dshx/m/icon-maskable.png"'))
  const roundedPng = readFileSync(new URL('../src/public/mobile/icon.png', import.meta.url))
  assert.equal(roundedPng.readUInt32BE(16), 512, 'mobile/icon.png 宽度应为 512')
  assert.equal(roundedPng.readUInt32BE(20), 512, 'mobile/icon.png 高度应为 512')
  assert.equal(roundedPng[25], 6, 'mobile/icon.png 必须为带透明圆角通道的 RGBA (colorType=6) PNG')
  const roundedPng192 = readFileSync(new URL('../src/public/mobile/icon-192.png', import.meta.url))
  assert.equal(roundedPng192.readUInt32BE(16), 192, 'mobile/icon-192.png 宽度应为 192')
  assert.equal(roundedPng192.readUInt32BE(20), 192, 'mobile/icon-192.png 高度应为 192')
  assert.equal(roundedPng192[25], 6, 'mobile/icon-192.png 必须为带透明圆角通道的 RGBA (colorType=6) PNG')
})

test('电脑端远程访问：新开标签页进入实例且不挂载悬浮返回胶囊；手机端照常挂载', () => {
  const pillCode = readFileSync(new URL('../src/public/mobile/pill.js', import.meta.url), 'utf8')
  const appJs = readFileSync(new URL('../src/public/mobile/app.js', import.meta.url), 'utf8')

  function runPill({ width, height, ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', layout = '' }) {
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

  // 1. 电脑与平板宽屏（>=768px）：不挂载悬浮返回胶囊，自动走桌面/平板自适应体验
  assert.equal(runPill({ width: 1440, height: 900 }).appended.length, 0, '电脑宽屏不挂载悬浮窗')
  assert.equal(runPill({ width: 768, height: 1024 }).appended.length, 0, '平板竖屏(768px)自适应不挂载手机悬浮窗')

  // 2. 手机窄屏：正常挂载悬浮窗、返回链接指向统一原版 /_dshx/app/，拉伸到电脑宽屏时自动隐藏
  const mobileRun = runPill({ width: 390, height: 844, ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)' })
  assert.equal(mobileRun.appended.length, 1, '手机端正常挂载悬浮返回胶囊')
  assert.equal(mobileRun.appended[0].hidden, false)
  assert.ok(pillCode.includes("backLink.href = '/_dshx/app/'"), '返回控制台按钮应指向统一原版 /_dshx/app/')
  assert.ok(pillCode.includes("window.location.pathname.startsWith('/_dshx/app')"), '原版控制台自身不挂载悬浮窗')
  mobileRun.win.innerWidth = 1280
  mobileRun.win.innerHeight = 800
  mobileRun.listeners.get('resize')?.()
  assert.equal(mobileRun.appended[0].hidden, true, '拉伸为桌面宽屏时隐藏悬浮窗')
  assert.equal(mobileRun.appended[0].style.display, 'none')

  // 3. 浏览器配对完成后统一跳转 /_dshx/app/，再次点击同主机配对链接时跳过重复提交一次性码直达控制台
  assert.ok(appJs.includes('function shouldRedirectToUnifiedApp('))
  assert.ok(appJs.includes("window.location.replace('/_dshx/app/')"))
  assert.ok(appJs.includes('if (!isDifferentHost) {'))
  assert.ok(appJs.includes('function shouldOpenInstanceInNewTab()'))
  assert.match(appJs, /shouldOpenInstanceInNewTab\(\)[\s\S]*window\.open\(url, '_blank'\)/)
  assert.match(appJs, /addEventListener\?\.\('controllerchange'[\s\S]*window\.location\.reload\(\)/)
})

test('统一原版桌面 UI：手机/平板/桌面纯响应式自适应、远程专属主机链路切换与原版配对背景', () => {
  const indexHtml = readFileSync(new URL('../src/public/index.html', import.meta.url), 'utf8')
  const launcherCss = readFileSync(new URL('../src/public/launcher.css', import.meta.url), 'utf8')
  const remoteShellJs = readFileSync(new URL('../src/public/remote-shell.js', import.meta.url), 'utf8')
  const mobileHtml = readFileSync(new URL('../src/public/mobile/index.html', import.meta.url), 'utf8')
  const mobileCss = readFileSync(new URL('../src/public/mobile/style.css', import.meta.url), 'utf8')

  // 1. 保持原版极简无底栏画布，同时提供移动 App 返回协同
  assert.equal(indexHtml.includes('id="mobileTabbar"'), false, '保持原版干净画布，不额外挂手机底栏')
  assert.ok(indexHtml.includes('window.__dshxHandleAppBack ='))

  // 2. 壳能力探测与远程专属功能：仅远程打开才挂载 remote-shell.js（多主机切换 / 多链路测速 / PWA 安装），本机桌面零干扰
  assert.ok(indexHtml.includes('id="appShellHostsBtn"'))
  assert.ok(indexHtml.includes('id="remoteHostChip"'))
  assert.ok(indexHtml.includes('id="remoteHostDialog"'))
  assert.ok(indexHtml.includes('id="remoteInstallBtn"'))
  assert.ok(indexHtml.includes('id="remotePwaDialog"'))
  assert.ok(indexHtml.includes('/remote-shell.js'))
  assert.ok(remoteShellJs.includes('dshx_mobile_hosts_v1'))
  assert.ok(remoteShellJs.includes('/_dshx/api/health'))
  assert.ok(remoteShellJs.includes('beforeinstallprompt'))
  assert.ok(remoteShellJs.includes("serviceWorker.register('/_dshx/m/sw.js', { scope: '/_dshx/' })"))
  assert.ok(indexHtml.includes('const isMobileAppShell ='))
  assert.ok(indexHtml.includes('window.DSHXAppShell?.openHosts'))
  assert.ok(launcherCss.includes('.remote-host-chip'))
  assert.ok(launcherCss.includes('overflow-x: auto'))

  // 3. 配对页复用原版视觉背景与磨砂悬浮卡片（并确保 PWA 警示横幅在看板娘上方具备高不透明度实底）
  assert.ok(mobileHtml.includes('class="backdrop dshx-pair-backdrop"'))
  assert.ok(mobileHtml.includes('class="water-surface"'))
  assert.ok(mobileCss.includes('.dshx-pair-backdrop'))
  assert.ok(mobileCss.includes('backdrop-filter: blur(12px)'))
  assert.ok(mobileCss.includes('.pair-view .pwa-banner.warn'))
  assert.ok(mobileCss.includes('.pair-view .pwa-banner-sub'))
  assert.equal(mobileCss.includes('var(--surface)'), false, 'mobile/style.css 令牌为 --card，不能误写未定义的 --surface')
  assert.equal(mobileCss.includes('var(--border-strong)'), false, 'mobile/style.css 令牌为 --line-strong，不能误写未定义的 --border-strong')

  // 4. 同主机跨链路切换（局域网 ↔ 公网隧道）走一次性 #handoff= 交接（fragment 不进日志），新 Origin 自动兑换 Cookie 不落回配对页
  const mobileAppJs = readFileSync(new URL('../src/public/mobile/app.js', import.meta.url), 'utf8')
  assert.ok(remoteShellJs.includes('/_dshx/api/session/handoff'))
  assert.ok(remoteShellJs.includes('#handoff='))
  assert.ok(remoteShellJs.includes("'handoff'"))
  assert.ok(mobileAppJs.includes('/_dshx/api/session/handoff/redeem'))
  assert.ok(mobileAppJs.includes('consumeUrlHandoffTicket'))
  assert.ok(mobileHtml.includes("hashParams.get('handoff')"))

  // 5. 窄屏顶栏不溢出（隐藏小版本号、主机胶囊可收缩、原生 App 顶栏收敛重复退出按钮）与旧版 Android WebView (< 111) color-mix 兼容回退
  assert.ok(launcherCss.includes('.app-ver { display: none; }'))
  assert.ok(launcherCss.includes('@supports (color: color-mix(in srgb, red, blue))'))
  assert.ok(indexHtml.includes('remoteLogoutBtnEl.hidden = isMobileAppShell()'))
  assert.ok(mobileAppJs.includes("switchTab('settings')"))
  assert.ok(mobileAppJs.includes("t('openConsole')"))
})
