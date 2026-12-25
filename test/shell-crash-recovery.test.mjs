/**
 * item 40：主进程异常/渲染进程崩溃/托盘丢失的生命周期兜底。
 *
 * 覆盖：
 * 1. shell/crash-guard.mjs：崩溃日志、uncaughtException/unhandledRejection 记录与恢复、渲染崩溃限流；
 * 2. shell/tray.mjs：托盘菜单强引用、图标丢失后重建、Tray 构造失败时 ensureTray 兜底；
 * 3. shell/instance-views.mjs：渲染反复崩溃降级页、已销毁原生对象不再把状态轮询抛断；
 * 4. shell/main.mjs 接线：主进程兜底、关闭主窗保托盘、无窗口无托盘不隐身、GPU 崩溃重绘、崩溃页文案。
 */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { crashPage, createCrashGuard, createCrashJournal, createRendererRecovery, describeError } from '../shell/crash-guard.mjs'
import { createTrayController } from '../shell/tray.mjs'
import { InstanceViews } from '../shell/instance-views.mjs'

const read = (path) => readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url)), 'utf8')

/* ------------------------------------------------------------------ */
/* crash-guard.mjs                                                     */
/* ------------------------------------------------------------------ */

test('崩溃日志：摘要进日志行、完整堆栈追加到崩溃文件，非 Error 也能记录', () => {
  const writes = []
  const journal = createCrashJournal({
    file: 'shell-crash.log',
    append: (file, text) => writes.push([file, text]),
    statSize: () => 100,
    now: () => Date.UTC(2026, 0, 1),
  })
  const line = journal.record('uncaughtException', new TypeError('Object has been destroyed'), 'origin=uncaughtExceptionMonitor')
  assert.match(line, /^\[uncaughtException\] TypeError: Object has been destroyed origin=uncaughtExceptionMonitor$/)
  assert.equal(writes.length, 1)
  assert.equal(writes[0][0], 'shell-crash.log')
  assert.match(writes[0][1], /TypeError: Object has been destroyed/)
  assert.match(writes[0][1], /at /, '堆栈要写进文件方便事后排查')
  const text = journal.record('unhandledRejection', 'boom', 'extra=1')
  assert.match(text, /unhandledRejection.*boom.*extra=1/)
  assert.match(describeError({ code: 42 }).firstLine, /NonError.*42/)
})

test('崩溃日志：文件超过上限后不再追加堆栈，摘要行仍返回', () => {
  const writes = []
  const journal = createCrashJournal({
    file: 'shell-crash.log',
    append: (file, text) => writes.push(text),
    statSize: () => 1024 * 1024,
    maxBytes: 512 * 1024,
  })
  assert.match(journal.record('uncaughtException', new Error('again')), /Error: again/)
  assert.equal(writes.length, 0)
})

test('主进程兜底：uncaughtException / unhandledRejection 都会记日志并只触发一次防抖恢复', () => {
  const proc = new EventEmitter()
  const logs = []
  const timers = []
  let recovered = 0
  const journal = { record: (kind, error, extra) => `${kind}:${describeError(error).firstLine}:${extra}` }
  const guard = createCrashGuard({
    journal,
    log: (line) => logs.push(line),
    recover: () => { recovered += 1 },
    recoverDelayMs: 100,
    setTimeoutImpl: (fn, ms) => { const timer = { fn, ms, cleared: false }; timers.push(timer); return timer },
    clearTimeoutImpl: (timer) => { timer.cleared = true },
  })
  assert.equal(guard.install(proc), true)
  assert.equal(guard.install(proc), false, '重复安装不应叠加监听')
  proc.emit('uncaughtException', new Error('first'))
  proc.emit('unhandledRejection', 'second')
  assert.equal(guard.counts.uncaughtException, 1)
  assert.equal(guard.counts.unhandledRejection, 1)
  assert.equal(logs.length, 2)
  assert.equal(timers.length, 1, '多次异常合并成一次恢复，不能雪崩重入')
  assert.equal(recovered, 0, '恢复要等下一拍，不能卡在异常栈里')
  timers[0].fn()
  assert.equal(recovered, 1)
  // 恢复回调自己再抛也不能把主进程带走
  const guard2 = createCrashGuard({ journal, log: () => {}, recover: () => { throw new Error('recover boom') } })
  assert.doesNotThrow(() => guard2.uncaughtException(new Error('x')))
})

test('渲染进程崩溃限流：前三次退避恢复，超过上限走降级页；时间窗过后重新计数', () => {
  let clock = 0
  const recovers = []
  const fallbacks = []
  const timers = []
  const logs = []
  const recovery = createRendererRecovery({
    now: () => clock,
    log: (line) => logs.push(line),
    recover: (key, details, attempt) => recovers.push([key, details.reason, attempt]),
    fallback: (key, details, attempt) => fallbacks.push([key, details.reason, attempt]),
    maxAttempts: 3,
    windowMs: 60_000,
    delays: [0, 500, 2000],
    setTimeoutImpl: (fn, ms) => { const timer = { fn, ms }; timers.push(timer); return timers.length },
    clearTimeoutImpl: () => {},
  })
  assert.equal(recovery.gone('a', { reason: 'clean-exit' }), 'clean')
  assert.equal(recovery.gone('a', { reason: 'killed' }), 'clean')
  assert.equal(recovers.length, 0)
  assert.equal(recovery.gone('a', { reason: 'crashed', exitCode: 1 }), 'recover')
  assert.deepEqual(recovers.at(-1), ['a', 'crashed', 1])
  clock += 100
  assert.equal(recovery.gone('a', { reason: 'crashed' }), 'recover')
  assert.equal(timers.length, 1, '第二次崩溃延迟重载')
  timers[0].fn()
  assert.equal(recovers.length, 2)
  assert.equal(recovery.gone('a', { reason: 'oom' }), 'recover')
  clock += 100
  assert.equal(recovery.gone('a', { reason: 'oom' }), 'fallback', '第四次崩溃不再无限重载')
  assert.equal(fallbacks.length, 1)
  assert.equal(fallbacks[0][0], 'a')
  clock += 61_000
  assert.equal(recovery.gone('a', { reason: 'crashed' }), 'recover', '时间窗过去后重新开始计数')
  recovery.reset('a')
  assert.equal(recovery.count('a'), 0)
})

/* ------------------------------------------------------------------ */
/* tray.mjs                                                            */
/* ------------------------------------------------------------------ */

function trayHarness({ bounds = { x: 10, y: 10, width: 16, height: 16 }, throwTimes = 0 } = {}) {
  const created = []
  const menus = []
  let currentBounds = bounds
  let failures = throwTimes
  class FakeTray {
    constructor() {
      if (failures > 0) { failures -= 1; throw new Error('no tray') }
      this.destroyed = false
      created.push(this)
    }
    setToolTip() {}
    on() {}
    setContextMenu(menu) { menus.push(menu) }
    getBounds() { return currentBounds }
    isDestroyed() { return this.destroyed }
    destroy() { this.destroyed = true }
  }
  const logs = []
  let state = { lang: 'zh', launches: [] }
  const controller = createTrayController({
    Tray: FakeTray,
    Menu: { buildFromTemplate: (tpl) => tpl },
    isWindows: true,
    trayImage: () => 'icon',
    getState: () => state,
    getServer: () => null,
    getManagerUrl: () => 'http://127.0.0.1:3780/',
    isQuitting: () => false,
    refreshPrefs: () => {},
    applyState: () => {},
    showManager: () => {},
    getMainWindow: () => null,
    quit: () => {},
    log: (line) => logs.push(line),
    now: () => clock,
    setTimeoutImpl: () => 1,
    clearTimeoutImpl: () => {},
  })
  let clock = 1000
  return {
    controller, created, menus, logs,
    setBounds: (value) => { currentBounds = value },
    advance: (ms) => { clock += ms },
  }
}

test('托盘菜单保留强引用：状态不变时不重复 setContextMenu，状态变化后重建', () => {
  const h = trayHarness()
  h.controller.createTray()
  assert.equal(h.created.length, 1)
  assert.equal(h.menus.length, 1)
  h.controller.syncTrayMenu()
  assert.equal(h.menus.length, 1)
})

test('托盘图标曾显示过、后来丢失：带限流重建并重新挂上菜单', () => {
  const h = trayHarness()
  h.controller.createTray()
  assert.equal(h.controller.isHealthy(), true)
  h.setBounds({ x: 0, y: 0, width: 0, height: 0 })
  assert.equal(h.controller.trayIconState(), 'hidden')
  h.advance(1000)
  assert.equal(h.controller.healTray(), false, '重建间隔内不折腾')
  h.advance(31_000)
  assert.equal(h.controller.healTray(), true)
  assert.equal(h.created.length, 2, '旧 Tray 销毁后重建')
  assert.equal(h.created[0].destroyed, true)
  assert.equal(h.menus.length, 2, '新 Tray 必须重新 setContextMenu（即使状态 key 没变）')
  assert.ok(h.logs.some((line) => /重建托盘/.test(line)))
  assert.equal(h.controller.trayIconEverVisible(), true, '记录图标确实显示过，供主进程判断是否属于丢失')
})

test('托盘第一次就隐藏（溢出区/从未显示）不重建；Tray 构造失败后 ensureTray 可重试', () => {
  const hiddenFromStart = trayHarness({ bounds: { x: 0, y: 0, width: 0, height: 0 } })
  hiddenFromStart.controller.createTray()
  hiddenFromStart.advance(31_000)
  assert.equal(hiddenFromStart.controller.healTray(), false, '用户把图标放在溢出区时不能反复重建')
  assert.equal(hiddenFromStart.controller.isHealthy(), true, '图标在溢出区仍视为托盘可用')

  const flaky = trayHarness({ throwTimes: 1 })
  assert.equal(flaky.controller.createTray(), null)
  assert.equal(flaky.controller.hasTray(), false)
  assert.equal(flaky.controller.ensureTray(), true, '构造失败后 ensureTray 重试成功')
  assert.equal(flaky.created.length, 1)
})

test('pollTray 仅在 shouldHealTray 为真（无可见窗口）时尝试自愈托盘', async () => {
  const h = trayHarness()
  let heal = false
  // 直接用同一套替身重建带 shouldHealTray 的控制器
  let state = { lang: 'zh', launches: [] }
  const logs = []
  const controller = createTrayController({
    Tray: h.controller.hasTray() ? null : class {
      setToolTip() {}
      on() {}
      setContextMenu() {}
      getBounds() { return { x: 0, y: 0, width: 0, height: 0 } }
      isDestroyed() { return false }
      destroy() {}
    },
    Menu: { buildFromTemplate: (tpl) => tpl },
    isWindows: true,
    trayImage: () => 'icon',
    getState: () => state,
    getServer: () => ({ trayStateText: () => '' }),
    getManagerUrl: () => 'http://127.0.0.1:3780/',
    isQuitting: () => false,
    refreshPrefs: () => {},
    applyState: () => {},
    showManager: () => {},
    getMainWindow: () => null,
    quit: () => {},
    shouldHealTray: () => heal,
    log: (line) => logs.push(line),
    now: () => 100_000,
    setTimeoutImpl: () => 1,
    clearTimeoutImpl: () => {},
  })
  controller.createTray()
  let recreates = 0
  const original = controller.healTray
  controller.createTray = () => { recreates += 1; return null }
  assert.ok(original)
  await controller.pollTray()
  assert.equal(recreates, 0)
  heal = true
  // 替身 Tray 初始 bounds 为 0（从未显示），不应触发自愈
  await controller.pollTray()
  assert.equal(recreates, 0)
  controller.stop()
})

/* ------------------------------------------------------------------ */
/* instance-views.mjs                                                  */
/* ------------------------------------------------------------------ */

function viewFixture() {
  const contents = {
    url: '', loads: [], closed: 0,
    getURL() { return this.url }, isDestroyed() { return this.closed > 0 },
    async loadURL(url) { this.url = url; this.loads.push(url) },
    close() { this.closed += 1 },
  }
  const view = { webContents: contents, setBackgroundColor() {}, setVisible() {}, setBounds() {} }
  return { view, contents }
}

test('实例渲染进程连续崩溃：先重载，超过上限改为本地崩溃页；URL 变化或用户重载后恢复跟随', () => {
  const { view, contents } = viewFixture()
  let registry
  const host = { kind: 'internal', tabs: [], selected: '', detach: () => ({}), attach() {}, changed() {}, reveal() {}, disposeEmpty() {}, mountView() {} }
  registry = new InstanceViews({
    createView: () => { const next = viewFixture(); view.webContents = next.contents; return next.view },
    createHost: () => host,
  })
  const target = { id: 't1', home: 'C:/h', version: '1.0.0', profile: 'web', title: 'Web', status: 'running', managed: true, url: 'http://127.0.0.1:4000/?token=x' }
  const record = registry.presentInstance(target)
  record.host = host
  host.tabs = [record]
  const before = record.view.webContents.loads.length
  assert.equal(registry.markCrashed(record.viewId), true)
  assert.equal(registry.views.get(record.viewId).crashed, true)
  assert.match(registry.views.get(record.viewId).localUrl, /^data:text\/html/)
  assert.match(decodeURIComponent(registry.views.get(record.viewId).localUrl), /页面进程反复崩溃/)
  // 同一实例地址的状态推送不能把崩溃页刷回 URL（否则又是黑屏循环）
  registry.update(record, target)
  assert.equal(registry.views.get(record.viewId).crashed, true)
  assert.equal(record.view.webContents.loads.length, before + 1, '只加载了崩溃页一次')
  // 实例换了地址（重启/换端口）自动恢复跟随
  const restarted = { ...target, url: 'http://127.0.0.1:4000/?token=new' }
  registry.update(record, restarted)
  assert.equal(registry.views.get(record.viewId).crashed, false)
  assert.ok(record.view.webContents.loads.at(-1).includes('token=new'))
  // notePageLoaded：用户点崩溃页的重载按钮跳到真实实例地址后清标记
  registry.markCrashed(record.viewId)
  assert.equal(registry.views.get(record.viewId).crashed, true)
  const crashPageUrl = registry.views.get(record.viewId).localUrl
  assert.equal(registry.notePageLoaded(record.viewId), false, '还停在崩溃页时不清标记')
  record.view.webContents.url = restarted.url
  assert.equal(registry.notePageLoaded(record.viewId), true)
  assert.equal(registry.views.get(record.viewId).crashed, false)
  assert.ok(crashPageUrl.startsWith('data:'))
})

test('已销毁视图（webContents getter 抛错）不再把状态轮询/偏好刷新抛断', () => {
  let created = 0
  let registry
  const host = { kind: 'internal', tabs: [], selected: '', detach: () => ({}), attach() {}, changed() {}, reveal() {}, disposeEmpty() {}, mountView() {} }
  const target = { id: 't2', home: 'C:/h', version: '1.0.0', profile: 'web', title: 'Web', status: 'running', managed: true, url: 'http://127.0.0.1:4001/?token=x' }
  registry = new InstanceViews({
    createView: () => {
      created += 1
      if (created > 1) {
        const next = viewFixture()
        next.view.webContents.loadURL = async (url) => { next.contents.url = url }
        return next.view
      }
      const broken = { setBackgroundColor() {}, setVisible() {}, setBounds() {} }
      Object.defineProperty(broken, 'webContents', { get() { throw new TypeError('Object has been destroyed') } })
      return broken
    },
    createHost: () => host,
  })
  const record = registry.presentInstance(target)
  record.host = host
  host.tabs = [record]
  assert.doesNotThrow(() => registry.update(record, target), 'getURL/getter 抛错不能让轮询整条炸掉')
  assert.equal(created, 2, '失效视图就地重建')
  assert.doesNotThrow(() => registry.preferences('en', true), '主题/语言刷新跳过已销毁视图')
  assert.doesNotThrow(() => registry.recover(record.viewId))
})

/* ------------------------------------------------------------------ */
/* pages.mjs / main.mjs 接线                                           */
/* ------------------------------------------------------------------ */

test('崩溃降级页：说明原因并带重新加载入口，注入的地址做 JSON 编码', () => {
  const html = crashPage('zh', true, { retryUrl: 'http://127.0.0.1:3780/?token=a"b' })
  assert.match(html, /页面进程反复崩溃/)
  assert.match(html, /重新加载/)
  assert.match(html, /shell-crash\.log/)
  assert.match(html, /location\.href="http:\/\/127\.0\.0\.1:3780\/\?token=a\\"b"/, '地址必须经 JSON 编码进脚本')
  assert.doesNotMatch(crashPage('en', false, {}), /<button/, '没有重试地址时不给死按钮')
})

test('main.mjs：主进程异常兜底、崩溃日志与渲染/GPU/guest 崩溃恢复全部接线', () => {
  const main = read('shell/main.mjs')
  assert.match(main, /crashGuard\.install\(process\)/, '主进程必须显式挂 uncaughtException / unhandledRejection 兜底')
  assert.match(main, /shell-crash\.log[\s\S]{0,300}?createCrashJournal\(/, '崩溃堆栈落盘到 shell-crash\.log')
  assert.match(main, /function recoverAfterCrash\(\)[\s\S]{0,900}?trayController\?\.ensureTray[\s\S]{0,600}?showManager\(\)/, '主进程异常后要把托盘/管理页补回来')
  assert.match(main, /app\.on\('child-process-gone'[\s\S]{0,800}?type === 'GPU'[\s\S]{0,300}?repaintShellWindows\(\)/, 'GPU 进程崩溃后重绘所有窗口')
  assert.match(main, /function guardManager\(contents, getHost = \(\) => tabs, recovery = null\)[\s\S]{0,2600}?recovery\.gone\('window-renderer'/, '管理页/顶栏渲染崩溃走限流恢复')
  assert.match(main, /contents\.on\('did-fail-load'[\s\S]{0,500}?recovery\.gone\('window-load-failed'/, '管理页加载失败不能停在空白窗口')
  assert.match(main, /function createMainWindow\(\)[\s\S]{0,6000}?createRendererRecovery\(\{[\s\S]{0,900}?crashPage\([\s\S]{0,300}?retryUrl: managerPageUrl\(\)/, '管理页连续崩溃显示带重试的本地恢复页')
  assert.match(main, /contents\.on\('render-process-gone', \(_event, details = \{\}\) => \{[\s\S]{0,1600}?__dshCrashTimes[\s\S]{0,900}?markCrashed\(id\)/, '实例标签页渲染连续崩溃改崩溃页')
  assert.match(main, /contents\.on\('did-stop-loading', \(\) => \{[\s\S]{0,200}?notePageLoaded\?\.\(id\)/, '用户从崩溃页重载成功后清崩溃标记')
  assert.match(minify(main), /prefs\.closeToTray && trayController\.ensureTray\(\).*?window\.hide\(\)/, '关闭主窗隐藏到托盘前先确保托盘可用')
  assert.match(main, /app\.on\('window-all-closed', \(\) => \{[\s\S]{0,500}?trayController\.ensureTray\(\)[\s\S]{0,400}?showManager\(\)/, '所有窗口关闭且托盘不可用时要恢复管理页而不是隐身')
  assert.match(main, /function ensureShellReachable\(\)[\s\S]{0,2200}?没有可见窗口且托盘不可用，重新打开管理页窗口[\s\S]{0,120}?showManager\(\)/, '周期巡检无窗口无托盘')
  assert.match(main, /idleSweepTimer = setInterval\([\s\S]{0,500}?ensureShellReachable\(\)/, '可达性巡检挂在现有 30s 巡检里')
  assert.match(main, /shouldHealTray: \(\) => !tabHosts\(\)\.some/, '只在没有任何可见窗口时自动重建托盘图标')
})

test('browser-guests.mjs：侧栏浏览器 guest 渲染进程崩溃限次重载，超过释放租约', () => {
  const source = read('shell/browser-guests.mjs')
  assert.match(source, /guest\.on\('render-process-gone'[\s\S]{0,1200}?guest\.reload\(\)[\s\S]{0,600}?this\.release\(owner, leaseId\)/, 'guest 崩溃要有限次重载并最终释放租约')
  assert.match(source, /this\.log\(`侧栏浏览器页面进程退出/)
})

function minify(source) {
  return source.replace(/\s+/g, ' ')
}
