// 必须是第一个 import：它在核心（server.js）求值之前补好 PATH 和外壳标记（见 env.mjs）
import { APP_DIR } from './env.mjs'
import { BrowserWindow, Menu, Notification, Tray, WebContentsView, app, clipboard, dialog, ipcMain, nativeImage, nativeTheme, net, powerMonitor, powerSaveBlocker, screen, session, shell, systemPreferences, utilityProcess } from 'electron'
import { appendFileSync, existsSync, readFileSync, rmSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BrowserTabs } from './tabs.mjs'
import { showContentMenu } from './content-menu.mjs'
import { safeExternalUrl, showBrowserContextMenu } from './browser-menu.mjs'
import { InstanceViews, instanceViewSummary, instanceWindowTitle, legacyWindowTarget } from './instance-views.mjs'
import { InstanceWindow } from './instance-window.mjs'
import { TabDetacher, TabDragFeedback, detachedBounds, draggedBounds, tabDragSupported, tabDropTarget, tabMigrationSupported, outsideTabStrip } from './tab-detach.mjs'
import { TabDragSession } from './tab-drag-session.mjs'
import { WindowFade } from './window-fade.mjs'
import { BROWSER_IPC, DesktopBrowserGuests } from './browser-guests.mjs'
import { createCoreRecovery, isEnvironmentStartupError } from './core-recovery.mjs'
import { createCoreBootstrap } from './core-bootstrap.mjs'
import { bundledCoreDir, resolvePackagedCore } from './core-seed.mjs'
import { readPrefs } from './prefs.mjs'
import { createMainWindowIdleController, readIdleMemoryConfig } from './idle-memory.mjs'
import { shellRelaunchOptions } from './relaunch.mjs'
import { dataUrl, errorPage, nativeThemeSource, resolveDark, tabBaseColor, tabWindowFallbackPage, tabDragPreviewPage } from './pages.mjs'
import { crashPage, createCrashGuard, createCrashJournal, createRendererRecovery } from './crash-guard.mjs'
import { createAutoUpdateController } from './auto-update.mjs'
import {
  clearBrowserData as clearBrowserPartitionData,
  createDesktopBridge,
  installBrowserGuestIpc as bindBrowserGuestIpc,
  installDownloadHandler as bindDownloadHandler,
  installPermissionHandlers as bindPermissionHandlers,
} from './permissions.mjs'
import { TRAY_REQUEST_TIMEOUT_MS, createTrayController } from './tray.mjs'
import { installFileActions } from './file-actions.mjs'
import { installFileDrag } from './file-drag.mjs'
import { createGuestShortcutController, createWindowIpc, shortcutAction } from './window-ipc.mjs'
import { sessionLink, sessionLinkInUrl, withSessionLink } from './desktop.mjs'
import { createUtilityServerBridge } from './server-bridge.mjs'
import {
  internalMode,
  isExternalWebUrl,
  isLoopbackUrl,
  isWebUrl,
  liveInstances,
  parseTrayState,
  recenterBounds,
  sameOrigin,
  windowMode,
} from './model.mjs'

/**
 * Windows / macOS 的 DSH-X 外壳（Electron）。Windows 和 macOS 安装包里都是这一套：
 * 管理页、内部标签页、独立 DSH 窗口都跑在 Chromium 里，和官方 DSH 桌面端同一个内核。
 * launcher/ 那份 Rust + WKWebView/WebView2 外壳只剩安装引擎（DSH-Setup）在用。
 *
 * 和 Rust 外壳最大的不同：管理服务（server.js）不再是子进程，而是跑在本进程里。所以
 * - 「把窗口叫出来 / 开标签 / 开窗口」不再走 stdout 标记行，而是 setHost 换成直接调用；
 * - 退出时先让服务收尾（停 dsh、通知页面），再退出 Electron（见 quit）。
 * dsh 子进程用 RUNTIME_NODE 拉起（见下）：Electron 本体加 ELECTRON_RUN_AS_NODE=1——
 * 这样不用再随包塞一份 node.exe（省 80MB+）。
 *
 * 外壳和核心是两层：安装包的 resources/app 是外壳，resources/core 是随包内置的基线核心；
 * 运行时核心落在用户目录的 core/current（首次启动或安装包核心更新时离线播种过去，见 core-seed.mjs；
 * 仅当本地无可用核心时才回退从 npm 下载，见 core-bootstrap.mjs）。外壳启动时动态 import 核心的 server.js，
 * 核心更新不需要换整个安装包；外壳自己的更新才走 electron-updater（见 updater.mjs）。
 *
 * 关窗口 ≠ 退出：托盘还在、dsh 照常跑；⌘Q、托盘「退出」才真正退出。
 */

/**
 * 若由薄引导壳（resources/app/shell/boot.mjs）动态加载，boot.mjs 会先在 globalThis.__DSH_BOOT__
 * 注入外壳版本、createUpdater（electron-updater 只装在 resources/app）与核心恢复回调；
 * 源码直接运行 `electron shell/main.mjs` 时为 null，走独立启动分支。
 */
const BOOT = globalThis.__DSH_BOOT__ || null
const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const PRELOAD = join(HERE, 'preload.cjs')
/** dsh 标签页的预加载：只暴露官方右侧栏浏览器要的 dshDesktop 桥（见 preload-browser.cjs）。 */
const BROWSER_PRELOAD = join(HERE, 'preload-browser.cjs')
const IS_MAC = process.platform === 'darwin'
const IS_WINDOWS = process.platform === 'win32'
/** 跟核心 platform.js 同一优先级：明确覆盖/系统 Node、Linux 随包 Node、Electron 本体。 */
const RUNTIME_NODE = process.env.DSH_RUNTIME_NODE || process.env.DSH_BUNDLED_NODE || process.execPath
/** 用户目录里的活动核心（npm 核心更新与离线播种落盘的都是这个目录）。 */
const ACTIVE_CORE = join(APP_DIR, 'core', 'current')
/** 上一份核心：新核心起不来时 recoverCore 会把它换回来，成功启动后删掉。 */
const PREVIOUS_CORE = join(APP_DIR, 'core', 'previous')
/** 待验证标记：刚播种或刚下载的核心首次启动前写入，启动失败时 recoverCore 据此拉黑并回退。 */
const PENDING_CORE = join(APP_DIR, 'core', 'pending')
/** 安装包内置的核心目录（resources/core，macOS 为 Contents/Resources/core）。 */
const BUNDLED_CORE = bundledCoreDir(process.resourcesPath)
const localRecovery = BOOT ? null : createCoreRecovery({ appDir: APP_DIR, relaunch: relaunchApp })
const recoverCore = BOOT?.recoverCore || localRecovery.recoverCore
const failedCoreVersions = BOOT?.failedCoreVersions || localRecovery.failedCoreVersions
const markHealthy = BOOT?.markHealthy || localRecovery.markHealthy
/** 源码运行（npm run electron）用仓库自己的核心；安装版优先用 core/current 或内置 resources/core。 */
const SOURCE_CORE = existsSync(join(ROOT, 'src', 'server.js')) ? join(ROOT, 'src') : ''
/** 和 preload.cjs 的 IPC_CHANNEL 一致。 */
const IPC_CHANNEL = 'dsh-x:ipc'
/** 外壳 → 管理页：退出前的询问（preload.cjs 的 onMessage 收这条）。 */
const SHELL_CHANNEL = 'dsh-x:shell'
/**
 * 各平台均选择页面自绘的窗口按钮，和独立标签窗口保持一致。
 */
const WINDOW_QUERY = '1'
/** 首次出现的窗口尺寸（逻辑像素），和 Rust 外壳一致。 */
const MAIN_WINDOW = { width: 1100, height: 760, minWidth: 720, minHeight: 520 }
const DSH_WINDOW = { width: 1180, height: 820, minWidth: 720, minHeight: 520 }
const ERROR_WINDOW = { width: 560, height: 300, logHeight: 420 }
/**
 * 退出前询问「还有实例在运行」等回答的上限：页面卡死时不能把退出永远吊住，
 * 超时按「取消」处理（窗口还留着，用户还能继续用）。
 */
const QUIT_CONFIRM_TIMEOUT_MS = 30_000
/** 菜单栏图标按 18pt（macOS）显示；Linux 托盘用 16px 基图，再补一档 2x。 */
const TRAY_ICON_POINTS = IS_MAC ? 18 : 16
/** 图标目录：源码运行时在仓库的 src/assets；热更核心里在 core/current/assets；兜底用引导壳自带 assets。 */
const ASSET_DIR = existsSync(join(ROOT, 'src', 'assets'))
  ? join(ROOT, 'src', 'assets')
  : existsSync(join(ROOT, 'assets'))
    ? join(ROOT, 'assets')
    : (BOOT?.bootAssetsDir || join(ROOT, 'assets'))
const ICON_FILE = join(ASSET_DIR, 'icon.png')
/**
 * 托盘图标用带圆角/透明边的版本，不用 icon.png——后者是不透明的方形母版，
 * 直接塞进 Windows 托盘会是一个方块。Windows 用 tray.ico，mac/Linux 用 tray.png。
 */
const TRAY_ICON_FILE = IS_WINDOWS ? join(ASSET_DIR, 'tray.ico') : join(ASSET_DIR, 'tray.png')
/** 页面进程崩溃时 Chromium 报的原因：这几种是正常结束，不用重装。 */
const CLEAN_EXITS = new Set(['clean-exit', 'killed'])

let server = null
/** 管理页的根地址（http://127.0.0.1:<端口>/）：端口被占时服务会顺延，以 startServer 返回的为准。 */
let managerBase = ''
let mainWindow = null
let tabs = null
let instanceViews = null
let tabDetacher = null
let tabDrag = null
let windowFocusSerial = 0
let state = parseTrayState('')
let quitting = false
/** 用户已经发起退出（confirm 可能还在等回答）：window-all-closed 等回调里不要再把窗口重新叫出来。 */
let quitRequested = false
/** 正在等管理页回答「还有实例在运行，要退出吗」：{ promise, settle }；没有就是 null。 */
let quitConfirm = null
/** 正在做退出前的任务检查 / 原生确认；连点托盘退出时不要叠第二个框。 */
let quitPreparing = false
/** 外壳创建在 start 里，设置再生效也要能改它的通道（见 applyPrefs）。 */
let updater = null
/** 聊天文件拖出的临时导出句柄；退出时要先释放。 */
let fileDrag = null
/**
 * 右侧栏浏览器的 guest：一个进程一份，partition 按 workspace 活到进程退出（官方桌面端语义）。
 * owner 是每个 dsh 标签页的 WebContents；所有实例的 origin 都算「DSH 自己」，guest 不能访问。
 */
const browserGuestOwners = new Set()
const browserGuests = new DesktopBrowserGuests(() => {
  const origins = []
  for (const owner of browserGuestOwners) {
    if (owner.isDestroyed()) continue
    try { origins.push(new URL(owner.getURL()).origin) } catch { /* 加载中的页面没有 URL */ }
  }
  return origins
}, {
  // 证书策略只在分区首次创建时套用一次（见 browser-guests.mjs 的 applyCertificatePolicy），
  // 不随外壳轮询改写已有分区；修改设置后重启启动器对所有分区生效
  ignoreCertificateErrors: () => prefs.browserIgnoreCertificate === true,
  isOwnerVisible: isOwnerTabVisible,
  // 右侧栏浏览器 guest 是独立 WebContents，主窗口/dsh 页面的 context-menu 监听收不到它；
  // 菜单模板在 browser-menu.mjs，这里注入 Electron 的 Menu/clipboard 与宿主能力。
  onGuestContextMenu: (event, params, guest) => showBrowserContextMenu({
    event, params, contents: guest, Menu, clipboard, lang: state.lang,
    // guest 的 devTools 在 browser-guests.mjs 里只在非打包态开启，菜单里的「检查元素」保持一致。
    devTools: !app.isPackaged,
    openInNewTab: (url) => browserGuests.openInNewTab(guest, url),
    // 菜单模板已做协议白名单，这里再校验一次，绝不把任意字符串交给系统。
    openExternal: (url) => {
      const target = safeExternalUrl(url)
      if (target) shell.openExternal(target)
    },
  }),
})
/** 右侧栏浏览器 guest 的键盘快捷键桥：统一接管宿主标签快捷键并把 dsh 非编辑快捷键透传回宿主（#93）。 */
const guestShortcuts = createGuestShortcutController({
  browserIpc: BROWSER_IPC,
  isTabDragActive: () => Boolean(tabDrag),
  stopTabDrag,
})

/**
 * 设置文件（核心写的）与其中的系统开关。外壳直接读它，不经过管理页接口——外壳和核心
 * 分开更新，读同一份文件才不会有协议版本问题（见 prefs.mjs）。
 */
const PREFS_FILE = join(APP_DIR, 'settings.json')
let prefs = readPrefs(PREFS_FILE)
let idleConfig = readIdleMemoryConfig({ prefsFile: PREFS_FILE })
/** settings.json 的 mtime：轮询里只在文件变了才重新读。 */
let prefsStamp = 0

function isOwnerTabVisible(owner) {
  if (!owner || owner.isDestroyed?.() || !instanceViews) return false
  for (const record of instanceViews.views.values()) {
    if (record.view?.webContents !== owner) continue
    const win = record.host?.window
    const hostVisible = Boolean(win && !win.isDestroyed?.() && win.isVisible?.() !== false && !win.isMinimized?.())
    return Boolean(!record.discarded && record.visible && hostVisible && !record.host?.overlay)
  }
  return false
}

// 硬件加速必须在 app ready 之前决定（Chromium 启动后再关无效）。
// 用户用「关掉硬件加速」规避显卡/驱动导致的白屏、闪退，重启启动器才生效。
// 薄引导壳模式由 boot.mjs 在 ready 前已完成，这里跳过避免重复调用。
if (!BOOT && prefs.hardwareAcceleration === false) app.disableHardwareAcceleration()

/** 外壳版本：薄引导壳模式下以安装包 resources/app/shell/package.json 为准，源码直接运行时读本地 shell/package.json。 */
function readLocalShellVersion() {
  const file = join(HERE, 'package.json')
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')).version : ''
}
const VERSION = String(BOOT?.shellVersion || process.env.DSH_SHELL_VERSION || readLocalShellVersion() || '0.0.0')

/** electron-updater 只装在安装包 resources/app；热更核心里由 boot.mjs 注入，源码独立运行按需加载本地 updater.mjs。 */
async function loadCreateUpdater() {
  if (typeof BOOT?.createUpdater === 'function') return BOOT.createUpdater
  const mod = await import('./updater.mjs')
  return mod.createUpdater
}

/**
 * 启动哪个核心：DSH_CORE_DIR 最高优先 → 源码运行用仓库的 src/ → 打包态交给 resolvePackagedCore
 * （优先复用兼容且版本不低于内置核心的 core/current；缺失/不兼容/旧于内置核心时离线从 resources/core 播种）。
 * 只有本地与内置核心都不可用时返回空，再由 setupCore 回退到 npm 在线拉取。
 */
function resolveCoreDir() {
  if (process.env.DSH_CORE_DIR) return process.env.DSH_CORE_DIR
  // 源码运行（npm run electron）用仓库自己的核心，不去碰用户目录里安装版更新的 core/current
  if (!app.isPackaged) return SOURCE_CORE
  return resolvePackagedCore({
    activeDir: ACTIVE_CORE,
    bundledDir: BUNDLED_CORE,
    previousDir: PREVIOUS_CORE,
    pendingFile: PENDING_CORE,
    electronVersion: String(process.versions.electron || ''),
    failedVersions: failedCoreVersions(),
  })
}

/** 重启外壳：AppImage 要重启 APPIMAGE 本身，process.execPath 是挂载目录里的临时二进制。 */
function relaunchApp() {
  app.relaunch(shellRelaunchOptions(process.argv.slice(1), process.env))
  app.exit(0)
}

// ---- 设置文件里的系统开关（硬件加速在文件顶部处理，其余在这里实时跟随）----

/**
 * 外壳自己的排障日志。安装版的 Windows 应用没有控制台，console.log 等于扔掉；
 * 生命周期里的异常（窗口被系统销毁、休眠唤醒）只有写进核心那份 manager.log 才查得到。
 * 只写低频事件，不参与核心的日志轮转也不影响运行。
 */
function shellLog(line) {
  try {
    appendFileSync(join(APP_DIR, 'manager.log'), `[${new Date().toISOString()}] [外壳] ${line}\n`)
  } catch { /* 日志写不进去不影响运行 */ }
}

/**
 * 崩溃日志：摘要写进 manager.log（和核心日志同一份时间线），完整堆栈追加到 shell-crash.log。
 * 安装版 Windows 应用没有控制台，主进程异常与渲染/GPU 进程崩溃必须落盘才查得到。
 */
const CRASH_LOG = join(APP_DIR, 'shell-crash.log')
const crashJournal = createCrashJournal({
  file: CRASH_LOG,
  append: appendFileSync,
  statSize: (file) => { try { return statSync(file).size } catch { return 0 } },
})
function crashLog(kind, error, extra = '') {
  try {
    const line = crashJournal.record(kind, error, extra)
    shellLog(`[崩溃] ${line}`)
    return line
  } catch {
    return ''
  }
}

/**
 * 主进程异常后的降级恢复：托盘还在不在？管理页窗口还在不在？
 * 异常可能发生在窗口/托盘回调里（例如 #117 那种已销毁原生对象），不能只记日志等下次崩溃。
 */
function recoverAfterCrash() {
  if (quitting) return
  try {
    if (!trayController?.isHealthy?.()) {
      shellLog('主进程异常后检查托盘：尝试恢复托盘图标')
      trayController?.ensureTray?.()
    }
  } catch (error) {
    shellLog(`异常恢复：托盘恢复失败：${error?.message || error}`)
  }
  try {
    if ((!mainWindow || mainWindow.isDestroyed()) && managerBase && !quitting) {
      shellLog('主进程异常后管理页窗口不在，重新叫出管理页')
      showManager()
    }
  } catch (error) {
    shellLog(`异常恢复：重建管理页窗口失败：${error?.message || error}`)
  }
}

const crashGuard = createCrashGuard({
  journal: crashJournal,
  log: (line) => shellLog(line),
  recover: recoverAfterCrash,
  recoverDelayMs: 1500,
})
// 越早挂越好：start() 与启动期的异常同样要落盘并走恢复，而不是弹完错误框留下一个残缺进程。
crashGuard.install(process)

/** 保住系统不进入空闲休眠的 blocker 句柄；null = 没开。 */
let powerBlocker = null

function syncKeepAwake() {
  if (quitting) return
  if (prefs.keepAwake && powerBlocker === null) {
    try { powerBlocker = powerSaveBlocker.start('prevent-app-suspension') } catch { powerBlocker = null }
  } else if (!prefs.keepAwake && powerBlocker !== null) {
    try { powerSaveBlocker.stop(powerBlocker) } catch { /* 已经停了 */ }
    powerBlocker = null
  }
}

const desktopBridge = createDesktopBridge({
  Notification,
  dialog,
  getPrefs: () => prefs,
  getState: () => state,
  getMainWindow: () => mainWindow,
  showManager,
  openLink,
})

const trayController = createTrayController({
  Tray,
  Menu,
  isWindows: IS_WINDOWS,
  trayImage,
  getState: () => state,
  getServer: () => server,
  getManagerUrl: managerUrl,
  isQuitting: () => quitting,
  refreshPrefs,
  applyState,
  showManager,
  getMainWindow: () => mainWindow,
  quit,
  // 没有任何可见窗口时才自动重建丢失的托盘图标：用户正用着窗口时不折腾图标位置。
  shouldHealTray: () => !tabHosts().some((host) => {
    try { return host.window.isVisible() } catch { return false }
  }),
  log: (line) => shellLog(String(line)),
})

/** settings.json 变了才重读：mtime 没变直接跳过，避免无谓读盘解析。 */
function refreshPrefs() {
  let stamp
  try { stamp = statSync(PREFS_FILE).mtimeMs } catch { return }
  if (stamp === prefsStamp) return
  prefsStamp = stamp
  if (typeof readIdleMemoryConfig === 'function') {
    idleConfig = readIdleMemoryConfig({ prefsFile: PREFS_FILE })
    mainWindowIdle?.evaluate?.()
  }
  const next = readPrefs(PREFS_FILE)
  const changed = Object.keys(next).filter((key) => next[key] !== prefs[key])
  prefs = next
  if (!changed.length) return
  syncKeepAwake()
  if (changed.includes('autoUpdate') && prefs.autoUpdate) void autoUpdate.tick()
  if (changed.includes('reduceMotion')) {
    for (const host of tabHosts()) host.render(false)
  }
}

/** GET /api/desktop 里外壳负责的那部分：主题和版本。 */
function desktopInfo() {
  return {
    theme: resolveDark(state.theme, nativeTheme.shouldUseDarkColors) ? 'dark' : 'light',
    versions: { shell: VERSION, electron: String(process.versions.electron || '') },
  }
}

const mainWindowIdle = createMainWindowIdleController({
  getMainWindow: () => mainWindow,
  getTabs: () => tabs,
  hasTray: () => trayController.isHealthy(),
  isQuitting: () => quitting || exiting,
  isQuitConfirmActive: () => Boolean(quitConfirm || quitPreparing),
  isTabDragActive: () => Boolean(tabDrag),
  getIdleMs: () => idleConfig.mainWindowIdleMs,
  onDestroyIdle: (win) => { if (win && !win.isDestroyed()) win.destroy() },
  log: shellLog,
})

/**
 * 周期性确认外壳「还能被用户叫回来」：没有任何可见窗口时，托盘必须可用；
 * 托盘真的不可用（创建失败/被销毁）就重新叫出管理页窗口，绝不留下无窗口无托盘的隐身进程。
 */
let trayLostSightings = 0
function ensureShellReachable() {
  if (quitting || quitRequested || exiting || !managerBase) return
  let visible = false
  for (const host of tabHosts()) {
    try { if (host.window.isVisible()) { visible = true; break } } catch { /* 窗口已销毁 */ }
  }
  if (visible) { trayLostSightings = 0; return }
  const iconState = trayController.trayIconState?.() || 'ok'
  // 托盘对象在、图标也可见（或一直只在系统溢出区里）：视为可用，正常驻留托盘。
  const iconLost = iconState === 'missing' || (iconState === 'hidden' && trayController.trayIconEverVisible?.())
  if (!iconLost) { trayLostSightings = 0; return }
  // 图标曾显示过却突然不可见：连续两次巡检（约 60s）仍补不回来就重新叫出管理页，
  // 不把用户困在「关了窗口又点不到托盘」的隐身状态（托盘对象直接消失则立即处理）。
  trayLostSightings += 1
  if (iconState !== 'missing' && trayLostSightings < 2) return
  const ready = trayController.ensureTray()
  const after = trayController.trayIconState?.() || 'ok'
  if (ready && after === 'ok') { trayLostSightings = 0; return }
  if (ready && after === 'hidden' && !trayController.trayIconEverVisible?.()) { trayLostSightings = 0; return }
  trayLostSightings = 0
  shellLog('没有可见窗口且托盘不可用，重新打开管理页窗口')
  showManager()
}

let idleSweepTimer = null
function startIdleSweepLoop() {
  if (idleSweepTimer !== null) return
  idleSweepTimer = setInterval(() => {
    if (quitting || exiting) return
    instanceViews?.sweepIdleViews()
    void browserGuests.sweepIdleGuests({ idleMs: idleConfig.guestIdleMs })
    try { ensureShellReachable() } catch (error) { shellLog(`窗口可达性检查失败：${error?.message || error}`) }
  }, 30_000)
  idleSweepTimer.unref?.()
}
function stopIdleSweepLoop() {
  if (idleSweepTimer === null) return
  clearInterval(idleSweepTimer)
  idleSweepTimer = null
}

// ---- 双层自动更新（只下载，实现收拢在 auto-update.mjs） ----
const autoUpdate = createAutoUpdateController({
  getPrefs: () => prefs,
  getState: () => state,
  getServer: () => server,
  getUpdater: () => updater,
  getManagerUrl: managerUrl,
  isQuitting: () => quitting,
  notifyUser: desktopBridge.notifyUser,
})

// ---- 首次启动取核心（实现收拢在 core-bootstrap.mjs） ----
const { setupCore } = createCoreBootstrap({
  app,
  BrowserWindow,
  net,
  isMac: IS_MAC,
  appDir: APP_DIR,
  activeCore: ACTIVE_CORE,
  previousCore: PREVIOUS_CORE,
  version: VERSION,
  getLang: () => state.lang,
  failedCoreVersions,
  showStartupError,
})

/** 薄引导壳（shell/boot.mjs）的托管启动入口：绑定二次实例唤出回调并启动完整桌面壳。 */
export async function startDesktopShell(boot = BOOT) {
  boot?.onSecondInstance?.(() => showManager())
  await start()
}

// 浏览器数据（cookie、站点权限、缓存）放在每用户目录下，和 Rust 外壳的 DSH/webview 并排；
// 不用 Electron 默认的 ~/Library/Application Support/<应用名>——源码运行时那个名字是「Electron」。
// 必须在 ready 和单实例锁之前设：两者都按 userData 定位。
// 薄引导壳模式下上述初始化已由 boot.mjs 完成，这里仅在源码直跑 `electron shell/main.mjs` 时执行。
if (!BOOT) app.setPath('userData', join(APP_DIR, 'electron'))

/** 先占单实例锁：第二次打开只把已有实例的窗口叫出来（对应 Rust 外壳的 find_manager + /api/wake）。 */
if (!BOOT) if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => showManager())
  app.whenReady().then(start).catch((error) => showStartupError('DSH-X 启动失败', '外壳初始化时出错。', error?.stack || String(error)))
}

function managerUrl() {
  return managerBase
}

async function start() {
  // Windows 的任务栏分组 / 通知要用 AppUserModelID；macOS 没有这个概念（bundle id 在 Info.plist 里）
  if (IS_WINDOWS) app.setAppUserModelId('io.github.yyh-001.dsh-x')
  if (IS_MAC) app.setAboutPanelOptions({ applicationName: 'DSH-X', applicationVersion: VERSION })
  // 优先用薄引导壳已解析的核心目录；独立运行时走本地 core/current 或离线播种安装包内置的 resources/core
  let coreDir = BOOT?.coreDir || resolveCoreDir()
  if (!coreDir) {
    coreDir = await setupCore()
    if (!coreDir) return
  }
  // 核心按「打包态」运行：它不在 resources/app 里，但仍要按安装包路径处理更新和快捷方式。
  // 源码 `npm run electron` 不算打包态（PACKAGED 为 false），否则开发时也会去查 npm 核心更新。
  if (app.isPackaged) process.env.DSH_CORE = '1'
  process.env.DSH_SHELL_VERSION = VERSION
  // 「系统默认」语言交给核心判断，但核心只能看 Intl：从 Finder / 程序坞启动的应用没有 LANG，
  // ICU 量出来是 en-US（Windows 上 ICU 跟的是区域格式而不是界面语言），中文系统也会变英文。
  // 外壳拿得到系统的首选语言列表，在核心求值（server.js 加载时就定了 LANG）之前放进环境变量；
  // 已经 ready 了，getPreferredSystemLanguages 可以安全调用。开发时手动设的值不覆盖。
  if (!process.env.DSH_SYSTEM_LANGS) {
    try {
      const langs = app.getPreferredSystemLanguages().map((item) => String(item || '').trim()).filter(Boolean)
      if (langs.length) process.env.DSH_SYSTEM_LANGS = langs.join(',')
    } catch { /* 取不到就让核心退回 Intl */ }
  }
  // 核心的 node/ 包装脚本转调外壳的 Electron 本体
  process.env.DSH_ELECTRON_BIN = process.execPath
  console.log(`DSH-X ${VERSION} · core ${coreDir} (Electron ${process.versions.electron}, Chromium ${process.versions.chrome})`)
  // macOS 需要应用菜单提供 ⌘Q / 复制粘贴；Windows 的页面里 Ctrl+C/V 由 Chromium 自己处理，
  // 没有「窗口菜单」这回事，干脆不要菜单栏（Rust 外壳也没有）。
  if (IS_MAC) Menu.setApplicationMenu(appMenu())
  else Menu.setApplicationMenu(null)
  bindPermissionHandlers({ session, BrowserWindow, dialog, getPrefs: () => prefs, getState: () => state, getMainWindow: () => mainWindow })
  bindDownloadHandler({ session, app, getState: () => state, getMainWindow: () => mainWindow })
  installFileActions({
    ipcMain,
    session,
    app,
    assertOwner: (event) => {
      if (!isDshTabSender(event)) throw new Error('dsh desktop: rejected file action from an unowned renderer')
      return event.sender
    },
  })
  fileDrag = installFileDrag({
    ipcMain,
    app,
    nativeImage,
    assertOwner: (event) => {
      const owner = event?.sender
      if (!isDshTabSender(event) || !owner || owner.isDestroyed?.()
        || !event.senderFrame || event.senderFrame !== owner.mainFrame
        || !isLoopbackUrl(event.senderFrame.url)) {
        throw new Error('dsh desktop: rejected file drag from an unowned renderer')
      }
      return owner
    },
  })
  bindBrowserGuestIpc({ ipcMain, browserGuests, browserGuestOwners, browserIpc: BROWSER_IPC })
  guestShortcuts.installIpc({ ipcMain, browserGuestOwners })
  // 系统深浅色在运行中变了（控制中心切换）：停止页跟着重画（#58）
  nativeTheme.on('updated', () => {
    tabs?.systemThemeChanged()
    instanceViews?.preferences(state.lang, resolveDark(state.theme, nativeTheme.shouldUseDarkColors))
    server?.pushDesktopInfo?.(desktopInfo())
  })
  // 休眠 / 唤醒只记一笔：Windows 笔记本合盖后窗口被系统销毁过一次（#117），
  // 下次再有人报「唤醒后启动器没了」，日志里能直接看出窗口是在挂起前还是唤醒后消失的。
  powerMonitor.on('suspend', () => shellLog('系统挂起'))
  powerMonitor.on('resume', () => {
    shellLog(`系统唤醒；管理页窗口：${!mainWindow ? '不存在' : mainWindow.isDestroyed() ? '已销毁' : '还在'}`)
  })

  // 用户指定的 Node 路径可能无效；Linux 的独立 Node 则由外壳安装包提供。
  if (!RUNTIME_NODE || (app.isPackaged && !existsSync(RUNTIME_NODE))) {
    showStartupError('找不到运行 dsh 的 node', `这个路径不存在：${RUNTIME_NODE || '（空）'}`, '在启动器设置里改回「启动器自带」，或重新安装一次 DSH-X。')
    return
  }

  // 优先将管理服务（server.js）隔离到 Electron utilityProcess 独立子进程，彻底避免后端同步扫描/重 IO
  // 阻塞主进程窗口、托盘和 IPC 事件循环；设置 DSH_INPROCESS_SERVER=1 或运行环境无 utilityProcess 时回退同进程。
  const useUtilityServer = process.env.DSH_INPROCESS_SERVER !== '1' && typeof utilityProcess?.fork === 'function'
  let core
  try {
    if (useUtilityServer) {
      core = createUtilityServerBridge({
        coreDir,
        utilityProcess,
        onUnexpectedExit: (code) => shellLog(`后端服务子进程意外退出（code=${code}）`),
      })
      await core.init()
      shellLog('后端服务已隔离到独立 utilityProcess 进程')
    } else {
      core = await import(pathToFileURL(join(coreDir, 'server.js')).href)
    }
  } catch (error) {
    // 核心自身坏到加载不了才恢复；权限/磁盘问题留下原件，修好环境后仍可重试。
    if (recoverCore(coreDir, { error })) return
    showStartupError('启动器核心缺失', '找不到或加载不了核心文件。', `${coreDir}\n${error?.stack || String(error)}`)
    return
  }
  server = core
  try {
    managerBase = `${await server.startServer()}/`
  } catch (error) {
    if (error?.code === 'EALREADY') {
      await fetch(`http://127.0.0.1:${error.port}/api/wake`, { method: 'POST', body: '{}', signal: AbortSignal.timeout(TRAY_REQUEST_TIMEOUT_MS) }).catch(() => {})
      app.exit(0)
      return
    }
    // 目录不可写、磁盘满、权限不足这类环境问题不是核心坏：走 recoverCore 会把刚装好的
    // 有效核心删掉并永久拉黑，用户把目录修好也回不来。按普通启动失败报，让用户修环境。
    if (isEnvironmentStartupError(error, coreDir)) {
      showStartupError('dsh 服务启动失败', '管理页没能起来。更像是目录、权限或磁盘的问题，修好后重新打开 DSH-X。', error?.stack || String(error))
      return
    }
    // 环境错误不代表核心坏了；保留 pending，修好目录/权限后仍可验证同一份核心。
    // 其余错误只有刚换上的核心才回退，已经验收过的 current 按普通错误报。
    if (recoverCore(coreDir, { pendingOnly: true, error })) return
    showStartupError('dsh 服务启动失败', '管理页没能起来。', error?.stack || String(error))
    return
  }
  // 核心已经成功启动：新版本通过验收，清掉「待验证」标记和回滚用的上一份
  try { rmSync(join(APP_DIR, 'core', 'pending'), { force: true }) } catch { /* ignore */ }
  try { rmSync(PREVIOUS_CORE, { recursive: true, force: true }) } catch { /* ignore */ }
  // 黑名单和自动重启计数也一起清：它们只为挡住「这一轮」起不来的版本，留着会让一次误判永久生效
  markHealthy()
  const createUpdater = await loadCreateUpdater()
  updater = createUpdater({
    version: VERSION,
    onBeforeInstall: async () => {
      quitting = true
      await server.shutdown()
    },
  })
  // 预览版通道由 updater 按当前外壳版本自己判断：预发布版继续收预发布，正式版只收正式版
  // 自动更新只下载；下好了提醒一次，安装留在用户在首页「更新」里点
  updater.subscribe((snapshot) => autoUpdate.handleShellUpdateSnapshot(snapshot))
  server.setHost({
    onWake: async () => showManager(),
    openTab: (target) => openInternalTab(target),
    openWindow: (url) => openDshWindow(url),
    // 宿主的返回值要跨进程交给核心：只能给纯数据摘要，record 里的 WebContentsView/ViewHost 克隆不过去（#175）。
    presentInstance: (target, options) => instanceViewSummary(instanceViews.presentInstance(target, options)),
    onStateChanged: () => {
      // 同进程核心已放宽定时轮询为兜底周期；状态变更时顺带按 mtime 刷新外壳开关，
      // 让设置页的改写（防休眠、电脑操作、减少动效等）立刻生效。
      refreshPrefs()
      applyState(parseTrayState(server.trayStateText()))
    },
    exit: (code) => exitApp(code),
    // 核心更新后重启：AppImage 重启 APPIMAGE 本身，其他平台用 app.relaunch()
    relaunch: relaunchApp,
    shellUpdate: {
      state: () => updater.state(),
      check: (options) => updater.check(options),
      waitForCheck: (timeoutMs) => updater.waitForCheck(timeoutMs),
      download: () => updater.download(),
      install: () => updater.install(),
    },
    onShellUpdateState: (listener) => updater.subscribe(listener),
    // 实例启动完成 / 失败 / 意外退出：核心把事实交给外壳，通知文案和提示音由这里决定
    notify: (event) => desktopBridge.notifyInstance(event),
    // 退出 / 更新 / 重启前的任务风险确认：核心查出活动任务后交由外壳弹原生框
    confirmTaskRisk: (request) => confirmTaskRisk(request),
    // 插件桌面 API（/api/desktop/*）：插件跑在 dsh 子进程里，通过核心转到外壳来执行。
    // 这里只做 Electron 动作；请求清洗在核心的 desktop.js，开关 / 节流在 shell/desktop.mjs。
    desktop: {
      info: desktopInfo,
      notify: desktopBridge.desktopNotify,
      // 本机地址进标签页 / 独立窗口、外部链接交给系统浏览器：和页面里点链接走同一条路
      open: ({ url }) => openLink(url),
      // 只定位不打开：插件导出文件后「在文件夹中显示」是它最需要的那一步
      reveal: ({ path }) => shell.showItemInFolder(path),
      clipboard: ({ text }) => { clipboard.writeText(text) },
      dialog: desktopBridge.desktopDialog,
    },
    // 设置页「浏览器控制」的清理按钮：guest 分区只有外壳碰得到（核心没有 Electron）。
    browser: {
      clearCache: () => clearBrowserData('cache'),
      clearAll: () => clearBrowserData('all'),
    },
  })

  // 核心和宿主桥已就绪：先建主窗发起页面加载，让 Chromium 渲染进程启动与下面同步的外壳初始化并行。
  // 不提前到 startServer() 之前，避免 EALREADY / 启动失败 / 恢复分支多建或误显空白窗口。
  createMainWindow()
  // 启动时也查一次外壳更新（不阻塞窗口）；页面从 /api/self 的 shell 状态和 SSE 拿结果
  void updater.check()
  syncKeepAwake()
  // 自动更新（核心 npm 层）：文件顶部没有实例时会立刻检查/安装；之后每分钟看一眼
  autoUpdate.start()
  const createdTray = trayController.createTray()
  shellLog(createdTray ? '系统托盘已创建' : '系统托盘创建失败，关闭窗口将直接退出')
  void trayController.startPolling()
  startIdleSweepLoop()
}

/** 启动失败：在自己的小窗口里把原因说清楚，关掉就退出（不留一个没人管的托盘）。 */
function showStartupError(title, message, detail) {
  const height = String(detail).split('\n').length > 2 ? ERROR_WINDOW.logHeight : ERROR_WINDOW.height
  const window = new BrowserWindow({
    width: ERROR_WINDOW.width, height, resizable: false, title: 'DSH-X',
    // 出错窗口没画窗口按钮：macOS 用 hiddenInset，Windows 保留系统边框（不然关不掉）
    ...(IS_MAC ? { titleBarStyle: 'hiddenInset' } : { icon: ICON_FILE }),
    backgroundColor: '#15171c',
    webPreferences: { sandbox: true, contextIsolation: true },
  })
  window.on('closed', () => app.exit(1))
  window.loadURL(dataUrl(errorPage(title, message, detail)))
}

function createMainWindow() {
  const window = new BrowserWindow({
    ...MAIN_WINDOW,
    title: 'DSH-X',
    show: false,
    // 各窗口共用 DSH-X 顶栏，平台只保留自己的菜单栏和窗口行为。
    frame: false,
    ...(IS_WINDOWS ? { icon: ICON_FILE } : {}),
    backgroundColor: '#15171c',
    webPreferences: managerPreferences(),
  })
  mainWindow = window
  shellLog('管理页窗口已创建')
  window.once('ready-to-show', () => { if (!window.isDestroyed()) window.show() })
  window.on('unresponsive', () => shellLog('管理页窗口无响应'))
  window.on('responsive', () => shellLog('管理页窗口回复响应'))
  window.on('close', (event) => {
    // 关窗口不退出：托盘还在、dsh 照常跑，需要时从托盘或程序坞再叫回来。
    // 设置里关掉「关闭窗口时隐藏到托盘」、或者托盘不可用（创建失败/图标丢失无法重建）时，关窗口就是真退出，
    // 绝不默默把窗口藏到一个点不到的托盘后面。
    if (quitting) return
    event.preventDefault()
    if (prefs.closeToTray && trayController.ensureTray()) { window.hide(); return }
    void quit()
  })
  window.on('resize', () => tabs?.layout())
  window.on('focus', () => { mainWindowIdle.onShow(); if (tabs) tabs.focusOrder = ++windowFocusSerial; syncTabDetachMenu() })
  window.on('blur', syncTabDetachMenu)
  window.on('hide', () => {
    for (const tab of tabs?.tabs || []) instanceViews?.touch(tab)
    mainWindowIdle.onHide()
  })
  window.on('minimize', () => {
    for (const tab of tabs?.tabs || []) instanceViews?.touch(tab)
  })
  window.on('show', () => {
    mainWindowIdle.onShow()
    const active = tabs?.tabs.find((item) => item.target.id === tabs.selected)
    if (!active) return
    instanceViews?.touch(active)
    if (active.discarded || !active.view) instanceViews?.restoreView(active)
  })
  bindWindowBackgroundThrottling(window, () => tabs)
  // 窗口被系统销毁、而不是「关闭到托盘」：Windows 休眠唤醒后见过（#117）。
  // 这里只清引用，托盘 / 二次启动再叫窗口时由 showManager 重建；
  // 已销毁的原生对象连 getter 都会抛，绝不能让主进程带着它继续跑。
  window.on('closed', () => {
    if (mainWindow !== window) return
    mainWindowIdle.cancel()
    shellLog(`管理页窗口已销毁${quitting ? '（正在退出）' : ''}，下次唤出时重建`)
    // 窗口在等退出确认期间被销毁时立刻放行，否则 quitConfirm 会把后续退出挂死 30 秒
    if (quitConfirm) settleQuitConfirm(true)
    const host = tabs
    mainWindow = null
    tabs = null
    tabDetacher = null
    instanceViews?.dropHost(host)
  })
  const windowRecovery = createRendererRecovery({
    log: (line) => shellLog(String(line)),
    recover: () => { if (!window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.reload() },
    fallback: () => {
      if (window.isDestroyed() || window.webContents.isDestroyed()) return
      shellLog('管理页渲染进程连续崩溃，显示本地恢复页')
      const page = dataUrl(crashPage(state.lang === 'en' ? 'en' : 'zh', resolveDark(state.theme, nativeTheme.shouldUseDarkColors), { retryUrl: managerPageUrl() }))
      void window.loadURL(page).catch(() => {})
    },
  })
  const host = new BrowserTabs(window, {
    retire: (record) => instanceViews.retire(record),
    dispose: (id) => instanceViews.disposeView(id),
    touch: (record) => instanceViews.touch(record),
    restore: (record) => instanceViews.restoreView(record),
    reveal: (options) => revealWindow(window, MAIN_WINDOW, options),
    systemDark: () => nativeTheme.shouldUseDarkColors,
    detach: () => ({ supported: canMigrateTabs(), drag: canDragTabs(), merge: canMigrateTabs(), deferred: canDragTabs() }),
    reducedMotion: () => prefs.reduceMotion,
    changed: () => {
      syncTabDetachMenu()
      mainWindowIdle.onTabsChanged()
    },
  })
  tabs = host
  guardManager(window.webContents, () => tabs, windowRecovery)
  // 登记器只建一次：窗口重建时独立窗口里的视图还归它管，不能换一份新的把它们丢掉。
  instanceViews ??= new InstanceViews({
    canTransfer: canMigrateTabs,
    createView: createTabView,
    createHost: (kind) => kind === 'internal' ? tabs : createDshWindow(),
    getDiscardConfig: () => ({ internalMs: idleConfig.tabDiscardMs, windowMs: idleConfig.windowDiscardMs }),
    onDiscard: (contents) => {
      browserGuestOwners.delete(contents)
      guestShortcuts.clearOwner(contents)
      void browserGuests.releaseOwner(contents).catch(() => {})
    },
    onSweepDiscarded: () => mainWindowIdle.onTabsChanged(),
    bootUrl: (target) => {
      if (!target.home || !target.profile || !target.version) return ''
      const params = new URLSearchParams({ home: target.home, profile: target.profile, version: target.home.startsWith('wsl://') ? 'auto' : target.version, name: target.title })
      return `${managerUrl()}booting?${params}`
    },
  })
  tabDetacher = createTabDetacher(host)
  host.detacher = tabDetacher
  guardTabDrag(host)
  window.loadURL(managerPageUrl())
}

/**
 * 管理页地址：带一次性 launch token，跳转一次后 cookie 接管，地址栏回到干净的 `?window=`。
 * 老核心没有这个导出时退回不带 token 的地址（老核心也不校验），两边版本可以各自升级。
 */
function managerPageUrl() {
  const authenticated = server?.managerUrlWithToken?.({ window: WINDOW_QUERY })
  return authenticated || `${managerUrl()}?window=${WINDOW_QUERY}`
}

// 宿主来自统一页面登记器，不再维护另一份窗口/页面对应表。
function tabHosts() {
  return [...new Set([tabs, tabDrag?.host, ...[...(instanceViews?.views.values() || [])].map((record) => record.host)])]
    .filter((host) => host && !host.window.isDestroyed())
}

/** fileActions 只接受由本外壳托管、且在主 frame 上的 dsh 标签页。 */
function isDshTabSender(event) {
  if (!event?.sender || !event.senderFrame || event.senderFrame !== event.sender.mainFrame) return false
  for (const host of tabHosts()) {
    for (const tab of host.tabs ?? []) {
      if (tab.view?.webContents === event.sender) return true
    }
  }
  return false
}

function createTabDetacher(host) {
  return new TabDetacher(instanceViews, host, {
    quitting: () => quitting,
    dragSupported: canDragTabs,
    migrationSupported: canMigrateTabs,
    dropTarget: () => tabDropTarget(screen.getCursorScreenPoint(), host, tabHosts()),
    createHost: (source) => {
      if (source !== 'drag') return createDshWindow()
      const point = screen.getCursorScreenPoint()
      const display = screen.getDisplayNearestPoint(point)
      return createDshWindow(detachedBounds(point, display.workArea, DSH_WINDOW))
    },
    // 错误正文可能带导航地址，日志只保留错误类型；用户侧统一显示可重试提示。
    failed: (error, request) => {
      console.warn('标签移到新窗口失败：', error?.name || 'Error')
      // 旧核心不认识结果回执；外壳原生入口的失败由原生对话框显示。
      if ((request === null || host.chromeFallback) && !host.window.isDestroyed()) void dialog.showMessageBox(host.window, {
        type: 'error', message: state.lang === 'en' ? 'Could not move the tab. Please try again.' : '无法移到新窗口，请重试。',
      })
    },
  })
}

function canDragTabs() {
  return tabDragSupported(process.platform, app.commandLine.getSwitchValue('ozone-platform'), process.versions.electron)
}

function canMigrateTabs() {
  return tabMigrationSupported(process.platform, process.versions.electron)
}

function syncTabDetachMenu() {
  const item = Menu.getApplicationMenu()?.getMenuItemById('detach-tab')
  if (!item) return
  item.label = state.lang === 'en' ? 'Move Tab to New Window' : '移到新窗口'
  const host = tabHosts().find((host) => host.window.isFocused())
  item.enabled = !!host?.detacher?.canCreateWindow(host.selected)
}

/** 轻量标题卡不进入页面登记器，不抢焦点，也不挡住投放目标。 */
function createTabPreview(title) {
  const window = new BrowserWindow({ width: 240, height: 64, show: false, frame: false, resizable: false,
    focusable: false, skipTaskbar: true, alwaysOnTop: true,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } })
  window.setIgnoreMouseEvents(true)
  let ready = false, visible = false
  window.once('ready-to-show', () => { ready = true; if (visible && !window.isDestroyed()) window.showInactive() })
  window.loadURL(dataUrl(tabDragPreviewPage(title, resolveDark(state.theme, nativeTheme.shouldUseDarkColors), state.lang === 'en'))).catch(() => {})
  return {
    update(point, show) {
      if (window.isDestroyed()) return
      visible = show
      if (!show) { window.hide(); return }
      // Windows 上 frame: false + resizable: false 的窗口调 setPosition 会先读当前尺寸再走 SetBounds，
      // 每次非客户区换算都把高度 +1，按住不松手就会一直拉长；显式给固定宽高才能锁住卡片尺寸。
      window.setBounds({ x: Math.round(point.x + 16), y: Math.round(point.y + 20), width: 240, height: 64 }, false)
      if (ready && !window.isVisible()) window.showInactive()
    },
    destroy() { visible = false; if (!window.isDestroyed()) window.destroy() },
  }
}

function stopTabDrag(cancel = true, action = {}) {
  if (!tabDrag) return
  const ended = tabDrag
  tabDrag = null
  clearInterval(ended.timer)
  ended.feedback.clear()
  ended.preview?.destroy()
  if (cancel && !ended.host.manager.isDestroyed()) {
    ended.host.manager.executeJavaScript('window.cancelTabDrag?.()').catch(() => {})
  }
  let destination
  let status = 'cancelled'
  try {
    if (cancel || !ended.session.valid()) return
    const { host, point, drop, outside, session, token } = ended
    if (drop) {
      if (!session.drop(drop.host, token, drop.index)) throw new Error('目标窗口不可用')
    } else if (outside) {
      const record = session.session.record
      // 单标签普通窗口不另开外壳；整段拖动保持原窗口不动，松手才应用最终位置。
      const reusable = host.kind === 'window' && host.tabs.length === 1 && !host.retired.length
        && !host.window.isMaximized() && !host.window.isFullScreen()
      if (reusable) {
        const before = host.window.getBounds()
        try {
          host.window.setBounds(draggedBounds(point, ended.size, ended.offset), false)
          host.reveal(record, { preserveBounds: true })
        } catch (error) { host.window.setBounds(before, false); throw error }
      } else {
        destination = createDshWindow(detachedBounds(point, screen.getDisplayNearestPoint(point).workArea, ended.size))
        if (!session.drop(destination, token, 0, { newWindow: true })) throw new Error('目标窗口不可用')
      }
    } else if (action.order) {
      host.action({ action: 'reorder', ids: action.order, request: action.request })
    }
    status = 'success'
  } catch {
    status = 'error'
    destination?.disposeEmpty?.()
    console.warn('标签拖动结束失败')
    if (!ended.host.window.isDestroyed()) ended.host.manager.executeJavaScript(`window.notifyError?.(new Error(${JSON.stringify(state.lang === 'en' ? 'Could not move the tab. Please try again.' : '无法移动标签，请重试。')}))`).catch(() => {})
  } finally {
    // 旧核心使用 detach-tab 的请求回执解锁菜单；兼容路径也必须结束 pendingDetach。
    if (action.action === 'detach-tab' && !ended.host.window.isDestroyed()) {
      ended.host.detachResult = { id: ended.id, request: action.request, status }
      ended.host.render(false)
    }
    ended.session.clear()
  }
}

/** 隐藏窗口不保证 DOM 发 cancel/lost；两端主动收尾，show 再释放一次隐藏期间的捕获。 */
function guardTabDrag(host) {
  const cancel = () => {
    if (tabDrag?.host === host) stopTabDrag()
    if (!host.manager.isDestroyed()) host.manager.executeJavaScript('window.cancelTabDrag?.()').catch(() => {})
  }
  for (const name of ['close', 'hide', 'minimize', 'closed', 'show']) host.window.on(name, cancel)
  for (const name of ['render-process-gone', 'destroyed', 'did-start-navigation']) host.manager.on(name, cancel)
}

function startTabDrag(host, id, deferred = false, grab, initialPoint) {
  stopTabDrag()
  if (!canDragTabs() || !host.detacher.available(id)) return
  const session = new TabDragSession(instanceViews, { quitting: () => quitting })
  const feedback = new TabDragFeedback((target, value) => {
    if (!target.window.isDestroyed() && !target.manager.isDestroyed()) {
      target.manager.executeJavaScript(`window.updateTabDrop?.(${JSON.stringify(value)})`).catch(() => {})
    }
  })
  const update = (localPoint) => {
    const current = tabDrag
    if (!current || current.host !== host) return
    if (host.window.isDestroyed() || !host.window.isVisible() || quitting) return stopTabDrag()
    try {
      if (!session.valid()) return stopTabDrag()
      const content = host.window.getContentBounds(), zoom = host.manager.getZoomFactor()
      const point = localPoint ? { x: content.x + localPoint.x * zoom, y: content.y + localPoint.y * zoom }
        : screen.getCursorScreenPoint()
      current.point = point
      current.drop = tabDropTarget(point, host, tabHosts(), id)
      current.outside = outsideTabStrip(point, host, current.outside)
      feedback.update(host, current.drop)
      const show = current.outside && !current.drop
      if (show && !current.preview) current.preview = createTabPreview(session.session.record.target.title)
      current.preview?.update(point, show)
    } catch {
      stopTabDrag()
      if (!host.window.isDestroyed()) host.manager.executeJavaScript(`window.notifyError?.(new Error(${JSON.stringify(state.lang === 'en' ? 'Could not move the tab. Please try again.' : '无法移动标签，请重试。')}))`).catch(() => {})
    }
  }
  const sourceBounds = host.window.getBounds()
  const sourceContent = host.window.getContentBounds()
  const sourceZoom = host.manager.getZoomFactor()
  const startPoint = initialPoint ? { x: sourceContent.x + initialPoint.x * sourceZoom, y: sourceContent.y + initialPoint.y * sourceZoom }
    : screen.getCursorScreenPoint()
  const sourceTab = host.stripLayout?.tabs.find((tab) => tab.id === id)
  if (!grab) {
    // 兼容已加载的旧顶栏：没有按下坐标时，从当前标签和原生鼠标位置推导，不回退到窗口中心。
    const rect = host.stripLayout?.rect || { top: 0, bottom: 44 }
    const width = Math.max(1, (sourceTab?.right ?? sourceBounds.width / sourceZoom) - (sourceTab?.left ?? 0))
    const height = Math.max(1, (sourceTab?.bottom ?? rect.bottom) - (sourceTab?.top ?? rect.top))
    const clientX = (startPoint.x - sourceContent.x) / sourceZoom, clientY = (startPoint.y - sourceContent.y) / sourceZoom
    grab = { x: Math.max(0, Math.min(width, clientX - (sourceTab?.left ?? 0))),
      y: Math.max(0, Math.min(height, clientY - (sourceTab?.top ?? rect.top))), width, height, clientX, clientY }
  }
  const sourceOffset = { x: sourceContent.x - sourceBounds.x + grab.clientX * sourceZoom,
    y: sourceContent.y - sourceBounds.y + grab.clientY * sourceZoom }
  const normal = host.window.isMaximized() || host.window.isFullScreen() ? host.window.getNormalBounds() : sourceBounds
  const size = { width: normal.width, height: normal.height }
  const token = session.begin(host, id)
  if (!token) return
  // 新顶栏按显示帧发源页面坐标，不常驻轮询；旧核心仍以低频原生坐标兼容。
  tabDrag = { host, id, deferred, feedback, session, token, update, size, offset: sourceOffset,
    timer: deferred ? null : setInterval(update, 40) }
  // deferred 的首次 move 可能在绘制前被后续点覆盖；只消费与顶栏实际判定相同的帧/松手采样。
  if (!deferred) update(initialPoint)
}

/** 对指定 WebContents 强制启用 Chromium 后台节流（隐藏/遮挡时降频定时器与 rAF，前台仍满速运行）。 */
function enforceBackgroundThrottling(contents) {
  if (!contents || contents.isDestroyed?.()) return
  contents.setBackgroundThrottling?.(true)
}

/** 窗口隐藏到托盘、最小化或重新显示时，确保宿主页面与其附属标签页视图保持严格后台节流策略。 */
function bindWindowBackgroundThrottling(window, getHost) {
  const apply = () => {
    if (!window || window.isDestroyed?.()) return
    enforceBackgroundThrottling(window.webContents)
    const host = getHost?.()
    if (!host) return
    for (const tab of [...(host.tabs || []), ...(host.retired || [])]) {
      enforceBackgroundThrottling(tab?.view?.webContents)
    }
  }
  window.on('hide', apply)
  window.on('minimize', apply)
  window.on('show', apply)
  window.on('restore', apply)
}

/** 管理页的预加载；实例占位页的窄化桥由 remotePreferences 那份预加载提供。 */
function managerPreferences() {
  return {
    preload: PRELOAD,
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    spellcheck: false,
    backgroundThrottling: true,
  }
}

/**
 * 实例的 home 是 wsl://发行版/目录 时返回发行版名（默认发行版是空串），否则 null。
 * 外壳不能 import 核心的 parseWslHomeKey（拆包后互不存在），这里只认同一个前缀。
 */
function wslDistroOfHome(home) {
  const match = /^wsl:\/\/([^/]*)\//.exec(String(home || ''))
  if (!match) return null
  try { return decodeURIComponent(match[1]) } catch { return '' }
}

/**
 * 远端 dsh 页面：只装右侧栏浏览器的预加载。webviewTag 也只在 dsh 标签页开——
 * 每次 attach 都要主进程核对一次性租约，页面自己伪造一个 webview 会被拒绝（见 browser-guests.mjs）。
 *
 * WSL 实例额外带一个 `--dsh-x-wsl=<发行版>` 参数：预加载拿到拖进来的 C:\… 路径要换成
 * /mnt/c/…，WSL 里的 agent 才打得开。页面地址都是 127.0.0.1:端口，从 URL 分不出是不是
 * WSL；视图按实例身份建、身份里带 home，所以在建视图时一次定好，迁移窗口也不变。
 */
function remotePreferences(target = null) {
  const wslDistro = wslDistroOfHome(target?.home)
  return {
    preload: BROWSER_PRELOAD,
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    backgroundThrottling: true,
    webviewTag: true,
    ...(wslDistro === null ? {} : { additionalArguments: [`--dsh-x-wsl=${wslDistro}`] }),
  }
}

/**
 * 管理页的链接与导航：只放行管理页自己。外部链接（Star、运行地址、更新日志）交给分派——
 * 选了内部标签 / 桌面窗口时，「运行地址」要进外壳而不是浏览器。就地导航会把窗口导走、
 * 连红绿灯旁边的顶栏一起弄丢，所以一律拦下。
 */
function guardManager(contents, getHost = () => tabs, recovery = null) {
  // 旧核心没有菜单按钮：在顶栏右键仍能移动当前标签；新核心会 preventDefault 并传准确 id。
  contents.on('context-menu', (event, params) => {
    const host = getHost()
    if (params.y < host?.headerHeight && !params.isEditable) windowIpc.showTabMenu({ id: host.selected }, true, host)
    else showContentMenu({ event, params, contents, Menu, clipboard, lang: state.lang })
  })
  contents.setWindowOpenHandler(({ url }) => {
    openLink(url)
    return { action: 'deny' }
  })
  contents.on('will-navigate', (event, url) => {
    const host = getHost()
    if (host?.kind === 'window' ? url === host.chromeUrl : url.startsWith(managerUrl())) return
    event.preventDefault()
    if (isWebUrl(url)) openLink(url)
  })
  contents.on('before-input-event', (event, input) => {
    // ⌘W / ⌃Tab 在显示标签条时归标签页（和 Rust 外壳注入的 keydown 脚本同一组快捷键）
    const host = getHost()
    if (tabDrag && input.key === 'Escape' && input.type === 'keyDown') { event.preventDefault(); stopTabDrag(); return }
    if (!host?.active) return
    const action = shortcutAction(input, false)
    if (action) {
      event.preventDefault()
      host.action({ action })
    }
  })
  contents.on('render-process-gone', (_event, details = {}) => {
    if (CLEAN_EXITS.has(details.reason)) {
      if (typeof shellLog === 'function') shellLog(`窗口渲染进程正常退出 reason=${details.reason}`)
      return
    }
    if (typeof crashLog === 'function') crashLog('窗口渲染进程退出', details.reason || 'unknown', `exitCode=${details.exitCode ?? '-'}`)
    // 有恢复器时按次数退避重载，连续崩溃改用本地降级页；不再无脑 reload 黑屏循环。
    if (recovery && typeof recovery.gone === 'function') {
      recovery.gone('window-renderer', details)
      return
    }
    contents.reload()
  })
  contents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3) return
    if (typeof crashLog === 'function') crashLog('窗口页面加载失败', `${errorDescription || 'load failed'} (${errorCode})`, `url=${String(validatedURL || '').slice(0, 160)}`)
    if (recovery && typeof recovery.gone === 'function') recovery.gone('window-load-failed', { reason: `load-failed:${errorCode}`, exitCode: errorCode })
  })
}

function createTabView(id, target = null) {
  const view = new WebContentsView({ webPreferences: remotePreferences(target) })
  const contents = view.webContents
  contents.on('context-menu', (event, params) => {
    showContentMenu({ event, params, contents, Menu, clipboard, lang: state.lang })
  })
  const canForwardShortcut = () => {
    const record = instanceViews.views.get(id)
    return Boolean(record && !record.pendingClose && !record.host?.overlay)
  }
  const dispatchHostShortcut = (action) => {
    const record = instanceViews.views.get(id)
    if (!record || record.pendingClose || record.host?.overlay) return false
    record.host.action({ action })
    return true
  }
  // 右侧栏浏览器：这块 WebContents 是 guest 的唯一 owner，页面销毁时租约自己释放；
  // attachInput 把焦点落在侧栏 webview 里的宿主标签快捷键与 dsh 非编辑快捷键桥回宿主（#93）。
  browserGuests.bind(
    contents,
    (guest, lease) => guestShortcuts.attachGuest(contents, guest, lease, {
      dispatchHostAction: dispatchHostShortcut,
      canForward: canForwardShortcut,
    }),
    { onOwnerReset: (owner) => guestShortcuts.clearOwner(owner) },
  )
  browserGuestOwners.add(contents)
  contents.on('destroyed', () => {
    browserGuestOwners.delete(contents)
    guestShortcuts.clearOwner(contents)
    if (instanceViews?.views.get(id)?.view?.webContents === contents) instanceViews?.disposeView(id)
  })
  contents.setWindowOpenHandler(({ url }) => {
    if (!instanceViews.link(id, url)) openLink(url)
    return { action: 'deny' }
  })
  contents.on('will-navigate', (event, url) => {
    // 本机地址（dsh 自己、它的插件页）和页面自己的东西都放行；只有真正的外部网页交给系统浏览器
    if (!isExternalWebUrl(url)) return
    event.preventDefault()
    shell.openExternal(url)
  })
  contents.on('page-title-updated', (_event, title) => instanceViews.title(id, title))
  // 页面画完再采一次底色：present 那次可能还停在加载屏上（采到的是加载页的颜色），
  // 采完选中的标签才和它下面那块页面同色。
  contents.on('did-stop-loading', () => {
    const record = instanceViews.views.get(id)
    instanceViews?.notePageLoaded?.(id)
    record?.host?.resample(record.target.id)
    // Electron 的 did-finish-load 回调里 isLoading() 仍为 true；真正落定在 did-stop-loading，
    // 通知点击先到、页面后加载完的会话深链在这里交付；已加载页面的后续点击不受影响。
    instanceViews?.flushSessionLink(id)
  })
  // 若某版 Electron 在 did-finish-load 时已不再 loading，也给它一次机会（重复调用无副作用）。
  contents.on('did-finish-load', () => {
    instanceViews?.flushSessionLink(id)
  })
  contents.on('before-input-event', (event, input) => {
    if (tabDrag && input.key === 'Escape' && input.type === 'keyDown') { event.preventDefault(); stopTabDrag(); return }
    const action = shortcutAction(input, true)
    if (action && canForwardShortcut()) {
      event.preventDefault()
      dispatchHostShortcut(action)
    }
  })
  // 页面进程崩了只恢复这一页，登记器沿用当前实例的认证地址。
  contents.on('render-process-gone', (_event, details = {}) => {
    // 崩溃恢复会重新导航；先结束这一页的手势，不能让旧捕获在恢复后继续提交。
    // 按 viewId 而不是宿主匹配，不直接取消其他页会话；恢复造成真实失焦仍由顶栏安全取消。
    if (tabDrag?.session.session?.record.viewId === id) stopTabDrag()
    if (CLEAN_EXITS.has(details.reason)) return
    // 短时间连续崩溃的计数记在 WebContents 上（不引新全局，vm 单测也能跑）：前两次退避重载，
    // 之后改成本地崩溃页，避免黑屏死循环。
    const now = Date.now()
    const times = (Array.isArray(contents.__dshCrashTimes) ? contents.__dshCrashTimes : []).filter((at) => now - at < 60_000)
    times.push(now)
    contents.__dshCrashTimes = times
    if (typeof crashLog === 'function') crashLog('实例页面渲染进程退出', details.reason || 'unknown', `id=${id} exitCode=${details.exitCode ?? '-'} 次数=${times.length}`)
    if (times.length <= 2) instanceViews.recover(id)
    else if (typeof instanceViews?.markCrashed === 'function') instanceViews.markCrashed(id)
    else instanceViews.recover(id)
  })
  return view
}

/** 管理页和本地页发来的消息（window.ipc.postMessage）：由 shell/window-ipc.mjs 按发送方核验后分派。 */
const windowIpc = createWindowIpc({
  ipcMain,
  Menu,
  channel: IPC_CHANNEL,
  isQuitting: () => quitting,
  getMainWindow: () => mainWindow,
  getTabs: () => tabs,
  getTabDrag: () => tabDrag,
  getState: () => state,
  getManagerUrl: managerUrl,
  getInstanceViews: () => instanceViews,
  tabHosts,
  startTabDrag,
  stopTabDrag,
  showManager,
  settleQuitConfirm,
  trayAction: (body) => trayController.trayAction(body),
})
windowIpc.register()

/**
 * 把窗口叫到前面。两步都不能省：最小化的窗口直接 show() 会停在最小化状态；摆位跑出屏幕时
 * show() 只是把它显示在屏幕外，用户看到的就是"点了没反应"（判断见 model.mjs 的 recenterBounds）。
 */
function revealWindow(window, size, { preserveBounds = false } = {}) {
  if (!window || window.isDestroyed()) return
  if (window.isMinimized()) window.restore()
  window.show()
  // 松手后的拖动窗口已由用户定位；不能再把屏幕边缘的落点当成丢失窗口而居中。
  const bounds = preserveBounds ? null : recenterBounds(window.getBounds(), screen.getAllDisplays(), screen.getPrimaryDisplay(), size)
  if (bounds) window.setBounds(bounds)
  window.focus()
}

function showManager() {
  // 管理页窗口被系统销毁过（休眠唤醒，#117）：重建一个再交给 ready-to-show，
  // 不能对着已销毁的对象走 select / 摆位。
  if (!mainWindow || mainWindow.isDestroyed()) {
    // 核心还没起来时不提前建窗口：start() 走到最后会自己建。
    if (managerBase) createMainWindow()
    return
  }
  tabs?.action({ action: 'select', id: '' })
  revealWindow(mainWindow, MAIN_WINDOW)
}

/** 内部标签页：复用主窗口。主窗口不在（极少见）就退回系统浏览器，至少还能访问已经起来的实例。 */
function openInternalTab(target, session = '') {
  // 窗口被销毁后重建：标签页要挂到新的管理页窗口上，不能退回系统浏览器。
  if (!mainWindow || mainWindow.isDestroyed()) showManager()
  if (!mainWindow || mainWindow.isDestroyed() || !tabs?.alive) {
    shell.openExternal(withSessionLink(target.url, session))
    return
  }
  const record = instanceViews.presentInstance(target, { presentation: 'internal', explicit: true })
  if (session) instanceViews.openSession(record, session)
}

/**
 * 页面里点出来的链接：管理页自己 → 叫回管理页；属于某个 dsh 实例 → 按打开方式进标签 / 独立窗口；
 * 其余 http(s) 交给系统浏览器。通知里的 `#dsh-x-session=<id>` 要跟着带到实例页面，
 * 这样点击后不只切到那个实例，还会由页面内的客户端插件直接打开对应会话。
 * data:/blob: 不是能给系统打开的地址，宁可不理。
 */
function openLink(url) {
  try {
    if (sameOrigin(url, managerUrl())) {
      showManager()
      return
    }
    const own = state.instances.find((target) => target.url && sameOrigin(url, target.url))
    const sessionId = own ? sessionLinkInUrl(url) : ''
    const session = sessionId ? sessionLink(sessionId) : ''
    if (internalMode(state) && own) {
      openInternalTab(own, session)
      return
    }
    if (windowMode(state) && own) {
      // 本机链接可能没有 token，使用这个实例自己的完整认证地址
      openDshWindow(withSessionLink(own.url, session))
      return
    }
    if (isWebUrl(url)) shell.openExternal(url)
  } catch (error) {
    // 链接/弹窗入口没有 HTTP 响应接收错误；迁移被拒绝时提示原因，仍由调用方拦下导航。
    dialog.showErrorBox(state.lang === 'en' ? 'Could not open page' : '无法打开页面', error.message)
  }
}

/** 旧核心的 URL 入口：识别已有身份后与新协议共用登记器。 */
function openDshWindow(url) {
  const sessionId = sessionLinkInUrl(url)
  const record = instanceViews.presentInstance(legacyWindowTarget(url, managerUrl(), state.instances), { presentation: 'window', explicit: true })
  if (sessionId) instanceViews.openSession(record, sessionLink(sessionId))
}

function createDshWindow(bounds) {
  const window = new BrowserWindow({
    ...DSH_WINDOW,
    ...(bounds ? { ...bounds, minWidth: Math.min(DSH_WINDOW.minWidth, bounds.width), minHeight: Math.min(DSH_WINDOW.minHeight, bounds.height) } : {}),
    title: 'DSH',
    show: false,
    frame: false,
    ...(IS_WINDOWS ? { icon: ICON_FILE } : {}),
    backgroundColor: tabBaseColor(resolveDark(state.theme, nativeTheme.shouldUseDarkColors)),
    // 这张本地顶栏只得到窗口/标签命令，DSH 内容仍只在原可迁移视图里。
    webPreferences: managerPreferences(),
  })
  const host = new InstanceWindow(window, {
    quitting: () => quitting,
    dispose: (id) => instanceViews.disposeView(id),
    retire: (record) => instanceViews.retire(record),
    touch: (record) => instanceViews.touch(record),
    restore: (record) => instanceViews.restoreView(record),
    reveal: (target, options) => revealWindow(target, DSH_WINDOW, options),
    titles: syncInstanceTitles,
    changed: syncTabDetachMenu,
    systemDark: () => nativeTheme.shouldUseDarkColors,
    detach: () => ({ supported: canMigrateTabs(), drag: canDragTabs(), merge: canMigrateTabs(), deferred: canDragTabs() }),
    reducedMotion: () => prefs.reduceMotion,
    hidden: () => {
      // 隐藏后如果没有可用的托盘能叫回来，就把管理页重新叫到前台，避免无窗口无托盘隐身。
      if (!trayController.ensureTray() && !tabHosts().some((item) => item.window.isVisible())) showManager()
    },
  })
  host.detacher = createTabDetacher(host)
  guardTabDrag(host)
  host.fade = new WindowFade(host, { enabled: () => {
    const animation = systemPreferences.getAnimationSettings()
    return !prefs.reduceMotion && !animation.prefersReducedMotion && animation.shouldRenderRichAnimation && !quitting
  } })
  host.chromeUrl = `${managerUrl()}tab-window.html`
  host.preferences(true, state.lang, state.theme)
  window.on('focus', () => { host.focusOrder = ++windowFocusSerial; syncTabDetachMenu() })
  window.on('blur', syncTabDetachMenu)
  bindWindowBackgroundThrottling(window, () => host)
  const fallback = () => {
    if (window.isDestroyed() || host.chromeUrl.startsWith('data:')) return
    host.chromeUrl = dataUrl(tabWindowFallbackPage())
    host.chromeFallback = true
    window.loadURL(host.chromeUrl).catch(() => {})
  }
  const hostRecovery = createRendererRecovery({
    log: (line) => shellLog(String(line)),
    recover: () => { if (!window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.reload() },
    fallback: () => fallback(),
  })
  guardManager(window.webContents, () => host, hostRecovery)
  window.webContents.on('did-navigate', (_event, url, status) => { if (url === host.chromeUrl && status >= 400) fallback() })
  window.loadURL(host.chromeUrl).catch(fallback)
  return host
}

function syncInstanceTitles() {
  const records = [...instanceViews.targets.values()].filter((record) => record.host?.kind === 'window')
  for (const record of records) {
    if (record.host.selected !== record.target.id) continue
    const duplicates = records.some((other) => other !== record && other.target.title === record.target.title)
    const title = instanceWindowTitle(record, duplicates)
    // 旧核心没有目录显示名时加窗口序号，避免系统窗口菜单里出现完全相同的标题。
    const suffix = duplicates && !record.target.homeName ? ` · ${record.viewId.split('-').at(-1)}` : ''
    record.host.window.setTitle(title + suffix)
  }
}

/**
 * 应用菜单。没有它 ⌘Q / ⌘C / ⌘V 不灵。「退出」不用系统预设项：那会绕过管理服务的收尾
 * （停 dsh、通知页面），所以换成自己的项、走和托盘同一条路。⌘W 只是把窗口藏起来。
 */
function appMenu() {
  return Menu.buildFromTemplate([
    {
      label: 'DSH-X',
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { label: 'Quit DSH-X', accelerator: 'Command+Q', click: () => quit() },
      ],
    },
    { role: 'editMenu' },
    {
      label: 'Window',
      submenu: [
        { role: 'minimize' },
        { role: 'togglefullscreen' },
        { id: 'detach-tab', label: '移到新窗口', enabled: false,
          click: (_item, window) => {
            const host = tabHosts().find((host) => host.window === window)
            if (host?.detacher.canCreateWindow(host.selected)) host.detacher.detach({ id: host.selected })
          } },
        { label: 'Close Window', accelerator: 'Command+W', click: (_item, window) => closeWindow(window) },
      ],
    },
  ])
}

/**
 * ⌘W：标签条显示时由管理页 / 标签页的 before-input-event 先接住（关标签）；
 * 走到菜单这里说明没有标签可关，就把当前窗口藏起来。
 * 主窗口走 close()，让 createMainWindow 的 close 处理统一决定「隐藏还是退出」（关掉托盘开关时是退出）。
 */
function closeWindow(window) {
  if (!window) return
  window.close()
}

/**
 * 托盘图标：Windows 直接把多尺寸 ICO 交给 Electron——它按 GetSystemMetrics(SM_CXSMICON)
 * 从 ICO 里取当前 DPI 对应的那一帧（100% → 16、125% → 20、150% → 24、200% → 32）。
 * 先 resize 成 16 会把这些帧全丢掉，系统再把 16 放大到 20/24，托盘就糊了。
 * mac/Linux 用 tray.png 生成 1x + 2x 两档：Retina 菜单栏按 2x 取图，只给 1x 会被拉大。
 */
function trayImage() {
  const source = nativeImage.createFromPath(TRAY_ICON_FILE)
  if (IS_WINDOWS) return source
  const image = source.resize({ width: TRAY_ICON_POINTS, height: TRAY_ICON_POINTS, quality: 'best' })
  image.addRepresentation({
    scaleFactor: 2,
    width: TRAY_ICON_POINTS * 2,
    height: TRAY_ICON_POINTS * 2,
    buffer: source.resize({ width: TRAY_ICON_POINTS * 2, height: TRAY_ICON_POINTS * 2, quality: 'best' }).toPNG(),
  })
  return image
}

function applyState(next) {
  state = next
  syncNativeTheme()
  server?.pushDesktopInfo?.(desktopInfo())
  trayController.syncTrayMenu()
  instanceViews?.preferences(state.lang, resolveDark(state.theme, nativeTheme.shouldUseDarkColors))
  instanceViews?.follow(state.instances, state.launches)
  tabs?.preferences(internalMode(state), state.lang, state.theme)
  for (const host of tabHosts()) if (host !== tabs) host.preferences(true, state.lang, state.theme)
}

/**
 * 主题设置要一起管到托盘右键菜单这类 Chromium 自绘的控件。
 *
 * 菜单是 Chromium 画的（Windows 上也不是 Win32 原生菜单），配色只认 nativeTheme.themeSource，
 * 外壳自己的 theme 设置它看不见：不设置的话菜单永远跟操作系统走，主窗口深色、菜单浅色，
 * 而 Windows 10 的系统菜单又改不了颜色。
 *
 * themeSource 是进程级的，Electron 没有按窗口设的接口，所以跟着变的是整个外壳，
 * 内嵌的 dsh 页面里 prefers-color-scheme 也一起变（dsh 自己把主题钉成固定深/浅色的不受影响，
 * 只有它选「跟随系统」的会跟着走）。设置里选「跟随系统」时这里也保持 system：
 * 菜单跟系统走，主窗口的深浅色也跟着系统，两边还是一致。
 */
function syncNativeTheme() {
  const source = nativeThemeSource(state.theme)
  if (nativeTheme.themeSource === source) return
  nativeTheme.themeSource = source
}

function clearBrowserData(scope) {
  return clearBrowserPartitionData(scope, { session, browserGuests, app })
}

/**
 * 有活动 Agent 任务/后台 job/已武装的定时提醒时，退出、更新或重启前用原生框再确认一次。
 * 默认按钮放在「取消」，回车不能误中断任务。
 */
async function confirmTaskRisk({ kind, activeTasks = false, scheduledTasks = false, unknown = false, activeAgents = 0, activeJobs = 0, armedSchedules = 0 }) {
  const en = state.lang === 'en'
  const lines = []
  if (activeTasks) {
    const count = Math.max(0, Number(activeAgents) || 0) + Math.max(0, Number(activeJobs) || 0)
    lines.push(en ? `Running agent work or background jobs: ${count}` : `正在运行的 Agent 任务/后台任务：${count} 个`)
  }
  if (scheduledTasks) {
    lines.push(en ? `Armed scheduled reminders: ${Math.max(0, Number(armedSchedules) || 0)}` : `已启用的定时提醒：${Math.max(0, Number(armedSchedules) || 0)} 个`)
  }
  if (unknown) lines.push(en ? 'Some instances could not be inspected; they may still be working.' : '部分实例无法确认状态，可能仍有任务在运行。')
  const update = kind === 'shell-update' || kind === 'self-install' || kind === 'core-update'
  const confirmLabel = kind === 'quit'
    ? (en ? 'Quit anyway' : '仍然退出')
    : kind === 'restart'
      ? (en ? 'Restart anyway' : '仍然重启')
      : update ? (en ? 'Update anyway' : '继续更新') : (en ? 'Continue' : '继续')
  const message = kind === 'quit'
    ? (en ? 'DSH-X has tasks that may be interrupted. Quit anyway?' : '还有任务可能被中断，仍要退出吗？')
    : kind === 'restart'
      ? (en ? 'DSH-X has tasks that may be interrupted. Restart anyway?' : '还有任务可能被中断，仍要重启吗？')
      : (en ? 'DSH-X has tasks that may be interrupted. Update anyway?' : '还有任务可能被中断，仍要继续更新吗？')
  const options = {
    type: 'warning',
    title: 'DSH-X',
    message,
    detail: lines.join('\n'),
    buttons: [confirmLabel, en ? 'Cancel' : '取消'],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
  }
  try {
    const owner = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null
    const result = owner ? await dialog.showMessageBox(owner, options) : await dialog.showMessageBox(options)
    return result.response === 0
  } catch (error) {
    console.error('confirmTaskRisk failed', error)
    return false
  }
}

/** 托盘「退出」/ ⌘Q：先查活动任务（有风险弹原生确认），否则保持原来的「还有实例在跑」确认。 */
async function quit() {
  if (quitting) return
  if (!server) {
    app.exit(0)
    return
  }
  // 已经在等回答就不再叠一个确认框；用户答完由第一次调用接着走
  if (quitConfirm || quitPreparing) return
  quitPreparing = true
  quitRequested = true
  let allowed = false
  try {
    let risk = null
    try {
      risk = typeof server.inspectActiveTasks === 'function' ? await server.inspectActiveTasks() : null
    } catch (error) {
      console.error('task inspection before quit failed', error)
      risk = { risky: true, unknown: true }
    }
    allowed = risk?.risky
      ? await confirmTaskRisk({ kind: 'quit', ...risk })
      : await confirmQuitWithInstances()
  } finally {
    quitPreparing = false
  }
  if (!allowed) {
    quitRequested = false
    return
  }
  quitting = true
  await fetch(`${managerUrl()}api/quit`, { method: 'POST', body: '{}', signal: AbortSignal.timeout(TRAY_REQUEST_TIMEOUT_MS) })
    .then((res) => { if (!res.ok) throw new Error(`HTTP ${res.status}`) })
    .catch(() => server.shutdown().finally(() => exitApp(0)))
}

/**
 * 退出前的确认：还有实例在跑时让管理页弹确认框（页面里那套 appConfirm，不用系统原生框，
 * 和整套界面一致）。窗口藏着或停在标签页上时先把管理页叫回来，否则确认框看不见。
 * 没有实例、或者窗口根本不在，直接放行——问不出口不能让退出卡死。
 */
function confirmQuitWithInstances() {
  const count = liveInstanceCount()
  if (!count || !mainWindow || mainWindow.isDestroyed()) return Promise.resolve(true)
  showManager()
  let settleQuit
  const promise = new Promise((resolve) => {
    const timer = setTimeout(() => settleQuit(false), QUIT_CONFIRM_TIMEOUT_MS)
    settleQuit = (ok) => {
      clearTimeout(timer)
      quitConfirm = null
      resolve(ok)
    }
  })
  quitConfirm = { promise, settle: settleQuit }
  const contents = mainWindow.webContents
  const send = () => {
    // 等页面画完的这段时间里可能已经超时（或者窗口关了）：别再补一个没人接的框
    if (!quitConfirm) return
    try {
      contents.send(SHELL_CHANNEL, JSON.stringify({ action: 'confirm-quit', instances: count }))
    } catch {
      // 发不出去（窗口正在销毁）：按放行处理，和「窗口不在就不问」同一个取舍
      settleQuitConfirm(true)
    }
  }
  // 页面正在加载（刚崩过重载、或启动还没画完）时监听脚本还没挂上，等它画完再问；
  // 30 秒的等待上限在那头兜着，不会一直等下去
  if (contents.isLoading()) contents.once('did-finish-load', send)
  else send()
  return promise
}

function settleQuitConfirm(ok) {
  quitConfirm?.settle(ok === true)
}

/**
 * 现在还有几个实例在跑（running / starting）。核心就在本进程里时同步取最新的，1.5 秒
 * 轮询到的状态可能慢一拍；旧核心没有 trayStateText 这个导出时退回轮询那份。
 */
function liveInstanceCount() {
  try {
    if (typeof server?.trayStateText === 'function') return liveInstances(parseTrayState(server.trayStateText()).instances).length
  } catch { /* 退回轮询状态 */ }
  return liveInstances(state.instances).length
}

let exiting = false

/** 释放外壳侧常驻定时器与系统防休眠句柄：exitApp 与 will-quit 共用，幂等可重入。 */
function cleanupShellResources() {
  autoUpdate.stop()
  trayController.stop()
  if (typeof stopIdleSweepLoop === 'function') stopIdleSweepLoop()
  if (typeof mainWindowIdle !== 'undefined') mainWindowIdle.stop()
  if (powerBlocker !== null) {
    try { powerSaveBlocker.stop(powerBlocker) } catch { /* 已经停了 */ }
    powerBlocker = null
  }
}

/** 管理服务收尾之后（退出 / 自更新）真正退出：先放行窗口的 close、清定时器与防休眠，再退出进程。 */
async function exitApp(code = 0) {
  if (exiting) return
  exiting = true
  quitting = true
  cleanupShellResources()
  stopTabDrag()
  instanceViews?.dispose()
  // 退出清理的单测只抽这段 vm 执行，fileDrag 的模块级声明不在它的上下文里。
  if (typeof fileDrag !== 'undefined') {
    try { await fileDrag?.dispose?.() } catch (error) { console.error('fileDrag cleanup failed', error) }
  }
  app.exit(code)
}

// 程序坞图标：只把窗口叫回来、不切标签。用户停在内部标签页上时点它是想回到刚才那一页，
// 走 showManager 会先切回管理页（托盘「打开启动器」、通知这类入口要的才是那个）。
app.on('activate', () => {
  // 窗口被系统销毁过（#117）：程序坞也得能把它叫回来，重建后再显示。
  if (!mainWindow || mainWindow.isDestroyed()) showManager()
  else revealWindow(mainWindow, MAIN_WINDOW)
})
// 系统也能直接结束我们（程序坞右键「退出」、注销关机）：先让服务停掉 dsh，否则 dsh 子进程会留下来
app.on('before-quit', (event) => {
  if (quitting || !server) return
  event.preventDefault()
  quit()
})
// 窗口全关了也不退：托盘还在（默认行为在 macOS 上本来就不退，这里写明白）。
// 但托盘真不可用时不能留下无窗口无托盘的隐身进程：托盘补不回来就重新叫出管理页，或干净退出。
app.on('window-all-closed', () => {
  if (quitting || exiting || quitRequested) return
  if (trayController.ensureTray()) return
  if (managerBase) {
    shellLog('所有窗口已关闭且托盘不可用，重新打开管理页窗口')
    showManager()
  } else {
    void quit()
  }
})
app.on('will-quit', () => {
  quitting = true
  cleanupShellResources()
  stopTabDrag()
  instanceViews?.dispose()
  if (typeof fileDrag !== 'undefined') void fileDrag?.dispose?.().catch(() => {})
})
// 渲染/GPU/网络等子进程崩溃：写崩溃日志；GPU 进程重启后强制重绘所有窗口，避免整片黑屏。
function repaintShellWindows() {
  try { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.invalidate?.() } catch { /* 窗口已销毁 */ }
  for (const host of tabHosts()) {
    try { host.window.webContents?.invalidate?.() } catch { /* 窗口已销毁 */ }
  }
}
app.on('child-process-gone', (_event, details = {}) => {
  const type = String(details.type || '')
  const reason = String(details.reason || 'unknown')
  const exitCode = details.exitCode
  if (CLEAN_EXITS.has(reason)) return
  crashLog('子进程退出', reason, `type=${type} name=${details.name || '-'} exitCode=${exitCode ?? '-'}`)
  if (type === 'GPU') {
    // Chromium 会自动拉起新的 GPU 进程；等它回来后再请求一次完整重绘，别让窗口停在最后一帧黑屏。
    setTimeout(() => repaintShellWindows(), 800)
    setTimeout(() => repaintShellWindows(), 2500)
  }
})
