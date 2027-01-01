/**
 * 外壳模块化单元测试：覆盖 shell/tray.mjs、shell/auto-update.mjs、
 * shell/permissions.mjs、shell/updater.mjs，以及外壳/核心分层隔离守卫。
 */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

import { createAutoUpdateController } from '../shell/auto-update.mjs'
import {
  browserPartitionNames,
  clearBrowserData,
  createDesktopBridge,
  installBrowserGuestIpc,
  installDownloadHandler,
  installPermissionHandlers,
} from '../shell/permissions.mjs'
import { buildAppMenu, createTrayController } from '../shell/tray.mjs'
import { createWindowIpc, shortcutAction, toggleMaximize } from '../shell/window-ipc.mjs'

const read = (path) => readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url)), 'utf8')

/* ------------------------------------------------------------------ */
/* 分层隔离                                                            */
/* ------------------------------------------------------------------ */

test('新增外壳模块不顶层 import electron 或反向 import 核心 src/', () => {
  for (const file of ['shell/tray.mjs', 'shell/auto-update.mjs', 'shell/permissions.mjs', 'shell/window-ipc.mjs']) {
    const code = read(file).replace(/\/\*[\s\S]*?\*\//g, '')
    assert.doesNotMatch(code, /from ['"]\.\.\//, `${file} 不能反向 import 核心目录`)
    assert.doesNotMatch(code, /from ['"]electron['"]/, `${file} 不应顶层 import electron，以便纯 Node 单测`)
  }
})

/* ------------------------------------------------------------------ */
/* shell/tray.mjs                                                     */
/* ------------------------------------------------------------------ */

test('shell/tray.mjs：菜单状态同步、去重重绘、轮询清理与动作派发', async () => {
  // 1. buildAppMenu
  const menuActions = []
  const fakeWindow = { id: 'win-1' }
  const host = {
    window: fakeWindow,
    selected: 'tab-1',
    detacher: {
      canCreateWindow: (id) => id === 'tab-1',
      detach: (payload) => menuActions.push(['detach', payload]),
    },
  }
  const appMenu = buildAppMenu({
    Menu: { buildFromTemplate: (tpl) => tpl },
    quit: () => menuActions.push(['quit']),
    tabHosts: () => [host],
    closeWindow: (w) => menuActions.push(['close', w]),
  })
  appMenu[0].submenu.find((item) => item.accelerator === 'Command+Q').click()
  appMenu[2].submenu.find((item) => item.id === 'detach-tab').click(null, fakeWindow)
  appMenu[2].submenu.find((item) => item.accelerator === 'Command+W').click(null, fakeWindow)
  assert.deepEqual(menuActions, [
    ['quit'],
    ['detach', { id: 'tab-1' }],
    ['close', fakeWindow],
  ])

  // 2. Tray 构造失败时不崩溃，hasTray() 返回 false
  const logs = []
  const brokenTray = createTrayController({
    Tray: class { constructor() { throw new Error('no appindicator') } },
    Menu: { buildFromTemplate: (tpl) => tpl },
    trayImage: () => 'img',
    getState: () => ({ lang: 'zh', launches: [] }),
    getServer: () => null,
    getManagerUrl: () => 'http://127.0.0.1:3780/',
    isQuitting: () => false,
    refreshPrefs: () => {},
    applyState: () => {},
    showManager: () => {},
    getMainWindow: () => null,
    quit: () => {},
    log: (msg) => logs.push(msg),
  })
  assert.equal(brokenTray.createTray(), null)
  assert.equal(brokenTray.hasTray(), false)
  assert.match(logs[0], /系统托盘不可用/)

  // 3. 完整托盘：去重、状态变化重绘、pollTray 定时器控制与 stop()、trayAction 失败回显
  const trayMenus = []
  const tooltips = []
  const trayEvents = new Map()
  class FakeTray {
    setToolTip(tip) { tooltips.push(tip) }
    on(event, fn) { trayEvents.set(event, fn) }
    setContextMenu(menu) { trayMenus.push(menu) }
  }
  let state = {
    lang: 'zh',
    launches: [{ id: 'l1', name: 'DSH', version: '0.2.0', profile: 'web', status: 'stopped', running: false }],
  }
  let showManagerCalls = 0
  let quitCalls = 0
  let refreshCalls = 0
  const appliedStates = []
  const scheduled = []
  const cleared = []
  let nextTimerId = 1
  const executedScripts = []
  const fetchCalls = []
  let serverObj = {
    trayStateText: () => `lang=en\nlaunches=${JSON.stringify(state.launches)}\ninstances=[]`,
  }

  const controller = createTrayController({
    Tray: FakeTray,
    Menu: { buildFromTemplate: (tpl) => tpl },
    isWindows: true,
    trayImage: () => 'icon',
    getState: () => state,
    getServer: () => serverObj,
    getManagerUrl: () => 'http://127.0.0.1:3780/',
    isQuitting: () => false,
    refreshPrefs: () => { refreshCalls += 1 },
    applyState: (next) => {
      state = next
      appliedStates.push(next)
      controller.syncTrayMenu()
    },
    showManager: () => { showManagerCalls += 1 },
    getMainWindow: () => ({
      isDestroyed: () => false,
      webContents: { executeJavaScript: async (code) => { executedScripts.push(code) } },
    }),
    quit: () => { quitCalls += 1 },
    fetchImpl: async (url, init) => {
      fetchCalls.push({ url, init })
      if (url.endsWith('api/tray')) {
        return new Response('lang=zh\nlaunches=[]\ninstances=[]', { status: 200 })
      }
      if (JSON.parse(init.body).action === 'fail') {
        return new Response(JSON.stringify({ error: '启动被拒绝' }), { status: 500 })
      }
      return new Response('{}', { status: 200 })
    },
    setTimeoutImpl: (fn, ms) => {
      const id = nextTimerId++
      scheduled.push({ id, fn, ms })
      return id
    },
    clearTimeoutImpl: (id) => { cleared.push(id) },
    pollMs: 1500,
  })

  controller.createTray()
  assert.equal(controller.hasTray(), true)
  assert.equal(trayMenus.length, 1)
  // 相同状态不重复重建菜单
  controller.syncTrayMenu()
  assert.equal(trayMenus.length, 1)

  // 点击 Windows 托盘唤出管理页
  trayEvents.get('click')()
  assert.equal(showManagerCalls, 1)

  // 点击菜单中「退出」
  trayMenus[0].find((item) => item.label === '退出').click()
  assert.equal(quitCalls, 1)
  assert.equal(tooltips.at(-1), 'DSH-X')

  // 状态切到英文 -> 菜单更新
  state = { ...state, lang: 'en' }
  controller.syncTrayMenu()
  assert.equal(trayMenus.length, 2)
  assert.ok(trayMenus[1].some((item) => item.label === 'Quit'))

  // startPolling 读 server.trayStateText 并预约下一轮；stop() 清除定时器并阻止再次预约
  await controller.startPolling()
  assert.equal(refreshCalls, 1)
  assert.equal(appliedStates.length, 1)
  assert.equal(appliedStates[0].lang, 'en')
  assert.equal(scheduled.length, 1)
  assert.equal(scheduled[0].ms, 1500)

  // 旧核心无 trayStateText 时退回 HTTP /api/tray
  serverObj = {}
  await scheduled[0].fn()
  assert.ok(fetchCalls.some((item) => item.url === 'http://127.0.0.1:3780/api/tray'))
  assert.equal(scheduled.length, 2)

  // stop() 清理当前挂起的 poll 定时器，且之后 pollTray 不会再排新定时器
  controller.stop()
  assert.deepEqual(cleared, [scheduled[1].id])
  await controller.pollTray()
  assert.equal(scheduled.length, 2)

  // trayAction 成功时不弹错；失败时唤出管理页并调用页面 notify
  await controller.trayAction({ action: 'start', id: 'l1' })
  assert.equal(executedScripts.length, 0)
  await controller.trayAction({ action: 'fail', id: 'l1' })
  assert.equal(showManagerCalls, 2)
  assert.equal(executedScripts.length, 1)
  assert.match(executedScripts[0], /启动被拒绝/)
})

/* ------------------------------------------------------------------ */
/* shell/auto-update.mjs                                              */
/* ------------------------------------------------------------------ */

test('shell/auto-update.mjs：遵循开关、防并发、同版只提醒一次、不自动应用且 stop() 清定时器', async () => {
  let prefs = { autoUpdate: false }
  let state = { lang: 'zh' }
  let quitting = false
  let clock = 100_000
  const notifications = []
  const requests = []
  let shellDownloads = 0
  let releaseDownload = null
  const timers = { timeouts: [], intervals: [], clearedTimeouts: [], clearedIntervals: [] }
  let nextId = 1

  const updater = {
    download: () => new Promise((resolve) => {
      shellDownloads += 1
      releaseDownload = resolve
    }),
  }

  let selfResponse = { app: { available: true, latest: '1.2.3' }, appStaged: '' }
  let releaseCoreDownload = null

  const controller = createAutoUpdateController({
    getPrefs: () => prefs,
    getState: () => state,
    getServer: () => ({}),
    getUpdater: () => updater,
    getManagerUrl: () => 'http://127.0.0.1:3780/',
    isQuitting: () => quitting,
    notifyUser: (title, body) => notifications.push({ title, body }),
    fetchImpl: async (url, init) => {
      requests.push({ url, method: init?.method || 'GET' })
      if (url.endsWith('api/self')) {
        return new Response(JSON.stringify(selfResponse), { status: 200 })
      }
      if (url.endsWith('api/self/app-download')) {
        await new Promise((resolve) => { releaseCoreDownload = resolve })
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      return new Response('{}', { status: 404 })
    },
    setTimeoutImpl: (fn, ms) => {
      const id = nextId++
      timers.timeouts.push({ id, fn, ms })
      return id
    },
    clearTimeoutImpl: (id) => timers.clearedTimeouts.push(id),
    setIntervalImpl: (fn, ms) => {
      const id = nextId++
      timers.intervals.push({ id, fn, ms })
      return id
    },
    clearIntervalImpl: (id) => timers.clearedIntervals.push(id),
    now: () => clock,
    log: () => {},
  })

  // autoUpdate 关闭时核心与外壳均不下载
  await controller.tick()
  controller.handleShellUpdateSnapshot({ status: 'available', latest: '2.0.0' })
  assert.equal(requests.length, 0)
  assert.equal(shellDownloads, 0)

  // 打开开关：并发 tick 只发起一次下载，绝不调 app-apply
  prefs.autoUpdate = true
  const firstTick = controller.tick()
  await new Promise((resolve) => setTimeout(resolve, 10))
  // 在途期间再次 tick 直接跳过
  clock += 70_000
  await controller.tick()
  assert.equal(requests.filter((r) => r.url.endsWith('api/self/app-download')).length, 1)
  releaseCoreDownload()
  await firstTick

  assert.equal(requests.some((r) => r.url.includes('app-apply')), false, '自动更新绝不自动应用')
  assert.equal(notifications.length, 1)
  assert.match(notifications[0].body, /1\.2\.3/)

  // 同一版本再次下载完成（或已 staged）不再重复提醒
  selfResponse = { appStaged: '1.2.3' }
  clock += 70_000
  await controller.tick()
  assert.equal(notifications.length, 1)

  // 外壳下载并发保护与 ready 去重提醒
  controller.handleShellUpdateSnapshot({ status: 'available', latest: '2.0.0' })
  controller.handleShellUpdateSnapshot({ status: 'available', latest: '2.0.0' })
  assert.equal(shellDownloads, 1, '外壳下载在途时不重复触发')
  releaseDownload()
  await new Promise((resolve) => setTimeout(resolve, 10))

  controller.handleShellUpdateSnapshot({ status: 'ready', latest: '2.0.0' })
  controller.handleShellUpdateSnapshot({ status: 'ready', latest: '2.0.0' })
  assert.equal(notifications.length, 2)
  assert.match(notifications[1].body, /2\.0\.0/)

  // start() 挂起延时与周期定时器，stop() 全部清理且幂等
  controller.start()
  assert.equal(timers.timeouts.length, 1)
  assert.equal(timers.intervals.length, 1)
  controller.stop()
  assert.deepEqual(timers.clearedTimeouts, [timers.timeouts[0].id])
  assert.deepEqual(timers.clearedIntervals, [timers.intervals[0].id])
  controller.stop()
  assert.equal(timers.clearedTimeouts.length, 1)
  assert.equal(timers.clearedIntervals.length, 1)

  // 停止后不再发起新检查
  clock += 120_000
  const countBefore = requests.length
  await controller.tick()
  assert.equal(requests.length, countBefore)
})

test('shell/auto-update.mjs：外壳检查中或有外壳更新时不下载/不提示核心更新，外壳最新时正常下载核心更新', async () => {
  let shellStatus = 'checking'
  let selfResponse = { app: { available: true, latest: '1.2.4' }, appStaged: '', shell: { status: 'idle' } }
  let clock = 200_000
  const requests = []
  const notifications = []

  const controller = createAutoUpdateController({
    getPrefs: () => ({ autoUpdate: true }),
    getState: () => ({ lang: 'zh' }),
    getServer: () => ({}),
    getUpdater: () => ({ state: () => ({ status: shellStatus, latest: shellStatus === 'available' ? '2.0.0' : '' }), download: async () => {} }),
    getManagerUrl: () => 'http://127.0.0.1:3780/',
    isQuitting: () => false,
    notifyUser: (title, body) => notifications.push({ title, body }),
    fetchImpl: async (url, init) => {
      requests.push({ url, method: init?.method || 'GET' })
      if (url.endsWith('api/self')) return new Response(JSON.stringify(selfResponse), { status: 200 })
      if (url.endsWith('api/self/app-download')) return new Response(JSON.stringify({ ok: true }), { status: 200 })
      return new Response('{}', { status: 404 })
    },
    now: () => clock,
    log: () => {},
  })

  // 外壳仍在检查中：先让路，不发 /api/self 也不下载核心
  await controller.tick()
  assert.equal(requests.length, 0)

  // 外壳已有可用/下载中/已就绪更新：安装包自带核心，跳过核心 npm 下载
  for (const status of ['available', 'downloading', 'ready']) {
    shellStatus = status
    clock += 70_000
    await controller.tick()
  }
  assert.equal(requests.length, 0)
  assert.equal(notifications.length, 0)

  // macOS / deb 手动外壳更新（updater 为 disabled，/api/self 报 shell.status='manual'）：同样不下载核心
  shellStatus = 'disabled'
  selfResponse = { app: { available: true, latest: '1.2.4' }, appStaged: '', shell: { status: 'manual', latest: '2.0.0' } }
  clock += 70_000
  await controller.tick()
  assert.equal(requests.filter((r) => r.url.endsWith('api/self/app-download')).length, 0)
  assert.equal(notifications.length, 0)

  // 外壳已是最新（current）且仅核心有更新：正常下载核心并提醒一次
  shellStatus = 'current'
  selfResponse = { app: { available: true, latest: '1.2.4' }, appStaged: '', shell: { status: 'current' } }
  clock += 70_000
  await controller.tick()
  assert.equal(requests.filter((r) => r.url.endsWith('api/self/app-download')).length, 1)
  assert.equal(notifications.length, 1)
  assert.match(notifications[0].body, /1\.2\.4/)
})

test('shell/auto-update.mjs：常驻托盘超过复查周期先复查外壳，发现新外壳时不下载核心', async () => {
  let shellState = { status: 'current', latest: '', checkedAt: 100_000 }
  let shellChecks = 0
  let selfResponse = { app: { available: true, latest: '0.2.1-rc.8' }, appStaged: '', shell: { status: 'current' } }
  let clock = 100_000 + 60_000
  const requests = []
  const notifications = []

  const controller = createAutoUpdateController({
    getPrefs: () => ({ autoUpdate: true }),
    getState: () => ({ lang: 'zh' }),
    getServer: () => ({}),
    getUpdater: () => ({
      state: () => shellState,
      check: async () => {
        shellChecks += 1
        shellState = { status: 'available', latest: '0.2.1-rc.8', checkedAt: clock }
        return shellState
      },
      download: async () => {},
    }),
    getManagerUrl: () => 'http://127.0.0.1:3780/',
    isQuitting: () => false,
    notifyUser: (title, body) => notifications.push({ title, body }),
    fetchImpl: async (url, init) => {
      requests.push({ url, method: init?.method || 'GET' })
      if (url.endsWith('api/self')) return new Response(JSON.stringify(selfResponse), { status: 200 })
      if (url.endsWith('api/self/app-download')) return new Response(JSON.stringify({ ok: true }), { status: 200 })
      return new Response('{}', { status: 404 })
    },
    shellRecheckIntervalMs: 30 * 60 * 1000,
    now: () => clock,
    log: () => {},
  })

  // 未到复查周期，且返回 app.reason='shell-checking' 时不下载核心、也不因残留 appStaged 提醒
  selfResponse = { app: { available: false, reason: 'shell-checking' }, appStaged: '0.2.1-rc.8', shell: { status: 'checking' } }
  await controller.tick()
  assert.equal(shellChecks, 0)
  assert.equal(requests.filter((r) => r.url.endsWith('api/self/app-download')).length, 0)
  assert.equal(notifications.length, 0)

  // 托盘常驻满 30 分钟后：先触发 updater.check()，查出新外壳后直接让路，绝不抢下核心
  clock += 31 * 60 * 1000
  selfResponse = { app: { available: true, latest: '0.2.1-rc.8' }, appStaged: '', shell: { status: 'current' } }
  const reqBefore = requests.length
  await controller.tick()
  assert.equal(shellChecks, 1, '满 30 分钟后必须先复查外壳')
  assert.equal(requests.length, reqBefore, '复查出新外壳后不再请求 /api/self 或下载核心')
  assert.equal(notifications.length, 0)
})

/* ------------------------------------------------------------------ */
/* shell/permissions.mjs                                              */
/* ------------------------------------------------------------------ */

test('shell/permissions.mjs：权限门控、下载通知、浏览器 IPC 与分区清理', async () => {
  let permissionHandler = null
  const downloadListeners = new Map()
  const dialogCalls = []
  let dialogResponse = { response: 0 }
  let prefs = { taskNotifications: true, notificationSound: true }
  let state = { lang: 'zh' }
  const executed = []
  const fakeMainWindow = {
    isDestroyed: () => false,
    isVisible: () => true,
    webContents: { executeJavaScript: async (code) => executed.push(code) },
  }

  const fakeSession = {
    defaultSession: {
      setPermissionRequestHandler: (fn) => { permissionHandler = fn },
      on: (event, fn) => { downloadListeners.set(event, fn) },
    },
    partitions: new Map(),
    fromPartition(name) {
      if (!this.partitions.has(name)) {
        const calls = []
        this.partitions.set(name, {
          calls,
          clearStorageData: async (opts) => calls.push(['clearStorageData', opts || null]),
          clearAuthCache: async () => calls.push(['clearAuthCache']),
          clearCache: async () => calls.push(['clearCache']),
        })
      }
      return this.partitions.get(name)
    },
  }

  installPermissionHandlers({
    session: fakeSession,
    BrowserWindow: { fromWebContents: () => null },
    dialog: {
      showMessageBox: async (owner, opts) => {
        dialogCalls.push({ owner, opts })
        return dialogResponse
      },
    },
    getPrefs: () => prefs,
    getState: () => state,
    getMainWindow: () => fakeMainWindow,
  })

  const ask = (permission, url, mediaTypes = []) => new Promise((resolve) => {
    permissionHandler({ getURL: () => url }, permission, resolve, { requestingUrl: url, mediaTypes })
  })

  // 非回环一律拒绝（含剪贴板、通知、媒体）
  assert.equal(await ask('clipboard-sanitized-write', 'https://example.com/'), false)
  assert.equal(await ask('notifications', 'https://example.com/'), false)
  assert.equal(await ask('media', 'https://example.com/', ['audio']), false)
  assert.equal(dialogCalls.length, 0, '非回环媒体请求不能弹确认框')

  // 回环白名单：剪贴板放行、未知权限拒绝、通知跟随开关
  assert.equal(await ask('clipboard-sanitized-write', 'http://127.0.0.1:3780/'), true)
  assert.equal(await ask('geolocation', 'http://127.0.0.1:3780/'), false)
  assert.equal(await ask('notifications', 'http://localhost:3780/'), true)
  prefs.taskNotifications = false
  assert.equal(await ask('notifications', 'http://localhost:3780/'), false)

  // 回环媒体弹窗：允许(0) / 拒绝(1)
  dialogResponse = { response: 0 }
  assert.equal(await ask('media', 'http://127.0.0.1:9716/', ['audio']), true)
  assert.match(dialogCalls.at(-1).opts.message, /麦克风/)
  state.lang = 'en'
  dialogResponse = { response: 1 }
  assert.equal(await ask('media', 'http://127.0.0.1:9716/', ['video']), false)
  assert.match(dialogCalls.at(-1).opts.message, /camera/)

  // 下载接管：设建议路径并在完成时通知管理页、取消时不通知
  installDownloadHandler({
    session: fakeSession,
    app: { getPath: (name) => (name === 'downloads' ? '/tmp/downloads' : '/tmp/userData') },
    getState: () => ({ lang: 'zh' }),
    getMainWindow: () => fakeMainWindow,
  })
  const makeDownloadItem = (filename, savePath) => {
    const item = new EventEmitter()
    item.dialogOpts = null
    item.getFilename = () => filename
    item.setSaveDialogOptions = (opts) => { item.dialogOpts = opts }
    item.getSavePath = () => savePath
    return item
  }
  const okItem = makeDownloadItem('logs.txt', '/tmp/downloads/logs.txt')
  downloadListeners.get('will-download')({}, okItem)
  assert.equal(okItem.dialogOpts.defaultPath, join('/tmp/downloads', 'logs.txt'))
  okItem.emit('done', {}, 'completed')
  assert.equal(executed.length, 1)
  assert.match(executed[0], /已保存到/)

  const cancelItem = makeDownloadItem('x.txt', '')
  downloadListeners.get('will-download')({}, cancelItem)
  cancelItem.emit('done', {}, 'cancelled')
  assert.equal(executed.length, 1, '取消下载不应弹提示')

  // 浏览器 guest IPC：拒绝未知 owner，放行已登记 owner
  const ipcHandlers = new Map()
  const owner = { id: 'tab-owner' }
  const browserGuests = {
    partitions: new Map([['ws1', 'persist:dsh-sidebar-browser-mem1']]),
    acquire: (_sender, ws) => ({ lease: 'l1', partition: `persist:${ws}` }),
    release: (_sender, lease) => ({ released: lease }),
  }
  installBrowserGuestIpc({
    ipcMain: { handle: (ch, fn) => ipcHandlers.set(ch, fn) },
    browserGuests,
    browserGuestOwners: new Set([owner]),
    browserIpc: { acquire: 'acq', release: 'rel' },
  })
  assert.throws(() => ipcHandlers.get('acq')({ sender: {} }, 'ws'), /unknown owner/)
  assert.deepEqual(ipcHandlers.get('acq')({ sender: owner }, 'ws'), { lease: 'l1', partition: 'persist:ws' })
  assert.deepEqual(ipcHandlers.get('rel')({ sender: owner }, 'l1'), { released: 'l1' })

  // 分区扫描与清理：合并内存与磁盘分区，cache 保留 Cookie，all 全清
  const fakeReaddir = () => [
    { name: 'dsh-sidebar-browser-mem1', isDirectory: () => true },
    { name: 'dsh-sidebar-browser-disk2', isDirectory: () => true },
    { name: 'other-partition', isDirectory: () => true },
    { name: 'dsh-sidebar-browser-file', isDirectory: () => false },
  ]
  const fakeApp = { getPath: () => '/tmp/userData' }
  assert.deepEqual(
    browserPartitionNames({ browserGuests, app: fakeApp, readdirSyncImpl: fakeReaddir }).sort(),
    ['dsh-sidebar-browser-disk2', 'dsh-sidebar-browser-mem1'],
  )

  const cacheResult = await clearBrowserData('cache', { session: fakeSession, browserGuests, app: fakeApp, readdirSyncImpl: fakeReaddir })
  assert.deepEqual(cacheResult, { partitions: 2 })
  for (const name of ['persist:dsh-sidebar-browser-mem1', 'persist:dsh-sidebar-browser-disk2']) {
    assert.deepEqual(fakeSession.partitions.get(name).calls, [
      ['clearStorageData', { storages: ['cachestorage', 'serviceworkers'] }],
      ['clearCache'],
    ])
  }

  fakeSession.partitions.clear()
  const allResult = await clearBrowserData('all', { session: fakeSession, browserGuests, app: fakeApp, readdirSyncImpl: fakeReaddir })
  assert.deepEqual(allResult, { partitions: 2 })
  for (const name of ['persist:dsh-sidebar-browser-mem1', 'persist:dsh-sidebar-browser-disk2']) {
    assert.deepEqual(fakeSession.partitions.get(name).calls, [
      ['clearStorageData', null],
      ['clearAuthCache'],
      ['clearCache'],
    ])
  }

  // createDesktopBridge：通知节流、任务通知开关隔离与对话框父窗口策略
  const shownNotifications = []
  let nowValue = 1000
  const openedLinks = []
  let managerShown = 0
  class FakeNotification extends EventEmitter {
    static isSupported() { return true }
    constructor(opts) {
      super()
      this.opts = opts
    }
    show() { shownNotifications.push(this) }
  }
  const bridge = createDesktopBridge({
    Notification: FakeNotification,
    dialog: {
      showOpenDialog: async (...args) => ({ canceled: false, filePaths: [args.length === 2 ? 'with-owner' : 'no-owner'] }),
      showSaveDialog: async () => ({ canceled: true, filePath: '' }),
      showMessageBox: async () => ({ response: 0 }),
    },
    getPrefs: () => ({ taskNotifications: false, notificationSound: false }),
    getState: () => ({ lang: 'zh' }),
    getMainWindow: () => fakeMainWindow,
    showManager: () => { managerShown += 1 },
    openLink: (url) => openedLinks.push(url),
    now: () => nowValue,
  })

  // 任务通知关闭时，外壳自己的 notifyUser 被拦，但插件 desktopNotify 不受其控制且强制静音
  bridge.notifyUser('t', 'b')
  assert.equal(shownNotifications.length, 0)
  assert.deepEqual(bridge.desktopNotify({ title: 'P', body: 'hi', silent: false, url: 'http://127.0.0.1:9716/' }), { shown: true })
  assert.equal(shownNotifications.length, 1)
  assert.equal(shownNotifications[0].opts.silent, true, '用户关掉提示音时插件不能打开')
  shownNotifications[0].emit('click')
  assert.deepEqual(openedLinks, ['http://127.0.0.1:9716/'])

  // 500ms 内重复插件通知被节流，超过后放行
  nowValue = 1200
  assert.deepEqual(bridge.desktopNotify({ title: 'P2', body: 'dup' }), { shown: false, reason: 'throttled' })
  nowValue = 1600
  assert.deepEqual(bridge.desktopNotify({ title: 'P3', body: 'ok', url: 'javascript:alert(1)' }), { shown: true })
  shownNotifications[1].emit('click')
  assert.equal(managerShown, 1, '非法点击地址退回打开管理页')

  // 对话框：可见主窗作为父窗传入，无效类型抛错
  const openRes = await bridge.desktopDialog({ kind: 'open', options: { title: '选文件' } })
  assert.deepEqual(openRes, { canceled: false, paths: ['with-owner'] })
  await assert.rejects(() => bridge.desktopDialog({ kind: 'invalid', options: {} }), /不认识/)
})

/* ------------------------------------------------------------------ */
/* shell/updater.mjs                                                  */
/* ------------------------------------------------------------------ */

function loadUpdaterInSandbox({ platform = 'win32', arch = 'x64', env = {}, isPackaged = true, appVersion = '1.0.0', execPath = '' } = {}) {
  const raw = read('shell/updater.mjs')
  const transformed = raw
    .replace(/import\s+\{[^}]*\}\s+from\s+['"]electron['"]/, '')
    .replace(/import\s+electronUpdater\s+from\s+['"]electron-updater['"]/, '')
    .replace(/export\s+function\s+createUpdater/, 'function createUpdater')
    + '\nglobalThis.createUpdater = createUpdater\n'

  const autoUpdater = new EventEmitter()
  autoUpdater.autoDownload = true
  autoUpdater.autoInstallOnAppQuit = false
  autoUpdater.allowPrerelease = false
  autoUpdater.feedCalls = []
  autoUpdater.checkCalls = 0
  autoUpdater.downloadCalls = 0
  autoUpdater.quitAndInstallCalls = []
  autoUpdater.setFeedURL = (cfg) => { autoUpdater.feedCalls.push(cfg) }
  autoUpdater.checkForUpdates = async () => { autoUpdater.checkCalls += 1 }
  autoUpdater.downloadUpdate = async () => { autoUpdater.downloadCalls += 1 }
  autoUpdater.quitAndInstall = (silent, forceRunAfter) => { autoUpdater.quitAndInstallCalls.push([silent, forceRunAfter]) }

  const sandbox = {
    process: { platform, arch, env: { ...env }, execPath },
    app: { isPackaged, getVersion: () => appVersion },
    electronUpdater: { autoUpdater },
    setTimeout,
    clearTimeout,
  }
  vm.runInNewContext(transformed, sandbox, { filename: 'shell/updater.mjs' })
  return { createUpdater: sandbox.createUpdater, autoUpdater }
}

test('shell/updater.mjs：不支持的平台与未打包态禁用更新，受支持平台按通道初始化', async () => {
  // macOS 无 DSH_UPDATE_FEED -> disabled
  const mac = loadUpdaterInSandbox({ platform: 'darwin', isPackaged: true })
  const macUpdater = mac.createUpdater({ version: '1.0.0' })
  assert.equal(macUpdater.state().status, 'disabled')
  await macUpdater.check()
  await macUpdater.download()
  assert.equal(await macUpdater.install(), false)
  assert.equal(mac.autoUpdater.checkCalls, 0)
  assert.equal(mac.autoUpdater.downloadCalls, 0)

  // Linux 非 AppImage（deb 等）无 DSH_UPDATE_FEED -> disabled
  const deb = loadUpdaterInSandbox({ platform: 'linux', env: {}, isPackaged: true })
  assert.equal(deb.createUpdater({ version: '1.0.0' }).state().status, 'disabled')

  // Windows 未打包且无 DSH_UPDATE_FEED -> disabled
  const devWin = loadUpdaterInSandbox({ platform: 'win32', isPackaged: false })
  assert.equal(devWin.createUpdater({ version: '1.0.0' }).state().status, 'disabled')

  // Linux AppImage 已打包 -> enabled，且预发布版打开 allowPrerelease
  const appImage = loadUpdaterInSandbox({ platform: 'linux', env: { APPIMAGE: '/opt/DSH-X.AppImage' }, isPackaged: true })
  const rcUpdater = appImage.createUpdater({ version: '1.2.0-rc.1' })
  assert.equal(rcUpdater.state().status, 'idle')
  assert.equal(appImage.autoUpdater.autoDownload, false)
  assert.equal(appImage.autoUpdater.autoInstallOnAppQuit, false, '自动更新只下载，退出时不静默安装')
  assert.equal(appImage.autoUpdater.allowPrerelease, true)

  // DSH_UPDATE_FEED 允许在任意平台演练并配置 generic feed
  const feed = loadUpdaterInSandbox({ platform: 'darwin', env: { DSH_UPDATE_FEED: 'https://feed.example.test' }, isPackaged: false })
  const feedUpdater = feed.createUpdater({ version: '1.2.0' })
  assert.equal(feedUpdater.state().status, 'idle')
  assert.equal(feed.autoUpdater.allowPrerelease, false)
  assert.deepEqual(
    feed.autoUpdater.feedCalls.map((item) => ({ ...item })),
    [{ provider: 'generic', url: 'https://feed.example.test' }],
  )
})

test('shell/updater.mjs：Windows 打包态锁定当前安装目录，避免静默更新装回默认 C 盘目录打架', async () => {
  // 自定义盘符目录（含普通路径与带空格路径）必须透传给 autoUpdater.installDirectory
  const dDrive = loadUpdaterInSandbox({
    platform: 'win32',
    isPackaged: true,
    execPath: 'D:\\Apps\\DSH-X\\DSH.exe',
  })
  dDrive.createUpdater({ version: '0.4.0' })
  assert.equal(dDrive.autoUpdater.installDirectory, 'D:\\Apps\\DSH-X')

  const spaced = loadUpdaterInSandbox({
    platform: 'win32',
    isPackaged: true,
    execPath: 'D:\\Program Files\\DSH-X\\DSH.exe',
  })
  spaced.createUpdater({ version: '0.4.0' })
  assert.equal(spaced.autoUpdater.installDirectory, 'D:\\Program Files\\DSH-X')

  // 盘符根目录保护：避免把 D: 当安装目录传给 NSIS
  const driveRoot = loadUpdaterInSandbox({
    platform: 'win32',
    isPackaged: true,
    execPath: 'D:\\DSH.exe',
  })
  driveRoot.createUpdater({ version: '0.4.0' })
  assert.equal(driveRoot.autoUpdater.installDirectory, undefined)

  // 开发态（未打包 + DSH_UPDATE_FEED）与非 Windows 平台不设置 installDirectory
  const devFeed = loadUpdaterInSandbox({
    platform: 'win32',
    isPackaged: false,
    env: { DSH_UPDATE_FEED: 'https://feed.example.test' },
    execPath: 'C:\\repo\\node_modules\\electron\\dist\\electron.exe',
  })
  devFeed.createUpdater({ version: '0.4.0' })
  assert.equal(devFeed.autoUpdater.installDirectory, undefined)

  const linux = loadUpdaterInSandbox({
    platform: 'linux',
    isPackaged: true,
    env: { APPIMAGE: '/opt/DSH-X.AppImage' },
    execPath: '/tmp/.mount_DSH/dsh',
  })
  linux.createUpdater({ version: '0.4.0' })
  assert.equal(linux.autoUpdater.installDirectory, undefined)

  // NSIS 配置挂接 customInit 清理带空格 /D=... 参数可能残留的尾部双引号
  const { default: builderCfg } = await import('../electron-builder.config.mjs')
  assert.equal(builderCfg.nsis.include, join('scripts', 'nsis-installer.nsh'))
  const nsh = read('scripts/nsis-installer.nsh')
  assert.match(nsh, /!macro customInit/)
  assert.match(nsh, /StrCpy \$INSTDIR \$INSTDIR -1/)
})

test('shell/updater.mjs：预发布外壳跳过纯核心 tag，改从最近带清单的外壳 Release 读 generic feed', async () => {
  const { createUpdater, autoUpdater } = loadUpdaterInSandbox({ platform: 'win32', isPackaged: true })
  const calls = []
  const tags = ['v0.3.1', 'v0.3.1-rc.8', 'v0.3.1-rc.7', 'v0.3.1-rc.6']
  const entry = (tag) => `<entry><link rel="alternate" type="text/html" href="https://github.com/yyh-001/DSH-X/releases/tag/${tag}"/><content type="html">&lt;a href=&quot;https://github.com/yyh-001/DSH-X/releases/tag/v0.3.0&quot;&gt;old&lt;/a&gt;</content></entry>`
  const atom = `<feed>${tags.map(entry).join('')}</feed>`
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method || 'GET' })
    if (url === 'https://github.com/yyh-001/DSH-X/releases.atom') {
      return { ok: true, status: 200, text: async () => atom }
    }
    if (init.method === 'HEAD' && url === 'https://github.com/yyh-001/DSH-X/releases/download/v0.3.1-rc.6/latest.yml') {
      return { ok: true, status: 200 }
    }
    if (init.method === 'HEAD') return { ok: false, status: 404 }
    throw new Error(`unexpected ${init.method || 'GET'} ${url}`)
  }
  const updater = createUpdater({ version: '0.3.1-rc.4', fetchImpl })
  const snap = await updater.check()
  assert.equal(snap.status, 'checking')
  assert.deepEqual(autoUpdater.feedCalls.map((item) => ({ ...item })), [{
    provider: 'generic',
    url: 'https://github.com/yyh-001/DSH-X/releases/download/v0.3.1-rc.6/',
  }], '要固定到真正带本平台清单的外壳 tag，而不是最新的纯核心 tag')
  assert.equal(autoUpdater.checkCalls, 1)
  assert.deepEqual(calls.filter((call) => call.method === 'HEAD').map((call) => call.url), [
    'https://github.com/yyh-001/DSH-X/releases/download/v0.3.1-rc.8/latest.yml',
    'https://github.com/yyh-001/DSH-X/releases/download/v0.3.1-rc.7/latest.yml',
    'https://github.com/yyh-001/DSH-X/releases/download/v0.3.1-rc.6/latest.yml',
  ], '同通道纯核心 tag 探测 404 后继续往前找；stable tag 不探测')
})

test('shell/updater.mjs：Linux 按架构找 latest-linux*.yml，Atom 最近 10 条没有时翻 Releases API', async () => {
  const { createUpdater, autoUpdater } = loadUpdaterInSandbox({
    platform: 'linux', arch: 'arm64', env: { APPIMAGE: '/opt/DSH-X.AppImage' }, isPackaged: true,
  })
  const calls = []
  const atom = `<feed>${['v0.3.1-rc.12', 'v0.3.1-rc.11'].map((tag) => `<entry><link rel="alternate" href="https://github.com/yyh-001/DSH-X/releases/tag/${tag}"/></entry>`).join('')}</feed>`
  let apiCalls = 0
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method || 'GET' })
    if (url === 'https://github.com/yyh-001/DSH-X/releases.atom') return { ok: true, status: 200, text: async () => atom }
    if (init.method === 'HEAD') return { ok: false, status: 404 }
    if (url === 'https://api.github.com/repos/yyh-001/DSH-X/releases?per_page=100&page=1') {
      apiCalls += 1
      return {
        ok: true,
        status: 200,
        json: async () => [
          { tag_name: 'v0.3.1-rc.10', draft: false, assets: [{ name: 'DSH-X-0.3.1-rc.9-linux-arm64.AppImage' }] },
          { tag_name: 'v0.3.1-rc.9', draft: false, assets: [
            { name: 'DSH-X-0.3.1-rc.9-linux-arm64.AppImage' },
            { name: 'latest-linux-arm64.yml' },
          ] },
        ],
      }
    }
    throw new Error(`unexpected ${url}`)
  }
  const updater = createUpdater({ version: '0.3.1-rc.8', fetchImpl })
  await updater.check()
  assert.equal(apiCalls, 1)
  assert.ok(calls.filter((call) => call.method === 'HEAD').every((call) => call.url.endsWith('/latest-linux-arm64.yml')), 'arm64 必须找 latest-linux-arm64.yml')
  assert.deepEqual(autoUpdater.feedCalls.map((item) => ({ ...item })), [{
    provider: 'generic',
    url: 'https://github.com/yyh-001/DSH-X/releases/download/v0.3.1-rc.9/',
  }])
})

test('shell/updater.mjs：没有可用外壳清单时给出错误；正式版与 DSH_UPDATE_FEED 不做预发布探测', async () => {
  const { createUpdater } = loadUpdaterInSandbox({ platform: 'win32', isPackaged: true })
  const noFeed = async (url) => {
    if (url === 'https://github.com/yyh-001/DSH-X/releases.atom') return { ok: true, status: 200, text: async () => '<feed></feed>' }
    if (url.startsWith('https://api.github.com/')) return { ok: true, status: 200, json: async () => [] }
    throw new Error(`unexpected ${url}`)
  }
  const missing = createUpdater({ version: '0.3.1-rc.4', fetchImpl: noFeed })
  const snap = await missing.check()
  assert.equal(snap.status, 'error')
  assert.match(snap.error, /没有找到带更新清单的外壳发布版本/)

  const boom = async () => { throw new Error('不应访问发布记录') }
  const stable = loadUpdaterInSandbox({ platform: 'win32', isPackaged: true })
  await stable.createUpdater({ version: '1.0.0', fetchImpl: boom }).check()
  assert.equal(stable.autoUpdater.checkCalls, 1)
  assert.equal(stable.autoUpdater.feedCalls.length, 0)

  const custom = loadUpdaterInSandbox({ platform: 'win32', env: { DSH_UPDATE_FEED: 'https://feed.example.test' }, isPackaged: true })
  await custom.createUpdater({ version: '0.3.1-rc.4', fetchImpl: boom }).check()
  assert.equal(custom.autoUpdater.checkCalls, 1)
  assert.deepEqual(custom.autoUpdater.feedCalls.map((item) => ({ ...item })), [{ provider: 'generic', url: 'https://feed.example.test' }])
})

test('shell/updater.mjs：事件状态流转、重复下载/未就绪安装护栏与错误文案清洗', async () => {
  const { createUpdater, autoUpdater } = loadUpdaterInSandbox({ platform: 'win32', isPackaged: true })
  const events = []
  const callOrder = []
  const updater = createUpdater({
    version: '1.0.0',
    onBeforeInstall: async () => { callOrder.push('beforeInstall') },
  })
  // 某个监听者抛错不能阻断其他监听者收到更新快照
  updater.subscribe(() => { throw new Error('listener boom') })
  const unsubscribe = updater.subscribe((snap) => events.push(snap))

  await updater.check()
  assert.equal(autoUpdater.checkCalls, 1)
  assert.equal(updater.state().status, 'checking')

  autoUpdater.emit('update-available', { version: '1.1.0' })
  assert.equal(updater.state().status, 'available')
  assert.equal(updater.state().latest, '1.1.0')

  // 未下载完成前不能 install
  assert.equal(await updater.install(), false)
  assert.equal(callOrder.length, 0)

  await updater.download()
  assert.equal(autoUpdater.downloadCalls, 1)

  autoUpdater.emit('download-progress', { percent: 50, transferred: 500, total: 1000 })
  assert.equal(updater.state().status, 'downloading')
  assert.deepEqual({ ...updater.state().progress }, { percent: 50, transferred: 500, total: 1000 })

  autoUpdater.emit('update-downloaded', { version: '1.1.0' })
  assert.equal(updater.state().status, 'ready')
  assert.equal(updater.state().progress.percent, 100)

  // 已 ready 时再次 download 直接返回，不再调用 electron-updater
  await updater.download()
  assert.equal(autoUpdater.downloadCalls, 1)

  // ready 后 install 先等 onBeforeInstall 再调 quitAndInstall(true, true)
  const origQuitAndInstall = autoUpdater.quitAndInstall
  autoUpdater.quitAndInstall = (...args) => {
    callOrder.push('quitAndInstall')
    origQuitAndInstall(...args)
  }
  assert.equal(await updater.install(), true)
  assert.deepEqual(callOrder, ['beforeInstall', 'quitAndInstall'])
  assert.deepEqual(autoUpdater.quitAndInstallCalls, [[true, true]])

  // 错误事件：latest.yml 缺失给可读中文，多行堆栈只留第一行
  autoUpdater.emit('error', new Error('Cannot find latest.yml in the latest release artifacts\nstack line 2'))
  assert.equal(updater.state().status, 'error')
  assert.equal(updater.state().error, '发布页还没有外壳更新资产（latest.yml）')

  autoUpdater.emit('error', new Error('net::ERR_CONNECTION_REFUSED\nat foo:1'))
  assert.equal(updater.state().error, 'net::ERR_CONNECTION_REFUSED')

  // checkForUpdates 抛错落到 error 状态
  autoUpdater.checkForUpdates = async () => { throw new Error('boom\nsecond line') }
  const afterFail = await updater.check()
  assert.equal(afterFail.status, 'error')
  assert.equal(afterFail.error, 'boom')

  // maxAgeMs 窗口内再次 check 直接复用刚结束的结果，不重复打 GitHub
  const cachedFail = await updater.check({ maxAgeMs: 15_000 })
  assert.equal(cachedFail.status, 'error')
  assert.equal(autoUpdater.checkCalls, 1)

  // update-not-available 回到 current；取消订阅后不再收到推送
  const beforeUnsub = events.length
  unsubscribe()
  autoUpdater.emit('update-not-available')
  assert.equal(updater.state().status, 'current')
  assert.equal(updater.state().latest, '')
  assert.equal(events.length, beforeUnsub)
})

test('shell/updater.mjs：并发 check 合并复用，waitForCheck 等待在途检查并在超时后返回当前快照', async () => {
  const { createUpdater, autoUpdater } = loadUpdaterInSandbox({ platform: 'win32', isPackaged: true })
  let releaseCheck = null
  autoUpdater.checkForUpdates = () => {
    autoUpdater.checkCalls += 1
    return new Promise((resolve) => {
      releaseCheck = () => {
        autoUpdater.emit('update-available', { version: '2.0.0' })
        resolve()
      }
    })
  }
  const updater = createUpdater({ version: '1.0.0' })

  const p1 = updater.check()
  const p2 = updater.check()
  assert.equal(autoUpdater.checkCalls, 1, '并发 check 必须合并为一次请求')

  // 超时前未完成：返回 checking 快照，不无限阻塞
  const timedOut = await updater.waitForCheck(20)
  assert.equal(timedOut.status, 'checking')

  // 在途检查完成后：waitForCheck 立即拿到最新 available 快照
  const waitDone = updater.waitForCheck(500)
  releaseCheck()
  const [r1, r2, r3] = await Promise.all([p1, p2, waitDone])
  assert.equal(r1.status, 'available')
  assert.equal(r1.latest, '2.0.0')
  assert.equal(r2.status, 'available')
  assert.equal(r3.status, 'available')
  assert.ok(r3.checkedAt > 0, '成功检查后记录 checkedAt 供常驻复查计时')
})

/* ------------------------------------------------------------------ */
/* shell/window-ipc.mjs                                               */
/* ------------------------------------------------------------------ */

test('shell/window-ipc.mjs：发送方来源校验、管理页/标签窗/空闲页分派与右键菜单', () => {
  const listeners = new Map()
  let quitting = false
  let maximized = false
  const actions = []
  const managerWebContents = { isDestroyed: () => false, mainFrame: { url: 'http://127.0.0.1:3780/?window=1' } }
  const standaloneWebContents = { isDestroyed: () => false, mainFrame: { url: 'http://127.0.0.1:3780/tab-window.html' } }
  const idleWebContents = { isDestroyed: () => false, mainFrame: { url: 'data:text/html,idle' } }
  const unknownWebContents = { isDestroyed: () => false, mainFrame: { url: 'https://evil.example/' } }

  const makeWindow = (label) => ({
    isDestroyed: () => false,
    isMaximized: () => maximized,
    maximize: () => { maximized = true; actions.push(`${label}:maximize`) },
    unmaximize: () => { maximized = false; actions.push(`${label}:unmaximize`) },
    minimize: () => actions.push(`${label}:minimize`),
    close: () => actions.push(`${label}:close`),
    getTitle: () => label,
  })
  const mainWindow = { ...makeWindow('main'), webContents: managerWebContents }
  const makeHost = (label, manager, chromeUrl) => ({
    window: makeWindow(label),
    manager,
    chromeUrl,
    detacher: {
      lastRequest: 0,
      available: (id) => id === 't1',
      canCreateWindow: () => true,
      detach: (payload) => actions.push(`${label}:detach:${payload.id}:${payload.destination ? 'dest' : 'new'}`),
    },
    detachResult: null,
    render: (flag) => actions.push(`${label}:render:${flag}`),
    action: (act) => actions.push(`${label}:action:${act.action}`),
  })
  const tabsHost = makeHost('tabs', managerWebContents, 'http://127.0.0.1:3780/')
  const standaloneHost = makeHost('win2', standaloneWebContents, 'http://127.0.0.1:3780/tab-window.html')
  let lastPopup = null
  const state = {
    lang: 'zh',
    launches: [{ id: 'l1', instanceId: 'inst-1', name: 'DSH', status: 'stopped', installed: true, busy: false, target: { id: 'inst-1', url: '' } }],
  }
  const idleRecord = { target: { id: 'inst-1' } }

  const windowIpc = createWindowIpc({
    ipcMain: { on: (ch, fn) => listeners.set(ch, fn) },
    Menu: {
      buildFromTemplate: (template) => ({
        popup: (opts) => { lastPopup = { template, opts } },
      }),
    },
    channel: 'dsh-x:ipc',
    isQuitting: () => quitting,
    getMainWindow: () => mainWindow,
    getTabs: () => tabsHost,
    getTabDrag: () => null,
    getState: () => state,
    getManagerUrl: () => 'http://127.0.0.1:3780/',
    getInstanceViews: () => ({
      localSender: (ev) => (ev.sender === idleWebContents ? idleRecord : null),
    }),
    tabHosts: () => [tabsHost, standaloneHost],
    startTabDrag: (...args) => actions.push(`drag:start:${args[1]}`),
    stopTabDrag: () => actions.push('drag:stop'),
    showManager: () => actions.push('showManager'),
    settleQuitConfirm: (ok) => actions.push(`quitConfirm:${ok}`),
    trayAction: (body) => actions.push(`trayAction:${body.action}:${body.id}`),
  })
  windowIpc.register()
  const emit = (sender, senderFrame, message) => listeners.get('dsh-x:ipc')({ sender, senderFrame }, message)

  // 1. 非法报文、超大报文、未知来源、iframe / 伪造 URL、退出态一律丢弃
  emit(managerWebContents, managerWebContents.mainFrame, 123)
  emit(managerWebContents, managerWebContents.mainFrame, 'x'.repeat(65 * 1024))
  emit(managerWebContents, { url: 'http://127.0.0.1:3780/?window=1' }, 'minimize') // 子 frame 不是 mainFrame
  emit(managerWebContents, null, 'minimize')
  emit(unknownWebContents, unknownWebContents.mainFrame, 'minimize')
  emit(standaloneWebContents, { url: 'http://127.0.0.1:3780/other.html' }, 'minimize')
  assert.deepEqual(actions, [])

  // 2. 管理页合法消息：退出确认 JSON、窗口按钮、drag 忽略、标签动作转发
  emit(managerWebContents, managerWebContents.mainFrame, JSON.stringify({ action: 'quit-confirm', ok: true }))
  emit(managerWebContents, managerWebContents.mainFrame, 'minimize')
  emit(managerWebContents, managerWebContents.mainFrame, 'maximize')
  emit(managerWebContents, managerWebContents.mainFrame, 'maximize')
  emit(managerWebContents, managerWebContents.mainFrame, 'drag')
  emit(managerWebContents, managerWebContents.mainFrame, 'close')
  emit(managerWebContents, managerWebContents.mainFrame, JSON.stringify({ action: 'select', id: 't1' }))
  assert.deepEqual(actions, [
    'quitConfirm:true',
    'main:minimize',
    'main:maximize',
    'main:unmaximize',
    'main:close',
    'tabs:action:select',
  ])

  // 3. 独立窗口顶栏消息 + 右键菜单（弹出与取消回执）
  actions.length = 0
  emit(standaloneWebContents, standaloneWebContents.mainFrame, 'internal-tabs-ready')
  emit(standaloneWebContents, standaloneWebContents.mainFrame, JSON.stringify({ action: 'tab-menu', id: 't1', request: 9 }))
  assert.equal(lastPopup.template.length, 2)
  assert.equal(lastPopup.template[1].label, '移到启动器窗口')
  lastPopup.opts.callback() // 没选任何项就关闭菜单 -> 写 cancelled 回执
  assert.deepEqual(standaloneHost.detachResult, { id: 't1', request: 9, status: 'cancelled' })

  // 不可拆分的标签直接回 cancelled
  windowIpc.showTabMenu({ id: 'missing', request: 11 }, false, standaloneHost)
  assert.deepEqual(standaloneHost.detachResult, { id: 'missing', request: 11, status: 'cancelled' })

  // 4. 空闲占位页窄化消息：launch 走 trayAction，manager 回管理页，其它忽略
  actions.length = 0
  emit(idleWebContents, idleWebContents.mainFrame, 'launch')
  emit(idleWebContents, idleWebContents.mainFrame, 'manager')
  emit(idleWebContents, idleWebContents.mainFrame, 'close')
  assert.deepEqual(actions, ['trayAction:start:l1', 'showManager'])

  // 5. quitting 时拒绝处理已排队消息
  actions.length = 0
  quitting = true
  emit(managerWebContents, managerWebContents.mainFrame, 'minimize')
  assert.deepEqual(actions, [])

  // 6. 快捷键判定与 toggleMaximize 纯函数
  assert.equal(shortcutAction({ type: 'keyDown', control: true, key: 'Tab', shift: false }, false), 'next')
  assert.equal(shortcutAction({ type: 'keyDown', meta: true, key: 'Tab', shift: true }, false), 'previous')
  assert.equal(shortcutAction({ type: 'keyDown', control: true, key: 'w' }, false), 'close-active')
  assert.equal(shortcutAction({ type: 'keyDown', control: true, key: 'r' }, false), null)
  assert.equal(shortcutAction({ type: 'keyDown', control: true, key: 'r' }, true), 'reload')
  assert.equal(shortcutAction({ type: 'keyUp', control: true, key: 'w' }, true), null)
  const w = makeWindow('solo')
  maximized = false
  toggleMaximize(w)
  assert.equal(maximized, true)
  toggleMaximize(w)
  assert.equal(maximized, false)
})
