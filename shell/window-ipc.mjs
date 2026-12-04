/**
 * 外壳窗口 IPC 路由与标签右键菜单（不顶层 import electron 或核心 src/）。
 *
 * 所有来自渲染进程的 `window.ipc.postMessage` 都在这里按发送方（管理页、独立标签窗顶栏、
 * 本地空闲占位页）校验来源与 mainFrame 后再分派，其他 webContents 发来的消息一律丢弃。
 */
import { launchForView } from './instance-views.mjs'
import { launchActionRequest, parseTabAction } from './model.mjs'
import { managerTabSender } from './tab-detach.mjs'

/** 单条 IPC 消息的长度上限：渲染进程只发短命令或轻量 JSON，拦掉异常大报文。 */
export const MAX_IPC_MESSAGE_LENGTH = 64 * 1024

export function toggleMaximize(window) {
  if (window.isMaximized()) window.unmaximize()
  else window.maximize()
}

/**
 * 标签页 / 管理页的快捷键 → 标签操作。在主进程的 before-input-event 里判，不往远端页面注入脚本：
 * 远端页面不该能伪造这些操作，也不该因为我们的脚本吞掉它自己的按键。
 * ⌘R 只在标签页里接管（管理页的 ⌘R 由应用菜单的 Reload 处理）。
 */
export function shortcutAction(input, inTab) {
  if (input.type !== 'keyDown' || !(input.meta || input.control)) return null
  const key = input.key.toLowerCase()
  if (key === 'tab') return input.shift ? 'previous' : 'next'
  if (key === 'w') return 'close-active'
  if (key === 'r' && inTab) return 'reload'
  return null
}

/** 标签顶栏右键 / 按钮菜单：支持拆到新窗口或移到已有窗口，取消时补发结果回执解锁菜单。 */
export function showTabMenu({ id, request = null }, activeLabel = false, host, {
  Menu,
  getState,
  getTabs,
  tabHosts,
}) {
  const targetHost = host ?? getTabs()
  if (!targetHost?.detacher?.available(id)) {
    if (targetHost && request !== null) {
      targetHost.detachResult = { id, request, status: 'cancelled' }
      targetHost.render(false)
    }
    return
  }
  let chosen = false
  const en = getState().lang === 'en'
  const move = (destination) => {
    chosen = true
    targetHost.detacher.detach({ id, request, source: 'menu', destination })
  }
  const tabs = getTabs()
  const destinations = tabHosts().filter((target) => target !== targetHost)
  Menu.buildFromTemplate([{
    label: activeLabel ? (en ? 'Move Active Tab to New Window' : '将当前标签移到新窗口') : (en ? 'Move to New Window' : '移到新窗口'),
    enabled: targetHost.detacher.canCreateWindow(id),
    click: () => move(),
  }, ...destinations.map((destination) => ({
    label: destination === tabs ? (en ? 'Move to Launcher Window' : '移到启动器窗口')
      : `${en ? 'Move to' : '移到'} ${destination.window.getTitle()}`,
    click: () => move(destination),
  }))]).popup({
    window: targetHost.window,
    callback: () => {
      if (chosen || request === null) return
      targetHost.detachResult = { id, request, status: 'cancelled' }
      targetHost.render(false)
    },
  })
}

/** 处理来自独立标签窗顶栏或管理页标签条的消息。 */
export function handleTabMessage(host, message, {
  getTabDrag,
  startTabDrag,
  stopTabDrag,
  showManager,
  showTabMenu: openTabMenu,
}) {
  switch (message) {
    case 'minimize': host.window.minimize(); return
    case 'maximize': toggleMaximize(host.window); return
    case 'close': host.window.close(); return
    case 'manager': showManager(); return
    case 'internal-tabs-ready':
      if (getTabDrag()?.host === host) stopTabDrag()
      host.detacher.lastRequest = -1
      host.detachResult = null
      host.render(true)
      return
  }
  const action = parseTabAction(message)
  const tabDrag = getTabDrag()
  if (action?.action === 'tab-drag') {
    if (action.active) startTabDrag(host, action.id, action.deferred === true, action.grab, action.point)
    else if (tabDrag?.host === host && tabDrag.id === action.id) {
      // 旧非实时顶栏只有 detach-tab 表示肯定松手；普通 end 也可能是 Escape。
      if (!tabDrag.deferred && !action.live) { stopTabDrag(); return }
      if (action.cancel !== true) tabDrag.update(action.point)
      stopTabDrag(action.cancel === true, action)
    }
  } else if (action?.action === 'tab-drag-move') {
    if (tabDrag?.host === host && tabDrag.id === action.id) tabDrag.update(action.point)
  } else if (action?.action === 'detach-tab') {
    if (action.source === 'drag' && tabDrag?.host === host && tabDrag.id === action.id) {
      tabDrag.update()
      stopTabDrag(false, action)
    } else { host.detacher.detach(action); stopTabDrag() }
  } else if (action?.action === 'tab-menu') openTabMenu(action, false, host)
  else if (action) {
    if (tabDrag?.host === host && (action.action === 'overlay' && action.open
      || action.action === 'close-tab' && action.id === tabDrag.id)) stopTabDrag()
    host.action(action)
  }
}

/** 处理管理页发来的窗口操作、退出确认回答与内部标签页消息。 */
export function handleManagerMessage(message, {
  getMainWindow,
  getTabs,
  settleQuitConfirm,
  handleTabMessage: dispatchTabMessage,
}) {
  // 退出前确认框的回答（JSON）：和标签页操作共用这条通道，靠 action 区分
  if (message.startsWith('{')) {
    let value = null
    try { value = JSON.parse(message) } catch { /* 不是 JSON 就按原来的短命令走 */ }
    if (value?.action === 'quit-confirm') {
      settleQuitConfirm(value.ok === true)
      return
    }
  }
  const mainWindow = getMainWindow()
  switch (message) {
    // 三个平台的自绘窗口按钮共用原生窗口操作。
    case 'minimize': mainWindow?.minimize(); return
    case 'maximize': if (mainWindow) toggleMaximize(mainWindow); return
    // 走 close() 让窗口的 close 处理决定「隐藏到托盘还是退出」（Windows 的自绘关闭按钮也走这里）
    case 'close': mainWindow?.close(); return
    // 拖窗口走 CSS 的 -webkit-app-region（public/launcher.css 的 .electron-window header）：Chromium 没有
    // 「从页面里发起一次系统拖动」的接口，页面在 mousedown 时发的 drag 这里无事可做
    case 'drag': return
    default: return dispatchTabMessage(getTabs(), message)
  }
}

/** 处理本地空闲占位页（data: 页）发来的窄化消息：只认返回管理页与重新启动当前实例。 */
export function handleIdleMessage(record, message, {
  getState,
  showManager,
  trayAction,
}) {
  if (message === 'manager') {
    showManager()
    return
  }
  if (message !== 'launch') return
  const row = launchForView(record, getState().launches)
  const request = row && launchActionRequest(row, 'start')
  if (request) void trayAction(request)
  // 入口已被删除或改指其他实例时，不能误启动另一项。
  else showManager()
}

/** 按发送方 WebContents、mainFrame 与 URL 核验来源后分派 IPC 消息，其余一律丢弃。 */
export function registerIpcRouter({
  ipcMain,
  channel,
  isQuitting,
  getMainWindow,
  getTabs,
  getManagerUrl,
  getInstanceViews,
  tabHosts,
  handleManagerMessage: dispatchManagerMessage,
  handleTabMessage: dispatchTabMessage,
  handleIdleMessage: dispatchIdleMessage,
}) {
  const listener = (event, message) => {
    if (typeof message !== 'string' || message.length > MAX_IPC_MESSAGE_LENGTH) return
    // 移空源窗口和退出时仍可能收到已排队的呈现回执；销毁后的原生对象连 getter 也会抛错。
    if (isQuitting() || event.sender.isDestroyed() || !event.senderFrame) return
    const mainWindow = getMainWindow()
    const manager = mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents : null
    if (managerTabSender(event, manager, getManagerUrl())) return dispatchManagerMessage(message)
    const tabs = getTabs()
    const host = tabHosts().find((item) => item !== tabs && item.manager === event.sender
      && event.senderFrame === event.sender.mainFrame && event.senderFrame.url === item.chromeUrl)
    if (host) return dispatchTabMessage(host, message)
    const record = getInstanceViews()?.localSender(event)
    if (record) return dispatchIdleMessage(record, message)
  }
  ipcMain.on(channel, listener)
  return listener
}

/** 组装完整的窗口 IPC 控制器，供 shell/main.mjs 一次性接线。 */
export function createWindowIpc(deps) {
  const openTabMenu = (request, activeLabel = false, host = deps.getTabs()) => showTabMenu(request, activeLabel, host, deps)
  const dispatchTab = (host, message) => handleTabMessage(host, message, { ...deps, showTabMenu: openTabMenu })
  const dispatchManager = (message) => handleManagerMessage(message, { ...deps, handleTabMessage: dispatchTab })
  const dispatchIdle = (record, message) => handleIdleMessage(record, message, deps)
  const register = () => registerIpcRouter({
    ...deps,
    handleManagerMessage: dispatchManager,
    handleTabMessage: dispatchTab,
    handleIdleMessage: dispatchIdle,
  })
  return {
    showTabMenu: openTabMenu,
    handleManagerMessage: dispatchManager,
    handleTabMessage: dispatchTab,
    handleIdleMessage: dispatchIdle,
    register,
  }
}
