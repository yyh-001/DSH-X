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
