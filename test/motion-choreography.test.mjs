import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

const motionJs = readFileSync(new URL('../src/public/motion.js', import.meta.url), 'utf8')
const motionCss = readFileSync(new URL('../src/public/motion.css', import.meta.url), 'utf8')

/**
 * 构造轻量离线 Mock DOM + 伪定时器 / 伪 rAF 沙箱，
 * 让 motion.js 的全部交互编排原语无需浏览器即可确定性单测。
 */
function createMotionHarness({
  reducedMedia = false,
  finePointer = true,
  withViewTransition = false,
  viewTransitionThrows = false,
  innerWidth = 1280,
  innerHeight = 800,
} = {}) {
  const mediaListeners = new Set()
  const reducedQuery = {
    matches: reducedMedia,
    addEventListener(type, fn) { if (type === 'change') mediaListeners.add(fn) },
    removeEventListener(type, fn) { if (type === 'change') mediaListeners.delete(fn) },
  }
  const fineQuery = {
    matches: finePointer,
    addEventListener() {},
    removeEventListener() {},
  }

  let nextTimerId = 1
  const timers = new Map()
  const frames = new Map()
  let nextFrameId = 1
  const observers = []
  const resizeObservers = []

  function createStyle() {
    const props = new Map()
    return {
      _props: props,
      setProperty(k, v) { props.set(k, String(v)) },
      getPropertyValue(k) { return props.get(k) || '' },
      removeProperty(k) { props.delete(k) },
    }
  }

  function createClassList(initial = []) {
    const set = new Set(initial)
    return {
      _set: set,
      add(...names) { for (const n of names) set.add(n) },
      remove(...names) { for (const n of names) set.delete(n) },
      contains: (n) => set.has(n),
      toggle(n, force) {
        if (force === undefined) {
          if (set.has(n)) { set.delete(n); return false }
          set.add(n)
          return true
        }
        if (force) set.add(n)
        else set.delete(n)
        return Boolean(force)
      },
    }
  }

  function createNode(tag = 'div', {
    id = '',
    classes = [],
    attrs = {},
    dataset = {},
    rect = null,
    offsets = null,
    textContent = '',
    hidden = false,
  } = {}) {
    const listeners = new Map()
    const attributes = new Map(Object.entries(attrs))
    const animCalls = []
    const runningAnims = []
    const node = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      id,
      hidden,
      textContent,
      dataset: { ...dataset },
      style: createStyle(),
      classList: createClassList(classes),
      children: [],
      parentElement: null,
      offsetParent: null,
      scrollLeft: 0,
      scrollTop: 0,
      clientLeft: 0,
      clientTop: 0,
      _rect: rect,
      _animCalls: animCalls,
      _runningAnims: runningAnims,
      get className() { return [...this.classList._set].join(' ') },
      set className(val) {
        this.classList._set.clear()
        for (const token of String(val || '').split(/\s+/).filter(Boolean)) this.classList._set.add(token)
      },
      get firstChild() { return this.children[0] || null },
      getAttribute(k) {
        if (k === 'data-reduce-motion' && this.dataset.reduceMotion !== undefined) return String(this.dataset.reduceMotion)
        return attributes.has(k) ? attributes.get(k) : null
      },
      setAttribute(k, v) { attributes.set(k, String(v)) },
      removeAttribute(k) { attributes.delete(k) },
      append(...items) {
        for (const item of items) {
          item.parentElement = this
          if (!item.offsetParent) item.offsetParent = this
          this.children.push(item)
        }
      },
      appendChild(item) { this.append(item); return item },
      prepend(item) {
        item.parentElement = this
        if (!item.offsetParent) item.offsetParent = this
        this.children.unshift(item)
      },
      insertBefore(item, ref) {
        item.parentElement = this
        if (!item.offsetParent) item.offsetParent = this
        const idx = ref ? this.children.indexOf(ref) : -1
        if (idx >= 0) this.children.splice(idx, 0, item)
        else this.children.push(item)
        return item
      },
      remove() {
        if (!this.parentElement) return
        const idx = this.parentElement.children.indexOf(this)
        if (idx >= 0) this.parentElement.children.splice(idx, 1)
        this.parentElement = null
      },
      contains(target) {
        let cur = target
        while (cur) {
          if (cur === this) return true
          cur = cur.parentElement
        }
        return false
      },
      matches(sel) {
        return String(sel).split(',').some((part) => matchSingle(this, part.trim()))
      },
      closest(sel) {
        let cur = this
        while (cur) {
          if (cur.matches(sel)) return cur
          cur = cur.parentElement
        }
        return null
      },
      querySelector(sel) { return this.querySelectorAll(sel)[0] || null },
      querySelectorAll(sel) {
        const out = []
        const parts = String(sel).split(',').map((s) => s.trim()).filter(Boolean)
        const visit = (el, depth) => {
          for (const child of el.children) {
            for (const p of parts) {
              const direct = p.startsWith(':scope > ')
              const clean = direct ? p.slice(':scope > '.length).trim() : p
              if ((!direct || depth === 0) && matchSingle(child, clean)) {
                out.push(child)
                break
              }
            }
            visit(child, depth + 1)
          }
        }
        visit(this, 0)
        return out
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set())
        listeners.get(type).add(fn)
      },
      removeEventListener(type, fn) { listeners.get(type)?.delete(fn) },
      dispatch(type, event = {}) {
        const set = listeners.get(type)
        if (!set) return
        for (const fn of [...set]) fn({ target: this, ...event })
      },
      getBoundingClientRect() {
        if (this._rect) return this._rect
        if (typeof this.offsetWidth === 'number') {
          return {
            left: this.offsetLeft || 0,
            top: this.offsetTop || 0,
            width: this.offsetWidth,
            height: this.offsetHeight || 0,
            right: (this.offsetLeft || 0) + this.offsetWidth,
            bottom: (this.offsetTop || 0) + (this.offsetHeight || 0),
          }
        }
        return { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 }
      },
      getClientRects() { return this.hidden ? [] : [this.getBoundingClientRect()] },
      animate(keyframes, options) {
        let resolveFinished
        const finished = new Promise((r) => { resolveFinished = r })
        const anim = {
          keyframes,
          options,
          cancelled: false,
          finished,
          cancel() {
            this.cancelled = true
            const i = runningAnims.indexOf(this)
            if (i >= 0) runningAnims.splice(i, 1)
          },
          complete() {
            const i = runningAnims.indexOf(this)
            if (i >= 0) runningAnims.splice(i, 1)
            resolveFinished(this)
          },
        }
        animCalls.push(anim)
        runningAnims.push(anim)
        return anim
      },
      getAnimations() { return [...runningAnims] },
    }
    if (offsets) {
      node.offsetLeft = offsets.left ?? 0
      node.offsetTop = offsets.top ?? 0
      node.offsetWidth = offsets.width ?? 0
      node.offsetHeight = offsets.height ?? 0
    }
    return node
  }

  function matchSingle(node, sel) {
    if (!sel || sel === '*') return true
    if (sel === '[hidden]') return Boolean(node.hidden)
    if (sel.startsWith('#')) return node.id === sel.slice(1)
    if (sel.startsWith('.')) return node.classList.contains(sel.slice(1))
    const attrEq = sel.match(/^\[([a-zA-Z0-9-]+)="([^"]+)"\]$/)
    if (attrEq) return node.getAttribute(attrEq[1]) === attrEq[2]
    const attrHas = sel.match(/^\[([a-zA-Z0-9-]+)\]$/)
    if (attrHas) {
      const key = attrHas[1]
      if (key.startsWith('data-')) {
        const camel = key.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())
        return node.dataset[camel] !== undefined || node.getAttribute(key) !== null
      }
      return node.getAttribute(key) !== null
    }
    return node.tagName.toLowerCase() === sel.toLowerCase()
  }

  const root = createNode('html')
  const body = createNode('body')
  root.append(body)

  class FakeMutationObserver {
    constructor(cb) {
      this.cb = cb
      this.targets = []
      this.disconnected = false
      observers.push(this)
    }
    observe(target, opts) { this.targets.push({ target, opts }) }
    disconnect() { this.disconnected = true; this.targets = [] }
    trigger(records = []) { if (!this.disconnected) this.cb(records, this) }
  }

  class FakeResizeObserver {
    constructor(cb) {
      this.cb = cb
      this.targets = []
      this.disconnected = false
      resizeObservers.push(this)
    }
    observe(target) { this.targets.push(target) }
    disconnect() { this.disconnected = true; this.targets = [] }
    trigger() { if (!this.disconnected) this.cb([], this) }
  }

  const vtCalls = []
  const doc = {
    documentElement: root,
    body,
    readyState: 'loading',
    _listeners: new Map(),
    createElement: (tag) => createNode(tag),
    querySelector: (sel) => root.querySelector(sel),
    querySelectorAll: (sel) => root.querySelectorAll(sel),
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, new Set())
      this._listeners.get(type).add(fn)
    },
    removeEventListener(type, fn) { this._listeners.get(type)?.delete(fn) },
    dispatch(type, event = {}) {
      for (const fn of [...(this._listeners.get(type) || [])]) fn(event)
    },
  }

  if (withViewTransition) {
    doc.startViewTransition = (cb) => {
      if (viewTransitionThrows) throw new Error('vt unavailable')
      let resolveReady, rejectReady
      let resolveUpdateCallbackDone, rejectUpdateCallbackDone
      let resolveFinished, rejectFinished
      const ready = new Promise((res, rej) => { resolveReady = res; rejectReady = rej })
      const updateCallbackDone = new Promise((res, rej) => { resolveUpdateCallbackDone = res; rejectUpdateCallbackDone = rej })
      const finished = new Promise((res, rej) => { resolveFinished = res; rejectFinished = rej })
      const result = cb()
      const handle = {
        ready,
        updateCallbackDone,
        finished,
        result,
        resolveReady,
        rejectReady,
        resolveUpdateCallbackDone,
        rejectUpdateCallbackDone,
        resolveFinished,
        rejectFinished,
      }
      vtCalls.push(handle)
      return handle
    }
  }

  const context = vm.createContext({
    document: doc,
    innerWidth,
    innerHeight,
    matchMedia: (query) => (String(query).includes('pointer: fine') ? fineQuery : reducedQuery),
    MutationObserver: FakeMutationObserver,
    ResizeObserver: FakeResizeObserver,
    setTimeout: (fn, ms) => {
      const id = nextTimerId++
      timers.set(id, { fn, ms })
      return id
    },
    clearTimeout: (id) => { timers.delete(id) },
    requestAnimationFrame: (fn) => {
      const id = nextFrameId++
      frames.set(id, fn)
      return id
    },
    cancelAnimationFrame: (id) => { frames.delete(id) },
    Object,
    Set,
    Map,
    WeakMap,
    Boolean,
    Promise,
    Math,
    Number,
    String,
    Array,
  })
  context.globalThis = context
  context.window = context
  vm.runInContext(motionJs, context)

  const flushFrames = () => {
    const batch = [...frames.entries()]
    frames.clear()
    for (const [, fn] of batch) fn(16)
  }

  const flushTimers = () => {
    const batch = [...timers.entries()]
    timers.clear()
    for (const [, entry] of batch) entry.fn()
  }

  const triggerMediaChange = (matches) => {
    reducedQuery.matches = matches
    for (const fn of [...mediaListeners]) fn()
  }

  return {
    motion: context.DSHMotion,
    launcherMotion: context.launcherMotion,
    root,
    body,
    doc,
    createNode,
    observers,
    resizeObservers,
    timers,
    frames,
    vtCalls,
    flushFrames,
    flushTimers,
    triggerMediaChange,
  }
}

test('DSHMotion 与 launcherMotion 共享冻结表面并完整保留旧接口与新增物理令牌', () => {
  const h = createMotionHarness()
  assert.strictEqual(h.motion, h.launcherMotion, 'DSHMotion 与 launcherMotion 应指向同一冻结对象')
  assert.equal(Object.isFrozen(h.motion), true)
  assert.equal(Object.isFrozen(h.motion.duration), true)
  assert.equal(Object.isFrozen(h.motion.ease), true)
  assert.strictEqual(h.motion.onChange, h.motion.onReduceChange)

  // 既有基础刻度不得漂移
  assert.equal(h.motion.duration.instant, 120)
  assert.equal(h.motion.duration.fast, 150)
  assert.equal(h.motion.duration.base, 220)
  assert.equal(h.motion.duration.slow, 280)
  assert.equal(h.motion.duration.enter, 460)
  // 新增编排刻度与物理曲线
  assert.equal(h.motion.duration.staggerStep, 24)
  assert.equal(h.motion.duration.staggerMax, 160)
  assert.equal(h.motion.duration.themeFade, 260)
  assert.ok(h.motion.ease.silk.startsWith('cubic-bezier('))
  assert.ok(h.motion.ease.snappy.startsWith('cubic-bezier('))
  assert.ok(h.motion.ease.springSoft.startsWith('cubic-bezier('))
  assert.ok(h.motion.ease.springCrisp.startsWith('cubic-bezier('))

  // data-reduce-motion="1" 与 "true" 均应被识别
  assert.equal(h.motion.reduced(), false)
  h.root.dataset.reduceMotion = '1'
  assert.equal(h.motion.reduced(), true)
  delete h.root.dataset.reduceMotion
  h.root.dataset.reduceMotion = 'true'
  assert.equal(h.motion.reduced(), true)
  delete h.root.dataset.reduceMotion
  assert.equal(h.motion.reduced(), false)
})

test('reduced() 开启时彻底短路全部动效原语（animate / transitionPane / staggerReveal / withThemeTransition / installSlidingIndicator / animateToast / spotlight）', async () => {
  const h = createMotionHarness({ reducedMedia: true, withViewTransition: true })
  const node = h.createNode('div')
  assert.equal(h.motion.animate(node, [{ opacity: 0 }, { opacity: 1 }]), null)
  assert.equal(h.motion.transitionPane(node, { direction: 1 }), null)
  assert.equal(h.motion.animateToast(node, true), null)
  assert.equal(node._animCalls.length, 0)

  const grid = h.createNode('div')
  for (let i = 0; i < 4; i += 1) grid.append(h.createNode('div', { dataset: { id: `c-${i}` } }))
  assert.deepEqual([...h.motion.staggerReveal(grid, ':scope > *')], [])
  assert.equal(grid.children.every((c) => c._animCalls.length === 0), true)

  let applied = 0
  await h.motion.withThemeTransition(() => { applied += 1 }, { clientX: 200, clientY: 120 })
  assert.equal(applied, 1, '减少动态时主题回调仍应立即同步执行')
  assert.equal(h.vtCalls.length, 0, '减少动态时不调用 startViewTransition')
  assert.equal(h.root.classList.contains('theme-transitioning'), false)

  const seg = h.createNode('div', { offsets: { left: 0, top: 0, width: 200, height: 34 } })
  const tabA = h.createNode('button', { classes: ['is-active'], attrs: { 'aria-selected': 'true' }, offsets: { left: 4, top: 4, width: 92, height: 26 } })
  seg.append(tabA)
  const ctrl = h.motion.installSlidingIndicator(seg)
  assert.equal(ctrl.isActive(), false)
  assert.equal(seg.classList.contains('has-motion-indicator'), false)
  assert.equal(ctrl.indicator.hidden, true)
  ctrl.destroy()

  const card = h.createNode('div', { classes: ['theme-option'], rect: { left: 10, top: 10, width: 120, height: 80 } })
  const spot = h.motion.installSpotlight(h.doc)
  h.doc.dispatch('pointermove', { target: card, clientX: 50, clientY: 40, pointerType: 'mouse' })
  h.flushFrames()
  assert.equal(card.style.getPropertyValue('--mx'), '')
  spot.destroy()
})

test('installSlidingIndicator：首帧瞬移落位、切 tab 磁吸更新、ResizeObserver 同步、减动效实时退回与 destroy 清理', () => {
  const h = createMotionHarness()
  const seg = h.createNode('div', { classes: ['ra-pair-tabs'], offsets: { left: 0, top: 0, width: 220, height: 34 } })
  const tabA = h.createNode('button', { classes: ['is-active'], attrs: { 'aria-selected': 'true' }, offsets: { left: 3, top: 3, width: 100, height: 28 } })
  const tabB = h.createNode('button', { attrs: { 'aria-selected': 'false' }, offsets: { left: 106, top: 3, width: 111, height: 28 } })
  seg.append(tabA, tabB)

  const ctrl = h.motion.installSlidingIndicator(seg)
  assert.equal(seg.classList.contains('has-motion-indicator'), true)
  assert.equal(ctrl.isActive(), true)
  assert.equal(ctrl.indicator.classList.contains('is-instant'), true, '首次测量应带 is-instant 避免从 (0,0) 飞入')
  assert.equal(seg.style.getPropertyValue('--mi-x'), '3px')
  assert.equal(seg.style.getPropertyValue('--mi-w'), '100px')
  assert.equal(ctrl.indicator.style.transform, 'translate3d(3px, 3px, 0)')

  // 下一帧解除 is-instant，准备平滑滑动
  h.flushFrames()
  assert.equal(ctrl.indicator.classList.contains('is-instant'), false)

  // 切换到第二个 tab 并触发点击
  tabA.classList.remove('is-active')
  tabA.setAttribute('aria-selected', 'false')
  tabB.classList.add('is-active')
  tabB.setAttribute('aria-selected', 'true')
  seg.dispatch('click', { target: tabB })
  h.flushFrames()

  assert.equal(seg.style.getPropertyValue('--mi-x'), '106px')
  assert.equal(seg.style.getPropertyValue('--mi-w'), '111px')
  assert.equal(ctrl.indicator.style.transform, 'translate3d(106px, 3px, 0)')
  assert.equal(ctrl.indicator.classList.contains('is-instant'), false, '交互切换不应加 is-instant，确保弹簧过渡生效')

  // ResizeObserver 触发时瞬移对齐新宽度
  tabB.offsetWidth = 140
  h.resizeObservers.at(-1).trigger()
  h.flushFrames()
  assert.equal(seg.style.getPropertyValue('--mi-w'), '140px')
  assert.equal(ctrl.indicator.classList.contains('is-instant'), true)

  // 运行途中打开「减少动态」：立刻隐藏滑块并撤掉 has-motion-indicator
  h.triggerMediaChange(true)
  assert.equal(seg.classList.contains('has-motion-indicator'), false)
  assert.equal(ctrl.indicator.hidden, true)
  assert.equal(ctrl.isActive(), false)

  // 关闭「减少动态」：平滑恢复
  h.triggerMediaChange(false)
  assert.equal(seg.classList.contains('has-motion-indicator'), true)
  assert.equal(ctrl.indicator.hidden, false)

  // 销毁后彻底断开观察器并移除 DOM 节点
  ctrl.destroy()
  assert.equal(seg.classList.contains('has-motion-indicator'), false)
  assert.equal(seg.children.includes(ctrl.indicator), false)
  assert.equal(h.resizeObservers.at(-1).disconnected, true)

  // data-motion-indicator="off" 应安全退出
  const optedOut = h.createNode('div', { dataset: { motionIndicator: 'off' } })
  const noop = h.motion.installSlidingIndicator(optedOut)
  assert.equal(noop.isActive(), false)
  assert.equal(optedOut.children.length, 0)
})

test('staggerReveal：50 项列表严格封顶 160ms 延迟、SSE 同身份重画零闪烁、作用域变化或 reset 后正常重播', () => {
  const h = createMotionHarness()
  const grid = h.createNode('div', { id: 'environmentGrid' })
  for (let i = 0; i < 50; i += 1) {
    const card = h.createNode('div', { classes: ['profile-card'] })
    const btn = h.createNode('button', { classes: ['pack-card'], dataset: { environment: `env-${i}` }, textContent: `实例 ${i} · 空闲` })
    card.append(btn)
    grid.append(card)
  }

  const anims = h.motion.staggerReveal(grid, ':scope > .profile-card')
  assert.ok(anims.length > 0 && anims.length <= 24, '长列表应限制并发动画数，避免卡顿')
  assert.equal(anims[0].options.delay, 0)
  assert.equal(anims[1].options.delay, 24)
  assert.equal(anims[2].options.delay, 48)
  for (const a of anims) {
    assert.ok(a.options.delay <= 160, `单卡延迟 ${a.options.delay}ms 超过 160ms 上限`)
    assert.equal(a.options.fill, 'backwards', '使用 backwards 避免结束后锁死 CSS hover transform')
  }

  // 模拟 1.5s SSE 状态轮询：卡片业务 ID 不变，仅状态文案变动 → 不得重播动画
  grid.children[0].children[0].textContent = '实例 0 · 运行中'
  const second = h.motion.staggerReveal(grid, ':scope > .profile-card')
  assert.equal(second.length, 0, '列表身份未变时不得重复播阶梯入场')

  // 切换设备作用域（列表 ID 列表变化）→ 自动播新一轮阶梯入场
  grid.children.length = 0
  for (let i = 0; i < 3; i += 1) {
    const card = h.createNode('div', { classes: ['profile-card'] })
    card.append(h.createNode('button', { dataset: { environment: `remote-${i}` } }))
    grid.append(card)
  }
  const third = h.motion.staggerReveal(grid, ':scope > .profile-card')
  assert.equal(third.length, 3)
  assert.deepEqual([...third].map((a) => a.options.delay), [0, 24, 48])

  // 手动 resetStagger 后同批元素可显式重播
  h.motion.resetStagger(grid)
  const fourth = h.motion.staggerReveal(grid, ':scope > .profile-card')
  assert.equal(fourth.length, 3)
})

test('installSlidingIndicator 进阶：underline 纯 transform 模式与 BCR 几何回退', () => {
  const h = createMotionHarness()
  const bar = h.createNode('div', {
    dataset: { motionIndicator: 'underline' },
    rect: { left: 100, top: 40, width: 300, height: 36 },
  })
  const tab1 = h.createNode('button', {
    attrs: { 'aria-selected': 'true' },
    rect: { left: 112, top: 40, width: 88, height: 36 },
  })
  bar.append(tab1)
  // 无 offsetWidth/offsetHeight 时自动回退到 getBoundingClientRect 相对定位
  const ctrl = h.motion.installSlidingIndicator(bar)
  assert.equal(ctrl.isActive(), true)
  assert.equal(bar.style.getPropertyValue('--mi-x'), '12px')
  assert.equal(bar.style.getPropertyValue('--mi-w'), '88px')
  assert.equal(ctrl.indicator.style.transform, 'translate3d(12px, 36px, 0) scaleX(88)')
  ctrl.destroy()
})

test('installSlidingIndicator：容器重建子节点冲掉 indicator 后自动补挂载、瞬移落位且无观察器死循环', () => {
  const h = createMotionHarness()
  const bar = h.createNode('div', {
    id: 'environmentDeviceBar',
    classes: ['sess-device-bar', 'env-device-bar'],
    dataset: { motionIndicator: 'pill' },
    offsets: { left: 0, top: 0, width: 320, height: 36 },
  })
  const localBtn = h.createNode('button', {
    classes: ['sess-device-pill', 'is-active'],
    attrs: { 'aria-selected': 'true' },
    offsets: { left: 0, top: 0, width: 72, height: 31 },
  })
  const remoteBtn = h.createNode('button', {
    classes: ['sess-device-pill'],
    attrs: { 'aria-selected': 'false' },
    offsets: { left: 78, top: 0, width: 112, height: 31 },
  })
  bar.append(localBtn, remoteBtn)

  const ctrl = h.motion.installSlidingIndicator(bar)
  h.flushFrames()
  const barObserver = h.observers.find((obs) => obs.targets.some((t) => t.target === bar))
  assert.ok(barObserver, '应为分段容器挂载 MutationObserver')
  assert.equal(ctrl.indicator.parentElement, bar)
  assert.equal(ctrl.indicator.classList.contains('is-instant'), false)

  // 模拟 environments-page.js 用 innerHTML 重绘所有设备按钮：旧 pill 被摘离 DOM
  const oldChildren = [...bar.children]
  for (const child of oldChildren) child.parentElement = null
  bar.children.length = 0
  const freshLocal = h.createNode('button', {
    classes: ['sess-device-pill'],
    attrs: { 'aria-selected': 'false' },
    offsets: { left: 0, top: 0, width: 72, height: 31 },
  })
  const freshRemote = h.createNode('button', {
    classes: ['sess-device-pill', 'is-active'],
    attrs: { 'aria-selected': 'true' },
    offsets: { left: 78, top: 0, width: 118, height: 31 },
  })
  bar.append(freshLocal, freshRemote)
  assert.equal(ctrl.indicator.parentElement, null, '重绘后原 pill 已被冲掉出 DOM')

  // 触发容器重建的 childList 变更记录
  barObserver.trigger([{
    type: 'childList',
    target: bar,
    removedNodes: oldChildren,
    addedNodes: [freshLocal, freshRemote],
  }])
  h.flushFrames()

  assert.equal(ctrl.indicator.parentElement, bar, 'update() 应自动把 indicator 重新挂回容器')
  assert.equal(bar.children[0], ctrl.indicator, '补挂应回到首位，保持 z-index 底层顺序')
  assert.equal(bar.classList.contains('has-motion-indicator'), true)
  assert.equal(bar.style.getPropertyValue('--mi-x'), '78px')
  assert.equal(bar.style.getPropertyValue('--mi-w'), '118px')
  assert.equal(ctrl.indicator.style.transform, 'translate3d(78px, 0px, 0)')
  assert.equal(ctrl.indicator.classList.contains('is-instant'), true, '补挂当帧应瞬移落位，避免从 (0,0) 飞入')

  // 先清掉下一帧解除 is-instant 的 settleFrame
  h.flushFrames()
  assert.equal(ctrl.indicator.classList.contains('is-instant'), false)
  assert.equal(h.frames.size, 0)

  // 模拟浏览器异步派发「补挂 pill」自身产生的 childList 记录 → 必须被忽略，不能排入新一轮 rAF 形成死循环
  barObserver.trigger([{
    type: 'childList',
    target: bar,
    removedNodes: [],
    addedNodes: [ctrl.indicator],
  }])
  assert.equal(h.frames.size, 0, '纯补挂 indicator 的 childList 记录必须被忽略，杜绝自我循环')

  ctrl.destroy()
})

test('withThemeTransition 回调抛错时仍须清理 theme-transitioning 类，避免残留', async () => {
  const h = createMotionHarness({ withViewTransition: false })
  await assert.rejects(
    () => h.motion.withThemeTransition(() => { throw new Error('boom') }),
    /boom/,
  )
  assert.equal(h.root.classList.contains('theme-transitioning'), false)
  assert.equal(h.timers.size, 0)
})

test('withThemeTransition 并发切换跳过旧过渡：非径向模式不产生 unhandledRejection 且旧 finished 不误清新过渡类', async () => {
  const unhandled = []
  const onUnhandled = (reason) => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)
  try {
    const h = createMotionHarness({ withViewTransition: true })
    // 第一次调用（非径向交叉淡入）
    const p1 = h.motion.withThemeTransition(() => {})
    assert.equal(h.vtCalls.length, 1)
    assert.equal(h.root.classList.contains('theme-vt-fade'), true)

    // 紧接着第二次调用（并发打断旧过渡，模拟连点色板/深色/字体）
    const p2 = h.motion.withThemeTransition(() => {})
    assert.equal(h.vtCalls.length, 2)
    assert.equal(h.root.classList.contains('theme-vt-fade'), true)

    // 模拟 Chromium 跳过第一个过渡：同时 reject ready / updateCallbackDone / finished
    const abortErr = new Error('Transition was skipped')
    abortErr.name = 'AbortError'
    h.vtCalls[0].rejectUpdateCallbackDone(abortErr)
    h.vtCalls[0].rejectReady(abortErr)
    h.vtCalls[0].rejectFinished(abortErr)
    await p1
    await new Promise((r) => setImmediate(r))

    assert.equal(unhandled.length, 0, `非径向模式被跳过不应触发 unhandledRejection，实际收到: ${unhandled.length}`)
    assert.equal(h.root.classList.contains('theme-vt-fade'), true, '旧过渡结束不得把新过渡刚挂上的 theme-vt-fade 提前清掉')

    // 第二个过渡正常完成后才清理类
    h.vtCalls[1].resolveUpdateCallbackDone()
    h.vtCalls[1].resolveReady()
    h.vtCalls[1].resolveFinished()
    await p2
    assert.equal(h.root.classList.contains('theme-vt-fade'), false, '最新过渡结束后应彻底清理 theme-vt-fade')
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})

test('withThemeTransition：优先 View Transitions API（含径向扩散），无 API 或抛错时降级定时类并彻底清理', async () => {
  // 1) 原生 View Transitions API + 点击源点径向扩散
  const hVt = createMotionHarness({ withViewTransition: true })
  let themeValue = 'light'
  const vtPromise = hVt.motion.withThemeTransition(() => { themeValue = 'dark' }, { clientX: 640, clientY: 400 })
  assert.equal(themeValue, 'dark')
  assert.equal(hVt.vtCalls.length, 1)
  assert.equal(hVt.root.classList.contains('theme-vt-radial'), true)
  assert.equal(hVt.root.style.getPropertyValue('--theme-x'), '640px')
  assert.equal(hVt.root.style.getPropertyValue('--theme-y'), '400px')

  hVt.vtCalls[0].resolveReady()
  await Promise.resolve()
  assert.equal(hVt.root._animCalls.length, 1, 'ready 后应对 ::view-transition-new(root) 播径向 clipPath')
  assert.equal(hVt.root._animCalls[0].options.pseudoElement, '::view-transition-new(root)')

  hVt.vtCalls[0].resolveFinished()
  await vtPromise
  assert.equal(hVt.root.classList.contains('theme-vt-radial'), false, '结束后清理 theme-vt-radial')
  assert.equal(hVt.root.style.getPropertyValue('--theme-x'), '')

  // 2) 无 View Transitions API：降级 html.theme-transitioning，260ms 后自动摘除
  const hFallback = createMotionHarness({ withViewTransition: false })
  let count = 0
  await hFallback.motion.withThemeTransition(() => { count += 1 })
  assert.equal(count, 1)
  assert.equal(hFallback.root.classList.contains('theme-transitioning'), true)
  assert.equal(hFallback.timers.size, 1)
  const firstTimer = [...hFallback.timers.values()][0]
  assert.equal(firstTimer.ms, 260)

  // 连续快速切两次主题：重设定时器，不提前清空类
  await hFallback.motion.withThemeTransition(() => { count += 1 })
  assert.equal(count, 2)
  assert.equal(hFallback.timers.size, 1)
  assert.equal(hFallback.root.classList.contains('theme-transitioning'), true)

  hFallback.flushTimers()
  assert.equal(hFallback.root.classList.contains('theme-transitioning'), false, '定时结束后必须摘除 theme-transitioning，避免拖慢悬停')

  // 3) startViewTransition 抛错时安全降级且不重复执行回调
  const hErr = createMotionHarness({ withViewTransition: true, viewTransitionThrows: true })
  let errCount = 0
  await hErr.motion.withThemeTransition(() => { errCount += 1 })
  assert.equal(errCount, 1)
  assert.equal(hErr.root.classList.contains('theme-transitioning'), true)
  hErr.flushTimers()
  assert.equal(hErr.root.classList.contains('theme-transitioning'), false)
})

test('transitionPane 与 autoObservePanes：方向性切入、保护首页毛玻璃祖先、总览↔详情双向联动', () => {
  const h = createMotionHarness()
  // #pane-control 必须只动画内部 .launch-presets，不能动毛玻璃祖先
  const controlPane = h.createNode('section', { id: 'pane-control', classes: ['pane'] })
  const presets = h.createNode('div', { classes: ['launch-presets'] })
  controlPane.append(presets)
  h.motion.transitionPane(controlPane, { direction: 1 })
  assert.equal(controlPane._animCalls.length, 0, '不得直接动画 #pane-control，避免阻断毛玻璃采样')
  assert.equal(presets._animCalls.length, 1)

  // 实例页总览 ↔ 详情钻取观察
  const envOverview = h.createNode('div', { id: 'environmentOverview', hidden: false })
  const envView = h.createNode('div', { id: 'environmentView', hidden: true })
  h.body.append(envOverview, envView)
  const paneObs = h.motion.autoObservePanes(h.doc)

  // 进入详情：从右侧轻滑入 (+12px)
  envOverview.hidden = true
  envView.hidden = false
  for (const obs of h.observers) obs.trigger()
  assert.equal(envView._animCalls.length, 1)
  assert.equal(envView._animCalls[0].keyframes[0].transform, 'translate3d(12px, 0, 0)')

  // 返回总览：从左侧轻滑回 (-10px)
  envView.hidden = true
  envOverview.hidden = false
  for (const obs of h.observers) obs.trigger()
  assert.equal(envOverview._animCalls.length, 1)
  assert.equal(envOverview._animCalls[0].keyframes[0].transform, 'translate3d(-10px, 0, 0)')

  paneObs.destroy()
})

test('syncPopoverPlacement 与 installSpotlight：方向感知弹层与 rAF 节流微光', () => {
  const h = createMotionHarness({ finePointer: true })
  const trigger = h.createNode('button', { attrs: { 'aria-controls': 'demoMenu' }, rect: { left: 100, top: 500, width: 160, height: 36 } })
  const panel = h.createNode('div', { id: 'demoMenu', classes: ['select-panel', 'ui-select-panel'], rect: { left: 100, top: 260, width: 160, height: 230 } })
  h.body.append(trigger, panel)

  assert.equal(h.motion.syncPopoverPlacement(panel), 'top', '面板在触发器上方时应标 data-placement="top"')
  assert.equal(panel.dataset.placement, 'top')

  panel._rect = { left: 100, top: 542, width: 160, height: 180 }
  assert.equal(h.motion.syncPopoverPlacement(panel), 'bottom', '面板在触发器下方时应标 data-placement="bottom"')
  assert.equal(panel.dataset.placement, 'bottom')

  // rAF 节流卡片微光：同一帧内多次 pointermove 只合并成一次写入
  const card = h.createNode('div', { classes: ['theme-option'], rect: { left: 20, top: 30, width: 200, height: 120 } })
  const spot = h.motion.installSpotlight(h.doc)
  h.doc.dispatch('pointermove', { target: card, clientX: 60, clientY: 70, pointerType: 'mouse' })
  h.doc.dispatch('pointermove', { target: card, clientX: 120, clientY: 90, pointerType: 'mouse' })
  assert.equal(h.frames.size, 1, '同帧内多次 pointermove 仅排入单个 rAF')
  h.flushFrames()
  assert.equal(card.style.getPropertyValue('--mx'), '100.0px')
  assert.equal(card.style.getPropertyValue('--my'), '60.0px')
  assert.equal(card.dataset.spotlightActive, 'true')

  // 触屏 pointerType='touch' 不应触发
  h.doc.dispatch('pointerleave', { target: card })
  assert.equal(card.dataset.spotlightActive, undefined)
  h.doc.dispatch('pointermove', { target: card, clientX: 80, clientY: 80, pointerType: 'touch' })
  assert.equal(card.dataset.spotlightActive, undefined)
  spot.destroy()
})

test('motion.css 静态护栏：物理令牌、三重减少动态熔断、纯 GPU 关键帧（无布局属性动画）且不污染首页启动项', () => {
  // 1. 语义曲线与关键帧名称完整
  for (const token of [
    '--ease-silk:',
    '--ease-snappy:',
    '--ease-spring-soft:',
    '--ease-spring-crisp:',
    '@keyframes dsh-status-halo',
    '@keyframes dsh-shimmer',
    '.motion-indicator',
    'html.theme-transitioning',
    '::view-transition',
  ]) {
    assert.ok(motionCss.includes(token), `motion.css 应定义 ${token}`)
  }

  // 2. 三重减少动态熔断（prefers-reduced-motion + html.reduce-motion + data-reduce-motion="1"/"true"）
  assert.match(motionCss, /@media \(prefers-reduced-motion:\s*reduce\)/, '必须包含 prefers-reduced-motion 媒体查询')
  assert.match(motionCss, /html\.reduce-motion \*,\s*html\.reduce-motion \*::before,\s*html\.reduce-motion \*::after/, '必须包含 html.reduce-motion 全局熔断')
  assert.match(motionCss, /html\[data-reduce-motion="1"\]/, '必须兼容 data-reduce-motion="1"')
  assert.match(motionCss, /html\[data-reduce-motion="true"\]/, '必须兼容 data-reduce-motion="true"')

  // 3. 所有 @keyframes 块严禁动画布局属性（width / height / top / left / right / bottom / margin / padding / background-position）
  const keyframeBlocks = []
  const kfStart = /@keyframes\s+([a-zA-Z0-9_-]+)\s*\{/g
  let match
  while ((match = kfStart.exec(motionCss))) {
    let depth = 1
    let cursor = kfStart.lastIndex
    while (cursor < motionCss.length && depth > 0) {
      if (motionCss[cursor] === '{') depth += 1
      else if (motionCss[cursor] === '}') depth -= 1
      cursor += 1
    }
    keyframeBlocks.push({ name: match[1], body: motionCss.slice(kfStart.lastIndex, cursor - 1) })
  }
  assert.ok(keyframeBlocks.length >= 6, 'motion.css 应包含完整的关键帧集合')
  const layoutPropRe = /(?:^|[;{\s])(width|height|top|left|right|bottom|margin|padding|background-position)\s*:/i
  for (const kf of keyframeBlocks) {
    assert.doesNotMatch(kf.body, layoutPropRe, `@keyframes ${kf.name} 只能动画 GPU 合成属性，禁止出现布局属性`)
  }

  // 4. transition 声明同样不动画布局属性
  const transitionDecls = [...motionCss.matchAll(/\btransition\s*:\s*([^;]+);/gi)].map((m) => m[1])
  for (const decl of transitionDecls) {
    assert.doesNotMatch(decl, /\b(width|height|top|left|right|bottom|margin|padding)\b/i, `transition 不应动画布局属性: ${decl}`)
  }

  // 5. 遵守 home-motion-ui.test.mjs 约束：不给首页 .launch-preset 加 ::before 悬浮底板
  assert.doesNotMatch(motionCss, /\.launch-preset(?::hover)?::before/, '不得给首页 .launch-preset 增加 ::before 悬浮铺底')
})

test('P0 回归（Blink WHATWG §7.1 规范语义）：开启 reduceMotion 零微任务死循环、零多余 classList.remove、滑块零 rAF 泄漏', async () => {
  // 模拟真实 Blink：DOMTokenList.remove/add 即使目标类不存在也无条件派发 class MutationRecord（微任务队列）
  const h = createMotionHarness()
  let rootMutationDeliveries = 0
  let rootRemoveCalls = 0
  let containerRemoveCalls = 0
  let queuedMicrotasks = 0
  const pendingRecords = new Map()

  function queueBlinkMutation(target, record) {
    for (const obs of h.observers) {
      if (obs.disconnected) continue
      const matched = obs.targets.some((entry) => {
        const opts = entry.opts || {}
        if (record.type === 'attributes' && !opts.attributes) return false
        if (record.type === 'attributes' && Array.isArray(opts.attributeFilter) && !opts.attributeFilter.includes(record.attributeName)) {
          return false
        }
        return entry.target === target || (opts.subtree && entry.target.contains(target))
      })
      if (!matched) continue
      if (!pendingRecords.has(obs)) {
        pendingRecords.set(obs, [])
        queuedMicrotasks += 1
        assert.ok(queuedMicrotasks < 40, `检测到 MutationObserver 失控循环（已入队 ${queuedMicrotasks} 次）`)
        Promise.resolve().then(() => {
          const batch = pendingRecords.get(obs)
          pendingRecords.delete(obs)
          if (!batch?.length || obs.disconnected) return
          if (obs.targets.some((t) => t.target === h.root)) rootMutationDeliveries += 1
          obs.trigger(batch)
        })
      }
      pendingRecords.get(obs).push(record)
    }
  }

  function installBlinkClassList(node, onRemove = null) {
    const origAdd = node.classList.add.bind(node.classList)
    const origRemove = node.classList.remove.bind(node.classList)
    node.classList.add = (...names) => {
      origAdd(...names)
      queueBlinkMutation(node, { type: 'attributes', attributeName: 'class', target: node })
    }
    node.classList.remove = (...names) => {
      onRemove?.(names)
      origRemove(...names)
      // Blink 即使类原本不存在也会派发 MutationRecord
      queueBlinkMutation(node, { type: 'attributes', attributeName: 'class', target: node })
    }
  }

  installBlinkClassList(h.root, () => { rootRemoveCalls += 1 })

  // 挂一个真实分段滑块并完成首次落位
  const seg = h.createNode('div', { classes: ['ra-pair-tabs'], offsets: { left: 0, top: 0, width: 220, height: 34 } })
  const tabA = h.createNode('button', { classes: ['is-active'], attrs: { 'aria-selected': 'true' }, offsets: { left: 3, top: 3, width: 100, height: 28 } })
  const tabB = h.createNode('button', { attrs: { 'aria-selected': 'false' }, offsets: { left: 106, top: 3, width: 111, height: 28 } })
  seg.append(tabA, tabB)
  h.body.append(seg)
  installBlinkClassList(seg, () => { containerRemoveCalls += 1 })

  const ctrl = h.motion.installSlidingIndicator(seg)
  installBlinkClassList(ctrl.indicator)
  h.flushFrames()
  await new Promise((r) => setImmediate(r))

  // 触发 DOMContentLoaded 激活 observeDynamicChrome（含 clearThemeTransitionState 的 onReduceChange 订阅）
  h.doc.dispatch('DOMContentLoaded')
  const spyStates = []
  const offSpy = h.motion.onReduceChange((val) => spyStates.push(val))

  // 清零基线计数
  rootRemoveCalls = 0
  containerRemoveCalls = 0
  rootMutationDeliveries = 0
  h.frames.clear()

  // 场景 A：无进行中主题过渡时开启 reduceMotion（对齐 #reduceMotion 勾选）
  h.root.dataset.reduceMotion = 'true'
  h.root.classList.add('reduce-motion')
  queueBlinkMutation(h.root, { type: 'attributes', attributeName: 'data-reduce-motion', target: h.root })

  await new Promise((r) => setImmediate(r))
  await new Promise((r) => setImmediate(r))

  assert.deepEqual(spyStates, [true], '开启 reduceMotion 应仅触发 1 次 onReduceChange')
  assert.equal(rootRemoveCalls, 0, '无主题过渡类时 clearThemeTransitionState 不得调用 root.classList.remove')
  assert.equal(containerRemoveCalls, 1, '滑块仅在摘除 has-motion-indicator 时调用 1 次 remove')
  assert.equal(h.frames.size, 0, '减少动态生效后不得排入任何滑块 rAF 循环')

  // 场景 B：减少动态已开启状态下，外部对 root 执行 Blink 空 remove 或容器触发 ResizeObserver/MutationObserver/click
  h.root.classList.remove('non-existent-class')
  seg.classList.remove('non-existent-class')
  h.resizeObservers.at(-1).trigger()
  seg.dispatch('click', { target: tabB })
  await new Promise((r) => setImmediate(r))

  assert.deepEqual(spyStates, [true], '无关 class 变更不得再次触发 onReduceChange')
  assert.equal(h.frames.size, 0, 'reduced() 期间 ResizeObserver/MutationObserver/click 均不得排入 rAF')
  assert.equal(rootMutationDeliveries <= 2, true, `root MutationObserver 触发次数应极小，实际: ${rootMutationDeliveries}`)

  // 场景 C：主题过渡进行中突然开启 reduceMotion → 仅清理 1 次且不循环
  h.root.dataset.reduceMotion = 'false'
  h.root.classList.remove('reduce-motion')
  await new Promise((r) => setImmediate(r))
  h.flushFrames()

  await h.motion.withThemeTransition(() => {})
  assert.equal(h.root.classList.contains('theme-transitioning'), true)
  const countBefore = spyStates.length

  h.root.dataset.reduceMotion = 'true'
  h.root.classList.add('reduce-motion')
  await new Promise((r) => setImmediate(r))
  await new Promise((r) => setImmediate(r))

  assert.equal(h.root.classList.contains('theme-transitioning'), false, '开启 reduceMotion 时应立即清理活跃的 theme-transitioning')
  assert.equal(spyStates.length, countBefore + 1, '清理活跃主题类引发的 class 变更也不得再次回调 onReduceChange')
  assert.equal(h.frames.size, 0, '稳态下零 rAF 残留')

  offSpy()
  ctrl.destroy()
})

test('被 dsh 标签盖着时切进来的面板（data-motion-instant）：揭开时已就位，不补淡入、不错峰卡片', async () => {
  const h = createMotionHarness()
  const build = (id) => {
    const pane = h.createNode('section', { id, classes: ['pane'] })
    const grid = h.createNode('div', { classes: ['theme-options'] })
    const cards = [0, 1, 2].map(() => h.createNode('button', { classes: ['theme-option'] }))
    grid.append(...cards)
    pane.append(grid)
    h.body.append(pane)
    return { pane, cards }
  }
  const covered = build('pane-settings')
  const normal = build('pane-plugins')
  const paneObs = h.motion.autoObservePanes(h.doc)
  const activate = async (pane) => {
    pane.classList.add('active')
    for (const obs of h.observers) obs.trigger()
    await Promise.resolve()
    await Promise.resolve()
    h.flushFrames()
  }
  const animated = ({ pane, cards }) => pane._animCalls.length + cards.reduce((sum, card) => sum + card._animCalls.length, 0)

  covered.pane.dataset.motionInstant = 'true'
  await activate(covered.pane)
  assert.equal(animated(covered), 0, '标记过的激活不补淡入，也不排卡片错峰')
  assert.equal(covered.pane.dataset.motionInstant, undefined, '标记只管这一次激活')

  await activate(normal.pane)
  assert.ok(normal.pane._animCalls.length > 0, '普通激活照旧补淡入')
  assert.ok(normal.cards.some((card) => card._animCalls.length > 0), '普通激活照旧错峰卡片')

  // 标记读完即清：同一面板下次正常激活恢复动画
  covered.pane.classList.remove('active')
  for (const obs of h.observers) obs.trigger()
  await activate(covered.pane)
  assert.ok(covered.pane._animCalls.length > 0)
  paneObs.destroy()
})
