import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import { readEnDict } from './helpers/frontend-source.mjs'

// 设置 → 版本管理（M1）页：静态结构 / i18n / 纯模型函数，以及在假 DOM 里跑真实 versions-page.js 的行为测试。
// 这里不依赖真实后端：overview / cleanup / settings / check 全部用桩，按 task-2 的接口契约返回。
const root = new URL('../src/public/', import.meta.url)
const html = readFileSync(new URL('index.html', root), 'utf8').replace(/\r\n/g, '\n')
const css = readFileSync(new URL('launcher.css', root), 'utf8')
const pageJs = readFileSync(new URL('versions-page.js', root), 'utf8')
const versionManagerJs = readFileSync(new URL('version-manager.js', root), 'utf8')
const environmentsJs = readFileSync(new URL('environments-page.js', root), 'utf8')
const icons = readFileSync(new URL('icons.svg', root), 'utf8')
const dict = readEnDict()
// 旧弹窗的绘制段：单独拿出来在假 DOM 里跑，验证 pnpm 共享存储版本禁用「优化依赖」（M2 / task-8）
const paintVersionManagerCode = versionManagerJs.slice(versionManagerJs.indexOf('  function paintVersionManager('), versionManagerJs.indexOf('  manageVersionsEl.onclick ='))

const paneStart = html.indexOf('<!-- 版本管理：本机 DSH 运行时')
const paneEnd = html.indexOf('        <section class="pane fill" id="pane-mcp">', paneStart)
assert.ok(paneStart > 0 && paneEnd > paneStart, 'index.html 里应该能找到独立的 pane-versions 与它后面的 pane-mcp')
const pane = html.slice(paneStart, paneEnd)
const navStart = html.indexOf('data-pane="environments"')
const navEnd = html.indexOf('</button>', navStart)
const navHtml = html.slice(navStart, navEnd + '</button>'.length)
const versionsNavStart = html.indexOf('data-pane="versions"')
const versionsNavEnd = html.indexOf('</button>', versionsNavStart)

// ---------------------------------------------------------------------------
// 静态结构
// ---------------------------------------------------------------------------

test('左导航「版本」是独立面板，紧跟「实例」，入口文案两字、英文 Versions，图标走 icons.svg', () => {
  const envIndex = html.indexOf('class="nav-item" data-pane="environments"')
  const versionsIndex = html.indexOf('class="nav-item" data-pane="versions"')
  const sessionsIndex = html.indexOf('class="nav-item" data-pane="sessions"')
  assert.ok(envIndex > 0 && versionsIndex > envIndex && sessionsIndex > versionsIndex, '导航顺序：实例 → 版本 → 数据')
  assert.ok(navHtml.includes('data-i18n="实例"'))
  const versionsNav = html.slice(versionsNavStart - 120, versionsNavEnd + 9)
  assert.match(versionsNav, /class="nav-item" data-pane="versions"/)
  assert.match(versionsNav, /aria-label="版本" data-i18n-aria-label="版本" data-i18n-aria-label-en="Versions"/, '导航项 aria-label 用「版本」，英文对应 Versions')
  assert.match(versionsNav, /<span data-i18n="版本" data-i18n-en="Versions">版本<\/span>/, '中文「版本」、英文 Versions')
  assert.doesNotMatch(versionsNav, /版本管理/, '导航入口不能写成四个字')
  assert.doesNotMatch(html, /data-pane="settings" data-category="versions"/, '版本管理不再并入 settings 分类')
  assert.match(versionsNav, /<use href="\/icons\.svg#lucide-history"\/>/, '图标复用 icons.svg 里已有的 Lucide 图标并与实例图标区分')
  assert.doesNotMatch(versionsNav, /<path\b/, '不手写 svg path')
  assert.ok(icons.includes('id="lucide-history"'), 'icons.svg 里确实有 lucide-history')
  assert.ok(dict['版本'], '版本 有英文词条')
  assert.notEqual(dict['版本'], 'Versions', 'data-i18n-en 专门覆盖复数，不改单数场景的词典')
  assert.match(html, /\(lang === 'en' && el\.dataset\.i18nAriaLabelEn\) \|\| t\(el\.dataset\.i18nAriaLabel\)/, 'applyLang 支持 aria-label 的英文单独覆盖')
})

test('版本管理是独立 pane：页头 + 版本/设置 tabs，入口独立并加载', () => {
  assert.match(html, /<section class="pane" id="pane-versions">/)
  assert.ok(html.indexOf('id="pane-versions"') > html.indexOf('id="pane-environments"'), '版本页排在实例页之后')
  assert.ok(paneStart < html.indexOf('id="pane-settings"') && paneEnd < html.indexOf('id="pane-settings"'), '版本页在 pane-settings 之前就闭合，是独立 section')
  assert.doesNotMatch(pane, /data-category=/, '不要把版本页写成 settings 的一个分类')
  assert.doesNotMatch(html, /data-pane="settings" data-category="versions"/)
  assert.match(pane, /<h1 class="pane-title" data-i18n="版本管理">版本管理<\/h1>/, '页面内 h1 仍叫版本管理')
  assert.match(pane, /data-i18n="安装、更新和清理本机的 DSH 运行时；实例和启动项在各自页面绑定版本。"/)
  assert.match(pane, /class="launch-isolation-tabs remote-tabs versions-tabs" id="versionsTabs" role="tablist"/, '版本页 tab 复用远程页下划线 tab 样式')
  assert.match(pane, /id="versionsTabs"[^>]*data-active="versions"/, '默认停在版本 tab')
  assert.match(pane, /data-versions-tab="versions"[^>]*aria-selected="true"[^>]*aria-controls="versionsVersionsPanel"/)
  assert.match(pane, /data-versions-tab="settings"[^>]*aria-selected="false"[^>]*aria-controls="versionsSettingsPanel"/)
  assert.match(pane, /id="versionsVersionsPanel" role="tabpanel"/, '版本 tab 面板默认可见')
  assert.match(pane, /id="versionsSettingsPanel" role="tabpanel" hidden/, '设置 tab 面板默认隐藏')
  assert.ok(pane.indexOf('id="versionsSettingsPanel"') < pane.indexOf('id="versionsCleanupTitle"'), '空间与清理整块在设置 tab 面板内')
  assert.ok(pane.indexOf('id="versionsVersionsPanel"') < pane.indexOf('id="versionsSettingsPanel"'))
  assert.match(html, /settingsSections = \[\.\.\.document\.querySelectorAll\('#pane-settings \.set-section\[data-category\]'\)\]/, 'settingsSections 限定在 pane-settings 内')
  assert.match(html, /versions: \(\) => globalThis\.versionsPage\?\.load\?\.\(\)/, 'paneLoaders 注册独立 versions 面板')
  assert.doesNotMatch(html, /settingsCategories = \{[\s\S]*?versions: \['版本管理'/, '设置分类不再包含 versions')
  assert.doesNotMatch(html, /nextCategory === 'versions'/, '设置分类不再特判 versions')
  assert.match(html, /const navKey = \(item\) => item\.dataset\.pane === 'settings' \? item\.dataset\.category : item\.dataset\.pane/, 'navKey 对非 settings 面板直接用 pane 名')
  assert.match(html, /versions:\s*'\/versions-page\.js\?v=__APP_ASSET_VERSION__'/, 'versions-page.js 改为按需懒加载声明')
  assert.match(html, /name === 'versions'[\s\S]{0,120}ensureDeferredCoreScripts\(\)\.then\(\(\) => ensureSubpageScript\(scriptKey\)\)/, '版本页懒加载先保证 version-manager.js 就位')
  assert.doesNotMatch(html, /<script\s+src="\/versions-page\.js/, '首屏不应静态加载 versions-page.js')
})

test('关键控件 / ID / 无手写 svg path 的图标', () => {
  const ids = [
    'versionsTabs', 'versionsVersionsPanel', 'versionsSettingsPanel',
    'versionsCheckUpdates', 'versionsUpdateLatest',
    'versionsError', 'versionsErrorText', 'versionsErrorRetry',
    'versionsInstallForm', 'versionsInstallSelect', 'versionsInstallBtn',
    'versionsInstallHint', 'versionsInstallProgress', 'versionsInstallProgressBar',
    'versionsInstallError', 'versionsInstallRetry',
    'versionsLoading', 'versionsInstalledList', 'versionsEmpty',
    'versionsTotalLine', 'versionsTotalLabel', 'versionsTotalBytes',
    'versionsStoreBytes', 'versionsStoreSaved',
    'versionsStoreHint', 'versionsStorePruneBtn', 'versionsStoreConfirm', 'versionsStoreConfirmCancel', 'versionsStoreConfirmBtn', 'versionsStoreResult',
    'versionsAutoClean', 'versionsKeepCount', 'versionsSettingsHint',
    'versionsInstallMethod', 'versionsInstallMethodHint',
    'versionsCleanupBtn', 'versionsCleanupConfirm', 'versionsCleanupConfirmList', 'versionsCleanupConfirmTotal',
    'versionsCleanupCancel', 'versionsCleanupConfirmBtn', 'versionsCleanupResult',
    'versionsCacheSummary', 'versionsCacheCleanBtn', 'versionsCacheResult',
  ]
  for (const id of ids) assert.ok(pane.includes(`id="${id}"`), `版本页应有 #${id}`)
  assert.doesNotMatch(pane, /versions-overview|versionsOverviewTitle|versionsStatInstalled|versionsStatTotal|versionsStatReclaimable/, '版本 tab 顶部统计概览卡片已移除')
  assert.doesNotMatch(pane, /versionsShareAll|全部转为共享存储/, '「全部转为共享存储」批量按钮已移除')
  assert.match(pane, /<section class="versions-block versions-install" aria-label="可安装版本" data-i18n-aria-label="可安装版本">/, '可安装版本去掉可见标题，只保留无障碍名称')
  assert.match(pane, /<section class="versions-block versions-installed" aria-label="已安装版本" data-i18n-aria-label="已安装版本">/, '已安装版本去掉可见标题，只保留无障碍名称')
  assert.match(pane, /<section class="versions-block versions-installed"[\s\S]*?id="versionsTotalLine"[\s\S]*?id="versionsTotalLabel"[^>]*data-i18n="总占用"[^>]*>总占用<\/span>[\s\S]*?id="versionsTotalBytes">—<\/strong>/, '已安装列表上方有一行精简总占用指标')
  assert.doesNotMatch(pane, /\.versions-stats|versions-stat-value/, '不恢复三列大卡片')
  assert.doesNotMatch(pane, /id="versionsInstallTitle"|id="versionsInstalledTitle"|versions-block-title[^>]*>(?:可安装版本|已安装版本)</, '两个区块小标题已移除')
  assert.doesNotMatch(pane, /id="versionsInstallLogDetails"|id="versionsInstallLog"|id="versionsInstallLogEmpty"|data-i18n="查看安装日志"|data-i18n="本次打开页面后还没有安装日志。"/, '安装日志折叠入口与日志区已移除')
  assert.doesNotMatch(pane, /id="versionsRefreshSpaces"|data-i18n="刷新空间"/, '刷新空间按钮已移除')
  assert.doesNotMatch(pane, /data-log-version|data-i18n="查看日志"/, '已安装版本行不再显示日志按钮')
  assert.match(pane, /id="versionsVersionsPanel"[\s\S]*?id="versionsInstallForm"[\s\S]*?id="versionsInstallBtn"[\s\S]*?id="versionsCheckUpdates"/, '检测更新与安装按钮在安装行相邻')
  assert.doesNotMatch(pane, /versionsUpdateHint|versions-update-hint|data-i18n="尚未检测更新"/, '最右侧的「尚未检测更新」状态文本区域已移除')
  assert.doesNotMatch(pane, /versions-toolbar/, '页头右侧不再单独占一行放检测更新')
  assert.match(pane, /id="versionsSettingsPanel"[\s\S]*?id="versionsCleanupTitle"[\s\S]*?class="versions-cleanup-actions"[\s\S]*?id="versionsStorePruneBtn"[\s\S]*?id="versionsCleanupBtn"/, '回收共享存储与清理未使用版本并排在同一行')
  assert.doesNotMatch(pane, /versions-cleanup-open-row/, '清理未使用版本不再单独另起一行')
  assert.match(pane, /data-i18n="去重节省"/, '共享存储节省指标文案改为真实口径「去重节省」')
  assert.doesNotMatch(pane, /共享存储已节省/, '旧的误导性「共享存储已节省」文案已移除')
  assert.match(pane, /data-i18n-title="相对各版本各自独立安装的逻辑大小，按去重后实际物理占用计算；没有跨版本共享或 store 开销更大时为 0 B"/, '去重节省有口径说明悬停提示')
  assert.match(pane, /<section class="versions-block versions-install-method"[\s\S]*?<h2[^>]*data-i18n="安装方式">安装方式<\/h2>[\s\S]*?id="versionsInstallMethod"[\s\S]*?<option value="pnpm" selected/, '安装方式在设置 tab，默认选中 pnpm 共享存储')
  assert.match(pane, /<option value="pnpm" selected data-i18n="pnpm（默认）">pnpm（默认）<\/option>/, '默认项用短标签 pnpm（默认）')
  assert.match(pane, /<option value="pnpm-only"[^>]*data-i18n="仅 pnpm">仅 pnpm<\/option>/, '仅 pnpm 用短标签')
  assert.match(pane, /<option value="npm"[^>]*data-i18n="npm">npm<\/option>/, '提供 npm 选项')
  assert.match(pane, /id="versionsInstallMethodHint" role="status" aria-live="polite"/, '安装方式保存提示有状态区')
  assert.match(pane, /id="versionsAutoClean" type="checkbox"/, '自动清理是复选框')
  assert.match(pane, /id="versionsKeepCount" type="number" min="1" max="20"/, '保留个数限制 1–20（与服务端 safeKeepVersions 一致）')
  assert.match(pane, /id="versionsStorePruneBtn"[^>]*data-i18n="回收共享存储"|data-i18n="回收共享存储"[^>]*id="versionsStorePruneBtn"|id="versionsStorePruneBtn"[^>]*回收共享存储/, '有回收共享存储按钮')
  assert.match(pane, /<details class="versions-notes-details">/, '清理说明折叠在 details 里')
  assert.match(pane, /<summary[^>]*data-i18n="清理说明"/, '折叠说明有摘要')
  assert.match(pane, /只清理没有被任何已装版本引用的共享存储内容，不影响已装版本。/, '回收共享存储的确认说明')
  assert.match(pane, /role="status" aria-live="polite"/, '有 aria-live 状态区')
  assert.match(pane, /id="versionsError" role="alert"/, '错误提示用 alert')
  assert.match(pane, /id="versionsInstallError" role="alert"/)
  assert.match(pane, /role="list"/, '版本列表是 list')
  assert.match(pane, /这些版本的编译缓存会一并删除；插件与数据保留。/, '清理确认说明影响')
  assert.match(pane, /下载缓存（npm \/ pnpm）不在此处清理。/, '下载缓存不随清理一起删')
  assert.doesNotMatch(pane, /<path\b/, '新页不手写 svg path')
  assert.match(pane, /<use href="\/icons\.svg#lucide-refresh-cw"\/>/)
  assert.match(pane, /<use href="\/icons\.svg#lucide-trash-2"\/>/)
  assert.match(pane, /<use href="\/icons\.svg#lucide-arrow-up-to-line"\/>/)
  assert.match(pane, /<use href="\/icons\.svg#lucide-triangle-alert"\/>/)
  assert.doesNotMatch(pane, /id="versionsSearch"|versions-search|data-i18n="搜索版本号"|data-placeholder-i18n="搜索版本号"/, '搜索版本号入口已移除')
  for (const icon of ['refresh-cw', 'trash-2', 'arrow-up-to-line', 'search', 'triangle-alert', 'download', 'file-text']) {
    assert.ok(icons.includes(`id="lucide-${icon}"`), `icons.svg 有 lucide-${icon}`)
  }
})

test('自动清理只剩版本页一个编辑入口，旧设置位置与旧绑定都已移除', () => {
  assert.doesNotMatch(html, /id="autoCleanVersions"/)
  assert.doesNotMatch(html, /autoCleanEl/, 'index.html 里旧的 autoCleanEl 引用应全部清掉')
  assert.doesNotMatch(html, /queueSetting\('autoCleanVersions'/)
  assert.match(pane, /id="versionsAutoClean"/)
  assert.match(pane, /id="versionsKeepCount"/)
  assert.match(pane, /id="versionsInstallMethod"/)
})

test('旧 versionManageDialog 保留为编辑弹窗快捷入口；实例页 manageVersions 改为进设置页', () => {
  assert.match(html, /<div class="ask" id="versionManageDialog" hidden>/, '旧弹窗 DOM 仍在')
  assert.match(html, /id="launchManageVersions"[^>]*title="管理版本"/, '启动项编辑框里的快捷按钮还在')
  assert.match(versionManagerJs, /manageVersionsEl\.onclick = openVersionManager/, '启动项编辑框仍就地打开旧弹窗')
  assert.match(environmentsJs, /el\.manageVersions\.onclick = async \(\) => \{[\s\S]{0,400}closeLaunchPlugins[\s\S]{0,200}showPane\('versions'\)/, '实例页切到版本页前先关闭弹窗')
  assert.doesNotMatch(environmentsJs, /el\.manageVersions\.onclick = \(\) => openVersionManager\(\)/, '实例页不再弹旧版本弹窗')
})

test('实例详情在弹窗中打开时，点击管理版本会先关弹窗再切到版本页', async () => {
  const match = environmentsJs.match(/el\.manageVersions\.onclick = ([\s\S]*?)\n  el\.checkCompatibility\.onclick/)
  assert.ok(match, '应能提取 el.manageVersions.onclick 处理函数')
  const buildHandler = ({ dialogHidden, closeCloses = true }) => {
    const events = []
    const dialog = { hidden: dialogHidden }
    const sandbox = {
      byId: (id) => (id === 'launchPluginsDialog' ? dialog : null),
      globalThis: {
        closeLaunchPlugins: async () => {
          events.push('close')
          if (closeCloses) dialog.hidden = true
        },
      },
      showPane: (name) => { events.push(`show:${name}`) },
    }
    const handler = vm.runInNewContext(`(${match[1].trim()})`, sandbox)
    return { handler, events, dialog }
  }

  // 场景 1：弹窗打开时，先关闭弹窗再切版本页
  const opened = buildHandler({ dialogHidden: false, closeCloses: true })
  await opened.handler()
  assert.deepEqual(opened.events, ['close', 'show:versions'])
  assert.equal(opened.dialog.hidden, true)

  // 场景 2：弹窗因忙碌未能关闭时，不在背后偷偷切页
  const blocked = buildHandler({ dialogHidden: false, closeCloses: false })
  await blocked.handler()
  assert.deepEqual(blocked.events, ['close'])

  // 场景 3：未在弹窗中（直接位于实例页）时，直接切版本页
  const inline = buildHandler({ dialogHidden: true })
  await inline.handler()
  assert.deepEqual(inline.events, ['show:versions'])
})

test('版本页与共享动作对接：只重画自己、注释说明单一事实来源', () => {
  assert.match(html, /globalThis\.versionsPage\?\.onState\?\.\(data\)/, 'applyState 通知版本页')
  assert.match(html, /globalThis\.versionsPage\?\.onProgress\?\.\(\)/, 'progress 事件通知版本页')
  assert.doesNotMatch(html, /versionsPage\?\.onLogLines/, '版本页不再接收安装日志')
  assert.match(html, /\(\) => globalThis\.versionsPage\?\.repaint\?\.\(\)/, '切换语言时重画版本页')
  assert.match(html, /#versionInstallSelect, #versionsInstallSelect,/, '新页下拉也套用同款自绘 select')
  for (const name of ['checkVersions', 'manualInstallVersion', 'optimizeVersion', 'describeVersionCheck', 'resetVersionCheck']) {
    assert.match(versionManagerJs, new RegExp(`\\n    ${name},`), `version-manager.js 导出 ${name} 给版本页复用`)
  }
  assert.match(pageJs, /globalThis\.manualInstallVersion\(/, '安装复用 version-manager.js')
  assert.match(pageJs, /globalThis\.optimizeVersion\(/, '优化复用 version-manager.js')
  assert.match(pageJs, /globalThis\.uninstallVersion\(/, '卸载复用 version-manager.js')
  assert.match(pageJs, /globalThis\.shareVersion\(/, '转为共享存储复用 version-manager.js')
  assert.match(versionManagerJs, /'\/api\/versions\/share'/, '共享存储转换走独立接口')
  assert.match(versionManagerJs, /\n    shareVersion,/, 'version-manager.js 导出 shareVersion 给版本页复用')
  assert.match(pageJs, /globalThis\.checkVersions\(\{ force, quiet \}\)/, '检测更新复用 version-manager.js')
  assert.match(pageJs, /GET \/api\/versions\/overview|'\/api\/versions\/overview'/)
  assert.match(pageJs, /'\/api\/versions\/cleanup'/)
  assert.match(pageJs, /'\/api\/settings'/)
})

test('新页文案：静态 i18n 标记与新增 t() 键在 EN 词典里都有英文', () => {
  const keys = new Set()
  const attrRe = /data-(?:i18n|placeholder-i18n|i18n-title|i18n-aria-label)="([^"]+)"/g
  for (const m of pane.matchAll(attrRe)) keys.add(m[1])
  const missing = [...keys].filter((key) => typeof dict[key] !== 'string' || !dict[key].trim())
  assert.deepEqual(missing, [], `版本页静态翻译标记缺英文：${missing.join(', ')}`)
  for (const key of [
    '安装新版本后自动清理旧版本', '保留最近几个版本', '清理未使用版本', '更新到最新',
    '已安装版本占用', '可回收空间', '系统安装', '启动器管理', '损坏', '仅回退保留',
    '安装方式', '安装新版本时的安装方式', '默认使用 pnpm 共享存储省空间；失败时自动回退 npm。选择仅 pnpm 则失败直接报错。',
    'pnpm（默认）', '仅 pnpm', 'npm',
    '总占用', '去重后实际占用',
    '已清理 {n} 个版本，释放 {size}',
    '不统计', '正在计算…', '计算失败', '卸载…',
  ]) {
    assert.equal(typeof dict[key], 'string', `缺英文：${key}`)
    assert.ok(dict[key].trim().length > 0)
  }
  for (const key of ['优化依赖失败：{message}', '卸载失败：{message}', '操作失败：{message}', '依赖优化完成', '已保存', '正在保存…', '逻辑合计 {size}', '去重节省 {size}']) {
    assert.equal(typeof dict[key], 'string', `运行时动态 key 也要有英文：${key}`)
  }
  for (const key of ['查看日志', '查看安装日志', '本次打开页面后还没有安装日志。', '刷新空间', '刷新空间失败：{message}', '搜索版本号', '没有匹配的版本', '尚未检测更新', '共享存储已节省', '逻辑合计 {logical} · 共享存储 {store}（已省 {saved}）', '已省 {size}', '概览', '可安全清理', '可安全清理 0 个', '可安全清理 {count} 个 · 约 {size}', '逻辑合计 {logical} · 共享存储 {store}（去重节省 {saved}）', '共享存储 {size}', '全部转为共享存储', '已转为共享存储', '将 {n} 个版本重新安装到 pnpm 共享存储（需联网）', 'pnpm 共享存储（默认，失败回退 npm）', '仅 pnpm 共享存储（失败不回退）', '共享存储']) {
    assert.equal(dict[key], undefined, `已移除控件/搜索的文案不应再留在 EN 词典：${key}`)
  }
  // i18n-integrity 只扫含汉字的 t('…')；这条回归靠全角标点+占位符的 key 会漏（'（' 不是汉字），版本页自己再扫一遍
  const literalRe = /(?:^|[^\w$.])t\(\s*('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")/gm
  const templateKeys = new Map()
  for (const m of pageJs.matchAll(literalRe)) {
    const lit = m[1]
    let key
    try { key = lit.startsWith('"') ? JSON.parse(lit) : vm.runInNewContext(`(${lit})`, {}) } catch { continue }
    if (typeof key === 'string' && (/\{|\}|（|）|：|「|」|…/.test(key) || /[\u4e00-\u9fff]/.test(key))) templateKeys.set(key, true)
  }
  const missingTemplates = [...templateKeys.keys()].filter((key) => typeof dict[key] !== 'string' || !dict[key].trim())
  assert.deepEqual(missingTemplates, [], `versions-page.js 的 t() 模板/全角标点 key 缺英文：\n${missingTemplates.join('\n')}`)
  assert.equal(dict['{version}（{error}）'], '{version} ({error})', '全角括号占位符模板必须有英文')
  for (const key of ['共享 {size}', '独占 {size}', '（已安装）', '回收共享存储', '共享存储版本无需优化依赖', '清理说明', '转为共享存储', '重新安装依赖到 pnpm 共享存储（需联网，多个版本会复用同一份文件）', '去重节省', '相对各版本各自独立安装的逻辑大小，按去重后实际物理占用计算；没有跨版本共享或 store 开销更大时为 0 B']) {
    assert.equal(typeof dict[key], 'string', `M2 文案缺英文：${key}`)
  }
})

test('版本页样式：窄屏、减少动效与主要状态类都在', () => {
  assert.match(css, /#pane-versions \.versions-page/)
  assert.doesNotMatch(css, /\.versions-search/, '搜索框样式已移除')
  assert.doesNotMatch(css, /\.versions-toolbar/, '页头检测更新工具行样式已移除')
  assert.doesNotMatch(css, /\.versions-cleanup-open-row/, '清理按钮独立行样式已移除')
  assert.match(css, /\.versions-tabs\[data-active="settings"\]::after \{ transform: translateX\(100%\); \}/, '设置 tab 下划线跟到第二个')
  assert.match(css, /\.versions-install-row \.ui-select \.select-trigger \{[^}]*height: 38px;[^}]*min-height: 38px;[^}]*border-radius: 10px;/, '安装行下拉触发器与按钮同高同圆角')
  assert.match(css, /\.versions-install-row \.versions-install-btn,[\s\S]{0,500}box-sizing: border-box;[\s\S]{0,260}min-width: 108px; height: 38px; padding: 0 14px;/, '安装与检测更新按钮统一尺寸 / 内边距 / 边框盒')
  assert.match(css, /\.version-manage-install-row \.ui-select \.select-trigger \{[^}]*height: 36px;[^}]*border-radius: 9px;/, '旧版本管理弹窗安装行下拉也与安装按钮同高')
  assert.match(css, /\.version-manage-install-row \.primary \{[^}]*box-sizing: border-box;[^}]*height: 36px;/, '旧版本管理弹窗安装按钮同用边框盒')
  assert.match(css, /@media \(max-width: 620px\)[\s\S]*?\.versions-install-row \.versions-install-btn,[\s\S]{0,120}\.versions-install-row \.versions-check-btn \{ flex: 1 1 0; min-width: 0; \}/, '窄屏下两个按钮等宽对齐')
  assert.doesNotMatch(css, /\.versions-update-hint/, '状态提示文本区域样式已移除')
  assert.match(css, /\.versions-tab-panel\[hidden\] \{ display: none !important; \}/, '未激活 tab 面板隐藏')
  assert.match(css, /\.versions-cleanup-actions \{[^}]*display: flex;[^}]*\}/, '清理按钮同一行')
  assert.match(css, /\.versions-install-method-group \.ui-select \{[^}]*width: 160px/, '安装方式下拉短标签用回常规宽度且不截断')
  assert.match(css, /#versionsInstallMethodHint \{[^}]*font-size: 12px/, '安装方式保存提示样式与清理设置一致')
  assert.doesNotMatch(css, /\.versions-overview|\.versions-stats|\.versions-stat\b/, '顶部统计概览样式已移除')
  assert.match(css, /\.versions-row\.is-running/)
  assert.match(css, /\.versions-row\.is-uninstalling/)
  assert.match(css, /\.versions-row\.is-optimizing/)
  assert.match(css, /\.versions-cleanup-confirm\[hidden\]/)
  assert.match(css, /html\.reduce-motion \.versions-row\.is-uninstalling::after/)
  assert.doesNotMatch(css, /\.versions-badge\.is-shared/, '共享存储徽标样式已移除')
  assert.match(css, /\.versions-total-line \{[^}]*display: flex;[^}]*\}/, '总占用精简行样式')
  assert.match(css, /\.versions-total-value \{[^}]*font-weight: 650;/, '总占用数值突出显示')
  assert.doesNotMatch(css, /\.versions-row-meta/, '已安装版本卡片不再显示用途/保护元信息行')
  assert.doesNotMatch(css, /\.versions-row-(?:usage|protect|quota|label)\b/, '精简掉的元信息样式一并移除')
  assert.doesNotMatch(css, /\.versions-size-exclusive/, '独占字节收进 title，不再占一行')
  assert.match(css, /\.versions-notes-details {/, '清理说明 details 有样式')
  assert.doesNotMatch(css, /\.versions-share-all/, '全部转换按钮样式已移除')
  assert.match(css, /\.versions-size-text \{ white-space: nowrap; \}/, '容量文案保持单行紧凑')
  assert.doesNotMatch(css, /\.versions-refresh-btn/, '刷新空间按钮样式已移除')
  assert.doesNotMatch(css, /\.versions-install-log|#versionsInstallLogEmpty/, '安装日志样式已移除')
  assert.doesNotMatch(css, /\.versions-row-actions \.ghost\.icon-only/, '版本行日志图标按钮样式已移除')
  assert.match(css, /\.versions-store-prune\.is-pending:not\(:disabled\)/)
  assert.match(css, /\.versions-store-confirm\[hidden\]/)
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/)
  assert.match(css, /@media \(max-width: 620px\)[\s\S]*?\.versions-row \{ grid-template-columns: minmax\(0, 1fr\);/)
})

// ---------------------------------------------------------------------------
// 假 DOM 里的行为测试
// ---------------------------------------------------------------------------

function formatBytes(bytes) {
  const value = Number(bytes) || 0
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${Math.round(value / 1024)} KB`
  if (value < 1024 * 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB`
  return `${(value / (1024 * 1024 * 1024)).toFixed(2)} GB`
}
const translate = (text, vars = {}) => Object.entries(vars).reduce((out, [key, value]) => out.split(`{${key}}`).join(String(value)), text)
const escapeHtml = (text) => String(text).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]))
const compareVersion = (a, b) => {
  const parse = (v) => { const [core, pre = ''] = String(v).split('-'); return { core: core.split('.').map(Number), pre } }
  const left = parse(a), right = parse(b)
  for (let i = 0; i < 3; i += 1) {
    const x = left.core[i] || 0, y = right.core[i] || 0
    if (x !== y) return x < y ? -1 : 1
  }
  if (left.pre === right.pre) return 0
  if (!left.pre) return 1
  if (!right.pre) return -1
  return left.pre.localeCompare(right.pre, 'en', { numeric: true })
}
const MiB = 1024 * 1024
const flush = () => new Promise((resolve) => setImmediate(resolve))
// vm 里造出来的对象 / 数组带着另一个 realm 的原型，assert/strict 的 deepEqual 会因原型不同报错；比较前拍平成当前 realm 的纯数据。
const plain = (value) => JSON.parse(JSON.stringify(value))
// 本地时间中午：formatCheckedAt 走本地时区，用本地时刻构造才不受跑测试的机器时区影响。
const CHECKED_AT = new Date(2026, 11, 17, 12, 0, 0).toISOString()

function makeElement(id) {
  const attrs = {}
  const classes = new Set()
  return {
    id, hidden: false, disabled: false, value: '', checked: false, textContent: '', innerHTML: '', title: '',
    dataset: {}, style: {}, scrollHeight: 0, scrollTop: 0, clientHeight: 0, attrs,
    classList: {
      add: (...names) => names.forEach((name) => classes.add(name)),
      remove: (...names) => names.forEach((name) => classes.delete(name)),
      toggle(name, force) {
        const on = force === undefined ? !classes.has(name) : Boolean(force)
        if (on) classes.add(name); else classes.delete(name)
        return on
      },
      contains: (name) => classes.has(name),
    },
    setAttribute(name, value) { attrs[name] = String(value) },
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null },
    focus() { this.focused = true },
    blur() {},
    closest() { return null },
  }
}

function sampleOverview() {
  return {
    installed: [
      {
        version: '0.3.0-rc.4', managed: true, installKind: 'managed', sizeBytes: 645 * MiB, sizeState: 'fresh',
        usage: [
          { kind: 'instance', id: '0.3.0-rc.4@web', name: 'web', running: true },
          { kind: 'launch-preset', id: 'p1', name: '日常', running: false },
        ],
        protectReasons: [
          { code: 'running', label: '正在运行（实例「web」）', refId: '0.3.0-rc.4@web', name: 'web' },
          { code: 'launch-pinned', label: '被启动项「日常」钉住', refId: 'p1', name: '日常' },
        ],
        canUninstall: false, canOptimize: false, canCleanup: false, running: true,
      },
      {
        version: '0.3.0-rc.3', managed: true, installKind: 'managed', sizeBytes: 600 * MiB, sizeState: 'fresh',
        usage: [{ kind: 'rollback', id: 'p1', name: '日常' }],
        protectReasons: [{ code: 'launch-prev', label: '启动项「日常」上一次使用的版本（回退保留）', refId: 'p1', name: '日常' }],
        canUninstall: false, canOptimize: true, canCleanup: false, running: false,
      },
      {
        version: '0.3.0-rc.2', managed: true, installKind: 'managed', sizeBytes: 200 * MiB, sizeState: 'fresh',
        usage: [], protectReasons: [], canUninstall: true, canOptimize: true, canCleanup: true, running: false,
      },
      {
        version: '0.2.3', managed: false, installKind: 'system', sizeBytes: null, sizeState: 'fresh',
        usage: [{ kind: 'environment', id: 'e1', name: '工作' }],
        protectReasons: [{ code: 'environment', label: '被环境「工作」固定', refId: 'e1', name: '工作' }],
        canUninstall: false, canOptimize: false, canCleanup: false, running: false,
      },
    ],
    totalBytes: (645 + 600 + 200) * MiB,
    reclaimable: [{ version: '0.3.0-rc.2', sizeBytes: 200 * MiB }],
    reclaimableBytes: 200 * MiB,
    autoClean: { enabled: true, keep: 2 },
    operation: null,
  }
}

/** M2 fixture：2 个 pnpm 共享存储版本 + 1 个 npm 版本 + 1 个系统安装；去重口径 1500 MiB。 */
function sampleM2Overview(overrides = {}) {
  return {
    installed: [
      {
        version: '0.4.0-rc.2', managed: true, installKind: 'managed', installer: 'pnpm', shared: true,
        sizeBytes: 700 * MiB, sizeLogicalBytes: 700 * MiB, sizeExclusiveBytes: 0, sizeSharedBytes: 700 * MiB, sizeState: 'fresh',
        usage: [], protectReasons: [{ code: 'keep-quota', label: '保留名额（保留最近 2 个版本）' }],
        canUninstall: true, canOptimize: false, canCleanup: false, running: false,
      },
      {
        version: '0.4.0-rc.1', managed: true, installKind: 'managed', installer: 'pnpm', shared: true,
        sizeBytes: 650 * MiB, sizeLogicalBytes: 650 * MiB, sizeExclusiveBytes: 20 * MiB, sizeSharedBytes: 630 * MiB, sizeState: 'fresh',
        usage: [{ kind: 'instance', id: '0.4.0-rc.1@web', name: 'web', running: true }],
        protectReasons: [{ code: 'running', label: '正在运行（实例「web」）', refId: '0.4.0-rc.1@web', name: 'web' }],
        canUninstall: false, canOptimize: false, canCleanup: false, running: true,
      },
      {
        version: '0.3.0-rc.4', managed: true, installKind: 'managed', installer: 'npm', shared: false,
        sizeBytes: 600 * MiB, sizeLogicalBytes: 600 * MiB, sizeExclusiveBytes: 600 * MiB, sizeSharedBytes: 0, sizeState: 'fresh',
        usage: [], protectReasons: [], canUninstall: true, canOptimize: true, canCleanup: true, running: false,
      },
      {
        version: '0.2.3', managed: false, installKind: 'system', installer: '', shared: false,
        sizeBytes: null, sizeLogicalBytes: null, sizeExclusiveBytes: null, sizeSharedBytes: null, sizeState: 'fresh',
        usage: [], protectReasons: [], canUninstall: false, canOptimize: false, canCleanup: false, running: false,
      },
    ],
    totalBytes: (700 + 650 + 600) * MiB,
    dedupedTotalBytes: 1500 * MiB,
    storeBytes: 900 * MiB,
    sharedSavedBytes: (700 + 650 + 600 - 1500) * MiB,
    storePrunePending: false,
    reclaimable: [{ version: '0.3.0-rc.4', sizeBytes: 600 * MiB }],
    reclaimableBytes: 600 * MiB,
    autoClean: { enabled: true, keep: 2 },
    operation: null,
    ...overrides,
  }
}

function harness({ overview = sampleOverview(), routes = {} } = {}) {
  const elements = new Map()
  const observers = []
  const document = {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, makeElement(id))
      return elements.get(id)
    },
    activeElement: null,
    body: {},
  }
  const element = (id) => document.getElementById(id)
  const tabs = ['versions', 'settings'].map((key) => ({
    dataset: { versionsTab: key },
    attrs: {},
    focused: false,
    setAttribute(name, value) { this.attrs[name] = String(value) },
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null },
    focus() { this.focused = true },
  }))
  element('versionsTabs').querySelectorAll = (selector) => (selector === '[data-versions-tab]' ? tabs : [])
  const calls = { get: [], getOptions: [], post: [], check: [], install: [], optimize: [], share: [], uninstall: [], panes: [], editors: [], envDetails: [], progress: [], syncSelect: [] }
  const timers = [], intervals = new Map()
  let intervalSeq = 0
  let currentOverview = overview
  const context = {
    console,
    document,
    t: translate,
    escapeHtml,
    formatBytes,
    compareVersion,
    versionNames: (list) => (Array.isArray(list) ? list.map((item) => (typeof item === 'string' ? item.trim() : String(item?.version || '').trim())).filter(Boolean) : []),
    paintProgress(...args) { calls.progress.push(args) },
    progressHint: (prefix) => `${prefix}…`,
    syncUiSelect(select) { calls.syncSelect.push(select.id) },
    currentPane: 'versions',
    lang: 'zh',
    state: { installing: null, installed: [], versions: [], instances: [], running: null },
    action: '',
    __versionActionTarget: '',
    remote: {
      latest: '0.3.0-rc.5',
      versions: ['0.3.0-rc.5', '0.3.0-rc.4', '0.3.0-rc.3', '0.3.0-rc.2', '0.2.3', '0.3.0-rc.1'],
      tags: {},
    },
    installProgress: null,
    versionCheck: { busy: false, message: '', error: '', checkedAt: '', update: false, updateLatest: '', latest: '', current: '', channel: '' },
    getJson: async (url, options) => {
      calls.get.push(url)
      calls.getOptions.push(options)
      if (routes.getJson) {
        const custom = await routes.getJson(url)
        if (custom !== undefined) return custom
      }
      if (url === '/api/versions/overview') return JSON.parse(JSON.stringify(currentOverview))
      if (url === '/api/versions/sizes') return { versions: {}, total: 0 }
      throw new Error(`unexpected GET ${url}`)
    },
    post: async (url, body) => {
      calls.post.push({ url, body })
      if (routes.post) return routes.post(url, body)
      if (url === '/api/versions/cleanup') return { ok: true, removed: [], failed: [], freedBytes: 0 }
      if (url === '/api/settings') return {
        autoCleanVersions: body.autoCleanVersions !== false,
        keepVersions: body.keepVersions ?? 2,
        versionInstallMethod: body.versionInstallMethod ?? 'pnpm',
      }
      throw new Error(`unexpected POST ${url}`)
    },
    checkVersions: async (options) => {
      calls.check.push(options)
      if (routes.checkVersions) return routes.checkVersions(options)
      // 默认模拟「已是最新」：把结构化字段写回全局 versionCheck，页面据此画更新提示
      context.versionCheck = {
        busy: false, message: '', error: '', checkedAt: CHECKED_AT, update: false,
        updateLatest: '0.3.0-rc.5', latest: '0.3.0-rc.5', current: '0.3.0-rc.4', channel: 'latest',
      }
    },
    manualInstallVersion: async (version, options) => {
      calls.install.push({ version, options })
      if (routes.manualInstallVersion) return routes.manualInstallVersion(version, options, context)
      options?.onStart?.()
      return true
    },
    optimizeVersion: async (version, options) => {
      calls.optimize.push({ version, options })
      if (routes.optimizeVersion) return routes.optimizeVersion(version, options, context)
      options?.onStart?.()
      return true
    },
    shareVersion: async (version, options) => {
      calls.share.push({ version, options })
      if (routes.shareVersion) return routes.shareVersion(version, options, context)
      options?.onStart?.()
      return true
    },
    uninstallVersion: async (version, options) => {
      calls.uninstall.push({ version, options })
      if (routes.uninstallVersion) return routes.uninstallVersion(version, options, context)
      options?.onStart?.()
      return true
    },
    showPane: async (name) => { calls.panes.push(name) },
    launchEntries: () => [{ id: 'p1', name: '日常' }],
    openLaunchEditor: (entry) => { calls.editors.push(entry) },
    openEnvironmentDetail: async (id) => { calls.envDetails.push(id) },
    setTimeout: (fn) => { timers.push(fn); return timers.length },
    clearTimeout: () => {},
    setInterval: (fn) => { const id = ++intervalSeq; intervals.set(id, fn); return id },
    clearInterval: (id) => { intervals.delete(id) },
    // versions-page.js 监听 .ask 弹窗收起（hidden 属性变化）来主动刷新 overview；假 DOM 只记录回调供测试手动触发
    MutationObserver: class {
      constructor(callback) { this.callback = callback; this.target = null; observers.push(this) }
      observe(target, options) { this.target = target; this.options = options }
      disconnect() {}
    },
  }
  vm.createContext(context)
  vm.runInContext(pageJs, context)
  return {
    context, element, tabs, calls, timers, intervals, observers,
    get versionsPage() { return context.versionsPage },
    setOverview(next) { currentOverview = next },
    async flush() { await flush() },
    async runTimers() {
      while (timers.length) timers.shift()()
      await flush()
    },
  }
}

// ---------------------------------------------------------------------------
// 纯模型 / 渲染 helper
// ---------------------------------------------------------------------------

test('normalizeOverview：缺字段安全回落，但不替服务端放宽 canUninstall / canCleanup', () => {
  const { versionsPage } = harness()
  const helpers = versionsPage.helpers
  const empty = helpers.normalizeOverview(null)
  assert.deepEqual(plain(empty.installed), [])
  assert.equal(empty.totalBytes, null)
  assert.deepEqual(plain(empty.reclaimable), [])
  assert.deepEqual(plain(empty.autoClean), { enabled: true, keep: 2 })
  assert.equal(empty.operation, null)
  assert.equal(empty.dedupedTotalBytes, null, 'M1 旧数据没有去重口径，不能补成 0')
  assert.equal(empty.storeBytes, null)
  assert.equal(empty.sharedSavedBytes, null)
  assert.equal(empty.storePrunePending, false)
  assert.equal(empty.versionInstallMethod, 'pnpm', '缺失安装方式默认 pnpm 共享存储')
  assert.equal(helpers.normalizeInstallMethod('pnpm-only'), 'pnpm-only')
  assert.equal(helpers.normalizeInstallMethod('npm'), 'npm')
  assert.equal(helpers.normalizeInstallMethod('auto'), 'pnpm', '草稿值 auto 归一为默认 pnpm')
  assert.equal(helpers.normalizeInstallMethod('bad'), 'pnpm', '脏值回落默认 pnpm')

  const normalized = helpers.normalizeOverview({
    installed: [{ version: '1.0.0', canUninstall: 'yes', sizeState: 'calculating' }, { version: '', canUninstall: true }, null],
    totalBytes: '12', reclaimable: [{ version: '1.0.0', sizeBytes: 'bad' }], reclaimableBytes: null,
    autoClean: { enabled: false, keep: 99 }, operation: { kind: 'install', version: '1.0.0', done: '3', total: 10 },
  })
  assert.equal(normalized.installed.length, 1, '没版本号的条目丢掉')
  assert.equal(normalized.installed[0].canUninstall, false, '只有布尔 true 才算允许卸载')
  assert.equal(normalized.installed[0].canCleanup, false)
  assert.equal(normalized.installed[0].sizeBytes, null)
  assert.equal(normalized.installed[0].managed, true)
  assert.equal(normalized.totalBytes, 12)
  assert.deepEqual(plain(normalized.reclaimable), [{ version: '1.0.0', sizeBytes: 0 }])
  assert.equal(normalized.reclaimableBytes, null)
  assert.deepEqual(plain(normalized.autoClean), { enabled: false, keep: 2 }, '保留个数越界回落 2')
  assert.deepEqual(plain(normalized.operation), { kind: 'install', version: '1.0.0', phase: '', done: 3, total: 10 })
  assert.equal(helpers.normalizeKeep(0), 2, '0 不合法（服务端 safeKeepVersions 只收 1–20），回落默认 2')
  assert.equal(helpers.normalizeKeep(1), 1)
  assert.equal(helpers.normalizeKeep(20), 20)
  assert.equal(helpers.normalizeKeep(21), 2)
  assert.equal(helpers.normalizeKeep(1.5), 2)
  assert.equal(helpers.normalizeOperation({}), null)
})

test('M2 normalizeOverview：去重口径与共享存储字段保留 null、旧 fixture 兼容', () => {
  const { versionsPage } = harness()
  const h = versionsPage.helpers
  const normalized = h.normalizeOverview({
    installed: [
      {
        version: '0.4.0-rc.1', managed: true, installKind: 'managed', installer: 'pnpm', shared: true,
        sizeBytes: 700, sizeState: 'fresh', sizeLogicalBytes: 700, sizeExclusiveBytes: 0, sizeSharedBytes: 700,
        usage: [], protectReasons: [], canUninstall: true, canOptimize: false, canCleanup: false, running: false,
      },
      { version: '0.3.0-rc.4', managed: true, installer: 'npm', shared: false, sizeBytes: 600, sizeState: 'fresh' },
      { version: '0.2.3', managed: false, installKind: 'system', installer: '', sizeBytes: null, sizeState: 'fresh' },
    ],
    totalBytes: 1300, dedupedTotalBytes: 900, storeBytes: 400, sharedSavedBytes: 200, storePrunePending: true,
    reclaimable: [], reclaimableBytes: 0, autoClean: { enabled: true, keep: 2 }, operation: null,
  })
  const [pnpmItem, npmItem, systemItem] = normalized.installed
  assert.equal(pnpmItem.installer, 'pnpm')
  assert.equal(pnpmItem.shared, true)
  assert.equal(pnpmItem.sizeLogicalBytes, 700)
  assert.equal(pnpmItem.sizeExclusiveBytes, 0, '独占 0 是有效数字，不能变成 null')
  assert.equal(pnpmItem.sizeSharedBytes, 700)
  assert.equal(npmItem.installer, 'npm')
  assert.equal(npmItem.shared, false)
  assert.equal(npmItem.sizeLogicalBytes, null)
  assert.equal(npmItem.sizeExclusiveBytes, null)
  assert.equal(npmItem.sizeSharedBytes, null)
  assert.equal(systemItem.installer, '')
  assert.equal(systemItem.shared, false)
  assert.equal(normalized.dedupedTotalBytes, 900)
  assert.equal(normalized.storeBytes, 400)
  assert.equal(normalized.sharedSavedBytes, 200)
  assert.equal(normalized.storePrunePending, true)

  // 显式 null 必须保留为 null（统计失败 ≠ 0）；只有 installer 时 shared 也能推出来
  const failed = h.normalizeOverview({
    installed: [{ version: '1.0.0', managed: true, installer: 'pnpm', sizeBytes: null, sizeState: 'error', sizeExclusiveBytes: 'bad' }],
    totalBytes: 0, dedupedTotalBytes: null, storeBytes: null, sharedSavedBytes: null, storePrunePending: 0,
  })
  assert.equal(failed.dedupedTotalBytes, null)
  assert.equal(failed.storeBytes, null)
  assert.equal(failed.sharedSavedBytes, null)
  assert.equal(failed.storePrunePending, false, '只有布尔 true 才算 pending')
  assert.equal(failed.installed[0].shared, true)
  assert.equal(failed.installed[0].sizeExclusiveBytes, null)
  // 旧 fixture（完全没这些键）保持默认，M1 行为不变
  const legacy = h.normalizeOverview(sampleOverview())
  assert.equal(legacy.dedupedTotalBytes, null)
  assert.equal(legacy.storeBytes, null)
  assert.equal(legacy.storePrunePending, false)
  assert.equal(legacy.installed.every((item) => item.shared === false && item.installer === ''), true)
  assert.equal(legacy.installed.every((item) => item.sizeLogicalBytes === null && item.sizeExclusiveBytes === null && item.sizeSharedBytes === null), true)
})

test('大小展示：计算中保留占位、系统安装不统计、失败不显示 0', () => {
  const { versionsPage } = harness()
  const h = versionsPage.helpers
  assert.equal(h.sizeTextFor({ managed: true, sizeBytes: 0, sizeState: 'fresh' }), '0 B')
  assert.equal(h.sizeTextFor({ managed: true, sizeBytes: 3 * MiB, sizeState: 'fresh' }), '3.0 MB')
  assert.equal(h.sizeTextFor({ managed: true, sizeBytes: null, sizeState: 'calculating' }), '正在计算…')
  assert.equal(h.sizeTextFor({ managed: false, sizeBytes: null, sizeState: 'fresh' }), '不统计')
  assert.equal(h.sizeTextFor({ managed: true, sizeBytes: null, sizeState: 'error' }), '计算失败')
  assert.equal(h.sizeTextFor({ managed: true, sizeBytes: null, sizeState: 'fresh' }), '—')
  assert.equal(h.totalTextFor(sampleOverview()), formatBytes((645 + 600 + 200) * MiB), '旧数据没有去重口径时回落总占用')
  assert.equal(h.totalTextFor(sampleM2Overview()), formatBytes(1500 * MiB), 'M2 显示去重后实际占用')
  assert.equal(h.totalTextFor(null), '—')
  assert.equal(h.totalTextFor({ installed: [{ managed: true, sizeState: 'calculating' }], dedupedTotalBytes: 1, totalBytes: 1 }), '正在计算…')
  assert.equal(h.totalTitleFor(sampleM2Overview()), `逻辑合计 ${formatBytes((700 + 650 + 600) * MiB)} · 去重节省 ${formatBytes(450 * MiB)}`, '悬停补充逻辑合计与去重节省')
  assert.equal(h.totalTitleFor(sampleOverview()), '', '旧数据没有去重口径不显示多余 title')
  assert.equal(h.totalBreakdownTextFor, undefined, '旧概览拆分说明不再单独暴露')
  assert.equal(h.reclaimableTextFor, undefined)
})

test('M2 共享/独占大小展示：共享存储显示共享+独占、npm 只显示独占，0 值照常显示', () => {
  const { versionsPage } = harness()
  const h = versionsPage.helpers
  const base = { version: '1.0.0', managed: true, sizeState: 'fresh', sizeBytes: 700 * MiB, sizeLogicalBytes: 700 * MiB }
  assert.equal(h.exclusiveTextFor({ ...base, sizeExclusiveBytes: 0 }), '独占 0 B', '独占 0 也要显示')
  assert.equal(h.exclusiveTextFor({ ...base, sizeExclusiveBytes: 123 * MiB }), `独占 ${formatBytes(123 * MiB)}`)
  assert.equal(h.exclusiveTextFor({ ...base, sizeExclusiveBytes: null }), '', 'null 不显示')
  assert.equal(h.exclusiveTextFor({ ...base, managed: false, sizeExclusiveBytes: 5 }), '', '系统安装不显示')
  assert.equal(h.exclusiveTextFor({ ...base, sizeState: 'calculating', sizeExclusiveBytes: 5 }), '', '计算中不显示')
  assert.equal(h.sharedTextFor({ ...base, sizeSharedBytes: 0 }), '共享 0 B', '共享 0 也要显示')
  assert.equal(h.sharedTextFor({ ...base, sizeSharedBytes: null }), '', '共享字节 null 不显示')
  const shared = { ...base, installer: 'pnpm', shared: true, sizeSharedBytes: 646 * MiB, sizeExclusiveBytes: 10 * MiB }
  assert.equal(h.sizeDisplayTextFor(shared), `共享 ${formatBytes(646 * MiB)} · 独占 ${formatBytes(10 * MiB)}`, '共享存储行显示共享与独占两个口径')
  assert.equal(h.sizeDisplayTextFor({ ...base, installer: 'pnpm', shared: true, sizeSharedBytes: 700 * MiB, sizeExclusiveBytes: 0 }), '共享 700.0 MB · 独占 0 B', '独占 0 照常显示')
  assert.equal(h.sizeDisplayTextFor({ ...base, installer: 'npm', shared: false, sizeExclusiveBytes: 300 * MiB }), `独占 ${formatBytes(300 * MiB)}`, 'npm 版本只显示独占，不标共享')
  assert.equal(h.sizeDisplayTextFor({ ...base, installer: 'npm', shared: false, sizeExclusiveBytes: null }), `独占 ${formatBytes(700 * MiB)}`, '旧 npm 数据缺独占明细时回退 sizeBytes')
  assert.equal(h.sizeDisplayTextFor({ ...base, installer: 'pnpm', shared: true, sizeSharedBytes: null, sizeExclusiveBytes: null }), formatBytes(700 * MiB), '旧共享数据没有明细时回退逻辑大小')
  assert.equal(h.sizeDisplayTextFor({ managed: false, sizeState: 'fresh' }), '不统计')
  assert.equal(h.sizeDisplayTextFor({ ...base, sizeState: 'calculating' }), '正在计算…')
  assert.equal(h.sizeDisplayTextFor({ ...base, sizeState: 'error' }), '计算失败')
  assert.equal(
    h.sizeTitleFor({ ...base, sizeExclusiveBytes: 100 * MiB, sizeSharedBytes: 600 * MiB }),
    `逻辑大小 ${formatBytes(700 * MiB)} · 独占 ${formatBytes(100 * MiB)} · 共享 ${formatBytes(600 * MiB)}`,
  )
  assert.equal(h.sizeTitleFor({ version: '1.0.0', managed: true, sizeState: 'fresh', sizeBytes: 700 * MiB }), '', '旧数据没有明细时没有 title')
  assert.equal(h.isSharedVersion({ installer: 'pnpm', shared: true }), true)
  assert.equal(h.isSharedVersion({ installer: 'pnpm' }), true, '只有 installer 也能认')
  assert.equal(h.isSharedVersion({ shared: true }), true)
  assert.equal(h.isSharedVersion({ installer: 'npm', shared: false }), false)
  assert.equal(h.isSharedVersion({ installer: '' }), false)
})

test('安装下拉候选 = 远程列表与已装并集且从新到旧（已装保留给页面标「已安装」）', () => {
  const { versionsPage } = harness()
  const h = versionsPage.helpers
  const overview = sampleOverview()
  const remote = { latest: '0.3.0-rc.5', versions: ['0.3.0-rc.4', '0.3.0-rc.3', '0.3.0-rc.2', '0.2.3', '0.3.0-rc.1', '0.3.0-rc.5', '0.4.0-alpha.1'] }
  const available = h.availableVersions(overview, remote)
  assert.deepEqual(plain(available), ['0.4.0-alpha.1', '0.3.0-rc.5', '0.3.0-rc.4', '0.3.0-rc.3', '0.3.0-rc.2', '0.3.0-rc.1', '0.2.3'], '已装版本保留在候选里，去重后从新到旧')
  assert.equal(h.filterVersions, undefined, '搜索过滤逻辑已移除')
  assert.deepEqual(plain(h.availableVersions(overview, {})), ['0.3.0-rc.4', '0.3.0-rc.3', '0.3.0-rc.2', '0.2.3'], '远程为空时仍列出已装版本')
  assert.deepEqual(plain(h.sortedInstalled(overview).map((item) => item.version)), ['0.3.0-rc.4', '0.3.0-rc.3', '0.3.0-rc.2', '0.2.3'])
})

test('清理候选只取 reclaimable（服务端 canCleanup 的结果），去重、从新到旧', () => {
  const { versionsPage } = harness()
  const h = versionsPage.helpers
  const candidates = h.cleanupCandidates({
    reclaimable: [
      { version: '0.3.0-rc.1', sizeBytes: 100 * MiB },
      { version: '0.3.0-rc.2', sizeBytes: 200 * MiB },
      { version: '0.3.0-rc.1', sizeBytes: 100 * MiB },
      { version: '', sizeBytes: 3 },
    ],
  })
  assert.deepEqual(plain(candidates), [
    { version: '0.3.0-rc.2', sizeBytes: 200 * MiB },
    { version: '0.3.0-rc.1', sizeBytes: 100 * MiB },
  ])
  assert.deepEqual(plain(h.cleanupCandidates(null)), [])
  assert.deepEqual(plain(h.cleanupCandidates({ reclaimable: [{ version: 'x', sizeBytes: null }] })), [{ version: 'x', sizeBytes: 0 }])
})

test('保留原因按 code 翻成中/英文并带上引用对象名字；未知 code 回落到服务端 label', () => {
  const { versionsPage } = harness()
  const h = versionsPage.helpers
  // running 优先用服务端 label（starting/stopping 时是「正在启动/正在停止」，不能固定写「正在运行」）
  assert.equal(h.reasonText({ code: 'running', label: '正在启动（实例「web」）', name: 'web' }), '正在启动（实例「web」）')
  assert.equal(h.reasonText({ code: 'running', label: '正在停止（实例「web」）', name: 'web' }), '正在停止（实例「web」）')
  assert.equal(h.reasonText({ code: 'running', label: '正在运行（实例「web」）', name: 'web' }), '正在运行（实例「web」）')
  assert.equal(h.reasonText({ code: 'running' }), '正在运行')
  assert.equal(h.reasonText({ code: 'launch-pinned', name: '日常' }), '被启动项「日常」钉住')
  assert.equal(h.reasonText({ code: 'launch-used', name: '日常' }), '启动项「日常」最近使用的版本（回退保留）')
  assert.equal(h.reasonText({ code: 'launch-prev', name: '日常' }), '启动项「日常」上一次使用的版本（回退保留）')
  assert.equal(h.reasonText({ code: 'environment', name: '工作' }), '被实例「工作」固定使用')
  assert.equal(h.reasonText({ code: 'keep-quota', label: '保留名额（保留最近 2 个版本）' }), '在保留名额内（清理时保留）')
  assert.equal(h.reasonText({ code: 'new-code', label: '服务端新原因' }), '服务端新原因')
  assert.equal(h.reasonText({}), '受版本保留规则保护')
})

test('running 原因英文翻译跟随服务端 label 的状态词（starting / stopping / running）', () => {
  const h = harness()
  h.context.lang = 'en'
  // 单测的 t 桩不做词典查表；这里换成读真实 EN 词典的翻译函数，验证英文模板真的能翻出来
  h.context.t = (text, vars = {}) => Object.entries(vars).reduce((out, [key, value]) => out.split(`{${key}}`).join(String(value)), typeof dict[text] === 'string' ? dict[text] : text)
  const helpers = h.versionsPage.helpers
  assert.equal(helpers.reasonText({ code: 'running', label: '正在启动（实例「web」）', name: 'web' }), 'Starting (instance “web”)')
  assert.equal(helpers.reasonText({ code: 'running', label: '正在停止（实例「web」）', name: 'web' }), 'Stopping (instance “web”)')
  assert.equal(helpers.reasonText({ code: 'running', label: '正在运行（实例「web」）', name: 'web' }), 'Running (instance “web”)')
  assert.equal(helpers.reasonText({ code: 'running', label: 'Starting (instance “web”)', name: 'web' }), 'Starting (instance “web”)', '服务端若直接给英文也能认')
  assert.equal(helpers.reasonText({ code: 'running', status: 'stopping', name: 'web' }), 'Stopping (instance “web”)', '没有 label 时看 status')
  assert.equal(helpers.reasonText({ code: 'running' }), 'Running')
})

test('版本形态 / 仅回退保留判定：系统安装、损坏（前瞻容错）与锁定原因', () => {
  const { versionsPage } = harness()
  const h = versionsPage.helpers
  const overview = sampleOverview()
  const [rc4, rc3, rc2, system] = overview.installed
  assert.equal(h.versionKind(rc4), 'managed')
  assert.equal(h.versionKind(system), 'system')
  assert.equal(h.versionKind({ managed: true, installKind: 'broken' }), 'broken', '后端以后给 broken 标识也能显示')
  assert.equal(h.versionKind({ managed: true, installKind: 'missing-entry' }), 'broken')
  assert.equal(h.isRollbackOnly(rc3), true)
  assert.equal(h.isRollbackOnly(rc4), false, '还有运行中/钉住原因的不算仅回退保留')
  assert.equal(h.isRollbackOnly(rc2), false)
  assert.equal(h.isRollbackOnly({ protectReasons: [{ code: 'keep-quota' }], canCleanup: false }), false)
  assert.deepEqual(plain(h.blockingReasons({ protectReasons: [{ code: 'keep-quota' }, { code: 'running' }] }).map((r) => r.code)), ['running'], '保留名额不阻止显式卸载')
})

test('renderInstalledRow：徽标、大小、按钮禁用原因与行内加载态正确，卡片不再显示用途/保护元信息行', () => {
  const { versionsPage } = harness()
  const h = versionsPage.helpers
  const overview = sampleOverview()
  const [rc4, rc3, rc2, system] = overview.installed
  const rc4Html = h.renderInstalledRow(rc4, { latest: true, busy: false })
  assert.match(rc4Html, /class="versions-row is-running"/)
  assert.match(rc4Html, />最新</)
  assert.match(rc4Html, />运行中</)
  assert.doesNotMatch(rc4Html, />启动器管理</, '默认的启动器管理标签已精简掉')
  assert.match(rc4Html, /versions-size-text">独占 645\.0 MB<\/span>/, 'npm 版本行显示独占大小，不标共享')
  assert.doesNotMatch(rc4Html, /未被使用|在用于：|versions-row-meta|versions-row-usage|versions-row-protect|versions-row-quota|versions-row-label|data-version-target/, '用途/保护/保留说明三行已从卡片移除')
  assert.doesNotMatch(rc4Html, /data-log-version|versions-log|lucide-file-text|查看日志/, '行内日志按钮已移除')
  assert.match(rc4Html, /data-remove-version="0\.3\.0-rc\.4"[^>]*disabled>/)
  assert.match(rc4Html, /data-optimize-version="0\.3\.0-rc\.4"[^>]*disabled>/)
  assert.match(rc4Html, /data-optimize-version="0\.3\.0-rc\.4"[^>]*title="正在运行，暂不能优化依赖"[^>]*disabled>/, '优化禁用提示写明运行中')
  assert.match(rc4Html, /data-remove-version="0\.3\.0-rc\.4"[^>]*title="不可卸载：正在运行（实例「web」）；被启动项「日常」钉住"[^>]*disabled>/, '卸载禁用提示带具体保护原因')

  const rc3Html = h.renderInstalledRow(rc3, {})
  assert.doesNotMatch(rc3Html, />仅回退保留</, '不再显示额外回退标签')
  assert.doesNotMatch(rc3Html, /versions-row-meta|versions-row-label/, '保留原因不直接显示在卡片正文')
  assert.doesNotMatch(rc3Html, />启动项「日常」上一次使用的版本/, '保留原因不在正文文本里出现')
  assert.match(rc3Html, /data-remove-version="0\.3\.0-rc\.3"[^>]*title="不可卸载：启动项「日常」上一次使用的版本（回退保留）"[^>]*disabled>/, '保留原因只在禁用按钮 title 中提供')
  assert.doesNotMatch(rc3Html, /data-optimize-version="0\.3\.0-rc\.3"[^>]*disabled>/, '被回退保留不等于不能优化依赖（服务端 canOptimize=true 就可用）')

  const rc2Html = h.renderInstalledRow(rc2, {})
  assert.doesNotMatch(rc2Html, /未被使用|在用于：|versions-row-meta/)
  assert.doesNotMatch(rc2Html, /data-optimize-version="0\.3\.0-rc\.2"[^>]*disabled>/)

  const systemHtml = h.renderInstalledRow(system, {})
  assert.match(systemHtml, />系统安装</)
  assert.match(systemHtml, />不统计</)
  assert.doesNotMatch(systemHtml, /data-optimize-version="0\.2\.3"/, '系统安装不显示不可用的优化按钮')
  assert.doesNotMatch(systemHtml, /data-version-target|versions-row-meta|versions-row-label/)
  assert.doesNotMatch(systemHtml, />被实例「工作」固定使用</, '保护原因不在正文文本里出现')
  assert.match(systemHtml, /data-remove-version="0\.2\.3"[^>]*title="不可卸载：被实例「工作」固定使用"[^>]*disabled>/)

  const removing = h.renderInstalledRow(rc2, { busy: true, actionKind: 'uninstall', actionVersion: '0.3.0-rc.2' })
  assert.match(removing, /class="versions-row is-uninstalling"/)
  assert.match(removing, /aria-busy="true"/)
  assert.match(removing, />正在卸载…</)
  assert.match(removing, /versions-remove loading"[^>]*data-remove-version="0\.3\.0-rc\.2"[^>]*aria-busy="true"[^>]*disabled>/)
  assert.match(h.renderInstalledRow(rc2, { busy: false, actionKind: 'optimize', actionVersion: '0.3.0-rc.2' }), /is-optimizing/)
  assert.match(h.renderInstalledRow(rc2, { rowError: { version: '0.3.0-rc.2', prefixKey: '优化依赖失败：{message}', message: '离线缓存缺失' } }), /role="alert">优化依赖失败：离线缓存缺失</)
  assert.match(h.renderInstalledRow(rc2, { rowNotice: { version: '0.3.0-rc.2', key: '依赖优化完成' } }), /role="status">依赖优化完成</)
  assert.doesNotMatch(h.renderInstalledRow(rc2, { rowNotice: { version: 'other', key: '依赖优化完成' } }), /依赖优化完成/, '行内提示只画在自己的版本行')
})

test('cleanupResultText：成功 / 部分失败 / 全部失败 / 空结果都有话说', () => {
  const { versionsPage } = harness()
  const h = versionsPage.helpers
  assert.equal(h.cleanupResultText({ removed: [{ version: 'a', bytes: 2 * MiB }], failed: [], freedBytes: 2 * MiB }), '已清理 1 个版本，释放 2.0 MB')
  assert.equal(h.cleanupResultText({ removed: [], failed: [], freedBytes: 0 }), '没有需要清理的版本')
  const partial = h.cleanupResultText({ removed: [{ version: 'a', bytes: 1 }], failed: [{ version: 'b', error: '文件被占用' }], freedBytes: 1 })
  assert.match(partial, /^已清理 1 个版本，释放 1 B/)
  assert.match(partial, /1 个版本清理失败：b（文件被占用）/)
  assert.equal(h.cleanupResultText({ removed: [], failed: [{ version: 'b', error: '' }], freedBytes: 0 }), '1 个版本清理失败：b（未知错误）')
  assert.equal(h.formatCheckedAt('not-a-date'), '')
})

test('M2 cleanupResultText：追加共享存储释放量 / 未回收原因，store-missing 不算失败', () => {
  const { versionsPage } = harness()
  const h = versionsPage.helpers
  const base = { removed: [{ version: 'a', bytes: 200 * MiB }], failed: [], freedBytes: 200 * MiB }
  // 版本逻辑字节与 store 释放量分开写，不混成一个数
  const pruned = h.cleanupResultText({ ...base, storePruned: true, storeFreedBytes: 3 * MiB, storePruneReason: '' })
  assert.equal(pruned, `已清理 1 个版本，释放 200.0 MB 共享存储已回收，释放 ${formatBytes(3 * MiB)}`)
  const prunedNoFreed = h.cleanupResultText({ ...base, storePruned: true, storeFreedBytes: 0, storePruneReason: '' })
  assert.match(prunedNoFreed, /共享存储已回收$/)
  assert.doesNotMatch(prunedNoFreed, /释放 0 B/, '0 释放量不写出来')
  const prunedUnknown = h.cleanupResultText({ ...base, storePruned: true, storeFreedBytes: null, storePruneReason: '' })
  assert.match(prunedUnknown, /共享存储已回收$/)
  const failedPrune = h.cleanupResultText({ ...base, storePruned: false, storeFreedBytes: 0, storePruneReason: 'pnpm-not-found' })
  assert.match(failedPrune, /共享存储未回收：找不到可用的内置 pnpm/)
  assert.doesNotMatch(failedPrune, /清理失败/, '版本已删掉、store 回收失败不能把清理整单说成失败')
  const errorReason = h.cleanupResultText({ ...base, storePruned: false, storeFreedBytes: null, storePruneReason: 'error: 磁盘忙' })
  assert.match(errorReason, /共享存储未回收：回收失败：磁盘忙/)
  const missing = h.cleanupResultText({ ...base, storePruned: false, storeFreedBytes: 0, storePruneReason: 'store-missing' })
  assert.match(missing, /没有需要回收的共享存储/)
  assert.doesNotMatch(missing, /失败/)
  // 旧后端响应（没有 store 字段）结果不变
  assert.equal(h.cleanupResultText(base), '已清理 1 个版本，释放 200.0 MB')
})

test('M2 共享存储回收文案：成功 / 软成功 store-missing / 跳过 / 失败原因', () => {
  const { versionsPage } = harness()
  const h = versionsPage.helpers
  assert.equal(h.storePruneResultText({ storePruned: true, storeFreedBytes: 128 * MiB, storePruneReason: '' }), '共享存储已回收，释放 128.0 MB')
  assert.equal(h.storePruneResultText({ storePruned: true, storeFreedBytes: 0, storePruneReason: '' }), '共享存储已回收')
  assert.equal(h.storePruneResultText({ storePruned: true, storeFreedBytes: null, storePruneReason: '' }), '共享存储已回收')
  assert.equal(h.storePruneResultText({ storePruned: false, storeFreedBytes: 0, storePruneReason: 'store-missing' }), '没有找到共享存储，无需回收')
  assert.equal(h.storePruneResultText({ storePruned: false, storeFreedBytes: 0, storePruneReason: 'pnpm-not-found' }), '共享存储未回收：找不到可用的内置 pnpm')
  assert.equal(h.storePruneResultText({ storePruned: false, storeFreedBytes: null, storePruneReason: 'error: 权限不足' }), '共享存储未回收：回收失败：权限不足')
  assert.equal(h.storePruneResultText({ storePruned: false, storeFreedBytes: 0, storePruneReason: '' }), '共享存储没有可回收的内容')
  assert.equal(h.storePruneResultText(null), '')
  assert.equal(h.storePruneReasonText('store-missing'), '还没有共享存储')
  assert.equal(h.storePruneReasonText('no-store-dir'), '没有共享存储目录')
  assert.equal(h.storePruneReasonText('pnpm-not-found'), '找不到可用的内置 pnpm')
  assert.equal(h.storePruneReasonText('skipped'), '回收被跳过')
  assert.equal(h.storePruneReasonText('error: 被锁'), '回收失败：被锁')
  assert.equal(h.storePruneReasonText('error: '), '回收失败：未知错误')
  assert.equal(h.storePruneReasonText(''), '')
  assert.equal(h.storePruneReasonText('some-new-reason'), 'some-new-reason', '不认识的 reason 原样带出，不丢信息')
})

test('M2 共享存储行：不再显示共享存储徽标，保留容量与逻辑大小 title，不显示不可用的优化按钮', () => {
  const { versionsPage } = harness({ overview: sampleM2Overview() })
  const h = versionsPage.helpers
  const [rc2, rc1, npm, system] = sampleM2Overview().installed
  const sharedHtml = h.renderInstalledRow(rc2, {})
  assert.doesNotMatch(sharedHtml, /is-shared|>共享存储<\/span>/, 'pnpm / shared 行不再显示共享存储徽标')
  assert.match(sharedHtml, /<span class="versions-size-text">共享 700\.0 MB · 独占 0 B<\/span>/, '共享存储行内显示共享与独占')
  assert.doesNotMatch(sharedHtml, /versions-size-exclusive/, '不再用旧独立列')
  assert.match(sharedHtml, /title="逻辑大小 700\.0 MB · 独占 0 B · 共享 700\.0 MB"/, '逻辑大小/明细保留在 title')
  assert.doesNotMatch(sharedHtml, /data-optimize-version|data-share-version/, 'pnpm 共享存储版本不显示依赖优化按钮')
  assert.doesNotMatch(sharedHtml, /data-remove-version="0\.4\.0-rc\.2"[^>]*disabled>/, '保留名额内仍可显式卸载')
  assert.doesNotMatch(sharedHtml, /versions-row-meta|versions-row-quota|versions-row-label|保留说明：|在保留名额内/, '保留说明不再显示在卡片上')
  assert.match(sharedHtml, /data-remove-version="0\.4\.0-rc\.2"[^>]*title="卸载版本"[^>]*>/, '保留名额内卸载按钮仍可用')

  const exclusivedHtml = h.renderInstalledRow(rc1, {})
  assert.doesNotMatch(exclusivedHtml, /versions-size-exclusive/)
  assert.match(exclusivedHtml, /<span class="versions-size-text">共享 630\.0 MB · 独占 20\.0 MB<\/span>/, '共享存储行按共享/独占展示')
  assert.match(exclusivedHtml, /title="逻辑大小 650\.0 MB · 独占 20\.0 MB · 共享 630\.0 MB"/)
  assert.match(exclusivedHtml, /class="versions-row is-running"/)
  assert.doesNotMatch(exclusivedHtml, /versions-row-meta|versions-row-label/, '运行原因不再单独占一行')
  assert.doesNotMatch(exclusivedHtml, />正在运行（实例「web」）</, '运行原因不在正文文本里出现')
  assert.match(exclusivedHtml, /data-remove-version="0\.4\.0-rc\.1"[^>]*title="不可卸载：正在运行（实例「web」）"[^>]*disabled>/, '运行原因只在禁用按钮 title 中提供')

  const npmHtml = h.renderInstalledRow(npm, {})
  assert.doesNotMatch(npmHtml, /is-shared/, 'npm 版本不显示共享存储徽标')
  assert.match(npmHtml, /<span class="versions-size-text">独占 600\.0 MB<\/span>/, 'npm 版本行显示独占大小，不误导为共享')
  assert.doesNotMatch(npmHtml, /versions-size-text">[^<]*共享/, 'npm 版本行不出现共享口径')
  assert.match(npmHtml, /data-optimize-version="0\.3\.0-rc\.4"[^>]*aria-busy="false">/, 'npm 版本保留优化依赖（老版本走 npm dedupe）')

  const systemHtml = h.renderInstalledRow(system, {})
  assert.doesNotMatch(systemHtml, /is-shared/)
  assert.match(systemHtml, />不统计</)
  assert.doesNotMatch(systemHtml, /versions-size-exclusive/, '系统安装不显示独占字节')
  assert.doesNotMatch(systemHtml, /versions-size" title=/, '系统安装没有大小明细 title')
})

test('精简后的已安装版本卡片：不显示用途/保护/保留说明行，保护信息只在禁用按钮 title 里，keep-quota 不混进不可卸载原因', () => {
  const { versionsPage } = harness()
  const h = versionsPage.helpers
  const item = {
    version: '0.4.0-rc.1', managed: true, installKind: 'managed', installer: 'pnpm', shared: true,
    sizeBytes: 650 * MiB, sizeLogicalBytes: 650 * MiB, sizeExclusiveBytes: 20 * MiB, sizeSharedBytes: 630 * MiB, sizeState: 'fresh',
    usage: [{ kind: 'instance', id: '0.4.0-rc.1@web', name: 'web', running: true }],
    canUninstall: false, canOptimize: false, canCleanup: false, running: true,
    protectReasons: [
      { code: 'running', label: '正在启动（实例「web」）', refId: '0.4.0-rc.1@web', name: 'web' },
      { code: 'launch-pinned', label: '被启动项「日常」钉住', refId: 'p1', name: '日常' },
      { code: 'keep-quota', label: '保留名额（保留最近 2 个版本）' },
    ],
  }
  const html = h.renderInstalledRow(item, {})
  assert.doesNotMatch(html, /versions-row-meta|versions-row-usage|versions-row-protect|versions-row-quota|versions-row-label/)
  assert.doesNotMatch(html, /在用于：|未被使用|保留说明：|保留原因：/)
  assert.doesNotMatch(html, /data-version-target/)
  const title = html.match(/data-remove-version="0\.4\.0-rc\.1"[^>]*title="([^"]*)"/)[1]
  assert.match(title, /^不可卸载：正在启动（实例「web」）；被启动项「日常」钉住$/, 'disabled title 仍带完整保护原因，且不含 keep-quota')
  assert.doesNotMatch(title, /保留名额|保留最近 2 个版本/, 'keep-quota 不能混进不可卸载原因')
})

// ---------------------------------------------------------------------------
// 真实脚本 + 假 DOM 的行为
// ---------------------------------------------------------------------------

test('版本 / 设置 tabs：默认版本 tab、切换不丢 overview 数据、键盘左右切换与无障碍属性', async () => {
  const h = harness()
  // 初始：默认版本 tab，设置面板隐藏
  assert.equal(h.element('versionsTabs').dataset.active, 'versions')
  assert.equal(h.tabs[0].getAttribute('aria-selected'), 'true')
  assert.equal(h.tabs[1].getAttribute('aria-selected'), 'false')
  assert.equal(h.element('versionsVersionsPanel').hidden, false)
  assert.equal(h.element('versionsSettingsPanel').hidden, true)
  h.versionsPage.load()
  await h.flush()
  assert.ok(h.element('versionsInstalledList').innerHTML.includes('data-version="0.3.0-rc.4"'))
  // 点「设置」tab：切换面板与下划线，不重新拉数据、不清空版本列表
  h.element('versionsTabs').onclick({ target: { closest: (sel) => (sel === '[data-versions-tab]' ? h.tabs[1] : null) } })
  assert.equal(h.element('versionsTabs').dataset.active, 'settings')
  assert.equal(h.tabs[0].getAttribute('aria-selected'), 'false')
  assert.equal(h.tabs[1].getAttribute('aria-selected'), 'true')
  assert.equal(h.element('versionsVersionsPanel').hidden, true)
  assert.equal(h.element('versionsSettingsPanel').hidden, false)
  assert.equal(h.calls.get.filter((url) => url === '/api/versions/overview').length, 1, '切换 tab 不重新请求')
  assert.ok(h.element('versionsInstalledList').innerHTML.includes('data-version="0.3.0-rc.4"'), '切回后列表数据仍保留')
  // 键盘 ArrowLeft 从设置回到版本，ArrowRight 再到设置并聚焦
  let prevented = false
  h.element('versionsTabs').onkeydown({ key: 'ArrowLeft', preventDefault: () => { prevented = true } })
  assert.equal(prevented, true)
  assert.equal(h.element('versionsTabs').dataset.active, 'versions')
  assert.equal(h.element('versionsSettingsPanel').hidden, true)
  h.element('versionsTabs').onkeydown({ key: 'ArrowRight', preventDefault() {} })
  assert.equal(h.element('versionsTabs').dataset.active, 'settings')
  assert.equal(h.tabs[1].focused, true, '切换后的 tab 拿到焦点')
  // 重复点击当前 tab 不改变状态
  h.element('versionsTabs').onclick({ target: { closest: () => h.tabs[1] } })
  assert.equal(h.element('versionsTabs').dataset.active, 'settings')
  // 其他按键不切 tab
  h.element('versionsTabs').onkeydown({ key: 'Enter' })
  assert.equal(h.element('versionsTabs').dataset.active, 'settings')
})

test('渐进 overview：首屏带 fast 头，后台物理统计就绪（SSE versionsSizes）后再拉完整大小', async () => {
  let callsCount = 0
  const pending = JSON.parse(JSON.stringify(sampleOverview()))
  pending.sizesPending = true
  for (const item of pending.installed) {
    if (item.managed !== false) { item.sizeState = 'calculating'; item.sizeBytes = null }
  }
  const h = harness({
    routes: {
      getJson: async (url) => {
        if (url !== '/api/versions/overview') return undefined
        callsCount += 1
        return callsCount === 1 ? pending : sampleOverview()
      },
    },
  })
  h.versionsPage.load()
  await h.flush()
  assert.equal(h.calls.getOptions[0]?.headers?.['x-dshx-versions-fast'], '1', '首次进入带渐进头')
  const firstList = h.element('versionsInstalledList').innerHTML
  assert.equal(firstList.includes('data-version="0.3.0-rc.4"'), true, '已安装列表立即可见')
  assert.ok(firstList.includes('正在计算…'), '大小未算出时保留行内计算占位')
  h.versionsPage.onSizesReady()
  await h.flush()
  assert.equal(h.calls.get.filter((url) => url === '/api/versions/overview').length, 2, '后台就绪后再拉一次 overview')
  assert.equal(h.calls.getOptions[1], undefined, '就绪后的刷新不带 fast 头，直接读完整缓存')
  assert.ok(h.element('versionsInstalledList').innerHTML.includes('645.0 MB'), '后台统计就绪后行内大小换成真实值')
  // 不在版本页时不刷新
  h.context.currentPane = 'control'
  h.versionsPage.onSizesReady()
  await h.flush()
  assert.equal(h.calls.get.filter((url) => url === '/api/versions/overview').length, 2)
})

test('进入页面 load：拉 overview + 静默检测，渲染列表 / 空态判断；切回再拉', async () => {
  const h = harness()
  assert.equal(h.element('versionsInstalledList').innerHTML, '', '没进页面之前列表为空')
  assert.equal(h.element('versionsInstallBtn').disabled, true, 'overview 没到前不能点安装')
  h.versionsPage.load()
  await h.flush()
  assert.deepEqual(h.calls.get, ['/api/versions/overview'], '加载只发一次 overview')
  assert.deepEqual(plain(h.calls.check), [{ force: false, quiet: true }], '进入页面顺手静默检测（走服务端缓存）')
  assert.equal(h.element('versionsCheckUpdates').title, '已是最新 · 上次检测 12:00', '检测结果收进按钮 title，不占文本区域')
  assert.equal(h.element('versionsCheckUpdates').getAttribute('aria-label'), '已是最新 · 上次检测 12:00')
  assert.equal(h.element('versionsUpdateLatest').hidden, true)
  const listHtml = h.element('versionsInstalledList').innerHTML
  for (const version of ['0.3.0-rc.4', '0.3.0-rc.3', '0.3.0-rc.2', '0.2.3']) assert.ok(listHtml.includes(`data-version="${version}"`), `列表含 ${version}`)
  assert.ok(listHtml.indexOf('data-version="0.3.0-rc.4"') < listHtml.indexOf('data-version="0.2.3"'), '已装版本从新到旧')
  assert.equal(h.element('versionsEmpty').hidden, true)
  assert.equal(h.element('versionsLoading').hidden, true)
  assert.equal(h.element('versionsCleanupBtn').disabled, false, '有可清理版本时可点清理')
  // 下拉：已装与未装都列出，已装标「已安装」；默认仍选最新未装版本
  assert.deepEqual(h.element('versionsInstallSelect').value, '0.3.0-rc.5')
  const selectHtml = h.element('versionsInstallSelect').innerHTML
  assert.match(selectHtml, /value="0\.3\.0-rc\.5">0\.3\.0-rc\.5 · 最新</, '未装的最新版保持原样')
  assert.doesNotMatch(selectHtml, /value="0\.3\.0-rc\.5"[^>]*>[^<]*（已安装）/, '未装版本不能标已安装')
  assert.match(selectHtml, /value="0\.3\.0-rc\.4">0\.3\.0-rc\.4（已安装）</, '已装版本保留在列表并标已安装')
  assert.match(selectHtml, /value="0\.3\.0-rc\.3">0\.3\.0-rc\.3（已安装）</)
  assert.match(selectHtml, /value="0\.3\.0-rc\.2">0\.3\.0-rc\.2（已安装）</)
  assert.match(selectHtml, /value="0\.2\.3">0\.2\.3（已安装）</)
  assert.match(selectHtml, /value="0\.3\.0-rc\.1">0\.3\.0-rc\.1</, '未装版本保持正常')
  assert.doesNotMatch(selectHtml, /value="0\.3\.0-rc\.1"[^>]*>[^<]*（已安装）/, '未装版本不标已安装')
  assert.equal(h.element('versionsInstallBtn').disabled, false)

  // 切走：load 不发请求；切回 versions 页面重新拉 overview
  h.context.currentPane = 'control'
  h.versionsPage.load()
  await h.flush()
  assert.equal(h.calls.get.filter((url) => url === '/api/versions/overview').length, 1, '不在版本页时 load 不发请求')
  h.context.currentPane = 'settings'
  h.versionsPage.load()
  await h.flush()
  assert.equal(h.calls.get.filter((url) => url === '/api/versions/overview').length, 1, '在设置页时 load 不发请求')
  h.context.currentPane = 'versions'
  h.versionsPage.load()
  await h.flush()
  assert.equal(h.calls.get.filter((url) => url === '/api/versions/overview').length, 2, '切回版本页重新拉 overview')
  assert.equal(h.calls.check.length, 2)
})

test('空态：没有已装版本时显示空提示；有更新时显示提示与「更新到最新」并可安装', async () => {
  const empty = sampleOverview()
  empty.installed = []
  empty.totalBytes = 0
  empty.reclaimable = []
  empty.reclaimableBytes = 0
  const h = harness({ overview: empty })
  h.context.remote.versions = ['0.3.0-rc.5', '0.3.0-rc.4']
  h.context.remote.latest = '0.3.0-rc.5'
  const h2 = harness({
    overview: empty,
    routes: {
      checkVersions: async () => {
        h2.context.versionCheck = { busy: false, message: '发现新版本 0.3.0-rc.5', error: '', checkedAt: CHECKED_AT, update: true, updateLatest: '0.3.0-rc.5', latest: '0.3.0-rc.5', current: '', channel: 'latest' }
      },
    },
  })
  h2.versionsPage.load()
  await h2.flush()
  assert.equal(h2.element('versionsEmpty').hidden, false, '没有已装版本显示空态')
  assert.match(pane, /<p class="hint versions-empty" id="versionsEmpty"[^>]*data-i18n="尚未安装任何版本。在上方选择一个版本安装。">/, '空态文案在静态 HTML 里')
  assert.equal(h2.element('versionsInstalledList').innerHTML, '')
  assert.equal(h2.element('versionsCleanupBtn').disabled, true, '没有可清理的版本时禁用')
  assert.equal(h2.element('versionsCheckUpdates').title, '新版本 0.3.0-rc.5 可用')
  assert.equal(h2.element('versionsUpdateLatest').hidden, false)
  assert.equal(h2.element('versionsUpdateLatest').disabled, false)
  // 点「更新到最新」走同一个安装动作
  h2.element('versionsUpdateLatest').onclick()
  await h2.flush()
  assert.deepEqual(h2.calls.install.map((item) => item.version), ['0.3.0-rc.5'])
  void h
})

test('安装失败在页内显示原因并保留「重试」；重试成功后清理错误并静默刷新更新提示', async () => {
  let installAttempts = 0
  const snapshots = []
  let h
  h = harness({
    routes: {
      manualInstallVersion: async (version, options) => {
        installAttempts += 1
        options.onStart()
        snapshots.push({
          buttonLoading: h.element('versionsInstallBtn').classList.contains('loading'),
          buttonDisabled: h.element('versionsInstallBtn').disabled,
          hint: h.element('versionsInstallHint').textContent,
          progressBusy: h.calls.progress.at(-1)?.[3],
          selectDisabled: h.element('versionsInstallSelect').disabled,
        })
        if (installAttempts === 1) {
          options.onError(new Error('磁盘空间不足'))
          return false
        }
        return true
      },
    },
  })
  h.versionsPage.load()
  await h.flush()
  assert.equal(h.element('versionsInstallSelect').value, '0.3.0-rc.5')
  h.element('versionsInstallForm').onsubmit({ preventDefault() {} })
  await h.flush()
  await h.flush()
  assert.equal(h.calls.install.length, 1)
  assert.equal(h.calls.install[0].version, '0.3.0-rc.5')
  assert.deepEqual(plain(h.calls.check[0]), { force: false, quiet: true }, '只有进入页面的静默检测')
  const mid = snapshots[0]
  assert.equal(mid.buttonLoading, true, '安装中按钮有加载态')
  assert.equal(mid.buttonDisabled, true, '安装中按钮禁用')
  assert.equal(mid.selectDisabled, true, '安装中下拉禁用（避免连点/换版本）')
  assert.match(mid.hint, /正在安装 0\.3\.0-rc\.5/, '安装中显示阶段提示')
  assert.equal(mid.progressBusy, true, '进度条进入忙碌态')
  assert.equal(h.element('versionsInstallError').hidden, false, '失败原因显示在页内')
  assert.equal(h.element('versionsInstallError').textContent, '安装失败：磁盘空间不足')
  assert.equal(h.element('versionsInstallRetry').hidden, false, '失败后出现重试按钮')
  assert.equal(h.element('versionsInstallBtn').classList.contains('loading'), false)
  assert.equal(h.element('versionsInstallBtn').disabled, false, '失败后解除忙碌')
  assert.equal(h.context.__versionActionTarget, '', '失败后清掉共享目标版本')

  const overviewCallsBefore = h.calls.get.filter((url) => url === '/api/versions/overview').length
  const checkCallsBefore = h.calls.check.length
  h.element('versionsInstallRetry').onclick()
  await h.flush()
  await h.flush()
  assert.equal(h.calls.install.length, 2, '重试安装同一个版本')
  assert.equal(h.calls.install[1].version, '0.3.0-rc.5')
  assert.equal(h.element('versionsInstallError').hidden, true, '重试成功后错误提示收起')
  assert.equal(h.element('versionsInstallRetry').hidden, true)
  assert.ok(h.calls.get.filter((url) => url === '/api/versions/overview').length > overviewCallsBefore, '成功后刷新 overview')
  assert.ok(h.calls.check.length > checkCallsBefore, '成功后静默刷新更新提示')
  assert.deepEqual(plain(h.calls.check.at(-1)), { force: false, quiet: true })
})

test('检测更新按钮：强制绕缓存、忙碌禁用、出错显示在更新提示里', async () => {
  let h
  h = harness({
    routes: {
      checkVersions: async (options) => {
        if (options.force) {
          // 忙碌态由页面自己的 checkBusy 先画出来；这里直接返回，模拟一次很快的强制检测完成
          return
        }
        h.context.versionCheck = { busy: false, message: '', error: '', checkedAt: CHECKED_AT, update: false, updateLatest: '0.3.0-rc.5', latest: '0.3.0-rc.5', current: '0.3.0-rc.4', channel: 'latest' }
      },
    },
  })
  h.versionsPage.load()
  await h.flush()
  assert.equal(h.element('versionsCheckUpdates').disabled, false)
  h.element('versionsCheckUpdates').onclick()
  assert.equal(h.element('versionsCheckUpdates').disabled, true, '检测中按钮禁用')
  assert.equal(h.element('versionsCheckUpdates').classList.contains('loading'), true, '检测中转圈')
  assert.equal(h.element('versionsCheckUpdates').getAttribute('aria-busy'), 'true')
  assert.equal(h.element('versionsCheckUpdates').title, '正在检测更新…', '检测中反馈在按钮 title')
  assert.equal(h.element('versionsCheckUpdates').getAttribute('aria-label'), '正在检测更新…')
  await h.flush()
  assert.deepEqual(plain(h.calls.check.at(-1)), { force: true, quiet: false }, '主动检测 force=true 绕过服务端缓存')
  assert.equal(h.element('versionsCheckUpdates').disabled, false)
  assert.equal(h.element('versionsCheckUpdates').classList.contains('loading'), false)

  // 主动检测报错：错误要留在页面里，而不是只弹一个系统提示
  const failing = harness({
    routes: {
      checkVersions: async () => { failing.context.versionCheck = { busy: false, message: '', error: '检测版本失败：连不上 registry', checkedAt: '', update: false, updateLatest: '', latest: '', current: '', channel: '' } },
    },
  })
  failing.versionsPage.load()
  await failing.flush()
  failing.element('versionsCheckUpdates').onclick()
  await failing.flush()
  assert.match(failing.element('versionsCheckUpdates').title, /检测版本失败：连不上 registry/)
  assert.match(failing.element('versionsCheckUpdates').getAttribute('aria-label'), /检测版本失败：连不上 registry/)
  assert.equal(failing.element('versionsCheckUpdates').classList.contains('is-danger'), true, '检测失败时按钮标红提示')
})

test('清理未使用版本：确认框列出将删版本与大小，确认只提交这些版本，结果展示释放空间并刷新', async () => {
  const h = harness({
    routes: {
      post: async (url, body) => {
        if (url === '/api/versions/cleanup') {
          assert.deepEqual(plain(body), { versions: ['0.3.0-rc.2'] })
          return { ok: true, removed: [{ version: '0.3.0-rc.2', bytes: 200 * MiB }], failed: [], freedBytes: 200 * MiB }
        }
        throw new Error(`unexpected POST ${url}`)
      },
    },
  })
  h.versionsPage.load()
  await h.flush()
  assert.equal(h.element('versionsCleanupConfirm').hidden, true, '没点清理前不出现确认框')
  assert.equal(h.element('versionsCleanupBtn').disabled, false)
  h.element('versionsCleanupBtn').onclick()
  assert.equal(h.element('versionsCleanupConfirm').hidden, false, '点清理先出确认')
  assert.equal(h.calls.post.length, 0, '确认前不删任何东西')
  assert.match(h.element('versionsCleanupConfirmList').innerHTML, /0\.3\.0-rc\.2/)
  assert.match(h.element('versionsCleanupConfirmList').innerHTML, /200\.0 MB/)
  assert.doesNotMatch(h.element('versionsCleanupConfirmList').innerHTML, /0\.3\.0-rc\.4/, '被钉住的版本不在待删清单里')
  assert.equal(h.element('versionsCleanupConfirmTotal').textContent, '将删除 1 个版本，预计释放 200.0 MB')
  assert.equal(h.element('versionsCleanupConfirmBtn').disabled, false, '确认按钮可用')
  const before = h.calls.get.filter((url) => url === '/api/versions/overview').length
  h.element('versionsCleanupConfirmBtn').onclick()
  await h.flush()
  await h.flush()
  assert.deepEqual(plain(h.calls.post), [{ url: '/api/versions/cleanup', body: { versions: ['0.3.0-rc.2'] } }])
  assert.equal(h.element('versionsCleanupConfirm').hidden, true, '确认后收起')
  assert.equal(h.element('versionsCleanupResult').hidden, false)
  assert.equal(h.element('versionsCleanupResult').textContent, '已清理 1 个版本，释放 200.0 MB')
  assert.equal(h.element('versionsCleanupResult').classList.contains('is-error'), false)
  assert.ok(h.calls.get.filter((url) => url === '/api/versions/overview').length > before, '清理后刷新 overview')
  assert.equal(h.element('versionsCleanupConfirmBtn').classList.contains('loading'), false, '完成后复位加载态')

  // 取消不发请求
  h.element('versionsCleanupBtn').onclick()
  assert.equal(h.element('versionsCleanupConfirm').hidden, false)
  h.element('versionsCleanupCancel').onclick()
  assert.equal(h.element('versionsCleanupConfirm').hidden, true)
  assert.equal(h.calls.post.length, 1, '取消不触发删除')

  // 服务端拒绝：错误在结果区显示并保留（数据以刷新后的 overview 为准）
  const failing = harness({
    routes: {
      post: async () => { const error = new Error('版本 0.3.0-rc.2 已被启动项钉住'); error.status = 409; throw error },
    },
  })
  failing.versionsPage.load()
  await failing.flush()
  failing.element('versionsCleanupBtn').onclick()
  failing.element('versionsCleanupConfirmBtn').onclick()
  await failing.flush()
  await failing.flush()
  assert.equal(failing.element('versionsCleanupConfirm').hidden, true)
  assert.equal(failing.element('versionsCleanupResult').textContent, '清理失败：版本 0.3.0-rc.2 已被启动项钉住')
  assert.equal(failing.element('versionsCleanupResult').classList.contains('is-error'), true)
  assert.equal(failing.element('versionsCleanupConfirmBtn').classList.contains('loading'), false)
})

test('覆盖不完整/损坏目录：renderInstalledRow 显示损坏徽标，优化被禁用', () => {
  const { versionsPage } = harness()
  const html = versionsPage.helpers.renderInstalledRow({
    version: '0.1.0-incomplete', managed: true, installKind: 'broken', sizeBytes: 10 * MiB, sizeState: 'fresh',
    usage: [], protectReasons: [], canUninstall: true, canOptimize: false, canCleanup: false, running: false,
  }, {})
  assert.match(html, />损坏</)
  assert.doesNotMatch(html, />启动器管理</)
  assert.doesNotMatch(html, /data-optimize-version="0\.1\.0-incomplete"/, '损坏版本不显示不可用优化按钮')
  assert.doesNotMatch(html, /data-remove-version="0\.1\.0-incomplete"[^>]*disabled>/, '损坏版本仍可按服务端 canUninstall 卸载')
})

test('自动清理开关 / 保留个数：POST /api/settings，成功回写服务端归一值，失败回滚，越界不提交', async () => {
  let failSettings = false
  const serverSettings = { autoCleanVersions: true, keepVersions: 2 }
  let h
  h = harness({
    routes: {
      post: async (url, body) => {
        if (url !== '/api/settings') throw new Error(`unexpected POST ${url}`)
        if (failSettings) throw new Error('磁盘只读')
        if (!('autoCleanVersions' in body) && !('keepVersions' in body)) throw new Error('unexpected settings patch')
        if ('autoCleanVersions' in body) serverSettings.autoCleanVersions = Boolean(body.autoCleanVersions)
        if ('keepVersions' in body) serverSettings.keepVersions = Number(body.keepVersions)
        // 真实服务端返回整份 publicSettings（含两个键）：另一个键保持已保存值，不能把刚关掉的自动清理又打开
        // 保存成功后页面会重拉 overview：桩也要返回和已存设置一致的那一份，否则刚保存的值会被旧快照盖回去
        h.setOverview({ ...sampleOverview(), autoClean: { enabled: serverSettings.autoCleanVersions, keep: serverSettings.keepVersions } })
        return { ...serverSettings }
      },
    },
  })
  h.versionsPage.load()
  await h.flush()
  assert.equal(h.element('versionsAutoClean').checked, true, 'overview.autoClean.enabled 回显')
  assert.equal(h.element('versionsKeepCount').value, '2')
  h.element('versionsAutoClean').checked = false
  h.element('versionsAutoClean').onchange()
  await h.flush()
  assert.deepEqual(plain(h.calls.post[0]), { url: '/api/settings', body: { autoCleanVersions: false } })
  assert.equal(h.element('versionsAutoClean').checked, false)
  assert.equal(h.element('versionsSettingsHint').textContent, '已保存')

  h.element('versionsKeepCount').value = '5'
  h.element('versionsKeepCount').onchange()
  await h.flush()
  assert.deepEqual(plain(h.calls.post[1]), { url: '/api/settings', body: { keepVersions: 5 } })
  assert.equal(h.element('versionsKeepCount').value, '5')
  assert.equal(h.element('versionsSettingsHint').textContent, '已保存')

  // 越界值：不发请求，提示原因，输入框回到上次成功的值
  const postsBefore = h.calls.post.length
  for (const bad of ['0', '21', '-1', '1.5', 'abc']) {
    h.element('versionsKeepCount').value = bad
    h.element('versionsKeepCount').onchange()
    await h.flush()
    assert.equal(h.calls.post.length, postsBefore, `${bad} 不应发请求`)
    assert.equal(h.element('versionsSettingsHint').textContent, '保留个数需为 1 到 20 的整数')
    assert.equal(h.element('versionsSettingsHint').classList.contains('is-error'), true)
    assert.equal(h.element('versionsKeepCount').value, '5', '无效输入回到上次成功的值')
  }

  // 保存失败：开关回滚、错误显示、不禁用
  failSettings = true
  h.element('versionsAutoClean').checked = true
  h.element('versionsAutoClean').onchange()
  await h.flush()
  assert.equal(h.element('versionsAutoClean').checked, false, '失败回滚到 previous（false）')
  assert.equal(h.element('versionsSettingsHint').textContent, '保存失败：磁盘只读')
  assert.equal(h.element('versionsSettingsHint').classList.contains('is-error'), true)
  assert.equal(h.element('versionsAutoClean').disabled, false, '失败后恢复可编辑')
  assert.equal(h.element('versionsKeepCount').disabled, false)
})

test('版本安装方式设置：默认 pnpm 回显、切换即保存、失败回滚、刷新后读回服务端归一值', async () => {
  const serverSettings = { versionInstallMethod: 'pnpm' }
  let h
  h = harness({
    overview: { ...sampleOverview(), versionInstallMethod: 'pnpm' },
    routes: {
      post: async (url, body) => {
        if (url !== '/api/settings') throw new Error(`unexpected POST ${url}`)
        if (!('versionInstallMethod' in body)) throw new Error('unexpected settings patch')
        serverSettings.versionInstallMethod = body.versionInstallMethod === 'npm' || body.versionInstallMethod === 'pnpm-only' ? body.versionInstallMethod : 'pnpm'
        h.setOverview({ ...sampleOverview(), versionInstallMethod: serverSettings.versionInstallMethod })
        return { versionInstallMethod: serverSettings.versionInstallMethod }
      },
    },
  })
  h.versionsPage.load()
  await h.flush()
  assert.equal(h.element('versionsInstallMethod').value, 'pnpm', '默认 pnpm 共享存储优先')
  assert.equal(h.element('versionsInstallMethod').disabled, false)
  assert.equal(h.element('versionsInstallMethodHint').textContent, '')
  assert.equal(h.calls.syncSelect.includes('versionsInstallMethod'), true, '自绘下拉跟随原生 select 同步')

  h.element('versionsInstallMethod').value = 'npm'
  h.element('versionsInstallMethod').onchange()
  await h.flush()
  assert.deepEqual(plain(h.calls.post[0]), { url: '/api/settings', body: { versionInstallMethod: 'npm' } })
  assert.equal(h.element('versionsInstallMethod').value, 'npm', '回写服务端值')
  assert.equal(h.element('versionsInstallMethodHint').textContent, '已保存')
  assert.equal(h.element('versionsInstallMethod').disabled, false, '保存后恢复可编辑')
  assert.ok(h.calls.get.filter((url) => url === '/api/versions/overview').length >= 2, '保存成功后刷新 overview')

  h.element('versionsInstallMethod').value = 'pnpm-only'
  h.element('versionsInstallMethod').onchange()
  await h.flush()
  assert.deepEqual(plain(h.calls.post[1]), { url: '/api/settings', body: { versionInstallMethod: 'pnpm-only' } })
  assert.equal(h.element('versionsInstallMethod').value, 'pnpm-only')

  // 选择未变不重复提交
  const postsBeforeNoop = h.calls.post.length
  h.element('versionsInstallMethod').value = 'pnpm-only'
  h.element('versionsInstallMethod').onchange()
  await h.flush()
  assert.equal(h.calls.post.length, postsBeforeNoop, '值没变不改设置')

  // 保存失败：回滚到上一次成功值，错误显示在安装方式提示行
  const failing = harness({
    overview: { ...sampleOverview(), versionInstallMethod: 'npm' },
    routes: { post: async () => { throw new Error('磁盘忙') } },
  })
  failing.versionsPage.load()
  await failing.flush()
  assert.equal(failing.element('versionsInstallMethod').value, 'npm', 'overview 里的安装方式回显')
  failing.element('versionsInstallMethod').value = 'pnpm-only'
  failing.element('versionsInstallMethod').onchange()
  await failing.flush()
  assert.equal(failing.calls.post.length, 1)
  assert.equal(failing.element('versionsInstallMethod').value, 'npm', '失败回滚到原值')
  assert.equal(failing.element('versionsInstallMethodHint').textContent, '保存失败：磁盘忙')
  assert.equal(failing.element('versionsInstallMethodHint').classList.contains('is-error'), true)
  assert.equal(failing.element('versionsInstallMethod').disabled, false, '失败后恢复可编辑')

  // 老数据/缺字段：回落默认 pnpm
  const legacy = harness({ overview: sampleOverview() })
  legacy.versionsPage.load()
  await legacy.flush()
  assert.equal(legacy.element('versionsInstallMethod').value, 'pnpm')
})

test('刷新空间按钮移除后：加载与操作仍通过 overview 更新空间数据', async () => {
  assert.doesNotMatch(pane, /id="versionsRefreshSpaces"/)
  const h = harness()
  h.versionsPage.load()
  await h.flush()
  assert.deepEqual(h.calls.get, ['/api/versions/overview'], '进入页面拉 overview 即带回最新空间统计')
  h.calls.get.length = 0
  const button = { dataset: { removeVersion: '0.3.0-rc.2' }, disabled: false }
  h.element('versionsInstalledList').onclick({ target: { closest: (pattern) => pattern.includes('data-remove-version') ? button : null } })
  await h.flush()
  await h.flush()
  assert.ok(h.calls.get.includes('/api/versions/overview'), '操作完成后重拉 overview 更新空间数据')
  assert.equal(h.calls.get.includes('/api/versions/sizes'), false, '页面不再单独请求 sizes 接口')
})

test('SSE：state 变化节流刷新 overview；进度更新只重画安装区；轮询兜底', async () => {
  const h = harness()
  h.versionsPage.load()
  await h.flush()
  h.calls.get.length = 0
  h.timers.length = 0
  // 相对上次签名有变化才安排刷新；同一份状态连推两次只安排一次
  h.versionsPage.onState({ installing: null, installed: ['0.3.0-rc.4'], versions: [] })
  h.versionsPage.onState({ installing: null, installed: ['0.3.0-rc.4'], versions: [] })
  assert.equal(h.timers.length, 1, '按签名去重，只安排一次刷新')
  await h.runTimers()
  assert.deepEqual(h.calls.get, ['/api/versions/overview'])
  // 安装状态变化触发刷新
  h.calls.get.length = 0
  h.versionsPage.onState({ installing: '0.3.0-rc.5', installed: [], versions: [{ version: '0.3.0-rc.5', managed: true, status: 'installing' }] })
  assert.equal(h.timers.length, 1)
  await h.runTimers()
  assert.deepEqual(h.calls.get, ['/api/versions/overview'])

  // 进度：全局 installProgress + state.installing → 文字与进度条
  h.context.state = { ...h.context.state, installing: '0.3.0-rc.5' }
  h.context.installProgress = { phase: 'download', done: 3, total: 10 }
  h.versionsPage.onProgress()
  assert.match(h.element('versionsInstallHint').textContent, /正在安装 0\.3\.0-rc\.5/)
  const progressCall = h.calls.progress.at(-1)
  assert.equal(progressCall[2].phase, 'download')
  assert.equal(progressCall[3], true)
  assert.equal(h.element('versionsInstallBtn').classList.contains('loading'), true)
  assert.equal(h.element('versionsInstallHint').classList.contains('is-busy'), true)

  // 操作进行中会开轮询兜底（SSE 丢帧也能收尾），结束后清除
  h.context.state = { ...h.context.state, installing: null }
  h.context.installProgress = null
  const h2 = harness({ overview: { ...sampleOverview(), operation: { kind: 'install', version: '0.3.0-rc.5', phase: 'download', done: 1, total: 4 } } })
  h2.versionsPage.load()
  await h2.flush()
  assert.equal(h2.intervals.size, 1, 'operation 存在时启动轮询')
  const poll = [...h2.intervals.values()][0]
  h2.calls.get.length = 0
  poll()
  await h2.flush()
  assert.deepEqual(h2.calls.get, ['/api/versions/overview'], '轮询每次拉 overview')
  // 后端 operation 消失后，一次刷新后轮询自动停下
  h2.setOverview(sampleOverview())
  poll()
  await h2.flush()
  await h2.flush()
  assert.equal(h2.intervals.size, 0, '操作结束后轮询清除')
  assert.deepEqual(plain(h2.calls.check.at(-1)), { force: false, quiet: true }, '操作结束后顺手刷新更新提示')
})

test('行内操作：优化 / 卸载复用共享动作；卸载期间不显示顶部独立进度行与进度条，行内状态与刷新仍正常', async () => {
  let releaseUninstall = null
  const snapshots = []
  let h
  h = harness({
    routes: {
      uninstallVersion: (version, options) => {
        options.onStart()
        snapshots.push({
          hint: h.element('versionsInstallHint').textContent,
          hintBusy: h.element('versionsInstallHint').classList.contains('is-busy'),
          progressArgs: h.calls.progress.at(-1),
          listHtml: h.element('versionsInstalledList').innerHTML,
          listBusy: h.element('versionsInstalledList').getAttribute('aria-busy'),
        })
        return new Promise((resolve) => { releaseUninstall = () => resolve(true) })
      },
    },
  })
  h.versionsPage.load()
  await h.flush()
  const clickInRow = (selector) => {
    const button = { dataset: {}, disabled: false }
    if (selector === 'optimize') Object.assign(button.dataset, { optimizeVersion: '0.3.0-rc.2' })
    if (selector === 'remove') Object.assign(button.dataset, { removeVersion: '0.3.0-rc.2' })
    const event = { target: { closest: (pattern) => (pattern.includes('data-optimize-version') && button.dataset.optimizeVersion) || (pattern.includes('data-remove-version') && button.dataset.removeVersion) ? button : null } }
    h.element('versionsInstalledList').onclick(event)
  }

  clickInRow('optimize')
  await h.flush()
  assert.deepEqual(h.calls.optimize.map((item) => item.version), ['0.3.0-rc.2'])
  assert.equal(h.calls.optimize[0].options.toast, false, '行内自己显示结果，不再弹重复 toast')
  assert.equal(h.element('versionsInstalledList').innerHTML.includes('未运行'), false)
  assert.match(h.element('versionsInstalledList').innerHTML, /role="status">依赖优化完成</, '优化成功在行内显示')
  assert.deepEqual(h.calls.get.slice(-1), ['/api/versions/overview'], '优化后刷新 overview')

  const overviewCallsBefore = h.calls.get.filter((url) => url === '/api/versions/overview').length
  clickInRow('remove')
  await h.flush()
  assert.equal(snapshots.length, 1)
  const mid = snapshots[0]
  assert.equal(mid.hint, '', '卸载时不再显示「正在卸载 xxx…」独立进度行')
  assert.equal(mid.hintBusy, false, '空进度行不带忙碌态')
  assert.equal(mid.progressArgs[2], null, '卸载时不传进度状态')
  assert.equal(mid.progressArgs[3], false, '卸载时进度条保持收起')
  assert.match(mid.listHtml, /class="versions-row is-uninstalling"/, '目标版本行仍有卸载中样式')
  assert.match(mid.listHtml, />正在卸载…</, '目标版本行仍显示正在卸载徽标')
  assert.match(mid.listHtml, /versions-remove loading"[^>]*data-remove-version="0\.3\.0-rc\.2"[^>]*aria-busy="true"[^>]*disabled>/, '目标行的卸载按钮仍禁用并转圈')
  assert.equal(mid.listBusy, 'true', '列表仍标记忙碌')
  assert.deepEqual(h.calls.uninstall.map((item) => item.version), ['0.3.0-rc.2'])
  releaseUninstall()
  await h.flush()
  await h.flush()
  assert.ok(h.calls.get.filter((url) => url === '/api/versions/overview').length > overviewCallsBefore, '卸载完成后刷新 overview 更新列表与空间统计')
  assert.equal(h.element('versionsInstallHint').textContent, '', '卸载结束后进度行仍为空')
  assert.equal(h.calls.progress.at(-1)[3], false, '卸载结束后进度条保持收起')
  assert.doesNotMatch(h.element('versionsInstalledList').innerHTML, /is-uninstalling|正在卸载/, '刷新后行内卸载态复位')

  // 卸载失败：错误留在对应行，顶部进度区仍不出现
  const failing = harness({
    overview: sampleOverview(),
    routes: {
      uninstallVersion: (version, options) => {
        options.onStart()
        options.onError(new Error('文件被占用'))
        return false
      },
    },
  })
  failing.versionsPage.load()
  await failing.flush()
  const failButton = { dataset: { removeVersion: '0.3.0-rc.2' }, disabled: false }
  failing.element('versionsInstalledList').onclick({ target: { closest: (pattern) => pattern.includes('data-remove-version') ? failButton : null } })
  await failing.flush()
  assert.match(failing.element('versionsInstalledList').innerHTML, /role="alert">卸载失败：文件被占用/)
  assert.equal(failing.element('versionsError').hidden, true, '卸载失败不占页面级错误条')
  assert.equal(failing.element('versionsInstallHint').textContent, '')
  assert.equal(failing.calls.progress.at(-1)[3], false)

  // 服务端 overview.operation 直接是 uninstall（刷新/切回页面）时同样不显示独立进度
  const fromServer = harness({ overview: { ...sampleOverview(), operation: { kind: 'uninstall', version: '0.3.0-rc.2', phase: 'remove', done: 1, total: 2 } } })
  fromServer.versionsPage.load()
  await fromServer.flush()
  assert.equal(fromServer.element('versionsInstallHint').textContent, '', '服务端卸载操作也不显示顶部提示行')
  assert.equal(fromServer.calls.progress.at(-1)[2], null)
  assert.equal(fromServer.calls.progress.at(-1)[3], false)
  assert.match(fromServer.element('versionsInstalledList').innerHTML, /class="versions-row is-uninstalling"/)
  assert.match(fromServer.element('versionsInstalledList').innerHTML, />正在卸载…</)
})

test('转为共享存储：npm 版本显示单个共享入口，运行中禁用；成功不弹行内提示、失败留错误', async () => {
  const overview = sampleOverview()
  const [rc4, rc3] = overview.installed
  Object.assign(rc4, { installer: 'npm', shared: false, pnpmEligible: true, canShareOptimize: false, canOptimize: false })
  Object.assign(rc3, { installer: 'npm', shared: false, pnpmEligible: true, canShareOptimize: true, canOptimize: true })
  const h = harness({ overview })
  h.versionsPage.load()
  await h.flush()
  let listHtml = h.element('versionsInstalledList').innerHTML
  assert.match(listHtml, /data-share-version="0\.3\.0-rc\.3"[^>]*title="重新安装依赖到 pnpm 共享存储（需联网，多个版本会复用同一份文件）"[^>]*>/, '满足条件的 npm 版本给共享入口')
  assert.match(listHtml, /data-share-version="0\.3\.0-rc\.3"[^>]*>(?:(?!<\/button>).)*转为共享存储/, '按钮文案明确是转为共享存储')
  assert.doesNotMatch(listHtml, /data-optimize-version="0\.3\.0-rc\.3"/, '优先给共享入口而不是 npm dedupe')
  assert.match(listHtml, /data-share-version="0\.3\.0-rc\.4"[^>]*title="正在运行，暂不能转为共享存储"[^>]*disabled>/, '运行中禁用共享转换并说明原因')
  assert.doesNotMatch(listHtml, /全部转为共享存储/, '批量转换按钮入口已移除')

  // 行内点击「转为共享存储」走版本页自己的动作（toast:false，刷新 overview）；成功后不显示行内提示（刷新列表即可）
  const shareButton = { dataset: { shareVersion: '0.3.0-rc.3' }, disabled: false }
  h.element('versionsInstalledList').onclick({ target: { closest: (pattern) => pattern.includes('data-share-version') ? shareButton : null } })
  await h.flush()
  await h.flush()
  assert.deepEqual(h.calls.share.map((item) => item.version), ['0.3.0-rc.3'])
  assert.equal(h.calls.share[0].options.toast, false)
  assert.doesNotMatch(h.element('versionsInstalledList').innerHTML, /已转为共享存储|versions-row-note/, '转换成功不再出行内成功提示')
  assert.ok(h.calls.get.filter((url) => url === '/api/versions/overview').length >= 2, '转换后刷新 overview')

  // 失败留在对应行，不占页面级错误条；失败后列表解除忙碌
  const failing = harness({
    overview,
    routes: { shareVersion: async (version, options) => { options.onStart(); options.onError(new Error('下载中断')); return false } },
  })
  failing.versionsPage.load()
  await failing.flush()
  failing.element('versionsInstalledList').onclick({ target: { closest: (pattern) => pattern.includes('data-share-version') ? { dataset: { shareVersion: '0.3.0-rc.3' }, disabled: false } : null } })
  await failing.flush()
  assert.match(failing.element('versionsInstalledList').innerHTML, /role="alert">共享优化失败：下载中断/)
  assert.equal(failing.element('versionsError').hidden, true)
  assert.equal(failing.element('versionsInstalledList').getAttribute('aria-busy'), 'false', '失败后解除忙碌')
})

test('行级操作失败显示在对应行、不把整个页面变成错误；锁定版本即使误触发也不会调共享动作', async () => {
  const h = harness({
    routes: {
      optimizeVersion: async (version, options) => { options.onStart(); options.onError(new Error('离线缓存缺失')); return false },
    },
  })
  h.versionsPage.load()
  await h.flush()
  // 强制对 rc.2 触发优化失败
  const click = (dataset) => {
    const button = { dataset, disabled: false }
    h.element('versionsInstalledList').onclick({ target: { closest: () => button } })
  }
  click({ optimizeVersion: '0.3.0-rc.2' })
  await h.flush()
  const html = h.element('versionsInstalledList').innerHTML
  assert.match(html, /role="alert">优化依赖失败：离线缓存缺失</)
  assert.equal(h.element('versionsError').hidden, true, '行级错误不占页面级错误条')
  assert.equal(h.element('versionsInstalledList').getAttribute('aria-busy'), 'false', '失败后列表解除忙碌')
  assert.equal(h.element('versionsInstalledList').innerHTML.includes('is-optimizing'), false, '失败后行加载态复位')

  // 保护中的版本（canOptimize/canUninstall=false）即使绕过 disabled 触发 onclick 也不发动作
  const before = h.calls.optimize.length + h.calls.uninstall.length
  click({ optimizeVersion: '0.3.0-rc.4' })
  click({ removeVersion: '0.3.0-rc.4' })
  await h.flush()
  assert.equal(h.calls.optimize.length + h.calls.uninstall.length, before, '不可操作版本被页面拦住')
})

test('overview 网络失败：保留上一次成功数据 + 顶部错误条与重试；首次失败显示占位不崩', async () => {
  let fail = false
  const h = harness({
    routes: {
      getJson: async (url) => {
        if (url === '/api/versions/overview' && fail) throw new Error('连接被拒绝')
        return undefined
      },
    },
  })
  h.versionsPage.load()
  await h.flush()
  assert.ok(h.element('versionsInstalledList').innerHTML.includes('data-version="0.3.0-rc.4"'))
  fail = true
  await h.versionsPage.load()
  await h.flush()
  assert.equal(h.element('versionsError').hidden, false)
  assert.equal(h.element('versionsErrorText').textContent, '加载版本信息失败：连接被拒绝')
  assert.ok(h.element('versionsInstalledList').innerHTML.includes('data-version="0.3.0-rc.4"'), '列表不清空')
  h.calls.get.length = 0
  fail = false
  h.element('versionsErrorRetry').onclick()
  await h.flush()
  await h.flush()
  assert.deepEqual(h.calls.get.slice(0, 1), ['/api/versions/overview'])
  assert.equal(h.element('versionsError').hidden, true, '重试成功后错误条收起')

  const firstFail = harness({
    routes: { getJson: async () => { throw new Error('服务未就绪') } },
  })
  await firstFail.versionsPage.load()
  await firstFail.flush()
  assert.equal(firstFail.element('versionsError').hidden, false)
  assert.match(firstFail.element('versionsErrorText').textContent, /服务未就绪/)
  assert.equal(firstFail.element('versionsInstalledList').innerHTML, '')
  assert.equal(firstFail.element('versionsInstalledList').getAttribute('aria-busy'), 'false', '请求结束后取消忙碌')
})

// ---------------------------------------------------------------------------
// M2：共享存储 / 去重占用 / 回收 store
// ---------------------------------------------------------------------------

test('M2 页面加载：精简共享存储指标与共享版本行（无共享存储徽标）；总占用精简行保留', async () => {
  const h = harness({ overview: sampleM2Overview() })
  h.versionsPage.load()
  await h.flush()
  assert.equal(h.element('versionsTotalLabel').textContent, '去重后实际占用', '有去重口径时标签说明实际占用')
  assert.equal(h.element('versionsTotalBytes').textContent, formatBytes(1500 * MiB), '总占用显示 dedupedTotalBytes')
  assert.equal(h.element('versionsTotalLine').title, `逻辑合计 ${formatBytes((700 + 650 + 600) * MiB)} · 去重节省 ${formatBytes(450 * MiB)}`, '悬停补充逻辑合计与去重节省')
  assert.equal(h.element('versionsStoreBytes').textContent, formatBytes(900 * MiB))
  assert.equal(h.element('versionsStoreSaved').textContent, formatBytes(450 * MiB), '节省 = 版本逻辑和 - 去重物理，不把 store 自身占用当节省')
  assert.equal(h.element('versionsStoreHint').hidden, true)
  assert.equal(h.element('versionsStorePruneBtn').disabled, false, '没有操作时随时可回收共享存储')
  assert.equal(h.element('versionsStorePruneBtn').classList.contains('is-pending'), false)
  assert.equal(h.element('versionsStoreConfirm').hidden, true, '没点回收前不出确认框')
  for (const id of ['versionsStatInstalled', 'versionsStatTotal', 'versionsStatReclaimable', 'versionsStatTotalLabel']) {
    assert.equal(h.element(id).textContent, '', `顶部概览已移除，不再写入 #${id}`)
  }
  const listHtml = h.element('versionsInstalledList').innerHTML
  assert.match(listHtml, /versions-badge is-latest">最新</, '最新徽标保留')
  assert.doesNotMatch(listHtml, /is-shared|versions-badge[^"]*">共享存储</, '共享存储徽标不再显示')
  assert.match(listHtml, /<span class="versions-size-text">共享 700\.0 MB · 独占 0 B<\/span>/, '共享存储行显示共享/独占')
  assert.match(listHtml, /<span class="versions-size-text">独占 600\.0 MB<\/span>/, 'npm 行显示独占')
  assert.doesNotMatch(listHtml, /versions-size-exclusive/, '独占字节不再占一行')
  assert.match(listHtml, /title="逻辑大小 700\.0 MB · 独占 0 B · 共享 700\.0 MB"/)
  assert.doesNotMatch(listHtml, /data-optimize-version="0\.4\.0-rc\.2"/, 'pnpm 版本不显示依赖优化按钮')
  assert.match(listHtml, /data-optimize-version="0\.3\.0-rc\.4"[^>]*title="整理重复依赖，减少内存和磁盘占用"[^>]*aria-busy="false">/, 'npm 版本优化按钮可用')
  assert.equal(h.element('versionsCleanupBtn').disabled, false)

  // M1 旧 fixture：共享存储卡片显示占位
  const legacy = harness({ overview: sampleOverview() })
  legacy.versionsPage.load()
  await legacy.flush()
  assert.equal(legacy.element('versionsTotalLabel').textContent, '总占用', '旧数据仍标总占用')
  assert.equal(legacy.element('versionsTotalBytes').textContent, formatBytes((645 + 600 + 200) * MiB))
  assert.equal(legacy.element('versionsTotalLine').title, '')
  assert.equal(legacy.element('versionsStoreBytes').textContent, '—')
  assert.equal(legacy.element('versionsStoreSaved').textContent, '—')
  assert.doesNotMatch(legacy.element('versionsInstalledList').innerHTML, /is-shared|versions-size-exclusive/)

  // M2 后端但统计失败：store 字段保持占位
  const fallback = harness({ overview: sampleM2Overview({ dedupedTotalBytes: null, storeBytes: null, sharedSavedBytes: null }) })
  fallback.versionsPage.load()
  await fallback.flush()
  assert.equal(fallback.element('versionsStoreBytes').textContent, '—')
  assert.equal(fallback.element('versionsStoreSaved').textContent, '—')

  // 单版本/无跨版本共享：省为 0 时页面明确显示 0 B，不误导
  const zeroSaved = harness({ overview: sampleM2Overview({ sharedSavedBytes: 0, dedupedTotalBytes: (700 + 650 + 600) * MiB + 50 * MiB }) })
  zeroSaved.versionsPage.load()
  await zeroSaved.flush()
  assert.equal(zeroSaved.element('versionsStoreSaved').textContent, '0 B', '节省为 0 显示 0 B')
})

test('M2 回收共享存储：确认说明、busy/禁用、POST /api/versions/store/prune、成功结果与 pending 复位', async () => {
  let resolvePrune = null
  let h
  h = harness({
    overview: sampleM2Overview({ storePrunePending: true }),
    routes: {
      post: (url, body) => {
        if (url === '/api/versions/store/prune') return new Promise((resolve) => { resolvePrune = resolve })
        throw new Error(`unexpected POST ${url}`)
      },
    },
  })
  h.versionsPage.load()
  await h.flush()
  // pending：提示 + 按钮提亮
  assert.equal(h.element('versionsStoreHint').hidden, false)
  assert.match(h.element('versionsStoreHint').textContent, /有共享存储内容等待回收/)
  assert.equal(h.element('versionsStoreHint').classList.contains('is-pending'), true)
  assert.equal(h.element('versionsStorePruneBtn').classList.contains('is-pending'), true)
  assert.equal(h.element('versionsStorePruneBtn').disabled, false)

  h.element('versionsStorePruneBtn').onclick()
  assert.equal(h.element('versionsStoreConfirm').hidden, false, '先出确认框')
  assert.equal(h.calls.post.length, 0, '确认前不调用接口')
  assert.equal(h.element('versionsCleanupConfirm').hidden, true, '两个确认框互斥')
  h.element('versionsStoreConfirmCancel').onclick()
  assert.equal(h.element('versionsStoreConfirm').hidden, true, '取消收起确认')
  assert.equal(h.calls.post.length, 0, '取消不发请求')

  h.element('versionsStorePruneBtn').onclick()
  h.setOverview(sampleM2Overview({ storePrunePending: false, storeBytes: 772 * MiB }))
  h.element('versionsStoreConfirmBtn').onclick()
  await h.flush()
  assert.equal(h.element('versionsStoreConfirmBtn').disabled, true, '回收中确认按钮禁用')
  assert.equal(h.element('versionsStoreConfirmBtn').classList.contains('loading'), true)
  assert.equal(h.element('versionsStorePruneBtn').disabled, true, '回收中入口按钮禁用')
  assert.equal(h.element('versionsStoreConfirmCancel').disabled, true)
  assert.equal(h.element('versionsStoreResult').hidden, false)
  assert.equal(h.element('versionsStoreResult').textContent, '正在回收共享存储…')
  assert.equal(h.element('versionsInstallHint').textContent, '正在回收共享存储…', '进度提示说清在回收 store 而不是清理版本')
  assert.deepEqual(plain(h.calls.post), [{ url: '/api/versions/store/prune', body: {} }])
  assert.equal(resolvePrune !== null, true)

  resolvePrune({ ok: true, storePruned: true, storeFreedBytes: 128 * MiB, storePruneReason: '', storeBytes: 772 * MiB })
  await h.flush()
  await h.flush()
  assert.equal(h.element('versionsStoreConfirm').hidden, true, '完成后收起确认')
  assert.equal(h.element('versionsStoreResult').textContent, `共享存储已回收，释放 ${formatBytes(128 * MiB)}`)
  assert.equal(h.element('versionsStoreResult').classList.contains('is-error'), false)
  assert.equal(h.element('versionsStoreConfirmBtn').classList.contains('loading'), false, '完成后复位加载态')
  assert.equal(h.element('versionsStorePruneBtn').disabled, false)
  assert.equal(h.element('versionsStoreHint').hidden, true, '重拉的 overview storePrunePending=false 后提示收起')
  assert.equal(h.element('versionsStorePruneBtn').classList.contains('is-pending'), false)
  assert.equal(h.element('versionsStoreBytes').textContent, formatBytes(772 * MiB), '重拉 overview 后 storeBytes 更新')
  assert.ok(h.calls.get.filter((url) => url === '/api/versions/overview').length >= 2)
})

test('M2 回收共享存储：store-missing 是软成功；409/429 错误在页内显示并复位', async () => {
  const missing = harness({
    overview: sampleM2Overview(),
    routes: { post: async (url) => { if (url === '/api/versions/store/prune') return { ok: true, storePruned: false, storeFreedBytes: null, storePruneReason: 'store-missing', storeBytes: null }; throw new Error(`unexpected POST ${url}`) } },
  })
  missing.versionsPage.load()
  await missing.flush()
  missing.element('versionsStorePruneBtn').onclick()
  missing.element('versionsStoreConfirmBtn').onclick()
  await missing.flush()
  await missing.flush()
  assert.equal(missing.element('versionsStoreResult').textContent, '没有找到共享存储，无需回收')
  assert.equal(missing.element('versionsStoreResult').classList.contains('is-error'), false, 'store-missing 不算失败')
  assert.equal(missing.element('versionsStoreConfirmBtn').classList.contains('loading'), false)
  assert.equal(missing.element('versionsStorePruneBtn').disabled, false)

  const denied = harness({
    overview: sampleM2Overview(),
    routes: { post: async () => { const error = new Error('正在清理旧版本，请稍后再试'); error.status = 409; throw error } },
  })
  denied.versionsPage.load()
  await denied.flush()
  denied.element('versionsStorePruneBtn').onclick()
  denied.element('versionsStoreConfirmBtn').onclick()
  await denied.flush()
  await denied.flush()
  assert.equal(denied.element('versionsStoreResult').textContent, '回收共享存储失败：正在清理旧版本，请稍后再试')
  assert.equal(denied.element('versionsStoreResult').classList.contains('is-error'), true)
  assert.equal(denied.element('versionsStoreConfirm').hidden, true)
  assert.equal(denied.element('versionsStoreConfirmBtn').classList.contains('loading'), false)
  assert.equal(denied.element('versionsStorePruneBtn').disabled, false, '冲突解除后可重试')

  // overview.operation.phase=prune-store（后端清理/回收状态）时进度区提示「正在回收共享存储」
  const busy = harness({ overview: sampleM2Overview({ operation: { kind: 'cleanup', phase: 'prune-store', done: 0, total: 1 } }) })
  busy.versionsPage.load()
  await busy.flush()
  assert.equal(busy.element('versionsInstallHint').textContent, '正在回收共享存储…')
  assert.equal(busy.element('versionsStorePruneBtn').disabled, true)
  assert.equal(busy.element('versionsCleanupBtn').disabled, true)
  const cleaning = harness({ overview: sampleM2Overview({ operation: { kind: 'cleanup', phase: 'remove', done: 1, total: 2 } }) })
  cleaning.versionsPage.load()
  await cleaning.flush()
  assert.equal(cleaning.element('versionsInstallHint').textContent, '正在清理未使用的版本…')
})

test('M2 清理未使用版本的结果追加共享存储释放量 / 未回收原因（真实 DOM 文案）', async () => {
  const mk = (store) => harness({
    overview: sampleM2Overview(),
    routes: {
      post: async (url) => {
        if (url === '/api/versions/cleanup') return { ok: true, removed: [{ version: '0.3.0-rc.4', bytes: 600 * MiB }], failed: [], freedBytes: 600 * MiB, ...store }
        throw new Error(`unexpected POST ${url}`)
      },
    },
  })
  const pruned = mk({ storePruned: true, storeFreedBytes: 3 * MiB, storePruneReason: '' })
  pruned.versionsPage.load()
  await pruned.flush()
  pruned.element('versionsCleanupBtn').onclick()
  pruned.element('versionsCleanupConfirmBtn').onclick()
  await pruned.flush()
  await pruned.flush()
  assert.equal(
    pruned.element('versionsCleanupResult').textContent,
    `已清理 1 个版本，释放 ${formatBytes(600 * MiB)} 共享存储已回收，释放 ${formatBytes(3 * MiB)}`,
  )
  assert.equal(pruned.element('versionsCleanupResult').classList.contains('is-error'), false)

  const skipped = mk({ storePruned: false, storeFreedBytes: 0, storePruneReason: 'pnpm-not-found' })
  skipped.versionsPage.load()
  await skipped.flush()
  skipped.element('versionsCleanupBtn').onclick()
  skipped.element('versionsCleanupConfirmBtn').onclick()
  await skipped.flush()
  await skipped.flush()
  assert.equal(skipped.element('versionsCleanupResult').textContent, `已清理 1 个版本，释放 ${formatBytes(600 * MiB)} 共享存储未回收：找不到可用的内置 pnpm`)
  assert.equal(skipped.element('versionsCleanupResult').classList.contains('is-error'), false, '版本删掉了，store 回收失败不算整单失败')

  const noStore = mk({ storePruned: false, storeFreedBytes: 0, storePruneReason: 'store-missing' })
  noStore.versionsPage.load()
  await noStore.flush()
  noStore.element('versionsCleanupBtn').onclick()
  noStore.element('versionsCleanupConfirmBtn').onclick()
  await noStore.flush()
  await noStore.flush()
  assert.match(noStore.element('versionsCleanupResult').textContent, /没有需要回收的共享存储/)
  assert.doesNotMatch(noStore.element('versionsCleanupResult').textContent, /失败/)
})

test('SSE 签名纳入启动项钉住/回退与环境固定版本；.ask 弹窗关闭后主动刷新 overview', async () => {
  const h = harness()
  h.versionsPage.load()
  await h.flush()
  const stateWith = (patch = {}) => ({
    installing: null, installed: [], versions: [],
    launchPresets: [{ id: 'p1', name: '日常', version: '0.3.0-rc.2', usedVersion: '0.3.0-rc.3', prevVersion: '0.3.0-rc.1' }],
    environments: [{ id: 'e1', name: '工作', dshVersion: '0.3.0-rc.4' }],
    ...patch,
  })
  // 基准：全部字段都没变时不刷新
  h.timers.length = 0
  h.versionsPage.onState(stateWith())
  assert.equal(h.timers.length, 1, '首次带引用数据的推送相对初始签名有变化')
  await h.runTimers()
  h.timers.length = 0
  h.versionsPage.onState(stateWith())
  assert.equal(h.timers.length, 0, '同样签名不重复刷新')

  // 只改 launchPresets.version（installed/versions/installing 全不变）→ 也要刷新
  h.calls.get.length = 0
  h.versionsPage.onState(stateWith({ launchPresets: [{ id: 'p1', name: '日常', version: '0.3.0-rc.1', usedVersion: '0.3.0-rc.3', prevVersion: '0.3.0-rc.1' }] }))
  assert.equal(h.timers.length, 1, '启动项钉住版本变化改变签名')
  await h.runTimers()
  assert.deepEqual(h.calls.get, ['/api/versions/overview'])

  // usedVersion / prevVersion 变也触发（钉住版本没变）
  h.timers.length = 0
  h.versionsPage.onState(stateWith({ launchPresets: [{ id: 'p1', name: '日常', version: '0.3.0-rc.1', usedVersion: '0.3.0-rc.4', prevVersion: '0.3.0-rc.1' }] }))
  assert.equal(h.timers.length, 1, 'usedVersion 变化触发')
  await h.runTimers()
  h.timers.length = 0
  h.versionsPage.onState(stateWith({ launchPresets: [{ id: 'p1', name: '日常', version: '0.3.0-rc.1', usedVersion: '0.3.0-rc.4', prevVersion: '0.3.0-rc.2' }] }))
  assert.equal(h.timers.length, 1, 'prevVersion 变化触发')
  await h.runTimers()

  // 环境生效 dshVersion 变化
  const currentPresets = [{ id: 'p1', name: '日常', version: '0.3.0-rc.1', usedVersion: '0.3.0-rc.4', prevVersion: '0.3.0-rc.2' }]
  h.timers.length = 0
  h.versionsPage.onState(stateWith({ launchPresets: currentPresets, environments: [{ id: 'e1', name: '工作', dshVersion: '0.3.0-rc.3' }] }))
  assert.equal(h.timers.length, 1, '环境固定版本进入签名')
  await h.runTimers()
  h.timers.length = 0
  h.versionsPage.onState(stateWith({ launchPresets: currentPresets, environments: [{ id: 'e1', name: '工作', dshVersion: '0.3.0-rc.3' }] }))
  assert.equal(h.timers.length, 0, '环境版本没变时不重复')

  // /api/state 目前不带 environments：前端从 environmentState.list 取（环境页加载后可用）
  h.context.environmentState = { list: [{ id: 'e1', name: '工作', dshVersion: '0.4.0-rc.1' }] }
  h.timers.length = 0
  h.versionsPage.onState({ installing: null, installed: [], versions: [], launchPresets: currentPresets })
  assert.equal(h.timers.length, 1, 'environmentState.list 里的生效版本也纳入签名')
  await h.runTimers()
  h.timers.length = 0
  h.context.environmentState.list = [{ id: 'e1', name: '工作', dshVersion: '0.4.0-rc.2' }]
  h.versionsPage.onState({ installing: null, installed: [], versions: [], launchPresets: currentPresets })
  assert.equal(h.timers.length, 1, '环境页把 dshVersion 改掉后，下一次 state 帧签名会变')
  await h.runTimers()

  // 弹窗关闭：.ask hidden=true → 主动 refreshOverview（打开启动项/实例弹窗修改后返回的场景）
  assert.ok(h.observers.length >= 1, '应挂 MutationObserver 监听弹窗收起')
  assert.equal(h.observers[0].target, h.context.document.body)
  assert.equal(h.observers[0].options.subtree, true)
  h.timers.length = 0
  h.calls.get.length = 0
  const closedAsk = { hidden: true, classList: { contains: (name) => name === 'ask' } }
  h.observers[0].callback([{ type: 'attributes', attributeName: 'hidden', target: closedAsk }])
  assert.equal(h.timers.length, 1, '从版本页打开的弹窗关闭后安排一次 overview 刷新')
  await h.runTimers()
  assert.deepEqual(h.calls.get, ['/api/versions/overview'])
  // 不是 .ask / 弹窗还开着 / 不在版本页：都不触发
  h.timers.length = 0
  h.observers[0].callback([{ type: 'attributes', attributeName: 'hidden', target: { hidden: true, classList: { contains: () => false } } }])
  h.observers[0].callback([{ type: 'attributes', attributeName: 'hidden', target: { hidden: false, classList: { contains: (name) => name === 'ask' } } }])
  h.observers[0].callback([{ type: 'attributes', attributeName: 'title', target: closedAsk }])
  assert.equal(h.timers.length, 0)
  h.context.currentPane = 'control'
  h.observers[0].callback([{ type: 'attributes', attributeName: 'hidden', target: closedAsk }])
  assert.equal(h.timers.length, 0, '不在版本页不刷新')
})

test('M2 旧 versionManageDialog：details[ver].installer=pnpm 的行禁用「优化依赖」并给 title；旧数据行为不变', () => {
  const elements = new Map()
  const element = (id) => {
    if (!elements.has(id)) {
      elements.set(id, {
        value: '', innerHTML: '', textContent: '', disabled: false, attrs: {},
        classList: { toggle() {} },
        setAttribute(name, value) { this.attrs[name] = value },
        querySelectorAll: () => [],
      })
    }
    return elements.get(id)
  }
  const makeContext = (extra = {}) => vm.createContext({
    state: { instances: [] }, action: '', remote: { versions: ['0.3.0', '0.2.0', '0.1.0'] }, installProgress: null,
    versionCheck: { busy: false, message: '', error: '' },
    versionManageMarkup: '', versionInstallOptions: '', versionInstallSelectEl: element('select'),
    versionSizes: { '0.1.0': 1024 * 1024, '0.2.0': 2 * 1024 * 1024 }, versionSizesTotal: 3 * 1024 * 1024, versionSizesLoading: false,
    formatBytes: (bytes) => `${(bytes / 1048576).toFixed(1)} MB`,
    installedList: () => ['0.1.0', '0.2.0'], latestRemoteVersion: () => '0.3.0', allVersionList: () => ['0.3.0', '0.2.0', '0.1.0'],
    versionTargetIsWsl: () => false, versionScopeState: null,
    compareVersion: (a, b) => a.localeCompare(b), runningInfo: () => null, versionNames: (values) => values,
    t: translate, escapeHtml: (text) => String(text), syncUiSelect() {}, paintProgress() {},
    document: { getElementById: element },
    ...extra,
  })
  // details 里 0.1.0 是 pnpm 共享存储版本，0.2.0 是普通 npm 版本
  const context = makeContext({ versionSizeDetails: { '0.1.0': { installer: 'pnpm', shared: true }, '0.2.0': { installer: 'npm', shared: false } } })
  vm.runInContext(paintVersionManagerCode, context)
  context.paintVersionManager()
  let html = element('versionManageList').innerHTML
  assert.match(html, /data-optimize-version="0\.1\.0"[^>]*title="共享存储版本无需优化依赖"[^>]*disabled>/, 'pnpm 版本旧弹窗也禁用优化并写明原因')
  assert.match(html, /data-optimize-version="0\.2\.0"[^>]*title="整理重复依赖，减少内存和磁盘占用"[^>]*aria-busy="false"\s*>/, 'npm 版本仍可优化')
  assert.doesNotMatch(html, /data-remove-version="0\.1\.0"[^>]*disabled>/, '共享存储版本仍可卸载')
  assert.doesNotMatch(html, /data-remove-version="0\.2\.0"[^>]*disabled>/)

  // 无 details（旧服务 / M1 数据）：沿用原逻辑，两个版本都能点优化
  const legacy = makeContext({ versionSizeDetails: null })
  vm.runInContext(paintVersionManagerCode, legacy)
  legacy.paintVersionManager()
  html = element('versionManageList').innerHTML
  assert.doesNotMatch(html, /data-optimize-version="0\.[12]\.0"[^>]*disabled>/, '旧数据不因新代码改变行为')
  assert.match(html, /data-optimize-version="0\.1\.0"[^>]*title="整理重复依赖，减少内存和磁盘占用"/)

  // 原始 M1 vm（完全没有 versionSizeDetails 这个绑定）也不能抛 ReferenceError
  const noBinding = makeContext()
  delete noBinding.versionSizeDetails
  vm.runInContext(paintVersionManagerCode, noBinding)
  assert.doesNotThrow(() => noBinding.paintVersionManager(), '切片 vm 缺 versionSizeDetails 时 typeof 保护生效')
  assert.match(element('versionManageList').innerHTML, /data-optimize-version="0\.1\.0"[^>]*aria-busy="false"\s*>/)

  // loadVersionSizes 保留 details 字段（静态检查赋值链路）
  assert.match(versionManagerJs, /versionSizeDetails = data\?\.details && typeof data\.details === 'object' \? data\.details : null/)
  assert.match(versionManagerJs, /const detail = sizeDetails\?\.\[version\] \|\| null/)
  assert.match(versionManagerJs, /detail\?\.installer === 'pnpm' \|\| detail\?\.shared === true/)
})

test('P0/P1 UI：importMethod=copy 显示未去重与独占；清理弹窗以真实物理空间为主；外围缓存摘要与一键清理', async () => {
  // 1) importMethod === 'copy' 不误导成共享，标出「未去重（复制）」并隐藏优化按钮
  const copyItem = {
    version: '0.3.2-copy', managed: true, installKind: 'managed', installer: 'pnpm', importMethod: 'copy', shared: false,
    sizeBytes: 500 * MiB, sizeLogicalBytes: 500 * MiB, sizeExclusiveBytes: 500 * MiB, sizeSharedBytes: 0, sizeState: 'fresh',
    usage: [], protectReasons: [], canUninstall: true, canOptimize: false, pnpmEligible: false, canShareOptimize: false, canCleanup: true, running: false,
  }
  const hCopy = harness({ overview: sampleM2Overview({ installed: [copyItem], reclaimable: [{ version: '0.3.2-copy', sizeBytes: 500 * MiB }], reclaimablePhysicalBytes: 120 * MiB, storeOrphanBytes: 12 * MiB, storePrunePending: true }) })
  hCopy.versionsPage.load()
  await hCopy.flush()
  assert.equal(hCopy.versionsPage.helpers.isSharedVersion(copyItem), false)
  assert.equal(hCopy.versionsPage.helpers.sizeDisplayTextFor(copyItem), `独占 ${formatBytes(500 * MiB)}`)
  const rowHtml = hCopy.element('versionsInstalledList').innerHTML
  assert.match(rowHtml, /未去重（复制）/)
  assert.doesNotMatch(rowHtml, /data-optimize-version="0\.3\.2-copy"/)
  assert.match(hCopy.element('versionsStoreHint').textContent, /预计可回收 12\.0 MB/)

  // 2) 清理确认弹窗优先展示 reclaimablePhysicalBytes，并附带逻辑体积辅助说明；结果优先展示 freedPhysicalBytes
  hCopy.element('versionsCleanupBtn').onclick()
  assert.equal(hCopy.element('versionsCleanupConfirmTotal').textContent, '将删除 1 个版本，预计释放物理空间 120.0 MB（逻辑体积 500.0 MB）')
  assert.equal(
    hCopy.versionsPage.helpers.cleanupResultText({ removed: [{ version: '0.3.2-copy', bytes: 500 * MiB }], failed: [], freedBytes: 500 * MiB, freedPhysicalBytes: 120 * MiB }),
    '已清理 1 个版本，实际释放物理空间 120.0 MB（逻辑体积 500.0 MB）',
  )

  // 3) 设置 tab 外围缓存摘要检测与一键清理
  let cacheState = {
    ok: true,
    totalBytes: 30 * MiB,
    totalFiles: 12,
    items: [
      { key: 'electron-cache', label: '浏览器缓存', bytes: 20 * MiB, files: 8 },
      { key: 'pnpm-cache', label: 'pnpm 下载缓存', bytes: 10 * MiB, files: 4 },
    ],
  }
  const hCache = harness({
    overview: sampleM2Overview(),
    routes: {
      getJson: async (url) => {
        if (url === '/api/versions/peripheral-cache') return cacheState
        return undefined
      },
      post: async (url) => {
        if (url === '/api/versions/peripheral-cache/cleanup') {
          cacheState = { ok: true, totalBytes: 2 * MiB, totalFiles: 1, items: [{ key: 'electron-cache', label: '浏览器缓存', bytes: 2 * MiB, files: 1 }] }
          return { ok: true, freedBytes: 28 * MiB, removedFiles: 11, skippedFiles: 1, skippedBytes: 2 * MiB, after: cacheState }
        }
        throw new Error(`unexpected POST ${url}`)
      },
    },
  })
  hCache.versionsPage.load()
  await hCache.flush()
  hCache.versionsPage.setTab('settings')
  await hCache.flush()
  assert.match(hCache.element('versionsCacheSummary').textContent, /可清理 30\.0 MB（浏览器缓存 20\.0 MB · pnpm 下载缓存 10\.0 MB）/)
  assert.equal(hCache.element('versionsCacheCleanBtn').disabled, false)

  hCache.element('versionsCacheCleanBtn').onclick()
  await hCache.flush()
  await hCache.flush()
  assert.equal(hCache.element('versionsCacheResult').hidden, false)
  assert.equal(hCache.element('versionsCacheResult').textContent, '已清理外围缓存，释放 28.0 MB（跳过 1 个正在占用的文件）')
  assert.match(hCache.element('versionsCacheSummary').textContent, /可清理 2\.0 MB/)
})
