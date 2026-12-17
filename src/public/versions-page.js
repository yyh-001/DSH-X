// 设置 → 版本管理页（M1）：本机 DSH 运行时的唯一完整管理处。
// 数据只来自 GET /api/versions/overview；安装 / 卸载 / 优化 / 检测更新沿用 version-manager.js
// 已经过测试的同一套动作（globalThis 上导出的 manualInstallVersion / optimizeVersion /
// uninstallVersion / checkVersions），这里不维护第二套版本业务逻辑，也不在页面里重算
// 「哪个版本能删」——按钮能不能点只看服务端返回的 can* 与 protectReasons。
// 旧的 versionManageDialog 保留为启动项 / 实例编辑弹窗里的就地快捷入口，与这里共用同一批状态。
(() => {
  'use strict'

  // ---------- 全局状态的安全读取（index.html 里的 let 是全局词法绑定，测试环境可能没有） ----------
  function appState() {
    try { return typeof state !== 'undefined' && state && typeof state === 'object' ? state : {} } catch { return {} }
  }
  function appAction() {
    try { return typeof action !== 'undefined' ? str(action) : '' } catch { return '' }
  }
  function appTarget() {
    return typeof globalThis.__versionActionTarget === 'string' ? globalThis.__versionActionTarget : ''
  }
  function appProgress() {
    try { return typeof installProgress !== 'undefined' ? installProgress : null } catch { return null }
  }
  function appRemote() {
    try { return typeof remote !== 'undefined' && remote && typeof remote === 'object' ? remote : {} } catch { return {} }
  }
  function sharedCheck() {
    try { return typeof versionCheck !== 'undefined' && versionCheck && typeof versionCheck === 'object' ? versionCheck : {} } catch { return {} }
  }
  function paneActive() {
    try { return typeof currentPane !== 'undefined' && currentPane === 'versions' } catch { return false }
  }
  function pageLang() {
    try { return lang === 'en' ? 'en' : 'zh' } catch { return 'zh' }
  }

  const asList = (value) => (Array.isArray(value) ? value : [])
  const str = (value) => (value === null || value === undefined ? '' : String(value))
  /** M2 统计字段的 null / undefined 都是「不知道」，必须保留为 null；只有真正有限的数字才收下。 */
  const numOrNull = (value) => (value === null || value === undefined || value === '' || !Number.isFinite(Number(value)) ? null : Number(value))

  // ---------- 纯模型函数（不碰 DOM；测试直接通过 versionsPage.helpers 调） ----------

  /** 保留个数只认 1–20 的整数，越界回落到默认 2（与服务端 safeKeepVersions 的 1–20 同口径，0 会被服务端拒绝）。 */
  function normalizeKeep(value) {
    const n = Number(value)
    return Number.isInteger(n) && n >= 1 && n <= 20 ? n : 2
  }

  function normalizeOperation(op) {
    if (!op || typeof op !== 'object') return null
    const kind = str(op.kind)
    if (!kind) return null
    return {
      kind,
      version: str(op.version),
      phase: str(op.phase),
      done: Number.isFinite(Number(op.done)) ? Number(op.done) : 0,
      total: Number.isFinite(Number(op.total)) ? Number(op.total) : 0,
    }
  }

  /** 把接口响应收成页面放心渲染的形状：缺字段/坏字段都不至于让整页抛错，但绝不替服务端判定能不能删。 */
  function normalizeOverview(data) {
    const installed = asList(data && data.installed)
      .filter((item) => item && typeof item === 'object' && item.version)
      .map((item) => ({
        version: String(item.version),
        managed: item.managed !== false,
        installKind: str(item.installKind) || (item.managed === false ? 'system' : 'managed'),
        installer: str(item.installer).toLowerCase(),
        shared: item.shared === true || str(item.installer).toLowerCase() === 'pnpm',
        sizeBytes: item.sizeBytes === null || item.sizeBytes === undefined || !Number.isFinite(Number(item.sizeBytes)) ? null : Number(item.sizeBytes),
        sizeState: str(item.sizeState) || 'fresh',
        sizeLogicalBytes: numOrNull(item.sizeLogicalBytes),
        sizeExclusiveBytes: numOrNull(item.sizeExclusiveBytes),
        sizeSharedBytes: numOrNull(item.sizeSharedBytes),
        usage: asList(item.usage).filter((u) => u && typeof u === 'object').map((u) => ({ ...u })),
        protectReasons: asList(item.protectReasons).filter((r) => r && typeof r === 'object').map((r) => ({ ...r })),
        canUninstall: item.canUninstall === true,
        canOptimize: item.canOptimize === true,
        canCleanup: item.canCleanup === true,
        running: item.running === true,
      }))
    const total = data && data.totalBytes !== null && data.totalBytes !== undefined && Number.isFinite(Number(data.totalBytes))
      ? Number(data.totalBytes) : null
    const reclaimableBytes = data && data.reclaimableBytes !== null && data.reclaimableBytes !== undefined && Number.isFinite(Number(data.reclaimableBytes))
      ? Number(data.reclaimableBytes) : null
    return {
      installed,
      totalBytes: total,
      dedupedTotalBytes: numOrNull(data && data.dedupedTotalBytes),
      storeBytes: numOrNull(data && data.storeBytes),
      sharedSavedBytes: numOrNull(data && data.sharedSavedBytes),
      storePrunePending: Boolean(data && data.storePrunePending === true),
      reclaimable: asList(data && data.reclaimable).filter((item) => item && item.version).map((item) => ({
        version: String(item.version),
        sizeBytes: Number.isFinite(Number(item.sizeBytes)) ? Number(item.sizeBytes) : 0,
      })),
      reclaimableBytes,
      autoClean: {
        enabled: !(data && data.autoClean && data.autoClean.enabled === false),
        keep: normalizeKeep(data && data.autoClean ? data.autoClean.keep : undefined),
      },
      operation: normalizeOperation(data && data.operation),
    }
  }

  function remoteVersionNames(remoteData) {
    if (typeof versionNames === 'function') return versionNames(remoteData && remoteData.versions)
    return asList(remoteData && remoteData.versions)
      .map((item) => (typeof item === 'string' ? item.trim() : str(item && item.version).trim()))
      .filter(Boolean)
  }

  /** 可安装 = 远程列表（含 latest 标签）减去已装；与旧弹窗同口径，按版本号从新到旧。 */
  function availableVersions(overview, remoteData) {
    const installed = new Set(asList(overview && overview.installed).map((item) => String(item.version)))
    const latest = str(remoteData && remoteData.latest)
    const all = [...new Set([latest, ...remoteVersionNames(remoteData || {})].filter(Boolean))]
    return all.filter((version) => !installed.has(version)).sort((a, b) => compareVersion(b, a))
  }

  function filterVersions(list, term) {
    const needle = str(term).trim().toLowerCase()
    if (!needle) return list
    return asList(list).filter((version) => String(version).toLowerCase().includes(needle))
  }

  function sortedInstalled(overview) {
    return [...asList(overview && overview.installed)].sort((a, b) => compareVersion(b.version, a.version))
  }

  /** 确认框与 POST body 都用这份清单：只清服务端 reclaimable 里的（它就是 canCleanup 的子集）。 */
  function cleanupCandidates(overview) {
    const seen = new Set()
    const out = []
    for (const item of asList(overview && overview.reclaimable)) {
      if (!item || !item.version || seen.has(item.version)) continue
      seen.add(item.version)
      out.push({ version: String(item.version), sizeBytes: Number.isFinite(Number(item.sizeBytes)) ? Number(item.sizeBytes) : 0 })
    }
    return out.sort((a, b) => compareVersion(b.version, a.version))
  }

  /** 单个版本的逻辑大小（pnpm 版本优先用 sizeLogicalBytes；旧数据只有 sizeBytes）：计算中以占位符替代，系统安装明确写「不统计」。 */
  function sizeTextFor(item) {
    if (!item) return '—'
    if (item.managed === false) return t('不统计')
    if (item.sizeState === 'calculating') return t('正在计算…')
    if (item.sizeState === 'error') return t('计算失败')
    const logical = item.sizeLogicalBytes !== null && item.sizeLogicalBytes !== undefined ? Number(item.sizeLogicalBytes) : (item.sizeBytes === null || item.sizeBytes === undefined ? null : Number(item.sizeBytes))
    if (logical === null || !Number.isFinite(logical)) return '—'
    return formatBytes(logical)
  }

  /** 共享存储（pnpm）版本：硬链接复用 store 里的文件，不能再按 npm 扁平布局去 dedupe。 */
  function isSharedVersion(item) {
    return Boolean(item && (item.shared === true || str(item.installer).toLowerCase() === 'pnpm'))
  }

  /** 独占字节单独一行显示：0 也要显示（都是共享文件时独占就是 0），不知道（null）时才不显示。 */
  function exclusiveTextFor(item) {
    if (!item || item.managed === false) return ''
    if (item.sizeState === 'calculating' || item.sizeState === 'error') return ''
    if (item.sizeExclusiveBytes === null || item.sizeExclusiveBytes === undefined) return ''
    const bytes = Number(item.sizeExclusiveBytes)
    if (!Number.isFinite(bytes)) return ''
    return t('独占 {size}', { size: formatBytes(bytes) })
  }

  /** 大小的悬停说明：逻辑 / 独占 / 共享（共享字节放在 title，不占行的宽度）。旧数据没有这些字段时返回空串。 */
  function sizeTitleFor(item) {
    if (!item || item.managed === false) return ''
    if (item.sizeState === 'calculating' || item.sizeState === 'error') return ''
    const parts = []
    if (item.sizeLogicalBytes !== null && item.sizeLogicalBytes !== undefined && Number.isFinite(Number(item.sizeLogicalBytes))) {
      parts.push(t('逻辑大小 {size}', { size: formatBytes(Number(item.sizeLogicalBytes)) }))
    }
    if (item.sizeExclusiveBytes !== null && item.sizeExclusiveBytes !== undefined && Number.isFinite(Number(item.sizeExclusiveBytes))) {
      parts.push(t('独占 {size}', { size: formatBytes(Number(item.sizeExclusiveBytes)) }))
    }
    if (item.sizeSharedBytes !== null && item.sizeSharedBytes !== undefined && Number.isFinite(Number(item.sizeSharedBytes))) {
      parts.push(t('共享 {size}', { size: formatBytes(Number(item.sizeSharedBytes)) }))
    }
    return parts.join(' · ')
  }

  /** 总占用：M2 有去重口径时显示 dedupedTotalBytes；还有版本在算的时候保留占位，不能把界面闪成 0。 */
  function totalTextFor(overview) {
    if (!overview) return '—'
    if (overview.installed.some((item) => item.managed !== false && item.sizeState === 'calculating')) return t('正在计算…')
    if (overview.dedupedTotalBytes !== null && overview.dedupedTotalBytes !== undefined) {
      const deduped = Number(overview.dedupedTotalBytes)
      if (Number.isFinite(deduped)) return formatBytes(deduped)
    }
    if (overview.totalBytes === null || overview.totalBytes === undefined) return '—'
    return formatBytes(Number(overview.totalBytes))
  }

  /**
   * 概览卡上的口径说明：逻辑合计（各版逻辑大小之和 + store 逻辑占用）与去重后实际占用的差额就是共享硬链接省下的。
   * 没有去重口径（M1 旧后端 / 统计失败为 null）时整行不显示；任何一项为 null 时只拼出已知项，绝不把 null 当 0。
   */
  function totalBreakdownTextFor(overview) {
    if (!overview || overview.dedupedTotalBytes === null || overview.dedupedTotalBytes === undefined) return ''
    const known = (value) => value !== null && value !== undefined && Number.isFinite(Number(value))
    const total = overview.totalBytes
    const store = overview.storeBytes
    const saved = overview.sharedSavedBytes
    if (known(total) && known(store) && known(saved)) {
      return t('逻辑合计 {logical} · 共享存储 {store}（已省 {saved}）', {
        logical: formatBytes(Number(total)),
        store: formatBytes(Number(store)),
        saved: formatBytes(Number(saved)),
      })
    }
    const parts = []
    if (known(total)) parts.push(t('逻辑合计 {size}', { size: formatBytes(Number(total)) }))
    if (known(store)) parts.push(t('共享存储 {size}', { size: formatBytes(Number(store)) }))
    if (known(saved)) parts.push(t('已省 {size}', { size: formatBytes(Number(saved)) }))
    return parts.join(' · ')
  }

  function reclaimableTextFor(overview) {
    if (!overview) return '—'
    const items = overview.reclaimable || []
    if (!items.length) return t('可安全清理 0 个')
    const bytes = overview.reclaimableBytes === null || overview.reclaimableBytes === undefined
      ? items.reduce((sum, item) => sum + (Number(item.sizeBytes) || 0), 0)
      : Number(overview.reclaimableBytes)
    return t('可安全清理 {count} 个 · 约 {size}', { count: items.length, size: formatBytes(bytes) })
  }

  // 服务端给的是完整中文句子（不是 i18n key）；认识的 code 在这里翻成中/英，并带上引用对象的名字。
  // running 的 label 会区分 running / starting / stopping（「正在启动…」「正在停止…」），不能一律写死「正在运行」：
  // 中文优先照用服务端原句（保留实例名与状态词），英文按 label/状态词挑模板再翻。
  function runningReasonText(reason) {
    const raw = reason || {}
    const label = str(raw.label)
    const name = str(raw.name)
    const statusOf = (text) => {
      const value = str(text)
      if (/启动|starting/i.test(value)) return 'starting'
      if (/停止|stopping/i.test(value)) return 'stopping'
      return 'running'
    }
    if (pageLang() !== 'en' && label) return label
    const status = statusOf(`${raw.status || ''} ${label}`)
    if (status === 'starting') return name ? t('正在启动（实例「{name}」）', { name }) : t('正在启动')
    if (status === 'stopping') return name ? t('正在停止（实例「{name}」）', { name }) : t('正在停止')
    return name ? t('正在运行（实例「{name}」）', { name }) : t('正在运行')
  }

  const REASON_RENDERERS = {
    'running': (r) => runningReasonText(r),
    'launch-pinned': (r) => (r.name ? t('被启动项「{name}」钉住', { name: r.name }) : t('被启动项钉住')),
    'launch-used': (r) => (r.name ? t('启动项「{name}」最近使用的版本（回退保留）', { name: r.name }) : t('启动项最近使用的版本（回退保留）')),
    'launch-prev': (r) => (r.name ? t('启动项「{name}」上一次使用的版本（回退保留）', { name: r.name }) : t('启动项上一次使用的版本（回退保留）')),
    'environment': (r) => (r.name ? t('被实例「{name}」固定使用', { name: r.name }) : t('被实例固定使用')),
    'keep-quota': () => t('在保留名额内（清理时保留）'),
  }

  function reasonText(reason) {
    const code = str(reason && reason.code)
    const render = Object.prototype.hasOwnProperty.call(REASON_RENDERERS, code) ? REASON_RENDERERS[code] : null
    if (render) return render(reason || {})
    return str(reason && reason.label) || t('受版本保留规则保护')
  }

  /** 保护原因能点去哪里：启动项去编辑弹窗，实例/环境去实例详情；运行中只是说明，不可点。 */
  function reasonTarget(reason) {
    const code = str(reason && reason.code)
    const id = str(reason && reason.refId)
    if (!id) return null
    if (code === 'launch-pinned' || code === 'launch-used' || code === 'launch-prev') return { type: 'launch', id }
    if (code === 'environment') return { type: 'environment', id }
    return null
  }

  function usageText(usage) {
    const kind = str(usage && usage.kind)
    const name = str(usage && usage.name) || str(usage && usage.id)
    let text = ''
    if (kind === 'instance') text = t('实例「{name}」', { name })
    else if (kind === 'launch-preset') text = t('启动项「{name}」', { name })
    else if (kind === 'rollback') text = t('启动项「{name}」的回退版本', { name })
    else if (kind === 'environment') text = t('实例「{name}」', { name })
    else if (kind === 'installed') text = t('已安装')
    else text = name || kind
    const count = Number(usage && usage.count)
    if (Number.isFinite(count) && count > 1) text += ` ×${count}`
    return text
  }

  function usageTarget(usage) {
    const kind = str(usage && usage.kind)
    const id = str(usage && usage.id)
    if (kind === 'launch-preset' || kind === 'rollback') return id ? { type: 'launch', id } : null
    if (kind === 'environment') return id ? { type: 'environment', id } : null
    // 实例的 id 是「版本@profile」不是环境 id，没法精确打开某一张实例详情卡，退回实例页足够。
    if (kind === 'instance') return { type: 'environments', id: '' }
    return null
  }

  /** 安装形态：system 来自 npm 全局目录；损坏/不完整是给将来后端补标识留的容错（当前契约不产出）。 */
  function versionKind(item) {
    const raw = str(item && item.installKind).toLowerCase()
    if ((item && (item.broken === true || item.damaged === true)) || /broken|corrupt|incomplete|damaged|missing/.test(raw)) return 'broken'
    if ((item && item.managed === false) || /system|global|external/.test(raw)) return 'system'
    return 'managed'
  }

  function blockingReasons(item) {
    return asList(item && item.protectReasons).filter((reason) => reason && reason.code !== 'keep-quota')
  }

  function isRollbackOnly(item) {
    const reasons = asList(item && item.protectReasons)
    if (!reasons.length || (item && item.canCleanup === true)) return false
    return reasons.every((reason) => reason && (reason.code === 'launch-used' || reason.code === 'launch-prev'))
  }

  /** 共享存储回收被跳过 / 失败的原因：store-missing 表示本来就没有 store，是软成功而不是错误。 */
  function storePruneReasonText(reason) {
    const raw = str(reason).trim()
    if (!raw) return ''
    if (raw === 'store-missing') return t('还没有共享存储')
    if (raw === 'no-store-dir') return t('没有共享存储目录')
    if (raw === 'pnpm-not-found') return t('找不到可用的内置 pnpm')
    if (raw === 'skipped') return t('回收被跳过')
    if (raw.startsWith('error:')) return t('回收失败：{message}', { message: raw.slice(6).trim() || t('未知错误') })
    return raw
  }

  /** 手动「回收共享存储」的结果文案：成功/无需回收（store-missing）/失败各有说法，不把软成功说成失败。 */
  function storePruneResultText(result) {
    if (!result) return ''
    if (result.storePruned === true) {
      const freed = result.storeFreedBytes
      if (freed !== null && freed !== undefined && Number.isFinite(Number(freed)) && Number(freed) > 0) {
        return t('共享存储已回收，释放 {size}', { size: formatBytes(Number(freed)) })
      }
      return t('共享存储已回收')
    }
    const reason = str(result.storePruneReason)
    if (reason === 'store-missing') return t('没有找到共享存储，无需回收')
    if (reason) return t('共享存储未回收：{reason}', { reason: storePruneReasonText(reason) })
    return t('共享存储没有可回收的内容')
  }

  function cleanupResultText(result) {
    const removed = asList(result && result.removed)
    const failed = asList(result && result.failed)
    const parts = []
    if (removed.length) {
      parts.push(t('已清理 {n} 个版本，释放 {size}', { n: removed.length, size: formatBytes(Number(result.freedBytes) || 0) }))
    } else if (!failed.length) {
      parts.push(t('没有需要清理的版本'))
    }
    if (failed.length) {
      parts.push(t('{n} 个版本清理失败：{detail}', {
        n: failed.length,
        detail: failed.map((item) => t('{version}（{error}）', { version: str(item.version), error: t(str(item.error) || '未知错误') })).join('；'),
      }))
    }
    // M2：清理后服务端顺带回收 pnpm store；版本释放量（逻辑字节）与共享存储释放量分开说清楚
    if (result && result.storePruned === true) {
      const storeFreed = result.storeFreedBytes
      parts.push(storeFreed !== null && storeFreed !== undefined && Number.isFinite(Number(storeFreed)) && Number(storeFreed) > 0
        ? t('共享存储已回收，释放 {size}', { size: formatBytes(Number(storeFreed)) })
        : t('共享存储已回收'))
    } else if (result && str(result.storePruneReason)) {
      const reason = str(result.storePruneReason)
      parts.push(reason === 'store-missing'
        ? t('没有需要回收的共享存储')
        : t('共享存储未回收：{reason}', { reason: storePruneReasonText(reason) }))
    }
    return parts.join(' ')
  }

  function formatCheckedAt(value) {
    const date = new Date(value)
    if (Number.isNaN(date.getTime())) return ''
    try {
      return date.toLocaleTimeString(pageLang() === 'en' ? 'en-US' : 'zh-CN', { hour: '2-digit', minute: '2-digit' })
    } catch { return '' }
  }

  /**
   * 画一行已安装版本。ctx:
   *   latest        是否是已装里最高的那个（「最新」徽标）
   *   busy          是否有任何操作/检测在进行（所有行按钮禁用）
   *   actionKind    正在进行的行级操作：'uninstall' | 'optimize'
   *   actionVersion 该操作针对的版本
   *   rowError/rowNotice  行内失败/成功提示（带版本号）
   */
  function renderInstalledRow(item, ctx = {}) {
    const version = str(item.version)
    const safe = escapeHtml(version)
    const kind = versionKind(item)
    const running = item.running === true || asList(item.usage).some((usage) => usage && usage.running === true)
    const isRemoving = ctx.actionKind === 'uninstall' && ctx.actionVersion === version
    const isOptimizing = ctx.actionKind === 'optimize' && ctx.actionVersion === version
    const busy = ctx.busy === true
    const blocked = blockingReasons(item)
    const blockedTexts = blocked.map((reason) => reasonText(reason))

    const badges = []
    if (ctx.latest) badges.push(['is-latest', t('最新')])
    if (running) badges.push(['is-running', t('运行中')])
    if (isRemoving) badges.push(['is-running', t('正在卸载…')])
    if (isOptimizing) badges.push(['', t('正在优化依赖…')])
    if (kind === 'managed') badges.push(['is-muted', t('启动器管理')])
    if (kind === 'system') badges.push(['is-muted', t('系统安装')])
    if (kind === 'broken') badges.push(['is-danger', t('损坏')])
    if (isSharedVersion(item)) badges.push(['is-shared', t('共享存储')])
    if (isRollbackOnly(item)) badges.push(['', t('仅回退保留')])
    const badgesHtml = badges.map(([cls, text]) => `<span class="versions-badge${cls ? ` ${cls}` : ''}">${escapeHtml(text)}</span>`).join('')

    let usageHtml = `<div class="versions-row-usage"><span class="versions-row-label">${escapeHtml(t('未被使用'))}</span></div>`
    if (asList(item.usage).length) {
      const parts = asList(item.usage).map((usage) => {
        const target = usageTarget(usage)
        const text = escapeHtml(usageText(usage))
        if (!target) return `<span class="versions-usage-item">${text}</span>`
        return `<button class="versions-link" type="button" data-version-target="${escapeHtml(target.type)}" data-target-id="${escapeHtml(target.id)}" title="${escapeHtml(t('打开相关入口'))}">${text}</button>`
      }).join('<span class="versions-sep" aria-hidden="true">·</span>')
      usageHtml = `<div class="versions-row-usage"><span class="versions-row-label">${escapeHtml(t('在用于：'))}</span>${parts}</div>`
    }

    const reasonChipHtml = (reason) => {
      const text = escapeHtml(reasonText(reason))
      const target = reasonTarget(reason)
      if (target) {
        return `<button class="versions-reason versions-reason-link" type="button" data-version-target="${escapeHtml(target.type)}" data-target-id="${escapeHtml(target.id)}" title="${escapeHtml(t('打开相关入口'))}">${text}</button>`
      }
      return `<span class="versions-reason">${text}</span>`
    }
    const blockingChips = blocked.map(reasonChipHtml)
    if (!item.canUninstall && !blocked.length && isOptimizing) {
      blockingChips.push(`<span class="versions-reason">${escapeHtml(t('正在优化依赖，请稍后'))}</span>`)
    }
    let protectHtml = ''
    if (blockingChips.length) {
      const label = !item.canUninstall && blocked.length ? t('不可卸载：') : t('保留原因：')
      protectHtml = `<div class="versions-row-protect"><span class="versions-row-label">${escapeHtml(label)}</span>${blockingChips.join('')}</div>`
    }
    // keep-quota 只是「自动清理的保留名额」，显式卸载仍然允许（canUninstall=true）：
    // 单独一行「保留说明」显示，绝不能混进「不可卸载」里吓人。
    const quotaReasons = asList(item.protectReasons).filter((reason) => reason && reason.code === 'keep-quota')
    if (quotaReasons.length) {
      protectHtml += `<div class="versions-row-protect versions-row-quota"><span class="versions-row-label">${escapeHtml(t('保留说明：'))}</span>${quotaReasons.map(reasonChipHtml).join('')}</div>`
    }

    let optimizeTitle = t('整理重复依赖，减少内存和磁盘占用')
    if (!item.canOptimize) {
      if (kind === 'system' || kind === 'broken') optimizeTitle = t('仅启动器管理的版本可以优化依赖')
      // pnpm 共享存储版本的顶层 node_modules 是符号链接，npm dedupe 会破坏 .pnpm 布局与硬链接，本来就不该优化
      else if (isSharedVersion(item)) optimizeTitle = t('共享存储版本无需优化依赖')
      else if (running) optimizeTitle = t('正在运行，暂不能优化依赖')
      else optimizeTitle = t('当前不能优化依赖')
    } else if (busy) optimizeTitle = t('当前有操作正在进行')

    let uninstallTitle = t('卸载版本')
    if (!item.canUninstall) {
      if (blockedTexts.length) uninstallTitle = t('不可卸载：{reasons}', { reasons: blockedTexts.join('；') })
      else if (running) uninstallTitle = t('正在运行，不能卸载')
      else if (isOptimizing) uninstallTitle = t('正在优化依赖，请稍后')
      else uninstallTitle = t('当前不能卸载')
    } else if (busy) uninstallTitle = t('当前有操作正在进行')

    let messageHtml = ''
    if (ctx.rowError && ctx.rowError.version === version) {
      messageHtml = `<p class="versions-row-note is-error" role="alert">${escapeHtml(t(ctx.rowError.prefixKey || '操作失败：{message}', { message: str(ctx.rowError.message) }))}</p>`
    } else if (ctx.rowNotice && ctx.rowNotice.version === version) {
      messageHtml = `<p class="versions-row-note" role="status">${escapeHtml(t(ctx.rowNotice.key))}</p>`
    }

    const optimizingClass = isOptimizing ? ' loading' : ''
    const removingClass = isRemoving ? ' loading' : ''
    const rowClass = `versions-row${running ? ' is-running' : ''}${isRemoving ? ' is-uninstalling' : ''}${isOptimizing ? ' is-optimizing' : ''}`
    const optimizeDisabled = busy || !item.canOptimize
    const uninstallDisabled = busy || !item.canUninstall
    const exclusiveText = exclusiveTextFor(item)
    const sizeTitle = sizeTitleFor(item)
    const sizeHtml = `<span class="versions-size"${sizeTitle ? ` title="${escapeHtml(sizeTitle)}"` : ''}><span class="versions-size-logical">${escapeHtml(sizeTextFor(item))}</span>${exclusiveText ? `<span class="versions-size-exclusive">${escapeHtml(exclusiveText)}</span>` : ''}</span>`
    return `<article class="${rowClass}" role="listitem" data-version="${safe}"${isRemoving || isOptimizing ? ' aria-busy="true"' : ''}>`
      + `<div class="versions-row-main">`
      + `<div class="versions-row-head"><span class="versions-dot" aria-hidden="true"></span><strong class="versions-version">${safe}</strong><span class="versions-badges">${badgesHtml}</span>${sizeHtml}</div>`
      + usageHtml
      + protectHtml
      + messageHtml
      + `</div>`
      + `<div class="versions-row-actions">`
      + `<button class="ghost versions-optimize${optimizingClass}" type="button" data-optimize-version="${safe}" title="${escapeHtml(optimizeTitle)}" aria-busy="${isOptimizing ? 'true' : 'false'}"${optimizeDisabled ? ' disabled' : ''}><span class="spin" aria-hidden="true"></span><span>${escapeHtml(t('优化依赖'))}</span></button>`
      + `<button class="ghost versions-log" type="button" data-log-version="${safe}" title="${escapeHtml(t('查看日志'))}"><svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-file-text"/></svg><span>${escapeHtml(t('查看日志'))}</span></button>`
      + `<button class="ghost versions-remove${removingClass}" type="button" data-remove-version="${safe}" title="${escapeHtml(uninstallTitle)}" aria-busy="${isRemoving ? 'true' : 'false'}"${uninstallDisabled ? ' disabled' : ''}><span class="spin" aria-hidden="true"></span><svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-trash-2"/></svg><span>${escapeHtml(t('卸载…'))}</span></button>`
      + `</div></article>`
  }

  // ---------- 页面状态 ----------
  const page = {
    overview: null,
    loaded: false,
    loading: false,
    refreshing: null,
    refreshQueued: false,
    error: '',
    checkBusy: false,
    quietChecking: false,
    checkError: '',
    searchTerm: '',
    pending: null,
    lastInstallVersion: '',
    installError: '',
    installOptionsKey: '',
    installedMarkup: '',
    logLines: [],
    rowError: null,
    rowNotice: null,
    settingsSaving: false,
    settingsError: '',
    settingsHint: '',
    sizesRefreshing: false,
    cleanupOpen: false,
    cleanupBusy: false,
    cleanupError: '',
    cleanupResult: null,
    storeOpen: false,
    storeBusy: false,
    storeError: '',
    storeResult: null,
    pollTimer: 0,
    refreshTimer: 0,
    lastStateSig: '',
  }

  // ---------- DOM 引用 ----------
  const IDS = [
    'versionsCheckUpdates', 'versionsError', 'versionsErrorText', 'versionsErrorRetry',
    'versionsStatInstalled', 'versionsStatTotal', 'versionsStatReclaimable', 'versionsStatTotalLabel', 'versionsTotalDetail',
    'versionsUpdateHint', 'versionsUpdateLatest',
    'versionsInstallForm', 'versionsInstallSelect', 'versionsInstallBtn', 'versionsSearch', 'versionsInstallHint',
    'versionsInstallProgress', 'versionsInstallProgressBar', 'versionsInstallError', 'versionsInstallRetry',
    'versionsInstallLogDetails', 'versionsInstallLog', 'versionsInstallLogEmpty',
    'versionsRefreshSpaces', 'versionsLoading', 'versionsInstalledList', 'versionsEmpty',
    'versionsSpaceTotal', 'versionsSpaceTotalLabel', 'versionsSpaceReclaimable', 'versionsStoreBytes', 'versionsStoreSaved',
    'versionsStoreHint', 'versionsStorePruneBtn', 'versionsStoreConfirm', 'versionsStoreConfirmCancel', 'versionsStoreConfirmBtn', 'versionsStoreResult',
    'versionsAutoClean', 'versionsKeepCount', 'versionsSettingsHint',
    'versionsCleanupBtn', 'versionsCleanupConfirm', 'versionsCleanupConfirmList', 'versionsCleanupConfirmTotal',
    'versionsCleanupCancel', 'versionsCleanupConfirmBtn', 'versionsCleanupResult',
  ]
  const els = {}
  for (const id of IDS) els[id] = document.getElementById(id)

  // ---------- 派生状态 ----------
  function findInstalled(version) {
    return asList(page.overview && page.overview.installed).find((item) => item.version === version) || null
  }

  function checkBusyNow() {
    return page.checkBusy || sharedCheck().busy === true
  }

  /** 当前正在进行的操作：优先用服务端 overview.operation（切走再回来仍准确），
   *  操作刚发出、服务端还没回新 overview 的窗口里用共享动作的 action / 页面 pending 兜底。 */
  function currentOperation() {
    const operation = page.overview && page.overview.operation
    if (operation) return operation
    if (page.pending) return { kind: page.pending.kind, version: page.pending.version, phase: '', done: 0, total: 0 }
    const act = appAction()
    const target = appTarget()
    if (act === 'install' || act === 'update') return { kind: 'install', version: target || str(appState().installing), phase: '', done: 0, total: 0 }
    if (act === 'optimize') return { kind: 'optimize', version: target, phase: '', done: 0, total: 0 }
    if (act === 'uninstall') return { kind: 'uninstall', version: target, phase: '', done: 0, total: 0 }
    if (page.cleanupBusy) return { kind: 'cleanup', version: '', phase: '', done: 0, total: 0 }
    if (page.storeBusy) return { kind: 'cleanup', version: '', phase: 'prune-store', done: 0, total: 0 }
    const installing = str(appState().installing)
    if (installing) return { kind: 'install', version: installing, phase: '', done: 0, total: 0 }
    return null
  }

  function operationBusy() {
    return Boolean(currentOperation()) || Boolean(appAction()) || Boolean(appState().installing)
      || page.cleanupBusy || page.storeBusy || page.settingsSaving || page.sizesRefreshing
  }

  function isBusy() {
    return operationBusy() || checkBusyNow()
  }

  function updateInfo() {
    const vc = sharedCheck()
    const installed = new Set(asList(page.overview && page.overview.installed).map((item) => item.version))
    const target = str(vc.updateLatest || vc.latest)
    const hasUpdate = vc.update === true && Boolean(target) && !installed.has(target)
    return {
      busy: checkBusyNow(),
      error: page.checkError || str(vc.error),
      hasUpdate,
      target,
      checkedAt: str(vc.checkedAt),
      current: str(vc.current),
      latest: str(vc.latest),
    }
  }

  function syncUiSelectSafe(select) {
    if (!select) return
    try { if (typeof syncUiSelect === 'function') syncUiSelect(select) } catch { /* 自绘下拉没包上不影响原生 select */ }
  }

  // ---------- 渲染：顶部概览 ----------
  function paintOverview() {
    const overview = page.overview
    const loadingFirst = !overview && page.loading
    const hasDeduped = Boolean(overview && overview.dedupedTotalBytes !== null && overview.dedupedTotalBytes !== undefined)
    if (els.versionsStatInstalled) els.versionsStatInstalled.textContent = overview ? String(overview.installed.length) : (loadingFirst ? '…' : '—')
    if (els.versionsStatTotal) els.versionsStatTotal.textContent = overview ? totalTextFor(overview) : (loadingFirst ? '…' : '—')
    // 有 dedupedTotalBytes 时明确写「去重后实际占用」，别让人把总占用当成各版逻辑大小之和；旧后端保持「总占用」
    if (els.versionsStatTotalLabel) els.versionsStatTotalLabel.textContent = hasDeduped ? t('去重后实际占用') : t('总占用')
    if (els.versionsTotalDetail) {
      const detail = totalBreakdownTextFor(overview)
      els.versionsTotalDetail.textContent = detail
      els.versionsTotalDetail.hidden = !detail
    }
    if (els.versionsStatReclaimable) els.versionsStatReclaimable.textContent = overview ? reclaimableTextFor(overview) : (loadingFirst ? '…' : '—')

    if (els.versionsError) {
      els.versionsError.hidden = !page.error
      if (els.versionsErrorText) els.versionsErrorText.textContent = page.error || ''
      if (els.versionsErrorRetry) els.versionsErrorRetry.disabled = page.loading
    }

    const info = updateInfo()
    let hint = ''
    if (info.busy) hint = t('正在检测更新…')
    else if (info.error) hint = info.error
    else if (info.hasUpdate) hint = t('新版本 {version} 可用', { version: info.target })
    else if (info.checkedAt) {
      const time = formatCheckedAt(info.checkedAt)
      hint = time ? t('已是最新 · 上次检测 {time}', { time }) : t('已是最新')
    } else hint = t('尚未检测更新')
    if (els.versionsUpdateHint) {
      els.versionsUpdateHint.textContent = hint
      els.versionsUpdateHint.classList.toggle('is-danger', Boolean(info.error))
      els.versionsUpdateHint.classList.toggle('is-busy', info.busy)
    }
    if (els.versionsUpdateLatest) {
      els.versionsUpdateLatest.hidden = !info.hasUpdate
      els.versionsUpdateLatest.disabled = !info.hasUpdate || isBusy()
      els.versionsUpdateLatest.title = info.hasUpdate ? t('更新到最新版本 {version}', { version: info.target }) : ''
    }
    if (els.versionsCheckUpdates) {
      const checking = info.busy
      let disabled = checking || operationBusy() || Boolean(page.overview && page.overview.operation)
      if (!page.overview && page.loading) disabled = true
      els.versionsCheckUpdates.disabled = disabled
      els.versionsCheckUpdates.classList.toggle('loading', checking)
      els.versionsCheckUpdates.setAttribute('aria-busy', checking ? 'true' : 'false')
    }
  }

  // ---------- 渲染：可安装版本 / 进度 / 日志 ----------
  function paintInstallLog() {
    const pre = els.versionsInstallLog
    if (!pre) return
    if (els.versionsInstallLogEmpty) els.versionsInstallLogEmpty.hidden = page.logLines.length > 0
    const text = page.logLines.join('\n')
    if (pre.textContent === text) return
    const follow = !pre.textContent || (pre.scrollHeight - pre.scrollTop - pre.clientHeight < 24)
    pre.textContent = text
    if (follow && typeof pre.scrollHeight === 'number') pre.scrollTop = pre.scrollHeight
  }

  function paintInstall() {
    const overview = page.overview
    const remoteData = appRemote()
    const latest = str(remoteData.latest)
    // 概览没到之前不列可安装版本：已装集合还不全，先点了可能重复装已装版本，也看不出可选项是否可信
    const available = overview ? availableVersions(overview, remoteData) : []
    const filtered = filterVersions(available, page.searchTerm)
    const hasOptions = filtered.length > 0
    const select = els.versionsInstallSelect

    if (select) {
      const placeholder = !overview ? t('加载中…')
        : (available.length && str(page.searchTerm).trim() ? t('没有匹配的版本') : t('没有可安装的版本'))
      // 语言也进 key：切英文后「最新」后缀与空选项文字要跟着换，不能因为版本列表没变就跳过重画
      const key = `${pageLang()}|` + (hasOptions
        ? filtered.map((version) => `${version}${version === latest ? ' · latest' : ''}`).join('\n')
        : `none:${placeholder}`)
      if (page.installOptionsKey !== key) {
        const previous = select.value
        page.installOptionsKey = key
        select.innerHTML = hasOptions
          ? filtered.map((version) => `<option value="${escapeHtml(version)}">${escapeHtml(version)}${version === latest ? ` · ${escapeHtml(t('最新'))}` : ''}</option>`).join('')
          : `<option value="">${escapeHtml(placeholder)}</option>`
        const preferred = filtered.includes(previous) ? previous : (filtered.includes(latest) ? latest : (filtered[0] || ''))
        select.value = preferred
      }
    }

    const op = currentOperation()
    const busy = isBusy()
    const installing = op && op.kind === 'install'
    if (select) {
      select.disabled = busy || !hasOptions
      syncUiSelectSafe(select)
    }
    if (els.versionsInstallBtn) {
      els.versionsInstallBtn.disabled = busy || !hasOptions || !(select && select.value)
      els.versionsInstallBtn.classList.toggle('loading', Boolean(installing))
      els.versionsInstallBtn.setAttribute('aria-busy', installing ? 'true' : 'false')
    }

    let hint = ''
    let hintDanger = false
    if (op && op.kind === 'install') {
      const prefix = op.version ? t('正在安装 {version}', { version: op.version }) : t('正在安装')
      hint = typeof progressHint === 'function' ? progressHint(prefix) : `${prefix}…`
    } else if (op && op.kind === 'optimize') {
      hint = op.version ? t('正在优化 {version} 的依赖…', { version: op.version }) : t('正在优化依赖…')
    } else if (op && op.kind === 'uninstall') {
      hint = op.version ? t('正在卸载 {version}…', { version: op.version }) : t('正在卸载…')
    } else if (op && op.kind === 'cleanup') {
      // cleanupState 同时用于「清理未使用版本」和手动「回收共享存储」；prune-store 阶段要说清是在回收 store
      hint = op.phase === 'prune-store' ? t('正在回收共享存储…') : t('正在清理未使用的版本…')
    } else if (overview && !available.length && !remoteVersionNames(remoteData).length) {
      hint = t('读不到远程版本。')
      hintDanger = true
    }
    if (els.versionsInstallHint) {
      els.versionsInstallHint.textContent = hint
      els.versionsInstallHint.classList.toggle('is-busy', Boolean(op))
      els.versionsInstallHint.classList.toggle('is-danger', hintDanger)
    }

    if (typeof paintProgress === 'function') {
      const progressState = op ? (appProgress() || (op.total || op.phase ? op : null)) : null
      paintProgress(els.versionsInstallProgress, els.versionsInstallProgressBar, progressState, Boolean(op))
    }
    if (els.versionsInstallProgress) els.versionsInstallProgress.classList.toggle('is-danger', Boolean(op && (op.kind === 'uninstall' || op.kind === 'cleanup')))

    if (els.versionsInstallError) {
      els.versionsInstallError.hidden = !page.installError
      els.versionsInstallError.textContent = page.installError ? t('安装失败：{message}', { message: page.installError }) : ''
    }
    if (els.versionsInstallRetry) {
      const canRetry = Boolean(page.installError && page.lastInstallVersion)
      els.versionsInstallRetry.hidden = !canRetry
      els.versionsInstallRetry.disabled = busy || !canRetry
      els.versionsInstallRetry.title = canRetry ? t('重试安装 {version}', { version: page.lastInstallVersion }) : ''
    }
    if (els.versionsRefreshSpaces) {
      els.versionsRefreshSpaces.disabled = busy || page.loading
      els.versionsRefreshSpaces.classList.toggle('loading', page.sizesRefreshing)
      els.versionsRefreshSpaces.setAttribute('aria-busy', page.sizesRefreshing ? 'true' : 'false')
    }
    paintInstallLog()
  }

  // ---------- 渲染：已安装列表 ----------
  function paintInstalled() {
    const list = els.versionsInstalledList
    if (!list) return
    const overview = page.overview
    const loadingFirst = !overview && page.loading
    if (els.versionsLoading) els.versionsLoading.hidden = !loadingFirst
    list.setAttribute('aria-busy', page.loading || Boolean(currentOperation()) ? 'true' : 'false')
    if (!overview) {
      if (page.installedMarkup !== '') {
        page.installedMarkup = ''
        list.innerHTML = ''
      }
      if (els.versionsEmpty) els.versionsEmpty.hidden = true
      return
    }
    const sorted = sortedInstalled(overview)
    const op = currentOperation()
    const ctx = {
      busy: isBusy(),
      actionKind: op && (op.kind === 'uninstall' || op.kind === 'optimize') ? op.kind : '',
      actionVersion: op && (op.kind === 'uninstall' || op.kind === 'optimize') ? str(op.version) : '',
      rowError: page.rowError,
      rowNotice: page.rowNotice,
    }
    const markup = sorted.map((item, index) => renderInstalledRow(item, { ...ctx, latest: index === 0 })).join('')
    // 同样的内容不重写 innerHTML：状态推送很密，重建 DOM 会打断键盘焦点与按钮按压态
    if (page.installedMarkup !== markup) {
      page.installedMarkup = markup
      list.innerHTML = markup
    }
    if (els.versionsEmpty) els.versionsEmpty.hidden = sorted.length > 0
  }

  // ---------- 渲染：空间与清理 / 自动清理设置 ----------
  function paintCleanup() {
    const overview = page.overview
    const hasDeduped = Boolean(overview && overview.dedupedTotalBytes !== null && overview.dedupedTotalBytes !== undefined)
    if (els.versionsSpaceTotalLabel) els.versionsSpaceTotalLabel.textContent = hasDeduped ? t('去重后实际占用') : t('已安装版本占用')
    if (els.versionsSpaceTotal) els.versionsSpaceTotal.textContent = overview ? totalTextFor(overview) : '—'
    if (els.versionsSpaceReclaimable) {
      els.versionsSpaceReclaimable.textContent = overview
        ? (overview.reclaimableBytes === null || overview.reclaimableBytes === undefined ? '—' : formatBytes(Number(overview.reclaimableBytes)))
        : '—'
    }
    if (els.versionsStoreBytes) {
      els.versionsStoreBytes.textContent = overview && overview.storeBytes !== null && overview.storeBytes !== undefined
        ? formatBytes(Number(overview.storeBytes)) : '—'
    }
    if (els.versionsStoreSaved) {
      els.versionsStoreSaved.textContent = overview && overview.sharedSavedBytes !== null && overview.sharedSavedBytes !== undefined
        ? formatBytes(Number(overview.sharedSavedBytes)) : '—'
    }
    if (els.versionsAutoClean) {
      els.versionsAutoClean.checked = overview ? overview.autoClean.enabled !== false : false
      els.versionsAutoClean.disabled = !overview || page.settingsSaving
    }
    if (els.versionsKeepCount) {
      els.versionsKeepCount.disabled = !overview || page.settingsSaving
      const active = typeof document !== 'undefined' ? document.activeElement : null
      if (active !== els.versionsKeepCount) els.versionsKeepCount.value = overview ? String(overview.autoClean.keep) : ''
    }
    if (els.versionsSettingsHint) {
      const text = page.settingsError ? page.settingsError : str(page.settingsHint)
      els.versionsSettingsHint.textContent = text
      els.versionsSettingsHint.classList.toggle('is-error', Boolean(page.settingsError))
    }

    const candidates = cleanupCandidates(overview)
    const busy = isBusy()
    if (els.versionsCleanupBtn) {
      els.versionsCleanupBtn.disabled = busy || !overview || !candidates.length
      els.versionsCleanupBtn.title = !overview ? t('正在读取版本信息…')
        : !candidates.length ? t('没有可清理的未使用版本') : t('清理未使用版本')
    }
    if (els.versionsCleanupConfirm) els.versionsCleanupConfirm.hidden = !page.cleanupOpen
    if (page.cleanupOpen) {
      const markup = candidates.map((item) => `<li><span class="versions-cleanup-name">${escapeHtml(item.version)}</span><span class="versions-cleanup-size">${escapeHtml(formatBytes(item.sizeBytes))}</span></li>`).join('')
      if (els.versionsCleanupConfirmList && els.versionsCleanupConfirmList.innerHTML !== markup) els.versionsCleanupConfirmList.innerHTML = markup
      const total = candidates.reduce((sum, item) => sum + (Number(item.sizeBytes) || 0), 0)
      if (els.versionsCleanupConfirmTotal) {
        els.versionsCleanupConfirmTotal.textContent = candidates.length
          ? t('将删除 {n} 个版本，预计释放 {size}', { n: candidates.length, size: formatBytes(total) })
          : t('没有可清理的未使用版本')
      }
    }
    // 确认框收起后也要把按钮的加载态复位：下次打开前不能留着上一次的转圈
    if (els.versionsCleanupConfirmBtn) {
      els.versionsCleanupConfirmBtn.disabled = page.cleanupBusy || busy || !candidates.length
      els.versionsCleanupConfirmBtn.classList.toggle('loading', page.cleanupBusy)
      els.versionsCleanupConfirmBtn.setAttribute('aria-busy', page.cleanupBusy ? 'true' : 'false')
    }
    if (els.versionsCleanupCancel) els.versionsCleanupCancel.disabled = page.cleanupBusy
    if (els.versionsCleanupResult) {
      let text = ''
      let isError = false
      if (page.cleanupError) {
        text = t('清理失败：{message}', { message: page.cleanupError })
        isError = true
      } else if (page.cleanupResult) text = cleanupResultText(page.cleanupResult)
      else if (page.cleanupBusy) text = t('正在清理未使用的版本…')
      els.versionsCleanupResult.hidden = !text
      els.versionsCleanupResult.textContent = text
      els.versionsCleanupResult.classList.toggle('is-error', isError)
    }

    // ---- M2 共享存储（pnpm store）回收 ----
    const storePending = Boolean(overview && overview.storePrunePending === true)
    if (els.versionsStoreHint) {
      const hint = storePending ? t('有共享存储内容等待回收（例如刚卸载过共享存储版本）。') : ''
      els.versionsStoreHint.textContent = hint
      els.versionsStoreHint.hidden = !hint
      els.versionsStoreHint.classList.toggle('is-pending', storePending)
    }
    if (els.versionsStorePruneBtn) {
      els.versionsStorePruneBtn.disabled = !overview || busy || page.storeBusy
      els.versionsStorePruneBtn.classList.toggle('is-pending', storePending)
      els.versionsStorePruneBtn.setAttribute('aria-busy', page.storeBusy ? 'true' : 'false')
      els.versionsStorePruneBtn.title = page.storeBusy ? t('正在回收共享存储…') : t('回收共享存储')
    }
    if (els.versionsStoreConfirm) els.versionsStoreConfirm.hidden = !page.storeOpen
    // 和清理确认一样：收起后也要复位 loading，下次打开不能残留下一次转圈
    if (els.versionsStoreConfirmBtn) {
      els.versionsStoreConfirmBtn.disabled = page.storeBusy || busy || !overview
      els.versionsStoreConfirmBtn.classList.toggle('loading', page.storeBusy)
      els.versionsStoreConfirmBtn.setAttribute('aria-busy', page.storeBusy ? 'true' : 'false')
    }
    if (els.versionsStoreConfirmCancel) els.versionsStoreConfirmCancel.disabled = page.storeBusy
    if (els.versionsStoreResult) {
      let text = ''
      let isError = false
      if (page.storeBusy) text = t('正在回收共享存储…')
      else if (page.storeError) { text = t('回收共享存储失败：{message}', { message: page.storeError }); isError = true }
      else if (page.storeResult) text = storePruneResultText(page.storeResult)
      els.versionsStoreResult.hidden = !text
      els.versionsStoreResult.textContent = text
      els.versionsStoreResult.classList.toggle('is-error', isError)
    }
  }

  function render() {
    paintOverview()
    paintInstall()
    paintInstalled()
    paintCleanup()
    syncPolling()
  }

  // ---------- 加载与同步 ----------
  function appEnvironmentList(data) {
    const fromData = data && (data.environments || data.envs)
    if (Array.isArray(fromData)) return fromData
    try {
      const list = globalThis.environmentState && globalThis.environmentState.list
      return Array.isArray(list) ? list : []
    } catch { return [] }
  }

  function appStateSignature(data) {
    const installed = Array.isArray(data && data.installed) ? [...data.installed].map(String).sort().join(',') : ''
    const versions = Array.isArray(data && data.versions)
      ? data.versions.map((item) => `${str(item && item.version)}:${item && item.managed === false ? 's' : 'm'}:${str(item && item.status)}`).join(',')
      : ''
    // 保留原因还取决于启动项（version 钉住 / usedVersion / prevVersion 回退）与环境固定版本：
    // 只盯 installed/versions 会让这些引用改了之后签名不变，版本页的「不可卸载 / 保留原因」停在旧值。
    const presets = asList(data && data.launchPresets).map((item) => [
      str(item && item.id), str(item && item.name), str(item && item.version),
      str(item && item.usedVersion), str(item && item.prevVersion), str(item && item.environment),
    ].join(':')).join(',')
    // /api/state 目前不带环境清单；environmentState.list 是前端能读到的最新一份（environments-page 加载后才有）。
    // data.environments / data.envs 也纳入：后端将来带上时自动生效；当前靠弹窗关闭时的主动刷新兜底。
    const envs = appEnvironmentList(data).map((env) => [
      str(env && env.id), str(env && env.name), str(env && env.dshVersion), str(env && env.effectiveDshVersion),
    ].join(':')).join(',')
    return `${data && data.installing !== undefined ? str(data.installing) : ''}|${installed}|${versions}|p:${presets}|e:${envs}`
  }

  function refreshOverview({ silent = false } = {}) {
    if (page.refreshing) {
      page.refreshQueued = true
      return page.refreshing
    }
    page.loading = true
    if (!silent || !page.overview) render()
    const hadOperation = Boolean(page.overview && page.overview.operation)
    const run = (async () => {
      try {
        const data = await getJson('/api/versions/overview')
        page.overview = normalizeOverview(data)
        page.loaded = true
        page.error = ''
      } catch (error) {
        // 网络失败保留上一次成功的数据，只在顶部提示；列表/统计继续显示旧值而不是清零
        page.error = t('加载版本信息失败：{message}', { message: str(error && error.message) || t('未知错误') })
      } finally {
        page.loading = false
        render()
        syncPolling()
      }
      // 操作刚收尾（服务端 operation 从有到无）：顺手静默刷新一次更新提示与可安装列表
      if (hadOperation && !(page.overview && page.overview.operation)) void runCheck({ force: false, quiet: true })
    })()
    page.refreshing = run
    return run.finally(() => {
      if (page.refreshing === run) page.refreshing = null
      if (page.refreshQueued) {
        page.refreshQueued = false
        if (paneActive()) void refreshOverview({ silent: true })
      }
    })
  }

  function scheduleRefresh(delay = 120) {
    if (page.refreshTimer) return
    page.refreshTimer = setTimeout(() => {
      page.refreshTimer = 0
      if (!paneActive()) return
      void refreshOverview({ silent: true })
    }, delay)
  }

  /** 操作进行时轮询 overview 兜底：SSE 万一断线/漏帧，切页回来仍能看到进度与最终结果。 */
  function syncPolling() {
    const should = paneActive() && (Boolean(page.overview && page.overview.operation) || Boolean(currentOperation()) || Boolean(appState().installing))
    if (should) {
      if (!page.pollTimer) {
        page.pollTimer = setInterval(() => {
          if (!paneActive()) {
            clearInterval(page.pollTimer)
            page.pollTimer = 0
            return
          }
          void refreshOverview({ silent: true })
        }, 1500)
      }
    } else if (page.pollTimer) {
      clearInterval(page.pollTimer)
      page.pollTimer = 0
    }
  }

  function load() {
    if (!paneActive()) return
    page.lastStateSig = appStateSignature(appState())
    void refreshOverview()
    void runCheck({ force: false, quiet: true })
    syncPolling()
  }

  async function runCheck({ force = false, quiet = false } = {}) {
    // 主动检测与进入页面时的静默刷新分开记：静默刷新不该把按钮锁成「正在检测…」/全省禁用，
    // 服务端第一次查 registry 可能要几秒；主动检测（force/quiet=false）才占 checkBusy。
    if (!quiet && page.checkBusy) return
    const vc = sharedCheck()
    if (quiet && (page.checkBusy || page.quietChecking || vc.busy === true)) return
    if (!quiet && (vc.busy === true || operationBusy())) return
    if (typeof globalThis.checkVersions !== 'function') return
    if (quiet) {
      page.quietChecking = true
    } else {
      page.checkBusy = true
      page.checkError = ''
      render()
    }
    try {
      await globalThis.checkVersions({ force, quiet })
      const next = sharedCheck()
      if (!quiet) page.checkError = next.error ? str(next.error) : ''
      // 静默刷新成功（有 checkedAt）说明网络已经恢复：把上一次主动检测留下的旧错误清掉
      else if (next.checkedAt) page.checkError = ''
    } catch (error) {
      if (!quiet) page.checkError = t('检测版本失败：{message}', { message: str(error && error.message) || t('未知错误') })
    } finally {
      if (quiet) page.quietChecking = false
      else page.checkBusy = false
      render()
    }
  }

  async function refreshSpaces() {
    if (page.sizesRefreshing || operationBusy()) return
    page.sizesRefreshing = true
    page.error = ''
    render()
    let failure = null
    try {
      // 先让服务端重算一遍每版大小（/api/versions/sizes 会更新 size 缓存），再拉 overview 读新值
      await getJson('/api/versions/sizes')
    } catch (error) { failure = error }
    try { await refreshOverview({ silent: true }) } catch { /* 错误已在 refreshOverview 里记下 */ }
    page.sizesRefreshing = false
    if (failure) page.error = t('刷新空间失败：{message}', { message: str(failure.message) || t('未知错误') })
    render()
  }

  // ---------- SSE 钩子（index.html 的 applyState / progress / log 事件里转发过来） ----------
  function onState(data) {
    if (!paneActive()) return
    const sig = appStateSignature(data || appState())
    if (sig === page.lastStateSig) return
    page.lastStateSig = sig
    scheduleRefresh(120)
  }

  function onProgress() {
    if (!paneActive()) return
    // 只重画安装区的进度条与文案：进度事件很密，整页重画会重建已安装列表
    paintInstall()
    paintOverview()
  }

  function onLogLines(lines) {
    const list = Array.isArray(lines) ? lines : []
    if (!list.length) return
    for (const line of list) page.logLines.push(String(line === null || line === undefined ? '' : line).slice(0, 4000))
    if (page.logLines.length > 400) page.logLines.splice(0, page.logLines.length - 400)
    if (paneActive()) paintInstallLog()
  }

  // ---------- 动作 ----------
  function clearRowMessages() {
    page.rowError = null
    page.rowNotice = null
  }

  function messageOf(error) {
    return str(error && error.message) || t('未知错误')
  }

  async function installVersion(version) {
    const target = str(version)
    if (!target || operationBusy()) return false
    if (asList(page.overview && page.overview.installed).some((item) => item.version === target)) {
      page.installError = t('{version} 已经安装', { version: target })
      render()
      return false
    }
    page.installError = ''
    page.lastInstallVersion = target
    clearRowMessages()
    let ok = false
    try {
      ok = await globalThis.manualInstallVersion(target, {
        onStart: () => { page.pending = { kind: 'install', version: target }; render() },
        onError: (error) => { page.installError = messageOf(error) },
      }) === true
    } catch (error) {
      page.installError = messageOf(error)
    } finally {
      page.pending = null
      if (ok) page.lastInstallVersion = ''
      render()
      if (ok) {
        void refreshOverview({ silent: true })
        void runCheck({ force: false, quiet: true })
      }
    }
    return ok
  }

  async function optimizeVersionOnPage(version) {
    if (!version || operationBusy()) return false
    const item = findInstalled(version)
    if (!item || !item.canOptimize) return false
    clearRowMessages()
    const onError = (error) => {
      page.rowError = { version, prefixKey: '优化依赖失败：{message}', message: messageOf(error) }
    }
    let ok = false
    try {
      ok = await globalThis.optimizeVersion(version, {
        toast: false,
        onStart: () => { page.pending = { kind: 'optimize', version }; render() },
        onError,
      }) === true
    } catch (error) { onError(error) }
    finally {
      page.pending = null
      if (ok) page.rowNotice = { version, key: '依赖优化完成' }
      render()
      if (ok) void refreshOverview({ silent: true })
    }
    return ok
  }

  async function uninstallVersionOnPage(version) {
    if (!version || operationBusy()) return false
    const item = findInstalled(version)
    if (!item || !item.canUninstall) return false
    clearRowMessages()
    const onError = (error) => {
      page.rowError = { version, prefixKey: '卸载失败：{message}', message: messageOf(error) }
    }
    let ok = false
    try {
      ok = await globalThis.uninstallVersion(version, {
        onStart: () => { page.pending = { kind: 'uninstall', version }; render() },
        onError,
      }) === true
    } catch (error) { onError(error) }
    finally {
      page.pending = null
      render()
      if (ok) void refreshOverview({ silent: true })
    }
    return ok
  }

  function onInstallSubmit(event) {
    if (event && typeof event.preventDefault === 'function') event.preventDefault()
    const target = els.versionsInstallSelect ? str(els.versionsInstallSelect.value) : ''
    void installVersion(target)
  }

  function followVersionLink(type, id) {
    if (type === 'launch' && id) {
      const entries = typeof launchEntries === 'function' ? launchEntries() : asList(appState().launchPresets)
      const entry = asList(entries).find((item) => item && item.id === id)
      if (entry && typeof globalThis.openLaunchEditor === 'function') {
        globalThis.openLaunchEditor(entry)
        return
      }
    }
    if (type === 'environment' && id && typeof globalThis.openEnvironmentDetail === 'function') {
      void globalThis.openEnvironmentDetail(id)
      return
    }
    // 关联入口找不到精确对象（或只是「实例」引用）就退回实例页，不把用户留在原地
    if (typeof showPane === 'function') void showPane('environments')
  }

  function onInstalledListClick(event) {
    const target = event && event.target
    if (!target || typeof target.closest !== 'function') return
    const button = target.closest('button[data-optimize-version], button[data-remove-version], button[data-log-version], button[data-version-target]')
    if (!button || button.disabled) return
    const data = button.dataset || {}
    if (data.optimizeVersion) { void optimizeVersionOnPage(data.optimizeVersion); return }
    if (data.removeVersion) { void uninstallVersionOnPage(data.removeVersion); return }
    if (data.logVersion) { if (typeof showPane === 'function') void showPane('log'); return }
    if (data.versionTarget) followVersionLink(data.versionTarget, data.targetId || '')
  }

  function openCleanupConfirm() {
    if (operationBusy()) return
    if (!cleanupCandidates(page.overview).length) return
    page.storeOpen = false
    page.cleanupOpen = true
    page.cleanupError = ''
    page.cleanupResult = null
    render()
    if (els.versionsCleanupConfirmBtn && typeof els.versionsCleanupConfirmBtn.focus === 'function') els.versionsCleanupConfirmBtn.focus()
  }

  function closeCleanupConfirm() {
    if (page.cleanupBusy) return
    page.cleanupOpen = false
    render()
    if (els.versionsCleanupBtn && typeof els.versionsCleanupBtn.focus === 'function') els.versionsCleanupBtn.focus()
  }

  async function confirmCleanup() {
    if (page.cleanupBusy) return
    const versions = cleanupCandidates(page.overview).map((item) => item.version)
    if (!versions.length) return
    page.cleanupBusy = true
    page.cleanupError = ''
    page.cleanupResult = null
    clearRowMessages()
    render()
    try {
      // 明确带上确认框里列出的版本：只删用户看过的这几个，服务端仍会逐个复验可清理性
      const data = await post('/api/versions/cleanup', { versions })
      page.cleanupResult = {
        removed: asList(data && data.removed).map((item) => ({ version: str(item && item.version), bytes: Number(item && item.bytes) || 0 })),
        failed: asList(data && data.failed).map((item) => ({ version: str(item && item.version), error: str(item && item.error) })),
        freedBytes: Number(data && data.freedBytes) || 0,
        // M2：清理流程可能顺带回收 pnpm store；版本逻辑字节（freedBytes）和 store 释放量（storeFreedBytes）分开保留
        storePruned: Boolean(data && data.storePruned === true),
        storeFreedBytes: numOrNull(data && data.storeFreedBytes),
        storePruneReason: str(data && data.storePruneReason),
      }
      page.cleanupOpen = false
    } catch (error) {
      page.cleanupError = messageOf(error)
      page.cleanupOpen = false
    } finally {
      page.cleanupBusy = false
      render()
      void refreshOverview({ silent: true })
      if (els.versionsCleanupBtn && typeof els.versionsCleanupBtn.focus === 'function') els.versionsCleanupBtn.focus()
    }
  }

  function openStoreConfirm() {
    if (operationBusy()) return
    if (!page.overview) return
    page.cleanupOpen = false
    page.storeOpen = true
    page.storeError = ''
    page.storeResult = null
    render()
    if (els.versionsStoreConfirmBtn && typeof els.versionsStoreConfirmBtn.focus === 'function') els.versionsStoreConfirmBtn.focus()
  }

  function closeStoreConfirm() {
    if (page.storeBusy) return
    page.storeOpen = false
    render()
    if (els.versionsStorePruneBtn && typeof els.versionsStorePruneBtn.focus === 'function') els.versionsStorePruneBtn.focus()
  }

  async function confirmStorePrune() {
    if (page.storeBusy) return
    page.storeBusy = true
    page.storeError = ''
    page.storeResult = null
    render()
    try {
      // 只回收当前 DATA 下 pnpm-store 里没有版本引用的内容；服务端用 cleanupState 互斥并在 2s 内节流（429）
      const data = await post('/api/versions/store/prune', {})
      page.storeResult = {
        storePruned: Boolean(data && data.storePruned === true),
        storeFreedBytes: numOrNull(data && data.storeFreedBytes),
        storePruneReason: str(data && data.storePruneReason),
        storeBytes: numOrNull(data && data.storeBytes),
      }
      page.storeOpen = false
    } catch (error) {
      page.storeError = messageOf(error)
      page.storeOpen = false
    } finally {
      page.storeBusy = false
      render()
      void refreshOverview({ silent: true })
      if (els.versionsStorePruneBtn && typeof els.versionsStorePruneBtn.focus === 'function') els.versionsStorePruneBtn.focus()
    }
  }

  async function saveAutoClean(enabled) {
    if (page.settingsSaving || !page.overview) return
    const previous = page.overview.autoClean.enabled !== false
    if (previous === enabled) { render(); return }
    page.overview.autoClean = { ...page.overview.autoClean, enabled }
    page.settingsSaving = true
    page.settingsError = ''
    page.settingsHint = t('正在保存…')
    render()
    let saved = false
    try {
      const data = await post('/api/settings', { autoCleanVersions: enabled })
      if (page.overview) {
        page.overview.autoClean = {
          enabled: data && 'autoCleanVersions' in data ? data.autoCleanVersions !== false : enabled,
          keep: data && 'keepVersions' in data ? normalizeKeep(data.keepVersions) : page.overview.autoClean.keep,
        }
      }
      page.settingsHint = t('已保存')
      saved = true
    } catch (error) {
      // 保存失败回滚到最近一次成功的值，不能让复选框停在一个没生效的状态
      if (page.overview) page.overview.autoClean = { ...page.overview.autoClean, enabled: previous }
      page.settingsHint = ''
      page.settingsError = t('保存失败：{message}', { message: messageOf(error) })
    } finally {
      page.settingsSaving = false
      render()
      // 设置改了 retention（保留名额会影响哪些版本可清理），overview 里的 protectReasons / reclaimable 必须跟着刷新
      if (saved) void refreshOverview({ silent: true })
    }
  }

  async function saveKeepCount(raw) {
    if (page.settingsSaving || !page.overview) return
    const text = str(raw).trim()
    const value = Number(text)
    const previous = page.overview.autoClean.keep
    if (!/^\d+$/.test(text) || !Number.isInteger(value) || value < 1 || value > 20) {
      page.settingsHint = ''
      page.settingsError = t('保留个数需为 1 到 20 的整数')
      render()
      return
    }
    if (value === previous) {
      page.settingsHint = ''
      page.settingsError = ''
      render()
      return
    }
    page.overview.autoClean = { ...page.overview.autoClean, keep: value }
    page.settingsSaving = true
    page.settingsError = ''
    page.settingsHint = t('正在保存…')
    render()
    let saved = false
    try {
      const data = await post('/api/settings', { keepVersions: value })
      if (page.overview) {
        page.overview.autoClean = {
          enabled: data && 'autoCleanVersions' in data ? data.autoCleanVersions !== false : page.overview.autoClean.enabled,
          keep: data && 'keepVersions' in data ? normalizeKeep(data.keepVersions) : value,
        }
      }
      page.settingsHint = t('已保存')
      saved = true
    } catch (error) {
      if (page.overview) page.overview.autoClean = { ...page.overview.autoClean, keep: previous }
      page.settingsHint = ''
      page.settingsError = t('保存失败：{message}', { message: messageOf(error) })
    } finally {
      page.settingsSaving = false
      render()
      // 改保留个数会立刻改变「哪些版本可清理」：不重拉 overview，确认框里就会列着现在已经不能删的版本
      if (saved) void refreshOverview({ silent: true })
    }
  }

  // ---------- 事件绑定 ----------
  if (els.versionsCheckUpdates) els.versionsCheckUpdates.onclick = () => { void runCheck({ force: true }) }
  if (els.versionsUpdateLatest) {
    els.versionsUpdateLatest.onclick = () => {
      const info = updateInfo()
      if (info.hasUpdate) void installVersion(info.target)
    }
  }
  if (els.versionsInstallForm) els.versionsInstallForm.onsubmit = onInstallSubmit
  if (els.versionsSearch) {
    els.versionsSearch.oninput = () => {
      page.searchTerm = str(els.versionsSearch.value)
      paintInstall()
    }
  }
  if (els.versionsInstallSelect) els.versionsInstallSelect.onchange = () => syncUiSelectSafe(els.versionsInstallSelect)
  if (els.versionsInstallRetry) {
    els.versionsInstallRetry.onclick = () => {
      if (page.lastInstallVersion) void installVersion(page.lastInstallVersion)
    }
  }
  if (els.versionsRefreshSpaces) els.versionsRefreshSpaces.onclick = () => { void refreshSpaces() }
  if (els.versionsErrorRetry) els.versionsErrorRetry.onclick = () => { void refreshOverview() }
  if (els.versionsInstalledList) els.versionsInstalledList.onclick = onInstalledListClick
  if (els.versionsInstallLogDetails) els.versionsInstallLogDetails.ontoggle = () => paintInstallLog()
  if (els.versionsAutoClean) {
    els.versionsAutoClean.onchange = () => { void saveAutoClean(els.versionsAutoClean.checked === true) }
  }
  if (els.versionsKeepCount) {
    els.versionsKeepCount.onchange = () => { void saveKeepCount(els.versionsKeepCount.value) }
    els.versionsKeepCount.onkeydown = (event) => {
      if (event && event.key === 'Enter') {
        if (typeof event.preventDefault === 'function') event.preventDefault()
        if (typeof els.versionsKeepCount.blur === 'function') els.versionsKeepCount.blur()
      }
    }
  }
  if (els.versionsCleanupBtn) els.versionsCleanupBtn.onclick = openCleanupConfirm
  if (els.versionsCleanupCancel) els.versionsCleanupCancel.onclick = closeCleanupConfirm
  if (els.versionsCleanupConfirmBtn) els.versionsCleanupConfirmBtn.onclick = () => { void confirmCleanup() }
  if (els.versionsStorePruneBtn) els.versionsStorePruneBtn.onclick = openStoreConfirm
  if (els.versionsStoreConfirmCancel) els.versionsStoreConfirmCancel.onclick = closeStoreConfirm
  if (els.versionsStoreConfirmBtn) els.versionsStoreConfirmBtn.onclick = () => { void confirmStorePrune() }

  /**
   * 从本页打开启动项编辑框 / 实例详情弹窗改完版本引用后关闭时，overview 不会因 /api/state 签名变化自动刷新
   * （/api/state 不带环境清单，环境改的是独立文件）。监听 .ask 弹窗收起，主动重拉一次，
   * 保证返回版本页时保留原因与 canUninstall/canCleanup 等不是旧值。
   */
  function observeDialogCloses() {
    if (typeof MutationObserver !== 'function' || typeof document === 'undefined' || !document.body) return
    const observer = new MutationObserver((records) => {
      if (!paneActive()) return
      for (const record of asList(records)) {
        const target = record && record.target
        if (!target || record.type !== 'attributes' || record.attributeName !== 'hidden') continue
        if (target.hidden === true && target.classList && typeof target.classList.contains === 'function' && target.classList.contains('ask')) {
          scheduleRefresh(80)
          return
        }
      }
    })
    observer.observe(document.body, { attributes: true, attributeFilter: ['hidden'], subtree: true })
  }
  observeDialogCloses()

  // 首屏（还没进过这个面板）先把骨架画成静止态：占位符、按钮禁用、空提示都正确
  render()

  globalThis.versionsPage = {
    load,
    repaint: render,
    onState,
    onProgress,
    onLogLines,
    helpers: {
      normalizeKeep,
      normalizeOperation,
      normalizeOverview,
      availableVersions,
      filterVersions,
      sortedInstalled,
      cleanupCandidates,
      sizeTextFor,
      exclusiveTextFor,
      sizeTitleFor,
      isSharedVersion,
      totalTextFor,
      totalBreakdownTextFor,
      reclaimableTextFor,
      storePruneReasonText,
      storePruneResultText,
      reasonText,
      reasonTarget,
      usageText,
      usageTarget,
      versionKind,
      blockingReasons,
      isRollbackOnly,
      renderInstalledRow,
      cleanupResultText,
      formatCheckedAt,
      appStateSignature,
    },
  }
})()
