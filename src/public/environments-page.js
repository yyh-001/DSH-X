// 环境页（导航「实例」）：列出环境，新建 / 复制 / 删除，改名改版本，加入 / 移除 / 升级插件、检查兼容性，
// 导入（实例文件、GitHub 仓库、内置配方）和导出，跟随上游的检查更新 / 应用更新 / 切回旧版本。
// 插件改动写进环境清单（服务端的 environment.json）；有正在运行的实例时，服务端会把改动立刻
// 写进它的 Profile 并触发热加载（见 environments-orchestrator.js），没有在跑的就等下次启动。
//
// 单独一个文件，跑在主脚本之后，用主脚本的全局：t、post、getJson、escapeHtml、notify、appConfirm、
// installedList、UPDATE_CHANNEL_NAMES、UPDATE_CHANNELS、paneLoaders、createUiSelect、syncUiSelect、
// showPackDialog、hidePackDialog、trapPackDialog、packNotes，卡片和配置页共用 gridCardHtml、packMoreIcons，
// 版本那行和启动项编辑框共用 switchChannel、paintChannelSwitch、openVersionManager、recommendedVersion、
// paintCompatibilityResult，编辑框的版本组显隐交给 paintLaunchVersionGroup，
// 导入导出复用主脚本的弹窗（openImportDialog、inspectPack、openExportDialog、environmentState、AUTO_VERSION）。
(() => {
  const byId = (id) => document.getElementById(id)
  const el = {
    top: byId('environmentTop'),
    grid: byId('environmentGrid'),
    hint: byId('environmentHint'),
    overview: byId('environmentOverview'),
    view: byId('environmentView'),
    create: byId('environmentCreate'),
    createDialog: byId('environmentCreateDialog'),
    createForm: byId('environmentCreateForm'),
    newName: byId('environmentNewName'),
    createError: byId('environmentCreateError'),
    createSave: byId('environmentCreateSave'),
    createCancel: byId('environmentCreateCancel'),
    createClose: byId('environmentCreateClose'),
    importButton: byId('environmentImport'),
    back: byId('environmentBack'),
    detailName: byId('environmentDetailName'),
    detailSub: byId('environmentDetailSub'),
    upgrade: byId('environmentUpgrade'),
    exportButton: byId('environmentExport'),
    backups: byId('environmentBackups'),
    duplicate: byId('environmentDuplicate'),
    remove: byId('environmentDelete'),
    tabs: byId('environmentTabs'),
    pluginsBox: byId('environmentPluginsBox'),
    mcpHost: byId('environmentMcpHost'),
    skillsHost: byId('environmentSkillsHost'),
    editForm: byId('environmentEditForm'),
    save: byId('environmentSave'),
    saveStatus: byId('environmentSaveStatus'),
    name: byId('environmentName'),
    version: byId('environmentVersion'),
    channel: byId('environmentChannel'),
    channelName: byId('environmentChannelName'),
    manageVersions: byId('environmentManageVersions'),
    checkCompatibility: byId('environmentCheckCompatibility'),
    checkPluginUpdates: byId('environmentCheckPluginUpdates'),
    compat: byId('environmentCompatibility'),
    compatStatus: byId('environmentCompatibilityStatus'),
    compatIssues: byId('environmentCompatibilityIssues'),
    configBox: byId('environmentConfigBox'),
    pluginSubtabs: byId('environmentPluginSubtabs'),
    installedCount: byId('environmentInstalledCount'),
    installedPane: byId('environmentInstalledPane'),
    marketPane: byId('environmentMarketPane'),
    marketTools: byId('environmentMarketTools'),
    addForm: byId('environmentAddForm'),
    addOpen: byId('environmentAddOpen'),
    addDialog: byId('environmentAddDialog'),
    addClose: byId('environmentAddClose'),
    addCancel: byId('environmentAddCancel'),
    addDialogError: byId('environmentAddDialogError'),
    addError: byId('environmentAddError'),
    addSource: byId('environmentAddSource'),
    addSearch: byId('environmentAddSearch'),
    searchCount: byId('environmentPluginSearchCount'),
    addRefresh: byId('environmentAddRefresh'),
    addCategories: byId('environmentAddCategories'),
    addMarket: byId('environmentAddMarket'),
    spec: byId('environmentSpec'),
    addSubmit: byId('environmentAdd'),
    plugins: byId('environmentPluginList'),
    usage: byId('environmentUsage'),
    checkUpdates: byId('environmentCheckUpdates'),
    upstream: byId('environmentUpstream'),
    upstreamText: byId('environmentUpstreamText'),
    applyUpdate: byId('environmentApplyUpdate'),
    historyRow: byId('environmentHistoryRow'),
    history: byId('environmentHistory'),
    restore: byId('environmentRestore'),
    updateDialog: byId('environmentUpdateDialog'),
    updateBody: byId('environmentUpdateBody'),
    updateHint: byId('environmentUpdateHint'),
    updateGo: byId('environmentUpdateGo'),
    updateCancel: byId('environmentUpdateCancel'),
  }
  let environments = []
  let localEnvironments = []
  let builtin = []
  // 名字上限由服务端给（ENVIRONMENT.NAME_MAX），页面不再自己写一份
  let nameMax = 0
  let openedId = ''
  let activeTab = 'plugins'
  let pluginSubTab = 'installed'
  let busy = false
  // 远端设备作用域：空串 = 本机，非空 = 已保存的 WSL / SSH 连接 ID
  let activeConnectionId = ''
  let loadSeq = 0
  const remoteEnvironmentsByConn = new Map()
  const remoteInstalledByConn = new Map()
  let remoteScopeState = { loading: false, error: '', errorCode: '', prepareStatus: '' }
  // 跟随上游的检查结果：环境 id → {available, installed, latest, error}（服务端缓存 10 分钟）
  let updates = {}
  let checking = false
  // 实例内各 npm 插件的更新检查结果：环境 id → { [插件名]: { current, latest, available } }
  let pluginUpdates = {}
  let checkingPlugins = false
  // 正在确认的那次更新检查（服务端给的 token + 差别）；每次打开更新框加一，晚到的结果不画
  let updateCheck = null
  let updateRevision = 0
  // 兼容性检查：每次发起或作废加一，晚到的结果不画；busy 时检查钮置灰
  const compat = { request: 0, busy: false }

  // 可透传 x-dsh-connection 代理到远端 core 的管理路由；市场目录与本机文件对话框留在本地
  const REMOTE_PROXY_API_RE = /^\/api\/(?:environments(?:\/|$)|versions(?:\/|$)|install(?:\/|$)|uninstall(?:\/|$)|plugins(?:\/|$)|mcp(?:\/|$)|skills(?:\/|$)|packs(?:\/|$)|profiles(?:\/|$)|profile-backups(?:\/|$)|recover(?:\/|$)|storage\/breakdown(?:\/|$)|plugin-profile(?:\/|$))/
  const REMOTE_LOCAL_ONLY_RE = /^\/api\/packs\/(?:pick-file|reveal)(?:\/|$)/

  function fedConnectionsList() {
    const fromUi = typeof globalThis.federationUi?.getDevices === 'function'
      ? globalThis.federationUi.getDevices()
      : []
    // 首页启动项脚本也维护着一份互通设备快照；没进过「远程设备」设置页时靠它补齐，否则实例弹窗找不到对端。
    const fromLaunch = typeof globalThis.federationLaunchDevices === 'function'
      ? globalThis.federationLaunchDevices()
      : []
    const seen = new Set()
    const raw = [...(Array.isArray(fromUi) ? fromUi : []), ...(Array.isArray(fromLaunch) ? fromLaunch : [])]
      .filter((d) => {
        if (!d || !d.deviceId || seen.has(d.deviceId)) return false
        seen.add(d.deviceId)
        return true
      })
    return raw.map((d) => ({
      id: d.deviceId,
      name: d.name || d.deviceId,
      kind: 'fed',
      transport: d.transport || '',
      version: d.version || '',
      online: Boolean(d.online),
      error: d.error || '',
    }))
  }

  function safeConnectionsList() {
    const manual = typeof connectionsList === 'function' ? connectionsList() : []
    const seen = new Set(manual.map((item) => item?.id).filter(Boolean))
    const merged = [...manual]
    for (const peer of fedConnectionsList()) {
      if (!seen.has(peer.id)) merged.push(peer)
    }
    return merged
  }

  function deviceKindIcon(kind) {
    if (kind === 'fed') return 'lucide-github'
    if (kind === 'wsl') return 'lucide-box'
    return 'lucide-globe'
  }

  function safeConnectionById(id) {
    if (!id) return null
    // 合并本机 WSL/SSH 与多端互通设备：只查 connectionById 会漏掉 fdev_* 设备，
    // 导致远端启动项的实例弹窗、设备作用域和「管理实例」入口都找不到连接。
    return safeConnectionsList().find((item) => item.id === id) || null
  }

  function safeConnectionRuntime(id) {
    if (!id) return {}
    if (typeof connectionRuntime !== 'undefined' && connectionRuntime && typeof connectionRuntime === 'object') {
      return connectionRuntime[id] || {}
    }
    return {}
  }

  function safeOverviewEntry(id) {
    if (!id) return null
    return typeof globalThis.getRemoteOverviewEntry === 'function' ? globalThis.getRemoteOverviewEntry(id) : null
  }

  function connectionDisplayName(conn, fallbackId = '') {
    if (!conn) return fallbackId || ''
    return conn.name || conn.wslDistro || conn.host || conn.id || fallbackId || ''
  }

  function connectionTargetText(conn) {
    if (!conn) return ''
    if (conn.kind === 'fed') {
      const via = conn.transport === 'direct' ? t('直连') : conn.transport === 'relay' ? t('中转') : ''
      return [t('GitHub 互通'), via, conn.version ? `v${conn.version}` : ''].filter(Boolean).join(' · ')
    }
    if (typeof connectionTarget === 'function') return connectionTarget(conn) || ''
    return conn.kind === 'ssh'
      ? `${conn.username || ''}@${conn.host || ''}:${conn.port || 22}`
      : [conn.wslDistro, conn.wslUser].filter(Boolean).join(' · ')
  }

  function connectionLiveStatus(conn) {
    if (!conn) return 'offline'
    if (conn.kind === 'fed') {
      return conn.online ? 'online' : (conn.error ? 'error' : 'offline')
    }
    const ov = safeOverviewEntry(conn.id)
    const rt = safeConnectionRuntime(conn.id)
    return rt.status || ov?.status || (ov?.ready ? 'online' : 'offline')
  }

  function connectionStatusBadge(status) {
    if (status === 'online') return { cls: 'is-online', text: t('已连接') }
    if (status === 'awaiting-install') return { cls: 'is-preparing', text: t('需要处理 · 需要安装') }
    if (status === 'preparing') return { cls: 'is-preparing', text: t('连接中') }
    if (status === 'error') return { cls: 'is-error', text: t('连接失败') }
    return { cls: '', text: t('未连接') }
  }

  /** 启动项弹窗里挂着 #environmentPanel 时返回对应启动项；没有挂载返回 undefined。 */
  function hostedLaunchDialogEntry() {
    const host = byId('launchPluginsHost')
    const panel = byId('environmentPanel')
    const dlg = byId('launchPluginsDialog')
    if (!host || !panel || !dlg || dlg.hidden) return undefined
    if (panel.parentElement !== host) return undefined
    return typeof pluginLaunchEntry !== 'undefined' ? (pluginLaunchEntry || null) : null
  }

  function launchDialogConnectionId() {
    const entry = hostedLaunchDialogEntry()
    if (!entry) return ''
    // 多端互通启动项：作用域设备就是它所属的对端设备；fedDeviceId 与启动项自己的 connectionId 分开存。
    if (entry.fedDeviceId) return String(entry.fedDeviceId)
    if (entry.backend !== 'wsl' && entry.backend !== 'ssh') return ''
    const connection = entry.connectionId ? safeConnectionById(entry.connectionId) : null
    return connection && connection.kind === entry.backend ? connection.id : ''
  }

  /** 启动项弹窗借用 #environmentPanel 时由弹窗自己决定作用域，避免误用实例页选中的远端设备。 */
  function isHostedInLaunchDialog() {
    return hostedLaunchDialogEntry() !== undefined
  }

  function isHostedInLocalLaunchDialog() {
    const entry = hostedLaunchDialogEntry()
    if (entry === undefined) return false
    if (!entry) return true
    return entry.backend !== 'wsl' && entry.backend !== 'ssh'
  }

  /** 远端启动项的弹窗里，实例页直接按该启动项绑定的连接管理远端 core。 */
  function isHostedInRemoteLaunchDialog() {
    return Boolean(launchDialogConnectionId())
  }

  function effectiveConnectionId() {
    if (isHostedInLaunchDialog()) return launchDialogConnectionId()
    return activeConnectionId
  }

  function isEnvironmentsPaneRemoteActive() {
    const connId = effectiveConnectionId()
    if (!connId) return false
    if (isHostedInRemoteLaunchDialog()) return true
    const pane = byId('pane-environments')
    if (pane?.classList?.contains?.('active')) return true
    if (typeof currentPane !== 'undefined' && currentPane === 'environments') return true
    return false
  }

  function readHeaderValue(headers, targetName) {
    if (!headers) return ''
    const lower = targetName.toLowerCase()
    if (typeof headers.get === 'function') return headers.get(targetName) || headers.get(lower) || ''
    if (Array.isArray(headers)) {
      const found = headers.find(([k]) => String(k || '').toLowerCase() === lower)
      return found ? String(found[1] || '') : ''
    }
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === lower) return String(v || '')
    }
    return ''
  }

  function withHeader(headers, name, value) {
    if (typeof Headers === 'function' && headers instanceof Headers) {
      const next = new Headers(headers)
      next.set(name, value)
      return next
    }
    if (Array.isArray(headers)) return [...headers, [name, value]]
    return { ...(headers && typeof headers === 'object' ? headers : {}), [name]: value }
  }

  /**
   * 拦截浏览器 fetch：在「实例」页切换到某台远端设备期间，让未显式指定连接头的管理请求
   * （含 MCP / 技能页签、导入导出弹窗、版本管理与备份回退）自动带上 x-dsh-connection。
   */
  function installRemoteFetchInterceptor() {
    if (typeof globalThis.fetch !== 'function' || globalThis.fetch.__dshRemoteScopeWrapped) return
    const nativeFetch = globalThis.fetch.bind(globalThis)
    const wrappedFetch = function dshScopedFetch(input, init) {
      try {
        if (isEnvironmentsPaneRemoteActive()) {
          const rawUrl = typeof input === 'string'
            ? input
            : (input && typeof input === 'object' && 'href' in input ? input.href : (input?.url || ''))
          if (rawUrl) {
            const origin = (typeof location !== 'undefined' && location?.origin && location.origin !== 'null')
              ? location.origin
              : 'http://127.0.0.1'
            const parsed = new URL(rawUrl, origin)
            if (parsed.origin === origin && REMOTE_PROXY_API_RE.test(parsed.pathname) && !REMOTE_LOCAL_ONLY_RE.test(parsed.pathname)) {
              const existingHeaders = init?.headers ?? (typeof input === 'object' && input && 'headers' in input ? input.headers : undefined)
              const hasConn = Boolean(readHeaderValue(existingHeaders, 'x-dsh-connection'))
              const hasLaunch = Boolean(readHeaderValue(existingHeaders, 'x-dsh-launch-id'))
              if (!hasConn && !hasLaunch) {
                const connId = effectiveConnectionId()
                const nextInit = { ...(init || {}), headers: withHeader(existingHeaders, 'x-dsh-connection', connId) }
                return nativeFetch(input, nextInit)
              }
            }
          }
        }
      } catch {
        // 解析失败时原样放行，绝不阻断正常请求
      }
      return nativeFetch(input, init)
    }
    wrappedFetch.__dshRemoteScopeWrapped = true
    wrappedFetch.__dshNativeFetch = nativeFetch
    globalThis.fetch = wrappedFetch
  }
  installRemoteFetchInterceptor()

  /** 带结构化错误码（code / status / prepareStatus）的远端 JSON 请求；本机模式在未受远端拦截时走原 getJson / post，若当前实例页处于远端作用域则显式附带 x-dsh-connection: local 避免被 fetch 拦截器改写为远端连接。 */
  async function remoteJsonRequest(path, { method = 'GET', body, connectionId = '', headers = {}, options } = {}) {
    const connId = connectionId && connectionId !== 'local' ? String(connectionId) : ''
    const explicitLocal = !connId && isEnvironmentsPaneRemoteActive()
    if (!connId && !explicitLocal) {
      if (method === 'POST') return options === undefined ? post(path, body ?? {}) : post(path, body ?? {}, options)
      return options === undefined ? getJson(path) : getJson(path, options)
    }
    const headerConn = connId || 'local'
    if (typeof globalThis.fetch === 'function') {
      const reqHeaders = {
        ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
        ...(options?.home ? { 'x-dsh-home': encodeURIComponent(options.home) } : {}),
        ...(headers || {}),
        'x-dsh-connection': headerConn,
      }
      const res = await globalThis.fetch(path, {
        method,
        cache: 'no-store',
        signal: options?.signal,
        headers: reqHeaders,
        ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        const err = new Error(t(data.error || res.statusText || `HTTP ${res.status}`))
        err.status = res.status
        if (data.code) err.code = data.code
        if (data.prepareStatus) err.prepareStatus = data.prepareStatus
        if (data.reasonCode) err.reasonCode = data.reasonCode
        throw err
      }
      return data
    }
    const mergedOptions = {
      ...(options || {}),
      connectionId: headerConn,
      headers: { ...(options?.headers || {}), ...(headers || {}), 'x-dsh-connection': headerConn },
    }
    return method === 'POST' ? post(path, body ?? {}, mergedOptions) : getJson(path, mergedOptions)
  }

  // 动态注入设备作用域栏、远端上下文条、未就绪引导卡与详情页推/拉按钮，不改动静态 index.html 属地
  if (el.overview && !byId('environmentDeviceBar')) {
    el.overview.insertAdjacentHTML('afterbegin', `
      <div class="sess-device-bar env-device-bar" id="environmentDeviceBar" role="tablist" aria-label="${escapeHtml(t('按设备筛选'))}" data-motion-indicator="pill"></div>
      <div class="env-remote-banner" id="environmentRemoteBanner" hidden></div>
      <div class="sess-remote-state env-remote-state" id="environmentRemoteState" hidden></div>
    `)
  }
  if (el.view && !byId('environmentViewRemoteBanner')) {
    el.view.insertAdjacentHTML('afterbegin', '<div class="env-remote-banner is-compact" id="environmentViewRemoteBanner" hidden></div>')
  }
  const detailActionsEl = el.view?.querySelector?.('.pack-detail-actions')
  if (detailActionsEl && !byId('environmentPush')) {
    detailActionsEl.insertAdjacentHTML('afterbegin', `
      <button class="ghost icon-btn pack-tool" id="environmentPush" type="button" title="${escapeHtml(t('推送到远程'))}" aria-label="${escapeHtml(t('推送到远程'))}"><svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-arrow-up-to-line"/></svg></button>
      <button class="ghost icon-btn pack-tool" id="environmentPull" type="button" title="${escapeHtml(t('拉取到本机'))}" aria-label="${escapeHtml(t('拉取到本机'))}" hidden><svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-arrow-down-to-line"/></svg></button>
    `)
  }
  el.deviceBar = byId('environmentDeviceBar')
  el.remoteBanner = byId('environmentRemoteBanner')
  el.remoteState = byId('environmentRemoteState')
  el.viewRemoteBanner = byId('environmentViewRemoteBanner')
  el.pushButton = byId('environmentPush')
  el.pullButton = byId('environmentPull')

  function paintDeviceBar() {
    if (!el.deviceBar) return
    const inPopup = isHostedInLaunchDialog()
    el.deviceBar.hidden = inPopup
    if (inPopup) return
    el.deviceBar.setAttribute('aria-label', t('按设备筛选'))
    const connId = effectiveConnectionId()
    const conns = safeConnectionsList()
    const localActive = !connId
    const localCount = localEnvironments.length || (localActive ? environments.length : 0)
    const pills = [
      `<button type="button" class="sess-device-pill env-device-pill${localActive ? ' is-active' : ''}" role="tab" data-env-device="local" aria-selected="${localActive}"><svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-app-window"/></svg><span>${escapeHtml(t('本机'))}</span>${localCount ? `<span class="sess-pill-mini">${localCount}</span>` : ''}</button>`,
    ]
    for (const conn of conns) {
      const active = connId === conn.id
      const status = connectionLiveStatus(conn)
      const dotCls = status === 'online' ? 'is-online' : (status === 'preparing' || status === 'awaiting-install') ? 'is-preparing' : status === 'error' ? 'is-error' : ''
      const iconId = deviceKindIcon(conn.kind)
      const ov = safeOverviewEntry(conn.id)
      const cachedCount = remoteEnvironmentsByConn.has(conn.id)
        ? remoteEnvironmentsByConn.get(conn.id).length
        : (typeof ov?.counts?.environments === 'number' ? ov.counts.environments : null)
      const titleText = [connectionDisplayName(conn), connectionTargetText(conn), connectionStatusBadge(status).text].filter(Boolean).join(' · ')
      pills.push(`<button type="button" class="sess-device-pill env-device-pill${active ? ' is-active' : ''}" role="tab" data-env-device="${escapeHtml(conn.id)}" aria-selected="${active}" title="${escapeHtml(titleText)}"><svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#${iconId}"/></svg><span>${escapeHtml(connectionDisplayName(conn))}</span><span class="project-device-dot env-device-dot${dotCls ? ` ${dotCls}` : ''}" aria-hidden="true"></span>${cachedCount !== null ? `<span class="sess-pill-mini">${cachedCount}</span>` : ''}</button>`)
    }
    if (typeof openConnectionDialog === 'function') {
      pills.push(`<button type="button" class="sess-device-pill env-device-add" data-env-add-device="1" title="${escapeHtml(t('添加设备'))}"><svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-plus"/></svg><span>${escapeHtml(t('添加设备'))}</span></button>`)
    }
    el.deviceBar.innerHTML = pills.join('')
    el.deviceBar.querySelectorAll('[data-env-device]').forEach((button) => {
      button.onclick = () => {
        const next = button.dataset.envDevice === 'local' ? '' : (button.dataset.envDevice || '')
        if (next === activeConnectionId) return
        void switchDeviceScope(next)
      }
    })
    const addBtn = el.deviceBar.querySelector('[data-env-add-device]')
    if (addBtn) {
      addBtn.onclick = () => { void openConnectionDialog?.() }
    }
  }

  function buildRemoteBannerMarkup(conn, { compact = false } = {}) {
    const name = connectionDisplayName(conn, activeConnectionId)
    const target = connectionTargetText(conn)
    const status = connectionLiveStatus(conn)
    const badge = connectionStatusBadge(status)
    const iconId = deviceKindIcon(conn?.kind)
    const refreshBtn = compact ? '' : `<button class="ghost" type="button" data-env-remote-refresh ${busy || remoteScopeState.loading ? 'disabled' : ''}><svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-refresh-cw"/></svg><span>${escapeHtml(t('刷新'))}</span></button>`
    const pushBtn = compact ? '' : `<button class="ghost" type="button" data-env-remote-push-local ${busy ? 'disabled' : ''}><svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-arrow-up-to-line"/></svg><span>${escapeHtml(t('推送本机实例'))}</span></button>`
    const dataBtn = typeof globalThis.openSessionsForConnection === 'function'
      ? `<button class="ghost" type="button" data-env-remote-data><svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-folder-user"/></svg><span>${escapeHtml(t('查看数据'))}</span></button>`
      : ''
    const localBtn = `<button class="ghost" type="button" data-env-remote-local title="${escapeHtml(t('切回本机实例'))}"><svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-app-window"/></svg><span>${escapeHtml(t('返回本机'))}</span></button>`
    return `
      <div class="env-remote-banner-main">
        <span class="env-remote-banner-icon"><svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#${iconId}"/></svg></span>
        <div class="env-remote-banner-copy">
          <div class="env-remote-banner-title">
            <strong>${escapeHtml(t('正在管理远程设备「{name}」', { name }))}</strong>
            <span class="remote-device-chip ${badge.cls}">${escapeHtml(badge.text)}</span>
          </div>
          ${target ? `<span class="env-remote-banner-sub">${escapeHtml(target)}</span>` : ''}
        </div>
      </div>
      <div class="env-remote-banner-actions">${refreshBtn}${dataBtn}${pushBtn}${localBtn}</div>
    `
  }

  function bindRemoteBannerActions(container, connId) {
    if (!container) return
    const refreshBtn = container.querySelector('[data-env-remote-refresh]')
    if (refreshBtn) refreshBtn.onclick = () => { void load() }
    const dataBtn = container.querySelector('[data-env-remote-data]')
    if (dataBtn) dataBtn.onclick = () => { void globalThis.openSessionsForConnection?.(connId) }
    const pushBtn = container.querySelector('[data-env-remote-push-local]')
    if (pushBtn) pushBtn.onclick = () => { void openPushDialog(null, connId) }
    const localBtn = container.querySelector('[data-env-remote-local]')
    if (localBtn) localBtn.onclick = () => { void switchDeviceScope('') }
  }

  function paintRemoteBanner() {
    const connId = effectiveConnectionId()
    const conn = connId ? safeConnectionById(connId) : null
    const showOverviewBanner = Boolean(connId && !isHostedInLaunchDialog())
    if (el.remoteBanner) {
      el.remoteBanner.hidden = !showOverviewBanner
      if (showOverviewBanner) {
        el.remoteBanner.innerHTML = buildRemoteBannerMarkup(conn, { compact: false })
        bindRemoteBannerActions(el.remoteBanner, connId)
      } else {
        el.remoteBanner.innerHTML = ''
      }
    }
    const showDetailBanner = Boolean(connId && opened() && !isHostedInLaunchDialog())
    if (el.viewRemoteBanner) {
      el.viewRemoteBanner.hidden = !showDetailBanner
      if (showDetailBanner) {
        el.viewRemoteBanner.innerHTML = buildRemoteBannerMarkup(conn, { compact: true })
        bindRemoteBannerActions(el.viewRemoteBanner, connId)
      } else {
        el.viewRemoteBanner.innerHTML = ''
      }
    }
  }

  function paintRemoteState() {
    if (!el.remoteState) return
    const connId = effectiveConnectionId()
    if (!connId) {
      el.remoteState.hidden = true
      el.remoteState.classList.remove('is-error')
      el.grid.hidden = false
      el.hint.hidden = false
      return
    }
    const conn = safeConnectionById(connId)
    const name = connectionDisplayName(conn, connId)
    const target = connectionTargetText(conn)
    const status = connectionLiveStatus(conn)
    if (remoteScopeState.loading && !environments.length) {
      el.remoteState.hidden = false
      el.remoteState.classList.remove('is-error')
      el.grid.hidden = true
      el.hint.hidden = true
      const iconId = deviceKindIcon(conn?.kind)
      el.remoteState.innerHTML = `
        <svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#${iconId}"/></svg>
        <div class="sess-remote-state-title">${escapeHtml(t('正在读取远端设备「{name}」的实例…', { name }))}</div>
        ${target ? `<div class="sess-remote-state-desc">${escapeHtml(target)}</div>` : ''}
      `
      return
    }
    if (remoteScopeState.error) {
      const isFed = conn?.kind === 'fed'
      const notPrepared = !isFed && (remoteScopeState.errorCode === 'remote-not-prepared'
        || remoteScopeState.errorCode === 'remote-offline'
        || status !== 'online')
      const preparing = status === 'preparing'
      const title = isFed
        ? t('互通设备「{name}」暂未连线', { name })
        : remoteScopeState.errorCode === 'remote-not-prepared'
          ? t('远端设备「{name}」尚未连接或初始化', { name })
          : t('无法读取远端设备「{name}」的实例', { name })
      const desc = isFed
        ? (remoteScopeState.error || t('请确认对端电脑保持在线并已登录同一 GitHub 账号，随后点击重试。'))
        : remoteScopeState.errorCode === 'remote-not-prepared'
          ? t('需先在远端初始化并启动 dsh-x-core，完成后将自动加载该设备的实例列表。')
          : (remoteScopeState.error || t('需先在远端初始化并启动 dsh-x-core，完成后将自动加载该设备的实例列表。'))
      el.remoteState.hidden = false
      el.remoteState.classList.toggle('is-error', isFed || !notPrepared || remoteScopeState.errorCode === 'connection-not-found')
      el.grid.hidden = true
      el.hint.hidden = true
      const prepareBtn = !isFed && conn && typeof startConnectionPrepare === 'function'
        ? `<button class="primary" type="button" data-env-prepare-remote ${preparing ? 'disabled' : ''}>${escapeHtml(preparing ? t('连接中') : t('连接并初始化远端环境'))}</button>`
        : ''
      el.remoteState.innerHTML = `
        <svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#${remoteScopeState.errorCode === 'remote-not-prepared' ? 'lucide-server' : 'lucide-triangle-alert'}"/></svg>
        <div class="sess-remote-state-title">${escapeHtml(title)}</div>
        <div class="sess-remote-state-desc">${escapeHtml(desc)}</div>
        <div class="env-remote-state-actions">
          ${prepareBtn}
          <button class="ghost" type="button" data-env-retry-remote>${escapeHtml(t('重试'))}</button>
          <button class="ghost" type="button" data-env-back-local>${escapeHtml(t('返回本机'))}</button>
        </div>
      `
      const prepareEl = el.remoteState.querySelector('[data-env-prepare-remote]')
      if (prepareEl) prepareEl.onclick = () => { void startConnectionPrepare(connId) }
      const retryEl = el.remoteState.querySelector('[data-env-retry-remote]')
      if (retryEl) retryEl.onclick = () => { void load() }
      const backEl = el.remoteState.querySelector('[data-env-back-local]')
      if (backEl) backEl.onclick = () => { void switchDeviceScope('') }
      return
    }
    el.remoteState.hidden = true
    el.remoteState.classList.remove('is-error')
    el.grid.hidden = false
    el.hint.hidden = false
  }

  const opened = () => environments.find((env) => env.id === openedId) || null
  const versionText = (env) => (env.dshVersion === AUTO_VERSION ? t('自动（{channel}）', { channel: t(UPDATE_CHANNEL_NAMES[env.updateChannel] || env.updateChannel) }) : env.dshVersion)
  const thirdParty = (env) => (Array.isArray(env?.plugins) ? env.plugins : []).filter((plugin) => !plugin.official)

  // 上游的哪一版：release 的 tag，其次版本号（检查结果给 version，环境来源里记的是 packVersion）
  const releaseLabel = (item) => item?.release || item?.version || item?.packVersion || ''
  // 服务端 ENVIRONMENT.PLUGIN_ORIGIN.LOCAL：这条插件是本地增量里的
  const LOCAL_ORIGIN = 'local'
  // 和本地改动撞上的几种情形（服务端 ENVIRONMENT_UPSTREAM.CONFLICT）→ 更新框里的说法
  const CONFLICT_TEXT = Object.freeze({
    changed: '{name}：上游换成了 {to}，你本地钉的 {local} 照留',
    removed: '{name}：你删掉了它，上游这次换成了 {to}，照样删着',
    dropped: '{name}：上游这次删掉了它，你本地钉的 {local} 照留',
  })

  function tagsOf(env) {
    const tags = []
    if (updates[env.id]?.available) tags.push(t('有新版本 {version}', { version: releaseLabel(updates[env.id].latest) }))
    if (env.following) tags.push(t('跟随 {repo}', { repo: env.source.repo }))
    else if (env.source?.label) tags.push(t('来源：{source}', { source: env.source.label }))
    const local = env.delta ? env.delta.added.length + env.delta.changed.length + env.delta.removed.length : 0
    if (local) tags.push(t('本地改动 {count}', { count: local }))
    if (env.usedBy.length) tags.push(t('{count} 个启动项在用', { count: env.usedBy.length }))
    return tags
  }

  // 卡片右边的「更多操作」：和详情页那排按钮是同一组动作（推送/拉取 / 复制 / 导出 / 删除），不另起一套
  function menuOf(env) {
    const inUse = env.usedBy.length > 0
    const isRemote = typeof effectiveConnectionId === 'function' && Boolean(effectiveConnectionId())
    const transferAction = isRemote
      ? `<button class="ghost" type="button" data-environment-pull="${escapeHtml(env.id)}" ${busy ? 'disabled' : ''}><svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-arrow-down-to-line"/></svg>${escapeHtml(t('拉取到本机'))}</button>`
      : `<button class="ghost" type="button" data-environment-push="${escapeHtml(env.id)}" ${busy ? 'disabled' : ''}><svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-arrow-up-to-line"/></svg>${escapeHtml(t('推送到远程'))}</button>`
    return `
      ${transferAction}
      <button class="ghost" type="button" data-environment-copy="${escapeHtml(env.id)}" ${busy ? 'disabled' : ''}>${packMoreIcons.copy}${escapeHtml(t('复制实例'))}</button>
      <button class="ghost" type="button" data-environment-export="${escapeHtml(env.id)}">${packMoreIcons.export}${escapeHtml(t('导出镜像'))}</button>
      <button class="ghost danger" type="button" data-environment-delete="${escapeHtml(env.id)}" ${busy || inUse ? 'disabled' : ''} ${inUse ? `title="${escapeHtml(t('还有启动项在用，先给它们换一个实例'))}"` : ''}>${packMoreIcons.trash}${escapeHtml(t('删除实例'))}</button>`
  }

  function renderGrid() {
    if (typeof paintDeviceBar === 'function') paintDeviceBar()
    if (typeof paintRemoteBanner === 'function') paintRemoteBanner()
    if (typeof paintRemoteState === 'function') paintRemoteState()
    if (el.remoteState && !el.remoteState.hidden) {
      el.grid.innerHTML = ''
      el.hint.textContent = ''
      return
    }
    const connId = typeof effectiveConnectionId === 'function' ? effectiveConnectionId() : ''
    const conn = connId && typeof safeConnectionById === 'function' ? safeConnectionById(connId) : null
    el.grid.innerHTML = environments.map((env) => gridCardHtml({
      data: { environment: env.id },
      label: t('查看实例 {name} 的插件', { name: env.name }),
      // 色相按 id 定：改名不换色
      tile: { name: env.id, displayName: env.name },
      name: env.name,
      meta: t('DSH {version} · {count} 个插件', { version: versionText(env), count: thirdParty(env).length }),
      tags: tagsOf(env),
      menu: menuOf(env),
    })).join('')
    el.hint.textContent = environments.length
      ? ''
      : (connId
        ? t('远端设备「{name}」还没有实例。新建、导入，或从本机推送一个实例过来。', { name: typeof connectionDisplayName === 'function' ? connectionDisplayName(conn, connId) : connId })
        : t('还没有实例。新建、导入一个，或者先保存一个启动项，启动器会按它的配置自动生成。'))
    const envOf = (id) => environments.find((env) => env.id === id) || null
    const fromMenu = (button, action) => { button.closest('details').open = false; action() }
    el.grid.querySelectorAll('[data-environment]').forEach((button) => {
      button.onclick = () => open(button.dataset.environment)
    })
    el.grid.querySelectorAll('[data-environment-push]').forEach((button) => {
      button.onclick = () => fromMenu(button, () => { if (typeof openPushDialog === 'function') void openPushDialog(envOf(button.dataset.environmentPush)) })
    })
    el.grid.querySelectorAll('[data-environment-pull]').forEach((button) => {
      button.onclick = () => fromMenu(button, () => { if (typeof openPullDialog === 'function') openPullDialog(envOf(button.dataset.environmentPull)) })
    })
    el.grid.querySelectorAll('[data-environment-copy]').forEach((button) => {
      button.onclick = () => fromMenu(button, () => duplicateEnvironment(envOf(button.dataset.environmentCopy)))
    })
    el.grid.querySelectorAll('[data-environment-export]').forEach((button) => {
      button.onclick = () => fromMenu(button, () => exportEnvironment(envOf(button.dataset.environmentExport)))
    })
    el.grid.querySelectorAll('[data-environment-delete]').forEach((button) => {
      button.onclick = () => fromMenu(button, () => { void removeEnvironment(envOf(button.dataset.environmentDelete)) })
    })
  }

  /**
   * 版本下拉：自动 + 已装版本 + 实例现在钉的那个。已装版本会变（实例页也能打开版本管理装 / 删），
   * 所以每次重画都对一遍，选项变了才重建，并保住正在选的那个值。
   */
  function paintVersionOptions(env) {
    const keep = el.editForm.dataset.environment === env.id ? el.version.value : env.dshVersion
    const connId = typeof effectiveConnectionId === 'function' ? effectiveConnectionId() : ''
    const installed = connId && typeof remoteInstalledByConn !== 'undefined'
      ? (remoteInstalledByConn.get(connId) || [])
      : installedList()
    const versions = [...new Set([AUTO_VERSION, ...installed, env.dshVersion, keep].filter(Boolean))]
    const key = versions.join('\n')
    if (el.version.dataset.options !== key) {
      el.version.dataset.options = key
      el.version.innerHTML = versions.map((version) => `<option value="${escapeHtml(version)}">${escapeHtml(version === AUTO_VERSION ? t('自动最新版本') : version)}</option>`).join('')
    }
    el.version.value = keep
  }

  /**
   * 兼容性检查查谁：实例本身只是一份清单，插件装在用它启动过的配置里，所以查第一份装着它的配置
   * （装的是上次用这个实例启动时的那份）。版本按表单上正在选的算，改版本前就能先查。
   * 还没有配置装过它、或自动版本一个都解析不出来时返回 null。
   */
  function compatibilityTarget(env) {
    const where = env.applied[0]
    if (!where) return null
    const version = el.version.value === AUTO_VERSION ? recommendedVersion(where.profile, where.home, switchChannel(el.channel)) : el.version.value
    return version ? { ...where, version } : null
  }

  function resetCompatibility() {
    compat.request += 1
    compat.busy = false
    el.compat.hidden = true
    el.compat.classList.remove('is-compatible', 'is-incompatible')
  }

  async function checkCompatibility() {
    const env = opened()
    const target = env && compatibilityTarget(env)
    if (!target || compat.busy) return
    resetCompatibility()
    const request = compat.request
    compat.busy = true
    el.compat.hidden = false
    el.compatIssues.hidden = true
    el.compatStatus.textContent = t('正在检查配置「{profile}」里装好的插件…', { profile: target.profile })
    renderView()
    try {
      const result = await post('/api/plugins/check-compatibility', { version: target.version, profile: target.profile }, { launchId: '', home: target.home })
      if (request === compat.request) paintCompatibilityResult(el.compat, el.compatStatus, el.compatIssues, result, target.version)
    } catch (error) {
      if (request !== compat.request) return
      el.compat.classList.add('is-incompatible')
      el.compatStatus.textContent = t('兼容性检查未完成') + ': ' + t(error.message)
    } finally {
      if (request === compat.request) {
        compat.busy = false
        renderView()
      }
    }
  }

  const exactVersionSpec = (spec) => /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(String(spec || '').trim())
  // 优先委托给 ui-helpers.js，单测仅加载本文件时保留同口径兜底，避免重复维护
  const ICON_TONES = typeof CARD_ICON_TONES !== 'undefined' ? CARD_ICON_TONES : ['blue', 'indigo', 'cyan', 'purple', 'emerald', 'amber', 'pink']

  function toneForPluginName(name) {
    if (typeof toneForCardName === 'function') return toneForCardName(name)
    let hash = 0
    for (const ch of String(name || '')) hash = ((hash * 31) + ch.charCodeAt(0)) >>> 0
    return ICON_TONES[hash % ICON_TONES.length]
  }

  function pluginVisualMeta(name) {
    if (typeof marketState !== 'undefined') {
      const desktop = marketState.desktopEnhance?.find((item) => item.name === name)
      if (desktop) {
        return {
          icon: desktop.icon || 'lucide-package',
          tone: desktop.tone || toneForPluginName(name),
          title: desktop.title || '',
        }
      }
      const curated = marketState.curated?.find((item) => item.name === name)
      if (curated) {
        const group = marketState.curatedCategories?.find((cat) => cat.id === curated.category)
        return {
          icon: curated.icon || group?.icon || 'lucide-package',
          tone: group?.tone || toneForPluginName(name),
          title: curated.title || '',
        }
      }
    }
    return { icon: 'lucide-package', tone: toneForPluginName(name), title: '' }
  }

  const resolveAvatarIconUrl = (value) => (
    typeof isAvatarIconUrl === 'function'
      ? isAvatarIconUrl(value)
      : /^https:\/\/(?:avatars\.githubusercontent\.com|github\.com)\//i.test(String(value || '').trim())
  )
  const resolveSafeIconUrl = (value) => {
    if (typeof safeIconUrl === 'function') return safeIconUrl(value)
    const raw = String(value || '').trim()
    return /^(?:https?:\/\/|data:image\/(?:png|jpeg|webp|gif|svg\+xml);base64,)/i.test(raw) ? raw : ''
  }

  function renderPluginIconHtml({ realIcon = '', fallbackIcon = 'lucide-package', tone = 'blue' } = {}) {
    const cleanFallback = typeof fallbackIcon === 'string' && fallbackIcon.startsWith('lucide-') ? fallbackIcon : 'lucide-package'
    const cleanTone = ICON_TONES.includes(tone) ? tone : 'blue'
    const safeReal = resolveSafeIconUrl(realIcon)
    if (safeReal) {
      const avatarClass = resolveAvatarIconUrl(safeReal) ? ' has-avatar' : ''
      return `<div class="plugin-market-icon has-image${avatarClass}"><img src="${escapeHtml(safeReal)}" alt="" loading="lazy" referrerPolicy="no-referrer" data-fallback-icon="${escapeHtml(cleanFallback)}" data-fallback-tone="${escapeHtml(cleanTone)}" /></div>`
    }
    return `<div class="plugin-market-icon tone-${escapeHtml(cleanTone)}"><svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#${escapeHtml(cleanFallback)}"/></svg></div>`
  }

  // 图片真实图标加载失败（断链或离线）时，无缝退回对应色调的矢量图标
  function handleIconImageError(event) {
    const img = event.target
    if (!img || img.tagName !== 'IMG') return
    const box = img.parentElement
    if (!box?.classList?.contains('plugin-market-icon')) return
    const iconId = img.dataset?.fallbackIcon || 'lucide-package'
    const tone = ICON_TONES.includes(img.dataset?.fallbackTone) ? img.dataset.fallbackTone : 'blue'
    box.classList.remove('has-image', 'has-avatar')
    box.classList.add(`tone-${tone}`)
    box.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#${escapeHtml(iconId)}"/></svg>`
  }
  el.plugins?.addEventListener?.('error', handleIconImageError, true)
  el.addMarket?.addEventListener?.('error', handleIconImageError, true)

  function pluginRow(plugin, envId = openedId) {
    const disabled = !plugin.official && plugin.enabled === false
    const upgradable = plugin.upgradable ?? (!plugin.official && !plugin.local && exactVersionSpec(plugin.spec))
    const updateInfo = (typeof pluginUpdates !== 'undefined' && envId ? pluginUpdates[envId]?.[plugin.name] : null) || null
    const hasUpdate = Boolean(upgradable && updateInfo?.available && updateInfo.latest)
    const visual = typeof pluginVisualMeta === 'function' ? pluginVisualMeta(plugin.name) : { icon: 'lucide-package', tone: 'blue' }
    const realIcon = plugin.icon || (typeof marketState !== 'undefined' ? marketState.marketIcons?.[plugin.name] : '') || ''
    const safeRealIcon = typeof resolveSafeIconUrl === 'function'
      ? resolveSafeIconUrl(realIcon)
      : (typeof safeIconUrl === 'function' ? safeIconUrl(realIcon) : '')
    const iconHtml = typeof renderPluginIconHtml === 'function'
      ? renderPluginIconHtml({ realIcon: safeRealIcon, fallbackIcon: visual.icon, tone: visual.tone })
      : `<div class="plugin-market-icon tone-blue">${safeRealIcon ? `<img src="${escapeHtml(safeRealIcon)}" alt="" loading="lazy" referrerPolicy="no-referrer" />` : '<svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-package"/></svg>'}</div>`
    // 徽标显示服务端给的 current（磁盘上真装着的版本）：清单写成新版却没装上时不能冒充已升级，
    // 服务端标了 pendingInstall 就在徽标旁边挂一个标签，把还等着装的清单版本写出来
    // （徽标按钮恒高一行、超出的字会被省略，提示不能塞在它里面）
    const pendingHint = plugin.pendingInstall
      ? `<span class="plugin-status plugin-market-tag plugin-pending-version">${escapeHtml(t('（清单 {spec} 待安装）', { spec: plugin.spec }))}</span>`
      : ''
    const versionBadge = plugin.versionEditable
      ? `<button class="plugin-version plugin-market-sub" type="button" data-plugin-version title="${escapeHtml(t('选择插件版本'))}" ${busy ? 'disabled' : ''}>${escapeHtml(plugin.current || plugin.spec)}<svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-chevron-down"/></svg></button>`
      : !plugin.local && plugin.spec
        ? `<span class="plugin-version plugin-market-sub">${escapeHtml(plugin.spec)}</span>`
        : ''
    const tags = [
      plugin.official ? t('官方组件') : '',
      plugin.local ? t('本地路径') : '',
      plugin.offline ? t('离线文件') : '',
      plugin.origin === LOCAL_ORIGIN ? t('本地改动') : '',
      plugin.bundle ? '' : t('不挂载'),
      disabled ? t('已禁用') : '',
    ].filter(Boolean)
    const updateButton = hasUpdate ? `<button class="plugin-update" type="button" data-upgrade-plugin="${escapeHtml(plugin.name)}" aria-label="${escapeHtml(`${plugin.name} ${t('更新到 {latest}', { latest: updateInfo.latest })}`)}" ${busy ? 'disabled' : ''}><span class="update-label">${escapeHtml(t('更新到 {latest}', { latest: updateInfo.latest }))}</span></button>` : ''
    const subMeta = `${versionBadge}${pendingHint}${updateButton}${tags.map((tag) => `<span class="plugin-status plugin-market-tag${tag === t('官方组件') ? ' is-official' : ''}">${escapeHtml(tag)}</span>`).join('')}`
    // 双列卡片排版：上区放图标、名称/版本标签与开关/移除，下区展示插件简介，有更新时把升级胶囊并入版本行；整卡可点击打开详情弹窗
    return `<div class="plugin-item"><div class="toggle plugin-row pack-row plugin-market-card plugin-installed-card is-clickable${disabled ? ' off' : ''}" tabindex="0" data-plugin-detail="${escapeHtml(plugin.name)}" title="${escapeHtml(`${plugin.name}${plugin.description ? `\n${plugin.description}` : ''}`)}">
      <div class="plugin-installed-head">
        ${iconHtml}
        <div class="plugin-market-meta">
          <div class="plugin-market-name"><span class="plugin-name">${escapeHtml(plugin.name)}</span></div>
          ${subMeta ? `<div class="plugin-installed-sub">${subMeta}</div>` : ''}
        </div>
        <div class="plugin-installed-actions">
          ${plugin.official ? '' : `<input type="checkbox" data-toggle-plugin="${escapeHtml(plugin.name)}" ${disabled ? '' : 'checked'} ${busy ? 'disabled' : ''} aria-label="${escapeHtml(t(disabled ? '启用 {name}' : '禁用 {name}', { name: plugin.name }))}" />`}
          ${plugin.official ? '' : `<button class="ghost icon-btn" type="button" data-remove-plugin="${escapeHtml(plugin.name)}" title="${escapeHtml(t('移除'))}" aria-label="${escapeHtml(t('移除'))}" ${busy ? 'disabled' : ''}><svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-trash-2"/></svg></button>`}
        </div>
      </div>
      ${plugin.description ? `<div class="plugin-desc plugin-market-desc plugin-installed-desc">${escapeHtml(plugin.description)}</div>` : ''}
    </div></div>`
  }

  /** 跟随上游那一行：有新版本、已是最新、检查失败、还没检查；顶上的「更新实例」只给跟随上游的实例。 */
  function paintUpstream(env) {
    el.upstream.hidden = el.applyUpdate.hidden = !env.following
    if (!env.following) return
    const update = updates[env.id]
    const current = releaseLabel(env.source)
    el.upstreamText.textContent = checking && !update
      ? t('正在检查上游 {repo}…', { repo: env.source.repo })
      : update?.error
        ? t('检查上游 {repo} 失败：{error}', { repo: env.source.repo, error: update.error })
        : update?.available
          ? t('上游 {repo} 有新版本 {version}（现在是 {current}）', { repo: env.source.repo, version: releaseLabel(update.latest), current: current || t('未知') })
          : update ? t('已是上游 {repo} 的最新版本 {current}', { repo: env.source.repo, current }) : t('跟随上游 {repo}', { repo: env.source.repo })
    // 没有新版本也能点：更新框会直接说「上游没有比现在更新的版本」，不用先等检查结果
    const title = update?.available ? t('更新实例（有新版本 {version}）', { version: releaseLabel(update.latest) }) : t('更新实例')
    el.applyUpdate.title = title
    el.applyUpdate.setAttribute('aria-label', title)
    el.applyUpdate.classList.toggle('has-update', Boolean(update?.available))
    el.applyUpdate.disabled = busy
  }

  /** 备份文件名（时间戳，冒号和点换成了 -）→ 本地时间。 */
  function historyTime(name) {
    const iso = String(name).replace(/\.json$/, '').replace(/T(\d\d)-(\d\d)-(\d\d)-(\d{3})Z$/, 'T$1:$2:$3.$4Z')
    const date = new Date(iso)
    return Number.isFinite(date.getTime()) ? date.toLocaleString() : name
  }

  function paintHistory(env) {
    el.historyRow.hidden = !env.history.length
    if (!env.history.length) return
    if (el.history.dataset.environment !== env.id || el.history.options.length !== env.history.length) {
      el.history.dataset.environment = env.id
      el.history.innerHTML = env.history.map((name) => `<option value="${escapeHtml(name)}">${escapeHtml(t('{time} 之前的那份', { time: historyTime(name) }))}</option>`).join('')
    }
    el.history.disabled = el.restore.disabled = busy
    syncUiSelect(el.history)
  }

  function renderView() {
    const env = opened()
    el.top && (el.top.hidden = Boolean(env))
    el.overview.hidden = Boolean(env)
    el.view.hidden = !env
    const popupClose = byId('launchPluginsClose')
    const popupDialog = byId('launchPluginsDialog')
    // 加载态时 #launchPluginsHost 处于隐藏状态：保持关闭按钮留在外层头部，防止加载瞬间右上角“×”跟着消失
    if (popupClose && popupDialog && !popupDialog.hidden && !byId('launchPluginsCard')?.classList?.contains?.('is-loading') && popupDialog.contains?.(el.view)) {
      const topBar = el.view.querySelector?.('.pack-detail-top')
      if (topBar && popupClose.parentElement !== topBar) topBar.append?.(popupClose)
    }
    el.checkUpdates.disabled = busy || checking
    // 检查更新只剩一个图标：查的时候让它转起来，不然点了看不出有没有在查
    el.checkUpdates.classList.toggle('is-checking', checking)
    el.createSave.disabled = busy
    if (!env) {
      if (typeof paintRemoteBanner === 'function') paintRemoteBanner()
      globalThis.syncEnvLaunchConfig?.(null)
      globalThis.syncEnvironmentToolTab?.('plugins', null, 'installed')
      return
    }
    if (typeof paintRemoteBanner === 'function') paintRemoteBanner()
    const isRemote = typeof effectiveConnectionId === 'function' && Boolean(effectiveConnectionId())
    if (el.pushButton) {
      el.pushButton.hidden = isRemote
      el.pushButton.disabled = busy
      el.pushButton.title = el.pushButton.ariaLabel = t('推送到远程')
    }
    if (el.pullButton) {
      el.pullButton.hidden = !isRemote
      el.pullButton.disabled = busy
      el.pullButton.title = el.pullButton.ariaLabel = t('拉取到本机')
    }
    paintUpstream(env)
    paintHistory(env)
    el.detailName.textContent = env.name
    el.detailSub.textContent = t('DSH {version} · {count} 个插件', { version: versionText(env), count: thirdParty(env).length })
    // 正在输入时别把用户敲了一半的名字冲掉：只在切换环境或刚保存后重填表单
    paintVersionOptions(env)
    if (el.editForm.dataset.environment !== env.id) {
      el.editForm.dataset.environment = env.id
      el.name.value = env.name
      el.version.value = env.dshVersion
      el.channel.value = String(Math.max(0, UPDATE_CHANNELS.indexOf(env.updateChannel)))
      resetCompatibility()
      if (typeof paintEnvSaveStatus === 'function') paintEnvSaveStatus('idle')
    }
    const plugins = Array.isArray(env.plugins) ? env.plugins : []
    const usedBy = Array.isArray(env.usedBy) ? env.usedBy : []
    const applied = Array.isArray(env.applied) ? env.applied : []
    paintChannelSwitch(el.channel, el.channelName)
    if (el.installedCount) el.installedCount.textContent = String(plugins.length)
    // renderView 会被页面用例单独抠出来跑，过滤函数和 marketState 用 typeof 保护，
    // 缺了它们时退化成不过滤，不把单测上下文一起拖下水。
    const searchQuery = typeof marketState !== 'undefined' ? String(marketState.q || '').trim() : ''
    const visiblePlugins = searchQuery && typeof filterInstalledPlugins === 'function'
      ? filterInstalledPlugins(plugins, searchQuery)
      : plugins
    el.plugins.innerHTML = visiblePlugins.map((plugin) => pluginRow(plugin, env.id)).join('')
      || `<div class="plugin-empty">${escapeHtml(t(plugins.length && searchQuery ? '没有找到匹配的插件。' : '这个实例还没有插件。'))}</div>`
    if (el.searchCount) {
      el.searchCount.hidden = !searchQuery
      el.searchCount.textContent = searchQuery ? t('匹配 {n} 个插件', { n: visiblePlugins.length }) : ''
    }
    const hasPluginUpdate = (plugin) => {
      const upgradable = plugin.upgradable ?? (!plugin.official && !plugin.local && typeof exactVersionSpec === 'function' && exactVersionSpec(plugin.spec))
      const updateInfo = (typeof pluginUpdates !== 'undefined' && env.id ? pluginUpdates[env.id]?.[plugin.name] : null) || null
      return Boolean(upgradable && updateInfo?.available && updateInfo.latest)
    }
    const updatableCount = plugins.filter(hasPluginUpdate).length
    if (el.upgrade) {
      const upgrading = Boolean(el.upgrade.dataset?.upgrading)
      el.upgrade.hidden = !plugins.some((plugin) => plugin.versionEditable ?? plugin.upgradable)
      const label = upgrading ? t('正在升级…') : updatableCount
        ? t('把所有插件升级到最新（{n} 个可更新）', { n: updatableCount }) : t('把所有插件升级到最新')
      el.upgrade.title = label
      el.upgrade.setAttribute('aria-label', label)
      el.upgrade.setAttribute('aria-busy', String(upgrading))
      el.upgrade.classList?.toggle('is-checking', upgrading)
      el.upgrade.disabled = busy
      el.upgrade.classList?.toggle('is-update', updatableCount > 0)
    }
    el.plugins.querySelectorAll('[data-upgrade-plugin]').forEach((button) => {
      button.onclick = (event) => {
        event?.stopPropagation?.()
        const name = button.dataset.upgradePlugin
        void run(() => post('/api/environments/plugins/upgrade', { id: env.id, name }), {
          after: (result) => {
            recordPluginUpgrade(env.id, result)
            const failed = (result?.failed || []).map((item) => `${item.name}：${item.error}`).join('\n')
            if (failed) notify('', t('升级结果'), failed)
            notifyLiveChange(result)
          },
        })
      }
    })
    el.plugins.querySelectorAll('input[data-toggle-plugin]').forEach((input) => {
      input.onclick = (event) => { event?.stopPropagation?.() }
      input.onchange = () => {
        void togglePluginSwitch(env.id, input.dataset.togglePlugin, input.checked, input)
      }
    })
    el.plugins.querySelectorAll('[data-remove-plugin]').forEach((button) => {
      button.onclick = (event) => {
        event?.stopPropagation?.()
        return run(() => post('/api/environments/plugins/remove', { id: env.id, name: button.dataset.removePlugin }), {
          after: (result) => notifyLiveChange(result),
        })
      }
    })
    // 这一段要在 renderView 里写完：页面测试会单独抠出 renderView 去跑，别依赖外面的新函数
    const users = usedBy.map((entry) => entry.name).join('、')
    const written = applied.map((item) => item.profile).join('、')
    const runningNow = Array.isArray(env.running) ? env.running : []
    const applyHint = !runningNow.length
      ? t('改动在下次用这个实例启动时生效。')
      : runningNow.every((item) => item.hotReload)
        ? t('改动会立刻加载到正在运行的实例。')
        : t('改动会立刻加载到支持热加载的运行中实例；其余实例仍在下次启动时生效。')
    el.usage.textContent = [
      users ? t('在用的启动项：{names}', { names: users }) : t('还没有启动项用这个实例。'),
      written ? t('现在装在配置：{names}。', { names: written }) : '',
      env.following ? t('跟随上游 {repo}：这里的改动记成本地改动，上游更新后会重放。', { repo: env.source.repo }) : '',
      applyHint,
    ].filter(Boolean).join(' ')
    for (const control of [el.exportButton, el.duplicate, el.name, el.version, el.spec, el.addSubmit, el.addOpen]) {
      if (control) control.disabled = busy
    }
    // 版本类型只对「自动最新版本」有意义；钉了具体版本时它不影响选哪个版本
    el.channel.disabled = busy || el.version.value !== AUTO_VERSION
    syncUiSelect(el.version)
    if (typeof syncEnvSaveButton === 'function') syncEnvSaveButton(env)
    const target = compatibilityTarget(env)
    el.checkCompatibility.disabled = busy || compat.busy || !target
    el.checkCompatibility.setAttribute('aria-busy', String(compat.busy))
    const checkTitle = !applied.length ? t('还没有配置装过这个实例：用它启动一次后才能检查兼容性')
      : target ? t('检查兼容性（查配置「{profile}」里装好的插件）', { profile: target.profile }) : t('检查兼容性')
    el.checkCompatibility.title = checkTitle
    el.checkCompatibility.setAttribute('aria-label', checkTitle)
    if (el.checkPluginUpdates) {
      const checkingNow = typeof checkingPlugins !== 'undefined' && checkingPlugins
      el.checkPluginUpdates.disabled = busy || checkingNow
      el.checkPluginUpdates.classList.toggle('is-checking', checkingNow)
      el.checkPluginUpdates.setAttribute('aria-busy', String(checkingNow))
    }
    el.remove.disabled = busy || usedBy.length > 0
    // 图标按钮没字：不能删时说为什么，能删时就是它的名字
    el.remove.title = usedBy.length ? t('还有启动项在用，先给它们换一个实例') : t('删除实例')
    if (el.backups) el.backups.disabled = busy
    const tab = typeof activeTab === 'string' ? activeTab : 'plugins'
    const subTab = typeof pluginSubTab === 'string' ? pluginSubTab : 'installed'
    if (el.tabs?.dataset) {
      el.tabs.dataset.active = tab
      el.tabs.querySelectorAll?.('[data-env-tab]')?.forEach((button) => {
        button.setAttribute('aria-selected', String(button.dataset.envTab === tab))
        button.disabled = busy
      })
    }
    if (el.pluginSubtabs) {
      el.pluginSubtabs.querySelectorAll?.('[data-plugin-subtab]')?.forEach((button) => {
        const active = button.dataset.pluginSubtab === subTab
        button.classList?.toggle('is-active', active)
        button.setAttribute('aria-selected', String(active))
        button.disabled = busy
      })
      globalThis.syncSubtabPill?.(el.pluginSubtabs)
      if (tab === 'plugins') {
        globalThis.requestAnimationFrame?.(() => globalThis.syncSubtabPill?.(el.pluginSubtabs))
      }
    }
    const isMarketView = subTab === 'curated' || subTab === 'market'
    if (el.pluginsBox) el.pluginsBox.hidden = tab !== 'plugins'
    if (el.installedPane) el.installedPane.hidden = subTab !== 'installed'
    if (el.marketPane) el.marketPane.hidden = !isMarketView
    if (el.marketTools) el.marketTools.hidden = !isMarketView
    if (el.mcpHost) el.mcpHost.hidden = tab !== 'mcp'
    if (el.skillsHost) el.skillsHost.hidden = tab !== 'skills'
    if (el.configBox) el.configBox.hidden = tab !== 'config'
    if (tab === 'plugins' && isMarketView && typeof paintMarket === 'function') paintMarket(env)
    if (tab === 'config') globalThis.syncEnvLaunchConfig?.(env)
    globalThis.syncEnvironmentToolTab?.(tab, env, subTab)
  }

  /**
   * 分类芯片一行横滑、滚动条藏起来了；两头还有没露出来的芯片时给对应一侧加渐隐，
   * 否则被裁成「Identity & C…」的半个芯片看起来像排版坏了，也看不出还能往右滑。
   */
  function syncCategoryFade() {
    const row = el.addCategories
    if (!row?.classList) return
    const max = (row.scrollWidth || 0) - (row.clientWidth || 0)
    row.classList.toggle('fade-start', max > 1 && row.scrollLeft > 1)
    row.classList.toggle('fade-end', max > 1 && row.scrollLeft < max - 1)
  }

  function paint() {
    syncAddDialogCopy()
    renderGrid()
    renderView()
    const remoteUnavailable = Boolean(effectiveConnectionId() && (remoteScopeState.loading || remoteScopeState.error))
    if (el.create) el.create.disabled = busy || remoteUnavailable
    if (el.importButton) el.importButton.disabled = busy || remoteUnavailable
    if (syncDialogState?.pushOpen) paintPushDialog()
    if (syncDialogState?.pullOpen) paintPullDialog()
  }

  /** 拿一次最新列表：按当前设备作用域拉取；仅本机结果写入 environmentState.list，避免远端实例串进本机启动项选择器。 */
  async function fetchEnvironments(connId = effectiveConnectionId()) {
    const data = await remoteJsonRequest('/api/environments', { method: 'GET', connectionId: connId })
    const list = data.environments || []
    if (connId) {
      remoteEnvironmentsByConn.set(connId, list)
    } else {
      localEnvironments = list
      if (typeof environmentState !== 'undefined') environmentState.list = list
    }
    if (connId === effectiveConnectionId()) {
      environments = list
      builtin = data.builtin || []
      nameMax = data.limits?.nameMax || nameMax
      if (nameMax) el.newName.maxLength = el.name.maxLength = nameMax
      environmentState.defaults = data.defaults || {}
    }
    return data
  }

  /** 按连接 ID 拉取远端实例列表（给启动项配置或推送弹窗复用，不影响实例页当前选中设备）。 */
  async function fetchEnvironmentsForConnection(connectionId) {
    const connId = connectionId && connectionId !== 'local' ? String(connectionId) : ''
    const data = await remoteJsonRequest('/api/environments', { method: 'GET', connectionId: connId })
    const list = data.environments || []
    if (connId) remoteEnvironmentsByConn.set(connId, list)
    else {
      localEnvironments = list
      if (typeof environmentState !== 'undefined') environmentState.list = list
    }
    return list
  }

  /** 拉取远端已装 DSH 版本用于版本下拉，失败静默忽略。 */
  async function refreshRemoteInstalledVersions(connId) {
    if (!connId) return
    try {
      const data = await remoteJsonRequest('/api/state', { method: 'GET', connectionId: connId })
      const raw = Array.isArray(data?.installed) ? data.installed : []
      const names = raw.map((item) => (typeof item === 'string' ? item : item?.version || '')).filter(Boolean)
      remoteInstalledByConn.set(connId, names)
      if (effectiveConnectionId() === connId && opened()) paintVersionOptions(opened())
    } catch { /* 远端版本拉不到时沿用实例自带版本 */ }
  }

  /** 问服务端跟随上游的环境有没有新版本（只提示，不自动应用）。force：「检查更新」按钮，跳过 10 分钟缓存。 */
  async function checkUpdates({ force = false } = {}) {
    if (checking || !environments.some((env) => env.following)) return
    checking = true
    paint()
    try {
      updates = (await post('/api/environments/updates', { force })).updates || {}
    } catch (error) {
      if (force) notify(error.message, t('检查更新失败'))
    } finally {
      checking = false
      paint()
    }
  }

  async function switchDeviceScope(connectionId = '') {
    const next = connectionId && connectionId !== 'local' ? String(connectionId) : ''
    activeConnectionId = next
    openedId = ''
    activeTab = 'plugins'
    pluginSubTab = 'installed'
    resetPluginSearch()
    updates = {}
    pluginUpdates = {}
    el.editForm.dataset.environment = ''
    remoteScopeState = { loading: Boolean(next), error: '', errorCode: '', prepareStatus: '' }
    environments = next ? (remoteEnvironmentsByConn.get(next) || []) : localEnvironments
    // 切换设备时立即重置 MCP / 技能子面板挂载键，防止沿用另一台设备的旧数据
    globalThis.syncEnvironmentToolTab?.('plugins', null, 'installed')
    paint()
    await load()
    void checkUpdates()
  }

  async function load() {
    const seq = ++loadSeq
    const connId = effectiveConnectionId()
    if (connId) {
      remoteScopeState = { loading: true, error: '', errorCode: '', prepareStatus: '' }
      paint()
    } else {
      remoteScopeState = { loading: false, error: '', errorCode: '', prepareStatus: '' }
    }
    try {
      await fetchEnvironments(connId)
      if (seq !== loadSeq || connId !== effectiveConnectionId()) return
      remoteScopeState = { loading: false, error: '', errorCode: '', prepareStatus: '' }
      // 刚导入完或从主页点管理跳过来的：直接打开对应实例
      if (environmentState.pendingOpen) {
        const pending = environmentState.pendingOpen
        environmentState.pendingOpen = ''
        activeTab = 'plugins'
        pluginSubTab = 'installed'
        resetPluginSearch()
        if (typeof pending === 'string') {
          openedId = pending
        } else if (pending && typeof pending === 'object') {
          const normHome = (value) => String(value || '').replace(/[\\/]+$/, '').toLowerCase()
          const wantHome = normHome(pending.home || state.dshHome || '')
          const found = environments.find((env) => env.targetProfile === pending.profile && normHome(env.targetHome || state.dshHome || '') === wantHome)
            || environments.find((env) => env.targetProfile === pending.profile)
            || environments[0]
          openedId = found?.id || ''
        }
        el.editForm.dataset.environment = ''
      }
      if (openedId && !opened()) openedId = ''
      paint()
      if (connId) void refreshRemoteInstalledVersions(connId)
      if (openedId && !pluginUpdates[openedId]) void checkPluginUpdates({ silent: true, targetId: openedId })
      if (openedId && !marketState.loadedOnce && el.addMarket) void loadPluginMarket({ silent: true })
    } catch (error) {
      if (seq !== loadSeq || connId !== effectiveConnectionId()) return
      if (connId) {
        environments = []
        openedId = ''
        remoteScopeState = {
          loading: false,
          error: error?.message || String(error),
          errorCode: error?.code || '',
          prepareStatus: error?.prepareStatus || '',
        }
        paint()
      } else {
        el.hint.textContent = error.message
      }
    }
  }

  /**
   * 切换已安装插件开关：就地切换当前开关与卡片 .off 状态，保留原 DOM 节点让 220ms 弹簧滑轨和卡片淡入淡出完整演完，
   * 再与后端请求并行汇合后刷新列表；直接走 run() 会立刻 renderView() 重写 innerHTML，截断开关动效。
   */
  async function togglePluginSwitch(envId, name, enabled, input) {
    if (busy) {
      if (input) input.checked = !enabled
      return
    }
    busy = true
    if (typeof environmentState !== 'undefined') environmentState.busy = true
    const card = input?.closest?.('.plugin-installed-card') || null
    if (typeof markSwitchPending === 'function') {
      markSwitchPending(input, enabled)
    } else if (input) {
      input.checked = enabled
      input.disabled = true
      input.classList?.add?.('is-switching')
      input.setAttribute?.('aria-busy', 'true')
    }
    card?.classList?.toggle?.('off', !enabled)
    el.plugins?.querySelectorAll?.('input, button')?.forEach((control) => {
      if (control !== input) control.disabled = true
    })
    const waitMotion = () => {
      if (typeof switchMotionFinished === 'function') return switchMotionFinished()
      if (globalThis.launcherMotion?.reduced?.() || globalThis.document?.documentElement?.classList?.contains?.('reduce-motion')) {
        return Promise.resolve()
      }
      return new Promise((resolve) => setTimeout(resolve, 240))
    }
    try {
      await Promise.all([
        post('/api/environments/plugins/toggle', { id: envId, name, enabled }),
        waitMotion(),
      ])
    } catch (error) {
      if (input) input.checked = !enabled
      card?.classList?.toggle?.('off', enabled)
      notify(error.message)
      await waitMotion()
    } finally {
      busy = false
      if (typeof environmentState !== 'undefined') environmentState.busy = false
      await load()
    }
  }

  /** 装 / 卸 / 升插件后只提示需要重启的情况；已热加载是预期行为，不再弹窗打扰。 */
  function notifyLiveChange(result, summary = '') {
    const applied = result?.live?.applied?.length || 0
    const restart = result?.live?.restartRequired?.length || 0
    let message = ''
    if (applied && restart) message = t('已热加载到部分运行中的实例；其余实例重启后生效。')
    else if (restart) message = t('已保存；运行中的实例需重启后才能加载改动。')
    if (summary || message) notify([summary, message].filter(Boolean).join('\n'), summary ? t('升级结果') : t('应用版本'))
  }

  /** 一次只做一件事：按钮在请求期间全部禁用，结束后按服务端返回的最新列表重画。 */
  async function run(action, { after, onError = (error) => notify(error.message) } = {}) {
    if (busy) return
    busy = true
    if (typeof environmentState !== 'undefined') environmentState.busy = true
    renderView()
    try {
      const result = await action()
      after?.(result)
    } catch (error) {
      onError(error)
    } finally {
      busy = false
      if (typeof environmentState !== 'undefined') environmentState.busy = false
      await load()
    }
  }

  function open(id) {
    openedId = id
    activeTab = 'plugins'
    pluginSubTab = 'installed'
    resetPluginSearch()
    el.editForm.dataset.environment = ''
    renderView()
    if (openedId && !pluginUpdates[openedId]) void checkPluginUpdates({ silent: true, targetId: openedId })
    if (openedId && !marketState.loadedOnce && el.addMarket) void loadPluginMarket({ silent: true })
    byId('pane-environments')?.scrollTo({ top: 0 })
  }

  // 和页面上其他下拉一样换成自绘菜单（原生 select 仍存值、仍触发 change）
  for (const select of [el.version, el.history, byId('launchEnvironment'), byId('pluginVersion')]) createUiSelect(select)
  el.back.onclick = () => { openedId = ''; activeTab = 'plugins'; pluginSubTab = 'installed'; resetPluginSearch(); paint() }
  el.importButton.onclick = () => openImportDialog()
  el.exportButton.onclick = () => exportEnvironment(opened())
  if (el.backups) {
    el.backups.onclick = () => {
      const env = opened()
      globalThis.openProfileBackupsForInstance?.(env?.targetProfile || 'web', env?.targetHome || '', env?.name || '')
    }
  }
  el.tabs?.querySelectorAll?.('[data-env-tab]')?.forEach((button) => {
    button.onclick = () => {
      const next = button.dataset.envTab || 'plugins'
      if (next === activeTab) return
      activeTab = next
      renderView()
    }
  })
  el.pluginSubtabs?.querySelectorAll?.('[data-plugin-subtab]')?.forEach((button) => {
    button.onclick = () => {
      const next = button.dataset.pluginSubtab || 'installed'
      if (next === pluginSubTab) return
      pluginSubTab = next
      if (next === 'curated' || next === 'market') {
        marketState.category = next === 'market' ? 'market-index' : 'curated'
        marketState.animate = true
        if (el.addMarket) el.addMarket.scrollTop = 0
        if (el.addError) el.addError.hidden = true
      }
      renderView()
      globalThis.animateSubPane?.(next === 'installed' ? el.installedPane : el.marketPane)
      if (next === 'curated' || next === 'market') {
        if (!marketState.loadedOnce) void loadPluginMarket()
        else if (next === 'market' && (!marketState.indexLoaded || marketState.q.trim()) && !marketState.indexLoading) void loadMarketIndex()
      }
    }
  })
  // 改版本 / 版本类型：上一次的兼容性结果是按旧版本查的，作废；刷新界面并在点「保存」后提交
  el.version.onchange = () => {
    resetCompatibility()
    if (typeof paintEnvSaveStatus === 'function') paintEnvSaveStatus('idle')
    renderView()
  }
  el.channel.oninput = () => {
    resetCompatibility()
    if (typeof paintEnvSaveStatus === 'function') paintEnvSaveStatus('idle')
    renderView()
  }
  el.channel.onchange = () => {
    resetCompatibility()
    if (typeof paintEnvSaveStatus === 'function') paintEnvSaveStatus('idle')
    renderView()
  }
  // 版本管理的主入口是独立版本页，这里直接切过去（就地弹窗只留给启动项编辑框里的快捷入口）。
  // 实例详情可能是从主页弹窗（launchPluginsDialog）打开的，切页前要先关掉弹窗，不然版本页会被遮在后面。
  el.manageVersions.onclick = async () => {
    const dialog = byId('launchPluginsDialog')
    if (dialog && !dialog.hidden && typeof globalThis.closeLaunchPlugins === 'function') {
      await globalThis.closeLaunchPlugins()
      if (!dialog.hidden) return
    }
    if (typeof showPane === 'function') void showPane('versions')
  }
  el.checkCompatibility.onclick = () => { void checkCompatibility() }
  // 旧核心的回包可能没有 upgraded，缺字段时按空数组处理（原来用 ?. 兜底）。
  function recordPluginUpgrade(id, { upgraded = [] } = {}) {
    // 不把升级结果手工写成「已是最新」：升没升上以服务端按磁盘实际版本重查的结果为准，
    // 不然装失败或被拒绝时更新按钮先消失，要等下次手动检查才回来。
    // 一次都没改（失败 / 被跳过）时连缓存都不动，在途的检查结果也留着。
    if (!upgraded.length) return
    const next = { ...pluginUpdates[id] }
    for (const item of upgraded) delete next[item.name]
    pluginUpdates[id] = next
    bumpPluginRevision(id)
    void checkPluginUpdates({ silent: true, targetId: id })
  }

  // 同一实例的自动检查和手动检查可以重叠，只有写入版本才让在途检查失效。
  const pluginRevisions = new Map()
  function bumpPluginRevision(id) {
    pluginRevisions.set(id, (pluginRevisions.get(id) || 0) + 1)
  }

  async function checkPluginUpdates({ silent = false, targetId = '' } = {}) {
    const env = targetId ? environments.find((item) => item.id === targetId) : opened()
    if (!env || (!silent && (busy || checkingPlugins))) return
    const hasEditable = env.plugins.some((plugin) => plugin.versionEditable ?? plugin.upgradable ?? (!plugin.official && !plugin.local && exactVersionSpec(plugin.spec)))
    if (!hasEditable) {
      pluginUpdates[env.id] = {}
      if (!silent) notify(t('都已经是最新版本'), t('检查更新'))
      else if (openedId === env.id) renderView()
      return
    }
    if (!silent) {
      checkingPlugins = true
      renderView()
    }
    try {
      const before = pluginRevisions.get(env.id)
      const result = await post('/api/environments/plugins/updates', { id: env.id })
      if (before !== pluginRevisions.get(env.id)) return
      pluginUpdates[env.id] = result?.updates || {}
      const count = Object.values(pluginUpdates[env.id]).filter((item) => item?.available).length
      if (!silent) {
        const failed = (result?.failed || []).map((item) => `${item.name}：${item.error}`).join('\n')
        const skipped = (result?.skipped || []).map((name) => t('已跳过 {name}：无法确定已安装版本', { name })).join('\n')
        if (failed) notify(skipped, t('检查更新失败'), failed)
        else if (skipped || !count) notify(skipped || t('都已经是最新版本'), t('检查更新'))
      }
    } catch (error) {
      if (!silent) notify(error.message, t('检查更新失败'))
    } finally {
      if (!silent) checkingPlugins = false
      if (openedId === env.id || !silent) renderView()
    }
  }
  if (el.checkPluginUpdates) el.checkPluginUpdates.onclick = () => { void checkPluginUpdates() }
  if (el.upgrade) {
    el.upgrade.onclick = () => {
      const env = opened()
      if (!env || busy) return
      el.upgrade.dataset.upgrading = 'true'
      void run(async () => {
        try {
          return await post('/api/environments/plugins/upgrade', { id: env.id })
        } finally {
          delete el.upgrade.dataset.upgrading
        }
      }, {
        after: (result) => {
          recordPluginUpgrade(env.id, result)
          const lines = (result.upgraded || []).map(({ name, from, to }) => `${name} ${from} → ${to}`)
          for (const item of result.failed || []) lines.push(t('升级失败：{message}', { message: `${item.name}：${item.error}` }))
          for (const name of result.skipped || []) lines.push(t('已跳过 {name}：无法确定已安装版本', { name }))
          notifyLiveChange(result, lines.join('\n') || t('都已经是最新版本'))
        },
      })
    }
  }
  function syncAddDialogCopy() {
    // 弹窗静态模板留在 index.html，由这里同步文案与 data-* 键，保证切语言后也提示支持 GitHub 链接与 .tgz 路径
    const labelKey = '插件包名、GitHub 链接或本地路径'
    const placeholderKey = '例如 dsh-x-memory@0.1.1、https://github.com/owner/repo、owner/repo 或本地 .tgz'
    const subtitleKey = '支持 npm 包名（可带版本）、GitHub 链接（https://github.com/owner/repo）、owner/repo 简写，或本地目录 / .tgz 路径。'
    const label = el.addDialog?.querySelector?.('label[for="environmentSpec"]')
    if (label) {
      if (label.dataset) label.dataset.i18n = labelKey
      label.textContent = t('插件包名、GitHub 链接或本地路径')
    }
    if (el.spec) {
      if (el.spec.dataset) el.spec.dataset.placeholderI18n = placeholderKey
      el.spec.placeholder = t('例如 dsh-x-memory@0.1.1、https://github.com/owner/repo、owner/repo 或本地 .tgz')
    }
    const subtitle = el.addDialog?.querySelector?.('.dialog-subtitle')
    if (subtitle) {
      if (subtitle.dataset) subtitle.dataset.i18n = subtitleKey
      subtitle.textContent = t('支持 npm 包名（可带版本）、GitHub 链接（https://github.com/owner/repo）、owner/repo 简写，或本地目录 / .tgz 路径。')
    }
  }
  function openAddDialog() {
    if (!opened() || !el.addDialog) return
    syncAddDialogCopy()
    if (el.spec) el.spec.value = ''
    if (el.addDialogError) el.addDialogError.hidden = true
    if (typeof showPackDialog === 'function') showPackDialog(el.addDialog, el.spec)
    else {
      el.addDialog.hidden = false
      el.spec?.focus?.()
    }
  }
  syncAddDialogCopy()
  function closeAddDialog(force = false) {
    if (!el.addDialog || (!force && busy)) return
    if (typeof hidePackDialog === 'function') void hidePackDialog(el.addDialog)
    else el.addDialog.hidden = true
  }
  if (el.addDialog && typeof trapPackDialog === 'function') trapPackDialog(el.addDialog, () => closeAddDialog(false))
  if (el.addOpen) el.addOpen.onclick = openAddDialog
  if (el.addCancel) el.addCancel.onclick = () => closeAddDialog(false)
  if (el.addClose) el.addClose.onclick = () => closeAddDialog(false)

  function openCreateDialog() {
    // 每次打开都是空白的一张：上一次没建成的名字和报错不带过来
    el.newName.value = ''
    el.createError.hidden = true
    showPackDialog(el.createDialog, el.newName)
  }
  /** 取消 / 关闭 / Esc：请求还在路上时不关，失败原因要留在框里给人看。 */
  function closeCreateDialog() {
    if (!busy) void hidePackDialog(el.createDialog)
  }
  trapPackDialog(el.createDialog, closeCreateDialog)
  el.create.onclick = openCreateDialog
  el.createCancel.onclick = el.createClose.onclick = closeCreateDialog
  el.createForm.onsubmit = (event) => {
    event.preventDefault()
    const name = el.newName.value.trim()
    if (!name) { el.newName.focus(); return }
    el.createError.hidden = true
    // 重名、名字太长这类错误跟着输入框走，不弹全局通知：人还在框里，改完直接再点创建
    void run(() => post('/api/environments/create', { name }), {
      after: (result) => { openedId = result.environment.id; void hidePackDialog(el.createDialog) },
      onError: (error) => { el.createError.textContent = error.message; el.createError.hidden = false; el.newName.focus() },
    })
  }
  el.editForm.onsubmit = (event) => {
    event.preventDefault()
    void saveEnvironmentConfigNow({ force: true })
  }
  const envAutoSave = { saving: false, savedTimer: null, inFlight: null }
  function paintEnvSaveStatus(kind = 'idle', detail = '') {
    if (envAutoSave.savedTimer && typeof clearTimeout === 'function') {
      clearTimeout(envAutoSave.savedTimer)
      envAutoSave.savedTimer = null
    }
    const badge = el.saveStatus || byId('environmentSaveStatus')
    if (!badge) return
    if (kind === 'error') {
      badge.classList?.remove?.('is-saved')
      badge.textContent = detail || t('保存失败：{error}', { error: '' })
      badge.hidden = false
    } else if (kind === 'saved') {
      badge.classList?.add?.('is-saved')
      badge.textContent = t('已保存')
      badge.hidden = false
      if (typeof setTimeout === 'function') {
        envAutoSave.savedTimer = setTimeout(() => {
          envAutoSave.savedTimer = null
          if (badge.classList?.contains?.('is-saved')) {
            badge.classList.remove('is-saved')
            badge.textContent = ''
            badge.hidden = true
          }
        }, 2000)
      }
    } else {
      badge.classList?.remove?.('is-saved')
      badge.textContent = ''
      badge.hidden = true
    }
  }
  function isEnvConfigDirty(env = opened()) {
    if (!env) return false
    const nextName = String(el.name.value ?? '').trim()
    const nextVersion = el.version.value || env.dshVersion
    const nextChannel = switchChannel(el.channel)
    return nextName !== env.name || nextVersion !== env.dshVersion || nextChannel !== env.updateChannel
  }
  function syncEnvSaveButton(env = opened()) {
    const button = el.save
    if (!button) return
    const saving = Boolean(envAutoSave.saving)
    button.textContent = t(saving ? '保存中…' : '保存')
    button.disabled = busy || saving || !env || !isEnvConfigDirty(env)
  }
  function captureEnvDraft() {
    const env = opened()
    if (!env) return null
    return {
      env,
      nextName: String(el.name.value ?? '').trim(),
      nextVersion: el.version.value || env.dshVersion,
      nextChannel: switchChannel(el.channel),
    }
  }
  async function saveEnvironmentConfigNow({ force = false, draft = null } = {}) {
    if (envAutoSave.inFlight) return envAutoSave.inFlight
    const snap = draft || captureEnvDraft()
    const env = snap?.env
    if (!env || busy) return
    const { nextName, nextVersion, nextChannel } = snap
    if (!nextName) {
      paintEnvSaveStatus('error', t('实例名称不能为空'))
      return
    }
    if (!force && nextName === env.name && nextVersion === env.dshVersion && nextChannel === env.updateChannel) {
      paintEnvSaveStatus('idle')
      syncEnvSaveButton(env)
      return
    }
    envAutoSave.saving = true
    paintEnvSaveStatus('saving')
    syncEnvSaveButton(env)
    const runSave = (async () => {
      try {
        const res = await post('/api/environments/update', {
          id: env.id,
          name: nextName,
          dshVersion: nextVersion,
          updateChannel: nextChannel,
        })
        const savedEnv = res?.environment
        let targetEnv = env
        if (savedEnv && typeof environments !== 'undefined' && Array.isArray(environments)) {
          // 兼容旧服务：只接收配置表单改过的字段，不能用存储结构覆盖页面视图（尤其是 delta）。
          const mergedEnv = Array.isArray(savedEnv.plugins)
            ? savedEnv
            : {
                ...(environments.find((item) => item.id === savedEnv.id) || env),
                name: savedEnv.name ?? nextName,
                dshVersion: savedEnv.dshVersion ?? nextVersion,
                updateChannel: savedEnv.updateChannel ?? nextChannel,
              }
          targetEnv = mergedEnv
          environments = environments.map((item) => (item.id === mergedEnv.id ? mergedEnv : item))
          const connId = typeof effectiveConnectionId === 'function' ? effectiveConnectionId() : ''
          if (connId && typeof remoteEnvironmentsByConn !== 'undefined') remoteEnvironmentsByConn.set(connId, environments)
          else {
            if (typeof localEnvironments !== 'undefined') localEnvironments = environments
            if (typeof environmentState !== 'undefined') environmentState.list = environments
          }
          const stillSameEnv = opened()?.id === mergedEnv.id
          if (stillSameEnv) {
            el.detailName.textContent = mergedEnv.name
            el.detailSub.textContent = t('DSH {version} · {count} 个插件', { version: versionText(mergedEnv), count: thirdParty(mergedEnv).length })
            const inputsMatchSaved = String(el.name.value ?? '').trim() === mergedEnv.name
              && el.version.value === mergedEnv.dshVersion
              && switchChannel(el.channel) === mergedEnv.updateChannel
            if (inputsMatchSaved) {
              el.name.value = mergedEnv.name
              el.editForm.dataset.environment = mergedEnv.id
            }
          }
          if (typeof renderGrid === 'function') renderGrid()
          if (stillSameEnv) {
            paintUpstream(mergedEnv)
            paintHistory(mergedEnv)
            if (typeof paintVersionOptions === 'function') paintVersionOptions(mergedEnv)
            paintChannelSwitch(el.channel, el.channelName)
            el.channel.disabled = busy || el.version.value !== AUTO_VERSION
            syncUiSelect(el.version)
            const users = (mergedEnv.usedBy || []).map((entry) => entry.name).join('、')
            const written = (mergedEnv.applied || []).map((item) => item.profile).join('、')
            const runningNow = Array.isArray(mergedEnv.running) ? mergedEnv.running : []
            const applyHint = !runningNow.length
              ? t('改动在下次用这个实例启动时生效。')
              : runningNow.every((item) => item.hotReload)
                ? t('改动会立刻加载到正在运行的实例。')
                : t('改动会立刻加载到支持热加载的运行中实例；其余实例仍在下次启动时生效。')
            el.usage.textContent = [
              users ? t('在用的启动项：{names}', { names: users }) : t('还没有启动项用这个实例。'),
              written ? t('现在装在配置：{names}。', { names: written }) : '',
              mergedEnv.following ? t('跟随上游 {repo}：这里的改动记成本地改动，上游更新后会重放。', { repo: mergedEnv.source.repo }) : '',
              applyHint,
            ].filter(Boolean).join(' ')
          }
          globalThis.onEnvironmentConfigSaved?.(mergedEnv)
        } else {
          el.editForm.dataset.environment = ''
          await load()
          targetEnv = opened() || env
        }
        paintEnvSaveStatus('saved')
        envAutoSave.saving = false
        syncEnvSaveButton(targetEnv)
      } catch (error) {
        paintEnvSaveStatus('error', t('保存失败：{error}', { error: error.message }))
      } finally {
        envAutoSave.saving = false
        envAutoSave.inFlight = null
        syncEnvSaveButton(opened())
      }
    })()
    envAutoSave.inFlight = runSave
    return runSave
  }
  el.name.oninput = () => {
    paintEnvSaveStatus('idle')
    syncEnvSaveButton()
  }
  const DEFAULT_DESKTOP_ENHANCE = [
    { name: 'dsh-x-desktop-notify', spec: '0.1.2', installSpec: 'dsh-x-desktop-notify@0.1.2', title: '原生通知', description: '调用系统原生通知，点击通知直达对应会话', icon: 'lucide-info', tone: 'blue', officialTag: true },
    { name: 'dsh-x-sidebar-browser', spec: '0.1.4', installSpec: 'dsh-x-sidebar-browser@0.1.4', title: '侧栏浏览器', description: '让智能体查看并操作侧栏网页', icon: 'lucide-globe', tone: 'cyan', officialTag: true },
  ]
  const marketState = {
    category: 'curated',
    q: '',
    loading: false,
    loadedOnce: false,
    installingSpec: '',
    // 上一次市场索引响应对应的搜索关键词：服务端已按 q 过滤时客户端不要再二次筛掉关键词命中项
    indexQuery: '',
    animate: false,
    curatedError: '',
    desktopEnhance: DEFAULT_DESKTOP_ENHANCE,
    curatedCategories: [],
    curated: [],
    sources: [],
    activeUrl: '',
    indexLoading: false,
    indexLoaded: false,
    indexError: '',
    indexCategory: 'all',
    indexCategories: [],
    indexEntries: [],
    indexTotal: 0,
    indexNextOffset: null,
    marketIcons: {},
    seq: 0,
    indexSeq: 0,
    searchTimer: 0,
  }
  function installedPluginMap(env) {
    const map = new Map()
    for (const item of Array.isArray(env?.plugins) ? env.plugins : []) {
      map.set(item.name, item)
    }
    const bundle = map.get('dsh-x-desktop-bundle')
    if (bundle) {
      for (const item of DEFAULT_DESKTOP_ENHANCE) {
        if (!map.has(item.name)) map.set(item.name, { name: item.name, enabled: bundle.enabled, official: false })
      }
    }
    return map
  }
  function marketCardHtml(item, installedMap, { localizeDesktop = false, tone = '', index = 0, source = 'curated' } = {}) {
    const name = String(item.name || '')
    // 精选清单带了英文字段（titleEn / descriptionEn）就在英文界面用它，没带才退回中文原文
    const english = document.documentElement.lang === 'en'
    const title = localizeDesktop ? t(item.title || name) : ((english && item.titleEn) || item.title || name)
    const desc = localizeDesktop ? t(item.description || '') : ((english && item.descriptionEn) || item.description || '')
    const existing = installedMap.get(name)
    const realIcon = (typeof item.icon === 'string' && !item.icon.startsWith('lucide-') ? item.icon : '')
      || marketState.marketIcons[name]
      || ''
    const fallbackIcon = (typeof item.icon === 'string' && item.icon.startsWith('lucide-') ? item.icon : '')
      || pluginVisualMeta(name).icon
      || 'lucide-package'
    const iconHtml = renderPluginIconHtml({
      realIcon,
      fallbackIcon,
      tone: tone || item.tone || toneForPluginName(name),
    })
    const badge = item.officialTag
      ? `<span class="plugin-market-tag is-official">${escapeHtml(t('官方'))}</span>`
      : item.stars === 5
        ? `<span class="plugin-market-tag is-star">${escapeHtml(t('推荐'))}</span>`
        : item.sourceTag
          ? `<span class="plugin-market-tag">${escapeHtml(item.sourceTag)}</span>`
          : ''
    const version = item.version || item.spec || ''
    const subText = item.officialTag || item.stars ? '' : (version ? `v${version}` : (item.author || ''))
    const installSpec = String(item.installSpec || (version ? `${name}@${version}` : name))
    const isInstalling = busy && marketState.installingSpec === installSpec
    // 市场页签聚焦浏览与安装：已装插件展示状态标识，开关/卸载在「已安装」子页签操作；点击卡片主体弹出详情与 README。
    const rightControl = existing
      ? `<span class="plugin-market-installed"><svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-check"/></svg><span>${escapeHtml(t('已安装'))}</span></span>`
      : `<button class="ghost plugin-market-install${isInstalling ? ' is-installing' : ''}" type="button" data-market-install="${escapeHtml(installSpec)}" ${busy ? 'disabled' : ''}>${escapeHtml(t(isInstalling ? '安装中…' : '安装'))}</button>`
    const delayIdx = Math.min(index, 12)
    return `<div class="plugin-market-card is-clickable${existing ? ' is-installed' : ''}" tabindex="0" data-plugin-market-detail="${escapeHtml(name)}" data-plugin-detail-source="${escapeHtml(source)}" style="--i:${delayIdx}" title="${escapeHtml(`${name}${desc ? `\n${desc}` : ''}`)}">${iconHtml}<div class="plugin-market-meta"><div class="plugin-market-name"><span>${escapeHtml(title)}</span>${badge}${subText ? `<span class="plugin-market-sub">${escapeHtml(subText)}</span>` : ''}</div>${desc ? `<div class="plugin-market-desc">${escapeHtml(desc)}</div>` : ''}</div>${rightControl}</div>`
  }
  function filterLocalCards(items, q, localize = false) {
    const terms = String(q || '').trim().toLowerCase().split(/\s+/).filter(Boolean)
    if (!terms.length) return items
    return items.filter((item) => {
      const tags = [
        ...(Array.isArray(item.keywords) ? item.keywords : []),
        ...(Array.isArray(item.tags) ? item.tags : []),
        ...(Array.isArray(item.labels) ? item.labels : []),
        item.author,
        item.sourceTag,
        item.category,
        item.categoryTitle,
        item.installSpec,
        item.officialTag ? `${t('官方')} official` : '',
        item.stars === 5 ? `${t('推荐')} recommended` : '',
      ]
      const hay = [
        item.name,
        item.title,
        item.titleEn,
        localize ? t(item.title) : '',
        item.description,
        item.descriptionEn,
        localize ? t(item.description) : '',
        ...tags,
      ].filter((part) => typeof part === 'string').join('\n').toLowerCase()
      return terms.every((term) => hay.includes(term))
    })
  }

  /** 已安装插件按名称（含 @scope/）、本地化标题、说明、版本、作者/关键词与状态标签过滤。 */
  function filterInstalledPlugins(plugins, q) {
    const terms = String(q || '').trim().toLowerCase().split(/\s+/).filter(Boolean)
    if (!terms.length) return plugins
    return plugins.filter((plugin) => {
      const disabled = !plugin.official && plugin.enabled === false
      const tags = [
        plugin.official ? `${t('官方组件')} official` : '',
        plugin.local ? `${t('本地路径')} local` : '',
        plugin.offline ? `${t('离线文件')} offline` : '',
        plugin.origin === LOCAL_ORIGIN ? `${t('本地改动')} local change` : '',
        plugin.bundle === false ? `${t('不挂载')} unmounted` : '',
        disabled ? `${t('已禁用')} disabled` : '',
        ...(Array.isArray(plugin.keywords) ? plugin.keywords : []),
        ...(Array.isArray(plugin.tags) ? plugin.tags : []),
      ]
      const hay = [
        plugin.name,
        plugin.title,
        plugin.displayName,
        plugin.description,
        plugin.descriptionEn,
        plugin.spec,
        plugin.author,
        ...tags,
      ].filter((part) => typeof part === 'string' && part).join('\n').toLowerCase()
      return terms.every((term) => hay.includes(term))
    })
  }

  function paintPluginSearchCount(count) {
    if (!el.searchCount) return
    const query = String(marketState.q || '').trim()
    el.searchCount.hidden = !query
    el.searchCount.textContent = query ? t('匹配 {n} 个插件', { n: count }) : ''
  }

  function resetPluginSearch() {
    if (typeof marketState === 'undefined') return
    clearTimeout(marketState.searchTimer)
    // 上一轮若按关键词拉过市场索引，entries 只是命中子集：标记索引失效，下次进市场会重新拉全量
    if (marketState.indexQuery) marketState.indexLoaded = false
    marketState.q = ''
    marketState.indexQuery = ''
    if (el.addSearch) el.addSearch.value = ''
    if (el.addError) el.addError.hidden = true
    if (el.searchCount) {
      el.searchCount.hidden = true
      el.searchCount.textContent = ''
    }
  }
  function mergeMarketIcons(nextIcons) {
    if (!nextIcons || typeof nextIcons !== 'object') return false
    let changed = false
    for (const [name, icon] of Object.entries(nextIcons)) {
      if (!icon || marketState.marketIcons[name] === icon) continue
      marketState.marketIcons[name] = icon
      changed = true
    }
    return changed
  }
  function refreshInstalledIconsIfVisible() {
    const env = opened()
    if (!env || activeTab !== 'plugins' || pluginSubTab !== 'installed') return
    renderView()
  }
  function paintMarket(env = opened()) {
    if (!el.addMarket) return
    const cat = pluginSubTab === 'market' ? 'market-index' : 'curated'
    marketState.category = cat
    if (el.addSource) {
      const showSources = cat === 'market-index' && marketState.sources.length > 1
      el.addSource.hidden = !showSources
      if (showSources) {
        const key = marketState.sources.map((src) => `${src.url}\0${src.title}`).join('\n')
        if (el.addSource.dataset.sources !== key) {
          el.addSource.dataset.sources = key
          el.addSource.innerHTML = marketState.sources.map((src) => `<option value="${escapeHtml(src.url)}">${escapeHtml(src.title || src.url)}</option>`).join('')
        }
        el.addSource.value = marketState.activeUrl || marketState.sources[0].url
      }
    }
    const isBusyLoading = marketState.loading || (cat === 'market-index' && marketState.indexLoading)
    if (el.addRefresh) {
      el.addRefresh.disabled = busy || isBusyLoading
      el.addRefresh.classList.toggle('is-loading', isBusyLoading)
    }
    if (el.addCategories) {
      const hasIndexCats = cat === 'market-index' && marketState.indexCategories.length > 0
      const prevScrollLeft = el.addCategories.scrollLeft || 0
      el.addCategories.hidden = !hasIndexCats
      if (hasIndexCats) {
        const allBtn = `<button type="button" class="plugin-market-tab${marketState.indexCategory === 'all' ? ' is-active' : ''}" data-index-cat="all">${escapeHtml(t('全部'))}</button>`
        const subBtns = marketState.indexCategories.map((item) => `<button type="button" class="plugin-market-tab${marketState.indexCategory === item.id ? ' is-active' : ''}" data-index-cat="${escapeHtml(item.id)}">${escapeHtml(item.title)}</button>`).join('')
        el.addCategories.innerHTML = allBtn + subBtns
        el.addCategories.scrollLeft = prevScrollLeft
        syncCategoryFade()
        // 刚从 hidden 放出来那一帧还量不到宽度，下一帧再量一次
        globalThis.requestAnimationFrame?.(syncCategoryFade)
      } else {
        el.addCategories.innerHTML = ''
      }
    }

    const installedMap = installedPluginMap(env)
    const sections = []
    let cardIdx = 0

    if (cat === 'curated' || cat === 'desktop-enhance') {
      const desktopItems = filterLocalCards(marketState.desktopEnhance, marketState.q, true)
      if (desktopItems.length) {
        sections.push(`<div><div class="plugin-market-group-title"><span>${escapeHtml(t('桌面增强'))}</span><span class="plugin-market-group-count">${desktopItems.length}</span></div><div class="plugin-market-grid">${desktopItems.map((item) => marketCardHtml(item, installedMap, { localizeDesktop: true, index: cardIdx++ })).join('')}</div></div>`)
      }
    }

    if (cat === 'curated') {
      if (marketState.curated.length) {
        const curatedMatches = filterLocalCards(marketState.curated, marketState.q)
        for (const group of marketState.curatedCategories) {
          const items = curatedMatches.filter((item) => item.category === group.id)
          if (!items.length) continue
          sections.push(`<div><div class="plugin-market-group-title"><span>${escapeHtml(t(group.zh) || group.zh)}</span><span class="plugin-market-group-count">${items.length}</span></div><div class="plugin-market-grid">${items.map((item) => marketCardHtml(item, installedMap, { tone: group.tone, index: cardIdx++ })).join('')}</div></div>`)
        }
      } else if (marketState.loading) {
        sections.push(globalThis.marketLoadingHtml
          ? globalThis.marketLoadingHtml(t('正在从 GitHub 获取精选插件…'))
          : `<div class="market-loading" role="status"><div class="market-loading-head"><span class="plugin-empty-spinner" aria-hidden="true"></span><span>${escapeHtml(t('正在从 GitHub 获取精选插件…'))}</span></div></div>`)
      } else if (marketState.curatedError) {
        sections.push(`<p class="hint profile-error">${escapeHtml(t('精选清单加载失败：{error}', { error: marketState.curatedError }))}</p>`)
      }
    }

    const query = String(marketState.q || '').trim()
    if (cat === 'market-index') {
      if (marketState.indexLoading && !marketState.indexEntries.length) {
        sections.push(globalThis.marketLoadingHtml
          ? globalThis.marketLoadingHtml(t('正在读取插件市场…'))
          : `<div class="market-loading" role="status"><div class="market-loading-head"><span class="plugin-empty-spinner" aria-hidden="true"></span><span>${escapeHtml(t('正在读取插件市场…'))}</span></div></div>`)
      } else if (marketState.indexError) {
        sections.push(`<p class="hint profile-error">${escapeHtml(t('索引加载失败：{error}', { error: marketState.indexError }))}</p>`)
      } else {
        // 服务端已经按同一个 q 过滤过索引时直接用返回条目，避免响应丢掉的 keywords 被客户端二次筛掉
        const matches = query && marketState.indexQuery === query
          ? marketState.indexEntries
          : filterLocalCards(marketState.indexEntries, marketState.q)
        if (matches.length) {
          sections.push(`<div class="plugin-market-grid">${matches.map((item) => marketCardHtml(item, installedMap, { index: cardIdx++, source: 'market' })).join('')}</div>`)
          if (marketState.indexNextOffset !== null) {
            sections.push(`<button type="button" class="ghost plugin-market-more" data-market-more="1" ${marketState.indexLoading ? 'disabled' : ''}>${escapeHtml(t('加载更多'))}</button>`)
          }
        }
      }
    }

    if (!sections.length) {
      sections.push(`<p class="hint">${escapeHtml(t('没有找到匹配的插件。'))}</p>`)
    }
    const serverMatched = cat === 'market-index' && query && marketState.indexQuery === query
      ? Math.max(0, Number(marketState.indexTotal) || 0)
      : 0
    paintPluginSearchCount(Math.max(cardIdx, serverMatched))
    const shouldAnimate = marketState.animate
    marketState.animate = false
    el.addMarket.classList.remove('is-entering')
    el.addMarket.innerHTML = sections.join('')
    if (shouldAnimate) {
      // 重排一帧让新挂载卡片触发阶梯入场，搜索/切状态时保持静止避免闪烁。
      void el.addMarket.offsetWidth
      el.addMarket.classList.add('is-entering')
    }
  }
  async function loadMarketIndex({ refresh = false, offset = 0, append = false, silent = false } = {}) {
    if (!el.addMarket) return
    const seq = ++marketState.indexSeq
    marketState.indexLoading = true
    if (!append) marketState.indexError = ''
    if (!silent) paintMarket()
    try {
      const qParam = pluginSubTab === 'market' ? String(marketState.q || '').trim() : ''
      const params = new URLSearchParams({
        limit: '120',
        offset: String(offset),
        ...(marketState.activeUrl ? { source: marketState.activeUrl } : {}),
        ...(marketState.indexCategory && marketState.indexCategory !== 'all' ? { category: marketState.indexCategory } : {}),
        ...(qParam ? { q: qParam } : {}),
        ...(refresh ? { refresh: '1' } : {}),
      })
      const data = await getJson(`/api/plugin-market?${params}`)
      if (seq !== marketState.indexSeq) return
      if (Array.isArray(data?.sources)) marketState.sources = data.sources
      if (typeof data?.activeUrl === 'string') marketState.activeUrl = data.activeUrl
      if (Array.isArray(data?.categories)) marketState.indexCategories = data.categories
      if (Array.isArray(data?.entries)) {
        marketState.indexEntries = append ? [...marketState.indexEntries, ...data.entries] : data.entries
      }
      marketState.indexQuery = qParam
      marketState.indexTotal = Number(data?.total) || 0
      marketState.indexNextOffset = data?.nextOffset ?? null
      const errText = data?.error || ''
      // 后台静默预取失败不污染市场错误状态，也不标记 indexLoaded，等用户切进「插件市场」时自动重试
      marketState.indexError = (silent && pluginSubTab !== 'market' && errText) ? '' : errText
      marketState.indexLoaded = !errText
      if (mergeMarketIcons(data?.marketIcons)) refreshInstalledIconsIfVisible()
    } catch (error) {
      if (seq !== marketState.indexSeq) return
      marketState.indexLoaded = false
      if (!silent || pluginSubTab === 'market') marketState.indexError = error instanceof Error ? error.message : String(error)
    } finally {
      if (seq === marketState.indexSeq) {
        marketState.indexLoading = false
        if (!silent || pluginSubTab === 'market') paintMarket()
      }
    }
  }
  async function loadPluginMarket({ refresh = false, silent = false } = {}) {
    if (!el.addMarket) return
    marketState.loadedOnce = true
    const seq = ++marketState.seq
    marketState.loading = true
    if (!silent) marketState.curatedError = ''
    if (!silent) paintMarket()
    // 精选列表走快速路径先渲染，同时异步拉取官方 DSH 市场索引拿到各插件真实图标
    const indexPromise = (refresh || !marketState.indexLoaded)
      ? loadMarketIndex({ refresh, silent: silent || pluginSubTab !== 'market' })
      : Promise.resolve()
    try {
      const params = new URLSearchParams({
        scope: 'curated',
        ...(refresh ? { refresh: '1' } : {}),
      })
      const data = await getJson(`/api/plugin-market?${params}`)
      if (seq !== marketState.seq) return
      if (Array.isArray(data?.desktopEnhance) && data.desktopEnhance.length) {
        marketState.desktopEnhance = data.desktopEnhance.map((item) => {
          const base = DEFAULT_DESKTOP_ENHANCE.find((d) => d.name === item.name)
          return {
            ...base,
            ...item,
            title: item.label || base?.title || item.name,
            description: base?.description || '',
            officialTag: true,
          }
        })
      }
      let metaChanged = false
      if (Array.isArray(data?.curatedCategories)) marketState.curatedCategories = data.curatedCategories
      if (Array.isArray(data?.curated) && data.curated.length) {
        marketState.curated = data.curated
        metaChanged = true
      }
      if (mergeMarketIcons(data?.marketIcons)) metaChanged = true
      if (metaChanged) refreshInstalledIconsIfVisible()
      marketState.curatedError = data?.curatedError || ''
    } catch (error) {
      if (seq !== marketState.seq) return
      if (!silent) marketState.curatedError = error instanceof Error ? error.message : String(error)
    } finally {
      if (seq === marketState.seq) {
        marketState.loading = false
        if (!silent || pluginSubTab === 'curated' || pluginSubTab === 'market') paintMarket()
      }
    }
    await indexPromise
  }
  function submitAddPlugin(spec, { fromMarketCard = false } = {}) {
    const env = opened()
    const clean = String(spec || '').trim()
    if (!env || !clean) { el.spec?.focus?.(); return }
    const targetError = fromMarketCard ? el.addError : (el.addDialogError || el.addError)
    if (fromMarketCard && el.addError) el.addError.hidden = true
    if (!fromMarketCard && el.addDialogError) el.addDialogError.hidden = true
    marketState.installingSpec = fromMarketCard ? clean : ''
    void run(() => post('/api/environments/plugins/add', { id: env.id, spec: clean }), {
      after: (result) => {
        marketState.installingSpec = ''
        notifyLiveChange(result)
        if (!fromMarketCard) {
          if (el.spec) el.spec.value = ''
          pluginSubTab = 'installed'
          closeAddDialog(true)
        } else {
          paintMarket()
        }
      },
      onError: (error) => {
        marketState.installingSpec = ''
        if (fromMarketCard) paintMarket()
        if (targetError) {
          targetError.textContent = error.message
          targetError.hidden = false
          if (!fromMarketCard) el.spec?.focus?.()
        } else {
          notify(error.message)
        }
      },
    })
  }
  if (el.addRefresh) {
    el.addRefresh.onclick = () => {
      marketState.animate = true
      void loadPluginMarket({ refresh: true })
    }
  }
  if (el.addSource) {
    el.addSource.onchange = () => {
      marketState.activeUrl = el.addSource.value
      marketState.indexCategory = 'all'
      marketState.animate = true
      void loadMarketIndex({ offset: 0 })
    }
  }
  if (el.addSearch) {
    el.addSearch.oninput = () => {
      marketState.q = el.addSearch.value
      if (el.addError) el.addError.hidden = true
      if (pluginSubTab === 'installed') {
        renderView()
        return
      }
      paintMarket()
      if (pluginSubTab === 'market') {
        clearTimeout(marketState.searchTimer)
        marketState.searchTimer = setTimeout(() => {
          void loadMarketIndex({ offset: 0 })
        }, 180)
      }
    }
  }
  if (el.addCategories) {
    el.addCategories.onclick = (event) => {
      const indexCatBtn = event.target.closest?.('[data-index-cat]')
      if (!indexCatBtn) return
      const nextCat = indexCatBtn.dataset.indexCat || 'all'
      if (nextCat === marketState.indexCategory) return
      indexCatBtn.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
      marketState.indexCategory = nextCat
      marketState.animate = true
      void loadMarketIndex({ offset: 0 })
    }
    el.addCategories.addEventListener?.('scroll', syncCategoryFade, { passive: true })
    globalThis.addEventListener?.('resize', syncCategoryFade)
    el.addCategories.addEventListener?.('wheel', (event) => {
      if (!event || el.addCategories.scrollWidth <= el.addCategories.clientWidth) return
      const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY
      if (!delta) return
      event.preventDefault?.()
      el.addCategories.scrollLeft += delta
    }, { passive: false })
  }
  function findMarketPluginByName(name, source = '') {
    const clean = String(name || '')
    if (!clean) return null
    if (source === 'market') {
      return marketState.indexEntries.find((item) => item.name === clean)
        || marketState.curated.find((item) => item.name === clean)
        || marketState.desktopEnhance.find((item) => item.name === clean)
        || null
    }
    return marketState.desktopEnhance.find((item) => item.name === clean)
      || marketState.curated.find((item) => item.name === clean)
      || marketState.indexEntries.find((item) => item.name === clean)
      || null
  }

  function normalizePluginRepoUrl(value) {
    if (!value) return ''
    let raw = ''
    if (typeof value === 'string') raw = value.trim()
    else if (typeof value === 'object' && typeof value.url === 'string') raw = value.url.trim()
    if (!raw) return ''
    raw = raw.replace(/^git\+/, '').replace(/\.git$/i, '')
    if (/^github:/i.test(raw)) raw = `https://github.com/${raw.slice(7)}`
    return typeof safeExternalHref === 'function' ? safeExternalHref(raw) : (/^https?:\/\//i.test(raw) ? raw : '')
  }

  async function openPluginDetailModal({ name, source = 'installed', focusVersion = false, installedPlugin = null, marketItem = null } = {}) {
    const modal = globalThis.toolDetailModal
    const pkgName = String(name || installedPlugin?.name || marketItem?.name || '').trim()
    if (!modal?.el || !pkgName) return
    const seq = modal.nextSeq()
    modal.reset()

    const english = document.documentElement?.lang === 'en'
    let remoteData = null
    const localMarket = marketItem || findMarketPluginByName(pkgName, source)

    const currentInstalled = () => {
      const env = opened()
      const map = installedPluginMap(env)
      return map.get(pkgName) || (env?.plugins || []).find((item) => item.name === pkgName) || (source === 'installed' ? installedPlugin : null)
    }

    const paintPluginDetail = ({ readmeLoading = false, readmeError = '' } = {}) => {
      if (!modal.isCurrent(seq)) return
      const env = opened()
      const inst = currentInstalled()
      const isBundleChild = Boolean(inst && !(env?.plugins || []).some((item) => item.name === pkgName))
      const isOfficial = Boolean(inst?.official || localMarket?.officialTag)
      const isDisabled = Boolean(inst && !inst.official && inst.enabled === false)
      const upgradable = Boolean(inst && (inst.upgradable ?? (!inst.official && !inst.local && typeof exactVersionSpec === 'function' && exactVersionSpec(inst.spec))))
      const updateInfo = (env?.id && typeof pluginUpdates !== 'undefined' ? pluginUpdates[env.id]?.[pkgName] : null) || null
      const hasUpdate = Boolean(upgradable && updateInfo?.available && updateInfo.latest)

      const visual = pluginVisualMeta(pkgName)
      const realIcon = remoteData?.icon || inst?.icon || (typeof localMarket?.icon === 'string' && !localMarket.icon.startsWith('lucide-') ? localMarket.icon : '') || marketState.marketIcons[pkgName] || ''
      const fallbackIcon = (typeof localMarket?.icon === 'string' && localMarket.icon.startsWith('lucide-') ? localMarket.icon : '') || visual.icon || 'lucide-package'
      const iconHost = byId('toolDetailIcon')
      if (iconHost) {
        iconHost.innerHTML = renderPluginIconHtml({ realIcon, fallbackIcon, tone: localMarket?.tone || visual.tone })
        iconHost.querySelector?.('img')?.addEventListener?.('error', handleIconImageError, { once: true })
      }

      const isDesktopEnhance = marketState.desktopEnhance.some((d) => d.name === pkgName)
      const localTitle = isDesktopEnhance
        ? t(localMarket?.title || pkgName)
        : ((english && localMarket?.titleEn) || localMarket?.title || pkgName)
      const titleText = ((english && remoteData?.titleEn) || remoteData?.title) || localTitle || pkgName
      const titleEl = byId('toolDetailTitle')
      if (titleEl) titleEl.textContent = titleText

      const verRaw = (source === 'installed' && inst?.versionEditable && (inst.current || inst.spec)) || remoteData?.version || inst?.spec || localMarket?.version || localMarket?.spec || ''
      const verText = verRaw ? (String(verRaw).startsWith('v') || String(verRaw).includes('/') ? String(verRaw) : `v${verRaw}`) : ''
      const verEl = byId('toolDetailVersion')
      if (verEl) {
        verEl.textContent = verText
        verEl.hidden = !verText
      }

      const badgesEl = byId('toolDetailBadges')
      if (badgesEl) {
        badgesEl.textContent = ''
        const badgeList = []
        if (isOfficial) badgeList.push({ label: inst?.official ? t('官方组件') : t('官方'), tone: 'is-official' })
        else if (localMarket?.stars === 5) badgeList.push({ label: t('推荐'), tone: 'is-star' })
        if (remoteData?.badge && !isOfficial) badgeList.push({ label: remoteData.badge })
        if (remoteData?.sourceTag || localMarket?.sourceTag) badgeList.push({ label: remoteData?.sourceTag || localMarket.sourceTag })
        if (inst?.local) badgeList.push({ label: t('本地路径') })
        if (inst?.offline) badgeList.push({ label: t('离线文件') })
        if (inst?.origin === LOCAL_ORIGIN) badgeList.push({ label: t('本地改动') })
        if (isDisabled) badgeList.push({ label: t('已禁用') })
        else if (inst) badgeList.push({ label: t('已安装'), tone: 'is-ready' })
        if (hasUpdate) badgeList.push({ label: t('可更新至 {latest}', { latest: updateInfo.latest }), tone: 'is-official' })
        for (const badge of badgeList) {
          const span = document.createElement('span')
          span.className = `plugin-status plugin-market-tag${badge.tone ? ` ${badge.tone}` : ''}`
          span.textContent = badge.label
          badgesEl.append(span)
        }
        badgesEl.hidden = !badgeList.length
      }

      const subEl = byId('toolDetailSub')
      if (subEl) {
        subEl.textContent = pkgName
        subEl.hidden = titleText === pkgName
      }

      const repoUrl = normalizePluginRepoUrl(remoteData?.repository || remoteData?.homepage || localMarket?.repository || localMarket?.homepage)
      const extEl = byId('toolDetailExternal')
      if (extEl) {
        if (repoUrl) {
          extEl.href = repoUrl
          extEl.hidden = false
        } else {
          extEl.hidden = true
        }
      }

      const localDesc = isDesktopEnhance
        ? t(localMarket?.description || '')
        : ((english && localMarket?.descriptionEn) || localMarket?.description || inst?.description || '')
      const fullDesc = ((english && remoteData?.descriptionEn) || remoteData?.description) || localDesc || ''
      const descEl = byId('toolDetailDesc')
      if (descEl) {
        descEl.textContent = fullDesc
        descEl.hidden = !fullDesc
      }

      const authorRaw = remoteData?.author ?? localMarket?.author
      const authorText = typeof authorRaw === 'string'
        ? authorRaw
        : (authorRaw && typeof authorRaw === 'object' ? (authorRaw.name || '') : '')
      const metaEl = byId('toolDetailMeta')
      if (metaEl) {
        metaEl.textContent = ''
        const entries = [
          { label: t('包名'), value: pkgName, mono: true },
          verRaw ? { label: t('版本'), value: String(verRaw), mono: true } : null,
          authorText ? { label: t('作者'), value: authorText } : null,
          remoteData?.license ? { label: t('许可证'), value: String(remoteData.license) } : null,
          repoUrl ? { label: t('项目地址'), value: repoUrl, mono: true, wide: true } : null,
          remoteData?.pkgDir ? { label: t('安装目录'), value: String(remoteData.pkgDir), mono: true, wide: true } : null,
        ].filter(Boolean)
        for (const entry of entries) {
          const cell = document.createElement('div')
          cell.className = `tool-detail-meta-item${entry.wide ? ' is-wide' : ''}`
          const lbl = document.createElement('span')
          lbl.className = 'tool-detail-meta-label'
          lbl.textContent = entry.label
          const val = document.createElement(entry.mono ? 'code' : 'span')
          val.className = `tool-detail-meta-value${entry.mono ? ' is-mono' : ''}`
          val.textContent = entry.value
          cell.append(lbl, val)
          metaEl.append(cell)
        }
        metaEl.hidden = !entries.length
      }

      const highlightsEl = byId('toolDetailHighlights')
      if (highlightsEl) {
        highlightsEl.textContent = ''
        const keywords = Array.isArray(remoteData?.keywords) ? remoteData.keywords.filter(Boolean) : []
        if (keywords.length) {
          const head = document.createElement('div')
          head.className = 'tool-detail-section-head'
          const headTitle = document.createElement('span')
          headTitle.className = 'tool-detail-section-title'
          headTitle.textContent = t('标签')
          head.append(headTitle)
          const wrap = document.createElement('div')
          wrap.className = 'tool-detail-chips'
          for (const kw of keywords.slice(0, 16)) {
            const chip = document.createElement('span')
            chip.className = 'tool-detail-chip'
            chip.textContent = String(kw)
            wrap.append(chip)
          }
          highlightsEl.append(head, wrap)
          highlightsEl.hidden = false
        } else {
          highlightsEl.hidden = true
        }
      }

      const docSection = byId('toolDetailDocSection')
      const docTitle = byId('toolDetailDocTitle')
      const docStatus = byId('toolDetailDocStatus')
      const docContent = byId('toolDetailDocContent')
      if (docSection && docContent) {
        if (readmeLoading) {
          if (typeof modal.setDocLoading === 'function') {
            modal.setDocLoading({
              title: 'README',
              statusText: t('正在读取插件详情与说明文档…'),
              loadingText: t('正在读取插件详情与说明文档…'),
            })
          } else {
            docSection.hidden = false
            if (docTitle) docTitle.textContent = 'README'
            if (docStatus) { docStatus.textContent = t('正在读取插件详情与说明文档…'); docStatus.hidden = false }
            docContent.textContent = t('正在读取…')
          }
        } else {
          const errorText = readmeError ? t('读取说明文档失败：{error}', { error: readmeError }) : ''
          const rawDoc = errorText || remoteData?.readme || t('暂无 README 说明文档。')
          if (typeof modal.setDocContent === 'function') {
            modal.setDocContent({
              title: 'README',
              markdown: readmeError ? '' : (remoteData?.readme || ''),
              errorText,
              emptyText: t('暂无 README 说明文档。'),
              statusText: remoteData?.readmeTruncated ? t('内容较长，已截断展示') : '',
              repoUrl,
              homepage: remoteData?.homepage || localMarket?.homepage || '',
              pkgName,
              readmeSource: remoteData?.readmeSource || '',
            })
          } else {
            docSection.hidden = false
            if (docTitle) docTitle.textContent = 'README'
            if (docStatus) {
              if (remoteData?.readmeTruncated) {
                docStatus.textContent = t('内容较长，已截断展示')
                docStatus.hidden = false
              } else {
                docStatus.hidden = true
              }
            }
            // 严格通过 textContent 渲染外部 README 文本，防止恶意插件包注入 HTML/脚本
            docContent.textContent = rawDoc
          }
        }
      }

      const footer = byId('toolDetailFooter')
      if (footer) {
        footer.textContent = ''
        const closeBtn = document.createElement('button')
        closeBtn.type = 'button'
        closeBtn.className = 'ghost'
        closeBtn.textContent = t('关闭')
        closeBtn.onclick = () => modal.close()

        const errEl = byId('toolDetailError')
        const showModalError = (msg) => {
          if (errEl) { errEl.textContent = msg; errEl.hidden = !msg }
        }

        if (inst && env && !inst.official && !isBundleChild) {
          const removeBtn = document.createElement('button')
          removeBtn.type = 'button'
          removeBtn.className = 'ghost danger'
          removeBtn.disabled = busy
          removeBtn.textContent = t('移除')
          removeBtn.onclick = async () => {
            showModalError('')
            removeBtn.disabled = true
            let ok = false
            await run(() => post('/api/environments/plugins/remove', { id: env.id, name: pkgName }), {
              after: (result) => { ok = true; notifyLiveChange(result) },
              onError: (error) => showModalError(error.message),
            })
            if (ok && modal.isCurrent(seq)) modal.close()
            else paintPluginDetail()
          }

          const toggleBtn = document.createElement('button')
          toggleBtn.type = 'button'
          toggleBtn.className = 'ghost'
          toggleBtn.disabled = busy || remoteData?.toggleable === false
          toggleBtn.textContent = isDisabled ? t('启用') : t('禁用')
          toggleBtn.onclick = async () => {
            showModalError('')
            toggleBtn.disabled = true
            await run(() => post('/api/environments/plugins/toggle', { id: env.id, name: pkgName, enabled: isDisabled }), {
              onError: (error) => showModalError(error.message),
            })
            paintPluginDetail()
          }

          footer.append(removeBtn, toggleBtn)
          if (hasUpdate) {
            const upgradeBtn = document.createElement('button')
            upgradeBtn.type = 'button'
            upgradeBtn.className = 'primary'
            upgradeBtn.disabled = busy
            upgradeBtn.textContent = t('更新到 {latest}', { latest: updateInfo.latest })
            upgradeBtn.onclick = async () => {
              showModalError('')
              upgradeBtn.disabled = true
              await run(() => post('/api/environments/plugins/upgrade', { id: env.id, name: pkgName }), {
                after: (result) => {
                  recordPluginUpgrade(env.id, result)
                  const failed = (result?.failed || []).map((item) => `${item.name}：${item.error}`).join('\n')
                  if (failed) showModalError(failed)
                  notifyLiveChange(result)
                },
                onError: (error) => showModalError(error.message),
              })
              paintPluginDetail()
              if (modal.isCurrent(seq)) void loadVersions()
            }
            footer.append(closeBtn, upgradeBtn)
          } else {
            footer.append(closeBtn)
          }
        } else if (inst) {
          const badge = document.createElement('span')
          badge.className = 'plugin-market-installed'
          badge.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-check"/></svg><span>${escapeHtml(t('已安装'))}</span>`
          footer.append(badge, closeBtn)
        } else if (env) {
          const specVer = remoteData?.version || localMarket?.version || localMarket?.spec || ''
          const installSpec = String(remoteData?.installSpec || localMarket?.installSpec || (specVer ? `${pkgName}@${specVer}` : pkgName))
          const installBtn = document.createElement('button')
          installBtn.type = 'button'
          installBtn.className = 'primary'
          installBtn.disabled = busy
          installBtn.textContent = (busy && marketState.installingSpec === installSpec) ? t('安装中…') : t('安装')
          installBtn.onclick = async () => {
            showModalError('')
            installBtn.disabled = true
            installBtn.textContent = t('安装中…')
            marketState.installingSpec = installSpec
            await run(() => post('/api/environments/plugins/add', { id: env.id, spec: installSpec }), {
              after: (result) => { marketState.installingSpec = ''; notifyLiveChange(result) },
              onError: (error) => {
                marketState.installingSpec = ''
                showModalError(error.message)
              },
            })
            paintPluginDetail()
          }
          footer.append(closeBtn, installBtn)
        } else {
          footer.append(closeBtn)
        }
      }
    }

    // 版本控件独立于详情重绘，避免异步到达的说明文档重置选择。
    const id = opened()?.id
    const select = byId('pluginVersion')
    const apply = byId('pluginVersionApply')
    const status = byId('pluginVersionStatus')
    let request = 0
    async function loadVersions(message = '') {
      if (source !== 'installed' || !currentInstalled()?.versionEditable) return
      const ticket = ++request
      const active = () => modal.isCurrent(seq) && ticket === request && opened()?.id === id
      byId('pluginVersionSection').hidden = false
      status.textContent = t('加载中…')
      apply.hidden = true
      select.parentElement.hidden = true
      try {
        const data = await post('/api/environments/plugins/versions', { id, name: pkgName })
        if (!active()) return
        if (!data.versions.length) throw new Error(t('没有可用版本'))
        status.textContent = message
        select.parentElement.hidden = false
        select.disabled = false
        apply.hidden = false
        apply.className = 'primary'
        apply.textContent = t('应用版本')
        const populate = (current, latest) => {
          select.replaceChildren(...data.versions.map((version) => {
            const labels = [version, version === current && t('当前'), version === latest && t('最新')]
            return new Option(labels.filter(Boolean).join(' · '), version)
          }))
          if (data.versions.includes(current)) select.value = current
          else if (data.versions.includes(latest)) select.value = latest
          select.onchange = () => { apply.disabled = select.value === current }
          select.onchange()
          syncUiSelect(select)
        }
        populate(data.current, data.latest)
        if (focusVersion) byId('pluginVersionTrigger').focus()
        apply.onclick = async () => {
          if (!active() || busy) return
          status.textContent = ''
          apply.disabled = select.disabled = true
          syncUiSelect(select)
          let conflict = false
          await run(() => post('/api/environments/plugins/version', { id, name: pkgName, version: select.value, expectedSpec: data.spec }), {
            after: (result) => {
              pluginUpdates[id] = { ...pluginUpdates[id], [pkgName]: result.update }
              bumpPluginRevision(id)
              if (!active()) return
              if (result.changed) data.spec = result.update.current
              populate(result.update.current, result.update.latest)
              notifyLiveChange(result)
            },
            onError: (error) => {
              if (!active()) return
              status.textContent = error.message
              conflict = error.message.includes('插件已被移除或版本已变化')
            },
          })
          if (!active()) return
          if (conflict) {
            paintPluginDetail()
            return loadVersions(status.textContent)
          }
          select.disabled = false
          select.onchange()
          syncUiSelect(select)
          paintPluginDetail()
        }
      } catch (error) {
        if (!active()) return
        status.textContent = t('加载版本信息失败：{message}', { message: error.message })
        apply.hidden = apply.disabled = false
        apply.className = 'ghost'
        apply.textContent = t('重试')
        apply.onclick = () => loadVersions()
        if (focusVersion) apply.focus()
      }
    }

    modal.open()
    paintPluginDetail({ readmeLoading: true })
    void loadVersions()

    try {
      const env = opened()
      const params = new URLSearchParams({ name: pkgName, source })
      if (env?.targetProfile) params.set('profile', env.targetProfile)
      if (env?.id) params.set('envId', env.id)
      const scopeOpts = env?.targetHome ? { launchId: '', home: env.targetHome } : {}
      const data = await getJson(`/api/plugins/detail?${params.toString()}`, scopeOpts)
      if (!modal.isCurrent(seq)) return
      remoteData = data && typeof data === 'object' ? data : null
      paintPluginDetail({ readmeLoading: false })
    } catch (error) {
      if (!modal.isCurrent(seq)) return
      paintPluginDetail({ readmeLoading: false, readmeError: error instanceof Error ? error.message : String(error) })
    }
  }

  if (el.plugins) {
    const openInstalledCard = (card, focusVersion = false) => {
      const name = card?.dataset?.pluginDetail
      if (!name) return
      const env = opened()
      const plugin = (env?.plugins || []).find((item) => item.name === name) || null
      void openPluginDetailModal({ name, source: 'installed', installedPlugin: plugin, focusVersion })
    }
    el.plugins.addEventListener?.('click', (event) => {
      if (event.target?.closest?.('[data-plugin-version]')) return openInstalledCard(event.target.closest('[data-plugin-detail]'), true)
      if (event.target?.closest?.('button, a, input, select, textarea, label')) return
      const card = event.target?.closest?.('[data-plugin-detail]')
      if (card) openInstalledCard(card)
    })
    el.plugins.addEventListener?.('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return
      const card = event.target?.matches?.('[data-plugin-detail]') ? event.target : null
      if (!card) return
      event.preventDefault()
      openInstalledCard(card)
    })
  }
  if (el.addMarket) {
    const openMarketCard = (card) => {
      const name = card?.dataset?.pluginMarketDetail
      if (!name) return
      const source = card.dataset.pluginDetailSource || (pluginSubTab === 'market' ? 'market' : 'curated')
      const marketItem = findMarketPluginByName(name, source)
      void openPluginDetailModal({ name, source, marketItem })
    }
    el.addMarket.onclick = (event) => {
      const moreBtn = event.target.closest?.('[data-market-more]')
      if (moreBtn && marketState.indexNextOffset !== null && !marketState.indexLoading) {
        void loadMarketIndex({ offset: marketState.indexNextOffset, append: true })
        return
      }
      const installBtn = event.target.closest?.('[data-market-install]')
      if (installBtn && !installBtn.disabled) {
        event.stopPropagation?.()
        submitAddPlugin(installBtn.dataset.marketInstall, { fromMarketCard: true })
        return
      }
      if (event.target?.closest?.('button, a, input, select, textarea, label')) return
      const card = event.target.closest?.('[data-plugin-market-detail]')
      if (card) openMarketCard(card)
    }
    el.addMarket.addEventListener?.('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return
      const card = event.target?.matches?.('[data-plugin-market-detail]') ? event.target : null
      if (!card) return
      event.preventDefault()
      openMarketCard(card)
    })
  }
  el.addForm.onsubmit = (event) => {
    event.preventDefault()
    submitAddPlugin(el.spec.value)
  }
  // 复制 / 导出 / 删除：详情页的按钮和卡片的「更多操作」都走这三个，复制完都进新实例的详情
  function duplicateEnvironment(env) {
    if (!env) return
    const name = t('{name} 副本', { name: env.name })
    void run(() => post('/api/environments/create', { name: nameMax ? name.slice(0, nameMax) : name, from: env.id }), { after: (result) => { openedId = result.environment.id } })
  }
  function exportEnvironment(env) {
    if (env) openExportDialog(env)
  }
  async function removeEnvironment(env) {
    if (!env || !(await appConfirm(t('删除实例「{name}」？实例清单和对应配置目录都会被彻底删除，不可恢复。', { name: env.name }), { title: t('删除实例') }))) return
    void run(() => post('/api/environments/remove', { id: env.id, removeProfile: true }), {
      after: () => {
        if (typeof pluginUpdates !== 'undefined') delete pluginUpdates[env.id]
        openedId = ''
        if (!byId('launchPluginsDialog')?.hidden) void globalThis.closeLaunchPlugins?.({ afterDelete: true })
      },
    })
  }
  el.duplicate.onclick = () => duplicateEnvironment(opened())
  el.remove.onclick = () => { void removeEnvironment(opened()) }
  if (el.pushButton) el.pushButton.onclick = () => { const env = opened(); if (env) void openPushDialog(env) }
  if (el.pullButton) el.pullButton.onclick = () => { const env = opened(); if (env) openPullDialog(env) }

  // ---- 跨设备实例推送与拉取弹窗（本机 ↔ 远端 WSL / SSH） ----
  const syncDialogState = {
    pushOpen: false,
    pushBusy: false,
    pushDeviceMenuOpen: false,
    pushEnvId: '',
    pushConnId: '',
    pushFromRemoteBanner: false,
    pullOpen: false,
    pullBusy: false,
    pullEnv: null,
  }
  let pushDialogEl = null
  let pullDialogEl = null

  function setPushDeviceMenuOpen(open) {
    const trigger = byId('environmentPushDeviceTrigger')
    const panel = byId('environmentPushDevicePanel')
    const next = Boolean(open) && !syncDialogState.pushBusy
    syncDialogState.pushDeviceMenuOpen = next
    if (panel) panel.hidden = !next
    if (trigger) trigger.setAttribute('aria-expanded', String(next))
  }

  function ensureSyncDialogs() {
    if (!document.body) return
    if (!pushDialogEl) {
      document.body.insertAdjacentHTML('beforeend', `
        <div class="ask env-sync-dialog" id="environmentPushDialog" hidden>
          <form class="ask-card" id="environmentPushForm" role="dialog" aria-modal="true" aria-labelledby="environmentPushTitle" data-dialog-size="medium" tabindex="-1">
            <div class="dialog-heading">
              <h2 class="ask-title" id="environmentPushTitle"></h2>
              <button class="ghost icon-btn dialog-close" id="environmentPushClose" type="button" title="${escapeHtml(t('关闭'))}" aria-label="${escapeHtml(t('关闭'))}"><svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-x"/></svg></button>
            </div>
            <p class="dialog-subtitle" id="environmentPushSubtitle"></p>
            <div class="env-sync-fields">
              <div class="home-field" id="environmentPushEnvField" hidden>
                <label for="environmentPushEnvSelect" id="environmentPushEnvLabel"></label>
                <select id="environmentPushEnvSelect"></select>
              </div>
              <div class="home-field" id="environmentPushDeviceField">
                <label for="environmentPushDeviceTrigger" id="environmentPushDeviceLabel"></label>
                <div class="project-device-control">
                  <button type="button" class="project-device-trigger" id="environmentPushDeviceTrigger" aria-haspopup="listbox" aria-expanded="false" aria-controls="environmentPushDevicePanel">
                    <svg class="project-device-kind-icon" id="environmentPushDeviceIcon" viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-server"/></svg>
                    <span class="project-device-label select-value" id="environmentPushDeviceValue"></span>
                    <span class="project-device-status project-device-dot" id="environmentPushDeviceDot" aria-hidden="true" hidden></span>
                    <svg class="project-device-caret" viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-chevron-down"/></svg>
                  </button>
                  <div class="project-device-panel env-sync-device-panel" id="environmentPushDevicePanel" hidden>
                    <div class="project-device-list env-sync-device-list" id="environmentPushDeviceList" role="listbox"></div>
                  </div>
                </div>
              </div>
              <div class="home-field">
                <label for="environmentPushName" id="environmentPushNameLabel"></label>
                <input id="environmentPushName" type="text" autocomplete="off" />
              </div>
            </div>
            <p class="hint profile-error" id="environmentPushError" role="alert" hidden></p>
            <div class="ask-actions">
              <button class="ghost" id="environmentPushCancel" type="button"></button>
              <button class="primary" id="environmentPushSubmit" type="submit"></button>
            </div>
          </form>
        </div>
      `)
      pushDialogEl = byId('environmentPushDialog')
      const closePush = () => {
        if (syncDialogState.pushBusy || !pushDialogEl || pushDialogEl.hidden) return
        setPushDeviceMenuOpen(false)
        syncDialogState.pushOpen = false
        void hidePackDialog(pushDialogEl)
      }
      trapPackDialog(pushDialogEl, () => {
        if (syncDialogState.pushDeviceMenuOpen) {
          setPushDeviceMenuOpen(false)
          byId('environmentPushDeviceTrigger')?.focus?.()
          return
        }
        closePush()
      })
      byId('environmentPushClose').onclick = closePush
      byId('environmentPushCancel').onclick = closePush
      byId('environmentPushDeviceTrigger')?.addEventListener?.('click', (event) => {
        event.stopPropagation?.()
        setPushDeviceMenuOpen(!syncDialogState.pushDeviceMenuOpen)
      })
      pushDialogEl.addEventListener?.('click', (event) => {
        if (!syncDialogState.pushDeviceMenuOpen) return
        const control = byId('environmentPushDeviceField')?.querySelector?.('.project-device-control')
        if (control && !control.contains?.(event.target)) setPushDeviceMenuOpen(false)
      })
      byId('environmentPushForm').onsubmit = (event) => { event.preventDefault(); void submitPushDialog() }
    }
    if (!pullDialogEl) {
      document.body.insertAdjacentHTML('beforeend', `
        <div class="ask env-sync-dialog" id="environmentPullDialog" hidden>
          <form class="ask-card" id="environmentPullForm" role="dialog" aria-modal="true" aria-labelledby="environmentPullTitle" data-dialog-size="small" tabindex="-1">
            <div class="dialog-heading">
              <h2 class="ask-title" id="environmentPullTitle"></h2>
              <button class="ghost icon-btn dialog-close" id="environmentPullClose" type="button" title="${escapeHtml(t('关闭'))}" aria-label="${escapeHtml(t('关闭'))}"><svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-x"/></svg></button>
            </div>
            <p class="dialog-subtitle" id="environmentPullSubtitle"></p>
            <div class="env-sync-fields">
              <div class="home-field">
                <label for="environmentPullName" id="environmentPullNameLabel"></label>
                <input id="environmentPullName" type="text" autocomplete="off" />
              </div>
            </div>
            <p class="hint profile-error" id="environmentPullError" role="alert" hidden></p>
            <div class="ask-actions">
              <button class="ghost" id="environmentPullCancel" type="button"></button>
              <button class="primary" id="environmentPullSubmit" type="submit"></button>
            </div>
          </form>
        </div>
      `)
      pullDialogEl = byId('environmentPullDialog')
      const closePull = () => {
        if (syncDialogState.pullBusy || !pullDialogEl || pullDialogEl.hidden) return
        syncDialogState.pullOpen = false
        void hidePackDialog(pullDialogEl)
      }
      trapPackDialog(pullDialogEl, closePull)
      byId('environmentPullClose').onclick = closePull
      byId('environmentPullCancel').onclick = closePull
      byId('environmentPullForm').onsubmit = (event) => { event.preventDefault(); void submitPullDialog() }
    }
  }

  function paintPushDialog() {
    if (!pushDialogEl) return
    const titleEl = byId('environmentPushTitle')
    const subEl = byId('environmentPushSubtitle')
    const envField = byId('environmentPushEnvField')
    const envLabel = byId('environmentPushEnvLabel')
    const envSelect = byId('environmentPushEnvSelect')
    const devLabel = byId('environmentPushDeviceLabel')
    const devList = byId('environmentPushDeviceList')
    const nameLabel = byId('environmentPushNameLabel')
    const nameInput = byId('environmentPushName')
    const cancelBtn = byId('environmentPushCancel')
    const submitBtn = byId('environmentPushSubmit')
    if (titleEl) titleEl.textContent = t('推送实例到远程设备')
    if (subEl) subEl.textContent = t('选择目标远程设备，将把当前实例清单与插件配置同步到该设备。')
    if (envLabel) envLabel.textContent = t('要推送的本机实例')
    if (devLabel) devLabel.textContent = t('目标远程设备')
    if (nameLabel) nameLabel.textContent = t('远端实例名称')
    if (nameInput) {
      nameInput.placeholder = t('留空沿用当前名称')
      if (nameMax) nameInput.maxLength = nameMax
      nameInput.disabled = syncDialogState.pushBusy
    }
    if (cancelBtn) {
      cancelBtn.textContent = t('取消')
      cancelBtn.disabled = syncDialogState.pushBusy
    }
    if (envField && envSelect) {
      envField.hidden = !syncDialogState.pushFromRemoteBanner
      if (syncDialogState.pushFromRemoteBanner) {
        envSelect.innerHTML = localEnvironments.map((item) => `<option value="${escapeHtml(item.id)}">${escapeHtml(`${item.name} · ${versionText(item)}`)}</option>`).join('')
        if (!localEnvironments.some((item) => item.id === syncDialogState.pushEnvId)) {
          syncDialogState.pushEnvId = localEnvironments[0]?.id || ''
        }
        envSelect.value = syncDialogState.pushEnvId
        envSelect.disabled = syncDialogState.pushBusy || !localEnvironments.length
        envSelect.onchange = () => {
          syncDialogState.pushEnvId = envSelect.value
          const picked = localEnvironments.find((item) => item.id === envSelect.value)
          if (picked && nameInput && !nameInput.value.trim()) nameInput.placeholder = picked.name
        }
      }
    }
    const conns = safeConnectionsList()
    if (conns.length && !conns.some((c) => c.id === syncDialogState.pushConnId)) {
      syncDialogState.pushConnId = conns[0].id
    } else if (!conns.length) {
      syncDialogState.pushConnId = ''
    }
    const pickedConn = safeConnectionById(syncDialogState.pushConnId)
    const devTrigger = byId('environmentPushDeviceTrigger')
    const devIcon = byId('environmentPushDeviceIcon')
    const devValue = byId('environmentPushDeviceValue')
    const devDot = byId('environmentPushDeviceDot')
    if (devTrigger) {
      devTrigger.disabled = syncDialogState.pushBusy
      devTrigger.classList?.toggle?.('is-placeholder', !pickedConn)
    }
    if (devValue) {
      devValue.textContent = pickedConn
        ? `${connectionDisplayName(pickedConn)}${connectionTargetText(pickedConn) ? ` · ${connectionTargetText(pickedConn)}` : ''}`
        : t('暂无远程设备，点击添加')
    }
    if (devIcon) {
      const iconId = !pickedConn ? 'lucide-server' : deviceKindIcon(pickedConn.kind)
      devIcon.querySelector?.('use')?.setAttribute?.('href', `/icons.svg#${iconId}`)
    }
    if (devDot) {
      const pickedStatus = pickedConn ? connectionLiveStatus(pickedConn) : ''
      const dotCls = pickedStatus === 'online' ? 'is-online' : (pickedStatus === 'preparing' || pickedStatus === 'awaiting-install') ? 'is-preparing' : pickedStatus === 'error' ? 'is-error' : ''
      devDot.hidden = !dotCls
      devDot.className = `project-device-status project-device-dot${dotCls ? ` ${dotCls}` : ''}`
    }
    if (devList) {
      const rows = []
      if (!conns.length) {
        rows.push(`<p class="env-sync-device-empty">${escapeHtml(t('还没有可用的远程设备。先添加一个 WSL 或 SSH 连接后再推送。'))}</p>`)
      } else {
        const checkSvg = '<svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-check"/></svg>'
        for (const conn of conns) {
          const selected = conn.id === syncDialogState.pushConnId
          const status = connectionLiveStatus(conn)
          const dotCls = status === 'online' ? 'is-online' : (status === 'preparing' || status === 'awaiting-install') ? 'is-preparing' : status === 'error' ? 'is-error' : ''
          const iconId = deviceKindIcon(conn.kind)
          rows.push(`<button class="project-device-option${selected ? ' is-selected' : ''}" type="button" role="option" aria-selected="${selected}" data-push-conn="${escapeHtml(conn.id)}" ${syncDialogState.pushBusy ? 'disabled' : ''}><span class="project-device-option-icon"><svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#${iconId}"/></svg></span><span class="project-device-option-text"><strong>${escapeHtml(connectionDisplayName(conn))}</strong><small>${escapeHtml(connectionTargetText(conn))}</small></span><span class="project-device-option-state"><span class="project-device-dot${dotCls ? ` ${dotCls}` : ''}" aria-hidden="true"></span>${selected ? `<span class="project-device-check">${checkSvg}</span>` : ''}</span></button>`)
        }
      }
      if (typeof openConnectionDialog === 'function') {
        rows.push(`<button class="project-device-option is-add" type="button" role="option" data-push-add-device ${syncDialogState.pushBusy ? 'disabled' : ''}><span class="project-device-option-icon"><svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-plus"/></svg></span><span class="project-device-option-text"><strong>${escapeHtml(t('添加远程设备…'))}</strong></span></button>`)
      }
      devList.innerHTML = rows.join('')
      devList.querySelectorAll('[data-push-conn]').forEach((btn) => {
        btn.onclick = () => {
          syncDialogState.pushConnId = btn.dataset.pushConn || ''
          setPushDeviceMenuOpen(false)
          paintPushDialog()
        }
      })
      const addBtn = devList.querySelector('[data-push-add-device]')
      if (addBtn) {
        addBtn.onclick = () => {
          setPushDeviceMenuOpen(false)
          syncDialogState.pushOpen = false
          void hidePackDialog(pushDialogEl)
          void openConnectionDialog()
        }
      }
    }
    if (syncDialogState.pushBusy) setPushDeviceMenuOpen(false)
    if (submitBtn) {
      submitBtn.textContent = syncDialogState.pushBusy
        ? t('正在推送到 {device}…', { device: connectionDisplayName(pickedConn, syncDialogState.pushConnId) })
        : t('推送')
      submitBtn.disabled = syncDialogState.pushBusy || !conns.length || !syncDialogState.pushEnvId
    }
  }

  async function openPushDialog(env = null, preselectConnId = '') {
    ensureSyncDialogs()
    if (!pushDialogEl) return
    if (!env && !localEnvironments.length) {
      try { await fetchEnvironmentsForConnection('') } catch { /* 留空由校验提示 */ }
    }
    syncDialogState.pushFromRemoteBanner = !env
    syncDialogState.pushEnvId = env?.id || localEnvironments[0]?.id || ''
    syncDialogState.pushConnId = preselectConnId || safeConnectionsList()[0]?.id || ''
    syncDialogState.pushBusy = false
    syncDialogState.pushOpen = true
    setPushDeviceMenuOpen(false)
    const nameInput = byId('environmentPushName')
    if (nameInput) nameInput.value = env?.name || ''
    const errEl = byId('environmentPushError')
    if (errEl) { errEl.hidden = true; errEl.textContent = '' }
    paintPushDialog()
    showPackDialog(pushDialogEl, nameInput)
  }

  async function submitPushDialog() {
    if (syncDialogState.pushBusy) return
    const errEl = byId('environmentPushError')
    if (errEl) { errEl.hidden = true; errEl.textContent = '' }
    const connectionId = syncDialogState.pushConnId
    const environmentId = syncDialogState.pushEnvId
    const customName = String(byId('environmentPushName')?.value || '').trim()
    if (!connectionId) {
      if (errEl) { errEl.textContent = t('先选择一个目标远程设备'); errEl.hidden = false }
      return
    }
    if (!environmentId) {
      if (errEl) { errEl.textContent = t('先选择一个本机实例'); errEl.hidden = false }
      return
    }
    syncDialogState.pushBusy = true
    paintPushDialog()
    try {
      const result = await post('/api/remote/environments/push', {
        connectionId,
        environmentId,
        ...(customName ? { name: customName } : {}),
      })
      const conn = safeConnectionById(connectionId)
      const shownName = result?.environment?.name || customName || environmentId
      syncDialogState.pushBusy = false
      syncDialogState.pushOpen = false
      void hidePackDialog(pushDialogEl)
      notify(t('已将实例「{name}」推送到 {device}', { name: shownName, device: connectionDisplayName(conn, connectionId) }))
      void globalThis.loadRemoteOverview?.({ silent: true })
      if (effectiveConnectionId() === connectionId) await load()
      else remoteEnvironmentsByConn.delete(connectionId)
    } catch (error) {
      syncDialogState.pushBusy = false
      if (errEl) {
        errEl.textContent = t('推送失败：{error}', { error: error?.message || String(error) })
        errEl.hidden = false
      }
      paintPushDialog()
    }
  }

  function paintPullDialog() {
    if (!pullDialogEl || !syncDialogState.pullEnv) return
    const env = syncDialogState.pullEnv
    const conn = safeConnectionById(effectiveConnectionId())
    const device = connectionDisplayName(conn, effectiveConnectionId())
    const titleEl = byId('environmentPullTitle')
    const subEl = byId('environmentPullSubtitle')
    const nameLabel = byId('environmentPullNameLabel')
    const nameInput = byId('environmentPullName')
    const cancelBtn = byId('environmentPullCancel')
    const submitBtn = byId('environmentPullSubmit')
    if (titleEl) titleEl.textContent = t('拉取远程实例到本机')
    if (subEl) subEl.textContent = t('将把远程设备「{device}」上的实例「{name}」复制到本机。', { device, name: env.name })
    if (nameLabel) nameLabel.textContent = t('本机实例名称')
    if (nameInput) {
      nameInput.placeholder = t('留空沿用当前名称')
      if (nameMax) nameInput.maxLength = nameMax
      nameInput.disabled = syncDialogState.pullBusy
    }
    if (cancelBtn) {
      cancelBtn.textContent = t('取消')
      cancelBtn.disabled = syncDialogState.pullBusy
    }
    if (submitBtn) {
      submitBtn.textContent = syncDialogState.pullBusy ? t('正在从 {device} 拉取…', { device }) : t('拉取')
      submitBtn.disabled = syncDialogState.pullBusy
    }
  }

  function openPullDialog(env) {
    if (!env || !effectiveConnectionId()) return
    ensureSyncDialogs()
    if (!pullDialogEl) return
    syncDialogState.pullEnv = env
    syncDialogState.pullBusy = false
    syncDialogState.pullOpen = true
    const nameInput = byId('environmentPullName')
    if (nameInput) nameInput.value = env.name || ''
    const errEl = byId('environmentPullError')
    if (errEl) { errEl.hidden = true; errEl.textContent = '' }
    paintPullDialog()
    showPackDialog(pullDialogEl, nameInput)
  }

  async function submitPullDialog() {
    const connId = effectiveConnectionId()
    const env = syncDialogState.pullEnv
    if (syncDialogState.pullBusy || !connId || !env) return
    const errEl = byId('environmentPullError')
    if (errEl) { errEl.hidden = true; errEl.textContent = '' }
    const customName = String(byId('environmentPullName')?.value || '').trim()
    syncDialogState.pullBusy = true
    paintPullDialog()
    try {
      const result = await post('/api/remote/environments/pull', {
        connectionId: connId,
        environmentId: env.id,
        ...(customName ? { name: customName } : {}),
      })
      const shownName = result?.environment?.name || customName || env.name
      syncDialogState.pullBusy = false
      syncDialogState.pullOpen = false
      void hidePackDialog(pullDialogEl)
      notify(t('已将远程实例「{name}」拉取到本机', { name: shownName }))
      void fetchEnvironmentsForConnection('').catch(() => {})
    } catch (error) {
      syncDialogState.pullBusy = false
      if (errEl) {
        errEl.textContent = t('拉取失败：{error}', { error: error?.message || String(error) })
        errEl.hidden = false
      }
      paintPullDialog()
    }
  }

  /** 对外跳转入口：从远程页 / 数据页一键切到指定远端设备的实例管理视图。 */
  async function openEnvironmentsForConnection(connectionId = '') {
    const next = connectionId && connectionId !== 'local' ? String(connectionId) : ''
    if (next && !safeConnectionById(next)) {
      notify(t('未找到指定的远程设备连接'))
      return
    }
    const alreadyOnEnvironments = byId('pane-environments')?.classList?.contains?.('active')
      || (typeof currentPane !== 'undefined' && currentPane === 'environments')
    activeConnectionId = next
    openedId = ''
    activeTab = 'plugins'
    pluginSubTab = 'installed'
    resetPluginSearch()
    updates = {}
    pluginUpdates = {}
    el.editForm.dataset.environment = ''
    remoteScopeState = { loading: Boolean(next), error: '', errorCode: '', prepareStatus: '' }
    environments = next ? (remoteEnvironmentsByConn.get(next) || []) : localEnvironments
    globalThis.syncEnvironmentToolTab?.('plugins', null, 'installed')
    if (!alreadyOnEnvironments && typeof showPane === 'function') {
      await showPane('environments')
      // showPane 会触发 paneLoaders.environments；此处无需重复拉取
      return
    }
    paint()
    await load()
    void checkUpdates()
  }

  // 进环境页时查一次上游（设计稿「默认」）；列表先画出来，检查结果回来再补上标记
  paneLoaders.environments = async () => {
    void globalThis.loadRemoteOverview?.({ silent: true })
    await load()
    void checkUpdates()
  }
  environmentState.reload = load
  // 切语言时主脚本叫这个重画：列表和详情的文案都是 paint 里 t() 拼的
  environmentState.repaint = () => paint()
  environmentState.closeDetail = () => { openedId = ''; activeTab = 'plugins'; pluginSubTab = 'installed'; resetPluginSearch(); paint() }
  environmentState.flushConfigSave = () => envAutoSave.inFlight || Promise.resolve()
  environmentState.fetchForConnection = fetchEnvironmentsForConnection
  environmentState.remoteByConnection = remoteEnvironmentsByConn
  environmentState.getActiveConnectionId = () => effectiveConnectionId()
  environmentState.openId = (id, { keepTab = '' } = {}) => {
    const nextId = String(id || '').trim()
    if (!nextId) return
    openedId = nextId
    activeTab = keepTab || 'plugins'
    pluginSubTab = 'installed'
    resetPluginSearch()
    el.editForm.dataset.environment = ''
    paint()
    if (openedId && !pluginUpdates[openedId]) void checkPluginUpdates({ silent: true, targetId: openedId })
    if (openedId && !marketState.loadedOnce && el.addMarket) void loadPluginMarket({ silent: true })
  }
  globalThis.openEnvironmentsForConnection = openEnvironmentsForConnection
  globalThis.environmentsUi = {
    openForConnection: openEnvironmentsForConnection,
    setConnection: switchDeviceScope,
    getConnection: () => activeConnectionId,
    fetchForConnection: fetchEnvironmentsForConnection,
    remoteJsonRequest,
    syncDevices() {
      // 如果当前选中的远端连接已被删除，优雅回退到本机
      if (activeConnectionId && !safeConnectionById(activeConnectionId)) {
        void switchDeviceScope('')
        return
      }
      paintDeviceBar()
      paintRemoteBanner()
      if (syncDialogState.pushOpen) paintPushDialog()
    },
    onConnectionStateChange(prepare) {
      paintDeviceBar()
      paintRemoteBanner()
      if (prepare?.connectionId && prepare.connectionId === effectiveConnectionId()) {
        if (prepare.status === 'ready') {
          void load()
        } else {
          paintRemoteState()
        }
      }
      if (syncDialogState.pushOpen) paintPushDialog()
    },
  }

  // ---- 跟随上游：应用更新 ----
  /** 更新框正文：DSH 版本、插件加删改、和本地改动的重复 / 冲突、没经过上游验证的本地插件（勾着 = 留着）。 */
  function updateReportHtml(data) {
    const { report } = data
    const rows = []
    if (report.dsh.from !== report.dsh.to) rows.push(t('DSH {from} → {to}', { from: report.dsh.from, to: report.dsh.to }))
    else if (report.dsh.upstreamFrom !== report.dsh.upstreamTo && report.dsh.local) rows.push(t('上游换成 DSH {version}，这里本地钉了 {local}，照用本地的', { version: report.dsh.upstreamTo, local: report.dsh.local }))
    if (data.dsh && !data.dsh.installed) rows.push(t('更新时先安装 DSH {version}', { version: data.dsh.version }))
    const { added, changed, removed, bundlesAdded, bundlesRemoved } = report.plugins
    for (const [name, spec] of Object.entries(added)) rows.push(t('新增 {name} {spec}', { name, spec }))
    for (const [name, item] of Object.entries(changed)) rows.push(t('{name} {from} → {to}', { name, from: item.from, to: item.to }))
    for (const name of removed) rows.push(t('移除 {name}', { name }))
    // 只换挂载、不加删依赖的那些单独列：装着却不再加载（或反过来）也是会改掉的东西
    for (const name of bundlesAdded.filter((item) => !Object.hasOwn(added, item))) rows.push(t('开始加载 {name}', { name }))
    for (const name of bundlesRemoved.filter((item) => !removed.includes(item))) rows.push(t('不再加载 {name}', { name }))
    if (!rows.length) rows.push(t('插件清单没有变化'))
    const conflicts = report.conflicts.map((item) => t(CONFLICT_TEXT[item.kind] || CONFLICT_TEXT.changed, item))
    const offline = (data.offline || []).map((item) => `${item.name} · ${item.file} · sha256 ${item.sha256.slice(0, 12)}…`)
    const unverified = report.unverified.length
      ? `<div class="pack-block"><span class="pack-block-title">${escapeHtml(t('上游换了 DSH 版本，这些本地插件没经过上游作者验证：勾着的照留，不勾的回到上游那份'))}</span>${report.unverified.map((name) => `<label class="pack-check"><input type="checkbox" data-keep="${escapeHtml(name)}" checked /><span>${escapeHtml(name)}</span></label>`).join('')}</div>`
      : ''
    return `<p class="hint">${escapeHtml(t('{name}：{from} → {to}', { name: data.environment.name, from: releaseLabel(data.installed) || t('未知'), to: releaseLabel(data.latest) }))}</p>
      ${packNotes(t('问题（先解决这些）'), data.errors || [], 'warn')}
      ${packNotes(t('会改掉'), rows)}
      ${packNotes(t('和你的本地改动撞了'), conflicts, 'warn')}
      ${packNotes(t('这些本地改动和新上游一样，会去掉'), report.duplicates)}
      ${unverified}
      ${packNotes(t('新版本带了 {n} 个离线文件：它们是可执行代码，确认是信得过的作者再更新', { n: offline.length }), offline, 'warn')}
      ${packNotes(t('要注意'), data.warnings || [], 'warn')}
      <p class="hint">${escapeHtml(t('现在这份会先存起来，更新后不满意可以在这里切回去。'))}</p>`
  }

  function hideUpdateDialog() {
    updateRevision += 1
    updateCheck = null
    void hidePackDialog(el.updateDialog)
  }

  /** 取消 / Esc：正在更新时不让关（关了就看不到更新失败的原因）。 */
  function closeUpdateDialog() {
    if (!busy) hideUpdateDialog()
  }

  async function openUpdateDialog(env) {
    const revision = ++updateRevision
    updateCheck = null
    el.updateBody.innerHTML = ''
    el.updateHint.textContent = t('正在下载上游的新版本…')
    el.updateGo.disabled = true
    showPackDialog(el.updateDialog, el.updateCancel)
    try {
      const data = await post('/api/environments/update/inspect', { id: env.id })
      if (revision !== updateRevision) return
      updateCheck = data
      el.updateBody.innerHTML = updateReportHtml(data)
      el.updateHint.textContent = ''
      el.updateGo.disabled = !data.ok
    } catch (error) {
      if (revision !== updateRevision) return
      el.updateHint.textContent = t(error.message)
    }
  }

  async function applyUpdate() {
    const check = updateCheck
    if (!check?.ok) return
    if (busy) {
      el.updateHint.textContent = t('还有一个操作没做完，等它结束再更新')
      return
    }
    const discard = [...el.updateBody.querySelectorAll('input[data-keep]')].filter((input) => !input.checked).map((input) => input.dataset.keep)
    el.updateGo.disabled = el.updateCancel.disabled = true
    el.updateHint.textContent = check.dsh && !check.dsh.installed ? t('正在安装 DSH {version}，装好后更新…', { version: check.dsh.version }) : t('正在更新…')
    // 忙碌标记归 run 管；失败的原因留在更新框里，不另弹通知
    await run(() => post('/api/environments/update/apply', { token: check.token, discard }), {
      after: (result) => {
        delete updates[check.environment.id]
        // 上游可能换了版本和通道：成功后重填这份表单，免得稍后只改名却把旧版本写回。
        // 更新期间若已切到另一实例，不冲掉那边尚未保存的输入；失败也照留原稿。
        if (el.editForm.dataset.environment === check.environment.id) {
          el.editForm.dataset.environment = ''
          resetCompatibility()
        }
        hideUpdateDialog()
        // 这里也要能在测试里单独抠出来跑，直接写判断，别调外面新加的 helper
        const liveApplied = result?.live?.applied?.length || 0
        const liveRestart = result?.live?.restartRequired?.length || 0
        if (liveApplied && liveRestart) notify(t('已热加载到部分运行中的实例；其余实例重启后生效。'))
        else if (liveRestart) notify(t('已保存；运行中的实例需重启后才能加载改动。'))
        else if (!liveApplied) notify(t('实例「{name}」已更新到 {version}，下次用它启动时生效。', { name: check.environment.name, version: releaseLabel(check.latest) }))
      },
      onError: (error) => { el.updateHint.textContent = error.message },
    })
    el.updateCancel.disabled = false
    el.updateGo.disabled = !updateCheck?.ok
  }

  trapPackDialog(el.updateDialog, closeUpdateDialog)
  el.updateCancel.onclick = closeUpdateDialog
  el.updateGo.onclick = () => { void applyUpdate() }
  el.applyUpdate.onclick = () => {
    const env = opened()
    if (env) void openUpdateDialog(env)
  }
  el.checkUpdates.onclick = () => { void checkUpdates({ force: true }) }
  el.restore.onclick = async () => {
    const env = opened()
    const name = el.history.value
    if (!env || !name || !(await appConfirm(t('切回 {time} 之前的那份清单？现在这份会先存起来，之后还能切回来。', { time: historyTime(name) }), { title: t('切回之前的版本') }))) return
    // 切回的多半是旧版本：切完重算一次有没有新版本（服务端有缓存，不会多问 GitHub）
    await run(() => post('/api/environments/history/restore', { id: env.id, name }), {
      after: (result) => { delete updates[env.id]; el.editForm.dataset.environment = ''; notifyLiveChange(result) },
    })
    void checkUpdates()
  }

  // ---- 启动项编辑框里的「实例」下拉 ----
  // 编辑框在主脚本里；它打开时调 onLaunchEditorOpen，换实例时这里调 setLaunchVersion
  // 让版本选择跟上（主脚本的变量只由主脚本自己改），再调 paintLaunchVersionGroup：
  // 选了实例，版本那一组整个藏起来；「自定义」（值为空）才露出来自己挑版本。
  const launchDialog = byId('launchDialog')
  const launchSelect = byId('launchEnvironment')
  const launchHint = byId('launchEnvironmentHint')
  // 每次打开编辑框加一：晚到的列表请求不能填进后来那次打开的编辑框
  let launchRevision = 0
  // 编辑框打开时启动项自己的版本与配置：换走再换回原来的实例时要还原成它
  let launchOriginal = { version: AUTO_VERSION, channel: UPDATE_CHANNELS[0], profile: 'web' }

  function paintLaunchHint() {
    const env = localEnvironments.find((item) => item.id === launchSelect.value)
    launchHint.textContent = env
      ? t('DSH {version} · {count} 个插件。版本和插件跟着实例走，要改去「实例」页。', { version: versionText(env), count: thirdParty(env).length })
      : ''
    launchHint.hidden = !launchHint.textContent
    paintLaunchVersionGroup()
    globalThis.paintLaunchEnvironmentPick?.()
    globalThis.paintLaunchCopyPick?.()
  }

  // 「自定义」排在实例后面：值为空，和老启动项迁移、新建时没选实例是同一条路
  const customOption = () => `<option value="">${escapeHtml(t('自定义'))}</option>`

  async function fillLaunchEnvironments(entry) {
    globalThis.syncLaunchRemoteEnvironment?.(entry || null)
    const revision = ++launchRevision
    const current = entry?.environment || ''
    launchOriginal = { version: entry?.version || AUTO_VERSION, channel: launchChannel(entry), profile: entry?.profile || 'web' }
    // 先同步复位：上一次打开留下的选项和值，不能在列表回来之前被这次保存带上
    launchSelect.innerHTML = `${current ? `<option value="${escapeHtml(current)}">${escapeHtml(t('读取中…'))}</option>` : ''}${customOption()}`
    launchSelect.value = current
    launchSelect.dataset.saved = current
    syncUiSelect(launchSelect)
    paintLaunchHint()
    try {
      await fetchEnvironmentsForConnection('')
    } catch {
      // 读不到就只留「自定义」和原来的实例：保存时服务端按 Profile 接回原来的实例，不会丢
    }
    if (revision !== launchRevision || launchDialog.hidden) return
    launchSelect.innerHTML = [
      ...localEnvironments.map((env) => `<option value="${escapeHtml(env.id)}">${escapeHtml(`${env.name} · ${versionText(env)}`)}</option>`),
      customOption(),
    ].join('')
    const targetProfile = entry?.profile || 'web'
    const profileOf = (env) => env.profileHint || env.targetProfile || env.name
    const exact = localEnvironments.find((env) => env.id === current)
    const byProfile = localEnvironments.find((env) => profileOf(env) === targetProfile)
      || localEnvironments.find((env) => env.name === targetProfile)
    // 新建默认走「自动新建实例」，不替用户预选一个现成环境；只有编辑老启动项才按它的 profile 回填。
    const pickedEnv = exact || (entry ? byProfile : null)
    // 绑定的实例给出配置名提示（profileHint，缺省兼容旧服务用 targetProfile）：旧数据残留成 web/旧名时
    // 保存会纠正成实例对应的 new/old，卡片和启动提示不再显示成 web 或旧名。
    const pickedProfile = pickedEnv ? (pickedEnv.profileHint || pickedEnv.targetProfile) : ''
    if (pickedProfile && pickedProfile !== launchOriginal.profile) {
      launchOriginal = { ...launchOriginal, profile: pickedProfile }
      if (typeof setLaunchProfile === 'function') setLaunchProfile(pickedProfile)
    }
    launchSelect.value = pickedEnv?.id || ''
    launchSelect.dataset.saved = launchSelect.value
    syncUiSelect(launchSelect)
    paintLaunchHint()
  }

  launchSelect.onchange = () => {
    const env = localEnvironments.find((item) => item.id === launchSelect.value)
    if (launchSelect.value === launchSelect.dataset.saved) {
      setLaunchVersion(launchOriginal.version, launchOriginal.channel)
      if (typeof setLaunchProfile === 'function') setLaunchProfile(launchOriginal.profile)
    } else if (env) {
      setLaunchVersion(env.dshVersion, env.updateChannel)
      const envProfile = env.profileHint || env.targetProfile
      if (envProfile && typeof setLaunchProfile === 'function') setLaunchProfile(envProfile)
    } else if (typeof setLaunchProfile === 'function') {
      setLaunchProfile(launchOriginal.profile)
    }
    paintLaunchHint()
  }
  globalThis.onLaunchEditorOpen = (entry) => { void fillLaunchEnvironments(entry) }
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('dshx:federation-updated', () => {
      globalThis.environmentsUi?.syncDevices?.()
    })
  }
})()
