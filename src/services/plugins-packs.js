/**
 * 插件 CLI、依赖自愈、整合包来源 / 下载 / 市场索引与版本安装服务。
 *
 * 从 server.js 拆出：把 `dsh plugin …` 子进程封装（含 peer 404 / junction 断链回退）、
 * 整合包卡片载荷、市场索引、GitHub release 解析、inbox 下载/清理以及 `install(version)`
 * 收拢到独立服务模块，方便单独测试和复用。
 */
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, lstatSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import {
  cmpVer,
  currentRegistry,
  describeNpmFailure,
  fallbackRegistryFor,
  installVersionSpec,
  isMirrorStallOrNetworkFallbackError,
  isMirrorUnsyncedError,
  listPackage as defaultListPackage,
  parsePnpmProgress as defaultParsePnpmProgress,
  parseVer,
} from '../registry.js'
import { isExactVersion, VERSION_CHANNEL } from '../version.js'
import { DESKTOP_ENHANCE_ID, DESKTOP_ENHANCE_NAME, DESKTOP_PLUGINS } from '../desktop-plugins.js'
import { describeDiagnosticCommandFailure } from '../diagnostic-command-error.js'
import {
  bundleNameOf,
  dropRowDisables as defaultDropRowDisables,
  ensureBundleMounted,
  isValidGithubRef,
  isValidNpmPackageName,
  listPlugins,
  packageLooksLikeBundle,
  packageRowIds,
  parseGithubPluginSource,
  parseUnresolvedBundles,
  removeBundleMounted as defaultRemoveBundleMounted,
  resolveLocalPluginSpec,
} from '../plugins.js'
import { createMarketStatsReader, marketRepository } from '../pack-market.js'
import {
  MARKET_INDEX_URL,
  describeSource,
  localized,
  parsePackArchive,
  parsePackDir,
  parsePackSource,
  readPackState,
} from '../packs.js'
import { safeLaunchPresets, safeProfile, safeVersionInstallMethod, updateUrlCandidates } from '../settings.js'
import { netFetch as defaultNetFetch } from '../proxy.js'
import { RUNTIME_NODE, RUNTIME_NODE_ENV } from '../platform.js'
import { TEMPLATE_PROFILES } from './profiles.js'

/** 市场索引缓存时长：一次列表拉几百 KB，别每开一次页面就重下一遍。 */
export const PACK_MARKET_TTL = 10 * 60 * 1000
/** 检查过的包最多留多久（inbox 里的临时文件）。 */
export const PACK_INBOX_TTL = 6 * 60 * 60 * 1000
/** 下载上限：整合包只装清单与配置，超过这个量级的多半不是包（也免得把内存吃光）。 */
export const PACK_DOWNLOAD_LIMIT = 64 * 1024 * 1024

/** GitHub 接口的确定性回答：这类错误换镜像也没用，直接报出来。 */
const GITHUB_FINAL_RE = /找不到|还没有发布|限流/
const GITHUB_RATE_LIMITED = 'GitHub 接口限流了（匿名每小时 60 次）：过一会儿再试，或者直接把 release 里的 .dspack 链接贴进来'
const DEFAULT_GITHUB_RAW_BASE = 'https://raw.githubusercontent.com'
const DEFAULT_GITHUB_API_BASE = 'https://api.github.com'
/** 远端 package.json 体积上限：正常清单只有几 KB，设 1 MiB 防止恶意响应撑爆内存。 */
const MAX_REMOTE_MANIFEST_BYTES = 1024 * 1024
const DEFAULT_GITHUB_PLUGIN_TIMEOUT_MS = 15_000
const OFFICIAL_PLUGIN_RE = /^@deepseek-ai\//

/** 兼容检查的拒绝不是 pnpm 故障；保留原因，别引导用户绕过检查强装。 */
export function describePluginFailure(output, label, code) {
  const text = String(output || '').replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
  if (/\bpnpm(?:\.cmd)?['"]?\s+(?:was not found|is not recognized|不是内部|\uFFFD)/i.test(text)) {
    return '找不到 pnpm，插件尚未更新。请安装 pnpm 并加入 PATH，或使用完整 DSH-X 安装包，然后重启启动器。'
  }
  const incompatible = text.match(/Plugin\s+(\S+)\s+is incompatible with dsh\s+([^\s:]+):\s*peerDependencies\s*(\{[\s\S]*?\})/i)
  if (incompatible) {
    let required = []
    try {
      const peers = JSON.parse(incompatible[3])
      required = [...new Set(Object.entries(peers).filter(([name]) => name.startsWith('@deepseek-ai/')).map(([, spec]) => String(spec)))]
    } catch { /* 声明格式变化时仍显示拒绝原因，不退回只有退出码。 */ }
    return `${incompatible[1]} 与当前使用的 DSH ${incompatible[2]} 不兼容。\n${required.length ? `插件要求的 DSH 组件版本：${required.join('、')}。\n` : ''}请先在版本管理中安装兼容的 DSH；如果此配置正在运行旧版，请停止旧版后再更新插件。`
  }
  const npmReason = describeNpmFailure(text)
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  const reasons = lines.filter((line) => /ERR_PNPM_|\bdsh:\s*(?:error|installation rejected|failed|cannot|could not)|\b(?:Error|EACCES|EPERM|ENOSPC|ECONNRESET|ETIMEDOUT|ENOTFOUND)\b/i.test(line))
    .filter((line) => !/plugin command failed; diagnostics:|nothing was installed|to accept the risk|--accept-risk/i.test(line))
  const reason = (npmReason || reasons.slice(0, 3).join('\n') || lines.filter((line) => !/plugin command failed; diagnostics:|nothing was installed|--accept-risk|^Progress:/i.test(line)).slice(-3).join('\n')).slice(0, 3000)
  return reason ? `${label} 失败\n${reason}` : `${label} 失败（退出码 ${code}，命令未提供具体原因；请查看日志）`
}

/** 同一条子进程流可能混有 Node 的 UTF-8 和 cmd 的 GBK；逐行辨认，保留原始中文原因。 */
export function decodeProcessOutput(bytes, platform = process.platform) {
  if (typeof bytes === 'string') return bytes
  if (!bytes) return ''
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
  catch { return platform === 'win32' ? new TextDecoder('gb18030').decode(bytes) : Buffer.from(bytes).toString('utf8') }
}

/**
 * 这个失败像是 pnpm 装 peer 撞出来的吗——只有这类才值得换掉 auto-install-peers 重试。
 * 插件声明的 @deepseek-ai/* peer 在 registry 上只有预发布版，pnpm 自动装 peer 会求交
 * 失败或 404。
 */
export function looksLikePeerFailure(text) {
  if (/installation rejected|incompatible with dsh|与当前使用的 DSH .*不兼容/i.test(String(text || ''))) return false
  return /ERR_PNPM_NO_MATCHING_VERSION|ERR_PNPM_PEER_DEP|auto-install-peers|peer dep|no matching version|404 Not Found/i.test(String(text || ''))
}

/**
 * 失败像是「这台机器读不了 junction」吗。
 *
 * 有用户的机器上 pnpm 报告装完了、却在回读自己刚建的 junction 时崩掉，报
 * `UNKNOWN: unknown error, open ...node_modules\<pkg>\package.json`，退出码 -4094
 * （libuv 的 UV_UNKNOWN，意思是碰到了一个它没有映射的 Win32 错误码）。
 */
export function looksLikeLinkFailure(text) {
  return /unknown error/i.test(String(text || '')) && /node_modules/i.test(String(text || ''))
}

/**
 * 清掉 node_modules 里悬空的链接（断链），返回清掉的数量。
 *
 * Windows 上 pnpm 用 junction 把 node_modules 里的包指到 .pnpm，目标被删后链接悬空会触发
 * Win32 UV_UNKNOWN（-4094）。只摘链接本身，不动目标。
 */
export function pruneDanglingLinks(dir, depth = 1) {
  let removed = 0
  let entries = []
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return 0
  }
  for (const entry of entries) {
    const path = join(dir, entry.name)
    let isLink = false
    try {
      isLink = lstatSync(path).isSymbolicLink()
    } catch {
      continue
    }
    if (!isLink) {
      // 带 scope 的包（@local/dsh-preset-advisor 这种）在 scope 目录里，只扫一层会漏掉，
      // 而悬空的恰恰常出现在那儿：dsh 报 cannot resolve 的正是它们。
      if (depth > 0 && entry.name.startsWith('@') && entry.isDirectory()) {
        removed += pruneDanglingLinks(path, depth - 1)
      }
      continue
    }
    try {
      statSync(path)          // 能 stat 到说明链接是通的
      continue
    } catch {
      try {
        unlinkSync(path)
        removed += 1
      } catch { /* 摘不掉就算了，别把安装本身搞挂 */ }
    }
  }
  return removed
}

/**
 * 网络失败的说明：undici 只会给一句 `fetch failed`，真正的原因藏在 error.cause 里。
 * 把域名、原因和出路都写进错误里，页面直接显示给用户看。
 */
export function describeFetchError(error, url = '') {
  if (error?.proxyError) {
    return `走代理没通（${describeFetchError(error.proxyError, error.proxyUrl || '')}），直连也没通`
  }
  const cause = error?.cause
  const code = String(cause?.code || cause?.errno || '').toUpperCase()
  const causeMessage = String(cause?.message || '')
  const host = (() => {
    try {
      return new URL(String(url)).host
    } catch {
      return ''
    }
  })()
  if (code === 'ENOENT' || code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    return `${host || '域名'} 解析不出来（DNS 返回了空地址，通常是 DNS 被污染）`
  }
  if (['ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET', 'UND_ERR_HEADERS_TIMEOUT'].includes(code)) {
    return `连不上 ${host || '目标'}（${code}）`
  }
  if (/certificate|self.signed|CERT_|TLS|SSL/i.test(causeMessage)) {
    return `${host || '目标'} 的证书校验不过（${causeMessage}）`
  }
  const detail = error?.message || '请求失败'
  return `${host ? `${host}：` : ''}${detail}${code ? `（${code}）` : ''}`
}

/** 一个 release 里的整合包资产：.dspack 优先，其次 .zip（生态里的发布约定）；没有就是 null。 */
export function packAssetOf(payload) {
  const assets = Array.isArray(payload?.assets) ? payload.assets : []
  return assets.find((item) => /\.dspack$/i.test(item.name)) || assets.find((item) => /\.zip$/i.test(item.name)) || null
}

/** 一个 release → 要下载的包和它的来源信息（tag、是不是预发布）。 */
export function githubReleasePack(repo, payload, label) {
  const asset = packAssetOf(payload)
  if (!asset) {
    const assets = Array.isArray(payload?.assets) ? payload.assets : []
    throw new Error(`${label} release 里没有 .dspack/.zip 资产${assets.length ? `（只有 ${assets.map((item) => item.name).join('、')}）` : ''}`)
  }
  return { url: asset.browser_download_url, name: asset.name, size: asset.size, sha256: '', version: payload.tag_name || '', prerelease: payload.prerelease === true, repo }
}

function encodeGithubRefPath(ref) {
  return String(ref).split('/').map(encodeURIComponent).join('/')
}

function githubPluginCandidates(url, updateSource) {
  // 只有真实 GitHub 域名才按下载源套镜像前缀；单测或自定义回环地址保持直连
  if (/^https:\/\/(?:raw\.githubusercontent\.com|api\.github\.com)\//i.test(url)) {
    return updateUrlCandidates(url, updateSource)
  }
  return [url]
}

async function readBoundedResponseText(res, maxBytes, label) {
  const declared = Number(res.headers?.get?.('content-length')) || 0
  if (declared > maxBytes) {
    const err = new Error(`${label} 体积异常（超过 ${Math.round(maxBytes / 1024)} KB），已拒绝解析`)
    err.fatal = true
    throw err
  }
  if (res.body && typeof res.body[Symbol.asyncIterator] === 'function') {
    const chunks = []
    let total = 0
    for await (const chunk of res.body) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      total += buf.length
      if (total > maxBytes) {
        const err = new Error(`${label} 体积异常（超过 ${Math.round(maxBytes / 1024)} KB），已拒绝解析`)
        err.fatal = true
        throw err
      }
      chunks.push(buf)
    }
    return Buffer.concat(chunks).toString('utf8')
  }
  const text = await res.text()
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    const err = new Error(`${label} 体积异常（超过 ${Math.round(maxBytes / 1024)} KB），已拒绝解析`)
    err.fatal = true
    throw err
  }
  return text
}

async function fetchGithubText(url, { fetcher, updateSource, headers, timeoutMs, maxBytes, label }) {
  const candidates = githubPluginCandidates(url, updateSource)
  let lastError = null
  let lastUrl = url
  for (const candidate of candidates) {
    lastUrl = candidate
    try {
      const res = await fetcher(candidate, {
        headers,
        redirect: 'follow',
        signal: AbortSignal.timeout(timeoutMs),
      })
      // 404 / 403 / 429 属于确定性响应，换镜像也无济于事，立即返回给调用方决策
      if (res.status === 404 || res.status === 403 || res.status === 429) {
        return { ok: false, status: res.status, text: '', url: candidate, error: null }
      }
      if (!res.ok) {
        lastError = new Error(`HTTP ${res.status}`)
        continue
      }
      const text = await readBoundedResponseText(res, maxBytes, label)
      return { ok: true, status: res.status, text, url: candidate, error: null }
    } catch (error) {
      if (error?.fatal) throw error
      lastError = error
    }
  }
  return { ok: false, status: 0, text: '', url: lastUrl, error: lastError }
}

async function lookupPublishedNpmVersion(pkgName, { listPackageFn, registryBaseUrl, fetcher, useCustomFetcher, timeoutMs }) {
  if (typeof listPackageFn === 'function') {
    const found = await listPackageFn(pkgName, { force: true })
    const wanted = found?.tags?.latest || found?.versions?.[0] || ''
    return typeof wanted === 'string' && isExactVersion(wanted) ? wanted : ''
  }
  // 单测注入了 fetcher 或 registryBaseUrl 时直接发一次请求，避免 defaultListPackage 4 次重试拖慢离线用例；
  // 未显式指定 registryBaseUrl 且当前为镜像源时，镜像 404/失败自动回退官方源再查一次。
  if (registryBaseUrl || useCustomFetcher) {
    const primary = (registryBaseUrl || currentRegistry()).replace(/\/+$/, '')
    const fallback = registryBaseUrl ? '' : fallbackRegistryFor(primary)
    const candidates = fallback ? [primary, fallback] : [primary]
    for (const base of candidates) {
      const url = `${base}/${pkgName.replace('/', '%2f')}`
      try {
        const res = await fetcher(url, {
          headers: { accept: 'application/vnd.npm.install-v1+json, application/json', 'user-agent': 'dsh-x' },
          signal: AbortSignal.timeout(timeoutMs),
        })
        if (!res.ok) continue
        const meta = await res.json()
        const tags = meta?.['dist-tags'] || {}
        const versions = Object.keys(meta?.versions || {}).sort((a, b) => {
          const left = parseVer(a)
          const right = parseVer(b)
          if (!left || !right) return 0
          return cmpVer(right, left)
        })
        const wanted = tags.latest || versions[0] || ''
        if (typeof wanted === 'string' && isExactVersion(wanted)) return wanted
        return ''
      } catch {
        // 镜像源请求异常时继续尝试官方源；全部失败后由调用方回退到 GitHub 仓库坐标
      }
    }
    return ''
  }
  const found = await defaultListPackage(pkgName, { force: true })
  const wanted = found?.tags?.latest || found?.versions?.[0] || ''
  return typeof wanted === 'string' && isExactVersion(wanted) ? wanted : ''
}

/**
 * 将 GitHub 仓库链接或 `owner/repo` 简写解析为可直接安装的插件坐标（#121）。
 *
 * 为什么要先拉取 package.json 再查 npm：
 * - 实例清单 `dependencies` 必须以真实 npm 包名为键，用户只贴 GitHub 链接时系统不知道包名；
 * - 优先查已配置的 npm 源：若该插件已发 npm，安装精确版本号更稳定、能走国内镜像且后续支持自动检查更新；
 * - 若未发 npm（或用户显式指定了 `/tree/<分支>` / `#ref` / `github:`），则安全回退到
 *   `${pkg.name}@github:${owner}/${repo}[#ref]`（实例清单）与 `github:${owner}/${repo}[#ref]`（pnpm add）。
 *
 * 不是 GitHub 源时返回 null，交给既有 npm / 本地路径逻辑处理。
 */
export async function resolveGithubPluginSpec(input, options = {}) {
  const parsed = parseGithubPluginSource(input)
  if (!parsed) return null

  const {
    fetcher = defaultNetFetch,
    rawBaseUrl = process.env.DSH_GITHUB_RAW_BASE || DEFAULT_GITHUB_RAW_BASE,
    apiBaseUrl = process.env.DSH_GITHUB_API_BASE || DEFAULT_GITHUB_API_BASE,
    registryBaseUrl = '',
    listPackage: listPackageFn = null,
    updateSource = 'direct',
    timeoutMs = DEFAULT_GITHUB_PLUGIN_TIMEOUT_MS,
    proxyHint = '',
    formatFetchError = describeFetchError,
    log = () => {},
  } = options

  const useCustomFetcher = Object.hasOwn(options, 'fetcher') && options.fetcher !== defaultNetFetch
  const rawBase = String(rawBaseUrl || DEFAULT_GITHUB_RAW_BASE).replace(/\/+$/, '')
  const apiBase = String(apiBaseUrl || DEFAULT_GITHUB_API_BASE).replace(/\/+$/, '')
  const { owner, repo, ref, explicitGithub } = parsed
  const slug = `${owner}/${repo}`
  const rawHeaders = { 'user-agent': 'dsh-x', accept: 'application/json, text/plain' }
  const apiHeaders = { 'user-agent': 'dsh-x', accept: 'application/vnd.github+json' }

  const fetchPackageOnBranch = (branch) => fetchGithubText(
    `${rawBase}/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${encodeGithubRefPath(branch)}/package.json`,
    { fetcher, updateSource, headers: rawHeaders, timeoutMs, maxBytes: MAX_REMOTE_MANIFEST_BYTES, label: `${slug} 的 package.json` },
  )

  let rawText = ''
  let fetchedBranch = ''

  if (ref) {
    const attempt = await fetchPackageOnBranch(ref)
    if (attempt.ok) {
      rawText = attempt.text
      fetchedBranch = ref
    } else if (attempt.status === 404) {
      throw new Error(`在 GitHub 仓库 ${slug} 的分支或标签「${ref}」中找不到 package.json，请确认仓库公开、分支名正确且根目录包含 package.json`)
    } else if (attempt.status === 403 || attempt.status === 429) {
      throw new Error(`访问 GitHub 获取 ${slug} 的 package.json 受限（HTTP ${attempt.status}），请稍后重试或检查代理设置`)
    } else {
      throw new Error(`无法访问 GitHub 获取 ${slug} 的 package.json（${formatFetchError(attempt.error, attempt.url)}）${proxyHint}，请检查网络或代理设置`)
    }
  } else {
    // 优先直查 main / master raw 地址：避免无谓消耗匿名 GitHub API 每小时 60 次配额
    let networkFailure = null
    for (const branch of ['main', 'master']) {
      const attempt = await fetchPackageOnBranch(branch)
      if (attempt.ok) {
        rawText = attempt.text
        fetchedBranch = branch
        break
      }
      if (attempt.status === 404) continue
      if (attempt.status === 403 || attempt.status === 429) {
        throw new Error(`访问 GitHub 获取 ${slug} 的 package.json 受限（HTTP ${attempt.status}），请稍后重试或检查代理设置`)
      }
      // 网络不通时直接报错，不再白等多次超时
      networkFailure = attempt
      break
    }

    if (!rawText && networkFailure) {
      throw new Error(`无法访问 GitHub 获取 ${slug} 的 package.json（${formatFetchError(networkFailure.error, networkFailure.url)}）${proxyHint}，请检查网络或代理设置`)
    }

    // main / master 都是 404 时再查 GitHub API：区分「仓库不存在」「默认分支不是 main/master」「根目录无 package.json」
    if (!rawText) {
      const meta = await fetchGithubText(
        `${apiBase}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
        { fetcher, updateSource, headers: apiHeaders, timeoutMs, maxBytes: MAX_REMOTE_MANIFEST_BYTES, label: `${slug} 仓库信息` },
      )
      if (meta.status === 404) {
        throw new Error(`找不到 GitHub 仓库 ${slug}，请确认地址正确且仓库为公开仓库`)
      }
      if (meta.status === 403 || meta.status === 429) {
        throw new Error(`GitHub 仓库 ${slug} 的 main / master 分支均未找到 package.json，且 GitHub API 访问受限（HTTP ${meta.status}）；若默认分支不同，请粘贴包含 /tree/<分支名> 的完整链接`)
      }
      if (!meta.ok) {
        throw new Error(`无法访问 GitHub 获取 ${slug} 的仓库信息（${formatFetchError(meta.error, meta.url)}）${proxyHint}，请检查网络或代理设置`)
      }
      let repoInfo = null
      try {
        repoInfo = JSON.parse(meta.text)
      } catch {
        throw new Error(`读取 GitHub 仓库 ${slug} 的元数据失败：返回内容不是有效 JSON`)
      }
      const defaultBranch = typeof repoInfo?.default_branch === 'string' ? repoInfo.default_branch.trim() : ''
      if (!defaultBranch || !isValidGithubRef(defaultBranch)) {
        throw new Error(`GitHub 仓库 ${slug} 根目录没有 package.json，无法作为 DSH 插件安装`)
      }
      if (defaultBranch === 'main' || defaultBranch === 'master') {
        throw new Error(`GitHub 仓库 ${slug}（默认分支 ${defaultBranch}）根目录没有 package.json，无法作为 DSH 插件安装`)
      }
      const fallback = await fetchPackageOnBranch(defaultBranch)
      if (fallback.ok) {
        rawText = fallback.text
        fetchedBranch = defaultBranch
      } else if (fallback.status === 404) {
        throw new Error(`GitHub 仓库 ${slug}（默认分支 ${defaultBranch}）根目录没有 package.json，无法作为 DSH 插件安装`)
      } else {
        throw new Error(`无法访问 GitHub 获取 ${slug} 的 package.json（${formatFetchError(fallback.error, fallback.url)}）${proxyHint}，请检查网络或代理设置`)
      }
    }
  }

  let manifest
  try {
    manifest = JSON.parse(rawText)
  } catch {
    throw new Error(`GitHub 仓库 ${slug} 的 package.json 格式无效，无法解析插件包名`)
  }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error(`GitHub 仓库 ${slug} 的 package.json 格式无效，无法解析插件包名`)
  }

  const rawName = typeof manifest.name === 'string' ? manifest.name.trim() : ''
  if (!rawName) {
    throw new Error(`GitHub 仓库 ${slug} 的 package.json 缺少有效的 name 字段，无法识别插件包名`)
  }
  if (!isValidNpmPackageName(rawName)) {
    throw new Error(`GitHub 仓库 ${slug} 的 package.json 中包名「${rawName.slice(0, 64)}」不符合 npm 包名规范，已拒绝安装`)
  }
  if (OFFICIAL_PLUGIN_RE.test(rawName)) {
    throw new Error(`官方组件（${rawName}）随 DSH 安装，不能单独添加`)
  }

  let version = ''
  let source = 'github'
  // 只有未显式指定分支/标签且非 github:/git+ 协议时才优先匹配 npm 源；显式分支或 github: 保持从仓库安装
  if (!ref && !explicitGithub) {
    try {
      const published = await lookupPublishedNpmVersion(rawName, {
        listPackageFn,
        registryBaseUrl,
        fetcher,
        useCustomFetcher,
        timeoutMs,
      })
      if (published) {
        version = published
        source = 'npm'
      }
    } catch {
      // npm 源查不到或未发布时静默回退到 GitHub 仓库坐标
    }
  }

  const githubCoord = `github:${slug}${ref ? `#${ref}` : ''}`
  const envSpec = source === 'npm' ? `${rawName}@${version}` : `${rawName}@${githubCoord}`
  const installCoord = source === 'npm' ? `${rawName}@${version}` : githubCoord
  log(source === 'npm'
    ? `已将 GitHub 仓库 ${slug} 解析为 npm 插件 ${rawName}@${version}`
    : `已将 GitHub 仓库 ${slug}${ref ? `#${ref}` : ''} 解析为 ${rawName}@${githubCoord}`)

  return {
    kind: 'github',
    owner,
    repo,
    ref,
    branch: fetchedBranch,
    name: rawName,
    version,
    packageVersion: typeof manifest.version === 'string' ? manifest.version.trim() : '',
    description: typeof manifest.description === 'string' ? manifest.description.trim() : '',
    source,
    spec: envSpec,
    envSpec,
    installSpec: installCoord,
  }
}

export function createPluginsPacksService(deps) {
  const {
    root,
    pkg = '@deepseek-ai/dsh',
    getDataDir,
    getLang = () => 'zh',
    getProfileName = () => 'web',
    getUpdateSource = () => 'official',
    getPluginBusy = () => false,
    setPluginBusy = () => {},
    getPluginProgressName = () => '',
    setPluginProgressName = () => {},
    getPluginProgressProfile = () => '',
    setPluginProgressProfile = () => {},
    beginPluginProgress = (name, profile) => {
      setPluginProgressName(name)
      setPluginProgressProfile(profile)
      emitPluginProgress({ phase: 'resolve' })
    },
    endPluginProgress = () => {
      setPluginProgressName('')
      setPluginProgressProfile('')
      emitPluginProgress(null)
    },
    emitPluginProgress = () => {},
    getPackProgress = () => null,
    setPackProgress = () => {},
    getPackProgressName = () => '',
    getInstalling = () => null,
    setInstalling = () => {},
    setInstallProgress = () => {},
    getOptimizingVersion = () => null,
    getLastFailure = () => null,
    cliBlockedProfiles = new Set(['desktop']),
    noisyLogRe = /^$/,
    getSecretValues = () => [],
    launchScope,
    homeDir,
    defaultHome,
    profileDirOf,
    profileDependencies,
    ensureProfileNpmrc,
    ensureProfileAlias,
    preferredPnpmDir,
    binPath,
    versionDir,
    dshEnv,
    spawnDsh,
    redact = (line) => line,
    safeVersion,
    safeSpec,
    loadConfig,
    saveConfig,
    listedVersions,
    resolvePresetVersion,
    liveInstanceList,
    listProfiles,
    packDataDir,
    pruneVersions,
    emit = () => {},
    emitState = async () => {},
    pushLog = () => {},
    loadSettingsSync,
    proxyHint = () => '',
    formatFetchError = describeFetchError,
    parsePnpmProgress = defaultParsePnpmProgress,
    unmountPluginBundle = (dir, name) => defaultRemoveBundleMounted(dir, [name]),
    dropStaleRowDisables = (dir, stale) => defaultDropRowDisables(dir, stale),
    desktopEnhanceRecord = () => ({
      name: DESKTOP_ENHANCE_ID,
      displayName: DESKTOP_ENHANCE_NAME,
      version: '',
      bundles: DESKTOP_PLUGINS.map((plugin) => plugin.name),
      dependencies: Object.fromEntries(DESKTOP_PLUGINS.map((plugin) => [plugin.name, plugin.spec])),
      synthetic: true,
    }),
    isDesktopEnhanceSelector = (selector) => selector?.pack === DESKTOP_ENHANCE_ID,
    netFetch = defaultNetFetch,
    fetchPackCandidate = async (candidate) => netFetch(candidate, { redirect: 'follow' }),
    fetchGithubApi = async (candidate) => netFetch(candidate, { headers: { accept: 'application/vnd.github+json', 'user-agent': 'dsh-x' } }),
    throwMarketLoadError = (detail) => { throw new Error(`读实例市场失败：${detail}`) },
    installSpecFn,
    // 版本安装默认走 pnpm 优先 + npm 回退；旧注入名 installSpecFn 仍兼容（老测试/离线替身）
    installVersionSpecFn = installSpecFn || installVersionSpec,
    resolveGithubPluginSpecFn = resolveGithubPluginSpec,
    currentRegistry: getCurrentRegistry = currentRegistry,
    onPnpmStoreOrphaned = null,
    forgetVersionStats = null,
  } = deps

  let packsMarketCache = { at: 0, data: null }
  const readMarketStats = createMarketStatsReader({ fetchRepo: netFetch })

  /**
   * 跑一次单次 `dsh plugin …` 子进程（透传给 pnpm），支持通过 `options.registry` 覆盖本次下载源。
   */
  async function execPluginCommand(ver, args, label, options = {}) {
    if (getOptimizingVersion() === ver) throw new Error('正在优化此版本的依赖，请稍后再试')
    const profile = options.profile || getProfileName()
    const onProgress = options.onProgress || emitPluginProgress
    // 保留名（desktop）：CLI 会拒，改用同一份目录的别名（见 ensureProfileAlias）
    const cliProfile = !options.lockedDiagnosticTarget && cliBlockedProfiles.has(profile.toLowerCase()) ? ensureProfileAlias(profile) : ''
    // 先按这份 profile 记的 store 挑 pnpm（#12）：挑得出来就用它，挑不出来按老规矩「系统优先」
    const pnpmDir = await preferredPnpmDir(profile).catch(() => '')
    const overrideRegistry = typeof options.registry === 'string' ? options.registry.trim() : ''
    pushLog(`插件命令使用 DSH ${ver} · 配置 ${profile}${overrideRegistry ? ` · 源 ${overrideRegistry}` : ''}`)
    return new Promise((resolve, reject) => {
      const target = options.lockedDiagnosticTarget
      if (target && (homeDir() !== target.home || target.profile !== profile || target.version !== ver || binPath(ver) !== target.harnessEntry || args.length !== 2 || args[0] !== 'remove')) {
        reject(new Error('诊断卸载的目标身份不一致。'))
        return
      }
      const primaryHasFallback = !overrideRegistry && !target && String(args?.[0] || '') !== 'remove'
        && Boolean(fallbackRegistryFor(getCurrentRegistry()))
      const fetchTimeoutEnv = {
        ...(!process.env.npm_config_fetch_timeout ? { npm_config_fetch_timeout: primaryHasFallback ? '20000' : '30000' } : {}),
        ...(!process.env.npm_config_fetch_retries ? { npm_config_fetch_retries: primaryHasFallback ? '1' : '2' } : {}),
        ...(!process.env.npm_config_fetch_retry_mintimeout ? { npm_config_fetch_retry_mintimeout: '2000' } : {}),
        ...(!process.env.npm_config_fetch_retry_maxtimeout ? { npm_config_fetch_retry_maxtimeout: '10000' } : {}),
      }
      const spawnOptions = overrideRegistry
        ? { profile, pnpmDir, registry: overrideRegistry, env: { ...fetchTimeoutEnv, npm_config_registry: overrideRegistry } }
        : { profile, pnpmDir, env: fetchTimeoutEnv }
      const child = target
        ? spawn(RUNTIME_NODE, [join(root, 'repair-uninstall.mjs'), target.harnessEntry, target.home, profile, args[1]], {
            cwd: profileDirOf(profile),
            env: { ...dshEnv(ver, spawnOptions), ...RUNTIME_NODE_ENV },
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe'],
          })
        : spawnDsh(ver, ['plugin', '--profile', cliProfile || profile, ...args], '', spawnOptions)
      // 留一份输出尾巴挂在错误上：只报退出码的话调用方没法判断是哪种失败，只能瞎猜着重试
      const tail = []
      // 兼容拒绝常在输出开头；尾部可能只剩诊断文件路径，另留有界的首段用于解释原因。
      let diagnostics = ''
      // pnpm 的进度：装插件可能几十秒，页面要有条能动的进度条，别只留一句「正在更新…」
      const progressState = { resolved: 0, reused: 0, downloaded: 0, added: 0, total: 0 }
      const keepLine = (line) => {
        const text = redact(line, getSecretValues())
        if (!text.trim()) return
        if (diagnostics.length < 64 * 1024) diagnostics += `${text}\n`.slice(0, 64 * 1024 - diagnostics.length)
        tail.push(text)
        if (tail.length > 40) tail.shift()
        pushLog(`[plugin] ${text}`)
        const progress = parsePnpmProgress(text, progressState)
        if (progress) onProgress(progress)
      }
      // 两条流按字节拼完整行后再解码；Windows cmd 的本地编码不能直接当 UTF-8 读。
      const pending = { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }
      for (const name of ['stdout', 'stderr']) {
        child[name].on('data', (chunk) => {
          const bytes = Buffer.concat([pending[name], chunk])
          let start = 0
          for (let i = 0; i < bytes.length; i += 1) {
            if (bytes[i] !== 10 && bytes[i] !== 13) continue
            keepLine(decodeProcessOutput(bytes.subarray(start, i)))
            start = i + 1
          }
          pending[name] = bytes.subarray(start)
        })
      }
      child.on('error', reject)
      child.on('close', (code) => {
        for (const line of Object.values(pending)) keepLine(decodeProcessOutput(line))
        if (code === 0) resolve()
        else {
          const describeFailure = target ? describeDiagnosticCommandFailure : describePluginFailure
          const error = new Error(describeFailure(`${diagnostics}\n${tail.join('\n')}`, label, code))
          error.tail = tail.slice(-40)
          reject(error)
        }
      })
    })
  }

  /**
   * 跑一条 `dsh plugin …`（透传给 pnpm），输出进日志。
   * 当配置为镜像源且命令因镜像未同步（notarget / 404 / ERR_PNPM_NO_MATCHING_VERSION 等）失败时，
   * 自动切到官方源重试一次，避免刚发布的插件或官方组件因镜像滞后而整条安装失败。
   */
  async function runPluginCommand(ver, args, label, options = {}) {
    try {
      return await execPluginCommand(ver, args, label, options)
    } catch (error) {
      const verb = String(args?.[0] || '')
      const canFallback = !options.lockedDiagnosticTarget && !options.registry && verb !== 'remove'
      const fallback = canFallback ? fallbackRegistryFor(getCurrentRegistry()) : ''
      const unsynced = isMirrorUnsyncedError(error)
      const stalledOrNetwork = !unsynced && isMirrorStallOrNetworkFallbackError(error)
      if (!fallback || (!unsynced && !stalledOrNetwork)) throw error
      const log = options.log || pushLog
      log(unsynced
        ? `镜像源尚未同步完整版本或依赖，自动回退官方源 ${fallback} 重试（${label}）…`
        : `镜像源响应超时或连接卡顿，自动回退官方源 ${fallback} 重试（${label}）…`)
      try {
        return await execPluginCommand(ver, args, label, { ...options, registry: fallback })
      } catch (fallbackError) {
        const detail = fallbackError instanceof Error ? fallbackError.message : String(fallbackError)
        const prefix = unsynced ? '镜像源未同步' : '镜像源响应超时或卡顿'
        const wrapped = new Error(`${prefix}，已自动回退官方源（${fallback}）重试仍失败：\n${detail}`, { cause: fallbackError })
        wrapped.tail = Array.isArray(fallbackError?.tail) && fallbackError.tail.length ? fallbackError.tail : error?.tail
        // 保留镜像首次报错，防止官方源因超时等网络失败覆盖了真正的 peer 依赖提示
        wrapped.primaryError = error
        throw wrapped
      }
    }
  }

  /**
   * 让 pnpm 彻底不用链接：包平铺成真实目录、从存库复制而不是硬链。
   * 只在真撞上读不了 junction 的机器时才写，别去动本来正常的机器。
   */
  async function useHoistedLinker(profile = getProfileName()) {
    const file = join(homeDir(), 'profiles', profile, '.npmrc')
    let text = ''
    try {
      text = await readFile(file, 'utf8')
    } catch {
      text = ''
    }
    if (/(^|\n)node-linker\s*=/.test(text)) return false
    const head = text && !text.endsWith('\n') ? `${text}\n` : text
    await writeFile(file, `${head}node-linker=hoisted\npackage-import-method=copy\n`)
    return true
  }

  /** 绑定当前代理、下载源和日志通道解析 GitHub 插件链接 / owner/repo 简写。 */
  async function resolveGithubPlugin(input, options = {}) {
    return resolveGithubPluginSpecFn(input, {
      fetcher: netFetch,
      updateSource: getUpdateSource(),
      proxyHint: proxyHint(),
      formatFetchError,
      log: pushLog,
      ...options,
    })
  }

  /**
   * 解析用户输入的插件源（GitHub 链接 / owner/repo / 裸本地路径）：
   * - 是 GitHub 源时自动查 package.json + npm 源，返回结构化解析结果；
   * - allowLocalBare 为真且是未带 pkg@ 前缀的本地目录或 .tgz 路径时提取 package.json 包名；
   * - 常规 npm 包名或已带 `pkg@spec` 坐标返回 null，交由既有逻辑继续处理。
   */
  async function resolvePluginInput(input, { allowLocalBare = true, ...options } = {}) {
    const github = await resolveGithubPlugin(input, options)
    if (github) return github
    if (allowLocalBare) {
      const local = resolveLocalPluginSpec(input)
      if (local) return local
    }
    return null
  }

  async function addPlugin(version, spec, { profile = getProfileName() } = {}) {
    profile = safeProfile(profile)
    const ver = safeVersion(version)
    const parsedGithub = parseGithubPluginSource(spec)
    if (!parsedGithub) safeSpec(spec)
    if (getPluginBusy()) throw new Error('正在安装插件')
    if (!existsSync(binPath(ver))) throw new Error('找不到官方入口 lib/bin.js')
    // 直接传入 GitHub 网页链接或 owner/repo 时自动解析；已是 github:owner/repo 坐标的跳过重复请求
    const resolved = parsedGithub && !parsedGithub.explicitGithub ? await resolveGithubPlugin(spec) : null
    const pkgSpec = safeSpec(resolved ? resolved.installSpec : spec)

    setPluginBusy(true)
    beginPluginProgress(pkgSpec, profile)
    await mkdir(homeDir(), { recursive: true })
    await ensureProfileNpmrc(profile)
    const dir = profileDirOf(profile)
    // git / 本地目录的 spec 里没有包名，装完只能靠依赖清单的增量认出来。
    const before = new Set(Object.keys(profileDependencies(dir)))
    const broken = pruneDanglingLinks(join(dir, 'node_modules'))
    if (broken) pushLog(`先清理了 ${broken} 个悬空的链接（断链会让安装报 unknown error）`)
    pushLog(`安装插件 ${pkgSpec} 到配置 ${profile}`)
    try {
      try {
        await runPluginCommand(ver, ['add', '-w', pkgSpec], `dsh plugin add ${pkgSpec}`, { profile })
      } catch (error) {
        const primaryText = error?.primaryError
          ? `\n${error.primaryError instanceof Error ? error.primaryError.message : error.primaryError}\n${(error.primaryError?.tail || []).join('\n')}`
          : ''
        const text = `${error instanceof Error ? error.message : error}\n${(error?.tail || []).join('\n')}${primaryText}`
        if (looksLikePeerFailure(text)) {
          // 插件声明的 @deepseek-ai/* peer 多为运行时注入、registry 上只有 prerelease，
          // pnpm 自动装 peer 会 404；关掉它重试一次（与插件市场同款做法）
          pushLog(`${error instanceof Error ? error.message : error}；改用不自动装 peer 重试`)
          await runPluginCommand(ver, ['add', '-w', pkgSpec, '--config.auto-install-peers=false'], `dsh plugin add ${pkgSpec}`, { profile })
        } else if (looksLikeLinkFailure(text) && await useHoistedLinker(profile)) {
          // 这台机器读不了 junction（见 looksLikeLinkFailure 的说明）。让 pnpm 不用任何
          // 链接重来一次——有用户的机器上正是这两行解决了问题。
          pushLog('这台机器读不了目录链接，改用真实目录（node-linker=hoisted）重试')
          const again = pruneDanglingLinks(join(profileDirOf(profile), 'node_modules'))
          if (again) pushLog(`先清理了 ${again} 个悬空的链接`)
          await runPluginCommand(ver, ['add', '-w', pkgSpec], `dsh plugin add ${pkgSpec}`, { profile })
        } else {
          // 认不出原因就不硬试：装不上就装不上，报出来让人看。
          throw error
        }
      }
      // 0.2.x 的 dsh plugin add 是纯 pnpm 透传、不再写挂载清单（0.1.x 会写）：
      // 启动器接管这一步，不补的话插件在 dsh 里永远是关闭状态。
      const guessed = bundleNameOf(pkgSpec) || resolved?.name || ''
      const after = profileDependencies(dir)
      const targets = guessed
        ? (Object.hasOwn(after, guessed) ? [guessed] : [])
        : Object.keys(after).filter((name) => !before.has(name))
      if (guessed && !targets.length) pushLog(`${guessed} 没有出现在依赖清单里，未写入 dsh.profile.bundles`)
      for (const name of targets) {
        if (!packageLooksLikeBundle(dir, name)) {
          pushLog(`${name} 不是可挂载的 bundle，未写入 dsh.profile.bundles`)
          continue
        }
        const mounted = ensureBundleMounted(dir, name)
        if (mounted.ok && mounted.changed) pushLog(`已挂载 ${mounted.name}（写入 ${profile} 的 dsh.profile.bundles）`)
        else if (!mounted.ok) pushLog(`挂载 ${pkgSpec} 没做成：${mounted.reason}`)
      }
      if (!guessed && !targets.length) pushLog(`无法从 ${pkgSpec} 判断包名，未自动挂载；插件没生效时请在 dsh 里手动启用`)
      pushLog(`${pkgSpec} 已在配置 ${profile} 里`)
    } finally {
      setPluginBusy(false)
      endPluginProgress()
    }
  }

  /**
   * 从 profile 卸载一个插件包：先 `dsh plugin remove`，再从 `dsh.profile.bundles` 摘掉，
   * 最后清掉 `cordis.patch.yml` 里没被其它已装插件共用的 `disabled: true`。
   */
  async function removePlugin(version, name, { profile = getProfileName() } = {}) {
    profile = safeProfile(profile)
    const ver = safeVersion(version)
    if (getPluginBusy()) throw new Error('正在安装或卸载插件')
    if (!existsSync(binPath(ver))) throw new Error('找不到官方入口 lib/bin.js')
    const dir = profileDirOf(profile)
    const ids = packageRowIds(dir, name)
    setPluginBusy(true)
    beginPluginProgress(name, profile)
    try {
      pushLog(`从 ${profile} 卸载插件 ${name}`)
      await runPluginCommand(ver, ['remove', name], `dsh plugin remove ${name}`, { profile })
      const unmounted = unmountPluginBundle(dir, name)
      if (!unmounted.ok) pushLog(`未能从 dsh.profile.bundles 摘掉 ${name}（${unmounted.reason || '清单不可写'}）；下次启动可能失败`)
      // 补丁清理是收尾，写不进去不该把已经完成的卸载报成失败。
      try {
        const remaining = new Set(listPlugins(dir).plugins.flatMap((plugin) => plugin.ids))
        const stale = ids.filter((id) => !remaining.has(id))
        if (dropStaleRowDisables(dir, stale).changed) pushLog(`已清理 ${name} 留在补丁层的开关记录`)
      } catch (error) {
        pushLog(`清理 ${name} 的补丁层开关失败：${error instanceof Error ? error.message : error}`)
      }
      pushLog(`${name} 已从 ${profile} 卸载（重启 dsh 后生效）`)
    } finally {
      setPluginBusy(false)
      endPluginProgress()
    }
  }

  /** 这个 profile 还缺哪些桌面增强插件（只认 dependencies，不管开关状态）。 */
  function desktopEnhanceMissing(profile = getProfileName()) {
    let manifest = null
    try {
      manifest = JSON.parse(readFileSync(join(profileDirOf(profile), 'package.json'), 'utf8'))
    } catch {
      return [...DESKTOP_PLUGINS]
    }
    const dependencies = manifest?.dependencies && typeof manifest.dependencies === 'object' ? manifest.dependencies : {}
    return DESKTOP_PLUGINS.filter((plugin) => !Object.hasOwn(dependencies, plugin.name))
  }

  /** 桌面增强的安装进度摘要（启动项弹窗用）：装了几个 / 共几个。 */
  function desktopEnhanceSummary(profile = getProfileName()) {
    return {
      installed: DESKTOP_PLUGINS.length - desktopEnhanceMissing(profile).length,
      total: DESKTOP_PLUGINS.length,
    }
  }

  /** 固定内核跟随目标启动项；只有 auto 或未绑定的 Profile 才按运行版本、最高已装版本选择。 */
  async function pluginCommandVersion(profile = getProfileName()) {
    const config = await loadConfig()
    const presets = safeLaunchPresets(loadSettingsSync().launchPresets)
      .filter((entry) => entry.profile === profile && (entry.dshHome || defaultHome()) === homeDir())
    const selected = presets.find((entry) => entry.id === launchScope?.getStore?.()?.launchId)
    const available = (version) => {
      if (!version) throw new Error('没有可用的 dsh 版本，插件页暂时用不了')
      // 固定版本缺失时不能偷偷换内核，否则兼容检查和实际启动检查的就不是同一套组件。
      if (!existsSync(binPath(version))) throw new Error(`DSH ${version} 未安装，请先在版本管理中安装，或修改启动项的内核版本`)
      return version
    }
    if (selected) return available(resolvePresetVersion(selected, homeDir(), config))

    // 设置页只有目录与 Profile，没有启动项 ID；仍优先沿用正在运行的环境。
    const live = liveInstanceList().filter((proc) => proc.profile === profile && proc.home === homeDir())
      .sort((a, b) => cmpVer(parseVer(b.version), parseVer(a.version)))[0]
    if (live?.version) return available(live.version)
    const versions = [...new Set(presets.map((entry) => resolvePresetVersion(entry, homeDir(), config)))]
    // 同一个目录/Profile 可以绑定多个内核，不能靠启动项排列顺序猜用户要更新哪一套。
    if (versions.length > 1) throw new Error(`配置「${profile}」对应多个内核版本，请从要使用的启动项进入插件管理后再更新`)
    // 绑定的通道没有可用内核时照样报错；空串不能掉进未绑定 Profile 的兜底，绕到其他通道执行。
    if (presets.length) return available(versions[0])
    // 这个 Profile 没有启动项，也就没人选过版本类型：所有类别都算（Alpha 全收），跟以前一样取最高已装。
    return available(resolvePresetVersion({ version: 'auto', profile, updateChannel: VERSION_CHANNEL.ALPHA }, homeDir(), config))
  }

  /**
   * 跑一次 `dsh plugin install`（把 profile 清单里的依赖装齐）。
   * 每次都带上「这台机器读不了目录链接」的退路（改用真实目录重试）。
   */
  async function runProfileInstall(version, options = {}) {
    const profile = options.profile || getProfileName()
    const onProgress = options.onProgress
    const log = options.log || pushLog
    const target = () => join(homeDir(), 'profiles', profile)
    const run = () => runPluginCommand(version, ['install', '--config.auto-install-peers=false'], 'dsh plugin install', { profile, onProgress, log })
    await mkdir(homeDir(), { recursive: true })
    await ensureProfileNpmrc(profile)
    const ownsProgress = typeof onProgress !== 'function'
    const previous = { name: getPluginProgressName(), profile: getPluginProgressProfile() }
    if (ownsProgress) {
      setPluginProgressName('')
      setPluginProgressProfile(profile)
      emitPluginProgress({ phase: 'resolve' })
    }
    try {
      await run()
    } catch (error1) {
      const text = `${error1 instanceof Error ? error1.message : error1}\n${(error1?.tail || []).join('\n')}`
      if (!looksLikeLinkFailure(text) || !(await useHoistedLinker(profile))) throw error1
      log('这台机器读不了目录链接，改用真实目录（node-linker=hoisted）重试')
      const again = pruneDanglingLinks(join(target(), 'node_modules'))
      if (again) log(`先清理了 ${again} 个悬空的链接`)
      await run()
    } finally {
      if (ownsProgress) {
        setPluginProgressName(previous.name)
        setPluginProgressProfile(previous.profile)
        emitPluginProgress(null)
      }
    }
  }

  /**
   * profile 依赖自愈：dsh 报 `cannot resolve profile bundle "x"` 时重装 profile 依赖。
   * @returns 是否值得重试启动
   */
  async function repairProfileDeps(version, error, profile = getProfileName()) {
    const failure = error?.failure || getLastFailure()
    const bundles = parseUnresolvedBundles(`${failure?.message || ''}\n${(failure?.tail || []).join('\n')}`)
    if (!bundles.length) return false
    if (getPluginBusy()) {
      pushLog(`[兼容] 配置里解析不到 ${bundles.join('、')}，但正在装插件，跳过依赖重建`)
      return false
    }
    const broken = pruneDanglingLinks(join(profileDirOf(profile), 'node_modules'))
    if (broken) pushLog(`[兼容] 先清理了 ${broken} 个悬空的链接`)
    pushLog(`[兼容] 配置 ${profile} 里解析不到 ${bundles.join('、')}，重建配置依赖（dsh plugin install）…`)
    setPluginBusy(true)
    try {
      await runProfileInstall(version, { profile })
      pushLog('[兼容] 配置依赖已重建，重试启动…')
      return true
    } catch (error2) {
      pushLog(`[兼容] 重建配置依赖失败：${error2 instanceof Error ? error2.message : error2}`)
      return false
    } finally {
      setPluginBusy(false)
    }
  }

  // ---- 环境文件的来源、市场与下载（.dspack，格式见 packs.js）----

  function packsDir() {
    return join(getDataDir(), 'packs')
  }

  function packInboxDir() {
    return join(packsDir(), 'inbox')
  }

  function newPackToken() {
    return `${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`
  }

  function emitPackProgress(state) {
    setPackProgress(state)
    emit('progress', state ? { ...state, kind: 'pack', name: getPackProgressName() } : { phase: 'idle', kind: 'pack' })
  }

  /** 整合包页的载荷：已装的包、可切换的 profile、市场地址。 */
  function packsPayload({ includeIcons = true } = {}) {
    const state = readPackState(packDataDir())
    const profilesRoot = join(homeDir(), 'profiles')
    const currentProfile = getProfileName()
    const cards = []
    for (const profile of listProfiles()) {
      let plugins = []
      try {
        plugins = listPlugins(join(profilesRoot, safeProfile(profile)), { includeIcons }).plugins
      } catch {
        continue
      }
      const thirdParty = plugins.filter((plugin) => !plugin.official)
      const realRecords = state.packs.filter((record) => record.profile === profile)
      // 桌面增强的插件在插件页里也当成一组「整合包」显示；它不是真实安装记录，
      // 只借 groupPackPlugins 的分组，卸载 / 安装走设置页那一套。
      const hasDesktop = DESKTOP_PLUGINS.some((one) => plugins.some((plugin) => plugin.name === one.name))
      const records = hasDesktop ? [...realRecords, desktopEnhanceRecord()] : realRecords
      // 用户新建的空环境也需要在插件页管理；尚未初始化的模板不占列表。
      if (!existsSync(join(profilesRoot, profile, 'package.json')) && !records.length) continue
      const latest = realRecords.length ? realRecords[realRecords.length - 1] : null
      cards.push({
        profile,
        name: profile,
        pluginCount: plugins.length,
        officialCount: plugins.length - thirdParty.length,
        enabled: thirdParty.some((plugin) => plugin.enabled),
        toggleable: thirdParty.some((plugin) => plugin.toggleable),
        plugins,
        records,
        source: latest?.source || '',
        installedAt: latest?.installedAt || '',
        packName: latest ? (latest.displayName || latest.name) : '',
        packVersion: latest?.version || '',
        createdProfile: records.some((record) => record.createdProfile === true),
        template: TEMPLATE_PROFILES.includes(profile),
        removable: !cliBlockedProfiles.has(profile.toLowerCase()),
      })
    }
    // 当前 profile 排最前，其余按插件数量从多到少
    cards.sort((a, b) => {
      if (a.profile === currentProfile) return -1
      if (b.profile === currentProfile) return 1
      return b.pluginCount - a.pluginCount
    })
    return {
      packs: cards,
      profile: currentProfile,
      home: homeDir(),
      profiles: cards.map((item) => item.profile).sort(),
      marketUrl: process.env.DSH_PACK_MARKET || MARKET_INDEX_URL,
      busy: getPluginBusy(),
      progress: getPackProgress(),
    }
  }

  /** 从安装记录声明里取插件归属，再与当前 profile 的真实依赖取交集。 */
  function packPluginSelection(profile, plugins, selector) {
    const installed = readPackState(packDataDir()).packs.filter((record) => record.profile === profile)
    const byName = new Map(plugins.map((plugin) => [plugin.name, plugin]))
    if (selector?.group === 'other') {
      const owned = new Set()
      for (const record of installed) {
        for (const name of [...(record.bundles || []), ...Object.keys(record.dependencies || {}), ...Object.keys(record.specs || {})]) owned.add(String(name))
      }
      return { names: plugins.filter((plugin) => !plugin.official && !owned.has(plugin.name)).map((plugin) => plugin.name), group: 'other' }
    }
    if (isDesktopEnhanceSelector(selector)) {
      const names = DESKTOP_PLUGINS.map((plugin) => plugin.name)
        .filter((name) => byName.has(name) && !byName.get(name).official)
      return { names, group: 'pack', pack: DESKTOP_ENHANCE_ID }
    }
    if (selector?.pack) {
      const record = installed.find((item) => item.name === String(selector.pack))
      if (!record) throw new Error(`配置「${profile}」没有「${selector.pack}」这条整合包记录`)
      const declared = new Set([...((record.bundles || []).map(String)), ...Object.keys(record.dependencies || {}), ...Object.keys(record.specs || {})])
      return { names: [...declared].filter((name) => byName.has(name) && !byName.get(name).official), group: 'pack', pack: record.name }
    }
    return { names: plugins.filter((plugin) => !plugin.official).map((plugin) => plugin.name), group: 'profile' }
  }

  async function downloadToFile(url, dest, { sha256 = '', log = pushLog, onProgress, limit = PACK_DOWNLOAD_LIMIT } = {}) {
    const updateSource = getUpdateSource()
    // 只有 GitHub 发布资产才套镜像前缀；本地/其他地址原样请求
    const candidates = /^https:\/\/github\.com\//i.test(url) ? updateUrlCandidates(url, updateSource) : [url]
    let last = null
    for (const candidate of candidates) {
      try {
        log(`下载 ${candidate}`)
        const res = await fetchPackCandidate(candidate)
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        const total = Number(res.headers.get('content-length')) || 0
        if (total > limit) throw new Error(`文件太大（${Math.round(total / 1048576)} MB，上限 ${Math.round(limit / 1048576)} MB）`)
        const chunks = []
        let done = 0
        for await (const chunk of res.body) {
          chunks.push(chunk)
          done += chunk.length
          if (done > limit) throw new Error(`下载超过上限（${Math.round(limit / 1048576)} MB），已停下`)
          onProgress?.({ phase: 'download', done, total })
        }
        const buffer = Buffer.concat(chunks)
        if (total && buffer.length !== total) throw new Error(`下载不完整（${buffer.length}/${total} 字节）`)
        if (sha256) {
          const got = createHash('sha256').update(buffer).digest('hex')
          if (got !== String(sha256).toLowerCase()) {
            throw new Error(`校验对不上（期望 ${String(sha256).slice(0, 12)}…，实际 ${got.slice(0, 12)}…）`)
          }
        }
        await mkdir(dirname(dest), { recursive: true })
        await writeFile(dest, buffer)
        return { url: candidate, bytes: buffer.length }
      } catch (error) {
        last = error
        log(`下载失败：${error.message}`)
      }
    }
    const hint = updateSource === 'mirror' ? '' : '；如果直连 GitHub 不通，可以在设置页把「下载源」改成「镜像源」再试'
    throw new Error(`下载失败：${formatFetchError(last, url)}${proxyHint()}${hint}`)
  }

  /**
   * 取 GitHub 接口的一份 JSON（下载源选了镜像就套镜像前缀）。404、限流这类确定的回答直接报出来，
   * 换镜像也没用；其余失败换下一个地址再试。
   */
  async function githubJson(api, { notFound, rateLimited = GITHUB_RATE_LIMITED, log = pushLog }) {
    let last = null
    for (const candidate of updateUrlCandidates(api, getUpdateSource())) {
      try {
        const res = await fetchGithubApi(candidate)
        if (res.status === 404) throw new Error(notFound)
        if (res.status === 403 || res.status === 429) throw new Error(rateLimited)
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        return await res.json()
      } catch (error) {
        last = error
        log(`取 release 信息失败：${error.message}`)
        if (GITHUB_FINAL_RE.test(error.message)) throw error
      }
    }
    throw last || new Error('取 release 信息失败')
  }

  /** 从 GitHub 仓库取整合包：release 资产里的 .dspack（其次 .zip）。 */
  async function resolveGithubPack(repo, ref, log = pushLog) {
    const clean = String(repo).replace(/\.git$/i, '')
    const api = ref
      ? `https://api.github.com/repos/${clean}/releases/tags/${encodeURIComponent(ref)}`
      : `https://api.github.com/repos/${clean}/releases/latest`
    const payload = await githubJson(api, { notFound: ref ? `找不到 ${clean} 的 ${ref} 这个发布` : `${clean} 还没有发布过 release`, log })
    return githubReleasePack(clean, payload, `${clean} 的${ref ? ` ${ref}` : '最新'}`)
  }

  function normalizeMarketEntry(item) {
    const lang = getLang()
    const downloadUrl = String(item?.downloadUrl || item?.url || '')
    return {
      id: String(item?.id || `${item?.owner || ''}.${item?.repo || item?.name || ''}`),
      name: String(item?.name || ''),
      version: String(item?.version || ''),
      type: String(item?.type || 'profile'),
      displayName: localized(item?.displayName, lang) || String(item?.name || ''),
      description: localized(item?.description, lang),
      author: String(item?.author || item?.owner || ''),
      owner: String(item?.owner || ''),
      repo: String(item?.repo || ''),
      repoUrl: marketRepository(item)?.url || '',
      category: String(item?.category || ''),
      dshVersion: String(item?.dshVersion || ''),
      bundleCount: Number(item?.bundleCount) || 0,
      depCount: Number(item?.depCount) || 0,
      size: Number(item?.size) || 0,
      sha256: String(item?.sha256 || ''),
      updatedAt: String(item?.updatedAt || ''),
      downloadUrl,
      manifestVersion: Number(item?.manifestVersion) || 0,
    }
  }

  /** 读整合包市场索引（PackForge 的公开索引：仓库打 dsh-pack topic 就会被采集进去）。 */
  async function marketEntries({ force = false } = {}) {
    const now = Date.now()
    if (!force && packsMarketCache.data && now - packsMarketCache.at < PACK_MARKET_TTL) return packsMarketCache.data
    const url = process.env.DSH_PACK_MARKET || MARKET_INDEX_URL
    let last = null
    for (const candidate of updateUrlCandidates(url, getUpdateSource())) {
      try {
        const res = await netFetch(candidate, { headers: { 'user-agent': 'dsh-x' } })
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        const index = await res.json()
        const list = Array.isArray(index?.modpacks) ? index.modpacks
          : Array.isArray(index?.packs) ? index.packs
            : Array.isArray(index) ? index : []
        const data = {
          url,
          entries: list.map(normalizeMarketEntry).filter((entry) => entry.downloadUrl && entry.name),
          generatedAt: String(index?.generatedAt || ''),
          fetchedAt: new Date().toISOString(),
        }
        packsMarketCache = { at: now, data }
        return data
      } catch (error) {
        last = error
      }
    }
    throwMarketLoadError(formatFetchError(last, url))
  }

  /**
   * 打开一个来源（本地文件/目录直接用，网络来源下到 inbox），返回解析好的包。
   * token 由调用方给：同一个 token 的临时文件留给安装那一步用。
   */
  async function openPackSource(source, { token = newPackToken(), log = pushLog, onProgress } = {}) {
    const parsed = typeof source === 'string' ? parsePackSource(source) : source
    const label = describeSource(parsed)
    if (parsed.kind === 'dir' || parsed.kind === 'builtin') {
      return { pack: parsePackDir(parsed.path), file: parsed.path, source: label, origin: { kind: parsed.kind, label }, token }
    }
    if (parsed.kind === 'file') {
      if (!/\.(?:dspack|zip)$/i.test(parsed.path)) log(`按压缩包读取（扩展名不是 .dspack）：${basename(parsed.path)}`)
      const buffer = await readFile(parsed.path)
      return { pack: parsePackArchive(buffer), file: parsed.path, source: label, origin: { kind: 'file', label }, token }
    }
    const dir = join(packInboxDir(), token)
    const dest = join(dir, 'pack.dspack')
    let url = parsed.url || ''
    const sha256 = parsed.sha256 || ''
    let origin = { kind: parsed.kind, label }
    if (parsed.kind === 'github') {
      const info = parsed.release
        ? githubReleasePack(parsed.repo, parsed.release, `${parsed.repo} 的 ${parsed.ref || ''}`)
        : await resolveGithubPack(parsed.repo, parsed.ref, log)
      url = info.url
      origin = { kind: 'github', repo: info.repo, release: info.version, prerelease: info.prerelease, label: `${info.repo}${info.version ? ` ${info.version}` : ''}` }
    }
    if (parsed.kind === 'market') origin = { kind: 'market', marketId: parsed.id || '', repo: parsed.repo || '', label: parsed.id || label }
    if (!url) throw new Error('这个来源没有可下载的地址')
    onProgress?.({ phase: 'fetch', done: 0, total: Number(parsed.size) || 0 })
    const info = await downloadToFile(url, dest, {
      sha256,
      log,
      onProgress: onProgress ? (state) => onProgress({ phase: 'fetch', done: state.done, total: state.total }) : undefined,
    })
    onProgress?.({ phase: 'unpack', done: 0, total: 0 })
    return {
      pack: parsePackArchive(await readFile(dest)),
      file: dest,
      source: origin.label,
      origin,
      token,
      bytes: info.bytes,
    }
  }

  /** 清掉过期的 inbox（检查过但一直没装的包）。 */
  async function prunePackInbox() {
    const rootDir = packInboxDir()
    let entries = []
    try {
      entries = readdirSync(rootDir, { withFileTypes: true })
    } catch {
      return
    }
    const deadline = Date.now() - PACK_INBOX_TTL
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const full = join(rootDir, entry.name)
      try {
        if (statSync(full).mtimeMs < deadline) await rm(full, { recursive: true, force: true })
      } catch {
        // 删不掉就算了，下次再试
      }
    }
  }

  async function install(version) {
    const ver = safeVersion(version)
    if (getInstalling()) throw new Error(`正在安装 ${getInstalling()}`)
    const config = await loadConfig()
    if (listedVersions(config).includes(ver) || existsSync(binPath(ver))) {
      if (!listedVersions(config).includes(ver)) {
        config.versions = [ver, ...listedVersions(config)]
        await saveConfig(config)
        await emitState()
      }
      return
    }

    setInstalling(ver)
    const initialProgress = { phase: 'resolve' }
    setInstallProgress(initialProgress)
    await emitState()
    emit('progress', initialProgress)
    const dir = versionDir(ver)
    await mkdir(dir, { recursive: true })
    pushLog(`安装 ${pkg}@${ver}`)
    try {
      const dataDir = typeof getDataDir === 'function' ? getDataDir() : ''
      // 新版本安装遵循「安装方式」设置：pnpm（默认）优先共享存储失败回退 npm；pnpm-only 强制不回退；npm 跳过 pnpm。
      const stored = typeof loadSettingsSync === 'function' ? loadSettingsSync() : {}
      const installMethod = safeVersionInstallMethod(stored?.versionInstallMethod)
      const installer = installMethod === 'pnpm-only' ? 'pnpm' : installMethod === 'npm' ? 'npm' : ''
      const installOptions = {
        ...(dataDir ? { dataDir } : {}),
        ...(installer ? { installer } : {}),
        ...(typeof onPnpmStoreOrphaned === 'function' ? { onPnpmStoreTouched: onPnpmStoreOrphaned } : {}),
      }
      await installVersionSpecFn(dir, pkg, ver, (line, progress) => {
        if (line && !noisyLogRe.test(line)) pushLog(line)
        if (progress) {
          setInstallProgress(progress)
          emit('progress', progress)
        }
      }, installOptions)
      if (!existsSync(binPath(ver))) throw new Error('安装完成但找不到 lib/bin.js')
      await mkdir(homeDir(), { recursive: true })
      config.versions = [ver, ...listedVersions(config).filter((item) => item !== ver)]
      await saveConfig(config)
      pushLog(`${ver} 安装完成`)
      // 装完新版顺手清掉更旧的（保留最新 + 最近装的一个，正在跑的除外）
      await pruneVersions(config)
    } catch (error) {
      if (!listedVersions(config).includes(ver)) {
        await rm(dir, { recursive: true, force: true })
      }
      throw error
    } finally {
      if (typeof forgetVersionStats === 'function') {
        try { forgetVersionStats(dir) } catch { /* ignore */ }
      }
      setInstalling(null)
      setInstallProgress(null)
      emit('progress', { phase: 'idle' })
      await emitState()
    }
  }

  return {
    runPluginCommand,
    useHoistedLinker,
    resolveGithubPlugin,
    resolvePluginInput,
    addPlugin,
    removePlugin,
    desktopEnhanceMissing,
    desktopEnhanceSummary,
    pluginCommandVersion,
    runProfileInstall,
    repairProfileDeps,
    packsDir,
    packInboxDir,
    newPackToken,
    emitPackProgress,
    packsPayload,
    packPluginSelection,
    downloadToFile,
    githubJson,
    resolveGithubPack,
    normalizeMarketEntry,
    readMarketStats,
    marketEntries,
    openPackSource,
    prunePackInbox,
    install,
  }
}
