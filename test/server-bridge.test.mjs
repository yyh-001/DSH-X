/**
 * Electron 主进程 <-> utilityProcess 后端隔离桥单测（纯 Node MessageChannel 驱动）。
 */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { MessageChannel } from 'node:worker_threads'

import { createUtilityServerBridge } from '../shell/server-bridge.mjs'
import { attachServerWorker } from '../shell/server-worker.mjs'

const read = (path) => readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url)), 'utf8')

/** 调用悬挂时让测试明确失败：不能靠测试框架超时，否则复现用例会一直挂到进程被杀。 */
function withDeadline(promise, ms, label) {
  let timer = null
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} 超过 ${ms}ms 没有响应：调用永久挂起`)), ms)
  })
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer))
}

function createPair(importServer) {
  const { port1, port2 } = new MessageChannel()
  const worker = attachServerWorker(port2, { importServer })
  const child = Object.assign(new EventEmitter(), {
    postMessage(msg) { port1.postMessage(msg) },
    kill() {
      worker.dispose()
      port1.close()
      port2.close()
      this.emit('exit', 0)
    },
  })
  port1.on('message', (msg) => child.emit('message', msg))
  return { child, worker, port1, port2 }
}

test('server-bridge 与 server-worker 遵守外壳分层隔离（不顶层 import electron 或 ../src）', () => {
  for (const file of ['shell/server-bridge.mjs', 'shell/server-worker.mjs']) {
    const code = read(file).replace(/\/\*[\s\S]*?\*\//g, '')
    assert.doesNotMatch(code, /from ['"]\.\.\//, `${file} 不能反向 import 核心目录`)
    assert.doesNotMatch(code, /from ['"]electron['"]/, `${file} 不应顶层 import electron`)
  }
})

test('utilityProcess 桥接：完整覆盖 startServer、双向 host RPC、推式快照缓存与 shutdown', async () => {
  let boundHost = null
  let trayText = 'lang=zh\nlaunches=[]\ninstances=[]'
  let shutdownCalled = false

  const { child } = createPair(async () => ({
    async startServer() { return 'http://127.0.0.1:41234' },
    setHost(host) { boundHost = host },
    trayStateText() { return trayText },
    async inspectActiveTasks(opts) { return { risky: true, scope: opts?.scope || 'all' } },
    async shutdown() { shutdownCalled = true },
  }))

  const bridge = createUtilityServerBridge({
    coreDir: '/fake/core',
    createChild: () => child,
  })

  const url = await bridge.startServer()
  assert.equal(url, 'http://127.0.0.1:41234')
  assert.equal(bridge.trayStateText(), trayText)

  const stateChanges = []
  const openedUrls = []
  let updateListener = null
  let currentUpdateState = { status: 'idle', current: '0.3.1' }
  let currentDesktopInfo = { theme: 'dark', versions: { shell: '0.3.1', electron: '44.0.0' } }

  bridge.setHost({
    onWake: async () => 'woken',
    openTab: () => {},
    openWindow: () => {},
    presentInstance: async (target) => ({ shown: target.id }),
    onStateChanged: () => stateChanges.push(bridge.trayStateText()),
    exit: () => {},
    relaunch: () => {},
    notify: () => {},
    confirmTaskRisk: async (req) => req.kind === 'quit',
    shellUpdate: {
      state: () => currentUpdateState,
      check: async () => ({ status: 'up-to-date' }),
      waitForCheck: async () => currentUpdateState,
      download: async () => ({ ok: true }),
      install: async () => ({ ok: true }),
    },
    onShellUpdateState: (fn) => {
      updateListener = fn
      return () => { updateListener = null }
    },
    desktop: {
      info: () => currentDesktopInfo,
      notify: async () => ({ ok: true }),
      open: async ({ url: u }) => { openedUrls.push(u); return { ok: true } },
      reveal: async () => ({ ok: true }),
      clipboard: async () => ({ ok: true }),
      dialog: async () => ({ canceled: false }),
    },
    browser: {
      clearCache: async () => ({ cleared: 'cache' }),
      clearAll: async () => ({ cleared: 'all' }),
    },
  })

  // 等待 bindHost RPC 落地
  await new Promise((r) => setTimeout(r, 30))
  assert.ok(boundHost, 'worker 侧应已收到代理 host')
  assert.deepEqual(boundHost.shellUpdate.state(), currentUpdateState)
  assert.deepEqual(boundHost.desktop.info(), currentDesktopInfo)

  // 验证双向异步 RPC
  assert.equal(await boundHost.confirmTaskRisk({ kind: 'quit' }), true)
  assert.deepEqual(await boundHost.desktop.open({ url: 'https://example.com' }), { ok: true })
  assert.deepEqual(openedUrls, ['https://example.com'])
  assert.deepEqual(await boundHost.browser.clearCache(), { cleared: 'cache' })
  assert.deepEqual(await boundHost.shellUpdate.check(), { status: 'up-to-date' })

  // 验证主进程 -> worker 推式快照（shellUpdate + desktopInfo）
  const receivedSnapshots = []
  boundHost.onShellUpdateState((snap) => receivedSnapshots.push(snap))
  currentUpdateState = { status: 'downloaded', version: '0.3.2' }
  updateListener(currentUpdateState)
  currentDesktopInfo = { theme: 'light', versions: { shell: '0.3.1', electron: '44.0.0' } }
  bridge.pushDesktopInfo(currentDesktopInfo)
  await new Promise((r) => setTimeout(r, 30))
  assert.deepEqual(boundHost.shellUpdate.state(), currentUpdateState)
  assert.deepEqual(receivedSnapshots, [currentUpdateState])
  assert.deepEqual(boundHost.desktop.info(), currentDesktopInfo)

  // 验证 worker -> 主进程 state-changed 同步刷新 trayStateText 缓存
  trayText = 'lang=en\nlaunches=[]\ninstances=[{"id":"a"}]'
  boundHost.onStateChanged()
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(bridge.trayStateText(), trayText)
  assert.deepEqual(stateChanges, [trayText])

  // 验证 inspectActiveTasks 与 shutdown
  assert.deepEqual(await bridge.inspectActiveTasks({ scope: 'quit' }), { risky: true, scope: 'quit' })
  await bridge.shutdown()
  assert.equal(shutdownCalled, true)
})

test('utilityProcess 桥接：startServer 抛 EALREADY 时完整保留 code 与 port 字段', async () => {
  const { child } = createPair(async () => ({
    async startServer() {
      const err = new Error('already running')
      err.code = 'EALREADY'
      err.port = 3780
      throw err
    },
  }))

  const bridge = createUtilityServerBridge({
    coreDir: '/fake/core',
    createChild: () => child,
  })

  await assert.rejects(
    () => bridge.startServer(),
    (err) => err?.code === 'EALREADY' && err?.port === 3780,
  )
})

// #175：外壳宿主方法把带 Electron 对象的记录原样回过进程，postMessage 抛 DataCloneError 又被
// post() 吞掉，核心侧的 pendingHostCalls 永不 resolve，/api/open 一路挂起、卡片一直转圈。
test('#175 host 方法返回不可克隆的值时调用方收到明确拒绝，而不是永久挂起', async (t) => {
  let boundHost = null
  const { child } = createPair(async () => ({
    async startServer() { return 'http://127.0.0.1:41234' },
    setHost(host) { boundHost = host },
  }))
  const bridge = createUtilityServerBridge({ coreDir: '/fake/core', createChild: () => child })
  t.after(() => { try { child.kill() } catch { /* ignore */ } })

  await bridge.startServer()

  // 视图记录里握着 WebContentsView / ViewHost 这类 Electron 对象与函数，结构化克隆直接就拒。
  class FakeView { constructor() { this.webContents = {} } }
  bridge.setHost({
    onWake: async () => 'woken',
    presentInstance: async () => ({
      viewId: 'instance-view-1',
      target: { id: 'instance-1', title: '示例实例', url: 'http://127.0.0.1:41234/', status: 'running', managed: true },
      view: new FakeView(),
      host: { kind: 'internal', reveal() {} },
    }),
  })
  await new Promise((r) => setTimeout(r, 30))
  assert.ok(boundHost?.presentInstance, 'worker 侧应已拿到 presentInstance 代理')

  await assert.rejects(
    () => withDeadline(boundHost.presentInstance({ id: 'instance-1' }), 2000, 'presentInstance'),
    /Host method returned a value that cannot be cloned across processes: presentInstance/,
  )
  // 拒绝之后通道照常可用：这次失败没有把 RPC 循环带坏。
  assert.equal(await withDeadline(boundHost.onWake(), 2000, 'onWake'), 'woken')
})

// 同一类故障的另外两个入口：worker 回的 rpc-res、主进程发的 rpc 参数，以及 worker 的内核发 host-call 参数。
test('#175 不可克隆的 rpc 返回值与请求参数都降级成错误响应，不留下永久挂起的 pending', async (t) => {
  let boundHost = null
  const { child } = createPair(async () => ({
    async startServer() { return 'http://127.0.0.1:41234' },
    setHost(host) { boundHost = host },
    // 内核返回值里夹了函数：UtilityProcess 侧投递 rpc-res 会 DataCloneError。
    async inspectActiveTasks() { return { risky: false, probe: { run() {} } } },
  }))
  const bridge = createUtilityServerBridge({ coreDir: '/fake/core', createChild: () => child })
  t.after(() => { try { child.kill() } catch { /* ignore */ } })

  await bridge.startServer()
  bridge.setHost({ presentInstance: async () => ({ viewId: 'instance-view-1' }) })
  await new Promise((r) => setTimeout(r, 30))
  assert.ok(boundHost, 'worker 侧应已拿到代理 host')

  // worker -> 主进程：rpc-res 的值克隆不了
  await assert.rejects(
    () => withDeadline(bridge.inspectActiveTasks(), 2000, 'inspectActiveTasks'),
    /RPC result cannot be cloned across processes: inspectActiveTasks/,
  )
  // 主进程 -> worker：rpc 请求参数克隆不了
  await assert.rejects(
    () => withDeadline(bridge.inspectActiveTasks({ only: () => {} }), 2000, 'inspectActiveTasks(args)'),
    /Failed to post inspectActiveTasks to the server worker/,
  )
  // worker -> 主进程：内核传进 host 代理的参数克隆不了
  await assert.rejects(
    () => withDeadline(boundHost.openTab({ id: 'instance-1', meta: () => {} }), 2000, 'openTab'),
    /Failed to post host call to the main process: openTab/,
  )
})

// 外壳宿主桥只该把摘要交出去；真正的记录留在主进程里给内部调用用。
test('#175 外壳宿主桥的 presentInstance 回传结构化克隆安全的摘要', async () => {
  // 动态 import：摘要函数缺失时这条用例仍能跑到断言（红），而不是让整个测试文件加载失败。
  const { instanceViewSummary } = await import('../shell/instance-views.mjs')
  assert.equal(typeof instanceViewSummary, 'function', 'instance-views 必须导出可克隆摘要函数')

  const hostLine = read('shell/main.mjs')
    .split('\n')
    .find((line) => line.includes('presentInstance: (target, options) =>'))
  assert.ok(hostLine, 'shell/main.mjs 的 setHost 必须暴露 presentInstance')
  assert.match(
    hostLine,
    /instanceViewSummary\(instanceViews\.presentInstance\(/,
    'presentInstance 桥必须回传可克隆摘要，不能把内部 record 直接交给跨进程 IPC',
  )

  // 真实记录形状（含 class 实例与宿主方法）：原样克隆会 DataCloneError，摘要必须能过。
  class FakeView { constructor() { this.webContents = { isDestroyed: () => false } } }
  const record = {
    viewId: 'instance-view-7',
    target: { id: 'instance-7', title: '实例 7', url: 'http://127.0.0.1:41234/', status: 'running', managed: true, home: '/home/dsh', profile: 'default', version: '1.0.0' },
    view: new FakeView(),
    host: { kind: 'window', reveal() {} },
    loaded: 'http://127.0.0.1:41234/', localUrl: 'http://127.0.0.1:41234/', pageTitle: '实例 7',
    visible: true, surface: 'tab', ink: '', booting: false, epoch: 3, pendingSessionLink: '',
    lastActiveAt: 1_700_000_000_000, discarded: false,
  }
  assert.throws(() => structuredClone(record), /clone/i, '原始 record 本来就不该跨进程')

  const summary = instanceViewSummary(record)
  assert.deepEqual(structuredClone(summary), summary, '摘要必须能原样结构化克隆')
  assert.equal(summary.viewId, 'instance-view-7')
  assert.equal(summary.presentation, 'window')
  assert.equal(summary.targetId, 'instance-7')
  assert.equal(summary.visible, true)
  assert.equal(summary.booting, false)
})
