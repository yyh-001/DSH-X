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

test('index.html 与 launcher.css 具备三段式主导航、宫格/列表切换、应用市场面板与常规设置项', () => {
  assert.match(html, /<nav class="primary-nav" id="primaryNav"/)
  assert.match(html, /data-primary-tab="apps"[\s\S]*?我的应用/)
  assert.match(html, /data-primary-tab="market"[\s\S]*?应用市场/)
  assert.match(html, /data-primary-tab="manage"[\s\S]*?管理/)
  assert.match(html, /id="launchViewGrid"[^>]*data-launch-view="grid"/)
  assert.match(html, /id="launchViewList"[^>]*data-launch-view="list"/)
  assert.match(html, /<section class="pane" id="pane-app-market">/)
  assert.match(html, /id="appMarketUrl"/)
  assert.match(html, /id="appMarketUninstallRemoveData" type="checkbox"/)
  assert.doesNotMatch(html, /id="appMarketUninstallRemoveData"[^>]*checked/)
  assert.match(html, /appMarket:\s*'\/app-market-page\.js\?v=__APP_ASSET_VERSION__'/)

  assert.match(css, /\.primary-nav\s*\{/)
  assert.match(css, /\.launch-presets\[data-view="grid"\]\s*\{/)
  assert.match(css, /main\.app-market-open \.settings-nav\s*\{\s*display:\s*none;\s*\}/)
  assert.match(css, /@media \(max-width: 760px\)[\s\S]*?\.app-market-grid/)
})

test('app-market-page.js 沙箱演练：列表渲染、安装确认与进度、卸载默认不清理数据、脱敏导出与两阶段导入', async () => {
  const ids = [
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

  // 1. 加载应用市场列表
  await context.appMarketUi.load()
  assert.match(nodes.appMarketGrid.innerHTML, /dsh-cc/)
  assert.match(nodes.appMarketGrid.innerHTML, /预发布/)
  assert.match(nodes.appMarketSourceHint.textContent, /内置兜底清单/)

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
  assert.equal(shownPanes.at(-1), 'control')
})
