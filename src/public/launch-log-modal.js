// 启动项日志弹窗、运行中插件诊断条、耗时构成与空间构成（从 index.html 拆出，收进 IIFE）
(() => {
  let launchLogEntry = null
  let launchLogTimer = null
  let launchLogQuery = 0
  let launchLogOpenSeq = 0
  let launchLogReportKey = ''
  let launchLogStorageKey = ''
  // 日志弹窗的页签：原始日志 / 耗时构成 / 空间构成常驻；诊断有数据才跟着原始日志出现
  // 上一次落在第几个页签：切换时用它决定面板从左边还是右边进场
  let launchLogShownIndex = -1
  const launchLogAvailable = { diagnosis: false }
  // 耗时账本按「这一次运行」缓存：同一次运行反复打开直接复用，重启后 runAt 变了才重取。
  const launchReportCache = new Map()
  // 日志正文按启动项缓存：再次打开先显示上次看到的全文，后台刷新再替换，不用空白等一次请求。
  const launchLogTextCache = new Map()
  // 已经打开日志看过的诊断：同一轮运行、同一组问题不再点红点；问题变了或重启后会重新提示。
  function diagnosisSeenKey(entry, warning, rows) {
    return `${entry.id}\0${warning.binding?.attemptId || ''}\0${rows.map(row => `${row.name}@${row.version}:${row.tag}`).join('|')}`
  }

  const isFedLogEntry = (entry) => Boolean(entry?.fedDeviceId)
  const launchLogCacheKey = (entry) => `${entry?.fedDeviceId || 'local'}:${entry?.id || ''}`

  /** 多端互通的启动项日志在对端 core 上：带 x-dsh-connection 走本机代理，本机启动项仍走全局 getJson/post。 */
  async function logApi(entry, path, { method = 'GET', body } = {}) {
    if (!isFedLogEntry(entry)) {
      return method === 'POST' ? post(path, body ?? {}) : getJson(path)
    }
    const headers = { 'x-dsh-connection': entry.fedDeviceId }
    if (method === 'POST') headers['content-type'] = 'application/json'
    const res = await fetch(path, {
      method,
      cache: 'no-store',
      headers,
      ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) {
      const error = new Error(t(data.error || res.statusText || `HTTP ${res.status}`))
      error.status = res.status
      if (data.code) error.code = data.code
      throw error
    }
    return data
  }

  function launchLogVersionOf(entry) {
    if (isFedLogEntry(entry)) {
      if (entry.version && entry.version !== 'auto') return entry.version
      return String(entry.fedRunningVersion || '')
    }
    return resolveLaunchVersion(entry) || ''
  }

  function formatProfileMs(ms) {
    const value = Number(ms) || 0
    return value >= 1000 ? `${(value / 1000).toFixed(2)}s` : `${Math.round(value)}ms`
  }

  /** 三个页签常驻；没内容的页签在面板里显示空状态，不再把按钮收起来。 */
  function paintLaunchLogTabs() {
    for (const button of launchLogTabButtons) {
      const key = button.dataset.logTab
      button.setAttribute('aria-selected', String(key === launchLogTab))
      button.tabIndex = key === launchLogTab ? 0 : -1
    }
    // 选中块的宽/位移在 CSS 里按页签数算；三个页签常驻，索引跟着当前页签走
    const index = launchLogTabButtons.findIndex((button) => button.dataset.logTab === launchLogTab)
    const nextIndex = index < 0 ? 0 : index
    launchLogTabsEl.dataset.count = String(launchLogTabButtons.length)
    launchLogTabsEl.dataset.index = String(nextIndex)
    // 面板顺着页签移动的方向进场：往右切从右边推，往左切从左边推。
    // 同一页签的重复 paint 不能把方向删掉，否则动画会在半路换回默认的淡入。
    const active = launchLogPanels[launchLogTab]
    if (active && launchLogShownIndex >= 0 && launchLogShownIndex !== nextIndex) {
      active.dataset.dir = nextIndex > launchLogShownIndex ? 'right' : 'left'
    }
    launchLogShownIndex = nextIndex
    for (const [key, panel] of Object.entries(launchLogPanels)) {
      panel.hidden = key !== launchLogTab
    }
    // 插件诊断和原始日志同屏，不单独占页签；有诊断数据且停在原始日志时才出现
    launchLogDiagnosisEl.hidden = !(launchLogAvailable.diagnosis && launchLogTab === 'raw')
    launchLogTabsEl.hidden = false
  }

  function syncLaunchLogVisual() {
    paintLaunchLogTabs()
  }

  /** 页签内容为空时的占位行；传空串收起。 */
  function showLaunchLogEmpty(element, text) {
    if (!element) return
    element.hidden = !text
    element.textContent = text || ''
  }

  /** 诊断里的问题行：同一个包只列一次，标签沿用诊断面板的叫法。 */
  function diagnosisIssueRows(report) {
    const rows = []
    const seen = new Set()
    const split = (value) => {
      const text = String(value || '')
      const index = text.lastIndexOf('@')
      return index > 0 ? [text.slice(0, index), text.slice(index + 1)] : [text, '']
    }
    const add = (name, version, tag, detail) => {
      if (!name) return
      const key = `${name}@${version}`
      if (seen.has(key)) return
      seen.add(key)
      rows.push({ name, version, tag, detail: detail || '' })
    }
    for (const item of report?.rejected || []) {
      const [name, version] = split(item.package)
      add(name, version, t('插件版本不兼容'), item.requirements)
    }
    for (const item of report?.failed || []) {
      const [name] = split(item.package || item.id)
      add(name, '', t(/ValidationError|missing required value/.test(item.reason || '') ? '配置问题' : '插件激活异常'), item.reason)
    }
    for (const item of report?.skipped?.entries || []) {
      const reason = item.reason || ''
      const match = /Plugin (\S+) is incompatible with dsh/.exec(reason)
      const [name, version] = split(match?.[1] || item.package)
      add(name, version, t(match ? '插件版本不兼容' : '插件激活异常'), reason)
    }
    return rows
  }

  /** 启动项当前实例的插件诊断；没有问题就不返回。 */
  function launchDiagnosis(entry) {
    // 对端的运行实例不在本机 state 里，首页诊断红点/耗时账本不能拿本机实例顶替。
    if (isFedLogEntry(entry)) return null
    const version = resolveLaunchVersion(entry)
    const live = version ? runningInfo(version, entry.profile, entry.dshHome || state.dshHome) : null
    const warning = live?.diagnosticWarning
    return warning && diagnosisIssueRows(warning.diagnosis).length ? warning : null
  }

  function renderLaunchLogDiagnosis(warning) {
    const rows = warning ? diagnosisIssueRows(warning.diagnosis) : []
    launchLogDiagnosisEl.hidden = !rows.length
    launchLogAvailable.diagnosis = rows.length > 0
    paintLaunchLogTabs()
    launchLogDiagnosisMetaEl.textContent = rows.length ? [warning.profile, warning.version].filter(Boolean).join(' · ') : ''
    launchLogDiagnosisRowsEl.replaceChildren(...rows.map((row) => {
      const line = document.createElement('div')
      line.className = 'launch-log-diag-row'
      const name = document.createElement('span')
      name.className = 'launch-log-diag-name'
      name.textContent = row.version ? `${row.name}@${row.version}` : row.name
      name.title = row.detail
      const tag = document.createElement('span')
      tag.className = 'rc-chip'
      tag.textContent = row.tag
      line.append(name, tag)
      return line
    }))
  }

  /** 启动 CPU 账本：插件按「依赖加载 + 运行」归并，剩余拆为运行时、空闲等待与未归属原生/GC。 */
  function renderLaunchReport(report) {
    const packages = Array.isArray(report?.packages) ? report.packages : []
    const native = Array.isArray(report?.native) ? report.native : []
    const totalOf = (row) => Number(row.totalMs ?? row.cpuMs) || 0
    const sumOf = (rows, pick) => rows.reduce((sum, row) => sum + (pick(row) ? totalOf(row) : 0), 0)
    // 新报告带 plugins：加载耗时已经沿依赖图归并，还带运行耗时；旧报告退回按包算。
    const pluginList = Array.isArray(report?.plugins)
      ? report.plugins.map((row) => ({
        name: String(row.name || ''),
        loadMs: Number(row.loadMs) || 0,
        runMs: Number(row.runMs) || 0,
        totalMs: Number(row.totalMs) || (Number(row.loadMs) || 0) + (Number(row.runMs) || 0),
      })).filter((row) => row.name && row.totalMs >= 1).sort((left, right) => right.totalMs - left.totalMs)
      : null
    const pluginMs = pluginList ? pluginList.reduce((sum, row) => sum + row.totalMs, 0) : sumOf(packages, (row) => row.plugin)
    // 新报告把原生/GC 按调用方归到包，只把找不到调用方的部分单列；旧报告没有归属，全部单列。
    const unattributed = Number(report?.nativeUnattributedMs)
    const nativeMs = Number.isFinite(unattributed) ? unattributed : native.reduce((sum, row) => sum + (Number(row.cpuMs) || 0), 0)
    const cpu = Math.max(1, Number(report.cpuMs) || 0)
    const rawIdleMs = Math.max(0, Number(report?.idleMs) || 0)
    const idleMs = Math.min(rawIdleMs, Math.max(0, cpu - pluginMs - nativeMs))
    const runtimeMs = Math.max(0, cpu - pluginMs - nativeMs - idleMs)
    const ledger = pluginMs + runtimeMs + idleMs + nativeMs
    // 没有采样（连包和原生调用都没有）时没有账本可画，别只显示一条 100% 的运行时。
    if (ledger < 1 || (!packages.length && !native.length && pluginMs < 1)) {
      launchLogPluginsEl.hidden = true
      launchLogPluginsEl.innerHTML = ''
      launchLogWindowEl.textContent = ''
      launchLogRssEl.hidden = true
      showLaunchLogEmpty(launchLogTimeEmptyEl, t('还没有耗时数据'))
      syncLaunchLogVisual()
      return
    }
    const total = Math.max(1, ledger)
    const percent = (ms) => Math.round(ms / total * 100)
    const segments = [
      { key: 'plugin', label: t('插件（加载+运行）'), ms: pluginMs },
      { key: 'node', label: t('运行时与其它'), ms: runtimeMs },
      { key: 'idle', label: t('空闲/I/O 等待'), ms: idleMs },
      { key: 'native', label: t('未归属原生/GC'), ms: nativeMs },
    ].filter((segment) => segment.ms >= 1)
    const splitTitle = (row) => t('JS {cpu} · 原生 {native}', { cpu: formatProfileMs(Number(row.cpuMs) || 0), native: formatProfileMs(Number(row.nativeMs) || 0) })
    const packageTitle = (row) => row.resolveMs === undefined
      ? splitTitle(row)
      : t('加载 {load} · 解析 {resolve} · JS {cpu} · 原生 {native}', {
        load: formatProfileMs(Number(row.loadMs) || 0),
        resolve: formatProfileMs(Number(row.resolveMs) || 0),
        cpu: formatProfileMs(Number(row.cpuMs) || 0),
        native: formatProfileMs(Number(row.nativeMs) || 0),
      })
    const pluginTitle = (row) => pluginList
      ? t('加载 {load} · 运行 {run}', { load: formatProfileMs(row.loadMs), run: formatProfileMs(row.runMs) })
      : splitTitle(row)
    const pluginValue = (row) => pluginList ? row.totalMs : totalOf(row)
    const allPluginRows = pluginList
      ? pluginList
      : packages.filter((row) => row.plugin && totalOf(row) >= 1).sort((left, right) => totalOf(right) - totalOf(left))
    const pluginRows = allPluginRows.slice(0, 5)
    const extraPluginRows = allPluginRows.slice(5)
    const extraPluginMs = extraPluginRows.reduce((sum, row) => sum + pluginValue(row), 0)
    const pluginMax = Math.max(...allPluginRows.map(pluginValue), 1)
    const renderPluginRow = (row) => `<div class="launch-log-bar-row is-plugin"><span class="name" title="${escapeHtml(`${row.name} · ${pluginTitle(row)}`)}">${escapeHtml(row.name)}</span><span class="track"><span class="fill" style="width:${Math.max(2, pluginValue(row) / pluginMax * 100).toFixed(1)}%"></span></span><span class="value">${escapeHtml(formatProfileMs(pluginValue(row)))}</span></div>`
    // Node 内部的采样大多是模块加载/文件扫描，已经体现在插件的加载耗时和运行时里，单列会重复加总。
    const rows = packages
      .filter((row) => row.name !== '(Node 内部)' && row.name !== '(启动器钩子)' && totalOf(row) >= 1)
      .sort((left, right) => totalOf(right) - totalOf(left))
      .slice(0, 5)
    const max = Math.max(...rows.map((row) => totalOf(row)), 1)
    const nativeRows = native.filter((row) => Number(row.cpuMs) >= 1).sort((left, right) => right.cpuMs - left.cpuMs).slice(0, 6)
    const nativeMax = Math.max(...nativeRows.map((row) => Number(row.cpuMs) || 0), 1)
    const chevronSvg = '<svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-chevron-right"/></svg>'
    const hasTechDetails = rows.length > 0 || nativeRows.length > 0
    launchLogWindowEl.textContent = t('窗口 {window} · CPU {cpu}', { window: formatProfileMs(report.windowMs), cpu: formatProfileMs(report.cpuMs) })
    launchLogPluginsEl.innerHTML = `
      <div class="launch-log-ledger" role="img" aria-label="${escapeHtml(segments.map((segment) => `${segment.label} ${formatProfileMs(segment.ms)}`).join('，'))}">${segments.map((segment) => { const pct = percent(segment.ms); return `<span class="ledger-${escapeHtml(segment.key)}" style="flex:${Math.max(segment.ms, total * 0.004)} 1 0" title="${escapeHtml(`${segment.label} ${formatProfileMs(segment.ms)}`)}">${pct >= 6 ? `<span>${pct}%</span>` : ''}</span>` }).join('')}</div>
      <div class="launch-log-legend">${segments.map((segment) => `<span><i class="ledger-${escapeHtml(segment.key)}"></i>${escapeHtml(segment.label)} <b>${escapeHtml(formatProfileMs(segment.ms))}</b></span>`).join('')}</div>
      ${pluginRows.length ? `<div class="launch-log-subhead">${escapeHtml(t('各插件耗时（含依赖加载与运行）'))}</div>
      <div class="launch-log-bars">${pluginRows.map(renderPluginRow).join('')}</div>
      ${extraPluginRows.length ? `<details class="launch-log-more"><summary>${chevronSvg}<span>${escapeHtml(t('展开其余 {n} 个插件（合计 {ms}）', { n: extraPluginRows.length, ms: formatProfileMs(extraPluginMs) }))}</span></summary><div class="launch-log-bars launch-log-more-bars">${extraPluginRows.map(renderPluginRow).join('')}</div></details>` : ''}` : ''}
      <p class="hint launch-log-note">${escapeHtml(t('插件合计 {plugin}%（含它带进来的依赖）；其余为运行时启动、文件扫描与未归属。', { plugin: percent(pluginMs) }))}</p>
      ${hasTechDetails ? `<details class="launch-log-tech"><summary>${chevronSvg}<span>${escapeHtml(t('底层明细（模块与原生调用）'))}</span></summary><div class="launch-log-tech-body">
        ${rows.length ? `<div class="launch-log-subhead">${escapeHtml(t('最耗时的 5 项（不含 Node 内部）'))}</div>
        <div class="launch-log-bars">${rows.map((row) => `<div class="launch-log-bar-row${row.plugin ? ' is-plugin' : ''}"><span class="name" title="${escapeHtml(`${row.name} · ${packageTitle(row)}`)}">${escapeHtml(row.name)}</span><span class="track"><span class="fill" style="width:${Math.max(2, totalOf(row) / max * 100).toFixed(1)}%"></span></span><span class="value">${escapeHtml(formatProfileMs(totalOf(row)))}</span></div>`).join('')}</div>` : ''}
        ${nativeRows.length ? `<div class="launch-log-subhead">${escapeHtml(t('原生与 GC 明细'))}</div>
        <div class="launch-log-bars">${nativeRows.map((row) => `<div class="launch-log-bar-row"><span class="name" title="${escapeHtml(row.name)}">${escapeHtml(row.name)}</span><span class="track"><span class="fill" style="width:${Math.max(2, (Number(row.cpuMs) || 0) / nativeMax * 100).toFixed(1)}%"></span></span><span class="value">${escapeHtml(formatProfileMs(row.cpuMs))}</span></div>`).join('')}</div>
        <p class="hint launch-log-note">${escapeHtml(t('原生/GC 已按最近的 JS 调用方归到包；这里只按系统调用/GC 类型汇总。'))}</p>` : ''}
      </div></details>` : ''}`
    launchLogPluginsEl.hidden = false
    showLaunchLogEmpty(launchLogTimeEmptyEl, '')
    syncLaunchLogVisual()
  }

  async function loadLaunchReport(version, profile, runAt = '', entry = null) {
    const key = `${version}\0${profile}\0${runAt}`
    if (launchLogReportKey === key) return
    launchLogReportKey = key
    const cached = launchReportCache.get(key)
    if (cached) {
      renderLaunchReport(cached)
      return
    }
    showLaunchLogEmpty(launchLogTimeEmptyEl, t('正在读取耗时数据…'))
    launchLogWindowEl.textContent = ''
    launchLogRssEl.hidden = true
    try {
      const path = `/api/plugin-profile?version=${encodeURIComponent(version)}&profile=${encodeURIComponent(profile)}`
      const report = entry ? await logApi(entry, path) : await getJson(path)
      if (launchLogReportKey !== key) return
      if (report?.missing) {
        launchLogPluginsEl.hidden = true
        launchLogPluginsEl.innerHTML = ''
        showLaunchLogEmpty(launchLogTimeEmptyEl, t('还没有耗时数据'))
        syncLaunchLogVisual()
        return
      }
      launchReportCache.set(key, report)
      if (launchReportCache.size > 8) launchReportCache.delete(launchReportCache.keys().next().value)
      renderLaunchReport(report)
    } catch {
      if (launchLogReportKey !== key) return
      launchLogPluginsEl.hidden = true
      launchLogPluginsEl.innerHTML = ''
      showLaunchLogEmpty(launchLogTimeEmptyEl, t('还没有耗时数据'))
      syncLaunchLogVisual()
    }
  }

  /** 启动项的空间构成：版本目录 + 这个 profile 目录，按插件 / 运行时 / 其它依赖 / 配置与数据分。 */
  function renderStorageBreakdown(data) {
    const labels = {
      plugin: t('插件本体'), 'plugin-deps': t('插件依赖'), runtime: t('运行时'),
      'runtime-deps': t('运行时依赖'), data: t('配置与数据'), rest: t('未归类'),
    }
    const segments = (data?.segments || [])
      .map((segment) => ({ ...segment, label: labels[segment.key] || segment.key }))
      .filter((segment) => Number(segment.bytes) >= 1)
    const total = Math.max(1, Number(data?.total) || 0)
    const percent = (bytes) => Math.round(Number(bytes) / total * 100)
    const items = (data?.items || []).filter((item) => Number(item.bytes) >= 1)
    const max = Math.max(...items.map((item) => Number(item.bytes) || 0), 1)
    const plugins = (data?.plugins || []).filter((plugin) => Number(plugin.bytes) >= 1)
    const pluginMax = Math.max(...plugins.map((plugin) => Number(plugin.bytes) || 0), 1)
    const restPlugins = plugins.slice(5)
    launchLogSpaceMetaEl.textContent = t('合计 {size}', { size: formatBytes(data.total) })
    launchLogSpaceBodyEl.innerHTML = `
      <div class="launch-log-ledger" role="img" aria-label="${escapeHtml(segments.map((segment) => `${segment.label} ${formatBytes(segment.bytes)}`).join('，'))}">${segments.map((segment) => `<span class="ledger-${escapeHtml(segment.key)}" style="flex:${Math.max(segment.bytes, total * 0.004)} 1 0" title="${escapeHtml(`${segment.label} ${formatBytes(segment.bytes)}`)}"><span>${percent(segment.bytes)}%</span></span>`).join('')}</div>
      <div class="launch-log-legend">${segments.map((segment) => `<span><i class="ledger-${escapeHtml(segment.key)}"></i>${escapeHtml(segment.label)} <b>${escapeHtml(formatBytes(segment.bytes))}</b></span>`).join('')}</div>
      ${plugins.length ? `<div class="launch-log-subhead">${escapeHtml(t('各插件占用（含它带进来的依赖）'))}</div>
      <div class="launch-log-bars">${plugins.slice(0, 5).map((plugin) => `<div class="launch-log-bar-row is-plugin"><span class="name" title="${escapeHtml(plugin.name)}">${escapeHtml(plugin.name)}</span><span class="track"><span class="fill" style="width:${Math.max(2, (Number(plugin.bytes) || 0) / pluginMax * 100).toFixed(1)}%"></span></span><span class="value">${escapeHtml(formatBytes(plugin.bytes))}</span></div>`).join('')}</div>
      ${restPlugins.length ? `<p class="hint launch-log-note">${escapeHtml(t('其余 {n} 个插件合计 {size}', { n: restPlugins.length, size: formatBytes(restPlugins.reduce((sum, plugin) => sum + Number(plugin.bytes || 0), 0)) }))}</p>` : ''}` : ''}
      <div class="launch-log-subhead">${escapeHtml(t('最占空间的 5 项'))}</div>
      <div class="launch-log-bars">${items.map((item) => `<div class="launch-log-bar-row${item.plugin ? ' is-plugin' : ''}"><span class="name" title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</span><span class="track"><span class="fill" style="width:${Math.max(2, (Number(item.bytes) || 0) / max * 100).toFixed(1)}%"></span></span><span class="value">${escapeHtml(formatBytes(item.bytes))}</span></div>`).join('')}</div>
      <p class="hint launch-log-note">${escapeHtml(t('插件按它引用到的依赖计入（共用依赖按引用它的插件均摊）；合计是版本目录 + 这个配置目录的逻辑大小，pnpm 共享 store 不重复计入。'))}</p>`
    launchLogSpaceBodyEl.hidden = false
    showLaunchLogEmpty(launchLogSpaceEmptyEl, '')
  }

  async function loadStorageBreakdown(entry, version) {
    if (!entry || !version) return
    const profile = entry.profile || 'web'
    const key = `${entry.id}\0${version}\0${profile}`
    launchLogStorageKey = key
    // 面板显不显示只由页签决定（paintLaunchLogTabs）：这里直接取消 hidden，
    // 「正在计算占用…」会叠在原始日志页签下面，而且没有对应的页签按钮
    launchLogSpaceMetaEl.textContent = t('正在计算占用…')
    launchLogSpaceBodyEl.innerHTML = ''
    launchLogSpaceBodyEl.hidden = true
    showLaunchLogEmpty(launchLogSpaceEmptyEl, t('正在计算占用…'))
    try {
      const path = `/api/storage/breakdown?version=${encodeURIComponent(version)}&profile=${encodeURIComponent(profile)}`
      const data = isFedLogEntry(entry)
        ? await logApi(entry, path)
        : await getJson(path, { launchId: entry.id })
      if (launchLogStorageKey !== key) return
      if (!Array.isArray(data?.segments) || !data.segments.length) throw new Error('empty')
      renderStorageBreakdown(data)
    } catch {
      if (launchLogStorageKey !== key) return
      // 算不出来也留在页签里，给一句空状态
      launchLogSpaceMetaEl.textContent = ''
      launchLogSpaceBodyEl.innerHTML = ''
      launchLogSpaceBodyEl.hidden = true
      showLaunchLogEmpty(launchLogSpaceEmptyEl, t('还没有空间占用数据'))
    }
  }

  /** 提示行只在有话说时出现，避免顶部留一条空白。 */
  function setLaunchLogHint(text) {
    launchLogHintEl.textContent = text || ''
    launchLogToolsEl.hidden = !text
  }

  /** 显示用：把 `[ISO] [版本/profile] 正文` 压成 `HH:MM:SS  正文`；导出仍是原文（UTC）。 */
  function simplifyLogText(text) {
    return String(text || '').split(/\r?\n/).map((line) => {
      const match = /^\[(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})(?:\.\d+)?Z\] (?:\[[^\]]+\] )?(.*)$/.exec(line)
      if (!match) return line
      // 日志戳是 UTC，界面要显示本机时间；直接截 "Z" 前面的数字会差 8 小时。
      const date = new Date(`${match[1]}T${match[2]}Z`)
      const clock = Number.isNaN(date.getTime())
        ? match[2]
        : [date.getHours(), date.getMinutes(), date.getSeconds()].map(value => String(value).padStart(2, '0')).join(':')
      return `${clock}  ${match[3]}`
    }).join('\n')
  }

  async function refreshLaunchLog() {
    const entry = launchLogEntry
    if (!entry) return null
    // 诊断跟着状态推送走，日志本身还是每次现读；两件事互不阻塞。
    const warning = launchDiagnosis(entry)
    renderLaunchLogDiagnosis(warning)
    if (warning) {
      // 日志已经打开、诊断也显示出来了，红点就不用再提醒；问题变了会重新出现。
      const rows = diagnosisIssueRows(warning.diagnosis)
      const key = diagnosisSeenKey(entry, warning, rows)
      if (!viewedDiagnosis.has(key)) {
        viewedDiagnosis.add(key)
        paintLaunchHome()
      }
    }
    const query = ++launchLogQuery
    try {
      const data = await logApi(entry, `/api/launch-log?id=${encodeURIComponent(entry.id)}`)
      if (query !== launchLogQuery || launchLogEntry !== entry || launchLogDialogEl.hidden) return null
      const nearBottom = launchLogTextEl.scrollHeight - launchLogTextEl.scrollTop - launchLogTextEl.clientHeight < 24
      const logText = simplifyLogText(data.text)
      // 文本没变就不重写 DOM：轮询每 1.5s 来一次，重复写会把整块文本节点换掉并触发布局重排。
      const textChanged = launchLogTextEl.textContent !== logText
      if (textChanged) {
        launchLogTextEl.textContent = logText
        launchLogTextEl.hidden = !logText.trim()
      }
      showLaunchLogEmpty(launchLogRawEmptyEl, logText.trim() ? '' : t('还没有日志'))
      launchLogTextCache.set(launchLogCacheKey(entry), logText)
      if (launchLogTextCache.size > 8) launchLogTextCache.delete(launchLogTextCache.keys().next().value)
      setLaunchLogHint(data.text
        ? ''
        : t('这个启动项还没有日志。启动一次后，它自己的输出会出现在这里。'))
      const run = Array.isArray(data.runs) ? data.runs[0] : null
      if (run && Number.isFinite(Number(run.startupRssMB))) {
        const at = run.at ? new Date(run.at).toLocaleTimeString() : ''
        launchLogRssEl.hidden = false
        launchLogRssEl.textContent = `RSS ${run.startupRssMB}MB`
        launchLogRssEl.title = t('RSS {mb}MB（进程级）· {at}', { mb: run.startupRssMB, at })
      } else {
        launchLogRssEl.hidden = true
        launchLogRssEl.textContent = ''
        launchLogRssEl.title = ''
      }
      if (nearBottom && textChanged) launchLogTextEl.scrollTop = launchLogTextEl.scrollHeight
      return data
    } catch (error) {
      if (query !== launchLogQuery || launchLogEntry !== entry) return null
      setLaunchLogHint(error?.message || String(error))
      return null
    }
  }

  async function openLaunchLog(entry) {
    if (!entry) return
    launchLogEntry = entry
    const version = launchLogVersionOf(entry)
    // 'auto' 只是启动时的占位值，不是日志/耗时记录里能查的版本号。
    const shownVersion = version === 'auto' ? '' : version
    const cachedText = launchLogTextCache.get(launchLogCacheKey(entry)) || ''
    const where = isFedLogEntry(entry)
      ? [t('GitHub 互通'), entry.fedDeviceName || entry.fedDeviceId].filter(Boolean).join(' · ')
      : (entry.backend === 'wsl' ? `WSL · ${entry.wslDistro || launchWslDistroOf(entry)}` : entry.dshHome || state.dshHome)
    launchLogSubtitleEl.textContent = [entry.name, shownVersion, entry.profile || 'web', where].filter(Boolean).join(' · ')
    launchLogTextEl.textContent = cachedText
    setLaunchLogHint('')
    launchLogLoadingEl.hidden = Boolean(cachedText)
    // 有缓存时正文立刻可见，后台刷新用一个小的转圈提示，别再撑出一整行空白
    launchLogRefreshSpinEl.hidden = !cachedText
    launchLogRssEl.hidden = true
    launchLogRssEl.textContent = ''
    launchLogRssEl.title = ''
    launchLogWindowEl.textContent = ''
    launchLogReportKey = ''
    launchLogPluginsEl.hidden = true
    launchLogPluginsEl.innerHTML = ''
    launchLogStorageKey = ''
    launchLogSpaceEl.hidden = true
    launchLogSpaceMetaEl.textContent = ''
    launchLogSpaceBodyEl.innerHTML = ''
    // 三个页签常驻：空数据先收起空状态，等各自的加载结果再决定写什么
    showLaunchLogEmpty(launchLogTimeEmptyEl, '')
    showLaunchLogEmpty(launchLogSpaceEmptyEl, '')
    showLaunchLogEmpty(launchLogRawEmptyEl, '')
    launchLogTextEl.hidden = !cachedText.trim()
    launchLogTab = 'raw'
    launchLogShownIndex = -1
    for (const panel of Object.values(launchLogPanels)) delete panel.dataset.dir
    launchLogAvailable.diagnosis = false
    renderLaunchLogDiagnosis(null)
    syncLaunchLogVisual()
    const openToken = ++launchLogOpenSeq
    await showDialog(launchLogDialogEl)
    if (openToken !== launchLogOpenSeq || launchLogDialogEl.hidden) return
    // 打开后把焦点迁入日志弹窗，确保按 Esc 能立刻关闭而不是留在背后按钮上
    if (!launchLogDialogEl.contains(document.activeElement)) {
      document.getElementById('launchLogClose')?.focus?.()
    }
    launchLogTextEl.scrollTop = launchLogTextEl.scrollHeight
    const data = await refreshLaunchLog()
    if (openToken !== launchLogOpenSeq || launchLogDialogEl.hidden) return
    launchLogRefreshSpinEl.hidden = true
    // 日志已经画出来了就收起加载行：后面的耗时/空间是各自面板的事，
    // 不能让它继续占着固定高度里的一大块空白
    launchLogLoadingEl.hidden = true
    if (version && version !== 'auto') await loadLaunchReport(version, entry.profile || 'web', data?.runs?.[0]?.at || '', entry)
    if (openToken !== launchLogOpenSeq || launchLogDialogEl.hidden) return
    if (version) void loadStorageBreakdown(entry, version)
    clearInterval(launchLogTimer)
    launchLogTimer = setInterval(() => {
      if (!launchLogDialogEl.hidden && !document.hidden) void refreshLaunchLog()
    }, 1500)
  }

  function closeLaunchLog() {
    launchLogEntry = null
    launchLogStorageKey = ''
    launchLogShownIndex = -1
    launchLogOpenSeq += 1
    launchLogQuery += 1
    launchLogLoadingEl.hidden = true
    clearInterval(launchLogTimer)
    launchLogTimer = null
    void hideDialog(launchLogDialogEl)
  }

  async function copyLaunchLog() {
    const text = launchLogTextEl.textContent || ''
    if (!text) return
    try {
      await navigator.clipboard.writeText(text)
      notify(t('已复制'), t('复制日志'))
    } catch (error) {
      notify(error?.message || String(error))
    }
  }

  async function exportLaunchLog() {
    const entry = launchLogEntry
    if (!entry) return
    try {
      const response = await fetch(`/api/launch-log/export?id=${encodeURIComponent(entry.id)}`, {
        cache: 'no-store',
        ...(isFedLogEntry(entry) ? { headers: { 'x-dsh-connection': entry.fedDeviceId } } : {}),
      })
      if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || t('导出失败。'))
      const url = URL.createObjectURL(await response.blob())
      const link = document.createElement('a')
      link.href = url
      link.download = `launch-${String(entry.name || entry.id).replace(/[^\w.-]+/g, '_')}-${new Date().toISOString().slice(0, 10)}.log`
      document.body.append(link)
      link.click()
      link.remove()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
    } catch (error) {
      notify(error?.message || String(error))
    }
  }

  async function clearLaunchLog() {
    const entry = launchLogEntry
    if (!entry) return
    if (!await appConfirm(t('清空这个启动项的日志？'))) return
    try {
      await logApi(entry, '/api/launch-log/clear', { method: 'POST', body: { id: entry.id } })
      launchLogTextEl.textContent = ''
      launchLogTextCache.delete(launchLogCacheKey(entry))
      launchLogCardEl.hidden = true
      setLaunchLogHint(t('日志已清空。'))
    } catch (error) {
      setLaunchLogHint(error?.message || String(error))
    }
  }

  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && launchLogEntry && !launchLogDialogEl.hidden) void refreshLaunchLog()
    })
  }

  Object.assign(globalThis, {
    diagnosisSeenKey,
    paintLaunchLogTabs,
    diagnosisIssueRows,
    openLaunchLog,
    closeLaunchLog,
    copyLaunchLog,
    exportLaunchLog,
    clearLaunchLog,
  })
})()
