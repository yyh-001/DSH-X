// 三栏 Profile / 目录选择窗与引导新建启动项提交流程（从 index.html 拆出，收进 IIFE）
(() => {
  // ---- 选 Profile：三栏选择窗（用户目录 / Profile / 插件） ----
  /**
   * 选定的复制来源 { home, profile }，null = 还没选；空 home 表示全局那份（跟「沿用全局目录」一个意思）。
   * 目录名不进状态：切界面语言时按 home 现算，免得存着一句旧语言的「全局目录」。
   */
  /**
   * 选择窗这次拿来干嘛：copy = 给「从已有 Profile 复制」挑来源；form = 给「自定义」档挑 home + Profile。
   * 两边的差别只在标题文案和确认后写到哪，窗里的列表、增删改、插件预览是同一套。
   */
  let pickerMode = 'copy'
  // 「添加目录」弹窗当前是哪个页签：本机目录 / WSL 目录
  let pickHomeKind = 'local'
  // 选择窗的动效状态：换目录的方向（right/left），以及刚新增、要高亮一下的行（home:… / profile:…）
  let pickerListDir = ''
  // 弹窗里的临时选择：目录 + Profile。取消就丢掉，只有「用它」才写回外面
  // 会话隔离要挑的是一个本机目录：这时的三栏选择窗只列本机目录，不混入远端连接。
  let pickerLocalOnly = false
  // 详情栏上一次画的是哪份 Profile：换了才重播淡入
  let pickerDetailName = ''
  // 按目录缓存 { profiles, webProfiles, packs }：切来切去不重复问服务端，增删改只失效那一份
  // 当前选中的是 WSL 发行版时，这里放 /api/wsl 的 inspect（版本、路径、用户目录）。
  let pickerWslInfo = null
  // WSL Profile 的 package.json 摘要（依赖 + 挂载状态）：右栏要像本机一样列出插件。
  let pickerWslProfileInfo = null
  const pickerWslProfileCache = new Map()

  /** 启动项表单里填的 WSL 用户；选择窗在 form 档探测目录时跟着它走。 */
  function pickerWslUser() {
    return draftWslUserValue()
  }

  // 每次读 Profile 摘要都换一个号：在 web 和 acp 之间快速来回点时，先发的请求可能后回来，
  // 只认最后一次发出的那个，不然右栏会列出另一个 Profile 的插件。
  let pickerWslProfileToken = 0
  async function loadPickerWslProfile() {
    const home = pickerHome
    const profile = pickerProfile
    const token = ++pickerWslProfileToken
    const connection = connectionForHomeKey(home)
    const parsed = parseSshHomeKey(home) || parseWslHomeKey(home)
    if (!connection || !parsed || !profile) { pickerWslProfileInfo = null; return }
    const key = `${connection.id}\u0000${parsed.home}\u0000${profile}`
    const cached = pickerWslProfileCache.get(key)
    if (cached) { pickerWslProfileInfo = cached; return }
    pickerWslProfileInfo = null
    let info
    try {
      info = await getJson(`/api/remote/profile?connectionId=${encodeURIComponent(connection.id)}&home=${encodeURIComponent(parsed.home)}&profile=${encodeURIComponent(profile)}`)
      pickerWslProfileCache.set(key, info)
    } catch (error) {
      info = { ok: false, error: error.message }
    }
    // 缓存照样写（下次点回来不用再问），但只有选中的还是这一项时才放进右栏。
    if (token !== pickerWslProfileToken || home !== pickerHome || profile !== pickerProfile) return
    pickerWslProfileInfo = info
  }
  // 每次切目录都会发请求，晚回来的旧响应不能盖掉新目录的列表
  let pickerRevision = 0
  // 增删改进行中：列表里的动作按钮全灰掉，免得连点建出两个
  let pickerBusy = false

  /** 目录的显示名：全局那份叫「全局目录」，其余的优先用登记时起的名字。 */
  function copyHomeName(home) {
    if (!home) return t('全局目录')
    const wsl = typeof parseWslHomeKey === 'function' ? parseWslHomeKey(home) : null
    if (wsl) return t('WSL · {distro}', { distro: wsl.distro })
    return pluginHomeName(home, '') || home
  }

  /** 目录行的默认名字取路径最后一段；本机 / 远程靠图标分，不再在名字里加前缀。 */
  function folderBaseName(path) {
    const trimmed = String(path || '').replace(/[\\/]+$/, '')
    return trimmed.split(/[\\/]/).filter(Boolean).pop() || ''
  }

  /** 选择窗里这一行能不能用：除了能起网页，「继承已有实例」还要求本机配置已经初始化（有 pack 可复制）。 */
  function pickerProfileUsable(row) {
    if (!row?.web) return false
    if (pickerMode !== 'copy') return true
    return Boolean(row.wsl || row.pack)
  }

  /**
   * 切到复制那档的默认来源：全局目录里的 web（没有 web 就挑第一份能起网页的）。
   * 全局目录的 Profile 清单页面早就有了（state.profiles / webProfiles），不用再问服务端。
   */
  function defaultCopySource() {
    if (guideTargetIsRemote()) {
      const profiles = Array.isArray(launchWslProfiles) ? launchWslProfiles : []
      const profile = profiles.includes('web') ? 'web' : (profiles[0] || '')
      return profile ? { home: guideRemoteHomeKey(), profile } : null
    }
    const envs = typeof environmentState !== 'undefined' && Array.isArray(environmentState?.list) ? environmentState.list : null
    if (envs && envs.length) {
      const chosen = envs.find((item) => (item.profileHint || item.targetProfile || item.name) === 'web') || envs[0]
      const profile = chosen?.profileHint || chosen?.targetProfile || chosen?.name || ''
      return profile ? { home: chosen.targetHome || state.dshHome || '', profile, envId: chosen.id } : null
    }
    const web = (Array.isArray(state.webProfiles) && state.webProfiles.length ? state.webProfiles : (state.profiles || [])).map(String)
    const profile = web.includes('web') ? 'web' : (web[0] || '')
    // 来源目录写成真实路径：留空会被服务端当成「当前目标目录」，复制到别的目录时就变成复制目标自己
    return profile ? { home: state.dshHome || '', profile } : null
  }

  /** 复制来源那行按钮：选过就是「实例名 · 路径」，没选过是占位文案。 */
  function paintLaunchCopy() {
    if (!launchCopyPickEl) return
    const { home = '', profile = '', envId } = launchCopySource || {}
    const conn = home ? connectionForHomeKey(home) : null
    const parsed = conn ? (parseSshHomeKey(home) || parseWslHomeKey(home)) : null
    const realPath = conn ? (connectionTarget(conn) || parsed?.home || '~/.dsh') : (home || state.dshHome || '~/.dsh')
    const envs = typeof environmentState !== 'undefined' && Array.isArray(environmentState?.list) ? environmentState.list : []
    const envProfileOf = (item) => item.profileHint || item.targetProfile || item.name
    const envMatch = !conn && profile
      ? ((envId && envs.find((item) => item.id === envId))
        || envs.find((item) => envProfileOf(item) === profile && (!item.targetHome || sameHomePath(item.targetHome, home || state.dshHome || '')))
        || envs.find((item) => envProfileOf(item) === profile)
        || envs.find((item) => item.name === profile))
      : null
    const displayName = envMatch?.name || profile
    const text = launchCopySource
      ? (realPath ? `${displayName} · ${realPath}` : displayName)
      : t('选择一个实例…')
    const iconEl = document.getElementById('launchCopyPickIcon')
    iconEl?.querySelector('use')?.setAttribute('href', conn ? '/icons.svg#lucide-server' : '/icons.svg#lucide-package')
    launchCopyPickEl.classList.toggle('is-placeholder', !launchCopySource)
    launchCopyPickValueEl.textContent = text
    launchCopyPickEl.title = text
    launchCopyPickEl.setAttribute('aria-label', text)
  }
  globalThis.paintLaunchCopyPick = () => {
    paintLaunchCopy()
    if (launchCopyPanelEl && !launchCopyPanelEl.hidden) paintLaunchCopyList()
  }

  /** 「自定义 / 编辑」档的用户目录触发器：只显示用户目录名与路径，悬停看完整文本。 */
  function paintLaunchEnvTrigger() {
    if (!launchEnvPickEl) return
    const remote = launchBackendIsRemote()
    const connection = connectionById(launchConnectionIdEl?.value || '')
    const home = remote ? (launchRemoteHomeEl?.value.trim() || launchWslHomeEl.value.trim()) : launchDshHomeEl.value.trim()
    const real = remote ? (home || '~/.dsh') : (home || state.dshHome || '~/.dsh')
    const name = pluginHomeName(real, '') || folderBaseName(real) || t('本机')
    const autoHome = !remote && launchHomeAutoNew
    const text = autoHome
      ? `${t('自动新建')} · ${home || (typeof suggestIsolatedHome === 'function' ? suggestIsolatedHome() : '') || t('数据目录')}`
      : connection
      ? `${folderBaseName(real) || '.dsh'} · ${connectionTarget(connection)}`
      : remote
        ? t('远端 · {target}', { target: launchWslDistroEl.value || 'WSL' })
        : (real && real !== name ? `${name} · ${real}` : name)
    const iconEl = document.getElementById('launchEnvPickIcon')
    iconEl?.querySelector('use')?.setAttribute('href', remote ? '/icons.svg#lucide-server' : '/icons.svg#lucide-folder')
    launchEnvPickEl.classList.remove('is-placeholder')
    launchEnvPickValueEl.textContent = text
    launchEnvPickEl.title = text
    launchEnvPickEl.setAttribute('aria-label', text)
    if (typeof launchAutoHomeHintEl !== 'undefined' && launchAutoHomeHintEl) launchAutoHomeHintEl.hidden = !autoHome
    paintLaunchEnvironmentPick()
  }

  /** 「自定义 / 编辑」档的「用哪个实例」按钮：和「从已有实例复制」同款，显示「实例名 · 路径」。 */
  function paintLaunchEnvironmentPick() {
    if (typeof launchEnvironmentPickEl === 'undefined' || !launchEnvironmentPickEl || typeof launchEnvironmentPickValueEl === 'undefined' || !launchEnvironmentPickValueEl) return
    const envId = document.getElementById('launchEnvironment')?.value || ''
    const envList = typeof environmentState !== 'undefined' && Array.isArray(environmentState?.list) ? environmentState.list : []
    const remote = typeof launchBackendIsRemote === 'function' && launchBackendIsRemote()
    const conn = remote ? connectionById(launchConnectionIdEl?.value || '') : null
    const formHome = remote
      ? (launchRemoteHomeEl?.value.trim() || launchWslHomeEl?.value.trim() || '~/.dsh')
      : (launchDshHomeEl?.value.trim() || state.dshHome || '~/.dsh')
    const formProfile = typeof launchProfile !== 'undefined' ? launchProfile : ''
    const rawEnv = envId && !remote ? envList.find((item) => item.id === envId) : null
    // 按 id 明确选中的实例就按它显示：以前还要求 targetProfile 跟表单里缓存的 profile 完全一致，
    // 一旦实例改名或旧数据里的 profile 残留成 web，选中项就被丢掉、界面退回显示 web。
    const env = rawEnv || null
    const profile = env ? (env.profileHint || env.targetProfile || env.name || formProfile) : formProfile
    const home = env ? (env.targetHome || state.dshHome || '~/.dsh') : formHome
    const realPath = conn ? (connectionTarget(conn) || home || '~/.dsh') : (home || state.dshHome || '~/.dsh')
    let text = profile ? (realPath ? `${profile} · ${realPath}` : profile) : t('选择一个实例…')
    // 选的是「自动新建 / 继承已有实例」时，别把建议名装成已经存在的现成实例：
    // 触发器先把模式亮出来，目标名字放在后面，下面另有「实例名称」输入框可改。
    const mode = typeof launchProfileMode !== 'undefined' ? launchProfileMode : 'existing'
    if (!remote && mode === 'new') text = `${t('自动新建')} · ${profile}`
    else if (!remote && mode === 'copy') text = `${t('继承已有实例')} · ${profile}`
    if (!remote && env?.dshVersion) {
      const channelKey = env.updateChannel || 'official'
      const channelName = (typeof UPDATE_CHANNEL_NAMES === 'object' && UPDATE_CHANNEL_NAMES?.[channelKey])
        || (channelKey === 'alpha' ? 'Alpha' : channelKey === 'rc' ? 'RC' : '正式版')
      const versionText = env.dshVersion === 'auto'
        ? t('自动（{channel}）', { channel: t(channelName) })
        : String(env.dshVersion)
      text = `${env.name || env.profileHint || env.targetProfile || profile || t('选择一个实例…')} · ${versionText}`
    }
    const iconEl = document.getElementById('launchEnvironmentPickIcon')
    iconEl?.querySelector('use')?.setAttribute('href', conn || remote ? '/icons.svg#lucide-server' : '/icons.svg#lucide-package')
    launchEnvironmentPickEl.classList.toggle('is-placeholder', !profile)
    launchEnvironmentPickValueEl.textContent = text
    launchEnvironmentPickEl.title = text
    launchEnvironmentPickEl.setAttribute('aria-label', text)
  }
  globalThis.paintLaunchEnvironmentPick = paintLaunchEnvironmentPick

  /**
   * 左栏的目录：全局那份排第一（空值），后面是登记过的目录，每行带重命名/移除。
   * 名字那行优先用登记时起的名字，路径那行只在两者不同时给，免得同一个值写两遍。
   */
  function paintPickerHomes() {
    const folder = '<svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-folder"/></svg>'
    const server = '<svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-server"/></svg>'
    const openFolder = '<svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-external-link"/></svg>'
    const pencil = '<svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-pencil"/></svg>'
    const trash = '<svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-trash-2"/></svg>'
    const globalHome = state.dshHome || ''
    const localRows = [{
      home: '',
      name: pluginHomeName(globalHome, '') || folderBaseName(globalHome) || t('本机'),
      path: globalHome || '~/.dsh',
    }]
    for (const [home] of homeOptions(pickerHome)) {
      localRows.push({
        home,
        name: pluginHomeName(home, '') || folderBaseName(home) || home,
        path: home,
      })
    }
    // 连接是另一类「用户目录」：挑目录与配置/复制来源时都能直接选已保存的 WSL / SSH 主机。
    const remoteRows = []
    if (!pickerLocalOnly) for (const connection of connectionsList()) remoteRows.push({
      home: connectionHomeKey(connection, '~/.dsh'),
      name: folderBaseName('~/.dsh') || connection.name,
      path: connectionTarget(connection),
      remote: true,
      online: connectionRuntime[connection.id]?.status === 'online',
      wsl: connection.kind === 'wsl',
      ssh: connection.kind === 'ssh',
      connection,
    })
    const disabled = pickerBusy ? 'disabled' : ''
    const highlightHome = pickerNewRow.startsWith('home:') ? pickerNewRow.slice('home:'.length) : ''
    const renderRow = (row) => {
      const selected = row.home === pickerHome
      const sub = row.path && row.path !== row.name ? `<span class="profile-pick-sub">${escapeHtml(row.path)}</span>` : ''
      // 打开目录只给本机/WSL：SSH 远端目录没法在 Windows 资源管理器里打开；连接本身的删除在「连接」页。
      const canOpen = !row.ssh
      const open = canOpen ? `<button class="icon-btn profile-pick-action" type="button" data-home-open="${escapeHtml(row.home)}" title="${escapeHtml(t('在文件夹里打开'))}" aria-label="${escapeHtml(t('在文件夹里打开'))}" ${disabled}>${openFolder}</button>` : ''
      const edit = row.home && !row.remote
        ? `<button class="icon-btn profile-pick-action" type="button" data-home-rename="${escapeHtml(row.home)}" title="${escapeHtml(t('重命名目录'))}" aria-label="${escapeHtml(t('重命名目录'))}" ${disabled}>${pencil}</button><button class="icon-btn profile-pick-action danger" type="button" data-home-remove="${escapeHtml(row.home)}" title="${escapeHtml(t('移除目录'))}" aria-label="${escapeHtml(t('移除目录'))}" ${disabled}>${trash}</button>`
        : ''
      const manage = row.connection
        ? `<button class="icon-btn profile-pick-action" type="button" data-project-edit="${escapeHtml(row.connection.id)}" title="${escapeHtml(t('编辑项目'))}" aria-label="${escapeHtml(t('编辑项目'))}" ${disabled}>${pencil}</button>`
        : ''
      return `<div class="profile-pick-row${selected ? ' is-selected' : ''}${row.remote ? ' is-wsl' : ''}${highlightHome && row.home === highlightHome ? ' is-new' : ''}" data-home="${escapeHtml(row.home)}"><button class="profile-pick-hit" type="button" role="option" aria-selected="${selected}"><span class="profile-pick-icon">${row.remote ? `${server}${row.online ? '<i class="profile-pick-online-dot" aria-hidden="true"></i>' : ''}` : folder}</span><span class="profile-pick-text"><span class="profile-pick-name">${escapeHtml(row.name)}</span>${sub}</span></button><span class="profile-pick-actions">${open}${edit}${manage}</span></div>`
    }
    const remoteEmpty = remoteRows.length
      ? ''
      : `<div class="profile-pick-empty" role="presentation"><svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-folder-plus"/></svg><strong>${escapeHtml(t('还没有其他环境'))}</strong><small>${escapeHtml(t('用右上角按钮添加'))}</small></div>`
    profilePickHomesEl.innerHTML = localRows.map(renderRow).join('') + remoteRows.map(renderRow).join('') + remoteEmpty
    pickerNewRow = ''
    for (const hit of profilePickHomesEl.querySelectorAll('[data-home] .profile-pick-hit')) {
      hit.onclick = () => void selectPickerHome(hit.closest('[data-home]').dataset.home)
    }
    for (const button of profilePickHomesEl.querySelectorAll('[data-home-open]')) {
      button.onclick = () => void openPickerHome(button.dataset.homeOpen)
    }
    for (const button of profilePickHomesEl.querySelectorAll('[data-home-rename]')) {
      button.onclick = () => openProfileDialog(button.dataset.homeRename, 'home', { fromPicker: true })
    }
    for (const button of profilePickHomesEl.querySelectorAll('[data-home-remove]')) {
      button.onclick = () => void removePickerHome(button.dataset.homeRemove)
    }
    for (const button of profilePickHomesEl.querySelectorAll('[data-project-edit]')) {
      button.onclick = () => {
        const connection = connectionById(button.dataset.projectEdit)
        if (!connection) return
        const home = button.closest('[data-home]')?.dataset.home || ''
        const parsed = parseSshHomeKey(home) || parseWslHomeKey(home)
        const remoteHome = parsed?.home || '~/.dsh'
        const entries = (state.launchPresets || []).filter((entry) => entry.connectionId === connection.id)
        const project = entries.find((entry) => (entry.remoteHome || entry.wslHome || '~/.dsh') === remoteHome) || entries[0] || null
        openProjectDialog(project, { connectionId: connection.id })
      }
    }
    pickerCreateProjectEl.disabled = pickerBusy
  }

  /** 行尾「打开」：在系统文件管理器里打开这个用户目录（空 home = 全局目录）。 */
  async function openPickerHome(home) {
    if (pickerBusy) return
    // WSL 行存的 wsl:// 键不能当 Windows 路径用：服务端先用 wslpath 换成 \\wsl.localhost\… 再打开。
    const wsl = parseWslHomeKey(home)
    if (!wsl && parseSshHomeKey(home)) {
      profilePickHintEl.textContent = t('SSH 远端目录不能在本机文件管理器里打开。')
      return
    }
    const connection = connectionForHomeKey(home)
    try {
      if (wsl) await post('/api/wsl/open', { distro: wsl.distro, home: wsl.home, user: connection?.wslUser || pickerWslUser() })
      else await post('/api/dsh-homes/open', { home })
    } catch (error) {
      profilePickHintEl.textContent = t(error.message)
    }
  }

  /** 重播一次「刚刷新」的动效：先摘类再量一次 layout，连点也不会因为类还在而不触发。 */
  function replayListMotion(el) {
    if (!el?.classList) return
    if (pickerListDir) el.dataset.dir = pickerListDir
    else delete el.dataset.dir
    el.classList.remove('is-refreshed')
    void el.offsetWidth
    el.classList.add('is-refreshed')
  }

  /** 找选择窗列表里某一行的元素（attr 是 data-home / data-profile）。 */
  function pickerRowElement(container, attr, value) {
    return [...container.querySelectorAll(`[${attr}]`)].find((el) => el.getAttribute(attr) === value)
  }

  function pickerReduceMotion() {
    return document.documentElement.classList.contains('reduce-motion') || matchMedia('(prefers-reduced-motion: reduce)').matches
  }

  /** 删除前让这一行淡出；减动效时直接返回，由调用方照常刷新。 */
  async function fadePickerRowOut(row) {
    if (!row || pickerReduceMotion()) return
    row.classList.add('is-removing')
    await new Promise((resolve) => setTimeout(resolve, 150))
  }

  /**
   * 中栏的 Profile：能起网页的才能选（启动项只服务起网页的 Profile，见 paintLaunchProfiles）；
   * 起不了的也列出来、但标灰不可选，省得人对着少了一行去猜。
   * 每行还带插件数（来自 /api/packs），行尾给重命名/删除——增删改都作用在这个目录上。
   */
  function paintPickerProfiles(loading = true) {
    const pencil = '<svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-pencil"/></svg>'
    const trash = '<svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-trash-2"/></svg>'
    const selectedRow = pickerRows.find((row) => row.name === pickerProfile)
    profilePickCopyEl.disabled = pickerBusy || !selectedRow || Boolean(parseWslHomeKey(pickerHome))
    if (loading) {
      profilePickProfilesEl.innerHTML = `<p class="profile-pick-note"><span class="spin" aria-hidden="true"></span>${escapeHtml(t('正在读取配置…'))}</p>`
      profilePickConfirmEl.disabled = true
      return
    }
    if (!pickerRows.length) {
      profilePickProfilesEl.innerHTML = `<p class="profile-pick-note">${escapeHtml(t('这个目录里还没有配置'))}</p>`
      profilePickConfirmEl.disabled = true
      pickerNewRow = ''
      replayListMotion(profilePickProfilesEl)
      return
    }
    const highlightProfile = pickerNewRow.startsWith('profile:') ? pickerNewRow.slice('profile:'.length) : ''
    profilePickProfilesEl.innerHTML = pickerRows.map((row) => {
      const selected = row.name === pickerProfile
      const usable = pickerProfileUsable(row)
      const blocked = usable ? '' : ' is-blocked'
      const count = row.pack ? (row.pack.pluginCount ?? (row.pack.plugins || []).length) : null
      const note = row.wsl ? t(row.ssh ? 'SSH 里的配置' : 'WSL 里的配置') : row.web
        ? (count === null ? t(pickerMode === 'copy' ? '还没初始化，不能复制' : '还没初始化') : t('{n} 个插件', { n: count }))
        : t('不能起网页')
      // 没初始化的本地 Profile 没有 package.json，改名/删除都会被服务端拒；
      // WSL 的 Profile 只能删（文件在发行版里，改名入口没有对应接口）。
      const canRename = Boolean(row.pack) && !row.wsl && !pickerBusy
      const canRemove = !pickerBusy && (row.wsl || Boolean(row.pack) && row.pack?.removable !== false)
      const rename = row.wsl ? '' : `<button class="icon-btn profile-pick-action" type="button" data-profile-rename="${escapeHtml(row.name)}" title="${escapeHtml(t('重命名配置'))}" aria-label="${escapeHtml(t('重命名配置'))}" ${canRename ? '' : 'disabled'}>${pencil}</button>`
      const actions = `<span class="profile-pick-actions">${rename}<button class="icon-btn profile-pick-action danger" type="button" data-profile-remove="${escapeHtml(row.name)}" title="${escapeHtml(t('删除配置'))}" aria-label="${escapeHtml(t('删除配置'))}" ${canRemove ? '' : 'disabled'}>${trash}</button></span>`
      return `<div class="profile-pick-row${selected ? ' is-selected' : ''}${blocked}${highlightProfile && row.name === highlightProfile ? ' is-new' : ''}" data-profile="${escapeHtml(row.name)}"><button class="profile-pick-hit" type="button" role="option" aria-selected="${selected}" aria-disabled="${!usable}" ${usable ? '' : 'disabled'}><span class="profile-pick-text"><span class="profile-pick-name">${escapeHtml(row.name)}</span><span class="profile-pick-sub">${escapeHtml(note)}</span></span></button>${actions}</div>`
    }).join('')
    pickerNewRow = ''
    for (const hit of profilePickProfilesEl.querySelectorAll('[data-profile] .profile-pick-hit')) {
      if (hit.disabled) continue
      const name = hit.closest('[data-profile]').dataset.profile
      hit.onclick = () => markPickerProfile(name)
      hit.ondblclick = () => confirmProfilePick()
    }
    for (const button of profilePickProfilesEl.querySelectorAll('[data-profile-rename]')) {
      button.onclick = () => openProfileDialog(button.dataset.profileRename, 'rename', { fromPicker: true })
    }
    for (const button of profilePickProfilesEl.querySelectorAll('[data-profile-remove]')) {
      button.onclick = () => void removePickerProfile(button.dataset.profileRemove)
    }
    profilePickConfirmEl.disabled = !pickerRows.some((row) => pickerProfileUsable(row) && row.name === pickerProfile)
    replayListMotion(profilePickProfilesEl)
  }

  /** 点一行 Profile：只翻选中态，不重铺列表——重铺会把键盘焦点弄丢。 */
  function markPickerProfile(name) {
    pickerProfile = name
    for (const row of profilePickProfilesEl.querySelectorAll('[data-profile]')) {
      const selected = row.dataset.profile === name
      row.classList.toggle('is-selected', selected)
      row.querySelector('.profile-pick-hit')?.setAttribute('aria-selected', String(selected))
    }
    const picked = pickerRows.find((row) => row.name === name)
    profilePickConfirmEl.disabled = !pickerProfileUsable(picked)
    profilePickCopyEl.disabled = pickerBusy || !picked || Boolean(parseWslHomeKey(pickerHome))
    if (parseWslHomeKey(pickerHome)) {
      pickerWslProfileInfo = null
      void loadPickerWslProfile().then(() => paintPickerDetails())
    }
    paintPickerDetails()
  }

  /** 左栏选中态：只翻类和 aria，不重铺列表——重铺会把键盘焦点弄丢。 */
  function markPickerHome() {
    for (const row of profilePickHomesEl.querySelectorAll('[data-home]')) {
      const selected = row.dataset.home === pickerHome
      row.classList.toggle('is-selected', selected)
      row.querySelector('.profile-pick-hit')?.setAttribute('aria-selected', String(selected))
    }
  }

  /**
   * 右栏：选中那份 Profile 里装了什么。数据来自 /api/packs（一次请求就带全部 Profile 的插件），
   * 不再为每份 Profile 单独问；没初始化的那份说清「先用它启动一次」。
   */
  function paintPickerDetails() {
    if (!profilePickDetailsEl) return
    const row = pickerRows.find((item) => item.name === pickerProfile)
    // 右栏只看这份配置装了什么：插件清单属于实例，装 / 卸都在实例页
    profilePickMetaEl.textContent = ''
    // 换了 Profile 才播一次淡入；同一份重复重画（比如置忙）不闪
    const changed = pickerDetailName !== (row?.name || '')
    pickerDetailName = row?.name || ''
    const render = (html) => {
      profilePickDetailsEl.innerHTML = html
      if (changed) replayListMotion(profilePickDetailsEl)
    }
    if (!row) return render(`<p class="profile-pick-note">${escapeHtml(t('先挑一个配置'))}</p>`)
    if (parseWslHomeKey(pickerHome)) {
      const version = pickerWslInfo?.version ? `dsh ${pickerWslInfo.version}` : ''
      const info = pickerWslProfileInfo
      if (!info) {
        profilePickMetaEl.textContent = version
        return render(`<p class="profile-pick-note"><span class="spin" aria-hidden="true"></span>${escapeHtml(t('正在读取配置…'))}</p>`)
      }
      if (!info.ok) {
        profilePickMetaEl.textContent = version
        return render(`<p class="profile-pick-note">${escapeHtml(t(info.error || '这个配置还没初始化'))}</p>`)
      }
      const plugins = Array.isArray(info.plugins) ? info.plugins : []
      profilePickMetaEl.textContent = [version, t('{n} 个插件', { n: plugins.length })].filter(Boolean).join(' · ')
      if (!plugins.length) return render(`<p class="profile-pick-note">${escapeHtml(t('这个配置里还没装插件'))}</p>`)
      return render(plugins.map((item) => `<div class="profile-detail-row${item.mounted === false ? ' is-off' : ''}"><span class="profile-detail-name" title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</span><span class="profile-detail-version">${escapeHtml(item.version || '')}</span>${item.mounted === false ? `<span class="profile-detail-badge">${escapeHtml(t('已关闭'))}</span>` : ''}</div>`).join(''))
    }
    if (!row.pack) return render(`<p class="profile-pick-note">${escapeHtml(t('还没初始化：先用它启动一次，dsh 会建好这个配置。'))}</p>`)
    const plugins = Array.isArray(row.pack.plugins) ? row.pack.plugins : []
    const on = plugins.filter((item) => item.enabled).length
    profilePickMetaEl.textContent = t('{n} 个插件 · {on} 个开着', { n: plugins.length, on })
    if (!plugins.length) return render(`<p class="profile-pick-note">${escapeHtml(t('这个配置里还没装插件'))}</p>`)
    render(plugins.map((item) => {
      const badge = item.enabled ? '' : `<span class="profile-detail-badge">${escapeHtml(t('已关闭'))}</span>`
      return `<div class="profile-detail-row${item.enabled ? '' : ' is-off'}"><span class="profile-detail-name" title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</span><span class="profile-detail-version">${escapeHtml(item.version || '')}</span>${badge}</div>`
    }).join(''))
  }

  /** 一个目录的清单：Profile 列表（含没初始化的）+ 能起网页的 + 插件卡（/api/packs）。按目录缓存。 */
  async function loadPickerHome(home) {
    const cached = pickerCache.get(home)
    if (cached) return cached
    const [profilesData, packsData] = await Promise.all([
      getJson(`/api/launch-home/profiles?home=${encodeURIComponent(home)}`).catch(() => null),
      // 显式指定目录：不然会落回环境页正在看的那份（apiScopeHeaders 的自动作用域）
      getJson('/api/packs', { home, launchId: '' }).catch(() => null),
    ])
    const profiles = Array.isArray(profilesData?.profiles) ? profilesData.profiles.map(String) : []
    const web = new Set(Array.isArray(profilesData?.webProfiles) ? profilesData.webProfiles : profiles)
    const packs = Array.isArray(packsData?.packs) ? packsData.packs : []
    const byName = new Map(packs.map((pack) => [String(pack.profile), pack]))
    const data = { profiles, web, byName }
    pickerCache.set(home, data)
    return data
  }

  /** 点左栏某个目录：换目录、重铺中栏和右栏；原来选的 Profile 还在这个目录里才保留。 */
  async function selectPickerHome(home) {
    // 换目录时按左栏的先后决定中栏/右栏从哪边推入；同目录刷新（增删后）不带方向
    const homes = [...profilePickHomesEl.querySelectorAll('[data-home]')]
    const oldIndex = homes.findIndex((el) => el.dataset.home === pickerHome)
    const newIndex = homes.findIndex((el) => el.dataset.home === home)
    pickerListDir = pickerHome !== home && oldIndex >= 0 && newIndex >= 0
      ? (newIndex > oldIndex ? 'right' : 'left')
      : ''
    if (pickerListDir) setTimeout(() => { pickerListDir = '' }, 400)
    pickerHome = home
    markPickerHome()
    const revision = ++pickerRevision
    pickerWslInfo = null
    paintPickerProfiles(true)
    paintPickerDetails()
    const connection = connectionForHomeKey(home)
    if (connection) {
      // 还没连上的设备：先走「连接 → 识别 → 确认安装」流程，别在背后静默装 core。
      if (connectionRuntime[connection.id]?.status !== 'online') {
        pickerRows = []
        pickerWslInfo = null
        profilePickHintEl.textContent = t('正在连接 {device}…', { device: connectionTarget(connection) || connection.name })
        paintPickerProfiles(false)
        paintPickerDetails()
        pickerAwaitingConnection = home
        void startConnectionPrepare(connection.id)
        return
      }
      // 连接的目录：Profile 和 dsh 信息都从远端 core 的 state 探测；连接负责主机/用户。
      const parsed = parseSshHomeKey(home) || parseWslHomeKey(home)
      const remoteHome = parsed?.home || '~/.dsh'
      try {
        const data = await getJson(`/api/remote/inspect?connectionId=${encodeURIComponent(connection.id)}&home=${encodeURIComponent(remoteHome)}`)
        if (revision !== pickerRevision) return
        pickerWslInfo = { ok: true, version: data.version || '', profiles: data.profiles || [], home: data.home || remoteHome }
        pickerRows = (data.profiles || []).map((name) => ({ name, web: true, pack: null, wsl: true, ssh: connection.kind === 'ssh' }))
        if (!pickerRows.some((row) => row.name === pickerProfile)) {
          pickerProfile = pickerRows.find((row) => row.name === 'web')?.name || pickerRows[0]?.name || ''
        }
        profilePickHintEl.textContent = data.version ? `dsh ${data.version} · ${t('{n} 个配置', { n: pickerRows.length })}` : t('远端还没有可用的 dsh，首次启动会自动安装。')
      } catch (error) {
        if (revision !== pickerRevision) return
        pickerRows = []
        profilePickHintEl.textContent = error.message
      }
      paintPickerProfiles(false)
      void loadPickerWslProfile().then(() => { if (revision === pickerRevision) paintPickerDetails() })
      paintPickerDetails()
      return
    }
    const data = await loadPickerHome(home)
    if (revision !== pickerRevision) return
    pickerRows = data.profiles.map((name) => ({ name, web: data.web.has(name), pack: data.byName.get(name) || null }))
    // 换目录后原来的 Profile 不在就自动挑一份：优先 web（大家最常复制的那份），否则第一份能起网页的
    if (!pickerRows.some((row) => pickerProfileUsable(row) && row.name === pickerProfile)) {
      const usable = pickerRows.filter((row) => pickerProfileUsable(row))
      pickerProfile = (usable.find((row) => row.name === 'web') || usable[0] || {}).name || ''
    }
    if (!profilePickHintEl.textContent) {
      profilePickHintEl.textContent = pickerRows.length && !pickerRows.some((row) => row.web)
        ? t('这个目录里的配置都不能起网页，换一个目录试试。')
        : pickerMode === 'copy' && pickerRows.length && !pickerRows.some((row) => pickerProfileUsable(row))
          ? t('还没初始化：先用它启动一次，dsh 会建好这个配置。')
          : ''
    }
    paintPickerProfiles(false)
    paintPickerDetails()
  }

  /** 弹窗标题/副标题/确认按钮文案：两档用途共用一套窗，只有这几句不同。 */
  function setPickerHeading(title, subtitle) {
    const titleEl = document.getElementById('profilePickTitle')
    titleEl.dataset.i18n = title
    titleEl.textContent = t(title)
    profilePickSubtitleEl.dataset.i18n = subtitle
    profilePickSubtitleEl.textContent = t(subtitle)
  }

  /** 打开选择窗：把当前选择带进去，左栏先停在那个目录上。 */
  async function openProfilePicker(mode = 'copy') {
    if (!profilePickDialogEl.hidden) return
    closeProjectDevicePanel()
    pickerMode = mode === 'form' ? 'form' : 'copy'
    // 自定义表单里的「继承已有实例」复制的是本机目录之间的配置；远端目录的复制以后端 core 为准，
    // 不让这里的本地保存接口去读一个只在本机侧存在的连接目录键。
    pickerLocalOnly = pickerMode === 'copy' && !launchIsGuided()
    const homeCaption = pickerMode === 'form' ? '环境' : '用户目录'
    profilePickHomeCaptionEl.textContent = t(homeCaption)
    profilePickHomeCaptionEl.dataset.i18n = homeCaption
    profilePickHomesEl.setAttribute('aria-label', t(homeCaption))
    if (pickerMode === 'form') {
      if (launchIsGuided() && launchIsolation === 'home') {
        const target = String(launchHomeCustomEl?.value || '').trim()
        if (target && target !== PLUGIN_HOME_MANAGE) launchDshHomeEl.value = target
      }
      const connection = connectionById(launchConnectionIdEl?.value || '')
      pickerHome = connection
        ? connectionHomeKey(connection, launchRemoteHomeEl?.value || launchWslHomeEl.value || '~/.dsh')
        : launchDshHomeEl.value.trim()
      pickerProfile = launchProfile || ''
      setPickerHeading('选择目录与配置', '左边挑本机目录或已保存的连接，中间挑配置，右边是它的插件或 dsh 信息。')
    } else {
      pickerHome = launchCopySource?.home || ''
      pickerProfile = launchCopySource?.profile || ''
      setPickerHeading('选择要复制的配置', '左边挑用户目录，中间挑配置；复制的是它现在装着的插件与配置。')
    }
    pickerRows = []
    pickerDetailName = ''
    pickerCache.clear()
    pickerBusy = false
    profilePickHintEl.textContent = ''
    profilePickProfilesEl.innerHTML = ''
    profilePickDetailsEl.innerHTML = ''
    profilePickMetaEl.textContent = ''
    ;(pickerMode === 'form' ? launchEnvPickEl : launchCopyPickEl).setAttribute('aria-expanded', 'true')
    paintPickerHomes()
    showPackDialog(profilePickDialogEl, profilePickHomesEl.querySelector('.profile-pick-row.is-selected .profile-pick-hit') || profilePickHomesEl.querySelector('.profile-pick-hit'))
    await selectPickerHome(pickerHome)
  }

  async function closeProfilePicker() {
    pickerLocalOnly = false
    launchCopyPickEl.setAttribute('aria-expanded', 'false')
    launchEnvPickEl.setAttribute('aria-expanded', 'false')
    await hidePackDialog(profilePickDialogEl)
  }

  /** 「用它」：copy 档写回复制来源；form 档把 home + Profile 写回启动项表单。 */
  function confirmProfilePick() {
    if (profilePickConfirmEl.disabled) return
    // 复制档的来源目录不能留空：服务端把空串解释成「当前目标目录」，复制到别的目录时会复制到目标自己。
    // 全局目录这一项在列表里本来就是默认目录，这里显式写成它的真实路径。
    const choice = { home: pickerMode === 'form' ? pickerHome : (pickerHome || state.dshHome || ''), profile: pickerProfile }
    const connection = pickerMode === 'form' ? connectionForHomeKey(pickerHome) : null
    const parsed = parseSshHomeKey(pickerHome) || parseWslHomeKey(pickerHome)
    closeProfilePicker()
    if (pickerMode === 'form') {
      if (connection && parsed) applyRemotePickerToLaunchForm(connection, parsed.home, pickerProfile)
      else void applyPickerToLaunchForm(choice)
      return
    }
    launchCopySource = choice
    if (typeof applyInheritedLaunchSource === 'function') applyInheritedLaunchSource()
    else {
      paintLaunchCopy()
      // 换了来源，目标名跟着换成「新来源-copy」（手改过的名字不动）
      fillCopyProfileName()
      fillGuidedLaunchName()
    }
    paintLaunchIsolation()
  }

  /** 连接目录的写回：连接 + 远端目录 + Profile 写进隐藏真相源，再把表单切到对应后端。 */
  function applyRemotePickerToLaunchForm(connection, home, profile) {
    launchHomeAutoNew = false
    if (launchProfileMode !== 'existing') resetLaunchProfileAutoMode()
    setLaunchBackend(connection.kind, null, { connectionId: connection.id, remoteHome: home })
    // setLaunchBackend 会按空白 entry 重置字段，这里以选择窗的结果为准覆盖一次。
    if (launchConnectionIdEl) launchConnectionIdEl.value = connection.id
    if (launchRemoteHomeEl) launchRemoteHomeEl.value = home
    launchWslHomeEl.value = home
    if (connection.kind === 'wsl') {
      launchWslDistroEl.value = connection.wslDistro
      launchWslUserEl.value = connection.wslUser || ''
      paintLaunchWslDistros(connection.wslDistro)
    }
    launchProfile = profile
    launchWslProfileEl.value = profile
    launchWslProfiles = pickerRows.map((row) => row.name)
    paintLaunchProfiles()
    paintLaunchEnvTrigger()
    render()
  }

  /**
   * form 档的写回：目录先落到下拉上（paintLaunchHomes 会按登记表重铺选项，值写得进才留得住），
   * 再按老规矩重新拉这个目录的 Profile 列表，最后把选中的那份写进 launchProfile。
   * 这样保存、修环境入口、恢复查询全部沿用原来的路径，不用另写一套。
   */
  async function applyPickerToLaunchForm({ home, profile }) {
    if (launchBackendIsRemote()) setLaunchBackend('local')
    // 选了已有目录就不再是「自动新建独立目录」；否则保存时会把已有目录当新目录再登记一次。
    launchHomeAutoNew = false
    paintLaunchHomes(home)
    launchDshHomeEl.value = home
    if (launchIsGuided() && launchIsolation === 'home') {
      launchHomeCustomEl.value = home
      paintLaunchHomeCustom()
    }
    await refreshLaunchHomeProfiles()
    // 正停在「自动新建配置 / 继承已有实例」：只换目标目录，建议名按新目录重算，不拿旧 profile 覆盖新建意图。
    if (launchProfileMode !== 'existing') {
      if (launchProfileMode === 'new') {
        // 换了目录，自动新建的默认配置名也要跟着新目录重算并重新填进输入框。
        if (launchProfileCustomEl) launchProfileCustomEl.value = ''
        setLaunchProfileMode('new')
      } else {
        fillCopyProfileName()
        syncCustomLaunchProfileName()
      }
      paintLaunchProfiles()
      paintLaunchEnvTrigger()
      return
    }
    launchProfile = profile
    paintLaunchProfiles()
    launchProfileEl.value = profile
    launchProfileEl.onchange()
    paintLaunchEnvTrigger()
  }

  /** 选择窗里干活时统一置忙：动作按钮灰掉，列表照常能看。 */
  function setPickerBusy(busy) {
    pickerBusy = busy
    paintPickerHomes()
    paintPickerProfiles(false)
  }

  /** 目录登记表变了：环境页和启动项的下拉一起重铺（跟 changePluginHomeList 共用这一处）。 */
  function applyHomes(dshHomes) {
    state.dshHomes = dshHomes
    if (!launchDialogEl.hidden) {
      paintLaunchHomes(launchHomePicked)
      paintLaunchHomeCustom()
      paintGuideTarget()
    }
    paintPluginHomes()
    globalThis.syncEnvLaunchHomes?.()
  }

  /** 左栏的「+ 添加目录」：挑一个磁盘目录登记进来，然后直接停在新目录上。 */
  /** 登记一个本机目录并选中它；失败返回 {ok:false,error}，让「添加目录」弹窗把原因显示在原地。 */
  async function registerPickerHome(home) {
    if (pickerBusy) return { ok: false, error: new Error('正在忙，稍后再试') }
    setPickerBusy(true)
    try {
      const data = await post('/api/dsh-homes/add', { home })
      applyHomes(data.dshHomes)
      pickerCache.clear()
      const added = (Array.isArray(data.dshHomes) ? data.dshHomes : []).find((item) => sameHomePath(item, home)) || home
      pickerNewRow = `home:${added}`
      paintPickerHomes()
      profilePickHintEl.textContent = ''
      await selectPickerHome(added)
      return { ok: true }
    } catch (error) {
      return { ok: false, error }
    } finally {
      setPickerBusy(false)
    }
  }

  /** 「+ 添加目录」弹窗：本机目录走原生对话框，远程目录选一条已保存连接 + 远端路径。 */
  const NEW_CONNECTION_OPTION = '__new_connection__'
  function paintPickHomeConnections(selected = '') {
    const connections = connectionsList()
    const options = connections.map((connection) =>
      `<option value="${escapeHtml(connection.id)}">${escapeHtml(connectionLabel(connection))}${connectionTarget(connection) ? ` · ${escapeHtml(connectionTarget(connection))}` : ''}</option>`)
    if (!connections.length) options.unshift(`<option value="" disabled>${escapeHtml(t('还没有连接'))}</option>`)
    options.push(`<option value="${NEW_CONNECTION_OPTION}">${escapeHtml(t('新建远程连接…'))}</option>`)
    pickHomeWslDistroEl.disabled = false
    pickHomeWslDistroEl.innerHTML = options.join('')
    pickHomeWslDistroEl.value = connections.some((item) => item.id === selected) ? selected : (connections[0]?.id || '')
    syncUiSelect(pickHomeWslDistroEl)
    const connection = connectionById(pickHomeWslDistroEl.value)
    const browse = document.getElementById('pickHomeWslBrowse')
    if (browse) browse.hidden = !connection || connection.kind === 'ssh'
    pickHomeAddHintEl.textContent = connections.length ? '' : t('还没有连接，从下拉里选「新建远程连接…」。')
    pickHomeAddConfirmEl.disabled = pickHomeWslFieldsEl.hidden || !connection
  }

  async function openPickHomeAddDialog() {
    if (pickerBusy) return
    pickHomeWslHomeEl.value = '~/.dsh'
    pickHomeLocalPathEl.value = ''
    pickHomeAddHintEl.textContent = ''
    paintPickHomeConnections()
    paintPickHomeKind('local')
    showPackDialog(pickHomeAddDialogEl, pickHomeTabsEl.querySelector('[aria-selected="true"]'))
  }

  function closePickHomeAddDialog() {
    void hidePackDialog(pickHomeAddDialogEl)
  }

  /** 「本机目录 / WSL 目录」两个页签：同一时间只露对应那一侧的字段。 */
  function paintPickHomeKind(kind) {
    pickHomeKind = kind === 'wsl' ? 'wsl' : 'local'
    pickHomeTabsEl.dataset.active = pickHomeKind
    for (const tab of pickHomeKindTabs) tab.setAttribute('aria-selected', String(tab.dataset.pickHomeKind === pickHomeKind))
    pickHomeWslFieldsEl.hidden = pickHomeKind !== 'wsl'
    pickHomeLocalFieldsEl.hidden = pickHomeKind !== 'local'
    pickHomeAddHintEl.textContent = ''
    if (pickHomeKind === 'wsl') {
      paintPickHomeConnections(pickHomeWslDistroEl.value)
      pickHomeAddConfirmEl.disabled = !pickHomeWslDistroEl.value
    } else {
      pickHomeAddConfirmEl.disabled = !pickHomeLocalPathEl.value.trim()
    }
  }

  async function confirmPickHomeAdd() {
    if (pickHomeKind === 'local') {
      const path = pickHomeLocalPathEl.value.trim()
      if (!path) {
        pickHomeAddHintEl.textContent = t('请先填写目录路径，或点文件夹图标选择。')
        return
      }
      pickHomeAddConfirmEl.disabled = true
      const result = await registerPickerHome(path)
      if (!result.ok) {
        pickHomeAddConfirmEl.disabled = false
        pickHomeAddHintEl.textContent = t(result.error?.message || String(result.error))
        return
      }
      closePickHomeAddDialog()
      return
    }
    const connection = connectionById(pickHomeWslDistroEl.value)
    if (!connection) return
    const home = pickHomeWslHomeEl.value.trim() || '~/.dsh'
    closePickHomeAddDialog()
    pickerHome = connectionHomeKey(connection, home)
    pickerNewRow = `home:${pickerHome}`
    paintPickerHomes()
    await selectPickerHome(pickerHome)
  }

  /** 左栏的「✕」：从登记表里移除（目录和里面的数据都不动，服务端会拦住正在用的）。 */
  async function removePickerHome(home) {
    if (pickerBusy || !home) return
    const name = copyHomeName(home)
    if (!await appConfirm(t('移除「{home}」？只从列表里移除，目录里的数据都还在。', { home: name }), { title: t('移除目录'), parent: profilePickDialogEl })) return
    const rowEl = pickerRowElement(profilePickHomesEl, 'data-home', home)
    await fadePickerRowOut(rowEl)
    setPickerBusy(true)
    try {
      const data = await post('/api/dsh-homes/remove', { home })
      applyHomes(data.dshHomes)
      pickerCache.clear()
      // 环境页正看的就是这份：退回全局目录，别停在已移除的目录上
      if (sameHomePath(pluginHome, home)) {
        pluginHome = ''
        resetPluginView()
        renderPackGrid()
        renderPackView()
        void loadPlugins()
      }
      paintPickerHomes()
      await selectPickerHome('')
    } catch (error) {
      rowEl?.classList.remove('is-removing')
      profilePickHintEl.textContent = t(error.message)
    } finally {
      setPickerBusy(false)
    }
  }

  /** 中栏的「✕」：删掉这个目录里的这份 Profile（会话与记忆留着，启动项跟着删）。 */
  async function removePickerProfile(profile) {
    const connection = connectionForHomeKey(pickerHome)
    const parsed = parseSshHomeKey(pickerHome) || parseWslHomeKey(pickerHome)
    const row = pickerRows.find((item) => item.name === profile)
    if (pickerBusy || (!row?.pack && !row?.wsl)) return
    const n = row.wsl
      ? (Array.isArray(pickerWslProfileInfo?.plugins) ? pickerWslProfileInfo.plugins.length : null)
      : (row.pack.pluginCount ?? (row.pack.plugins || []).length)
    const message = row.wsl
      ? t('删除{kind}「{name}」里的配置「{profile}」？其中的插件和配置会一并移除，会话与记忆保留。此操作无法撤销。', {
        kind: connection?.kind === 'ssh' ? 'SSH' : 'WSL', name: connection?.name || '', profile,
      })
      : t('删除「{profile}」？其中的 {n} 个插件、配置和对应启动项会一并移除，会话与记忆保留。此操作无法撤销。', { profile, n })
    if (!await appConfirm(message, { title: t('删除配置'), parent: profilePickDialogEl })) return
    const rowEl = pickerRowElement(profilePickProfilesEl, 'data-profile', profile)
    await fadePickerRowOut(rowEl)
    setPickerBusy(true)
    try {
      if (row.wsl) {
        if (!connection || !parsed) throw new Error('连接信息不完整')
        await post('/api/remote/profile/remove', { connectionId: connection.id, home: parsed.home, profile })
        // 选择窗里的插件摘要缓存也有这份 Profile：清掉，刷新时重新读
        for (const key of [...pickerWslProfileCache.keys()]) {
          if (key.startsWith(`${connection.id}\0${parsed.home}\0`)) pickerWslProfileCache.delete(key)
        }
        if (pickerProfile === profile) pickerProfile = ''
        profilePickHintEl.textContent = ''
        await selectPickerHome(pickerHome)
      } else {
        await post('/api/profiles/delete', { profile }, { home: pickerHome, launchId: '' })
        pickerCache.delete(pickerHome)
        if (pickerProfile === profile) pickerProfile = ''
        profilePickHintEl.textContent = ''
        await selectPickerHome(pickerHome)
        // 删的正好是环境页正在看的那份：那边重新拉一遍，别停在旧列表上
        if (sameHomePath(pickerHome || state.dshHome, pluginTargetHome() || state.dshHome)) void loadPlugins()
      }
    } catch (error) {
      rowEl?.classList.remove('is-removing')
      profilePickHintEl.textContent = t(error.message)
    } finally {
      setPickerBusy(false)
    }
  }

  /**
   * 当前停在「从已有 Profile 复制」那档、而且真选好了一份，才算要复制。
   * 停在「新建 Profile」时上次选的来源不算数——tab 就代表这次用哪一种。
   */
  function selectedCopy() {
    if (launchSourceMode !== 'copy' || !launchCopySource) return null
    return { profile: launchCopySource.profile, home: launchCopySource.home }
  }

  // 两栏列表都能用上下键走：资源管理器那套手感，不用 Tab 一格一格挪
  for (const list of [profilePickHomesEl, profilePickProfilesEl]) {
    list.onkeydown = (event) => {
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
      const rows = [...list.querySelectorAll('.profile-pick-hit:not([disabled])')]
      if (!rows.length) return
      event.preventDefault()
      const at = rows.indexOf(document.activeElement)
      const next = event.key === 'ArrowDown' ? rows[Math.min(at + 1, rows.length - 1)] : rows[Math.max(at - 1, 0)]
      if (next === document.activeElement && at >= 0) rows[event.key === 'ArrowDown' ? 0 : rows.length - 1].focus()
      else next.focus()
    }
  }

  launchCopyPickEl.onclick = (event) => {
    event?.stopPropagation?.()
    if (launchCopyPanelEl?.hidden || launchCopyAnchorEl !== launchCopyPickEl) {
      closeLaunchCopyPanel()
      openLaunchCopyPanel(launchCopyPickEl)
    } else closeLaunchCopyPanel()
  }
  launchEnvPickEl.onclick = (event) => {
    event?.stopPropagation?.()
    if (launchGuideDirPanelEl?.hidden) openLaunchGuideDirPanel(launchEnvPickEl)
    else closeLaunchGuideDirPanel()
  }
  if (launchEnvironmentPickEl) launchEnvironmentPickEl.onclick = (event) => {
    event?.stopPropagation?.()
    if (launchCopyPanelEl?.hidden || launchCopyAnchorEl !== launchEnvironmentPickEl) {
      closeLaunchCopyPanel()
      openLaunchCopyPanel(launchEnvironmentPickEl)
    } else closeLaunchCopyPanel()
  }
  profilePickConfirmEl.onclick = confirmProfilePick
  document.getElementById('pickHomeAddClose').onclick = closePickHomeAddDialog
  document.getElementById('pickHomeAddCancel').onclick = closePickHomeAddDialog
  for (const tab of pickHomeKindTabs) tab.onclick = () => paintPickHomeKind(tab.dataset.pickHomeKind)
  pickHomeAddConfirmEl.onclick = () => void confirmPickHomeAdd()
  pickHomeLocalPathEl.oninput = () => {
    if (pickHomeKind === 'local') pickHomeAddConfirmEl.disabled = !pickHomeLocalPathEl.value.trim()
    pickHomeAddHintEl.textContent = ''
  }
  pickHomeLocalPathEl.onkeydown = (event) => {
    if (event.key !== 'Enter' || pickHomeAddConfirmEl.disabled) return
    event.preventDefault()
    void confirmPickHomeAdd()
  }
  pickHomeLocalBrowseEl.onclick = async () => {
    const picked = await pickDirectoryPath(pickHomeLocalPathEl.value.trim() || pickerHome || state.dshHome || '')
    if (picked.error) { pickHomeAddHintEl.textContent = t(picked.error); return }
    if (!picked.path) return
    pickHomeLocalPathEl.value = picked.path
    pickHomeAddConfirmEl.disabled = false
    pickHomeAddHintEl.textContent = ''
  }
  pickHomeWslDistroEl.onchange = () => {
    const value = pickHomeWslDistroEl.value
    if (value === NEW_CONNECTION_OPTION) {
      pickHomeWslDistroEl.value = pickHomeConnectionPicked
      syncUiSelect(pickHomeWslDistroEl)
      void openConnectionDialog()
      return
    }
    pickHomeConnectionPicked = value
    paintPickHomeConnections(value)
  }
  document.getElementById('pickHomeWslBrowse').onclick = async () => {
    const connection = connectionById(pickHomeWslDistroEl.value)
    if (!connection) return
    if (connection.kind === 'ssh') {
      pickHomeAddHintEl.textContent = t('SSH 远端目录请直接填路径（例如 /root/projects/demo）。')
      return
    }
    const picked = await pickWslDirectory(connection.wslDistro, pickHomeWslHomeEl.value, connection.wslUser || '')
    if (picked.path) pickHomeWslHomeEl.value = picked.path
    else if (picked.error) pickHomeAddHintEl.textContent = picked.error
  }
  trapPackDialog(pickHomeAddDialogEl, closePickHomeAddDialog)
  profilePickCreateEl.onclick = () => openProfileDialog('', 'create', { home: pickerHome, fromPicker: true })
  profilePickCopyEl.onclick = () => {
    if (profilePickCopyEl.disabled || !pickerProfile) return
    openProfileDialog(pickerProfile, 'copy', { home: pickerHome, fromPicker: true })
  }
  document.getElementById('profilePickClose').onclick = closeProfilePicker
  document.getElementById('profilePickCancel').onclick = closeProfilePicker
  trapPackDialog(profilePickDialogEl, closeProfilePicker)

  /**
   * 远端引导式新建：Profile 和目录都建在远端 core（WSL / SSH）里，页面只负责把选择翻译成
   * 作用域请求。建完把隐藏字段同步好，保存启动项时仍走同一条 /api/launch-presets。
   */
  async function prepareGuidedLaunchRemote() {
    const copy = selectedCopy()
    if (launchSourceMode === 'copy' && !copy) throw new Error(t('先选一份要复制的配置'))
    let connection = guideConnection()
    let home = guideRemoteHomeValue()
    let key = connection ? connectionHomeKey(connection, home) : ''
    // 复制档不单独选设备：来源三级菜单里的目录就是目标环境，复制到同一个目录下。
    if (copy) {
      const src = parseSshHomeKey(copy.home) || parseWslHomeKey(copy.home)
      if (!src) throw new Error(t('只能从同一个设备里的 Profile 复制'))
      key = copy.home
      home = src.home
      connection = src.connectionId
        ? connectionById(src.connectionId)
        : connectionsList().find((item) => item.kind === 'wsl' && item.wslDistro === src.distro) || null
      if (!connection) throw new Error(t('这个设备已经不存在，重新选一份要复制的 Profile'))
      launchGuideConnectionId = connection.id
      launchGuideBackend = connection.kind
    }
    if (!connection) throw new Error(t('先选择目录与配置'))
    const typed = String(guidedProfileNameEl()?.value || '').trim()
    const lower = typed.toLowerCase()
    if (typed && (lower === 'node_modules' || (copy && RESERVED_PROFILE_NAMES.has(lower)))) {
      throw new Error(t('「{name}」是系统保留名称，换个配置名称（例如 {name}-copy）。', { name: typed }))
    }
    let data
    try {
      data = await getJson('/api/state', { home: key, launchId: '' })
      versionScopeState = data
    } catch (error) {
      throw new Error(t('读不到远端里的 Profile：{error}', { error: error.message }))
    }
    const profiles = Array.isArray(data.profiles) ? data.profiles : []
    const webProfiles = Array.isArray(data.webProfiles) ? data.webProfiles : []
    const suggested = copy ? suggestCopyProfile(copy.profile, profiles) : ''
    const name = typed || suggested || (profiles.includes('web') ? 'web' : 'work')
    if (copy) {
      const src = parseSshHomeKey(copy.home) || parseWslHomeKey(copy.home)
      if (!src) throw new Error(t('只能从同一个设备里的 Profile 复制'))
      const sameDevice = connection.kind === 'ssh'
        ? src.connectionId === connection.id
        : (src.distro || '') === (connection.wslDistro || '')
      if (!sameDevice) throw new Error(t('只能从同一个设备里的 Profile 复制'))
      if (profiles.includes(name)) throw new Error(t('这个目录里已经有「{profile}」，换个名字再复制。', { profile: name }))
      if (copy.profile === name && copy.home === key) throw new Error(t('目标名字不能和来源「{profile}」一样，换一个配置名称。', { profile: copy.profile }))
      // 同目录复制来源留空（远端按当前作用域算）；跨目录要把 ~ 换成远端实际 HOME。
      let sourceHome = copy.home === key ? '' : src.home
      if (sourceHome && !sourceHome.startsWith('/')) {
        try {
          const srcState = await getJson('/api/state', { home: copy.home, launchId: '' })
          sourceHome = String(srcState?.dshHome || '')
        } catch { sourceHome = '' }
      }
      if (sourceHome && !sourceHome.startsWith('/')) throw new Error(t('从「{home}」复制需要绝对路径；先在该目录里把 Profile 建好再复制。', { home: src.home }))
      await post('/api/profiles/copy', { profile: name, source: copy.profile, sourceHome }, { home: key, launchId: '' })
    } else {
      if (typed && profiles.includes(typed) && !webProfiles.includes(typed)) throw new Error(t('这个配置不能启动网页，换一个名称'))
      if (!profiles.includes(name)) await post('/api/profiles/create', { profile: name }, { home: key, launchId: '' })
    }
    launchProfile = name
    syncGuideWslFields()
    await refreshRemoteProfiles(true)
    launchProfile = name
    if (connection.kind === 'wsl') {
      launchWslDistroEl.value = connection.wslDistro
      launchWslUserEl.value = connection.wslUser || ''
      launchWslHomeEl.value = home
    }
    if (launchConnectionIdEl) launchConnectionIdEl.value = connection.id
    if (launchRemoteHomeEl) launchRemoteHomeEl.value = home
    return {
      name: (name || 'work').slice(0, 32), profile: name,
      connectionId: connection.id, remoteHome: home,
      ...(connection.kind === 'wsl' ? { wslDistro: connection.wslDistro, wslHome: home, wslUser: connection.wslUser || '' } : {}),
    }
  }

  /**
   * 引导式新建的保存前准备：算出这次要用的 { name, profile, dshHome }。
   * 都走现有接口（建 Profile 由服务端 ensureProfile 完成），页面不用先建环境再存启动项。
   */
  async function prepareGuidedLaunch() {
    const earlyCopy = selectedCopy()
    if (guideTargetIsRemote()) return prepareGuidedLaunchRemote()
    // 复制档没有设备下拉：来源是远端目录时，目标环境就跟着来源走。
    if (launchSourceMode === 'copy' && earlyCopy && (parseSshHomeKey(earlyCopy.home) || parseWslHomeKey(earlyCopy.home))) {
      return prepareGuidedLaunchRemote()
    }
    // 复制来源只在「从已有 Profile 复制」那档有效；来源目录空串 = 默认目录，服务端按当前作用域算
    const copy = selectedCopy()
    // 停在那档却没选来源：保存不会静默变成「新建空白」，直接把下一步说出来
    if (launchSourceMode === 'copy' && !copy) throw new Error(t('先选一份要复制的配置'))
    // 名字输入两档都读：复制档预填「来源-copy」并允许改（见 fillCopyProfileName），
    // 留空就按当前档给个建议值。名字是 dsh 的目录名，保留名必须当场拦下来并点名。
    const typed = String(guidedProfileNameEl()?.value || '').trim()
    // 保留名只挡「会新建 Profile」的情况：复制总是新建；只是挑一个名字用时，模板名（web 等）由 dsh 自动初始化、
    // 已有的 desktop 可以直接用（启动入口另有绕法），都是正常的复用。node_modules 怎样都不行。
    const assertUsableName = (name, existing) => {
      if (!name) return
      const lower = name.toLowerCase()
      const creates = Boolean(copy) || (lower === 'desktop' && !(existing || []).includes(name))
      if (lower === 'node_modules' || (creates && RESERVED_PROFILE_NAMES.has(lower))) {
        throw new Error(t('「{name}」是系统保留名称，换个配置名称（例如 {name}-copy）。', { name }))
      }
    }
    if (launchIsolation === 'profile') {
      assertUsableName(typed, state.profiles)
      const name = typed || (copy ? suggestCopyProfile(copy.profile) : '') || suggestIsolatedProfile()
      const web = Array.isArray(state.webProfiles) ? state.webProfiles : []
      if (typed && (state.profiles || []).includes(typed) && !web.includes(typed)) throw new Error(t('这个配置不能启动网页，换一个名称'))
      if (copy) {
        // 同名 + 同目录 = 拿自己复制自己：服务端只会报「已存在」，说清该改哪个字段
        if (sameHomePath(copy.home || state.dshHome, state.dshHome) && name === copy.profile) {
          throw new Error(t('目标名字不能和来源「{profile}」一样，换一个配置名称。', { profile: copy.profile }))
        }
        // 目标已存在时保存接口不会复制（只挂一个启动项指向它），当场说明，别让人以为已经复制了
        if ((state.profiles || []).includes(name)) throw new Error(t('全局目录里已经有「{name}」，换个名字再复制。', { name }))
      }
      launchProfile = name
      return {
        name: name.slice(0, 32) || 'work', profile: name, dshHome: '',
        ...(copy ? { copyFrom: copy } : {}),
      }
    }
    // 选「自动新建」时值是空串；万一还停在「管理目录…」的哨兵值上，也按自动新建算
    const pickedHome = launchHomeCustomEl?.value === PLUGIN_HOME_MANAGE ? '' : (launchHomeCustomEl?.value || '')
    const home = String(pickedHome).trim() || suggestIsolatedHome()
    if (!home) throw new Error(t('数据目录还没就绪，稍后再试'))
    // 服务端会规范化路径（分隔符、大小写），后面的登记和保存都用它回传的那个。
    const data = await getJson(`/api/launch-home/profiles?home=${encodeURIComponent(home)}`)
    const realHome = data.home || home
    const profiles = Array.isArray(data.profiles) ? data.profiles : []
    const web = Array.isArray(data.webProfiles) ? data.webProfiles : []
    // 名字输入两档都读：已存在但不起网页的先拦下；不存在就交给服务端 ensureProfile 建
    const typedProfile = typed
    assertUsableName(typedProfile, profiles)
    if (typedProfile && profiles.includes(typedProfile) && !web.includes(typedProfile)) {
      throw new Error(t('这个配置不能启动网页，换一个名称'))
    }
    if (copy && sameHomePath(copy.home || state.dshHome, realHome) && typedProfile === copy.profile) {
      throw new Error(t('目标名字不能和来源「{profile}」一样，换一个配置名称。', { profile: copy.profile }))
    }
    if (copy && typedProfile && profiles.includes(typedProfile)) {
      throw new Error(t('这个目录里已经有「{profile}」，换个名字再复制。', { profile: typedProfile }))
    }
    // listProfiles 总会带上 web，所以新目录也能直接用模板 profile 启动（dsh 会自动初始化）。
    const suggested = copy ? suggestCopyProfile(copy.profile, profiles) : ''
    if (copy && !typedProfile && !suggested) throw new Error(t('这个目录里已经有「{profile}」，换个名字再复制。', { profile: `${copy.profile}-copy` }))
    const profile = typedProfile || suggested || (profiles.includes('web') ? 'web' : (profiles[0] || 'web'))
    const known = [...(state.dshHomes || []), ...launchEntries().map((entry) => entry.dshHome).filter(Boolean)]
    if (!known.some((item) => sameHomePath(item, realHome))) await post('/api/dsh-homes/add', { home: realHome })
    launchProfile = profile
    const tail = (path) => String(path).replace(/[\\/]+$/, '').split(/[\\/]/).pop() || 'dsh'
    const name = (typedProfile || suggested || tail(realHome)).slice(0, 32)
    return {
      name, profile, dshHome: realHome,
      ...(copy ? { copyFrom: copy } : {}),
    }
  }

  Object.assign(globalThis, {
    folderBaseName,
    defaultCopySource,
    paintLaunchCopy,
    paintLaunchEnvTrigger,
    paintLaunchEnvironmentPick,
    paintPickerHomes,
    paintPickerProfiles,
    selectPickerHome,
    openProfilePicker,
    applyRemotePickerToLaunchForm,
    applyPickerToLaunchForm,
    applyHomes,
    paintPickHomeConnections,
    selectedCopy,
    prepareGuidedLaunch,
  })

  // 三个引导/选择窗脚本就绪后补画一次初始隔离引导文案与占位符（首屏 applyLang 先于外链脚本执行）
  if (typeof paintLaunchIsolation === 'function') paintLaunchIsolation()
})()
