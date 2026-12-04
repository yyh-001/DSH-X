// DSH-X 手机版 PWA 主逻辑（纯原生 ESM，零第三方依赖）
// 负责扫码/手工配对、多主机与多链路并发测速选路、实例启停、日志查看与设备管理。

import { detectInitialLang as detectMobileLang, linkTypeLabel as formatLinkTypeLabel, translate } from './i18n.js'
import {
  buildCandidateEndpoints as buildHostCandidates,
  canAutoRedirectNow,
  classifyEndpointType,
  hostContainsOrigin,
  isEphemeralTunnelHost,
  normalizeOrigin,
  parsePairingText,
  parseUrlPairing,
  probeSingleEndpoint as probeRouteEndpoint,
  redirectToEndpoint as navigateToEndpoint,
  selectSmartRoute,
  upsertSavedHost as upsertHostRecord,
} from './routes.js'
import {
  buildHttpsSwitchUrl,
  buildPwaScenarioDescriptor as makePwaScenarioDescriptor,
  detectPwaScenario as resolvePwaScenario,
  findStableHttpsEndpoint as findHostStableHttps,
  isSecurePwaOrigin,
  isStandalonePwa,
  renderPwaBannerSlot as paintPwaBannerSlot,
} from './pwa-guide.js'

const STORAGE = {
  deviceKey: 'dshx_mobile_device_key',
  hosts: 'dshx_mobile_hosts_v1',
  activeHostId: 'dshx_mobile_active_host_id',
  theme: 'dshx_mobile_theme',
  lang: 'dshx_mobile_lang',
  autoSwitch: 'dshx_mobile_auto_switch',
  lastLogKey: 'dshx_mobile_last_log_key',
  pwaDismissed: 'dshx_mobile_pwa_dismissed',
  nativeNotifyPref: 'dshx_mobile_native_notify_pref',
  nativeBgAsked: 'dshx_mobile_native_bg_asked',
  nativeOverlayPending: 'dshx_mobile_native_overlay_pending',
}

const INSTANCES_POLL_MS = 6000
const LOGS_POLL_MS = 2500

// ===== 本地存储与工具函数 =====

function lsGet(key, fallback = '') {
  try {
    const val = localStorage.getItem(key)
    return val === null ? fallback : val
  } catch {
    return fallback
  }
}

function lsSet(key, value) {
  try {
    localStorage.setItem(key, value)
  } catch {
    // 隐私模式或空间不足时静默忽略
  }
}

function detectInitialLang() {
  return detectMobileLang(lsGet(STORAGE.lang))
}

function getOrCreateDeviceKey() {
  let key = lsGet(STORAGE.deviceKey)
  if (key && /^devkey_[a-f0-9]{16,}$/i.test(key)) return key
  const bytes = new Uint8Array(12)
  if (window.crypto && crypto.getRandomValues) {
    crypto.getRandomValues(bytes)
  } else {
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256)
  }
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  key = `devkey_${hex}`
  lsSet(STORAGE.deviceKey, key)
  return key
}

function detectDeviceProfile() {
  const ua = navigator.userAgent || ''
  const isIPad = /iPad/i.test(ua) || (/Macintosh/i.test(ua) && navigator.maxTouchPoints > 1)
  const isIPhone = /iPhone/i.test(ua)
  const isAndroid = /Android/i.test(ua)

  let platform = 'web'
  let osLabel = 'Mobile'
  if (isIPhone) {
    platform = 'ios'
    osLabel = 'iPhone'
  } else if (isIPad) {
    platform = 'ios'
    osLabel = 'iPad'
  } else if (isAndroid) {
    platform = 'android'
    osLabel = 'Android'
  } else if (/Macintosh/i.test(ua)) {
    platform = 'macos'
    osLabel = 'Mac'
  } else if (/Windows/i.test(ua)) {
    platform = 'windows'
    osLabel = 'Windows'
  } else if (/Linux/i.test(ua)) {
    platform = 'linux'
    osLabel = 'Linux'
  }

  let browser = 'Browser'
  if (/EdgA?|EdgiOS/i.test(ua)) browser = 'Edge'
  else if (/CriOS|Chrome/i.test(ua)) browser = 'Chrome'
  else if (/FxiOS|Firefox/i.test(ua)) browser = 'Firefox'
  else if (/Safari/i.test(ua)) browser = 'Safari'

  return {
    platform,
    defaultName: `${osLabel} ${browser}`.trim(),
  }
}

function getNativeBridge() {
  return window.DSHXNative && window.DSHXNative.isNative ? window.DSHXNative : null
}

function isNativeApp() {
  return Boolean(getNativeBridge())
}

function getActiveOrigin() {
  return isNativeApp() ? normalizeOrigin(state.activeOrigin) : normalizeOrigin(window.location.origin)
}

function loadSavedHosts() {
  try {
    const raw = lsGet(STORAGE.hosts, '[]')
    const arr = JSON.parse(raw)
    if (!Array.isArray(arr)) return []
    return arr
      .filter((h) => h && typeof h === 'object')
      .map((h) => ({
        hostId: String(h.hostId || ''),
        hostName: String(h.hostName || ''),
        endpoints: {
          lan: normalizeOrigin(h.endpoints?.lan || ''),
          tunnel: normalizeOrigin(h.endpoints?.tunnel || ''),
          custom: normalizeOrigin(h.endpoints?.custom || ''),
        },
        activeEndpoint: normalizeOrigin(h.activeEndpoint || ''),
      }))
  } catch {
    return []
  }
}

function saveHosts(hosts) {
  lsSet(STORAGE.hosts, JSON.stringify(hosts))
}

function upsertSavedHost(hosts, incoming) {
  return upsertHostRecord(hosts, incoming, getActiveOrigin())
}

// ===== 应用全局状态 =====

const deviceProfile = detectDeviceProfile()

const state = {
  lang: detectInitialLang(),
  theme: (() => {
    const v = lsGet(STORAGE.theme, 'auto')
    return v === 'light' || v === 'dark' ? v : 'auto'
  })(),
  autoSwitch: lsGet(STORAGE.autoSwitch, '0') === '1',
  deviceKey: getOrCreateDeviceKey(),
  hosts: loadSavedHosts(),
  activeHostId: lsGet(STORAGE.activeHostId, ''),
  activeOrigin: '',
  activeToken: '',
  authenticated: false,
  pairModalOpen: false,
  pairingInFlight: false,
  pendingUrlPair: null,
  health: null,
  me: null,
  activeTab: 'instances',
  instances: [],
  launches: [],
  activeInstanceKey: '',
  instancesLoaded: false,
  instancesError: '',
  pendingStartIds: new Set(),
  pendingStopKeys: new Set(),
  selectedLogKey: lsGet(STORAGE.lastLogKey, ''),
  logLines: [],
  logAutoRefresh: true,
  logAutoScroll: true,
  logLoading: false,
  devices: [],
  devicesLoaded: false,
  probeResults: [],
  probing: false,
  bannerDismissedUrl: '',
  deferredInstallPrompt: null,
  pwaInstalled: isStandalonePwa(),
  pwaDismissed: lsGet(STORAGE.pwaDismissed, '0') === '1',
  pwaDialogScenario: '',
  appVersion: '',
  appUpdate: {
    status: 'idle', // idle | checking | available | current | downloading | verifying | error
    latestVersion: '',
    downloadUrl: '',
    expectedSha256: '',
    releaseUrl: '',
    size: 0,
    percent: -1,
    dismissedVersion: '',
    error: '',
  },
  instancesTimer: null,
  logsTimer: null,
  notifyDefaultsApplied: false,
}

// ===== DOM 引用 =====

const el = {
  consoleShell: document.getElementById('consoleShell'),
  hostSelect: document.getElementById('hostSelect'),
  connChip: document.getElementById('connChip'),
  connDot: document.getElementById('connDot'),
  connLabel: document.getElementById('connLabel'),
  connRtt: document.getElementById('connRtt'),
  refreshBtn: document.getElementById('refreshBtn'),
  routeBanner: document.getElementById('routeBanner'),
  routeBannerTitle: document.getElementById('routeBannerTitle'),
  routeBannerSub: document.getElementById('routeBannerSub'),
  routeBannerActions: document.getElementById('routeBannerActions'),
  appUpdateBanner: document.getElementById('appUpdateBanner'),
  appUpdateBannerTitle: document.getElementById('appUpdateBannerTitle'),
  appUpdateBannerSub: document.getElementById('appUpdateBannerSub'),
  appUpdateBannerActions: document.getElementById('appUpdateBannerActions'),
  pwaBanner: document.getElementById('pwaBanner'),
  pwaBannerTitle: document.getElementById('pwaBannerTitle'),
  pwaBannerSub: document.getElementById('pwaBannerSub'),
  pwaBannerActions: document.getElementById('pwaBannerActions'),

  quickSwitchStrip: document.getElementById('quickSwitchStrip'),
  runningCount: document.getElementById('runningCount'),
  runningList: document.getElementById('runningList'),
  launchesSection: document.getElementById('launchesSection'),
  launchesCount: document.getElementById('launchesCount'),
  launchesList: document.getElementById('launchesList'),

  logInstanceSelect: document.getElementById('logInstanceSelect'),
  logRefreshBtn: document.getElementById('logRefreshBtn'),
  logAutoRefreshBtn: document.getElementById('logAutoRefreshBtn'),
  logAutoScrollBtn: document.getElementById('logAutoScrollBtn'),
  logCopyBtn: document.getElementById('logCopyBtn'),
  logMetaKey: document.getElementById('logMetaKey'),
  logMetaLines: document.getElementById('logMetaLines'),
  logOutput: document.getElementById('logOutput'),

  probeRoutesBtn: document.getElementById('probeRoutesBtn'),
  endpointsList: document.getElementById('endpointsList'),
  customEndpointForm: document.getElementById('customEndpointForm'),
  customEndpointInput: document.getElementById('customEndpointInput'),
  autoSwitchToggle: document.getElementById('autoSwitchToggle'),
  devicesCount: document.getElementById('devicesCount'),
  devicesList: document.getElementById('devicesList'),
  addHostBtn: document.getElementById('addHostBtn'),
  hostsList: document.getElementById('hostsList'),
  pwaSettingsRow: document.getElementById('pwaSettingsRow'),
  pwaSettingsDesc: document.getElementById('pwaSettingsDesc'),
  pwaSettingsBtn: document.getElementById('pwaSettingsBtn'),
  nativeUpdateRow: document.getElementById('nativeUpdateRow'),
  nativeUpdateDesc: document.getElementById('nativeUpdateDesc'),
  nativeUpdateBtn: document.getElementById('nativeUpdateBtn'),
  nativeNotifyRow: document.getElementById('nativeNotifyRow'),
  nativeNotifyToggle: document.getElementById('nativeNotifyToggle'),
  nativeNotifyTestBtn: document.getElementById('nativeNotifyTestBtn'),
  nativeBgRow: document.getElementById('nativeBgRow'),
  nativeBgDesc: document.getElementById('nativeBgDesc'),
  nativeBgBtn: document.getElementById('nativeBgBtn'),
  nativePillRow: document.getElementById('nativePillRow'),
  nativePillToggle: document.getElementById('nativePillToggle'),
  unpairSelfBtn: document.getElementById('unpairSelfBtn'),
  appFooterNote: document.getElementById('appFooterNote'),

  pairView: document.getElementById('pairView'),
  pairTopbar: document.getElementById('pairTopbar'),
  pairLangBtn: document.getElementById('pairLangBtn'),
  pairThemeBtn: document.getElementById('pairThemeBtn'),
  pairTitle: document.getElementById('pairTitle'),
  pairSubtitle: document.getElementById('pairSubtitle'),
  pairCloseBtn: document.getElementById('pairCloseBtn'),
  pairAutoNotice: document.getElementById('pairAutoNotice'),
  pairAutoNoticeText: document.getElementById('pairAutoNoticeText'),
  pairScanQrBtn: document.getElementById('pairScanQrBtn'),
  pairManualToggle: document.getElementById('pairManualToggle'),
  pairForm: document.getElementById('pairForm'),
  pairCodeInput: document.getElementById('pairCodeInput'),
  pairDeviceNameInput: document.getElementById('pairDeviceNameInput'),
  pairServerUrlInput: document.getElementById('pairServerUrlInput'),
  pairServerHint: document.getElementById('pairServerHint'),
  pairError: document.getElementById('pairError'),
  pairSubmitBtn: document.getElementById('pairSubmitBtn'),
  pairPwaBanner: document.getElementById('pairPwaBanner'),
  pairPwaTitle: document.getElementById('pairPwaTitle'),
  pairPwaSub: document.getElementById('pairPwaSub'),
  pairPwaActions: document.getElementById('pairPwaActions'),
  pairSavedHostsBox: document.getElementById('pairSavedHostsBox'),
  pairSavedHostsList: document.getElementById('pairSavedHostsList'),

  confirmDialog: document.getElementById('confirmDialog'),
  confirmTitle: document.getElementById('confirmTitle'),
  confirmBody: document.getElementById('confirmBody'),
  confirmCancelBtn: document.getElementById('confirmCancelBtn'),
  confirmOkBtn: document.getElementById('confirmOkBtn'),
  pwaGuideDialog: document.getElementById('pwaGuideDialog'),
  pwaGuideTitle: document.getElementById('pwaGuideTitle'),
  pwaGuideIntro: document.getElementById('pwaGuideIntro'),
  pwaGuideSteps: document.getElementById('pwaGuideSteps'),
  pwaGuideNote: document.getElementById('pwaGuideNote'),
  pwaGuideExtraBtn: document.getElementById('pwaGuideExtraBtn'),
  pwaGuideCloseBtn: document.getElementById('pwaGuideCloseBtn'),
  toastContainer: document.getElementById('toastContainer'),
}

// ===== 国际化与主题 =====

function t(key, vars = {}) {
  return translate(state.lang, key, vars)
}

function linkTypeLabel(type) {
  return formatLinkTypeLabel(state.lang, type)
}

function applyTheme(mode) {
  const normalized = mode === 'light' || mode === 'dark' ? mode : 'auto'
  state.theme = normalized
  lsSet(STORAGE.theme, normalized)
  const dark =
    normalized === 'dark' ||
    (normalized === 'auto' && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches)
  document.documentElement.dataset.theme = normalized
  document.documentElement.dataset.colorScheme = dark ? 'dark' : 'light'
  const meta = document.getElementById('metaThemeColor')
  if (meta) meta.setAttribute('content', dark ? '#0f1014' : '#f4f6fb')
  document.querySelectorAll('[data-theme-opt]').forEach((btn) => {
    btn.setAttribute('aria-pressed', String(btn.dataset.themeOpt === normalized))
  })
  getNativeBridge()?.setStatusBarTheme?.(dark)
}

function applyLanguage(lang) {
  state.lang = lang === 'en' ? 'en' : 'zh'
  lsSet(STORAGE.lang, state.lang)
  document.documentElement.lang = state.lang === 'en' ? 'en' : 'zh-CN'
  document.querySelectorAll('[data-i18n]').forEach((node) => {
    const key = node.dataset.i18n
    if (key) node.textContent = t(key)
  })
  document.querySelectorAll('[data-lang-opt]').forEach((btn) => {
    btn.setAttribute('aria-pressed', String(btn.dataset.langOpt === state.lang))
  })
  el.pairLangBtn.textContent = state.lang === 'zh' ? 'EN' : '中文'
  el.pairCodeInput.placeholder = t('pairCodePlaceholder')
  el.pairServerUrlInput.placeholder = t('serverUrlPlaceholder', {
    origin: getActiveOrigin() || 'http://192.168.1.10:3790',
  })
  updatePairServerHint()
  renderAll()
  if (!el.pwaGuideDialog.hidden) {
    openPwaGuideDialog(state.pwaDialogScenario)
  }
}

// ===== 辅助 UI（Toast、确认弹窗、时间与节点构造） =====

function showToast(message, { error = false, duration = 2600 } = {}) {
  const node = document.createElement('div')
  node.className = error ? 'toast error' : 'toast'
  node.textContent = message
  el.toastContainer.appendChild(node)
  setTimeout(() => {
    node.remove()
  }, duration)
}

let confirmResolver = null

function askConfirm({ title, body, okText, danger = true }) {
  el.confirmTitle.textContent = title
  el.confirmBody.textContent = body
  el.confirmCancelBtn.textContent = t('cancel')
  el.confirmOkBtn.textContent = okText || t('confirm')
  el.confirmOkBtn.className = danger ? 'btn btn-sm btn-danger' : 'btn btn-sm btn-primary'
  el.confirmDialog.hidden = false
  return new Promise((resolve) => {
    confirmResolver = resolve
  })
}

function closeConfirm(result) {
  el.confirmDialog.hidden = true
  if (confirmResolver) {
    const fn = confirmResolver
    confirmResolver = null
    fn(result)
  }
}

function formatRelativeDuration(isoOrMs) {
  if (!isoOrMs) return ''
  const ts = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(isoOrMs)
  if (!Number.isFinite(ts)) return ''
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000))
  if (diffSec < 60) return t('justNow')
  const mins = Math.floor(diffSec / 60)
  if (mins < 60) return t('minutesAgo', { n: mins })
  const hours = Math.floor(mins / 60)
  if (hours < 24) return t('hoursAgo', { n: hours })
  return t('daysAgo', { n: Math.floor(hours / 24) })
}

function formatTargetInfo(target) {
  // 后端 target 可能是字符串 ('local'|'wsl'|'ssh') 或结构化对象 ({ type, label, name })
  let rawType = 'local'
  let extra = ''
  if (typeof target === 'string' && target.trim()) {
    rawType = target.trim().toLowerCase()
  } else if (target && typeof target === 'object') {
    rawType = String(target.type || target.kind || 'local').toLowerCase()
    extra = String(target.label || target.name || target.host || target.distro || '').trim()
  }
  if (rawType.includes('wsl')) {
    return { cls: 'target-wsl', label: extra ? `WSL · ${extra}` : t('targetWsl') }
  }
  if (rawType.includes('ssh') || rawType.includes('remote')) {
    return { cls: 'target-ssh', label: extra ? `SSH · ${extra}` : t('targetSsh') }
  }
  return { cls: 'target-local', label: t('targetLocal') }
}

function createEl(tag, attrs = {}, children = []) {
  const node = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue
    if (k === 'class') node.className = v
    else if (k === 'text') node.textContent = String(v)
    else if (k === 'dataset' && typeof v === 'object') {
      for (const [dk, dv] of Object.entries(v)) node.dataset[dk] = String(dv)
    } else if (k.startsWith('on') && typeof v === 'function') {
      node.addEventListener(k.slice(2).toLowerCase(), v)
    } else {
      node.setAttribute(k, v === true ? '' : String(v))
    }
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue
    node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child)
  }
  return node
}

function createSvgIcon(paths, sizeClass = 'icon-sm') {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('class', `icon ${sizeClass}`)
  for (const d of paths) {
    const p = document.createElementNS(ns, 'path')
    p.setAttribute('d', d)
    svg.appendChild(p)
  }
  return svg
}

// ===== 网络请求层 =====

class ApiError extends Error {
  constructor(message, { status = 0, data = null, retryAfterSec = 0 } = {}) {
    super(message)
    this.status = status
    this.data = data
    this.retryAfterSec = retryAfterSec
  }
}

async function apiFetch(path, { method = 'GET', body, timeoutMs = 10000, skipAuthHandling = false, origin = '', token } = {}) {
  const native = getNativeBridge()
  if (native) {
    const targetOrigin = normalizeOrigin(origin || getActiveOrigin())
    if (!targetOrigin) {
      throw new ApiError(t('pairServerRequired'), { status: 0 })
    }
    const authToken = token !== undefined ? token : state.activeToken
    const res = await native.request(targetOrigin, path, {
      method,
      body,
      token: authToken,
      timeoutMs,
    })
    const status = Number(res?.status || 0)
    const data = res?.data ?? null
    if (status < 200 || status >= 300) {
      if (status === 401 && !skipAuthHandling) {
        handleSessionUnauthorized()
      }
      const msg = (data && (data.error || data.message)) || (status ? `HTTP ${status}` : 'Network error')
      throw new ApiError(msg, { status, data, retryAfterSec: Number(res?.retryAfterSec || 0) })
    }
    return data || {}
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const headers = {}
    let payload
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json'
      payload = JSON.stringify(body)
    }
    const res = await fetch(path, {
      method,
      headers,
      body: payload,
      credentials: 'same-origin',
      cache: 'no-store',
      signal: controller.signal,
    })
    let data = null
    try {
      const text = await res.text()
      if (text) data = JSON.parse(text)
    } catch {
      data = null
    }
    if (!res.ok) {
      let retryAfterSec = 0
      const headerRetry = Number(res.headers.get('Retry-After'))
      if (Number.isFinite(headerRetry) && headerRetry > 0) retryAfterSec = Math.ceil(headerRetry)
      else if (data && Number(data.retryAfterMs) > 0) retryAfterSec = Math.ceil(Number(data.retryAfterMs) / 1000)

      if (res.status === 401 && !skipAuthHandling) {
        handleSessionUnauthorized()
      }
      const msg = (data && (data.error || data.message)) || `HTTP ${res.status}`
      throw new ApiError(msg, { status: res.status, data, retryAfterSec })
    }
    return data || {}
  } finally {
    clearTimeout(timer)
  }
}

function clearMobileApiCache() {
  // 退出或鉴权失效时同时删 CacheStorage 并通知 SW，防止离线回放 /_dshx/api/me 或 instances
  try {
    if (typeof caches !== 'undefined' && typeof caches.delete === 'function') {
      caches.delete('dshx-mobile-api-v1').catch(() => {})
    }
  } catch {
    // 忽略非安全上下文或 CacheStorage 受限场景
  }
  try {
    navigator.serviceWorker?.controller?.postMessage?.({ type: 'CLEAR_API_CACHE' })
  } catch {
    // 忽略 SW 未激活场景
  }
}

function handleSessionUnauthorized() {
  clearMobileApiCache()
  if (!state.authenticated) return
  state.authenticated = false
  state.me = null
  stopPolling()
  showPairView({ modal: false, errorMessage: t('sessionExpired') })
}

// ===== 主机与多链路并发测速选路 =====

function getCurrentHostRecord() {
  const origin = getActiveOrigin()
  const hostId = state.me?.host?.hostId || state.health?.hostId || state.activeHostId || ''
  let host = state.hosts.find((h) => (hostId && h.hostId === hostId) || (origin && hostContainsOrigin(h, origin)))
  if (!host) {
    host = {
      hostId: hostId || origin,
      hostName: state.me?.host?.hostName || state.health?.hostName || t('defaultHostName'),
      endpoints: {
        lan: normalizeOrigin(state.me?.host?.endpoints?.lan || ''),
        tunnel: normalizeOrigin(state.me?.host?.endpoints?.tunnel || state.health?.tunnel?.publicUrl || ''),
        custom: normalizeOrigin(state.me?.host?.endpoints?.custom || ''),
      },
      activeEndpoint: origin,
    }
  }
  return host
}

function buildCandidateEndpoints(host) {
  return buildHostCandidates(host, getActiveOrigin())
}

async function probeSingleEndpoint(candidate) {
  return probeRouteEndpoint(candidate, { nativeBridge: getNativeBridge() })
}

function redirectToEndpoint(targetOrigin) {
  const clean = normalizeOrigin(targetOrigin)
  if (!clean || clean === getActiveOrigin()) return
  if (isNativeApp()) {
    state.activeOrigin = clean
    state.bannerDismissedUrl = ''
    const host = getCurrentHostRecord()
    if (host.hostId) {
      upsertSavedHost(state.hosts, {
        hostId: host.hostId,
        hostName: host.hostName,
        endpoints: host.endpoints,
        origin: clean,
      })
      saveHosts(state.hosts)
    }
    el.routeBanner.hidden = true
    renderAll()
    void syncNativeNotifications()
    showToast(t('routeSwitched', { type: linkTypeLabel(classifyEndpointType(clean, host.endpoints)) }))
    void Promise.all([
      loadInstances({ silent: true }),
      probeHostRoutes({ allowAutoSwitch: false }),
    ])
    return
  }
  navigateToEndpoint(clean)
}

async function probeHostRoutes({ allowAutoSwitch = false, manual = false } = {}) {
  if (state.probing) return state.probeResults
  state.probing = true
  renderConnectionChip()
  renderEndpointsPanel()

  const host = getCurrentHostRecord()
  const candidates = buildCandidateEndpoints(host)
  const results = await Promise.all(candidates.map((candidate) => probeSingleEndpoint(candidate)))

  // 用当前端点的健康检查结果顺手刷新 host 元信息与隧道公网地址
  const curRes = results.find((r) => r.isCurrent)
  if (curRes && curRes.status === 'ok' && curRes.data) {
    state.health = curRes.data
    const discoveredTunnel = normalizeOrigin(curRes.data.tunnel?.publicUrl || '')
    if (discoveredTunnel && state.authenticated) {
      upsertSavedHost(state.hosts, {
        hostId: curRes.data.hostId || host.hostId,
        hostName: curRes.data.hostName || host.hostName,
        endpoints: { tunnel: discoveredTunnel },
      })
      saveHosts(state.hosts)
    }
  }

  state.probeResults = results
  state.probing = false

  renderConnectionChip()
  renderEndpointsPanel()
  evaluateSmartRouteBanner({ allowAutoSwitch })
  renderPwaGuideUI()
  renderFooterNote()

  if (manual) showToast(t('probeDone'))
  return results
}

function evaluateSmartRouteBanner({ allowAutoSwitch = false } = {}) {
  if (!state.authenticated || state.pairModalOpen) {
    el.routeBanner.hidden = true
    return
  }

  const decision = selectSmartRoute(state.probeResults)
  if (decision.kind === 'offline-fallback') {
    const { best } = decision
    if (allowAutoSwitch && canAutoRedirectNow(best.url)) {
      redirectToEndpoint(best.url)
      return
    }
    showRouteBanner({
      warn: true,
      title: t('offlineFallbackTitle'),
      sub: t('offlineFallbackSub', {
        type: linkTypeLabel(best.type),
        rtt: best.rttMs,
        url: best.url,
      }),
      targetUrl: best.url,
      actionLabel: t('switchTo'),
    })
    return
  }

  if (decision.kind === 'faster-route') {
    const { current, best } = decision
    if (allowAutoSwitch && state.autoSwitch && canAutoRedirectNow(best.url)) {
      redirectToEndpoint(best.url)
      return
    }
    if (state.bannerDismissedUrl !== best.url) {
      showRouteBanner({
        warn: false,
        title: t('fasterRouteTitle', { type: linkTypeLabel(best.type) }),
        sub: t('fasterRouteSub', { bestRtt: best.rttMs, curRtt: current.rttMs }),
        targetUrl: best.url,
        actionLabel: t('switchTo'),
      })
      return
    }
  }

  el.routeBanner.hidden = true
}

function showRouteBanner({ warn, title, sub, targetUrl, actionLabel }) {
  el.routeBanner.className = warn ? 'route-banner warn' : 'route-banner'
  el.routeBannerTitle.textContent = title
  el.routeBannerSub.textContent = sub
  const primaryAction = isNativeApp()
    ? createEl('button', {
        type: 'button',
        class: 'btn btn-sm btn-primary',
        text: actionLabel,
        onClick: () => redirectToEndpoint(targetUrl),
      })
    : createEl('a', {
        class: 'btn btn-sm btn-primary',
        href: `${targetUrl}/_dshx/m/`,
        text: actionLabel,
      })
  el.routeBannerActions.replaceChildren(
    primaryAction,
    createEl('button', {
      type: 'button',
      class: 'btn btn-sm btn-ghost',
      text: t('dismiss'),
      onClick: () => {
        state.bannerDismissedUrl = targetUrl
        el.routeBanner.hidden = true
      },
    })
  )
  el.routeBanner.hidden = false
}

// ===== 业务数据加载 =====

async function loadInstances({ silent = false } = {}) {
  if (!state.authenticated) return
  if (!silent && !state.instancesLoaded) {
    renderInstancesLoading()
  }
  try {
    const data = await apiFetch('/_dshx/api/instances')
    state.launches = Array.isArray(data.launches) ? data.launches : []
    state.instances = Array.isArray(data.instances) ? data.instances : []
    state.activeInstanceKey = String(data.activeInstanceKey || '')
    state.instancesLoaded = true
    state.instancesError = ''
    syncLogInstanceSelection()
    renderInstancesTab()
  } catch (err) {
    if (err && err.status === 401) return
    state.instancesError = err?.message || 'Network error'
    state.instancesLoaded = true
    renderInstancesTab()
  }
}

function syncLogInstanceSelection() {
  const keys = state.instances.map((i) => i.key)
  if (state.selectedLogKey && keys.includes(state.selectedLogKey)) {
    renderLogInstanceSelect()
    return
  }
  const preferred =
    (state.activeInstanceKey && keys.includes(state.activeInstanceKey) && state.activeInstanceKey) ||
    keys[0] ||
    ''
  state.selectedLogKey = preferred
  if (preferred) lsSet(STORAGE.lastLogKey, preferred)
  renderLogInstanceSelect()
}

async function loadLogs({ silent = false } = {}) {
  if (!state.authenticated) return
  const key = state.selectedLogKey
  if (!key) {
    state.logLines = []
    renderLogsOutput()
    return
  }
  if (!silent) {
    state.logLoading = true
    el.logRefreshBtn.classList.add('spinning')
  }
  try {
    const data = await apiFetch(`/_dshx/api/logs?key=${encodeURIComponent(key)}&limit=150`)
    const rawLines = Array.isArray(data.lines) ? data.lines : []
    state.logLines = rawLines.map((item) => {
      if (typeof item === 'string') return item
      if (item && typeof item === 'object') {
        const prefix = item.ts ? `[${item.ts}] ` : ''
        return `${prefix}${item.text ?? item.line ?? item.message ?? JSON.stringify(item)}`
      }
      return String(item)
    })
    renderLogsOutput()
  } catch (err) {
    if (err && err.status === 401) return
    if (!silent) showToast(t('actionFailed', { msg: err.message || 'Error' }), { error: true })
  } finally {
    state.logLoading = false
    el.logRefreshBtn.classList.remove('spinning')
  }
}

async function loadDevices() {
  if (!state.authenticated) return
  try {
    const data = await apiFetch('/_dshx/api/devices')
    state.devices = Array.isArray(data.devices) ? data.devices : []
    state.devicesLoaded = true
    renderDevicesList()
  } catch (err) {
    if (err && err.status === 401) return
    showToast(t('actionFailed', { msg: err.message || 'Error' }), { error: true })
  }
}

async function refreshCurrentTab({ manual = false } = {}) {
  if (!state.authenticated) return
  if (manual) el.refreshBtn.classList.add('spinning')
  try {
    const jobs = [loadInstances({ silent: true })]
    if (state.activeTab === 'logs') jobs.push(loadLogs({ silent: !manual }))
    if (state.activeTab === 'settings') jobs.push(loadDevices())
    if (manual) jobs.push(probeHostRoutes({ allowAutoSwitch: false, manual: false }))
    await Promise.all(jobs)
  } finally {
    el.refreshBtn.classList.remove('spinning')
  }
}

function startPolling() {
  stopPolling()
  state.instancesTimer = setInterval(() => {
    if (document.hidden || !state.authenticated) return
    if (state.activeTab === 'instances') loadInstances({ silent: true })
  }, INSTANCES_POLL_MS)

  state.logsTimer = setInterval(() => {
    if (document.hidden || !state.authenticated) return
    if (state.activeTab === 'logs' && state.logAutoRefresh && state.selectedLogKey) {
      loadLogs({ silent: true })
    }
  }, LOGS_POLL_MS)
}

function stopPolling() {
  if (state.instancesTimer) clearInterval(state.instancesTimer)
  if (state.logsTimer) clearInterval(state.logsTimer)
  state.instancesTimer = null
  state.logsTimer = null
}

// ===== 实例操作 =====

async function startLaunch(launch) {
  const idKey = launch.id || `${launch.version}@${launch.profile}`
  if (state.pendingStartIds.has(idKey)) return
  state.pendingStartIds.add(idKey)
  renderInstancesTab()
  try {
    const payload = launch.id
      ? { launchId: launch.id }
      : { version: launch.version, profile: launch.profile }
    await apiFetch('/_dshx/api/instances/start', { method: 'POST', body: payload })
    showToast(t('instanceStarted'))
    await loadInstances({ silent: true })
  } catch (err) {
    if (err && err.status !== 401) {
      showToast(t('actionFailed', { msg: err.message || 'Error' }), { error: true })
    }
  } finally {
    state.pendingStartIds.delete(idKey)
    renderInstancesTab()
  }
}

async function stopInstance(inst) {
  const displayName = `${inst.version || ''} · ${inst.profile || ''}`.replace(/^\s*·\s*|\s*·\s*$/g, '') || inst.key
  const ok = await askConfirm({
    title: t('stopConfirmTitle'),
    body: t('stopConfirmBody', { name: displayName }),
    okText: t('stop'),
    danger: true,
  })
  if (!ok) return

  state.pendingStopKeys.add(inst.key)
  renderInstancesTab()
  try {
    await apiFetch('/_dshx/api/instances/stop', { method: 'POST', body: { key: inst.key } })
    showToast(t('instanceStopped'))
    await loadInstances({ silent: true })
  } catch (err) {
    if (err && err.status !== 401) {
      showToast(t('actionFailed', { msg: err.message || 'Error' }), { error: true })
    }
  } finally {
    state.pendingStopKeys.delete(inst.key)
    renderInstancesTab()
  }
}

// ===== 设备吊销与退出 =====

async function revokeDevice(dev) {
  const isSelf = Boolean(dev.current || (state.me?.device?.deviceId && dev.deviceId === state.me.device.deviceId))
  const ok = await askConfirm({
    title: t('revokeConfirmTitle'),
    body: isSelf
      ? t('revokeSelfConfirmBody')
      : t('revokeConfirmBody', { name: dev.deviceName || dev.deviceId }),
    okText: t('revoke'),
    danger: true,
  })
  if (!ok) return

  try {
    await apiFetch(`/_dshx/api/devices/${encodeURIComponent(dev.deviceId)}`, { method: 'DELETE' })
    showToast(t('deviceRevoked'))
    if (isSelf) {
      if (isNativeApp() && state.activeHostId) {
        await getNativeBridge().configureNotifications?.({ enabled: false }).catch(() => {})
        await getNativeBridge().deleteHostToken(state.activeHostId).catch(() => {})
      }
      clearMobileApiCache()
      state.authenticated = false
      state.me = null
      state.activeToken = ''
      stopPolling()
      showPairView({ modal: false })
      return
    }
    await loadDevices()
  } catch (err) {
    if (err && err.status !== 401) {
      showToast(t('actionFailed', { msg: err.message || 'Error' }), { error: true })
    }
  }
}

async function unpairSelf() {
  const curId = state.me?.device?.deviceId || state.devices.find((d) => d.current)?.deviceId
  if (curId) {
    await revokeDevice({ deviceId: curId, deviceName: state.me?.device?.deviceName || '', current: true })
    return
  }
  if (isNativeApp() && state.activeHostId) {
    await getNativeBridge().configureNotifications?.({ enabled: false }).catch(() => {})
    await getNativeBridge().deleteHostToken(state.activeHostId).catch(() => {})
  }
  clearMobileApiCache()
  state.authenticated = false
  state.me = null
  state.activeToken = ''
  stopPolling()
  showPairView({ modal: false })
}

// ===== 配对视图与提交 =====

function updatePairServerHint() {
  const val = el.pairServerUrlInput.value.trim()
  const targetOrigin = normalizeOrigin(val)
  const curOrigin = getActiveOrigin()
  if (isNativeApp()) {
    const shown = targetOrigin || curOrigin
    el.pairServerHint.textContent = shown ? t('serverUrlHintCurrent', { origin: shown }) : t('pairServerRequired')
    return
  }
  if (targetOrigin && targetOrigin !== curOrigin) {
    el.pairServerHint.textContent = t('serverUrlHintCross')
  } else {
    el.pairServerHint.textContent = t('serverUrlHintCurrent', { origin: curOrigin })
  }
}

function setPairManualExpanded(expanded) {
  el.pairForm.hidden = !expanded
  if (el.pairManualToggle) {
    el.pairManualToggle.setAttribute('aria-expanded', String(expanded))
  }
}

function showPairView({ modal = false, pairPayload = null, errorMessage = '', autoSubmit = false } = {}) {
  state.pairModalOpen = modal
  el.pairView.hidden = false
  el.pairView.classList.toggle('as-modal', modal)
  el.pairTopbar.hidden = modal
  el.pairCloseBtn.hidden = !modal
  const nativeMode = isNativeApp()
  el.pairScanQrBtn.hidden = !nativeMode
  el.consoleShell.hidden = !modal

  el.pairTitle.textContent = modal ? t('pairAddTitle') : t('pairTitle')
  el.pairSubtitle.textContent = t('pairSubtitle')

  const hasAutoPayload = Boolean(pairPayload && pairPayload.code)
  if (hasAutoPayload) {
    el.pairCodeInput.value = pairPayload.code
    el.pairAutoNotice.hidden = false
    el.pairAutoNoticeText.textContent = pairPayload.hostName
      ? t('pairAutoRecognizedHost', { host: pairPayload.hostName })
      : t('pairAutoRecognized')
    if (pairPayload.deviceName) {
      el.pairDeviceNameInput.value = pairPayload.deviceName
    }
    const candidateServer = pairPayload.serverUrl || pairPayload.endpoints?.lan || pairPayload.endpoints?.tunnel || pairPayload.endpoints?.custom || ''
    if (candidateServer && (nativeMode || candidateServer !== getActiveOrigin())) {
      el.pairServerUrlInput.value = candidateServer
    }
  } else {
    if (modal) {
      el.pairCodeInput.value = ''
      el.pairServerUrlInput.value = ''
    }
    el.pairAutoNotice.hidden = true
  }

  if (!el.pairDeviceNameInput.value.trim()) {
    el.pairDeviceNameInput.value = deviceProfile.defaultName
  }

  if (errorMessage) {
    el.pairError.textContent = errorMessage
    el.pairError.hidden = false
  } else {
    el.pairError.hidden = true
    el.pairError.textContent = ''
  }

  // 原生 App 主推扫码配对：自动配对中或待扫码时保持表单折叠；仅手工/失败/缺地址时展开
  if (el.pairManualToggle) {
    el.pairManualToggle.hidden = !nativeMode
  }
  const shouldExpandManual = !nativeMode || (!autoSubmit && (hasAutoPayload || Boolean(errorMessage) || Boolean(el.pairCodeInput.value.trim())))
  setPairManualExpanded(shouldExpandManual)

  updatePairServerHint()
  renderPairSavedHosts()
  renderPwaGuideUI()
}

function hidePairView() {
  state.pairModalOpen = false
  el.pairView.hidden = true
  el.consoleShell.hidden = false
  renderPwaGuideUI()
}

function hasPairServerCandidate(parsed) {
  return Boolean(
    parsed?.serverUrl ||
    parsed?.endpoints?.lan ||
    parsed?.endpoints?.custom ||
    parsed?.endpoints?.tunnel ||
    normalizeOrigin(el.pairServerUrlInput.value) ||
    getActiveOrigin()
  )
}

function setPairingBusy(busy) {
  state.pairingInFlight = busy
  el.pairSubmitBtn.disabled = busy
  el.pairSubmitBtn.textContent = busy ? t('pairing') : t('pairSubmit')
  if (el.pairScanQrBtn) {
    el.pairScanQrBtn.disabled = busy
    const labelSpan = el.pairScanQrBtn.querySelector('span')
    if (labelSpan) labelSpan.textContent = busy ? t('pairing') : t('scanQrBtn')
  }
}

async function handlePairSubmit(event) {
  event.preventDefault()
  await submitPairNow()
}

async function submitPairNow() {
  if (state.pairingInFlight) return false
  el.pairError.hidden = true

  const rawCode = el.pairCodeInput.value.trim()
  const parsedPaste = rawCode.includes('://') || rawCode.includes('pair=') ? parsePairingText(rawCode) : null
  const code = (parsedPaste?.code || rawCode).trim()
  if (parsedPaste && !state.pendingUrlPair) {
    state.pendingUrlPair = parsedPaste
  }
  const deviceName = el.pairDeviceNameInput.value.trim() || deviceProfile.defaultName
  const rawServer = el.pairServerUrlInput.value.trim()

  if (!code) {
    setPairManualExpanded(true)
    el.pairError.textContent = t('pairFailed')
    el.pairError.hidden = false
    return false
  }

  let targetServerOrigin = ''
  if (rawServer) {
    targetServerOrigin = normalizeOrigin(rawServer)
    if (!targetServerOrigin) {
      setPairManualExpanded(true)
      el.pairError.textContent = t('invalidUrl')
      el.pairError.hidden = false
      return false
    }
    // 跨主机配对必须跳转到目标源发起同源 POST，否则浏览器不会为目标域种下 SameSite=Lax HttpOnly Cookie；
    // 改用 URL hash 传递一次性配对码，避免进入 HTTP 请求行、代理日志或 Referer
    if (!isNativeApp() && targetServerOrigin !== window.location.origin) {
      const target = new URL('/_dshx/m/', targetServerOrigin)
      const hashParams = new URLSearchParams()
      hashParams.set('pair', code)
      hashParams.set('name', deviceName)
      target.hash = hashParams.toString()
      window.location.href = target.toString()
      return false
    }
  }

  setPairingBusy(true)

  try {
    let pairOrigin = ''
    if (isNativeApp()) {
      const candidates = [
        targetServerOrigin,
        parsedPaste?.serverUrl,
        state.pendingUrlPair?.serverUrl,
        parsedPaste?.endpoints?.lan,
        state.pendingUrlPair?.endpoints?.lan,
        parsedPaste?.endpoints?.custom,
        state.pendingUrlPair?.endpoints?.custom,
        parsedPaste?.endpoints?.tunnel,
        state.pendingUrlPair?.endpoints?.tunnel,
        getActiveOrigin(),
      ]
        .map(normalizeOrigin)
        .filter((u, idx, arr) => u && arr.indexOf(u) === idx)

      if (!candidates.length) {
        setPairManualExpanded(true)
        el.pairError.textContent = t('pairServerRequired')
        el.pairError.hidden = false
        return false
      }
      if (candidates.length === 1) {
        pairOrigin = candidates[0]
      } else {
        const probeResults = await Promise.all(candidates.map((url) => probeSingleEndpoint({ url, type: 'custom', isCurrent: false })))
        const fastest = probeResults
          .filter((r) => r.status === 'ok' && Number.isFinite(r.rttMs))
          .sort((a, b) => a.rttMs - b.rttMs)[0]
        pairOrigin = fastest ? fastest.url : candidates[0]
      }
    }

    const native = getNativeBridge()
    const data = await apiFetch('/_dshx/api/pair/complete', {
      method: 'POST',
      skipAuthHandling: true,
      origin: pairOrigin,
      token: '',
      body: {
        code,
        deviceName,
        platform: native?.platform || deviceProfile.platform,
        deviceKey: state.deviceKey,
      },
    })

    const qrEndpoints = state.pendingUrlPair?.endpoints || {}
    const hostInfo = data.host || {}
    const effectiveOrigin = pairOrigin || getActiveOrigin()
    const mergedHost = upsertSavedHost(state.hosts, {
      hostId: hostInfo.hostId || state.pendingUrlPair?.hostId || state.health?.hostId || effectiveOrigin,
      hostName: hostInfo.hostName || state.pendingUrlPair?.hostName || state.health?.hostName || t('defaultHostName'),
      origin: effectiveOrigin,
      endpoints: {
        lan: hostInfo.endpoints?.lan || qrEndpoints.lan || '',
        tunnel: hostInfo.endpoints?.tunnel || qrEndpoints.tunnel || state.health?.tunnel?.publicUrl || '',
        custom: hostInfo.endpoints?.custom || qrEndpoints.custom || '',
      },
    })
    saveHosts(state.hosts)

    if (native) {
      if (data.token) {
        await native.setHostToken(mergedHost.hostId, data.token)
      }
      state.activeHostId = mergedHost.hostId
      lsSet(STORAGE.activeHostId, mergedHost.hostId)
      state.activeOrigin = effectiveOrigin
      state.activeToken = String(data.token || '')
      void syncNativeNotifications()
    }

    state.pendingUrlPair = null
    state.authenticated = true
    state.me = {
      device: data.device || null,
      host: mergedHost,
    }

    el.pairCodeInput.value = ''
    hidePairView()
    showToast(t('pairSuccess'))
    await enterAuthenticatedConsole()
    if (native) {
      await ensureAppVersionLoaded()
      renderAppUpdateUI()
      setTimeout(() => { void checkAppUpdate({ silent: true }) }, 1800)
    }
    return true
  } catch (err) {
    setPairManualExpanded(true)
    if (err && err.status === 429) {
      el.pairError.textContent = t('rateLimited', { s: err.retryAfterSec || 30 })
    } else {
      el.pairError.textContent = (err && err.message && err.status >= 400 && err.status < 500)
        ? err.message
        : t('pairFailed')
    }
    el.pairError.hidden = false
    return false
  } finally {
    setPairingBusy(false)
  }
}

// ===== 渲染函数 =====

function renderHostSelect() {
  const origin = getActiveOrigin()
  const currentHost = getCurrentHostRecord()
  const options = []

  const list = state.hosts.length ? state.hosts : [currentHost]
  for (const h of list) {
    const isCur = h.hostId === currentHost.hostId || (origin && hostContainsOrigin(h, origin))
    const opt = createEl('option', {
      value: h.hostId,
      text: h.hostName || h.activeEndpoint || t('defaultHostName'),
      selected: isCur,
    })
    options.push(opt)
  }

  options.push(createEl('option', {
    value: '__add__',
    text: t('addNewHostOption'),
  }))

  el.hostSelect.replaceChildren(...options)
}

function renderConnectionChip() {
  const current = state.probeResults.find((r) => r.isCurrent)
  const host = getCurrentHostRecord()
  const curType = current?.type || classifyEndpointType(getActiveOrigin(), host.endpoints)

  if (state.probing && !current) {
    el.connDot.className = 'conn-dot probing'
    el.connLabel.textContent = t('connecting')
    el.connRtt.textContent = ''
    return
  }

  if (current && current.status === 'ok') {
    el.connDot.className = 'conn-dot online'
    el.connLabel.textContent = linkTypeLabel(curType)
    el.connRtt.textContent = `${current.rttMs}ms`
    return
  }

  if (current && current.status !== 'ok') {
    el.connDot.className = 'conn-dot offline'
    el.connLabel.textContent = t('offline')
    el.connRtt.textContent = ''
    return
  }

  el.connDot.className = state.authenticated ? 'conn-dot online' : 'conn-dot probing'
  el.connLabel.textContent = linkTypeLabel(curType)
  el.connRtt.textContent = ''
}

async function openNativeDshInstance(instanceKey, instanceTitle = '') {
  const native = getNativeBridge()
  const origin = getActiveOrigin()
  if (!native || !origin || !instanceKey) return
  try {
    const host = getCurrentHostRecord()
    await native.openDshInstance({
      origin,
      instanceKey,
      token: state.activeToken,
      hostName: host?.hostName || '',
      instanceTitle,
      darkTheme: document.documentElement.dataset.colorScheme === 'dark',
    })
    await loadInstances({ silent: true })
  } catch (err) {
    showToast(t('nativeOpenFailed', { msg: err?.message || 'Error' }), { error: true })
  }
}

function openDshInstance(inst, displayTitle) {
  if (isNativeApp()) {
    void openNativeDshInstance(inst.key, displayTitle)
    return
  }
  window.location.href = `/_dshx/open/${encodeURIComponent(inst.key)}`
}

function renderInstancesLoading() {
  if (el.quickSwitchStrip) el.quickSwitchStrip.hidden = true
  el.runningList.replaceChildren(
    createEl('div', { class: 'skeleton-card' }),
    createEl('div', { class: 'skeleton-card' })
  )
  el.launchesList.replaceChildren(createEl('div', { class: 'skeleton-card' }))
}

function renderInstancesTab() {
  const stoppedLaunches = state.launches.filter((launch) => !launch.runningKey)
  el.runningCount.textContent = String(state.instances.length)
  el.launchesCount.textContent = String(stoppedLaunches.length)

  if (state.instancesError && !state.instances.length && !state.launches.length) {
    if (el.quickSwitchStrip) el.quickSwitchStrip.hidden = true
    if (el.launchesSection) el.launchesSection.hidden = true
    el.runningList.replaceChildren(
      createEl('div', { class: 'empty-state' }, [
        createEl('p', { class: 'empty-title', text: t('loadFailedTitle') }),
        createEl('p', { class: 'empty-desc', text: state.instancesError }),
        createEl('button', {
          type: 'button',
          class: 'btn btn-sm btn-primary',
          text: t('retry'),
          onClick: () => loadInstances(),
        }),
      ])
    )
    el.launchesList.replaceChildren()
    return
  }

  // 多实例运行中时，顶部提供横向快切胶囊条，1 次点击直达任意实例
  if (el.quickSwitchStrip) {
    if (state.instances.length >= 2) {
      const chips = state.instances.map((inst) => {
        const isActive = Boolean(inst.active || (state.activeInstanceKey && inst.key === state.activeInstanceKey))
        const isReady = inst.ready !== false
        const chipLabel = inst.profile || inst.name || inst.key || 'DSH'
        const displayTitle =
          inst.version && inst.profile ? `${inst.version} · ${inst.profile}` : (inst.name || inst.key || 'DSH')
        const href = `/_dshx/open/${encodeURIComponent(inst.key)}`
        return createEl('a', {
          class: `quick-chip${isActive ? ' is-active' : ''}`,
          href,
          onClick: isNativeApp()
            ? (e) => {
                e.preventDefault()
                void openNativeDshInstance(inst.key, displayTitle)
              }
            : undefined,
        }, [
          createEl('span', { class: `quick-chip-dot${isReady ? '' : ' starting'}` }),
          createEl('span', { text: chipLabel }),
        ])
      })
      el.quickSwitchStrip.replaceChildren(...chips)
      el.quickSwitchStrip.hidden = false
    } else {
      el.quickSwitchStrip.replaceChildren()
      el.quickSwitchStrip.hidden = true
    }
  }

  // 渲染运行中实例（整卡点击直达，精简为 1 行主标题 + 1 行简洁元信息）
  if (!state.instances.length) {
    el.runningList.replaceChildren(
      createEl('div', { class: 'empty-state' }, [
        createEl('p', { class: 'empty-title', text: t('noRunningTitle') }),
        createEl('p', { class: 'empty-desc', text: t('noRunningDesc') }),
      ])
    )
  } else {
    const nodes = state.instances.map((inst) => {
      const isActive = Boolean(inst.active || (state.activeInstanceKey && inst.key === state.activeInstanceKey))
      const isReady = inst.ready !== false
      const isStopping = state.pendingStopKeys.has(inst.key)
      const target = formatTargetInfo(inst.target)
      const titleText =
        inst.version && inst.profile ? `${inst.version} · ${inst.profile}` : (inst.name || inst.key || 'DSH')
      const uptime = formatRelativeDuration(inst.startedAt)
      const subParts = [target.label]
      if (!isReady) {
        subParts.push(t('statusStarting'))
      } else if (uptime) {
        subParts.push(`${t('uptimePrefix')} ${uptime}`)
      }
      const openHref = `/_dshx/open/${encodeURIComponent(inst.key)}`

      return createEl('article', {
        class: `card instance-card clickable${isActive ? ' is-active' : ''}`,
        onClick: () => openDshInstance(inst, titleText),
      }, [
        createEl('div', { class: 'instance-main' }, [
          createEl('span', { class: `status-dot${isReady ? '' : ' starting'}` }),
          createEl('div', { class: 'instance-text' }, [
            createEl('div', { class: 'instance-title-line' }, [
              createEl('h3', { class: 'instance-name', text: titleText }),
              isActive ? createEl('span', { class: 'badge status-active', text: t('statusActive') }) : null,
            ]),
            createEl('div', { class: 'instance-sub', text: subParts.join(' · ') }),
          ]),
        ]),
        createEl('div', { class: 'instance-actions' }, [
          createEl('button', {
            type: 'button',
            class: 'btn btn-ghost btn-icon-only',
            title: t('viewLogs'),
            'aria-label': t('viewLogs'),
            onClick: (e) => {
              e.stopPropagation()
              state.selectedLogKey = inst.key
              lsSet(STORAGE.lastLogKey, inst.key)
              switchTab('logs')
            },
          }, [
            createSvgIcon(['M4 17l6-6-6-6', 'M12 19h8']),
          ]),
          createEl('button', {
            type: 'button',
            class: 'btn btn-danger btn-icon-only',
            title: t('stop'),
            'aria-label': t('stop'),
            disabled: isStopping,
            onClick: (e) => {
              e.stopPropagation()
              void stopInstance(inst)
            },
          }, [
            createSvgIcon(['M6 6h12v12H6z']),
          ]),
          createEl('a', {
            class: 'instance-open-pill',
            href: openHref,
            text: t('enterDsh'),
            onClick: (e) => {
              e.stopPropagation()
              if (isNativeApp()) {
                e.preventDefault()
                void openNativeDshInstance(inst.key, titleText)
              }
            },
          }),
        ]),
      ])
    })
    el.runningList.replaceChildren(...nodes)
  }

  // 渲染未运行的启动项（去重已在运行中显示的项；统一收纳在精简列表卡片中）
  if (!stoppedLaunches.length) {
    if (el.launchesSection) {
      el.launchesSection.hidden = state.instances.length > 0
    }
    if (!state.instances.length) {
      el.launchesList.replaceChildren(
        createEl('div', { class: 'empty-state' }, [
          createEl('p', { class: 'empty-title', text: t('noLaunchesTitle') }),
          createEl('p', { class: 'empty-desc', text: t('noLaunchesDesc') }),
        ])
      )
    } else {
      el.launchesList.replaceChildren()
    }
  } else {
    if (el.launchesSection) el.launchesSection.hidden = false
    const rows = stoppedLaunches.map((launch) => {
      const idKey = launch.id || `${launch.version}@${launch.profile}`
      const isStarting = state.pendingStartIds.has(idKey)
      const target = formatTargetInfo(launch.target)
      const fallbackName = [launch.version, launch.profile].filter(Boolean).join(' · ')
      const name = launch.name || fallbackName || idKey
      const subParts = [launch.version, launch.profile, target.label].filter(Boolean)

      return createEl('div', { class: 'list-row' }, [
        createEl('div', { class: 'row-info' }, [
          createEl('div', { class: 'row-title', text: name }),
          subParts.length ? createEl('div', { class: 'row-sub', text: subParts.join(' · ') }) : null,
        ]),
        createEl('div', { class: 'row-actions' }, [
          createEl('button', {
            type: 'button',
            class: 'btn btn-sm btn-primary',
            disabled: isStarting,
            text: isStarting ? t('starting') : t('start'),
            onClick: () => startLaunch(launch),
          }),
        ]),
      ])
    })
    el.launchesList.replaceChildren(...rows)
  }
}

function renderLogInstanceSelect() {
  if (!state.instances.length) {
    el.logInstanceSelect.replaceChildren(
      createEl('option', { value: '', text: t('noLogsInstance') })
    )
    el.logInstanceSelect.disabled = true
    return
  }
  el.logInstanceSelect.disabled = false
  const opts = state.instances.map((inst) => {
    const label = inst.version && inst.profile ? `${inst.version} · ${inst.profile}` : inst.key
    return createEl('option', {
      value: inst.key,
      text: label,
      selected: inst.key === state.selectedLogKey,
    })
  })
  el.logInstanceSelect.replaceChildren(...opts)
}

function renderLogsOutput() {
  el.logAutoRefreshBtn.setAttribute('aria-pressed', String(state.logAutoRefresh))
  el.logAutoScrollBtn.setAttribute('aria-pressed', String(state.logAutoScroll))
  el.logMetaKey.textContent = state.selectedLogKey || '—'
  el.logMetaLines.textContent = t('linesCount', { n: state.logLines.length })

  if (!state.selectedLogKey) {
    el.logOutput.textContent = t('noLogsInstance')
    return
  }
  el.logOutput.textContent = state.logLines.length ? state.logLines.join('\n') : t('logsEmpty')
  if (state.logAutoScroll) {
    el.logOutput.scrollTop = el.logOutput.scrollHeight
  }
}

function renderEndpointsPanel() {
  const host = getCurrentHostRecord()
  const candidates = buildCandidateEndpoints(host)
  const resultMap = new Map(state.probeResults.map((r) => [r.url, r]))
  const okResults = state.probeResults
    .filter((r) => r.status === 'ok' && Number.isFinite(r.rttMs))
    .sort((a, b) => a.rttMs - b.rttMs)
  const fastestUrl = okResults.length > 1 ? okResults[0].url : ''

  el.probeRoutesBtn.disabled = state.probing
  const probeLabel = el.probeRoutesBtn.querySelector('[data-i18n]')
  if (probeLabel) probeLabel.textContent = state.probing ? t('probing') : t('probeRoutes')

  // 用户正在输入自定义地址时不覆写输入框，避免后台刷新打断输入
  if (document.activeElement !== el.customEndpointInput) {
    el.customEndpointInput.value = host.endpoints?.custom || ''
  }
  el.autoSwitchToggle.checked = state.autoSwitch

  if (!candidates.length) {
    el.endpointsList.replaceChildren(
      createEl('div', { class: 'list-row' }, [
        createEl('span', { class: 'row-sub', text: t('noEndpoints') }),
      ])
    )
    return
  }

  const rows = candidates.map((c) => {
    const res = resultMap.get(c.url)
    const badges = [createEl('span', { class: 'badge', text: linkTypeLabel(c.type) })]
    if (c.isCurrent) {
      badges.push(createEl('span', { class: 'badge status-active', text: t('currentRoute') }))
    }
    if (fastestUrl && c.url === fastestUrl) {
      badges.push(createEl('span', { class: 'badge status-running', text: t('fastestRoute') }))
    }

    let statusBadge = null
    if (state.probing && !res) {
      statusBadge = createEl('span', { class: 'badge', text: t('probing') })
    } else if (res) {
      if (res.status === 'ok') {
        statusBadge = createEl('span', { class: 'badge status-running mono', text: `${res.rttMs}ms` })
      } else if (res.status === 'mixed-content') {
        statusBadge = createEl('span', { class: 'badge status-starting', text: 'HTTPS→HTTP' })
      } else if (res.status === 'timeout') {
        statusBadge = createEl('span', { class: 'badge status-danger', text: t('routeTimeout') })
      } else {
        statusBadge = createEl('span', { class: 'badge status-danger', text: t('routeUnreachable') })
      }
    }
    if (statusBadge) badges.push(statusBadge)

    const actionNodes = []
    if (!c.isCurrent) {
      actionNodes.push(
        isNativeApp()
          ? createEl('button', {
              type: 'button',
              class: 'btn btn-sm btn-ghost',
              text: t('switchTo'),
              onClick: () => redirectToEndpoint(c.url),
            })
          : createEl('a', {
              class: 'btn btn-sm btn-ghost',
              href: `${c.url}/_dshx/m/`,
              text: res?.status === 'mixed-content' ? t('openDirect') : t('switchTo'),
            })
      )
    }

    return createEl('div', { class: 'list-row' }, [
      createEl('div', { class: 'row-info' }, [
        createEl('div', { class: 'row-title' }, badges),
        createEl('div', { class: 'row-sub', text: c.url }),
        res?.status === 'mixed-content'
          ? createEl('div', { class: 'row-sub', text: t('routeMixedContent') })
          : null,
      ]),
      actionNodes.length ? createEl('div', { class: 'row-actions' }, actionNodes) : null,
    ])
  })

  el.endpointsList.replaceChildren(...rows)
}

function renderDevicesList() {
  el.devicesCount.textContent = String(state.devices.length)
  if (!state.devices.length) {
    el.devicesList.replaceChildren(
      createEl('div', { class: 'list-row' }, [
        createEl('span', { class: 'row-sub', text: t('noDevices') }),
      ])
    )
    return
  }

  const rows = state.devices.map((dev) => {
    const isSelf = Boolean(dev.current || (state.me?.device?.deviceId && dev.deviceId === state.me.device.deviceId))
    const titleChildren = [
      createEl('span', { text: dev.deviceName || dev.deviceId }),
      dev.platform ? createEl('span', { class: 'badge', text: String(dev.platform).toUpperCase() }) : null,
      isSelf ? createEl('span', { class: 'badge status-active', text: t('thisDevice') }) : null,
    ]

    const subParts = []
    if (dev.lastSeenAt) subParts.push(`${t('lastActive')} ${formatRelativeDuration(dev.lastSeenAt)}`)
    if (dev.lastSeenIP) subParts.push(dev.lastSeenIP)
    if (!subParts.length && dev.createdAt) {
      subParts.push(`${t('pairedAt')} ${formatRelativeDuration(dev.createdAt)}`)
    }

    return createEl('div', { class: 'list-row' }, [
      createEl('div', { class: 'row-info' }, [
        createEl('div', { class: 'row-title' }, titleChildren),
        createEl('div', { class: 'row-sub', text: subParts.join(' · ') || dev.deviceId }),
      ]),
      createEl('div', { class: 'row-actions' }, [
        createEl('button', {
          type: 'button',
          class: 'btn btn-sm btn-danger',
          text: t('revoke'),
          onClick: () => revokeDevice(dev),
        }),
      ]),
    ])
  })

  el.devicesList.replaceChildren(...rows)
}

function renderSavedHostsList() {
  const origin = getActiveOrigin()
  if (!state.hosts.length) {
    el.hostsList.replaceChildren(
      createEl('div', { class: 'list-row' }, [
        createEl('span', { class: 'row-sub', text: t('noSavedHosts') }),
      ])
    )
    return
  }

  const rows = state.hosts.map((host) => {
    const isCurrent = isNativeApp()
      ? (Boolean(state.activeHostId && host.hostId === state.activeHostId) || (origin && hostContainsOrigin(host, origin)))
      : hostContainsOrigin(host, origin)
    const target = host.activeEndpoint || host.endpoints?.lan || host.endpoints?.tunnel || host.endpoints?.custom
    return createEl('div', { class: 'list-row' }, [
      createEl('div', { class: 'row-info' }, [
        createEl('div', { class: 'row-title' }, [
          createEl('span', { text: host.hostName || t('defaultHostName') }),
          isCurrent ? createEl('span', { class: 'badge status-active', text: t('currentRoute') }) : null,
        ]),
        createEl('div', { class: 'row-sub', text: target || host.hostId }),
      ]),
      createEl('div', { class: 'row-actions' }, [
        !isCurrent && target
          ? createEl('button', {
              type: 'button',
              class: 'btn btn-sm btn-ghost',
              text: t('switchTo'),
              onClick: () => switchToSavedHost(host),
            })
          : null,
        !isCurrent
          ? createEl('button', {
              type: 'button',
              class: 'btn btn-sm btn-danger',
              text: t('removeHost'),
              onClick: async () => {
                const ok = await askConfirm({
                  title: t('removeHostTitle'),
                  body: t('removeHostBody', { name: host.hostName || target || host.hostId }),
                  okText: t('removeHost'),
                  danger: true,
                })
                if (!ok) return
                state.hosts = state.hosts.filter((h) => h.hostId !== host.hostId)
                saveHosts(state.hosts)
                showToast(t('hostRemoved'))
                renderHostSelect()
                renderSavedHostsList()
                renderPairSavedHosts()
              },
            })
          : null,
      ]),
    ])
  })

  el.hostsList.replaceChildren(...rows)
}

function renderPairSavedHosts() {
  const origin = getActiveOrigin()
  const others = state.hosts.filter((h) => !(origin && hostContainsOrigin(h, origin)))
  if (state.pairModalOpen || !others.length) {
    el.pairSavedHostsBox.hidden = true
    return
  }
  el.pairSavedHostsBox.hidden = false
  const rows = others.map((host) => {
    const target = host.activeEndpoint || host.endpoints?.tunnel || host.endpoints?.lan || host.endpoints?.custom
    return createEl('div', { class: 'list-row' }, [
      createEl('div', { class: 'row-info' }, [
        createEl('div', { class: 'row-title', text: host.hostName || t('defaultHostName') }),
        createEl('div', { class: 'row-sub', text: target || host.hostId }),
      ]),
      target
        ? createEl('button', {
            type: 'button',
            class: 'btn btn-sm btn-ghost',
            text: t('switchTo'),
            onClick: () => switchToSavedHost(host),
          })
        : null,
    ])
  })
  el.pairSavedHostsList.replaceChildren(...rows)
}

async function switchToSavedHost(host) {
  const candidates = [
    host.endpoints?.lan,
    host.endpoints?.custom,
    host.endpoints?.tunnel,
    host.activeEndpoint,
  ]
    .map(normalizeOrigin)
    .filter((u, i, arr) => u && arr.indexOf(u) === i)

  if (!candidates.length) return

  let targetOrigin = candidates[0]
  if (candidates.length > 1) {
    const curOrigin = getActiveOrigin()
    const probeCandidates = candidates.map((url) => ({
      url,
      type: classifyEndpointType(url, host.endpoints),
      isCurrent: Boolean(curOrigin && url === curOrigin),
    }))
    const results = await Promise.all(probeCandidates.map(probeSingleEndpoint))
    const fastest = results
      .filter((r) => r.status === 'ok' && Number.isFinite(r.rttMs))
      .sort((a, b) => a.rttMs - b.rttMs)[0]
    targetOrigin = fastest ? fastest.url : (host.activeEndpoint || candidates[0])
  }

  if (isNativeApp()) {
    const native = getNativeBridge()
    const token = await native.getHostToken(host.hostId)
    state.activeHostId = host.hostId
    lsSet(STORAGE.activeHostId, host.hostId)
    state.activeOrigin = targetOrigin
    state.activeToken = token || ''
    state.bannerDismissedUrl = ''
    if (!token) {
      state.authenticated = false
      state.me = null
      stopPolling()
      showPairView({
        modal: false,
        pairPayload: { code: '', hostName: host.hostName, serverUrl: targetOrigin },
      })
      el.pairServerUrlInput.value = targetOrigin
      updatePairServerHint()
      return
    }
    try {
      const [healthData, meData] = await Promise.all([
        apiFetch('/_dshx/api/health', { skipAuthHandling: true, timeoutMs: 4000, origin: targetOrigin, token: '' }).catch(() => null),
        apiFetch('/_dshx/api/me', { skipAuthHandling: true, timeoutMs: 4000, origin: targetOrigin, token }),
      ])
      if (healthData?.ok) state.health = healthData
      if (meData?.device) {
        state.authenticated = true
        state.me = meData
        upsertSavedHost(state.hosts, {
          hostId: meData.host?.hostId || host.hostId,
          hostName: meData.host?.hostName || host.hostName,
          origin: targetOrigin,
          endpoints: meData.host?.endpoints || host.endpoints,
        })
        saveHosts(state.hosts)
        await syncNativeNotifications()
        await enterAuthenticatedConsole()
        return
      }
    } catch {
      // 回落到配对界面
    }
    state.authenticated = false
    state.me = null
    stopPolling()
    showPairView({ modal: false, errorMessage: t('sessionExpired') })
    el.pairServerUrlInput.value = targetOrigin
    updatePairServerHint()
    return
  }

  redirectToEndpoint(targetOrigin)
}

function findStableHttpsEndpoint() {
  return findHostStableHttps({
    host: state.authenticated ? getCurrentHostRecord() : null,
    health: state.health,
    pendingUrlPair: state.pendingUrlPair,
  })
}

function switchToHttpsOrigin(httpsOrigin) {
  const nextUrl = buildHttpsSwitchUrl(httpsOrigin, {
    pendingCode: el.pairCodeInput?.value || state.pendingUrlPair?.code || '',
    deviceName: el.pairDeviceNameInput?.value || state.pendingUrlPair?.deviceName || '',
    fallbackHash: window.location.hash,
    fallbackSearch: window.location.search,
  })
  if (nextUrl) window.location.href = nextUrl
}

function detectPwaScenario() {
  return resolvePwaScenario({
    isNativeApp: isNativeApp(),
    pwaInstalled: state.pwaInstalled,
    userAgent: navigator.userAgent || '',
    hostname: window.location.hostname || '',
    secureOrigin: isSecurePwaOrigin(),
    hasDeferredPrompt: Boolean(state.deferredInstallPrompt),
    platform: deviceProfile.platform,
  })
}

function buildPwaScenarioDescriptor(scenario) {
  return makePwaScenarioDescriptor(scenario, {
    t,
    stableHttps: findStableHttpsEndpoint(),
    onTriggerNative: () => triggerNativeInstall(),
    onSwitchHttps: (origin) => switchToHttpsOrigin(origin),
    onOpenGuide: (targetScenario) => openPwaGuideDialog(targetScenario),
  })
}

async function triggerNativeInstall() {
  const promptEvent = state.deferredInstallPrompt
  // BeforeInstallPromptEvent 只能消费一次；无论用户是否接受都要先清掉防止重复调用报错
  state.deferredInstallPrompt = null
  if (!promptEvent || isEphemeralTunnelHost(window.location.hostname)) {
    renderPwaGuideUI()
    openPwaGuideDialog(detectPwaScenario())
    return
  }
  try {
    await promptEvent.prompt()
    const choice = await promptEvent.userChoice
    if (choice && choice.outcome === 'accepted') {
      state.pwaInstalled = true
    }
  } catch {
    openPwaGuideDialog('manual')
  }
  renderPwaGuideUI()
}

function openPwaGuideDialog(requestedScenario) {
  const scenario = requestedScenario || detectPwaScenario()
  const desc = buildPwaScenarioDescriptor(scenario)
  if (!desc.dialog) {
    desc.onPrimaryAction()
    return
  }
  state.pwaDialogScenario = scenario
  el.pwaGuideTitle.textContent = desc.dialog.title
  el.pwaGuideIntro.textContent = desc.dialog.intro
  el.pwaGuideSteps.replaceChildren(
    ...desc.dialog.steps.map((step) => createEl('li', { text: step }))
  )
  if (desc.dialog.note) {
    el.pwaGuideNote.textContent = desc.dialog.note
    el.pwaGuideNote.hidden = false
  } else {
    el.pwaGuideNote.textContent = ''
    el.pwaGuideNote.hidden = true
  }
  if (desc.dialog.extraLabel && typeof desc.dialog.onExtraAction === 'function') {
    el.pwaGuideExtraBtn.textContent = desc.dialog.extraLabel
    el.pwaGuideExtraBtn.onclick = () => {
      closePwaGuideDialog()
      desc.dialog.onExtraAction()
    }
    el.pwaGuideExtraBtn.hidden = false
  } else {
    el.pwaGuideExtraBtn.hidden = true
    el.pwaGuideExtraBtn.onclick = null
  }
  el.pwaGuideCloseBtn.textContent = t('pwaClose')
  el.pwaGuideDialog.hidden = false
}

function closePwaGuideDialog() {
  el.pwaGuideDialog.hidden = true
  state.pwaDialogScenario = ''
}

function dismissPwaBanner() {
  state.pwaDismissed = true
  lsSet(STORAGE.pwaDismissed, '1')
  renderPwaGuideUI()
}

function renderPwaBannerSlot(slot) {
  paintPwaBannerSlot({
    ...slot,
    t,
    createEl,
    createSvgIcon,
    onDismiss: dismissPwaBanner,
  })
}

const APP_RELEASES_API = 'https://api.github.com/repos/yyh-001/DSH-X/releases?per_page=15'

function formatFileSize(bytes) {
  const n = Number(bytes || 0)
  if (!Number.isFinite(n) || n <= 0) return ''
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`
  if (n >= 1024) return `${Math.round(n / 1024)} KB`
  return `${n} B`
}

function compareSemver(a, b) {
  const parse = (raw) => {
    const clean = String(raw || '').trim().replace(/^v/i, '')
    const dash = clean.indexOf('-')
    const core = dash >= 0 ? clean.slice(0, dash) : clean
    const pre = dash >= 0 ? clean.slice(dash + 1) : ''
    return {
      nums: core.split('.').map((part) => Number.parseInt(part, 10) || 0),
      pre: pre ? pre.split('.') : [],
    }
  }
  const left = parse(a)
  const right = parse(b)
  const maxNums = Math.max(left.nums.length, right.nums.length)
  for (let i = 0; i < maxNums; i += 1) {
    const diff = (left.nums[i] || 0) - (right.nums[i] || 0)
    if (diff !== 0) return diff > 0 ? 1 : -1
  }
  if (!left.pre.length && !right.pre.length) return 0
  if (!left.pre.length) return 1
  if (!right.pre.length) return -1
  const maxPre = Math.max(left.pre.length, right.pre.length)
  for (let i = 0; i < maxPre; i += 1) {
    if (left.pre[i] === undefined) return -1
    if (right.pre[i] === undefined) return 1
    const ln = /^\d+$/.test(left.pre[i]) ? Number(left.pre[i]) : NaN
    const rn = /^\d+$/.test(right.pre[i]) ? Number(right.pre[i]) : NaN
    if (!Number.isNaN(ln) && !Number.isNaN(rn)) {
      if (ln !== rn) return ln > rn ? 1 : -1
      continue
    }
    if (!Number.isNaN(ln)) return -1
    if (!Number.isNaN(rn)) return 1
    if (left.pre[i] !== right.pre[i]) return left.pre[i] > right.pre[i] ? 1 : -1
  }
  return 0
}

function renderAppUpdateUI() {
  const nativeMode = isNativeApp()
  if (el.nativeUpdateRow) {
    el.nativeUpdateRow.hidden = !nativeMode
  }
  if (!nativeMode) {
    if (el.appUpdateBanner) el.appUpdateBanner.hidden = true
    return
  }

  const u = state.appUpdate
  const curVer = state.appVersion || '—'
  const busy = u.status === 'checking' || u.status === 'downloading' || u.status === 'verifying'

  if (el.nativeUpdateDesc && el.nativeUpdateBtn) {
    if (u.status === 'downloading') {
      const pctText = u.percent >= 0 ? String(u.percent) : '…'
      el.nativeUpdateDesc.textContent = u.latestVersion
        ? `${u.latestVersion} · ${t('appUpdateDownloading', { pct: pctText })}`
        : t('appUpdateDownloading', { pct: pctText })
      el.nativeUpdateBtn.textContent = t('appUpdateDownloading', { pct: pctText })
      el.nativeUpdateBtn.className = 'btn btn-sm btn-primary'
      el.nativeUpdateBtn.disabled = true
    } else if (u.status === 'verifying') {
      el.nativeUpdateDesc.textContent = `${u.latestVersion} · ${t('appUpdateVerifying')}`
      el.nativeUpdateBtn.textContent = t('appUpdateVerifying')
      el.nativeUpdateBtn.className = 'btn btn-sm btn-primary'
      el.nativeUpdateBtn.disabled = true
    } else if (u.status === 'checking') {
      el.nativeUpdateDesc.textContent = t('appUpdateChecking')
      el.nativeUpdateBtn.textContent = t('appUpdateChecking')
      el.nativeUpdateBtn.className = 'btn btn-sm btn-ghost'
      el.nativeUpdateBtn.disabled = true
    } else if (u.status === 'available' && u.latestVersion) {
      el.nativeUpdateDesc.textContent = t('appUpdateAvailableTitle', { ver: u.latestVersion })
      el.nativeUpdateBtn.textContent = t('appUpdateDownloadBtn')
      el.nativeUpdateBtn.className = 'btn btn-sm btn-primary'
      el.nativeUpdateBtn.disabled = false
    } else if (u.status === 'current') {
      el.nativeUpdateDesc.textContent = t('appUpdateCurrent', { ver: curVer })
      el.nativeUpdateBtn.textContent = t('appUpdateCheckBtn')
      el.nativeUpdateBtn.className = 'btn btn-sm btn-ghost'
      el.nativeUpdateBtn.disabled = false
    } else {
      el.nativeUpdateDesc.textContent = u.error || t('appUpdateUnknown', { ver: curVer })
      el.nativeUpdateBtn.textContent = t('appUpdateCheckBtn')
      el.nativeUpdateBtn.className = 'btn btn-sm btn-ghost'
      el.nativeUpdateBtn.disabled = busy
    }
  }

  if (!el.appUpdateBanner) return
  const showBanner =
    state.authenticated &&
    !state.pairModalOpen &&
    u.latestVersion &&
    (u.status === 'available' || u.status === 'downloading' || u.status === 'verifying') &&
    u.dismissedVersion !== u.latestVersion

  if (!showBanner) {
    el.appUpdateBanner.hidden = true
    return
  }

  el.appUpdateBanner.hidden = false
  el.appUpdateBannerTitle.textContent = t('appUpdateAvailableTitle', { ver: u.latestVersion })
  if (u.status === 'downloading') {
    const pctText = u.percent >= 0 ? String(u.percent) : '…'
    el.appUpdateBannerSub.textContent = t('appUpdateDownloading', { pct: pctText })
  } else if (u.status === 'verifying') {
    el.appUpdateBannerSub.textContent = t('appUpdateVerifying')
  } else {
    el.appUpdateBannerSub.textContent = t('appUpdateAvailableSub', { size: formatFileSize(u.size) || 'APK' })
  }

  const actions = [
    createEl('button', {
      type: 'button',
      class: 'btn btn-sm btn-primary',
      disabled: u.status === 'downloading' || u.status === 'verifying',
      text: u.status === 'downloading'
        ? t('appUpdateDownloading', { pct: u.percent >= 0 ? u.percent : '…' })
        : (u.status === 'verifying' ? t('appUpdateVerifying') : t('appUpdateDownloadBtn')),
      onClick: () => void startAppUpdateDownload(),
    }),
  ]
  if (u.status === 'available') {
    actions.push(
      createEl('button', {
        type: 'button',
        class: 'btn btn-sm btn-ghost',
        text: t('dismiss'),
        onClick: () => {
          state.appUpdate.dismissedVersion = u.latestVersion
          renderAppUpdateUI()
        },
      })
    )
  }
  el.appUpdateBannerActions.replaceChildren(...actions)
}

async function ensureAppVersionLoaded() {
  if (state.appVersion) return state.appVersion
  const native = getNativeBridge()
  if (!native || typeof native.getAppInfo !== 'function') return ''
  try {
    const info = await native.getAppInfo()
    state.appVersion = String(info?.versionName || '').trim()
  } catch {
    state.appVersion = ''
  }
  return state.appVersion
}

async function checkAppUpdate({ silent = false } = {}) {
  const native = getNativeBridge()
  if (!native || typeof native.fetchJson !== 'function') return null
  if (state.appUpdate.status === 'checking' || state.appUpdate.status === 'downloading') return null

  const currentVer = await ensureAppVersionLoaded()
  state.appUpdate.status = 'checking'
  state.appUpdate.error = ''
  renderAppUpdateUI()

  try {
    const res = await native.fetchJson(APP_RELEASES_API, 10000)
    if (res.status < 200 || res.status >= 300 || !Array.isArray(res.data)) {
      throw new Error(`HTTP ${res.status || 0}`)
    }
    const allowPrerelease = currentVer.includes('-')
    let best = null
    for (const rel of res.data) {
      if (!rel || rel.draft) continue
      if (!allowPrerelease && rel.prerelease) continue
      const tagVer = String(rel.tag_name || '').replace(/^v/i, '').trim()
      if (!tagVer || (currentVer && compareSemver(tagVer, currentVer) <= 0)) continue
      const assets = Array.isArray(rel.assets) ? rel.assets : []
      const apk = assets.find((a) => /^DSH-X-.*-android\.apk$/i.test(String(a?.name || '')) && a?.browser_download_url)
      if (!apk) continue
      if (!best || compareSemver(tagVer, best.latestVersion) > 0) {
        best = {
          latestVersion: tagVer,
          downloadUrl: String(apk.browser_download_url || ''),
          expectedSha256: String(apk.digest || ''),
          releaseUrl: String(rel.html_url || ''),
          size: Number(apk.size || 0),
        }
      }
    }

    if (best) {
      state.appUpdate = {
        ...state.appUpdate,
        status: 'available',
        latestVersion: best.latestVersion,
        downloadUrl: best.downloadUrl,
        expectedSha256: best.expectedSha256,
        releaseUrl: best.releaseUrl,
        size: best.size,
        percent: -1,
        error: '',
      }
      renderAppUpdateUI()
      return best
    }

    state.appUpdate = {
      ...state.appUpdate,
      status: 'current',
      latestVersion: '',
      downloadUrl: '',
      expectedSha256: '',
      percent: -1,
      error: '',
    }
    renderAppUpdateUI()
    return null
  } catch (err) {
    const msg = err?.message || 'Network error'
    state.appUpdate.status = 'error'
    state.appUpdate.error = t('appUpdateCheckFailed', { msg })
    renderAppUpdateUI()
    if (!silent) {
      showToast(state.appUpdate.error, { error: true })
    }
    return null
  }
}

async function startAppUpdateDownload() {
  const native = getNativeBridge()
  const u = state.appUpdate
  if (!native || typeof native.downloadAndInstallApk !== 'function' || !u.downloadUrl) return
  if (u.status === 'downloading' || u.status === 'verifying') return

  u.status = 'downloading'
  u.percent = 0
  u.error = ''
  renderAppUpdateUI()

  const unsub = native.onApkDownloadProgress?.((evt) => {
    if (evt?.phase === 'verifying') {
      state.appUpdate.status = 'verifying'
    } else if (evt?.phase === 'downloading') {
      state.appUpdate.status = 'downloading'
      state.appUpdate.percent = Number.isFinite(Number(evt.percent)) ? Number(evt.percent) : -1
    }
    renderAppUpdateUI()
  })

  try {
    const res = await native.downloadAndInstallApk({
      url: u.downloadUrl,
      expectedSha256: u.expectedSha256,
    })
    u.status = 'available'
    u.percent = -1
    renderAppUpdateUI()
    if (res?.needsPermission) {
      showToast(t('appUpdateNeedsPermission'), { duration: 4000 })
    }
  } catch (err) {
    const msg = err?.message || 'Download error'
    u.status = 'available'
    u.percent = -1
    u.error = t('appUpdateFailed', { msg })
    renderAppUpdateUI()
    showToast(u.error, { error: true, duration: 3600 })
  } finally {
    unsub?.()
  }
}

function renderPwaGuideUI() {
  const nativeMode = isNativeApp()
  if (el.nativeNotifyRow) {
    el.nativeNotifyRow.hidden = !nativeMode
  }
  if (el.nativeBgRow) {
    el.nativeBgRow.hidden = !nativeMode
  }
  if (el.nativePillRow) {
    el.nativePillRow.hidden = !nativeMode
  }
  if (nativeMode) {
    void refreshNativeBackgroundState()
    void refreshFloatingWindowState()
  }
  renderAppUpdateUI()
  const scenario = detectPwaScenario()
  if (scenario === 'installed') {
    el.pwaBanner.hidden = true
    el.pairPwaBanner.hidden = true
    el.pwaSettingsRow.hidden = true
    return
  }

  const descriptor = buildPwaScenarioDescriptor(scenario)

  el.pwaSettingsRow.hidden = false
  el.pwaSettingsDesc.textContent = descriptor.settingsDesc
  el.pwaSettingsBtn.textContent = descriptor.primaryLabel

  if (state.pwaDismissed) {
    el.pwaBanner.hidden = true
    el.pairPwaBanner.hidden = true
    return
  }

  renderPwaBannerSlot({
    bannerEl: el.pwaBanner,
    titleEl: el.pwaBannerTitle,
    subEl: el.pwaBannerSub,
    actionsEl: el.pwaBannerActions,
    descriptor,
    allowDismiss: true,
  })

  if (state.pairModalOpen) {
    el.pairPwaBanner.hidden = true
  } else {
    renderPwaBannerSlot({
      bannerEl: el.pairPwaBanner,
      titleEl: el.pairPwaTitle,
      subEl: el.pairPwaSub,
      actionsEl: el.pairPwaActions,
      descriptor,
      allowDismiss: true,
    })
  }
}

function renderFooterNote() {
  const parts = []
  if (state.health?.version) {
    parts.push(t('footerVersion', { version: state.health.version }))
  }
  if (!isStandalonePwa()) {
    parts.push(t('footerPwaHint'))
  }
  el.appFooterNote.textContent = parts.join(' · ')
}

function renderAll() {
  renderHostSelect()
  renderConnectionChip()
  renderInstancesTab()
  renderLogInstanceSelect()
  renderLogsOutput()
  renderEndpointsPanel()
  renderDevicesList()
  renderSavedHostsList()
  renderPairSavedHosts()
  renderPwaGuideUI()
  renderFooterNote()
}

// ===== Tab 切换 =====

function switchTab(tab) {
  if (!['instances', 'logs', 'settings'].includes(tab)) return
  state.activeTab = tab
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.setAttribute('aria-selected', String(btn.dataset.tab === tab))
  })
  document.getElementById('panel-instances').hidden = tab !== 'instances'
  document.getElementById('panel-logs').hidden = tab !== 'logs'
  document.getElementById('panel-settings').hidden = tab !== 'settings'

  if (tab === 'logs') {
    loadLogs()
  } else if (tab === 'settings') {
    loadDevices()
    renderEndpointsPanel()
    renderSavedHostsList()
    if (isNativeApp()) {
      void refreshNativeBackgroundState()
      void refreshFloatingWindowState()
      void syncNativeNotificationToggleState()
    }
  } else if (tab === 'instances') {
    loadInstances({ silent: true })
  }
}

// ===== 复制剪贴板（兼容 HTTP 局域网环境） =====

async function copyTextSafe(text) {
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      // 回落到 execCommand
    }
  }
  try {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.setAttribute('readonly', '')
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    const ok = document.execCommand('copy')
    ta.remove()
    return ok
  } catch {
    return false
  }
}

// ===== 启动流程与事件绑定 =====

async function enterAuthenticatedConsole({ keepPairModal = false } = {}) {
  el.consoleShell.hidden = false
  if (!keepPairModal) el.pairView.hidden = true
  renderAll()
  startPolling()
  await Promise.all([
    loadInstances(),
    probeHostRoutes({ allowAutoSwitch: !keepPairModal }),
  ])
  await ensureNativeNotificationDefaults()
}

async function syncNativeNotifications(explicitEnabled) {
  const native = getNativeBridge()
  if (!native || typeof native.getNotificationState !== 'function') return { enabled: false, granted: false }
  const cur = await native.getNotificationState().catch(() => ({ enabled: false, granted: false }))
  const wantEnabled = explicitEnabled !== undefined ? Boolean(explicitEnabled) : Boolean(cur.enabled)
  const host = getCurrentHostRecord()
  const origins = [
    state.activeOrigin,
    host?.endpoints?.lan,
    host?.endpoints?.custom,
    host?.endpoints?.tunnel,
    host?.activeEndpoint,
  ]
    .map(normalizeOrigin)
    .filter((u, i, arr) => u && arr.indexOf(u) === i)

  let res = { enabled: false, granted: Boolean(cur.granted) }
  if (wantEnabled && state.activeHostId && origins.length) {
    res = await native.configureNotifications({
      enabled: true,
      hostId: state.activeHostId,
      hostName: host?.hostName || '',
      origins,
    })
  } else if (!wantEnabled) {
    res = await native.configureNotifications({
      enabled: false,
      hostId: state.activeHostId || '',
      hostName: host?.hostName || '',
      origins,
    })
  }
  if (el.nativeNotifyToggle) {
    el.nativeNotifyToggle.checked = Boolean(res.enabled)
  }
  return res
}

/** 后台常驻状态（忽略电池优化）：国产 ROM 不申请这一项，前台服务随时会被清掉。 */
async function refreshNativeBackgroundState() {
  if (!isNativeApp()) return null
  const native = getNativeBridge()
  if (!native || typeof native.getBackgroundState !== 'function') return null
  const state = await native.getBackgroundState().catch(() => null)
  if (!state) return null
  const allowed = Boolean(state.ignoringBatteryOptimizations)
  if (el.nativeBgDesc) {
    el.nativeBgDesc.textContent = allowed ? t('nativeBgDescOn') : t('nativeBgDescOff')
  }
  if (el.nativeBgBtn) {
    el.nativeBgBtn.textContent = t('nativeBgBtn')
    el.nativeBgBtn.hidden = allowed
  }
  return state
}

async function requestNativeBackgroundPermission() {
  const native = getNativeBridge()
  if (!native || typeof native.requestBackgroundPermission !== 'function') return null
  const res = await native.requestBackgroundPermission().catch(() => null)
  if (res && !res.ignoringBatteryOptimizations && res.requested) {
    showToast(t('nativeBgRequested'))
  }
  return res
}

/** 打开设置页时把原生通知开关同步成真实状态（默认开启后可能已自动启动）。 */
async function syncNativeNotificationToggleState() {
  const native = getNativeBridge()
  if (!native || typeof native.getNotificationState !== 'function') return
  const state = await native.getNotificationState().catch(() => null)
  if (state && el.nativeNotifyToggle) {
    el.nativeNotifyToggle.checked = Boolean(state.enabled)
  }
}

/** 系统悬浮窗（悬浮球）：默认关闭，开启前必须先拿到「显示在其他应用上层」权限。 */
async function refreshFloatingWindowState() {
  if (!isNativeApp()) return null
  const native = getNativeBridge()
  if (!native || typeof native.getFloatingWindowState !== 'function') return null
  const state = await native.getFloatingWindowState().catch(() => null)
  if (!state) return null
  if (el.nativePillToggle) {
    el.nativePillToggle.checked = Boolean(state.enabled)
  }
  return state
}

async function enableFloatingWindowWithPermission() {
  const native = getNativeBridge()
  if (!native) return false
  const perm = await native.requestOverlayPermission().catch(() => null)
  if (!perm?.granted) {
    lsSet(STORAGE.nativeOverlayPending, '1')
    showToast(t('nativePillNeedPermission'))
    if (el.nativePillToggle) el.nativePillToggle.checked = false
    return false
  }
  const res = await native.setFloatingWindowEnabled(true).catch(() => null)
  if (el.nativePillToggle) el.nativePillToggle.checked = Boolean(res?.enabled)
  if (res?.enabled) {
    showToast(t('nativePillOn'))
  } else {
    showToast(t('nativePillFailed'), { error: true })
  }
  return Boolean(res?.enabled)
}

/** 从系统授权页返回后，如果刚申请过悬浮窗权限且已授权，就自动打开悬浮球。 */
async function resumeFloatingWindowIfPending() {
  if (!isNativeApp() || lsGet(STORAGE.nativeOverlayPending, '0') !== '1') return
  const native = getNativeBridge()
  if (!native || typeof native.getFloatingWindowState !== 'function') return
  const state = await native.getFloatingWindowState().catch(() => null)
  if (!state?.granted) {
    // 用户没给权限：清掉待办，设置页保持关闭，避免以后再回来“自动打开”。
    lsSet(STORAGE.nativeOverlayPending, '0')
    return
  }
  lsSet(STORAGE.nativeOverlayPending, '0')
  const res = await native.setFloatingWindowEnabled(true).catch(() => null)
  if (res?.enabled) {
    if (el.nativePillToggle) el.nativePillToggle.checked = true
    showToast(t('nativePillGrantedLater'))
  }
}

/**
 * 系统通知默认开启：前台拿到活跃主机后自动申请通知权限并启动后台同步，
 * 用户显式关掉后写入 localStorage，之后不再自动打开。
 */
async function ensureNativeNotificationDefaults() {
  if (!isNativeApp() || state.notifyDefaultsApplied) return
  const native = getNativeBridge()
  if (!native) return
  state.notifyDefaultsApplied = true
  if (lsGet(STORAGE.nativeNotifyPref, 'on') === 'off') {
    void refreshNativeBackgroundState()
    return
  }
  const res = await syncNativeNotifications(true).catch(() => null)
  if (res?.enabled) {
    if (lsGet(STORAGE.nativeBgAsked, '0') !== '1') {
      lsSet(STORAGE.nativeBgAsked, '1')
      void requestNativeBackgroundPermission()
    } else {
      void refreshNativeBackgroundState()
    }
  } else {
    void refreshNativeBackgroundState()
  }
}

async function bootstrapNative() {
  const native = getNativeBridge()
  native.onDeepLink((rawUrl) => {
    const parsed = parsePairingText(rawUrl)
    if (!parsed || !parsed.code) return
    state.pendingUrlPair = parsed
    const canAuto = hasPairServerCandidate(parsed)
    showPairView({ modal: state.authenticated, pairPayload: parsed, autoSubmit: canAuto })
    if (canAuto) {
      void submitPairNow()
    }
  })

  if (!state.hosts.length) {
    state.authenticated = false
    showPairView({ modal: false })
    return
  }

  const host = state.hosts.find((h) => state.activeHostId && h.hostId === state.activeHostId) || state.hosts[0]
  state.activeHostId = host.hostId
  lsSet(STORAGE.activeHostId, host.hostId)
  const token = await native.getHostToken(host.hostId)
  state.activeToken = token || ''

  const candidates = [
    host.endpoints?.lan,
    host.endpoints?.custom,
    host.endpoints?.tunnel,
    host.activeEndpoint,
  ]
    .map(normalizeOrigin)
    .filter((u, i, arr) => u && arr.indexOf(u) === i)

  if (candidates.length > 1) {
    const probeResults = await Promise.all(candidates.map((url) => probeSingleEndpoint({ url, type: 'custom', isCurrent: false })))
    const fastest = probeResults
      .filter((r) => r.status === 'ok' && Number.isFinite(r.rttMs))
      .sort((a, b) => a.rttMs - b.rttMs)[0]
    state.activeOrigin = fastest ? fastest.url : (host.activeEndpoint || candidates[0])
  } else {
    state.activeOrigin = candidates[0] || ''
  }

  if (!state.activeOrigin || !state.activeToken) {
    state.authenticated = false
    showPairView({ modal: false })
    if (state.activeOrigin) {
      el.pairServerUrlInput.value = state.activeOrigin
      updatePairServerHint()
    }
    return
  }

  const [healthRes, meRes] = await Promise.allSettled([
    apiFetch('/_dshx/api/health', { skipAuthHandling: true, timeoutMs: 4000, token: '' }),
    apiFetch('/_dshx/api/me', { skipAuthHandling: true, timeoutMs: 4000 }),
  ])

  if (healthRes.status === 'fulfilled' && healthRes.value?.ok) {
    state.health = healthRes.value
  }
  if (meRes.status === 'fulfilled' && meRes.value?.device) {
    state.authenticated = true
    state.me = meRes.value
    const hostInfo = meRes.value.host || {}
    upsertSavedHost(state.hosts, {
      hostId: hostInfo.hostId || host.hostId,
      hostName: hostInfo.hostName || host.hostName || t('defaultHostName'),
      origin: state.activeOrigin,
      endpoints: {
        lan: hostInfo.endpoints?.lan || host.endpoints?.lan || '',
        tunnel: hostInfo.endpoints?.tunnel || state.health?.tunnel?.publicUrl || host.endpoints?.tunnel || '',
        custom: hostInfo.endpoints?.custom || host.endpoints?.custom || '',
      },
    })
    saveHosts(state.hosts)
    await syncNativeNotifications()
    await ensureAppVersionLoaded()
    await enterAuthenticatedConsole()
    setTimeout(() => { void checkAppUpdate({ silent: true }) }, 1800)
    return
  }

  state.authenticated = false
  showPairView({ modal: false, errorMessage: meRes.status === 'rejected' && meRes.reason?.status === 401 ? t('sessionExpired') : '' })
  if (state.activeOrigin) {
    el.pairServerUrlInput.value = state.activeOrigin
    updatePairServerHint()
  }
}

async function bootstrap() {
  applyTheme(state.theme)
  applyLanguage(state.lang)

  if (isNativeApp()) {
    await bootstrapNative()
    return
  }

  // 注册 Service Worker（限定在 /_dshx/m/ 作用域，绝不接管上游 dsh 路径）
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/_dshx/m/sw.js', { scope: '/_dshx/m/' }).catch(() => {})
  }

  state.pendingUrlPair = parseUrlPairing()

  // 并行拉取公开健康信息与当前设备会话状态
  const [healthRes, meRes] = await Promise.allSettled([
    apiFetch('/_dshx/api/health', { skipAuthHandling: true, timeoutMs: 4000 }),
    apiFetch('/_dshx/api/me', { skipAuthHandling: true, timeoutMs: 4000 }),
  ])

  if (healthRes.status === 'fulfilled' && healthRes.value?.ok) {
    state.health = healthRes.value
  }

  // 若携带了 #pair= / ?pair= 扫码参数，自动发起配对并直达控制台（失败时留在配对卡片提示）
  if (state.pendingUrlPair) {
    if (meRes.status === 'fulfilled' && meRes.value?.device) {
      state.authenticated = true
      state.me = meRes.value
      const hostInfo = meRes.value.host || {}
      upsertSavedHost(state.hosts, {
        hostId: hostInfo.hostId || state.health?.hostId || window.location.origin,
        hostName: hostInfo.hostName || state.health?.hostName || t('defaultHostName'),
        endpoints: {
          lan: hostInfo.endpoints?.lan || '',
          tunnel: hostInfo.endpoints?.tunnel || state.health?.tunnel?.publicUrl || '',
          custom: hostInfo.endpoints?.custom || '',
        },
      })
      saveHosts(state.hosts)
      showPairView({ modal: true, pairPayload: state.pendingUrlPair, autoSubmit: true })
      const ok = await submitPairNow()
      if (!ok) {
        await enterAuthenticatedConsole({ keepPairModal: true })
      }
    } else {
      showPairView({ modal: false, pairPayload: state.pendingUrlPair, autoSubmit: true })
      await submitPairNow()
    }
    return
  }

  if (meRes.status === 'fulfilled' && meRes.value?.device) {
    state.authenticated = true
    state.me = meRes.value
    const hostInfo = meRes.value.host || {}
    upsertSavedHost(state.hosts, {
      hostId: hostInfo.hostId || state.health?.hostId || window.location.origin,
      hostName: hostInfo.hostName || state.health?.hostName || t('defaultHostName'),
      endpoints: {
        lan: hostInfo.endpoints?.lan || '',
        tunnel: hostInfo.endpoints?.tunnel || state.health?.tunnel?.publicUrl || '',
        custom: hostInfo.endpoints?.custom || '',
      },
    })
    saveHosts(state.hosts)
    await enterAuthenticatedConsole()
    return
  }

  // 未认证：进入配对页
  state.authenticated = false
  showPairView({ modal: false })
}

function bindEvents() {
  // 系统暗色偏好变化时跟随更新
  window.matchMedia?.('(prefers-color-scheme: dark)').addEventListener('change', () => {
    if (state.theme === 'auto') applyTheme('auto')
  })

  // 顶部主机切换
  el.hostSelect.addEventListener('change', () => {
    const val = el.hostSelect.value
    if (val === '__add__') {
      renderHostSelect()
      showPairView({ modal: true })
      return
    }
    const targetHost = state.hosts.find((h) => h.hostId === val)
    if (targetHost && (isNativeApp() ? targetHost.hostId !== state.activeHostId : !hostContainsOrigin(targetHost, getActiveOrigin()))) {
      switchToSavedHost(targetHost)
    }
  })

  // 顶部连接胶囊点击直达设置里的测速面板
  el.connChip.addEventListener('click', () => {
    switchTab('settings')
    probeHostRoutes({ manual: true })
  })

  el.refreshBtn.addEventListener('click', () => refreshCurrentTab({ manual: true }))

  // 底部 Tab 切换
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab))
  })

  // 日志页交互
  el.logInstanceSelect.addEventListener('change', () => {
    state.selectedLogKey = el.logInstanceSelect.value
    if (state.selectedLogKey) lsSet(STORAGE.lastLogKey, state.selectedLogKey)
    loadLogs()
  })

  el.logRefreshBtn.addEventListener('click', () => loadLogs())

  el.logAutoRefreshBtn.addEventListener('click', () => {
    state.logAutoRefresh = !state.logAutoRefresh
    el.logAutoRefreshBtn.setAttribute('aria-pressed', String(state.logAutoRefresh))
  })

  el.logAutoScrollBtn.addEventListener('click', () => {
    state.logAutoScroll = !state.logAutoScroll
    el.logAutoScrollBtn.setAttribute('aria-pressed', String(state.logAutoScroll))
    if (state.logAutoScroll) {
      el.logOutput.scrollTop = el.logOutput.scrollHeight
    }
  })

  // 用户手动上滑阅读历史日志时暂停自动滚底，拉回底部自动恢复
  el.logOutput.addEventListener('scroll', () => {
    const gap = el.logOutput.scrollHeight - el.logOutput.scrollTop - el.logOutput.clientHeight
    const nearBottom = gap < 28
    if (!nearBottom && state.logAutoScroll) {
      state.logAutoScroll = false
      el.logAutoScrollBtn.setAttribute('aria-pressed', 'false')
    }
  }, { passive: true })

  el.logCopyBtn.addEventListener('click', async () => {
    const text = state.logLines.join('\n')
    const ok = await copyTextSafe(text)
    showToast(ok ? t('logsCopied') : t('logsCopyFailed'), { error: !ok })
  })

  // 设置页：测速选路 & 自定义地址 & 自动切路
  el.probeRoutesBtn.addEventListener('click', () => probeHostRoutes({ allowAutoSwitch: false, manual: true }))

  el.customEndpointForm.addEventListener('submit', (e) => {
    e.preventDefault()
    const raw = el.customEndpointInput.value.trim()
    const norm = raw ? normalizeOrigin(raw) : ''
    if (raw && !norm) {
      showToast(t('invalidUrl'), { error: true })
      return
    }
    const host = getCurrentHostRecord()
    upsertSavedHost(state.hosts, {
      hostId: host.hostId,
      hostName: host.hostName,
      endpoints: { custom: norm },
      overwriteCustom: true,
    })
    saveHosts(state.hosts)
    showToast(t('saved'))
    probeHostRoutes({ allowAutoSwitch: false })
  })

  el.autoSwitchToggle.addEventListener('change', () => {
    state.autoSwitch = el.autoSwitchToggle.checked
    lsSet(STORAGE.autoSwitch, state.autoSwitch ? '1' : '0')
  })

  el.addHostBtn.addEventListener('click', () => showPairView({ modal: true }))
  el.nativeUpdateBtn?.addEventListener('click', () => {
    if (state.appUpdate.status === 'available' && state.appUpdate.downloadUrl) {
      void startAppUpdateDownload()
    } else {
      void checkAppUpdate({ silent: false })
    }
  })
  el.nativeNotifyToggle?.addEventListener('change', async () => {
    const desired = Boolean(el.nativeNotifyToggle.checked)
    try {
      const res = await syncNativeNotifications(desired)
      if (desired && !res.granted) {
        showToast(t('nativeNotifyPermDenied'), { error: true })
        return
      }
      lsSet(STORAGE.nativeNotifyPref, desired ? 'on' : 'off')
      showToast(res.enabled ? t('nativeNotifyEnabled') : t('nativeNotifyDisabled'))
      if (desired && lsGet(STORAGE.nativeBgAsked, '0') !== '1') {
        lsSet(STORAGE.nativeBgAsked, '1')
        void requestNativeBackgroundPermission()
      } else {
        void refreshNativeBackgroundState()
      }
    } catch (err) {
      el.nativeNotifyToggle.checked = !desired
      showToast(t('actionFailed', { msg: err?.message || 'Error' }), { error: true })
    }
  })
  el.nativeBgBtn?.addEventListener('click', async () => {
    try {
      await requestNativeBackgroundPermission()
      const state = await refreshNativeBackgroundState()
      if (state?.ignoringBatteryOptimizations) {
        showToast(t('nativeBgGranted'))
      }
    } catch (err) {
      showToast(t('actionFailed', { msg: err?.message || 'Error' }), { error: true })
    }
  })
  el.nativePillToggle?.addEventListener('change', async () => {
    const desired = Boolean(el.nativePillToggle.checked)
    const native = getNativeBridge()
    if (!native) return
    try {
      if (!desired) {
        await native.setFloatingWindowEnabled(false)
        showToast(t('nativePillOff'))
        return
      }
      await enableFloatingWindowWithPermission()
    } catch (err) {
      el.nativePillToggle.checked = false
      showToast(t('actionFailed', { msg: err?.message || 'Error' }), { error: true })
    }
  })
  el.nativeNotifyTestBtn?.addEventListener('click', async () => {
    try {
      const res = await syncNativeNotifications(true)
      if (!res.granted) {
        showToast(t('nativeNotifyPermDenied'), { error: true })
        return
      }
      await apiFetch('/_dshx/api/notices/test', { method: 'POST' })
      showToast(t('nativeNotifyTestSent'))
    } catch (err) {
      showToast(t('actionFailed', { msg: err?.message || 'Error' }), { error: true })
    }
  })
  el.unpairSelfBtn.addEventListener('click', () => unpairSelf())

  // 主题与语言切换
  document.querySelectorAll('[data-theme-opt]').forEach((btn) => {
    btn.addEventListener('click', () => applyTheme(btn.dataset.themeOpt))
  })
  document.querySelectorAll('[data-lang-opt]').forEach((btn) => {
    btn.addEventListener('click', () => applyLanguage(btn.dataset.langOpt))
  })

  // 配对页顶栏快捷切换
  el.pairLangBtn.addEventListener('click', () => {
    applyLanguage(state.lang === 'zh' ? 'en' : 'zh')
  })
  el.pairThemeBtn.addEventListener('click', () => {
    const isDark = document.documentElement.dataset.colorScheme === 'dark'
    applyTheme(isDark ? 'light' : 'dark')
  })

  el.pairCloseBtn.addEventListener('click', () => {
    if (state.authenticated) hidePairView()
  })
  el.pairView.addEventListener('click', (e) => {
    if (e.target === el.pairView && state.pairModalOpen && state.authenticated) hidePairView()
  })
  el.pairServerUrlInput.addEventListener('input', updatePairServerHint)
  el.pairScanQrBtn?.addEventListener('click', async () => {
    const native = getNativeBridge()
    if (!native) return
    el.pairError.hidden = true
    try {
      const res = await native.scanQr()
      if (!res || res.cancelled) {
        return
      }
      const parsed = parsePairingText(res.text || '')
      if (!parsed || !parsed.code) {
        setPairManualExpanded(true)
        el.pairError.textContent = t('scanQrFailed')
        el.pairError.hidden = false
        return
      }
      state.pendingUrlPair = parsed
      const canAuto = hasPairServerCandidate(parsed)
      showPairView({ modal: state.pairModalOpen, pairPayload: parsed, autoSubmit: canAuto })
      if (canAuto) {
        await submitPairNow()
      } else {
        el.pairError.textContent = t('pairServerRequired')
        el.pairError.hidden = false
        el.pairServerUrlInput.focus()
      }
    } catch (err) {
      setPairManualExpanded(true)
      el.pairError.textContent = err?.message || t('scanQrFailed')
      el.pairError.hidden = false
    }
  })
  el.pairManualToggle?.addEventListener('click', () => {
    const isExpanded = !el.pairForm.hidden
    setPairManualExpanded(!isExpanded)
    if (!isExpanded) {
      el.pairCodeInput.focus()
    }
  })
  el.pairForm.addEventListener('submit', handlePairSubmit)

  // 确认弹窗
  el.confirmCancelBtn.addEventListener('click', () => closeConfirm(false))
  el.confirmOkBtn.addEventListener('click', () => closeConfirm(true))
  el.confirmDialog.addEventListener('click', (e) => {
    if (e.target === el.confirmDialog) closeConfirm(false)
  })

  // PWA 安装引导弹窗与浏览器安装事件
  el.pwaSettingsBtn.addEventListener('click', () => {
    const scenario = detectPwaScenario()
    if (scenario !== 'installed') {
      buildPwaScenarioDescriptor(scenario).onPrimaryAction()
    }
  })
  el.pwaGuideCloseBtn.addEventListener('click', closePwaGuideDialog)
  el.pwaGuideDialog.addEventListener('click', (e) => {
    if (e.target === el.pwaGuideDialog) closePwaGuideDialog()
  })
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !el.pwaGuideDialog.hidden) {
      closePwaGuideDialog()
    }
  })

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault()
    // 临时体验域名重启即失效：拦下原生安装弹窗并不存储 prompt，防止引导用户装失效图标
    if (isEphemeralTunnelHost(window.location.hostname)) return
    state.deferredInstallPrompt = e
    renderPwaGuideUI()
  })

  window.addEventListener('appinstalled', () => {
    state.pwaInstalled = true
    state.deferredInstallPrompt = null
    closePwaGuideDialog()
    renderPwaGuideUI()
    renderFooterNote()
    showToast(t('pwaInstalledToast'))
  })

  window.matchMedia?.('(display-mode: standalone)').addEventListener('change', (e) => {
    state.pwaInstalled = Boolean(e.matches || window.navigator.standalone === true)
    renderPwaGuideUI()
    renderFooterNote()
  })

  // 页面从后台切回前台时立即刷新状态与路由延迟
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && state.authenticated) {
      refreshCurrentTab({ manual: false })
      if (isNativeApp()) {
        void refreshNativeBackgroundState()
        void refreshFloatingWindowState()
        void resumeFloatingWindowIfPending()
      }
    }
  })
}

bindEvents()
bootstrap()
