// DSH-X 手机版管理 Tab 懒加载模块（纯原生 ESM，仅切换至「管理」Tab 时按需 import）
// 负责版本 / 插件 / MCP / 技能 / 云同步数据拉取、实时搜索筛选、操作交互与旧服务端 404 优雅降级。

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

export function createManageController(ctx) {
  const {
    state,
    el,
    t,
    apiFetch,
    isGenuineDshxUnauthorized,
    askConfirm,
    showToast,
    createEl,
    createSvgIcon,
    formatRelativeDuration,
    compareSemver,
    loadInstances,
    syncManageProfiles: syncProfilesHook,
  } = ctx

  function syncProfiles(profiles, activeProfile) {
    if (typeof syncProfilesHook === 'function') {
      syncProfilesHook(profiles, activeProfile)
    } else {
      const list = Array.isArray(profiles) ? profiles.map((p) => String(p || '').trim()).filter(Boolean) : []
      if (list.length) {
        state.manage.profiles = [...new Set(list)]
      }
      const candidate = String(activeProfile || '').trim()
      if (candidate && (!state.manage.profile || (list.length && !list.includes(state.manage.profile)))) {
        state.manage.profile = candidate
      } else if (!state.manage.profile && state.manage.profiles.length) {
        state.manage.profile = state.manage.profiles[0]
      }
    }
    renderProfileBar()
  }

  function renderProfileBar() {
    if (!el.manageProfileBar || !el.manageProfileSelect) return
    const needsProfile = ['plugins', 'mcp', 'skills'].includes(state.manage.subTab)
    if (!needsProfile || state.manage.legacyUnsupported || !state.manage.profiles.length) {
      el.manageProfileBar.hidden = true
      return
    }
    el.manageProfileBar.hidden = false
    const opts = state.manage.profiles.map((p) =>
      createEl('option', {
        value: p,
        text: p,
        selected: p === state.manage.profile,
      })
    )
    el.manageProfileSelect.replaceChildren(...opts)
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
    state.manage.error = err?.message || 'Network error'
    renderTab()
    if (!silent) {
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
      if (!isGenuineDshxUnauthorized(err)) {
        const msg = Number(err?.status) === 404 ? t('legacyServerUnsupported') : t('actionFailed', { msg: err.message || 'Error' })
        showToast(msg, { error: true })
      }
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
      if (!isGenuineDshxUnauthorized(err)) {
        const msg = Number(err?.status) === 404 ? t('legacyServerUnsupported') : t('actionFailed', { msg: err.message || 'Error' })
        showToast(msg, { error: true })
      }
    } finally {
      state.manage.versionsBusy = false
      renderTab()
    }
  }

  async function loadPlugins({ silent = false } = {}) {
    if (!state.authenticated) return
    const gen = state.sessionGen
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
      if (!isGenuineDshxUnauthorized(err)) {
        showToast(t('actionFailed', { msg: err.message || 'Error' }), { error: true })
      }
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
      if (!isGenuineDshxUnauthorized(err)) {
        showToast(t('actionFailed', { msg: err.message || 'Error' }), { error: true })
      }
    } finally {
      state.manage.pluginsUpdating = false
      renderTab()
    }
  }

  async function loadMcp({ silent = false } = {}) {
    if (!state.authenticated) return
    const gen = state.sessionGen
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
      if (!isGenuineDshxUnauthorized(err)) {
        showToast(t('actionFailed', { msg: err.message || 'Error' }), { error: true })
      }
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
      if (!isGenuineDshxUnauthorized(err)) {
        showToast(t('actionFailed', { msg: err.message || 'Error' }), { error: true })
      }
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
      if (!isGenuineDshxUnauthorized(err)) {
        showToast(t('actionFailed', { msg: err.message || 'Error' }), { error: true })
      }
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
      if (!isGenuineDshxUnauthorized(err)) {
        showToast(t('actionFailed', { msg: err.message || 'Error' }), { error: true })
      }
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
      if (!isGenuineDshxUnauthorized(err)) {
        showToast(t('actionFailed', { msg: err.message || 'Error' }), { error: true })
      }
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
      if (!isGenuineDshxUnauthorized(err)) {
        showToast(t('actionFailed', { msg: err.message || 'Error' }), { error: true })
      }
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
    if (!['versions', 'plugins', 'mcp', 'skills', 'sync'].includes(subTab)) return
    state.manage.subTab = subTab
    state.manage.error = ''
    state.manage.filter = ''
    document.querySelectorAll('[data-manage-tab]').forEach((btn) => {
      btn.setAttribute('aria-selected', String(btn.dataset.manageTab === subTab))
    })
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

    return [
      bannerCard,
      createEl('div', { class: 'section' }, [
        createEl('div', { class: 'section-head' }, [
          createEl('h2', { class: 'section-title' }, [
            createEl('span', { text: t('versionsInstalledTitle') }),
            createEl('span', { class: 'count-pill', text: String(installed.length) }),
          ]),
        ]),
        listNode,
      ]),
    ]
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

    const head = createEl('div', { class: 'section-head' }, [
      createEl('h2', { class: 'section-title' }, [
        createEl('span', { text: t('pluginsCountTitle') }),
        countPill,
      ]),
      plugins.length
        ? createEl('button', {
            type: 'button',
            class: `btn btn-sm ${hasUpdates ? 'btn-primary' : 'btn-ghost'}`,
            disabled: state.manage.pluginsUpdating,
            text: state.manage.pluginsUpdating ? t('pluginsUpdating') : t('pluginsUpdateAll'),
            onClick: () => void updatePlugins({ all: true }),
          })
        : null,
    ])

    const filterRow = createFilterRow(paintList)
    paintList(state.manage.filter)

    return [createEl('div', { class: 'section' }, [head, filterRow, listSlot])]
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
        createEl('div', { class: 'section-head' }, [
          createEl('h2', { class: 'section-title' }, [
            createEl('span', { text: t('skillsCountTitle') }),
            countPill,
          ]),
        ]),
        filterRow,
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
    loadVersions,
    loadPlugins,
    loadMcp,
    loadSkills,
    loadSync,
    loadActiveView,
    switchSubTab,
  }
}
