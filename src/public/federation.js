// 「远程 → 多端互通」交互模块：身份开关、用户码、加入、设备列表与在线态。
// 和 remote-access.js 一样跑在 index.html 主脚本之后，复用全局 t / appConfirm；
// 全部 DOM 用原生节点构建，二维码 SVG 经白名单重建，绝不把字符串塞进 innerHTML。
(() => {
  const SVG_NS = 'http://www.w3.org/2000/svg'
  const ALLOWED_SVG_TAGS = new Set(['svg', 'rect', 'path', 'g', 'circle', 'polygon', 'line', 'title'])
  const ALLOWED_SVG_ATTRS = new Set([
    'viewBox', 'width', 'height', 'fill', 'stroke', 'stroke-width',
    'd', 'x', 'y', 'rx', 'ry', 'cx', 'cy', 'r', 'points', 'x1', 'y1', 'x2', 'y2',
    'transform', 'shape-rendering', 'role', 'aria-label',
  ])
  const SAFE_PAINT_RE = /^(?:none|currentColor|#[0-9a-fA-F]{3,8}|[a-zA-Z]{3,20}|rgba?\([\d.,\s%]+\))$/
  const POLL_MS = 10_000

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
    body: byId('fedBody'),
    identityBlock: byId('fedIdentityBlock'),
    userCode: byId('fedUserCode'),
    copyCode: byId('fedCopyCode'),
    rotate: byId('fedRotate'),
    qrFrame: byId('fedQrFrame'),
    joinCode: byId('fedJoinCode'),
    join: byId('fedJoin'),
    peerUrl: byId('fedPeerUrl'),
    addPeer: byId('fedAddPeer'),
    deviceCount: byId('fedDeviceCount'),
    refresh: byId('fedRefresh'),
    leave: byId('fedLeave'),
    deviceList: byId('fedDeviceList'),
    hint: byId('fedHint'),
  }

  const state = {
    visible: false,
    loaded: false,
    loading: false,
    identity: null,
    data: null,
    hintTimer: null,
    pollTimer: null,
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
      }, 3000)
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

  /** 只保留白名单标签/属性重建二维码，和 remote-access.js 同一套零信任做法。 */
  function renderSafeQrSvg(container, rawSvg) {
    container.replaceChildren()
    const source = String(rawSvg || '').trim()
    if (!source) return false
    let doc
    try {
      doc = new DOMParser().parseFromString(source, 'image/svg+xml')
    } catch {
      return false
    }
    if (!doc || doc.querySelector('parsererror')) return false
    const root = doc.documentElement
    if (!root || root.tagName.toLowerCase() !== 'svg') return false
    const cloneSafe = (node) => {
      if (node.nodeType !== 1) return null
      const tag = node.tagName.toLowerCase()
      if (!ALLOWED_SVG_TAGS.has(tag)) return null
      const out = document.createElementNS(SVG_NS, tag)
      for (const attr of node.attributes) {
        const name = attr.name
        if (!ALLOWED_SVG_ATTRS.has(name)) continue
        const value = String(attr.value || '').trim()
        if ((name === 'fill' || name === 'stroke') && !SAFE_PAINT_RE.test(value)) continue
        out.setAttribute(name, value)
      }
      if (tag === 'title') {
        out.textContent = node.textContent || ''
        return out
      }
      for (const child of node.childNodes) {
        const clone = cloneSafe(child)
        if (clone) out.append(clone)
      }
      return out
    }
    const safeRoot = cloneSafe(root)
    if (!safeRoot) return false
    container.append(safeRoot)
    return true
  }

  function primaryUrl(device) {
    const urls = device?.urls || {}
    return device?.activeUrl || urls.lan || urls.custom || urls.tunnel || urls.manual || ''
  }

  function renderPill() {
    if (!dom.pill || !dom.pillText) return
    const on = Boolean(state.identity?.enabled)
    dom.pill.classList.toggle('is-running', on)
    dom.pill.classList.toggle('is-stopped', !on)
    dom.pillText.textContent = on ? tr('已开启') : tr('未开启')
  }

  function renderIdentity() {
    const identity = state.identity
    if (!identity) return
    if (dom.enabled) dom.enabled.checked = Boolean(identity.enabled)
    renderPill()
    // 身体始终露出来：新机器还没有身份时要能直接粘用户码加入，
    // 不能逼用户先开开关（那会先生成另一个用户身份，反而挡住加入）。
    dom.body.hidden = false
    if (dom.identityBlock) dom.identityBlock.hidden = !identity.hasIdentity
    if (dom.leave) dom.leave.hidden = !identity.hasIdentity
    if (dom.userCode) dom.userCode.textContent = identity.code || ''
    if (dom.qrFrame) {
      if (identity.qrSvg) renderSafeQrSvg(dom.qrFrame, identity.qrSvg)
      else dom.qrFrame.replaceChildren()
    }
    if (dom.rotate) dom.rotate.disabled = !identity.hasIdentity || state.busy
    if (dom.copyCode) dom.copyCode.disabled = !identity.code
  }

  function renderDevices() {
    if (!dom.deviceList) return
    const devices = Array.isArray(state.data?.devices) ? state.data.devices : []
    if (dom.deviceCount) dom.deviceCount.textContent = String(devices.length)
    dom.deviceList.replaceChildren()

    if (devices.length === 0) {
      const empty = document.createElement('div')
      empty.className = 'ra-empty-state'
      empty.textContent = tr('还没有加入设备。开启后把本机用户码发到另一台电脑即可。')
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
      pillText.textContent = device.online ? tr('在线') : tr('离线')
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

      // P2：直接看对端 core 的启动项（经 fed 代理 /api/state），先做只读预览，
      // 启停/日志等操作在下一步接进首页启动项列表。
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

  function renderLaunches(box, state) {
    box.replaceChildren()
    const presets = Array.isArray(state?.launchPresets) ? state.launchPresets : []
    const instances = Array.isArray(state?.instances) ? state.instances : []
    if (presets.length === 0) {
      const empty = document.createElement('div')
      empty.className = 'ra-device-meta'
      empty.textContent = tr('这台设备还没有启动项。')
      box.append(empty)
      return
    }
    for (const preset of presets) {
      const running = instances.some((inst) => (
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
      const state = await requestJson(`/api/federation/devices/${encodeURIComponent(deviceId)}/core/api/state`)
      renderLaunches(box, state)
    } catch (error) {
      box.replaceChildren(Object.assign(document.createElement('div'), {
        className: 'ra-device-meta',
        textContent: tr('加载远端启动项失败：{error}', { error: error instanceof Error ? error.message : String(error) }),
      }))
    } finally {
      button.disabled = false
    }
  }

  async function refresh({ silent = false } = {}) {
    if (state.loading) return
    state.loading = true
    try {
      const [identity, data] = await Promise.all([
        requestJson('/api/federation/identity'),
        requestJson('/api/federation/state'),
      ])
      state.identity = identity
      state.data = data
      state.loaded = true
      showError('')
      renderIdentity()
      renderDevices()
    } catch (error) {
      if (!silent) showError(error instanceof Error ? error.message : String(error))
    } finally {
      state.loading = false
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

  async function joinWithCode() {
    const code = String(dom.joinCode?.value || '').trim()
    if (!code) {
      showError(tr('请先粘贴用户码'))
      return
    }
    if (state.busy) return
    state.busy = true
    try {
      const data = await requestJson('/api/federation/join', { method: 'POST', body: { code } })
      state.identity = data.identity
      if (dom.joinCode) dom.joinCode.value = ''
      renderIdentity()
      await refresh({ silent: true })
      showHint(tr('已加入，设备会自动出现在列表里'))
    } catch (error) {
      showError(error instanceof Error ? error.message : String(error))
    } finally {
      state.busy = false
    }
  }

  async function addManualPeer() {
    const url = String(dom.peerUrl?.value || '').trim()
    if (!url) {
      showError(tr('请先填写对端地址'))
      return
    }
    if (state.busy) return
    state.busy = true
    try {
      await requestJson('/api/federation/devices', { method: 'POST', body: { url } })
      if (dom.peerUrl) dom.peerUrl.value = ''
      await refresh({ silent: true })
      showHint(tr('设备已添加'))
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

  async function rotateCode() {
    if (typeof appConfirm === 'function') {
      const ok = await appConfirm(tr('确定轮换用户码？其他设备需要用新码重新加入。'), { title: tr('轮换用户码') })
      if (!ok) return
    }
    if (state.busy) return
    state.busy = true
    try {
      const data = await requestJson('/api/federation/rotate', { method: 'POST' })
      state.identity = data.identity
      renderIdentity()
      showHint(tr('用户码已轮换，其他设备需要用新码重新加入'))
    } catch (error) {
      showError(error instanceof Error ? error.message : String(error))
    } finally {
      state.busy = false
    }
  }

  async function leaveFederation() {
    if (typeof appConfirm === 'function') {
      const ok = await appConfirm(tr('退出后本机身份与设备列表会删除，其他设备需要重新加入。'), { title: tr('退出多端互通') })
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

  async function copyCode() {
    const code = String(state.identity?.code || '')
    if (!code) return
    try {
      await navigator.clipboard.writeText(code)
      showHint(tr('已复制用户码'))
    } catch {
      showError(tr('复制失败，请手动选中用户码复制'))
    }
  }

  dom.enabled?.addEventListener('change', () => {
    void setEnabled(Boolean(dom.enabled.checked))
  })
  dom.copyCode?.addEventListener('click', () => void copyCode())
  dom.rotate?.addEventListener('click', () => void rotateCode())
  dom.leave?.addEventListener('click', () => void leaveFederation())
  dom.join?.addEventListener('click', () => void joinWithCode())
  dom.joinCode?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault()
      void joinWithCode()
    }
  })
  dom.addPeer?.addEventListener('click', () => void addManualPeer())
  dom.peerUrl?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault()
      void addManualPeer()
    }
  })
  dom.refresh?.addEventListener('click', () => void refresh())

  function stopPolling() {
    if (!state.pollTimer) return
    clearInterval(state.pollTimer)
    state.pollTimer = null
  }

  function startPolling() {
    stopPolling()
    state.pollTimer = setInterval(() => {
      if (!state.visible) return
      void refresh({ silent: true })
    }, POLL_MS)
  }

  // 主脚本在切到「远程 → 多端互通」时调用（首次会懒加载本文件再调一次）
  globalThis.federationUi = {
    onViewChange(paneName, remoteTab) {
      state.visible = paneName === 'remote' && remoteTab === 'federation'
      if (!state.visible) {
        stopPolling()
        return
      }
      void refresh()
      startPolling()
    },
    refresh: () => refresh(),
  }
})()
