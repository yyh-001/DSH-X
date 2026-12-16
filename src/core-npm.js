// 核心的 npm 分发：查 registry 的 dist-tags → 下载 tarball → 校验 → 解压。
//
// 安装包只负责外壳和 Electron；核心作为一个 npm 包独立发版，启动器在运行时从 registry
// 取新版本，解到暂存目录后仍走 apply-update.mjs 换核心目录。
// 核心包跨平台（三套 filemanager 和 node 包装都在里面），Windows / mac / Linux 用同一个
// dsh-x-core；只有外壳/Electron 按平台分开。
// 完整性用 npm 的 dist.integrity（sha512）校验；registry 走设置里的下载源（官方/镜像）。

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, cpSync, createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

import { netFetch } from './proxy.js'
import { cmpVer, parseVer, VERSION_CHANNEL } from './version.js'

/** 核心包跨平台：Windows / mac / Linux 共用同一个 dsh-x-core。 */
export const CORE_PACKAGE = String(process.env.DSH_CORE_PACKAGE || 'dsh-x-core').trim()

export const CORE_REGISTRIES = {
  official: 'https://registry.npmjs.org',
  mirror: 'https://registry.npmmirror.com',
}

/** 核心包上限：app 层约 15 MB，超过这个数八成是错误页或别的文件。 */
export const CORE_MAX_BYTES = 128 * 1024 * 1024

const CHANNEL_TAG = {
  [VERSION_CHANNEL.OFFICIAL]: 'latest',
  [VERSION_CHANNEL.RC]: 'rc',
  [VERSION_CHANNEL.ALPHA]: 'alpha',
}

/**
 * 核心包的 registry 候选列表：显式设置 DSH_CORE_REGISTRY 时只查它；
 * 镜像源按「镜像优先、官方兜底」顺序查询，避免新核心包尚未同步时卡死更新。
 */
export function coreRegistries(source = 'official') {
  const override = String(process.env.DSH_CORE_REGISTRY || '').trim().replace(/\/+$/, '')
  if (override) return [override]
  if (source === 'mirror') return [CORE_REGISTRIES.mirror, CORE_REGISTRIES.official]
  return [CORE_REGISTRIES.official]
}

/** 测试通道可以显式指定 registry；否则按下载源在官方/镜像之间选。 */
export function coreRegistry(source = 'official') {
  return coreRegistries(source)[0]
}

export function coreMetadataUrl(registry, name = CORE_PACKAGE) {
  return `${String(registry).replace(/\/+$/, '')}/${name.startsWith('@') ? name.replace('/', '%2F') : name}`
}

/** 指定版本在某个 registry 上的标准 tarball 地址（镜像 tarball 404/失败时用于换官方源重试）。 */
export function coreTarballUrl(registry, name = CORE_PACKAGE, version = '') {
  const base = String(registry || '').trim().replace(/\/+$/, '')
  const pkgName = String(name || '').trim()
  const ver = String(version || '').trim()
  if (!base || !pkgName || !ver) return ''
  const bare = pkgName.startsWith('@') ? pkgName.slice(pkgName.indexOf('/') + 1) : pkgName
  return `${base}/${pkgName}/-/${bare}-${ver}.tgz`
}

function isMirrorCoreUrl(url) {
  return /^https:\/\/(?:registry|cdn)\.npmmirror\.com\//i.test(String(url || '').trim())
}

/**
 * 若当前核心包 tarball 来自镜像源且未设置 DSH_CORE_REGISTRY 覆盖，返回官方源的同版本 tarball 地址。
 * 已指向官方源或非镜像源时返回空串，避免重复请求或绕开测试 registry。
 */
export function fallbackCoreTarballUrl(currentUrl, version, { source = 'official', registry = '', name = CORE_PACKAGE } = {}) {
  if (String(process.env.DSH_CORE_REGISTRY || '').trim()) return ''
  const url = String(currentUrl || '').trim()
  const normalizedRegistry = String(registry || '').trim().replace(/\/+$/, '').toLowerCase()
  const fromMirror = source === 'mirror'
    || normalizedRegistry === CORE_REGISTRIES.mirror
    || isMirrorCoreUrl(url)
  if (!fromMirror) return ''
  const officialUrl = coreTarballUrl(CORE_REGISTRIES.official, name, version)
  if (!officialUrl || officialUrl === url) return ''
  return officialUrl
}

export function coreDistTag(channel = VERSION_CHANNEL.OFFICIAL) {
  return CHANNEL_TAG[channel] || 'latest'
}

/**
 * 每个通道看哪几个 dist-tag：越不稳定的通道，越稳定的 tag 也照收（和 version.js 的 channelIncludes、
 * 外壳 core-fetch.mjs 的 acceptsChannel 同一口径）。只看自己那个 tag 不够——rc 发完转正以后
 * `rc` 往往停在旧的 0.1.26-rc.6，而 `latest` 已经是 0.1.27，rc 外壳就永远收不到更新；
 * mac / deb 没有外壳自更新，会一直卡在旧核心上，而首启（pickCoreRelease）早就会挑 0.1.27。
 */
const CHANNEL_REACH = {
  [VERSION_CHANNEL.OFFICIAL]: ['latest'],
  [VERSION_CHANNEL.RC]: ['rc', 'latest'],
  [VERSION_CHANNEL.ALPHA]: ['alpha', 'rc', 'latest'],
}

function releaseOf(version, info) {
  const dist = info.dist || {}
  return {
    version,
    tarball: String(dist.tarball || ''),
    integrity: String(dist.integrity || ''),
    shasum: String(dist.shasum || ''),
    unpackedSize: Number(dist.unpackedSize) || 0,
    // 发布脚本写进核心 package.json：这份核心是按哪个 Electron 与外壳版本构建/验证的
    electron: String(info.dshX?.electron || ''),
    shell: String(info.dshX?.shell || ''),
  }
}

/**
 * 从 npm 元数据里挑当前通道能收的最高版本；挑不到返回 null。
 * - 候选是本通道能收的几个 dist-tag 的头部（见 CHANNEL_REACH），取最新的那个；
 *   deprecated 的跳过，和首启的 pickCoreRelease 一致。
 * - `current`：只看比它新的候选（查更新用）。
 * - `electron`：优先挑和当前外壳 Electron 兼容的（没声明 dshX.electron 也算兼容，同 pickCoreRelease）；
 *   一个兼容的都没有时仍返回最新那个，调用方据此提示「先更新外壳」，而不是装不上又不说原因。
 */
export function resolveCoreRelease(metadata, channel = VERSION_CHANNEL.OFFICIAL, { current = '', electron = '' } = {}) {
  const tags = metadata?.['dist-tags'] || {}
  const versions = metadata?.versions || {}
  const floor = current ? parseVer(current) : null
  const seen = new Set()
  const candidates = []
  for (const tag of CHANNEL_REACH[channel] || CHANNEL_REACH[VERSION_CHANNEL.OFFICIAL]) {
    const version = String(tags[tag] || '')
    const info = version ? versions[version] : null
    const parsed = info ? parseVer(version) : null
    if (!parsed || seen.has(version) || info.deprecated) continue
    seen.add(version)
    if (floor && cmpVer(parsed, floor) <= 0) continue
    candidates.push({ parsed, release: releaseOf(version, info) })
  }
  candidates.sort((a, b) => cmpVer(b.parsed, a.parsed))
  const fits = ({ release }) => !electron || !release.electron || release.electron === String(electron)
  return (candidates.find(fits) || candidates[0])?.release || null
}

async function fetchCoreMetadataWithRegistry({ registry, source, name = CORE_PACKAGE, signal, fetchImpl = netFetch } = {}) {
  const explicitRegistry = typeof registry === 'string' ? registry.trim().replace(/\/+$/, '') : ''
  // 兼容既有单测与调用方：仅显式传了 registry 且未传 source 时，严格只查该 registry
  const candidates = explicitRegistry && source === undefined
    ? [explicitRegistry]
    : coreRegistries(source)
  let lastError = null
  for (const base of candidates) {
    signal?.throwIfAborted?.()
    const url = coreMetadataUrl(base, name)
    try {
      const res = await fetchImpl(url, {
        redirect: 'follow',
        headers: { accept: 'application/json', 'user-agent': 'dsh-x' },
        signal,
      })
      if (!res.ok) throw new Error(`读取 ${name} 的 npm 元数据失败：HTTP ${res.status}`)
      return { metadata: await res.json(), registry: base }
    } catch (error) {
      if (signal?.aborted) throw error
      lastError = error
    }
  }
  throw lastError || new Error(`读取 ${name} 的 npm 元数据失败：没有可用的 registry`)
}

export async function fetchCoreMetadata(options = {}) {
  const { metadata } = await fetchCoreMetadataWithRegistry(options)
  return metadata
}

/**
 * 查核心更新：返回 { available, current, latest, release }。
 * 传了 `electron` 时优先给兼容当前外壳的版本；只有不兼容的更新时照样返回，
 * 由调用方按 release.electron 提示更新外壳。挑法和首启的 pickCoreRelease 对齐，两条路给的版本不打架。
 */
export async function checkCoreUpdate({ current, source = 'official', channel = VERSION_CHANNEL.OFFICIAL, electron = '', signal, fetchImpl } = {}) {
  const { metadata, registry } = await fetchCoreMetadataWithRegistry({ source, signal, fetchImpl })
  const cur = parseVer(current)
  const release = cur ? resolveCoreRelease(metadata, channel, { current, electron }) : null
  if (release) return { available: true, current, latest: release.version, release: { ...release, registry } }
  // 没有更新时 latest 仍报通道里的最高版本，页面拿它显示「已是最新」
  const head = resolveCoreRelease(metadata, channel, { electron })
  return { available: false, current, latest: head?.version || '' }
}

/**
 * 一次元数据查询里看多个通道，取高于当前版本里最高的那个（「接受预览版」开关用）。
 * 只查一次 registry：三个 dist-tag 在同一份文档里，分三次查纯属浪费。
 */
export async function checkCoreUpdateAny({ current, source = 'official', channels = [], signal, fetchImpl } = {}) {
  const { metadata, registry } = await fetchCoreMetadataWithRegistry({ source, signal, fetchImpl })
  const cur = parseVer(current)
  let best = null
  for (const channel of channels) {
    const release = resolveCoreRelease(metadata, channel)
    const next = release ? parseVer(release.version) : null
    if (!next || !cur || cmpVer(next, cur) <= 0) continue
    if (!best || cmpVer(next, parseVer(best.version)) > 0) best = release
  }
  if (!best) return { available: false, current, latest: '' }
  return { available: true, current, latest: best.version, release: { ...best, registry } }
}

/** 下载 tarball，边下边算 sha512；有 integrity 就按 npm 的 SRI 校验，否则退回 sha1。 */
export async function downloadCoreTarball(url, dest, { integrity = '', shasum = '', signal, onProgress, limit = CORE_MAX_BYTES, fetchImpl = netFetch } = {}) {
  if (!url) throw new Error('核心包没有下载地址')
  const res = await fetchImpl(url, { redirect: 'follow', signal })
  if (!res.ok) throw new Error(`下载核心包失败：HTTP ${res.status}`)
  const total = Number(res.headers.get('content-length')) || 0
  if (total > limit) throw new Error(`核心包太大（${Math.round(total / 1048576)} MB，上限 ${Math.round(limit / 1048576)} MB）`)
  const hash = createHash('sha512')
  const out = createWriteStream(dest, { flags: 'w' })
  let done = 0
  const closed = new Promise((resolve, reject) => {
    out.once('close', resolve)
    out.once('error', reject)
  })
  try {
    for await (const chunk of res.body) {
      signal?.throwIfAborted()
      done += chunk.length
      if (done > limit) throw new Error('核心包太大，已停下')
      hash.update(chunk)
      if (!out.write(chunk)) {
        await new Promise((resolve, reject) => {
          out.once('drain', resolve)
          out.once('error', reject)
        })
      }
      onProgress?.({ done, total })
    }
    out.end()
    await closed
  } catch (error) {
    out.destroy()
    await closed.catch(() => {})
    // 流式写入中断后清掉半截文件，避免 ssh-core 等调用方把残留缓存当成完整 tarball
    rmSync(dest, { force: true })
    throw error
  }
  const digest = hash.digest('base64')
  if (integrity) {
    const expected = String(integrity).replace(/^sha512-/, '')
    if (digest !== expected) {
      rmSync(dest, { force: true })
      throw new Error('核心包的 sha512 校验失败')
    }
  } else if (shasum) {
    const sha1 = createHash('sha1').update(readFileSync(dest)).digest('hex')
    if (sha1 !== String(shasum).toLowerCase()) {
      rmSync(dest, { force: true })
      throw new Error('核心包的 sha1 校验失败')
    }
  }
  return { bytes: done, sha512: digest }
}

/** 解压用的 tar：Windows 上用系统自带的 bsdtar（Git 的 GNU tar 会把 C: 当远程主机）。 */
export function tarCommand() {
  if (process.platform === 'win32') {
    const system = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
    return existsSync(system) ? system : 'tar'
  }
  if (existsSync('/usr/bin/tar')) return '/usr/bin/tar'
  if (existsSync('/bin/tar')) return '/bin/tar'
  return 'tar'
}

/** 在 Windows 上打的 tarball 里 POSIX 包装可能没有可执行位；解到 mac 后补上。 */
function ensurePosixShims(dest) {
  if (process.platform === 'win32') return
  for (const name of ['node', 'npm', 'npx', 'pnpm', 'pnpx']) {
    try { chmodSync(join(dest, 'node', name), 0o755) } catch { /* 没有就跳过 */ }
  }
}

/** npm tarball 里所有文件都在 package/ 下；解包时剥掉这一层。 */
export function extractCoreTarball(tarball, dest) {
  rmSync(dest, { recursive: true, force: true })
  mkdirSync(dest, { recursive: true })
  const result = spawnSync(tarCommand(), ['-xzf', tarball, '-C', dest, '--strip-components=1'], { windowsHide: true, encoding: 'utf8' })
  if (result.error) throw new Error(`无法启动 tar 解压核心包：${result.error.message}`)
  if (result.status !== 0) throw new Error(`解压核心包失败：${String(result.stderr || result.status).trim()}`)
  if (!existsSync(join(dest, 'server.js')) || !existsSync(join(dest, 'package.json'))) {
    throw new Error('核心包里缺少 server.js 或 package.json')
  }
  ensurePosixShims(dest)
  return JSON.parse(readFileSync(join(dest, 'package.json'), 'utf8'))
}

export function stagingExists(dir, marker = 'server.js') {
  return Boolean(dir) && existsSync(join(dir, marker))
}

export function stagingStats(dir) {
  let files = 0
  let bytes = 0
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (entry.isFile()) {
        files += 1
        bytes += statSync(path).size
      }
    }
  }
  walk(dir)
  return { files, bytes }
}

function hasToolPkg(nodeModulesDir, tool) {
  return Boolean(nodeModulesDir) && existsSync(join(nodeModulesDir, tool, 'package.json'))
}

/**
 * 收集可用于补齐瘦身核心包 `node/node_modules/{npm,pnpm}` 的本地候选目录：
 * 1. 安装包内置核心（resources/core/node/node_modules，桌面安装版始终存在）；
 * 2. 同级备份/历史核心目录（current.bak-*、previous 或 SSH 远端旧版本目录，兼容旧版更新助手换入瘦身包）。
 */
export function discoverSiblingNodeModules(targetDir, { resourcesPath = process.resourcesPath } = {}) {
  const candidates = []
  if (resourcesPath) candidates.push(join(resourcesPath, 'core', 'node', 'node_modules'))
  if (targetDir) {
    const parent = dirname(targetDir)
    const selfName = basename(targetDir)
    if (parent && existsSync(parent)) {
      try {
        const siblings = readdirSync(parent, { withFileTypes: true })
          .filter((entry) => entry.isDirectory() && entry.name !== selfName)
          .map((entry) => {
            const nm = join(parent, entry.name, 'node', 'node_modules')
            let mtime = 0
            try { mtime = statSync(nm).mtimeMs } catch { return null }
            return { nm, mtime, priority: entry.name.startsWith('current.bak-') || entry.name === 'previous' ? 1 : 0 }
          })
          .filter(Boolean)
          .sort((a, b) => (b.priority - a.priority) || (b.mtime - a.mtime))
        for (const item of siblings) candidates.push(item.nm)
      } catch { /* 目录不可读时忽略 */ }
    }
  }
  return [...new Set(candidates)]
}

/** 检测桌面安装包是否已经在原地自带了 npm/pnpm 工具链（resources/node 或旧版 resources/core/node）。 */
export function hasInstallerBundledTools(resourcesPath = process.resourcesPath) {
  if (!resourcesPath) return false
  return hasToolPkg(join(resourcesPath, 'node', 'node_modules'), 'pnpm')
    || hasToolPkg(join(resourcesPath, 'core', 'node', 'node_modules'), 'pnpm')
}

/**
 * 瘦身版 `dsh-x-core` 不再携带 33 MB 的 `node/node_modules/{npm,pnpm}`：
 * - 桌面安装包已在 `resources/node`（或旧版 `resources/core/node`）原地自带工具链，无需重复拷贝进用户目录；
 * - 仅在没有安装包内置工具链（如极早期旧壳）且目标包含 `node/` 目录时，才从同级旧目录补齐。
 */
export function hydrateCoreNodeModules(targetDir, { sources = [], platform = process.platform, resourcesPath = process.resourcesPath } = {}) {
  if (!targetDir || hasInstallerBundledTools(resourcesPath) || !existsSync(join(targetDir, 'node'))) {
    return { hydrated: false, copied: [], source: '' }
  }
  const destRoot = join(targetDir, 'node', 'node_modules')
  const needed = ['pnpm', 'npm'].filter((tool) => !hasToolPkg(destRoot, tool))
  if (needed.length === 0) return { hydrated: false, copied: [], source: '' }

  const copied = []
  let firstSource = ''
  for (const rawSource of sources) {
    if (!rawSource || rawSource === destRoot || !existsSync(rawSource)) continue
    for (const tool of [...needed]) {
      if (copied.includes(tool) || !hasToolPkg(rawSource, tool)) continue
      try {
        mkdirSync(destRoot, { recursive: true })
        cpSync(join(rawSource, tool), join(destRoot, tool), { recursive: true, force: true })
        copied.push(tool)
        if (!firstSource) firstSource = rawSource
      } catch { /* 单源拷贝失败继续尝试下一个候选 */ }
    }
    if (copied.length === needed.length) break
  }
  if (copied.length > 0 && platform !== 'win32') ensurePosixShims(targetDir)
  return { hydrated: copied.length > 0, copied, source: firstSource }
}
