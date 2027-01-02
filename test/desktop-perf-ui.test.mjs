import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const waterJs = readFileSync(join(ROOT, 'src/public/water.js'), 'utf8')
const idleJs = readFileSync(join(ROOT, 'src/public/idle.js'), 'utf8')
const mascotJs = readFileSync(join(ROOT, 'src/public/mascot.js'), 'utf8')

const SVG_STYLES = ['amber-daisy', 'star-cat', 'snow-dragon']
const EXPECTED_STYLES = ['classic', 'big-fish', 'whale', 'sakura-cat', 'kitsune', 'cyber-fish', ...SVG_STYLES]

function createClassList(initial = []) {
  const set = new Set(initial)
  return {
    _set: set,
    add(...names) { for (const n of names) set.add(n) },
    remove(...names) { for (const n of names) set.delete(n) },
    contains: (n) => set.has(n),
    toggle(n, force) {
      const next = force === undefined ? !set.has(n) : Boolean(force)
      if (next) set.add(n)
      else set.delete(n)
      return next
    },
  }
}

/* ============================================================================
 * 1. water.js 性能护栏：subpage-open 冻结/恢复、560 分辨率上限、uActiveRipples 跳过
 * ============================================================================ */

function createWaterHarness({
  innerWidth = 1920,
  innerHeight = 1080,
  initialSubpageOpen = false,
  reduced = false,
  withSharedMotion = false,
  colorScheme = 'light',
} = {}) {
  let compiledFragment = ''
  let drawCalls = 0
  let viewportCalls = []
  const uniformHistory = []
  const latestUniforms = new Map()
  const uniform3fvCalls = []
  const observers = []
  const winListeners = new Map()
  const docListeners = new Map()
  const canvasListeners = new Map()
  const reduceListeners = new Set()
  const frames = new Map()
  let nextFrameId = 1
  let rafScheduled = 0
  let sharedReduced = reduced
  let mediaReduced = reduced

  const gl = {
    VERTEX_SHADER: 35633,
    FRAGMENT_SHADER: 35632,
    COMPILE_STATUS: 35713,
    LINK_STATUS: 35714,
    ARRAY_BUFFER: 34962,
    STATIC_DRAW: 35044,
    FLOAT: 5126,
    TRIANGLES: 4,
    createShader: (type) => ({ type, src: '' }),
    shaderSource(shader, src) {
      shader.src = src
      if (shader.type === this.FRAGMENT_SHADER) compiledFragment = src
    },
    compileShader() {},
    getShaderParameter: () => true,
    getShaderInfoLog: () => '',
    deleteShader() {},
    createProgram: () => ({}),
    attachShader() {},
    linkProgram() {},
    getProgramParameter: () => true,
    useProgram() {},
    createBuffer: () => ({}),
    bindBuffer() {},
    bufferData() {},
    getAttribLocation: () => 0,
    enableVertexAttribArray() {},
    vertexAttribPointer() {},
    getUniformLocation: (_prog, name) => ({ name }),
    uniform1f(loc, val) {
      if (!loc) return
      latestUniforms.set(loc.name, val)
      uniformHistory.push({ name: loc.name, value: val })
    },
    uniform2f(loc, a, b) {
      if (!loc) return
      latestUniforms.set(loc.name, [a, b])
    },
    uniform3fv(loc, arr) {
      if (!loc) return
      const copy = Array.from(arr)
      latestUniforms.set(loc.name, copy)
      uniform3fvCalls.push({ name: loc.name, value: copy })
    },
    viewport(x, y, w, h) {
      viewportCalls.push({ x, y, w, h })
    },
    drawArrays() {
      drawCalls += 1
    },
  }

  const canvas = {
    width: 0,
    height: 0,
    hidden: false,
    getContext: (kind) => (kind === 'webgl' ? gl : null),
    addEventListener(type, fn) {
      if (!canvasListeners.has(type)) canvasListeners.set(type, new Set())
      canvasListeners.get(type).add(fn)
    },
    removeEventListener(type, fn) {
      canvasListeners.get(type)?.delete(fn)
    },
    dispatchEvent(ev) {
      for (const fn of [...(canvasListeners.get(ev.type) || [])]) fn(ev)
    },
  }

  const root = {
    dataset: { colorScheme, themePreset: 'ocean' },
    classList: createClassList(),
  }
  const body = {
    classList: createClassList(initialSubpageOpen ? ['subpage-open'] : []),
  }

  const documentObj = {
    documentElement: root,
    body,
    hidden: false,
    querySelector: (sel) => (sel === '.water-surface' ? canvas : null),
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set())
      docListeners.get(type).add(fn)
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn)
    },
    dispatchEvent(ev) {
      for (const fn of [...(docListeners.get(ev.type) || [])]) fn(ev)
    },
  }

  class FakeMutationObserver {
    constructor(cb) {
      this.cb = cb
      this.targets = []
      this.disconnected = false
      observers.push(this)
    }
    observe(target, options) {
      this.targets.push({ target, options })
    }
    disconnect() {
      this.disconnected = true
    }
  }

  const mediaListeners = new Set()
  const mediaQuery = {
    get matches() { return mediaReduced },
    addEventListener(type, fn) { if (type === 'change') mediaListeners.add(fn) },
    removeEventListener(type, fn) { if (type === 'change') mediaListeners.delete(fn) },
  }

  const paletteTokens = {
    '--water-top': '#dceefa',
    '--water-mid': '#c4def5',
    '--water-deep': '#adcce8',
    '--water-foam': '#f2faff',
  }

  const launcherMotion = withSharedMotion ? {
    reduced: () => sharedReduced,
    onReduceChange(fn) {
      reduceListeners.add(fn)
      return () => reduceListeners.delete(fn)
    },
  } : undefined

  const context = vm.createContext({
    document: documentObj,
    innerWidth,
    innerHeight,
    Float32Array,
    Math,
    Object,
    String,
    Number,
    Boolean,
    console,
    launcherMotion,
    getComputedStyle: () => ({ getPropertyValue: (k) => paletteTokens[k] || '' }),
    matchMedia: () => mediaQuery,
    MutationObserver: FakeMutationObserver,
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

  vm.runInContext(waterJs, context)

  const notify = (target, attributeName = 'class') => {
    for (const obs of observers) {
      if (obs.disconnected) continue
      if (obs.targets.some((t) => t.target === target)) {
        obs.cb([{ type: 'attributes', target, attributeName }])
      }
    }
  }

  const stepFrame = (now) => {
    const batch = [...frames.entries()]
    frames.clear()
    for (const [, fn] of batch) fn(now)
  }

  const dispatchWin = (ev) => {
    for (const fn of [...(winListeners.get(ev.type) || [])]) fn(ev)
  }

  return {
    context,
    canvas,
    root,
    body,
    documentObj,
    observers,
    frames,
    winListeners,
    docListeners,
    reduceListeners,
    mediaListeners,
    paletteTokens,
    get compiledFragment() { return compiledFragment },
    get drawCalls() { return drawCalls },
    resetDrawCalls() { drawCalls = 0 },
    get viewportCalls() { return viewportCalls },
    get rafScheduled() { return rafScheduled },
    resetRafScheduled() { rafScheduled = 0 },
    latestUniforms,
    uniform3fvCalls,
    resetUniform3fvCalls() { uniform3fvCalls.length = 0 },
    notify,
    stepFrame,
    dispatchWin,
  }
}

test('water.js：设置子页仍保持动态与实时换色，仅在真正遮挡或隐藏时冻结 WebGL，contextlost 彻底清理', () => {
  const h = createWaterHarness({ withSharedMotion: true })
  assert.equal(h.drawCalls, 1, '首屏主页仅执行 1 次初始绘制（无冗余双绘）')
  assert.equal(h.frames.size, 1, '首页可见时启动 rAF')

  // 正常推帧：24fps 节流绘制
  h.stepFrame(100)
  h.stepFrame(160)
  assert.equal(h.drawCalls, 2)

  // 打开设置子页（半透明毛玻璃壳下水面仍可见）：保持动态循环，切换主题实时重绘新水色
  h.resetDrawCalls()
  h.body.classList.add('subpage-open')
  h.paletteTokens['--water-top'] = '#ff0000'
  h.root.dataset.themePreset = 'sakura'
  h.notify(h.root, 'data-theme-preset')
  assert.equal(h.drawCalls, 1, '子页内切换主题必须立刻重绘最新水色')
  assert.deepEqual(h.latestUniforms.get('uTop'), [1, 0, 0], '实时同步新主题水面配色')
  assert.equal(h.frames.size, 1, '子页可见期间动态水面继续运行')
  assert.equal(typeof h.context.window.syncWaterBackdrop, 'function', '暴露 syncWaterBackdrop 供 View Transitions 同步重绘')

  // 真正被内部 DSH 标签覆盖（internal-dsh-active）：立即取消 rAF 且不再空绘
  h.resetDrawCalls()
  h.resetRafScheduled()
  h.root.classList.add('internal-dsh-active')
  h.notify(h.root, 'class')
  assert.equal(h.frames.size, 0, 'internal-dsh-active 必须立即取消 rAF')
  assert.equal(h.rafScheduled, 0, 'internal-dsh-active 不得再排入 rAF')
  assert.equal(h.drawCalls, 0, 'internal-dsh-active 期间不得浪费 WebGL 重绘')

  // 隐藏背景（background-hidden）时即使改主题也不空绘
  h.root.classList.remove('internal-dsh-active')
  h.root.classList.add('background-hidden')
  h.paletteTokens['--water-top'] = '#00ff00'
  h.root.dataset.themePreset = 'forest'
  h.notify(h.root, 'class')
  assert.equal(h.frames.size, 0)
  assert.equal(h.drawCalls, 0, 'background-hidden 期间不得空绘 WebGL')

  // 恢复可见：立即读取最新配色重绘并恢复 rAF
  h.root.classList.remove('background-hidden')
  h.notify(h.root, 'class')
  assert.equal(h.drawCalls, 1, '恢复可见立即用最新配色补绘 1 帧')
  assert.deepEqual(h.latestUniforms.get('uTop'), [0, 1, 0], '恢复时已同步期间修改的主题水色')
  assert.equal(h.frames.size, 1, '恢复可见立即重启 rAF')

  // webglcontextlost：彻底断开 MutationObserver、取消订阅、清理钩子并解绑事件
  h.canvas.dispatchEvent({ type: 'webglcontextlost' })
  assert.equal(h.canvas.hidden, true)
  assert.equal(h.frames.size, 0)
  assert.equal(h.context.window.syncWaterBackdrop, undefined, 'contextlost 后清理全局同步钩子')
  assert.equal(h.observers.every((obs) => obs.disconnected), true, 'contextlost 必须断开全部 MutationObserver')
  assert.equal(h.reduceListeners.size, 0, 'contextlost 应退订 launcherMotion.onReduceChange')
  assert.equal(h.winListeners.get('pointerdown')?.size ?? 0, 0)
  assert.equal(h.winListeners.get('resize')?.size ?? 0, 0)
  assert.equal(h.docListeners.get('visibilitychange')?.size ?? 0, 0)

  // 初始即为 subpage-open 时：仍正常渲染首帧并运行动画
  const subInit = createWaterHarness({ initialSubpageOpen: true })
  assert.equal(subInit.drawCalls, 1)
  assert.equal(subInit.frames.size, 1)
})

test('water.js：画布最大边缩放上限收紧至 560（保留小屏 1:1 并大幅降低像素着色负载）', () => {
  const hd = createWaterHarness({ innerWidth: 1920, innerHeight: 1080 })
  assert.equal(hd.canvas.width, 560)
  assert.equal(hd.canvas.height, 315)
  assert.deepEqual(hd.viewportCalls.at(-1), { x: 0, y: 0, w: 560, h: 315 })
  assert.ok(hd.canvas.width * hd.canvas.height < 180000, '1080p 下像素量应相比 850 上限下降 >55%')

  // 窗口 resize 到竖屏与小屏
  hd.context.innerWidth = 900
  hd.context.innerHeight = 1600
  hd.dispatchWin({ type: 'resize' })
  assert.equal(hd.canvas.width, 315)
  assert.equal(hd.canvas.height, 560)

  hd.context.innerWidth = 400
  hd.context.innerHeight = 300
  hd.dispatchWin({ type: 'resize' })
  assert.equal(hd.canvas.width, 400, '小于 560 时不放大，保持 1:1')
  assert.equal(hd.canvas.height, 300)
})

test('water.js：无活跃涟漪时传 uActiveRipples=0 并跳过 6 层循环，点击激活后自动在 3.5s 衰减归零', () => {
  const h = createWaterHarness({ innerWidth: 1280, innerHeight: 800 })
  // 着色器静态护栏：WebGL1 常量循环 + uniform 整段早退 + 单槽早退
  assert.match(h.compiledFragment, /uniform\s+float\s+uActiveRipples\s*;/)
  assert.match(h.compiledFragment, /if\s*\(\s*uActiveRipples\s*>\s*\.5\s*\)/)
  assert.match(h.compiledFragment, /for\s*\(\s*int\s+i\s*=\s*0\s*;\s*i\s*<\s*6\s*;\s*i\+\+\s*\)/)
  assert.match(h.compiledFragment, /if\s*\(\s*age\s*<\s*0\.\s*\|\|\s*age\s*>=\s*3\.5\s*\)\s*continue\s*;/)

  // 初始无活跃涟漪：uActiveRipples = 0 且不上传 ripples 数组
  assert.equal(h.latestUniforms.get('uActiveRipples'), 0)
  assert.equal(h.uniform3fvCalls.some((c) => c.name === 'ripples[0]'), false)

  // 点击空白水面触发第 1 个涟漪
  h.resetUniform3fvCalls()
  h.dispatchWin({ type: 'pointerdown', button: 0, clientX: 640, clientY: 400, target: { closest: () => null } })
  h.stepFrame(100)
  h.stepFrame(160) // delta = 60ms -> draw()
  assert.equal(h.latestUniforms.get('uActiveRipples'), 1)
  assert.equal(h.uniform3fvCalls.some((c) => c.name === 'ripples[0]'), true)

  // 0.1s 后再点一次，活跃涟漪数 = 2
  h.stepFrame(260) // time += 0.1s -> 0.16s
  h.dispatchWin({ type: 'pointerdown', button: 0, clientX: 500, clientY: 300, target: { closest: () => null } })
  h.stepFrame(320)
  assert.equal(h.latestUniforms.get('uActiveRipples'), 2)

  // 推进时间超过 3.5s（每次最大步进 0.1s，推进 40 帧 = 4.0s）→ 全部衰减归零
  let now = 320
  for (let i = 0; i < 40; i += 1) {
    now += 100
    h.resetUniform3fvCalls()
    h.stepFrame(now)
  }
  assert.equal(h.latestUniforms.get('uActiveRipples'), 0, '3.5s 后所有涟漪应衰减完毕，uActiveRipples 归零')
  assert.equal(h.uniform3fvCalls.some((c) => c.name === 'ripples[0]'), false, '无活跃涟漪时不再上传 ripples uniform')
})

/* ============================================================================
 * 2. idle.js：获焦 90s / 失焦 5s 空闲切换、focus 与输入即刻唤醒、!hasFocus 兜底
 * ============================================================================ */

function createIdleHarness({ initialFocused = true, hidden = false } = {}) {
  let now = 1000
  let docHasFocus = initialFocused
  let nextTimerId = 1
  let setTimeoutCalls = 0
  const timers = new Map() // id -> { fn, at, interval }
  const winListeners = new Map() // type -> Array<{ fn, capture }>
  const root = { classList: createClassList() }
  const documentObj = {
    documentElement: root,
    hidden,
    hasFocus: () => docHasFocus,
  }

  const context = vm.createContext({
    document: documentObj,
    performance: { now: () => now },
    Math,
    setTimeout(fn, ms = 0) {
      setTimeoutCalls += 1
      const id = nextTimerId++
      timers.set(id, { fn, at: now + Math.max(0, ms), interval: null })
      return id
    },
    clearTimeout(id) {
      timers.delete(id)
    },
    setInterval(fn, ms = 0) {
      const id = nextTimerId++
      timers.set(id, { fn, at: now + Math.max(1, ms), interval: Math.max(1, ms) })
      return id
    },
    clearInterval(id) {
      timers.delete(id)
    },
    addEventListener(type, fn, opts) {
      if (!winListeners.has(type)) winListeners.set(type, [])
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture)
      winListeners.get(type).push({ fn, capture })
    },
    removeEventListener(type, fn) {
      const list = winListeners.get(type)
      if (!list) return
      const idx = list.findIndex((entry) => entry.fn === fn)
      if (idx >= 0) list.splice(idx, 1)
    },
  })
  context.window = context
  context.globalThis = context

  vm.runInContext(idleJs, context)
  const vmWindow = vm.runInContext('window', context)

  const advance = (ms) => {
    const target = now + ms
    while (true) {
      let earliest = null
      for (const [id, entry] of timers.entries()) {
        if (entry.at <= target && (!earliest || entry.at < earliest.entry.at)) {
          earliest = { id, entry }
        }
      }
      if (!earliest) break
      now = earliest.entry.at
      if (earliest.entry.interval !== null) {
        earliest.entry.at = now + earliest.entry.interval
      } else {
        timers.delete(earliest.id)
      }
      earliest.entry.fn()
    }
    now = target
  }

  const dispatchWin = (type, extra = {}) => {
    const target = 'target' in extra ? extra.target : vmWindow
    const isWindowEvent = target === vmWindow
    if (isWindowEvent && type === 'blur') docHasFocus = false
    if (isWindowEvent && type === 'focus') docHasFocus = true
    for (const entry of [...(winListeners.get(type) || [])]) {
      // 模拟真实 DOM：focus/blur 不冒泡，但 capture:true 监听器会捕获子元素事件。
      if (!isWindowEvent && (type === 'blur' || type === 'focus') && !entry.capture) continue
      entry.fn({ type, target, ...extra })
    }
  }

  return {
    root,
    context,
    documentObj,
    timers,
    winListeners,
    get now() { return now },
    get setTimeoutCalls() { return setTimeoutCalls },
    resetSetTimeoutCalls() { setTimeoutCalls = 0 },
    setDocHasFocus(v) { docHasFocus = v },
    advance,
    dispatchWin,
  }
}

test('idle.js：获焦保持 90s 阈值，失焦后 5s 立即进入 launcher-idle，focus 与用户输入即时唤醒', () => {
  const h = createIdleHarness({ initialFocused: true })
  assert.equal(h.root.classList.contains('launcher-idle'), false)

  // 获焦期间：89s 仍不空闲，满 90s 进入 launcher-idle
  h.advance(89000)
  assert.equal(h.root.classList.contains('launcher-idle'), false, '获焦 89s 不应提前进入空闲')
  h.advance(1000)
  assert.equal(h.root.classList.contains('launcher-idle'), true, '获焦 90s 无输入应进入 launcher-idle')

  // 任意用户输入立刻解除并重置 90s 计时
  h.dispatchWin('keydown')
  assert.equal(h.root.classList.contains('launcher-idle'), false)

  // 获焦 20s 后失焦：应自失焦起满 5s（而非 2s）才进入空闲，且由失焦单次 timer 精准触发
  h.advance(20000)
  h.resetSetTimeoutCalls()
  h.dispatchWin('blur')
  assert.equal(h.setTimeoutCalls, 1, '窗口 blur 应立即排入单次失焦定时器')
  h.advance(4999)
  assert.equal(h.root.classList.contains('launcher-idle'), false, '失焦 4.999s 尚未达到 5s 阈值')
  h.advance(1)
  assert.equal(h.root.classList.contains('launcher-idle'), true, '失焦满 5s 应立即进入 launcher-idle')

  // 重新 focus 立刻解除且清掉失焦定时器，不会 5s 后误触空闲
  h.dispatchWin('focus')
  assert.equal(h.root.classList.contains('launcher-idle'), false, 'focus 应立即摘除 launcher-idle')
  h.advance(30000)
  assert.equal(h.root.classList.contains('launcher-idle'), false, '重新获焦后回到 90s 阈值')

  // 失焦后在 5s 内重新获焦：取消定时器，不误入空闲
  h.dispatchWin('blur')
  h.advance(2500)
  h.dispatchWin('focus')
  h.advance(10000)
  assert.equal(h.root.classList.contains('launcher-idle'), false)
})

test('idle.js：失焦态高频输入不抖动定时器、初始失焦/!hasFocus 自动兜底且 hidden 时不改 DOM', () => {
  // 1) 失焦窗口收到指针滑动时立即唤醒，高频 pointermove 不重复重设 setTimeout，停手 5s 后再次空闲
  const h = createIdleHarness({ initialFocused: true })
  h.dispatchWin('blur')
  h.advance(5000)
  assert.equal(h.root.classList.contains('launcher-idle'), true)

  h.resetSetTimeoutCalls()
  h.dispatchWin('pointermove')
  assert.equal(h.root.classList.contains('launcher-idle'), false, '失焦态输入也应立即唤醒')
  for (let i = 0; i < 30; i += 1) {
    h.advance(50)
    h.dispatchWin('pointermove')
  }
  assert.equal(h.setTimeoutCalls, 1, '连续高频 pointermove 期间复用单个失焦定时器，不重复创建')
  h.advance(4999)
  assert.equal(h.root.classList.contains('launcher-idle'), false)
  h.advance(1)
  assert.equal(h.root.classList.contains('launcher-idle'), true, '最后一次输入后满 5s 重新进入 launcher-idle')

  // 2) 启动时即处于失焦状态（!document.hasFocus()）：5s 后自动进入 launcher-idle
  const bg = createIdleHarness({ initialFocused: false })
  bg.advance(4999)
  assert.equal(bg.root.classList.contains('launcher-idle'), false)
  bg.advance(1)
  assert.equal(bg.root.classList.contains('launcher-idle'), true)

  // 3) 未派发 blur 事件但 document.hasFocus() 变为 false：巡检兜底进入空闲
  const silentBlur = createIdleHarness({ initialFocused: true })
  silentBlur.setDocHasFocus(false)
  silentBlur.advance(5000)
  assert.equal(silentBlur.root.classList.contains('launcher-idle'), true)

  // 4) document.hidden 为 true 时不修改 launcher-idle
  const hiddenWin = createIdleHarness({ initialFocused: false, hidden: true })
  hiddenWin.advance(100000)
  assert.equal(hiddenWin.root.classList.contains('launcher-idle'), false)

  // 5) 回归：window 的 focus/blur 不得使用 capture:true，且子元素 blur 不得在获焦窗口中误触发 5s 空闲
  const childBlur = createIdleHarness({ initialFocused: true })
  for (const type of ['focus', 'blur']) {
    const entries = childBlur.winListeners.get(type) || []
    assert.equal(entries.length, 1, `应注册单个 window ${type} 监听`)
    assert.equal(entries[0].capture, false, `window ${type} 监听不得启用 capture:true，避免捕获子元素焦点事件`)
  }
  const fakeInput = { tagName: 'INPUT' }
  // 模拟子元素 blur 事件（既通过分发器、也直接调用回调验证 target !== window 护栏）
  childBlur.dispatchWin('blur', { target: fakeInput })
  childBlur.winListeners.get('blur')[0].fn({ type: 'blur', target: fakeInput })
  childBlur.advance(15000)
  assert.equal(childBlur.root.classList.contains('launcher-idle'), false, '窗口保持获焦时，子元素 blur 不得触发 5s launcher-idle')
})

/* ============================================================================
 * 3. mascot.js：#mascotStyleGrid 隐藏时延迟水合缩略图 SVG，展开/相交时懒加载并清理观察器
 * ============================================================================ */

function kebabDataKey(prop) {
  return `data-${prop.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`)}`
}

function createMascotLazyHarness({
  initialStyle = 'classic',
  colorScheme = 'light',
  settingsPaneActive = false,
  appearanceHidden = true,
  withIntersectionObserver = true,
  withMutationObserver = true,
  withComputedStyle = true,
} = {}) {
  const mutationObservers = []
  const intersectionObservers = []
  const images = []
  const frames = new Map()
  let nextFrameId = 1

  function makeNode(tag, attrsObj = {}) {
    const attrs = new Map(Object.entries(attrsObj))
    const listeners = new Map()
    const style = {}
    let hiddenFlag = attrs.has('hidden') ? true : false
    const node = {
      tagName: tag.toUpperCase(),
      children: [],
      parentElement: null,
      style,
      classList: createClassList(attrsObj.class ? String(attrsObj.class).split(/\s+/).filter(Boolean) : []),
      get className() { return [...this.classList._set].join(' ') },
      set className(val) {
        this.classList._set.clear()
        for (const t of String(val || '').split(/\s+/).filter(Boolean)) this.classList._set.add(t)
      },
      get hidden() { return hiddenFlag },
      set hidden(val) {
        hiddenFlag = Boolean(val)
        if (hiddenFlag) attrs.set('hidden', '')
        else attrs.delete('hidden')
      },
      getAttribute(k) {
        if (k === 'class') return this.className
        return attrs.has(k) ? attrs.get(k) : null
      },
      hasAttribute(k) {
        return attrs.has(k)
      },
      setAttribute(k, v) {
        if (k === 'hidden') hiddenFlag = true
        attrs.set(k, String(v))
      },
      removeAttribute(k) {
        if (k === 'hidden') hiddenFlag = false
        attrs.delete(k)
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set())
        listeners.get(type).add(fn)
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn)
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
        for (let cur = this; cur; cur = cur.parentElement) {
          if (cur.hidden) return { left: 0, top: 0, width: 0, height: 0 }
          if (cur.classList.contains('pane') && !cur.classList.contains('active')) {
            return { left: 0, top: 0, width: 0, height: 0 }
          }
        }
        return { left: 0, top: 200, width: 520, height: 520 }
      },
      querySelector(sel) { return this.querySelectorAll(sel)[0] || null },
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
        attrs.set(kebabDataKey(prop), String(value))
        return true
      },
    })

    let rawHtml = ''
    Object.defineProperty(node, 'innerHTML', {
      get() { return rawHtml },
      set(html) {
        rawHtml = String(html || '')
        node.children = parseMarkup(rawHtml, node)
      },
    })

    return node
  }

  function matchesSelector(node, sel) {
    if (sel.startsWith('#')) return node.getAttribute('id') === sel.slice(1)
    if (sel.startsWith('.')) return node.classList.contains(sel.slice(1))
    const tagClass = sel.match(/^([a-zA-Z0-9-]+)\.([a-zA-Z0-9_-]+)$/)
    if (tagClass) return node.tagName.toLowerCase() === tagClass[1].toLowerCase() && node.classList.contains(tagClass[2])
    const attrMatch = sel.match(/^\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]$/)
    if (attrMatch) {
      const [, name, expected] = attrMatch
      if (expected === undefined) return node.hasAttribute(name)
      return node.getAttribute(name) === expected
    }
    return node.tagName.toLowerCase() === sel.toLowerCase()
  }

  function parseMarkup(html, parent) {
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
      while ((am = attrRe.exec(rawAttrs)) !== null) attrsObj[am[1]] = am[2]
      const el = makeNode(tag, attrsObj)
      const top = stack[stack.length - 1]
      el.parentElement = top.node
      top.children.push(el)
      if (!selfClosing) stack.push({ children: el.children, node: el })
    }
    return stack[0].children
  }

  const root = makeNode('html', { 'data-mascot-style': initialStyle, 'data-color-scheme': colorScheme })
  const body = makeNode('body')
  const backdrop = makeNode('img', { class: 'backdrop-character' })
  const settingsPane = makeNode('section', {
    id: 'pane-settings',
    class: settingsPaneActive ? 'pane active' : 'pane',
  })
  const paneInner = makeNode('div', { class: 'pane-inner' })
  const appearanceSection = makeNode('section', {
    class: 'set-section',
    'data-category': 'appearance',
    ...(appearanceHidden ? { hidden: '' } : {}),
  })
  const grid = makeNode('div', { id: 'mascotStyleGrid', class: 'mascot-grid' })
  for (const styleId of EXPECTED_STYLES) {
    const card = makeNode('label', { class: 'mascot-card', 'data-mascot-option': styleId })
    const thumb = makeNode('span', { class: 'mascot-thumb' })
    thumb.innerHTML = `<img class="mascot-thumb-img" src="/mascot/${styleId === 'classic' ? 'head-v8.webp' : `style-${styleId}.${SVG_STYLES.includes(styleId) ? 'svg' : 'webp'}`}" loading="lazy"/>`
    card.append(thumb)
    grid.append(card)
  }
  appearanceSection.append(grid)
  paneInner.append(appearanceSection)
  settingsPane.append(paneInner)
  body.append(backdrop, settingsPane)
  root.append(body)

  const documentObj = {
    documentElement: root,
    body,
    hidden: false,
    currentScript: { src: 'http://127.0.0.1:4173/mascot.js' },
    createElement: (tag) => makeNode(tag),
    querySelector: (sel) => root.querySelector(sel),
    querySelectorAll: (sel) => root.querySelectorAll(sel),
    addEventListener() {},
    removeEventListener() {},
  }

  class FakeMutationObserver {
    constructor(cb) {
      this.cb = cb
      this.targets = []
      this.disconnected = false
      mutationObservers.push(this)
    }
    observe(target, options) {
      this.targets.push({ target, options })
    }
    disconnect() {
      this.disconnected = true
    }
  }

  class FakeIntersectionObserver {
    constructor(cb, options) {
      this.cb = cb
      this.options = options
      this.targets = []
      this.disconnected = false
      intersectionObservers.push(this)
    }
    observe(target) {
      this.targets.push(target)
    }
    disconnect() {
      this.disconnected = true
    }
    trigger(entries) {
      if (!this.disconnected) this.cb(entries, this)
    }
  }

  class FakeImage {
    constructor() {
      this._src = ''
      this.onerror = null
      images.push(this)
    }
    get src() { return this._src }
    set src(v) { this._src = String(v) }
  }

  const globals = {
    document: documentObj,
    location: { href: 'http://127.0.0.1:4173/', pathname: '/' },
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
    matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
    Image: FakeImage,
    requestAnimationFrame(fn) {
      const id = nextFrameId++
      frames.set(id, fn)
      return id
    },
    cancelAnimationFrame(id) { frames.delete(id) },
    addEventListener() {},
    removeEventListener() {},
  }
  if (withMutationObserver) globals.MutationObserver = FakeMutationObserver
  if (withIntersectionObserver) globals.IntersectionObserver = FakeIntersectionObserver
  if (withComputedStyle) {
    globals.getComputedStyle = (el) => {
      if (el.hidden) return { display: 'none', visibility: 'visible' }
      if (el.classList?.contains?.('pane') && !el.classList.contains('active')) {
        return { display: 'none', visibility: 'visible' }
      }
      return { display: 'block', visibility: 'visible' }
    }
  }

  const context = vm.createContext(globals)
  context.window = context
  context.globalThis = context

  vm.runInContext(mascotJs, context)

  const notifyMutation = (target, attributeName) => {
    for (const obs of mutationObservers) {
      if (obs.disconnected) continue
      if (obs.targets.some((t) => t.target === target)) {
        obs.cb([{ type: 'attributes', target, attributeName }])
      }
    }
  }

  const hydratedCount = () => grid.querySelectorAll('.mascot-thumb').filter((el) => el.getAttribute('data-mascot-hydrated') === 'true').length

  return {
    root,
    body,
    settingsPane,
    appearanceSection,
    grid,
    images,
    api: context.launcherMascot,
    mutationObservers,
    intersectionObservers,
    notifyMutation,
    hydratedCount,
  }
}

test('mascot.js：#mascotStyleGrid 隐藏时首屏延迟水合，进入常规设置不误触，切入外观页后立即懒水合并断开观察器', () => {
  const h = createMascotLazyHarness({ settingsPaneActive: false, appearanceHidden: true })

  // 首屏：9 张缩略图均保持原始 lazy <img>，0 张水合为 <svg>
  assert.equal(h.hydratedCount(), 0, '外观页未打开时首屏不应水合任何缩略图 SVG')
  assert.equal(h.grid.querySelectorAll('svg').length, 0)
  assert.equal(h.intersectionObservers.length, 1, '应挂载 IntersectionObserver 监听可见性')
  assert.equal(h.intersectionObservers[0].targets.includes(h.grid), true)

  // 打开设置 → 停在「常规」分类：pane-settings 激活但 appearance 分区仍 hidden → 仍不水合
  h.body.classList.add('subpage-open')
  h.settingsPane.classList.add('active')
  h.notifyMutation(h.body, 'class')
  h.notifyMutation(h.settingsPane, 'class')
  assert.equal(h.hydratedCount(), 0, '仅打开常规设置但外观分区仍隐藏时不应提前水合')

  // 在未水合前切换到深色模式，待展开外观页时应直接以深色配色生成 classic 缩略图
  h.root.dataset.colorScheme = 'dark'
  h.notifyMutation(h.root, 'data-color-scheme')
  assert.equal(h.hydratedCount(), 0)

  // 切入「外观」分类：appearance 分区取消 hidden → 立即水合全部 9 套并断开懒加载观察器
  h.appearanceSection.hidden = false
  h.notifyMutation(h.appearanceSection, 'hidden')
  assert.equal(h.hydratedCount(), EXPECTED_STYLES.length, '外观分区显示后应一次性水合全部 9 套缩略图')
  assert.equal(h.grid.querySelectorAll('svg.mascot-thumb-svg').length, EXPECTED_STYLES.length)
  assert.equal(h.intersectionObservers[0].disconnected, true, '水合完成后应立即断开 IntersectionObserver')

  const thumbMutObs = h.mutationObservers.find((obs) => obs.targets.some((t) => t.target === h.appearanceSection))
  assert.ok(thumbMutObs)
  assert.equal(thumbMutObs.disconnected, true, '水合完成后应立即断开缩略图专用 MutationObserver')

  // 验证延迟水合直接采用最新暗色配色，且后续切回浅色仍原地同步
  const classicThumb = h.grid.querySelector('[data-mascot-option="classic"]').querySelector('.mascot-thumb')
  const readEyeTop = () => classicThumb.querySelectorAll('[data-pal]').find((n) => n.getAttribute('data-pal') === 'eyeTop').getAttribute('stop-color')
  assert.equal(readEyeTop(), h.api.configs.classic.darkPalette.eyeTop)
  h.root.dataset.colorScheme = 'light'
  h.notifyMutation(h.root, 'data-color-scheme')
  assert.equal(readEyeTop(), h.api.configs.classic.palette.eyeTop)
})

test('mascot.js：IntersectionObserver 触发水合、无观察器环境兜底、以及降级卸载前清理全部观察器', () => {
  // 1) IntersectionObserver 回调：非相交不触发，相交即水合并断开全部懒加载观察器
  const io = createMascotLazyHarness({ settingsPaneActive: false, appearanceHidden: true })
  assert.equal(io.hydratedCount(), 0)
  io.intersectionObservers[0].trigger([{ target: io.grid, isIntersecting: false, intersectionRatio: 0 }])
  assert.equal(io.hydratedCount(), 0, '非相交回调不得提前水合')
  io.intersectionObservers[0].trigger([{ target: io.grid, isIntersecting: true, intersectionRatio: 0.25 }])
  assert.equal(io.hydratedCount(), EXPECTED_STYLES.length, '进入视口相交后立即水合全部 9 套缩略图')
  assert.equal(io.intersectionObservers[0].disconnected, true)

  // 2) 无 IntersectionObserver 但有 MutationObserver 且分区隐藏：仍延迟到可见时再水合
  const noIo = createMascotLazyHarness({
    settingsPaneActive: false,
    appearanceHidden: true,
    withIntersectionObserver: false,
    withMutationObserver: true,
  })
  assert.equal(noIo.hydratedCount(), 0)
  noIo.settingsPane.classList.add('active')
  noIo.appearanceSection.hidden = false
  noIo.notifyMutation(noIo.appearanceSection, 'hidden')
  assert.equal(noIo.hydratedCount(), EXPECTED_STYLES.length)

  // 3) 既无 IntersectionObserver 也无 MutationObserver（极简环境）：立即水合兜底
  const minimal = createMascotLazyHarness({
    settingsPaneActive: false,
    appearanceHidden: true,
    withIntersectionObserver: false,
    withMutationObserver: false,
  })
  assert.equal(minimal.hydratedCount(), EXPECTED_STYLES.length, '无任何观察器可用时应安全回退立即水合')

  // 4) 初始已可见时立即水合且不创建多余观察器
  const visible = createMascotLazyHarness({ settingsPaneActive: true, appearanceHidden: false })
  assert.equal(visible.hydratedCount(), EXPECTED_STYLES.length)
  assert.equal(visible.intersectionObservers.length, 0)

  // 5) 在外观页从未打开前 classic 丢图触发 teardownToStaticFallback：全部观察器干净断开
  const failEarly = createMascotLazyHarness({ settingsPaneActive: false, appearanceHidden: true })
  assert.equal(failEarly.hydratedCount(), 0)
  const classicProbe = failEarly.images.find((im) => im.src.endsWith('/mascot/head-v8.webp'))
  assert.ok(classicProbe)
  classicProbe.onerror()
  assert.equal(failEarly.mutationObservers.every((obs) => obs.disconnected), true, '降级卸载必须断开所有 MutationObserver')
  assert.equal(failEarly.intersectionObservers.every((obs) => obs.disconnected), true, '降级卸载必须断开 IntersectionObserver')
})

test('CSS 后台节流：launcher-idle 与 internal-dsh-active 一并暂停背景和状态光环无限动画，盖住时关闭主卡毛玻璃', () => {
  const launcherCss = readFileSync(join(ROOT, 'src/public/launcher.css'), 'utf8')
  const motionCss = readFileSync(join(ROOT, 'src/public/motion.css'), 'utf8')
  assert.match(launcherCss, /\.launcher-idle\s+\.backdrop-character[\s\S]*?animation-play-state:\s*paused/, '窗口失焦/空闲态应暂停背景 CSS 动画')
  assert.match(launcherCss, /\.internal-dsh-active\s+main\s+\*[\s\S]*?animation-play-state:\s*paused/, '被 DSH 标签盖住时暂停主区全部无限动画')
  assert.match(launcherCss, /\.internal-dsh-active\s+#pane-control\s+\.card\.home\s*\{\s*backdrop-filter:\s*none;\s*\}/, '被 DSH 标签盖住时关闭主卡毛玻璃合成')
  assert.match(motionCss, /\.launcher-idle\s+\.launch-preset\[data-status="running"\]\s+\.launch-status-dot::after[\s\S]*?animation-play-state:\s*paused/, '窗口失焦/空闲态应暂停运行态呼吸光环')
})
