// DSH-X 手机版 PWA 主逻辑（纯原生 ESM，零第三方依赖）
// 负责扫码/手工配对、多主机与多链路并发测速选路、实例启停、日志查看与设备管理。

import { detectInitialLang as detectMobileLang, linkTypeLabel as formatLinkTypeLabel, translate } from './i18n.js'
import {
  buildCandidateEndpoints,
  canAutoRedirectNow,
  classifyEndpointType,
  hostContainsOrigin,
  isEphemeralTunnelHost,
  isMixedContentUrl,
  normalizeOrigin,
  parseUrlPairing,
  probeSingleEndpoint,
  redirectToEndpoint,
  selectSmartRoute,
  upsertSavedHost,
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
  theme: 'dshx_mobile_theme',
  lang: 'dshx_mobile_lang',
  autoSwitch: 'dshx_mobile_auto_switch',
  lastLogKey: 'dshx_mobile_last_log_key',
  pwaDismissed: 'dshx_mobile_pwa_dismissed',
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
  authenticated: false,
  pairModalOpen: false,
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
  instancesTimer: null,
  logsTimer: null,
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
  pwaBanner: document.getElementById('pwaBanner'),
  pwaBannerTitle: document.getElementById('pwaBannerTitle'),
  pwaBannerSub: document.getElementById('pwaBannerSub'),
  pwaBannerActions: document.getElementById('pwaBannerActions'),

  runningCount: document.getElementById('runningCount'),
  runningList: document.getElementById('runningList'),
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
  if (meta) meta.setAttribute('content', dark ? '#18181b' : '#eef3fd')
  document.querySelectorAll('[data-theme-opt]').forEach((btn) => {
    btn.setAttribute('aria-pressed', String(btn.dataset.themeOpt === normalized))
  })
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
  el.pairServerUrlInput.placeholder = t('serverUrlPlaceholder', { origin: window.location.origin })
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

async function apiFetch(path, { method = 'GET', body, timeoutMs = 10000, skipAuthHandling = false } = {}) {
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
  const origin = normalizeOrigin(window.location.origin)
  const hostId = state.me?.host?.hostId || state.health?.hostId || ''
  let host = state.hosts.find((h) => (hostId && h.hostId === hostId) || hostContainsOrigin(h, origin))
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
  el.routeBannerActions.replaceChildren(
    createEl('a', {
      class: 'btn btn-sm btn-primary',
      href: `${targetUrl}/_dshx/m/`,
      text: actionLabel,
    }),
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
      clearMobileApiCache()
      state.authenticated = false
      state.me = null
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
  clearMobileApiCache()
  state.authenticated = false
  state.me = null
  stopPolling()
  showPairView({ modal: false })
}

// ===== 配对视图与提交 =====

function updatePairServerHint() {
  const val = el.pairServerUrlInput.value.trim()
  const targetOrigin = normalizeOrigin(val)
  if (targetOrigin && targetOrigin !== window.location.origin) {
    el.pairServerHint.textContent = t('serverUrlHintCross')
  } else {
    el.pairServerHint.textContent = t('serverUrlHintCurrent', { origin: window.location.origin })
  }
}

function showPairView({ modal = false, pairPayload = null, errorMessage = '' } = {}) {
  state.pairModalOpen = modal
  el.pairView.hidden = false
  el.pairView.classList.toggle('as-modal', modal)
  el.pairTopbar.hidden = modal
  el.pairCloseBtn.hidden = !modal
  el.consoleShell.hidden = !modal

  el.pairTitle.textContent = modal ? t('pairAddTitle') : t('pairTitle')
  el.pairSubtitle.textContent = t('pairSubtitle')

  if (pairPayload && pairPayload.code) {
    el.pairCodeInput.value = pairPayload.code
    el.pairAutoNotice.hidden = false
    el.pairAutoNoticeText.textContent = pairPayload.hostName
      ? t('pairAutoRecognizedHost', { host: pairPayload.hostName })
      : t('pairAutoRecognized')
    if (pairPayload.deviceName) {
      el.pairDeviceNameInput.value = pairPayload.deviceName
    }
    if (pairPayload.serverUrl && pairPayload.serverUrl !== window.location.origin) {
      el.pairServerUrlInput.value = pairPayload.serverUrl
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

async function handlePairSubmit(event) {
  event.preventDefault()
  el.pairError.hidden = true

  const code = el.pairCodeInput.value.trim()
  const deviceName = el.pairDeviceNameInput.value.trim() || deviceProfile.defaultName
  const rawServer = el.pairServerUrlInput.value.trim()

  if (!code) {
    el.pairError.textContent = t('pairFailed')
    el.pairError.hidden = false
    return
  }

  if (rawServer) {
    const targetOrigin = normalizeOrigin(rawServer)
    if (!targetOrigin) {
      el.pairError.textContent = t('invalidUrl')
      el.pairError.hidden = false
      return
    }
    // 跨主机配对必须跳转到目标源发起同源 POST，否则浏览器不会为目标域种下 SameSite=Lax HttpOnly Cookie；
    // 改用 URL hash 传递一次性配对码，避免进入 HTTP 请求行、代理日志或 Referer
    if (targetOrigin !== window.location.origin) {
      const target = new URL('/_dshx/m/', targetOrigin)
      const hashParams = new URLSearchParams()
      hashParams.set('pair', code)
      hashParams.set('name', deviceName)
      target.hash = hashParams.toString()
      window.location.href = target.toString()
      return
    }
  }

  el.pairSubmitBtn.disabled = true
  el.pairSubmitBtn.textContent = t('pairing')

  try {
    const data = await apiFetch('/_dshx/api/pair/complete', {
      method: 'POST',
      skipAuthHandling: true,
      body: {
        code,
        deviceName,
        platform: deviceProfile.platform,
        deviceKey: state.deviceKey,
      },
    })

    const qrEndpoints = state.pendingUrlPair?.endpoints || {}
    const hostInfo = data.host || {}
    const mergedHost = upsertSavedHost(state.hosts, {
      hostId: hostInfo.hostId || state.pendingUrlPair?.hostId || state.health?.hostId || window.location.origin,
      hostName: hostInfo.hostName || state.pendingUrlPair?.hostName || state.health?.hostName || t('defaultHostName'),
      endpoints: {
        lan: hostInfo.endpoints?.lan || qrEndpoints.lan || '',
        tunnel: hostInfo.endpoints?.tunnel || qrEndpoints.tunnel || state.health?.tunnel?.publicUrl || '',
        custom: hostInfo.endpoints?.custom || qrEndpoints.custom || '',
      },
    })
    saveHosts(state.hosts)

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
  } catch (err) {
    if (err && err.status === 429) {
      el.pairError.textContent = t('rateLimited', { s: err.retryAfterSec || 30 })
    } else {
      el.pairError.textContent = (err && err.message && err.status >= 400 && err.status < 500)
        ? err.message
        : t('pairFailed')
    }
    el.pairError.hidden = false
  } finally {
    el.pairSubmitBtn.disabled = false
    el.pairSubmitBtn.textContent = t('pairSubmit')
  }
}

// ===== 渲染函数 =====

function renderHostSelect() {
  const origin = normalizeOrigin(window.location.origin)
  const currentHost = getCurrentHostRecord()
  const options = []

  const list = state.hosts.length ? state.hosts : [currentHost]
  for (const h of list) {
    const isCur = h.hostId === currentHost.hostId || hostContainsOrigin(h, origin)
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
  const curType = current?.type || classifyEndpointType(window.location.origin, host.endpoints)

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

function renderInstancesLoading() {
  el.runningList.replaceChildren(
    createEl('div', { class: 'skeleton-card' }),
    createEl('div', { class: 'skeleton-card' })
  )
  el.launchesList.replaceChildren(createEl('div', { class: 'skeleton-card' }))
}

function renderInstancesTab() {
  el.runningCount.textContent = String(state.instances.length)
  el.launchesCount.textContent = String(state.launches.length)

  if (state.instancesError && !state.instances.length && !state.launches.length) {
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

  // 渲染运行中实例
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
        inst.version && inst.profile ? `${inst.version} · ${inst.profile}` : (inst.key || 'DSH')
      const uptime = formatRelativeDuration(inst.startedAt)

      const badges = [
        createEl('span', { class: `badge ${target.cls}`, text: target.label }),
        createEl('span', { class: `badge ${isReady ? 'status-running' : 'status-starting'}` }, [
          createEl('span', { class: 'badge-dot' }),
          isReady ? t('statusRunning') : t('statusStarting'),
        ]),
      ]
      if (isActive) {
        badges.push(createEl('span', { class: 'badge status-active', text: t('statusActive') }))
      }

      const openHref = `/_dshx/open/${encodeURIComponent(inst.key)}`

      return createEl('article', { class: `card instance-card${isActive ? ' is-active' : ''}` }, [
        createEl('div', { class: 'instance-top' }, [
          createEl('div', { class: 'instance-title-group' }, [
            createEl('h3', { class: 'instance-name', text: titleText }),
            createEl('div', { class: 'meta-row' }, badges),
            uptime
              ? createEl('div', { class: 'instance-sub', text: `${t('uptimePrefix')} ${uptime}` })
              : null,
          ]),
        ]),
        createEl('div', { class: 'instance-actions' }, [
          createEl('a', {
            class: 'btn btn-primary',
            href: openHref,
          }, [
            createSvgIcon(['M15 3h6v6', 'M10 14 21 3', 'M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6']),
            t('enterDsh'),
          ]),
          createEl('button', {
            type: 'button',
            class: 'btn btn-ghost btn-icon-only',
            title: t('viewLogs'),
            'aria-label': t('viewLogs'),
            onClick: () => {
              state.selectedLogKey = inst.key
              lsSet(STORAGE.lastLogKey, inst.key)
              switchTab('logs')
            },
          }, [
            createSvgIcon(['M4 17l6-6-6-6', 'M12 19h8']),
          ]),
          createEl('button', {
            type: 'button',
            class: 'btn btn-danger',
            disabled: isStopping,
            text: isStopping ? t('stopping') : t('stop'),
            onClick: () => stopInstance(inst),
          }),
        ]),
      ])
    })
    el.runningList.replaceChildren(...nodes)
  }

  // 渲染已配置启动项
  if (!state.launches.length) {
    el.launchesList.replaceChildren(
      createEl('div', { class: 'empty-state' }, [
        createEl('p', { class: 'empty-title', text: t('noLaunchesTitle') }),
        createEl('p', { class: 'empty-desc', text: t('noLaunchesDesc') }),
      ])
    )
  } else {
    const nodes = state.launches.map((launch) => {
      const idKey = launch.id || `${launch.version}@${launch.profile}`
      const isStarting = state.pendingStartIds.has(idKey)
      const isRunning = Boolean(launch.runningKey)
      const target = formatTargetInfo(launch.target)
      const name = launch.name || `${launch.version || ''} · ${launch.profile || ''}`.trim()

      const meta = [
        launch.version ? createEl('span', { class: 'badge mono', text: launch.version }) : null,
        launch.profile ? createEl('span', { class: 'badge', text: launch.profile }) : null,
        createEl('span', { class: `badge ${target.cls}`, text: target.label }),
        isRunning
          ? createEl('span', { class: 'badge status-running' }, [
              createEl('span', { class: 'badge-dot' }),
              t('statusRunning'),
            ])
          : null,
      ]

      const actionBtn = isRunning
        ? createEl('a', {
            class: 'btn btn-primary',
            href: `/_dshx/open/${encodeURIComponent(launch.runningKey)}`,
            text: t('enterDsh'),
          })
        : createEl('button', {
            type: 'button',
            class: 'btn btn-primary',
            disabled: isStarting,
            text: isStarting ? t('starting') : t('start'),
            onClick: () => startLaunch(launch),
          })

      return createEl('article', { class: 'card instance-card' }, [
        createEl('div', { class: 'instance-top' }, [
          createEl('div', { class: 'instance-title-group' }, [
            createEl('h3', { class: 'instance-name', text: name }),
            createEl('div', { class: 'meta-row' }, meta),
          ]),
        ]),
        createEl('div', { class: 'instance-actions' }, [actionBtn]),
      ])
    })
    el.launchesList.replaceChildren(...nodes)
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
        createEl('a', {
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
  const origin = normalizeOrigin(window.location.origin)
  if (!state.hosts.length) {
    el.hostsList.replaceChildren(
      createEl('div', { class: 'list-row' }, [
        createEl('span', { class: 'row-sub', text: t('noSavedHosts') }),
      ])
    )
    return
  }

  const rows = state.hosts.map((host) => {
    const isCurrent = hostContainsOrigin(host, origin)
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
  const origin = normalizeOrigin(window.location.origin)
  const others = state.hosts.filter((h) => !hostContainsOrigin(h, origin))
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
  if (candidates.length === 1) {
    redirectToEndpoint(candidates[0])
    return
  }

  // 切换多主机时优先并发探测未受混合内容阻拦的端点，跳到最快可达地址
  const probeCandidates = candidates.map((url) => ({
    url,
    type: classifyEndpointType(url, host.endpoints),
    isCurrent: url === window.location.origin,
  }))
  const results = await Promise.all(probeCandidates.map(probeSingleEndpoint))
  const fastest = results
    .filter((r) => r.status === 'ok' && Number.isFinite(r.rttMs))
    .sort((a, b) => a.rttMs - b.rttMs)[0]

  redirectToEndpoint(fastest ? fastest.url : (host.activeEndpoint || candidates[0]))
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
    fallbackSearch: window.location.search,
  })
  if (nextUrl) window.location.href = nextUrl
}

function detectPwaScenario() {
  return resolvePwaScenario({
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

function renderPwaGuideUI() {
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
}

async function bootstrap() {
  applyTheme(state.theme)
  applyLanguage(state.lang)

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

  // 若携带了 ?pair= 扫码参数，优先弹出配对卡片让用户一键完成/轮换配对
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
      showPairView({ modal: true, pairPayload: state.pendingUrlPair })
      await enterAuthenticatedConsole({ keepPairModal: true })
    } else {
      showPairView({ modal: false, pairPayload: state.pendingUrlPair })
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
    if (targetHost && !hostContainsOrigin(targetHost, window.location.origin)) {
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
    }
  })
}

bindEvents()
bootstrap()
