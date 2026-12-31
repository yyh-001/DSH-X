/**
 * 外围缓存与历史残留安全诊断 / 清理服务：
 * - 严格白名单定位可安全重建的缓存与历史冗余目录，绝不触碰登录态 / Cookie / LocalStorage / IndexedDB / Preferences / Partitions 用户数据；
 * - 提供启动非阻塞巡检自愈：`DATA/tmp/npm-backup-*` 崩溃残留恢复与冗余清理、`APP_DIR/core/current.bak-*` 保留最新 1 份；
 * - 版本卸载 / 清理时同步清理对应的 `APP_DIR/plugin-profile/<ver>@*.json`。
 */
import { existsSync, lstatSync, readdirSync, statSync } from 'node:fs'
import { cp, lstat, mkdir, readdir, rename, rm, rmdir } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { readInstallRecord } from '../registry.js'
import { VERSION_RE } from '../version.js'
import { mapLimit } from '../storage-stats.js'

/** Electron / Chromium userData 下纯可重建缓存目录白名单；用户态目录一律禁止列入。 */
export const ELECTRON_CACHE_DIR_NAMES = new Set([
  'Cache',
  'Code Cache',
  'GPUCache',
  'DawnCache',
  'DawnGraphiteCache',
  'DawnWebGPUCache',
  'GrShaderCache',
  'ShaderCache',
  'GraphiteDawnCache',
])

const LOCKED_FILE_CODES = new Set(['EBUSY', 'EPERM', 'EACCES'])
const BACKUP_DIR_RE = /^npm-backup-(.+)-(\d+)-(\d+)$/

/** 校验 child 严格位于 parent 内部（不能等于 parent、不能逃逸出 parent、不能跨盘）。 */
export function isStrictlyInside(parent, child) {
  if (!parent || !child) return false
  const base = resolve(parent)
  const target = resolve(child)
  const rel = relative(base, target)
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

function defaultPidAlive(pid) {
  const num = Number(pid)
  if (!Number.isInteger(num) || num <= 0) return false
  try {
    process.kill(num, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

function hasValidDshBin(binFile) {
  try {
    if (!existsSync(binFile)) return false
    const info = statSync(binFile)
    return info.isFile() && info.size > 0
  } catch {
    return false
  }
}

function isRealDirectory(dir) {
  try {
    const info = lstatSync(dir)
    return !info.isSymbolicLink() && info.isDirectory()
  } catch {
    return false
  }
}

/** 清理指定版本对应的启动 CPU 账本（APP_DIR/plugin-profile/<ver>@*.json）。 */
export async function removePluginProfilesForVersion(version, appDir) {
  const ver = String(version || '').trim()
  if (!ver || !appDir) return 0
  const profileDir = join(appDir, 'plugin-profile')
  let entries
  try {
    entries = await readdir(profileDir, { withFileTypes: true })
  } catch {
    return 0
  }
  const prefix = `${ver}@`
  let removed = 0
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isFile()) continue
    if (!entry.name.startsWith(prefix) || !entry.name.endsWith('.json')) continue
    const target = join(profileDir, entry.name)
    if (!isStrictlyInside(profileDir, target)) continue
    try {
      await rm(target, { force: true })
      removed += 1
    } catch { /* 删不掉不影响版本卸载结果 */ }
  }
  return removed
}

const CORE_BACKUP_TS_RE = /^current\.bak-(\d{4})-?(\d{2})-?(\d{2})[-_T]?(\d{2})[-_:]?(\d{2})[-_:]?(\d{2})(?:[-_.](\d{1,3}))?(?=$|[^0-9])/

function parseCoreBackupTimestamp(name) {
  const match = CORE_BACKUP_TS_RE.exec(String(name || ''))
  if (!match) return 0
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  const second = Number(match[6])
  const ms = match[7] ? Number(match[7].padEnd(3, '0')) : 0
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return 0
  const ts = Date.UTC(year, month - 1, day, hour, minute, second, ms)
  return Number.isFinite(ts) ? ts : 0
}

function isCompleteCoreBackup(dir) {
  if (!existsSync(join(dir, 'package.json'))) return false
  return existsSync(join(dir, 'server.js')) || existsSync(join(dir, 'src', 'server.js'))
}

/** 列出多余的核心历史备份目录（APP_DIR/core/current.bak-*），始终保留最新 keep 份（默认 1）。 */
export function listExcessCoreBackups(coreParentDir, { keep = 1, activeCoreDir = '' } = {}) {
  if (!coreParentDir || !isRealDirectory(coreParentDir)) return []
  let entries = []
  try {
    entries = readdirSync(coreParentDir, { withFileTypes: true })
  } catch {
    return []
  }
  const activeResolved = activeCoreDir ? resolve(activeCoreDir) : ''
  const candidates = []
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue
    if (!entry.name.startsWith('current.bak-')) continue
    const full = join(coreParentDir, entry.name)
    if (!isStrictlyInside(coreParentDir, full)) continue
    if (activeResolved && resolve(full) === activeResolved) continue
    let birthtimeMs = 0
    let mtimeMs = 0
    try {
      const info = statSync(full)
      birthtimeMs = Number.isFinite(info.birthtimeMs) && info.birthtimeMs > 0 ? info.birthtimeMs : 0
      mtimeMs = Number.isFinite(info.mtimeMs) && info.mtimeMs > 0 ? info.mtimeMs : 0
    } catch {
      birthtimeMs = 0
      mtimeMs = 0
    }
    candidates.push({
      name: entry.name,
      path: full,
      complete: isCompleteCoreBackup(full),
      nameTs: parseCoreBackupTimestamp(entry.name),
      birthtimeMs,
      mtimeMs,
    })
  }
  // 完整备份始终优先于半删残骸保留，防止中断清理刷新了旧目录 mtime 导致反向保留残骸、误删最新完整备份
  candidates.sort((left, right) => {
    if (left.complete !== right.complete) return right.complete ? 1 : -1
    if (left.nameTs > 0 && right.nameTs > 0 && left.nameTs !== right.nameTs) {
      return right.nameTs - left.nameTs
    }
    const leftStatTs = left.birthtimeMs || left.mtimeMs
    const rightStatTs = right.birthtimeMs || right.mtimeMs
    if (rightStatTs !== leftStatTs) return rightStatTs - leftStatTs
    if (right.mtimeMs !== left.mtimeMs) return right.mtimeMs - left.mtimeMs
    return right.name.localeCompare(left.name)
  })
  return candidates.slice(Math.max(0, Number(keep) || 0))
}

/** 自动清理多余的历史 core/current.bak-* 备份，始终安全保留最新的 1 份且绝不触碰 current/。 */
export async function pruneCoreBackups(coreParentDir, { keep = 1, activeCoreDir = '', pushLog = () => {} } = {}) {
  const excess = listExcessCoreBackups(coreParentDir, { keep, activeCoreDir })
  const removed = []
  for (const item of excess) {
    try {
      await rm(item.path, { recursive: true, force: true })
      removed.push(item.name)
    } catch { /* 正在占用时忽略 */ }
  }
  if (removed.length) {
    pushLog(`已清理多余核心历史备份：${removed.join('、')}`)
  }
  return removed
}

/**
 * 启动巡检 DATA/tmp/npm-backup-*：
 * - 避开当前正在转换/安装或属主进程仍存活的备份；
 * - 若 versions/<ver> 已完整有效，安全清理冗余备份（避免残留 ~650 MiB 死目录）；
 * - 若 versions/<ver> 缺失或不完整且备份完整有效，自动恢复原 npm 版本。
 */
export async function reconcileNpmBackups({
  dataDir,
  versionDir,
  listedVersions,
  loadConfig,
  saveConfig,
  isBusyVersion = () => false,
  isPidAlive = defaultPidAlive,
  forgetNodeModulesStats = () => {},
  forgetStoreStats = () => {},
  onStoreOrphaned = () => {},
  pushLog = () => {},
} = {}) {
  if (!dataDir || typeof versionDir !== 'function') return { cleaned: [], restored: [] }
  const tmpRoot = join(dataDir, 'tmp')
  let entries
  try {
    entries = await readdir(tmpRoot, { withFileTypes: true })
  } catch {
    return { cleaned: [], restored: [] }
  }
  const cleaned = []
  const restored = []
  let configChanged = false
  let config = null
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue
    const match = BACKUP_DIR_RE.exec(entry.name)
    if (!match) continue
    const ver = match[1]
    const pid = Number(match[2])
    if (!VERSION_RE.test(ver)) continue
    if (isBusyVersion(ver)) continue
    if (pid > 0 && pid !== process.pid && isPidAlive(pid)) continue

    const backupDir = join(tmpRoot, entry.name)
    if (!isStrictlyInside(tmpRoot, backupDir)) continue
    const targetDir = versionDir(ver)
    const targetBin = join(targetDir, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
    const backupBin = join(backupDir, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')

    if (hasValidDshBin(targetBin)) {
      try {
        await rm(backupDir, { recursive: true, force: true })
        cleaned.push(ver)
        pushLog(`清理已完成的转换残留备份：${entry.name}`)
      } catch (error) {
        pushLog(`清理转换残留备份 ${entry.name} 失败：${error instanceof Error ? error.message : error}`)
      }
      continue
    }

    if (!hasValidDshBin(backupBin)) continue

    const hadPartialPnpm = existsSync(join(targetDir, 'node_modules', '.pnpm'))
      || existsSync(join(targetDir, 'pnpm-lock.yaml'))
      || readInstallRecord(targetDir)?.installer === 'pnpm'

    try {
      if (existsSync(targetDir)) {
        await rm(targetDir, { recursive: true, force: true })
      }
      await mkdir(join(targetDir, '..'), { recursive: true })
      try {
        await rename(backupDir, targetDir)
      } catch (error) {
        if (error?.code !== 'EXDEV') throw error
        await cp(backupDir, targetDir, { recursive: true })
        await rm(backupDir, { recursive: true, force: true })
      }
      restored.push(ver)
      forgetNodeModulesStats(targetDir)
      forgetStoreStats()
      if (hadPartialPnpm) onStoreOrphaned()
      configChanged = true
      pushLog(`检测到未完成转换的版本 ${ver}，已从备份自动恢复`)
    } catch (error) {
      pushLog(`自动恢复转换备份 ${entry.name} 失败：${error instanceof Error ? error.message : error}`)
    }
  }

  if (configChanged && typeof loadConfig === 'function' && typeof saveConfig === 'function' && typeof listedVersions === 'function') {
    try {
      config = await loadConfig()
      config.versions = listedVersions(config)
      await saveConfig(config)
    } catch { /* 配置写入失败不影响磁盘已恢复 */ }
  }
  return { cleaned, restored }
}

async function measureDir(dir) {
  let bytes = 0
  let files = 0
  const walk = async (current) => {
    let entries
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch {
      return
    }
    const dirs = []
    const fileEntries = []
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      const full = join(current, entry.name)
      if (entry.isDirectory()) dirs.push(full)
      else if (entry.isFile()) fileEntries.push(full)
    }
    // Electron / pnpm / npm 缓存下动辄上万个小文件，顺序递归会拖慢全部统计；并发遍历但限制在 16 路。
    await mapLimit(fileEntries, 16, async (full) => {
      try {
        const info = await lstat(full)
        if (!info.isSymbolicLink() && info.isFile()) {
          bytes += Number(info.size) || 0
          files += 1
        }
      } catch { /* ignore */ }
    })
    await mapLimit(dirs, 8, (sub) => walk(sub))
  }
  await walk(dir)
  return { bytes, files }
}

/**
 * 优雅递归清理目录：Windows 下若文件正被 Electron 等进程占用（EBUSY/EPERM/EACCES），
 * 跳过占用文件并继续清理其余可删文件，准确回报实际释放字节与跳过文件统计。
 */
async function cleanDirGraceful(dir, { removeRoot = true, removeFile = (path) => rm(path, { force: true }) } = {}) {
  let freedBytes = 0
  let removedFiles = 0
  let skippedFiles = 0
  let skippedBytes = 0

  const walk = async (current, isRoot) => {
    let entries
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch (error) {
      if (LOCKED_FILE_CODES.has(error?.code)) skippedFiles += 1
      return
    }
    const dirs = []
    const fileEntries = []
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      const full = join(current, entry.name)
      if (entry.isDirectory()) dirs.push(full)
      else if (entry.isFile()) fileEntries.push(full)
    }
    await mapLimit(fileEntries, 16, async (full) => {
      let size = 0
      try {
        const info = await lstat(full)
        if (info.isSymbolicLink() || !info.isFile()) return
        size = Number(info.size) || 0
      } catch {
        return
      }
      try {
        await removeFile(full)
        freedBytes += size
        removedFiles += 1
      } catch (error) {
        if (LOCKED_FILE_CODES.has(error?.code)) {
          skippedFiles += 1
          skippedBytes += size
        }
      }
    })
    await mapLimit(dirs, 8, async (sub) => {
      await walk(sub, false)
      try { await rmdir(sub) } catch { /* 非空或占用时不强删 */ }
    })
    if (isRoot && removeRoot) {
      try { await rmdir(current) } catch { /* 非空或占用时不强删 */ }
    }
  }

  await walk(dir, true)
  return { freedBytes, removedFiles, skippedFiles, skippedBytes }
}

export function createPeripheralCacheService({
  appDir,
  getDataDir,
  inElectron = false,
  runningVersions = () => [],
  isBusy = () => '',
  compileCacheDir,
  pnpmCacheDir,
  npmCacheDir,
  activeCoreDir = '',
  pushLog = () => {},
  removeFile,
} = {}) {
  function discoverItems() {
    const dataDir = typeof getDataDir === 'function' ? getDataDir() : ''
    const items = []

    // 1. 旧版 WebView2 遗留（仅 Electron 模式且目录真实存在）
    const webviewDir = appDir ? join(appDir, 'webview') : ''
    if (inElectron && webviewDir && isRealDirectory(webviewDir) && isStrictlyInside(appDir, webviewDir)) {
      items.push({
        key: 'webview',
        label: '旧版 WebView2 遗留',
        targets: [{ parent: appDir, path: webviewDir, removeRoot: true }],
      })
    }

    // 2. Electron 纯缓存目录（严格白名单，严禁触碰 Cookie/LocalStorage/IndexedDB/Preferences/Partitions 用户态）
    const electronDir = appDir ? join(appDir, 'electron') : ''
    if (electronDir && isRealDirectory(electronDir) && isStrictlyInside(appDir, electronDir)) {
      const cacheTargets = []
      try {
        for (const entry of readdirSync(electronDir, { withFileTypes: true })) {
          if (entry.isSymbolicLink() || !entry.isDirectory()) continue
          if (ELECTRON_CACHE_DIR_NAMES.has(entry.name)) {
            const target = join(electronDir, entry.name)
            if (isStrictlyInside(electronDir, target)) cacheTargets.push({ parent: electronDir, path: target, removeRoot: true })
          }
        }
      } catch { /* ignore */ }
      const partitionsDir = join(electronDir, 'Partitions')
      if (isRealDirectory(partitionsDir) && isStrictlyInside(electronDir, partitionsDir)) {
        try {
          for (const part of readdirSync(partitionsDir, { withFileTypes: true })) {
            if (part.isSymbolicLink() || !part.isDirectory()) continue
            const partDir = join(partitionsDir, part.name)
            if (!isStrictlyInside(partitionsDir, partDir)) continue
            for (const sub of readdirSync(partDir, { withFileTypes: true })) {
              if (sub.isSymbolicLink() || !sub.isDirectory()) continue
              if (ELECTRON_CACHE_DIR_NAMES.has(sub.name)) {
                const target = join(partDir, sub.name)
                if (isStrictlyInside(partDir, target)) cacheTargets.push({ parent: partDir, path: target, removeRoot: true })
              }
            }
          }
        } catch { /* ignore */ }
      }
      if (cacheTargets.length) {
        items.push({
          key: 'electron-cache',
          label: '浏览器缓存',
          targets: cacheTargets,
        })
      }
    }

    // 3. 启动器隔离的 pnpm-cache / npm-cache
    if (dataDir) {
      const pnpmCache = typeof pnpmCacheDir === 'function' ? pnpmCacheDir(dataDir) : join(dataDir, 'pnpm-cache')
      if (pnpmCache && isRealDirectory(pnpmCache) && isStrictlyInside(dataDir, pnpmCache)) {
        items.push({
          key: 'pnpm-cache',
          label: 'pnpm 下载缓存',
          targets: [{ parent: dataDir, path: pnpmCache, removeRoot: true }],
        })
      }
      const npmCache = typeof npmCacheDir === 'function' ? npmCacheDir(dataDir) : join(dataDir, 'npm-cache')
      if (npmCache && isRealDirectory(npmCache) && isStrictlyInside(dataDir, npmCache)) {
        items.push({
          key: 'npm-cache',
          label: 'npm 下载缓存',
          targets: [{ parent: dataDir, path: npmCache, removeRoot: true }],
        })
      }
    }

    // 4. 非运行版本的 compile-cache 与多余核心历史备份（保留最新 1 份）
    if (dataDir) {
      const compileRoot = join(dataDir, 'compile-cache')
      if (isRealDirectory(compileRoot) && isStrictlyInside(dataDir, compileRoot)) {
        const activeDirs = new Set(
          (typeof runningVersions === 'function' ? runningVersions() : [])
            .map((ver) => (typeof compileCacheDir === 'function' ? compileCacheDir(dataDir, ver) : join(compileRoot, ver)))
            .filter(Boolean)
            .map((dir) => resolve(dir)),
        )
        const targets = []
        try {
          for (const entry of readdirSync(compileRoot, { withFileTypes: true })) {
            if (entry.isSymbolicLink() || !entry.isDirectory()) continue
            const target = join(compileRoot, entry.name)
            if (!isStrictlyInside(compileRoot, target)) continue
            if (activeDirs.has(resolve(target))) continue
            targets.push({ parent: compileRoot, path: target, removeRoot: true })
          }
        } catch { /* ignore */ }
        if (targets.length) {
          items.push({
            key: 'compile-cache',
            label: 'V8 编译缓存',
            targets,
          })
        }
      }
    }

    const coreParent = appDir ? join(appDir, 'core') : ''
    const excessBackups = listExcessCoreBackups(coreParent, { keep: 1, activeCoreDir })
    if (excessBackups.length) {
      items.push({
        key: 'core-backups',
        label: '历史核心备份',
        targets: excessBackups.map((item) => ({ parent: coreParent, path: item.path, removeRoot: true })),
      })
    }

    return items
  }

  async function inspect() {
    const discovered = discoverItems()
    const items = []
    let totalBytes = 0
    let totalFiles = 0
    for (const item of discovered) {
      let bytes = 0
      let files = 0
      for (const target of item.targets) {
        const measured = await measureDir(target.path)
        bytes += measured.bytes
        files += measured.files
      }
      if (bytes <= 0 && files <= 0) continue
      totalBytes += bytes
      totalFiles += files
      items.push({ key: item.key, label: item.label, bytes, files })
    }
    return { ok: true, totalBytes, totalFiles, items }
  }

  async function cleanup({ keys } = {}) {
    const conflict = typeof isBusy === 'function' ? isBusy() : ''
    if (conflict) {
      const err = new Error(`${conflict}，请稍后再清理缓存`)
      err.statusCode = 409
      throw err
    }
    const wantedKeys = Array.isArray(keys) ? new Set(keys.map((k) => String(k || '').trim()).filter(Boolean)) : null
    const discovered = discoverItems().filter((item) => !wantedKeys || wantedKeys.has(item.key))
    let freedBytes = 0
    let removedFiles = 0
    let skippedFiles = 0
    let skippedBytes = 0
    const results = []
    for (const item of discovered) {
      let itemFreed = 0
      let itemRemoved = 0
      let itemSkipped = 0
      let itemSkippedBytes = 0
      for (const target of item.targets) {
        if (!isStrictlyInside(target.parent, target.path)) continue
        const res = await cleanDirGraceful(target.path, { removeRoot: target.removeRoot !== false, removeFile })
        itemFreed += res.freedBytes
        itemRemoved += res.removedFiles
        itemSkipped += res.skippedFiles
        itemSkippedBytes += res.skippedBytes
      }
      if (itemRemoved > 0 || itemSkipped > 0) {
        results.push({
          key: item.key,
          label: item.label,
          freedBytes: itemFreed,
          removedFiles: itemRemoved,
          skippedFiles: itemSkipped,
          skippedBytes: itemSkippedBytes,
        })
      }
      freedBytes += itemFreed
      removedFiles += itemRemoved
      skippedFiles += itemSkipped
      skippedBytes += itemSkippedBytes
    }
    pushLog(`清理外围缓存：释放 ${freedBytes} 字节（删除 ${removedFiles} 个文件${skippedFiles ? `，跳过 ${skippedFiles} 个占用文件` : ''}）`)
    const after = await inspect()
    return {
      ok: true,
      freedBytes,
      removedFiles,
      skippedFiles,
      skippedBytes,
      results,
      after,
    }
  }

  return { inspect, cleanup }
}
