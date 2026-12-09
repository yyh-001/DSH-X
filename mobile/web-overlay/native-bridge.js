// DSH-X 原生 App 壳桥接层（仅在 Capacitor 原生容器内激活，浏览器 PWA 完全不加载）
// 职责：
// 1. 注入统一桌面端+原生容器标志，让本地打包的原版 `src/public/index.html` 直接以远程+原生模式启动；
// 2. 绕过浏览器跨域与 HTTPS→HTTP 混合内容限制，通过透明 `fetch` / `EventSource` 垫片直连当前活跃主机；
// 3. 自动附加持久化 Bearer Token 发起控制面与桌面端 API 请求；
// 4. 对接原生扫码（ZXing）、Android Keystore / 系统钥匙串、以及 DSH 原版全屏 WebView（经 /_dshx/api/session/bootstrap 静默注入 HttpOnly Cookie）。
(() => {
  const cap = window.Capacitor
  if (!cap || typeof cap.isNativePlatform !== 'function' || !cap.isNativePlatform()) {
    return
  }

  // 启动即注入统一远程+原生标志，确保早于 index.html 任意内联脚本生效
  window.__DSHX_REMOTE_DESKTOP__ = true
  window.__DSHX_APP_BASE__ = ''
  window.__DSHX_NATIVE_SHELL__ = true
  try {
    if (typeof document !== 'undefined' && document.documentElement && document.documentElement.classList) {
      document.documentElement.classList.add('remote-desktop', 'mobile-app-shell')
    }
  } catch {
    // 忽略无 DOM 沙箱环境
  }

  const plugins = cap.Plugins || {}
  const httpPlugin = plugins.CapacitorHttp
  const nativePlugin = plugins.DshxNative
  const appPlugin = plugins.App
  const statusBarPlugin = plugins.StatusBar

  const PUBLIC_DSHX_API_PATHS = new Set([
    '/_dshx/api/health',
    '/_dshx/api/pair/complete',
    '/_dshx/api/session/handoff/redeem',
  ])

  let activeSession = {
    hostId: '',
    origin: '',
    token: '',
  }
  let activeNativeSseInstance = null

  function normalizeOrigin(raw) {
    const text = String(raw || '').trim()
    if (!text) return ''
    try {
      if (typeof URL === 'function') {
        const parsed = new URL(text)
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return ''
        return parsed.origin
      }
    } catch {
      return ''
    }
    if (!/^https?:\/\//i.test(text)) return ''
    return text.replace(/\/+$/, '')
  }

  function normalizeEventStreamPath(rawPath) {
    if (rawPath === undefined || rawPath === null || rawPath === '') {
      return '/_dshx/api/events'
    }
    const value = String(rawPath)
    if (!value.startsWith('/_dshx/')) return ''
    if (
      value.includes('..') ||
      value.includes('\\') ||
      value.includes('#') ||
      /[\s\r\n\u0000-\u001f\u007f]/.test(value)
    ) {
      return ''
    }
    return value
  }

  function getCurrentPageOrigin() {
    try {
      const loc = typeof location !== 'undefined' ? location : window.location
      if (loc && typeof loc.origin === 'string' && loc.origin && loc.origin !== 'null') {
        return loc.origin
      }
    } catch {
      // 忽略沙箱 location 读取异常
    }
    return 'https://localhost'
  }

  function parseRequestUrl(rawUrl) {
    const text = String(rawUrl || '').trim()
    if (!text) return null
    const baseOrigin = getCurrentPageOrigin()
    try {
      if (typeof URL === 'function') {
        return new URL(text, baseOrigin)
      }
    } catch {
      return null
    }
    if (text.startsWith('/') && !text.startsWith('//')) {
      const qIdx = text.indexOf('?')
      const hIdx = text.indexOf('#')
      const endPath = qIdx >= 0 ? qIdx : hIdx >= 0 ? hIdx : text.length
      const endSearch = hIdx >= 0 ? hIdx : text.length
      return {
        origin: baseOrigin,
        pathname: text.slice(0, endPath),
        search: qIdx >= 0 && qIdx < endSearch ? text.slice(qIdx, endSearch) : '',
      }
    }
    return null
  }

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

  async function safeNativeTextGet(url, timeoutMs = 10000) {
    const resolvedTimeout = normalizePositiveTimeout(timeoutMs, 10000)
    const res = await executeNativeHttp({
      url: String(url || ''),
      method: 'GET',
      headers: {
        Accept: 'text/plain, */*',
        'User-Agent': 'DSH-X-Mobile',
      },
      connectTimeout: resolvedTimeout,
      readTimeout: resolvedTimeout,
      responseType: 'text',
    })
    const status = Number(res?.status || 0)
    const text = typeof res?.data === 'string' ? res.data : normalizeResponseBodyText(res?.data)
    return { status, text }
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

  function createAbortError() {
    const err = new Error('The operation was aborted.')
    err.name = 'AbortError'
    return err
  }

  function extractHeadersObject(rawHeaders) {
    const out = {}
    if (!rawHeaders) return out
    if (typeof rawHeaders.forEach === 'function') {
      rawHeaders.forEach((value, key) => {
        if (key && value !== undefined && value !== null) {
          out[String(key)] = String(value)
        }
      })
      return out
    }
    if (Array.isArray(rawHeaders)) {
      for (const pair of rawHeaders) {
        if (Array.isArray(pair) && pair.length >= 2 && pair[0]) {
          out[String(pair[0])] = String(pair[1] ?? '')
        }
      }
      return out
    }
    if (typeof rawHeaders === 'object') {
      for (const [k, v] of Object.entries(rawHeaders)) {
        if (k && v !== undefined && v !== null) {
          out[String(k)] = String(v)
        }
      }
    }
    return out
  }

  async function nativeHttpRaw(
    origin,
    path,
    {
      method = 'GET',
      body,
      token = '',
      headers: extraHeaders,
      defaultAccept = 'application/json',
      timeoutMs = 10000,
      connectTimeoutMs,
      readTimeoutMs,
      signal,
    } = {},
  ) {
    if (signal?.aborted) {
      throw createAbortError()
    }
    const baseTimeout = normalizePositiveTimeout(timeoutMs, 10000)
    const defaultConnectTimeout = isPrivateLanOrigin(origin)
      ? Math.min(baseTimeout, 1800)
      : Math.min(baseTimeout, 4000)
    const connectTimeout = normalizePositiveTimeout(connectTimeoutMs, defaultConnectTimeout)
    const readTimeout = normalizePositiveTimeout(readTimeoutMs, baseTimeout)
    const cleanOrigin = normalizeOrigin(origin) || String(origin || '').replace(/\/+$/, '')
    const url = `${cleanOrigin}${path.startsWith('/') ? path : `/${path}`}`
    const headers = {}
    const seenLower = new Set()
    const setHeader = (key, value) => {
      const cleanKey = String(key || '').trim()
      if (!cleanKey) return
      const lower = cleanKey.toLowerCase()
      if (lower === 'host' || lower === 'content-length' || lower === 'accept-encoding') return
      if (seenLower.has(lower)) return
      seenLower.add(lower)
      headers[cleanKey] = String(value)
    }
    if (extraHeaders && typeof extraHeaders === 'object') {
      for (const [k, v] of Object.entries(extraHeaders)) {
        if (v !== undefined && v !== null) setHeader(k, v)
      }
    }
    if (defaultAccept && !seenLower.has('accept')) {
      setHeader('Accept', defaultAccept)
    }
    if (token && !seenLower.has('authorization')) {
      setHeader('Authorization', `Bearer ${token}`)
    }
    const upperMethod = String(method || 'GET').toUpperCase()
    const reqOpts = {
      url,
      method: upperMethod,
      headers,
      connectTimeout,
      readTimeout,
      responseType: 'text',
    }
    if (body !== undefined && upperMethod !== 'GET' && upperMethod !== 'HEAD') {
      if (!seenLower.has('content-type')) {
        setHeader('Content-Type', 'application/json')
      }
      reqOpts.data = body
    }

    let res
    if (signal && typeof signal.addEventListener === 'function') {
      res = await new Promise((resolvePromise, rejectPromise) => {
        const onAbort = () => {
          rejectPromise(createAbortError())
        }
        signal.addEventListener('abort', onAbort, { once: true })
        executeNativeHttp(reqOpts).then(
          (val) => {
            if (typeof signal.removeEventListener === 'function') {
              signal.removeEventListener('abort', onAbort)
            }
            resolvePromise(val)
          },
          (err) => {
            if (typeof signal.removeEventListener === 'function') {
              signal.removeEventListener('abort', onAbort)
            }
            rejectPromise(err)
          },
        )
      })
    } else {
      res = await executeNativeHttp(reqOpts)
    }
    const status = Number(res?.status || 0)
    const rawHeaders = res?.headers && typeof res.headers === 'object' ? res.headers : {}
    return { status, rawData: res?.data, headers: rawHeaders }
  }

  async function nativeHttpRequest(origin, path, options = {}) {
    const { status, rawData, headers } = await nativeHttpRaw(origin, path, options)
    const data = parseJsonResponse(rawData)
    const text = typeof rawData === 'string' ? rawData : ''
    const retryAfterSec = readRetryAfterSec(headers, data)
    return { status, data, text, retryAfterSec }
  }

  function normalizeResponseBodyText(rawData) {
    if (rawData === null || rawData === undefined) return ''
    if (typeof rawData === 'string') return rawData
    if (typeof rawData === 'object') {
      try {
        return JSON.stringify(rawData)
      } catch {
        return ''
      }
    }
    return String(rawData)
  }

  function createFetchResponse(rawData, status, rawHeaders = {}) {
    const numericStatus = Number(status)
    if (!Number.isFinite(numericStatus) || numericStatus < 200 || numericStatus > 599) {
      throw new TypeError(`Network request failed (status ${status})`)
    }
    const isNullBodyStatus = numericStatus === 204 || numericStatus === 205 || numericStatus === 304
    const bodyText = isNullBodyStatus ? '' : normalizeResponseBodyText(rawData)
    const normalizedHeaders = {}
    if (rawHeaders && typeof rawHeaders === 'object') {
      for (const [k, v] of Object.entries(rawHeaders)) {
        if (!k || v === undefined || v === null) continue
        const cleanKey = String(k).trim().toLowerCase()
        if (!cleanKey || /[\r\n]/.test(cleanKey)) continue
        const cleanVal = String(v)
        if (/[\r\n]/.test(cleanVal)) continue
        normalizedHeaders[cleanKey] = cleanVal
      }
    }
    if (!isNullBodyStatus && !normalizedHeaders['content-type'] && typeof rawData === 'object' && rawData !== null) {
      normalizedHeaders['content-type'] = 'application/json; charset=utf-8'
    }

    const ResponseCtor =
      typeof window.Response === 'function'
        ? window.Response
        : typeof Response === 'function'
          ? Response
          : null
    if (ResponseCtor) {
      const HeadersCtor =
        typeof window.Headers === 'function'
          ? window.Headers
          : typeof Headers === 'function'
            ? Headers
            : null
      let headerInit = normalizedHeaders
      if (HeadersCtor) {
        const hdrs = new HeadersCtor()
        for (const [k, v] of Object.entries(normalizedHeaders)) {
          try {
            hdrs.set(k, v)
          } catch {
            // 忽略浏览器拒绝的非法响应头
          }
        }
        headerInit = hdrs
      }
      return new ResponseCtor(isNullBodyStatus ? null : bodyText, {
        status: numericStatus,
        headers: headerInit,
      })
    }

    const headerMap = new Map(Object.entries(normalizedHeaders))
    const fallbackHeaders = {
      get(name) {
        const key = String(name || '').toLowerCase()
        return headerMap.has(key) ? headerMap.get(key) : null
      },
      has(name) {
        return headerMap.has(String(name || '').toLowerCase())
      },
      entries() {
        return headerMap.entries()
      },
      forEach(cb, thisArg) {
        for (const [k, v] of headerMap.entries()) {
          cb.call(thisArg, v, k, fallbackHeaders)
        }
      },
    }
    return {
      status: numericStatus,
      ok: numericStatus >= 200 && numericStatus < 300,
      statusText: '',
      headers: fallbackHeaders,
      async text() {
        return bodyText
      },
      async json() {
        return JSON.parse(bodyText)
      },
      clone() {
        return createFetchResponse(isNullBodyStatus ? null : bodyText, numericStatus, normalizedHeaders)
      },
    }
  }

  function createUnpairedResponse() {
    return createFetchResponse(JSON.stringify({ ok: false, error: 'unpaired' }), 401, {
      'content-type': 'application/json; charset=utf-8',
    })
  }

  function resolveNativeFetchTarget(input) {
    let rawUrl = ''
    if (typeof input === 'string') {
      rawUrl = input
    } else if (input && typeof input === 'object') {
      if (typeof input.href === 'string') rawUrl = input.href
      else if (typeof input.url === 'string') rawUrl = input.url
    }
    const parsed = parseRequestUrl(rawUrl)
    if (!parsed) return null
    if (parsed.origin !== getCurrentPageOrigin()) return null
    const pathname = parsed.pathname || ''
    const search = parsed.search || ''
    if (pathname === '/api' || pathname.startsWith('/api/')) {
      return { pathAndQuery: `/_dshx/app${pathname}${search}`, requiresAuth: true }
    }
    if (pathname === '/_dshx/app/api' || pathname.startsWith('/_dshx/app/api/')) {
      return { pathAndQuery: `${pathname}${search}`, requiresAuth: true }
    }
    if (pathname === '/_dshx/api' || pathname.startsWith('/_dshx/api/')) {
      return { pathAndQuery: `${pathname}${search}`, requiresAuth: !PUBLIC_DSHX_API_PATHS.has(pathname) }
    }
    return null
  }

  function resolveNativeEventSourcePath(rawUrl) {
    const parsed = parseRequestUrl(rawUrl)
    if (!parsed) return ''
    if (parsed.origin !== getCurrentPageOrigin()) return ''
    const pathname = parsed.pathname || ''
    const search = parsed.search || ''
    if (pathname === '/api/events' || pathname === '/_dshx/app/api/events') {
      return `/_dshx/app/api/events${search}`
    }
    if (pathname === '/_dshx/api/events') {
      return `/_dshx/api/events${search}`
    }
    return ''
  }

  window.DSHXNative = {
    isNative: true,
    platform: typeof cap.getPlatform === 'function' ? cap.getPlatform() : 'android',

    setActiveSession({ hostId = '', origin = '', token = '' } = {}) {
      activeSession = {
        hostId: String(hostId || '').trim(),
        origin: normalizeOrigin(origin),
        token: String(token || '').trim(),
      }
      return { ...activeSession }
    },

    getActiveSession() {
      return { ...activeSession }
    },

    clearActiveSession() {
      activeSession = {
        hostId: '',
        origin: '',
        token: '',
      }
      if (activeNativeSseInstance) {
        try {
          activeNativeSseInstance.close()
        } catch {
          // 忽略关闭异常
        }
      }
      return { ...activeSession }
    },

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

    async startEventStream({ origin, token, path = '/_dshx/api/events' } = {}) {
      const cleanOrigin = String(origin || '').trim()
      const cleanToken = String(token || '').trim()
      const cleanPath = normalizeEventStreamPath(path)
      if (
        !nativePlugin ||
        typeof nativePlugin.startEventStream !== 'function' ||
        !cleanOrigin ||
        !cleanToken ||
        !cleanPath
      ) {
        return { ok: false }
      }
      try {
        const res = await nativePlugin.startEventStream({
          origin: cleanOrigin,
          token: cleanToken,
          path: cleanPath,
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

    async testLiveUpdate({ hostId = '', hostName = '', origin = '' } = {}) {
      if (!nativePlugin || typeof nativePlugin.testLiveUpdate !== 'function') {
        return { posted: false }
      }
      return nativePlugin.testLiveUpdate({
        hostId: String(hostId || ''),
        hostName: String(hostName || ''),
        origin: String(origin || ''),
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

    async getAppInfo() {
      if (!nativePlugin || typeof nativePlugin.getAppInfo !== 'function') {
        return { platform: 'android', versionName: '', versionCode: 0 }
      }
      return nativePlugin.getAppInfo()
    },

    async fetchJson(url, timeoutMs = 10000) {
      return safeNativeJsonGet(url, timeoutMs)
    },

    async fetchText(url, timeoutMs = 10000) {
      return safeNativeTextGet(url, timeoutMs)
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

  // ---- 透明网络传输垫片（仅原生容器激活）----
  // 1. 包装 window.fetch：同源 /api/... 与 /_dshx/api/... 经原生 HTTP 连接池转发到当前活跃主机，本地静态资源零开销放行。
  const originalFetch = typeof window.fetch === 'function' ? window.fetch.bind(window) : null
  const nativeFetchShim = async function dshxNativeFetch(input, init = undefined) {
    const target = resolveNativeFetchTarget(input)
    if (!target) {
      if (originalFetch) return originalFetch(input, init)
      throw new Error('Native fetch fallback unavailable')
    }
    if (!activeSession.origin || (target.requiresAuth && !activeSession.token)) {
      return createUnpairedResponse()
    }
    const isRequestLike = Boolean(input && typeof input === 'object' && typeof input.url === 'string')
    const method = String(init?.method || (isRequestLike ? input.method : 'GET') || 'GET').toUpperCase()
    const rawReqHeaders =
      init && init.headers !== undefined
        ? init.headers
        : isRequestLike && input.headers !== undefined
          ? input.headers
          : undefined
    const reqHeaders = extractHeadersObject(rawReqHeaders)
    let body
    if (init && Object.prototype.hasOwnProperty.call(init, 'body')) {
      body = init.body
    } else if (isRequestLike && method !== 'GET' && method !== 'HEAD' && typeof input.text === 'function') {
      const textBody = await (typeof input.clone === 'function' ? input.clone().text() : input.text())
      if (textBody) body = textBody
    }
    if (body === null) {
      body = undefined
    } else if (typeof URLSearchParams === 'function' && body instanceof URLSearchParams) {
      body = body.toString()
      const hasCt = Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-type')
      if (!hasCt) {
        reqHeaders['Content-Type'] = 'application/x-www-form-urlencoded; charset=utf-8'
      }
    }
    const signal = init?.signal || (isRequestLike ? input.signal : undefined)
    const isMutating = method !== 'GET' && method !== 'HEAD'
    const res = await nativeHttpRaw(activeSession.origin, target.pathAndQuery, {
      method,
      body,
      token: activeSession.token,
      headers: reqHeaders,
      defaultAccept: '*/*',
      timeoutMs: isMutating ? 60000 : 20000,
      connectTimeoutMs: isPrivateLanOrigin(activeSession.origin) ? 1800 : 4000,
      signal,
    })
    return createFetchResponse(res.rawData, res.status, res.headers)
  }
  nativeFetchShim.__dshxNativeShim = true
  window.fetch = nativeFetchShim

  // 2. 包装 window.EventSource：同源 /api/events 与 /_dshx/app/api/events 透明桥接到原生前台 SSE。
  const OriginalEventSource = typeof window.EventSource === 'function' ? window.EventSource : null

  class NativeEventSource {
    constructor(url, streamPath, options = {}) {
      this.CONNECTING = 0
      this.OPEN = 1
      this.CLOSED = 2
      this.url = String(url || '')
      this.withCredentials = Boolean(options?.withCredentials)
      this.onopen = null
      this.onmessage = null
      this.onerror = null
      this._listeners = new Map()
      this._streamPath = streamPath
      this._unsub = null
      this._reconnectTimer = null
      this._reconnectAttempts = 0
      this._origin = activeSession.origin
      this._token = activeSession.token

      // 未登录/未配对时不启动原生 SSE，也不触发报错风暴
      if (!this._origin || !this._token) {
        this.readyState = 2
        return
      }

      this.readyState = 0
      if (activeNativeSseInstance && activeNativeSseInstance !== this) {
        activeNativeSseInstance._detachWithoutStop()
      }
      activeNativeSseInstance = this
      this._unsub = window.DSHXNative.onServerEvent((ev) => this._handleServerEvent(ev))
      this._startStream()
    }

    addEventListener(type, listener, options) {
      const key = String(type || '')
      if (!key || !listener) return
      if (typeof listener !== 'function' && typeof listener.handleEvent !== 'function') return
      let list = this._listeners.get(key)
      if (!list) {
        list = []
        this._listeners.set(key, list)
      }
      if (list.some((item) => item.listener === listener)) return
      const once = Boolean(options && typeof options === 'object' && options.once)
      list.push({ listener, once })
    }

    removeEventListener(type, listener) {
      const key = String(type || '')
      const list = this._listeners.get(key)
      if (!list) return
      const next = list.filter((item) => item.listener !== listener)
      if (next.length > 0) this._listeners.set(key, next)
      else this._listeners.delete(key)
    }

    dispatchEvent(event) {
      const type = String(event?.type || '')
      if (!type) return true
      if (type === 'open' && typeof this.onopen === 'function') {
        try {
          this.onopen.call(this, event)
        } catch {
          // 忽略监听异常
        }
      } else if (type === 'message' && typeof this.onmessage === 'function') {
        try {
          this.onmessage.call(this, event)
        } catch {
          // 忽略监听异常
        }
      } else if (type === 'error' && typeof this.onerror === 'function') {
        try {
          this.onerror.call(this, event)
        } catch {
          // 忽略监听异常
        }
      }
      const list = this._listeners.get(type)
      if (list && list.length > 0) {
        for (const entry of list.slice()) {
          if (entry.once) this.removeEventListener(type, entry.listener)
          try {
            if (typeof entry.listener === 'function') entry.listener.call(this, event)
            else if (typeof entry.listener.handleEvent === 'function') entry.listener.handleEvent(event)
          } catch {
            // 忽略监听异常
          }
        }
      }
      return true
    }

    close() {
      this._clearReconnectTimer()
      if (this.readyState === 2) return
      this.readyState = 2
      if (this._unsub) {
        try {
          this._unsub()
        } catch {
          // 忽略退订异常
        }
        this._unsub = null
      }
      if (activeNativeSseInstance === this) {
        activeNativeSseInstance = null
        window.DSHXNative.stopEventStream().catch(() => {})
      }
    }

    _detachWithoutStop() {
      this._clearReconnectTimer()
      this.readyState = 2
      if (this._unsub) {
        try {
          this._unsub()
        } catch {
          // 忽略退订异常
        }
        this._unsub = null
      }
      if (activeNativeSseInstance === this) {
        activeNativeSseInstance = null
      }
    }

    _clearReconnectTimer() {
      if (this._reconnectTimer) {
        clearTimeout(this._reconnectTimer)
        this._reconnectTimer = null
      }
    }

    _makeEvent(type, extra) {
      const EventCtor =
        typeof window.Event === 'function' ? window.Event : typeof Event === 'function' ? Event : null
      if (EventCtor) {
        try {
          const ev = new EventCtor(type)
          if (extra) Object.assign(ev, extra)
          return ev
        } catch {
          // 回落普通事件对象
        }
      }
      return { type, target: this, currentTarget: this, ...(extra || {}) }
    }

    _makeMessageEvent(type, data, origin) {
      const textData = data === undefined || data === null ? '' : String(data)
      const originStr = String(origin || this._origin || '')
      const MsgEventCtor =
        typeof window.MessageEvent === 'function'
          ? window.MessageEvent
          : typeof MessageEvent === 'function'
            ? MessageEvent
            : null
      if (MsgEventCtor) {
        try {
          return new MsgEventCtor(type, { data: textData, origin: originStr })
        } catch {
          // 回落普通消息事件对象
        }
      }
      return {
        type,
        data: textData,
        origin: originStr,
        lastEventId: '',
        target: this,
        currentTarget: this,
      }
    }

    _startStream() {
      if (this.readyState === 2 || activeNativeSseInstance !== this) return
      window.DSHXNative.startEventStream({
        origin: this._origin,
        token: this._token,
        path: this._streamPath,
      })
        .then((res) => {
          if (this.readyState === 2 || activeNativeSseInstance !== this) return
          if (!res || res.ok === false) {
            this._handleError(0, false)
          }
        })
        .catch(() => {
          if (this.readyState === 2 || activeNativeSseInstance !== this) return
          this._handleError(0, false)
        })
    }

    _scheduleReconnect() {
      this._clearReconnectTimer()
      if (this.readyState === 2 || activeNativeSseInstance !== this) return
      if (!activeSession.origin || !activeSession.token || activeSession.origin !== this._origin) return
      const delays = [1500, 3000, 6000, 12000]
      const delay = delays[Math.min(this._reconnectAttempts, delays.length - 1)]
      this._reconnectAttempts += 1
      this._reconnectTimer = setTimeout(() => {
        this._reconnectTimer = null
        if (this.readyState === 2 || activeNativeSseInstance !== this) return
        if (!activeSession.origin || !activeSession.token || activeSession.origin !== this._origin) {
          this.close()
          return
        }
        this._token = activeSession.token
        this._startStream()
      }, delay)
      if (this._reconnectTimer && typeof this._reconnectTimer.unref === 'function') {
        this._reconnectTimer.unref()
      }
    }

    _handleError(status, allowReconnect) {
      if (this.readyState === 2 || activeNativeSseInstance !== this) return
      if (!allowReconnect) {
        this._detachWithoutStop()
      } else {
        this.readyState = 0
      }
      this.dispatchEvent(this._makeEvent('error', status ? { status } : undefined))
      if (allowReconnect && this.readyState !== 2 && activeNativeSseInstance === this) {
        this._scheduleReconnect()
      }
    }

    _handleServerEvent(ev) {
      if (!ev || this.readyState === 2 || activeNativeSseInstance !== this) return
      if (ev.origin) {
        const evOrigin = normalizeOrigin(ev.origin)
        if (evOrigin && evOrigin !== this._origin) return
      }
      const evType = String(ev.event || 'message')
      if (evType === 'open') {
        this._reconnectAttempts = 0
        this._clearReconnectTimer()
        this.readyState = 1
        this.dispatchEvent(this._makeEvent('open'))
        return
      }
      if (evType === 'error') {
        const status = Number(ev.status || 0)
        const fatalAuth = status === 401 || status === 403
        this._handleError(status, !fatalAuth)
        return
      }
      this.dispatchEvent(this._makeMessageEvent(evType, ev.data, ev.origin))
    }
  }
  NativeEventSource.CONNECTING = 0
  NativeEventSource.OPEN = 1
  NativeEventSource.CLOSED = 2

  function DshxEventSource(url, options) {
    const streamPath = resolveNativeEventSourcePath(url)
    if (streamPath) {
      return new NativeEventSource(url, streamPath, options)
    }
    if (OriginalEventSource) {
      return options !== undefined ? new OriginalEventSource(url, options) : new OriginalEventSource(url)
    }
    throw new Error('EventSource unavailable')
  }
  DshxEventSource.prototype = NativeEventSource.prototype
  DshxEventSource.CONNECTING = 0
  DshxEventSource.OPEN = 1
  DshxEventSource.CLOSED = 2
  window.EventSource = DshxEventSource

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
    // 冷启动阶段主控脚本可能晚于 consumeLaunchTarget 才填充下拉项：短时监听一次 DOM 填充，就位即切。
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
