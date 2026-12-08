// DSH-X 手机版「实例配置」Tab 懒加载模块（纯原生 ESM，仅切换至「实例配置」Tab 时按需 import）
// 负责插件 / MCP / 技能 / 实例配置与 DSH 版本 / 云同步数据拉取、实时搜索筛选、操作交互与旧服务端 404 优雅降级。

/**
 * 客户端实时筛选插件 / 技能条目（按 name / displayName / description / path / root 大小写不敏感匹配）。
 */
export function filterManageItems(items = [], query = '') {
  const arr = Array.isArray(items) ? items : []
  const q = String(query || '').trim().toLowerCase()
  if (!q) return arr
  return arr.filter((item) => {
    if (!item || typeof item !== 'object') return false
    const fields = [item.name, item.displayName, item.description, item.path, item.root]
    return fields.some((val) => typeof val === 'string' && val.toLowerCase().includes(q))
  })
}

/**
 * 合并来自后端 profiles、当前运行中实例与启动项预设的实例标识列表（去重且保序）。
 */
export function mergeInstanceProfiles({
  apiProfiles = null,
  existingProfiles = [],
  instances = [],
  launches = [],
  activeProfile = '',
} = {}) {
  const seen = new Set()
  const add = (raw) => {
    const val = String(raw || '').trim()
    if (val && !seen.has(val)) seen.add(val)
  }
  if (Array.isArray(apiProfiles)) {
    for (const p of apiProfiles) add(p)
  } else if (Array.isArray(existingProfiles)) {
    for (const p of existingProfiles) add(p)
  }
  if (Array.isArray(instances)) {
    for (const inst of instances) add(inst?.profile)
  }
  if (Array.isArray(launches)) {
    for (const launch of launches) add(launch?.profile)
  }
  add(activeProfile)
  return [...seen]
}

/**
 * 解析初始选中的实例标识：优先当前活跃/运行中实例，其次首个启动项，再其次 activeProfile，最后回退 profiles[0]。
 */
export function pickInitialManageProfile({
  currentProfile = '',
  profiles = [],
  instances = [],
  launches = [],
  activeInstanceKey = '',
  activeProfile = '',
} = {}) {
  const list = Array.isArray(profiles) ? profiles.map((p) => String(p || '').trim()).filter(Boolean) : []
  const cur = String(currentProfile || '').trim()
  if (cur && (!list.length || list.includes(cur))) return cur

  const running = Array.isArray(instances)
    ? instances.filter((i) => i && i.status !== 'stopped' && String(i.profile || '').trim())
    : []
  const activeKey = String(activeInstanceKey || '').trim()
  const activeInst = running.find((i) => Boolean(i.active || (activeKey && i.key === activeKey)))
  const firstLaunch = Array.isArray(launches)
    ? launches.find((l) => l && String(l.profile || '').trim())
    : null

  const candidates = [
    activeInst?.profile,
    running[0]?.profile,
    firstLaunch?.profile,
    activeProfile,
    list[0],
  ]
  for (const raw of candidates) {
    const val = String(raw || '').trim()
    if (!val) continue
    if (!list.length || list.includes(val)) return val
  }
  return list[0] || ''
}

/**
 * 按 profile 关联当前运行的实例与已配置的启动项预设。
 */
export function resolveInstanceMeta(profile, state = {}) {
  const cleanProfile = String(profile || '').trim()
  const instances = Array.isArray(state?.instances) ? state.instances : []
  const launches = Array.isArray(state?.launches) ? state.launches : []
  const activeKey = String(state?.activeInstanceKey || '').trim()

  const runningMatches = instances.filter(
    (i) => i && i.status !== 'stopped' && String(i.profile || '').trim() === cleanProfile
  )
  let runningInst =
    runningMatches.find((i) => Boolean(i.active || (activeKey && i.key === activeKey))) ||
    runningMatches[0] ||
    null

  const launchMatches = launches.filter((l) => l && String(l.profile || '').trim() === cleanProfile)
  const launch =
    (runningInst?.key ? launchMatches.find((l) => l.runningKey === runningInst.key) : null) ||
    launchMatches.find((l) => Boolean(l.runningKey)) ||
    launchMatches[0] ||
    null

  if (!runningInst && launch?.runningKey) {
    const byKey = instances.find((i) => i && i.status !== 'stopped' && i.key === launch.runningKey)
    if (byKey) runningInst = byKey
  }

  const isRunning = Boolean(runningInst && runningInst.status !== 'stopped')
  const isReady = Boolean(runningInst && runningInst.ready !== false)
  const isActive = Boolean(runningInst && (runningInst.active || (activeKey && runningInst.key === activeKey)))
  const rawName = String(launch?.name || runningInst?.name || '').trim()
  const displayName = rawName || cleanProfile

  return {
    profile: cleanProfile,
    launch,
    instance: runningInst,
    isRunning,
    isReady,
    isActive,
    rawName,
    displayName,
  }
}

/**
 * 为置顶实例下拉框生成友好展示名（如 "DSH-X · web (运行中)" / "web (运行中)"）。
 */
export function formatInstanceOptionLabel(profile, state, t) {
  const meta = resolveInstanceMeta(profile, state)
  if (!meta.profile) return ''
  const base = meta.rawName && meta.rawName !== meta.profile
    ? `${meta.rawName} · ${meta.profile}`
    : meta.profile
  return meta.isRunning ? `${base} (${t('statusRunning')})` : base
}

export const MANAGE_SUBTAB_ORDER = ['plugins', 'mcp', 'skills', 'versions', 'sync']

/**
 * 生成自定义实例触发器的标题、副标题与状态点类型。
 */
export function formatInstanceTriggerSummary(profile, state, t) {
  const meta = resolveInstanceMeta(profile, state)
  if (!meta.profile) {
    return {
      name: '—',
      metaText: '',
      statusKind: 'stopped',
      versionText: '',
      statusText: '',
      profile: '',
    }
  }
  const rawLaunchVer = String(meta.launch?.version || '').trim()
  const versionText = meta.instance?.version
    ? String(meta.instance.version).trim()
    : (rawLaunchVer && rawLaunchVer !== 'auto' ? rawLaunchVer : '')
  const statusKind = meta.isRunning ? (meta.isReady ? 'running' : 'starting') : 'stopped'
  const statusText = meta.isRunning
    ? (meta.isReady ? t('statusRunning') : t('statusStarting'))
    : t('statusStopped')
  const metaParts = []
  if (meta.profile && meta.profile !== meta.displayName) {
    metaParts.push(meta.profile)
  }
  if (versionText) metaParts.push(versionText)
  if (statusText) metaParts.push(statusText)
  return {
    name: meta.displayName,
    metaText: metaParts.join(' · '),
    statusKind,
    versionText,
    statusText,
    profile: meta.profile,
  }
}

const FALLBACK_NETWORK_ERROR_PATTERN =
  /failed to connect|unable to resolve host|connectex|econnrefused|err_connection|networkerror|failed to fetch|load failed|network request failed|no route to host|sockettimeout|timed out|abort|eof|reset/i
const FALLBACK_TIMEOUT_ERROR_PATTERN = /timeout|timed out|abort/i

export function createManageController(ctx) {
  const {
    state,
    el,
    t,
    apiFetch,
    isGenuineDshxUnauthorized,
    isNetworkError: ctxIsNetworkError,
    formatErrorMessage: ctxFormatErrorMessage,
    askConfirm,
    showToast,
    createEl,
    createSvgIcon,
    formatRelativeDuration,
    compareSemver,
    loadInstances,
    syncManageProfiles: syncProfilesHook,
    openLaunchDialog,
    openDshInstance,
    startLaunch,
    restartInstance,
  } = ctx

  const isNetworkError = typeof ctxIsNetworkError === 'function'
    ? ctxIsNetworkError
    : (err) => {
        if (!err) return false
        const status = Number(err?.status || 0)
        if (!status) return true
        const msg = typeof err === 'string' ? err : String(err?.message || '')
        return FALLBACK_NETWORK_ERROR_PATTERN.test(msg)
      }

  const formatErrorMessage = typeof ctxFormatErrorMessage === 'function'
    ? ctxFormatErrorMessage
    : (err, { legacy404 = false } = {}) => {
        if (!err) return 'Error'
        const status = Number(err?.status || 0)
        const msg = typeof err === 'string' ? err.trim() : String(err?.message || '').trim()
        if (status === 404 && legacy404) return t('legacyServerUnsupported')
        if (!status && (err?.name === 'AbortError' || FALLBACK_TIMEOUT_ERROR_PATTERN.test(msg))) {
          return t('networkTimeout')
        }
        if (isNetworkError(err)) return t('networkUnreachable')
        return msg || 'Error'
      }

  function showActionErrorToast(err) {
    if (isGenuineDshxUnauthorized(err)) return
    const msg = Number(err?.status) === 404
      ? t('legacyServerUnsupported')
      : t('actionFailed', { msg: formatErrorMessage(err) })
    showToast(msg, { error: true })
  }

  let lastProfileBarSig = ''
  let sheetCloseTimer = null
  let pendingContentEnter = false

  function syncSubnavPill(subTab) {
    const idx = MANAGE_SUBTAB_ORDER.indexOf(subTab)
    if (idx >= 0 && el.manageSubNav?.style?.setProperty) {
      el.manageSubNav.style.setProperty('--active-subtab-idx', String(idx))
    }
  }

  function triggerContentEnter() {
    const node = el.manageContent
    if (!node || !node.classList) return
    node.classList.remove('is-entering')
    if (typeof window !== 'undefined' && typeof node.offsetWidth === 'number') {
      void node.offsetWidth
    }
    node.classList.add('is-entering')
  }

  function isPickerOpen() {
    return Boolean(
      el.instancePickerSheet &&
      !el.instancePickerSheet.hidden &&
      !el.instancePickerSheet.classList?.contains?.('is-closing')
    )
  }

  function renderTriggerSummary(summary) {
    const info = summary || formatInstanceTriggerSummary(state.manage.profile, state, t)
    if (el.manageProfileName) el.manageProfileName.textContent = info.name
    if (el.manageProfileMeta) el.manageProfileMeta.textContent = info.metaText
    if (el.manageProfileDot) {
      el.manageProfileDot.className = info.statusKind === 'running'
        ? 'picker-status-dot is-running'
        : info.statusKind === 'starting'
          ? 'picker-status-dot is-starting'
          : 'picker-status-dot'
    }
  }

  function renderInstancePickerOptions() {
    if (!el.instancePickerList) return
    const profiles = Array.isArray(state.manage.profiles) ? state.manage.profiles : []
    if (el.instancePickerCount) {
      el.instancePickerCount.textContent = String(profiles.length)
    }
    const nodes = profiles.map((p) => {
      const meta = resolveInstanceMeta(p, state)
      const summary = formatInstanceTriggerSummary(p, state, t)
      const selected = p === state.manage.profile
      const dotClass = summary.statusKind === 'running'
        ? 'picker-status-dot is-running'
        : summary.statusKind === 'starting'
          ? 'picker-status-dot is-starting'
          : 'picker-status-dot'
      const statusBadgeClass = summary.statusKind === 'running'
        ? 'badge status-running'
        : summary.statusKind === 'starting'
          ? 'badge status-starting'
          : 'badge status-stopped'
      return createEl(
        'button',
        {
          type: 'button',
          class: selected ? 'instance-picker-option is-selected' : 'instance-picker-option',
          role: 'option',
          'aria-selected': String(selected),
          dataset: { profile: p },
          onClick: () => {
            if (el.manageProfileSelect) el.manageProfileSelect.value = p
            selectProfile(p)
            closeInstancePicker()
          },
        },
        [
          createEl('span', { class: 'picker-option-lead' }, [
            createEl('span', { class: dotClass, 'aria-hidden': 'true' }),
            createEl('span', { class: 'picker-option-body' }, [
              createEl('span', { class: 'picker-option-head' }, [
                createEl('span', { class: 'picker-option-title', text: meta.displayName }),
                createEl('span', { class: statusBadgeClass, text: summary.statusText }),
              ]),
              createEl('span', { class: 'picker-option-meta' }, [
                createEl('span', { class: 'picker-profile-chip mono', text: meta.profile }),
                summary.versionText
                  ? createEl('span', { class: 'picker-version-chip mono', text: summary.versionText })
                  : null,
              ]),
            ]),
          ]),
          createEl('span', { class: 'picker-option-check', 'aria-hidden': 'true' }, [
            createSvgIcon(['M20 6 9 17l-5-5'], 'icon-sm'),
          ]),
        ]
      )
    })
    el.instancePickerList.replaceChildren(...nodes)
  }

  function openInstancePicker() {
    if (!el.instancePickerSheet || !state.manage.profiles.length) return
    if (sheetCloseTimer) {
      clearTimeout(sheetCloseTimer)
      sheetCloseTimer = null
    }
    el.instancePickerSheet.classList?.remove?.('is-closing')
    renderInstancePickerOptions()
    el.instancePickerSheet.hidden = false
    el.manageProfileTrigger?.setAttribute?.('aria-expanded', 'true')
  }

  function closeInstancePicker({ immediate = false } = {}) {
    if (!el.instancePickerSheet) return
    el.manageProfileTrigger?.setAttribute?.('aria-expanded', 'false')
    if (el.instancePickerSheet.hidden) return
    if (sheetCloseTimer) {
      clearTimeout(sheetCloseTimer)
      sheetCloseTimer = null
    }
    const prefersReduced = Boolean(
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches
    )
    const canAnimate =
      !immediate &&
      !prefersReduced &&
      typeof window !== 'undefined' &&
      typeof window.requestAnimationFrame === 'function' &&
      Boolean(el.instancePickerSheet.classList)
    if (!canAnimate) {
      el.instancePickerSheet.classList?.remove?.('is-closing')
      el.instancePickerSheet.hidden = true
      return
    }
    el.instancePickerSheet.classList.add('is-closing')
    sheetCloseTimer = setTimeout(() => {
      sheetCloseTimer = null
      el.instancePickerSheet.classList?.remove?.('is-closing')
      el.instancePickerSheet.hidden = true
    }, 175)
  }

  function syncProfiles(profiles, activeProfile) {
    if (typeof syncProfilesHook === 'function') {
      syncProfilesHook(profiles, activeProfile)
    } else {
      const merged = mergeInstanceProfiles({
        apiProfiles: Array.isArray(profiles) ? profiles : null,
        existingProfiles: state.manage.profiles,
        instances: state.instances,
        launches: state.launches,
        activeProfile,
      })
      state.manage.profiles = merged
      state.manage.profile = pickInitialManageProfile({
        currentProfile: state.manage.profile,
        profiles: merged,
        instances: state.instances,
        launches: state.launches,
        activeInstanceKey: state.activeInstanceKey,
        activeProfile,
      })
    }
    renderProfileBar()
  }

  function renderProfileBar() {
    if (!el.manageProfileBar || !el.manageProfileSelect) return
    const merged = mergeInstanceProfiles({
      apiProfiles: null,
      existingProfiles: state.manage.profiles,
      instances: state.instances,
      launches: state.launches,
    })
    if (merged.length) {
      state.manage.profiles = merged
      if (!state.manage.profile || !merged.includes(state.manage.profile)) {
        state.manage.profile = pickInitialManageProfile({
          currentProfile: state.manage.profile,
          profiles: merged,
          instances: state.instances,
          launches: state.launches,
          activeInstanceKey: state.activeInstanceKey,
        })
      }
    }

    const needsProfile = ['plugins', 'mcp', 'skills', 'versions'].includes(state.manage.subTab)
    if (!needsProfile || state.manage.legacyUnsupported || !state.manage.profiles.length) {
      el.manageProfileBar.hidden = true
      closeInstancePicker({ immediate: true })
      lastProfileBarSig = 'hidden'
      return
    }
    el.manageProfileBar.hidden = false
    const items = state.manage.profiles.map((p) => ({
      value: p,
      text: formatInstanceOptionLabel(p, state, t),
      selected: p === state.manage.profile,
    }))
    const triggerSummary = formatInstanceTriggerSummary(state.manage.profile, state, t)
    const sig = JSON.stringify({ items, triggerSummary })
    const childCount = el.manageProfileSelect.children?.length || 0
    if (sig === lastProfileBarSig && childCount === items.length) {
      if (state.manage.profile) el.manageProfileSelect.value = state.manage.profile
      return
    }
    lastProfileBarSig = sig
    const opts = items.map((item) =>
      createEl('option', {
        value: item.value,
        text: item.text,
        selected: item.selected,
      })
    )
    el.manageProfileSelect.replaceChildren(...opts)
    if (state.manage.profile) {
      el.manageProfileSelect.value = state.manage.profile
    }
    renderTriggerSummary(triggerSummary)
    if (isPickerOpen()) {
      renderInstancePickerOptions()
    }
  }

  function selectProfile(nextProfile) {
    const clean = String(nextProfile || '').trim()
    if (!clean) return
    const changed = clean !== state.manage.profile
    state.manage.profile = clean
    if (el.manageProfileSelect) {
      el.manageProfileSelect.value = clean
    }
    if (changed) {
      state.manage.plugins = null
      state.manage.mcp = null
      state.manage.mcpProbes = {}
      state.manage.skills = null
      pendingContentEnter = true
    }
    renderProfileBar()
    if (state.manage.subTab === 'versions' && state.manage.versions) {
      renderTab()
      return
    }
    void loadActiveView({ silent: false })
  }

  function manageProfileQuery() {
    return state.manage.profile ? `?profile=${encodeURIComponent(state.manage.profile)}` : ''
  }

  function handleManageError(err, { silent = false } = {}) {
    if (isGenuineDshxUnauthorized(err)) return
    if (Number(err?.status) === 404) {
      state.manage.legacyUnsupported = true
      state.manage.error = ''
      renderTab()
      return
    }
    state.manage.error = formatErrorMessage(err)
    renderTab()
    if (!silent && !isNetworkError(err)) {
      showToast(t('actionFailed', { msg: state.manage.error }), { error: true })
    }
  }

  async function loadVersions({ check = false, silent = false } = {}) {
    if (!state.authenticated) return
    const gen = state.sessionGen
    state.manage.error = ''
    if (check) state.manage.versionsChecking = true
    else if (!state.manage.versions && !silent) state.manage.loading = true
    renderTab()
    try {
      const path = check ? '/_dshx/api/versions?check=1' : '/_dshx/api/versions'
      const data = await apiFetch(path, { timeoutMs: check ? 15000 : 10000 })
      if (gen !== state.sessionGen) return
      state.manage.legacyUnsupported = false
      state.manage.versions = data
      syncProfiles(data.profiles, data.activeProfile)
      if (check) showToast(t('versionsCheckedToast'))
    } catch (err) {
      if (gen !== state.sessionGen) return
      handleManageError(err, { silent })
    } finally {
      if (gen === state.sessionGen) {
        state.manage.loading = false
        state.manage.versionsChecking = false
        renderTab()
      }
    }
  }

  async function installVersion(version) {
    if (!version || state.manage.versionsBusy) return
    state.manage.versionsBusy = true
    renderTab()
    try {
      await apiFetch('/_dshx/api/versions/install', {
        method: 'POST',
        body: { version },
        timeoutMs: 60000,
      })
      showToast(t('versionsInstalledToast', { ver: version }))
      await Promise.all([
        loadVersions({ silent: true }),
        loadInstances({ silent: true, force: true }),
      ])
    } catch (err) {
      showActionErrorToast(err)
    } finally {
      state.manage.versionsBusy = false
      renderTab()
    }
  }

  async function uninstallVersion(version) {
    if (!version || state.manage.versionsBusy) return
    const ok = await askConfirm({
      title: t('versionsUninstallTitle'),
      body: t('versionsUninstallBody', { ver: version }),
      okText: t('versionsUninstall'),
      danger: true,
    })
    if (!ok) return
    state.manage.versionsBusy = true
    renderTab()
    try {
      await apiFetch('/_dshx/api/versions/uninstall', {
        method: 'POST',
        body: { version },
        timeoutMs: 30000,
      })
      showToast(t('versionsUninstalledToast', { ver: version }))
      await loadVersions({ silent: true })
    } catch (err) {
      showActionErrorToast(err)
    } finally {
      state.manage.versionsBusy = false
      renderTab()
    }
  }

  async function loadPlugins({ silent = false } = {}) {
    if (!state.authenticated) return
    const gen = state.sessionGen
    if (!state.manage.profile) syncProfiles(null, '')
    state.manage.error = ''
    if (!state.manage.plugins && !silent) state.manage.loading = true
    renderTab()
    try {
      const data = await apiFetch(`/_dshx/api/plugins${manageProfileQuery()}`)
      if (gen !== state.sessionGen) return
      state.manage.legacyUnsupported = false
      state.manage.plugins = data
      syncProfiles(data.profiles, data.profile)
    } catch (err) {
      if (gen !== state.sessionGen) return
      handleManageError(err, { silent })
    } finally {
      if (gen === state.sessionGen) {
        state.manage.loading = false
        renderTab()
      }
    }
  }

  async function togglePlugin(plugin, enabled, checkboxEl) {
    try {
      const data = await apiFetch('/_dshx/api/plugins/toggle', {
        method: 'POST',
        body: { name: plugin.name, enabled: Boolean(enabled), profile: state.manage.profile || undefined },
      })
      if (Array.isArray(data.plugins)) {
        state.manage.plugins = { ...(state.manage.plugins || {}), ...data }
        renderTab()
      } else {
        await loadPlugins({ silent: true })
      }
      showToast(t('pluginsToggledToast'))
    } catch (err) {
      if (checkboxEl) checkboxEl.checked = !enabled
      showActionErrorToast(err)
    }
  }

  async function updatePlugins({ name = '', all = false } = {}) {
    if (state.manage.pluginsUpdating) return
    state.manage.pluginsUpdating = true
    renderTab()
    try {
      const body = { profile: state.manage.profile || undefined }
      if (all) body.all = true
      else if (name) body.name = name
      const data = await apiFetch('/_dshx/api/plugins/update', {
        method: 'POST',
        body,
        timeoutMs: 45000,
      })
      if (Array.isArray(data.plugins)) {
        state.manage.plugins = { ...(state.manage.plugins || {}), ...data }
      } else {
        await loadPlugins({ silent: true })
      }
      showToast(t('pluginsUpdatedToast'))
    } catch (err) {
      showActionErrorToast(err)
    } finally {
      state.manage.pluginsUpdating = false
      renderTab()
    }
  }

  async function loadMcp({ silent = false } = {}) {
    if (!state.authenticated) return
    const gen = state.sessionGen
    if (!state.manage.profile) syncProfiles(null, '')
    state.manage.error = ''
    if (!state.manage.mcp && !silent) state.manage.loading = true
    renderTab()
    try {
      const data = await apiFetch(`/_dshx/api/mcp${manageProfileQuery()}`)
      if (gen !== state.sessionGen) return
      state.manage.legacyUnsupported = false
      state.manage.mcp = data
      syncProfiles(data.profiles, data.profile)
    } catch (err) {
      if (gen !== state.sessionGen) return
      handleManageError(err, { silent })
    } finally {
      if (gen === state.sessionGen) {
        state.manage.loading = false
        renderTab()
      }
    }
  }

  async function toggleMcp(srv, enabled, checkboxEl) {
    try {
      const data = await apiFetch('/_dshx/api/mcp/toggle', {
        method: 'POST',
        body: {
          serverName: srv.serverName,
          id: srv.id || undefined,
          enabled: Boolean(enabled),
          profile: state.manage.profile || undefined,
        },
      })
      if (Array.isArray(data.servers)) {
        state.manage.mcp = { ...(state.manage.mcp || {}), ...data }
        renderTab()
      } else {
        await loadMcp({ silent: true })
      }
      showToast(t('mcpToggledToast'))
    } catch (err) {
      if (checkboxEl) checkboxEl.checked = !enabled
      showActionErrorToast(err)
    }
  }

  async function probeMcp(serverNames = null) {
    const isAll = !Array.isArray(serverNames) || !serverNames.length
    if (isAll) {
      if (state.manage.mcpProbingAll) return
      state.manage.mcpProbingAll = true
    } else {
      for (const n of serverNames) state.manage.mcpProbingNames.add(n)
    }
    renderTab()
    try {
      const body = { profile: state.manage.profile || undefined }
      if (!isAll) body.serverNames = serverNames
      const data = await apiFetch('/_dshx/api/mcp/probe', {
        method: 'POST',
        body,
        timeoutMs: 25000,
      })
      const results = Array.isArray(data.results) ? data.results : []
      for (const r of results) {
        if (r && r.serverName) state.manage.mcpProbes[r.serverName] = r
      }
      showToast(t('mcpProbeDone'))
    } catch (err) {
      showActionErrorToast(err)
    } finally {
      if (isAll) {
        state.manage.mcpProbingAll = false
      } else {
        for (const n of serverNames) state.manage.mcpProbingNames.delete(n)
      }
      renderTab()
    }
  }

  async function loadSkills({ silent = false } = {}) {
    if (!state.authenticated) return
    const gen = state.sessionGen
    if (!state.manage.profile) syncProfiles(null, '')
    state.manage.error = ''
    if (!state.manage.skills && !silent) state.manage.loading = true
    renderTab()
    try {
      const data = await apiFetch(`/_dshx/api/skills${manageProfileQuery()}`)
      if (gen !== state.sessionGen) return
      state.manage.legacyUnsupported = false
      state.manage.skills = data
      syncProfiles(data.profiles, data.profile)
    } catch (err) {
      if (gen !== state.sessionGen) return
      handleManageError(err, { silent })
    } finally {
      if (gen === state.sessionGen) {
        state.manage.loading = false
        renderTab()
      }
    }
  }

  async function toggleSkill(skill, enabled, checkboxEl) {
    try {
      const data = await apiFetch('/_dshx/api/skills/toggle', {
        method: 'POST',
        body: {
          root: skill.root,
          path: skill.path,
          enabled: Boolean(enabled),
          profile: state.manage.profile || undefined,
        },
      })
      if (Array.isArray(data.skills)) {
        state.manage.skills = { ...(state.manage.skills || {}), ...data }
        renderTab()
      } else {
        await loadSkills({ silent: true })
      }
      showToast(t('skillsToggledToast'))
    } catch (err) {
      if (checkboxEl) checkboxEl.checked = !enabled
      showActionErrorToast(err)
    }
  }

  async function setLocalSkills(enabled, checkboxEl) {
    try {
      const data = await apiFetch('/_dshx/api/skills/local', {
        method: 'POST',
        body: { enabled: Boolean(enabled), profile: state.manage.profile || undefined },
      })
      state.manage.skills = { ...(state.manage.skills || {}), ...data, localSkills: Boolean(data.localSkills ?? enabled) }
      renderTab()
      showToast(t('skillsToggledToast'))
    } catch (err) {
      if (checkboxEl) checkboxEl.checked = !enabled
      showActionErrorToast(err)
    }
  }

  async function loadSync({ silent = false } = {}) {
    if (!state.authenticated) return
    const gen = state.sessionGen
    state.manage.error = ''
    if (!state.manage.sync && !silent) state.manage.loading = true
    renderTab()
    try {
      const data = await apiFetch('/_dshx/api/sync')
      if (gen !== state.sessionGen) return
      state.manage.legacyUnsupported = false
      state.manage.sync = data
    } catch (err) {
      if (gen !== state.sessionGen) return
      handleManageError(err, { silent })
    } finally {
      if (gen === state.sessionGen) {
        state.manage.loading = false
        renderTab()
      }
    }
  }

  async function runSync(mode) {
    if (state.manage.syncBusy) return
    state.manage.syncBusy = true
    renderTab()
    try {
      const data = await apiFetch('/_dshx/api/sync/run', {
        method: 'POST',
        body: { mode },
        timeoutMs: 60000,
      })
      state.manage.sync = { ...(state.manage.sync || {}), ...data }
      showToast(mode === 'up' ? t('syncUploadedToast') : t('syncDownloadedToast'))
    } catch (err) {
      showActionErrorToast(err)
    } finally {
      state.manage.syncBusy = false
      renderTab()
    }
  }

  async function stopSync() {
    if (state.manage.syncBusy) return
    state.manage.syncBusy = true
    renderTab()
    try {
      const data = await apiFetch('/_dshx/api/sync/stop', { method: 'POST', body: {} })
      state.manage.sync = { ...(state.manage.sync || {}), ...data }
      showToast(t('syncStoppedToast'))
    } catch (err) {
      showActionErrorToast(err)
    } finally {
      state.manage.syncBusy = false
      renderTab()
    }
  }

  async function loadActiveView({ silent = false, force = false } = {}) {
    if (!state.authenticated) return
    if (state.manage.legacyUnsupported && !force) {
      renderTab()
      return
    }
    const sub = state.manage.subTab
    if (sub === 'versions') return loadVersions({ silent })
    if (sub === 'plugins') return loadPlugins({ silent })
    if (sub === 'mcp') return loadMcp({ silent })
    if (sub === 'skills') return loadSkills({ silent })
    if (sub === 'sync') return loadSync({ silent })
  }

  function switchSubTab(subTab) {
    if (!MANAGE_SUBTAB_ORDER.includes(subTab)) return
    const changed = state.manage.subTab !== subTab
    state.manage.subTab = subTab
    state.manage.error = ''
    state.manage.filter = ''
    if (changed) pendingContentEnter = true
    syncSubnavPill(subTab)
    if (typeof document !== 'undefined' && typeof document.querySelectorAll === 'function') {
      document.querySelectorAll('[data-manage-tab]').forEach((btn) => {
        btn.setAttribute('aria-selected', String(btn.dataset.manageTab === subTab))
      })
    }
    renderProfileBar()
    renderTab()
    void loadActiveView({ silent: false })
  }

  function formatSyncStateSummary(rawState) {
    if (!rawState) return ''
    if (typeof rawState === 'string') return rawState
    if (typeof rawState === 'object') {
      const parts = []
      if (rawState.phase || rawState.status) parts.push(String(rawState.phase || rawState.status))
      if (rawState.mode) parts.push(String(rawState.mode))
      if (rawState.label) parts.push(String(rawState.label))
      if (rawState.message) parts.push(String(rawState.message))
      if (rawState.error) parts.push(String(rawState.error))
      if (rawState.at || rawState.updatedAt) {
        const rel = formatRelativeDuration(rawState.at || rawState.updatedAt)
        if (rel) parts.push(rel)
      }
      return parts.join(' · ')
    }
    return ''
  }

  function createFilterRow(onFilterChange) {
    const input = createEl('input', {
      id: 'manageFilterInput',
      type: 'search',
      class: 'text-input manage-filter-input',
      placeholder: t('manageFilterPlaceholder'),
      value: state.manage.filter || '',
      autocomplete: 'off',
      autocapitalize: 'off',
      spellcheck: 'false',
    })
    input.addEventListener('input', () => {
      state.manage.filter = input.value
      onFilterChange(input.value)
    })
    return createEl('div', { class: 'manage-filter-row' }, [
      createSvgIcon(['M11 3a8 8 0 1 0 0 16a8 8 0 1 0 0-16', 'M21 21l-4.3-4.3'], 'icon-sm manage-filter-icon'),
      input,
    ])
  }

  function renderInstanceConfigSection() {
    const selectedProfile = String(state.manage.profile || state.manage.profiles[0] || '').trim()
    if (!selectedProfile) return null

    const meta = resolveInstanceMeta(selectedProfile, state)
    const rawLaunchVer = String(meta.launch?.version || '').trim()
    const versionText = meta.launch
      ? (!rawLaunchVer || rawLaunchVer === 'auto' ? t('launchVersionAuto') : rawLaunchVer)
      : (meta.instance?.version ? String(meta.instance.version) : t('launchVersionAuto'))

    const statusBadgeClass = meta.isRunning
      ? (meta.isReady ? 'badge status-running' : 'badge status-starting')
      : 'badge status-stopped'
    const statusBadgeText = meta.isRunning
      ? (meta.isReady ? t('statusRunning') : t('statusStarting'))
      : t('statusStopped')

    const statusDetailText = statusBadgeText

    const autoLaunchText = meta.launch
      ? (meta.launch.autoLaunch ? t('instanceAutoLaunchOn') : t('instanceAutoLaunchOff'))
      : t('instanceUnmanaged')

    const actions = []
    const openTitle = meta.instance
      ? (meta.instance.version && meta.instance.profile
          ? `${meta.instance.version} · ${meta.instance.profile}`
          : (meta.displayName || meta.instance.key || 'DSH'))
      : meta.displayName

    if (meta.launch) {
      const editBtn = createEl('button', {
        type: 'button',
        class: 'btn btn-sm btn-ghost',
        text: t('editInstanceConfig'),
        onClick: () => void openLaunchDialog?.(meta.launch),
      })
      if (meta.isRunning && meta.instance) {
        const isRestarting = Boolean(state.pendingRestartKeys?.has?.(meta.instance.key))
        const isStopping = Boolean(state.pendingStopKeys?.has?.(meta.instance.key))
        actions.push(
          createEl('button', {
            type: 'button',
            class: 'btn btn-sm btn-primary',
            text: t('enterDsh'),
            onClick: () => openDshInstance?.(meta.instance, openTitle),
          }),
          editBtn,
          createEl('button', {
            type: 'button',
            class: 'btn btn-sm btn-ghost',
            disabled: isRestarting || isStopping,
            text: isRestarting ? t('restarting') : t('restart'),
            onClick: () => void restartInstance?.(meta.instance),
          })
        )
      } else {
        const launchKey = meta.launch.id || `${meta.launch.version}@${meta.launch.profile}`
        const isStarting = Boolean(state.pendingStartIds?.has?.(launchKey))
        actions.push(
          createEl('button', {
            type: 'button',
            class: 'btn btn-sm btn-primary',
            disabled: isStarting,
            text: isStarting ? t('starting') : t('start'),
            onClick: () => void startLaunch?.(meta.launch),
          }),
          editBtn
        )
      }
    } else {
      const createBtn = createEl('button', {
        type: 'button',
        class: `btn btn-sm ${meta.isRunning ? 'btn-ghost' : 'btn-primary'}`,
        text: t('createLaunchForInstance'),
        onClick: () => void openLaunchDialog?.({ profile: selectedProfile, name: selectedProfile }),
      })
      if (meta.isRunning && meta.instance) {
        const isRestarting = Boolean(state.pendingRestartKeys?.has?.(meta.instance.key))
        const isStopping = Boolean(state.pendingStopKeys?.has?.(meta.instance.key))
        actions.push(
          createEl('button', {
            type: 'button',
            class: 'btn btn-sm btn-primary',
            text: t('enterDsh'),
            onClick: () => openDshInstance?.(meta.instance, openTitle),
          }),
          createBtn,
          createEl('button', {
            type: 'button',
            class: 'btn btn-sm btn-ghost',
            disabled: isRestarting || isStopping,
            text: isRestarting ? t('restarting') : t('restart'),
            onClick: () => void restartInstance?.(meta.instance),
          })
        )
      } else {
        actions.push(createBtn)
      }
    }

    const card = createEl('div', { class: 'card manage-instance-card' }, [
      createEl('div', { class: 'manage-instance-head' }, [
        createEl('div', { class: 'manage-instance-heading' }, [
          createEl('span', { class: 'manage-instance-title', text: meta.displayName }),
          meta.isActive ? createEl('span', { class: 'badge status-active', text: t('statusActive') }) : null,
        ]),
        createEl('span', { class: statusBadgeClass, text: statusBadgeText }),
      ]),
      createEl('div', { class: 'manage-kv-grid' }, [
        createEl('div', { class: 'manage-kv' }, [
          createEl('span', { class: 'manage-kv-label', text: t('instanceConfigProfileLabel') }),
          createEl('span', { class: 'manage-kv-val', text: selectedProfile }),
        ]),
        createEl('div', { class: 'manage-kv' }, [
          createEl('span', { class: 'manage-kv-label', text: t('launchVersionLabel') }),
          createEl('span', { class: 'manage-kv-val', text: versionText }),
        ]),
        createEl('div', { class: 'manage-kv' }, [
          createEl('span', { class: 'manage-kv-label', text: t('instanceConfigAutoLabel') }),
          createEl('span', { class: 'manage-kv-val', text: autoLaunchText }),
        ]),
        createEl('div', { class: 'manage-kv' }, [
          createEl('span', { class: 'manage-kv-label', text: t('instanceConfigStatusLabel') }),
          createEl('span', { class: 'manage-kv-val', text: statusDetailText }),
        ]),
      ]),
      createEl('div', { class: 'manage-actions-row' }, actions),
    ])

    return createEl('div', { class: 'section' }, [
      createEl('div', { class: 'section-head' }, [
        createEl('h2', { class: 'section-title' }, [
          createEl('span', { text: t('instanceConfigTitle') }),
        ]),
      ]),
      card,
    ])
  }

  function renderVersionsView() {
    const data = state.manage.versions
    const installedRaw = Array.isArray(data?.installed) ? data.installed : []
    const installed = installedRaw
      .map((item) => {
        if (typeof item === 'string') return { version: item, current: item === data?.current, running: false }
        if (item && typeof item === 'object' && item.version) {
          return {
            version: String(item.version),
            current: Boolean(item.current || (data?.current && item.version === data.current)),
            running: Boolean(item.running),
          }
        }
        return null
      })
      .filter(Boolean)

    const current = String(data?.current || '')
    const latest = String(data?.latest || '')
    const hasNewLatest = Boolean(
      latest &&
      !installed.some((v) => v.version === latest) &&
      (!current || compareSemver(latest, current) > 0)
    )

    const bannerActions = [
      createEl('button', {
        type: 'button',
        class: 'btn btn-sm btn-ghost',
        disabled: state.manage.versionsChecking || state.manage.versionsBusy,
        text: state.manage.versionsChecking ? t('versionsChecking') : t('versionsCheckBtn'),
        onClick: () => void loadVersions({ check: true }),
      }),
    ]
    if (hasNewLatest) {
      bannerActions.unshift(
        createEl('button', {
          type: 'button',
          class: 'btn btn-sm btn-primary',
          disabled: state.manage.versionsBusy,
          text: state.manage.versionsBusy ? t('versionsInstalling') : `${t('versionsInstallLatest')} (${latest})`,
          onClick: () => void installVersion(latest),
        })
      )
    }

    const bannerCard = createEl('div', { class: 'card manage-banner-card' }, [
      createEl('div', { class: 'manage-kv-grid' }, [
        createEl('div', { class: 'manage-kv' }, [
          createEl('span', { class: 'manage-kv-label', text: t('versionsCurrentLabel') }),
          createEl('span', { class: 'manage-kv-val', text: current || '—' }),
        ]),
        createEl('div', { class: 'manage-kv' }, [
          createEl('span', { class: 'manage-kv-label', text: t('versionsLatestLabel') }),
          createEl('span', { class: 'manage-kv-val', text: latest || '—' }),
        ]),
      ]),
      createEl('div', { class: 'manage-actions-row' }, [
        ...bannerActions,
        data?.channel ? createEl('span', { class: 'badge', text: String(data.channel) }) : null,
      ]),
    ])

    const listNode = installed.length
      ? createEl('div', { class: 'card list-card' }, installed.map((item) =>
          createEl('div', { class: 'list-row' }, [
            createEl('div', { class: 'row-info' }, [
              createEl('div', { class: 'row-title' }, [
                createEl('span', { class: 'mono', text: item.version }),
                item.current ? createEl('span', { class: 'badge status-active', text: t('versionsBadgeCurrent') }) : null,
                item.running ? createEl('span', { class: 'badge status-running', text: t('versionsBadgeRunning') }) : null,
              ]),
            ]),
            createEl('div', { class: 'row-actions' }, [
              createEl('button', {
                type: 'button',
                class: 'btn btn-sm btn-danger',
                disabled: item.running || state.manage.versionsBusy,
                text: t('versionsUninstall'),
                onClick: () => void uninstallVersion(item.version),
              }),
            ]),
          ])
        ))
      : createEl('div', { class: 'empty-state' }, [
          createEl('p', { class: 'empty-desc', text: t('versionsEmpty') }),
        ])

    const instanceConfigSection = renderInstanceConfigSection()
    const versionsLibrarySection = createEl('div', { class: 'section' }, [
      createEl('div', { class: 'section-head' }, [
        createEl('h2', { class: 'section-title' }, [
          createEl('span', { text: t('versionsSectionTitle') }),
        ]),
      ]),
      bannerCard,
    ])
    const installedSection = createEl('div', { class: 'section' }, [
      createEl('div', { class: 'section-head' }, [
        createEl('h2', { class: 'section-title' }, [
          createEl('span', { text: t('versionsInstalledTitle') }),
          createEl('span', { class: 'count-pill', text: String(installed.length) }),
        ]),
      ]),
      listNode,
    ])

    return [instanceConfigSection, versionsLibrarySection, installedSection].filter(Boolean)
  }

  function renderPluginsView() {
    const plugins = Array.isArray(state.manage.plugins?.plugins) ? state.manage.plugins.plugins : []
    const hasUpdates = plugins.some((p) => p && p.latest && p.latest !== p.version)
    const countPill = createEl('span', { class: 'count-pill', text: String(plugins.length) })
    const listSlot = createEl('div', { class: 'manage-list-slot' })

    const paintList = (query) => {
      const q = String(query || '').trim()
      const filtered = filterManageItems(plugins, q)
      countPill.textContent = q ? `${filtered.length} / ${plugins.length}` : String(plugins.length)

      if (!plugins.length) {
        listSlot.replaceChildren(
          createEl('div', { class: 'empty-state' }, [
            createEl('p', { class: 'empty-desc', text: t('pluginsEmpty') }),
          ])
        )
        return
      }
      if (!filtered.length) {
        listSlot.replaceChildren(
          createEl('div', { class: 'empty-state' }, [
            createEl('p', { class: 'empty-desc', text: t('manageNoMatch') }),
          ])
        )
        return
      }

      listSlot.replaceChildren(
        createEl('div', { class: 'card list-card' }, filtered.map((plugin) => {
          const canUpdate = Boolean(plugin.latest && plugin.latest !== plugin.version)
          const checkbox = createEl('input', {
            type: 'checkbox',
            checked: Boolean(plugin.enabled),
          })
          checkbox.addEventListener('change', () => {
            void togglePlugin(plugin, checkbox.checked, checkbox)
          })
          return createEl('div', { class: 'list-row' }, [
            createEl('div', { class: 'row-info' }, [
              createEl('div', { class: 'row-title' }, [
                createEl('span', { text: plugin.displayName || plugin.name }),
                plugin.version ? createEl('span', { class: 'badge mono', text: plugin.version }) : null,
                plugin.official ? createEl('span', { class: 'badge status-active', text: t('pluginsBadgeOfficial') }) : null,
                canUpdate ? createEl('span', { class: 'badge status-running mono', text: `→ ${plugin.latest}` }) : null,
                plugin.incompatible ? createEl('span', { class: 'badge status-danger', text: t('pluginsBadgeIncompatible') }) : null,
              ]),
              plugin.description || (plugin.displayName && plugin.name !== plugin.displayName)
                ? createEl('div', { class: 'row-sub', text: plugin.description || plugin.name })
                : null,
            ]),
            createEl('div', { class: 'row-actions' }, [
              canUpdate
                ? createEl('button', {
                    type: 'button',
                    class: 'btn btn-sm btn-ghost',
                    disabled: state.manage.pluginsUpdating,
                    text: t('pluginsUpdateOne'),
                    onClick: () => void updatePlugins({ name: plugin.name }),
                  })
                : null,
              createEl('label', { class: 'switch' }, [
                checkbox,
                createEl('span', { class: 'switch-track' }),
              ]),
            ]),
          ])
        }))
      )
    }

    const filterRow = createFilterRow(paintList)
    const head = createEl('div', { class: 'section-head manage-section-head' }, [
      createEl('h2', { class: 'section-title' }, [
        createEl('span', { text: t('pluginsCountTitle') }),
        countPill,
      ]),
      filterRow,
      plugins.length
        ? createEl('button', {
            type: 'button',
            class: `btn btn-sm manage-head-action ${hasUpdates ? 'btn-primary' : 'btn-ghost'}`,
            disabled: state.manage.pluginsUpdating,
            text: state.manage.pluginsUpdating ? t('pluginsUpdating') : t('pluginsUpdateAll'),
            onClick: () => void updatePlugins({ all: true }),
          })
        : null,
    ])

    paintList(state.manage.filter)

    return [createEl('div', { class: 'section' }, [head, listSlot])]
  }

  function renderMcpView() {
    const servers = Array.isArray(state.manage.mcp?.servers) ? state.manage.mcp.servers : []
    const head = createEl('div', { class: 'section-head' }, [
      createEl('h2', { class: 'section-title' }, [
        createEl('span', { text: t('mcpCountTitle') }),
        createEl('span', { class: 'count-pill', text: String(servers.length) }),
      ]),
      servers.length
        ? createEl('button', {
            type: 'button',
            class: 'btn btn-sm btn-ghost',
            disabled: state.manage.mcpProbingAll,
            text: state.manage.mcpProbingAll ? t('mcpProbing') : t('mcpProbeAll'),
            onClick: () => void probeMcp(null),
          })
        : null,
    ])

    const body = servers.length
      ? createEl('div', { class: 'card list-card' }, servers.map((srv) => {
          const probe = state.manage.mcpProbes[srv.serverName]
          const probing = state.manage.mcpProbingAll || state.manage.mcpProbingNames.has(srv.serverName)
          const checkbox = createEl('input', {
            type: 'checkbox',
            checked: Boolean(srv.enabled),
          })
          checkbox.addEventListener('change', () => {
            void toggleMcp(srv, checkbox.checked, checkbox)
          })
          let probeBadge = null
          if (probe) {
            if (probe.ok) {
              const label = Number.isFinite(Number(probe.latencyMs)) ? `${probe.latencyMs}ms` : t('mcpProbeOk')
              probeBadge = createEl('span', { class: 'badge status-running mono', text: label })
            } else {
              probeBadge = createEl('span', { class: 'badge status-danger', text: probe.stage || t('mcpProbeFailed') })
            }
          }
          const endpointText = srv.url || srv.command || srv.description || ''
          return createEl('div', { class: 'list-row' }, [
            createEl('div', { class: 'row-info' }, [
              createEl('div', { class: 'row-title' }, [
                createEl('span', { text: srv.serverName }),
                srv.transport ? createEl('span', { class: 'badge mono', text: String(srv.transport).toLowerCase() }) : null,
                probeBadge,
              ]),
              endpointText ? createEl('div', { class: 'row-sub mono', text: endpointText }) : null,
              probe && !probe.ok && probe.error
                ? createEl('div', { class: 'row-sub', text: String(probe.error) })
                : null,
            ]),
            createEl('div', { class: 'row-actions' }, [
              createEl('button', {
                type: 'button',
                class: 'btn btn-sm btn-ghost',
                disabled: probing,
                text: probing ? t('mcpProbing') : t('mcpProbeOne'),
                onClick: () => void probeMcp([srv.serverName]),
              }),
              createEl('label', { class: 'switch' }, [
                checkbox,
                createEl('span', { class: 'switch-track' }),
              ]),
            ]),
          ])
        }))
      : createEl('div', { class: 'empty-state' }, [
          createEl('p', { class: 'empty-desc', text: t('mcpEmpty') }),
        ])

    return [createEl('div', { class: 'section' }, [head, body])]
  }

  function renderSkillsView() {
    const data = state.manage.skills || {}
    const skills = Array.isArray(data.skills) ? data.skills : []
    const localCheckbox = createEl('input', {
      type: 'checkbox',
      checked: Boolean(data.localSkills),
    })
    localCheckbox.addEventListener('change', () => {
      void setLocalSkills(localCheckbox.checked, localCheckbox)
    })

    const localCard = createEl('div', { class: 'card list-card' }, [
      createEl('div', { class: 'list-row' }, [
        createEl('div', { class: 'row-info' }, [
          createEl('div', { class: 'row-title', text: t('skillsLocalTitle') }),
          createEl('div', { class: 'row-sub', text: t('skillsLocalDesc') }),
        ]),
        createEl('label', { class: 'switch' }, [
          localCheckbox,
          createEl('span', { class: 'switch-track' }),
        ]),
      ]),
    ])

    const countPill = createEl('span', { class: 'count-pill', text: String(skills.length) })
    const listSlot = createEl('div', { class: 'manage-list-slot' })

    const paintList = (query) => {
      const q = String(query || '').trim()
      const filtered = filterManageItems(skills, q)
      countPill.textContent = q ? `${filtered.length} / ${skills.length}` : String(skills.length)

      if (!skills.length) {
        listSlot.replaceChildren(
          createEl('div', { class: 'empty-state' }, [
            createEl('p', { class: 'empty-desc', text: t('skillsEmpty') }),
          ])
        )
        return
      }
      if (!filtered.length) {
        listSlot.replaceChildren(
          createEl('div', { class: 'empty-state' }, [
            createEl('p', { class: 'empty-desc', text: t('manageNoMatch') }),
          ])
        )
        return
      }

      listSlot.replaceChildren(
        createEl('div', { class: 'card list-card' }, filtered.map((skill) => {
          const checkbox = createEl('input', {
            type: 'checkbox',
            checked: Boolean(skill.enabled),
          })
          checkbox.addEventListener('change', () => {
            void toggleSkill(skill, checkbox.checked, checkbox)
          })
          return createEl('div', { class: 'list-row' }, [
            createEl('div', { class: 'row-info' }, [
              createEl('div', { class: 'row-title' }, [
                createEl('span', { text: skill.name || skill.path }),
                skill.root ? createEl('span', { class: 'badge', text: String(skill.root) }) : null,
              ]),
              skill.description || skill.path
                ? createEl('div', { class: 'row-sub', text: skill.description || skill.path })
                : null,
            ]),
            createEl('label', { class: 'switch' }, [
              checkbox,
              createEl('span', { class: 'switch-track' }),
            ]),
          ])
        }))
      )
    }

    const filterRow = createFilterRow(paintList)
    paintList(state.manage.filter)

    return [
      localCard,
      createEl('div', { class: 'section' }, [
        createEl('div', { class: 'section-head manage-section-head' }, [
          createEl('h2', { class: 'section-title' }, [
            createEl('span', { text: t('skillsCountTitle') }),
            countPill,
          ]),
          filterRow,
        ]),
        listSlot,
      ]),
    ]
  }

  function renderSyncView() {
    const sync = state.manage.sync || {}
    const configured = Boolean(sync.configured)
    const running = Boolean(sync.running)
    const storeLabel = sync.store ? String(sync.store).toUpperCase() : t('syncTitle')
    const stateSummary = formatSyncStateSummary(sync.state)
    const missingList = Array.isArray(sync.missing) ? sync.missing.filter(Boolean) : []

    const metaLines = []
    metaLines.push(createEl('div', { class: 'mono', text: sync.remoteUrl || t('syncNoRemote') }))
    if (!configured && missingList.length) {
      metaLines.push(createEl('div', { text: t('syncMissingPrefix', { items: missingList.join(', ') }) }))
    }
    if (stateSummary) {
      metaLines.push(createEl('div', { text: stateSummary }))
    }

    const actions = [
      createEl('button', {
        type: 'button',
        class: 'btn btn-sm btn-primary',
        disabled: !configured || running || state.manage.syncBusy,
        text: t('syncUploadBtn'),
        onClick: () => void runSync('up'),
      }),
      createEl('button', {
        type: 'button',
        class: 'btn btn-sm btn-ghost',
        disabled: !configured || running || state.manage.syncBusy,
        text: t('syncDownloadBtn'),
        onClick: () => void runSync('down'),
      }),
    ]
    if (running) {
      actions.push(
        createEl('button', {
          type: 'button',
          class: 'btn btn-sm btn-danger',
          disabled: state.manage.syncBusy,
          text: t('syncStopBtn'),
          onClick: () => void stopSync(),
        })
      )
    }

    return [
      createEl('div', { class: 'card manage-sync-card' }, [
        createEl('div', { class: 'manage-sync-head' }, [
          createEl('span', { class: 'manage-sync-title', text: storeLabel }),
          createEl('div', { class: 'row-actions' }, [
            createEl('span', {
              class: `badge ${configured ? 'status-running' : 'status-starting'}`,
              text: configured ? t('syncConfigured') : t('syncNotConfigured'),
            }),
            createEl('span', {
              class: `badge ${running ? 'status-active' : ''}`,
              text: running ? t('syncRunning') : t('syncIdle'),
            }),
          ]),
        ]),
        createEl('div', { class: 'manage-sync-meta' }, metaLines),
        createEl('div', { class: 'manage-sync-actions' }, actions),
      ]),
    ]
  }

  function renderTab() {
    if (!el.manageContent) return
    syncSubnavPill(state.manage.subTab)
    renderProfileBar()

    if (state.manage.legacyUnsupported) {
      el.manageContent.replaceChildren(
        createEl('div', { class: 'empty-state' }, [
          createEl('p', { class: 'empty-title', text: t('manageUpgradeTitle') }),
          createEl('p', { class: 'empty-desc', text: t('manageUpgradeHint') }),
        ])
      )
      return
    }

    if (state.manage.loading) {
      el.manageContent.replaceChildren(
        createEl('div', { class: 'skeleton-card' }),
        createEl('div', { class: 'skeleton-card' })
      )
      return
    }

    if (state.manage.error) {
      el.manageContent.replaceChildren(
        createEl('div', { class: 'empty-state' }, [
          createEl('p', { class: 'empty-title', text: t('loadFailedTitle') }),
          createEl('p', { class: 'empty-desc', text: state.manage.error }),
          createEl('button', {
            type: 'button',
            class: 'btn btn-sm btn-primary',
            text: t('retry'),
            onClick: () => void loadActiveView({ silent: false, force: true }),
          }),
        ])
      )
      return
    }

    const activeEl = typeof document !== 'undefined' ? document.activeElement : null
    const restoreFilterFocus = Boolean(activeEl && activeEl.id === 'manageFilterInput')
    const selStart = restoreFilterFocus ? activeEl.selectionStart : null
    const selEnd = restoreFilterFocus ? activeEl.selectionEnd : null

    const sub = state.manage.subTab
    let nodes = []
    if (sub === 'versions') nodes = renderVersionsView()
    else if (sub === 'plugins') nodes = renderPluginsView()
    else if (sub === 'mcp') nodes = renderMcpView()
    else if (sub === 'skills') nodes = renderSkillsView()
    else if (sub === 'sync') nodes = renderSyncView()

    el.manageContent.replaceChildren(...nodes)
    if (pendingContentEnter) {
      pendingContentEnter = false
      triggerContentEnter()
    }

    if (restoreFilterFocus) {
      const nextInput = document.getElementById('manageFilterInput')
      if (nextInput) {
        nextInput.focus()
        try {
          if (selStart !== null && selEnd !== null) {
            nextInput.setSelectionRange(selStart, selEnd)
          }
        } catch {
          // 忽略部分浏览器不支持 setSelectionRange
        }
      }
    }
  }

  return {
    renderProfileBar,
    renderTab,
    selectProfile,
    openInstancePicker,
    closeInstancePicker,
    isPickerOpen,
    renderInstancePickerOptions,
    loadVersions,
    loadPlugins,
    loadMcp,
    loadSkills,
    loadSync,
    loadActiveView,
    switchSubTab,
  }
}
