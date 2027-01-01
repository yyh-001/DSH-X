/**
 * Electron 主进程侧的后端进程代理（对接 shell/server-worker.mjs）。
 *
 * 对 shell/main.mjs 暴露与 src/server.js 同形的接口：
 * - startServer() / shutdown() / setHost(host) / trayStateText() / inspectActiveTasks()
 * - 额外提供 pushDesktopInfo(info) 与 isUtilityProcess 标记
 *
 * 不顶层 import electron，通过参数注入 utilityProcess，保持纯 Node 可单测。
 */
import { fileURLToPath } from 'node:url'
import { deserializeError, serializeError } from './server-worker.mjs'

const DEFAULT_WORKER_PATH = fileURLToPath(new URL('./server-worker.mjs', import.meta.url))

function resolveHostMethod(host, path) {
  if (!host || typeof path !== 'string') return null
  const parts = path.split('.')
  let target = host
  let parent = null
  for (const part of parts) {
    if (!target || typeof target !== 'object') return null
    parent = target
    target = target[part]
  }
  if (typeof target !== 'function') return null
  return (...args) => target.apply(parent, args)
}

/**
 * 创建基于 Electron utilityProcess（或测试替身）的后端服务代理。
 *
 * @param {{
 *   coreDir: string,
 *   utilityProcess?: { fork: Function },
 *   workerPath?: string,
 *   env?: Record<string, string>,
 *   execArgv?: string[],
 *   createChild?: () => any,
 *   onUnexpectedExit?: (code: number) => void,
 * }} options
 */
export function createUtilityServerBridge({
  coreDir,
  utilityProcess,
  workerPath = DEFAULT_WORKER_PATH,
  env = process.env,
  execArgv,
  createChild,
  onUnexpectedExit,
}) {
  let child = null
  let hostRef = null
  let unsubscribeShellUpdate = null
  let nextRpcId = 1
  const pendingRpcs = new Map()
  let cachedTrayText = ''
  let hasTrayStateText = true
  let hasInspectActiveTasks = true
  let shuttingDown = false
  let initialized = false

  function rejectAllPending(reason) {
    const err = reason instanceof Error ? reason : new Error(String(reason || 'server worker exited'))
    for (const pending of pendingRpcs.values()) {
      pending.reject(err)
    }
    pendingRpcs.clear()
  }

  /**
   * 投递成功与否必须回传给调用方：除了「子进程已退」，返回值里夹着 Electron 对象时
   * 结构化克隆会抛 DataCloneError。静默吞掉就等于对端永远等不到回应（#175 的 /api/open 挂起）。
   */
  function post(msg) {
    if (!child) return false
    try {
      child.postMessage(msg)
      return true
    } catch {
      return false
    }
  }

  function rpc(method, args = []) {
    return new Promise((resolve, reject) => {
      if (!child) {
        reject(new Error(`server worker not running (${method})`))
        return
      }
      const id = nextRpcId++
      pendingRpcs.set(id, { resolve, reject })
      // 请求根本没发出去就别把 pending 留在表里等一个不会来的 rpc-res。
      if (!post({ type: 'rpc', id, method, args })) {
        pendingRpcs.delete(id)
        reject(new Error(`Failed to post ${method} to the server worker (message not cloneable)`))
      }
    })
  }

  async function handleHostCall(id, path, args = []) {
    try {
      const fn = resolveHostMethod(hostRef, path)
      if (!fn) throw new Error(`Host method unavailable: ${path}`)
      const value = await fn(...args)
      // 值投递失败（多半是外壳把 Electron 对象带回来了）时降级成明确的错误响应，绝不让核心侧挂着。
      if (!post({ type: 'host-res', id, ok: true, value })) {
        throw new Error(`Host method returned a value that cannot be cloned across processes: ${path}`)
      }
    } catch (error) {
      post({ type: 'host-res', id, ok: false, error: serializeError(error) })
    }
  }

  function handleChildMessage(raw) {
    const msg = raw && typeof raw === 'object' && 'data' in raw && !('type' in raw) ? raw.data : raw
    if (!msg || typeof msg !== 'object') return

    if (msg.type === 'rpc-res') {
      const pending = pendingRpcs.get(msg.id)
      if (!pending) return
      pendingRpcs.delete(msg.id)
      if (msg.ok) pending.resolve(msg.value)
      else pending.reject(deserializeError(msg.error))
      return
    }

    if (msg.type === 'host-call') {
      void handleHostCall(msg.id, msg.path, msg.args)
      return
    }

    if (msg.type === 'host-event') {
      if (msg.name === 'state-changed') {
        if (typeof msg.trayText === 'string') cachedTrayText = msg.trayText
        try { hostRef?.onStateChanged?.() } catch { /* 外壳状态回调异常不击穿通信循环 */ }
      } else if (msg.name === 'notify') {
        try { hostRef?.notify?.(msg.payload) } catch { /* ignore */ }
      } else if (msg.name === 'exit') {
        try { hostRef?.exit?.(msg.payload) } catch { /* ignore */ }
      } else if (msg.name === 'relaunch') {
        try { hostRef?.relaunch?.() } catch { /* ignore */ }
      }
    }
  }

  function spawnChild() {
    if (child) return child
    if (typeof createChild === 'function') {
      child = createChild()
    } else {
      if (!utilityProcess || typeof utilityProcess.fork !== 'function') {
        throw new Error('Electron utilityProcess.fork is unavailable')
      }
      child = utilityProcess.fork(workerPath, [], {
        env: { ...env },
        ...(Array.isArray(execArgv) ? { execArgv } : {}),
        serviceName: 'DSH-X Core Server',
        stdio: 'inherit',
      })
    }
    if (typeof child.on === 'function') {
      child.on('message', handleChildMessage)
      child.on('exit', (code) => {
        const unexpected = !shuttingDown
        child = null
        initialized = false
        rejectAllPending(new Error(`DSH-X core server exited (code=${code})`))
        if (unexpected && typeof onUnexpectedExit === 'function') {
          try { onUnexpectedExit(code) } catch { /* ignore */ }
        }
      })
    } else if (typeof child.addEventListener === 'function') {
      child.addEventListener('message', handleChildMessage)
    }
    if (typeof child.start === 'function') child.start()
    return child
  }

  function killChild() {
    const proc = child
    child = null
    initialized = false
    if (unsubscribeShellUpdate) {
      try { unsubscribeShellUpdate() } catch { /* ignore */ }
      unsubscribeShellUpdate = null
    }
    if (proc) {
      try {
        if (typeof proc.kill === 'function') proc.kill()
        else if (typeof proc.close === 'function') proc.close()
      } catch { /* ignore */ }
    }
  }

  async function init() {
    if (initialized) return
    spawnChild()
    try {
      const caps = await rpc('init', [{ coreDir }])
      hasTrayStateText = Boolean(caps?.hasTrayStateText)
      hasInspectActiveTasks = Boolean(caps?.hasInspectActiveTasks)
      initialized = true
    } catch (error) {
      killChild()
      throw error
    }
  }

  async function startServer() {
    if (!initialized) await init()
    try {
      const result = await rpc('startServer')
      if (typeof result?.trayText === 'string') cachedTrayText = result.trayText
      return result?.url || ''
    } catch (error) {
      // 启动失败（如 EALREADY 或环境错误）立刻收掉空子进程，不留孤儿。
      shuttingDown = true
      killChild()
      shuttingDown = false
      throw error
    }
  }

  function setHost(host) {
    hostRef = host || null
    if (unsubscribeShellUpdate) {
      try { unsubscribeShellUpdate() } catch { /* ignore */ }
      unsubscribeShellUpdate = null
    }
    if (!hostRef || !child) return

    const desktopInfo = typeof hostRef.desktop?.info === 'function' ? hostRef.desktop.info() : null
    const shellUpdateState = typeof hostRef.shellUpdate?.state === 'function' ? hostRef.shellUpdate.state() : null

    if (typeof hostRef.onShellUpdateState === 'function') {
      unsubscribeShellUpdate = hostRef.onShellUpdateState((snapshot) => {
        post({ type: 'event', name: 'shell-update-snapshot', payload: snapshot })
      })
    }

    const caps = {
      presentInstance: typeof hostRef.presentInstance === 'function',
      confirmTaskRisk: typeof hostRef.confirmTaskRisk === 'function',
      shellUpdate: Boolean(hostRef.shellUpdate),
      desktop: Boolean(hostRef.desktop),
      browser: Boolean(hostRef.browser),
    }

    void rpc('bindHost', [{ caps, desktopInfo, shellUpdateState }]).then((res) => {
      if (typeof res?.trayText === 'string') cachedTrayText = res.trayText
    }).catch(() => {})
  }

  function pushDesktopInfo(info) {
    if (!child || !info) return
    post({ type: 'event', name: 'desktop-info', payload: info })
  }

  async function inspectActiveTasks(options) {
    if (!hasInspectActiveTasks || !child) return null
    return await rpc('inspectActiveTasks', options !== undefined ? [options] : [])
  }

  async function shutdown() {
    if (shuttingDown) return
    shuttingDown = true
    try {
      if (child) {
        await Promise.race([
          rpc('shutdown').catch(() => {}),
          new Promise((resolve) => setTimeout(resolve, 6000)),
        ])
      }
    } finally {
      killChild()
    }
  }

  const bridge = {
    isUtilityProcess: true,
    init,
    startServer,
    setHost,
    shutdown,
    pushDesktopInfo,
    inspectActiveTasks,
    trayStateText() {
      return hasTrayStateText ? cachedTrayText : ''
    },
  }
  return bridge
}
