// 连接管理、远端准备进度、创建/编辑项目弹窗与「远程 → 设备」设置页（从 index.html 拆出，收进 IIFE）
(() => {
  // ---- 连接管理：WSL / SSH 都是一条可复用的连接 ----
  let connectionEditingId = ''
  let connectionKind = 'wsl'
  let connectionAuthType = 'password'
  let connectionSshAliases = []
  let connectionSshImportOpen = false
  let activePrepareId = ''
  let prepareLogsOpen = false
  let prepareMinimized = false
  let prepareTicker = null
  let connectionTrustNewHostKey = false

  /** 编辑已有连接时的删除入口：被启动项引用/实例还在跑时服务端会拦下。 */
  async function removeConnectionFromDialog() {
    const connection = connectionById(connectionEditingId)
    if (!connection) return
    const ok = await appConfirm(t('删除连接「{name}」？引用它的启动项会拦下来，不会误删。', { name: connection.name }), { title: t('删除连接') })
    if (!ok) return
    try {
      await post('/api/connections/remove', { id: connection.id })
      applyState(await getJson('/api/state'))
      globalThis.environmentsUi?.syncDevices?.()
      const removedKey = connectionHomeKey(connection, '~/.dsh')
      closeConnectionDialog()
      if (!pickHomeAddDialogEl.hidden) paintPickHomeConnections()
      if (!profilePickDialogEl.hidden) {
        if (pickerHome === removedKey) pickerHome = ''
        paintPickerHomes()
        await selectPickerHome(pickerHome)
      }
    } catch (error) {
      notify(error.message, t('连接'))
    }
  }

  function paintConnectionSubtitle() {
    if (!connectionDialogSubtitleEl) return
    if (connectionKind === 'wsl') {
      const distro = connectionWslDistroEl?.value || t('默认发行版')
      const user = connectionWslUserEl?.value.trim()
      connectionDialogSubtitleEl.textContent = ['WSL', distro, user].filter(Boolean).join(' · ')
      return
    }
    const host = connectionSshHostEl?.value.trim() || 'host'
    const user = connectionSshUserEl?.value.trim() || 'user'
    const port = connectionSshPortEl?.value.trim() || '22'
    connectionDialogSubtitleEl.textContent = `${user}@${host}:${port}`
  }

  function paintConnectionKind(kind) {
    connectionKind = kind === 'ssh' ? 'ssh' : 'wsl'
    for (const tab of connectionKindTabsEl?.querySelectorAll('[data-connection-kind]') || []) {
      tab.setAttribute('aria-selected', String(tab.dataset.connectionKind === connectionKind))
      tab.disabled = Boolean(connectionEditingId)
    }
    if (connectionWslFieldsEl) connectionWslFieldsEl.hidden = connectionKind !== 'wsl'
    if (connectionSshFieldsEl) connectionSshFieldsEl.hidden = connectionKind !== 'ssh'
    if (connectionSshImportWrapEl) connectionSshImportWrapEl.hidden = connectionKind !== 'ssh'
    if (connectionKind !== 'ssh') closeSshImportPanel()
    if (connectionWslHintEl) connectionWslHintEl.hidden = connectionKind !== 'wsl' || !connectionWslHintEl.textContent
    if (connectionSshHintEl) connectionSshHintEl.hidden = connectionKind !== 'ssh' || !connectionSshHintEl.textContent
    paintConnectionSubtitle()
  }

  function paintConnectionAuth() {
    for (const tab of connectionAuthTabsEl?.querySelectorAll('[data-auth-kind]') || []) {
      tab.setAttribute('aria-selected', String(tab.dataset.authKind === connectionAuthType))
    }
    if (connectionSshPasswordFieldEl) connectionSshPasswordFieldEl.hidden = connectionAuthType !== 'password'
    if (connectionSshKeyFieldsEl) connectionSshKeyFieldsEl.hidden = connectionAuthType !== 'key'
    if (connectionSshHintEl) connectionSshHintEl.hidden = connectionKind !== 'ssh' || !connectionSshHintEl.textContent
    paintConnectionSubtitle()
  }

  async function paintConnectionWslDistros(selected = '') {
    if (!connectionWslDistroEl) return
    await ensureWslInfo()
    const distros = [
      ...(state.wsl?.distros || []).map((item) => ({ name: item.name, default: item.default })),
      ...(state.wsl?.hidden || []).filter((name) => !(state.wsl?.distros || []).some((item) => item.name === name)).map((name) => ({ name })),
    ]
    connectionWslDistroEl.innerHTML = distros.length
      ? distros.map((item) => `<option value="${escapeHtml(item.name)}">${escapeHtml(item.name)}${item.default ? ` · ${escapeHtml(t('默认'))}` : ''}</option>`).join('')
      : `<option value="">${escapeHtml(t('没有检测到 WSL 发行版'))}</option>`
    if (selected && distros.some((item) => item.name === selected)) connectionWslDistroEl.value = selected
    syncUiSelect(connectionWslDistroEl)
    if (connectionWslHintEl) {
      connectionWslHintEl.textContent = distros.length ? t('当前设备检测到 {n} 个发行版。', { n: distros.length }) : t('没有检测到 WSL 发行版。')
      connectionWslHintEl.hidden = connectionKind !== 'wsl'
    }
    paintConnectionSubtitle()
  }

  function paintSshImportList() {
    if (!connectionSshImportListEl) return
    const query = String(connectionSshImportSearchEl?.value || '').trim().toLowerCase()
    const selectedAlias = connectionSshImportEl?.value || ''
    const aliases = connectionSshAliases.filter((item) => !query
      || `${item.alias} ${item.host || ''} ${item.username || ''} ${item.port || ''}`.toLowerCase().includes(query))
    if (!aliases.length) {
      connectionSshImportListEl.innerHTML = `<p class="connection-import-empty">${escapeHtml(t(query ? '没有匹配的 SSH 配置' : '没有找到 SSH 配置别名'))}</p>`
      return
    }
    const server = '<svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-server"/></svg>'
    connectionSshImportListEl.innerHTML = aliases.map((item) => {
      const target = [item.username, item.host].filter(Boolean).join('@') || item.host || ''
      const sub = `${target}${target ? ':' : ''}${item.port || 22}`
      return `<button class="connection-import-option${item.alias === selectedAlias ? ' is-selected' : ''}" type="button" role="option" aria-selected="${item.alias === selectedAlias}" data-ssh-alias="${escapeHtml(item.alias)}"><span class="connection-import-icon">${server}</span><span class="connection-import-text"><strong>${escapeHtml(item.alias)}</strong><small>${escapeHtml(sub)}</small></span></button>`
    }).join('')
    for (const button of connectionSshImportListEl.querySelectorAll('[data-ssh-alias]')) {
      button.onclick = () => chooseSshImportAlias(button.dataset.sshAlias)
    }
  }

  function chooseSshImportAlias(alias) {
    if (!alias || !connectionSshImportEl) return
    connectionSshImportEl.value = alias
    connectionSshImportEl.onchange?.()
    closeSshImportPanel()
    paintSshImportList()
  }

  function positionSshImportPanel() {
    if (!connectionSshImportPanelEl || !connectionSshImportTriggerEl) return
    const rect = connectionSshImportTriggerEl.getBoundingClientRect()
    const width = Math.min(320, window.innerWidth - 24)
    const left = Math.max(12, Math.min(rect.right - width, window.innerWidth - width - 12))
    connectionSshImportPanelEl.style.width = `${width}px`
    connectionSshImportPanelEl.style.left = `${left}px`
    connectionSshImportPanelEl.style.top = `${rect.bottom + 6}px`
    // 下方放不下就翻到上方；固定定位不受弹窗滚动区影响。
    requestAnimationFrame(() => {
      if (!connectionSshImportOpen || !connectionSshImportPanelEl) return
      const panel = connectionSshImportPanelEl.getBoundingClientRect()
      if (panel.bottom > window.innerHeight - 12) {
        connectionSshImportPanelEl.style.top = `${Math.max(12, rect.top - panel.height - 6)}px`
      }
    })
  }

  function openSshImportPanel() {
    if (!connectionSshImportPanelEl || connectionSshImportOpen) return
    connectionSshImportOpen = true
    connectionSshImportPanelEl.hidden = false
    connectionSshImportTriggerEl?.setAttribute('aria-expanded', 'true')
    if (connectionSshImportSearchEl) connectionSshImportSearchEl.value = ''
    paintSshImportList()
    positionSshImportPanel()
  }

  function closeSshImportPanel() {
    if (!connectionSshImportOpen) return
    connectionSshImportOpen = false
    if (connectionSshImportPanelEl) connectionSshImportPanelEl.hidden = true
    connectionSshImportTriggerEl?.setAttribute('aria-expanded', 'false')
  }

  async function loadSshConfigForDialog(selectedAlias = '') {
    if (!connectionSshImportEl) return
    connectionSshImportEl.innerHTML = ''
    connectionSshAliases = []
    try {
      const data = await getJson('/api/connections/ssh-config')
      connectionSshAliases = Array.isArray(data.aliases) ? data.aliases : []
      for (const item of connectionSshAliases) {
        const option = document.createElement('option')
        option.value = item.alias
        option.dataset.host = item.host
        option.dataset.port = String(item.port || 22)
        option.dataset.username = item.username || ''
        option.dataset.keyPath = item.privateKeyPath || ''
        connectionSshImportEl.append(option)
      }
    } catch { /* 没有 ssh config 不影响手填 */ }
    connectionSshImportEl.value = connectionSshAliases.some((item) => item.alias === selectedAlias) ? selectedAlias : ''
    closeSshImportPanel()
    paintSshImportList()
  }

  async function openConnectionDialog(connection = null) {
    connectionEditingId = connection?.id || ''
    connectionKind = connection?.kind || 'wsl'
    connectionAuthType = connection?.authType || 'password'
    connectionTrustNewHostKey = false
    document.getElementById('connectionDialogTitle').textContent = t(connection ? '编辑连接' : '新建连接')
    document.getElementById('connectionDelete').hidden = !connection
    connectionNameEl.value = connection?.name || ''
    connectionWslUserEl.value = connection?.wslUser || ''
    connectionSshHostEl.value = connection?.host || ''
    connectionSshPortEl.value = String(connection?.port || 22)
    connectionSshUserEl.value = connection?.username || ''
    connectionSshKeyPathEl.value = connection?.privateKeyPath || ''
    connectionSshPasswordEl.value = ''
    connectionSshPassphraseEl.value = ''
    connectionSshPasswordEl.placeholder = connection?.hasPassword ? t('已保存；留空不修改') : t('输入 SSH 密码')
    connectionSshPassphraseEl.placeholder = connection?.hasPassphrase ? t('已保存；留空不修改') : t('私钥口令（选填）')
    connectionErrorEl.hidden = true
    connectionErrorEl.textContent = ''
    connectionTestEl.disabled = false
    const fingerprint = connection?.hostKeyFingerprint || ''
    if (fingerprint) {
      connectionSshHintEl.innerHTML = `${escapeHtml(t('主机指纹：{fingerprint}', { fingerprint }))} <button class="ghost" id="connectionTrustHostKey" type="button">${escapeHtml(t('信任新指纹…'))}</button>`
      connectionSshHintEl.querySelector('#connectionTrustHostKey').onclick = () => {
        connectionTrustNewHostKey = true
        connectionSshHintEl.textContent = t('保存后会重新学习主机指纹。')
      }
    } else {
      connectionSshHintEl.textContent = ''
    }
    connectionSshHintEl.hidden = !fingerprint
    // 弹窗先出来，发行版探测 / SSH config 读取在后台补；别让「添加远程设备」点完像没反应。
    paintConnectionKind(connectionKind)
    paintConnectionAuth()
    showPackDialog(connectionDialogEl, connectionNameEl)
    connectionNameEl.focus()
    void paintConnectionWslDistros(connection?.wslDistro || '')
    void loadSshConfigForDialog(connection?.sshConfigAlias || '')
  }

  function closeConnectionDialog() {
    closeSshImportPanel()
    void hidePackDialog(connectionDialogEl)
    connectionEditingId = ''
  }

  // ---- 连接远端：进度、安装确认、日志 ----
  function prepareById(id) {
    return id ? connectionPrepares[id] || null : null
  }

  function prepareElapsed(step) {
    if (!step.startedAt) return ''
    const end = step.endedAt || (step.status === 'running' || step.status === 'waiting' ? Date.now() : step.startedAt)
    return `${Math.max(0, Math.floor((end - step.startedAt) / 1000))} s`
  }

  function prepareStatusText(session) {
    if (!session) return t('连接中')
    if (session.status === 'ready') return t('已连接')
    if (session.status === 'error') return t('连接失败')
    if (session.status === 'cancelled') return t('已取消')
    if (session.status === 'awaiting-install') return t('需要处理')
    return t('连接中')
  }

  function prepareSizeText(bytes) {
    return Number.isFinite(bytes) && bytes > 0 ? `${(bytes / 1048576).toFixed(1)} MB` : t('暂无法获取')
  }

  function prepareStepIcon(step) {
    if (step.status === 'done') return '<svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-check"/></svg>'
    if (step.status === 'running') return '<span class="spin" aria-hidden="true"></span>'
    if (step.status === 'waiting') return '<svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-triangle-alert"/></svg>'
    if (step.status === 'error') return '<svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-x"/></svg>'
    if (step.status === 'cancelled') return '<svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-ban"/></svg>'
    return ''
  }

  function renderConnectionProgress() {
    const session = prepareById(activePrepareId)
    if (!session) return
    connectionProgressTitleEl.textContent = session.target?.distro || session.target?.host || session.hostname || session.name || t('连接远端')
    connectionProgressTargetEl.textContent = session.target?.label || ''
    connectionProgressKindEl.textContent = session.kind === 'ssh' ? 'SSH' : 'WSL'
    connectionProgressStatusEl.textContent = prepareStatusText(session)
    connectionProgressStatusEl.dataset.state = session.status === 'ready'
      ? 'ready'
      : session.status === 'error'
        ? 'error'
        : session.status === 'cancelled'
          ? 'cancelled'
          : session.status === 'awaiting-install'
            ? 'waiting'
            : 'connecting'

    const logs = Array.isArray(session.logs) ? session.logs : []
    const install = session.install
    const installPanel = session.status === 'awaiting-install' && install
      ? `<div class="connection-install-confirm"><svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-triangle-alert"/></svg><div class="connection-install-confirm-body"><p class="connection-install-confirm-title">${escapeHtml(t('需要安装 dsh-x-core'))}</p><dl><dt>${escapeHtml(t('目标账号'))}</dt><dd>${escapeHtml(install.targetLabel || session.target?.label || '')}</dd><dt>${escapeHtml(t('版本'))}</dt><dd>${escapeHtml(install.version || '')}</dd><dt>${escapeHtml(t('安装位置'))}</dt><dd>${escapeHtml(install.path || '')}</dd><dt>${escapeHtml(t('安装包占用空间'))}</dt><dd>${escapeHtml(prepareSizeText(install.sizeBytes))}</dd></dl><div class="connection-install-confirm-actions"><button class="primary" type="button" data-prepare-confirm>${escapeHtml(t('安装并继续'))}</button><button class="ghost" type="button" data-prepare-cancel>${escapeHtml(t('取消'))}</button></div></div></div>`
      : ''
    connectionProgressStepsEl.innerHTML = session.steps.map((step) => {
      const progress = step.progress
      const percent = Number.isFinite(progress?.percent) ? Math.max(0, Math.min(100, progress.percent)) : null
      const bar = step.id === 'deploy' && step.status === 'running'
        ? `<div class="connection-progress-bar${percent == null ? ' is-indeterminate' : ''}"><span style="width:${percent ?? 0}%"></span></div>`
        : ''
      return `<div class="connection-progress-step" data-status="${escapeHtml(step.status)}"><span class="connection-progress-step-icon">${prepareStepIcon(step)}</span><div class="connection-progress-step-body"><div class="connection-progress-step-title"><span>${escapeHtml(t(step.title))}</span>${prepareElapsed(step) ? `<span class="connection-progress-step-time">${escapeHtml(prepareElapsed(step))}</span>` : ''}</div>${step.detail ? `<span class="connection-progress-step-detail">${escapeHtml(step.detail)}</span>` : ''}${step.id === 'deploy' ? installPanel : ''}${bar}</div></div>`
    }).join('') + (session.error
      ? `<p class="connection-progress-error">${escapeHtml(session.error)}</p>`
      : '')
    // 等待安装确认时把确认卡滚进视野：小窗口里步骤区可滚动，别让「安装并继续」藏在下面。
    if (session.status === 'awaiting-install' && connectionProgressStepsEl.dataset.awaitingScrolled !== session.requestId) {
      connectionProgressStepsEl.dataset.awaitingScrolled = session.requestId || 'yes'
      requestAnimationFrame(() => {
        if (connectionProgressStepsEl) connectionProgressStepsEl.scrollTop = connectionProgressStepsEl.scrollHeight
      })
    }
    connectionProgressLogCountEl.textContent = ` ${logs.length} 行`
    connectionProgressLogToggleEl.setAttribute('aria-expanded', String(prepareLogsOpen))
    connectionProgressLogLinesEl.hidden = !prepareLogsOpen
    connectionProgressCopyEl.hidden = !prepareLogsOpen
    if (prepareLogsOpen) {
      const atBottom = connectionProgressLogLinesEl.scrollHeight - connectionProgressLogLinesEl.scrollTop - connectionProgressLogLinesEl.clientHeight < 24
      connectionProgressLogLinesEl.innerHTML = logs.length
        ? logs.map((line) => {
          const time = new Date(line.at || Date.now()).toLocaleTimeString('zh-CN', { hour12: false })
          return `<div class="connection-progress-log-line" data-level="${escapeHtml(line.level || 'info')}"><span class="connection-progress-log-time">${escapeHtml(time)}</span><span class="connection-progress-log-level">[${escapeHtml(String(line.level || 'info').toUpperCase())}]</span><span class="connection-progress-log-message">${escapeHtml(line.message || '')}</span></div>`
        }).join('')
        : `<div class="connection-progress-log-line"><span class="connection-progress-log-message">${escapeHtml(t('还没有日志'))}</span></div>`
      if (atBottom) connectionProgressLogLinesEl.scrollTop = connectionProgressLogLinesEl.scrollHeight
    }
    const terminal = ['ready', 'error', 'cancelled'].includes(session.status)
    connectionProgressBackgroundEl.hidden = terminal
    connectionProgressCancelEl.textContent = terminal ? t('关闭') : t('取消连接')
  }

  function startPrepareTicker() {
    if (prepareTicker) return
    prepareTicker = setInterval(() => {
      if (!connectionProgressDialogEl.hidden) renderConnectionProgress()
    }, 1000)
  }

  function stopPrepareTicker() {
    if (prepareTicker) clearInterval(prepareTicker)
    prepareTicker = null
  }

  function openConnectionProgress(connectionId) {
    activePrepareId = connectionId
    prepareMinimized = false
    prepareLogsOpen = false
    delete connectionProgressStepsEl.dataset.awaitingScrolled
    showPackDialog(connectionProgressDialogEl, connectionProgressCancelEl)
    renderConnectionProgress()
    startPrepareTicker()
  }

  async function startConnectionPrepare(connectionId) {
    if (!connectionId) return
    try {
      const data = await post('/api/connections/prepare', { id: connectionId })
      if (data?.prepare) {
        handlePrepareUpdate(data.prepare)
        openConnectionProgress(connectionId)
      }
    } catch (error) {
      notify(error.message, t('连接'))
    }
  }

  function closeConnectionProgress() {
    prepareMinimized = true
    stopPrepareTicker()
    void forceHidePackDialog(connectionProgressDialogEl)
  }

  function handlePrepareUpdate(prepare) {
    if (!prepare?.connectionId) return
    connectionPrepares[prepare.connectionId] = prepare
    connectionRuntime[prepare.connectionId] = {
      ...(connectionRuntime[prepare.connectionId] || {}),
      status: prepare.status === 'ready'
        ? 'online'
        : prepare.status === 'error'
          ? 'error'
          : prepare.status === 'cancelled'
            ? 'offline'
            : prepare.status === 'awaiting-install' ? 'awaiting-install' : 'preparing',
      hostname: prepare.hostname || connectionRuntime[prepare.connectionId]?.hostname || '',
      osUser: prepare.osUser || connectionRuntime[prepare.connectionId]?.osUser || '',
      remoteHome: prepare.remoteHome || connectionRuntime[prepare.connectionId]?.remoteHome || '',
      installPath: prepare.install?.path || connectionRuntime[prepare.connectionId]?.installPath || '',
      error: prepare.error || '',
    }
    if (prepare.status === 'ready') {
      if (pickerAwaitingConnection && connectionForHomeKey(pickerAwaitingConnection)?.id === prepare.connectionId) {
        const home = pickerAwaitingConnection
        pickerAwaitingConnection = ''
        if (!profilePickDialogEl.hidden) void selectPickerHome(home)
      }
      // 连接成功只收掉进度弹窗，不再弹成功介绍。
      if (activePrepareId === prepare.connectionId) {
        stopPrepareTicker()
        if (!connectionProgressDialogEl.hidden) void forceHidePackDialog(connectionProgressDialogEl)
        activePrepareId = ''
      }
    } else if (prepare.status === 'error' || prepare.status === 'cancelled') {
      if (pickerAwaitingConnection && connectionForHomeKey(pickerAwaitingConnection)?.id === prepare.connectionId) {
        pickerAwaitingConnection = ''
        if (!profilePickDialogEl.hidden) {
          pickerRows = []
          paintPickerProfiles(false)
          profilePickHintEl.textContent = prepare.status === 'cancelled' ? t('连接已取消') : (prepare.error || t('连接失败'))
        }
      }
    }
    if (!connectionProgressDialogEl.hidden && activePrepareId === prepare.connectionId) renderConnectionProgress()
    if (!projectDialogEl.hidden) paintProjectDevices(projectDevicePicked)
    globalThis.sessionsUi?.syncDevices?.()
    globalThis.environmentsUi?.onConnectionStateChange?.(prepare)
    if (['ready', 'error', 'cancelled'].includes(prepare.status)) {
      void loadRemoteOverview({ silent: true, force: true })
    }
    if (currentPane === 'remote') paintRemoteSettings()
  }

  connectionProgressLogToggleEl?.addEventListener('click', () => {
    prepareLogsOpen = !prepareLogsOpen
    renderConnectionProgress()
  })
  connectionProgressBackgroundEl?.addEventListener('click', closeConnectionProgress)
  document.getElementById('connectionProgressClose')?.addEventListener('click', closeConnectionProgress)
  connectionProgressCancelEl?.addEventListener('click', async () => {
    const session = prepareById(activePrepareId)
    if (!session) return
    if (['ready', 'error', 'cancelled'].includes(session.status)) {
      closeConnectionProgress()
      return
    }
    connectionProgressCancelEl.disabled = true
    try {
      const data = await post('/api/connections/prepare/cancel', { id: activePrepareId })
      if (data?.prepare) handlePrepareUpdate(data.prepare)
    } catch (error) {
      notify(error.message, t('连接'))
    } finally {
      connectionProgressCancelEl.disabled = false
    }
  })
  connectionProgressStepsEl?.addEventListener('click', (event) => {
    const confirm = event.target.closest?.('[data-prepare-confirm]')
    if (confirm) {
      confirm.disabled = true
      void post('/api/connections/prepare/confirm', { id: activePrepareId })
        .then((data) => { if (data?.prepare) handlePrepareUpdate(data.prepare) })
        .catch((error) => notify(error.message, t('连接')))
      return
    }
    const cancel = event.target.closest?.('[data-prepare-cancel]')
    if (cancel) connectionProgressCancelEl?.click()
  })
  connectionProgressCopyEl?.addEventListener('click', async () => {
    const session = prepareById(activePrepareId)
    const text = (session?.logs || []).map((line) => `${new Date(line.at || Date.now()).toLocaleTimeString('zh-CN', { hour12: false })} [${String(line.level || 'info').toUpperCase()}] ${line.message}`).join('\n')
    try {
      await navigator.clipboard.writeText(text)
      notify(t('日志已复制'), t('连接'))
    } catch {
      notify(t('复制失败，请手动选择日志'), t('连接'))
    }
  })
  trapPackDialog(connectionProgressDialogEl, closeConnectionProgress)

  /** 表单 → 保存/测试共用的请求体；测试未保存的连接也走这一份。 */
  function connectionFormBody() {
    const body = {
      ...(connectionEditingId ? { id: connectionEditingId } : {}),
      kind: connectionKind,
      name: connectionNameEl.value.trim(),
    }
    if (connectionKind === 'wsl') {
      body.wslDistro = connectionWslDistroEl.value
      body.wslUser = connectionWslUserEl.value.trim()
    } else {
      if (connectionAuthType === 'key' && !connectionSshKeyPathEl.value.trim()) {
        throw new Error(t('私钥路径不能为空'))
      }
      body.host = connectionSshHostEl.value.trim()
      body.port = connectionSshPortEl.value.trim()
      body.username = connectionSshUserEl.value.trim()
      body.authType = connectionAuthType
      body.privateKeyPath = connectionSshKeyPathEl.value.trim()
      body.sshConfigAlias = connectionSshImportEl.value || ''
      if (connectionSshPasswordEl.value) body.password = connectionSshPasswordEl.value
      if (connectionSshPassphraseEl.value) body.passphrase = connectionSshPassphraseEl.value
      if (connectionTrustNewHostKey) body.hostKeyFingerprint = ''
    }
    return body
  }

  async function saveConnectionFromDialog() {
    connectionErrorEl.hidden = true
    connectionSaveEl.disabled = true
    connectionSaveEl.classList.add('loading')
    try {
      const body = connectionFormBody()
      const wasEditing = Boolean(connectionEditingId)
      const data = await post('/api/connections', body)
      applyState(await getJson('/api/state'))
      globalThis.environmentsUi?.syncDevices?.()
      closeConnectionDialog()
      // 从「创建项目 → 添加远程设备」新建的：回到项目弹窗并选中它。
      if (!projectDialogEl.hidden && data.connection) paintProjectDevices(`conn:${data.connection.id}`)
      // 从「添加目录 → 远程连接」新建的：把下拉切到这条新连接。
      if (!pickHomeAddDialogEl.hidden && data.connection) {
        pickHomeConnectionPicked = data.connection.id
        paintPickHomeConnections(data.connection.id)
      }
      // 从目录与配置选择窗新建的：立刻选中这条连接，省得再点一次。
      if (!profilePickDialogEl.hidden) {
        if (!wasEditing && data.connection) {
          const key = connectionHomeKey(data.connection, '~/.dsh')
          pickerHome = key
          pickerNewRow = `home:${key}`
          paintPickerHomes()
          await selectPickerHome(key)
        } else {
          paintPickerHomes()
        }
      }
      // 新加的连接立刻走一遍「连接 → 识别 → 确认安装 → 启动」，让用户看到远端准备进度。
      if (!wasEditing && data.connection) {
        void startConnectionPrepare(data.connection.id)
      } else {
        notify(t('连接「{name}」已保存', { name: data.connection?.name || body.name }), t('连接'))
      }
    } catch (error) {
      connectionErrorEl.textContent = error.message
      connectionErrorEl.hidden = false
    } finally {
      connectionSaveEl.disabled = false
      connectionSaveEl.classList.remove('loading')
    }
  }

  if (connectionFormEl) {
    connectionFormEl.onsubmit = (event) => { event.preventDefault(); void saveConnectionFromDialog() }
  }
  if (connectionKindTabsEl) {
    connectionKindTabsEl.onclick = (event) => {
      const tab = event.target.closest?.('[data-connection-kind]')
      if (tab && !connectionEditingId) paintConnectionKind(tab.dataset.connectionKind)
    }
  }
  if (connectionAuthTabsEl) {
    connectionAuthTabsEl.onclick = (event) => {
      const tab = event.target.closest?.('[data-auth-kind]')
      if (!tab) return
      connectionAuthType = tab.dataset.authKind
      paintConnectionAuth()
    }
  }
  for (const el of [connectionSshHostEl, connectionSshPortEl, connectionSshUserEl, connectionWslUserEl]) {
    el?.addEventListener('input', paintConnectionSubtitle)
  }
  connectionWslDistroEl?.addEventListener('change', paintConnectionSubtitle)
  if (connectionSshImportEl) {
    connectionSshImportEl.onchange = () => {
      const option = connectionSshImportEl.selectedOptions?.[0]
      if (!option?.value) return
      connectionSshHostEl.value = option.dataset.host || ''
      connectionSshPortEl.value = option.dataset.port || '22'
      connectionSshUserEl.value = option.dataset.username || ''
      connectionSshKeyPathEl.value = option.dataset.keyPath || ''
      if (option.dataset.keyPath) {
        connectionAuthType = 'key'
        paintConnectionAuth()
      }
    }
  }
  connectionSshImportTriggerEl?.addEventListener('click', (event) => {
    event.stopPropagation()
    if (connectionSshImportOpen) closeSshImportPanel()
    else openSshImportPanel()
  })
  connectionSshImportSearchEl?.addEventListener('input', paintSshImportList)
  connectionSshImportSearchEl?.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.stopPropagation()
      closeSshImportPanel()
      connectionSshImportTriggerEl?.focus()
      return
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      connectionSshImportListEl?.querySelector('.connection-import-option')?.focus()
    }
  })
  connectionSshImportListEl?.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.stopPropagation()
      closeSshImportPanel()
      connectionSshImportTriggerEl?.focus()
      return
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    event.preventDefault()
    const options = [...connectionSshImportListEl.querySelectorAll('.connection-import-option')]
    if (!options.length) return
    const current = options.indexOf(document.activeElement)
    const step = event.key === 'ArrowDown' ? 1 : -1
    options[(current + step + options.length) % options.length]?.focus()
  })
  document.addEventListener('click', (event) => {
    if (!connectionSshImportOpen) return
    if (connectionSshImportPanelEl?.contains(event.target) || connectionSshImportTriggerEl?.contains(event.target)) return
    closeSshImportPanel()
  })
  window.addEventListener('resize', () => { if (connectionSshImportOpen) positionSshImportPanel() })
  window.addEventListener('scroll', (event) => {
    if (!connectionSshImportOpen) return
    // 下拉列表自身内部滚动不能把自己关掉，只在外层页面/弹窗滚动时收起
    if (connectionSshImportPanelEl?.contains?.(event.target)) return
    closeSshImportPanel()
  }, true)
  document.getElementById('connectionSshKeyBrowse')?.addEventListener('click', async () => {
    const picked = await pickFilePath('选择私钥', [{ name: t('所有文件'), extensions: ['*'] }])
    if (!picked.canceled && picked.path) connectionSshKeyPathEl.value = picked.path
  })
  document.getElementById('connectionDelete')?.addEventListener('click', () => void removeConnectionFromDialog())
  document.getElementById('connectionDialogClose')?.addEventListener('click', closeConnectionDialog)
  document.getElementById('connectionCancel')?.addEventListener('click', closeConnectionDialog)
  connectionDialogEl?.addEventListener('click', (event) => { if (event.target === connectionDialogEl) closeConnectionDialog() })
  connectionTestEl?.addEventListener('click', async () => {
    connectionTestEl.disabled = true
    connectionErrorEl.hidden = true
    try {
      const body = connectionFormBody()
      const data = await post('/api/connections/test', body)
      const who = [data.detail?.user, data.detail?.distro || data.detail?.host].filter(Boolean).join('@')
      notify(t('连接测试通过{who}', { who: who ? `：${who}` : '' }), t('连接'))
      if (connectionEditingId) applyState(await getJson('/api/state'))
    } catch (error) {
      connectionErrorEl.textContent = error.message
      connectionErrorEl.hidden = false
    } finally {
      connectionTestEl.disabled = false
    }
  })

  // ---- 创建项目：名称 + 设备 + 源文件夹，落到一个默认的启动项 ----
  const ADD_REMOTE_DEVICE = '__add_remote__'
  const MANAGE_CONNECTIONS = '__manage_connections__'
  let editingProject = null

  function projectDeviceValue() {
    return projectDeviceEl?.value || 'local'
  }

  function projectTargetConnection() {
    const value = projectDeviceValue()
    return value.startsWith('conn:') ? connectionById(value.slice(5)) : null
  }

  function projectDeviceRuntime(connection) {
    return connectionRuntime[connection.id] || {}
  }

  function projectDeviceLabel(connection) {
    const runtime = projectDeviceRuntime(connection)
    const host = runtime.hostname || (connection.kind === 'wsl' ? connection.wslDistro : connection.host)
    const user = runtime.osUser || connection.wslUser || connection.username || ''
    return [host, user].filter(Boolean).join(' · ')
  }

  function projectDevicePath(connection) {
    return projectDeviceRuntime(connection).remoteHome || '~/.dsh'
  }

  function projectDeviceStatusMark(status) {
    if (status === 'online') return '<span class="project-device-dot is-online" aria-hidden="true"></span>'
    if (status === 'preparing') return '<span class="project-device-dot is-preparing" aria-hidden="true"></span>'
    if (status === 'error') return '<span class="project-device-dot is-error" aria-hidden="true"></span>'
    return ''
  }

  function paintProjectDevices(selected = projectDevicePicked || 'local') {
    if (!projectDeviceEl) return
    const connections = connectionsList()
    const options = [`<option value="local">${escapeHtml(t('此电脑'))}</option>`]
    for (const connection of connections) options.push(`<option value="conn:${escapeHtml(connection.id)}">${escapeHtml(projectDeviceLabel(connection))}</option>`)
    options.push(`<option value="${ADD_REMOTE_DEVICE}">＋ ${escapeHtml(t('添加远程设备…'))}</option>`)
    projectDeviceEl.innerHTML = options.join('')
    projectDeviceEl.value = selected === 'local' || connections.some((item) => `conn:${item.id}` === selected) ? selected : 'local'
    projectDevicePicked = projectDeviceEl.value
    const pickedConnection = projectTargetConnection()
    const localIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-app-window"/></svg>'
    const serverIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-server"/></svg>'
    const check = '<svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-check"/></svg>'
    const rows = [`<button class="project-device-option${!pickedConnection ? ' is-selected' : ''}" type="button" role="option" aria-selected="${!pickedConnection}" data-device-value="local"><span class="project-device-option-icon">${localIcon}</span><span class="project-device-option-text"><strong>${escapeHtml(t('此电脑'))}</strong></span>${!pickedConnection ? `<span class="project-device-check">${check}</span>` : ''}</button>`]
    for (const connection of connections) {
      const value = `conn:${connection.id}`
      const selectedRow = projectDevicePicked === value
      const status = projectDeviceRuntime(connection).status || 'offline'
      rows.push(`<button class="project-device-option${selectedRow ? ' is-selected' : ''}" type="button" role="option" aria-selected="${selectedRow}" data-device-value="${escapeHtml(value)}"><span class="project-device-option-icon">${serverIcon}</span><span class="project-device-option-text"><strong>${escapeHtml(projectDeviceLabel(connection))}</strong><small>${escapeHtml(projectDevicePath(connection))}</small></span><span class="project-device-option-state">${projectDeviceStatusMark(status)}${selectedRow ? `<span class="project-device-check">${check}</span>` : ''}</span></button>`)
    }
    rows.push(`<button class="project-device-option is-add" type="button" role="option" data-device-value="${ADD_REMOTE_DEVICE}"><span class="project-device-option-icon"><svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-plus"/></svg></span><span class="project-device-option-text"><strong>${escapeHtml(t('添加远程设备…'))}</strong></span></button>`)
    rows.push(`<button class="project-device-option is-manage" type="button" role="option" data-device-value="${MANAGE_CONNECTIONS}"><span class="project-device-option-icon"><svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-settings"/></svg></span><span class="project-device-option-text"><strong>${escapeHtml(t('管理连接…'))}</strong></span></button>`)
    projectDeviceListEl.innerHTML = rows.join('')

    projectDeviceLabelEl.textContent = pickedConnection ? projectDeviceLabel(pickedConnection) : t('此电脑')
    if (projectDeviceLabelEl.dataset) {
      if (pickedConnection) delete projectDeviceLabelEl.dataset.i18n
      else projectDeviceLabelEl.dataset.i18n = '此电脑'
    }
    projectDeviceIconEl.querySelector('use')?.setAttribute('href', pickedConnection ? '/icons.svg#lucide-server' : '/icons.svg#lucide-app-window')
    const status = pickedConnection ? projectDeviceRuntime(pickedConnection).status : ''
    projectDeviceStatusEl.hidden = !status || status === 'offline'
    projectDeviceStatusEl.className = `project-device-status project-device-dot${status === 'online' ? ' is-online' : status === 'preparing' ? ' is-preparing' : status === 'error' ? ' is-error' : ''}`
    const browse = document.getElementById('projectFolderBrowse')
    if (browse) browse.hidden = pickedConnection?.kind === 'ssh'
    if (projectFolderHintEl) {
      projectFolderHintEl.textContent = pickedConnection
        ? t('填远端项目目录；留空使用默认 dsh 目录。')
        : t('填本机 dsh 用户目录；留空使用默认目录。')
    }
  }

  function positionProjectDevicePanel() {
    if (!projectDevicePanelEl || !projectDeviceTriggerEl) return
    alignFloatingPanel(projectDevicePanelEl, projectDeviceTriggerEl)
  }

  function openProjectDevicePanel() {
    if (!projectDevicePanelEl || !projectDevicePanelEl.hidden) return
    projectDevicePanelEl.hidden = false
    projectDeviceTriggerEl?.setAttribute('aria-expanded', 'true')
    positionProjectDevicePanel()
  }

  function closeProjectDevicePanel() {
    if (!projectDevicePanelEl || projectDevicePanelEl.hidden) return
    projectDevicePanelEl.hidden = true
    projectDeviceTriggerEl?.setAttribute('aria-expanded', 'false')
  }

  projectDeviceTriggerEl?.addEventListener('click', (event) => {
    event.stopPropagation()
    if (projectDevicePanelEl?.hidden) openProjectDevicePanel()
    else closeProjectDevicePanel()
  })
  projectDeviceListEl?.addEventListener('click', (event) => {
    const option = event.target.closest?.('[data-device-value]')
    if (!option) return
    const value = option.dataset.deviceValue
    if (value === ADD_REMOTE_DEVICE) {
      closeProjectDevicePanel()
      projectDeviceEl.value = projectDevicePicked
      void openConnectionDialog()
      return
    }
    if (value === MANAGE_CONNECTIONS) {
      closeProjectDevicePanel()
      projectDeviceEl.value = projectDevicePicked
      openRemoteSettingsPage()
      return
    }
    projectDeviceEl.value = value
    projectDevicePicked = value
    paintProjectDevices(value)
    closeProjectDevicePanel()
    if (value.startsWith('conn:')) {
      const connection = connectionById(value.slice(5))
      if (connection && connectionRuntime[connection.id]?.status !== 'online') void startConnectionPrepare(connection.id)
    }
  })
  document.addEventListener('click', (event) => {
    if (!projectDevicePanelEl || projectDevicePanelEl.hidden) return
    if (projectDevicePanelEl.contains(event.target) || projectDeviceTriggerEl?.contains(event.target)) return
    closeProjectDevicePanel()
  })
  window.addEventListener('resize', () => { if (projectDevicePanelEl && !projectDevicePanelEl.hidden) positionProjectDevicePanel() })

  // ---- 远端设备实时概览（/api/remote/overview，不阻塞离线 SSH） ----
  const remoteOverviewById = new Map()
  let remoteOverviewLastAt = 0
  let remoteOverviewInFlight = null

  function getRemoteOverviewEntry(id) {
    return id ? (remoteOverviewById.get(id) || null) : null
  }

  async function loadRemoteOverview({ silent = false, force = false } = {}) {
    if (!force && remoteOverviewInFlight) return remoteOverviewInFlight
    if (!force && remoteOverviewLastAt && Date.now() - remoteOverviewLastAt < 4000) {
      return remoteOverviewById
    }
    const task = (async () => {
      try {
        const data = await getJson('/api/remote/overview')
        const list = Array.isArray(data?.connections) ? data.connections : []
        remoteOverviewById.clear()
        for (const item of list) {
          if (item?.id) remoteOverviewById.set(item.id, item)
        }
        remoteOverviewLastAt = Date.now()
        if (currentPane === 'remote') {
          skipOverviewOnNextPaint = true
          paintRemoteSettings()
        }
        globalThis.environmentsUi?.syncDevices?.()
      } catch (error) {
        if (!silent) notify(error.message, t('连接'))
      } finally {
        if (remoteOverviewInFlight === task) remoteOverviewInFlight = null
      }
      return remoteOverviewById
    })()
    remoteOverviewInFlight = task
    return task
  }

  function remoteDeviceStatus(connection) {
    const runtime = connectionRuntime[connection.id] || {}
    const overview = getRemoteOverviewEntry(connection.id)
    const status = runtime.status || overview?.status || (overview?.ready ? 'online' : 'offline')
    const lastError = runtime.error || overview?.lastError || ''
    if (status === 'awaiting-install') return { className: 'is-preparing', text: t('需要处理 · 需要安装'), error: lastError, online: false }
    if (status === 'preparing') return { className: 'is-preparing', text: t('连接中'), error: lastError, online: false }
    if (status === 'online' || overview?.runningCore) {
      return {
        className: 'is-online',
        text: overview?.runningCore ? t('核心运行中') : t('已连接'),
        error: '',
        online: true,
      }
    }
    if (status === 'error') return { className: 'is-error', text: t('连接失败'), error: lastError, online: false }
    return { className: '', text: overview?.coreVersion ? t('待机') : t('未连接'), error: lastError, online: false }
  }

  function remoteDeviceProjects(connection) {
    return (state.launchPresets || []).filter((entry) => entry.connectionId === connection.id)
  }

  function remoteDeviceDisplayName(connection) {
    const runtime = connectionRuntime[connection.id] || {}
    const overview = getRemoteOverviewEntry(connection.id)
    const host = runtime.hostname || overview?.hostname || ''
    const user = runtime.osUser || overview?.osUser || ''
    return host ? [host, user].filter(Boolean).join(' · ') : connection.name
  }

  function remoteRelativeTime(timestamp) {
    if (!timestamp) return ''
    const elapsed = Math.max(0, Date.now() - Number(timestamp))
    if (elapsed < 60_000) return t('刚刚')
    if (elapsed < 60 * 60_000) return t('{n} 分钟前', { n: Math.floor(elapsed / 60_000) })
    if (elapsed < 24 * 60 * 60_000) return t('{n} 小时前', { n: Math.floor(elapsed / (60 * 60_000)) })
    return new Date(Number(timestamp)).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' })
  }

  let skipOverviewOnNextPaint = false
  function maybeRefreshRemoteOverview() {
    if (skipOverviewOnNextPaint) {
      skipOverviewOnNextPaint = false
      return
    }
    if (!remoteOverviewLastAt || Date.now() - remoteOverviewLastAt > 8000) {
      void loadRemoteOverview({ silent: true })
    }
  }

  const remoteExpanded = new Set()
  let remoteSettingsMarkup = ''

  function restoreRemoteMenuPanel(menu, panel) {
    if (!panel) return
    if (typeof restorePortalPopover === 'function') {
      restorePortalPopover(panel, menu)
      return
    }
    panel.classList.remove('is-positioned')
    delete panel.dataset.placement
    if (menu?.isConnected) {
      if (panel.parentElement !== menu) menu.appendChild(panel)
    } else if (typeof document !== 'undefined' && panel.parentElement === document.body) {
      panel.remove()
    }
  }

  function closeRemoteMenuFor(node) {
    const panel = node?.closest?.('.remote-device-menu-panel')
    const menu = panel?._originMenu || node?.closest?.('.remote-device-menu')
    if (menu) {
      menu.open = false
      restoreRemoteMenuPanel(menu, menu._portalPanel || panel)
    } else if (typeof document !== 'undefined' && panel?.parentElement === document.body) {
      panel.remove()
    }
  }

  function cleanupPortaledRemoteMenus() {
    if (typeof cleanupPortalPopovers === 'function') {
      cleanupPortalPopovers('.remote-device-menu-panel', {
        onCleanup(panel) {
          if (panel._originMenu) panel._originMenu.open = false
        },
      })
      return
    }
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return
    for (const panel of document.querySelectorAll('body > .remote-device-menu-panel')) {
      const origin = panel._originMenu
      if (origin) origin.open = false
      panel.classList.remove('is-positioned')
      delete panel.dataset.placement
      panel.remove()
    }
  }

  function paintRemoteSettings() {
    if (!remoteDeviceListEl) return
    if (typeof maybeRefreshRemoteOverview === 'function') maybeRefreshRemoteOverview()
    const getOverview = typeof getRemoteOverviewEntry === 'function' ? getRemoteOverviewEntry : () => null
    const query = String(remoteDeviceSearchEl?.value || '').trim().toLowerCase()
    const connections = connectionsList().filter((connection) => {
      if (!query) return true
      const projects = remoteDeviceProjects(connection).map((entry) => entry.name).join(' ')
      return `${remoteDeviceDisplayName(connection)} ${connection.name} ${connectionTarget(connection) || ''} ${connection.host || ''} ${projects}`.toLowerCase().includes(query)
    })
    remoteDeviceCountEl.textContent = String(connections.length)
    let markup = ''
    if (!connections.length) {
      markup = `<div class="remote-device-empty"><svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-server"/></svg><strong>${escapeHtml(query ? t('没有匹配的设备') : t('还没有远程设备'))}</strong><small>${escapeHtml(query ? t('换个关键词试试') : t('新建一个 WSL 或 SSH 连接后，就能在这里管理。'))}</small></div>`
    } else {
      const box = '<svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-box"/></svg>'
      const globe = '<svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-globe"/></svg>'
      const chevron = '<svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-chevron-right"/></svg>'
      const pkgIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-package"/></svg>'
      const dataIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-folder-user"/></svg>'
      const connectIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7.5 5.5v13l11-6.5z" fill="currentColor"/></svg>'
      const connectingIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-refresh-cw"/></svg>'
      markup = connections.map((connection) => {
        const status = remoteDeviceStatus(connection)
        const isOnline = status.online === true || status.className === 'is-online'
        const projects = remoteDeviceProjects(connection)
        const runtime = connectionRuntime[connection.id] || {}
        const overview = getOverview(connection.id)
        const displayTarget = connection.kind === 'wsl'
          ? [connection.wslDistro, runtime.osUser || overview?.osUser || connection.wslUser].filter(Boolean).join(' · ')
          : (connectionTarget(connection) || connection.name)
        const runningInstances = Number(overview?.runningInstances ?? overview?.counts?.runningInstances ?? 0) || 0
        const envCount = typeof overview?.counts?.environments === 'number' ? overview.counts.environments : null
        const metaParts = []
        if (runningInstances > 0) metaParts.push(t('{n} 个运行中', { n: runningInstances }))
        if (envCount !== null) metaParts.push(t('{n} 个实例', { n: envCount }))
        if (!metaParts.length) {
          metaParts.push(isOnline
            ? t('{n} 个项目', { n: projects.length })
            : runtime.lastOnlineAt ? t('最近在线 {time}', { time: remoteRelativeTime(runtime.lastOnlineAt) }) : t('{n} 个项目', { n: projects.length }))
        }
        const metaText = metaParts.join(' · ')
        const isPreparing = status.className === 'is-preparing'
        const wakeLabel = isPreparing
          ? t('连接中')
          : (overview?.coreVersion ? t('唤醒') : t('连接'))
        // 卡片右侧快捷操作一律采用纯图标按钮，避免长地址设备行里文字按钮折行撑高卡片
        const connectAction = isOnline
          ? ''
          : `<button class="remote-device-connect${isPreparing ? ' is-preparing' : ''}" type="button" data-remote-connect="${escapeHtml(connection.id)}" title="${escapeHtml(wakeLabel)}" aria-label="${escapeHtml(wakeLabel)}"${isPreparing ? ' disabled' : ''}>${isPreparing ? connectingIcon : connectIcon}</button>`
        const quickActions = `<div class="conn-quick-actions"><button class="conn-quick-btn" type="button" data-remote-manage-envs="${escapeHtml(connection.id)}" title="${escapeHtml(t('管理实例'))}" aria-label="${escapeHtml(t('管理实例'))}">${pkgIcon}</button><button class="conn-quick-btn" type="button" data-remote-manage-sessions="${escapeHtml(connection.id)}" title="${escapeHtml(t('管理数据'))}" aria-label="${escapeHtml(t('管理数据'))}">${dataIcon}</button>${connectAction}</div>`
        const effectiveVersion = runtime.version || overview?.coreVersion || ''
        const effectiveHome = runtime.remoteHome || overview?.remoteHome || '~/.dsh'
        const lastErrorRow = status.error
          ? `<dt>${escapeHtml(t('最近错误'))}</dt><dd class="remote-device-err-note">${escapeHtml(status.error)}</dd>`
          : ''
        const detail = `<div class="remote-device-detail-wrap"><div class="remote-device-detail-inner"><div class="remote-device-detail"><dl><dt>${escapeHtml(t('远端目录'))}</dt><dd>${escapeHtml(effectiveHome)}</dd><dt>${escapeHtml(t('安装位置'))}</dt><dd>${escapeHtml(runtime.installPath || t('暂无法获取'))}</dd><dt>${escapeHtml(t('版本'))}</dt><dd>${escapeHtml(effectiveVersion || t('暂无法获取'))}</dd><dt>${escapeHtml(t('项目'))}</dt><dd>${projects.length ? projects.map((entry) => escapeHtml(entry.name)).join('、') : escapeHtml(t('还没有项目'))}</dd>${lastErrorRow}</dl><details class="remote-device-logs" data-remote-logs="${escapeHtml(connection.id)}"><summary><svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-chevron-right"/></svg><span>${escapeHtml(t('查看最近日志'))}</span></summary><pre data-remote-logs-body>${escapeHtml(t('加载中…'))}</pre></details></div></div></div>`
        const infoRows = [
          [t('版本'), effectiveVersion || '—'],
          [t('主机名'), runtime.hostname || overview?.hostname || (connection.kind === 'wsl' ? connection.wslDistro : connection.host) || '—'],
          [t('系统用户'), runtime.osUser || overview?.osUser || connection.wslUser || connection.username || '—'],
          [t('设备 ID'), connection.id],
        ].map(([label, value]) => `<p><span>${escapeHtml(label)}:</span> ${escapeHtml(value)}</p>`).join('')
        const menu = `<details class="remote-device-menu"><summary title="${escapeHtml(t('更多'))}" aria-label="${escapeHtml(t('更多'))}">⋯</summary><div class="remote-device-menu-panel"><button type="button" data-remote-manage-envs="${escapeHtml(connection.id)}">${pkgIcon}${escapeHtml(t('管理实例'))}</button><button type="button" data-remote-manage-sessions="${escapeHtml(connection.id)}">${dataIcon}${escapeHtml(t('管理数据'))}</button><div class="remote-device-menu-sep"></div><button type="button" data-remote-edit="${escapeHtml(connection.id)}"><svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-pencil"/></svg>${escapeHtml(t('编辑'))}</button>${isOnline ? `<button type="button" data-remote-action="disconnect" data-remote-id="${escapeHtml(connection.id)}"><svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-ban"/></svg><span>${escapeHtml(t('断开'))}<small>${escapeHtml(t('断开后，远端任务会继续运行。'))}</small></span></button>` : ''}<div class="remote-device-menu-info">${infoRows}</div><button type="button" data-remote-copy-id="${escapeHtml(connection.id)}"><svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-copy"/></svg>${escapeHtml(t('复制设备 ID'))}</button><div class="remote-device-menu-sep"></div><button type="button" data-remote-action="restart" data-remote-id="${escapeHtml(connection.id)}"><svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-rotate-cw"/></svg>${escapeHtml(t('重启远端服务'))}</button><button type="button" class="danger" data-remote-action="stop" data-remote-id="${escapeHtml(connection.id)}"><svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-ban"/></svg>${escapeHtml(t('停止远端服务'))}</button><div class="remote-device-menu-sep"></div><button type="button" class="danger" data-remote-remove="${escapeHtml(connection.id)}"><svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-trash-2"/></svg>${escapeHtml(t('移除设备'))}</button></div></details>`
        const chipTitle = status.error ? `${status.text}：${status.error}` : status.text
        return `<article class="remote-device-card" data-remote-id="${escapeHtml(connection.id)}"><div class="remote-device-row"><button class="remote-device-hit" type="button" data-remote-expand="${escapeHtml(connection.id)}" aria-expanded="false"><span class="remote-device-icon">${connection.kind === 'wsl' ? box : globe}</span><span class="remote-device-identity"><strong>${escapeHtml(remoteDeviceDisplayName(connection))}</strong><small>${escapeHtml(displayTarget)}</small></span><span class="remote-device-projects">${escapeHtml(metaText)}</span><span class="remote-device-chip ${status.className}" title="${escapeHtml(chipTitle)}">${escapeHtml(status.text)}</span></button>${quickActions}${menu}<button class="remote-device-chevron-btn" type="button" data-remote-expand="${escapeHtml(connection.id)}" aria-expanded="false" aria-label="${escapeHtml(t('展开'))}">${chevron}</button></div>${detail}</article>`
      }).join('')
    }
    const syncRemoteCardExpanded = (card, expanded) => {
      if (!card) return
      card.classList?.toggle?.('is-expanded', expanded)
      for (const trigger of card.querySelectorAll?.('[data-remote-expand]') || []) {
        trigger.setAttribute?.('aria-expanded', String(expanded))
      }
      const wrap = card.querySelector?.('.remote-device-detail-wrap')
      if (wrap) {
        wrap.inert = !expanded
        if (expanded) wrap.removeAttribute?.('aria-hidden')
        else wrap.setAttribute?.('aria-hidden', 'true')
      }
    }
    // SSE 状态刷新频繁；内容未变时跳过重写 DOM，避免折掉已展开的菜单/日志或丢掉刚拉到的日志
    if (markup === remoteSettingsMarkup) {
      for (const card of remoteDeviceListEl.querySelectorAll('.remote-device-card')) {
        syncRemoteCardExpanded(card, remoteExpanded.has(card.dataset?.remoteId))
      }
      return
    }
    cleanupPortaledRemoteMenus()
    remoteSettingsMarkup = markup
    remoteDeviceListEl.innerHTML = markup
    for (const card of remoteDeviceListEl.querySelectorAll('.remote-device-card')) {
      syncRemoteCardExpanded(card, remoteExpanded.has(card.dataset?.remoteId))
    }
    for (const button of remoteDeviceListEl.querySelectorAll('[data-remote-expand]')) {
      button.onclick = () => {
        const id = button.dataset.remoteExpand
        const expanded = !remoteExpanded.has(id)
        if (expanded) remoteExpanded.add(id)
        else remoteExpanded.delete(id)
        // 原地切换展开态，保留原 DOM 以触发平滑高度、透明度与箭头旋转过渡
        const card = button.closest?.('.remote-device-card')
        if (card) syncRemoteCardExpanded(card, expanded)
        else {
          if (typeof skipOverviewOnNextPaint !== 'undefined') skipOverviewOnNextPaint = true
          paintRemoteSettings()
        }
      }
    }
    for (const button of remoteDeviceListEl.querySelectorAll('[data-remote-manage-envs]')) {
      button.onclick = (event) => {
        event.stopPropagation()
        closeRemoteMenuFor(button)
        void globalThis.openEnvironmentsForConnection?.(button.dataset.remoteManageEnvs)
      }
    }
    for (const button of remoteDeviceListEl.querySelectorAll('[data-remote-manage-sessions]')) {
      button.onclick = (event) => {
        event.stopPropagation()
        closeRemoteMenuFor(button)
        void globalThis.openSessionsForConnection?.(button.dataset.remoteManageSessions)
      }
    }
    for (const button of remoteDeviceListEl.querySelectorAll('[data-remote-edit]')) {
      button.onclick = () => {
        closeRemoteMenuFor(button)
        const connection = connectionById(button.dataset.remoteEdit)
        if (connection) void openConnectionDialog(connection)
      }
    }
    for (const button of remoteDeviceListEl.querySelectorAll('[data-remote-connect]')) {
      button.onclick = (event) => {
        event.stopPropagation()
        void startConnectionPrepare(button.dataset.remoteConnect)
      }
    }
    for (const button of remoteDeviceListEl.querySelectorAll('[data-remote-action]')) {
      button.onclick = async () => {
        const action = button.dataset.remoteAction
        const id = button.dataset.remoteId
        closeRemoteMenuFor(button)
        button.disabled = true
        try {
          await post('/api/connections/remote', { id, action })
          applyState(await getJson('/api/state'))
          if (typeof loadRemoteOverview === 'function') await loadRemoteOverview({ silent: true, force: true })
          if (typeof skipOverviewOnNextPaint !== 'undefined') skipOverviewOnNextPaint = true
          paintRemoteSettings()
        } catch (error) {
          notify(error.message, t('连接'))
        } finally {
          button.disabled = false
        }
      }
    }
    for (const button of remoteDeviceListEl.querySelectorAll('[data-remote-copy-id]')) {
      button.onclick = async () => {
        closeRemoteMenuFor(button)
        try {
          await navigator.clipboard.writeText(button.dataset.remoteCopyId)
          notify(t('设备 ID 已复制'), t('连接'))
        } catch {
          notify(t('复制失败'), t('连接'))
        }
      }
    }
    for (const menu of remoteDeviceListEl.querySelectorAll('.remote-device-menu')) {
      const panel = menu.querySelector('.remote-device-menu-panel')
      if (panel) {
        menu._portalPanel = panel
        panel._originMenu = menu
      }
      menu.addEventListener('toggle', () => {
        const summary = menu.querySelector('summary')
        const activePanel = menu._portalPanel || menu.querySelector('.remote-device-menu-panel')
        if (!activePanel) return
        activePanel.classList.remove('is-positioned')
        delete activePanel.dataset.placement
        if (!menu.open || !summary) {
          restoreRemoteMenuPanel(menu, activePanel)
          return
        }
        for (const other of remoteDeviceListEl.querySelectorAll('.remote-device-menu[open]')) {
          if (other !== menu) other.open = false
        }
        // 卡片 hover 带有 transform（motion.css），会劫持内部 position: fixed 的包含块导致菜单飞到右下角；
        // 展开时将弹层挂载到 document.body，按视口坐标定位，关闭或重绘时归位清理。
        if (typeof portalPopover === 'function') {
          portalPopover(activePanel, summary, {
            origin: menu,
            align: 'right',
            maxWidth: 280,
            margin: 12,
            gap: 6,
          })
        } else {
          if (document.body && activePanel.parentElement !== document.body) {
            document.body.appendChild(activePanel)
          }
          const rect = summary.getBoundingClientRect()
          const width = Math.min(280, window.innerWidth - 24)
          const left = Math.max(12, Math.min(rect.right - width, window.innerWidth - width - 12))
          activePanel.style.width = `${width}px`
          activePanel.style.left = `${left}px`
          activePanel.style.top = '0px'
          const panelHeight = activePanel.offsetHeight || 0
          let top = rect.bottom + 6
          if (top + panelHeight > window.innerHeight - 12) {
            const above = rect.top - panelHeight - 6
            if (above >= 12 || rect.top > window.innerHeight - rect.bottom) {
              top = Math.max(12, above)
              activePanel.dataset.placement = 'top'
            } else {
              top = Math.max(12, window.innerHeight - panelHeight - 12)
            }
          }
          activePanel.style.top = `${top}px`
          activePanel.classList.add('is-positioned')
        }
      })
    }
    for (const details of remoteDeviceListEl.querySelectorAll('[data-remote-logs]')) {
      details.addEventListener('toggle', async () => {
        if (!details.open || details.dataset.loaded) return
        details.dataset.loaded = '1'
        const body = details.querySelector('[data-remote-logs-body]')
        try {
          const data = await getJson(`/api/connections/logs?id=${encodeURIComponent(details.dataset.remoteLogs)}`)
          const logs = Array.isArray(data.logs) ? data.logs : []
          body.textContent = logs.length
            ? logs.map((line) => `${new Date(line.at || Date.now()).toLocaleTimeString('zh-CN', { hour12: false })} [${String(line.level || 'info').toUpperCase()}] ${line.message}`).join('\n')
            : t('还没有日志')
        } catch (error) {
          body.textContent = error.message
        }
      })
    }
    for (const button of remoteDeviceListEl.querySelectorAll('[data-remote-remove]')) {
      button.onclick = async () => {
        const connection = connectionById(button.dataset.remoteRemove)
        if (!connection) return
        closeRemoteMenuFor(button)
        if (!await appConfirm(t('删除连接「{name}」？（不会卸载远端，也不会删除远端文件）', { name: connection.name }), { title: t('删除连接') })) return
        try {
          await post('/api/connections/remove', { id: connection.id })
          applyState(await getJson('/api/state'))
          globalThis.environmentsUi?.syncDevices?.()
          if (typeof loadRemoteOverview === 'function') await loadRemoteOverview({ silent: true, force: true })
          if (typeof skipOverviewOnNextPaint !== 'undefined') skipOverviewOnNextPaint = true
          paintRemoteSettings()
        } catch (error) {
          notify(error.message, t('连接'))
        }
      }
    }

  }

  function openRemoteSettingsPage() {
    closeProjectDevicePanel()
    closeProjectDialog()
    setRemoteTab('devices')
    void loadRemoteOverview({ silent: true, force: true })
    skipOverviewOnNextPaint = true
    paintRemoteSettings()
    void showPane('remote')
  }

  document.getElementById('remoteDeviceAdd')?.addEventListener('click', () => void openConnectionDialog())
  remoteDeviceSearchEl?.addEventListener('input', paintRemoteSettings)
  document.addEventListener('click', (event) => {
    if (event.target.closest?.('.remote-device-menu, .remote-device-menu-panel')) return
    for (const menu of document.querySelectorAll('.remote-device-menu[open]')) {
      menu.open = false
      restoreRemoteMenuPanel(menu, menu._portalPanel)
    }
  })
  window.addEventListener('scroll', (event) => {
    for (const menu of document.querySelectorAll('.remote-device-menu[open]')) {
      if (menu.contains?.(event.target) || menu._portalPanel?.contains?.(event.target)) continue
      menu.open = false
      restoreRemoteMenuPanel(menu, menu._portalPanel)
    }
  }, true)
  window.addEventListener('resize', () => {
    for (const menu of document.querySelectorAll('.remote-device-menu[open]')) {
      menu.open = false
      restoreRemoteMenuPanel(menu, menu._portalPanel)
    }
  })
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return
    for (const menu of document.querySelectorAll('.remote-device-menu[open]')) {
      menu.open = false
      restoreRemoteMenuPanel(menu, menu._portalPanel)
    }
  })

  function openProjectDialog(project = null, options = {}) {
    editingProject = project || null
    const title = project ? '编辑项目' : '创建项目'
    projectDialogTitleEl.textContent = t(title)
    projectDialogTitleEl.dataset.i18n = title
    projectSubmitLabelEl.textContent = t(project ? '保存' : '创建项目')
    projectSubmitLabelEl.dataset.i18n = project ? '保存' : '创建项目'
    projectNameEl.value = project?.name || ''
    projectFolderEl.value = project ? (project.workdir || project.wslWorkdir || project.dshHome || '') : ''
    projectErrorEl.hidden = true
    projectErrorEl.textContent = ''
    const deviceValue = project?.connectionId
      ? `conn:${project.connectionId}`
      : options.connectionId ? `conn:${options.connectionId}` : 'local'
    paintProjectDevices(deviceValue)
    closeProjectDevicePanel()
    showPackDialog(projectDialogEl, projectNameEl)
    projectNameEl.focus()
  }

  function closeProjectDialog() {
    editingProject = null
    closeProjectDevicePanel()
    void forceHidePackDialog(projectDialogEl)
  }

  async function createProject() {
    projectErrorEl.hidden = true
    const name = projectNameEl.value.trim()
    if (!name) {
      projectErrorEl.textContent = t('项目名称不能为空。')
      projectErrorEl.hidden = false
      return
    }
    const connection = projectTargetConnection()
    const folder = projectFolderEl.value.trim()
    if (!connection && !folder) {
      projectErrorEl.textContent = t('先选择源文件夹。')
      projectErrorEl.hidden = false
      return
    }
    projectCreateEl.disabled = true
    projectCreateEl.classList.add('loading')
    try {
      const base = {
        name,
        version: editingProject?.version || 'auto',
        profile: editingProject?.profile || 'web',
        port: editingProject?.port || 0,
        updateChannel: editingProject?.updateChannel || 'official',
        ...(editingProject ? { id: editingProject.id } : {}),
      }
      const body = connection
        ? {
          ...base,
          backend: connection.kind, connectionId: connection.id,
          remoteHome: editingProject?.remoteHome || '~/.dsh', workdir: folder,
        }
        : { ...base, dshHome: folder }
      const data = await post('/api/launch-presets', body)
      updateLaunchEntry(data.entry)
      editingProject = null
      void forceHidePackDialog(projectDialogEl)
      // 创建成功仍按独立流程收尾：选择窗和它下面的启动项表单一起收掉，别挂着旧表单。
      if (!profilePickDialogEl.hidden) void forceHidePackDialog(profilePickDialogEl)
      if (!launchDialogEl.hidden) void forceHidePackDialog(launchDialogEl)
      if (typeof closeEnvLaunchConfig === 'function') void closeEnvLaunchConfig()
      render()
    } catch (error) {
      projectErrorEl.textContent = error.message
      projectErrorEl.hidden = false
    } finally {
      projectCreateEl.disabled = false
      projectCreateEl.classList.remove('loading')
    }
  }

  if (projectFormEl) projectFormEl.onsubmit = (event) => { event.preventDefault(); void createProject() }
  projectDeviceEl?.addEventListener('change', () => {
    const value = projectDeviceEl.value
    if (value === ADD_REMOTE_DEVICE) {
      projectDeviceEl.value = projectDevicePicked
      syncUiSelect(projectDeviceEl)
      void openConnectionDialog()
      return
    }
    projectDevicePicked = value
    paintProjectDevices(value)
  })
  document.getElementById('projectFolderBrowse')?.addEventListener('click', async () => {
    const connection = projectTargetConnection()
    if (connection?.kind === 'ssh') {
      projectFolderHintEl.textContent = t('SSH 远端目录请直接填路径（例如 /root/projects/demo）。')
      projectFolderEl.focus()
      return
    }
    if (connection) {
      const picked = await pickWslDirectory(connection.wslDistro, projectFolderEl.value || '~/.dsh', connection.wslUser || '')
      if (picked.path) projectFolderEl.value = picked.path
      else if (picked.error) projectFolderHintEl.textContent = picked.error
      return
    }
    const picked = await pickDirectoryPath(projectFolderEl.value)
    if (!picked.canceled && picked.path) projectFolderEl.value = picked.path
    else if (picked.error) projectFolderHintEl.textContent = picked.error
  })
  document.getElementById('projectDialogClose')?.addEventListener('click', closeProjectDialog)
  document.getElementById('projectCancel')?.addEventListener('click', closeProjectDialog)
  projectDialogEl?.addEventListener('click', (event) => { if (event.target === projectDialogEl) closeProjectDialog() })
  trapPackDialog(projectDialogEl, closeProjectDialog)
  document.getElementById('pickerCreateProject').onclick = () => {
    // 创建项目从选择窗里弹出：选择窗留在下面当父层，取消/关闭后回到它，而不是直接掉回主页。
    openProjectDialog()
  }

  /** 折叠后的可见版本：只列最近 RECENT_REMOTE_LIMIT 个，其余进「更多版本」。 */

  Object.assign(globalThis, {
    openConnectionDialog,
    startConnectionPrepare,
    handlePrepareUpdate,
    loadRemoteOverview,
    getRemoteOverviewEntry,
    projectDeviceRuntime,
    projectDeviceLabel,
    projectDevicePath,
    projectDeviceStatusMark,
    paintProjectDevices,
    closeProjectDevicePanel,
    paintRemoteSettings,
    openRemoteSettingsPage,
    openProjectDialog,
  })
})()
