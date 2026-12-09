/**
 * 全端统一的远程访问 + 原生 App 能力中枢（本机桌面端零加载、零开销）：
 * 1. 顶栏主机状态胶囊（#remoteHostChip）：实时展示当前主机名、链路类型与延迟；
 * 2. 统一配对弹窗（#remotePairDialog）：复用桌面端 .ask 弹窗体系，支持扫码配对、局域网 UDP 发现、
 *    多链路并发竞速测速、粘贴完整扫码链接、#handoff= 跨链路无感交接与已保存主机快速切换；
 * 3. 主机与链路管理弹窗（#remoteHostDialog）：多链路测速切换、局域网发现、免重扫更新地址、
 *    多主机无缝切换、PWA 安装引导，以及 Android 原生专属能力（后台通知、Android 16 实况胶囊/灵动岛、
 *    后台保活、APK 自更新）；
 * 4. 断连原地重连（#remoteOfflineBanner）与全端事件协同（深度链接、网络恢复、通知点击直达实例、
 *    硬件返回键、状态栏主题同步、原生 DshWebViewActivity 打开上游实例）。
 */
(() => {
  const getNativeBridge = () => (window.DSHXNative && window.DSHXNative.isNative ? window.DSHXNative : null)
  const isNativeApp = () => Boolean(getNativeBridge())
  if (!window.__DSHX_REMOTE_DESKTOP__ && !window.__DSHX_NATIVE_SHELL__ && !isNativeApp()) return

  const HOSTS_STORAGE_KEY = 'dshx_mobile_hosts_v1'
  const ACTIVE_HOST_STORAGE_KEY = 'dshx_mobile_active_host_id'
  const DEVICE_KEY_STORAGE_KEY = 'dshx_mobile_device_key_v1'
  const GITHUB_RELEASES_API = 'https://api.github.com/repos/yyh-001/DSH-X/releases?per_page=8'
  const RECONNECT_BACKOFF_MS = [4000, 7000, 12000, 20000]
  const PROBE_LAN_TIMEOUT_MS = 1200
  const PROBE_REMOTE_TIMEOUT_MS = 5000

  const THEME_PALETTES = {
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

  const tr = (text, vars) => {
    if (typeof globalThis.t === 'function') return globalThis.t(text, vars)
    let out = String(text ?? '')
    if (vars && typeof vars === 'object') {
      for (const [k, v] of Object.entries(vars)) out = out.split(`{${k}}`).join(String(v))
    }
    return out
  }
  const esc = (value) => (typeof globalThis.escapeHtml === 'function'
    ? globalThis.escapeHtml(value)
    : String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])))

  const lsGet = (key, fallback = '') => {
    try {
      const v = localStorage.getItem(key)
      return v === null ? fallback : v
    } catch {
      return fallback
    }
  }
  const lsSet = (key, val) => {
    try { localStorage.setItem(key, String(val)) } catch { /* 忽略隐私模式限制 */ }
  }

  const isMobileAppShell = () => Boolean(
    isNativeApp()
    || window.__DSHX_NATIVE_SHELL__
    || window.DSHXAppShell
    || /DSHXNativeApp\//i.test(String(navigator.userAgent || '')),
  )
  const isStandalonePwa = () => Boolean(
    isMobileAppShell()
    || (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches)
    || window.navigator?.standalone === true,
  )

  const chipEl = document.getElementById('remoteHostChip')
  const chipDotEl = document.getElementById('remoteHostChipDot')
  const chipNameEl = document.getElementById('remoteHostChipName')
  const chipMetaEl = document.getElementById('remoteHostChipMeta')
  const dialogEl = document.getElementById('remoteHostDialog')
  const closeEl = document.getElementById('remoteHostClose')
  const reprobeEl = document.getElementById('remoteHostReprobe')
  const hostScanBtnEl = document.getElementById('remoteHostScanBtn')
  const hostLanBtnEl = document.getElementById('remoteHostLanBtn')
  const hostUpdateAddrBtnEl = document.getElementById('remoteHostUpdateAddrBtn')
  const routesListEl = document.getElementById('remoteRoutesList')
  const hostsListEl = document.getElementById('remoteSavedHostsList')
  const addHostEl = document.getElementById('remoteAddHostBtn')
  const headerInstallEl = document.getElementById('remoteInstallBtn')
  const installPwaEl = document.getElementById('remoteInstallPwaBtn')
  const logoutEl = document.getElementById('remoteDialogLogoutBtn')
  const subtitleEl = document.getElementById('remoteHostSubtitle')

  const nativeSectionEl = document.getElementById('remoteNativeSection')
  const notifyToggleEl = document.getElementById('remoteNotifyToggle')
  const liveUpdatesToggleEl = document.getElementById('remoteLiveUpdatesToggle')
  const liveUpdatesDescEl = document.getElementById('remoteLiveUpdatesDesc')
  const liveUpdatesPermBtnEl = document.getElementById('remoteLiveUpdatesPermBtn')
  const liveUpdatesTestBtnEl = document.getElementById('remoteLiveUpdatesTestBtn')
  const bgDescEl = document.getElementById('remoteBgDesc')
  const bgPermBtnEl = document.getElementById('remoteBgPermBtn')
  const appVerDescEl = document.getElementById('remoteAppVerDesc')
  const appCheckBtnEl = document.getElementById('remoteAppCheckBtn')
  const appInstallBtnEl = document.getElementById('remoteAppInstallBtn')
  const appProgressEl = document.getElementById('remoteAppProgress')

  const pairDialogEl = document.getElementById('remotePairDialog')
  const pairCloseEl = document.getElementById('remotePairClose')
  const pairTitleEl = document.getElementById('remotePairTitle')
  const pairSubtitleEl = document.getElementById('remotePairSubtitle')
  const pairScanQrBtnEl = document.getElementById('remotePairScanQrBtn')
  const pairAutoNoticeEl = document.getElementById('remotePairAutoNotice')
  const pairFormEl = document.getElementById('remotePairForm')
  const pairServerGroupEl = document.getElementById('remotePairServerGroup')
  const pairServerInputEl = document.getElementById('remotePairServerInput')
  const pairLanBtnEl = document.getElementById('remotePairLanBtn')
  const pairLanChipsEl = document.getElementById('remotePairLanChips')
  const pairCodeInputEl = document.getElementById('remotePairCodeInput')
  const pairDeviceNameInputEl = document.getElementById('remotePairDeviceNameInput')
  const pairErrorEl = document.getElementById('remotePairError')
  const pairSubmitBtnEl = document.getElementById('remotePairSubmitBtn')
  const pairSavedHostsEl = document.getElementById('remotePairSavedHosts')
  const pairSavedHostsListEl = document.getElementById('remotePairSavedHostsList')

  const updateAddrDialogEl = document.getElementById('remoteUpdateAddrDialog')
  const updateAddrFormEl = document.getElementById('remoteUpdateAddrForm')
  const updateAddrCloseEl = document.getElementById('remoteUpdateAddrClose')
  const updateAddrInputEl = document.getElementById('remoteUpdateAddrInput')
  const updateAddrErrorEl = document.getElementById('remoteUpdateAddrError')
  const updateAddrCancelEl = document.getElementById('remoteUpdateAddrCancel')
  const updateAddrSubmitEl = document.getElementById('remoteUpdateAddrSubmit')

  const pwaDialogEl = document.getElementById('remotePwaDialog')
  const pwaCloseEl = document.getElementById('remotePwaClose')
  const pwaOkEl = document.getElementById('remotePwaOkBtn')
  const pwaTitleEl = document.getElementById('remotePwaTitle')
  const pwaIntroEl = document.getElementById('remotePwaIntro')
  const pwaStepsEl = document.getElementById('remotePwaSteps')
  const pwaNoteEl = document.getElementById('remotePwaNote')
  const pwaActionEl = document.getElementById('remotePwaActionBtn')

  const offlineBannerEl = document.getElementById('remoteOfflineBanner')
  const reconnectRetryEl = document.getElementById('remoteReconnectRetryBtn')
  const reconnectSwitchEl = document.getElementById('remoteReconnectSwitchBtn')
  const reconnectScanEl = document.getElementById('remoteReconnectScanBtn')
  const toastEl = document.getElementById('remoteToast')

  if (!chipEl || !dialogEl) return

  const state = {
    host: null,
    device: null,
    health: null,
    hosts: [],
    routes: [],
    activeHostId: lsGet(ACTIVE_HOST_STORAGE_KEY, ''),
    activeOrigin: '',
    activeToken: '',
    authenticated: !window.__DSHX_REMOTE_UNPAIRED__ && !isNativeApp(),
    probing: false,
    online: !window.__DSHX_REMOTE_UNPAIRED__ && !isNativeApp(),
    currentRtt: null,
    deferredInstallPrompt: null,
    reconnectTimer: null,
    reconnectAttempts: 0,
    sessionGen: 0,
    addHostMode: Boolean(window.__DSHX_REMOTE_ADD_HOST__),
    pairingInFlight: false,
    pendingPair: null,
    updatingAddrHost: null,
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

  // ===== 纯工具函数（URL / 主机归类 / 配对载荷解析 / 版本比较） =====

  function normalizeOrigin(raw) {
    const text = String(raw || '').trim()
    if (!text) return ''
    try {
      const parsed = new URL(text)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return ''
      return parsed.origin
    } catch {
      return ''
    }
  }

  function isCapacitorLocalOrigin(origin) {
    const norm = normalizeOrigin(origin)
    if (!norm) return false
    try {
      const parsed = new URL(norm)
      const h = parsed.hostname.toLowerCase()
      // Capacitor 原生容器内置源为 https://localhost（无端口）或 capacitor://localhost，绝不可混入远程主机链路
      return (h === 'localhost' && !parsed.port) || parsed.protocol === 'capacitor:'
    } catch {
      return false
    }
  }

  function isPrivateHost(hostname) {
    const h = String(hostname || '').replace(/^\[|\]$/g, '').toLowerCase()
    if (!h) return false
    if (h === 'localhost' || h === '::1' || /^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h)) return true
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true
    return h.endsWith('.local') || h.endsWith('.lan')
  }

  function isTailscaleHost(hostname) {
    const h = String(hostname || '').toLowerCase()
    if (h.endsWith('.ts.net')) return true
    const m = h.match(/^100\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/)
    if (!m) return false
    const b = Number(m[1])
    return b >= 64 && b <= 127
  }

  function isEphemeralTunnelHost(hostname) {
    return /\.trycloudflare\.com$/i.test(String(hostname || '').toLowerCase())
  }

  function classifyEndpoint(origin, explicitOrEndpoints = '') {
    if (explicitOrEndpoints === 'lan' || explicitOrEndpoints === 'tunnel' || explicitOrEndpoints === 'custom') {
      return explicitOrEndpoints
    }
    const norm = normalizeOrigin(origin)
    if (!norm) return 'custom'
    if (explicitOrEndpoints && typeof explicitOrEndpoints === 'object') {
      if (normalizeOrigin(explicitOrEndpoints.lan) === norm) return 'lan'
      if (normalizeOrigin(explicitOrEndpoints.tunnel) === norm) return 'tunnel'
      if (normalizeOrigin(explicitOrEndpoints.custom) === norm) return 'custom'
    }
    try {
      const parsed = new URL(norm)
      const h = parsed.hostname.toLowerCase()
      if (isPrivateHost(h)) return 'lan'
      if (isEphemeralTunnelHost(h)) return 'tunnel'
      if (isTailscaleHost(h)) return 'custom'
      return 'custom'
    } catch {
      return 'custom'
    }
  }

  function routeLabel(type) {
    if (type === 'lan') return tr('局域网')
    if (type === 'tunnel') return tr('公网隧道')
    return tr('自定义地址')
  }

  function getActiveOrigin() {
    if (isNativeApp()) {
      const fromSession = normalizeOrigin(getNativeBridge()?.getActiveSession?.()?.origin || '')
      const origin = normalizeOrigin(state.activeOrigin) || fromSession
      return origin && !isCapacitorLocalOrigin(origin) ? origin : ''
    }
    return normalizeOrigin(location.origin)
  }

  function hostContainsOrigin(host, origin) {
    const norm = normalizeOrigin(origin)
    if (!norm || !host) return false
    return (
      normalizeOrigin(host.activeEndpoint) === norm
      || normalizeOrigin(host.endpoints?.lan) === norm
      || normalizeOrigin(host.endpoints?.custom) === norm
      || normalizeOrigin(host.endpoints?.tunnel) === norm
    )
  }

  function parseHostsJson(rawJson) {
    if (!rawJson || typeof rawJson !== 'string') return []
    let arr
    try {
      arr = JSON.parse(rawJson)
    } catch {
      return []
    }
    if (!Array.isArray(arr)) return []
    const seen = new Set()
    const out = []
    for (const item of arr) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const cleanEp = (raw) => {
        const u = normalizeOrigin(raw)
        return u && !(isNativeApp() && isCapacitorLocalOrigin(u)) ? u : ''
      }
      const endpoints = {
        lan: cleanEp(item.endpoints?.lan),
        custom: cleanEp(item.endpoints?.custom),
        tunnel: cleanEp(item.endpoints?.tunnel),
      }
      const activeEndpoint = cleanEp(item.activeEndpoint)
      const hostId = String(item.hostId || activeEndpoint || endpoints.lan || endpoints.custom || endpoints.tunnel || '').trim()
      if (!hostId || seen.has(hostId)) continue
      seen.add(hostId)
      out.push({
        hostId,
        hostName: String(item.hostName || '').trim(),
        activeEndpoint: activeEndpoint || endpoints.lan || endpoints.custom || endpoints.tunnel || '',
        endpoints,
        updatedAt: Number(item.updatedAt) || Date.now(),
      })
    }
    return out
  }

  function buildHostFromFallback(fallbackHost) {
    if (!fallbackHost || typeof fallbackHost !== 'object') return null
    const hostId = String(fallbackHost.hostId || '').trim()
    const origins = (Array.isArray(fallbackHost.origins) ? fallbackHost.origins : [])
      .map(normalizeOrigin)
      .filter((u, idx, arr) => u && !isCapacitorLocalOrigin(u) && arr.indexOf(u) === idx)
    if (!hostId || !origins.length) return null
    const endpoints = { lan: '', custom: '', tunnel: '' }
    for (const origin of origins) {
      const type = classifyEndpoint(origin)
      if (!endpoints[type]) endpoints[type] = origin
      else if (!endpoints.custom) endpoints.custom = origin
    }
    return {
      hostId,
      hostName: String(fallbackHost.hostName || '').trim(),
      activeEndpoint: origins[0],
      endpoints,
      updatedAt: Date.now(),
    }
  }

  function loadSavedHosts() {
    return parseHostsJson(lsGet(HOSTS_STORAGE_KEY, '[]'))
  }

  function syncNativeAppState(patch) {
    const native = getNativeBridge()
    if (!native || typeof native.saveAppState !== 'function') return
    void native.saveAppState(patch).catch(() => {})
  }

  function saveHosts(hosts) {
    state.hosts = Array.isArray(hosts) ? hosts.slice(0, 16) : []
    const json = JSON.stringify(state.hosts)
    lsSet(HOSTS_STORAGE_KEY, json)
    syncNativeAppState({ hostsJson: json })
  }

  function saveActiveHostId(hostId) {
    state.activeHostId = String(hostId || '').trim()
    lsSet(ACTIVE_HOST_STORAGE_KEY, state.activeHostId)
    syncNativeAppState({ activeHostId: state.activeHostId })
  }

  function getOrCreateDeviceKey() {
    let key = lsGet(DEVICE_KEY_STORAGE_KEY, '').trim()
    if (key) return key
    try {
      const bytes = new Uint8Array(12)
      crypto.getRandomValues(bytes)
      key = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
    } catch {
      key = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
    }
    lsSet(DEVICE_KEY_STORAGE_KEY, key)
    return key
  }

  function detectDefaultDeviceName() {
    if (isNativeApp()) return 'DSH-X Android'
    const ua = String(navigator.userAgent || '')
    if (/iPhone/i.test(ua)) return 'iPhone'
    if (/iPad/i.test(ua)) return 'iPad'
    if (/Android/i.test(ua)) return 'Android'
    return 'DSH-X Web'
  }

  function getCurrentHostRecord() {
    const activeId = String(state.host?.hostId || state.activeHostId || '').trim()
    if (activeId) {
      const byId = state.hosts.find((h) => h && h.hostId === activeId)
      if (byId) return byId
    }
    const curOrigin = getActiveOrigin()
    if (curOrigin) {
      const byOrigin = state.hosts.find((h) => hostContainsOrigin(h, curOrigin))
      if (byOrigin) return byOrigin
    }
    return state.hosts[0] || null
  }

  function upsertHostRecord(hostInfo, explicitOrigin = '') {
    const cleanEp = (raw) => {
      const u = normalizeOrigin(raw)
      return u && !(isNativeApp() && isCapacitorLocalOrigin(u)) ? u : ''
    }
    const curOrigin = cleanEp(explicitOrigin) || getActiveOrigin()
    const hostId = String(hostInfo?.hostId || curOrigin).trim()
    const hostName = String(hostInfo?.hostName || '').trim()
    const eps = hostInfo?.endpoints || {}
    const nextEndpoints = {
      lan: cleanEp(eps.lan),
      custom: cleanEp(eps.custom),
      tunnel: cleanEp(eps.tunnel),
    }
    const list = loadSavedHosts()
    const idx = list.findIndex((item) =>
      (hostId && item.hostId === hostId)
      || (curOrigin && hostContainsOrigin(item, curOrigin)),
    )
    const prev = idx >= 0 ? list[idx] : {}
    const mergedEndpoints = {
      lan: nextEndpoints.lan || cleanEp(prev.endpoints?.lan),
      custom: nextEndpoints.custom || cleanEp(prev.endpoints?.custom),
      tunnel: nextEndpoints.tunnel || cleanEp(prev.endpoints?.tunnel),
    }
    if (curOrigin) {
      const curType = classifyEndpoint(curOrigin, mergedEndpoints)
      if (!mergedEndpoints[curType]) mergedEndpoints[curType] = curOrigin
    }
    const fallbackName = (() => {
      try { return curOrigin ? new URL(curOrigin).hostname : 'DSH-X' } catch { return 'DSH-X' }
    })()
    const merged = {
      hostId: hostId || prev.hostId || curOrigin,
      hostName: hostName || prev.hostName || fallbackName,
      activeEndpoint: curOrigin || cleanEp(prev.activeEndpoint) || mergedEndpoints.lan || mergedEndpoints.custom || mergedEndpoints.tunnel || '',
      endpoints: mergedEndpoints,
      updatedAt: Date.now(),
    }
    if (idx >= 0) list[idx] = merged
    else list.unshift(merged)
    saveHosts(list)
    return merged
  }

  function decodeBase64UrlJson(input) {
    if (!input || typeof input !== 'string') return null
    const trimmed = input.trim()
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

  function parsePairingParams(hashParams, searchParams, fallbackOrigin = '') {
    const getParam = (key) => hashParams.get(key) ?? searchParams.get(key)
    const rawPair = getParam('pair') || getParam('code')
    if (!rawPair) return null
    const result = {
      code: '',
      hostId: String(getParam('hostId') || '').trim(),
      hostName: String(getParam('hostName') || getParam('host') || '').trim(),
      deviceName: String(getParam('name') || '').trim(),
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
      result.hostId = String(decoded.hostId || decoded.id || result.hostId || '').trim()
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
      result.code = String(rawPair).trim()
    }
    return result.code ? result : null
  }

  function parsePairingText(rawText) {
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

  function parseQuickEndpointUpdate(rawText) {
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
        const srvType = classifyEndpoint(parsedPair.serverUrl, endpoints)
        if (!endpoints[srvType]) endpoints[srvType] = parsedPair.serverUrl
      }
    }
    const type = classifyEndpoint(origin, endpoints)
    endpoints[type] = origin
    return { origin, type, endpoints, hostId, hostName }
  }

  function stripUrlParams(keys) {
    try {
      const cleanUrl = new URL(window.location.href)
      const hashParams = new URLSearchParams(String(cleanUrl.hash || '').replace(/^#/, ''))
      let stripped = false
      for (const key of keys) {
        if (cleanUrl.searchParams.has(key)) {
          cleanUrl.searchParams.delete(key)
          stripped = true
        }
        if (hashParams.has(key)) {
          hashParams.delete(key)
          stripped = true
        }
      }
      if (stripped && typeof history.replaceState === 'function') {
        const restHash = hashParams.toString()
        cleanUrl.hash = restHash ? `#${restHash}` : ''
        history.replaceState(null, '', cleanUrl.pathname + cleanUrl.search + cleanUrl.hash)
      }
    } catch {
      // 忽略地址清理异常
    }
  }

  function parseUrlPairingAndStrip() {
    try {
      const curUrl = new URL(window.location.href)
      const hashParams = new URLSearchParams(String(curUrl.hash || '').replace(/^#/, ''))
      const searchParams = new URLSearchParams(curUrl.search)
      const parsed = parsePairingParams(hashParams, searchParams, isNativeApp() ? '' : curUrl.origin)
      if (parsed) {
        stripUrlParams(['pair', 'code', 'name', 'host', 'hostId', 'hostName', 'lan', 'tunnel', 'custom', 'server'])
      }
      return parsed
    } catch {
      return null
    }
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

  function isGenuineDshxUnauthorized(status, data) {
    if (Number(status) !== 401) return false
    if (!data || typeof data !== 'object' || Array.isArray(data)) return false
    return data.ok === false || (typeof data.error === 'string' && data.error.trim().length > 0)
  }

  function clearMobileApiCache() {
    try {
      if ('serviceWorker' in navigator && navigator.serviceWorker.controller) {
        navigator.serviceWorker.controller.postMessage({ type: 'CLEAR_API_CACHE' })
      }
    } catch { /* 忽略 */ }
  }

  function showToast(msg, { error = false, duration = 2600 } = {}) {
    if (!toastEl || !msg) return
    if (state.toastTimer) clearTimeout(state.toastTimer)
    toastEl.textContent = String(msg)
    toastEl.classList.toggle('is-error', Boolean(error))
    toastEl.hidden = false
    state.toastTimer = setTimeout(() => {
      toastEl.hidden = true
      state.toastTimer = null
    }, duration)
  }

  function openModal(el) {
    if (!el) return
    if (typeof globalThis.showDialog === 'function') void globalThis.showDialog(el)
    else el.hidden = false
  }

  function closeModal(el) {
    if (!el) return
    if (typeof globalThis.hideDialog === 'function') void globalThis.hideDialog(el)
    else el.hidden = true
  }

  // ===== 外观主题与 Android 状态栏同步 =====

  function getCurrentThemeColors() {
    const root = document.documentElement
    const dark = root.dataset.colorScheme === 'dark'
    const preset = String(root.dataset.themePreset || 'ocean').toLowerCase()
    const palette = THEME_PALETTES[preset] || THEME_PALETTES.ocean
    return { dark, preset, ...(dark ? palette.dark : palette.light) }
  }

  function syncStatusBarTheme() {
    const info = getCurrentThemeColors()
    let meta = document.querySelector('meta[name="theme-color"]')
    if (!meta && document.head) {
      meta = document.createElement('meta')
      meta.name = 'theme-color'
      document.head.appendChild(meta)
    }
    if (meta) meta.setAttribute('content', info.bg)
    getNativeBridge()?.setStatusBarTheme?.(info.dark, info.bg)
  }

  function persistNativeAppearance() {
    if (!isNativeApp()) return
    const root = document.documentElement
    syncNativeAppState({
      appearanceJson: JSON.stringify({
        theme: root.dataset.theme || 'system',
        themePreset: root.dataset.themePreset || 'ocean',
        fontPreset: root.dataset.fontPreset || 'system',
        fontScale: root.dataset.fontScale || 'default',
      }),
    })
  }

  function adoptAppearance(appearance) {
    if (!appearance || typeof appearance !== 'object') return
    if (appearance.theme) {
      const mode = appearance.theme === 'auto' ? 'system' : appearance.theme
      if (typeof window.setLauncherTheme === 'function') window.setLauncherTheme(mode)
    }
    if (appearance.themePreset && typeof window.setLauncherThemePreset === 'function') {
      window.setLauncherThemePreset(appearance.themePreset)
    }
    if (appearance.fontPreset && typeof window.setLauncherFontPreset === 'function') {
      window.setLauncherFontPreset(appearance.fontPreset)
    }
    if (appearance.fontScale && typeof window.setLauncherFontScale === 'function') {
      window.setLauncherFontScale(appearance.fontScale)
    }
    syncStatusBarTheme()
    persistNativeAppearance()
  }

  if (typeof MutationObserver === 'function') {
    const themeObserver = new MutationObserver(() => {
      syncStatusBarTheme()
      persistNativeAppearance()
    })
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-color-scheme', 'data-theme', 'data-theme-preset', 'data-font-preset', 'data-font-scale'],
    })
  }

  // ===== 统一 HTTP 客户端（浏览器同源 Cookie / 原生 App Bearer Token） =====

  async function gatewayFetch(path, { method = 'GET', body, origin, token, timeoutMs = 8000 } = {}) {
    const native = getNativeBridge()
    const targetOrigin = normalizeOrigin(origin || getActiveOrigin())
    if (native) {
      if (!targetOrigin || isCapacitorLocalOrigin(targetOrigin)) {
        const err = new Error(tr('请先扫码或填写主机服务器地址'))
        err.status = 0
        throw err
      }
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
      const sameOrigin = !targetOrigin || targetOrigin === normalizeOrigin(location.origin)
      const url = sameOrigin ? path : `${targetOrigin}${path}`
      const res = await fetch(url, {
        method,
        credentials: sameOrigin ? 'same-origin' : 'omit',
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

  // ===== 多链路构建、并发测速与快速容灾选路 =====

  function buildCandidateRoutes(hostRecord = null, preferredOrigin = '') {
    const host = hostRecord || state.host || getCurrentHostRecord()
    const curOrigin = normalizeOrigin(preferredOrigin) || getActiveOrigin() || normalizeOrigin(host?.activeEndpoint || '')
    const eps = host?.endpoints || {}
    const seen = new Set()
    const out = []
    const push = (rawUrl, explicitType = '') => {
      const url = normalizeOrigin(rawUrl)
      if (!url || seen.has(url)) return
      if (isNativeApp() && isCapacitorLocalOrigin(url)) return
      seen.add(url)
      out.push({
        url,
        type: classifyEndpoint(url, explicitType || eps),
        isCurrent: Boolean(curOrigin && url === curOrigin),
        status: 'pending',
        rttMs: null,
        data: null,
      })
    }
    if (curOrigin) push(curOrigin)
    push(eps.lan, 'lan')
    push(eps.custom, 'custom')
    push(eps.tunnel, 'tunnel')
    return out
  }

  function isMixedContentBlocked(targetOrigin) {
    return !isNativeApp() && location.protocol === 'https:' && String(targetOrigin || '').startsWith('http://')
  }

  async function probeRoute(route, expectedHostId = '') {
    if (!route?.url) return { ...route, status: 'offline', rttMs: null, data: null }
    if (isNativeApp() && isCapacitorLocalOrigin(route.url)) {
      return { ...route, status: 'offline', rttMs: null, data: null }
    }
    const native = getNativeBridge()
    const isLan = (() => {
      try { return isPrivateHost(new URL(route.url).hostname) } catch { return false }
    })()
    const timeoutMs = isLan ? PROBE_LAN_TIMEOUT_MS : PROBE_REMOTE_TIMEOUT_MS
    const checkHostId = String(expectedHostId || state.host?.hostId || '').trim()
    const shouldCheckHostId = Boolean(checkHostId && !/^https?:\/\//i.test(checkHostId))

    if (native) {
      try {
        const res = await native.probeHealth(route.url, timeoutMs)
        if (!res || !res.ok) return { ...route, status: 'offline', rttMs: null, data: null }
        if (shouldCheckHostId && res.data?.hostId && res.data.hostId !== checkHostId) {
          return { ...route, status: 'mismatch', rttMs: null, data: res.data }
        }
        return { ...route, status: 'ok', rttMs: Math.max(1, Number(res.rttMs) || 1), data: res.data || null }
      } catch {
        return { ...route, status: 'offline', rttMs: null, data: null }
      }
    }

    if (!route.isCurrent && isMixedContentBlocked(route.url)) {
      return { ...route, status: 'mixed-content', rttMs: null, data: null }
    }
    const started = performance.now()
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    const timer = controller ? setTimeout(() => controller.abort(), Math.max(timeoutMs, 3500)) : null
    try {
      const res = await fetch(`${route.url}/_dshx/api/health`, {
        method: 'GET',
        cache: 'no-store',
        mode: route.isCurrent ? 'same-origin' : 'cors',
        credentials: 'omit',
        ...(controller ? { signal: controller.signal } : {}),
      })
      const rttMs = Math.max(1, Math.round(performance.now() - started))
      if (!res.ok) return { ...route, status: 'offline', rttMs: null, data: null }
      const data = await res.json().catch(() => null)
      if (!data || data.ok !== true) return { ...route, status: 'offline', rttMs: null, data: null }
      if (shouldCheckHostId && data.hostId && data.hostId !== checkHostId) {
        return { ...route, status: 'mismatch', rttMs: null, data }
      }
      return { ...route, status: 'ok', rttMs, data }
    } catch {
      return { ...route, status: 'offline', rttMs: null, data: null }
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  /** 并发竞速探测多条候选链路：局域网命中立刻返回，公网先命中时给局域网留 350ms 窗口，绝不苦等死链路超时。 */
  async function raceRouteProbes(routes, expectedHostId = '', { onUpdate } = {}) {
    if (!routes.length) return { winner: null, results: [] }
    if (routes.length === 1) {
      const one = await probeRoute(routes[0], expectedHostId)
      return { winner: one.status === 'ok' ? one : null, results: [one] }
    }
    const results = routes.map((route) => ({ ...route, status: 'pending', rttMs: null, data: null }))
    const hasLanCandidate = routes.some((route) => route.type === 'lan')
    let remaining = routes.length
    let remainingLan = routes.filter((route) => route.type === 'lan').length
    let settled = false
    let graceTimer = null

    const pickWinner = () => {
      const ok = results.filter((r) => r.status === 'ok' && Number.isFinite(r.rttMs))
      if (!ok.length) return null
      const lanOk = ok.filter((r) => r.type === 'lan').sort((a, b) => a.rttMs - b.rttMs)
      if (lanOk.length) return lanOk[0]
      return ok.sort((a, b) => a.rttMs - b.rttMs)[0]
    }

    return new Promise((resolve) => {
      const finish = (winner) => {
        if (settled) return
        settled = true
        if (graceTimer) {
          clearTimeout(graceTimer)
          graceTimer = null
        }
        resolve({ winner, results: results.slice() })
      }

      routes.forEach((route, idx) => {
        void probeRoute(route, expectedHostId).then((res) => {
          results[idx] = res
          remaining -= 1
          if (route.type === 'lan') remainingLan -= 1
          if (typeof onUpdate === 'function') {
            try { onUpdate(results.slice()) } catch { /* 忽略进度回调异常 */ }
          }
          if (settled) return
          if (res.status === 'ok') {
            if (res.type === 'lan' || !hasLanCandidate || remainingLan <= 0) {
              finish(pickWinner() || res)
              return
            }
            if (!graceTimer) {
              graceTimer = setTimeout(() => {
                finish(pickWinner() || res)
              }, 350)
            }
            return
          }
          if (remainingLan <= 0 && graceTimer) {
            finish(pickWinner())
            return
          }
          if (remaining <= 0) {
            finish(pickWinner())
          }
        })
      })
    })
  }

  async function resolveFastestOriginForPairing(candidates, endpoints, expectedHostId) {
    const clean = candidates
      .map(normalizeOrigin)
      .filter((u, idx, arr) => u && !(isNativeApp() && isCapacitorLocalOrigin(u)) && arr.indexOf(u) === idx)
    if (!clean.length) return ''
    if (clean.length === 1) return clean[0]
    const routes = clean.map((url) => ({
      url,
      type: classifyEndpoint(url, endpoints),
      isCurrent: false,
      status: 'pending',
      rttMs: null,
    }))
    return new Promise((resolve) => {
      let settled = false
      const finish = (url) => {
        if (settled) return
        settled = true
        resolve(url)
      }
      Promise.all(routes.map(async (route) => {
        const res = await probeRoute(route, expectedHostId)
        if (res.status === 'ok' && res.url) finish(res.url)
        return res
      })).then((all) => {
        const ok = all.filter((r) => r.status === 'ok').sort((a, b) => a.rttMs - b.rttMs)
        finish(ok[0]?.url || clean[0])
      }).catch(() => finish(clean[0]))
    })
  }

  // ===== PWA 安装引导 =====

  function syncInstallButtons() {
    const showInstall = !isStandalonePwa()
    if (headerInstallEl) headerInstallEl.hidden = !showInstall
    if (installPwaEl) installPwaEl.hidden = !showInstall
  }

  function findStableHttpsUrl() {
    const eps = state.host?.endpoints || getCurrentHostRecord()?.endpoints || {}
    for (const raw of [eps.custom, eps.tunnel]) {
      const clean = normalizeOrigin(raw)
      if (clean && clean.startsWith('https://') && !clean.includes('.trycloudflare.com')) {
        return clean
      }
    }
    return ''
  }

  function closePwaDialog() {
    closeModal(pwaDialogEl)
  }

  function openPwaGuideDialog() {
    if (!pwaDialogEl) return
    const ua = String(navigator.userAgent || '')
    const isIos = /iPhone|iPad|iPod/i.test(ua) || (/Macintosh/i.test(ua) && navigator.maxTouchPoints > 1)
    const isAndroid = /Android/i.test(ua)
    const isHttps = location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1'
    const isTempTunnel = location.hostname.toLowerCase().endsWith('.trycloudflare.com')
    const stableHttps = findStableHttpsUrl()

    const title = tr('安装 DSH-X 应用')
    let intro = tr('安装后可像原生应用一样从桌面或主屏幕一键启动，全屏独立运行。')
    let steps = []
    let note = ''
    let actionLabel = ''
    let actionHandler = null

    if (!isHttps) {
      intro = tr('浏览器要求在 HTTPS 加密地址下才能安装为应用（当前为 HTTP 局域网地址）。')
      steps = [
        tr('在主机端「远程 → 远程访问」配置固定公网域名或启用公网隧道'),
        tr('使用 HTTPS 地址打开本页后再点击「安装应用」即可一键安装'),
      ]
      if (stableHttps) {
        actionLabel = tr('前往 HTTPS 地址')
        actionHandler = () => { void navigateToHostRoute(stableHttps, pwaActionEl) }
      }
    } else if (isIos) {
      intro = tr('在 Safari 中将本页添加到主屏幕，即可像独立 App 一样全屏运行：')
      steps = [
        tr('点击浏览器底部的「分享」按钮（方框加向上箭头）'),
        tr('在弹出菜单中向下滑动，选择「添加到主屏幕」'),
        tr('点击右上角「添加」，即可在主屏幕看到圆角 DSH-X 图标'),
      ]
    } else if (isAndroid) {
      intro = tr('在手机浏览器菜单中可一键安装为独立应用：')
      steps = [
        tr('点击浏览器右上角菜单（⋮）'),
        tr('选择「安装应用」或「添加到主屏幕」'),
        tr('确认安装后即可从桌面图标直接打开'),
      ]
    } else {
      intro = tr('在 Chrome / Edge 桌面浏览器中可直接安装为独立桌面应用窗口：')
      steps = [
        tr('点击浏览器地址栏最右侧的「安装」图标（或右上角菜单 → 应用 → 将此站点安装为应用）'),
        tr('确认安装后，系统会自动在桌面与开始菜单生成圆角 DSH-X 图标'),
      ]
    }

    if (isTempTunnel) {
      note = tr('提示：当前使用的是随机临时隧道域名，宿主机重启后地址会变化；若想长期固定使用，建议在主机端绑定自定义公网域名后再安装。')
      if (stableHttps && !actionHandler) {
        actionLabel = tr('切换到固定域名')
        actionHandler = () => { void navigateToHostRoute(stableHttps, pwaActionEl) }
      }
    }

    if (pwaTitleEl) pwaTitleEl.textContent = title
    if (pwaIntroEl) pwaIntroEl.textContent = intro
    if (pwaStepsEl) pwaStepsEl.innerHTML = steps.map((step) => `<li>${esc(step)}</li>`).join('')
    if (pwaNoteEl) {
      pwaNoteEl.textContent = note
      pwaNoteEl.hidden = !note
    }
    if (pwaActionEl) {
      if (actionLabel && actionHandler) {
        pwaActionEl.textContent = actionLabel
        pwaActionEl.hidden = false
        pwaActionEl.onclick = actionHandler
      } else {
        pwaActionEl.hidden = true
        pwaActionEl.onclick = null
      }
    }
    openModal(pwaDialogEl)
  }

  async function triggerPwaInstall() {
    if (isStandalonePwa()) return
    const promptEvent = state.deferredInstallPrompt
    if (promptEvent) {
      try {
        await promptEvent.prompt()
        const choice = await promptEvent.userChoice
        if (choice?.outcome === 'accepted') {
          state.deferredInstallPrompt = null
          syncInstallButtons()
          return
        }
      } catch {
        // 回落到引导弹窗
      } finally {
        state.deferredInstallPrompt = null
        syncInstallButtons()
      }
      return
    }
    openPwaGuideDialog()
  }

  // ===== 切换链路 / 切换主机 =====

  async function navigateToHostRoute(targetOrigin, triggerBtn = null) {
    const clean = normalizeOrigin(targetOrigin)
    if (!clean) return
    if (isNativeApp()) {
      const host = getCurrentHostRecord()
      if (!host) return
      const prevText = triggerBtn ? triggerBtn.textContent : ''
      if (triggerBtn) {
        triggerBtn.disabled = true
        triggerBtn.textContent = tr('切换中…')
      }
      try {
        await connectNativeHost(host, { preferredOrigin: clean, silent: false })
        showToast(tr('已切换访问链路'))
      } finally {
        if (triggerBtn) {
          triggerBtn.disabled = false
          triggerBtn.textContent = prevText
        }
      }
      return
    }
    if (clean === normalizeOrigin(location.origin)) {
      location.href = `${clean}/_dshx/app/`
      return
    }
    const prevText = triggerBtn ? triggerBtn.textContent : ''
    if (triggerBtn) {
      triggerBtn.disabled = true
      triggerBtn.textContent = tr('切换中…')
    }
    let ticket = ''
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    const timer = controller ? setTimeout(() => controller.abort(), 3000) : null
    try {
      const res = await fetch('/_dshx/api/session/handoff', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ targetOrigin: clean }),
        ...(controller ? { signal: controller.signal } : {}),
      })
      if (res.ok) {
        const data = await res.json().catch(() => null)
        if (data?.ok && typeof data.ticket === 'string' && data.ticket) {
          ticket = data.ticket
        }
      }
    } catch {
      // 兼容旧版宿主机或网络抖动：拿不到交接票据时仍回落直接跳转
    } finally {
      if (timer) clearTimeout(timer)
      if (triggerBtn) {
        triggerBtn.disabled = false
        triggerBtn.textContent = prevText
      }
    }
    location.href = ticket
      ? `${clean}/_dshx/app/#handoff=${encodeURIComponent(ticket)}`
      : `${clean}/_dshx/app/`
  }

  async function switchToSavedHost(host) {
    if (!host) return
    const targetEp = normalizeOrigin(host.activeEndpoint || host.endpoints?.lan || host.endpoints?.custom || host.endpoints?.tunnel)
    if (isNativeApp()) {
      const native = getNativeBridge()
      void native?.clearRetainedWebView?.()
      window.dshxCloseEventSource?.()
      closeHostDialog()
      closePairDialog()
      await connectNativeHost(host, { preferredOrigin: targetEp })
      return
    }
    if (targetEp) {
      location.href = `${targetEp}/_dshx/app/`
    }
  }

  // ===== 原生专属：通知 / Android 16 实况胶囊 / 保活 / APK 自更新 =====

  async function syncNativeNotificationsForHost(host, { enabled, liveUpdatesEnabled } = {}) {
    const native = getNativeBridge()
    if (!native || !host) return null
    // 未显式指定开关时先从原生层读取真实状态，避免冷启动时默认值误关后台通知服务
    let cur = state.notifyState
    if (enabled === undefined || liveUpdatesEnabled === undefined) {
      cur = await native.getNotificationState().catch(() => state.notifyState)
      state.notifyState = { ...state.notifyState, ...(cur || {}) }
    }
    const nextEnabled = enabled !== undefined ? Boolean(enabled) : Boolean(cur?.enabled)
    const nextLive = liveUpdatesEnabled !== undefined
      ? Boolean(liveUpdatesEnabled)
      : cur?.liveUpdatesEnabled !== false
    const origins = buildCandidateRoutes(host)
      .map((r) => r.url)
      .filter((u) => u && !isCapacitorLocalOrigin(u))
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

  async function refreshNativeSettingsUI() {
    const native = getNativeBridge()
    if (nativeSectionEl) nativeSectionEl.hidden = !native
    if (hostLanBtnEl) hostLanBtnEl.hidden = !native
    if (!native) return
    const [notifyState, bgState, appInfo] = await Promise.all([
      native.getNotificationState().catch(() => state.notifyState),
      native.getBackgroundState().catch(() => state.bgState),
      native.getAppInfo().catch(() => state.appInfo),
    ])
    state.notifyState = { ...state.notifyState, ...(notifyState || {}) }
    state.bgState = { ...state.bgState, ...(bgState || {}) }
    state.appInfo = { ...state.appInfo, ...(appInfo || {}) }

    if (notifyToggleEl) notifyToggleEl.checked = Boolean(state.notifyState.enabled)
    if (liveUpdatesToggleEl) {
      liveUpdatesToggleEl.checked = state.notifyState.liveUpdatesEnabled !== false
      liveUpdatesToggleEl.disabled = !state.notifyState.enabled
    }
    if (liveUpdatesDescEl) {
      if (state.notifyState.liveUpdatesSupported) {
        liveUpdatesDescEl.textContent = state.notifyState.canPostPromotedNotifications
          ? tr('系统实况胶囊已授权：在状态栏胶囊与锁屏展示 AI 运行计时、待审批与完成进度')
          : tr('需开启系统「实况通知」权限，才能在 Android 16 灵动岛/状态栏胶囊展示进度')
      } else {
        const verLabel = state.notifyState.androidRelease
          ? `Android ${state.notifyState.androidRelease}`
          : (state.notifyState.sdkInt ? `API ${state.notifyState.sdkInt}` : '')
        liveUpdatesDescEl.textContent = verLabel
          ? tr('当前系统（{ver}）低于 Android 16，自动降级为置顶实时计时与进度通知', { ver: verLabel })
          : tr('当前系统低于 Android 16，自动降级为置顶实时计时与进度通知')
      }
    }
    if (liveUpdatesPermBtnEl) {
      liveUpdatesPermBtnEl.hidden = !state.notifyState.liveUpdatesSupported
    }
    if (liveUpdatesTestBtnEl) {
      liveUpdatesTestBtnEl.disabled = !state.authenticated
    }

    const ignoring = Boolean(state.bgState.ignoringBatteryOptimizations)
    if (bgDescEl) {
      bgDescEl.textContent = ignoring
        ? tr('已加入系统电池白名单，锁屏后可稳定接收通知')
        : tr('允许应用在锁屏后保持通知连接，不被系统省电策略清理')
    }
    if (bgPermBtnEl) bgPermBtnEl.hidden = ignoring

    if (appVerDescEl) {
      const curVer = String(state.appInfo.versionName || '').replace(/^v/i, '')
      if (state.latestApkRelease?.version) {
        appVerDescEl.textContent = `v${curVer || '—'} → v${state.latestApkRelease.version}`
      } else {
        appVerDescEl.textContent = curVer ? `v${curVer}` : 'DSH-X Android'
      }
    }
    if (appInstallBtnEl) {
      appInstallBtnEl.hidden = !state.latestApkRelease?.apkUrl
    }
  }

  async function checkNativeApkUpdate({ silent = false } = {}) {
    const native = getNativeBridge()
    if (!native) return
    if (!silent && appCheckBtnEl) {
      appCheckBtnEl.disabled = true
      appCheckBtnEl.textContent = tr('检查中…')
    }
    try {
      const info = await native.getAppInfo().catch(() => state.appInfo)
      state.appInfo = { ...state.appInfo, ...(info || {}) }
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
          if (appVerDescEl) appVerDescEl.textContent = `v${current || '—'} → v${tagVer}`
          if (appInstallBtnEl) appInstallBtnEl.hidden = false
          if (!silent) showToast(tr('发现新版本 v{ver}', { ver: tagVer }))
          return
        }
        break
      }
      state.latestApkRelease = null
      if (appInstallBtnEl) appInstallBtnEl.hidden = true
      if (!silent) showToast(tr('当前已是最新版本'))
    } catch {
      if (!silent) showToast(tr('无法连接到更新源，请稍后重试'), { error: true })
    } finally {
      if (!silent && appCheckBtnEl) {
        appCheckBtnEl.disabled = false
        appCheckBtnEl.textContent = tr('检查更新')
      }
    }
  }

  async function installNativeApkUpdate() {
    const native = getNativeBridge()
    const rel = state.latestApkRelease
    if (!native || !rel?.apkUrl) return
    if (appInstallBtnEl) appInstallBtnEl.disabled = true
    if (appProgressEl) {
      appProgressEl.hidden = false
      appProgressEl.textContent = tr('正在下载…')
    }
    const off = native.onApkDownloadProgress((ev) => {
      if (!appProgressEl) return
      if (ev?.phase === 'verifying') {
        appProgressEl.textContent = tr('校验中…')
        return
      }
      const pct = Number(ev?.percent)
      appProgressEl.textContent = Number.isFinite(pct) && pct >= 0
        ? tr('下载中 {pct}%', { pct: Math.max(0, Math.min(100, Math.round(pct))) })
        : tr('正在下载…')
    })
    try {
      let expectedSha256 = ''
      if (rel.shaUrl) {
        try {
          let shaRes = null
          if (typeof native.fetchText === 'function') {
            shaRes = await native.fetchText(rel.shaUrl, 8000)
          } else {
            const parsedSha = new URL(rel.shaUrl)
            shaRes = await native.request(parsedSha.origin, parsedSha.pathname + parsedSha.search, {
              method: 'GET',
              timeoutMs: 8000,
            })
          }
          const rawText = String(shaRes?.text || (typeof shaRes?.data === 'string' ? shaRes.data : '') || '')
          const match = rawText.match(/[0-9a-f]{64}/i)
          if (match) expectedSha256 = match[0].toLowerCase()
        } catch {
          // SHA256 文件拉取失败时退回无预设校验
        }
      }
      const res = await native.downloadAndInstallApk({ url: rel.apkUrl, expectedSha256 })
      if (res?.needsPermission) {
        showToast(tr('请在系统设置中允许“安装未知应用”，返回后再点一次即可安装'), { duration: 4200 })
      }
    } catch (err) {
      showToast(err?.message || tr('下载更新失败，请稍后重试'), { error: true })
    } finally {
      off()
      if (appInstallBtnEl) appInstallBtnEl.disabled = false
      if (appProgressEl) appProgressEl.hidden = true
    }
  }

  // ===== 局域网 UDP 自动发现 =====

  async function runLanDiscovery({ forPair = false } = {}) {
    const native = getNativeBridge()
    if (!native || typeof native.discoverLanHosts !== 'function') return
    const btn = forPair ? pairLanBtnEl : hostLanBtnEl
    const prev = btn ? btn.textContent : ''
    if (btn) {
      btn.disabled = true
      btn.textContent = tr('扫描中…')
    }
    try {
      const host = getCurrentHostRecord()
      const res = await native.discoverLanHosts({
        hostId: forPair ? '' : (host?.hostId || ''),
        timeoutMs: 1100,
      })
      const items = Array.isArray(res?.hosts) ? res.hosts : []
      if (!items.length) {
        showToast(tr('未在当前局域网发现主机'))
        return
      }
      if (forPair && pairLanChipsEl) {
        pairLanChipsEl.innerHTML = items.map((item) =>
          `<button type="button" class="ghost remote-shell-btn remote-lan-chip" data-lan-url="${esc(item.lanUrl)}">${esc(item.hostName || 'DSH-X')} (${esc(item.lanUrl)})</button>`,
        ).join('')
        pairLanChipsEl.hidden = false
        pairLanChipsEl.querySelectorAll('[data-lan-url]').forEach((chip) => {
          chip.onclick = () => {
            if (pairServerInputEl) pairServerInputEl.value = chip.dataset.lanUrl || ''
          }
        })
        if (pairServerInputEl && !pairServerInputEl.value.trim()) {
          pairServerInputEl.value = items[0].lanUrl
        }
      } else if (host) {
        const matched = items.find((i) => i.hostId === host.hostId) || items[0]
        if (matched?.lanUrl) {
          const merged = upsertHostRecord({
            hostId: host.hostId,
            hostName: matched.hostName || host.hostName,
            endpoints: { ...host.endpoints, lan: matched.lanUrl },
          }, matched.lanUrl)
          showToast(tr('已发现局域网地址并自动切换'))
          await connectNativeHost(merged, { preferredOrigin: matched.lanUrl })
        }
      }
    } finally {
      if (btn) {
        btn.disabled = false
        btn.textContent = prev || tr('局域网发现')
      }
    }
  }

  // ===== 免重扫更新主机地址弹窗 =====

  function openUpdateAddrDialog(host) {
    if (!updateAddrDialogEl || !host) return
    state.updatingAddrHost = host
    if (updateAddrInputEl) {
      updateAddrInputEl.value = host.activeEndpoint || host.endpoints?.tunnel || host.endpoints?.lan || ''
    }
    if (updateAddrErrorEl) {
      updateAddrErrorEl.hidden = true
      updateAddrErrorEl.textContent = ''
    }
    openModal(updateAddrDialogEl)
    setTimeout(() => updateAddrInputEl?.focus(), 60)
  }

  function closeUpdateAddrDialog() {
    state.updatingAddrHost = null
    closeModal(updateAddrDialogEl)
  }

  async function submitUpdateAddrForm() {
    const host = state.updatingAddrHost
    if (!host || !updateAddrInputEl) return
    const raw = updateAddrInputEl.value.trim()
    const parsed = parseQuickEndpointUpdate(raw)
    if (!parsed?.origin) {
      if (updateAddrErrorEl) {
        updateAddrErrorEl.textContent = tr('请输入有效的主机地址（http:// 或 https://）')
        updateAddrErrorEl.hidden = false
      }
      return
    }
    if (updateAddrErrorEl) updateAddrErrorEl.hidden = true
    const prevText = updateAddrSubmitEl ? updateAddrSubmitEl.textContent : ''
    if (updateAddrSubmitEl) {
      updateAddrSubmitEl.disabled = true
      updateAddrSubmitEl.textContent = tr('校验中…')
    }
    try {
      const skipProbe = !isNativeApp() && isMixedContentBlocked(parsed.origin)
      if (!skipProbe) {
        const res = await probeRoute(
          { url: parsed.origin, type: parsed.type, isCurrent: parsed.origin === getActiveOrigin() },
          host.hostId,
        )
        if (res.status === 'mismatch') {
          if (updateAddrErrorEl) {
            updateAddrErrorEl.textContent = tr('地址属于另一台主机（{host}），已取消更新', {
              host: res.data?.hostName || res.data?.hostId || parsed.origin,
            })
            updateAddrErrorEl.hidden = false
          }
          return
        }
        if (res.status !== 'ok') {
          if (updateAddrErrorEl) {
            updateAddrErrorEl.textContent = tr('无法连接到 {url}，请确认地址正确且电脑端已启动', { url: parsed.origin })
            updateAddrErrorEl.hidden = false
          }
          return
        }
      }
      const merged = upsertHostRecord({
        hostId: host.hostId,
        hostName: parsed.hostName || host.hostName,
        endpoints: {
          lan: parsed.endpoints?.lan || host.endpoints?.lan || '',
          custom: parsed.endpoints?.custom || host.endpoints?.custom || '',
          tunnel: parsed.endpoints?.tunnel || host.endpoints?.tunnel || '',
        },
      }, parsed.origin)
      closeUpdateAddrDialog()
      showToast(tr('主机地址已更新'))
      if (isNativeApp()) {
        await connectNativeHost(merged, { preferredOrigin: parsed.origin })
      } else {
        await navigateToHostRoute(parsed.origin)
      }
    } finally {
      if (updateAddrSubmitEl) {
        updateAddrSubmitEl.disabled = false
        updateAddrSubmitEl.textContent = prevText || tr('校验并更新')
      }
    }
  }

  // ===== 顶栏胶囊与主机弹窗渲染 =====

  function renderChip() {
    const curOrigin = getActiveOrigin()
    const hostRecord = state.host || getCurrentHostRecord()
    const curRoute = state.routes.find((r) => r.isCurrent) || {
      type: curOrigin ? classifyEndpoint(curOrigin, hostRecord?.endpoints) : 'custom',
      status: state.online ? 'ok' : 'offline',
      rttMs: state.currentRtt,
    }
    const hostName = hostRecord?.hostName
      || (!isNativeApp() ? location.hostname : '')
      || tr('未连接主机')
    chipNameEl.textContent = hostName
    if (!state.authenticated && !hostRecord) {
      chipMetaEl.textContent = tr('点击配对')
      chipEl.dataset.state = 'offline'
      if (chipDotEl) chipDotEl.dataset.state = 'offline'
      chipEl.hidden = false
      return
    }
    const kind = routeLabel(curRoute.type)
    const rttText = typeof curRoute.rttMs === 'number' ? ` ${curRoute.rttMs}ms` : ''
    if (state.probing && curRoute.rttMs === null) {
      chipMetaEl.textContent = tr('测速中…')
    } else if (!state.online) {
      chipMetaEl.textContent = tr('离线')
    } else {
      chipMetaEl.textContent = `${kind}${rttText}`
    }
    const status = state.probing && !state.online ? 'probing' : (state.online ? 'ok' : 'offline')
    chipEl.dataset.state = status
    if (chipDotEl) chipDotEl.dataset.state = status
    chipEl.hidden = false
  }

  function renderDialog() {
    const curHost = state.host || getCurrentHostRecord()
    if (subtitleEl) {
      const devName = state.device?.deviceName ? ` · ${state.device.deviceName}` : ''
      const name = curHost?.hostName || (!isNativeApp() ? location.hostname : '') || 'DSH-X'
      subtitleEl.textContent = `${name}${devName}`
    }
    if (reprobeEl) reprobeEl.disabled = state.probing
    if (hostScanBtnEl) hostScanBtnEl.hidden = !isNativeApp()
    if (hostLanBtnEl) hostLanBtnEl.hidden = !isNativeApp()
    if (hostUpdateAddrBtnEl) hostUpdateAddrBtnEl.hidden = !curHost
    // 原生 App 离线冷启动时 state.authenticated 尚未置 true，只要存在已保存主机就必须保留退出配对入口，避免断连后无路可退
    if (logoutEl) logoutEl.hidden = !(state.authenticated || (isNativeApp() && Boolean(curHost)))

    // 1. 当前主机多链路测速列表
    if (routesListEl) {
      if (!state.routes.length) {
        routesListEl.innerHTML = `<div class="remote-shell-empty">${esc(tr('暂无可用访问链路'))}</div>`
      } else {
        routesListEl.innerHTML = state.routes.map((route) => {
          let badge = ''
          let badgeCls = 'is-muted'
          if (route.status === 'pending') {
            badge = tr('测速中…')
          } else if (route.status === 'ok') {
            badge = `${route.rttMs}ms`
            badgeCls = 'is-ok'
          } else if (route.status === 'mixed-content') {
            badge = tr('需直接打开')
            badgeCls = 'is-warn'
          } else if (route.status === 'mismatch') {
            badge = tr('非当前主机')
            badgeCls = 'is-err'
          } else {
            badge = tr('不可达')
            badgeCls = 'is-err'
          }
          const disabledSwitch = route.status === 'mismatch' || (!isNativeApp() && route.status === 'offline')
          const actionHtml = route.isCurrent
            ? `<span class="remote-shell-current">${esc(tr('当前'))}</span>`
            : `<button type="button" class="ghost remote-shell-btn" data-switch-route="${esc(route.url)}" ${disabledSwitch ? 'disabled' : ''}>${esc(route.status === 'mixed-content' ? tr('直接打开') : tr('切换'))}</button>`
          return `<div class="remote-shell-row${route.isCurrent ? ' is-current' : ''}">
            <div class="remote-shell-row-main">
              <div class="remote-shell-row-title">
                <strong>${esc(routeLabel(route.type))}</strong>
                <span class="remote-shell-rtt ${badgeCls}">${esc(badge)}</span>
              </div>
              <div class="remote-shell-row-url">${esc(route.url)}</div>
            </div>
            <div class="remote-shell-row-actions">${actionHtml}</div>
          </div>`
        }).join('')
        routesListEl.querySelectorAll('[data-switch-route]').forEach((btn) => {
          btn.onclick = () => {
            const url = normalizeOrigin(btn.dataset.switchRoute)
            if (url) void navigateToHostRoute(url, btn)
          }
        })
      }
    }

    // 2. 已保存的远程主机列表
    if (hostsListEl) {
      const curOrigin = getActiveOrigin()
      const curHostId = String(curHost?.hostId || '')
      const hosts = state.hosts
      if (!hosts.length) {
        hostsListEl.innerHTML = `<div class="remote-shell-empty">${esc(tr('当前仅配对了这台主机'))}</div>`
      } else {
        hostsListEl.innerHTML = hosts.map((item) => {
          const ep = normalizeOrigin(item.activeEndpoint || item.endpoints?.custom || item.endpoints?.tunnel || item.endpoints?.lan)
          const isCurrent = Boolean(
            (curHostId && item.hostId === curHostId)
            || (curOrigin && hostContainsOrigin(item, curOrigin)),
          )
          const actions = isCurrent
            ? `<span class="remote-shell-current">${esc(tr('当前'))}</span>`
            : `${ep ? `<button type="button" class="ghost remote-shell-btn" data-switch-host-id="${esc(item.hostId)}">${esc(tr('切换'))}</button>` : ''}
               <button type="button" class="ghost icon-btn remote-shell-del" data-remove-host="${esc(item.hostId || ep)}" title="${esc(tr('移除记录'))}" aria-label="${esc(tr('移除记录'))}"><svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-trash-2"/></svg></button>`
          return `<div class="remote-shell-row${isCurrent ? ' is-current' : ''}">
            <div class="remote-shell-row-main">
              <div class="remote-shell-row-title"><strong>${esc(item.hostName || ep || 'DSH-X')}</strong></div>
              <div class="remote-shell-row-url">${esc(ep || tr('未记录地址'))}</div>
            </div>
            <div class="remote-shell-row-actions">${actions}</div>
          </div>`
        }).join('')

        hostsListEl.querySelectorAll('[data-switch-host-id]').forEach((btn) => {
          btn.onclick = () => {
            const targetHost = state.hosts.find((h) => h.hostId === btn.dataset.switchHostId)
            if (targetHost) void switchToSavedHost(targetHost)
          }
        })
        hostsListEl.querySelectorAll('[data-remove-host]').forEach((btn) => {
          btn.onclick = () => {
            const id = String(btn.dataset.removeHost || '')
            const next = state.hosts.filter((h) => String(h.hostId || normalizeOrigin(h.activeEndpoint)) !== id)
            saveHosts(next)
            if (isNativeApp() && id) {
              void getNativeBridge()?.deleteHostToken?.(id).catch(() => {})
            }
            renderDialog()
            renderPairSavedHosts()
          }
        })
      }
    }

    syncInstallButtons()
  }

  // ===== 配对弹窗（#remotePairDialog） =====

  function renderPairSavedHosts() {
    if (!pairSavedHostsEl || !pairSavedHostsListEl) return
    const hosts = state.hosts
    if (!hosts.length || state.addHostMode) {
      pairSavedHostsEl.hidden = true
      return
    }
    pairSavedHostsEl.hidden = false
    pairSavedHostsListEl.innerHTML = hosts.map((item) => {
      const ep = normalizeOrigin(item.activeEndpoint || item.endpoints?.lan || item.endpoints?.custom || item.endpoints?.tunnel)
      return `<div class="remote-shell-row">
        <div class="remote-shell-row-main">
          <div class="remote-shell-row-title"><strong>${esc(item.hostName || ep || 'DSH-X')}</strong></div>
          <div class="remote-shell-row-url">${esc(ep || tr('未记录地址'))}</div>
        </div>
        <div class="remote-shell-row-actions">
          ${ep ? `<button type="button" class="ghost remote-shell-btn" data-pair-switch-host="${esc(item.hostId)}">${esc(tr('切换'))}</button>` : ''}
        </div>
      </div>`
    }).join('')
    pairSavedHostsListEl.querySelectorAll('[data-pair-switch-host]').forEach((btn) => {
      btn.onclick = () => {
        const targetHost = state.hosts.find((h) => h.hostId === btn.dataset.pairSwitchHost)
        if (targetHost) void switchToSavedHost(targetHost)
      }
    })
  }

  function setPairBusy(busy) {
    state.pairingInFlight = Boolean(busy)
    if (pairSubmitBtnEl) {
      pairSubmitBtnEl.disabled = state.pairingInFlight
      pairSubmitBtnEl.textContent = state.pairingInFlight ? tr('正在配对…') : tr('立即配对')
    }
    if (pairScanQrBtnEl) {
      pairScanQrBtnEl.disabled = state.pairingInFlight
      const span = pairScanQrBtnEl.querySelector('span')
      if (span) span.textContent = state.pairingInFlight ? tr('正在配对…') : tr('扫码配对')
    }
  }

  function canClosePairDialog() {
    return Boolean(state.addHostMode || state.hosts.length > 0)
  }

  function openPairDialog({
    pairPayload = null,
    errorMessage = '',
    prefillServer = '',
    addHostMode = false,
    autoSubmit = false,
  } = {}) {
    if (!pairDialogEl) return
    state.addHostMode = Boolean(addHostMode)
    const nativeMode = isNativeApp()
    if (pairScanQrBtnEl) pairScanQrBtnEl.hidden = !nativeMode
    if (pairLanBtnEl) pairLanBtnEl.hidden = !nativeMode
    if (pairCloseEl) pairCloseEl.hidden = !canClosePairDialog()
    if (pairTitleEl) pairTitleEl.textContent = state.addHostMode ? tr('配对新主机') : tr('连接 DSH-X 主机')
    if (pairSubtitleEl) {
      pairSubtitleEl.textContent = tr('在主机端「远程 → 远程访问」扫码或输入一次性配对码')
    }

    const hasAuto = Boolean(pairPayload && pairPayload.code)
    if (hasAuto) {
      if (pairCodeInputEl) pairCodeInputEl.value = pairPayload.code
      if (pairAutoNoticeEl) {
        pairAutoNoticeEl.hidden = false
        pairAutoNoticeEl.textContent = pairPayload.hostName
          ? tr('已识别主机「{host}」的配对信息，点击下方即可配对', { host: pairPayload.hostName })
          : tr('已自动识别扫码配对信息，确认设备名后点击配对')
      }
      if (pairPayload.deviceName && pairDeviceNameInputEl) {
        pairDeviceNameInputEl.value = pairPayload.deviceName
      }
      const srv = pairPayload.serverUrl || pairPayload.endpoints?.lan || pairPayload.endpoints?.custom || pairPayload.endpoints?.tunnel || ''
      if (pairServerInputEl) pairServerInputEl.value = srv
    } else {
      state.pendingPair = null
      if (pairAutoNoticeEl) pairAutoNoticeEl.hidden = true
      if (prefillServer && pairServerInputEl) {
        pairServerInputEl.value = prefillServer
      } else if (state.addHostMode && pairServerInputEl) {
        pairServerInputEl.value = ''
      }
      if (!prefillServer && pairCodeInputEl) pairCodeInputEl.value = ''
    }

    if (!nativeMode && !state.addHostMode && pairServerInputEl && !pairServerInputEl.value.trim()) {
      pairServerInputEl.value = normalizeOrigin(location.origin)
    }
    if (pairServerGroupEl) {
      pairServerGroupEl.hidden = !nativeMode && !state.addHostMode && !prefillServer
    }
    if (pairDeviceNameInputEl && !pairDeviceNameInputEl.value.trim()) {
      pairDeviceNameInputEl.value = detectDefaultDeviceName()
    }
    if (pairErrorEl) {
      if (errorMessage) {
        pairErrorEl.textContent = errorMessage
        pairErrorEl.hidden = false
      } else {
        pairErrorEl.hidden = true
        pairErrorEl.textContent = ''
      }
    }
    if (pairLanChipsEl) pairLanChipsEl.hidden = true
    renderPairSavedHosts()
    openModal(pairDialogEl)

    if (hasAuto && autoSubmit) {
      void submitPairForm()
    }
  }

  function closePairDialog() {
    if (!pairDialogEl) return
    state.addHostMode = false
    state.pendingPair = null
    closeModal(pairDialogEl)
  }

  function hasPairServerCandidate(parsed) {
    return Boolean(
      parsed?.serverUrl
      || parsed?.endpoints?.lan
      || parsed?.endpoints?.custom
      || parsed?.endpoints?.tunnel
      || normalizeOrigin(pairServerInputEl?.value || '')
      || getActiveOrigin(),
    )
  }

  async function submitPairForm() {
    if (state.pairingInFlight) return false
    const rawCode = String(pairCodeInputEl?.value || '').trim()
    const parsedPaste = (rawCode.includes('://') || rawCode.includes('pair=') || rawCode.includes('code=') || rawCode.startsWith('{'))
      ? parsePairingText(rawCode)
      : null
    const code = String(parsedPaste?.code || rawCode).trim()
    if (parsedPaste) {
      state.pendingPair = parsedPaste
    }
    const deviceName = String(pairDeviceNameInputEl?.value || '').trim() || detectDefaultDeviceName()
    const parsedSrv = String(parsedPaste?.serverUrl || parsedPaste?.endpoints?.lan || parsedPaste?.endpoints?.custom || parsedPaste?.endpoints?.tunnel || '').trim()
    const rawServer = String(pairServerInputEl?.value || '').trim() || parsedSrv

    if (!code) {
      if (pairErrorEl) {
        pairErrorEl.textContent = tr('请输入配对码')
        pairErrorEl.hidden = false
      }
      pairCodeInputEl?.focus()
      return false
    }

    let targetServerOrigin = ''
    if (rawServer) {
      targetServerOrigin = normalizeOrigin(rawServer)
      if (!targetServerOrigin) {
        if (pairErrorEl) {
          pairErrorEl.textContent = tr('请输入以 http:// 或 https:// 开头的有效地址')
          pairErrorEl.hidden = false
        }
        pairServerInputEl?.focus()
        return false
      }
      // 浏览器跨源配对必须先跳到目标源发起同源 POST，否则无法为目标域种下 SameSite=Lax HttpOnly Cookie
      if (!isNativeApp() && targetServerOrigin !== normalizeOrigin(location.origin)) {
        const target = new URL('/_dshx/app/', targetServerOrigin)
        const hashParams = new URLSearchParams()
        hashParams.set('pair', code)
        hashParams.set('name', deviceName)
        target.hash = hashParams.toString()
        window.location.href = target.toString()
        return false
      }
    }

    if (pairErrorEl) pairErrorEl.hidden = true
    setPairBusy(true)
    try {
      const qrEndpoints = {
        lan: parsedPaste?.endpoints?.lan || state.pendingPair?.endpoints?.lan || '',
        custom: parsedPaste?.endpoints?.custom || state.pendingPair?.endpoints?.custom || '',
        tunnel: parsedPaste?.endpoints?.tunnel || state.pendingPair?.endpoints?.tunnel || '',
      }
      let targetOrigin = ''
      let pairAttempts = []
      if (isNativeApp()) {
        const candidates = [
          targetServerOrigin,
          parsedPaste?.serverUrl,
          state.pendingPair?.serverUrl,
          qrEndpoints.lan,
          qrEndpoints.custom,
          qrEndpoints.tunnel,
          getActiveOrigin(),
        ]
          .map(normalizeOrigin)
          .filter((u, idx, arr) => u && !isCapacitorLocalOrigin(u) && arr.indexOf(u) === idx)
        if (!candidates.length) {
          if (pairErrorEl) {
            pairErrorEl.textContent = tr('请输入有效的主机地址（http:// 或 https://）')
            pairErrorEl.hidden = false
          }
          pairServerInputEl?.focus()
          return false
        }
        const expectedPairHostId = String(parsedPaste?.hostId || state.pendingPair?.hostId || '').trim()
        const preferred = await resolveFastestOriginForPairing(candidates, qrEndpoints, expectedPairHostId)
        pairAttempts = preferred
          ? [preferred, ...candidates.filter((u) => u !== preferred)]
          : candidates
      } else {
        targetOrigin = targetServerOrigin || normalizeOrigin(location.origin)
        pairAttempts = [targetOrigin]
      }

      const deviceKey = getOrCreateDeviceKey()
      const pairBody = {
        code,
        deviceName,
        deviceKey,
        platform: isNativeApp() ? (getNativeBridge()?.platform || 'android') : 'web',
      }
      let res = null
      let lastPairErr = null
      for (const candidateOrigin of pairAttempts) {
        try {
          res = await gatewayFetch('/_dshx/api/pair/complete', {
            method: 'POST',
            body: pairBody,
            origin: candidateOrigin,
            token: '',
            timeoutMs: 12000,
          })
          targetOrigin = candidateOrigin
          break
        } catch (err) {
          lastPairErr = err
          const status = Number(err?.status || 0)
          // 明确到达网关并被业务拒绝（配对码无效/过期/限流）时不再换链路重放
          if (status === 400 || status === 401 || status === 403 || status === 429) {
            throw err
          }
        }
      }
      if (!res) {
        throw lastPairErr || new Error(tr('无法连接到电脑端'))
      }

      const hostInfo = res.host || {}
      const hostId = String(hostInfo.hostId || state.pendingPair?.hostId || targetOrigin).trim()
      const token = String(res.token || '').trim()
      const merged = upsertHostRecord({
        hostId,
        hostName: hostInfo.hostName || state.pendingPair?.hostName || 'DSH-X',
        endpoints: {
          lan: hostInfo.endpoints?.lan || qrEndpoints.lan || '',
          custom: hostInfo.endpoints?.custom || qrEndpoints.custom || '',
          tunnel: hostInfo.endpoints?.tunnel || qrEndpoints.tunnel || '',
        },
      }, targetOrigin)
      saveActiveHostId(merged.hostId)
      syncNativeAppState({ deviceKey })

      state.host = merged
      state.device = res.device || state.device
      state.activeOrigin = targetOrigin
      state.activeToken = token
      state.authenticated = true
      state.online = true
      state.reconnectAttempts = 0
      state.addHostMode = false
      state.pendingPair = null
      window.__DSHX_REMOTE_UNPAIRED__ = false
      clearReconnectTimer()
      syncOfflineBanner()

      if (isNativeApp()) {
        const native = getNativeBridge()
        if (token) await native.setHostToken(merged.hostId, token)
        native.setActiveSession?.({ hostId: merged.hostId, origin: targetOrigin, token })
        // 仅在通知权限已授予时静默同步后台通知与实况胶囊，不在扫码关键路径弹权限框阻塞进控制台
        const curNotify = await native.getNotificationState().catch(() => null)
        if (curNotify?.granted) {
          await syncNativeNotificationsForHost(merged, { enabled: true, liveUpdatesEnabled: true }).catch(() => {})
        }
        void native.prewarmSession?.({ origin: targetOrigin, token })
        closePairDialog()
        state.routes = buildCandidateRoutes(merged, targetOrigin)
        renderChip()
        if (!dialogEl.hidden) {
          renderDialog()
          void refreshNativeSettingsUI()
        }
        window.dispatchEvent(new CustomEvent('dshx:remote-reconnected'))
        void refreshRemoteInfo({ probeAll: false })
        showToast(tr('配对成功'))
      } else {
        // 远程浏览器/PWA：原地刷新 /_dshx/app/ 以携带新 HttpOnly Cookie 进入完整控制台
        const nextUrl = targetOrigin && targetOrigin !== normalizeOrigin(location.origin)
          ? `${targetOrigin}/_dshx/app/`
          : '/_dshx/app/'
        window.location.replace(nextUrl)
      }
      return true
    } catch (err) {
      const msg = err?.status === 429 && err?.retryAfterSec
        ? tr('操作过于频繁，请 {s} 秒后再试', { s: err.retryAfterSec })
        : (err?.data?.error || err?.message || tr('配对失败，请检查配对码是否有效或已过期'))
      if (pairErrorEl) {
        pairErrorEl.textContent = msg
        pairErrorEl.hidden = false
      }
      return false
    } finally {
      setPairBusy(false)
    }
  }

  async function handleScanQr({ addHostMode } = {}) {
    const native = getNativeBridge()
    if (!native) return
    clearReconnectTimer()
    const nextAddHostMode = addHostMode !== undefined ? Boolean(addHostMode) : state.addHostMode
    if (pairErrorEl) pairErrorEl.hidden = true
    try {
      const res = await native.scanQr()
      if (!res || res.cancelled) return
      // DshxNativePlugin 返回 { cancelled, text }，同时向后兼容 content / value
      const raw = String(res.text || res.content || res.value || '').trim()
      if (!raw) {
        const msg = tr('无法识别该二维码中的配对信息')
        if (pairErrorEl) { pairErrorEl.textContent = msg; pairErrorEl.hidden = false }
        showToast(msg, { error: true })
        return
      }
      const parsed = parsePairingText(raw)
      if (parsed && parsed.code) {
        state.pendingPair = parsed
        const canAuto = hasPairServerCandidate(parsed)
        openPairDialog({
          pairPayload: parsed,
          addHostMode: nextAddHostMode,
          autoSubmit: canAuto,
        })
        if (!canAuto) {
          if (pairErrorEl) {
            pairErrorEl.textContent = tr('请先扫码或填写主机服务器地址')
            pairErrorEl.hidden = false
          }
          pairServerInputEl?.focus()
        }
      } else {
        const msg = tr('无法识别该二维码中的配对信息')
        if (pairErrorEl) { pairErrorEl.textContent = msg; pairErrorEl.hidden = false }
        showToast(msg, { error: true })
      }
    } catch (err) {
      const msg = err?.message || tr('扫码失败或未识别到有效配对码')
      if (pairErrorEl) { pairErrorEl.textContent = msg; pairErrorEl.hidden = false }
      showToast(msg, { error: true })
    }
  }

  // ===== 离线横幅、自动重连与会话吊销原地处理 =====

  function syncOfflineBanner() {
    if (!offlineBannerEl) return
    const show = Boolean(!state.online && (state.authenticated || (state.hosts.length > 0 && pairDialogEl?.hidden)))
    offlineBannerEl.hidden = !show
    if (reconnectScanEl) reconnectScanEl.hidden = !isNativeApp()
  }

  function clearReconnectTimer() {
    if (state.reconnectTimer) {
      clearTimeout(state.reconnectTimer)
      state.reconnectTimer = null
    }
  }

  function scheduleReconnectProbe() {
    clearReconnectTimer()
    if (state.online) return
    if (!state.authenticated && !state.hosts.length) return
    const delay = RECONNECT_BACKOFF_MS[Math.min(state.reconnectAttempts, RECONNECT_BACKOFF_MS.length - 1)]
    state.reconnectAttempts += 1
    state.reconnectTimer = setTimeout(() => {
      state.reconnectTimer = null
      if (state.online || state.pairingInFlight || (pairDialogEl && !pairDialogEl.hidden)) return
      if (isNativeApp()) {
        const host = getCurrentHostRecord()
        if (host) void connectNativeHost(host, { silent: true })
      } else {
        void refreshRemoteInfo({ probeAll: false })
      }
    }, delay)
  }

  function handleUnauthorized({ reason = 'revoked', originToPrefill = '', hostId = '' } = {}) {
    clearReconnectTimer()
    window.dshxCloseEventSource?.()
    clearMobileApiCache()

    const native = getNativeBridge()
    const targetHostId = hostId || state.host?.hostId || state.activeHostId
    const prefill = normalizeOrigin(originToPrefill) || getActiveOrigin()
    if (native) {
      void native.clearRetainedWebView?.()
      native.clearActiveSession?.()
      if (targetHostId) void native.deleteHostToken?.(targetHostId).catch(() => {})
      void native.configureNotifications?.({ enabled: false }).catch(() => {})
      saveActiveHostId('')
    }

    state.sessionGen += 1
    state.authenticated = false
    state.online = false
    state.activeOrigin = ''
    state.activeToken = ''
    state.device = null
    state.host = null
    state.routes = []
    window.__DSHX_REMOTE_UNPAIRED__ = true

    window.dshxResetConsoleState?.()
    closeHostDialog()
    syncOfflineBanner()
    renderChip()
    openPairDialog({
      errorMessage: reason === 'revoked' ? tr('设备会话已失效或已被吊销，请重新配对') : '',
      prefillServer: prefill && !isCapacitorLocalOrigin(prefill) ? prefill : '',
      addHostMode: false,
    })
  }

  // ===== 原生主机连接与多链路容灾 =====

  async function connectNativeHost(host, { preferredOrigin = '', silent = false, pendingInstanceKey = '', pendingInstanceTitle = '' } = {}) {
    const native = getNativeBridge()
    if (!native || !host) {
      openPairDialog()
      return false
    }
    const gen = ++state.sessionGen
    saveActiveHostId(host.hostId)
    state.host = host
    state.probing = true
    state.routes = buildCandidateRoutes(host, preferredOrigin)
    renderChip()
    if (!dialogEl.hidden) renderDialog()

    const token = await native.getHostToken(host.hostId).catch(() => '')
    if (gen !== state.sessionGen) return false
    if (!token) {
      state.probing = false
      state.authenticated = false
      state.online = false
      renderChip()
      openPairDialog({
        prefillServer: host.activeEndpoint || host.endpoints?.lan || host.endpoints?.tunnel || '',
      })
      return false
    }
    state.activeToken = token

    const candidates = buildCandidateRoutes(host, preferredOrigin)
    const { winner, results } = await raceRouteProbes(candidates, host.hostId, {
      onUpdate: (latest) => {
        if (gen !== state.sessionGen) return
        const curOrigin = state.activeOrigin
        state.routes = latest.map((r) => ({ ...r, isCurrent: Boolean(curOrigin && r.url === curOrigin) }))
        if (!dialogEl.hidden) renderDialog()
      },
    })
    if (gen !== state.sessionGen) return false

    state.routes = results
    state.probing = false
    if (!winner) {
      state.online = false
      renderChip()
      syncOfflineBanner()
      if (!dialogEl.hidden) renderDialog()
      scheduleReconnectProbe()
      return false
    }

    state.health = winner.data || state.health
    if (winner.data?.appearance) adoptAppearance(winner.data.appearance)
    state.activeOrigin = winner.url
    state.currentRtt = winner.rttMs
    native.setActiveSession?.({ hostId: host.hostId, origin: winner.url, token })

    try {
      const me = await gatewayFetch('/_dshx/api/me', {
        origin: winner.url,
        token,
        timeoutMs: 5000,
      })
      if (gen !== state.sessionGen) return false
      if (!me?.device) {
        handleUnauthorized({ reason: 'revoked', originToPrefill: winner.url, hostId: host.hostId })
        return false
      }
      state.authenticated = true
      state.online = true
      state.reconnectAttempts = 0
      clearReconnectTimer()
      state.device = me.device
      const hostInfo = me.host || {}
      if (hostInfo.appearance) adoptAppearance(hostInfo.appearance)
      const merged = upsertHostRecord({
        hostId: hostInfo.hostId || host.hostId,
        hostName: hostInfo.hostName || host.hostName || 'DSH-X',
        endpoints: {
          lan: hostInfo.endpoints?.lan || host.endpoints?.lan || '',
          custom: hostInfo.endpoints?.custom || host.endpoints?.custom || '',
          tunnel: hostInfo.endpoints?.tunnel || state.health?.tunnel?.publicUrl || host.endpoints?.tunnel || '',
        },
      }, winner.url)
      state.host = merged
      saveActiveHostId(merged.hostId)
      native.setActiveSession?.({ hostId: merged.hostId, origin: winner.url, token })
      window.__DSHX_REMOTE_UNPAIRED__ = false

      state.routes = buildCandidateRoutes(merged, winner.url).map((r) => {
        const hit = results.find((x) => x.url === r.url)
        return hit ? { ...r, status: hit.status, rttMs: hit.rttMs } : r
      })
      const curRoute = state.routes.find((r) => r.isCurrent)
      if (curRoute) {
        curRoute.status = 'ok'
        curRoute.rttMs = winner.rttMs
      }

      if (!pairDialogEl?.hidden) closePairDialog()
      syncOfflineBanner()
      renderChip()
      if (!dialogEl.hidden) {
        renderDialog()
        void refreshNativeSettingsUI()
      }

      await syncNativeNotificationsForHost(merged).catch(() => {})
      void native.prewarmSession?.({ origin: winner.url, token })
      window.dispatchEvent(new CustomEvent('dshx:remote-reconnected'))

      if (pendingInstanceKey) {
        await openInstance({
          remoteKey: pendingInstanceKey,
          title: pendingInstanceTitle || merged.hostName || 'DSH-X',
        })
      }
      return true
    } catch (err) {
      if (gen !== state.sessionGen) return false
      if (isGenuineDshxUnauthorized(err?.status, err?.data)) {
        handleUnauthorized({ reason: 'revoked', originToPrefill: winner.url, hostId: host.hostId })
        return false
      }
      state.online = false
      renderChip()
      syncOfflineBanner()
      if (!dialogEl.hidden) renderDialog()
      scheduleReconnectProbe()
      return false
    }
  }

  // ===== 常规远端信息刷新与多链路测速 =====

  async function refreshRemoteInfo({ probeAll = false } = {}) {
    if (isNativeApp()) {
      const host = getCurrentHostRecord()
      if (!host) {
        renderChip()
        return
      }
      if (!state.authenticated || !state.activeOrigin || !state.activeToken) {
        await connectNativeHost(host, { silent: !probeAll })
        return
      }
      const wasOffline = !state.online
      state.probing = true
      renderChip()
      if (!dialogEl.hidden) renderDialog()
      const started = performance.now()
      try {
        const data = await gatewayFetch('/_dshx/api/me', {
          origin: state.activeOrigin,
          token: state.activeToken,
          timeoutMs: 5000,
        })
        state.online = true
        state.authenticated = true
        state.reconnectAttempts = 0
        clearReconnectTimer()
        syncOfflineBanner()
        state.currentRtt = Math.max(1, Math.round(performance.now() - started))
        state.device = data.device || state.device
        if (data.host) {
          state.host = upsertHostRecord(data.host, state.activeOrigin)
          if (data.host.appearance) adoptAppearance(data.host.appearance)
        }
        state.routes = buildCandidateRoutes(state.host, state.activeOrigin)
        const curRoute = state.routes.find((r) => r.isCurrent)
        if (curRoute) {
          curRoute.status = 'ok'
          curRoute.rttMs = state.currentRtt
        }
        if (wasOffline) {
          window.dispatchEvent(new CustomEvent('dshx:remote-reconnected'))
        }
        if (probeAll && state.routes.length) {
          const results = await Promise.all(state.routes.map((route) => probeRoute(route, state.host?.hostId)))
          state.routes = results
          const refreshedCurrent = results.find((r) => r.isCurrent)
          if (refreshedCurrent && refreshedCurrent.status === 'ok') {
            state.currentRtt = refreshedCurrent.rttMs
          }
        }
      } catch (err) {
        if (isGenuineDshxUnauthorized(err?.status, err?.data)) {
          handleUnauthorized({ reason: 'revoked', originToPrefill: state.activeOrigin, hostId: state.host?.hostId || '' })
          return
        }
        state.online = false
        syncOfflineBanner()
        scheduleReconnectProbe()
      } finally {
        state.probing = false
        renderChip()
        syncOfflineBanner()
        if (!dialogEl.hidden) {
          renderDialog()
          void refreshNativeSettingsUI()
        }
      }
      return
    }

    const wasOffline = !state.online
    state.probing = true
    renderChip()
    if (!dialogEl.hidden) renderDialog()
    const started = performance.now()
    try {
      const res = await fetch('/_dshx/api/me', { credentials: 'same-origin', cache: 'no-store' })
      if (res.status === 401) {
        const errData = await res.json().catch(() => null)
        if (isGenuineDshxUnauthorized(res.status, errData)) {
          handleUnauthorized({ reason: 'revoked' })
        }
        return
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const data = await res.json()
      state.online = true
      state.authenticated = true
      window.__DSHX_REMOTE_UNPAIRED__ = false
      state.reconnectAttempts = 0
      clearReconnectTimer()
      syncOfflineBanner()
      state.currentRtt = Math.max(1, Math.round(performance.now() - started))
      state.device = data.device || null
      state.host = data.host ? upsertHostRecord(data.host) : null
      if (!state.host) state.hosts = loadSavedHosts()
      state.routes = buildCandidateRoutes(state.host)
      const curRoute = state.routes.find((r) => r.isCurrent)
      if (curRoute) {
        curRoute.status = 'ok'
        curRoute.rttMs = state.currentRtt
      }
      renderChip()
      if (!dialogEl.hidden) renderDialog()
      if (wasOffline) {
        window.dispatchEvent(new CustomEvent('dshx:remote-reconnected'))
      }
      if (probeAll && state.routes.length) {
        const results = await Promise.all(state.routes.map((route) => probeRoute(route, state.host?.hostId)))
        state.routes = results
        const refreshedCurrent = results.find((r) => r.isCurrent)
        if (refreshedCurrent && refreshedCurrent.status === 'ok') {
          state.currentRtt = refreshedCurrent.rttMs
        }
      }
    } catch {
      state.online = false
      state.hosts = loadSavedHosts()
      syncOfflineBanner()
      scheduleReconnectProbe()
    } finally {
      state.probing = false
      renderChip()
      syncOfflineBanner()
      if (!dialogEl.hidden) renderDialog()
    }
  }

  // ===== 原生打开上游 DSH 实例（DshWebViewActivity） =====

  async function openInstance({ url = '', remoteKey = '', title = '' } = {}) {
    const native = getNativeBridge()
    if (!native) return false

    let key = String(remoteKey || '').trim()
    if (!key && url) {
      const m = String(url).match(/\/_dshx\/open\/([^/?#]+)/i)
      if (m) {
        try { key = decodeURIComponent(m[1]) } catch { key = m[1] }
      }
    }
    const origin = getActiveOrigin()
    const token = state.activeToken || native.getActiveSession?.()?.token || ''
    if (!origin || !token || !key) {
      showToast(tr('当前实例尚未就绪，请稍后重试'), { error: true })
      return true
    }

    const host = state.host || getCurrentHostRecord()
    const theme = getCurrentThemeColors()
    try {
      await native.openDshInstance({
        origin,
        instanceKey: key,
        token,
        hostId: host?.hostId || '',
        hostName: host?.hostName || '',
        instanceTitle: String(title || host?.hostName || 'DSH-X'),
        darkTheme: theme.dark,
        themePreset: theme.preset,
        bgColor: theme.bg,
        barBgColor: theme.barBg,
        accentColor: theme.accent,
      })
    } catch (err) {
      showToast(tr('打开 DSH 失败：{msg}', { msg: err?.message || '' }), { error: true })
    }
    return true
  }

  // ===== 一次性跨链路交接票据（#handoff=） =====

  async function consumeUrlHandoffTicket() {
    if (isNativeApp()) return false
    const hashRaw = String(window.location.hash || '').replace(/^#/, '')
    const hashParams = new URLSearchParams(hashRaw)
    const searchParams = new URLSearchParams(String(window.location.search || ''))
    const ticket = String(hashParams.get('handoff') || searchParams.get('handoff') || '').trim()
    if (!ticket) return false
    stripUrlParams(['handoff'])
    try {
      const res = await gatewayFetch('/_dshx/api/session/handoff/redeem', {
        method: 'POST',
        body: { ticket },
        timeoutMs: 6000,
      })
      if (res?.ok) {
        if (res.host) {
          const merged = upsertHostRecord(res.host, normalizeOrigin(location.origin))
          saveActiveHostId(merged.hostId)
        }
        window.location.replace('/_dshx/app/')
        return true
      }
    } catch {
      // 交接票据失效时回落正常配对流程
    }
    return false
  }

  // ===== 弹窗开闭与事件绑定 =====

  function openHostDialog() {
    state.hosts = loadSavedHosts()
    if (!state.routes.length) state.routes = buildCandidateRoutes()
    openModal(dialogEl)
    renderDialog()
    if (isNativeApp()) void refreshNativeSettingsUI()
    void refreshRemoteInfo({ probeAll: true })
  }

  function closeHostDialog() {
    closeModal(dialogEl)
  }

  chipEl.onclick = () => {
    if (!state.authenticated && !state.hosts.length) {
      openPairDialog()
      return
    }
    openHostDialog()
  }
  if (closeEl) closeEl.onclick = closeHostDialog
  dialogEl.addEventListener('click', (event) => {
    if (event.target === dialogEl) closeHostDialog()
  })
  if (reprobeEl) reprobeEl.onclick = () => void refreshRemoteInfo({ probeAll: true })
  if (hostScanBtnEl) {
    hostScanBtnEl.onclick = () => {
      closeHostDialog()
      void handleScanQr({ addHostMode: false })
    }
  }
  if (hostLanBtnEl) hostLanBtnEl.onclick = () => void runLanDiscovery({ forPair: false })
  if (hostUpdateAddrBtnEl) {
    hostUpdateAddrBtnEl.onclick = () => {
      const host = state.host || getCurrentHostRecord()
      if (host) openUpdateAddrDialog(host)
    }
  }
  if (addHostEl) {
    addHostEl.onclick = () => {
      closeHostDialog()
      openPairDialog({ addHostMode: true })
    }
  }
  if (headerInstallEl) headerInstallEl.onclick = () => void triggerPwaInstall()
  if (installPwaEl) {
    installPwaEl.onclick = () => {
      closeHostDialog()
      void triggerPwaInstall()
    }
  }
  if (pwaCloseEl) pwaCloseEl.onclick = closePwaDialog
  if (pwaOkEl) pwaOkEl.onclick = closePwaDialog
  pwaDialogEl?.addEventListener('click', (event) => {
    if (event.target === pwaDialogEl) closePwaDialog()
  })
  if (logoutEl) {
    logoutEl.onclick = async () => {
      closeHostDialog()
      const ok = typeof globalThis.appConfirm === 'function'
        ? await globalThis.appConfirm(
            tr('退出当前设备的远程配对？下次访问需要重新扫码或输入配对码。'),
            { title: tr('退出远程配对'), okText: tr('退出'), cancelText: tr('取消') },
          )
        : true
      if (!ok) return
      if (state.online && state.authenticated) {
        try {
          await gatewayFetch('/_dshx/api/logout', { method: 'POST', timeoutMs: 4000 })
        } catch {
          // 即使离线也强制清理本地凭据
        }
      }
      handleUnauthorized({ reason: 'logout' })
    }
  }

  // 配对弹窗事件
  if (pairCloseEl) pairCloseEl.onclick = closePairDialog
  pairDialogEl?.addEventListener('click', (event) => {
    if (event.target === pairDialogEl && canClosePairDialog()) closePairDialog()
  })
  if (pairScanQrBtnEl) pairScanQrBtnEl.onclick = () => void handleScanQr()
  if (pairLanBtnEl) pairLanBtnEl.onclick = () => void runLanDiscovery({ forPair: true })
  if (pairFormEl) {
    pairFormEl.addEventListener('submit', (event) => {
      event.preventDefault()
      void submitPairForm()
    })
  }
  if (pairCodeInputEl) {
    pairCodeInputEl.addEventListener('input', () => {
      const raw = pairCodeInputEl.value.trim()
      if (!raw || (!raw.includes('://') && !raw.includes('pair='))) return
      const parsed = parsePairingText(raw)
      if (!parsed || !parsed.code) return
      state.pendingPair = parsed
      pairCodeInputEl.value = parsed.code
      const srv = parsed.serverUrl || parsed.endpoints?.lan || parsed.endpoints?.custom || parsed.endpoints?.tunnel || ''
      if (srv && pairServerInputEl) {
        pairServerInputEl.value = srv
        if (pairServerGroupEl && !isNativeApp() && srv !== normalizeOrigin(location.origin)) {
          pairServerGroupEl.hidden = false
        }
      }
      if (pairAutoNoticeEl) {
        pairAutoNoticeEl.hidden = false
        pairAutoNoticeEl.textContent = parsed.hostName
          ? tr('已识别主机「{host}」的配对信息，点击下方即可配对', { host: parsed.hostName })
          : tr('已自动识别扫码配对信息，确认设备名后点击配对')
      }
    })
  }

  // 更新地址弹窗事件
  if (updateAddrCloseEl) updateAddrCloseEl.onclick = closeUpdateAddrDialog
  if (updateAddrCancelEl) updateAddrCancelEl.onclick = closeUpdateAddrDialog
  updateAddrDialogEl?.addEventListener('click', (event) => {
    if (event.target === updateAddrDialogEl) closeUpdateAddrDialog()
  })
  if (updateAddrFormEl) {
    updateAddrFormEl.addEventListener('submit', (event) => {
      event.preventDefault()
      void submitUpdateAddrForm()
    })
  }

  // 原生设置区事件（通知 / 实况胶囊 / 后台保活 / APK 自更新）
  if (notifyToggleEl) {
    notifyToggleEl.addEventListener('change', async () => {
      const host = state.host || getCurrentHostRecord()
      if (!host) return
      const res = await syncNativeNotificationsForHost(host, {
        enabled: notifyToggleEl.checked,
        liveUpdatesEnabled: liveUpdatesToggleEl ? liveUpdatesToggleEl.checked : true,
      })
      await refreshNativeSettingsUI()
      if (notifyToggleEl.checked && res && !res.granted) {
        showToast(tr('未授予系统通知权限，请在系统设置中允许通知'), { error: true })
      }
    })
  }
  if (liveUpdatesToggleEl) {
    liveUpdatesToggleEl.addEventListener('change', async () => {
      const host = state.host || getCurrentHostRecord()
      if (!host) return
      await syncNativeNotificationsForHost(host, {
        enabled: notifyToggleEl ? notifyToggleEl.checked : true,
        liveUpdatesEnabled: liveUpdatesToggleEl.checked,
      })
      await refreshNativeSettingsUI()
    })
  }
  if (liveUpdatesPermBtnEl) {
    liveUpdatesPermBtnEl.onclick = async () => {
      await getNativeBridge()?.openLiveUpdateSettings?.()
      setTimeout(() => void refreshNativeSettingsUI(), 600)
    }
  }
  if (liveUpdatesTestBtnEl) {
    liveUpdatesTestBtnEl.onclick = async () => {
      const host = state.host || getCurrentHostRecord()
      try {
        if (isNativeApp() && host) {
          const res = await syncNativeNotificationsForHost(host, {
            enabled: true,
            liveUpdatesEnabled: liveUpdatesToggleEl ? liveUpdatesToggleEl.checked : true,
          })
          await refreshNativeSettingsUI()
          if (res && !res.granted) {
            showToast(tr('未授予系统通知权限，请在系统设置中允许通知'), { error: true })
            return
          }
        }
        await gatewayFetch('/_dshx/api/notices/test', { method: 'POST', timeoutMs: 5000 })
        const liveRes = isNativeApp()
          ? await getNativeBridge()?.testLiveUpdate?.({
              hostId: host?.hostId || '',
              hostName: host?.hostName || '',
              origin: getActiveOrigin(),
            }).catch(() => null)
          : null
        if (liveRes?.posted) {
          if (liveRes.sdkInt > 0 && liveRes.sdkInt < 36) {
            const ver = liveRes.androidRelease ? `Android ${liveRes.androidRelease}` : `API ${liveRes.sdkInt}`
            showToast(tr('已发送测试进度通知（当前 {ver} 低于 Android 16，已降级为通知栏进度条）', { ver }), { duration: 4200 })
          } else if (!liveRes.canPostPromotedNotifications) {
            showToast(tr('已发送测试通知，但系统未开启实况通知权限，请先点「实况通知权限」开启'), { duration: 4200 })
          } else if (liveRes.hasPromotableCharacteristics) {
            showToast(tr('已按 Android 16 实况标准推送；若系统岛未弹出说明 ROM 限制非白名单应用上岛，可在通知栏查看'), { duration: 4600 })
          } else {
            showToast(tr('已发送测试通知与实况胶囊'))
          }
        } else {
          showToast(tr('已发送测试通知与实况胶囊'))
        }
      } catch {
        showToast(tr('无法连接到电脑端'), { error: true })
      }
    }
  }
  if (bgPermBtnEl) {
    bgPermBtnEl.onclick = async () => {
      await getNativeBridge()?.requestBackgroundPermission?.()
      setTimeout(() => void refreshNativeSettingsUI(), 600)
    }
  }
  if (appCheckBtnEl) appCheckBtnEl.onclick = () => void checkNativeApkUpdate({ silent: false })
  if (appInstallBtnEl) appInstallBtnEl.onclick = () => void installNativeApkUpdate()

  // 离线重连横幅按钮
  if (reconnectRetryEl) {
    reconnectRetryEl.onclick = () => {
      state.reconnectAttempts = 0
      if (isNativeApp()) {
        const host = getCurrentHostRecord()
        if (host) void connectNativeHost(host, { silent: false })
      } else {
        void refreshRemoteInfo({ probeAll: false })
      }
    }
  }
  if (reconnectSwitchEl) reconnectSwitchEl.onclick = () => openHostDialog()
  if (reconnectScanEl) reconnectScanEl.onclick = () => void handleScanQr({ addHostMode: false })

  // Escape 关闭本模块打开的弹窗
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return
    if (updateAddrDialogEl && !updateAddrDialogEl.hidden) { closeUpdateAddrDialog(); return }
    if (pwaDialogEl && !pwaDialogEl.hidden) { closePwaDialog(); return }
    if (dialogEl && !dialogEl.hidden) { closeHostDialog(); return }
    if (pairDialogEl && !pairDialogEl.hidden && canClosePairDialog()) closePairDialog()
  })

  // 网络与前后台恢复协同
  window.addEventListener('dshx:remote-conn', (event) => {
    const nextOnline = Boolean(event?.detail?.online)
    if (!nextOnline) {
      state.online = false
      renderChip()
      syncOfflineBanner()
      scheduleReconnectProbe()
    } else if (!state.online) {
      state.online = true
      state.reconnectAttempts = 0
      clearReconnectTimer()
      renderChip()
      syncOfflineBanner()
    }
  })
  window.addEventListener('offline', () => {
    state.online = false
    renderChip()
    syncOfflineBanner()
    scheduleReconnectProbe()
  })
  window.addEventListener('online', () => {
    if (!state.online) {
      state.reconnectAttempts = 0
      if (isNativeApp()) {
        const host = getCurrentHostRecord()
        if (host) void connectNativeHost(host, { silent: true })
      } else {
        void refreshRemoteInfo({ probeAll: false })
      }
    }
  })
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && !state.online) {
      state.reconnectAttempts = 0
      if (isNativeApp()) {
        const host = getCurrentHostRecord()
        if (host) void connectNativeHost(host, { silent: true })
      } else {
        void refreshRemoteInfo({ probeAll: false })
      }
    }
  })

  // 浏览器/PWA Service Worker 注册与安装事件
  if (!isNativeApp() && 'serviceWorker' in navigator) {
    const hadController = Boolean(navigator.serviceWorker.controller)
    let swReloading = false
    navigator.serviceWorker.addEventListener?.('controllerchange', () => {
      if (!hadController || swReloading) return
      swReloading = true
      window.location.reload()
    })
    navigator.serviceWorker.register('/_dshx/m/sw.js', { scope: '/_dshx/' }).catch(() => {})
  }
  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault()
    state.deferredInstallPrompt = event
    syncInstallButtons()
  })
  window.addEventListener('appinstalled', () => {
    state.deferredInstallPrompt = null
    syncInstallButtons()
    closePwaDialog()
  })

  // 原生平台监听（深度链接、网络切换、通知点击直达实例、硬件返回键）
  const nativeBridge = getNativeBridge()
  if (nativeBridge) {
    nativeBridge.onDeepLink?.((url) => {
      const parsed = parsePairingText(url)
      if (parsed && parsed.code) {
        state.pendingPair = parsed
        openPairDialog({
          pairPayload: parsed,
          addHostMode: state.authenticated,
          autoSubmit: hasPairServerCandidate(parsed),
        })
      }
    })
    nativeBridge.onNetworkChange?.((ev) => {
      if (ev?.online && !state.online) {
        state.reconnectAttempts = 0
        const host = getCurrentHostRecord()
        if (host) void connectNativeHost(host, { silent: true })
      }
    })
    nativeBridge.onNotificationTarget?.((target) => {
      if (!target) return
      const host = (target.hostId && state.hosts.find((h) => h.hostId === target.hostId)) || getCurrentHostRecord()
      if (!host) return
      const curHost = getCurrentHostRecord()
      if (state.authenticated && state.online && curHost && curHost.hostId === host.hostId && target.instanceKey) {
        void openInstance({
          remoteKey: target.instanceKey,
          title: target.title || target.instanceTitle || host.hostName || 'DSH-X',
        })
        return
      }
      void connectNativeHost(host, {
        preferredOrigin: target.origin || '',
        pendingInstanceKey: target.instanceKey || '',
        pendingInstanceTitle: target.title || target.instanceTitle || '',
      })
    })
    nativeBridge.onBackButton?.(() => {
      if (typeof window.__dshxHandleAppBack === 'function' && window.__dshxHandleAppBack()) {
        return
      }
      const nowMs = Date.now()
      if (nowMs - state.lastBackAt < 1800) {
        void nativeBridge.minimizeApp?.()
      } else {
        state.lastBackAt = nowMs
        showToast(tr('再按一次返回桌面'), { duration: 1800 })
      }
    })
  }

  // 暴露给 index.html 与语言切换的统一中枢接口
  window.dshxRemoteShell = {
    openHostDialog,
    closeHostDialog,
    openPairDialog,
    closePairDialog,
    openInstance,
    handleUnauthorized,
    syncStatusBarTheme,
    repaint() {
      renderChip()
      if (!dialogEl.hidden) {
        renderDialog()
        if (isNativeApp()) void refreshNativeSettingsUI()
      }
      if (pairDialogEl && !pairDialogEl.hidden) {
        renderPairSavedHosts()
      }
    },
  }

  // ===== 全端统一启动引导 =====

  async function bootstrap() {
    state.hosts = loadSavedHosts()
    syncInstallButtons()
    syncStatusBarTheme()

    // 1. 原生 Android App 启动
    const native = getNativeBridge()
    if (native) {
      const appState = await native.loadAppState().catch(() => null)
      if (appState) {
        if (appState.deviceKey && !lsGet(DEVICE_KEY_STORAGE_KEY, '')) {
          lsSet(DEVICE_KEY_STORAGE_KEY, appState.deviceKey)
        }
        if (appState.appearanceJson) {
          try {
            const restored = JSON.parse(appState.appearanceJson)
            if (restored && typeof restored === 'object') adoptAppearance(restored)
          } catch { /* 忽略损坏外观缓存 */ }
        }
        if (!state.hosts.length && appState.hostsJson) {
          const parsedHosts = parseHostsJson(appState.hostsJson)
          if (parsedHosts.length) saveHosts(parsedHosts)
        }
        if (!state.hosts.length && appState.fallbackHost) {
          const rebuilt = buildHostFromFallback(appState.fallbackHost)
          if (rebuilt) saveHosts([rebuilt])
        }
        if (!state.activeHostId && appState.activeHostId) {
          saveActiveHostId(appState.activeHostId)
        }
      }

      const rawTarget = await native.consumeLaunchTarget?.().catch(() => null)
      const target = rawTarget && rawTarget.hasTarget !== false && (rawTarget.hostId || rawTarget.instanceKey || rawTarget.origin)
        ? rawTarget
        : null
      const targetHost = (target?.hostId && state.hosts.find((h) => h.hostId === target.hostId))
        || getCurrentHostRecord()
      if (!targetHost) {
        state.authenticated = false
        state.online = false
        renderChip()
        openPairDialog()
        return
      }

      await connectNativeHost(targetHost, {
        preferredOrigin: target?.origin || '',
        pendingInstanceKey: target?.instanceKey || '',
        pendingInstanceTitle: target?.title || target?.instanceTitle || '',
      })
      void checkNativeApkUpdate({ silent: true })
      return
    }

    // 2. 远程浏览器 / PWA 启动：优先兑换一次性跨链路交接票据（#handoff=）
    if (await consumeUrlHandoffTicket()) return

    const searchParams = new URLSearchParams(String(window.location.search || ''))
    const isAddHost = Boolean(window.__DSHX_REMOTE_ADD_HOST__ || searchParams.get('add') === '1')
    const urlPair = parseUrlPairingAndStrip()
    if (isAddHost) stripUrlParams(['add'])

    // 已携带配对参数：若已配对同一主机则跳过重复提交，直接留在控制台
    if (urlPair?.code) {
      if (!window.__DSHX_REMOTE_UNPAIRED__) {
        try {
          const me = await gatewayFetch('/_dshx/api/me', { timeoutMs: 3500 })
          const isDifferentHost = Boolean(urlPair.hostId && me?.host?.hostId && urlPair.hostId !== me.host.hostId)
          if (me?.device && !isDifferentHost) {
            void refreshRemoteInfo({ probeAll: false })
            return
          }
        } catch {
          // 未配对，继续走自动配对流程
        }
      }
      state.pendingPair = urlPair
      openPairDialog({ pairPayload: urlPair, autoSubmit: true })
      return
    }

    // 未鉴权入口：拉取公开健康信息并直接弹出 #remotePairDialog（离线且已有保存主机时留原地重连，避免误促重新配对）
    if (window.__DSHX_REMOTE_UNPAIRED__) {
      state.authenticated = false
      state.online = false
      let reachable = false
      try {
        const health = await gatewayFetch('/_dshx/api/health', { timeoutMs: 3500 })
        if (health?.ok) {
          reachable = true
          state.health = health
          if (health.appearance) adoptAppearance(health.appearance)
        }
      } catch {
        // 离线或主机暂不可达
      }
      renderChip()
      if (!reachable && state.hosts.length > 0) {
        syncOfflineBanner()
        scheduleReconnectProbe()
        return
      }
      openPairDialog({ addHostMode: false })
      return
    }

    // 已配对远程控制台：拉取主机信息，若携带 ?add=1 则同步弹出添加主机弹窗
    void refreshRemoteInfo({ probeAll: false })
    if (isAddHost) {
      openPairDialog({ addHostMode: true })
    }
  }

  void bootstrap()
})()
