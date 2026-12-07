// DSH-X 手机版 PWA 主逻辑（纯原生 ESM，零第三方依赖）
// 负责扫码/手工配对、多主机与多链路并发测速选路、实例启停、日志查看与设备管理。

import { detectInitialLang as detectMobileLang, linkTypeLabel as formatLinkTypeLabel, translate } from './i18n.js'
import {
  buildCandidateEndpoints as buildHostCandidates,
  buildHostFromFallback,
  canAutoRedirectNow,
  classifyEndpointType,
  clearHostSnapshot as removeHostSnapshot,
  filterLogLines,
  getEndpointTimeouts,
  getThemeColors,
  hostContainsOrigin,
  isEphemeralTunnelHost,
  isGenuineDshxUnauthorized,
  isTransientNetworkError,
  loadHostSnapshot as readHostSnapshot,
  normalizeFontPreset,
  normalizeFontScale,
  normalizeOrigin,
  normalizeThemeMode,
  normalizeThemePreset,
  parseAppearanceJson,
  parseHostsJson,
  parsePairingText,
  parseUrlPairing,
  probeSingleEndpoint as probeRouteEndpoint,
  raceEndpointProbes,
  redirectToEndpoint as navigateToEndpoint,
  saveHostSnapshot as writeHostSnapshot,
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
  snapshot: 'dshx_mobile_snapshot_v1',
  theme: 'dshx_mobile_theme',
  themePreset: 'dshx_mobile_theme_preset',
  fontPreset: 'dshx_mobile_font_preset',
  fontScale: 'dshx_mobile_font_scale',
  appearanceCustomized: 'dshx_mobile_appearance_customized',
  lang: 'dshx_mobile_lang',
  autoSwitch: 'dshx_mobile_auto_switch',
  lastLogKey: 'dshx_mobile_last_log_key',
  pwaDismissed: 'dshx_mobile_pwa_dismissed',
  nativeNotifyPref: 'dshx_mobile_native_notify_pref',
  nativeBgAsked: 'dshx_mobile_native_bg_asked',
}

const INSTANCES_POLL_MS = 6000
const LOGS_POLL_MS = 2500
const POLL_BACKOFF_STEPS_MS = [3000, 6000, 12000, 20000]
const LAN_UPGRADE_POLL_MS = 45000
const ROUTE_SWITCH_COOLDOWN_MS = 15000
const FAILOVER_DEBOUNCE_MS = 2000
const NETWORK_HEAL_DEBOUNCE_MS = 250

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

function lsRemove(key) {
  try {
    localStorage.removeItem(key)
  } catch {
    // 隐私模式或空间不足时静默忽略
  }
}

const DEVICE_KEY_PATTERN = /^devkey_[a-f0-9]{16,}$/i
let hadLocalDeviceKey = DEVICE_KEY_PATTERN.test(lsGet(STORAGE.deviceKey))

function detectInitialLang() {
  return detectMobileLang(lsGet(STORAGE.lang))
}

function getOrCreateDeviceKey({ syncToNative = true } = {}) {
  let key = lsGet(STORAGE.deviceKey)
  if (key && DEVICE_KEY_PATTERN.test(key)) {
    if (syncToNative) syncNativeAppState({ deviceKey: key })
    return key
  }
  const bytes = new Uint8Array(12)
  if (window.crypto && crypto.getRandomValues) {
    crypto.getRandomValues(bytes)
  } else {
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256)
  }
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  key = `devkey_${hex}`
  lsSet(STORAGE.deviceKey, key)
  if (syncToNative) syncNativeAppState({ deviceKey: key })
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

function syncNativeAppState(patch) {
  const native = getNativeBridge()
  if (!native || typeof native.saveAppState !== 'function' || !patch || typeof patch !== 'object') {
    return Promise.resolve({ ok: false })
  }
  const payload = {}
  if (Object.prototype.hasOwnProperty.call(patch, 'hostsJson')) {
    payload.hostsJson = String(patch.hostsJson ?? '')
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'activeHostId')) {
    payload.activeHostId = String(patch.activeHostId ?? '')
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'deviceKey')) {
    payload.deviceKey = String(patch.deviceKey ?? '')
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'snapshotJson')) {
    payload.snapshotJson = String(patch.snapshotJson ?? '')
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'appearanceJson')) {
    payload.appearanceJson = String(patch.appearanceJson ?? '')
  }
  if (!Object.keys(payload).length) {
    return Promise.resolve({ ok: false })
  }
  return Promise.resolve(native.saveAppState(payload)).catch(() => ({ ok: false }))
}

function getActiveOrigin() {
  return isNativeApp() ? normalizeOrigin(state.activeOrigin) : normalizeOrigin(window.location.origin)
}

function loadSavedHosts() {
  return parseHostsJson(lsGet(STORAGE.hosts, '[]'))
}

function saveHosts(hosts) {
  const json = JSON.stringify(hosts)
  lsSet(STORAGE.hosts, json)
  syncNativeAppState({ hostsJson: json })
}

function saveActiveHostId(hostId) {
  const clean = String(hostId || '').trim()
  state.activeHostId = clean
  if (clean) {
    lsSet(STORAGE.activeHostId, clean)
  } else {
    lsRemove(STORAGE.activeHostId)
  }
  syncNativeAppState({ activeHostId: clean })
}

function upsertSavedHost(hosts, incoming) {
  return upsertHostRecord(hosts, incoming, getActiveOrigin())
}

function loadHostSnapshot(hostId) {
  return readHostSnapshot(hostId, typeof localStorage !== 'undefined' ? localStorage : null, STORAGE.snapshot)
}

function saveHostSnapshot(hostId, payload) {
  const entry = writeHostSnapshot(hostId, payload, typeof localStorage !== 'undefined' ? localStorage : null, {
    key: STORAGE.snapshot,
  })
  if (entry) {
    syncNativeAppState({ snapshotJson: lsGet(STORAGE.snapshot, '') })
  }
  return entry
}

function clearHostSnapshot(hostId = '') {
  removeHostSnapshot(hostId, typeof localStorage !== 'undefined' ? localStorage : null, STORAGE.snapshot)
  syncNativeAppState({ snapshotJson: lsGet(STORAGE.snapshot, '') })
}

function restoreSnapshotJsonToLocal(snapshotJson) {
  if (!snapshotJson || typeof snapshotJson !== 'string') return false
  try {
    const parsed = JSON.parse(snapshotJson)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Object.keys(parsed).length) {
      return false
    }
    lsSet(STORAGE.snapshot, snapshotJson)
    return true
  } catch {
    return false
  }
}

async function resolveNativeHostToken(native, host) {
  if (!native || !host || typeof native.getHostToken !== 'function') return ''
  const primaryId = String(host.hostId || '').trim()
  if (primaryId) {
    const direct = await native.getHostToken(primaryId).catch(() => '')
    if (direct) return direct
  }

  const fallbackKeys = [
    host.activeEndpoint,
    host.endpoints?.lan,
    host.endpoints?.custom,
    host.endpoints?.tunnel,
  ]
    .map(normalizeOrigin)
    .filter((k, idx, arr) => k && k !== primaryId && arr.indexOf(k) === idx)

  for (const key of fallbackKeys) {
    const token = await native.getHostToken(key).catch(() => '')
    if (token) {
      if (primaryId && typeof native.setHostToken === 'function') {
        await native.setHostToken(primaryId, token).catch(() => {})
      }
      return token
    }
  }

  if (state.hosts.length === 1 && typeof native.loadAppState === 'function') {
    const saved = await native.loadAppState().catch(() => null)
    const storedIds = Array.isArray(saved?.storedTokenHostIds)
      ? [...new Set(saved.storedTokenHostIds.map((id) => String(id || '').trim()).filter(Boolean))]
      : []
    if (storedIds.length === 1 && storedIds[0] !== primaryId && !fallbackKeys.includes(storedIds[0])) {
      const token = await native.getHostToken(storedIds[0]).catch(() => '')
      if (token) {
        if (primaryId && typeof native.setHostToken === 'function') {
          await native.setHostToken(primaryId, token).catch(() => {})
        }
        return token
      }
    }
  }

  return ''
}

function reconcileActiveHostId(prevHostId, mergedHost) {
  const nextId = String(mergedHost?.hostId || '').trim()
  const prevId = String(prevHostId || '').trim()
  if (!nextId) return
  const changed = (prevId && nextId !== prevId) || state.activeHostId !== nextId
  if (!changed) return

  if (prevId && prevId !== nextId && !loadHostSnapshot(nextId)) {
    const prevSnap = loadHostSnapshot(prevId)
    if (prevSnap) {
      saveHostSnapshot(nextId, prevSnap)
    }
  }

  saveActiveHostId(nextId)
  const native = getNativeBridge()
  if (native) {
    if (state.activeToken && typeof native.setHostToken === 'function') {
      void native.setHostToken(nextId, state.activeToken).catch(() => {})
    }
    syncNativeAppState({
      hostsJson: JSON.stringify(state.hosts),
      activeHostId: nextId,
      snapshotJson: lsGet(STORAGE.snapshot, ''),
    })
    void syncNativeNotifications()
  }
}

function buildHostCandidateOrigins(host) {
  return [
    host?.activeEndpoint,
    host?.endpoints?.lan,
    host?.endpoints?.custom,
    host?.endpoints?.tunnel,
  ]
    .map(normalizeOrigin)
    .filter((u, i, arr) => u && arr.indexOf(u) === i)
}

// ===== 应用全局状态 =====

const deviceProfile = detectDeviceProfile()

const hadLocalAppearance = Boolean(lsGet(STORAGE.themePreset) || lsGet(STORAGE.theme))

const state = {
  lang: detectInitialLang(),
  theme: normalizeThemeMode(lsGet(STORAGE.theme, 'auto')),
  themePreset: normalizeThemePreset(lsGet(STORAGE.themePreset, 'ocean')),
  fontPreset: normalizeFontPreset(lsGet(STORAGE.fontPreset, 'system')),
  fontScale: normalizeFontScale(lsGet(STORAGE.fontScale, 'default')),
  autoSwitch: lsGet(STORAGE.autoSwitch, '0') === '1',
  deviceKey: getOrCreateDeviceKey({ syncToNative: hadLocalDeviceKey }),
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
  pendingRestartKeys: new Set(),
  pendingDeleteLaunchIds: new Set(),
  selectedLogKey: lsGet(STORAGE.lastLogKey, ''),
  logLines: [],
  logSearch: '',
  logAutoRefresh: true,
  logAutoScroll: true,
  logLoading: false,
  manage: {
    subTab: 'versions',
    profile: '',
    profiles: [],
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
  devices: [],
  devicesLoaded: false,
  probeResults: [],
  probing: false,
  sessionGen: 0,
  probeGen: 0,
  probeInFlightGen: 0,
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
  lanUpgradeTimer: null,
  pollingActive: false,
  instancesInFlight: false,
  logsInFlight: false,
  consecutivePollFailures: 0,
  lastRouteSwitchAt: 0,
  failoverPromise: null,
  lastFailoverAttemptAt: 0,
  lastFailoverFailedOrigin: '',
  lastNetworkOnline: true,
  lastNetworkTransport: '',
  networkHealTimer: null,
  networkUnsub: null,
  lastInstancesRenderSig: '',
  lastHostSelectSig: '',
  lastLogsRenderSig: '',
  lastEndpointsSig: '',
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
  addLaunchBtn: document.getElementById('addLaunchBtn'),

  manageSubNav: document.getElementById('manageSubNav'),
  manageProfileBar: document.getElementById('manageProfileBar'),
  manageProfileSelect: document.getElementById('manageProfileSelect'),
  manageContent: document.getElementById('manageContent'),

  logInstanceSelect: document.getElementById('logInstanceSelect'),
  logSearchInput: document.getElementById('logSearchInput'),
  logRefreshBtn: document.getElementById('logRefreshBtn'),
  logAutoRefreshBtn: document.getElementById('logAutoRefreshBtn'),
  logAutoScrollBtn: document.getElementById('logAutoScrollBtn'),
  logCopyBtn: document.getElementById('logCopyBtn'),
  logMetaKey: document.getElementById('logMetaKey'),
  logMetaLines: document.getElementById('logMetaLines'),
  logOutput: document.getElementById('logOutput'),

  probeRoutesBtn: document.getElementById('probeRoutesBtn'),
  syncDesktopThemeBtn: document.getElementById('syncDesktopThemeBtn'),
  themePresetGrid: document.getElementById('themePresetGrid'),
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
  inputDialog: document.getElementById('inputDialog'),
  inputDialogForm: document.getElementById('inputDialogForm'),
  inputDialogTitle: document.getElementById('inputDialogTitle'),
  inputDialogBody: document.getElementById('inputDialogBody'),
  inputDialogField: document.getElementById('inputDialogField'),
  inputDialogError: document.getElementById('inputDialogError'),
  inputDialogCancelBtn: document.getElementById('inputDialogCancelBtn'),
  inputDialogOkBtn: document.getElementById('inputDialogOkBtn'),
  launchDialog: document.getElementById('launchDialog'),
  launchDialogForm: document.getElementById('launchDialogForm'),
  launchDialogTitle: document.getElementById('launchDialogTitle'),
  launchNameInput: document.getElementById('launchNameInput'),
  launchVersionSelect: document.getElementById('launchVersionSelect'),
  launchProfileInput: document.getElementById('launchProfileInput'),
  launchProfileDatalist: document.getElementById('launchProfileDatalist'),
  launchAutoToggle: document.getElementById('launchAutoToggle'),
  launchDialogError: document.getElementById('launchDialogError'),
  launchDialogCancelBtn: document.getElementById('launchDialogCancelBtn'),
  launchDialogSubmitBtn: document.getElementById('launchDialogSubmitBtn'),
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

function serializeAppearance() {
  return JSON.stringify({
    theme: state.theme,
    themePreset: state.themePreset,
    fontPreset: state.fontPreset,
    fontScale: state.fontScale,
  })
}

function applyAppearance(
  { theme, themePreset, fontPreset, fontScale } = {},
  { markCustomized = false, syncNative = true } = {}
) {
  if (theme !== undefined) state.theme = normalizeThemeMode(theme)
  if (themePreset !== undefined) state.themePreset = normalizeThemePreset(themePreset)
  if (fontPreset !== undefined) state.fontPreset = normalizeFontPreset(fontPreset)
  if (fontScale !== undefined) state.fontScale = normalizeFontScale(fontScale)

  lsSet(STORAGE.theme, state.theme)
  lsSet(STORAGE.themePreset, state.themePreset)
  lsSet(STORAGE.fontPreset, state.fontPreset)
  lsSet(STORAGE.fontScale, state.fontScale)
  if (markCustomized) {
    lsSet(STORAGE.appearanceCustomized, '1')
  }

  const dark =
    state.theme === 'dark' ||
    (state.theme === 'auto' && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches)
  const colors = getThemeColors(state.themePreset, dark)

  const root = document.documentElement
  root.dataset.theme = state.theme
  root.dataset.colorScheme = dark ? 'dark' : 'light'
  root.dataset.themePreset = state.themePreset
  root.dataset.fontPreset = state.fontPreset
  root.dataset.fontScale = state.fontScale
  root.style.backgroundColor = colors.bg
  const meta = document.getElementById('metaThemeColor')
  if (meta) meta.setAttribute('content', colors.bg)

  document.querySelectorAll('[data-theme-opt]').forEach((btn) => {
    btn.setAttribute('aria-pressed', String(btn.dataset.themeOpt === state.theme))
  })
  document.querySelectorAll('[data-theme-preset]').forEach((btn) => {
    btn.setAttribute('aria-pressed', String(btn.dataset.themePreset === state.themePreset))
  })
  document.querySelectorAll('[data-font-preset]').forEach((btn) => {
    btn.setAttribute('aria-pressed', String(btn.dataset.fontPreset === state.fontPreset))
  })
  document.querySelectorAll('[data-font-scale]').forEach((btn) => {
    btn.setAttribute('aria-pressed', String(btn.dataset.fontScale === state.fontScale))
  })

  invalidateRenderSignatures()
  getNativeBridge()?.setStatusBarTheme?.(dark)
  if (syncNative) {
    syncNativeAppState({ appearanceJson: serializeAppearance() })
  }
}

function applyTheme(mode, opts = {}) {
  applyAppearance({ theme: mode }, opts)
}

function restoreAppearanceFromNative(appearanceJson) {
  if (hadLocalAppearance || !appearanceJson) return false
  const parsed = parseAppearanceJson(appearanceJson)
  if (!parsed) return false
  applyAppearance(parsed, { markCustomized: false, syncNative: false })
  return true
}

function renderDesktopAppearanceSyncBtn() {
  if (!el.syncDesktopThemeBtn) return
  const app = state.me?.host?.appearance
  el.syncDesktopThemeBtn.hidden = !(app && typeof app === 'object')
}

function maybeAdoptDesktopAppearance(appearance) {
  renderDesktopAppearanceSyncBtn()
  if (!appearance || typeof appearance !== 'object') return
  if (lsGet(STORAGE.appearanceCustomized) === '1') return
  const patch = {}
  if (appearance.themePreset) patch.themePreset = appearance.themePreset
  if (appearance.fontPreset) patch.fontPreset = appearance.fontPreset
  if (appearance.fontScale) patch.fontScale = appearance.fontScale
  if (!Object.keys(patch).length) return
  applyAppearance(patch, { markCustomized: false, syncNative: true })
}

function applyLanguage(lang, { skipRender = false } = {}) {
  state.lang = lang === 'en' ? 'en' : 'zh'
  lsSet(STORAGE.lang, state.lang)
  document.documentElement.lang = state.lang === 'en' ? 'en' : 'zh-CN'
  invalidateRenderSignatures()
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
  if (el.logSearchInput) el.logSearchInput.placeholder = t('logSearchPlaceholder')
  if (el.launchNameInput) el.launchNameInput.placeholder = t('launchNamePlaceholder')
  if (el.launchProfileInput) el.launchProfileInput.placeholder = t('launchProfilePlaceholder')
  updatePairServerHint()
  if (!skipRender) {
    renderAll()
  }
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

let inputDialogResolver = null

function askTextInput({ title, body = '', value = '', placeholder = '', okText, maxLength = 64, requiredMsg = '' }) {
  el.inputDialogTitle.textContent = title
  el.inputDialogBody.textContent = body
  el.inputDialogBody.hidden = !body
  el.inputDialogField.value = String(value || '')
  el.inputDialogField.placeholder = placeholder
  el.inputDialogField.maxLength = maxLength
  el.inputDialogError.hidden = true
  el.inputDialogError.textContent = ''
  el.inputDialogCancelBtn.textContent = t('cancel')
  el.inputDialogOkBtn.textContent = okText || t('save')
  el.inputDialog.dataset.requiredMsg = requiredMsg || ''
  el.inputDialog.hidden = false
  setTimeout(() => {
    el.inputDialogField.focus()
    el.inputDialogField.select()
  }, 20)
  return new Promise((resolve) => {
    inputDialogResolver = resolve
  })
}

function closeInputDialog(result) {
  el.inputDialog.hidden = true
  if (inputDialogResolver) {
    const fn = inputDialogResolver
    inputDialogResolver = null
    fn(result)
  }
}

function resetManageState() {
  state.manage.profile = ''
  state.manage.profiles = []
  state.manage.legacyUnsupported = false
  state.manage.loading = false
  state.manage.error = ''
  state.manage.versions = null
  state.manage.versionsChecking = false
  state.manage.versionsBusy = false
  state.manage.plugins = null
  state.manage.pluginsUpdating = false
  state.manage.mcp = null
  state.manage.mcpProbes = {}
  state.manage.mcpProbingAll = false
  state.manage.mcpProbingNames = new Set()
  state.manage.skills = null
  state.manage.sync = null
  state.manage.syncBusy = false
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

function invalidateRenderSignatures() {
  state.lastInstancesRenderSig = ''
  state.lastHostSelectSig = ''
  state.lastLogsRenderSig = ''
  state.lastEndpointsSig = ''
}

function nextSessionGen() {
  state.sessionGen += 1
  state.probeGen += 1
  state.probeInFlightGen = 0
  state.instancesInFlight = false
  state.logsInFlight = false
  state.consecutivePollFailures = 0
  state.failoverPromise = null
  resetManageState()
  invalidateRenderSignatures()
  return state.sessionGen
}

function prewarmNativeSession({ origin = '', token = '' } = {}) {
  const native = getNativeBridge()
  if (!native || typeof native.prewarmSession !== 'function') return
  const targetOrigin = normalizeOrigin(origin || state.activeOrigin)
  const targetToken = String(token || state.activeToken || '')
  if (!state.authenticated || !targetOrigin || !targetToken) return
  void Promise.resolve(native.prewarmSession({ origin: targetOrigin, token: targetToken })).catch(() => {})
}

function canAutoSwitchNativeRoute({ force = false } = {}) {
  if (force) return true
  return Date.now() - state.lastRouteSwitchAt >= ROUTE_SWITCH_COOLDOWN_MS
}

async function failoverNativeOrigin({ failedOrigin = '', gen = state.sessionGen } = {}) {
  if (!isNativeApp() || !state.authenticated || gen !== state.sessionGen) return ''
  const normFailed = normalizeOrigin(failedOrigin)
  if (normFailed && state.activeOrigin && state.activeOrigin !== normFailed) {
    return state.activeOrigin
  }
  if (state.failoverPromise) {
    return state.failoverPromise
  }
  const nowMs = Date.now()
  if (nowMs - state.lastFailoverAttemptAt < FAILOVER_DEBOUNCE_MS && state.lastFailoverFailedOrigin === normFailed) {
    return ''
  }

  const host = getCurrentHostRecord()
  const candidates = buildCandidateEndpoints(host)
  if (candidates.length <= 1) return ''

  state.lastFailoverAttemptAt = nowMs
  state.lastFailoverFailedOrigin = normFailed
  const expectedHostId = host.hostId && !/^https?:\/\//i.test(host.hostId) ? host.hostId : ''

  const applyElected = (bestRes) => {
    if (!bestRes?.url || gen !== state.sessionGen) return ''
    if (normFailed && bestRes.url === normFailed) return ''
    const currentIsFailing = Boolean(normFailed && state.activeOrigin === normFailed)
    if (!canAutoSwitchNativeRoute({ force: currentIsFailing })) return ''

    state.activeOrigin = bestRes.url
    state.lastRouteSwitchAt = Date.now()
    state.consecutivePollFailures = 0
    state.bannerDismissedUrl = ''
    clearUnreachableBanner()
    if (bestRes.data?.ok) {
      state.health = bestRes.data
    }
    const prevHostId = host.hostId
    const mergedHost = upsertSavedHost(state.hosts, {
      hostId: bestRes.data?.hostId || host.hostId,
      hostName: bestRes.data?.hostName || host.hostName,
      endpoints: host.endpoints,
      origin: bestRes.url,
    })
    saveHosts(state.hosts)
    reconcileActiveHostId(prevHostId, mergedHost)
    state.probeResults = [{ ...bestRes, isCurrent: true }]
    renderConnectionChip()
    renderEndpointsPanel()
    renderFooterNote()
    void syncNativeNotifications()
    prewarmNativeSession({ origin: bestRes.url, token: state.activeToken })
    return bestRes.url
  }

  const promise = new Promise((resolve) => {
    let settled = false
    const finish = (origin) => {
      if (settled) return
      settled = true
      resolve(origin)
    }
    const raceCandidates = candidates.map((c) => ({
      ...c,
      isCurrent: Boolean(normFailed && c.url === normFailed),
    }))
    void raceEndpointProbes(raceCandidates, probeSingleEndpoint, {
      expectedHostId,
      isCancelled: () => gen !== state.sessionGen,
      onFastFailover: (bestRes) => {
        const elected = applyElected(bestRes)
        if (elected) finish(elected)
      },
    })
      .then((results) => {
        if (gen !== state.sessionGen) {
          finish('')
          return
        }
        if (!settled) {
          const bestAlt = results
            .filter((r) => r && r.status === 'ok' && r.url !== normFailed)
            .filter((r) => !expectedHostId || !r.data?.hostId || String(r.data.hostId).trim() === expectedHostId)
            .sort((a, b) => (a.rttMs ?? Infinity) - (b.rttMs ?? Infinity))[0]
          finish(bestAlt ? applyElected(bestAlt) : '')
        }
        const curOrigin = getActiveOrigin()
        state.probeResults = results.map((r) => ({
          ...r,
          isCurrent: Boolean(curOrigin && r.url === curOrigin),
        }))
        renderConnectionChip()
        renderEndpointsPanel()
      })
      .catch(() => finish(''))
  }).finally(() => {
    if (state.failoverPromise === promise) {
      state.failoverPromise = null
    }
  })

  state.failoverPromise = promise
  return promise
}

function getCurrentHostId() {
  return String(state.me?.host?.hostId || state.activeHostId || getCurrentHostRecord()?.hostId || '').trim()
}

function clearCurrentHostSnapshot(extraHostId = '') {
  const ids = new Set()
  for (const id of [extraHostId, state.activeHostId, state.me?.host?.hostId, state.health?.hostId]) {
    const clean = String(id || '').trim()
    if (clean) ids.add(clean)
  }
  const curOrigin = getActiveOrigin()
  if (curOrigin) {
    ids.add(curOrigin)
    for (const h of state.hosts) {
      if (h?.hostId && hostContainsOrigin(h, curOrigin)) {
        ids.add(String(h.hostId).trim())
      }
    }
  }
  for (const id of ids) {
    clearHostSnapshot(id)
  }
}

async function apiFetch(
  path,
  {
    method = 'GET',
    body,
    timeoutMs,
    connectTimeoutMs,
    readTimeoutMs,
    skipAuthHandling = false,
    skipFailover = false,
    origin = '',
    token,
  } = {}
) {
  const reqGen = state.sessionGen
  const native = getNativeBridge()
  if (native) {
    const targetOrigin = normalizeOrigin(origin || getActiveOrigin())
    if (!targetOrigin) {
      throw new ApiError(t('pairServerRequired'), { status: 0 })
    }
    const authToken = token !== undefined ? token : state.activeToken
    const epTimeouts = getEndpointTimeouts(targetOrigin)
    const effectiveReadMs = readTimeoutMs ?? timeoutMs ?? epTimeouts.readMs
    const effectiveConnectMs =
      connectTimeoutMs ?? (timeoutMs ? Math.min(timeoutMs, epTimeouts.connectMs) : epTimeouts.connectMs)
    const effectiveTimeoutMs = timeoutMs ?? effectiveReadMs

    const tryAutoFailoverGet = async (err) => {
      const upperMethod = String(method || 'GET').toUpperCase()
      if (
        upperMethod !== 'GET' ||
        skipFailover ||
        path === '/_dshx/api/health' ||
        reqGen !== state.sessionGen ||
        !state.authenticated ||
        !isTransientNetworkError(err) ||
        isGenuineDshxUnauthorized(err)
      ) {
        return null
      }
      const curOrigin = getActiveOrigin()
      if (origin && curOrigin && targetOrigin !== curOrigin) {
        return null
      }
      const switchedOrigin = await failoverNativeOrigin({ failedOrigin: targetOrigin, gen: reqGen })
      if (!switchedOrigin || switchedOrigin === targetOrigin || reqGen !== state.sessionGen) {
        return null
      }
      return apiFetch(path, {
        method,
        body,
        timeoutMs,
        connectTimeoutMs,
        readTimeoutMs,
        skipAuthHandling,
        skipFailover: true,
        origin: switchedOrigin,
        token: authToken,
      })
    }

    let res
    try {
      res = await native.request(targetOrigin, path, {
        method,
        body,
        token: authToken,
        timeoutMs: effectiveTimeoutMs,
        connectTimeoutMs: effectiveConnectMs,
        readTimeoutMs: effectiveReadMs,
      })
    } catch (err) {
      const netErr = err instanceof ApiError ? err : new ApiError(err?.message || 'Network error', { status: 0 })
      const retried = await tryAutoFailoverGet(netErr)
      if (retried !== null) return retried
      throw netErr
    }
    const status = Number(res?.status || 0)
    const data = res?.data ?? null
    if (status < 200 || status >= 300) {
      const msg = (data && (data.error || data.message)) || (status ? `HTTP ${status}` : 'Network error')
      const apiErr = new ApiError(msg, { status, data, retryAfterSec: Number(res?.retryAfterSec || 0) })
      if (isGenuineDshxUnauthorized(apiErr) && !skipAuthHandling && reqGen === state.sessionGen) {
        handleSessionUnauthorized({ originToPrefill: targetOrigin })
      } else {
        const retried = await tryAutoFailoverGet(apiErr)
        if (retried !== null) return retried
      }
      throw apiErr
    }
    return data || {}
  }

  const effectiveTimeoutMs = timeoutMs ?? 10000
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), effectiveTimeoutMs)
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

      const msg = (data && (data.error || data.message)) || `HTTP ${res.status}`
      const apiErr = new ApiError(msg, { status: res.status, data, retryAfterSec })
      if (isGenuineDshxUnauthorized(apiErr) && !skipAuthHandling && reqGen === state.sessionGen) {
        handleSessionUnauthorized()
      }
      throw apiErr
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

function handleSessionUnauthorized({ originToPrefill = '', hostId = '' } = {}) {
  const targetHostId = String(hostId || state.activeHostId || '').trim()
  clearCurrentHostSnapshot(hostId)
  clearMobileApiCache()
  clearUnreachableBanner()
  const wasVisible = state.authenticated || !el.consoleShell.hidden
  const prefill = normalizeOrigin(originToPrefill || state.activeOrigin)
  if (isNativeApp()) {
    const native = getNativeBridge()
    if (targetHostId) {
      void native?.deleteHostToken?.(targetHostId).catch(() => {})
    }
    void native?.configureNotifications?.({ enabled: false }).catch(() => {})
    saveActiveHostId('')
  }
  nextSessionGen()
  state.authenticated = false
  state.me = null
  state.activeToken = ''
  state.probing = false
  state.probeResults = []
  state.instances = []
  state.launches = []
  state.activeInstanceKey = ''
  state.instancesLoaded = false
  state.instancesError = ''
  stopPolling()
  if (!wasVisible && !el.pairView.hidden) return
  showPairView({ modal: false, errorMessage: t('sessionExpired') })
  if (isNativeApp() && prefill) {
    el.pairServerUrlInput.value = prefill
    updatePairServerHint()
  }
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
    nextSessionGen()
    state.activeOrigin = clean
    state.lastRouteSwitchAt = Date.now()
    state.consecutivePollFailures = 0
    state.bannerDismissedUrl = ''
    state.probeResults = []
    state.probing = false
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
    el.routeBanner.dataset.kind = ''
    renderAll()
    void syncNativeNotifications()
    prewarmNativeSession({ origin: clean, token: state.activeToken })
    showToast(t('routeSwitched', { type: linkTypeLabel(classifyEndpointType(clean, host.endpoints)) }))
    void Promise.all([
      loadInstances({ silent: true, force: true }),
      probeHostRoutes({ allowAutoSwitch: false }),
    ])
    return
  }
  navigateToEndpoint(clean)
}

async function probeHostRoutes({ allowAutoSwitch = false, manual = false } = {}) {
  if (state.probing && state.probeInFlightGen === state.sessionGen) {
    return state.probeResults
  }
  const mySessionGen = state.sessionGen
  const myProbeGen = ++state.probeGen
  state.probeInFlightGen = mySessionGen
  state.probing = true
  renderConnectionChip()
  renderEndpointsPanel()

  const host = getCurrentHostRecord()
  const candidates = buildCandidateEndpoints(host)
  let results = []
  try {
    results = await Promise.all(candidates.map((candidate) => probeSingleEndpoint(candidate)))
  } finally {
    if (mySessionGen === state.sessionGen && myProbeGen === state.probeGen) {
      state.probing = false
      if (state.probeInFlightGen === mySessionGen) state.probeInFlightGen = 0
    }
  }

  if (mySessionGen !== state.sessionGen || myProbeGen !== state.probeGen) {
    return results
  }

  // 用当前端点的健康检查结果顺手刷新 host 元信息与隧道公网地址
  const curRes = results.find((r) => r.isCurrent)
  if (curRes && curRes.status === 'ok' && curRes.data) {
    state.health = curRes.data
    state.consecutivePollFailures = 0
    clearUnreachableBanner()
    const discoveredTunnel = normalizeOrigin(curRes.data.tunnel?.publicUrl || '')
    const discoveredHostId = String(curRes.data.hostId || '').trim()
    if ((discoveredTunnel || (discoveredHostId && discoveredHostId !== host.hostId)) && state.authenticated) {
      const prevHostId = host.hostId
      const mergedHost = upsertSavedHost(state.hosts, {
        hostId: discoveredHostId || host.hostId,
        hostName: curRes.data.hostName || host.hostName,
        endpoints: discoveredTunnel ? { tunnel: discoveredTunnel } : {},
      })
      saveHosts(state.hosts)
      reconcileActiveHostId(prevHostId, mergedHost)
    }
  }

  state.probeResults = results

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
    el.routeBanner.dataset.kind = ''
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
    const canSwitchNow = isNativeApp()
      ? canAutoSwitchNativeRoute({ force: false })
      : canAutoRedirectNow(best.url)
    if (allowAutoSwitch && state.autoSwitch && canSwitchNow) {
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

  if (isNativeApp() && state.probeResults.length > 0 && !state.probeResults.some((r) => r.status === 'ok')) {
    showUnreachableBanner(getCurrentHostRecord())
    return
  }

  el.routeBanner.hidden = true
  el.routeBanner.dataset.kind = ''
}

function hasHostEphemeralTunnel(host) {
  const urls = [host?.endpoints?.tunnel, host?.activeEndpoint].filter(Boolean)
  return urls.some((raw) => {
    try {
      return isEphemeralTunnelHost(new URL(raw).hostname)
    } catch {
      return isEphemeralTunnelHost(raw)
    }
  })
}

function showUnreachableBanner(host = getCurrentHostRecord()) {
  if (!state.authenticated || state.pairModalOpen) {
    el.routeBanner.hidden = true
    el.routeBanner.dataset.kind = ''
    return
  }
  const ephemeral = hasHostEphemeralTunnel(host)
  el.routeBanner.className = 'route-banner warn'
  el.routeBanner.dataset.kind = 'unreachable'
  el.routeBannerTitle.textContent = t('hostUnreachableTitle')
  el.routeBannerSub.textContent = ephemeral
    ? t('hostUnreachableEphemeralSub')
    : t('hostUnreachableSub')
  el.routeBannerActions.replaceChildren(
    createEl('button', {
      type: 'button',
      class: 'btn btn-sm btn-primary',
      text: t('retry'),
      onClick: () => {
        if (isNativeApp()) {
          const curHost = getCurrentHostRecord()
          if (curHost) {
            void connectNativeHostLive(curHost, state.sessionGen)
            return
          }
        }
        void refreshCurrentTab({ manual: true })
      },
    }),
    createEl('button', {
      type: 'button',
      class: 'btn btn-sm btn-ghost',
      text: t('rescanUpdate'),
      onClick: () => {
        showPairView({ modal: true })
      },
    })
  )
  el.routeBanner.hidden = false
}

function clearUnreachableBanner() {
  if (el.routeBanner && el.routeBanner.dataset.kind === 'unreachable') {
    el.routeBanner.hidden = true
    el.routeBanner.dataset.kind = ''
  }
}

function showRouteBanner({ warn, title, sub, targetUrl, actionLabel }) {
  el.routeBanner.className = warn ? 'route-banner warn' : 'route-banner'
  el.routeBanner.dataset.kind = 'route'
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
        el.routeBanner.dataset.kind = ''
      },
    })
  )
  el.routeBanner.hidden = false
}

// ===== 业务数据加载 =====

function applyInstancesResponse(data, hostIdOverride = '') {
  state.consecutivePollFailures = 0
  clearUnreachableBanner()
  state.launches = Array.isArray(data.launches) ? data.launches : []
  state.instances = Array.isArray(data.instances) ? data.instances : []
  state.activeInstanceKey = String(data.activeInstanceKey || '')
  state.instancesLoaded = true
  state.instancesError = ''
  const targetHostId = String(hostIdOverride || getCurrentHostId() || '').trim()
  if (targetHostId) {
    saveHostSnapshot(targetHostId, {
      instances: state.instances,
      launches: state.launches,
      activeInstanceKey: state.activeInstanceKey,
    })
  }
  syncLogInstanceSelection()
  renderInstancesTab()
}

async function loadInstances({ silent = false, force = false } = {}) {
  if (!state.authenticated) return
  if (silent && state.instancesInFlight && !force) return
  const gen = state.sessionGen
  const targetHostId = getCurrentHostId()
  state.instancesInFlight = true
  if (!silent && !state.instancesLoaded) {
    renderInstancesLoading()
  }
  try {
    const data = await apiFetch('/_dshx/api/instances')
    if (gen !== state.sessionGen || (targetHostId && getCurrentHostId() && targetHostId !== getCurrentHostId())) return
    applyInstancesResponse(data, targetHostId)
  } catch (err) {
    if (gen !== state.sessionGen || (targetHostId && getCurrentHostId() && targetHostId !== getCurrentHostId())) return
    if (isGenuineDshxUnauthorized(err)) return
    state.consecutivePollFailures += 1
    state.instancesError = err?.message || 'Network error'
    state.instancesLoaded = true
    renderInstancesTab()
  } finally {
    if (gen === state.sessionGen) {
      state.instancesInFlight = false
    }
  }
}

function syncLogInstanceSelection() {
  const keys = state.instances.map((i) => i.key)
  if (state.selectedLogKey === '__launcher__' || (state.selectedLogKey && keys.includes(state.selectedLogKey))) {
    renderLogInstanceSelect()
    return
  }
  const preferred =
    (state.activeInstanceKey && keys.includes(state.activeInstanceKey) && state.activeInstanceKey) ||
    keys[0] ||
    '__launcher__'
  state.selectedLogKey = preferred
  if (preferred) lsSet(STORAGE.lastLogKey, preferred)
  renderLogInstanceSelect()
}

async function loadLogs({ silent = false } = {}) {
  if (!state.authenticated) return
  if (silent && state.logsInFlight) return
  const gen = state.sessionGen
  const key = state.selectedLogKey
  if (!key) {
    state.logLines = []
    renderLogsOutput()
    return
  }
  state.logsInFlight = true
  if (!silent) {
    state.logLoading = true
    el.logRefreshBtn.classList.add('spinning')
  }
  try {
    const data = await apiFetch(`/_dshx/api/logs?key=${encodeURIComponent(key)}&limit=150`)
    if (gen !== state.sessionGen) return
    state.consecutivePollFailures = 0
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
    if (gen !== state.sessionGen) return
    if (isGenuineDshxUnauthorized(err)) return
    state.consecutivePollFailures += 1
    if (!silent) showToast(t('actionFailed', { msg: err.message || 'Error' }), { error: true })
  } finally {
    if (gen === state.sessionGen) {
      state.logsInFlight = false
      state.logLoading = false
      el.logRefreshBtn.classList.remove('spinning')
    }
  }
}

async function loadDevices() {
  if (!state.authenticated) return
  const gen = state.sessionGen
  try {
    const data = await apiFetch('/_dshx/api/devices')
    if (gen !== state.sessionGen) return
    state.devices = Array.isArray(data.devices) ? data.devices : []
    state.devicesLoaded = true
    renderDevicesList()
  } catch (err) {
    if (gen !== state.sessionGen) return
    if (isGenuineDshxUnauthorized(err)) return
    showToast(t('actionFailed', { msg: err.message || 'Error' }), { error: true })
  }
}

async function refreshCurrentTab({ manual = false } = {}) {
  if (!state.authenticated) return
  if (manual) {
    state.consecutivePollFailures = 0
    el.refreshBtn.classList.add('spinning')
  }
  try {
    if (manual && isNativeApp() && el.routeBanner?.dataset.kind === 'unreachable') {
      const curHost = getCurrentHostRecord()
      if (curHost) {
        await connectNativeHostLive(curHost, state.sessionGen)
        return
      }
    }
    const jobs = [loadInstances({ silent: true, force: manual })]
    if (state.activeTab === 'manage') jobs.push(loadManageActiveView({ silent: !manual, force: manual }))
    if (state.activeTab === 'logs') jobs.push(loadLogs({ silent: !manual }))
    if (state.activeTab === 'settings') jobs.push(loadDevices())
    if (manual) jobs.push(probeHostRoutes({ allowAutoSwitch: false, manual: false }))
    await Promise.all(jobs)
  } finally {
    if (manual && state.pollingActive) {
      resetPollingSchedule()
    }
    el.refreshBtn.classList.remove('spinning')
  }
}

function getPollDelayMs(baseMs) {
  if (state.consecutivePollFailures <= 0) return baseMs
  const idx = Math.min(state.consecutivePollFailures - 1, POLL_BACKOFF_STEPS_MS.length - 1)
  return POLL_BACKOFF_STEPS_MS[idx]
}

async function maybeProbeLanUpgrade() {
  if (
    document.hidden ||
    !state.authenticated ||
    !state.autoSwitch ||
    state.probing ||
    state.pairModalOpen ||
    state.consecutivePollFailures > 0 ||
    state.lastNetworkOnline === false
  ) {
    return
  }
  if (!canAutoSwitchNativeRoute({ force: false })) return

  const host = getCurrentHostRecord()
  const lanOrigin = normalizeOrigin(host?.endpoints?.lan || '')
  const curOrigin = getActiveOrigin()
  if (!lanOrigin || !curOrigin || lanOrigin === curOrigin) return
  if (classifyEndpointType(curOrigin, host.endpoints) === 'lan') return

  const gen = state.sessionGen
  const expectedHostId = host.hostId && !/^https?:\/\//i.test(host.hostId) ? host.hostId : ''
  const res = await probeSingleEndpoint({ url: lanOrigin, type: 'lan', isCurrent: false })
  if (gen !== state.sessionGen || !state.authenticated || !state.autoSwitch) return
  if (res.status !== 'ok' || !Number.isFinite(res.rttMs)) return
  if (expectedHostId && res.data?.hostId && String(res.data.hostId).trim() !== expectedHostId) return

  const curProbe = state.probeResults.find((r) => r.isCurrent && r.status === 'ok' && Number.isFinite(r.rttMs))
  if (curProbe && res.rttMs >= curProbe.rttMs) return
  const canSwitch = isNativeApp()
    ? canAutoSwitchNativeRoute({ force: false })
    : canAutoRedirectNow(lanOrigin)
  if (!canSwitch) return

  redirectToEndpoint(lanOrigin)
}

function scheduleInstancesPoll() {
  if (!state.pollingActive) return
  if (state.instancesTimer) clearTimeout(state.instancesTimer)
  const delay = getPollDelayMs(INSTANCES_POLL_MS)
  state.instancesTimer = setTimeout(async () => {
    state.instancesTimer = null
    if (!state.pollingActive) return
    try {
      if (!document.hidden && state.authenticated && state.activeTab === 'instances') {
        const curHost = getCurrentHostRecord()
        const multiNative = isNativeApp() && buildCandidateEndpoints(curHost).length > 1
        if (state.consecutivePollFailures > 0 && multiNative) {
          await connectNativeHostLive(curHost, state.sessionGen)
        } else {
          await loadInstances({ silent: true })
        }
      }
    } finally {
      if (state.pollingActive) scheduleInstancesPoll()
    }
  }, delay)
}

function scheduleLogsPoll() {
  if (!state.pollingActive) return
  if (state.logsTimer) clearTimeout(state.logsTimer)
  const delay = getPollDelayMs(LOGS_POLL_MS)
  state.logsTimer = setTimeout(async () => {
    state.logsTimer = null
    if (!state.pollingActive) return
    try {
      if (!document.hidden && state.authenticated && state.activeTab === 'logs' && state.logAutoRefresh && state.selectedLogKey) {
        await loadLogs({ silent: true })
      }
    } finally {
      if (state.pollingActive) scheduleLogsPoll()
    }
  }, delay)
}

function scheduleLanUpgradeCheck() {
  if (!state.pollingActive) return
  if (state.lanUpgradeTimer) clearTimeout(state.lanUpgradeTimer)
  state.lanUpgradeTimer = setTimeout(async () => {
    state.lanUpgradeTimer = null
    if (!state.pollingActive) return
    try {
      await maybeProbeLanUpgrade()
    } finally {
      if (state.pollingActive) scheduleLanUpgradeCheck()
    }
  }, LAN_UPGRADE_POLL_MS)
}

function resetPollingSchedule() {
  if (!state.pollingActive) return
  scheduleInstancesPoll()
  scheduleLogsPoll()
}

function startPolling() {
  stopPolling()
  state.pollingActive = true
  scheduleInstancesPoll()
  scheduleLogsPoll()
  scheduleLanUpgradeCheck()
}

function stopPolling() {
  state.pollingActive = false
  if (state.instancesTimer) clearTimeout(state.instancesTimer)
  if (state.logsTimer) clearTimeout(state.logsTimer)
  if (state.lanUpgradeTimer) clearTimeout(state.lanUpgradeTimer)
  state.instancesTimer = null
  state.logsTimer = null
  state.lanUpgradeTimer = null
}

function scheduleNetworkHeal({ online = true } = {}) {
  if (state.networkHealTimer) {
    clearTimeout(state.networkHealTimer)
    state.networkHealTimer = null
  }
  if (!online) return
  state.consecutivePollFailures = 0
  state.networkHealTimer = setTimeout(() => {
    state.networkHealTimer = null
    if (!state.authenticated || document.hidden) return
    state.consecutivePollFailures = 0
    if (isNativeApp()) {
      const curHost = getCurrentHostRecord()
      if (curHost) {
        void connectNativeHostLive(curHost, state.sessionGen).then(() => {
          if (state.authenticated && !document.hidden && state.activeTab !== 'instances') {
            void refreshCurrentTab({ manual: false })
          }
        })
      } else {
        void refreshCurrentTab({ manual: false })
      }
    } else {
      void probeHostRoutes({ allowAutoSwitch: true })
      void refreshCurrentTab({ manual: false })
    }
    resetPollingSchedule()
  }, NETWORK_HEAL_DEBOUNCE_MS)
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
    if (!isGenuineDshxUnauthorized(err)) {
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
    if (!isGenuineDshxUnauthorized(err)) {
      showToast(t('actionFailed', { msg: err.message || 'Error' }), { error: true })
    }
  } finally {
    state.pendingStopKeys.delete(inst.key)
    renderInstancesTab()
  }
}

async function restartInstance(inst) {
  if (!inst?.key || state.pendingRestartKeys.has(inst.key)) return
  const displayName = `${inst.version || ''} · ${inst.profile || ''}`.replace(/^\s*·\s*|\s*·\s*$/g, '') || inst.key
  const ok = await askConfirm({
    title: t('restartConfirmTitle'),
    body: t('restartConfirmBody', { name: displayName }),
    okText: t('restart'),
    danger: false,
  })
  if (!ok) return

  state.pendingRestartKeys.add(inst.key)
  renderInstancesTab()
  try {
    await apiFetch('/_dshx/api/instances/restart', {
      method: 'POST',
      body: {
        key: inst.key,
        launchId: inst.launchId || undefined,
        version: inst.version || '',
        profile: inst.profile || '',
      },
    })
    showToast(t('instanceRestarted'))
    await loadInstances({ silent: true, force: true })
  } catch (err) {
    if (!isGenuineDshxUnauthorized(err)) {
      const msg = Number(err?.status) === 404 ? t('legacyServerUnsupported') : t('actionFailed', { msg: err.message || 'Error' })
      showToast(msg, { error: true })
    }
  } finally {
    state.pendingRestartKeys.delete(inst.key)
    renderInstancesTab()
  }
}

async function deleteLaunch(launch) {
  if (!launch?.id || state.pendingDeleteLaunchIds.has(launch.id)) return
  const name = launch.name || [launch.version, launch.profile].filter(Boolean).join(' · ') || launch.id
  const ok = await askConfirm({
    title: t('deleteLaunchConfirmTitle'),
    body: t('deleteLaunchConfirmBody', { name }),
    okText: t('deleteLaunch'),
    danger: true,
  })
  if (!ok) return

  state.pendingDeleteLaunchIds.add(launch.id)
  renderInstancesTab()
  try {
    await apiFetch(`/_dshx/api/launches/${encodeURIComponent(launch.id)}`, { method: 'DELETE' })
    showToast(t('launchDeleted'))
    await loadInstances({ silent: true, force: true })
  } catch (err) {
    if (!isGenuineDshxUnauthorized(err)) {
      const msg = Number(err?.status) === 404 ? t('legacyServerUnsupported') : t('actionFailed', { msg: err.message || 'Error' })
      showToast(msg, { error: true })
    }
  } finally {
    state.pendingDeleteLaunchIds.delete(launch.id)
    renderInstancesTab()
  }
}

function populateLaunchDialogOptions(versionsData) {
  const installed = Array.isArray(versionsData?.installed) ? versionsData.installed : []
  const versionList = []
  const seenVer = new Set()
  for (const item of installed) {
    const v = typeof item === 'string' ? item : String(item?.version || '').trim()
    if (v && !seenVer.has(v)) {
      seenVer.add(v)
      versionList.push(v)
    }
  }
  for (const inst of state.instances) {
    const v = String(inst?.version || '').trim()
    if (v && !seenVer.has(v)) {
      seenVer.add(v)
      versionList.push(v)
    }
  }
  const currentVer = String(versionsData?.current || '').trim()
  const opts = [
    createEl('option', {
      value: 'auto',
      text: currentVer ? `${t('launchVersionAuto')} (${currentVer})` : t('launchVersionAuto'),
      selected: !currentVer,
    }),
  ]
  for (const ver of versionList) {
    opts.push(createEl('option', {
      value: ver,
      text: ver,
      selected: Boolean(currentVer && ver === currentVer),
    }))
  }
  el.launchVersionSelect.replaceChildren(...opts)

  const profiles = Array.isArray(versionsData?.profiles) ? versionsData.profiles.filter(Boolean) : []
  const profileSet = new Set(['web', ...profiles])
  for (const l of state.launches) {
    if (l?.profile) profileSet.add(l.profile)
  }
  el.launchProfileDatalist.replaceChildren(
    ...[...profileSet].map((p) => createEl('option', { value: p }))
  )
  if (!el.launchProfileInput.value.trim()) {
    el.launchProfileInput.value = String(versionsData?.activeProfile || 'web')
  }
}

async function openLaunchDialog() {
  el.launchNameInput.value = ''
  el.launchProfileInput.value = state.manage.profile || state.manage.versions?.activeProfile || 'web'
  el.launchAutoToggle.checked = false
  el.launchDialogError.hidden = true
  el.launchDialogError.textContent = ''
  el.launchDialogSubmitBtn.disabled = false
  el.launchDialogSubmitBtn.textContent = t('launchCreateSubmit')
  populateLaunchDialogOptions(state.manage.versions)
  el.launchDialog.hidden = false
  setTimeout(() => el.launchNameInput.focus(), 20)

  if (!state.manage.versions && !state.manage.legacyUnsupported) {
    try {
      const data = await apiFetch('/_dshx/api/versions')
      state.manage.versions = data
      syncManageProfiles(data.profiles, data.activeProfile)
      if (!el.launchDialog.hidden) {
        populateLaunchDialogOptions(data)
      }
    } catch (err) {
      if (Number(err?.status) === 404) {
        state.manage.legacyUnsupported = true
      }
    }
  }
}

function closeLaunchDialog() {
  el.launchDialog.hidden = true
}

async function handleLaunchDialogSubmit(event) {
  event.preventDefault()
  const name = el.launchNameInput.value.trim()
  const version = el.launchVersionSelect.value || 'auto'
  const profile = el.launchProfileInput.value.trim() || 'web'
  const autoLaunch = Boolean(el.launchAutoToggle.checked)

  if (!name || name.length > 32) {
    el.launchDialogError.textContent = t('launchNameRequired')
    el.launchDialogError.hidden = false
    return
  }

  el.launchDialogError.hidden = true
  el.launchDialogSubmitBtn.disabled = true
  el.launchDialogSubmitBtn.textContent = t('launchCreating')
  try {
    await apiFetch('/_dshx/api/launches', {
      method: 'POST',
      body: { name, version, profile, autoLaunch },
    })
    closeLaunchDialog()
    showToast(t('launchCreated'))
    await loadInstances({ silent: true, force: true })
  } catch (err) {
    if (isGenuineDshxUnauthorized(err)) {
      closeLaunchDialog()
      return
    }
    el.launchDialogError.textContent =
      Number(err?.status) === 404 ? t('legacyServerUnsupported') : (err?.message || t('actionFailed', { msg: 'Error' }))
    el.launchDialogError.hidden = false
  } finally {
    el.launchDialogSubmitBtn.disabled = false
    el.launchDialogSubmitBtn.textContent = t('launchCreateSubmit')
  }
}

// ===== 设备重命名、吊销与退出 =====

async function renameDevice(dev) {
  if (!dev?.deviceId) return
  const nextName = await askTextInput({
    title: t('renameDeviceTitle'),
    body: t('renameDeviceHint'),
    value: dev.deviceName || '',
    okText: t('save'),
    maxLength: 64,
    requiredMsg: t('deviceNameRequired'),
  })
  if (nextName === null) return
  const trimmed = nextName.trim()
  if (!trimmed || trimmed === String(dev.deviceName || '').trim()) return

  try {
    await apiFetch(`/_dshx/api/devices/${encodeURIComponent(dev.deviceId)}`, {
      method: 'PATCH',
      body: { deviceName: trimmed },
    })
    if (state.me?.device?.deviceId === dev.deviceId) {
      state.me.device.deviceName = trimmed
    }
    showToast(t('deviceRenamed'))
    await loadDevices()
  } catch (err) {
    if (!isGenuineDshxUnauthorized(err)) {
      const msg = Number(err?.status) === 404 ? t('legacyServerUnsupported') : t('actionFailed', { msg: err.message || 'Error' })
      showToast(msg, { error: true })
    }
  }
}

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
      const revokedHostId = getCurrentHostId()
      if (isNativeApp() && revokedHostId) {
        await getNativeBridge().configureNotifications?.({ enabled: false }).catch(() => {})
        await getNativeBridge().deleteHostToken(revokedHostId).catch(() => {})
      }
      clearCurrentHostSnapshot()
      clearMobileApiCache()
      clearUnreachableBanner()
      if (revokedHostId) {
        state.hosts = state.hosts.filter((h) => h.hostId !== revokedHostId)
        saveHosts(state.hosts)
      }
      saveActiveHostId('')
      nextSessionGen()
      state.authenticated = false
      state.me = null
      state.activeToken = ''
      state.probing = false
      state.probeResults = []
      state.instances = []
      state.launches = []
      state.activeInstanceKey = ''
      state.instancesLoaded = false
      state.instancesError = ''
      stopPolling()
      showPairView({ modal: false })
      return
    }
    await loadDevices()
  } catch (err) {
    if (!isGenuineDshxUnauthorized(err)) {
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
  const revokedHostId = getCurrentHostId()
  if (isNativeApp() && revokedHostId) {
    await getNativeBridge().configureNotifications?.({ enabled: false }).catch(() => {})
    await getNativeBridge().deleteHostToken(revokedHostId).catch(() => {})
  }
  clearCurrentHostSnapshot()
  clearMobileApiCache()
  clearUnreachableBanner()
  if (revokedHostId) {
    state.hosts = state.hosts.filter((h) => h.hostId !== revokedHostId)
    saveHosts(state.hosts)
  }
  saveActiveHostId('')
  nextSessionGen()
  state.authenticated = false
  state.me = null
  state.activeToken = ''
  state.probing = false
  state.probeResults = []
  state.instances = []
  state.launches = []
  state.activeInstanceKey = ''
  state.instancesLoaded = false
  state.instancesError = ''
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
  evaluateSmartRouteBanner({ allowAutoSwitch: false })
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
        const pairEndpoints = {
          lan: parsedPaste?.endpoints?.lan || state.pendingUrlPair?.endpoints?.lan || '',
          tunnel: parsedPaste?.endpoints?.tunnel || state.pendingUrlPair?.endpoints?.tunnel || '',
          custom: parsedPaste?.endpoints?.custom || state.pendingUrlPair?.endpoints?.custom || '',
        }
        const probeCandidates = candidates.map((url) => ({
          url,
          type: classifyEndpointType(url, pairEndpoints),
          isCurrent: false,
        }))
        const expectedPairHostId = String(parsedPaste?.hostId || state.pendingUrlPair?.hostId || '').trim()
        pairOrigin = await new Promise((resolve) => {
          let settled = false
          const finish = (url) => {
            if (settled) return
            settled = true
            resolve(url)
          }
          void raceEndpointProbes(probeCandidates, probeSingleEndpoint, {
            expectedHostId: expectedPairHostId,
            onFastFailover: (best) => {
              if (best?.url) finish(best.url)
            },
          }).then((probeResults) => {
            const fastest = probeResults
              .filter((r) => r.status === 'ok' && Number.isFinite(r.rttMs))
              .sort((a, b) => a.rttMs - b.rttMs)[0]
            finish(fastest ? fastest.url : candidates[0])
          })
        })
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
      saveActiveHostId(mergedHost.hostId)
      syncNativeAppState({ deviceKey: state.deviceKey })
      state.activeOrigin = effectiveOrigin
      state.activeToken = String(data.token || '')
      void syncNativeNotifications()
    } else {
      state.activeHostId = mergedHost.hostId
    }

    clearUnreachableBanner()
    nextSessionGen()
    state.pendingUrlPair = null
    state.authenticated = true
    if (native) {
      prewarmNativeSession({ origin: state.activeOrigin, token: state.activeToken })
    }
    state.me = {
      device: data.device || null,
      host: hostInfo.appearance ? { ...mergedHost, appearance: hostInfo.appearance } : mergedHost,
    }
    maybeAdoptDesktopAppearance(hostInfo.appearance)
    state.instances = []
    state.launches = []
    state.activeInstanceKey = ''
    state.instancesLoaded = false
    state.instancesError = ''
    state.probeResults = []
    state.probing = false

    el.pairCodeInput.value = ''
    hidePairView()
    showToast(t('pairSuccess'))
    await enterAuthenticatedConsole()
    if (native) {
      void ensureAppVersionLoaded().then(() => renderAppUpdateUI())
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
  const list = state.hosts.length ? state.hosts : [currentHost]
  const items = list.map((h) => ({
    hostId: h.hostId,
    label: h.hostName || h.activeEndpoint || t('defaultHostName'),
    isCur: h.hostId === currentHost.hostId || (origin && hostContainsOrigin(h, origin)),
  }))
  const sig = JSON.stringify([state.lang, items])
  if (sig === state.lastHostSelectSig && el.hostSelect.value !== '__add__') {
    return
  }
  state.lastHostSelectSig = sig

  const options = items.map((item) => createEl('option', {
    value: item.hostId,
    text: item.label,
    selected: item.isCur,
  }))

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
    if (el.connChip) el.connChip.dataset.state = 'probing'
    el.connDot.className = 'conn-dot probing'
    el.connLabel.textContent = t('connecting')
    el.connRtt.textContent = ''
    return
  }

  if (current && current.status === 'ok') {
    if (el.connChip) el.connChip.dataset.state = 'online'
    el.connDot.className = 'conn-dot online'
    el.connLabel.textContent = linkTypeLabel(curType)
    el.connRtt.textContent = `${current.rttMs}ms`
    return
  }

  if (current && current.status !== 'ok') {
    if (el.connChip) el.connChip.dataset.state = 'offline'
    el.connDot.className = 'conn-dot offline'
    el.connLabel.textContent = t('offline')
    el.connRtt.textContent = ''
    return
  }

  const chipState = state.authenticated ? 'online' : 'probing'
  if (el.connChip) el.connChip.dataset.state = chipState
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
    const dark = document.documentElement.dataset.colorScheme === 'dark'
    const colors = getThemeColors(state.themePreset, dark)
    await native.openDshInstance({
      origin,
      instanceKey,
      token: state.activeToken,
      hostId: host?.hostId || '',
      hostName: host?.hostName || '',
      instanceTitle,
      darkTheme: dark,
      themePreset: state.themePreset,
      bgColor: colors.bg,
      barBgColor: colors.barBg,
      accentColor: colors.accent,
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
  state.lastInstancesRenderSig = ''
  if (el.runningCount) el.runningCount.textContent = '0'
  if (el.launchesCount) el.launchesCount.textContent = '0'
  if (el.quickSwitchStrip) el.quickSwitchStrip.hidden = true
  el.runningList.replaceChildren(
    createEl('div', { class: 'skeleton-card' }),
    createEl('div', { class: 'skeleton-card' })
  )
  el.launchesList.replaceChildren(createEl('div', { class: 'skeleton-card' }))
}

function computeInstancesRenderSignature(stoppedLaunches) {
  return JSON.stringify([
    state.lang,
    isNativeApp(),
    state.instancesLoaded,
    state.instancesError,
    state.activeInstanceKey,
    [...state.pendingStartIds].sort(),
    [...state.pendingStopKeys].sort(),
    [...state.pendingRestartKeys].sort(),
    [...state.pendingDeleteLaunchIds].sort(),
    state.instances.map((inst) => [
      inst.key,
      inst.version,
      inst.profile,
      inst.name,
      inst.ready !== false,
      Boolean(inst.active),
      formatTargetInfo(inst.target).label,
      formatRelativeDuration(inst.startedAt),
    ]),
    stoppedLaunches.map((launch) => [
      launch.id,
      launch.name,
      launch.version,
      launch.profile,
      launch.runningKey,
      formatTargetInfo(launch.target).label,
    ]),
  ])
}

function renderInstancesTab() {
  const stoppedLaunches = state.launches.filter((launch) => !launch.runningKey)

  if (!state.instancesLoaded && !state.instances.length && !state.launches.length) {
    if (el.launchesSection) el.launchesSection.hidden = false
    renderInstancesLoading()
    return
  }

  const sig = computeInstancesRenderSignature(stoppedLaunches)
  if (sig === state.lastInstancesRenderSig) {
    return
  }
  state.lastInstancesRenderSig = sig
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
      const isRestarting = state.pendingRestartKeys.has(inst.key)
      const busy = isStopping || isRestarting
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
            class: `btn btn-ghost btn-icon-only${isRestarting ? ' spinning' : ''}`,
            title: isRestarting ? t('restarting') : t('restart'),
            'aria-label': t('restart'),
            disabled: busy,
            onClick: (e) => {
              e.stopPropagation()
              void restartInstance(inst)
            },
          }, [
            createSvgIcon(['M21 12a9 9 0 1 1-2.64-6.36', 'M21 3v6h-6']),
          ]),
          createEl('button', {
            type: 'button',
            class: 'btn btn-danger btn-icon-only',
            title: t('stop'),
            'aria-label': t('stop'),
            disabled: busy,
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

  // 渲染未运行的启动项（始终保留区块头以支持「+ 新建」启动项）
  if (el.launchesSection) el.launchesSection.hidden = false
  if (!stoppedLaunches.length) {
    if (!state.instances.length) {
      el.launchesList.replaceChildren(
        createEl('div', { class: 'empty-state' }, [
          createEl('p', { class: 'empty-title', text: t('noLaunchesTitle') }),
          createEl('p', { class: 'empty-desc', text: t('noLaunchesDesc') }),
        ])
      )
    } else {
      el.launchesList.replaceChildren(
        createEl('div', { class: 'list-row' }, [
          createEl('span', { class: 'row-sub', text: t('allLaunchesRunning') }),
        ])
      )
    }
  } else {
    const rows = stoppedLaunches.map((launch) => {
      const idKey = launch.id || `${launch.version}@${launch.profile}`
      const isStarting = state.pendingStartIds.has(idKey)
      const isDeleting = Boolean(launch.id && state.pendingDeleteLaunchIds.has(launch.id))
      const canDelete = Boolean(launch.id && launch.id !== 'default')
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
          canDelete
            ? createEl('button', {
                type: 'button',
                class: 'btn btn-danger btn-icon-only',
                title: t('deleteLaunch'),
                'aria-label': t('deleteLaunch'),
                disabled: isStarting || isDeleting,
                onClick: () => void deleteLaunch(launch),
              }, [
                createSvgIcon(['M3 6h18', 'M8 6V4h8v2', 'M19 6l-1 14H6L5 6', 'M10 11v6', 'M14 11v6']),
              ])
            : null,
          createEl('button', {
            type: 'button',
            class: 'btn btn-sm btn-primary',
            disabled: isStarting || isDeleting,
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
  el.logInstanceSelect.disabled = false
  const opts = state.instances.map((inst) => {
    const label = inst.version && inst.profile ? `${inst.version} · ${inst.profile}` : inst.key
    return createEl('option', {
      value: inst.key,
      text: label,
      selected: inst.key === state.selectedLogKey,
    })
  })
  opts.push(createEl('option', {
    value: '__launcher__',
    text: t('launcherSystemLogs'),
    selected: state.selectedLogKey === '__launcher__' || !state.selectedLogKey,
  }))
  el.logInstanceSelect.replaceChildren(...opts)
}

function getDisplayedLogLines() {
  return filterLogLines(state.logLines, state.logSearch)
}

function renderLogsOutput() {
  const total = state.logLines.length
  const filtered = getDisplayedLogLines()
  const hasFilter = Boolean(state.logSearch && state.logSearch.trim())
  let content = ''
  if (!state.selectedLogKey) {
    content = t('noLogsInstance')
  } else if (!total) {
    content = t('logsEmpty')
  } else if (hasFilter && !filtered.length) {
    content = t('logsNoMatch')
  } else {
    content = filtered.join('\n')
  }

  const sig = `${state.lang}\0${state.selectedLogKey}\0${state.logSearch}\0${state.logAutoRefresh ? 1 : 0}\0${state.logAutoScroll ? 1 : 0}\0${filtered.length}/${total}\0${content}`
  if (sig === state.lastLogsRenderSig) {
    return
  }
  state.lastLogsRenderSig = sig

  el.logAutoRefreshBtn.setAttribute('aria-pressed', String(state.logAutoRefresh))
  el.logAutoScrollBtn.setAttribute('aria-pressed', String(state.logAutoScroll))
  el.logMetaKey.textContent =
    state.selectedLogKey === '__launcher__' ? t('launcherSystemLogs') : (state.selectedLogKey || '—')
  el.logMetaLines.textContent = hasFilter
    ? t('linesFilteredCount', { shown: filtered.length, total })
    : t('linesCount', { n: total })

  el.logOutput.textContent = content
  if (state.selectedLogKey && state.logAutoScroll) {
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

  const sig = JSON.stringify([
    state.lang,
    isNativeApp(),
    state.probing,
    host.hostId,
    fastestUrl,
    candidates.map((c) => {
      const res = resultMap.get(c.url)
      return [c.url, c.type, c.isCurrent, res?.status || '', res?.rttMs ?? null]
    }),
  ])
  if (sig === state.lastEndpointsSig) {
    return
  }
  state.lastEndpointsSig = sig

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
          class: 'btn btn-sm btn-ghost',
          text: t('rename'),
          onClick: () => renameDevice(dev),
        }),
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
                clearHostSnapshot(host.hostId)
                if (isNativeApp() && host.hostId) {
                  void getNativeBridge()?.deleteHostToken?.(host.hostId).catch(() => {})
                }
                clearMobileApiCache()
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
  if (isNativeApp()) {
    await activateNativeHost(host, { isBoot: false })
    return
  }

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
    let fastHit = ''
    const results = await raceEndpointProbes(probeCandidates, probeSingleEndpoint, {
      expectedHostId: host.hostId && !/^https?:\/\//i.test(host.hostId) ? host.hostId : '',
      onFastFailover: (best) => {
        if (!fastHit && best?.url) fastHit = best.url
      },
    })
    const fastest = results
      .filter((r) => r.status === 'ok' && Number.isFinite(r.rttMs))
      .sort((a, b) => a.rttMs - b.rttMs)[0]
    targetOrigin = fastest ? fastest.url : (fastHit || host.activeEndpoint || candidates[0])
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
  if (nativeMode) {
    void refreshNativeBackgroundState()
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
  if (!isStandalonePwa() && !isNativeApp()) {
    parts.push(t('footerPwaHint'))
  }
  el.appFooterNote.textContent = parts.join(' · ')
}

// ===== 管理 Tab（版本 / 插件 / MCP / 技能 / 云同步 + 旧服务端 404 优雅降级） =====

function syncManageProfiles(profiles, activeProfile) {
  const list = Array.isArray(profiles) ? profiles.map((p) => String(p || '').trim()).filter(Boolean) : []
  if (list.length) {
    state.manage.profiles = [...new Set(list)]
  }
  const candidate = String(activeProfile || '').trim()
  if (candidate && (!state.manage.profile || (list.length && !list.includes(state.manage.profile)))) {
    state.manage.profile = candidate
  } else if (!state.manage.profile && state.manage.profiles.length) {
    state.manage.profile = state.manage.profiles[0]
  }
  renderManageProfileBar()
}

function renderManageProfileBar() {
  if (!el.manageProfileBar || !el.manageProfileSelect) return
  const needsProfile = ['plugins', 'mcp', 'skills'].includes(state.manage.subTab)
  if (!needsProfile || state.manage.legacyUnsupported || !state.manage.profiles.length) {
    el.manageProfileBar.hidden = true
    return
  }
  el.manageProfileBar.hidden = false
  const opts = state.manage.profiles.map((p) =>
    createEl('option', {
      value: p,
      text: p,
      selected: p === state.manage.profile,
    })
  )
  el.manageProfileSelect.replaceChildren(...opts)
}

function manageProfileQuery() {
  return state.manage.profile ? `?profile=${encodeURIComponent(state.manage.profile)}` : ''
}

function handleManageError(err, { silent = false } = {}) {
  if (isGenuineDshxUnauthorized(err)) return
  if (Number(err?.status) === 404) {
    state.manage.legacyUnsupported = true
    state.manage.error = ''
    renderManageTab()
    return
  }
  state.manage.error = err?.message || 'Network error'
  renderManageTab()
  if (!silent) {
    showToast(t('actionFailed', { msg: state.manage.error }), { error: true })
  }
}

async function loadManageVersions({ check = false, silent = false } = {}) {
  if (!state.authenticated) return
  const gen = state.sessionGen
  state.manage.error = ''
  if (check) state.manage.versionsChecking = true
  else if (!state.manage.versions && !silent) state.manage.loading = true
  renderManageTab()
  try {
    const path = check ? '/_dshx/api/versions?check=1' : '/_dshx/api/versions'
    const data = await apiFetch(path, { timeoutMs: check ? 15000 : 10000 })
    if (gen !== state.sessionGen) return
    state.manage.legacyUnsupported = false
    state.manage.versions = data
    syncManageProfiles(data.profiles, data.activeProfile)
    if (check) showToast(t('versionsCheckedToast'))
  } catch (err) {
    if (gen !== state.sessionGen) return
    handleManageError(err, { silent })
  } finally {
    if (gen === state.sessionGen) {
      state.manage.loading = false
      state.manage.versionsChecking = false
      renderManageTab()
    }
  }
}

async function installManageVersion(version) {
  if (!version || state.manage.versionsBusy) return
  state.manage.versionsBusy = true
  renderManageTab()
  try {
    await apiFetch('/_dshx/api/versions/install', {
      method: 'POST',
      body: { version },
      timeoutMs: 60000,
    })
    showToast(t('versionsInstalledToast', { ver: version }))
    await Promise.all([
      loadManageVersions({ silent: true }),
      loadInstances({ silent: true, force: true }),
    ])
  } catch (err) {
    if (!isGenuineDshxUnauthorized(err)) {
      const msg = Number(err?.status) === 404 ? t('legacyServerUnsupported') : t('actionFailed', { msg: err.message || 'Error' })
      showToast(msg, { error: true })
    }
  } finally {
    state.manage.versionsBusy = false
    renderManageTab()
  }
}

async function uninstallManageVersion(version) {
  if (!version || state.manage.versionsBusy) return
  const ok = await askConfirm({
    title: t('versionsUninstallTitle'),
    body: t('versionsUninstallBody', { ver: version }),
    okText: t('versionsUninstall'),
    danger: true,
  })
  if (!ok) return
  state.manage.versionsBusy = true
  renderManageTab()
  try {
    await apiFetch('/_dshx/api/versions/uninstall', {
      method: 'POST',
      body: { version },
      timeoutMs: 30000,
    })
    showToast(t('versionsUninstalledToast', { ver: version }))
    await loadManageVersions({ silent: true })
  } catch (err) {
    if (!isGenuineDshxUnauthorized(err)) {
      const msg = Number(err?.status) === 404 ? t('legacyServerUnsupported') : t('actionFailed', { msg: err.message || 'Error' })
      showToast(msg, { error: true })
    }
  } finally {
    state.manage.versionsBusy = false
    renderManageTab()
  }
}

async function loadManagePlugins({ silent = false } = {}) {
  if (!state.authenticated) return
  const gen = state.sessionGen
  state.manage.error = ''
  if (!state.manage.plugins && !silent) state.manage.loading = true
  renderManageTab()
  try {
    const data = await apiFetch(`/_dshx/api/plugins${manageProfileQuery()}`)
    if (gen !== state.sessionGen) return
    state.manage.legacyUnsupported = false
    state.manage.plugins = data
    syncManageProfiles(data.profiles, data.profile)
  } catch (err) {
    if (gen !== state.sessionGen) return
    handleManageError(err, { silent })
  } finally {
    if (gen === state.sessionGen) {
      state.manage.loading = false
      renderManageTab()
    }
  }
}

async function toggleManagePlugin(plugin, enabled, checkboxEl) {
  try {
    const data = await apiFetch('/_dshx/api/plugins/toggle', {
      method: 'POST',
      body: { name: plugin.name, enabled: Boolean(enabled), profile: state.manage.profile || undefined },
    })
    if (Array.isArray(data.plugins)) {
      state.manage.plugins = { ...(state.manage.plugins || {}), ...data }
      renderManageTab()
    } else {
      await loadManagePlugins({ silent: true })
    }
    showToast(t('pluginsToggledToast'))
  } catch (err) {
    if (checkboxEl) checkboxEl.checked = !enabled
    if (!isGenuineDshxUnauthorized(err)) {
      showToast(t('actionFailed', { msg: err.message || 'Error' }), { error: true })
    }
  }
}

async function updateManagePlugins({ name = '', all = false } = {}) {
  if (state.manage.pluginsUpdating) return
  state.manage.pluginsUpdating = true
  renderManageTab()
  try {
    const body = { profile: state.manage.profile || undefined }
    if (all) body.all = true
    else if (name) body.name = name
    const data = await apiFetch('/_dshx/api/plugins/update', {
      method: 'POST',
      body,
      timeoutMs: 45000,
    })
    if (Array.isArray(data.plugins)) {
      state.manage.plugins = { ...(state.manage.plugins || {}), ...data }
    } else {
      await loadManagePlugins({ silent: true })
    }
    showToast(t('pluginsUpdatedToast'))
  } catch (err) {
    if (!isGenuineDshxUnauthorized(err)) {
      showToast(t('actionFailed', { msg: err.message || 'Error' }), { error: true })
    }
  } finally {
    state.manage.pluginsUpdating = false
    renderManageTab()
  }
}

async function loadManageMcp({ silent = false } = {}) {
  if (!state.authenticated) return
  const gen = state.sessionGen
  state.manage.error = ''
  if (!state.manage.mcp && !silent) state.manage.loading = true
  renderManageTab()
  try {
    const data = await apiFetch(`/_dshx/api/mcp${manageProfileQuery()}`)
    if (gen !== state.sessionGen) return
    state.manage.legacyUnsupported = false
    state.manage.mcp = data
    syncManageProfiles(data.profiles, data.profile)
  } catch (err) {
    if (gen !== state.sessionGen) return
    handleManageError(err, { silent })
  } finally {
    if (gen === state.sessionGen) {
      state.manage.loading = false
      renderManageTab()
    }
  }
}

async function toggleManageMcp(srv, enabled, checkboxEl) {
  try {
    const data = await apiFetch('/_dshx/api/mcp/toggle', {
      method: 'POST',
      body: {
        serverName: srv.serverName,
        id: srv.id || undefined,
        enabled: Boolean(enabled),
        profile: state.manage.profile || undefined,
      },
    })
    if (Array.isArray(data.servers)) {
      state.manage.mcp = { ...(state.manage.mcp || {}), ...data }
      renderManageTab()
    } else {
      await loadManageMcp({ silent: true })
    }
    showToast(t('mcpToggledToast'))
  } catch (err) {
    if (checkboxEl) checkboxEl.checked = !enabled
    if (!isGenuineDshxUnauthorized(err)) {
      showToast(t('actionFailed', { msg: err.message || 'Error' }), { error: true })
    }
  }
}

async function probeManageMcp(serverNames = null) {
  const isAll = !Array.isArray(serverNames) || !serverNames.length
  if (isAll) {
    if (state.manage.mcpProbingAll) return
    state.manage.mcpProbingAll = true
  } else {
    for (const n of serverNames) state.manage.mcpProbingNames.add(n)
  }
  renderManageTab()
  try {
    const body = { profile: state.manage.profile || undefined }
    if (!isAll) body.serverNames = serverNames
    const data = await apiFetch('/_dshx/api/mcp/probe', {
      method: 'POST',
      body,
      timeoutMs: 25000,
    })
    const results = Array.isArray(data.results) ? data.results : []
    for (const r of results) {
      if (r && r.serverName) state.manage.mcpProbes[r.serverName] = r
    }
    showToast(t('mcpProbeDone'))
  } catch (err) {
    if (!isGenuineDshxUnauthorized(err)) {
      showToast(t('actionFailed', { msg: err.message || 'Error' }), { error: true })
    }
  } finally {
    if (isAll) {
      state.manage.mcpProbingAll = false
    } else {
      for (const n of serverNames) state.manage.mcpProbingNames.delete(n)
    }
    renderManageTab()
  }
}

async function loadManageSkills({ silent = false } = {}) {
  if (!state.authenticated) return
  const gen = state.sessionGen
  state.manage.error = ''
  if (!state.manage.skills && !silent) state.manage.loading = true
  renderManageTab()
  try {
    const data = await apiFetch(`/_dshx/api/skills${manageProfileQuery()}`)
    if (gen !== state.sessionGen) return
    state.manage.legacyUnsupported = false
    state.manage.skills = data
    syncManageProfiles(data.profiles, data.profile)
  } catch (err) {
    if (gen !== state.sessionGen) return
    handleManageError(err, { silent })
  } finally {
    if (gen === state.sessionGen) {
      state.manage.loading = false
      renderManageTab()
    }
  }
}

async function toggleManageSkill(skill, enabled, checkboxEl) {
  try {
    const data = await apiFetch('/_dshx/api/skills/toggle', {
      method: 'POST',
      body: {
        root: skill.root,
        path: skill.path,
        enabled: Boolean(enabled),
        profile: state.manage.profile || undefined,
      },
    })
    if (Array.isArray(data.skills)) {
      state.manage.skills = { ...(state.manage.skills || {}), ...data }
      renderManageTab()
    } else {
      await loadManageSkills({ silent: true })
    }
    showToast(t('skillsToggledToast'))
  } catch (err) {
    if (checkboxEl) checkboxEl.checked = !enabled
    if (!isGenuineDshxUnauthorized(err)) {
      showToast(t('actionFailed', { msg: err.message || 'Error' }), { error: true })
    }
  }
}

async function setManageLocalSkills(enabled, checkboxEl) {
  try {
    const data = await apiFetch('/_dshx/api/skills/local', {
      method: 'POST',
      body: { enabled: Boolean(enabled), profile: state.manage.profile || undefined },
    })
    state.manage.skills = { ...(state.manage.skills || {}), ...data, localSkills: Boolean(data.localSkills ?? enabled) }
    renderManageTab()
    showToast(t('skillsToggledToast'))
  } catch (err) {
    if (checkboxEl) checkboxEl.checked = !enabled
    if (!isGenuineDshxUnauthorized(err)) {
      showToast(t('actionFailed', { msg: err.message || 'Error' }), { error: true })
    }
  }
}

async function loadManageSync({ silent = false } = {}) {
  if (!state.authenticated) return
  const gen = state.sessionGen
  state.manage.error = ''
  if (!state.manage.sync && !silent) state.manage.loading = true
  renderManageTab()
  try {
    const data = await apiFetch('/_dshx/api/sync')
    if (gen !== state.sessionGen) return
    state.manage.legacyUnsupported = false
    state.manage.sync = data
  } catch (err) {
    if (gen !== state.sessionGen) return
    handleManageError(err, { silent })
  } finally {
    if (gen === state.sessionGen) {
      state.manage.loading = false
      renderManageTab()
    }
  }
}

async function runManageSync(mode) {
  if (state.manage.syncBusy) return
  state.manage.syncBusy = true
  renderManageTab()
  try {
    const data = await apiFetch('/_dshx/api/sync/run', {
      method: 'POST',
      body: { mode },
      timeoutMs: 60000,
    })
    state.manage.sync = { ...(state.manage.sync || {}), ...data }
    showToast(mode === 'up' ? t('syncUploadedToast') : t('syncDownloadedToast'))
  } catch (err) {
    if (!isGenuineDshxUnauthorized(err)) {
      showToast(t('actionFailed', { msg: err.message || 'Error' }), { error: true })
    }
  } finally {
    state.manage.syncBusy = false
    renderManageTab()
  }
}

async function stopManageSync() {
  if (state.manage.syncBusy) return
  state.manage.syncBusy = true
  renderManageTab()
  try {
    const data = await apiFetch('/_dshx/api/sync/stop', { method: 'POST', body: {} })
    state.manage.sync = { ...(state.manage.sync || {}), ...data }
    showToast(t('syncStoppedToast'))
  } catch (err) {
    if (!isGenuineDshxUnauthorized(err)) {
      showToast(t('actionFailed', { msg: err.message || 'Error' }), { error: true })
    }
  } finally {
    state.manage.syncBusy = false
    renderManageTab()
  }
}

async function loadManageActiveView({ silent = false, force = false } = {}) {
  if (!state.authenticated) return
  if (state.manage.legacyUnsupported && !force) {
    renderManageTab()
    return
  }
  const sub = state.manage.subTab
  if (sub === 'versions') return loadManageVersions({ silent })
  if (sub === 'plugins') return loadManagePlugins({ silent })
  if (sub === 'mcp') return loadManageMcp({ silent })
  if (sub === 'skills') return loadManageSkills({ silent })
  if (sub === 'sync') return loadManageSync({ silent })
}

function switchManageSubTab(subTab) {
  if (!['versions', 'plugins', 'mcp', 'skills', 'sync'].includes(subTab)) return
  state.manage.subTab = subTab
  state.manage.error = ''
  document.querySelectorAll('[data-manage-tab]').forEach((btn) => {
    btn.setAttribute('aria-selected', String(btn.dataset.manageTab === subTab))
  })
  renderManageProfileBar()
  renderManageTab()
  void loadManageActiveView({ silent: false })
}

function formatSyncStateSummary(rawState) {
  if (!rawState) return ''
  if (typeof rawState === 'string') return rawState
  if (typeof rawState === 'object') {
    const parts = []
    if (rawState.phase || rawState.status) parts.push(String(rawState.phase || rawState.status))
    if (rawState.mode) parts.push(String(rawState.mode))
    if (rawState.label) parts.push(String(rawState.label))
    if (rawState.message) parts.push(String(rawState.message))
    if (rawState.error) parts.push(String(rawState.error))
    if (rawState.at || rawState.updatedAt) {
      const rel = formatRelativeDuration(rawState.at || rawState.updatedAt)
      if (rel) parts.push(rel)
    }
    return parts.join(' · ')
  }
  return ''
}

function renderManageVersionsView() {
  const data = state.manage.versions
  const installedRaw = Array.isArray(data?.installed) ? data.installed : []
  const installed = installedRaw
    .map((item) => {
      if (typeof item === 'string') return { version: item, current: item === data?.current, running: false }
      if (item && typeof item === 'object' && item.version) {
        return {
          version: String(item.version),
          current: Boolean(item.current || (data?.current && item.version === data.current)),
          running: Boolean(item.running),
        }
      }
      return null
    })
    .filter(Boolean)

  const current = String(data?.current || '')
  const latest = String(data?.latest || '')
  const hasNewLatest = Boolean(
    latest &&
    !installed.some((v) => v.version === latest) &&
    (!current || compareSemver(latest, current) > 0)
  )

  const bannerActions = [
    createEl('button', {
      type: 'button',
      class: 'btn btn-sm btn-ghost',
      disabled: state.manage.versionsChecking || state.manage.versionsBusy,
      text: state.manage.versionsChecking ? t('versionsChecking') : t('versionsCheckBtn'),
      onClick: () => void loadManageVersions({ check: true }),
    }),
  ]
  if (hasNewLatest) {
    bannerActions.unshift(
      createEl('button', {
        type: 'button',
        class: 'btn btn-sm btn-primary',
        disabled: state.manage.versionsBusy,
        text: state.manage.versionsBusy ? t('versionsInstalling') : `${t('versionsInstallLatest')} (${latest})`,
        onClick: () => void installManageVersion(latest),
      })
    )
  }

  const bannerCard = createEl('div', { class: 'card manage-banner-card' }, [
    createEl('div', { class: 'manage-kv-grid' }, [
      createEl('div', { class: 'manage-kv' }, [
        createEl('span', { class: 'manage-kv-label', text: t('versionsCurrentLabel') }),
        createEl('span', { class: 'manage-kv-val', text: current || '—' }),
      ]),
      createEl('div', { class: 'manage-kv' }, [
        createEl('span', { class: 'manage-kv-label', text: t('versionsLatestLabel') }),
        createEl('span', { class: 'manage-kv-val', text: latest || '—' }),
      ]),
    ]),
    createEl('div', { class: 'manage-actions-row' }, [
      ...bannerActions,
      data?.channel ? createEl('span', { class: 'badge', text: String(data.channel) }) : null,
    ]),
  ])

  const listNode = installed.length
    ? createEl('div', { class: 'card list-card' }, installed.map((item) =>
        createEl('div', { class: 'list-row' }, [
          createEl('div', { class: 'row-info' }, [
            createEl('div', { class: 'row-title' }, [
              createEl('span', { class: 'mono', text: item.version }),
              item.current ? createEl('span', { class: 'badge status-active', text: t('versionsBadgeCurrent') }) : null,
              item.running ? createEl('span', { class: 'badge status-running', text: t('versionsBadgeRunning') }) : null,
            ]),
          ]),
          createEl('div', { class: 'row-actions' }, [
            createEl('button', {
              type: 'button',
              class: 'btn btn-sm btn-danger',
              disabled: item.running || state.manage.versionsBusy,
              text: t('versionsUninstall'),
              onClick: () => void uninstallManageVersion(item.version),
            }),
          ]),
        ])
      ))
    : createEl('div', { class: 'empty-state' }, [
        createEl('p', { class: 'empty-desc', text: t('versionsEmpty') }),
      ])

  return [
    bannerCard,
    createEl('div', { class: 'section' }, [
      createEl('div', { class: 'section-head' }, [
        createEl('h2', { class: 'section-title' }, [
          createEl('span', { text: t('versionsInstalledTitle') }),
          createEl('span', { class: 'count-pill', text: String(installed.length) }),
        ]),
      ]),
      listNode,
    ]),
  ]
}

function renderManagePluginsView() {
  const plugins = Array.isArray(state.manage.plugins?.plugins) ? state.manage.plugins.plugins : []
  const hasUpdates = plugins.some((p) => p && p.latest && p.latest !== p.version)

  const head = createEl('div', { class: 'section-head' }, [
    createEl('h2', { class: 'section-title' }, [
      createEl('span', { text: t('pluginsCountTitle') }),
      createEl('span', { class: 'count-pill', text: String(plugins.length) }),
    ]),
    plugins.length
      ? createEl('button', {
          type: 'button',
          class: `btn btn-sm ${hasUpdates ? 'btn-primary' : 'btn-ghost'}`,
          disabled: state.manage.pluginsUpdating,
          text: state.manage.pluginsUpdating ? t('pluginsUpdating') : t('pluginsUpdateAll'),
          onClick: () => void updateManagePlugins({ all: true }),
        })
      : null,
  ])

  const body = plugins.length
    ? createEl('div', { class: 'card list-card' }, plugins.map((plugin) => {
        const canUpdate = Boolean(plugin.latest && plugin.latest !== plugin.version)
        const checkbox = createEl('input', {
          type: 'checkbox',
          checked: Boolean(plugin.enabled),
        })
        checkbox.addEventListener('change', () => {
          void toggleManagePlugin(plugin, checkbox.checked, checkbox)
        })
        return createEl('div', { class: 'list-row' }, [
          createEl('div', { class: 'row-info' }, [
            createEl('div', { class: 'row-title' }, [
              createEl('span', { text: plugin.displayName || plugin.name }),
              plugin.version ? createEl('span', { class: 'badge mono', text: plugin.version }) : null,
              plugin.official ? createEl('span', { class: 'badge status-active', text: t('pluginsBadgeOfficial') }) : null,
              canUpdate ? createEl('span', { class: 'badge status-running mono', text: `→ ${plugin.latest}` }) : null,
              plugin.incompatible ? createEl('span', { class: 'badge status-danger', text: t('pluginsBadgeIncompatible') }) : null,
            ]),
            plugin.description || (plugin.displayName && plugin.name !== plugin.displayName)
              ? createEl('div', { class: 'row-sub', text: plugin.description || plugin.name })
              : null,
          ]),
          createEl('div', { class: 'row-actions' }, [
            canUpdate
              ? createEl('button', {
                  type: 'button',
                  class: 'btn btn-sm btn-ghost',
                  disabled: state.manage.pluginsUpdating,
                  text: t('pluginsUpdateOne'),
                  onClick: () => void updateManagePlugins({ name: plugin.name }),
                })
              : null,
            createEl('label', { class: 'switch' }, [
              checkbox,
              createEl('span', { class: 'switch-track' }),
            ]),
          ]),
        ])
      }))
    : createEl('div', { class: 'empty-state' }, [
        createEl('p', { class: 'empty-desc', text: t('pluginsEmpty') }),
      ])

  return [createEl('div', { class: 'section' }, [head, body])]
}

function renderManageMcpView() {
  const servers = Array.isArray(state.manage.mcp?.servers) ? state.manage.mcp.servers : []
  const head = createEl('div', { class: 'section-head' }, [
    createEl('h2', { class: 'section-title' }, [
      createEl('span', { text: t('mcpCountTitle') }),
      createEl('span', { class: 'count-pill', text: String(servers.length) }),
    ]),
    servers.length
      ? createEl('button', {
          type: 'button',
          class: 'btn btn-sm btn-ghost',
          disabled: state.manage.mcpProbingAll,
          text: state.manage.mcpProbingAll ? t('mcpProbing') : t('mcpProbeAll'),
          onClick: () => void probeManageMcp(null),
        })
      : null,
  ])

  const body = servers.length
    ? createEl('div', { class: 'card list-card' }, servers.map((srv) => {
        const probe = state.manage.mcpProbes[srv.serverName]
        const probing = state.manage.mcpProbingAll || state.manage.mcpProbingNames.has(srv.serverName)
        const checkbox = createEl('input', {
          type: 'checkbox',
          checked: Boolean(srv.enabled),
        })
        checkbox.addEventListener('change', () => {
          void toggleManageMcp(srv, checkbox.checked, checkbox)
        })
        let probeBadge = null
        if (probe) {
          if (probe.ok) {
            const label = Number.isFinite(Number(probe.latencyMs)) ? `${probe.latencyMs}ms` : t('mcpProbeOk')
            probeBadge = createEl('span', { class: 'badge status-running mono', text: label })
          } else {
            probeBadge = createEl('span', { class: 'badge status-danger', text: probe.stage || t('mcpProbeFailed') })
          }
        }
        const endpointText = srv.url || srv.command || srv.description || ''
        return createEl('div', { class: 'list-row' }, [
          createEl('div', { class: 'row-info' }, [
            createEl('div', { class: 'row-title' }, [
              createEl('span', { text: srv.serverName }),
              srv.transport ? createEl('span', { class: 'badge mono', text: String(srv.transport).toLowerCase() }) : null,
              probeBadge,
            ]),
            endpointText ? createEl('div', { class: 'row-sub mono', text: endpointText }) : null,
            probe && !probe.ok && probe.error
              ? createEl('div', { class: 'row-sub', text: String(probe.error) })
              : null,
          ]),
          createEl('div', { class: 'row-actions' }, [
            createEl('button', {
              type: 'button',
              class: 'btn btn-sm btn-ghost',
              disabled: probing,
              text: probing ? t('mcpProbing') : t('mcpProbeOne'),
              onClick: () => void probeManageMcp([srv.serverName]),
            }),
            createEl('label', { class: 'switch' }, [
              checkbox,
              createEl('span', { class: 'switch-track' }),
            ]),
          ]),
        ])
      }))
    : createEl('div', { class: 'empty-state' }, [
        createEl('p', { class: 'empty-desc', text: t('mcpEmpty') }),
      ])

  return [createEl('div', { class: 'section' }, [head, body])]
}

function renderManageSkillsView() {
  const data = state.manage.skills || {}
  const skills = Array.isArray(data.skills) ? data.skills : []
  const localCheckbox = createEl('input', {
    type: 'checkbox',
    checked: Boolean(data.localSkills),
  })
  localCheckbox.addEventListener('change', () => {
    void setManageLocalSkills(localCheckbox.checked, localCheckbox)
  })

  const localCard = createEl('div', { class: 'card list-card' }, [
    createEl('div', { class: 'list-row' }, [
      createEl('div', { class: 'row-info' }, [
        createEl('div', { class: 'row-title', text: t('skillsLocalTitle') }),
        createEl('div', { class: 'row-sub', text: t('skillsLocalDesc') }),
      ]),
      createEl('label', { class: 'switch' }, [
        localCheckbox,
        createEl('span', { class: 'switch-track' }),
      ]),
    ]),
  ])

  const listNode = skills.length
    ? createEl('div', { class: 'card list-card' }, skills.map((skill) => {
        const checkbox = createEl('input', {
          type: 'checkbox',
          checked: Boolean(skill.enabled),
        })
        checkbox.addEventListener('change', () => {
          void toggleManageSkill(skill, checkbox.checked, checkbox)
        })
        return createEl('div', { class: 'list-row' }, [
          createEl('div', { class: 'row-info' }, [
            createEl('div', { class: 'row-title' }, [
              createEl('span', { text: skill.name || skill.path }),
              skill.root ? createEl('span', { class: 'badge', text: String(skill.root) }) : null,
            ]),
            skill.description || skill.path
              ? createEl('div', { class: 'row-sub', text: skill.description || skill.path })
              : null,
          ]),
          createEl('label', { class: 'switch' }, [
            checkbox,
            createEl('span', { class: 'switch-track' }),
          ]),
        ])
      }))
    : createEl('div', { class: 'empty-state' }, [
        createEl('p', { class: 'empty-desc', text: t('skillsEmpty') }),
      ])

  return [
    localCard,
    createEl('div', { class: 'section' }, [
      createEl('div', { class: 'section-head' }, [
        createEl('h2', { class: 'section-title' }, [
          createEl('span', { text: t('skillsCountTitle') }),
          createEl('span', { class: 'count-pill', text: String(skills.length) }),
        ]),
      ]),
      listNode,
    ]),
  ]
}

function renderManageSyncView() {
  const sync = state.manage.sync || {}
  const configured = Boolean(sync.configured)
  const running = Boolean(sync.running)
  const storeLabel = sync.store ? String(sync.store).toUpperCase() : t('syncTitle')
  const stateSummary = formatSyncStateSummary(sync.state)
  const missingList = Array.isArray(sync.missing) ? sync.missing.filter(Boolean) : []

  const metaLines = []
  metaLines.push(createEl('div', { class: 'mono', text: sync.remoteUrl || t('syncNoRemote') }))
  if (!configured && missingList.length) {
    metaLines.push(createEl('div', { text: t('syncMissingPrefix', { items: missingList.join(', ') }) }))
  }
  if (stateSummary) {
    metaLines.push(createEl('div', { text: stateSummary }))
  }

  const actions = [
    createEl('button', {
      type: 'button',
      class: 'btn btn-sm btn-primary',
      disabled: !configured || running || state.manage.syncBusy,
      text: t('syncUploadBtn'),
      onClick: () => void runManageSync('up'),
    }),
    createEl('button', {
      type: 'button',
      class: 'btn btn-sm btn-ghost',
      disabled: !configured || running || state.manage.syncBusy,
      text: t('syncDownloadBtn'),
      onClick: () => void runManageSync('down'),
    }),
  ]
  if (running) {
    actions.push(
      createEl('button', {
        type: 'button',
        class: 'btn btn-sm btn-danger',
        disabled: state.manage.syncBusy,
        text: t('syncStopBtn'),
        onClick: () => void stopManageSync(),
      })
    )
  }

  return [
    createEl('div', { class: 'card manage-sync-card' }, [
      createEl('div', { class: 'manage-sync-head' }, [
        createEl('span', { class: 'manage-sync-title', text: storeLabel }),
        createEl('div', { class: 'row-actions' }, [
          createEl('span', {
            class: `badge ${configured ? 'status-running' : 'status-starting'}`,
            text: configured ? t('syncConfigured') : t('syncNotConfigured'),
          }),
          createEl('span', {
            class: `badge ${running ? 'status-active' : ''}`,
            text: running ? t('syncRunning') : t('syncIdle'),
          }),
        ]),
      ]),
      createEl('div', { class: 'manage-sync-meta' }, metaLines),
      createEl('div', { class: 'manage-sync-actions' }, actions),
    ]),
  ]
}

function renderManageTab() {
  if (!el.manageContent) return
  renderManageProfileBar()

  if (state.manage.legacyUnsupported) {
    el.manageContent.replaceChildren(
      createEl('div', { class: 'empty-state' }, [
        createEl('p', { class: 'empty-title', text: t('manageUpgradeTitle') }),
        createEl('p', { class: 'empty-desc', text: t('manageUpgradeHint') }),
      ])
    )
    return
  }

  if (state.manage.loading) {
    el.manageContent.replaceChildren(
      createEl('div', { class: 'skeleton-card' }),
      createEl('div', { class: 'skeleton-card' })
    )
    return
  }

  if (state.manage.error) {
    el.manageContent.replaceChildren(
      createEl('div', { class: 'empty-state' }, [
        createEl('p', { class: 'empty-title', text: t('loadFailedTitle') }),
        createEl('p', { class: 'empty-desc', text: state.manage.error }),
        createEl('button', {
          type: 'button',
          class: 'btn btn-sm btn-primary',
          text: t('retry'),
          onClick: () => void loadManageActiveView({ silent: false, force: true }),
        }),
      ])
    )
    return
  }

  const sub = state.manage.subTab
  let nodes = []
  if (sub === 'versions') nodes = renderManageVersionsView()
  else if (sub === 'plugins') nodes = renderManagePluginsView()
  else if (sub === 'mcp') nodes = renderManageMcpView()
  else if (sub === 'skills') nodes = renderManageSkillsView()
  else if (sub === 'sync') nodes = renderManageSyncView()

  el.manageContent.replaceChildren(...nodes)
}

function renderAll() {
  renderHostSelect()
  renderConnectionChip()
  renderInstancesTab()
  renderManageTab()
  renderLogInstanceSelect()
  renderLogsOutput()
  renderDesktopAppearanceSyncBtn()
  renderEndpointsPanel()
  renderDevicesList()
  renderSavedHostsList()
  renderPairSavedHosts()
  if (el.routeBanner && !el.routeBanner.hidden && el.routeBanner.dataset.kind === 'unreachable') {
    showUnreachableBanner(getCurrentHostRecord())
  }
  renderPwaGuideUI()
  renderFooterNote()
}

// ===== Tab 切换 =====

function switchTab(tab) {
  if (!['instances', 'manage', 'logs', 'settings'].includes(tab)) return
  state.activeTab = tab
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.setAttribute('aria-selected', String(btn.dataset.tab === tab))
  })
  document.getElementById('panel-instances').hidden = tab !== 'instances'
  document.getElementById('panel-manage').hidden = tab !== 'manage'
  document.getElementById('panel-logs').hidden = tab !== 'logs'
  document.getElementById('panel-settings').hidden = tab !== 'settings'

  if (tab === 'manage') {
    void loadManageActiveView({ silent: false })
  } else if (tab === 'logs') {
    syncLogInstanceSelection()
    loadLogs()
  } else if (tab === 'settings') {
    loadDevices()
    renderDesktopAppearanceSyncBtn()
    renderEndpointsPanel()
    renderSavedHostsList()
    if (isNativeApp()) {
      void refreshNativeBackgroundState()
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
  void probeHostRoutes({ allowAutoSwitch: !keepPairModal })
  void ensureNativeNotificationDefaults()
  await loadInstances()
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

async function connectNativeHostLive(host, gen) {
  const myProbeGen = ++state.probeGen
  state.probeInFlightGen = gen
  state.probing = true
  renderConnectionChip()

  let currentHost = host
  const initialOrigin = state.activeOrigin
  const candidates = buildCandidateEndpoints(currentHost)
  const hasMultipleCandidates = candidates.length > 1
  const expectedHostId = currentHost.hostId && !/^https?:\/\//i.test(currentHost.hostId) ? currentHost.hostId : ''

  let activeFetchSeq = 0
  let initialSucceeded = false
  let failoverTriggered = false
  let probesSettled = false
  let lastInstancesError = ''
  let confirmedInitialHostId = ''
  let pendingUnauthorized = null

  const isStale = () => gen !== state.sessionGen
  const matchesExpectedHost = (res) => {
    if (!expectedHostId) return true
    const got = String(res?.data?.hostId || '').trim()
    return !got || got === expectedHostId
  }

  const handleCandidateUnauthorized = (targetOrigin) => {
    const isConfirmedDifferentHost = Boolean(
      targetOrigin === initialOrigin &&
      expectedHostId &&
      confirmedInitialHostId &&
      confirmedInitialHostId !== expectedHostId
    )
    if (isConfirmedDifferentHost) {
      return
    }
    const isInitialPending =
      targetOrigin === initialOrigin &&
      hasMultipleCandidates &&
      !failoverTriggered &&
      !probesSettled
    const initialConfirmedMatch = Boolean(
      expectedHostId && confirmedInitialHostId && confirmedInitialHostId === expectedHostId
    )
    if (!isInitialPending || initialConfirmedMatch) {
      handleSessionUnauthorized({ originToPrefill: targetOrigin, hostId: currentHost.hostId })
      return
    }
    pendingUnauthorized = { origin: targetOrigin, hostId: currentHost.hostId }
  }

  const fetchLiveForOrigin = (targetOrigin) => {
    const fetchSeq = ++activeFetchSeq
    const isOriginStale = () => isStale() || fetchSeq !== activeFetchSeq || state.activeOrigin !== targetOrigin

    const meTask = apiFetch('/_dshx/api/me', {
      skipAuthHandling: true,
      skipFailover: true,
      timeoutMs: 4000,
      origin: targetOrigin,
      token: state.activeToken,
    })
      .then((meData) => {
        if (isOriginStale()) return
        if (targetOrigin === initialOrigin) initialSucceeded = true
        pendingUnauthorized = null
        clearUnreachableBanner()
        if (meData?.device) {
          state.me = meData
          const hostInfo = meData.host || {}
          maybeAdoptDesktopAppearance(hostInfo.appearance)
          const prevHostId = currentHost.hostId
          const mergedHost = upsertSavedHost(state.hosts, {
            hostId: hostInfo.hostId || currentHost.hostId,
            hostName: hostInfo.hostName || currentHost.hostName || t('defaultHostName'),
            origin: targetOrigin,
            endpoints: {
              lan: hostInfo.endpoints?.lan || currentHost.endpoints?.lan || '',
              tunnel: hostInfo.endpoints?.tunnel || state.health?.tunnel?.publicUrl || currentHost.endpoints?.tunnel || '',
              custom: hostInfo.endpoints?.custom || currentHost.endpoints?.custom || '',
            },
          })
          currentHost = mergedHost
          saveHosts(state.hosts)
          reconcileActiveHostId(prevHostId, mergedHost)
          renderHostSelect()
          renderSavedHostsList()
          renderEndpointsPanel()
          renderFooterNote()
        }
      })
      .catch((err) => {
        if (isOriginStale()) return
        if (isGenuineDshxUnauthorized(err)) {
          handleCandidateUnauthorized(targetOrigin)
        }
      })

    const instancesTask = apiFetch('/_dshx/api/instances', {
      skipAuthHandling: true,
      skipFailover: true,
      timeoutMs: 5000,
      origin: targetOrigin,
      token: state.activeToken,
    })
      .then((data) => {
        if (isOriginStale()) return
        if (targetOrigin === initialOrigin) initialSucceeded = true
        pendingUnauthorized = null
        applyInstancesResponse(data, getCurrentHostId() || currentHost.hostId)
      })
      .catch((err) => {
        if (isOriginStale()) return
        if (isGenuineDshxUnauthorized(err)) {
          handleCandidateUnauthorized(targetOrigin)
          return
        }
        lastInstancesError = err?.message || 'Network error'
        // 多链路竞速尚未结束且未触发故障转移时，暂缓展示错误卡，等备选链路结果返回再定
        if (!hasMultipleCandidates || failoverTriggered || probesSettled) {
          state.instancesError = lastInstancesError
          state.instancesLoaded = true
          renderInstancesTab()
        }
      })

    return Promise.allSettled([meTask, instancesTask])
  }

  const triggerFailover = (bestRes) => {
    failoverTriggered = true
    pendingUnauthorized = null
    state.consecutivePollFailures = 0
    state.lastRouteSwitchAt = Date.now()
    clearUnreachableBanner()
    state.activeOrigin = bestRes.url
    state.bannerDismissedUrl = ''
    if (bestRes.data?.ok) {
      state.health = bestRes.data
    }
    const prevHostId = currentHost.hostId
    const mergedHost = upsertSavedHost(state.hosts, {
      hostId: bestRes.data?.hostId || currentHost.hostId,
      hostName: bestRes.data?.hostName || currentHost.hostName,
      endpoints: currentHost.endpoints,
      origin: bestRes.url,
    })
    currentHost = mergedHost
    saveHosts(state.hosts)
    reconcileActiveHostId(prevHostId, mergedHost)
    state.probeResults = [{ ...bestRes, isCurrent: true }]
    renderConnectionChip()
    renderEndpointsPanel()
    renderFooterNote()
    void syncNativeNotifications()
    prewarmNativeSession({ origin: bestRes.url, token: state.activeToken })
    fetchLiveForOrigin(bestRes.url)
  }

  // 立即并行发起活跃端点的 /me + /instances 与全候选端点的 /health 竞速探测（零串行等待）
  fetchLiveForOrigin(initialOrigin)

  let rawResults = []
  try {
    rawResults = await raceEndpointProbes(candidates, probeSingleEndpoint, {
      expectedHostId,
      isCancelled: () => isStale() || myProbeGen !== state.probeGen,
      hasCurrentSucceeded: () => initialSucceeded,
      onCurrentOk: (curRes) => {
        if (isStale() || myProbeGen !== state.probeGen) return
        confirmedInitialHostId = String(curRes.data?.hostId || '').trim()
        if (expectedHostId && confirmedInitialHostId && confirmedInitialHostId !== expectedHostId) {
          return
        }
        initialSucceeded = true
        if (pendingUnauthorized && pendingUnauthorized.origin === initialOrigin && expectedHostId && confirmedInitialHostId === expectedHostId) {
          const deferred = pendingUnauthorized
          pendingUnauthorized = null
          handleSessionUnauthorized({ originToPrefill: deferred.origin, hostId: deferred.hostId })
          return
        }
        clearUnreachableBanner()
        state.consecutivePollFailures = 0
        if (curRes.data?.ok) {
          state.health = curRes.data
        }
        state.probeResults = [curRes]
        renderConnectionChip()
        renderFooterNote()
        prewarmNativeSession({ origin: curRes.url, token: state.activeToken })
      },
      onCurrentFail: (curRes) => {
        if (isStale() || myProbeGen !== state.probeGen) return
        const gotId = String(curRes?.data?.hostId || '').trim()
        if (gotId) confirmedInitialHostId = gotId
      },
      onFastFailover: (bestRes) => {
        if (isStale() || myProbeGen !== state.probeGen) return
        triggerFailover(bestRes)
      },
    })
  } finally {
    probesSettled = true
    if (!isStale() && myProbeGen === state.probeGen) {
      state.probing = false
      if (state.probeInFlightGen === gen) state.probeInFlightGen = 0
    }
  }

  if (isStale() || myProbeGen !== state.probeGen) return

  let finalOrigin = getActiveOrigin()
  let finalResults = rawResults.map((r) => ({
    ...r,
    isCurrent: Boolean(finalOrigin && r.url === finalOrigin),
  }))

  // 若初始链路的真实 401 在多链路探测期间被暂缓，待探测全部落定后再做最终裁决
  if (!failoverTriggered && pendingUnauthorized && state.activeOrigin === pendingUnauthorized.origin) {
    const healthyMatchingAlt = finalResults
      .filter((r) => !r.isCurrent && r.status === 'ok' && matchesExpectedHost(r))
      .sort((a, b) => (a.rttMs ?? Infinity) - (b.rttMs ?? Infinity))[0]
    if (healthyMatchingAlt) {
      triggerFailover(healthyMatchingAlt)
      finalOrigin = getActiveOrigin()
      finalResults = rawResults.map((r) => ({
        ...r,
        isCurrent: Boolean(finalOrigin && r.url === finalOrigin),
      }))
    } else {
      const curProbe = finalResults.find((r) => r.isCurrent)
      const isDifferentHost = Boolean(
        expectedHostId && curProbe?.data?.hostId && String(curProbe.data.hostId).trim() !== expectedHostId
      )
      const deferred = pendingUnauthorized
      pendingUnauthorized = null
      if (!isDifferentHost) {
        handleSessionUnauthorized({ originToPrefill: deferred.origin, hostId: deferred.hostId })
        return
      }
    }
  }

  const curRes = finalResults.find((r) => r.isCurrent)
  if (curRes && curRes.status === 'ok' && curRes.data && matchesExpectedHost(curRes)) {
    state.health = curRes.data
    const discoveredTunnel = normalizeOrigin(curRes.data.tunnel?.publicUrl || '')
    const discoveredHostId = String(curRes.data.hostId || '').trim()
    if ((discoveredTunnel || (discoveredHostId && discoveredHostId !== currentHost.hostId)) && state.authenticated) {
      const prevHostId = currentHost.hostId
      const mergedHost = upsertSavedHost(state.hosts, {
        hostId: discoveredHostId || currentHost.hostId,
        hostName: curRes.data.hostName || currentHost.hostName,
        endpoints: discoveredTunnel ? { tunnel: discoveredTunnel } : {},
      })
      currentHost = mergedHost
      saveHosts(state.hosts)
      reconcileActiveHostId(prevHostId, mergedHost)
    }
  }

  state.probeResults = finalResults

  const anyHealthy = finalResults.some((r) => r.status === 'ok' && matchesExpectedHost(r))
  if (!failoverTriggered && !anyHealthy && !state.instancesLoaded) {
    state.instancesError = lastInstancesError || 'Network error'
    state.instancesLoaded = true
    renderInstancesTab()
  }

  renderConnectionChip()
  renderEndpointsPanel()
  evaluateSmartRouteBanner({ allowAutoSwitch: !failoverTriggered })
  if (!failoverTriggered && !anyHealthy) {
    state.consecutivePollFailures += 1
    showUnreachableBanner(currentHost)
  } else if (anyHealthy) {
    state.consecutivePollFailures = 0
    clearUnreachableBanner()
  }
  renderPwaGuideUI()
  renderFooterNote()
}

async function syncNativeStateOnBoot(host, gen, { hadLocalSnapshot = false } = {}) {
  const native = getNativeBridge()
  if (!native) return
  const needNativeLoad =
    (!hadLocalSnapshot || !hadLocalDeviceKey || !hadLocalAppearance) && typeof native.loadAppState === 'function'
  if (needNativeLoad) {
    const saved = await native.loadAppState().catch(() => null)
    if (gen !== state.sessionGen) return
    if (saved) {
      if (!hadLocalDeviceKey && saved.deviceKey && DEVICE_KEY_PATTERN.test(saved.deviceKey)) {
        state.deviceKey = saved.deviceKey
        lsSet(STORAGE.deviceKey, saved.deviceKey)
        hadLocalDeviceKey = true
      }
      if (saved.appearanceJson) {
        restoreAppearanceFromNative(saved.appearanceJson)
      }
      if (!hadLocalSnapshot && saved.snapshotJson && restoreSnapshotJsonToLocal(saved.snapshotJson)) {
        if (!state.instancesLoaded) {
          const restoredSnap = loadHostSnapshot(host.hostId) || loadHostSnapshot(state.activeHostId)
          if (restoredSnap) {
            state.instances = restoredSnap.instances
            state.launches = restoredSnap.launches
            state.activeInstanceKey = restoredSnap.activeInstanceKey
            state.instancesLoaded = true
            syncLogInstanceSelection()
            renderInstancesTab()
          }
        }
      }
    }
  }
  if (gen !== state.sessionGen) return
  syncNativeAppState({
    hostsJson: JSON.stringify(state.hosts),
    activeHostId: state.activeHostId || host.hostId || '',
    deviceKey: state.deviceKey,
    snapshotJson: lsGet(STORAGE.snapshot, ''),
    appearanceJson: serializeAppearance(),
  })
}

async function activateNativeHost(host, { isBoot = false } = {}) {
  const native = getNativeBridge()
  if (!native || !host) return

  const gen = nextSessionGen()
  saveActiveHostId(host.hostId)

  const candidates = buildHostCandidateOrigins(host)
  state.activeOrigin = normalizeOrigin(host.activeEndpoint) || candidates[0] || ''
  state.health = null
  state.me = null
  state.probeResults = []
  state.devices = []
  state.devicesLoaded = false
  state.instancesError = ''
  state.bannerDismissedUrl = ''
  clearUnreachableBanner()

  // 在任何 await 之前同步回填该主机的本地快照并立刻展示控制台外壳（无快照时自动渲染骨架卡）
  const snap = loadHostSnapshot(host.hostId)
  if (snap) {
    state.instances = snap.instances
    state.launches = snap.launches
    state.activeInstanceKey = snap.activeInstanceKey
    state.instancesLoaded = true
    syncLogInstanceSelection()
  } else {
    state.instances = []
    state.launches = []
    state.activeInstanceKey = ''
    state.instancesLoaded = false
  }
  state.probing = true
  state.pairModalOpen = false
  el.consoleShell.hidden = false
  el.pairView.hidden = true
  renderAll()

  const token = await resolveNativeHostToken(native, host)
  if (gen !== state.sessionGen) return
  state.activeToken = token || ''

  if (!state.activeOrigin || !state.activeToken) {
    clearHostSnapshot(host.hostId)
    clearMobileApiCache()
    saveActiveHostId('')
    nextSessionGen()
    state.authenticated = false
    state.probing = false
    state.instances = []
    state.launches = []
    state.activeInstanceKey = ''
    state.instancesLoaded = false
    stopPolling()
    showPairView({ modal: false })
    if (state.activeOrigin) {
      el.pairServerUrlInput.value = state.activeOrigin
      updatePairServerHint()
    }
    return
  }

  state.authenticated = true
  startPolling()
  prewarmNativeSession({ origin: state.activeOrigin, token: state.activeToken })

  if (isBoot) {
    void syncNativeStateOnBoot(host, gen, { hadLocalSnapshot: Boolean(snap) })
  }

  // 原生辅助能力全部改为后台非阻塞执行，不拖慢首屏交互
  void ensureAppVersionLoaded().then(() => {
    if (gen === state.sessionGen) renderAppUpdateUI()
  })
  void syncNativeNotifications()
  void ensureNativeNotificationDefaults()
  if (isBoot) {
    setTimeout(() => { void checkAppUpdate({ silent: true }) }, 1800)
  }

  void connectNativeHostLive(host, gen)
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
    let saved = null
    if (typeof native.loadAppState === 'function') {
      saved = await native.loadAppState().catch(() => null)
    }
    if (saved) {
      if (saved.deviceKey && DEVICE_KEY_PATTERN.test(saved.deviceKey)) {
        state.deviceKey = saved.deviceKey
        lsSet(STORAGE.deviceKey, saved.deviceKey)
        hadLocalDeviceKey = true
      }
      if (saved.appearanceJson) {
        restoreAppearanceFromNative(saved.appearanceJson)
      }

      const restoredHosts = parseHostsJson(saved.hostsJson)
      if (restoredHosts.length > 0) {
        state.hosts = restoredHosts
        lsSet(STORAGE.hosts, JSON.stringify(restoredHosts))
        const preferredId = String(saved.activeHostId || '').trim()
        const host = restoredHosts.find((h) => preferredId && h.hostId === preferredId) || restoredHosts[0]
        state.activeHostId = host.hostId
        lsSet(STORAGE.activeHostId, host.hostId)
        restoreSnapshotJsonToLocal(saved.snapshotJson)
        if (!saved.deviceKey && state.deviceKey) {
          syncNativeAppState({ deviceKey: state.deviceKey })
        }
        await activateNativeHost(host, { isBoot: true })
        return
      }

      if (saved.fallbackHost?.hostId && Array.isArray(saved.fallbackHost.origins) && saved.fallbackHost.origins.length > 0) {
        const rebuilt = buildHostFromFallback(saved.fallbackHost)
        if (rebuilt) {
          state.hosts = [rebuilt]
          state.activeHostId = rebuilt.hostId
          lsSet(STORAGE.hosts, JSON.stringify(state.hosts))
          lsSet(STORAGE.activeHostId, rebuilt.hostId)
          restoreSnapshotJsonToLocal(saved.snapshotJson)
          await syncNativeAppState({
            hostsJson: JSON.stringify(state.hosts),
            activeHostId: rebuilt.hostId,
            deviceKey: state.deviceKey,
          })
          await activateNativeHost(rebuilt, { isBoot: true })
          return
        }
      }
    }

    if (state.deviceKey && (!saved || !saved.deviceKey)) {
      syncNativeAppState({ deviceKey: state.deviceKey })
    }
    state.authenticated = false
    showPairView({ modal: false })
    return
  }

  const host = state.hosts.find((h) => state.activeHostId && h.hostId === state.activeHostId) || state.hosts[0]
  await activateNativeHost(host, { isBoot: true })
}

async function bootstrap() {
  applyAppearance({}, { markCustomized: false, syncNative: false })
  applyLanguage(state.lang, { skipRender: true })

  if (isNativeApp()) {
    await bootstrapNative()
    return
  }

  // 注册 Service Worker（限定在 /_dshx/m/ 作用域，绝不接管上游 dsh 路径）
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/_dshx/m/sw.js', { scope: '/_dshx/m/' }).catch(() => {})
  }

  state.pendingUrlPair = parseUrlPairing()
  const curOrigin = normalizeOrigin(window.location.origin)
  const savedHost = !state.pendingUrlPair
    ? (state.hosts.find((h) => hostContainsOrigin(h, curOrigin)) || null)
    : null

  // 秒开路径：浏览器/PWA 已保存当前源主机且无待处理扫码参数 → 同步回填快照并立刻展现控制台外壳
  if (savedHost) {
    const gen = nextSessionGen()
    state.activeHostId = savedHost.hostId || curOrigin
    const snap = loadHostSnapshot(savedHost.hostId) || loadHostSnapshot(curOrigin)
    if (snap) {
      state.instances = snap.instances
      state.launches = snap.launches
      state.activeInstanceKey = snap.activeInstanceKey
      state.instancesLoaded = true
      syncLogInstanceSelection()
    } else {
      state.instances = []
      state.launches = []
      state.activeInstanceKey = ''
      state.instancesLoaded = false
    }
    state.instancesError = ''
    state.probeResults = []
    state.probing = true
    el.consoleShell.hidden = false
    el.pairView.hidden = true
    renderAll()

    const [healthRes, meRes, instancesRes] = await Promise.allSettled([
      apiFetch('/_dshx/api/health', { skipAuthHandling: true, timeoutMs: 4000 }),
      apiFetch('/_dshx/api/me', { skipAuthHandling: true, timeoutMs: 4000 }),
      apiFetch('/_dshx/api/instances', { skipAuthHandling: true, timeoutMs: 5000 }),
    ])
    if (gen !== state.sessionGen) return

    if (healthRes.status === 'fulfilled' && healthRes.value?.ok) {
      state.health = healthRes.value
    }

    const me401 = meRes.status === 'rejected' && isGenuineDshxUnauthorized(meRes.reason)
    const inst401 = instancesRes.status === 'rejected' && isGenuineDshxUnauthorized(instancesRes.reason)
    const meOnlineNoDevice = meRes.status === 'fulfilled' && meRes.value?.ok === true && !meRes.value?.device && !meRes.value?.offline

    if (me401 || inst401 || meOnlineNoDevice) {
      clearCurrentHostSnapshot(savedHost.hostId)
      clearMobileApiCache()
      state.authenticated = false
      state.me = null
      state.probing = false
      state.instances = []
      state.launches = []
      state.activeInstanceKey = ''
      state.instancesLoaded = false
      state.instancesError = ''
      stopPolling()
      showPairView({ modal: false, errorMessage: (me401 || inst401) ? t('sessionExpired') : '' })
      return
    }

    if (meRes.status === 'fulfilled' && meRes.value?.device) {
      state.authenticated = true
      state.me = meRes.value
      const hostInfo = meRes.value.host || {}
      maybeAdoptDesktopAppearance(hostInfo.appearance)
      const merged = upsertSavedHost(state.hosts, {
        hostId: hostInfo.hostId || state.health?.hostId || savedHost.hostId || curOrigin,
        hostName: hostInfo.hostName || state.health?.hostName || savedHost.hostName || t('defaultHostName'),
        endpoints: {
          lan: hostInfo.endpoints?.lan || '',
          tunnel: hostInfo.endpoints?.tunnel || state.health?.tunnel?.publicUrl || '',
          custom: hostInfo.endpoints?.custom || '',
        },
      })
      state.activeHostId = merged.hostId
      saveHosts(state.hosts)

      if (instancesRes.status === 'fulfilled') {
        applyInstancesResponse(instancesRes.value, merged.hostId)
      } else {
        state.instancesError = instancesRes.reason?.message || 'Network error'
        state.instancesLoaded = true
      }
      state.probing = false
      renderAll()
      startPolling()
      void probeHostRoutes({ allowAutoSwitch: true })
      return
    }

    // 离线或暂时不可达：留在控制台展示本地快照（或重试卡片），由后台测速标红离线或提示备用链路
    state.authenticated = true
    if (instancesRes.status === 'fulfilled' && !instancesRes.value?.offline) {
      applyInstancesResponse(instancesRes.value, savedHost.hostId || curOrigin)
    } else {
      state.instancesError = instancesRes.status === 'rejected'
        ? (instancesRes.reason?.message || 'Network error')
        : 'Network unavailable'
      state.instancesLoaded = true
    }
    state.probing = false
    renderAll()
    startPolling()
    void probeHostRoutes({ allowAutoSwitch: true })
    return
  }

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
      maybeAdoptDesktopAppearance(hostInfo.appearance)
      const merged = upsertSavedHost(state.hosts, {
        hostId: hostInfo.hostId || state.health?.hostId || window.location.origin,
        hostName: hostInfo.hostName || state.health?.hostName || t('defaultHostName'),
        endpoints: {
          lan: hostInfo.endpoints?.lan || '',
          tunnel: hostInfo.endpoints?.tunnel || state.health?.tunnel?.publicUrl || '',
          custom: hostInfo.endpoints?.custom || '',
        },
      })
      state.activeHostId = merged.hostId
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
    maybeAdoptDesktopAppearance(hostInfo.appearance)
    const merged = upsertSavedHost(state.hosts, {
      hostId: hostInfo.hostId || state.health?.hostId || window.location.origin,
      hostName: hostInfo.hostName || state.health?.hostName || t('defaultHostName'),
      endpoints: {
        lan: hostInfo.endpoints?.lan || '',
        tunnel: hostInfo.endpoints?.tunnel || state.health?.tunnel?.publicUrl || '',
        custom: hostInfo.endpoints?.custom || '',
      },
    })
    state.activeHostId = merged.hostId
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

  // 启动项新建按钮与弹窗
  el.addLaunchBtn?.addEventListener('click', () => void openLaunchDialog())
  el.launchDialogCancelBtn?.addEventListener('click', closeLaunchDialog)
  el.launchDialog?.addEventListener('click', (e) => {
    if (e.target === el.launchDialog) closeLaunchDialog()
  })
  el.launchDialogForm?.addEventListener('submit', handleLaunchDialogSubmit)

  // 管理 Tab 子导航与配置集切换
  document.querySelectorAll('[data-manage-tab]').forEach((btn) => {
    btn.addEventListener('click', () => switchManageSubTab(btn.dataset.manageTab))
  })
  el.manageProfileSelect?.addEventListener('change', () => {
    state.manage.profile = el.manageProfileSelect.value
    state.manage.plugins = null
    state.manage.mcp = null
    state.manage.mcpProbes = {}
    state.manage.skills = null
    void loadManageActiveView({ silent: false })
  })

  // 日志页交互
  el.logInstanceSelect.addEventListener('change', () => {
    state.selectedLogKey = el.logInstanceSelect.value
    if (state.selectedLogKey) lsSet(STORAGE.lastLogKey, state.selectedLogKey)
    loadLogs()
  })

  el.logSearchInput?.addEventListener('input', () => {
    state.logSearch = el.logSearchInput.value
    renderLogsOutput()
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
    const text = getDisplayedLogLines().join('\n')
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

  // 主题、色板、排版字体、字号密度、同步电脑端与语言切换
  document.querySelectorAll('[data-theme-opt]').forEach((btn) => {
    btn.addEventListener('click', () => applyAppearance({ theme: btn.dataset.themeOpt }, { markCustomized: true }))
  })
  document.querySelectorAll('[data-theme-preset]').forEach((btn) => {
    btn.addEventListener('click', () => applyAppearance({ themePreset: btn.dataset.themePreset }, { markCustomized: true }))
  })
  document.querySelectorAll('[data-font-preset]').forEach((btn) => {
    btn.addEventListener('click', () => applyAppearance({ fontPreset: btn.dataset.fontPreset }, { markCustomized: true }))
  })
  document.querySelectorAll('[data-font-scale]').forEach((btn) => {
    btn.addEventListener('click', () => applyAppearance({ fontScale: btn.dataset.fontScale }, { markCustomized: true }))
  })
  el.syncDesktopThemeBtn?.addEventListener('click', () => {
    const app = state.me?.host?.appearance
    if (!app || typeof app !== 'object') return
    lsRemove(STORAGE.appearanceCustomized)
    applyAppearance(
      {
        themePreset: app.themePreset,
        fontPreset: app.fontPreset,
        fontScale: app.fontScale,
      },
      { markCustomized: false, syncNative: true }
    )
    showToast(t('appearanceSyncedDesktop'))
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

  // 通用文本输入弹窗
  el.inputDialogCancelBtn?.addEventListener('click', () => closeInputDialog(null))
  el.inputDialog?.addEventListener('click', (e) => {
    if (e.target === el.inputDialog) closeInputDialog(null)
  })
  el.inputDialogForm?.addEventListener('submit', (e) => {
    e.preventDefault()
    const val = el.inputDialogField.value.trim()
    if (!val) {
      el.inputDialogError.textContent = el.inputDialog.dataset.requiredMsg || t('deviceNameRequired')
      el.inputDialogError.hidden = false
      el.inputDialogField.focus()
      return
    }
    closeInputDialog(val)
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
    if (e.key !== 'Escape') return
    if (!el.confirmDialog.hidden) closeConfirm(false)
    else if (el.inputDialog && !el.inputDialog.hidden) closeInputDialog(null)
    else if (el.launchDialog && !el.launchDialog.hidden) closeLaunchDialog()
    else if (!el.pwaGuideDialog.hidden) closePwaGuideDialog()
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

  // 原生 ConnectivityManager 实时网络推送 + 浏览器 online/offline 瞬时自愈
  const native = getNativeBridge()
  if (native && typeof native.onNetworkChange === 'function') {
    state.networkUnsub = native.onNetworkChange((evt) => {
      const online = evt?.online !== false
      const transport = String(evt?.transport || '')
      const prevOnline = state.lastNetworkOnline
      const prevTransport = state.lastNetworkTransport
      state.lastNetworkOnline = online
      state.lastNetworkTransport = transport
      if (!online) {
        if (state.networkHealTimer) {
          clearTimeout(state.networkHealTimer)
          state.networkHealTimer = null
        }
        return
      }
      const recovered = !prevOnline && online
      const transportChanged = Boolean(prevTransport && transport && prevTransport !== transport)
      if (recovered || transportChanged || state.consecutivePollFailures > 0) {
        scheduleNetworkHeal({ online: true })
      }
    })
  }

  window.addEventListener('online', () => {
    state.lastNetworkOnline = true
    scheduleNetworkHeal({ online: true })
  })

  window.addEventListener('offline', () => {
    state.lastNetworkOnline = false
    if (state.networkHealTimer) {
      clearTimeout(state.networkHealTimer)
      state.networkHealTimer = null
    }
  })

  // 页面从后台切回前台时立即刷新状态与路由延迟
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && state.authenticated) {
      state.consecutivePollFailures = 0
      resetPollingSchedule()
      refreshCurrentTab({ manual: false })
      if (isNativeApp()) {
        prewarmNativeSession({ origin: state.activeOrigin, token: state.activeToken })
        void refreshNativeBackgroundState()
      }
    }
  })
}

bindEvents()
bootstrap()
