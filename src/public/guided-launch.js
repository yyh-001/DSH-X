// 新建启动项隔离方式引导、设备/目录面板与复制来源面板（从 index.html 拆出，收进 IIFE）
(() => {
  // ---- 新建启动项：隔离方式引导 ----
  // 新建最容易踩的坑是随手挑到和现有项相同的「目录 × Profile」，保存时撞上「已有启动项」。
  // 所以前两档什么都不用填：插件隔离在全局目录里挑一个没占用的 Profile 名，会话隔离在数据
  // 目录的 homes 下开一份新目录，名字全由页面代算；要自己选目录和 Profile 的人切到「自定义」
  // tab（就是原来的完整表单）。编辑已有启动项不走这层，见 setLaunchIsolation 的 creating 参数。
  // 引导模式建到哪：本机（Windows 目录）或 WSL（远端 core）。每次打开新建弹窗复位到本机。
  // 引导里设备下拉选中的连接；空串 = 本机。
  // 上次新建启动项选的档（设置里存着，开局加载）；下次打开「添加启动项」直接停在这一档
  // 引导模式代填的启动项名：用户自己改过就不再覆盖，切档时保留手填的名字。
  let launchNameAuto = ''
  /**
   * 不能当 Profile 名字的保留名，跟服务端 createProfile / renameProfile 那两份检查一致：
   * dsh 的模板名 + CLI 不认的 desktop + node_modules。页面先拦一次，好把错误指到名字输入框上。
   */

  /** 会话隔离的默认目录：数据目录的 homes/<名字>；撞名就加序号，免得两次新建落到同一处。 */
  function suggestIsolatedHome(seed = 'dsh') {
    const base = String(state.dataDir || '').trim().replace(/[\\/]+$/, '')
    if (!base) return ''
    const sep = base.includes('\\') ? '\\' : '/'
    const slug = String(seed || '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'dsh'
    const taken = [...(state.dshHomes || []), ...launchEntries().map((entry) => entry.dshHome).filter(Boolean)]
    let path = `${base}${sep}homes${sep}${slug}`
    for (let n = 2; taken.some((home) => sameHomePath(home, path)); n += 1) path = `${base}${sep}homes${sep}${slug}-${n}`
    return path
  }

  /** 新配置的默认名字：挑一个当前目录里没被占用的，重名往后顺延。 */
  function suggestIsolatedProfile(seed = '', profiles = null) {
    const source = profiles !== null ? profiles : (guideTargetIsRemote() ? launchWslProfiles : state.profiles)
    const taken = new Set((Array.isArray(source) ? source : []).map((name) => String(name).toLowerCase()))
    const base = String(seed || '').trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '')
    for (const name of [base, 'work', 'home']) if (name && !taken.has(name)) return name
    for (let n = 2; n < 100; n += 1) if (!taken.has(`work${n}`)) return `work${n}`
    return 'work'
  }

  /** 引导模式代填的启动项名：Profile 档用 Profile 名，会话隔离档用目录的最后一段。 */
  function guidedLaunchName() {
    if (launchIsolation === 'home') {
      const rawPicked = typeof launchHomeCustomEl !== 'undefined' ? String(launchHomeCustomEl?.value || '').trim() : ''
      const picked = typeof PLUGIN_HOME_MANAGE !== 'undefined' && rawPicked === PLUGIN_HOME_MANAGE ? '' : rawPicked
      const home = guideTargetIsRemote() ? guideRemoteHomeValue() : (picked || suggestIsolatedHome())
      const tail = String(home || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || 'dsh'
      return tail.slice(0, 32) || 'dsh'
    }
    // 复制档的目标名就是新 Profile 的名字，自己起名那档才是全自动的建议值
    const typed = launchIsolation === 'profile' ? String(launchProfileCustomEl?.value || '').trim() : ''
    return (typed || suggestIsolatedProfile() || 'work').slice(0, 32)
  }

  /**
   * 复制档的默认目标名：`来源-copy`。撞上已有 Profile 或保留名（desktop / node_modules）
   * 就往后顺延，免得「以 desktop 为模板」这种最常用的复制被保留名检查挡下来。
   */
  function suggestCopyProfile(seed = '', existing = state.profiles) {
    // existing 是「要复制进去的那个目录」里已有的 Profile；会话隔离档复制到别的目录时要传那个目录的列表，
    // 只看全局目录会挑出一个目标目录里已经存在的名字，保存时变成「复用」而不是复制。
    const taken = new Set((Array.isArray(existing) ? existing : []).map((name) => String(name).toLowerCase()))
    const reserved = (name) => !name || taken.has(name) || name === 'node_modules' || name === 'desktop'
    // 留出 `-copy-99` 的位置，别让顺延后的名字超过 safeProfile 的 32 字符上限
    const base = String(seed || '').trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 24).replace(/[-.]+$/, '')
    const stem = base ? `${base}-copy` : 'work'
    if (!reserved(stem)) return stem
    for (let n = 2; n < 100; n += 1) if (!reserved(`${stem}-${n}`)) return `${stem}-${n}`
    return ''
  }

  /** 自定义表单当前数据目录里已经知道的配置。自动新建 / 继承都按这个列表挑不撞车的名字。 */
  function launchTargetProfiles() {
    if (guideTargetIsRemote()) return launchWslProfiles
    const home = String(launchDshHomeEl?.value || '').trim()
    if (!home) return state.profiles || []
    const key = Object.keys(state.profilesByHome || {}).find((item) => sameHomePath(item, home))
    return key ? (state.profilesByHome[key] || []) : []
  }

  /** 「自动新建 / 继承已有实例」留空时的建议配置名。空目录优先用模板 web，和旧会话隔离一致。 */
  function suggestCustomProfile() {
    if (launchProfileMode === 'copy') {
      const copy = selectedCopy()
      return copy ? suggestCopyProfile(copy.profile, launchTargetProfiles()) : ''
    }
    if (launchProfileMode === 'new') {
      // 自动新建的独立目录按约定是空的，模板 web 可以直接用；listProfiles 会把当前全局
      // profile 也报进来，不能拿那份列表把新目录的建议名顶成 work。
      if (launchHomeAutoNew) return 'web'
      const profiles = launchTargetProfiles()
      return profiles.length ? suggestIsolatedProfile('', profiles) : 'web'
    }
    return ''
  }

  /** 名字输入 / 模式切换后，把真正提交的 launchProfile 与界面上的说明同步好。 */
  function syncCustomLaunchProfileName() {
    if (launchProfileMode === 'existing') return
    const typed = String(launchProfileCustomEl?.value || '').trim()
    const suggested = suggestCustomProfile()
    const next = typed || suggested
    if (next) launchProfile = next
    if (launchProfileCustomEl) launchProfileCustomEl.placeholder = suggested || t('留空自动取名')
    let hint = ''
    if (launchProfileMode === 'copy') {
      const copy = selectedCopy()
      if (copy) {
        hint = t('把「{profile}」复制成新的实例「{name}」：插件、配置与技能跟过来，会话不跟。', {
          profile: copy.profile, name: next || suggested || t('（待定）'),
        })
      }
    }
    if (launchAutoProfileHintEl) {
      launchAutoProfileHintEl.hidden = !hint
      launchAutoProfileHintEl.textContent = hint
    }
    // 启动项名还在自动代填状态时才跟着配置名走；用户手改过的名字不动。
    const autoName = String(next || '').slice(0, 32)
    if (autoName && (!launchNameEl.value.trim() || launchNameEl.value === launchNameAuto)) {
      launchNameEl.value = autoName
      launchNameAuto = autoName
    }
    if (typeof paintLaunchEnvironmentPick === 'function') paintLaunchEnvironmentPick()
  }

  /** 自定义表单的实例下拉切到：用现成的 / 自动新建配置 / 继承（复制）已有实例。 */
  function setLaunchProfileMode(mode) {
    launchProfileMode = mode === 'new' || mode === 'copy' ? mode : 'existing'
    if (launchAutoProfileFieldEl) launchAutoProfileFieldEl.hidden = launchProfileMode === 'existing'
    if (launchProfileMode === 'existing') {
      launchSourceMode = 'name'
      launchCopySource = null
      launchCopyNameAuto.custom = ''
      if (launchProfileCustomEl) launchProfileCustomEl.value = ''
      if (typeof paintLaunchEnvironmentPick === 'function') paintLaunchEnvironmentPick()
      return
    }
    launchSourceMode = launchProfileMode === 'copy' ? 'copy' : 'name'
    if (launchProfileMode === 'copy' && !launchCopySource) launchCopySource = defaultCopySource()
    if (launchProfileMode === 'new') {
      launchCopySource = null
      // 新建默认把建议配置名直接填进输入框：用户不用先点开下拉或敲名字，直接保存就行。
      // 早先只把建议名当占位符，看起来像必填没填；现在「空着就用建议名」仍成立，只是默认值先替用户填好。
      const newSuggestion = suggestCustomProfile() || ''
      if (launchProfileCustomEl) launchProfileCustomEl.value = newSuggestion
      // 记下这份是系统代填的，之后切到「继承」时才会被「来源-copy」替换；手填的名字仍保留。
      if (typeof launchCopyNameAuto !== 'undefined') launchCopyNameAuto.custom = newSuggestion
    }
    // 新建配置没有选现成实例，版本那一组重新露出来由用户挑；不清版本值，默认沿用当前档。
    const envSelect = document.getElementById('launchEnvironment')
    if (envSelect) {
      envSelect.value = ''
      envSelect.dataset.saved = ''
      syncUiSelect(envSelect)
    }
    const envHint = document.getElementById('launchEnvironmentHint')
    if (envHint) envHint.hidden = true
    if (typeof paintLaunchVersionGroup === 'function') paintLaunchVersionGroup()
    if (launchProfileMode === 'copy') fillCopyProfileName()
    syncCustomLaunchProfileName()
    if (typeof paintLaunchProfiles === 'function') paintLaunchProfiles()
    if (typeof paintLaunchCopy === 'function') paintLaunchCopy()
  }

  /** 从「自动新建 / 继承」切回选一个现成实例：收起名字输入并清掉复制来源。 */
  function resetLaunchProfileAutoMode() {
    if (launchProfileMode === 'existing') return
    setLaunchProfileMode('existing')
  }

  /** 数据目录下拉选「自动新建」：先算出建议路径放进隐藏字段，保存时再登记目录并建配置。 */
  function selectCustomAutoLaunchHome() {
    if (typeof launchBackendIsRemote === 'function' && launchBackendIsRemote()) setLaunchBackend('local')
    launchHomeAutoNew = true
    const path = suggestIsolatedHome()
    if (launchDshHomeEl) launchDshHomeEl.value = path
    launchHomePicked = path
    // 先把路径铺成 select 的一个合法选项，否则 `.value = path` 会落空，
    // 下面 setLaunchProfileMode 读到的 launchDshHomeEl.value 还是空串，会把新配置建议成全局目录的名字。
    paintLaunchHomes(path)
    // 独立新目录里没有任何配置，直接把实例切到「自动新建」；若正在继承，则保留继承并把目标换到新目录。
    if (launchProfileMode === 'existing') setLaunchProfileMode('new')
    void refreshLaunchHomeProfiles(false).then(() => {
      if (!launchHomeAutoNew) return
      if (launchProfileMode === 'copy') fillCopyProfileName()
      syncCustomLaunchProfileName()
      paintLaunchEnvTrigger()
    })
    paintGuideTarget()
    paintLaunchEnvTrigger()
    paintLaunchIsolation()
  }

  /** 三栏选择窗确认了一个「继承来源」：进入复制模式并预填新配置名。 */
  function applyInheritedLaunchSource() {
    setLaunchProfileMode('copy')
    if (typeof paintLaunchIsolation === 'function') paintLaunchIsolation()
  }

  /** 打开新建 / 编辑时归零：自动新建和继承都是每次新建的临时选择，不带到下一次。 */
  function resetLaunchCustomDraft() {
    launchHomeAutoNew = false
    launchProfileMode = 'existing'
    launchNameAuto = ''
    launchCopyNameAuto.custom = ''
    launchSourceMode = 'name'
    launchCopySource = null
    if (launchAutoProfileFieldEl) launchAutoProfileFieldEl.hidden = true
    if (launchAutoProfileHintEl) launchAutoProfileHintEl.hidden = true
    if (launchProfileCustomEl) launchProfileCustomEl.value = ''
  }

  /**
   * 第二档 tab：新建的 Profile 从哪来——自己起个名字（name），还是照抄一份现成的（copy）。
   * 名字输入两档共用（复制档预填「来源-copy」），切 tab 只换「怎么拿到那份配置」，
   * 所以切走再切回来填过的名字还在。停在哪档决定保存时读谁的字段：见 selectedCopy。
   */
  /** 复制档上次代填的目标名：用户没改过就一直跟着来源走，改过就不再覆盖。 */

  /** 当前档（插件隔离 / 会话隔离）用的那个名字输入。 */
  function guidedProfileNameEl() {
    return launchIsolation === 'home' ? launchHomeProfileEl : launchProfileCustomEl
  }

  /** 复制档把目标名填成「来源-copy」：空着、或还是上次代填的值才刷新，手填的不动。 */
  function fillCopyProfileName() {
    const copy = launchSourceMode === 'copy' ? selectedCopy() : null
    const el = guidedProfileNameEl()
    if (!el) return
    if (!copy) {
      // 切回自己起名那档：清掉代填痕迹，回到「留空就自动取名」
      if (el.value === launchCopyNameAuto[launchIsolation]) el.value = ''
      launchCopyNameAuto[launchIsolation] = ''
      return
    }
    const auto = suggestCopyProfile(copy.profile, copyTargetExisting() ?? (guideTargetIsRemote() ? launchWslProfiles : state.profiles))
    if (!el.value.trim() || el.value === launchCopyNameAuto[launchIsolation]) el.value = auto
    launchCopyNameAuto[launchIsolation] = auto
  }

  /**
   * 复制目标目录里已有的 Profile。会话隔离选了别的目录时不能只看全局目录：
   * 全局目录里没有 `web-copy`，目标目录里可能已经有一份，预填出来的名字保存时才报错。
   * 目录列表还没拉回来时返回 null（调用方先用全局列表兜底），拉回来后
   * refreshCopyTargetProfiles 会再刷一次建议名。选「自动新建」时新目录里不会有同名，返回空列表。
   */
  function copyTargetExisting() {
    if (guideTargetIsRemote()) return launchWslProfiles
    if (launchIsolation !== 'home' && launchIsolation !== 'custom') return state.profiles
    const picked = launchIsolation === 'home'
      ? String(launchHomeCustomEl?.value || '').trim()
      : String(launchDshHomeEl?.value || '').trim()
    if (!picked) return launchIsolation === 'home' ? [] : state.profiles
    if (launchIsolation === 'custom' && sameHomePath(picked, state.dshHome || '')) return state.profiles
    const known = Object.keys(state.profilesByHome || {}).find((home) => sameHomePath(home, picked))
    return known ? state.profilesByHome[known] : null
  }

  /** 目标目录换了：把它的 Profile 列表拉回来，复制建议名和说明行才会按目标目录顺延。 */
  async function refreshCopyTargetProfiles() {
    if (launchIsolation !== 'home') return
    const home = String(launchHomeCustomEl?.value || '').trim()
    if (!home) {
      fillCopyProfileName()
      paintLaunchHint()
      return
    }
    try {
      const data = await getJson(`/api/launch-home/profiles?home=${encodeURIComponent(home)}`)
      if (String(launchHomeCustomEl?.value || '').trim() !== home) return
      const real = data.home || home
      state.profilesByHome = { ...(state.profilesByHome || {}), [real]: Array.isArray(data.profiles) ? data.profiles : [] }
      fillCopyProfileName()
      paintLaunchHint()
    } catch { /* 目录暂时读不到：保存时服务端还会按目标目录再拦一次 */ }
  }

  /** 引导模式代填的启动项名：用户自己改过就不再覆盖，名字输入改了也要跟着走。 */
  function fillGuidedLaunchName() {
    if (!launchNameEl.value.trim() || launchNameEl.value === launchNameAuto) launchNameEl.value = guidedLaunchName()
    launchNameAuto = launchNameEl.value.trim()
  }

  /** 两档 tab 的选中态和面板显隐；打开弹窗复位时也走这里（不重画说明行）。 */
  function paintLaunchSource() {
    // 浮块靠 data-active 平移，值跟三档那排刻意错开（name / copy），免得撞上 home / custom 的位移
    if (launchSourceTabsEl?.dataset) launchSourceTabsEl.dataset.active = launchSourceMode
    for (const tab of document.querySelectorAll('.launch-source-tab')) {
      tab.setAttribute('aria-selected', String(tab.dataset.source === launchSourceMode))
    }
    // 名字那块两档都露着（复制档要能改目标名），只有来源选择跟着 tab 走
    if (launchSourceCopyPanelEl) launchSourceCopyPanelEl.hidden = launchSourceMode !== 'copy'
    // 复制档不再单独选设备：来源三级菜单已经把它选掉了。
    paintGuideTarget()
  }

  /** 切第二排 tab：换面板 + 重画说明行（选了复制要说清复制的是谁）。 */
  function setLaunchSource(mode) {
    if (typeof closeLaunchCopyPanel === 'function') closeLaunchCopyPanel()
    launchSourceMode = mode === 'copy' ? 'copy' : 'name'
    // 第一次切到复制那档先给个默认来源：全局目录里的 web，最常见的一份，省得每次都要开下拉
    if (launchSourceMode === 'copy' && !launchCopySource) launchCopySource = defaultCopySource()
    paintLaunchSource()
    fillCopyProfileName()
    fillGuidedLaunchName()
    paintLaunchIsolation()
  }

  /**
   * 「打开启动器时启动」在页面上有两份：引导块里一份（两档 tab 共用），自定义档一份。
   * 两份互相同步，保存时永远读 #launchAutoLaunch，省得按当前档挑元素。
   */
  function syncLaunchAutoLaunch(checked) {
    for (const box of [launchAutoLaunchEl, launchAutoLaunchGuidedEl]) {
      if (box) box.checked = checked
    }
  }
  for (const box of [launchAutoLaunchEl, launchAutoLaunchGuidedEl]) {
    if (box) box.onchange = () => syncLaunchAutoLaunch(box.checked)
  }

  // ---- 引导模式的目标位置：设备下拉（本机 / 已保存的 WSL、SSH 连接） ----
  function guideTargetIsWsl() {
    return launchIsGuided() && launchGuideBackend === 'wsl'
  }

  function guideTargetIsSsh() {
    return launchIsGuided() && launchGuideBackend === 'ssh'
  }

  function guideTargetIsRemote() {
    return guideTargetIsWsl() || guideTargetIsSsh()
  }

  /** 引导里选中的连接；选本机时返回 null。 */
  function guideConnection() {
    return connectionById(launchGuideConnectionId)
  }

  /** 草稿里的 WSL 目标：引导模式读设备下拉选中的连接，自定义/编辑读表单里的隐藏真相源。 */
  function draftWslDistroValue() {
    if (guideTargetIsWsl()) return guideConnection()?.wslDistro || ''
    return typeof launchWslDistroEl !== 'undefined' && launchWslDistroEl ? String(launchWslDistroEl.value || '').trim() : ''
  }

  function draftWslHomeValue() {
    if (guideTargetIsRemote()) return guideRemoteHomeValue()
    return typeof launchWslHomeEl !== 'undefined' && launchWslHomeEl ? launchWslHomeEl.value.trim() : ''
  }

  function draftWslUserValue() {
    if (guideTargetIsRemote()) return guideConnection()?.wslUser || ''
    return typeof launchWslUserEl !== 'undefined' && launchWslUserEl ? launchWslUserEl.value.trim() : ''
  }

  /** 会话隔离在远端的新目录：~/.dsh-<名字>，同一连接里撞名字就顺延。 */
  function guideRemoteHomeDefault() {
    const base = String(guidedProfileNameEl()?.value || '').trim() || suggestIsolatedProfile()
    const slug = base.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '') || 'dsh'
    const connection = guideConnection()
    const taken = new Set(launchEntries().filter((entry) => connection && entry.connectionId === connection.id)
      .map((entry) => String(entry.remoteHome || entry.wslHome || '')))
    let home = `~/.dsh-${slug}`
    for (let n = 2; taken.has(home); n += 1) home = `~/.dsh-${slug}-${n}`
    return home
  }

  /** 选中的环境自己的 dsh 目录（连接默认 ~/.dsh，或选择窗里挑的其它目录）。 */
  function guideEnvHome() {
    return String(launchRemoteHomeEl?.value || '').trim() || '~/.dsh'
  }

  /** 引导要用的远端用户目录：插件隔离沿用环境的目录，会话隔离用输入框（留空用建议值）。 */
  function guideRemoteHomeValue() {
    if (!guideTargetIsRemote()) return '~/.dsh'
    if (launchIsolation !== 'home') return guideEnvHome()
    return String(launchGuideWslHomeEl?.value || '').trim() || guideRemoteHomeDefault()
  }

  /** 引导里的目标写成目录合成键，版本/Profile/兼容性都靠它定位远端 core。 */
  function guideRemoteHomeKey() {
    const connection = guideConnection()
    return connection ? connectionHomeKey(connection, guideRemoteHomeValue()) : ''
  }

  /** 把引导里的选择写回隐藏的真相源：自定义表单、版本作用域、保存逻辑都读它们。 */
  function syncGuideWslFields() {
    if (!guideTargetIsRemote()) return
    const connection = guideConnection()
    if (!connection) return
    if (connection.kind === 'wsl' && typeof launchWslDistroEl !== 'undefined' && launchWslDistroEl) launchWslDistroEl.value = connection.wslDistro || ''
    if (connection.kind === 'wsl' && typeof launchWslUserEl !== 'undefined' && launchWslUserEl) launchWslUserEl.value = connection.wslUser || ''
    if (typeof launchConnectionIdEl !== 'undefined' && launchConnectionIdEl) launchConnectionIdEl.value = connection.id
    if (typeof launchRemoteHomeEl !== 'undefined' && launchRemoteHomeEl) launchRemoteHomeEl.value = guideRemoteHomeValue()
    if (typeof launchWslHomeEl !== 'undefined' && launchWslHomeEl) launchWslHomeEl.value = guideRemoteHomeValue()
  }

  function paintGuideTarget() {
    if (typeof launchGuideDirListEl === 'undefined' || !launchGuideDirListEl) return
    const copyMode = launchSourceMode === 'copy'
    const guided = launchIsGuided()
    const homeIsolation = guided && typeof launchIsolation !== 'undefined' && launchIsolation === 'home'
    const rawCustomHome = typeof launchHomeCustomEl !== 'undefined' ? String(launchHomeCustomEl?.value || '').trim() : ''
    const customHome = typeof PLUGIN_HOME_MANAGE !== 'undefined' && rawCustomHome === PLUGIN_HOME_MANAGE ? '' : rawCustomHome
    const connection = guided ? guideConnection() : (launchBackendIsRemote() ? connectionById(launchConnectionIdEl?.value || '') : null)
    const localHome = launchDshHomeEl?.value.trim() || ''
    const folderIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-folder"/></svg>'
    const serverIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-server"/></svg>'
    const check = '<svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-check"/></svg>'
    const rows = []
    if (homeIsolation) {
      const autoPath = suggestIsolatedHome() || t('数据目录')
      const autoSelected = !connection && !customHome
      rows.push(`<button class="project-device-option${autoSelected ? ' is-selected' : ''}" type="button" role="option" aria-selected="${autoSelected}" data-guide-home=""><span class="project-device-option-icon">${folderIcon}</span><span class="project-device-option-text"><strong>${escapeHtml(t('自动新建'))}</strong><small>${escapeHtml(autoPath)}</small></span><span class="project-device-option-state">${autoSelected ? `<span class="project-device-check">${check}</span>` : ''}</span></button>`)
      for (const [home, homeName] of homeOptions(customHome)) {
        const selected = !connection && Boolean(customHome) && sameHomePath(home, customHome)
        const fallbackTitle = homeName && !sameHomePath(homeName, home) ? homeName : ''
        const title = pluginHomeName(home, fallbackTitle) || folderBaseName(home) || t('本机')
        rows.push(`<button class="project-device-option${selected ? ' is-selected' : ''}" type="button" role="option" aria-selected="${selected}" data-guide-home="${escapeHtml(home)}"><span class="project-device-option-icon">${folderIcon}</span><span class="project-device-option-text"><strong>${escapeHtml(title)}</strong><small>${escapeHtml(home)}</small></span><span class="project-device-option-state">${selected ? `<span class="project-device-check">${check}</span>` : ''}</span></button>`)
      }
    } else {
      // 自定义表单的数据下拉：第一项「自动新建独立目录」会按数据目录的 homes/<名字> 生成路径。
      const autoSelected = !connection && launchHomeAutoNew
      if (!copyMode || !launchIsGuided()) {
        rows.push(`<button class="project-device-option${autoSelected ? ' is-selected' : ''}" type="button" role="option" aria-selected="${autoSelected}" data-guide-new-home="1"><span class="project-device-option-icon">${folderIcon}</span><span class="project-device-option-text"><strong>${escapeHtml(t('自动新建'))}</strong><small>${escapeHtml(suggestIsolatedHome() || t('数据目录'))}</small></span><span class="project-device-option-state">${autoSelected ? `<span class="project-device-check">${check}</span>` : ''}</span></button>`)
      }
      const localHomes = ['']
      for (const [home] of homeOptions(localHome)) if (!localHomes.includes(home)) localHomes.push(home)
      for (const home of localHomes) {
        const selected = !connection && !autoSelected && (home || '') === localHome
        const real = home || state.dshHome || '~/.dsh'
        const name = pluginHomeName(real, '') || folderBaseName(real) || t('本机')
        rows.push(`<button class="project-device-option${selected ? ' is-selected' : ''}" type="button" role="option" aria-selected="${selected}" data-guide-home="${escapeHtml(home)}"><span class="project-device-option-icon">${folderIcon}</span><span class="project-device-option-text"><strong>${escapeHtml(name)}</strong><small>${escapeHtml(real)}</small></span><span class="project-device-option-state">${selected ? `<span class="project-device-check">${check}</span>` : ''}</span></button>`)
      }
      for (const item of connectionsList()) {
        const selected = connection?.id === item.id
        const status = connectionRuntime[item.id]?.status || 'offline'
        rows.push(`<button class="project-device-option${selected ? ' is-selected' : ''}" type="button" role="option" aria-selected="${selected}" data-guide-conn="${escapeHtml(item.id)}"><span class="project-device-option-icon">${serverIcon}</span><span class="project-device-option-text"><strong>${escapeHtml(folderBaseName('~/.dsh') || item.name)}</strong><small>${escapeHtml(connectionTarget(item))}</small></span><span class="project-device-option-state">${projectDeviceStatusMark(status)}${selected ? `<span class="project-device-check">${check}</span>` : ''}</span></button>`)
      }
    }
    rows.push(`<button class="project-device-option is-add" type="button" role="option" data-guide-create><span class="project-device-option-icon"><svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-folder-plus"/></svg></span><span class="project-device-option-text"><strong>${escapeHtml(t('创建项目'))}</strong></span></button>`)
    rows.push(`<button class="project-device-option is-manage" type="button" role="option" data-guide-manage><span class="project-device-option-icon"><svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-sliders-horizontal"/></svg></span><span class="project-device-option-text"><strong>${escapeHtml(t('管理目录'))}</strong></span></button>`)
    launchGuideDirListEl.innerHTML = rows.join('')
    launchGuideDeviceEl.innerHTML = [
      `<option value="local">${escapeHtml(t('此电脑'))}</option>`,
      ...connectionsList().map((item) => `<option value="conn:${escapeHtml(item.id)}">${escapeHtml(projectDeviceLabel(item))}</option>`),
    ].join('')
    launchGuideDeviceEl.value = launchGuideConnectionId ? `conn:${launchGuideConnectionId}` : 'local'

    let label
    if (connection) {
      label = `${folderBaseName('~/.dsh') || '.dsh'} · ${connectionTarget(connection)}`
    } else if (homeIsolation) {
      if (!customHome) {
        label = `${t('自动新建')} · ${suggestIsolatedHome() || t('数据目录')}`
      } else {
        const title = pluginHomeName(customHome, '') || folderBaseName(customHome) || t('本机')
        label = title && title !== customHome ? `${title} · ${customHome}` : customHome
      }
    } else if (launchIsolation === 'custom' && launchHomeAutoNew) {
      label = `${t('自动新建')} · ${localHome || suggestIsolatedHome() || t('数据目录')}`
    } else {
      const real = localHome || state.dshHome || '~/.dsh'
      label = (pluginHomeName(real, '') || folderBaseName(real) || t('本机')) + (real && real !== (pluginHomeName(real, '') || folderBaseName(real)) ? ` · ${real}` : '')
    }
    // 一旦画成真实目录就不再是静态文案，去掉标记免得切语言时被 applyLang 打回「此电脑」
    if (launchGuideDirLabelEl.dataset) delete launchGuideDirLabelEl.dataset.i18n
    launchGuideDirLabelEl.textContent = label
    launchGuideDirIconEl.querySelector('use')?.setAttribute('href', connection ? '/icons.svg#lucide-server' : '/icons.svg#lucide-folder')
    const pickedStatus = connection ? connectionRuntime[connection.id]?.status : ''
    launchGuideDirStatusEl.hidden = !pickedStatus || pickedStatus === 'offline'
    launchGuideDirStatusEl.className = `project-device-status project-device-dot${pickedStatus === 'online' ? ' is-online' : pickedStatus === 'preparing' ? ' is-preparing' : pickedStatus === 'error' ? ' is-error' : ''}`

    const remote = guideTargetIsRemote()
    if (launchGuideDeviceFieldEl) launchGuideDeviceFieldEl.hidden = copyMode
    if (launchGuideWslHomeFieldEl) launchGuideWslHomeFieldEl.hidden = copyMode || !remote || launchIsolation !== 'home'
    if (launchGuideDirFieldEl) launchGuideDirFieldEl.hidden = copyMode || remote || launchIsolation !== 'home'
    if (launchGuideTargetHintEl) {
      const hint = !copyMode && remote && !connection
        ? t('先选择一个用户目录。')
        : !copyMode && remote && connectionRuntime[connection.id]?.status !== 'online'
          ? t('{device} 还没连接，先在设置 → 远程里连上。', { device: connectionTarget(connection) })
          : ''
      launchGuideTargetHintEl.hidden = !hint
      launchGuideTargetHintEl.textContent = hint
    }
    if (launchGuideWslHomeEl && !copyMode && remote && launchIsolation === 'home') {
      launchGuideWslHomeEl.placeholder = guideRemoteHomeDefault()
    }
    syncGuideWslFields()
  }

  let launchGuideDirAnchorEl = null
  let launchCopyCandidates = []
  // 点在「继承已有实例」后，同一张实例下拉暂时改列可继承的来源；不另弹三栏选择窗。
  let launchInheritPickMode = false
  let launchCopyResize = null

  /** 浮动下拉面板通用定位：首帧绘制前同步量取高度并决定向下或向上展开，避免先弹出再翻转闪动。 */
  function alignFloatingPanel(panelEl, anchorEl) {
    if (!panelEl || !anchorEl) return
    const place = () => {
      if (panelEl.hidden) return
      const rect = anchorEl.getBoundingClientRect()
      const width = Math.min(Math.max(320, rect.width || 320), window.innerWidth - 24)
      panelEl.style.width = `${width}px`
      panelEl.style.left = `${Math.max(12, Math.min(rect.left, window.innerWidth - width - 12))}px`
      const height = panelEl.offsetHeight
      const below = window.innerHeight - rect.bottom - 12
      const above = rect.top - 12
      const openAbove = below < height + 6 && above > below
      const top = openAbove ? rect.top - height - 6 : rect.bottom + 6
      panelEl.dataset.placement = openAbove ? 'top' : 'bottom'
      panelEl.style.top = `${Math.max(12, Math.min(top, window.innerHeight - height - 12))}px`
    }
    place()
    requestAnimationFrame(() => {
      if (!panelEl || panelEl.hidden) return
      place()
    })
  }

  /** 面板和触发器同宽：布局晚一拍变过（滚动条出现/消失）也要再对齐一次。 */
  function alignLaunchGuideDirPanel() {
    alignFloatingPanel(launchGuideDirPanelEl, launchGuideDirAnchorEl || launchGuideDirTriggerEl)
  }

  function alignLaunchCopyPanel() {
    alignFloatingPanel(launchCopyPanelEl, launchCopyAnchorEl || launchCopyPickEl)
  }

  let launchGuideDirResize = null
  function openLaunchGuideDirPanel(anchorEl = launchGuideDirTriggerEl) {
    const anchor = anchorEl || launchGuideDirTriggerEl
    if (!launchGuideDirPanelEl || !launchGuideDirPanelEl.hidden || !anchor) return
    closeLaunchCopyPanel()
    launchGuideDirAnchorEl = anchor
    paintGuideTarget()
    launchGuideDirPanelEl.hidden = false
    anchor.setAttribute('aria-expanded', 'true')
    alignLaunchGuideDirPanel()
    if (typeof ResizeObserver === 'function' && !launchGuideDirResize) {
      launchGuideDirResize = new ResizeObserver(() => {
        if (launchGuideDirPanelEl && !launchGuideDirPanelEl.hidden) alignLaunchGuideDirPanel()
      })
      launchGuideDirResize.observe(anchor)
    }
  }

  function closeLaunchGuideDirPanel() {
    if (!launchGuideDirPanelEl || launchGuideDirPanelEl.hidden) return
    launchGuideDirPanelEl.hidden = true
    launchGuideDirTriggerEl?.setAttribute('aria-expanded', 'false')
    launchEnvPickEl?.setAttribute('aria-expanded', 'false')
    launchGuideDirAnchorEl = null
    launchGuideDirResize?.disconnect()
    launchGuideDirResize = null
  }

  /** 汇总本机默认目录、已登记目录及已保存远端启动项中可供复制的实例列表。 */
  function collectLaunchCopyItems() {
    const items = []
    const seen = new Set()
    const defaultHome = state.dshHome || ''
    const addItem = (home, profile, realHome, remote = false, label = '', versionLabel = '', envId = '') => {
      const cleanProfile = String(profile || '').trim()
      if (!cleanProfile) return
      const normHome = remote ? String(home || '') : normalizeHomePath(home || defaultHome)
      // 实例是独立对象：下拉按实例 id 去重，不能因为两个实例推导出同一个参考配置就吞掉其中一个
      // （新建的空实例以前全回退成 web，下拉里只看到 web、看不到刚新建的实例）。
      const key = envId ? `env:${envId}` : `${normHome}\0${cleanProfile}`
      if (seen.has(key)) return
      seen.add(key)
      items.push({ home: home || '', profile: cleanProfile, ...(envId ? { envId } : {}), label: String(label || cleanProfile), realHome: realHome || '~/.dsh', remote, versionLabel: String(versionLabel || '') })
    }
    const missingHomes = []
    const hasEnvList = typeof environmentState !== 'undefined' && Array.isArray(environmentState?.list)
    if (hasEnvList) {
      // 本机实例以「实例管理」里的清单为准，已删除实例留下的孤立目录不混进下拉框
      for (const env of environmentState.list) {
        const home = env.targetHome || defaultHome
        let versionLabel = ''
        if (env.dshVersion) {
          const channelKey = env.updateChannel || 'official'
          const channelName = (typeof UPDATE_CHANNEL_NAMES === 'object' && UPDATE_CHANNEL_NAMES?.[channelKey])
            || (channelKey === 'alpha' ? 'Alpha' : channelKey === 'rc' ? 'RC' : '正式版')
          versionLabel = env.dshVersion === 'auto'
            ? t('自动（{channel}）', { channel: t(channelName) })
            : String(env.dshVersion)
        }
        addItem(home, env.profileHint || env.targetProfile || env.name || env.id, home || '~/.dsh', false, env.name || env.profileHint || env.targetProfile || env.id, versionLabel, env.id)
      }
    } else {
      const defaultWeb = (Array.isArray(state.webProfiles) && state.webProfiles.length ? state.webProfiles : (state.profiles || [])).map(String)
      for (const profile of defaultWeb) addItem(defaultHome, profile, defaultHome || '~/.dsh', false)
      for (const [home] of homeOptions('')) {
        const webKey = Object.keys(state.webProfilesByHome || {}).find((item) => sameHomePath(item, home))
        const allKey = Object.keys(state.profilesByHome || {}).find((item) => sameHomePath(item, home))
        const knownList = webKey ? state.webProfilesByHome[webKey] : allKey ? state.profilesByHome[allKey] : null
        if (Array.isArray(knownList)) {
          for (const profile of knownList) addItem(home, profile, home, false)
        } else {
          missingHomes.push(home)
        }
      }
    }
    for (const entry of launchEntries()) {
      if (entry.backend === 'wsl' || entry.backend === 'ssh') {
        const remoteHomeKey = launchHomeOf(entry)
        const conn = remoteHomeKey ? connectionForHomeKey(remoteHomeKey) : null
        addItem(remoteHomeKey, entry.profile, connectionTarget(conn) || remoteHomeKey, true)
      } else if (!hasEnvList && entry.dshHome) {
        addItem(entry.dshHome, entry.profile, entry.dshHome, false)
      }
    }
    if (launchCopySource?.profile && (!hasEnvList || connectionForHomeKey(launchCopySource.home || ''))) {
      const srcHome = launchCopySource.home || ''
      const srcConn = srcHome ? connectionForHomeKey(srcHome) : null
      addItem(srcHome, launchCopySource.profile, srcConn ? (connectionTarget(srcConn) || srcHome) : (srcHome || defaultHome || '~/.dsh'), Boolean(srcConn))
    }
    return { items, missingHomes }
  }

  function paintLaunchCopyList() {
    if (!launchCopyListEl) return
    const { items, missingHomes } = collectLaunchCopyItems()
    launchCopyCandidates = items
    const packageIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-package"/></svg>'
    const serverIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-server"/></svg>'
    const check = '<svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-check"/></svg>'
    const defaultHome = state.dshHome || ''
    const forCustomEnv = typeof launchCopyAnchorEl !== 'undefined' && typeof launchEnvironmentPickEl !== 'undefined' && launchCopyAnchorEl === launchEnvironmentPickEl
    const activeRemote = forCustomEnv && typeof launchBackendIsRemote === 'function' && launchBackendIsRemote()
    const activeConn = activeRemote && typeof connectionById === 'function' ? connectionById(launchConnectionIdEl?.value || '') : null
    const activeHome = !forCustomEnv
      ? ''
      : activeRemote
        ? (activeConn ? connectionHomeKey(activeConn, launchRemoteHomeEl?.value.trim() || launchWslHomeEl?.value.trim() || '~/.dsh') : '')
        : (launchDshHomeEl?.value.trim() || defaultHome)
    const activeProfile = forCustomEnv ? (typeof launchProfile !== 'undefined' ? launchProfile : 'web') : ''
    const inheritSourceMode = Boolean(forCustomEnv && typeof launchInheritPickMode !== 'undefined' && launchInheritPickMode)
    const canAuto = forCustomEnv && !activeRemote && !(typeof editingLaunchId !== 'undefined' && editingLaunchId)
    const mode = typeof launchProfileMode !== 'undefined' ? launchProfileMode : 'existing'
    const newSelected = canAuto && mode === 'new'
    const inheritSelected = canAuto && mode === 'copy'
    // 同目录的多个实例可能共用 web。勾选跟着实例 id 走，只有旧配置或远端没有 id 时才按路径回退。
    const current = !forCustomEnv || inheritSourceMode ? launchCopySource
      : newSelected || inheritSelected ? null
        : { home: activeHome, profile: activeProfile, envId: activeRemote ? '' : document.getElementById('launchEnvironment')?.value }
    const selectedItem = current && items.find((item) => {
      if (current.envId) return item.envId === current.envId
      return item.profile === current.profile && (item.remote
        ? item.home === current.home
        : sameHomePath(item.home || defaultHome, current.home || defaultHome))
    })
    const indexedItems = items.map((item, index) => ({ item, index }))
    const visibleItems = inheritSourceMode ? indexedItems.filter(({ item }) => !item.remote) : indexedItems
    const rowsHtml = visibleItems.map(({ item, index }) => {
      const selected = item === selectedItem
      const subtext = forCustomEnv && item.versionLabel ? `${item.versionLabel} · ${item.realHome}` : item.realHome
      return `<button class="project-device-option${selected ? ' is-selected' : ''}" type="button" role="option" aria-selected="${selected}" data-copy-index="${index}"><span class="project-device-option-icon">${item.remote ? serverIcon : packageIcon}</span><span class="project-device-option-text"><strong>${escapeHtml(item.label || item.profile)}</strong><small>${escapeHtml(subtext)}</small></span><span class="project-device-option-state">${selected ? `<span class="project-device-check">${check}</span>` : ''}</span></button>`
    }).join('')
    const manageHtml = `<button class="project-device-option is-add" type="button" role="option" data-env-manage="1"><span class="project-device-option-icon"><svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-sliders-horizontal"/></svg></span><span class="project-device-option-text"><strong>${escapeHtml(t('管理实例'))}</strong></span></button>`
    // 自定义表单里，实例下拉不只是挑现成的：还能新建一个空配置，或继承（复制）已有实例。
    // 编辑已有启动项时只允许换现成实例；远端由连接 / 远端 core 管，不在这里自动建本地配置。
    const plusIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-plus"/></svg>'
    const copyIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-copy"/></svg>'
    const autoHtml = canAuto
      ? `<button class="project-device-option is-add${newSelected ? ' is-selected' : ''}" type="button" role="option" aria-selected="${newSelected}" data-env-new="1"><span class="project-device-option-icon">${plusIcon}</span><span class="project-device-option-text"><strong>${escapeHtml(t('自动新建'))}</strong><small>${escapeHtml(t('新建一份空配置'))}</small></span><span class="project-device-option-state">${newSelected ? `<span class="project-device-check">${check}</span>` : ''}</span></button>` +
        `<button class="project-device-option is-add${inheritSelected ? ' is-selected' : ''}" type="button" role="option" aria-selected="${inheritSelected}" data-env-inherit="1"><span class="project-device-option-icon">${copyIcon}</span><span class="project-device-option-text"><strong>${escapeHtml(t('继承已有实例'))}</strong><small>${escapeHtml(t('复制插件与配置，会话不跟过来'))}</small></span><span class="project-device-option-state">${inheritSelected ? `<span class="project-device-check">${check}</span>` : ''}</span></button>`
      : ''
    if (inheritSourceMode) {
      const backIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-arrow-left"/></svg>'
      const titleHtml = `<button class="project-device-option is-add" type="button" role="option" data-env-inherit-back="1"><span class="project-device-option-icon">${backIcon}</span><span class="project-device-option-text"><strong>${escapeHtml(t('选择要继承的实例'))}</strong><small>${escapeHtml(t('返回'))}</small></span></button>`
      const emptyHtml = visibleItems.length ? '' : `<p class="hint project-device-empty">${escapeHtml(t('还没有可继承的实例'))}</p>`
      launchCopyListEl.innerHTML = titleHtml + emptyHtml + rowsHtml + manageHtml
      return missingHomes
    }
    launchCopyListEl.innerHTML = autoHtml + rowsHtml + manageHtml
    return missingHomes
  }

  function openLaunchCopyPanel(anchorEl = launchCopyPickEl) {
    const anchor = anchorEl || launchCopyPickEl
    if (!launchCopyPanelEl || !launchCopyPanelEl.hidden || !anchor) return
    closeLaunchGuideDirPanel()
    launchCopyAnchorEl = anchor
    launchInheritPickMode = false
    const missingHomes = paintLaunchCopyList()
    launchCopyPanelEl.hidden = false
    anchor.setAttribute('aria-expanded', 'true')
    alignLaunchCopyPanel()
    if (typeof ResizeObserver === 'function' && !launchCopyResize) {
      launchCopyResize = new ResizeObserver(() => {
        if (launchCopyPanelEl && !launchCopyPanelEl.hidden) alignLaunchCopyPanel()
      })
      launchCopyResize.observe(anchor)
    }
    if (missingHomes?.length) {
      void Promise.allSettled(missingHomes.map(async (home) => {
        const data = await getJson(`/api/launch-home/profiles?home=${encodeURIComponent(home)}`)
        const real = data?.home || home
        state.profilesByHome = { ...(state.profilesByHome || {}), [real]: Array.isArray(data?.profiles) ? data.profiles : [] }
        state.webProfilesByHome = { ...(state.webProfilesByHome || {}), [real]: Array.isArray(data?.webProfiles) ? data.webProfiles : (Array.isArray(data?.profiles) ? data.profiles : []) }
      })).then(() => {
        if (launchCopyPanelEl && !launchCopyPanelEl.hidden) {
          paintLaunchCopyList()
          alignLaunchCopyPanel()
        }
      })
    }
  }

  function closeLaunchCopyPanel() {
    if (!launchCopyPanelEl || launchCopyPanelEl.hidden) return
    launchCopyPanelEl.hidden = true
    launchCopyPickEl?.setAttribute('aria-expanded', 'false')
    launchEnvironmentPickEl?.setAttribute('aria-expanded', 'false')
    launchCopyAnchorEl = null
    launchInheritPickMode = false
    launchCopyResize?.disconnect()
    launchCopyResize = null
  }

  launchCopyListEl?.addEventListener('click', (event) => {
    const createProfile = event.target.closest?.('[data-env-new]')
    if (createProfile) {
      closeLaunchCopyPanel()
      setLaunchProfileMode('new')
      return
    }
    const inheritBack = event.target.closest?.('[data-env-inherit-back]')
    if (inheritBack) {
      event.stopPropagation()
      launchInheritPickMode = false
      paintLaunchCopyList()
      alignLaunchCopyPanel()
      return
    }
    const inherit = event.target.closest?.('[data-env-inherit]')
    if (inherit) {
      event.stopPropagation()
      launchInheritPickMode = true
      paintLaunchCopyList()
      alignLaunchCopyPanel()
      return
    }
    const manage = event.target.closest?.('[data-env-manage]')
    if (manage) {
      closeLaunchCopyPanel()
      void (async () => {
        if (!launchDialogEl.hidden) await closeLaunchEditor()
        if (typeof environmentState !== 'undefined') environmentState.closeDetail?.()
        await showPane('environments')
      })()
      return
    }
    const option = event.target.closest?.('[data-copy-index]')
    if (!option) return
    const item = launchCopyCandidates[Number(option.dataset.copyIndex)]
    if (!item) return
    const forCustomEnv = launchCopyAnchorEl === launchEnvironmentPickEl
    const sourcePick = forCustomEnv && launchInheritPickMode
    closeLaunchCopyPanel()
    if (!forCustomEnv || sourcePick) {
      launchCopySource = { home: item.remote ? item.home : (item.home || state.dshHome || ''), profile: item.profile, envId: item.envId }
    }
    if (sourcePick) {
      applyInheritedLaunchSource()
      paintLaunchEnvironmentPick()
      paintLaunchEnvTrigger()
      return
    }
    if (forCustomEnv) {
      launchHomeAutoNew = false
      resetLaunchProfileAutoMode()
      const envSelect = document.getElementById('launchEnvironment')
      if (item.remote) {
        const conn = connectionForHomeKey(item.home)
        const parsed = parseSshHomeKey(item.home) || parseWslHomeKey(item.home)
        if (envSelect) envSelect.value = ''
        if (conn && parsed) applyRemotePickerToLaunchForm(conn, parsed.home, item.profile)
      } else {
        if (launchBackendIsRemote()) setLaunchBackend('local')
        const targetHome = item.home || state.dshHome || ''
        const nextHome = sameHomePath(targetHome, state.dshHome || '') ? '' : (item.home || '')
        if (!sameHomePath(nextHome || state.dshHome || '', launchDshHomeEl?.value.trim() || state.dshHome || '')) {
          paintLaunchHomes(nextHome)
          if (launchDshHomeEl) launchDshHomeEl.value = nextHome
        }
        const matchedEnv = typeof environmentState !== 'undefined' && Array.isArray(environmentState?.list)
          ? ((item.envId && environmentState.list.find((env) => env.id === item.envId))
            || environmentState.list.find((env) => (env.profileHint || env.targetProfile || env.name) === item.profile && sameHomePath(env.targetHome || state.dshHome || '', targetHome))
            || environmentState.list.find((env) => (env.profileHint || env.targetProfile || env.name) === item.profile))
          : null
        if (envSelect) {
          envSelect.value = matchedEnv?.id || ''
          envSelect.onchange?.()
        }
        setLaunchProfile(item.profile)
      }
      paintLaunchEnvironmentPick()
      paintLaunchEnvTrigger()
      return
    }
    paintLaunchCopy()
    fillCopyProfileName()
    fillGuidedLaunchName()
    paintLaunchIsolation()
  })

  function selectGuideLocalHome(home) {
    launchGuideConnectionId = ''
    launchGuideBackend = 'local'
    const clean = String(home || '')
    if (launchIsolation === 'home') {
      if (launchHomeCustomEl) {
        launchHomeCustomEl.value = clean
        paintLaunchHomeCustom()
      }
      void refreshCopyTargetProfiles()
    } else if (launchDshHomeEl) {
      launchDshHomeEl.value = clean
    }
    if (launchConnectionIdEl) launchConnectionIdEl.value = ''
    if (launchRemoteHomeEl) launchRemoteHomeEl.value = ''
    versionScopeState = null
    launchWslProfiles = []
    paintGuideTarget()
    if (typeof syncLaunchRemoteEnvironment === 'function') syncLaunchRemoteEnvironment()
    fillGuidedLaunchName()
    paintLaunchIsolation()
  }

  launchGuideDirTriggerEl?.addEventListener('click', (event) => {
    event.stopPropagation()
    if (launchGuideDirPanelEl?.hidden) openLaunchGuideDirPanel(launchGuideDirTriggerEl)
    else closeLaunchGuideDirPanel()
  })
  launchGuideDirListEl?.addEventListener('click', (event) => {
    const autoHome = event.target.closest?.('[data-guide-new-home]')
    if (autoHome) { closeLaunchGuideDirPanel(); selectCustomAutoLaunchHome(); return }
    const create = event.target.closest?.('[data-guide-create]')
    if (create) { closeLaunchGuideDirPanel(); openProjectDialog(); return }
    const manage = event.target.closest?.('[data-guide-manage]')
    if (manage) { closeLaunchGuideDirPanel(); openPluginHomesDialog(); return }
    const local = event.target.closest?.('[data-guide-home]')
    if (local) {
      if (launchIsGuided()) selectGuideLocalHome(local.dataset.guideHome)
      else void applyPickerToLaunchForm({ home: local.dataset.guideHome, profile: launchProfile || 'web' })
      closeLaunchGuideDirPanel()
      return
    }
    const remote = event.target.closest?.('[data-guide-conn]')
    if (!remote) return
    const connection = connectionById(remote.dataset.guideConn)
    launchHomeAutoNew = false
    if (!launchIsGuided()) resetLaunchProfileAutoMode()
    if (launchIsGuided()) {
      setLaunchGuideDevice(`conn:${remote.dataset.guideConn}`)
    } else if (connection) {
      applyRemotePickerToLaunchForm(connection, '~/.dsh', launchProfile || 'web')
      if (typeof syncLaunchRemoteEnvironment === 'function') syncLaunchRemoteEnvironment()
    }
    closeLaunchGuideDirPanel()
    if (connection && connectionRuntime[connection.id]?.status !== 'online') {
      void startConnectionPrepare(connection.id)
      // 连接 / 安装可能还要用户确认：连上后自动把远端 Profile 和版本读回来，不用再选一次。
      void (async () => {
        const startedAt = Date.now()
        while (Date.now() - startedAt < 180000) {
          await new Promise((resolve) => setTimeout(resolve, 800))
          if (launchIsGuided()) {
            if (launchGuideConnectionId !== connection.id) return
          } else if ((launchConnectionIdEl?.value || '') !== connection.id) return
          const status = connectionRuntime[connection.id]?.status
          if (status === 'online') {
            if (launchIsGuided()) reloadGuideScope()
            else applyRemotePickerToLaunchForm(connection, '~/.dsh', launchProfile || 'web')
            if (typeof loadLaunchRemoteEnvironments === 'function') void loadLaunchRemoteEnvironments(connection.id, { force: true })
            return
          }
          if (!['preparing', 'awaiting-install'].includes(status)) return
        }
      })()
    }
  })
  document.addEventListener('click', (event) => {
    if (launchGuideDirPanelEl && !launchGuideDirPanelEl.hidden) {
      if (!launchGuideDirPanelEl.contains(event.target) && !launchGuideDirTriggerEl?.contains(event.target) && !launchEnvPickEl?.contains(event.target)) {
        closeLaunchGuideDirPanel()
      }
    }
    if (launchCopyPanelEl && !launchCopyPanelEl.hidden) {
      if (!launchCopyPanelEl.contains(event.target) && !launchCopyPickEl?.contains(event.target) && !launchEnvironmentPickEl?.contains(event.target)) {
        closeLaunchCopyPanel()
      }
    }
  })
  window.addEventListener('resize', () => {
    if (launchGuideDirPanelEl && !launchGuideDirPanelEl.hidden) alignLaunchGuideDirPanel()
    if (launchCopyPanelEl && !launchCopyPanelEl.hidden) alignLaunchCopyPanel()
  })

  function setLaunchGuideDevice(value) {
    const picked = String(value || '')
    const connection = picked.startsWith('conn:') ? connectionById(picked.slice(5)) : null
    launchGuideConnectionId = connection?.id || ''
    launchGuideBackend = connection?.kind === 'ssh' ? 'ssh' : connection?.kind === 'wsl' ? 'wsl' : 'local'
    if (!connection) {
      // 切回本机：远端 state 不再参与自动版本和兼容性检查。
      versionScopeState = null
      launchWslProfiles = []
    }
    paintGuideTarget()
    reloadGuideScope()
    if (typeof syncLaunchRemoteEnvironment === 'function') syncLaunchRemoteEnvironment()
    fillGuidedLaunchName()
    paintLaunchIsolation()
  }

  let guideScopeTimer = 0
  /** 引导里的设备 / 目录变了：重读远端 state 和 Profile 列表，再刷新建议名。 */
  function reloadGuideScope() {
    if (!guideTargetIsRemote()) return
    const connection = guideConnection()
    if (!connection || connectionRuntime[connection.id]?.status !== 'online') return
    syncGuideWslFields()
    clearTimeout(guideScopeTimer)
    guideScopeTimer = setTimeout(() => {
      versionScopeState = null
      void loadVersionScopeState().then(() => {
        paintLaunchIsolation()
        if (!launchDialogEl.hidden) render()
      })
      void refreshRemoteProfiles(true).then(() => {
        fillCopyProfileName()
        fillGuidedLaunchName()
        paintLaunchHint()
      })
      if (typeof loadLaunchRemoteEnvironments === 'function') void loadLaunchRemoteEnvironments(connection.id)
    }, 200)
  }

  if (typeof launchGuideWslHomeEl !== 'undefined' && launchGuideWslHomeEl) {
    launchGuideWslHomeEl.onchange = () => { syncGuideWslFields(); reloadGuideScope() }
    launchGuideWslHomeEl.oninput = () => { syncGuideWslFields() }
  }

  /**
   * 隔离方式三档已收进自定义表单：不论传什么都直接露完整表单。
   * 旧的切档容器还留在 DOM 里（别的脚本还引用这些节点），但整块永久 hidden，
   * 数据目录与实例的新建 / 继承都在自定义表单的下拉里完成。
   */
  function setLaunchIsolation(_mode, creating = true) {
    if (typeof closeLaunchGuideDirPanel === 'function') closeLaunchGuideDirPanel()
    if (typeof closeLaunchCopyPanel === 'function') closeLaunchCopyPanel()
    launchIsolation = 'custom'
    launchIsolationFieldEl.hidden = true
    launchIsolationHeadEl.hidden = true
    launchCustomFieldsEl.hidden = false
    if (launchGuideFieldEl) launchGuideFieldEl.hidden = true
    if (launchProfileCustomEl) launchProfileCustomEl.hidden = false
    launchNameEl.required = true
    launchRecoverEl.hidden = false
    // 「打开启动器时启动」归在高级 tab，新建和编辑都保留，用户点开高级才看得到。
    if (typeof launchAutoLaunchEl !== 'undefined' && launchAutoLaunchEl?.parentElement) launchAutoLaunchEl.parentElement.hidden = false
    if (typeof launchAutoLaunchGuidedEl !== 'undefined' && launchAutoLaunchGuidedEl?.parentElement) launchAutoLaunchGuidedEl.parentElement.hidden = true
    if (typeof syncLaunchRemoteEnvironment === 'function') syncLaunchRemoteEnvironment()
    paintLaunchIsolation()
  }

  /** 说明行：只重画文案（名字输入每敲一个字都要跟着变，别顺带把目录下拉也重铺一遍）。 */
  function paintLaunchHint() {
    // 复制只对引导两档有意义：自定义档本来就是自己挑现成的 Profile，说明行不该提复制
    const copying = launchIsolation !== 'custom' && launchSourceMode === 'copy'
    const copy = copying ? selectedCopy() : null
    const typedName = String(guidedProfileNameEl()?.value || '').trim()
    let hint
    if (copy) {
      // 复制实例会带走插件、补丁层配置以及隔离的技能目录，只有聊天会话历史保持空白
      hint = t('把「{profile}」复制成新的实例「{name}」：插件、配置与技能跟过来，会话不跟。', {
        profile: copy.profile,
        name: typedName || suggestCopyProfile(copy.profile, copyTargetExisting() ?? (guideTargetIsRemote() ? launchWslProfiles : state.profiles)) || t('（待定）'),
      })
    } else if (copying) {
      // 停在复制那档还没选来源：说清下一步，别让人以为直接保存就复制了
      hint = t('先选一个要复制的实例：左边挑用户目录，右边挑实例；复制出来的实例从空白会话开始。')
    } else if (launchIsolation === 'profile') {
      const device = guideConnection()
      hint = device
        ? t('将在 {device} 的 {home} 里新建实例「{name}」：会话与记忆共享，插件、配置与技能独立。', {
          device: connectionLabel(device), home: guideRemoteHomeValue(), name: typedName || suggestIsolatedProfile(),
        })
        : t('将自动新建实例「{name}」：沿用全局 dsh 目录，会话与记忆共享，插件、配置与技能独立。', { name: typedName || suggestIsolatedProfile() })
    } else if (launchIsolation === 'home') {
      const device = guideConnection()
      hint = device
        ? t('将在 {device} 新建独立目录 {home}：会话、记忆、插件与配置全部独立。', {
          device: connectionLabel(device), home: guideRemoteHomeValue(),
        })
        : t('将自动新建独立目录：会话、记忆、插件与配置全部独立。')
    } else {
      hint = t('版本、端口、用户目录和实例都在这里手动选。')
    }
    if (launchIsolationHintEl.textContent === hint) return
    launchIsolationHintEl.textContent = hint
    // 换档时说明行淡入一下，文字别硬跳；测试沙箱里的元素桩没有 classList 就不做动画。
    if (launchIsolationHintEl.classList) {
      launchIsolationHintEl.classList.remove('isolation-hint-in')
      void launchIsolationHintEl.offsetWidth
      launchIsolationHintEl.classList.add('isolation-hint-in')
    }
  }

  /** tab 选中态、说明行一起刷新（切界面语言后 hint 也要跟着重画）。 */
  function paintLaunchIsolation() {
    // 胶囊浮块靠 data-active 平移过去：赋给底槽，别让每档 tab 自己画底（浮块会被盖住）。
    const tabsEl = document.getElementById('launchIsolationTabs')
    if (tabsEl?.dataset) tabsEl.dataset.active = launchIsolation
    // 只认带 data-isolation 的那三个：下面还有一排两档 tab，别把它的选中态一起改掉
    for (const tab of document.querySelectorAll('.launch-isolation-tab[data-isolation]')) {
      tab.setAttribute('aria-selected', String(tab.dataset.isolation === launchIsolation))
    }
    // 引导里的目录是登记目录的下拉，第一项「自动新建」：每次重画时把建议路径算进文案里
    paintLaunchHomeCustom()
    // 运行位置（本机 / WSL）以及 WSL 的发行版 / 用户 / 用户目录
    if (launchIsolation !== 'custom' && !editingLaunchId) paintGuideTarget()
    // 名字输入框留空时用占位符把「自动会取什么」亮出来（自动新建 / 继承按当前目录重算）
    if (launchProfileCustomEl) {
      if (launchProfileMode !== 'existing') syncCustomLaunchProfileName()
      else launchProfileCustomEl.placeholder = t('留空自动取名')
    }
    if (launchHomeProfileEl) launchHomeProfileEl.placeholder = t('实例名称，留空用 web')
    // 复制来源按钮的文案也跟着刷新（切语言、换了来源都要重画）
    paintLaunchCopy()
    paintLaunchHint()
  }

  // 自定义表单的配置名输入要同步新建方式对应的建议名 / 提示与启动项名；
  // 隐藏的旧引导输入仍按旧逻辑维护，免得其他脚本读到旧值。
  for (const input of [launchProfileCustomEl, launchHomeProfileEl]) {
    if (!input) continue
    input.oninput = input === launchProfileCustomEl
      ? () => {
        if (launchProfileMode === 'existing') return
        syncCustomLaunchProfileName()
        paintLaunchHint()
      }
      : () => {
        fillGuidedLaunchName()
        paintLaunchHint()
      }
  }

  // 两排 tab 共用一套处理：先看是不是第二排（data-source），否则按隔离方式那排处理。
  // 切档条在滚动区外（#launchIsolationHead），第二排 tab 留在引导区里，两块都接这个处理器。
  const onLaunchIsolationClick = (event) => {
    const source = event.target.closest?.('.launch-source-tab')
    if (source) {
      setLaunchSource(source.dataset.source)
      return
    }
    const tab = event.target.closest?.('.launch-isolation-tab[data-isolation]')
    if (!tab) return
    setLaunchIsolation(tab.dataset.isolation)
    // 三档已经合并，这个隐藏容器里的点击不再需要记档位。
  }
  launchIsolationFieldEl.onclick = onLaunchIsolationClick
  launchIsolationHeadEl.onclick = onLaunchIsolationClick

  /**
   * 会话隔离折叠里的目录下拉：和「自定义」那档一样是登记目录的下拉，只是第一项换成「自动新建」。
   * 这样不用为了开一个隔离环境先去「管理目录」里把目录加好；要指定已有目录直接选。
   */
  function paintLaunchHomeCustom() {
    const current = launchHomeCustomEl.value
    const auto = t('自动新建（{path}）', { path: suggestIsolatedHome() || t('数据目录') })
    const options = [`<option value="">${escapeHtml(auto)}</option>`]
    // homeOptions 给的是 Map：必须按 [路径, 名字] 解构，直接迭代拿到的是那一对数组，
    // String([home, name]) 会拼成「路径,名字」，选中的目录就成了一个带逗号的新路径。
    for (const [home, name] of homeOptions(current)) {
      options.push(`<option value="${escapeHtml(home)}">${escapeHtml(homeOptionLabel(home, name))}</option>`)
    }
    options.push(`<option value="${PLUGIN_HOME_MANAGE}">${escapeHtml(t('管理目录…'))}</option>`)
    launchHomeCustomEl.innerHTML = options.join('')
    // 当前值不在候选里（大模型换过目录等）时回落到「自动新建」，别让下拉显示一个选不中的值
    launchHomeCustomEl.value = current === PLUGIN_HOME_MANAGE ? '' : current
    syncUiSelect(launchHomeCustomEl)
  }

  // 选「管理目录…」：打开目录管理弹窗，选完加完回来再重画（changePluginHomeList 里会叫 paintLaunchHomeCustom）
  launchHomeCustomEl.onchange = () => {
    if (launchHomeCustomEl.value === PLUGIN_HOME_MANAGE) {
      launchHomeCustomEl.value = ''
      paintLaunchHomeCustom()
      // 管理 / 挑选目录统一走三栏选择窗（用户目录 / Profile / 内容），不再用旧的管理目录弹窗。
      void openProfilePicker('form')
      return
    }
    // 换了目标目录：复制建议名要按这个目录里已有的 Profile 重算（见 refreshCopyTargetProfiles）
    void refreshCopyTargetProfiles()
  }

  // ---- 远端启动项的「远端实例（选填）」选择器（WSL / SSH 离线优雅降级） ----
  const remoteLaunchEnvState = {
    connectionId: '',
    selectedId: '',
    list: [],
    loading: false,
    loaded: false,
    error: '',
    seq: 0,
  }
  let launchRemoteEnvFieldEl = null
  let launchRemoteEnvSelectEl = null
  let launchRemoteEnvRefreshEl = null
  let launchRemoteEnvHintEl = null
  let launchRemoteEnvLabelEl = null

  function remoteEnvVersionLabel(env) {
    if (!env) return ''
    if (env.dshVersion === 'auto') {
      const ch = env.updateChannel || 'official'
      const label = (typeof UPDATE_CHANNEL_NAMES === 'object' && UPDATE_CHANNEL_NAMES?.[ch]) || ch
      return t('自动（{channel}）', { channel: t(label) })
    }
    return String(env.dshVersion || '')
  }

  function ensureLaunchRemoteEnvField() {
    if (launchRemoteEnvFieldEl) return launchRemoteEnvFieldEl
    const host = document.getElementById('launchCustomFields') || document.getElementById('launchSourceNamePanel')
    if (!host) return null
    const field = document.createElement('div')
    field.className = 'home-field launch-remote-env-field'
    field.id = 'launchRemoteEnvField'
    field.hidden = true
    field.innerHTML = `
      <label for="launchRemoteEnvSelect" id="launchRemoteEnvLabel">${escapeHtml(t('远端实例（选填）'))}</label>
      <div class="control-row launch-remote-env-row">
        <select id="launchRemoteEnvSelect" aria-label="${escapeHtml(t('远端实例（选填）'))}"></select>
        <button class="ghost icon-btn" id="launchRemoteEnvRefresh" type="button" title="${escapeHtml(t('重新读取'))}" aria-label="${escapeHtml(t('重新读取'))}"><svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-refresh-cw"/></svg></button>
      </div>
      <p class="hint" id="launchRemoteEnvHint" hidden></p>
    `
    host.appendChild(field)
    launchRemoteEnvFieldEl = field
    launchRemoteEnvSelectEl = field.querySelector('#launchRemoteEnvSelect')
    launchRemoteEnvRefreshEl = field.querySelector('#launchRemoteEnvRefresh')
    launchRemoteEnvHintEl = field.querySelector('#launchRemoteEnvHint')
    launchRemoteEnvLabelEl = field.querySelector('#launchRemoteEnvLabel')
    if (launchRemoteEnvSelectEl) {
      launchRemoteEnvSelectEl.onchange = () => {
        remoteLaunchEnvState.selectedId = launchRemoteEnvSelectEl.value || ''
      }
    }
    if (launchRemoteEnvRefreshEl) {
      launchRemoteEnvRefreshEl.onclick = () => {
        if (remoteLaunchEnvState.connectionId) {
          void loadLaunchRemoteEnvironments(remoteLaunchEnvState.connectionId, { force: true })
        }
      }
    }
    return field
  }

  function mountLaunchRemoteEnvField(guided) {
    const field = ensureLaunchRemoteEnvField()
    if (!field) return
    const targetParent = guided
      ? document.getElementById('launchSourceNamePanel')
      : document.getElementById('launchCustomFields')
    if (!targetParent) return
    const anchor = guided
      ? document.getElementById('launchGuideTargetHint')
      : document.getElementById('launchEnvironmentField')
    if (anchor && anchor.parentElement === targetParent && typeof targetParent.insertBefore === 'function') {
      if (field.previousSibling !== anchor) targetParent.insertBefore(field, anchor.nextSibling)
    } else if (field.parentElement !== targetParent) {
      targetParent.appendChild(field)
    }
  }

  function paintLaunchRemoteEnvField() {
    if (!launchRemoteEnvFieldEl) return
    const connId = remoteLaunchEnvState.connectionId
    if (!connId) {
      launchRemoteEnvFieldEl.hidden = true
      return
    }
    launchRemoteEnvFieldEl.hidden = false
    if (launchRemoteEnvLabelEl) launchRemoteEnvLabelEl.textContent = t('远端实例（选填）')
    if (launchRemoteEnvSelectEl) {
      launchRemoteEnvSelectEl.setAttribute('aria-label', t('远端实例（选填）'))
      const selectedId = remoteLaunchEnvState.selectedId || ''
      const options = [`<option value="">${escapeHtml(t('不指定实例（按远端默认）'))}</option>`]
      const list = Array.isArray(remoteLaunchEnvState.list) ? remoteLaunchEnvState.list : []
      for (const item of list) {
        const ver = remoteEnvVersionLabel(item)
        const text = ver ? `${item.name || item.id} · ${ver}` : (item.name || item.id)
        options.push(`<option value="${escapeHtml(item.id)}">${escapeHtml(text)}</option>`)
      }
      if (selectedId && !list.some((item) => item.id === selectedId)) {
        options.push(`<option value="${escapeHtml(selectedId)}">${escapeHtml(t('当前远端实例（离线保留）：{id}', { id: selectedId }))}</option>`)
      }
      launchRemoteEnvSelectEl.innerHTML = options.join('')
      launchRemoteEnvSelectEl.value = selectedId
      launchRemoteEnvSelectEl.disabled = remoteLaunchEnvState.loading
    }
    if (launchRemoteEnvRefreshEl) {
      launchRemoteEnvRefreshEl.disabled = remoteLaunchEnvState.loading
      launchRemoteEnvRefreshEl.title = launchRemoteEnvRefreshEl.ariaLabel = t('重新读取')
    }
    if (launchRemoteEnvHintEl) {
      let hint = ''
      if (remoteLaunchEnvState.loading) hint = t('正在读取远端实例…')
      else if (remoteLaunchEnvState.error) hint = remoteLaunchEnvState.error
      else if (remoteLaunchEnvState.loaded && !remoteLaunchEnvState.list.length) hint = t('远端还没有已保存的实例')
      launchRemoteEnvHintEl.hidden = !hint
      launchRemoteEnvHintEl.textContent = hint
    }
  }

  async function fetchRemoteEnvsViaHeader(connectionId) {
    if (typeof globalThis.environmentsUi?.fetchForConnection === 'function') {
      return globalThis.environmentsUi.fetchForConnection(connectionId)
    }
    if (typeof globalThis.fetch === 'function') {
      const res = await globalThis.fetch('/api/environments', {
        cache: 'no-store',
        headers: { 'x-dsh-connection': connectionId },
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        const err = new Error(t(data.error || res.statusText || `HTTP ${res.status}`))
        err.code = data.code || ''
        throw err
      }
      return Array.isArray(data?.environments) ? data.environments : []
    }
    return []
  }

  async function loadLaunchRemoteEnvironments(connectionId, { force = false } = {}) {
    if (!connectionId) return
    const seq = ++remoteLaunchEnvState.seq
    const runtime = typeof connectionRuntime !== 'undefined' && connectionRuntime ? connectionRuntime[connectionId] : null
    if (!force && runtime && runtime.status && runtime.status !== 'online') {
      remoteLaunchEnvState.loading = false
      remoteLaunchEnvState.loaded = false
      remoteLaunchEnvState.list = []
      remoteLaunchEnvState.error = t('远端暂未在线，无法加载实例列表；仍可保存当前设置。')
      paintLaunchRemoteEnvField()
      return
    }
    remoteLaunchEnvState.loading = true
    remoteLaunchEnvState.error = ''
    paintLaunchRemoteEnvField()
    try {
      const list = await fetchRemoteEnvsViaHeader(connectionId)
      if (seq !== remoteLaunchEnvState.seq || remoteLaunchEnvState.connectionId !== connectionId) return
      remoteLaunchEnvState.list = Array.isArray(list) ? list : []
      remoteLaunchEnvState.loaded = true
      remoteLaunchEnvState.loading = false
      remoteLaunchEnvState.error = ''
      paintLaunchRemoteEnvField()
    } catch (error) {
      if (seq !== remoteLaunchEnvState.seq || remoteLaunchEnvState.connectionId !== connectionId) return
      remoteLaunchEnvState.loading = false
      remoteLaunchEnvState.loaded = false
      remoteLaunchEnvState.list = []
      const code = error?.code || ''
      remoteLaunchEnvState.error = (code === 'remote-offline' || code === 'remote-not-prepared')
        ? t('远端暂未在线，无法加载实例列表；仍可保存当前设置。')
        : t('远端实例读取失败：{error}', { error: error?.message || String(error) })
      paintLaunchRemoteEnvField()
    }
  }

  function syncLaunchRemoteEnvironment(entry = null) {
    const guided = typeof launchIsGuided === 'function' && launchIsGuided()
    const isRemote = guided
      ? guideTargetIsRemote()
      : (typeof launchBackendIsRemote === 'function' && launchBackendIsRemote())
    const connId = !isRemote
      ? ''
      : (guided
        ? (launchGuideConnectionId || '')
        : (entry?.connectionId || (typeof launchConnectionIdEl !== 'undefined' ? launchConnectionIdEl?.value : '') || ''))
    if (!connId) {
      remoteLaunchEnvState.connectionId = ''
      remoteLaunchEnvState.selectedId = ''
      remoteLaunchEnvState.list = []
      remoteLaunchEnvState.loading = false
      remoteLaunchEnvState.loaded = false
      remoteLaunchEnvState.error = ''
      if (launchRemoteEnvFieldEl) launchRemoteEnvFieldEl.hidden = true
      return
    }
    mountLaunchRemoteEnvField(guided)
    const connChanged = remoteLaunchEnvState.connectionId !== connId
    remoteLaunchEnvState.connectionId = connId
    if (entry) {
      remoteLaunchEnvState.selectedId = String(entry.environmentId || '')
    } else if (connChanged) {
      remoteLaunchEnvState.selectedId = ''
    }
    if (connChanged || !remoteLaunchEnvState.loaded) {
      remoteLaunchEnvState.list = []
      remoteLaunchEnvState.loaded = false
      void loadLaunchRemoteEnvironments(connId)
    } else {
      paintLaunchRemoteEnvField()
    }
  }

  /**
   * version-manager.js 的远端保存分支不直接带 environmentId；在启动项编辑框打开且提交远端启动项时，
   * 仅对 POST /api/launch-presets 补入用户选中的可选 environmentId（不改动本机请求）。
   */
  function installLaunchRemoteEnvSubmitHook() {
    if (typeof globalThis.fetch !== 'function' || globalThis.fetch.__dshLaunchRemoteEnvWrapped) return
    const prevFetch = globalThis.fetch.bind(globalThis)
    const wrapped = function dshLaunchPresetEnvFetch(input, init) {
      try {
        const method = String(init?.method || 'GET').toUpperCase()
        const rawUrl = typeof input === 'string' ? input : (input?.url || '')
        const dlgOpen = typeof launchDialogEl !== 'undefined' && launchDialogEl && !launchDialogEl.hidden
        if (dlgOpen && method === 'POST' && rawUrl === '/api/launch-presets' && typeof init?.body === 'string' && remoteLaunchEnvState.connectionId) {
          const payload = JSON.parse(init.body)
          if (payload && (payload.backend === 'wsl' || payload.backend === 'ssh') && !Object.hasOwn(payload, 'environmentId')) {
            payload.environmentId = remoteLaunchEnvState.selectedId || ''
            return prevFetch(input, { ...init, body: JSON.stringify(payload) })
          }
        }
      } catch {
        // 解析失败时原样放行
      }
      return prevFetch(input, init)
    }
    wrapped.__dshLaunchRemoteEnvWrapped = true
    wrapped.__dshRemoteScopeWrapped = Boolean(prevFetch.__dshRemoteScopeWrapped)
    globalThis.fetch = wrapped
  }
  installLaunchRemoteEnvSubmitHook()

  /**
   * 自定义表单在保存前要落定的「自动新建 / 继承已有实例」目标。
   * 用现成配置（或编辑）时返回 null，保存仍走原来的 /api/launch-presets 请求；
   * 自动新建目录先登记、自动新建配置 / 继承由保存请求的 ensureProfile / copyFrom 一步完成。
   */
  async function prepareCustomLaunchTarget() {
    if (guideTargetIsRemote()) return null
    if (!launchHomeAutoNew && launchProfileMode === 'existing') return null
    let home = String(launchDshHomeEl?.value || '').trim()
    if (launchHomeAutoNew) {
      if (!home) home = suggestIsolatedHome()
      if (!home) throw new Error(t('数据目录还没就绪，稍后再试'))
    }
    const queryHome = home || state.dshHome || ''
    const data = await getJson(`/api/launch-home/profiles?home=${encodeURIComponent(queryHome)}`)
    const realHome = data.home || queryHome
    const profiles = Array.isArray(data.profiles) ? data.profiles : []
    const web = Array.isArray(data.webProfiles) ? data.webProfiles : profiles
    // 新建的独立目录还没初始化：listProfiles 会把当前全局 profile（通常是 web）也算进去，
    // 但那不代表目标目录已有同名配置。按新目录处理，模板 web 才不会被误判成「已存在」。
    const existingProfiles = launchHomeAutoNew ? [] : profiles
    if (launchHomeAutoNew) {
      home = realHome
      const known = [...(Array.isArray(state.dshHomes) ? state.dshHomes : []), state.dshHome || '']
        .some((item) => item && sameHomePath(item, realHome))
      if (!known) {
        const added = await post('/api/dsh-homes/add', { home: realHome })
        if (Array.isArray(added?.dshHomes)) state.dshHomes = added.dshHomes
      }
      launchDshHomeEl.value = realHome
      launchHomePicked = realHome
      paintLaunchHomes(realHome)
    }
    state.profilesByHome = { ...(state.profilesByHome || {}), [realHome]: profiles }
    state.webProfilesByHome = { ...(state.webProfilesByHome || {}), [realHome]: web }
    const copy = launchProfileMode === 'copy' ? selectedCopy() : null
    if (launchProfileMode === 'copy' && !copy) throw new Error(t('先选一份要复制的配置'))
    const typed = String(launchProfileCustomEl?.value || '').trim()
    const suggested = copy
      ? suggestCopyProfile(copy.profile, existingProfiles)
      : (launchHomeAutoNew ? 'web' : (existingProfiles.length ? suggestIsolatedProfile('', existingProfiles) : 'web'))
    const name = typed || suggested
    if (!name) throw new Error(t('先填一个实例名称'))
    const lower = name.toLowerCase()
    const exists = existingProfiles.includes(name)
    const creates = Boolean(copy) || !exists
    if (lower === 'node_modules' || (typed && creates && RESERVED_PROFILE_NAMES.has(lower))) {
      throw new Error(t('「{name}」是系统保留名称，换个实例名称（例如 {name}-copy）。', { name }))
    }
    if (exists && !web.includes(name)) throw new Error(t('这个配置不能启动网页，换一个名称'))
    if (copy) {
      if (sameHomePath(copy.home || state.dshHome || '', home || state.dshHome || '') && copy.profile === name) {
        throw new Error(t('目标名字不能和来源「{profile}」一样，换一个实例名称。', { profile: copy.profile }))
      }
      if (exists) throw new Error(t('这个目录里已经有「{profile}」，换个名字再复制。', { profile: name }))
    } else if (launchProfileMode === 'new' && exists) {
      throw new Error(t('这个目录里已经有「{name}」，换个名字再新建。', { name }))
    }
    launchProfile = name
    return {
      name: (typed || suggested || name).slice(0, 32),
      profile: name,
      dshHome: home || '',
      ...(copy ? { copyFrom: { profile: copy.profile, home: copy.home || state.dshHome || '' } } : {}),
    }
  }

  Object.assign(globalThis, {
    suggestIsolatedHome,
    suggestIsolatedProfile,
    suggestCopyProfile,
    guidedProfileNameEl,
    fillCopyProfileName,
    fillGuidedLaunchName,
    paintLaunchSource,
    syncLaunchAutoLaunch,
    guideTargetIsRemote,
    guideConnection,
    draftWslDistroValue,
    draftWslHomeValue,
    draftWslUserValue,
    guideRemoteHomeValue,
    guideRemoteHomeKey,
    syncGuideWslFields,
    paintGuideTarget,
    alignFloatingPanel,
    openLaunchGuideDirPanel,
    closeLaunchGuideDirPanel,
    paintLaunchCopyList,
    openLaunchCopyPanel,
    closeLaunchCopyPanel,
    setLaunchIsolation,
    setLaunchProfileMode,
    resetLaunchProfileAutoMode,
    selectCustomAutoLaunchHome,
    applyInheritedLaunchSource,
    resetLaunchCustomDraft,
    syncCustomLaunchProfileName,
    prepareCustomLaunchTarget,
    paintLaunchHint,
    paintLaunchIsolation,
    paintLaunchHomeCustom,
    syncLaunchRemoteEnvironment,
    loadLaunchRemoteEnvironments,
    getLaunchRemoteEnvironmentSelection: () => ({
      connectionId: remoteLaunchEnvState.connectionId,
      environmentId: remoteLaunchEnvState.selectedId,
    }),
  })
})()
