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

  function findDevice(deviceId) {
    const devices = Array.isArray(state.overview?.devices) ? state.overview.devices : []
    return devices.find((device) => device?.deviceId === deviceId) || null
  }

  function findLaunch(device, launchId) {
    const launches = Array.isArray(device?.launches) ? device.launches : []
    return launches.find((launch) => launch?.id === launchId) || null
  }

  /**
   * 读取对端完整 /api/state：首页快照里的启动项只有摘要，
   * 管理实例、看日志、编辑启动项都需要 environment / dshHome / icon 等原始字段。
   */
  async function fetchPeerState(deviceId) {
    const res = await fetch('/api/state', {
      cache: 'no-store',
      headers: { 'x-dsh-connection': deviceId },
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
    return data
  }

  async function resolveLaunchEntry(device, launch) {
    const deviceId = device?.deviceId || ''
    if (!deviceId || !launch?.id) throw new Error(tr('这个启动项已不存在，请刷新后重试'))
    const snap = await fetchPeerState(deviceId)
    const preset = (Array.isArray(snap?.launchPresets) ? snap.launchPresets : [])
      .find((item) => item && item.id === launch.id) || null
    if (!preset) throw new Error(tr('这个启动项已不存在，请刷新后重试'))
    const instances = Array.isArray(snap?.instances) ? snap.instances : []
    const active = (inst) => Boolean(inst) && (inst.status === 'running' || inst.status === 'starting')
    // /api/state 的实例字段叫 remoteKey；互通快照里的摘要叫 key，两种都认。
    let running = launch.runningKey
      ? instances.find((inst) => active(inst) && (inst.key === launch.runningKey || inst.remoteKey === launch.runningKey))
      : null
    if (!running && (preset.version === 'auto' || launch.version === 'auto' || !preset.version)) {
      running = instances.find((inst) => active(inst) && inst.profile === (preset.profile || launch.profile)) || null
    }
    return {
      ...preset,
      id: launch.id,
      name: preset.name || launch.name || '',
      version: preset.version || launch.version || 'auto',
      profile: preset.profile || launch.profile || 'web',
      backend: preset.backend || 'local',
      dshHome: preset.dshHome || snap?.dshHome || '',
      // fedDeviceId 不叫 connectionId：对端启动项自己可能是 WSL/SSH，那个 connectionId 属于对端本机连接。
      fedDeviceId: deviceId,
      fedDeviceName: device.name || deviceId,
      fedRunningVersion: running?.version || '',
      runningKey: launch.runningKey || '',
      autoLaunch: launch.autoLaunch !== undefined ? Boolean(launch.autoLaunch) : preset.autoLaunch,
    }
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
    // 与首页本机启动项同权：管理实例、看日志、编辑启动项始终可用；运行中再加重启/停止。
    const manage = `<button class="launch-edit launch-plugins" type="button" data-fed-action="manage" data-fed-device="${esc(device.deviceId)}" data-fed-launch="${esc(launch.id)}" title="${esc(tr('管理实例'))}" aria-label="${esc(tr('管理实例'))}"><svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-package"/></svg></button>
         <button class="launch-edit launch-log" type="button" data-fed-action="logs" data-fed-device="${esc(device.deviceId)}" data-fed-launch="${esc(launch.id)}"${instance ? ` data-fed-key="${esc(instance.key)}"` : ''} data-fed-title="${esc(launch.name || '')}" title="${esc(tr('查看 {name} 的日志', { name: launch.name || '' }))}" aria-label="${esc(tr('查看 {name} 的日志', { name: launch.name || '' }))}"><svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-file-text"/></svg></button>
         <button class="launch-edit" type="button" data-fed-action="edit" data-fed-device="${esc(device.deviceId)}" data-fed-launch="${esc(launch.id)}" title="${esc(tr('编辑 {name}', { name: launch.name || '' }))}" aria-label="${esc(tr('编辑 {name}', { name: launch.name || '' }))}"><svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-pencil"/></svg></button>`
      + (running
        ? `<button class="icon-btn launch-action" type="button" data-fed-action="restart" data-fed-device="${esc(device.deviceId)}" data-fed-key="${esc(instance.key)}" title="${esc(tr('重启'))}" aria-label="${esc(tr('重启'))}"><svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-rotate-cw"/></svg></button>
         <button class="icon-btn launch-action launch-stop" type="button" data-fed-action="stop" data-fed-device="${esc(device.deviceId)}" data-fed-key="${esc(instance.key)}" title="${esc(tr('停止'))}" aria-label="${esc(tr('停止'))}"><svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-square"/></svg></button>`
        : '')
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
    // 窗口隐藏时后续也没有可见更新，等切回前台由 visibilitychange 刷新即可。
    if (typeof document !== 'undefined' && document.hidden) return
    if (state.throttleTimer) return
    state.throttleTimer = setTimeout(() => {
      state.throttleTimer = null
      if (typeof document !== 'undefined' && document.hidden) return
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

  async function openLogsFallback(button, entry) {
    const deviceId = button.dataset.fedDevice
    if (!deviceId || !entry?.id) return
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
    title.textContent = `${button.dataset.fedTitle || entry.name || ''} · ${tr('远端日志')}`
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
      const res = await fetch(`/api/launch-log?id=${encodeURIComponent(entry.id)}`, {
        cache: 'no-store',
        headers: { 'x-dsh-connection': deviceId },
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
      body.textContent = String(data.text || '').trim() ? String(data.text) : tr('还没有日志')
      body.scrollTop = body.scrollHeight
    } catch (error) {
      body.textContent = tr('加载日志失败：{error}', { error: String(error?.message || error) })
    }
  }

  async function openLogs(button, launchHint = null) {
    const deviceId = button.dataset.fedDevice
    const launchId = button.dataset.fedLaunch || launchHint?.id
    if (!deviceId || !launchId) return
    const device = findDevice(deviceId) || (launchHint ? { deviceId, name: launchHint.fedDeviceName || '' } : null)
    const launch = launchHint || findLaunch(device, launchId)
    if (!launch) {
      reportError(new Error(tr('这个启动项已不存在，请刷新后重试')))
      return
    }
    button.disabled = true
    let entry
    try {
      entry = await resolveLaunchEntry(device, launch)
    } catch {
      // 完整状态暂时取不到也照样打开日志弹窗拿具体报错，别在这里先吞掉原因。
      entry = {
        id: launch.id,
        name: launch.name || '',
        version: launch.version || 'auto',
        profile: launch.profile || 'web',
        backend: 'local',
        fedDeviceId: deviceId,
        fedDeviceName: device?.name || deviceId,
      }
    } finally {
      button.disabled = false
    }
    if (typeof globalThis.openLaunchLog === 'function') {
      await globalThis.openLaunchLog(entry)
      return
    }
    await openLogsFallback(button, entry)
  }

  /** 管理实例 / 编辑启动项：先拿对端完整启动项，再复用本机同一套实例弹窗与编辑框。 */
  async function openManageOrEdit(button, action, launchHint = null) {
    const deviceId = button.dataset.fedDevice
    const launchId = button.dataset.fedLaunch || launchHint?.id
    const device = findDevice(deviceId) || (launchHint ? { deviceId, name: launchHint.fedDeviceName || '' } : null)
    const launch = launchHint || findLaunch(device, launchId)
    if (!device || !launch) {
      reportError(new Error(tr('这个启动项已不存在，请刷新后重试')))
      return
    }
    button.disabled = true
    try {
      const entry = await resolveLaunchEntry(device, launch)
      if (action === 'manage') {
        if (typeof globalThis.openEnvironmentDetail !== 'function') throw new Error(tr('刷新页面'))
        const envId = entry.environment || entry.environmentId || ''
        const target = envId ? envId : { profile: entry.profile || 'web', home: entry.dshHome || '' }
        await globalThis.openEnvironmentDetail(target, entry)
        return
      }
      if (typeof globalThis.openEnvLaunchConfig !== 'function') throw new Error(tr('刷新页面'))
      await globalThis.openEnvLaunchConfig(entry)
    } catch (error) {
      reportError(error)
    } finally {
      button.disabled = false
    }
  }

  document.addEventListener('click', (event) => {
    const button = event.target.closest?.('[data-fed-action]')
    if (!button) return
    const action = button.dataset.fedAction
    if (action === 'focus') return
    event.preventDefault()
    if (action === 'manage' || action === 'edit') {
      void openManageOrEdit(button, action)
      return
    }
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
  // 「远程设备」页展开对端启动项时也用同一套动作：复用首页的实例弹窗、日志弹窗与启动项编辑框。
  globalThis.federationLaunchAction = async (deviceId, launch, action, button = null, deviceName = '') => {
    if (!deviceId || !launch?.id) return
    const target = button || { dataset: {}, disabled: false }
    target.dataset.fedDevice = deviceId
    target.dataset.fedLaunch = launch.id
    const hint = { ...launch, fedDeviceName: deviceName || launch.fedDeviceName || findDevice(deviceId)?.name || '' }
    if (action === 'logs') await openLogs(target, hint)
    else if (action === 'manage' || action === 'edit') await openManageOrEdit(target, action, hint)
  }
  // 实例页/启动项配置按设备作用域管理时需要同一份互通设备清单；不能等设置里的互通页脚本加载过才有。
  globalThis.federationLaunchDevices = () => {
    const devices = Array.isArray(state.overview?.devices) ? state.overview.devices : []
    return devices.map((device) => ({
      deviceId: device.deviceId,
      name: device.name || device.deviceId,
      online: Boolean(device.online),
      transport: device.transport || '',
      version: device.version || '',
      error: device.error || '',
    }))
  }

  document.addEventListener('visibilitychange', () => {
    if (window.__fedEntryEnabled === false) return
    if (document.visibilityState === 'visible') void refresh({ silent: true })
  })
  if (window.__fedEntryEnabled !== false) {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => {
        if (window.__fedEntryEnabled !== false) void refresh({ silent: true })
      }, { once: true })
    } else {
      void refresh({ silent: true })
    }
  }
})()
