/**
 * 桌面端后台节流与日志 DOM 合并单测：
 * 1. src/public/log-view.js：isSuspended() 挂起期间仅维护有界内存缓冲，零 DOM/布局读写、零定时器；
 *    恢复可见后 flush() 一次性刷入并按自动跟随规则滚动，兼容既有默认调用方式；
 * 2. src/public/index.html：logView 接入 isSuspended（document.hidden / internal-dsh-active / 日志面板未打开），
 *    在打开日志面板、visibilitychange 与移除 internal-dsh-active 时单次 flush；
 *    隐藏态下 SSE log/progress 进度更新合并至 pendingHiddenStateRender，避免后台空转 render()；
 * 3. shell/main.mjs：managerPreferences() 与 remotePreferences() 显式启用 backgroundThrottling: true，
 *    主窗与独立 DSH 窗口在 hide/minimize/show/restore 时对窗口与附属 WebContentsView 强制保持后台节流。
 */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const readText = (rel) => readFileSync(join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n')

function sliceBetween(source, startMark, endMark) {
  const start = source.indexOf(startMark)
  assert.ok(start >= 0, `未找到起始标记：${startMark}`)
  const end = source.indexOf(endMark, start)
  assert.ok(end > start, `未找到结束标记：${endMark}`)
  return source.slice(start, end)
}

function createInstrumentedLogNode({ scrollHeight = 2000, clientHeight = 200, scrollTop = 1800 } = {}) {
  let content = ''
  let currentScrollTop = scrollTop
  const metrics = {
    textWrites: 0,
    scrollHeightReads: 0,
    clientHeightReads: 0,
    scrollTopReads: 0,
    scrollTopWrites: 0,
  }
  const node = {
    get scrollHeight() {
      metrics.scrollHeightReads += 1
      return scrollHeight
    },
    get clientHeight() {
      metrics.clientHeightReads += 1
      return clientHeight
    },
    get scrollTop() {
      metrics.scrollTopReads += 1
      return currentScrollTop
    },
    set scrollTop(value) {
      metrics.scrollTopWrites += 1
      currentScrollTop = value
    },
    get textContent() {
      return content
    },
    set textContent(value) {
      metrics.textWrites += 1
      content = value
    },
  }
  return {
    node,
    metrics,
    setScrollHeight(next) { scrollHeight = next },
    setScrollTopSilent(next) { currentScrollTop = next },
    getScrollTopSilent: () => currentScrollTop,
  }
}

function createLogViewHarness(options = {}) {
  const pending = new Map()
  let nextTimerId = 0
  const box = createInstrumentedLogNode(options.node)
  const context = {
    window: {},
    setTimeout(fn, ms) {
      const id = ++nextTimerId
      pending.set(id, { fn, ms })
      return id
    },
    clearTimeout(id) {
      pending.delete(id)
    },
  }
  vm.runInNewContext(readText('src/public/log-view.js'), context)
  const view = options.rawCall
    ? context.window.createLogView(box.node)
    : context.window.createLogView(box.node, options.viewOptions)
  return {
    ...box,
    view,
    pending,
    runTimers() {
      for (const [id, entry] of [...pending]) {
        pending.delete(id)
        entry.fn()
      }
    },
  }
}

function createIndexLogThrottleHarness({ hidden = false, rootClasses = [], logPaneActive = false } = {}) {
  const html = readText('src/public/index.html')
  const logViewSrc = readText('src/public/log-view.js')

  const logInitCode = sliceBetween(
    html,
    '    const logEl = document.getElementById(\'log\')',
    '    let remote = {',
  )
  const paneLoadersLine = html.match(/^\s*const paneLoaders = .+$/m)?.[0]
  assert.ok(paneLoadersLine, 'index.html 应声明 paneLoaders')

  const sseAndHiddenCode = sliceBetween(
    html,
    '    // 外链功能脚本改用 defer 后',
    '      // 更新下载的进度：',
  ) + '\n    }\n'

  const rootClassSet = new Set(rootClasses)
  const logPaneClassSet = new Set(logPaneActive ? ['pane', 'fill', 'active'] : ['pane', 'fill'])
  const docListeners = new Map()
  const observers = []
  const timers = new Map()
  let nextTimerId = 0
  let activeSource = null
  let renderCalls = 0
  const appliedStates = []
  const logBox = createInstrumentedLogNode({ scrollHeight: 2000, clientHeight: 200, scrollTop: 1800 })

  class FakeEventSource {
    constructor(url) {
      this.url = url
      this.listeners = new Map()
      activeSource = this
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, [])
      this.listeners.get(type).push(fn)
    }
    emit(type, payload) {
      const data = typeof payload === 'string' ? payload : JSON.stringify(payload)
      for (const fn of this.listeners.get(type) || []) fn({ data })
    }
    close() {}
  }

  class FakeMutationObserver {
    constructor(callback) {
      this.callback = callback
      this.targets = []
      observers.push(this)
    }
    observe(target, options) {
      this.targets.push({ target, options })
    }
    disconnect() {}
  }

  const makeClassList = (set) => ({
    contains: (name) => set.has(name),
    add: (name) => { set.add(name) },
    remove: (name) => { set.delete(name) },
    toggle: (name, force) => {
      const next = force === undefined ? !set.has(name) : Boolean(force)
      if (next) set.add(name)
      else set.delete(name)
      return next
    },
  })

  const documentElement = { classList: makeClassList(rootClassSet) }
  const logPaneEl = { id: 'pane-log', classList: makeClassList(logPaneClassSet) }

  const document = {
    readyState: 'complete',
    hidden,
    documentElement,
    getElementById(id) {
      if (id === 'log') return logBox.node
      if (id === 'pane-log') return logPaneEl
      return null
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, [])
      docListeners.get(type).push(fn)
    },
    emit(type) {
      for (const fn of docListeners.get(type) || []) fn({ type })
    },
  }

  const windowObj = { addEventListener() {} }
  const context = vm.createContext({
    document,
    window: windowObj,
    EventSource: FakeEventSource,
    MutationObserver: FakeMutationObserver,
    setTimeout(fn, ms) {
      const id = ++nextTimerId
      timers.set(id, { fn, ms })
      return id
    },
    clearTimeout(id) {
      timers.delete(id)
    },
    setInterval: () => 0,
    loadPlugins() {},
    loadSettings() {},
    state: { instances: [] },
    currentPane: logPaneActive ? 'log' : 'control',
    pluginProgress: null,
    packProgress: null,
    installProgress: null,
    packHintEl: { textContent: '' },
    paintBackupProgress() {},
    setPackProgress() {},
    describePackProgress: () => '',
    paintLaunchHome() {},
    render() { renderCalls += 1 },
    applyState(data) {
      appliedStates.push(data)
      renderCalls += 1
    },
  })
  context.globalThis = context

  vm.runInContext(logViewSrc, context)
  vm.runInContext(
    [
      logInitCode,
      paneLoadersLine,
      sseAndHiddenCode,
      'globalThis.__debug = { listenEvents, logView, paneLoaders, isLogViewSuspended, isStateRenderHidden, flushPendingHiddenState, getPending: () => pendingHiddenStateRender, getInstallProgress: () => installProgress };',
    ].join('\n'),
    context,
  )
  context.__debug.listenEvents()
  assert.ok(activeSource, 'listenEvents 应创建 EventSource 实例')

  const notifyRootClassMutation = () => {
    for (const obs of observers) {
      if (obs.targets.some((entry) => entry.target === documentElement)) {
        obs.callback([{ type: 'attributes', attributeName: 'class', target: documentElement }], obs)
      }
    }
  }

  return {
    context,
    document,
    documentElement,
    logPaneEl,
    logBox,
    timers,
    source: activeSource,
    appliedStates,
    getRenderCalls: () => renderCalls,
    notifyRootClassMutation,
    openLogPane() {
      context.currentPane = 'log'
      logPaneEl.classList.add('active')
      context.__debug.paneLoaders.log()
    },
    closeLogPane() {
      context.currentPane = 'control'
      logPaneEl.classList.remove('active')
    },
    runTimers() {
      for (const [id, entry] of [...timers]) {
        timers.delete(id)
        entry.fn()
      }
    },
  }
}

/* ------------------------------------------------------------------ */
/* 1. src/public/log-view.js                                          */
/* ------------------------------------------------------------------ */

test('log-view.js：isSuspended() 挂起期间零 DOM/布局读写、零定时器并保持有界环形缓冲，恢复后 flush() 单次刷出', () => {
  let suspended = true
  const h = createLogViewHarness({
    viewOptions: { isSuspended: () => suspended },
  })

  // 挂起态连续涌入 700 行 + 超长行 + 空批
  h.view.append([])
  for (let i = 0; i < 699; i += 1) h.view.append([String(i)])
  h.view.append(['z'.repeat(9000)])

  assert.equal(h.pending.size, 0, '挂起期间不得排入 80ms 定时器')
  assert.equal(h.metrics.textWrites, 0, '挂起期间不得写 textContent')
  assert.equal(h.metrics.scrollHeightReads, 0, '挂起期间不得触发 scrollHeight 布局读取')
  assert.equal(h.metrics.scrollTopReads, 0, '挂起期间不得读取 scrollTop')
  assert.equal(h.metrics.scrollTopWrites, 0, '挂起期间不得写 scrollTop')
  assert.equal(h.metrics.clientHeightReads, 0, '挂起期间不得读取 clientHeight')

  // 仍在挂起态时显式调用 flush() 必须安全跳过，且保留脏标记
  assert.equal(h.view.flush(), false)
  assert.equal(h.metrics.textWrites, 0)
  assert.equal(h.metrics.scrollHeightReads, 0)

  // 恢复可见并调用 flush()：单次 DOM 更新写出最近 400 行，自动滚到底部
  suspended = false
  h.setScrollHeight(4800)
  h.setScrollTopSilent(4600)
  assert.equal(h.view.flush(), true)
  assert.equal(h.metrics.textWrites, 1, '恢复后 flush() 应合成单次 textContent 写入')
  const painted = h.node.textContent.split('\n')
  assert.equal(painted.length, 400, '环形缓冲上限保持 400 行')
  assert.equal(painted[0], '300')
  assert.equal(painted[398], '698')
  assert.equal(painted[399].length, 4001, '超长单行仍截断至 4000 字符 + 省略号')
  assert.equal(h.getScrollTopSilent(), 4800, '贴底时自动跟随滚动到底部')

  // 无新日志时再次 flush() 为空操作，不读布局也不写 DOM
  const readsBefore = h.metrics.scrollHeightReads
  assert.equal(h.view.flush(), false)
  assert.equal(h.metrics.textWrites, 1)
  assert.equal(h.metrics.scrollHeightReads, readsBefore)

  // 支持自定义 limit / lineLimit 选项
  const bounded = createLogViewHarness({
    viewOptions: { limit: 3, lineLimit: 5, isSuspended: () => false },
  })
  bounded.view.append(['1', '2', '3', 'abcdefg'])
  assert.equal(bounded.view.flush(), true)
  assert.deepEqual(bounded.node.textContent.split('\n'), ['2', '3', 'abcde…'])
})

test('log-view.js：可见态入队后在触发前切入挂起不触碰 DOM，向上翻页保留滚动位，挂起态 clear() 延后清空', () => {
  let suspended = false
  const h = createLogViewHarness({
    viewOptions: { isSuspended: () => suspended },
  })

  // 1. 可见态追加排入定时器，但在 80ms 到点前变为挂起
  h.view.append(['line-1', 'line-2'])
  assert.equal(h.pending.size, 1)
  suspended = true
  h.runTimers()
  assert.equal(h.metrics.textWrites, 0, '定时器触发时已挂起则不得写 DOM')
  assert.equal(h.metrics.scrollHeightReads, 0, '定时器触发时已挂起则不得读布局')

  // 挂起态再追加一行
  h.view.append(['line-3'])
  assert.equal(h.pending.size, 0)

  // 2. 用户之前向上翻过日志（未贴底），恢复可见 flush() 时保持原 scrollTop
  h.setScrollTopSilent(120)
  suspended = false
  assert.equal(h.view.flush(), true)
  assert.equal(h.metrics.textWrites, 1)
  assert.equal(h.node.textContent, 'line-1\nline-2\nline-3')
  assert.equal(h.getScrollTopSilent(), 120, '用户向上翻看历史时不强行跳回底部')

  // 3. 可见态排入定时器后手动 flush() 应立即刷出并取消待发定时器
  h.view.append(['line-4'])
  assert.equal(h.pending.size, 1)
  assert.equal(h.view.flush(), true)
  assert.equal(h.pending.size, 0, '手动 flush() 必须取消挂起中的防抖定时器')
  assert.equal(h.metrics.textWrites, 2)
  assert.equal(h.node.textContent, 'line-1\nline-2\nline-3\nline-4')

  // 4. 挂起态 clear() 不立刻碰 DOM，恢复可见 flush() 时清空旧内容
  suspended = true
  h.view.clear()
  assert.equal(h.metrics.textWrites, 2, '挂起态 clear() 不得写 DOM')
  suspended = false
  assert.equal(h.view.flush(), true)
  assert.equal(h.metrics.textWrites, 3)
  assert.equal(h.node.textContent, '')
})

/* ------------------------------------------------------------------ */
/* 2. src/public/index.html                                           */
/* ------------------------------------------------------------------ */

test('index.html：日志面板未打开、document.hidden 或 internal-dsh-active 时挂起日志 DOM 写入，恢复时单次 flush', () => {
  // 默认首页（#pane-log 未激活）
  const h = createIndexLogThrottleHarness({ hidden: false, logPaneActive: false })
  assert.equal(h.context.__debug.isLogViewSuspended(), true)

  // 1. 日志面板关闭期间收到大量日志爆发：零 DOM 写入与布局读取
  for (let i = 0; i < 500; i += 1) {
    h.source.emit('log', { line: `boot-${i}` })
  }
  assert.equal(h.timers.size, 0, '日志面板关闭时不应排入刷新定时器')
  assert.equal(h.logBox.metrics.textWrites, 0)
  assert.equal(h.logBox.metrics.scrollHeightReads, 0)

  // 打开日志面板（模拟 showPane('log') 激活 #pane-log 并调用 paneLoaders.log）
  h.openLogPane()
  assert.equal(h.context.__debug.isLogViewSuspended(), false)
  assert.equal(h.logBox.metrics.textWrites, 1, '打开日志面板应立即一次性刷出挂起日志')
  const firstBatch = h.logBox.node.textContent.split('\n')
  assert.equal(firstBatch.length, 400)
  assert.equal(firstBatch[0], 'boot-100')
  assert.equal(firstBatch[399], 'boot-499')

  // 2. 日志面板开着但窗口隐藏（document.hidden）：普通日志（无进度变化）同样挂起，visibilitychange 恢复时单次 flush
  h.document.hidden = true
  h.source.emit('log', { lines: ['hidden-a', 'hidden-b'] })
  assert.equal(h.logBox.metrics.textWrites, 1, 'document.hidden 期间不应写日志 DOM')
  assert.equal(h.context.__debug.getPending(), false)

  h.document.hidden = false
  h.document.emit('visibilitychange')
  assert.equal(h.logBox.metrics.textWrites, 2, 'visibilitychange 恢复可见时即便无状态变更也应 flush 挂起日志')
  assert.equal(h.logBox.node.textContent.split('\n').at(-1), 'hidden-b')

  // 3. 日志面板开着但被内置 dsh 标签覆盖（internal-dsh-active）：摘除 class 时由 MutationObserver 单次 flush
  h.documentElement.classList.add('internal-dsh-active')
  h.source.emit('log', { lines: ['covered-1', 'covered-2'] })
  assert.equal(h.logBox.metrics.textWrites, 2, 'internal-dsh-active 覆盖期间不应写日志 DOM')

  h.documentElement.classList.remove('internal-dsh-active')
  h.notifyRootClassMutation()
  assert.equal(h.logBox.metrics.textWrites, 3, '移除 internal-dsh-active 后应立即单次 flush 挂起日志')
  assert.equal(h.logBox.node.textContent.split('\n').at(-1), 'covered-2')

  // 4. 双重隐藏（document.hidden + internal-dsh-active）：只解除其一不提前刷，全部解除才刷一次
  h.document.hidden = true
  h.documentElement.classList.add('internal-dsh-active')
  h.source.emit('log', { line: 'dual-hidden' })
  assert.equal(h.logBox.metrics.textWrites, 3)

  h.document.hidden = false
  h.document.emit('visibilitychange')
  assert.equal(h.logBox.metrics.textWrites, 3, '仍被 internal-dsh-active 覆盖时不提前刷日志 DOM')

  h.documentElement.classList.remove('internal-dsh-active')
  h.notifyRootClassMutation()
  assert.equal(h.logBox.metrics.textWrites, 4)
  assert.equal(h.logBox.node.textContent.split('\n').at(-1), 'dual-hidden')
})

test('index.html：隐藏态下 log/progress SSE 进度更新置 pendingHiddenStateRender 合并延后，恢复可见后单次渲染', () => {
  const h = createIndexLogThrottleHarness({ hidden: false, logPaneActive: false })

  // 1. 可见态：单批多条进度合并成 1 次 render()
  h.source.emit('log', { lines: ['下载 20 个包', '已解开 1/20', '已解开 5/20'] })
  assert.equal(h.getRenderCalls(), 1)
  assert.deepEqual({ ...h.context.__debug.getInstallProgress() }, { phase: 'download', done: 5, total: 20 })
  assert.equal(h.context.__debug.getPending(), false)

  // 2. document.hidden = true：多次 log / progress 进度推送均只更新内存与 pendingHiddenStateRender，不调 render()
  h.document.hidden = true
  h.source.emit('log', { lines: ['已解开 8/20', '已解开 12/20'] })
  h.source.emit('log', { line: '正在解析依赖…' })
  h.source.emit('progress', { phase: 'download', done: 16, total: 20 })
  assert.equal(h.getRenderCalls(), 1, 'document.hidden 期间进度变化不得触发 render()')
  assert.equal(h.context.__debug.getPending(), true)
  assert.deepEqual({ ...h.context.__debug.getInstallProgress() }, { phase: 'download', done: 16, total: 20 })

  // 恢复可见：合并为 1 次 render()，且没有新 state 快照时不误调 applyState
  h.document.hidden = false
  h.document.emit('visibilitychange')
  assert.equal(h.getRenderCalls(), 2, '恢复可见时应补一次 render() 刷出最新进度')
  assert.equal(h.appliedStates.length, 0)
  assert.equal(h.context.__debug.getPending(), false)

  // 3. internal-dsh-active 覆盖期间：同样合并延后，摘除 class 时单次 render()
  h.documentElement.classList.add('internal-dsh-active')
  h.source.emit('log', { line: '已解开 19/20' })
  assert.equal(h.getRenderCalls(), 2, 'internal-dsh-active 期间进度变化不得触发 render()')
  assert.equal(h.context.__debug.getPending(), true)

  h.documentElement.classList.remove('internal-dsh-active')
  h.notifyRootClassMutation()
  assert.equal(h.getRenderCalls(), 3)
  assert.deepEqual({ ...h.context.__debug.getInstallProgress() }, { phase: 'download', done: 19, total: 20 })
  assert.equal(h.context.__debug.getPending(), false)

  // 4. 隐藏态同时收到 state 快照与 log 进度：恢复可见时由 applyState 统一完成单次渲染，不重复触发
  h.document.hidden = true
  h.source.emit('state', { seq: 10, installing: '0.2.0', instances: [] })
  h.source.emit('log', { line: '已解开 20/20' })
  assert.equal(h.getRenderCalls(), 3)
  assert.equal(h.appliedStates.length, 0)

  h.document.hidden = false
  h.document.emit('visibilitychange')
  assert.equal(h.appliedStates.length, 1)
  assert.equal(h.appliedStates[0].seq, 10)
  assert.equal(h.getRenderCalls(), 4, 'state + log 合并后恢复可见只应渲染一次')
  assert.equal(h.context.__debug.getPending(), false)
})

/* ------------------------------------------------------------------ */
/* 3. shell/main.mjs                                                  */
/* ------------------------------------------------------------------ */

test('shell/main.mjs：managerPreferences 与 remotePreferences 显式启用 backgroundThrottling: true，且窗口显隐钩子覆盖主窗与标签页视图', () => {
  const main = readText('shell/main.mjs')

  // 提取真实函数在 vm 中执行验证
  const prefsSource = sliceBetween(
    main,
    '/** 对指定 WebContents 强制启用 Chromium 后台节流',
    '/**\n * 管理页的链接与导航：',
  )
  const ctx = vm.createContext({
    PRELOAD: '/app/preload.cjs',
    BROWSER_PRELOAD: '/app/preload-browser.cjs',
  })
  vm.runInContext(
    `${prefsSource}\nglobalThis.__exports = { enforceBackgroundThrottling, bindWindowBackgroundThrottling, managerPreferences, remotePreferences };`,
    ctx,
  )
  const { managerPreferences, remotePreferences, bindWindowBackgroundThrottling } = ctx.__exports

  // 1. managerPreferences()
  const mgrPrefs = managerPreferences()
  assert.equal(mgrPrefs.backgroundThrottling, true, 'managerPreferences 必须显式启用 backgroundThrottling: true')
  assert.equal(mgrPrefs.sandbox, true)
  assert.equal(mgrPrefs.contextIsolation, true)
  assert.equal(mgrPrefs.nodeIntegration, false)
  assert.equal(mgrPrefs.spellcheck, false)

  // 2. remotePreferences()（普通本地实例 + WSL 实例）
  const localRemote = remotePreferences()
  assert.equal(localRemote.backgroundThrottling, true, 'remotePreferences 必须显式启用 backgroundThrottling: true')
  assert.equal(localRemote.sandbox, true)
  assert.equal(localRemote.contextIsolation, true)
  assert.equal(localRemote.nodeIntegration, false)
  assert.equal(localRemote.webviewTag, true)
  assert.equal('additionalArguments' in localRemote, false)

  const wslRemote = remotePreferences({ home: 'wsl://Ubuntu/home/dev' })
  assert.equal(wslRemote.backgroundThrottling, true, 'WSL remotePreferences 同样必须显式启用 backgroundThrottling: true')
  assert.deepEqual(Array.from(wslRemote.additionalArguments), ['--dsh-x-wsl=Ubuntu'])

  // 3. bindWindowBackgroundThrottling 在 hide/minimize/show/restore 时对窗口与所有存活标签页视图强制保持 true，跳过已销毁对象
  const makeContents = (destroyed = false) => {
    const calls = []
    return {
      calls,
      destroyed,
      isDestroyed() { return this.destroyed },
      setBackgroundThrottling(allowed) { calls.push(allowed) },
    }
  }
  const winContents = makeContents(false)
  const activeTabContents = makeContents(false)
  const retiredTabContents = makeContents(false)
  const deadTabContents = makeContents(true)

  const fakeWindow = Object.assign(new EventEmitter(), {
    destroyed: false,
    webContents: winContents,
    isDestroyed() { return this.destroyed },
  })
  const fakeHost = {
    tabs: [
      { view: { webContents: activeTabContents } },
      { view: { webContents: deadTabContents } },
    ],
    retired: [
      { view: { webContents: retiredTabContents } },
    ],
  }

  bindWindowBackgroundThrottling(fakeWindow, () => fakeHost)
  for (const event of ['hide', 'minimize', 'show', 'restore']) fakeWindow.emit(event)

  assert.deepEqual(winContents.calls, [true, true, true, true])
  assert.deepEqual(activeTabContents.calls, [true, true, true, true])
  assert.deepEqual(retiredTabContents.calls, [true, true, true, true])
  assert.deepEqual(deadTabContents.calls, [], '已销毁的 WebContents 不得被调用')

  // 窗口已销毁后触发事件不抛错、不触碰已销毁对象
  fakeWindow.destroyed = true
  assert.doesNotThrow(() => fakeWindow.emit('hide'))
  assert.equal(winContents.calls.length, 4)

  // 4. 校验 createMainWindow / createDshWindow / createTabView 均已接线
  const createMainFn = sliceBetween(main, 'function createMainWindow()', 'function managerPageUrl()')
  assert.match(createMainFn, /webPreferences:\s*managerPreferences\(\)/)
  assert.match(createMainFn, /bindWindowBackgroundThrottling\(window,\s*\(\)\s*=>\s*tabs\)/)

  const createDshFn = sliceBetween(main, 'function createDshWindow(bounds)', 'function syncInstanceTitles()')
  assert.match(createDshFn, /webPreferences:\s*managerPreferences\(\)/)
  assert.match(createDshFn, /bindWindowBackgroundThrottling\(window,\s*\(\)\s*=>\s*host\)/)

  const createTabViewFn = sliceBetween(main, 'function createTabView(id, target = null)', 'const windowIpc = createWindowIpc(')
  assert.match(createTabViewFn, /new WebContentsView\(\{\s*webPreferences:\s*remotePreferences\(target\)\s*\}\)/)
})
