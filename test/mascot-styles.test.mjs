import assert from 'node:assert/strict'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import { MASCOT_STYLES } from '../src/settings.js'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const mascotJs = readFileSync(join(ROOT, 'src/public/mascot.js'), 'utf8')
const mascotCss = readFileSync(join(ROOT, 'src/public/mascot.css'), 'utf8')
const previewHtml = readFileSync(join(ROOT, 'src/public/mascot-preview.html'), 'utf8')
const packCommon = readFileSync(join(ROOT, 'scripts/pack-common.mjs'), 'utf8')

const SVG_STYLES = ['amber-daisy', 'star-cat', 'snow-dragon']
const EXPECTED_STYLES = ['classic', 'big-fish', 'whale', 'sakura-cat', 'kitsune', 'cyber-fish', ...SVG_STYLES]
const EXPECTED_MOODS = ['curious', 'idle', 'thinking', 'playful', 'happy', 'drowsy', 'sleeping', 'waking', 'surprised']

function kebabDataKey(prop) {
  return `data-${prop.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`)}`
}

function parseInlineStyle(raw = '') {
  const obj = {}
  for (const seg of String(raw || '').split(';')) {
    const idx = seg.indexOf(':')
    if (idx <= 0) continue
    const key = seg.slice(0, idx).trim().replace(/-([a-z])/g, (_, c) => c.toUpperCase())
    obj[key] = seg.slice(idx + 1).trim()
  }
  return obj
}

/** 轻量离线 HTML/SVG 节点与属性/样式跟踪解析器，供 mascot.js 在 vm 沙箱中真实运行。 */
function createMockDom({
  initialStyle = 'classic',
  colorScheme = 'light',
  reduced = false,
  withSharedMotion = false,
  withStyleGrid = false,
  pathname = '/',
} = {}) {
  let rootWriteCount = 0
  let partWriteCount = 0
  let svgDWriteCount = 0
  let rafScheduled = 0
  let nextFrameId = 1
  const frames = new Map()
  const observers = []
  const images = []
  const docListeners = new Map()
  const winListeners = new Map()
  const reduceListeners = new Set()
  let sharedReduced = reduced
  let mediaReduced = reduced

  function makeClassList(initial = [], onMutate = null) {
    const set = new Set(initial)
    return {
      _set: set,
      add(...names) {
        for (const n of names) set.add(n)
        onMutate?.('add', names)
      },
      remove(...names) {
        for (const n of names) set.delete(n)
        onMutate?.('remove', names)
      },
      contains: (n) => set.has(n),
      toggle(n, force) {
        const next = force === undefined ? !set.has(n) : Boolean(force)
        if (next) set.add(n)
        else set.delete(n)
        onMutate?.('toggle', [n])
        return next
      },
    }
  }

  function makeNode(tag, attrsObj = {}, { trackPartWrites = false, trackRootWrites = false } = {}) {
    const attrs = new Map(Object.entries(attrsObj))
    const listeners = new Map()
    const rawStyle = parseInlineStyle(attrsObj.style)
    const style = new Proxy(rawStyle, {
      set(target, prop, value) {
        if (trackRootWrites) rootWriteCount += 1
        if (trackPartWrites) partWriteCount += 1
        target[prop] = String(value)
        return true
      },
    })
    const node = {
      tagName: tag.toUpperCase(),
      children: [],
      parentElement: null,
      style,
      classList: makeClassList(
        attrsObj.class ? String(attrsObj.class).split(/\s+/).filter(Boolean) : [],
        trackRootWrites ? () => { rootWriteCount += 1 } : null,
      ),
      get className() { return [...this.classList._set].join(' ') },
      set className(val) {
        this.classList._set.clear()
        for (const t of String(val || '').split(/\s+/).filter(Boolean)) this.classList._set.add(t)
        if (trackRootWrites) rootWriteCount += 1
      },
      getAttribute(k) {
        if (k === 'class') return this.className
        return attrs.has(k) ? attrs.get(k) : null
      },
      hasAttribute(k) {
        return attrs.has(k)
      },
      setAttribute(k, v) {
        if (trackRootWrites) rootWriteCount += 1
        if (trackPartWrites) partWriteCount += 1
        if (k === 'd') svgDWriteCount += 1
        attrs.set(k, String(v))
      },
      removeAttribute(k) {
        if (trackRootWrites) rootWriteCount += 1
        if (trackPartWrites) partWriteCount += 1
        attrs.delete(k)
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set())
        listeners.get(type).add(fn)
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn)
      },
      dispatchEvent(event) {
        for (const fn of [...(listeners.get(event.type) || [])]) fn(event)
        return true
      },
      append(...items) {
        for (const item of items) {
          item.parentElement = this
          this.children.push(item)
        }
      },
      remove() {
        if (!this.parentElement) return
        const idx = this.parentElement.children.indexOf(this)
        if (idx >= 0) this.parentElement.children.splice(idx, 1)
        this.parentElement = null
      },
      getBoundingClientRect() {
        return { left: 0, top: 200, width: 520, height: 520 }
      },
      querySelector(sel) {
        return this.querySelectorAll(sel)[0] || null
      },
      querySelectorAll(sel) {
        const out = []
        const walk = (cur) => {
          for (const child of cur.children) {
            if (matchesSelector(child, sel)) out.push(child)
            walk(child)
          }
        }
        walk(this)
        return out
      },
    }

    node.dataset = new Proxy({}, {
      get(_, prop) {
        if (typeof prop !== 'string') return undefined
        const k = kebabDataKey(prop)
        return attrs.has(k) ? attrs.get(k) : undefined
      },
      set(_, prop, value) {
        if (typeof prop !== 'string') return true
        if (trackRootWrites) rootWriteCount += 1
        attrs.set(kebabDataKey(prop), String(value))
        return true
      },
      deleteProperty(_, prop) {
        if (typeof prop !== 'string') return true
        if (trackRootWrites) rootWriteCount += 1
        attrs.delete(kebabDataKey(prop))
        return true
      },
    })

    let rawHtml = ''
    Object.defineProperty(node, 'innerHTML', {
      get() { return rawHtml },
      set(html) {
        rawHtml = String(html || '')
        node.children = parseMarkup(rawHtml, node, { trackPartWrites: true })
      },
    })

    return node
  }

  function matchesSelector(node, sel) {
    if (sel.startsWith('#')) return node.getAttribute('id') === sel.slice(1)
    if (sel.startsWith('.')) return node.classList.contains(sel.slice(1))
    const attrMatch = sel.match(/^\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]$/)
    if (attrMatch) {
      const [, name, expected] = attrMatch
      if (expected === undefined) return node.hasAttribute(name)
      return node.getAttribute(name) === expected
    }
    return node.tagName.toLowerCase() === sel.toLowerCase()
  }

  function parseMarkup(html, parent, opts) {
    const stack = [{ children: [], node: parent }]
    const tokenRe = /<\/([a-zA-Z0-9:-]+)\s*>|<([a-zA-Z0-9:-]+)([\s\S]*?)(\/?)>/g
    let m
    while ((m = tokenRe.exec(html)) !== null) {
      if (m[1]) {
        if (stack.length > 1) stack.pop()
        continue
      }
      const tag = m[2]
      const rawAttrs = m[3] || ''
      const selfClosing = m[4] === '/' || tag.toLowerCase() === 'img'
      const attrsObj = {}
      const attrRe = /([a-zA-Z0-9_:-]+)="([^"]*)"/g
      let am
      while ((am = attrRe.exec(rawAttrs)) !== null) {
        attrsObj[am[1]] = am[2]
      }
      const el = makeNode(tag, attrsObj, opts)
      const top = stack[stack.length - 1]
      el.parentElement = top.node
      top.children.push(el)
      if (!selfClosing) stack.push({ children: el.children, node: el })
    }
    return stack[0].children
  }

  const root = makeNode('html', {
    'data-mascot-style': initialStyle,
    'data-color-scheme': colorScheme,
  }, { trackRootWrites: true })
  const body = makeNode('body')
  const backdrop = makeNode('img', { class: 'backdrop-character' })
  body.append(backdrop)
  if (withStyleGrid) {
    const grid = makeNode('div', { id: 'mascotStyleGrid', class: 'mascot-grid' })
    for (const styleId of EXPECTED_STYLES) {
      const card = makeNode('label', { class: 'mascot-card', 'data-mascot-option': styleId })
      const thumb = makeNode('span', { class: 'mascot-thumb' })
      thumb.innerHTML = `<img class="mascot-thumb-img" src="/mascot/${styleId === 'classic' ? 'head-v8.webp' : portraitFile(styleId)}"/>`
      card.append(thumb)
      grid.append(card)
    }
    body.append(grid)
  }
  root.append(body)

  // 清除构建初始节点产生的计数，只统计 mascot.js 自身的写入
  rootWriteCount = 0

  const documentObj = {
    documentElement: root,
    body,
    hidden: false,
    currentScript: { src: 'http://127.0.0.1:4173/mascot.js' },
    createElement: (tag) => makeNode(tag, {}, { trackPartWrites: true }),
    querySelector: (sel) => root.querySelector(sel),
    querySelectorAll: (sel) => root.querySelectorAll(sel),
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set())
      docListeners.get(type).add(fn)
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn)
    },
    dispatchEvent(event) {
      for (const fn of [...(docListeners.get(event.type) || [])]) fn(event)
      return true
    },
  }

  const mediaListeners = new Set()
  const mediaQuery = {
    get matches() { return mediaReduced },
    addEventListener(type, fn) { if (type === 'change') mediaListeners.add(fn) },
    removeEventListener(type, fn) { if (type === 'change') mediaListeners.delete(fn) },
  }

  class FakeMutationObserver {
    constructor(cb) {
      this.cb = cb
      this.target = null
      this.options = null
      this.disconnected = false
      observers.push(this)
    }
    observe(target, options) {
      this.target = target
      this.options = options
    }
    disconnect() {
      this.disconnected = true
    }
  }

  class FakeResizeObserver {
    constructor(cb) { this.cb = cb; this.disconnected = false }
    observe() {}
    disconnect() { this.disconnected = true }
  }

  class FakeImage {
    constructor() {
      this._src = ''
      this.onerror = null
      this.onload = null
      images.push(this)
    }
    get src() { return this._src }
    set src(val) { this._src = String(val) }
  }

  const launcherMotion = withSharedMotion ? {
    reduced: () => sharedReduced || root.classList.contains('reduce-motion') || root.dataset.reduceMotion === 'true',
    onReduceChange(fn) {
      reduceListeners.add(fn)
      return () => reduceListeners.delete(fn)
    },
  } : undefined

  const context = vm.createContext({
    document: documentObj,
    location: { href: `http://127.0.0.1:4173${pathname}`, pathname },
    URL,
    Math,
    Object,
    Array,
    Set,
    Map,
    Number,
    String,
    Boolean,
    JSON,
    Infinity,
    innerWidth: 1440,
    innerHeight: 900,
    matchMedia: () => mediaQuery,
    MutationObserver: FakeMutationObserver,
    ResizeObserver: FakeResizeObserver,
    Image: FakeImage,
    CustomEvent: class CustomEvent { constructor(type, init = {}) { this.type = type; this.detail = init.detail } },
    launcherMotion,
    requestAnimationFrame(fn) {
      rafScheduled += 1
      const id = nextFrameId++
      frames.set(id, fn)
      return id
    },
    cancelAnimationFrame(id) {
      frames.delete(id)
    },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set())
      winListeners.get(type).add(fn)
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn)
    },
  })
  context.window = context
  context.globalThis = context

  vm.runInContext(mascotJs, context)

  const notifyRoot = (attributeName) => {
    for (const obs of observers) {
      if (!obs.disconnected && obs.target === root) {
        obs.cb([{ type: 'attributes', target: root, attributeName }])
      }
    }
  }
  const notifyBody = (attributeName = 'class') => {
    for (const obs of observers) {
      if (!obs.disconnected && obs.target === body) {
        obs.cb([{ type: 'attributes', target: body, attributeName }])
      }
    }
  }
  const stepFrames = (count, startMs = 100, stepMs = 16.67) => {
    let now = startMs
    for (let i = 0; i < count; i++) {
      const pending = [...frames.entries()]
      frames.clear()
      for (const [, fn] of pending) fn(now)
      now += stepMs
    }
  }

  return {
    context,
    root,
    body,
    backdrop,
    documentObj,
    images,
    observers,
    frames,
    winListeners,
    api: context.launcherMascot,
    host: body.querySelector('.mascot'),
    get rootWriteCount() { return rootWriteCount },
    resetRootWriteCount() { rootWriteCount = 0 },
    get partWriteCount() { return partWriteCount },
    resetPartWriteCount() { partWriteCount = 0 },
    get svgDWriteCount() { return svgDWriteCount },
    resetSvgDWriteCount() { svgDWriteCount = 0 },
    get rafScheduled() { return rafScheduled },
    resetRafScheduled() { rafScheduled = 0 },
    setSharedReduced(next) {
      sharedReduced = next
      for (const fn of [...reduceListeners]) fn(next)
    },
    setMediaReduced(next) {
      mediaReduced = next
      for (const fn of [...mediaListeners]) fn()
    },
    notifyRoot,
    notifyBody,
    stepFrames,
    dispatchWin(event) {
      for (const fn of [...(winListeners.get(event.type) || [])]) fn(event)
    },
  }
}

function portraitFile(styleId) {
  return `style-${styleId}.${SVG_STYLES.includes(styleId) ? 'svg' : 'webp'}`
}

function assertSvgPortrait(styleId, svg) {
  const root = svg.match(/^\s*(?:<\?xml[^>]*>\s*)?<svg\s[^>]*>/)?.[0]
  assert.ok(root && /<\/svg>\s*$/.test(svg), styleId)
  assert.match(root, /\sviewBox\s*=\s*(["'])0 0 1024 1024\1/, styleId)
  assert.match(root, /\sxmlns=["']http:\/\/www\.w3\.org\/2000\/svg["']/, styleId)
  assert.doesNotMatch(svg, /<(?:[\w.-]+:)?(?:image|script|filter|foreignObject)\b|\son[\w:-]+\s*=/i, styleId)
  // 渐变允许引用本图的 defs，不能向外部取资源。
  assert.doesNotMatch(svg, /\bhref\s*=(?!\s*["']#)|\burl\s*\((?!\s*["']?#)/i, styleId)
  for (const [, , id] of svg.matchAll(/\sid\s*=\s*(["'])(.*?)\1/gs)) {
    assert.ok(id.startsWith(styleId + '-'), styleId + ': ' + id)
  }
}

test('9 套看板娘样式清单、settings 契约与磁盘 WebP/SVG 素材校验', () => {
  assert.deepEqual([...MASCOT_STYLES], EXPECTED_STYLES, 'MASCOT_STYLES 应严格包含 9 套样式')

  const h = createMockDom({ reduced: true })
  assert.ok(h.api, '应暴露 globalThis.launcherMascot')
  assert.deepEqual([...h.api.styles], EXPECTED_STYLES, 'launcherMascot.styles 应与 settings.js 完全一致')
  assert.equal(Object.isFrozen(h.api), true)
  assert.equal(Object.isFrozen(h.api.styles), true)
  assert.equal(h.api.getStyle(), 'classic')

  const mascotDir = join(ROOT, 'src/public/mascot')
  const skipBlock = packCommon.match(/const\s+SKIP_PUBLIC\s*=\s*new\s+Set\(\[([\s\S]*?)\]\)/)?.[1] || ''
  for (const styleId of EXPECTED_STYLES) {
    const cfg = h.api.configs[styleId]
    assert.ok(cfg, `缺少样式配置: ${styleId}`)
    const files = cfg.kind === 'layered' ? cfg.files : [cfg.file]
    assert.ok(files.length > 0, `${styleId} 应声明素材文件`)
    for (const file of files) {
      if (styleId !== 'classic') assert.equal(file, portraitFile(styleId))
      assert.equal(skipBlock.includes(file), false, `SKIP_PUBLIC 不得排除运行时素材: ${file}`)
      const fullPath = join(mascotDir, file)
      assert.equal(existsSync(fullPath), true, `看板娘素材文件不存在: src/public/mascot/${file}`)
      const stat = statSync(fullPath)
      if (SVG_STYLES.includes(styleId)) {
        assert.ok(stat.size < 60 * 1024, `${file} 必须小于 60KB`)
        assertSvgPortrait(styleId, readFileSync(fullPath, 'utf8'))
        continue
      }
      assert.equal(file.endsWith('.webp'), true, `看板娘素材应为 .webp 格式: ${file}`)
      assert.ok(stat.size > 1024, `素材文件体积异常过小: ${file} (${stat.size}B)`)
      assert.ok(stat.size < 250 * 1024, `素材文件体积过大（应控制在 250KB 内）: ${file} (${stat.size}B)`)
      const head = readFileSync(fullPath).subarray(0, 12)
      assert.equal(head.subarray(0, 4).toString('ascii'), 'RIFF', `素材文件缺少 RIFF 头: ${file}`)
      assert.equal(head.subarray(8, 12).toString('ascii'), 'WEBP', `素材文件不是有效 WebP: ${file}`)
    }
  }
})

test('全部 9 套样式的 GPU 分层舞台、极简深墨胶囊眼几何边界与零 SVG 位图重绘结构', () => {
  const h = createMockDom({ reduced: true })
  const hexRe = /^#[0-9a-fA-F]{6}$/

  for (const styleId of EXPECTED_STYLES) {
    const cfg = h.api.configs[styleId]
    const { leftEye, rightEye, blushLeft, blushRight, headPivot, palette } = cfg
    if (SVG_STYLES.includes(styleId)) {
      for (const key of ['imageBox', 'leftEye', 'rightEye', 'blushLeft', 'blushRight', 'headPivot']) {
        const expected = styleId === 'star-cat' && key === 'blushLeft'
          ? { x: 172, y: 1112, rx: 70, ry: 44, rot: 13 }
          : h.api.configs.kitsune[key]
        assert.deepEqual(cfg[key], expected, `${styleId}.${key}`)
      }
    }

    assert.ok(leftEye.x < rightEye.x, `${styleId}: leftEye.x 应小于 rightEye.x`)
    for (const [label, eye] of [['leftEye', leftEye], ['rightEye', rightEye]]) {
      assert.ok(eye.rx >= 28 && eye.rx <= 90, `${styleId}.${label}.rx 越界: ${eye.rx}`)
      assert.ok(eye.ry >= 50 && eye.ry <= 130, `${styleId}.${label}.ry 越界: ${eye.ry}`)
      assert.ok(eye.ry > eye.rx * 1.2, `${styleId}.${label} 应为竖向圆角胶囊比例`)
      assert.ok(Math.abs(eye.rot) <= 35, `${styleId}.${label}.rot 倾角过大: ${eye.rot}`)
      assert.ok(eye.x - eye.rx >= 20 && eye.x + eye.rx <= 1234, `${styleId}.${label}.x 超出 viewBox: ${eye.x}`)
      assert.ok(eye.y - eye.ry >= 40 && eye.y + eye.ry <= 1234, `${styleId}.${label}.y 超出 viewBox: ${eye.y}`)
      if (cfg.kind === 'portrait') {
        const b = cfg.imageBox
        assert.ok(eye.x >= b.x && eye.x <= b.x + b.width, `${styleId}.${label}.x 应在 imageBox 内`)
        assert.ok(eye.y >= b.y && eye.y <= b.y + b.height, `${styleId}.${label}.y 应在 imageBox 内`)
      }
    }
    for (const [label, blush] of [['blushLeft', blushLeft], ['blushRight', blushRight]]) {
      assert.ok(blush.rx > 15 && blush.ry > 10, `${styleId}.${label} 尺寸异常`)
      assert.ok(blush.x >= 0 && blush.x <= 1254 && blush.y >= 0 && blush.y <= 1254, `${styleId}.${label} 超出 viewBox`)
    }
    assert.ok(headPivot.x >= 0 && headPivot.x <= 1254 && headPivot.y >= 200 && headPivot.y <= 1550, `${styleId}.headPivot 越界`)

    for (const key of ['eyeTop', 'eyeBottom', 'blushColor']) {
      assert.match(palette[key], hexRe, `${styleId}.palette.${key} 应为 6 位十六进制色值`)
    }

    h.api.setStyle(styleId)
    assert.equal(h.api.getStyle(), styleId)
    assert.equal(h.host.getAttribute('data-mascot-style'), styleId)
    const button = h.host.querySelector('button')
    const head = button.querySelector('.mascot-head')
    assert.ok(button.querySelector('.mascot-stage'), `${styleId} 应渲染 GPU .mascot-stage 容器`)
    assert.ok(head && head.tagName === 'DIV', `${styleId} .mascot-head 应为 HTML GPU <div> 合成层`)
    assert.ok(head.style.transformOrigin, `${styleId} .mascot-head 应由 headPivot 映射百分比 transform-origin`)

    // 位图全部走 HTML <img>，动画舞台内的静态 .mascot-face-svg 绝不含任何 <image>
    const svgs = button.querySelectorAll('.mascot-face-svg')
    assert.equal(svgs.length, 6, `${styleId} 应包含左右眼静态 smile/sleep/droop 矢量弧`)
    for (const svg of svgs) {
      assert.equal(svg.querySelectorAll('image').length, 0, `${styleId} .mascot-face-svg 绝不能包含位图 <image>`)
    }

    const partNames = new Set(button.querySelectorAll('[data-part]').map((el) => el.dataset.part))
    for (const required of [
      'head', 'gaze', 'blush', 'blush-left', 'blush-right',
      'socket-left', 'eye-left', 'pill-left', 'lid-droop-left', 'lid-left', 'lid-smile-left', 'lid-sleep-left',
      'socket-right', 'eye-right', 'pill-right', 'lid-droop-right', 'lid-right', 'lid-smile-right', 'lid-sleep-right',
    ]) {
      assert.ok(partNames.has(required), `${styleId} 舞台缺少节点 data-part="${required}"`)
    }
    for (const forbidden of ['lid-clip-left', 'lid-unclip-left', 'lid-clip-right', 'lid-unclip-right', 'iris-left', 'pupil-left', 'lash-upper-left', 'star-eye-left', 'particles', 'zzz-0']) {
      assert.equal(partNames.has(forbidden), false, `${styleId} 不应残留硬裁切或二次元杂件节点: ${forbidden}`)
    }
    // 柔和上眼睑细弧应与眼睛同色（eyeTop）、圆头收尾，且线宽细于闭眼弧
    const droopPath = button.querySelector('[data-part="lid-droop-left"]')?.querySelector('path')
    const sleepPath = button.querySelector('[data-part="lid-sleep-left"]')?.querySelector('path')
    assert.ok(droopPath && sleepPath, `${styleId} 应包含上眼睑细弧与睡眠弧 <path>`)
    assert.equal(droopPath.getAttribute('data-pal-stroke'), 'eyeTop')
    assert.equal(droopPath.getAttribute('stroke-linecap'), 'round')
    assert.ok(Number(droopPath.getAttribute('stroke-width')) < Number(sleepPath.getAttribute('stroke-width')), '上眼睑弧线应比闭眼弧更纤细柔和')

    if (styleId === 'classic') {
      assert.ok(partNames.has('tuft') && partNames.has('ear') && partNames.has('ear-left') && partNames.has('bow'), 'classic 必须完整保留呆毛/双耳/蝴蝶结 GPU 分层')
      assert.equal(button.querySelectorAll('img').length, 10, 'classic 应渲染 10 张浅/深 HTML <img> 分层素材（含镜像左耳）')
    } else {
      assert.ok(partNames.has('art'), `${styleId} 应渲染单层 HTML <img> 立绘`)
      assert.equal(button.querySelector('[data-part="art"]').tagName, 'IMG')
    }
  }
})

test('data-mascot-style 热切换、去重与绝不回写 documentElement 护栏', () => {
  const h = createMockDom({ initialStyle: 'classic', reduced: false })
  assert.equal(h.rootWriteCount, 0, '初始化阶段 mascot.js 绝不能写入 documentElement')
  assert.equal(h.api.getStyle(), 'classic')

  h.root.dataset.mascotStyle = 'whale'
  h.resetRootWriteCount()
  h.notifyRoot('data-mascot-style')
  assert.equal(h.api.getStyle(), 'whale')
  assert.equal(h.host.getAttribute('data-mascot-rendered'), 'whale')
  assert.equal(h.rootWriteCount, 0, '响应 data-mascot-style 切换时绝不能反向写 documentElement')

  const beforeStage = h.host.querySelector('button').children[0]
  h.notifyRoot('data-mascot-style')
  assert.equal(h.host.querySelector('button').children[0], beforeStage, '相同样式通知应严格去重不重建舞台')

  assert.equal(h.api.setStyle('not-a-style'), 'classic')
  assert.equal(h.api.getRenderedStyle(), 'classic')
  assert.equal(h.rootWriteCount, 0, 'setStyle() 绝不能反向修改 documentElement 属性')

  // 切换深浅色时 classic 原地同步眼色而不重建 DOM
  const stageBeforeScheme = h.host.querySelector('button').children[0]
  h.root.dataset.colorScheme = 'dark'
  h.resetRootWriteCount()
  h.notifyRoot('data-color-scheme')
  assert.equal(h.host.querySelector('button').children[0], stageBeforeScheme, '深浅色切换应原地更新眼色，不重建舞台')
  const pill = h.host.querySelector('[data-part="pill-left"]')
  assert.ok(pill.style.background.includes(h.api.configs.classic.darkPalette.eyeTop), 'classic 胶囊渐变应同步为深色墨调')
  assert.equal(h.rootWriteCount, 0)
})

test('P0 零 CPU 护栏：reduceMotion 与全部暂停态下 0 rAF、Blink 空 class 变更零写入不循环', () => {
  const h = createMockDom({ initialStyle: 'whale', reduced: true, withSharedMotion: true })
  assert.equal(h.rafScheduled, 0, 'reduceMotion 初始化应排入 0 个 rAF')
  assert.equal(h.frames.size, 0)

  h.resetPartWriteCount()
  h.resetRootWriteCount()
  h.resetRafScheduled()
  for (let i = 0; i < 25; i++) {
    h.notifyRoot('class')
    h.notifyBody('class')
  }
  assert.equal(h.rafScheduled, 0, 'reduceMotion 下冗余 class 变更绝不能排入 rAF')
  assert.equal(h.partWriteCount, 0, 'reduceMotion 下冗余 class 变更绝不能重复写入舞台样式/属性')
  assert.equal(h.rootWriteCount, 0, '绝不能写入 documentElement')

  h.setSharedReduced(false)
  assert.equal(h.frames.size, 1, '恢复动态后启动单个 rAF')
  h.stepFrames(4)

  const pauseCases = [
    { name: 'reduceMotion', enter: () => h.setSharedReduced(true), exit: () => h.setSharedReduced(false) },
    { name: 'document.hidden', enter: () => { h.documentObj.hidden = true; h.documentObj.dispatchEvent({ type: 'visibilitychange' }) }, exit: () => { h.documentObj.hidden = false; h.documentObj.dispatchEvent({ type: 'visibilitychange' }) } },
    { name: 'big-fish-hidden', enter: () => { h.root.classList.add('big-fish-hidden'); h.notifyRoot('class') }, exit: () => { h.root.classList.remove('big-fish-hidden'); h.notifyRoot('class') } },
    { name: 'launcher-idle', enter: () => { h.root.classList.add('launcher-idle'); h.notifyRoot('class') }, exit: () => { h.root.classList.remove('launcher-idle'); h.notifyRoot('class') } },
    { name: 'subpage-open', enter: () => { h.body.classList.add('subpage-open'); h.notifyBody('class') }, exit: () => { h.body.classList.remove('subpage-open'); h.notifyBody('class') } },
    { name: 'internal-dsh-active', enter: () => { h.root.classList.add('internal-dsh-active'); h.notifyRoot('class') }, exit: () => { h.root.classList.remove('internal-dsh-active'); h.notifyRoot('class') } },
  ]

  for (const c of pauseCases) {
    c.enter()
    assert.equal(h.frames.size, 0, `${c.name} 激活时必须立即取消 rAF（0 帧/秒）`)
    h.resetRafScheduled()
    h.stepFrames(3)
    assert.equal(h.rafScheduled, 0, `${c.name} 期间不能继续排入任何 rAF`)
    assert.equal(h.host.querySelector('[data-part="lid-left"]').style.opacity, '0')
    c.exit()
    assert.equal(h.frames.size, 1, `${c.name} 解除后应平滑恢复 rAF`)
  }
})

test('GPU 零 Layout 表情编排：3D 透视追视、思考/犯困柔和压扁微倾与上眼睑细弧、饱满笑眼弧、俏皮眨眼、睡眠弧与下巴贴地护栏', () => {
  const h = createMockDom({ initialStyle: 'sakura-cat', pathname: '/mascot-preview.html' })
  const button = h.host.querySelector('button')
  const part = (name) => button.querySelector(`[data-part="${name}"]`)
  const parseScale = (el) => {
    const m = String(el.style.transform || '').match(/scale\(\s*([-\d.]+)\s*,\s*([-\d.]+)\s*\)/)
    return m ? [Number(m[1]), Number(m[2])] : [1, 1]
  }
  const parseRotateDeg = (el) => {
    const m = String(el.style.transform || '').match(/rotate\(\s*([-\d.]+)deg\s*\)/)
    return m ? Number(m[1]) : 0
  }
  const parseTranslateYPct = (el) => {
    const m = String(el.style.transform || '').match(/translate3d\(\s*[-\d.%]+,\s*([-\d.]+)%,/)
    return m ? Number(m[1]) : 0
  }

  h.resetSvgDWriteCount()

  // 1. 鼠标右移 → GPU translate3d 追视 + 远端右眼 3D 水平压缩（rightSx < leftSx）
  h.dispatchWin({ type: 'pointermove', pointerType: 'mouse', clientX: 1400, clientY: 420 })
  h.stepFrames(35, 100)
  assert.match(part('head').style.transform, /^translate3d\(/, 'head 应使用 GPU translate3d 合成')
  assert.match(part('gaze').style.transform, /^translate3d\(/, 'gaze 应使用 GPU translate3d 合成')
  const [lsx] = parseScale(part('eye-left'))
  const [rsx] = parseScale(part('eye-right'))
  assert.ok(rsx < lsx - 0.04, `向右追视时远端右眼应水平压缩，实际 leftSx=${lsx}, rightSx=${rsx}`)
  assert.equal(Number(part('lid-droop-left').style.opacity || '0'), 0, '平时不应展示上眼睑下垂弧线')

  // 2. 思考态：柔和圆角微眯眼 + 轻柔外垂微倾 + 柔和上眼睑细弧（零硬直角平切）
  h.host.dispatchEvent(new h.context.CustomEvent('mascot-preview-state', { detail: 'thinking' }))
  h.stepFrames(40, 800)
  const [, thinkSy] = parseScale(part('eye-left'))
  const thinkLeftRot = parseRotateDeg(part('eye-left'))
  const thinkRightRot = parseRotateDeg(part('eye-right'))
  assert.ok(thinkSy > 0.72 && thinkSy < 0.90, `thinking 态胶囊眼应柔和微眯至 ~0.82，实际 sy=${thinkSy}`)
  assert.ok(thinkLeftRot < -1.5 && thinkRightRot > 1.5, `thinking 态双眼应外眼角轻柔微倾（左负右正），实际 left=${thinkLeftRot}, right=${thinkRightRot}`)
  assert.ok(Math.abs(thinkLeftRot + thinkRightRot) < 0.1, 'thinking 态左右眼倾角应对称反向')
  assert.ok(Number(part('lid-droop-left').style.opacity) > 0.5, 'thinking 态应浮现柔和上眼睑细弧')

  // 3. 犯困态：柔和圆润半眯眼（scaleY ~0.50）+ 明显温柔外垂倾角 + 饱满上眼睑细弧沿上缘紧贴
  h.host.dispatchEvent(new h.context.CustomEvent('mascot-preview-state', { detail: 'drowsy' }))
  h.stepFrames(45, 1600)
  const [drowsySx, drowsySy] = parseScale(part('eye-left'))
  const drowsyLeftRot = parseRotateDeg(part('eye-left'))
  const drowsyRightRot = parseRotateDeg(part('eye-right'))
  assert.ok(drowsySy > 0.42 && drowsySy < 0.58 && drowsySy < thinkSy - 0.22, `drowsy 应比 thinking 更柔和半眯，实际 drowsySy=${drowsySy}, thinkSy=${thinkSy}`)
  assert.ok(drowsySx > 1.0, `drowsy 眯眼应略微圆润展宽，实际 drowsySx=${drowsySx}`)
  assert.ok(drowsyLeftRot < -3.8 && drowsyRightRot > 3.8, `drowsy 态应明显外眼角温柔下垂，实际 left=${drowsyLeftRot}, right=${drowsyRightRot}`)
  assert.ok(Number(part('lid-droop-left').style.opacity) > 0.85, 'drowsy 态应清晰展示上眼睑细弧')
  assert.match(part('lid-droop-left').style.transform, /translate3d\([^)]+\)\s+rotate\(-[\d.]+deg\)\s+translate3d\([^)]+\)\s+scale\(/, 'drowsy 上眼睑细弧应沿倾斜胶囊上缘随动定位')

  // 4. 开心态：平滑融变为饱满 ∩ ∩ 笑眼弧 + 上眼睑细弧同步淡出（零双线）+ 脸颊红晕 + 下巴稳稳贴地
  h.host.dispatchEvent(new h.context.CustomEvent('mascot-preview-state', { detail: 'happy' }))
  h.stepFrames(75, 2600)
  assert.ok(Number(part('lid-left').style.opacity) > 0.75, 'happy 态左眼应柔和切换为笑眼容器')
  assert.ok(Number(part('lid-smile-left').style.opacity) > 0.75, 'happy 态应显示饱满笑眼 ∩ 弧')
  assert.ok(Number(part('blush').style.opacity) > 0.4, 'happy 态腮红应温柔绽放')
  assert.ok(Number(part('lid-droop-left').style.opacity || '0') < 0.05, '退出思考/犯困切到开心后上眼睑细弧应淡出')
  const headShiftYPct = parseTranslateYPct(part('head'))
  assert.ok(headShiftYPct >= -1.1, `下巴始终贴地，向上位移不得过大，实际 ${headShiftYPct}%`)

  // 5. 俏皮态：左眼拉高胶囊，右眼温柔 wink 笑眼弧
  h.host.dispatchEvent(new h.context.CustomEvent('mascot-preview-state', { detail: 'playful' }))
  h.stepFrames(55, 3600)
  assert.ok(Number(part('eye-left').style.opacity) > 0.85, 'playful 态左眼应保持睁开胶囊')
  assert.ok(Number(part('lid-right').style.opacity) > 0.75 && Number(part('lid-smile-right').style.opacity) > 0.75, 'playful 态右眼应俏皮眨眼')

  // 6. 睡眠态：干净闭合为安详休息弧（lid-sleep），上眼睑细弧归零避免双线
  h.host.dispatchEvent(new h.context.CustomEvent('mascot-preview-state', { detail: 'sleeping' }))
  h.stepFrames(50, 4800)
  assert.ok(Number(part('lid-left').style.opacity) > 0.75, 'sleeping 态应闭合眼睑')
  assert.ok(Number(part('lid-sleep-left').style.opacity) > 0.8, 'sleeping 态应显示安详 ∪ 弧')
  assert.ok(Number(part('lid-droop-left').style.opacity || '0') < 0.05, 'sleeping 闭眼态上眼睑细弧应同步隐藏')

  // 全程零 SVG path d 属性逐帧写入（杜绝 Blink LayoutSVG 抖动）
  assert.equal(h.svgDWriteCount, 0, '动画运行期绝不应逐帧重写 SVG path d 属性')

  // 7. 鼠标悬浮/滑过看板娘区域不触发摸头抖动或强切状态，仅点击时触发开心/连戳惊喜
  const h2 = createMockDom({ initialStyle: 'sakura-cat', pathname: '/' })
  const btn2 = h2.host.querySelector('button')
  h2.stepFrames(5, 100)
  const stateBeforeHover = h2.host.getAttribute('data-state')
  btn2.dispatchEvent({ type: 'pointerenter', clientX: 200, clientY: 240 })
  for (let i = 0; i < 6; i += 1) {
    btn2.dispatchEvent({ type: 'pointermove', clientX: 200 + i * 18, clientY: 240, movementX: 18 })
    h2.stepFrames(3, 200 + i * 50)
  }
  assert.equal(h2.host.getAttribute('data-state'), stateBeforeHover, '鼠标悬浮/滑过看板娘不应强切状态引发抖动')
  assert.equal(Number(btn2.querySelector('[data-part="blush"]').style.opacity || '0'), 0, '鼠标悬浮滑过不应触发摸头红晕/挤压抖动')
  btn2.dispatchEvent({ type: 'click', detail: 1, clientX: 220, clientY: 360 })
  h2.stepFrames(4, 600)
  assert.equal(h2.host.getAttribute('data-state'), 'happy', '单击应进入 happy 状态')
  btn2.dispatchEvent({ type: 'click', detail: 1, clientX: 220, clientY: 360 })
  assert.equal(h2.host.getAttribute('data-state'), 'surprised', '连戳两下应进入 surprised 惊喜状态')
  h2.stepFrames(30, 700)
  const [popSx, popSy] = parseScale(btn2.querySelector('[data-part="eye-left"]'))
  assert.ok(popSx > 1.05 && popSy > 1.07, `surprised 胶囊眼应轻盈放大，实际 scale=(${popSx}, ${popSy})`)
  // 8. classic 双耳联动：同时挂载并反向驱动 data-part="ear" 与 data-part="ear-left"，暂停后双耳同步归零
  const hc = createMockDom({ initialStyle: 'classic', pathname: '/mascot-preview.html', withSharedMotion: true })
  const cBtn = hc.host.querySelector('button')
  const earRight = cBtn.querySelector('[data-part="ear"]')
  const earLeft = cBtn.querySelector('[data-part="ear-left"]')
  assert.ok(earRight && earLeft, 'classic 应同时挂载 data-part="ear" 与 data-part="ear-left"')
  const leftImgs = earLeft.querySelectorAll('img')
  assert.equal(leftImgs.length, 2, 'classic 左耳应复用 ear-v8.webp 与 ear-v9.webp 浅/深双层')
  assert.ok(leftImgs.every((im) => im.style.transform === 'rotate(20deg) scaleX(-1)'), 'classic 左耳应应用 rotate(20deg) scaleX(-1) 镜像定位')
  const stageHtml = cBtn.innerHTML
  assert.ok(stageHtml.indexOf('data-part="ear-left"') < stageHtml.indexOf('head-v8.webp'), 'classic 左耳应位于 head 图层之后景（先于 head-v8.webp 渲染）')

  hc.host.dispatchEvent(new hc.context.CustomEvent('mascot-preview-state', { detail: 'surprised' }))
  hc.stepFrames(24, 100)
  const parseRot = (el) => {
    const m = String(el.style.transform || '').match(/^rotate\(([-\d.]+)deg\)$/)
    return m ? Number(m[1]) : NaN
  }
  const earDeg = parseRot(earRight)
  const earLeftDeg = parseRot(earLeft)
  assert.ok(Number.isFinite(earDeg) && Math.abs(earDeg) > 0.5, `classic 右耳应随动作旋转，实际 transform=${earRight.style.transform}`)
  assert.ok(Number.isFinite(earLeftDeg) && Math.abs(earLeftDeg + earDeg) < 0.02, `classic 左耳应与右耳严格对称反向旋转，实际 ear=${earDeg}, ear-left=${earLeftDeg}`)

  hc.setSharedReduced(true)
  assert.equal(earRight.style.transform, '', '暂停/减少动态时右耳应归零')
  assert.equal(earLeft.style.transform, '', '暂停/减少动态时左耳应同步归零')
})

test('优雅按样式降级：Krea 样式丢图回退 classic；仅 classic 自身丢图才退回静态插画', () => {
  const h = createMockDom({ initialStyle: 'cyber-fish', reduced: false })
  assert.equal(h.api.getStyle(), 'cyber-fish')
  assert.equal(h.api.getRenderedStyle(), 'cyber-fish')

  const cyberProbe = h.images.find((im) => im.src.endsWith('/mascot/style-cyber-fish.webp'))
  assert.ok(cyberProbe, '应探测 style-cyber-fish.webp')
  h.resetRootWriteCount()
  cyberProbe.onerror()

  assert.equal(h.api.getStyle(), 'cyber-fish', '用户选中偏好保持不变')
  assert.equal(h.api.getRenderedStyle(), 'classic', '渲染层优雅回退到 classic')
  assert.equal(h.host.getAttribute('data-mascot-fallback'), 'classic')
  assert.equal(h.host.parentElement, h.body, '看板娘容器保留，正常互动')
  assert.notEqual(h.backdrop.style.display, 'block', '不应过早退回静态插画')
  assert.equal(h.rootWriteCount, 0, '降级回退绝不能写入 documentElement')

  const classicProbe = h.images.find((im) => im.src.endsWith('/mascot/head-v8.webp'))
  assert.ok(classicProbe, '回退到 classic 后应探测 classic 分层图')
  classicProbe.onerror()

  assert.equal(h.host.parentElement, null, 'classic 自身失败后卸载看板娘容器')
  assert.equal(h.frames.size, 0, '失败后彻底停止 rAF')
  assert.equal(h.backdrop.style.display, 'block', '应露出静态 .backdrop-character 兜底图')
  assert.equal(h.observers.every((o) => o.disconnected), true, '所有 MutationObserver 应干净断开')
})

test('预览页、打包排除名单与既有无障碍/减少动态契约兼容', () => {
  for (const styleId of EXPECTED_STYLES) {
    assert.ok(previewHtml.includes(`value="${styleId}"`), `mascot-preview.html 缺少样式选项: ${styleId}`)
  }
  for (const mood of EXPECTED_MOODS) {
    assert.ok(previewHtml.includes(`value="${mood}"`), `mascot-preview.html 缺少情绪选项: ${mood}`)
  }

  const skipBlock = packCommon.match(/const\s+SKIP_PUBLIC\s*=\s*new\s+Set\(\[([\s\S]*?)\]\)/)?.[1] || ''
  for (const styleId of EXPECTED_STYLES.filter((id) => id !== 'classic')) {
    assert.equal(skipBlock.includes(portraitFile(styleId)), false, `SKIP_PUBLIC 不得排除 ${portraitFile(styleId)}`)
  }

  assert.match(mascotJs, /data-i18n-aria-label="互动看板娘"/)
  assert.match(mascotCss, /html\.reduce-motion \.mascot\s*\{\s*animation:\s*none;/)
})

test('外观页 #mascotStyleGrid 缩略图原地增强为零动画静态胶囊眼 SVG（含明暗层、独立 defs ID、0 rAF）', () => {
  const h = createMockDom({ initialStyle: 'classic', reduced: true, withStyleGrid: true })
  assert.equal(h.rafScheduled, 0, '缩略图增强在 reduceMotion 下排入 0 个 rAF')
  assert.equal(h.rootWriteCount, 0, '缩略图增强绝不写入 documentElement')

  const grid = h.body.querySelector('#mascotStyleGrid')
  assert.ok(grid)
  const seenIds = new Set()

  for (const styleId of EXPECTED_STYLES) {
    const card = grid.querySelector(`[data-mascot-option="${styleId}"]`)
    const thumb = card.querySelector('.mascot-thumb')
    assert.equal(thumb.getAttribute('data-mascot-hydrated'), 'true', `${styleId} 缩略图应完成静态增强`)
    const svg = thumb.querySelector('svg')
    assert.ok(svg, `${styleId} 缩略图应渲染静态 <svg>`)
    assert.equal(svg.classList.contains('mascot-thumb-svg'), true)
    assert.equal(svg.getAttribute('data-thumb-style'), styleId)
    assert.ok(svg.getAttribute('viewBox'), `${styleId} 缩略图应配置紧致 viewBox`)

    const html = thumb.innerHTML
    for (const suffix of ['eye-grad', 'blush-grad']) {
      const fullId = `mt-${styleId}-${suffix}`
      assert.ok(html.includes(`id="${fullId}"`), `${styleId} 缩略图缺少唯一 defs ID: ${fullId}`)
      assert.equal(seenIds.has(fullId), false, `defs ID 重复: ${fullId}`)
      seenIds.add(fullId)
    }
    assert.equal(thumb.querySelectorAll('rect').length, 2, `${styleId} 缩略图应包含 2 只圆角胶囊眼 <rect>`)
    assert.equal(thumb.querySelectorAll('[data-part]').length, 0, `${styleId} 静态缩略图不应携带动态 data-part`)

    if (styleId === 'classic') {
      assert.ok(html.includes('mascot-light-layer') && html.includes('mascot-dark-layer'), 'classic 缩略图应保留浅/深色切换层')
      assert.ok(html.includes('head-v8.webp') && html.includes('head-v9.webp'))
      assert.ok(html.includes('ear-v8.webp') && html.includes('ear-v9.webp') && html.includes('scale(-1 1)'), 'classic 缩略图应包含对称镜像左耳')
    } else {
      assert.ok(html.includes(portraitFile(styleId)), `${styleId} 缩略图应引用对应透明立绘`)
    }
  }

  h.root.dataset.colorScheme = 'dark'
  h.resetRafScheduled()
  h.resetRootWriteCount()
  h.notifyRoot('data-color-scheme')
  const classicThumb = grid.querySelector('[data-mascot-option="classic"]').querySelector('.mascot-thumb')
  const eyeTopStop = classicThumb.querySelectorAll('[data-pal]').find((el) => el.getAttribute('data-pal') === 'eyeTop')
  assert.equal(eyeTopStop.getAttribute('stop-color'), h.api.configs.classic.darkPalette.eyeTop)
  assert.equal(h.rafScheduled, 0)
  assert.equal(h.rootWriteCount, 0)
})

test('幻紫星猫左右异瞳在明暗切换后仍对应舞台、眼睑和缩略图；其余样式双眼同色', () => {
  const h = createMockDom({ initialStyle: 'star-cat', reduced: true, withStyleGrid: true })
  const starEyes = { left: ['#33256b', '#6a55c8'], right: ['#7a4208', '#d98a1c'] }
  for (const styleId of ['star-cat', ...EXPECTED_STYLES.filter(id => id !== 'star-cat')]) {
    h.api.setStyle(styleId)
    const cfg = h.api.configs[styleId]
    for (const scheme of ['light', 'dark', 'light']) {
      if (scheme !== h.root.dataset.colorScheme) {
        h.root.dataset.colorScheme = scheme
        h.notifyRoot('data-color-scheme')
      }
      const palette = scheme === 'dark' && cfg.darkPalette ? cfg.darkPalette : cfg.palette
      const thumb = h.body.querySelector(`[data-thumb-style="${styleId}"]`)
      const eyes = thumb.querySelectorAll('rect')
      for (const [index, side] of ['left', 'right'].entries()) {
        const colors = styleId === 'star-cat' ? starEyes[side] : [palette.eyeTop, palette.eyeBottom]
        const label = `${styleId} ${scheme} ${side}`
        const pill = h.host.querySelector(`[data-part="pill-${side}"]`)
        assert.deepEqual(pill.style.background.match(/#[0-9a-f]{6}/gi), colors, label)
        for (const lid of ['droop', 'smile', 'sleep']) {
          const path = h.host.querySelector(`[data-part="lid-${lid}-${side}"]`).querySelector('path')
          assert.equal(path.getAttribute('stroke'), colors[0], `${label} ${lid}`)
        }
        // 按眼睛真正使用的 fill 找渐变，避免只检查 defs 而漏掉两眼误用同一渐变。
        const ref = eyes[index].getAttribute('fill').match(/^url\((#[^)]+)\)$/)
        assert.ok(ref, label)
        const stops = thumb.querySelector(ref[1]).querySelectorAll('stop')
        assert.deepEqual(stops.map(stop => stop.getAttribute('stop-color')), colors, label)
      }
    }
  }
})

test('连续点击不闪切状态且 C² 平滑回弹；动态切换看板娘首帧即锁定初始变换与淡入透明度', () => {
  const h = createMockDom({ initialStyle: 'big-fish', pathname: '/' })
  const btn = h.host.querySelector('button')
  const parseHead = () => {
    const tx = String(btn.querySelector('[data-part="head"]').style.transform || '')
    const ym = tx.match(/translate3d\(\s*[-\d.%]+,\s*([-\d.]+)%,/)
    const sm = tx.match(/scale\(\s*([-\d.]+)\s*,\s*([-\d.]+)\s*\)/)
    return { y: ym ? Number(ym[1]) : 0, sx: sm ? Number(sm[1]) : 1, sy: sm ? Number(sm[2]) : 1 }
  }

  h.stepFrames(5, 100)
  let t = 200
  let prev = parseHead()
  let maxDeltaY = 0
  let maxDeltaSy = 0

  // 模拟快速连续点击 5 下（每次间隔 ~200ms）：第 1 下 happy，第 2~5 下稳定保持 surprised 不回跳 happy
  for (let clickIdx = 1; clickIdx <= 5; clickIdx += 1) {
    btn.dispatchEvent({ type: 'pointerdown', button: 0, clientX: 250, clientY: 360 })
    for (let f = 0; f < 4; f += 1) {
      h.stepFrames(1, t)
      t += 16.67
      const cur = parseHead()
      maxDeltaY = Math.max(maxDeltaY, Math.abs(cur.y - prev.y))
      maxDeltaSy = Math.max(maxDeltaSy, Math.abs(cur.sy - prev.sy))
      prev = cur
    }
    btn.dispatchEvent({ type: 'click', detail: 1, clientX: 250, clientY: 360 })
    const expectedState = clickIdx === 1 ? 'happy' : 'surprised'
    assert.equal(h.host.getAttribute('data-state'), expectedState, `第 ${clickIdx} 次连点应为 ${expectedState}（不得在 happy/surprised 间反复闪切）`)
    for (let f = 0; f < 8; f += 1) {
      h.stepFrames(1, t)
      t += 16.67
      const cur = parseHead()
      maxDeltaY = Math.max(maxDeltaY, Math.abs(cur.y - prev.y))
      maxDeltaSy = Math.max(maxDeltaSy, Math.abs(cur.sy - prev.sy))
      assert.ok(cur.y >= -1.1, `连点下巴始终贴地，实际 y=${cur.y}%`)
      prev = cur
    }
  }
  assert.ok(maxDeltaY < 0.25, `连点单帧纵向位移应平滑无瞬移，实际 maxDeltaY=${maxDeltaY}%`)
  assert.ok(maxDeltaSy < 0.012, `连点单帧缩放变化应精细无阶梯跳变，实际 maxDeltaSy=${maxDeltaSy}`)

  // 动态切换样式：首帧同步写入 opacity=0 与 scale(0.968,0.968)（杜绝 1 帧全亮闪跳），随后平滑淡入至满不透明
  h.api.setStyle('sakura-cat')
  const newHead = btn.querySelector('[data-part="head"]')
  assert.equal(newHead.style.opacity, '0', '切换看板娘首帧应立刻设为 opacity=0，避免下一帧前硬闪')
  assert.match(newHead.style.transform, /scale\(0\.968,0\.968\)/, '切换看板娘首帧应立刻写入初始缩放')
  h.stepFrames(48, t + 16.67)
  assert.equal(btn.querySelector('[data-part="head"]').style.opacity, '', '入场淡入完成后应清空内联 opacity 恢复默认 1')
})

test('空闲定格无抽跳护栏：睡眠/呼吸态进入与退出 launcher-idle 原地冻结不跳位，连点无大幅上窜余振', () => {
  const h = createMockDom({ initialStyle: 'sakura-cat', pathname: '/mascot-preview.html' })
  const btn = h.host.querySelector('button')
  const head = () => btn.querySelector('[data-part="head"]')
  const lid = () => btn.querySelector('[data-part="lid-left"]')
  const parseHead = () => {
    const tx = String(head().style.transform || '')
    const ym = tx.match(/translate3d\(\s*[-\d.%]+,\s*([-\d.]+)%,/)
    const sm = tx.match(/scale\(\s*([-\d.]+)\s*,\s*([-\d.]+)\s*\)/)
    return { y: ym ? Number(ym[1]) : 0, sy: sm ? Number(sm[2]) : 1 }
  }

  // 进入睡眠态（闭眼 + 略微下沉）
  h.host.dispatchEvent(new h.context.CustomEvent('mascot-preview-state', { detail: 'sleeping' }))
  h.stepFrames(55, 100)
  const beforeIdleTransform = head().style.transform
  const beforeIdleLidOp = Number(lid().style.opacity)
  const beforeIdlePose = parseHead()
  assert.ok(beforeIdleLidOp > 0.75, '睡眠态应闭合眼睑')
  assert.ok(beforeIdlePose.y > 0.1, `睡眠态应略微下沉，实际 y=${beforeIdlePose.y}%`)

  // 进入 launcher-idle：立即取消 rAF，且原地保留姿态与闭眼，绝不瞬间清空 transform 向上抽动
  h.root.classList.add('launcher-idle')
  h.notifyRoot('class')
  assert.equal(h.frames.size, 0, 'launcher-idle 时必须立即停掉 rAF')
  assert.equal(head().style.transform, beforeIdleTransform, 'launcher-idle 不得清空 head transform 引发瞬间向上跳位')
  assert.equal(Number(lid().style.opacity), beforeIdleLidOp, 'launcher-idle 不得强行睁眼闪烁')

  // 唤醒退出 launcher-idle：从原姿态无缝续接，首帧纵向变化极小
  h.root.classList.remove('launcher-idle')
  h.notifyRoot('class')
  assert.equal(h.frames.size, 1, '退出 launcher-idle 后恢复 rAF')
  h.stepFrames(1, 2000)
  const afterWakePose = parseHead()
  assert.ok(
    Math.abs(afterWakePose.y - beforeIdlePose.y) < 0.08,
    `退出 launcher-idle 首帧不得上下抽跳，before=${beforeIdlePose.y}%, after=${afterWakePose.y}%`,
  )

  // 连点 6 下（多组间隔）：下压麻薯回弹不得上窜超标（sy <= 1.018）且单帧变化柔和
  const hClick = createMockDom({ initialStyle: 'sakura-cat', pathname: '/' })
  const clickBtn = hClick.host.querySelector('button')
  const clickPose = () => {
    const tx = String(clickBtn.querySelector('[data-part="head"]').style.transform || '')
    const ym = tx.match(/translate3d\(\s*[-\d.%]+,\s*([-\d.]+)%,/)
    const sm = tx.match(/scale\(\s*([-\d.]+)\s*,\s*([-\d.]+)\s*\)/)
    return { y: ym ? Number(ym[1]) : 0, sy: sm ? Number(sm[2]) : 1 }
  }
  hClick.stepFrames(6, 100)
  let t = 300
  let maxSy = 1
  let minY = 0
  let prev = clickPose()
  let maxStepY = 0
  for (const gapFrames of [10, 14, 9, 16, 11, 12]) {
    clickBtn.dispatchEvent({ type: 'pointerdown', button: 0, clientX: 260, clientY: 360 })
    for (let i = 0; i < 4; i += 1) {
      hClick.stepFrames(1, t); t += 16.67
      const cur = clickPose()
      maxSy = Math.max(maxSy, cur.sy)
      minY = Math.min(minY, cur.y)
      maxStepY = Math.max(maxStepY, Math.abs(cur.y - prev.y))
      prev = cur
    }
    clickBtn.dispatchEvent({ type: 'click', detail: 1, clientX: 260, clientY: 360 })
    for (let i = 0; i < gapFrames; i += 1) {
      hClick.stepFrames(1, t); t += 16.67
      const cur = clickPose()
      maxSy = Math.max(maxSy, cur.sy)
      minY = Math.min(minY, cur.y)
      maxStepY = Math.max(maxStepY, Math.abs(cur.y - prev.y))
      prev = cur
    }
  }
  assert.ok(maxSy <= 1.018, `连点回弹不应大幅向上拉伸弹射，实际 maxSy=${maxSy}`)
  assert.ok(minY >= -0.6, `连点纵向位移应平稳克制，实际 minY=${minY}%`)
  assert.ok(maxStepY < 0.09, `连点单帧纵向步进应细腻无抽动，实际 maxStepY=${maxStepY}%`)
})
