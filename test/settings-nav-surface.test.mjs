import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import { internalTabs } from './helpers/internal-tabs-dom.mjs'

// 跑页面里真实的面板切换代码（左侧导航背板、齿轮、品牌回主页），只替换 DOM 与观察器。
const html = readFileSync(new URL('../src/public/index.html', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const start = html.indexOf('    let paneMotionToken = 0')
const end = html.indexOf('\n    function versionNames(')
assert.ok(start > 0 && end > start, '找不到面板切换那段脚本')
const source = html.slice(start, end)
const css = readFileSync(new URL('../src/public/launcher.css', import.meta.url), 'utf8')

function harness({ from = 'control', category = 'general' } = {}) {
  const animations = []
  const resizeObservers = [], mutationObservers = []
  const element = (id, props = {}) => {
    const classes = new Set(), attrs = {}
    return {
      id, dataset: {}, style: {}, hidden: false, title: '', offsetParent: {},
      offsetLeft: 0, offsetTop: 0, offsetWidth: 0, offsetHeight: 0,
      classList: {
        contains: (name) => classes.has(name),
        add: (...names) => names.forEach((name) => classes.add(name)),
        remove: (...names) => names.forEach((name) => classes.delete(name)),
        toggle(name, on) { if (on ?? !classes.has(name)) classes.add(name); else classes.delete(name) },
      },
      setAttribute(name, value) { attrs[name] = String(value) },
      getAttribute: (name) => attrs[name] ?? null,
      removeAttribute(name) { delete attrs[name] },
      querySelector: () => null,
      animate() { animations.push(id); return { finished: Promise.resolve(), cancel() {} } },
      ...props,
    }
  }
  const navItem = (pane, cat, top) => {
    const item = element(`nav-${cat || pane}`, { offsetLeft: 14, offsetTop: top, offsetWidth: 188, offsetHeight: 40 })
    item.dataset.pane = pane
    if (cat) item.dataset.category = cat
    return item
  }
  const navItems = [navItem('control', '', 14), navItem('settings', 'general', 98), navItem('remote', '', 222), navItem('settings', 'appearance', 264)]
  const navGroup = element('nav-group')
  const navRoot = element('nav', { querySelectorAll: () => [navGroup, ...navItems] })
  const pill = element('pill')
  const panes = ['control', 'settings', 'remote'].map((name) => element(`pane-${name}`))
  panes[0].querySelector = () => element('rows')
  panes.find((pane) => pane.id === `pane-${from}`).classList.add('active')
  const root = element('root'), brand = element('brandHome'), gear = element('settingsEntry')
  // internal-tabs.js 暴露的桥：covering = 用户要看 dsh 标签，hidden = 外壳此刻真盖着管理页
  const tab = { covering: false, hidden: false, requests: [] }
  const window = {
    addEventListener() {},
    internalTabs: {
      covering: () => tab.covering,
      hidden: () => tab.hidden,
      showManager() { if (tab.covering) { tab.covering = false; tab.requests.push('manager') } },
    },
  }
  const notify = () => window.onInternalTabsChange?.()
  const cover = () => { tab.covering = tab.hidden = true; notify() }
  const uncover = () => { tab.covering = tab.hidden = false; notify() }
  const ids = { brandHome: brand, settingsEntry: gear }
  for (const pane of panes) ids[pane.id] = pane
  const context = vm.createContext({
    document: {
      documentElement: root,
      body: element('body'),
      getElementById: (id) => ids[id],
      querySelector: (selector) => selector === '.settings-nav' ? navRoot : selector === '.nav-pill' ? pill
        : selector === '.pane.active' ? panes.find((pane) => pane.classList.contains('active')) : null,
    },
    window,
    ResizeObserver: class {
      constructor(callback) { this.callback = callback; this.targets = new Set(); resizeObservers.push(this) }
      observe(target) { this.targets.add(target) }
      unobserve(target) { this.targets.delete(target) }
      disconnect() { this.targets.clear() }
    },
    MutationObserver: class {
      constructor(callback) { this.callback = callback; this.targets = new Set(); mutationObservers.push(this) }
      observe(target) { this.targets.add(target) }
      disconnect() { this.targets.clear() }
    },
    getComputedStyle: () => ({ display: 'block' }),
    requestAnimationFrame: () => 0,
    matchMedia: () => ({ matches: false }),
    t: (text) => text,
    mainViewEl: element('main'), gearEl: gear, navItems, panes,
    currentPane: from, currentSettingsCategory: category,
    settingsCategories: { general: ['常规', ''], appearance: ['外观', ''] },
    settingsSections: [], settingsTitleEl: element('title'), settingsSubtitleEl: element('subtitle'), paneLoaders: {},
  })
  vm.runInContext(source, context)
  // 浏览器只给尺寸真的变了的被观察元素回调；这里同样只叫醒观察着 target 的那几个。
  const resized = (target) => {
    const hits = resizeObservers.filter((observer) => observer.targets.has(target))
    for (const observer of hits) observer.callback([{ target }], observer)
    return hits.length
  }
  const shown = () => panes.find((pane) => pane.classList.contains('active')).id
  return { context, navItems, pill, root, gear, brand, animations, resized, shown, tab, cover, uncover }
}

test('字号变了导航条目跟着重排，选中背板重新量位置，不等用户再点侧栏', async () => {
  const h = harness()
  await h.context.showPane('settings', 'appearance')
  const appearance = h.navItems[3]
  assert.equal(h.pill.style.transform, 'translate3d(14px, 264px, 0)')
  // 调大字号：窗口尺寸没变，但条目自己变高、往下挪了（真实窗口里量到的是 264/40 → 271/41）
  appearance.offsetTop = 271
  appearance.offsetHeight = 41
  assert.ok(h.resized(appearance) > 0, '导航条目的尺寸变化要能叫醒背板重新定位')
  assert.equal(h.pill.style.transform, 'translate3d(14px, 271px, 0)', '背板跟到条目的新位置')
  assert.equal(h.pill.style.height, '41px', '背板跟到条目的新高度')
  assert.equal(h.pill.classList.contains('instant'), true, '重排是直接落位，不从旧位置滑过去')
})

test('设置页上点 dsh 标签：设置页被盖住，齿轮不再显示为按下', async () => {
  const h = harness()
  await h.context.showPane('settings', 'general')
  assert.equal(h.gear.classList.contains('active'), true)
  h.cover()
  assert.equal(h.gear.classList.contains('active'), false, 'dsh 标签盖住时齿轮不高亮')
  assert.equal(h.gear.getAttribute('aria-pressed'), 'false')
  assert.equal(h.gear.title, '设置', '此时点齿轮是「打开设置」，不是「返回」')
  // 切回管理页：底下仍是设置页，齿轮恢复按下
  h.uncover()
  assert.equal(h.gear.classList.contains('active'), true)
  assert.equal(h.gear.getAttribute('aria-pressed'), 'true')
})

test('dsh 标签上点齿轮：外壳露出管理页之前就切到设置，不先闪一下主页', () => {
  const h = harness({ from: 'control' })
  h.cover()
  h.gear.onclick()
  // 同步断言：外壳收到 select 后一帧内就会露出管理页，切换不能等退场动画
  assert.equal(h.shown(), 'pane-settings', '点下去当场就是设置页')
  assert.deepEqual(h.animations, [], '被盖着时切换不播退场/入场动画，露出来的第一帧就是设置页')
  assert.deepEqual(h.tab.requests, ['manager'], '同时请外壳切回管理页')
})

test('设置页被 dsh 标签盖着时点齿轮：打开设置，而不是当成「返回」跳回主页', async () => {
  const h = harness({ from: 'settings' })
  h.cover()
  await h.gear.onclick()
  assert.equal(h.context.currentPane, 'settings')
  assert.equal(h.shown(), 'pane-settings')
})

test('dsh 标签上点品牌回主页：同样当场切换，不先露出底下的设置页', () => {
  const h = harness({ from: 'settings' })
  h.cover()
  h.brand.onclick()
  assert.equal(h.shown(), 'pane-control')
  assert.deepEqual(h.animations, [])
})

test('没有 dsh 标签时齿轮照旧在设置与主页之间切换', async () => {
  const h = harness({ from: 'control' })
  await h.gear.onclick()
  assert.equal(h.context.currentPane, 'settings')
  assert.equal(h.gear.classList.contains('active'), true)
  assert.ok(h.animations.length > 0, '正常切换保留动画')
  await h.gear.onclick()
  assert.equal(h.context.currentPane, 'control')
  assert.equal(h.gear.classList.contains('active'), false)
})

test('被盖着切进设置：给面板和 main 打上「已就位」标记，揭开时 motion.js 与导航滑入都不再补动画', async () => {
  const h = harness({ from: 'control' })
  const settings = h.context.panes.find((pane) => pane.id === 'pane-settings')
  h.cover()
  h.gear.onclick()
  assert.equal(settings.dataset.motionInstant, 'true', 'motion.js 据此跳过补淡入与卡片错峰')
  assert.equal(h.context.mainViewEl.classList.contains('pane-instant'), true, '导航滑入据此跳过')
  assert.match(css, /main\.pane-instant \.settings-nav \{ animation: none; \}/)
  // 揭开后在设置里切分类：标记要留着，摘掉会让 CSS 把导航滑入重播一遍
  h.uncover()
  await h.context.showPane('settings', 'appearance')
  assert.equal(h.context.mainViewEl.classList.contains('pane-instant'), true)
  // 回主页（导航收起）才清掉，下次正常进设置照旧滑入
  await h.context.showPane('control')
  assert.equal(h.context.mainViewEl.classList.contains('pane-instant'), false)
  await h.context.showPane('remote')
  const remote = h.context.panes.find((pane) => pane.id === 'pane-remote')
  assert.equal(remote.dataset.motionInstant, undefined, '正常切换不打标记')
})

/** 真实的 internal-tabs.js + 页面面板切换代码跑在同一个上下文里，按浏览器的方式派发点击。 */
function withTabs({ from = 'control', manager = false } = {}) {
  let panes, gear, brand, dialogOpen = false
  const mutations = []
  const h = internalTabs({
    reducedMotion: false,
    page({ context, Node, nodes, document, main }) {
      gear = nodes.settingsEntry = new Node()
      brand = nodes.brandHome = new Node()
      const navRoot = Object.assign(new Node(), { querySelectorAll: () => [] }), pill = new Node()
      panes = ['control', 'settings'].map((name) => Object.assign(new Node('pane'), { id: `pane-${name}` }))
      for (const pane of panes) nodes[pane.id] = pane
      panes.find((pane) => pane.id === `pane-${from}`).classList.add('active')
      // internal-tabs.js 靠 body 上的 MutationObserver 发现弹窗（.ask）开关
      context.MutationObserver = class { constructor(callback) { mutations.push(callback) } observe() {} }
      const base = document.querySelector
      document.querySelector = (selector) => selector === '.ask:not([hidden])' ? (dialogOpen ? new Node() : null)
        : selector === '.settings-nav' ? navRoot : selector === '.nav-pill' ? pill
        : selector === '.pane.active' ? panes.find((pane) => pane.classList.contains('active')) : base(selector)
      Object.assign(context, {
        mainViewEl: main, gearEl: gear, navItems: [], panes, currentPane: from, currentSettingsCategory: 'general',
        settingsCategories: { general: ['常规', ''] }, settingsSections: [], settingsTitleEl: new Node(), settingsSubtitleEl: new Node(),
        paneLoaders: {}, t: (text) => text, getComputedStyle: () => ({ display: 'block' }),
      })
      vm.runInContext(source, context)
    },
  })
  // 夹具起手是选中标签 a（管理页被盖着）；manager 表示从管理页本身开始
  if (manager) h.update({ active: '' })
  h.sent.length = 0
  h.metrics.animations = 0
  // 浏览器的派发：目标上先跑捕获监听，再跑 onclick；两种先后都试，结果必须一样
  const click = (node, captureFirst) => {
    const event = { target: node, detail: 1, preventDefault() {}, stopImmediatePropagation() {} }
    const capture = () => { for (const listener of node.listeners.click || []) listener(event) }
    if (captureFirst) capture()
    const result = node.onclick?.(event)
    if (!captureFirst) capture()
    return result
  }
  const selects = () => h.sent.filter((message) => message.action === 'select')
  const shown = () => panes.find((pane) => pane.classList.contains('active')).id
  const dialog = (open) => { dialogOpen = open; for (const callback of mutations) callback([]) }
  return { ...h, gear, brand, click, selects, shown, dialog }
}

for (const captureFirst of [true, false]) {
  test(`真实 internal-tabs.js：dsh 标签上点齿轮当场切到设置并请外壳切回管理页（${captureFirst ? '捕获监听先' : 'onclick 先'}）`, () => {
    const h = withTabs({ from: 'control' })
    h.click(h.gear, captureFirst)
    assert.equal(h.shown(), 'pane-settings')
    assert.equal(h.metrics.animations, 0, '被盖着的切换不播动画')
    assert.deepEqual(h.selects().map((message) => message.id), [''], '请外壳切回管理页')
    // 外壳回执后管理页露出来：齿轮按下
    h.update({ active: '', request: h.selects()[0].request })
    assert.equal(h.gear.classList.contains('active'), true)
    assert.equal(h.gear.attributes['aria-pressed'], 'true')
  })
}

test('真实 internal-tabs.js：点了 dsh 标签、外壳还没回执就点齿轮，仍是「打开设置」而不是「返回」', () => {
  const h = withTabs({ from: 'settings', manager: true })
  assert.equal(h.gear.classList.contains('active'), true)
  h.activate('b')
  assert.equal(h.gear.classList.contains('active'), false, '点下标签就按「标签在前」画齿轮，不等外壳回执')
  h.click(h.gear, true)
  assert.equal(h.context.currentPane, 'settings')
  assert.equal(h.shown(), 'pane-settings')
  assert.equal(h.metrics.animations, 0, '不能当成「返回主页」去播退场动画')
  assert.deepEqual(h.selects().map((message) => message.id), ['b', ''], '最后一次选择是管理页，标签不会再把设置盖住')
})

test('真实 internal-tabs.js：dsh 标签上开着弹窗时外壳露出管理页，齿轮按露出来的设置页画', () => {
  const h = withTabs({ from: 'settings' })
  assert.equal(h.gear.classList.contains('active'), false, '标签盖着设置页')
  h.dialog(true)
  assert.ok(h.sent.some((message) => message.action === 'overlay' && message.open === true), '请外壳收起标签')
  assert.equal(h.gear.classList.contains('active'), true, '弹窗期间看得见的是设置页，齿轮按下')
  assert.equal(h.context.window.internalTabs.hidden(), false, '弹窗期间管理页没被盖着，切面板照常播动画')
  h.dialog(false)
  assert.equal(h.gear.classList.contains('active'), false, '弹窗关了标签放回来，齿轮恢复')
})

test('换语言重画齿轮文案走 paintGear，不另写一份「返回 / 设置」判断', () => {
  const applyLang = html.slice(html.indexOf('    function applyLang() {'), html.indexOf('\n    }\n', html.indexOf('    function applyLang() {')))
  assert.match(applyLang, /\n\s+paintGear\(\)\n/)
  assert.doesNotMatch(applyLang, /'返回' : '设置'/, '齿轮文案只在 paintGear 里判断')
})
