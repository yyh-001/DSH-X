// DSH-X 原生 App 壳桥接层（仅在 Capacitor 原生容器内激活，浏览器 PWA 完全不加载）
// 职责：
// 1. 绕过浏览器跨域与 HTTPS→HTTP 混合内容限制，并发探测局域网/隧道/自定义链路；
// 2. 自动附加持久化 Bearer Token 发起控制面 API 请求；
// 3. 对接原生扫码（ZXing）、Android Keystore / 系统钥匙串、以及 DSH 原版全屏 WebView（经 /_dshx/api/session/bootstrap 静默注入 HttpOnly Cookie）。
(() => {
  const cap = window.Capacitor
  if (!cap || typeof cap.isNativePlatform !== 'function' || !cap.isNativePlatform()) {
    return
  }

  const plugins = cap.Plugins || {}
  const httpPlugin = plugins.CapacitorHttp
  const nativePlugin = plugins.DshxNative
  const appPlugin = plugins.App
  const statusBarPlugin = plugins.StatusBar

  async function executeNativeHttp(reqOpts) {
    if (nativePlugin && typeof nativePlugin.httpRequest === 'function') {
      return nativePlugin.httpRequest(reqOpts)
    }
    if (httpPlugin && typeof httpPlugin.request === 'function') {
      return httpPlugin.request(reqOpts)
    }
    throw new Error('CapacitorHttp plugin unavailable')
  }

  async function safeNativeJsonGet(url, timeoutMs = 10000) {
    const res = await executeNativeHttp({
      url: String(url || ''),
      method: 'GET',
      headers: {
        Accept: 'application/vnd.github+json, application/json',
        'User-Agent': 'DSH-X-Mobile',
      },
      connectTimeout: timeoutMs,
      readTimeout: timeoutMs,
      responseType: 'text',
    })
    const status = Number(res?.status || 0)
    const data = parseJsonResponse(res?.data)
    return { status, data }
  }

  function parseJsonResponse(rawData) {
    if (rawData === null || rawData === undefined || rawData === '') return {}
    if (typeof rawData === 'object') return rawData
    if (typeof rawData === 'string') {
      try {
        const parsed = JSON.parse(rawData)
        return parsed && typeof parsed === 'object' ? parsed : {}
      } catch {
        return null
      }
    }
    return null
  }

  function readRetryAfterSec(headers, data) {
    if (headers && typeof headers === 'object') {
      for (const [k, v] of Object.entries(headers)) {
        if (k.toLowerCase() === 'retry-after') {
          const n = Number(v)
          if (Number.isFinite(n) && n > 0) return Math.ceil(n)
        }
      }
    }
    if (data && Number(data.retryAfterMs) > 0) {
      return Math.ceil(Number(data.retryAfterMs) / 1000)
    }
    return 0
  }

  function extractOriginHostname(origin) {
    const raw = String(origin || '').trim()
    if (!raw) return ''
    try {
      if (typeof URL === 'function') {
        return new URL(raw).hostname.replace(/^\[|\]$/g, '').toLowerCase()
      }
    } catch {
      // 回落正则解析
    }
    const match = /^https?:\/\/(?:\[([^\]]+)\]|([^/:?#]+))/i.exec(raw)
    return String(match?.[1] || match?.[2] || '').toLowerCase()
  }

  function isPrivateLanOrigin(origin) {
    const host = extractOriginHostname(origin)
    if (!host) return false
    if (host === 'localhost' || host === '::1') return true
    if (/^127\./.test(host)) return true
    if (/^10\./.test(host)) return true
    if (/^192\.168\./.test(host)) return true
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return true
    return host.endsWith('.local') || host.endsWith('.lan')
  }

  function normalizePositiveTimeout(value, fallback) {
    if (value === undefined || value === null) return fallback
    const num = Number(value)
    return Number.isFinite(num) && num > 0 ? Math.round(num) : fallback
  }

  async function nativeHttpRequest(
    origin,
    path,
    { method = 'GET', body, token = '', timeoutMs = 10000, connectTimeoutMs, readTimeoutMs } = {},
  ) {
    const baseTimeout = normalizePositiveTimeout(timeoutMs, 10000)
    const defaultConnectTimeout = isPrivateLanOrigin(origin)
      ? Math.min(baseTimeout, 1800)
      : Math.min(baseTimeout, 4000)
    const connectTimeout = normalizePositiveTimeout(connectTimeoutMs, defaultConnectTimeout)
    const readTimeout = normalizePositiveTimeout(readTimeoutMs, baseTimeout)
    const url = `${origin}${path.startsWith('/') ? path : `/${path}`}`
    const headers = {
      Accept: 'application/json',
    }
    if (token) {
      headers.Authorization = `Bearer ${token}`
    }
    const reqOpts = {
      url,
      method: String(method || 'GET').toUpperCase(),
      headers,
      connectTimeout,
      readTimeout,
      responseType: 'text',
    }
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json'
      reqOpts.data = body
    }
    const res = await executeNativeHttp(reqOpts)
    const status = Number(res?.status || 0)
    const data = parseJsonResponse(res?.data)
    const retryAfterSec = readRetryAfterSec(res?.headers, data)
    return { status, data, retryAfterSec }
  }

  window.DSHXNative = {
    isNative: true,
    platform: typeof cap.getPlatform === 'function' ? cap.getPlatform() : 'android',

    async request(origin, path, options = {}) {
      return nativeHttpRequest(origin, path, options)
    },

    async probeHealth(origin, timeoutMs) {
      const defaultTimeout = isPrivateLanOrigin(origin) ? 1200 : 2500
      const resolvedTimeout = normalizePositiveTimeout(timeoutMs, defaultTimeout)
      const startedAt = performance.now()
      try {
        const res = await nativeHttpRequest(origin, '/_dshx/api/health', {
          method: 'GET',
          timeoutMs: resolvedTimeout,
        })
        const rttMs = Math.max(1, Math.round(performance.now() - startedAt))
        if (res.status < 200 || res.status >= 300 || !res.data || res.data.ok !== true) {
          return { ok: false, status: 'error', rttMs: null, data: null }
        }
        return { ok: true, status: 'ok', rttMs, data: res.data }
      } catch (err) {
        const msg = String(err?.message || err || '').toLowerCase()
        const isTimeout = msg.includes('timeout') || msg.includes('timed out')
        return { ok: false, status: isTimeout ? 'timeout' : 'error', rttMs: null, data: null }
      }
    },

    async scanQr() {
      if (!nativePlugin || typeof nativePlugin.scanQr !== 'function') {
        throw new Error('Native QR scanner unavailable')
      }
      return nativePlugin.scanQr()
    },

    async getHostToken(hostId) {
      if (!nativePlugin || typeof nativePlugin.getHostToken !== 'function' || !hostId) return ''
      const res = await nativePlugin.getHostToken({ hostId: String(hostId) })
      return String(res?.token || '')
    },

    async setHostToken(hostId, token) {
      if (!nativePlugin || typeof nativePlugin.saveHostToken !== 'function' || !hostId || !token) return
      await nativePlugin.saveHostToken({ hostId: String(hostId), token: String(token) })
    },

    async deleteHostToken(hostId) {
      if (!nativePlugin || typeof nativePlugin.deleteHostToken !== 'function' || !hostId) return
      await nativePlugin.deleteHostToken({ hostId: String(hostId) })
    },

    async saveAppState(patch = {}) {
      if (!nativePlugin || typeof nativePlugin.saveAppState !== 'function') {
        return { ok: false }
      }
      if (!patch || typeof patch !== 'object') {
        return { ok: false }
      }
      const payload = {}
      let hasAny = false
      for (const key of ['hostsJson', 'activeHostId', 'deviceKey', 'snapshotJson', 'appearanceJson']) {
        if (Object.prototype.hasOwnProperty.call(patch, key) && patch[key] !== undefined) {
          payload[key] = patch[key] === null ? '' : String(patch[key])
          hasAny = true
        }
      }
      if (!hasAny) {
        return { ok: true }
      }
      try {
        const res = await nativePlugin.saveAppState(payload)
        return { ok: res?.ok !== false }
      } catch {
        return { ok: false }
      }
    },

    async loadAppState() {
      const empty = {
        hostsJson: '',
        activeHostId: '',
        deviceKey: '',
        snapshotJson: '',
        appearanceJson: '',
        fallbackHost: null,
        storedTokenHostIds: [],
      }
      if (!nativePlugin || typeof nativePlugin.loadAppState !== 'function') {
        return empty
      }
      try {
        const res = await nativePlugin.loadAppState()
        const rawFallback = res?.fallbackHost
        const fallbackOrigins =
          rawFallback && Array.isArray(rawFallback.origins)
            ? rawFallback.origins.map((u) => String(u || '').trim()).filter(Boolean)
            : []
        const fallbackHostId =
          rawFallback && typeof rawFallback === 'object' && typeof rawFallback.hostId === 'string'
            ? rawFallback.hostId.trim()
            : ''
        const fallbackHost =
          fallbackHostId && fallbackOrigins.length > 0
            ? {
                hostId: fallbackHostId,
                hostName: String(rawFallback.hostName || '').trim(),
                origins: fallbackOrigins,
              }
            : null
        const storedTokenHostIds = Array.isArray(res?.storedTokenHostIds)
          ? res.storedTokenHostIds.map((id) => String(id || '').trim()).filter(Boolean)
          : []
        return {
          hostsJson: typeof res?.hostsJson === 'string' ? res.hostsJson : '',
          activeHostId: typeof res?.activeHostId === 'string' ? res.activeHostId : '',
          deviceKey: typeof res?.deviceKey === 'string' ? res.deviceKey : '',
          snapshotJson: typeof res?.snapshotJson === 'string' ? res.snapshotJson : '',
          appearanceJson: typeof res?.appearanceJson === 'string' ? res.appearanceJson : '',
          fallbackHost,
          storedTokenHostIds,
        }
      } catch {
        return empty
      }
    },

    async openDshInstance({
      origin,
      targetPath = '',
      instanceKey,
      token,
      hostId = '',
      hostName = '',
      instanceTitle = '',
      darkTheme,
      themePreset,
      bgColor,
      barBgColor,
      accentColor,
    } = {}) {
      if (!nativePlugin || typeof nativePlugin.openDshInstance !== 'function') {
        throw new Error('Native WebView launcher unavailable')
      }
      const payload = {
        origin: String(origin || ''),
        instanceKey: String(instanceKey || ''),
        token: String(token || ''),
        hostId: String(hostId || ''),
        hostName: String(hostName || ''),
        instanceTitle: String(instanceTitle || ''),
      }
      if (typeof targetPath === 'string' && targetPath.startsWith('/_dshx/')) {
        payload.targetPath = targetPath
      }
      if (typeof darkTheme === 'boolean') {
        payload.darkTheme = darkTheme
      }
      for (const [key, val] of [
        ['themePreset', themePreset],
        ['bgColor', bgColor],
        ['barBgColor', barBgColor],
        ['accentColor', accentColor],
      ]) {
        if (typeof val === 'string' && val.trim()) {
          payload[key] = val.trim()
        }
      }
      return nativePlugin.openDshInstance(payload)
    },

    /** 在原生全屏 WebView 中直接打开宿主机统一的 `/_dshx/app/` 页面，与桌面/手机网页共用同一套 UI。 */
    async openUnifiedConsole(options = {}) {
      return this.openDshInstance({
        ...options,
        instanceKey: '__console__',
        targetPath: '/_dshx/app/',
      })
    },

    async consumeLaunchTarget() {
      await initialLaunchTargetPromise
      if (cachedInitialLaunchTarget) {
        const target = cachedInitialLaunchTarget
        cachedInitialLaunchTarget = null
        return target
      }
      if (!nativePlugin || typeof nativePlugin.consumeLaunchTarget !== 'function') {
        return { hasTarget: false }
      }
      return nativePlugin.consumeLaunchTarget()
    },

    onNotificationTarget(handler) {
      if (!nativePlugin || typeof nativePlugin.addListener !== 'function' || typeof handler !== 'function') {
        return () => {}
      }
      const handlePromise = nativePlugin.addListener('notificationTarget', (event) => {
        if (event && event.hasTarget !== false) handler(event)
      })
      return () => {
        Promise.resolve(handlePromise).then((h) => h?.remove?.()).catch(() => {})
      }
    },

    async prewarmSession({ origin, token } = {}) {
      if (!nativePlugin || typeof nativePlugin.prewarmSession !== 'function' || !origin || !token) {
        return { ok: false, cached: false }
      }
      try {
        const res = await nativePlugin.prewarmSession({
          origin: String(origin),
          token: String(token),
        })
        return {
          ok: Boolean(res?.ok),
          cached: Boolean(res?.cached),
        }
      } catch {
        return { ok: false, cached: false }
      }
    },

    onNetworkChange(handler) {
      if (!nativePlugin || typeof nativePlugin.addListener !== 'function' || typeof handler !== 'function') {
        return () => {}
      }
      const handlePromise = nativePlugin.addListener('networkChanged', (event) => {
        if (event) handler(event)
      })
      return () => {
        Promise.resolve(handlePromise).then((h) => h?.remove?.()).catch(() => {})
      }
    },

    async notifyNetworkOnline() {
      if (!nativePlugin || typeof nativePlugin.notifyNetworkOnline !== 'function') {
        return { ok: false }
      }
      return nativePlugin.notifyNetworkOnline()
    },

    async startEventStream({ origin, token } = {}) {
      const cleanOrigin = String(origin || '').trim()
      const cleanToken = String(token || '').trim()
      if (
        !nativePlugin ||
        typeof nativePlugin.startEventStream !== 'function' ||
        !cleanOrigin ||
        !cleanToken
      ) {
        return { ok: false }
      }
      try {
        const res = await nativePlugin.startEventStream({
          origin: cleanOrigin,
          token: cleanToken,
        })
        return { ok: res?.ok !== false }
      } catch {
        return { ok: false }
      }
    },

    async stopEventStream() {
      if (!nativePlugin || typeof nativePlugin.stopEventStream !== 'function') {
        return { ok: false }
      }
      try {
        const res = await nativePlugin.stopEventStream()
        return { ok: res?.ok !== false }
      } catch {
        return { ok: false }
      }
    },

    onServerEvent(handler) {
      if (!nativePlugin || typeof nativePlugin.addListener !== 'function' || typeof handler !== 'function') {
        return () => {}
      }
      const handlePromise = nativePlugin.addListener('serverEvent', (event) => {
        if (event) handler(event)
      })
      return () => {
        Promise.resolve(handlePromise).then((h) => h?.remove?.()).catch(() => {})
      }
    },

    async discoverLanHosts({ hostId = '', timeoutMs = 900 } = {}) {
      if (!nativePlugin || typeof nativePlugin.discoverLanHosts !== 'function') {
        return { hosts: [] }
      }
      const resolvedTimeout = Math.max(300, Math.min(2500, normalizePositiveTimeout(timeoutMs, 900)))
      try {
        const res = await nativePlugin.discoverLanHosts({
          hostId: String(hostId || '').trim(),
          timeoutMs: resolvedTimeout,
        })
        const rawHosts = Array.isArray(res?.hosts) ? res.hosts : []
        const hosts = rawHosts
          .filter((item) => item && typeof item === 'object')
          .map((item) => ({
            hostId: String(item.hostId || '').trim(),
            hostName: String(item.hostName || '').trim(),
            lanUrl: String(item.lanUrl || '').trim(),
            port: Number(item.port) || 0,
            version: String(item.version || '').trim(),
          }))
          .filter((item) => item.hostId && /^https?:\/\//i.test(item.lanUrl))
        return { hosts }
      } catch {
        return { hosts: [] }
      }
    },

    async clearRetainedWebView() {
      if (!nativePlugin || typeof nativePlugin.clearRetainedWebView !== 'function') {
        return { ok: false }
      }
      try {
        const res = await nativePlugin.clearRetainedWebView()
        return { ok: res?.ok !== false }
      } catch {
        return { ok: false }
      }
    },

    onBackButton(handler) {
      if (!appPlugin || typeof appPlugin.addListener !== 'function' || typeof handler !== 'function') {
        return () => {}
      }
      const handlePromise = appPlugin.addListener('backButton', (event) => {
        handler(event || {})
      })
      return () => {
        Promise.resolve(handlePromise).then((h) => h?.remove?.()).catch(() => {})
      }
    },

    async minimizeApp() {
      if (!appPlugin || typeof appPlugin.minimizeApp !== 'function') {
        return { ok: false }
      }
      try {
        await appPlugin.minimizeApp()
        return { ok: true }
      } catch {
        return { ok: false }
      }
    },

    onDeepLink(handler) {
      if (!appPlugin || typeof appPlugin.addListener !== 'function' || typeof handler !== 'function') {
        return () => {}
      }
      const handlePromise = appPlugin.addListener('appUrlOpen', (event) => {
        if (event?.url) handler(event.url)
      })
      return () => {
        Promise.resolve(handlePromise).then((h) => h?.remove?.()).catch(() => {})
      }
    },

    setStatusBarTheme(dark, bgColor) {
      if (!statusBarPlugin || typeof statusBarPlugin.setStyle !== 'function') return
      // Capacitor StatusBar: Style.Dark = light text on dark background; Style.Light = dark text on light background
      statusBarPlugin.setStyle({ style: dark ? 'DARK' : 'LIGHT' }).catch(() => {})
      if (
        typeof bgColor === 'string' &&
        /^#[0-9a-f]{6}$/i.test(bgColor.trim()) &&
        typeof statusBarPlugin.setBackgroundColor === 'function'
      ) {
        statusBarPlugin.setBackgroundColor({ color: bgColor.trim() }).catch(() => {})
      }
    },

    async getNotificationState() {
      if (!nativePlugin || typeof nativePlugin.getNotificationState !== 'function') {
        return {
          enabled: false,
          granted: false,
          liveUpdatesEnabled: true,
          liveUpdatesSupported: false,
          canPostPromotedNotifications: false,
        }
      }
      return nativePlugin.getNotificationState()
    },

    async configureNotifications({ enabled, liveUpdatesEnabled, hostId = '', hostName = '', origins = [] } = {}) {
      if (!nativePlugin || typeof nativePlugin.configureNotifications !== 'function') {
        return { enabled: false, granted: false, liveUpdatesEnabled: true }
      }
      const payload = {
        enabled: Boolean(enabled),
        hostId: String(hostId || ''),
        hostName: String(hostName || ''),
        origins: Array.isArray(origins) ? origins.filter(Boolean) : [],
      }
      if (typeof liveUpdatesEnabled === 'boolean') {
        payload.liveUpdatesEnabled = liveUpdatesEnabled
      }
      return nativePlugin.configureNotifications(payload)
    },

    async openLiveUpdateSettings() {
      if (!nativePlugin || typeof nativePlugin.openLiveUpdateSettings !== 'function') {
        return { opened: false, canPostPromotedNotifications: false }
      }
      return nativePlugin.openLiveUpdateSettings()
    },

    async getBackgroundState() {
      if (!nativePlugin || typeof nativePlugin.getBackgroundState !== 'function') {
        return { ignoringBatteryOptimizations: true }
      }
      return nativePlugin.getBackgroundState()
    },

    async requestBackgroundPermission() {
      if (!nativePlugin || typeof nativePlugin.requestBackgroundPermission !== 'function') {
        return { requested: false, ignoringBatteryOptimizations: true }
      }
      return nativePlugin.requestBackgroundPermission()
    },

    async getAppInfo() {
      if (!nativePlugin || typeof nativePlugin.getAppInfo !== 'function') {
        return { platform: 'android', versionName: '', versionCode: 0 }
      }
      return nativePlugin.getAppInfo()
    },

    async fetchJson(url, timeoutMs = 10000) {
      return safeNativeJsonGet(url, timeoutMs)
    },

    async downloadAndInstallApk({ url, expectedSha256 = '' } = {}) {
      if (!nativePlugin || typeof nativePlugin.downloadAndInstallApk !== 'function') {
        throw new Error('Native APK updater unavailable')
      }
      return nativePlugin.downloadAndInstallApk({
        url: String(url || ''),
        expectedSha256: String(expectedSha256 || ''),
      })
    },

    onApkDownloadProgress(handler) {
      if (!nativePlugin || typeof nativePlugin.addListener !== 'function' || typeof handler !== 'function') {
        return () => {}
      }
      const handlePromise = nativePlugin.addListener('apkDownloadProgress', (event) => {
        if (event) handler(event)
      })
      return () => {
        Promise.resolve(handlePromise).then((h) => h?.remove?.()).catch(() => {})
      }
    },

    async openExternalUrl(url) {
      if (nativePlugin && typeof nativePlugin.openExternalUrl === 'function') {
        return nativePlugin.openExternalUrl({ url: String(url || '') })
      }
      window.open(String(url || ''), '_blank', 'noopener')
      return {}
    },
  }

  // 通知点击落在控制台时自动对齐活跃主机上下文，无需改动前端主控逻辑即可切回目标主机。
  let pendingHostObserver = null
  let pendingHostTimer = null

  function clearPendingHostObserver() {
    if (pendingHostObserver) {
      pendingHostObserver.disconnect()
      pendingHostObserver = null
    }
    if (pendingHostTimer) {
      clearTimeout(pendingHostTimer)
      pendingHostTimer = null
    }
  }

  function trySelectHostOption(hostSelect, hostId) {
    if (!hostSelect) return false
    const hasOption = Array.from(hostSelect.options || []).some((opt) => opt.value === hostId)
    if (!hasOption) return false
    if (hostSelect.value !== hostId) {
      hostSelect.value = hostId
      hostSelect.dispatchEvent(new Event('change'))
    }
    return true
  }

  function applyNotificationHostContext(target) {
    const hostId = String(target?.hostId || '').trim()
    if (!hostId) return
    clearPendingHostObserver()
    try {
      localStorage.setItem('dshx_mobile_active_host_id', hostId)
    } catch {
      // 忽略存储受限异常
    }
    if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return
    const hostSelect = document.getElementById('hostSelect')
    if (trySelectHostOption(hostSelect, hostId)) return
    // 冷启动阶段 app.js 可能晚于 consumeLaunchTarget 才填充下拉项：短时监听一次 DOM 填充，就位即切。
    if (hostSelect && typeof MutationObserver === 'function') {
      pendingHostObserver = new MutationObserver(() => {
        if (trySelectHostOption(hostSelect, hostId)) {
          clearPendingHostObserver()
        }
      })
      pendingHostObserver.observe(hostSelect, { childList: true })
      pendingHostTimer = setTimeout(clearPendingHostObserver, 5000)
    }
  }

  let cachedInitialLaunchTarget = null
  const initialLaunchTargetPromise =
    nativePlugin && typeof nativePlugin.consumeLaunchTarget === 'function'
      ? Promise.resolve(nativePlugin.consumeLaunchTarget())
          .then((target) => {
            if (target && target.hasTarget) {
              cachedInitialLaunchTarget = target
              applyNotificationHostContext(target)
            }
            return target
          })
          .catch(() => ({ hasTarget: false }))
      : Promise.resolve({ hasTarget: false })

  window.DSHXNative.onNotificationTarget(applyNotificationHostContext)

  // 网络从离线恢复时主动告知原生后台通知服务清零指数退避并立即补拉。
  if (typeof window.addEventListener === 'function') {
    window.addEventListener('online', () => {
      window.DSHXNative.notifyNetworkOnline().catch(() => {})
    })
  }
})()
