/**
 * dsh 标签页的预加载：暴露官方右侧栏浏览器需要的 `dshDesktop` 桥，以及官方 web profile
 * 拖拽/粘贴文件时用来取真实路径的 `__DSH_HOST_PATHS__`。
 *
 * 前者的接口与校验取自官方 DSH Desktop（MIT，Copyright (c) 2026 Anywhere Labs）的
 * `dsh-desktop-next/src/preload-browser.ts`；后者是同一份 `preload-app.cjs` 里的桥。
 * 都不暴露原始 IPC、Electron 对象或任何外壳通道。
 *
 * 必须是 CommonJS：沙盒里的预加载不支持 ESM。
 */
const { contextBridge, ipcRenderer, webUtils } = require('electron')

const IPC = {
  acquire: 'dsh-x:browser-acquire',
  release: 'dsh-x:browser-release',
  openRequested: 'dsh-x:browser-open-requested',
  shortcut: 'dsh-x:browser-shortcut',
  shortcutsRegister: 'dsh-x:browser-shortcuts-register',
  shortcutsUnregister: 'dsh-x:browser-shortcuts-unregister',
  shortcutsSet: 'dsh-x:browser-shortcuts-set',
  shortcutsList: 'dsh-x:browser-shortcuts-list',
  fileSave: 'dsh-x:file-save',
  clipboardImageRead: 'dsh-x:clipboard-image-read',
  fileDragPrepare: 'dsh-x:file-drag-prepare',
  fileDragCancel: 'dsh-x:file-drag-cancel',
  fileDragStart: 'dsh-x:file-drag-start',
  fileDragRelease: 'dsh-x:file-drag-release',
}

// 本机地址的主机名，和 model.mjs 的 LOOPBACK_HOSTS、browser-guests.mjs 的 isApplicationHost
// 是同一组：只有回环上的 dsh 页面能拿完整产品桥和真实路径。
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

// 迁移视图使用同一份预加载。只有本地占位页获得两个短命令，主进程还会核对
// WebContents、顶层 frame 和完整占位页 URL；远端 dsh 文档没有这个桥。
if (location.protocol === 'data:') {
  contextBridge.exposeInMainWorld('ipc', {
    postMessage(message) {
      if (message === 'launch' || message === 'manager') ipcRenderer.send('dsh-x:ipc', message)
    },
  })
}

/** Lease-scoped browser operations and one main-process event subscription per window. */
function createDesktopBrowserBridge() {
  const listeners = new Map()
  ipcRenderer.on(IPC.openRequested, (_event, request) => {
    if (typeof request !== 'object' || request === null || !('lease' in request) || !('url' in request)
      || typeof request.lease !== 'string' || typeof request.url !== 'string') return
    const callbacks = listeners.get(request.lease)
    if (callbacks === undefined) return
    for (const callback of [...callbacks]) {
      try { callback(request.url) }
      catch (error) { console.error('Desktop browser link handler failed', error) }
    }
  })
  return {
    acquire: (workspace) => ipcRenderer.invoke(IPC.acquire, workspace),
    release: (lease) => ipcRenderer.invoke(IPC.release, lease),
    onOpenRequested(lease, listener) {
      let callbacks = listeners.get(lease)
      if (callbacks === undefined) { callbacks = new Set(); listeners.set(lease, callbacks) }
      callbacks.add(listener)
      return () => {
        callbacks.delete(listener)
        if (callbacks.size === 0 && listeners.get(lease) === callbacks) listeners.delete(lease)
      }
    },
  }
}

/**
 * 右侧栏浏览器 guest 转发回来的快捷键桥（#93）：
 * - 不修改 `document.documentElement.dataset.platform`，避免触发 dsh 桌面端分支造成设置/聊天回归；
 * - 收到主进程转发的快捷键后先释放 `<webview>` 焦点，再先通知 `dshDesktop.keyboard.onShortcut` 订阅者；
 * - 若没有订阅者显式返回 `true` 消费该快捷键，则在宿主文档补发标准 `KeyboardEvent('keydown')`，
 *   让原生 dsh Web 运行时的 `document` / `window` 快捷键监听无缝接住。
 */
function createDesktopKeyboardBridge() {
  const listeners = new Set()

  function blurActiveWebview() {
    const doc = typeof document === 'object' && document !== null ? document : null
    const active = doc && doc.activeElement
    if (active && typeof active.tagName === 'string' && active.tagName.toUpperCase() === 'WEBVIEW'
      && typeof active.blur === 'function') {
      try { active.blur() } catch { /* 节点可能已卸载 */ }
    }
  }

  function dispatchDomShortcut(shortcut) {
    const doc = typeof document === 'object' && document !== null ? document : null
    const win = typeof window === 'object' && window !== null ? window : null
    const KeyboardEventCtor = typeof KeyboardEvent === 'function'
      ? KeyboardEvent
      : (win && typeof win.KeyboardEvent === 'function' ? win.KeyboardEvent : null)
    // 从 body 向上冒泡到 document 和 window，保证捕获/冒泡两阶段的全局快捷键监听都能收到且只收一次。
    const target = (doc && (doc.body || doc.documentElement || doc)) || win
    if (!KeyboardEventCtor || !target || typeof target.dispatchEvent !== 'function') return false
    const event = new KeyboardEventCtor('keydown', {
      key: shortcut.key,
      code: shortcut.code,
      keyCode: shortcut.keyCode,
      which: shortcut.keyCode,
      ctrlKey: shortcut.ctrlKey,
      metaKey: shortcut.metaKey,
      shiftKey: shortcut.shiftKey,
      altKey: shortcut.altKey,
      repeat: shortcut.repeat,
      bubbles: true,
      cancelable: true,
      composed: true,
    })
    return target.dispatchEvent(event)
  }

  ipcRenderer.on(IPC.shortcut, (_event, payload) => {
    if (typeof payload !== 'object' || payload === null
      || typeof payload.key !== 'string' || payload.key.length === 0
      || typeof payload.code !== 'string'
      || typeof payload.accelerator !== 'string' || payload.accelerator.length === 0) return
    const shortcut = {
      key: payload.key,
      code: payload.code,
      keyCode: typeof payload.keyCode === 'number' ? payload.keyCode : 0,
      ctrlKey: payload.ctrlKey === true,
      metaKey: payload.metaKey === true,
      shiftKey: payload.shiftKey === true,
      altKey: payload.altKey === true,
      repeat: payload.repeat === true,
      accelerator: payload.accelerator,
      source: typeof payload.source === 'string' ? payload.source : 'sidebar-browser',
      lease: typeof payload.lease === 'string' ? payload.lease : '',
    }
    blurActiveWebview()
    let handled = false
    for (const listener of [...listeners]) {
      try {
        if (listener({ ...shortcut }) === true) handled = true
      } catch (error) {
        console.error('Desktop keyboard shortcut handler failed', error)
      }
    }
    if (!handled) {
      try { dispatchDomShortcut(shortcut) }
      catch (error) { console.error('Desktop keyboard DOM dispatch failed', error) }
    }
  })

  return {
    onShortcut(listener) {
      if (typeof listener !== 'function') return () => {}
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    register: (shortcuts) => ipcRenderer.invoke(IPC.shortcutsRegister, Array.isArray(shortcuts) ? shortcuts : [shortcuts]),
    unregister: (shortcuts) => ipcRenderer.invoke(IPC.shortcutsUnregister, Array.isArray(shortcuts) ? shortcuts : [shortcuts]),
    setShortcuts: (shortcuts) => ipcRenderer.invoke(IPC.shortcutsSet, Array.isArray(shortcuts) ? shortcuts : []),
    list: () => ipcRenderer.invoke(IPC.shortcutsList),
  }
}

/** 原生「另存为 / 下载 / 复制原图」；真正的文件和图片读取在 shell/file-actions.mjs。 */
function createDesktopFileActionsBridge() {
  return {
    save: (request) => ipcRenderer.invoke(IPC.fileSave, request),
    readClipboardImage: (url) => ipcRenderer.invoke(IPC.clipboardImageRead, url),
  }
}

/** 原生拖出：临时文件与 startDrag 都在 shell/file-drag.mjs；这里只转发。 */
function createDesktopFileDragBridge() {
  return {
    prepare: (source, requestId) => ipcRenderer.invoke(IPC.fileDragPrepare, source, requestId),
    cancel: (requestId) => {
      ipcRenderer.invoke(IPC.fileDragCancel, requestId).catch(() => {})
    },
    start: (handle) => ipcRenderer.invoke(IPC.fileDragStart, handle),
    release: (handle) => {
      ipcRenderer.invoke(IPC.fileDragRelease, handle).catch(() => {})
    },
  }
}

// 官方 sidebar-browser 客户端只认 protocolVersion === 1 且带 browser 的载体；
// 没有这个对象它会静默回退到 iframe。keyboard 挂在同一对象上供宿主订阅或动态登记快捷键。
// 只有本机 dsh 页面拿完整产品桥；外部页面和 data: 停止页只留协议版本，避免它们执行
// 官方桌面端分支。guest webview 在 browser-guests.mjs 里会清掉预加载，也拿不到这些。
contextBridge.exposeInMainWorld('dshDesktop', isLoopbackDshPage()
  ? {
      protocolVersion: 1,
      browser: createDesktopBrowserBridge(),
      keyboard: createDesktopKeyboardBridge(),
      fileActions: createDesktopFileActionsBridge(),
      fileDrag: createDesktopFileDragBridge(),
    }
  : { protocolVersion: 1 })

function isLoopbackDshPage() {
  return (location.protocol === 'http:' || location.protocol === 'https:') && LOOPBACK_HOSTS.has(location.hostname)
}

/**
 * 官方账号 UI 的首次引导桥。官方桌面端由主进程通过 IPC 查 credential 元数据；
 * DSH-X 没有 desktop-host，直接在本机 dsh 页面里走同源的 settings/llm/credentials
 * RPC（和官方 welcome-backend 读的是同一组数据），查不到时按「没有可自动完成的
 * API key」处理，让用户仍可手动进设置配置，不能把引导页卡死。
 */
function createDesktopOnboardingBridge() {
  async function rpc(namespace, method, args = {}) {
    const fetchImpl = globalThis.fetch
    if (typeof fetchImpl !== 'function') throw new Error('fetch unavailable')
    const random = globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function'
      ? globalThis.crypto.randomUUID()
      : `rpc-${Date.now()}-${Math.random()}`
    const methodName = `${namespace}/${method}`
    const response = await fetchImpl(`/api/${methodName}`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId: random, method: methodName, payload: { args } }),
    })
    if (!response.ok) throw new Error(`dsh RPC ${methodName} HTTP ${response.status}`)
    const envelope = await response.json()
    if (!envelope || envelope.type !== 'server-response' || envelope.rpcId !== random || envelope.result?.ok !== true) {
      throw new Error(`dsh RPC ${methodName} failed`)
    }
    return envelope.result.value
  }

  function apiKeyRef(value) {
    return value && typeof value === 'object' && typeof value.apiKeyEnv === 'string' ? value.apiKeyEnv : ''
  }

  async function hasApiKey() {
    try {
      const settings = await rpc('settings', 'describe', {})
      const namespaces = Array.isArray(settings?.namespaces) ? settings.namespaces : []
      const refs = new Set()
      const official = namespaces.find((item) => item && item.ns === 'llm-deepseek')
      const officialRef = apiKeyRef(official?.value)
      if (officialRef) refs.add(officialRef)

      let providers = []
      try { providers = await rpc('llm', 'listConfigurableProviders', {}) } catch { /* 非必需，失败时只看官方 key */ }
      for (const provider of Array.isArray(providers) ? providers : []) {
        if (!provider || typeof provider.settingsNs !== 'string') continue
        let value = namespaces.find((item) => item && item.ns === provider.settingsNs)?.value
        for (const key of Array.isArray(provider.settingsPath) ? provider.settingsPath : []) {
          if (typeof key !== 'string' || value === null || value === undefined) {
            value = undefined
            break
          }
          value = value[key]
        }
        const ref = apiKeyRef(value)
        if (ref) refs.add(ref)
      }

      const all = [...refs]
      for (let offset = 0; offset < all.length; offset += 64) {
        const states = await rpc('credentials', 'describe', { refs: all.slice(offset, offset + 64) })
        if (states && Object.values(states).some((state) => state && state.configured === true)) return true
      }
      return false
    } catch {
      return false
    }
  }

  return {
    hasApiKey,
    // 官方用这个 IPC 把引导态的最小窗口放大；DSH-X 的窗口尺寸不跟引导态绑定，保持无操作即可。
    setActive() {},
  }
}

// 官方 web profile 的输入框用这个桥判断：拖入/粘贴的文件有真实路径时变成 `@路径` 引用，
// 文件夹变成目录引用；没有桥（旧行为）只能走上传，文件夹直接报「仅桌面端支持」。
// 只暴露 pathFor 一个函数；右侧栏 webview 的 guest 是另一块 WebContents，
// will-attach-webview 已把预加载清掉（browser-guests.mjs），拿不到这个桥。
// WSL 实例由外壳在建视图时传 `--dsh-x-wsl=<发行版>`（默认发行版是空串）；没有这个参数就是
// 本机实例。沙盒预加载 require 不了本地模块，换算只能写在这份文件里。
const WSL_ARG = '--dsh-x-wsl='
const wslArg = (Array.isArray(process.argv) ? process.argv : []).find((value) => typeof value === 'string' && value.startsWith(WSL_ARG))
const wslDistro = typeof wslArg === 'string' ? wslArg.slice(WSL_ARG.length) : null

/**
 * 把 Windows 路径换成 WSL 里的路径：WSL 里的 agent 拿到 C:\… 打不开。
 * - `C:\a\b` → `/mnt/c/a/b`（WSL 默认的 automount 位置；改过 automount root 的极少数人不管）。
 * - `\\wsl$\<发行版>\a`、`\\wsl.localhost\<发行版>\a` → `/a`，但只认本实例的发行版：
 *   别的发行版里的文件在这个发行版里没有对应路径，硬换会指到同名的另一个文件，原样交回更安全；
 *   实例用的是默认发行版（名字不知道）时照换。
 * - 其他 UNC（网络共享）WSL 里也没有对应位置，原样交回。
 */
function toWslPath(value, distro) {
  let text = String(value || '').replace(/\\/g, '/')
  // \\?\C:\… 是长路径前缀，去掉后就是普通盘符路径
  if (/^\/\/\?\/[A-Za-z]:/.test(text)) text = text.slice(4)
  const drive = /^([A-Za-z]):(?:\/(.*))?$/.exec(text)
  if (drive) {
    const rest = (drive[2] || '').replace(/\/+$/, '')
    return rest ? `/mnt/${drive[1].toLowerCase()}/${rest}` : `/mnt/${drive[1].toLowerCase()}`
  }
  const unc = /^\/\/wsl(?:\$|\.localhost)\/([^/]+)(?:\/(.*))?$/i.exec(text)
  if (unc && (!distro || unc[1].toLowerCase() === distro.toLowerCase())) {
    return '/' + (unc[2] || '').replace(/\/+$/, '')
  }
  return String(value || '')
}

if (isLoopbackDshPage()) {
  contextBridge.exposeInMainWorld('__DSH_HOST_PATHS__', {
    pathFor(file) {
      let path = ''
      try { path = webUtils.getPathForFile(file) } catch { return '' }
      return wslDistro === null || !path ? path : toWslPath(path, wslDistro)
    },
  })
  contextBridge.exposeInMainWorld('dshOnboarding', createDesktopOnboardingBridge())
}
