import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

const page = readFileSync(new URL('../src/public/environments-page.js', import.meta.url), 'utf8')
const plugin = { name: 'demo', spec: '1.0.0', upgradable: true, versionEditable: true }
const t = (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, key) => values[key] ?? '')

test('插件详情：版本选择位于标题下方、标签栏上方，不随信息面板隐藏', () => {
  const html = readFileSync(new URL('../src/public/index.html', import.meta.url), 'utf8')
  const head = html.indexOf('class="tool-detail-head"')
  const version = html.indexOf('id="pluginVersionSection"')
  const tabs = html.indexOf('id="toolDetailTabsBar"')
  const info = html.indexOf('id="toolDetailInfoPane"')
  assert.ok(head >= 0 && head < version && version < tabs, '版本选择应在标题和标签栏之间')
  assert.ok(html.lastIndexOf('id="pluginVersionSection"') < info, '信息面板内不应包含版本选择')
})

function render(plugins, updates) {
  const upgrade = {
    hidden: true, dataset: {}, textContent: '',
    setAttribute(name, value) { this[name] = String(value) },
    removeAttribute(name) { delete this[name] },
  }
  const el = { plugins: { querySelectorAll: () => [] }, upgrade }
  const row = page.match(/function pluginRow\([\s\S]*?\n  }/)[0]
  const start = page.indexOf('const searchQuery =', page.indexOf('function renderView('))
  const end = page.indexOf("el.plugins.querySelectorAll('[data-upgrade-plugin]')", start)
  assert.ok(start >= 0 && end > start)
  vm.runInNewContext(`${row}\n${page.slice(start, end)}`, {
    el, plugins, env: { id: 'work', plugins }, pluginUpdates: updates ? { work: updates } : {},
    busy: false, LOCAL_ORIGIN: 'local', escapeHtml: String,
    t,
  })
  return el
}

test('已安装插件：可编辑版本显示带 Lucide 图标的版本按钮', () => {
  const buttons = render([plugin]).plugins.innerHTML.match(/<button\b[^>]*>[\s\S]*?<\/button>/g) || []
  const badge = buttons.find((button) => button.includes(plugin.spec))
  assert.ok(badge, '版本号应可点击')
  assert.match(badge, /<use [^>]*href="\/icons\.svg#lucide-/)
})

test('已安装插件：清单版本还没装上时，徽标显示磁盘版本并标出待安装的清单版本', () => {
  const drift = { ...plugin, spec: '2.0.0', current: '1.0.0', pendingInstall: true }
  const html = render([drift]).plugins.innerHTML
  const badge = (html.match(/<button\b[^>]*>[\s\S]*?<\/button>/g) || []).find((button) => button.includes('data-plugin-version'))
  assert.ok(badge, '版本号应可点击')
  assert.match(badge, />1\.0\.0</, '徽标显示磁盘上实际装着的版本，不能跟着清单冒充已升级')
  assert.match(html, /plugin-pending-version[^>]*>（清单 2\.0\.0 待安装）</, '把还等着装的清单版本标出来')
})

test('已安装插件：只读版本保留纯文本', () => {
  const html = render([{ ...plugin, versionEditable: false, upgradable: false, official: true }]).plugins.innerHTML
  assert.match(html, /<span[^>]*>1\.0\.0<\/span>/)
  assert.doesNotMatch(html, /<button\b/)
})

test('批量升级图标：检查前可用，仅在有更新时提示数量', () => {
  const plugins = [plugin, { ...plugin, name: 'other' }]
  const label = '把所有插件升级到最新'
  for (const [updates, expected] of [
    [undefined, label],
    [{}, label],
    [{ demo: { available: true, latest: '2.0.0' } }, label + '（1 个可更新）'],
  ]) {
    const button = render(plugins, updates).upgrade
    assert.equal(button.hidden, false)
    assert.equal(button.disabled, false)
    assert.equal(button.textContent, '')
    assert.equal(button.title, expected)
    assert.equal(button['aria-label'], expected)
  }
})

function updatePage(item, result) {
  const env = { id: 'work', plugins: [item] }
  const notices = []
  const ctx = {
    opened: () => env, openedId: env.id, environments: [env], pluginUpdates: {},
    busy: false, checkingPlugins: false, renderView() {}, post: typeof result === 'function' ? result : () => result,
    notify: (...args) => notices.push(args.join('\n')), t,
  }
  const start = page.indexOf('function recordPluginUpgrade(')
  const end = page.indexOf('if (el.checkPluginUpdates)', start)
  assert.ok(start >= 0 && end > start)
  vm.runInNewContext(page.match(/const exactVersionSpec = .*/)[0] + '\n' + page.slice(start, end), ctx)
  return { ...ctx, notices }
}

const automatic = { silent: true, targetId: 'work' }
const unknown = { ...plugin, spec: '^1.0.0', upgradable: false, current: '' }
const skipped = { updates: {}, failed: [], skipped: [unknown.name] }

test('手动检查：只有无法确定已安装版本的插件时，点名提示跳过而非全部最新', async () => {
  const ctx = updatePage(unknown, skipped)
  await ctx.checkPluginUpdates()
  const text = ctx.notices.join('\n')
  assert.match(text, /已跳过 demo：无法确定已安装版本/)
  assert.doesNotMatch(text, /都已经是最新版本/)
})

test('自动检查：跳过未知版本时不发通知', async () => {
  const ctx = updatePage(unknown, skipped)
  await ctx.checkPluginUpdates(automatic)
  assert.deepEqual(ctx.notices, [])
})

test('自动检查与手动检查重叠：自动检查先完成不通知，手动检查仍提示跳过', async () => {
  const first = Promise.withResolvers()
  const second = Promise.withResolvers()
  const responses = [first.promise, second.promise]
  const ctx = updatePage(unknown, () => responses.shift())
  const silent = ctx.checkPluginUpdates(automatic)
  const manual = ctx.checkPluginUpdates()
  first.resolve(skipped)
  await silent
  assert.deepEqual(ctx.notices, [])
  second.resolve(skipped)
  await manual
  assert.equal(ctx.notices.length, 1)
  assert.match(ctx.notices[0], /已跳过 demo：无法确定已安装版本/)
})

test('手动检查：旧核心没有 versionEditable 和 skipped 时仍提示全部最新', async () => {
  const { name, spec, upgradable } = plugin
  const updates = { [name]: { current: spec, latest: spec, available: false } }
  const ctx = updatePage({ name, spec, upgradable }, { updates, failed: [] })
  await ctx.checkPluginUpdates()
  assert.deepEqual(ctx.pluginUpdates.work, updates)
  assert.match(ctx.notices.join('\n'), /都已经是最新版本/)
})

for (const success of [false, true]) {
  test(`首次自动检查尚未返回：${success ? '升级成功后丢弃旧结果，改按磁盘重查' : '升级查询失败后保留检查结果'}`, async () => {
    const stale = Promise.withResolvers()
    const fresh = Promise.withResolvers()
    const responses = [stale.promise, fresh.promise]
    let calls = 0
    const ctx = updatePage(plugin, () => {
      calls += 1
      return responses.shift()
    })
    const pending = ctx.checkPluginUpdates(automatic)
    const change = { name: plugin.name, from: plugin.spec, to: '2.0.0' }
    ctx.recordPluginUpgrade('work', {
      upgraded: success ? [change] : [],
      failed: success ? [] : [{ name: plugin.name, error: '查询超时' }],
    })
    const update = { current: change.from, latest: change.to, available: true }
    stale.resolve({ updates: { demo: update }, failed: [], skipped: [] })
    await pending
    if (!success) {
      assert.deepEqual({ ...ctx.pluginUpdates.work.demo }, update, '一次都没改成，在途的检查结果要留着')
      assert.equal(calls, 1, '没改成就不再查一遍')
      return
    }
    // 升级真的动了磁盘：缓存不手工写成「已是最新」，而是按服务端重查的结果来
    const after = { current: change.to, latest: change.to, available: false }
    fresh.resolve({ updates: { demo: after }, failed: [], skipped: [] })
    await fresh.promise
    await Promise.resolve()
    assert.equal(calls, 2, '升级成功后按服务端重查一次')
    assert.deepEqual({ ...ctx.pluginUpdates.work.demo }, after)
  })
}
