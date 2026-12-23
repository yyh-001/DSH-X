/**
 * 侧栏浏览器视口模式（自适应 / 固定大小）离线用例。
 *
 * 直接在 vm 里跑 plugins/dsh-x-sidebar-browser/client.js，用最小 DOM 夹具驱动
 * installViewport：验证默认自适应、工具条按钮切换、固定尺寸可记忆、旧偏好迁移与中英文案。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import vm from 'node:vm'

const CLIENT_FILE = resolve(import.meta.dirname, '..', 'plugins', 'dsh-x-sidebar-browser', 'client.js')
const source = readFileSync(CLIENT_FILE, 'utf8')
const STORAGE_KEY = 'dsh-x-sidebar-browser:viewport'

class FakeStyle {
  constructor() {
    this.props = new Map()
    this.position = ''
    this.overflow = ''
  }

  setProperty(name, value) {
    this.props.set(name, String(value))
  }

  removeProperty(name) {
    this.props.delete(name)
  }

  getPropertyValue(name) {
    return this.props.get(name) ?? ''
  }
}

class FakeElement {
  constructor(tagName) {
    this.tagName = String(tagName).toUpperCase()
    this.className = ''
    this.dataset = {}
    this.attributes = new Map()
    this.children = []
    this.parentElement = null
    this.style = new FakeStyle()
    this.listeners = new Map()
    this.isConnected = true
    this.id = ''
    this.title = ''
    this.value = ''
    this.textContent = ''
    this.innerHTML = ''
    this._rect = { left: 0, top: 0, width: 0, height: 0 }
  }

  append(...nodes) {
    for (const node of nodes) {
      if (node.parentElement !== null) node.remove()
      node.parentElement = this
      this.children.push(node)
    }
  }

  remove() {
    if (this.parentElement === null) return
    const index = this.parentElement.children.indexOf(this)
    if (index >= 0) this.parentElement.children.splice(index, 1)
    this.parentElement = null
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value))
    if (name === 'id') this.id = String(value)
  }

  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null
  }

  removeAttribute(name) {
    this.attributes.delete(name)
  }

  hasAttribute(name) {
    return this.attributes.has(name)
  }

  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, [])
    this.listeners.get(type).push(listener)
  }

  dispatch(type, extra = {}) {
    const event = {
      type,
      target: this,
      defaultValuePrevented: false,
      preventDefault() { this.defaultValuePrevented = true },
      stopPropagation() {},
      ...extra,
    }
    for (const listener of this.listeners.get(type) ?? []) listener(event)
    return event
  }

  click() {
    return this.dispatch('click')
  }

  getBoundingClientRect() {
    return this._rect
  }

  matches(selector) {
    if (selector === ':scope') return true
    if (selector.startsWith('.')) return this.className.split(/\s+/).includes(selector.slice(1))
    const tagMatch = /^([a-z]+)(?:\[([a-z0-9-]+)(?:="([^"]*)")?\])?$/i.exec(selector)
    if (tagMatch === null) return false
    if (this.tagName !== tagMatch[1].toUpperCase()) return false
    if (tagMatch[2] === undefined) return true
    if (!this.attributes.has(tagMatch[2])) return false
    if (tagMatch[3] === undefined) return true
    return this.attributes.get(tagMatch[2]) === tagMatch[3]
  }

  descendants() {
    const out = []
    const walk = (node) => {
      for (const child of node.children) {
        out.push(child)
        walk(child)
      }
    }
    walk(this)
    return out
  }

  querySelectorAll(selector) {
    if (selector.startsWith(':scope > ')) {
      const rest = selector.slice(':scope > '.length)
      return this.children.filter((child) => child.matches(rest))
    }
    return this.descendants().filter((node) => node.matches(selector))
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null
  }
}

function createHarness({ stored = null, htmlLang = 'zh-CN', locale = null } = {}) {
  const storage = new Map()
  if (stored !== null) storage.set(STORAGE_KEY, typeof stored === 'string' ? stored : JSON.stringify(stored))

  const documentElement = new FakeElement('html')
  documentElement.lang = htmlLang
  const head = new FakeElement('head')
  const body = new FakeElement('body')
  documentElement.append(head, body)
  const parent = new FakeElement('div')
  parent._rect = { left: 0, top: 0, width: 900, height: 600 }
  const frame = new FakeElement('webview')
  frame.setAttribute('data-sidebar-browser-frame', '')
  parent.append(frame)
  body.append(parent)

  const document = {
    documentElement,
    head,
    body,
    baseURI: 'http://127.0.0.1:41280/sessions/test',
    activeElement: null,
    visibilityState: 'visible',
    createElement: (tag) => new FakeElement(tag),
    getElementById(id) {
      return documentElement.descendants().find((node) => node.id === id) ?? null
    },
    querySelector(selector) {
      if (selector === 'base[href]') return null
      return documentElement.querySelector(selector)
    },
    querySelectorAll: (selector) => documentElement.querySelectorAll(selector),
    execCommand() { return false },
  }

  class FakeObserver {
    observe() {}
    disconnect() {}
  }

  const registration = {}
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(reg) { registration.plugin = reg.factory(() => ({})) },
      },
    },
    document,
    localStorage: {
      getItem: (key) => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, value) => { storage.set(key, String(value)) },
      removeItem: (key) => { storage.delete(key) },
    },
    fetch: (_url, init) => new Promise((_resolve, reject) => {
      const signal = init?.signal
      const abort = () => {
        const error = new Error('aborted')
        error.name = 'AbortError'
        reject(error)
      }
      if (signal?.aborted) abort()
      else signal?.addEventListener('abort', abort, { once: true })
    }),
    URL,
    AbortController,
    MutationObserver: FakeObserver,
    ResizeObserver: FakeObserver,
    crypto: globalThis.crypto,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  }
  sandbox.globalThis = sandbox
  vm.runInNewContext(source, sandbox, { filename: CLIENT_FILE })

  const disposers = []
  registration.plugin.apply({
    get(key) {
      if (key === 'sidebarRight') return { mounted: { getSnapshot: () => 'sess-test' } }
      if (key === 'locale') return locale
      return undefined
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
  })

  const bar = parent.querySelector(':scope > .dsh-x-sb-viewport-bar')
  return {
    storage,
    parent,
    frame,
    bar,
    modeButton: bar?.querySelector('.dsh-x-sb-mode') ?? null,
    widthInput: bar?.querySelector('.dsh-x-sb-width') ?? null,
    heightInput: bar?.querySelector('.dsh-x-sb-height') ?? null,
    zoom: bar?.querySelector('.dsh-x-sb-zoom') ?? null,
    pick: bar?.querySelector('.dsh-x-sb-pick') ?? null,
    style: document.getElementById('dsh-x-sidebar-browser:viewport-style'),
    storedViewport() {
      const raw = storage.get(STORAGE_KEY)
      return raw === undefined ? null : JSON.parse(raw)
    },
    dispose() {
      for (const dispose of disposers.reverse()) dispose()
    },
  }
}

test('默认自适应：不套固定视口，工具条带切换按钮与固定尺寸输入', () => {
  const h = createHarness()
  try {
    assert.ok(h.bar, '应挂载视口工具条')
    assert.equal(h.bar.dataset.mode, 'adaptive')
    assert.equal(h.frame.hasAttribute('data-dsh-x-fixed-viewport'), false, '默认不应该是固定视口')
    assert.equal(h.frame.style.getPropertyValue('--dsh-x-sb-width'), '')
    assert.equal(h.parent.style.overflow, '', '自适应时还原父容器 overflow')
    assert.equal(h.modeButton.textContent, '自适应')
    assert.equal(h.modeButton.title, '切换到固定大小')
    assert.equal(h.modeButton.getAttribute('aria-label'), '切换到固定大小')
    assert.equal(h.modeButton.getAttribute('aria-pressed'), 'false')
    assert.equal(h.widthInput.value, '1280')
    assert.equal(h.heightInput.value, '720')
    assert.equal(h.zoom.value, 'fit')
    assert.match(h.widthInput.className, /dsh-x-sb-fixed-only/)
    assert.match(h.heightInput.className, /dsh-x-sb-fixed-only/)
    assert.match(h.zoom.className, /dsh-x-sb-fixed-only/)
    assert.equal(h.pick.title, '拾取元素加入聊天')
    assert.match(h.style.textContent, /webview\[data-dsh-x-fixed-viewport\]/)
    assert.match(h.style.textContent, /\.dsh-x-sb-viewport-bar\[data-mode="adaptive"\] \.dsh-x-sb-fixed-only \{ display: none; \}/)
  } finally {
    h.dispose()
  }
})

test('按钮在自适应与固定大小之间切换，固定尺寸与模式一起持久化并记住', () => {
  const h = createHarness()
  try {
    h.modeButton.click()
    assert.equal(h.bar.dataset.mode, 'fixed')
    assert.equal(h.frame.hasAttribute('data-dsh-x-fixed-viewport'), true)
    assert.equal(h.frame.style.getPropertyValue('--dsh-x-sb-width'), '1280px')
    assert.equal(h.frame.style.getPropertyValue('--dsh-x-sb-height'), '720px')
    assert.equal(h.frame.style.getPropertyValue('--dsh-x-sb-scale'), String(900 / 1280))
    assert.equal(h.parent.style.overflow, 'hidden')
    assert.equal(h.modeButton.textContent, '固定大小')
    assert.equal(h.modeButton.title, '切换到自适应大小')
    assert.equal(h.modeButton.getAttribute('aria-pressed'), 'true')
    assert.deepEqual(h.storedViewport(), { mode: 'fixed', width: 1280, height: 720, zoom: 'fit' })

    // 改宽高：写入偏好并按新尺寸重算
    h.widthInput.value = '1440'
    h.widthInput.dispatch('change')
    assert.equal(h.storedViewport().width, 1440)
    assert.equal(h.frame.style.getPropertyValue('--dsh-x-sb-width'), '1440px')

    // 切回自适应：清掉固定视口与 CSS 变量，但仍记住 1440 宽
    h.modeButton.click()
    assert.equal(h.bar.dataset.mode, 'adaptive')
    assert.equal(h.frame.hasAttribute('data-dsh-x-fixed-viewport'), false)
    assert.equal(h.frame.style.getPropertyValue('--dsh-x-sb-width'), '')
    assert.equal(h.frame.style.getPropertyValue('--dsh-x-sb-scale'), '')
    assert.equal(h.parent.style.overflow, '')
    assert.equal(h.modeButton.textContent, '自适应')
    assert.equal(h.storedViewport().mode, 'adaptive')
    assert.equal(h.storedViewport().width, 1440)

    // 再切回固定：沿用记住的 1440
    h.modeButton.click()
    assert.equal(h.frame.hasAttribute('data-dsh-x-fixed-viewport'), true)
    assert.equal(h.frame.style.getPropertyValue('--dsh-x-sb-width'), '1440px')
  } finally {
    h.dispose()
  }
})

test('旧版只存宽高/缩放的偏好按固定视口迁移；非法偏好回到自适应默认值', () => {
  const legacy = createHarness({ stored: { width: 1000, height: 600, zoom: 75 } })
  try {
    assert.equal(legacy.bar.dataset.mode, 'fixed')
    assert.equal(legacy.frame.hasAttribute('data-dsh-x-fixed-viewport'), true)
    assert.equal(legacy.frame.style.getPropertyValue('--dsh-x-sb-width'), '1000px')
    assert.equal(legacy.frame.style.getPropertyValue('--dsh-x-sb-height'), '600px')
    assert.equal(legacy.frame.style.getPropertyValue('--dsh-x-sb-scale'), '0.75')
    assert.equal(legacy.widthInput.value, '1000')
    assert.equal(legacy.heightInput.value, '600')
    assert.equal(legacy.zoom.value, '75')
  } finally {
    legacy.dispose()
  }

  const broken = createHarness({ stored: { mode: 'nonsense', width: 'x', height: null } })
  try {
    assert.equal(broken.bar.dataset.mode, 'adaptive')
    assert.equal(broken.widthInput.value, '1280')
    assert.equal(broken.heightInput.value, '720')
    assert.equal(broken.frame.hasAttribute('data-dsh-x-fixed-viewport'), false)
  } finally {
    broken.dispose()
  }
})

test('英文界面文案跟随 html lang 与 dsh locale 服务', () => {
  const byLang = createHarness({ htmlLang: 'en-US' })
  try {
    assert.equal(byLang.modeButton.textContent, 'Adaptive')
    assert.equal(byLang.modeButton.title, 'Switch to fixed size')
    assert.equal(byLang.widthInput.getAttribute('aria-label'), 'Browser viewport width')
    assert.equal(byLang.pick.title, 'Pick element into chat')
    byLang.modeButton.click()
    assert.equal(byLang.modeButton.textContent, 'Fixed size')
    assert.equal(byLang.modeButton.title, 'Switch to adaptive size')
    assert.equal(byLang.zoom.__fitOption.textContent, 'Fit window')
  } finally {
    byLang.dispose()
  }

  const registered = []
  const locale = {
    bind() {
      return (key) => ({ modeAdaptive: 'Auto', switchToFixed: 'Lock size' })[key] ?? key
    },
    register(namespace, dictionaries) {
      registered.push({ namespace, dictionaries })
    },
  }
  const byService = createHarness({ htmlLang: 'zh-CN', locale })
  try {
    assert.equal(byService.modeButton.textContent, 'Auto')
    assert.equal(byService.modeButton.title, 'Lock size')
    assert.equal(registered.length, 1)
    assert.equal(registered[0].namespace, 'dsh-x-sidebar-browser')
    assert.ok(registered[0].dictionaries.zh.modeAdaptive)
    assert.ok(registered[0].dictionaries.en.modeAdaptive)
  } finally {
    byService.dispose()
  }
})

test('中英词典键一致，界面引用的文案键都有定义', () => {
  const blockOf = (name) => {
    const start = source.indexOf(`const ${name} = {`)
    assert.notEqual(start, -1, `找不到 ${name} 词典`)
    let index = source.indexOf('{', start)
    let depth = 0
    let end = -1
    for (; index < source.length; index += 1) {
      if (source[index] === '{') depth += 1
      else if (source[index] === '}') {
        depth -= 1
        if (depth === 0) { end = index; break }
      }
    }
    return source.slice(start, index === -1 ? undefined : end)
  }
  const keysOf = (name) => [...blockOf(name).matchAll(/^\s{6}([A-Za-z][A-Za-z0-9]*):/gm)].map((m) => m[1])
  const zhKeys = keysOf('zh')
  const enKeys = keysOf('en')
  assert.deepEqual([...zhKeys].sort(), [...enKeys].sort(), '中英词典键必须一致')
  const used = [...source.matchAll(/\bt\('([A-Za-z][A-Za-z0-9]*)'/g)].map((m) => m[1])
  assert.ok(used.length >= 10, '应通过 t() 覆盖视口工具条文案')
  for (const key of new Set(used)) assert.ok(zhKeys.includes(key), `词典缺 ${key}`)
})
