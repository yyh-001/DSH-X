/**
 * 远程版本发现、启动器自更新（Windows/macOS 完整安装包、npm 核心增量包、手动外壳更新提醒）、
 * Windows 快捷方式图标刷新、启动前待更新摘要与 GitHub Releases Atom 更新日志解析服务。
 *
 * 从 `src/server.js` 抽离：
 * - 纯函数与脚本常量（`macSignatureAllowsIncremental`、`launchWindowsInstaller`、`MAC_APP_SWAP_SCRIPT`、
 *   `setShortcutIcon`、`latestRemoteFor`、`isNewer`、`parseNotes`）直接导出；
 * - 网络请求、缓存与生命周期动作通过 `createSelfUpdateService(deps)` 注入，便于无真实网络/文件系统单测。
 */
import { execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  accessSync,
  closeSync,
  constants as fsConstants,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { cp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'
import {
  checkCoreUpdate as defaultCheckCoreUpdate,
  discoverSiblingNodeModules,
  downloadCoreTarball as defaultDownloadCoreTarball,
  extractCoreTarball as defaultExtractCoreTarball,
  fallbackCoreTarballUrl,
  hydrateCoreNodeModules,
  stagingExists as defaultStagingExists,
  stagingStats as defaultStagingStats,
} from '../core-npm.js'
import { APP_DIR, fileManager as defaultFileManager } from '../filemanager.js'
import { IN_ELECTRON, IS_LINUX, IS_MAC, IS_WINDOWS, LAUNCHER_NAME, MAC_APP_NAME, PACKAGED, RUNTIME_NODE, RUNTIME_NODE_ENV } from '../platform.js'
import { netFetch as defaultNetFetch } from '../proxy.js'
import { listPackage as defaultListPackage } from '../registry.js'
import { loadSettings as defaultLoadSettings, saveSettings as defaultSaveSettings, DEFAULT_UPDATE_CHANNEL, safeLaunchPresets, safeUpdateChannel, updateUrlCandidates } from '../settings.js'
import {
  fallbackShellAssetMatcher as defaultFallbackShellAssetMatcher,
  fallbackShellAssetName as defaultFallbackShellAssetName,
  manualShellAssetMatcher as defaultManualShellAssetMatcher,
  pickManualShellRelease as defaultPickManualShellRelease,
} from '../shell-release.js'
import { cmpVer, leastStableChannel, parseVer, VERSION_CHANNELS, VERSION_RE } from '../version.js'

const execFileAsync = promisify(execFile)

/** 安装包小于这个就肯定不对（错误页、被掐断的半截文件）。 */
export const SELF_UPDATE_MIN_BYTES = 5 * 1024 * 1024
/** UDIF（.dmg）的尾部是一块 512 字节的 koly 块，开头四个字节就是魔数。 */
const DMG_TRAILER_BYTES = 512
const DMG_MAGIC = 'koly'
const APP_UPDATE_CACHE_MS = 30 * 60 * 1000
const FEED_TTL_MS = 30 * 60 * 1000
const RELEASE_VERSION_RE = /\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/

/** 等外壳退出的上限：它卡住也照样换（macOS 允许替换正在运行的包），总比永远不装强。 */
const MAC_SWAP_WAIT_TICKS = 150
const MAC_SWAP_TICK_SECONDS = 0.2

/**
 * 换包助手：等外壳和我们都退出，把旧包挪开、新包挪到原位，再打开新版。
 * 新包就在旧包旁边（同一个卷），两次 mv 都只是改名；第二步失败就把旧包挪回去。
 * 参数：$1 外壳 pid，$2 我们的 pid，$3 旧包路径，$4 新包路径。
 */
const MAC_SWAP_SCRIPT = `
for pid in "$1" "$2"; do
  n=0
  while kill -0 "$pid" 2>/dev/null && [ "$n" -lt ${MAC_SWAP_WAIT_TICKS} ]; do sleep ${MAC_SWAP_TICK_SECONDS}; n=$((n + 1)); done
done
rm -rf "$3.old"
mv "$3" "$3.old" || { echo "move old app failed"; open "$3"; exit 1; }
if mv "$4" "$3"; then rm -rf "$3.old"; else echo "move new app failed"; mv "$3.old" "$3"; fi
open "$3"
`

/**
 * mac 应用层增量更新的落地助手：等启动器退出 → 备份 Resources/app → 换上新目录 →
 * 重签整个 .app → open 重启 → 等启动标记；没等到就回滚、重签、重开旧版。
 * 参数：$1 父进程 pid，$2 app 目录，$3 暂存目录，$4 .app 包，$5 日志，
 *       $6 启动标记，$7 备份目录，$8 签名身份（- 表示 ad-hoc）。
 */
export const MAC_APP_SWAP_SCRIPT = `
pid=$1; app=$2; staged=$3; bundle=$4; logfile=$5; marker=$6; backup=$7; identity=$8
log() { echo "[$(date '+%Y-%m-%dT%H:%M:%S')] $*" >>"$logfile" 2>/dev/null; }
sign() { codesign --force --deep --sign "$identity" "$bundle" >>"$logfile" 2>&1; }
n=0
while kill -0 "$pid" 2>/dev/null && [ "$n" -lt 450 ]; do sleep 0.2; n=$((n + 1)); done
if kill -0 "$pid" 2>/dev/null; then log "父进程 90 秒内没有退出，放弃更新（暂存目录保留，下次可重试）"; exit 1; fi
rm -f "$marker"
log "替换 $app"
rm -rf "$backup"
if ! mv "$app" "$backup" 2>>"$logfile"; then log "备份失败，放弃更新"; exit 1; fi
if ! mv "$staged" "$app" 2>>"$logfile"; then log "换入失败，回滚"; mv "$backup" "$app"; open "$bundle"; exit 1; fi
if ! sign; then
  log "重新签名失败，回滚"
  rm -rf "$app"
  mv "$backup" "$app"
  sign
  open "$bundle"
  exit 1
fi
# 包内容变了，旧包的隔离属性会让 Gatekeeper 再拦一次；内容已按签名清单逐个校验过
xattr -dr com.apple.quarantine "$bundle" >/dev/null 2>&1
open "$bundle"
n=0
while [ "$n" -lt 225 ]; do
  if [ -f "$marker" ]; then log "新版本启动成功，更新完成"; rm -rf "$backup"; exit 0; fi
  sleep 0.2; n=$((n + 1))
done
log "新版本 45 秒内没有启动成功，开始回滚"
pkill -f "^$bundle/Contents/MacOS/" >/dev/null 2>&1
sleep 1
rm -rf "$app"
mv "$backup" "$app"
sign
open "$bundle"
exit 1
`

/**
 * mac 的增量更新只换 Resources/app，换完必须重签整个 .app。
 * 只有 ad-hoc / 未签名的包能安全地用 ad-hoc 重签；固定证书签名的包重签会破坏公证，
 * 直接让用户走完整安装包。返回 { ok, identity } 或 { ok: false, reason, error }。
 */
export function macSignatureAllowsIncremental(text) {
  const output = String(text || '')
  if (/Signature=adhoc/.test(output)) return { ok: true, identity: '-' }
  if (/not signed at all/.test(output)) return { ok: true, identity: '-' }
  return { ok: false, reason: 'signed', error: '当前包使用固定证书签名，增量更新会破坏签名，请用完整安装包' }
}

/** Windows GUI 安装包独立于启动器运行；新日志有内容才说明安装引擎已开始执行。 */
export function launchWindowsInstaller(file, logFile, { timeoutMs = 15000 } = {}) {
  // 每次尝试都从空日志开始，不能把上次更新留下的日志当作这次已启动。
  try { unlinkSync(logFile) } catch (error) { if (error.code !== 'ENOENT') throw error }
  const child = spawn(file, ['/silent', `/log=${logFile}`], {
    cwd: dirname(file),
    detached: true,
    stdio: 'ignore',
    // GUI 安装器会显示更新进度；隐藏窗口会让用户误以为更新没有开始。
    windowsHide: false,
  })
  return new Promise((resolvePromise, reject) => {
    let timer
    let settled = false
    const deadline = Date.now() + timeoutMs
    const finish = (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.removeListener('exit', onExit)
      child.unref()
      if (error) reject(error)
      else resolvePromise({ pid: child.pid, logFile })
    }
    const hasLog = () => {
      try { return statSync(logFile).size > 0 } catch { return false }
    }
    const onExit = (code, signal) => {
      if ((code === 0 || code === 3010) && hasLog()) finish()
      else finish(new Error(`安装程序在开始安装前退出（${signal || `退出码 ${code}`}）。日志：${logFile}`))
    }
    const check = () => {
      if (settled) return
      if (hasLog()) return finish()
      if (Date.now() >= deadline) {
        return finish(new Error(`安装程序尚未开始安装，启动器将保持运行。请检查安装程序是否被挂起或拦截。日志：${logFile}`))
      }
      timer = setTimeout(check, 100)
    }
    child.once('error', (error) => finish(new Error(`安装程序无法启动：${error.message}。日志：${logFile}`)))
    child.once('exit', onExit)
    child.once('spawn', check)
  })
}

/** 用 WScript.Shell 把若干 .lnk 的图标指到 iconTarget。没有快捷方式就直接返回。 */
export async function setShortcutIcon(links, iconTarget) {
  if (!links.length) return
  const quote = (value) => `'${String(value).replace(/'/g, "''")}'`
  const script = links
    .map((link) => `$p=${quote(link)}; $s=(New-Object -ComObject WScript.Shell).CreateShortcut($p); $s.IconLocation=${quote(`${iconTarget},0`)}; $s.Save()`)
    .join('; ')
  await execFileAsync('powershell', ['-NoProfile', '-Command', script], { windowsHide: true, timeout: 15000 })
}

/** 远端能给到的最新版（合并 dist-tags 与 versions，并允许按通道谓词 `accept` 过滤）。 */
export function latestRemoteFor(remote, accept = () => true) {
  const candidates = []
  for (const name of ['latest', 'next', 'alpha']) {
    const tag = typeof remote?.tags?.[name] === 'string' ? remote.tags[name].trim() : ''
    if (tag) candidates.push(tag)
  }
  for (const item of remote?.versions || []) {
    if (item) candidates.push(item)
  }
  let best = ''
  let bestParsed = null
  for (const item of candidates) {
    const parsed = parseVer(item)
    if (!parsed || !accept(item)) continue
    if (!bestParsed || cmpVer(parsed, bestParsed) > 0) {
      best = item
      bestParsed = parsed
    }
  }
  return best
}

/** 更高才算更新；相等或更低都不打扰。 */
export function isNewer(latest, current) {
  const next = parseVer(latest)
  const cur = parseVer(current)
  return Boolean(next && cur && cmpVer(next, cur) > 0)
}

export function decodeEntities(text) {
  return String(text || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
}

/**
 * 把 release 正文的 HTML 折成 {type, text} 块。只认标题/段落/列表项，
 * 其余标签一律剥掉——远端 HTML 绝不能直接进页面。
 */
export function parseNotes(html) {
  const text = decodeEntities(html)
    .replace(/<\/?(?:ul|ol)\b[^>]*>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
  const blocks = []
  const re = /<(h[1-6]|p|li)\b[^>]*>([\s\S]*?)<\/\1>/gi
  let match
  while ((match = re.exec(text))) {
    const body = decodeEntities(match[2].replace(/<[^>]+>/g, ' '))
      .replace(/\s+/g, ' ')
      .trim()
    if (!body) continue
    const tag = match[1].toLowerCase()
    blocks.push({ type: tag === 'li' ? 'li' : tag[0] === 'h' ? 'h' : 'p', text: body })
  }
  return blocks
}

/** 从 GitHub Atom XML 提取条目（纯函数，便于单测）。 */
export function parseReleaseAtom(xml) {
  const entries = []
  for (const item of String(xml || '').matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
    const body = item[1]
    const title = decodeEntities((/<title>([\s\S]*?)<\/title>/.exec(body) || [])[1] || '').trim()
    const href = (/<link[^>]*rel="alternate"[^>]*href="([^"]+)"/i.exec(body) || [])[1] || ''
    const updated = (/<updated>([\s\S]*?)<\/updated>/.exec(body) || [])[1] || ''
    const content = (/<content[^>]*>([\s\S]*?)<\/content>/.exec(body) || [])[1] || ''
    // 版本号从标题和 tag 各取一次：dsh 是 v0.1.6-alpha.2 / dsh-v0.1.6-alpha.2，启动器是「DSH启动器 v0.1.5」
    const version = (RELEASE_VERSION_RE.exec(title) || RELEASE_VERSION_RE.exec(href) || [])[0] || ''
    if (!version) continue
    entries.push({ version, title, url: href, updated, content })
  }
  return entries
}

function stripTag(tag) {
  return String(tag || '').trim().replace(/^v/i, '')
}

function safeHost(url) {
  try {
    return new URL(url).host
  } catch {
    return String(url)
  }
}

/**
 * 构建自更新与远程版本服务。缓存和平台副作用均由 `deps` 注入（缺省回退默认模块）。
 */
export function createSelfUpdateService(deps = {}) {
  const root = deps.root || ''
  const appDir = deps.appDir || APP_DIR
  const pkg = deps.pkg || '@deepseek-ai/dsh'
  const appRepo = deps.appRepo || 'yyh-001/DSH-X'
  const appVersion = deps.appVersion || '0.0.0'
  const shellVersion = deps.shellVersion || appVersion
  const isWindows = deps.isWindows ?? IS_WINDOWS
  const isMac = deps.isMac ?? IS_MAC
  const isLinux = deps.isLinux ?? IS_LINUX
  const packaged = deps.packaged ?? PACKAGED
  const inElectron = deps.inElectron ?? IN_ELECTRON
  const runtimeNode = deps.runtimeNode || RUNTIME_NODE
  const runtimeNodeEnv = deps.runtimeNodeEnv || RUNTIME_NODE_ENV
  const fileManager = deps.fileManager || defaultFileManager
  const netFetch = deps.netFetch || defaultNetFetch
  const fetchInstaller = deps.fetchInstaller || ((url) => netFetch(url, { redirect: 'follow', signal: AbortSignal.timeout(10 * 60 * 1000) }))
  const fetchFeed = deps.fetchFeed || ((url) => netFetch(url, { headers: { 'user-agent': 'dsh-launcher' } }))
  const listPackage = deps.listPackage || defaultListPackage
  const loadSettings = deps.loadSettings || defaultLoadSettings
  const saveSettings = deps.saveSettings || defaultSaveSettings
  const loadConfig = deps.loadConfig || (async () => ({ versions: [] }))
  const listedVersions = deps.listedVersions || ((config) => config?.versions || [])
  const channelPlans = deps.channelPlans || (() => ({}))
  const installerUrl = deps.installerUrl || (() => '')
  const getUpdateSource = deps.getUpdateSource || (() => 'direct')
  const describeFetchError = deps.describeFetchError || ((err) => String(err?.message || err))
  const proxyHint = deps.proxyHint || (() => '')
  const emit = deps.emit || (() => {})
  const emitState = deps.emitState || (async () => {})
  const pushLog = deps.pushLog || (() => {})
  const shutdown = deps.shutdown || (async () => {})
  const getHost = deps.getHost || (() => ({ exit: () => {} }))
  const checkCoreUpdate = deps.checkCoreUpdate || defaultCheckCoreUpdate
  const downloadCoreTarball = deps.downloadCoreTarball || defaultDownloadCoreTarball
  const extractCoreTarball = deps.extractCoreTarball || defaultExtractCoreTarball
  const stagingExists = deps.stagingExists || defaultStagingExists
  const stagingStats = deps.stagingStats || defaultStagingStats
  const manualShellAssetMatcher = deps.manualShellAssetMatcher || defaultManualShellAssetMatcher
  const fallbackShellAssetMatcher = deps.fallbackShellAssetMatcher || defaultFallbackShellAssetMatcher
  const fallbackShellAssetName = deps.fallbackShellAssetName || defaultFallbackShellAssetName
  const pickManualShellRelease = deps.pickManualShellRelease || defaultPickManualShellRelease
  const activeCoreDir = deps.activeCoreDir || join(appDir, 'core', 'current')
  const isActiveCoreDir = deps.isActiveCoreDir || ((dir) => fileManager.samePath(root, dir))
  const writePendingCoreMarker = deps.writePendingCoreMarker || ((pending, data) => writeFileSync(pending, JSON.stringify(data)))
  const electronVersion = deps.electronVersion ?? String(process.versions.electron || '')
  const isSplitCore = deps.isSplitCore || (() => process.env.DSH_CORE === '1')
  const testUpdateVersion = deps.testUpdateVersion ?? String(process.env.DSH_UPDATE_VERSION || '').trim().replace(/^v/i, '')
  const now = deps.now || (() => Date.now())

  let internalRemoteCache = { at: 0, data: null }
  let internalSelfCache = { at: 0, data: null }
  const getRemoteCache = deps.getRemoteCache || (() => internalRemoteCache)
  const setRemoteCache = deps.setRemoteCache || ((v) => { internalRemoteCache = v })
  const getSelfCache = deps.getSelfCache || (() => internalSelfCache)
  const setSelfCache = deps.setSelfCache || ((v) => { internalSelfCache = v })

  let stagedUpdate = null
  let selfDownloadInFlight = false
  const manualShellCaches = new Map()
  let lastEmittedManualShellKey = ''
  let stagedApp = null
  let pendingAppUpdate = null
  let appUpdateCache = { at: 0, data: null }
  let appDownloadInFlight = null
  let appApplyStarted = false
  const feedCache = new Map()

  const SELF_UPDATE_PACKAGE = isMac
    ? {
      ext: 'dmg',
      valid: (buffer) => buffer.subarray(buffer.length - DMG_TRAILER_BYTES, buffer.length - DMG_TRAILER_BYTES + DMG_MAGIC.length).toString('latin1') === DMG_MAGIC,
    }
    : { ext: 'exe', valid: (buffer) => buffer[0] === 0x4d && buffer[1] === 0x5a }

  const RELEASE_FEEDS = {
    dsh: 'https://github.com/deepseek-ai/deepseek-harness/releases.atom',
    self: `https://github.com/${appRepo}/releases.atom`,
  }

  /** 收拾上一轮更新在临时目录里留下的安装包。 */
  function cleanStaleUpdates() {
    let entries = []
    try {
      entries = readdirSync(tmpdir())
    } catch {
      return
    }
    for (const name of entries) {
      if (!/^DSH-X-update-.+\.(?:exe|dmg)$/i.test(name)) continue
      try {
        unlinkSync(join(tmpdir(), name))
        pushLog(`已清理上次的安装包 ${name}`)
      } catch {
        // 还被安装程序占着就随它去，下次启动再说
      }
    }
  }

  /** macOS 上自更新是「把正在跑的 .app 整个换掉」，下载前先检查 .app 可写性。 */
  function assertMacUpdatable() {
    const bundle = fileManager.appBundle()
    if (!bundle) throw new Error('从源码运行时不能自更新：请用 git pull 更新，或到发布页下载 dmg')
    let writable = !bundle.includes('/AppTranslocation/')
    try {
      accessSync(dirname(bundle), fsConstants.W_OK)
    } catch {
      writable = false
    }
    if (!writable) throw new Error(`没有权限替换 ${bundle}：请先把 DSH-X 拖进「应用程序」文件夹，从那里打开后再更新`)
    return bundle
  }

  async function fetchRemote({ force = false } = {}) {
    const cached = getRemoteCache()
    if (!force && cached.data && now() - cached.at < 60_000) return cached.data
    const info = await listPackage(pkg, { force })
    const data = {
      package: pkg,
      source: 'https://github.com/deepseek-ai/deepseek-harness',
      tags: info.tags,
      versions: info.versions,
      // 远端最高的版本，只给版本列表打「最新」角标；按版本类型的选择和提醒走 channelPlans
      latest: latestRemoteFor({ tags: info.tags, versions: info.versions }),
    }
    const fresh = cached.data?.versions?.join() !== data.versions.join()
    setRemoteCache({ at: now(), data })
    if (fresh) void emitState().catch(() => {})
    return data
  }

  async function fetchLatestTag() {
    if (testUpdateVersion) return testUpdateVersion
    const updateSource = getUpdateSource()
    const apiUrl = `https://api.github.com/repos/${appRepo}/releases/latest`
    const pageUrl = `https://github.com/${appRepo}/releases/latest`
    for (const url of updateUrlCandidates(apiUrl, updateSource)) {
      try {
        const res = await netFetch(url, {
          headers: {
            accept: 'application/vnd.github+json',
            'user-agent': 'dsh-launcher',
          },
        })
        if (!res.ok) continue
        const rel = await res.json()
        const tag = stripTag(rel.tag_name)
        if (tag) return tag
      } catch { /* 换下一个候选，最后再退回 HTML */ }
    }
    for (const url of updateUrlCandidates(pageUrl, updateSource)) {
      try {
        const page = await netFetch(url, {
          headers: { 'user-agent': 'dsh-launcher' },
          redirect: 'follow',
        })
        if (!page.ok) continue
        const match = /\/releases\/tag\/([^/?#]+)/.exec(page.url || '')
        if (match) return stripTag(decodeURIComponent(match[1]))
      } catch { /* 继续试下一个 */ }
    }
    return null
  }

  async function checkSelfUpdate({ force = false } = {}) {
    const current = appVersion
    const fallback = { current, latest: null, update: false, url: installerUrl() }
    // 拆包后的核心：完整安装包的自更新归外壳（electron-updater），这里不再查 GitHub
    if (isSplitCore()) return { ...fallback, shell: true }
    const cached = getSelfCache()
    if (!force && cached.data && now() - cached.at < 30 * 60 * 1000) return cached.data
    try {
      const latest = await fetchLatestTag()
      if (!latest) {
        if (getUpdateSource() !== 'mirror') {
          pushLog(`[更新] 检查更新失败（连不上 GitHub）；设置页可把「下载源」改成「镜像源」再试${proxyHint()}`)
        } else {
          pushLog('[更新] 检查更新失败：直连和加速镜像都没取到版本号')
        }
        return fallback
      }
      const cur = parseVer(current)
      const next = parseVer(latest)
      const update = Boolean(cur && next && cmpVer(next, cur) > 0)
      const data = { current, latest, update, url: installerUrl({ latest }) }
      setSelfCache({ at: now(), data })
      return data
    } catch {
      return fallback
    }
  }

  /** 按当前下载源为安装包直链补齐镜像加速地址，并保留原始直链供退路使用。 */
  function decorateShellRelease(found, preferredPrefix = '') {
    if (!found) return null
    const rawAsset = found.asset || found.url || ''
    let downloadUrl = rawAsset
    let mirror = false
    if (found.asset) {
      if (preferredPrefix) {
        downloadUrl = `${preferredPrefix}${found.asset}`
        mirror = true
      } else {
        const candidates = updateUrlCandidates(found.asset, getUpdateSource())
        if (candidates[0] && candidates[0] !== found.asset) {
          downloadUrl = candidates[0]
          mirror = true
        }
      }
    }
    return {
      ...found,
      downloadUrl,
      directUrl: rawAsset,
      releaseUrl: found.url || '',
      mirror,
    }
  }

  /** 当 Releases API 也不可达、但 dshX.shell 已确认存在新版外壳时，按标准命名拼出镜像下载兜底。 */
  function buildFallbackShellTarget(version) {
    const ver = String(version || '').trim().replace(/^v/i, '')
    if (!ver) return null
    const assetName = fallbackShellAssetName(ver)
    const releaseUrl = `https://github.com/${appRepo}/releases/tag/v${ver}`
    const directUrl = assetName
      ? `https://github.com/${appRepo}/releases/download/v${ver}/${assetName}`
      : releaseUrl
    const candidates = assetName ? updateUrlCandidates(directUrl, getUpdateSource()) : [releaseUrl]
    const downloadUrl = candidates[0] || directUrl
    const mirror = Boolean(assetName && downloadUrl !== directUrl)
    return {
      latest: ver,
      url: releaseUrl,
      asset: directUrl,
      downloadUrl,
      directUrl,
      releaseUrl,
      mirror,
    }
  }

  /**
   * 通过 GitHub Releases API（跟随下载源走镜像优先、直连兜底）探测外壳安装包。
   * 返回 { checked, release }：checked=true 且 release=null 表示已确认发布页没有更新的外壳安装包。
   */
  async function probeManualShellUpdate({ force = false, includeAutoUpdatable = false } = {}) {
    const match = includeAutoUpdatable ? fallbackShellAssetMatcher() : manualShellAssetMatcher()
    if (!match || !isSplitCore()) return { checked: false, release: null }
    const cacheKey = includeAutoUpdatable ? 'fallback' : 'manual'
    const cached = manualShellCaches.get(cacheKey)
    if (!force && cached && now() - cached.at < 30 * 60 * 1000) return cached.result
    const allowPrerelease = shellVersion.includes('-') || appVersion.includes('-')
    const apiUrl = `https://api.github.com/repos/${appRepo}/releases?per_page=30`
    for (const url of updateUrlCandidates(apiUrl, getUpdateSource())) {
      const prefix = url.endsWith(apiUrl) ? url.slice(0, url.length - apiUrl.length) : ''
      try {
        const res = await netFetch(url, { headers: { accept: 'application/vnd.github+json', 'user-agent': 'dsh-launcher' } })
        if (!res.ok) continue
        const found = pickManualShellRelease(await res.json(), { current: shellVersion, allowPrerelease, match })
        const result = { checked: true, release: decorateShellRelease(found, prefix) }
        manualShellCaches.set(cacheKey, { at: now(), result })
        return result
      } catch { /* 换下一个候选 */ }
    }
    return { checked: false, release: null }
  }

  async function checkManualShellUpdate(options = {}) {
    const { release } = await probeManualShellUpdate(options)
    return release
  }

  async function downloadSelfUpdate() {
    if (selfDownloadInFlight) throw new Error('更新正在下载，请稍候')
    if (stagedUpdate) return { latest: stagedUpdate.latest, file: stagedUpdate.file, staged: true }
    selfDownloadInFlight = true
    try {
      return await downloadSelfUpdateOnce()
    } finally {
      selfDownloadInFlight = false
    }
  }

  async function downloadSelfUpdateOnce() {
    if (isMac) assertMacUpdatable()
    const info = await checkSelfUpdate()
    const target = join(tmpdir(), `DSH-X-update-${info.latest || 'latest'}.${SELF_UPDATE_PACKAGE.ext}`)
    pushLog(`下载更新${info.latest ? ` ${info.latest}` : ''}…`)
    const updateSource = getUpdateSource()
    const candidates = updateUrlCandidates(info.url, updateSource)
    let res = null
    let lastError = null
    for (const [index, url] of candidates.entries()) {
      try {
        if (index > 0) pushLog(`上一个源没成功，改用 ${safeHost(url)} 重试`)
        const attempt = await fetchInstaller(url)
        if (!attempt.ok) throw new Error(`HTTP ${attempt.status}`)
        res = attempt
        break
      } catch (error) {
        lastError = error
      }
    }
    if (!res) {
      const hint = updateSource === 'mirror' ? '' : '；可以在设置页把「下载源」改成「镜像源」再试'
      throw new Error(`下载失败：${describeFetchError(lastError, info.url)}${hint}`)
    }
    const total = Number(res.headers.get('content-length') || 0)
    const chunks = []
    let got = 0
    let shown = -1
    for await (const chunk of res.body) {
      chunks.push(chunk)
      got += chunk.length
      emit('selfUpdate', { phase: 'download', done: got, total })
      if (total) {
        const pct = Math.floor((got / total) * 100)
        if (pct >= shown + 10) {
          shown = pct
          pushLog(`已下载 ${pct}%`)
        }
      }
    }
    const buffer = Buffer.concat(chunks)
    if (buffer.length < SELF_UPDATE_MIN_BYTES || !SELF_UPDATE_PACKAGE.valid(buffer)) {
      throw new Error(`下载到的不是安装包（${buffer.length} 字节）`)
    }
    await writeFile(target, buffer)
    stagedUpdate = { latest: info.latest, file: target }
    pushLog(`更新已就绪：${target}（${(buffer.length / 1048576).toFixed(1)} MB），等用户确认后安装`)
    emit('selfUpdate', { phase: 'ready', latest: info.latest })
    return { latest: info.latest, file: target }
  }

  function finishSelfUpdate(staged) {
    emit('selfUpdate', { phase: 'install', latest: staged.latest })
    setTimeout(() => {
      shutdown().finally(() => getHost().exit(0))
    }, 900)
    return { latest: staged.latest, file: staged.file }
  }

  async function installMacUpdate(staged) {
    const bundle = assertMacUpdatable()
    const next = join(dirname(bundle), `.${basename(bundle)}.update`)
    const mount = mkdtempSync(join(tmpdir(), 'DSH-X-mount-'))
    pushLog(`挂载更新包 ${basename(staged.file)}`)
    await execFileAsync('hdiutil', ['attach', '-nobrowse', '-readonly', '-noautoopen', '-mountpoint', mount, staged.file])
    try {
      const source = join(mount, MAC_APP_NAME)
      if (!existsSync(join(source, 'Contents', 'MacOS', LAUNCHER_NAME))) throw new Error(`更新包里没有 ${MAC_APP_NAME}`)
      await rm(next, { recursive: true, force: true })
      await execFileAsync('ditto', [source, next])
    } finally {
      await execFileAsync('hdiutil', ['detach', '-quiet', mount])
        .catch(() => execFileAsync('hdiutil', ['detach', '-force', '-quiet', mount]))
        .catch((error) => pushLog(`卸载更新包失败：${error?.message || error}`))
      await rm(mount, { recursive: true, force: true }).catch(() => {})
    }
    const logFd = openSync(join(tmpdir(), 'DSH-X-install.log'), 'w')
    const shellPid = inElectron ? process.pid : process.ppid
    spawn('/bin/sh', ['-c', MAC_SWAP_SCRIPT, 'dsh-x-update', String(shellPid), String(process.pid), bundle, next], {
      detached: true,
      stdio: ['ignore', logFd, logFd],
    }).unref()
    closeSync(logFd)
    pushLog(`新版本已就位，退出后替换 ${bundle}`)
    return finishSelfUpdate(staged)
  }

  async function installSelfUpdate() {
    const staged = stagedUpdate
    if (!staged || !existsSync(staged.file)) throw new Error('更新包还没下载好')
    if (isMac) return installMacUpdate(staged)
    const logFile = join(tmpdir(), `DSH-X-install-${process.pid}-${randomBytes(6).toString('hex')}.log`)
    const installer = await launchWindowsInstaller(staged.file, logFile)
    pushLog(`安装程序已开始安装：${basename(staged.file)}（PID ${installer.pid}），日志：${logFile}`)
    return finishSelfUpdate(staged)
  }

  async function checkAppUpdate({ force = false } = {}) {
    if (!packaged || (!isWindows && !isMac && !isLinux)) return { available: false, reason: packaged ? 'platform' : 'source' }
    if (!force && appUpdateCache.data && now() - appUpdateCache.at < APP_UPDATE_CACHE_MS) return appUpdateCache.data
    const remember = (data) => { appUpdateCache = { at: now(), data }; return data }
    const latest = appVersion
    let result
    try {
      const channel = leastStableChannel([shellVersion, appVersion])
      result = await checkCoreUpdate({
        current: appVersion,
        source: getUpdateSource(),
        channel,
        electron: electronVersion,
      })
    } catch (error) {
      return remember({ available: false, reason: 'manifest', latest, error: error?.message || String(error) })
    }
    if (!result.available) return remember({ available: false, reason: 'current', latest: result.latest || latest })
    const release = result.release
    if (release.electron && release.electron !== electronVersion) {
      return remember({
        available: false,
        reason: 'electron',
        latest: result.latest,
        electron: release.electron,
        ...(release.shell ? { requiredShell: release.shell } : {}),
      })
    }
    // 含外壳改动的发版：安装包已内置最新核心。只要核心元数据声明的配套外壳高于当前外壳，
    // 即使 GitHub 尚未查完或国内直连失败，也禁止核心通道抢先提示/下载。
    if (release.shell && isNewer(release.shell, shellVersion)) {
      return remember({
        available: false,
        reason: 'shell',
        latest: result.latest,
        requiredShell: release.shell,
      })
    }
    pendingAppUpdate = {
      version: result.latest,
      tarball: release.tarball,
      integrity: release.integrity,
      shasum: release.shasum,
      registry: release.registry || '',
    }
    return remember({
      available: true,
      latest: result.latest,
      version: result.latest,
      downloadSize: 0,
      ...(release.shell ? { requiredShell: release.shell } : {}),
    })
  }

  async function downloadAppUpdate() {
    const data = await checkAppUpdate({ force: true })
    if (!data.available) {
      throw new Error(
        data.reason === 'electron' ? 'Electron 版本不同，需要完整安装包'
          : data.reason === 'shell' ? '检测到新版外壳安装包（已内置最新核心），请直接更新外壳'
            : '当前没有可用的核心更新',
      )
    }
    if (stagedApp && stagedApp.version === data.version && stagingExists(stagedApp.dir)) {
      return { ok: true, version: stagedApp.version, reused: true }
    }
    const tarball = join(tmpdir(), `DSH-X-core-${data.version}-${process.pid}.tgz`)
    const downloadOpts = {
      integrity: pendingAppUpdate.integrity,
      shasum: pendingAppUpdate.shasum,
      onProgress: ({ done, total }) => emit('selfUpdate', { phase: 'download', kind: 'app', done, total }),
    }
    let result
    try {
      result = await downloadCoreTarball(pendingAppUpdate.tarball, tarball, downloadOpts)
    } catch (error) {
      // 镜像元数据已同步但 tarball 尚未落盘（404）或拉取失败时，改走官方源同版本 tarball 并保持原完整性校验
      const officialUrl = fallbackCoreTarballUrl(pendingAppUpdate.tarball, data.version, {
        source: getUpdateSource(),
        registry: pendingAppUpdate.registry,
      })
      if (!officialUrl) throw error
      pushLog(`镜像源下载核心包失败（${error?.message || error}），自动回退官方源重试…`)
      result = await downloadCoreTarball(officialUrl, tarball, downloadOpts)
    }
    const staging = join(tmpdir(), `DSH-X-core-${data.version}-${process.pid}`)
    try {
      const pkgMeta = extractCoreTarball(tarball, staging)
      if (String(pkgMeta.version) !== String(data.version)) throw new Error(`核心包版本不一致：${pkgMeta.version} != ${data.version}`)
      // 瘦身版核心包不自带 node/node_modules/{npm,pnpm}：从当前核心或安装包内置核心本地继承，避免重复下载 33 MB
      hydrateCoreNodeModules(staging, {
        sources: [join(root, 'node', 'node_modules'), ...discoverSiblingNodeModules(root)],
      })
    } finally {
      rmSync(tarball, { force: true })
    }
    stagedApp = { version: data.version, dir: staging }
    pushLog(`核心更新已就绪：${data.version}（${(result.bytes / 1048576).toFixed(1)} MB），等用户确认后替换`)
    emit('selfUpdate', { phase: 'app-ready', latest: data.version })
    return { ok: true, version: data.version }
  }

  async function downloadAppUpdateDedup() {
    if (!appDownloadInFlight) {
      appDownloadInFlight = downloadAppUpdate().finally(() => { appDownloadInFlight = null })
    }
    return appDownloadInFlight
  }

  async function applyAppUpdate() {
    if (!stagedApp || !stagingExists(stagedApp.dir)) throw new Error('还没有下载好的应用更新')
    const stats = stagingStats(stagedApp.dir)
    if (stats.files < 100) throw new Error('暂存目录不完整，重新下载一次')
    if (isActiveCoreDir(activeCoreDir)) {
      const helper = join(tmpdir(), `dsh-x-apply-${process.pid}-${randomBytes(4).toString('hex')}.mjs`)
      copyFileSync(join(root, 'apply-update.mjs'), helper)
      const child = spawn(runtimeNode, [helper,
        '--app', root,
        '--staged', stagedApp.dir,
        '--exe', process.env.APPIMAGE || process.execPath,
        '--pid', String(process.pid),
        '--backup', `${root}.bak-${appVersion}`,
        '--marker', join(appDir, 'update-ok'),
        '--log', join(appDir, 'update.log'),
      ], {
        cwd: tmpdir(),
        env: { ...process.env, ...runtimeNodeEnv },
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      })
      // 助手没起来（runtime node 不存在等）时不能退出启动器，也不能让 error 事件无人接而 uncaughtException
      await new Promise((resolveSpawn, rejectSpawn) => {
        child.once('error', rejectSpawn)
        child.once('spawn', resolveSpawn)
      })
      child.unref()
      pushLog(`核心更新：替换助手已启动（${stagedApp.version}），启动器即将退出`)
      setTimeout(() => shutdown().finally(() => getHost().exit(0)), 200)
      return { ok: true, version: stagedApp.version }
    }
    const pending = join(appDir, 'core', 'pending')
    const version = stagedApp.version
    const stagedDir = stagedApp.dir
    await rm(activeCoreDir, { recursive: true, force: true })
    await mkdir(dirname(activeCoreDir), { recursive: true })
    await cp(stagedDir, activeCoreDir, { recursive: true })
    stagedApp = null
    try { rmSync(stagedDir, { recursive: true, force: true }) } catch { /* 临时目录清不掉不影响 */ }
    writePendingCoreMarker(pending, { version, at: now() })
    pushLog(`核心更新：已复制到 ${activeCoreDir}（${version}），重启外壳`)
    setTimeout(() => shutdown().finally(() => {
      const currentHost = getHost()
      if (typeof currentHost.relaunch === 'function') currentHost.relaunch()
      else currentHost.exit(0)
    }), 200)
    return { ok: true, version }
  }

  async function applyAppUpdateOnce() {
    if (appApplyStarted) return { ok: true, already: true }
    appApplyStarted = true
    try {
      return await applyAppUpdate()
    } catch (error) {
      appApplyStarted = false
      throw error
    }
  }

  /** 安装器建的两个快捷方式（用户取消勾选时可能不存在）。 */
  function shortcutLinks() {
    const links = []
    if (process.env.USERPROFILE) links.push(join(process.env.USERPROFILE, 'Desktop', 'DSH-X.lnk'))
    if (process.env.APPDATA) links.push(join(process.env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'DSH-X.lnk'))
    return links.filter((path) => existsSync(path))
  }

  async function refreshShortcuts({ installRoot, appDir: targetAppDir = appDir, version = appVersion, links, force = false } = {}) {
    if (!isWindows || (!packaged && !force)) return false
    const base = installRoot || dirname(dirname(root))
    if (!base) return false
    const stampFile = join(targetAppDir, 'shortcut-icon')
    try {
      if (readFileSync(stampFile, 'utf8').trim() === version) return false
    } catch { /* 还没有戳 */ }
    const iconSource = join(root, 'assets', 'dsh.ico')
    if (!existsSync(iconSource)) return false
    const iconTarget = join(base, 'assets', `dsh-${version}.ico`)
    try {
      mkdirSync(join(base, 'assets'), { recursive: true })
      if (!existsSync(iconTarget)) copyFileSync(iconSource, iconTarget)
    } catch (error) {
      pushLog(`快捷方式图标写入失败：${error?.message || error}`)
      return false
    }
    try {
      await setShortcutIcon(links || shortcutLinks(), iconTarget)
    } catch (error) {
      pushLog(`快捷方式图标刷新失败：${error?.message || error}`)
      return false
    }
    try {
      for (const file of readdirSync(join(base, 'assets'))) {
        if (file !== basename(iconTarget) && /^dsh-[\d.]+\.ico$/i.test(file)) rmSync(join(base, 'assets', file), { force: true })
      }
    } catch { /* ignore */ }
    try { writeFileSync(stampFile, version) } catch { /* 记不上就下次再做 */ }
    return true
  }

  function followedUpdatePlans(installed, presets) {
    const followed = new Set(presets.filter((entry) => entry.backend !== 'wsl').map((entry) => safeUpdateChannel(entry.updateChannel)))
    if (!followed.size) followed.add(DEFAULT_UPDATE_CHANNEL)
    const plans = channelPlans(installed)
    const selected = VERSION_CHANNELS.filter((channel) => followed.has(channel)).reverse().map((channel) => plans[channel])
    const updates = selected.filter((plan) => isNewer(plan.latest, plan.installed[0] || ''))
    updates.sort((left, right) => cmpVer(parseVer(right.latest), parseVer(left.latest)))
    return updates.length ? updates : [selected[0]]
  }

  async function checkVersionUpdates({ force = false } = {}) {
    const remote = await fetchRemote({ force })
    const installed = listedVersions(await loadConfig())
    const stored = await loadSettings()
    const plan = followedUpdatePlans(installed, safeLaunchPresets(stored.launchPresets))[0]
    const current = plan.installed[0] || ''
    return {
      checkedAt: new Date().toISOString(),
      installed,
      current,
      latest: remote.latest || '',
      updateLatest: plan.latest,
      channel: plan.channel,
      update: isNewer(plan.latest, current),
      tags: remote.tags,
      versions: remote.versions,
      self: getSelfCache().data,
    }
  }

  async function pendingUpdate() {
    const found = { dsh: null, self: null }
    let stored = {}
    try {
      stored = await loadSettings()
    } catch { /* 读不到设置就当没跳过、只跟正式版 */ }
    const skipped = stored.skippedUpdate || {}
    try {
      await fetchRemote()
      const plans = followedUpdatePlans(listedVersions(await loadConfig()), safeLaunchPresets(stored.launchPresets))
      for (const plan of plans) {
        const current = plan.installed[0] || ''
        const latest = plan.latest
        if (isNewer(latest, current) && skipped.dsh !== latest) {
          found.dsh = { current, latest }
          break
        }
      }
    } catch { /* 拉不到远端就当没更新 */ }
    try {
      const self = await checkSelfUpdate()
      if (self.update && skipped.self !== self.latest) {
        found.self = { current: self.current, latest: self.latest, url: self.url }
      }
    } catch { /* 同上 */ }
    return found.dsh || found.self ? found : null
  }

  async function skipPendingUpdate(patch) {
    const saved = (await loadSettings()).skippedUpdate || {}
    const next = { ...saved }
    for (const key of ['dsh', 'self']) {
      const version = typeof patch?.[key] === 'string' ? patch[key].trim() : ''
      if (version && VERSION_RE.test(version)) next[key] = version
    }
    await saveSettings({ skippedUpdate: next })
    return { skippedUpdate: next }
  }

  async function releaseFeed(kind, { refresh = false } = {}) {
    const url = RELEASE_FEEDS[kind]
    if (!url) return []
    const hit = feedCache.get(kind)
    if (!refresh && hit && now() - hit.at < FEED_TTL_MS) return hit.entries
    const res = await fetchFeed(url)
    if (!res.ok) throw new Error(`release feed ${res.status}`)
    const xml = await res.text()
    const entries = parseReleaseAtom(xml)
    feedCache.set(kind, { at: now(), entries })
    return entries
  }

  function localizedNotesBlocks(entry, lang = 'zh') {
    const raw = decodeEntities(entry.content)
    const englishAt = raw.search(/id="(?:[^"]*-)?en(?:-[^"]*)?"/i)
    const source = englishAt > 0
      ? (lang === 'en' ? raw.slice(englishAt) : raw.slice(0, englishAt))
      : raw
    return parseNotes(source).filter((block) => !/^(?:中文|English)(?:\s*\|\s*(?:中文|English))?$/i.test(block.text))
  }

  async function releaseNotes(kind, version, { refresh = false, lang = 'zh' } = {}) {
    const wanted = String(version || '').trim()
    const fallbackUrl = RELEASE_FEEDS[kind] ? RELEASE_FEEDS[kind].replace(/\.atom$/, '') : ''
    if (!RELEASE_FEEDS[kind] || !wanted) return { found: false, url: fallbackUrl }
    let entries = []
    try {
      entries = await releaseFeed(kind, { refresh })
    } catch {
      return { found: false, url: fallbackUrl }
    }
    const entry = entries.find((item) => item.version === wanted)
    if (!entry) return { found: false, url: fallbackUrl }
    return {
      found: true,
      version: entry.version,
      title: entry.title,
      url: entry.url,
      updated: entry.updated,
      blocks: localizedNotesBlocks(entry, lang),
    }
  }

  /** 「关于 → 更新说明」的时间线：按发版时间倒序给出各版本的标题、时间、正文块与 GitHub 链接。 */
  async function releaseTimeline(kind = 'self', { refresh = false, lang = 'zh' } = {}) {
    const feed = RELEASE_FEEDS[kind]
    const pageUrl = feed ? feed.replace(/\.atom$/, '') : ''
    if (!feed) return { entries: [], url: pageUrl }
    let entries = []
    try {
      entries = await releaseFeed(kind, { refresh })
    } catch (error) {
      return { entries: [], url: pageUrl, error: error instanceof Error ? error.message : String(error) }
    }
    return {
      entries: entries.map((entry) => ({
        version: entry.version,
        title: entry.title,
        url: entry.url,
        updated: entry.updated,
        blocks: localizedNotesBlocks(entry, lang),
      })),
      url: pageUrl,
    }
  }

  function statusSummary() {
    return {
      staged: stagedUpdate?.latest || '',
      downloading: selfDownloadInFlight,
      appStaged: stagedApp?.version || '',
    }
  }

  const SHELL_ACTIVE_STATUSES = new Set(['available', 'downloading', 'ready', 'manual'])
  const isShellActive = (shell) => Boolean(shell && SHELL_ACTIVE_STATUSES.has(shell.status))

  function toManualShell(base, release, { fallback = false } = {}) {
    return {
      ...base,
      status: 'manual',
      ...(fallback ? { fallback: true, updaterError: base?.error || '' } : {}),
      latest: release.latest,
      url: release.downloadUrl || release.asset || release.url,
      directUrl: release.directUrl || release.asset || release.url,
      releaseUrl: release.releaseUrl || release.url,
      mirror: Boolean(release.mirror),
    }
  }

  /**
   * 统一更新决策（外壳优先 + dshX.shell 协同 + 国内失败镜像回退）：
   * 1. 先让外壳检查落地（refresh=1 时优先刷新，启动检查在途时短暂等待），避免 npmmirror 抢跑点亮核心更新；
   * 2. macOS / deb（disabled）或 electron-updater 直连失败（error）时，走镜像源查发布页安装包兜底；
   * 3. 外壳有更新时只报外壳（app.reason='shell'），并屏蔽旧 staged 核心，彻底杜绝「先更核心再更外壳」；
   * 4. 仅当外壳已是最新时才允许返回核心更新；若核心元数据声明 dshX.shell > 当前外壳，则反向触发外壳更新/镜像兜底。
   */
  async function resolveSelfUpdate({
    refresh = false,
    shellUpdate = null,
    waitTimeoutMs = 8_000,
    freshShellMaxAgeMs = 15_000,
  } = {}) {
    const info = await checkSelfUpdate({ force: refresh })
    let shell = shellUpdate?.state?.() || null
    if (shell && shell.status !== 'disabled') {
      if (refresh && typeof shellUpdate?.check === 'function') {
        shell = await shellUpdate.check({ maxAgeMs: freshShellMaxAgeMs }).catch(() => shellUpdate?.state?.() || shell)
      } else if (shell.status === 'checking' && typeof shellUpdate?.waitForCheck === 'function') {
        shell = await shellUpdate.waitForCheck(waitTimeoutMs).catch(() => shellUpdate?.state?.() || shell)
      }
    }

    let fallbackProbe = null
    if (shell?.status === 'disabled') {
      fallbackProbe = await probeManualShellUpdate({ force: refresh, includeAutoUpdatable: false })
        .catch(() => ({ checked: false, release: null }))
      if (fallbackProbe.release) shell = toManualShell(shell, fallbackProbe.release, { fallback: false })
    } else if (shell?.status === 'error') {
      // electron-updater 直连 GitHub 失败（常见于国内网络）：改走镜像源查询发布页安装包，避免误降级成核心更新
      fallbackProbe = await probeManualShellUpdate({ force: refresh, includeAutoUpdatable: true })
        .catch(() => ({ checked: false, release: null }))
      if (fallbackProbe.release) shell = toManualShell(shell, fallbackProbe.release, { fallback: true })
    }

    let shellHasUpdate = isShellActive(shell)
    let app
    if (shellHasUpdate) {
      // 安装包已内置最新核心：外壳有更新时只需安装新版安装包，不再同时检查或提示核心 npm 更新
      app = { available: false, reason: 'shell', latest: shell.latest || '' }
    } else {
      app = await checkAppUpdate({ force: refresh })
        .catch((error) => ({ available: false, reason: 'error', error: error?.message || String(error) }))

      if (app?.reason === 'shell' && app.requiredShell) {
        // 核心元数据 dshX.shell 明确高于当前外壳：若外壳还停在旧状态，立刻触发一次外壳检查
        if (shell && (shell.status === 'idle' || shell.status === 'current') && typeof shellUpdate?.check === 'function') {
          const refreshed = await shellUpdate.check().catch(() => shellUpdate?.state?.() || shell)
          if (refreshed) shell = refreshed
          shellHasUpdate = isShellActive(shell)
        }
        if (!shellHasUpdate && shell) {
          const includeAutoUpdatable = shell.status !== 'disabled'
          if (!fallbackProbe) {
            fallbackProbe = await probeManualShellUpdate({ force: true, includeAutoUpdatable })
              .catch(() => ({ checked: false, release: null }))
          }
          if (fallbackProbe?.release) {
            shell = toManualShell(shell, fallbackProbe.release, { fallback: includeAutoUpdatable })
            shellHasUpdate = true
          } else if (shell.status === 'error' || shell.status === 'disabled') {
            const synth = buildFallbackShellTarget(app.requiredShell)
            if (synth) {
              shell = toManualShell(shell, synth, { fallback: includeAutoUpdatable })
              shellHasUpdate = true
            }
          }
        }
      } else if (app?.available && shell && (shell.status === 'checking' || shell.status === 'idle') && !app.requiredShell) {
        // 旧版核心包未声明 dshX.shell 且外壳尚未检查完：暂缓核心提示，等 shellUpdate 落地后再判
        app = { available: false, reason: 'shell-checking', latest: app.latest || '' }
      } else if (app?.available && shell?.status === 'error' && !app.requiredShell && !fallbackProbe?.checked) {
        // 旧版核心包未声明 dshX.shell，且外壳直连与镜像 Releases API 都失败：无法确认外壳是否最新，不冒险先更核心
        app = { available: false, reason: 'shell-unknown', latest: app.latest || '' }
      }
    }

    if (shell?.status === 'manual' && shell.latest) {
      const key = `${shell.latest}:${shell.fallback ? 1 : 0}:${shell.url || ''}`
      if (key !== lastEmittedManualShellKey) {
        lastEmittedManualShellKey = key
        emit('shellUpdate', shell)
      }
    }

    const summary = statusSummary()
    const suppressCoreStaged = shellHasUpdate || ['shell', 'shell-checking', 'shell-unknown'].includes(app?.reason)
    return {
      ...info,
      shell,
      ...summary,
      ...(suppressCoreStaged ? { appStaged: '' } : {}),
      app,
    }
  }

  return {
    cleanStaleUpdates,
    fetchRemote,
    checkSelfUpdate,
    checkManualShellUpdate,
    probeManualShellUpdate,
    buildFallbackShellTarget,
    resolveSelfUpdate,
    downloadSelfUpdate,
    installSelfUpdate,
    checkAppUpdate,
    downloadAppUpdate,
    downloadAppUpdateDedup,
    applyAppUpdate,
    applyAppUpdateOnce,
    refreshShortcuts,
    followedUpdatePlans,
    checkVersionUpdates,
    pendingUpdate,
    skipPendingUpdate,
    releaseFeed,
    releaseNotes,
    releaseTimeline,
    statusSummary,
  }
}
