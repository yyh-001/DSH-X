import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

const page = readFileSync(new URL('../src/public/environments-page.js', import.meta.url), 'utf8')
const plugin = { name: 'demo', spec: '1.0.0', upgradable: true, versionEditable: true }

test('插件详情：版本选择位于标题下方、标签栏上方，不随信息面板隐藏', () => {
  const html = readFileSync(new URL('../src/public/index.html', import.meta.url), 'utf8')
  const head = html.indexOf('class="tool-detail-head"')
  const version = html.indexOf('id="pluginVersionSection"')
  const tabs = html.indexOf('id="toolDetailTabsBar"')
  const info = html.indexOf('id="toolDetailInfoPane"')
  assert.ok(head >= 0 && head < version && version < tabs, '版本选择应在标题和标签栏之间')
  assert.ok(html.lastIndexOf('id="pluginVersionSection"') < info, '信息面板内不应包含版本选择')
})

function render(plugins, updates = {}) {
  const el = { plugins: { querySelectorAll: () => [] }, upgrade: { hidden: true } }
  const row = page.match(/function pluginRow\([\s\S]*?\n  }/)[0]
  const start = page.indexOf('const searchQuery =', page.indexOf('function renderView('))
  const end = page.indexOf("el.plugins.querySelectorAll('[data-upgrade-plugin]')", start)
  assert.ok(start >= 0 && end > start)
  vm.runInNewContext(`${row}\n${page.slice(start, end)}`, {
    el, plugins, env: { id: 'work', plugins }, pluginUpdates: { work: updates },
    busy: false, LOCAL_ORIGIN: 'local', escapeHtml: String,
    t: (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, key) => values[key] ?? ''),
  })
  return el
}

test('已安装插件：可编辑版本显示带 Lucide 图标的版本按钮', () => {
  const buttons = render([plugin]).plugins.innerHTML.match(/<button\b[^>]*>[\s\S]*?<\/button>/g) || []
  const badge = buttons.find((button) => button.includes(plugin.spec))
  assert.ok(badge, '版本号应可点击')
  assert.match(badge, /<use [^>]*href="\/icons\.svg#lucide-/)
})

test('已安装插件：只读版本保留纯文本', () => {
  const html = render([{ ...plugin, versionEditable: false, upgradable: false, official: true }]).plugins.innerHTML
  assert.match(html, /<span[^>]*>1\.0\.0<\/span>/)
  assert.doesNotMatch(html, /<button\b/)
})

test('全部升级到最新：检查前可用，检查后显示可升级数量', () => {
  const plugins = [plugin, { ...plugin, name: 'other' }]
  const before = render(plugins).upgrade
  assert.equal(before.hidden, false)
  assert.equal(before.disabled, false)
  assert.match(before.textContent || before.innerHTML || '', /全部升级到最新/)
  const after = render(plugins, { demo: { available: true, latest: '2.0.0' } }).upgrade
  assert.equal(after.hidden, false)
  assert.match(after.textContent || after.innerHTML || '', /全部升级到最新.*1/)
})
