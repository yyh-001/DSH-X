import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const html = read('../src/public/index.html')
const css = read('../src/public/launcher.css')
const pageScript = read('../src/public/app-market-page.js')

function createElement(id = '') {
  const classes = new Set()
  const attrs = {}
  const listeners = {}
  const el = {
    id,
    value: '',
    checked: false,
    disabled: false,
    hidden: false,
    textContent: '',
    placeholder: '',
    _innerHTML: '',
    dataset: {},
    style: {},
    files: [],
    classList: {
      add: (...names) => names.forEach((n) => classes.add(n)),
      remove: (...names) => names.forEach((n) => classes.delete(n)),
      contains: (n) => classes.has(n),
      toggle: (n, force) => {
        if (force === undefined) {
          if (classes.has(n)) classes.delete(n)
          else classes.add(n)
        } else if (force) classes.add(n)
        else classes.delete(n)
      },
    },
    setAttribute(name, value) { attrs[name] = String(value) },
    getAttribute: (name) => attrs[name] ?? null,
    removeAttribute(name) { delete attrs[name] },
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn) },
    async dispatch(type, event = {}) {
      for (const fn of listeners[type] || []) await fn(event)
    },
    closest: () => createElement(),
    querySelectorAll: () => [],
    get innerHTML() { return this._innerHTML },
    set innerHTML(val) { this._innerHTML = String(val) },
  }
  return el
}

test('主页保留应用列表；应用市场改为弹窗列表，不再有整页视图', () => {
  assert.doesNotMatch(html, /<nav class="primary-nav" id="primaryNav"/)
  assert.doesNotMatch(html, /data-primary-tab=/)
  assert.doesNotMatch(html, /id="launchHomeBar"/)
  assert.doesNotMatch(html, /id="launchViewGrid"/)
  assert.doesNotMatch(html, /id="launchViewList"/)
  assert.doesNotMatch(html, /id="homeOpenMarket"/)
  assert.doesNotMatch(html, /id="homeImportApp"/)
  assert.doesNotMatch(html, /id="settingsOpenMarket"/)
  assert.match(html, /<div class="launch-presets" id="launchPresets"><\/div>/)
  assert.match(html, /id="launchAdd"/)
  assert.match(html, /id="launchViewMode"[\s\S]*?<option value="grid" data-i18n="宫格">宫格<\/option>[\s\S]*?<option value="list" data-i18n="列表" selected>列表<\/option>/)
  assert.match(html, /<div class="ask" id="appMarketDialog" hidden>/)
  assert.match(html, /<div class="ask-card app-modal-card app-market-card"[^>]*data-dialog-size="large"/)
  assert.match(html, /id="appMarketClose"/)
  assert.match(html, /id="appMarketSearch"/)
  assert.match(html, /id="appMarketImportBtn"/)
  assert.match(html, /id="appMarketRefreshBtn"/)
  assert.match(html, /id="appMarketCategories"/)
  assert.match(html, /class="app-market-list" id="appMarketGrid"/)
  assert.match(html, /id="appMarketError"/)
  assert.doesNotMatch(html, /id="pane-app-market"|class="app-market-grid"|id="appMarketBack"|showPane\('app-market'\)/)
  assert.match(html, /globalThis\.openAppMarketFromHome = async \(\) => \{[\s\S]*?ensureSubpageScript\('appMarket'\)[\s\S]*?appMarketUi\?\.open\?\.\(\)/)
  assert.match(html, /id="openAppMarketBtn"[^>]*title="打开应用市场"[^>]*>[\s\S]{0,260}?<span data-i18n="打开应用市场">打开应用市场<\/span>/)
  assert.match(html, /document\.getElementById\('openAppMarketBtn'\)\?\.addEventListener\('click', \(\) => \{ void globalThis\.openAppMarketFromHome\?\.\(\) \}\)/)
  assert.match(html, /id="openAppMarketRow"[\s\S]*?data-i18n="应用市场"/)
  assert.match(html, /<button class="launch-add" id="launchAdd" type="button" title="添加启动项" aria-label="添加启动项"/)
  assert.match(pageScript, /row\.onclick = \(event\) => \{[\s\S]*?openDetailDialog\(app\)/, '点击整行打开详情弹窗')
  assert.doesNotMatch(pageScript, /data-app-detail/, '列表行不再渲染详情按钮')
  assert.match(html, /id="appMarketUrl"/)
  assert.match(html, /id="appMarketUninstallRemoveData" type="checkbox"/)
  assert.doesNotMatch(html, /id="appMarketUninstallRemoveData"[^>]*checked/)
  assert.match(html, /appMarket:\s*'\/app-market-page\.js\?v=__APP_ASSET_VERSION__'/)
  assert.match(html, /setLaunchViewMode\(localStorage\.getItem\('dsh-x-launch-view'\) \|\| 'list'/, '主页视图记住上次选择，无偏好默认列表')
  assert.match(html, /launchViewModeEl\?\.addEventListener\('change'/, '设置常规里的主页视图即时生效')
  assert.doesNotMatch(html, /launch-more|data-launch-menu|data-pane="launches"|pane-launches|data-i18n="运行管理"/)
  assert.doesNotMatch(html, /'app-market':\s*\(\)\s*=>|\.loadLazyPane\?\.\('app-market'\)|'app-market':\s*'appMarket'/, '整页面板加载链路已移除')
  assert.match(html, /trapPackDialog\(appMarketDialogEl, \(\) => \{ void globalThis\.appMarketUi\?\.close\?\.\(\) \}\)/, '弹窗支持遮罩点击与 Esc 关闭')

  assert.doesNotMatch(css, /\.primary-nav\s*\{/)
  assert.doesNotMatch(css, /\.launch-home-bar\s*\{/)
  assert.doesNotMatch(css, /\.launch-more\s*\{/)
  assert.doesNotMatch(css, /\.launch-manage-list\s*\{/)
  assert.doesNotMatch(css, /main\.app-market-open/)
  assert.doesNotMatch(css, /\.app-market-page\s*\{/)
  assert.doesNotMatch(css, /\.app-market-grid\s*\{/)
  assert.doesNotMatch(css, /\.app-card\s*\{/)
  assert.match(css, /\.launch-presets\[data-view="grid"\]\s*\{[^}]*grid-template-columns:\s*repeat\(auto-fill,\s*minmax\(96px,\s*1fr\)\)/)
  assert.match(css, /\.launch-presets\[data-view="grid"\] \.launch-app-icon\s*\{[^}]*width:\s*62px;[^}]*height:\s*62px/)
  assert.match(css, /\.launch-presets\[data-view="grid"\] \.launch-actions\s*\{[^}]*display:\s*none/)
  assert.match(css, /\.launch-presets\[data-view="grid"\] \.launch-preset\.is-menu-open \.launch-actions\s*\{\s*display:\s*flex;\s*\}/)
  assert.match(css, /\.app-market-card\s*\{/)
  assert.match(css, /\.app-market-list\s*\{[^}]*display:\s*flex;[^}]*flex-direction:\s*column/)
  assert.match(css, /\.app-market-row\s*\{[^}]*display:\s*flex/)
  assert.match(css, /\.app-market-row-icon\s*\{/)
  assert.match(css, /\.app-market-row-desc\s*\{/)
  assert.match(css, /\.app-market-row-actions\s*\{/)
  assert.match(css, /\.app-market-row-actions:empty \{ display: none; \}/)
  assert.match(css, /#openAppMarketBtn \{[^}]*height: var\(--control-height\);[^}]*border-radius: var\(--control-radius\)/)
})

test('app-market-page.js 沙箱演练：列表渲染、安装确认与进度、卸载默认不清理数据、脱敏导出与两阶段导入', async () => {
  const ids = [
    'appMarketDialog', 'appMarketClose', 'appMarketError',
    'appMarketGrid', 'appMarketCategories', 'appMarketSearch', 'appMarketRefreshBtn',
    'appMarketImportBtn', 'appMarketSourceHint', 'appMarketEmpty',
    'appMarketDetailDialog', 'appMarketDetailClose', 'appMarketDetailTitle', 'appMarketDetailBody', 'appMarketDetailActions',
    'appMarketInstallDialog', 'appMarketInstallClose', 'appMarketInstallForm', 'appMarketInstallTitle',
    'appMarketInstallSummary', 'appMarketInstallName', 'appMarketInstallProfile', 'appMarketInstallDshBox',
    'appMarketInstallAutoDsh', 'appMarketInstallPlugins', 'appMarketInstallReqs', 'appMarketInstallProgress',
    'appMarketInstallProgressBar', 'appMarketInstallProgressText', 'appMarketInstallError',
    'appMarketInstallCancel', 'appMarketInstallSubmit',
    'appMarketUninstallDialog', 'appMarketUninstallClose', 'appMarketUninstallTitle', 'appMarketUninstallDesc',
    'appMarketUninstallRemoveData', 'appMarketUninstallError', 'appMarketUninstallCancel', 'appMarketUninstallConfirm',
    'appMarketExportDialog', 'appMarketExportClose', 'appMarketExportForm', 'appMarketExportName',
    'appMarketExportVersion', 'appMarketExportCategory', 'appMarketExportSummary', 'appMarketExportNotes',
    'appMarketExportMeta', 'appMarketExportPreview', 'appMarketExportError', 'appMarketExportCopy',
    'appMarketExportDownload', 'appMarketExportSubmit',
    'appMarketImportDialog', 'appMarketImportClose', 'appMarketImportFile', 'appMarketImportText',
    'appMarketImportInspectBtn', 'appMarketImportPreview', 'appMarketImportName', 'appMarketImportProfile',
    'appMarketImportAutoDshWrap', 'appMarketImportAutoDsh', 'appMarketImportError',
    'appMarketImportCancel', 'appMarketImportApplyBtn',
  ]
  const nodes = Object.fromEntries(ids.map((id) => [id, createElement(id)]))
  nodes.appMarketDialog.hidden = true
  nodes.appMarketError.hidden = true
  // 模拟勾选框与输入框的父容器
  const autoDshWrap = createElement('autoDshWrap')
  nodes.appMarketInstallAutoDsh.closest = () => autoDshWrap
  const importFieldsWrap = createElement('importFieldsWrap')
  nodes.appMarketImportName.closest = () => importFieldsWrap

  const posts = []
  const notices = []
  const shownPanes = []
  const sampleApp = {
    id: 'dsh-cc',
    version: '1.0.0',
    displayName: 'dsh-cc',
    displaySummary: 'Claude Code workflow',
    displayDescription: 'Full coding stack',
    category: 'coding',
    categoryTitle: '编程工作流',
    icon: 'lucide-code-xml',
    author: 'dsh-cc',
    dshVersion: '>=0.3.0-rc.4',
    prerelease: true,
    installed: false,
    installedPresets: [],
    updateAvailable: false,
    dshCompatibleLocal: true,
    localDshVersion: '0.3.0-rc.4',
    plugins: [{ name: '@dsh-cc/bundle-web', spec: '0.9.8-rc.2', bundle: true }],
    requirements: { keys: [], externalApps: [], displayNotes: 'Pre-release note' },
  }

  const context = vm.createContext({
    document: {
      getElementById: (id) => nodes[id] || null,
      createElement: () => ({ click() {}, remove() {} }),
      body: { appendChild() {} },
    },
    URL: { createObjectURL: () => 'blob:fake', revokeObjectURL() {} },
    Blob: class { constructor(parts) { this.parts = parts } },
    URLSearchParams,
    setTimeout,
    clearTimeout,
    t: (zh, vars) => Object.entries(vars || {}).reduce((acc, [k, v]) => acc.replaceAll(`{${k}}`, String(v)), zh),
    escapeHtml: (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]),
    showDialog: (d) => { d.hidden = false },
    hideDialog: (d) => { d.hidden = true },
    notify: (msg) => notices.push(msg),
    notifyError: (err) => notices.push(String(err)),
    showPane: (pane) => shownPanes.push(pane),
    getJson: async (url) => {
      assert.match(url, /^\/api\/app-market\?/)
      return {
        source: 'builtin',
        updatedAt: '2026-12-20',
        error: '',
        categories: [{ id: 'coding', title: '编程工作流', count: 1 }],
        apps: [sampleApp],
        allCount: 1,
      }
    },
    post: async (url, body) => {
      posts.push({ url, body })
      if (url === '/api/app-market/uninstall') return { ok: true }
      if (url === '/api/app-market/export') {
        return { ok: true, filename: 'ds-bot.app.json', appJson: { schemaVersion: 1, id: 'ds-bot', plugins: [{ name: 'ds-bot', spec: '0.4.14', bundle: true }] }, warnings: [] }
      }
      if (url === '/api/app-market/import/inspect') {
        return {
          ok: true,
          token: 'tok-123',
          app: sampleApp,
          dsh: { wanted: '>=0.3.0-rc.4', version: '0.3.0-rc.4', installed: true },
          suggestedProfile: 'app-dsh-cc',
          risks: ['来源：本地导入'],
          warnings: [],
          errors: [],
        }
      }
      if (url === '/api/app-market/import/apply') {
        return { ok: true, preset: { id: 'p1', name: 'dsh-cc' } }
      }
      return { ok: true }
    },
  })
  context.globalThis = context
  vm.runInContext(pageScript, context)

  // 1. 打开应用市场弹窗并加载列表（列表样式，不再是图标网格）
  await context.appMarketUi.open()
  assert.equal(nodes.appMarketDialog.hidden, false, '打开应用市场弹窗')
  assert.match(nodes.appMarketGrid.innerHTML, /dsh-cc/)
  assert.match(nodes.appMarketGrid.innerHTML, /预发布/)
  assert.match(nodes.appMarketGrid.innerHTML, /<div class="app-market-row"[^>]*data-app-row="dsh-cc"/)
  assert.match(nodes.appMarketGrid.innerHTML, /data-app-install="dsh-cc"/)
  assert.doesNotMatch(nodes.appMarketGrid.innerHTML, /data-app-detail/, '列表行只有安装/更新操作，不再有详情按钮')
  assert.match(nodes.appMarketGrid.innerHTML, /<strong class="app-market-row-name">dsh-cc<\/strong>/)
  assert.match(nodes.appMarketGrid.innerHTML, /app-market-row-desc/)
  assert.match(nodes.appMarketGrid.innerHTML, /app-market-row-meta/)
  assert.match(nodes.appMarketGrid.innerHTML, /1 个插件/)
  assert.doesNotMatch(nodes.appMarketGrid.innerHTML, /class="app-card"|app-card-summary|app-card-actions/)
  assert.match(nodes.appMarketSourceHint.textContent, /内置兜底清单/)

  // 已安装且有更新：行内显示徽章 + 「更新配方」按钮，不再显示「安装」
  sampleApp.installed = true
  sampleApp.updateAvailable = true
  sampleApp.installedPresets = [{ id: 'preset-1', name: 'dsh-cc' }]
  await context.appMarketUi.load()
  assert.match(nodes.appMarketGrid.innerHTML, /有更新/)
  assert.match(nodes.appMarketGrid.innerHTML, /data-app-update="preset-1"/)
  assert.match(nodes.appMarketGrid.innerHTML, /更新配方/)
  assert.doesNotMatch(nodes.appMarketGrid.innerHTML, /data-app-install="dsh-cc"/)
  assert.doesNotMatch(nodes.appMarketGrid.innerHTML, /data-app-detail/, '已安装行同样不渲染详情按钮')
  // 已安装且无更新：行内没有操作按钮，但仍可点整行看详情
  sampleApp.updateAvailable = false
  await context.appMarketUi.load()
  assert.doesNotMatch(nodes.appMarketGrid.innerHTML, /data-app-install|data-app-update|data-app-detail/)
  assert.match(nodes.appMarketGrid.innerHTML, /class="app-market-row"[^>]*data-app-row="dsh-cc"/)

  // 2. SSE 进度更新
  context.onAppMarketProgress({ phase: 'install', done: 50, total: 100 })
  assert.equal(nodes.appMarketInstallProgress.hidden, false)
  assert.equal(nodes.appMarketInstallProgressBar.style.width, '50%')
  context.onAppMarketProgress({ phase: 'idle' })
  assert.equal(nodes.appMarketInstallProgress.hidden, true)

  // 3. 卸载确认框：默认不勾选清理数据
  context.appMarketUi.openUninstallDialog({ id: 'preset-1', name: 'DS-Bot' })
  assert.equal(nodes.appMarketUninstallDialog.hidden, false)
  assert.equal(nodes.appMarketUninstallRemoveData.checked, false, '卸载默认不能勾选清理专属配置目录')
  await nodes.appMarketUninstallConfirm.dispatch('click')
  assert.deepEqual(JSON.parse(JSON.stringify(posts.at(-1))), { url: '/api/app-market/uninstall', body: { presetId: 'preset-1', removeData: false } })

  // 4. 脱敏导出
  context.appMarketUi.openExportDialog({ id: 'preset-1', name: 'DS-Bot', sourceAppVersion: '1.0.0' })
  await nodes.appMarketExportForm.dispatch('submit', { preventDefault() {} })
  assert.equal(posts.at(-1).url, '/api/app-market/export')
  assert.equal(nodes.appMarketExportPreview.hidden, false)
  assert.equal(nodes.appMarketExportDownload.hidden, false)

  // 5. 两阶段本地导入
  context.appMarketUi.openImportDialog()
  nodes.appMarketImportText.value = JSON.stringify({ schemaVersion: 1 })
  await nodes.appMarketImportInspectBtn.dispatch('click')
  assert.equal(posts.at(-1).url, '/api/app-market/import/inspect')
  assert.match(nodes.appMarketImportPreview.innerHTML, /导入前风险确认/)
  assert.equal(nodes.appMarketImportApplyBtn.disabled, false)
  await nodes.appMarketImportApplyBtn.dispatch('click')
  assert.deepEqual(JSON.parse(JSON.stringify(posts.at(-1))), {
    url: '/api/app-market/import/apply',
    body: { token: 'tok-123', name: 'dsh-cc', profile: '', autoInstallDsh: false },
  })
  assert.equal(shownPanes.includes('control'), false, '弹窗内操作不再跳转整页')
  await context.appMarketUi.close()
  assert.equal(nodes.appMarketDialog.hidden, true, '关闭按钮/关闭接口收掉弹窗')
})
