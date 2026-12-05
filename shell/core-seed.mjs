// 安装包内置核心（resources/core）的解析与本地离线播种。
//
// 为什么独立成模块：
// - 零 Electron 依赖、零 src/ 依赖，可直接由 node --test 在临时目录里完整单测；
// - 新装或离线环境直接把安装包里的 resources/core 同步到 <APP_DIR>/core/current 启动，
//   无需卡首次启动联网下载或镜像源未同步；
// - 已安装老用户若已有兼容且版本不低于内置核心的 core/current（例如通过 npm 更新到了新版），
//   原样沿用，绝不倒退覆盖。

import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { compareVersions } from './core-fetch.mjs'

/** 核心目录里需要可执行位的 POSIX 包装脚本（macOS / Linux）。 */
export const POSIX_NODE_SHIMS = ['node', 'npm', 'npx', 'pnpm', 'pnpx']

/** 安装包内置核心目录（Windows/Linux 为 resources/core，macOS 为 Contents/Resources/core）。 */
export function bundledCoreDir(resourcesPath = process.resourcesPath) {
  return resourcesPath ? join(resourcesPath, 'core') : ''
}

/** 读取核心目录的 package.json（必须同时存在 server.js 才算完整核心）；缺失或损坏返回 null。 */
export function readCorePackage(dir) {
  if (!dir || !existsSync(join(dir, 'server.js')) || !existsSync(join(dir, 'package.json'))) return null
  try {
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    return pkg && typeof pkg === 'object' ? pkg : null
  } catch {
    return null
  }
}

/**
 * 核心声明的 Electron 版本是否和当前外壳匹配。
 * 与 shell/core-fetch.mjs 的 pickCoreRelease 语义一致：未声明 dshX.electron 时按兼容处理，
 * 声明了则精确匹配（包含 patch 位，避免原生视图行为差异）。
 */
export function isElectronCompatible(pkg, electronVersion) {
  if (!pkg || typeof pkg !== 'object') return false
  const declared = String(pkg?.dshX?.electron || '').trim()
  const current = String(electronVersion || '').trim()
  return !current || !declared || declared === current
}

/**
 * 纯决策函数：根据用户目录 core/current、安装包内置 resources/core、当前 Electron 版本与黑名单，
 * 决定本次启动动作：
 * - use-active：沿用用户目录 core/current（已兼容且不旧于可用内置核心）
 * - seed-bundled：从安装包 resources/core 离线播种/升级到 core/current
 * - download-npm：本地无可用核心，回退 setupCore() 联网从 npm 拉取
 */
export function decideCoreAction({ activePkg = null, bundledPkg = null, electronVersion = '', failedVersions = [] } = {}) {
  const failed = new Set(
    (Array.isArray(failedVersions) ? failedVersions : [])
      .map((item) => String(item || '').trim())
      .filter(Boolean),
  )
  const activeCompatible = Boolean(activePkg && isElectronCompatible(activePkg, electronVersion))
  const activeVersion = String(activePkg?.version || '').trim()
  const bundledVersion = String(bundledPkg?.version || '').trim()
  const bundledCompatible = Boolean(bundledPkg && bundledVersion && isElectronCompatible(bundledPkg, electronVersion))
  const bundledUsable = Boolean(bundledCompatible && !failed.has(bundledVersion))

  if (activeCompatible) {
    if (!bundledUsable || compareVersions(activeVersion, bundledVersion) >= 0) {
      return {
        action: 'use-active',
        reason: bundledUsable ? 'active-up-to-date' : 'bundled-unavailable',
        version: activeVersion,
        canFallbackActive: true,
      }
    }
    return {
      action: 'seed-bundled',
      reason: 'bundled-newer',
      version: bundledVersion,
      canFallbackActive: true,
    }
  }

  if (bundledUsable) {
    return {
      action: 'seed-bundled',
      reason: activePkg ? 'active-electron-mismatch' : 'missing-active',
      version: bundledVersion,
      canFallbackActive: false,
    }
  }

  const reason = !bundledPkg || !bundledVersion
    ? 'no-bundled'
    : !bundledCompatible
      ? 'bundled-electron-mismatch'
      : 'bundled-failed'
  return {
    action: 'download-npm',
    reason,
    version: '',
    canFallbackActive: false,
  }
}

/**
 * 把安装包内置核心（bundledDir）离线原子同步到用户目录（activeDir）。
 * - 先拷到 <activeDir>.seed-<pid> 暂存并校验 server.js / package.json，非 Windows 补齐 POSIX 包装权限；
 * - 若 activeDir 已存在，先备份到 previousDir 供异常回滚；
 * - renameSync 换入 activeDir 并写 core/pending，万一内置核心异常起不来，recoverCore 可拉黑它并转走在线兜底；
 * - 任何拷贝、权限或重命名异常都会清理暂存目录并尽量还原原有 activeDir。
 */
export function seedBundledCore({
  bundledDir,
  activeDir,
  previousDir = '',
  pendingFile = '',
  platform = process.platform,
  now = Date.now,
  cpImpl = cpSync,
  chmodImpl = chmodSync,
  renameImpl = renameSync,
} = {}) {
  const bundledPkg = readCorePackage(bundledDir)
  if (!bundledPkg || !String(bundledPkg.version || '').trim()) {
    throw new Error(`内置核心不完整或缺少版本号：${bundledDir || '（空）'}`)
  }
  if (!activeDir) throw new Error('缺少目标核心目录 activeDir')

  const staging = `${activeDir}.seed-${process.pid}`
  mkdirSync(dirname(activeDir), { recursive: true })
  rmSync(staging, { recursive: true, force: true })

  let backedUp = false
  try {
    cpImpl(bundledDir, staging, { recursive: true, force: true })
    if (!existsSync(join(staging, 'server.js')) || !existsSync(join(staging, 'package.json'))) {
      throw new Error('内置核心暂存副本缺少 server.js 或 package.json')
    }
    if (platform !== 'win32') {
      for (const name of POSIX_NODE_SHIMS) {
        const shim = join(staging, 'node', name)
        if (existsSync(shim)) chmodImpl(shim, 0o755)
      }
    }
    if (existsSync(activeDir)) {
      if (previousDir) {
        rmSync(previousDir, { recursive: true, force: true })
        mkdirSync(dirname(previousDir), { recursive: true })
        renameImpl(activeDir, previousDir)
        backedUp = true
      } else {
        rmSync(activeDir, { recursive: true, force: true })
      }
    }
    try {
      renameImpl(staging, activeDir)
    } catch (error) {
      // 换入失败时尽量把备份还回原位，不破坏用户原有的 core/current
      if (backedUp && !existsSync(activeDir) && existsSync(previousDir)) {
        try { renameImpl(previousDir, activeDir) } catch { /* 尽量恢复，不掩盖原始异常 */ }
      }
      throw error
    }
    if (pendingFile) {
      try {
        mkdirSync(dirname(pendingFile), { recursive: true })
        writeFileSync(pendingFile, JSON.stringify({
          version: String(bundledPkg.version),
          source: 'bundled',
          at: now(),
        }))
      } catch { /* 写不进去只是少了回退保护 */ }
    }
    return {
      version: String(bundledPkg.version),
      dir: activeDir,
      backedUp,
    }
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

/**
 * 打包态核心解析与离线播种入口（供 shell/main.mjs 调用）。
 * 返回可直接加载的核心目录；返回空串表示本地无可用核心，需由 setupCore() 在线拉取。
 */
export function resolvePackagedCore({
  activeDir,
  bundledDir,
  previousDir = '',
  pendingFile = '',
  electronVersion = '',
  failedVersions = [],
  platform = process.platform,
  now = Date.now,
  log = console.log,
  warn = console.warn,
  seedImpl = seedBundledCore,
} = {}) {
  const activePkg = readCorePackage(activeDir)
  const bundledPkg = readCorePackage(bundledDir)
  const decision = decideCoreAction({ activePkg, bundledPkg, electronVersion, failedVersions })

  if (decision.action === 'use-active') return activeDir

  if (decision.action === 'seed-bundled') {
    if (decision.reason === 'active-electron-mismatch') {
      log(`核心是为 Electron ${activePkg?.dshX?.electron} 构建的，当前外壳是 ${electronVersion}，用安装包内置核心离线升级`)
    } else if (decision.reason === 'bundled-newer') {
      log(`安装包内置核心（${decision.version}）高于现有核心（${activePkg?.version}），离线升级到 ${activeDir}`)
    }
    try {
      const seeded = seedImpl({ bundledDir, activeDir, previousDir, pendingFile, platform, now })
      log(`已从安装包内置核心离线同步到 ${activeDir}（${seeded.version}）`)
      return activeDir
    } catch (error) {
      warn(`从安装包内置核心同步失败：${error?.message || error}`)
      if (decision.canFallbackActive && readCorePackage(activeDir)) {
        warn('保留原有 core/current 继续启动')
        return activeDir
      }
      return ''
    }
  }

  if (activePkg && !isElectronCompatible(activePkg, electronVersion)) {
    log(`核心是为 Electron ${activePkg?.dshX?.electron} 构建的，当前外壳是 ${electronVersion}，重新下载`)
  }
  return ''
}
