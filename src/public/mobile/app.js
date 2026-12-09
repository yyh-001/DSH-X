/**
 * DSH-X 移动端统一轻壳入口（替代已彻底移除的旧版四栏控制台）：
 * - 在线且鉴权通过后，所有端（手机浏览器 / PWA / 平板 / Android App）统一进入 `/_dshx/app/` 原版自适应控制台；
 * - 未配对、离线断连重连、或原生 App 点击顶栏「主机」时，在同一套原版背景与磨砂卡片内完成：
 *   1. 扫码 / 链接 / 手动配对与一次性 #handoff= 跨链路交接；
 *   2. 断连离线重连、多链路测速切换、局域网 UDP 自动发现与免重扫更新地址；
 *   3. 原生 App 主机管理、后台通知、Android 16 实况胶囊通知（灵动岛 / Live Updates）、保活与 APK 自更新。
 */
import { detectInitialLang, linkTypeLabel, translate } from './i18n.js'
import {
  buildCandidateEndpoints,
  buildHostFromFallback,
  classifyEndpointType,
  getThemeColors,
  hostContainsOrigin,
  isGenuineDshxUnauthorized,
  isMixedContentUrl,
  normalizeFontPreset,
  normalizeFontScale,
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
  upsertSavedHost,
} from './routes.js'
import {
  buildHttpsSwitchUrl,
  detectPwaScenario,
  findStableHttpsEndpoint,
  isStandalonePwa,
} from './pwa-guide.js'

const STORAGE = {
  lang: 'dshx_mobile_lang',
  theme: 'dshx_mobile_theme',
  themePreset: 'dshx_mobile_theme_preset',
  fontPreset: 'dshx_mobile_font_preset',
  fontScale: 'dshx_mobile_font_scale',
  hosts: 'dshx_mobile_hosts_v1',
  activeHostId: 'dshx_mobile_active_host_id',
  deviceKey: 'dshx_mobile_device_key_v1',
  pwaBannerDismissed: 'dshx_mobile_pwa_dismissed_v1',
}

const GITHUB_RELEASES_API = 'https://api.github.com/repos/yyh-001/DSH-X/releases?per_page=8'
const RECONNECT_BACKOFF_MS = [5000, 8000, 15000, 25000]

const lsGet = (k, fallback = '') => {
  try {
    const v = localStorage.getItem(k)
    return v === null ? fallback : v
  } catch {
    return fallback
  }
}
const lsSet = (k, v) => {
  try { localStorage.setItem(k, String(v)) } catch { /* 忽略隐私模式限制 */ }
}

const getNativeBridge = () => (typeof window !== 'undefined' && window.DSHXNative && window.DSHXNative.isNative ? window.DSHXNative : null)
const isNativeApp = () => Boolean(getNativeBridge())

function createEl(tag, attrs = {}, children = []) {
  const node = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue
    if (k === 'class') node.className = String(v)
    else if (k === 'text') node.textContent = String(v)
    else if (k === 'onClick' && typeof v === 'function') node.addEventListener('click', v)
    else if (k === 'disabled') node.disabled = Boolean(v)
    else node.setAttribute(k, v === true ? '' : String(v))
  }
  for (const child of Array.isArray(children) ? children : [children]) {
    if (child === null || child === undefined || child === false) continue
    node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child)
  }
  return node
}

function getOrCreateDeviceKey() {
  let key = lsGet(STORAGE.deviceKey, '').trim()
  if (key) return key
  try {
    const bytes = new Uint8Array(12)
    crypto.getRandomValues(bytes)
    key = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  } catch {
    key = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  }
  lsSet(STORAGE.deviceKey, key)
  return key
}

function detectDefaultDeviceName() {
  if (isNativeApp()) return 'DSH-X Android'
  const ua = String(navigator.userAgent || '')
  if (/iPhone/i.test(ua)) return 'iPhone'
  if (/iPad/i.test(ua)) return 'iPad'
  if (/Android/i.test(ua)) return 'Android'
  return 'Mobile Web'
}

const state = {
  lang: detectInitialLang(lsGet(STORAGE.lang, ''), navigator.language),
  themeMode: lsGet(STORAGE.theme, 'auto') || 'auto',
  themePreset: normalizeThemePreset(lsGet(STORAGE.themePreset, 'ocean')),
  fontPreset: normalizeFontPreset(lsGet(STORAGE.fontPreset, 'system')),
  fontScale: normalizeFontScale(lsGet(STORAGE.fontScale, 'default')),
  view: 'pair', // 'pair' | 'reconnect' | 'hub'
  hosts: parseHostsJson(lsGet(STORAGE.hosts, '[]')),
  activeHostId: lsGet(STORAGE.activeHostId, ''),
  activeOrigin: '',
  activeToken: '',
  authenticated: false,
  health: null,
  me: null,
  probeResults: [],
  probing: false,
  online: false,
  sessionGen: 0,
  reconnectTimer: null,
  reconnectAttempt: 0,
  backdropLoaded: false,
  unifiedConsoleOpen: false,
  unifiedConsoleDismissed: false,
  addHostMode: false,
  pairingInFlight: false,
  pendingUrlPair: null,
  deferredInstallPrompt: null,
  notifyState: {
    enabled: false,
    granted: false,
    liveUpdatesEnabled: true,
    liveUpdatesSupported: false,
    canPostPromotedNotifications: false,
  },
  bgState: { ignoringBatteryOptimizations: true },
  appInfo: { versionName: '', versionCode: 0 },
  latestApkRelease: null,
  lastBackAt: 0,
  toastTimer: null,
}

const el = {
  metaThemeColor: document.getElementById('metaThemeColor'),
  headerHostChip: document.getElementById('headerHostChip'),
  headerHostDot: document.getElementById('headerHostDot'),
  headerHostName: document.getElementById('headerHostName'),
  headerConsoleBtn: document.getElementById('headerConsoleBtn'),
  langBtn: document.getElementById('langBtn'),
  themeBtn: document.getElementById('themeBtn'),
  pwaBanner: document.getElementById('pwaBanner'),
  pwaBannerTitle: document.getElementById('pwaBannerTitle'),
  pwaBannerSub: document.getElementById('pwaBannerSub'),
  pwaBannerActions: document.getElementById('pwaBannerActions'),
  reconnectView: document.getElementById('reconnectView'),
  reconnectDot: document.getElementById('reconnectDot'),
  reconnectTitle: document.getElementById('reconnectTitle'),
  reconnectHostBadge: document.getElementById('reconnectHostBadge'),
  reconnectSub: document.getElementById('reconnectSub'),
  reconnectRoutesWrap: document.getElementById('reconnectRoutesWrap'),
  reconnectLanBtn: document.getElementById('reconnectLanBtn'),
  reconnectRoutesList: document.getElementById('reconnectRoutesList'),
  reconnectRetryBtn: document.getElementById('reconnectRetryBtn'),
  reconnectUpdateAddrBtn: document.getElementById('reconnectUpdateAddrBtn'),
  reconnectHubBtn: document.getElementById('reconnectHubBtn'),
  hubView: document.getElementById('hubView'),
  hubAddHostBtn: document.getElementById('hubAddHostBtn'),
  hubHostsList: document.getElementById('hubHostsList'),
  nativeFeaturesCard: document.getElementById('nativeFeaturesCard'),
  notifyToggle: document.getElementById('notifyToggle'),
  notifyStatusDesc: document.getElementById('notifyStatusDesc'),
  liveUpdatesToggle: document.getElementById('liveUpdatesToggle'),
  liveUpdatesDesc: document.getElementById('liveUpdatesDesc'),
  liveUpdatesPermRow: document.getElementById('liveUpdatesPermRow'),
  liveUpdatesPermTitle: document.getElementById('liveUpdatesPermTitle'),
  liveUpdatesPermBtn: document.getElementById('liveUpdatesPermBtn'),
  liveUpdatesTestBtn: document.getElementById('liveUpdatesTestBtn'),
  bgStatusDesc: document.getElementById('bgStatusDesc'),
  bgPermBtn: document.getElementById('bgPermBtn'),
  appVersionDesc: document.getElementById('appVersionDesc'),
  appCheckUpdateBtn: document.getElementById('appCheckUpdateBtn'),
  appInstallUpdateBtn: document.getElementById('appInstallUpdateBtn'),
  appUpdateProgress: document.getElementById('appUpdateProgress'),
  pairView: document.getElementById('pairView'),
  pairTitle: document.getElementById('pairTitle'),
  pairSubtitle: document.getElementById('pairSubtitle'),
  pairCloseBtn: document.getElementById('pairCloseBtn'),
  pairScanQrBtn: document.getElementById('pairScanQrBtn'),
  pairAutoNotice: document.getElementById('pairAutoNotice'),
  pairAutoNoticeText: document.getElementById('pairAutoNoticeText'),
  pairManualToggle: document.getElementById('pairManualToggle'),
  pairForm: document.getElementById('pairForm'),
  pairServerGroup: document.getElementById('pairServerGroup'),
  pairServerUrlInput: document.getElementById('pairServerUrlInput'),
  pairDiscoverLanBtn: document.getElementById('pairDiscoverLanBtn'),
  pairLanChips: document.getElementById('pairLanChips'),
  pairServerHint: document.getElementById('pairServerHint'),
  pairCodeInput: document.getElementById('pairCodeInput'),
  pairDeviceNameInput: document.getElementById('pairDeviceNameInput'),
  pairError: document.getElementById('pairError'),
  pairSubmitBtn: document.getElementById('pairSubmitBtn'),
  pairSavedHostsBox: document.getElementById('pairSavedHostsBox'),
  pairSavedHostsList: document.getElementById('pairSavedHostsList'),
  modalBackdrop: document.getElementById('modalBackdrop'),
  modalTitle: document.getElementById('modalTitle'),
  modalBody: document.getElementById('modalBody'),
  modalInputWrap: document.getElementById('modalInputWrap'),
  modalInput: document.getElementById('modalInput'),
  modalError: document.getElementById('modalError'),
  modalCancelBtn: document.getElementById('modalCancelBtn'),
  modalOkBtn: document.getElementById('modalOkBtn'),
  toast: document.getElementById('toast'),
}

const t = (key, vars) => translate(state.lang, key, vars)

function nextSessionGen() {
  state.sessionGen += 1
  return state.sessionGen
}

function getActiveOrigin() {
  if (isNativeApp()) return normalizeOrigin(state.activeOrigin)
  return normalizeOrigin(window.location.origin)
}

function getHostCandidateEndpoints(host) {
  if (!host) return []
  // 原生 App 的 window.location.origin 为 Capacitor 内置的 https://localhost，必须显式传入实际活跃主机地址，
  // 防止把 https://localhost 污染进测速候选列表与后台通知轮询队列。
  const currentOrigin = isNativeApp()
    ? (getActiveOrigin() || normalizeOrigin(host.activeEndpoint || ''))
    : getActiveOrigin()
  return buildCandidateEndpoints(host, currentOrigin)
}

function compareSemver(a, b) {
  const parse = (raw) => {
    const clean = String(raw || '').trim().replace(/^v/i, '')
    const [core, pre = ''] = clean.split('-', 2)
    const parts = core.split('.').map((n) => Number.parseInt(n, 10) || 0)
    const rcMatch = pre.match(/^rc\.(\d+)$/i)
    return {
      major: parts[0] || 0,
      minor: parts[1] || 0,
      patch: parts[2] || 0,
      isPre: Boolean(pre),
      rc: rcMatch ? Number.parseInt(rcMatch[1], 10) : -1,
      pre,
    }
  }
  const va = parse(a)
  const vb = parse(b)
  for (const key of ['major', 'minor', 'patch']) {
    if (va[key] !== vb[key]) return va[key] > vb[key] ? 1 : -1
  }
  if (!va.isPre && !vb.isPre) return 0
  if (!va.isPre && vb.isPre) return 1
  if (va.isPre && !vb.isPre) return -1
  if (va.rc >= 0 && vb.rc >= 0 && va.rc !== vb.rc) return va.rc > vb.rc ? 1 : -1
  return va.pre.localeCompare(vb.pre)
}

function getCurrentHostRecord() {
  const origin = getActiveOrigin()
  if (state.activeHostId) {
    const byId = state.hosts.find((h) => h && h.hostId === state.activeHostId)
    if (byId) return byId
  }
  if (origin) {
    const byOrigin = state.hosts.find((h) => hostContainsOrigin(h, origin))
    if (byOrigin) return byOrigin
  }
  return state.hosts[0] || null
}

function syncNativeAppState(patch) {
  const native = getNativeBridge()
  if (!native || typeof native.saveAppState !== 'function') return
  void native.saveAppState(patch).catch(() => {})
}

function saveHosts(hosts) {
  state.hosts = hosts
  const json = JSON.stringify(hosts)
  lsSet(STORAGE.hosts, json)
  syncNativeAppState({ hostsJson: json })
}

function saveActiveHostId(hostId) {
  state.activeHostId = String(hostId || '').trim()
  lsSet(STORAGE.activeHostId, state.activeHostId)
  syncNativeAppState({ activeHostId: state.activeHostId })
}

function clearMobileApiCache() {
  try {
    if ('serviceWorker' in navigator && navigator.serviceWorker.controller) {
      navigator.serviceWorker.controller.postMessage({ type: 'CLEAR_API_CACHE' })
    }
  } catch { /* 忽略 */ }
}

function showToast(msg, { error = false, duration = 2600 } = {}) {
  if (!el.toast || !msg) return
  if (state.toastTimer) clearTimeout(state.toastTimer)
  el.toast.textContent = String(msg)
  el.toast.classList.toggle('is-error', Boolean(error))
  el.toast.hidden = false
  state.toastTimer = setTimeout(() => {
    el.toast.hidden = true
    state.toastTimer = null
  }, duration)
}

function applyAppearance() {
  const root = document.documentElement
  const dark = state.themeMode === 'dark'
    || (state.themeMode === 'auto' && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches)
  const colors = getThemeColors(state.themePreset, dark)
  root.lang = state.lang === 'en' ? 'en' : 'zh-CN'
  root.dataset.theme = state.themeMode
  root.dataset.colorScheme = dark ? 'dark' : 'light'
  root.dataset.themePreset = state.themePreset
  root.dataset.fontPreset = state.fontPreset
  root.dataset.fontScale = state.fontScale
  root.style.backgroundColor = colors.bg
  if (el.metaThemeColor) el.metaThemeColor.setAttribute('content', colors.bg)
  getNativeBridge()?.setStatusBarTheme?.(dark, colors.bg)
  if (el.langBtn) el.langBtn.textContent = state.lang === 'en' ? '中' : 'EN'
}

function maybeAdoptDesktopAppearance(appearance) {
  if (!appearance || typeof appearance !== 'object') return
  let changed = false
  if (appearance.themePreset) {
    const next = normalizeThemePreset(appearance.themePreset)
    if (next !== state.themePreset) {
      state.themePreset = next
      lsSet(STORAGE.themePreset, next)
      changed = true
    }
  }
  if (appearance.fontPreset) {
    const next = normalizeFontPreset(appearance.fontPreset)
    if (next !== state.fontPreset) {
      state.fontPreset = next
      lsSet(STORAGE.fontPreset, next)
      changed = true
    }
  }
  if (appearance.fontScale) {
    const next = normalizeFontScale(appearance.fontScale)
    if (next !== state.fontScale) {
      state.fontScale = next
      lsSet(STORAGE.fontScale, next)
      changed = true
    }
  }
  if (changed) {
    applyAppearance()
    syncNativeAppState({
      appearanceJson: JSON.stringify({
        theme: state.themeMode,
        themePreset: state.themePreset,
        fontPreset: state.fontPreset,
        fontScale: state.fontScale,
      }),
    })
  }
}

function applyStaticI18n() {
  document.querySelectorAll('[data-i18n]').forEach((node) => {
    const key = node.getAttribute('data-i18n')
    if (key) node.textContent = t(key)
  })
  if (el.langBtn) el.langBtn.textContent = state.lang === 'en' ? '中' : 'EN'
}

function mountVisualBackdrop(healthData = state.health) {
  if (isNativeApp()) return
  const root = document.documentElement
  const visual = healthData?.visual
  if (visual && typeof visual === 'object') {
    if (visual.mascotStyle) root.dataset.mascotStyle = String(visual.mascotStyle)
    if (visual.hideBigFish === true) root.classList.add('big-fish-hidden')
    if (visual.hideBackground === true) root.classList.add('background-hidden')
  }
  if (healthData?.appearance) maybeAdoptDesktopAppearance(healthData.appearance)
  if (state.backdropLoaded) return
  state.backdropLoaded = true
  try {
    if (!document.querySelector('link[data-dshx-shared-mascot-css]')) {
      const link = document.createElement('link')
      link.rel = 'stylesheet'
      link.href = '/_dshx/m/shared/mascot.css'
      link.dataset.dshxSharedMascotCss = '1'
      document.head.appendChild(link)
    }
    if (!root.classList.contains('background-hidden')) {
      const water = document.createElement('script')
      water.src = '/_dshx/m/shared/water.js'
      water.defer = true
      document.body.appendChild(water)
    }
    if (!root.classList.contains('big-fish-hidden')) {
      const mascot = document.createElement('script')
      mascot.src = '/_dshx/m/shared/mascot.js'
      mascot.defer = true
      document.body.appendChild(mascot)
    }
  } catch { /* 静态视觉层加载失败不影响核心流程 */ }
}

// ===== 统一 HTTP 客户端（浏览器同源 Cookie / 原生 App Bearer Token） =====
async function apiFetch(path, { method = 'GET', body, origin, token, timeoutMs = 8000 } = {}) {
  const native = getNativeBridge()
  const targetOrigin = normalizeOrigin(origin || getActiveOrigin())
  if (native) {
    if (!targetOrigin) throw new Error('No active host origin')
    const res = await native.request(targetOrigin, path, {
      method,
      body,
      token: token !== undefined ? token : state.activeToken,
      timeoutMs,
    })
    if (res.status >= 200 && res.status < 300) return res.data || {}
    const err = new Error(res.data?.error || `HTTP ${res.status}`)
    err.status = res.status
    err.data = res.data
    err.retryAfterSec = res.retryAfterSec || 0
    throw err
  }

  const controller = typeof AbortController === 'function' ? new AbortController() : null
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null
  try {
    const url = targetOrigin && targetOrigin !== normalizeOrigin(window.location.origin)
      ? `${targetOrigin}${path}`
      : path
    const res = await fetch(url, {
      method,
      credentials: url.startsWith('/') ? 'same-origin' : 'omit',
      cache: 'no-store',
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      ...(controller ? { signal: controller.signal } : {}),
    })
    const data = await res.json().catch(() => null)
    if (res.ok) return data || {}
    const err = new Error(data?.error || `HTTP ${res.status}`)
    err.status = res.status
    err.data = data
    throw err
  } finally {
    if (timer) clearTimeout(timer)
  }
}

// ===== 自定义模态弹窗（替代原生浏览器阻塞对话框） =====
let modalResolve = null
function closeModal(value) {
  el.modalBackdrop.hidden = true
  const resolve = modalResolve
  modalResolve = null
  if (resolve) resolve(value)
}

function askConfirm({ title, body, okText = t('confirm'), danger = false } = {}) {
  if (modalResolve) closeModal(false)
  el.modalTitle.textContent = title || ''
  el.modalBody.textContent = body || ''
  el.modalInputWrap.hidden = true
  el.modalError.hidden = true
  el.modalOkBtn.textContent = okText
  el.modalOkBtn.className = danger ? 'btn btn-danger' : 'btn btn-primary'
  el.modalCancelBtn.textContent = t('cancel')
  el.modalBackdrop.hidden = false
  return new Promise((resolve) => {
    modalResolve = resolve
    el.modalOkBtn.onclick = () => closeModal(true)
    el.modalCancelBtn.onclick = () => closeModal(false)
  })
}

function askInput({ title, body, placeholder = '', initialValue = '', okText = t('confirm'), validate } = {}) {
  if (modalResolve) closeModal(null)
  el.modalTitle.textContent = title || ''
  el.modalBody.textContent = body || ''
  el.modalInputWrap.hidden = false
  el.modalInput.placeholder = placeholder
  el.modalInput.value = initialValue
  el.modalError.hidden = true
  el.modalError.textContent = ''
  el.modalOkBtn.textContent = okText
  el.modalOkBtn.className = 'btn btn-primary'
  el.modalCancelBtn.textContent = t('cancel')
  el.modalBackdrop.hidden = false
  setTimeout(() => el.modalInput.focus(), 40)
  return new Promise((resolve) => {
    modalResolve = resolve
    el.modalCancelBtn.onclick = () => closeModal(null)
    el.modalOkBtn.onclick = async () => {
      const val = el.modalInput.value.trim()
      if (typeof validate === 'function') {
        el.modalOkBtn.disabled = true
        try {
          const check = await validate(val)
          if (check && check.error) {
            el.modalError.textContent = check.error
            el.modalError.hidden = false
            return
          }
          closeModal(check?.value ?? val)
        } finally {
          el.modalOkBtn.disabled = false
        }
        return
      }
      closeModal(val)
    }
  })
}

// ===== 视图切换与头部同步 =====
function stopReconnectTimer() {
  if (state.reconnectTimer) {
    clearTimeout(state.reconnectTimer)
    state.reconnectTimer = null
  }
}

function renderHeader() {
  const host = getCurrentHostRecord()
  if (host) {
    el.headerHostChip.hidden = false
    el.headerHostName.textContent = host.hostName || host.activeEndpoint || 'DSH-X'
    const dotCls = state.online ? '' : (state.probing ? 'probing' : 'offline')
    el.headerHostDot.className = `status-dot ${dotCls}`.trim()
  } else {
    el.headerHostChip.hidden = true
  }
  el.headerConsoleBtn.hidden = !(state.view === 'hub' && state.authenticated)
}

function setView(nextView) {
  state.view = nextView
  el.pairView.hidden = nextView !== 'pair'
  el.reconnectView.hidden = nextView !== 'reconnect'
  el.hubView.hidden = nextView !== 'hub'
  if (nextView !== 'reconnect') stopReconnectTimer()
  renderHeader()
  renderPwaBanner()
}

// ===== 统一进入原版控制台（/_dshx/app/） =====
function enterBrowserUnifiedApp(targetOrigin = '') {
  const clean = normalizeOrigin(targetOrigin)
  const cur = normalizeOrigin(window.location.origin)
  if (clean && clean !== cur) {
    window.location.replace(`${clean}/_dshx/app/`)
  } else {
    window.location.replace('/_dshx/app/')
  }
}

async function openNativeUnifiedConsole({ force = false } = {}) {
  const native = getNativeBridge()
  const origin = getActiveOrigin()
  if (!native || typeof native.openUnifiedConsole !== 'function') return false
  if (!state.authenticated || !origin || !state.activeToken) return false
  if (state.unifiedConsoleOpen) return false
  if (!force && state.unifiedConsoleDismissed) return false
  state.unifiedConsoleOpen = true
  try {
    const host = getCurrentHostRecord()
    const dark = document.documentElement.dataset.colorScheme === 'dark'
    const colors = getThemeColors(state.themePreset, dark)
    await native.openUnifiedConsole({
      origin,
      token: state.activeToken,
      hostId: host?.hostId || '',
      hostName: host?.hostName || '',
      instanceTitle: host?.hostName || 'DSH-X',
      darkTheme: dark,
      themePreset: state.themePreset,
      bgColor: colors.bg,
      barBgColor: colors.barBg,
      accentColor: colors.accent,
    })
    // 用户在统一控制台点「主机」或退出配对返回原生壳：复检会话是否已被吊销
    state.unifiedConsoleDismissed = true
    await verifyAuthAfterReturn()
    return true
  } catch {
    return false
  } finally {
    state.unifiedConsoleOpen = false
  }
}

async function openNativeDshInstance(instanceKey, instanceTitle = '') {
  const native = getNativeBridge()
  const origin = getActiveOrigin()
  if (!native || !origin || !instanceKey || !state.activeToken) return false
  try {
    const host = getCurrentHostRecord()
    const dark = document.documentElement.dataset.colorScheme === 'dark'
    const colors = getThemeColors(state.themePreset, dark)
    await native.openDshInstance({
      origin,
      instanceKey,
      token: state.activeToken,
      hostId: host?.hostId || '',
      hostName: host?.hostName || '',
      instanceTitle: String(instanceTitle || host?.hostName || 'DSH-X'),
      darkTheme: dark,
      themePreset: state.themePreset,
      bgColor: colors.bg,
      barBgColor: colors.barBg,
      accentColor: colors.accent,
    })
    state.unifiedConsoleDismissed = true
    await verifyAuthAfterReturn()
    return true
  } catch {
    return false
  }
}

async function verifyAuthAfterReturn() {
  const host = getCurrentHostRecord()
  const origin = getActiveOrigin()
  if (!host || !origin || !state.activeToken) {
    showPairView()
    return
  }
  try {
    const me = await apiFetch('/_dshx/api/me', { origin, token: state.activeToken, timeoutMs: 4000 })
    if (me?.device) {
      state.authenticated = true
      state.online = true
      state.me = me
      showHubView()
      return
    }
  } catch (err) {
    if (isGenuineDshxUnauthorized(err)) {
      handleSessionUnauthorized({ originToPrefill: origin, hostId: host.hostId })
      return
    }
  }
  state.online = false
  showReconnectView({ offline: true })
}

function handleSessionUnauthorized({ originToPrefill = '', hostId = '' } = {}) {
  const targetHostId = hostId || state.activeHostId
  const native = getNativeBridge()
  clearMobileApiCache()
  if (native) {
    void native.clearRetainedWebView?.()
    if (targetHostId) void native.deleteHostToken?.(targetHostId).catch(() => {})
    void native.configureNotifications?.({ enabled: false }).catch(() => {})
    saveActiveHostId('')
  }
  nextSessionGen()
  state.authenticated = false
  state.online = false
  state.me = null
  state.activeToken = ''
  showPairView({ errorMessage: t('sessionExpired'), prefillServer: originToPrefill })
}

// ===== 视图 1：离线 / 连接中重连卡片 =====
function renderReconnectRoutes() {
  const host = getCurrentHostRecord()
  const candidates = getHostCandidateEndpoints(host)
  el.reconnectLanBtn.hidden = !isNativeApp()
  if (!candidates.length) {
    el.reconnectRoutesWrap.hidden = true
    return
  }
  el.reconnectRoutesWrap.hidden = false
  const byUrl = new Map(state.probeResults.map((r) => [r.url, r]))
  const rows = candidates.map((cand) => {
    const res = byUrl.get(cand.url)
    let badgeText = state.probing ? t('probing') : t('unreachable')
    let badgeCls = 'is-muted'
    if (res) {
      if (res.status === 'ok') {
        badgeText = `${res.rttMs}ms`
        badgeCls = 'is-ok'
      } else if (res.status === 'mixed-content') {
        badgeText = t('mixedContentNeedDirect')
        badgeCls = 'is-warn'
      } else {
        badgeText = t('unreachable')
        badgeCls = 'is-err'
      }
    }
    const canOpenDirect = !isNativeApp() && isMixedContentUrl(cand.url, window.location.protocol)
    const actionBtn = canOpenDirect
      ? createEl('button', {
          type: 'button',
          class: 'btn btn-xs btn-ghost',
          text: t('openDirect'),
          onClick: () => { window.location.href = `${cand.url}/_dshx/app/` },
        })
      : createEl('button', {
          type: 'button',
          class: 'btn btn-xs btn-ghost',
          text: t('switchTo'),
          disabled: res && res.status !== 'ok' && !isNativeApp(),
          onClick: () => {
            if (isNativeApp()) {
              state.activeOrigin = cand.url
              state.unifiedConsoleDismissed = false
              void connectAndEnterHost(host, { preferredOrigin: cand.url })
            } else {
              window.location.href = `${cand.url}/_dshx/app/`
            }
          },
        })

    return createEl('div', { class: `list-row${cand.url === getActiveOrigin() ? ' is-current' : ''}` }, [
      createEl('div', { class: 'row-info' }, [
        createEl('div', { class: 'row-title' }, [
          createEl('span', { text: linkTypeLabel(state.lang, cand.type) }),
          createEl('span', { class: `badge ${badgeCls}`, text: badgeText }),
        ]),
        createEl('div', { class: 'row-sub', text: cand.url }),
      ]),
      createEl('div', { class: 'row-actions' }, [actionBtn]),
    ])
  })
  el.reconnectRoutesList.replaceChildren(...rows)
}

function showReconnectView({ offline = false } = {}) {
  const host = getCurrentHostRecord()
  setView('reconnect')
  el.reconnectHostBadge.textContent = host?.hostName || ''
  if (offline) {
    el.reconnectDot.className = 'status-dot offline'
    el.reconnectTitle.textContent = t('reconnectOfflineTitle')
    el.reconnectSub.textContent = t('reconnectOfflineSub')
  } else {
    el.reconnectDot.className = 'status-dot probing'
    el.reconnectTitle.textContent = t('reconnectTitle')
    el.reconnectSub.textContent = t('reconnectConnectingSub')
  }
  renderReconnectRoutes()
}

function scheduleAutoReconnect() {
  stopReconnectTimer()
  if (state.view !== 'reconnect') return
  const host = getCurrentHostRecord()
  if (!host) return
  const delay = RECONNECT_BACKOFF_MS[Math.min(state.reconnectAttempt, RECONNECT_BACKOFF_MS.length - 1)]
  state.reconnectAttempt += 1
  state.reconnectTimer = setTimeout(() => {
    state.reconnectTimer = null
    if (state.view === 'reconnect') {
      void connectAndEnterHost(host, { silent: true })
    }
  }, delay)
}

// ===== 视图 2：主机与原生通知/灵动岛管理中心 =====
function renderHubHosts() {
  const activeHost = getCurrentHostRecord()
  if (!state.hosts.length) {
    el.hubHostsList.replaceChildren(
      createEl('div', { class: 'list-row' }, [
        createEl('span', { class: 'row-sub', text: t('noSavedHosts') }),
      ]),
    )
    return
  }
  const rows = state.hosts.map((host) => {
    const isCurrent = Boolean(activeHost && host.hostId === activeHost.hostId)
    const target = host.activeEndpoint || host.endpoints?.lan || host.endpoints?.custom || host.endpoints?.tunnel || ''
    return createEl('div', { class: `list-row${isCurrent ? ' is-current' : ''}` }, [
      createEl('div', { class: 'row-info' }, [
        createEl('div', { class: 'row-title' }, [
          createEl('span', { text: host.hostName || t('defaultHostName') }),
          isCurrent ? createEl('span', { class: 'badge is-ok', text: t('currentRoute') }) : null,
        ]),
        createEl('div', { class: 'row-sub', text: target || host.hostId }),
      ]),
      createEl('div', { class: 'row-actions' }, [
        isCurrent
          ? createEl('button', {
              type: 'button',
              class: 'btn btn-xs btn-primary',
              text: t('openConsole'),
              onClick: () => {
                state.unifiedConsoleDismissed = false
                if (isNativeApp()) {
                  if (state.authenticated && state.online) void openNativeUnifiedConsole({ force: true })
                  else void connectAndEnterHost(host)
                } else {
                  enterBrowserUnifiedApp(target)
                }
              },
            })
          : createEl('button', {
              type: 'button',
              class: 'btn btn-xs btn-ghost',
              text: t('switchTo'),
              onClick: () => {
                state.unifiedConsoleDismissed = false
                if (isNativeApp()) {
                  void getNativeBridge()?.clearRetainedWebView?.()
                  void connectAndEnterHost(host)
                } else if (target) {
                  enterBrowserUnifiedApp(target)
                }
              },
            }),
        createEl('button', {
          type: 'button',
          class: 'btn btn-xs btn-ghost',
          text: t('updateAddress'),
          onClick: () => void promptUpdateHostEndpoint(host),
        }),
        isCurrent && state.authenticated
          ? createEl('button', {
              type: 'button',
              class: 'btn btn-xs btn-danger',
              text: t('logoutCurrentHost'),
              onClick: () => void logoutCurrentHost(host),
            })
          : !isCurrent
            ? createEl('button', {
                type: 'button',
                class: 'btn btn-xs btn-danger',
                text: t('removeHost'),
                onClick: () => void removeSavedHost(host),
              })
            : null,
      ]),
    ])
  })
  el.hubHostsList.replaceChildren(...rows)
}

async function refreshNativeSettingsUI() {
  const native = getNativeBridge()
  el.nativeFeaturesCard.hidden = !native
  if (!native) return
  const [notifyState, bgState, appInfo] = await Promise.all([
    native.getNotificationState().catch(() => state.notifyState),
    native.getBackgroundState().catch(() => state.bgState),
    native.getAppInfo().catch(() => state.appInfo),
  ])
  state.notifyState = { ...state.notifyState, ...(notifyState || {}) }
  state.bgState = { ...state.bgState, ...(bgState || {}) }
  state.appInfo = { ...state.appInfo, ...(appInfo || {}) }

  el.notifyToggle.checked = Boolean(state.notifyState.enabled)
  el.liveUpdatesToggle.checked = state.notifyState.liveUpdatesEnabled !== false
  el.liveUpdatesToggle.disabled = !state.notifyState.enabled

  if (state.notifyState.liveUpdatesSupported) {
    el.liveUpdatesDesc.textContent = t('liveUpdatesDescSupported')
    el.liveUpdatesPermTitle.textContent = state.notifyState.canPostPromotedNotifications
      ? t('liveUpdatesGranted')
      : t('liveUpdatesNeedPerm')
    el.liveUpdatesPermBtn.hidden = false
  } else {
    el.liveUpdatesDesc.textContent = t('liveUpdatesDescFallback')
    el.liveUpdatesPermTitle.textContent = t('liveUpdatesDescFallback')
    el.liveUpdatesPermBtn.hidden = true
  }
  el.liveUpdatesTestBtn.disabled = !state.authenticated

  const ignoring = Boolean(state.bgState.ignoringBatteryOptimizations)
  el.bgStatusDesc.textContent = ignoring ? t('bgKeepAliveEnabled') : t('bgKeepAliveDesc')
  el.bgPermBtn.hidden = ignoring

  el.appVersionDesc.textContent = state.appInfo.versionName
    ? `v${state.appInfo.versionName}`
    : 'DSH-X Android'
}

function showHubView() {
  setView('hub')
  renderHubHosts()
  void refreshNativeSettingsUI()
}

async function syncNativeNotificationsForHost(host, { enabled, liveUpdatesEnabled } = {}) {
  const native = getNativeBridge()
  if (!native || !host) return null
  // 未显式指定开关时先从原生层读取真实状态，避免冷启动时 state.notifyState.enabled=false 误关后台通知服务。
  let cur = state.notifyState
  if (enabled === undefined || liveUpdatesEnabled === undefined) {
    cur = await native.getNotificationState().catch(() => state.notifyState)
    state.notifyState = { ...state.notifyState, ...(cur || {}) }
  }
  const nextEnabled = enabled !== undefined ? Boolean(enabled) : Boolean(cur?.enabled)
  const nextLive = liveUpdatesEnabled !== undefined
    ? Boolean(liveUpdatesEnabled)
    : cur?.liveUpdatesEnabled !== false
  const origins = getHostCandidateEndpoints(host).map((c) => c.url)
  const res = await native.configureNotifications({
    enabled: nextEnabled,
    liveUpdatesEnabled: nextLive,
    hostId: host.hostId,
    hostName: host.hostName || '',
    origins,
  })
  state.notifyState = { ...state.notifyState, ...(res || {}) }
  return state.notifyState
}

async function logoutCurrentHost(host) {
  const ok = await askConfirm({
    title: t('logoutCurrentHost'),
    body: t('revokeSelfConfirmBody'),
    okText: t('logoutCurrentHost'),
    danger: true,
  })
  if (!ok) return
  try {
    await apiFetch('/_dshx/api/logout', { method: 'POST', timeoutMs: 4000 })
  } catch { /* 即使离线也强制清理本地凭据 */ }
  handleSessionUnauthorized({ originToPrefill: host?.activeEndpoint || getActiveOrigin(), hostId: host?.hostId || '' })
}

async function removeSavedHost(host) {
  const ok = await askConfirm({
    title: t('removeHostTitle'),
    body: t('removeHostBody', { name: host.hostName || host.activeEndpoint || host.hostId }),
    okText: t('removeHost'),
    danger: true,
  })
  if (!ok) return
  saveHosts(state.hosts.filter((h) => h.hostId !== host.hostId))
  if (isNativeApp() && host.hostId) {
    void getNativeBridge()?.deleteHostToken?.(host.hostId).catch(() => {})
  }
  showToast(t('hostRemoved'))
  renderHubHosts()
  renderPairSavedHosts()
}

// ===== 视图 3：配对卡片 =====
function setPairManualExpanded(expanded) {
  const show = Boolean(expanded)
  el.pairForm.hidden = !show
  if (el.pairManualToggle) {
    el.pairManualToggle.setAttribute('aria-expanded', String(show))
  }
}

function renderPairSavedHosts() {
  if (!state.hosts.length || state.addHostMode) {
    el.pairSavedHostsBox.hidden = true
    return
  }
  el.pairSavedHostsBox.hidden = false
  const rows = state.hosts.map((host) => {
    const target = host.activeEndpoint || host.endpoints?.lan || host.endpoints?.custom || host.endpoints?.tunnel || ''
    return createEl('div', { class: 'list-row' }, [
      createEl('div', { class: 'row-info' }, [
        createEl('div', { class: 'row-title' }, [createEl('span', { text: host.hostName || t('defaultHostName') })]),
        createEl('div', { class: 'row-sub', text: target || host.hostId }),
      ]),
      target
        ? createEl('button', {
            type: 'button',
            class: 'btn btn-xs btn-ghost',
            text: t('switchTo'),
            onClick: () => {
              state.unifiedConsoleDismissed = false
              if (isNativeApp()) void connectAndEnterHost(host)
              else enterBrowserUnifiedApp(target)
            },
          })
        : null,
    ])
  })
  el.pairSavedHostsList.replaceChildren(...rows)
}

function showPairView({ pairPayload = null, errorMessage = '', prefillServer = '', autoSubmit = false, showClose = false } = {}) {
  setView('pair')
  const nativeMode = isNativeApp()
  el.pairScanQrBtn.hidden = !nativeMode
  el.pairManualToggle.hidden = !nativeMode
  el.pairDiscoverLanBtn.hidden = !nativeMode
  el.pairCloseBtn.hidden = !showClose && !state.addHostMode && !(state.authenticated && state.hosts.length > 0)
  el.pairTitle.textContent = state.addHostMode ? t('pairAddTitle') : t('pairTitle')
  el.pairSubtitle.textContent = t('pairSubtitle')

  const hasAuto = Boolean(pairPayload && pairPayload.code)
  if (hasAuto) {
    el.pairCodeInput.value = pairPayload.code
    el.pairAutoNotice.hidden = false
    el.pairAutoNoticeText.textContent = pairPayload.hostName
      ? t('pairAutoRecognizedHost', { host: pairPayload.hostName })
      : t('pairAutoRecognized')
    if (pairPayload.deviceName) el.pairDeviceNameInput.value = pairPayload.deviceName
    const srv = pairPayload.serverUrl || pairPayload.endpoints?.lan || pairPayload.endpoints?.custom || pairPayload.endpoints?.tunnel || ''
    if (srv) el.pairServerUrlInput.value = srv
  } else {
    el.pairAutoNotice.hidden = true
    if (prefillServer) el.pairServerUrlInput.value = prefillServer
  }

  if (!nativeMode && !el.pairServerUrlInput.value.trim()) {
    el.pairServerUrlInput.value = normalizeOrigin(window.location.origin)
  }
  el.pairServerGroup.hidden = !nativeMode && !state.addHostMode && !prefillServer
  if (!el.pairDeviceNameInput.value.trim()) {
    el.pairDeviceNameInput.value = detectDefaultDeviceName()
  }

  if (errorMessage) {
    el.pairError.textContent = errorMessage
    el.pairError.hidden = false
  } else {
    el.pairError.hidden = true
    el.pairError.textContent = ''
  }

  const expandManual = !nativeMode || (!autoSubmit && (hasAuto || Boolean(errorMessage) || Boolean(prefillServer)))
  setPairManualExpanded(expandManual)
  renderPairSavedHosts()

  if (hasAuto && autoSubmit) {
    void submitPairForm()
  }
}

function hasPairServerCandidate(parsed) {
  return Boolean(
    parsed?.serverUrl
    || parsed?.endpoints?.lan
    || parsed?.endpoints?.custom
    || parsed?.endpoints?.tunnel
    || normalizeOrigin(el.pairServerUrlInput?.value || '')
    || getActiveOrigin(),
  )
}

function setPairingBusy(busy) {
  state.pairingInFlight = Boolean(busy)
  if (el.pairSubmitBtn) {
    el.pairSubmitBtn.disabled = state.pairingInFlight
    el.pairSubmitBtn.textContent = state.pairingInFlight ? t('pairing') : t('pairSubmit')
  }
  if (el.pairScanQrBtn) {
    el.pairScanQrBtn.disabled = state.pairingInFlight
    const labelSpan = el.pairScanQrBtn.querySelector('span')
    if (labelSpan) {
      labelSpan.textContent = state.pairingInFlight ? t('pairing') : t('scanQr')
    }
  }
}

async function resolvePairTargetOrigin(candidates, pairEndpoints, expectedHostId) {
  if (!candidates.length) return ''
  if (candidates.length === 1) return candidates[0]
  const native = getNativeBridge()
  const probeCandidates = candidates.map((url) => ({
    url,
    type: classifyEndpointType(url, pairEndpoints),
    isCurrent: false,
  }))
  const probeFn = (candidate) => probeSingleEndpoint(candidate, { nativeBridge: native || undefined })
  return new Promise((resolve) => {
    let settled = false
    const finish = (url) => {
      if (settled) return
      settled = true
      resolve(url)
    }
    void raceEndpointProbes(probeCandidates, probeFn, {
      expectedHostId,
      onFastFailover: (best) => {
        if (best?.url) finish(best.url)
      },
    }).then((probeResults) => {
      const fastest = rankProbeResults(
        (probeResults || []).filter((r) => !expectedHostId || !r?.data?.hostId || r.data.hostId === expectedHostId),
      )[0]
      finish(fastest ? fastest.url : candidates[0])
    }).catch(() => finish(candidates[0]))
  })
}

async function submitPairForm() {
  if (state.pairingInFlight) return false
  const rawCode = String(el.pairCodeInput.value || '').trim()
  const parsedPaste = rawCode.includes('://') || rawCode.includes('pair=') ? parsePairingText(rawCode) : null
  const code = String(parsedPaste?.code || rawCode).trim()
  if (parsedPaste && !state.pendingUrlPair) {
    state.pendingUrlPair = parsedPaste
  }
  const deviceName = String(el.pairDeviceNameInput.value || '').trim() || detectDefaultDeviceName()
  const rawServer = String(el.pairServerUrlInput.value || '').trim()

  if (!code) {
    setPairManualExpanded(true)
    el.pairError.textContent = t('pairCodeRequired')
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
    // 浏览器跨主机配对必须先跳到目标源发起同源 POST，否则无法为目标域种下 SameSite=Lax HttpOnly Cookie
    if (!isNativeApp() && targetServerOrigin !== normalizeOrigin(window.location.origin)) {
      const target = new URL('/_dshx/app/', targetServerOrigin)
      const hashParams = new URLSearchParams()
      hashParams.set('pair', code)
      hashParams.set('name', deviceName)
      target.hash = hashParams.toString()
      window.location.href = target.toString()
      return false
    }
  }

  el.pairError.hidden = true
  setPairingBusy(true)
  try {
    let targetOrigin = ''
    const qrEndpoints = {
      lan: parsedPaste?.endpoints?.lan || state.pendingUrlPair?.endpoints?.lan || '',
      custom: parsedPaste?.endpoints?.custom || state.pendingUrlPair?.endpoints?.custom || '',
      tunnel: parsedPaste?.endpoints?.tunnel || state.pendingUrlPair?.endpoints?.tunnel || '',
    }
    if (isNativeApp()) {
      const candidates = [
        targetServerOrigin,
        parsedPaste?.serverUrl,
        state.pendingUrlPair?.serverUrl,
        qrEndpoints.lan,
        qrEndpoints.custom,
        qrEndpoints.tunnel,
        getActiveOrigin(),
      ]
        .map(normalizeOrigin)
        .filter((u, idx, arr) => u && arr.indexOf(u) === idx)

      if (!candidates.length) {
        setPairManualExpanded(true)
        el.pairError.textContent = t('serverUrlRequired')
        el.pairError.hidden = false
        return false
      }
      const expectedPairHostId = String(parsedPaste?.hostId || state.pendingUrlPair?.hostId || '').trim()
      targetOrigin = await resolvePairTargetOrigin(candidates, qrEndpoints, expectedPairHostId)
    } else {
      targetOrigin = targetServerOrigin || normalizeOrigin(window.location.origin)
    }

    const deviceKey = getOrCreateDeviceKey()
    const payload = {
      code,
      deviceName,
      deviceKey,
      platform: isNativeApp() ? (getNativeBridge()?.platform || 'android') : 'web',
    }
    const res = await apiFetch('/_dshx/api/pair/complete', {
      method: 'POST',
      body: payload,
      origin: targetOrigin,
      token: '',
      timeoutMs: 12000,
    })
    const hostInfo = res.host || {}
    const hostId = String(hostInfo.hostId || state.pendingUrlPair?.hostId || targetOrigin).trim()
    const token = String(res.token || '').trim()
    const merged = upsertSavedHost(state.hosts, {
      hostId,
      hostName: hostInfo.hostName || state.pendingUrlPair?.hostName || t('defaultHostName'),
      origin: targetOrigin,
      endpoints: {
        lan: hostInfo.endpoints?.lan || qrEndpoints.lan || '',
        custom: hostInfo.endpoints?.custom || qrEndpoints.custom || '',
        tunnel: hostInfo.endpoints?.tunnel || qrEndpoints.tunnel || state.health?.tunnel?.publicUrl || '',
      },
    }, targetOrigin)
    saveHosts(state.hosts)
    saveActiveHostId(merged.hostId)
    syncNativeAppState({ deviceKey })
    state.activeOrigin = targetOrigin
    state.activeToken = token
    state.authenticated = true
    state.online = true
    state.addHostMode = false
    state.pendingUrlPair = null
    state.unifiedConsoleDismissed = false

    if (isNativeApp()) {
      const native = getNativeBridge()
      if (token) await native.setHostToken(merged.hostId, token)
      // 若系统通知权限已授予，静默同步后台通知与实况胶囊配置；未授权时不在扫码跳转关键路径弹权限框阻塞进控制台。
      const curNotify = await native.getNotificationState().catch(() => null)
      if (curNotify?.granted) {
        await syncNativeNotificationsForHost(merged, { enabled: true, liveUpdatesEnabled: true }).catch(() => {})
      }
      void native.prewarmSession({ origin: targetOrigin, token })
      void openNativeUnifiedConsole({ force: true })
    } else {
      enterBrowserUnifiedApp(targetOrigin)
    }
    return true
  } catch (err) {
    const msg = err?.status === 429 && err?.retryAfterSec
      ? t('rateLimited', { s: err.retryAfterSec })
      : (err?.data?.error || err?.message || t('pairFailed'))
    el.pairError.textContent = msg
    el.pairError.hidden = false
    setPairManualExpanded(true)
    return false
  } finally {
    setPairingBusy(false)
  }
}

// ===== 连接主机与多链路容灾 =====
async function connectAndEnterHost(host, { preferredOrigin = '', silent = false, pendingInstanceKey = '', pendingInstanceTitle = '' } = {}) {
  if (!host) {
    showPairView()
    return
  }
  const gen = nextSessionGen()
  saveActiveHostId(host.hostId)
  state.probing = true
  state.online = false
  if (!silent) showReconnectView({ offline: false })

  const native = getNativeBridge()
  let token = ''
  if (native) {
    token = await native.getHostToken(host.hostId).catch(() => '')
    if (gen !== state.sessionGen) return
    if (!token) {
      showPairView({ prefillServer: host.activeEndpoint || host.endpoints?.lan || host.endpoints?.tunnel || '' })
      return
    }
    state.activeToken = token
  }

  const candidates = getHostCandidateEndpoints(host)
  if (preferredOrigin) {
    const clean = normalizeOrigin(preferredOrigin)
    if (clean && !candidates.some((c) => c.url === clean)) {
      candidates.unshift({ type: 'custom', url: clean })
    }
  }

  const expectedHostId = host.hostId && !/^https?:\/\//i.test(host.hostId) ? host.hostId : ''
  const probeFn = (candidate) => probeSingleEndpoint(candidate, { nativeBridge: native || undefined })
  const results = await raceEndpointProbes(candidates, probeFn, {
    expectedHostId,
    isCancelled: () => gen !== state.sessionGen,
  })
  if (gen !== state.sessionGen) return

  state.probeResults = Array.isArray(results) ? results.filter(Boolean) : []
  state.probing = false
  const healthy = rankProbeResults(
    state.probeResults.filter((r) => !expectedHostId || !r?.data?.hostId || r.data.hostId === expectedHostId),
  )
  const winner = healthy[0] || null
  if (!winner) {
    state.online = false
    showReconnectView({ offline: true })
    scheduleAutoReconnect()
    return
  }

  state.health = winner.data || state.health
  mountVisualBackdrop(state.health)
  state.activeOrigin = winner.url

  // 浏览器端如果最快链路在不同 Origin，直接跳到目标 Origin
  if (!native && winner.url !== normalizeOrigin(window.location.origin)) {
    enterBrowserUnifiedApp(winner.url)
    return
  }

  try {
    const me = await apiFetch('/_dshx/api/me', {
      origin: winner.url,
      token: state.activeToken,
      timeoutMs: 5000,
    })
    if (gen !== state.sessionGen) return
    if (!me?.device) {
      handleSessionUnauthorized({ originToPrefill: winner.url, hostId: host.hostId })
      return
    }
    state.authenticated = true
    state.online = true
    state.reconnectAttempt = 0
    state.me = me
    const hostInfo = me.host || {}
    maybeAdoptDesktopAppearance(hostInfo.appearance)
    const merged = upsertSavedHost(state.hosts, {
      hostId: hostInfo.hostId || host.hostId,
      hostName: hostInfo.hostName || host.hostName || t('defaultHostName'),
      origin: winner.url,
      endpoints: {
        lan: hostInfo.endpoints?.lan || host.endpoints?.lan || '',
        custom: hostInfo.endpoints?.custom || host.endpoints?.custom || '',
        tunnel: hostInfo.endpoints?.tunnel || state.health?.tunnel?.publicUrl || host.endpoints?.tunnel || '',
      },
    }, winner.url)
    saveHosts(state.hosts)
    saveActiveHostId(merged.hostId)

    if (native) {
      await syncNativeNotificationsForHost(merged).catch(() => {})
      void native.prewarmSession({ origin: winner.url, token: state.activeToken })
      if (pendingInstanceKey) {
        void openNativeDshInstance(pendingInstanceKey, pendingInstanceTitle)
      } else {
        void openNativeUnifiedConsole({ force: true })
      }
    } else {
      enterBrowserUnifiedApp(winner.url)
    }
  } catch (err) {
    if (gen !== state.sessionGen) return
    if (isGenuineDshxUnauthorized(err)) {
      handleSessionUnauthorized({ originToPrefill: winner.url, hostId: host.hostId })
      return
    }
    state.online = false
    showReconnectView({ offline: true })
    scheduleAutoReconnect()
  }
}

// ===== 免重扫更新主机地址 =====
async function promptUpdateHostEndpoint(host) {
  if (!host) return
  const updated = await askInput({
    title: t('updateAddressTitle'),
    body: t('updateAddressHint'),
    placeholder: t('updateAddressPlaceholder'),
    initialValue: host.activeEndpoint || host.endpoints?.tunnel || host.endpoints?.lan || '',
    okText: t('updateAddressSubmit'),
    validate: async (raw) => {
      const parsed = parseQuickEndpointUpdate(raw)
      if (!parsed.origin) return { error: t('serverUrlRequired') }
      if (!isNativeApp() && isMixedContentUrl(parsed.origin, window.location.protocol)) {
        return { value: parsed }
      }
      const res = await probeSingleEndpoint(
        { url: parsed.origin, type: 'custom', isCurrent: parsed.origin === getActiveOrigin() },
        { nativeBridge: getNativeBridge() || undefined, timeoutMs: 5000 },
      )
      if (res.status !== 'ok') return { error: t('updateAddressProbeFailed', { url: parsed.origin }) }
      if (host.hostId && res.data?.hostId && host.hostId !== res.data.hostId && !/^https?:\/\//i.test(host.hostId)) {
        return { error: t('updateAddressHostMismatch', { host: res.data.hostName || res.data.hostId }) }
      }
      return { value: parsed }
    },
  })
  if (!updated || !updated.origin) return
  const merged = upsertSavedHost(state.hosts, {
    hostId: host.hostId,
    hostName: host.hostName,
    origin: updated.origin,
    endpoints: {
      lan: updated.endpoints?.lan || host.endpoints?.lan || '',
      custom: updated.endpoints?.custom || host.endpoints?.custom || '',
      tunnel: updated.endpoints?.tunnel || host.endpoints?.tunnel || '',
    },
  }, updated.origin)
  saveHosts(state.hosts)
  showToast(t('updateAddressSuccess'))
  if (isNativeApp()) {
    state.unifiedConsoleDismissed = false
    void connectAndEnterHost(merged, { preferredOrigin: updated.origin })
  } else {
    enterBrowserUnifiedApp(updated.origin)
  }
}

// ===== 局域网 UDP 自动发现 =====
async function runLanDiscovery({ forPair = false } = {}) {
  const native = getNativeBridge()
  if (!native || typeof native.discoverLanHosts !== 'function') return
  const btn = forPair ? el.pairDiscoverLanBtn : el.reconnectLanBtn
  const prev = btn.textContent
  btn.disabled = true
  btn.textContent = t('discoveringLan')
  try {
    const host = getCurrentHostRecord()
    const res = await native.discoverLanHosts({
      hostId: forPair ? '' : (host?.hostId || ''),
      timeoutMs: 1100,
    })
    const items = Array.isArray(res?.hosts) ? res.hosts : []
    if (!items.length) {
      showToast(t('lanDiscoverNotFound'))
      return
    }
    if (forPair) {
      el.pairLanChips.replaceChildren(
        ...items.map((item) =>
          createEl('button', {
            type: 'button',
            class: 'btn btn-xs btn-ghost',
            text: `${item.hostName || 'DSH-X'} (${item.lanUrl})`,
            onClick: () => {
              el.pairServerUrlInput.value = item.lanUrl
              setPairManualExpanded(true)
            },
          }),
        ),
      )
      el.pairLanChips.hidden = false
      if (!el.pairServerUrlInput.value.trim()) {
        el.pairServerUrlInput.value = items[0].lanUrl
      }
    } else if (host) {
      const matched = items.find((i) => i.hostId === host.hostId) || items[0]
      if (matched?.lanUrl) {
        const merged = upsertSavedHost(state.hosts, {
          hostId: host.hostId,
          hostName: matched.hostName || host.hostName,
          origin: matched.lanUrl,
          endpoints: { ...host.endpoints, lan: matched.lanUrl },
        }, matched.lanUrl)
        saveHosts(state.hosts)
        showToast(t('lanDiscoveredToast'))
        state.unifiedConsoleDismissed = false
        void connectAndEnterHost(merged, { preferredOrigin: matched.lanUrl })
      }
    }
  } finally {
    btn.disabled = false
    btn.textContent = prev
  }
}

// ===== PWA 横幅 =====
function renderPwaBanner() {
  if (isNativeApp() || !el.pwaBanner) {
    if (el.pwaBanner) el.pwaBanner.hidden = true
    return
  }
  if (lsGet(STORAGE.pwaBannerDismissed, '') === '1') {
    el.pwaBanner.hidden = true
    return
  }
  const scenario = detectPwaScenario({
    isNativeApp: isNativeApp(),
    pwaInstalled: isStandalonePwa(),
    userAgent: navigator.userAgent,
    hostname: window.location.hostname,
    hasDeferredPrompt: Boolean(state.deferredInstallPrompt),
  })
  if (scenario === 'installed' || scenario === 'manual') {
    el.pwaBanner.hidden = true
    return
  }
  const stableHttps = findStableHttpsEndpoint({ host: getCurrentHostRecord(), health: state.health, pendingUrlPair: state.pendingUrlPair })
  el.pwaBanner.classList.toggle('warn', scenario === 'insecure' || scenario === 'ephemeral' || scenario === 'inApp')
  el.pwaBannerTitle.textContent = scenario === 'insecure'
    ? t('pwaBannerTitleInsecure')
    : scenario === 'inApp'
      ? t('pwaBannerTitleInApp')
      : scenario === 'ephemeral'
        ? t('pwaBannerTitleEphemeral')
        : t('pwaBannerTitleInstall')
  el.pwaBannerSub.textContent = scenario === 'insecure'
    ? t('pwaBannerSubInsecure')
    : scenario === 'inApp'
      ? t('pwaBannerSubInApp')
      : t('pwaBannerSubInstall')
  const actions = []
  if (state.deferredInstallPrompt) {
    actions.push(createEl('button', {
      type: 'button',
      class: 'btn btn-xs btn-primary',
      text: t('pwaBannerBtnInstall'),
      onClick: async () => {
        const ev = state.deferredInstallPrompt
        if (!ev) return
        state.deferredInstallPrompt = null
        await ev.prompt().catch(() => {})
        renderPwaBanner()
      },
    }))
  } else if (stableHttps && (scenario === 'insecure' || scenario === 'ephemeral')) {
    actions.push(createEl('button', {
      type: 'button',
      class: 'btn btn-xs btn-primary',
      text: t('pwaBannerBtnSwitchHttps'),
      onClick: () => { window.location.href = buildHttpsSwitchUrl(stableHttps) },
    }))
  }
  actions.push(createEl('button', {
    type: 'button',
    class: 'btn btn-xs btn-ghost',
    text: '×',
    onClick: () => {
      lsSet(STORAGE.pwaBannerDismissed, '1')
      el.pwaBanner.hidden = true
    },
  }))
  el.pwaBannerActions.replaceChildren(...actions)
  el.pwaBanner.hidden = false
}

// ===== 原生 Android APK 自更新 =====
async function checkNativeApkUpdate({ silent = false } = {}) {
  const native = getNativeBridge()
  if (!native) return
  if (!silent) {
    el.appCheckUpdateBtn.disabled = true
    el.appCheckUpdateBtn.textContent = t('checking')
  }
  try {
    const res = await native.fetchJson(GITHUB_RELEASES_API, 10000)
    const releases = Array.isArray(res?.data) ? res.data : []
    const current = String(state.appInfo.versionName || '').replace(/^v/i, '')
    for (const rel of releases) {
      if (!rel || rel.draft) continue
      const assets = Array.isArray(rel.assets) ? rel.assets : []
      const apk = assets.find((a) => /\.apk$/i.test(String(a?.name || '')))
      if (!apk?.browser_download_url) continue
      const tagVer = String(rel.tag_name || '').replace(/^v/i, '')
      if (tagVer && (!current || compareSemver(tagVer, current) > 0)) {
        const shaAsset = assets.find((a) => /\.apk\.sha256$/i.test(String(a?.name || '')))
        state.latestApkRelease = {
          version: tagVer,
          apkUrl: apk.browser_download_url,
          shaUrl: shaAsset?.browser_download_url || '',
        }
        el.appVersionDesc.textContent = `v${current || '—'} → v${tagVer}`
        el.appInstallUpdateBtn.hidden = false
        if (!silent) showToast(`v${tagVer}`)
        return
      }
      break
    }
    el.appInstallUpdateBtn.hidden = true
    if (!silent) showToast(t('alreadyLatest'))
  } catch {
    if (!silent) showToast(t('networkUnreachable'), { error: true })
  } finally {
    if (!silent) {
      el.appCheckUpdateBtn.disabled = false
      el.appCheckUpdateBtn.textContent = t('checkUpdate')
    }
  }
}

async function installNativeApkUpdate() {
  const native = getNativeBridge()
  const rel = state.latestApkRelease
  if (!native || !rel?.apkUrl) return
  el.appInstallUpdateBtn.disabled = true
  el.appUpdateProgress.hidden = false
  el.appUpdateProgress.textContent = t('downloading')
  const off = native.onApkDownloadProgress((ev) => {
    if (ev?.phase === 'verifying') {
      el.appUpdateProgress.textContent = t('appUpdateVerifying')
      return
    }
    const pct = Number(ev?.percent)
    el.appUpdateProgress.textContent = Number.isFinite(pct) && pct >= 0
      ? t('appUpdateDownloading', { pct: Math.max(0, Math.min(100, pct)) })
      : t('downloading')
  })
  try {
    let expectedSha256 = ''
    if (rel.shaUrl) {
      try {
        const shaRes = await native.request(new URL(rel.shaUrl).origin, new URL(rel.shaUrl).pathname + new URL(rel.shaUrl).search, {
          method: 'GET',
          timeoutMs: 8000,
        })
        const rawText = typeof shaRes?.data === 'string' ? shaRes.data : ''
        const match = rawText.match(/[0-9a-f]{64}/i)
        if (match) expectedSha256 = match[0].toLowerCase()
      } catch { /* SHA256 文件拉取失败时退回无预设校验 */ }
    }
    const res = await native.downloadAndInstallApk({ url: rel.apkUrl, expectedSha256 })
    if (res?.needsPermission) {
      showToast(t('appUpdateNeedsPermission'), { duration: 4000 })
    }
  } catch (err) {
    showToast(err?.message || t('networkUnreachable'), { error: true })
  } finally {
    off()
    el.appInstallUpdateBtn.disabled = false
    el.appUpdateProgress.hidden = true
  }
}

// ===== 一次性跨链路交接票据（#handoff=） =====
async function consumeUrlHandoffTicket() {
  if (isNativeApp()) return false
  const hashRaw = String(window.location.hash || '').replace(/^#/, '')
  const hashParams = new URLSearchParams(hashRaw)
  const searchParams = new URLSearchParams(String(window.location.search || ''))
  const ticket = String(hashParams.get('handoff') || searchParams.get('handoff') || '').trim()
  if (!ticket) return false
  try {
    const res = await apiFetch('/_dshx/api/session/handoff/redeem', {
      method: 'POST',
      body: { ticket },
      timeoutMs: 6000,
    })
    if (res?.ok) {
      if (res.host) {
        const cur = normalizeOrigin(window.location.origin)
        const merged = upsertSavedHost(state.hosts, {
          hostId: res.host.hostId || cur,
          hostName: res.host.hostName || t('defaultHostName'),
          origin: cur,
          endpoints: res.host.endpoints || {},
        }, cur)
        saveHosts(state.hosts)
        saveActiveHostId(merged.hostId)
      }
      enterBrowserUnifiedApp()
      return true
    }
  } catch { /* 交接票据失效时回落正常配对流程 */ }
  return false
}

// ===== 事件绑定 =====
function bindEvents() {
  el.langBtn.onclick = () => {
    state.lang = state.lang === 'en' ? 'zh' : 'en'
    lsSet(STORAGE.lang, state.lang)
    applyAppearance()
    applyStaticI18n()
    if (state.view === 'hub') { renderHubHosts(); void refreshNativeSettingsUI() }
    if (state.view === 'reconnect') renderReconnectRoutes()
    if (state.view === 'pair') renderPairSavedHosts()
  }

  el.themeBtn.onclick = () => {
    const darkNow = document.documentElement.dataset.colorScheme === 'dark'
    state.themeMode = darkNow ? 'light' : 'dark'
    lsSet(STORAGE.theme, state.themeMode)
    applyAppearance()
  }

  el.headerHostChip.onclick = () => {
    if (state.view !== 'hub') showHubView()
  }

  el.headerConsoleBtn.onclick = () => {
    const host = getCurrentHostRecord()
    state.unifiedConsoleDismissed = false
    if (isNativeApp()) {
      if (state.authenticated && state.online) void openNativeUnifiedConsole({ force: true })
      else if (host) void connectAndEnterHost(host)
    } else {
      enterBrowserUnifiedApp(host?.activeEndpoint || '')
    }
  }

  el.reconnectRetryBtn.onclick = () => {
    state.reconnectAttempt = 0
    void connectAndEnterHost(getCurrentHostRecord())
  }
  el.reconnectUpdateAddrBtn.onclick = () => void promptUpdateHostEndpoint(getCurrentHostRecord())
  el.reconnectHubBtn.onclick = () => showHubView()
  el.reconnectLanBtn.onclick = () => void runLanDiscovery({ forPair: false })

  el.hubAddHostBtn.onclick = () => {
    state.addHostMode = true
    showPairView({ showClose: true })
  }

  el.pairCloseBtn.onclick = () => {
    if (state.addHostMode && !isNativeApp()) {
      enterBrowserUnifiedApp()
      return
    }
    state.addHostMode = false
    if (state.hosts.length) showHubView()
  }

  el.pairManualToggle.onclick = () => {
    setPairManualExpanded(el.pairForm.hidden)
  }

  el.pairDiscoverLanBtn.onclick = () => void runLanDiscovery({ forPair: true })

  el.pairScanQrBtn.onclick = async () => {
    const native = getNativeBridge()
    if (!native) return
    el.pairError.hidden = true
    try {
      const res = await native.scanQr()
      if (!res || res.cancelled) return
      // DshxNativePlugin.handleQrResult 返回 { cancelled, text }，同时向后兼容 content / value
      const raw = String(res.text || res.content || res.value || '').trim()
      if (!raw) {
        setPairManualExpanded(true)
        el.pairError.textContent = t('qrInvalid')
        el.pairError.hidden = false
        showToast(t('qrInvalid'), { error: true })
        return
      }
      const parsed = parsePairingText(raw)
      if (parsed && parsed.code) {
        state.pendingUrlPair = parsed
        const canAuto = hasPairServerCandidate(parsed)
        showPairView({ pairPayload: parsed, autoSubmit: canAuto })
        if (!canAuto) {
          setPairManualExpanded(true)
          el.pairError.textContent = t('pairServerRequired')
          el.pairError.hidden = false
          el.pairServerUrlInput.focus()
        }
      } else {
        setPairManualExpanded(true)
        el.pairError.textContent = t('qrInvalid')
        el.pairError.hidden = false
        showToast(t('qrInvalid'), { error: true })
      }
    } catch (err) {
      const msg = err?.message || t('scanQrFailed')
      setPairManualExpanded(true)
      el.pairError.textContent = msg
      el.pairError.hidden = false
      showToast(msg, { error: true })
    }
  }

  el.pairForm.addEventListener('submit', (ev) => {
    ev.preventDefault()
    void submitPairForm()
  })

  // 原生通知 & Android 16 实况胶囊（灵动岛）开关
  el.notifyToggle.addEventListener('change', async () => {
    const host = getCurrentHostRecord()
    if (!host) return
    await syncNativeNotificationsForHost(host, {
      enabled: el.notifyToggle.checked,
      liveUpdatesEnabled: el.liveUpdatesToggle.checked,
    })
    await refreshNativeSettingsUI()
  })

  el.liveUpdatesToggle.addEventListener('change', async () => {
    const host = getCurrentHostRecord()
    if (!host) return
    await syncNativeNotificationsForHost(host, {
      enabled: el.notifyToggle.checked,
      liveUpdatesEnabled: el.liveUpdatesToggle.checked,
    })
    await refreshNativeSettingsUI()
  })

  el.liveUpdatesPermBtn.onclick = async () => {
    await getNativeBridge()?.openLiveUpdateSettings?.()
    setTimeout(() => void refreshNativeSettingsUI(), 600)
  }

  el.liveUpdatesTestBtn.onclick = async () => {
    try {
      const host = getCurrentHostRecord()
      if (isNativeApp() && host) {
        const res = await syncNativeNotificationsForHost(host, {
          enabled: true,
          liveUpdatesEnabled: el.liveUpdatesToggle.checked,
        })
        await refreshNativeSettingsUI()
        if (res && !res.granted) {
          showToast(t('nativeNotifyPermDenied'), { error: true })
          return
        }
      }
      await apiFetch('/_dshx/api/notices/test', { method: 'POST', timeoutMs: 5000 })
      showToast(t('liveUpdatesTestSent'))
    } catch {
      showToast(t('networkUnreachable'), { error: true })
    }
  }

  el.bgPermBtn.onclick = async () => {
    await getNativeBridge()?.requestBackgroundPermission?.()
    setTimeout(() => void refreshNativeSettingsUI(), 600)
  }

  el.appCheckUpdateBtn.onclick = () => void checkNativeApkUpdate({ silent: false })
  el.appInstallUpdateBtn.onclick = () => void installNativeApkUpdate()

  el.modalBackdrop.addEventListener('click', (ev) => {
    if (ev.target === el.modalBackdrop) closeModal(el.modalInputWrap.hidden ? false : null)
  })

  window.addEventListener('online', () => {
    if (state.view === 'reconnect') {
      state.reconnectAttempt = 0
      void connectAndEnterHost(getCurrentHostRecord(), { silent: true })
    }
  })

  window.addEventListener('beforeinstallprompt', (ev) => {
    ev.preventDefault()
    state.deferredInstallPrompt = ev
    renderPwaBanner()
  })

  // 原生事件监听（深度链接、网络变化、通知点击直达实例、硬件返回键）
  const native = getNativeBridge()
  if (native) {
    native.onDeepLink((url) => {
      const parsed = parsePairingText(url)
      if (parsed && parsed.code) {
        state.pendingUrlPair = parsed
        showPairView({ pairPayload: parsed, autoSubmit: hasPairServerCandidate(parsed) })
      }
    })
    native.onNetworkChange((ev) => {
      if (ev?.online && state.view === 'reconnect') {
        state.reconnectAttempt = 0
        void connectAndEnterHost(getCurrentHostRecord(), { silent: true })
      }
    })
    native.onNotificationTarget((target) => {
      if (!target) return
      const host = state.hosts.find((h) => h.hostId === target.hostId) || getCurrentHostRecord()
      if (host) {
        state.unifiedConsoleDismissed = false
        void connectAndEnterHost(host, {
          preferredOrigin: target.origin || '',
          pendingInstanceKey: target.instanceKey || '',
          pendingInstanceTitle: target.title || target.instanceTitle || '',
        })
      }
    })
    native.onBackButton(() => {
      if (!el.modalBackdrop.hidden) {
        closeModal(el.modalInputWrap.hidden ? false : null)
        return
      }
      if (state.view === 'pair' && state.hosts.length > 0) {
        state.addHostMode = false
        showHubView()
        return
      }
      if (state.view === 'hub' && state.authenticated && state.online) {
        state.unifiedConsoleDismissed = false
        void openNativeUnifiedConsole({ force: true })
        return
      }
      const nowMs = Date.now()
      if (nowMs - state.lastBackAt < 1800) {
        void native.minimizeApp?.()
      } else {
        state.lastBackAt = nowMs
        showToast(t('backAgainToExit'), { duration: 1800 })
      }
    })
  }
}

// ===== 启动主流程 =====
async function bootstrap() {
  applyAppearance()
  applyStaticI18n()
  bindEvents()

  // 注册 Service Worker（浏览器/PWA），接管旧缓存自动平滑刷新
  if (!isNativeApp() && 'serviceWorker' in navigator) {
    let swReloading = false
    navigator.serviceWorker.addEventListener?.('controllerchange', () => {
      if (swReloading) return
      swReloading = true
      window.location.reload()
    })
    navigator.serviceWorker.register('/_dshx/m/sw.js', { scope: '/_dshx/' }).catch(() => {})
  }

  // 1. 原生 App 启动：从原生持久化镜像与 KeyStore 恢复主机状态与通知点击意图
  const native = getNativeBridge()
  if (native) {
    const appState = await native.loadAppState().catch(() => null)
    if (appState) {
      if (appState.deviceKey && !lsGet(STORAGE.deviceKey, '')) {
        lsSet(STORAGE.deviceKey, appState.deviceKey)
      }
      if (appState.appearanceJson) {
        const restored = parseAppearanceJson(appState.appearanceJson)
        if (restored) {
          if (restored.theme) { state.themeMode = normalizeThemeMode(restored.theme); lsSet(STORAGE.theme, state.themeMode) }
          if (restored.themePreset) { state.themePreset = restored.themePreset; lsSet(STORAGE.themePreset, state.themePreset) }
          if (restored.fontPreset) { state.fontPreset = restored.fontPreset; lsSet(STORAGE.fontPreset, state.fontPreset) }
          if (restored.fontScale) { state.fontScale = restored.fontScale; lsSet(STORAGE.fontScale, state.fontScale) }
          applyAppearance()
        }
      }
      if (!state.hosts.length && appState.hostsJson) {
        state.hosts = parseHostsJson(appState.hostsJson)
        if (state.hosts.length) lsSet(STORAGE.hosts, JSON.stringify(state.hosts))
      }
      if (!state.hosts.length && appState.fallbackHost) {
        const rebuilt = buildHostFromFallback(appState.fallbackHost)
        if (rebuilt) saveHosts([rebuilt])
      }
      if (!state.activeHostId && appState.activeHostId) {
        state.activeHostId = appState.activeHostId
        lsSet(STORAGE.activeHostId, state.activeHostId)
      }
    }
    const target = await native.consumeLaunchTarget?.().catch(() => null)
    const host = (target?.hostId && state.hosts.find((h) => h.hostId === target.hostId)) || getCurrentHostRecord()
    if (host) {
      await connectAndEnterHost(host, {
        preferredOrigin: target?.origin || '',
        pendingInstanceKey: target?.instanceKey || '',
        pendingInstanceTitle: target?.title || target?.instanceTitle || '',
      })
      void checkNativeApkUpdate({ silent: true })
      return
    }
    showPairView()
    return
  }

  // 2. 浏览器 / PWA 启动：优先兑换一次性跨链路交接票据（#handoff=）
  if (await consumeUrlHandoffTicket()) return

  const searchParams = new URLSearchParams(String(window.location.search || ''))
  state.addHostMode = searchParams.get('add') === '1'
  state.pendingUrlPair = parseUrlPairing(window.location, window.history)

  // 拉取公开健康信息以便立即同步桌面看板娘与主题外观
  try {
    const health = await apiFetch('/_dshx/api/health', { timeoutMs: 3500 })
    if (health?.ok) {
      state.health = health
      mountVisualBackdrop(health)
    }
  } catch {
    mountVisualBackdrop(null)
  }

  if (state.addHostMode) {
    showPairView({ showClose: true })
    return
  }

  // 已携带配对参数时，先检查同主机是否已配对：已配对则跳过重复提交一次性码直达 /_dshx/app/
  if (state.pendingUrlPair?.code) {
    try {
      const me = await apiFetch('/_dshx/api/me', { timeoutMs: 3500 })
      const isDifferentHost = Boolean(
        state.pendingUrlPair.hostId
        && me?.host?.hostId
        && state.pendingUrlPair.hostId !== me.host.hostId,
      )
      if (me?.device && !isDifferentHost) {
        enterBrowserUnifiedApp()
        return
      }
    } catch { /* 未配对，继续走配对流程 */ }
    showPairView({ pairPayload: state.pendingUrlPair, autoSubmit: true })
    return
  }

  // 尝试当前主机鉴权，成功直达 /_dshx/app/；未配对进配对卡；断网进统一离线重连卡
  const curOrigin = normalizeOrigin(window.location.origin)
  const existingHost = state.hosts.find((h) => hostContainsOrigin(h, curOrigin)) || getCurrentHostRecord()
  try {
    const me = await apiFetch('/_dshx/api/me', { timeoutMs: 4000 })
    if (me?.device) {
      const hostInfo = me.host || {}
      const merged = upsertSavedHost(state.hosts, {
        hostId: hostInfo.hostId || curOrigin,
        hostName: hostInfo.hostName || t('defaultHostName'),
        origin: curOrigin,
        endpoints: hostInfo.endpoints || {},
      }, curOrigin)
      saveHosts(state.hosts)
      saveActiveHostId(merged.hostId)
      enterBrowserUnifiedApp()
      return
    }
    showPairView()
  } catch (err) {
    if (isGenuineDshxUnauthorized(err)) {
      clearMobileApiCache()
      showPairView()
      return
    }
    if (existingHost) {
      await connectAndEnterHost(existingHost)
    } else {
      showReconnectView({ offline: true })
      scheduleAutoReconnect()
    }
  }
}

void bootstrap()
