import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

const asset = name => readFileSync(new URL(`../src/public/${name}`, import.meta.url), 'utf8')
const delay = 300
const viewport = { innerWidth: 320, innerHeight: 180 }

class MutationObserver {
  records = []
  constructor(callback) { this.callback = callback }
  observe(target, options) { this.target = target; this.filter = options.attributeFilter; target.observer = this }
  disconnect() { if (this.target) this.target.observer = null; this.takeRecords() }
  takeRecords() { return this.records.splice(0) }
  record(attributeName) {
    if (this.filter && !this.filter.includes(attributeName)) return
    this.records.push({ type: 'attributes', target: this.target, attributeName })
    queueMicrotask(() => { if (this.records.length) this.callback(this.takeRecords(), this) })
  }
}

class Element {
  attrs = new Map()
  children = []
  style = {}
  textContent = ''
  nodeType = 1
  offsetWidth = 120
  offsetHeight = 32
  constructor(tag) { this.tagName = tag.toUpperCase() }
  get title() { return this.getAttribute('title') ?? '' }
  set title(value) { this.setAttribute('title', value) }
  getAttribute(key) { return this.attrs.get(key) ?? null }
  hasAttribute(key) { return this.attrs.has(key) }
  get innerText() { return this.textContent }
  setAttribute(key, value) { this.attrs.set(key, String(value)); this.observer?.record(key) }
  removeAttribute(key) { if (this.attrs.delete(key)) this.observer?.record(key) }
  get isConnected() { return this.tagName === 'HTML' || !!this.parentElement?.isConnected }
  contains(node) { return node === this || this.children.some(c => c.contains(node)) }
  append(child) { child.parentElement = this; this.children.push(child) }
  appendChild(child) { this.append(child); return child }
  remove() {
    const siblings = this.parentElement.children
    siblings.splice(siblings.indexOf(this), 1)
    this.parentElement = null
  }
  matches(selector) {
    if (selector === ':focus-visible') return !!this.keyboard
    return selector.split(',').some(part => {
      const match = /^(\w+)?(?:\[([\w-]+)(?:="?([\w-]+)"?)?\])?$/.exec(part.trim())
      if (!match) return false
      const [, tag, key, value] = match
      return (!tag || tag.toUpperCase() === this.tagName) && (!key || this.hasAttribute(key) && (!value || this.getAttribute(key) === value))
    })
  }
  closest(s) { return this.matches(s) ? this : this.parentElement?.closest(s) ?? null }
  querySelector(s) {
    for (const child of this.children) {
      const found = child.matches(s) ? child : child.querySelector(s)
      if (found) return found
    }
    return null
  }
  getBoundingClientRect() {
    const { left = 0, top = 0, offsetWidth: width, offsetHeight: height } = this
    return { left, top, width, height, right: left + width, bottom: top + height }
  }
}

function setup(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const handlers = {}
  const addEventListener = (type, fn) => (handlers[type] ??= []).push(fn)
  const documentElement = new Element('html')
  const body = documentElement.appendChild(new Element('body'))
  const document = { documentElement, body, addEventListener, createElement: tag => new Element(tag) }
  const window = { ...viewport, document, addEventListener, Element, setTimeout, clearTimeout }
  Object.assign(window, { MutationObserver, requestAnimationFrame: fn => setTimeout(fn, 16), cancelAnimationFrame: clearTimeout })
  window.window = window
  runInNewContext(asset('tooltip.js'), window)
  // 动态行在脚本启动后才出现，事件从图标冒泡，不是从按钮本身发出。
  const button = body.appendChild(new Element('button'))
  Object.assign(button, { offsetWidth: 24, offsetHeight: 24 })
  const icon = button.appendChild(new Element('svg'))
  function fire(type, target = icon, extra = {}) {
    if (type === 'focusin') document.activeElement = target
    const event = { type, target, relatedTarget: null, pointerType: 'mouse', ...extra,
      preventDefault: assert.fail, stopPropagation: assert.fail, stopImmediatePropagation: assert.fail }
    for (const handle of handlers[type] ?? []) handle(event)
  }
  function tip() {
    const node = body.querySelector('[role=tooltip]')
    return node?.hidden ? null : node
  }
  return { button, fire, tip, tick: (ms = delay) => t.mock.timers.tick(ms) }
}

test('动态按钮：悬停 300ms 才显示，提前离开取消，离开恢复 title', t => {
  const { button, fire, tick, tip } = setup(t)
  button.title = '保存 <版本>'
  fire('pointerover')
  assert.equal(button.title, '')
  tick(delay - 1)
  assert.equal(tip(), null)
  fire('pointerout')
  tick()
  assert.equal(tip(), null)
  assert.equal(button.title, '保存 <版本>')
  fire('pointerover')
  tick()
  assert.equal(tip()?.textContent, '保存 <版本>')
  assert.equal(button.title, '')
  fire('pointerout')
  assert.equal(tip(), null)
  assert.equal(button.title, '保存 <版本>')
})

test('仅键盘焦点立即显示，Escape 关闭但不拦截', t => {
  const { button, fire, tip } = setup(t)
  button.setAttribute('aria-label', '刷新')
  fire('focusin', button)
  assert.equal(tip(), null)
  fire('focusout', button)
  button.keyboard = true
  fire('focusin', button)
  assert.equal(tip()?.textContent, '刷新')
  fire('keydown', button, { key: 'Escape' })
  assert.equal(tip(), null)
})

test('aria-label 只补纯图标，不重复带文字的按钮', t => {
  const { button, fire, tick, tip } = setup(t)
  button.setAttribute('aria-label', '刷新列表')
  button.textContent = '刷新'
  fire('pointerover')
  tick()
  assert.equal(tip(), null)
})

for (const next of ['更新后', null]) {
  test(`离开时不覆盖业务代码${next ? '更新' : '删除'}的 title`, t => {
    const { button, fire, tick } = setup(t)
    button.title = '更新前'
    fire('pointerover')
    tick()
    assert.equal(button.title, '')
    if (next === null) button.removeAttribute('title')
    else button.title = next
    fire('pointerout')
    assert.equal(button.getAttribute('title'), next)
  })
}

test('悬停中改写 title：同步提示和无障碍名称，离开才恢复新标题', async t => {
  const { button, fire, tick, tip } = setup(t)
  button.title = '刷新'
  fire('pointerover')
  tick()
  assert.equal(tip()?.textContent, '刷新')
  button.title = 'Refresh'
  await Promise.resolve()
  assert.equal(tip()?.textContent, 'Refresh')
  assert.equal(button.title, '')
  assert.equal(button.getAttribute('aria-label'), 'Refresh')
  fire('pointerout')
  assert.equal(button.title, 'Refresh')
})

test('仅有 title 的按钮删除标题后，无需移出即关闭提示', async t => {
  const { button, fire, tick, tip } = setup(t)
  button.title = '刷新'
  fire('pointerover')
  tick()
  assert.equal(tip()?.textContent, '刷新')
  button.removeAttribute('title')
  await Promise.resolve()
  assert.equal(tip(), null)
  assert.equal(button.hasAttribute('title'), false)
  assert.equal(button.hasAttribute('aria-label'), false)
})

test('滚动关闭悬停提示，键盘焦点仍可见时提示跟随按钮', t => {
  const { button, fire, tick, tip } = setup(t)
  button.title = '刷新'
  fire('pointerover')
  tick()
  assert.ok(tip())
  fire('scroll', button.parentElement)
  assert.equal(tip(), null)
  button.keyboard = true
  button.top = 60
  fire('focusin', button)
  const top = parseFloat(tip().style.top)
  button.top -= 20
  fire('scroll', button.parentElement)
  tick(16)
  assert.equal(tip()?.textContent, '刷新')
  assert.equal(parseFloat(tip().style.top), top - 20)
})

test('延迟中移除目标不显示悬浮提示', t => {
  const { button, fire, tick, tip } = setup(t)
  button.title = '删除'
  fire('pointerover')
  button.remove()
  tick()
  assert.equal(tip(), null)
})

test('移除已展示的目标后下一帧关闭提示', t => {
  const { button, fire, tick, tip } = setup(t)
  button.title = '删除'
  fire('pointerover')
  tick()
  assert.equal(tip()?.textContent, '删除')
  button.remove()
  tick(16)
  assert.equal(tip(), null)
})

test('视口两角的提示完整留在屏幕内', t => {
  const { button, fire, tick, tip } = setup(t)
  const { innerWidth, innerHeight } = viewport
  button.title = '设置'
  for (const [x, y] of [[0, 0], [innerWidth - button.offsetWidth, innerHeight - button.offsetHeight]]) {
    Object.assign(button, { left: x, top: y })
    fire('pointerover')
    tick()
    const { style, offsetWidth, offsetHeight } = tip()
    const left = parseFloat(style.left), top = parseFloat(style.top)
    assert.ok(left >= 0 && left + offsetWidth <= innerWidth)
    assert.ok(top >= 0 && top + offsetHeight <= innerHeight)
    fire('pointerout')
  }
})

test('管理页静态纯图标按钮和 summary 有提示和英文翻译', () => {
  const html = asset('index.html').replace(/<script\b[^>]*>[\s\S]*?<\/script>|<!--[\s\S]*?-->/gi, '')
  const en = runInNewContext(asset('i18n-en.js') + '\nEN')
  const missing = []
  let count = 0
  for (const [, tag, attrs, body] of html.matchAll(/<(button|summary)\b([^>]*)>([\s\S]*?)<\/\1>/gi)) {
    if (!/<svg\b/i.test(body) || body.replace(/<[^>]*>/g, '').trim()) continue
    // 设备选择器的值由脚本填入，不是纯图标。
    if (/<span\b[^>]*\bproject-device-label\b/i.test(body)) continue
    count++
    const label = name => attrs.match(new RegExp(`\\s${name}\\s*=\\s*(["'])(.*?)\\1`, 'i'))?.[2].trim()
    const text = label('title') || label('aria-label')
    if (!text || (/\p{Script=Han}/u.test(text) && !en[text]?.trim())) missing.push(`<${tag}${attrs}>`)
  }
  assert.ok(count > 0)
  assert.deepEqual(missing, [])
})
