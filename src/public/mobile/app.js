// DSH-X 手机版 PWA 主逻辑（纯原生 ESM，零第三方依赖）
// 负责扫码/手工配对、多主机与多链路并发测速选路、实例启停、日志查看与设备管理。

import { detectInitialLang as detectMobileLang, linkTypeLabel as formatLinkTypeLabel, translate } from './i18n.js'
import {
  buildCandidateEndpoints as buildHostCandidates,
  buildHostFromFallback,
  canAutoRedirectNow,
  classifyEndpointType,
  classifyLogLine,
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
  normalizeLayoutMode,
  normalizeOrigin,
  normalizeThemeMode,
  normalizeThemePreset,
  parseAppearanceJson,
  parseHostsJson,
  parsePairingText,
  parseQuickEndpointUpdate,
  parseUrlPairing,
  probeSingleEndpoint as probeRouteEndpoint,
  raceEndpointProbes,
  redirectToEndpoint as navigateToEndpoint,
  resolveEffectiveLayout,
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
  layoutMode: 'dshx_mobile_layout',
  appearanceCustomized: 'dshx_mobile_appearance_customized',
  lang: 'dshx_mobile_lang',
  autoSwitch: 'dshx_mobile_auto_switch',
  lastLogKey: 'dshx_mobile_last_log_key',
  pwaDismissed: 'dshx_mobile_pwa_dismissed',
  nativeNotifyPref: 'dshx_mobile_native_notify_pref',
  nativeBgAsked: 'dshx_mobile_native_bg_asked',
}

const INSTANCES_POLL_MS = 6000
const INSTANCES_POLL_SSE_MS = 30000
const SSE_STATE_DEBOUNCE_MS = 150
const LOGS_POLL_MS = 2500
const POLL_BACKOFF_STEPS_MS = [3000, 6000, 12000, 20000]
const LAN_UPGRADE_POLL_MS = 45000
const ROUTE_SWITCH_COOLDOWN_MS = 15000
const FAILOVER_DEBOUNCE_MS = 2000
const NETWORK_HEAL_DEBOUNCE_MS = 250
const BACK_EXIT_WINDOW_MS = 2000
const LAN_DISCOVER_COOLDOWN_MS = 15000
const LOG_BOTTOM_THRESHOLD_PX = 24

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

  const nativeMode = isNativeApp()
  const nativePlatform = String(getNativeBridge()?.platform || platform || 'android').toLowerCase()
  return {
    platform,
    defaultName: nativeMode
      ? (nativePlatform === 'ios' ? 'DSH-X iOS' : 'DSH-X Android')
      : `${osLabel} ${browser}`.trim(),
  }
}

function getNativeBridge() {
  return window.DSHXNative && window.DSHXNative.isNative ? window.DSHXNative : null
}

function isNativeApp() {
  return Boolean(getNativeBridge())
}

function detectDefaultDeviceName() {
  if (isNativeApp()) {
    const nativePlatform = String(getNativeBridge()?.platform || deviceProfile.platform || 'android').toLowerCase()
    return nativePlatform === 'ios' ? 'DSH-X iOS' : 'DSH-X Android'
  }
  return deviceProfile.defaultName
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
  layoutMode: normalizeLayoutMode(lsGet(STORAGE.layoutMode, 'auto')),
  effectiveLayout: 'mobile',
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
  editingLaunchId: '',
  selectedLogKey: lsGet(STORAGE.lastLogKey, ''),
  logLines: [],
  logSearch: '',
  logAutoRefresh: true,
  logAutoScroll: true,
  logLoading: false,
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
  sseSource: null,
  sseConnected: false,
  sseDisabled: false,
  sseUnsupportedOrigin: '',
  sseDebounceTimer: null,
  sseFailCount: 0,
  nativeSseUnsub: null,
  nativeSseActive: false,
  nativeSseOrigin: '',
  nativeSseAuthCheckInFlight: false,
  lanDiscovering: false,
  lastAutoLanDiscoverAt: 0,
  lastBackPressAt: 0,
  backButtonUnsub: null,
  programmaticLogScrollUntil: 0,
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
  nativeUnifiedConsoleOpen: false,
  nativeUnifiedConsoleDismissed: false,
  pairBackdropLoaded: false,
}

// ===== DOM 引用 =====

const el = {
  consoleShell: document.getElementById('consoleShell'),
  hostSelect: document.getElementById('hostSelect'),
  connChip: document.getElementById('connChip'),
  connDot: document.getElementById('connDot'),
  connLabel: document.getElementById('connLabel'),
  connRtt: document.getElementById('connRtt'),
  layoutToggleBtn: document.getElementById('layoutToggleBtn'),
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
  ptrIndicator: document.getElementById('ptrIndicator'),
  ptrText: document.getElementById('ptrText'),

  quickSwitchStrip: document.getElementById('quickSwitchStrip'),
  runningCount: document.getElementById('runningCount'),
  runningList: document.getElementById('runningList'),
  launchesSection: document.getElementById('launchesSection'),
  launchesCount: document.getElementById('launchesCount'),
  launchesList: document.getElementById('launchesList'),
  addLaunchBtn: document.getElementById('addLaunchBtn'),

  tabBarInner: document.querySelector('.tab-bar-inner'),
  tabBarPill: document.getElementById('tabBarPill'),

  manageSubNav: document.getElementById('manageSubNav'),
  manageSubnavPill: document.getElementById('manageSubnavPill'),
  manageProfileBar: document.getElementById('manageProfileBar'),
  manageProfileTrigger: document.getElementById('manageProfileTrigger'),
  manageProfileDot: document.getElementById('manageProfileDot'),
  manageProfileName: document.getElementById('manageProfileName'),
  manageProfileMeta: document.getElementById('manageProfileMeta'),
  manageProfileSelect: document.getElementById('manageProfileSelect'),
  manageContent: document.getElementById('manageContent'),
  instancePickerSheet: document.getElementById('instancePickerSheet'),
  instancePickerTitle: document.getElementById('instancePickerTitle'),
  instancePickerCount: document.getElementById('instancePickerCount'),
  instancePickerCloseBtn: document.getElementById('instancePickerCloseBtn'),
  instancePickerList: document.getElementById('instancePickerList'),

  logInstanceSelect: document.getElementById('logInstanceSelect'),
  logSearchInput: document.getElementById('logSearchInput'),
  logRefreshBtn: document.getElementById('logRefreshBtn'),
  logAutoRefreshBtn: document.getElementById('logAutoRefreshBtn'),
  logAutoScrollBtn: document.getElementById('logAutoScrollBtn'),
  logCopyBtn: document.getElementById('logCopyBtn'),
  logMetaKey: document.getElementById('logMetaKey'),
  logMetaLines: document.getElementById('logMetaLines'),
  logOutput: document.getElementById('logOutput'),
  logScrollBottomBtn: document.getElementById('logScrollBottomBtn'),

  discoverLanBtn: document.getElementById('discoverLanBtn'),
  probeRoutesBtn: document.getElementById('probeRoutesBtn'),
  updateAddressBtn: document.getElementById('updateAddressBtn'),
  syncDesktopThemeBtn: document.getElementById('syncDesktopThemeBtn'),
  themePresetGrid: document.getElementById('themePresetGrid'),
  layoutModeRow: document.getElementById('layoutModeRow'),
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
  pairServerUrlLabel: document.querySelector('label[for="pairServerUrlInput"]'),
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

function getLayoutEnv() {
  return {
    isNative: isNativeApp(),
    width: typeof window !== 'undefined' ? window.innerWidth : 0,
    height: typeof window !== 'undefined' ? window.innerHeight : 0,
    coarsePointer: Boolean(window.matchMedia && window.matchMedia('(pointer: coarse)').matches),
    userAgent: typeof navigator !== 'undefined' ? (navigator.userAgent || '') : '',
  }
}

function syncLayoutToggleButton() {
  if (!el.layoutToggleBtn) return
  if (isNativeApp()) {
    el.layoutToggleBtn.hidden = true
    return
  }
  const vw = typeof window !== 'undefined' ? window.innerWidth : 0
  // 手机窄屏且处于自动模式时隐藏顶栏切换钮，保持移动端顶栏克制；电脑宽屏或用户手动切过布局时显示快捷切换
  el.layoutToggleBtn.hidden = vw < 720 && state.layoutMode === 'auto'
  const label = state.effectiveLayout === 'desktop'
    ? t('layoutSwitchToMobile')
    : t('layoutSwitchToDesktop')
  el.layoutToggleBtn.setAttribute('aria-label', label)
  el.layoutToggleBtn.title = label
}

function applyLayoutMode(mode, { persist = true } = {}) {
  if (mode !== undefined) {
    state.layoutMode = normalizeLayoutMode(mode)
    if (persist) {
      lsSet(STORAGE.layoutMode, state.layoutMode)
    }
  }
  const prevEffective = state.effectiveLayout
  const nextEffective = resolveEffectiveLayout(state.layoutMode, getLayoutEnv())
  state.effectiveLayout = nextEffective

  const root = document.documentElement
  root.dataset.layoutMode = state.layoutMode
  root.dataset.layout = nextEffective

  if (el.layoutModeRow) {
    el.layoutModeRow.hidden = isNativeApp()
  }
  document.querySelectorAll('[data-layout-opt]').forEach((btn) => {
    btn.setAttribute('aria-pressed', String(btn.dataset.layoutOpt === state.layoutMode))
  })
  syncLayoutToggleButton()

  if (prevEffective !== nextEffective) {
    renderPwaGuideUI()
    renderFooterNote()
    if (state.instancesLoaded) renderInstancesTab()
  }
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
  updatePairServerFieldWording()
  if (el.logSearchInput) el.logSearchInput.placeholder = t('logSearchPlaceholder')
  if (el.logScrollBottomBtn) {
    const label = t('scrollToBottom')
    el.logScrollBottomBtn.setAttribute('aria-label', label)
    el.logScrollBottomBtn.title = label
  }
  if (el.launchNameInput) el.launchNameInput.placeholder = t('launchNamePlaceholder')
  if (el.launchProfileInput) el.launchProfileInput.placeholder = t('launchProfilePlaceholder')
  if (el.manageProfileSelect) el.manageProfileSelect.setAttribute('aria-label', t('selectInstanceAria'))
  if (el.manageProfileTrigger) el.manageProfileTrigger.setAttribute('aria-label', t('selectInstanceAria'))
  if (el.instancePickerCloseBtn) el.instancePickerCloseBtn.setAttribute('aria-label', t('closeLabel'))
  syncLayoutToggleButton()
  updatePairServerHint()
  if (!skipRender) {
    renderAll()
  }
  if (!el.pwaGuideDialog.hidden) {
    openPwaGuideDialog(state.pwaDialogScenario)
  }
}

// ===== 辅助 UI（Toast、确认弹窗、时间与节点构造） =====

let activeToastTimer = null

function showToast(message, { error = false, duration = 2600 } = {}) {
  const text = String(message ?? '').trim()
  if (!text || !el.toastContainer) return
  if (activeToastTimer) {
    clearTimeout(activeToastTimer)
    activeToastTimer = null
  }
  const node = document.createElement('div')
  node.className = error ? 'toast error' : 'toast'
  node.textContent = text
  el.toastContainer.replaceChildren(node)
  activeToastTimer = setTimeout(() => {
    activeToastTimer = null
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

function askTextInput({ title, body = '', value = '', placeholder = '', okText, maxLength = 64, requiredMsg = '', mono = false }) {
  el.inputDialogTitle.textContent = title
  el.inputDialogBody.textContent = body
  el.inputDialogBody.hidden = !body
  el.inputDialogField.value = String(value || '')
  el.inputDialogField.placeholder = placeholder
  el.inputDialogField.maxLength = maxLength
  el.inputDialogField.classList.toggle('mono', Boolean(mono))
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
  state.manage.filter = ''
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

const NETWORK_ERROR_PATTERN =
  /failed to connect|unable to resolve host|connectex|econnrefused|err_connection|networkerror|failed to fetch|load failed|network request failed|no route to host|sockettimeout|timed out|abort|eof|reset/i
const TIMEOUT_ERROR_PATTERN = /timeout|timed out|abort/i

function isNetworkError(err) {
  if (!err) return false
  const status = Number(err?.status || 0)
  if (!status) return true
  const msg = typeof err === 'string' ? err : String(err?.message || '')
  return NETWORK_ERROR_PATTERN.test(msg)
}

function formatErrorMessage(err, { legacy404 = false } = {}) {
  if (!err) return 'Error'
  const status = Number(err?.status || 0)
  const msg = typeof err === 'string' ? err.trim() : String(err?.message || '').trim()
  if (status === 404 && legacy404) {
    return t('legacyServerUnsupported')
  }
  if (!status && (err?.name === 'AbortError' || TIMEOUT_ERROR_PATTERN.test(msg))) {
    return t('networkTimeout')
  }
  if (isNetworkError(err)) {
    return t('networkUnreachable')
  }
  return msg || 'Error'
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
  closeMobileSse({ resetDisabled: true })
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

    closeMobileSse()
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
    connectMobileSse()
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
    void native?.clearRetainedWebView?.()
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
  closeMobileSse()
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
    connectMobileSse()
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
  const nativeDiscoverReady = isNativeApp() && typeof getNativeBridge()?.discoverLanHosts === 'function'
  const bannerActions = [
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
  ]
  if (nativeDiscoverReady) {
    bannerActions.push(
      createEl('button', {
        type: 'button',
        class: 'btn btn-sm btn-ghost',
        disabled: state.lanDiscovering,
        text: state.lanDiscovering ? t('discoveringLan') : t('discoverLan'),
        onClick: () => {
          void tryDiscoverLanHost(host, { manual: true })
        },
      })
    )
  }
  bannerActions.push(
    createEl('button', {
      type: 'button',
      class: 'btn btn-sm btn-ghost',
      text: t('updateAddress'),
      onClick: () => {
        void promptUpdateHostEndpoint(host)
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
  el.routeBannerActions.replaceChildren(...bannerActions)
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
        href: `${targetUrl}/_dshx/app/`,
        text: actionLabel,
        onClick: (ev) => {
          if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey || ev.button !== 0) return
          ev.preventDefault()
          void navigateHostEndpointWithHandoff(targetUrl)
        },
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

async function promptUpdateHostEndpoint(targetHost = null) {
  const host = targetHost || getCurrentHostRecord()
  if (!host) return

  const rawInput = await askTextInput({
    title: t('updateAddressTitle'),
    body: t('updateAddressHint'),
    value: '',
    placeholder: t('updateAddressPlaceholder'),
    okText: t('updateAddressSubmit'),
    maxLength: 1024,
    requiredMsg: t('invalidUrl'),
    mono: true,
  })
  if (rawInput === null) return

  const parsed = parseQuickEndpointUpdate(rawInput)
  if (!parsed || !parsed.origin) {
    showToast(t('invalidUrl'), { error: true })
    return
  }

  const curOrigin = getActiveOrigin()
  const isCurrentHost = isNativeApp()
    ? (Boolean(state.activeHostId && host.hostId === state.activeHostId) || Boolean(curOrigin && hostContainsOrigin(host, curOrigin)))
    : (Boolean(curOrigin && hostContainsOrigin(host, curOrigin)) || Boolean(state.activeHostId && host.hostId === state.activeHostId))

  showToast(t('updateAddressProbing'), { duration: 1500 })
  const probeRes = await probeSingleEndpoint({
    url: parsed.origin,
    type: parsed.type,
    isCurrent: Boolean(curOrigin && parsed.origin === curOrigin),
  })

  if (probeRes.status === 'mixed-content') {
    const confirmed = await askConfirm({
      title: t('updateAddressMixedConfirmTitle'),
      body: t('updateAddressMixedConfirmBody', { url: parsed.origin }),
      okText: t('openDirect'),
      danger: false,
    })
    if (!confirmed) return
    const nextEndpoints = {
      lan: parsed.endpoints.lan || host.endpoints?.lan || '',
      tunnel: parsed.endpoints.tunnel || host.endpoints?.tunnel || '',
      custom: parsed.endpoints.custom || host.endpoints?.custom || '',
    }
    nextEndpoints[parsed.type] = parsed.origin
    upsertSavedHost(state.hosts, {
      hostId: host.hostId,
      hostName: parsed.hostName || host.hostName || t('defaultHostName'),
      endpoints: nextEndpoints,
      overwriteCustom: parsed.type === 'custom' || Boolean(parsed.endpoints.custom),
      origin: parsed.origin,
    })
    saveHosts(state.hosts)
    showToast(t('updateAddressSuccess'))
    if (isCurrentHost && !isNativeApp() && parsed.origin !== curOrigin) {
      closeMobileSse()
      navigateToEndpoint(parsed.origin)
    } else {
      invalidateRenderSignatures()
      renderAll()
    }
    return
  }

  if (probeRes.status !== 'ok') {
    showToast(t('updateAddressProbeFailed', { url: parsed.origin }), { error: true, duration: 3600 })
    return
  }

  const expectedHostId = host.hostId && !/^https?:\/\//i.test(host.hostId) ? String(host.hostId).trim() : ''
  const probedHostId = String(probeRes.data?.hostId || '').trim()
  if (expectedHostId && probedHostId && probedHostId !== expectedHostId) {
    showToast(
      t('updateAddressHostMismatch', { host: probeRes.data?.hostName || probedHostId }),
      { error: true, duration: 4000 }
    )
    return
  }

  const discoveredTunnel = normalizeOrigin(probeRes.data?.tunnel?.publicUrl || '')
  const nextEndpoints = {
    lan: parsed.endpoints.lan || host.endpoints?.lan || '',
    tunnel: parsed.endpoints.tunnel || discoveredTunnel || host.endpoints?.tunnel || '',
    custom: parsed.endpoints.custom || host.endpoints?.custom || '',
  }
  nextEndpoints[parsed.type] = parsed.origin

  const prevHostId = host.hostId
  const mergedHost = upsertSavedHost(state.hosts, {
    hostId: probedHostId || host.hostId,
    hostName: probeRes.data?.hostName || parsed.hostName || host.hostName || t('defaultHostName'),
    endpoints: nextEndpoints,
    overwriteCustom: parsed.type === 'custom' || Boolean(parsed.endpoints.custom),
    origin: parsed.origin,
  })
  saveHosts(state.hosts)

  if (isNativeApp()) {
    if (isCurrentHost) {
      closeMobileSse()
      reconcileActiveHostId(prevHostId, mergedHost)
      state.activeOrigin = parsed.origin
      state.health = probeRes.data
      state.consecutivePollFailures = 0
      state.bannerDismissedUrl = ''
      clearUnreachableBanner()
      state.probeResults = [{ ...probeRes, isCurrent: true }]
      invalidateRenderSignatures()
      renderAll()
      void syncNativeNotifications()
      prewarmNativeSession({ origin: parsed.origin, token: state.activeToken })
      showToast(t('updateAddressSuccess'))
      void connectNativeHostLive(mergedHost, state.sessionGen)
    } else {
      invalidateRenderSignatures()
      renderHostSelect()
      renderSavedHostsList()
      renderPairSavedHosts()
      showToast(t('updateAddressSuccess'))
    }
    return
  }

  showToast(t('updateAddressSuccess'))
  if (isCurrentHost) {
    if (parsed.origin !== curOrigin) {
      closeMobileSse()
      navigateToEndpoint(parsed.origin)
      return
    }
    state.health = probeRes.data
    state.consecutivePollFailures = 0
    clearUnreachableBanner()
    state.probeResults = [{ ...probeRes, isCurrent: true }]
    invalidateRenderSignatures()
    renderAll()
    void refreshCurrentTab({ manual: true })
  } else {
    invalidateRenderSignatures()
    renderHostSelect()
    renderSavedHostsList()
    renderPairSavedHosts()
  }
}

function renderDiscoverLanButtonState() {
  const native = getNativeBridge()
  const available = Boolean(native && typeof native.discoverLanHosts === 'function')
  if (el.discoverLanBtn) {
    el.discoverLanBtn.hidden = !available
    el.discoverLanBtn.disabled = state.lanDiscovering
    const label = el.discoverLanBtn.querySelector('[data-i18n]')
    if (label) {
      label.textContent = state.lanDiscovering ? t('discoveringLan') : t('discoverLan')
    }
  }
  if (el.routeBanner && !el.routeBanner.hidden && el.routeBanner.dataset.kind === 'unreachable') {
    showUnreachableBanner(getCurrentHostRecord())
  }
}

async function tryDiscoverLanHost(host = null, { manual = false } = {}) {
  const native = getNativeBridge()
  if (!native || typeof native.discoverLanHosts !== 'function') return ''
  if (state.lanDiscovering) return ''

  const nowMs = Date.now()
  if (!manual && nowMs - state.lastAutoLanDiscoverAt < LAN_DISCOVER_COOLDOWN_MS) {
    return ''
  }
  if (!manual) {
    state.lastAutoLanDiscoverAt = nowMs
  }

  const targetHost = host || getCurrentHostRecord()
  if (!targetHost) return ''
  const gen = state.sessionGen
  const rawHostId = String(targetHost.hostId || '').trim()
  const expectedHostId = rawHostId && !/^https?:\/\//i.test(rawHostId) ? rawHostId : ''

  state.lanDiscovering = true
  renderDiscoverLanButtonState()

  try {
    const res = await native.discoverLanHosts({ hostId: expectedHostId, timeoutMs: 900 })
    if (gen !== state.sessionGen || !state.authenticated) return ''

    const list = Array.isArray(res?.hosts) ? res.hosts : []
    const valid = list
      .map((item) => ({
        hostId: String(item?.hostId || '').trim(),
        hostName: String(item?.hostName || '').trim(),
        lanUrl: normalizeOrigin(item?.lanUrl || ''),
        port: Number(item?.port || 0),
        version: String(item?.version || '').trim(),
      }))
      .filter((item) => Boolean(item.lanUrl))

    let matches = []
    if (expectedHostId) {
      matches = valid.filter((item) => item.hostId === expectedHostId)
    } else if (valid.length === 1) {
      matches = [valid[0]]
    }

    let verified = null
    let probeRes = null
    for (const candidate of matches) {
      const curOrigin = getActiveOrigin()
      const probed = await probeSingleEndpoint({
        url: candidate.lanUrl,
        type: 'lan',
        isCurrent: Boolean(curOrigin && candidate.lanUrl === curOrigin),
      })
      if (gen !== state.sessionGen || !state.authenticated) return ''
      if (probed.status !== 'ok' || !probed.data?.ok) continue
      const probedHostId = String(probed.data.hostId || '').trim()
      if (expectedHostId && probedHostId && probedHostId !== expectedHostId) continue
      verified = candidate
      probeRes = probed
      break
    }

    if (!verified || !probeRes) {
      if (manual) showToast(t('lanDiscoverNotFound'), { error: true })
      return ''
    }

    const prevHostId = targetHost.hostId
    const probedHostId = String(probeRes.data?.hostId || '').trim()
    const nextHostId = probedHostId || verified.hostId || targetHost.hostId
    if (prevHostId && nextHostId && prevHostId !== nextHostId) {
      const prevIdx = state.hosts.findIndex((h) => h.hostId === prevHostId)
      const conflictIdx = state.hosts.findIndex((h) => h.hostId === nextHostId)
      if (prevIdx >= 0 && conflictIdx < 0) {
        state.hosts[prevIdx] = { ...state.hosts[prevIdx], hostId: nextHostId }
      }
    }
    const discoveredTunnel = normalizeOrigin(probeRes.data?.tunnel?.publicUrl || '')
    const mergedHost = upsertSavedHost(state.hosts, {
      hostId: nextHostId,
      hostName: probeRes.data?.hostName || verified.hostName || targetHost.hostName || t('defaultHostName'),
      endpoints: {
        lan: verified.lanUrl,
        tunnel: discoveredTunnel || targetHost.endpoints?.tunnel || '',
        custom: targetHost.endpoints?.custom || '',
      },
      origin: verified.lanUrl,
    })
    saveHosts(state.hosts)
    closeMobileSse()
    state.activeOrigin = verified.lanUrl
    state.lastRouteSwitchAt = Date.now()
    state.consecutivePollFailures = 0
    state.bannerDismissedUrl = ''
    state.health = probeRes.data
    clearUnreachableBanner()
    reconcileActiveHostId(prevHostId, mergedHost)
    syncNativeAppState({
      hostsJson: JSON.stringify(state.hosts),
      activeHostId: mergedHost.hostId,
    })
    state.probeResults = [{ ...probeRes, isCurrent: true }]
    invalidateRenderSignatures()
    renderAll()
    void syncNativeNotifications()
    prewarmNativeSession({ origin: verified.lanUrl, token: state.activeToken })
    connectMobileSse()
    showToast(t('lanDiscoveredToast'))
    void connectNativeHostLive(mergedHost, gen, { skipLanDiscover: true })
    return verified.lanUrl
  } catch {
    if (manual && gen === state.sessionGen) {
      showToast(t('lanDiscoverNotFound'), { error: true })
    }
    return ''
  } finally {
    state.lanDiscovering = false
    renderDiscoverLanButtonState()
  }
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
  const prevInstancesSig = state.lastInstancesRenderSig
  syncLogInstanceSelection()
  syncManageProfiles()
  renderInstancesTab()
  if (state.activeTab === 'manage' && state.manage.subTab === 'versions' && state.lastInstancesRenderSig !== prevInstancesSig) {
    renderManageTab()
  }
  if (state.authenticated && !document.hidden && !state.sseConnected) {
    connectMobileSse()
  }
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
    state.instancesError = formatErrorMessage(err)
    state.instancesLoaded = true
    renderInstancesTab()
    if (!silent && !isNetworkError(err)) {
      showToast(t('actionFailed', { msg: state.instancesError }), { error: true })
    }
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
    if (!silent && !isNetworkError(err)) {
      showToast(t('actionFailed', { msg: formatErrorMessage(err) }), { error: true })
    }
  } finally {
    if (gen === state.sessionGen) {
      state.logsInFlight = false
      state.logLoading = false
      el.logRefreshBtn.classList.remove('spinning')
    }
  }
}

async function loadDevices({ silent = false } = {}) {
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
    if (!silent && !isNetworkError(err)) {
      showToast(t('actionFailed', { msg: formatErrorMessage(err) }), { error: true })
    }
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
    if (state.activeTab === 'settings') jobs.push(loadDevices({ silent: !manual }))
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
  const baseMs = state.sseConnected ? INSTANCES_POLL_SSE_MS : INSTANCES_POLL_MS
  const delay = getPollDelayMs(baseMs)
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
  closeMobileSse()
}

// ===== 浏览器/PWA 与原生 App 前台实时 SSE 推送 =====

function closeMobileSse({ resetDisabled = false } = {}) {
  if (state.sseDebounceTimer) {
    clearTimeout(state.sseDebounceTimer)
    state.sseDebounceTimer = null
  }
  if (state.sseSource) {
    try {
      state.sseSource.close()
    } catch {
      // 忽略关闭异常
    }
    state.sseSource = null
  }
  if (state.nativeSseUnsub) {
    try {
      state.nativeSseUnsub()
    } catch {
      // 忽略解绑异常
    }
    state.nativeSseUnsub = null
  }
  if (state.nativeSseActive) {
    state.nativeSseActive = false
    state.nativeSseOrigin = ''
    const native = getNativeBridge()
    if (native && typeof native.stopEventStream === 'function') {
      void Promise.resolve(native.stopEventStream()).catch(() => {})
    }
  }
  const wasConnected = state.sseConnected
  state.sseConnected = false
  if (resetDisabled) {
    state.sseDisabled = false
    state.sseUnsupportedOrigin = ''
    state.sseFailCount = 0
  }
  if (wasConnected && state.pollingActive) {
    scheduleInstancesPoll()
  }
}

function scheduleSseStateRefresh() {
  if (state.sseDebounceTimer) {
    clearTimeout(state.sseDebounceTimer)
  }
  state.sseDebounceTimer = setTimeout(() => {
    state.sseDebounceTimer = null
    if (!state.authenticated || document.hidden) return
    void loadInstances({ silent: true })
    if (state.activeTab === 'manage' && state.manage.subTab === 'sync' && manageController) {
      void manageController.loadSync({ silent: true })
    }
  }, SSE_STATE_DEBOUNCE_MS)
}

async function verifyNativeSseUnauthorized(targetOrigin, myGen) {
  if (state.nativeSseAuthCheckInFlight || !state.authenticated || myGen !== state.sessionGen) return
  if (!targetOrigin || targetOrigin !== getActiveOrigin()) return
  state.nativeSseAuthCheckInFlight = true
  try {
    const host = getCurrentHostRecord()
    const expectedHostId = host?.hostId && !/^https?:\/\//i.test(host.hostId) ? String(host.hostId).trim() : ''
    if (expectedHostId) {
      const healthRes = await probeSingleEndpoint({
        url: targetOrigin,
        type: classifyEndpointType(targetOrigin, host.endpoints),
        isCurrent: true,
      })
      if (myGen !== state.sessionGen || targetOrigin !== getActiveOrigin()) return
      const gotHostId = String(healthRes?.data?.hostId || '').trim()
      if (gotHostId && gotHostId !== expectedHostId) {
        return
      }
    }
    await apiFetch('/_dshx/api/me', {
      skipAuthHandling: true,
      skipFailover: true,
      timeoutMs: 4000,
      origin: targetOrigin,
      token: state.activeToken,
    })
  } catch (err) {
    if (myGen !== state.sessionGen || targetOrigin !== getActiveOrigin()) return
    if (isGenuineDshxUnauthorized(err)) {
      handleSessionUnauthorized({ originToPrefill: targetOrigin, hostId: getCurrentHostId() })
    }
  } finally {
    state.nativeSseAuthCheckInFlight = false
  }
}

function connectMobileSse() {
  if (!state.authenticated || document.hidden || state.sseDisabled) return
  const myGen = state.sessionGen

  if (isNativeApp()) {
    const native = getNativeBridge()
    if (!native || typeof native.startEventStream !== 'function' || typeof native.onServerEvent !== 'function') {
      return
    }
    if (state.lastNetworkOnline === false) return
    const streamOrigin = getActiveOrigin()
    const token = String(state.activeToken || '')
    if (!streamOrigin || !token) return
    if (state.sseUnsupportedOrigin && state.sseUnsupportedOrigin === streamOrigin) return
    if (state.nativeSseActive && state.nativeSseOrigin === streamOrigin) return
    if (state.nativeSseActive && state.nativeSseOrigin !== streamOrigin) {
      closeMobileSse()
    }

    state.nativeSseActive = true
    state.nativeSseOrigin = streamOrigin
    state.nativeSseUnsub = native.onServerEvent((evt) => {
      if (myGen !== state.sessionGen || !state.nativeSseActive || !state.authenticated) return
      const evtOrigin = evt?.origin ? normalizeOrigin(evt.origin) : ''
      if (evtOrigin && (evtOrigin !== streamOrigin || evtOrigin !== getActiveOrigin())) return

      const evType = String(evt?.event || '').trim().toLowerCase()
      if (evType === 'open' || evType === 'ready') {
        state.sseFailCount = 0
        if (!state.sseConnected) {
          state.sseConnected = true
          if (state.pollingActive) scheduleInstancesPoll()
        }
        return
      }
      if (evType === 'state') {
        if (document.hidden) return
        scheduleSseStateRefresh()
        return
      }
      if (evType === 'error') {
        const errCode = Number(evt?.status || 0)
        state.sseConnected = false
        if (state.pollingActive) scheduleInstancesPoll()
        if (errCode === 404) {
          state.sseUnsupportedOrigin = streamOrigin
          closeMobileSse()
          return
        }
        if (errCode === 401) {
          closeMobileSse()
          if (streamOrigin === getActiveOrigin()) {
            void verifyNativeSseUnauthorized(streamOrigin, myGen)
          }
          return
        }
        state.sseFailCount += 1
        closeMobileSse()
      }
    })

    void Promise.resolve(native.startEventStream({ origin: streamOrigin, token }))
      .then((res) => {
        if (res && res.ok === false && myGen === state.sessionGen && state.nativeSseOrigin === streamOrigin) {
          closeMobileSse()
        }
      })
      .catch(() => {
        if (myGen === state.sessionGen && state.nativeSseOrigin === streamOrigin) {
          closeMobileSse()
        }
      })
    return
  }

  if (typeof EventSource !== 'function') return
  if (state.sseSource && state.sseSource.readyState !== EventSource.CLOSED) return

  let es
  try {
    es = new EventSource('/_dshx/api/events')
  } catch {
    state.sseDisabled = true
    return
  }

  state.sseSource = es
  let openedOnce = false

  const markConnected = () => {
    if (myGen !== state.sessionGen || state.sseSource !== es) {
      es.close()
      return
    }
    openedOnce = true
    state.sseFailCount = 0
    if (!state.sseConnected) {
      state.sseConnected = true
      if (state.pollingActive) scheduleInstancesPoll()
    }
  }

  es.addEventListener('open', markConnected)
  es.addEventListener('ready', markConnected)
  es.addEventListener('state', () => {
    if (myGen !== state.sessionGen || state.sseSource !== es || !state.authenticated || document.hidden) return
    scheduleSseStateRefresh()
  })
  es.addEventListener('error', () => {
    if (myGen !== state.sessionGen || state.sseSource !== es) {
      es.close()
      return
    }
    const closedByProtocol = es.readyState === EventSource.CLOSED
    state.sseFailCount += 1
    state.sseConnected = false
    if (state.pollingActive) scheduleInstancesPoll()

    // 旧版服务端返回 404 或非 SSE 响应时会立刻 CLOSED 且从未建链：关闭并退回 6s 轮询，避免刷屏重试
    if (!openedOnce) {
      if (closedByProtocol || state.sseFailCount >= 2) {
        state.sseDisabled = true
      }
      closeMobileSse()
      return
    }

    if (closedByProtocol || state.sseFailCount >= 2) {
      closeMobileSse()
    }
  })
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
        connectMobileSse()
        void refreshCurrentTab({ manual: false })
      }
    } else {
      connectMobileSse()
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
  if (state.activeTab === 'manage' && state.manage.subTab === 'versions') renderManageTab()
  try {
    const payload = launch.id
      ? { launchId: launch.id }
      : { version: launch.version, profile: launch.profile }
    await apiFetch('/_dshx/api/instances/start', { method: 'POST', body: payload })
    showToast(t('instanceStarted'))
    await loadInstances({ silent: true })
  } catch (err) {
    if (!isGenuineDshxUnauthorized(err)) {
      showToast(t('actionFailed', { msg: formatErrorMessage(err) }), { error: true })
    }
  } finally {
    state.pendingStartIds.delete(idKey)
    renderInstancesTab()
    if (state.activeTab === 'manage' && state.manage.subTab === 'versions') renderManageTab()
  }
}

async function stopInstance(inst) {
  const displayName = formatRunningInstanceLabel(inst)
  const ok = await askConfirm({
    title: t('stopConfirmTitle'),
    body: t('stopConfirmBody', { name: displayName }),
    okText: t('stop'),
    danger: true,
  })
  if (!ok) return

  state.pendingStopKeys.add(inst.key)
  renderInstancesTab()
  if (state.activeTab === 'manage' && state.manage.subTab === 'versions') renderManageTab()
  try {
    await apiFetch('/_dshx/api/instances/stop', { method: 'POST', body: { key: inst.key } })
    showToast(t('instanceStopped'))
    await loadInstances({ silent: true })
  } catch (err) {
    if (!isGenuineDshxUnauthorized(err)) {
      showToast(t('actionFailed', { msg: formatErrorMessage(err) }), { error: true })
    }
  } finally {
    state.pendingStopKeys.delete(inst.key)
    renderInstancesTab()
    if (state.activeTab === 'manage' && state.manage.subTab === 'versions') renderManageTab()
  }
}

async function restartInstance(inst) {
  if (!inst?.key || state.pendingRestartKeys.has(inst.key)) return
  const displayName = formatRunningInstanceLabel(inst)
  const ok = await askConfirm({
    title: t('restartConfirmTitle'),
    body: t('restartConfirmBody', { name: displayName }),
    okText: t('restart'),
    danger: false,
  })
  if (!ok) return

  state.pendingRestartKeys.add(inst.key)
  renderInstancesTab()
  if (state.activeTab === 'manage' && state.manage.subTab === 'versions') renderManageTab()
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
      const msg = Number(err?.status) === 404 ? t('legacyServerUnsupported') : t('actionFailed', { msg: formatErrorMessage(err) })
      showToast(msg, { error: true })
    }
  } finally {
    state.pendingRestartKeys.delete(inst.key)
    renderInstancesTab()
    if (state.activeTab === 'manage' && state.manage.subTab === 'versions') renderManageTab()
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
      const msg = Number(err?.status) === 404 ? t('legacyServerUnsupported') : t('actionFailed', { msg: formatErrorMessage(err) })
      showToast(msg, { error: true })
    }
  } finally {
    state.pendingDeleteLaunchIds.delete(launch.id)
    renderInstancesTab()
  }
}

function populateLaunchDialogOptions(versionsData, preferredVersion = '') {
  const installed = Array.isArray(versionsData?.installed) ? versionsData.installed : []
  const versionList = []
  const seenVer = new Set()
  const addVer = (raw) => {
    const v = String(raw || '').trim()
    if (v && v !== 'auto' && !seenVer.has(v)) {
      seenVer.add(v)
      versionList.push(v)
    }
  }
  for (const item of installed) {
    addVer(typeof item === 'string' ? item : item?.version)
  }
  for (const inst of state.instances) {
    addVer(inst?.version)
  }
  const desired = String(preferredVersion || '').trim()
  addVer(desired)

  const currentVer = String(versionsData?.current || '').trim()
  const targetSelected = desired || currentVer || 'auto'
  const opts = [
    createEl('option', {
      value: 'auto',
      text: currentVer ? `${t('launchVersionAuto')} (${currentVer})` : t('launchVersionAuto'),
      selected: targetSelected === 'auto',
    }),
  ]
  for (const ver of versionList) {
    opts.push(createEl('option', {
      value: ver,
      text: ver,
      selected: targetSelected === ver,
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

async function openLaunchDialog(launch = null) {
  const isEdit = Boolean(launch && launch.id)
  const prefill = !isEdit && launch && typeof launch === 'object' ? launch : null
  state.editingLaunchId = isEdit ? String(launch.id) : ''
  const preferredVersion = isEdit
    ? String(launch.version || 'auto').trim() || 'auto'
    : String(prefill?.version || '').trim()

  el.launchDialogTitle.textContent = isEdit ? t('launchEditDialogTitle') : t('launchDialogTitle')
  el.launchNameInput.value = isEdit ? String(launch.name || '') : String(prefill?.name || '')
  el.launchProfileInput.value = isEdit
    ? String(launch.profile || 'web')
    : (String(prefill?.profile || '').trim() || state.manage.profile || state.manage.versions?.activeProfile || 'web')
  el.launchAutoToggle.checked = isEdit ? Boolean(launch.autoLaunch) : Boolean(prefill?.autoLaunch)
  el.launchDialogError.hidden = true
  el.launchDialogError.textContent = ''
  el.launchDialogSubmitBtn.disabled = false
  el.launchDialogSubmitBtn.textContent = isEdit ? t('save') : t('launchCreateSubmit')
  populateLaunchDialogOptions(state.manage.versions, preferredVersion)
  el.launchDialog.hidden = false
  setTimeout(() => el.launchNameInput.focus(), 20)

  if (!state.manage.versions && !state.manage.legacyUnsupported) {
    try {
      const data = await apiFetch('/_dshx/api/versions')
      state.manage.versions = data
      syncManageProfiles(data.profiles, data.activeProfile)
      if (!el.launchDialog.hidden) {
        const keepVer = el.launchVersionSelect.value || preferredVersion
        populateLaunchDialogOptions(data, keepVer)
      }
    } catch (err) {
      if (Number(err?.status) === 404) {
        state.manage.legacyUnsupported = true
      }
    }
  }
}

function closeLaunchDialog() {
  state.editingLaunchId = ''
  el.launchDialog.hidden = true
}

async function handleLaunchDialogSubmit(event) {
  event.preventDefault()
  const editingId = String(state.editingLaunchId || '').trim()
  const isEdit = Boolean(editingId)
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
  el.launchDialogSubmitBtn.textContent = isEdit ? t('launchSaving') : t('launchCreating')
  try {
    await apiFetch('/_dshx/api/launches', {
      method: 'POST',
      body: { ...(isEdit ? { id: editingId } : {}), name, version, profile, autoLaunch },
    })
    closeLaunchDialog()
    showToast(isEdit ? t('launchUpdated') : t('launchCreated'))
    await loadInstances({ silent: true, force: true })
  } catch (err) {
    if (isGenuineDshxUnauthorized(err)) {
      closeLaunchDialog()
      return
    }
    el.launchDialogError.textContent =
      Number(err?.status) === 404 ? t('legacyServerUnsupported') : formatErrorMessage(err)
    el.launchDialogError.hidden = false
  } finally {
    el.launchDialogSubmitBtn.disabled = false
    el.launchDialogSubmitBtn.textContent = isEdit ? t('save') : t('launchCreateSubmit')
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
    await loadDevices({ silent: true })
  } catch (err) {
    if (!isGenuineDshxUnauthorized(err)) {
      const msg = Number(err?.status) === 404 ? t('legacyServerUnsupported') : t('actionFailed', { msg: formatErrorMessage(err) })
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
      if (isNativeApp()) {
        const native = getNativeBridge()
        void native?.clearRetainedWebView?.()
        if (revokedHostId) {
          await native.configureNotifications?.({ enabled: false }).catch(() => {})
          await native.deleteHostToken(revokedHostId).catch(() => {})
        }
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
      closeMobileSse()
      stopPolling()
      showPairView({ modal: false })
      return
    }
    await loadDevices({ silent: true })
  } catch (err) {
    if (!isGenuineDshxUnauthorized(err)) {
      showToast(t('actionFailed', { msg: formatErrorMessage(err) }), { error: true })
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
  if (isNativeApp()) {
    const native = getNativeBridge()
    void native?.clearRetainedWebView?.()
    if (revokedHostId) {
      await native.configureNotifications?.({ enabled: false }).catch(() => {})
      await native.deleteHostToken(revokedHostId).catch(() => {})
    }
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
  closeMobileSse()
  stopPolling()
  showPairView({ modal: false })
}

// ===== 配对视图与提交 =====

function updatePairServerFieldWording() {
  const nativeMode = isNativeApp()
  const labelEl = el.pairServerUrlLabel || document.querySelector('label[for="pairServerUrlInput"]')
  if (labelEl) {
    labelEl.textContent = t(nativeMode ? 'serverUrlLabelNative' : 'serverUrlLabel')
  }
  if (el.pairServerUrlInput) {
    el.pairServerUrlInput.placeholder = nativeMode
      ? t('serverUrlPlaceholderNative')
      : t('serverUrlPlaceholder', {
          origin: getActiveOrigin() || 'http://192.168.1.10:3790',
        })
  }
}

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

function mountPairVisualBackdrop(healthData = state.health) {
  if (isNativeApp()) return
  const root = document.documentElement
  const visual = healthData?.visual
  if (visual && typeof visual === 'object') {
    if (visual.mascotStyle) root.dataset.mascotStyle = String(visual.mascotStyle)
    if (visual.hideBigFish === true) root.classList.add('big-fish-hidden')
    if (visual.hideBackground === true) root.classList.add('background-hidden')
  }
  if (healthData?.appearance) {
    maybeAdoptDesktopAppearance(healthData.appearance)
  }
  if (state.pairBackdropLoaded) return
  state.pairBackdropLoaded = true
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
  } catch {
    // 静态视觉层加载失败不影响核心配对功能
  }
}

function showPairView({ modal = false, pairPayload = null, errorMessage = '', autoSubmit = false } = {}) {
  state.pairModalOpen = modal
  el.pairView.hidden = false
  mountPairVisualBackdrop(state.health)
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
    el.pairDeviceNameInput.value = detectDefaultDeviceName()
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

  updatePairServerFieldWording()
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
  const deviceName = el.pairDeviceNameInput.value.trim() || detectDefaultDeviceName()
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
      const target = new URL('/_dshx/app/', targetServerOrigin)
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
    if (!shouldRedirectToUnifiedApp({ ignoreAddParam: true })) {
      hidePairView()
      showToast(t('pairSuccess'))
    }
    await enterAuthenticatedConsole({ ignoreAddParam: true })
    if (native) {
      state.nativeUnifiedConsoleDismissed = false
      void openNativeUnifiedConsole({ force: true })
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

function formatRunningInstanceTitle(inst) {
  const name = String(inst?.name || '').trim()
  if (name) return name
  const version = String(inst?.version || '').trim()
  const profile = String(inst?.profile || '').trim()
  if (version && profile) return `${version} · ${profile}`
  return String(inst?.key || '').trim() || 'DSH'
}

function formatRunningInstanceLabel(inst) {
  const name = String(inst?.name || '').trim()
  const profile = String(inst?.profile || '').trim()
  const version = String(inst?.version || '').trim()
  if (name && profile && name !== profile) return `${name} · ${profile}`
  if (name) return name
  if (version && profile) return `${version} · ${profile}`
  return String(inst?.key || '').trim() || 'DSH'
}

function formatRunningInstanceSubParts(inst, targetLabel, statusText) {
  const rawName = String(inst?.name || '').trim()
  const subParts = []
  if (rawName) {
    for (const part of [inst?.version, inst?.profile]) {
      const clean = String(part || '').trim()
      if (clean && clean !== rawName && !subParts.includes(clean)) {
        subParts.push(clean)
      }
    }
  }
  if (targetLabel) subParts.push(targetLabel)
  if (statusText) subParts.push(statusText)
  return subParts
}

async function openNativeUnifiedConsole({ force = false } = {}) {
  const native = getNativeBridge()
  const origin = getActiveOrigin()
  if (!native || typeof native.openUnifiedConsole !== 'function') return false
  if (!state.authenticated || !origin || !state.activeToken) return false
  if (state.nativeUnifiedConsoleOpen) return false
  if (!force && state.nativeUnifiedConsoleDismissed) return false
  state.nativeUnifiedConsoleOpen = true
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
    // 用户在统一页面顶栏点「主机」或返回原生壳后切到主机与原生设置页，避免退回旧实例页且保留一键返回控制台
    state.nativeUnifiedConsoleDismissed = true
    await loadInstances({ silent: true })
    if (state.authenticated) {
      switchTab('settings')
      renderSavedHostsList()
    }
    return true
  } catch {
    return false
  } finally {
    state.nativeUnifiedConsoleOpen = false
  }
}

async function openNativeDshInstance(instanceKey, instanceTitle = '') {
  const native = getNativeBridge()
  const origin = getActiveOrigin()
  if (!native || !origin || !instanceKey) return
  const resolvedTitle =
    String(instanceTitle || '').trim() ||
    (() => {
      const matched = state.instances.find((item) => item.key === instanceKey)
      return matched ? formatRunningInstanceLabel(matched) : ''
    })()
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
      instanceTitle: resolvedTitle,
      darkTheme: dark,
      themePreset: state.themePreset,
      bgColor: colors.bg,
      barBgColor: colors.barBg,
      accentColor: colors.accent,
    })
    await loadInstances({ silent: true })
  } catch (err) {
    showToast(t('nativeOpenFailed', { msg: formatErrorMessage(err) }), { error: true })
  }
}

// 电脑端远程控制台保留在当前标签页，进入 DSH 实例时新开浏览器标签页，无需注入悬浮返回窗
function shouldOpenInstanceInNewTab() {
  return !isNativeApp() && state.effectiveLayout === 'desktop'
}

function openDshInstance(inst, displayTitle = '') {
  if (isNativeApp()) {
    const resolvedTitle = (inst ? formatRunningInstanceLabel(inst) : '') || String(displayTitle || '').trim()
    void openNativeDshInstance(inst.key, resolvedTitle)
    return
  }
  const url = `/_dshx/open/${encodeURIComponent(inst.key)}`
  if (shouldOpenInstanceInNewTab()) {
    // 不用 features 里的 noopener（规范要求此时返回 null 会误判为弹窗拦截），改为打开后立刻置空 opener
    const opened = window.open(url, '_blank')
    if (opened) {
      try { opened.opener = null } catch {}
      return
    }
  }
  window.location.href = url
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
    state.effectiveLayout,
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
      Boolean(launch.autoLaunch),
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
        const instanceLabel = formatRunningInstanceLabel(inst)
        const href = `/_dshx/open/${encodeURIComponent(inst.key)}`
        const openInNewTab = shouldOpenInstanceInNewTab()
        return createEl('a', {
          class: `quick-chip${isActive ? ' is-active' : ''}`,
          href,
          target: openInNewTab ? '_blank' : undefined,
          rel: openInNewTab ? 'noopener noreferrer' : undefined,
          onClick: isNativeApp()
            ? (e) => {
                e.preventDefault()
                void openNativeDshInstance(inst.key, instanceLabel)
              }
            : undefined,
        }, [
          createEl('span', { class: `quick-chip-dot${isReady ? '' : ' starting'}` }),
          createEl('span', { text: instanceLabel }),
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
      const titleText = formatRunningInstanceTitle(inst)
      const instanceLabel = formatRunningInstanceLabel(inst)
      const uptime = formatRelativeDuration(inst.startedAt)
      const statusText = !isReady ? t('statusStarting') : (uptime ? `${t('uptimePrefix')} ${uptime}` : '')
      const subParts = formatRunningInstanceSubParts(inst, target.label, statusText)
      const openHref = `/_dshx/open/${encodeURIComponent(inst.key)}`

      return createEl('article', {
        class: `card instance-card clickable${isActive ? ' is-active' : ''}`,
        onClick: () => openDshInstance(inst, instanceLabel),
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
          inst.profile
            ? createEl('button', {
                type: 'button',
                class: 'btn btn-ghost btn-icon-only',
                title: t('instanceConfigAction'),
                'aria-label': t('instanceConfigAction'),
                disabled: busy,
                onClick: (e) => {
                  e.stopPropagation()
                  openInstanceConfig(inst.profile)
                },
              }, [
                createSvgIcon([
                  'M21 4h-7',
                  'M10 4H3',
                  'M21 12h-9',
                  'M8 12H3',
                  'M21 20h-5',
                  'M12 20H3',
                  'M14 2v4',
                  'M8 10v4',
                  'M16 18v4',
                ]),
              ])
            : null,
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
            target: shouldOpenInstanceInNewTab() ? '_blank' : undefined,
            rel: shouldOpenInstanceInNewTab() ? 'noopener noreferrer' : undefined,
            text: t('enterDsh'),
            onClick: (e) => {
              e.stopPropagation()
              if (isNativeApp()) {
                e.preventDefault()
                void openNativeDshInstance(inst.key, instanceLabel)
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
      const canEdit = Boolean(launch.id)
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
          launch.profile
            ? createEl('button', {
                type: 'button',
                class: 'btn btn-ghost btn-icon-only',
                title: t('instanceConfigAction'),
                'aria-label': t('instanceConfigAction'),
                disabled: isStarting || isDeleting,
                onClick: () => openInstanceConfig(launch.profile),
              }, [
                createSvgIcon([
                  'M21 4h-7',
                  'M10 4H3',
                  'M21 12h-9',
                  'M8 12H3',
                  'M21 20h-5',
                  'M12 20H3',
                  'M14 2v4',
                  'M8 10v4',
                  'M16 18v4',
                ]),
              ])
            : null,
          canEdit
            ? createEl('button', {
                type: 'button',
                class: 'btn btn-ghost btn-icon-only',
                title: t('editLaunch'),
                'aria-label': t('editLaunch'),
                disabled: isStarting || isDeleting,
                onClick: () => void openLaunchDialog(launch),
              }, [
                createSvgIcon(['M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z']),
              ])
            : null,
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
    const label = formatRunningInstanceLabel(inst)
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

function updateLogScrollBottomBtn() {
  if (!el.logScrollBottomBtn || !el.logOutput) return
  const gap = el.logOutput.scrollHeight - el.logOutput.scrollTop - el.logOutput.clientHeight
  const canScroll = el.logOutput.scrollHeight > el.logOutput.clientHeight + LOG_BOTTOM_THRESHOLD_PX
  el.logScrollBottomBtn.hidden = !canScroll || gap <= LOG_BOTTOM_THRESHOLD_PX
}

function scrollLogsToBottom({ smooth = false } = {}) {
  if (!el.logOutput) return
  state.programmaticLogScrollUntil = Date.now() + (smooth ? 650 : 120)
  if (smooth && typeof el.logOutput.scrollTo === 'function') {
    el.logOutput.scrollTo({ top: el.logOutput.scrollHeight, behavior: 'smooth' })
  } else {
    el.logOutput.scrollTop = el.logOutput.scrollHeight
  }
  if (el.logScrollBottomBtn) {
    el.logScrollBottomBtn.hidden = true
  }
}

function renderLogsOutput() {
  const total = state.logLines.length
  const filtered = getDisplayedLogLines()
  const hasFilter = Boolean(state.logSearch && state.logSearch.trim())
  let emptyText = ''
  if (!state.selectedLogKey) {
    emptyText = t('noLogsInstance')
  } else if (!total) {
    emptyText = t('logsEmpty')
  } else if (hasFilter && !filtered.length) {
    emptyText = t('logsNoMatch')
  }

  const contentSig = emptyText ? `\u0001${emptyText}` : filtered.join('\n')
  const sig = `${state.lang}\0${state.selectedLogKey}\0${state.logSearch}\0${state.logAutoRefresh ? 1 : 0}\0${state.logAutoScroll ? 1 : 0}\0${filtered.length}/${total}\0${contentSig}`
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

  if (emptyText) {
    const muted = document.createElement('span')
    muted.className = 'log-line is-muted'
    muted.textContent = emptyText
    el.logOutput.replaceChildren(muted)
    if (el.logScrollBottomBtn) el.logScrollBottomBtn.hidden = true
    return
  }

  const frag = document.createDocumentFragment()
  for (const line of filtered) {
    const span = document.createElement('span')
    const level = classifyLogLine(line)
    span.className = `log-line is-${level}`
    span.textContent = line
    frag.appendChild(span)
  }
  el.logOutput.replaceChildren(frag)

  if (state.selectedLogKey && state.logAutoScroll) {
    scrollLogsToBottom({ smooth: false })
  } else {
    updateLogScrollBottomBtn()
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
  renderDiscoverLanButtonState()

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
              href: `${c.url}/_dshx/app/`,
              text: res?.status === 'mixed-content' ? t('openDirect') : t('switchTo'),
              onClick: (ev) => {
                if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey || ev.button !== 0) return
                ev.preventDefault()
                void navigateHostEndpointWithHandoff(c.url)
              },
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
        isCurrent && isNativeApp()
          ? createEl('button', {
              type: 'button',
              class: 'btn btn-sm btn-primary',
              text: t('openConsole'),
              onClick: () => {
                state.nativeUnifiedConsoleDismissed = false
                void openNativeUnifiedConsole({ force: true })
              },
            })
          : null,
        createEl('button', {
          type: 'button',
          class: 'btn btn-sm btn-ghost',
          text: t('updateAddress'),
          onClick: () => void promptUpdateHostEndpoint(host),
        }),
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
  closeMobileSse({ resetDisabled: true })
  if (isNativeApp()) {
    void getNativeBridge()?.clearRetainedWebView?.()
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
    if (silent) {
      state.appUpdate.status = 'idle'
      state.appUpdate.error = ''
      renderAppUpdateUI()
      return null
    }
    const msg = err?.message || 'Network error'
    state.appUpdate.status = 'error'
    state.appUpdate.error = t('appUpdateCheckFailed', { msg })
    renderAppUpdateUI()
    showToast(state.appUpdate.error, { error: true })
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

  if (state.pwaDismissed || (state.effectiveLayout === 'desktop' && scenario !== 'native')) {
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
  if (!isStandalonePwa() && !isNativeApp() && state.effectiveLayout !== 'desktop') {
    parts.push(t('footerPwaHint'))
  }
  el.appFooterNote.textContent = parts.join(' · ')
}

// ===== 管理 Tab 懒加载（按需 import(./manage.js)，首屏零解析开销） =====

let manageModulePromise = null
let manageController = null

function syncManageProfiles(profiles, activeProfile) {
  const seen = new Set()
  const add = (raw) => {
    const val = String(raw || '').trim()
    if (val && !seen.has(val)) seen.add(val)
  }
  if (Array.isArray(profiles)) {
    for (const p of profiles) add(p)
  } else {
    for (const p of state.manage.profiles) add(p)
  }
  for (const inst of state.instances) add(inst?.profile)
  for (const launch of state.launches) add(launch?.profile)
  add(activeProfile)

  const merged = [...seen]
  if (merged.length) {
    state.manage.profiles = merged
  }

  const cur = String(state.manage.profile || '').trim()
  if (!cur || (merged.length && !merged.includes(cur))) {
    const running = state.instances.filter((i) => i && i.status !== 'stopped' && String(i.profile || '').trim())
    const activeInst = running.find((i) => Boolean(i.active || (state.activeInstanceKey && i.key === state.activeInstanceKey)))
    const firstLaunch = state.launches.find((l) => l && String(l.profile || '').trim())
    const candidates = [
      activeInst?.profile,
      running[0]?.profile,
      firstLaunch?.profile,
      activeProfile,
      merged[0],
    ]
    let chosen = ''
    for (const raw of candidates) {
      const val = String(raw || '').trim()
      if (!val) continue
      if (!merged.length || merged.includes(val)) {
        chosen = val
        break
      }
    }
    state.manage.profile = chosen || merged[0] || ''
  }
  manageController?.renderProfileBar()
}

async function ensureManageController() {
  if (manageController) return manageController
  if (!manageModulePromise) {
    if (el.manageContent && !el.manageContent.childElementCount) {
      el.manageContent.replaceChildren(
        createEl('div', { class: 'skeleton-card' }),
        createEl('div', { class: 'skeleton-card' })
      )
    }
    manageModulePromise = import('./manage.js')
      .then((mod) => {
        manageController = mod.createManageController({
          state,
          el,
          t,
          apiFetch,
          isGenuineDshxUnauthorized,
          isNetworkError,
          formatErrorMessage,
          askConfirm,
          showToast,
          createEl,
          createSvgIcon,
          formatRelativeDuration,
          compareSemver,
          loadInstances,
          syncManageProfiles,
          openLaunchDialog,
          openDshInstance,
          startLaunch,
          restartInstance,
        })
        return manageController
      })
      .catch((err) => {
        manageModulePromise = null
        if (el.manageContent) {
          el.manageContent.replaceChildren(
            createEl('div', { class: 'empty-state' }, [
              createEl('p', { class: 'empty-title', text: t('loadFailedTitle') }),
              createEl('p', { class: 'empty-desc', text: t('manageModuleLoadFailed') }),
              createEl('button', {
                type: 'button',
                class: 'btn btn-sm btn-primary',
                text: t('retry'),
                onClick: () => void loadManageActiveView({ silent: false, force: true }),
              }),
            ])
          )
        }
        throw err
      })
  }
  return manageModulePromise
}

function renderManageTab() {
  manageController?.renderTab()
}

async function loadManageActiveView({ silent = false, force = false } = {}) {
  if (!state.authenticated) return
  try {
    const ctrl = await ensureManageController()
    if (!state.authenticated) return
    await ctrl.loadActiveView({ silent, force })
  } catch {
    // 加载失败重试态已由 ensureManageController 渲染
  }
}

const TAB_ORDER = ['instances', 'manage', 'logs', 'settings']
const MANAGE_SUBTAB_ORDER = ['plugins', 'mcp', 'skills', 'versions', 'sync']

function syncTabBarPill(tab) {
  const idx = TAB_ORDER.indexOf(tab)
  if (idx < 0) return
  el.tabBarInner?.style?.setProperty('--active-tab-idx', String(idx))
}

function syncManageSubnavPill(subTab) {
  const idx = MANAGE_SUBTAB_ORDER.indexOf(subTab)
  if (idx < 0) return
  el.manageSubNav?.style?.setProperty('--active-subtab-idx', String(idx))
}

function isInstancePickerOpen() {
  if (manageController?.isPickerOpen) return manageController.isPickerOpen()
  return Boolean(
    el.instancePickerSheet &&
    !el.instancePickerSheet.hidden &&
    !el.instancePickerSheet.classList?.contains('is-closing')
  )
}

function closeInstancePicker(opts) {
  if (manageController?.closeInstancePicker) {
    manageController.closeInstancePicker(opts)
    return
  }
  if (el.instancePickerSheet) {
    el.instancePickerSheet.classList?.remove('is-closing')
    el.instancePickerSheet.hidden = true
  }
  el.manageProfileTrigger?.setAttribute('aria-expanded', 'false')
}

async function openInstancePicker() {
  try {
    const ctrl = await ensureManageController()
    ctrl.openInstancePicker?.()
  } catch {
    // 忽略懒加载失败
  }
}

function switchManageSubTab(subTab) {
  if (!MANAGE_SUBTAB_ORDER.includes(subTab)) return
  state.manage.subTab = subTab
  state.manage.error = ''
  state.manage.filter = ''
  syncManageSubnavPill(subTab)
  document.querySelectorAll('[data-manage-tab]').forEach((btn) => {
    btn.setAttribute('aria-selected', String(btn.dataset.manageTab === subTab))
  })
  if (manageController) {
    manageController.switchSubTab(subTab)
    return
  }
  void ensureManageController()
    .then((ctrl) => ctrl.switchSubTab(subTab))
    .catch(() => {})
}

function openInstanceConfig(profile) {
  const targetProfile = String(profile || '').trim()
  if (targetProfile) {
    const changed = targetProfile !== state.manage.profile
    state.manage.profile = targetProfile
    if (changed) {
      state.manage.plugins = null
      state.manage.mcp = null
      state.manage.mcpProbes = {}
      state.manage.skills = null
    }
    if (!state.manage.profiles.includes(targetProfile)) {
      state.manage.profiles = [...state.manage.profiles, targetProfile]
    }
  }
  if (state.manage.subTab === 'sync' || !['plugins', 'mcp', 'skills', 'versions'].includes(state.manage.subTab)) {
    state.manage.subTab = 'plugins'
  }
  state.manage.error = ''
  state.manage.filter = ''
  syncManageSubnavPill(state.manage.subTab)
  document.querySelectorAll('[data-manage-tab]').forEach((btn) => {
    btn.setAttribute('aria-selected', String(btn.dataset.manageTab === state.manage.subTab))
  })
  manageController?.renderProfileBar()
  switchTab('manage')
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
  if (!TAB_ORDER.includes(tab)) return
  const prevTab = state.activeTab
  state.activeTab = tab
  if (tab !== 'manage') {
    closeInstancePicker({ immediate: true })
  }
  syncTabBarPill(tab)
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.setAttribute('aria-selected', String(btn.dataset.tab === tab))
  })
  const panels = {
    instances: document.getElementById('panel-instances'),
    manage: document.getElementById('panel-manage'),
    logs: document.getElementById('panel-logs'),
    settings: document.getElementById('panel-settings'),
  }
  for (const [key, panel] of Object.entries(panels)) {
    if (!panel) continue
    const active = key === tab
    panel.hidden = !active
    if (!active) {
      panel.classList?.remove('is-entering')
    }
  }
  if (tab !== prevTab && panels[tab]?.classList) {
    panels[tab].classList.remove('is-entering')
    void panels[tab].offsetWidth
    panels[tab].classList.add('is-entering')
  }

  if (tab === 'manage') {
    void loadManageActiveView({ silent: false })
  } else if (tab === 'logs') {
    syncLogInstanceSelection()
    loadLogs()
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        if (state.activeTab === 'logs') {
          if (state.logAutoScroll) scrollLogsToBottom({ smooth: false })
          else updateLogScrollBottomBtn()
        }
      })
    }
  } else if (tab === 'settings') {
    loadDevices({ silent: true })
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

/**
 * 浏览器 / PWA 已完成设备配对后，电脑端与手机端统一跳转到原版桌面界面 `/_dshx/app/`，
 * 不再在浏览器端维护第二套控制台；原生 Android/iOS App（Capacitor）仍保留本地多主机壳，
 * 也可在地址后附带 `?legacy=1` 临时留在轻量壳排障。
 */
/**
 * 从 URL fragment 提取并立即抹除 `#handoff=<ticket>`（绝不读 query，避免一次性交接票据进入代理日志或浏览器历史）。
 */
function consumeUrlHandoffTicket() {
  try {
    const rawHash = String(window.location.hash || '').replace(/^#/, '')
    if (!rawHash) return ''
    const params = new URLSearchParams(rawHash)
    const ticket = String(params.get('handoff') || '').trim()
    if (!ticket) return ''
    params.delete('handoff')
    const restHash = params.toString()
    const cleanUrl = `${window.location.pathname}${window.location.search}${restHash ? `#${restHash}` : ''}`
    try { window.history.replaceState(null, '', cleanUrl) } catch { /* 忽略受限环境 */ }
    return ticket
  } catch {
    return ''
  }
}

/** 浏览器内跨同主机链路切换时，先拿一次性交接票据再跳转，避免新 Origin 因无 Cookie 落回配对页。 */
async function navigateHostEndpointWithHandoff(targetUrl) {
  const clean = normalizeOrigin(targetUrl)
  if (!clean) return
  if (clean === normalizeOrigin(window.location.origin)) {
    window.location.href = `${clean}/_dshx/app/`
    return
  }
  let ticket = ''
  try {
    const data = await apiFetch('/_dshx/api/session/handoff', {
      method: 'POST',
      body: { targetOrigin: clean },
      skipAuthHandling: true,
      timeoutMs: 3000,
    })
    if (data?.ok && typeof data.ticket === 'string' && data.ticket) {
      ticket = data.ticket
    }
  } catch {
    // 兼容旧版宿主机或瞬时抖动：拿不到票据时仍回落直接跳转
  }
  window.location.href = ticket
    ? `${clean}/_dshx/app/#handoff=${encodeURIComponent(ticket)}`
    : `${clean}/_dshx/app/`
}

function shouldRedirectToUnifiedApp({ keepPairModal = false, ignoreAddParam = false } = {}) {
  if (isNativeApp() || keepPairModal) return false
  try {
    const params = new URLSearchParams(window.location.search || '')
    if (params.get('legacy') === '1') return false
    if (!ignoreAddParam && params.get('add') === '1') return false
  } catch {
    // 忽略解析异常
  }
  return true
}

function redirectToUnifiedApp({ keepPairModal = false, ignoreAddParam = false } = {}) {
  if (!shouldRedirectToUnifiedApp({ keepPairModal, ignoreAddParam })) return false
  // 已位于 `/_dshx/app/`（如未配对原地渲染配对页后刚完成配对）时直接 reload，确保重新请求服务端拿到已鉴权原版控制台
  if (window.location.pathname === '/_dshx/app/' && !window.location.search && !window.location.hash) {
    window.location.reload()
  } else {
    window.location.replace('/_dshx/app/')
  }
  return true
}

async function enterAuthenticatedConsole({ keepPairModal = false, ignoreAddParam = false } = {}) {
  if (redirectToUnifiedApp({ keepPairModal, ignoreAddParam })) return
  el.consoleShell.hidden = false
  if (!keepPairModal) el.pairView.hidden = true
  syncTabBarPill(state.activeTab)
  syncManageSubnavPill(state.manage.subTab)
  renderAll()
  startPolling()
  connectMobileSse()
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

async function connectNativeHostLive(host, gen, { skipLanDiscover = false } = {}) {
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
          // 原生 App 连上主机且鉴权通过后，直接进入与桌面/手机网页同一套的 /_dshx/app/ 统一界面
          if (!state.nativeUnifiedConsoleDismissed && !state.pairModalOpen) {
            void openNativeUnifiedConsole()
          }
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
        lastInstancesError = formatErrorMessage(err)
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
    closeMobileSse()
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
    connectMobileSse()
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
        connectMobileSse()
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
    state.instancesError = lastInstancesError || t('networkUnreachable')
    state.instancesLoaded = true
    renderInstancesTab()
  }

  renderConnectionChip()
  renderEndpointsPanel()
  evaluateSmartRouteBanner({ allowAutoSwitch: !failoverTriggered })
  if (!failoverTriggered && !anyHealthy) {
    state.consecutivePollFailures += 1
    showUnreachableBanner(currentHost)
    if (!skipLanDiscover) {
      void tryDiscoverLanHost(currentHost, { manual: false })
    }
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
  state.nativeUnifiedConsoleDismissed = false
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
    void native.clearRetainedWebView?.()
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
  applyLayoutMode(state.layoutMode, { persist: false })
  applyLanguage(state.lang, { skipRender: true })

  if (isNativeApp()) {
    await bootstrapNative()
    return
  }

  // 注册 Service Worker（作用域限定在 /_dshx/，覆盖 manifest.start_url=/_dshx/app/ 且绝不接管上游 dsh 路径）
  if ('serviceWorker' in navigator) {
    const hadController = Boolean(navigator.serviceWorker.controller)
    let swReloading = false
    navigator.serviceWorker.addEventListener?.('controllerchange', () => {
      // 旧版 SW 被新版替换时自动刷新一次，彻底避免新 HTML 配旧缓存 CSS/i18n 的错配状态
      if (!hadController || swReloading) return
      swReloading = true
      window.location.reload()
    })
    navigator.serviceWorker.register('/_dshx/m/sw.js', { scope: '/_dshx/' })
      .then((reg) => { try { reg?.update?.() } catch {} })
      .catch(() => {})
  }

  const pendingHandoffTicket = consumeUrlHandoffTicket()
  if (pendingHandoffTicket && !isNativeApp()) {
    try {
      const redeemed = await apiFetch('/_dshx/api/session/handoff/redeem', {
        method: 'POST',
        body: { ticket: pendingHandoffTicket },
        skipAuthHandling: true,
        timeoutMs: 6000,
      })
      if (redeemed?.ok && redeemed.device) {
        state.authenticated = true
        state.me = redeemed
        const hostInfo = redeemed.host || {}
        maybeAdoptDesktopAppearance(hostInfo.appearance)
        const merged = upsertSavedHost(state.hosts, {
          hostId: hostInfo.hostId || window.location.origin,
          hostName: hostInfo.hostName || t('defaultHostName'),
          activeEndpoint: normalizeOrigin(window.location.origin),
          endpoints: {
            lan: hostInfo.endpoints?.lan || '',
            tunnel: hostInfo.endpoints?.tunnel || '',
            custom: hostInfo.endpoints?.custom || '',
          },
        })
        state.activeHostId = merged.hostId
        saveHosts(state.hosts)
        await enterAuthenticatedConsole({ ignoreAddParam: true })
        return
      }
    } catch {
      // 票据失效或网络异常时继续走常规流程（若本 Origin 已有会话仍可进入，否则落回配对页）
    }
  }

  state.pendingUrlPair = parseUrlPairing()
  const urlSearchParams = new URLSearchParams(window.location.search || '')
  const isAddHostMode = urlSearchParams.get('add') === '1'
  const isAppEntry = window.location.pathname === '/_dshx/app/'
  const curOrigin = normalizeOrigin(window.location.origin)
  const savedHost = (!state.pendingUrlPair && !isAddHostMode && !isAppEntry)
    ? (state.hosts.find((h) => hostContainsOrigin(h, curOrigin)) || null)
    : null

  // 秒开路径：浏览器/PWA 已保存当前源主机且无待处理扫码参数 → 确认在线且已鉴权后直达原版 /_dshx/app/
  if (savedHost) {
    const gen = nextSessionGen()
    const deferShellForUnifiedApp = shouldRedirectToUnifiedApp()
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
    if (!deferShellForUnifiedApp) {
      el.consoleShell.hidden = false
      el.pairView.hidden = true
      renderAll()
    }

    const [healthRes, meRes, instancesRes] = await Promise.allSettled([
      apiFetch('/_dshx/api/health', { skipAuthHandling: true, timeoutMs: 4000 }),
      apiFetch('/_dshx/api/me', { skipAuthHandling: true, timeoutMs: 4000 }),
      deferShellForUnifiedApp
        ? Promise.resolve(null)
        : apiFetch('/_dshx/api/instances', { skipAuthHandling: true, timeoutMs: 5000 }),
    ])
    if (gen !== state.sessionGen) return

    const hostReachable = healthRes.status === 'fulfilled' && healthRes.value?.ok === true
    if (hostReachable) {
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

      // 主机在线且鉴权有效：直接切到统一原版控制台，避免闪现旧壳
      if (hostReachable && redirectToUnifiedApp()) {
        return
      }

      if (deferShellForUnifiedApp) {
        el.consoleShell.hidden = false
        el.pairView.hidden = true
      }
      if (instancesRes.status === 'fulfilled' && instancesRes.value) {
        applyInstancesResponse(instancesRes.value, merged.hostId)
      } else if (!deferShellForUnifiedApp) {
        state.instancesError = formatErrorMessage(instancesRes.reason)
        state.instancesLoaded = true
      } else {
        state.instancesError = t('networkUnreachable')
        state.instancesLoaded = true
      }
      state.probing = false
      renderAll()
      startPolling()
      connectMobileSse()
      void probeHostRoutes({ allowAutoSwitch: true })
      return
    }

    // 离线或暂时不可达：留在控制台展示本地快照（或重试卡片），由后台测速标红离线或提示备用链路
    if (deferShellForUnifiedApp) {
      el.consoleShell.hidden = false
      el.pairView.hidden = true
    }
    state.authenticated = true
    if (instancesRes.status === 'fulfilled' && instancesRes.value && !instancesRes.value?.offline) {
      applyInstancesResponse(instancesRes.value, savedHost.hostId || curOrigin)
    } else {
      state.instancesError = instancesRes.status === 'rejected'
        ? formatErrorMessage(instancesRes.reason)
        : t('networkUnreachable')
      state.instancesLoaded = true
    }
    state.probing = false
    renderAll()
    startPolling()
    connectMobileSse()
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
    if (state.health.appearance) maybeAdoptDesktopAppearance(state.health.appearance)
  }

  // 从统一控制台点击「配对新主机」进入（?add=1）：直接以原版背景展示配对表单，关闭后返回 /_dshx/app/
  if (isAddHostMode) {
    showPairView({ modal: false })
    if (el.pairCloseBtn) {
      el.pairCloseBtn.hidden = false
      el.pairCloseBtn.onclick = () => { window.location.replace('/_dshx/app/') }
    }
    return
  }

  // 若携带了 #pair= / ?pair= 扫码参数：
  // 已对当前主机完成配对时（例如再次点开之前用过的配对链接），不再重复提交已失效的一次性码，直接进入控制台；
  // 只有未鉴权或链接明确指向另一台主机时才发起配对。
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

      const targetHostId = String(state.pendingUrlPair?.hostId || '').trim()
      const currentHostId = String(hostInfo.hostId || state.health?.hostId || '').trim()
      const isDifferentHost = Boolean(targetHostId && currentHostId && targetHostId !== currentHostId)
      if (!isDifferentHost) {
        state.pendingUrlPair = null
        await enterAuthenticatedConsole()
        return
      }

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

function handleNativeBackPress() {
  if (isInstancePickerOpen()) {
    closeInstancePicker()
    return
  }
  if (el.confirmDialog && !el.confirmDialog.hidden) {
    closeConfirm(false)
    return
  }
  if (el.inputDialog && !el.inputDialog.hidden) {
    closeInputDialog(null)
    return
  }
  if (el.launchDialog && !el.launchDialog.hidden) {
    closeLaunchDialog()
    return
  }
  if (el.pwaGuideDialog && !el.pwaGuideDialog.hidden) {
    closePwaGuideDialog()
    return
  }
  if (state.pairModalOpen && el.pairView && !el.pairView.hidden) {
    hidePairView()
    return
  }
  if (state.authenticated && state.activeTab !== 'instances') {
    switchTab('instances')
    return
  }
  const nowMs = Date.now()
  if (state.lastBackPressAt && nowMs - state.lastBackPressAt <= BACK_EXIT_WINDOW_MS) {
    state.lastBackPressAt = 0
    getNativeBridge()?.minimizeApp?.()
    return
  }
  state.lastBackPressAt = nowMs
  showToast(t('backAgainToExit'), { duration: BACK_EXIT_WINDOW_MS })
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

  // 实例配置 Tab 子导航与置顶实例切换
  document.querySelectorAll('[data-manage-tab]').forEach((btn) => {
    btn.addEventListener('click', () => switchManageSubTab(btn.dataset.manageTab))
  })
  el.manageProfileTrigger?.addEventListener('click', () => {
    if (isInstancePickerOpen()) {
      closeInstancePicker()
    } else {
      void openInstancePicker()
    }
  })
  el.instancePickerCloseBtn?.addEventListener('click', () => closeInstancePicker())
  el.instancePickerSheet?.addEventListener('click', (e) => {
    if (e.target === el.instancePickerSheet) closeInstancePicker()
  })
  el.manageProfileSelect?.addEventListener('change', () => {
    const nextProfile = el.manageProfileSelect.value
    if (manageController?.selectProfile) {
      manageController.selectProfile(nextProfile)
      return
    }
    const changed = nextProfile !== state.manage.profile
    state.manage.profile = nextProfile
    if (changed) {
      state.manage.plugins = null
      state.manage.mcp = null
      state.manage.mcpProbes = {}
      state.manage.skills = null
    }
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
      scrollLogsToBottom({ smooth: false })
    } else {
      updateLogScrollBottomBtn()
    }
  })

  el.logScrollBottomBtn?.addEventListener('click', () => {
    state.logAutoScroll = true
    el.logAutoScrollBtn.setAttribute('aria-pressed', 'true')
    scrollLogsToBottom({ smooth: true })
  })

  // 用户手动上滑阅读历史日志时暂停自动滚底并显示回底悬浮胶囊，滚回底部时自动隐藏
  el.logOutput.addEventListener('scroll', () => {
    const gap = el.logOutput.scrollHeight - el.logOutput.scrollTop - el.logOutput.clientHeight
    const nearBottom = gap <= LOG_BOTTOM_THRESHOLD_PX
    if (nearBottom) {
      state.programmaticLogScrollUntil = 0
    }
    if (Date.now() < state.programmaticLogScrollUntil) {
      return
    }
    if (!nearBottom && state.logAutoScroll) {
      state.logAutoScroll = false
      el.logAutoScrollBtn.setAttribute('aria-pressed', 'false')
    }
    updateLogScrollBottomBtn()
  }, { passive: true })

  el.logCopyBtn.addEventListener('click', async () => {
    const text = getDisplayedLogLines().join('\n')
    const ok = await copyTextSafe(text)
    showToast(ok ? t('logsCopied') : t('logsCopyFailed'), { error: !ok })
  })

  // 设置页：局域网发现 & 测速选路 & 快速更新地址 & 自定义地址 & 自动切路
  el.discoverLanBtn?.addEventListener('click', () => void tryDiscoverLanHost(getCurrentHostRecord(), { manual: true }))
  el.updateAddressBtn?.addEventListener('click', () => void promptUpdateHostEndpoint(getCurrentHostRecord()))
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
      showToast(t('actionFailed', { msg: formatErrorMessage(err) }), { error: true })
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
      showToast(t('actionFailed', { msg: formatErrorMessage(err) }), { error: true })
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
      if (!isGenuineDshxUnauthorized(err)) {
        showToast(t('actionFailed', { msg: formatErrorMessage(err) }), { error: true })
      }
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
  document.querySelectorAll('[data-layout-opt]').forEach((btn) => {
    btn.addEventListener('click', () => applyLayoutMode(btn.dataset.layoutOpt, { persist: true }))
  })
  el.layoutToggleBtn?.addEventListener('click', () => {
    const autoTarget = resolveEffectiveLayout('auto', getLayoutEnv())
    const next = state.effectiveLayout === 'desktop' ? 'mobile' : 'desktop'
    // 切回与当前视口自动判定一致的布局时恢复为 auto，方便后续拖动窗口继续自适应
    applyLayoutMode(next === autoTarget ? 'auto' : next, { persist: true })
  })
  let layoutResizeTimer = null
  window.addEventListener('resize', () => {
    if (layoutResizeTimer) clearTimeout(layoutResizeTimer)
    layoutResizeTimer = setTimeout(() => {
      layoutResizeTimer = null
      applyLayoutMode(undefined, { persist: false })
    }, 80)
  }, { passive: true })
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
    if (isInstancePickerOpen()) closeInstancePicker()
    else if (!el.confirmDialog.hidden) closeConfirm(false)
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
        closeMobileSse()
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
  if (native && typeof native.onBackButton === 'function') {
    state.backButtonUnsub = native.onBackButton(handleNativeBackPress)
  }

  window.addEventListener('online', () => {
    state.lastNetworkOnline = true
    scheduleNetworkHeal({ online: true })
  })

  window.addEventListener('offline', () => {
    state.lastNetworkOnline = false
    closeMobileSse()
    if (state.networkHealTimer) {
      clearTimeout(state.networkHealTimer)
      state.networkHealTimer = null
    }
  })

  // 页面从后台切回前台时立即刷新状态与路由延迟；切入后台时主动断开 SSE 释放资源
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      closeMobileSse()
      return
    }
    if (state.authenticated) {
      state.consecutivePollFailures = 0
      resetPollingSchedule()
      connectMobileSse()
      refreshCurrentTab({ manual: false })
      if (isNativeApp()) {
        prewarmNativeSession({ origin: state.activeOrigin, token: state.activeToken })
        void refreshNativeBackgroundState()
      }
    }
  })

  bindPullToRefresh()
}

// ===== 轻量被动下拉刷新（仅顶部滚动位且非弹窗/日志滚动区内触发） =====

function bindPullToRefresh() {
  if (!el.consoleShell || !el.ptrIndicator) return
  const PULL_START_PX = 12
  const PULL_TRIGGER_PX = 44
  const PULL_MAX_PX = 68
  const ptr = {
    active: false,
    ready: false,
    refreshing: false,
    startX: 0,
    startY: 0,
  }

  const getScrollTop = () => window.scrollY || document.documentElement.scrollTop || 0

  const isDialogOpen = () => Boolean(
    isInstancePickerOpen() ||
    (el.confirmDialog && !el.confirmDialog.hidden) ||
    (el.inputDialog && !el.inputDialog.hidden) ||
    (el.launchDialog && !el.launchDialog.hidden) ||
    (el.pwaGuideDialog && !el.pwaGuideDialog.hidden)
  )

  const resetIndicator = () => {
    el.ptrIndicator.classList.remove('is-dragging')
    el.ptrIndicator.dataset.state = 'idle'
    el.ptrIndicator.style.height = ''
    if (el.ptrText) el.ptrText.textContent = t('ptrPull')
  }

  el.consoleShell.addEventListener('touchstart', (e) => {
    if (state.effectiveLayout === 'desktop') return
    if (ptr.refreshing || !state.authenticated || state.pairModalOpen || isDialogOpen()) return
    if (!e.touches || e.touches.length !== 1) return
    if (getScrollTop() > 0) return
    const target = e.target
    if (target && typeof target.closest === 'function') {
      if (target.closest('.dialog-backdrop, .sheet-backdrop, .pair-view, #logOutput, pre, .quick-switch-strip, input, textarea, select')) {
        return
      }
    }
    ptr.active = true
    ptr.ready = false
    ptr.startX = e.touches[0].clientX
    ptr.startY = e.touches[0].clientY
  }, { passive: true })

  el.consoleShell.addEventListener('touchmove', (e) => {
    if (!ptr.active || ptr.refreshing) return
    if (!e.touches || e.touches.length !== 1 || getScrollTop() > 0) {
      ptr.active = false
      ptr.ready = false
      resetIndicator()
      return
    }
    const dx = e.touches[0].clientX - ptr.startX
    const dy = e.touches[0].clientY - ptr.startY
    if (dy <= 0 || (Math.abs(dx) > Math.abs(dy) && dy < 20)) {
      ptr.active = false
      ptr.ready = false
      resetIndicator()
      return
    }
    if (dy < PULL_START_PX) return

    const damped = Math.min(PULL_MAX_PX, Math.round((dy - PULL_START_PX) * 0.52))
    ptr.ready = damped >= PULL_TRIGGER_PX
    el.ptrIndicator.classList.add('is-dragging')
    el.ptrIndicator.dataset.state = ptr.ready ? 'ready' : 'pull'
    el.ptrIndicator.style.height = `${Math.max(24, damped)}px`
    if (el.ptrText) el.ptrText.textContent = ptr.ready ? t('ptrRelease') : t('ptrPull')
  }, { passive: true })

  const finishPull = (shouldTrigger) => {
    if (!ptr.active) return
    const trigger = Boolean(shouldTrigger && ptr.ready && !ptr.refreshing && state.authenticated)
    ptr.active = false
    ptr.ready = false
    el.ptrIndicator.classList.remove('is-dragging')
    if (trigger) {
      ptr.refreshing = true
      el.ptrIndicator.dataset.state = 'refreshing'
      el.ptrIndicator.style.height = '40px'
      if (el.ptrText) el.ptrText.textContent = t('ptrRefreshing')
      Promise.resolve(refreshCurrentTab({ manual: true })).finally(() => {
        ptr.refreshing = false
        resetIndicator()
      })
    } else {
      resetIndicator()
    }
  }

  el.consoleShell.addEventListener('touchend', () => finishPull(true), { passive: true })
  el.consoleShell.addEventListener('touchcancel', () => finishPull(false), { passive: true })
}

bindEvents()
bootstrap()
