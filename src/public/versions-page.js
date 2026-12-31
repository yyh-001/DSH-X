// 版本管理页（#pane-versions）：本机 DSH 运行时的唯一完整管理处，页内分「版本 / 设置」两个 tab。
// 数据只来自 GET /api/versions/overview；安装 / 卸载 / 优化 / 转为共享存储 / 检测更新沿用
// version-manager.js 已经过测试的同一套动作（globalThis 上导出的 manualInstallVersion /
// optimizeVersion / shareVersion / uninstallVersion / checkVersions），这里不维护第二套版本业务逻辑，也不在页面里重算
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

  /** 安装方式只认 pnpm（默认）/ pnpm-only / npm；早期 auto 与脏值都落回默认 pnpm。 */
  function normalizeInstallMethod(value) {
    const name = str(value).trim().toLowerCase()
    if (name === 'auto') return 'pnpm'
    return name === 'pnpm-only' || name === 'npm' ? name : 'pnpm'
  }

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
        importMethod: str(item.importMethod).toLowerCase(),
        shared: item.shared === true || (str(item.installer).toLowerCase() === 'pnpm' && str(item.importMethod).toLowerCase() !== 'copy'),
        sizeBytes: item.sizeBytes === null || item.sizeBytes === undefined || !Number.isFinite(Number(item.sizeBytes)) ? null : Number(item.sizeBytes),
        sizeState: str(item.sizeState) || 'fresh',
        sizeLogicalBytes: numOrNull(item.sizeLogicalBytes),
        sizeExclusiveBytes: numOrNull(item.sizeExclusiveBytes),
        sizeSharedBytes: numOrNull(item.sizeSharedBytes),
        usage: asList(item.usage).filter((u) => u && typeof u === 'object').map((u) => ({ ...u })),
        protectReasons: asList(item.protectReasons).filter((r) => r && typeof r === 'object').map((r) => ({ ...r })),
        canUninstall: item.canUninstall === true,
        canOptimize: item.canOptimize === true,
        pnpmEligible: item.pnpmEligible === true,
        canShareOptimize: item.canShareOptimize === true,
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
      storeOrphanBytes: numOrNull(data && data.storeOrphanBytes),
      storeOrphanFiles: numOrNull(data && data.storeOrphanFiles),
      storePrunePending: Boolean(data && data.storePrunePending === true),
      reclaimable: asList(data && data.reclaimable).filter((item) => item && item.version).map((item) => ({
        version: String(item.version),
        sizeBytes: Number.isFinite(Number(item.sizeBytes)) ? Number(item.sizeBytes) : 0,
      })),
      reclaimableBytes,
      reclaimablePhysicalBytes: numOrNull(data && data.reclaimablePhysicalBytes),
      autoClean: {
        enabled: !(data && data.autoClean && data.autoClean.enabled === false),
        keep: normalizeKeep(data && data.autoClean ? data.autoClean.keep : undefined),
      },
      versionInstallMethod: normalizeInstallMethod(data && data.versionInstallMethod),
      operation: normalizeOperation(data && data.operation),
    }
  }

  function remoteVersionNames(remoteData) {
    if (typeof versionNames === 'function') return versionNames(remoteData && remoteData.versions)
    return asList(remoteData && remoteData.versions)
      .map((item) => (typeof item === 'string' ? item.trim() : str(item && item.version).trim()))
      .filter(Boolean)
  }

  /**
   * 安装下拉的候选：远程列表（含 latest 标签）与已装版本的并集，按版本号从新到旧。
   * 已装版本保留在列表里并标注「已安装」，不再被过滤掉，用户能看出哪些已经装过。
   */
  function availableVersions(overview, remoteData) {
    const installed = asList(overview && overview.installed).map((item) => String(item.version))
    const latest = str(remoteData && remoteData.latest)
    const all = [...new Set([latest, ...remoteVersionNames(remoteData || {}), ...installed].filter(Boolean))]
    return all.sort((a, b) => compareVersion(b, a))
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

  /** 共享存储（pnpm）版本：硬链接复用 store 里的文件，不能再按 npm 扁平布局去 dedupe；退化为 copy 时不算已去重。 */
  function isSharedVersion(item) {
    if (!item) return false
    if (str(item.importMethod).toLowerCase() === 'copy') return false
    return item.shared === true || str(item.installer).toLowerCase() === 'pnpm'
  }

  /** 共享字节：0 也要显示，不知道（null）时才不显示。 */
  function sharedTextFor(item) {
    if (!item || item.managed === false) return ''
    if (item.sizeState === 'calculating' || item.sizeState === 'error') return ''
    if (item.sizeSharedBytes === null || item.sizeSharedBytes === undefined) return ''
    const bytes = Number(item.sizeSharedBytes)
    if (!Number.isFinite(bytes)) return ''
    return t('共享 {size}', { size: formatBytes(bytes) })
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

  /**
   * 行内容量文案：共享存储版本显示「共享 · 独占」两个真实口径，不再重复逻辑总大小；
   * npm 非共享版本只显示独占大小（逻辑大小在非共享场景等于独占），不误导成共享。
   */
  function sizeDisplayTextFor(item) {
    if (!item) return '—'
    if (item.managed === false) return t('不统计')
    if (item.sizeState === 'calculating') return t('正在计算…')
    if (item.sizeState === 'error') return t('计算失败')
    if (isSharedVersion(item)) {
      const parts = [sharedTextFor(item), exclusiveTextFor(item)].filter(Boolean)
      if (parts.length) return parts.join(' · ')
      return sizeTextFor(item)
    }
    const exclusive = exclusiveTextFor(item)
    if (exclusive) return exclusive
    const text = sizeTextFor(item)
    return text === '—' ? text : t('独占 {size}', { size: text })
  }

  /** 总占用：有去重口径时显示 dedupedTotalBytes（去重后实际占用）；旧数据回落逻辑合计，计算中转圈占位。 */
  function totalTextFor(overview) {
    if (!overview) return '—'
    if (asList(overview.installed).some((item) => item.managed !== false && item.sizeState === 'calculating')) return t('正在计算…')
    if (overview.dedupedTotalBytes !== null && overview.dedupedTotalBytes !== undefined) {
      const deduped = Number(overview.dedupedTotalBytes)
      if (Number.isFinite(deduped)) return formatBytes(deduped)
    }
    if (overview.totalBytes === null || overview.totalBytes === undefined) return '—'
    return formatBytes(Number(overview.totalBytes))
  }

  /** 总占用的悬停说明：补充逻辑合计与去重节省；旧数据没有去重口径或字段缺失时不拼空 title。 */
  function totalTitleFor(overview) {
    if (!overview || overview.dedupedTotalBytes === null || overview.dedupedTotalBytes === undefined) return ''
    const known = (value) => value !== null && value !== undefined && Number.isFinite(Number(value))
    const parts = []
    if (known(overview.totalBytes)) parts.push(t('逻辑合计 {size}', { size: formatBytes(Number(overview.totalBytes)) }))
    if (known(overview.sharedSavedBytes)) parts.push(t('去重节省 {size}', { size: formatBytes(Number(overview.sharedSavedBytes)) }))
    return parts.join(' · ')
  }

  /** 大小的悬停说明：逻辑 / 独占 / 共享（明细收进 title，不放宽卡片）。旧数据没有这些字段时返回空串。 */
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
      const freedPhysical = numOrNull(result && result.freedPhysicalBytes)
      const freedLogical = Number(result && result.freedBytes) || 0
      if (freedPhysical !== null && freedPhysical !== freedLogical) {
        parts.push(t('已清理 {n} 个版本，实际释放物理空间 {physical}（逻辑体积 {logical}）', {
          n: removed.length,
          physical: formatBytes(freedPhysical),
          logical: formatBytes(freedLogical),
        }))
      } else {
        const size = freedPhysical !== null ? freedPhysical : freedLogical
        parts.push(t('已清理 {n} 个版本，释放 {size}', { n: removed.length, size: formatBytes(size) }))
      }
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
   *   actionKind    正在进行的行级操作：'uninstall' | 'optimize' | 'share'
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
    const isSharing = ctx.actionKind === 'share' && ctx.actionVersion === version
    const busy = ctx.busy === true
    const blocked = blockingReasons(item)
    const blockedTexts = blocked.map((reason) => reasonText(reason))

    const copyDegraded = kind === 'managed' && str(item.importMethod).toLowerCase() === 'copy'
    const badges = []
    if (ctx.latest) badges.push(['is-latest', t('最新')])
    if (running) badges.push(['is-running', t('运行中')])
    if (isRemoving) badges.push(['is-running', t('正在卸载…')])
    if (isOptimizing) badges.push(['', t('正在优化依赖…')])
    if (isSharing) badges.push(['', t('正在转为共享存储…')])
    if (kind === 'system') badges.push(['is-muted', t('系统安装')])
    if (kind === 'broken') badges.push(['is-danger', t('损坏')])
    if (copyDegraded) badges.push(['is-muted', t('未去重（复制）'), t('版本目录与共享存储不在同一卷或硬链接失败，已退化为普通复制，无法跨版本去重')])
    const badgesHtml = badges.map(([cls, text, title]) => `<span class="versions-badge${cls ? ` ${cls}` : ''}"${title ? ` title="${escapeHtml(title)}"` : ''}>${escapeHtml(text)}</span>`).join('')

    // 共享存储版本行内不再放「共享存储」徽标（容量数字与 title 已说明口径，徽标只留真正的状态/最新）。
    // pnpm 共享存储版本、系统安装、损坏版本不提供依赖整理按钮：前者的 npm dedupe 会破坏 .pnpm 布局，
    // 后两者本来就不能优化；直接不画按钮，减少禁用态噪音。老 npm 版本若满足 pnpm 条件优先给「转为共享存储」。
    const sharedVersion = isSharedVersion(item)
    const showDependencyAction = kind === 'managed' && !sharedVersion && str(item.installer).toLowerCase() !== 'pnpm'
    const shareEligible = showDependencyAction && item.pnpmEligible === true
    let dependencyTitle = ''
    let dependencyText = ''
    let dependencyAttr = ''
    let dependencyDisabled = true
    if (shareEligible) {
      dependencyAttr = `data-share-version="${safe}"`
      dependencyText = t('转为共享存储')
      if (!item.canShareOptimize) {
        if (running) dependencyTitle = t('正在运行，暂不能转为共享存储')
        else if (busy) dependencyTitle = t('当前有操作正在进行')
        else dependencyTitle = t('当前不能转为共享存储')
      } else if (busy) dependencyTitle = t('当前有操作正在进行')
      else dependencyTitle = t('重新安装依赖到 pnpm 共享存储（需联网，多个版本会复用同一份文件）')
      dependencyDisabled = busy || !item.canShareOptimize
    } else if (showDependencyAction) {
      dependencyAttr = `data-optimize-version="${safe}"`
      dependencyText = t('优化依赖')
      dependencyTitle = t('整理重复依赖，减少内存和磁盘占用')
      if (!item.canOptimize) {
        if (running) dependencyTitle = t('正在运行，暂不能优化依赖')
        else dependencyTitle = t('当前不能优化依赖')
      } else if (busy) dependencyTitle = t('当前有操作正在进行')
      dependencyDisabled = busy || !item.canOptimize
    }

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

    const dependencyLoading = isOptimizing || isSharing
    const optimizingClass = dependencyLoading ? ' loading' : ''
    const removingClass = isRemoving ? ' loading' : ''
    const rowClass = `versions-row${running ? ' is-running' : ''}${isRemoving ? ' is-uninstalling' : ''}${dependencyLoading ? ' is-optimizing' : ''}`
    const uninstallDisabled = busy || !item.canUninstall
    // 共享存储版本行内直接显示共享/独占；npm 版本只显示独占；逻辑总大小收进 title，保持卡片紧凑
    const sizeTitle = sizeTitleFor(item)
    const sizeHtml = `<span class="versions-size"${sizeTitle ? ` title="${escapeHtml(sizeTitle)}"` : ''}><span class="versions-size-text">${escapeHtml(sizeDisplayTextFor(item))}</span></span>`
    const dependencyHtml = showDependencyAction
      ? `<button class="ghost versions-optimize${shareEligible ? ' versions-share' : ''}${optimizingClass}" type="button" ${dependencyAttr} title="${escapeHtml(dependencyTitle)}" aria-busy="${dependencyLoading ? 'true' : 'false'}"${dependencyDisabled ? ' disabled' : ''}><span class="spin" aria-hidden="true"></span><span>${escapeHtml(dependencyText)}</span></button>`
      : ''
    return `<article class="${rowClass}" role="listitem" data-version="${safe}"${isRemoving || dependencyLoading ? ' aria-busy="true"' : ''}>`
      + `<div class="versions-row-main">`
      + `<div class="versions-row-head"><span class="versions-dot" aria-hidden="true"></span><strong class="versions-version">${safe}</strong><span class="versions-badges">${badgesHtml}</span>${sizeHtml}</div>`
      + messageHtml
      + `</div>`
      + `<div class="versions-row-actions">`
      + dependencyHtml
      + `<button class="ghost versions-remove${removingClass}" type="button" data-remove-version="${safe}" title="${escapeHtml(uninstallTitle)}" aria-busy="${isRemoving ? 'true' : 'false'}"${uninstallDisabled ? ' disabled' : ''}><span class="spin" aria-hidden="true"></span><svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-trash-2"/></svg><span>${escapeHtml(t('卸载…'))}</span></button>`
      + `</div></article>`
  }

  // ---------- 页面状态 ----------
  const page = {
    tab: 'versions',
    overview: null,
    loaded: false,
    loading: false,
    sizesPending: false,
    refreshing: null,
    refreshQueued: false,
    error: '',
    checkBusy: false,
    quietChecking: false,
    checkError: '',
    pending: null,
    lastInstallVersion: '',
    installError: '',
    installOptionsKey: '',
    installedMarkup: '',
    rowError: null,
    rowNotice: null,
    settingsSaving: false,
    settingsError: '',
    settingsHint: '',
    installMethodSaving: false,
    installMethodError: '',
    installMethodHint: '',
    cleanupOpen: false,
    cleanupBusy: false,
    cleanupError: '',
    cleanupResult: null,
    storeOpen: false,
    storeBusy: false,
    storeError: '',
    storeResult: null,
    cacheInfo: null,
    cacheLoading: false,
    cacheBusy: false,
    cacheError: '',
    cacheResult: null,
    pollTimer: 0,
    refreshTimer: 0,
    lastStateSig: '',
  }

  // ---------- DOM 引用 ----------
  const IDS = [
    'versionsTabs', 'versionsVersionsPanel', 'versionsSettingsPanel',
    'versionsCheckUpdates', 'versionsError', 'versionsErrorText', 'versionsErrorRetry',
    'versionsUpdateLatest',
    'versionsInstallForm', 'versionsInstallSelect', 'versionsInstallBtn', 'versionsInstallHint',
    'versionsInstallProgress', 'versionsInstallProgressBar', 'versionsInstallError', 'versionsInstallRetry',
    'versionsTotalLine', 'versionsTotalLabel', 'versionsTotalBytes',
    'versionsLoading', 'versionsInstalledList', 'versionsEmpty',
    'versionsStoreBytes', 'versionsStoreSaved',
    'versionsStoreHint', 'versionsStorePruneBtn', 'versionsStoreConfirm', 'versionsStoreConfirmCancel', 'versionsStoreConfirmBtn', 'versionsStoreResult',
    'versionsAutoClean', 'versionsKeepCount', 'versionsSettingsHint',
    'versionsInstallMethod', 'versionsInstallMethodHint',
    'versionsCleanupBtn', 'versionsCleanupConfirm', 'versionsCleanupConfirmList', 'versionsCleanupConfirmTotal',
    'versionsCleanupCancel', 'versionsCleanupConfirmBtn', 'versionsCleanupResult',
    'versionsCacheSummary', 'versionsCacheCleanBtn', 'versionsCacheResult',
  ]
  const els = {}
  for (const id of IDS) els[id] = document.getElementById(id)

  // ---------- 页内 tab：版本 / 设置（视觉与键盘交互复用远程页的 .remote-tabs） ----------
  function tabButtons() {
    if (!els.versionsTabs || typeof els.versionsTabs.querySelectorAll !== 'function') return []
    return [...els.versionsTabs.querySelectorAll('[data-versions-tab]')]
  }

  function setTab(tab) {
    const next = tab === 'settings' ? 'settings' : 'versions'
    page.tab = next
    if (els.versionsTabs) els.versionsTabs.dataset.active = next
    for (const btn of tabButtons()) {
      btn.setAttribute('aria-selected', String(btn.dataset.versionsTab === next))
    }
    if (els.versionsVersionsPanel) els.versionsVersionsPanel.hidden = next !== 'versions'
    if (els.versionsSettingsPanel) els.versionsSettingsPanel.hidden = next !== 'settings'
    if (next === 'settings' && paneActive()) void refreshPeripheralCache()
  }

  if (els.versionsTabs) {
    els.versionsTabs.onclick = (event) => {
      const btn = event && event.target && typeof event.target.closest === 'function'
        ? event.target.closest('[data-versions-tab]')
        : null
      if (btn) setTab(btn.dataset.versionsTab)
    }
    els.versionsTabs.onkeydown = (event) => {
      if (!event || (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')) return
      const tabs = tabButtons()
      const idx = tabs.findIndex((item) => item.dataset.versionsTab === page.tab)
      if (idx < 0 || !tabs.length) return
      if (typeof event.preventDefault === 'function') event.preventDefault()
      const nextTab = tabs[(idx + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length]
      setTab(nextTab.dataset.versionsTab)
      if (typeof nextTab.focus === 'function') nextTab.focus()
    }
  }
  setTab(page.tab)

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
    if (act === 'share') return { kind: 'share', version: target, phase: '', done: 0, total: 0 }
    if (act === 'uninstall') return { kind: 'uninstall', version: target, phase: '', done: 0, total: 0 }
    if (page.cleanupBusy) return { kind: 'cleanup', version: '', phase: '', done: 0, total: 0 }
    if (page.storeBusy) return { kind: 'cleanup', version: '', phase: 'prune-store', done: 0, total: 0 }
    const installing = str(appState().installing)
    if (installing) return { kind: 'install', version: installing, phase: '', done: 0, total: 0 }
    return null
  }

  function operationBusy() {
    return Boolean(currentOperation()) || Boolean(appAction()) || Boolean(appState().installing)
      || page.cleanupBusy || page.storeBusy || page.cacheBusy || page.settingsSaving || page.installMethodSaving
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

  // ---------- 渲染：顶部状态（错误条 / 检测更新） ----------
  function paintOverview() {
    if (els.versionsError) {
      els.versionsError.hidden = !page.error
      if (els.versionsErrorText) els.versionsErrorText.textContent = page.error || ''
      if (els.versionsErrorRetry) els.versionsErrorRetry.disabled = page.loading
    }

    const info = updateInfo()
    // 不再单独显示状态文本：检测中 / 结果 / 失败反馈收进按钮的 title 与 aria-label（失败时按钮标红）
    let checkTitle = t('检测更新')
    if (info.busy) checkTitle = t('正在检测更新…')
    else if (info.error) checkTitle = info.error
    else if (info.hasUpdate) checkTitle = t('新版本 {version} 可用', { version: info.target })
    else if (info.checkedAt) {
      const time = formatCheckedAt(info.checkedAt)
      checkTitle = time ? t('已是最新 · 上次检测 {time}', { time }) : t('已是最新')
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
      els.versionsCheckUpdates.classList.toggle('is-danger', Boolean(info.error) && !checking)
      els.versionsCheckUpdates.setAttribute('aria-busy', checking ? 'true' : 'false')
      els.versionsCheckUpdates.title = checkTitle
      els.versionsCheckUpdates.setAttribute('aria-label', checkTitle)
    }
  }

  // ---------- 渲染：可安装版本 / 进度 ----------
  function paintInstall() {
    const overview = page.overview
    const remoteData = appRemote()
    const latest = str(remoteData.latest)
    // 概览没到之前不列候选：已装集合还不全，看不出哪些已安装
    const available = overview ? availableVersions(overview, remoteData) : []
    const installedSet = new Set(asList(overview && overview.installed).map((item) => String(item.version)))
    const uninstalled = available.filter((version) => !installedSet.has(version))
    const hasOptions = available.length > 0
    const select = els.versionsInstallSelect

    if (select) {
      const placeholder = !overview ? t('加载中…') : t('没有可安装的版本')
      // 语言与已装状态都进 key：切英文、装完一个版本后选项文案要跟着更新，不能因为版本号列表没变就跳过重画
      const key = `${pageLang()}|` + (hasOptions
        ? available.map((version) => `${version}${version === latest ? ':latest' : ''}${installedSet.has(version) ? ':installed' : ''}`).join('\n')
        : `none:${placeholder}`)
      if (page.installOptionsKey !== key) {
        const previous = select.value
        page.installOptionsKey = key
        select.innerHTML = hasOptions
          ? available.map((version) => {
            const suffix = `${version === latest ? ` · ${escapeHtml(t('最新'))}` : ''}${installedSet.has(version) ? escapeHtml(t('（已安装）')) : ''}`
            return `<option value="${escapeHtml(version)}">${escapeHtml(version)}${suffix}</option>`
          }).join('')
          : `<option value="">${escapeHtml(placeholder)}</option>`
        // 默认优先仍选可安装的最新未装版本，其次之前的未装选择；全装过时退回列表第一项
        const preferred = (previous && uninstalled.includes(previous)) ? previous
          : (uninstalled.includes(latest) ? latest : (uninstalled[0] || available[0] || ''))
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
    } else if (op && op.kind === 'share') {
      hint = op.version ? t('正在将 {version} 转为共享存储…', { version: op.version }) : t('正在转为共享存储…')
    } else if (op && op.kind === 'cleanup') {
      // cleanupState 同时用于「清理未使用版本」和手动「回收共享存储」；prune-store 阶段要说清是在回收 store
      hint = op.phase === 'prune-store' ? t('正在回收共享存储…') : t('正在清理未使用的版本…')
    } else if (overview && !available.length && !remoteVersionNames(remoteData).length) {
      hint = t('读不到远程版本。')
      hintDanger = true
    }
    // 卸载的反馈只在目标版本行内（徽标/转圈/禁用）；顶部独立进度行和进度条对卸载是多余噪音，不显示也不占位
    const showProgress = Boolean(op) && op.kind !== 'uninstall'
    if (els.versionsInstallHint) {
      els.versionsInstallHint.textContent = hint
      els.versionsInstallHint.classList.toggle('is-busy', showProgress)
      els.versionsInstallHint.classList.toggle('is-danger', hintDanger)
    }

    if (typeof paintProgress === 'function') {
      const progressState = showProgress ? (appProgress() || (op.total || op.phase ? op : null)) : null
      paintProgress(els.versionsInstallProgress, els.versionsInstallProgressBar, progressState, showProgress)
    }
    if (els.versionsInstallProgress) els.versionsInstallProgress.classList.toggle('is-danger', Boolean(op && op.kind === 'cleanup'))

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
  }

  // ---------- 渲染：已安装列表 ----------
  function paintInstalled() {
    const overview = page.overview
    if (els.versionsTotalBytes) els.versionsTotalBytes.textContent = overview ? totalTextFor(overview) : '—'
    if (els.versionsTotalLabel) {
      const hasDeduped = Boolean(overview && overview.dedupedTotalBytes !== null && overview.dedupedTotalBytes !== undefined)
      els.versionsTotalLabel.textContent = t(hasDeduped ? '去重后实际占用' : '总占用')
    }
    if (els.versionsTotalLine) els.versionsTotalLine.title = totalTitleFor(overview)
    const list = els.versionsInstalledList
    if (!list) return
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
      actionKind: op && (op.kind === 'uninstall' || op.kind === 'optimize' || op.kind === 'share') ? op.kind : '',
      actionVersion: op && (op.kind === 'uninstall' || op.kind === 'optimize' || op.kind === 'share') ? str(op.version) : '',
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
    if (els.versionsStoreBytes) {
      els.versionsStoreBytes.textContent = overview && overview.storeBytes !== null && overview.storeBytes !== undefined
        ? formatBytes(Number(overview.storeBytes)) : '—'
    }
    if (els.versionsStoreSaved) {
      els.versionsStoreSaved.textContent = overview && overview.sharedSavedBytes !== null && overview.sharedSavedBytes !== undefined
        ? formatBytes(Number(overview.sharedSavedBytes)) : '—'
    }
    if (els.versionsInstallMethod) {
      els.versionsInstallMethod.disabled = !overview || page.installMethodSaving
      const active = typeof document !== 'undefined' ? document.activeElement : null
      if (active !== els.versionsInstallMethod) {
        els.versionsInstallMethod.value = overview ? normalizeInstallMethod(overview.versionInstallMethod) : 'pnpm'
      }
      syncUiSelectSafe(els.versionsInstallMethod)
    }
    if (els.versionsInstallMethodHint) {
      const text = page.installMethodError ? page.installMethodError : str(page.installMethodHint)
      els.versionsInstallMethodHint.textContent = text
      els.versionsInstallMethodHint.classList.toggle('is-error', Boolean(page.installMethodError))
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
      const logicalTotal = candidates.reduce((sum, item) => sum + (Number(item.sizeBytes) || 0), 0)
      const physicalTotal = overview ? numOrNull(overview.reclaimablePhysicalBytes) : null
      if (els.versionsCleanupConfirmTotal) {
        if (!candidates.length) {
          els.versionsCleanupConfirmTotal.textContent = t('没有可清理的未使用版本')
        } else if (physicalTotal !== null) {
          els.versionsCleanupConfirmTotal.textContent = physicalTotal !== logicalTotal
            ? t('将删除 {n} 个版本，预计释放物理空间 {physical}（逻辑体积 {logical}）', {
                n: candidates.length,
                physical: formatBytes(physicalTotal),
                logical: formatBytes(logicalTotal),
              })
            : t('将删除 {n} 个版本，预计释放物理空间 {size}', {
                n: candidates.length,
                size: formatBytes(physicalTotal),
              })
        } else {
          els.versionsCleanupConfirmTotal.textContent = t('将删除 {n} 个版本，预计释放 {size}', {
            n: candidates.length,
            size: formatBytes(logicalTotal),
          })
        }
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
    const orphanBytes = overview ? numOrNull(overview.storeOrphanBytes) : null
    if (els.versionsStoreHint) {
      const hint = storePending
        ? (orphanBytes !== null && orphanBytes > 0
            ? t('有共享存储内容等待回收（预计可回收 {size}）。', { size: formatBytes(orphanBytes) })
            : t('有共享存储内容等待回收（例如刚卸载过共享存储版本）。'))
        : ''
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
    paintPeripheralCache()
  }

  function peripheralCacheSummaryText(info, { loading = false, error = '' } = {}) {
    if (loading && !info) return t('正在检测可清理缓存…')
    if (error && !info) return t('检测缓存失败：{message}', { message: error })
    if (!info) return t('切换到设置后检测可清理缓存')
    const total = Number(info.totalBytes) || 0
    const items = asList(info.items).filter((item) => item && Number(item.bytes) > 0)
    if (total <= 0 || !items.length) return t('暂无可清理的外围缓存')
    const detail = items.map((item) => `${t(str(item.label))} ${formatBytes(Number(item.bytes) || 0)}`).join(' · ')
    return t('可清理 {size}（{detail}）', { size: formatBytes(total), detail })
  }

  function peripheralCacheResultText(result) {
    if (!result) return ''
    const freed = Number(result.freedBytes) || 0
    const skipped = Number(result.skippedFiles) || 0
    if (freed <= 0 && !skipped) return t('没有可清理的外围缓存文件')
    if (skipped > 0) {
      return t('已清理外围缓存，释放 {size}（跳过 {n} 个正在占用的文件）', { size: formatBytes(freed), n: skipped })
    }
    return t('已清理外围缓存，释放 {size}', { size: formatBytes(freed) })
  }

  function paintPeripheralCache() {
    const busy = isBusy()
    if (els.versionsCacheSummary) {
      els.versionsCacheSummary.textContent = peripheralCacheSummaryText(page.cacheInfo, {
        loading: page.cacheLoading,
        error: page.cacheError,
      })
    }
    if (els.versionsCacheCleanBtn) {
      const hasCleanable = Boolean(page.cacheInfo && Number(page.cacheInfo.totalBytes) > 0)
      els.versionsCacheCleanBtn.disabled = busy || page.cacheBusy || page.cacheLoading || !hasCleanable
      els.versionsCacheCleanBtn.classList.toggle('loading', page.cacheBusy)
      els.versionsCacheCleanBtn.setAttribute('aria-busy', page.cacheBusy ? 'true' : 'false')
    }
    if (els.versionsCacheResult) {
      let text = ''
      let isError = false
      if (page.cacheBusy) text = t('正在清理外围缓存…')
      else if (page.cacheError && page.cacheInfo) { text = t('清理外围缓存失败：{message}', { message: page.cacheError }); isError = true }
      else if (page.cacheResult) text = peripheralCacheResultText(page.cacheResult)
      els.versionsCacheResult.hidden = !text
      els.versionsCacheResult.textContent = text
      els.versionsCacheResult.classList.toggle('is-error', isError)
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

  function refreshOverview({ silent = false, fast } = {}) {
    if (page.refreshing) {
      page.refreshQueued = true
      return page.refreshing
    }
    page.loading = true
    if (!silent || !page.overview) render()
    const hadOperation = Boolean(page.overview && page.overview.operation)
    // 首屏首请求带渐进头：后端缓存命中直接返回全量大小；冷扫描超过阈值先返回列表骨架（sizesPending），
    // 扫描完成通过 SSE versionsSizes 再触发一次不带 fast 的刷新。
    const useFast = fast !== undefined ? fast : (!page.overview || page.sizesPending === true)
    const run = (async () => {
      try {
        const data = await getJson('/api/versions/overview', useFast ? { headers: { 'x-dshx-versions-fast': '1' } } : undefined)
        page.overview = normalizeOverview(data)
        page.sizesPending = Boolean(data && data.sizesPending === true)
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
      if (page.tab === 'settings' && paneActive()) void refreshPeripheralCache()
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
          // 窗口隐藏时跳过，不让后台页面空转请求；回到前台时由 visibilitychange 立刻补一次。
          if (typeof document !== 'undefined' && document.hidden) return
          void refreshOverview({ silent: true })
        }, 1500)
      }
    } else if (page.pollTimer) {
      clearInterval(page.pollTimer)
      page.pollTimer = 0
    }
  }

  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) return
      if (!paneActive()) return
      if (page.pollTimer || Boolean(page.overview && page.overview.operation) || Boolean(currentOperation())) {
        void refreshOverview({ silent: true })
      }
    })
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

  // ---------- SSE 钩子（index.html 的 applyState / progress 事件里转发过来） ----------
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

  /** 后台物理统计完成（SSE versionsSizes）：重新拉一次 overview 把「正在计算…」换成真实大小。 */
  function onSizesReady() {
    if (!paneActive()) return
    page.sizesPending = false
    void refreshOverview({ silent: true, fast: false })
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

  async function shareVersionOnPage(version) {
    if (!version || operationBusy()) return false
    const item = findInstalled(version)
    if (!item || !item.canShareOptimize) return false
    clearRowMessages()
    const onError = (error) => {
      page.rowError = { version, prefixKey: '共享优化失败：{message}', message: messageOf(error) }
    }
    let ok = false
    try {
      ok = await globalThis.shareVersion(version, {
        toast: false,
        onStart: () => { page.pending = { kind: 'share', version }; render() },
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

  function onInstalledListClick(event) {
    const target = event && event.target
    if (!target || typeof target.closest !== 'function') return
    const button = target.closest('button[data-optimize-version], button[data-share-version], button[data-remove-version]')
    if (!button || button.disabled) return
    const data = button.dataset || {}
    if (data.optimizeVersion) { void optimizeVersionOnPage(data.optimizeVersion); return }
    if (data.shareVersion) { void shareVersionOnPage(data.shareVersion); return }
    if (data.removeVersion) { void uninstallVersionOnPage(data.removeVersion); return }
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
        freedPhysicalBytes: numOrNull(data && data.freedPhysicalBytes),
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

  async function refreshPeripheralCache() {
    if (page.cacheLoading) return
    page.cacheLoading = true
    page.cacheError = ''
    paintPeripheralCache()
    try {
      const data = await getJson('/api/versions/peripheral-cache')
      page.cacheInfo = {
        totalBytes: Number(data && data.totalBytes) || 0,
        totalFiles: Number(data && data.totalFiles) || 0,
        items: asList(data && data.items).map((item) => ({
          key: str(item && item.key),
          label: str(item && item.label),
          bytes: Number(item && item.bytes) || 0,
          files: Number(item && item.files) || 0,
        })),
      }
      page.cacheError = ''
    } catch (error) {
      page.cacheError = messageOf(error)
    } finally {
      page.cacheLoading = false
      paintPeripheralCache()
    }
  }

  async function cleanPeripheralCache() {
    if (page.cacheBusy || operationBusy()) return
    page.cacheBusy = true
    page.cacheError = ''
    page.cacheResult = null
    render()
    try {
      const data = await post('/api/versions/peripheral-cache/cleanup', {})
      page.cacheResult = {
        freedBytes: Number(data && data.freedBytes) || 0,
        removedFiles: Number(data && data.removedFiles) || 0,
        skippedFiles: Number(data && data.skippedFiles) || 0,
        skippedBytes: Number(data && data.skippedBytes) || 0,
      }
      if (data && data.after && typeof data.after === 'object') {
        page.cacheInfo = {
          totalBytes: Number(data.after.totalBytes) || 0,
          totalFiles: Number(data.after.totalFiles) || 0,
          items: asList(data.after.items).map((item) => ({
            key: str(item && item.key),
            label: str(item && item.label),
            bytes: Number(item && item.bytes) || 0,
            files: Number(item && item.files) || 0,
          })),
        }
      }
    } catch (error) {
      page.cacheError = messageOf(error)
    } finally {
      page.cacheBusy = false
      render()
      void refreshPeripheralCache()
      void refreshOverview({ silent: true })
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

  async function saveInstallMethod(raw) {
    if (page.installMethodSaving || !page.overview) return
    const value = normalizeInstallMethod(raw)
    const previous = normalizeInstallMethod(page.overview.versionInstallMethod)
    if (value === previous) { page.installMethodError = ''; page.installMethodHint = ''; render(); return }
    page.overview.versionInstallMethod = value
    page.installMethodSaving = true
    page.installMethodError = ''
    page.installMethodHint = t('正在保存…')
    render()
    let saved = false
    try {
      const data = await post('/api/settings', { versionInstallMethod: value })
      if (page.overview) {
        page.overview.versionInstallMethod = normalizeInstallMethod(data && 'versionInstallMethod' in data ? data.versionInstallMethod : value)
      }
      page.installMethodHint = t('已保存')
      saved = true
    } catch (error) {
      if (page.overview) page.overview.versionInstallMethod = previous
      page.installMethodHint = ''
      page.installMethodError = t('保存失败：{message}', { message: messageOf(error) })
    } finally {
      page.installMethodSaving = false
      render()
      if (saved) void refreshOverview({ silent: true })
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
  if (els.versionsInstallSelect) els.versionsInstallSelect.onchange = () => syncUiSelectSafe(els.versionsInstallSelect)
  if (els.versionsInstallRetry) {
    els.versionsInstallRetry.onclick = () => {
      if (page.lastInstallVersion) void installVersion(page.lastInstallVersion)
    }
  }
  if (els.versionsErrorRetry) els.versionsErrorRetry.onclick = () => { void refreshOverview() }
  if (els.versionsInstalledList) els.versionsInstalledList.onclick = onInstalledListClick
  if (els.versionsInstallMethod) {
    els.versionsInstallMethod.onchange = () => { void saveInstallMethod(els.versionsInstallMethod.value) }
  }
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
  if (els.versionsCacheCleanBtn) els.versionsCacheCleanBtn.onclick = () => { void cleanPeripheralCache() }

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
    setTab,
    onState,
    onProgress,
    onSizesReady,
    helpers: {
      normalizeKeep,
      normalizeInstallMethod,
      normalizeOperation,
      normalizeOverview,
      availableVersions,
      sortedInstalled,
      cleanupCandidates,
      sizeTextFor,
      totalTextFor,
      totalTitleFor,
      sharedTextFor,
      exclusiveTextFor,
      sizeDisplayTextFor,
      sizeTitleFor,
      isSharedVersion,
      storePruneReasonText,
      storePruneResultText,
      reasonText,
      versionKind,
      blockingReasons,
      isRollbackOnly,
      renderInstalledRow,
      cleanupResultText,
      peripheralCacheSummaryText,
      peripheralCacheResultText,
      formatCheckedAt,
      appStateSignature,
    },
  }
})()
