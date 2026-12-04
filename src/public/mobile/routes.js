// DSH-X 手机版 PWA 路由、原点规范化、配对参数解析与多链路测速选路（纯原生 ESM）

export const REDIRECT_GUARD_KEY = 'dshx_mobile_route_redirected'
export const PROBE_TIMEOUT_MS = 2500

export function normalizeOrigin(raw) {
  if (!raw || typeof raw !== 'string') return ''
  const trimmed = raw.trim()
  if (!trimmed) return ''
  try {
    const u = new URL(trimmed)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return ''
    return u.origin
  } catch {
    return ''
  }
}

export function isPrivateLanHost(hostname) {
  const h = (hostname || '').toLowerCase()
  if (!h) return false
  if (h === 'localhost' || h === '::1' || h.endsWith('.local') || h.endsWith('.lan') || h === '[::1]') return true
  const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (!m) return false
  const a = Number(m[1])
  const b = Number(m[2])
  if (a === 10 || a === 127) return true
  if (a === 192 && b === 168) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  return false
}

export function isEphemeralTunnelHost(hostname) {
  return /\.trycloudflare\.com$/i.test(String(hostname || '').toLowerCase())
}

export function isTailscaleHost(hostname) {
  const h = (hostname || '').toLowerCase()
  if (h.endsWith('.ts.net')) return true
  const m = h.match(/^100\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/)
  if (!m) return false
  const b = Number(m[1])
  return b >= 64 && b <= 127
}

export function classifyEndpointType(origin, endpoints = {}) {
  const norm = normalizeOrigin(origin)
  if (!norm) return 'custom'
  if (normalizeOrigin(endpoints.lan) === norm) return 'lan'
  if (normalizeOrigin(endpoints.tunnel) === norm) return 'tunnel'
  if (normalizeOrigin(endpoints.custom) === norm) return 'custom'
  try {
    const { hostname } = new URL(norm)
    if (isPrivateLanHost(hostname)) return 'lan'
    if (isTailscaleHost(hostname)) return 'custom'
    return 'tunnel'
  } catch {
    return 'custom'
  }
}

export function isMixedContentUrl(targetOrigin, currentProtocol = '') {
  const proto = currentProtocol || (typeof window !== 'undefined' ? window.location.protocol : '')
  return proto === 'https:' && String(targetOrigin || '').startsWith('http:')
}

export function decodeBase64UrlJson(input) {
  if (!input || typeof input !== 'string') return null
  const trimmed = input.trim()
  // 先尝试直接当 JSON 解析（兼容未编码的 JSON 字符串）
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try { return JSON.parse(trimmed) } catch { return null }
  }
  if (!/^[A-Za-z0-9_-]+={0,2}$/.test(trimmed)) return null
  try {
    const b64 = trimmed.replace(/-/g, '+').replace(/_/g, '/')
    const pad = b64.length % 4 ? '='.repeat(4 - (b64.length % 4)) : ''
    const bin = atob(b64 + pad)
    const bytes = Uint8Array.from(bin, (ch) => ch.charCodeAt(0))
    const text = new TextDecoder().decode(bytes)
    const parsed = JSON.parse(text)
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

export function parsePairingParams(hashParams, searchParams, fallbackOrigin = '') {
  const getParam = (key) => hashParams.get(key) ?? searchParams.get(key)
  const rawPair = getParam('pair') || getParam('code')
  if (!rawPair) return null

  const result = {
    code: '',
    hostId: '',
    hostName: getParam('hostName') || getParam('host') || '',
    deviceName: getParam('name') || '',
    endpoints: {
      lan: normalizeOrigin(getParam('lan') || ''),
      tunnel: normalizeOrigin(getParam('tunnel') || ''),
      custom: normalizeOrigin(getParam('custom') || ''),
    },
    serverUrl: normalizeOrigin(getParam('server') || fallbackOrigin),
  }

  const decoded = decodeBase64UrlJson(rawPair)
  if (decoded && (decoded.code || decoded.c || decoded.pairCode)) {
    result.code = String(decoded.code || decoded.c || decoded.pairCode || '').trim()
    result.hostId = String(decoded.hostId || decoded.id || '').trim()
    result.hostName = String(decoded.hostName || decoded.name || decoded.n || result.hostName || '').trim()
    const ep = decoded.endpoints || decoded.e || {}
    result.endpoints = {
      lan: normalizeOrigin(ep.lan || decoded.lan || result.endpoints.lan),
      tunnel: normalizeOrigin(ep.tunnel || decoded.tunnel || result.endpoints.tunnel),
      custom: normalizeOrigin(ep.custom || decoded.custom || result.endpoints.custom),
    }
    if (decoded.url || decoded.server) {
      result.serverUrl = normalizeOrigin(decoded.url || decoded.server)
    }
  } else {
    result.code = rawPair.trim()
  }

  return result.code ? result : null
}

export function parsePairingText(rawText) {
  const input = String(rawText || '').trim()
  if (!input) return null

  if (/^https?:\/\//i.test(input)) {
    try {
      const parsed = new URL(input)
      const hashParams = new URLSearchParams(parsed.hash.replace(/^#/, ''))
      const searchParams = new URLSearchParams(parsed.search)
      return parsePairingParams(hashParams, searchParams, parsed.origin)
    } catch {
      return null
    }
  }

  const decoded = decodeBase64UrlJson(input)
  if (decoded && (decoded.code || decoded.c || decoded.pairCode)) {
    const ep = decoded.endpoints || decoded.e || {}
    return {
      code: String(decoded.code || decoded.c || decoded.pairCode || '').trim(),
      hostId: String(decoded.hostId || decoded.id || '').trim(),
      hostName: String(decoded.hostName || decoded.name || decoded.n || '').trim(),
      deviceName: '',
      endpoints: {
        lan: normalizeOrigin(ep.lan || decoded.lan || ''),
        tunnel: normalizeOrigin(ep.tunnel || decoded.tunnel || ''),
        custom: normalizeOrigin(ep.custom || decoded.custom || ''),
      },
      serverUrl: normalizeOrigin(decoded.url || decoded.server || ''),
    }
  }

  return {
    code: input,
    hostId: '',
    hostName: '',
    deviceName: '',
    endpoints: { lan: '', tunnel: '', custom: '' },
    serverUrl: '',
  }
}

export function parseUrlPairing(
  locOrHref = typeof window !== 'undefined' ? window.location : null,
  historyApi = typeof window !== 'undefined' ? window.history : null
) {
  if (!locOrHref) return null
  let href = ''
  let hashStr = ''
  let searchStr = ''
  let shouldStripHistory = false
  if (typeof locOrHref === 'string') {
    let parsedUrl
    try {
      parsedUrl = new URL(locOrHref)
    } catch {
      return null
    }
    href = parsedUrl.href
    hashStr = parsedUrl.hash
    searchStr = parsedUrl.search
    shouldStripHistory = typeof window !== 'undefined' && locOrHref === window.location.href
  } else {
    href = String(locOrHref.href || '')
    hashStr = String(locOrHref.hash || '')
    searchStr = String(locOrHref.search || '')
    shouldStripHistory = Boolean(href)
  }

  // 优先读 URL hash（#pair=... / #code=...），避免跨主机跳转把一次性配对码带进服务端请求日志与 Referer；
  // 同时兼容旧二维码与跳转链路使用的查询参数（?pair=...）
  const hashParams = new URLSearchParams(hashStr.replace(/^#/, ''))
  const searchParams = new URLSearchParams(searchStr)
  const result = parsePairingParams(hashParams, searchParams)
  if (!result) return null

  // 解析完成后立刻从地址栏移除一次性配对码（含 hash 与 query），防止刷新重复提交或留在浏览器历史记录中
  if (shouldStripHistory && historyApi && typeof historyApi.replaceState === 'function' && href) {
    try {
      const cleanUrl = new URL(href)
      const pairKeys = ['pair', 'code', 'name', 'host', 'hostName', 'lan', 'tunnel', 'custom', 'server']
      for (const key of pairKeys) {
        cleanUrl.searchParams.delete(key)
        hashParams.delete(key)
      }
      const restHash = hashParams.toString()
      cleanUrl.hash = restHash ? `#${restHash}` : ''
      historyApi.replaceState(null, '', cleanUrl.pathname + cleanUrl.search + cleanUrl.hash)
    } catch {
      // 忽略 history API 受限场景
    }
  }

  return result
}

export function hostContainsOrigin(host, origin) {
  const norm = normalizeOrigin(origin)
  if (!norm || !host) return false
  return (
    normalizeOrigin(host.activeEndpoint) === norm ||
    normalizeOrigin(host.endpoints?.lan) === norm ||
    normalizeOrigin(host.endpoints?.tunnel) === norm ||
    normalizeOrigin(host.endpoints?.custom) === norm
  )
}

export function upsertSavedHost(
  hosts,
  incoming,
  currentOrigin = typeof window !== 'undefined' ? window.location.origin : ''
) {
  const origin = normalizeOrigin(incoming.origin || currentOrigin)
  const incomingId = String(incoming.hostId || '').trim()
  const nextEndpoints = {
    lan: normalizeOrigin(incoming.endpoints?.lan || ''),
    tunnel: normalizeOrigin(incoming.endpoints?.tunnel || ''),
    custom: normalizeOrigin(incoming.endpoints?.custom || ''),
  }
  const idx = hosts.findIndex((h) => {
    if (incomingId && h.hostId && h.hostId === incomingId) return true
    return origin ? hostContainsOrigin(h, origin) : false
  })

  if (idx >= 0) {
    const prev = hosts[idx]
    const mergedEndpoints = {
      lan: nextEndpoints.lan || prev.endpoints?.lan || '',
      tunnel: nextEndpoints.tunnel || prev.endpoints?.tunnel || '',
      custom: incoming.overwriteCustom
        ? nextEndpoints.custom
        : (nextEndpoints.custom || prev.endpoints?.custom || ''),
    }
    // 将当前访问来源自动补录到对应类型槽位，避免用户从局域网打开时丢掉局域网地址
    if (origin) {
      const curType = classifyEndpointType(origin, mergedEndpoints)
      if (!mergedEndpoints[curType]) mergedEndpoints[curType] = origin
    }

    hosts[idx] = {
      hostId: incomingId || prev.hostId || origin,
      hostName: String(incoming.hostName || prev.hostName || '').trim(),
      endpoints: mergedEndpoints,
      activeEndpoint: origin || prev.activeEndpoint || '',
    }
    return hosts[idx]
  }

  if (origin) {
    const curType = classifyEndpointType(origin, nextEndpoints)
    if (!nextEndpoints[curType]) nextEndpoints[curType] = origin
  }

  const entry = {
    hostId: incomingId || origin,
    hostName: String(incoming.hostName || '').trim(),
    endpoints: nextEndpoints,
    activeEndpoint: origin || nextEndpoints.lan || nextEndpoints.custom || nextEndpoints.tunnel || '',
  }
  hosts.unshift(entry)
  return entry
}

export function buildCandidateEndpoints(
  host,
  currentOrigin = typeof window !== 'undefined' ? window.location.origin : ''
) {
  const origin = normalizeOrigin(currentOrigin)
  const ep = host?.endpoints || {}
  const list = []
  const seen = new Set()

  const add = (raw, explicitType) => {
    const url = normalizeOrigin(raw)
    if (!url || seen.has(url)) return
    seen.add(url)
    list.push({
      url,
      type: explicitType || classifyEndpointType(url, ep),
      isCurrent: Boolean(origin && url === origin),
    })
  }

  add(ep.lan, 'lan')
  add(ep.tunnel, 'tunnel')
  add(ep.custom, 'custom')
  // 确保当前正在访问的入口也在候选列表中
  add(origin, classifyEndpointType(origin, ep))
  return list
}

export function rankProbeResults(results = []) {
  return [...results]
    .filter((r) => r && r.status === 'ok' && Number.isFinite(r.rttMs))
    .sort((a, b) => a.rttMs - b.rttMs)
}

/**
 * 基于探测结果判断智能选路策略：
 * - `offline-fallback`：当前链路不可达但有可用备用链路；
 * - `faster-route`：当前可达但发现显著更快的另一条链路（含从公网隧道切回同网段局域网）；
 * - `none`：保持当前链路不动。
 */
export function selectSmartRoute(results = []) {
  const current = results.find((r) => r && r.isCurrent) || null
  const best = rankProbeResults(results)[0] || null
  if (!current || !best || best.isCurrent) return { kind: 'none', current, best }
  if (current.status !== 'ok') {
    return { kind: 'offline-fallback', current, best }
  }
  const isLanUpgrade = best.type === 'lan' && current.type !== 'lan' && best.rttMs < current.rttMs
  const isMuchFaster = current.rttMs - best.rttMs >= 30 && best.rttMs < current.rttMs * 0.7
  if (isLanUpgrade || isMuchFaster) {
    return { kind: 'faster-route', current, best }
  }
  return { kind: 'none', current, best }
}

export async function probeSingleEndpoint(candidate, options = {}) {
  const timeoutMs = options.timeoutMs ?? PROBE_TIMEOUT_MS
  if (options.nativeBridge) {
    const res = await options.nativeBridge.probeHealth(candidate.url, timeoutMs)
    return {
      ...candidate,
      status: res.status || (res.ok ? 'ok' : 'error'),
      rttMs: res.ok ? res.rttMs : null,
      data: res.ok ? res.data : null,
    }
  }

  const currentProtocol = options.currentProtocol || (typeof window !== 'undefined' ? window.location.protocol : '')
  if (!candidate.isCurrent && isMixedContentUrl(candidate.url, currentProtocol)) {
    return {
      ...candidate,
      status: 'mixed-content',
      rttMs: null,
      data: null,
    }
  }

  const fetchImpl = options.fetchImpl || fetch
  const now = options.now || (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()))
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const startedAt = now()
  try {
    const res = await fetchImpl(`${candidate.url}/_dshx/api/health`, {
      method: 'GET',
      cache: 'no-store',
      mode: candidate.isCurrent ? 'same-origin' : 'cors',
      credentials: 'omit',
      signal: controller.signal,
    })
    const rttMs = Math.max(1, Math.round(now() - startedAt))
    if (!res.ok) {
      return { ...candidate, status: 'error', rttMs: null, data: null }
    }
    const data = await res.json().catch(() => null)
    if (!data || data.ok !== true) {
      return { ...candidate, status: 'error', rttMs: null, data: null }
    }
    return { ...candidate, status: 'ok', rttMs, data }
  } catch (err) {
    const isTimeout = err && err.name === 'AbortError'
    return {
      ...candidate,
      status: isTimeout ? 'timeout' : 'error',
      rttMs: null,
      data: null,
    }
  } finally {
    clearTimeout(timer)
  }
}

export function canAutoRedirectNow(
  targetUrl,
  storage = typeof sessionStorage !== 'undefined' ? sessionStorage : null,
  nowMs = Date.now()
) {
  try {
    const raw = storage?.getItem(REDIRECT_GUARD_KEY)
    if (!raw) return true
    const prev = JSON.parse(raw)
    // 30 秒内不对同一目标重复跳转，避免双链路互相来回重定向形成死循环
    if (nowMs - Number(prev.ts || 0) < 30000) return false
    if (prev.from === targetUrl && nowMs - Number(prev.ts || 0) < 120000) return false
  } catch {
    return true
  }
  return true
}

export function redirectToEndpoint(targetOrigin) {
  const clean = normalizeOrigin(targetOrigin)
  if (!clean || clean === window.location.origin) return
  try {
    sessionStorage.setItem(
      REDIRECT_GUARD_KEY,
      JSON.stringify({ from: window.location.origin, to: clean, ts: Date.now() })
    )
  } catch {
    // 忽略
  }
  window.location.href = `${clean}/_dshx/m/`
}
