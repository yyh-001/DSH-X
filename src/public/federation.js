// 「远程 → 多端互通」交互模块：GitHub 一键登录即自动互通，零口令、零审批、零轮询。
(() => {
  const SVG_NS = 'http://www.w3.org/2000/svg'
  const tr = (zh, vars) => (typeof t === 'function' ? t(zh, vars) : zh)
  const byId = (id) => document.getElementById(id)

  const panelEl = byId('remoteFederationPanel')
  if (!panelEl) return

  const dom = {
    enabled: byId('fedEnabled'),
    pill: byId('fedPill'),
    pillText: byId('fedPillText'),
    error: byId('fedError'),
    errorText: byId('fedErrorText'),
    loginBlock: byId('fedLoginBlock'),
    githubLogin: byId('fedGithubLogin'),
    relayUrl: byId('fedRelayUrl'),
    saveRelay: byId('fedSaveRelay'),
    readyBlock: byId('fedReadyBlock'),
    accountLabel: byId('fedAccountLabel'),
    readyRelayStatus: byId('fedReadyRelayStatus'),
    relogin: byId('fedRelogin'),
    leave: byId('fedLeave'),
    deviceName: byId('fedDeviceName'),
    saveName: byId('fedSaveName'),
    deviceCount: byId('fedDeviceCount'),
    refresh: byId('fedRefresh'),
    deviceList: byId('fedDeviceList'),
    revokedBlock: byId('fedRevokedBlock'),
    revokedList: byId('fedRevokedList'),
    hint: byId('fedHint'),
  }

  const state = {
    visible: false,
    loading: false,
    identity: null,
    data: null,
    hintTimer: null,
    busy: false,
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

  function renderPill(identity) {
    if (!dom.pill || !dom.pillText) return
    const loggedIn = Boolean(identity?.hasIdentity && identity?.account && identity?.unlocked)
    const on = Boolean(identity?.enabled)
    const active = loggedIn && on
    dom.pill.classList.toggle('is-running', active)
    dom.pill.classList.toggle('is-stopped', !active)
    if (!loggedIn) dom.pillText.textContent = tr('未登录')
    else dom.pillText.textContent = on ? tr('已开启') : tr('已暂停')
  }

  function renderIdentity() {
    const identity = state.identity
    if (!identity) return
    const loggedIn = Boolean(identity.hasIdentity && identity.account && identity.unlocked)

    if (dom.enabled) {
      dom.enabled.checked = Boolean(identity.enabled)
      dom.enabled.disabled = !loggedIn
    }
    renderPill(identity)

    if (dom.loginBlock) dom.loginBlock.hidden = loggedIn
    if (dom.readyBlock) dom.readyBlock.hidden = !loggedIn

    if (dom.relayUrl && document.activeElement !== dom.relayUrl) {
      dom.relayUrl.value = (identity.relayUrl || identity.defaultRelayUrl || '').replace(/^wss:/i, 'https:').replace(/^ws:/i, 'http:')
    }

    if (loggedIn) {
      if (dom.accountLabel) dom.accountLabel.textContent = `GitHub · @${identity.account.login}`
      if (dom.readyRelayStatus) dom.readyRelayStatus.textContent = relaySummary(identity)
      if (dom.deviceName && document.activeElement !== dom.deviceName) {
        dom.deviceName.value = identity.deviceName || ''
      }
      renderRevoked()
    }
  }

  function renderRevoked() {
    if (!dom.revokedBlock || !dom.revokedList) return
    const revoked = Array.isArray(state.identity?.revoked) ? state.identity.revoked : []
    dom.revokedBlock.hidden = revoked.length === 0
    dom.revokedList.replaceChildren()
    for (const item of revoked) {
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

  function renderDevices() {
    if (!dom.deviceList) return
    const devices = Array.isArray(state.data?.devices) ? state.data.devices : []
    if (dom.deviceCount) dom.deviceCount.textContent = String(devices.length)
    dom.deviceList.replaceChildren()

    if (devices.length === 0) {
      const empty = document.createElement('div')
      empty.className = 'ra-empty-state'
      empty.textContent = tr('还没有其他设备在线。在另一台电脑上用同一 GitHub 账号登录即可自动出现。')
      dom.deviceList.append(empty)
      return
    }

    for (const device of devices) {
      const row = document.createElement('div')
      row.className = 'ra-device-row'

      const info = document.createElement('div')
      info.className = 'ra-device-info'

      const head = document.createElement('div')
      head.className = 'ra-device-head'
      const name = document.createElement('span')
      name.className = 'ra-device-name'
      name.textContent = device.name || tr('未命名设备')
      head.append(name)
      const pill = document.createElement('span')
      pill.className = `ra-pill ${device.online ? 'is-running' : 'is-stopped'}`
      const dot = document.createElement('span')
      dot.className = 'ra-dot'
      dot.setAttribute('aria-hidden', 'true')
      const pillText = document.createElement('span')
      const via = device.online ? transportLabel(device.transport) : ''
      pillText.textContent = device.online ? (via ? `${tr('在线')} · ${via}` : tr('在线')) : tr('离线')
      pill.append(dot, pillText)
      head.append(pill)
      info.append(head)

      const meta = document.createElement('div')
      meta.className = 'ra-device-meta'
      const url = primaryUrl(device)
      meta.textContent = [device.version ? `v${device.version}` : '', url].filter(Boolean).join(' · ')
      info.append(meta)

      if (!device.online && device.error) {
        const err = document.createElement('div')
        err.className = 'ra-device-meta'
        err.textContent = tr('连接失败：{error}', { error: device.error })
        info.append(err)
      }

      const actions = document.createElement('div')
      actions.className = 'ra-device-actions'

      const launchesBox = document.createElement('div')
      launchesBox.className = 'ra-device-launches'
      launchesBox.hidden = true

      const launchesBtn = document.createElement('button')
      launchesBtn.type = 'button'
      launchesBtn.className = 'ghost ra-btn-sm'
      launchesBtn.title = tr('查看启动项')
      launchesBtn.setAttribute('aria-label', tr('查看启动项'))
      launchesBtn.setAttribute('aria-expanded', 'false')
      launchesBtn.append(makeIcon('lucide-app-window'), Object.assign(document.createElement('span'), { textContent: tr('启动项') }))
      launchesBtn.onclick = () => void toggleLaunches(device.deviceId, launchesBox, launchesBtn)

      const refreshBtn = document.createElement('button')
      refreshBtn.type = 'button'
      refreshBtn.className = 'ghost icon-btn ra-icon-sm'
      refreshBtn.title = tr('刷新')
      refreshBtn.setAttribute('aria-label', tr('刷新'))
      refreshBtn.append(makeIcon('lucide-refresh-cw'))
      refreshBtn.onclick = () => void refreshDevice(device.deviceId)

      const revokeBtn = document.createElement('button')
      revokeBtn.type = 'button'
      revokeBtn.className = 'ghost danger icon-btn ra-icon-sm'
      revokeBtn.title = tr('撤销设备')
      revokeBtn.setAttribute('aria-label', tr('撤销设备'))
      revokeBtn.append(makeIcon('lucide-trash-2'))
      revokeBtn.onclick = () => void revokeDevice(device)

      actions.append(launchesBtn, refreshBtn, revokeBtn)
      row.append(info, actions, launchesBox)
      dom.deviceList.append(row)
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

      item.append(main, pill)
      box.append(item)
    }
  }

  async function toggleLaunches(deviceId, box, button) {
    if (!box.hidden) {
      box.hidden = true
      button.setAttribute('aria-expanded', 'false')
      return
    }
    box.hidden = false
    button.setAttribute('aria-expanded', 'true')
    box.replaceChildren(Object.assign(document.createElement('div'), {
      className: 'ra-device-meta',
      textContent: tr('正在加载…'),
    }))
    button.disabled = true
    try {
      const snap = await requestJson(`/api/federation/devices/${encodeURIComponent(deviceId)}/state`)
      renderLaunches(box, snap)
    } catch (error) {
      box.replaceChildren(Object.assign(document.createElement('div'), {
        className: 'ra-device-meta',
        textContent: tr('加载远端启动项失败：{error}', { error: error instanceof Error ? error.message : String(error) }),
      }))
    } finally {
      button.disabled = false
    }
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
      const relayUrl = String(dom.relayUrl?.value || '').trim()
      const res = await requestJson('/api/federation/oauth/start', {
        method: 'POST',
        body: { relayUrl },
      })
      showHint(tr('已在浏览器打开 GitHub 授权页，授权完成后自动互通'))
      if (res?.authorizeUrl && !window.dshxShell) {
        window.open(res.authorizeUrl, '_blank', 'noopener')
      }
    } catch (error) {
      showError(error instanceof Error ? error.message : String(error))
    } finally {
      state.busy = false
    }
  }

  async function setEnabled(enabled) {
    if (state.busy) return
    state.busy = true
    try {
      const data = await requestJson(`/api/federation/${enabled ? 'enable' : 'disable'}`, { method: 'POST' })
      state.identity = data.identity
      renderIdentity()
      await refresh({ silent: true })
      showHint(enabled ? tr('多端互通已开启') : tr('多端互通已关闭'))
    } catch (error) {
      showError(error instanceof Error ? error.message : String(error))
      if (dom.enabled) dom.enabled.checked = Boolean(state.identity?.enabled)
    } finally {
      state.busy = false
      renderIdentity()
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
      const relayUrl = String(dom.relayUrl?.value || '').trim()
      if (!state.identity?.hasIdentity) {
        showHint(tr('中转地址将在点击 GitHub 登录时生效'))
        return
      }
      await requestJson('/api/federation/relay', { method: 'POST', body: { relayUrl } })
      await refresh({ silent: true })
      showHint(tr('中转地址已保存'))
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
      renderDevices()
      await refresh({ silent: true })
      showHint(tr('已退出多端互通'))
    } catch (error) {
      showError(error instanceof Error ? error.message : String(error))
    } finally {
      state.busy = false
    }
  }

  dom.enabled?.addEventListener('change', () => void setEnabled(Boolean(dom.enabled.checked)))
  dom.githubLogin?.addEventListener('click', () => void startGithubLogin())
  dom.relogin?.addEventListener('click', () => void startGithubLogin())
  dom.saveRelay?.addEventListener('click', () => void saveRelayUrl())
  dom.saveName?.addEventListener('click', () => void saveDeviceName())
  dom.leave?.addEventListener('click', () => void leaveFederation())
  dom.refresh?.addEventListener('click', () => void refresh({ discover: true }))

  globalThis.federationUi = {
    onViewChange(paneName, remoteTab) {
      state.visible = paneName === 'remote' && remoteTab === 'federation'
      if (state.visible) void refresh()
    },
    onSignal() {
      if (state.visible) void refresh({ silent: true })
    },
    refresh: () => refresh({ discover: true }),
  }
})()
