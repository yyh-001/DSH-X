import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

import { InstanceViews } from '../shell/instance-views.mjs'
import { InstanceWindow } from '../shell/instance-window.mjs'
import { BrowserTabs } from '../shell/tabs.mjs'
import { createMainWindowIdleController, readIdleMemoryConfig } from '../shell/idle-memory.mjs'
import { checkWebPage, dshArgs, dshEnv, requestPluginProfileRefresh, resolveMaxOldSpaceSize, shouldEnablePluginProfile } from '../src/server.js'
import { DEFAULTS, safeIdleMinutes, safeMaxOldSpaceSize } from '../src/settings.js'

const read = (rel) => readFileSync(fileURLToPath(new URL(`../${rel}`, import.meta.url)), 'utf8')

function createMockWindow() {
  const win = new EventEmitter()
  win.children = new Set()
  win.visible = true
  win.minimized = false
  win.destroyed = false
  win.focused = true
  win.contentView = {
    addChildView: (view) => win.children.add(view),
    removeChildView: (view) => win.children.delete(view),
  }
  win.webContents = Object.assign(new EventEmitter(), {
    executeJavaScript: async () => 0,
    focus() {},
    reload() {},
    getZoomFactor: () => 1,
    isDestroyed: () => win.destroyed,
  })
  win.getContentBounds = () => ({ width: 1000, height: 700 })
  win.getBounds = () => ({ x: 0, y: 0, width: 1000, height: 700 })
  win.setBounds = () => {}
  win.isDestroyed = () => win.destroyed
  win.isFocused = () => win.focused
  win.isVisible = () => win.visible
  win.isMinimized = () => win.minimized
  win.hide = () => { win.visible = false; win.emit('hide') }
  win.show = () => { win.visible = true; win.emit('show') }
  win.close = () => {
    let prevented = false
    win.emit('close', { preventDefault: () => { prevented = true } })
    if (!prevented) win.destroy()
  }
  win.destroy = () => { win.destroyed = true; win.emit('closed') }
  return win
}

function createMockView({ audible = false } = {}) {
  const closeCalls = []
  const contents = Object.assign(new EventEmitter(), {
    url: '',
    loads: [],
    audible,
    destroyed: false,
    mainFrame: {},
    getURL() { return this.url },
    isDestroyed() { return this.destroyed },
    isLoading() { return false },
    isCurrentlyAudible() { return this.audible },
    async loadURL(url) { this.url = url; this.mainFrame.url = url; this.loads.push(url) },
    close(options) {
      closeCalls.push(options)
      this.destroyed = true
      this.emit('destroyed')
    },
    focus() {},
    async executeJavaScript() { return '' },
  })
  return {
    webContents: contents,
    closeCalls,
    visible: false,
    setBackgroundColor() {},
    setVisible(v) { this.visible = v },
    setBounds() {},
  }
}

const sampleTarget = (name = 'web', port = 4100) => ({
  id: JSON.stringify(['C:/home', '1.0.0', name]),
  home: 'C:/home',
  version: '1.0.0',
  profile: name,
  homeName: 'C:/home',
  title: name,
  status: 'running',
  managed: true,
  url: `http://127.0.0.1:${port}/?token=tok-${name}`,
})

test('P0-1 disposeView：传入 waitForBeforeUnload: false，避免 beforeunload 阻塞泄漏渲染进程', () => {
  let registry
  const views = []
  const win = createMockWindow()
  const tabs = new BrowserTabs(win, {
    retire: (r) => registry.retire(r),
    dispose: (id) => registry.disposeView(id),
    reveal() {},
  })
  registry = new InstanceViews({
    createView: () => { const v = createMockView(); views.push(v); return v },
    createHost: () => tabs,
  })
  const rec = registry.presentInstance(sampleTarget('alpha', 4101))
  registry.disposeView(rec.viewId)
  assert.deepEqual(views[0].closeCalls, [{ waitForBeforeUnload: false }])
})

test('P0-1 BrowserTabs.close：即使窗口最小化/不触发 present()，retired 视图也会由兜底定时器安全释放', async () => {
  let registry
  const views = []
  const win = createMockWindow()
  win.minimized = true
  const tabs = new BrowserTabs(win, {
    retiredFlushMs: 25,
    retire: (r) => registry.retire(r),
    dispose: (id) => registry.disposeView(id),
    reveal() {},
  })
  registry = new InstanceViews({
    createView: () => { const v = createMockView(); views.push(v); return v },
    createHost: () => tabs,
  })
  const a = registry.presentInstance(sampleTarget('a', 4101))
  const b = registry.presentInstance(sampleTarget('b', 4102))
  tabs.present(tabs.presentation)
  assert.equal(tabs.tabs.length, 2)

  // 只调用 close，不调用 present(serial)
  tabs.action({ action: 'close-tab', id: a.target.id })
  assert.equal(tabs.retired.length, 1, '刚关闭时暂入 retired 等待重绘')
  assert.equal(views[0].closeCalls.length, 0)

  await new Promise((resolve) => setTimeout(resolve, 60))
  assert.equal(tabs.retired.length, 0, '兜底定时器应清空 retired')
  assert.deepEqual(views[0].closeCalls, [{ waitForBeforeUnload: false }])
  assert.equal(views[1].closeCalls.length, 0, '其他标签页不受影响')
  assert.equal(registry.targets.has(b.target.id), true)
})

test('P0-1 后台 Tab 自动卸载与切回重建：保护当前可见与音频播放中的标签，切回按保存 URL 重建，支持 0 关闭与独立窗口短阈值', () => {
  let clock = 1_000_000
  let registry
  const createdViews = []
  const discardedContents = []
  const win = createMockWindow()
  const standaloneWindows = []

  const tabs = new BrowserTabs(win, {
    retire: (r) => registry.retire(r),
    dispose: (id) => registry.disposeView(id),
    touch: (r) => registry.touch(r),
    restore: (r) => registry.restoreView(r),
    reveal() {},
  })

  const createHost = (kind) => {
    if (kind === 'internal') return tabs
    const sw = createMockWindow()
    const host = new InstanceWindow(sw, {
      quitting: () => false,
      hidden() {},
      titles() {},
      retire: (r) => registry.retire(r),
      dispose: (id) => registry.disposeView(id),
      touch: (r) => registry.touch(r),
      restore: (r) => registry.restoreView(r),
      reveal: (w) => { w.visible = true },
    })
    standaloneWindows.push(host)
    return host
  }

  let discardCfg = { internalMs: 10 * 60_000, windowMs: 2 * 60_000 }
  registry = new InstanceViews({
    now: () => clock,
    getDiscardConfig: () => discardCfg,
    onDiscard: (contents) => discardedContents.push(contents),
    createView: (_id, target) => {
      const v = createMockView({ audible: target.profile === 'audio' })
      createdViews.push(v)
      return v
    },
    createHost,
  })

  const bg = registry.presentInstance(sampleTarget('bg', 4201))
  const audio = registry.presentInstance(sampleTarget('audio', 4202))
  const fg = registry.presentInstance(sampleTarget('fg', 4203))
  tabs.present(tabs.presentation)
  assert.equal(tabs.selected, fg.target.id)
  assert.equal(fg.visible, true)

  // 推进 11 分钟：fg 可见不卸载，audio 播放中不卸载，bg 在后台超时被卸载
  clock += 11 * 60_000
  const discarded = registry.sweepIdleViews()
  assert.deepEqual(discarded, [bg.target.id])
  assert.equal(bg.discarded, true)
  assert.equal(bg.view, null)
  assert.equal(discardedContents.length, 1)
  assert.equal(fg.discarded, false)
  assert.equal(audio.discarded, false)

  // 后端元数据推送不会拉活已卸载标签，也不会丢失最新 URL
  const updatedBg = { ...sampleTarget('bg', 4299) }
  registry.follow([updatedBg, sampleTarget('audio', 4202), sampleTarget('fg', 4203)])
  assert.equal(bg.discarded, true)
  assert.equal(bg.target.url, updatedBg.url)

  // 用户切回已卸载的 bg 标签页：立即重建 WebContentsView 并加载最新 target.url
  tabs.action({ action: 'select', id: bg.target.id })
  tabs.present(tabs.presentation)
  assert.equal(bg.discarded, false)
  assert.ok(bg.view)
  assert.equal(bg.view.webContents.loads.at(-1), updatedBg.url)
  assert.equal(bg.visible, true)

  // 阈值设为 0 时关闭自动卸载
  discardCfg = { internalMs: 0, windowMs: 0 }
  clock += 60 * 60_000
  assert.deepEqual(registry.sweepIdleViews(), [])
  assert.equal(fg.discarded, false)

  // 独立窗口隐藏后走更短阈值（2 分钟）
  discardCfg = { internalMs: 10 * 60_000, windowMs: 2 * 60_000 }
  const solo = registry.presentInstance(sampleTarget('solo', 4204), { presentation: 'window', explicit: true })
  assert.equal(solo.host.kind, 'window')
  solo.host.window.close()
  assert.equal(solo.host.window.visible, false)
  clock += 2 * 60_000 + 1
  const swept = registry.sweepIdleViews()
  assert.ok(swept.includes(solo.target.id), '隐藏独立窗口超过 2 分钟应被卸载')
  assert.equal(bg.discarded, false, '当前激活标签 bg 不应被卸载')
  assert.equal(solo.discarded, true)
  // 再次唤醒该独立窗口按需重建视图
  registry.focusInstance(solo.target.id)
  assert.equal(solo.discarded, false)
  assert.ok(solo.view)
  assert.equal(solo.host.window.visible, true)
})

test('P1-1 shouldEnablePluginProfile：缺报告/过期/配置更新/手动刷新/环境变量时启用，常规多开关闭常驻采样', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-profile-gate-'))
  try {
    const profileDir = join(dir, 'profiles', 'web')
    mkdirSync(profileDir, { recursive: true })
    const reportFile = join(dir, 'plugin-profile', '0.3.1@web.json')
    mkdirSync(join(dir, 'plugin-profile'), { recursive: true })

    // 1. 尚无体检文件 -> 启用
    assert.equal(shouldEnablePluginProfile('0.3.1', 'web', { reportFile, profileDir, env: {} }), true)

    // 2. 写入新鲜有效体检文件 -> 常规启动关闭采样
    writeFileSync(reportFile, JSON.stringify({ version: '0.3.1', profile: 'web', packages: [] }))
    const futureNow = Date.now() + 1000
    assert.equal(shouldEnablePluginProfile('0.3.1', 'web', { reportFile, profileDir, env: {}, now: () => futureNow }), false)

    // 3. profile 里的 cordis.patch.yml 在体检后被改动 -> 自动重新采样一次
    const patchFile = join(profileDir, 'cordis.patch.yml')
    writeFileSync(patchFile, 'plugins:\n')
    const newer = new Date(Date.now() + 5000)
    utimesSync(patchFile, newer, newer)
    assert.equal(shouldEnablePluginProfile('0.3.1', 'web', { reportFile, profileDir, env: {}, now: () => futureNow }), true)

    // 4. 体检文件超过 7 天过期 -> 重新启用
    const cleanProfileDir = join(dir, 'profiles', 'clean')
    mkdirSync(cleanProfileDir, { recursive: true })
    assert.equal(
      shouldEnablePluginProfile('0.3.1', 'clean', {
        reportFile,
        profileDir: cleanProfileDir,
        env: {},
        now: () => Date.now() + 8 * 24 * 60 * 60 * 1000,
      }),
      true,
    )

    // 5. 显式环境变量与主动刷新开关
    assert.equal(shouldEnablePluginProfile('0.3.1', 'clean', { reportFile, profileDir: cleanProfileDir, env: { DSH_PLUGIN_PROFILE: '1' }, now: () => futureNow }), true)
    assert.equal(shouldEnablePluginProfile('0.3.1', 'clean', { reportFile, profileDir: cleanProfileDir, env: { DSH_PLUGIN_PROFILE: '0' }, now: () => futureNow }), false)
    requestPluginProfileRefresh('0.3.1', 'clean')
    assert.equal(shouldEnablePluginProfile('0.3.1', 'clean', { reportFile, profileDir: cleanProfileDir, env: {}, now: () => futureNow }), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('P1-1 checkWebPage：bundles: false 仅校验入口页不拉取插件包；bundles: true 使用有限并发 (≤6)', async () => {
  const requested = []
  let activeFetches = 0
  let maxConcurrent = 0
  const bundleCount = 14
  const scripts = Array.from({ length: bundleCount }, (_, i) => `<script src="/plugins/b${i}.js"></script>`).join('')
  const server = createServer((req, res) => {
    requested.push(req.url)
    if (req.url.startsWith('/?token=')) {
      res.writeHead(302, { location: '/', 'set-cookie': 'session=ok; HttpOnly' })
      res.end()
    } else if (req.url === '/') {
      res.end(`<html><body>${scripts}</body></html>`)
    } else if (req.url.startsWith('/plugins/')) {
      activeFetches += 1
      maxConcurrent = Math.max(maxConcurrent, activeFetches)
      setTimeout(() => {
        activeFetches -= 1
        res.end('/* bundle */')
      }, 15)
    } else {
      res.writeHead(404).end()
    }
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  try {
    // 1. 轻量入口探测：不请求任何 /plugins/* bundle
    const light = await checkWebPage(origin, 'tok', { bundles: false })
    assert.equal(light.lightweight, true)
    assert.equal(light.entryOk, true)
    assert.equal(light.total, bundleCount)
    assert.equal(light.ok, bundleCount)
    assert.deepEqual(light.failed, [])
    assert.equal(requested.some((u) => u.startsWith('/plugins/')), false, '轻量探测绝不应请求 bundle 资源')

    // 2. 全量按需探测：有限并发 <= 6
    requested.length = 0
    const full = await checkWebPage(origin, 'tok', { bundles: true, concurrency: 6 })
    assert.equal(full.total, bundleCount)
    assert.equal(full.ok, bundleCount)
    assert.ok(maxConcurrent > 1 && maxConcurrent <= 6, `并发度应在 2..6 之间，实际 ${maxConcurrent}`)
  } finally {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  }
})

test('P1-1 --max-old-space-size 与设置校验：默认不限制、显式设置生效、支持调节与 0 关闭、绝不覆盖用户自定义', () => {
  assert.equal(DEFAULTS.maxOldSpaceSize, 0)
  assert.equal(safeMaxOldSpaceSize(512), 512)
  assert.equal(safeMaxOldSpaceSize(0), 0)
  assert.equal(safeMaxOldSpaceSize(undefined), 0)
  assert.throws(() => safeMaxOldSpaceSize(128), /256 到 32768/)
  assert.equal(safeIdleMinutes(0, 10), 0)
  assert.equal(safeIdleMinutes(15, 10), 15)
  assert.throws(() => safeIdleMinutes(-1, 10), /0（关闭）或 1 到 1440/)

  // 1. 默认不注入 --max-old-space-size（0 = 不限制，避免重插件实例 1GB OOM）
  const defArgs = dshArgs('1.0.0', ['web'], 'web', { env: {}, settings: {} })
  assert.equal(defArgs.some((a) => a.startsWith('--max-old-space-size')), false)
  assert.equal(resolveMaxOldSpaceSize({ env: {}, settings: {} }), 0)
  const zeroArgs = dshArgs('1.0.0', ['web'], 'web', { env: {}, settings: { maxOldSpaceSize: 0 } })
  assert.equal(zeroArgs.some((a) => a.startsWith('--max-old-space-size')), false)

  // 2. 显式设置的值生效，环境变量仍可调低/关闭
  const explicitArgs = dshArgs('1.0.0', ['web'], 'web', { env: {}, settings: { maxOldSpaceSize: 2048 } })
  assert.ok(explicitArgs.includes('--max-old-space-size=2048'))
  const lowArgs = dshArgs('1.0.0', ['web'], 'web', { env: { DSH_MAX_OLD_SPACE_SIZE: '512' }, settings: { maxOldSpaceSize: 2048 } })
  assert.ok(lowArgs.includes('--max-old-space-size=512'))

  const offArgs = dshArgs('1.0.0', ['web'], 'web', { env: { DSH_MAX_OLD_SPACE_SIZE: 'off' }, settings: { maxOldSpaceSize: 2048 } })
  assert.equal(offArgs.some((a) => a.startsWith('--max-old-space-size')), false)

  // 3. 用户已在 NODE_OPTIONS / nodeArgs 中自行指定时不注入重复标志
  assert.equal(resolveMaxOldSpaceSize({ env: { NODE_OPTIONS: '--max-old-space-size=2048' }, settings: { maxOldSpaceSize: 1024 } }), 0)
  assert.equal(resolveMaxOldSpaceSize({ env: {}, nodeArgs: ['--max_old_space_size=4096'], settings: { maxOldSpaceSize: 1024 } }), 0)
  const userArgs = dshArgs('1.0.0', ['web'], 'web', { env: { NODE_OPTIONS: '--max-old-space-size=2048' }, settings: { maxOldSpaceSize: 1024 } })
  assert.equal(userArgs.some((a) => a.startsWith('--max-old-space-size')), false)

  // 4. dshEnv 不覆盖用户自定义 NODE_COMPILE_CACHE，也不直接透传 NODE_COMPILE_CACHE
  const prevCache = process.env.NODE_COMPILE_CACHE
  try {
    process.env.NODE_COMPILE_CACHE = 'C:\\custom-user-compile-cache'
    const env = dshEnv('1.0.0')
    assert.equal(env.NODE_COMPILE_CACHE, 'C:\\custom-user-compile-cache')
    assert.equal(env.DSH_X_COMPILE_CACHE_DIR, undefined)
  } finally {
    if (prevCache === undefined) delete process.env.NODE_COMPILE_CACHE
    else process.env.NODE_COMPILE_CACHE = prevCache
  }
})

test('P1-2 water.js：不可见超时调用 loseContext() 释放 WebGL 与资源，恢复可见时重建并平滑恢复渲染', () => {
  const waterSource = read('src/public/water.js')
  const timers = new Map()
  let nextTimerId = 1
  let rafId = 1
  const rafs = new Map()
  const canvasListeners = new Map()
  const docListeners = new Map()
  let mutator = null
  const classes = new Set()
  const root = {
    dataset: { colorScheme: 'light' },
    classList: {
      contains: (c) => classes.has(c),
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
    },
  }
  const glCalls = { createProgram: 0, deleteProgram: 0, deleteBuffer: 0, loseContext: 0, restoreContext: 0, drawArrays: 0 }
  let contextLost = false

  const canvas = {
    hidden: false,
    width: 0,
    height: 0,
    addEventListener(type, fn) {
      if (!canvasListeners.has(type)) canvasListeners.set(type, [])
      canvasListeners.get(type).push(fn)
    },
    getContext() {
      return {
        VERTEX_SHADER: 1,
        FRAGMENT_SHADER: 2,
        COMPILE_STATUS: 3,
        LINK_STATUS: 4,
        ARRAY_BUFFER: 5,
        STATIC_DRAW: 6,
        FLOAT: 7,
        TRIANGLES: 8,
        isContextLost: () => contextLost,
        createShader: () => ({}),
        shaderSource() {},
        compileShader() {},
        getShaderParameter: () => true,
        deleteShader() {},
        createProgram: () => { glCalls.createProgram += 1; return {} },
        attachShader() {},
        linkProgram() {},
        getProgramParameter: () => true,
        deleteProgram() { glCalls.deleteProgram += 1 },
        useProgram() {},
        createBuffer: () => ({}),
        bindBuffer() {},
        bufferData() {},
        deleteBuffer() { glCalls.deleteBuffer += 1 },
        getAttribLocation: () => 0,
        enableVertexAttribArray() {},
        vertexAttribPointer() {},
        getUniformLocation: () => ({}),
        uniform2f() {},
        uniform1f() {},
        uniform3fv() {},
        viewport() {},
        drawArrays() { glCalls.drawArrays += 1 },
        getExtension(name) {
          if (name !== 'WEBGL_lose_context') return null
          return {
            loseContext() {
              glCalls.loseContext += 1
              contextLost = true
              let defaultPrevented = false
              for (const fn of canvasListeners.get('webglcontextlost') || []) {
                fn({ preventDefault() { defaultPrevented = true } })
              }
              assert.equal(defaultPrevented, true, 'webglcontextlost 必须 preventDefault 以允许后续 restoreContext')
            },
            restoreContext() {
              glCalls.restoreContext += 1
              contextLost = false
              for (const fn of canvasListeners.get('webglcontextrestored') || []) fn({})
            },
          }
        },
      }
    },
  }

  const doc = {
    hidden: false,
    documentElement: root,
    querySelector: () => canvas,
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, [])
      docListeners.get(type).push(fn)
    },
    removeEventListener() {},
  }
  const win = {
    __WATER_IDLE_RELEASE_MS__: 30_000,
    innerWidth: 1000,
    innerHeight: 700,
    document: doc,
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    MutationObserver: class {
      constructor(cb) { mutator = cb }
      observe() {}
      disconnect() {}
    },
    requestAnimationFrame(fn) { const id = rafId++; rafs.set(id, fn); return id },
    cancelAnimationFrame(id) { rafs.delete(id) },
    setTimeout(fn, ms) { const id = nextTimerId++; timers.set(id, { fn, ms }); return id },
    clearTimeout(id) { timers.delete(id) },
    addEventListener() {},
    removeEventListener() {},
    Float32Array,
  }
  win.window = win
  win.globalThis = win
  vm.runInNewContext(waterSource, win)

  assert.equal(glCalls.createProgram, 1)
  assert.equal(rafs.size, 1, '初始可见时运行动画循环')

  // 切入内部实例标签覆盖状态，立即停止 rAF 并挂起 30s 释放定时器
  classes.add('internal-dsh-active')
  mutator()
  assert.equal(rafs.size, 0, '遮挡后立即停止 rAF')
  assert.equal(timers.size, 1)
  assert.equal([...timers.values()][0].ms, 30_000)

  // 超过 30s 触发释放：删除 program/buffer 并调用 loseContext()
  const releaseFn = [...timers.values()][0].fn
  timers.clear()
  releaseFn()
  assert.equal(glCalls.deleteProgram, 1)
  assert.equal(glCalls.deleteBuffer, 1)
  assert.equal(glCalls.loseContext, 1)
  assert.equal(canvas.hidden, true)

  // 恢复可见时调用 restoreContext() 并重建着色器/缓存并重绘
  classes.delete('internal-dsh-active')
  mutator()
  assert.equal(glCalls.restoreContext, 1)
  assert.equal(glCalls.createProgram, 2, '恢复上下文后重建 GL 程序')
  assert.equal(canvas.hidden, false)
  assert.ok(glCalls.drawArrays >= 2, '恢复后立即补绘一帧避免白屏')
  assert.equal(rafs.size, 1, '恢复动画循环')
})

test('P1-2 mainWindow 托盘空闲销毁与配置读取：无活跃内部标签隐藏超时销毁，有活跃标签或无托盘时不销毁，支持重建', () => {
  let clock = 10_000
  let destroyed = 0
  let timerId = 1
  const pendingTimers = new Map()
  let trayReady = true
  let quitting = false
  let mainWin = createMockWindow()
  let tabsObj = { tabs: [] }

  const idle = createMainWindowIdleController({
    getMainWindow: () => mainWin,
    getTabs: () => tabsObj,
    hasTray: () => trayReady,
    isQuitting: () => quitting,
    isQuitConfirmActive: () => false,
    isTabDragActive: () => false,
    getIdleMs: () => 5 * 60_000,
    onDestroyIdle: (w) => { destroyed += 1; w.destroy() },
    setTimeoutImpl: (fn, ms) => { const id = timerId++; pendingTimers.set(id, { fn, ms }); return id },
    clearTimeoutImpl: (id) => { pendingTimers.delete(id) },
    now: () => clock,
  })

  // 1. 有活跃未卸载标签时隐藏到托盘 -> 不安排销毁
  tabsObj = { tabs: [{ discarded: false, view: { webContents: { isDestroyed: () => false } } }] }
  mainWin.visible = false
  assert.equal(idle.onHide(), false)
  assert.equal(pendingTimers.size, 0)

  // 2. 标签全部卸载（discarded: true）或关闭后 -> 安排 5 分钟空闲销毁
  tabsObj = { tabs: [{ discarded: true, view: null }] }
  assert.equal(idle.onTabsChanged(), false)
  assert.equal(pendingTimers.size, 1)
  assert.equal([...pendingTimers.values()][0].ms, 5 * 60_000)

  // 3. 5 分钟后触发销毁释放 Renderer
  clock += 5 * 60_000
  const fire = [...pendingTimers.values()][0].fn
  pendingTimers.clear()
  fire()
  assert.equal(destroyed, 1)
  assert.equal(mainWin.isDestroyed(), true)

  // 4. 重建主窗口并隐藏且无托盘时绝不销毁
  mainWin = createMockWindow()
  trayReady = false
  mainWin.visible = false
  assert.equal(idle.onHide(), false)
  assert.equal(pendingTimers.size, 0)

  // 5. readIdleMemoryConfig 支持 settings.json 与环境变量覆盖
  const dir = mkdtempSync(join(tmpdir(), 'dsh-idle-cfg-'))
  try {
    const file = join(dir, 'settings.json')
    writeFileSync(file, JSON.stringify({ tabDiscardMinutes: 15, mainWindowIdleMinutes: 3, guestIdleMinutes: 0 }))
    const cfg = readIdleMemoryConfig({ prefsFile: file, env: { DSH_WINDOW_DISCARD_MS: '45000' } })
    assert.deepEqual(cfg, {
      tabDiscardMs: 15 * 60_000,
      windowDiscardMs: 45_000,
      mainWindowIdleMs: 3 * 60_000,
      guestIdleMs: 0,
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('P1-2 DesktopBrowserGuests：宿主标签长期不可见时安全 release() Guest 渲染进程，保留 persist: 分区', async () => {
  const raw = read('shell/browser-guests.mjs')
    .replace(/import\s+\{\s*createHash,\s*randomUUID\s*\}\s+from\s+['"]node:crypto['"]/, '')
    .replace(/import\s+\{\s*app,\s*session\s*\}\s+from\s+['"]electron['"]/, '')
    .replace(/export\s+const\s+BROWSER_IPC/, 'const BROWSER_IPC')
    .replace(/export\s+class\s+DesktopBrowserGuests/, 'class DesktopBrowserGuests')
    + '\nglobalThis.DesktopBrowserGuests = DesktopBrowserGuests\n'

  const sandbox = {
    createHash,
    randomUUID,
    URL,
    console,
    app: { isPackaged: true },
    session: {
      fromPartition() {
        return {
          setCertificateVerifyProc() {},
          setPermissionRequestHandler() {},
          setPermissionCheckHandler() {},
          setDevicePermissionHandler() {},
          setDisplayMediaRequestHandler() {},
          on() {},
          webRequest: { onBeforeRequest() {} },
        }
      },
    },
  }
  vm.runInNewContext(raw, sandbox)
  const DesktopBrowserGuests = sandbox.DesktopBrowserGuests

  let clock = 100_000
  let ownerVisible = true
  const guests = new DesktopBrowserGuests(() => ['http://127.0.0.1:9000'], {
    now: () => clock,
    isOwnerVisible: () => ownerVisible,
    guestIdleMs: 5 * 60_000,
  })
  const owner = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    getURL: () => 'http://127.0.0.1:9000/',
  })
  guests.bind(owner)

  const { lease, partition } = guests.acquire(owner, 'ws-persist-test')
  assert.ok(partition.startsWith('persist:dsh-sidebar-browser-'))
  owner.emit('will-attach-webview', { preventDefault() {} }, {}, { src: `about:blank#${lease}`, partition })
  const closeCalls = []
  const guest = Object.assign(new EventEmitter(), {
    url: `about:blank#${lease}`,
    destroyed: false,
    getURL() { return this.url },
    isDestroyed() { return this.destroyed },
    isCurrentlyAudible() { return false },
    setWindowOpenHandler() {},
    close(opts) { closeCalls.push(opts); this.destroyed = true; this.emit('destroyed') },
  })
  owner.emit('did-attach-webview', {}, guest)
  guest.emit('dom-ready')
  assert.equal(guests.leases.size, 1)

  // 可见时巡检不释放
  clock += 10 * 60_000
  assert.equal((await guests.sweepIdleGuests()).length, 0)
  assert.equal(guests.leases.size, 1)

  // 切入后台不可见并超过 5 分钟 -> 释放 guest 渲染进程，但保留 partitions 映射与 persist: 存储
  ownerVisible = false
  await guests.sweepIdleGuests()
  assert.equal(guests.leases.size, 1, '刚切入后台开始计时，未超时不释放')
  clock += 5 * 60_000 + 1
  const released = await guests.sweepIdleGuests()
  assert.equal(released.length, 1)
  assert.equal(released[0].partition, partition)
  assert.equal(guests.leases.size, 0)
  assert.equal(closeCalls.length, 1)
  assert.equal(closeCalls[0].waitForBeforeUnload, false)
  assert.equal(guests.partitions.get('ws-persist-test'), partition, 'persist 分区映射保留不删')
})
