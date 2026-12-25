import { execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { accessSync, constants as fsConstants, createWriteStream, existsSync, lstatSync, readFileSync, statSync } from 'node:fs'
import { cp, mkdir, open, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { DEFAULTS, DOWNLOAD_SOURCES, loadSettingsSync, resolveDataDir } from './settings.js'
import { IN_ELECTRON, IS_WINDOWS, RUNTIME_NODE, RUNTIME_NODE_ENV } from './platform.js'
// 版本列表、tarball 都走带代理的 fetch（见 proxy.js）；回环地址它自动直连
import { netFetch, proxyEnv } from './proxy.js'
// 版本比较在 version.js（零依赖），这里转出去保持老调用方不用改
import { cmpVer, parseVer } from './version.js'
import { CORE_VERSION } from './app-version.js'

const APP_ROOT = dirname(fileURLToPath(import.meta.url))
const LOCAL_NODE = join(APP_ROOT, 'node')

function normalizeRegistryUrl(url) {
  return String(url || '').trim().replace(/\/+$/, '')
}

/**
 * 识别 npm / pnpm / HTTP 拉取中因镜像未同步引起的错误。
 * 只认缺版本、缺包与 404 类错误，不把普通断网、权限或 pnpm store 错配误判成镜像滞后。
 */
const MIRROR_UNSYNCED_RE = /\b(?:notarget|ETARGET|E404|ERR_PNPM_NO_MATCHING_VERSION|ERR_PNPM_FETCH_404)\b|No matching version(?:\s+found)?|404\s+Not\s+Found|Not\s+Found\s*-\s*404|\b(?:HTTP|registry|tarball)\s+404\b|is not in this registry/i

export function isMirrorUnsyncedError(errorOrText) {
  if (!errorOrText) return false
  if (typeof errorOrText === 'object') {
    if (Number(errorOrText.status) === 404) return true
    const code = String(errorOrText.code || '')
    if (/^(?:ETARGET|E404|ERR_PNPM_NO_MATCHING_VERSION|ERR_PNPM_FETCH_404)$/i.test(code)) return true
  }
  const parts = typeof errorOrText === 'string'
    ? [errorOrText]
    : [
        errorOrText.message,
        errorOrText.code,
        errorOrText.stderr,
        ...(Array.isArray(errorOrText.tail) ? errorOrText.tail : []),
      ]
  const text = parts.filter(Boolean).join('\n')
  if (!text) return false
  // 插件兼容检查的显式拒绝不是镜像未同步，不能拿去换源重试
  if (/installation rejected|incompatible with dsh|与当前使用的 DSH .*不兼容/i.test(text)) return false
  return MIRROR_UNSYNCED_RE.test(text)
}

/**
 * 识别镜像源卡死、HTTP 响应超时或回源 r.cnpmjs.org / registry.npmmirror.com 断连/5xx 故障。
 * 与 isMirrorUnsyncedError 分开维护：保持后者对普通断网的既有判定边界不变，
 * 同时让 installSpec / 插件命令在镜像挂起或回源断连时也能安全回退官方源。
 */
const MIRROR_STALL_OR_TIMEOUT_RE = /\b(?:ENPMSTALL|ETIMEDOUT|ESOCKETTIMEDOUT|ERR_SOCKET_TIMEOUT|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT)\b|network timeout at|socket timeout|响应超时|长时间无输出|无任何输出/i
const MIRROR_HOST_RE = /\b(?:r\.cnpmjs\.org|registry\.npmmirror\.com|registry\.npm\.taobao\.org)\b/i
const MIRROR_ORIGIN_FAILURE_RE = /\b(?:ECONNRESET|EPIPE|EAI_AGAIN|ETIMEDOUT|ESOCKETTIMEDOUT|ERR_PNPM_FETCH_50[234])\b|socket hang up|Bad Gateway|Service Unavailable|Gateway Timeout|\b(?:HTTP|status|registry|tarball|GET)\s+50[234]\b/i
const NON_MIRROR_LOCAL_ERROR_RE = /installation rejected|incompatible with dsh|与当前使用的 DSH .*不兼容|\b(?:EACCES|EPERM|ENOSPC|ERR_PNPM_UNEXPECTED_STORE)\b/i

export function isMirrorStallOrNetworkFallbackError(errorOrText) {
  if (!errorOrText) return false
  const parts = typeof errorOrText === 'string'
    ? [errorOrText]
    : [
        errorOrText.message,
        errorOrText.code,
        errorOrText.stderr,
        ...(Array.isArray(errorOrText.tail) ? errorOrText.tail : []),
      ]
  const text = parts.filter(Boolean).join('\n')
  if (text && NON_MIRROR_LOCAL_ERROR_RE.test(text)) return false
  if (typeof errorOrText === 'object') {
    if (errorOrText.stalled === true) return true
    const code = String(errorOrText.code || '')
    if (/^(?:ENPMSTALL|ETIMEDOUT|ESOCKETTIMEDOUT|ERR_PNPM_FETCH_50[234])$/i.test(code)) return true
    const status = Number(errorOrText.status)
    if (status === 502 || status === 503 || status === 504) return true
  }
  if (!text) return false
  if (MIRROR_STALL_OR_TIMEOUT_RE.test(text)) return true
  return MIRROR_HOST_RE.test(text) && MIRROR_ORIGIN_FAILURE_RE.test(text)
}

/**
 * 仅当未通过环境变量显式覆写 npm_config_registry、且当前源为内置镜像源时，
 * 才返回官方源作为自动回退目标；自定义或测试用的本地 registry 绝不擅自改指公网。
 */
export function fallbackRegistryFor(registryUrl) {
  if (normalizeRegistryUrl(process.env.npm_config_registry)) return ''
  const normalized = normalizeRegistryUrl(registryUrl).toLowerCase()
  if (!normalized) return ''
  if (normalized === normalizeRegistryUrl(DOWNLOAD_SOURCES.mirror).toLowerCase()) {
    return DOWNLOAD_SOURCES.official
  }
  return ''
}

function packageTarballUrl(registryUrl, name, version) {
  const base = normalizeRegistryUrl(registryUrl)
  const pkgName = String(name || '').trim()
  const ver = String(version || '').trim()
  if (!base || !pkgName || !ver) return ''
  const bare = pkgName.startsWith('@') ? pkgName.slice(pkgName.indexOf('/') + 1) : pkgName
  return `${base}/${pkgName}/-/${bare}-${ver}.tgz`
}

/**
 * 下载源不再写死：环境变量（开发测试用）> 设置页的下载源 > 默认镜像。
 * 每次用时现读：设置页切换下载源后不用重启就生效。
 */
export function currentRegistry() {
  const fromEnv = (process.env.npm_config_registry || '').replace(/\/$/, '')
  if (fromEnv) return fromEnv
  const name = loadSettingsSync().downloadSource
  return DOWNLOAD_SOURCES[name] || DOWNLOAD_SOURCES[DEFAULTS.downloadSource]
}
const USER_AGENT = `dsh-x/${CORE_VERSION}`

// npm/npx 的 Windows 包装。`node` 落在哪儿随安装方式变：源码运行就是系统 node；打包后
// node/ 下只有 node.cmd（转调 Electron，见 scripts/pack.mjs），所以按文件名依次找。
const NPM_CMD = `@ECHO OFF
SETLOCAL
SET "NODE_EXE=%~dp0\\node.cmd"
IF NOT EXIST "%NODE_EXE%" ( SET "NODE_EXE=%~dp0\\node.exe" )
IF NOT EXIST "%NODE_EXE%" ( SET "NODE_EXE=node" )
SET "NPM_CLI_JS=%~dp0\\node_modules\\npm\\bin\\npm-cli.js"
"%NODE_EXE%" "%NPM_CLI_JS%" %*
`

const NPX_CMD = `@ECHO OFF
SETLOCAL
SET "NODE_EXE=%~dp0\\node.cmd"
IF NOT EXIST "%NODE_EXE%" ( SET "NODE_EXE=%~dp0\\node.exe" )
IF NOT EXIST "%NODE_EXE%" ( SET "NODE_EXE=node" )
SET "NPX_CLI_JS=%~dp0\\node_modules\\npm\\bin\\npx-cli.js"
"%NODE_EXE%" "%NPX_CLI_JS%" %*
`

export { cmpVer, parseVer } from './version.js'

/** 4xx 客户端错误（408/429 除外）属于确定性失败，重试只会白等 4 秒。 */
function isRetryableHttpStatus(status) {
  return status === 408 || status === 429 || status >= 500
}

function retryDelayMs(attempt) {
  const base = Number(process.env.DSH_REGISTRY_RETRY_MS)
  const unit = Number.isFinite(base) && base >= 0 ? base : 400
  return unit * (attempt + 1)
}

async function registryGet(url) {
  let last
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const res = await netFetch(url, {
        headers: {
          accept: 'application/vnd.npm.install-v1+json, application/json',
          'user-agent': USER_AGENT,
        },
      })
      if (!res.ok) {
        const err = new Error(`registry ${res.status} ${url}`)
        err.status = res.status
        err.retryable = isRetryableHttpStatus(res.status)
        throw err
      }
      return await res.json()
    } catch (error) {
      last = error
      if (error?.retryable === false || attempt >= 3) break
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs(attempt)))
    }
  }
  throw last
}

/**
 * npm 的版本历史很大，浏览多个插件后不能永久留在内存里；刷新也要能看到新发布。
 * 保留短时请求合并，闲置到期主动释放，而不是等下一次访问才清掉。
 */
export function createPackumentReader({ get = registryGet, registry = currentRegistry, limit = 16, ttl = 60_000 } = {}) {
  const cache = new Map()
  const remove = (key, entry) => {
    if (cache.get(key) !== entry) return
    cache.delete(key)
    clearTimeout(entry.timer)
  }
  return async (name, { force = false, version = '' } = {}) => {
    const base = registry()
    const key = `${base}/${name}`
    const fallback = fallbackRegistryFor(base)
    const wantedVersion = typeof version === 'string' ? version.trim() : ''
    const cached = cache.get(key)
    if (cached && !force) {
      if (!wantedVersion) {
        cache.delete(key)
        cache.set(key, cached)
        return cached.pending
      }
      // 指定目标版本时，若缓存里已有该版本就直接复用；没有且镜像可回退，再向官方源补查一次
      try {
        const hit = await cached.pending
        if (!fallback || hit?.versions?.[wantedVersion]) {
          if (cache.get(key) === cached) {
            cache.delete(key)
            cache.set(key, cached)
          }
          return hit
        }
      } catch {
        // 失败条目会自行清掉，落下去重新拉取即可
      }
    }
    // 版本管理里的「检测版本」要立刻看到刚发布的版本：force 时丢掉这条缓存现拉一次，
    // 不然短时缓存里的旧列表会让用户以为没更新。
    if (cached) remove(key, cached)
    const encoded = name.replace('/', '%2f')
    const primaryUrl = `${normalizeRegistryUrl(base)}/${encoded}`
    const entry = {}
    entry.pending = Promise.resolve().then(async () => {
      try {
        const data = await get(primaryUrl)
        if (wantedVersion && fallback && !data?.versions?.[wantedVersion]) {
          try {
            const official = await get(`${fallback}/${encoded}`)
            if (official?.versions?.[wantedVersion]) return official
          } catch {
            // 官方源不可达时保留镜像已有数据，避免把原本可用的列表弄崩
          }
        }
        return data
      } catch (error) {
        if (!fallback) throw error
        // 镜像源 404 或拉取失败时自动回退官方源并复用同一条缓存，避免反复打镜像
        return await get(`${fallback}/${encoded}`)
      }
    }).catch((error) => {
      remove(key, entry)
      throw error
    })
    cache.set(key, entry)
    entry.timer = setTimeout(() => remove(key, entry), ttl)
    entry.timer.unref?.()
    while (cache.size > limit) {
      const oldest = cache.entries().next().value
      remove(...oldest)
    }
    return entry.pending
  }
}

export const packument = createPackumentReader()

export async function listPackage(name, options = {}) {
  const meta = await packument(name, options)
  const versions = Object.keys(meta.versions || {}).sort((a, b) => {
    const left = parseVer(a)
    const right = parseVer(b)
    if (!left || !right) return 0
    return cmpVer(right, left)
  })
  return { tags: meta['dist-tags'] || {}, versions }
}

async function fetchToFile(url, dest) {
  let last
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const res = await netFetch(url, { headers: { 'user-agent': USER_AGENT } })
      if (!res.ok) {
        const err = new Error(`tarball ${res.status} ${url}`)
        err.status = res.status
        err.retryable = isRetryableHttpStatus(res.status)
        throw err
      }
      const expected = Number(res.headers.get('content-length')) || 0
      await pipeline(Readable.fromWeb(res.body), createWriteStream(dest))
      const fh = await open(dest, 'r')
      try {
        const buf = Buffer.alloc(2)
        const { bytesRead } = await fh.read(buf, 0, 2, 0)
        const { size } = await fh.stat()
        if (bytesRead < 2 || buf[0] !== 0x1f || buf[1] !== 0x8b) throw new Error('tarball 不是 gzip')
        if (size < 22) throw new Error('tarball 为空')
        if (expected && size !== expected) throw new Error(`tarball 不完整 ${size}/${expected}`)
      } finally {
        await fh.close()
      }
      return
    } catch (error) {
      last = error
      try { await rm(dest, { force: true }) } catch { /* ignore */ }
      if (error?.retryable === false || attempt >= 3) break
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs(attempt)))
    }
  }
  throw last
}

async function findPackageDir(staging, unpacked) {
  const ok = async (dir) => {
    try {
      const info = await stat(dir)
      if (!info.isDirectory()) return false
      const names = await readdir(dir)
      return names.includes('package.json') || names.length > 0
    } catch {
      return false
    }
  }
  if (await ok(join(unpacked, 'package'))) return join(unpacked, 'package')
  if (await ok(join(staging, 'package'))) return join(staging, 'package')
  let entries = []
  try { entries = await readdir(unpacked, { withFileTypes: true }) } catch { entries = [] }
  const dirs = entries.filter((entry) => entry.isDirectory())
  if (dirs.length === 1 && await ok(join(unpacked, dirs[0].name))) return join(unpacked, dirs[0].name)
  if (entries.some((entry) => entry.name === 'package.json')) return unpacked
  throw new Error(`解包后找不到 package（${entries.map((entry) => entry.name).join(', ') || '空'}）`)
}

async function extractTarball(url, dest) {
  const id = randomBytes(8).toString('hex')
  const staging = join(tmpdir(), `dsh-${id}`)
  await mkdir(staging, { recursive: true })
  const archive = join(staging, 'pkg.tgz')
  const unpacked = join(staging, 'out')
  await mkdir(unpacked)
  try {
    await fetchToFile(url, archive)
    // Windows 优先用系统自带的 bsdtar：PATH 里若排着 Git 的 GNU tar，会把 C:\... 里的冒号当远程主机名。
    const winTar = process.platform === 'win32'
      ? join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
      : ''
    const tarBin = winTar && existsSync(winTar) ? winTar : 'tar'
    await new Promise((resolve, reject) => {
      const child = spawn(tarBin, ['-x', '-f', archive, '-C', unpacked], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let err = ''
      child.stderr.on('data', (chunk) => { err += chunk })
      child.on('error', reject)
      child.on('close', (code) => {
        if (code === 0) resolve()
        else reject(new Error(`tar 退出码 ${code}${err.trim() ? `: ${err.trim()}` : ''}`))
      })
    })
    const src = await findPackageDir(staging, unpacked)
    await rm(dest, { recursive: true, force: true })
    await mkdir(dirname(dest), { recursive: true })
    await cp(src, dest, { recursive: true })
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

function bundledNodeDirs(root = APP_ROOT, resourcesPath = process.resourcesPath) {
  return [...new Set([
    resourcesPath ? join(resourcesPath, 'node') : '',
    resourcesPath ? join(resourcesPath, 'core', 'node') : '',
    join(root, 'node'),
  ].filter(Boolean))]
}

function npmCli(home) {
  return join(home, 'node_modules', 'npm', 'bin', 'npm-cli.js')
}

function npmHomes() {
  return [...new Set([...bundledNodeDirs(), dirname(RUNTIME_NODE)])]
}

/** 内置 pnpm 的对齐版本（scripts/pack-common.mjs 的 PNPM_VERSION）；只接受 11.x。 */
export const PNPM_INSTALLER_VERSION = '11.28.5'
/**
 * pnpm 11 默认 strictDepBuilds：没被批准的带脚本依赖会让安装直接失败（ERR_PNPM_IGNORED_BUILDS）。
 * 这四个包是 rc.4 实测需要跑安装/后置脚本的（node-pty 预编译、koffi、protobufjs、dsh-subprocess-local）。
 */
export const PNPM_APPROVED_BUILDS = ['node-pty', 'koffi', 'protobufjs', '@deepseek-ai/dsh-subprocess-local']
/** 版本目录里的安装记录：区分 pnpm 共享 store 安装与 npm 传统安装，也供清理时决定是否回收 store。 */
export const INSTALL_RECORD_FILE = '.dsh-install.json'
/** 已实测 0.3.0-rc.1 / rc.3 的内置 pnpm 11 安装可用；更早版本未验证，保守留给 npm。 */
const PNPM_MIN_DSH_VERSION = '0.3.0-rc.1'
/** pnpm 11 要求 Node ≥ 22（Electron 44 自带的 Node 24 满足）。 */
const PNPM_MIN_NODE_MAJOR = 22

/** 版本安装专用 store：和 versions/ 同盘同卷，硬链接才生效；别用用户全局 store。 */
export function pnpmStoreDir(dataDir) {
  return join(dataDir, 'pnpm-store')
}

/** 启动器专用 pnpm 缓存目录：与用户全局 pnpm cache 隔离，可安全整目录清理。 */
export function pnpmCacheDir(dataDir) {
  return dataDir ? join(dataDir, 'pnpm-cache') : ''
}

/** 启动器专用 npm 缓存目录：仅作用于启动器子进程，不改用户全局 npm 配置。 */
export function npmCacheDir(dataDir) {
  return dataDir ? join(dataDir, 'npm-cache') : ''
}

/**
 * 找外壳随包/源码目录 node/ 里的 pnpm CLI。复用 bundledNodeDirs()（resources/node、
 * resources/core/node、<APP_ROOT>/node），读 pnpm/package.json 校验主版本必须是 11.x。
 */
export function findBundledPnpm(onLog = () => {}) {
  for (const home of bundledNodeDirs()) {
    const cli = join(home, 'node_modules', 'pnpm', 'bin', 'pnpm.cjs')
    if (!existsSync(cli)) continue
    const manifest = join(home, 'node_modules', 'pnpm', 'package.json')
    let version = ''
    try {
      version = String(JSON.parse(readFileSync(manifest, 'utf8'))?.version || '')
    } catch (error) {
      onLog(`内置 pnpm 的 package.json 读取失败（${manifest}）：${error?.message || error}`)
      continue
    }
    if (!/^11\./.test(version)) {
      onLog(`跳过版本不匹配的内置 pnpm ${version || '未知版本'}（只接受 11.x）：${cli}`)
      continue
    }
    return { home, cli, version }
  }
  return null
}

/** 读版本安装记录；缺文件、坏 JSON 或不是对象都按「老 npm 版本」处理（null）。 */
export function readInstallRecord(versionDir) {
  let text
  try {
    text = readFileSync(join(versionDir, INSTALL_RECORD_FILE), 'utf8')
  } catch {
    return null
  }
  try {
    const record = JSON.parse(text)
    if (!record || typeof record !== 'object' || Array.isArray(record)) return null
    return record
  } catch {
    return null
  }
}

/** 写版本安装记录（schema / installedAt 缺省自动补）。返回写入的完整记录。 */
export async function writeInstallRecord(versionDir, record = {}) {
  const full = { schema: 1, ...record }
  if (!full.installedAt) full.installedAt = new Date().toISOString()
  await mkdir(versionDir, { recursive: true })
  await writeFile(join(versionDir, INSTALL_RECORD_FILE), `${JSON.stringify(full, null, 2)}\n`)
  return full
}

/**
 * 从 pnpm 写的 node_modules/.modules.yaml 里看 pendingBuilds 是否非空。
 * 不引 YAML 依赖：只认顶层 `pendingBuilds:` 后缩进的 `- item` 列表或内联 `[]`。
 * 非空说明还有构建脚本没执行（pnpm 11 预存在 workspace 文件时会返回 0 但吞脚本），按失败回退 npm。
 */
function pendingBuildsFromModulesYaml(text) {
  const lines = String(text || '').split(/\r?\n/)
  const start = lines.findIndex((line) => /^pendingBuilds\s*:/.test(line))
  if (start < 0) return []
  const inline = lines[start].replace(/^pendingBuilds\s*:/, '').replace(/#.*$/, '').trim()
  if (inline) {
    if (/^\[\s*\]$/.test(inline) || /^(?:null|~)$/i.test(inline)) return []
    if (inline.startsWith('[') && inline.endsWith(']')) {
      return inline.slice(1, -1).split(',').map((item) => item.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean)
    }
    return [inline]
  }
  const items = []
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i]
    if (!line.trim() || /^\s*#/.test(line)) continue
    if (!/^\s/.test(line)) break
    const item = line.match(/^\s*-\s*(.+?)\s*$/)?.[1]?.replace(/#.*$/, '').trim()
    if (item) items.push(item.replace(/^['"]|['"]$/g, ''))
  }
  return items
}

/** pnpm 失败回退 npm 前要清掉的残留：工作区/锁文件/store 记录，以及会误导 npm 的 .npmrc。 */
const PNPM_RESIDUE = ['node_modules', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', INSTALL_RECORD_FILE, '.npmrc']

async function removePnpmResidue(root) {
  for (const name of PNPM_RESIDUE) {
    await rm(join(root, name), { recursive: true, force: true })
  }
}

/** npm 报错里说了等于没说的那几句：收尾语、以及跟着 notarget 一起打印的套话。 */
const NPM_NOISE = [
  /A complete log of this run can be found in:/i,
  /In most cases you or one of your dependencies are requesting/i,
  /a package version that doesn't exist\.?$/i,
]

/**
 * npm 装包失败时给用户看什么：**直接用 npm 自己说的话**（去掉 `npm error ` 前缀和光秃秃的
 * `code XXX` 行），只把上面那几句套话滤掉 —— 缺哪个包、哪个源 404，它的报错里本来就写着，
 * 不用我们复述、也不该复述。拿不到真实报错行就返回空串，调用方照旧用最后一行。
 * 完整输出本来就逐行进了启动器日志，所以这里滤掉不影响排查。
 */
export function describeNpmFailure(text) {
  const lines = String(text || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  return lines
    .filter((line) => /^(?:npm )?(?:error|ERR!)/i.test(line))
    .map((line) => line.replace(/^(?:npm )?(?:error|ERR!)\s*/i, '').trim())
    .filter((line) => line && !/^code \S+$/i.test(line) && !NPM_NOISE.some((noise) => noise.test(line)))
    .slice(0, 2)
    .join('\n')
}

const ANSI_ESCAPE_RE = /\u001b\[[0-?]*[ -/]*[@-~]/g

/**
 * pnpm 装包失败时给用户看什么：它的报错不是 npm 的 `npm error` 格式，而是
 * `[ERR_PNPM_IGNORED_BUILDS] ...` / `ERR_PNPM_FETCH_404 ...`（可能带 ANSI 颜色和不可见空格）。
 * 优先原样保留这些错误码行（最多三行）；没有错误码行时才退回最后几条非进度行，
 * 免得把 `Progress:` 当成失败原因。返回空串时调用方仍会用原始最后一行兜底。
 */
export function describePnpmFailure(text) {
  const lines = String(text || '')
    .replace(ANSI_ESCAPE_RE, '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  const errorLines = lines.filter((line) => /^(?:\[?ERR_PNPM_[A-Z0-9_]+\]?|pnpm error\b)/.test(line))
  if (errorLines.length) return errorLines.slice(0, 3).join('\n')
  const tail = lines.filter((line) => !/^(?:Progress|Packages)\s*:/i.test(line))
  return tail.slice(-3).join('\n')
}

/**
 * 跑 npm 的 PATH：postinstall 里写的是裸命令（koffi 的 `node ./cnoke.cjs` 就是），
 * 而我们是用 RUNTIME_NODE 的**绝对路径**起 npm 的 —— 机器上没装 Node.js 时 PATH 里
 * 根本没有 node，装到一半就死在 `'node' 不是内部或外部命令`（0.2.1-rc.5 起 koffi 带
 * 这条脚本，干净的 Windows 上必挂）。
 *
 * 补的是打包时的 node/ 目录（node.cmd 转调 Electron 本体按 node 跑）；源码运行没有这个
 * 目录，就退回跑我们的那个 node 所在的目录。**追加到末尾**：自己装了 Node 的机器行为和
 * 以前一模一样，自带运行时只当兜底 —— 和 dsh 子进程的 PATH 排序一致（server.js
 * orderRuntimePaths），用户的工具链仍排在前面。
 */
export function withRuntimeNode(pathValue, options = {}) {
  const {
    dir = '',
    runtime = RUNTIME_NODE,
    inElectron = IN_ELECTRON,
    isWindows = IS_WINDOWS,
    sep = delimiter,
    exists = existsSync,
    executable = (file) => {
      try {
        accessSync(file, fsConstants.X_OK)
        return statSync(file).isFile()
      } catch {
        return false
      }
    },
  } = options
  // Electron 本体所在目录里没有 node.exe，只有桌面安装包里的 resources/node（或旧版 resources/core/node、core/current/node）包装目录能当兜底。
  // node.exe 只可能是 ≤0.1.19 安装包留下的：它只作为 PATH 兜底目录存在，不再被选成
  // 跑 dsh 的运行时（那条优先判断已在 platform.js 去掉，见 #89）。
  // POSIX 的 node/ 里是给外壳用的 shell 包装，tar 解出来可能没有执行位；这种不能算
  // 可用兜底，否则 postinstall 里的裸 `node` 会解析到它、报 Permission denied。
  const hasNodeShim = (candidate) => (isWindows
    ? exists(join(candidate, 'node.cmd')) || exists(join(candidate, 'node.exe'))
    : exists(join(candidate, 'node')) && executable(join(candidate, 'node')))
  const candidates = dir ? [dir] : bundledNodeDirs()
  const matched = candidates.find(hasNodeShim) || ''
  const fallback = matched || (inElectron ? '' : dirname(runtime))
  const parts = String(pathValue || '').split(sep).filter(Boolean)
  if (!fallback || parts.includes(fallback)) return pathValue
  return [...parts, fallback].join(sep)
}

const DEFAULT_NPM_FETCH_ENV = Object.freeze({
  npm_config_fetch_timeout: '30000',
  npm_config_fetch_retries: '2',
  npm_config_fetch_retry_mintimeout: '2000',
  npm_config_fetch_retry_maxtimeout: '10000',
})
/**
 * 镜像源主尝试的「多久没输出算卡死」阈值。
 * 原来是 45 秒，实测会误杀：npm 解析完元数据后进入 ideal tree（日志里的 placeDep）阶段是纯 CPU
 * 计算，既不联网也不往 stderr 写一行，1024 核以内的小机器上跑一千多个包超过 45 秒很正常。
 * 被杀掉后代码会当「镜像卡顿」回退官方源，国内直连 npmjs 反而要多花十几分钟（见 SSH 首装那次
 * 14 分 37 秒）。真正的镜像挂死照样能被 3 分钟的上限兜住，代价只是晚两分多钟才回退。
 */
const DEFAULT_MIRROR_IDLE_TIMEOUT_MS = 180_000
const DEFAULT_OFFICIAL_IDLE_TIMEOUT_MS = 120_000
const MIRROR_RESET_ABORT_THRESHOLD = 4
const KILL_GRACE_MS = 1200
const POST_KILL_WAIT_MS = 2500

const HTTP_SUCCESS_RE = /\bhttp\s+(?:fetch\s+GET\s+2\d\d|cache\b)/i
const MIRROR_HTTP_RETRY_FAIL_RE = /(?:r\.cnpmjs\.org|registry\.npmmirror\.com)[^\r\n]*(?:ECONNRESET|ETIMEDOUT|ESOCKETTIMEDOUT|socket hang up|\b50[234]\b)|(?:will retry|ECONNRESET|ETIMEDOUT|ESOCKETTIMEDOUT|socket hang up|\b50[234]\b)[^\r\n]*(?:r\.cnpmjs\.org|registry\.npmmirror\.com)/i

function resolveIdleTimeoutMs(explicitMs, defaultMs) {
  if (explicitMs === 0 || explicitMs === false) return 0
  if (explicitMs !== undefined && explicitMs !== null && explicitMs !== '') {
    const parsed = Number(explicitMs)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  const fromEnv = process.env.DSH_NPM_IDLE_TIMEOUT_MS
  if (fromEnv !== undefined && String(fromEnv).trim() !== '') {
    const parsed = Number(fromEnv)
    if (Number.isFinite(parsed) && parsed >= 0) return parsed
  }
  return defaultMs
}

/**
 * 终止卡死的 npm 子进程（含整棵进程树）：
 * - Windows 先发 SIGTERM 并在短延迟后兜底 `taskkill /PID <pid> /T /F`（若直接 taskkill 同步杀树也能避免孤儿孙进程残留）；
 * - POSIX 先发 SIGTERM，宽限期内未退出再发 SIGKILL。
 */
function terminateNpmChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return () => {}
  const pid = child.pid
  const forceKill = () => {
    if (child.exitCode !== null || child.signalCode !== null) return
    if (process.platform === 'win32' && pid) {
      try {
        execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => {})
      } catch { /* ignore */ }
    }
    try { child.kill('SIGKILL') } catch { /* ignore */ }
  }
  if (process.platform === 'win32' && pid) {
    // Windows 上 child.kill('SIGTERM') 只杀单进程且立即结束父进程，容易把孙进程遗留为孤儿；
    // 先尝试 taskkill /T 杀整棵进程树，再兜底 SIGTERM / SIGKILL。
    try {
      execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, (err) => {
        if (err && child.exitCode === null && child.signalCode === null) {
          try { child.kill('SIGTERM') } catch { /* ignore */ }
        }
      })
    } catch {
      try { child.kill('SIGTERM') } catch { /* ignore */ }
    }
  } else {
    try { child.kill('SIGTERM') } catch { /* ignore */ }
  }
  const timer = setTimeout(forceKill, KILL_GRACE_MS)
  timer.unref?.()
  return () => clearTimeout(timer)
}

/**
 * 起 npm / pnpm 子进程的公共骨架：RUNTIME_NODE + stdio-unblock.cjs、展开运行时环境、
 * stdout/stderr 合并进 err、无输出看门狗（含整棵进程树终止）、失败时用 describeFailure
 * 提炼错误行。两者的差别只在环境变量前缀、日志文案和错误提炼，别复制两份看门狗。
 */
function runPackageCli(tool, cli, args, {
  cwd,
  onLog,
  env,
  dataDir = '',
  idleTimeoutMs = 0,
  abortOnMirrorReset = false,
  describeFailure = describeNpmFailure,
  spawn: spawnImpl = spawn,
} = {}) {
  const label = tool === 'pnpm' ? 'pnpm' : 'npm'
  const cacheRoot = dataDir || resolveDataDir()
  const isolatedPnpmCache = pnpmCacheDir(cacheRoot)
  const isolatedNpmCache = npmCacheDir(cacheRoot)
  const childEnv = tool === 'pnpm'
    ? {
        ...(isolatedPnpmCache ? { pnpm_config_cache_dir: isolatedPnpmCache } : {}),
        ...process.env,
        ...RUNTIME_NODE_ENV,
        // 生命周期脚本里的裸 `node` 只在 PATH 里找，见 withRuntimeNode
        PATH: withRuntimeNode(process.env.PATH),
        // node.cmd 转调 Electron 时认它。外壳早就设过（shell/main.mjs），这里再兜一次：
        // 核心自更新到用户目录后 node/ 就在 data 下，node.cmd 猜不中 DSH.exe 的位置。
        ...(IN_ELECTRON ? { DSH_ELECTRON_BIN: process.execPath } : {}),
        pnpm_config_registry: currentRegistry(),
        ...proxyEnv(),
        ...env,
      }
    : {
        ...DEFAULT_NPM_FETCH_ENV,
        ...(isolatedNpmCache ? { npm_config_cache: isolatedNpmCache } : {}),
        ...process.env,
        ...RUNTIME_NODE_ENV,
        // 生命周期脚本里的裸 `node` 只在 PATH 里找，见 withRuntimeNode
        PATH: withRuntimeNode(process.env.PATH),
        // node.cmd 转调 Electron 时认它。外壳早就设过（shell/main.mjs），这里再兜一次：
        // 核心自更新到用户目录后 node/ 就在 data 下，node.cmd 猜不中 DSH.exe 的位置。
        ...(IN_ELECTRON ? { DSH_ELECTRON_BIN: process.execPath } : {}),
        npm_config_registry: currentRegistry(),
        ...proxyEnv(),
        npm_config_audit: 'false',
        npm_config_fund: 'false',
        npm_config_update_notifier: 'false',
        npm_config_progress: 'false',
        npm_config_loglevel: 'http',
        ...env,
      }
  return new Promise((resolve, reject) => {
    const child = spawnImpl(RUNTIME_NODE, ['--require', join(APP_ROOT, 'stdio-unblock.cjs'), cli, ...args], {
      cwd,
      env: childEnv,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let err = ''
    let settled = false
    let abortReason = ''
    let mirrorResetHits = 0
    const mirrorLineBuf = { stdout: '', stderr: '' }
    let idleTimer = null
    let postKillTimer = null
    let cancelForceKill = () => {}

    const cleanup = () => {
      if (idleTimer) {
        clearTimeout(idleTimer)
        idleTimer = null
      }
      if (postKillTimer) {
        clearTimeout(postKillTimer)
        postKillTimer = null
      }
      cancelForceKill()
      cancelForceKill = () => {}
    }

    const buildStallError = () => {
      const secText = idleTimeoutMs >= 1000 ? `${Math.round(idleTimeoutMs / 1000)} 秒` : `${idleTimeoutMs}ms`
      const message = abortReason === 'mirror-reset'
        ? '镜像源回源连续失败或连接重置，已中止本次安装'
        : `${label} 超过 ${secText} 无任何输出（可能已在镜像源连接上卡死），已中止进程`
      const error = new Error(message)
      error.code = 'ENPMSTALL'
      error.stalled = true
      error.tail = err.trim().split(/\r?\n/).filter(Boolean).slice(-40)
      return error
    }

    const settleResolve = () => {
      if (settled) return
      settled = true
      cleanup()
      resolve()
    }

    const settleReject = (error) => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    }

    const triggerAbort = (reason) => {
      if (settled || abortReason) return
      abortReason = reason
      if (idleTimer) {
        clearTimeout(idleTimer)
        idleTimer = null
      }
      if (onLog) {
        const secText = idleTimeoutMs >= 1000 ? `${Math.round(idleTimeoutMs / 1000)} 秒` : `${idleTimeoutMs}ms`
        onLog(reason === 'mirror-reset'
          ? `检测到镜像源回源连续失败或断连，正在中止当前 ${label} 进程…`
          : `${label} 超过 ${secText} 无任何输出，判定下载卡死，正在中止进程…`)
      }
      cancelForceKill = terminateNpmChild(child)
      // 优先等待子进程真正退出释放文件锁（Windows 上立刻删 node_modules 否则会 EBUSY），
      // 若超时仍未 close 则销毁管道并兜底拒绝，绝不永久挂起。
      // 不能 unref：它是「强杀后仍不 close」时唯一能让 Promise 落定的保证，
      // 否则等待方（尤其是用假子进程的测试）会因事件循环空闲提前退出。
      postKillTimer = setTimeout(() => {
        try { child.stdout?.destroy() } catch { /* ignore */ }
        try { child.stderr?.destroy() } catch { /* ignore */ }
        settleReject(buildStallError())
      }, POST_KILL_WAIT_MS)
    }

    const resetIdleTimer = () => {
      if (!idleTimeoutMs || idleTimeoutMs <= 0 || settled || abortReason) return
      if (idleTimer) clearTimeout(idleTimer)
      // 不能 unref：子进程无输出时它是唯一能触发超时的句柄。
      idleTimer = setTimeout(() => triggerAbort('idle-timeout'), idleTimeoutMs)
    }

    resetIdleTimer()

    const inspectMirrorLine = (line) => {
      if (!line.trim()) return
      if (HTTP_SUCCESS_RE.test(line)) {
        mirrorResetHits = 0
      } else if (MIRROR_HTTP_RETRY_FAIL_RE.test(line)) {
        mirrorResetHits += 1
        if (mirrorResetHits >= MIRROR_RESET_ABORT_THRESHOLD) {
          triggerAbort('mirror-reset')
        }
      }
    }

    const onChunk = (streamName) => (buf) => {
      if (!buf || !buf.length) return
      resetIdleTimer()
      const text = buf.toString('utf8')
      err += text
      if (abortOnMirrorReset && !abortReason) {
        const combined = mirrorLineBuf[streamName] + text
        const parts = combined.split(/\r?\n|\r/)
        mirrorLineBuf[streamName] = parts.pop() || ''
        for (const line of parts) {
          inspectMirrorLine(line)
          if (abortReason) break
        }
      }
      if (!onLog) return
      for (const line of text.split(/\r?\n|\r/)) onLog(line)
    }
    child.stdout.on('data', onChunk('stdout'))
    child.stderr.on('data', onChunk('stderr'))
    child.on('error', (error) => settleReject(abortReason ? buildStallError() : error))
    child.on('close', (code) => {
      if (abortReason) {
        settleReject(buildStallError())
        return
      }
      if (code === 0) settleResolve()
      else {
        const error = new Error(describeFailure(err) || err.trim().split(/\r?\n/).filter(Boolean).at(-1) || `${label} 退出码 ${code}`)
        // 保留尾部原始输出，供 isMirrorUnsyncedError / isMirrorStallOrNetworkFallbackError 识别原始错误行
        error.tail = err.trim().split(/\r?\n/).filter(Boolean).slice(-40)
        settleReject(error)
      }
    })
  })
}

function runNpm(cli, args, options = {}) {
  return runPackageCli('npm', cli, args, options)
}

/**
 * 跑内置 pnpm CLI。入口是 pnpm.cjs，同样用 RUNTIME_NODE 起（Electron 本体作为 Node 跑时
 * RUNTIME_NODE_ENV 带 ELECTRON_RUN_AS_NODE=1）；错误行交给 describePnpmFailure 提炼。
 */
export function runPnpm(cli, args, options = {}) {
  return runPackageCli('pnpm', cli, args, { describeFailure: describePnpmFailure, ...options })
}

async function npmVersion(cli) {
  let out = ''
  await runNpm(cli, ['--version'], {
    env: { npm_config_loglevel: 'silent' },
    onLog: (line) => { if (line.trim()) out += `${line.trim()}\n` },
  })
  return out.trim().split(/\r?\n/).filter((line) => /^\d+\.\d+/.test(line)).at(-1) || out.trim().split(/\r?\n/).at(-1) || ''
}

async function writeNpmShims(home) {
  if (process.platform !== 'win32') return
  await writeFile(join(home, 'npm.cmd'), NPM_CMD)
  await writeFile(join(home, 'npx.cmd'), NPX_CMD)
}

async function installNpm(home, version, onLog) {
  const primary = currentRegistry()
  const fallback = fallbackRegistryFor(primary)
  const meta = await packument('npm', { version })
  const pack = meta.versions?.[version]
  const tarball = pack?.dist?.tarball || (fallback ? packageTarballUrl(fallback, 'npm', version) : '')
  if (!tarball) throw new Error(`找不到 npm@${version} 的 tarball`)
  onLog(`下载 npm@${version}`)
  await mkdir(home, { recursive: true })
  const dest = join(home, 'node_modules', 'npm')
  try {
    await extractTarball(tarball, dest)
  } catch (error) {
    const officialTarball = fallback ? packageTarballUrl(fallback, 'npm', version) : ''
    const unsynced = isMirrorUnsyncedError(error)
    const stalled = !unsynced && isMirrorStallOrNetworkFallbackError(error)
    if (!officialTarball || officialTarball === tarball || (!unsynced && !stalled)) throw error
    onLog(unsynced
      ? `镜像源尚未同步 npm@${version}，自动回退官方源 ${fallback} 重试…`
      : `镜像源下载 npm@${version} 响应超时或卡顿，自动回退官方源 ${fallback} 重试…`)
    await extractTarball(officialTarball, dest)
  }
  await writeNpmShims(home)
}

function npmCompatible(version) {
  const npm = parseVer(version)
  if (!npm || npm.major < 10) return false
  const node = parseVer(process.versions.node)
  if (!node) return npm.major === 10
  if (npm.major >= 12) {
    return node.major > 22
      || (node.major === 22 && (node.minor > 22 || (node.minor === 22 && node.patch >= 2)))
      || node.major >= 24
  }
  return true
}

async function latestCompatibleNpm() {
  const meta = await packument('npm')
  let best = '10.9.3'
  for (const version of Object.keys(meta.versions || {})) {
    const parsed = parseVer(version)
    if (!parsed || parsed.pre || !npmCompatible(version)) continue
    const current = parseVer(best)
    if (!current || cmpVer(parsed, current) > 0) best = version
  }
  return best
}

async function ensureNpmOnce(onLog = () => {}, deps = {}) {
  const {
    homes = npmHomes(),
    cliFor = npmCli,
    exists = existsSync,
    readVersion = npmVersion,
    compatible = npmCompatible,
    latestCompatible = latestCompatibleNpm,
    install = installNpm,
    localNode = LOCAL_NODE,
    registry = currentRegistry,
    nodeVersion = process.versions.node,
  } = deps
  // 依次检查打包内置目录与当前 RUNTIME_NODE 旁的 npm，取第一个与当前 Node 版本兼容的；
  // 例如用户切到系统 Node 22.18 而内置 npm 面向 Node 24 时，自动回落到系统 Node 自带 npm，不盲目联网重下。
  let found = ''
  let current = ''
  for (const home of homes) {
    const cli = cliFor(home)
    if (!exists(cli)) continue
    const version = await readVersion(cli)
    if (compatible(version)) {
      onLog(`使用 npm ${version} · ${registry()}`)
      return { home, cli }
    }
    // 留第一个不兼容的 npm 用于下面的日志提示，和以前 foundNpm() 的语义一致
    if (!found) {
      found = cli
      current = version
    }
  }
  const want = await latestCompatible()
  if (!found) onLog(`未找到 npm，正在下载 ${want}`, { phase: 'resolve' })
  else onLog(`npm ${current} 与 Node ${nodeVersion} 不匹配，改用 ${want}`, { phase: 'resolve' })
  await install(localNode, want, onLog)
  const next = { home: localNode, cli: cliFor(localNode) }
  onLog(`npm ${await readVersion(next.cli)} · ${registry()}`)
  return next
}

/**
 * 工厂：把 npm 探测/版本判断/下载做成可注入依赖，单测无需真实 npm 目录与网络即可覆盖
 * 自动安装 DSH 时的 npm 探测与回退下载成功/失败路径；生产用下面的 ensureNpm 单例。
 */
export function createNpmEnsurer(deps = {}) {
  let ready = null
  return function ensureNpm(onLog = () => {}) {
    if (!ready) ready = ensureNpmOnce(onLog, deps).catch((error) => {
      ready = null
      throw error
    })
    return ready
  }
}

export const ensureNpm = createNpmEnsurer()

function pkgFromTarballUrl(url) {
  const match = String(url).match(/\/(?:(@[^/]+)\/)?([^/]+)\/-\/\2-([^/?]+)\.tgz/)
  if (!match) return ''
  return `${match[1] ? `${match[1]}/` : ''}${match[2]}@${match[3]}`
}

function pkgFromCacheSpec(spec) {
  return pkgFromTarballUrl(spec) || spec.replace(/@https?:.*$/, '') || spec
}

function parseInstallProgress(line, state) {
  const cache = line.match(/http cache\s+(\S+)\s+\d+ms \(cache hit\)/i)
  if (cache) {
    const spec = cache[1]
    if (/\.tgz(?:\?|$)/i.test(spec) || /\/-\//.test(spec)) {
      state.fetched += 1
      if (!state.total) state.total = Math.max(state.resolved, state.fetched)
      else state.total = Math.max(state.total, state.fetched)
      return { phase: 'download', done: state.fetched, total: state.total, pkg: pkgFromCacheSpec(spec) }
    }
    state.resolved += 1
    if (state.fetched) {
      state.total = Math.max(state.total, state.resolved, state.fetched)
      return { phase: 'download', done: state.fetched, total: state.total }
    }
    return { phase: 'resolve', done: state.resolved }
  }
  const http = line.match(/http fetch GET \d+\s+(\S+)/i)
  if (http) {
    const url = http[1]
    if (/\.tgz(?:\?|$)/i.test(url)) {
      state.fetched += 1
      if (!state.total) state.total = Math.max(state.resolved, state.fetched)
      else state.total = Math.max(state.total, state.fetched)
      return { phase: 'download', done: state.fetched, total: state.total, pkg: pkgFromTarballUrl(url) }
    }
    state.resolved += 1
    if (state.fetched) {
      state.total = Math.max(state.total, state.resolved, state.fetched)
      return { phase: 'download', done: state.fetched, total: state.total }
    }
    return { phase: 'resolve', done: state.resolved }
  }
  const added = line.match(/added (\d+) packages?/i)
  if (added) {
    state.total = Number(added[1])
    state.fetched = state.total
    return { phase: 'download', done: state.fetched, total: state.total }
  }
  return null
}

/**
 * pnpm 的进度行（非 TTY 时用的是 append-only reporter，长这样）：
 *   Packages: +123
 *   Progress: resolved 12, reused 0, downloaded 0, added 0
 * 插件安装/升级走的是 dsh 内部的 pnpm，输出和 npm 那套（parseInstallProgress）不一样，
 * 这里单独认。返回和 npm 那套同形状的进度，页面用同一个进度条画。
 */
export function parsePnpmProgress(line, state) {
  const packages = /^Packages:\s*\+(\d+)/i.exec(line)
  if (packages) {
    state.total = Number(packages[1])
    return null // 只是报了总数，等 Progress 行再出进度
  }
  const progress = /Progress:\s*resolved (\d+),\s*reused (\d+),\s*downloaded (\d+),\s*added (\d+)/i.exec(line)
  if (!progress) return null
  state.resolved = Number(progress[1])
  state.reused = Number(progress[2])
  state.downloaded = Number(progress[3])
  state.added = Number(progress[4])
  if (state.added) {
    // 已经在写入 node_modules：用「要装多少个」当分母，进度条才是真比例
    return { phase: 'download', done: state.added, total: Math.max(state.total, state.resolved, state.added) }
  }
  // 还在解析依赖图：没有确定的分子分母，交给页面用饱和曲线显示
  return { phase: 'resolve', done: state.resolved }
}

export async function installSpec(root, name, range, onLog = () => {}, options = {}) {
  const { cli } = options.cli ? { cli: options.cli } : await ensureNpm(onLog)
  await mkdir(root, { recursive: true })
  const primary = currentRegistry()
  const fallback = normalizeRegistryUrl(options.env?.npm_config_registry) ? '' : fallbackRegistryFor(primary)
  const writeManifest = () => writeFile(join(root, 'package.json'), `${JSON.stringify({
    private: true,
    name: 'dsh-version',
    version: '0.0.0',
  }, null, 2)}\n`)
  await writeManifest()
  await writeFile(join(root, '.npmrc'), `registry=${currentRegistry()}\naudit=false\nfund=false\nupdate-notifier=false\nprogress=false\n`)
  onLog(`npm install ${name}@${range}`, { phase: 'resolve' })

  const runInstall = async (extraEnv, { idleTimeoutMs = 0, abortOnMirrorReset = false } = {}) => {
    const state = { resolved: 0, fetched: 0, total: 0 }
    let lastShown = 0
    let lastResolve = -1
    const pulse = setInterval(() => {
      if (state.fetched) {
        onLog(`已安装 ${state.fetched}/${state.total || state.fetched} 个包`, {
          phase: 'download',
          done: state.fetched,
          total: state.total || state.fetched,
        })
        return
      }
      onLog(state.resolved ? `已解析 ${state.resolved} 个依赖，仍在安装…` : '正在解析依赖…', {
        phase: 'resolve',
        done: state.resolved,
      })
    }, 2500)
    try {
      await runNpm(cli, [
        'install',
        `${name}@${range}`,
        '--prefer-dedupe',
        '--save-exact',
        '--omit=dev',
        '--no-audit',
        '--no-fund',
        '--package-lock=false',
        '--loglevel=http',
        '--no-progress',
      ], {
        cwd: root,
        dataDir: options.dataDir,
        env: {
          ...((options.npmCacheDir || (options.dataDir ? npmCacheDir(options.dataDir) : ''))
            ? { npm_config_cache: options.npmCacheDir || npmCacheDir(options.dataDir) }
            : {}),
          ...extraEnv,
        },
        idleTimeoutMs,
        abortOnMirrorReset,
        onLog: (line) => {
          const text = String(line).replace(/\s+$/, '')
          const progress = parseInstallProgress(text, state)
          const important = /^(?:npm warn|npm error|npm ERR!)|(?:^|\s)ERR!|added \d+ packages?|判定下载卡死|正在中止/i.test(text)
          const now = Date.now()
          if (progress?.phase === 'download' && (progress.done === 1 || progress.done === progress.total || progress.done % 10 === 0)) {
            lastShown = now
            onLog(`已安装 ${progress.done}/${progress.total} ${progress.pkg || ''}`.trim(), progress)
          } else if (progress?.phase === 'resolve' && progress.done && (progress.done !== lastResolve && (progress.done % 10 === 0 || now - lastShown > 800))) {
            lastResolve = progress.done
            lastShown = now
            onLog(`已解析 ${progress.done} 个依赖`, progress)
          } else if (important && text) {
            lastShown = now
            onLog(text, progress || undefined)
          } else if (progress) {
            onLog('', progress)
          }
        },
      })
    } finally {
      clearInterval(pulse)
    }
  }

  // 镜像源主尝试时收紧 HTTP 超时并启用较短无输出看门狗，避免镜像未同步子包回源挂死；
  // 若外部 process.env 或 options.env 已显式设定超时/重试，保留调用方覆盖。
  const primaryEnv = {
    ...(fallback && !process.env.npm_config_fetch_timeout ? { npm_config_fetch_timeout: '20000' } : {}),
    ...(fallback && !process.env.npm_config_fetch_retries ? { npm_config_fetch_retries: '1' } : {}),
    ...(options.env && typeof options.env === 'object' ? options.env : {}),
  }
  const primaryIdleMs = resolveIdleTimeoutMs(
    options.idleTimeoutMs,
    fallback ? DEFAULT_MIRROR_IDLE_TIMEOUT_MS : DEFAULT_OFFICIAL_IDLE_TIMEOUT_MS,
  )

  try {
    await runInstall(primaryEnv, {
      idleTimeoutMs: primaryIdleMs,
      abortOnMirrorReset: Boolean(fallback),
    })
  } catch (error) {
    const unsynced = isMirrorUnsyncedError(error)
    const stalledOrNetwork = !unsynced && isMirrorStallOrNetworkFallbackError(error)
    if (!fallback || (!unsynced && !stalledOrNetwork)) throw error
    onLog(
      unsynced
        ? `镜像源尚未同步完整版本或依赖，自动回退官方源 ${fallback} 重试…`
        : `镜像源响应超时或下载卡顿，自动回退官方源 ${fallback} 重试…`,
      { phase: 'resolve' },
    )
    // 清理镜像源拉到一半留下的 node_modules，防止损坏目录或旧依赖树污染官方源重试
    await rm(join(root, 'node_modules'), { recursive: true, force: true })
    await writeManifest()
    await writeFile(join(root, '.npmrc'), `registry=${fallback}\naudit=false\nfund=false\nupdate-notifier=false\nprogress=false\n`)
    const fallbackIdleMs = resolveIdleTimeoutMs(
      options.fallbackIdleTimeoutMs !== undefined ? options.fallbackIdleTimeoutMs : options.idleTimeoutMs,
      DEFAULT_OFFICIAL_IDLE_TIMEOUT_MS,
    )
    const fallbackEnv = {
      ...(options.env && typeof options.env === 'object' ? options.env : {}),
      npm_config_registry: fallback,
    }
    try {
      await runInstall(fallbackEnv, {
        idleTimeoutMs: fallbackIdleMs,
        abortOnMirrorReset: false,
      })
    } catch (fallbackError) {
      const detail = fallbackError instanceof Error ? fallbackError.message : String(fallbackError)
      const prefix = unsynced ? '镜像源未同步' : '镜像源响应超时或卡顿'
      const wrapped = new Error(`${prefix}，已自动回退官方源（${fallback}）重试，但仍安装失败：\n${detail}`, { cause: fallbackError })
      if (fallbackError?.code) wrapped.code = fallbackError.code
      if (fallbackError?.stalled === true) wrapped.stalled = true
      if (Array.isArray(fallbackError?.tail)) wrapped.tail = fallbackError.tail
      throw wrapped
    }
  }
}

/**
 * 判断某个版本是否满足走 pnpm 11 共享存储安装的全部条件。installVersionSpec 与版本页
 * 的「转为共享存储」共用这一份规则，避免页面显示可转、真正点下去却因版本/Node/环境变量不满足而失败。
 */
function pnpmSetupFor(range, options = {}) {
  const log = typeof options.onLog === 'function' ? options.onLog : () => {}
  if (process.env.DSH_X_PNPM_INSTALL === '0') return { reason: 'DSH_X_PNPM_INSTALL=0，改用 npm 安装' }
  if (options.installer === 'npm') return { reason: '调用方要求使用 npm，跳过 pnpm' }
  // 显式传 cli 的调用方（老测试/离线注入）给的是 npm CLI，不能拿去当 pnpm 用
  if (options.cli) return { reason: '已指定 npm CLI，跳过 pnpm' }
  const findPnpm = typeof options.findPnpm === 'function' ? options.findPnpm : findBundledPnpm
  const pnpm = findPnpm(log)
  if (!pnpm || !pnpm.cli || !/^11\./.test(String(pnpm.version || ''))) {
    return { reason: '未找到可用的内置 pnpm 11，改用 npm 安装' }
  }
  const nodeVersion = String(options.nodeVersion || process.versions.node || '')
  const node = parseVer(nodeVersion)
  if (!node || node.major < PNPM_MIN_NODE_MAJOR) {
    return { reason: `当前 Node ${nodeVersion || '未知'} 低于 pnpm 11 要求的 ${PNPM_MIN_NODE_MAJOR}，改用 npm 安装` }
  }
  const wanted = parseVer(range)
  const minimum = parseVer(PNPM_MIN_DSH_VERSION)
  // 只有验证过构建脚本行为的 dsh 版本才走 pnpm；范围/标签解析不出来时保守走 npm
  if (!wanted || !minimum || cmpVer(wanted, minimum) < 0) {
    return { reason: `dsh ${range} 低于 ${PNPM_MIN_DSH_VERSION}，暂不走 pnpm，改用 npm 安装` }
  }
  const dataDir = options.dataDir || resolveDataDir()
  return {
    pnpm,
    dataDir,
    storeDir: options.storeDir || pnpmStoreDir(dataDir),
    cacheDir: options.cacheDir || pnpmCacheDir(dataDir),
  }
}

/** 某个已安装版本能否改用 pnpm 共享存储（不启动安装，只做条件检查；供版本页显示入口与接口复验）。 */
export function checkPnpmInstallSupport(range, options = {}) {
  const setup = pnpmSetupFor(range, options)
  return setup.pnpm
    ? { ok: true, pnpmVersion: setup.pnpm.version, reason: '' }
    : { ok: false, pnpmVersion: '', reason: setup.reason }
}

/**
 * 安装 dsh 版本的编排器：默认用内置 pnpm 11 + <DATA>/pnpm-store 共享存储，任何失败
 * （非 0 退出、看门狗超时、缺 bin.js、pendingBuilds 非空、写记录失败等）都先清掉 pnpm
 * 残留再回退 npm（npm 自己还会做镜像→官方源重试）。老的 installSpec 保持纯 npm 语义不动。
 * options.installer = 'pnpm' 时强制走 pnpm 且失败不回退 npm（版本页把已有 npm 版本转共享存储用，
 * 失败必须保留原目录由调用方用暂存目录回滚）。
 */
export async function installVersionSpec(root, name, range, onLog = () => {}, options = {}) {
  const log = typeof onLog === 'function' ? onLog : () => {}
  const npmInstall = typeof options.installNpm === 'function' ? options.installNpm : installSpec
  // DSH_X_PNPM_INSTALL=0 是显式禁用 pnpm 的覆盖：即使调用方传了 pnpm-only 也回退 npm
  const pnpmOnly = options.installer === 'pnpm' && process.env.DSH_X_PNPM_INSTALL !== '0'

  const runNpmInstall = async () => {
    await npmInstall(root, name, range, log, options)
    // npm 成功也记一笔：新代码只看记录判断是否 pnpm 共享 store 安装时不会误认
    try {
      await writeInstallRecord(root, {
        schema: 1,
        installer: 'npm',
        package: `${name}@${range}`,
        installedAt: new Date().toISOString(),
      })
    } catch (error) {
      log(`写入安装记录失败（不影响 npm 安装结果）：${error?.message || error}`)
    }
  }
  const viaNpm = async (reason) => {
    if (reason) {
      if (pnpmOnly) throw new Error(reason)
      log(reason, { phase: 'resolve' })
    }
    return runNpmInstall()
  }

  const setup = pnpmSetupFor(range, { ...options, onLog: log })
  if (!setup.pnpm) return viaNpm(setup.reason)
  const pnpm = setup.pnpm
  const storeDir = setup.storeDir
  const cacheDir = setup.cacheDir
  const dataDir = setup.dataDir
  const primary = currentRegistry()
  const fallback = fallbackRegistryFor(primary)
  const idleTimeoutMs = resolveIdleTimeoutMs(
    options.idleTimeoutMs,
    fallback ? DEFAULT_MIRROR_IDLE_TIMEOUT_MS : DEFAULT_OFFICIAL_IDLE_TIMEOUT_MS,
  )
  const runPnpmImpl = typeof options.runPnpm === 'function' ? options.runPnpm : runPnpm
  let pnpmTouchedStore = false

  try {
    await mkdir(root, { recursive: true })
    // pnpm 11 的 .npmrc 只认 registry/auth；不要预写 pnpm-workspace.yaml——实测预存在会让
    // pnpm 11.28.5 返回 0 却跳过已批准的构建脚本，必须让 --allow-build 触发 pnpm 自己写
    await writeFile(join(root, '.npmrc'), `registry=${primary}\n`)
    log(`使用内置 pnpm ${pnpm.version} 安装 ${name}@${range}（store: ${storeDir}，源: ${primary}）`, { phase: 'resolve' })
    const args = [
      'add', `${name}@${range}`,
      '--dir', root,
      '--store-dir', storeDir,
      ...(cacheDir ? ['--cache-dir', cacheDir] : []),
      '--registry', primary,
      '--save-exact',
      ...PNPM_APPROVED_BUILDS.map((item) => `--allow-build=${item}`),
    ]
    const state = { resolved: 0, reused: 0, downloaded: 0, added: 0, total: 0 }
    let lastShown = 0
    let lastResolve = -1
    const pulseMs = options.pulseMs === undefined ? 2500 : Number(options.pulseMs)
    const pulse = Number.isFinite(pulseMs) && pulseMs > 0
      ? setInterval(() => {
          if (state.added) {
            const total = state.total || state.resolved || state.added
            log(`已安装 ${state.added}/${total} 个包`, { phase: 'download', done: state.added, total })
          } else if (state.resolved) {
            log(`已解析 ${state.resolved} 个依赖，仍在安装…`, { phase: 'resolve', done: state.resolved })
          } else {
            log('正在解析依赖…', { phase: 'resolve', done: 0 })
          }
        }, pulseMs)
      : null
    pulse?.unref?.()
    pnpmTouchedStore = true
    try {
      await runPnpmImpl(pnpm.cli, args, {
        cwd: root,
        dataDir,
        env: {
          ...(options.env && typeof options.env === 'object' ? options.env : {}),
          pnpm_config_registry: primary,
          ...(cacheDir ? { pnpm_config_cache_dir: cacheDir } : {}),
        },
        // pnpm 非 TTY 输出没有 npm 的 http 行，abortOnMirrorReset 对它无效；卡死交给 idle 看门狗
        idleTimeoutMs,
        abortOnMirrorReset: false,
        spawn: options.spawn,
        onLog: (line) => {
          const text = String(line).replace(/\s+$/, '')
          const trimmed = text.trim()
          const progress = parsePnpmProgress(text, state)
          const now = Date.now()
          const important = trimmed && /^(?:\[WARN\]|WARN\b|\[ERR_PNPM_|ERR_PNPM_|pnpm error\b|.*postinstall|.* install\$|Done in )/i.test(trimmed)
          if (progress?.phase === 'download' && (progress.done === 1 || progress.done === progress.total || progress.done % 10 === 0)) {
            lastShown = now
            log(`已安装 ${progress.done}/${progress.total} 个包`, progress)
          } else if (progress?.phase === 'resolve' && progress.done && progress.done !== lastResolve && (progress.done % 10 === 0 || now - lastShown > 800)) {
            lastResolve = progress.done
            lastShown = now
            log(`已解析 ${progress.done} 个依赖`, progress)
          } else if (important) {
            lastShown = now
            log(text, progress || undefined)
          } else if (progress) {
            // 进度行不刷进日志，但每次都要推给页面，否则长安装期间进度条不动
            log('', progress)
          }
        },
      })
    } finally {
      if (pulse) clearInterval(pulse)
    }
    const binFile = join(root, 'node_modules', name, 'lib', 'bin.js')
    if (!existsSync(binFile)) {
      throw new Error(`pnpm 安装完成但找不到 node_modules/${name}/lib/bin.js`)
    }
    let modulesYaml = ''
    try {
      modulesYaml = readFileSync(join(root, 'node_modules', '.modules.yaml'), 'utf8')
    } catch {
      modulesYaml = ''
    }
    const pending = pendingBuildsFromModulesYaml(modulesYaml)
    if (pending.length) {
      const error = new Error(`pnpm 安装后仍有未执行的构建脚本：${pending.join(', ')}`)
      error.code = 'ERR_PNPM_PENDING_BUILDS'
      throw error
    }
    // 校验硬链接是否真正生效（跨卷或文件系统不支持硬链接时 pnpm 会静默退化为 copy）。
    let importMethod = 'hardlink'
    let sameDevice = null
    let binNlink = 1n
    try {
      const binStat = lstatSync(binFile, { bigint: true })
      binNlink = binStat.nlink
      if (existsSync(storeDir)) {
        sameDevice = statSync(root, { bigint: true }).dev === statSync(storeDir, { bigint: true }).dev
      }
      if (!binStat.isFile() || binNlink <= 1n || sameDevice === false) {
        importMethod = 'copy'
      }
    } catch {
      importMethod = 'copy'
    }
    if (importMethod === 'copy') {
      log(sameDevice === false
        ? `[警告] 版本目录与 pnpm store（${storeDir}）不在同一磁盘卷，硬链接已退化为复制（copy），无法跨版本去重节省空间`
        : `[警告] pnpm 未能建立硬链接（bin.js nlink=${binNlink}），已退化为复制（copy），无法跨版本去重节省空间`)
    }
    await writeInstallRecord(root, {
      schema: 1,
      installer: 'pnpm',
      importMethod,
      pnpmVersion: pnpm.version,
      storeDir,
      package: `${name}@${range}`,
      installedAt: new Date().toISOString(),
    })
    return
  } catch (error) {
    if (pnpmTouchedStore && typeof options.onPnpmStoreTouched === 'function') {
      try { options.onPnpmStoreTouched({ failed: true, fallbackToNpm: !pnpmOnly }) } catch { /* ignore */ }
    }
    const detail = error instanceof Error ? error.message : String(error)
    if (pnpmOnly) {
      try { await removePnpmResidue(root) } catch { /* 暂存目录由调用方整体删除 */ }
      const wrapped = new Error(`pnpm 安装失败：${detail}`, { cause: error })
      if (error?.code) wrapped.code = error.code
      if (Array.isArray(error?.tail)) wrapped.tail = error.tail
      throw wrapped
    }
    log(`pnpm 安装失败：${detail}，清理后改用 npm 安装…`, { phase: 'resolve' })
    try {
      await removePnpmResidue(root)
    } catch (cleanupError) {
      log(`清理 pnpm 残留失败：${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`)
    }
    try {
      await runNpmInstall()
    } catch (npmError) {
      // npm 自己还会镜像→官方源重试；两边都失败时把 npm 的错误抛给用户，pnpm 原因留在日志和 cause
      if (npmError && typeof npmError === 'object' && npmError.cause === undefined) {
        try { npmError.cause = error } catch { /* 只读属性就算了 */ }
      }
      throw npmError
    }
  }
}

/**
 * 回收 pnpm store 里没有任何版本硬链接引用的内容（pnpm store prune）。只给清理流程
 * （无安装/优化/启动并发时）调用；本模块不在安装或卸载后自动调用。
 * 返回 { pruned, reason? }：跳过原因供调用方写日志；pnpm 自身失败仍抛错给调用方处理。
 */
export async function prunePnpmStore(storeDir, onLog = () => {}, options = {}) {
  const log = typeof onLog === 'function' ? onLog : () => {}
  if (!storeDir) {
    log('未指定 pnpm store 目录，跳过回收')
    return { pruned: false, reason: 'no-store-dir' }
  }
  const exists = typeof options.exists === 'function' ? options.exists : existsSync
  if (!exists(storeDir)) {
    log(`pnpm store 目录不存在，跳过回收：${storeDir}`)
    return { pruned: false, reason: 'store-missing' }
  }
  const findPnpm = typeof options.findPnpm === 'function' ? options.findPnpm : findBundledPnpm
  const pnpm = findPnpm(log)
  if (!pnpm || !pnpm.cli || !/^11\./.test(String(pnpm.version || ''))) {
    log('未找到可用的内置 pnpm 11，无法回收 pnpm store')
    return { pruned: false, reason: 'pnpm-not-found' }
  }
  const runPnpmImpl = typeof options.runPnpm === 'function' ? options.runPnpm : runPnpm
  log(`回收 pnpm store：${storeDir}`, { phase: 'resolve' })
  await runPnpmImpl(pnpm.cli, ['store', 'prune', '--store-dir', storeDir], {
    onLog: (line) => {
      const text = String(line).trim()
      if (text) log(text)
    },
  })
  return { pruned: true }
}

/**
 * 把一个本地插件目录按 npm pack 的规则（package.json 的 files、.npmignore）打成 tarball，放进 dest。
 * 不跑 prepack / prepare：导出环境不该替用户执行插件自己的脚本。
 * @returns 生成的 tarball 绝对路径
 */
export async function packDirectory(dir, dest, onLog = () => {}) {
  const { cli } = await ensureNpm(onLog)
  await mkdir(dest, { recursive: true })
  const before = new Set(await readdir(dest))
  await runNpm(cli, ['pack', dir, '--pack-destination', dest, '--ignore-scripts', '--loglevel=error'], { cwd: dest, onLog })
  const created = (await readdir(dest)).filter((name) => name.endsWith('.tgz') && !before.has(name))
  if (created.length !== 1) throw new Error(`npm pack 没有产出唯一的 tarball（${created.length} 个）：${dir}`)
  return join(dest, created[0])
}

/**
 * 只重排已装依赖：离线、不跑生命周期脚本、不改直接依赖的版本范围。
 * 交给 npm 校验依赖与 peer 约束，不能自己按包名删目录或合并不同版本。
 */
export async function optimizeDependencies(root, onLog = () => {}) {
  const { cli } = await ensureNpm(onLog)
  await runNpm(cli, ['dedupe', '--offline', '--ignore-scripts', '--omit=dev',
    '--no-audit', '--no-fund', '--package-lock=false', '--no-progress'], { cwd: root, onLog })
}
