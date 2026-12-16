// 必须是第一个 import：它在核心与桌面壳求值之前补好 PATH、Windows 系统变量、Linux 独立 Node 与外壳标记（见 env.mjs）
import { APP_DIR } from './env.mjs'
import { BrowserWindow, app, net } from 'electron'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { resolveDesktopShellEntry } from './boot-resolve.mjs'
import { createCoreBootstrap } from './core-bootstrap.mjs'
import { createCoreRecovery, isEnvironmentStartupError } from './core-recovery.mjs'
import { bundledCoreDir, resolvePackagedCore } from './core-seed.mjs'
import { dataUrl, errorPage } from './pages.mjs'
import { readPrefs } from './prefs.mjs'
import { shellRelaunchOptions } from './relaunch.mjs'
import { createUpdater } from './updater.mjs'

/**
 * DSH-X 薄引导壳（resources/app/shell/boot.mjs）。
 *
 * 只承担「改了必须重打安装包」的启动期职责：
 * 1. 读取 settings.json 的 hardwareAcceleration（必须在 app ready 前决定）并设置 userData 与单实例锁；
 * 2. 解析/离线播种/首次在线拉取活动核心（core/current）；
 * 3. 动态加载活动核心里的可热更桌面壳（core/current/shell/main.mjs），把 electron-updater 与核心恢复能力注入进去；
 * 4. 热更后的桌面壳若在加载或初始化阶段崩溃，自动拉黑并回退到上一份核心（core/previous），绝不把桌面端变砖。
 *
 * 之后的窗口、标签页、托盘、内置浏览器、快捷键、IPC 桥等桌面功能都在 core/current/shell/ 里，
 * 随 dsh-x-core npm 包在线热更，不再需要重发三平台安装包。
 */

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const IS_MAC = process.platform === 'darwin'
const IS_WINDOWS = process.platform === 'win32'
const ACTIVE_CORE = join(APP_DIR, 'core', 'current')
const PREVIOUS_CORE = join(APP_DIR, 'core', 'previous')
const PENDING_CORE = join(APP_DIR, 'core', 'pending')
const BUNDLED_CORE = bundledCoreDir(process.resourcesPath)
const SOURCE_CORE = existsSync(join(ROOT, 'src', 'server.js')) ? join(ROOT, 'src') : ''
const BOOT_ASSET_DIR = existsSync(join(ROOT, 'src', 'assets')) ? join(ROOT, 'src', 'assets') : join(ROOT, 'assets')
const ICON_FILE = join(BOOT_ASSET_DIR, 'icon.png')
const ERROR_WINDOW = { width: 560, height: 300, logHeight: 420 }
const VERSION = JSON.parse(readFileSync(join(HERE, 'package.json'), 'utf8')).version

const PREFS_FILE = join(APP_DIR, 'settings.json')
const prefs = readPrefs(PREFS_FILE)

// 硬件加速必须在 app ready 之前决定（Chromium 启动后再关无效）。
if (prefs.hardwareAcceleration === false) app.disableHardwareAcceleration()

/** 重启外壳：AppImage 要重启 APPIMAGE 本身，process.execPath 是挂载目录里的临时二进制。 */
function relaunchApp() {
  app.relaunch(shellRelaunchOptions(process.argv.slice(1), process.env))
  app.exit(0)
}

const { recoverCore, failedCoreVersions, markHealthy } = createCoreRecovery({
  appDir: APP_DIR,
  relaunch: relaunchApp,
})

function resolveBootLang() {
  try {
    const stored = JSON.parse(readFileSync(PREFS_FILE, 'utf8'))
    if (stored.lang === 'en') return 'en'
    if (stored.lang === 'zh') return 'zh'
  } catch { /* ignore */ }
  try {
    const langs = app.getPreferredSystemLanguages()
    if (langs.length && !/^zh\b/i.test(String(langs[0] || ''))) return 'en'
  } catch { /* ignore */ }
  return 'zh'
}

function showStartupError(title, message, detail) {
  const height = String(detail).split('\n').length > 2 ? ERROR_WINDOW.logHeight : ERROR_WINDOW.height
  const window = new BrowserWindow({
    width: ERROR_WINDOW.width,
    height,
    resizable: false,
    title: 'DSH-X',
    ...(IS_MAC ? { titleBarStyle: 'hiddenInset' } : { icon: ICON_FILE }),
    backgroundColor: '#15171c',
    webPreferences: { sandbox: true, contextIsolation: true },
  })
  window.on('closed', () => app.exit(1))
  window.loadURL(dataUrl(errorPage(title, message, detail)))
}

const { setupCore } = createCoreBootstrap({
  app,
  BrowserWindow,
  net,
  isMac: IS_MAC,
  appDir: APP_DIR,
  activeCore: ACTIVE_CORE,
  previousCore: PREVIOUS_CORE,
  version: VERSION,
  getLang: resolveBootLang,
  failedCoreVersions,
  showStartupError,
})

function resolveCoreDir() {
  if (process.env.DSH_CORE_DIR) return process.env.DSH_CORE_DIR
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

let secondInstanceHandler = null
let pendingSecondInstance = false

// 必须在 ready 和单实例锁之前设：两者都按 userData 定位。
app.setPath('userData', join(APP_DIR, 'electron'))

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (secondInstanceHandler) secondInstanceHandler()
    else pendingSecondInstance = true
  })
  app.whenReady()
    .then(boot)
    .catch((error) => showStartupError('DSH-X 启动失败', '外壳引导阶段出错。', error?.stack || String(error)))
}

async function boot() {
  if (IS_WINDOWS) app.setAppUserModelId('io.github.yyh-001.dsh-x')
  if (IS_MAC) app.setAboutPanelOptions({ applicationName: 'DSH-X', applicationVersion: VERSION })

  let coreDir = resolveCoreDir()
  if (!coreDir) {
    coreDir = await setupCore()
    if (!coreDir) return
  }

  if (app.isPackaged) process.env.DSH_CORE = '1'
  process.env.DSH_SHELL_VERSION = VERSION
  if (!process.env.DSH_SYSTEM_LANGS) {
    try {
      const langs = app.getPreferredSystemLanguages().map((item) => String(item || '').trim()).filter(Boolean)
      if (langs.length) process.env.DSH_SYSTEM_LANGS = langs.join(',')
    } catch { /* 取不到就让核心退回 Intl */ }
  }
  process.env.DSH_ELECTRON_BIN = process.execPath

  const { entry, source } = resolveDesktopShellEntry({
    coreDir,
    bootDir: HERE,
    bundledCoreDir: BUNDLED_CORE,
  })
  if (!entry) {
    if (recoverCore(coreDir, { error: new Error(`missing desktop shell main.mjs in ${coreDir}`) })) return
    showStartupError('桌面壳缺失', '找不到启动器桌面入口文件。', coreDir)
    return
  }

  const bootContext = {
    coreDir,
    shellVersion: VERSION,
    bootAssetsDir: BOOT_ASSET_DIR,
    desktopSource: source,
    createUpdater,
    recoverCore,
    failedCoreVersions,
    markHealthy,
    relaunchApp,
    onSecondInstance(handler) {
      secondInstanceHandler = typeof handler === 'function' ? handler : null
      if (secondInstanceHandler && pendingSecondInstance) {
        pendingSecondInstance = false
        secondInstanceHandler()
      }
    },
  }
  // 必须在动态 import 之前挂上：告知 shell/main.mjs 由薄引导壳托管启动，跳过重复的单实例锁与 whenReady。
  globalThis.__DSH_BOOT__ = bootContext

  let desktopMod
  try {
    desktopMod = await import(pathToFileURL(entry).href)
  } catch (error) {
    if (source === 'core' && !isEnvironmentStartupError(error, coreDir) && recoverCore(coreDir, { error })) return
    showStartupError('桌面壳加载失败', '无法加载启动器桌面模块。', `${entry}\n${error?.stack || String(error)}`)
    return
  }

  if (typeof desktopMod.startDesktopShell !== 'function') {
    const error = new Error(`桌面壳入口缺少 startDesktopShell 导出：${entry}`)
    if (source === 'core' && recoverCore(coreDir, { error })) return
    showStartupError('桌面壳格式无效', '当前核心缺少桌面壳启动入口。', error.message)
    return
  }

  try {
    await desktopMod.startDesktopShell(bootContext)
  } catch (error) {
    if (source === 'core' && !isEnvironmentStartupError(error, coreDir) && recoverCore(coreDir, { pendingOnly: true, error })) return
    showStartupError('桌面壳启动失败', '启动器桌面模块初始化时出错。', `${entry}\n${error?.stack || String(error)}`)
  }
}
