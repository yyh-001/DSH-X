// 多端互通前端控制器：左侧边栏底部 GitHub 账号入口、账号设置弹窗、统一设备筛选条与互通设备卡片。
(() => {
  const SVG_NS = 'http://www.w3.org/2000/svg'
  const DEFAULT_RELAY_URL = 'https://relay.dsh-x.cn'
  const tr = (zh, vars) => (typeof t === 'function' ? t(zh, vars) : zh)
  const byId = (id) => document.getElementById(id)
  const isDefaultRelayInput = (val) => {
    const clean = String(val || '').trim().replace(/\/+$/, '').toLowerCase()
    return !clean || clean === DEFAULT_RELAY_URL
  }

  const dom = {
    dock: byId('fedSidebarDock'),
    dockAccount: byId('fedDockAccount'),
    dockName: byId('fedDockName'),
    dockStatus: byId('fedDockStatus'),
    dockDot: byId('fedDockDot'),
    avatar: byId('fedAvatar'),
    avatarImg: byId('fedAvatarImg'),
    modalAvatar: byId('fedModalAvatar'),
    modalAvatarImg: byId('fedModalAvatarImg'),
    accountDialog: byId('fedAccountDialog'),
    accountClose: byId('fedAccountClose'),
    title: byId('fedTitle'),
    subtitle: byId('fedSubtitle'),
    pill: byId('fedPill'),
    pillText: byId('fedPillText'),
    error: byId('fedError'),
    errorText: byId('fedErrorText'),
    loginActions: byId('fedLoginActions'),
    modalLogin: byId('fedModalLogin'),
    readyActions: byId('fedReadyActions'),
    githubLogin: byId('fedGithubLogin'),
    relayUrl: byId('fedRelayUrl'),
    relayStatus: byId('fedRelayStatus'),
    saveRelay: byId('fedSaveRelay'),
    readyBlock: byId('fedReadyBlock'),
    relogin: byId('fedRelogin'),
    leave: byId('fedLeave'),
    deviceName: byId('fedDeviceName'),
    saveName: byId('fedSaveName'),
    advanced: byId('fedAdvanced'),
    advToggle: byId('fedAdvToggle'),
    advWrap: byId('fedAdvWrap'),
    revokedBlock: byId('fedRevokedBlock'),
    revokedList: byId('fedRevokedList'),
    hint: byId('fedHint'),
    remotePanel: byId('remoteDevicesPanel'),
    remoteBar: byId('remoteDeviceBar'),
    peerList: byId('fedPeerList'),
    connList: byId('remoteDeviceList'),
  }

  if (!dom.dock && !dom.remotePanel) return

  const state = {
    visible: false,
    inSettings: false,
    loading: false,
    identity: null,
    data: null,
    hintTimer: null,
    busy: false,
    filterId: '',
    expandedPeers: new Set(),
    peerSnaps: new Map(),
  }

  async function requestJson(path, { method = 'GET', body } = {}) {
    const headers = {}
    const init = { method, cache: 'no-store', headers }
    if (body !== undefined) {
      headers['content-type'] = 'application/json'
      init.body = JSON.stringify(body)
    }
    const res = await fetch(path, init)
    const data = await res.json().catch(() => ({}))
    if (!res.ok) {
      const error = new Error(tr(data.error || res.statusText || `HTTP ${res.status}`))
      error.status = res.status
      throw error
    }
    return data
  }

  function showError(message) {
    if (!dom.error || !dom.errorText) return
    dom.errorText.textContent = String(message || '')
    dom.error.hidden = !message
  }

  function showHint(message) {
    if (typeof showToast === 'function' && message && dom.accountDialog?.hidden) {
      showToast(message)
    }
    if (!dom.hint) return
    dom.hint.textContent = String(message || '')
    dom.hint.hidden = !message
    if (state.hintTimer) clearTimeout(state.hintTimer)
    if (message) {
      state.hintTimer = setTimeout(() => {
        if (dom.hint) dom.hint.hidden = true
      }, 3500)
    }
  }

  function makeIcon(lucideId, className = '') {
    const svg = document.createElementNS(SVG_NS, 'svg')
    svg.setAttribute('viewBox', '0 0 24 24')
    svg.setAttribute('aria-hidden', 'true')
    if (className) svg.setAttribute('class', className)
    const use = document.createElementNS(SVG_NS, 'use')
    use.setAttribute('href', `/icons.svg#${lucideId}`)
    svg.append(use)
    return svg
  }

  function primaryUrl(device) {
    const urls = device?.urls || {}
    return device?.activeUrl || urls.lan || urls.tailscale || urls.custom || urls.tunnel || urls.manual || ''
  }

  function transportLabel(transport) {
    if (transport === 'direct') return tr('直连')
    if (transport === 'inbound') return tr('反向连接')
    if (transport === 'relay') return tr('中转')
    return ''
  }

  function relaySummary(identity) {
    const rs = state.data?.relay || identity?.relayStatus || {}
    if (rs.connected) return tr('中转已连接，局域网设备自动优先直连')
    if (rs.error) return tr('中转未连接：{error}', { error: rs.error })
    return tr('正在连接中转服务器…')
  }

  function githubAvatarUrl(account) {
    const uid = String(account?.uid || '').trim()
    const match = /^gh:(\d+)$/i.exec(uid)
    if (match) return `https://avatars.githubusercontent.com/u/${match[1]}?s=88&v=4`
    const login = String(account?.login || '').trim()
    if (/^[a-z0-9-]+$/i.test(login)) return `https://github.com/${encodeURIComponent(login)}.png?size=88`
    return ''
  }

  function syncAvatarTarget(boxEl, imgEl, loggedIn, account) {
    if (!boxEl || !imgEl) return
    const url = loggedIn ? githubAvatarUrl(account) : ''
    if (!url) {
      imgEl.hidden = true
      imgEl.removeAttribute('src')
      boxEl.classList.remove('has-photo')
      return
    }
    if (imgEl.dataset.loadedUrl === url) {
      if (imgEl.dataset.ok === '1') {
        imgEl.hidden = false
        boxEl.classList.add('has-photo')
      }
      return
    }
    imgEl.dataset.loadedUrl = url
    imgEl.dataset.ok = '0'
    imgEl.hidden = true
    boxEl.classList.remove('has-photo')
    imgEl.alt = account?.login ? `@${account.login}` : 'GitHub'
    imgEl.onload = () => {
      if (imgEl.dataset.loadedUrl !== url) return
      imgEl.dataset.ok = '1'
      imgEl.hidden = false
      boxEl.classList.add('has-photo')
    }
    imgEl.onerror = () => {
      if (imgEl.dataset.loadedUrl !== url) return
      imgEl.dataset.ok = '0'
      imgEl.hidden = true
      boxEl.classList.remove('has-photo')
    }
    imgEl.src = url
  }

  function connectionStatusInfo(identity) {
    const loggedIn = Boolean(identity?.hasIdentity && identity?.account && identity?.unlocked)
    const rs = state.data?.relay || identity?.relayStatus || {}
    const devices = Array.isArray(state.data?.devices) ? state.data.devices : []
    const onlinePeers = devices.filter((d) => d.online).length
    const connected = loggedIn && (rs.connected || onlinePeers > 0)
    const hasError = loggedIn && !connected && Boolean(rs.error)
    return { loggedIn, rs, onlinePeers, totalPeers: devices.length, connected, hasError }
  }

  function renderIdentity() {
    if (dom.dock) dom.dock.hidden = window.__fedEntryEnabled !== true
    const identity = state.identity
    if (!identity) return
    const info = connectionStatusInfo(identity)
    const { loggedIn, connected, hasError, onlinePeers } = info

    syncAvatarTarget(dom.avatar, dom.avatarImg, loggedIn, identity.account)
    syncAvatarTarget(dom.modalAvatar, dom.modalAvatarImg, loggedIn, identity.account)

    if (dom.loginActions) dom.loginActions.hidden = loggedIn
    if (dom.modalLogin) dom.modalLogin.hidden = loggedIn
    if (dom.dockAccount) dom.dockAccount.hidden = !loggedIn
    if (dom.readyActions) dom.readyActions.hidden = !loggedIn
    if (dom.readyBlock) dom.readyBlock.hidden = !loggedIn

    // 更新左下角边栏卡片状态
    dom.dock?.classList.toggle('is-logged-in', loggedIn)
    dom.avatar?.classList.toggle('is-connected', connected)
    dom.modalAvatar?.classList.toggle('is-connected', connected)
    if (dom.dockDot) {
      dom.dockDot.className = `nav-fed-dot ${connected ? 'is-online' : hasError ? 'is-error' : loggedIn ? 'is-preparing' : ''}`
    }
    if (dom.dockName) {
      const displayName = identity.account?.name || (identity.account?.login ? `@${identity.account.login}` : 'GitHub')
      dom.dockName.textContent = displayName
    }
    if (dom.dockStatus) {
      if (!loggedIn) dom.dockStatus.textContent = tr('未登录')
      else if (connected) {
        dom.dockStatus.textContent = onlinePeers > 0
          ? tr('已连接 · {n} 台在线', { n: onlinePeers })
          : tr('互通已连接')
      } else if (hasError) {
        dom.dockStatus.textContent = tr('中转待重连')
      } else {
        dom.dockStatus.textContent = tr('连接中…')
      }
    }

    // 更新弹窗顶部状态与表单
    if (dom.pill && dom.pillText) {
      dom.pill.classList.toggle('is-running', connected)
      dom.pill.classList.toggle('is-pending', loggedIn && !connected && !hasError)
      dom.pill.classList.toggle('is-stopped', !loggedIn || hasError)
      dom.pillText.textContent = !loggedIn
        ? tr('未登录')
        : connected
          ? tr('已连接')
          : hasError
            ? tr('未连接')
            : tr('连接中…')
    }
    if (dom.relayUrl && document.activeElement !== dom.relayUrl) {
      dom.relayUrl.value = identity.relayUrl
        ? identity.relayUrl.replace(/^wss:/i, 'https:').replace(/^ws:/i, 'http:')
        : DEFAULT_RELAY_URL
    }
    if (loggedIn) {
      const login = identity.account.login ? `@${identity.account.login}` : ''
      const name = identity.account.name || ''
      if (dom.title) dom.title.textContent = name && login ? `${name} (${login})` : (login || tr('多端互通'))
      if (dom.subtitle) dom.subtitle.textContent = relaySummary(identity)
      if (dom.deviceName && document.activeElement !== dom.deviceName) {
        dom.deviceName.value = identity.deviceName || ''
      }
      renderRevoked(identity.revoked || [])
    } else {
      if (dom.title) dom.title.textContent = tr('多端互通')
      if (dom.subtitle) dom.subtitle.textContent = tr('在多台电脑登录同一个 GitHub 账号即可自动互通：同步实例、数据与远程启动。')
      renderRevoked([])
    }
  }

  function renderRevoked(list) {
    if (!dom.revokedBlock || !dom.revokedList) return
    dom.revokedBlock.hidden = list.length === 0
    dom.revokedList.replaceChildren()
    for (const item of list) {
      const row = document.createElement('div')
      row.className = 'ra-device-row'
      const info = document.createElement('div')
      info.className = 'ra-device-info'
      const name = document.createElement('span')
      name.className = 'ra-device-name'
      name.textContent = item.deviceId
      info.append(name)
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'ghost ra-btn-sm'
      btn.textContent = tr('解除撤销')
      btn.onclick = () => void unrevokeDevice(item.deviceId)
      row.append(info, btn)
      dom.revokedList.append(row)
    }
  }

  function safeManualConnections() {
    return typeof connectionsList === 'function' ? connectionsList() : []
  }

  function manualConnectionStatus(conn) {
    const rt = (typeof connectionRuntime !== 'undefined' && connectionRuntime && connectionRuntime[conn.id]) || {}
    const ov = typeof globalThis.getRemoteOverviewEntry === 'function' ? globalThis.getRemoteOverviewEntry(conn.id) : null
    return rt.status || ov?.status || (ov?.ready ? 'online' : 'offline')
  }

  function renderDeviceBar() {
    if (!dom.remoteBar) return
    const peers = Array.isArray(state.data?.devices) ? state.data.devices : []
    const conns = safeManualConnections()
    const totalCount = peers.length + conns.length

    dom.remoteBar.hidden = totalCount === 0
    if (totalCount === 0) {
      state.filterId = ''
      dom.remoteBar.innerHTML = ''
      return
    }

    // 若当前选中的筛选对象已被移除，回到「全部」
    if (state.filterId
      && !peers.some((p) => p.deviceId === state.filterId)
      && !conns.some((c) => c.id === state.filterId)) {
      state.filterId = ''
    }

    const pills = []
    const allActive = !state.filterId
    pills.push(
      `<button type="button" class="sess-device-pill env-device-pill${allActive ? ' is-active' : ''}" role="tab" data-remote-filter="" aria-selected="${allActive}">`
      + `<svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-server"/></svg>`
      + `<span>${escapeText(tr('全部'))}</span>`
      + `<span class="sess-pill-mini">${totalCount}</span>`
      + `</button>`,
    )

    for (const peer of peers) {
      const active = state.filterId === peer.deviceId
      const dotCls = peer.online ? 'is-online' : peer.error ? 'is-error' : ''
      const count = typeof peer.counts?.instances === 'number' ? peer.counts.instances : null
      const via = peer.online ? transportLabel(peer.transport) : tr('离线')
      const title = [peer.name || peer.deviceId, via, peer.version ? `v${peer.version}` : ''].filter(Boolean).join(' · ')
      pills.push(
        `<button type="button" class="sess-device-pill env-device-pill${active ? ' is-active' : ''}" role="tab" data-remote-filter="${escapeText(peer.deviceId)}" aria-selected="${active}" title="${escapeText(title)}">`
        + `<svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-github"/></svg>`
        + `<span>${escapeText(peer.name || peer.deviceId)}</span>`
        + `<span class="project-device-dot env-device-dot${dotCls ? ` ${dotCls}` : ''}" aria-hidden="true"></span>`
        + `${count !== null ? `<span class="sess-pill-mini">${count}</span>` : ''}`
        + `</button>`,
      )
    }

    for (const conn of conns) {
      const active = state.filterId === conn.id
      const st = manualConnectionStatus(conn)
      const dotCls = st === 'online' ? 'is-online' : (st === 'preparing' || st === 'awaiting-install') ? 'is-preparing' : st === 'error' ? 'is-error' : ''
      const iconId = conn.kind === 'wsl' ? 'lucide-box' : 'lucide-globe'
      const ov = typeof globalThis.getRemoteOverviewEntry === 'function' ? globalThis.getRemoteOverviewEntry(conn.id) : null
      const count = typeof ov?.counts?.environments === 'number' ? ov.counts.environments : null
      pills.push(
        `<button type="button" class="sess-device-pill env-device-pill${active ? ' is-active' : ''}" role="tab" data-remote-filter="${escapeText(conn.id)}" aria-selected="${active}" title="${escapeText(conn.name || conn.id)}">`
        + `<svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#${iconId}"/></svg>`
        + `<span>${escapeText(conn.name || conn.wslDistro || conn.host || conn.id)}</span>`
        + `<span class="project-device-dot env-device-dot${dotCls ? ` ${dotCls}` : ''}" aria-hidden="true"></span>`
        + `${count !== null ? `<span class="sess-pill-mini">${count}</span>` : ''}`
        + `</button>`,
      )
    }

    if (typeof openConnectionDialog === 'function') {
      pills.push(
        `<button type="button" class="sess-device-pill env-device-add" data-remote-pill-add="1" title="${escapeText(tr('添加设备'))}">`
        + `<svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-plus"/></svg>`
        + `<span>${escapeText(tr('添加设备'))}</span>`
        + `</button>`,
      )
    }

    dom.remoteBar.innerHTML = pills.join('')
    dom.remoteBar.querySelectorAll('[data-remote-filter]').forEach((btn) => {
      btn.onclick = () => {
        state.filterId = btn.dataset.remoteFilter || ''
        if (state.filterId && peers.some((p) => p.deviceId === state.filterId)) {
          state.expandedPeers.add(state.filterId)
        }
        renderDevices()
      }
    })
    const addBtn = dom.remoteBar.querySelector('[data-remote-pill-add]')
    if (addBtn) addBtn.onclick = () => { void openConnectionDialog?.() }
  }

  function escapeText(value) {
    if (typeof escapeHtml === 'function') return escapeHtml(value)
    return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
  }

  function applyListFilters(peers) {
    const filterId = state.filterId
    if (dom.remotePanel) {
      dom.remotePanel.classList.toggle('has-fed-peers', peers.length > 0 && (!filterId || peers.some((p) => p.deviceId === filterId)))
    }
    if (!dom.connList) return
    for (const card of dom.connList.querySelectorAll('.remote-device-card')) {
      const id = card.dataset?.remoteId || ''
      card.hidden = Boolean(filterId && id !== filterId)
    }
  }

  function renderLaunches(box, snap) {
    box.replaceChildren()
    const presets = Array.isArray(snap?.launches) ? snap.launches : (Array.isArray(snap?.launchPresets) ? snap.launchPresets : [])
    const instances = Array.isArray(snap?.instances) ? snap.instances : []
    if (presets.length === 0) {
      const empty = document.createElement('div')
      empty.className = 'ra-device-meta'
      empty.textContent = tr('这台设备还没有启动项。')
      box.append(empty)
      return
    }
    for (const preset of presets) {
      const running = preset.runningKey
        ? instances.some((inst) => inst && inst.key === preset.runningKey && (inst.status === 'running' || inst.status === 'starting'))
        : instances.some((inst) => (
          inst
          && inst.profile === preset.profile
          && (preset.version === 'auto' || inst.version === preset.version)
          && (inst.status === 'running' || inst.status === 'starting')
        ))
      const item = document.createElement('div')
      item.className = 'ra-device-launch'

      const main = document.createElement('div')
      main.className = 'ra-device-launch-main'
      const name = document.createElement('span')
      name.className = 'ra-device-launch-name'
      name.textContent = preset.name || tr('未命名启动项')
      const meta = document.createElement('span')
      meta.className = 'ra-device-launch-meta'
      meta.textContent = [
        preset.version === 'auto' ? tr('自动') : String(preset.version || ''),
        String(preset.profile || ''),
      ].filter(Boolean).join(' · ')
      main.append(name, meta)

      const pill = document.createElement('span')
      pill.className = `ra-pill ${running ? 'is-running' : 'is-stopped'}`
      const dot = document.createElement('span')
      dot.className = 'ra-dot'
      dot.setAttribute('aria-hidden', 'true')
      const text = document.createElement('span')
      text.textContent = running ? tr('运行中') : tr('未运行')
      pill.append(dot, text)

      const actions = document.createElement('div')
      actions.className = 'ra-device-actions'
      const deviceId = box.dataset.deviceId || ''
      const peerName = (Array.isArray(state.data?.devices) ? state.data.devices : [])
        .find((device) => device?.deviceId === deviceId)?.name || ''
      const runningInst = instances.find((inst) => (
        inst && (inst.status === 'running' || inst.status === 'starting')
        && (preset.runningKey ? inst.key === preset.runningKey : inst.profile === preset.profile)
      ))
      const actionHint = {
        id: preset.id,
        name: preset.name || '',
        version: preset.version || 'auto',
        profile: preset.profile || 'web',
        runningKey: runningInst?.key || preset.runningKey || '',
        autoLaunch: preset.autoLaunch,
      }
      const quickButton = (label, iconId, action) => {
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.className = 'ghost ra-btn-sm fed-launch-quick'
        btn.title = tr(label)
        btn.setAttribute('aria-label', tr(label))
        btn.append(makeIcon(iconId))
        btn.onclick = () => void globalThis.federationLaunchAction?.(deviceId, actionHint, action, btn, peerName)
        return btn
      }
      // 远端设备页展开的启动项与首页行同权：管理实例、看日志、编辑启动项。
      actions.append(
        quickButton('管理实例', 'lucide-package', 'manage'),
        quickButton('日志', 'lucide-file-text', 'logs'),
        quickButton('编辑', 'lucide-pencil', 'edit'),
      )

      if (running && runningInst?.key) {
        const openBtn = document.createElement('button')
        openBtn.type = 'button'
        openBtn.className = 'ghost ra-btn-sm'
        openBtn.append(makeIcon('lucide-external-link'), Object.assign(document.createElement('span'), { textContent: tr('打开') }))
        openBtn.onclick = () => void openPeerInstance(deviceId, runningInst.key, openBtn)

        const stopBtn = document.createElement('button')
        stopBtn.type = 'button'
        stopBtn.className = 'ghost danger ra-btn-sm'
        stopBtn.append(makeIcon('lucide-ban'), Object.assign(document.createElement('span'), { textContent: tr('停止') }))
        stopBtn.onclick = () => void runPeerAction(deviceId, 'stop', { key: runningInst.key }, box, stopBtn)
        actions.append(openBtn, stopBtn)
      } else {
        const startBtn = document.createElement('button')
        startBtn.type = 'button'
        startBtn.className = 'ghost ra-btn-sm'
        startBtn.append(makeIcon('lucide-rocket'), Object.assign(document.createElement('span'), { textContent: tr('启动') }))
        startBtn.onclick = () => void runPeerAction(deviceId, 'start', {
          ...(preset.id ? { launchId: preset.id } : {}),
          ...(preset.version ? { version: preset.version } : {}),
          ...(preset.profile ? { profile: preset.profile } : {}),
        }, box, startBtn)
        actions.append(startBtn)
      }

      item.append(main, pill, actions)
      box.append(item)
    }
  }

  async function runPeerAction(deviceId, action, payload, box, button) {
    if (button) button.disabled = true
    try {
      await requestJson(`/api/federation/devices/${encodeURIComponent(deviceId)}/action`, {
        method: 'POST',
        body: { action, ...payload },
      })
      const snap = await requestJson(`/api/federation/devices/${encodeURIComponent(deviceId)}/state`)
      state.peerSnaps.set(deviceId, snap)
      if (box) renderLaunches(box, snap)
      await refresh({ silent: true })
    } catch (error) {
      showError(error instanceof Error ? error.message : String(error))
      if (typeof showToast === 'function') showToast(error instanceof Error ? error.message : String(error))
    } finally {
      if (button) button.disabled = false
    }
  }

  async function openPeerInstance(deviceId, key, button) {
    if (button) button.disabled = true
    try {
      const res = await requestJson(`/api/federation/devices/${encodeURIComponent(deviceId)}/open`, {
        method: 'POST',
        body: { key },
      })
      if (res?.url) {
        if (typeof globalThis.openDshLink === 'function') globalThis.openDshLink(res.url)
        else window.open(res.url, '_blank', 'noopener')
      }
    } catch (error) {
      if (typeof showToast === 'function') showToast(error instanceof Error ? error.message : String(error))
    } finally {
      if (button) button.disabled = false
    }
  }

  async function loadPeerStateInto(deviceId, box, button) {
    if (!box) return
    const liveDev = Array.isArray(state.data?.devices)
      ? state.data.devices.find((d) => d.deviceId === deviceId)
      : null
    const cached = state.peerSnaps.get(deviceId) || (liveDev?.launches ? liveDev : null)
    if (cached) {
      renderLaunches(box, cached)
    } else {
      box.replaceChildren(Object.assign(document.createElement('div'), {
        className: 'ra-device-meta',
        textContent: tr('正在加载…'),
      }))
    }
    if (button && !cached) button.disabled = true
    try {
      const snap = await requestJson(`/api/federation/devices/${encodeURIComponent(deviceId)}/state`)
      state.peerSnaps.set(deviceId, snap)
      renderLaunches(box, snap)
    } catch (error) {
      if (!cached) {
        box.replaceChildren(Object.assign(document.createElement('div'), {
          className: 'ra-device-meta',
          textContent: tr('加载远端启动项失败：{error}', { error: error instanceof Error ? error.message : String(error) }),
        }))
      }
    } finally {
      if (button) button.disabled = false
    }
  }

  function renderDevices() {
    renderDeviceBar()
    if (!dom.peerList) return

    const allPeers = Array.isArray(state.data?.devices) ? state.data.devices : []
    const visiblePeers = state.filterId
      ? allPeers.filter((p) => p.deviceId === state.filterId)
      : allPeers

    dom.peerList.replaceChildren()
    for (const device of visiblePeers) {
      const expanded = state.expandedPeers.has(device.deviceId)
      const card = document.createElement('article')
      card.className = `remote-device-card fed-peer-card${expanded ? ' is-expanded' : ''}`
      card.dataset.remoteId = device.deviceId

      const row = document.createElement('div')
      row.className = 'remote-device-row'

      const hit = document.createElement('button')
      hit.type = 'button'
      hit.className = 'remote-device-hit'
      hit.setAttribute('aria-expanded', String(expanded))

      const iconWrap = document.createElement('span')
      iconWrap.className = 'remote-device-icon'
      iconWrap.append(makeIcon('lucide-github'))

      const ident = document.createElement('span')
      ident.className = 'remote-device-identity'
      const titleEl = document.createElement('strong')
      titleEl.textContent = device.name || tr('未命名设备')
      const subEl = document.createElement('small')
      const via = device.online ? transportLabel(device.transport) : ''
      const subText = [
        tr('GitHub 互通'),
        via || (device.online ? tr('已连接') : tr('离线')),
        device.version ? `v${device.version}` : '',
        primaryUrl(device),
      ].filter(Boolean).join(' · ')
      subEl.textContent = subText
      ident.append(titleEl, subEl)

      const countSpan = document.createElement('span')
      countSpan.className = 'remote-device-projects'
      const instCount = typeof device.counts?.instances === 'number' ? device.counts.instances : null
      const launchCount = typeof device.counts?.launches === 'number' ? device.counts.launches : null
      if (instCount > 0) countSpan.textContent = tr('{n} 个运行中', { n: instCount })
      else if (launchCount !== null) countSpan.textContent = tr('{n} 个启动项', { n: launchCount })
      else countSpan.textContent = device.online ? tr('已就绪') : tr('离线')

      const chip = document.createElement('span')
      chip.className = `remote-device-chip ${device.online ? 'is-online' : device.error ? 'is-error' : ''}`
      chip.textContent = device.online ? (via ? `${tr('在线')} · ${via}` : tr('在线')) : (device.error ? tr('连接异常') : tr('离线'))
      if (!device.online && device.error) chip.title = device.error

      hit.append(iconWrap, ident, countSpan, chip)

      // 快捷操作（与 WSL/SSH 卡片一致）：管理实例、管理数据、刷新
      const quick = document.createElement('div')
      quick.className = 'conn-quick-actions'

      const envsBtn = document.createElement('button')
      envsBtn.type = 'button'
      envsBtn.className = 'conn-quick-btn'
      envsBtn.title = tr('管理实例')
      envsBtn.setAttribute('aria-label', tr('管理实例'))
      envsBtn.append(makeIcon('lucide-package'))
      envsBtn.onclick = () => { void globalThis.openEnvironmentsForConnection?.(device.deviceId) }

      const sessBtn = document.createElement('button')
      sessBtn.type = 'button'
      sessBtn.className = 'conn-quick-btn'
      sessBtn.title = tr('管理数据')
      sessBtn.setAttribute('aria-label', tr('管理数据'))
      sessBtn.append(makeIcon('lucide-folder-user'))
      sessBtn.onclick = () => { void globalThis.openSessionsForConnection?.(device.deviceId) }

      const refreshBtn = document.createElement('button')
      refreshBtn.type = 'button'
      refreshBtn.className = 'conn-quick-btn'
      refreshBtn.title = tr('刷新')
      refreshBtn.setAttribute('aria-label', tr('刷新'))
      refreshBtn.append(makeIcon('lucide-refresh-cw'))
      refreshBtn.onclick = () => void refreshDevice(device.deviceId)

      quick.append(envsBtn, sessBtn, refreshBtn)

      const revokeBtn = document.createElement('button')
      revokeBtn.type = 'button'
      revokeBtn.className = 'conn-quick-btn danger'
      revokeBtn.title = tr('撤销设备')
      revokeBtn.setAttribute('aria-label', tr('撤销设备'))
      revokeBtn.append(makeIcon('lucide-trash-2'))
      revokeBtn.onclick = () => void revokeDevice(device)
      quick.append(revokeBtn)

      const chevronBtn = document.createElement('button')
      chevronBtn.type = 'button'
      chevronBtn.className = 'remote-device-chevron-btn'
      chevronBtn.setAttribute('aria-expanded', String(expanded))
      chevronBtn.setAttribute('aria-label', tr('展开'))
      chevronBtn.append(makeIcon('lucide-chevron-right'))

      const detailWrap = document.createElement('div')
      detailWrap.className = 'remote-device-detail-wrap'
      detailWrap.inert = !expanded
      if (!expanded) detailWrap.setAttribute('aria-hidden', 'true')
      const detailInner = document.createElement('div')
      detailInner.className = 'remote-device-detail-inner'
      const detail = document.createElement('div')
      detail.className = 'remote-device-detail'
      const launchesBox = document.createElement('div')
      launchesBox.className = 'ra-device-launches fed-peer-launches'
      launchesBox.dataset.deviceId = device.deviceId
      detail.append(launchesBox)
      detailInner.append(detail)
      detailWrap.append(detailInner)

      const onToggleExpand = () => {
        const next = !state.expandedPeers.has(device.deviceId)
        if (next) state.expandedPeers.add(device.deviceId)
        else state.expandedPeers.delete(device.deviceId)
        card.classList.toggle('is-expanded', next)
        hit.setAttribute('aria-expanded', String(next))
        chevronBtn.setAttribute('aria-expanded', String(next))
        detailWrap.inert = !next
        if (next) {
          detailWrap.removeAttribute('aria-hidden')
          void loadPeerStateInto(device.deviceId, launchesBox, hit)
        } else {
          detailWrap.setAttribute('aria-hidden', 'true')
        }
      }

      hit.onclick = onToggleExpand
      chevronBtn.onclick = onToggleExpand

      if (expanded) {
        const cached = state.peerSnaps.get(device.deviceId)
        if (cached) renderLaunches(launchesBox, cached)
        else if (device.online) void loadPeerStateInto(device.deviceId, launchesBox, null)
      }

      row.append(hit, quick, chevronBtn)
      card.append(row, detailWrap)
      dom.peerList.append(card)
    }

    applyListFilters(allPeers)
  }

  function setAdvancedOpen(open) {
    if (!dom.advanced || !dom.advToggle || !dom.advWrap) return
    const next = Boolean(open)
    dom.advanced.classList.toggle('is-open', next)
    dom.advToggle.setAttribute('aria-expanded', String(next))
    dom.advWrap.inert = !next
    if (next) dom.advWrap.removeAttribute('aria-hidden')
    else dom.advWrap.setAttribute('aria-hidden', 'true')
  }

  function openAccountDialog() {
    if (!dom.accountDialog) return
    showError('')
    renderIdentity()
    if (typeof showPackDialog === 'function') showPackDialog(dom.accountDialog)
    else dom.accountDialog.hidden = false
    void refresh({ silent: true })
  }

  function closeAccountDialog() {
    if (!dom.accountDialog) return
    if (typeof hidePackDialog === 'function') hidePackDialog(dom.accountDialog)
    else dom.accountDialog.hidden = true
  }

  async function refresh({ silent = false, discover = false } = {}) {
    if (state.loading) return
    state.loading = true
    try {
      const [identity, data] = await Promise.all([
        requestJson('/api/federation/identity'),
        discover
          ? requestJson('/api/federation/discover', { method: 'POST' }).then((r) => r.state)
          : requestJson('/api/federation/state'),
      ])
      state.identity = identity
      state.data = data
      showError('')
      renderIdentity()
      renderDevices()
      window.dispatchEvent(new CustomEvent('dshx:federation-updated', { detail: { identity, state: data } }))
    } catch (error) {
      if (!silent) showError(error instanceof Error ? error.message : String(error))
    } finally {
      state.loading = false
    }
  }

  async function startGithubLogin() {
    if (state.busy) return
    state.busy = true
    try {
      const rawRelay = String(dom.relayUrl?.value || '').trim()
      const relayUrl = isDefaultRelayInput(rawRelay) ? '' : rawRelay
      const res = await requestJson('/api/federation/oauth/start', {
        method: 'POST',
        body: { relayUrl },
      })
      showHint(tr('已在浏览器打开 GitHub 授权页，授权完成后自动互通'))
      if (res?.authorizeUrl) {
        window.open(res.authorizeUrl, '_blank', 'noopener')
      }
    } catch (error) {
      showError(error instanceof Error ? error.message : String(error))
    } finally {
      state.busy = false
    }
  }

  async function saveDeviceName() {
    const name = String(dom.deviceName?.value || '').trim()
    if (!name) {
      showError(tr('设备名称不能为空'))
      return
    }
    if (state.busy) return
    state.busy = true
    try {
      const data = await requestJson('/api/federation/rename', { method: 'POST', body: { name } })
      state.identity = data.identity
      renderIdentity()
      showHint(tr('设备名称已保存'))
    } catch (error) {
      showError(error instanceof Error ? error.message : String(error))
    } finally {
      state.busy = false
    }
  }

  async function saveRelayUrl() {
    if (state.busy) return
    state.busy = true
    try {
      const rawRelay = String(dom.relayUrl?.value || '').trim()
      const relayUrl = isDefaultRelayInput(rawRelay) ? '' : rawRelay
      if (!state.identity?.hasIdentity) {
        if (dom.relayUrl && !rawRelay) dom.relayUrl.value = DEFAULT_RELAY_URL
        showHint(tr('中转地址将在点击 GitHub 登录时生效'))
        return
      }
      await requestJson('/api/federation/relay', { method: 'POST', body: { relayUrl } })
      await refresh({ silent: true })
      showHint(relayUrl ? tr('中转地址已保存') : tr('已恢复使用官方默认中转'))
    } catch (error) {
      showError(error instanceof Error ? error.message : String(error))
    } finally {
      state.busy = false
    }
  }

  async function refreshDevice(deviceId) {
    if (state.busy) return
    state.busy = true
    try {
      await requestJson(`/api/federation/devices/${encodeURIComponent(deviceId)}/refresh`, { method: 'POST' })
      await refresh({ silent: true })
    } catch (error) {
      showError(error instanceof Error ? error.message : String(error))
    } finally {
      state.busy = false
    }
  }

  async function revokeDevice(device) {
    const label = device?.name || device?.deviceId || ''
    if (typeof appConfirm === 'function') {
      const ok = await appConfirm(tr('确定撤销设备「{name}」？撤销后它不能再连本机，本机也不再信任它。', { name: label }), { title: tr('撤销设备') })
      if (!ok) return
    }
    if (state.busy) return
    state.busy = true
    try {
      await requestJson(`/api/federation/devices/${encodeURIComponent(device.deviceId)}/revoke`, { method: 'POST' })
      state.expandedPeers.delete(device.deviceId)
      state.peerSnaps.delete(device.deviceId)
      await refresh({ silent: true })
      showHint(tr('已撤销'))
    } catch (error) {
      showError(error instanceof Error ? error.message : String(error))
    } finally {
      state.busy = false
    }
  }

  async function unrevokeDevice(deviceId) {
    if (state.busy) return
    state.busy = true
    try {
      await requestJson(`/api/federation/devices/${encodeURIComponent(deviceId)}/unrevoke`, { method: 'POST' })
      await refresh({ silent: true })
      showHint(tr('已解除撤销'))
    } catch (error) {
      showError(error instanceof Error ? error.message : String(error))
    } finally {
      state.busy = false
    }
  }

  async function leaveFederation() {
    if (typeof appConfirm === 'function') {
      const ok = await appConfirm(tr('退出后会清除本机的互通身份与设备列表，可随时重新登录 GitHub 恢复。'), { title: tr('退出多端互通') })
      if (!ok) return
    }
    if (state.busy) return
    state.busy = true
    try {
      await requestJson('/api/federation/leave', { method: 'POST' })
      state.identity = null
      state.data = null
      state.filterId = ''
      state.expandedPeers.clear()
      state.peerSnaps.clear()
      renderDevices()
      await refresh({ silent: true })
      closeAccountDialog()
      showHint(tr('已退出多端互通'))
    } catch (error) {
      showError(error instanceof Error ? error.message : String(error))
    } finally {
      state.busy = false
    }
  }

  dom.githubLogin?.addEventListener('click', () => openAccountDialog())
  dom.modalLogin?.addEventListener('click', () => void startGithubLogin())
  dom.dockAccount?.addEventListener('click', () => openAccountDialog())
  dom.accountClose?.addEventListener('click', () => closeAccountDialog())
  dom.accountDialog?.addEventListener('click', (event) => {
    if (event.target === dom.accountDialog) closeAccountDialog()
  })
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && dom.accountDialog && !dom.accountDialog.hidden) {
      closeAccountDialog()
    }
  })

  dom.relogin?.addEventListener('click', () => void startGithubLogin())
  dom.saveRelay?.addEventListener('click', () => void saveRelayUrl())
  dom.saveName?.addEventListener('click', () => void saveDeviceName())
  dom.leave?.addEventListener('click', () => void leaveFederation())
  dom.advToggle?.addEventListener('click', () => {
    setAdvancedOpen(!dom.advanced?.classList?.contains('is-open'))
  })

  globalThis.paintRemoteDeviceBar = () => renderDevices()

  globalThis.federationUi = {
    onViewChange(paneName, remoteTab) {
      state.inSettings = paneName !== 'control'
      state.visible = paneName === 'remote' && remoteTab === 'devices'
      if (dom.dock) dom.dock.hidden = window.__fedEntryEnabled !== true
      if (state.visible || (state.inSettings && window.__fedEntryEnabled === true && !state.identity)) {
        void refresh({ silent: !state.visible })
      } else if (state.inSettings) {
        renderIdentity()
      }
    },
    onEntryToggle(enabled) {
      if (dom.dock) dom.dock.hidden = !enabled
      if (!enabled) {
        closeAccountDialog()
        state.identity = null
        state.data = null
        renderDevices()
      } else {
        if (state.inSettings || document.body.classList.contains('settings-open')) {
          void refresh({ silent: true })
        }
      }
    },
    onSignal() {
      if (state.visible || state.inSettings || (dom.accountDialog && !dom.accountDialog.hidden)) {
        void refresh({ silent: true })
      }
    },
    getDevices() {
      return Array.isArray(state.data?.devices) ? state.data.devices : []
    },
    isLoggedIn() {
      return Boolean(state.identity?.hasIdentity && state.identity?.account && state.identity?.unlocked)
    },
    openAccountDialog,
    paintDeviceBar: renderDevices,
    refresh: () => refresh({ discover: true }),
  }
})()
