/**
 * 桌面端外壳性能优化单测：
 * 1. shell/tray.mjs：lastTrayText 相同文本跳过解析与 applyState、stop() 重置缓存、
 *    同进程核心自动降频至 10s 兜底轮询、旧核心 HTTP 保持 1.5s、显式自定义 pollMs 照常生效；
 * 2. shell/tabs.mjs：窗口缩放时仅可见标签立刻 setBounds，隐藏标签延后至 present() 显示前补齐；
 *    sampleSurface 按 surface + surfaceDark 缓存，重复切换零跨进程 executeJavaScript，
 *    换主题 / did-stop-loading 时按 force 重采；
 * 3. shell/main.mjs：onStateChanged 先 refreshPrefs() 再 applyState(...)，
 *    createMainWindow() 在 startServer/setHost 之后、托盘与轮询之前启动，避免竞态与提前建窗。
 */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

import { BrowserTabs } from '../shell/tabs.mjs'
import {
  TRAY_IN_PROCESS_POLL_MS,
  TRAY_POLL_MS,
  createTrayController,
} from '../shell/tray.mjs'

const read = (path) => readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url)), 'utf8')

function createTrayHarness({ server, fetchText, pollMs, inProcessPollMs, applyThrows = false } = {}) {
  let state = { lang: 'zh', launches: [], instances: [] }
  let refreshCalls = 0
  let fetchCalls = 0
  let shouldThrow = applyThrows
  const applied = []
  const scheduled = []
  const cleared = []
  let nextTimerId = 1
  let currentServer = server
  let currentFetchText = fetchText ?? 'lang=zh\nlaunches=[]\ninstances=[]'

  const opts = {
    Tray: class {
      setToolTip() {}
      on() {}
      setContextMenu() {}
    },
    Menu: { buildFromTemplate: (tpl) => tpl },
    trayImage: () => 'img',
    computerUse: { status: () => ({ enabled: false, running: false, halted: false }) },
    computerUseShortcut: 'Control+Alt+Backspace',
    getState: () => state,
    getServer: () => currentServer,
    getManagerUrl: () => 'http://127.0.0.1:3780/',
    isQuitting: () => false,
    refreshPrefs: () => { refreshCalls += 1 },
    applyState: (next) => {
      if (shouldThrow) throw new Error('transient apply failure')
      state = next
      applied.push(next)
    },
    showManager: () => {},
    getMainWindow: () => null,
    quit: () => {},
    fetchImpl: async () => {
      fetchCalls += 1
      return new Response(currentFetchText, { status: 200 })
    },
    setTimeoutImpl: (fn, ms) => {
      const id = nextTimerId++
      scheduled.push({ id, fn, ms })
      return id
    },
    clearTimeoutImpl: (id) => { cleared.push(id) },
  }
  if (pollMs !== undefined) opts.pollMs = pollMs
  if (inProcessPollMs !== undefined) opts.inProcessPollMs = inProcessPollMs

  const controller = createTrayController(opts)
  return {
    controller,
    applied,
    scheduled,
    cleared,
    getRefreshCalls: () => refreshCalls,
    getFetchCalls: () => fetchCalls,
    setServer: (next) => { currentServer = next },
    setFetchText: (next) => { currentFetchText = next },
    setApplyThrows: (flag) => { shouldThrow = flag },
  }
}

/* ------------------------------------------------------------------ */
/* shell/tray.mjs                                                     */
/* ------------------------------------------------------------------ */

test('shell/tray.mjs：相同非空文本跳过 applyState，空文本与变化文本正常应用，stop() 重置缓存', async () => {
  let text = 'lang=zh\nlaunches=[]\ninstances=[]'
  const h = createTrayHarness({
    server: { trayStateText: () => text },
  })

  // 首次轮询正常应用
  await h.controller.startPolling()
  assert.equal(h.applied.length, 1)
  assert.equal(h.applied[0].lang, 'zh')
  assert.equal(h.getRefreshCalls(), 1)

  // 文本不变：仍刷新 prefs 并续排定时器，但不重复 applyState
  await h.scheduled.at(-1).fn()
  await h.scheduled.at(-1).fn()
  assert.equal(h.applied.length, 1, '相同非空文本不应重复调用 applyState')
  assert.equal(h.getRefreshCalls(), 3)

  // 文本变化后重新解析并应用
  text = 'lang=en\nlaunches=[]\ninstances=[]'
  await h.scheduled.at(-1).fn()
  assert.equal(h.applied.length, 2)
  assert.equal(h.applied[1].lang, 'en')

  // 空文本不命中缓存，仍交给 parseTrayState / applyState
  text = ''
  await h.scheduled.at(-1).fn()
  await h.scheduled.at(-1).fn()
  assert.equal(h.applied.length, 4)

  // 回到非空文本后再次命中缓存，stop() 后重启动必须清空 lastTrayText 重新应用
  text = 'lang=en\nlaunches=[]\ninstances=[]'
  await h.scheduled.at(-1).fn()
  assert.equal(h.applied.length, 5)
  await h.scheduled.at(-1).fn()
  assert.equal(h.applied.length, 5)

  h.controller.stop()
  await h.controller.startPolling()
  assert.equal(h.applied.length, 6, 'stop() 重置 lastTrayText 后再次启动应重新应用状态')
})

test('shell/tray.mjs：applyState 抛错时不污染 lastTrayText，且旧核心 HTTP 轮询同样去重', async () => {
  const h = createTrayHarness({
    server: {},
    fetchText: 'lang=en\nlaunches=[]\ninstances=[]',
    applyThrows: true,
  })

  // 首次 applyState 抛错：不记录 lastTrayText，下一轮同文本仍会重试
  await h.controller.startPolling()
  assert.equal(h.getFetchCalls(), 1)
  assert.equal(h.applied.length, 0)

  h.setApplyThrows(false)
  await h.scheduled.at(-1).fn()
  assert.equal(h.getFetchCalls(), 2)
  assert.equal(h.applied.length, 1)

  // 成功应用后再次拿到相同 HTTP 文本则跳过 applyState
  await h.scheduled.at(-1).fn()
  assert.equal(h.getFetchCalls(), 3)
  assert.equal(h.applied.length, 1)
})

test('shell/tray.mjs：未显式覆写 pollMs 时同进程核心自动使用 10s 兜底，旧核心回退 1.5s，显式 pollMs 始终生效', async () => {
  // 1. 默认（未传 pollMs）：同进程核心 -> TRAY_IN_PROCESS_POLL_MS (10_000)，退回旧核心 -> TRAY_POLL_MS (1500)
  const auto = createTrayHarness({
    server: { trayStateText: () => 'lang=zh\nlaunches=[]\ninstances=[]' },
  })
  assert.equal(TRAY_IN_PROCESS_POLL_MS, 10_000)
  await auto.controller.startPolling()
  assert.equal(auto.scheduled[0].ms, TRAY_IN_PROCESS_POLL_MS)

  auto.setServer({})
  await auto.scheduled[0].fn()
  assert.equal(auto.scheduled[1].ms, TRAY_POLL_MS)

  // 2. 显式传入 pollMs（包括自定义值与显式 1500）时原样保留，不破坏既有单测契约
  for (const explicitMs of [250, TRAY_POLL_MS]) {
    const custom = createTrayHarness({
      server: { trayStateText: () => 'lang=zh\nlaunches=[]\ninstances=[]' },
      pollMs: explicitMs,
    })
    await custom.controller.startPolling()
    assert.equal(custom.scheduled[0].ms, explicitMs)
  }
})

/* ------------------------------------------------------------------ */
/* shell/tabs.mjs                                                     */
/* ------------------------------------------------------------------ */

function createTabsHarness({ dark = false, width = 1000, height = 700 } = {}) {
  let currentWidth = width
  let currentHeight = height
  let systemDark = dark
  let managerScripts = []

  const window = Object.assign(new EventEmitter(), {
    children: new Set(),
    destroyed: false,
    focused: true,
    contentView: {
      addChildView(view) { window.children.add(view) },
      removeChildView(view) { window.children.delete(view) },
    },
    webContents: {
      isDestroyed: () => false,
      focus() {},
      reload() {},
      getZoomFactor: () => 1,
      executeJavaScript: async (script) => {
        managerScripts.push(script)
        if (script.includes('launcherTabCenterX')) return 120
        return 0
      },
    },
    isDestroyed: () => window.destroyed,
    isFocused: () => window.focused,
    getContentBounds: () => ({ width: currentWidth, height: currentHeight }),
  })

  const tabs = new BrowserTabs(window, {
    retire() {},
    dispose() {},
    reveal() {},
    systemDark: () => systemDark,
  })

  const makeTab = (id, { surfaceColor = 'rgb(24, 24, 27)' } = {}) => {
    let color = surfaceColor
    const ops = []
    const boundsCalls = []
    const contentScripts = []
    const view = {
      visible: false,
      bounds: null,
      setBackgroundColor() {},
      setBounds(bounds) {
        this.bounds = { ...bounds }
        boundsCalls.push({ ...bounds })
        ops.push(['setBounds', { ...bounds }])
      },
      setVisible(flag) {
        this.visible = flag
        ops.push(['setVisible', flag])
      },
      webContents: {
        isDestroyed: () => false,
        focus() {},
        reload() {},
        executeJavaScript: async (script) => {
          contentScripts.push(script)
          return color
        },
      },
    }
    const tab = {
      viewId: `view-${id}`,
      target: { id, title: id },
      view,
      loaded: `http://127.0.0.1:4000/${id}`,
      pageTitle: id,
      visible: false,
      surface: '',
      ink: '',
      epoch: 0,
      setColor(next) { color = next },
      ops,
      boundsCalls,
      contentScripts,
    }
    return tab
  }

  return {
    window,
    tabs,
    makeTab,
    managerScripts,
    resize(w, h) {
      currentWidth = w
      currentHeight = h
      tabs.layout()
    },
    setSystemDark(value) { systemDark = value },
  }
}

const flushMicrotasks = async () => {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

test('shell/tabs.mjs：缩放窗口仅即时更新可见标签，隐藏标签在 present() 显示前补一次 setBounds', () => {
  const h = createTabsHarness({ width: 1000, height: 700 })
  const tabA = h.makeTab('a')
  const tabB = h.makeTab('b')
  const tabC = h.makeTab('c')

  // attach 仍设置初始 bounds 并记录 appliedGeometry
  h.tabs.attach(tabA, { activate: true })
  h.tabs.attach(tabB, { activate: false })
  h.tabs.attach(tabC, { activate: false })
  assert.equal(tabA.boundsCalls.length, 1)
  assert.equal(tabB.boundsCalls.length, 1)
  assert.equal(tabC.boundsCalls.length, 1)
  assert.equal(tabA.appliedGeometry, h.tabs.geometry)
  assert.equal(tabB.appliedGeometry, h.tabs.geometry)

  // 呈现 A：A 可见，B / C 隐藏；且此时几何未变，不重复 setBounds
  h.tabs.present(h.tabs.presentation)
  assert.equal(tabA.visible, true)
  assert.equal(tabB.visible, false)
  assert.equal(tabA.boundsCalls.length, 1)

  // 连续拖动缩放 4 次：只触发可见页 A 的 setBounds，隐藏页 B / C 零调用
  h.resize(1100, 720)
  h.resize(1200, 750)
  h.resize(1280, 780)
  h.resize(1360, 820)
  assert.equal(tabA.boundsCalls.length, 5)
  assert.deepEqual(tabA.boundsCalls.at(-1), { x: 0, y: 72, width: 1360, height: 748 })
  assert.equal(tabB.boundsCalls.length, 1, '隐藏标签 B 在缩放期间不得触发 setBounds')
  assert.equal(tabC.boundsCalls.length, 1, '隐藏标签 C 在缩放期间不得触发 setBounds')

  // 切到 B：在 setVisible(true) 之前补一次最新 bounds
  tabB.ops.length = 0
  h.tabs.action({ action: 'select', id: 'b' })
  h.tabs.present(h.tabs.presentation)
  assert.equal(tabB.boundsCalls.length, 2)
  assert.deepEqual(tabB.boundsCalls.at(-1), { x: 0, y: 72, width: 1360, height: 748 })
  assert.equal(tabB.appliedGeometry, h.tabs.geometry)
  assert.deepEqual(tabB.ops, [
    ['setBounds', { x: 0, y: 72, width: 1360, height: 748 }],
    ['setVisible', true],
  ], '延迟补齐的 setBounds 必须在 setVisible(true) 之前执行')

  // 窗口未再缩放时切回 A：A 的 appliedGeometry 已是最新，不再多余调 setBounds
  const aCountBefore = tabA.boundsCalls.length
  h.tabs.action({ action: 'select', id: 'a' })
  h.tabs.present(h.tabs.presentation)
  assert.equal(tabA.boundsCalls.length, aCountBefore)

  // overlay 打开隐藏当前页期间缩放，关闭 overlay 恢复显示前也会补齐最新尺寸
  h.tabs.action({ action: 'overlay', open: true })
  h.tabs.present(h.tabs.presentation)
  assert.equal(tabA.visible, false)
  h.resize(900, 600)
  assert.equal(tabA.boundsCalls.length, aCountBefore, '弹窗遮盖隐藏期间不重排标签')
  tabA.ops.length = 0
  h.tabs.action({ action: 'overlay', open: false })
  h.tabs.present(h.tabs.presentation)
  assert.deepEqual(tabA.ops, [
    ['setBounds', { x: 0, y: 72, width: 900, height: 528 }],
    ['setVisible', true],
  ])
})

test('shell/tabs.mjs：sampleSurface 按 surfaceDark 缓存，重复切换零跨进程采样，主题变更与强制重采生效', async () => {
  const h = createTabsHarness({ dark: false })
  const tabA = h.makeTab('a', { surfaceColor: 'rgb(255, 255, 255)' })
  const tabB = h.makeTab('b', { surfaceColor: 'rgb(24, 24, 27)' })

  h.tabs.attach(tabA, { activate: true })
  h.tabs.attach(tabB, { activate: false })

  // 首次呈现 A：采色一次并记录 surfaceDark = false
  h.tabs.present(h.tabs.presentation)
  await flushMicrotasks()
  assert.equal(tabA.surface, 'rgb(255, 255, 255)')
  assert.equal(tabA.surfaceDark, false)
  assert.equal(tabA.contentScripts.length, 1)

  // 首次切到 B：采色一次并记录 surfaceDark = false
  h.tabs.action({ action: 'select', id: 'b' })
  h.tabs.present(h.tabs.presentation)
  await flushMicrotasks()
  assert.equal(tabB.surface, 'rgb(24, 24, 27)')
  assert.equal(tabB.surfaceDark, false)
  assert.equal(tabB.contentScripts.length, 1)

  // 同主题下在 A / B 之间反复来回切换：直接命中缓存，零 executeJavaScript
  const managerCenterChecksBefore = h.managerScripts.filter((s) => s.includes('launcherTabCenterX')).length
  for (const id of ['a', 'b', 'a', 'b', 'a']) {
    h.tabs.action({ action: 'select', id })
    h.tabs.present(h.tabs.presentation)
    await flushMicrotasks()
  }
  assert.equal(tabA.contentScripts.length, 1, '重复切回 A 应命中表面色缓存')
  assert.equal(tabB.contentScripts.length, 1, '重复切回 B 应命中表面色缓存')
  assert.equal(
    h.managerScripts.filter((s) => s.includes('launcherTabCenterX')).length,
    managerCenterChecksBefore,
    '缓存命中时也不应再向管理页查 launcherTabCenterX',
  )

  // 切换深色主题：preferences() 触发 resampleSelected({ force: true }) 立刻重采当前页 A
  // 即使 A 仍是固定白色，surfaceDark 也会更新为 true，后续切换再次命中缓存
  h.tabs.preferences(true, 'zh', 'dark')
  await flushMicrotasks()
  assert.equal(h.tabs.dark, true)
  assert.equal(tabA.contentScripts.length, 2, '换主题时 resampleSelected 必须强制重采')
  assert.equal(tabA.surfaceDark, true)

  // 切到 B：B 的 surfaceDark 仍为 false !== true，会按新主题采一次并更新为 true
  tabB.setColor('rgb(18, 18, 22)')
  h.tabs.action({ action: 'select', id: 'b' })
  h.tabs.present(h.tabs.presentation)
  await flushMicrotasks()
  assert.equal(tabB.contentScripts.length, 2)
  assert.equal(tabB.surface, 'rgb(18, 18, 22)')
  assert.equal(tabB.surfaceDark, true)

  // 再切回 A -> B：双方均已对齐 dark=true，零新增采色
  h.tabs.action({ action: 'select', id: 'a' })
  h.tabs.present(h.tabs.presentation)
  await flushMicrotasks()
  h.tabs.action({ action: 'select', id: 'b' })
  h.tabs.present(h.tabs.presentation)
  await flushMicrotasks()
  assert.equal(tabA.contentScripts.length, 2)
  assert.equal(tabB.contentScripts.length, 2)

  // 后台页完成加载（did-stop-loading -> resample）：不立刻跨进程采样，但清空其 surfaceDark 缓存，切回时重采一次
  tabA.setColor('rgb(30, 32, 40)')
  h.tabs.resample('a')
  assert.equal(tabA.surfaceDark, undefined)
  assert.equal(tabA.contentScripts.length, 2)
  h.tabs.action({ action: 'select', id: 'a' })
  h.tabs.present(h.tabs.presentation)
  await flushMicrotasks()
  assert.equal(tabA.contentScripts.length, 3)
  assert.equal(tabA.surface, 'rgb(30, 32, 40)')
  assert.equal(tabA.surfaceDark, true)

  // 前台选中页触发 did-stop-loading -> resample(id)：300ms 后以 { force: true } 重采最新底色
  tabA.setColor('rgb(36, 38, 46)')
  h.tabs.resample('a')
  await new Promise((resolve) => setTimeout(resolve, 340))
  await flushMicrotasks()
  assert.equal(tabA.contentScripts.length, 4)
  assert.equal(tabA.surface, 'rgb(36, 38, 46)')
  assert.equal(tabA.surfaceDark, true)

  // 显式 force: true 总是绕过缓存重采
  tabA.setColor('rgb(40, 42, 50)')
  await h.tabs.sampleSurface(tabA, { force: true })
  assert.equal(tabA.contentScripts.length, 5)
  assert.equal(tabA.surface, 'rgb(40, 42, 50)')
})

test('shell/tabs.mjs：首次采色为空串时不缓存，下次 present 自动重试；系统深浅色切换刷新选中页', async () => {
  const h = createTabsHarness({ dark: false })
  const tabA = h.makeTab('a', { surfaceColor: '' })
  h.tabs.attach(tabA, { activate: true })

  // 首次页面未就绪返回空串 -> 不标记为已命中缓存
  h.tabs.present(h.tabs.presentation)
  await flushMicrotasks()
  assert.equal(tabA.surface, '')
  assert.equal(tabA.surfaceDark, undefined)
  assert.equal(tabA.contentScripts.length, 1)

  // 页面画出来后再次 present -> 自动补采并缓存
  tabA.setColor('rgb(240, 244, 250)')
  h.tabs.present(h.tabs.presentation)
  await flushMicrotasks()
  assert.equal(tabA.surface, 'rgb(240, 244, 250)')
  assert.equal(tabA.surfaceDark, false)
  assert.equal(tabA.contentScripts.length, 2)

  // theme='system' 时系统切到深色 -> systemThemeChanged 触发重采
  tabA.setColor('rgb(24, 24, 27)')
  h.setSystemDark(true)
  h.tabs.systemThemeChanged()
  await flushMicrotasks()
  assert.equal(h.tabs.dark, true)
  assert.equal(tabA.surface, 'rgb(24, 24, 27)')
  assert.equal(tabA.surfaceDark, true)
  assert.equal(tabA.contentScripts.length, 3)

  // 验证注入页面的采色脚本会把半透明顶栏合成到下层实色背景上，输出不透明 rgb(...)
  const script = tabA.contentScripts.at(-1)
  const bodyEl = { backgroundColor: 'rgb(20, 20, 30)', parentElement: null }
  const headerEl = { backgroundColor: 'rgba(240, 120, 160, 0.5)', parentElement: bodyEl }
  const sampled = vm.runInContext(script, vm.createContext({
    document: {
      elementFromPoint: () => headerEl,
      body: bodyEl,
      documentElement: { backgroundColor: 'rgba(0, 0, 0, 0)' },
    },
    getComputedStyle: (el) => ({ backgroundColor: el.backgroundColor }),
    matchMedia: () => ({ matches: true }),
  }))
  assert.equal(sampled, 'rgb(130, 70, 95)', '半透明顶栏应按 source-over 合成实色 rgb，避免标签接缝叠色')
})

/* ------------------------------------------------------------------ */
/* shell/main.mjs                                                     */
/* ------------------------------------------------------------------ */

test('shell/main.mjs：onStateChanged 先 refreshPrefs 再 applyState，且主窗与托盘启动顺序无竞态', () => {
  const main = read('shell/main.mjs')
  const startFn = main.slice(main.indexOf('async function start()'), main.indexOf('function showStartupError('))

  // 1. server.setHost 里的 onStateChanged 必须在 applyState 之前调用 refreshPrefs()，让同进程设置改动立刻生效
  const setHostBlock = startFn.slice(startFn.indexOf('server.setHost({'))
  const match = setHostBlock.match(/onStateChanged:\s*\(\)\s*=>\s*\{[\s\S]*?\n\s*\},/)
  assert.ok(match, 'server.setHost 中应存在块级 onStateChanged 处理器')
  const handlerSource = match[0].replace(/,\s*$/, '')
  const calls = []
  const ctx = vm.createContext({
    refreshPrefs: () => calls.push('refreshPrefs'),
    server: { trayStateText: () => { calls.push('trayStateText'); return 'lang=en' } },
    parseTrayState: (text) => { calls.push(`parse:${text}`); return { lang: 'en' } },
    applyState: (next) => calls.push(`apply:${next.lang}`),
  })
  const obj = vm.runInContext(`({ ${handlerSource} })`, ctx)
  obj.onStateChanged()
  assert.deepEqual(calls, ['refreshPrefs', 'trayStateText', 'parse:lang=en', 'apply:en'])

  // 2. refreshPrefs 在 reduceMotion 变化时主动通知 tabHosts 重绘，不依赖定时轮询重跑 applyState
  const refreshSource = main.slice(main.indexOf('function refreshPrefs()'), main.indexOf('/** GET /api/desktop'))
  let mtime = 100
  let rendered = 0
  let keepAwakeCalls = 0
  const refreshCtx = vm.createContext({
    PREFS_FILE: 'settings.json',
    prefsStamp: 0,
    prefs: { reduceMotion: false, keepAwake: false, computerUse: true, autoUpdate: false },
    statSync: () => ({ mtimeMs: mtime }),
    readPrefs: () => ({ reduceMotion: true, keepAwake: false, computerUse: true, autoUpdate: false }),
    syncKeepAwake: () => { keepAwakeCalls += 1 },
    computerUse: { setEnabled() {} },
    syncComputerUseShortcut() {},
    autoUpdate: { tick() {} },
    tabHosts: () => [{ render(force) { assert.equal(force, false); rendered += 1 } }],
  })
  vm.runInContext(refreshSource, refreshCtx)
  refreshCtx.refreshPrefs()
  assert.equal(keepAwakeCalls, 1)
  assert.equal(rendered, 1)
  // mtime 未变时跳过读盘与重绘
  refreshCtx.refreshPrefs()
  assert.equal(rendered, 1)

  // 3. createTrayController 调用不覆写 pollMs，使生产态同进程核心自动获得 10s 兜底间隔
  const trayInit = main.match(/const trayController = createTrayController\(\{[\s\S]*?\n\}\)/)
  assert.ok(trayInit)
  assert.doesNotMatch(trayInit[0], /\bpollMs\b/, '生产态不应硬编码 pollMs，交由 tray.mjs 按同进程/旧核心自动选间隔')

  // 4. 启动顺序：createMainWindow() 在 startServer + markHealthy + setHost 之后（绝不早于 EALREADY/恢复分支），
  //    但早于同步的 createTray() / startPolling()，让渲染进程初始化与托盘创建并行。
  const setHostIdx = startFn.indexOf('server.setHost({')
  const createWinIdx = startFn.indexOf('createMainWindow()')
  const createTrayIdx = startFn.indexOf('trayController.createTray()')
  const startPollIdx = startFn.indexOf('trayController.startPolling()')
  const ealreadyIdx = startFn.indexOf("error?.code === 'EALREADY'")
  assert.ok(ealreadyIdx > 0 && setHostIdx > ealreadyIdx)
  assert.ok(createWinIdx > setHostIdx, 'createMainWindow() 必须在 server.setHost() 之后，防止 EALREADY/启动失败误建窗')
  assert.ok(createWinIdx < createTrayIdx && createTrayIdx < startPollIdx, '先建主窗发起页面加载，再同步创建托盘并启动轮询')
})
