// 应用市场与启动台交互模块（由 LAZY_SUBPAGE_SCRIPTS.appMarket 按需懒加载）：
// 承载「应用市场」弹窗列表 / 搜索 / 分类 / 刷新、详情弹窗、安装确认与 SSE 进度、配方更新、
// 卸载确认（默认不清理配置与数据）、脱敏导出 app.json 与两阶段本地导入 app.json。
;(() => {
  const byId = (id) => document.getElementById(id)
  const el = {
    dialog: byId('appMarketDialog'),
    dialogClose: byId('appMarketClose'),
    grid: byId('appMarketGrid'),
    categories: byId('appMarketCategories'),
    search: byId('appMarketSearch'),
    refresh: byId('appMarketRefreshBtn'),
    importOpen: byId('appMarketImportBtn'),
    sourceHint: byId('appMarketSourceHint'),
    error: byId('appMarketError'),
    empty: byId('appMarketEmpty'),

    detailDialog: byId('appMarketDetailDialog'),
    detailClose: byId('appMarketDetailClose'),
    detailTitle: byId('appMarketDetailTitle'),
    detailBody: byId('appMarketDetailBody'),
    detailActions: byId('appMarketDetailActions'),

    installDialog: byId('appMarketInstallDialog'),
    installClose: byId('appMarketInstallClose'),
    installForm: byId('appMarketInstallForm'),
    installTitle: byId('appMarketInstallTitle'),
    installSummary: byId('appMarketInstallSummary'),
    installName: byId('appMarketInstallName'),
    installProfile: byId('appMarketInstallProfile'),
    installDshBox: byId('appMarketInstallDshBox'),
    installAutoDsh: byId('appMarketInstallAutoDsh'),
    installPlugins: byId('appMarketInstallPlugins'),
    installReqs: byId('appMarketInstallReqs'),
    installProgress: byId('appMarketInstallProgress'),
    installProgressBar: byId('appMarketInstallProgressBar'),
    installProgressText: byId('appMarketInstallProgressText'),
    installError: byId('appMarketInstallError'),
    installCancel: byId('appMarketInstallCancel'),
    installSubmit: byId('appMarketInstallSubmit'),

    uninstallDialog: byId('appMarketUninstallDialog'),
    uninstallClose: byId('appMarketUninstallClose'),
    uninstallTitle: byId('appMarketUninstallTitle'),
    uninstallDesc: byId('appMarketUninstallDesc'),
    uninstallRemoveData: byId('appMarketUninstallRemoveData'),
    uninstallError: byId('appMarketUninstallError'),
    uninstallCancel: byId('appMarketUninstallCancel'),
    uninstallConfirm: byId('appMarketUninstallConfirm'),

    exportDialog: byId('appMarketExportDialog'),
    exportClose: byId('appMarketExportClose'),
    exportForm: byId('appMarketExportForm'),
    exportName: byId('appMarketExportName'),
    exportVersion: byId('appMarketExportVersion'),
    exportCategory: byId('appMarketExportCategory'),
    exportSummary: byId('appMarketExportSummary'),
    exportNotes: byId('appMarketExportNotes'),
    exportMeta: byId('appMarketExportMeta'),
    exportPreview: byId('appMarketExportPreview'),
    exportError: byId('appMarketExportError'),
    exportCopy: byId('appMarketExportCopy'),
    exportDownload: byId('appMarketExportDownload'),
    exportSubmit: byId('appMarketExportSubmit'),

    importDialog: byId('appMarketImportDialog'),
    importClose: byId('appMarketImportClose'),
    importFile: byId('appMarketImportFile'),
    importText: byId('appMarketImportText'),
    importInspectBtn: byId('appMarketImportInspectBtn'),
    importPreview: byId('appMarketImportPreview'),
    importName: byId('appMarketImportName'),
    importProfile: byId('appMarketImportProfile'),
    importAutoDshWrap: byId('appMarketImportAutoDshWrap'),
    importAutoDsh: byId('appMarketImportAutoDsh'),
    importError: byId('appMarketImportError'),
    importCancel: byId('appMarketImportCancel'),
    importApplyBtn: byId('appMarketImportApplyBtn'),
  }

  let marketData = { source: '', updatedAt: '', error: '', categories: [], apps: [] }
  let activeCategory = 'all'
  let searchQuery = ''
  let loading = false
  let installTarget = null
  let uninstallTarget = null
  let exportPresetId = ''
  let lastExported = null
  let inspectedImport = null

  const safeHref = (url) => {
    const raw = String(url || '').trim()
    return /^https?:\/\//i.test(raw) ? raw : ''
  }

  const iconHref = (icon) => {
    const clean = String(icon || '').trim()
    if (/^lucide-[a-z0-9-]+$/i.test(clean)) return `/icons.svg#${clean}`
    return '/icons.svg#lucide-sparkles'
  }

  function openModal(dialog, focus = null) {
    if (!dialog) return
    if (typeof showPackDialog === 'function') showPackDialog(dialog, focus)
    else if (typeof showDialog === 'function') showDialog(dialog)
    else dialog.hidden = false
    if (typeof showPackDialog !== 'function' && focus?.focus) focus.focus()
  }

  async function closeModal(dialog) {
    if (!dialog) return
    if (typeof hidePackDialog === 'function') return hidePackDialog(dialog)
    if (typeof hideDialog === 'function') return hideDialog(dialog)
    dialog.hidden = true
  }

  function sourceLabel(source) {
    if (source === 'remote') return t('官方清单')
    if (source === 'mirror') return t('镜像加速清单')
    if (source === 'cache') return t('本地缓存')
    if (source === 'builtin') return t('内置兜底清单')
    return ''
  }

  function paintSourceHint() {
    if (!el.sourceHint) return
    const parts = []
    const label = sourceLabel(marketData.source)
    if (label) parts.push(label)
    if (marketData.updatedAt) parts.push(t('更新于 {date}', { date: marketData.updatedAt }))
    if (marketData.error) parts.push(t('远端拉取失败，已自动回退'))
    el.sourceHint.textContent = parts.join(' · ')
  }

  function paintCategories() {
    if (!el.categories) return
    const allCount = Number(marketData.allCount ?? marketData.apps.length) || 0
    const buttons = [
      `<button type="button" class="app-cat-pill${activeCategory === 'all' ? ' is-active' : ''}" data-app-cat="all" aria-pressed="${activeCategory === 'all'}"><span>${escapeHtml(t('全部'))}</span><span class="app-cat-count">${allCount}</span></button>`,
      ...(marketData.categories || []).map((cat) => {
        const active = activeCategory === cat.id
        return `<button type="button" class="app-cat-pill${active ? ' is-active' : ''}" data-app-cat="${escapeHtml(cat.id)}" aria-pressed="${active}"><span>${escapeHtml(cat.title || cat.zh || cat.id)}</span><span class="app-cat-count">${Number(cat.count) || 0}</span></button>`
      }),
    ]
    el.categories.innerHTML = buttons.join('')
    el.categories.querySelectorAll('[data-app-cat]').forEach((btn) => {
      btn.onclick = () => {
        activeCategory = btn.dataset.appCat || 'all'
        void loadMarket()
      }
    })
  }

  function paintLoadError(message) {
    if (!el.error) return
    el.error.hidden = !message
    el.error.textContent = message || ''
  }

  function paintList() {
    if (!el.grid) return
    const apps = Array.isArray(marketData.apps) ? marketData.apps : []
    if (el.empty) el.empty.hidden = loading || apps.length > 0
    if (loading && !apps.length) {
      el.grid.innerHTML = `<p class="hint app-market-loading">${escapeHtml(t('正在加载应用市场…'))}</p>`
      return
    }
    el.grid.innerHTML = apps.map((app) => {
      const installed = Boolean(app.installed)
      const updateAvailable = Boolean(app.updateAvailable)
      const firstPreset = (app.installedPresets || [])[0] || null
      const badges = []
      if (app.prerelease) badges.push(`<span class="app-badge is-warn">${escapeHtml(t('预发布'))}</span>`)
      if (installed && updateAvailable) badges.push(`<span class="app-badge is-accent">${escapeHtml(t('有更新'))}</span>`)
      else if (installed) badges.push(`<span class="app-badge is-ok">${escapeHtml(t('已安装'))}</span>`)
      const name = app.displayName || app.id
      const pluginsCount = (app.plugins || []).length
      const metaParts = [escapeHtml(t('{n} 个插件', { n: pluginsCount }))]
      if (app.version) metaParts.push(`v${escapeHtml(app.version)}`)
      if (app.dshVersion) metaParts.push(`DSH ${escapeHtml(app.dshVersion)}`)
      if (app.categoryTitle) metaParts.unshift(escapeHtml(app.categoryTitle))
      if (app.author) metaParts.push(escapeHtml(app.author))
      const actions = []
      if (installed && updateAvailable && firstPreset) {
        actions.push(`<button type="button" class="primary app-market-row-btn" data-app-update="${escapeHtml(firstPreset.id)}" data-app-id="${escapeHtml(app.id)}">${escapeHtml(t('更新配方'))}</button>`)
      } else if (!installed) {
        actions.push(`<button type="button" class="primary app-market-row-btn" data-app-install="${escapeHtml(app.id)}" data-app-id="${escapeHtml(app.id)}">${escapeHtml(t('安装'))}</button>`)
      }
      return `<div class="app-market-row" data-app-row="${escapeHtml(app.id)}" data-app-id="${escapeHtml(app.id)}" tabindex="0">
        <span class="app-market-row-icon" aria-hidden="true"><svg viewBox="0 0 24 24"><use href="${escapeHtml(iconHref(app.icon))}"/></svg></span>
        <div class="app-market-row-copy">
          <div class="app-market-row-head">
            <strong class="app-market-row-name">${escapeHtml(name)}</strong>
            ${badges.join('')}
          </div>
          <p class="app-market-row-desc">${escapeHtml(app.displaySummary || app.displayDescription || '')}</p>
          <div class="app-market-row-meta">${metaParts.map((part) => `<span>${part}</span>`).join('<span class="app-meta-sep" aria-hidden="true">·</span>')}</div>
        </div>
        <div class="app-market-row-actions">${actions.join('')}</div>
      </div>`
    }).join('')

    // 应用市场列表行：只保留安装/更新按钮，点整行或名称打开详情弹窗。
    el.grid.querySelectorAll('[data-app-row]').forEach((row) => {
      const app = apps.find((item) => item.id === row.dataset.appRow)
      if (!app) return
      const open = () => openDetailDialog(app)
      row.onclick = (event) => {
        if (event.target?.closest?.('button')) return
        open()
      }
      row.onkeydown = (event) => {
        if (event.target?.closest?.('button')) return
        if (event.key !== 'Enter' && event.key !== ' ') return
        event.preventDefault()
        open()
      }
    })
    el.grid.querySelectorAll('[data-app-install]').forEach((btn) => {
      btn.onclick = (event) => {
        event?.stopPropagation?.()
        const app = apps.find((item) => item.id === btn.dataset.appInstall)
        if (app) openInstallDialog(app)
      }
    })
    el.grid.querySelectorAll('[data-app-update]').forEach((btn) => {
      btn.onclick = (event) => {
        event?.stopPropagation?.()
        void runUpdateApp(btn.dataset.appUpdate, btn)
      }
    })
  }

  async function loadMarket({ refresh = false } = {}) {
    loading = true
    paintLoadError('')
    if (el.refresh) el.refresh.disabled = true
    paintList()
    try {
      const qs = new URLSearchParams()
      if (refresh) qs.set('refresh', '1')
      if (activeCategory && activeCategory !== 'all') qs.set('category', activeCategory)
      if (searchQuery.trim()) qs.set('q', searchQuery.trim())
      const data = await getJson(`/api/app-market?${qs.toString()}`)
      marketData = {
        source: data.source || '',
        updatedAt: data.updatedAt || '',
        error: data.error || '',
        categories: Array.isArray(data.categories) ? data.categories : [],
        apps: Array.isArray(data.apps) ? data.apps : [],
        allCount: data.allCount ?? (Array.isArray(data.apps) ? data.apps.length : 0),
      }
    } catch (error) {
      marketData = { ...marketData, error: error instanceof Error ? error.message : String(error) }
      paintLoadError(marketData.error)
      if (typeof notifyError === 'function') notifyError(error)
    } finally {
      loading = false
      if (el.refresh) el.refresh.disabled = false
      paintSourceHint()
      paintCategories()
      paintList()
    }
  }

  function renderRequirementsHtml(req) {
    if (!req) return ''
    const items = []
    for (const k of req.keys || []) {
      const tag = k.required ? t('必填') : t('可选')
      const link = safeHref(k.url)
      items.push(`<li><strong>${escapeHtml(k.name)}</strong>（${escapeHtml(tag)}）：${escapeHtml(k.label)}${link ? ` <a href="${escapeHtml(link)}" target="_blank" rel="noopener">${escapeHtml(t('获取说明'))}</a>` : ''}</li>`)
    }
    for (const ext of req.externalApps || []) {
      items.push(`<li>${escapeHtml(t('外部软件：'))}${escapeHtml(ext)}</li>`)
    }
    const note = req.displayNotes || ''
    if (!items.length && !note) return ''
    return `<div class="app-req-box">
      <div class="app-req-title">${escapeHtml(t('前置与使用提示'))}</div>
      ${items.length ? `<ul class="app-req-list">${items.join('')}</ul>` : ''}
      ${note ? `<p class="hint app-req-note">${escapeHtml(note)}</p>` : ''}
    </div>`
  }

  function openDetailDialog(app) {
    if (!el.detailDialog) return
    el.detailTitle.textContent = app.displayName || app.id
    const repoUrl = app.repository ? `https://github.com/${app.repository}` : ''
    const homeUrl = safeHref(app.homepage)
    const pluginsHtml = (app.plugins || []).map((p) => {
      const isGh = String(p.spec || '').startsWith('github:')
      return `<li><code>${escapeHtml(p.name)}@${escapeHtml(p.spec)}</code><span class="app-badge">${escapeHtml(isGh ? 'GitHub' : 'npm')}</span></li>`
    }).join('')

    el.detailBody.innerHTML = `
      <p class="app-detail-desc">${escapeHtml(app.displayDescription || app.displaySummary || '')}</p>
      <div class="app-detail-meta">
        <span>${escapeHtml(t('配方版本'))}：<code>v${escapeHtml(app.version)}</code></span>
        <span>${escapeHtml(t('兼容 DSH'))}：<code>${escapeHtml(app.dshVersion)}</code></span>
        ${app.author ? `<span>${escapeHtml(t('作者'))}：${escapeHtml(app.author)}</span>` : ''}
      </div>
      <div class="app-detail-section">
        <div class="app-detail-label">${escapeHtml(t('包含锁定插件'))}</div>
        <ul class="app-plugin-list">${pluginsHtml}</ul>
      </div>
      ${renderRequirementsHtml(app.requirements)}
      ${(homeUrl || repoUrl) ? `<div class="app-detail-links">
        ${homeUrl ? `<a href="${escapeHtml(homeUrl)}" target="_blank" rel="noopener">${escapeHtml(t('项目主页'))}</a>` : ''}
        ${repoUrl ? `<a href="${escapeHtml(repoUrl)}" target="_blank" rel="noopener">GitHub</a>` : ''}
      </div>` : ''}
    `

    const firstPreset = (app.installedPresets || [])[0] || null
    const actionBtns = []
    if (firstPreset) {
      if (app.updateAvailable) {
        actionBtns.push(`<button type="button" class="primary" id="appDetailUpdateBtn">${escapeHtml(t('更新配方'))}</button>`)
      }
      actionBtns.push(`<button type="button" class="ghost" id="appDetailOpenHomeBtn">${escapeHtml(t('在我的应用中查看'))}</button>`)
      actionBtns.push(`<button type="button" class="ghost danger" id="appDetailUninstallBtn">${escapeHtml(t('卸载'))}</button>`)
      actionBtns.push(`<button type="button" class="ghost" id="appDetailInstallAnotherBtn">${escapeHtml(t('再装一份独立副本'))}</button>`)
    } else {
      actionBtns.push(`<button type="button" class="primary" id="appDetailInstallBtn">${escapeHtml(t('安装到我的应用'))}</button>`)
    }
    el.detailActions.innerHTML = actionBtns.join('')

    byId('appDetailInstallBtn')?.addEventListener('click', async () => {
      await closeModal(el.detailDialog)
      openInstallDialog(app)
    })
    byId('appDetailInstallAnotherBtn')?.addEventListener('click', async () => {
      await closeModal(el.detailDialog)
      openInstallDialog(app)
    })
    byId('appDetailUpdateBtn')?.addEventListener('click', async (ev) => {
      await runUpdateApp(firstPreset.id, ev.currentTarget)
      await closeModal(el.detailDialog)
    })
    byId('appDetailOpenHomeBtn')?.addEventListener('click', async () => {
      await closeModal(el.detailDialog)
      if (el.dialog && !el.dialog.hidden) await closeModal(el.dialog)
      if (typeof showPane === 'function') void showPane('control')
    })
    byId('appDetailUninstallBtn')?.addEventListener('click', async () => {
      await closeModal(el.detailDialog)
      openUninstallDialog(firstPreset)
    })

    openModal(el.detailDialog)
  }

  function paintInstallProgress(progress) {
    if (!el.installProgress || !el.installProgressBar || !el.installProgressText) return
    if (!progress || progress.phase === 'idle') {
      el.installProgress.hidden = true
      el.installProgressText.hidden = true
      el.installProgressText.textContent = ''
      el.installProgressBar.style.width = '0%'
      return
    }
    el.installProgress.hidden = false
    el.installProgressText.hidden = false
    const phaseMap = {
      dsh: t('正在安装兼容的 DSH 内核…'),
      prepare: t('正在创建独立配置目录…'),
      install: t('正在安装锁定版本插件…'),
      resolve: t('正在解析插件依赖…'),
      download: t('正在下载插件包…'),
      finalize: t('正在写入实例与启动项…'),
    }
    const total = Number(progress.total) || 0
    const done = Number(progress.done) || 0
    const pct = total > 0 ? Math.min(96, Math.max(8, Math.round((done / total) * 100))) : (progress.phase === 'finalize' ? 92 : 35)
    el.installProgressBar.style.width = `${pct}%`
    el.installProgressText.textContent = phaseMap[progress.phase] || t('正在安装应用…')
  }

  function openInstallDialog(app) {
    if (!el.installDialog) return
    installTarget = app
    el.installTitle.textContent = t('安装 {name}', { name: app.displayName || app.id })
    el.installSummary.textContent = app.displaySummary || ''
    el.installName.value = (app.displayName || app.id).slice(0, 32)
    el.installProfile.value = ''
    el.installProfile.placeholder = `app-${app.id}`
    el.installError.hidden = true
    el.installError.textContent = ''
    paintInstallProgress(null)

    if (app.dshCompatibleLocal) {
      el.installDshBox.innerHTML = `<p class="hint">${escapeHtml(t('本机已安装兼容 DSH {version}（要求 {range}），将直接复用。', { version: app.localDshVersion, range: app.dshVersion }))}</p>`
      if (el.installAutoDsh) {
        el.installAutoDsh.checked = false
        el.installAutoDsh.closest('label').hidden = true
      }
    } else {
      el.installDshBox.innerHTML = `<p class="hint is-warn">${escapeHtml(t('本机尚未安装满足 {range} 的 DSH 内核，需要自动下载并安装兼容版本。', { range: app.dshVersion }))}</p>`
      if (el.installAutoDsh) {
        el.installAutoDsh.checked = true
        el.installAutoDsh.closest('label').hidden = false
      }
    }

    el.installPlugins.innerHTML = (app.plugins || [])
      .map((p) => `<li><code>${escapeHtml(p.name)}@${escapeHtml(p.spec)}</code></li>`)
      .join('')
    el.installReqs.innerHTML = renderRequirementsHtml(app.requirements)
    el.installSubmit.disabled = false
    openModal(el.installDialog)
  }

  async function submitInstall(event) {
    event?.preventDefault?.()
    if (!installTarget) return
    el.installError.hidden = true
    el.installSubmit.disabled = true
    paintInstallProgress({ phase: 'prepare' })
    try {
      const res = await post('/api/app-market/install', {
        appId: installTarget.id,
        name: el.installName.value.trim(),
        profile: el.installProfile.value.trim(),
        autoInstallDsh: Boolean(el.installAutoDsh?.checked),
      })
      paintInstallProgress(null)
      await closeModal(el.installDialog)
      const hint = res.postInstallHints ? `（${res.postInstallHints}）` : ''
      if (typeof notify === 'function') notify(t('已安装「{name}」到我的应用{hint}', { name: res.preset?.name || installTarget.displayName, hint }))
      if (el.dialog && !el.dialog.hidden) await loadMarket()
    } catch (error) {
      paintInstallProgress(null)
      el.installError.textContent = error instanceof Error ? error.message : String(error)
      el.installError.hidden = false
      if (el.installAutoDsh && /DSH/.test(el.installError.textContent)) {
        el.installAutoDsh.closest('label').hidden = false
        el.installAutoDsh.checked = true
      }
    } finally {
      el.installSubmit.disabled = false
    }
  }

  async function runUpdateApp(presetId, button) {
    if (!presetId) return
    if (button) button.disabled = true
    try {
      const res = await post('/api/app-market/update', { presetId, autoInstallDsh: true })
      if (typeof notify === 'function') notify(t('已将「{name}」更新到最新配方', { name: res.preset?.name || '' }))
      await loadMarket()
    } catch (error) {
      if (typeof notifyError === 'function') notifyError(error)
    } finally {
      if (button) button.disabled = false
    }
  }

  function openUninstallDialog(preset) {
    if (!el.uninstallDialog || !preset) return
    uninstallTarget = preset
    el.uninstallTitle.textContent = t('卸载 {name}', { name: preset.name || preset.id })
    el.uninstallDesc.textContent = t('默认仅从「我的应用」移除此入口，保留其隔离配置目录与数据。')
    // 按拍板规范：卸载弹窗默认不勾选清理配置目录
    if (el.uninstallRemoveData) el.uninstallRemoveData.checked = false
    el.uninstallError.hidden = true
    el.uninstallError.textContent = ''
    el.uninstallConfirm.disabled = false
    openModal(el.uninstallDialog)
  }

  async function confirmUninstall() {
    if (!uninstallTarget) return
    el.uninstallConfirm.disabled = true
    el.uninstallError.hidden = true
    try {
      await post('/api/app-market/uninstall', {
        presetId: uninstallTarget.id,
        removeData: Boolean(el.uninstallRemoveData?.checked),
      })
      closeModal(el.uninstallDialog)
      if (typeof notify === 'function') notify(t('已移除「{name}」', { name: uninstallTarget.name || '' }))
      uninstallTarget = null
      if (marketData.apps.length) void loadMarket()
    } catch (error) {
      el.uninstallError.textContent = error instanceof Error ? error.message : String(error)
      el.uninstallError.hidden = false
    } finally {
      el.uninstallConfirm.disabled = false
    }
  }

  function openExportDialog(preset) {
    if (!el.exportDialog || !preset) return
    exportPresetId = preset.id
    lastExported = null
    el.exportName.value = (preset.name || '').slice(0, 32)
    el.exportVersion.value = preset.sourceAppVersion || '1.0.0'
    el.exportCategory.value = 'tools'
    el.exportSummary.value = ''
    el.exportNotes.value = ''
    el.exportMeta.innerHTML = `<p class="hint">${escapeHtml(t('导出时会自动脱敏：剥离本机目录、端口、代理、模型 Key、补丁配置、MCP 与本机路径插件，仅保留锁定版本的第三方插件清单。'))}</p>`
    el.exportPreview.value = ''
    el.exportPreview.hidden = true
    el.exportError.hidden = true
    el.exportCopy.hidden = true
    el.exportDownload.hidden = true
    openModal(el.exportDialog)
  }

  async function submitExport(event) {
    event?.preventDefault?.()
    if (!exportPresetId) return
    el.exportError.hidden = true
    el.exportSubmit.disabled = true
    try {
      const res = await post('/api/app-market/export', {
        presetId: exportPresetId,
        name: el.exportName.value.trim(),
        version: el.exportVersion.value.trim(),
        category: el.exportCategory.value,
        summary: el.exportSummary.value.trim(),
        notes: el.exportNotes.value.trim(),
      })
      lastExported = res
      el.exportPreview.value = `${JSON.stringify(res.appJson, null, 2)}\n`
      el.exportPreview.hidden = false
      el.exportCopy.hidden = false
      el.exportDownload.hidden = false
      const warnHtml = (res.warnings || []).map((w) => `<p class="hint is-warn">${escapeHtml(w)}</p>`).join('')
      el.exportMeta.innerHTML = `<p class="hint">${escapeHtml(t('已生成脱敏配方 {file}，共 {n} 个锁定插件。', { file: res.filename, n: res.appJson.plugins.length }))}</p>${warnHtml}`
    } catch (error) {
      el.exportError.textContent = error instanceof Error ? error.message : String(error)
      el.exportError.hidden = false
    } finally {
      el.exportSubmit.disabled = false
    }
  }

  function downloadExportedJson() {
    if (!lastExported) return
    const text = `${JSON.stringify(lastExported.appJson, null, 2)}\n`
    const blob = new Blob([text], { type: 'application/json;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = lastExported.filename || 'app.json'
    document.body.appendChild(a)
    a.click()
    a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  function openImportDialog() {
    if (!el.importDialog) return
    inspectedImport = null
    if (el.importFile) el.importFile.value = ''
    el.importText.value = ''
    el.importPreview.innerHTML = ''
    el.importPreview.hidden = true
    el.importName.value = ''
    el.importProfile.value = ''
    el.importName.closest('.app-import-fields').hidden = true
    el.importAutoDshWrap.hidden = true
    el.importAutoDsh.checked = false
    el.importError.hidden = true
    el.importApplyBtn.disabled = true
    el.importApplyBtn.hidden = true
    openModal(el.importDialog)
  }

  async function inspectImportContent() {
    const content = el.importText.value.trim()
    if (!content) {
      el.importError.textContent = t('请选择或粘贴 app.json 内容')
      el.importError.hidden = false
      return
    }
    el.importError.hidden = true
    el.importInspectBtn.disabled = true
    try {
      const res = await post('/api/app-market/import/inspect', { content })
      inspectedImport = res
      el.importPreview.hidden = false
      if (!res.ok) {
        el.importApplyBtn.hidden = true
        el.importApplyBtn.disabled = true
        el.importName.closest('.app-import-fields').hidden = true
        el.importPreview.innerHTML = `<div class="app-import-errors">${(res.errors || []).map((e) => `<p class="hint is-error">${escapeHtml(e)}</p>`).join('')}</div>`
        return
      }
      const risksHtml = (res.risks || []).map((r) => `<li>${escapeHtml(r)}</li>`).join('')
      const warnsHtml = (res.warnings || []).map((w) => `<li>${escapeHtml(w)}</li>`).join('')
      const pluginsHtml = (res.app.plugins || []).map((p) => `<li><code>${escapeHtml(p.name)}@${escapeHtml(p.spec)}</code></li>`).join('')
      el.importPreview.innerHTML = `
        <div class="app-risk-box">
          <div class="app-risk-title">${escapeHtml(t('导入前风险确认'))}</div>
          <ul>${risksHtml}</ul>
          ${warnsHtml ? `<ul>${warnsHtml}</ul>` : ''}
        </div>
        <div class="app-detail-section">
          <div class="app-detail-label">${escapeHtml(t('将安装的锁定插件'))}</div>
          <ul class="app-plugin-list">${pluginsHtml}</ul>
          <p class="hint">${escapeHtml(t('目标 DSH：{version}（{status}）', {
            version: res.dsh?.version || res.app.dshVersion,
            status: res.dsh?.installed ? t('本机已安装') : t('需自动安装'),
          }))}</p>
        </div>
      `
      el.importName.value = (res.app.displayName || res.app.id).slice(0, 32)
      el.importProfile.value = ''
      el.importProfile.placeholder = res.suggestedProfile || `app-${res.app.id}`
      el.importName.closest('.app-import-fields').hidden = false
      if (res.dsh && !res.dsh.installed) {
        el.importAutoDshWrap.hidden = false
        el.importAutoDsh.checked = true
      } else {
        el.importAutoDshWrap.hidden = true
        el.importAutoDsh.checked = false
      }
      el.importApplyBtn.hidden = false
      el.importApplyBtn.disabled = false
    } catch (error) {
      el.importError.textContent = error instanceof Error ? error.message : String(error)
      el.importError.hidden = false
    } finally {
      el.importInspectBtn.disabled = false
    }
  }

  async function applyImport() {
    if (!inspectedImport?.token) return
    el.importApplyBtn.disabled = true
    el.importError.hidden = true
    try {
      const res = await post('/api/app-market/import/apply', {
        token: inspectedImport.token,
        name: el.importName.value.trim(),
        profile: el.importProfile.value.trim(),
        autoInstallDsh: Boolean(el.importAutoDsh?.checked),
      })
      await closeModal(el.importDialog)
      if (typeof notify === 'function') notify(t('已导入并安装「{name}」', { name: res.preset?.name || '' }))
      inspectedImport = null
      if (el.dialog && !el.dialog.hidden) await loadMarket()
      else if (typeof showPane === 'function') void showPane('control')
    } catch (error) {
      el.importError.textContent = error instanceof Error ? error.message : String(error)
      el.importError.hidden = false
    } finally {
      el.importApplyBtn.disabled = false
    }
  }

  async function openMarketDialog() {
    if (!el.dialog) return
    openModal(el.dialog, el.search || el.dialogClose)
    await loadMarket()
  }

  async function closeMarketDialog() {
    if (!el.dialog) return
    await closeModal(el.dialog)
  }

  // 事件绑定
  let searchTimer = null
  el.dialogClose?.addEventListener('click', () => { void closeMarketDialog() })
  el.search?.addEventListener('input', () => {
    searchQuery = el.search.value
    clearTimeout(searchTimer)
    searchTimer = setTimeout(() => { void loadMarket() }, 180)
  })
  el.refresh?.addEventListener('click', () => { void loadMarket({ refresh: true }) })
  el.importOpen?.addEventListener('click', () => openImportDialog())
  el.detailClose?.addEventListener('click', () => closeModal(el.detailDialog))
  el.installClose?.addEventListener('click', () => closeModal(el.installDialog))
  el.installCancel?.addEventListener('click', () => closeModal(el.installDialog))
  el.installForm?.addEventListener('submit', submitInstall)
  el.uninstallClose?.addEventListener('click', () => closeModal(el.uninstallDialog))
  el.uninstallCancel?.addEventListener('click', () => closeModal(el.uninstallDialog))
  el.uninstallConfirm?.addEventListener('click', confirmUninstall)
  el.exportClose?.addEventListener('click', () => closeModal(el.exportDialog))
  el.exportForm?.addEventListener('submit', submitExport)
  el.exportCopy?.addEventListener('click', async () => {
    if (!el.exportPreview?.value) return
    try {
      await navigator.clipboard.writeText(el.exportPreview.value)
      if (typeof notify === 'function') notify(t('已复制 app.json 到剪贴板'))
    } catch {
      if (typeof notify === 'function') notify(t('复制失败'))
    }
  })
  el.exportDownload?.addEventListener('click', downloadExportedJson)
  el.importClose?.addEventListener('click', () => closeModal(el.importDialog))
  el.importCancel?.addEventListener('click', () => closeModal(el.importDialog))
  el.importFile?.addEventListener('change', async () => {
    const file = el.importFile.files?.[0]
    if (!file) return
    const text = await file.text()
    el.importText.value = text
    await inspectImportContent()
  })
  el.importInspectBtn?.addEventListener('click', inspectImportContent)
  el.importApplyBtn?.addEventListener('click', applyImport)

  // 子弹窗同样支持点遮罩和 Esc 关闭；它们叠在应用市场弹窗之上，关闭后回到市场列表。
  if (typeof trapPackDialog === 'function') {
    trapPackDialog(el.detailDialog, () => { void closeModal(el.detailDialog) })
    trapPackDialog(el.installDialog, () => { void closeModal(el.installDialog) })
    trapPackDialog(el.uninstallDialog, () => { void closeModal(el.uninstallDialog) })
    trapPackDialog(el.exportDialog, () => { void closeModal(el.exportDialog) })
    trapPackDialog(el.importDialog, () => { void closeModal(el.importDialog) })
  }

  globalThis.appMarketUi = {
    open: openMarketDialog,
    close: closeMarketDialog,
    load: loadMarket,
    openImportDialog,
    openExportDialog,
    openUninstallDialog,
    onProgress: paintInstallProgress,
  }
  globalThis.onAppMarketProgress = paintInstallProgress
})()
