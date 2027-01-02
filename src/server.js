import { execFile, spawn } from 'node:child_process'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { createInterface } from 'node:readline'
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { createRequire } from 'node:module'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { cmpVer, effectiveChannel, parseVer, VERSION_CHANNELS, versionInChannel } from './version.js'
import { CORE_VERSION } from './app-version.js'
import { explainVersionsToKeep, isLocalVersionInstance, isLocalVersionLaunchPreset } from './services/version-retention.js'
import { createLogWriter } from './log-writer.js'
import { DESKTOP_ENHANCE_ID, DESKTOP_ENHANCE_NAME, DESKTOP_PLUGINS, versionAtLeast } from './desktop-plugins.js'
import {
  STORE_TYPES,
  SYNC_SCOPES,
  safeFolderConfig,
  safeS3Config,
  safeZipConfig,
  safeWebdavConfig,
  storeConfigured,
  storeDisplayUrl,
  storeMissing,
} from './services/sync-config.js'
import {
  DEFAULT_PORT,
  DEFAULT_LAUNCH_ID,
  DEFAULT_UPDATE_CHANNEL,
  DOWNLOAD_SOURCES,
  defaultDshHome,
  ensureSettings,
  ensureWritableDir,
  loadSettings,
  loadSettingsSync,
  parseArgs,
  resolveDataDir,
  resolvePort,
  resolveProfile,
  resolveWebBind,
  safeDataDir,
  safeDshHome,
  safeDshHomes,
  safeDshHomeNames,
  safeRemoteDshHomes,
  safeEnvironmentPorts,
  safeInstancePorts,
  safeConnections,
  safeConnectionId,
  safeSshPorts,
  LAUNCH_PRESETS_MAX,
  safeLaunchPresets,
  safeLaunchIcon,
  safeLaunchIsolation,
  safeKeepVersions,
  safeLang,
  safeLangPref,
  systemLang,
  safeOpenMode,
  safeSyncSettings,
  safeTheme,
  safeThemePreset,
  safeFontPreset,
  safeFontScale,
  safeMascotStyle,
  safeUpdateSource,
  UPDATE_SOURCES,
  updateSourceForDownload,
  safePanelTransparency,
  safeDownloadSource,
  safePluginMarketSources,
  safeAppMarketUrl,
  safePort,
  safeProfile,
  safeProxyMode,
  safeProxyUrl,
  safeLaunchProxyMode,
  safeLaunchProxyUrl,
  safeNodeRuntime,
  safeVersionInstallMethod,
  safeSystemNodePath,
  safeArgs,
  safeIdleMinutes,
  safeMaxOldSpaceSize,
  safeUpdateChannel,
  safeWebBind,
  safeWslDistro,
  safeWslPath,
  safeWslPorts,
  safeWslSettings,
  safeWslUser,
  safeWslHiddenDistros,
  DEFAULTS,
  DEFAULT_WSL_SERVICE_MODE,
  saveSettings,
  VERSION_RE,
} from './settings.js'
import { formatProxyForLog, pickDistro, remoteError, remoteErrorFields, REMOTE_REASON } from './remote.js'
// 带代理的 fetch：Node 的全局 fetch 既不看系统代理也不看 HTTP_PROXY，外网请求都走 netFetch
import { launchProxyEnv, netFetch, proxyEnv, resetProxyCache, resolveProxy } from './proxy.js'
import { APP_DIR, fileManager } from './filemanager.js'
import { COMPRESS_MIN_BYTES, appendVaryHeader, compressBuffer, isCompressibleContentType, negotiateEncoding } from './compress.js'
import { detectCapabilities } from './capabilities.js'
import { ManagerAuth } from './manager-auth.js'
import { createSecretStore } from './secret-store.js'
import { DESKTOP_API_VERSION, DESKTOP_CAPABILITIES, parseDesktopRequest } from './desktop.js'
import { writeElectronBinMarker } from './electron-bin.js'
import { readJson as readHttpJson, send as sendHttpResponse } from './routes/http.js'
import { executeSessionBatch, parseSshHomeKey, parseWslHomeKeyLite as parseWslHomeKey, partitionSessionItemsByTarget, sshHomeKey, wslHomeKeyLite as wslHomeKey } from './services/session-batch.js'
import {
  compileCacheDir,
  createRuntimeEnvService,
  findSystemNode,
  manualDshHomeCommand,
  manualDshHomeMessage,
  manualPathCommand,
  manualPathMessage,
  orderRuntimePaths,
  parseNodeRange,
  pathWithEntry,
  profileStoreVersion,
  recommendedThreadpoolSize,
  withVersionBin,
} from './services/runtime-env.js'
import {
  latestRemoteFor,
  launchWindowsInstaller,
  MAC_APP_SWAP_SCRIPT,
  macSignatureAllowsIncremental,
  setShortcutIcon,
} from './services/self-update-helpers.js'
import {
  decodeProcessOutput,
  describeFetchError as describeFetchErrorCore,
  describePluginFailure,
  PACK_INBOX_TTL,
  PACK_MARKET_TTL,
  packAssetOf,
  pruneDanglingLinks,
} from './services/plugin-helpers.js'
import { IN_ELECTRON, IS_MAC, IS_WINDOWS, PACKAGED, RUNTIME_NODE, RUNTIME_NODE_ENV } from './platform.js'

const execFileAsync = promisify(execFile)

// ---- 按需动态加载低频重模块（缩短冷启动耗时与空载 RSS；SSH/市场/远程网关/MCP 首次使用时再加载） ----
let sshModules = null
let sshModulesPromise = null
async function loadSshModules() {
  if (sshModules) return sshModules
  if (!sshModulesPromise) {
    sshModulesPromise = Promise.all([import('./ssh.js'), import('./ssh-core.js')])
      .then(([ssh, sshCore]) => {
        sshModules = { ...ssh, ...sshCore }
        return sshModules
      })
      .catch((error) => {
        sshModulesPromise = null
        throw error
      })
  }
  return sshModulesPromise
}
function findSshRemoteCoreIfLoaded(connectionId, version) {
  return sshModules ? sshModules.findSshRemoteCore(connectionId, version) : null
}
async function stopSshRemoteCoreIfLoaded(connectionId) {
  if (!sshModules) return
  return sshModules.stopSshRemoteCore(connectionId)
}
async function stopAllSshRemoteCoresIfLoaded() {
  if (!sshModules) return
  return sshModules.stopAllSshRemoteCores()
}

let sshConfigModulePromise = null
function loadSshConfigModule() {
  if (!sshConfigModulePromise) {
    sshConfigModulePromise = import('./ssh-config.js').catch((error) => {
      sshConfigModulePromise = null
      throw error
    })
  }
  return sshConfigModulePromise
}

let remoteProfileModulePromise = null
function loadRemoteProfileModule() {
  if (!remoteProfileModulePromise) {
    remoteProfileModulePromise = import('./remote-profile.js').catch((error) => {
      remoteProfileModulePromise = null
      throw error
    })
  }
  return remoteProfileModulePromise
}

let mcpModulePromise = null
function loadMcpModule() {
  if (!mcpModulePromise) {
    mcpModulePromise = import('./mcp.js').catch((error) => {
      mcpModulePromise = null
      throw error
    })
  }
  return mcpModulePromise
}

let preUpdateModulePromise = null
function loadPreUpdateModule() {
  if (!preUpdateModulePromise) {
    preUpdateModulePromise = import('./pre-update.js').catch((error) => {
      preUpdateModulePromise = null
      throw error
    })
  }
  return preUpdateModulePromise
}

let lanProxyModule = null
let lanProxyModulePromise = null
async function loadLanProxyModule() {
  if (lanProxyModule) return lanProxyModule
  if (!lanProxyModulePromise) {
    lanProxyModulePromise = import('./lan-proxy.js')
      .then((mod) => {
        lanProxyModule = mod
        return mod
      })
      .catch((error) => {
        lanProxyModulePromise = null
        throw error
      })
  }
  return lanProxyModulePromise
}

let remoteProxyModule = null
let remoteProxyModulePromise = null
async function loadRemoteProxyModule() {
  if (remoteProxyModule) return remoteProxyModule
  if (!remoteProxyModulePromise) {
    remoteProxyModulePromise = import('./routes/remote-proxy.js')
      .then((mod) => {
        remoteProxyModule = mod
        return mod
      })
      .catch((error) => {
        remoteProxyModulePromise = null
        throw error
      })
  }
  return remoteProxyModulePromise
}
const REMOTE_PROXY_EXACT_ROUTES = new Set([
  '/api/remote/overview',
  '/api/environments/export-pack',
  '/api/environments/import/upload',
  '/api/remote/environments/push',
  '/api/remote/environments/pull',
])
function hasRemoteConnectionHeader(headers) {
  const raw = Array.isArray(headers?.['x-dsh-connection'])
    ? headers['x-dsh-connection'][0]
    : headers?.['x-dsh-connection']
  const text = String(raw ?? '').trim()
  return Boolean(text && text.toLowerCase() !== 'local')
}

/**
 * 原始 HTML 模板按 `${mtimeMs}:${size}` 内存缓存：避免每次加载/刷新管理页重复从磁盘读取
 * 500KB+ 的 index.html，同时保留每次请求的 `__APP_*__` 占位符替换与按语言裁剪脚本。
 */
export function createTemplateFileCache(readText = (filePath) => readFile(filePath, 'utf8')) {
  let cached = { path: '', key: '', text: '' }
  let inflight = null
  let generation = 0
  let readCount = 0
  return {
    async read(filePath, info) {
      const key = `${info.mtimeMs}:${info.size}`
      if (cached.path === filePath && cached.key === key) return cached.text
      if (inflight && inflight.path === filePath && inflight.key === key) return inflight.promise
      const token = ++generation
      readCount += 1
      const promise = Promise.resolve(readText(filePath)).then((text) => {
        if (token === generation) cached = { path: filePath, key, text }
        if (inflight?.promise === promise) inflight = null
        return text
      }, (error) => {
        if (inflight?.promise === promise) inflight = null
        throw error
      })
      inflight = { path: filePath, key, promise }
      return promise
    },
    clear() {
      generation += 1
      cached = { path: '', key: '', text: '' }
      inflight = null
    },
    get readCount() {
      return readCount
    },
  }
}
const indexTemplateCache = createTemplateFileCache()
/** 首页渲染结果 + 静态文本/原始静态文件压缩缓存：按文件版本、语言与外观设置缓存，刷新页面不再重复读盘与压缩。 */
const staticCompressedCache = new Map()
const STATIC_COMPRESSED_CACHE_MAX = 96
const staticRawCache = new Map()
const STATIC_RAW_CACHE_MAX = 64
const STATIC_RAW_CACHE_MAX_BYTES = 8 * 1024 * 1024
let staticRawCacheBytes = 0
let renderedIndexCache = { key: '', html: '' }

function putStaticRawCache(key, buf) {
  if (!Buffer.isBuffer(buf) || buf.length > 1024 * 1024) return
  if (staticRawCache.has(key)) {
    staticRawCacheBytes -= staticRawCache.get(key).length
    staticRawCache.delete(key)
  }
  staticRawCache.set(key, buf)
  staticRawCacheBytes += buf.length
  while (staticRawCache.size > STATIC_RAW_CACHE_MAX || staticRawCacheBytes > STATIC_RAW_CACHE_MAX_BYTES) {
    const oldestKey = staticRawCache.keys().next().value
    const oldest = staticRawCache.get(oldestKey)
    staticRawCache.delete(oldestKey)
    if (oldest) staticRawCacheBytes -= oldest.length
  }
}

let syncModulePromise = null
function loadSyncModule() {
  if (!syncModulePromise) {
    syncModulePromise = import('./sync.js').catch((error) => {
      syncModulePromise = null
      throw error
    })
  }
  return syncModulePromise
}

let peripheralCacheModulePromise = null
function loadPeripheralCacheModule() {
  if (!peripheralCacheModulePromise) {
    peripheralCacheModulePromise = import('./services/peripheral-cache.js').catch((error) => {
      peripheralCacheModulePromise = null
      throw error
    })
  }
  return peripheralCacheModulePromise
}

// ---- 按需加载 WSL / remote-core / 诊断修复 / 连接准备模块（冷启零开销） ----
const WSL_EXE_FAST = IS_WINDOWS ? join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'wsl.exe') : ''
function wslAvailable() {
  return IS_WINDOWS && Boolean(WSL_EXE_FAST) && existsSync(WSL_EXE_FAST)
}
function sameWslDistro(left, right) {
  const a = String(left ?? '').trim()
  const b = String(right ?? '').trim()
  return Boolean(a) && a.toLowerCase() === b.toLowerCase()
}
function resolveWslHome(home) {
  const value = String(home || '').trim() || '~/.dsh'
  if (value === '~') return '~'
  if (value.startsWith('~/')) return value.replace(/\/+$/, '') || '~/'
  if (!value.startsWith('/')) throw new Error('WSL 路径要填绝对路径（例如 /root/.dsh）')
  return value.replace(/\/+$/, '') || '/'
}
let wslModule = null
let wslModulePromise = null
async function loadWslModule() {
  if (wslModule) return wslModule
  if (!wslModulePromise) {
    wslModulePromise = import('./wsl.js')
      .then((mod) => { wslModule = mod; return mod })
      .catch((error) => { wslModulePromise = null; throw error })
  }
  return wslModulePromise
}
function invalidateWslCache() { wslModule?.invalidateWslCache() }
async function listWslDistros(opts) { return (await loadWslModule()).listWslDistros(opts) }
async function inspectWslDistro(...args) { return (await loadWslModule()).inspectWslDistro(...args) }
async function readWslProfile(...args) { return (await loadWslModule()).readWslProfile(...args) }
async function removeWslProfile(...args) { return (await loadWslModule()).removeWslProfile(...args) }
async function allocateWslPort(...args) { return (await loadWslModule()).allocateWslPort(...args) }
async function reapWslOrphans(...args) { return (await loadWslModule()).reapWslOrphans(...args) }
async function startWslInstance(...args) { return (await loadWslModule()).startWslInstance(...args) }
async function stopWslInstance(...args) { return (await loadWslModule()).stopWslInstance(...args) }
async function wslPath(...args) { return (await loadWslModule()).wslPath(...args) }
async function wslPortAvailable(...args) { return (await loadWslModule()).wslPortAvailable(...args) }
function wslTextStream(input) { return wslModule ? wslModule.wslTextStream(input) : input }
function createWslBackend(opts) {
  if (!wslModule) throw new Error('WSL 模块尚未初始化')
  return wslModule.createWslBackend(opts)
}

let remoteCoreModule = null
let remoteCoreModulePromise = null
async function loadRemoteCoreModule() {
  if (remoteCoreModule) return remoteCoreModule
  if (!remoteCoreModulePromise) {
    remoteCoreModulePromise = import('./remote-core.js')
      .then((mod) => { remoteCoreModule = mod; return mod })
      .catch((error) => { remoteCoreModulePromise = null; throw error })
  }
  return remoteCoreModulePromise
}
function findWslRemoteCore(opts) { return remoteCoreModule ? remoteCoreModule.findWslRemoteCore(opts) : null }
async function stopWslRemoteCore(opts) { return remoteCoreModule ? remoteCoreModule.stopWslRemoteCore(opts) : undefined }
async function stopAllRemoteCores() { return remoteCoreModule ? remoteCoreModule.stopAllRemoteCores() : undefined }

let diagnosisModules = null
let diagnosisModulesPromise = null
async function loadDiagnosisModules() {
  if (diagnosisModules) return diagnosisModules
  if (!diagnosisModulesPromise) {
    diagnosisModulesPromise = Promise.all([
      import('./startup-diagnosis.js'),
      import('./repair-plan.js'),
      import('./repair-actions.js'),
      import('./repair-evidence.js'),
    ]).then(([startupDiag, repairPlan, repairActions, repairEvidence]) => {
      diagnosisModules = { ...startupDiag, ...repairPlan, ...repairActions, ...repairEvidence }
      return diagnosisModules
    }).catch((error) => {
      diagnosisModulesPromise = null
      throw error
    })
  }
  return diagnosisModulesPromise
}
function createStartupDiagnosis(...args) { return diagnosisModules.createStartupDiagnosis(...args) }
function bindDiagnosis(...args) { return diagnosisModules.bindDiagnosis(...args) }
function profileFingerprint(...args) { return diagnosisModules.profileFingerprint(...args) }
function recordedChanges(...args) { return diagnosisModules ? diagnosisModules.recordedChanges(...args) : [] }

// ---- 按需加载 registry / plugins / packs / recovery / skills / environments（消除冷启 438 KB 重依赖树） ----
function currentRegistry() {
  const fromEnv = (process.env.npm_config_registry || '').replace(/\/$/, '')
  if (fromEnv) return fromEnv
  const name = loadSettingsSync().downloadSource
  return DOWNLOAD_SOURCES[name] || DOWNLOAD_SOURCES[DEFAULTS.downloadSource]
}
function pnpmStoreDir(dataDir) {
  return join(dataDir, 'pnpm-store')
}
function readInstallRecord(dir) {
  try {
    const record = JSON.parse(readFileSync(join(dir, '.dsh-install.json'), 'utf8'))
    return record && typeof record === 'object' && !Array.isArray(record) ? record : null
  } catch {
    return null
  }
}

let registryModule = null
let registryModulePromise = null
async function loadRegistryModule() {
  if (registryModule) return registryModule
  if (!registryModulePromise) {
    registryModulePromise = import('./registry.js')
      .then((mod) => { registryModule = mod; return mod })
      .catch((error) => { registryModulePromise = null; throw error })
  }
  return registryModulePromise
}

let pluginsModule = null
let pluginsModulePromise = null
async function loadPluginsModule() {
  if (pluginsModule) return pluginsModule
  if (!pluginsModulePromise) {
    pluginsModulePromise = import('./plugins.js')
      .then((mod) => { pluginsModule = mod; return mod })
      .catch((error) => { pluginsModulePromise = null; throw error })
  }
  return pluginsModulePromise
}

let packsModule = null
let packsModulePromise = null
async function loadPacksModule() {
  if (packsModule) return packsModule
  if (!packsModulePromise) {
    packsModulePromise = import('./packs.js')
      .then((mod) => { packsModule = mod; return mod })
      .catch((error) => { packsModulePromise = null; throw error })
  }
  return packsModulePromise
}

let recoveryModule = null
let recoveryModulePromise = null
async function loadRecoveryModule() {
  if (recoveryModule) return recoveryModule
  if (!recoveryModulePromise) {
    recoveryModulePromise = import('./recovery.js')
      .then((mod) => { recoveryModule = mod; return mod })
      .catch((error) => { recoveryModulePromise = null; throw error })
  }
  return recoveryModulePromise
}

let skillsModule = null
let skillsModulePromise = null
async function loadSkillsModule() {
  if (skillsModule) return skillsModule
  if (!skillsModulePromise) {
    skillsModulePromise = import('./skills.js')
      .then((mod) => { skillsModule = mod; return mod })
      .catch((error) => { skillsModulePromise = null; throw error })
  }
  return skillsModulePromise
}

function syncProfileSkills(home, profile) {
  return skillsModule?.syncProfileSkills(home, profile)
}

let environmentsModule = null
let environmentsModulePromise = null
async function loadEnvironmentsModule() {
  if (environmentsModule) return environmentsModule
  if (!environmentsModulePromise) {
    environmentsModulePromise = import('./environments.js')
      .then((mod) => { environmentsModule = mod; return mod })
      .catch((error) => { environmentsModulePromise = null; throw error })
  }
  return environmentsModulePromise
}

const ENVIRONMENT_LITE = Object.freeze({
  AUTO_VERSION: 'auto',
  ID_RE: /^[a-z0-9][a-z0-9_-]{0,47}$/,
  REMOTE_BACKENDS: Object.freeze(['wsl', 'ssh']),
})
function safeEnvironmentIdLite(value) {
  const id = String(value ?? '').trim()
  if (!ENVIRONMENT_LITE.ID_RE.test(id)) throw new Error('实例 ID 不合法')
  return id
}
function versionKeyLite(version, channel) {
  return version === ENVIRONMENT_LITE.AUTO_VERSION ? `auto:${channel || DEFAULT_UPDATE_CHANNEL}` : String(version || '')
}
function environmentVersionKeyLite(env) {
  return versionKeyLite(env?.dshVersion || ENVIRONMENT_LITE.AUTO_VERSION, env?.updateChannel || DEFAULT_UPDATE_CHANNEL)
}
function appliedKeyLite(home, profile) {
  return `${fileManager.pathKey(home)}\0${profile}`
}
function resolveBuiltinSkillDirFast(skillId, rootDir) {
  for (const dir of [join(rootDir, 'skills', skillId), join(rootDir, '..', 'skills', skillId)]) {
    if (existsSync(join(dir, 'SKILL.md'))) return dir
  }
  return ''
}
function knownHomesLite(stored) {
  const homes = []
  for (const home of [
    defaultHome(),
    ...safeDshHomes(stored?.dshHomes),
    ...safeLaunchPresets(stored?.launchPresets).map((entry) => entry.dshHome),
    ...instanceList().map((item) => item.home),
  ]) {
    if (home && !parseWslHomeKey(home) && !parseSshHomeKey(home) && !homes.some((item) => fileManager.samePath(item, home))) {
      homes.push(home)
    }
  }
  return homes
}
function pnpmCacheDir(dataDir) {
  return dataDir ? join(dataDir, 'pnpm-cache') : ''
}
function npmCacheDir(dataDir) {
  return dataDir ? join(dataDir, 'npm-cache') : ''
}
function profileSkillsDir(dshHome, profile) {
  return join(dshHome, 'profiles', profile, 'skills')
}
function ensureProfileSkillsDir(dshHome, profile) {
  const dir = profileSkillsDir(dshHome, profile)
  mkdirSync(dir, { recursive: true })
  return dir
}
function packsDir() {
  return join(DATA, 'packs')
}
function packInboxDir() {
  return join(packsDir(), 'inbox')
}
function desktopEnhanceMissing(profile = PROFILE_NAME) {
  let manifest = null
  try {
    manifest = JSON.parse(readFileSync(join(profileDirOf(profile), 'package.json'), 'utf8'))
  } catch {
    return [...DESKTOP_PLUGINS]
  }
  const dependencies = manifest?.dependencies && typeof manifest.dependencies === 'object' ? manifest.dependencies : {}
  return DESKTOP_PLUGINS.filter((plugin) => !Object.hasOwn(dependencies, plugin.name))
}
function desktopEnhanceSummary(profile = PROFILE_NAME) {
  return {
    installed: DESKTOP_PLUGINS.length - desktopEnhanceMissing(profile).length,
    total: DESKTOP_PLUGINS.length,
  }
}
function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}
async function withProfileLock(profileDir, operation, ...rest) {
  return (await loadRecoveryModule()).withProfileLock(profileDir, operation, ...rest)
}
function emitPackProgress(state) {
  packProgress = state
  emit('progress', state ? { ...state, kind: 'pack', name: packProgressName } : { phase: 'idle', kind: 'pack' })
}
const ENVIRONMENT_ROUTE_PATHS = new Set([
  '/api/environments/create',
  '/api/environments/update',
  '/api/environments/remove',
  '/api/environments/plugins/add',
  '/api/environments/plugins/remove',
  '/api/environments/plugins/toggle',
  '/api/environments/plugins/updates',
  '/api/environments/plugins/versions',
  '/api/environments/plugins/version',
  '/api/environments/plugins/upgrade',
  '/api/environments/import/inspect',
  '/api/environments/import',
  '/api/environments/export',
  '/api/environments/updates',
  '/api/environments/update/inspect',
  '/api/environments/update/apply',
  '/api/environments/history/restore',
])
function needsLegacyMigration(stored) {
  if (existsSync(join(DATA, 'envs'))) return true
  const presets = safeLaunchPresets(stored?.launchPresets)
  if (presets.some((p) => p.id !== DEFAULT_LAUNCH_ID && !p.environment && (p.backend || 'local') === 'local')) return true
  for (const h of knownHomesLite(stored)) {
    const profDir = join(h, 'profiles')
    if (!existsSync(profDir)) continue
    try {
      for (const entry of readdirSync(profDir, { withFileTypes: true })) {
        if (entry.isDirectory() && existsSync(join(profDir, entry.name, 'package.json'))) return true
      }
    } catch { /* ignore */ }
  }
  return false
}
let publicAssetVersionCache = { at: 0, value: '' }
/** 自动生成静态资源版本号：核心版本 + public/*.{js,css} 最新修改时间戳（2 秒内复用），免去每次手改 index.html 的 ?v=。 */
function getPublicAssetVersion() {
  const now = Date.now()
  if (publicAssetVersionCache.value && now - publicAssetVersionCache.at < 2000) {
    return publicAssetVersionCache.value
  }
  let maxMtime = 0
  try {
    for (const entry of readdirSync(PUBLIC, { withFileTypes: true })) {
      if (!entry.isFile() || !/\.(?:css|js)$/i.test(entry.name)) continue
      try {
        const m = statSync(join(PUBLIC, entry.name)).mtimeMs
        if (m > maxMtime) maxMtime = m
      } catch { /* ignore single stat error */ }
    }
  } catch { /* ignore */ }
  const stamp = maxMtime > 0 ? Math.trunc(maxMtime).toString(36) : '0'
  const value = `${APP_VERSION}-${stamp}`
  publicAssetVersionCache = { at: now, value }
  return value
}

const ROOT = dirname(fileURLToPath(import.meta.url))
// dsh 页面和 agent 的插件操作会剥掉 DSH_* 变量，node/ 里的包装脚本只能靠这份标记找 Electron（#102）
writeElectronBinMarker({ coreDir: ROOT, execPath: process.execPath, inElectron: IN_ELECTRON })
let DATA = resolveDataDir()
const PUBLIC = join(ROOT, 'public')
let CONFIG = join(DATA, 'config.json')
// 连接密码/私钥口令只以密文进 settings.json；密钥文件按当前 DATA 动态切换，避免改数据目录或重启后落到旧路径。
let connectionSecretsCache = { dir: '', store: null }
export function connectionSecretsStore() {
  if (!connectionSecretsCache.store || connectionSecretsCache.dir !== DATA) {
    const keyFile = join(DATA, 'connection-key')
    connectionSecretsCache = { dir: DATA, store: { ...createSecretStore({ keyFile }), keyFile } }
  }
  return connectionSecretsCache.store
}
const PKG = '@deepseek-ai/dsh'
/** 核心版本：读取规则见 app-version.js（源码运行时在 src/ 上一级，打包后在核心根）。 */
const APP_VERSION = CORE_VERSION
/** 外壳版本：外壳加载核心前通过 DSH_SHELL_VERSION 传进来；拆包后和核心版本分开走。 */
const SHELL_VERSION = String(process.env.DSH_SHELL_VERSION || APP_VERSION)
const APP_REPO = 'yyh-001/DSH-X'
const RELEASES_URL = `https://github.com/${APP_REPO}/releases`
/**
 * 发布页上的安装包直链（管理页「到发布页下载」用）。
 * Windows（DSH-X-<版本>-win-x64.exe）与 mac（DSH-X-<版本>-mac-<架构>.dmg）资产名都带版本号，
 * 版本号还没拿到时退回发布页让用户自己挑。纯核心发版会被标成 --latest=false，不会把 latest 抢走。
 */
export function installerUrl({ latest = null, mac = IS_MAC, arch = process.arch } = {}) {
  if (!latest) return `${RELEASES_URL}/latest`
  if (!mac) return `${RELEASES_URL}/download/v${latest}/DSH-X-${latest}-win-x64.exe`
  return `${RELEASES_URL}/download/v${latest}/DSH-X-${latest}-mac-${arch}.dmg`
}
// 管理页端口：环境变量 PORT（开发和测试用）优先，其余看设置；启动时 startServer() 再定最终值
let PORT = resolvePort() || DEFAULT_PORT
/** 配置的端口被别的程序占用时，往后最多试这么多个端口。 */
const PORT_SCAN = 20

/**
 * 管理页访问令牌（见 manager-auth.js）：startServer() 里加载，桌面模式和 web 模式都启用。
 * 页面导航要带 cookie，本机无 Origin 的调用（外壳、插件、curl）不受影响。
 */
let managerAuth = null
/** 移动与远程访问总控（见 remote-access.js）：默认关闭，仅在用户开启 remoteAccess 或访问控制 API 时按需加载。 */
let remoteAccess = null
let remoteAccessPromise = null

/**
 * 给远程网关与手机端用的 URL 安全实例键：
 * 为什么不直接暴露内部 proc.key：内部键含 `\0` 与本地完整目录路径，既会被部分反代/WAF 拦掉，
 * 也会把本机用户名路径带进 URL 和 Cookie；这里对默认目录输出 `版本@profile`，额外目录追加 8 位哈希区分。
 */
function remoteInstanceKey(proc) {
  const base = `${proc.version}@${proc.profile}`
  if (!proc.home || proc.home === defaultHome()) return base
  const suffix = createHash('sha256').update(String(proc.home)).digest('hex').slice(0, 8)
  return `${base}~${suffix}`
}

function remoteTargetForProc(proc) {
  if (proc.backend === 'wsl') return { type: 'wsl', label: proc.distro || '' }
  if (proc.backend === 'ssh') {
    const conn = proc.connectionId ? CONNECTIONS.find((c) => c.id === proc.connectionId) : null
    return { type: 'ssh', label: conn?.name || '' }
  }
  return 'local'
}

function remoteTargetForPreset(preset) {
  if (preset?.backend === 'wsl') return { type: 'wsl', label: preset.wslDistro || WSL_SETTINGS.defaultDistro || '' }
  if (preset?.backend === 'ssh') {
    const conn = preset.connectionId ? CONNECTIONS.find((c) => c.id === preset.connectionId) : null
    return { type: 'ssh', label: conn?.name || '' }
  }
  return 'local'
}

/** 仅保留 http(s)://host/pathname，剥离帐密与查询串，供手机端控制面展示。 */
function sanitizeRemoteHttpUrl(raw) {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (!text) return ''
  try {
    const parsed = new URL(text)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return ''
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`
  } catch {
    return ''
  }
}

async function remotePluginsView(profileName) {
  const { listPlugins } = await loadPluginsModule()
  const targetProfile = safeProfile(profileName || PROFILE_NAME)
  const targetDir = profileDirOf(targetProfile)
  const listed = listPlugins(targetDir, { lang: currentLang(), includeIcons: false })
  const cacheKey = profileKey(targetProfile)
  const cachedUpdates = (pluginUpdateCache.profile === cacheKey && pluginUpdateCache.data?.plugins)
    ? pluginUpdateCache.data.plugins
    : {}
  const runningForProfile = instanceList().find((proc) => proc.profile === targetProfile && proc.status === 'running')
  const currentVersion = runningForProfile?.version || trayInstalledVersions()[0] || ''
  const incompatibleNames = currentVersion
    ? new Set(incompatibleDirectDeps(targetDir, currentVersion).map((item) => item.name))
    : new Set()
  return {
    profile: targetProfile,
    profiles: listProfiles(),
    plugins: (listed.plugins || []).map((plugin) => ({
      name: plugin.name,
      displayName: plugin.title || plugin.name,
      version: plugin.version || '',
      latest: cachedUpdates[plugin.name]?.hasUpdate ? (cachedUpdates[plugin.name]?.latest || '') : '',
      enabled: Boolean(plugin.enabled),
      official: Boolean(plugin.official),
      incompatible: incompatibleNames.has(plugin.name),
      description: plugin.description || '',
    })),
  }
}

function remoteMcpServersView(servers) {
  return (Array.isArray(servers) ? servers : []).map((srv) => {
    const transport = srv?.transport === 'streamable-http' ? 'streamable-http' : 'stdio'
    const envCount = srv?.env && typeof srv.env === 'object' && !Array.isArray(srv.env)
      ? Object.keys(srv.env).length
      : 0
    return {
      id: String(srv?.id || ''),
      serverName: String(srv?.serverName || ''),
      transport,
      enabled: srv?.disabled !== true,
      command: transport === 'stdio' ? String(srv?.command || '') : '',
      url: transport === 'streamable-http' ? sanitizeRemoteHttpUrl(srv?.url) : '',
      description: '',
      envCount,
    }
  })
}

async function remoteSkillsView(skillProfile = '') {
  const payload = await skillsPayload(skillProfile)
  const effectiveProfile = skillProfile || PROFILE_NAME
  return {
    profile: effectiveProfile,
    profiles: listProfiles(),
    localSkills: Boolean(payload.localSkills),
    skills: (payload.skills || []).map((skill) => ({
      name: String(skill.name || skill.dirName || ''),
      path: String(skill.relPath || ''),
      root: String(skill.root || ''),
      enabled: !skill.disableModelInvocation,
      description: String(skill.description || ''),
    })),
  }
}

async function remoteSyncView() {
  const payload = await syncPayload()
  const store = String(payload.store || 's3')
  const remoteUrl = (store === 'folder' || store === 'zip')
    ? ''
    : sanitizeRemoteHttpUrl(payload.remoteUrl)
  const rawState = payload.state
  const state = rawState && typeof rawState === 'object'
    ? {
      phase: String(rawState.phase || ''),
      mode: String(rawState.mode || ''),
      at: Number.isFinite(rawState.at) ? rawState.at : null,
      ...(Number.isFinite(rawState.done) ? { done: rawState.done } : {}),
      ...(Number.isFinite(rawState.total) ? { total: rawState.total } : {}),
      ...(typeof rawState.label === 'string' && rawState.label ? { label: rawState.label } : {}),
      ...(typeof rawState.error === 'string' && rawState.error ? { error: redact(rawState.error, secretValues).slice(0, 240) } : {}),
      ...(rawState.summary && typeof rawState.summary === 'object' ? { summary: rawState.summary } : {}),
    }
    : null
  return {
    store,
    configured: Boolean(payload.configured),
    missing: Array.isArray(payload.missing) ? [...payload.missing] : [],
    remoteUrl,
    running: Boolean(payload.running),
    state,
    scopes: Array.isArray(payload.sync?.scopes) ? [...payload.sync.scopes] : [],
    policy: String(payload.sync?.policy || 'skip'),
  }
}

/* ------------------------------------------------ 远端控制面：远程访问与多端互通共用 */

/** 实例行：只给结构化字段。token / 本机地址只留在启动器内部，绝不进控制面。 */
function remoteInstanceRows() {
  return instanceList().map((proc) => {
    const port = proc.url ? (urlPortOf(proc.url) || 0) : 0
    return {
      key: remoteInstanceKey(proc),
      version: proc.version,
      profile: proc.profile,
      name: launchNameOf(proc),
      status: proc.status,
      ready: proc.status === 'running' && port > 0,
      port,
      url: proc.url || '',
      startedAt: proc.startedAt,
      target: remoteTargetForProc(proc),
    }
  })
}

function remoteLaunchRows() {
  return trayLaunches()
    .filter((row) => Boolean(row.preset))
    .map((row) => ({
      id: row.id,
      name: row.name,
      version: row.version,
      profile: row.profile,
      autoLaunch: Boolean(row.preset?.autoLaunch),
      target: remoteTargetForPreset(row.preset),
      runningKey: row.proc ? remoteInstanceKey(row.proc) : '',
    }))
}

async function remoteStartLaunch({ launchId, version, profile }) {
  try {
    if (launchId) {
      const row = trayLaunches().find((item) => item.id === launchId)
      await trayAction({
        id: launchId,
        action: 'start',
        ...(row?.target?.id ? { targetId: row.target.id } : {}),
      })
      return { started: true }
    }
    if (!version) throw new Error('请指定启动项或版本')
    await start(version, profile || PROFILE_NAME)
    return { started: true }
  } catch (error) {
    // 远程控制里用户取消启动同样不是失败，按成功返回 cancelled 让手机端不弹启动失败。
    if (error?.code === 'STARTUP_CANCELLED') return { started: false, cancelled: true, status: 'cancelled', code: error.code }
    throw error
  }
}

async function remoteStopInstance({ key, version, profile }) {
  const target = key
    ? instanceList().find((proc) => remoteInstanceKey(proc) === key)
    : instanceList().find((proc) => proc.version === version && (!profile || proc.profile === profile))
  if (!target) throw new Error('未找到对应的运行中实例')
  await stop(target.version, target.profile, target.home)
}

async function remoteRestartInstance({ key, launchId, version, profile }) {
  if (launchId) {
    const row = trayLaunches().find((item) => item.id === launchId)
    await trayAction({
      id: launchId,
      action: 'restart',
      ...(row?.target?.id ? { targetId: row.target.id } : {}),
      ...(row?.key ? { instanceId: row.key } : {}),
    })
    const restarted = instanceList().find((proc) => proc.launchId === launchId) || row?.proc || null
    return {
      restarted: true,
      ...(restarted ? { key: remoteInstanceKey(restarted), version: restarted.version, profile: restarted.profile } : {}),
    }
  }
  const target = key
    ? instanceList().find((proc) => remoteInstanceKey(proc) === key)
    : instanceList().find((proc) => proc.version === version && (!profile || proc.profile === profile))
  if (!target) throw new Error('未找到对应的运行中实例')
  const matchingRow = trayLaunches().find((item) => item.proc === target)
  if (matchingRow && matchingRow.preset) {
    await trayAction({
      id: matchingRow.id,
      action: 'restart',
      ...(matchingRow.target?.id ? { targetId: matchingRow.target.id } : {}),
      ...(matchingRow.key ? { instanceId: matchingRow.key } : {}),
    })
    const restarted = instanceList().find((proc) => proc.launchId === matchingRow.id) || target
    return { restarted: true, key: remoteInstanceKey(restarted), version: restarted.version, profile: restarted.profile }
  }
  const procHome = target.home
  const procVersion = target.version
  const procProfile = target.profile
  await stop(procVersion, procProfile, procHome)
  if (procHome && procHome !== defaultHome()) {
    await launchScope.run({ home: procHome }, () => start(procVersion, procProfile))
  } else {
    await start(procVersion, procProfile)
  }
  const restarted = instanceList().find((proc) => proc.version === procVersion && proc.profile === procProfile && proc.home === procHome) || target
  return { restarted: true, key: remoteInstanceKey(restarted), version: procVersion, profile: procProfile }
}

function remoteGetLogs({ key, limit }) {
  if (!key || key === '__launcher__') return logs.slice(-limit)
  const target = instanceList().find((proc) => remoteInstanceKey(proc) === key)
  if (target && Array.isArray(target.tail)) return target.tail.slice(-limit)
  return logs.slice(-limit)
}

/* ------------------------------------------------ 多端互通 */

let federation = null
let federationPromise = null
let federationRouter = null
let federationRouterPromise = null

/**
 * 多端互通控制器：按需动态加载（未开启 multiDeviceSync 时不导入 169 KB federation 依赖树）。
 */
async function ensureFederation() {
  if (federation) return federation
  if (!federationPromise) {
    federationPromise = import('./services/federation.js')
      .then(({ createFederationController }) => {
        if (federation) return federation
        federation = createFederationController({
          appDir: APP_DIR,
          getHostInfo: () => ({ hostName: hostname(), version: APP_VERSION }),
          getDefaultHome: () => defaultHome(),
          getGatewayUrls: () => {
            const status = remoteAccess?.getStatus?.()
            return {
              port: status?.gateway?.port || 0,
              lanUrl: status?.gateway?.lanUrl || '',
              tunnelUrl: status?.tunnel?.publicUrl || '',
              customUrl: status?.customUrl || '',
            }
          },
          getInstances: remoteInstanceRows,
          getLaunches: remoteLaunchRows,
          startLaunch: remoteStartLaunch,
          stopInstance: remoteStopInstance,
          restartInstance: remoteRestartInstance,
          getLogs: remoteGetLogs,
          // fed 代理转发到本机 core 用：端口每次启动可能变，token 每次启动重新生成，取实时值
          getCoreTarget: () => ({ port: PORT, token: managerAuth?.launchToken || '' }),
          // GitHub OAuth 授权走系统默认浏览器打开（复用用户已登录的 GitHub 会话）
          openExternalUrl: (targetUrl) => fileManager.openUrl(targetUrl),
          onLog: (msg) => pushLog(`[多端互通] ${msg}`),
          onChange: () => { void emitState() },
        })
        return federation
      })
      .catch((error) => {
        federationPromise = null
        throw error
      })
  }
  return federationPromise
}

async function ensureFederationRouter() {
  if (federationRouter) return federationRouter
  if (!federationRouterPromise) {
    federationRouterPromise = Promise.all([import('./routes/federation.js'), ensureFederation()])
      .then(([{ createFederationRouter }, ctrl]) => {
        if (federationRouter) return federationRouter
        federationRouter = createFederationRouter({
          getController: () => ctrl,
          getLocalOrigin: () => `http://127.0.0.1:${PORT}`,
          send,
          readJson: readHttpJson,
        })
        return federationRouter
      })
      .catch((error) => {
        federationRouterPromise = null
        throw error
      })
  }
  return federationRouterPromise
}

async function ensureRemoteAccess() {
  if (remoteAccess) return remoteAccess
  if (!remoteAccessPromise) {
    remoteAccessPromise = import('./remote-access.js')
      .then(async ({ createRemoteAccessController }) => {
        if (remoteAccess) return remoteAccess
        const fedCtrl = await ensureFederation()
        if (remoteAccess) return remoteAccess
        remoteAccess = createRemoteAccessController({
          appDir: APP_DIR,
          publicDir: PUBLIC,
          getSettings: () => loadSettingsSync(),
          updateSettings: async (nextRemoteAccess) => {
            await saveSettings({ remoteAccess: nextRemoteAccess })
          },
          getHostInfo: () => {
            const stored = loadSettingsSync()
            return {
              hostName: hostname(),
              version: APP_VERSION,
              appearance: {
                themePreset: safeThemePreset(stored.themePreset),
                fontPreset: safeFontPreset(stored.fontPreset),
                fontScale: safeFontScale(stored.fontScale),
              },
              visual: {
                theme: THEME,
                mascotStyle: MASCOT_STYLE,
                hideBigFish: Boolean(HIDE_BIG_FISH),
                hideBackground: Boolean(HIDE_BACKGROUND),
              },
            }
          },
          getInstances: remoteInstanceRows,
          getLaunches: remoteLaunchRows,
          startLaunch: remoteStartLaunch,
          stopInstance: remoteStopInstance,
          restartInstance: remoteRestartInstance,
          saveLaunch: async ({ id, name, version, profile, autoLaunch }) => {
            const payload = {
              ...(id ? { id } : {}),
              name: String(name || '').trim(),
              version: String(version || 'auto').trim() || 'auto',
              profile: String(profile || PROFILE_NAME).trim() || PROFILE_NAME,
              ...(autoLaunch !== undefined ? { autoLaunch: Boolean(autoLaunch) } : {}),
              ensureProfile: true,
            }
            const saved = await saveLaunchPreset(payload)
            const entry = saved?.entry
            if (!entry) throw new Error('保存启动项失败')
            const row = trayLaunches().find((item) => item.id === entry.id)
            return {
              id: entry.id,
              name: entry.name,
              version: entry.version,
              profile: entry.profile,
              autoLaunch: Boolean(entry.autoLaunch),
              target: remoteTargetForPreset(entry),
              runningKey: row?.proc ? remoteInstanceKey(row.proc) : '',
            }
          },
          removeLaunch: async (id) => {
            const targetId = String(id || '').trim()
            if (!targetId) throw new Error('缺少启动项 ID')
            await removeLaunchPreset(targetId)
          },
          getVersions: async ({ check = false } = {}) => {
            let remoteResult = null
            if (check) {
              remoteResult = await checkVersionUpdates({ force: true })
            }
            const config = await loadConfig()
            const installedList = remoteResult?.installed || listedVersions(config)
            const stored = loadSettingsSync()
            const presets = safeLaunchPresets(stored.launchPresets)
            const followedChannels = [...new Set(presets
              .filter((entry) => entry.backend !== 'wsl' && entry.backend !== 'ssh')
              .map((entry) => safeUpdateChannel(entry.updateChannel)))]
            const plans = channelPlans(installedList)
            const selectedChannel = followedChannels[0] || DEFAULT_UPDATE_CHANNEL
            const plan = plans[selectedChannel] || plans[DEFAULT_UPDATE_CHANNEL]
            const runningVersions = new Set(instanceList()
              .filter((proc) => proc.status === 'running' || proc.status === 'starting')
              .map((proc) => proc.version))
            const current = remoteResult?.current || plan?.installed?.[0] || installedList[0] || ''
            const latest = remoteResult?.updateLatest || remoteResult?.latest || plan?.latest || remoteCache.data?.latest || ''
            const channel = remoteResult?.channel || plan?.channel || DEFAULT_UPDATE_CHANNEL
            return {
              installed: installedList.map((ver) => ({
                version: ver,
                current: Boolean(current && ver === current),
                running: runningVersions.has(ver),
              })),
              current,
              latest,
              channel,
              profiles: listProfiles(),
              activeProfile: PROFILE_NAME,
            }
          },
          installVersion: async (version) => {
            const ver = safeVersion(String(version || '').trim())
            await install(ver)
            return { version: ver }
          },
          uninstallVersion: async (version) => {
            const ver = safeVersion(String(version || '').trim())
            await uninstall(ver)
            return { version: ver }
          },
          getPlugins: ({ profile }) => remotePluginsView(profile),
          togglePlugin: async ({ name, enabled, profile }) => {
            const { setPluginEnabled } = await loadPluginsModule()
            const targetProfile = safeProfile(profile || PROFILE_NAME)
            const targetDir = profileDirOf(targetProfile)
            const cleanName = String(name || '').trim()
            if (!cleanName) throw new Error('请指定插件名称')
            const result = await editProfile(targetProfile, () => setPluginEnabled(targetDir, cleanName, enabled !== false))
            const where = targetProfile !== PROFILE_NAME ? `（配置 ${targetProfile}）` : ''
            pushLog(`插件 ${cleanName} → ${enabled !== false ? '启用' : '禁用'}${where}${result.changed ? '' : result.mounted ? '（补挂载）' : '（无变化）'}`)
            return { changed: Boolean(result.changed), ...(await remotePluginsView(targetProfile)) }
          },
          updatePlugin: async ({ name, all, profile }) => {
            const targetProfile = safeProfile(profile || PROFILE_NAME)
            const updated = all
              ? await updateAllPlugins(targetProfile)
              : await updatePlugin(String(name || '').trim(), { profile: targetProfile })
            pushLog(all
              ? `插件更新完成：成功 ${updated.done.length} 个${updated.failed.length ? `，失败 ${updated.failed.length} 个` : ''}（重启 dsh 后生效）`
              : `${updated.name} ${updated.changed ? `已更新到 ${updated.to}` : '已是最新'}（重启 dsh 后生效）`)
            return { updated, ...(await remotePluginsView(targetProfile)) }
          },
          getMcp: async ({ profile }) => {
            const { listMcpServers } = await loadMcpModule()
            const targetProfile = profile ? safeProfile(profile) : PROFILE_NAME
            const { servers } = listMcpServers(patchFileFor(targetProfile))
            return {
              profile: targetProfile,
              profiles: listProfiles(),
              servers: remoteMcpServersView(servers),
            }
          },
          toggleMcp: async ({ serverName, id, enabled, profile }) => {
            const { listMcpServers, setMcpEnabled } = await loadMcpModule()
            const targetProfile = profile ? safeProfile(profile) : PROFILE_NAME
            const patch = patchFileFor(targetProfile)
            const cleanName = String(serverName || '').trim()
            const cleanId = String(id || '').trim()
            const result = await editProfile(targetProfile, () => setMcpEnabled(patch, { serverName: cleanName, id: cleanId }, enabled !== false))
            pushLog(`MCP 服务器 ${cleanName || cleanId} → ${enabled !== false ? '启用' : '停用'}${result.changed ? '' : '（无变化）'}`)
            const { servers } = listMcpServers(patch)
            return {
              changed: Boolean(result.changed),
              profile: targetProfile,
              servers: remoteMcpServersView(servers),
            }
          },
          probeMcp: async ({ serverNames, profile }) => {
            const { listMcpServers } = await loadMcpModule()
            const targetProfile = profile ? safeProfile(profile) : PROFILE_NAME
            const { servers } = listMcpServers(patchFileFor(targetProfile))
            const wanted = Array.isArray(serverNames) && serverNames.length
              ? new Set(serverNames.map((n) => String(n)))
              : null
            const targets = servers.filter((srv) => !wanted || wanted.has(srv.serverName))
            if (!targets.length) return { results: [] }
            pushLog(`开始检测 ${targets.length} 个 MCP 服务器（会真起进程/连端点）…`)
            const rawResults = await probeMcpServers(targets, probeTimeout())
            recordMcpProbeResults(targetProfile, rawResults)
            const passed = rawResults.filter((item) => item.ok).length
            const failed = rawResults.filter((item) => !item.ok)
            pushLog(`MCP 检测完成：${passed} 台在线${failed.length ? `，${failed.length} 台有问题（${failed.map((item) => `${item.serverName}:${item.stage}`).join('、')}）` : ''}`)
            return {
              results: rawResults.map((item) => ({
                serverName: String(item?.serverName || ''),
                ok: Boolean(item?.ok),
                stage: String(item?.stage || (item?.ok ? 'ok' : 'error')),
                latencyMs: Number.isFinite(Number(item?.ms)) ? Math.max(0, Math.round(Number(item.ms))) : 0,
                error: item?.ok ? '' : redact(String(item?.detail || ''), secretValues).slice(0, 240),
              })),
            }
          },
          getSkills: ({ profile }) => {
            const skillProfile = profile ? safeProfile(profile) : ''
            return remoteSkillsView(skillProfile)
          },
          toggleSkill: async ({ root, path, enabled, profile }) => {
            const { rootDirOf, skillRoots, setSkillEnabled } = await loadSkillsModule()
            const skillProfile = profile ? safeProfile(profile) : ''
            const rootDir = rootDirOf(skillRoots(homeDir(), skillProfile), String(root || ''))
            setSkillEnabled(rootDir, String(path || ''), enabled !== false)
            syncActiveProfileSkills(skillProfile)
            pushLog(`技能 ${path} → ${enabled !== false ? '启用' : '停用'}`)
            return remoteSkillsView(skillProfile)
          },
          setLocalSkills: async ({ enabled, profile }) => {
            const { setLocalSkillsEnabled } = await loadSkillsModule()
            const skillProfile = profile ? safeProfile(profile) : ''
            const targetProfile = skillProfile || PROFILE_NAME
            const nextEnabled = enabled !== false
            await editProfile(targetProfile, () => setLocalSkillsEnabled(profileDirOf(targetProfile), nextEnabled))
            pushLog(`本地技能加载 → ${nextEnabled ? '启用' : '恢复默认'}${nextEnabled ? '' : '（清除覆盖）'}`)
            return remoteSkillsView(skillProfile)
          },
          getSync: () => remoteSyncView(),
          runSync: async ({ mode, scopes, policy, force }) => {
            const summary = await runSyncJob(mode === 'down' ? 'down' : 'up', {
              scopes: Array.isArray(scopes) ? scopes : undefined,
              policy,
              force: force === true,
            })
            return { summary, ...(await remoteSyncView()) }
          },
          stopSync: async () => {
            if (!syncRunning) return { stopped: false, ...(await remoteSyncView()) }
            syncStopRequested = true
            pushLog('[同步] 收到停止请求，做完手上这个就收手')
            return { stopped: true, ...(await remoteSyncView()) }
          },
          getLogs: remoteGetLogs,
          getMirrorPrefix: () => UPDATE_SOURCES[safeUpdateSource(UPDATE_SOURCE)] || [],
          getManagerTarget: () => ({ port: PORT, token: managerAuth?.launchToken || '' }),
          // 多端互通的 fed 接口与 UDP 同用户应答都挂在网关上：没开远程访问时这套能力自然不可达
          federation: fedCtrl,
          onLog: (msg) => pushLog(`[远程访问] ${msg}`),
          onChange: () => { void emitState() },
        })
        return remoteAccess
      })
      .catch((error) => {
        remoteAccessPromise = null
        throw error
      })
  }
  return remoteAccessPromise
}

const REMOTE_HOST_ONLY_ERROR = '该操作仅支持在宿主机本机桌面执行'

/** 判断当前管理接口请求是否经由远程网关 `/_dshx/app/` 反代而来（用于防锁死与屏蔽宿主机弹窗）。 */
function isRemoteDesktopAppRequest(req) {
  return String(req?.headers?.['x-dshx-remote-app'] || '') === '1'
}

async function handleRemoteAccessApi(req, res, url) {
  const ctrl = await ensureRemoteAccess()
  const path = url.pathname
  const fromRemoteApp = isRemoteDesktopAppRequest(req)
  try {
    if (req.method === 'GET' && path === '/api/remote-access/status') {
      send(res, 200, ctrl.getStatus())
      return
    }
    if (req.method === 'POST' && path === '/api/remote-access/config') {
      const body = await readJson(req)
      if (fromRemoteApp && (body?.enabled === false || body?.tunnel?.enabled === false)) {
        send(res, 403, { error: '为防止远端断连锁死，请在宿主机本机关闭远程访问或公网隧道' })
        return
      }
      send(res, 200, await ctrl.applyConfig(body))
      return
    }
    if (req.method === 'POST' && path === '/api/remote-access/pair') {
      send(res, 200, { ok: true, pairing: ctrl.createPairing() })
      return
    }
    if (req.method === 'GET' && path === '/api/remote-access/devices') {
      send(res, 200, { ok: true, devices: ctrl.listDevices() })
      return
    }
    if (req.method === 'DELETE' && path === '/api/remote-access/devices') {
      send(res, 200, ctrl.revokeAllDevices())
      return
    }
    if (path.startsWith('/api/remote-access/devices/')) {
      const id = decodeURIComponent(path.slice('/api/remote-access/devices/'.length))
      if (req.method === 'PATCH') {
        const body = await readJson(req)
        send(res, 200, { ok: true, device: ctrl.renameDevice(id, body.deviceName) })
        return
      }
      if (req.method === 'DELETE') {
        send(res, 200, ctrl.revokeDevice(id))
        return
      }
    }
    if (req.method === 'POST' && path === '/api/remote-access/tunnel/start') {
      send(res, 200, await ctrl.startTunnel())
      return
    }
    if (req.method === 'POST' && path === '/api/remote-access/tunnel/stop') {
      if (fromRemoteApp) {
        send(res, 403, { error: '为防止远端断连锁死，请在宿主机本机停止公网隧道' })
        return
      }
      send(res, 200, await ctrl.stopTunnel())
      return
    }
    if (req.method === 'POST' && path === '/api/remote-access/tunnel/probe') {
      send(res, 200, await ctrl.probeEdge())
      return
    }
    send(res, 404, { error: 'not found' })
  } catch (error) {
    const status = Number.isInteger(error?.statusCode) && error.statusCode >= 400 && error.statusCode < 600 ? error.statusCode : 400
    send(res, status, { error: error instanceof Error ? error.message : String(error) })
  }
}

/**
 * 带 launch token 的管理页地址。外壳窗口、start.js 开浏览器、被唤醒的那个实例都从这里拿：
 * token 每次启动重新生成，直接拼 `http://127.0.0.1:PORT/` 在非首次运行时会被 401。
 * 服务还没起来时返回空串，调用方自己决定退回什么地址。
 */
export function managerUrlWithToken(params = {}) {
  if (!managerAuth) return ''
  return managerAuth.authenticatedUrl(`http://127.0.0.1:${PORT}/`, params)
}

/** 探端口上是不是我们自己的管理页——用 /api/ping 的身份标记区分「自己的实例」和「别人的程序」。 */
async function probeManager(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/ping`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(800),
    })
    if (!res.ok) return false
    const data = await res.json()
    return data?.app === 'dsh-x'
  } catch {
    return false
  }
}
const SPEC_RE = /^(?:@[a-z0-9._~-]+\/)?[a-z0-9._~-]+(?:@[a-z0-9._~+-]+)?$/i
const GITHUB_SPEC_RE = /^github:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:#[\w./-]+)?$/
/** 本地路径形态的插件源（内置插件走这条）：只认绝对路径，`file:` 后面必须是盘符或 /。 */
const FILE_SPEC_RE = /^file:(?:[A-Za-z]:[\\/]|\/)[^\0]+$/
/**
 * 远端插件源：官方 `dsh plugin add` 能接的 Git / tarball 地址。
 * 和官方插件管理器一样把地址原样交给 pnpm，由 pnpm 决定能不能拉；
 * 启动器不在这里替用户下载或执行任何东西（pnpm ≥10 默认也禁用构建脚本）。
 */
const REMOTE_SPEC_RE = /^(?:git\+)?(?:https?|ssh|git):\/\/\S+$|^git@[A-Za-z0-9_.-]+:[^\s]+$/
const READY_RE = /dsh web:\s+(https?:\/\/[^\s]+)/
const START_TIMEOUT_MS = 120_000
// 启动 profile：设置页可改，startServer() 里按设置定值
let PROFILE_NAME = resolveProfile()
// DSH.exe 命令行上传进来的参数：外壳原样转发给 start.js，这里拼进 dsh
// 命令行末尾——不再静默忽略。只在经由 start.js 启动时认，免得把测试/开发时
// node 自己的 argv 误当成用户参数。
const CLI_ARGS = /start\.js$/i.test(process.argv[1] || '') ? process.argv.slice(2) : []
// 模块加载时只读一次 settings.json，避免 20+ 次重复 statSync + structuredClone
const initialSettings = loadSettingsSync()
// 额外启动参数：用户自己加的 argv，拼在命令行末尾（设置页可改）
let EXTRA_ARGS = composeExtraArgs(initialSettings.args)
// Web 绑定方式：loopback（默认）/ lan。两种模式 dsh 都只绑 127.0.0.1；lan 时启动器另在
// 「局域网 IP + 同一端口」上起反向代理（lan-proxy.js），本机回环和所有探活都不受影响
let WEB_BIND = resolveWebBind()
// 手工钉死端口的实例（键 `版本@profile` → 端口）：没钉的组合每次启动由系统挑一个。
// 和 WEB_BIND 一样是「改完立刻生效」的内存副本，启动时与保存设置时各刷新一次。
let INSTANCE_PORTS = safeInstancePorts(initialSettings.instancePorts)
// 额外目录的端口表在 defaultHome() 定义之后再填（要判断哪些目录还活着，见 #90）。
let ENVIRONMENT_PORTS = {}
// WSL 的固定端口单独一张表：按发行版分开，键仍然是 版本@profile。
let WSL_PORTS = safeWslPorts(initialSettings.wslPorts)
let SSH_PORTS = safeSshPorts(initialSettings.sshPorts)
let CONNECTIONS = safeConnections(initialSettings.connections)
// 连接测试结果只在本进程里；不写进 settings（避免每次启动显示过期状态）。
const CONNECTION_TESTS = new Map()
// 连接运行时：上次准备/连接成功识别到的机器名、用户、远端目录和在线状态。只活在内存里。
const CONNECTION_RUNTIME = new Map()
// 正在进行的「连接远端」流程（安装确认、进度、日志）；同一连接只保留一个。
const CONNECTION_PREPARES = new Map()
// 每个连接最近一次连接/运维日志，展开设备详情时按需读取；只放内存。
const CONNECTION_LOGS = new Map()
let WSL_SETTINGS = safeWslSettings(initialSettings.wsl)
// 界面语言（system / zh / en）：settings.json 为准；system（默认）跟随系统语言。
// 没选过（旧设置的空值）仍先用 lang.txt（旧安装器写的）初始化，两者都没有时跟随系统。
const INSTALL_LANG = join(ROOT, 'lang.txt')
let LANG = ''
function currentLang() {
  if (!LANG) LANG = resolveLang(loadSettingsSync().lang)
  return LANG
}
let THEME = safeTheme(initialSettings.theme)
let THEME_PRESET = safeThemePreset(initialSettings.themePreset)
let FONT_PRESET = safeFontPreset(initialSettings.fontPreset)
let FONT_SCALE = safeFontScale(initialSettings.fontScale)
let MASCOT_STYLE = safeMascotStyle(initialSettings.mascotStyle)
let PANEL_TRANSPARENCY = safePanelTransparency(initialSettings.panelTransparency)
let REDUCE_MOTION = initialSettings.reduceMotion === true
let HIDE_BACKGROUND = initialSettings.hideBackground === true
let HIDE_BIG_FISH = initialSettings.hideBigFish === true
// dsh 的用户目录（DSH_HOME）：留空用默认 ~/.dsh。用户把 .dsh 挪到别的盘之后，
// 在这里指回去，否则启动器会按默认位置重建一个、dsh 也就跑到那份空数据上去了。
// 历史设置若曾放在安装目录内，启动时不直接崩溃，退回默认目录。
let DSH_HOME_DIR = ''
try { DSH_HOME_DIR = safeDshHome(initialSettings.dshHome) } catch { /* 历史脏值回退默认目录 */ }
const launchScope = new AsyncLocalStorage()
const defaultHome = () => DSH_HOME_DIR || defaultDshHome()
/**
 * 固定端口只认「还登记着」的环境。旧 DSH_HOME 换盘/移除登记后，environmentPorts 里那条钉子
 * 会把端口永久占住（#90），这里直接把它当不存在。
 * 不看目录在不在：外接盘/网络盘上的环境开机自启时可能还没挂上，按「目录不存在」清掉会把用户
 * 钉好的端口永久抹掉（启动时还会写回文件）；新建启动项钉端口时目录也可能还没建。
 * 真正不要的环境由「移除用户目录」带走它的钉子（/api/dsh-homes/remove）。
 */
function liveEnvironmentPorts(stored) {
  const environments = safeEnvironmentPorts(stored?.environmentPorts)
  const known = [
    defaultHome(),
    ...safeDshHomes(stored?.dshHomes),
    ...safeLaunchPresets(stored?.launchPresets).map((entry) => entry.dshHome).filter(Boolean),
  ]
  return Object.fromEntries(Object.entries(environments).filter(([dir]) =>
    known.some((item) => fileManager.samePath(dir, item))))
}
ENVIRONMENT_PORTS = liveEnvironmentPorts(initialSettings)
const profileKey = (profile) => `${homeDir()}\0${profile}`
// 启动器更新的下载源：direct（默认直连 GitHub）/ mirror（国内加速，直连失败时走前缀镜像）
let UPDATE_SOURCE = updateSourceForDownload(initialSettings.downloadSource)
// 打开 dsh 页面的方式：tab（系统浏览器标签页）/ app（Chromium 应用窗口）/
// window（独立桌面窗口）/ internal（默认，主窗口标签页；需要外壳报告能力，判断见 openRoute）
let OPEN_MODE = safeOpenMode(initialSettings.openMode)
// 是否把 dsh 的 shim 目录写进用户 PATH（默认关，改了要新开终端才生效）
let SYSTEM_PATH = initialSettings.systemPath === true
// 右键菜单 / 浏览器控制这两个开关已撤：右键菜单不再由 DSH-X 管——dsh 0.2.2 起自带，
// 插件也从桌面增强里撤了（issue #110）；侧栏浏览器由设置里的「桌面增强 → 一键安装」装，
// 装完在 dsh 插件页单独开关；侧栏 Browser 始终放开。

/** 安装目录里的 lang.txt（安装程序写的），只认 zh / en。 */
function installLang() {
  try {
    return safeLang(readFileSync(INSTALL_LANG, 'utf8'))
  } catch {
    return ''
  }
}

/**
 * 界面语言偏好 → 实际界面语言（zh / en）。system 跟随系统；没选过（旧设置的空值）
 * 仍先用旧安装器的 lang.txt 初始化，两者都没有再跟随系统。
 */
function resolveLang(pref) {
  const value = safeLang(pref)
  if (value === 'zh' || value === 'en') return value
  if (value === 'system') return systemLang()
  return installLang() || systemLang()
}
const LOG_DIR = APP_DIR
const LOG_FILE = join(LOG_DIR, 'manager.log')
const LOG_MAX_BYTES = 5 * 1024 * 1024
const NOISY_LOG_RE = /^(?:已安装 \d+\/\d+|已解析 \d+)/
// 内置 DeepSeek provider 每 10 分钟各刷一次模型目录，成功时打一条 info；只写内存日志，不落盘刷屏。
// 失败（failed）不在过滤范围内，仍然保留。
const NOISY_LISTING_RE = /model listing from \S+ loaded \d+ model\(s\), skipped \d+ row\(s\)/
const logWriter = createLogWriter(LOG_FILE, { maxBytes: LOG_MAX_BYTES })
/** 每个启动项一份日志：启动时行里的上下文带上 launchId，`pushLog` 顺手 tee 过来。 */
const LAUNCH_LOG_DIR = join(APP_DIR, 'launch-logs')
const LAUNCH_LOG_MAX_BYTES = 2 * 1024 * 1024
const LAUNCH_ID_RE = /^[A-Za-z0-9_-]{1,64}$/
const LAUNCH_LOG_WRITERS_MAX = 32
const launchLogWriters = new Map()
function launchLogWriter(id) {
  let writer = launchLogWriters.get(id)
  if (writer) {
    launchLogWriters.delete(id)
    launchLogWriters.set(id, writer)
    return writer
  }
  writer = createLogWriter(join(LAUNCH_LOG_DIR, `launch-${id}.log`), { maxBytes: LAUNCH_LOG_MAX_BYTES })
  launchLogWriters.set(id, writer)
  while (launchLogWriters.size > LAUNCH_LOG_WRITERS_MAX) {
    const oldestKey = launchLogWriters.keys().next().value
    if (oldestKey === undefined) break
    const oldestWriter = launchLogWriters.get(oldestKey)
    launchLogWriters.delete(oldestKey)
    try { oldestWriter?.flush?.() } catch { /* ignore */ }
  }
  return writer
}
/** 清空某个启动项的原始日志（耗时记录保留，账本和 RSS 还要用）。 */
function clearLaunchLog(id) {
  const writer = launchLogWriters.get(id)
  if (writer) {
    writer.flush()
    launchLogWriters.delete(id)
  }
  for (const name of [`launch-${id}.log`, `launch-${id}.log.1`]) {
    try { unlinkSync(join(LAUNCH_LOG_DIR, name)) } catch { /* 没有就算了 */ }
  }
}

/** 删除启动项时顺手删掉它自己的日志（分片也一起）。 */
function dropLaunchLog(id) {
  const writer = launchLogWriters.get(id)
  if (writer) {
    writer.flush()
    launchLogWriters.delete(id)
  }
  for (const name of [`launch-${id}.log`, `launch-${id}.log.1`, `launch-${id}.json`]) {
    try { unlinkSync(join(LAUNCH_LOG_DIR, name)) } catch { /* 没有就算了 */ }
  }
}

/** 远端 core 里的 dsh 输出通过 SSE 抄回本机：直接写进对应启动项的日志文件。 */
function appendLaunchLogLine(id, text) {
  if (!id || !LAUNCH_ID_RE.test(id)) return
  launchLogWriter(id).append(`[${new Date().toISOString()}] ${redact(String(text || '').replace(/\s+$/, ''), secretValues)}\n`)
}

/**
 * 每个远端 core 一条日志订阅；按 `[版本/profile]` 前缀路由到对应启动项的日志。
 * 路由只保留「这条远端实例属于哪个启动项」，同一组合再次启动时覆盖。
 */
const REMOTE_LOG_ROUTES = new WeakMap()
const REMOTE_SYNC_SUBS = new WeakMap()

function sameRemoteShadowTarget(item, proc) {
  if (!item || !proc) return false
  if (item.version !== proc.version || item.profile !== proc.profile) return false
  const shadowHome = proc.wslHomePath || proc.remoteHomePath || ''
  if (!item.home || !shadowHome) return true
  return item.home === shadowHome
}

function syncRemoteCoreState(core, remoteState) {
  if (!core || !remoteState || !Array.isArray(remoteState.instances)) return
  let changed = false
  const remoteInstances = remoteState.instances
  const remoteFailures = [
    ...(Array.isArray(remoteState.failures) ? remoteState.failures : []),
    ...(remoteState.failure ? [remoteState.failure] : []),
  ]
  for (const proc of [...instances.values()]) {
    if (proc.remoteCore !== core || proc.status === 'stopping') continue
    const matched = remoteInstances.find((item) => sameRemoteShadowTarget(item, proc))
    if (matched && ['running', 'starting', 'stopping'].includes(matched.status)) {
      if (proc.status === 'disconnected') {
        if (proc.backend === 'ssh' && proc.tunnel?.closed && proc.connectionId) {
          void restoreRemoteInstanceTunnels(proc.connectionId)
        } else {
          proc.status = matched.status
          proc.disconnected = false
          proc.disconnectReason = ''
          proc.stopError = ''
          changed = true
        }
      } else if (proc.status !== matched.status) {
        proc.status = matched.status
        changed = true
      }
      continue
    }
    // 远端核心明确回报该实例已不存在或已退出：撤掉本机影子，避免断链假在线。
    try { proc.tunnel?.close() } catch { /* 已关闭 */ }
    instances.delete(proc.key)
    lastHealth = null
    changed = true
    if (!proc.stoppingByUser) {
      const matchedFailure = remoteFailures.find((item) => item && item.version === proc.version && item.profile === proc.profile)
      const failure = matchedFailure
        ? {
            ...matchedFailure,
            home: proc.home,
            message: matchedFailure.message || `${proc.version}/${proc.profile} 远端实例意外退出`,
          }
        : {
            at: Date.now(),
            version: proc.version,
            profile: proc.profile,
            home: proc.home,
            message: `${proc.version}/${proc.profile} 远端实例已退出`,
            exit: null,
            tail: [],
          }
      recordFailure(failure)
      notifyInstance('exited', proc, { code: failure.exit?.code ?? null, signal: failure.exit?.signal ?? null })
    }
  }
  if (changed) void emitState()
}

function handleRemoteCoreStatus(core, event) {
  if (!core || !event?.status) return
  let changed = false
  if (event.status === 'disconnected') {
    for (const proc of instances.values()) {
      if (proc.remoteCore !== core || proc.status === 'stopping' || proc.status === 'disconnected') continue
      proc.status = 'disconnected'
      proc.disconnected = true
      proc.disconnectReason = event.reason || 'connection-lost'
      proc.disconnectedAt = Date.now()
      changed = true
    }
  } else if (event.status === 'connected') {
    for (const proc of instances.values()) {
      if (proc.remoteCore !== core || proc.status !== 'disconnected') continue
      if (proc.backend === 'ssh' && proc.tunnel?.closed && proc.connectionId) {
        void restoreRemoteInstanceTunnels(proc.connectionId)
      } else {
        proc.status = 'running'
        proc.disconnected = false
        proc.disconnectReason = ''
        proc.stopError = ''
        changed = true
      }
    }
  }
  if (changed) void emitState()
}

function attachRemoteCoreSync(core) {
  if (!core || REMOTE_SYNC_SUBS.has(core)) return
  const unsubState = typeof core.followState === 'function'
    ? core.followState((remoteState) => syncRemoteCoreState(core, remoteState))
    : null
  const unsubStatus = typeof core.onStatus === 'function'
    ? core.onStatus((event) => handleRemoteCoreStatus(core, event))
    : null
  REMOTE_SYNC_SUBS.set(core, { unsubState, unsubStatus })
}

function attachRemoteLogRoute(core, route) {
  if (!core || typeof core.followLogs !== 'function' || !route?.launchId || !route?.version) return
  attachRemoteCoreSync(core)
  let state = REMOTE_LOG_ROUTES.get(core)
  if (!state) {
    state = { routes: new Map(), unsubscribe: null }
    state.unsubscribe = core.followLogs((line) => {
      const match = /^\[([^/\]\s]+)\/([^\]\s]+)\]\s?([\s\S]*)$/.exec(String(line || ''))
      if (!match) return
      const target = state.routes.get(`${match[1]}\0${match[2]}`)
      if (!target) return
      appendLaunchLogLine(target.launchId, `[远端] ${match[3] || line}`)
    })
    REMOTE_LOG_ROUTES.set(core, state)
  }
  state.routes.set(`${route.version}\0${route.profile}`, { launchId: route.launchId, version: route.version, profile: route.profile })
}

/** 记一次启动的阶段耗时（最近 20 次，新的在前），给日志弹窗画分段条。 */
function recordLaunchRun(id, run) {
  if (!id || !LAUNCH_ID_RE.test(id)) return
  const file = join(LAUNCH_LOG_DIR, `launch-${id}.json`)
  let runs = []
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (Array.isArray(parsed?.runs)) runs = parsed.runs
  } catch {
    // 第一次启动还没有记录
  }
  runs.unshift(run)
  if (runs.length > 20) runs.length = 20
  try {
    mkdirSync(LAUNCH_LOG_DIR, { recursive: true })
    writeFileSync(file, `${JSON.stringify({ runs }, null, 2)}\n`)
  } catch {
    // 记录不是启动的依赖，写不进去只影响可视化
  }
}

/** 异步回填启动时的 RSS，避免同步 tasklist 卡住启动返回和事件循环。 */
function patchLaunchRunRss(id, at, rssMB) {
  if (!id || !LAUNCH_ID_RE.test(id) || rssMB === null || shuttingDown) return
  const file = join(LAUNCH_LOG_DIR, `launch-${id}.json`)
  try {
    if (!existsSync(file)) return
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (!Array.isArray(parsed?.runs)) return
    const item = parsed.runs.find((entry) => entry && entry.at === at)
    if (!item) return
    item.startupRssMB = rssMB
    writeFileSync(file, `${JSON.stringify({ runs: parsed.runs }, null, 2)}\n`)
  } catch {
    // 记录文件可能已被清理，忽略即可
  }
}
process.on('exit', () => {
  logWriter.flush()
  for (const writer of launchLogWriters.values()) writer.flush()
})
let pendingLogEvents = []
let logEventTimer = null

const clients = new Set()
/**
 * 宿主（拉起本服务的外壳）提供的钩子。默认值对应「子进程 + stdout 标记行」那条老路
 * （旧 Rust 外壳 DSH.exe 读这几行；它只剩安装引擎，不再跑 dsh）；现在的 Electron 外壳
 * 和服务在同一个进程，用 setHost 直接换成函数调用，不走管道。
 */
let host = {
  onWake: async () => {},
  /** 把 dsh 的界面装进外壳主窗口的标签页（openMode=internal）。 */
  openTab: (tab) => { process.stdout.write(`__DSH_TAB__ ${JSON.stringify(tab)}\n`) },
  /** 把地址装进外壳的独立 DSH 窗口（openMode=window）。 */
  openWindow: (url) => { process.stdout.write(`${OPEN_SIGNAL} ${url}\n`) },
  /** 收尾之后结束服务。外壳同进程时由它决定怎么退（先关窗口、托盘），默认直接退进程。 */
  exit: (code = 0) => process.exit(code),
  /** 桌面通知（任务完成 / 失败）。浏览器外壳没有这条通道，默认什么都不做。 */
  notify: () => {},
}
const logs = []
/**
 * 正在跑的 dsh 实例，一个「版本 × profile」组合一个（多开）。
 *
 * 自动端口首次交给系统挑，之后复用实际就绪地址的端口，保留浏览器权限与站点数据。
 * 数据是共享的——同一个 DSH_HOME，多开的实例看见同一批会话与记忆；
 * 插件树按 profile 各是各的。同一个组合再点一次启动只会拿回已经在跑的那个。
 */
const instances = new Map()
const instanceLinks = new Map()
/** 退出 / 换核心时的收尾阶段：这期间实例退出是预期内的，不用发通知。 */
let shuttingDown = false
// 删除环境与启动不能穿插：启动准备期间还没 child，也要算作占用这份 profile。
const startingProfiles = new Set()
const startingVersions = new Map()
const PROFILE_STOP_GEN_MAX = 128
const profileStopGen = new Map()
const maintainingProfiles = new Set()

function currentProfileStopGen(key) {
  return profileStopGen.get(key) || 0
}

function bumpProfileStopGen(key) {
  if (!key) return
  const next = (profileStopGen.get(key) || 0) + 1
  profileStopGen.delete(key)
  profileStopGen.set(key, next)
  while (profileStopGen.size > PROFILE_STOP_GEN_MAX) {
    const oldestKey = profileStopGen.keys().next().value
    if (oldestKey === undefined) break
    profileStopGen.delete(oldestKey)
  }
}

function bumpAllProfileStopGens(homeFilter = '') {
  const match = (key) => !homeFilter || String(key).startsWith(`${homeFilter}\0`)
  for (const key of startingProfiles) if (match(key)) bumpProfileStopGen(key)
  for (const key of startChains.keys()) if (match(key)) bumpProfileStopGen(key)
  for (const key of startingVersions.keys()) if (match(key)) bumpProfileStopGen(key)
  for (const proc of instances.values()) {
    if (!homeFilter || proc.home === homeFilter) bumpProfileStopGen(`${proc.home}\0${proc.profile}`)
  }
}

function createStartupCancelledError(message = '实例已请求停止，取消启动') {
  const error = new Error(message)
  error.code = 'STARTUP_CANCELLED'
  return error
}

function assertProfileStartActive(key, stopGen) {
  if (stopGen !== undefined && currentProfileStopGen(key) !== stopGen) {
    throw createStartupCancelledError()
  }
}

/**
 * 「用户取消启动」和真正的启动失败要分开：前者不记失败、不发通知、不弹错误。
 * 停止可能发生在 spawn 前（代次令牌已变）或等待就绪期间（proc 被标成 stopping）。
 */
function startupCancelMessage(proc) {
  if (proc?.status === 'stopping') return '实例已请求停止，取消启动'
  const store = typeof launchScope !== 'undefined' ? launchScope?.getStore?.() : null
  if (!store) return ''
  if (store.profileStopKey !== undefined && store.profileStopGen !== undefined
    && currentProfileStopGen(store.profileStopKey) !== store.profileStopGen) return '实例已请求停止，取消启动'
  if (store.startupGeneration !== undefined && store.startupGeneration !== startupGeneration) return '启动器已退出，取消自动启动'
  return ''
}

/** 把任意错误归一成 STARTUP_CANCELLED，或返回 null 表示这是一次真正的启动失败。 */
function startupCancellation(error, proc) {
  if (error?.code === 'STARTUP_CANCELLED') return error
  const message = startupCancelMessage(proc)
  if (!message) return null
  const cancelled = createStartupCancelledError(message)
  try { cancelled.cause = error } catch { /* 非 Error 对象仍可返回带 code 的取消错误 */ }
  return cancelled
}
let trayInstalledCache = null
const trayActions = new Map()

/**
 * 官方账号 UI 因页面里的 dshDesktop 走了桌面分支，只会等原生壳外开授权页。
 * 按需加载 account-login.js，首次有实例启动就绪时才初始化。
 */
let accountLoginWatcherInstance = null
let accountLoginWatcherPromise = null
async function ensureAccountLoginWatcher() {
  if (accountLoginWatcherInstance) return accountLoginWatcherInstance
  if (!accountLoginWatcherPromise) {
    accountLoginWatcherPromise = import('./services/account-login.js')
      .then(({ createAccountLoginWatcher }) => {
        if (accountLoginWatcherInstance) return accountLoginWatcherInstance
        accountLoginWatcherInstance = createAccountLoginWatcher({
          openExternal: (url) => {
            if (typeof host.desktop?.open !== 'function') throw new Error('当前外壳没有外部打开能力')
            return host.desktop.open({ url })
          },
          isActive: (proc) => !shuttingDown
            && instances.get(proc.key) === proc
            && proc.status === 'running'
            && Boolean(host.desktop),
          log: (line) => pushLog(line),
        })
        return accountLoginWatcherInstance
      })
      .catch((error) => {
        accountLoginWatcherPromise = null
        throw error
      })
  }
  return accountLoginWatcherPromise
}
const accountLoginWatcher = {
  watch(proc) {
    if (!host.desktop) return
    void ensureAccountLoginWatcher().then((w) => w.watch(proc)).catch(() => {})
  },
  stop(proc) { accountLoginWatcherInstance?.stop(proc) },
  stopAll() { accountLoginWatcherInstance?.stopAll() },
}

/**
 * 退出 / 更新 / 重启前看一眼实例里有没有正在跑的任务或已武装的定时提醒（按需加载）。
 */
let dshTaskInspectorInstance = null
let dshTaskInspectorPromise = null
async function ensureDshTaskInspector() {
  if (dshTaskInspectorInstance) return dshTaskInspectorInstance
  if (!dshTaskInspectorPromise) {
    dshTaskInspectorPromise = import('./services/dsh-task-inspection.js')
      .then(({ createDshTaskInspector }) => {
        if (!dshTaskInspectorInstance) dshTaskInspectorInstance = createDshTaskInspector({ timeoutMs: 2000 })
        return dshTaskInspectorInstance
      })
      .catch((error) => {
        dshTaskInspectorPromise = null
        throw error
      })
  }
  return dshTaskInspectorPromise
}

export async function inspectActiveTasks() {
  const running = instanceList().filter((proc) => proc.status === 'running' && proc.url)
  if (!running.length) {
    return { risky: false, activeTasks: false, scheduledTasks: false, unknown: false, instances: 0, activeAgents: 0, activeJobs: 0, armedSchedules: 0, issues: [] }
  }
  const inspector = await ensureDshTaskInspector()
  const reports = await Promise.all(running.map(async (proc) => {
    try {
      return await inspector.inspect(proc)
    } catch (error) {
      return { activeTasks: false, scheduledTasks: false, unknown: true, reason: 'internal', detail: error instanceof Error ? error.message : String(error) }
    }
  }))
  const activeTasks = reports.some((report) => report?.activeTasks === true)
  const scheduledTasks = reports.some((report) => report?.scheduledTasks === true)
  const unknown = reports.some((report) => report?.unknown === true)
  const sum = (key) => reports.reduce((total, report) => total + (Number.isFinite(report?.[key]) ? report[key] : 0), 0)
  return {
    risky: activeTasks || scheduledTasks || unknown,
    activeTasks,
    scheduledTasks,
    unknown,
    instances: running.length,
    activeAgents: sum('activeAgents'),
    activeJobs: sum('activeJobs'),
    armedSchedules: sum('armedSchedules'),
    issues: reports.filter((report) => report?.unknown).map((report) => ({
      reason: typeof report.reason === 'string' ? report.reason : 'unknown',
      detail: typeof report.detail === 'string' ? report.detail.slice(0, 200) : '',
    })).slice(0, 4),
  }
}

/** 有风险时让外壳弹原生「继续 / 取消」；纯浏览器模式没有这条回调，保持原流程。 */
async function allowInterruptTasks(kind) {
  // 纯浏览器 / 单测宿主没有原生确认框，检查出来也没处问；保持原来的直接流程。
  if (typeof host.confirmTaskRisk !== 'function') return true
  let report
  try {
    report = await inspectActiveTasks()
  } catch (error) {
    report = { risky: true, activeTasks: false, scheduledTasks: false, unknown: true, instances: 0, activeAgents: 0, activeJobs: 0, armedSchedules: 0, issues: [{ reason: 'internal', detail: error instanceof Error ? error.message.slice(0, 200) : '' }] }
  }
  if (!report.risky) return true
  try {
    return await host.confirmTaskRisk({ kind, ...report }) === true
  } catch (error) {
    pushLog(`任务风险确认失败：${error instanceof Error ? error.message : error}`)
    return false
  }
}

/**
 * 一个实例一个键：`版本@profile`。两边的字符集（VERSION_RE / safeProfile）都不含 @，
 * 拼起来不会歧义；`proc.key` 记的就是它。
 */
function instanceKey(version, profile) {
  return `${homeDir()}\0${version}@${profile}`
}
let installing = null
let optimizingVersion = null
let uninstallingVersion = null
// 正在进行的依赖操作类型：'' / 'optimize'（npm dedupe）/ 'share'（重新安装到 pnpm 共享存储）
let optimizingMode = ''
let installProgress = null
/**
 * 手动清理旧版本的进行中状态（kind/phase/done/total/version）。和 installing 分开记：
 * 安装进度条只认 installProgress，混用会让页面把清理显示成安装；overview.operation 会优先报它。
 */
let cleanupState = null
/**
 * 已受理、但 plugins-packs 的 install 还没走到 setInstalling(ver) 的安装占位。
 * 那里在 await loadConfig() 之后才置 installing；这段窗口里 cleanup / optimize / uninstall / start
 * 若只看 installing 就会误判空闲而并发删目录或改 config。包装 install 在第一个 await 前同步置位，
 * 整个安装结束（含失败）在 finally 清除；不能直接提前写 installing，否则 plugins-packs 会误报「正在安装」。
 */
let pendingVersionInstall = null
/**
 * 手动卸载 pnpm 共享存储版本后，store 里可能留下不再被任何版本硬链接引用的内容；
 * 不立刻 prune（见 M2 设计），先置位提示页面/CLI 调用一次手动回收，回收成功或 store 不存在时清掉。
 */
const STORE_ORPHAN_BYTES_THRESHOLD = 4 * 1024 * 1024
const STORE_ORPHAN_FILES_THRESHOLD = 50
let storePrunePending = false
// 插件安装/升级的进度（走 dsh 内部的 pnpm，解析方式和 npm 不同，页面按 kind 分给不同的进度条）
let pluginProgress = null
let pluginProgressName = ''
let pluginProgressProfile = ''
let pluginBusy = false
let remoteCache = { at: 0, data: null }
let selfCache = { at: 0, data: null }
let server = null
/** 最近一次启动失败的上下文（错误 + 子进程输出尾巴），以及按实例键隔离的失败缓存。 */
let lastFailure = null
const MAX_FAILURE_ENTRIES = 64
const lastFailureByKey = new Map()

function failureMapKey(version, profile, home = homeDir()) {
  if (!version || !profile) return ''
  return `${home ?? ''}\0${version}@${profile}`
}

function recordFailure(failure) {
  if (!failure) return null
  lastFailure = failure
  const key = failureMapKey(failure.version, failure.profile, failure.home ?? homeDir())
  if (key) {
    lastFailureByKey.delete(key)
    lastFailureByKey.set(key, failure)
    while (lastFailureByKey.size > MAX_FAILURE_ENTRIES) {
      const oldest = lastFailureByKey.keys().next().value
      if (oldest === undefined) break
      lastFailureByKey.delete(oldest)
    }
  }
  if (typeof invalidateHotCaches === 'function') invalidateHotCaches()
  return failure
}

function clearFailureFor(version, profile, home = homeDir()) {
  const key = failureMapKey(version, profile, home)
  if (key) lastFailureByKey.delete(key)
  if (lastFailure && lastFailure.version === version && lastFailure.profile === profile && (lastFailure.home ?? '') === (home ?? '')) {
    lastFailure = null
  }
  if (typeof invalidateHotCaches === 'function') invalidateHotCaches()
}
/** 最近一次被用户取消的启动。只用于进度页显示「已取消」，不能算进 failure。 */
let lastCancellation = null
const lastCancellationByKey = new Map()

function recordCancellation(version, profile, home = homeDir()) {
  const record = {
    at: Date.now(),
    version: String(version ?? ''),
    profile,
    home,
    message: '已取消启动',
  }
  lastCancellation = record
  const key = failureMapKey(record.version, record.profile, record.home)
  if (key) {
    lastCancellationByKey.delete(key)
    lastCancellationByKey.set(key, record)
    while (lastCancellationByKey.size > MAX_FAILURE_ENTRIES) {
      const oldest = lastCancellationByKey.keys().next().value
      if (oldest === undefined) break
      lastCancellationByKey.delete(oldest)
    }
  }
  return record
}

function clearCancellationFor(version, profile, home = homeDir()) {
  const key = failureMapKey(version, profile, home)
  if (key) lastCancellationByKey.delete(key)
  if (lastCancellation && lastCancellation.version === version && lastCancellation.profile === profile && (lastCancellation.home ?? '') === (home ?? '')) {
    lastCancellation = null
  }
}

function publicCancellation(record) {
  if (!record) return null
  return { at: record.at, version: record.version, profile: record.profile, home: record.home, message: record.message }
}
/** 最近一次启动后的页面自检结果（客户端插件包是否都拉得动）。 */
let lastHealth = null
/** 需要在日志里打码的敏感串（如 API key）。 */
let secretValues = []
// 同步：远端配置（S3 桶 / WebDAV 目录，都含密钥）与范围存 settings.json，启动时读一次
let S3_CONFIG = safeS3Config(initialSettings.s3)
let WEBDAV_CONFIG = safeWebdavConfig(initialSettings.webdav)
let FOLDER_CONFIG = safeFolderConfig(initialSettings.folder)
let ZIP_CONFIG = safeZipConfig(initialSettings.zip)
let SYNC_OPTIONS = safeSyncSettings(initialSettings.sync)
/** 正在跑的同步任务：进度、每步在哪个文件，页面靠它画进度条（也进 SSE 重放）。 */
let syncState = null
let syncRunning = false
/** 用户点了「停止」：引擎在每个文件之间看它一眼。 */
let syncStopRequested = false
/** 当前这份远端配置（引擎只认这个形状；切换存储类型不用重填另一侧的字段）。 */
const storeConfig = () => ({
  store: SYNC_OPTIONS.store,
  s3: S3_CONFIG,
  webdav: WEBDAV_CONFIG,
  folder: FOLDER_CONFIG,
  zip: ZIP_CONFIG,
})
secretValues = [S3_CONFIG.secretAccessKey, S3_CONFIG.sessionToken, WEBDAV_CONFIG.password].filter(Boolean)

/** 把 key 之类的敏感串从任意文本里抹掉（dsh 的凭据常出现在子进程输出里）。 */
function redact(text, secrets = []) {
  let out = String(text ?? '')
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 8) out = out.split(secret).join('sk-***')
  }
  return out.replace(/\b(sk|ak)-[A-Za-z0-9_-]{8,}/g, '$1-***')
}

/** 失败信息里单行输出的上限：node 报错会把出错的那行源码原样打出来，压缩过的包一行能有几百 KB。 */
const FAILURE_LINE_MAX = 2000
const DIAGNOSIS_UPDATE_DELAY = 100

/** 终端颜色之类的转义序列：页面不解析它们，原样显示就是一串 [90m 乱码。 */
const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g

/**
 * 给界面看的启动失败信息：光一句「启动失败」看不出原因，得把 dsh 退出前的输出带上。
 * 尾巴是子进程的原始输出，没经过 pushLog，所以在这里打码。
 */
export function publicFailure(failure, secrets = secretValues) {
  if (!failure) return null
  const sanitizeDiagnosis = (value) => {
    if (typeof value === 'string') {
      const text = redact(value.replace(ANSI_RE, ''), secrets)
      return text.length > FAILURE_LINE_MAX ? `${text.slice(0, FAILURE_LINE_MAX)}…` : text
    }
    if (Array.isArray(value)) {
      return value.map(sanitizeDiagnosis)
    }
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, sanitizeDiagnosis(item)]))
    }
    return value
  }
  return {
    at: failure.at,
    version: failure.version,
    profile: failure.profile ?? null,
    home: failure.home ?? null,
    message: redact(failure.message, secrets),
    exit: failure.exit || null,
    tail: (failure.tail || []).map((line) => {
      const text = redact(line, secrets).replace(ANSI_RE, '')
      return text.length > FAILURE_LINE_MAX ? `${text.slice(0, FAILURE_LINE_MAX)}…` : text
    }),
    ...(failure.diagnosis ? { diagnosis: sanitizeDiagnosis(failure.diagnosis) } : {}),
    ...(failure.binding ? { binding: sanitizeDiagnosis(failure.binding) } : {}),
    ...(failure.code ? { code: failure.code } : {}),
    ...(typeof failure.retryable === 'boolean' ? { retryable: failure.retryable } : {}),
  }
}

/** 记着的那次失败是不是这个「版本 × profile」在当前 dsh 目录下的。 */
function failureIsFor(version, profile, home = homeDir()) {
  return Boolean(lastFailure) && lastFailure.version === version && lastFailure.profile === profile && (lastFailure.home ?? '') === (home ?? '')
}

function versionDir(version) {
  return join(DATA, 'versions', version)
}

function homeDir() {
  const store = launchScope.getStore()
  if (store?.backend === 'wsl') {
    return store.home || wslHomeKey(store.wslDistro || WSL_SETTINGS.defaultDistro, store.wslHome || WSL_SETTINGS.defaultHome)
  }
  if (store?.backend === 'ssh') {
    return store.home || sshHomeKey(store.connectionId, store.remoteHome || '~/.dsh')
  }
  return store?.home || defaultHome()
}

/** 当前启动项跑在哪：local / wsl / ssh。连接存在时以连接类型为准。 */
function launchKind() {
  const store = launchScope.getStore()
  const connection = launchConnection()
  if (connection) return connection.kind
  return store?.backend === 'ssh' ? 'ssh' : store?.backend === 'wsl' ? 'wsl' : 'local'
}

/** 当前请求是不是远程启动项（WSL / SSH）；所有本地文件系统操作都要先看它。 */
function launchIsRemote() {
  return launchKind() !== 'local'
}

// 这些接口都直接读写 Windows 侧 DSH_HOME；WSL 启动项的目录是 wsl:// 键，
// 混进来会被 path.win32.join 拼成相对路径，甚至落到进程工作目录。
// 集中在这里拦，新增本机文件路由时只要补一个前缀，别再让每条路由各自记得判断。
const REMOTE_LOCAL_API_PREFIXES = [
  '/api/plugins',
  '/api/profiles',
  '/api/recover',
  '/api/profile-backups',
  '/api/packs',
  '/api/desktop-enhance',
  '/api/mcp',
  '/api/skills',
  '/api/onboarding',
  '/api/sync',
]
const REMOTE_LOCAL_API_EXACT = new Set([
  '/api/plugin-profile',
  '/api/launch-home/profiles',
  '/api/pick-dir',
  '/api/pick-file',
  '/api/dsh-homes/open',
  '/api/dsh-homes/rename',
  '/api/dsh-homes/env',
  '/api/wsl/path',
  '/api/wsl/profile',
  '/api/wsl/profile/remove',
])
function isRemoteLocalApiRoute(pathname) {
  return REMOTE_LOCAL_API_EXACT.has(pathname)
    || REMOTE_LOCAL_API_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(prefix + '/'))
}
function launchConnection() {
  const id = safeConnectionId(launchScope.getStore()?.connectionId)
  return id ? CONNECTIONS.find((item) => item.id === id) || null : null
}

/** 把一个启动项翻译成请求作用域；WSL / SSH 都在这里定连接、目录和用户。 */
function presetScope(entry) {
  const backend = entry?.backend === 'ssh' ? 'ssh' : entry?.backend === 'wsl' ? 'wsl' : 'local'
  if (backend === 'local') return { home: entry?.dshHome || defaultHome() }
  const connection = entry?.connectionId ? CONNECTIONS.find((item) => item.id === entry.connectionId) || null : null
  if (backend === 'wsl') {
    const distro = connection?.wslDistro || entry?.wslDistro || WSL_SETTINGS.defaultDistro
    const user = connection?.wslUser || entry?.wslUser || ''
    const remoteHome = entry?.remoteHome || entry?.wslHome || WSL_SETTINGS.defaultHome || '~/.dsh'
    return {
      backend: 'wsl',
      home: wslHomeKey(distro, remoteHome),
      wslDistro: distro,
      wslHome: remoteHome,
      wslWorkdir: entry?.workdir || entry?.wslWorkdir || '',
      wslUser: user,
      ...(connection ? { connectionId: connection.id } : {}),
    }
  }
  const remoteHome = entry?.remoteHome || '~/.dsh'
  return {
    backend: 'ssh',
    home: sshHomeKey(connection?.id || entry?.connectionId, remoteHome),
    connectionId: connection?.id || entry?.connectionId,
    remoteHome,
    workdir: entry?.workdir || '',
  }
}

/** 连接下发到页面时只给形状和「有没有密码」，密文信封不出后端。 */
function redactedConnection(connection) {
  if (!connection) return null
  const base = {
    id: connection.id, name: connection.name, kind: connection.kind,
    hasPassword: Boolean(connection.passwordSecret),
    hasPassphrase: Boolean(connection.passphraseSecret),
  }
  return connection.kind === 'wsl'
    ? { ...base, wslDistro: connection.wslDistro, ...(connection.wslUser ? { wslUser: connection.wslUser } : {}) }
    : {
      ...base, host: connection.host, port: connection.port, username: connection.username,
      authType: connection.authType,
      ...(connection.privateKeyPath ? { privateKeyPath: connection.privateKeyPath } : {}),
      ...(connection.sshConfigAlias ? { sshConfigAlias: connection.sshConfigAlias } : {}),
      ...(connection.hostKeyFingerprint ? { hostKeyFingerprint: connection.hostKeyFingerprint } : {}),
    }
}

function publicConnections() {
  return CONNECTIONS.map(redactedConnection).filter(Boolean)
}

/** 只在真正连接/测试时解密；解密失败按连接级错误报，不把信封内容带出去。 */
function connectionSecretsFor(connection) {
  const secrets = connectionSecretsStore()
  return {
    password: connection.passwordSecret ? secrets.reveal(connection.passwordSecret) : '',
    passphrase: connection.passphraseSecret ? secrets.reveal(connection.passphraseSecret) : '',
  }
}

/** 异步路由与建链路径使用非阻塞解密，避免 Windows DPAPI 同步调用 PowerShell 卡住事件循环。 */
async function connectionSecretsForAsync(connection) {
  const secrets = connectionSecretsStore()
  const reveal = typeof secrets.revealAsync === 'function' ? secrets.revealAsync : secrets.reveal
  const [password, passphrase] = await Promise.all([
    connection.passwordSecret ? reveal(connection.passwordSecret) : '',
    connection.passphraseSecret ? reveal(connection.passphraseSecret) : '',
  ])
  return { password, passphrase }
}

/** 首次连上后把主机指纹写回连接；后续指纹不一致会在 ssh.js 里被拒绝。 */
async function rememberSshHostKey(connection, fingerprint) {
  if (!fingerprint || connection.hostKeyFingerprint === fingerprint) return
  const stored = await loadSettings()
  const list = safeConnections(stored.connections).map((item) => item.id === connection.id
    ? { ...item, hostKeyFingerprint: fingerprint }
    : item)
  await saveSettings({ connections: list })
  CONNECTIONS = safeConnections(list)
}

/** 按连接建一个临时 backend（WSL/SSH），用完就断开；用于 Profile 读写这类一次性操作。 */
async function withRemoteBackend(connection, fn) {
  if (connection.kind === 'wsl') {
    const { createWslBackend: makeWslBackend } = await loadWslModule()
    const backend = makeWslBackend({ distro: connection.wslDistro, user: connection.wslUser || '' })
    try {
      return await fn(backend)
    } finally {
      await backend.disposeAndWait?.()
    }
  }
  const { createSshBackend } = await loadSshModules()
  const backend = createSshBackend(connection, await connectionSecretsForAsync(connection))
  try {
    await backend.resolveIdentity()
    await rememberSshHostKey(connection, backend.hostKeyFingerprint)
    return await fn(backend)
  } finally {
    await backend.disposeAndWait()
  }
}

function remoteConnectionById(value) {
  const id = safeConnectionId(value)
  const connection = id ? CONNECTIONS.find((item) => item.id === id) || null : null
  if (!connection) throw new Error('连接已不存在，请刷新后重新选择')
  return connection
}

function launchDistro() {
  const store = launchScope.getStore()
  const connection = launchConnection()
  if (connection?.kind === 'wsl') return (connection.wslDistro || WSL_SETTINGS.defaultDistro || '').trim()
  if (connection) return ''
  return (store?.wslDistro || WSL_SETTINGS.defaultDistro || '').trim()
}
function launchWslUser() {
  const store = launchScope.getStore()
  const connection = launchConnection()
  if (connection) return connection.kind === 'wsl' ? String(connection.wslUser || '').trim() : ''
  return String(store?.wslUser || '').trim()
}
function launchWslHome() {
  const store = launchScope.getStore()
  const value = store?.remoteHome || store?.wslHome || WSL_SETTINGS.defaultHome
  try { return resolveWslHome(value) } catch { return value || '~/.dsh' }
}

/** 当前作用域里的远端用户目录（WSL / SSH 通用，~ 不展开）。 */
function launchRemoteHome() {
  const store = launchScope.getStore()
  const parsed = parseSshHomeKey(store?.home) || parseWslHomeKey(store?.home)
  return String(store?.remoteHome || parsed?.home || store?.wslHome || '~/.dsh').trim() || '~/.dsh'
}
function launchWslWorkdir() {
  const store = launchScope.getStore()
  const value = String(store?.workdir || store?.wslWorkdir || '').trim()
  if (!value) return ''
  try { return resolveWslHome(value) } catch { return value }
}

/** 整合包安装记录和备份也跟着 DSH_HOME 隔离；旧默认目录继续用原位置。 */
function packDataDir() {
  return packDataDirFor(homeDir())
}

/** 某个用户目录的整合包记录位置（迁移要扫所有目录的记录，不能只看当前作用域）。 */
function packDataDirFor(home) {
  return home === defaultHome() ? DATA : join(DATA, 'environments', createHash('sha256').update(home).digest('hex').slice(0, 24))
}

function managedBin(version) {
  return join(versionDir(version), 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
}

function systemNpmRoots() {
  const roots = []
  const seen = new Set()
  const add = (dir) => {
    if (!dir || seen.has(dir)) return
    seen.add(dir)
    roots.push(dir)
  }
  if (process.env.APPDATA) add(join(process.env.APPDATA, 'npm', 'node_modules'))
  if (process.env.LOCALAPPDATA) add(join(process.env.LOCALAPPDATA, 'npm', 'node_modules'))
  if (process.env.npm_config_prefix) add(join(process.env.npm_config_prefix, 'node_modules'))
  for (const key of ['ProgramW6432', 'ProgramFiles', 'ProgramFiles(x86)']) {
    const base = process.env[key]
    if (base) add(join(base, 'nodejs', 'node_modules'))
  }
  add('/usr/local/lib/node_modules')
  // Apple Silicon 上 Homebrew 的前缀
  if (IS_MAC) add('/opt/homebrew/lib/node_modules')
  add(join(homedir(), '.npm-global', 'lib', 'node_modules'))
  return roots
}

function detectSystemDsh() {
  for (const root of systemNpmRoots()) {
    const pkgRoot = join(root, '@deepseek-ai', 'dsh')
    const bin = join(pkgRoot, 'lib', 'bin.js')
    const pkgFile = join(pkgRoot, 'package.json')
    if (!existsSync(bin) || !existsSync(pkgFile)) continue
    try {
      const version = String(JSON.parse(readFileSync(pkgFile, 'utf8')).version || '')
      if (!VERSION_RE.test(version)) continue
      return { version, bin, root: pkgRoot }
    } catch {
      continue
    }
  }
  return null
}

function isManaged(version) {
  return existsSync(managedBin(version))
}

function binPath(version) {
  if (isManaged(version)) return managedBin(version)
  const system = detectSystemDsh()
  if (system?.version === version) return system.bin
  return managedBin(version)
}

/**
 * 给 `createRequire` 用的解析锚点：`binPath` 返回的路径会穿过 pnpm 的
 * `node_modules/@deepseek-ai/dsh` 链接，而 CJS 解析是顺着锚点路径字面向上一层层找 node_modules 的。
 * 版本目录根部的 hoisted 链接缺失时（#169），走链接路径连 dsh 自己的依赖都解析不到；realpath 之后
 * 锚点落进 `.pnpm` 实体目录，那儿有 dsh 这一份完整的依赖。realpath 失败就用回原路径，让调用方的
 * 报错保持原样。
 */
function realAnchorPath(path) {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

/** versions 目录的变更戳：版本目录增删会改目录 mtime/ctime，用它校验安装列表缓存，避免直接改盘时读到旧值。 */
function versionsRootStamp(root) {
  try {
    const info = statSync(root, { throwIfNoEntry: false })
    return info && info.isDirectory() ? `${info.mtimeMs}:${info.ctimeMs}` : ''
  } catch {
    return ''
  }
}

function scanInstalled() {
  // /api/state 被 booting.html 每 800ms 轮询一次，重复扫版本目录会频繁同步读盘；
  // 与托盘共用 trayInstalledCache（1.5s 内复用），目录有增删或 saveConfig 后立即失效。
  const root = join(DATA, 'versions')
  const rootStamp = versionsRootStamp(root)
  if (
    trayInstalledCache
    && trayInstalledCache.root === root
    && trayInstalledCache.rootStamp === rootStamp
    && Date.now() - trayInstalledCache.at < 1500
  ) {
    return trayInstalledCache.value
  }
  const found = []
  if (existsSync(root)) {
    try {
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        if (entry.isDirectory() && existsSync(managedBin(entry.name))) found.push(entry.name)
      }
    } catch {
      // ignore unreadable versions dir
    }
  }
  const system = detectSystemDsh()
  if (system && !found.includes(system.version)) found.push(system.version)
  trayInstalledCache = { at: Date.now(), value: found, root, rootStamp }
  return found
}

/**
 * 小并发跑异步任务：只按上限启动，不一次把整份清单变成正在运行的 Promise。
 * `withFsSlot` 限住的是「正在跑」的 fs 操作，管不到排队：大 node_modules 里几万个文件
 * 如果都先变成 Promise 再排队，光是闭包和 async 上下文就能堆出上百 MB。
 */
/** 磁盘占用统计与指纹缓存实现收拢在 storage-stats.js（按需加载，冷启零开销）。 */
let storageStatsInstance = null
let storageStatsPromise = null
async function ensureStorageStats() {
  if (storageStatsInstance) return storageStatsInstance
  if (!storageStatsPromise) {
    storageStatsPromise = import('./storage-stats.js')
      .then(({ createStorageStats }) => {
        if (!storageStatsInstance) {
          storageStatsInstance = createStorageStats({
            appDir: APP_DIR,
            getDataDir: () => DATA,
            versionDir,
            homeDir,
            safeProfile,
            profileDependencies,
            scanInstalled,
            isManaged,
          })
        }
        return storageStatsInstance
      })
      .catch((error) => {
        storageStatsPromise = null
        throw error
      })
  }
  return storageStatsPromise
}
function forgetNodeModulesStats(dir) { storageStatsInstance?.forgetNodeModulesStats(dir) }
function forgetStoreStats() { storageStatsInstance?.forgetStoreStats() }
async function reclaimablePhysicalBytes(...args) { return (await ensureStorageStats()).reclaimablePhysicalBytes(...args) }
async function storageBreakdown(...args) { return (await ensureStorageStats()).storageBreakdown(...args) }
async function versionSizes(...args) { return (await ensureStorageStats()).versionSizes(...args) }

let peripheralCacheInstance = null
async function ensurePeripheralCache() {
  if (peripheralCacheInstance) return peripheralCacheInstance
  const { createPeripheralCacheService } = await loadPeripheralCacheModule()
  if (!peripheralCacheInstance) {
    peripheralCacheInstance = createPeripheralCacheService({
      appDir: APP_DIR,
      getDataDir: () => DATA,
      inElectron: IN_ELECTRON,
      runningVersions: () => instanceList()
        .filter(isLocalVersionInstance)
        .map((proc) => proc.version)
        .filter(Boolean),
      isBusy: () => versionOperationConflict(),
      compileCacheDir,
      pnpmCacheDir,
      npmCacheDir,
      activeCoreDir: ROOT,
      pushLog,
    })
  }
  return peripheralCacheInstance
}

async function removePluginProfilesForVersion(version, appDir) {
  const { removePluginProfilesForVersion: fn } = await loadPeripheralCacheModule()
  return fn(version, appDir)
}

async function reconcileStartupNpmBackups(options = {}) {
  const targetDir = options.dataDir || DATA
  // 无 DATA/tmp/npm-backup-* 残留时直接返回，避免冷启动拉起 peripheral-cache.js
  if (!options.forceScan) {
    const tmpRoot = join(targetDir, 'tmp')
    let hasBackup = false
    try {
      for (const entry of readdirSync(tmpRoot, { withFileTypes: true })) {
        if (!entry.isSymbolicLink() && entry.isDirectory() && entry.name.startsWith('npm-backup-')) {
          hasBackup = true
          break
        }
      }
    } catch { /* ignore */ }
    if (!hasBackup) return { cleaned: [], restored: [] }
  }
  const { reconcileNpmBackups } = await loadPeripheralCacheModule()
  return reconcileNpmBackups({
    dataDir: targetDir,
    versionDir: options.versionDir || versionDir,
    listedVersions,
    loadConfig,
    saveConfig,
    isBusyVersion: (ver) => installing === ver || pendingVersionInstall === ver || optimizingVersion === ver || Boolean(cleanupState),
    forgetNodeModulesStats,
    forgetStoreStats,
    onStoreOrphaned: () => { storePrunePending = true },
    pushLog,
    ...options,
  })
}

function listedVersions(config) {
  const onDisk = new Set(scanInstalled())
  const fromConfig = (config.versions || [])
    .map((item) => (typeof item === 'string' ? item : item.version))
    .filter((version) => version && onDisk.has(version))
  const extra = [...onDisk].filter((version) => !fromConfig.includes(version))
  return [...fromConfig, ...extra]
}

function safeVersion(version) {
  if (typeof version !== 'string' || !VERSION_RE.test(version)) {
    throw new Error('非法版本号')
  }
  return version
}

/** 保留的版本数：最新的一个 + 最近装的一个（回退用）。 */
const KEEP_VERSIONS = 2

/**
 * 对外保留的旧入口：只返回要留下的版本集合，语义由 services/version-retention.js 统一实现
 * （overview / 手动清理 / 自动清理 / 卸载拦截共用同一份规则与原因）。
 * `versions[0]` 是 install() 刚插到最前面的那个，**不是**「版本号最高的那个」——
 * 用户可以挑一个旧版本装。只按位置取前两个的话，装旧版就会把最新版删掉。
 * `running` 收多开的全部实例（历史调用传单个版本号，一起认）；`pinned` 收扁平钉住列表。
 */
export function versionsToKeep(versions, running, limit = KEEP_VERSIONS, pinned = []) {
  return explainVersionsToKeep(versions, { running, pinned, limit }).keep
}

/**
 * 自动清理旧版本：设置里默认开着，只有显式关掉才不清理
 * （老配置文件里没这个键 = 开着，行为跟以前一样）。
 */
export function autoCleanEnabled(settings) {
  return settings?.autoCleanVersions !== false
}

async function ensureRetentionEnvironments() {
  if (environmentsOrchestratorInstance && environmentsModule) return
  if (!environmentsOrchestratorInstance && !existsSync(join(DATA, 'environments'))) return
  await Promise.all([ensureEnvironmentsOrchestrator(), loadEnvironmentsModule()])
}

/**
 * 把「谁在用这个版本」折算成保留规则认识的信号。自动清理、overview、手动清理、卸载保护都走这里，
 * 免得某一条路径漏看启动项或环境（之前规则只写在 pruneVersions 的 pinned 数组里）。
 */
function versionRetentionSignals(settings) {
  const store = typeof environmentStore === 'function'
    ? environmentStore()
    : environmentsOrchestratorInstance?.environmentStore?.()
  const readEffective = typeof effectivePlugins === 'function'
    ? effectivePlugins
    : environmentsModule?.effectivePlugins
  return {
    // 实例不止 running：starting / stopping 的进程同样占着版本目录或正被拉起，不能当空闲删。
    // 但 SSH/WSL 远端实例和远端 core 实例用的是远端版本，不是本地引用，不能保护/阻止本地同名版本。
    running: instanceList().filter(isLocalVersionInstance).map((proc) => ({
      version: proc.version,
      id: `${proc.version}@${proc.profile}`,
      profile: proc.profile,
      status: proc.status,
    })),
    // 只把本机启动项算进本地保留规则；远端启动项的 version/usedVersion/prevVersion 仍照旧保存在设置里
    // 供远端启动回退使用，但记的是远端版本，不该锁住本地同名版本。
    launchPresets: safeLaunchPresets(settings?.launchPresets).filter(isLocalVersionLaunchPreset),
    environments: store && readEffective
      ? store.list().map((env) => {
        const effective = readEffective(env)
        return { id: env.id, name: env.name, version: effective.dshVersion }
      })
      : [],
    limit: safeKeepVersions(settings?.keepVersions),
  }
}

/** 当前有没有挡住版本写操作（安装 / 优化 / 插件 / 启动准备 / 清理）的任务；返回中文原因，空闲为空串。 */
function versionOperationConflict() {
  if (cleanupState) return '正在清理旧版本'
  if (optimizingVersion) return optimizingMode === 'share' ? `正在将 ${optimizingVersion} 转为共享存储` : `正在优化 ${optimizingVersion} 的依赖`
  if (installing) return `正在安装 ${installing}`
  // plugins-packs.install 在 await loadConfig() 之后才置 installing；预留占位要在这段窗口里也挡住清理等写操作。
  if (pendingVersionInstall) return `正在安装 ${pendingVersionInstall}`
  if (pluginBusy) return '正在安装插件或整合包'
  // npm 整理、启动准备期间会读写 node_modules / 版本目录；与 optimizeVersion 同一套护栏。
  if (startChains.size || startingProfiles.size || startingVersions.size) return '正在启动实例'
  if (uninstallingVersion) return `正在卸载 ${uninstallingVersion}`
  return ''
}

/** 构造给路由抛的业务错误：外层 HTTP handler 按 error.statusCode 回包。 */
function versionHttpError(statusCode, message) {
  const error = new Error(message)
  error.statusCode = statusCode
  return error
}

/** overview.operation：只暴露契约里的字段，不把安装器内部的进度对象整块漏出去。 */
function compactVersionOperation(source = {}) {
  const operation = { kind: source.kind }
  if (typeof source.version === 'string' && source.version) operation.version = source.version
  if (typeof source.phase === 'string' && source.phase) operation.phase = source.phase
  if (Number.isFinite(source.done)) operation.done = source.done
  if (Number.isFinite(source.total)) operation.total = source.total
  return operation
}

/** 当前唯一的版本运行操作：cleanup 优先（它只在没有别的操作时才会置位）。 */
function currentVersionOperation() {
  if (cleanupState) return compactVersionOperation(cleanupState)
  if (optimizingVersion) {
    return compactVersionOperation({ ...(installProgress || {}), kind: optimizingMode === 'share' ? 'share' : 'optimize', version: optimizingVersion, phase: installProgress?.phase || 'optimize' })
  }
  if (installing) return compactVersionOperation({ ...(installProgress || {}), kind: 'install', version: installing })
  if (pendingVersionInstall) {
    return compactVersionOperation({ kind: 'install', version: pendingVersionInstall, phase: installProgress?.phase || 'resolve' })
  }
  return null
}

/**
 * 对当前数据目录的专用 pnpm store 做一次无引用内容回收（pnpm store prune）。
 * 只认 `pnpmStoreDir(DATA)`：安装记录里的 storeDir 可能是切换数据目录前留下的旧路径，
 * 绝不能按记录去 prune 用户全局 store 或旧 DATA；失败只写日志并把原因交给调用方。
 * options.pruneStore 仅供单测注入，生产走 registry.prunePnpmStore。
 */
async function pruneCurrentVersionStore(options = {}) {
  const pruneStore = typeof options.pruneStore === 'function' ? options.pruneStore : (await loadRegistryModule()).prunePnpmStore
  const storeDir = pnpmStoreDir(DATA)
  let pruned = false
  let reason = ''
  try {
    const result = await pruneStore(storeDir, (line) => { if (line) pushLog(line) })
    pruned = result?.pruned === true
    if (!pruned) reason = String(result?.reason || 'skipped')
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    reason = `error: ${message}`
    pushLog(`回收 pnpm store 失败：${message}`)
  }
  // store 目录本来就不存在 = 没有什么可回收的，不把 pending 永远挂给页面；其它跳过 / 失败保留 pending。
  if (pruned || reason === 'store-missing') storePrunePending = false
  // 成功、跳过或失败都作废物理占用缓存：pnpm 失败前也可能已经动过一部分 store，下次按真实磁盘重算。
  if (typeof forgetStoreStats === 'function') forgetStoreStats()
  return { pruned, reason }
}

/**
 * 装完新版后按设置保留指定数量；正在运行的版本、启动项钉住的版本额外保留。
 * 设置里关掉「自动清理旧版本」后一个都不删。
 * @returns 被清理掉的版本号
 */
async function pruneVersions(config, options = {}) {
  // 系统全局安装不归启动器清理，也不能占用受管版本的回退名额。
  const versions = listedVersions(config).filter(isManaged)
  const settings = await loadSettings()
  const limit = safeKeepVersions(settings.keepVersions)
  if (versions.length <= limit) return []
  if (!autoCleanEnabled(settings)) {
    pushLog(`自动清理旧版本已关闭，${versions.length} 个已装版本全部保留`)
    return []
  }
  // 保留规则与原因只写在 version-retention.js：钉住的启动项（version ≠ auto）、每个启动项的
  // 「当前用 + 上一次用」（回退跟着启动项走，不是全局只留两个）、环境钉住的版本都在那里算。
  await ensureRetentionEnvironments()
  const retention = explainVersionsToKeep(versions, { ...versionRetentionSignals(settings), limit })
  const keep = retention.keep
  const removed = []
  let removedPnpm = false
  for (const version of versions) {
    if (keep.has(version)) continue
    if (!isManaged(version)) continue // 系统装的 dsh 不归启动器管
    try {
      // 删前读安装记录：pnpm 共享存储版本删掉后，store 里可能多出无引用的孤立内容，需要回收一次。
      const wasPnpm = readInstallRecord(versionDir(version))?.installer === 'pnpm'
      await rm(versionDir(version), { recursive: true, force: true })
      const cache = compileCacheDir(DATA, version)
      if (cache) await rm(cache, { recursive: true, force: true }).catch(() => {})
      await removePluginProfilesForVersion(version, APP_DIR)
      removed.push(version)
      if (wasPnpm) removedPnpm = true
      pushLog(`清理旧版本 ${version}（保留 ${[...keep].join('、')}）`)
    } catch (error) {
      pushLog(`清理 ${version} 失败：${error instanceof Error ? error.message : error}`)
    }
  }
  if (removed.length) {
    config.versions = listedVersions(config)
    await saveConfig(config)
    for (const version of removed) await dropInstancePorts(version)
  }
  // 一次自动清理最多回收一次 store（pnpm prune 会全量扫 store，逐版调用太贵）；
  // 仍被其它版本硬链接引用的内容 nlink>1，pnpm 只清孤立内容，不会伤到已装版本。
  // 回收失败不能影响安装结果，只写日志并留给下次手动回收。
  if (removedPnpm) {
    const prune = await pruneCurrentVersionStore({ pruneStore: options.pruneStore })
    if (!prune.pruned && prune.reason !== 'store-missing') storePrunePending = true
  }
  return removed
}

/** 渐进概览最多等大小统计这么久：缓存命中几毫秒直接给全量，冷扫描超时就先返回结构数据+后台刷新。 */
const VERSION_OVERVIEW_FAST_WAIT_MS = 80

/**
 * GET /api/versions/overview：版本管理页一次拿齐已装列表、占用、引用、保留原因、可清理集合与当前操作。
 * 规则 / 原因全部来自 explainVersionsToKeep；这里只负责把信号、磁盘占用与操作状态拼起来。
 * fast=true 给页面首屏用：缓存命中时直接返回完整大小；冷扫描超过 80ms 先返回列表骨架（sizesPending），
 * 后台扫完再通过 SSE versionsSizes 通知页面重新拉一次，避免页面长时间卡在「正在读取版本信息…」。
 */
async function versionOverview({ fast = false } = {}) {
  const [config, stored] = await Promise.all([loadConfig(), loadSettings(), ensureRetentionEnvironments()])
  const installed = listedVersions(config)
  const managed = installed.filter(isManaged)
  const signals = versionRetentionSignals(stored)
  const managedRetention = explainVersionsToKeep(managed, signals)
  const hasSystem = installed.some((version) => !isManaged(version))
  // 系统全局安装不占受管版本保留名额，但仍可能被启动项 / 环境 / 实例引用；单独按「只看保护、不排名额」再算一份，
  // 否则只装了系统版本的机器上，钉住它的启动项保护会因受管列表为空而漏掉。
  const protection = hasSystem ? explainVersionsToKeep(installed, { ...signals, quota: false }) : null
  const conflict = versionOperationConflict()
  // 占用统计失败不能拖垮整个概览：页面仍要能看列表、原因并做清理。
  // sizeResult 同时带 pnpm 共享存储口径（logical / exclusive / shared 与全局去重合计）。
  let sizeResult = null
  let sizesPending = false
  if (fast) {
    const pending = versionSizes().catch(() => null)
    let timer = null
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ timedOut: true }), VERSION_OVERVIEW_FAST_WAIT_MS)
      timer.unref?.()
    })
    const outcome = await Promise.race([
      pending.then((value) => ({ timedOut: false, value })),
      timeout,
    ])
    clearTimeout(timer)
    if (outcome.timedOut) {
      sizesPending = true
      // 后台扫完发一次通知，页面收到后不带 fast 重新拉 overview（那时已命中持久化缓存）。
      void pending.then((value) => {
        emit('versionsSizes', { ready: true, ok: Boolean(value) })
      })
    } else {
      sizeResult = outcome.value
    }
  } else {
    try { sizeResult = await versionSizes() } catch { sizeResult = null }
  }
  const sizes = sizeResult?.versions || null
  const details = sizeResult?.details || null
  const statNumber = (value) => (Number.isFinite(value) ? value : 0)
  // 本地版本列表的 running / canOptimize / canShare / canUninstall 只看本地实例，远端同名实例不算占用。
  const procs = instanceList().filter(isLocalVersionInstance)
  const hasLegacyNpmVersion = installed.some((version) => isManaged(version) && readInstallRecord(versionDir(version))?.installer !== 'pnpm' && existsSync(binPath(version)))
  const checkPnpmSupportFn = hasLegacyNpmVersion ? (await loadRegistryModule()).checkPnpmInstallSupport : null
  const entries = installed.map((version) => {
    const managedVersion = isManaged(version)
    // 安装器只认版本自己的记录（缺失/坏记录按 npm，与 storage-stats 一致）；系统安装不归启动器管，给空串。
    const installRecord = managedVersion ? readInstallRecord(versionDir(version)) : null
    const installer = managedVersion
      ? (installRecord?.installer === 'pnpm' ? 'pnpm' : 'npm')
      : ''
    const importMethod = managedVersion && installer === 'pnpm' && typeof installRecord?.importMethod === 'string'
      ? installRecord.importMethod.trim().toLowerCase()
      : ''
    const detail = managedVersion ? (details?.[version] || null) : null
    const detailBytes = (key) => (detail && Number.isFinite(detail[key]) ? detail[key] : null)
    const reasons = managedVersion
      ? (managedRetention.reasons.get(version) || [])
      : (protection?.reasons.get(version) || [])
    const usage = ((protection ?? managedRetention).usage.get(version) || []).map((item) => ({ ...item }))
    // keep-quota 只说明自动清理为什么留下它，不该挡住用户明确点「卸载」。
    const blocking = reasons.filter((reason) => reason.code !== 'keep-quota')
    const versionProcs = procs.filter((proc) => proc.version === version)
    const running = versionProcs.some((proc) => proc.status === 'running' || proc.status === 'starting')
    // 共享存储（pnpm）版本的顶层 node_modules 是符号链接，npm dedupe 会破坏 .pnpm 布局与硬链接，直接禁用。
    const canOptimize = managedVersion && installer !== 'pnpm' && existsSync(binPath(version)) && versionProcs.length === 0 && !conflict
    // 老 npm 版本可以重新安装到 pnpm 共享存储（>=0.3.0-rc.1 且内置 pnpm 11 + Node>=22 可用）；
    // pnpmEligible 是静态能力（按钮文案据此切换），canShareOptimize 再扣掉运行中/忙碌。
    const shareSupport = checkPnpmSupportFn && managedVersion && installer !== 'pnpm' && existsSync(binPath(version))
      ? checkPnpmSupportFn(version, { dataDir: DATA })
      : null
    const pnpmEligible = Boolean(shareSupport && shareSupport.ok)
    const canShareOptimize = pnpmEligible && versionProcs.length === 0 && !conflict
    // 清理要求完全不在保留集合里（含 retain 名额），所以只要还有任何一条原因就不行。
    const canCleanup = managedVersion && reasons.length === 0 && !conflict
    const canUninstall = versionProcs.length === 0 && blocking.length === 0 && !conflict
    let sizeBytes = null
    let sizeState = 'fresh'
    if (managedVersion) {
      if (sizesPending) {
        sizeState = 'calculating'
      } else {
        const value = sizes?.[version]
        if (Number.isFinite(value)) sizeBytes = value
        else { sizeBytes = null; sizeState = 'error' }
      }
    }
    return {
      version,
      managed: managedVersion,
      installKind: managedVersion ? 'managed' : 'system',
      installer,
      shared: installer === 'pnpm' && importMethod !== 'copy',
      ...(importMethod ? { importMethod } : {}),
      sizeBytes,
      sizeState,
      sizeLogicalBytes: detailBytes('logicalBytes'),
      sizeExclusiveBytes: detailBytes('exclusiveBytes'),
      sizeSharedBytes: detailBytes('sharedBytes'),
      usage,
      protectReasons: reasons.map((reason) => ({ ...reason })),
      canUninstall,
      canOptimize,
      pnpmEligible,
      canShareOptimize,
      canCleanup,
      running,
    }
  })
  const totalBytes = entries.reduce((sum, item) => sum + (Number.isFinite(item.sizeBytes) ? item.sizeBytes : 0), 0)
  const reclaimable = entries
    .filter((item) => item.canCleanup)
    .map((item) => ({ version: item.version, sizeBytes: item.sizeBytes }))
  let reclaimablePhysical = null
  if (sizeResult) {
    if (!reclaimable.length) {
      reclaimablePhysical = 0
    } else {
      try {
        reclaimablePhysical = await reclaimablePhysicalBytes(reclaimable.map((item) => item.version))
      } catch {
        reclaimablePhysical = null
      }
    }
  }
  const storeOrphanBytes = sizeResult ? statNumber(sizeResult.storeOrphanBytes) : null
  const storeOrphanFiles = sizeResult ? statNumber(sizeResult.storeOrphanFiles) : null
  const diskOrphanPending = sizeResult !== null
    && ((storeOrphanBytes !== null && storeOrphanBytes > STORE_ORPHAN_BYTES_THRESHOLD)
      || (storeOrphanFiles !== null && storeOrphanFiles > STORE_ORPHAN_FILES_THRESHOLD))
  const effectiveStorePrunePending = Boolean(storePrunePending || diskOrphanPending)
  return {
    installed: entries,
    totalBytes,
    // 统计失败时这三个去重口径未知（null），不能用 0 假装「没有占用」；成功但旧字段缺失按 0。
    dedupedTotalBytes: sizeResult ? statNumber(sizeResult.dedupedTotalBytes) : null,
    storeBytes: sizeResult ? statNumber(sizeResult.storeBytes) : null,
    sharedSavedBytes: sizeResult ? statNumber(sizeResult.sharedSavedBytes) : null,
    storeOrphanBytes,
    storeOrphanFiles,
    storePrunePending: effectiveStorePrunePending,
    reclaimable,
    reclaimableBytes: reclaimable.reduce((sum, item) => sum + (Number.isFinite(item.sizeBytes) ? item.sizeBytes : 0), 0),
    reclaimablePhysicalBytes: reclaimablePhysical,
    autoClean: { enabled: autoCleanEnabled(stored), keep: signals.limit },
    versionInstallMethod: safeVersionInstallMethod(stored.versionInstallMethod),
    operation: currentVersionOperation(),
    ...(sizesPending ? { sizesPending: true } : {}),
  }
}

/**
 * POST /api/versions/cleanup：删掉未使用、不在保留集合里的受管旧版本。
 * 前端传来的 versions 只当「想删哪些」的意愿：服务端重新算保留规则，任何一个不在可清理集合里就整单拒绝（不做半截删除）。
 * 不传 versions 时只清当前可安全清理的全部；传空数组则什么都不做。
 */
async function cleanupVersions(requested, options = {}) {
  if (cleanupState) throw versionHttpError(409, '正在清理旧版本，请稍后再试')
  const conflict = versionOperationConflict()
  if (conflict) throw versionHttpError(409, `${conflict}，请稍后再清理旧版本`)
  let wanted = null
  if (requested !== undefined) {
    if (!Array.isArray(requested)) throw versionHttpError(400, '要清理的版本列表必须是版本号数组')
    const seen = new Set()
    for (const item of requested) {
      if (typeof item !== 'string' || !VERSION_RE.test(item)) throw versionHttpError(400, `非法版本号：${String(item)}`)
      seen.add(item)
    }
    wanted = [...seen]
  }
  // 入参校验后、第一次 await 前就先占住清理态：下面读设置 / 统计占用期间不能让安装、优化或另一次清理插进来
  // （install 包装、optimizeVersion、uninstall 都认 cleanupState）。
  cleanupState = { kind: 'cleanup', phase: 'prepare', done: 0, total: 0 }
  const removed = []
  const failed = []
  let removedPnpm = false
  try {
    const [config, settings] = await Promise.all([loadConfig(), loadSettings(), ensureRetentionEnvironments()])
    const installed = listedVersions(config)
    const managed = installed.filter(isManaged)
    const retention = explainVersionsToKeep(managed, versionRetentionSignals(settings))
    const reasonsFor = (version) => retention.reasons.get(version) || []
    let targets
    if (wanted) {
      for (const version of wanted) {
        if (!installed.includes(version)) throw versionHttpError(409, `不能清理 ${version}：未安装或已不存在`)
        if (!isManaged(version)) throw versionHttpError(409, `不能清理 ${version}：这是系统全局安装，不由启动器管理`)
        const labels = reasonsFor(version).map((reason) => reason.label)
        if (labels.length) throw versionHttpError(409, `不能清理 ${version}：${labels.join('；')}`)
      }
      targets = wanted
    } else {
      targets = managed.filter((version) => reasonsFor(version).length === 0)
    }
    // 释放字节数用删除前的占用快照（versionSizes 有指纹缓存，刚在 overview 算过时不再重扫）。
    // 同时记下 storeBytes 基线，后面回收 store 才能量出这次实际释放了多少。
    let sizeResult = null
    try { sizeResult = await versionSizes() } catch { sizeResult = null }
    const sizes = sizeResult?.versions || {}
    const beforeStoreBytes = Number.isFinite(sizeResult?.storeBytes) ? sizeResult.storeBytes : null
    const beforeDedupedBytes = Number.isFinite(sizeResult?.dedupedTotalBytes) ? sizeResult.dedupedTotalBytes : null
    cleanupState = { kind: 'cleanup', phase: 'remove', version: '', done: 0, total: targets.length }
    emit('progress', { ...cleanupState })
    if (targets.length) await emitState()
    for (const version of targets) {
      const bytes = Number.isFinite(sizes?.[version]) ? sizes[version] : 0
      cleanupState = { ...cleanupState, version, done: removed.length + failed.length }
      emit('progress', { ...cleanupState })
      // 删前读安装记录：只有真的删掉了 pnpm 共享存储版本，才需要在循环后回收一次 store。
      const wasPnpm = readInstallRecord(versionDir(version))?.installer === 'pnpm'
      try {
        await rm(versionDir(version), { recursive: true, force: true })
        const cache = compileCacheDir(DATA, version)
        if (cache) await rm(cache, { recursive: true, force: true }).catch(() => {})
        await removePluginProfilesForVersion(version, APP_DIR)
        removed.push({ version, bytes })
        if (wasPnpm) removedPnpm = true
        pushLog(`手动清理旧版本 ${version}（释放 ${bytes} 字节）`)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        failed.push({ version, error: message })
        pushLog(`清理 ${version} 失败：${message}`)
      }
      cleanupState = { ...cleanupState, done: removed.length + failed.length }
      emit('progress', { ...cleanupState })
    }
    if (removed.length) {
      config.versions = listedVersions(config)
      await saveConfig(config)
      for (const { version } of removed) await dropInstancePorts(version)
    }
    let storePruned = false
    let storeFreedBytes = 0
    let storePruneReason = ''
    // 一次清理只回收一次 store；仍被保留版本硬链接引用的内容 nlink>1，pnpm prune 不会动它们。
    // 回收失败 / 跳过不能把已经删掉的版本说成失败：写日志并在结果里说明原因，留给手动回收重试。
    if (removedPnpm) {
      cleanupState = { kind: 'cleanup', phase: 'prune-store', version: '', done: targets.length, total: targets.length }
      emit('progress', { ...cleanupState })
      const prune = await pruneCurrentVersionStore({ pruneStore: options.pruneStore })
      storePruned = prune.pruned
      storePruneReason = prune.reason
      if (!prune.pruned && prune.reason !== 'store-missing') storePrunePending = true
    }
    cleanupState = { kind: 'cleanup', phase: 'refresh', version: '', done: targets.length, total: targets.length }
    emit('progress', { ...cleanupState })
    // 删掉的版本不能还留在 size 缓存里：先作废各自条目，再重算一次（剩余版本命中指纹缓存，很快）。
    for (const { version } of removed) forgetNodeModulesStats(versionDir(version))
    const refreshed = await versionSizes().catch(() => null)
    if (removedPnpm && storePruned) {
      const afterStoreBytes = Number.isFinite(refreshed?.storeBytes) ? refreshed.storeBytes : null
      storeFreedBytes = beforeStoreBytes !== null && afterStoreBytes !== null
        ? Math.max(0, beforeStoreBytes - afterStoreBytes)
        : null
    }
    const afterDedupedBytes = Number.isFinite(refreshed?.dedupedTotalBytes) ? refreshed.dedupedTotalBytes : null
    const freedPhysicalBytes = removed.length === 0
      ? 0
      : (beforeDedupedBytes !== null && afterDedupedBytes !== null
          ? Math.max(0, beforeDedupedBytes - afterDedupedBytes)
          : null)
    return {
      ok: true,
      removed,
      failed,
      freedBytes: removed.reduce((sum, item) => sum + item.bytes, 0),
      freedPhysicalBytes,
      storePruned,
      storeFreedBytes,
      storePruneReason,
    }
  } finally {
    cleanupState = null
    emit('progress', { phase: 'idle' })
    await emitState()
  }
}

/** 手动回收节流间隔：pnpm store prune 会全量扫 store，短时间连点只放行一次。 */
const STORE_PRUNE_MIN_INTERVAL_MS = 2000
let lastStorePruneAt = 0

/**
 * 手动回收当前 DATA 的专用 pnpm store（只收孤立内容，被版本硬链接引用的文件 nlink>1 不受影响）。
 * 场景：用户用 uninstall 删掉了 pnpm 版本，但没有剩余可清理版本触发 cleanup 的 store 回收。
 * 与 cleanupVersions 共用 cleanupState 互斥锁，并复用 versionOperationConflict 挡住安装/优化/插件/启动准备/清理。
 */
async function pruneVersionStore(options = {}) {
  if (cleanupState) throw versionHttpError(409, '正在清理旧版本或回收共享存储，请稍后再试')
  const conflict = versionOperationConflict()
  if (conflict) throw versionHttpError(409, `${conflict}，请稍后再回收共享存储`)
  // 先占锁再 await：量占用和 prune 期间不能让安装 / 清理 / 优化插进来。
  cleanupState = { kind: 'cleanup', phase: 'prune-store', version: '', done: 0, total: 1 }
  try {
    emit('progress', { ...cleanupState })
    await emitState()
    const before = await versionSizes().catch(() => null)
    const beforeStoreBytes = Number.isFinite(before?.storeBytes) ? before.storeBytes : null
    const prune = await pruneCurrentVersionStore({ pruneStore: options.pruneStore })
    cleanupState = { ...cleanupState, phase: 'refresh' }
    emit('progress', { ...cleanupState })
    const refreshed = await versionSizes().catch(() => null)
    const afterStoreBytes = Number.isFinite(refreshed?.storeBytes) ? refreshed.storeBytes : null
    let storeFreedBytes = 0
    if (prune.pruned) {
      storeFreedBytes = beforeStoreBytes !== null && afterStoreBytes !== null ? Math.max(0, beforeStoreBytes - afterStoreBytes) : null
      storePrunePending = false
    } else if (prune.reason !== 'store-missing') {
      storePrunePending = true
    }
    return {
      ok: true,
      storePruned: prune.pruned,
      storeFreedBytes,
      storePruneReason: prune.reason,
      storeBytes: afterStoreBytes,
    }
  } finally {
    cleanupState = null
    emit('progress', { phase: 'idle' })
    await emitState()
  }
}

function safeSpec(spec) {
  const value = typeof spec === 'string' ? spec.trim() : ''
  if (!value || !(SPEC_RE.test(value) || GITHUB_SPEC_RE.test(value) || FILE_SPEC_RE.test(value) || REMOTE_SPEC_RE.test(value))) {
    throw new Error('非法插件源')
  }
  return value
}

/**
 * 页面里输入的插件源：纯本地绝对路径补成 `file:`，其余交给 safeSpec 校验。
 *
 * 用户从资源管理器/访达复制来的路径没有 `file:` 前缀；官方 `dsh plugin add`
 * 也接受裸路径，但统一成 `file:` 后更容易和版本号、Git 地址区分开。反斜杠
 * 换成斜杠：`file:C:\x` 在 pnpm 的 URL 解析里会把盘符吃掉。
 */
function normalizePluginSpec(input) {
  const value = String(input ?? '').trim()
  if (!value) throw new Error('请填写插件包名或地址')
  if (isAbsolute(value)) return safeSpec(`file:${value.replace(/\\/g, '/')}`)
  return safeSpec(value)
}

/** profile 清单里的直接依赖（读不到就当空）。 */
function profileDependencies(profileDir) {
  try {
    const manifest = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8'))
    return manifest?.dependencies && typeof manifest.dependencies === 'object' ? manifest.dependencies : {}
  } catch {
    return {}
  }
}

let configCache = null

async function loadConfig() {
  try {
    const info = await stat(CONFIG, { bigint: true })
    if (
      configCache
      && configCache.file === CONFIG
      && configCache.mtimeNs === info.mtimeNs
      && configCache.ctimeNs === info.ctimeNs
      && configCache.size === info.size
      && configCache.ino === info.ino
    ) {
      return structuredClone(configCache.value)
    }
    const parsed = JSON.parse(await readFile(CONFIG, 'utf8'))
    configCache = {
      file: CONFIG,
      mtimeNs: info.mtimeNs,
      ctimeNs: info.ctimeNs,
      size: info.size,
      ino: info.ino,
      value: parsed,
    }
    return structuredClone(parsed)
  } catch {
    configCache = null
    return { versions: [] }
  }
}

async function saveConfig(config) {
  trayInstalledCache = null
  configCache = null
  invalidateHotCaches()
  await mkdir(DATA, { recursive: true })
  await writeFile(CONFIG, JSON.stringify(config, null, 2))
}

/** 把重要日志追加到 manager.log（进度类噪音行丢弃，超过 5MB 轮转一次）。 */
function persistLog(text) {
  if (NOISY_LOG_RE.test(text) || NOISY_LISTING_RE.test(text)) return
  const line = `[${new Date().toISOString()}] ${text}\n`
  logWriter.append(line)
  // 启动项启动/停止期间的行同时落到它自己的日志里；手动启动（没有启动项）只有全局那份。
  const launchId = launchScope.getStore()?.launchId
  if (launchId && LAUNCH_ID_RE.test(launchId)) launchLogWriter(launchId).append(line)
}

function flushLogEvents() {
  if (logEventTimer !== null) clearTimeout(logEventTimer)
  logEventTimer = null
  if (!pendingLogEvents.length) return
  const lines = pendingLogEvents
  pendingLogEvents = []
  emit('log', { lines })
}

function pushLog(line) {
  const text = redact(String(line).replace(/\s+$/, ''), secretValues)
  if (!text) return
  logs.push(text)
  if (logs.length > 400) logs.splice(0, logs.length - 400)
  persistLog(text)
  // 页面本来就支持 lines；合并 SSE 消息，减少安装/启动日志风暴里的序列化与浏览器回调。
  if (clients.size) {
    pendingLogEvents.push(text)
    if (pendingLogEvents.length >= 100) flushLogEvents()
    else if (logEventTimer === null) {
      logEventTimer = setTimeout(flushLogEvents, 40)
      logEventTimer.unref()
    }
  }
}

function emit(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
  for (const res of clients) {
    if (res.destroyed || res.writableEnded) {
      clients.delete(res)
      continue
    }
    try {
      res.write(payload)
    } catch {
      clients.delete(res)
    }
  }
}

/**
 * 启动器自更新：先把新安装包下载到临时目录（带进度），用户确认后再把它用普通界面打开。
 *
 * 分工是刻意的：下载这段我们能显示进度（安装包自己的下载页在启动器里看不到），
 * 交互这段交给安装程序——它能显示自己在装什么、能在需要替换正在运行的文件时提示关闭，
 * 这些都是我们替它做只会做砸的部分。
 */
// 自更新安装包下载/校验/安装与 macOS 换包逻辑已收拢至 services/self-update.js（见下方 selfUpdateService 装配）。
export { launchWindowsInstaller, MAC_APP_SWAP_SCRIPT, macSignatureAllowsIncremental }

/**
 * 退出前的收尾：停掉跑着的 dsh，再通知开着的页面（浏览器里那些）自己关掉。
 * 托盘退出和 /api/quit 都走这里。
 */
export async function shutdown() {
  // 等 stopAll 把进程确实收掉再走：这几秒的耐心换的是不留下孤儿 dsh（它一脱离，下次启动
  // 就会撞上被占着的插件文件和端口，用户还找不到是谁）。上限覆盖「终止 → 强制终止」两段。
  let timer
  try {
    await Promise.race([
      stopAll(),
      new Promise((resolve) => {
        timer = setTimeout(resolve, STOP_SHUTDOWN_TIMEOUT_MS)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
  await notifyShutdown()
}

/**
 * 退出前通知所有开着的管理页，让它们自己关掉——否则托盘退了，浏览器里还留着
 * 一个连不上后端的死页面。等最后这段推出去再让调用方结束进程。
 */
export function notifyShutdown() {
  return new Promise((resolve) => {
    for (const res of clients) {
      try {
        res.write('event: bye\ndata: {}\n\n')
      } catch { /* 这个页面已经断了 */ }
    }
    setTimeout(() => {
      for (const res of clients) {
        try { res.end() } catch { /* already gone */ }
      }
      clients.clear()
      resolve()
    }, 150)
  })
}

/**
 * 没有活实例时，显式修改/移除环境意味着放弃尚未回连的重启；先撤销，防止 helper 写回已删目录。
 * 已回连的继任者还持有进程，必须像正常实例一样先停止，不能把断线或等待收尾当作空闲。
 */
function revokeIdleInstanceLinks(matches = () => true) {
  for (const [key, link] of instanceLinks) {
    if (instances.has(key) || !matches(link)) continue
    if (link.pending().length) throw new Error('仍有重启中的实例，请先停止这个配置的实例')
    link.revoke()
  }
}

/** 所有实例（含正在起 / 正在停的），按启动先后。 */
function instanceList() {
  return [...instances.values()]
}

/** 说得上「在跑」的实例：起来中或已经跑起来（正在停的不算）。 */
function liveInstanceList() {
  return instanceList().filter((proc) => proc.status === 'running' || proc.status === 'starting')
}

/**
 * 异步读一个进程的常驻内存（RSS，MB）。跨平台各用系统自带的查询，不引原生依赖。
 *
 * 异步执行避免 Windows 的 tasklist.exe 同步阻塞事件循环 400-500ms 拖慢实例启动返回。
 * 只给进程级数字：dsh 的插件都在同一个 Node 进程里，操作系统的 RSS 没有插件维度。
 *
 * @param {number} pid - 进程号。
 * @returns {Promise<number|null>} MB，读不到时 null。
 */
function readProcessRssMB(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || process.env.DSH_SKIP_RSS_PROBE === '1') {
    return Promise.resolve(null)
  }
  return new Promise((resolve) => {
    const cmd = IS_WINDOWS ? 'tasklist' : 'ps'
    const args = IS_WINDOWS ? ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'] : ['-o', 'rss=', '-p', String(pid)]
    try {
      execFile(cmd, args, { encoding: 'utf8', windowsHide: true, timeout: 4000 }, (error, stdout) => {
        if (error) { resolve(null); return }
        const out = String(stdout || '')
        if (IS_WINDOWS) {
          // "DSH.exe","1234","Console","1","123,456 K"
          const match = /^"[^"]*","[^"]*","[^"]*","[^"]*","([\d.,]+) K"/m.exec(out)
          if (!match) { resolve(null); return }
          const kb = Number(match[1].replace(/[.,]/g, ''))
          resolve(Number.isFinite(kb) ? Math.round(kb / 1024) : null)
          return
        }
        const kb = Number(out.trim())
        resolve(Number.isFinite(kb) && kb > 0 ? Math.round(kb / 1024) : null)
      })
    } catch {
      resolve(null)
    }
  })
}

/**
 * 指名某个用户目录里的 Profile 做「整包」操作：该目录里它有实例在跑、
 * 或者有人正在改它，都先拒绝。默认目录走 withIdleProfile；跨目录复制 Profile 时
 * 来源那一份要用它按自己的目录锁（见 createProfile）。
 */
async function withIdleProfileIn(home, profile, operation) {
  const name = safeProfile(profile)
  const key = `${home}\0${name}`
  const busy = profileBusyReason(home, name)
  if (busy) throw new Error(busy)
  revokeIdleInstanceLinks(link => link.profile === name && fileManager.samePath(link.home, home))
  maintainingProfiles.add(key)
  pluginBusy = true
  try {
    const dir = join(home, 'profiles', name)
    // 已被外部删掉的环境只清安装记录，不能为了拿锁又创建一份空目录。
    return await (existsSync(dir) ? withProfileLock(dir, operation) : operation())
  } finally {
    pluginBusy = false
    maintainingProfiles.delete(key)
  }
}

/** 这个 Profile 现在为什么不能整包改（有实例、有人在改）；能改时返回空串。 */
function profileBusyReason(home, name) {
  const key = `${home}\0${name}`
  if (startingProfiles.has(key) || instanceList().some((proc) => proc.profile === name && fileManager.samePath(proc.home, home))) {
    return `配置「${name}」仍有实例在运行或启动，请先停止这个配置的全部实例`
  }
  if (maintainingProfiles.has(key) || pluginBusy || syncRunning) return '正在修改这个配置，等操作结束再试'
  return ''
}

/** 默认目录里的那份：老调用点都走这里，行为不变。 */
async function withIdleProfile(profile, operation) {
  return withIdleProfileIn(homeDir(), profile, operation)
}

/** rm 会连 lock 一起删除；进程内的占用标记补上这段窗口，避免热加载写回已删目录。 */
async function editProfile(profile, operation) {
  const name = safeProfile(profile)
  if (maintainingProfiles.has(profileKey(name))) throw new Error(`配置「${name}」正在修改，稍后再试`)
  return withProfileLock(profileDirOf(name), operation)
}

/** 原生外壳每 1.5 秒轮询一次，版本目录缓存避免为每个启动项重复扫盘。 */
function trayInstalledVersions() {
  const root = join(DATA, 'versions')
  const rootStamp = versionsRootStamp(root)
  if (
    !trayInstalledCache
    || trayInstalledCache.root !== root
    || trayInstalledCache.rootStamp !== rootStamp
    || Date.now() - trayInstalledCache.at >= 15_000
  ) {
    trayInstalledCache = { at: Date.now(), value: scanInstalled(), root, rootStamp }
  }
  return trayInstalledCache.value
}

/** 一个实例对外的那一份（页面、托盘都读这个形状）。 */
function instanceInfo(proc) {
  return {
    version: proc.version,
    profile: proc.profile,
    home: proc.home,
    remoteKey: remoteInstanceKey(proc),
    status: proc.status,
    url: proc.url,
    // 局域网模式：复制给别的设备用的地址（只换主机，token 不变）；代理没起来时给原因
    lanUrl: proc.lanProxy && lanProxyModule ? lanProxyModule.lanUrlOf(proc.url, proc.lanProxy.lanHost) : '',
    lanError: proc.lanError || null,
    startedAt: proc.startedAt,
    startupMs: proc.startupMs ?? null,
    startupPhase: proc.status === 'starting' ? (proc.startupPhase || 'launching') : '',
    ...(proc.disconnected ? { disconnected: true } : {}),
    ...(proc.disconnectReason ? { disconnectReason: proc.disconnectReason } : {}),
    ...(proc.stopError ? { stopError: proc.stopError } : {}),
    diagnosticWarning: publicFailure(proc.diagnosticWarning),
    backend: proc.backend || 'local',
    ...(proc.connectionId ? { connectionId: proc.connectionId } : {}),
    ...(proc.backend === 'wsl' ? {
      distro: proc.distro || '',
      wslHome: proc.wslHome || '',
      wslWorkdir: proc.wslWorkdir || '',
      serviceMode: proc.serviceMode || DEFAULT_WSL_SERVICE_MODE,
      instanceId: proc.instanceId || '',
    } : {}),
    ...(proc.backend === 'ssh' ? {
      remoteHome: proc.remoteHome || '',
      workdir: proc.workdir || '',
      instanceId: proc.instanceId || '',
    } : {}),
  }
}

/**
 * 直接依赖里，精确钉死 @deepseek-ai/* 版本且不等于当前运行时的包——dsh 启动时会拒载它们。
 * 只认精确版本（dsh 的兼容检查就是精确比对）；^ / ~ 这类范围不算不兼容。
 */
export function incompatibleDirectDeps(profileDir, version) {
  let manifest = {}
  try { manifest = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8')) } catch { /* 空 profile */ }
  const exact = (range) => /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(String(range))
  const result = []
  for (const name of Object.keys(manifest?.dependencies ?? {})) {
    let pkg = {}
    try { pkg = JSON.parse(readFileSync(join(profileDir, 'node_modules', name, 'package.json'), 'utf8')) } catch { continue }
    const requirements = { ...(pkg.peerDependencies || {}), ...(pkg.dependencies || {}) }
    const mismatch = Object.entries(requirements).filter(([dep, range]) => dep.startsWith('@deepseek-ai/') && exact(range) && String(range) !== version)
    if (mismatch.length) result.push({ name, requirements: mismatch.map(([dep, range]) => `${dep}@${range}`) })
  }
  return result
}

/** 方案只引用本管理进程持有的诊断；新启动期间旧失败也不能充当当前证据。 */
function diagnosticForAttempt(attemptId) {
  if (typeof attemptId !== 'string' || !/^[a-f0-9]{32}$/.test(attemptId)) {
    return null
  }
  const all = instanceList()
  const running = all.find(proc => proc.diagnosticContext?.attemptId === attemptId)
  if (running && running.status !== 'running') {
    return null
  }
  const diagnostic = running?.diagnosticWarning
    || (lastFailure?.binding?.attemptId === attemptId ? lastFailure : null)
    || [...lastFailureByKey.values()].find((item) => item?.binding?.attemptId === attemptId)
    || null
  if (!diagnostic || startingProfiles.has(`${diagnostic.home}\0${diagnostic.profile}`)) {
    return null
  }
  const replacement = all.find(proc => proc.home === diagnostic.home && proc.profile === diagnostic.profile && proc.version === diagnostic.version)
  if (replacement && replacement.diagnosticContext?.attemptId !== attemptId) {
    return null
  }
  const currentPaths = launchScope.run({ home: diagnostic.home }, () => ({
    entry: bootEntry(diagnostic.version, diagnostic.profile),
    harnessEntry: binPath(diagnostic.version),
  }))
  if (currentPaths.entry !== diagnostic.binding.entry || currentPaths.harnessEntry !== diagnostic.binding.harnessEntry) {
    return null
  }
  if (running) {
    // 输出批次尚未推送时也必须用最新证据，不能让100ms缓存保鲜旧方案。
    const report = running.diagnosis.report()
    return { ...diagnostic, diagnosis: report, binding: bindDiagnosis(running.diagnosticContext, report) }
  }
  return diagnostic
}

const EMPTY_REPAIR_BUSY = new Set()
let diagnosticRepairsInstance = null
async function ensureDiagnosticRepairs() {
  if (diagnosticRepairsInstance) return diagnosticRepairsInstance
  const { DiagnosticRepairs: RepairsClass } = await loadDiagnosisModules()
  if (!diagnosticRepairsInstance) {
    diagnosticRepairsInstance = new RepairsClass(diagnosticRepairs.options)
  }
  return diagnosticRepairsInstance
}
const REPAIR_OBSERVATION_MS = 2000
const diagnosticRepairOptions = Object.freeze({
  dataDir: () => DATA,
  lookup: diagnosticForAttempt,
  assertAvailable(target) {
    if (binPath(target.version) !== target.harnessEntry) {
      throw new Error('目标运行时位置已变化，请重新诊断。')
    }
    const key = `${target.home}\0${target.profile}`
    if (startingProfiles.has(key) || maintainingProfiles.has(key) || pluginBusy || syncRunning || optimizingVersion) {
      throw new Error('目标正在启动或修改，稍后重新预览。')
    }
    if (instanceList().some(proc => proc.home === target.home && proc.profile === target.profile && (proc.version !== target.version || proc.status === 'stopping'))) {
      throw new Error('同一配置有其他实例使用，禁止修复共享目录。')
    }
  },
  async exclusive(target, operation) {
    // 来源探针是异步的，取得独占前再同步核对一次，关闭普通启动插入的窗口。
    diagnosticRepairs.options.assertAvailable(target)
    const key = `${target.home}\0${target.profile}`
    if (maintainingProfiles.has(key)) {
      throw new Error('目标已有修改操作。')
    }
    revokeIdleInstanceLinks(link => link.home === target.home && link.profile === target.profile)
    maintainingProfiles.add(key)
    try {
      return await launchScope.run({ home: target.home, confirmedRepair: true }, operation)
    } finally {
      maintainingProfiles.delete(key)
      await emitState()
    }
  },
  async stop(target) {
    const owned = instanceList().filter(proc => proc.home === target.home && proc.profile === target.profile && proc.version === target.version)
    await stop(target.version, target.profile, target.home)
    for (const proc of owned) {
      try {
        process.kill(proc.child.pid, 0)
      } catch (error) {
        if (error.code === 'ESRCH') {
          continue
        }
      }
      throw new Error('目标进程尚未确认退出，未修改文件。')
    }
  },
  async verify(target) {
    let ready = false
    let message = ''
    let started
    try {
      await startNow(target.version, target.profile, proc => {
        started = proc
      })
      ready = true
      await new Promise(resolveWait => setTimeout(resolveWait, REPAIR_OBSERVATION_MS))
    } catch (error) {
      message = error.message || String(error)
    }
    // 复验只读本次真正拉起的进程，不能借同一目标的旧失败或并发实例补齐结果。
    const context = started?.diagnosticContext
    if (!context?.attemptId || context.home !== target.home || context.profile !== target.profile || context.version !== target.version) {
      throw new Error(message || '未取得本次启动的诊断证据，复验未完成。')
    }
    const report = started.diagnosis?.report()
    if (!report) {
      throw new Error(message || '未取得本次启动的诊断证据，复验未完成。')
    }
    const alive = Boolean(instanceList().includes(started) && started.status === 'running' && started.child.exitCode === null)
    const summarize = typeof verificationSummary === 'function' ? verificationSummary : (await loadDiagnosisModules()).verificationSummary
    return { ...summarize(ready, alive, report), message, observationMs: REPAIR_OBSERVATION_MS, limitation: '仅复验启动和初始插件诊断；未验证登录、工作区或模型业务。' }
  },
  async installationExclusive(target, operation) {
    const require = createRequire(realAnchorPath(target.harnessEntry))
    const { withFileLock } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-atomic-write')))
    return withFileLock(join(target.home, 'profiles', target.profile, 'package.json'), operation)
  },
  async uninstall(target, name) {
    if (homeDir() !== target.home || binPath(target.version) !== target.harnessEntry) {
      throw new Error('卸载目标与当前独占范围不一致。')
    }
    await runPluginCommand(target.version, ['remove', name], `dsh plugin remove ${name}`, { profile: target.profile, lockedDiagnosticTarget: target })
  },
})
const diagnosticRepairs = typeof DiagnosticRepairs === 'function'
  ? new DiagnosticRepairs(diagnosticRepairOptions)
  : {
    options: diagnosticRepairOptions,
    get busy() { return diagnosticRepairsInstance ? diagnosticRepairsInstance.busy : EMPTY_REPAIR_BUSY },
    history() { return diagnosticRepairsInstance ? diagnosticRepairsInstance.history() : [] },
    async preview(...args) { return (await ensureDiagnosticRepairs()).preview(...args) },
    async execute(...args) { return (await ensureDiagnosticRepairs()).execute(...args) },
    async rollback(...args) { return (await ensureDiagnosticRepairs()).rollback(...args) },
  }

/**
 * 兼容旧接口只认一个地址的地方：最近起来的那个在跑的实例；
 * 一个都没在跑就退回最近的那个。
 */
function primaryInstance() {
  const live = liveInstanceList()
  return live[live.length - 1] || instanceList().at(-1) || null
}

let snapshotCache = null
let snapshotCacheJson = null
let snapshotInFlight = null
let settingsResponseCache = null
let builtinDshxSkillAvailableCache = null

function invalidateHotCaches() {
  snapshotCache = null
  snapshotCacheJson = null
  settingsResponseCache = null
  onboardingSkillCache = { key: '', at: 0, value: false }
}

function isBuiltinDshxSkillAvailable() {
  if (builtinDshxSkillAvailableCache === null) {
    builtinDshxSkillAvailableCache = Boolean(resolveBuiltinSkillDirFast('dshx-cli', ROOT))
  }
  return builtinDshxSkillAvailableCache
}

async function snapshot() {
  return launchScope.run(null, snapshotDefault)
}

const SETTINGS_DISK_FILE = join(APP_DIR, 'settings.json')
function fileBigintStamp(path) {
  const info = statSync(path, { bigint: true, throwIfNoEntry: false })
  return info ? `${info.mtimeNs}:${info.ctimeNs}:${info.size}:${info.ino}` : '-'
}
function hotCacheDiskStamp() {
  return `${fileBigintStamp(SETTINGS_DISK_FILE)}|${fileBigintStamp(CONFIG)}`
}

async function snapshotCached() {
  const now = Date.now()
  const stamp = hotCacheDiskStamp()
  if (snapshotCache && snapshotCache.stamp === stamp && now - snapshotCache.at < 350) {
    return snapshotCache
  }
  if (snapshotInFlight && snapshotInFlight.stamp === stamp) return snapshotInFlight.promise
  const pending = launchScope.run(null, snapshotDefault)
    .then((data) => {
      const json = Buffer.from(JSON.stringify(data), 'utf8')
      const entry = { at: Date.now(), stamp, data, json, br: null, gzip: null }
      snapshotCache = entry
      snapshotCacheJson = json
      return entry
    })
    .finally(() => {
      if (snapshotInFlight?.promise === pending) snapshotInFlight = null
    })
  snapshotInFlight = { stamp, promise: pending }
  return pending
}

async function snapshotDefault() {
  const [config, stored, userDshHome] = await Promise.all([
    loadConfig(),
    loadSettings(),
    currentUserDshHomeAsync({
      nonBlocking: true,
      onResolved: (val) => {
        if (val) {
          invalidateHotCaches()
          void emitState().catch(() => {})
        }
      },
    }),
  ])
  const installed = listedVersions(config)
  const all = instanceList()
  const presets = safeLaunchPresets(stored.launchPresets)
  const profiles = listProfiles()
  // WSL 发行版列表要 spawn 一次 wsl.exe（本机实测 ~100ms），而快照是每次状态推送都做的：
  // 放在这里等于让不用 WSL 的人也一直付出探测成本。快照只带设置里的默认值和
  // 「本机有没有 wsl.exe」这种本地常量，发行版列表由设置页/启动项编辑器打开时
  // 按需 GET /api/wsl 拉。
  const wslSnapshot = { ...safeWslSettings(stored.wsl), available: wslAvailable() }
  // 启动项编辑器只提供「起网页」的 profile；sdk/headless/acp 这类 stdio 应用拉不起来
  const webProfiles = profiles.filter((name) => profileBootsWebIn(defaultHome(), name))
  const onboardingDismissed = stored.onboarding?.dshxSkillDismissed === true
  // 三处技能目录均不存在时跳过加载 38 KB skills.js + plugins.js + zipfile.js 依赖树；
  // 即使已关闭引导，若任一目录存在仍准确探测 installed，确保用户关闭后再手动安装时状态真实反映。
  let onboardingDshxSkillInstalled = false
  {
    const h = homeDir()
    const agentsHome = String(process.env.DSH_AGENTS_HOME || '').trim() || join(homedir(), '.agents')
    const candidateDirs = [
      join(h, 'profiles', PROFILE_NAME, 'skills'),
      join(h, 'skills'),
      join(agentsHome, 'skills'),
    ]
    const existingDirs = candidateDirs.filter((dir) => {
      try { return Boolean(statSync(dir, { throwIfNoEntry: false })?.isDirectory()) } catch { return false }
    })
    if (existingDirs.length) {
      const onboardingSkillStamp = existingDirs.map((dir) => {
        try {
          const info = statSync(dir, { throwIfNoEntry: false })
          return info && info.isDirectory() ? `${dir}:${info.mtimeMs}:${info.ctimeMs}` : `${dir}:-`
        } catch { return `${dir}:-` }
      }).join('|')
      if (onboardingSkillCache.key === onboardingSkillStamp && Date.now() - onboardingSkillCache.at < 2000) {
        onboardingDshxSkillInstalled = onboardingSkillCache.value
      } else {
        const { skillRoots, hasSkillNamed } = await loadSkillsModule()
        onboardingDshxSkillInstalled = hasSkillNamed(skillRoots(h, PROFILE_NAME, { create: false }), 'dshx-cli')
        onboardingSkillCache = { key: onboardingSkillStamp, at: Date.now(), value: onboardingDshxSkillInstalled }
      }
    }
  }
  return {
    installing,
    installed,
    // 当前 profile（启动下拉的默认值）+ 可选的 profile 列表（模板名 + 磁盘上已有的）
    profile: PROFILE_NAME,
    dshHome: defaultHome(),
    dshHomes: safeDshHomes(stored.dshHomes),
    dshHomeNames: safeDshHomeNames(stored.dshHomeNames),
    userDshHome,
    profiles,
    webProfiles,
    profilesByHome: { [defaultHome()]: profiles },
    webProfilesByHome: { [defaultHome()]: webProfiles },
    onboarding: {
      dshxSkill: {
        skillId: 'dshx-cli',
        profile: PROFILE_NAME,
        installed: onboardingDshxSkillInstalled,
        dismissed: onboardingDismissed,
        available: isBuiltinDshxSkillAvailable(),
      },
    },
    // 手工钉死端口的实例（键 `版本@profile` → 端口）：控制页那个端口输入框回显它
    instancePorts: INSTANCE_PORTS,
    wslPorts: WSL_PORTS,
    sshPorts: SSH_PORTS,
    wsl: wslSnapshot,
    launchPresets: presets,
    connections: publicConnections(),
    connectionTests: Object.fromEntries(CONNECTION_TESTS),
    connectionRuntime: publicConnectionRuntime(),
    connectionPrepares: [...CONNECTION_PREPARES.values()].map(publicPrepare),
    // 每种版本类型的实际类型、已装版本、最新版：页面的自动选版本和提醒都读它，不在页面上重新分类
    channelPlans: channelPlans(installed),
    instances: all.map(instanceInfo),
    versions: installed.map((version) => {
      // 同一个版本的实例可能不止一个（多开下只会有一个，聚合起来更稳）：跑着的优先，
      // 地址给第一个跑起来的那个
      const procs = all.filter((proc) => proc.version === version)
      const live = procs.find((proc) => proc.status === 'running' || proc.status === 'starting')
      const chosen = live || procs[0]
      return {
        version,
        managed: isManaged(version),
        status: chosen ? chosen.status : 'stopped',
        url: chosen?.url ?? null,
      }
    }),
    // 只认一个地址的老地方（托盘、外壳窗口）读 running：多开时它是最近起来的那个在跑的实例
    running: (() => {
      const proc = primaryInstance()
      return proc ? { version: proc.version, status: proc.status, url: proc.url } : null
    })(),
    autoFix: autoFixForHome(),
    // 外观设置：设置页可能开在**另一个标签页**里，改完只有那一页自己换了主题，
    // 管这个窗口的那一页（标签条、卡片、水面背景）要等整页刷新才跟上。
    // 把这一组放进状态里，页面收到推送就能自己跟，不用刷新。
    appearance: {
      theme: THEME,
      themePreset: THEME_PRESET,
      fontPreset: FONT_PRESET,
      fontScale: FONT_SCALE,
      panelTransparency: PANEL_TRANSPARENCY,
      reduceMotion: REDUCE_MOTION,
      hideBackground: HIDE_BACKGROUND,
      hideBigFish: HIDE_BIG_FISH,
      mascotStyle: MASCOT_STYLE,
    },
    health: lastHealth,
    failure: publicFailure(lastFailure),
    cancelled: publicCancellation(lastCancellation),
    cancellations: [...lastCancellationByKey.values()].reverse().map(publicCancellation).filter(Boolean),
    failures: [...lastFailureByKey.values()].reverse().map((item) => publicFailure(item)).filter(Boolean),
    failuresByKey: Object.fromEntries(
      [...lastFailureByKey.entries()]
        .map(([k, item]) => [k, publicFailure(item)])
        .filter(([, item]) => Boolean(item)),
    ),
    // 安全启动移走配置层之后，首页提示行也要能给出还原入口（#88）
    recovery: await recoveryPayload(),
    diagnosticRepairs: diagnosticRepairsInstance
      ? publicFailure({ message: '', diagnosis: diagnosticRepairsInstance.history().map(record => ({ ...record, recorded: recordedChanges(record) })) }).diagnosis
      : [],
    dataDir: DATA,
    progress: installProgress,
    pluginProgress: pluginProgress ? { ...pluginProgress, name: pluginProgressName, profile: pluginProgressProfile } : null,
    sync: syncState,
    syncRunning,
  }
}

async function applyDataDir(dir) {
  // 先确认真的能写（含已存在但只读的目录），失败就带着人话抛出，DATA 保持不变
  await ensureWritableDir(dir)
  DATA = dir
  CONFIG = join(DATA, 'config.json')
  trayInstalledCache = null
  configCache = null
  invalidateHotCaches()
  pushLog(`版本目录 ${DATA}`)
}

/** 设置页等 wsl.exe 列发行版最多等多久；正常机器 ~100ms 就回来了。 */
const WSL_SETTINGS_WAIT_MS = 1500
const SETTINGS_RESPONSE_CACHE_TTL_MS = 1500

async function publicSettings({ boot = false, bypassCache = false } = {}) {
  const stored = await loadSettings()
  // 别的实例（安装版 / 另一个窗口）可能刚改了 settings.json：读设置时把运行时语言对齐，
  // 否则会出现「下拉写 English、界面还是中文」这种 LANG 与文件不一致的状态。
  LANG = resolveLang(stored.lang)
  const cacheKey = `${boot ? 'b' : 'f'}|${DATA}|${PORT}|${OPEN_MODE}|${LANG}|${SYSTEM_PATH}|${PROFILE_NAME}|${homeDir()}|${hotCacheDiskStamp()}`
  if (!bypassCache && settingsResponseCache && settingsResponseCache.key === cacheKey && Date.now() - settingsResponseCache.at < SETTINGS_RESPONSE_CACHE_TTL_MS) {
    return settingsResponseCache.value
  }
  // 首页首屏启动传 ?boot=1 时跳过阻塞性的 reg.exe / wsl.exe 探测，后台静默预热缓存；
  // 正常打开设置页或直接调用 GET /api/settings 仍并行执行全部三项系统探测。
  const [wslProbe, autoStart, userDshHome] = boot
    ? [
      wslAvailable()
        ? { available: true, pending: true, distros: [] }
        : { available: false, distros: [], error: '当前不是 Windows，或找不到 wsl.exe' },
      stored.autoStart === true,
      await currentUserDshHomeAsync({
        nonBlocking: true,
        onResolved: (val) => {
          if (val) invalidateHotCaches()
        },
      }).catch(() => ''),
    ]
    : await Promise.all([
      wslAvailable()
        ? listWslDistros({ waitMs: WSL_SETTINGS_WAIT_MS })
        : Promise.resolve({ available: false, distros: [], error: '当前不是 Windows，或找不到 wsl.exe' }),
      fileManager.autoStartEnabled(),
      currentUserDshHomeAsync({ refresh: true }),
    ])
  let dshHomeValue = ''
  try { dshHomeValue = safeDshHome(stored.dshHome) } catch { /* 失效目录不阻断读取设置 */ }
  const payload = {
    dataDir: DATA,
    dshHome: homeDir(),
    dshHomes: safeDshHomes(stored.dshHomes),
    dshHomeNames: safeDshHomeNames(stored.dshHomeNames),
    userDshHome,
    // 设置里填的原文（空 = 用默认位置）+ 默认位置，页面据此回显与提示
    dshHomeValue,
    dshHomeDefault: defaultDshHome(),
    // port 是配置值（重启后生效），listenPort 是当前真正在监听的端口
    port: stored.port ?? DEFAULT_PORT,
    listenPort: PORT,
    portDefault: DEFAULT_PORT,
    autoStart,
    multiDeviceSync: stored.multiDeviceSync === true,
    pluginMarketSources: safePluginMarketSources(stored.pluginMarketSources),
    appMarketUrl: safeAppMarketUrl(stored.appMarketUrl, { strict: false }),
    autoDisablePlugins: stored.autoDisablePlugins !== false,
    autoCleanVersions: autoCleanEnabled(stored),
    keepVersions: safeKeepVersions(stored.keepVersions),
    versionInstallMethod: safeVersionInstallMethod(stored.versionInstallMethod),
    downloadSource: safeDownloadSource(stored.downloadSource),
    downloadSources: [
      { id: 'mirror', label: '镜像源' },
      { id: 'official', label: '官方源' },
    ],
    openMode: safeOpenMode(stored.openMode),
    // 选了独立桌面窗口但当前没有原生外壳（源码运行）时，页面要如实说明会落到标签页
    openModeWindow: openRoute(OPEN_MODE, shellWindowHost()) === 'window',
    openModeInternal: internalTabsHost(),
    instanceWindows: shellWindowHost() && typeof host.presentInstance === 'function',
    openModes: [
      { id: 'tab', label: '浏览器标签页' },
      { id: 'app', label: '浏览器独立窗口' },
      { id: 'window', label: '独立桌面窗口' },
      { id: 'internal', label: 'DSH-X 内部标签页' },
    ],
    systemPath: SYSTEM_PATH,
    systemBinDir: systemBinDir(),
    systemPathMode: IS_WINDOWS ? 'automatic' : 'manual',
    systemPathCommand: manualPathCommand(systemBinDir()),
    // 跑 dsh 用哪个 node：设置值 + 现在生效的 + 系统里找到的那个（页面据此画提示行）
    nodeRuntime: safeNodeRuntime(stored.nodeRuntime),
    systemNodePath: safeSystemNodePath(stored.systemNodePath),
    nodeRuntimeInfo: nodeRuntimeView(stored),
    updateSource: updateSourceForDownload(stored.downloadSource),
    updateSources: [
      { id: 'mirror', label: '国内加速（先走镜像，连不上再直连）' },
      { id: 'direct', label: '只直连（不用镜像）' },
    ],
    // 网络代理：模式 + 手动地址 + 「现在实际在用哪个」（探测结果，页面拿它显示提示行）。
    // 探测不到时 proxyInUse.url 是空的，note/detail 说明原因（socks-only 之类，页面自己翻译）。
    proxyMode: safeProxyMode(stored.proxyMode),
    proxyUrl: stored.proxyUrl || '',
    proxyModes: [
      { id: 'system', label: '跟随系统' },
      { id: 'manual', label: '手动填写' },
      { id: 'off', label: '不走代理' },
    ],
    proxyInUse: resolveProxy(stored),
    profile: PROFILE_NAME,
    profiles: listProfiles(),
    launchPresets: safeLaunchPresets(stored.launchPresets),
    // pending 且没有上一次的结果时不带 distros / error：页面按字段合并 state.wsl，
    // 带个空列表过去会把它已经拿到的发行版清掉。
    wsl: {
      ...safeWslSettings(stored.wsl),
      available: wslProbe.available,
      ...(wslProbe.pending && !wslProbe.distros.length ? { pending: true } : { distros: wslProbe.distros, error: wslProbe.error }),
    },
    wslPorts: WSL_PORTS,
    // 回显用户填的原文（带引号），不能回显 parse 后的数组，否则含空格的值再存一次就被拆开了
    args: stored.args ?? '',
    lang: LANG,
    // 设置页下拉回显用户的偏好：system（跟随系统，默认）/ zh / en；旧设置的空值也当 system
    langPref: safeLangPref(stored.lang),
    theme: THEME,
    themePreset: THEME_PRESET,
    fontPreset: FONT_PRESET,
    fontScale: FONT_SCALE,
    // 上次新建启动项选的隔离档，页面打开「添加启动项」时默认停在它上面
    launchIsolation: safeLaunchIsolation(stored.launchIsolation),
    panelTransparency: PANEL_TRANSPARENCY,
    reduceMotion: REDUCE_MOTION,
    hideBackground: HIDE_BACKGROUND,
    hideBigFish: HIDE_BIG_FISH,
    mascotStyle: MASCOT_STYLE,
    // 桌面端系统开关的当前值。外壳直接读 settings.json（见 shell/prefs.mjs），这里只是给页面回显；
    // shellPrefs 表明当前外壳懂这组设置（旧外壳不认，页面据此提示更新）。
    hardwareAcceleration: stored.hardwareAcceleration !== false,
    autoUpdate: stored.autoUpdate === true,
    taskNotifications: stored.taskNotifications !== false,
    notificationSound: stored.notificationSound !== false,
    closeToTray: stored.closeToTray !== false,
    keepAwake: stored.keepAwake === true,
    // 内置浏览器（右侧栏浏览器）：开关与证书策略。browserHost 表明当前外壳能否清理浏览数据
    // （只有 Electron 外壳拿得到 guest 分区；浏览器里打开管理页 / 旧外壳没有这层能力）。
    browserIgnoreCertificate: stored.browserIgnoreCertificate === true,
    tabDiscardMinutes: safeIdleMinutes(stored.tabDiscardMinutes, DEFAULTS.tabDiscardMinutes, '后台标签卸载超时'),
    windowDiscardMinutes: safeIdleMinutes(stored.windowDiscardMinutes, DEFAULTS.windowDiscardMinutes, '隐藏独立窗口释放超时'),
    mainWindowIdleMinutes: safeIdleMinutes(stored.mainWindowIdleMinutes, DEFAULTS.mainWindowIdleMinutes, '托盘空闲释放主窗口超时'),
    guestIdleMinutes: safeIdleMinutes(stored.guestIdleMinutes, DEFAULTS.guestIdleMinutes, '侧栏浏览器空闲释放超时'),
    maxOldSpaceSize: safeMaxOldSpaceSize(stored.maxOldSpaceSize, DEFAULTS.maxOldSpaceSize),
    // 能力检测统一走 capabilities.js：web 模式下这些都是 false，页面据此禁用整组开关
    browserHost: capabilities().browser,
    shellPrefs: capabilities().shellPrefs,
    desktopShell: capabilities().windowHost,
    webBind: WEB_BIND,
  }
  if (!bypassCache) {
    settingsResponseCache = { key: cacheKey, at: Date.now(), value: payload }
  }
  return payload
}

/**
 * 给一个实例（版本 × profile）钉死端口，或取消钉（端口填空 / 0）。
 *
 * 只校验「能不能钉」：端口本身合法、没和管理页撞、没和别的组合撞、这份 profile 真的
 * 会起 web（不起 web 的 profile 没有 HTTP 服务，端口对它没有意义——传给它反而会被
 * 它自己的 CLI 打回 unknown option）。端口此刻有没有被别的程序占着不作拦截：那可能是
 * 用户马上要关掉的东西，只是把结论以 busy 回给页面（页面上只说问题）。
 */
async function setInstancePort(version, profile, port) {
  return withLaunchPresetWrite(() => setInstancePortNow(version, profile, port))
}

async function setInstancePortNow(version, profile, port) {
  const ver = safeVersion(version)
  const prof = safeProfile(profile)
  const key = `${ver}@${prof}`
  const home = homeDir()
  const kind = launchKind()
  const extra = home !== defaultHome()
  // WSL 的钉子按完整的 wsl:// 目录键存（同一个发行版里两个 DSH_HOME 各钉各的）；
  // 老设置里按发行版名存的那份只当兜底读，这次写到哪个组合就把那个组合从老表里挪出来。
  const distro = kind === 'wsl' ? launchDistro() : ''
  const legacy = kind === 'wsl' ? { ...(WSL_PORTS[distro] || {}) } : {}
  const sshId = kind === 'ssh' ? (launchConnection()?.id || safeConnectionId(launchScope.getStore()?.connectionId)) : ''
  if (kind === 'ssh' && !sshId) throw new Error('SSH 连接已不存在，请重新选择')
  const map = kind === 'wsl' ? { ...(WSL_PORTS[home] || {}) }
    : kind === 'ssh' ? { ...(SSH_PORTS[sshId] || {}) }
      : { ...(extra ? ENVIRONMENT_PORTS[home] : INSTANCE_PORTS) }
  const pinOf = (other) => map[other] || legacy[other] || 0
  const savePorts = async (next, migrated = []) => {
    if (kind === 'wsl') {
      const ports = { ...WSL_PORTS, [home]: next }
      const rest = migrated.reduce((left, other) => mapWithout(left, other), legacy)
      if (distro && WSL_PORTS[distro]) {
        if (Object.keys(rest).length) ports[distro] = rest
        else delete ports[distro]
      }
      if (!Object.keys(next).length) delete ports[home]
      const saved = await saveSettings({ wslPorts: ports })
      WSL_PORTS = safeWslPorts(saved.wslPorts)
      return
    }
    if (kind === 'ssh') {
      // 以前 SSH 也走 WSL 那支、写进 wslPorts[''] 又被校验丢掉，等于没存；pinnedPort 读的是 sshPorts。
      const saved = await saveSettings({ sshPorts: { ...SSH_PORTS, [sshId]: next } })
      SSH_PORTS = safeSshPorts(saved.sshPorts)
      return
    }
    const saved = await saveSettings(extra
      ? { environmentPorts: { ...ENVIRONMENT_PORTS, [home]: next } }
      : { instancePorts: next })
    INSTANCE_PORTS = safeInstancePorts(saved.instancePorts)
    ENVIRONMENT_PORTS = liveEnvironmentPorts(saved)
  }
  const text = String(port ?? '').trim()
  if (!text || Number(text) === 0) {
    await savePorts(mapWithout(map, key), [key])
    pushLog(`取消固定端口：${key}`)
    await emitState()
    return { key, port: 0, busy: false }
  }
  const value = safePort(text)
  if (kind === 'local' && !bootsWebApp(prof)) throw new Error(`配置 ${prof} 不起 web 应用，端口对它没用`)
  let configured = 0
  try { configured = safePort(loadSettingsSync().port) } catch { configured = DEFAULT_PORT }
  if (value === PORT || value === configured) {
    throw new Error(`端口 ${value} 是管理页自己在用的，换一个`)
  }
  // 每条钉子带上它所在的目录键：本机 / 环境是目录，WSL 是 wsl:// 键（老表是发行版名），SSH 是连接。
  // 当前作用域的键必须和 home 用同一种写法，否则「同一个组合再钉一次」会被当成别人钉的。
  const legacyTag = (name) => `wsl-distro:${name}`
  const sshTag = (id) => `ssh-connection:${id}`
  const ownTag = kind === 'ssh' ? sshTag(sshId) : home
  const allPorts = [
    ...Object.entries(INSTANCE_PORTS).map(([other, otherPort]) => [defaultHome(), other, otherPort]),
    ...Object.entries(ENVIRONMENT_PORTS).flatMap(([dir, ports]) => Object.entries(ports).map(([other, otherPort]) => [dir, other, otherPort])),
    ...Object.entries(WSL_PORTS).flatMap(([name, ports]) => Object.entries(ports)
      .map(([other, otherPort]) => [name.startsWith('wsl://') ? name : legacyTag(name), other, otherPort])),
    // SSH 的端口在远端主机上，跟本机 / WSL 的回环互不相干：只和同一个连接里的钉子比。
    ...(kind === 'ssh' ? Object.entries(map).map(([other, otherPort]) => [ownTag, other, otherPort]) : []),
  ]
  // 启动项换了 DSH 版本后，它上次启动用的旧版本（usedVersion / prevVersion）还钉着这个端口：
  // 那是同一个启动项留下的，跟着版本挪过来，而不是拦住启动。别的组合钉着的端口照旧拒绝。
  const launch = safeLaunchPresets(loadSettingsSync().launchPresets).find((item) => item.id === launchScope.getStore()?.launchId)
  const moved = launch?.profile === prof
    ? [launch.usedVersion, launch.prevVersion].filter(Boolean).map((used) => `${used}@${prof}`)
      .filter((other) => other !== key && pinOf(other) === value)
    : []
  // 老表里同一个组合的钉子算自己的：这次就是把它挪到目录键下。
  const ours = (dir) => dir === ownTag || (kind === 'wsl' && distro && dir === legacyTag(distro))
  const taken = allPorts.find(([dir, other, otherPort]) => otherPort === value && !(ours(dir) && (other === key || moved.includes(other))))
  if (taken) throw new Error(`端口 ${value} 已经钉给 ${taken[1]}（${describePortScope(taken[0])}）了，换一个`)
  for (const other of moved) delete map[other]
  map[key] = value
  await savePorts(map, [key, ...moved])
  pushLog(`固定端口：${key} → ${value}（下次启动生效）${moved.length ? `，从 ${moved.join('、')} 挪过来` : ''}`)
  await emitState()
  const live = instanceOnPort(value)
  return { key, port: value, busy: kind !== 'ssh' && !live && !(await portAvailable(value)) }
}

/** 报错里的目录键说人话：wsl:// 键是 URL 编码过的，原样贴出来用户认不出是哪个目录。 */
function describePortScope(tag) {
  const wsl = parseWslHomeKey(tag)
  if (wsl) return `WSL ${wsl.distro} · ${wsl.home}`
  if (tag.startsWith('wsl-distro:')) return `WSL ${tag.slice('wsl-distro:'.length)}`
  if (tag.startsWith('ssh-connection:')) {
    const id = tag.slice('ssh-connection:'.length)
    return `SSH ${CONNECTIONS.find((item) => item.id === id)?.name || id}`
  }
  return tag
}

/**
 * 每种版本类型（键是启动项选的类型）的「计划」：实际生效的类型（选的类型一个已知版本都没有时
 * 退到更不稳定的一档，见 version.js 的 effectiveChannel）、它收的已装版本（从高到低）、
 * 它收的最新已发布版本。自动选版本、卡片的「新版本」、启动时的更新提示都只读这一份，
 * 三处口径不会各算各的。远端只读缓存、不联网：还没拉过就只按已装版本算，latest 为空。
 */
function channelPlans(installed) {
  const published = remoteCache.data?.versions || []
  const known = [...installed, ...published]
  return Object.fromEntries(VERSION_CHANNELS.map((selected) => {
    const channel = effectiveChannel(selected, known)
    return [selected, {
      channel,
      installed: installed.filter((version) => versionInChannel(channel, version))
        .sort((a, b) => cmpVer(parseVer(b), parseVer(a))),
      latest: remoteCache.data ? latestRemoteFor(remoteCache.data, (version) => versionInChannel(channel, version)) : '',
    }]
  }))
}

/** 启动项只是已有实例参数的命名入口；固定端口继续走同一套校验和设置。 */
/**
 * 启动项「auto」实际会解析到的版本：只在启动项的版本类型（按 channelPlans 退档后的）里挑——
 * 同 profile/目录下在跑的优先（多个取最高），否则已装的最高版本；两者都没有就返回空串
 * （首次启动才下载，跟明写版本比不出重复）。类型以外的版本哪怕更高、正在跑也不用。
 * 客户端 recommendedVersion 的服务端镜像——查重必须用解析后的版本。
 */
function resolvePresetVersion(entry, home, config, versions = null) {
  if (entry.backend === 'wsl' || entry.backend === 'ssh') {
    if (entry.version !== 'auto') return entry.version
    const live = liveInstanceList().find((item) => item.profile === entry.profile && item.home === home)
    return live?.version || entry.usedVersion || 'auto'
  }
  if (entry.version !== 'auto') return entry.version
  const plan = channelPlans(versions || listedVersions(config).filter((ver) => existsSync(binPath(ver))))[safeUpdateChannel(entry.updateChannel)]
  const live = liveInstanceList().filter((item) => item.profile === entry.profile && (item.home || defaultHome()) === home
    && versionInChannel(plan.channel, item.version))
    .sort((a, b) => cmpVer(parseVer(b.version), parseVer(a.version)))[0]
  return live?.version || plan.installed[0] || ''
}

/**
 * 托盘要的状态文本（外壳每 1.5s 取一次）。外壳和核心同进程时直接调用，
 * 不用再绕一圈本机 HTTP；`/api/tray` 仍然保留，浏览器外壳和旧外壳照旧读它。
 */
export function trayStateText() {
  // 保留旧外壳的标量字段；新外壳按命名启动项操作，不再把单项停止变成停止全部。
  const running = primaryInstance()
  const launches = trayLaunches()
  const homeNames = safeDshHomeNames(loadSettingsSync().dshHomeNames)
  return [
    `status=${running?.status || 'stopped'}`,
    `url=${running?.url || ''}`,
    `installed=${trayInstalledVersions().length ? 1 : 0}`,
    `lang=${currentLang()}`,
    // 托盘照着它决定「打开 DSH」是叫内嵌窗口还是丢给系统浏览器
    `openmode=${OPEN_MODE}`,
    // 本次是不是由原生外壳托管：外壳缺失时窗口模式不成立，托盘据此退回浏览器
    `shell=${shellWindowHost() ? 1 : 0}`,
    `theme=${THEME}`,
    // 原生标签页要跟随所有实例，不能用「最近启动的实例」去覆盖用户正在看的其他页面。
    `instances=${JSON.stringify(instanceList().map((proc) => internalTabTarget({ ...proc, homeName: homeNames[proc.home] }, launches.find((row) => row.proc === proc)?.name)))}`,
    `launches=${JSON.stringify(launches.map(({ id, instanceId, viewId, name, version, profile, status, busy, installed, target }) => ({ id, instanceId, viewId, name, version, profile, status, busy, installed, target })))}`,
  ].join('\n')
}

/** 启动项落在哪个 DSH_HOME：远端是合成键，本机留空就是默认目录。 */
function presetHomeOf(preset) {
  return preset.backend === 'wsl' || preset.backend === 'ssh'
    ? presetScope(preset).home
    : preset.dshHome || defaultHome()
}

/** 启动项现在指向的那个实例（版本 × 配置 × 目录都对上才算）；versionOverride 给托盘的「重启途中」用。 */
function presetInstance(preset, all, versions, versionOverride = '') {
  const home = presetHomeOf(preset)
  const version = versionOverride || resolvePresetVersion(preset, home, null, versions)
  const proc = all.find((item) => item.home === home && item.version === version && item.profile === preset.profile)
  return { home, version, proc }
}

/** 没有任何启动项指向的实例：删掉入口、或改了入口的版本之后，旧进程就落在这里。 */
function unmatchedInstances(presets = safeLaunchPresets(loadSettingsSync().launchPresets)) {
  const versions = trayInstalledVersions()
  const all = instanceList()
  const matched = new Set(presets.map((preset) => presetInstance(preset, all, versions).proc).filter(Boolean))
  return all.filter((proc) => !matched.has(proc))
}

/**
 * 改启动项的版本（编辑弹窗或实例页的版本下拉）不会顺手换掉正在跑的进程：旧版本那份还占着
 * 固定端口，卡片却已经指向新版本，首页找不到它、停止按钮也够不着，下次启动就撞「端口被占用」。
 * 这里只停「这次保存之前还有入口、保存之后没入口了」的实例；本来就没入口的（删掉入口留下的）不动。
 */
async function stopInstancesOrphanedBy(before) {
  const orphans = unmatchedInstances().filter((proc) => !before.has(proc) && proc.status !== 'stopping')
  for (const proc of orphans) {
    pushLog(`[实例] ${proc.version}/${proc.profile} 已没有启动项指向它（版本改了），先停掉，免得占着端口`)
    try { await stop(proc.version, proc.profile, proc.home) } catch (error) { pushLog(`[实例] 停止 ${proc.version}/${proc.profile} 失败：${error.message}`) }
  }
}

/** 删除入口不会停止实例；这类运行项仍要能从托盘找回和单独停止。 */
function trayLaunches() {
  const versions = trayInstalledVersions()
  const all = instanceList()
  const matched = new Set()
  const rows = safeLaunchPresets(loadSettingsSync().launchPresets).map((preset) => {
    const home = presetHomeOf(preset)
    const pending = [...trayActions.values()].find((item) => item.id === preset.id && item.home === home && item.profile === preset.profile)
    // 自动版本重启途中暂时没有实例，继续显示原版本，避免跳到最高已装版本。
    const { version, proc } = presetInstance(preset, all, versions, pending?.version)
    if (proc) matched.add(proc)
    return { id: preset.id, name: preset.name, version, profile: preset.profile, home, preset, proc }
  })
  for (const proc of all) {
    if (!matched.has(proc)) rows.push({ id: `instance:${internalTabTarget(proc).id}`, name: `${proc.profile} · ${proc.version}`, version: proc.version, profile: proc.profile, home: proc.home, proc })
  }
  for (const pending of trayActions.values()) {
    if (!rows.some((row) => row.id === pending.id)) rows.push({ ...pending, proc: null })
  }
  return rows.map((row) => {
    const key = JSON.stringify([row.home, row.version, row.profile])
    const pending = trayActions.get(key)
    const viewId = internalTabTarget({ ...row, backend: row.preset?.backend || backendFromHomeKey(row.home) }).id
    return { ...row, key, instanceId: key, viewId, status: pending?.status || row.proc?.status || 'stopped', busy: Boolean(pending), installed: row.preset?.backend === 'wsl' || row.preset?.backend === 'ssh' ? true : versions.includes(row.version), target: row.proc ? internalTabTarget(row.proc, row.name) : null }
  })
}

/** 实例所属启动项的名称（标签标题用）；没有对应启动项时返回空串。 */
function launchNameOf(instance) {
  return trayLaunches().find((row) => row.proc === instance)?.name || ''
}

async function trayAction(body, startup = {}) {
  const row = trayLaunches().find((item) => item.id === body.id)
  if (!row) throw new Error('启动项已不存在，请重新打开托盘菜单')
  const action = body.action
  if (!['start', 'open', 'stop', 'restart'].includes(action)) throw new Error('未知托盘操作')
  // 菜单打开后入口可能被编辑，旧菜单不能悄悄操作另一个版本或数据目录。
  if ((body.targetId || '') !== (row.target?.id || '') || (body.instanceId && body.instanceId !== row.key)) throw new Error('启动项状态已变化，请重新打开托盘菜单')
  if (row.busy || row.status === 'stopping') throw new Error('该启动项正在操作，请稍后再试')
  if (action === 'open') {
    if (row.proc?.status !== 'running' || !row.proc.url) throw new Error('该启动项尚未启动完成')
    openLocalUrl(row.proc.url)
    return { ok: true }
  }
  if (action === 'start' && row.proc) throw new Error('该启动项已经在运行或启动中')
  if (['stop', 'restart'].includes(action) && !row.proc) throw new Error('该启动项没有运行实例')
  if (action !== 'stop' && !row.installed) throw new Error('请先在启动器中安装此版本')
  trayActions.set(row.key, { id: row.id, name: row.name, home: row.home, version: row.version, profile: row.profile, status: action === 'stop' ? 'stopping' : 'starting' })
  const remoteScope = row.preset?.backend === 'wsl' || row.preset?.backend === 'ssh' ? presetScope(row.preset) : {}
  try {
    return await launchScope.run({ ...startup, ...remoteScope, home: row.home, launchId: row.preset?.id }, async () => {
      if (action === 'stop' || action === 'restart') await stop(row.version, row.profile, row.home)
      if (action !== 'stop') {
        const remoteAuto = (row.preset?.backend === 'wsl' || row.preset?.backend === 'ssh') && row.preset.version === 'auto'
        const startVersion = remoteAuto ? 'auto' : row.version
        if (row.preset) {
          // 远端启动项在 auto 时还没有具体版本号（实际版本由远端 core 决定），
          // setInstancePort 只认 VERSION_RE，会把 'auto' 当非法版本号拒绝；端口留到
          // 启动时按 preset.port 解析，这里跳过钉端口，不能因此拦住托盘/自动启动。
          if (!remoteAuto) {
            await setInstancePort(row.version, row.profile, row.preset.port)
          }
          await recordLaunchUse(row.preset.id, startVersion)
        }
        return start(startVersion, row.profile)
      }
      return { ok: true }
    })
  } finally {
    trayActions.delete(row.key)
  }
}

let startupGeneration = 0

function assertStartupActive() {
  const store = launchScope.getStore()
  const generation = store?.startupGeneration
  if (generation !== undefined && generation !== startupGeneration) {
    const error = new Error('启动器已退出，取消自动启动')
    error.code = 'STARTUP_CANCELLED'
    throw error
  }
  const stopKey = store?.profileStopKey
  const stopGen = store?.profileStopGen
  if (stopKey !== undefined && stopGen !== undefined && currentProfileStopGen(stopKey) !== stopGen) {
    const error = new Error('实例已请求停止，取消启动')
    error.code = 'STARTUP_CANCELLED'
    throw error
  }
}

/** 只启动明确勾选且已安装的入口；不等内核就绪，管理页与原生窗口可以继续加载。 */
async function launchStartupPresets(presets) {
  if (!safeLaunchPresets(presets).some((entry) => entry.autoLaunch)) return
  const generation = startupGeneration
  await Promise.all(trayLaunches().filter((row) => row.preset?.autoLaunch).map(async (row) => {
    if (row.proc || row.busy) return
    // 设置同步会把 Windows 上建的 WSL 启动项带到 mac / Linux：这里没有 wsl.exe，
    // 硬起只会落一条 spawn wsl.exe ENOENT 的「启动失败」。
    if (row.preset?.backend === 'wsl' && !wslAvailable()) {
      pushLog(`自动启动「${row.name}」已跳过：这是 WSL 启动项，当前系统没有 WSL（只在 Windows 上可用）`)
      return
    }
    if (!row.installed) {
      pushLog(`自动启动「${row.name}」已跳过：请先安装${row.version ? ` ${row.version}` : '内核'}`)
      return
    }
    try {
      pushLog(`自动启动「${row.name}」`)
      await trayAction({ id: row.id, action: 'start', instanceId: row.key }, { startupGeneration: generation })
    } catch (error) {
      if (error?.code !== 'STARTUP_CANCELLED') pushLog(`自动启动「${row.name}」失败：${error instanceof Error ? error.message : error}`)
    }
  }))
}

/** 一条读改写队列：排进来的任务一个接一个跑，前一个失败不挡后一个。 */
function createWriteQueue() {
  let tail = Promise.resolve()
  return (run) => {
    const result = tail.then(run)
    tail = result.catch(() => {})
    return result
  }
}

// 运行时也能编辑快捷入口；保存与启动历史共用一条写队列，防止并发读改写覆盖彼此。
const withLaunchPresetWrite = createWriteQueue()
function saveLaunchPreset(body) { return withLaunchPresetWrite(() => saveLaunchPresetNow(body)) }
function removeLaunchPreset(id) { return withLaunchPresetWrite(() => removeLaunchPresetNow(id)) }
function reorderLaunchPresets(ids) {
  return withLaunchPresetWrite(async () => {
    const stored = await saveSettings((current) => {
      const entries = safeLaunchPresets(current.launchPresets)
      const byId = new Map(entries.map((entry) => [entry.id, entry]))
      // 只接受当前列表的排列，过期页面不能把另一窗口刚添加的启动项覆盖掉。
      if (!Array.isArray(ids) || ids.length !== entries.length || new Set(ids).size !== ids.length || ids.some((id) => !byId.has(id))) throw new Error('启动项列表已变化，请刷新后重新排序')
      return { launchPresets: ids.map((id) => byId.get(id)) }
    })
    await emitState()
    return { launchPresets: safeLaunchPresets(stored.launchPresets) }
  })
}
function recordLaunchUse(id, version) { return withLaunchPresetWrite(() => recordLaunchUseNow(id, version)) }

async function saveLaunchPresetNow(body) {
  if (installing || pendingVersionInstall) throw new Error('正在安装，稍后再编辑启动项')
  const orphansBefore = new Set(unmatchedInstances())
  const name = String(body.name ?? '').trim()
  if (!name || name.length > 32) throw new Error('启动项名称请填 1-32 个字符')
  let version = safeVersion(body.version)
  const profile = safeProfile(body.profile)
  const [envOrch, envMod] = await Promise.all([ensureEnvironmentsOrchestrator(), loadEnvironmentsModule()])
  const store = envOrch.environmentStore()
  // 选的环境：没带这个字段就沿用原来的（只改别的字段的老调用方）；空串 = 不指定，保存时按
  // 这个 Profile 已有的环境接上或新建（见 adoptNow）。
  const requestedEnvironment = body.environment === undefined ? undefined : String(body.environment ?? '')
  const chosenEnvironment = requestedEnvironment ? store.get(safeEnvironmentIdLite(requestedEnvironment)) : null
  if (requestedEnvironment && !chosenEnvironment) throw new Error('这个实例已不存在，请刷新后重新选择')
  const backend = body.backend === 'ssh' ? 'ssh' : body.backend === 'wsl' ? 'wsl' : 'local'
  // 远端启动项允许可选绑定远端设备上的环境 id（environmentId），与本机 environment 分开存放避免误触发本机收养与双写。
  const requestedRemoteEnvironmentId = backend !== 'local' && body.environmentId !== undefined
    ? String(body.environmentId ?? '').trim()
    : undefined
  if (requestedRemoteEnvironmentId && !ENVIRONMENT_LITE.ID_RE.test(requestedRemoteEnvironmentId)) {
    throw new Error('远端实例 id 不合法')
  }
  const connectionId = safeConnectionId(body.connectionId)
  const connection = connectionId ? CONNECTIONS.find((item) => item.id === connectionId) || null : null
  if (connectionId && !connection) throw new Error('这个连接已不存在，请刷新后重新选择')
  if (connection && connection.kind !== backend) throw new Error('连接类型和启动项的运行位置不一致')
  let dshHome = ''
  let wslDistro = ''
  let wslHome = ''
  let wslWorkdir = ''
  let wslUser = ''
  let remoteHome = ''
  let workdir = ''
  let home = ''
  let wslInfo = null
  if (backend !== 'local') {
    // 远端启动项：主机/用户来自连接；旧 WSL 启动项没有连接时继续读表单字段。
    if (backend === 'ssh') {
      if (!connection) throw new Error('先选择一个 SSH 连接')
      remoteHome = safeWslPath(body.remoteHome, '远端用户目录') || '~/.dsh'
      workdir = safeWslPath(body.workdir, '远端项目目录')
      home = sshHomeKey(connection.id, remoteHome)
    } else {
      if (connection) {
        wslDistro = connection.wslDistro
        wslUser = connection.wslUser || ''
        remoteHome = safeWslPath(body.remoteHome ?? body.wslHome, 'WSL 用户目录') || WSL_SETTINGS.defaultHome || '~/.dsh'
      } else {
        // 旧路径：还没迁移出连接的 WSL 启动项。
        wslDistro = safeWslDistro(body.wslDistro) || WSL_SETTINGS.defaultDistro
        if (!wslDistro) throw new Error('先选择一个 WSL 发行版')
        remoteHome = safeWslPath(body.wslHome, 'WSL 用户目录') || WSL_SETTINGS.defaultHome || '~/.dsh'
        wslUser = safeWslUser(body.wslUser)
      }
      wslHome = remoteHome
      workdir = safeWslPath(body.workdir ?? body.wslWorkdir, 'WSL 项目目录')
      wslWorkdir = workdir
      home = wslHomeKey(wslDistro, remoteHome)
      // B 路线：dsh 版本/Profile 由 WSL 里的 dsh-x-core 管，保存时只校验发行版存在，
      // 不再要求发行版里有全局 dsh（远端 core 可能用的是托管版本）。
      const listed = await listWslDistros()
      if (!listed.available) throw remoteError(REMOTE_REASON.wslUnavailable, listed.error || '当前没有可用的 WSL 环境')
      const picked = pickDistro(wslDistro, listed.distros)
      if (picked.missing) throw remoteError(REMOTE_REASON.distroMissing, `未找到名为 ${wslDistro} 的 WSL 发行版（先在终端运行 wsl -l -v 核对名称）`)
      if (picked.name) wslDistro = picked.name
    }
  } else {
    // 数据目录只用 dsh 用户目录；旧的「项目目录」字段不再读取，历史启动项按已保存的 dshHome 走。
    dshHome = safeDshHome(body.dshHome)
    home = dshHome || defaultHome()
    if (dshHome && dshHome !== defaultHome()) await ensureWritableDir(dshHome)
    // Profile 不存在时按名字建，建在 home 对应的目录作用域里（和 /api/profiles/create 的
    // x-dsh-home 同一套语义），页面不用先建 Profile 再存启动项——两步之间的失败会留下半截环境。
    // 指定了复制来源就先复制：同样一步完成目录、Profile、依赖和启动项，用户不必自己搬配置。
    // 目标里已经有同名 Profile 时不动它 —— 那份是用户后来自己改的，重试保存也不该被覆盖。
    const missing = () => !listProfiles(join(home, 'profiles')).includes(profile)
    const copyFrom = body.copyFrom && typeof body.copyFrom === 'object' ? body.copyFrom : null
    if (copyFrom && missing()) {
      const fromProfile = safeProfile(copyFrom.profile)
      // 空的来源目录 = 当前（默认）用户目录，跟页面上的「沿用全局目录」一个意思。
      const fromHome = safeDshHome(copyFrom.home) || ''
      await launchScope.run({ home }, () => createProfile(profile, fromProfile, fromHome))
      await copyAppliedRecord(fromHome || defaultHome(), fromProfile, home, profile)
    // 模板名（web 等）由 dsh 首次启动时自动初始化，调 createProfile 反而会被它的保留名检查拒绝。
    // ensureProfile 只补建自定义 profile；模板名缺着就留给 dsh 自己的模板初始化。
    } else if ((body.ensureProfile === true || (chosenEnvironment && !TEMPLATE_PROFILES.includes(profile.toLowerCase()) && !CLI_BLOCKED_PROFILES.has(profile.toLowerCase()))) && missing() && !TEMPLATE_PROFILES.includes(profile.toLowerCase())) {
      await launchScope.run({ home }, () => createProfile(profile))
    }
    if (missing() && !TEMPLATE_PROFILES.includes(profile.toLowerCase())) throw new Error(`配置 ${profile} 不存在`)
  }
  const portText = String(body.port ?? '').trim()
  const port = portText && portText !== '0' ? safePort(portText) : 0
  // 没带这个字段就沿用原来的通道（同 autoLaunch）：只改别的字段的调用方，比如「更新到新版」时
  // 把版本钉子挪过去，不该顺手把通道重置成正式版。坏值在动设置之前就报错。
  const requestedChannel = body.updateChannel === undefined ? undefined : safeUpdateChannel(body.updateChannel)
  // 启动项级代理：没带字段就沿用原来的（同 autoLaunch/通道，别的入口的局部保存不该清空它）；
  // 带了就校验——manual 的坏地址当场报错（页面能显示），不要静默吞掉让用户以为设上了。
  // 远端启动项没有这个字段的意义（出口在远端机器上），强制按 inherit 存、不落字段。
  const requestedProxyMode = body.proxyMode === undefined ? undefined : safeLaunchProxyMode(body.proxyMode)
  const requestedProxyUrl = requestedProxyMode === 'manual' ? safeLaunchProxyUrl(body.proxyUrl) : ''
  const stored = await loadSettings()
  if (installing) throw new Error('正在安装，稍后再编辑启动项')
  const presets = safeLaunchPresets(stored.launchPresets)
  const id = body.id ? String(body.id) : randomBytes(8).toString('hex')
  const index = presets.findIndex((item) => item.id === id)
  if (body.id && index < 0) throw new Error('这个启动项已不存在，请刷新后重试')
  if (index < 0 && presets.length >= LAUNCH_PRESETS_MAX) throw new Error(`最多保存 ${LAUNCH_PRESETS_MAX} 个启动项`)
  // 查重要比「解析后」的版本：auto 要落到它实际会用的版本再比，不然 auto 项和明写
  // 同一个版本的项能摆出两张一模一样的卡（两张还同时显示运行中——其实是同一个实例）。
  // auto 落到哪个版本取决于版本类型，所以类型也要按这次保存后的值算，改类型也算改了解析结果。
  const existingEntry = index >= 0 ? presets[index] : null
  let updateChannel = requestedChannel ?? safeUpdateChannel(existingEntry?.updateChannel)
  // 版本存在环境上（启动项上的是副本）：换到另一个环境就用那个环境的版本（这一次在编辑框里
  // 顺手改的版本不算，页面上会提示先保存再改）；环境没换、版本改了，就是在改这个环境的版本，
  // 保存后同步给用它的其他启动项。
  // 远端（WSL / SSH）启动项不接环境（见下面存盘那段）：选了也不记
  const environmentId = backend !== 'local' ? ''
    : requestedEnvironment === undefined ? existingEntry?.environment || '' : chosenEnvironment?.id || ''
  const switching = Boolean(environmentId) && environmentId !== existingEntry?.environment
  if (switching) {
    const current = envMod.effectivePlugins(chosenEnvironment)
    version = current.dshVersion
    updateChannel = current.updateChannel
  }
  const config = await loadConfig()
  const wslVersion = backend === 'wsl' ? (String(wslInfo?.version || '').match(/[0-9][0-9A-Za-z._+-]*/)?.[0] || '') : ''
  // 远端（WSL / SSH）的 auto 落到远端 dsh 报的版本；本机的查重交给 conflictingEntry（按环境解析版本）
  const remoteEffectiveVersion = version === 'auto' ? wslVersion : version
  const existingBackend = existingEntry?.backend === 'ssh' ? 'ssh' : existingEntry?.backend === 'wsl' ? 'wsl' : 'local'
  const sameBackend = existingBackend === backend
  const sameRemoteScope = backend === 'local'
    || (connectionId
      ? existingEntry?.connectionId === connectionId && (existingEntry?.remoteHome || '') === (remoteHome || '')
        && (existingEntry?.workdir || '') === (workdir || '')
      : ((existingEntry?.wslDistro || WSL_SETTINGS.defaultDistro) === wslDistro
        && (existingEntry?.wslHome || '') === (wslHome || '')
        && (existingEntry?.wslUser || '') === (wslUser || '')
        && (existingEntry?.wslWorkdir || '') === (wslWorkdir || '')))
  const tripleChanged = !existingEntry || existingEntry.version !== version || existingEntry.profile !== profile
    || !sameBackend || !sameRemoteScope
    || (backend === 'local' && (existingEntry.dshHome || defaultHome()) !== home)
    || (version === 'auto' && safeUpdateChannel(existingEntry.updateChannel) !== updateChannel)
  const duplicate = backend !== 'local'
    ? Boolean(remoteEffectiveVersion) && presets.some((item) => {
      if (item.id === id || item.profile !== profile) return false
      const itemBackend = item.backend === 'ssh' ? 'ssh' : item.backend === 'wsl' ? 'wsl' : 'local'
      if (itemBackend !== backend) return false
      if (connectionId) {
        if (item.connectionId !== connectionId || (item.remoteHome || '') !== (remoteHome || '')) return false
        if ((item.workdir || '') !== (workdir || '')) return false
      } else {
        if ((item.wslDistro || WSL_SETTINGS.defaultDistro) !== wslDistro) return false
        if ((item.wslHome || '') !== (wslHome || '')) return false
        if ((item.wslUser || '') !== (wslUser || '')) return false
      }
      return item.version === version
    })
    : Boolean(conflictingEntry(presets, { id, profile, version, updateChannel, dshHome }, config))
  if (tripleChanged && duplicate) {
    throw new Error('这个目录中的版本与配置已有启动项，编辑现有的即可')
  }
  if (port) {
    if (backend === 'local' && !launchScope.run({ home }, () => bootsWebApp(profile))) throw new Error(`配置 ${profile} 不起 web 应用，端口对它没用`)
    if (port === PORT || port === safePort(stored.port)) throw new Error(`端口 ${port} 是管理页自己在用的，换一个`)
    if (presets.some((item) => item.id !== id && item.port === port)) throw new Error(`端口 ${port} 已被其他启动项使用，换一个`)
  }
  // 编辑只保存启动项，不提前改正在使用的实例参数；端口在点击启动时再应用。
  // 这次保存生效的启动项代理：没带字段沿用原来的；manual 但地址为空（含只改了模式没填地址）退回 inherit 不落字段。
  const effectiveProxyMode = backend !== 'local' ? 'inherit'
    : requestedProxyMode === undefined ? safeLaunchProxyMode(existingEntry?.proxyMode)
    : requestedProxyMode
  const effectiveProxyUrl = effectiveProxyMode === 'manual'
    ? (requestedProxyMode === 'manual' ? requestedProxyUrl : String(existingEntry?.proxyUrl ?? ''))
    : ''
  const icon = safeLaunchIcon(body.icon)
  const remoteEnvironmentId = backend === 'local'
    ? ''
    : (requestedRemoteEnvironmentId === undefined ? (existingEntry?.environmentId || '') : requestedRemoteEnvironmentId)
  // 应用市场来源溯源：未传时沿用旧项，由 safeLaunchPresets 兜底格式校验
  const sourceAppId = backend === 'local'
    ? String(body.sourceAppId !== undefined ? (body.sourceAppId || '') : (existingEntry?.sourceAppId || '')).trim()
    : ''
  const sourceAppVersion = sourceAppId
    ? String(body.sourceAppVersion !== undefined ? (body.sourceAppVersion || '') : (existingEntry?.sourceAppVersion || '')).trim()
    : ''
  const sourceRegistryUrl = sourceAppId
    ? safeAppMarketUrl(body.sourceRegistryUrl !== undefined ? body.sourceRegistryUrl : existingEntry?.sourceRegistryUrl, { strict: false })
    : ''
  let entry = { id, name, version, profile, port,
    ...((body.autoLaunch === undefined ? existingEntry?.autoLaunch : body.autoLaunch === true) ? { autoLaunch: true } : {}),
    ...(updateChannel !== DEFAULT_UPDATE_CHANNEL ? { updateChannel } : {}),
    // 启动项代理：inherit 不落字段；manual 地址为空也当 inherit（地址在上面已校验，这里只是别存下半截配置）。
    ...(effectiveProxyMode !== 'inherit' && (effectiveProxyMode !== 'manual' || effectiveProxyUrl)
      ? { proxyMode: effectiveProxyMode, ...(effectiveProxyMode === 'manual' ? { proxyUrl: effectiveProxyUrl } : {}) }
      : {}),
    // 用过的版本记录跟着启动项走，编辑参数不该抹掉回退历史。
    ...(existingEntry?.usedVersion ? { usedVersion: existingEntry.usedVersion } : {}),
    ...(existingEntry?.prevVersion ? { prevVersion: existingEntry.prevVersion } : {}),
    ...(sourceAppId ? { sourceAppId } : {}),
    ...(sourceAppVersion ? { sourceAppVersion } : {}),
    ...(sourceRegistryUrl ? { sourceRegistryUrl } : {}),
    ...(connectionId ? { connectionId } : {}),
    ...(remoteEnvironmentId ? { environmentId: remoteEnvironmentId } : {}),
    ...(backend !== 'local' ? { remoteHome, ...(workdir ? { workdir } : {}) } : {}),
    ...(backend === 'wsl'
      ? { backend: 'wsl', wslDistro, ...(wslHome ? { wslHome } : {}), ...(wslWorkdir ? { wslWorkdir } : {}), ...(wslUser ? { wslUser } : {}), wslServiceMode: DEFAULT_WSL_SERVICE_MODE }
      : backend === 'ssh' ? { backend: 'ssh' } : { ...(dshHome ? { dshHome } : {}) }),
    ...(icon !== 'terminal' ? { icon } : {}) }
  const saved = await envOrch.withEnvironmentWrite(async () => {
    // 环境在队列里现读：排队等的这段时间里环境页可能刚加了插件、收集刚折进改动，用排队前读的
    // 那份去存会把它们冲掉
    let bound = environmentId ? store.get(environmentId) : null
    if (environmentId && !bound) throw new Error('这个实例已不存在，请刷新后重新选择')
    let changedVersion = false
    if (bound && !switching && versionKeyLite(version, updateChannel) !== environmentVersionKeyLite(bound)) {
      bound = envMod.setEnvironmentVersion(bound, version, updateChannel)
      changedVersion = true
    }
    if (bound) entry = { ...entry, environment: bound.id }
    // 远端启动项不接环境：Profile 目录在 WSL / SSH 主机上，启动器写不进去也装不了依赖（见 applyLaunchEnvironment）
    else if (backend === 'local') [entry] = envOrch.adoptNow(store, stored, [entry])
    const envs = new Map(store.list().map((env) => [env.id, env]))
    if (bound) envs.set(bound.id, bound)
    // 合并进最新的设置再写：Profile 改名、删除这些不走启动项队列的操作可能刚改过别的启动项
    const result = await saveSettings((current) => {
      const latest = safeLaunchPresets(current.launchPresets)
      const at = latest.findIndex((item) => item.id === id)
      if (body.id && at < 0) throw new Error('这个启动项已不存在，请刷新后重试')
      const merged = [...latest]
      if (at >= 0) merged[at] = entry
      else merged.push(entry)
      const next = envOrch.withEnvironmentVersions(merged, envs)
      assertEntriesApart(latest, next, config)
      return { launchPresets: next }
    })
    // 设置写成功了才动环境：上面查重不过时，环境的版本也不该改
    if (changedVersion) store.save(bound)
    return result
  })
  await stopInstancesOrphanedBy(orphansBefore)
  await emitState()
  return { ok: true, entry: safeLaunchPresets(saved.launchPresets).find((item) => item.id === id) }
}

/**
 * 同一目录、同一 Profile、解析后同一版本的另一条本机启动项（那是同一个实例，不能有两张卡）。
 * 远端（WSL / SSH）启动项各按发行版或连接查重（saveLaunchPresetNow 里那段），不和本机的比。
 */
function conflictingEntry(presets, entry, config) {
  const remote = (item) => ENVIRONMENT_LITE.REMOTE_BACKENDS.includes(item.backend)
  if (remote(entry)) return null
  const home = entry.dshHome || defaultHome()
  const version = resolvePresetVersion(entry, home, config)
  if (!version) return null
  return presets.find((item) => item.id !== entry.id && !remote(item) && item.profile === entry.profile
    && (item.dshHome || defaultHome()) === home && resolvePresetVersion(item, home, config) === version) || null
}

/**
 * 环境的版本一改，用它的启动项全跟着改（双写）：这一下可能让两条启动项指到同一个实例。
 * 只查版本真变了的那几条（原来就重复的旧数据不在这里翻旧账）。
 * @throws 有启动项会撞上时
 */
function assertEntriesApart(before, after, config) {
  const previous = new Map(before.map((item) => [item.id, item]))
  for (const entry of after) {
    const old = previous.get(entry.id)
    if (old && versionKeyLite(old.version, safeUpdateChannel(old.updateChannel)) === versionKeyLite(entry.version, safeUpdateChannel(entry.updateChannel))) continue
    const other = conflictingEntry(after, entry, config)
    if (other) throw new Error(`改了版本之后，启动项「${entry.name}」和「${other.name}」会指向同一个实例：先给其中一个换配置或实例`)
  }
}

/** 复制出来的 Profile 带着来源的插件清单：「写的是哪个环境」也照抄，免得套用前被当成没人管的目录。 */
async function copyAppliedRecord(fromHome, fromProfile, toHome, toProfile) {
  const envOrch = await ensureEnvironmentsOrchestrator()
  return envOrch.withEnvironmentWrite(() => {
    const store = envOrch.environmentStore()
    const state = store.readState()
    const record = state.applied[appliedKeyLite(fromHome, fromProfile)]
    if (!record) return
    state.applied[appliedKeyLite(toHome, toProfile)] = structuredClone(record)
    store.writeState(state)
  })
}

async function removeLaunchPresetNow(id) {
  if (installing || pendingVersionInstall) throw new Error('正在安装，稍后再编辑启动项')
  if (id === DEFAULT_LAUNCH_ID) throw new Error('默认启动项不能删除，可以编辑它')
  const stored = await loadSettings()
  if (installing || pendingVersionInstall) throw new Error('正在安装，稍后再编辑启动项')
  const presets = safeLaunchPresets(stored.launchPresets)
  const entry = presets.find((item) => item.id === id)
  const next = presets.filter((item) => item.id !== id)
  if (!entry) throw new Error('这个启动项已不存在，请刷新后重试')
  // 启动项是端口钉子的唯一入口：它删掉、又没有别的启动项用同一个版本@profile 时，
  // 钉子一起清掉，否则端口会被一个已经不存在的启动项永久占住（#90）。
  const home = entry.dshHome || defaultHome()
  const profile = entry.profile || 'web'
  const keys = new Set([entry.version !== 'auto' ? entry.version : '', entry.usedVersion, entry.prevVersion]
    .filter(Boolean).map((version) => `${version}@${profile}`))
  for (const other of next) {
    if (!fileManager.samePath(other.dshHome || defaultHome(), home)) continue
    for (const version of [other.version !== 'auto' ? other.version : '', other.usedVersion, other.prevVersion]) {
      if (version) keys.delete(`${version}@${other.profile || 'web'}`)
    }
  }
  const patch = { launchPresets: next }
  if (keys.size) {
    if (fileManager.samePath(home, defaultHome())) {
      const ports = { ...safeInstancePorts(stored.instancePorts) }
      for (const key of keys) delete ports[key]
      patch.instancePorts = ports
    } else {
      const environments = safeEnvironmentPorts(stored.environmentPorts)
      const dir = Object.keys(environments).find((item) => fileManager.samePath(item, home))
      if (dir) {
        const ports = { ...environments[dir] }
        for (const key of keys) delete ports[key]
        patch.environmentPorts = { ...environments, [dir]: ports }
      }
    }
  }
  const saved = await saveSettings(patch)
  INSTANCE_PORTS = safeInstancePorts(saved.instancePorts)
  ENVIRONMENT_PORTS = liveEnvironmentPorts(saved)
  await forgetLaunchLinks([id])
  dropLaunchLog(id)
  await emitState()
  return { ok: true }
}

/**
 * 记下启动项这次实际启动的版本：当前用让位成上一次用，两个版本清理时都按启动项保留。
 * 记不上不拦启动——这只是回退用的历史，不是启动的依赖。
 */
async function recordLaunchUseNow(launchId, version) {
  if (!launchId) return
  // auto 不是具体版本：WSL 启动项先把 auto 记进来会顶掉真正用过的版本，
  // 真实版本由 bootWslOnce 探测后补记（见下面的 recordLaunchUse(launchId, ver)）。
  if (version === 'auto') return
  try {
    const ver = safeVersion(version)
    const stored = await loadSettings()
    const presets = safeLaunchPresets(stored.launchPresets)
    const entry = presets.find((item) => item.id === launchId)
    if (!entry || entry.usedVersion === ver) return
    // 历史里的 auto 是 WSL 启动项旧记录，不能当成一个具体版本传给清理规则。
    if (entry.usedVersion && entry.usedVersion !== 'auto') entry.prevVersion = entry.usedVersion
    entry.usedVersion = ver
    await saveSettings({ launchPresets: presets })
  } catch (error) {
    pushLog(`记录启动项版本失败：${error instanceof Error ? error.message : error}`)
  }
}

// ---- 环境（Environment）：DSH 版本 + 插件清单；Profile 只留配置与数据 ----
// 编排实现收在 services/environments-orchestrator.js；这里做状态注入并保留市场客户端按需加载句柄。
let pluginMarketClientInstance = null
let pluginMarketClientPromise = null
let curatedPluginsClientInstance = null
let curatedPluginsClientPromise = null
let curatedSkillsClientInstance = null
let curatedSkillsClientPromise = null
let appMarketClientInstance = null
let appMarketClientPromise = null
let appMarketRouterInstance = null
let appMarketRouterPromise = null
let mcpMarketClientInstance = null
let skillMarketClientInstance = null
let toolMarketsModulePromise = null

async function ensureCuratedSkillsClient() {
  if (curatedSkillsClientInstance) return curatedSkillsClientInstance
  if (!curatedSkillsClientPromise) {
    curatedSkillsClientPromise = import('./curated-skills.js')
      .then(({ createCuratedSkillsClient }) => {
        curatedSkillsClientInstance = createCuratedSkillsClient({
          cacheFile: join(APP_DIR, 'curated-skills-cache.json'),
          getUpdateSource: () => UPDATE_SOURCE,
        })
        return curatedSkillsClientInstance
      })
      .catch((error) => {
        curatedSkillsClientPromise = null
        throw error
      })
  }
  return curatedSkillsClientPromise
}

async function ensureCuratedPluginsClient() {
  if (curatedPluginsClientInstance) return curatedPluginsClientInstance
  if (!curatedPluginsClientPromise) {
    curatedPluginsClientPromise = import('./curated-plugins.js')
      .then(({ createCuratedPluginsClient }) => {
        curatedPluginsClientInstance = createCuratedPluginsClient({
          cacheFile: join(APP_DIR, 'curated-plugins-cache.json'),
          getUpdateSource: () => UPDATE_SOURCE,
        })
        return curatedPluginsClientInstance
      })
      .catch((error) => {
        curatedPluginsClientPromise = null
        throw error
      })
  }
  return curatedPluginsClientPromise
}

async function ensurePluginMarketClient() {
  if (pluginMarketClientInstance) return pluginMarketClientInstance
  if (!pluginMarketClientPromise) {
    pluginMarketClientPromise = import('./plugin-market.js')
      .then(({ createPluginMarketClient }) => {
        pluginMarketClientInstance = createPluginMarketClient()
        return pluginMarketClientInstance
      })
      .catch((error) => {
        pluginMarketClientPromise = null
        throw error
      })
  }
  return pluginMarketClientPromise
}

async function ensureAppMarketClient() {
  if (appMarketClientInstance) return appMarketClientInstance
  if (!appMarketClientPromise) {
    appMarketClientPromise = import('./app-market.js')
      .then(({ createAppMarketClient }) => {
        appMarketClientInstance = createAppMarketClient({
          cacheFile: join(APP_DIR, 'app-market-cache.json'),
          getUrl: () => safeAppMarketUrl(loadSettingsSync().appMarketUrl, { strict: false }),
          getUpdateSource: () => UPDATE_SOURCE,
        })
        return appMarketClientInstance
      })
      .catch((error) => {
        appMarketClientPromise = null
        throw error
      })
  }
  return appMarketClientPromise
}

async function ensureAppMarketRouter() {
  if (appMarketRouterInstance) return appMarketRouterInstance
  if (!appMarketRouterPromise) {
    appMarketRouterPromise = Promise.all([
      import('./services/app-market-ops.js'),
      import('./routes/app-market.js'),
      ensureEnvironmentsOrchestrator(),
      ensurePluginsPacksService(),
    ]).then(([{ createAppMarketOps }, { createAppMarketRouter }, envOrch]) => {
      const ops = createAppMarketOps({
        ensureAppMarketClient,
        loadSettingsSync,
        loadConfig,
        listedVersions,
        binPath,
        fetchRemote,
        installDsh: (version) => install(version),
        homeDir,
        defaultHome,
        profileDirOf,
        profileKey,
        environmentStore: envOrch.environmentStore,
        withEnvironmentWrite: envOrch.withEnvironmentWrite,
        saveLaunchPreset,
        removeLaunchPreset,
        removeEnvironmentNow: envOrch.removeEnvironmentNow,
        commitEnvironmentUpdate: envOrch.commitEnvironmentPluginChange,
        syncPresetVersions: envOrch.syncPresetVersions,
        runProfileInstall,
        getPluginBusy: () => pluginBusy,
        setPluginBusy: (value) => { pluginBusy = value },
        getInstalling: () => installing,
        getPendingVersionInstall: () => pendingVersionInstall,
        maintainingProfiles,
        cliBlockedProfiles: CLI_BLOCKED_PROFILES,
        emit,
        emitState,
        pushLog,
      })
      appMarketRouterInstance = createAppMarketRouter({ send, readJson, ops })
      return appMarketRouterInstance
    }).catch((error) => {
      appMarketRouterPromise = null
      throw error
    })
  }
  return appMarketRouterPromise
}

function loadToolMarketsModule() {
  if (!toolMarketsModulePromise) {
    toolMarketsModulePromise = import('./tool-markets.js').catch((error) => {
      toolMarketsModulePromise = null
      throw error
    })
  }
  return toolMarketsModulePromise
}

async function ensureMcpMarketClient() {
  if (mcpMarketClientInstance) return mcpMarketClientInstance
  const { createMcpMarketClient } = await loadToolMarketsModule()
  mcpMarketClientInstance ??= createMcpMarketClient()
  return mcpMarketClientInstance
}

async function ensureSkillMarketClient() {
  if (skillMarketClientInstance) return skillMarketClientInstance
  const { createSkillMarketClient } = await loadToolMarketsModule()
  skillMarketClientInstance ??= createSkillMarketClient()
  return skillMarketClientInstance
}

let environmentsOrchestratorInstance = null
let environmentsOrchestratorPromise = null
async function ensureEnvironmentsOrchestrator() {
  if (environmentsOrchestratorInstance) return environmentsOrchestratorInstance
  if (!environmentsOrchestratorPromise) {
    environmentsOrchestratorPromise = Promise.all([
      import('./services/environments-orchestrator.js'),
      ensurePluginsPacksService(),
    ]).then(([{ createEnvironmentsOrchestrator, withEnvironmentVersions }]) => {
      if (!environmentsOrchestratorInstance) {
        const created = createEnvironmentsOrchestrator({
          getRoot: () => ROOT,
          getLang: () => currentLang(),
          getProfileName: () => PROFILE_NAME,
          getPluginBusy: () => pluginBusy,
          setPluginBusy: (value) => { pluginBusy = value },
          getSyncRunning: () => syncRunning,
          maintainingProfiles,
          getPackInboxTtl: () => PACK_INBOX_TTL,
          getPackMarketTtl: () => PACK_MARKET_TTL,
          getStopTimeoutMs: () => STOP_EXIT_TIMEOUT_MS + STOP_KILL_GRACE_MS,
          setPackProgressName: (name) => { packProgressName = name },
          emitPackProgress: (state) => emitPackProgress(state),
          emitPluginProgress: (state) => emitPluginProgress(state),
          resetPluginUpdateCache: () => { pluginUpdateCache.at = 0 },
          setLastExportPath: (file) => { lastExportPath = file },
          getPluginMarketClient: () => pluginMarketClientInstance,
          createWriteQueue,
          withLaunchPresetWrite,
          defaultHome: (...args) => defaultHome(...args),
          homeDir: (...args) => homeDir(...args),
          instanceList: (...args) => instanceList(...args),
          launchScope,
          launchIsRemote: (...args) => launchIsRemote(...args),
          binPath: (...args) => binPath(...args),
          profileDirOf: (...args) => profileDirOf(...args),
          profileKey: (...args) => profileKey(...args),
          packDataDir: (...args) => packDataDir(...args),
          packDataDirFor: (...args) => packDataDirFor(...args),
          profileBootsWeb: (home, profile) => profile.toLowerCase() !== 'desktop' && profileBootsWebIn(home, profile),
          nudgeHotReload: () => nudgeDshHotReload(),
          loadConfig: (...args) => loadConfig(...args),
          listedVersions: (...args) => listedVersions(...args),
          resolvePresetVersion: (...args) => resolvePresetVersion(...args),
          unmatchedInstances: (...args) => unmatchedInstances(...args),
          assertEntriesApart: (...args) => assertEntriesApart(...args),
          stopInstancesOrphanedBy: (...args) => stopInstancesOrphanedBy(...args),
          waitExit: (...args) => waitExit(...args),
          fetchRemote: (...args) => fetchRemote(...args),
          emitState: (...args) => emitState(...args),
          pushLog: (...args) => pushLog(...args),
          loadSettings,
          loadSettingsSync,
          saveSettings,
          openPackSource: (source, options) => openPackSource(source, options),
          prunePackInbox: () => prunePackInbox(),
          marketEntries: (options) => marketEntries(options),
          githubJson: (url, options) => githubJson(url, options),
          packAssetOf: (release) => packAssetOf(release),
          install: (version) => install(version),
          runPluginCommand: (version, args, label, opts) => runPluginCommand(version, args, label, opts),
          runProfileInstall: (version, opts) => runProfileInstall(version, opts),
          editProfile: (profile, fn) => editProfile(profile, fn),
          withIdleProfile: (profile, fn) => withIdleProfile(profile, fn),
          profileBusyReason: (home, profile) => profileBusyReason(home, profile),
          listProfiles: () => listProfiles(),
          snapshotProfileConfig: (profile) => snapshotProfileConfig(profile),
          pickDirectory: () => pickDirectory(),
          pickPackFile: (opts) => pickPackFile(opts),
        })
        environmentsOrchestratorInstance = { ...created, withEnvironmentVersions }
      }
      return environmentsOrchestratorInstance
    }).catch((error) => {
      environmentsOrchestratorPromise = null
      throw error
    })
  }
  return environmentsOrchestratorPromise
}
async function migrateLegacyData(...args) { return (await ensureEnvironmentsOrchestrator()).migrateLegacyData(...args) }
async function applyLaunchEnvironment(...args) { return (await ensureEnvironmentsOrchestrator()).applyLaunchEnvironment(...args) }
async function recordBaseline(...args) { return (await ensureEnvironmentsOrchestrator()).recordBaseline(...args) }
async function restoreRecordedOrder(...args) { return (await ensureEnvironmentsOrchestrator()).restoreRecordedOrder(...args) }
async function environmentsPayload(...args) { return (await ensureEnvironmentsOrchestrator()).environmentsPayload(...args) }
async function renameProfileInEnvironments(...args) { return (await ensureEnvironmentsOrchestrator()).renameProfileInEnvironments(...args) }
async function forgetProfileInEnvironments(...args) { return (await ensureEnvironmentsOrchestrator()).forgetProfileInEnvironments(...args) }
async function forgetLaunchLinks(...args) { return (await ensureEnvironmentsOrchestrator()).forgetLaunchLinks(...args) }

/** 去掉一个键的副本（不原地改，省得把 map 的引用语义搞混）。 */
function mapWithout(map, key) {
  const out = { ...map }
  delete out[key]
  return out
}

/**
 * 版本卸掉或被自动清理之后，它那几条固定端口就没有意义了：留着既占着端口号，以后
 * 想钉同一个端口还会被「已经钉给 0.1.6@web 了」挡住——而那个版本早就不在了。
 */
async function dropInstancePorts(version) {
  const prefix = `${version}@`
  const kept = Object.fromEntries(Object.entries(INSTANCE_PORTS).filter(([key]) => !key.startsWith(prefix)))
  const environments = Object.fromEntries(Object.entries(ENVIRONMENT_PORTS).map(([home, ports]) =>
    [home, Object.fromEntries(Object.entries(ports).filter(([key]) => !key.startsWith(prefix)))]))
  if (Object.keys(kept).length === Object.keys(INSTANCE_PORTS).length
    && Object.entries(environments).every(([home, ports]) => Object.keys(ports).length === Object.keys(ENVIRONMENT_PORTS[home]).length)) return
  const saved = await saveSettings({ instancePorts: kept, environmentPorts: environments })
  INSTANCE_PORTS = safeInstancePorts(saved.instancePorts)
  ENVIRONMENT_PORTS = liveEnvironmentPorts(saved)
}

async function saveManagerSettings(body) {
  if (diagnosticRepairs?.busy?.size) {
    throw new Error('正在确认修复或回退，结束后再修改启动设置。')
  }
  invalidateHotCaches()
  let systemPathResult
  // 系统 node 是路径/命令，保存前先确认真的找得到、而且跑得起来 —— 否则要等下次启动 dsh 才发现选了个空
  if ('systemNodePath' in body) {
    const path = safeSystemNodePath(body.systemNodePath)
    if (path) {
      const found = findSystemNode(path)
      if (!found) throw new Error(`找不到这个 node：${path}`)
      if (!nodeVersionOf(found)) throw new Error(`这个文件不是能用的 node：${found}`)
    }
  }
  let nextDshHome
  if ('dshHome' in body) {
    nextDshHome = safeDshHome(body.dshHome)
    // 目录不存在就先建出来并探写，失败直接报错且不改动 DATA / settings.json（与 dataDir 对齐）
    if (nextDshHome) await ensureWritableDir(nextDshHome)
  }
  if (body.dataDir) {
    const dir = safeDataDir(body.dataDir)
    if (dir !== DATA && (instances.size || startingProfiles.size)) throw new Error('请先停止再改版本目录')
    if (installing || (typeof pendingVersionInstall !== 'undefined' && pendingVersionInstall)) throw new Error('正在安装，稍后再改版本目录')
    if (dir !== DATA) revokeIdleInstanceLinks()
    await applyDataDir(dir)
  }
  const stored = await saveSettings({
    dataDir: DATA,
    ...('port' in body ? { port: safePort(body.port) } : {}),
    ...('profile' in body ? { profile: safeProfile(body.profile) } : {}),
    ...('args' in body ? { args: safeArgs(body.args) } : {}),
    ...('downloadSource' in body ? { downloadSource: safeDownloadSource(body.downloadSource) }
      : 'updateSource' in body ? { downloadSource: safeUpdateSource(body.updateSource) === 'direct' ? 'official' : 'mirror' } : {}),
    ...('proxyMode' in body ? { proxyMode: safeProxyMode(body.proxyMode) } : {}),
    ...('proxyUrl' in body ? { proxyUrl: safeProxyUrl(body.proxyUrl) } : {}),
    ...('openMode' in body ? { openMode: safeOpenMode(body.openMode) } : {}),
    ...('systemPath' in body ? { systemPath: body.systemPath === true } : {}),
    ...('nodeRuntime' in body ? { nodeRuntime: safeNodeRuntime(body.nodeRuntime) } : {}),
    ...('systemNodePath' in body ? { systemNodePath: safeSystemNodePath(body.systemNodePath) } : {}),
    ...('dshHome' in body ? { dshHome: nextDshHome } : {}),
    ...('webBind' in body ? { webBind: safeWebBind(body.webBind) } : {}),
    ...('lang' in body ? { lang: safeLang(body.lang) } : {}),
    ...('theme' in body ? { theme: safeTheme(body.theme) } : {}),
    ...('themePreset' in body ? { themePreset: safeThemePreset(body.themePreset) } : {}),
    ...('fontPreset' in body ? { fontPreset: safeFontPreset(body.fontPreset) } : {}),
    ...('fontScale' in body ? { fontScale: safeFontScale(body.fontScale) } : {}),
    ...('launchIsolation' in body ? { launchIsolation: safeLaunchIsolation(body.launchIsolation) } : {}),
    ...('panelTransparency' in body ? { panelTransparency: safePanelTransparency(body.panelTransparency) } : {}),
    ...('reduceMotion' in body ? { reduceMotion: body.reduceMotion === true } : {}),
    ...('hideBackground' in body ? { hideBackground: body.hideBackground === true } : {}),
    ...('hideBigFish' in body ? { hideBigFish: body.hideBigFish === true } : {}),
    ...('mascotStyle' in body ? { mascotStyle: safeMascotStyle(body.mascotStyle) } : {}),
    ...('hardwareAcceleration' in body ? { hardwareAcceleration: body.hardwareAcceleration !== false } : {}),
    ...('autoUpdate' in body ? { autoUpdate: body.autoUpdate === true } : {}),
    ...('taskNotifications' in body ? { taskNotifications: body.taskNotifications !== false } : {}),
    ...('notificationSound' in body ? { notificationSound: body.notificationSound !== false } : {}),
    ...('closeToTray' in body ? { closeToTray: body.closeToTray !== false } : {}),
    ...('keepAwake' in body ? { keepAwake: body.keepAwake === true } : {}),
    ...('browserIgnoreCertificate' in body ? { browserIgnoreCertificate: body.browserIgnoreCertificate === true } : {}),
    ...('tabDiscardMinutes' in body ? { tabDiscardMinutes: safeIdleMinutes(body.tabDiscardMinutes, DEFAULTS.tabDiscardMinutes, '后台标签卸载超时') } : {}),
    ...('windowDiscardMinutes' in body ? { windowDiscardMinutes: safeIdleMinutes(body.windowDiscardMinutes, DEFAULTS.windowDiscardMinutes, '隐藏独立窗口释放超时') } : {}),
    ...('mainWindowIdleMinutes' in body ? { mainWindowIdleMinutes: safeIdleMinutes(body.mainWindowIdleMinutes, DEFAULTS.mainWindowIdleMinutes, '托盘空闲释放主窗口超时') } : {}),
    ...('guestIdleMinutes' in body ? { guestIdleMinutes: safeIdleMinutes(body.guestIdleMinutes, DEFAULTS.guestIdleMinutes, '侧栏浏览器空闲释放超时') } : {}),
    ...('maxOldSpaceSize' in body ? { maxOldSpaceSize: safeMaxOldSpaceSize(body.maxOldSpaceSize, DEFAULTS.maxOldSpaceSize) } : {}),
    ...('autoStart' in body ? { autoStart: Boolean(body.autoStart) } : {}),
    ...('multiDeviceSync' in body ? { multiDeviceSync: body.multiDeviceSync === true } : {}),
    ...('pluginMarketSources' in body ? { pluginMarketSources: safePluginMarketSources(body.pluginMarketSources) } : {}),
    ...('appMarketUrl' in body ? { appMarketUrl: safeAppMarketUrl(body.appMarketUrl, { strict: true }) } : {}),
    ...('autoDisablePlugins' in body ? { autoDisablePlugins: body.autoDisablePlugins !== false } : {}),
    ...('autoCleanVersions' in body ? { autoCleanVersions: body.autoCleanVersions !== false } : {}),
    ...('keepVersions' in body ? { keepVersions: safeKeepVersions(body.keepVersions) } : {}),
    ...('versionInstallMethod' in body ? { versionInstallMethod: safeVersionInstallMethod(body.versionInstallMethod) } : {}),
    ...('wsl' in body ? { wsl: safeWslSettings(body.wsl) } : {}),
    ...('wslPorts' in body ? { wslPorts: safeWslPorts(body.wslPorts) } : {}),
  })
  if ('multiDeviceSync' in body) {
    try {
      if (stored.multiDeviceSync === true) (await ensureFederation()).start()
      else federation?.stop()
    } catch (error) {
      pushLog(`[多端互通] 切换失败：${error instanceof Error ? error.message : error}`)
    }
    pushLog(stored.multiDeviceSync ? '多端同步已开启' : '多端同步已关闭')
  }
  if ('autoStart' in body) {
    try {
      await fileManager.setAutoStart(stored.autoStart)
    } catch (error) {
      pushLog(`开机自启未写入: ${error instanceof Error ? error.message : error}`)
    }
  }
  // 切换下载源后清掉更新检查的缓存，让新源立即生效（下载那侧每次现读，不用清）
  if ('downloadSource' in body || 'updateSource' in body) {
    remoteCache = { at: 0, data: null }
    pluginUpdateCache.at = 0
    appMarketClientInstance?.clear?.()
    UPDATE_SOURCE = updateSourceForDownload(stored.downloadSource)
    selfCache = { at: 0, data: null }
    pushLog(`下载源改为 ${UPDATE_SOURCE === 'mirror' ? '镜像源' : '官方源'}`)
  }
  if ('appMarketUrl' in body) {
    appMarketClientInstance?.clear?.()
    pushLog(stored.appMarketUrl ? `应用市场清单地址已更新：${stored.appMarketUrl}` : '应用市场清单地址已恢复默认')
  }
  if ('proxyMode' in body || 'proxyUrl' in body) {
    // 探测结果有缓存，改了设置要立刻重新探一次；请求那侧每次现读设置，不用重启
    resetProxyCache()
    const inUse = resolveProxy(stored)
    const why = inUse.note === 'socks' ? `（系统里只有 socks 代理 ${inUse.detail}）`
      : inUse.note === 'bad-url' ? '（地址认不出来）'
        : ''
    pushLog(inUse.url
      ? `网络代理：${inUse.url}（${inUse.mode === 'manual' ? '手动填写' : '跟随系统'}）`
      : `网络代理：${inUse.mode === 'off' ? '不走代理，全部直连' : `没找到可用的代理，按直连走${why}`}`)
  }
  if ('openMode' in body) {
    OPEN_MODE = safeOpenMode(stored.openMode)
    pushLog(OPEN_MODE === 'app'
      ? '打开方式：浏览器独立窗口（找不到 Chrome/Edge 会退回标签页）'
      : OPEN_MODE === 'window'
        ? `打开方式：独立桌面窗口（${shellWindowHost() ? '由启动器打开，不经过浏览器' : '当前没有原生外壳，会退回浏览器标签页'}）`
        : OPEN_MODE === 'internal'
          ? `打开方式：DSH-X 内部标签页（${internalTabsHost() ? '在启动器内切换' : '当前外壳不支持，会退回浏览器标签页'}）`
        : '打开方式：系统浏览器标签页')
  }
  if ('systemPath' in body) {
    SYSTEM_PATH = stored.systemPath === true
    const result = applySystemPath(SYSTEM_PATH)
    systemPathResult = result
    if (!result.ok) pushLog(`系统 PATH 未改：${result.message}`)
    else if (SYSTEM_PATH) {
      writeDshxShims({ dir: result.dir })
      // 多实例没有唯一的「当前版本」：跟随最近运行的实例，尚未启动时沿用启动默认的安装列表顺序。
      const version = primaryInstance()?.version || listedVersions(await loadConfig())[0]
      if (version) writeDshShims(version, { dir: result.dir })
    }
  }
  if ('dshHome' in body) {
    const next = safeDshHome(stored.dshHome)
    const home = next || defaultDshHome()
    if (next !== DSH_HOME_DIR) {
      DSH_HOME_DIR = next
      pushLog(`dsh 用户目录改为 ${home}${next ? '' : '（默认位置）'}；重启 dsh 后生效`)
    }
  }
  if ('nodeRuntime' in body || 'systemNodePath' in body) {
    // 刚改过路径：版本缓存作废，页面下一次读设置就能看到新值
    clearNodeVersionCache()
    const view = nodeRuntimeView(stored)
    pushLog(view.configured === 'system'
      ? `跑 dsh 的 node 改为系统 Node（${view.system?.path || '没找到'}）；重启启动器后生效`
      : '跑 dsh 的 node 改回启动器自带的 Node；重启启动器后生效')
  }
  if ('autoCleanVersions' in body) {
    pushLog(stored.autoCleanVersions
      ? '装新版本后自动清理旧版本'
      : '不再自动清理旧版本（已装版本全部保留）')
  }
  if ('versionInstallMethod' in body) {
    pushLog(stored.versionInstallMethod === 'npm'
      ? '版本安装方式改为 npm'
      : stored.versionInstallMethod === 'pnpm-only'
        ? '版本安装方式改为仅 pnpm 共享存储（失败不回退）'
        : '版本安装方式改为 pnpm 共享存储优先（失败回退 npm）')
  }
  if ('taskNotifications' in body) {
    // 任务通知只管外壳自己的提醒（实例启动失败 / 意外退出）；插件自己的通知由 dsh
    // 插件页的开关控制，不再跟着这个键停下。
    pushLog(stored.taskNotifications !== false
      ? '任务通知已开启：实例启动失败 / 意外退出时发桌面通知'
      : '任务通知已关闭：实例启动失败 / 意外退出时不再发桌面通知')
  }
  if ('hardwareAcceleration' in body) {
    pushLog(stored.hardwareAcceleration ? 'Chrome 硬件加速已开启，重启启动器后生效' : 'Chrome 硬件加速已关闭，重启启动器后生效')
  }
  if ('keepAwake' in body) pushLog(stored.keepAwake ? '已阻止系统空闲休眠' : '不再阻止系统空闲休眠')
  if ('browserIgnoreCertificate' in body) {
    pushLog(stored.browserIgnoreCertificate
      ? '内置浏览器不再校验 HTTPS 证书（只影响内置浏览器，重启启动器后生效）'
      : '内置浏览器恢复 HTTPS 证书校验（重启启动器后生效）')
  }
  // profile 立即生效：插件页、启动参数、npmrc 都读这个变量（已经在跑的 dsh 不受影响）
  EXTRA_ARGS = composeExtraArgs(stored.args)
  WEB_BIND = safeWebBind(stored.webBind)
  INSTANCE_PORTS = safeInstancePorts(stored.instancePorts)
  ENVIRONMENT_PORTS = liveEnvironmentPorts(stored)
  WSL_PORTS = safeWslPorts(stored.wslPorts)
  SSH_PORTS = safeSshPorts(stored.sshPorts)
  CONNECTIONS = safeConnections(stored.connections)
  WSL_SETTINGS = safeWslSettings(stored.wsl)
  if ('wsl' in body) invalidateWslCache()
  if ('lang' in body) LANG = resolveLang(stored.lang)
  THEME = safeTheme(stored.theme)
  THEME_PRESET = safeThemePreset(stored.themePreset)
  FONT_PRESET = safeFontPreset(stored.fontPreset)
  FONT_SCALE = safeFontScale(stored.fontScale)
  PANEL_TRANSPARENCY = safePanelTransparency(stored.panelTransparency)
  REDUCE_MOTION = stored.reduceMotion === true
  HIDE_BACKGROUND = stored.hideBackground === true
  HIDE_BIG_FISH = stored.hideBigFish === true
  MASCOT_STYLE = safeMascotStyle(stored.mascotStyle)
  if (stored.profile && stored.profile !== PROFILE_NAME) {
    pushLog(`启动配置改为 ${stored.profile}`)
    PROFILE_NAME = stored.profile
  }
  await emitState()
  return { ...await publicSettings(), ...(systemPathResult ? { systemPathResult } : {}) }
}

function createDeferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/**
 * 单飞合并的状态广播调度器：并发触发多次状态广播时，当前正在执行的一轮继续跑完，
 * 期间涌入的调用合并为末尾一轮最新快照广播，避免连续 N 次重复扫盘。
 * 每次 await 都在「包含本次调用时最新状态」的那一轮广播完成后才 resolve。
 */
export function createStateEmitter(runOnce) {
  let running = false
  let pending = false
  let pendingDeferred = null

  async function drain(initialDeferred) {
    let target = initialDeferred
    try {
      while (true) {
        try {
          await runOnce()
          target.resolve()
        } catch (error) {
          target.reject(error)
        }
        if (!pending) break
        pending = false
        target = pendingDeferred
        pendingDeferred = null
      }
    } finally {
      running = false
      if (pending && pendingDeferred) {
        const next = pendingDeferred
        pending = false
        pendingDeferred = null
        running = true
        void drain(next)
      }
    }
  }

  return function emitCoalesced() {
    if (!running) {
      running = true
      const current = createDeferred()
      void drain(current)
      return current.promise
    }
    pending = true
    if (!pendingDeferred) pendingDeferred = createDeferred()
    return pendingDeferred.promise
  }
}

const emitStateCoalesced = createStateEmitter(async () => {
  // stopping 可能短于托盘轮询周期，及时通知同进程外壳撤离旧端口。
  // 窗口已经销毁之类的 UI 错误不能中断停止/恢复进程的业务。
  try { host.onStateChanged?.() } catch { pushLog('桌面窗口状态刷新失败，稍后重试') }
  const snap = await snapshot()
  emit('state', snap)
  remoteAccess?.notifyStateChanged?.()
  federation?.notifyStateChanged?.()
})

async function emitState() {
  invalidateHotCaches()
  return emitStateCoalesced()
}

// ---- 运行时环境、pnpm store 探测、CLI shim 与系统 Node 服务（收拢在 services/runtime-env.js） ----
const {
  dshEnv,
  pnpmStoreVersion,
  pickPnpmDir,
  pnpmCandidates,
  preferredPnpmDir,
  versionBinDir,
  writeDshShims,
  writeDshxShims,
  systemBinDir,
  applySystemPath,
  readUserDshHome,
  readUserDshHomeAsync,
  currentUserDshHome,
  currentUserDshHomeAsync,
  applyUserDshHome,
  withBundledRuntime,
  nodeVersionOf,
  clearNodeVersionCache,
  nodeRequirementForInstalled,
  nodeRuntimeView,
} = createRuntimeEnvService({
  root: ROOT,
  appDir: APP_DIR,
  workerCompat: join(ROOT, 'compat', 'worker-events.cjs'),
  getDataDir: () => DATA,
  getPort: () => PORT,
  getProfileName: () => PROFILE_NAME,
  getHost: () => host,
  homeDir,
  profileDirOf,
  binPath,
  scanInstalled,
  nodeOptionsPath,
  decodeProcessOutput,
  pushLog,
})
export {
  applySystemPath,
  applyUserDshHome,
  compileCacheDir,
  currentUserDshHome,
  currentUserDshHomeAsync,
  dshEnv,
  findSystemNode,
  manualDshHomeCommand,
  manualDshHomeMessage,
  manualPathCommand,
  manualPathMessage,
  nodeRuntimeView,
  nodeVersionOf,
  orderRuntimePaths,
  parseNodeRange,
  pathWithEntry,
  pickPnpmDir,
  pnpmCandidates,
  recommendedThreadpoolSize,
  profileStoreVersion,
  readUserDshHome,
  readUserDshHomeAsync,
  systemBinDir,
  withBundledRuntime,
  withVersionBin,
  writeDshShims,
  writeDshxShims,
}

/** 当前 profile 目录。 */
/**
 * 插件安装/升级的进度事件：多带 kind 与插件名，页面据此画插件页自己的进度条。
 * 传 null 表示结束（页面上就是把进度条收起来）。
 */
function emitPluginProgress(state) {
  pluginProgress = state
  emit('progress', state ? { ...state, kind: 'plugin', name: pluginProgressName, profile: pluginProgressProfile } : { phase: 'idle', kind: 'plugin' })
}

/**
 * 指名 profile 的目录。实例按启动时那份 profile 定向（插件操作、补丁层、依赖重建
 * 都得落到它自己头上）；不传就是当前 profile，跟老的 profileDir() 一个意思。
 */
function profileDirOf(profile = PROFILE_NAME) {
  return join(homeDir(), 'profiles', safeProfile(profile))
}

/** 当前 profile 目录。 */
function profileDir() {
  return profileDirOf(PROFILE_NAME)
}

// ---- profile 配置层备份（实现收拢在 profile-backups.js，按需动态加载） ----
let profileBackupsInstance = null
let profileBackupsPromise = null
async function ensureProfileBackups() {
  if (profileBackupsInstance) return profileBackupsInstance
  if (!profileBackupsPromise) {
    profileBackupsPromise = import('./profile-backups.js')
      .then(({ createProfileBackups }) => {
        if (!profileBackupsInstance) {
          profileBackupsInstance = createProfileBackups({
            isWindows: IS_WINDOWS,
            getDataDir: () => DATA,
            homeDir,
            defaultHome,
            getDefaultProfile: () => PROFILE_NAME,
            safeProfile,
            profileDirOf,
            profileKey,
            startingProfiles,
            instanceList,
            samePath: (a, b) => fileManager.samePath(a, b),
            pushLog,
            isPluginBusy: () => pluginBusy,
            setPluginBusy: (v) => { pluginBusy = v },
            pluginCommandVersion: (...args) => pluginCommandVersion(...args),
            runProfileInstall: (...args) => runProfileInstall(...args),
          })
        }
        return profileBackupsInstance
      })
      .catch((error) => {
        profileBackupsPromise = null
        throw error
      })
  }
  return profileBackupsPromise
}
function listProfileBackups(...args) { return profileBackupsInstance ? profileBackupsInstance.listProfileBackups(...args) : [] }
async function rotateProfileBackups(...args) { return (await ensureProfileBackups()).rotateProfileBackups(...args) }
async function snapshotProfileConfig(...args) { return (await ensureProfileBackups()).snapshotProfileConfig(...args) }
async function restoreProfileConfig(...args) { return (await ensureProfileBackups()).restoreProfileConfig(...args) }
async function deleteProfileBackup(...args) { return (await ensureProfileBackups()).deleteProfileBackup(...args) }
async function reinstallAfterRollback(...args) { return (await ensureProfileBackups()).reinstallAfterRollback(...args) }

/**
 * 这次启动要不要开局域网代理：只看设置里的 Web 绑定。
 * 远程访问插件的「局域网访问」开关不再参与：新版插件自己起转发，旧版写的 0.0.0.0
 * 补丁块在 dsh 0.2.1-rc.2 起本来就会被拒（通配地址不再支持）。
 * 纯函数（参数缺省取模块状态），方便单测。
 */
export function lanBindActive(webBind = WEB_BIND) {
  return webBind === 'lan'
}

/** 设置页的额外启动参数 + DSH.exe 命令行传来的参数，后者拼在后面（更具体，覆盖前者）。 */
function composeExtraArgs(settingsText) {
  return [...parseArgs(settingsText), ...CLI_ARGS]
}

/** 当前或指定 profile 的用户补丁层：插件开关、MCP 条目、本地技能覆盖都写这里。 */
function targetMcpProfile(url, body) {
  const raw = (body && typeof body.profile === 'string' && body.profile.trim()) || url?.searchParams?.get('profile') || ''
  return raw ? safeProfile(raw) : PROFILE_NAME
}
function patchFileFor(profile = PROFILE_NAME) {
  return join(profileDirOf(profile), 'cordis.patch.yml')
}

/** 技能接口的统一载荷：列表 + 两个受管根 + 本地技能总开关状态。传了 profile 时走该实例独立的技能目录。 */
function targetSkillsProfile(url, body) {
  const raw = (body && typeof body.profile === 'string' && body.profile.trim()) || url?.searchParams?.get('profile') || ''
  return raw ? safeProfile(raw) : ''
}
function syncActiveProfileSkills(profile) {
  if (!profile) return
  if (profile === PROFILE_NAME || instanceList().some((proc) => proc.profile === profile && fileManager.samePath(proc.home, homeDir()))) {
    // 切换开关或删除技能后重新登记技能根（#172：只写 profile 补丁层的
    // customSkillDirs，不再动 ~/.dsh/skills）。该步骤可失败：补丁层写不动时，
    // 启用技能等操作不应整体报错，记录一行日志即可。
    try {
      syncProfileSkills(homeDir(), profile)
    } catch (error) {
      pushLog(`技能同步失败，继续用上一份副本：${error instanceof Error ? error.message : error}`)
    }
  }
}
async function skillsPayload(profile = '') {
  const { skillRoots, listSkills, localSkillsEnabled } = await loadSkillsModule()
  const roots = skillRoots(homeDir(), profile)
  return {
    skills: listSkills(roots),
    roots,
    localSkills: localSkillsEnabled(profileDirOf(profile || PROFILE_NAME)),
  }
}
function skillsPayloadSync(profile = '') {
  const { skillRoots, listSkills, localSkillsEnabled } = skillsModule
  const roots = skillRoots(homeDir(), profile)
  return {
    skills: listSkills(roots),
    roots,
    localSkills: localSkillsEnabled(profileDirOf(profile || PROFILE_NAME)),
  }
}

// ---- 同步：会话记录、附件与插件配置传到远端（S3 兼容对象存储 / WebDAV） ----

/** 同步接口的统一载荷：配置（含密钥，页面要回显）+ 可选项 + 正在跑的进度。 */
async function syncPayload() {
  const { skillRoots } = await loadSkillsModule()
  const store = storeConfig()
  return {
    store: store.store,
    storeTypes: STORE_TYPES,
    s3: S3_CONFIG,
    webdav: WEBDAV_CONFIG,
    folder: FOLDER_CONFIG,
    zip: ZIP_CONFIG,
    sync: SYNC_OPTIONS,
    scopes: SYNC_SCOPES,
    policies: [
      { id: 'skip', label: '保留本机', hint: '本机不动；远端那份也留着，下次换个策略再拉' },
      { id: 'overwrite', label: '用远端的覆盖本机', hint: '以远端为准（适合「刚换的新机器」）' },
      { id: 'duplicate', label: '两份都留', hint: '本机不动，远端那份另存成 …remote-日期 的文件' },
    ],
    styles: [
      { id: 'auto', label: '自动（IP 用路径风格，域名用虚拟主机）' },
      { id: 'path', label: '路径风格（MinIO / Ceph 等自建存储）' },
      { id: 'virtual', label: '虚拟主机（bucket.域名/…）' },
    ],
    homes: [
      { id: 'sessions', dir: join(homeDir(), 'sessions') },
      { id: 'attachments', dir: join(homeDir(), 'attachments') },
      { id: 'plugins', dir: profileDir() },
      { id: 'skills', dir: skillRoots(homeDir()).map((root) => root.dir).join('\n') },
      { id: 'memory', dir: join(homeDir(), 'memory') },
    ],
    home: homeDir(),
    profile: PROFILE_NAME,
    remoteUrl: storeDisplayUrl(store),
    configured: storeConfigured(store),
    missing: storeMissing(store),
    state: syncState,
    running: syncRunning,
  }
}

/** 同步进度的唯一出口：存一份给页面刷新时回放，再推给所有打开的页面。 */
function emitSync(state) {
  syncState = state
  emit('sync', state)
  remoteAccess?.notifyStateChanged?.()
}

/**
 * 跑一次同步。POST 一直等到跑完才回（页面按钮期间禁用，和插件安装同一条路），
 * 过程靠 SSE 的 sync 事件画进度条；用户点「停止」时引擎会在下一个文件前收手。
 */
async function runSyncJob(mode, options = {}) {
  if (syncRunning) throw new Error('上一次同步还没结束')
  if (pluginBusy || installing || (typeof pendingVersionInstall !== 'undefined' && pendingVersionInstall)) throw new Error('正在装插件或版本，等它结束再同步')
  const store = storeConfig()
  if (!storeConfigured(store)) throw new Error(`远端还没填完：${storeMissing(store).join('、')}`)
  const scopes = safeSyncSettings({
    store: options.store ?? SYNC_OPTIONS.store,
    scopes: options.scopes ?? SYNC_OPTIONS.scopes,
    policy: options.policy ?? SYNC_OPTIONS.policy,
  })
  const policy = scopes.policy
  const force = options.force === true
  const label = mode === 'up' ? '上传' : '下载'
  syncRunning = true
  syncStopRequested = false
  const startedAt = Date.now()
  emitSync({ phase: 'start', mode, done: 0, total: 0, at: startedAt })
  pushLog(`[同步] 开始${label}：${scopes.scopes.map(scopeLabel).join('、')} → ${storeDisplayUrl(store)}`)
  try {
    const [{ runSync }, { skillRoots }] = await Promise.all([loadSyncModule(), loadSkillsModule()])
    const summary = await runSync({
      mode,
      scopes: scopes.scopes,
      config: { ...store, store: scopes.store },
      policy,
      force,
      context: {
        home: homeDir(),
        profile: PROFILE_NAME,
        profileDir: profileDir(),
        roots: skillRoots(homeDir()),
      },
      log: (line) => pushLog(line),
      shouldStop: () => syncStopRequested,
      onProgress: (state) => emitSync({ ...state, mode, at: Date.now() }),
    })
    summary.seconds = Math.round((Date.now() - startedAt) / 1000)
    summary.mode = mode
    // 插件清单变了（合并出了新的插件）就把依赖装上，否则清单和 node_modules 对不上，
    // dsh 起来会说 cannot resolve profile bundle
    if (summary.manifestChanged && !summary.stopped) {
      try {
        const version = await pluginCommandVersion()
        emitSync({ phase: 'install', mode, label: '重装插件依赖', at: Date.now() })
        pushLog('[同步] 插件清单有变化，重装配置依赖…')
        pluginBusy = true
        await runProfileInstall(version)
        summary.installed = true
        summary.notes.push('插件依赖已重装')
      } catch (error) {
        summary.installError = error instanceof Error ? error.message : String(error)
        summary.notes.push(`插件依赖重装失败：${summary.installError}`)
        pushLog(`[同步] 插件依赖重装失败：${summary.installError}`)
      } finally {
        pluginBusy = false
        emitPluginProgress(null)
      }
    }
    if (mode === 'down' && instances.size) {
      summary.notes.push('dsh 正在运行：新拉来的会话和插件要重启 dsh 才生效')
    }
    pushLog(`[同步] ${label}完成：上传 ${summary.uploaded} 个、下载 ${summary.downloaded} 个、清单合并 ${summary.merged} 处、跳过 ${summary.skipped} 个${summary.stopped ? '（已停止）' : ''}，用时 ${summary.seconds}s`)
    emitSync({ phase: 'done', mode, at: Date.now(), summary })
    return summary
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    pushLog(`[同步] ${label}失败：${message}`)
    emitSync({ phase: 'error', mode, at: Date.now(), error: message })
    throw new Error(message)
  } finally {
    syncRunning = false
  }
}

/** 日志与摘要里的范围名。 */
function scopeLabel(id) {
  return SYNC_SCOPES.find((scope) => scope.id === id)?.label || id
}

/**
 * 连接自检：能走到远端、认证过不过、我们的目录里有没有东西。
 * 填错地址/密钥是最常见的失败，先有一次「点一下就知道」的检查，不用真的跑同步。
 */
async function testSyncConnection() {
  const store = storeConfig()
  const { storeClient } = await loadSyncModule()
  const client = storeClient(store)
  const info = await client.test()
  pushLog(`[同步] 连接正常：${info.host}（${info.detail}），${info.namespace}/ ${info.empty ? '还没有内容' : '已有内容'}`)
  return info
}

/**
 * 这个 profile 会不会起 web 应用——只有它认 `--host/--port/--no-open` 这几个 flag，
 * 别的 app 会把它们打回 `unknown option` 并 exit 1。官方 web 模板直接认名；自定义
 * profile（比如从 web 模板建出来的）看清单的 bundle 列表里启没启 dsh-web-app。
 * 清单读不了就当不会起：顶多是启动后没有地址可读（headless 本来就没有）。
 */
function bootsWebApp(profile = PROFILE_NAME) {
  return profileBootsWebIn(homeDir(), profile)
}

const profileBootsWebCache = new Map()
/** 新用户引导的「已装 dshx-cli 技能」检测缓存（供 /api/state 高频快照复用）。 */
let onboardingSkillCache = { key: '', at: 0, value: false }
/** 同上，但 home 由调用方给定（别的 DSH_HOME 环境下的 profile 也认）。 */
function profileBootsWebIn(home, name) {
  if (name === 'web') return true
  const manifestPath = join(home, 'profiles', name, 'package.json')
  let stamp = ''
  try {
    const info = statSync(manifestPath, { throwIfNoEntry: false })
    stamp = info && info.isFile() ? `${info.mtimeMs}:${info.size}` : ''
  } catch { stamp = '' }
  const cacheKey = `${home}\0${name}`
  const cached = profileBootsWebCache.get(cacheKey)
  if (cached && cached.stamp === stamp) return cached.value
  let value = false
  try {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    const bundles = manifest?.dsh?.profile?.bundles
    value = Array.isArray(bundles) && bundles.includes('@deepseek-ai/dsh-web-app')
  } catch {
    value = false
  }
  if (profileBootsWebCache.has(cacheKey)) profileBootsWebCache.delete(cacheKey)
  profileBootsWebCache.set(cacheKey, { stamp, value })
  while (profileBootsWebCache.size > 64) profileBootsWebCache.delete(profileBootsWebCache.keys().next().value)
  return value
}

/**
 * 右侧栏浏览器的覆盖补丁：外壳已经提供原生 webview 载体（见 shell/browser-guests.mjs），
 * 这里只把官方 `ui-sidebar-browser` 行从 web-app bundle 的「非 desktop profile 禁用」里放开。
 * 走 `--patch` 叠加层，不改用户的 profile 文件，也不要求 profile 改名叫 desktop。
 */
const SIDEBAR_BROWSER_PATCH_HEADER = '# 由 DSH-X 外壳生成：右侧栏浏览器（原生 webview 载体见 shell/browser-guests.mjs）。'
// 就绪的实例靠 HMR 盯着这个 --patch 叠层。装 / 卸 / 调序插件会让 package.json 里的 bundles
// 变化，HMR 自己会重算；但只换依赖版本时 bundles 没变，HMR 不会因 manifest 改动重算。改这一行
// 注释内容就能让它重新组合一次，把磁盘上已换新的已加载模块替换掉（dsh-hmr 会比对文件变化）。
const HOT_RELOAD_MARKER = '# dsh-x-hot-reload: '
let dshHotReloadMarker = ''
let dshHotReloadSeq = 0

function sidebarBrowserPatchText(marker = '') {
  // 1) 把官方右侧栏 Browser 那一行放开（web profile 默认是关的）。右键菜单 /
  //    侧栏浏览器控制两个插件装不装、开不开，归 dsh 插件页管。
  // 2) 让 deepseek-account 在 DSH-X 外壳里按桌面端上报平台身份，和官方 desktop
  //    profile 对齐；!!js 在 dsh 加载补丁时求值，纯浏览器模式没有 DSH_X_DESKTOP，
  //    仍然是 web 身份。
  return `${SIDEBAR_BROWSER_PATCH_HEADER}\n${marker ? `${HOT_RELOAD_MARKER}${marker}\n` : ''}- id: ui-sidebar-browser\n  disabled: false\n- id: deepseek-account\n  config:\n    desktopPlatform: !!js "process.env.DSH_X_DESKTOP === '1' && ['darwin', 'win32', 'linux'].includes(process.platform) ? process.platform : null"\n`
}

/** 从叠层文件里读回上次的刷新标记，启动新实例时原样写回，不因为重写文件让别的在跑实例白重算一次。 */
function rememberHotReloadMarker(text) {
  const line = String(text || '').split(/\r?\n/).find((item) => item.startsWith(HOT_RELOAD_MARKER))
  if (line) dshHotReloadMarker = line.slice(HOT_RELOAD_MARKER.length).trim()
}

function sidebarBrowserPatchArgs(profile) {
  // desktop profile 默认就放开 ui-sidebar-browser，没有要覆盖的
  if (String(profile ?? '').toLowerCase() === 'desktop') return []
  try {
    const file = join(DATA, 'shell', 'sidebar-browser.patch.yml')
    mkdirSync(dirname(file), { recursive: true })
    let current = ''
    try {
      current = readFileSync(file, 'utf8')
    } catch { /* 还没有：写一份 */ }
    rememberHotReloadMarker(current)
    const text = sidebarBrowserPatchText(dshHotReloadMarker)
    if (current !== text) writeFileSync(file, text)
    return ['--patch', file]
  } catch (error) {
    pushLog(`右侧栏浏览器补丁写不出来：${error instanceof Error ? error.message : error}`)
    return []
  }
}

/**
 * 只换依赖版本（挂载表没变）时，HMR 看 package.json 不会重算。改一下 DSH-X 自己的 --patch 叠层
 * 里的注释标记，让所有带这个叠层的运行中实例重新组合一次；没有变化文件的实例重算也不改任何东西。
 * @returns {string} 新的标记
 */
function nudgeDshHotReload() {
  const file = join(DATA, 'shell', 'sidebar-browser.patch.yml')
  mkdirSync(dirname(file), { recursive: true })
  let current = ''
  try { current = readFileSync(file, 'utf8') } catch { /* 还没有就按当前标记写一份 */ }
  rememberHotReloadMarker(current)
  dshHotReloadSeq += 1
  // 同一毫秒里连着两次也要让文件内容不同，不然 HMR 比对 inputs 会认为什么都没变
  dshHotReloadMarker = `${Date.now().toString(36)}-${dshHotReloadSeq}`
  writeFileSync(file, sidebarBrowserPatchText(dshHotReloadMarker))
  return dshHotReloadMarker
}

/**
 * dsh 启动参数。Web 绑定选哪种都一样：dsh 只绑回环，局域网由启动器的代理负责
 * （dsh 不接受 0.0.0.0，绑具体局域网 IP 又会让本机回环和启动器的探活全部失效）。
 * @param {string} profile 这次启动用的 profile（多开下同一版本可以各用各的）
 * @param {number} pinned 手工固定或自动记忆的端口（0 = 首次，由系统挑）
 */
function bootArgs(profile = PROFILE_NAME, pinned = 0) {
  // 不起 web 的 profile（headless / acp / sdk…）不提供 HTTP 服务，也不认这几个 flag：
  // 参数是透传给 profile 对应 app 的，会被它自己的 commander 打回 `unknown option`
  // 并 exit 1（`dsh headless --no-open` 就是这条），所以只对会起 web 的注入
  if (!bootsWebApp(profile)) return [profile, ...EXTRA_ARGS]
  // profile 名必须排在第一个；launcher 自己的 flag（--patch 等）放在 profile 之后、
  // app 参数之前（见 dsh 的 `dsh tui --patch ./extra.yml` 示例）。
  const overlay = sidebarBrowserPatchArgs(profile)
  const port = pinned > 0 ? String(pinned) : '0'
  // 默认姿势：钉死回环 + 端口（首次 --port 0，让 OS 现挑一个；dsh 会把真实地址
  // 打出来，启动器读它，所以顺延也不影响页面拿到链接）。
  // 额外参数放最后：用户可以用它覆盖 --port 之类（启动器是从 dsh 的输出里读真实地址的，
  // 所以换个端口也不影响管理页拿到的链接）
  return [profile, ...overlay, '--host', '127.0.0.1', '--port', port, '--no-open', ...EXTRA_ARGS]
}

/** 这个「版本 × profile」手工固定的端口（0 = 自动分配并记忆）。 */
function pinnedPort(version, profile) {
  // 远端 core 收到的一次性固定端口（WSL 启动项的钉子在 Windows 侧，随 /api/start 带过来）
  const oneShot = launchScope.getStore()?.oneShotPort
  if (oneShot > 0) return oneShot
  const kind = launchKind()
  // WSL 先认完整目录键；老设置按发行版名存的那份只兜底，下次钉/取消钉时会挪到目录键下。
  if (kind === 'wsl') {
    const key = `${version}@${profile}`
    return WSL_PORTS[homeDir()]?.[key] || WSL_PORTS[launchDistro()]?.[key] || 0
  }
  if (kind === 'ssh') {
    const id = launchConnection()?.id || safeConnectionId(launchScope.getStore()?.connectionId)
    return id ? SSH_PORTS[id]?.[`${version}@${profile}`] || 0 : 0
  }
  const ports = homeDir() === defaultHome() ? INSTANCE_PORTS : ENVIRONMENT_PORTS[homeDir()]
  return ports?.[`${version}@${profile}`] || 0
}

/** 自动端口：局域网模式也一样记（dsh 照样绑回环，端口不变局域网链接也不变）；用户额外参数仍由用户决定。 */
function remembersAutoPort(profile, pinned) {
  if (launchIsRemote()) return false
  return !pinned && bootsWebApp(profile)
    && !EXTRA_ARGS.some((arg) => /^--(?:port|host)(?:=|$)/.test(arg))
}

const claimedAutoPorts = new Set()
/** 复用前等监听的次数与间隔：刚停掉的实例偶尔还占着端口一小会儿（Windows 的 TIME_WAIT）。 */
const AUTO_PORT_PROBES = 3
const AUTO_PORT_PROBE_WAIT_MS = 300

/**
 * 自动端口的候选记录：先认这个「版本 × profile」自己记的，没有再认同一个 profile 别的版本记的。
 *
 * 为什么其他版本的也要认：启动项的版本是 auto 时，DSH 一升级，实例键就从
 * `<旧版本>@web` 变成 `<新版本>@web`，端口记忆跟着键一起作废。可 dsh 页面把工作区的分组方式、
 * 展开状态、草稿这些东西放在 localStorage 里，而 localStorage 按 origin 隔离——端口一变，
 * 页面就像被重置了。所以换版本要沿用旧端口，跟「固定端口跟着启动项换版本挪过去」是同一个理由。
 * 排序上先认启动项的上一个版本（用户刚刚在看的那个 origin），再按写入顺序倒着找
 * （设置文件里越靠后是越近记下的）。
 * @returns {{key: string, port: number}[]} 按优先级排好的候选
 */
function autoPortCandidates(stored, version, profile) {
  const ports = safeEnvironmentPorts(stored.autoPorts)[homeDir()] || {}
  const own = `${version}@${profile}`
  if (ports[own]) return [{ key: own, port: ports[own] }]
  const launch = safeLaunchPresets(stored.launchPresets)
    .find((item) => item.id === launchScope.getStore()?.launchId)
  const previous = [launch?.prevVersion, launch?.usedVersion]
    .filter(Boolean).map((used) => `${used}@${profile}`)
  const rest = Object.keys(ports).filter((key) => key.endsWith(`@${profile}`)).reverse()
  const seen = new Set([own])
  const candidates = []
  for (const key of [...previous, ...rest]) {
    if (seen.has(key) || !ports[key]) continue
    seen.add(key)
    candidates.push({ key, port: ports[key] })
  }
  return candidates
}

/** 这个端口这次真的能拿来复用吗（不能的话调用方会换一个新的）。 */
async function autoPortUsable(port, stored) {
  // 自动端口不能抢手工指定给其他实例的端口；真实监听也要检查（含别的程序）。
  // WSL 的固定端口也按发行版分开记，但 localhostForwarding 把端口映射到同一个 Windows 回环，
  // 所以这里把所有发行版的 wslPorts 都当保留端口，避免自动端口抢了另一个发行版钉住的端口。
  const reserved = [stored.instancePorts, ...Object.values(liveEnvironmentPorts(stored)), ...Object.values(stored.wslPorts || {})]
    .some((ports) => Object.values(ports || {}).includes(port))
    || safeLaunchPresets(stored.launchPresets).some((entry) => entry.port === port)
  // 检查监听会让出执行权；不同目录的并发启动不能同时复用同一个历史端口。
  if (reserved || port === PORT || port === stored.port || claimedAutoPorts.has(port)) return false
  if (instanceOnPort(port)) return false
  // 端口能不能绑要等刚退出的进程真正放手，多试几次再下结论：
  // 这里误判一次，实例就换了端口，页面里的本地状态跟着清零。
  for (let attempt = 0; attempt < AUTO_PORT_PROBES; attempt += 1) {
    if (await portAvailable(port)) return true
    if (attempt + 1 < AUTO_PORT_PROBES) await new Promise((resolve) => setTimeout(resolve, AUTO_PORT_PROBE_WAIT_MS))
  }
  return false
}

/**
 * 这次启动要复用的自动端口（0 = 让系统现挑一个）。
 * @returns {{port: number, key: string}} key = 端口是从哪条记录复用的（日志用）
 */
async function rememberedPort(version, profile) {
  const stored = await loadSettings()
  const candidates = autoPortCandidates(stored, version, profile)
  for (const { key, port } of candidates) {
    if (!(await autoPortUsable(port, stored))) continue
    claimedAutoPorts.add(port)
    return { port, key }
  }
  // 有记录但都不能用：这次只能换端口。换端口就是换 origin，页面里的本地状态会从默认值重来，
  // 不写清楚的话，用户只会看到界面「莫名其妙被重置」。
  if (candidates.length) {
    pushLog(`自动端口 ${candidates.map(({ port }) => port).join('、')} 已被占用或保留，将重新分配；页面地址会变，浏览器里的授权和本地状态（分组方式、展开状态等）会重置`)
  }
  return { port: 0, key: '' }
}

/** WSL 的自动端口：除了 Windows 侧，还要确认发行版里没有监听；记录在同一个自动端口表里。 */
async function rememberedWslPort(distro, version, profile) {
  const stored = await loadSettings()
  const candidates = autoPortCandidates(stored, version, profile)
  for (const { key, port } of candidates) {
    if (!(await wslPortAvailable(distro, port))) continue
    if (!(await autoPortUsable(port, stored))) continue
    claimedAutoPorts.add(port)
    return { port, key }
  }
  if (candidates.length) {
    pushLog(`WSL 自动端口 ${candidates.map(({ port }) => port).join('、')} 已在 WSL 或 Windows 侧被占用，将重新分配；页面地址会变`)
  }
  return { port: 0, key: '' }
}

async function rememberAutoPort(version, profile, url) {
  const port = urlPortOf(url)
  if (!port) return
  const home = homeDir(), key = `${version}@${profile}`
  try {
    const currentSettings = typeof loadSettings === 'function' ? await loadSettings() : loadSettingsSync()
    const currentPorts = safeEnvironmentPorts(currentSettings?.autoPorts)
    if (currentPorts[home]?.[key] === port) return
    // 不同目录可以同时启动，读改写必须在设置写队列里合并，不能覆盖另一项刚记下的端口。
    await saveSettings((current) => {
      const autoPorts = safeEnvironmentPorts(current.autoPorts)
      if (autoPorts[home]?.[key] === port) return null
      return { autoPorts: { ...autoPorts, [home]: { ...autoPorts[home], [key]: port } } }
    })
  } catch (error) {
    pushLog(`记忆自动端口失败：${error instanceof Error ? error.message : error}`)
  }
}

async function forgetAutoPort(version, profile, port = 0, reusedKey = '') {
  const home = homeDir()
  const own = `${version}@${profile}`
  try {
    await saveSettings((current) => {
      const autoPorts = safeEnvironmentPorts(current.autoPorts)
      const scoped = { ...(autoPorts[home] || {}) }
      let changed = false
      for (const candidateKey of Object.keys(scoped)) {
        if (candidateKey === own || candidateKey === reusedKey || (port && candidateKey.endsWith(`@${profile}`) && scoped[candidateKey] === port)) {
          if (!port || scoped[candidateKey] === port || candidateKey === own) {
            delete scoped[candidateKey]
            changed = true
          }
        }
      }
      if (!changed) return null
      const next = { ...autoPorts }
      if (Object.keys(scoped).length) next[home] = scoped
      else delete next[home]
      return { autoPorts: next }
    })
  } catch (error) {
    pushLog(`清除失效自动端口失败：${error instanceof Error ? error.message : error}`)
  }
}

/** 地址里的端口（认不出来就是 0：这种地址不该让调用方炸掉）。 */
function urlPortOf(url) {
  try {
    return Number(new URL(url).port) || 0
  } catch {
    return 0
  }
}

/** 这个端口上是不是我们自己某个在跑的实例（报错时说得出是谁占着）。 */
function instanceOnPort(port) {
  for (const proc of instanceList()) {
    if (proc.url && urlPortOf(proc.url) === port) return proc
  }
  return null
}

/**
 * 端口现在空不空：先建一个独占的监听再立刻关掉。
 *
 * Windows 上 TIME_WAIT 里的端口也会报占用（libuv 在 Windows 不给 TCP 设 SO_REUSEADDR），
 * 而那多半是刚停掉的实例留下的——所以这个结论只用来「把问题说给用户听」，不作为
 * 拦着不让启动的理由：真绑不上，dsh 自己会失败，那条路照样能把话说清楚。
 */
function portAvailable(port) {
  return new Promise((resolve) => {
    const probe = createNetServer()
    probe.once('error', () => resolve(false))
    probe.once('listening', () => probe.close(() => resolve(true)))
    probe.listen({ port, host: '127.0.0.1', exclusive: true })
  })
}

/**
 * dsh 绑不上端口时，Node 会抛 `listen EADDRINUSE: address already in use 127.0.0.1:3790`，
 * 这条错误就落在它 stderr 的尾巴里。认出来只为把话说明白：固定端口起不来的头号原因
 * 就是这个，而「启动失败」四个字对用户没有任何帮助。
 * @returns 一句人话，没认出端口冲突就是空串
 */
function describePortConflict(pinned, proc) {
  if (!/EADDRINUSE|address already in use/i.test((proc.tail || []).join('\n'))) return ''
  const who = instanceOnPort(pinned)
  const holder = who ? `${who.version}/${who.profile} 正在用它` : '别的程序占着'
  return `端口 ${pinned} 被占用（${holder}）：换一个端口，或先停掉占着它的东西`
}

/** dsh 子进程的加载钩子：启动加速 + 会话事件词汇兼容（含 worker 线程那份）。 */
const HOOKS = [
  join(ROOT, 'perf', 'register.mjs'),
  join(ROOT, 'compat', 'register.mjs'),
].filter((file) => existsSync(file))

/**
 * worker 线程用 --require 注入（execArgv 被清空，只有 NODE_OPTIONS 能传进去）。
 *
 * NODE_OPTIONS 是按空格分词的，安装目录带空格（装到 `D:\Program Files\DSH` 这种）会被
 * 切成半截路径，node 拿它去 require 直接起不来——报 `Cannot find module 'D:/Program'`。
 * 所以这里写绝对路径，但写法有讲究：
 *
 * - 加引号能挡住空格，但**引号会把反斜杠吃掉**：`--require "C:\a b\x.cjs"` 会变成
 *   `C:abx.cjs`（引号、反斜杠转义都救不了，正是这里踩过的坑）；
 * - 把反斜杠换成正斜杠就没事：node 与 Electron 都认 `C:/a b/x.cjs`，空格也不再是问题。
 *
 * 以前是靠「NODE_PATH 传目录 + NODE_OPTIONS 里只写裸文件名」绕开空格的，但 **NODE_PATH 只在
 * 纯 Node 里生效**：Electron 主进程的模块加载器初始化不消费它，裸文件名直接 Cannot find
 * module，把 Electron 应用整个顶死（它在任何 JS 起来之前就退了）。而这份 NODE_OPTIONS 会被
 * dsh 的**所有**子进程继承，agent 在 shell 里跑 Electron 是常规操作，不能留这个坑。
 */
const WORKER_COMPAT = join(ROOT, 'compat', 'worker-events.cjs')

/** 绝对路径进 NODE_OPTIONS 的写法：反斜杠换正斜杠，只有含空白时才包引号。 */
export function nodeOptionsPath(target) {
  const slashed = target.replace(/\\/g, '/')
  return /\s/.test(slashed) ? `"${slashed}"` : slashed
}

/**
 * dsh 的 CLI 会在参数解析阶段就拒掉的 profile 名（现在只有 `desktop` —— 官方把它留给自家
 * Electron 端），拿 `lib/bin.js` 起它必然当场报错。这个名单上的 profile 改用
 * `reserved-profile-boot.mjs`：它直接调 boot 层的 `runProfile`（官方桌面端走的也是这条路），
 * 而 argv 形状与 CLI 一模一样，所以除入口本身，参数、环境、钩子一个字都不用改。
 */
const CLI_BLOCKED_PROFILES = new Set(['desktop'])
const RESERVED_BOOT = join(ROOT, 'reserved-profile-boot.mjs')

/** 这次该跑哪个入口：普通 profile 用版本目录里的 `lib/bin.js`，保留名换成绕行入口。 */
function bootEntry(version, profile) {
  return CLI_BLOCKED_PROFILES.has(String(profile ?? '').toLowerCase()) ? RESERVED_BOOT : binPath(version)
}

/**
 * 保留名 profile 的「别名目录」名。插件命令走的是官方 CLI（`dsh plugin --profile <名字>`），
 * 而 dsh 只按名字找 profile、没有传路径的入口 —— 所以要在同一个 profiles/ 下给它一个 CLI 认得出的
 * 名字，用目录链接指回原目录：**一份目录两个名字**，不复制（官方桌面端改了插件不会有第二份要同步）、
 * 不依赖 dsh 内部结构（用的是公开的 CLI 参数）。前导点让它不出现在 profile 列表里（listProfiles 也显式跳过）。
 */
export function aliasProfileName(profile) {
  return `.dsh-alias-${String(profile).toLowerCase()}`
}

/**
 * 确保别名存在并指向 profile 目录，返回别名；建不出来就返回空串（调用方回退到原名，让 dsh 自己报那句英文错）。
 * 幂等：已经是链接且指向对就直接返回；那里有别的实体（真目录、指向别处的链接）就不碰它。
 * Windows 用 junction（普通用户可建，不需要管理员/开发者模式），其余平台用目录软链。
 */
export function ensureProfileAlias(profile, root = join(homeDir(), 'profiles')) {
  const target = join(root, safeProfile(profile))
  if (!existsSync(join(target, 'package.json'))) return ''
  const name = aliasProfileName(profile)
  const path = join(root, name)
  try {
    if (lstatSync(path).isSymbolicLink() && realpathSync(path) === realpathSync(target)) return name
    return ''
  } catch { /* 还没有：建一个 */ }
  try {
    symlinkSync(target, path, fileManager.directoryLinkType)
    return name
  } catch (error) {
    pushLog(`[插件] 建 ${name} 别名失败（${error instanceof Error ? error.message : error}）：这个保留名配置的插件操作仍会被 dsh 拒掉`)
    return ''
  }
}

/**
 * 计算给 dsh 子进程注入的 V8 老生代堆软上限（MB）：
 * - 用户已在 NODE_OPTIONS / nodeArgs / extra 中自行指定 `--max-old-space-size` 时绝不覆盖；
 * - 环境变量 `DSH_MAX_OLD_SPACE_SIZE` 优先（`0` / `off` 关闭），其次读 settings.json 的 `maxOldSpaceSize`；
 *   默认 0 = 不注入（交给 V8 默认），旧版持久化的默认 1024 已在 settings.js 读取时迁成 0。
 */
export function resolveMaxOldSpaceSize({ settings = null, env = process.env, nodeArgs = [], extra = [] } = {}) {
  const userFlags = [
    env?.NODE_OPTIONS,
    ...(Array.isArray(nodeArgs) ? nodeArgs : []),
    ...(Array.isArray(extra) ? extra : []),
  ]
  if (userFlags.some((item) => /(?:^|\s)--max[-_]old[-_]space[-_]size(?:=|\s|$)/i.test(String(item || '')))) {
    return 0
  }
  const rawEnv = String(env?.DSH_MAX_OLD_SPACE_SIZE ?? '').trim()
  if (rawEnv) {
    if (/^(?:0|off|false|none)$/i.test(rawEnv)) return 0
    try {
      return safeMaxOldSpaceSize(rawEnv, DEFAULTS.maxOldSpaceSize)
    } catch {
      return DEFAULTS.maxOldSpaceSize
    }
  }
  const stored = settings ?? loadSettingsSync()
  try {
    return safeMaxOldSpaceSize(stored?.maxOldSpaceSize, DEFAULTS.maxOldSpaceSize)
  } catch {
    return DEFAULTS.maxOldSpaceSize
  }
}

/**
 * 拉起 dsh 时的命令行参数。
 *
 * dsh 自己的开关（系统证书库、请求头上限、V8 堆软上限（仅在显式设置时传）、两个 ESM 补丁钩子）放这里而不是 NODE_OPTIONS：
 * NODE_OPTIONS 会被 dsh 的所有子进程继承，agent 在 shell 里跑的 node 万一是老版本，
 * 撞上 --use-system-ca 这类新开关就直接 bad option 退出。worker 线程那份 CJS 补丁仍在
 * NODE_OPTIONS 里（worker 的 execArgv 是空的，命令行传不进去），见 dshEnv。
 */
export function dshArgs(version, extra = [], profile = '', options = {}) {
  const entry = bootEntry(version, profile)
  const maxOldSpace = resolveMaxOldSpaceSize({
    settings: options.settings,
    env: options.env,
    nodeArgs: options.nodeArgs,
    extra,
  })
  return [
    '--use-system-ca',
    '--max-http-header-size=131072',
    ...(maxOldSpace > 0 ? [`--max-old-space-size=${maxOldSpace}`] : []),
    ...HOOKS.flatMap((file) => ['--import', pathToFileURL(file).href]),
    entry,
    // 换成绕行入口之后版本目录就不在 argv 里了，而它要靠 bin.js 当锚点解析出 dsh 包，
    // 所以把 bin.js 当第一个参数递过去（普通 profile 走的是官方入口，不需要）
    ...(entry === RESERVED_BOOT ? [binPath(version)] : []),
    ...extra,
  ]
}

function spawnDsh(version, extra, profile = '', options = {}) {
  if (optimizingVersion === version) throw new Error('正在优化此版本的依赖，请稍后再试')
  const home = homeDir()
  // 先把 dsh 的命令行入口写出来（PATH 里要用到），再拼参数
  writeDshShims(version)
  // 用户开了「加到系统 PATH」的话，稳定目录里那份也跟着当前版本走
  if (SYSTEM_PATH) writeDshShims(version, { dir: systemBinDir() })
  // 统一用 RUNTIME_NODE 拉起 dsh（打包后就是 Electron 自带的 Node，见 platform.js）；#61 的诊断
  // 上下文仍要在这之前建好 env。
  // 多开非默认 profile（或插件命令传入 options.profile）时，把实际 profile 透传给 dshEnv，
  // 确保 DSH_PROFILE 与 DSH_X_INSTANCE_KEY 不会串回全局默认 PROFILE_NAME。
  const effectiveProfile = (typeof profile === 'string' && profile.trim())
    ? profile.trim()
    : (typeof options.profile === 'string' && options.profile.trim() ? options.profile.trim() : '')
  const envOptions = effectiveProfile ? { ...options, profile: effectiveProfile } : options
  const env = { ...dshEnv(version, envOptions), ...options.instanceLink?.env, ...(options.env || {}) }
  // 启动项自己设了代理（四档里的非 inherit）就盖掉 dshEnv 里按全局设置注入的那份：
  // 「不走代理」必须能删掉父进程或全局带进来的地址，所以 launchProxyEnv 同时给要清的键名。
  // 没带 launchId（诊断修复等非启动项入口）就当 inherit，不动现行行为。
  const launchProxy = launchProxyEnv(safeLaunchPresets(loadSettingsSync().launchPresets).find((item) => item.id === launchScope.getStore()?.launchId))
  if (launchProxy) {
    for (const key of launchProxy.clear) delete env[key]
    Object.assign(env, launchProxy.set)
  }
  if (options.instanceLink) {
    env.NODE_OPTIONS = [env.NODE_OPTIONS, `--require ${nodeOptionsPath(join(ROOT, 'compat', 'instance-link.cjs'))}`].join(' ')
  }
  // 启动 CPU 账本：只有真正拉起实例（bootOnce）时才写报告，插件命令 / 修复命令不写，
  // 否则会用一次半截运行覆盖掉上一次正常启动的样本。报告按「版本@profile」落盘。
  if (options.pluginProfile) {
    env.DSH_X_PLUGIN_PROFILE = `${version}@${effectiveProfile || PROFILE_NAME}`
    env.DSH_X_PLUGIN_PROFILE_DIR = join(APP_DIR, 'plugin-profile')
  }
  if (options.diagnosticContext) {
    env.DSH_X_DIAGNOSTIC_ATTEMPT = options.diagnosticContext.attemptId
    // 取本次实际传入的入口和环境存在性，不扫描另一套安装，也不记录变量值。
    Object.assign(options.diagnosticContext, {
      version,
      profile,
      entry: bootEntry(version, profile),
      harnessEntry: env.DSH_BIN,
      clientVersionPresent: Boolean(env.DSH_CLIENT_VERSION),
    })
  }
  return spawn(RUNTIME_NODE, dshArgs(version, extra, profile), {
    // 子进程固定落在 DSH_HOME 里：dsh 的默认工作目录就是 process.cwd()，新会话因此在用户目录下；
    // 插件命令、修复脚本也都靠这个 cwd，DSH_HOME 本身不受它影响。
    cwd: home,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
}

async function ensureProfileNpmrc(profile = PROFILE_NAME) {
  const dir = join(homeDir(), 'profiles', profile)
  await mkdir(dir, { recursive: true })
  const file = join(dir, '.npmrc')
  let text = ''
  try {
    text = await readFile(file, 'utf8')
  } catch {
    text = ''
  }
  const missing = []
  if (!/(^|\n)ignore-workspace-root-check\s*=/.test(text)) missing.push('ignore-workspace-root-check=true')
  // dsh 自己的 profile 模板把 autoInstallPeers: false 写在 pnpm-workspace.yaml 里，
  // 但那只对 pnpm 10.6+ 生效；机器上更老的 pnpm（8/9，多半还是系统那份，见
  // orderRuntimePaths）只读 .npmrc。一旦 pnpm
  // 自动装 peer，它会把所有插件对同一 @deepseek-ai/* 的 peer 区间求交，而求交库里
  // 的 stripSemVerPrerelease 会把预发布号删掉——^0.1.0-rc.8 ∩ ^0.1.2-rc.1 变成
  // `>=0.1.2 <0.2.0-0`，可这些包在 registry 上只有预发布版，于是整个安装在
  // ERR_PNPM_NO_MATCHING_VERSION 上硬失败。补这一行就等于替老 pnpm 认下 dsh 的本意。
  if (!/(^|\n)auto-install-peers\s*=/.test(text)) missing.push('auto-install-peers=false')
  if (!missing.length) return
  const head = text && !text.endsWith('\n') ? `${text}\n` : text
  await writeFile(file, `${head}${missing.join('\n')}\n`)
}

// ---- 远程版本、自更新、核心增量更新、快捷方式与 Atom 更新日志（收拢在 services/self-update.js，按需动态加载） ----
let selfUpdateServiceInstance = null
let selfUpdateServicePromise = null
async function ensureSelfUpdateService() {
  if (selfUpdateServiceInstance) return selfUpdateServiceInstance
  if (!selfUpdateServicePromise) {
    selfUpdateServicePromise = import('./services/self-update.js')
      .then(({ createSelfUpdateService }) => {
        if (!selfUpdateServiceInstance) {
          selfUpdateServiceInstance = createSelfUpdateService({
            root: ROOT,
            appDir: APP_DIR,
            pkg: PKG,
            appRepo: APP_REPO,
            appVersion: APP_VERSION,
            shellVersion: SHELL_VERSION,
            activeCoreDir: join(APP_DIR, 'core', 'current'),
            isActiveCoreDir: (activeCore) => fileManager.samePath(ROOT, activeCore),
            writePendingCoreMarker: (pending, data) => writeFileSync(pending, JSON.stringify(data)),
            fetchInstaller: async (url) => await netFetch(url, { redirect: 'follow', signal: AbortSignal.timeout(10 * 60 * 1000) }),
            fetchFeed: async (url) => await netFetch(url, { headers: { 'user-agent': 'dsh-launcher' } }),
            getRemoteCache: () => remoteCache,
            setRemoteCache: (value) => { remoteCache = value },
            getSelfCache: () => selfCache,
            setSelfCache: (value) => { selfCache = value },
            loadConfig,
            listedVersions,
            channelPlans,
            installerUrl,
            getUpdateSource: () => UPDATE_SOURCE,
            describeFetchError,
            proxyHint,
            emit,
            emitState,
            pushLog,
            shutdown,
            getHost: () => host,
          })
        }
        return selfUpdateServiceInstance
      })
      .catch((error) => {
        selfUpdateServicePromise = null
        throw error
      })
  }
  return selfUpdateServicePromise
}
async function cleanStaleUpdates(...args) { return (await ensureSelfUpdateService()).cleanStaleUpdates(...args) }
async function fetchRemote(...args) { return (await ensureSelfUpdateService()).fetchRemote(...args) }
async function resolveSelfUpdate(...args) { return (await ensureSelfUpdateService()).resolveSelfUpdate(...args) }
async function downloadSelfUpdate(...args) { return (await ensureSelfUpdateService()).downloadSelfUpdate(...args) }
async function installSelfUpdate(...args) { return (await ensureSelfUpdateService()).installSelfUpdate(...args) }
async function downloadAppUpdateDedup(...args) { return (await ensureSelfUpdateService()).downloadAppUpdateDedup(...args) }
async function applyAppUpdateOnce(...args) { return (await ensureSelfUpdateService()).applyAppUpdateOnce(...args) }
async function refreshShortcuts(...args) { return (await ensureSelfUpdateService()).refreshShortcuts(...args) }
async function checkVersionUpdates(...args) { return (await ensureSelfUpdateService()).checkVersionUpdates(...args) }
async function pendingUpdate(...args) { return (await ensureSelfUpdateService()).pendingUpdate(...args) }
async function skipPendingUpdate(...args) { return (await ensureSelfUpdateService()).skipPendingUpdate(...args) }
async function releaseNotes(...args) { return (await ensureSelfUpdateService()).releaseNotes(...args) }
async function releaseTimeline(...args) { return (await ensureSelfUpdateService()).releaseTimeline(...args) }
export { pendingUpdate, refreshShortcuts, setShortcutIcon }

export { decodeProcessOutput, describePluginFailure }

/** 下载 / 打开包的进度：走 SSE 的 progress 事件，靠 kind 与插件页那条区分开。 */
let packProgress = null
let packProgressName = ''
/** 最近一次导出的文件：只允许「在文件夹里显示」我们自己的产物。 */
let lastExportPath = ''

/** 网络失败说明：保留代理+直连双失败入口（见 services/plugins-packs.js）。 */
function describeFetchError(error, url = '') {
  if (error?.proxyError) {
    return describeFetchErrorCore(error, url)
  }
  return describeFetchErrorCore(error, url)
}

/**
 * 连不上时的第二条出路：现在是不是在走代理、走的哪个。
 * 代理开着却连不上，第一件该看的就是它——比「换下载源」更可能是原因（见 proxy.js 开头）。
 */
function proxyHint() {
  const proxy = resolveProxy()
  return proxy.url ? `；也可以看设置页的「网络代理」（现在走 ${proxy.url}），或先选「不走代理」试试` : ''
}

/**
 * 网络自检：按当前设置（含代理）去打一次下载源的 /-/ping。
 * 通了说明版本列表也拉得动；不通就把 describeFetchError 的说法原样带回来。
 */
async function testNetwork() {
  const url = `${currentRegistry()}/-/ping`
  const proxy = resolveProxy(await loadSettings())
  try {
    const res = await netFetch(url, { signal: AbortSignal.timeout(20_000) })
    // 代理失败但直连兜住了，也要如实说出来：否则「代理填错了、直连能通」看起来一切正常
    const proxyError = res.proxyError || ''
    if (!res.ok) return { ok: false, url, via: res.viaProxy, proxy: proxy.url, proxyError, detail: `HTTP ${res.status}` }
    await res.text()
    return { ok: true, url, via: res.viaProxy, proxy: proxy.url, proxyError, detail: '' }
  } catch (error) {
    const detail = error?.name === 'AbortError' || error?.name === 'TimeoutError'
      ? '20 秒没回应（超时）'
      : describeFetchError(error, url)
    return { ok: false, url, via: '', proxy: proxy.url, proxyError: '', detail }
  }
}

// ---- 插件 CLI、整合包来源与版本安装（实现收拢在 services/plugins-packs.js，按需动态加载）----
let pluginsPacksServiceInstance = null
let pluginsPacksServicePromise = null
async function ensurePluginsPacksService() {
  if (pluginsPacksServiceInstance) return pluginsPacksServiceInstance
  if (!pluginsPacksServicePromise) {
    pluginsPacksServicePromise = Promise.all([
      import('./services/plugins-packs.js'),
      loadPluginsModule(),
      loadRegistryModule(),
    ])
      .then(([{ createPluginsPacksService }, { removeBundleMounted, dropRowDisables }, { parsePnpmProgress }]) => {
        if (!pluginsPacksServiceInstance) {
          pluginsPacksServiceInstance = createPluginsPacksService({
            root: ROOT,
            pkg: PKG,
            getDataDir: () => DATA,
            getLang: () => currentLang(),
            getProfileName: () => PROFILE_NAME,
            getUpdateSource: () => UPDATE_SOURCE,
            getPluginBusy: () => pluginBusy,
            setPluginBusy: (value) => { pluginBusy = value },
            getPluginProgressName: () => pluginProgressName,
            setPluginProgressName: (value) => { pluginProgressName = value },
            getPluginProgressProfile: () => pluginProgressProfile,
            setPluginProgressProfile: (value) => { pluginProgressProfile = value },
            beginPluginProgress: (pkg, profile) => {
              pluginProgressName = pkg
              pluginProgressProfile = profile
              emitPluginProgress({ phase: 'resolve' })
            },
            endPluginProgress: () => {
              pluginProgressName = ''
              pluginProgressProfile = ''
              emitPluginProgress(null)
            },
            emitPluginProgress,
            getPackProgress: () => packProgress,
            setPackProgress: (value) => { packProgress = value },
            getPackProgressName: () => packProgressName,
            getInstalling: () => installing,
            setInstalling: (value) => { installing = value },
            setInstallProgress: (value) => { installProgress = value },
            getOptimizingVersion: () => optimizingVersion,
            getLastFailure: () => lastFailure,
            cliBlockedProfiles: CLI_BLOCKED_PROFILES,
            noisyLogRe: NOISY_LOG_RE,
            getSecretValues: () => secretValues,
            launchScope,
            homeDir: (...args) => homeDir(...args),
            defaultHome: (...args) => defaultHome(...args),
            profileDirOf: (...args) => profileDirOf(...args),
            profileDependencies: (...args) => profileDependencies(...args),
            ensureProfileNpmrc: (...args) => ensureProfileNpmrc(...args),
            ensureProfileAlias: (...args) => ensureProfileAlias(...args),
            preferredPnpmDir: (...args) => preferredPnpmDir(...args),
            binPath: (...args) => binPath(...args),
            versionDir: (...args) => versionDir(...args),
            dshEnv: (...args) => dshEnv(...args),
            spawnDsh: (...args) => spawnDsh(...args),
            redact,
            safeVersion,
            safeSpec,
            loadConfig: (...args) => loadConfig(...args),
            saveConfig: (...args) => saveConfig(...args),
            listedVersions: (...args) => listedVersions(...args),
            resolvePresetVersion: (...args) => resolvePresetVersion(...args),
            liveInstanceList: (...args) => liveInstanceList(...args),
            listProfiles: (...args) => listProfiles(...args),
            packDataDir: (...args) => packDataDir(...args),
            pruneVersions: (...args) => pruneVersions(...args),
            emit: (...args) => emit(...args),
            emitState: (...args) => emitState(...args),
            pushLog: (...args) => pushLog(...args),
            loadSettingsSync,
            proxyHint,
            formatFetchError: describeFetchError,
            parsePnpmProgress: (text, progressState) => {
              const progress = parsePnpmProgress(text, progressState)
              return progress
            },
            unmountPluginBundle: (dir, name) => removeBundleMounted(dir, [name]),
            dropStaleRowDisables: (dir, stale) => dropRowDisables(dir, stale),
            desktopEnhanceRecord: () => ({
              name: DESKTOP_ENHANCE_ID,
              displayName: DESKTOP_ENHANCE_NAME,
              version: '',
              bundles: DESKTOP_PLUGINS.map((plugin) => plugin.name),
              dependencies: Object.fromEntries(DESKTOP_PLUGINS.map((plugin) => [plugin.name, plugin.spec])),
              synthetic: true,
            }),
            isDesktopEnhanceSelector: (selector) => selector?.pack === DESKTOP_ENHANCE_ID,
            netFetch,
            fetchPackCandidate: async (candidate) => await netFetch(candidate, { redirect: 'follow' }),
            fetchGithubApi: async (candidate) => await netFetch(candidate, { headers: { accept: 'application/vnd.github+json', 'user-agent': 'dsh-x' } }),
            throwMarketLoadError: (detail) => { throw new Error(`读实例市场失败：${detail}`) },
            onPnpmStoreOrphaned: () => {
              storePrunePending = true
              forgetStoreStats()
            },
            forgetVersionStats: (dir) => {
              if (dir) forgetNodeModulesStats(dir)
              forgetStoreStats()
            },
          })
        }
        return pluginsPacksServiceInstance
      })
      .catch((error) => {
        pluginsPacksServicePromise = null
        throw error
      })
  }
  return pluginsPacksServicePromise
}
async function runPluginCommand(...args) { return (await ensurePluginsPacksService()).runPluginCommand(...args) }
async function resolveGithubPlugin(...args) { return (await ensurePluginsPacksService()).resolveGithubPlugin(...args) }
async function resolvePluginInput(...args) { return (await ensurePluginsPacksService()).resolvePluginInput(...args) }
async function addPlugin(...args) { return (await ensurePluginsPacksService()).addPlugin(...args) }
async function removePlugin(...args) { return (await ensurePluginsPacksService()).removePlugin(...args) }
async function pluginCommandVersion(...args) { return (await ensurePluginsPacksService()).pluginCommandVersion(...args) }
async function runProfileInstall(...args) { return (await ensurePluginsPacksService()).runProfileInstall(...args) }
async function repairProfileDeps(...args) { return (await ensurePluginsPacksService()).repairProfileDeps(...args) }
async function packsPayload(...args) { return (await ensurePluginsPacksService()).packsPayload(...args) }
async function packPluginSelection(...args) { return (await ensurePluginsPacksService()).packPluginSelection(...args) }
async function githubJson(...args) { return (await ensurePluginsPacksService()).githubJson(...args) }
async function readMarketStats(...args) { return (await ensurePluginsPacksService()).readMarketStats(...args) }
async function marketEntries(...args) { return (await ensurePluginsPacksService()).marketEntries(...args) }
async function openPackSource(...args) { return (await ensurePluginsPacksService()).openPackSource(...args) }
async function prunePackInbox(...args) { return (await ensurePluginsPacksService()).prunePackInbox(...args) }
async function installDshVersion(...args) { return (await ensurePluginsPacksService()).install(...args) }

/**
 * 安装 dsh 版本的唯一入口（HTTP /api/install 与远程 core 回调都走这里；inner 仅供单测注入）。
 * - plugins-packs 的 install 只认它自己的 installing 锁，而且它在 await loadConfig() 之后才 setInstalling(ver)；
 *   这里在第一个 await 前同步置 pendingVersionInstall，让 cleanup / prune-store / optimize / uninstall / start
 *   在整个安装期间都能看到「正在安装 ver」，不会穿过那段窗口并发删目录或改 config.versions。
 * - 不能提前写 installing：plugins-packs 开头 `if (getInstalling()) throw` 会误报「正在安装」自己。
 * - 重复安装（pending、正在优化/安装占用 installing）直接拒绝；结束（成功/失败）在 finally 清掉自己的占位。
 */
export async function runVersionInstall(version, inner = installDshVersion) {
  if (pendingVersionInstall) throw new Error(`正在安装 ${pendingVersionInstall}`)
  if (installing) throw new Error(`正在安装 ${installing}`)
  if (optimizingVersion) throw new Error(optimizingMode === 'share' ? `正在将 ${optimizingVersion} 转为共享存储，请稍后再试` : `正在优化 ${optimizingVersion} 的依赖，请稍后再试`)
  if (cleanupState) throw new Error('正在清理旧版本，请稍后再试')
  const ver = safeVersion(version)
  pendingVersionInstall = ver
  try {
    return await inner(ver)
  } finally {
    if (pendingVersionInstall === ver) pendingVersionInstall = null
  }
}
async function install(version) {
  return runVersionInstall(version)
}

/** 把缺的桌面增强插件装进 profile：单个失败不拦住其他几个。 */
async function installDesktopEnhance(profile = PROFILE_NAME, version = '') {
  const wanted = desktopEnhanceMissing(profile)
  if (!wanted.length) return { installed: [], failed: [], missing: 0 }
  let ver = version
  if (!ver) {
    try {
      ver = await pluginCommandVersion(profile)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return { installed: [], failed: wanted.map((plugin) => ({ name: plugin.name, error: message })), missing: wanted.length }
    }
  }
  const installed = []
  const failed = []
  for (const plugin of wanted) {
    if (!versionAtLeast(ver, plugin.minDsh)) {
      failed.push({ name: plugin.name, error: `${plugin.label} 需要 dsh ${plugin.minDsh} 或更高版本` })
      continue
    }
    pushLog(`桌面增强：安装 ${plugin.label}（${plugin.name}）到 ${profile}`)
    try {
      await addPlugin(ver, `${plugin.name}@${plugin.spec}`, { profile })
      installed.push(plugin.name)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      failed.push({ name: plugin.name, error: message })
      pushLog(`桌面增强：${plugin.name} 安装失败：${message}`)
    }
  }
  return { installed, failed, missing: wanted.length }
}

// ---- 插件更新：查 registry 上的最新版本，按需升级 profile 里的包 ----
const pluginUpdateCache = { at: 0, data: null, profile: '' }
const PLUGIN_UPDATE_TTL = 60 * 1000
const PLUGIN_UPDATE_CONCURRENCY = 4

async function checkPluginUpdates({ force = false, profile = PROFILE_NAME } = {}) {
  profile = safeProfile(profile)
  const now = Date.now()
  const cacheKey = profileKey(profile)
  if (!force && pluginUpdateCache.profile === cacheKey && pluginUpdateCache.data && now - pluginUpdateCache.at < PLUGIN_UPDATE_TTL) return pluginUpdateCache.data
  const [{ listPlugins }, { listPackage }] = await Promise.all([loadPluginsModule(), loadRegistryModule()])
  const queue = listPlugins(profileDirOf(profile), { includeIcons: false }).plugins.filter((plugin) => !plugin.official)
  const result = {}
  await Promise.all(Array.from({ length: Math.min(PLUGIN_UPDATE_CONCURRENCY, queue.length) }, async () => {
    while (queue.length) {
      const plugin = queue.shift()
      try {
        const { versions, tags } = await listPackage(plugin.name)
        const latest = versions[0] || ''
        const parsed = latest && plugin.version ? cmpVer(parseVer(latest), parseVer(plugin.version)) : 0
        result[plugin.name] = { current: plugin.version, latest, latestTag: tags.latest || '', hasUpdate: parsed > 0 }
      } catch (error) {
        result[plugin.name] = {
          current: plugin.version,
          latest: '',
          hasUpdate: false,
          error: error instanceof Error ? error.message : String(error),
        }
      }
    }
  }))
  const data = { checkedAt: new Date().toISOString(), plugins: result }
  pluginUpdateCache.at = now
  pluginUpdateCache.profile = cacheKey
  pluginUpdateCache.data = data
  return data
}

/** 升一个插件到指定版本（缺省用最新版），升完回读磁盘确认版本真的换了。 */
async function updatePlugin(name, { latest = '', profile = PROFILE_NAME } = {}) {
  const { listPlugins } = await loadPluginsModule()
  profile = safeProfile(profile)
  const plugin = listPlugins(profileDirOf(profile), { includeIcons: false }).plugins.find((item) => item.name === name)
  if (!plugin) throw new Error(`这个配置里没有 ${name}`)
  if (plugin.official) throw new Error(`${name} 是官方组件，版本跟着 dsh 走，不单独更新`)
  const target = latest || (await checkPluginUpdates({ force: true, profile })).plugins[name]?.latest
  if (!target) throw new Error(`查不到 ${name} 的最新版本`)
  if (plugin.version && cmpVer(parseVer(target), parseVer(plugin.version)) <= 0) {
    return { name, from: plugin.version, to: plugin.version, changed: false }
  }
  pushLog(`更新插件 ${name}: ${plugin.version || '未知'} → ${target}`)
  await addPlugin(await pluginCommandVersion(profile), `${name}@${target}`, { profile })
  const after = listPlugins(profileDirOf(profile)).plugins.find((item) => item.name === name)
  if (after?.version !== target) {
    throw new Error(`${name} 装完是 ${after?.version || '未知'}，不是 ${target}（看终端日志；杀软拦截、store 异常都会这样）`)
  }
  pluginUpdateCache.at = 0
  return { name, from: plugin.version, to: after.version, changed: true }
}

/** 依次更新所有可更新的插件：单个失败不影响其它，最后如实汇总。 */
async function updateAllPlugins(profile = PROFILE_NAME) {
  const check = await checkPluginUpdates({ force: true, profile })
  const names = Object.entries(check.plugins).filter(([, info]) => info.hasUpdate).map(([name]) => name)
  const done = []
  const failed = []
  for (const name of names) {
    try {
      done.push(await updatePlugin(name, { latest: check.plugins[name].latest, profile }))
    } catch (error) {
      failed.push({ name, error: error instanceof Error ? error.message : String(error) })
    }
  }
  return { checked: names.length, done, failed }
}

/** npm 整理时会移动文件，启动准备和插件命令也必须纳入互斥，不能只看已启动的进程。 */
async function optimizeVersion(version) {
  const ver = safeVersion(version)
  // 共享存储（pnpm）版本不能跑 npm dedupe：顶层 node_modules 是符号链接，npm 会改坏 .pnpm 布局与硬链接。
  // typeof 兜底：optimize-version.test.mjs 会把本函数切片进没有 readInstallRecord 的沙箱。
  if (typeof readInstallRecord === 'function' && readInstallRecord(versionDir(ver))?.installer === 'pnpm') {
    throw new Error(`此版本（${ver}）使用共享存储（pnpm）安装，不需要也不能整理依赖`)
  }
  // pendingVersionInstall 是安装进入 plugins-packs 的 installing 锁之前的占位；typeof 兜底同 sandbox 切片。
  if (installing || (typeof pendingVersionInstall !== 'undefined' && pendingVersionInstall)
    || pluginBusy || startChains.size || startingProfiles.size
    || (typeof startingVersions !== 'undefined' && startingVersions.size)) throw new Error('正在安装或启动，请稍后再优化依赖')
  if (typeof uninstallingVersion !== 'undefined' && uninstallingVersion) throw new Error(`正在移除 ${uninstallingVersion}，请稍后再优化依赖`)
  // cleanupState 是本文件新加的模块级状态；用 typeof 兜底是因为 optimize-version.test.mjs 会把这段函数
  // 切片进沙箱单独执行，沙箱里没有这个变量。
  if (typeof cleanupState !== 'undefined' && cleanupState) throw new Error('正在清理旧版本，请稍后再优化依赖')
  if (instanceList().some(proc => proc.version === ver && proc.backend !== 'ssh' && proc.backend !== 'wsl' && !proc.remoteCore)) throw new Error('请先停止此版本的所有实例再优化依赖')
  revokeIdleInstanceLinks(link => link.version === ver)
  if (!isManaged(ver) || !existsSync(binPath(ver))) throw new Error('只能优化启动器管理的已安装版本')
  // 在第一次 await 前占住操作，避免其他窗口同时启动、卸载或切换版本目录。
  installing = optimizingVersion = ver
  optimizingMode = 'optimize'
  installProgress = { phase: 'optimize' }
  try {
    await emitState()
    emit('progress', installProgress)
    pushLog(`优化 ${ver} 的重复依赖`)
    const optimizeFn = typeof optimizeDependencies === 'function' ? optimizeDependencies : (await loadRegistryModule()).optimizeDependencies
    await optimizeFn(versionDir(ver), line => { if (line) pushLog(line) })
    if (!existsSync(binPath(ver))) throw new Error('整理后找不到官方入口 lib/bin.js')
    pushLog(`${ver} 依赖优化完成`)
    return { ok: true }
  } finally {
    if (typeof forgetNodeModulesStats === 'function') forgetNodeModulesStats(versionDir(ver))
    if (typeof forgetStoreStats === 'function') forgetStoreStats()
    installing = optimizingVersion = null
    optimizingMode = ''
    installProgress = null
    emit('progress', { phase: 'idle' })
    await emitState()
  }
}

/**
 * 把已安装的 npm 版本重新安装到 pnpm 共享存储。
 *
 * 不能先在 DATA/tmp 的暂存目录里装完再 rename 过来：pnpm 在 Windows 上创建的目录
 * 链接（node_modules 里的包与 .pnpm 之间）指向的是安装根目录的绝对路径，rename 之后
 * 还指向已不存在的暂存路径，最终整个版本的 lib/bin.js 都解析不到，版本会从列表里消失。
 * 所以必须把原目录先挪到备份，直接在最终版本目录里安装；失败时清掉装了一半的新目录，
 * 再把原 npm 目录原样搬回来，保证任何网络 / 构建脚本 / pnpm 错误都不让已有版本消失。
 */
async function defaultShareVersionInstall(ver, install = null) {
  const installFn = typeof install === 'function' ? install : (await loadRegistryModule()).installVersionSpec
  const dir = versionDir(ver)
  const backup = join(DATA, 'tmp', `npm-backup-${ver}-${process.pid}-${Date.now()}`)
  await mkdir(dirname(backup), { recursive: true })
  await rename(dir, backup)
  try {
    await mkdir(dir, { recursive: true })
    await installFn(dir, PKG, ver, (line, progress) => {
      if (line && !NOISY_LOG_RE.test(line)) pushLog(line)
      if (progress) {
        installProgress = progress
        emit('progress', progress)
      }
    }, {
      dataDir: DATA,
      installer: 'pnpm',
      onPnpmStoreTouched: () => {
        storePrunePending = true
        forgetStoreStats()
      },
    })
    // 校验必须在删除备份之前：哪怕安装器报成功，只要入口或记录不对就还能回滚。
    const installedBin = join(dir, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
    if (!existsSync(installedBin)) throw new Error('转换安装完成但找不到 node_modules/@deepseek-ai/dsh/lib/bin.js')
    if (readInstallRecord(dir)?.installer !== 'pnpm') throw new Error('转换安装后安装记录不是 pnpm')
  } catch (error) {
    storePrunePending = true
    forgetNodeModulesStats(dir)
    forgetStoreStats()
    await rm(dir, { recursive: true, force: true }).catch(() => {})
    try {
      await rename(backup, dir)
      pushLog(`转换失败，已恢复原版本 ${ver}`)
    } catch (restoreError) {
      const reason = restoreError instanceof Error ? restoreError.message : String(restoreError)
      throw new Error(`${error instanceof Error ? error.message : String(error)}（恢复原版本失败：${reason}；原版本备份在 ${backup}）`)
    }
    throw error
  }
  // 新版本已校验通过，再清掉旧 npm 目录与旧的编译缓存（路径相同但目录布局变了）。
  await rm(backup, { recursive: true, force: true }).catch(() => {})
  const cache = compileCacheDir(DATA, ver)
  if (cache) await rm(cache, { recursive: true, force: true }).catch(() => {})
}

/**
 * 把已有 npm 版本转为 pnpm 共享存储。与 optimizeVersion 共用同一把写操作锁与护栏，
 * 但需要联网重新安装依赖（原 npm tree 无法原地变成 pnpm store 硬链接）。
 */
async function convertVersionToPnpm(version, inner = defaultShareVersionInstall) {
  const ver = safeVersion(version)
  const record = readInstallRecord(versionDir(ver))
  if (record?.installer === 'pnpm') throw new Error(`此版本（${ver}）已经使用 pnpm 共享存储`)
  if (installing || pendingVersionInstall || pluginBusy || startChains.size || startingProfiles.size || startingVersions.size) {
    throw new Error('正在安装或启动，请稍后再转为共享存储')
  }
  if (uninstallingVersion) throw new Error(`正在移除 ${uninstallingVersion}，请稍后再转为共享存储`)
  if (cleanupState) throw new Error('正在清理旧版本，请稍后再转为共享存储')
  if (optimizingVersion) throw new Error(`正在处理 ${optimizingVersion} 的依赖，请稍后再试`)
  if (instanceList().some(proc => proc.version === ver && proc.backend !== 'ssh' && proc.backend !== 'wsl' && !proc.remoteCore)) throw new Error('请先停止此版本的所有实例再转为共享存储')
  revokeIdleInstanceLinks(link => link.version === ver)
  if (!isManaged(ver) || !existsSync(binPath(ver))) throw new Error('只能将启动器管理的已安装版本转为共享存储')
  const { checkPnpmInstallSupport } = await loadRegistryModule()
  const support = checkPnpmInstallSupport(ver, { dataDir: DATA })
  if (!support.ok) throw new Error(`不能转为共享存储：${support.reason.replace(/，改用 npm 安装$|，暂不走 pnpm，改用 npm 安装$/, '')}`)
  installing = optimizingVersion = ver
  optimizingMode = 'share'
  installProgress = { phase: 'resolve' }
  try {
    await emitState()
    emit('progress', installProgress)
    pushLog(`将 ${ver} 重新安装到 pnpm 共享存储`)
    await inner(ver)
    if (!existsSync(binPath(ver))) throw new Error('转换后找不到官方入口 lib/bin.js')
    pushLog(`${ver} 已转为 pnpm 共享存储`)
    return { ok: true, version: ver, installer: 'pnpm' }
  } finally {
    if (typeof forgetNodeModulesStats === 'function') forgetNodeModulesStats(versionDir(ver))
    if (typeof forgetStoreStats === 'function') forgetStoreStats()
    installing = optimizingVersion = null
    optimizingMode = ''
    installProgress = null
    emit('progress', { phase: 'idle' })
    await emitState()
  }
}

/** 等 dsh 退出的上限：正常 taskkill /F 是毫秒级，只有卡死的进程才会用满。 */
const STOP_EXIT_TIMEOUT_MS = 5000
/** 第一次终止没生效后的加时：再给这么久；还活着就报错，绝不静默丢掉跟踪记录。 */
const STOP_KILL_GRACE_MS = 3000
/** taskkill 本身可能挂起，两次命令等待都必须计入退出预算。 */
const STOP_COMMAND_TIMEOUT_MS = STOP_EXIT_TIMEOUT_MS + STOP_KILL_GRACE_MS
const STOP_SHUTDOWN_MARGIN_MS = 1000
const STOP_SHUTDOWN_TIMEOUT_MS = STOP_COMMAND_TIMEOUT_MS * 2 + STOP_EXIT_TIMEOUT_MS + STOP_KILL_GRACE_MS + STOP_SHUTDOWN_MARGIN_MS

/**
 * 等子进程真的退出（'exit' 事件），返回是否退出。
 *
 * 不能等 'close'：'close' 要等 stdout/stderr 两条**管道**关闭，而 dsh 拉起的插件、subprocess
 * 之类的孙进程会把它们继承下去。孙进程一旦脱离父进程（父进程先死），taskkill /T 按进程树
 * 也收不到它，管道就一直开着，'close' 能拖到几十秒甚至永远不来——可 dsh 自己（'exit'）早没了。
 * 原来 stop() 等 'close'，5 秒一到就删跟踪记录往下走，重启时旧进程可能还占着 profile 和端口，
 * 新的又起来了：这正是 #57 里「重启后连不上、随后插件文件被占用」的形状。
 */
function waitExit(child, timeoutMs) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true)
  return new Promise((resolve) => {
    let timer
    const onExit = () => {
      clearTimeout(timer)
      resolve(true)
    }
    timer = setTimeout(() => {
      child.removeListener('exit', onExit)
      resolve(false)
    }, timeoutMs)
    child.once('exit', onExit)
  })
}

/**
 * 终止一个实例进程（Windows 连整棵树）。
 * @returns {Promise<boolean>} 这次终止**动作**有没有执行成功；进程死没死要看 waitExit。
 *
 * 两处必须留神，都是踩过的坑：
 * - 必须等 taskkill 结束：fire-and-forget 的写法连它失败都看不见，进程活着一律当死了。
 * - 必须挂 'error'：spawn 找不到 taskkill 时（PATH 被改、精简系统），没挂监听的 ChildProcess
 *   会抛未捕获的 'error'，把管理服务自己打死。
 * 退出码 0 才算杀掉。别把 128 当「进程已经不在了」放过去：调试 #57 时见过 taskkill 明确
 * 打印「could not be terminated」也返回 128，这时候等 5 秒再补一刀，白白拖着重启。非 0
 * 一律当没杀动，立刻退回到 Node 自己的 kill——Windows 上就是 TerminateProcess，只收这一个
 * 进程（子进程收不到，所以 taskkill 仍是主路径，fallback 只是别让主进程活在那儿）。
 */
async function killTree(pid, child, force = true) {
  if (!pid) return false
  if (process.platform === 'win32') {
    const killed = await new Promise((resolve) => {
      let done = false
      let timer
      const finish = (value) => {
        if (done) return
        done = true
        clearTimeout(timer)
        resolve(value)
      }
      let task
      try {
        task = spawn('taskkill', ['/pid', String(pid), '/T', ...(force ? ['/F'] : [])], {
          stdio: 'ignore',
          windowsHide: true,
        })
      } catch {
        return finish(false)
      }
      // taskkill 自己也可能挂住（比如卡在别的句柄上），别让它拖住收尾
      timer = setTimeout(() => finish(false), STOP_COMMAND_TIMEOUT_MS)
      task.on('error', () => finish(false))
      task.on('exit', (code) => finish(code === 0))
    })
    if (killed) return true
    try {
      return child ? child.kill('SIGKILL') : false
    } catch {
      return false
    }
  }
  try {
    process.kill(pid, force ? 'SIGKILL' : 'SIGTERM')
    return true
  } catch (error) {
    // 进程已经没了：目的达到
    return error?.code === 'ESRCH'
  }
}

/**
 * 让一个实例进程真的退出：先请它自己优雅关闭（插件 dispose / 临时目录清理），超时没退再强制结束。
 * @returns {Promise<boolean>} 是否已确认退出（等不到就是没退出，调用方不能当它死了）
 */
async function terminateProcess(proc) {
  const label = `${proc.version}/${proc.profile}`
  // 远端 core 起的实例没有本地 child：把停止请求转发给 core。
  if (proc.remoteCore) return stopRemoteCoreInstance(proc)
  // WSL 实例：先让 Linux 侧的脚本按 pidfile 收掉 dsh 本体，再杀 wsl.exe 这扇门。
  // 只杀 wsl.exe 会把 dsh 留在 WSL 里继续占端口，下一次启动就撞 EADDRINUSE。
  if (proc.backend === 'wsl') {
    try {
      const result = await stopWslInstance({ distro: proc.distro, user: proc.wslUser || '', instanceId: proc.instanceId, port: proc.wslPort })
      if (!result.ok) pushLog(`${label}：WSL 侧停止脚本返回非零（${String(result.stderr || '').trim() || '无输出'}）`)
    } catch (error) {
      pushLog(`${label}：WSL 侧停止失败：${error instanceof Error ? error.message : error}`)
    }
  }
  if (!proc.child?.pid) return true
  // Windows 没有能从外面投递的「温和终止」：taskkill 不带 /F 只是发 WM_CLOSE，对控制台进程
  // 约等于不生效；process.kill(pid, 'SIGTERM') 更是直接 TerminateProcess，dsh 的 SIGTERM
  // 处理器（profile-boot → fiber.dispose）走不到，插件 dispose 里的临时目录清理不会执行。
  // 所以先走已鉴权的实例管道请 preload 在进程内触发同一个监听器（#145），等它自己退出；
  // 管道还没连上、或者超时没退，再退回 taskkill /T /F 强杀进程树。
  if (process.platform === 'win32') {
    if (proc.instanceLink?.requestShutdown?.(proc.child)) {
      if (await waitExit(proc.child, STOP_EXIT_TIMEOUT_MS)) {
        proc.instanceLink?.disconnect(proc.child)
        return true
      }
      pushLog(`${label}（PID ${proc.child.pid}）收到停止请求后 ${STOP_EXIT_TIMEOUT_MS / 1000} 秒仍未退出，强制终止`)
    }
    try {
      await killTree(proc.child.pid, proc.child, true)
    } finally {
      // 必须先让 Windows taskkill /T 找到活根及后代，再允许断管道触发 preload 的退出兜底。
      proc.instanceLink?.disconnect(proc.child)
    }
    if (await waitExit(proc.child, STOP_KILL_GRACE_MS)) return true
    pushLog(`${label}（PID ${proc.child.pid}）强制终止后仍未退出`)
    return false
  }
  // POSIX 先 SIGTERM，给它体面退出的机会，再升级到 SIGKILL。
  try {
    await killTree(proc.child.pid, proc.child, false)
  } finally {
    proc.instanceLink?.disconnect(proc.child)
  }
  if (await waitExit(proc.child, STOP_EXIT_TIMEOUT_MS)) return true
  pushLog(`${label}（PID ${proc.child.pid}）收到终止信号后 ${STOP_EXIT_TIMEOUT_MS / 1000} 秒仍未退出，强制终止`)
  await killTree(proc.child.pid, proc.child, true)
  if (await waitExit(proc.child, STOP_KILL_GRACE_MS)) return true
  pushLog(`${label}（PID ${proc.child.pid}）强制终止后仍未退出`)
  return false
}

/**
 * 任务通知：实例启动失败 / 意外退出。文案由外壳按当前语言拼（外壳知道 lang，
 * 也掌管 Notification 与提示音开关），这里只给结构化事实。
 */
function notifyInstance(kind, proc, extra = {}) {
  if (shuttingDown) return
  try {
    host.notify({ kind, name: launchNameOf(proc), version: proc.version, profile: proc.profile, ...extra })
  } catch { /* 通知失败不能影响实例本身 */ }
}

function attachProcess(version, profile, child, diagnosticContext, instanceLink, options = {}) {
  const key = instanceKey(version, profile)
  let ready
  const proc = {
    key,
    version,
    profile,
    home: homeDir(),
    child,
    instanceLink,
    status: 'starting',
    startupPhase: 'launching',
    url: null,
    tail: [],
    diagnosis: createStartupDiagnosis(diagnosticContext, line => redact(line, secretValues)),
    diagnosticWarning: null,
    diagnosticTimer: null,
    diagnosticContext,
    exit: null,
    startedAt: Date.now(),
    ready: new Promise((resolve) => { ready = resolve }),
  }
  instances.set(key, proc)
  // 一个组合一个实例，日志里要能看出是哪一行是哪台在说话（多开时尤其）
  const tag = `[${version}/${profile}] `
  const scheduleDiagnosis = () => {
    if (proc.status === 'running' && !proc.diagnosticTimer) {
      // 按输出批次发布，普通日志不刷新诊断；实例退出时取消，不能污染下一次启动。
      proc.diagnosticTimer = setTimeout(() => {
        proc.diagnosticTimer = null
        if (instances.get(key) !== proc) {
          return
        }
        const report = proc.diagnosis.report()
        if (!report.failed.length && !report.waiting.length && !report.rejected.length && !report.skipped.entries.length && !report.advice.length) {
          return
        }
        proc.diagnosticWarning = {
          at: Date.now(), version, profile, home: proc.home,
          message: report.failed.length || report.rejected.length
            ? '实例仍在运行，但日志报告插件异常'
            : '实例仍在运行，插件仍在等待或有跳过记录',
          diagnosis: report,
          binding: bindDiagnosis(diagnosticContext, report),
        }
        void emitState()
      }, DIAGNOSIS_UPDATE_DELAY)
    }
  }
  const onLine = (line) => {
    // 首个输出时间：等待就绪那一段里，从 spawn 到第一行之间通常是 Node 启动与依赖解析
    if (!proc.firstOutputAt) proc.firstOutputAt = performance.now()
    if (proc.diagnosis.addLine(line)) {
      scheduleDiagnosis()
    }
    // 启动阶段只做粗粒度推断给界面看（不透出日志原文，日志里可能有 token）。
    // 插件不兼容 / 跳过 bundle 的行不算阶段：0.2.2-rc.1 起这类行在首个输出里就出现（并行做的
    // 兼容性校验），拿它当「校验依赖」会把十几秒的启动过程整段标错。阶段只认两个：首行前 launching，之后 loading。
    if (proc.status === 'starting' && proc.startupPhase === 'launching') {
      proc.startupPhase = 'loading'
    }
    if (line.trim()) {
      // tail 会进失败报告；和落盘日志一样，不能把 dsh web 的真 token 带出去。
      proc.tail.push(line.replace(/([?&]token=)[^\s&]+/g, '$1***'))
      if (proc.tail.length > 200) proc.tail.shift()
    }
    pushLog(`${tag}${line.replace(/([?&]token=)[^\s&]+/g, '$1***')}`)
    const match = line.match(READY_RE)
    if (match && instances.get(key) === proc && proc.status !== 'stopping' && proc.url !== match[1]) {
      proc.url = match[1]
      proc.status = 'running'
      if (typeof clearFailureFor === 'function') clearFailureFor(version, profile, proc.home)
      scheduleDiagnosis()
      proc.readyAt = performance.now()
      ready()
      // 正常启动不发通知：用户点了启动就有进度页和窗口，再响一声只是噪音。
      // 只有失败 / 意外退出（下面那条）才值得打断。
      emitState()
      void openLanProxy(proc, tag)
      // 一些单测只抽 attachProcess 这一段在 vm 里跑，顶层的 watcher 不在上下文里。
      if (typeof accountLoginWatcher !== 'undefined') accountLoginWatcher.watch(proc)
      if (typeof remoteAccess !== 'undefined' && remoteAccess && typeof remoteInstanceKey === 'function') {
        remoteAccess.clearInstanceCookies(remoteInstanceKey(proc))
      }
    }
  }
  // 管道的 chunk 没有行/UTF-8 边界；逐块 split 会截断中文、错误码，甚至整个就绪 URL。
  // wsl.exe 这扇门自己的报错是 UTF-16LE（发行版不存在、虚拟机起不来），按 UTF-8 切行就成了乱码，
  // 而启动进度页和失败报告显示的正是这几行：WSL 的输出先过一道按块识别编码的解码。
  const readers = [child.stdout, child.stderr].map((input) => createInterface({
    input: options.wslOutput ? wslTextStream(input) : input,
    crlfDelay: Infinity,
  }).on('line', onLine))
  // 进程退出时管道里可能还有最后几行没读完（失败前的错误行往往就是最后一行）。
  // 等两条输出流都 close 再收尾，最多等 200ms：既不让诊断尾部丢行，也不被孙进程拖住。
  let readersClosed = 0
  const streamsDone = new Promise((resolve) => {
    for (const reader of readers) {
      reader.on('close', () => {
        readersClosed += 1
        if (readersClosed === readers.length) resolve()
      })
    }
  })
  child.on('exit', async (code, signal) => {
    await Promise.race([streamsDone, new Promise((resolve) => setTimeout(resolve, 200))])
    clearTimeout(proc.diagnosticTimer)
    proc.diagnosticTimer = null
    proc.exit = { code, signal }
    void closeLanProxy(proc)
    if (typeof remoteAccess !== 'undefined' && remoteAccess && typeof remoteInstanceKey === 'function') {
      remoteAccess.clearInstanceCookies(remoteInstanceKey(proc))
    }
    instanceLink?.exited(child)
    ready()
    pushLog(`${tag}已退出 code=${code ?? '-'} signal=${signal ?? '-'}`)
    // 没拿到就绪地址 = 启动失败；用户主动停止（stopping）不打扰
    if (proc.status !== 'stopping') {
      notifyInstance(proc.url ? 'exited' : 'failed', proc, { code, signal })
      if (!proc.url || (code !== 0 && code !== null) || Boolean(signal)) {
        const report = proc.diagnosis?.report ? proc.diagnosis.report() : undefined
        const exitReason = signal ? `信号 ${signal}` : (code !== null && code !== undefined ? `退出码 ${code}` : '意外退出')
        const crashFailure = {
          at: Date.now(),
          version,
          profile,
          home: proc.home,
          message: proc.url ? `${version}/${profile} 意外退出（${exitReason}）` : `${version}/${profile} 启动失败`,
          exit: proc.exit,
          tail: (proc.tail || []).slice(-120),
          ...(report ? { diagnosis: report } : {}),
          ...(report && typeof bindDiagnosis === 'function' ? { binding: bindDiagnosis(diagnosticContext, report) } : {}),
        }
        if (typeof recordFailure === 'function') recordFailure(crashFailure)
        else if (typeof lastFailure !== 'undefined') lastFailure = crashFailure
      }
    }
    if (instances.get(key)?.child === child) {
      instances.delete(key)
      lastHealth = null
    }
    emitState()
  })
  return proc
}

/** 局域网端口 → 当前持有代理的实例（同一端口同时只能有一份代理）。 */
const lanProxyOwners = new Map()

/**
 * 局域网模式下给一个已就绪的实例起代理（lan-proxy.js）：局域网 IP + dsh 的同一端口 → 127.0.0.1。
 * 局域网 IP 在这一刻取（换网络后重启实例才跟上）。起不来只丢局域网这一路：dsh 本身照常可用，
 * 原因写进日志并挂在实例上给页面显示。自重启的继任进程会再走一次这里，所以按地址幂等。
 */
async function openLanProxy(proc, tag) {
  if (!lanBindActive()) return
  const { pickLanAddress, startLanProxy } = await loadLanProxyModule()
  const port = urlPortOf(proc.url)
  const lanHost = pickLanAddress()
  if (proc.lanProxy?.port === port && proc.lanProxy.lanHost === lanHost) return
  await closeLanProxy(proc)
  // 自重启：继任进程可能先打出就绪行，前任的退出回调还在等输出流（最多 200ms），
  // 它的代理仍占着同一个局域网端口——由继任者接手，否则这里会撞 EADDRINUSE
  const previous = lanProxyOwners.get(port)
  if (previous && previous !== proc) await closeLanProxy(previous)
  if (!lanHost) {
    // 页面按 code 拼当前语言的文案，这里只给事实；日志照旧写中文
    proc.lanError = { code: 'no-address' }
    pushLog(`${tag}没有找到可用的局域网 IPv4 地址，这次只能本机访问`)
    void emitState()
    return
  }
  try {
    const proxy = await startLanProxy({ lanHost, port, onError: message => pushLog(`${tag}局域网代理：${message}`) })
    // 等监听的这段时间里实例可能已经退出或换了地址：迟到的代理直接关掉
    if (proc.exit || instances.get(proc.key) !== proc || urlPortOf(proc.url) !== port) {
      await proxy.close()
      return
    }
    proc.lanProxy = proxy
    proc.lanError = null
    lanProxyOwners.set(port, proc)
    pushLog(`${tag}局域网访问 http://${lanHost}:${port}/ → 127.0.0.1:${port}`)
  } catch (error) {
    const address = `${lanHost}:${port}`
    proc.lanError = { code: error?.code === 'EADDRINUSE' ? 'in-use' : 'listen', address }
    pushLog(error?.code === 'EADDRINUSE'
      ? `${tag}局域网地址 ${address} 已被占用（远程访问插件的「局域网访问」开着时会占这个地址，请关掉它）`
      : `${tag}局域网代理没能监听 ${address}：${error?.message || error}`)
  }
  void emitState()
}

/** 实例退出（停止 / 重启 / 崩溃）时把它的局域网代理一起关掉。 */
async function closeLanProxy(proc) {
  const proxy = proc.lanProxy
  proc.lanProxy = null
  if (!proxy) return
  if (lanProxyOwners.get(proxy.port) === proc) lanProxyOwners.delete(proxy.port)
  await proxy.close().catch(() => {})
}

async function waitUntilReady(proc, version) {
  const label = `${version}/${proc.profile}`
  const cancelIfRequested = () => {
    const message = typeof startupCancelMessage === 'function'
      ? startupCancelMessage(proc)
      : (proc?.status === 'stopping' ? '实例已请求停止，取消启动' : '')
    if (!message) return
    if (typeof createStartupCancelledError === 'function') throw createStartupCancelledError(message)
    const error = new Error(message)
    error.code = 'STARTUP_CANCELLED'
    throw error
  }
  cancelIfRequested()
  if (proc.status === 'starting') {
    if (instances.get(proc.key) !== proc) {
      cancelIfRequested()
      throw new Error(`${label} 启动失败`)
    }
    let timer
    try {
      // 已经有 stdout 就绪事件，无需再为每次启动额外等一轮 200ms 轮询。
      await Promise.race([proc.ready, new Promise((_, reject) => {
        timer = setTimeout(() => {
          // 起不来就别留活口：先报错，终止在后台升级（卡住的进程会走强制终止，不然跟踪
          // 记录会永远停在「启动中」）。
          void terminateProcess(proc).then((gone) => {
            if (!gone) pushLog(`${label}（PID ${proc.child.pid}）启动超时后仍未退出`)
          })
          reject(new Error(`${label} 启动超时`))
        }, START_TIMEOUT_MS)
      })])
    } finally { clearTimeout(timer) }
  }
  // 用户停止启动时子进程会退出并唤醒 ready：这是取消，不是「启动失败」。
  cancelIfRequested()
  if (!proc.url) throw new Error(`${label} 启动失败`)
  return { url: proc.url }
}

/**
 * 页面自检：按浏览器的方式抓一次 app 页面（token 换 cookie），校验页面入口可达并按需探测
 * 客户端插件包。日常启动默认走轻量入口探测（`bundles: false`），避免同时拉取 105+ 个
 * 20MB+ 客户端 bundle 抢占首屏带宽或把后台实例内存提前撑大；诊断/全量自检时开启有限并发（≤6）。
 * @returns {{origin: string, total: number, ok: number, failed: Array<{url: string, status: number, error?: string}>, entryOk?: boolean, entryStatus?: number, lightweight?: boolean}}
 */
export async function checkWebPage(origin, token, options = {}) {
  const base = String(origin).replace(/\/+$/, '')
  const bundles = options.bundles !== false
  const concurrency = Math.max(1, Math.min(6, Math.floor(Number(options.concurrency) || 6)))
  const first = await fetch(`${base}/?token=${encodeURIComponent(token)}`, {
    redirect: 'manual',
    signal: AbortSignal.timeout(30000), // 刚就绪时 dsh 还在合成客户端插件包，8 秒经常回不来
  })
  const cookie = (first.headers.getSetCookie?.() || []).map((item) => item.split(';')[0]).join('; ')
  const headers = cookie ? { cookie } : {}
  const page = await fetch(`${base}/`, { headers, signal: AbortSignal.timeout(15000) })
  const html = await page.text()
  const urls = pageBundleUrls(html)
  if (!bundles) {
    return {
      origin: base,
      total: urls.length,
      ok: page.ok ? urls.length : 0,
      failed: page.ok ? [] : [{ url: '/', status: page.status }],
      entryOk: page.ok,
      entryStatus: page.status,
      lightweight: true,
    }
  }
  const failedSlots = new Array(urls.length)
  let ok = 0
  let cursor = 0
  const workers = Array.from({ length: Math.min(concurrency, urls.length) }, async () => {
    while (cursor < urls.length) {
      const index = cursor
      cursor += 1
      const url = urls[index]
      try {
        const res = await fetch(`${base}${url}`, { headers, signal: AbortSignal.timeout(30000) })
        // 自检只需要确认完整下载成功，不解析脚本；大 bundle 逐块丢弃，避免每个实例都再攒一份。
        if (res.body) for await (const _chunk of res.body) { /* 读完仍能发现中途断开的响应 */ }
        if (res.status === 200) ok += 1
        else failedSlots[index] = { url, status: res.status }
      } catch (error) {
        failedSlots[index] = { url, status: 0, error: error instanceof Error ? error.message : String(error) }
      }
    }
  })
  await Promise.all(workers)
  return { origin: base, total: urls.length, ok, failed: failedSlots.filter(Boolean) }
}

/**
 * 启动 CPU 账本：正常启动时由 perf/plugin-profile.mjs 在启动窗口内采样写入，这里只读。
 * 记录不存在时返回 missing，页面据此显示「重启一次后再看」。
 */
/** 体检报告有效期（7 天）：常规启动无报告或过期/插件清单更新时才启用采样，平时免除 Profiler 与 ESM 钩子开销。 */
const PLUGIN_PROFILE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
const pendingPluginProfileRefresh = new Set()

export function requestPluginProfileRefresh(version, profile = PROFILE_NAME) {
  pendingPluginProfileRefresh.add(`${version}@${profile}`)
}

/** 判断本次启动是否需要启用 perf/plugin-profile.mjs（按需采集，日常多开不常驻采样）。 */
export function shouldEnablePluginProfile(version, profile = PROFILE_NAME, options = {}) {
  const env = options.env || process.env
  if (options.force === true) return true
  const flag = String(env?.DSH_PLUGIN_PROFILE ?? '').trim()
  if (flag === '0') return false
  if (flag === '1') return true
  const key = `${version}@${profile}`
  if (pendingPluginProfileRefresh.has(key)) return true
  const reportFile = options.reportFile || pluginProfileFile(version, profile)
  let reportStat
  try {
    reportStat = statSync(reportFile)
  } catch {
    return true
  }
  if (!reportStat.isFile() || reportStat.size <= 0) return true
  const now = typeof options.now === 'function' ? options.now() : Date.now()
  const maxAgeMs = options.maxAgeMs ?? PLUGIN_PROFILE_MAX_AGE_MS
  if (now - reportStat.mtimeMs >= maxAgeMs) return true
  const dir = options.profileDir || profileDirOf(profile)
  for (const name of ['package.json', 'cordis.patch.yml']) {
    try {
      const cfgStat = statSync(join(dir, name))
      if (cfgStat.mtimeMs > reportStat.mtimeMs) return true
    } catch { /* 文件不存在说明无此配置 */ }
  }
  return false
}

/** 和 perf/plugin-profile.mjs 的 reportFileName 同一套规则（那边被注入 dsh，不从这里 import）。 */
function pluginProfileFile(version, profile) {
  const name = `${version}@${profile}`.replace(/[^0-9A-Za-z@._-]/gu, (char) =>
    [...Buffer.from(char, 'utf8')].map((byte) => `%${byte.toString(16).toUpperCase().padStart(2, '0')}`).join(''))
  return join(APP_DIR, 'plugin-profile', `${name}.json`)
}

async function pluginProfileReport(version, profile) {
  const file = pluginProfileFile(version, profile)
  try {
    const report = JSON.parse(await readFile(file, 'utf8'))
    return { ...report, file }
  } catch {
    return { version, profile, missing: true, packages: [], native: [], entries: [] }
  }
}

/**
 * 从 app 页面 HTML 里挑出客户端插件包的地址。
 *
 * dsh 0.1.7 起页面里写的是**相对地址**（`plugins/…`，没有前导斜杠），0.1.6 及以前是
 * `/plugins/…`。只认绝对地址的话，0.1.7 上会一条都抓不到，然后自检报「0 个全部正常」——
 * 既没检到东西、又盖住了真正的加载失败（issue #24 的附带发现）。两种都认，统一成绝对路径。
 * @returns {string[]} 去重后的绝对路径
 */
export function pageBundleUrls(html) {
  const urls = new Set()
  for (const match of String(html).matchAll(/(?:^|["'\s(=,])(\.?\/?plugins\/[^"'\s<>)]+)/gm)) {
    const raw = match[1].replaceAll('&amp;', '&')
    urls.add(raw.startsWith('/') ? raw : `/${raw.replace(/^\.\//, '')}`)
  }
  return [...urls]
}

const pendingSelfCheckTimers = new Set()

function clearPendingSelfChecks() {
  for (const timer of pendingSelfCheckTimers) clearTimeout(timer)
  pendingSelfCheckTimers.clear()
}

/** 延迟执行轻量入口页探测（默认 3s，不与首屏抢带宽；诊断或显式开关才拉全量 bundle）。 */
function scheduleSelfCheckPage(url, version, proc = null, options = {}) {
  const delayMs = options.delayMs ?? Math.max(0, Number(process.env.DSH_SELFCHECK_DELAY_MS ?? 3000) || 0)
  const run = () => {
    if (shuttingDown) return
    if (proc && (instances.get(proc.key) !== proc || proc.status !== 'running')) return
    void selfCheckPage(url, version, options)
  }
  if (delayMs === 0) {
    run()
    return null
  }
  const timer = setTimeout(() => {
    pendingSelfCheckTimers.delete(timer)
    run()
  }, delayMs)
  timer.unref?.()
  pendingSelfCheckTimers.add(timer)
  return timer
}

/** 启动成功后异步自检并把结论写进状态（失败不影响运行中的实例）。 */
async function selfCheckPage(url, version, options = {}) {
  const match = /^http:\/\/127\.0\.0\.1:(\d+)\/\?token=(\S+)/.exec(String(url || ''))
  if (!match) return
  const bundles = options.bundles ?? (process.env.DSH_SELFCHECK_BUNDLES === '1')
  try {
    const result = await checkWebPage(`http://127.0.0.1:${match[1]}`, match[2], {
      bundles,
      concurrency: options.concurrency ?? 6,
    })
    lastHealth = {
      at: Date.now(),
      version,
      url,
      total: result.total,
      ok: result.ok,
      failed: result.failed.slice(0, 8),
      ...(result.lightweight ? { lightweight: true } : {}),
    }
    if (result.lightweight) {
      if (!result.entryOk) {
        pushLog(`页面自检：入口页 HTTP ${result.entryStatus || '-'}`)
      } else if (result.total === 0) {
        pushLog('页面自检：没在页面里找到客户端插件包引用（dsh 可能换了引用方式），这次没得出结论')
      } else {
        pushLog(`页面自检：入口页可达（发现 ${result.total} 个客户端插件包引用，已跳过全量拉取）`)
      }
    } else if (result.total === 0) {
      // 一条都没抓到＝这次自检没得出结论，别写成「0 个全部正常」骗自己（dsh 换过引用方式）
      pushLog('页面自检：没在页面里找到客户端插件包引用（dsh 可能换了引用方式），这次没得出结论')
    } else if (result.failed.length) {
      pushLog(`页面自检：${result.ok}/${result.total} 个客户端插件包正常，${result.failed.length} 个失败`)
      for (const item of result.failed.slice(0, 5)) pushLog(`[自检] HTTP ${item.status || '-'} ${item.url.slice(0, 160)}`)
    } else {
      pushLog(`页面自检：${result.total} 个客户端插件包全部正常`)
    }
    await emitState()
  } catch (error) {
    pushLog(`页面自检没跑成：${error instanceof Error ? error.message : error}`)
  }
}

/** 起一个 web 子进程并等到它打印就绪 URL；失败时把子进程输出尾巴留给 AI 当证据。 */
async function bootOnce(ver, prof, onStarted) {
  const startedAt = performance.now()
  await mkdir(homeDir(), { recursive: true })
  if (typeof launchIsRemote === 'function' && !launchIsRemote()
    && typeof existsSync === 'function'
    && typeof profileSkillsDir === 'function'
    && existsSync(profileSkillsDir(homeDir(), prof))) {
    // 技能根登记失败不阻断启动。此处原先没有捕获，无法删除的只读文件（git 的
    // objects/pack/*）会把异常抛到 startWithRepair 的 catch，使启动在 spawn 之前失败。
    // 现在同步只写 profile 补丁层的 customSkillDirs，失败时沿用上一份继续启动。
    await loadSkillsModule().catch(() => {})
    try {
      syncProfileSkills(homeDir(), prof)
    } catch (error) {
      pushLog(`技能同步失败，继续用上一份副本启动：${error instanceof Error ? error.message : error}`)
    }
  }
  let disableReusedPort = false
  for (let reuseAttempt = 0; reuseAttempt < 2; reuseAttempt += 1) {
    const alongside = instances.size > 0
    const pinned = pinnedPort(ver, prof)
    const automatic = remembersAutoPort(prof, pinned)
    const remembered = automatic && !disableReusedPort ? await rememberedPort(ver, prof) : { port: 0, key: '' }
    const reused = remembered.port
    // 从认领自动端口起全程包进 try/finally，防止 waitUntilReady 之前的任何早退泄漏 claimedAutoPorts
    try {
      if (pinned && !(await portAvailable(pinned))) {
        // 只说问题、不拦着：占着它的可能是用户马上要关掉的东西，也可能只是 Windows 的
        // TIME_WAIT。真起不来时下面那条 catch 会把话说清楚。
        pushLog(`固定端口 ${pinned} 现在被占用，这次启动多半会失败`)
      }
      pushLog(`启动 ${ver} · 配置 ${prof}${lanBindActive() ? ' · Web 绑定 局域网（dsh 仍绑 127.0.0.1，局域网经启动器代理）' : ''}${pinned ? ` · 固定端口 ${pinned}` : ''}${alongside ? '（与已在跑的实例并存）' : ''}`)
      if (reused) {
        pushLog(remembered.key === `${ver}@${prof}`
          ? `复用自动端口：${ver}@${prof} → ${reused}`
          : `复用自动端口：${remembered.key} → ${reused}（沿用换版本前的端口，页面里的本地状态才留得住）`)
      }
      assertStartupActive()
      if (typeof loadDiagnosisModules === 'function') await loadDiagnosisModules()
      const diagnosticContext = {
        attemptId: randomBytes(16).toString('hex'),
        version: ver,
        profile: prof,
        home: homeDir(),
        fingerprint: profileFingerprint(homeDir(), prof),
      }
      const key = instanceKey(ver, prof)
      if (instanceLinks.get(key)?.pending().length) throw new Error('仍有重启中的实例，请先停止这个配置的实例')
      instanceLinks.get(key)?.revoke()
      const home = homeDir()
      const makeInstanceLink = typeof createInstanceLink === 'function'
        ? createInstanceLink
        : (await import('./instance-link.js')).createInstanceLink
      const instanceLink = await makeInstanceLink({
        entry: bootEntry(ver, prof), profile: prof, profileArgIndex: bootEntry(ver, prof) === RESERVED_BOOT ? 1 : 0, timeoutMs: START_TIMEOUT_MS,
        onDispose: () => { if (instanceLinks.get(key) === instanceLink) instanceLinks.delete(key) },
        onSuccessor: child => launchScope.run({ home }, () => {
          if (instanceLinks.get(key) !== instanceLink || shuttingDown) { child.kill('SIGKILL'); return }
          const successor = attachProcess(ver, prof, child, diagnosticContext, instanceLink)
          void emitState()
          void waitUntilReady(successor, ver).then(async ({ url }) => {
            if (automatic) await rememberAutoPort(ver, prof, url)
            lastHealth = null
            await emitState()
          }).catch(error => pushLog(error.message))
        }),
      })
      Object.assign(instanceLink, { home, version: ver, profile: prof })
      instanceLinks.set(key, instanceLink)
      let child
      try {
        assertStartupActive()
        const enableProfile = typeof shouldEnablePluginProfile === 'function' ? shouldEnablePluginProfile(ver, prof) : true
        if (enableProfile && typeof pendingPluginProfileRefresh !== 'undefined') pendingPluginProfileRefresh.delete(`${ver}@${prof}`)
        child = spawnDsh(ver, bootArgs(prof, pinned || reused), prof, { diagnosticContext, pluginProfile: enableProfile, instanceLink })
      } catch (error) { instanceLink.revoke(); throw error }
      instanceLink.bind(child)
      const spawnAt = performance.now()
      const proc = attachProcess(ver, prof, child, diagnosticContext, instanceLink)
      onStarted?.(proc)
      await emitState()
      try {
        const result = await waitUntilReady(proc, ver)
        if (automatic) await rememberAutoPort(ver, prof, result.url)
        // 分清启动器准备、子进程输出就绪地址、管理器确认三段，避免把地址可用误当成会话首屏。
        const readyAt = proc.readyAt || performance.now()
        proc.startupMs = Math.round(readyAt - spawnAt)
        const confirmedAt = performance.now()
        const prepareMs = Math.round(spawnAt - startedAt)
        const readyMs = Math.round(readyAt - spawnAt)
        const confirmMs = Math.round(confirmedAt - readyAt)
        const launchId = launchScope.getStore()?.launchId
        const runAt = Date.now()
        recordLaunchRun(launchId, {
          at: runAt,
          version: ver,
          profile: prof,
          totalMs: Math.round(confirmedAt - startedAt),
          prepareMs,
          readyMs,
          confirmMs,
          firstOutputMs: proc.firstOutputAt ? Math.round(proc.firstOutputAt - spawnAt) : null,
          // RSS 异步采样后回填，不让同步 tasklist 把每次启动的返回拖慢 500ms
          startupRssMB: null,
        })
        if (launchId && proc.child?.pid) {
          void readProcessRssMB(proc.child.pid).then((rss) => patchLaunchRunRss(launchId, runAt, rss))
        }
        pushLog(`启动耗时 ${ver}/${prof}：准备 ${prepareMs}ms，子进程就绪地址 ${readyMs}ms，确认 ${confirmMs}ms，总计 ${Math.round(confirmedAt - startedAt)}ms`)
        // 钉了端口却没落到上面（额外参数里另有 --port，或 dsh 自己顺延了）：如实说一句，
        // 否则用户以为存下来的地址还有效
        if (pinned && urlPortOf(result.url) !== pinned) {
          pushLog(`固定端口 ${pinned} 没拿到，这次落在 ${String(result.url).replace(/([?&]token=)[^\s&]+/g, '$1***')}`)
        }
        lastHealth = null
        // 若子进程在 rememberAutoPort 写盘期间已发生运行期崩溃，不能清掉刚刚落盘的崩溃记录
        if (!proc.exit) {
          if (typeof clearFailureFor === 'function') clearFailureFor(ver, prof, homeDir())
          else if (failureIsFor(ver, prof)) lastFailure = null
        }
        await emitState()
        if (typeof scheduleSelfCheckPage === 'function') scheduleSelfCheckPage(result.url, ver, proc)
        else void selfCheckPage(result.url, ver)
        return result
      } catch (error) {
        // 取消启动不记失败：否则进度页和首页会挂上「启动失败」与退出码。
        const cancelled = typeof startupCancellation === 'function' ? startupCancellation(error, proc) : null
        if (cancelled) throw cancelled
        const conflict = (pinned || reused) && typeof describePortConflict === 'function'
          ? describePortConflict(pinned || reused, proc)
          : ''
        if (conflict && !pinned && reused && reuseAttempt === 0) {
          if (!proc.exit && proc.child && typeof terminateProcess === 'function') {
            await terminateProcess(proc).catch(() => {})
          }
          if (typeof forgetAutoPort === 'function') await forgetAutoPort(ver, prof, reused, remembered.key)
          pushLog(`自动复用端口 ${reused} 发生冲突（${conflict}），已清除失效端口记忆并回退 --port 0 重试`)
          disableReusedPort = true
          continue
        }
        const failure = {
          at: Date.now(),
          version: ver,
          profile: prof,
          home: homeDir(),
          message: conflict || (error instanceof Error ? error.message : String(error)),
          exit: proc.exit,
          tail: (proc.tail || []).slice(-120),
          diagnosis: proc.diagnosis.report(),
        }
        failure.binding = bindDiagnosis(diagnosticContext, failure.diagnosis)
        if (typeof recordFailure === 'function') recordFailure(failure)
        else lastFailure = failure
        if (conflict) {
          // 端口冲突时说清是哪个端口、谁占着——这正是固定端口最可能出的岔子
          const wrapped = new Error(conflict)
          wrapped.failure = failure
          throw wrapped
        }
        try {
          error.failure = failure
        } catch {
          // 非 Error 对象就算了
        }
        throw error
      }
    } finally {
      if (reused) claimedAutoPorts.delete(reused)
    }
  }
}

/**
 * 挑端口前收掉上次崩溃遗留在 WSL 里的 dsh（同 Profile + DSH_HOME）。启动器还管着的
 * WSL 实例 id 作为保留名单传过去，不能误杀正在跑的。收不成不挡启动：最坏就是
 * 回到原来的行为（换个端口起），比起不来强。
 */
async function reapWslLeftovers(distro, user, home, profile) {
  const keep = [...instances.values()].filter((item) => item.backend === 'wsl' && item.instanceId).map((item) => item.instanceId)
  try {
    const result = await reapWslOrphans({ distro, user, home, profile, keep })
    const note = String(result.stderr || '').trim()
    if (note) pushLog(`WSL ${distro}：${note}`)
  } catch (error) {
    pushLog(`WSL ${distro}：清理遗留 dsh 失败：${error instanceof Error ? error.message : error}`)
  }
}

/**
 * 起一个 WSL 里的 dsh。wsl.exe 只是一扇门，stdout/stderr 仍然是 dsh 的，
 * 所以沿用 attachProcess 那套就绪识别；但不走 createInstanceLink——那条通道靠
 * Windows 侧注入 compat 钩子，WSL 里没有这些文件。
 */
async function bootWslOnce(ver, prof, context, onStarted) {
  const startedAt = performance.now()
  const distro = context.distro
  const wslHome = context.wslHome
  const wslUser = String(context.user || '')
  const identity = context.identity || { distro, user: wslUser, home: context.wslHome }
  const workdir = context.workdir || ''
  // 启动项钉的端口在 WSL 下按 distro 存；前端在 version=auto 时拿不到实际版本，所以再按 preset.port 兜一次。
  const launchId = launchScope.getStore()?.launchId
  const preset = launchId ? safeLaunchPresets(loadSettingsSync().launchPresets).find((item) => item.id === launchId) : null
  const pinned = pinnedPort(ver, prof) || (preset?.port > 0 ? preset.port : 0)
  const remembered = pinned ? { port: 0, key: '' } : await rememberedWslPort(distro, ver, prof)
  const reused = remembered.port
  try {
    const preferred = pinned || remembered.port
    if (remembered.port) pushLog(`复用 WSL 自动端口：${remembered.key} → ${remembered.port}`)
    await reapWslLeftovers(distro, wslUser, wslHome, prof)
    // 钉住的端口被占时 allocateWslPort 直接报错（点名端口和占用者），不再悄悄换一个：
    // 钉端口就是为了地址每次都一样，换了等于钉子白钉。只有自动端口才允许顺延。
    const port = await allocateWslPort(distro, preferred, (candidate) => portAvailable(candidate), {
      pinned: Boolean(pinned),
      windowsHolder: (candidate) => {
        const who = instanceOnPort(candidate)
        return who ? `${who.version}/${who.profile} 正在用它` : ''
      },
    })
    if (remembered.port && port !== remembered.port) pushLog(`WSL 自动端口 ${remembered.port} 已不可用，这次改用 ${port}`)
    pushLog(`启动 ${ver} · 配置 ${prof} · WSL ${distro}${wslUser ? ` · 用户 ${wslUser}` : ''}${workdir ? ` · 项目目录 ${workdir}` : ''}${pinned ? ` · 固定端口 ${pinned}` : ''}`)
    assertStartupActive()
    await Promise.all([loadDiagnosisModules(), loadWslModule()])
    const diagnosticContext = {
      attemptId: randomBytes(16).toString('hex'),
      version: ver,
      profile: prof,
      home: homeDir(),
      fingerprint: '',
    }
    let started
    try {
      started = await startWslInstance({
        distro,
        user: wslUser,
        identity,
        profile: prof,
        home: wslHome,
        workdir,
        port,
        dshCommand: WSL_SETTINGS.dshCommand || 'dsh',
        serviceMode: DEFAULT_WSL_SERVICE_MODE,
        // 代理探测放在 WSL 里做：Windows 侧的 localhost 在 NAT 模式到不了，
        // 探不通时改用宿主网关；两边都不通就不注代理（注死地址比不注更糟）。
        proxy: resolveProxy(),
        // 前面那次检查之后还要写脚本、探代理（来回几趟 wsl.exe，最长 20 秒）；
        // 这期间退出启动器的话，到真正拉起 dsh 之前再拦一次。
        beforeSpawn: () => assertStartupActive(),
      })
    } catch (error) {
      if (error?.code === 'STARTUP_CANCELLED') throw error
      recordFailure({
        at: Date.now(),
        version: ver,
        profile: prof,
        home: homeDir(),
        message: error instanceof Error ? error.message : String(error),
        exit: null,
        tail: [],
        ...remoteErrorFields(error),
      })
      await emitState().catch(() => {})
      throw error
    }
    if (started.proxy?.via === 'gateway') {
      pushLog(`WSL 访问不到 Windows 侧代理 ${formatProxyForLog(started.proxy.original)}，已改用宿主网关 ${started.proxy.gateway}（${formatProxyForLog(started.proxy.url)}）`)
    } else if (started.proxy?.via === 'unreachable') {
      pushLog(`Windows 侧代理 ${formatProxyForLog(started.proxy.original)} 在 WSL 里连不上，本次不带代理启动`)
    }
    const spawnAt = performance.now()
    const proc = attachProcess(ver, prof, started.child, diagnosticContext, null, { wslOutput: true })
    Object.assign(proc, {
      backend: 'wsl',
      distro: started.distro || distro,
      wslHome,
      wslWorkdir: workdir,
      wslUser: started.user || wslUser,
      serviceMode: started.serviceMode,
      instanceId: started.instanceId,
      wslPort: port,
      // 实例记住自己是哪个启动项起的：重启全部/自动启动要按启动项重来（auto 要重新探测、
      // 钉住的端口要能找回），不能只靠 version@profile 反推。
      launchId: launchId || '',
    })
    onStarted?.(proc)
    await emitState()
    try {
      const result = await waitUntilReady(proc, ver)
      const readyAt = proc.readyAt || performance.now()
      proc.startupMs = Math.round(readyAt - spawnAt)
      const confirmedAt = performance.now()
      const prepareMs = Math.round(spawnAt - startedAt)
      const readyMs = Math.round(readyAt - spawnAt)
      recordLaunchRun(launchScope.getStore()?.launchId, {
        at: Date.now(),
        version: ver,
        profile: prof,
        totalMs: Math.round(confirmedAt - startedAt),
        prepareMs,
        readyMs,
        confirmMs: Math.round(confirmedAt - readyAt),
        firstOutputMs: proc.firstOutputAt ? Math.round(proc.firstOutputAt - spawnAt) : null,
        startupRssMB: null,
      })
      // 启动项填 auto：/api/start 拿到的是 auto，真正版本只有这里探测得到；
      // 补记后停止状态也能显示版本，下一次启动还能直接按这个版本找实例。
      await recordLaunchUse(launchScope.getStore()?.launchId, ver)
      pushLog(`启动耗时 ${ver}/${prof}（WSL ${distro}）：准备 ${prepareMs}ms，子进程就绪地址 ${readyMs}ms，确认 ${Math.round(confirmedAt - readyAt)}ms`)
      if (pinned && urlPortOf(result.url) !== pinned) {
        pushLog(`固定端口 ${pinned} 没拿到，这次落在 ${String(result.url).replace(/([?&]token=)[^\s&]+/g, '$1***')}`)
      }
      if (!pinned) await rememberAutoPort(ver, prof, result.url)
      lastHealth = null
      clearFailureFor(ver, prof, homeDir())
      await emitState()
      if (typeof scheduleSelfCheckPage === 'function') scheduleSelfCheckPage(result.url, ver, proc)
      else void selfCheckPage(result.url, ver)
      return result
    } catch (error) {
      const cancelled = typeof startupCancellation === 'function' ? startupCancellation(error) : null
      if (cancelled) throw cancelled
      const failure = {
        at: Date.now(),
        version: ver,
        profile: prof,
        home: homeDir(),
        message: error instanceof Error ? error.message : String(error),
        exit: proc.exit,
        tail: (proc.tail || []).slice(-120),
        diagnosis: proc.diagnosis.report(),
        ...remoteErrorFields(error),
      }
      failure.binding = bindDiagnosis(diagnosticContext, failure.diagnosis)
      recordFailure(failure)
      try { error.failure = failure } catch { /* 非 Error 对象仍保留状态里的记录 */ }
      throw error
    }
  } finally {
    claimedAutoPorts.delete(reused)
  }
}

/**
 * 从 WSL 里已安装的 dsh 起一个实例；版本 auto 用 WSL 里实测到的版本。
 * 外层只负责把失败记成 lastFailure（带 reasonCode）：探测阶段就失败的请求
 * 也要让页面拿到失败对象，不能只有一句 error。
 */
/** 远端启动分派：WSL 走 wsl.exe，SSH 走 ssh2 隧道；两者都落到同一个远端 core。 */
/** 远端启动统一入口：失败时记 lastFailure（带 reasonCode），页面按码给可操作文案。 */
async function startRemoteNow(version, profile = PROFILE_NAME, onStarted) {
  try {
    return await startRemoteInner(version, profile, onStarted)
  } catch (error) {
    // 退出启动器取消的自动启动不是「启动失败」，别给页面留一条失败记录。
    if (error?.code === 'STARTUP_CANCELLED') throw error
    if (!error?.failure) {
      const failure = recordFailure({
        at: Date.now(),
        version: String(version ?? ''),
        profile,
        home: homeDir(),
        message: error instanceof Error ? error.message : String(error),
        exit: null,
        tail: [],
        ...remoteErrorFields(error),
      })
      try { error.failure = failure } catch { /* 非 Error 对象仍保留状态里的记录 */ }
      await emitState().catch(() => {})
    }
    throw error
  }
}

async function startRemoteInner(version, profile = PROFILE_NAME, onStarted) {
  const requested = safeVersion(version)
  const prof = safeProfile(profile)
  if (launchKind() === 'wsl' && !launchDistro()) {
    throw new Error('还没有选择 WSL 发行版（先在连接里选一个发行版，或给启动项指定连接）')
  }
  // 版本类型跟本机同一套：auto 只在所选通道里挑远端已装/最新版本。
  const launchId = launchScope.getStore()?.launchId || ''
  const entry = safeLaunchPresets(loadSettingsSync().launchPresets).find((item) => item.id === launchId)
  return startRemoteViaCore({
    requested, profile: prof,
    channel: safeUpdateChannel(entry?.updateChannel), onStarted,
  })
}

/** `~/.dsh` 在 WSL 里按发行版用户的 HOME 展开；绝对路径原样。 */
function resolveRemoteHome(value, userHome) {
  const text = String(value || '').trim() || '~/.dsh'
  if (text === '~') return userHome
  if (text.startsWith('~/')) return `${userHome}/${text.slice(2)}`.replace(/\/+/g, '/')
  return text
}

/**
 * 给指定 WSL 目标起一个远端 core（不依赖当前 launchScope），并把它的 DSH_HOME 固定到 home。
 * /api/wsl 的兜底和启动项操作共用这一条。
 */
async function remoteCoreForTarget({ distro, user = '', home = '' }) {
  const proxy = resolveProxy()
  const [{ getWslRemoteCore }, { createWslBackend: makeWslBackend }] = await Promise.all([loadRemoteCoreModule(), loadWslModule()])
  const core = getWslRemoteCore({
    distro,
    user,
    version: APP_VERSION,
    packageSpec: String(process.env.DSH_CORE_TARBALL || '').trim() || undefined,
    proxy,
  })
  await core.start({ proxy })
  const identity = await (typeof core.backend?.resolveIdentity === 'function'
    ? core.backend.resolveIdentity()
    : makeWslBackend({ distro, user }).resolveIdentity())
  const targetHome = resolveRemoteHome(home || '~/.dsh', identity.home)
  if (core.appliedHome !== targetHome) {
    await core.json('/api/settings', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ dshHome: targetHome }),
    })
    core.appliedHome = targetHome
  }
  const known = CONNECTIONS.find((item) => item.kind === 'wsl'
    && item.wslDistro === distro
    && (item.wslUser || '') === (user || ''))
  if (known) {
    const previous = CONNECTION_RUNTIME.get(known.id) || {}
    setConnectionRuntime(known.id, {
      status: 'online',
      hostname: previous.hostname || distro,
      osUser: previous.osUser || identity.user,
      remoteHome: targetHome,
      version: APP_VERSION,
    })
    if (previous.status !== 'online') appendConnectionLog(known.id, 'info', `已连接 WSL ${distro}${identity.user ? ` · ${identity.user}` : ''}`)
    void emitState().catch(() => {})
  }
  return { core, home: targetHome, identity }
}

/**
 * 兜底：实例卡片上那条隧道如果被显式关闭了（proc.tunnel.closed），本机地址就成了死端口，
 * 「打开」点了没反应。这里按当初记下的远端端口重开一条，并把本机地址换成新端口。
 * SSH 短暂断开时 ssh.js 会保留隧道监听，不再走到这里；每次远端请求调用它也没有开销。
 */
async function restoreRemoteInstanceTunnels(connectionId) {
  let changed = false
  for (const proc of instances.values()) {
    if (proc.backend !== 'ssh' || proc.connectionId !== connectionId) continue
    if (!proc.tunnel?.closed || proc.tunnelRestoring) continue
    const remote = proc.remoteUrl ? new URL(proc.remoteUrl) : null
    if (!remote || !proc.remoteCore?.backend?.openTunnel) continue
    proc.tunnelRestoring = true
    try {
      const tunnel = await proc.remoteCore.backend.openTunnel(Number(remote.port))
      proc.tunnel = tunnel
      tunnel.onClose?.(({ unexpected }) => {
        if (unexpected && instances.get(proc.key) === proc && proc.status !== 'stopping') {
          proc.status = 'disconnected'
          proc.disconnected = true
          proc.disconnectReason = 'tunnel-closed'
          proc.disconnectedAt = Date.now()
          void emitState()
        }
      })
      const local = new URL(proc.remoteUrl)
      local.port = String(tunnel.port)
      proc.url = local.toString()
      if (proc.status === 'disconnected') {
        proc.status = 'running'
        proc.disconnected = false
        proc.disconnectReason = ''
        proc.stopError = ''
      }
      changed = true
      pushLog(`重连后已重建 ${proc.version}/${proc.profile} 的实例隧道`)
    } catch { /* 下一次请求再试 */ } finally {
      proc.tunnelRestoring = false
    }
  }
  if (changed) void emitState().catch(() => {})
}

/** SSH 版：一个连接只保留一个远端 core，首次连接会记录主机指纹。 */
async function remoteCoreForSsh(connection, home = '') {
  const { getSshRemoteCore } = await loadSshModules()
  const stored = loadSettingsSync()
  const core = getSshRemoteCore({
    connection,
    version: APP_VERSION,
    secrets: await connectionSecretsForAsync(connection),
    source: stored.downloadSource || 'official',
    cacheDir: DATA,
  })
  await core.start()
  await restoreRemoteInstanceTunnels(connection.id)
  await rememberSshHostKey(connection, core.backend.hostKeyFingerprint)
  const identity = await core.backend.resolveIdentity()
  const targetHome = resolveRemoteHome(home || '~/.dsh', identity.home)
  if (core.appliedHome !== targetHome) {
    await core.json('/api/settings', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ dshHome: targetHome }),
    })
    core.appliedHome = targetHome
  }
  const previousRuntime = CONNECTION_RUNTIME.get(connection.id) || {}
  setConnectionRuntime(connection.id, {
    status: 'online',
    hostname: previousRuntime.hostname || connection.host,
    osUser: previousRuntime.osUser || identity.user,
    remoteHome: targetHome,
    version: APP_VERSION,
  })
  if (previousRuntime.status !== 'online') appendConnectionLog(connection.id, 'info', `已连接 ${connection.host}${identity.user ? ` · ${identity.user}` : ''}`)
  void emitState().catch(() => {})
  return { core, home: targetHome, identity }
}

/**
 * 取当前 WSL 作用域对应的远端 core，并把它固定到启动项的 DSH_HOME。
 * 安装/启动是幂等的：已经在跑就直接复用。
 */
async function ensureRemoteCoreForScope() {
  if (launchKind() === 'ssh') {
    const connection = launchConnection()
    if (!connection) throw new Error('SSH 连接已不存在，请重新选择')
    return remoteCoreForSsh(connection, launchRemoteHome())
  }
  const distro = launchDistro()
  const user = launchWslUser()
  if (!distro) throw new Error('还没有选择 WSL 发行版')
  return remoteCoreForTarget({ distro, user, home: launchWslHome() })
}

/** 这些接口在 WSL 作用域下直接转发给远端 core，本地不自己执行。 */
const REMOTE_CORE_PROXY_PREFIXES = ['/api/install', '/api/uninstall', '/api/versions', '/api/profiles', '/api/state', '/api/plugins/check-compatibility']
function isRemoteCoreProxyRoute(pathname) {
  return REMOTE_CORE_PROXY_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(prefix + '/'))
}

/** 把当前请求原样转给远端 core，再把它的状态/响应体带回来。 */
async function proxyToRemoteCore(req, res, url, body) {
  const { core, home } = await ensureRemoteCoreForScope()
  const headers = { 'content-type': req.headers['content-type'] || 'application/json' }
  // Profile / 兼容性检查靠 x-dsh-home 定位目录；远端只认 Linux 绝对路径。
  if (url.pathname.startsWith('/api/profiles') || url.pathname === '/api/plugins/check-compatibility') {
    headers['x-dsh-home'] = encodeURIComponent(home)
  }
  const payload = await core.requestPayload(url.pathname + url.search, {
    method: req.method,
    headers,
    ...(req.method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
    timeoutMs: 15 * 60 * 1000,
  })
  send(res, payload.status, payload.text, payload.contentType || 'application/json; charset=utf-8')
}

/**
 * B 路线：本地 UI 不直接起 WSL 里的 dsh，而是让 WSL 里的 dsh-x-core 起来并用它自己的
 * 启动逻辑。本地只保留一个“远端实例”的影子 proc，状态/地址给页面用，停止时转发给 core。
 */
/**
 * WSL 的自动版本解析：和本机同一套通道规则——只在启动项版本类型收的范围内挑，
 * 同 profile 跑着的优先，其次已装的最高版；一个都没装就返回空串，由调用方决定去装哪个。
 */
export function resolveWslAutoVersion({ requested, profile = '', channel = DEFAULT_UPDATE_CHANNEL, installed = [], instances = [], check = null }) {
  const known = [...installed, ...(Array.isArray(check?.versions) ? check.versions : [])]
    .filter((version) => version && version !== 'auto')
  const activeChannel = effectiveChannel(channel, known)
  const live = (Array.isArray(instances) ? instances : [])
    .filter((item) => item.profile === profile && item.version && item.version !== 'auto'
      && ['running', 'starting', 'stopping'].includes(item.status)
      && versionInChannel(activeChannel, item.version))
    .sort((a, b) => cmpVer(parseVer(b.version) ?? parseVer('0'), parseVer(a.version) ?? parseVer('0')))[0]
  const highest = installed.filter((version) => version && version !== 'auto' && versionInChannel(activeChannel, version))
    .sort((a, b) => cmpVer(parseVer(b) ?? parseVer('0'), parseVer(a) ?? parseVer('0')))[0] || ''
  const version = requested === 'auto' ? (live?.version || highest) : requested
  return { version: version === 'auto' ? '' : version, channel: activeChannel }
}

/**
 * 远端 core 装 dsh 时，进度只存在它自己的 /api/state.progress 里：/api/install 的响应要等装完才回，
 * 启动项日志在整段安装期间只有开头一行，界面看起来就是「一直在安装」（SSH 首装那次空了 14 分钟）。
 * 这里在等安装的同时轮询远端 state，把和本地安装同样的两句话（已解析 N 个依赖 / 已安装 x/y 个包）
 * 抄进日志。远端版本老到没有 progress 字段、或查询失败时静默跳过，绝不影响安装本身。
 */
function relayRemoteInstallProgress(core, version, { intervalMs = 3000 } = {}) {
  let stopped = false
  let timer = null
  let last = ''
  const tick = async () => {
    if (stopped) return
    try {
      const state = await core.json('/api/state', { timeoutMs: 10000 })
      const progress = state?.progress
      if (progress) {
        const done = Number(progress.done) || 0
        const total = Number(progress.total) || 0
        const text = progress.phase === 'download' && total > 1
          ? `远端 core 正在安装 dsh ${version}：已安装 ${done}/${total} 个包`
          : done > 0
            ? `远端 core 正在安装 dsh ${version}：已解析 ${done} 个依赖…`
            : `远端 core 正在安装 dsh ${version}：正在解析依赖…`
        // 只在文案变化时写：远端每 2.5 秒推一次同样的 progress，原样转发会把启动项日志刷满
        if (text !== last) {
          last = text
          pushLog(text)
        }
      }
    } catch { /* 进度是锦上添花，查询失败不影响安装 */ }
    if (!stopped) timer = setTimeout(tick, intervalMs)
  }
  timer = setTimeout(tick, intervalMs)
  return () => {
    stopped = true
    if (timer) clearTimeout(timer)
  }
}

async function startRemoteViaCore({ requested, profile, channel = DEFAULT_UPDATE_CHANNEL, onStarted }) {
  const kind = launchKind()
  const connection = launchConnection()
  const { core, home } = await ensureRemoteCoreForScope()
  // 远端 core 的 /api/start 只认具体版本；auto 在这里按远端已装版本和启动项的版本类型解析。
  const remoteState = await core.json('/api/state')
  let remoteInstalled = Array.isArray(remoteState.installed) ? remoteState.installed.filter((version) => version && version !== 'auto') : []
  let check = null
  if (requested === 'auto') {
    try { check = await core.json('/api/versions/check') } catch { /* 读不到远端列表就只按已装版本算 */ }
  }
  const launchId = launchScope.getStore()?.launchId || ''
  const launchPreset = launchId ? safeLaunchPresets(loadSettingsSync().launchPresets).find((item) => item.id === launchId) : null
  const remoteEnvId = launchPreset?.environmentId && ENVIRONMENT_LITE.ID_RE.test(launchPreset.environmentId)
    ? launchPreset.environmentId
    : ''
  // 远端启动项绑定了远端实例且版本为 auto 时，尝试优先采用该远端实例钉住的版本（旧版远端 core 读不到则静默退回默认解析）。
  let effectiveRequested = requested
  if (remoteEnvId && requested === 'auto') {
    try {
      const envPayload = await core.json('/api/environments', { timeoutMs: 8000 })
      const matchedEnv = (Array.isArray(envPayload?.environments) ? envPayload.environments : []).find((item) => item?.id === remoteEnvId)
      if (matchedEnv?.dshVersion && matchedEnv.dshVersion !== 'auto' && VERSION_RE.test(matchedEnv.dshVersion)) {
        effectiveRequested = matchedEnv.dshVersion
      }
    } catch { /* 旧版远端 core 或网络波动时不阻断启动 */ }
  }
  const activeChannel = effectiveChannel(channel, [...remoteInstalled, ...(Array.isArray(check?.versions) ? check.versions : [])])
  let effective = resolveWslAutoVersion({
    requested: effectiveRequested, profile, channel, installed: remoteInstalled, instances: remoteState.instances, check,
  }).version
  if (!effective && requested === 'auto') {
    // 一个版本都没有：按远端自己看到的、所选通道里的最新版装一个，别让「点启动」只报一句未安装。
    effective = latestRemoteFor({ tags: check?.tags, versions: check?.versions }, (version) => versionInChannel(activeChannel, version))
  }
  if (!effective) throw new Error('远端 core 里还没有可用的 dsh 版本，请先在版本管理里安装一个')
  // 起远端 core、读它的状态都要来回 wsl.exe / SSH（首次要装 core，可能好几分钟）：
  // 自动启动途中用户退出了启动器，就别再去装 dsh、更别把它拉起来。
  assertStartupActive()
  if (!remoteInstalled.includes(effective)) {
    pushLog(`远端 core 里没有 dsh ${effective}，开始自动安装…`)
    const stopRelay = relayRemoteInstallProgress(core, effective)
    try {
      // 超时给 30 分钟：镜像卡顿回退官方源时，从国内直连 npmjs 装完 dsh 本身就花了 12 分 55 秒，
      // 原来的 15 分钟只差一分钟就会被本地判超时（远端还在装，本地已经报失败）。
      await core.json('/api/install', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ version: effective }),
        timeoutMs: 30 * 60 * 1000,
      })
    } finally {
      stopRelay()
    }
    const refreshed = await core.json('/api/state')
    remoteInstalled = Array.isArray(refreshed.installed) ? refreshed.installed.filter(Boolean) : []
    if (!remoteInstalled.includes(effective)) throw new Error(`远端 core 安装 dsh ${effective} 后仍没有读到这个版本`)
    pushLog(`远端 core 已完成 dsh ${effective} 安装`)
  }
  // dsh 的输出只在远端 core 的日志里：在发启动请求前就连上它的日志流，
  // 按版本/profile 把启动阶段的输出抄回这个启动项（首批历史行由订阅端跳过）。
  attachRemoteLogRoute(core, { version: effective, profile, launchId: launchScope.getStore()?.launchId || '' })
  // WSL 的固定端口记在 Windows 这边（wslPorts 按目录键），远端 core 自己的设置里没有它：
  // 不带过去的话钉子形同虚设，每次都是远端现挑一个端口。跟着这次启动请求一起发过去，远端只在这一次
  // 启动里当固定端口用、不写进它的设置——远端没有启动项上下文，存成它的钉子会在自动版本升级时撞上
  // 「已固定给旧版本」。auto 版本在前端拿不到实际版本，再按启动项自己的 port 兜一次（和 bootWslOnce 一样）。
  // SSH 不带：页面走的是本机隧道端口，钉远端端口换不来固定的链接。
  let pinned = 0
  if (kind === 'wsl') {
    const launchId = launchScope.getStore()?.launchId
    const preset = launchId ? safeLaunchPresets(loadSettingsSync().launchPresets).find((item) => item.id === launchId) : null
    pinned = pinnedPort(effective, profile) || (preset?.port > 0 ? preset.port : 0)
    if (pinned) pushLog(`WSL 固定端口 ${pinned}：随启动请求交给远端 core`)
  }
  const startBody = remoteEnvId
    ? JSON.stringify({ version: effective, profile, ...(pinned ? { port: pinned } : {}), environmentId: remoteEnvId })
    : JSON.stringify({ version: effective, profile, ...(pinned ? { port: pinned } : {}) })
  // 真正拉起 dsh 的就是下面这个请求：前面装 dsh 也可能耗上好几分钟，紧挨着它再看一次。
  assertStartupActive()
  const started = await core.json('/api/start', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: startBody,
  })
  if (!started?.url) throw new Error('远端 core 没有返回 dsh 地址')
  // 远端 /api/start 等待期间用户取消了启动：远端可能已经把 dsh 拉起来，立刻叫它停掉，
  // 不能在本机建一个「运行中」影子，更不能把它记成启动失败。
  const remoteCancelled = typeof startupCancellation === 'function' ? startupCancellation(null) : null
  if (remoteCancelled) {
    await core.json('/api/stop', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: effective, profile, home }),
    }).catch(() => {})
    throw remoteCancelled
  }
  // /api/start 返回时实例已经就绪；从 core 的 state 里取实际版本（auto 时尤其需要）。
  let remote = null
  for (let attempt = 0; attempt < 6 && !remote; attempt += 1) {
    const state = await core.json('/api/state')
    remote = (state.instances || []).find((item) => item.url === started.url) || null
    if (!remote) await new Promise((resolve) => setTimeout(resolve, 200))
  }
  const version = remote?.version || effective
  const key = instanceKey(version, profile)
  const existing = instances.get(key)
  if (existing?.status === 'running' && existing?.url) return { url: existing.url }
  // SSH 上的 dsh 只监听远端回环，页面在本机打开要走一条新的端口转发；
  // token/路径原样保留，只把 host 换成这条隧道的本地端口。
  let localUrl = started.url
  let instanceTunnel = null
  if (kind === 'ssh') {
    try {
      const parsed = new URL(started.url)
      instanceTunnel = await core.backend.openTunnel(Number(parsed.port))
      parsed.port = String(instanceTunnel.port)
      localUrl = parsed.toString()
    } catch (error) {
      throw new Error(`远端 dsh 已启动，但建立 SSH 端口转发失败：${error instanceof Error ? error.message : error}`)
    }
  }
  const proc = {
    key,
    version,
    profile,
    home: homeDir(),
    url: localUrl,
    remoteUrl: kind === 'ssh' ? started.url : '',
    tunnel: instanceTunnel,
    status: 'running',
    disconnected: false,
    disconnectReason: '',
    stopError: '',
    backend: kind,
    ...(kind === 'wsl' ? {
      distro: launchDistro(),
      wslHome: launchWslHome(),
      wslHomePath: home,
      wslUser: launchWslUser(),
    } : {
      connectionId: connection?.id || launchScope.getStore()?.connectionId || '',
      remoteHome: launchRemoteHome(),
      remoteHomePath: home,
      workdir: launchWslWorkdir(),
    }),
    launchId: launchScope.getStore()?.launchId || '',
    remoteCore: core,
    remoteCoreKey: kind === 'ssh'
      ? `ssh\0${connection?.id || ''}\0${APP_VERSION}`
      : `wsl\0${launchDistro()}\0${launchWslUser()}\0${APP_VERSION}`,
    child: null,
    tail: [],
    startedAt: Date.now(),
    readyAt: performance.now(),
    startupMs: 0,
    diagnosis: { report: () => ({}) },
  }
  // 建隧道/读状态也要时间：最后一刻仍可能被取消，别把已停止的远端实例挂成本机影子。
  const lateCancelled = typeof startupCancellation === 'function' ? startupCancellation(null) : null
  if (lateCancelled) {
    try { instanceTunnel?.close?.() } catch { /* 已关闭 */ }
    await core.json('/api/stop', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version, profile, home }),
    }).catch(() => {})
    throw lateCancelled
  }
  instanceTunnel?.onClose?.(({ unexpected }) => {
    if (unexpected && instances.get(key) === proc && proc.status !== 'stopping') {
      proc.status = 'disconnected'
      proc.disconnected = true
      proc.disconnectReason = 'tunnel-closed'
      proc.disconnectedAt = Date.now()
      void emitState()
    }
  })
  instances.set(key, proc)
  attachRemoteCoreSync(core)
  clearFailureFor(version, profile, homeDir())
  if (typeof accountLoginWatcher !== 'undefined') accountLoginWatcher.watch(proc)
  pushLog(kind === 'ssh'
    ? `远端 core 已启动 dsh ${version}/${profile}（SSH ${connection?.name || connection?.host || ''}）`
    : `远端 core 已启动 dsh ${version}/${profile}（WSL ${launchDistro()}${launchWslUser() ? ` · 用户 ${launchWslUser()}` : ''}）`)
  void recordLaunchUse(launchScope.getStore()?.launchId || '', version)
  onStarted?.(proc)
  await emitState()
  return { url: localUrl }
}

async function stopRemoteCoreInstance(proc) {
  pushLog(`停止远端 dsh ${proc.version}/${proc.profile}`)
  proc.stoppingByUser = true
  const stopBody = JSON.stringify({
    version: proc.version,
    profile: proc.profile,
    home: proc.wslHomePath || proc.remoteHomePath || proc.remoteHome || '',
  })
  const sendCoreStop = () => proc.remoteCore.json('/api/stop', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: stopBody,
  })
  let lastError = null
  if (proc.remoteCore && typeof proc.remoteCore.json === 'function') {
    try {
      await sendCoreStop()
      lastError = null
    } catch (error) {
      lastError = error
      const canReconnect = typeof proc.remoteCore.reconnect === 'function' || typeof proc.remoteCore.attachSaved === 'function'
      if (canReconnect) {
        try {
          const reconnected = proc.remoteCore.port && typeof proc.remoteCore.reconnect === 'function'
            ? await proc.remoteCore.reconnect()
            : (typeof proc.remoteCore.attachSaved === 'function' ? await proc.remoteCore.attachSaved() : false)
          if (reconnected) {
            await sendCoreStop()
            lastError = null
          }
        } catch (retryError) {
          lastError = retryError
        }
      }
    }
  } else {
    lastError = new Error('远端 core 句柄不可用')
  }
  if (lastError && proc.remoteCore?.backend && typeof proc.remoteCore.backend.exec === 'function') {
    try {
      const fallback = await proc.remoteCore.backend.exec(buildRemoteFallbackStopScript(proc), { timeoutMs: 15000 })
      if (fallback?.ok) {
        lastError = null
        pushLog(`远端 core HTTP 停止失败后，已通过远端兜底命令停止 ${proc.version}/${proc.profile}`)
      } else {
        const detail = String(fallback?.stderr || fallback?.stdout || '').trim()
        if (detail) lastError = new Error(detail)
      }
    } catch (execError) {
      lastError = execError
    }
  }
  if (lastError) {
    const reason = lastError instanceof Error ? lastError.message : String(lastError)
    proc.stoppingByUser = false
    proc.stopError = reason
    proc.disconnected = true
    proc.disconnectReason = 'stop-failed'
    proc.status = 'disconnected'
    pushLog(`远端 core 停止 ${proc.version}/${proc.profile} 失败：${reason}`)
    void emitState()
    throw new Error(`停止远端实例 ${proc.version}/${proc.profile} 失败（远端不可达或停止未确认）：${reason}`)
  }
  proc.stopError = ''
  try { proc.tunnel?.close() } catch { /* 已关闭 */ }
  instances.delete(proc.key)
  return true
}

function buildRemoteFallbackStopScript(proc) {
  const instanceKeyValue = `${proc.version}@${proc.profile}`
  const remoteHome = proc.wslHomePath || proc.remoteHomePath || ''
  const matchHome = remoteHome.startsWith('/') ? remoteHome : ''
  return [
    `target_key=${shellQuote(instanceKeyValue)}`,
    `target_home=${shellQuote(matchHome)}`,
    'pids=""',
    'for envfile in /proc/[0-9]*/environ; do',
    '  [ -r "$envfile" ] || continue',
    '  pid=${envfile#/proc/}; pid=${pid%/environ}',
    '  [ "$pid" = "$$" ] && continue',
    '  if tr "\\0" "\\n" < "$envfile" 2>/dev/null | grep -Fxq "DSH_X_INSTANCE_KEY=$target_key"; then',
    '    if [ -z "$target_home" ] || tr "\\0" "\\n" < "$envfile" 2>/dev/null | grep -Fxq "DSH_HOME=$target_home"; then',
    '      pids="$pids $pid"',
    '    fi',
    '  fi',
    'done',
    'if [ -n "$pids" ]; then',
    '  kill -TERM $pids 2>/dev/null || true',
    '  i=0',
    '  while [ "$i" -lt 10 ]; do',
    '    alive=""',
    '    for pid in $pids; do',
    '      if kill -0 "$pid" 2>/dev/null; then alive="$alive $pid"; fi',
    '    done',
    '    [ -z "$alive" ] && break',
    '    sleep 0.2',
    '    i=$((i + 1))',
    '  done',
    '  for pid in $pids; do',
    '    if kill -0 "$pid" 2>/dev/null; then kill -KILL "$pid" 2>/dev/null || true; fi',
    '  done',
    '  sleep 0.1',
    '  for pid in $pids; do',
    '    if kill -0 "$pid" 2>/dev/null; then exit 1; fi',
    '  done',
    'fi',
    "printf '__DSHX_REMOTE_STOPPED__\\n'",
  ].join('\n')
}

/**
 * 远端 core 被本机主动停止/重启/换凭据后，本地这些影子实例指向的隧道已经死了。
 * 不撤掉的话卡片还会显示「打开」，点它只是打开一条断掉的地址，看起来就是「启动不了」。
 */
function dropRemoteShadowInstances(connection) {
  if (!connection) return 0
  let removed = 0
  for (const [key, proc] of [...instances]) {
    const same = connection.kind === 'wsl'
      ? proc.backend === 'wsl' && proc.distro === connection.wslDistro
      : proc.backend === 'ssh' && proc.connectionId === connection.id
    if (!same) continue
    try { proc.tunnel?.close() } catch { /* 已关闭 */ }
    instances.delete(key)
    removed += 1
  }
  if (removed) lastHealth = null
  return removed
}

/**
 * 启动某个「版本 × profile」。多开：已经在跑的那个组合不会被动，新组合在旁边另起一个
 * （同一组合重复点启动只会拿回已经在跑的那个）。
 */
async function startNow(version, profile = PROFILE_NAME, onStarted) {
  const ver = safeVersion(version)
  const prof = safeProfile(profile)
  // 保留名（desktop）也能起：入口换成 RESERVED_BOOT，见 CLI_BLOCKED_PROFILES
  if (!listProfiles().includes(prof)) {
    throw new Error(`配置 ${prof} 不存在（先用自带模板名起一次，或把装好的配置目录放进 .dsh/profiles）`)
  }
  const existing = instances.get(instanceKey(ver, prof))
  if (existing?.status === 'running' && existing.url) {
    return { url: existing.url }
  }
  if (existing?.status === 'starting') {
    return waitUntilReady(existing, ver)
  }
  if (existing?.status === 'stopping') {
    // 上一个实例还在停（另一处 stop 正进行，或它没在预期时间内退出）：等它真退出再起新的，
    // 否则两份 dsh 会抢同一份 profile——插件文件被占用、端口冲突都是这么来的。
    if (!(await waitExit(existing.child, STOP_EXIT_TIMEOUT_MS + STOP_KILL_GRACE_MS))) {
      throw new Error(`${ver}/${prof} 正在停止且尚未退出，请稍后再启动`)
    }
  }
  const config = await loadConfig()
  if (!listedVersions(config).includes(ver)) throw new Error(`${ver} 未安装`)
  if (!existsSync(binPath(ver))) throw new Error('找不到官方入口 lib/bin.js')
  return bootOnce(ver, prof, onStarted)
}

/** 一次启动尝试里最多按错误自动禁用几个插件（避免连环禁用不可收拾）。 */
const MAX_AUTO_DISABLE = 3
/** 最近一次按错误自动禁用的插件（管理页显示 + 一键恢复）。 */
let lastAutoFix = null
const autoFixForHome = () => lastAutoFix?.home === homeDir() ? lastAutoFix : null
/** 最近一次「安全启动」（整份补丁层备份 + 摘掉第三方 bundle），管理页显示 + 一键还原。 */
let lastRecovery = null

/**
 * 管理页的恢复档载荷：还没处理的安全启动 + profile 里现存的补丁层备份。
 * 以磁盘上的侧车为准（重启后照样能推回来，见 #88）；内存记录只在没有侧车时兜底
 * （补丁层本来就不存在、只摘了 bundle 的安全启动没有备份文件，也就没有侧车）。
 */
const PATCH_BACKUP_NAME_RE = /^cordis\.patch\.yml\.bak-\d+(?:-\d+)?$/
function buildRecoveryPayload(profile, backups, durable) {
  const remembered = lastRecovery?.profile === profile && lastRecovery.home === homeDir() ? lastRecovery : null
  const last = durable
    ? {
      at: durable.at,
      home: homeDir(),
      profile,
      backup: durable.backup,
      dropped: durable.dropped,
      // 提示文案跟着磁盘上那一串；内存记录只补充同一份备份上的 warning
      warning: remembered?.backup === durable.backup ? remembered.warning ?? null : null,
    }
    // 没有侧车的安全启动（补丁层本来就不存在，只摘了 bundle）只能靠内存记录
    : remembered
  return { profile, home: homeDir(), last, backups }
}
async function recoveryPayload(profile = PROFILE_NAME) {
  const dir = profileDirOf(profile)
  let hasBackupFile = false
  try {
    hasBackupFile = readdirSync(dir).some((name) => PATCH_BACKUP_NAME_RE.test(name))
  } catch { /* 目录还不存在 */ }
  if (!hasBackupFile) {
    return buildRecoveryPayload(profile, [], null)
  }
  const { listPatchBackups, latestRecovery } = await loadRecoveryModule()
  const backups = listPatchBackups(dir)
  return buildRecoveryPayload(profile, backups, latestRecovery(dir, backups))
}
function recoveryPayloadSync(profile = PROFILE_NAME) {
  const dir = profileDirOf(profile)
  if (!recoveryModule) return buildRecoveryPayload(profile, [], null)
  const backups = recoveryModule.listPatchBackups(dir)
  return buildRecoveryPayload(profile, backups, recoveryModule.latestRecovery(dir, backups))
}

/**
 * 这个 dsh 版本会不会自己隔离「可选插件启动失败」——0.1.7-rc.1 起会
 * （release notes：可选插件启动失败时其余插件仍可运行，只有必需插件失败才退出；
 * 并把分类诊断写进日志文件、在插件页给出启停入口）。
 * 那种版本上启动器不该再按 stdout 正则去改用户的补丁层：既多余，也可能误伤。
 */
export function dshToleratesOptionalFailures(version) {
  const parsed = parseVer(version)
  const since = parseVer('0.1.7-rc.1')
  return Boolean(parsed) && Boolean(since) && cmpVer(parsed, since) >= 0
}

/**
 * 兼容模式：启动输出点名了某个插件行加载失败时，把该行写进补丁层禁用。
 * 只信任错误的原始输出（failed to import loader entry <行> (<包>)），官方组件不动。
 * @returns 是否改动了配置（改动后上层立刻重试启动）。
 */
async function autoDisableFailedPlugins(error, already, profile = PROFILE_NAME) {
  const settings = await loadSettings()
  if (settings.autoDisablePlugins === false) return false
  // 补丁层写在出事那份 profile 自己头上：多开下别的 profile 正跑着，不能改错文件
  const dir = profileDirOf(profile)
  const failure = error?.failure || lastFailure
  // 新版本 dsh 自己扛得住可选插件失败，启动器就别替它做决定（原因见 dshToleratesOptionalFailures）
  const version = failure?.version || primaryInstance()?.version || ''
  if (dshToleratesOptionalFailures(version)) {
    pushLog(`[兼容] ${version} 的 dsh 会自己隔离出问题的可选插件，本次不自动禁用；失败原因看它自己的插件页/日志`)
    return false
  }
  const text = `${failure?.message || ''}\n${(failure?.tail || []).join('\n')}`
  const { disableRowId, parseFailedRows, ownerOfRow, pluginsNamedInFailure } = await loadPluginsModule()

  // 禁掉一个加载行并记账；返回是否真的动手了（没改动就别重试，免得打转）
  const tryDisable = async (id, name, note) => {
    try {
      // 改补丁层前拿 profile 写独占：与「安全启动」/还原互斥，别互相踩
      const result = await withProfileLock(dir, () => disableRowId(dir, id))
      if (!result.changed) return false
      pushLog(`[兼容] ${note}，已写入 cordis.patch.yml 禁用「${id}」，重试启动…`)
      already.add(id)
      // name 会原样显示在「启动时自动禁用了：…」里，note 只进日志
      lastAutoFix = {
        at: Date.now(),
        home: homeDir(),
        version: failure?.version || null,
        plugins: [...(autoFixForHome()?.plugins || []), { name, id }],
      }
      await emitState()
      return true
    } catch (error2) {
      pushLog(`[兼容] 自动禁用「${id}」失败：${error2 instanceof Error ? error2.message : error2}`)
      return false
    }
  }

  // 一、报错直接点名了某个加载行
  for (const row of parseFailedRows(text)) {
    if (already.has(row.id)) continue
    if (/^@deepseek-ai\//.test(row.pkg)) continue
    const owner = ownerOfRow(dir, row.id)
    if (owner && /^@deepseek-ai\//.test(owner)) continue
    if (await tryDisable(row.id, row.pkg, `${row.pkg} 的加载行「${row.id}」加载失败`)) return true
  }

  // 二、形状解析没命中时换个方向：顶层命中的可能是个核心 loader，出问题的插件藏在
  //     cause 里（见 pluginsNamedInFailure 的说明）。拿已装插件的名字去报错里找，
  //     按出现顺序一个个试，每次只禁一个再重试。
  for (const plugin of pluginsNamedInFailure(dir, text)) {
    const id = plugin.ids.find((rowId) => !already.has(rowId))
    if (!id) continue
    if (await tryDisable(id, plugin.name, `报错点名了 ${plugin.name}`)) return true
  }
  return false
}

/**
 * 启动失败 → 自动修复 → 重试（兼容模式），直到成功或无法再修。
 * 先试禁用出问题的插件行，再试重建 profile 依赖（两者各只做一次，避免打转）。
 * 修复全部落在这次启动的 profile 自己头上（多开下别的 profile 不能被顺手改掉）。
 */
async function startWithRepair(version, profile = PROFILE_NAME) {
  // 远端实例不碰 Windows 侧 profile：没有 .npmrc / 补丁层可修，也不该在本地建目录。
  if (launchIsRemote()) return startRemoteNow(version, profile)
  assertStartupActive()
  lastAutoFix = null
  // 同一个组合上一次的失败到此作废，页面上那条「启动失败」跟着收掉
  if (failureIsFor(version, profile)) {
    clearFailureFor(version, profile, homeDir())
    await emitState()
  }
  const autoDisabled = new Set()
  let depsRepaired = false
  let credLockRecovered = false
  let lastError
  // 启动前先扫一眼 `$DSH_HOME/.credentials.yaml.lock`：上游 dsh-atomic-write 对 0 字节空锁不会自动接管，
  // 若之前某次强杀/异常退出留下超龄空锁，提前清掉以免 connection 插件卡满 2 秒启动失败。
  if (existsSync(join(homeDir(), '.credentials.yaml.lock'))) {
    try {
      const { recoverStaleCredentialsLock } = await loadRecoveryModule()
      const cleaned = recoverStaleCredentialsLock(homeDir())
      if (cleaned.recovered) {
        pushLog(`[恢复] 启动前清理了残留的 0 字节凭据锁（${Math.round(cleaned.ageMs / 1000)} 秒前遗留）：${cleaned.lockPath}`)
      }
    } catch { /* 清理失败不拦正常启动 */ }
  }
  // 每次启动都补齐 profile 的 .npmrc：插件市场的安装也会走这个文件，
  // 早于任何一次 add 就有这行，市场里点安装才不会撞上 peer 求交那个坑。
  // 只对当前 profile 做——起别的 profile 不动它的文件，人家可能就是故意留空的
  if (profile === PROFILE_NAME) await ensureProfileNpmrc(profile).catch(() => {})
  // 启动前给 profile 的配置层留一份快照：插件装崩、补丁写坏时能退回到这次启动前的样子。
  // 只存配置层（几十 KB），node_modules 不动；内容没变时 snapshotProfileConfig 会跳过。
  // 快照失败不拦启动——备份是保险，不是启动的前提。
  await snapshotProfileConfig(profile).catch((error) => {
    pushLog(`[备份] 配置 ${profile} 快照失败：${error instanceof Error ? error.message : error}`)
  })
  for (;;) {
    assertStartupActive()
    try {
      return await startNow(version, profile)
    } catch (error) {
      const cancelled = typeof startupCancellation === 'function' ? startupCancellation(error) : null
      if (cancelled) throw cancelled
      assertStartupActive()
      lastError = error
      pushLog(`启动失败：${error instanceof Error ? error.message : error}`)
      const failText = `${error?.failure?.message || error?.message || ''}\n${(error?.failure?.tail || []).join('\n')}`
      if (!credLockRecovered && /credentials\.yaml\.lock/i.test(failText)) {
        const { isCredentialsLockTimeout, recoverStaleCredentialsLock } = await loadRecoveryModule()
        if (isCredentialsLockTimeout(failText)) {
          // dsh 已等满 2 秒仍超时：若此时仍是 0 字节空锁（>= 2.5s）或死 PID 锁，安全清理后重试一次。
          const recovered = recoverStaleCredentialsLock(homeDir(), { emptyGraceMs: 2_500, includeDeadPid: true })
          if (recovered.recovered) {
            credLockRecovered = true
            const desc = recovered.state === 'stale-empty'
              ? '0 字节空锁'
              : `失效进程锁（PID ${recovered.pid}）`
            pushLog(`[恢复] 检测到凭据写锁超时，已清理残留的${desc}（${recovered.lockPath}），重试启动…`)
            assertStartupActive()
            continue
          }
          pushLog(`[诊断] 凭据写锁超时（${recovered.lockPath}，状态：${recovered.state}）；若确认无其他 dsh 实例在运行，可移走该 .lock 文件后重试`)
        }
      }
      if (autoDisabled.size < MAX_AUTO_DISABLE && await autoDisableFailedPlugins(error, autoDisabled, profile)) {
        assertStartupActive()
        continue
      }
      if (!depsRepaired && await repairProfileDeps(version, error, profile)) {
        depsRepaired = true
        assertStartupActive()
        continue
      }
      break
    }
  }
  // 没走到拉起子进程那一步的失败（未安装、找不到入口）也记下来；托盘里点的启动没有
  // 页面在等这个请求的结果，只能靠状态把原因带过去
  const failure = recordFailure(lastError?.failure || {
    at: Date.now(),
    version: String(version ?? ''),
    profile,
    home: homeDir(),
    message: lastError instanceof Error ? lastError.message : String(lastError),
    exit: null,
    tail: [],
  })
  // 这些失败没经过 bootOnce；同样挂回请求的 Error，让当前页面立即收到自己的失败信息。
  try { lastError.failure = failure } catch { /* 非 Error 对象仍保留状态里的记录 */ }
  await emitState().catch(() => {})
  throw lastError
}

// 不同环境可以同时加载；同一环境仍串行，避免两个版本同时初始化或修复同一份配置。
const startChains = new Map()

async function start(version, profile) {
  const name = safeProfile(profile || PROFILE_NAME)
  const key = profileKey(name)
  const startHome = typeof homeDir === 'function' ? homeDir() : ''
  const stopGen = typeof currentProfileStopGen === 'function' ? currentProfileStopGen(key) : 0
  if (typeof startingVersions !== 'undefined') startingVersions.set(key, version)
  const previous = startChains.get(key) || Promise.resolve()
  const run = previous.then(async () => {
    try {
      if (typeof clearCancellationFor === 'function') clearCancellationFor(version, name, startHome)
      assertStartupActive()
      if (typeof assertProfileStartActive === 'function') assertProfileStartActive(key, stopGen)
      if (optimizingVersion === version) throw new Error('正在优化此版本的依赖，请稍后再启动')
      if (typeof uninstallingVersion !== 'undefined' && uninstallingVersion === version) throw new Error('正在移除此版本，请稍后再启动')
      // 清理旧版本期间不能拉起新实例（版本目录随时会被删）。typeof 兜底同 optimizeVersion：这段函数会被切片进单测沙箱。
      if (typeof cleanupState !== 'undefined' && cleanupState) throw new Error('正在清理旧版本，请稍后再启动')
      // 安装占用窗口（含 plugins-packs 还没置 installing 的预留占位）同样不能拉起实例。
      if (typeof pendingVersionInstall !== 'undefined' && pendingVersionInstall) throw new Error(`正在安装 ${pendingVersionInstall}，请稍后再启动`)
      if (maintainingProfiles.has(key)) throw new Error(`配置「${name}」正在修改，稍后再启动`)
      startingProfiles.add(key)
      try {
        const executeStart = async () => {
          // 在同一条按 profile 串行的链里套用环境：两个启动项不会同时往一个目录写清单。
          const applied = await applyLaunchEnvironment(version, name)
          if (typeof assertProfileStartActive === 'function') assertProfileStartActive(key, stopGen)
          const result = await startWithRepair(version, name)
          if (applied?.baseline) await recordBaseline(homeDir(), name, applied.baseline)
          return result
        }
        return typeof launchScope !== 'undefined' && launchScope?.run
          ? await launchScope.run({ ...(launchScope.getStore() || {}), profileStopKey: key, profileStopGen: stopGen }, executeStart)
          : await executeStart()
      } finally {
        startingProfiles.delete(key)
      }
    } catch (error) {
      if (error?.code === 'STARTUP_CANCELLED') {
        if (typeof recordCancellation === 'function') recordCancellation(version, name, startHome)
        pushLog(`启动已取消：${version}/${name}`)
        await emitState().catch(() => {})
      }
      throw error
    }
  })
  const settled = run.then(() => {}, () => {}).finally(() => {
    if (startChains.get(key) === settled) {
      startChains.delete(key)
      if (typeof startingVersions !== 'undefined') startingVersions.delete(key)
    }
  })
  startChains.set(key, settled)
  return run
}

export async function launchInstalled() {
  const live = primaryInstance()
  if (live?.status === 'running' && live.url) {
    return { version: live.version, url: live.url }
  }
  if (live?.status === 'starting') {
    // 已经在起：等它就行。重新走一遍启动流程会按「当前探测到的版本」拼实例键，
    // WSL 里的 dsh 恰好在这段时间升级时找不到这个正在起的实例，可能再起一个同目录的进程。
    const scope = live.backend === 'wsl'
      ? { backend: 'wsl', home: live.home, wslDistro: live.distro, wslHome: live.wslHome, wslWorkdir: live.wslWorkdir, wslUser: live.wslUser || '', ...(live.launchId ? { launchId: live.launchId } : {}) }
      : { home: live.home }
    const result = await launchScope.run(scope, () => waitUntilReady(live, live.version))
    return { version: live.version, url: result.url }
  }
  const installed = listedVersions(await loadConfig())
  if (!installed.length) return { version: null, url: null }
  const version = installed[0]
  const result = await start(version)
  return { version, url: result.url }
}

/**
 * 重启：多开下把在跑的实例都重启一遍（每个还用它自己的版本和 profile），一个都没跑就起一个。
 * 某个起不来不拦着后面的，但错误要往上抛——页面得知道有实例没回来。
 */
export async function restartInstalled() {
  const presets = safeLaunchPresets(loadSettingsSync().launchPresets)
  const targets = instanceList().map((proc) => {
    const preset = proc.launchId ? presets.find((item) => item.id === proc.launchId) : null
    // 启动项填 auto 的远端实例：重启要重新探测远端已装版本，拿上次记录的具体版本当钉子会报版本不一致。
    const remote = preset?.backend === 'wsl' || preset?.backend === 'ssh'
    const version = remote && preset.version === 'auto' ? 'auto' : proc.version
    return {
      version, profile: proc.profile, launchId: proc.launchId || '',
      scope: preset ? presetScope(preset) : { home: proc.home },
    }
  })
  if (!targets.length) return launchInstalled()
  await stop()
  let last = null
  let failure = null
  const results = await Promise.allSettled(targets.map(({ version, profile, scope, launchId }) =>
    launchScope.run({ ...scope, ...(launchId ? { launchId } : {}) }, () => start(version, profile))))
  for (const [index, result] of results.entries()) {
    if (result.status === 'fulfilled') last = { version: targets[index].version, profile: targets[index].profile, url: result.value.url }
    else failure = failure || result.reason
  }
  if (failure) throw failure
  return last
}

export function setHost(next) {
  host = { ...host, ...next }
  // 外壳自更新的进度/状态变化直接推给页面；服务在 Electron 主进程里，和 updater 同进程。
  if (typeof next.onShellUpdateState === 'function') {
    next.onShellUpdateState((state) => emit('shellUpdate', state))
  }
}

/**
 * dsh 自带的 profile 模板名（见 @deepseek-ai/dsh-app-boot 的 PROFILE_TEMPLATES）：
 * 这些名字首次使用时 dsh 会自动初始化。其余名字必须先在磁盘上存在（目录里有
 * package.json），否则 dsh 会直接拒绝启动——所以设置页只让人从可用列表里挑。
 */
// ---- Profile 轻量列举 + 重操作（创建/复制/原子重命名）按需加载 services/profiles.js ----
const TEMPLATE_PROFILES = ['web', 'headless', 'acp', 'sdk', 'sdk-minimal']

function initializedProfilesLite(root) {
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name !== 'node_modules' && !entry.name.startsWith('.') && existsSync(join(root, entry.name, 'package.json')))
      .map((entry) => entry.name)
      .sort()
  } catch {
    return []
  }
}

function listProfiles(root = join(homeDir(), 'profiles')) {
  const names = new Set(initializedProfilesLite(root))
  const current = PROFILE_NAME
  if (current) names.add(current)
  return [...names].sort()
}

function rebaseLocalDeps(manifest, fromDir, toDir) {
  let changed = false
  for (const key of ['dependencies', 'devDependencies', 'optionalDependencies']) {
    for (const [pkg, spec] of Object.entries(manifest?.[key] || {})) {
      const local = typeof spec === 'string' ? /^(file|link|portal):(.+)$/.exec(spec) : null
      if (!local) continue
      const target = isAbsolute(local[2]) ? local[2] : resolve(fromDir, local[2])
      const inside = target.startsWith(`${fromDir}${sep}`)
      const nextPath = (inside ? join(toDir, relative(fromDir, target)) : target).replaceAll('\\', '/')
      const value = `${local[1]}:${nextPath}`
      if (value === spec) continue
      manifest[key][pkg] = value
      changed = true
    }
  }
  return changed
}

let profilesServiceInstance = null
let profilesServicePromise = null
async function ensureProfilesService() {
  if (profilesServiceInstance) return profilesServiceInstance
  if (!profilesServicePromise) {
    profilesServicePromise = import('./services/profiles.js')
      .then(({ createProfilesService }) => {
        if (!profilesServiceInstance) {
          profilesServiceInstance = createProfilesService({
            getProfileName: () => PROFILE_NAME,
            setProfileName: (value) => { PROFILE_NAME = value },
            homeDir,
            defaultHome,
            profileDirOf,
            profileKey,
            packDataDir,
            packsPayload,
            startingProfiles,
            maintainingProfiles,
            instanceList,
            withIdleProfile,
            withIdleProfileIn,
            ensureProfileSkillsDir,
            profileSkeleton: async (name) => (await loadPacksModule()).profileSkeleton(name),
            runProfileInstall,
            pluginCommandVersion,
            onPortsUpdated: (saved) => {
              INSTANCE_PORTS = safeInstancePorts(saved.instancePorts)
              ENVIRONMENT_PORTS = liveEnvironmentPorts(saved)
            },
            onPluginCacheReset: () => { pluginUpdateCache.at = 0 },
            onRenameAutoFix: (home, from, name) => {
              if (lastAutoFix?.home === home && lastAutoFix.profile === from) lastAutoFix.profile = name
            },
            renameProfileInEnvironments,
            profileBootsWebIn,
            snapshot,
            emitState,
            pushLog,
            cliBlockedProfiles: CLI_BLOCKED_PROFILES,
          })
        }
        return profilesServiceInstance
      })
      .catch((error) => {
        profilesServicePromise = null
        throw error
      })
  }
  return profilesServicePromise
}
async function renameProfile(...args) { return (await ensureProfilesService()).renameProfile(...args) }
async function createProfile(...args) { return (await ensureProfilesService()).createProfile(...args) }
export { listProfiles, rebaseLocalDeps }

/** 整合包对话框的筛选器（只有 Windows 的对话框用得上）。 */
const PACK_FILE_FILTER_DSPACK = '实例文件 (*.dspack)|*.dspack|ZIP 压缩包 (*.zip)|*.zip|所有文件 (*.*)|*.*'
const ZIP_FILE_FILTER = 'ZIP 文件 (*.zip)|*.zip|所有文件 (*.*)|*.*'

/**
 * 下面这几个都只是在拼「要弹什么对话框」，真正怎么弹、怎么打开由 fileManager 决定
 * （契约见 filemanager-base.js）：页面里的 `<input type="file">` 拿不到本机绝对路径，
 * 浏览器也不给，所以这些事只能由管理页所在的本机进程来做。
 */
function pickDirectory(initialPath = '') {
  return fileManager.pickDirectory(initialPath)
}

function pickPackFile({ save = false, defaultName = '' } = {}) {
  return fileManager.pickFile({
    save,
    defaultName,
    filter: PACK_FILE_FILTER_DSPACK,
    title: save ? '导出实例' : '选择实例文件',
  })
}

/**
 * 选一个 ZIP（同步的导入 / 导出用）。
 * save = true 走「保存」对话框（可以是个还不存在的文件名），否则走「打开」对话框。
 */
function pickFile({ save = false, name = '' } = {}) {
  return fileManager.pickFile({
    save,
    defaultName: save ? (name || 'dsh-backup.zip') : '',
    filter: ZIP_FILE_FILTER,
    title: save ? '导出到哪个 ZIP 文件' : '选择要导入的 ZIP 文件',
    prompt: save ? '选择保存位置' : '选择 ZIP 文件',
  })
}

/**
 * 在文件管理器里定位一个文件。
 *
 * 只放行启动器自己的产物（刚导出的包、inbox 里的临时文件）——这个接口没有鉴权，
 * 做成「能打开任意路径」等于给本机开了个文件管理器后门。
 */
function revealPath(target) {
  const raw = String(target || '')
  if (!raw) throw new Error('先给一个路径')
  const value = resolve(raw)
  if (!existsSync(value)) throw new Error('这个路径不存在')
  const packsRoot = resolve(packsDir())
  const lastExport = lastExportPath ? resolve(lastExportPath) : ''
  const allowed = (lastExport && fileManager.samePath(value, lastExport))
    || fileManager.samePath(value, packsRoot)
    || fileManager.pathKey(value).startsWith(`${fileManager.pathKey(packsRoot)}${sep}`)
  if (!allowed) throw new Error('只支持显示整合包自己的文件')
  return fileManager.revealPath(value)
}

function openDirectory(dir) {
  return fileManager.openDirectory(dir)
}

/** 允许当作"本机"的主机名——打开本机页面、判断请求来源都用它。 */const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

/** 严格解析成本机 http(s) 地址；不是就抛错（前缀正则挡不住 `/?&calc` 这种尾巴）。 */
function assertLocalUrl(target) {
  let parsed
  try {
    parsed = new URL(String(target))
  } catch {
    throw new Error('只能打开本机地址')
  }
  if (!/^https?:$/.test(parsed.protocol) || !LOCAL_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error('只能打开本机地址')
  }
  return parsed.href
}

/**
 * Chromium 系浏览器（支持 --app= 应用窗口）的常见安装位置。
 * 顺序即优先级：先用户的 Chrome，再 Edge（Windows 自带，兜底最稳）。
 * DSH_CHROMIUM 可以指定一个，方便用便携版或专门指定某个浏览器。
 */
export function chromiumCandidates(env = process.env, platform = process.platform) {
  if (env.DSH_CHROMIUM) return [env.DSH_CHROMIUM]
  if (platform === 'darwin') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    ]
  }
  if (platform !== 'win32') return ['google-chrome', 'chromium', 'microsoft-edge']
  return [
    join(env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    join(env.ProgramFiles || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    join(env['ProgramFiles(x86)'] || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    join(env['ProgramFiles(x86)'] || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    join(env.ProgramFiles || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  ].filter(Boolean)
}

/** 找到可用的 Chromium 就返回它的路径，否则空串（调用方退回默认浏览器）。 */
export function findChromiumBrowser(env = process.env, platform = process.platform) {
  return chromiumCandidates(env, platform).find((file) => Boolean(file) && existsSync(file)) || ''
}

/** 应用窗口的参数：--app=<url> 打开的是没有地址栏、没有标签栏的独立窗口。 */
export function appWindowArgs(url) {
  return [`--app=${String(url)}`]
}

/** 用 Chromium 的应用窗口打开网址；找不到浏览器返回 false，交给调用方兜底。 */
function openInAppWindow(url) {
  const browser = findChromiumBrowser()
  if (!browser) return false
  try {
    execFile(browser, appWindowArgs(url), { windowsHide: true })
    pushLog(`用浏览器独立窗口打开：${basename(browser)}`)
    return true
  } catch (error) {
    pushLog(`浏览器独立窗口没打开（${error instanceof Error ? error.message : error}），改用默认浏览器`)
    return false
  }
}

/**
 * 内嵌窗口模式：本进程是被 DSH.exe / DSH-X.app 的原生外壳拉起来的（它设了
 * DSH_APP_WINDOW=1），它在 stdout 上收这一行约定标记（和 __DSH_SHOW__ 一个路子），
 * 收到就把地址装进它自己创建的窗口里。不经过浏览器进程——这正是这个模式存在的理由：
 * app 模式借的还是浏览器（只是没有地址栏），window 模式的窗口完全归启动器所有，
 * 关窗口 / 托盘 / 退出都由它说了算。
 */
const OPEN_SIGNAL = '__DSH_OPEN__'

/** 当前进程的能力视图：外壳注入的钩子 + 外壳设的环境变量（见 capabilities.js）。 */
function capabilities() {
  return detectCapabilities({ host })
}

/** 本进程是不是由原生外壳（DSH.exe / DSH-X.app）托管：只有它能开内嵌窗口。 */
function shellWindowHost() {
  return capabilities().windowHost
}

// 旧版外壳只认识独立窗口标记；单独报告标签页能力，避免新版页面选了内部打开却没有反应。
function internalTabsHost() {
  return capabilities().internalTabs
}

/**
 * 用实例身份而不是端口标识标签：重启换端口或 token 时仍能找到原来的页面。
 * 标题优先用启动项名称（用户认的是自己起的环境名，不是版本号）；不属于任何启动项的实例才退回「profile · 版本」。
 */
function backendFromHomeKey(home) {
  const text = String(home || '')
  if (text.startsWith('wsl://')) return 'wsl'
  if (text.startsWith('ssh://')) return 'ssh'
  return 'local'
}

export function internalTabTarget(instance, name = '') {
  const backend = instance.backend || backendFromHomeKey(instance.home)
  return {
    home: instance.home || '',
    profile: instance.profile || '',
    version: instance.version || '',
    homeName: instance.homeName || instance.home || '',
    // WSL / SSH 实例的 home 是 wsl:// 或 ssh:// 合成键，本身已经唯一；version 在启动等待阶段
    // 还可能是 auto（实际版本由远端里的 dsh 决定），带进 id 会让等待页和实例页
    // 变成两张标签，所以远端（WSL / SSH）的标签身份不包含版本。
    id: JSON.stringify([instance.home || '', (backend === 'wsl' || backend === 'ssh') ? '' : instance.version || '', instance.profile || '']),
    title: name || [instance.profile, instance.version].filter(Boolean).join(' · ') || 'DSH',
    url: instance.url || '',
    status: instance.status || 'stopped',
    managed: true,
  }
}

/**
 * 按外壳能力选择独立窗口、主窗口标签或系统浏览器；源码运行与旧外壳要能正常降级。
 */
export function openRoute(mode, shellWindow, internalTabs = false) {
  if (mode === 'internal' && shellWindow && internalTabs) return 'internal'
  return mode === 'window' && shellWindow ? 'window' : 'browser'
}

/** 只有管理服务自己的等待页可以提前声明实例身份；运行页始终从当前实例解析。 */
export function instanceTargetFromUrl(url, manager, instances, nameOf = () => '') {
  const parsed = new URL(url)
  const managerUrl = new URL(manager)
  // 等待页沿用浏览器的 localhost/IPv6 地址；只接受同协议同端口的受信回环别名，
  // 不能让另一个本机服务的 /booting 声明受管实例身份。
  const sameManager = parsed.origin === managerUrl.origin || (
    parsed.protocol === managerUrl.protocol && parsed.port === managerUrl.port &&
    LOCAL_HOSTS.has(parsed.hostname) && LOCAL_HOSTS.has(managerUrl.hostname)
  )
  if (sameManager && ['/booting', '/booting/'].includes(parsed.pathname)) {
    const home = parsed.searchParams.get('home') || ''
    const profile = parsed.searchParams.get('profile') || ''
    const version = parsed.searchParams.get('version') || ''
    if (!home || !profile || !version) return null
    return internalTabTarget({
      home, profile, version, backend: backendFromHomeKey(home),
      url, status: 'starting',
    }, parsed.searchParams.get('name') || '')
  }
  const instance = instances.find((proc) => proc.url && new URL(proc.url).origin === parsed.origin)
  return instance ? internalTabTarget(instance, nameOf(instance)) : null
}

/**
 * 交给系统默认程序打开。openMode 为 app 时优先用 Chromium 的应用窗口（更像个 App、
 * 没有地址栏），找不到 Chrome/Edge 就安静退回默认浏览器；为 window 时交给原生外壳
 * 自己的窗口（不经过浏览器进程）。
 *
 * Windows 走 `cmd /c start`，而 cmd 会把这行**再解析一遍**：URL 里的 `&` 是语句
 * 分隔符、`|<>^()%"` 各有含义，于是 `http://127.0.0.1:1/?&calc` 能直接跑起任意命令
 * （Node 只给含空格的参数加引号，而 URL 里通常没有空格）。所以这里只放行 cmd 会
 * 原样看待的字符——够用（本机地址就是 `http://127.0.0.1:端口/路径?k=v`），
 * 其余一律拒绝，比在字符串上做转义可靠。
 */
function openExternal(target, mode = OPEN_MODE, presentation) {
  const url = String(target)
  if (presentation !== undefined && presentation !== 'window') throw new Error('未知窗口打开方式')
  const explicit = presentation === 'window'
  const capable = shellWindowHost() && typeof host.presentInstance === 'function'
  if (explicit && !capable) throw new Error('独立实例窗口需要更新 DSH-X 桌面端')
  const route = explicit ? 'window' : openRoute(mode, shellWindowHost(), internalTabsHost())
  if (route === 'internal' || route === 'window') {
    const instanceTarget = instanceTargetFromUrl(url, `http://127.0.0.1:${PORT}/`, instanceList(), launchNameOf)
    if (explicit && !instanceTarget) throw new Error('无法识别此实例，请刷新启动器后重试')
    if (capable && instanceTarget) {
      instanceTarget.homeName = safeDshHomeNames(loadSettingsSync().dshHomeNames)[instanceTarget.home] || instanceTarget.homeName
      // 每次打开都遵循这次选中的方式；临时开窗不能把普通「打开」永久锁在独立窗口。
      return host.presentInstance(instanceTarget, { presentation: route, explicit: true })
    }
    // 外壳和核心独立更新：保留旧 hook 的参数形状，未知本机地址仍按旧协议打开。
    if (route === 'internal') {
      return host.openTab(instanceTarget || { id: new URL(url).origin, title: 'DSH', url, status: 'running', managed: false })
    }
    return host.openWindow(url)
  }
  if (mode === 'app' && /^https?:/i.test(url)) {
    if (openInAppWindow(url)) return
    pushLog('没找到 Chrome/Edge，改用系统默认浏览器打开')
  }
  // 剩下的交给系统默认程序：cmd 的元字符过滤之类的平台事项都在实现类里
  void fileManager.openUrl(url).catch((error) => pushLog(`打开地址失败：${error?.message || error}`))
}

function openLocalUrl(target, presentation) {
  return openExternal(assertLocalUrl(target), OPEN_MODE, presentation)
}

/**
 * 请求是不是来自本机。带 Origin 的只有浏览器：别的网页往 127.0.0.1 发跨站 POST 时
 * 会带上自己的 Origin（file:// 页面则是 `null`），而这个管理页没有任何鉴权，不挡的话
 * 任意网页都能让启动器装插件、起进程、开链接。托盘 / curl / 本机脚本不带 Origin。
 */
function sameSiteRequest(req) {
  const origin = req.headers.origin
  if (!origin) return true
  try {
    const parsed = new URL(origin)
    const originPort = parsed.port ? Number(parsed.port) : (parsed.protocol === 'https:' ? 443 : 80)
    return LOCAL_HOSTS.has(parsed.hostname.toLowerCase()) && originPort === PORT
  } catch {
    return false
  }
}

/** Host 头是不是我们自己（DNS rebinding 的请求里写的是攻击者的域名）。 */
function isLocalHostHeader(host) {
  if (!host) return true
  const match = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(String(host).trim().toLowerCase())
  if (!match) return false
  if (!LOCAL_HOSTS.has(match[1])) return false
  return !match[2] || Number(match[2]) === PORT
}

export { attachRemoteCoreSync, cleanupVersions, convertVersionToPnpm, defaultShareVersionInstall, handleRemoteCoreStatus, pruneDanglingLinks, pruneVersionStore, pruneVersions, reconcileStartupNpmBackups, recordLaunchUse, snapshot, stop, stopRemoteCoreInstance, syncRemoteCoreState }

/**
 * 停止实例：版本 + profile + 目录都给就停那一个组合；只给版本就停那个版本的全部
 * （同版本可能用不同 profile 或 DSH_HOME 各跑着一份）；都没给就全停（旧外壳兼容接口）。
 * 指名了一个没在跑的组合不算错，什么都不做——多开下页面和状态本来就可能差一拍。
 */
async function stop(version, profile = '', targetHome = '') {
  const wantedVersion = version ? safeVersion(version) : ''
  const wantedProfile = wantedVersion && profile ? safeProfile(profile) : ''
  // WSL / SSH 的 home 是合成键，不能过 Windows 的 safeDshHome。
  const remoteKey = (typeof parseWslHomeKey === 'function' ? parseWslHomeKey(targetHome) : null)
    || (typeof parseSshHomeKey === 'function' ? parseSshHomeKey(targetHome) : null)
  const home = remoteKey ? targetHome : targetHome ? safeDshHome(targetHome) : homeDir()
  // 停止动作先递增受影响 profile 的启停取消代次令牌，拦截还在准备阶段（尚未 spawn）的启动流程。
  if (!wantedVersion) {
    if (typeof bumpAllProfileStopGens === 'function') bumpAllProfileStopGens(targetHome ? home : '')
  } else if (wantedProfile) {
    if (typeof bumpProfileStopGen === 'function') bumpProfileStopGen(`${home}\0${wantedProfile}`)
  } else {
    if (typeof startingVersions !== 'undefined' && typeof bumpProfileStopGen === 'function') {
      for (const [key, ver] of startingVersions) {
        if ((ver === wantedVersion || ver === 'auto') && (!targetHome || key.startsWith(`${home}\0`))) {
          bumpProfileStopGen(key)
        }
      }
    }
    if (typeof startChains !== 'undefined' && typeof bumpProfileStopGen === 'function') {
      for (const key of startChains.keys()) {
        if (!targetHome || key.startsWith(`${home}\0`)) {
          const ver = typeof startingVersions !== 'undefined' ? startingVersions.get(key) : ''
          if (!ver || ver === wantedVersion || ver === 'auto') bumpProfileStopGen(key)
        }
      }
    }
  }
  const targets = !wantedVersion
    ? instanceList().filter((proc) => !targetHome || proc.home === home)
    : wantedProfile
      ? instanceList().filter((proc) => proc.version === wantedVersion && proc.profile === wantedProfile && proc.home === home)
      : instanceList().filter((proc) => proc.version === wantedVersion && (!targetHome || proc.home === home))
  // helper 等待旧端口释放的间隙也要撤销能力，不能让已停止的实例在后台复活。
  for (const [key, link] of instanceLinks) {
    if ((!wantedVersion || link.version === wantedVersion) && (!wantedProfile || link.profile === wantedProfile)
      && ((!wantedVersion && !targetHome) || link.home === home || (!targetHome && !wantedProfile))) {
      // 已回连但还在等旧进程退出的继任者也要确认死亡，才能允许下一次启动占用 profile。
      for (const child of link.pending()) targets.push({ version: link.version, profile: link.profile, home: link.home, child, instanceLink: link })
      link.revokeAdmission()
    }
  }
  if (!targets.length) return
  for (const proc of targets) {
    if (typeof bumpProfileStopGen === 'function') bumpProfileStopGen(`${proc.home}\0${proc.profile}`)
    proc.status = 'stopping'
  }
  await emitState()
  const stuck = []
  await Promise.all(targets.map(async (proc) => {
    const label = `${proc.version}/${proc.profile}`
    try {
      if (await terminateProcess(proc)) {
        if (typeof remoteAccess !== 'undefined' && remoteAccess && typeof remoteInstanceKey === 'function') {
          remoteAccess.clearInstanceCookies(remoteInstanceKey(proc))
        }
        // 'exit' 处理器会删记录，这里兜底：事件已经错过时别留下幽灵条目
        if (instances.get(proc.key)?.child === proc.child) instances.delete(proc.key)
        return
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      stuck.push(`${label}（${msg}）`)
      if (proc.status === 'stopping') proc.status = proc.disconnected ? 'disconnected' : (proc.url ? 'running' : 'starting')
      return
    }
    // 进程还活着就不能当真停掉了。原来这里超时后一删了之，等于把孤儿丢给系统：重启会在
    // 同一份 profile / 端口上再起一份，就是「文件被占用」的来源。现在保留跟踪记录、把状态
    // 退回去（页面上的停止/重启按钮还能再点一次），并把错误抛给用户。
    stuck.push(proc.child?.pid ? `${label}（PID ${proc.child.pid}）` : `${label}（${proc.stopError || '未退出'}）`)
    proc.status = proc.disconnected ? 'disconnected' : (proc.url ? 'running' : 'starting')
  }))
  await emitState()
  if (stuck.length) {
    throw new Error(`停止失败：${stuck.join('、')} 的进程没有退出，可能还占着端口或插件文件；请再试一次，或在任务管理器里结束它`)
  }
}

async function uninstallSystem(ver) {
  const system = detectSystemDsh()
  if (!system || system.version !== ver) throw new Error(`${ver} 未安装`)
  pushLog(`卸载系统 ${ver}`)
  await rm(system.root, { recursive: true, force: true })
  const prefix = dirname(dirname(dirname(system.root)))
  if (!IS_WINDOWS) {
    // POSIX 的全局包在 <prefix>/lib/node_modules，命令是 <prefix>/bin/dsh 这个符号链接。
    // 包删掉之后它就悬空了，existsSync 会跟着链接判成不存在，所以用 lstat；也只删链接，
    // 同名的普通文件不是 npm 装的，不碰。
    const link = join(dirname(prefix), 'bin', 'dsh')
    try {
      if (lstatSync(link).isSymbolicLink()) await rm(link, { force: true })
    } catch {
      // 没有就算了
    }
    return
  }
  for (const name of ['dsh', 'dsh.cmd', 'dsh.ps1']) {
    const file = join(prefix, name)
    if (existsSync(file)) await rm(file, { force: true })
  }
}

async function uninstall(version) {
  const ver = safeVersion(version)
  if (optimizingVersion === ver) throw new Error('正在优化此版本的依赖，请稍后再移除')
  // 这个版本可能有多个 profile 的本地实例在跑，任何一个在都不能卸；远端同名实例不阻挡本地版本卸载。
  if (instanceList().some((proc) => proc.version === ver && isLocalVersionInstance(proc))) throw new Error('请先停止再移除')
  if (cleanupState) throw new Error('正在清理旧版本，请稍后再移除')
  if (uninstallingVersion) throw new Error(`正在移除 ${uninstallingVersion}，请稍后再移除`)
  if (installing) throw new Error(optimizingVersion ? `正在优化 ${optimizingVersion} 的依赖，请稍后再移除` : `正在安装 ${installing}，请稍后再移除`)
  if (pendingVersionInstall) throw new Error(`正在安装 ${pendingVersionInstall}，请稍后再移除`)
  if (pluginBusy) throw new Error('正在安装插件或整合包，请稍后再移除')
  if (startChains.size || startingProfiles.size || startingVersions.size) throw new Error('正在启动实例，请稍后再移除')
  uninstallingVersion = ver
  try {
    revokeIdleInstanceLinks(link => link.version === ver)
    const [config, settings] = await Promise.all([loadConfig(), loadSettings()])
    if (startChains.size || startingProfiles.size || startingVersions.size || instanceList().some((proc) => proc.version === ver && isLocalVersionInstance(proc))) {
      throw new Error('正在启动实例，请稍后再移除')
    }
    const versions = listedVersions(config)
    if (!versions.includes(ver)) throw new Error(`${ver} 未安装`)
    // 卸载保护与概述 / 清理同源：越过「保留名额」可以显式卸载，但被启动项钉住、留作回退、
    // 环境固定或系统安装被引用时不能删——删了启动项下次启动得重装，回退也会断。原因里点名具体启动项 / 环境。
    await ensureRetentionEnvironments()
    const protection = explainVersionsToKeep(versions, { ...versionRetentionSignals(settings), quota: false })
    const blocking = protection.reasons.get(ver) || []
    if (blocking.length) {
      throw new Error(`不能卸载 ${ver}：${blocking.map((reason) => reason.label).join('；')}（请先修改或删除对应的启动项/环境）`)
    }
    let wasPnpm = false
    if (isManaged(ver)) {
      // 删前读记录：pnpm 共享存储版本卸载后 store 可能留下孤立内容。卸载本身不立刻 prune（全量扫 store 太贵），
      // 只置 pending 让页面/CLI 可以手动回收；下一次清理删掉 pnpm 版本时也会顺带回收。
      wasPnpm = readInstallRecord(versionDir(ver))?.installer === 'pnpm'
      pushLog(`移除 ${ver}`)
      await rm(versionDir(ver), { recursive: true, force: true })
    }
    const cache = compileCacheDir(DATA, ver)
    if (cache) await rm(cache, { recursive: true, force: true }).catch(() => {})
    await removePluginProfilesForVersion(ver, APP_DIR)
    forgetNodeModulesStats(versionDir(ver))
    forgetStoreStats()
    const system = detectSystemDsh()
    if (system?.version === ver) await uninstallSystem(ver)
    config.versions = versions.filter((item) => item !== ver)
    await saveConfig(config)
    await dropInstancePorts(ver)
    if (wasPnpm) storePrunePending = true
    await emitState()
  } finally {
    if (uninstallingVersion === ver) uninstallingVersion = null
  }
}

function readJson(req) {
  const pathname = req.url?.split('?')[0] || ''
  // 除技能包上传外统一限制 4 MB，避免超大 POST 把内存打满
  return readHttpJson(req, {
    maxBytes: pathname === '/api/skills/preview' ? 48 * 1024 * 1024 : 4 * 1024 * 1024,
    tooLargeMessage: pathname === '/api/skills/preview' ? '技能上传内容过大' : '请求体过大',
  })
}

/** MCP 检测同时跑几台；stdio 探测要起真进程，别一次全放出去。 */
const PROBE_CONCURRENCY = 3
/** 检测超时：默认 20s，允许页面调，夹在 2s - 120s 之间。 */
function probeTimeout(value) {
  const ms = Number(value)
  if (!Number.isFinite(ms) || ms <= 0) return 20000
  return Math.min(120000, Math.max(2000, Math.round(ms)))
}

/**
 * 探测用的环境：把启动器自带的 node/npx 放到 PATH 最前，但**不**继承 NODE_OPTIONS——
 * 那是启动器给 dsh 自己挂的加载钩子，塞给被测的 MCP 程序只会添乱。
 */
function probeEnv() {
  const env = { ...process.env, ...RUNTIME_NODE_ENV, ...proxyEnv(), PATH: withBundledRuntime(process.env.PATH || '') }
  delete env.NODE_OPTIONS
  return env
}

/** 内存缓存每个 (home, profile) 最近一次 MCP 探测结果，供 GET /api/mcp 与 GET /api/mcp/detail 回填就绪灯。 */
const mcpProbeCache = new Map()
const MCP_PROBE_CACHE_MAX_SCOPES = 64

function mcpProbeScopeKey(profile = PROFILE_NAME) {
  return `${fileManager.pathKey(homeDir())}\0${profile}`
}

function recordMcpProbeResults(profile, results) {
  if (!Array.isArray(results) || !results.length) return
  const key = mcpProbeScopeKey(profile)
  let bucket = mcpProbeCache.get(key)
  if (!bucket) {
    bucket = new Map()
    mcpProbeCache.set(key, bucket)
    while (mcpProbeCache.size > MCP_PROBE_CACHE_MAX_SCOPES) {
      const oldest = mcpProbeCache.keys().next().value
      mcpProbeCache.delete(oldest)
    }
  } else {
    mcpProbeCache.delete(key)
    mcpProbeCache.set(key, bucket)
  }
  const nowTs = Date.now()
  for (const item of results) {
    if (!item || typeof item !== 'object') continue
    const entry = { ...item, probedAt: Number(item.probedAt) || nowTs }
    if (entry.id) bucket.set(String(entry.id), entry)
    if (entry.serverName) bucket.set(String(entry.serverName), entry)
  }
}

function getMcpProbeResults(profile = PROFILE_NAME) {
  const bucket = mcpProbeCache.get(mcpProbeScopeKey(profile))
  if (!bucket || !bucket.size) return {}
  return Object.fromEntries(bucket.entries())
}

function lookupMcpProbeResult(profile, { id = '', serverName = '' } = {}) {
  const bucket = mcpProbeCache.get(mcpProbeScopeKey(profile))
  if (!bucket) return null
  if (id && bucket.has(String(id))) return bucket.get(String(id))
  if (serverName && bucket.has(String(serverName))) return bucket.get(String(serverName))
  return null
}

function forgetMcpProbeResult(profile, { id = '', serverName = '' } = {}) {
  const bucket = mcpProbeCache.get(mcpProbeScopeKey(profile))
  if (!bucket) return
  if (id) bucket.delete(String(id))
  if (serverName) bucket.delete(String(serverName))
}

/** 缓存插件市场最近返回过的条目（按包名索引），供 GET /api/plugins/detail 快速读取元数据。 */
const pluginMarketEntryCache = new Map()
const PLUGIN_MARKET_ENTRY_CACHE_MAX = 2000

function rememberPluginMarketEntries(entries) {
  if (!Array.isArray(entries)) return
  for (const item of entries) {
    if (!item || typeof item !== 'object' || !item.name) continue
    const key = String(item.name)
    if (pluginMarketEntryCache.has(key)) pluginMarketEntryCache.delete(key)
    pluginMarketEntryCache.set(key, item)
    while (pluginMarketEntryCache.size > PLUGIN_MARKET_ENTRY_CACHE_MAX) {
      const oldest = pluginMarketEntryCache.keys().next().value
      pluginMarketEntryCache.delete(oldest)
    }
  }
}

/**
 * MCP 状态检测：对每台服务器真起一次进程 / 真连一次端点，走 MCP initialize 握手。
 * 结果只回给页面并在服务端内存中按 home + profile 短暂缓存，不落盘。
 */
async function probeMcpServers(targets, timeoutMs, onResult) {
  const { probeMcpServer } = await loadMcpModule()
  const results = new Array(targets.length)
  let cursor = 0
  const workers = Array.from({ length: Math.min(PROBE_CONCURRENCY, targets.length) }, async () => {
    for (;;) {
      const index = cursor
      cursor += 1
      if (index >= targets.length) return
      const server = targets[index]
      const result = server.broken
        ? {
          serverName: server.serverName,
          id: String(server.id || ''),
          transport: server.transport,
          ok: false,
          stage: 'broken',
          detail: server.error || '条目损坏，无法检测',
          ms: 0,
          probedAt: Date.now(),
        }
        : await probeMcpServer(server, { timeoutMs, env: probeEnv(), cwd: profileDir(), clientName: `dsh-x ${APP_VERSION}` })
      results[index] = result
      onResult?.(result)
    }
  })
  await Promise.all(workers)
  return results
}

function send(res, status, body, type = 'application/json; charset=utf-8', headers = {}) {
  sendHttpResponse(res, status, body, type, headers, { shuttingDown })
}

async function exportLogs() {
  logWriter.flush()
  const chunks = []
  for (const path of [`${LOG_FILE}.1`, LOG_FILE]) {
    try {
      chunks.push(await readFile(path, 'utf8'))
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
  }
  return redact(chunks.length ? chunks.join('') : logs.join('\n'), secretValues)
}

/**
 * 读取指定启动项的完整日志（先 flush 缓冲，再按 .log.1 → .log 顺序异步拼接，口径与 exportLogs 一致）。
 */
async function readLaunchLog(id) {
  launchLogWriters.get(id)?.flush()
  const base = join(LAUNCH_LOG_DIR, `launch-${id}.log`)
  const chunks = []
  let found = false
  let at = null
  for (const path of [`${base}.1`, base]) {
    try {
      chunks.push(await readFile(path, 'utf8'))
      found = true
      if (path === base) {
        try { at = (await stat(path)).mtimeMs } catch { /* ignore */ }
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
  }
  if (found && at === null) {
    try { at = (await stat(`${base}.1`)).mtimeMs } catch { /* ignore */ }
  }
  return { found, text: chunks.join(''), at }
}

// 会话批量路由辅助与 `/api/sessions/*` 路由器（收拢在 routes/sessions.js，按需动态加载）
export { executeSessionBatch, partitionSessionItemsByTarget }

let sessionsRouterInstance = null
let sessionsRouterPromise = null
async function ensureSessionsRouter() {
  if (sessionsRouterInstance) return sessionsRouterInstance
  if (!sessionsRouterPromise) {
    sessionsRouterPromise = Promise.all([
      import('./routes/sessions.js'),
      ensureEnvironmentsOrchestrator(),
    ]).then(([{ createSessionsRouter }, envOrch]) => {
      if (!sessionsRouterInstance) {
        sessionsRouterInstance = createSessionsRouter({
          send,
          fileManager,
          loadSettings,
          loadConfig,
          knownHomes: envOrch.knownHomes,
          defaultHome,
          getProfileName: () => PROFILE_NAME,
          getWslSettings: () => WSL_SETTINGS,
          getConnectionRuntime: () => CONNECTION_RUNTIME,
          environmentStore: envOrch.environmentStore,
            instanceList,
            listProfiles,
            remoteCoreForSsh,
            remoteCoreForTarget,
            presetScope,
            resolvePresetVersion,
            launchScope,
            start,
            stop,
            openLocalUrl,
            pushLog,
            getFederationController: () => federation,
          })
        }
        return sessionsRouterInstance
      })
      .catch((error) => {
        sessionsRouterPromise = null
        throw error
      })
  }
  return sessionsRouterPromise
}

let mcpSkillsRouterInstance = null
let mcpSkillsRouterPromise = null
async function ensureMcpSkillsRouter() {
  if (mcpSkillsRouterInstance) return mcpSkillsRouterInstance
  if (!mcpSkillsRouterPromise) {
    mcpSkillsRouterPromise = Promise.all([
      import('./routes/mcp-skills.js'),
      loadSkillsModule(),
    ]).then(([{ createMcpSkillsRouter }, skillsMod]) => {
      if (!mcpSkillsRouterInstance) {
        mcpSkillsRouterInstance = createMcpSkillsRouter({
          send,
          loadMcpModule,
          targetMcpProfile,
          patchFileFor,
          getMcpProbeResults,
          lookupMcpProbeResult,
          forgetMcpProbeResult,
          recordMcpProbeResults,
          probeMcpServers,
          probeTimeout,
          loadSettingsSync,
          ensureMcpMarketClient,
          editProfile,
          pushLog,
          targetSkillsProfile,
          skillsPayload: skillsPayloadSync,
          getProfileName: () => PROFILE_NAME,
          ensureCuratedSkillsClient,
          getCuratedSkillsClient: () => curatedSkillsClientInstance,
          ensureSkillMarketClient,
          builtinSkillSource: skillsMod.BUILTIN_SKILL_SOURCE,
          resolveBuiltinSkillDir: skillsMod.resolveBuiltinSkillDir,
          listBuiltinSkillMarketItems: skillsMod.listBuiltinSkillMarketItems,
          prepareBuiltinSkillImport: skillsMod.prepareBuiltinSkillImport,
          prepareSkillImport: skillsMod.prepareSkillImport,
          installSkillPackages: skillsMod.installSkillPackages,
          rootDirOf: skillsMod.rootDirOf,
          skillRoots: skillsMod.skillRoots,
          readSkill: skillsMod.readSkill,
          createSkill: skillsMod.createSkill,
          removeSkill: skillsMod.removeSkill,
          setSkillEnabled: skillsMod.setSkillEnabled,
          setLocalSkillsEnabled: skillsMod.setLocalSkillsEnabled,
          rootDir: ROOT,
          getUpdateSource: () => UPDATE_SOURCE,
          homeDir,
          profileDirOf,
          syncActiveProfileSkills,
          loadToolMarketsModule,
          isRemoteDesktopAppRequest,
          remoteHostOnlyError: REMOTE_HOST_ONLY_ERROR,
          openDirectory,
        })
      }
      return mcpSkillsRouterInstance
    })
      .catch((error) => {
        mcpSkillsRouterPromise = null
        throw error
      })
  }
  return mcpSkillsRouterPromise
}

let onboardingRouterInstance = null
let onboardingRouterPromise = null
async function ensureOnboardingRouter() {
  if (onboardingRouterInstance) return onboardingRouterInstance
  if (!onboardingRouterPromise) {
    onboardingRouterPromise = Promise.all([
      import('./routes/onboarding.js'),
      loadSkillsModule(),
    ]).then(([{ createOnboardingRouter }, skillsMod]) => {
      if (!onboardingRouterInstance) {
        onboardingRouterInstance = createOnboardingRouter({
          send,
          getProfileName: () => PROFILE_NAME,
          homeDir,
          skillRoots: skillsMod.skillRoots,
          hasSkillNamed: skillsMod.hasSkillNamed,
          rootDirOf: skillsMod.rootDirOf,
          resolveBuiltinSkillDir: skillsMod.resolveBuiltinSkillDir,
          prepareBuiltinSkillImport: skillsMod.prepareBuiltinSkillImport,
          installSkillPackages: skillsMod.installSkillPackages,
          syncActiveProfileSkills,
          rootDir: ROOT,
          loadSettings,
          saveSettings,
          pushLog,
          emitState,
        })
      }
      return onboardingRouterInstance
    })
      .catch((error) => {
        onboardingRouterPromise = null
        throw error
      })
  }
  return onboardingRouterPromise
}

let pluginsRouterInstance = null
let pluginsRouterPromise = null
async function ensurePluginsRouter() {
  if (pluginsRouterInstance) return pluginsRouterInstance
  if (!pluginsRouterPromise) {
    pluginsRouterPromise = Promise.all([
      import('./routes/plugins.js'),
      loadPluginsModule(),
      loadRecoveryModule(),
      loadEnvironmentsModule(),
      ensureEnvironmentsOrchestrator(),
      ensurePluginsPacksService(),
    ]).then(([{ createPluginsRouter }, pluginsMod, _recoveryMod, envMod, envOrch, ppSvc]) => {
      if (!pluginsRouterInstance) {
        pluginsRouterInstance = createPluginsRouter({
          send,
          readJson,
          safeVersion,
          safeProfile,
          safeEnvironmentId: safeEnvironmentIdLite,
          safePluginMarketSources,
          getProfileName: () => PROFILE_NAME,
          getUpdateSource: () => UPDATE_SOURCE,
          getPluginBusy: () => pluginBusy,
          setPluginBusy: (value) => { pluginBusy = value },
          invalidatePluginUpdateCache: () => { pluginUpdateCache.at = 0 },
          pluginProfileReport,
          requestPluginProfileRefresh,
          scanInstalled,
          binPath,
          loadPreUpdateModule,
          profileDirOf,
          loadSettingsSync,
          environmentStore: envOrch.environmentStore,
          effectivePlugins: envMod.effectivePlugins,
          getCuratedPluginsClient: () => curatedPluginsClientInstance,
          ensureCuratedPluginsClient,
          getPluginMarketClient: () => pluginMarketClientInstance,
          ensurePluginMarketClient,
          pluginMarketEntryCache,
          rememberPluginMarketEntries,
          desktopPlugins: DESKTOP_PLUGINS,
          readPluginDetail: pluginsMod.readPluginDetail,
          homeDir,
          currentRegistry,
          packsPayload: ppSvc.packsPayload,
          listPlugins: pluginsMod.listPlugins,
          autoFixForHome,
          recoveryPayload: recoveryPayloadSync,
          checkPluginUpdates,
          resolvePluginInput,
          normalizePluginSpec,
          bundleNameOf: pluginsMod.bundleNameOf,
          resolveGithubPlugin,
          profileDependencies,
          pluginCommandVersion,
          addPlugin,
          removePlugin,
          editProfile,
          setPluginEnabled: pluginsMod.setPluginEnabled,
          updateAllPlugins,
          updatePlugin,
          versionRe: VERSION_RE,
          incompatibleDirectDeps,
          runPluginCommand,
          pushLog,
        })
      }
      return pluginsRouterInstance
    })
      .catch((error) => {
        pluginsRouterPromise = null
        throw error
      })
  }
  return pluginsRouterPromise
}

function findLiveRemoteCore(connection) {
  if (!connection) return null
  if (connection.kind === 'wsl') {
    return findWslRemoteCore({ distro: connection.wslDistro, user: connection.wslUser || '', version: APP_VERSION })
  }
  return findSshRemoteCoreIfLoaded(connection.id, APP_VERSION)
}

/**
 * 为设备作用域代理与跨设备环境同步获取可用的远端 core：
 * - 已在运行的 core 直接复用；
 * - 正在执行或等待安装确认的连接返回 remote-not-prepared，避免并发重复安装；
 * - 未安装 dsh-x-core 的新设备通过 inspectInstall 识别并返回 remote-not-prepared，交由前端引导用户确认安装；
 * - 已安装但休眠的 core 自动唤醒并复用。
 */
async function ensureRemoteCoreForConnection(connection, remoteHome = '~/.dsh') {
  if (connection.kind === 'ssh') await loadSshModules()
  const live = findLiveRemoteCore(connection)
  if (!live?.running) {
    const prepare = CONNECTION_PREPARES.get(connection.id)
    if (prepare && (prepare.status === 'running' || prepare.status === 'awaiting-install')) {
      const { REMOTE_PROXY_ERROR } = await loadRemoteProxyModule()
      const error = new Error(prepare.status === 'awaiting-install'
        ? '远程设备正在等待确认安装 dsh-x-core，请先完成连接初始化'
        : '远程设备正在连接并初始化 dsh-x-core，请稍候')
      error.remoteProxyCode = REMOTE_PROXY_ERROR.REMOTE_NOT_PREPARED
      error.prepareStatus = prepare.status
      throw error
    }
    const stored = loadSettingsSync()
    const candidate = connection.kind === 'wsl'
      ? (await loadRemoteCoreModule()).getWslRemoteCore({
        distro: connection.wslDistro,
        user: connection.wslUser || '',
        version: APP_VERSION,
        packageSpec: String(process.env.DSH_CORE_TARBALL || '').trim() || undefined,
        proxy: resolveProxy(),
      })
      : (await loadSshModules()).getSshRemoteCore({
        connection,
        version: APP_VERSION,
        secrets: await connectionSecretsForAsync(connection),
        source: stored.downloadSource || 'official',
        cacheDir: DATA,
      })
    if (!candidate._installed) {
      const inspected = await candidate.inspectInstall()
      if (!inspected?.installed) {
        const { REMOTE_PROXY_ERROR } = await loadRemoteProxyModule()
        const error = new Error('远程设备尚未安装 dsh-x-core，请先连接并初始化远端环境')
        error.remoteProxyCode = REMOTE_PROXY_ERROR.REMOTE_NOT_PREPARED
        throw error
      }
      candidate._installed = true
    }
  }
  return (await ensureRemoteNodes()).openConnectionCore(connection, remoteHome || '~/.dsh')
}

/** 统一出站远程节点注册表（按需懒加载）：将 WSL / SSH / 多端互通（Federation）收口到同一套节点传输接口。 */
let remoteNodesInstance = null
let remoteNodesPromise = null
async function ensureRemoteNodes() {
  if (remoteNodesInstance) return remoteNodesInstance
  if (!remoteNodesPromise) {
    remoteNodesPromise = import('./services/remote-nodes.js')
      .then(({ createRemoteNodeRegistry }) => {
        if (!remoteNodesInstance) {
          remoteNodesInstance = createRemoteNodeRegistry({
            getConnections: () => CONNECTIONS,
            getFederationDevice: (deviceId) => {
              if (!federation) return null
              const peer = federation.listPeers().find((item) => item.deviceId === deviceId) || null
              if (!peer) return null
              return {
                id: peer.deviceId,
                name: peer.name || peer.deviceId,
                online: Boolean(peer.online),
                dshHome: peer.dshHome || '',
                requestPayload: (path, opts) => federation.peerRequestPayload(peer.deviceId, path, opts),
              }
            },
            openWslCore: (opts) => remoteCoreForTarget(opts),
            openSshCore: (connection, home) => remoteCoreForSsh(connection, home),
            ensurePreparedCore: ensureRemoteCoreForConnection,
            stopWslCore: ({ distro, user }) => stopWslRemoteCore({ distro, user, version: APP_VERSION }),
            stopSshCore: (connectionId) => stopSshRemoteCoreIfLoaded(connectionId),
          })
        }
        return remoteNodesInstance
      })
      .catch((error) => {
        remoteNodesPromise = null
        throw error
      })
  }
  return remoteNodesPromise
}

let taskRpcHandlerInstance = null
let taskRpcHandlerPromise = null
async function ensureTaskRpcHandler() {
  if (taskRpcHandlerInstance) return taskRpcHandlerInstance
  if (!taskRpcHandlerPromise) {
    taskRpcHandlerPromise = import('./services/task-rpc.js')
      .then(({ createTaskRpcHandler }) => {
        if (taskRpcHandlerInstance) return taskRpcHandlerInstance
        taskRpcHandlerInstance = createTaskRpcHandler({
          getLaunchPresets: () => safeLaunchPresets(loadSettingsSync().launchPresets),
          getRunningInstances: () => instanceList(),
          getDefaultProfile: () => PROFILE_NAME,
          getDefaultDshHome: () => DSH_HOME,
        })
        return taskRpcHandlerInstance
      })
      .catch((error) => {
        taskRpcHandlerPromise = null
        throw error
      })
  }
  return taskRpcHandlerPromise
}

let remoteProxyRouterInstance = null
let remoteProxyRouterPromise = null
async function ensureRemoteProxyRouter() {
  if (remoteProxyRouterInstance) return remoteProxyRouterInstance
  if (!remoteProxyRouterPromise) {
    remoteProxyRouterPromise = Promise.all([
      loadRemoteProxyModule(),
      ensureEnvironmentsOrchestrator(),
      ensureRemoteNodes(),
    ]).then(([{ createRemoteProxyRouter }, envOrch, remoteNodes]) => {
      if (remoteProxyRouterInstance) return remoteProxyRouterInstance
      remoteProxyRouterInstance = createRemoteProxyRouter({
        send,
        readJson: readHttpJson,
        getConnections: () => CONNECTIONS,
        getAppVersion: () => APP_VERSION,
        getConnectionRuntime: () => CONNECTION_RUNTIME,
        getConnectionPrepares: () => CONNECTION_PREPARES,
        getConnectionTests: () => CONNECTION_TESTS,
        instanceList,
        findLiveCore: findLiveRemoteCore,
        ensureRemoteCore: ensureRemoteCoreForConnection,
        remoteNodes,
        exportLocalEnvironment: (body) => envOrch.ENVIRONMENT_ROUTES['/api/environments/export'](body),
        inspectLocalEnvironmentImport: (body) => envOrch.ENVIRONMENT_ROUTES['/api/environments/import/inspect'](body),
        importLocalEnvironment: (body) => envOrch.ENVIRONMENT_ROUTES['/api/environments/import'](body),
        packInboxDir,
        redact: (text) => redact(text, secretValues),
        pushLog,
        emitState,
      })
      return remoteProxyRouterInstance
    })
      .catch((error) => {
        remoteProxyRouterPromise = null
        throw error
      })
  }
  return remoteProxyRouterPromise
}

/**
 * 插件桌面 API 的能力清单（GET /api/desktop）。
 *
 * available 只有真外壳接上 host.desktop 时为真：浏览器模式（node start.js）和旧外壳
 * 都没有这层能力。通知开关和外壳读的是同一份 settings.json，插件可以先看它决定
 * 要不要退回页面内提示。
 */
function desktopPayload() {
  const desktop = host.desktop
  // 外壳的 info 坏了不该让整份能力清单失败：插件至少还能看到 available 和 capabilities。
  let info = {}
  try {
    info = (desktop && typeof desktop.info === 'function' ? desktop.info() : null) || {}
  } catch {
    info = {}
  }
  const settings = loadSettingsSync()
  return {
    api: DESKTOP_API_VERSION,
    available: Boolean(desktop),
    platform: process.platform,
    capabilities: desktop ? [...DESKTOP_CAPABILITIES] : [],
    notifications: {
      enabled: settings.taskNotifications !== false,
      sound: settings.notificationSound !== false,
    },
    theme: typeof info.theme === 'string' ? info.theme : '',
    versions: { core: APP_VERSION, ...(info.versions && typeof info.versions === 'object' ? info.versions : {}) },
  }
}

// ---- 远端连接准备与运行态管理（按需加载 services/connections-prepare.js） ----
let connectionsPrepareInstance = null
let connectionsPreparePromise = null
async function ensureConnectionsPrepare() {
  if (connectionsPrepareInstance) return connectionsPrepareInstance
  if (!connectionsPreparePromise) {
    connectionsPreparePromise = import('./services/connections-prepare.js')
      .then(async ({ createConnectionsPrepareService }) => {
        if (!connectionsPrepareInstance) {
          const [rcMod, wMod] = await Promise.all([
            loadRemoteCoreModule().catch(() => null),
            loadWslModule().catch(() => null),
          ])
          connectionsPrepareInstance = createConnectionsPrepareService({
            getDataDir: () => DATA,
            getAppVersion: () => APP_VERSION,
            getConnections: () => CONNECTIONS,
            setConnections: (list) => { CONNECTIONS = list },
            setSshPorts: (ports) => { SSH_PORTS = ports },
            getWslSettings: () => WSL_SETTINGS,
            connectionTests: CONNECTION_TESTS,
            connectionRuntime: CONNECTION_RUNTIME,
            connectionPrepares: CONNECTION_PREPARES,
            connectionLogs: CONNECTION_LOGS,
            connectionSecretsStore,
            connectionSecretsForAsync,
            loadSettings,
            loadSettingsSync,
            saveSettings,
            dropRemoteShadowInstances,
            stopSshRemoteCore: stopSshRemoteCoreIfLoaded,
            liveInstanceList,
            resolveProxy,
            getWslRemoteCore: (...args) => rcMod.getWslRemoteCore(...args),
            getSshRemoteCore: (opts) => {
              if (!sshModules) throw new Error('SSH 模块尚未初始化')
              return sshModules.getSshRemoteCore(opts)
            },
            rememberSshHostKey,
            listWslDistros,
            pickDistro,
            createWslBackend: (...args) => wMod.createWslBackend(...args),
            testSshConnection: async (connection, secrets) => (await loadSshModules()).testSshConnection(connection, secrets),
            resolveRemoteHome,
            emit,
            emitState,
          })
        }
        return connectionsPrepareInstance
      })
      .catch((error) => {
        connectionsPreparePromise = null
        throw error
      })
  }
  return connectionsPreparePromise
}
function publicPrepare(session) {
  if (connectionsPrepareInstance) return connectionsPrepareInstance.publicPrepare(session)
  return session || null
}
function publicConnectionRuntime() {
  if (connectionsPrepareInstance) return connectionsPrepareInstance.publicConnectionRuntime()
  if (!CONNECTIONS.length && !CONNECTION_RUNTIME.size) return {}
  return Object.fromEntries(CONNECTION_RUNTIME)
}
function setConnectionRuntime(id, patch) {
  if (connectionsPrepareInstance) return connectionsPrepareInstance.setConnectionRuntime(id, patch)
  const prev = CONNECTION_RUNTIME.get(id) || {}
  CONNECTION_RUNTIME.set(id, { ...prev, ...patch, updatedAt: Date.now() })
}
function appendConnectionLog(id, level, message) {
  if (connectionsPrepareInstance) return connectionsPrepareInstance.appendConnectionLog(id, level, message)
  let list = CONNECTION_LOGS.get(id)
  if (!list) { list = []; CONNECTION_LOGS.set(id, list) }
  list.push({ at: Date.now(), level, message })
  if (list.length > 200) list.splice(0, list.length - 200)
}
async function saveConnectionFromBody(body) { return (await ensureConnectionsPrepare()).saveConnectionFromBody(body) }
async function removeConnectionById(id) { return (await ensureConnectionsPrepare()).removeConnectionById(id) }
async function startConnectionPrepare(connection) { return (await ensureConnectionsPrepare()).startConnectionPrepare(connection) }
async function confirmConnectionPrepare(id) { return (await ensureConnectionsPrepare()).confirmConnectionPrepare(id) }
async function cancelConnectionPrepare(id) { return (await ensureConnectionsPrepare()).cancelConnectionPrepare(id) }
async function testConnectionConfig(...args) { return (await ensureConnectionsPrepare()).testConnectionConfig(...args) }
async function connectionDraftFromBody(body) { return (await ensureConnectionsPrepare()).connectionDraftFromBody(body) }
async function connectionSecretsFromBody(...args) { return (await ensureConnectionsPrepare()).connectionSecretsFromBody(...args) }
async function markConnectionTest(...args) { return (await ensureConnectionsPrepare()).markConnectionTest(...args) }

async function handleApi(req, res, url) {
  // 身份标记：端口被占用时我们要能分辨那是自己的另一个实例还是别人的程序
  if (url.pathname === '/api/ping') {
    send(res, 200, { app: 'dsh-x', version: APP_VERSION, port: PORT })
    return
  }
  // 改状态的请求只认本机来源（浏览器会带 Origin，本机程序不会）
  if (req.method !== 'GET' && !sameSiteRequest(req)) {
    send(res, 403, { error: '跨站请求被拒绝' })
    return
  }
  // 互联互通：带 x-dsh-connection 头的管理路由无损代理到对应 WSL/SSH 设备的远端 dsh-x-core。
  if (hasRemoteConnectionHeader(req.headers)) {
    const router = await ensureRemoteProxyRouter()
    if (await router.handleConnectionScopedRequest({ req, res, url })) {
      return
    }
  }
  // WSL 作用域下的版本/Profile/状态接口：本地 UI 不变，实际执行交给远端 core。
  // 要放在本地文件路由拦截之前：/api/profiles 现在由远端 core 处理，不再返回 400。
  if (launchIsRemote() && isRemoteCoreProxyRoute(url.pathname)) {
    const body = req.method === 'POST' ? await readJson(req) : {}
    await proxyToRemoteCore(req, res, url, body)
    return
  }
  // WSL 启动项的文件都在发行版里，Windows 侧只负责拉起进程；
  // 统一在这里挡住本地文件路由，避免把 wsl:// 键当成 Windows 路径。
  if (launchIsRemote() && isRemoteLocalApiRoute(url.pathname)) {
    send(res, 400, { error: 'WSL 启动项的配置、插件和整合包文件都在 WSL 内，当前版本不支持在 Windows 侧直接管理；请进入该发行版操作。' })
    return
  }
  // 跨设备总览、环境镜像推送/拉取、以及二进制 .dspack 导出/上传接口（需在通用 readJson 之前拦截二进制流）
  if (REMOTE_PROXY_EXACT_ROUTES.has(url.pathname)) {
    const router = await ensureRemoteProxyRouter()
    if (await router.handle({ req, res, url })) {
      return
    }
  }
  if (req.method === 'POST' && url.pathname === '/api/task/rpc') {
    const body = await readJson(req)
    const handler = await ensureTaskRpcHandler()
    const result = await handler.invoke(body)
    send(res, result.status, result.body)
    return
  }
  // 多端互通：身份、加入/撤销、设备列表与对端代理（未开启 multiDeviceSync 且未加载时快速返回关闭态，不导入 169 KB 联邦模块）
  if (url.pathname === '/api/federation' || url.pathname.startsWith('/api/federation/')) {
    if (
      req.method === 'GET'
      && !federation
      && (url.pathname === '/api/federation/overview' || url.pathname === '/api/federation/state')
      && loadSettingsSync().multiDeviceSync !== true
      && !existsSync(join(APP_DIR, 'federation.json'))
    ) {
      send(res, 200, url.pathname === '/api/federation/overview'
        ? { enabled: false, devices: [] }
        : { enabled: false, identity: null, devices: [], relay: null })
      return
    }
    const router = await ensureFederationRouter()
    if (await router.handle({ req, res, url })) {
      return
    }
  }
  if (url.pathname === '/api/remote-access' || url.pathname.startsWith('/api/remote-access/')) {
    await handleRemoteAccessApi(req, res, url)
    return
  }
  if (req.method === 'GET' && url.pathname === '/api/remote') {
    send(res, 200, await fetchRemote())
    return
  }
  if (req.method === 'GET' && url.pathname === '/api/self') {
    // refresh=1 是用户在「关于」里主动点检查更新：先刷外壳再决定核心，避免两层竞态
    const refresh = url.searchParams.get('refresh') === '1'
    send(res, 200, await resolveSelfUpdate({ refresh, shellUpdate: host.shellUpdate || null }))
    return
  }
  if (req.method === 'GET' && url.pathname === '/api/shell-update') {
    send(res, 200, host.shellUpdate?.state() || { status: 'disabled', current: SHELL_VERSION, latest: '', error: '' })
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/shell-update/check') {
    try {
      send(res, 200, host.shellUpdate ? await host.shellUpdate.check() : { status: 'disabled', current: SHELL_VERSION, latest: '', error: '' })
    } catch (error) {
      send(res, 400, { error: error instanceof Error ? error.message : String(error) })
    }
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/shell-update/download') {
    try {
      send(res, 200, host.shellUpdate ? await host.shellUpdate.download() : { status: 'disabled', current: SHELL_VERSION, latest: '', error: '' })
    } catch (error) {
      send(res, 400, { error: error instanceof Error ? error.message : String(error) })
    }
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/shell-update/install') {
    // 先响应，再停 dsh、退出，交给 electron-updater 静默安装
    if (!(await allowInterruptTasks('shell-update'))) {
      send(res, 409, { error: '还有任务在运行或任务状态无法确认，已取消更新' })
      return
    }
    send(res, 200, { ok: true })
    void host.shellUpdate?.install().catch((error) => pushLog(`外壳更新安装失败：${error?.message || error}`))
    return
  }
  if (req.method === 'GET' && url.pathname === '/api/pending') {
    send(res, 200, { update: await pendingUpdate() })
    return
  }
  if (req.method === 'GET' && url.pathname === '/api/versions/overview') {
    // 版本管理页的聚合读接口：只读本机版本目录与设置，不启动/停止任何东西。
    // 放在 /api/versions 前缀下：WSL / SSH 启动作用域请求会照现有规则原样转给远端 core，本地设置页则直接读本机。
    try {
      const fast = req.headers['x-dshx-versions-fast'] === '1'
      send(res, 200, await versionOverview({ fast }))
    } catch (error) {
      send(res, 500, { error: `读取版本概览失败：${error instanceof Error ? error.message : String(error)}` })
    }
    return
  }
  if (req.method === 'GET' && url.pathname === '/api/versions/check') {
    // refresh=1 是用户主动点「检测版本」：绕缓存；打开版本管理的静默刷新走缓存
    const force = url.searchParams.get('refresh') === '1'
    try {
      const result = await checkVersionUpdates({ force })
      // 只为主动检测记日志；静默刷新每次都记会把日志刷满
      if (force) {
        pushLog(result.update
          ? `检测到新版本 ${result.updateLatest}（本机最新已装 ${result.current || '无'}）`
          : `版本检测：远程最新 ${result.latest || '未知'}，本机已装 ${result.current || '无'}`)
      }
      send(res, 200, result)
    } catch (error) {
      // 与启动时的静默容忍不同：用户点了检测，连不上就要说出来，不能装作「没有更新」
      const detail = describeFetchError(error, currentRegistry())
      const message = `读不到远程版本，请检查网络或下载源后重试（${detail}）`
      if (force) pushLog(`检测版本失败：${message}`)
      send(res, 500, { error: message })
    }
    return
  }
  if (req.method === 'GET' && url.pathname === '/api/tray') {
    send(res, 200, trayStateText(), 'text/plain; charset=utf-8')
    return
  }
  if (req.method === 'GET' && url.pathname === '/api/changelog') {
    const kind = url.searchParams.get('kind') === 'self' ? 'self' : 'dsh'
    const refresh = url.searchParams.get('refresh') === '1'
    const lang = url.searchParams.get('lang') === 'en' ? 'en' : 'zh'
    if (url.searchParams.get('list') === '1') {
      send(res, 200, await releaseTimeline(kind, { refresh, lang }))
    } else {
      send(res, 200, await releaseNotes(kind, url.searchParams.get('version'), { refresh, lang }))
    }
    return
  }
  if (req.method === 'GET' && url.pathname === '/api/settings') {
    const boot = url.searchParams.get('boot') === '1'
    send(res, 200, await publicSettings({ boot }))
    return
  }
  if (req.method === 'GET' && url.pathname === '/api/connections') {
    send(res, 200, { connections: publicConnections(), tests: Object.fromEntries(CONNECTION_TESTS) })
    return
  }
  if (req.method === 'GET' && url.pathname === '/api/connections/ssh-config') {
    const { listSshConfigAliases } = await loadSshConfigModule()
    send(res, 200, listSshConfigAliases())
    return
  }
  if (req.method === 'GET' && url.pathname === '/api/connections/prepare') {
    const id = safeConnectionId(url.searchParams.get('id') || '')
    const session = id ? CONNECTION_PREPARES.get(id) : null
    send(res, 200, { prepare: session ? publicPrepare(session) : null })
    return
  }
  if (req.method === 'GET' && url.pathname === '/api/connections/logs') {
    const id = safeConnectionId(url.searchParams.get('id') || '')
    send(res, 200, { logs: id ? (CONNECTION_LOGS.get(id) || []) : [] })
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/connections/prepare') {
    try {
      const payload = await readJson(req)
      const connection = remoteConnectionById(payload.id)
      if (connection.kind === 'ssh') await loadSshModules()
      const session = await startConnectionPrepare(connection)
      send(res, 202, { ok: true, prepare: publicPrepare(session) })
    } catch (error) {
      send(res, 400, { error: error instanceof Error ? error.message : String(error) })
    }
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/connections/prepare/confirm') {
    try {
      const payload = await readJson(req)
      const session = await confirmConnectionPrepare(safeConnectionId(payload.id || ''))
      send(res, 200, { ok: true, prepare: publicPrepare(session) })
    } catch (error) {
      send(res, 400, { error: error instanceof Error ? error.message : String(error) })
    }
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/connections/prepare/cancel') {
    try {
      const payload = await readJson(req)
      const session = await cancelConnectionPrepare(safeConnectionId(payload.id || ''))
      send(res, 200, { ok: true, prepare: publicPrepare(session) })
    } catch (error) {
      send(res, 400, { error: error instanceof Error ? error.message : String(error) })
    }
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/connections/prepare/clear') {
    try {
      const payload = await readJson(req)
      const id = safeConnectionId(payload.id || '')
      const removable = (session) => ['ready', 'error', 'cancelled'].includes(session.status)
      if (id) {
        const session = CONNECTION_PREPARES.get(id)
        if (session && removable(session)) {
          CONNECTION_PREPARES.delete(id)
          if (session.status === 'error') setConnectionRuntime(id, { status: 'offline', error: '' })
        }
      } else {
        for (const [key, session] of CONNECTION_PREPARES) {
          if (!removable(session)) continue
          CONNECTION_PREPARES.delete(key)
          if (session.status === 'error') setConnectionRuntime(key, { status: 'offline', error: '' })
        }
      }
      await emitState()
      send(res, 200, { ok: true })
    } catch (error) {
      send(res, 400, { error: error instanceof Error ? error.message : String(error) })
    }
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/connections/remote') {
    try {
      const payload = await readJson(req)
      const connection = remoteConnectionById(payload.id)
      const action = payload.action === 'restart' ? 'restart' : payload.action === 'disconnect' ? 'disconnect' : 'stop'
      // 断开只撤掉本机这侧的在线状态，远端 core 和任务继续跑；停止/重启才真的动远端 core。
      remoteProxyRouterInstance?.forgetConnectionCache(connection.id)
      if (action !== 'disconnect') {
        const dropped = dropRemoteShadowInstances(connection)
        if (dropped) pushLog(`停止远端服务前撤掉本机 ${dropped} 个影子实例（${connection.name || connection.id}）`)
        await (await ensureRemoteNodes()).stopConnectionCore(connection)
      }
      setConnectionRuntime(connection.id, { status: action === 'restart' ? 'preparing' : 'offline', error: '' })
      if (action === 'restart') {
        await (await ensureRemoteNodes()).openConnectionCore(connection, '~/.dsh')
      }
      appendConnectionLog(connection.id, 'info', action === 'restart' ? '重启远端服务' : action === 'disconnect' ? '断开连接' : '停止远端服务')
      await emitState()
      send(res, 200, { ok: true })
    } catch (error) {
      send(res, 400, { error: error instanceof Error ? error.message : String(error) })
    }
    return
  }
  if (req.method === 'GET' && url.pathname === '/api/remote/inspect') {
    try {
      const connection = remoteConnectionById(url.searchParams.get('connectionId'))
      const home = safeWslPath(url.searchParams.get('home') || '', '远端用户目录') || '~/.dsh'
      const resolved = await (await (await ensureRemoteNodes()).openConnectionCore(connection, home)).core.json('/api/state')
      const installed = (Array.isArray(resolved.installed) ? resolved.installed : []).filter(Boolean)
        .sort((a, b) => cmpVer(parseVer(b) ?? parseVer('0'), parseVer(a) ?? parseVer('0')))
      send(res, 200, {
        ok: true,
        connectionId: connection.id,
        kind: connection.kind,
        home: resolved.dshHome || home,
        version: installed[0] || '',
        installed,
        profiles: Array.isArray(resolved.profiles) ? resolved.profiles : [],
        webProfiles: Array.isArray(resolved.webProfiles) ? resolved.webProfiles : [],
      })
    } catch (error) {
      send(res, 400, { error: error instanceof Error ? error.message : String(error), ...remoteErrorFields(error) })
    }
    return
  }
  if (req.method === 'GET' && url.pathname === '/api/remote/profile') {
    try {
      const connection = remoteConnectionById(url.searchParams.get('connectionId'))
      const home = safeWslPath(url.searchParams.get('home') || '', '远端用户目录') || '~/.dsh'
      const profile = safeProfile(url.searchParams.get('profile') || '')
      const result = connection.kind === 'wsl'
        ? await readWslProfile(connection.wslDistro, home, profile, { user: connection.wslUser || '' })
        : await withRemoteBackend(connection, async (backend) => {
          const { readRemoteProfile } = await loadRemoteProfileModule()
          return readRemoteProfile(backend, home, profile)
        })
      send(res, 200, result)
    } catch (error) {
      send(res, 400, { error: error instanceof Error ? error.message : String(error), ...remoteErrorFields(error) })
    }
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/remote/profile/remove') {
    try {
      const body = await readJson(req)
      const connection = remoteConnectionById(body.connectionId)
      const home = safeWslPath(body.home || '', '远端用户目录') || '~/.dsh'
      const profile = safeProfile(body.profile || '')
      const result = connection.kind === 'wsl'
        ? await removeWslProfile(connection.wslDistro, home, profile, { user: connection.wslUser || '' })
        : await withRemoteBackend(connection, async (backend) => {
          const { removeRemoteProfile } = await loadRemoteProfileModule()
          return removeRemoteProfile(backend, home, profile)
        })
      // 删完让探测缓存失效，下一次列表能看到结果。
      invalidateWslCache()
      send(res, 200, result)
    } catch (error) {
      send(res, 400, { error: error instanceof Error ? error.message : String(error), ...remoteErrorFields(error) })
    }
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/connections') {
    try {
      const body = await readJson(req)
      const connection = await saveConnectionFromBody(body)
      send(res, 200, { ok: true, connection: redactedConnection(connection) })
    } catch (error) {
      send(res, 400, { error: error instanceof Error ? error.message : String(error) })
    }
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/connections/remove') {
    try {
      const body = await readJson(req)
      await removeConnectionById(body.id)
      remoteProxyRouterInstance?.forgetConnectionCache(safeConnectionId(body.id))
      send(res, 200, { ok: true })
    } catch (error) {
      send(res, 400, { error: error instanceof Error ? error.message : String(error) })
    }
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/connections/test') {
    let id = ''
    try {
      const body = await readJson(req)
      id = safeConnectionId(body.id)
      const connection = body.kind ? await connectionDraftFromBody(body) : CONNECTIONS.find((item) => item.id === id) || null
      if (!connection) throw new Error('这个连接已不存在')
      const detail = await testConnectionConfig(connection, await connectionSecretsFromBody(body, connection), { remember: Boolean(connection.id) })
      if (connection.id) await markConnectionTest(connection.id, { status: 'ok', at: Date.now(), detail })
      send(res, 200, { ok: true, detail })
    } catch (error) {
      if (id) await markConnectionTest(id, { status: 'error', at: Date.now(), error: error instanceof Error ? error.message : String(error) })
      send(res, 400, { error: error instanceof Error ? error.message : String(error), ...remoteErrorFields(error) })
    }
    return
  }
  if (req.method === 'GET' && url.pathname === '/api/wsl') {
    // 发行版列表 + 指定发行版的探测结果（dsh 版本、profile、默认 HOME）。
    try {
      const refresh = url.searchParams.get('refresh') === '1'
      const listed = await listWslDistros({ force: refresh })
      const hidden = safeWslHiddenDistros(loadSettingsSync().wslHiddenDistros)
      const showAll = url.searchParams.get('all') === '1'
      const distros = listed.distros.filter((item) => showAll || !hidden.includes(item.name))
      const distro = String(url.searchParams.get('distro') || '').trim()
      const user = safeWslUser(url.searchParams.get('user') || '')
      let inspect = null
      if (distro) {
        let home = ''
        try { home = safeWslPath(url.searchParams.get('home') || '', 'WSL 用户目录') } catch { home = '' }
        inspect = await inspectWslDistro(distro, home || WSL_SETTINGS.defaultHome, { force: refresh, dshCommand: WSL_SETTINGS.dshCommand || 'dsh', user })
        // B 路线：发行版里没有全局 dsh 也不该拦住启动项编辑器；远端 core 有托管版本时
        // 用它的 state 补上版本/Profile 列表。
        if (inspect && !inspect.ok && (inspect.missing || inspect.reasonCode === 'dsh-missing')) {
          try {
            const { core, home: coreHome } = await remoteCoreForTarget({ distro, user, home })
            const state = await core.json('/api/state')
            const installed = (Array.isArray(state.installed) ? state.installed : [])
              .filter(Boolean)
              .sort((a, b) => cmpVer(parseVer(b) ?? parseVer('0'), parseVer(a) ?? parseVer('0')))
            inspect = {
              ...inspect,
              ok: true,
              missing: false,
              error: '',
              reasonCode: '',
              retryable: null,
              home: state.dshHome || coreHome,
              dshHome: state.dshHome || coreHome,
              version: installed[0] || '',
              profiles: Array.isArray(state.profiles) ? state.profiles : [],
              managed: installed.map((item) => ({ version: item, path: '' })),
              dshSource: 'remote-core',
              remoteCore: true,
              raw: '',
            }
          } catch { /* 远端 core 起不来时保留原来的 dsh-missing 说明 */ }
        }
      }
      send(res, 200, { available: listed.available, distros, hidden, error: listed.error || '', reasonCode: listed.reasonCode || '', retryable: listed.retryable ?? null, defaults: safeWslSettings(WSL_SETTINGS), inspect })
    } catch (error) {
      send(res, 400, { error: error instanceof Error ? error.message : String(error) })
    }
    return
  }
  if (req.method === 'GET' && url.pathname === '/api/launch-log') {
    const id = String(url.searchParams.get('id') || '')
    if (!LAUNCH_ID_RE.test(id)) {
      send(res, 400, { error: '启动项 id 不合法' })
      return
    }
    let text = ''
    let at = null
    try {
      const log = await readLaunchLog(id)
      text = log.text
      at = log.at
    } catch {
      // 还没启动过：空日志，页面显示提示
    }
    const limit = 120 * 1024
    const clipped = text.length > limit
    if (clipped) text = text.slice(-limit)
    let runs = []
    try {
      const parsed = JSON.parse(await readFile(join(LAUNCH_LOG_DIR, `launch-${id}.json`), 'utf8'))
      if (Array.isArray(parsed?.runs)) runs = parsed.runs.slice(0, 20)
    } catch {
      // 没有耗时记录：只显示日志
    }
    send(res, 200, { id, text, at, clipped, runs })
    return
  }
  if (req.method === 'GET' && url.pathname === '/api/launch-log/export') {
    const id = String(url.searchParams.get('id') || '')
    if (!LAUNCH_ID_RE.test(id)) {
      send(res, 400, { error: '启动项 id 不合法' })
      return
    }
    const log = await readLaunchLog(id).catch(() => ({ found: false, text: '', at: null }))
    if (!log.found) {
      send(res, 404, { error: '这个启动项还没有日志' })
      return
    }
    res.setHeader('content-disposition', `attachment; filename="launch-${id}.log"`)
    send(res, 200, log.text, 'text/plain; charset=utf-8')
    return
  }
  if (req.method === 'GET' && url.pathname === '/api/logs/export') {
    res.setHeader('content-disposition', 'attachment; filename="dsh-x-logs.txt"')
    send(res, 200, await exportLogs(), 'text/plain; charset=utf-8')
    return
  }
  if (req.method === 'GET' && url.pathname === '/api/state') {
    const cached = await snapshotCached()
    const enc = res._dshxEncoding
    if ((enc === 'br' || enc === 'gzip') && cached.json.length >= COMPRESS_MIN_BYTES) {
      let compressed = cached[enc]
      if (!compressed) {
        compressed = await compressBuffer(cached.json, enc, { staticAsset: false }).catch(() => null)
        if (compressed) cached[enc] = compressed
      }
      if (compressed && compressed.length < cached.json.length) {
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'content-encoding': enc,
          'content-length': compressed.length,
          vary: 'Accept-Encoding',
          ...(shuttingDown ? { connection: 'close' } : {}),
        })
        res.end(compressed)
        return
      }
    }
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': cached.json.length,
      ...(shuttingDown ? { connection: 'close' } : {}),
    })
    res.end(cached.json)
    return
  }
  if (
    url.pathname === '/api/plugin-profile'
    || url.pathname === '/api/plugin-profile/refresh'
    || url.pathname === '/api/plugin-market'
    || url.pathname === '/api/plugins'
    || url.pathname.startsWith('/api/plugins/')
  ) {
    if (await (await ensurePluginsRouter()).handle({ req, res, url })) return
  }
  if (url.pathname === '/api/app-market' || url.pathname.startsWith('/api/app-market/')) {
    const appMarketRouter = await ensureAppMarketRouter()
    if (await appMarketRouter.handle({ req, res, url })) return
  }
  if (req.method === 'POST' && url.pathname === '/api/selfcheck') {
    const body = await readJson(req)
    const ver = safeVersion(body.version || '')
    const prof = safeProfile(body.profile || PROFILE_NAME)
    const proc = instances.get(instanceKey(ver, prof))
    if (!proc || proc.status !== 'running' || !proc.url) {
      send(res, 404, { error: '实例未运行或尚未就绪' })
      return
    }
    await selfCheckPage(proc.url, ver, { bundles: body.bundles !== false, concurrency: 6 })
    send(res, 200, { ok: true, health: lastHealth })
    return
  }
  if (req.method === 'GET' && url.pathname === '/api/launch-home/profiles') {
    const home = safeDshHome(url.searchParams.get('home')) || defaultHome()
    const profiles = listProfiles(join(home, 'profiles'))
    send(res, 200, { home, profiles, webProfiles: profiles.filter((name) => profileBootsWebIn(home, name)) })
    return
  }
  if (req.method === 'GET' && url.pathname === '/api/desktop-enhance') {
    // 启动项弹窗编辑时回显「这个 profile 装了几个」；home 走 x-dsh-home 头，profile 走参数。
    try {
      const profile = safeProfile(url.searchParams.get('profile') || PROFILE_NAME)
      send(res, 200, { profile, desktopEnhance: desktopEnhanceSummary(profile), missing: desktopEnhanceMissing(profile).map((plugin) => plugin.name) })
    } catch (error) {
      send(res, 400, { error: error instanceof Error ? error.message : String(error) })
    }
    return
  }
  if (req.method === 'POST' && ['/api/profiles/create', '/api/profiles/copy'].includes(url.pathname)) {
    const body = await readJson(req)
    const copying = url.pathname === '/api/profiles/copy'
    if (copying && !body.source) { send(res, 400, { error: '请选择要复制的配置' }); return }
    try { send(res, 200, await createProfile(body.profile, copying ? body.source : '', copying ? body.sourceHome : '')) }
    catch (error) { send(res, 400, { error: error instanceof Error ? error.message : String(error) }) }
    return
  }
  if (req.method === 'GET' && url.pathname === '/api/recover') {
    const profile = safeProfile(url.searchParams.get('profile') || PROFILE_NAME)
    send(res, 200, await recoveryPayload(profile))
    return
  }
  if (req.method === 'GET' && url.pathname === '/api/profile-backups') {
    // 参数坏了回 400 而不是 500：这接口会被页面直接拼 query，别让半截名字炸进目录操作。
    try {
      const profile = safeProfile(url.searchParams.get('profile') || PROFILE_NAME)
      const id = url.searchParams.get('id')
      if (id !== null && !PROFILE_BACKUP_ID.test(id)) throw new Error('备份编号不对')
      const home = homeDir()
      // 打开备份窗时顺手清掉过期的：别让「自动清理」只等下一次启动才发生
      await rotateProfileBackups(profile, home)
      send(res, 200, { profile, home, backups: listProfileBackups(profile, home) })
    } catch (error) { send(res, 400, { error: error instanceof Error ? error.message : String(error) }) }
    return
  }
  if (req.method === 'GET' && url.pathname === '/api/packs') {
    send(res, 200, await packsPayload())
    return
  }
  if (req.method === 'GET' && url.pathname === '/api/packs/market') {
    try {
      send(res, 200, { ok: true, ...(await marketEntries({ force: url.searchParams.get('refresh') === '1' })) })
    } catch (error) {
      // 市场读不到不算页面出错：这条索引在 GitHub 上，直连/镜像都可能拿不到，
      // 手动贴链接或 owner/repo 照样能装。
      send(res, 200, { ok: false, entries: [], error: error instanceof Error ? error.message : String(error) })
    }
    return
  }
  if (req.method === 'GET' && url.pathname === '/api/packs/market/stats') {
    try {
      const market = await marketEntries()
      const queue = [...market.entries]
      const entries = []
      await Promise.all(Array.from({ length: Math.min(3, queue.length) }, async () => {
        while (queue.length) entries.push(await readMarketStats(queue.shift()))
      }))
      send(res, 200, { ok: true, entries })
    } catch {
      send(res, 200, { ok: false, entries: [] })
    }
    return
  }
  if (req.method === 'GET' && url.pathname === '/api/events') {
    let closed = false
    const onClose = () => {
      if (closed) return
      closed = true
      clients.delete(res)
    }
    req.on('close', onClose)
    res.on('close', onClose)
    res.on('error', onClose)
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    if (typeof res.flushHeaders === 'function') res.flushHeaders()
    // 先把旧批次交给既有连接，避免新连接先收回放、随后又收到同一批待发送日志。
    flushLogEvents()
    const cached = await snapshotCached()
    if (closed || res.destroyed || res.writableEnded) return
    res.write(`event: log\ndata: ${JSON.stringify({ lines: logs.slice(-120) })}\n\n`)
    res.write(`event: state\ndata: ${cached.json.toString('utf8')}\n\n`)
    if (installProgress) res.write(`event: progress\ndata: ${JSON.stringify(installProgress)}\n\n`)
    if (pluginProgress) res.write(`event: progress\ndata: ${JSON.stringify({ ...pluginProgress, kind: 'plugin', name: pluginProgressName, profile: pluginProgressProfile })}\n\n`)
    // 整合包：检查和安装都可能几十秒（下载 + 解包 + pnpm），刷新页面要能接着显示
    if (packProgress) res.write(`event: progress\ndata: ${JSON.stringify({ ...packProgress, kind: 'pack', name: packProgressName })}\n\n`)
    // 同步跑得久，页面中途刷新也要能接着显示进度
    if (syncState) res.write(`event: sync\ndata: ${JSON.stringify(syncState)}\n\n`)
    if (!closed && !res.destroyed && !res.writableEnded) clients.add(res)
    return
  }

  const body = req.method === 'POST' ? await readJson(req) : {}
  if (url.pathname === '/api/onboarding' || url.pathname.startsWith('/api/onboarding/')) {
    if (await (await ensureOnboardingRouter()).handle({ req, res, url, body })) return
  }
  if (req.method === 'POST' && url.pathname === '/api/wsl/hide') {
    // 从选择窗里移除一个 WSL 发行版：只记忽略名单，不碰发行版和文件。
    try {
      const distro = safeWslDistro(body.distro)
      if (!distro) throw new Error('先选择一个 WSL 发行版')
      const hide = body.hidden !== false
      const stored = loadSettingsSync()
      if (hide && safeLaunchPresets(stored.launchPresets).some((item) => item.backend === 'wsl'
        && (item.wslDistro || WSL_SETTINGS.defaultDistro) === distro)) {
        throw new Error('这个 WSL 发行版还有启动项在用，先改启动项')
      }
      const current = safeWslHiddenDistros(stored.wslHiddenDistros)
      const next = hide ? [...new Set([...current, distro])] : current.filter((name) => name !== distro)
      await saveSettings({ wslHiddenDistros: next })
      send(res, 200, { hidden: next })
    } catch (error) {
      send(res, 400, { error: error instanceof Error ? error.message : String(error) })
    }
    return
  }
  if (req.method === 'GET' && url.pathname === '/api/wsl/profile') {
    // 目录选择窗右栏：WSL 侧没有 /api/packs，读 Profile 的 package.json 回来看装了什么。
    try {
      const distro = String(url.searchParams.get('distro') || '').trim()
      if (!distro || distro.length > 128 || /[\x00-\x1f]/.test(distro)) throw new Error('WSL 发行版名称不合法')
      const home = safeWslPath(url.searchParams.get('home') || '', 'WSL 用户目录')
      const profile = safeProfile(url.searchParams.get('profile') || '')
      const user = safeWslUser(url.searchParams.get('user') || '')
      send(res, 200, await readWslProfile(distro, home, profile, { user }))
    } catch (error) {
      send(res, 400, { error: error instanceof Error ? error.message : String(error) })
    }
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/wsl/profile/remove') {
    // 目录选择窗里删 WSL Profile：文件在发行版里，只能进 WSL 删；
    // 正在跑的实例先拦住，避免删掉它脚下的配置。
    try {
      const distro = String(body.distro || '').trim()
      if (!distro || distro.length > 128 || /[\x00-\x1f]/.test(distro)) throw new Error('WSL 发行版名称不合法')
      const home = safeWslPath(body.home || '', 'WSL 用户目录')
      const profile = safeProfile(body.profile || '')
      const user = safeWslUser(body.user)
      if (profile.startsWith('.') || profile.toLowerCase() === 'node_modules' || CLI_BLOCKED_PROFILES.has(profile.toLowerCase())) {
        throw new Error(`「${profile}」不能作为配置删除`)
      }
      // 发行版名不分大小写：页面传 ubuntu、实例记的是 Ubuntu 也是同一个发行版，不能放过去删掉它脚下的配置。
      const running = instanceList().some((proc) => proc.backend === 'wsl' && sameWslDistro(proc.distro, distro) && proc.profile === profile
        && (proc.wslUser || '') === user
        && (proc.status === 'running' || proc.status === 'starting'))
      if (running) throw new Error('这个配置正在运行，先停止再删除')
      const result = await removeWslProfile(distro, home, profile, { user })
      if (result.ok) invalidateWslCache()
      send(res, 200, result)
    } catch (error) {
      send(res, 400, { error: error instanceof Error ? error.message : String(error) })
    }
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/wsl/open') {
    if (isRemoteDesktopAppRequest(req)) {
      send(res, 400, { error: REMOTE_HOST_ONLY_ERROR })
      return
    }
    // 在资源管理器里打开 WSL 里的目录：先用 wslpath 换成 Windows 路径（顺带把发行版拉起来），
    // 再交给系统文件管理器。`~` 由 wslpath 那一步用 $HOME 展开。
    try {
      const distro = String(body.distro || '').trim()
      if (!distro || distro.length > 128 || /[\x00-\x1f]/.test(distro)) throw new Error('WSL 发行版名称不合法')
      const home = safeWslPath(body.home || '', 'WSL 用户目录') || '~'
      const user = safeWslUser(body.user)
      const dir = await wslPath(distro, home, 'windows', { user })
      await openDirectory(dir)
      pushLog(`已打开 WSL 目录 ${distro}:${home}`)
      send(res, 200, { ok: true, dir })
    } catch (error) {
      send(res, 400, { error: error instanceof Error ? error.message : String(error) })
    }
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/wsl/path') {
    // 原生文件夹对话框只认 Windows 路径：WSL 里选目录要先用 wslpath 往返转一次。
    try {
      const distro = String(body.distro || '').trim()
      if (!distro || distro.length > 128 || /[\x00-\x1f]/.test(distro)) throw new Error('WSL 发行版名称不合法')
      const value = String(body.path || '').trim()
      if (value.length > 4096) throw new Error('路径太长')
      const direction = body.direction === 'windows' ? 'windows' : 'linux'
      const user = safeWslUser(body.user)
      send(res, 200, { path: await wslPath(distro, value, direction, { user }) })
    } catch (error) {
      send(res, 400, { error: error instanceof Error ? error.message : String(error) })
    }
    return
  }
  // 插件桌面 API：插件在 dsh 子进程里用本机 HTTP 调这里，真正的 Notification / dialog /
  // clipboard 由外壳的 host.desktop 执行（见 shell/main.mjs）。GET 只回能力清单。
  if (url.pathname === '/api/desktop' || url.pathname.startsWith('/api/desktop/')) {
    if (url.pathname === '/api/desktop') {
      if (req.method !== 'GET') send(res, 405, { error: '/api/desktop 只支持 GET' })
      else send(res, 200, desktopPayload())
      return
    }
    if (req.method !== 'POST') {
      send(res, 405, { error: '桌面能力只支持 POST' })
      return
    }
    if (isRemoteDesktopAppRequest(req)) {
      send(res, 400, { available: false, error: REMOTE_HOST_ONLY_ERROR })
      return
    }
    if (!host.desktop) {
      // 浏览器模式 / 旧外壳：能力不存在。插件按 available=false 降级，别重试。
      send(res, 503, { available: false, error: '桌面能力不可用：当前不是 DSH-X 桌面外壳在运行' })
      return
    }
    const action = url.pathname.slice('/api/desktop/'.length)
    let request
    try {
      request = parseDesktopRequest(action, body)
    } catch (error) {
      send(res, 400, { error: error instanceof Error ? error.message : String(error) })
      return
    }
    if (!request) {
      send(res, 404, { error: `没有 /api/desktop/${action} 这个能力` })
      return
    }
    if (typeof host.desktop[request.action] !== 'function') {
      send(res, 503, { available: false, error: `这个外壳还不支持 ${request.action}` })
      return
    }
    // 只显示真实存在的路径：这条路由没有鉴权，不能变成任意路径的文件管理器入口。
    if (request.action === 'reveal' && !existsSync(request.path)) {
      send(res, 400, { error: '这个路径不存在' })
      return
    }
    try {
      const result = await host.desktop[request.action](request)
      if (request.action === 'notify' && result?.reason !== 'disabled' && remoteAccess) {
        try {
          const targetPort = request.url ? urlPortOf(request.url) : 0
          const matched = targetPort
            ? instanceList().find((proc) => proc.url && urlPortOf(proc.url) === targetPort)
            : null
          const instanceKey = matched ? remoteInstanceKey(matched) : ''
          const instanceName = matched
            ? (launchNameOf(matched) || (matched.version && matched.profile ? `${matched.version} · ${matched.profile}` : ''))
            : ''
          remoteAccess.pushNotice({
            title: request.title,
            body: request.body,
            url: request.url,
            silent: request.silent,
            instanceKey,
            instanceName,
          })
        } catch {
          // 远程通知旁路异常不影响桌面通知主流程
        }
      }
      send(res, 200, { ok: true, ...(result && typeof result === 'object' ? result : {}) })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      pushLog(`桌面能力 ${request.action} 失败：${message}`)
      send(res, 500, { error: message })
    }
    return
  }
  // 设置页「浏览器控制」的两个清理按钮：guest 分区在 Electron 外壳里，核心只能转发。
  // 只影响内置浏览器（persist:dsh-sidebar-browser-*），管理页和 dsh 页面的数据不动。
  if (req.method === 'POST' && (url.pathname === '/api/browser/clear-cache' || url.pathname === '/api/browser/clear-data')) {
    if (!host.browser) {
      send(res, 503, { available: false, error: '浏览器数据清理不可用：当前不是 DSH-X 桌面外壳在运行，或外壳版本太旧' })
      return
    }
    const action = url.pathname.endsWith('/clear-cache') ? 'clearCache' : 'clearAll'
    if (typeof host.browser[action] !== 'function') {
      send(res, 503, { available: false, error: `这个外壳还不支持 ${action}` })
      return
    }
    try {
      const result = await host.browser[action]()
      pushLog(action === 'clearCache' ? '内置浏览器缓存已清除' : '内置浏览器的 Cookie、站点数据和缓存已清除')
      send(res, 200, { ok: true, ...(result && typeof result === 'object' ? result : {}) })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      pushLog(`清理内置浏览器数据失败：${message}`)
      send(res, 500, { error: message })
    }
    return
  }
  if (req.method === 'POST' && ['/api/diagnosis/repair/preview', '/api/diagnosis/repair/execute', '/api/diagnosis/repair/rollback'].includes(url.pathname)) {
    try {
      let result
      if (url.pathname.endsWith('/preview')) {
        result = await diagnosticRepairs.preview(body.binding)
      } else {
        try {
          if (url.pathname.endsWith('/execute')) {
            result = await diagnosticRepairs.execute(body.id, body.actionId)
          } else {
            result = await diagnosticRepairs.rollback(body.id)
          }
        } finally {
          // 复验过程中的状态早于最终历史落盘；响应前再发布一次，重开记录才能看到最终结果。
          await emitState()
        }
      }
      const exposed = result.action ? { ...result, recorded: recordedChanges(result) } : result
      send(res, 200, publicFailure({ message: '', diagnosis: exposed }).diagnosis)
    } catch (error) {
      // 已落盘的修改不能因复验失败而在当前界面消失；仅返回本次请求对应的记录。
      const record = error.repairRecord
      const matching = !url.pathname.endsWith('/preview') && record && record.id === body.id && (url.pathname.endsWith('/rollback') || record.action?.id === body.actionId)
      const repairRecord = matching ? publicFailure({ message: '', diagnosis: { ...record, recorded: recordedChanges(record) } }).diagnosis : null
      send(res, 409, { error: publicFailure({ message: String(error.message || error) }).message, ...(repairRecord ? { repairRecord } : {}) })
    }
    return
  }
  if (req.method === 'POST' && ['/api/diagnosis/plan', '/api/diagnosis/plan/check'].includes(url.pathname)) {
    const { checkedRepairPlan } = await loadDiagnosisModules()
    const result = checkedRepairPlan(body.binding, diagnosticForAttempt, LANG, url.pathname.endsWith('/check'))
    const exposed = publicFailure({ message: '', diagnosis: result.body.plan, binding: result.body.binding })
    send(res, result.status, {
      ...result.body,
      ...(result.body.plan ? { plan: exposed.diagnosis } : {}),
      ...(result.body.binding ? { binding: exposed.binding } : {}),
    })
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/pending/skip') {
    send(res, 200, await skipPendingUpdate(body))
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/self/download') {
    // 第一步：下载。进度走 selfUpdate 事件，页面显示进度条
    try {
      send(res, 200, await downloadSelfUpdate())
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      pushLog(`更新下载失败：${message}`)
      send(res, 500, { error: message })
    }
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/self/install') {
    // 第二步：安装引擎就绪后先响应页面，再收尾退出，避免把用户留在没有启动器的状态。
    if (!(await allowInterruptTasks('self-install'))) {
      send(res, 409, { error: '还有任务在运行或任务状态无法确认，已取消更新' })
      return
    }
    try {
      send(res, 200, await installSelfUpdate())
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      pushLog(`更新安装失败：${message}`)
      send(res, 500, { error: message })
    }
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/self/app-download') {
    // 核心更新：从 npm 下载 tarball → 校验 sha512 → 解到暂存目录；并发由 downloadAppUpdateDedup 合并
    try {
      send(res, 200, await downloadAppUpdateDedup())
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      pushLog(`核心更新下载失败：${message}`)
      send(res, 400, { error: message })
    }
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/self/app-apply') {
    // 核心增量：并发防重入由 applyAppUpdateOnce 兜底
    if (!(await allowInterruptTasks('core-update'))) {
      send(res, 409, { error: '还有任务在运行或任务状态无法确认，已取消更新' })
      return
    }
    try {
      send(res, 200, await applyAppUpdateOnce())
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      pushLog(`核心更新失败：${message}`)
      send(res, 400, { error: message })
    }
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/restart') {
    if (!(await allowInterruptTasks('restart'))) {
      send(res, 409, { error: '还有任务在运行或任务状态无法确认，已取消重启' })
      return
    }
    send(res, 200, await restartInstalled())
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/quit') {
    // 托盘的「退出」走这里：先把响应发出去，再收尾退出，否则调用方只会看到连接被掐断
    send(res, 200, { ok: true })
    shutdown().finally(() => host.exit(0))
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/install') {
    await install(body.version)
    send(res, 200, { ok: true })
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/versions/share') {
    let dir = ''
    try { dir = versionDir(safeVersion(body.version)) } catch { /* 非法版本号：convertVersionToPnpm 自己会报 */ }
    try {
      send(res, 200, await convertVersionToPnpm(body.version))
    } finally {
      // 转换前 npm 依赖统计与 store 物理占用缓存都失效：失败也可能已经往 store 写了新文件
      if (dir) forgetNodeModulesStats(dir)
      forgetStoreStats()
    }
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/versions/optimize') {
    let dir = ''
    try { dir = versionDir(safeVersion(body.version)) } catch { /* 非法版本号：optimizeVersion 自己会报 */ }
    let result
    try {
      result = await optimizeVersion(body.version)
    } finally {
      // 去重做到一半失败时 node_modules 也已经改了（部分重复包换成了链接），而且不一定动锁文件，
      // 指纹认不出来：成功失败都要让下次重新统计
      if (dir) forgetNodeModulesStats(dir)
    }
    send(res, 200, result)
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/versions/cleanup') {
    // 服务端在 cleanupVersions 里重新校验可清理集合；整单拒绝时用 409（契约冲突）或 400（入参不对）。
    try {
      send(res, 200, await cleanupVersions(body?.versions))
    } catch (error) {
      const status = Number.isInteger(error?.statusCode) && error.statusCode >= 400 && error.statusCode < 600 ? error.statusCode : 500
      if (status >= 500) pushLog(`清理旧版本失败：${error instanceof Error ? error.message : String(error)}`)
      send(res, status, { error: error instanceof Error ? error.message : String(error) })
    }
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/versions/store/prune') {
    // 手动回收当前 DATA 的 pnpm store：卸载 pnpm 版本后即使没有可清理版本，孤立内容也有地方回收。
    // 只收孤立（nlink=1）内容，已装版本硬链接引用的文件不受影响；并发/忙碌由 pruneVersionStore 校验。
    // 节流放在路由层：pnpm store prune 全量扫 store，短时间连点只放行一次（函数本身供测试/内部直接调用）。
    const now = Date.now()
    if (now - lastStorePruneAt < STORE_PRUNE_MIN_INTERVAL_MS) {
      send(res, 429, { error: '共享存储刚回收过，请稍后再试' })
      return
    }
    lastStorePruneAt = now
    try {
      send(res, 200, await pruneVersionStore())
    } catch (error) {
      const status = Number.isInteger(error?.statusCode) && error.statusCode >= 400 && error.statusCode < 600 ? error.statusCode : 500
      if (status >= 500) pushLog(`回收 pnpm store 失败：${error instanceof Error ? error.message : String(error)}`)
      send(res, status, { error: error instanceof Error ? error.message : String(error) })
    }
    return
  }
  if (req.method === 'GET' && url.pathname === '/api/versions/peripheral-cache') {
    try {
      send(res, 200, await (await ensurePeripheralCache()).inspect())
    } catch (error) {
      send(res, 500, { error: error instanceof Error ? error.message : String(error) })
    }
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/versions/peripheral-cache/cleanup') {
    try {
      send(res, 200, await (await ensurePeripheralCache()).cleanup({ keys: body?.keys }))
    } catch (error) {
      const status = Number.isInteger(error?.statusCode) && error.statusCode >= 400 && error.statusCode < 600 ? error.statusCode : 500
      if (status >= 500) pushLog(`清理外围缓存失败：${error instanceof Error ? error.message : String(error)}`)
      send(res, status, { error: error instanceof Error ? error.message : String(error) })
    }
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/start') {
    // 先记后启：启动项这次实际用的版本要留给清理规则当「当前用」。
    await recordLaunchUse(launchScope.getStore()?.launchId, body.version)
    // port：Windows 侧把 WSL 启动项的固定端口随启动请求带过来（见 startRemoteViaCore），只管这一次、
    // 不写设置。管理页自己的端口不能给 dsh（两者撞了管理页就没了）。
    const oneShotPort = body.port === undefined || body.port === 0 ? 0 : safePort(body.port)
    if (oneShotPort && oneShotPort === PORT) throw new Error(`端口 ${oneShotPort} 是管理页自己在用的，换一个`)
    // 远端启动项可附带目标环境 id：如果本端恰好有绑定该环境+配置的启动项，借用其 launchId 触发套用环境。
    const currentStore = launchScope.getStore() || {}
    let extraScope = null
    if (!currentStore.launchId && typeof body.environmentId === 'string' && ENVIRONMENT_LITE.ID_RE.test(body.environmentId.trim())) {
      const targetEnvId = body.environmentId.trim()
      const targetProf = body.profile ? safeProfile(body.profile) : PROFILE_NAME
      const matchedPreset = safeLaunchPresets(loadSettingsSync().launchPresets)
        .find((item) => (item.backend || 'local') === 'local' && item.environment === targetEnvId && item.profile === targetProf)
      if (matchedPreset) extraScope = { launchId: matchedPreset.id }
      else if ((await ensureEnvironmentsOrchestrator()).environmentStore().get(targetEnvId)) pushLog(`[实例] 启动请求附带实例 ${targetEnvId}`)
    }
    const run = () => start(body.version, body.profile)
    const started = (oneShotPort || extraScope)
      ? await launchScope.run({ ...currentStore, ...(extraScope || {}), ...(oneShotPort ? { oneShotPort } : {}) }, run)
      : await run()
    const startedProc = started?.url ? instanceList().find((proc) => proc.url === started.url) : null
    send(res, 200, startedProc ? { ...started, remoteKey: remoteInstanceKey(startedProc) } : started)
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/profiles/rename') {
    try { send(res, 200, await renameProfile(body.profile, body.name)) }
    catch (error) { send(res, 400, { error: error instanceof Error ? error.message : String(error) }) }
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/dsh-homes/open') {
    if (isRemoteDesktopAppRequest(req)) {
      send(res, 400, { error: REMOTE_HOST_ONLY_ERROR })
      return
    }
    const dir = safeDshHome(body.home) || defaultHome()
    const stored = await loadSettings()
    const same = (home) => fileManager.samePath(home, dir)
    if (!knownHomesLite(stored).some(same)) throw new Error('只支持打开已登记的用户目录')
    await openDirectory(dir)
    pushLog(`已打开用户目录 ${dir}`)
    send(res, 200, { ok: true, dir })
    return
  }
  if (req.method === 'POST' && ['/api/dsh-homes/add', '/api/dsh-homes/remove'].includes(url.pathname)) {
    const removing = url.pathname.endsWith('/remove')
    const requestedKind = body.kind === 'ssh' ? 'ssh' : body.kind === 'wsl' ? 'wsl' : ''
    const rawHomeStr = String(body.home || '').trim()
    const parsedRemoteKey = parseSshHomeKey(rawHomeStr) || parseWslHomeKey(rawHomeStr)
    const isRemoteOp = Boolean(requestedKind || parsedRemoteKey)
    const customName = typeof body.name === 'string' ? body.name.trim() : ''
    if (!removing && customName && (customName.length > 64 || /[\x00-\x1f\x7f]/.test(customName))) {
      throw new Error('目录名称应为 1 到 64 个字符')
    }
    // 在设置写队列内判重，避免两个同时提交的添加互相覆盖。启动项只要求目录已登记，
    // 保留无名请求的幂等语义；添加弹窗即使没填名字也要明确提示冲突。
    const duplicateHome = () => {
      if (!customName && body.exclusive !== true) return null
      throw Object.assign(new Error('目录已存在，如需改名请使用重命名功能。'), { statusCode: 409 })
    }

    if (isRemoteOp) {
      const stored = await loadSettings()
      const connections = safeConnections(stored.connections)
      const remoteKey = (item) => {
        const kind = item.kind || item.backend
        if (kind === 'ssh') return sshHomeKey(item.connectionId, item.remoteHome || '~/.dsh')
        if (kind !== 'wsl') return ''
        const distro = connections.find((c) => c.id === item.connectionId)?.wslDistro || item.wslDistro || WSL_SETTINGS.defaultDistro
        return wslHomeKey(distro, item.remoteHome || item.wslHome || WSL_SETTINGS.defaultHome || '~/.dsh')
      }
      if (removing) {
        const targetKey = rawHomeStr
        if (!targetKey) throw new Error('请选择要移除的远端用户目录')
        if (instanceList().some((proc) => proc.home === targetKey && ['starting', 'running', 'stopping'].includes(proc.status))) {
          throw new Error('请先停止使用此目录的实例')
        }
        const saved = await saveSettings((current) => {
          const presets = safeLaunchPresets(current.launchPresets)
          if (presets.some((entry) => remoteKey(entry) === targetKey)) {
            throw new Error('启动项正在使用此目录，请先修改或删除对应启动项')
          }
          const next = safeRemoteDshHomes(current.remoteDshHomes).filter((item) => remoteKey(item) !== targetKey)
          return { remoteDshHomes: next }
        })
        send(res, 200, { remoteDshHomes: safeRemoteDshHomes(saved.remoteDshHomes) })
        await emitState()
        return
      }
      // 新增远端用户目录（WSL / SSH）
      const connectionId = safeConnectionId(body.connectionId)
      const conn = connectionId ? connections.find((c) => c.id === connectionId) : null
      if (!conn) throw new Error('先选择一个有效的 WSL 或 SSH 设备连接')
      const kind = conn.kind === 'ssh' ? 'ssh' : 'wsl'
      const remoteHome = safeWslPath(body.remoteHome ?? body.home, '远端用户目录') || '~/.dsh'
      const entry = {
        kind,
        connectionId: conn.id,
        ...(kind === 'wsl' ? { wslDistro: conn.wslDistro, ...(conn.wslUser ? { wslUser: conn.wslUser } : {}) } : {}),
        remoteHome,
        ...(customName ? { name: customName } : {}),
      }
      const syntheticKey = remoteKey(entry)
      const saved = await saveSettings((current) => {
        const registered = safeRemoteDshHomes(current.remoteDshHomes)
        const matches = (item) => remoteKey(item) === syntheticKey
        if (registered.some(matches) || safeLaunchPresets(current.launchPresets).some(matches)) return duplicateHome()
        return { remoteDshHomes: [...registered, entry] }
      })
      send(res, 200, { remoteDshHomes: safeRemoteDshHomes(saved.remoteDshHomes), home: syntheticKey })
      await emitState()
      return
    }

    const rawLocal = typeof body.home === 'string' ? body.home.trim() : ''
    const home = rawLocal ? safeDshHome(rawLocal) : (!removing ? defaultHome() : '')
    if (!home) throw new Error('请选择用户目录')
    const same = (left, right) => fileManager.samePath(left, right)
    if (removing && same(home, defaultHome())) throw new Error('全局目录不能移除')
    if (removing && instanceList().some((proc) => same(proc.home, home) && ['starting', 'running', 'stopping'].includes(proc.status))) throw new Error('请先停止使用此目录的实例')
    const stored = await saveSettings((current) => {
      if (!removing && knownHomesLite(current).some((item) => same(item, home))) return duplicateHome()
      // 启动项仍在用的目录不能悄悄消失，也不能为了移除列表而删掉启动项。
      if (removing && safeLaunchPresets(current.launchPresets).some((entry) => entry.dshHome && same(entry.dshHome, home))) throw new Error('启动项正在使用此目录，请先修改或删除对应启动项')
      const homes = safeDshHomes(current.dshHomes).filter((item) => !same(item, home))
      const nextNames = customName && !removing
        ? {
          ...Object.fromEntries(Object.entries(safeDshHomeNames(current.dshHomeNames)).filter(([dir]) => !same(dir, home))),
          [home]: customName,
        }
        : undefined
      return {
        dshHomes: removing ? homes : [...homes, home],
        ...(nextNames ? { dshHomeNames: nextNames } : {}),
        // 目录都不在了，钉在它上面的端口也没意义；留着会占住端口（#90）。
        ...(removing ? {
          environmentPorts: Object.fromEntries(Object.entries(safeEnvironmentPorts(current.environmentPorts))
            .filter(([dir]) => !same(dir, home))),
        } : {}),
      }
    })
    if (removing) ENVIRONMENT_PORTS = liveEnvironmentPorts(stored)
    send(res, 200, { dshHomes: safeDshHomes(stored.dshHomes), dshHomeNames: safeDshHomeNames(stored.dshHomeNames), home })
    await emitState()
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/dsh-homes/rename') {
    const rawHome = String(body.home || '').trim()
    const name = typeof body.name === 'string' ? body.name.trim() : ''
    if (!rawHome || !name || name.length > 64 || /[\x00-\x1f\x7f]/.test(name)) throw new Error('目录名称应为 1 到 64 个字符')
    const parsedSsh = parseSshHomeKey(rawHome)
    const parsedWsl = parseWslHomeKey(rawHome)
    if (parsedSsh || parsedWsl) {
      const saved = await saveSettings((current) => {
        const connections = safeConnections(current.connections)
        const list = safeRemoteDshHomes(current.remoteDshHomes)
        let updated = false
        const next = list.map((item) => {
          const key = item.kind === 'ssh'
            ? sshHomeKey(item.connectionId, item.remoteHome)
            : wslHomeKey(connections.find((c) => c.id === item.connectionId)?.wslDistro || item.wslDistro || WSL_SETTINGS.defaultDistro, item.remoteHome)
          if (key !== rawHome) return item
          updated = true
          return { ...item, name }
        })
        if (!updated) {
          // 来自启动项自动发现的远端目录：补写一条记录保存它的自定义显示名
          if (parsedSsh) {
            next.push({ kind: 'ssh', connectionId: parsedSsh.connectionId, remoteHome: parsedSsh.home, name })
          } else if (parsedWsl) {
            const conn = connections.find((c) => c.kind === 'wsl' && c.wslDistro === parsedWsl.distro)
            next.push({ kind: 'wsl', ...(conn ? { connectionId: conn.id } : {}), wslDistro: parsedWsl.distro, remoteHome: parsedWsl.home, name })
          }
        }
        return { remoteDshHomes: safeRemoteDshHomes(next) }
      })
      send(res, 200, { remoteDshHomes: safeRemoteDshHomes(saved.remoteDshHomes) })
      await emitState()
      return
    }
    const home = safeDshHome(rawHome)
    const same = (dir) => fileManager.samePath(dir, home)
    const saved = await saveSettings((current) => {
      const canonical = knownHomesLite(current).find(same)
      if (!canonical) throw new Error('只支持重命名已登记的用户目录')
      const names = Object.fromEntries(Object.entries(safeDshHomeNames(current.dshHomeNames)).filter(([dir]) => !same(dir)))
      return { dshHomeNames: { ...names, [canonical]: name } }
    })
    send(res, 200, { dshHomeNames: safeDshHomeNames(saved.dshHomeNames) })
    await emitState()
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/dsh-homes/forget-name') {
    // 清掉一条显示名：目录早就从登记表里消失的历史条目（「用户目录」列表遍历的是 dshHomes，
    // 界面上看不到它们）只能靠这个收拾，否则永远留在 settings.json 里。
    const home = safeDshHome(body.home)
    if (!home) throw new Error('请选择用户目录')
    const same = (dir) => fileManager.samePath(dir, home)
    const cleared = await saveSettings((current) => ({
      dshHomeNames: Object.fromEntries(Object.entries(safeDshHomeNames(current.dshHomeNames)).filter(([dir]) => !same(dir))),
    }))
    send(res, 200, { dshHomeNames: safeDshHomeNames(cleared.dshHomeNames) })
    await emitState()
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/dsh-homes/env') {
    const raw = typeof body.home === 'string' ? body.home.trim() : ''
    const target = raw ? safeDshHome(raw) : ''
    let canonical = target
    if (target) {
      const stored = await loadSettings()
      const same = (home) => fileManager.samePath(home, target)
      canonical = knownHomesLite(stored).find(same) || ''
      if (!canonical) throw new Error('只支持将已登记的用户目录设为 DSH_HOME')
    }
    const result = applyUserDshHome(canonical)
    if (!result.ok && result.mode === 'automatic') throw new Error(result.message)
    send(res, 200, { ...result, userDshHome: currentUserDshHome() })
    await emitState()
    return
  }
  if (url.pathname === '/api/sessions' || url.pathname.startsWith('/api/sessions/')) {
    if (await (await ensureSessionsRouter()).handle({ req, res, url, body })) return
  }
  if (req.method === 'POST' && url.pathname === '/api/tray/action') {
    send(res, 200, await trayAction(body))
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/instance-port') {
    send(res, 200, await setInstancePort(body.version, body.profile, body.port))
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/launch-presets') {
    const saved = await saveLaunchPreset(body)
    send(res, 200, saved)
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/launch-log/clear') {
    const id = String(body.id || '')
    if (!LAUNCH_ID_RE.test(id)) {
      send(res, 400, { error: '启动项 id 不合法' })
      return
    }
    clearLaunchLog(id)
    send(res, 200, { ok: true })
    return
  }
  if (req.method === 'GET' && url.pathname === '/api/environments') {
    const includeIcons = url.searchParams.get('icons') !== '0'
    send(res, 200, await environmentsPayload({ includeIcons }))
    return
  }
  if (req.method === 'POST' && ENVIRONMENT_ROUTE_PATHS.has(url.pathname)) {
    try {
      const envOrch = await ensureEnvironmentsOrchestrator()
      let payload = body
      let resolved = null
      if (url.pathname === '/api/environments/plugins/add') {
        // 先校验实例存在再解析远端仓库，避免给不存在的实例白发网络请求
        const envId = safeEnvironmentIdLite(body?.id)
        if (!envOrch.environmentStore().get(envId)) throw new Error('这个实例已不存在，请刷新后重试')
        resolved = await resolvePluginInput(body?.spec)
        if (resolved) payload = { ...body, spec: resolved.envSpec }
      }
      const result = await envOrch.ENVIRONMENT_ROUTES[url.pathname](payload)
      send(res, 200, resolved ? { ...result, resolved } : result)
    } catch (error) {
      send(res, 400, { error: errorText(error) })
    }
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/launch-presets/remove') {
    send(res, 200, await removeLaunchPreset(String(body.id ?? '')))
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/launch-presets/reorder') {
    send(res, 200, await reorderLaunchPresets(body.ids))
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/launch') {
    send(res, 200, await launchInstalled())
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/stop') {
    await stop(body.version, body.profile, body.home)
    send(res, 200, { ok: true })
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/uninstall') {
    await uninstall(body.version)
    send(res, 200, { ok: true })
    return
  }
  if (req.method === 'GET' && url.pathname === '/api/versions/sizes') {
    try { send(res, 200, await versionSizes()) }
    catch (error) { send(res, 500, { error: error instanceof Error ? error.message : String(error) }) }
    return
  }
  if (req.method === 'GET' && url.pathname === '/api/storage/breakdown') {
    try {
      const version = safeVersion(url.searchParams.get('version') || '')
      const profile = safeProfile(url.searchParams.get('profile') || PROFILE_NAME)
      if (!existsSync(versionDir(version))) throw new Error(`${version} 没有安装在启动器的版本目录里`)
      send(res, 200, await storageBreakdown(version, profile))
    } catch (error) { send(res, 400, { error: error instanceof Error ? error.message : String(error) }) }
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/settings') {
    send(res, 200, await saveManagerSettings(body))
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/proxy/test') {
    send(res, 200, await testNetwork())
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/recover') {
    // 安全启动：把补丁层整体移出启动路径（备份即改名），清单里只留官方 bundle。
    // 这是逐行自动禁用都失效时的最后手段；备份路径要回给页面，方便一键还原。
    try {
      const profile = body.profile ? safeProfile(String(body.profile)) : PROFILE_NAME
      const dir = profileDirOf(profile)
      if (maintainingProfiles.has(profileKey(profile))) throw new Error(`配置「${profile}」正在修改，稍后再试`)
      // 补丁层马上要改名移出 profile：先在启动器自己的配置备份里留一份（#88 里那次快照
      // 拍在安全启动之后，cordis.patch.yml 已经不在，回退也拿不回用户的自定义 provider）。
      await snapshotProfileConfig(profile, { force: true }).catch((error) => {
        pushLog(`[恢复] 安全启动前的配置快照没成：${error instanceof Error ? error.message : error}`)
      })
      const [{ sanitizeProfile }, { listPlugins }] = await Promise.all([loadRecoveryModule(), loadPluginsModule()])
      const result = await sanitizeProfile(dir)
      lastRecovery = { at: Date.now(), home: homeDir(), profile, backup: result.backup, dropped: result.dropped, warning: result.warning || null }
      pushLog(`[恢复] 安全启动（${profile}）：补丁层${result.backup ? `已备份到 ${basename(result.backup)}` : '本来就没有'}，摘掉第三方 bundle ${result.dropped.length} 个${result.dropped.length ? `（${result.dropped.join('、')}）` : ''}${result.warning ? `；${result.warning}` : ''}`)
      send(res, 200, { ok: true, ...(await packsPayload()), ...result, ...listPlugins(dir), profile, autoFix: autoFixForHome(), recovery: await recoveryPayload(profile) })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      pushLog(`[恢复] 安全启动失败：${message}`)
      send(res, 500, { error: message })
    }
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/recover/restore') {
    try {
      const profile = body.profile ? safeProfile(String(body.profile)) : PROFILE_NAME
      const dir = profileDirOf(profile)
      if (maintainingProfiles.has(profileKey(profile))) throw new Error(`配置「${profile}」正在修改，稍后再试`)
      const [{ restoreProfileBackup }, { listPlugins }] = await Promise.all([loadRecoveryModule(), loadPluginsModule()])
      const result = await restoreProfileBackup(dir, body.backup)
      if (result.restoredBundles.length) await restoreRecordedOrder(homeDir(), profile)
      if (lastRecovery?.home === homeDir()) lastRecovery = null
      pushLog(`[恢复] 已还原补丁层 ${result.restored}${result.movedAside ? `（还原前的补丁挪到了 ${basename(result.movedAside)}）` : ''}${result.restoredBundles.length ? `，放回 bundle ${result.restoredBundles.length} 个` : ''}${result.skippedBundles?.length ? `；${result.skippedBundles.join('、')} 已不在依赖里，没放回` : ''}`)
      send(res, 200, { ok: true, ...(await packsPayload()), ...result, ...listPlugins(dir), profile, autoFix: autoFixForHome(), recovery: await recoveryPayload(profile) })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      pushLog(`[恢复] 还原失败：${message}`)
      send(res, 500, { error: message })
    }
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/profile-backups/snapshot') {
    try {
      const profile = safeProfile(String(body.profile || ''))
      const backup = await snapshotProfileConfig(profile, { force: body.force === true })
      // 没建出备份有两种原因：配置没变，或配置还没初始化（新建的实例没启动过，目录里没有 package.json）。
      // 页面要分开说，否则「配置没有变化」配上空列表自相矛盾。
      const reason = backup ? undefined : existsSync(join(profileDirOf(profile), 'package.json')) ? 'unchanged' : 'uninitialized'
      send(res, 200, { ok: true, backup, ...(reason ? { reason } : {}) })
    } catch (error) { send(res, 400, { error: error instanceof Error ? error.message : String(error) }) }
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/profile-backups/restore') {
    try {
      const profile = safeProfile(String(body.profile || '') || PROFILE_NAME)
      const restored = await restoreProfileConfig(profile, body.id)
      // 配置回退完再按清单装依赖：node_modules 不在备份里，光改 package.json 会让插件全变「包不可用」。
      send(res, 200, { ...restored, install: await reinstallAfterRollback(profile) })
    }
    catch (error) {
      // 备份不存在给 404，参数/状态不对给 400，页面靠这两个码区分提示。
      const message = error instanceof Error ? error.message : String(error)
      send(res, /找不到这份备份/.test(message) ? 404 : 400, { error: message })
    }
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/profile-backups/delete') {
    try {
      const profile = safeProfile(String(body.profile || '') || PROFILE_NAME)
      send(res, 200, await deleteProfileBackup(profile, body.id))
    } catch (error) {
      // 和回退一致：备份不存在给 404，参数不对给 400
      const message = error instanceof Error ? error.message : String(error)
      send(res, /找不到这份备份/.test(message) ? 404 : 400, { error: message })
    }
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/desktop-enhance/install') {
    // 装桌面增强：把缺的首方插件按顺序装进指定 profile（默认当前）。
    // 装法复用插件页那条 addPlugin（pnpm add + 写 dsh.profile.bundles）；
    // 已经装过的不动（link: / file: 也不会被换成 npm 版）。
    const { listPlugins } = await loadPluginsModule()
    const profile = safeProfile(String(body.profile || '') || PROFILE_NAME)
    if (!desktopEnhanceMissing(profile).length) {
      send(res, 200, { ok: true, installed: [], failed: [], desktopEnhance: desktopEnhanceSummary(profile), ...listPlugins(profileDirOf(profile)), profile })
      return
    }
    if (pluginBusy) {
      send(res, 409, { error: '正在装插件或整合包，等它结束再试' })
      return
    }
    let version
    try {
      version = await pluginCommandVersion(profile)
    } catch (error) {
      send(res, 400, { error: error instanceof Error ? error.message : String(error) })
      return
    }
    if (pluginBusy) {
      send(res, 409, { error: '正在装插件或整合包，等它结束再试' })
      return
    }
    const { installed, failed } = await installDesktopEnhance(profile, version)
    pushLog(`桌面增强：${profile} 安装完成，成功 ${installed.length} 个${failed.length ? `，失败 ${failed.length} 个` : ''}（下次启动时加载；正在运行的实例重启后生效）`)
    send(res, 200, { ok: failed.length === 0, installed, failed, desktopEnhance: desktopEnhanceSummary(profile), ...listPlugins(profileDirOf(profile)), profile })
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/desktop-enhance/uninstall') {
    // 「一键卸载」：只卸桌面增强这几个包（pnpm remove + 从层栈摘掉），会话、记忆和别的插件不动。
    const { listPlugins, removeBundleMounted } = await loadPluginsModule()
    const profile = safeProfile(String(body.profile || '') || PROFILE_NAME)
    let manifest = null
    try {
      manifest = JSON.parse(readFileSync(join(profileDirOf(profile), 'package.json'), 'utf8'))
    } catch { /* 没有 profile 就当没装 */ }
    const dependencies = manifest?.dependencies && typeof manifest.dependencies === 'object' ? manifest.dependencies : {}
    const targets = DESKTOP_PLUGINS.filter((plugin) => Object.hasOwn(dependencies, plugin.name))
    if (!targets.length) {
      send(res, 200, { ok: true, removed: [], failed: [], desktopEnhance: desktopEnhanceSummary(profile), ...listPlugins(profileDirOf(profile)), profile })
      return
    }
    if (pluginBusy) {
      send(res, 409, { error: '正在装插件或整合包，等它结束再试' })
      return
    }
    let version
    try {
      version = await pluginCommandVersion(profile)
    } catch (error) {
      send(res, 400, { error: error instanceof Error ? error.message : String(error) })
      return
    }
    if (pluginBusy) {
      send(res, 409, { error: '正在装插件或整合包，等它结束再试' })
      return
    }
    const removed = []
    const failed = []
    pluginBusy = true
    try {
      for (const plugin of targets) {
        pushLog(`桌面增强：从 ${profile} 卸载 ${plugin.label}（${plugin.name}）`)
        try {
          await runPluginCommand(version, ['remove', plugin.name], `dsh plugin remove ${plugin.name}`, { profile })
          removeBundleMounted(profileDirOf(profile), [plugin.name])
          removed.push(plugin.name)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          failed.push({ name: plugin.name, error: message })
          pushLog(`桌面增强：${plugin.name} 卸载失败：${message}`)
        }
      }
    } finally {
      pluginBusy = false
    }
    pushLog(`桌面增强：${profile} 卸载完成，成功 ${removed.length} 个${failed.length ? `，失败 ${failed.length} 个` : ''}（重启 dsh 后生效）`)
    send(res, 200, { ok: failed.length === 0, removed, failed, desktopEnhance: desktopEnhanceSummary(profile), ...listPlugins(profileDirOf(profile)), profile })
    return
  }
  // ---- Profile 视图：开关一组插件、删 Profile、撤销导入过的配置（导入 / 导出在 ENVIRONMENT_ROUTES）----

  if (req.method === 'POST' && url.pathname === '/api/packs/toggle') {
    const profile = String(body.profile || '')
    const enabled = body.enabled !== false
    if (!profile) {
      send(res, 400, { error: '要说清是哪个配置' })
      return
    }
    const { listPlugins, setPluginEnabled } = await loadPluginsModule()
    const target = join(homeDir(), 'profiles', safeProfile(profile))
    const plugins = listPlugins(target, { includeIcons: false }).plugins
    if (!plugins.length) {
      send(res, 404, { error: `配置「${profile}」里没有已安装的插件` })
      return
    }
    let selection
    try {
      selection = await packPluginSelection(profile, plugins, body)
    } catch (error) {
      send(res, 404, { error: error instanceof Error ? error.message : String(error) })
      return
    }
    const packages = selection.names
    if (!packages.length) {
      send(res, 404, { error: selection.group === 'pack' ? `整合包「${selection.pack}」在配置「${profile}」里没有已安装插件` : `配置「${profile}」里没有属于这个分组的插件` })
      return
    }
    let changed = 0
    const failed = []
    await editProfile(profile, () => {
      for (const item of packages) {
        try {
          if (setPluginEnabled(target, item, enabled).changed) changed += 1
        } catch (error) {
          failed.push(`${item}：${error instanceof Error ? error.message : error}`)
        }
      }
    })
    pushLog(`配置 ${profile} 的插件 → ${enabled ? '启用' : '禁用'}（${changed} 个有变化${failed.length ? `，${failed.length} 个不支持：${failed.join('；')}` : ''}）`)
    send(res, 200, { ok: true, changed, failed, selected: packages, pack: selection.pack || '', group: selection.group, profile, ...listPlugins(profileDirOf(profile)), ...(await packsPayload()), autoFix: autoFixForHome(), recovery: await recoveryPayload(profile) })
    return
  }
  if (req.method === 'POST' && ['/api/packs/remove-profile', '/api/profiles/delete'].includes(url.pathname)) {
    const profile = String(body.profile || '')
    if (!profile) {
      send(res, 400, { error: '要说清是哪个配置' })
      return
    }
    if (profile.startsWith('.') || profile.toLowerCase() === 'node_modules') {
      send(res, 400, { error: '启动器内部目录不能作为配置删除' })
      return
    }
    if (CLI_BLOCKED_PROFILES.has(profile.toLowerCase())) {
      send(res, 400, { error: `「${profile}」是官方桌面端专用的配置，不能删除` })
      return
    }
    const target = join(homeDir(), 'profiles', safeProfile(profile))
    if (!existsSync(target)) {
      send(res, 404, { error: `配置「${profile}」的目录不在` })
      return
    }
    try {
      const [{ readPackState, forgetPack }, { listPlugins }] = await Promise.all([loadPacksModule(), loadPluginsModule()])
      await withIdleProfile(profile, async () => {
        await rm(target, { recursive: true, force: true })
        // 整个环境删除后，安装记录和快捷入口不能继续指向不存在的目录。
        for (const record of readPackState(packDataDir()).packs.filter((item) => item.profile === profile)) forgetPack(packDataDir(), record)
        // 环境本身留着（它和 Profile 已经分开）；只忘掉「这个目录里写的是哪个环境」。
        await forgetProfileInEnvironments(homeDir(), safeProfile(profile))
        const stored = await loadSettings()
        const presets = safeLaunchPresets(stored.launchPresets).filter((entry) => !(entry.profile === profile && (entry.dshHome || defaultHome()) === homeDir()))
        // 当前选择不代表目录正在使用。删掉后选剩余环境；全空时退回可首次启动初始化的 web。
        const resetProfile = homeDir() === defaultHome() && profile === PROFILE_NAME
        const remaining = listProfiles().filter((name) => existsSync(join(homeDir(), 'profiles', name, 'package.json')))
        const nextProfile = resetProfile
          ? (remaining.includes('web') ? 'web' : remaining[0]) || 'web'
          : PROFILE_NAME
        await saveSettings({ launchPresets: presets, ...(resetProfile ? { profile: nextProfile } : {}) })
        if (resetProfile) {
          PROFILE_NAME = nextProfile
        }
      })
      pushLog(`已删掉整个配置「${profile}」`)
      await emitState()
      send(res, 200, { ok: true, ...listPlugins(profileDir()), ...(await packsPayload()), autoFix: autoFixForHome(), recovery: await recoveryPayload() })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      pushLog(`删配置「${profile}」失败：${message}`)
      send(res, 400, { error: message })
    }
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/packs/uninstall') {
    const { readPackState, sameInstall, uninstallPack, forgetPack } = await loadPacksModule()
    const name = String(body.name || '')
    const profile = String(body.profile || '')
    const records = readPackState(packDataDir()).packs.filter((item) => item.profile === profile)
    const record = records.find((item) => sameInstall(item, { name, profile, configOnly: body.configOnly === true }))
    if (!record) {
      send(res, 404, { error: `没有「${name} 装在 ${profile}」这条安装记录` })
      return
    }
    // 备份是按安装顺序叠起来的，先撤旧包会覆盖后来装的包的配置。
    if (record !== records.at(-1)) {
      send(res, 400, { error: `请先撤销最近安装的整合包「${records.at(-1).displayName || records.at(-1).name}」，再撤销「${record.displayName || name}」` })
      return
    }
    if (pluginBusy) {
      send(res, 400, { error: '正在装插件或整合包，等它结束再试' })
      return
    }
    // 删目录这件事先判掉：允许的话才动手卸载，否则会留下「文件还原了、目录没删」的半截状态
    if (body.removeProfile === true) {
      if (!record.createdProfile) {
        send(res, 400, { error: '这个配置在装整合包之前就在，不敢整个删掉；可以手动清理这个目录' })
        return
      }
      if (record.profile === PROFILE_NAME) {
        send(res, 400, { error: `配置「${record.profile}」是启动器正在用的那个，先在插件页换一个配置再删` })
        return
      }
    }
    try {
      const completed = await withIdleProfile(profile, async () => {
        const lines = []
        const profilePath = join(homeDir(), 'profiles', profile)
        // profile 目录已经被手动删掉时不硬还原——那等于把空目录重新变出一堆配置文件，更吓人
        const gone = !existsSync(profilePath)
        const result = gone
          ? { ok: true, restored: 0 }
          : uninstallPack(record, { home: homeDir(), log: (line) => { lines.push(line); pushLog(`[整合包] ${line}`) } })
        if (gone) lines.push(`配置目录「${profilePath}」已经不在了，只清掉安装记录，不再还原文件`)
        let removedProfile = false
        if (body.removeProfile === true) {
          await rm(join(homeDir(), 'profiles', record.profile), { recursive: true, force: true })
          removedProfile = true
          pushLog(`[整合包] 已删掉整个配置「${record.profile}」`)
        }
        // 目录删成功才撤销安装记录；失败时至少还有记录可供用户重试。
        forgetPack(packDataDir(), record)
        pushLog(`整合包 ${name} 已从配置「${profile}」卸下（还原 ${result.restored} 个文件${removedProfile ? '，并删除配置目录' : ''}）`)
        if (record.createdProfile && !removedProfile) {
          lines.push(`这个配置是整合包建的，包新建的文件已删掉；node_modules 里装过的插件还在，想清干净可以在整合包页勾「同时删掉整个配置目录」`)
        }
        return { restored: result.restored, lines, removedProfile }
      })
      send(res, 200, { ok: true, ...completed, ...(await packsPayload()) })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      pushLog(`整合包卸载失败：${message}`)
      send(res, 400, { error: message })
    }
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/packs/pick-file') {
    if (isRemoteDesktopAppRequest(req)) {
      send(res, 400, { path: '', error: REMOTE_HOST_ONLY_ERROR })
      return
    }
    try {
      const path = await pickPackFile({ save: false })
      send(res, 200, { path })
    } catch (error) {
      send(res, 200, { path: '', error: error?.message || String(error) })
    }
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/packs/reveal') {
    if (isRemoteDesktopAppRequest(req)) {
      send(res, 400, { error: REMOTE_HOST_ONLY_ERROR })
      return
    }
    try {
      // 要 await：定位交给实现类之后是异步的，不等它的话失败会变成未处理的 Promise 拒绝
      await revealPath(String(body.path || ''))
      send(res, 200, { ok: true })
    } catch (error) {
      send(res, 400, { error: error?.message || String(error) })
    }
    return
  }
  if (
    url.pathname === '/api/mcp'
    || url.pathname.startsWith('/api/mcp/')
    || url.pathname === '/api/mcp-market'
    || url.pathname === '/api/skills'
    || url.pathname.startsWith('/api/skills/')
    || url.pathname === '/api/skill-market'
  ) {
    if (await (await ensureMcpSkillsRouter()).handle({ req, res, url, body })) return
  }
  if (req.method === 'GET' && url.pathname === '/api/sync') {
    send(res, 200, await syncPayload())
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/sync/save') {
    let stored
    try {
      stored = await saveSettings({
        s3: 's3' in body ? body.s3 : S3_CONFIG,
        webdav: 'webdav' in body ? body.webdav : WEBDAV_CONFIG,
        folder: 'folder' in body ? body.folder : FOLDER_CONFIG,
        zip: 'zip' in body ? body.zip : ZIP_CONFIG,
        sync: 'sync' in body ? body.sync : SYNC_OPTIONS,
      })
    } catch (error) {
      // 填错了（桶名不合法、端点不像地址）：说人话回报，别把 500 丢给页面
      send(res, 400, { error: error instanceof Error ? error.message : String(error) })
      return
    }
    S3_CONFIG = safeS3Config(stored.s3)
    WEBDAV_CONFIG = safeWebdavConfig(stored.webdav)
    FOLDER_CONFIG = safeFolderConfig(stored.folder)
    ZIP_CONFIG = safeZipConfig(stored.zip)
    SYNC_OPTIONS = safeSyncSettings(stored.sync)
    // 密钥只留在本机设置文件里，但子进程输出/请求日志里万一带上它就得打码
    secretValues = [S3_CONFIG.secretAccessKey, S3_CONFIG.sessionToken, WEBDAV_CONFIG.password].filter(Boolean)
    send(res, 200, await syncPayload())
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/sync/test') {
    try {
      const info = await testSyncConnection()
      send(res, 200, { ok: true, ...info, ...(await syncPayload()) })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      pushLog(`[同步] 连接失败：${message}`)
      send(res, 400, { error: message })
    }
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/sync/run') {
    const mode = body.mode === 'down' ? 'down' : 'up'
    try {
      const summary = await runSyncJob(mode, {
        scopes: Array.isArray(body.scopes) ? body.scopes : undefined,
        policy: body.policy,
        force: body.force === true,
      })
      send(res, 200, { ok: true, summary, ...(await syncPayload()) })
    } catch (error) {
      send(res, 400, { error: error instanceof Error ? error.message : String(error) })
    }
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/sync/stop') {
    if (!syncRunning) {
      send(res, 200, { ok: true, stopped: false })
      return
    }
    syncStopRequested = true
    pushLog('[同步] 收到停止请求，做完手上这个就收手')
    send(res, 200, { ok: true, stopped: true })
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/wake') {
    await host.onWake?.()
    send(res, 200, { ok: true })
    return
  }
  // 设置 → 关于「在浏览器中打开」：把带一次性令牌的地址交给系统浏览器。
  // 不走 openLocalUrl —— 那会按「打开 dsh 的方式」塞进外壳的内嵌标签，这里要的是外部浏览器。
  if (req.method === 'POST' && url.pathname === '/api/open-manager') {
    if (isRemoteDesktopAppRequest(req)) {
      send(res, 400, { error: REMOTE_HOST_ONLY_ERROR })
      return
    }
    const target = managerUrlWithToken()
    if (!target) {
      send(res, 503, { error: '管理服务还没就绪，稍后再试' })
      return
    }
    try {
      await fileManager.openUrl(target)
      send(res, 200, { ok: true })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      pushLog(`打开管理页失败：${message}`)
      send(res, 500, { error: `打开浏览器失败：${message}` })
    }
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/pick-dir') {
    if (isRemoteDesktopAppRequest(req)) {
      send(res, 400, { path: '', error: REMOTE_HOST_ONLY_ERROR })
      return
    }
    try {
      let initialPath = ''
      try { initialPath = safeDshHome(body.initialPath) } catch { initialPath = '' }
      send(res, 200, { path: await pickDirectory(initialPath) })
    } catch (error) {
      pushLog(`目录选择失败: ${error?.message || error}`)
      send(res, 200, { path: '', error: error?.message || String(error) })
    }
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/pick-file') {
    if (isRemoteDesktopAppRequest(req)) {
      send(res, 400, { path: '', error: REMOTE_HOST_ONLY_ERROR })
      return
    }
    try {
      send(res, 200, { path: await pickFile({ save: body.save === true, name: String(body.name || '') }) })
    } catch (error) {
      pushLog(`文件选择失败: ${error?.message || error}`)
      send(res, 200, { path: '', error: error?.message || String(error) })
    }
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/open') {
    if (isRemoteDesktopAppRequest(req)) {
      // 远端浏览器会在客户端自己打开 /_dshx/open/<key>，绝不在宿主机弹出浏览器窗口
      send(res, 200, { ok: true, remote: true })
      return
    }
    try {
      await openLocalUrl(body.url, body.presentation)
      send(res, 200, { ok: true })
    } catch (error) {
      send(res, 400, { error: error.message })
    }
    return
  }
  send(res, 404, { error: 'not found' })
}

function mime(path) {
  if (path.endsWith('.css')) return 'text/css'
  if (path.endsWith('.js')) return 'text/javascript'
  if (path.endsWith('.png')) return 'image/png'
  if (path.endsWith('.webp')) return 'image/webp'
  if (path.endsWith('.svg')) return 'image/svg+xml'
  if (path.endsWith('.ico')) return 'image/x-icon'
  return 'text/html'
}

function isTextFile(file) {
  return /\.(html|css|js|svg|json|txt|map)$/i.test(file)
}

export async function startServer() {
  if (server) return Promise.resolve(`http://127.0.0.1:${PORT}`)
  // 同进程内 stopAll() 后再次 startServer()（如单测或重启服务）复位停服标志
  shuttingDown = false
  // 复用 ensureSettings() 返回的已解析设置对象，消除启动路径上 6 次冗余 loadSettings / loadSettingsSync 调用
  const stored = await ensureSettings()
  if (!process.env.PORT) PORT = safePort(stored.port)
  PROFILE_NAME = safeProfile(stored.profile)
  EXTRA_ARGS = composeExtraArgs(stored.args)
  WEB_BIND = safeWebBind(stored.webBind)
  if (CLI_ARGS.length) pushLog(`DSH.exe 传入启动参数：${CLI_ARGS.join(' ')}`)
  // 跑 dsh 的 node 记一笔：Electron 自带的那份也写清楚版本。日志里能分辨实际用的是哪个，
  // 也就能解释「安装目录里还有个旧 node.exe」这类疑问（它不参与，见 platform.js runtimeNode）。
  if (IN_ELECTRON) {
    const bundled = Boolean(RUNTIME_NODE_ENV.ELECTRON_RUN_AS_NODE)
    // 自带的那份就是当前进程自己：直接读 process.versions.node。spawn DSH.exe --version 会
    // 再起一个 Electron（单实例锁/Chromium），拿到的不是 Node 版本，还可能闪一下窗口。
    const version = bundled ? process.versions.node : nodeVersionOf(RUNTIME_NODE)
    pushLog(`跑 dsh 的 node：${RUNTIME_NODE}${version ? `（v${version}）` : ''}${bundled ? '（Electron 自带）' : ''}`)
    const required = nodeRequirementForInstalled()
    if (required && version && cmpVer(parseVer(version), parseVer(required)) < 0) {
      pushLog(`跑 dsh 的 node v${version} 低于 dsh 要求的 >=${required}，启动可能失败；可在设置里把「运行 dsh 的 Node」换成「启动器自带」`)
    }
  }
  // 钉死端口的实例表：启动、重启都读它（页面改这张表走 /api/instance-port）
  INSTANCE_PORTS = safeInstancePorts(stored.instancePorts)
  // 已不在的用户目录留下的端口钉子：内存里不算它，文件里也顺手清掉，不然重装也不会消失（#90）。
  const storedEnvironments = safeEnvironmentPorts(stored.environmentPorts)
  ENVIRONMENT_PORTS = liveEnvironmentPorts(stored)
  if (Object.keys(ENVIRONMENT_PORTS).length !== Object.keys(storedEnvironments).length) {
    await saveSettings({ environmentPorts: ENVIRONMENT_PORTS }).catch(() => {})
    pushLog('已清理已不在的用户目录留下的固定端口记录')
  }
  // 用户在设置页的选择要跨重启与升级保留（包括「系统默认」），安装语言只初始化缺失的设置；
  // 系统默认 / 没选过时跟随系统语言（不会写死，用户切系统语言后下次启动会跟着变）。
  const storedLang = safeLang(stored.lang)
  const fromInstall = storedLang ? '' : installLang()
  if (fromInstall) await saveSettings({ lang: fromInstall })
  LANG = resolveLang(storedLang || fromInstall)
  THEME = safeTheme(stored.theme)
  THEME_PRESET = safeThemePreset(stored.themePreset)
  FONT_PRESET = safeFontPreset(stored.fontPreset)
  FONT_SCALE = safeFontScale(stored.fontScale)
  PANEL_TRANSPARENCY = safePanelTransparency(stored.panelTransparency)
  REDUCE_MOTION = stored.reduceMotion === true
  HIDE_BACKGROUND = stored.hideBackground === true
  HIDE_BIG_FISH = stored.hideBigFish === true
  MASCOT_STYLE = safeMascotStyle(stored.mascotStyle)
  S3_CONFIG = safeS3Config(stored.s3)
  WEBDAV_CONFIG = safeWebdavConfig(stored.webdav)
  FOLDER_CONFIG = safeFolderConfig(stored.folder)
  ZIP_CONFIG = safeZipConfig(stored.zip)
  SYNC_OPTIONS = safeSyncSettings(stored.sync)
  secretValues = [S3_CONFIG.secretAccessKey, S3_CONFIG.sessionToken, WEBDAV_CONFIG.password].filter(Boolean)
  DATA = resolveDataDir()
  CONFIG = join(DATA, 'config.json')
  await mkdir(DATA, { recursive: true })
  // 启动器就绪前先写出 dshx 控制面 shim，确保子进程与系统 PATH 无需额外安装即可调用 dshx
  writeDshxShims()
  if (SYSTEM_PATH) writeDshxShims({ dir: systemBinDir() })
  // 旧形态数据（没有环境的启动项、带插件清单的 profile）收养成环境；无待迁移项时跳过重模块加载，失败不挡启动。
  if (needsLegacyMigration(stored)) {
    await migrateLegacyData().catch((error) => pushLog(`[实例] 迁移旧数据失败，下次启动再试：${error instanceof Error ? error.message : error}`))
  }
  if (existsSync(join(APP_DIR, 'updates'))) {
    void cleanStaleUpdates().catch(() => {})
  }
  // 检查过但一直没装的整合包会留在 inbox 里，仅当 inbox 存在时才拉起 plugins-packs 清理过期缓存
  if (existsSync(packInboxDir())) {
    void prunePackInbox().catch(() => {})
  }
  // 管理页访问令牌：签名密钥跨重启保留（老 cookie 继续有效），launch token 每次启动重新生成。
  await mkdir(APP_DIR, { recursive: true })
  managerAuth = ManagerAuth.load(APP_DIR)
  // 默认 16KB 的请求头上限会被浏览器里堆积的 cookie 顶爆（HTTP 431），放宽到 128KB
  const handler = async (req, res) => {
    try {
      // 入口只协商一次 Accept-Encoding：后续 send() 与静态文本都按这个值压缩（SSE / 二进制不受影响）。
      res._dshxEncoding = negotiateEncoding(req.headers?.['accept-encoding'])
      // Host 必须是本机：恶意域名解析到 127.0.0.1（DNS rebinding）时浏览器带的是那个
      // 域名，浏览器会把它当同源，GET 接口（含 dsh 的 token、日志）就能被读走
      if (!isLocalHostHeader(req.headers.host)) {
        send(res, 403, 'forbidden', 'text/plain; charset=utf-8')
        return
      }
      const url = new URL(req.url ?? '/', `http://127.0.0.1:${PORT}`)
      // 一次性 launch token 换长期 cookie：`GET /?token=...` 由这里应答并 303 到干净地址。
      if (managerAuth?.exchange(req, res, url)) return
      if (url.pathname.startsWith('/api/')) {
        // 跨站来源的读请求不带会话 cookie 一律拒绝：GET 接口里有 dsh 的临时 token 和
        // 日志，不能只靠 CORS 挡（读不到响应，状态码和错误体还是会被拿到）。写请求仍然
        // 由 handleApi 的 sameSiteRequest 回 403，行为和以前一致。
        const isFedOAuthCallback = req.method === 'GET' && url.pathname === '/api/federation/oauth/callback'
        if (!isFedOAuthCallback && (req.method === 'GET' || req.method === 'HEAD') && !sameSiteRequest(req) && !managerAuth?.isAuthenticated(req)) {
          send(res, 401, { error: '需要访问令牌：重新从启动时打印的地址进入管理页' })
          return
        }
        // 设备作用域代理优先于本机 x-dsh-home 解析，避免 Windows safeDshHome 误拒远端 POSIX 路径。
        if (hasRemoteConnectionHeader(req.headers) && (await loadRemoteProxyModule()).isConnectionProxyRoute(url.pathname)) {
          await handleApi(req, res, url)
          return
        }
        // 启动项带自己的 ID；把目录限定在这次异步请求里，并发管理不同环境不会改动全局默认目录。
        const launchId = req.headers['x-dsh-launch-id']
        if (launchId) {
          const entry = safeLaunchPresets(loadSettingsSync().launchPresets).find((item) => item.id === launchId)
          if (!entry) { send(res, 400, { error: '启动项已不存在，请刷新后重试' }); return }
          const scope = presetScope(entry)
          await launchScope.run({ ...scope, launchId }, () => handleApi(req, res, url))
        } else if (req.headers['x-dsh-home']) {
          // 设置页按目录管理 Profile，不依赖可能被删除的启动项；中文路径用 URI 编码传输。
          let home
          try { home = decodeURIComponent(req.headers['x-dsh-home']) } catch { home = '' }
          const wslKey = parseWslHomeKey(home)
          if (wslKey) {
            // 页面按「目录」作用域操作 Profile / 兼容性时也会带上启动项里的 WSL 用户。
            let wslUser = ''
            try { wslUser = safeWslUser(decodeURIComponent(req.headers['x-dsh-wsl-user'] || '')) } catch { wslUser = '' }
            const connectionId = safeConnectionId(req.headers['x-dsh-connection-id'])
            const connection = connectionId ? CONNECTIONS.find((item) => item.id === connectionId) || null : null
            await launchScope.run({
              backend: 'wsl', home,
              wslDistro: connection?.kind === 'wsl' ? connection.wslDistro : wslKey.distro,
              wslHome: wslKey.home,
              wslUser: connection?.kind === 'wsl' ? connection.wslUser || '' : wslUser,
              ...(connection?.kind === 'wsl' ? { connectionId: connection.id } : {}),
            }, () => handleApi(req, res, url))
            return
          }
          const sshKey = parseSshHomeKey(home)
          if (sshKey) {
            const connection = CONNECTIONS.find((item) => item.id === sshKey.connectionId)
            if (!connection || connection.kind !== 'ssh') { send(res, 400, { error: 'SSH 连接已不存在，请刷新后重新选择' }); return }
            await launchScope.run({ backend: 'ssh', home, connectionId: connection.id, remoteHome: sshKey.home }, () => handleApi(req, res, url))
            return
          }
          try { home = safeDshHome(home) } catch (error) {
            send(res, 400, { error: error.message }); return
          }
          if (!home) { send(res, 400, { error: '请选择 dsh 用户目录' }); return }
          await launchScope.run({ home }, () => handleApi(req, res, url))
        } else {
          await handleApi(req, res, url)
        }
        return
      }
      // 启动等待页：点「启动」后由外壳 / 浏览器新开一个页面，它自己盯着实例状态，
      // 就绪后跳到 dsh。放在静态分支之前是为了跟管理页共用 __APP_*__ 替换（语言、主题一致），
      // 并且不让它进条件缓存——升级后第一下就得是新页面。
      if (req.method === 'GET' && (url.pathname === '/booting' || url.pathname === '/booting/')) {
        const page = await readFile(join(PUBLIC, 'booting.html'), 'utf8')
        send(res, 200, page.replaceAll('__APP_LANG__', LANG).replaceAll('__APP_THEME__', THEME).replaceAll('__APP_THEME_PRESET__', THEME_PRESET).replaceAll('__APP_FONT_PRESET__', FONT_PRESET).replaceAll('__APP_FONT_SCALE__', FONT_SCALE), 'text/html; charset=utf-8', { 'cache-control': 'no-store' })
        return
      }
      const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1)
      const isIndex = file.toLowerCase() === 'index.html'
      // 管理页本身要令牌：页面里嵌着版本、实例和 dsh 的临时 token，不能靠「别人读不到」。
      // 静态资源（js/css/图片）不挡——它们不含数据，挡了只会让 401 页面变成空白。
      if (isIndex && !managerAuth?.isAuthenticated(req)) {
        managerAuth?.unauthorized(res)
        return
      }
      const path = resolve(PUBLIC, file)
      const publicRoot = resolve(PUBLIC)
      if (!fileManager.pathKey(path).startsWith(`${fileManager.pathKey(publicRoot)}${sep}`)) {
        send(res, 404, 'not found', 'text/plain; charset=utf-8')
        return
      }
      let info
      try {
        info = await stat(path)
      } catch {
        send(res, 404, 'not found', 'text/plain; charset=utf-8')
        return
      }
      if (!info.isFile()) {
        send(res, 404, 'not found', 'text/plain; charset=utf-8')
        return
      }
      const type = mime(path)
      // 首页本身带实时模板占位（版本/语言/主题）且不可缓存；带 ?v= 资产指纹的静态资源内容不可变启用强缓存；其余保持 no-cache + ETag。
      const headers = isIndex
        ? { 'cache-control': 'no-store' }
        : {
          'cache-control': url.searchParams.has('v') ? 'public, max-age=31536000, immutable' : 'no-cache',
          etag: `W/"${info.size.toString(16)}-${info.mtimeMs.toString(16)}"`,
        }
      const matches = String(req.headers['if-none-match'] || '').split(',').map((value) => value.trim())
      if (headers.etag && ['GET', 'HEAD'].includes(req.method) && (matches.includes(headers.etag) || matches.includes('*'))) {
        res.writeHead(304, headers)
        res.end()
        return
      }
      const encoding = res._dshxEncoding
      if (isTextFile(file)) {
        const assetVersion = isIndex ? getPublicAssetVersion() : ''
        const contentKey = isIndex
          ? [info.mtimeMs, info.size, APP_VERSION, assetVersion, LANG, THEME, THEME_PRESET, FONT_PRESET, FONT_SCALE, MASCOT_STYLE, PANEL_TRANSPARENCY, REDUCE_MOTION, HIDE_BACKGROUND, HIDE_BIG_FISH].join('|')
          : `${info.mtimeMs}:${info.size}`
        const wantsCompressed = (encoding === 'br' || encoding === 'gzip') && info.size >= COMPRESS_MIN_BYTES && isCompressibleContentType(type)
        // 先查内存压缩缓存再读盘：避免命中缓存的 449KB CSS / JS 每次请求仍做无意义的磁盘 readFile。
        if (wantsCompressed) {
          const cacheKey = `${path}\0${contentKey}\0${encoding}`
          const hit = staticCompressedCache.get(cacheKey)
          if (hit) {
            res.writeHead(200, {
              'content-type': `${type}; charset=utf-8`,
              'content-length': hit.length,
              'content-encoding': encoding,
              ...headers,
              vary: appendVaryHeader(headers?.vary, 'Accept-Encoding'),
            })
            res.end(hit)
            return
          }
        }
        let body
        if (isIndex) {
          if (renderedIndexCache.key === contentKey) {
            body = renderedIndexCache.html
          } else {
            body = await indexTemplateCache.read(path, info)
            body = body.replaceAll('__APP_VERSION__', APP_VERSION).replaceAll('__APP_ASSET_VERSION__', assetVersion).replaceAll('__APP_LANG__', LANG).replaceAll('__APP_THEME__', THEME).replaceAll('__APP_THEME_PRESET__', THEME_PRESET).replaceAll('__APP_FONT_PRESET__', FONT_PRESET).replaceAll('__APP_FONT_SCALE__', FONT_SCALE).replaceAll('__APP_MASCOT_STYLE__', MASCOT_STYLE).replaceAll('__APP_PANEL_TRANSPARENCY__', String(PANEL_TRANSPARENCY)).replaceAll('__APP_REDUCE_MOTION__', String(REDUCE_MOTION)).replaceAll('__APP_HIDE_BACKGROUND__', String(HIDE_BACKGROUND)).replaceAll('__APP_HIDE_BIG_FISH__', String(HIDE_BIG_FISH))
            if (LANG === 'zh') {
              // 中文首屏跳过静态英文词典，切英文时由前端 ensureEnDict() 按需加载。
              body = body.replace(/<script\b[^>]*\bsrc="\/i18n-en\.js[^"]*"[^>]*><\/script>\s*/i, '')
            }
            renderedIndexCache = { key: contentKey, html: body }
          }
        } else {
          const rawKey = `${path}\0${contentKey}`
          let rawBuf = staticRawCache.get(rawKey)
          if (!rawBuf) {
            rawBuf = await readFile(path)
            putStaticRawCache(rawKey, rawBuf)
          }
          body = rawBuf
        }
        const bodyBuf = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8')
        if ((encoding === 'br' || encoding === 'gzip') && bodyBuf.length >= COMPRESS_MIN_BYTES && isCompressibleContentType(type)) {
          const cacheKey = `${path}\0${contentKey}\0${encoding}`
          const compressed = await compressBuffer(bodyBuf, encoding, { staticAsset: true })
          if (staticCompressedCache.has(cacheKey)) staticCompressedCache.delete(cacheKey)
          staticCompressedCache.set(cacheKey, compressed)
          while (staticCompressedCache.size > STATIC_COMPRESSED_CACHE_MAX) {
            staticCompressedCache.delete(staticCompressedCache.keys().next().value)
          }
          res.writeHead(200, {
            'content-type': `${type}; charset=utf-8`,
            'content-length': compressed.length,
            'content-encoding': encoding,
            ...headers,
            vary: appendVaryHeader(headers?.vary, 'Accept-Encoding'),
          })
          res.end(compressed)
          return
        }
        res.writeHead(200, {
          'content-type': `${type}; charset=utf-8`,
          'content-length': bodyBuf.length,
          ...headers,
        })
        res.end(bodyBuf)
        return
      }
      const rawKey = `${path}\0${info.mtimeMs}:${info.size}`
      let binBuf = staticRawCache.get(rawKey)
      if (!binBuf) {
        binBuf = await readFile(path)
        putStaticRawCache(rawKey, binBuf)
      }
      send(res, 200, binBuf, type, headers)
      return
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      // 用户主动取消启动是正常结果，不是接口错误：前端拿到 cancelled 就不再弹「启动失败」。
      if (error?.code === 'STARTUP_CANCELLED') {
        send(res, 200, { ok: true, cancelled: true, status: 'cancelled', code: error.code, message })
        return
      }
      const status = Number.isInteger(error?.statusCode) && error.statusCode >= 400 && error.statusCode < 600 ? error.statusCode : 500
      if (status >= 500) pushLog(`错误: ${message}`)
      const failure = publicFailure(error?.failure)
      send(res, status, failure ? { error: message, failure } : { error: message })
    }
  }

  // 端口顺延：配置的端口被**别的程序**占了就往后试（最多 PORT_SCAN 个），被自己的
  // 另一个实例占着则抛 EALREADY，让 start.js 去把它唤醒——双击图标不该起出第二个管理器。
  const preferred = PORT
  let lastError = null
  for (let offset = 0; offset < PORT_SCAN; offset += 1) {
    const candidate = preferred + offset
    if (candidate > 65535) break
    const attempt = createServer({ maxHeaderSize: 128 * 1024 }, handler)
    try {
      await new Promise((resolve, reject) => {
        attempt.once('error', reject)
        attempt.listen(candidate, '127.0.0.1', () => {
          attempt.off('error', reject)
          resolve()
        })
      })
    } catch (error) {
      attempt.close()
      if (error?.code !== 'EADDRINUSE') throw error
      lastError = error
      if (await probeManager(candidate)) {
        const busy = new Error(`管理页已经在 ${candidate} 端口上跑着`)
        busy.code = 'EALREADY'
        busy.port = candidate
        throw busy
      }
      pushLog(`端口 ${candidate} 被别的程序占用，试下一个`)
      continue
    }
    attempt.on('error', (error) => pushLog(`管理服务出错: ${error?.message || error}`))
    server = attempt
    PORT = candidate
    if (offset > 0) pushLog(`管理页改用端口 ${PORT}（${preferred} 起被占用）`)
    pushLog(`DSH 管理器 http://127.0.0.1:${PORT}`)
    // 带 token 的地址：外壳窗口和 start.js 从这里取；web 模式再往终端打一份——
    // 浏览器第一次进来只有这条路，cookie 种下之后直接开 3780 才成立。
    const managerUrl = managerUrlWithToken()
    managerAuth?.writeSession(APP_DIR, { port: PORT, url: managerUrl })
    if (!IN_ELECTRON) console.log(`DSH 管理器 ${managerUrl}`)
    // 若由旧版更新助手换入了瘦身核心包（不含 node/node_modules/{npm,pnpm}），按需动态加载 core-npm 补齐运行时
    if (process.env.DSH_CORE === '1' && !existsSync(join(ROOT, 'node', 'node_modules', 'pnpm'))) {
      try {
        const { discoverSiblingNodeModules, hydrateCoreNodeModules } = await import('./core-npm.js')
        const hydrated = hydrateCoreNodeModules(ROOT, { sources: discoverSiblingNodeModules(ROOT) })
        if (hydrated.hydrated) pushLog(`已从本地复用核心工具链：${hydrated.copied.join('、')}`)
      } catch { /* 补齐失败不影响管理页启动，registry/runtime-env 仍有回退路径 */ }
    }
    // 给应用层增量更新的替换助手留一个「新版本启动成功」的标记
    try { writeFileSync(join(APP_DIR, 'update-ok'), String(Date.now())) } catch { /* 标记写不了不影响启动 */ }
    pushLog(`版本目录 ${DATA}`)
    pushLog(`DSH_HOME ${homeDir()}`)
    console.log(`dsh-versions: http://127.0.0.1:${PORT}`)
    console.log(`dsh-versions data: ${DATA}`)
    console.log(`dsh-versions home: ${homeDir()}`)
    // 非关键启动巡检延迟到 HTTP 监听返回后的下个 tick，缩短冷启就绪时间
    setImmediate(() => {
      if (shuttingDown) return
      void reconcileStartupNpmBackups().catch((error) => pushLog(`巡检转换备份失败：${error instanceof Error ? error.message : error}`))
      const coreDir = join(APP_DIR, 'core')
      if (existsSync(coreDir)) {
        void loadPeripheralCacheModule()
          .then(({ pruneCoreBackups }) => pruneCoreBackups(coreDir, { keep: 1, activeCoreDir: ROOT, pushLog }))
          .catch(() => {})
      }
      if (IS_WINDOWS && PACKAGED && process.env.DSH_CORE !== '1') void refreshShortcuts().catch(() => {})
      const system = detectSystemDsh()
      if (system) pushLog(`发现系统已安装 ${system.version}`)
      void currentUserDshHomeAsync().catch(() => {})
    })
    void launchStartupPresets(stored.launchPresets).catch((error) => pushLog(`读取自动启动项失败：${error instanceof Error ? error.message : error}`))
    if (stored.remoteAccess?.enabled) {
      await ensureRemoteAccess()
        .then((ctrl) => ctrl.start())
        .catch((error) => pushLog(`[远程访问] 启动失败：${error instanceof Error ? error.message : error}`))
    }
    // 多端互通：只有在常规里打开「多端同步」且身份已启用时才启动发现与中转连接
    try {
      if (stored.multiDeviceSync === true) (await ensureFederation()).start()
    } catch (error) {
      pushLog(`[多端互通] 启动失败：${error instanceof Error ? error.message : error}`)
    }
    return `http://127.0.0.1:${PORT}`
  }
  throw lastError ?? new Error('没有可用端口')
}

export async function stopAll() {
  shuttingDown = true
  if (typeof clearPendingSelfChecks === 'function') clearPendingSelfChecks()
  if (typeof accountLoginWatcher !== 'undefined') accountLoginWatcher.stopAll()
  // 退出可能发生在端口探测或设置落盘期间；禁止尚未 spawn 的后台启动在收尾后复活。
  startupGeneration++
  if (typeof bumpAllProfileStopGens === 'function') bumpAllProfileStopGens()
  // 退出前也要确认子进程真没了：原来杀完就 clear，taskkill 没生效时 dsh 就成了没有父进程的
  // 孤儿 node.exe——用户看到的就是「进程脱离了启动器」，再打开启动器时它还占着插件文件。
  const procs = instanceList()
  for (const link of instanceLinks.values()) {
    for (const child of link.pending()) procs.push({ version: link.version, profile: link.profile, home: link.home, child, instanceLink: link })
    link.revokeAdmission()
  }
  instanceLinks.clear()
  for (const proc of procs) proc.status = 'stopping'
  await Promise.allSettled(procs.map(async (proc) => {
    if (!(await terminateProcess(proc))) pushLog(`[退出] ${proc.version}/${proc.profile}（PID ${proc.child?.pid ?? '-'}）没有退出`)
    if (instances.get(proc.key)?.child === proc.child) instances.delete(proc.key)
  }))
  instances.clear()
  if (typeof stopAllRemoteCores === 'function') await stopAllRemoteCores().catch(() => {})
  if (typeof stopAllSshRemoteCoresIfLoaded === 'function') await stopAllSshRemoteCoresIfLoaded().catch(() => {})
  if (typeof remoteProxyRouterInstance !== 'undefined' && remoteProxyRouterInstance) remoteProxyRouterInstance.forgetConnectionCache()
  const pendingRemoteAccess = typeof remoteAccessPromise !== 'undefined' ? remoteAccessPromise : null
  if (typeof remoteAccessPromise !== 'undefined') remoteAccessPromise = null
  if (typeof remoteAccess !== 'undefined' && remoteAccess) {
    const controller = remoteAccess
    remoteAccess = null
    await controller.stop().catch(() => {})
  } else if (pendingRemoteAccess) {
    const controller = await pendingRemoteAccess.catch(() => null)
    if (typeof remoteAccess !== 'undefined' && remoteAccess === controller) remoteAccess = null
    await controller?.stop?.().catch(() => {})
  }
  // 多端互通的发现 socket 与轮询计时器；不退会拖住进程
  if (typeof federation !== 'undefined' && federation) {
    try { federation.stop() } catch { /* 已停止 */ }
  }
  if (typeof indexTemplateCache !== 'undefined' && indexTemplateCache) indexTemplateCache.clear()
  logWriter.flush()
  if (typeof launchLogWriters !== 'undefined') {
    for (const writer of launchLogWriters.values()) writer.flush()
  }
  flushLogEvents()
  for (const res of clients) {
    try { res.end() } catch { /* already gone */ }
  }
  clients.clear()
  const httpServer = server
  server = null
  if (!httpServer) return
  if (typeof httpServer.closeAllConnections === 'function') {
    httpServer.closeAllConnections()
  }
  await Promise.race([
    new Promise((resolve) => httpServer.close(() => resolve())),
    new Promise((resolve) => setTimeout(resolve, 1500)),
  ])
}

if (/server\.js$/i.test(process.argv[1] || '')) {
  startServer().catch((error) => {
    console.error(error)
    process.exit(1)
  })
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      stopAll().finally(() => process.exit(0))
    })
  }
}
