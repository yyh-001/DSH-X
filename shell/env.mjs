import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * 外壳的进程环境，必须在 platform.js / server.js 求值之前定好（main.mjs 第一个 import 的就是本文件，
 * ES 模块按 import 顺序求值）：platform.js 在加载时就定下子进程用的 node（RUNTIME_NODE），
 * server.js 启动管理服务时还会再拼一次 PATH。
 */

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const IS_WINDOWS = process.platform === 'win32'
const IS_MAC = process.platform === 'darwin'

// Windows 下如果启动器是被精简/空环境父进程拉起的（缺少 SystemDrive / SystemRoot / USERPROFILE 等），
// Windows API（如 Shell 图标缓存、Crypto、FontCache）在展开 `%SystemDrive%\ProgramData\...` 时
// 拿不到变量就会保留字面量，直接在当前工作目录建出一个叫 `%SystemDrive%` 的目录。
// 在 Electron / Chromium / server.js 初始化前把缺失的 Windows 基础系统变量兜底补齐。
if (IS_WINDOWS) {
  const sysRoot = String(process.env.SystemRoot || process.env.WINDIR || '').trim() || 'C:\\Windows'
  const driveMatch = /^([A-Za-z]:)/.exec(sysRoot)
  const sysDrive = String(process.env.SystemDrive || '').trim() || (driveMatch ? driveMatch[1] : 'C:')
  if (!process.env.SystemRoot) process.env.SystemRoot = sysRoot
  if (!process.env.WINDIR) process.env.WINDIR = sysRoot
  if (!process.env.SystemDrive) process.env.SystemDrive = sysDrive
  if (!process.env.ProgramData) process.env.ProgramData = `${sysDrive}\\ProgramData`
  if (!process.env.ComSpec) process.env.ComSpec = join(sysRoot, 'system32', 'cmd.exe')
  let home = String(process.env.USERPROFILE || '').trim()
  if (!home) {
    try {
      const detected = String(homedir() || '').trim()
      if (/^[A-Za-z]:[\\/]/.test(detected)) home = detected
    } catch { /* ignore */ }
  }
  if (home) {
    if (!process.env.USERPROFILE) process.env.USERPROFILE = home
    if (!process.env.APPDATA) process.env.APPDATA = join(home, 'AppData', 'Roaming')
    if (!process.env.LOCALAPPDATA) process.env.LOCALAPPDATA = join(home, 'AppData', 'Local')
  }
  let tempDir = String(process.env.TEMP || process.env.TMP || '').trim()
  if (!tempDir) {
    try { tempDir = String(tmpdir() || '').trim() } catch { /* ignore */ }
    if (!tempDir && process.env.LOCALAPPDATA) tempDir = join(process.env.LOCALAPPDATA, 'Temp')
  }
  if (tempDir) {
    if (!process.env.TEMP) process.env.TEMP = tempDir
    if (!process.env.TMP) process.env.TMP = tempDir
  }
}
/** 从 Finder / 程序坞打开的应用只拿到 launchd 的精简 PATH；插件的构建脚本会用到 git 之类，补上常见位置。 */
const EXTRA_PATHS = ['/opt/homebrew/bin', '/usr/local/bin']

const ALREADY_INITIALIZED = globalThis.__DSH_ENV_INITIALIZED__ === true

// Linux 打包版用独立 Node，避开 Electron/GTK 与 sharp/libvips 的 GLib 符号冲突。
// 薄引导壳（resources/app/shell/env.mjs）已经初始化过进程环境后，热更核心里的 shell/env.mjs
// 再次被 import 时只提供 APP_DIR，绝不能把引导壳定好的 DSH_BUNDLED_NODE 删掉或重复改写 PATH。
const bundled = join(ROOT, 'node')
const linuxHostNode = join(bundled, 'node')
let nativeBundled = ''
if (!ALREADY_INITIALIZED) {
  if (process.platform === 'linux') {
    try {
      accessSync(linuxHostNode, constants.X_OK)
      if (statSync(linuxHostNode).isFile()) nativeBundled = linuxHostNode
    } catch { /* 旧外壳和源码树没有独立 Node */ }
  }
  if (nativeBundled) process.env.DSH_BUNDLED_NODE = nativeBundled
  else delete process.env.DSH_BUNDLED_NODE
}

// 系统 Node 只能在原 PATH 里找，不能把自己打包的 Node 或转调 Electron 的包装脚本认成系统版本。
const userDirs = String(process.env.PATH || '').split(delimiter).filter(Boolean)
if (!ALREADY_INITIALIZED) {
  const dirs = [...userDirs]
  if (!nativeBundled && existsSync(bundled)) dirs.unshift(bundled)
  for (const extra of EXTRA_PATHS) if (!dirs.includes(extra)) dirs.push(extra)
  process.env.PATH = [...new Set(dirs)].join(delimiter)
}

/** 每用户目录：和核心的 filemanager 同一套约定（%APPDATA%\DSH / ~/Library/Application Support/DSH / $XDG_CONFIG_HOME/DSH）。 */
const APP_DATA = IS_MAC
  ? join(homedir(), 'Library', 'Application Support')
  : IS_WINDOWS
    ? (process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'))
    : (process.env.XDG_CONFIG_HOME || join(homedir(), '.config'))
/** 和核心 platform.js 的 APP_DIR_ENV 同名（外壳不 import 核心）。 */
const APP_DIR_ENV = 'DSH_APP_DIR'
const appDirOverride = String(process.env[APP_DIR_ENV] || '').trim()
/**
 * 外壳认的每用户目录，main.mjs 也从这里拿：DSH_APP_DIR（绝对路径）优先，规则和核心的
 * FileManager.appDir 一致——同一进程里两边必须落在同一个目录，否则设置和核心会错位。
 * 本机并排跑的测试包靠它把单实例锁（userData 在这下面）和正式版分开。
 */
export const APP_DIR = appDirOverride && isAbsolute(appDirOverride) ? appDirOverride : join(APP_DATA, 'DSH')
const SETTINGS_FILE = join(APP_DIR, 'settings.json')

/**
 * 从用户自己的 PATH（外加 mac 的常见前缀）里找 node：显式路径优先，只填命令名时按 PATH 找。
 * 找不到返回空串。和 server.js 的 findSystemNode 是一份逻辑，但外壳不能 import 核心
 * （核心在用户目录的 core/current，更新后会整个换掉，外壳只认自己的文件）。
 */
function findSystemNode(explicit = '') {
  const name = IS_WINDOWS ? 'node.exe' : 'node'
  const searchDirs = [...userDirs, ...EXTRA_PATHS]
  const given = String(explicit || '').trim().replace(/^"(.*)"$/, '$1').trim()
  if (given) {
    if (existsSync(given)) return given
    // 只填了命令名（没带路径分隔符）：按 PATH 找。Windows 上还要补 PATHEXT 那几种后缀
    if (!/[\\/]/.test(given)) {
      const names = IS_WINDOWS && !/\.[a-z0-9]+$/i.test(given)
        ? [given, `${given}.exe`, `${given}.cmd`, `${given}.bat`]
        : [given]
      for (const dir of searchDirs) {
        for (const name of names) {
          const file = join(dir, name)
          if (existsSync(file)) return file
        }
      }
    }
    return ''
  }
  for (const dir of searchDirs) {
    const file = join(dir, name)
    if (existsSync(file)) return file
  }
  return ''
}

/**
 * 设置里选了「系统 node」就在这里定下 RUNTIME_NODE：platform.js 加载时优先用 DSH_RUNTIME_NODE，
 * 之后 server.js / registry.js / dsh shim 全跟着它走。找不到就回落到当前平台随包提供的 Node，
 * 管理页按「设置值 ≠ 生效值」提示没找到 / 重启后生效。
 * 用户环境里显式设了 DSH_RUNTIME_NODE（开发用）时以它为准，设置不覆盖。
 */
if (!process.env.DSH_RUNTIME_NODE) {
  let stored = {}
  try {
    stored = JSON.parse(readFileSync(SETTINGS_FILE, 'utf8'))
  } catch {
    // 没有设置文件（首次运行）或内容坏了：按默认的自带 Node 走
  }
  if (stored.nodeRuntime === 'system') {
    const found = findSystemNode(stored.systemNodePath)
    if (found) process.env.DSH_RUNTIME_NODE = found
  }
}

// 告诉管理服务：管理页由外壳自己的窗口承载、外壳会开内部标签页（server.js 的 shellWindowHost /
// internalTabsHost）。同进程，所以直接写自己的环境变量。
process.env.DSH_APP_WINDOW = '1'
process.env.DSH_INTERNAL_TABS = '1'
// 这个外壳认设置文件里的系统开关（硬件加速 / 更新通道 / 通知 / 托盘 / 防休眠，见 prefs.mjs）。
// 旧外壳没有这个标记，管理页据此把那一组开关标成「更新后可用」，而不是假装它们已经生效。
process.env.DSH_SHELL_PREFS = '1'
globalThis.__DSH_ENV_INITIALIZED__ = true
