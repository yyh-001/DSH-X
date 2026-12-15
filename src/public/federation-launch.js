// 首页启动项列表里的「远端设备」行：读 /api/federation/overview，把各对端 core 的启动项
// 渲染成和本机一样的行。只读 + 启停/重启；打开远端实例页要等 open-ticket（P2 下一步）。
// 排序、编辑、删除都不在这里：远端条目交给对端自己管，本机只做操作入口。
(() => {
  const tr = (zh, vars) => (typeof t === 'function' ? t(zh, vars) : zh)
  const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[ch]))
  const POLL_MS = 12_000
  const state = { overview: null, loading: false, lastAt: 0 }

  /** 远端启动项对应的运行实例：auto 版本按 profile 找，钉死版本要版本也一致。 */
  function instanceOf(launch, instances) {
    return (instances || []).find((inst) => (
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

  /** index.html 的 paintLaunchHome 会把它拼在本机启动项后面；没开/没设备时返回空串。 */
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
    if (state.loading) return
    state.loading = true
    try {
      const res = await fetch(`/api/federation/overview${force ? '?refresh=1' : ''}`, { cache: 'no-store' })
      if (res.ok) {
        state.overview = await res.json()
        state.lastAt = Date.now()
        globalThis.refreshLaunchHome?.()
      }
    } catch (error) {
      if (!silent) globalThis.notify?.(String(error?.message || error))
    } finally {
      state.loading = false
    }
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
      // 远端启停有延迟：先刷新一次让状态点尽快变，再等一次覆盖启动完成
      setTimeout(() => { void refresh({ force: true }) }, 900)
      setTimeout(() => { void refresh({ force: true }) }, 3000)
    } catch (error) {
      button.disabled = false
      globalThis.notify?.(String(error?.message || error))
    }
  }

  /**
   * 打开远端实例：先向对端要一次性票据，再让本机外壳用 /api/open 开内置标签页。
   * 票据由对端兑换成受限设备 Cookie 后 303 到实例页；浏览器模式下 /api/open 不可用就新窗口打开。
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
      globalThis.notify?.(String(error?.message || error))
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

  /** 远端启动项日志：走本机的 fed 日志代理，弹一个只读的轻量对话框。 */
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

  // 首页空闲时低频同步：服务端有 8 秒缓存，12 秒一轮不会打穿对端
  setInterval(() => {
    if (document.visibilityState === 'visible') void refresh()
  }, POLL_MS)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void refresh()
  })
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => void refresh(), { once: true })
  } else {
    void refresh()
  }
})()
