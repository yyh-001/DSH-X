import { existsSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 留在桌面安装包 resources/app/shell/ 里的薄引导壳文件清单。
 *
 * 只有这些引导期必需模块（环境初始化、硬件加速开关、单实例锁、核心播种/下载/回滚、
 * electron-updater）随平台安装包固化；其余桌面界面逻辑（主窗口、标签页、拖拽分窗、
 * 托盘、右键菜单、快捷键、内置浏览器 guest、IPC 桥、preload 等）全部随 dsh-x-core
 * 在线热更，改它们不再需要重发三平台 100MB+ 安装包。
 */
export const BOOT_SHELL_FILES = Object.freeze([
  'boot.mjs',
  'boot-resolve.mjs',
  'env.mjs',
  'prefs.mjs',
  'relaunch.mjs',
  'pages.mjs',
  'core-fetch.mjs',
  'core-seed.mjs',
  'core-bootstrap.mjs',
  'core-recovery.mjs',
  'updater.mjs',
  'package.json',
])

/**
 * 打包进 dsh-x-core（core/shell/）时排除的文件：
 * - boot.mjs / boot-resolve.mjs：属于安装包薄引导壳本身，运行时不会从核心层加载；
 * - updater.mjs：静态依赖 electron-updater，只在 resources/app/node_modules 里存在，
 *   由 boot.mjs 注入 createUpdater，核心包绝不携带它；
 * - package.json：外壳版本号必须以安装包 resources/app/shell/package.json 为准，
 *   避免核心更新后把旧/新外壳版本搞混。
 */
export const CORE_SHELL_EXCLUDED_FILES = Object.freeze([
  'boot.mjs',
  'boot-resolve.mjs',
  'updater.mjs',
  'package.json',
])

/**
 * 为薄引导壳解析桌面主入口（main.mjs）的路径，按优先级逐级回退：
 * 1. 活动核心自带的可热更桌面壳：`<coreDir>/shell/main.mjs`（正式热更路径，dev:core / dev:app 也走这里）
 * 2. 源码同目录：`<bootDir>/main.mjs`（`npm run electron` / `dev:shell` 源码运行，此时 coreDir 是 src/）
 * 3. 安装包内置基线核心：`<bundledCoreDir>/shell/main.mjs`（兜底：用户保留了旧版无 shell/ 的 core/current）
 *
 * @param {{ coreDir?: string, bootDir?: string, bundledCoreDir?: string, exists?: (path: string) => boolean }} options
 * @returns {{ entry: string, source: 'core' | 'local' | 'bundled' | '' }}
 */
export function resolveDesktopShellEntry({
  coreDir = '',
  bootDir = '',
  bundledCoreDir = '',
  exists = existsSync,
} = {}) {
  if (coreDir) {
    const candidate = join(coreDir, 'shell', 'main.mjs')
    if (exists(candidate)) return { entry: candidate, source: 'core' }
  }
  if (bootDir) {
    const candidate = join(bootDir, 'main.mjs')
    if (exists(candidate)) return { entry: candidate, source: 'local' }
  }
  if (bundledCoreDir) {
    const candidate = join(bundledCoreDir, 'shell', 'main.mjs')
    if (exists(candidate)) return { entry: candidate, source: 'bundled' }
  }
  return { entry: '', source: '' }
}
