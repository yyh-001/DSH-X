import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

// 跑页面里真实的分段胶囊定位代码（实例页插件 / MCP / 技能那三组子页签），只替换 DOM 与观察器。
const html = readFileSync(new URL('../src/public/index.html', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const helper = html.match(/\n( {4}function followLayout\([\s\S]*?\n {4}\}\n)/)?.[1] || ''
const start = html.indexOf('    globalThis.syncSubtabPill = (container) => {')
const end = html.indexOf('\n    applyLang()', start)
assert.ok(start > 0 && end > start, '找不到分段胶囊那段脚本')
const source = helper + html.slice(start, end)

function harness() {
  const observers = []
  const node = (props = {}) => {
    const classes = new Set(props.classes || [])
    const style = { setProperty(name, value) { this[name] = value } }
    return {
      offsetParent: {}, offsetLeft: 0, offsetWidth: 0, ...props, style,
      classList: { contains: (name) => classes.has(name), add: (name) => classes.add(name), remove: (name) => classes.delete(name) },
    }
  }
  const tabs = [node({ offsetLeft: 4, offsetWidth: 90 }), node({ offsetLeft: 94, offsetWidth: 80 }), node({ offsetLeft: 174, offsetWidth: 80 })]
  const container = node({
    querySelector: (selector) => selector === '.environment-subtab.is-active' ? tabs[1] : null,
    querySelectorAll: () => tabs,
  })
  const context = vm.createContext({
    document: { querySelectorAll: (selector) => selector === '.environment-plugin-subtabs' ? [container] : [] },
    window: { addEventListener() {} },
    ResizeObserver: class {
      constructor(callback) { this.callback = callback; this.targets = new Set(); observers.push(this) }
      observe(target) { this.targets.add(target) }
    },
    t: (text) => text,
  })
  context.globalThis = context
  vm.runInContext(source, context)
  const resized = (target) => {
    const hits = observers.filter((observer) => observer.targets.has(target))
    for (const observer of hits) observer.callback([{ target }], observer)
    return hits.length
  }
  return { context, container, tabs, resized }
}

test('分段按钮变宽（字体 / 语言 / 角标数字），胶囊跟着重量，不等窗口 resize', () => {
  const h = harness()
  h.context.syncSubtabPill(h.container)
  assert.equal(h.container.style['--pill-x'], '94px')
  assert.equal(h.container.style['--pill-w'], '80px')
  // 「已安装」后面的角标从 0 变成 128：第一个按钮变宽，选中的第二个被往右推
  h.tabs[0].offsetWidth = 110
  h.tabs[1].offsetLeft = 114
  assert.ok(h.resized(h.tabs[0]) > 0, '分段里的按钮变尺寸要能叫醒胶囊重量')
  assert.equal(h.container.style['--pill-x'], '114px')
  // 选中项自己变宽（换语言 / 网络字体晚到）
  h.tabs[1].offsetWidth = 96
  h.resized(h.tabs[1])
  assert.equal(h.container.style['--pill-w'], '96px')
  // 窗口缩放改了容器尺寸：同一个观察器兜住，不再另挂 resize 监听
  h.tabs[1].offsetLeft = 120
  assert.ok(h.resized(h.container) > 0)
  assert.equal(h.container.style['--pill-x'], '120px')
})
