/**
 * 外壳侧的权限门控、页面下载接管、右侧栏浏览器 IPC 与浏览器分区清理。
 *
 * 所有 Electron 对象均通过参数注入（不顶层 import electron，也不 import 核心 src/），
 * 方便在纯 Node 单测里直接覆盖回环校验、媒体弹窗与分区清理语义。
 */
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { clickTarget, dialogOptions, notificationDecision, notifyThrottled } from './desktop.mjs'
import { isLoopbackUrl } from './model.mjs'

/** dsh 页面能申请的权限：只放行本机地址的麦克风 / 摄像头（询问用户），其余一律拒绝。 */
export const MEDIA_PERMISSION = 'media'

/**
 * 桌面通知与原生对话框桥接（外壳侧）：供主进程任务提醒、自动更新提醒与 /api/desktop/* 插件 API 共用。
 */
export function createDesktopBridge({
  Notification,
  dialog,
  getPrefs,
  getState,
  getMainWindow,
  showManager,
  openLink,
  now = () => Date.now(),
}) {
  /** 上一条插件通知的时间戳；500ms 内的重复请求直接丢掉（见 shell/desktop.mjs）。 */
  let pluginNotifyAt = 0

  /**
   * 桌面通知（任务失败 / 意外退出 / 更新就绪 / 插件请求）。`taskSwitch` 只管外壳自己的
   * 任务提醒：插件通知不受「任务通知」开关控制（插件装不装、开不开归 dsh 插件页）。
   * notificationSound 关掉只是静音，不影响通知本身。
   *
   * 返回是否真的弹出来了：插件那条路由要把「系统没有通知服务」告诉调用方。
   */
  function showNotification({ title, body, silent = !getPrefs().notificationSound, onClick = null, taskSwitch = true }) {
    if ((taskSwitch && !getPrefs().taskNotifications) || !Notification.isSupported()) return false
    try {
      // 不传 icon：Windows 会把 icon 画成正文里一大块方图，和系统通知的标题栏图标重复。
      // 应用图标只在通知标题栏出现（由 AUMID / 快捷方式决定），正文留给文字。
      const notification = new Notification({ title, body, silent })
      if (onClick) notification.on('click', onClick)
      notification.show()
      return true
    } catch {
      // 系统没有通知服务（Linux 缺后端等）时安静跳过
      return false
    }
  }

  /** 外壳自己的任务通知：点一下回到管理页。 */
  function notifyUser(title, body) {
    showNotification({ title, body, onClick: () => showManager() })
  }

  /**
   * 插件通过 /api/desktop/notify 发来的通知。开关、声音、节流都在这里定：
   * 插件只能把通知关小（silent），不能打开用户关掉的提示音。
   * 返回结构直接拼进 HTTP 响应，不能抛——一条通知失败不该变成插件的 500。
   */
  function desktopNotify(payload) {
    const decision = notificationDecision(payload, getPrefs())
    if (!decision.enabled) return { shown: false, reason: 'disabled' }
    if (!Notification.isSupported()) return { shown: false, reason: 'unsupported' }
    const current = now()
    if (notifyThrottled(pluginNotifyAt, current)) return { shown: false, reason: 'throttled' }
    const url = clickTarget(payload.url)
    const shown = showNotification({
      title: payload.title,
      body: payload.body,
      silent: decision.silent,
      // 插件通知不跟「任务通知」开关走：那个开关只管外壳自己的实例提醒
      taskSwitch: false,
      // 点击通知：有地址就去那个地址（本机地址仍按设置进标签 / 独立窗口），没有就回管理页
      onClick: url ? () => openLink(url) : () => showManager(),
    })
    if (shown) pluginNotifyAt = current
    return shown ? { shown: true } : { shown: false, reason: 'unsupported' }
  }

  /**
   * 插件的系统对话框。父窗口只在管理页真的可见时挂——窗口藏在托盘后面时，
   * macOS 的 sheet 会挂在一个看不见的窗口上，用户只会觉得「没反应」。
   */
  async function desktopDialog(request) {
    const options = dialogOptions(request)
    if (!options) throw new Error('不认识的对话框类型')
    if (request.kind === 'message' && !options.message) throw new Error('对话框要有 message')
    const mainWindow = getMainWindow()
    const owner = mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() ? mainWindow : null
    if (request.kind === 'open') {
      const result = await (owner ? dialog.showOpenDialog(owner, options) : dialog.showOpenDialog(options))
      return { canceled: result.canceled === true, paths: result.filePaths || [] }
    }
    if (request.kind === 'save') {
      const result = await (owner ? dialog.showSaveDialog(owner, options) : dialog.showSaveDialog(options))
      return { canceled: result.canceled === true, path: result.filePath || '' }
    }
    const result = await (owner ? dialog.showMessageBox(owner, options) : dialog.showMessageBox(options))
    return { response: result.response }
  }

  /**
   * 核心（server.js）在实例启动失败 / 意外退出时调过来；文案在这里按界面语言拼。
   *
   * 正常启动不发通知：用户点了「启动」就会看到进度页和窗口，再弹一条「已就绪」只是噪音。
   * 只有失败和意外退出——用户不在看的时候——才值得打断。
   */
  function notifyInstance(event) {
    const en = getState().lang === 'en'
    const label = event.name || [event.profile, event.version].filter(Boolean).join(' · ') || 'DSH'
    const code = event.code === undefined || event.code === null ? '' : ` (code ${event.code})`
    if (event.kind === 'failed') {
      notifyUser(en ? 'DSH failed to start' : 'DSH 启动失败', en ? `${label} exited during startup${code}.` : `${label} 在启动阶段退出${code}。`)
      return
    }
    if (event.kind === 'exited') {
      notifyUser(en ? 'DSH exited' : 'DSH 已退出', en ? `${label} stopped unexpectedly${code}.` : `${label} 意外退出${code}。`)
    }
  }

  return {
    showNotification,
    notifyUser,
    desktopNotify,
    desktopDialog,
    notifyInstance,
  }
}

/**
 * 权限：dsh 的语音输入要麦克风。只放行本机地址的 media 请求，并用原生对话框问一次；
 * 通知按设置里的「任务通知」开关放行；其余权限（地理位置……）一律拒绝——这些页面都是本机工具，不需要。
 */
export function installPermissionHandlers({
  session,
  BrowserWindow,
  dialog,
  getPrefs,
  getState,
  getMainWindow,
}) {
  const ses = session.defaultSession
  ses.setPermissionRequestHandler((contents, permission, callback, details) => {
    const origin = details?.requestingUrl || contents.getURL()
    // 复制按钮（诊断信息等）走异步剪贴板 API，Chromium 会请求这个权限；
    // 一律拒绝的话 writeText 直接失败，页面只能退回「选中再复制」那条死路
    if (permission === 'clipboard-sanitized-write' && isLoopbackUrl(origin)) {
      callback(true)
      return
    }
    // 通知：dsh 页面 / 插件要发桌面通知时按「任务通知」开关放行。
    // 关掉时一律拒绝，页面会退回它自己的页面内提示——和浏览器里「不允许通知」一个效果。
    if (permission === 'notifications' && isLoopbackUrl(origin)) {
      callback(getPrefs().taskNotifications === true)
      return
    }
    if (permission !== MEDIA_PERMISSION || !isLoopbackUrl(origin)) {
      callback(false)
      return
    }
    const camera = details?.mediaTypes?.includes('video')
    const en = getState().lang === 'en'
    const device = en ? (camera ? 'camera' : 'microphone') : (camera ? '摄像头' : '麦克风')
    const host = new URL(origin).origin
    const mainWindow = getMainWindow()
    const owner = BrowserWindow.fromWebContents(contents) || (mainWindow && !mainWindow.isDestroyed() ? mainWindow : null)
    const boxOptions = {
      type: 'question',
      buttons: en ? ['Allow', 'Deny'] : ['允许', '拒绝'],
      defaultId: 1,
      cancelId: 1,
      message: en ? `${host} wants to use your ${device}.` : `${host} 请求使用${device}。`,
      detail: en ? 'Allow access?' : '是否允许？',
    }
    ;(owner ? dialog.showMessageBox(owner, boxOptions) : dialog.showMessageBox(boxOptions))
      .then(({ response }) => callback(response === 0), () => callback(false))
  })
}

/**
 * 页面里的下载（导出日志等）：Electron 不会自己存文件，没人接管 will-download 时下载会被
 * 静默丢掉（浏览器版没这问题）。
 *
 * 只保留 Electron 自己那一次保存框：这里不弹 showSaveDialog，只给它设置建议路径——
 * 自己弹一个的同时，Electron 看到没设 savePath 还会再弹默认框，结果一次导出两个框。
 * 完成/失败在页面上给个提示。
 */
export function installDownloadHandler({ session, app, getState, getMainWindow }) {
  session.defaultSession.on('will-download', (_event, item) => {
    // fileActions 发起的下载自己接管（直接存 Downloads 或「另存为」并把路径回给页面），
    // 通用下载处理不能再给它弹一次保存框、发一条管理页提示。
    const source = item.getURLChain?.()[0] || item.getURL?.() || ''
    try {
      if (new URL(source).hash.startsWith('#dsh-x-download=')) return
    } catch { /* 没有 URL 的下载仍按原逻辑走 */ }
    const en = getState().lang === 'en'
    const filename = item.getFilename() || 'dsh-x-download'
    try {
      item.setSaveDialogOptions({
        title: en ? 'Save file' : '另存为',
        defaultPath: join(app.getPath('downloads'), filename),
      })
    } catch { /* 设置建议路径失败不影响默认保存框 */ }
    item.once('done', (_doneEvent, status) => {
      const mainWindow = getMainWindow()
      const target = mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents : null
      if (!target) return
      const filePath = item.getSavePath()
      const message = status === 'completed' ? (en ? `Saved to ${filePath}` : `已保存到 ${filePath}`)
        : status === 'cancelled' ? '' : (en ? 'Download failed' : '下载失败')
      // 只往管理页发 notify，避免在 dsh 标签页里调用不存在或重名的全局 notify
      if (message) target.executeJavaScript(`typeof notify === 'function' && notify(${JSON.stringify(message)})`).catch(() => {})
    })
  })
}

/**
 * 右侧栏浏览器：只接受已绑定的 dsh 标签页发来的 acquire/release。
 * 页面侧拿不到原始 IPC——preload-browser.cjs 只代理这三个操作，租约和 partition 都在主进程核。
 */
export function installBrowserGuestIpc({ ipcMain, browserGuests, browserGuestOwners, browserIpc }) {
  ipcMain.handle(browserIpc.acquire, (event, workspace) => {
    if (!browserGuestOwners.has(event.sender)) throw new Error('desktop browser: unknown owner')
    return browserGuests.acquire(event.sender, workspace)
  })
  ipcMain.handle(browserIpc.release, (event, lease) => {
    if (!browserGuestOwners.has(event.sender)) return
    return browserGuests.release(event.sender, lease)
  })
}

/**
 * 内置浏览器的分区名。分区按 workspace 哈希活到进程退出，进程里只装得下这次用过的；
 * 以前跑过、这次还没开的分区只在磁盘上（userData/Partitions），清理时两边都要算上。
 */
export function browserPartitionNames({ browserGuests, app, readdirSyncImpl = readdirSync }) {
  const names = new Set()
  for (const partition of browserGuests.partitions.values()) {
    names.add(partition.replace(/^persist:/, ''))
  }
  try {
    for (const entry of readdirSyncImpl(join(app.getPath('userData'), 'Partitions'), { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name.startsWith('dsh-sidebar-browser-')) names.add(entry.name)
    }
  } catch { /* 还没建过任何浏览器分区 */ }
  return [...names]
}

/**
 * 清理内置浏览器的数据（设置页「浏览器数据」两个按钮）。
 * - cache：HTTP 缓存 + Cache Storage / Service Worker，Cookie 和站点数据留着（登录态不丢）
 * - all：连 Cookie、localStorage、IndexedDB 一起清（页面写着的会再写回，说明里写「不可撤销」）
 */
export async function clearBrowserData(scope, { session, browserGuests, app, readdirSyncImpl = readdirSync }) {
  const names = browserPartitionNames({ browserGuests, app, readdirSyncImpl })
  for (const name of names) {
    const browserSession = session.fromPartition(`persist:${name}`)
    if (scope === 'all') {
      await browserSession.clearStorageData()
      await browserSession.clearAuthCache()
    } else {
      await browserSession.clearStorageData({ storages: ['cachestorage', 'serviceworkers'] })
    }
    await browserSession.clearCache()
  }
  return { partitions: names.length }
}
