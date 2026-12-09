/**
 * 远程访问专属能力模块（仅在经由 `/_dshx/app/` 远程网关访问时按需加载，本机桌面端零开销）：
 * 1. 顶栏主机状态胶囊：实时展示当前主机名、链路类型（局域网 / 公网隧道 / 自定义）与延迟；
 * 2. 多主机切换弹窗：读写与 `/_dshx/m/` 共享的 `dshx_mobile_hosts_v1`，一键切换多台远程电脑或配对新主机；
 * 3. 多链路测速与切换：并发探测当前主机的局域网 / 自定义 / 公网隧道延迟，一键切最快地址；
 * 4. 快捷操作：支持浏览器一键安装 PWA（beforeinstallprompt）与退出当前设备配对。
 */
(() => {
  if (!window.__DSHX_REMOTE_DESKTOP__) return

  const HOSTS_STORAGE_KEY = 'dshx_mobile_hosts_v1'
  const tr = (text, vars) => (typeof globalThis.t === 'function' ? globalThis.t(text, vars) : text)
  const esc = (value) => (typeof globalThis.escapeHtml === 'function'
    ? globalThis.escapeHtml(value)
    : String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])))

  const chipEl = document.getElementById('remoteHostChip')
  const chipDotEl = document.getElementById('remoteHostChipDot')
  const chipNameEl = document.getElementById('remoteHostChipName')
  const chipMetaEl = document.getElementById('remoteHostChipMeta')
  const dialogEl = document.getElementById('remoteHostDialog')
  const closeEl = document.getElementById('remoteHostClose')
  const reprobeEl = document.getElementById('remoteHostReprobe')
  const routesListEl = document.getElementById('remoteRoutesList')
  const hostsListEl = document.getElementById('remoteSavedHostsList')
  const addHostEl = document.getElementById('remoteAddHostBtn')
  const headerInstallEl = document.getElementById('remoteInstallBtn')
  const installPwaEl = document.getElementById('remoteInstallPwaBtn')
  const logoutEl = document.getElementById('remoteDialogLogoutBtn')
  const subtitleEl = document.getElementById('remoteHostSubtitle')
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

  if (!chipEl || !dialogEl) return

  // 已配对状态下再次点开曾用过的 `/_dshx/app/#pair=...` 链接时，静默剥离 URL 中的一次性配对参数，保持地址栏干净
  try {
    const cleanUrl = new URL(window.location.href)
    const hashParams = new URLSearchParams(String(cleanUrl.hash || '').replace(/^#/, ''))
    const pairKeys = ['pair', 'code', 'name', 'host', 'hostName', 'lan', 'tunnel', 'custom', 'server', 'handoff']
    let stripped = false
    for (const key of pairKeys) {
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

  const isMobileAppShell = () => Boolean(window.DSHXAppShell || /DSHXNativeApp\//i.test(String(navigator.userAgent || '')))
  const isStandalonePwa = () => Boolean(
    isMobileAppShell()
    || (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches)
    || window.navigator?.standalone === true,
  )

  const state = {
    host: null,
    device: null,
    hosts: [],
    routes: [],
    probing: false,
    online: true,
    currentRtt: null,
    deferredInstallPrompt: null,
    reconnectTimer: null,
    reconnectAttempts: 0,
  }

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

  function isPrivateHost(hostname) {
    const h = String(hostname || '').replace(/^\[|\]$/g, '').toLowerCase()
    if (!h) return false
    if (h === 'localhost' || h === '::1' || /^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h)) return true
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true
    return h.endsWith('.local') || h.endsWith('.lan')
  }

  function classifyEndpoint(origin, explicitType = '') {
    if (explicitType === 'lan' || explicitType === 'tunnel' || explicitType === 'custom') return explicitType
    try {
      const parsed = new URL(origin)
      const h = parsed.hostname.toLowerCase()
      if (isPrivateHost(h)) return 'lan'
      if (h.endsWith('.trycloudflare.com')) return 'tunnel'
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

  function loadSavedHosts() {
    try {
      const parsed = JSON.parse(localStorage.getItem(HOSTS_STORAGE_KEY) || '[]')
      if (!Array.isArray(parsed)) return []
      return parsed.filter((item) => item && typeof item === 'object' && (item.hostId || item.activeEndpoint))
    } catch {
      return []
    }
  }

  function saveHosts(hosts) {
    state.hosts = hosts
    try {
      localStorage.setItem(HOSTS_STORAGE_KEY, JSON.stringify(hosts.slice(0, 16)))
    } catch {
      // 忽略隐私模式存储限制
    }
  }

  function upsertHostRecord(hostInfo) {
    const curOrigin = normalizeOrigin(location.origin)
    const hostId = String(hostInfo?.hostId || curOrigin).trim()
    const hostName = String(hostInfo?.hostName || location.hostname || 'DSH-X').trim()
    const eps = hostInfo?.endpoints || {}
    const nextEndpoints = {
      lan: normalizeOrigin(eps.lan),
      custom: normalizeOrigin(eps.custom),
      tunnel: normalizeOrigin(eps.tunnel),
    }
    const list = loadSavedHosts()
    const idx = list.findIndex((item) =>
      (hostId && item.hostId === hostId)
      || (curOrigin && [item.activeEndpoint, item.endpoints?.lan, item.endpoints?.custom, item.endpoints?.tunnel]
        .map(normalizeOrigin).includes(curOrigin)),
    )
    const prev = idx >= 0 ? list[idx] : {}
    const merged = {
      hostId: hostId || prev.hostId || curOrigin,
      hostName: hostName || prev.hostName || 'DSH-X',
      activeEndpoint: curOrigin || normalizeOrigin(prev.activeEndpoint),
      endpoints: {
        lan: nextEndpoints.lan || normalizeOrigin(prev.endpoints?.lan),
        custom: nextEndpoints.custom || normalizeOrigin(prev.endpoints?.custom),
        tunnel: nextEndpoints.tunnel || normalizeOrigin(prev.endpoints?.tunnel),
      },
      updatedAt: Date.now(),
    }
    if (idx >= 0) list[idx] = merged
    else list.unshift(merged)
    saveHosts(list)
    return merged
  }

  function buildCandidateRoutes() {
    const curOrigin = normalizeOrigin(location.origin)
    const eps = state.host?.endpoints || {}
    const seen = new Set()
    const out = []
    const push = (rawUrl, explicitType = '') => {
      const url = normalizeOrigin(rawUrl)
      if (!url || seen.has(url)) return
      seen.add(url)
      out.push({
        url,
        type: classifyEndpoint(url, explicitType),
        isCurrent: url === curOrigin,
        status: 'pending',
        rttMs: null,
      })
    }
    if (curOrigin) {
      const curType = curOrigin === normalizeOrigin(eps.lan) ? 'lan'
        : curOrigin === normalizeOrigin(eps.tunnel) ? 'tunnel'
          : curOrigin === normalizeOrigin(eps.custom) ? 'custom'
            : ''
      push(curOrigin, curType)
    }
    push(eps.lan, 'lan')
    push(eps.custom, 'custom')
    push(eps.tunnel, 'tunnel')
    return out
  }

  function isMixedContentBlocked(targetOrigin) {
    return location.protocol === 'https:' && String(targetOrigin || '').startsWith('http://')
  }

  async function probeRoute(route) {
    if (isMixedContentBlocked(route.url)) {
      return { ...route, status: 'mixed-content', rttMs: null }
    }
    const started = performance.now()
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    const timer = controller ? setTimeout(() => controller.abort(), 3500) : null
    try {
      const res = await fetch(`${route.url}/_dshx/api/health`, {
        method: 'GET',
        cache: 'no-store',
        mode: route.isCurrent ? 'same-origin' : 'cors',
        ...(controller ? { signal: controller.signal } : {}),
      })
      const rttMs = Math.max(1, Math.round(performance.now() - started))
      if (!res.ok) return { ...route, status: 'offline', rttMs: null }
      const data = await res.json().catch(() => null)
      if (!data || data.ok !== true) return { ...route, status: 'offline', rttMs: null }
      if (state.host?.hostId && data.hostId && data.hostId !== state.host.hostId) {
        return { ...route, status: 'mismatch', rttMs: null }
      }
      return { ...route, status: 'ok', rttMs }
    } catch {
      return { ...route, status: 'offline', rttMs: null }
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  function syncInstallButtons() {
    const showInstall = !isStandalonePwa()
    if (headerInstallEl) headerInstallEl.hidden = !showInstall
    if (installPwaEl) installPwaEl.hidden = !showInstall
  }

  function findStableHttpsUrl() {
    const eps = state.host?.endpoints || {}
    for (const raw of [eps.custom, eps.tunnel]) {
      const clean = normalizeOrigin(raw)
      if (clean && clean.startsWith('https://') && !clean.includes('.trycloudflare.com')) {
        return clean
      }
    }
    return ''
  }

  /**
   * 切换到当前主机的另一条访问链路（局域网 ↔ 公网隧道 ↔ 自定义域名）：
   * 浏览器 HttpOnly 会话 Cookie 严格按 Origin 隔离，裸跳新域名会被当成未配对而落回配对页。
   * 这里先向当前 Origin 申请 30s 一次性交接票据，通过 URL fragment（#handoff=，不进代理/Cloudflare 日志）
   * 带到目标 Origin 自动兑换同一设备的 Cookie，实现无感切链路。
   */
  async function navigateToHostRoute(targetOrigin, triggerBtn = null) {
    const clean = normalizeOrigin(targetOrigin)
    if (!clean) return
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

  function closePwaDialog() {
    if (!pwaDialogEl) return
    if (typeof globalThis.hideDialog === 'function') void globalThis.hideDialog(pwaDialogEl)
    else pwaDialogEl.hidden = true
  }

  function openPwaGuideDialog() {
    if (!pwaDialogEl) return
    const ua = String(navigator.userAgent || '')
    const isIos = /iPhone|iPad|iPod/i.test(ua) || (/Macintosh/i.test(ua) && navigator.maxTouchPoints > 1)
    const isAndroid = /Android/i.test(ua)
    const isHttps = location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1'
    const isTempTunnel = location.hostname.toLowerCase().endsWith('.trycloudflare.com')
    const stableHttps = findStableHttpsUrl()

    let title = tr('安装 DSH-X 应用')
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
    if (pwaStepsEl) {
      pwaStepsEl.innerHTML = steps.map((step) => `<li>${esc(step)}</li>`).join('')
    }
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
    if (typeof globalThis.showDialog === 'function') globalThis.showDialog(pwaDialogEl)
    else pwaDialogEl.hidden = false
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

  function renderChip() {
    const curOrigin = normalizeOrigin(location.origin)
    const curRoute = state.routes.find((r) => r.isCurrent) || { type: classifyEndpoint(curOrigin), status: state.online ? 'ok' : 'offline', rttMs: state.currentRtt }
    const hostName = state.host?.hostName || location.hostname || 'DSH-X'
    chipNameEl.textContent = hostName
    const kind = routeLabel(curRoute.type)
    const rttText = typeof curRoute.rttMs === 'number' ? ` ${curRoute.rttMs}ms` : ''
    chipMetaEl.textContent = state.probing && curRoute.rttMs === null ? tr('测速中…') : `${kind}${rttText}`
    const status = state.probing && !state.online ? 'probing' : (state.online ? 'ok' : 'offline')
    chipEl.dataset.state = status
    if (chipDotEl) chipDotEl.dataset.state = status
    chipEl.hidden = false
  }

  function renderDialog() {
    if (subtitleEl) {
      const devName = state.device?.deviceName ? ` · ${state.device.deviceName}` : ''
      subtitleEl.textContent = `${state.host?.hostName || location.hostname || 'DSH-X'}${devName}`
    }
    if (reprobeEl) reprobeEl.disabled = state.probing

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
          const actionHtml = route.isCurrent
            ? `<span class="remote-shell-current">${esc(tr('当前'))}</span>`
            : `<button type="button" class="ghost remote-shell-btn" data-switch-route="${esc(route.url)}" ${route.status === 'offline' || route.status === 'mismatch' ? 'disabled' : ''}>${esc(route.status === 'mixed-content' ? tr('直接打开') : tr('切换'))}</button>`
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

    // 2. 已保存的远程主机列表（跨设备一键切换）
    if (hostsListEl) {
      const curOrigin = normalizeOrigin(location.origin)
      const curHostId = String(state.host?.hostId || '')
      const hosts = state.hosts
      if (!hosts.length) {
        hostsListEl.innerHTML = `<div class="remote-shell-empty">${esc(tr('当前仅配对了这台主机'))}</div>`
      } else {
        hostsListEl.innerHTML = hosts.map((item) => {
          const ep = normalizeOrigin(item.activeEndpoint || item.endpoints?.custom || item.endpoints?.tunnel || item.endpoints?.lan)
          const isCurrent = Boolean(
            (curHostId && item.hostId === curHostId)
            || (curOrigin && [item.activeEndpoint, item.endpoints?.lan, item.endpoints?.custom, item.endpoints?.tunnel]
              .map(normalizeOrigin).includes(curOrigin)),
          )
          const actions = isCurrent
            ? `<span class="remote-shell-current">${esc(tr('当前'))}</span>`
            : `${ep ? `<button type="button" class="ghost remote-shell-btn" data-switch-host="${esc(ep)}">${esc(tr('切换'))}</button>` : ''}
               <button type="button" class="ghost icon-btn remote-shell-del" data-remove-host="${esc(item.hostId || ep)}" title="${esc(tr('移除记录'))}" aria-label="${esc(tr('移除记录'))}"><svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-trash-2"/></svg></button>`
          return `<div class="remote-shell-row${isCurrent ? ' is-current' : ''}">
            <div class="remote-shell-row-main">
              <div class="remote-shell-row-title"><strong>${esc(item.hostName || ep || 'DSH-X')}</strong></div>
              <div class="remote-shell-row-url">${esc(ep || tr('未记录地址'))}</div>
            </div>
            <div class="remote-shell-row-actions">${actions}</div>
          </div>`
        }).join('')

        hostsListEl.querySelectorAll('[data-switch-host]').forEach((btn) => {
          btn.onclick = () => {
            const target = normalizeOrigin(btn.dataset.switchHost)
            if (target) location.href = `${target}/_dshx/app/`
          }
        })
        hostsListEl.querySelectorAll('[data-remove-host]').forEach((btn) => {
          btn.onclick = () => {
            const id = String(btn.dataset.removeHost || '')
            const next = state.hosts.filter((h) => String(h.hostId || normalizeOrigin(h.activeEndpoint)) !== id)
            saveHosts(next)
            renderDialog()
          }
        })
      }
    }

    syncInstallButtons()
  }

  function syncOfflineBanner() {
    if (!offlineBannerEl) return
    offlineBannerEl.hidden = state.online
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
    const delays = [4000, 7000, 12000, 20000]
    const delay = delays[Math.min(state.reconnectAttempts, delays.length - 1)]
    state.reconnectAttempts += 1
    state.reconnectTimer = setTimeout(() => {
      state.reconnectTimer = null
      if (!state.online) void refreshRemoteInfo({ probeAll: false })
    }, delay)
  }

  async function refreshRemoteInfo({ probeAll = false } = {}) {
    const wasOffline = !state.online
    state.probing = true
    renderChip()
    if (!dialogEl.hidden) renderDialog()
    const started = performance.now()
    try {
      const res = await fetch('/_dshx/api/me', { credentials: 'same-origin', cache: 'no-store' })
      if (res.status === 401) {
        clearReconnectTimer()
        if (typeof window.DSHXAppShell?.openHosts === 'function') {
          window.DSHXAppShell.openHosts()
        } else if (location.pathname === '/_dshx/app/' && !location.search && !location.hash) {
          location.reload()
        } else {
          location.replace('/_dshx/app/')
        }
        return
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const data = await res.json()
      state.online = true
      state.reconnectAttempts = 0
      clearReconnectTimer()
      syncOfflineBanner()
      state.currentRtt = Math.max(1, Math.round(performance.now() - started))
      state.device = data.device || null
      state.host = data.host || null
      if (state.host) upsertHostRecord(state.host)
      else state.hosts = loadSavedHosts()
      state.routes = buildCandidateRoutes()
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
        const results = await Promise.all(state.routes.map((route) => probeRoute(route)))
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

  function openDialog() {
    state.hosts = loadSavedHosts()
    if (!state.routes.length) state.routes = buildCandidateRoutes()
    if (typeof globalThis.showDialog === 'function') globalThis.showDialog(dialogEl)
    else dialogEl.hidden = false
    renderDialog()
    void refreshRemoteInfo({ probeAll: true })
  }

  function closeDialog() {
    if (typeof globalThis.hideDialog === 'function') void globalThis.hideDialog(dialogEl)
    else dialogEl.hidden = true
  }

  chipEl.onclick = openDialog
  if (closeEl) closeEl.onclick = closeDialog
  dialogEl.addEventListener('click', (event) => {
    if (event.target === dialogEl) closeDialog()
  })
  if (reprobeEl) {
    reprobeEl.onclick = () => void refreshRemoteInfo({ probeAll: true })
  }
  if (addHostEl) {
    addHostEl.onclick = () => {
      if (typeof window.DSHXAppShell?.openHosts === 'function') {
        window.DSHXAppShell.openHosts()
        return
      }
      location.href = '/_dshx/app/?add=1'
    }
  }
  if (headerInstallEl) {
    headerInstallEl.onclick = () => void triggerPwaInstall()
  }
  if (installPwaEl) {
    installPwaEl.onclick = () => {
      closeDialog()
      void triggerPwaInstall()
    }
  }
  if (pwaCloseEl) pwaCloseEl.onclick = closePwaDialog
  if (pwaOkEl) pwaOkEl.onclick = closePwaDialog
  pwaDialogEl?.addEventListener('click', (event) => {
    if (event.target === pwaDialogEl) closePwaDialog()
  })
  if (logoutEl) {
    logoutEl.onclick = () => {
      closeDialog()
      document.getElementById('remoteLogoutBtn')?.click()
    }
  }
  if (reconnectRetryEl) {
    reconnectRetryEl.onclick = () => {
      state.reconnectAttempts = 0
      void refreshRemoteInfo({ probeAll: false })
    }
  }
  if (reconnectSwitchEl) {
    reconnectSwitchEl.onclick = () => openDialog()
  }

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
      void refreshRemoteInfo({ probeAll: false })
    }
  })
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && !state.online) {
      state.reconnectAttempts = 0
      void refreshRemoteInfo({ probeAll: false })
    }
  })

  // 在 /_dshx/app/ 也确保已注册 Service Worker（作用域限定 /_dshx/，绝不拦截根路径上游 dsh），
  // 覆盖 manifest.start_url = '/_dshx/app/' 以满足桌面与手机浏览器 PWA 安装条件
  if (!isStandalonePwa() && 'serviceWorker' in navigator) {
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

  // 首次加载拉取当前远程主机信息与链路延迟，并同步到已保存主机列表
  state.hosts = loadSavedHosts()
  syncInstallButtons()
  void refreshRemoteInfo({ probeAll: false })
})()
