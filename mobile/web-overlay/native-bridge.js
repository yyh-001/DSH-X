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

  async function safeNativeJsonGet(url, timeoutMs = 10000) {
    if (!httpPlugin || typeof httpPlugin.request !== 'function') {
      throw new Error('CapacitorHttp plugin unavailable')
    }
    const res = await httpPlugin.request({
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

  async function nativeHttpRequest(origin, path, { method = 'GET', body, token = '', timeoutMs = 10000 } = {}) {
    if (!httpPlugin || typeof httpPlugin.request !== 'function') {
      throw new Error('CapacitorHttp plugin unavailable')
    }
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
      connectTimeout: timeoutMs,
      readTimeout: timeoutMs,
      responseType: 'text',
    }
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json'
      reqOpts.data = body
    }
    const res = await httpPlugin.request(reqOpts)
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

    async probeHealth(origin, timeoutMs = 2500) {
      const startedAt = performance.now()
      try {
        const res = await nativeHttpRequest(origin, '/_dshx/api/health', {
          method: 'GET',
          timeoutMs,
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

    async openDshInstance({ origin, instanceKey, token, hostId = '', hostName = '', instanceTitle = '', darkTheme } = {}) {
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
      if (typeof darkTheme === 'boolean') {
        payload.darkTheme = darkTheme
      }
      return nativePlugin.openDshInstance(payload)
    },

    async consumeLaunchTarget() {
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

    async notifyNetworkOnline() {
      if (!nativePlugin || typeof nativePlugin.notifyNetworkOnline !== 'function') {
        return { ok: false }
      }
      return nativePlugin.notifyNetworkOnline()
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

    setStatusBarTheme(dark) {
      if (!statusBarPlugin || typeof statusBarPlugin.setStyle !== 'function') return
      // Capacitor StatusBar: Style.Dark = light text on dark background; Style.Light = dark text on light background
      statusBarPlugin.setStyle({ style: dark ? 'DARK' : 'LIGHT' }).catch(() => {})
    },

    async getNotificationState() {
      if (!nativePlugin || typeof nativePlugin.getNotificationState !== 'function') {
        return { enabled: false, granted: false }
      }
      return nativePlugin.getNotificationState()
    },

    async configureNotifications({ enabled, hostId = '', hostName = '', origins = [] } = {}) {
      if (!nativePlugin || typeof nativePlugin.configureNotifications !== 'function') {
        return { enabled: false, granted: false }
      }
      return nativePlugin.configureNotifications({
        enabled: Boolean(enabled),
        hostId: String(hostId || ''),
        hostName: String(hostName || ''),
        origins: Array.isArray(origins) ? origins.filter(Boolean) : [],
      })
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

    async getFloatingWindowState() {
      if (!nativePlugin || typeof nativePlugin.getFloatingWindowState !== 'function') {
        return { enabled: false, granted: true }
      }
      return nativePlugin.getFloatingWindowState()
    },

    async requestOverlayPermission() {
      if (!nativePlugin || typeof nativePlugin.requestOverlayPermission !== 'function') {
        return { requested: false, granted: true }
      }
      return nativePlugin.requestOverlayPermission()
    },

    async setFloatingWindowEnabled(enabled) {
      if (!nativePlugin || typeof nativePlugin.setFloatingWindowEnabled !== 'function') {
        return { enabled: false, granted: false }
      }
      return nativePlugin.setFloatingWindowEnabled({ enabled: Boolean(enabled) })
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

  window.DSHXNative.onNotificationTarget(applyNotificationHostContext)
  window.DSHXNative.consumeLaunchTarget()
    .then((target) => {
      if (target && target.hasTarget) applyNotificationHostContext(target)
    })
    .catch(() => {})

  // 网络从离线恢复时主动告知原生后台通知服务清零指数退避并立即补拉。
  if (typeof window.addEventListener === 'function') {
    window.addEventListener('online', () => {
      window.DSHXNative.notifyNetworkOnline().catch(() => {})
    })
  }
})()
