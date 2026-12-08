// DSH-X 手机版 PWA 路由、原点规范化、配对参数解析与多链路测速选路（纯原生 ESM）

export const REDIRECT_GUARD_KEY = 'dshx_mobile_route_redirected'
export const PROBE_LAN_TIMEOUT_MS = 1200
export const PROBE_REMOTE_TIMEOUT_MS = 2500
export const PROBE_TIMEOUT_MS = PROBE_REMOTE_TIMEOUT_MS
export const SNAPSHOT_STORAGE_KEY = 'dshx_mobile_snapshot_v1'
export const MAX_SNAPSHOT_HOSTS = 8

const TRANSIENT_HTTP_STATUSES = new Set([502, 503, 504, 520, 522, 524, 530])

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

export function getEndpointTimeouts(origin) {
  let hostname = ''
  const norm = normalizeOrigin(origin)
  if (norm) {
    try {
      hostname = new URL(norm).hostname
    } catch {
      hostname = ''
    }
  } else if (typeof origin === 'string') {
    hostname = origin.trim()
  }
  if (hostname && isPrivateLanHost(hostname)) {
    return {
      probeMs: PROBE_LAN_TIMEOUT_MS,
      connectMs: 1800,
      readMs: 5000,
    }
  }
  return {
    probeMs: PROBE_REMOTE_TIMEOUT_MS,
    connectMs: 4000,
    readMs: 8500,
  }
}

export function isTransientNetworkError(err) {
  if (!err || typeof err !== 'object') return false
  const rawStatus = err.status
  if (rawStatus === undefined || rawStatus === null || rawStatus === '') return true
  const status = Number(rawStatus)
  if (!Number.isFinite(status) || status === 0) return true
  return TRANSIENT_HTTP_STATUSES.has(status)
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

/**
 * 免重扫快速更新主机地址解析：
 * 支持直接粘贴裸地址（如 `https://abc.trycloudflare.com` / `http://192.168.1.20:3790`）
 * 或完整扫码链接（如 `https://abc.trycloudflare.com/_dshx/m/#pair=...&lan=...`），
 * 仅提取干净的 http(s) origin、端点分类与附带的多链路端点。
 */
export function parseQuickEndpointUpdate(rawText) {
  const input = String(rawText || '').trim()
  if (!input) return null

  let candidateUrl = input
  if (!/^https?:\/\//i.test(candidateUrl)) {
    const match = candidateUrl.match(/https?:\/\/[^\s"'<>()]+/i)
    if (!match) return null
    candidateUrl = match[0].replace(/[.,;!?。，；！？\]]+$/, '')
  } else {
    candidateUrl = candidateUrl.replace(/[.,;!?。，；！？\]]+$/, '')
  }

  const origin = normalizeOrigin(candidateUrl)
  if (!origin) return null

  const endpoints = { lan: '', tunnel: '', custom: '' }
  let hostId = ''
  let hostName = ''

  const parsedPair = parsePairingText(candidateUrl)
  if (parsedPair) {
    hostId = parsedPair.hostId || ''
    hostName = parsedPair.hostName || ''
    if (parsedPair.endpoints?.lan) endpoints.lan = parsedPair.endpoints.lan
    if (parsedPair.endpoints?.tunnel) endpoints.tunnel = parsedPair.endpoints.tunnel
    if (parsedPair.endpoints?.custom) endpoints.custom = parsedPair.endpoints.custom
    if (parsedPair.serverUrl) {
      const serverType = classifyEndpointType(parsedPair.serverUrl, endpoints)
      if (!endpoints[serverType]) endpoints[serverType] = parsedPair.serverUrl
    }
  }

  const type = classifyEndpointType(origin, endpoints)
  endpoints[type] = origin

  return {
    origin,
    type,
    endpoints,
    hostId,
    hostName,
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
  const timeoutMs = options.timeoutMs ?? getEndpointTimeouts(candidate?.url).probeMs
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

/**
 * 清理实例/启动项的 target 元信息，仅保留用于展示的白名单字段，避免落盘任何非展示属性。
 */
export function sanitizeSnapshotTarget(target) {
  if (typeof target === 'string') return target.trim()
  if (!target || typeof target !== 'object') return ''
  const out = {}
  for (const field of ['type', 'kind', 'label', 'name', 'host', 'distro']) {
    if (typeof target[field] === 'string' && target[field].trim()) {
      out[field] = target[field].trim()
    }
  }
  return Object.keys(out).length ? out : ''
}

export function sanitizeSnapshotInstance(inst) {
  if (!inst || typeof inst !== 'object') return null
  const key = String(inst.key || '').trim()
  if (!key) return null
  const out = {
    key,
    version: String(inst.version || ''),
    profile: String(inst.profile || ''),
    name: String(inst.name || ''),
    ready: inst.ready !== false,
    active: Boolean(inst.active),
    target: sanitizeSnapshotTarget(inst.target),
  }
  if (typeof inst.startedAt === 'number' && Number.isFinite(inst.startedAt)) {
    out.startedAt = inst.startedAt
  } else if (typeof inst.startedAt === 'string' && inst.startedAt.trim()) {
    out.startedAt = inst.startedAt.trim()
  }
  return out
}

export function sanitizeSnapshotLaunch(launch) {
  if (!launch || typeof launch !== 'object') return null
  const id = String(launch.id || '').trim()
  const version = String(launch.version || '')
  const profile = String(launch.profile || '')
  const name = String(launch.name || '')
  if (!id && !version && !profile && !name) return null
  return {
    id,
    name,
    version,
    profile,
    runningKey: String(launch.runningKey || ''),
    target: sanitizeSnapshotTarget(launch.target),
    ...(launch.autoLaunch !== undefined ? { autoLaunch: Boolean(launch.autoLaunch) } : {}),
  }
}

function readSnapshotMap(storage, key = SNAPSHOT_STORAGE_KEY) {
  if (!storage || typeof storage.getItem !== 'function') return {}
  try {
    const raw = storage.getItem(key)
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return parsed
  } catch {
    return {}
  }
}

function writeSnapshotMap(map, storage, key = SNAPSHOT_STORAGE_KEY) {
  if (!storage || typeof storage.setItem !== 'function') return
  try {
    const keys = Object.keys(map)
    if (!keys.length) {
      if (typeof storage.removeItem === 'function') storage.removeItem(key)
      else storage.setItem(key, '{}')
      return
    }
    storage.setItem(key, JSON.stringify(map))
  } catch {
    // 隐私模式或存储配额不足时静默忽略
  }
}

export function loadHostSnapshot(
  hostId,
  storage = typeof localStorage !== 'undefined' ? localStorage : null,
  key = SNAPSHOT_STORAGE_KEY
) {
  const id = String(hostId || '').trim()
  if (!id) return null
  const map = readSnapshotMap(storage, key)
  const entry = map[id]
  if (!entry || typeof entry !== 'object') return null
  if (!Array.isArray(entry.instances) || !Array.isArray(entry.launches)) return null
  return {
    instances: entry.instances.map(sanitizeSnapshotInstance).filter(Boolean),
    launches: entry.launches.map(sanitizeSnapshotLaunch).filter(Boolean),
    activeInstanceKey: String(entry.activeInstanceKey || ''),
    updatedAt: Number.isFinite(Number(entry.updatedAt)) ? Number(entry.updatedAt) : 0,
  }
}

export function saveHostSnapshot(
  hostId,
  { instances = [], launches = [], activeInstanceKey = '' } = {},
  storage = typeof localStorage !== 'undefined' ? localStorage : null,
  { key = SNAPSHOT_STORAGE_KEY, maxHosts = MAX_SNAPSHOT_HOSTS, nowMs = Date.now() } = {}
) {
  const id = String(hostId || '').trim()
  if (!id) return null
  const map = readSnapshotMap(storage, key)
  const entry = {
    instances: (Array.isArray(instances) ? instances : []).map(sanitizeSnapshotInstance).filter(Boolean),
    launches: (Array.isArray(launches) ? launches : []).map(sanitizeSnapshotLaunch).filter(Boolean),
    activeInstanceKey: String(activeInstanceKey || ''),
    updatedAt: Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now(),
  }
  map[id] = entry

  const ids = Object.keys(map)
  if (ids.length > maxHosts) {
    ids.sort((a, b) => Number(map[b]?.updatedAt || 0) - Number(map[a]?.updatedAt || 0))
    const keep = new Set(ids.slice(0, maxHosts))
    for (const k of ids) {
      if (!keep.has(k)) delete map[k]
    }
  }

  writeSnapshotMap(map, storage, key)
  return entry
}

export function clearHostSnapshot(
  hostId = '',
  storage = typeof localStorage !== 'undefined' ? localStorage : null,
  key = SNAPSHOT_STORAGE_KEY
) {
  if (!storage) return
  const id = String(hostId || '').trim()
  if (!id) {
    try {
      if (typeof storage.removeItem === 'function') storage.removeItem(key)
      else if (typeof storage.setItem === 'function') storage.setItem(key, '{}')
    } catch {
      // 忽略
    }
    return
  }
  const map = readSnapshotMap(storage, key)
  if (!(id in map)) return
  delete map[id]
  writeSnapshotMap(map, storage, key)
}

/**
 * 并发竞速探测多条候选链路并支持快速故障转移：
 * - 任一候选探测完成时立即评估，不必等待死链路的 2.5s 超时；
 * - 若当前链路（isCurrent）尚未成功（或已失败），一旦发现首个健康且 hostId 匹配的备选链路，
 *   立刻触发 onFastFailover(bestCandidate)（最多一次），让调用方马上切链并重拉数据。
 */
export async function raceEndpointProbes(candidates = [], probeFn, options = {}) {
  if (!Array.isArray(candidates) || !candidates.length) return []
  const {
    expectedHostId = '',
    onCurrentOk,
    onCurrentFail,
    onFastFailover,
    isCancelled = () => false,
    hasCurrentSucceeded = () => false,
  } = options

  let currentOk = false
  let failoverFired = false
  const results = new Array(candidates.length)

  const matchesHost = (res) => {
    if (!expectedHostId) return true
    const got = String(res?.data?.hostId || '').trim()
    return !got || got === expectedHostId
  }

  await Promise.all(
    candidates.map(async (candidate, idx) => {
      const res = await probeFn(candidate)
      results[idx] = res
      if (isCancelled()) return

      if (candidate.isCurrent) {
        if (res && res.status === 'ok' && matchesHost(res)) {
          currentOk = true
          if (typeof onCurrentOk === 'function') onCurrentOk(res)
        } else {
          if (typeof onCurrentFail === 'function') onCurrentFail(res)
          if (!failoverFired && !hasCurrentSucceeded()) {
            const healthyAlt = results.find(
              (r) => r && !r.isCurrent && r.status === 'ok' && matchesHost(r)
            )
            if (healthyAlt) {
              failoverFired = true
              if (typeof onFastFailover === 'function') onFastFailover(healthyAlt)
            }
          }
        }
        return
      }

      if (res && res.status === 'ok' && !currentOk && !hasCurrentSucceeded() && !failoverFired && matchesHost(res)) {
        failoverFired = true
        if (typeof onFastFailover === 'function') onFastFailover(res)
      }
    })
  )

  return results.filter(Boolean)
}

/**
 * 安全解析并规范化本地/原生持久化的主机列表 JSON，剔除无效项与非白名单字段（绝不保留任何 token）。
 */
export function parseHostsJson(rawJson) {
  if (!rawJson || typeof rawJson !== 'string') return []
  let arr
  try {
    arr = JSON.parse(rawJson)
  } catch {
    return []
  }
  if (!Array.isArray(arr)) return []
  const seenIds = new Set()
  const out = []
  for (const h of arr) {
    if (!h || typeof h !== 'object' || Array.isArray(h)) continue
    const endpoints = {
      lan: normalizeOrigin(h.endpoints?.lan || ''),
      tunnel: normalizeOrigin(h.endpoints?.tunnel || ''),
      custom: normalizeOrigin(h.endpoints?.custom || ''),
    }
    const activeEndpoint = normalizeOrigin(h.activeEndpoint || '')
    const rawHostId = String(h.hostId || '').trim()
    const hostId = rawHostId || activeEndpoint || endpoints.lan || endpoints.custom || endpoints.tunnel
    if (!hostId || seenIds.has(hostId)) continue
    seenIds.add(hostId)
    out.push({
      hostId,
      hostName: String(h.hostName || '').trim(),
      endpoints,
      activeEndpoint,
    })
  }
  return out
}

/**
 * 从原生 NoticeSyncService 兜底元数据（`{ hostId, hostName, origins }`）重建主机记录，
 * 自动按局域网 / Tailscale 自定义 / 公网隧道归类全部有效地址。
 */
export function buildHostFromFallback(fallbackHost) {
  if (!fallbackHost || typeof fallbackHost !== 'object') return null
  const hostId = String(fallbackHost.hostId || '').trim()
  const rawOrigins = Array.isArray(fallbackHost.origins) ? fallbackHost.origins : []
  const origins = rawOrigins
    .map(normalizeOrigin)
    .filter((u, idx, arr) => u && arr.indexOf(u) === idx)
  if (!hostId || !origins.length) return null

  const endpoints = { lan: '', tunnel: '', custom: '' }
  const isEphemeralUrl = (origin) => {
    try {
      return isEphemeralTunnelHost(new URL(origin).hostname)
    } catch {
      return false
    }
  }

  for (const origin of origins) {
    const type = classifyEndpointType(origin)
    if (!endpoints[type]) {
      endpoints[type] = origin
    } else if (type === 'tunnel' && isEphemeralUrl(origin) && !isEphemeralUrl(endpoints.tunnel) && !endpoints.custom) {
      endpoints.custom = endpoints.tunnel
      endpoints.tunnel = origin
    } else if (!endpoints.custom) {
      endpoints.custom = origin
    }
  }

  return {
    hostId,
    hostName: String(fallbackHost.hostName || '').trim(),
    endpoints,
    activeEndpoint: origins[0],
  }
}

/**
 * 仅在收到 DSH-X 网关真实返回的 JSON 401 鉴权拒绝响应时返回 true，
 * 防止酒店 Wi-Fi 认证页、反代错误页或其他占用旧端口服务返回的非 DSH-X 401 误清本地会话与快照。
 */
export function isGenuineDshxUnauthorized(err) {
  if (!err || Number(err.status) !== 401) return false
  const data = err.data
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false
  return data.ok === false || (typeof data.error === 'string' && data.error.trim().length > 0)
}

// ===== 外观预设（与桌面端 theme.css 6 套色彩主题 × 明暗双模式 + 4 套字体 + 3 档字号密度 1:1 对齐） =====

export const THEME_MODES = ['auto', 'light', 'dark']
export const THEME_PRESETS = ['ocean', 'graphite', 'sakura', 'forest', 'amber', 'violet']
export const FONT_PRESETS = ['system', 'editorial', 'rounded', 'mono']
export const FONT_SCALES = ['compact', 'default', 'comfortable']
export const LAYOUT_MODES = ['auto', 'desktop', 'mobile']
export const DESKTOP_LAYOUT_MIN_WIDTH = 900
export const DESKTOP_LAYOUT_MIN_HEIGHT = 520

export const THEME_PALETTES = {
  ocean: {
    light: { bg: '#eef3fd', barBg: '#ffffff', accent: '#2f66df' },
    dark: { bg: '#0f1624', barBg: '#172236', accent: '#5b9dff' },
  },
  graphite: {
    light: { bg: '#f3f4f6', barBg: '#ffffff', accent: '#18191e' },
    dark: { bg: '#121316', barBg: '#1c1d22', accent: '#e9eaee' },
  },
  sakura: {
    light: { bg: '#fbf3f5', barBg: '#fffdfe', accent: '#c9466d' },
    dark: { bg: '#1a1218', barBg: '#261b24', accent: '#f07fa1' },
  },
  forest: {
    light: { bg: '#eff6f2', barBg: '#fcfefd', accent: '#1d7f57' },
    dark: { bg: '#0f1915', barBg: '#172720', accent: '#4ad295' },
  },
  amber: {
    light: { bg: '#f8f3ea', barBg: '#fffdf9', accent: '#a65a0e' },
    dark: { bg: '#181410', barBg: '#251e18', accent: '#f0ab4c' },
  },
  violet: {
    light: { bg: '#f3f0fc', barBg: '#fdfcff', accent: '#6d4aff' },
    dark: { bg: '#121020', barBg: '#1d1a33', accent: '#a78bfa' },
  },
}

export function normalizeThemeMode(raw) {
  const v = String(raw || '').trim().toLowerCase()
  if (v === 'light' || v === 'dark') return v
  return 'auto'
}

export function normalizeThemePreset(raw) {
  const v = String(raw || '').trim().toLowerCase()
  return THEME_PRESETS.includes(v) ? v : 'ocean'
}

export function normalizeFontPreset(raw) {
  const v = String(raw || '').trim().toLowerCase()
  return FONT_PRESETS.includes(v) ? v : 'system'
}

export function normalizeFontScale(raw) {
  const v = String(raw || '').trim().toLowerCase()
  return FONT_SCALES.includes(v) ? v : 'default'
}

export function normalizeLayoutMode(raw) {
  const v = String(raw || '').trim().toLowerCase()
  return LAYOUT_MODES.includes(v) ? v : 'auto'
}

/**
 * 按用户偏好与视口/设备环境解析实际展示布局（desktop | mobile）。
 * 自动模式下：原生移动 App 与竖屏/横屏手机保持手机端布局，宽屏电脑浏览器自动切换为 DSH-X 电脑端布局。
 */
export function resolveEffectiveLayout(
  mode,
  {
    isNative = false,
    width = 0,
    height = 0,
    coarsePointer = false,
    userAgent = '',
  } = {}
) {
  const pref = normalizeLayoutMode(mode)
  if (pref === 'desktop' || pref === 'mobile') return pref
  if (isNative) return 'mobile'
  const ua = String(userAgent || '')
  const vw = Number(width || 0)
  const vh = Number(height || 0)
  const isPhoneUa = /iPhone|iPod|Android.*Mobile|Mobile Safari/i.test(ua)
  if (isPhoneUa && (coarsePointer || (vh > 0 && vh < 560))) return 'mobile'
  if (vw >= DESKTOP_LAYOUT_MIN_WIDTH && (vh === 0 || vh >= DESKTOP_LAYOUT_MIN_HEIGHT)) {
    return 'desktop'
  }
  return 'mobile'
}

export function getThemeColors(preset, dark = false) {
  const key = normalizeThemePreset(preset)
  const palette = THEME_PALETTES[key] || THEME_PALETTES.ocean
  return dark ? { ...palette.dark } : { ...palette.light }
}

export function parseAppearanceJson(rawJson) {
  if (!rawJson || typeof rawJson !== 'string') return null
  let parsed
  try {
    parsed = JSON.parse(rawJson)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const out = {}
  if (parsed.theme !== undefined) out.theme = normalizeThemeMode(parsed.theme)
  if (parsed.themePreset !== undefined) out.themePreset = normalizeThemePreset(parsed.themePreset)
  if (parsed.fontPreset !== undefined) out.fontPreset = normalizeFontPreset(parsed.fontPreset)
  if (parsed.fontScale !== undefined) out.fontScale = normalizeFontScale(parsed.fontScale)
  return Object.keys(out).length ? out : null
}

export function filterLogLines(lines = [], query = '') {
  const arr = Array.isArray(lines) ? lines : []
  const q = String(query || '').trim().toLowerCase()
  if (!q) return arr
  return arr.filter((line) => String(line ?? '').toLowerCase().includes(q))
}

const LOG_LINE_ERROR_RE =
  /(?:error|exception|fatal|econnrefused|econnreset|eaddrinuse|\b(?:err|fail|failed|failing|failure|panic|crash|crashed|traceback|unhandled)\b|失败|异常|报错|错误|崩溃)/i
const LOG_LINE_WARN_RE =
  /(?:timeout|timed\s*out|\b(?:warn|warning|warnings|retry|retrying|retries|deprecated)\b|警告|超时|重试)/i
const LOG_LINE_SUCCESS_RE =
  /(?:\b(?:ready|started|listening|succeeded|success|connected|healthy)\b|成功|已就绪|已启动|启动完成)/i

export function classifyLogLine(line) {
  const text = String(line ?? '').trim()
  if (!text) return 'info'
  if (LOG_LINE_ERROR_RE.test(text)) return 'error'
  if (LOG_LINE_WARN_RE.test(text)) return 'warn'
  if (LOG_LINE_SUCCESS_RE.test(text)) return 'success'
  return 'info'
}
