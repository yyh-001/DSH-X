// 版本管理弹窗、插件兼容性检查与启动项编辑器（从 index.html 拆出，收进 IIFE）
(() => {
  let versionManageReturnToEditor = false
  let versionManageOrigin = null
  let versionManageRevision = 0
  let versionManageMarkup = ''
  // 版本目录大小：打开版本管理时按需向服务端要（服务端有缓存），不跟着状态推送反复扫盘
  let versionSizes = null
  let versionSizesTotal = 0
  // M2：/api/versions/sizes 的 details[ver] = { installer, shared, logicalBytes, exclusiveBytes, sharedBytes }；
  // 旧服务没有这个字段时保持 null，弹窗按原先逻辑显示（不因为有新代码就改变旧行为）
  let versionSizeDetails = null
  let versionSizesLoading = false
  let versionInstallOptions = ''

  // 和本机启动项编辑弹窗同一套「常规 / 高级」tab：只切显示哪一块字段，保存仍读同一份表单。
  const launchFieldTabsEl = document.getElementById('launchFieldTabs')
  const launchFieldTabButtons = launchFieldTabsEl?.querySelectorAll?.('[data-launch-tab]') || []
  const launchBasicFieldsEl = document.getElementById('launchBasicFields')
  const launchAdvancedFieldsEl = document.getElementById('launchAdvancedFields')
  let launchFieldTab = 'basic'
  function paintLaunchFieldTab() {
    if (!launchFieldTabsEl) return
    if (launchFieldTabsEl.dataset) launchFieldTabsEl.dataset.active = launchFieldTab
    for (const tab of launchFieldTabButtons) tab.setAttribute('aria-selected', String(tab.dataset.launchTab === launchFieldTab))
    // 两块面板叠在同一格：非当前 tab 只用 visibility 隐藏仍占位，切 tab 时弹窗高度保持稳定。
    if (launchBasicFieldsEl) {
      launchBasicFieldsEl.classList?.toggle?.('is-inactive', launchFieldTab !== 'basic')
      launchBasicFieldsEl.setAttribute?.('aria-hidden', String(launchFieldTab !== 'basic'))
    }
    if (launchAdvancedFieldsEl) {
      launchAdvancedFieldsEl.classList?.toggle?.('is-inactive', launchFieldTab !== 'advanced')
      launchAdvancedFieldsEl.setAttribute?.('aria-hidden', String(launchFieldTab !== 'advanced'))
    }
  }
  for (const tab of launchFieldTabButtons) {
    tab.onclick = () => {
      launchFieldTab = tab.dataset.launchTab === 'advanced' ? 'advanced' : 'basic'
      paintLaunchFieldTab()
    }
  }

  function versionTargetIsRemote() {
    if (typeof launchBackendIsRemote !== 'function') return false
    if (typeof launchDialogEl === 'undefined' || !launchDialogEl) return false
    return launchBackendIsRemote() === true && launchDialogEl.hidden !== true
  }

  /** 旧名字保留：页面里原有的「WSL 作用域」判断现在统一指远端（WSL / SSH）。 */
  function versionTargetIsWsl() {
    return versionTargetIsRemote()
  }

  /** 草稿里当前远端目录的合成键；还没选连接/发行版时为空。 */
  function draftRemoteHomeKey() {
    const connection = connectionById(launchConnectionIdEl?.value || '')
    if (connection) {
      return connectionHomeKey(connection, launchRemoteHomeEl?.value.trim() || launchWslHomeEl.value.trim() || '~/.dsh')
    }
    const distro = draftWslDistroValue()
    if (!distro) return ''
    return wslHomeKeyOf(distro, draftWslHomeValue() || '~/.dsh')
  }

  function draftWslHomeKey() {
    return draftRemoteHomeKey()
  }

  function versionScopeOptions() {
    if (!versionTargetIsRemote()) return {}
    // 新建项还没有启动项 ID：直接按草稿的连接/目录定位远端 core，别再落回本机作用域。
    const home = draftRemoteHomeKey()
    const user = launchBackendIsWsl() ? draftWslUserValue() : ''
    if (home) return { home, launchId: '', ...(user ? { wslUser: user } : {}) }
    const id = typeof editingLaunchId === 'string' ? editingLaunchId : ''
    return id ? { launchId: id } : {}
  }

  async function loadVersionScopeState() {
    if (!versionTargetIsRemote()) {
      versionScopeState = null
      return null
    }
    try {
      versionScopeState = await getJson('/api/state', versionScopeOptions())
    } catch {
      versionScopeState = null
    }
    return versionScopeState
  }

  let versionManageUnderlayEl = null
  function openVersionManager() {
    if (!versionManageDialogEl.hidden && !versionManageDialogEl.dataset.dialogClosing) return
    ++versionManageRevision
    versionManageOrigin = document.activeElement
    versionManageUnderlayEl = !launchDialogEl.hidden
      ? launchDialogEl
      : (!launchPluginsDialogEl.hidden ? launchPluginsDialogEl : null)
    versionManageReturnToEditor = Boolean(versionManageUnderlayEl)
    closeVersionPanel()
    closeUiSelect()
    if (versionManageUnderlayEl === launchDialogEl) launchFormEl.inert = true
    else if (versionManageUnderlayEl === launchPluginsDialogEl) launchPluginsCardEl.inert = true
    versionManageUnderlayEl?.classList.add('is-underlay')
    versionManageDialogEl.classList.toggle('is-child-dialog', versionManageReturnToEditor)
    paintVersionManager()
    if (versionTargetIsWsl()) {
      versionScopeState = null
      void loadVersionScopeState().then(() => {
        if (!versionManageDialogEl.hidden) {
          paintVersionManager()
          render()
        }
      })
    }
    void loadVersionSizes()
    showDialog(versionManageDialogEl)
    document.getElementById('versionManageClose').focus()
    // 打开就顺手静默刷新一次远程列表（服务端 60 秒内走缓存，不会每次都打网络）：
    // 新版本在版本管理里就能看到，不用等到下次重启。
    void checkVersions({ force: false, quiet: true })
  }

  async function closeVersionManager() {
    if (versionManageDialogEl.hidden || versionManageDialogEl.dataset.dialogClosing) return
    const revision = ++versionManageRevision
    closeUiSelect()
    const underlay = versionManageUnderlayEl
    if (underlay) underlay.classList.remove('is-underlay')
    if (!(await hideDialog(versionManageDialogEl)) || revision !== versionManageRevision) return
    versionManageDialogEl.classList.remove('is-child-dialog')
    if (underlay === launchDialogEl) launchFormEl.inert = false
    else if (underlay === launchPluginsDialogEl) {
      launchPluginsCardEl.inert = false
      void environmentState.reload?.()
    } else void environmentState.reload?.()
    versionManageUnderlayEl = null
    versionManageReturnToEditor = false
    const origin = versionManageOrigin
    versionManageOrigin = null
    if (origin?.isConnected) origin.focus({ preventScroll: true })
    else launchAddEl.focus()
  }

  /**
   * 「检测版本」的状态：busy 时按钮转圈；message/error 画在提示行里。
   * 页面只在打开时读一次 /api/remote，不点这个长开着的标签页永远看不到新版本。
   */
  // 检测结果除了给弹窗的那句提示，还留着结构化字段：版本页要画「有新版本 / 已是最新 + 上次检测时间」，
  // 不再为了一个百分比条再发一回 /api/versions/check。
  let versionCheck = { busy: false, message: '', error: '', checkedAt: '', update: false, updateLatest: '', latest: '', current: '', channel: '' }
  // 打开弹窗的静默刷新和按钮的强制检测可能先后脚发出：只认最后发起那一次的结果，
  // 避免先发的旧结果把强制刷新拉回来的新版本又盖回去。
  let versionCheckSeq = 0

  /** 安装状态改变后，旧请求的版本结论已经过期，连同启动器检查一起作废。 */
  function resetVersionCheck() {
    ++versionCheckSeq
    versionCheck = { busy: false, message: '', error: '', checkedAt: '', update: false, updateLatest: '', latest: '', current: '', channel: '' }
  }

  /** 检测结果说人话：新版本 / 已是最新 / 还没装过，外加启动器自己有没有新版。 */
  function describeVersionCheck(data) {
    const latest = String(data?.updateLatest ?? data?.latest ?? '')
    const current = String(data?.current || '')
    const parts = []
    if (!latest) parts.push(t('没读到远程版本，检查网络或下载源后重试。'))
    else if (!current) parts.push(t('当前版本类型尚未安装，最新版本是 {version}。', { version: latest }))
    else if (data.update) parts.push(t('发现新版本 {version}（本机最新已装 {current}），可在上方选择安装。', { version: latest, current }))
    // 拿本机版本说「已是最新」：镜像源可能比官方慢一拍，远程列表里的 latest 反而更旧
    else parts.push(t('已是最新版本（{version}）。', { version: current }))
    if (data?.self?.update && data.self.latest) {
      parts.push(t('启动器也有新版本 {version}，可在首页更新。', { version: data.self.latest }))
    }
    return parts.join(' ')
  }

  /**
   * 问服务端要一次最新版本列表（force 时绕过服务端缓存），并同步本地的 remote 与首页
   * 的启动器更新按钮。quiet=true 是打开版本管理时的静默刷新：不装作在检测，也不写
   * 「已是最新」这种每次都出现的废话，只有真发现新版本才留一句话。
   */
  async function checkVersions({ force = true, quiet = false } = {}) {
    // 强制检测正在跑时让静默刷新让路：按钮那次的反馈和结果更完整
    if (quiet && versionCheck.busy) return
    const seq = ++versionCheckSeq
    if (!quiet) {
      versionCheck = { busy: true, message: '', error: '' }
      paintVersionManager()
    }
    try {
      const data = await getJson(`/api/versions/check${force ? '?refresh=1' : ''}`)
      if (seq !== versionCheckSeq) return
      // 新列表直接换给 remote：安装下拉、「最新」标记和首页启动项的「新版本」提示一起跟上
      remote = { ...remote, tags: data.tags || {}, versions: data.versions || [], latest: data.latest || '' }
      const quietMessage = quiet && !data.update && !data.self?.update ? '' : describeVersionCheck(data)
      versionCheck = {
        busy: false,
        message: quietMessage,
        error: '',
        checkedAt: String(data.checkedAt || ''),
        update: data.update === true,
        updateLatest: String(data.updateLatest || data.latest || ''),
        latest: String(data.latest || ''),
        current: String(data.current || ''),
        channel: String(data.channel || ''),
      }
      // 启动器那侧查不到时不要抹掉首页已有的更新按钮，只在拿到版本号时同步
      if (data.self && data.self.latest) applySelfUpdate(data.self)
      // 启动器检查单独返回：GitHub 的超时不能锁住 dsh 安装；静默打开只用服务端已有缓存。
      if (!quiet) void getJson('/api/self?refresh=1').then((self) => {
        if (seq !== versionCheckSeq || !self?.latest) return
        applySelfUpdate(self)
        versionCheck.message = describeVersionCheck({ ...data, self })
        render()
      }).catch(() => {})
    } catch (error) {
      if (seq !== versionCheckSeq) return
      // 检测失败保留上一次成功的时间/版本结论，只把错误（主动检测时）或转圈状态改掉。
      versionCheck = { ...versionCheck, busy: false, message: '', error: quiet ? '' : t('检测版本失败：{message}', { message: error.message }) }
    }
    render()
  }

  /**
   * options 只给版本页这种调用方挂 UI 反馈用（onStart/onError）；不传时行为与原先弹窗完全一致。
   * 返回值表示这次动作是否真的完成，调用方据此决定要不要刷新自己的列表。
   */
  async function manualInstallVersion(version, options = {}) {
    if (!version || action || state.installing || installedList().includes(version)) return false
    // 手动安装只增添运行时，不停实例、不启动页面，也不改启动项版本或编辑器草稿。
    action = 'install'
    globalThis.__versionActionTarget = version
    // 安装开始后「发现新版本」那行就过期了：进度优先，别两者叠着显示
    resetVersionCheck()
    if (typeof options.onStart === 'function') options.onStart()
    render()
    try {
      await post('/api/install', { version }, versionScopeOptions())
      if (versionTargetIsWsl()) {
        await loadVersionScopeState()
        render()
        if (!versionManageDialogEl.hidden) paintVersionManager()
      } else {
        applyState(await getJson('/api/state'))
        void loadVersionSizes()
      }
      return true
    } catch (error) {
      if (typeof options.onError === 'function') options.onError(error)
      else notify(error.message)
      return false
    }
    finally { action = ''; globalThis.__versionActionTarget = ''; render() }
  }

  async function optimizeVersion(version, options = {}) {
    if (!version || action || state.installing || runningInfo(version)) return false
    action = 'optimize'
    globalThis.__versionActionTarget = version
    resetVersionCheck()
    if (typeof options.onStart === 'function') options.onStart()
    render()
    try {
      await post('/api/versions/optimize', { version }, versionScopeOptions())
      if (versionTargetIsWsl()) {
        await loadVersionScopeState()
        render()
        if (!versionManageDialogEl.hidden) paintVersionManager()
      } else {
        applyState(await getJson('/api/state'))
        void loadVersionSizes()
      }
      if (options.toast !== false) notify(t('依赖优化完成'), t('优化依赖'))
      return true
    } catch (error) {
      if (typeof options.onError === 'function') options.onError(error)
      else notify(error.message)
      return false
    }
    finally { action = ''; globalThis.__versionActionTarget = ''; render() }
  }

  /**
   * 把已安装的 npm 版本重新安装到 pnpm 共享存储（需要联网下载依赖）。
   * 与 optimizeVersion 同样挂 UI 反馈：版本页的「转为共享存储」按钮调这个动作。
   */
  async function shareVersion(version, options = {}) {
    if (!version || action || state.installing || runningInfo(version)) return false
    action = 'share'
    globalThis.__versionActionTarget = version
    resetVersionCheck()
    if (typeof options.onStart === 'function') options.onStart()
    render()
    try {
      await post('/api/versions/share', { version }, versionScopeOptions())
      if (versionTargetIsWsl()) {
        await loadVersionScopeState()
        render()
        if (!versionManageDialogEl.hidden) paintVersionManager()
      } else {
        applyState(await getJson('/api/state'))
        void loadVersionSizes()
      }
      return true
    } catch (error) {
      if (typeof options.onError === 'function') options.onError(error)
      else notify(error.message)
      return false
    }
    finally { action = ''; globalThis.__versionActionTarget = ''; render() }
  }

  /** 目录大小的显示单位：B / KB / MB / GB。 */
  function formatBytes(bytes) {
    const value = Number(bytes) || 0
    if (value < 1024) return `${value} B`
    if (value < 1024 * 1024) return `${Math.round(value / 1024)} KB`
    if (value < 1024 * 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB`
    return `${(value / (1024 * 1024 * 1024)).toFixed(2)} GB`
  }

  /** 打开版本管理时算一次每个版本的磁盘占用；服务端有 5 分钟缓存。 */
  async function loadVersionSizes() {
    if (typeof versionManageDialogEl === 'undefined' || versionSizesLoading) return
    versionSizesLoading = true
    if (!versionManageDialogEl.hidden) paintVersionManager()
    try {
      const data = await getJson('/api/versions/sizes', versionScopeOptions())
      versionSizes = data?.versions && typeof data.versions === 'object' ? data.versions : null
      versionSizesTotal = Number(data?.total) || 0
      versionSizeDetails = data?.details && typeof data.details === 'object' ? data.details : null
    } catch { /* 算不出来不影响版本管理 */ }
    finally {
      versionSizesLoading = false
      if (!versionManageDialogEl.hidden) paintVersionManager()
    }
  }

  function paintVersionManager() {
    const installed = [...installedList()].sort((a, b) => compareVersion(b, a))
    const totalEl = document.getElementById('versionManageTotal')
    if (totalEl) {
      totalEl.textContent = versionSizesLoading && !versionSizes
        ? t('正在计算占用…')
        : versionSizesTotal ? t('共 {size}', { size: formatBytes(versionSizesTotal) }) : ''
    }
    const latest = latestRemoteVersion()
    const available = [...new Set([latest, ...allVersionList()])].filter((version) => version && !installed.includes(version))
      .sort((a, b) => compareVersion(b, a))
    const previous = versionInstallSelectEl.value
    const options = available.map((version) => `<option value="${escapeHtml(version)}">${escapeHtml(version)}${version === latest ? ` · ${escapeHtml(t('最新'))}` : ''}</option>`).join('')
      || `<option value="">${escapeHtml(t('没有可安装的版本'))}</option>`
    if (versionInstallOptions !== options) {
      versionInstallOptions = options
      versionInstallSelectEl.innerHTML = options
      versionInstallSelectEl.value = available.includes(previous) ? previous : (available.includes(latest) ? latest : available[0] || '')
    }
    const checkButton = document.getElementById('versionManageCheck')
    // 检测期间也锁住安装：列表可能正在换，同时点会装到旧列表里的版本
    const scopeLoading = versionTargetIsWsl() && !versionScopeState
    const busy = Boolean(action) || Boolean(state.installing) || versionCheck.busy || scopeLoading
    const activeVersion = typeof globalThis.__versionActionTarget === 'string' ? globalThis.__versionActionTarget : ''
    const uninstalling = action === 'uninstall'
    const optimizing = action === 'optimize' || installProgress?.phase === 'optimize'
    const installing = Boolean(state.installing) || action === 'install' || action === 'update' || optimizing
    const progressBusy = installing || uninstalling
    versionInstallSelectEl.disabled = busy || !available.length
    const installButton = document.getElementById('versionManageInstall')
    installButton.disabled = busy || !versionInstallSelectEl.value
    installButton.classList?.toggle('loading', action === 'install')
    installButton.setAttribute?.('aria-busy', action === 'install' ? 'true' : 'false')
    checkButton.disabled = busy
    checkButton.classList.toggle('loading', versionCheck.busy)
    checkButton.setAttribute('aria-busy', versionCheck.busy ? 'true' : 'false')
    syncUiSelect(versionInstallSelectEl)
    // 检测结果排在最后：安装 / 卸载 / 优化进行中时，进度比「刚检测到什么」更重要
    const checkNote = versionCheck.error || versionCheck.message
    const hintEl = document.getElementById('versionManageHint')
    hintEl.textContent = scopeLoading ? t('正在读取远端版本…')
      : versionCheck.busy ? t('正在检测版本…')
      : optimizing ? (activeVersion ? t('正在优化 {version} 的依赖…', { version: activeVersion }) : t('正在优化依赖…'))
      : installing ? progressHint(t('正在安装'))
      : uninstalling ? (activeVersion ? t('正在卸载 {version}…', { version: activeVersion }) : t('正在卸载…'))
      : checkNote || (!available.length && !versionNames(remote.versions).length ? t('读不到远程版本。') : '')
    hintEl.classList?.toggle('is-busy', scopeLoading || versionCheck.busy || progressBusy)
    hintEl.classList?.toggle('is-uninstall', uninstalling)
    const progressEl = document.getElementById('versionManageProgress')
    progressEl?.classList?.toggle('is-uninstall', uninstalling)
    // 卸载没有下载百分比，传 null 强制进入平滑不定进度滑动条，避免沿用上次安装的残留百分比
    paintProgress(progressEl, document.getElementById('versionManageProgressBar'), uninstalling ? null : installProgress, progressBusy)
    const list = document.getElementById('versionManageList')
    // 单测会切片这段代码在缺少 versionSizeDetails 的 vm 里跑：typeof 保护让旧测试不抛 ReferenceError
    const sizeDetails = typeof versionSizeDetails === 'object' && versionSizeDetails ? versionSizeDetails : null
    const markup = installed.map((version) => {
      const live = (state.instances || []).find((item) => item.version === version && ['running', 'starting', 'stopping'].includes(item.status)) || runningInfo(version)
      const status = live ? live.status === 'starting' ? t('启动中') : live.status === 'stopping' ? t('停止中')
        : t('正在运行 · {profile}', { profile: live.profile || t('运行中') }) : t('未运行')
      const isRemoving = uninstalling && activeVersion === version
      const isOptimizing = optimizing && activeVersion === version
      const label = t('卸载版本')
      const optimize = t('优化依赖')
      const size = versionSizes?.[version] ? formatBytes(versionSizes[version]) : ''
      // pnpm 共享存储版本顶层 node_modules 是符号链接，npm dedupe 会破坏 .pnpm 布局与硬链接：禁用「优化依赖」并说明原因
      const detail = sizeDetails?.[version] || null
      const sharedStorage = detail?.installer === 'pnpm' || detail?.shared === true
      const rowStatus = isRemoving ? t('正在卸载…') : isOptimizing ? t('正在优化依赖…') : (live ? status : '')
      const rowStatusClass = isRemoving ? 'version-manage-status is-danger' : isOptimizing ? 'version-manage-status is-accent' : ''
      const rowClass = `version-manage-row${isRemoving ? ' is-uninstalling' : ''}${isOptimizing ? ' is-optimizing' : ''}`
      const optimizeClass = `ghost version-optimize${isOptimizing ? ' loading' : ''}`
      const removeClass = `ghost icon-btn version-remove${isRemoving ? ' loading' : ''}`
      const optimizeTitle = sharedStorage ? t('共享存储版本无需优化依赖') : t('整理重复依赖，减少内存和磁盘占用')
      return `<div class="${rowClass}" role="listitem"><div class="version-manage-info"><strong>${escapeHtml(version)}</strong>${size ? `<span class="version-manage-size">${escapeHtml(size)}</span>` : ''}${rowStatus ? `<span${rowStatusClass ? ` class="${rowStatusClass}"` : ''} title="${escapeHtml(rowStatus)}">${escapeHtml(rowStatus)}</span>` : ''}</div><button class="${optimizeClass}" type="button" data-optimize-version="${escapeHtml(version)}" title="${escapeHtml(optimizeTitle)}" aria-busy="${isOptimizing ? 'true' : 'false'}" ${busy || live || sharedStorage ? 'disabled' : ''}><span class="spin" aria-hidden="true"></span><span>${escapeHtml(optimize)}</span></button><button class="${removeClass}" type="button" data-remove-version="${escapeHtml(version)}" title="${escapeHtml(label)}" aria-label="${escapeHtml(label)}" aria-busy="${isRemoving ? 'true' : 'false'}" ${busy || live ? 'disabled' : ''}><span class="spin" aria-hidden="true"></span><svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-trash-2"/></svg></button></div>`
    }).join('') || `<p class="hint version-manage-empty">${escapeHtml(t('尚未安装任何版本'))}</p>`
    // 状态推送和安装进度频繁变化，保留相同的行以免键盘焦点被重建打断。
    if (versionManageMarkup !== markup) {
      versionManageMarkup = markup
      list.innerHTML = markup
      list.querySelectorAll('[data-remove-version]').forEach((button) => {
        button.onclick = () => { void uninstallVersion(button.dataset.removeVersion) }
      })
      list.querySelectorAll('[data-optimize-version]').forEach((button) => {
        button.onclick = () => { void optimizeVersion(button.dataset.optimizeVersion) }
      })
    }
  }

  manageVersionsEl.onclick = openVersionManager
  document.getElementById('versionManageClose').onclick = closeVersionManager
  document.getElementById('versionManageCheck').onclick = () => { void checkVersions({ force: true }) }
  document.getElementById('versionInstallForm').onsubmit = (event) => {
    event.preventDefault()
    void manualInstallVersion(versionInstallSelectEl.value)
  }
  versionInstallSelectEl.onchange = paintVersionManager
  versionManageDialogEl.onclick = (event) => { if (event.target === versionManageDialogEl) void closeVersionManager() }
  versionManageDialogEl.onkeydown = (event) => {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); void closeVersionManager(); return }
    if (event.key !== 'Tab') return
    const controls = [...versionManageDialogEl.querySelectorAll('button')].filter((el) => !el.disabled && el.getClientRects().length)
    const first = controls[0], last = controls.at(-1)
    if (document.activeElement === launchFormEl || !launchFormEl.contains(document.activeElement)) { event.preventDefault(); (event.shiftKey ? last : first)?.focus() }
    else if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus() }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus() }
  }

  const compatibilityCheckEl = document.getElementById('launchCheckCompatibility')
  const compatibilityEl = document.getElementById('launchCompatibility')
  const compatibilityStatusEl = document.getElementById('launchCompatibilityStatus')
  const compatibilityIssuesEl = document.getElementById('launchCompatibilityIssues')
  const compatibilityAgentEl = document.getElementById('launchCompatibilityAgent')
  const compatibilityPromptEl = document.getElementById('launchCompatibilityPrompt')
  const compatibilityCopyEl = document.getElementById('launchCopyCompatibilityPrompt')
  const launchCompatibility = { request: 0, key: '', busy: false }

  function compatibilityTarget() {
    // Staging 的启动项已经没有 workdir 字段，目录只来自「dsh 用户目录」这一栏。
    // WSL 的目录是合成键，远端 core 靠它定位发行版里的实际 HOME。
    const home = versionTargetIsWsl() ? draftWslHomeKey() : (launchDshHomeEl.value.trim() || state.dshHome)
    // 自动版本也必须按草稿目录解析；全局目录正在运行的旧版不代表这个启动项会启动的版本。
    const version = versionValue === 'auto' ? recommendedVersion(launchProfile, home, draftLaunchChannel()) : selected()
    return { version, profile: launchProfile, home }
  }

  function compatibilityKey(target) {
    return JSON.stringify([launchDialogRevision, versionValue, draftLaunchChannel(), target])
  }

  function resetLaunchCompatibility() {
    ++launchCompatibility.request
    launchCompatibility.key = ''
    launchCompatibility.busy = false
    compatibilityEl.hidden = true
    compatibilityIssuesEl.replaceChildren()
    compatibilityIssuesEl.hidden = true
    compatibilityAgentEl.hidden = true
    compatibilityPromptEl.value = ''
    compatibilityCheckEl.disabled = false
    compatibilityCheckEl.setAttribute('aria-busy', 'false')
    compatibilityCopyEl.textContent = t('复制提示词')
  }

  function syncLaunchCompatibility() {
    if (launchCompatibility.key && launchCompatibility.key !== compatibilityKey(compatibilityTarget())) resetLaunchCompatibility()
    compatibilityCheckEl.disabled = launchCompatibility.busy || !selected() || !launchProfile
  }

  function formatCompatibilityPlugin(plugin) {
    const requirements = Object.entries(plugin.requirements).map(([field, range]) => field + ': ' + JSON.stringify(range)).join('; ')
    return plugin.name + ' — ' + t('已安装 {version}；要求 {requirements}', { version: plugin.version, requirements })
  }

  /**
   * 把一次兼容性检查的结果画进「状态一行 + 问题列表」：启动项编辑框和实例页共用一套说法与配色。
   * 返回是否全部兼容（没有不兼容、也没有没查完的）。
   */
  function paintCompatibilityResult(box, statusEl, issuesEl, result, version) {
    const { incompatible, errors } = result
    const complete = !errors.length && !incompatible.length
    box.classList.toggle('is-compatible', complete)
    box.classList.toggle('is-incompatible', !complete)
    statusEl.textContent = t(incompatible.length ? '以下插件与 dsh {version} 不兼容：' : errors.length ? '兼容性检查未完成' : '所有插件均兼容', { version })
    issuesEl.replaceChildren(...[...incompatible.map(formatCompatibilityPlugin), ...errors.map(item => item.name + ': ' + t(item.error))].map((text) => {
      const row = document.createElement('li')
      row.textContent = text
      return row
    }))
    issuesEl.hidden = complete
    return complete
  }

  function buildCompatibilityPrompt(result, target) {
    const wsl = typeof parseWslHomeKey === 'function' ? parseWslHomeKey(target.home) : null
    const homeLabel = wsl ? `WSL · ${wsl.distro} · ${wsl.home}` : target.home
    return [t('请让以下插件兼容 dsh {version}。检查源码和 API，修复兼容性并运行测试；不要只放宽版本要求或绕过检查。', { version: target.version }),
      t('目标目录：{home}；配置：{profile}', { home: homeLabel, profile: target.profile }),
      ...result.incompatible.map(plugin => '- ' + formatCompatibilityPlugin(plugin))].join('\n')
  }

  async function checkLaunchCompatibility() {
    if (launchCompatibility.busy) return
    resetLaunchCompatibility()
    const target = compatibilityTarget()
    if (!target.version || !target.profile) return
    const key = compatibilityKey(target)
    const request = ++launchCompatibility.request
    launchCompatibility.key = key
    launchCompatibility.busy = true
    compatibilityCheckEl.disabled = true
    compatibilityCheckEl.setAttribute('aria-busy', 'true')
    compatibilityEl.hidden = false
    compatibilityEl.classList.remove('is-compatible', 'is-incompatible')
    compatibilityStatusEl.textContent = t('正在检查兼容性…')
    const current = () => request === launchCompatibility.request && key === compatibilityKey(compatibilityTarget()) && !launchDialogEl.hidden && !launchDialogClosing
    try {
      // 草稿可能已改目录，不能沿用已保存的启动项或插件设置页的作用域。
      const scope = { launchId: '', home: target.home }
      if (versionTargetIsWsl()) scope.wslUser = draftWslUserValue()
      const result = await post('/api/plugins/check-compatibility', { version: target.version, profile: target.profile }, scope)
      if (!current()) return
      paintCompatibilityResult(compatibilityEl, compatibilityStatusEl, compatibilityIssuesEl, result, target.version)
      compatibilityAgentEl.hidden = !result.incompatible.length
      if (result.incompatible.length) compatibilityPromptEl.value = buildCompatibilityPrompt(result, target)
    } catch (error) {
      if (!current()) return
      compatibilityEl.classList.add('is-incompatible')
      compatibilityStatusEl.textContent = t('兼容性检查未完成') + ': ' + t(error.message)
    } finally {
      if (request === launchCompatibility.request) {
        launchCompatibility.busy = false
        compatibilityCheckEl.setAttribute('aria-busy', 'false')
        syncLaunchCompatibility()
      }
    }
  }

  async function copyCompatibilityPrompt() {
    const payload = compatibilityPromptEl.value
    if (!payload) return
    try {
      try { await navigator.clipboard.writeText(payload) }
      catch {
        compatibilityPromptEl.focus()
        compatibilityPromptEl.select()
        if (!document.execCommand('copy')) throw new Error(t('复制失败，请手动复制提示词。'))
      }
      compatibilityCopyEl.textContent = t('已复制')
    } catch { compatibilityCopyEl.textContent = t('复制失败，请手动复制提示词。') }
  }

  compatibilityCheckEl.onclick = checkLaunchCompatibility
  compatibilityCopyEl.onclick = copyCompatibilityPrompt
  // 同值来回切换也废弃旧响应，避免检查 A 时改到 B 再改回 A 而误用旧扫描。
  for (const control of [launchDshHomeEl, launchProfileEl, launchUpdateChannelEl]) {
    control.addEventListener('input', resetLaunchCompatibility)
    control.addEventListener('change', resetLaunchCompatibility)
  }

  async function uninstallVersion(version, options = {}) {
    if (!version || action || state.installing || runningInfo(version)) return false
    const system = !isManagedVersion(version)
    const ok = await appConfirm(versionTargetIsWsl()
      ? t('卸载 WSL 里的 {version}？插件和数据会保留。', { version })
      : system
        ? t('卸载 {version}？这是系统里的 DSH，会从本机移除。插件和数据会保留。', { version })
        : t('卸载 {version}？插件和数据会保留。', { version }))
    if (!ok) return false
    action = 'uninstall'
    globalThis.__versionActionTarget = version
    resetVersionCheck()
    if (typeof options.onStart === 'function') options.onStart()
    render()
    try {
      await post('/api/uninstall', { version }, versionScopeOptions())
      if (versionTargetIsWsl()) {
        await loadVersionScopeState()
        render()
        if (!versionManageDialogEl.hidden) paintVersionManager()
      } else {
        applyState(await getJson('/api/state'))
        void loadVersionSizes()
      }
      return true
    }
    catch (error) {
      if (typeof options.onError === 'function') options.onError(error)
      else notify(error.message)
      return false
    }
    finally { action = ''; globalThis.__versionActionTarget = ''; render() }
  }

  function openLaunchEditor(entry) {
    if (action || state.installing) return
    ++launchDialogRevision
    resetLaunchCompatibility()
    ++launchHomeRevision
    launchDialogClosing = false
    launchFormEl.inert = false
    launchFieldTab = 'basic'
    paintLaunchFieldTab()
    editingLaunchId = entry?.id || ''
    launchNameEl.value = entry?.name || ''
    launchIcon = entry?.icon || 'terminal'
    closeLaunchIcons(true)
    document.getElementById('launchIconHint').textContent = ''
    paintLaunchIcons()
    picked = entry?.version || 'auto'
    versionValue = picked
    userPicked = true
    launchProfile = entry?.profile || 'web'
    launchBackend = entry?.backend === 'ssh' ? 'ssh' : entry?.backend === 'wsl' ? 'wsl' : 'local'
    launchConnectionIdEl.value = entry?.connectionId || ''
    launchRemoteHomeEl.value = entry?.remoteHome || entry?.wslHome || ''
    launchWslHomeEl.value = entry?.remoteHome || entry?.wslHome || ''
    launchWslWorkdirEl.value = entry?.workdir || entry?.wslWorkdir || ''
    paintLaunchHomes(entry?.dshHome || '')
    // 引导里上次填的内容不能带进下一次新建（编辑时也藏起来了，清掉免得不小心读旧值）
    launchProfileCustomEl.value = ''
    launchHomeCustomEl.value = ''
    launchHomeProfileEl.value = ''
    // 复制来源也跟着清：新建每次从「还没选」开始，编辑时这块本来就藏着
    launchCopySource = null
    // 复制档代填过的名字也要忘掉，否则下一次打开会把旧名字当成「用户手填的」留着
    launchCopyNameAuto.profile = ''
    launchCopyNameAuto.home = ''
    if (typeof resetLaunchCustomDraft === 'function') resetLaunchCustomDraft()
    if (typeof paintLaunchCopy === 'function') paintLaunchCopy()
    // 第二排 tab 回到「新建 Profile」：新建每次从自己起名开始；编辑时引导块整个藏着，顺手复位
    launchSourceMode = 'name'
    if (typeof paintLaunchSource === 'function') paintLaunchSource()
    // 设备每次新建从本机开始；引导里的用户目录输入也跟着清。
    launchGuideBackend = 'local'
    launchGuideConnectionId = ''
    if (launchGuideWslHomeEl) launchGuideWslHomeEl.value = ''
    // 三档隔离方式已收进这张自定义表单：新建和编辑都直接走它，不再有引导档位。
    setLaunchIsolation('custom', !entry)
    setLaunchBackend(launchBackend, entry)
    launchPortEl.value = entry?.port ? String(entry.port) : ''
    // 启动项代理回填：没设过的老启动项就是「继承全局设置」；manual 才把地址带进来。
    launchProxyModeEl.value = ['system', 'manual', 'off'].includes(entry?.proxyMode) ? entry.proxyMode : 'inherit'
    launchProxyUrlEl.value = entry?.proxyMode === 'manual' ? String(entry.proxyUrl || '') : ''
    paintLaunchProxyUrl()
    if (typeof syncLaunchAutoLaunch === 'function') syncLaunchAutoLaunch(entry?.autoLaunch === true)
    launchUpdateChannelEl.value = String(UPDATE_CHANNELS.indexOf(launchChannel(entry)))
    paintLaunchChannel()
    launchDeleteEl.hidden = !entry || entry.id === DEFAULT_LAUNCH_ID
    document.getElementById('launchDialogTitle').textContent = t(entry ? '编辑启动项' : '添加启动项')
    showDialog(launchDialogEl)
    paintLaunchProfiles()
    if (!launchBackendIsWsl() && entry?.dshHome) void refreshLaunchHomeProfiles()
    render()
    if (launchBackendIsWsl()) void loadVersionScopeState().then(() => { render(); if (!versionManageDialogEl.hidden) paintVersionManager() })
    if (!launchBackendIsWsl()) void loadRecovery(launchProfile)
    // 环境下拉在 environments-page.js 里填（它挂上这个钩子；钩子不在时就是没有环境页）
    globalThis.onLaunchEditorOpen?.(entry || null)
    // 新建默认就是「自动新建实例」：沿用当前数据目录，建议的配置名 / 启动项名都直接填好，
    // 用户什么都不用改，点保存即可。编辑老启动项仍保持原来的现成实例，不改变编辑语义。
    if (!entry && typeof setLaunchProfileMode === 'function') setLaunchProfileMode('new')
    if (typeof paintLaunchEnvironmentPick === 'function') paintLaunchEnvironmentPick()
    // 打开添加/编辑启动项弹窗都不自动聚焦名称输入框；聚焦弹窗容器保留 Esc / Tab 键盘导航
    launchFormEl.focus?.()
  }

  /**
   * 编辑框里换了环境：版本选择换成那个环境的版本（服务端换环境时也按环境的版本存，页面上看到的
   * 和存下来的才一致）。给 environments-page.js 用，它不直接改这里的 picked / versionValue。
   */
  function setLaunchVersion(version, channel) {
    picked = version
    versionValue = version
    launchUpdateChannelEl.value = String(Math.max(0, UPDATE_CHANNELS.indexOf(channel)))
    paintLaunchChannel()
    render()
  }

  /** 编辑框里换了实例：把配置（dsh profile）一并切到实例关联的那份（切回初始项时恢复）。 */
  function setLaunchProfile(profile) {
    if (!profile) return
    launchProfile = profile
    if (launchProfileEl) {
      if (![...launchProfileEl.options].some((opt) => opt.value === profile)) {
        launchProfileEl.insertAdjacentHTML('beforeend', `<option value="${escapeHtml(profile)}">${escapeHtml(profile)}</option>`)
      }
      launchProfileEl.value = profile
      syncUiSelect(launchProfileEl)
    }
    void loadRecovery(launchProfile)
    paintLaunchEnvironmentPick()
    render()
  }

  async function closeLaunchEditor() {
    if (launchSaveEl.disabled || launchDialogEl.hidden || launchDialogClosing) return
    const revision = ++launchDialogRevision
    resetLaunchCompatibility()
    ++launchHomeRevision
    launchDialogClosing = true
    closeVersionPanel()
    closeLaunchGuideDirPanel()
    closeLaunchCopyPanel()
    launchFormEl.inert = true
    const closed = await hideDialog(launchDialogEl)
    // 连续开关时，较早的关闭动画不能把新打开的编辑窗口隐藏。
    if (!closed || revision !== launchDialogRevision) return
    launchDialogClosing = false
    launchFormEl.inert = false
    editingLaunchId = ''
    launchAddEl.focus()
    render()
  }
  launchAddEl.onclick = () => openLaunchEditor()
  // 启动项代理的地址框只在选「手动填写」时露出（同全局设置里那一行的摆法）。
  function paintLaunchProxyUrl() {
    launchProxyUrlEl.hidden = launchProxyModeEl.value !== 'manual'
  }
  launchProxyModeEl.onchange = paintLaunchProxyUrl
  // render 在弹窗开着时会重画开关的档名与说明，也会按新类型重算「自动最新版本」落到的版本
  launchUpdateChannelEl.oninput = render
  document.getElementById('launchDialogClose').onclick = closeLaunchEditor
  launchDialogEl.onclick = (event) => { if (event.target === launchDialogEl) closeLaunchEditor() }
  launchDialogEl.onkeydown = (event) => {
    if (event.key !== 'Tab') return
    const controls = [...launchFormEl.querySelectorAll('button, input, select, textarea, summary')].filter((el) => !el.disabled && el.getClientRects().length)
    const first = controls[0], last = controls.at(-1)
    if (document.activeElement === launchFormEl || !launchFormEl.contains(document.activeElement)) { event.preventDefault(); (event.shiftKey ? last : first)?.focus() }
    else if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus() }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus() }
  }
  launchFormEl.onsubmit = async (event) => {
    event.preventDefault()
    if (launchSaveEl.disabled) return
    launchSaveEl.disabled = true
    try {
      // 远端启动项保存：连接 + 远端目录走新字段；旧 WSL 字段继续带着，服务端兼容。
      const remote = typeof launchBackendIsRemote === 'function' && launchBackendIsRemote()
      if (remote) {
        const guided = !editingLaunchId && launchIsolation !== 'custom'
        const target = guided ? await prepareGuidedLaunch() : null
        if (!guided) {
          const ok = launchConnectionIdEl.value ? await refreshRemoteProfiles(true) : await refreshWslProfiles(true)
          if (!ok) return
        }
        const connectionId = target?.connectionId || launchConnectionIdEl.value || ''
        const remoteHome = target?.remoteHome || target?.wslHome || launchRemoteHomeEl.value.trim() || launchWslHomeEl.value.trim()
        const data = await post('/api/launch-presets', {
          id: editingLaunchId || undefined, name: guided ? target.name : launchNameEl.value, icon: launchIcon,
          version: versionValue || 'auto', profile: guided ? target.profile : launchProfile, port: launchPortEl.value.trim(),
          backend: launchBackendKind(),
          ...(connectionId ? { connectionId } : {}),
          remoteHome,
          workdir: launchWslWorkdirEl.value.trim(),
          // 旧 WSL 启动项/dmigrate 前的兼容字段
          wslDistro: target?.wslDistro || launchWslDistroEl.value,
          wslHome: remoteHome,
          wslWorkdir: launchWslWorkdirEl.value.trim(),
          wslUser: target?.wslUser || launchWslUserEl.value.trim(),
          updateChannel: draftLaunchChannel(),
          autoLaunch: launchAutoLaunchEl.checked,
        })
        updateLaunchEntry(data.entry)
        // closeLaunchEditor 会拒绝在保存按钮仍禁用时关窗；远端分支没有下面本机分支的
        // launchSaveEl.disabled = false，忘了这一步弹窗就会保存成功却一直停在原地。
        launchSaveEl.disabled = false
        await closeLaunchEditor()
        render()
        return
      }
      // 自定义表单里的「自动新建目录 / 自动新建配置 / 继承已有实例」在保存前落成具体的目录与配置名；
      // 用现成配置（或编辑已有启动项）时返回 null，仍走原来的下拉值。
      const autoTarget = !editingLaunchId && typeof prepareCustomLaunchTarget === 'function'
        ? await prepareCustomLaunchTarget()
        : null
      // 手填目录后直接按回车也要先刷新 Profile，不能沿用上一份目录的环境列表。
      if (!autoTarget && !await refreshLaunchHomeProfiles(true)) return
      const data = await post('/api/launch-presets', {
        id: editingLaunchId || undefined, name: launchNameEl.value.trim() || autoTarget?.name || '', icon: launchIcon,
        version: versionValue || 'auto',
        // 环境下拉（由 environments-page.js 填）：换了环境，服务端就用那个环境的版本；
        // 自动新建 / 继承的目标还没有对应实例，不带这个字段，服务端会按新配置自动接回或新建实例。
        ...(!autoTarget && launchFormEl.elements?.launchEnvironment ? { environment: launchFormEl.elements.launchEnvironment.value } : {}),
        profile: autoTarget ? autoTarget.profile : launchProfile,
        port: launchPortEl.value.trim(),
        dshHome: autoTarget ? autoTarget.dshHome : launchDshHomeEl.value.trim(),
        ...(autoTarget?.copyFrom ? { copyFrom: autoTarget.copyFrom } : {}),
        autoLaunch: launchAutoLaunchEl.checked,
        updateChannel: draftLaunchChannel(),
        // 启动项代理：自定义表单里新建 / 编辑都有这行控件，跟着一起提交。
        proxyMode: launchProxyModeEl.value,
        ...(launchProxyModeEl.value === 'manual' ? { proxyUrl: launchProxyUrlEl.value.trim() } : {}),
        // 让服务端保存前补建缺失的 Profile（要复制就先复制）：一次请求就落定，
        // 不会出现「Profile 建了、启动项没存上」。
        ...(autoTarget ? { ensureProfile: true } : {}),
      })
      updateLaunchEntry(data.entry)
      launchSaveEl.disabled = false
      await closeLaunchEditor()
      render()
    } catch (error) { notify(error.message) }
    finally { launchSaveEl.disabled = false; render() }
  }
  launchDeleteEl.onclick = async () => {
    if (!editingLaunchId || editingLaunchId === DEFAULT_LAUNCH_ID) return
    // 删除没有后悔药，弹窗确认一下；版本和数据不动，说清楚打消顾虑。
    const entry = launchEntries().find((item) => item.id === editingLaunchId)
    const ok = await appConfirm(t('删除启动项「{name}」？已装的版本和数据不受影响。', { name: entry?.name || '' }))
    if (!ok) return
    launchDeleteEl.disabled = true
    try {
      const id = editingLaunchId
      await post('/api/launch-presets/remove', { id })
      state.launchPresets = launchEntries().filter((entry) => entry.id !== id)
      await closeLaunchEditor()
      render()
    } catch (error) { notify(error.message) }
    finally { launchDeleteEl.disabled = false; render() }
  }

  Object.assign(globalThis, {
    versionTargetIsRemote,
    versionTargetIsWsl,
    versionScopeOptions,
    loadVersionScopeState,
    checkVersions,
    describeVersionCheck,
    resetVersionCheck,
    manualInstallVersion,
    optimizeVersion,
    shareVersion,
    openVersionManager,
    closeVersionManager,
    formatBytes,
    paintVersionManager,
    compatibilityTarget,
    resetLaunchCompatibility,
    syncLaunchCompatibility,
    paintCompatibilityResult,
    uninstallVersion,
    openLaunchEditor,
    setLaunchVersion,
    setLaunchProfile,
    closeLaunchEditor,
  })
})()
