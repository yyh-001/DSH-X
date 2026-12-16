// 首页启动项列表里的「远端设备」行：读 /api/federation/overview（服务端内存实时快照，零轮询）。
// 每次对端通过双向加密 WS 推送变更时，本机 SSE 触发 onFederationStateSignal() 实时重绘；
// 点击「打开」会由本机在 127.0.0.1 开固定回环透明代理端口，直接走 /api/open 进入内置标签页。
(() => {
  const tr = (zh, vars) => (typeof t === 'function' ? t(zh, vars) : zh)
  const reportError = (error) => {
    const msg = error instanceof Error ? error.message : String(error || '操作失败')
    if (typeof globalThis.notifyError === 'function') globalThis.notifyError(new Error(msg))
    else if (typeof globalThis.notify === 'function') globalThis.notify(msg)
  }
  const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[ch]))

  const state = { overview: null, loading: false, pending: false, throttleTimer: null }

  /**
   * 远端启动项对应的运行实例：
   * 优先按对端快照给的精确 runningKey 匹配（多目录 / 同 profile 不串行），
   * 仅当老快照没有 runningKey 时才回退到 profile + version。
   */
  function instanceOf(launch, instances) {
    const list = Array.isArray(instances) ? instances : []
    if (launch.runningKey) {
      const exact = list.find((inst) => (
        inst
        && inst.key === launch.runningKey
        && (inst.status === 'running' || inst.status === 'starting' || inst.status === 'stopping')
      ))
      if (exact) return exact
    }
    return list.find((inst) => (
      inst
      && inst.profile === launch.profile
      && (launch.version === 'auto' || inst.version === launch.version)
      && (inst.status === 'running' || inst.status === 'starting' || inst.status === 'stopping')
    )) || null
  }

  function statusOf(instance) {
    if (!instance) return ''
    if (instance.status === 'starting') return 'starting'
    if (instance.status === 'stopping') return 'stopping'
    return 'running'
  }

  function rowMarkup(device, launch) {
    const instance = instanceOf(launch, device.instances)
    const status = statusOf(instance)
    const running = Boolean(instance) && (instance.status === 'running' || instance.status === 'starting')
    const deviceName = device.name || device.deviceId
    const version = launch.version === 'auto' ? tr('自动') : String(launch.version || '')
    const key = `fed:${device.deviceId}:${launch.id}`
    const title = `${deviceName} · ${launch.name || ''}`
    const meta = [
      version ? `<span class="launch-meta-version">${esc(version)}</span>` : '',
      launch.profile ? `<span class="launch-meta-home">${esc(launch.profile)}</span>` : '',
      `<span class="launch-meta-home" title="${esc(deviceName)}">${esc(deviceName)}</span>`,
    ].filter(Boolean).join('<span class="launch-meta-sep" aria-hidden="true">·</span>')
    const action = running
      ? `<button class="primary icon-btn launch-primary" type="button" data-fed-action="open" data-fed-device="${esc(device.deviceId)}" data-fed-key="${esc(instance.key)}" title="${esc(tr('打开'))}" aria-label="${esc(tr('打开'))}"><svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-external-link"/></svg></button>`
      : `<button class="primary icon-btn launch-primary" type="button" data-fed-action="start" data-fed-device="${esc(device.deviceId)}" data-fed-launch="${esc(launch.id)}" title="${esc(tr('启动'))}" aria-label="${esc(tr('启动'))}"><svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5.5a1 1 0 0 1 1.5-.86l10 6.5a1 1 0 0 1 0 1.72l-10 6.5A1 1 0 0 1 8 18.5Z"/></svg></button>`
    const manage = instance
      ? `<button class="launch-edit launch-log" type="button" data-fed-action="logs" data-fed-device="${esc(device.deviceId)}" data-fed-key="${esc(instance.key)}" data-fed-title="${esc(launch.name || '')}" title="${esc(tr('查看远端日志'))}" aria-label="${esc(tr('查看远端日志'))}"><svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-file-text"/></svg></button>
         <button class="icon-btn launch-action" type="button" data-fed-action="restart" data-fed-device="${esc(device.deviceId)}" data-fed-key="${esc(instance.key)}" title="${esc(tr('重启'))}" aria-label="${esc(tr('重启'))}"><svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-rotate-cw"/></svg></button>
         <button class="icon-btn launch-action launch-stop" type="button" data-fed-action="stop" data-fed-device="${esc(device.deviceId)}" data-fed-key="${esc(instance.key)}" title="${esc(tr('停止'))}" aria-label="${esc(tr('停止'))}"><svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-square"/></svg></button>`
      : ''
    return `<div class="launch-preset launch-preset-fed" data-launch-fed="1" data-launch-key="${esc(key)}"${status ? ` data-status="${status}"` : ''}>
      <button class="launch-app-icon" type="button" data-fed-action="focus" data-fed-device="${esc(device.deviceId)}" title="${esc(title)}" aria-label="${esc(title)}">
        <svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-app-window"/></svg>
        ${status ? '<span class="launch-status-dot" aria-hidden="true"></span>' : ''}
      </button>
      <span class="launch-preset-copy">
        <span class="launch-preset-heading">
          <span class="launch-preset-name">${esc(launch.name || tr('未命名启动项'))}</span>
          <span class="launch-tag launch-tag-fed" title="${esc(deviceName)}">${esc(deviceName)}</span>
        </span>
        <span class="launch-preset-meta" title="${esc(title)}">${meta}</span>
      </span>
      <span class="launch-actions">${manage}
        <span class="launch-open">${action}</span>
      </span>
    </div>`
  }

  function markup() {
    const overview = state.overview
    if (!overview?.enabled) return ''
    const devices = Array.isArray(overview.devices) ? overview.devices : []
    const rows = []
    for (const device of devices) {
      if (!device?.online) continue
      for (const launch of device.launches || []) {
        rows.push(rowMarkup(device, launch))
      }
    }
    return rows.join('')
  }

  async function refresh({ silent = true, force = false } = {}) {
    // 未配对的远程桌面外壳没有管理页鉴权，直接跳过避免无意义的 401
    if (window.__DSHX_REMOTE_UNPAIRED__) return
    if (state.loading) {
      state.pending = true
      return
    }
    state.loading = true
    try {
      const res = await fetch(`/api/federation/overview${force ? '?refresh=1' : ''}`, { cache: 'no-store' })
      if (res.ok) {
        state.overview = await res.json()
        globalThis.refreshLaunchHome?.()
      }
    } catch (error) {
      if (!silent) reportError(error)
    } finally {
      state.loading = false
      if (state.pending) {
        state.pending = false
        void refresh({ silent: true })
      }
    }
  }

  /** SSE 推送触发的防抖刷新：把高频状态变更合并到 250ms 内一次拉取。 */
  function onStateSignal() {
    if (window.__DSHX_REMOTE_UNPAIRED__) return
    if (state.throttleTimer) return
    state.throttleTimer = setTimeout(() => {
      state.throttleTimer = null
      void refresh({ silent: true })
      globalThis.federationUi?.onSignal?.()
    }, 250)
  }

  async function runAction(button, payload) {
    const deviceId = button.dataset.fedDevice
    const action = button.dataset.fedAction
    if (!deviceId) return
    button.disabled = true
    try {
      const res = await fetch(`/api/federation/devices/${encodeURIComponent(deviceId)}/${action}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
      await refresh({ silent: true })
    } catch (error) {
      button.disabled = false
      reportError(error)
    }
  }

  /**
   * 打开远端实例：本机在 127.0.0.1 上为该远端实例开透明回环代理端口，
   * 直接交给 /api/open 走内置标签页或独立窗口（浏览器模式退化为新窗口）。
   */
  async function openRemote(button) {
    const deviceId = button.dataset.fedDevice
    const key = button.dataset.fedKey
    if (!deviceId || !key) return
    button.disabled = true
    try {
      const res = await fetch(`/api/federation/devices/${encodeURIComponent(deviceId)}/open`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ key }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok || !data.url) throw new Error(data.error || `HTTP ${res.status}`)
      const opened = await fetch('/api/open', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: data.url }),
      }).catch(() => null)
      if (!opened || !opened.ok) {
        const win = window.open(data.url, '_blank', 'noopener')
        if (!win) throw new Error(tr('打开失败，请检查对端是否仍在线'))
      }
    } catch (error) {
      reportError(error)
    } finally {
      button.disabled = false
    }
  }

  let logOverlay = null
  let logKeyHandler = null

  function closeLogs() {
    if (logKeyHandler) {
      document.removeEventListener('keydown', logKeyHandler)
      logKeyHandler = null
    }
    if (logOverlay) {
      logOverlay.remove()
      logOverlay = null
    }
  }

  async function openLogs(button) {
    const deviceId = button.dataset.fedDevice
    const key = button.dataset.fedKey
    if (!deviceId || !key) return
    closeLogs()
    const overlay = document.createElement('div')
    overlay.className = 'fed-log-overlay'
    const card = document.createElement('div')
    card.className = 'fed-log-card'
    card.setAttribute('role', 'dialog')
    card.setAttribute('aria-modal', 'true')
    const head = document.createElement('div')
    head.className = 'fed-log-head'
    const title = document.createElement('span')
    title.textContent = `${button.dataset.fedTitle || ''} · ${tr('远端日志')}`
    const close = document.createElement('button')
    close.type = 'button'
    close.className = 'ghost icon-btn'
    close.title = tr('关闭')
    close.setAttribute('aria-label', tr('关闭'))
    close.textContent = '×'
    close.onclick = () => closeLogs()
    head.append(title, close)
    const body = document.createElement('pre')
    body.className = 'fed-log-body'
    body.textContent = tr('正在加载…')
    card.append(head, body)
    overlay.append(card)
    overlay.addEventListener('click', (event) => {
      if (event.target === overlay) closeLogs()
    })
    logKeyHandler = (event) => {
      if (event.key === 'Escape') closeLogs()
    }
    document.addEventListener('keydown', logKeyHandler)
    document.body.append(overlay)
    logOverlay = overlay
    try {
      const res = await fetch(`/api/federation/devices/${encodeURIComponent(deviceId)}/logs?key=${encodeURIComponent(key)}&limit=300`, { cache: 'no-store' })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
      const lines = Array.isArray(data.lines) ? data.lines : []
      body.textContent = lines.length ? lines.join('\n') : tr('没有日志。')
      body.scrollTop = body.scrollHeight
    } catch (error) {
      body.textContent = tr('加载日志失败：{error}', { error: String(error?.message || error) })
    }
  }

  document.addEventListener('click', (event) => {
    const button = event.target.closest?.('[data-fed-action]')
    if (!button) return
    const action = button.dataset.fedAction
    if (action === 'focus') return
    event.preventDefault()
    if (action === 'open') {
      void openRemote(button)
      return
    }
    if (action === 'logs') {
      void openLogs(button)
      return
    }
    if (action === 'start') {
      void runAction(button, { launchId: button.dataset.fedLaunch })
      return
    }
    if (action === 'stop' || action === 'restart') {
      void runAction(button, { key: button.dataset.fedKey })
    }
  })

  globalThis.federationLaunchMarkup = markup
  globalThis.refreshFederationOverview = refresh
  globalThis.onFederationStateSignal = onStateSignal

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void refresh({ silent: true })
  })
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => void refresh({ silent: true }), { once: true })
  } else {
    void refresh({ silent: true })
  }
})()
