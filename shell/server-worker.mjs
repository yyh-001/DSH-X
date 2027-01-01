/**
 * DSH-X 后端独立进程入口（运行在 Electron utilityProcess 中）。
 *
 * 为什么要拆进程：
 * src/server.js 包含大量目录扫描、环境探测、整合包读写等同步与重 IO 逻辑，
 * 过去直接 import 进 Electron 主进程共用事件循环，后端一忙窗口拖拽、托盘和 IPC 就一起卡死。
 * 拆进 utilityProcess 后：
 * - 复用 Electron 内置 Node，不增加任何安装包体积；
 * - 主进程只负责窗口、托盘、快捷键与原生桥，事件循环彻底隔离；
 * - 通过结构化克隆的 parentPort 消息与主进程双向通信，同时把 trayStateText /
 *   shellUpdateState / desktopInfo 做成推式快照缓存，保持原有同步读语义 0 阻塞。
 *
 * 本模块不顶层 import electron，导出 attachServerWorker 供纯 Node 单测直接用 MessageChannel 验证。
 */
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/** 保留启动错误关键字段（如 EALREADY 的 code/port，以及环境错误的 errno/path），供主进程精确分流。 */
export function serializeError(error) {
  if (!error || typeof error !== 'object') {
    return { name: 'Error', message: String(error || 'Unknown error'), stack: '' }
  }
  const out = {
    name: String(error.name || 'Error'),
    message: String(error.message || ''),
    stack: typeof error.stack === 'string' ? error.stack : '',
  }
  for (const key of ['code', 'port', 'errno', 'syscall', 'path', 'status', 'statusCode']) {
    if (error[key] !== undefined) out[key] = error[key]
  }
  return out
}

export function deserializeError(payload) {
  const err = new Error(payload?.message || 'Worker RPC failed')
  if (payload?.name) err.name = payload.name
  if (payload?.stack) err.stack = payload.stack
  for (const key of ['code', 'port', 'errno', 'syscall', 'path', 'status', 'statusCode']) {
    if (payload?.[key] !== undefined) err[key] = payload[key]
  }
  return err
}

/**
 * 将后端 worker 协议挂到给定通信端口（Electron parentPort 或 Node MessagePort）。
 * 支持通过 importServer 注入桩实现，便于单测在不启真实 HTTP 服务的情况下验证完整协议。
 */
export function attachServerWorker(port, { importServer } = {}) {
  let core = null
  let nextHostCallId = 1
  const pendingHostCalls = new Map()
  const shellUpdateListeners = new Set()
  let cachedShellUpdateState = null
  let cachedDesktopInfo = null
  let disposed = false

  const loadCore = importServer || (async (coreDir) => {
    return await import(pathToFileURL(join(coreDir, 'server.js')).href)
  })

  /**
   * 与主进程侧对称：投递失败要么是端口已关，要么是消息里有结构化克隆不掉的值。
   * 交回 false 让调用方降级成错误响应，绝不静默吞掉——吞掉就等于对面永久挂在 pending 上（#175）。
   */
  function post(msg) {
    if (disposed) return false
    try {
      port.postMessage(msg)
      return true
    } catch {
      return false
    }
  }

  function callHost(path, args = []) {
    return new Promise((resolve, reject) => {
      if (disposed) {
        reject(new Error('server worker port closed'))
        return
      }
      const id = nextHostCallId++
      pendingHostCalls.set(id, { resolve, reject })
      // 请求发不出去就当场 reject 并清掉 pending，不留一个等不到回应的条目。
      if (!post({ type: 'host-call', id, path, args })) {
        pendingHostCalls.delete(id)
        reject(new Error(`Failed to post host call to the main process: ${path}`))
      }
    })
  }

  function safeTrayText() {
    try {
      return typeof core?.trayStateText === 'function' ? core.trayStateText() : ''
    } catch {
      return ''
    }
  }

  function buildHostProxy(caps = {}) {
    const proxy = {
      onWake: () => callHost('onWake'),
      openTab: (target) => callHost('openTab', [target]),
      openWindow: (url) => callHost('openWindow', [url]),
      onStateChanged: () => {
        // 状态变化时同步带上最新 trayStateText，主进程收到后直接更新本地缓存并触发刷新，0 阻塞。
        post({ type: 'host-event', name: 'state-changed', trayText: safeTrayText() })
      },
      exit: (code) => {
        post({ type: 'host-event', name: 'exit', payload: code })
      },
      relaunch: () => {
        post({ type: 'host-event', name: 'relaunch' })
      },
      notify: (event) => {
        post({ type: 'host-event', name: 'notify', payload: event })
      },
    }

    if (caps.presentInstance) {
      proxy.presentInstance = (target, options) => callHost('presentInstance', [target, options])
    }
    if (caps.confirmTaskRisk) {
      proxy.confirmTaskRisk = (request) => callHost('confirmTaskRisk', [request])
    }
    if (caps.shellUpdate) {
      proxy.shellUpdate = {
        state: () => cachedShellUpdateState,
        check: (options) => callHost('shellUpdate.check', [options]),
        waitForCheck: (timeoutMs) => callHost('shellUpdate.waitForCheck', [timeoutMs]),
        download: () => callHost('shellUpdate.download'),
        install: () => callHost('shellUpdate.install'),
      }
      proxy.onShellUpdateState = (listener) => {
        if (typeof listener !== 'function') return () => {}
        shellUpdateListeners.add(listener)
        return () => { shellUpdateListeners.delete(listener) }
      }
    }
    if (caps.desktop) {
      proxy.desktop = {
        info: () => cachedDesktopInfo || { theme: 'dark', versions: { shell: '', electron: '' } },
        notify: (payload) => callHost('desktop.notify', [payload]),
        open: (payload) => callHost('desktop.open', [payload]),
        reveal: (payload) => callHost('desktop.reveal', [payload]),
        clipboard: (payload) => callHost('desktop.clipboard', [payload]),
        dialog: (payload) => callHost('desktop.dialog', [payload]),
      }
    }
    if (caps.browser) {
      proxy.browser = {
        clearCache: () => callHost('browser.clearCache'),
        clearAll: () => callHost('browser.clearAll'),
      }
    }
    return proxy
  }

  async function handleRpc(id, method, args = []) {
    try {
      let value
      if (method === 'init') {
        const [{ coreDir, desktopInfo, shellUpdateState } = {}] = args
        if (desktopInfo) cachedDesktopInfo = desktopInfo
        if (shellUpdateState) cachedShellUpdateState = shellUpdateState
        core = await loadCore(coreDir)
        value = {
          hasTrayStateText: typeof core?.trayStateText === 'function',
          hasInspectActiveTasks: typeof core?.inspectActiveTasks === 'function',
        }
      } else if (method === 'startServer') {
        if (!core) throw new Error('server core not initialized')
        const url = await core.startServer()
        value = { url, trayText: safeTrayText() }
      } else if (method === 'bindHost') {
        if (!core) throw new Error('server core not initialized')
        const [{ caps, desktopInfo, shellUpdateState } = {}] = args
        if (desktopInfo) cachedDesktopInfo = desktopInfo
        if (shellUpdateState) cachedShellUpdateState = shellUpdateState
        if (typeof core.setHost === 'function') {
          core.setHost(buildHostProxy(caps))
        }
        value = { trayText: safeTrayText() }
      } else if (method === 'trayStateText') {
        value = safeTrayText()
      } else if (method === 'inspectActiveTasks') {
        if (typeof core?.inspectActiveTasks === 'function') {
          value = await core.inspectActiveTasks(...args)
        } else {
          value = null
        }
      } else if (method === 'shutdown') {
        if (typeof core?.shutdown === 'function') {
          await core.shutdown()
        }
        value = true
      } else {
        throw new Error(`Unknown worker RPC method: ${method}`)
      }
      // 返回值克隆不过去就回明确的错误响应，否则主进程的 rpc() 永远挂在 pending 上（#175）。
      if (!post({ type: 'rpc-res', id, ok: true, value })) {
        throw new Error(`RPC result cannot be cloned across processes: ${method}`)
      }
    } catch (error) {
      post({ type: 'rpc-res', id, ok: false, error: serializeError(error) })
    }
  }

  function onMessage(raw) {
    // Electron parentPort 传 { data }，Node MessagePort 直接传消息对象，两者统一兼容。
    const msg = raw && typeof raw === 'object' && 'data' in raw && !('type' in raw) ? raw.data : raw
    if (!msg || typeof msg !== 'object') return

    if (msg.type === 'rpc') {
      void handleRpc(msg.id, msg.method, msg.args)
      return
    }
    if (msg.type === 'host-res') {
      const pending = pendingHostCalls.get(msg.id)
      if (!pending) return
      pendingHostCalls.delete(msg.id)
      if (msg.ok) pending.resolve(msg.value)
      else pending.reject(deserializeError(msg.error))
      return
    }
    if (msg.type === 'event') {
      if (msg.name === 'shell-update-snapshot') {
        cachedShellUpdateState = msg.payload
        for (const listener of shellUpdateListeners) {
          try { listener(msg.payload) } catch { /* 单个订阅者异常不影响其他监听 */ }
        }
      } else if (msg.name === 'desktop-info') {
        cachedDesktopInfo = msg.payload
      }
    }
  }

  function dispose() {
    if (disposed) return
    disposed = true
    for (const pending of pendingHostCalls.values()) {
      pending.reject(new Error('server worker disposed'))
    }
    pendingHostCalls.clear()
    shellUpdateListeners.clear()
  }

  if (typeof port.on === 'function') {
    port.on('message', onMessage)
    port.on('close', dispose)
  } else if (typeof port.addEventListener === 'function') {
    port.addEventListener('message', onMessage)
  }
  if (typeof port.start === 'function') port.start()

  return { dispose }
}

// 作为 Electron utilityProcess 独立入口运行时自动挂接 process.parentPort。
if (process.parentPort) {
  attachServerWorker(process.parentPort)
}
