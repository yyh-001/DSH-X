import { createHash, randomBytes } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, statSync } from 'node:fs'
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { isIP, isIPv4 } from 'node:net'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isValidWslUser } from './remote.js'
import { APP_DIR, fileManager } from './filemanager.js'
import { IS_MAC } from './platform.js'
import { safeFolderConfig, safePolicy, safeS3Config, safeScopeIds, safeStoreType, safeWebdavConfig, safeZipConfig } from './services/sync-config.js'
// 仅需实例 ID 正则校验，内联常量避免冷启动拉入 47 KB environments.js + packs.js + plugins.js 依赖树
const ENVIRONMENT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/
import { VERSION_CHANNEL, VERSION_CHANNELS, VERSION_RE } from './version.js'

const ROOT = dirname(fileURLToPath(import.meta.url))
const SETTINGS_DIR = APP_DIR
const SETTINGS_FILE = join(SETTINGS_DIR, 'settings.json')

/** 管理页端口，默认这个；被别的程序占了可以在设置页改。 */
export const DEFAULT_PORT = 3780

/** 目录不可用时给一句人话，别把 EPERM 原样丢给用户。 */
function describeDirError(dir, error) {
  const code = String(error?.code || '')
  if (code === 'EPERM' || code === 'EACCES') {
    return IS_MAC
      ? `没有权限写这个目录：${dir}；请换一个当前用户能写的普通目录（例如 ~/DSH-X），不要用 /Applications、/System 这类系统目录。`
      : `没有权限写这个目录：${dir}；请换一个当前用户能写的普通目录（例如 D:\\DSH-X），不要用 Program Files、Windows 这类系统目录。`
  }
  if (code === 'ENOTDIR' || code === 'EEXIST') {
    return `这不是一个目录：${dir}`
  }
  return `版本目录不可用：${dir}（${error?.message || error}）`
}

/**
 * 版本目录得真的能写：先建目录，再写一个探针文件。
 * 单靠 mkdir 不够——目录已存在时 recursive mkdir 会静默成功，但里面未必能写文件。
 * 失败在切换目录**之前**抛出，所以 DATA / settings.json 都不会被改坏。
 * 顺手回滚这次新建的部分：建到一半失败（或探针写不进去）时，不在盘上留半截空目录。
 */
export async function ensureWritableDir(dir) {
  // 建之前最上层那个还不存在的目录：失败时只删这一棵，用户原有的目录一根都不碰
  const createdRoot = firstMissingAncestor(dir)
  try {
    await mkdir(dir, { recursive: true })
  } catch (error) {
    await removeCreated(createdRoot)
    throw new Error(describeDirError(dir, error))
  }
  const probe = join(dir, '.dsh-write-probe')
  try {
    await writeFile(probe, '')
    await rm(probe, { force: true })
  } catch (error) {
    await removeCreated(createdRoot)
    throw new Error(describeDirError(dir, error))
  }
  return dir
}

/**
 * 这次会新建的最上层目录：从 dir 往上爬，直到上一层已经存在为止。
 * dir 本身已存在、或整条路径的祖先都在（比如盘符根不存在）时返回空串——那种情况一个字节都不该删。
 * 注意只返回**不存在**的路径：挡路的可能是个同名文件，删它就等于删用户的东西。
 */
function firstMissingAncestor(dir) {
  // 用 lstat 判断「这个位置有没有东西」：existsSync 会跟随链接，悬空的符号链接被当成不存在，
  // 返回它自己的路径后 removeCreated 会把用户的链接删掉。
  const present = (path) => {
    try { lstatSync(path); return true } catch { return false }
  }
  const target = resolve(dir)
  if (present(target)) return ''
  let current = target
  for (let guard = 0; guard < 512; guard += 1) {
    const parent = dirname(current)
    if (parent === current) return ''
    if (present(parent)) return current
    current = parent
  }
  return ''
}

/** 只删这次新建出来的那棵目录，失败也不影响真正的错误信息。 */
async function removeCreated(createdRoot) {
  if (!createdRoot) return
  try {
    await rm(createdRoot, { recursive: true, force: true })
  } catch { /* 删不掉就留着，报错还是照原文 */ }
}

/** dsh 的启动 profile（一个 profile 一套插件和数据），默认 web。 */
export const DEFAULT_PROFILE = 'web'

/** Web 绑定方式：loopback（回环，默认）/ lan（dsh 仍绑回环，启动器另在局域网 IP 上起代理）。 */
export const DEFAULT_WEB_BIND = 'loopback'
/**
 * 下载源选项：镜像源同步官方有延迟，刚发布的版本会「检查到更新却装不上」，
 * 想第一时间拿到新版本就切官方源（国内直连可能慢，最好配代理）。
 */
export const DOWNLOAD_SOURCES = {
  mirror: 'https://registry.npmmirror.com',
  official: 'https://registry.npmjs.org',
}
export const DEFAULT_SOURCE = 'mirror'

/**
 * 启动器自身更新的下载源。GitHub 在国内经常连不上或慢到超时，所以「国内加速」的候选
 * 列表是「镜像优先、直连兜底」：直连放最后，免得每次更新都先等一次直连超时。
 * 镜像只做转发，包本身没变——但仍然经过第三方；增量更新的清单带签名，可以校验。
 */
export const UPDATE_SOURCES = {
  direct: [],
  mirror: [
    'https://gh-proxy.com/',
    'https://ghfast.top/',
  ],
}
export const DEFAULT_UPDATE_SOURCE = 'mirror'

/** 更新下载源只认内置选项，脏值回默认（国内加速：镜像优先、直连兜底）。 */
export function safeUpdateSource(value) {
  const name = String(value ?? '').trim()
  return UPDATE_SOURCES[name] ? name : DEFAULT_UPDATE_SOURCE
}

/** 一个下载源统管 npm 与 GitHub，避免界面选择和实际更新路径互相矛盾。 */
export function updateSourceForDownload(value) {
  return safeDownloadSource(value) === 'official' ? 'direct' : 'mirror'
}

/**
 * 跑 dsh 用哪个 node：bundled = 启动器自带（打包后是 Electron 内嵌的 Node），
 * system = 用户机器上装的那个。只影响 dsh 子进程，启动器自己始终跑在 Electron 里。
 * 换档要重启启动器：platform.js 在加载时就把 RUNTIME_NODE 定成了常量。
 */
export const NODE_RUNTIMES = ['bundled', 'system']
export const DEFAULT_NODE_RUNTIME = 'bundled'

export function safeNodeRuntime(value) {
  const name = String(value ?? '').trim().toLowerCase()
  return NODE_RUNTIMES.includes(name) ? name : DEFAULT_NODE_RUNTIME
}

/** 系统 node 的路径；空 = 从 PATH 自动找。存在性在保存时验证，这里只清空白与粘贴带上的引号。 */
export function safeSystemNodePath(value) {
  const text = String(value ?? '').trim().replace(/^"(.*)"$/, '$1').trim()
  if (!text) return ''
  if (text.length > 4096) throw new Error('node 路径太长')
  return text
}

/**
 * 网络代理的三种模式：跟随系统（默认，自己探测系统代理）/ 手动填地址 / 不走代理。
 *
 * 为什么默认「跟随系统」：Node 的全局 fetch 既不看系统代理、也不看 HTTP_PROXY，于是
 * 「浏览器能上网、启动器却 fetch failed」——issue #32 的「第一次启动读取版本超时」就是这么
 * 来的。装了代理软件的用户多半只勾过「系统代理」，所以默认跟着它走，什么都不用填。
 */
export const PROXY_MODES = ['off', 'system', 'manual']
export const DEFAULT_PROXY_MODE = 'system'

export function safeProxyMode(value) {
  const name = String(value ?? '').trim().toLowerCase()
  return PROXY_MODES.includes(name) ? name : DEFAULT_PROXY_MODE
}

/**
 * 启动项自己的代理模式：在全局三档之上多一档「inherit」（继承全局设置）。
 * 默认值没有字段（存盘时不写），只有显式选了非 inherit 才在启动项上落字段——
 * 这样老启动项、别的入口保存的启动项读回来全是 inherit，行为和改动前一致。
 */
export const LAUNCH_PROXY_MODES = ['inherit', 'system', 'manual', 'off']
export const DEFAULT_LAUNCH_PROXY_MODE = 'inherit'

export function safeLaunchProxyMode(value) {
  const name = String(value ?? '').trim().toLowerCase()
  return LAUNCH_PROXY_MODES.includes(name) ? name : DEFAULT_LAUNCH_PROXY_MODE
}

export function safeLaunchProxyUrl(value) {
  return safeProxyUrl(value)
}

/**
 * 代理地址规范化：认 `http://127.0.0.1:7890`，也认只填 `127.0.0.1:7890` 的简写；路径和
 * 查询串丢掉（代理地址没有这些）。认不出来返回空串——探测系统代理时用这个版本，探测不该抛错。
 */
export function normalizeProxyUrl(value) {
  const text = String(value ?? '').trim()
  if (!text) return ''
  // 全角/中文之类直接不认：URL 解析会把「不是地址」这种拼成 xn-- 开头的域名，
  // 那还不如老实说填错了（代理地址本来就是 ASCII 那套东西）
  if (/[^\x20-\x7e]/.test(text)) return ''
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`
  let url
  try {
    url = new URL(withScheme)
  } catch {
    return ''
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return ''
  if (!url.hostname || !/^[A-Za-z0-9._-]+$/.test(url.hostname)) return ''
  const auth = url.username ? `${url.username}${url.password ? `:${url.password}` : ''}@` : ''
  return `${url.protocol}//${auth}${url.host}`
}

/**
 * 手动填的代理地址：认得出来就用，认不出来把原因说清楚（页面直接显示给用户）。
 * socks 单独给一句——代理软件里的 socks 端口填进来是最常见的错，而它必须换成 http（混合）端口。
 */
export function safeProxyUrl(value) {
  const text = String(value ?? '').trim()
  if (!text) return ''
  const normalized = normalizeProxyUrl(text)
  if (!normalized) {
    if (/^socks/i.test(text)) {
      throw new Error('只支持 http 代理：请填代理软件里的 http（混合）端口，socks 端口连不上')
    }
    throw new Error('代理地址填得不对，形如 http://127.0.0.1:7890')
  }
  return normalized
}

/**
 * 打开 dsh 页面的方式：
 *
 * - tab：系统默认浏览器的标签页；
 * - app：用 Chromium 系浏览器的应用窗口打开（Chrome/Edge 的 --app=…，没有地址栏，更像
 *   一个 App）。找不到 Chrome/Edge 就退回标签页，所以这个选项是「尽量」而不是「必须」；
 * - window：装进启动器自己的窗口（原生外壳再开一个窗口承载 dsh 界面），完全不
 *   经过浏览器进程——关窗口、托盘、退出都由启动器自己说了算。它只在原生外壳托管下成立
 *   （外壳设了 DSH_APP_WINDOW=1，并在 stdout 上收约定标记），源码运行（npm start）时选它
 *   会安静地退回标签页，不会开出一个没人管的窗口。
 * - internal（默认）：在启动器主窗口的原生标签页里打开，每个实例保留自己的页面；需要新版外壳
 *   报告 DSH_INTERNAL_TABS=1，旧外壳与源码运行时退回系统浏览器。
 */
// internal 保留在主窗口的标签页中；与另开一个桌面窗口的 window 分开，旧设置仍按原义打开。
export const OPEN_MODES = ['tab', 'app', 'window', 'internal']
export const DEFAULT_OPEN_MODE = 'internal'

export function safeOpenMode(value) {
  const name = String(value ?? '').trim()
  return OPEN_MODES.includes(name) ? name : DEFAULT_OPEN_MODE
}

/** 按下载源把发布页地址展开成待试列表：国内加速是镜像优先、直连兜底。 */
export function updateUrlCandidates(url, source = DEFAULT_UPDATE_SOURCE) {
  const direct = String(url ?? '').trim()
  if (!direct) return []
  const prefixes = UPDATE_SOURCES[safeUpdateSource(source)] || []
  return [...prefixes.map((prefix) => `${prefix}${direct}`), direct]
}

/** dsh 用户目录（DSH_HOME）：留空用默认 ~/.dsh；填了必须是绝对路径，且不能落在安装目录内。 */
export function safeDshHome(dir, { installDir = fileManager.installDir() } = {}) {
  if (dir === undefined || dir === null) return ''
  if (typeof dir !== 'string') throw new Error('dsh 用户目录填一个路径，别填别的')
  const trimmed = dir.trim()
  if (!trimmed) return ''
  if (!isAbsolute(trimmed)) throw new Error('请使用绝对路径（例如 D:\\dsh-home）')
  const resolved = resolve(trimmed)
  // 升级或卸载启动器时会清理整个安装目录（并触发 NSIS 复制到 Temp 引发启发式误杀），
  // 放在安装目录内的 .dsh 会在升级时丢失数据。
  if (installDir && fileManager.containsPath(installDir, resolved)) {
    throw new Error(`不能把 dsh 用户目录设在启动器安装目录内（${installDir}）：升级或卸载启动器时会清空安装目录，请选其他位置`)
  }
  return resolved
}

/**
 * 旧设置里的「项目目录」：数据目录当时固定是 `<项目>/.dsh`。项目目录这个概念已经下线，
 * 这个校验只留给 safeLaunchPresets 做迁移——把那种启动项的数据目录补成 `<项目>/.dsh`。
 */
export function safeWorkdir(dir) {
  if (dir === undefined || dir === null) return ''
  if (typeof dir !== 'string') throw new Error('项目目录填一个路径，别填别的')
  const trimmed = dir.trim()
  if (!trimmed) return ''
  if (!isAbsolute(trimmed)) throw new Error('请使用绝对路径（例如 D:\\projects\\demo）')
  return resolve(trimmed)
}


/** 启动项跑在哪里：Windows 本机，还是某个 WSL 发行版。 */
export const WSL_BACKENDS = ['local', 'wsl']
/** 首版只做 wrapper：wsl.exe 前台拉起，脚本 exec dsh；systemd 模式后续再加。 */
export const DEFAULT_WSL_SERVICE_MODE = 'wrapper'
export const DEFAULT_WSL = {
  defaultDistro: '',
  defaultServiceMode: DEFAULT_WSL_SERVICE_MODE,
  defaultHome: '',
  dshCommand: 'dsh',
  stopAttached: false,
}

/**
 * WSL 发行版名：docker-desktop 之类的辅助发行版在探测时会被过滤掉，这里只做通用形状校验。
 * 名称允许空格和中文（wsl --list 里确实可能出现），但不允许控制字符和斜杠。
 */
export function safeWslDistro(value) {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') throw new Error('WSL 发行版填一个名称，别填别的')
  const trimmed = value.trim()
  if (!trimmed) return ''
  if (trimmed.length > 64 || /[\x00-\x1f\x7f/]/.test(trimmed)) throw new Error('WSL 发行版名称不合法')
  return trimmed
}

/**
 * WSL 用户：空 = 用发行版的默认登录用户。校验沿用 ZCode 的规则
 * （1–64 字符、禁控制字符和 : / \），另外去掉首尾空白。
 */
export function safeWslUser(value) {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') throw new Error('WSL 用户填一个用户名，别填别的')
  const trimmed = value.trim()
  if (!trimmed) return ''
  if (!isValidWslUser(trimmed)) throw new Error('WSL 用户名不合法（1-64 个字符，不能含 : / \\ 和控制字符）')
  return trimmed
}

/** 「从选择窗里隐藏」的 WSL 发行版：只是不显示，不卸载、不删文件。 */
export function safeWslHiddenDistros(value) {
  const out = []
  for (const item of Array.isArray(value) ? value : []) {
    let name = ''
    try { name = safeWslDistro(item) } catch { continue }
    if (name && !out.includes(name)) out.push(name)
    if (out.length >= 50) break
  }
  return out
}

/**
 * WSL 里的路径：绝对路径或 ~/ 开头。不能用 node:path 的 isAbsolute——那是 Windows 的规则，
 * 在 Windows 上 /root/.dsh 会被判成相对路径；这里按 Linux 语义单独校验。
 */
export function safeWslPath(value, label = 'WSL 路径') {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') throw new Error(label + '填一个路径，别填别的')
  let trimmed = value.trim()
  if (!trimmed) return ''
  if (trimmed === '~') return '~'
  if (trimmed.indexOf('~/') === 0) {
    const rest = trimmed.slice(2).split('/').filter(Boolean).join('/')
    return rest ? '~/' + rest : '~'
  }
  if (trimmed.charAt(0) !== '/') throw new Error(label + '要填绝对路径（例如 /root/.dsh）')
  return trimmed.replace(/\/+/g, '/').replace(/\/+$/, '') || '/'
}

/** 全局 WSL 设置：所有字段都做兜底，历史文件里的脏值不会让设置页打不开。 */
export function safeWslSettings(value) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  let defaultDistro = ''
  try { defaultDistro = safeWslDistro(source.defaultDistro) } catch { /* 退回空 */ }
  let defaultHome = ''
  try { defaultHome = safeWslPath(source.defaultHome, 'WSL 用户目录') } catch { /* 退回空 */ }
  let dshCommand = String(source.dshCommand ?? '').trim() || 'dsh'
  if (!/^[A-Za-z0-9._~/-]{1,128}$/.test(dshCommand)) dshCommand = 'dsh'
  return {
    defaultDistro,
    defaultServiceMode: DEFAULT_WSL_SERVICE_MODE,
    defaultHome,
    dshCommand,
    stopAttached: source.stopAttached === true,
  }
}

/** WSL 固定端口按发行版分开存：同一个版本@profile 在不同的发行版里可以各占一个端口。 */
/**
 * WSL 固定端口表。键有两种：
 * - `wsl://<发行版>/<目录>`（wsl.js 的 wslHomeKey）：现在的写法，同一个发行版里不同 DSH_HOME 各钉各的；
 * - 裸发行版名：老写法（整个发行版共用一份），读的时候只当兜底，写的时候逐条挪到目录键下。
 */
export function safeWslPorts(value) {
  const out = {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out
  for (const [rawKey, ports] of Object.entries(value)) {
    const homeKey = /^wsl:\/\/([^/]*)\/(.+)$/.exec(String(rawKey))
    if (homeKey) {
      try {
        if (!safeWslDistro(decodeURIComponent(homeKey[1])) || !decodeURIComponent(homeKey[2]).trim()) continue
      } catch { continue }
      out[rawKey] = safeInstancePorts(ports)
      continue
    }
    let distro = ''
    try { distro = safeWslDistro(rawKey) } catch { continue }
    if (distro) out[distro] = safeInstancePorts(ports)
  }
  return out
}

/** 连接只认 WSL 和 SSH；Docker 暂不支持。 */
export const CONNECTION_KINDS = Object.freeze(['wsl', 'ssh'])
export const SSH_AUTH_TYPES = Object.freeze(['password', 'key', 'agent'])

export function safeConnectionId(value) {
  const text = String(value ?? '').trim().toLowerCase()
  return /^[a-f0-9]{16}$/.test(text) ? text : ''
}

export function safeConnectionName(value) {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') throw new Error('连接名称填一个名字，别填别的')
  const trimmed = value.trim()
  if (!trimmed) return ''
  if (trimmed.length > 32 || /[\x00-\x1f\x7f]/.test(trimmed)) throw new Error('连接名称不合法（1-32 个字符）')
  return trimmed
}

/** SSH 主机：域名、IPv4 或 IPv6 字面量都收；不允许空白、斜杠和控制字符。 */
export function safeSshHost(value) {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') throw new Error('SSH 主机填一个地址，别填别的')
  const trimmed = value.trim()
  if (!trimmed) return ''
  if (trimmed.length > 255 || /[\s/\\\x00-\x1f\x7f]/.test(trimmed)) throw new Error('SSH 主机地址不合法')
  return trimmed
}

export function safeSshPort(value) {
  if (value === undefined || value === null || value === '') return 22
  const port = Number(value)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('SSH 端口应为 1 到 65535')
  return port
}

export function safeSshUsername(value) {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') throw new Error('SSH 用户名填一个用户名，别填别的')
  const trimmed = value.trim()
  if (!trimmed) return ''
  if (trimmed.length > 64 || /[\s:@/\\\x00-\x1f\x7f]/.test(trimmed)) throw new Error('SSH 用户名不合法')
  return trimmed
}

/** 本机私钥路径：允许 ~ 展开，最终存绝对路径。 */
export function safeSshKeyPath(value) {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') throw new Error('私钥路径填一个路径，别填别的')
  let text = value.trim()
  if (!text) return ''
  if (text === '~') text = homedir()
  else if (text === '~/' || text === '~\\') text = homedir()
  else if (text.startsWith('~/') || text.startsWith('~\\')) text = join(homedir(), text.slice(2))
  if (!isAbsolute(text)) throw new Error('私钥路径要用绝对路径（例如 ~/.ssh/id_ed25519）')
  return resolve(text)
}

/** 密文信封由 secret-store 生成；这里只做形状/长度校验，不在这里解密。 */
export function safeSecretEnvelope(value) {
  if (value === undefined || value === null || value === '') return ''
  if (typeof value !== 'string') return ''
  const text = value.trim()
  return /^v1:[A-Za-z0-9+/=]{8,8192}$/.test(text) ? text : ''
}

/** SSH host key 指纹：SHA256:base64。 */
export function safeHostKeyFingerprint(value) {
  if (value === undefined || value === null || value === '') return ''
  const text = String(value).trim()
  return /^SHA256:[A-Za-z0-9+/=]{20,100}$/.test(text) ? text : ''
}

function safeSshConfigAlias(value) {
  if (value === undefined || value === null) return ''
  const text = String(value).trim()
  if (!text) return ''
  if (text.length > 128 || /[\s\x00-\x1f\x7f]/.test(text)) return ''
  return text
}

/** 单条连接：坏数据直接丢，不影响其它连接和启动项。 */
export function safeConnection(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const kind = value.kind === 'ssh' ? 'ssh' : value.kind === 'wsl' ? 'wsl' : ''
  if (!kind) return null
  let name = ''
  try { name = safeConnectionName(value.name) } catch { return null }
  const id = safeConnectionId(value.id) || randomBytes(8).toString('hex')
  if (kind === 'wsl') {
    let wslDistro = ''
    let wslUser = ''
    try {
      wslDistro = safeWslDistro(value.wslDistro)
      wslUser = safeWslUser(value.wslUser)
    } catch { return null }
    if (!wslDistro) return null
    if (!name) name = wslUser ? `${wslDistro} · ${wslUser}` : wslDistro
    if (name.length > 32) name = name.slice(0, 32)
    return { id, name, kind, wslDistro, ...(wslUser ? { wslUser } : {}) }
  }
  let host = ''
  let port = 22
  let username = ''
  let privateKeyPath = ''
  try {
    host = safeSshHost(value.host)
    port = safeSshPort(value.port)
    username = safeSshUsername(value.username)
    privateKeyPath = safeSshKeyPath(value.privateKeyPath)
  } catch { return null }
  if (!host || !username) return null
  let authType = SSH_AUTH_TYPES.includes(value.authType) ? value.authType : (privateKeyPath ? 'key' : 'password')
  // 选了私钥却没填路径的脏设置退回密码，不让连接整体消失。
  if (authType === 'key' && !privateKeyPath) authType = 'password'
  if (!name) name = `${username}@${host}`
  if (name.length > 32) name = name.slice(0, 32)
  const sshConfigAlias = safeSshConfigAlias(value.sshConfigAlias)
  const passwordSecret = safeSecretEnvelope(value.passwordSecret)
  const passphraseSecret = safeSecretEnvelope(value.passphraseSecret)
  const hostKeyFingerprint = safeHostKeyFingerprint(value.hostKeyFingerprint)
  return {
    id, name, kind, host, port, username, authType,
    ...(privateKeyPath ? { privateKeyPath } : {}),
    ...(sshConfigAlias ? { sshConfigAlias } : {}),
    ...(passwordSecret ? { passwordSecret } : {}),
    ...(passphraseSecret ? { passphraseSecret } : {}),
    ...(hostKeyFingerprint ? { hostKeyFingerprint } : {}),
  }
}

/** 连接表：按 id 和目标去重，最多 50 条。 */
export function safeConnections(value) {
  const out = []
  const ids = new Set()
  const targets = new Set()
  for (const item of Array.isArray(value) ? value : []) {
    const connection = safeConnection(item)
    if (!connection) continue
    const target = connection.kind === 'wsl'
      ? `wsl\0${connection.wslDistro}\0${connection.wslUser || ''}`
      : `ssh\0${connection.username}@${connection.host}:${connection.port}`
    if (ids.has(connection.id) || targets.has(target)) continue
    ids.add(connection.id)
    targets.add(target)
    out.push(connection)
    if (out.length >= 50) break
  }
  return out
}

/** SSH 固定端口按连接分开存：键是连接 id。 */
export function safeSshPorts(value) {
  const out = {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out
  for (const [rawId, ports] of Object.entries(value)) {
    const id = safeConnectionId(rawId)
    if (id) out[id] = safeInstancePorts(ports)
  }
  return out
}

/** 旧启动项第一次被读到时补出稳定的 WSL 连接：同一发行版+用户始终落到同一个 id。 */
function migrateLegacyWslPresets(presets, connections, wsl) {
  const list = Array.isArray(connections) ? connections.slice() : []
  const byId = new Map(list.map((item) => [item.id, item]))
  const usedNames = new Set(list.map((item) => item.name))
  const uniqueName = (base) => {
    let name = base.slice(0, 32)
    for (let n = 2; usedNames.has(name) && n < 100; n += 1) name = `${base.slice(0, 28)} (${n})`
    usedNames.add(name)
    return name
  }
  const next = (Array.isArray(presets) ? presets : []).map((item) => {
    if (!item || typeof item !== 'object' || item.backend !== 'wsl') return item
    let distro = ''
    let user = ''
    try {
      distro = safeWslDistro(item.wslDistro) || String(wsl?.defaultDistro || '')
      user = safeWslUser(item.wslUser)
    } catch { return item }
    if (!distro) return item
    let connection = item.connectionId ? byId.get(safeConnectionId(item.connectionId)) : null
    if (!connection || connection.kind !== 'wsl') {
      connection = list.find((entry) => entry.kind === 'wsl' && entry.wslDistro === distro && (entry.wslUser || '') === user) || null
    }
    if (!connection) {
      const id = createHash('sha1').update(`wsl\0${distro}\0${user}`).digest('hex').slice(0, 16)
      connection = byId.get(id) || {
        id,
        name: uniqueName(user ? `${distro} · ${user}` : distro),
        kind: 'wsl',
        wslDistro: distro,
        ...(user ? { wslUser: user } : {}),
      }
      if (!byId.has(id)) {
        byId.set(id, connection)
        list.push(connection)
      }
    }
    if (item.connectionId === connection.id && item.remoteHome === (item.wslHome || '')) return item
    return { ...item, connectionId: connection.id, ...(item.wslHome ? { remoteHome: item.wslHome } : {}) }
  })
  return { presets: next, connections: list }
}

export function safeDshHomes(value) {
  const homes = new Map()
  for (const item of Array.isArray(value) ? value : []) {
    try {
      const home = safeDshHome(item)
      if (home) homes.set(fileManager.pathKey(home), home)
    } catch {}
  }
  return [...homes.values()]
}

/** 目录标题只用于管理界面，实际路径仍作为环境的稳定标识。 */
export function safeDshHomeNames(value) {
  const names = {}
  for (const [path, label] of Object.entries(value && typeof value === 'object' && !Array.isArray(value) ? value : {})) {
    try {
      const home = safeDshHome(path)
      const name = typeof label === 'string' ? label.trim() : ''
      if (home && name && name.length <= 64 && !/[\x00-\x1f\x7f]/.test(name)) names[home] = name
    } catch {}
  }
  return names
}

/**
 * 远端用户目录登记（WSL / SSH）：与本机 dshHomes 分开存放，避免 Linux 路径被 Windows 的 safeDshHome 拒掉。
 * 每条记录挂到一个已配置的连接（connectionId），remoteHome 默认为 `~/.dsh`。
 */
export function safeRemoteDshHomes(value) {
  const list = []
  const seen = new Set()
  for (const item of Array.isArray(value) ? value : []) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const kind = item.kind === 'ssh' ? 'ssh' : item.kind === 'wsl' ? 'wsl' : ''
    if (!kind) continue
    const connectionId = safeConnectionId(item.connectionId)
    let wslDistro = ''
    let wslUser = ''
    let remoteHome = ''
    try {
      if (kind === 'wsl') {
        wslDistro = safeWslDistro(item.wslDistro)
        wslUser = safeWslUser(item.wslUser)
      }
      remoteHome = safeWslPath(item.remoteHome, '远端用户目录') || '~/.dsh'
    } catch { continue }
    if (kind === 'ssh' && !connectionId) continue
    if (kind === 'wsl' && !connectionId && !wslDistro) continue
    const dedupeKey = `${kind}:${connectionId || wslDistro}:${remoteHome}`
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)
    const rawName = typeof item.name === 'string' ? item.name.trim() : ''
    const name = rawName && rawName.length <= 64 && !/[\x00-\x1f\x7f]/.test(rawName) ? rawName : ''
    const id = typeof item.id === 'string' && /^[a-f0-9]{16}$/.test(item.id)
      ? item.id
      : createHash('sha256').update(dedupeKey).digest('hex').slice(0, 16)
    list.push({
      id,
      kind,
      ...(connectionId ? { connectionId } : {}),
      ...(wslDistro ? { wslDistro } : {}),
      ...(wslUser ? { wslUser } : {}),
      remoteHome,
      ...(name ? { name } : {}),
    })
    if (list.length >= 50) break
  }
  return list
}

/** dsh 用户目录没配置时的默认位置。 */
export function defaultDshHome() {
  return join(homedir(), '.dsh')
}

/** 远程访问与公网隧道默认配置（默认关闭，不打开任何新端口，对现有用户零行为变化）。 */
export const REMOTE_TUNNEL_MODES = Object.freeze(['quick', 'worker', 'token'])
export const REMOTE_EDGE_IP_VERSIONS = Object.freeze(['auto', '4', '6'])
export const REMOTE_TUNNEL_PROTOCOLS = Object.freeze(['', 'http2', 'quic', 'auto'])
export const DEFAULT_REMOTE_ACCESS = {
  enabled: false,
  gatewayPort: 0,
  bindLan: false,
  // 局域网直连钉哪张网卡：空串 = 自动挑（跳过隧道 / 虚拟网卡），填地址 = 用户点名要那一条。
  lanHost: '',
  customPublicUrl: '',
  tunnel: {
    enabled: false,
    mode: 'quick',
    workerUrl: '',
    inviteCode: '',
    publicUrl: '',
    edgeIPVersion: 'auto',
    protocol: '',
    region: '',
    // 自定义 DNS 解析器（逗号分隔的 IP:端口）。cloudflared 只在 `tunnel run` 上认
    // --dns-resolver-addrs，所以只有 token / worker 模式生效，quick 模式会被忽略（Issue #173）。
    dnsResolvers: '',
  },
}

function safeOptionalHttpUrl(value, label, { strict = false } = {}) {
  if (value === undefined || value === null) return ''
  const text = String(value).trim()
  if (!text) return ''
  if (text.length > 2048 || /[\s\x00-\x1f\x7f]/.test(text)) {
    if (strict) throw new Error(`${label}格式无效`)
    return ''
  }
  let parsed
  try {
    parsed = new URL(text)
  } catch {
    if (strict) throw new Error(`${label}必须是有效的 http:// 或 https:// 地址`)
    return ''
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password || parsed.hash) {
    if (strict) throw new Error(`${label}仅支持无账号密码、无片段的 http:// 或 https:// 地址`)
    return ''
  }
  return parsed.href.replace(/\/+$/, '')
}

/** cloudflared 的 parseResolverAddrPorts 硬性上限：静态 DNS 解析器最多 10 条。 */
const DNS_RESOLVER_MAX = 10

/** 解析单条 `IP:端口`（IPv6 必须写方括号），不合法返回 null。 */
function parseResolverAddrPort(text) {
  const bracketed = /^\[([^\]]+)\]:(\d{1,5})$/.exec(text)
  const plain = bracketed ? null : /^([^\s:]+):(\d{1,5})$/.exec(text)
  const match = bracketed || plain
  if (!match) return null
  const host = match[1]
  const family = isIP(host)
  // cloudflared 用 Go 的 netip.ParseAddrPort：IPv6 必须带方括号，裸 IPv6 会被判成非法
  if (bracketed ? family !== 6 : family !== 4) return null
  const port = Number(match[2])
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null
  return bracketed ? `[${host.toLowerCase()}]:${port}` : `${host.toLowerCase()}:${port}`
}

/**
 * 自定义 DNS 解析器（remoteAccess.tunnel.dnsResolvers）：cloudflared 走 Go 的
 * `netip.ParseAddrPort`，只认 `IPv4:端口` 或 `[IPv6]:端口`，写域名或漏端口会让 cloudflared
 * 直接报 `invalid dns-resolver-addrs provided` 起不来（Issue #173），所以保存和读盘都按同一
 * 规则收口，顺手规整空白、去重并卡住 10 条上限。
 */
function safeDnsResolvers(value, { strict = false } = {}) {
  const rawList = Array.isArray(value) ? value : String(value ?? '').split(',')
  const resolved = []
  for (const item of rawList) {
    const text = String(item ?? '').trim()
    if (!text) continue
    const addr = parseResolverAddrPort(text)
    if (!addr) {
      if (strict) {
        throw new Error('自定义 DNS 解析器要写成 IP:端口，例如 223.5.5.5:53 或 [2400:3200::1]:53（IPv6 需加方括号）')
      }
      return ''
    }
    if (!resolved.includes(addr)) resolved.push(addr)
    if (resolved.length > DNS_RESOLVER_MAX) {
      if (strict) throw new Error(`自定义 DNS 解析器最多 ${DNS_RESOLVER_MAX} 条`)
      return ''
    }
  }
  return resolved.join(',')
}

/**
 * 局域网地址：只收能绑的 IPv4。回环、通配和组播 / 保留段绑上了也没有设备连得到，
 * 与其让用户对着一个永远连不上的地址排查，不如在保存时就拒掉（读盘时退回自动）。
 * 地址是否仍在这台机器的网卡上由运行期判断（见 remote-access.js 的 resolveGatewayLanHost）。
 */
function safeLanHost(value, { strict = false } = {}) {
  const text = String(value ?? '').trim()
  if (!text) return ''
  const [first] = text.split('.').map(Number)
  if (isIPv4(text) && first !== 0 && first !== 127 && first < 224) return text
  if (strict) throw new Error('局域网地址要填本机网卡上的 IPv4 地址，例如 192.168.1.10')
  return ''
}

/**
 * 远程访问配置校验：
 * - strict=false（读盘兜底）：坏字段退回默认值，避免历史脏配置让启动器打不开；
 * - strict=true（用户保存）：显式填错时把中文原因抛回页面；
 * - 安全红线：永远剥离 `tunnel.token`，防止 Cloudflare Tunnel 明文凭证落进 settings.json。
 */
export function safeRemoteAccess(value, { strict = false } = {}) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  const rawTunnel = source.tunnel && typeof source.tunnel === 'object' && !Array.isArray(source.tunnel)
    ? source.tunnel
    : {}

  let gatewayPort = 0
  if (source.gatewayPort !== undefined && source.gatewayPort !== null && source.gatewayPort !== '') {
    const num = Number(source.gatewayPort)
    if (Number.isInteger(num) && num >= 0 && num <= 65535) {
      gatewayPort = num
    } else if (strict) {
      throw new Error('远程网关端口应为 0（自动）或 1-65535 之间的整数')
    }
  }

  const customPublicUrl = safeOptionalHttpUrl(source.customPublicUrl, '自定义访问地址', { strict })

  const rawMode = String(rawTunnel.mode ?? '').trim().toLowerCase()
  let mode = DEFAULT_REMOTE_ACCESS.tunnel.mode
  if (rawMode) {
    if (REMOTE_TUNNEL_MODES.includes(rawMode)) mode = rawMode
    else if (strict) throw new Error('隧道模式只能选 quick、worker 或 token')
  }

  const workerUrl = safeOptionalHttpUrl(rawTunnel.workerUrl, 'Worker 地址', { strict })
  const publicUrl = safeOptionalHttpUrl(rawTunnel.publicUrl, '绑定域名地址', { strict })

  const inviteRaw = String(rawTunnel.inviteCode ?? '').trim()
  let inviteCode = ''
  if (inviteRaw) {
    if (inviteRaw.length > 256 || /[\x00-\x1f\x7f]/.test(inviteRaw)) {
      if (strict) throw new Error('邀请码格式无效（上限 256 字符）')
    } else {
      inviteCode = inviteRaw
    }
  }

  const rawEdge = String(rawTunnel.edgeIPVersion ?? '').trim().toLowerCase()
  let edgeIPVersion = DEFAULT_REMOTE_ACCESS.tunnel.edgeIPVersion
  if (rawEdge) {
    if (REMOTE_EDGE_IP_VERSIONS.includes(rawEdge)) edgeIPVersion = rawEdge
    else if (strict) throw new Error('边缘 IP 策略只能选 auto、4 或 6')
  }

  const rawProto = String(rawTunnel.protocol ?? '').trim().toLowerCase()
  let protocol = ''
  if (rawProto) {
    if (REMOTE_TUNNEL_PROTOCOLS.includes(rawProto)) protocol = rawProto
    else if (strict) throw new Error('隧道协议只能选留空、http2、quic 或 auto')
  }

  const rawRegion = String(rawTunnel.region ?? '').trim()
  let region = ''
  if (rawRegion) {
    if (/^[A-Za-z0-9_-]{1,32}$/.test(rawRegion)) region = rawRegion
    else if (strict) throw new Error('边缘区域参数格式无效')
  }

  const rawDns = String(rawTunnel.dnsResolvers ?? '').trim()
  const dnsResolvers = rawDns ? safeDnsResolvers(rawDns, { strict }) : ''

  return {
    enabled: source.enabled === true,
    gatewayPort,
    bindLan: source.bindLan === true,
    lanHost: safeLanHost(source.lanHost, { strict }),
    customPublicUrl,
    tunnel: {
      enabled: rawTunnel.enabled === true,
      mode,
      workerUrl,
      inviteCode,
      publicUrl,
      edgeIPVersion,
      protocol,
      region,
      dnsResolvers,
    },
  }
}

/** 新用户引导的保存状态：目前只有 dshx CLI 技能这一项，只收明确的 true，脏值一律当没关过。 */
export function safeOnboarding(value) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  return {
    dshxSkillDismissed: source.dshxSkillDismissed === true,
  }
}

/**
 * 版本安装方式：
 * - pnpm（默认）：优先用内置 pnpm 11 装到共享 store，失败自动回退 npm；
 * - pnpm-only：只用 pnpm，失败直接报错不回退；
 * - npm：直接用传统 npm 安装。
 * 老配置/脏值都回默认 pnpm。
 */
export const VERSION_INSTALL_METHODS = ['pnpm', 'pnpm-only', 'npm']
export const DEFAULT_VERSION_INSTALL_METHOD = 'pnpm'

export function safeVersionInstallMethod(value) {
  const name = String(value ?? '').trim().toLowerCase()
  // 早期草稿里的 auto 就是「pnpm 优先、失败回退 npm」，读到时按默认处理
  if (name === 'auto') return DEFAULT_VERSION_INSTALL_METHOD
  return VERSION_INSTALL_METHODS.includes(name) ? name : DEFAULT_VERSION_INSTALL_METHOD
}

export const DEFAULTS = {
  dataDir: '',
  port: DEFAULT_PORT,
  profile: DEFAULT_PROFILE,
  // 手工钉死的端口优先于自动记忆的端口，见 safeInstancePorts。
  instancePorts: {},
  // 额外 DSH_HOME 的固定端口；默认目录仍沿用 instancePorts。
  environmentPorts: {},
  // 自动端口按目录与实例记忆，不混进手工设置，避免点击「自动」清掉站点身份。
  autoPorts: {},
  // 旧设置没有启动项时，读取侧会补上内置默认项，首次使用无需先填参数。
  launchPresets: [],
  // 可复用的远端连接（WSL / SSH）：启动项只引用 connectionId。
  connections: [],
  // SSH 固定端口按连接分开存：键是连接 id，值是 版本@profile → 端口。
  sshPorts: {},
  // WSL 后端：全局默认发行版 / 默认用户目录 / dsh 命令；具体启动项可以各自覆盖。
  wsl: { ...DEFAULT_WSL },
  // 从选择窗里隐藏的 WSL 发行版（只影响列表；卸载发行版/删文件不归这里管）。
  wslHiddenDistros: [],
  // WSL 固定端口：按发行版分开，键是发行版名，值是 版本@profile → 端口。
  wslPorts: {},
  // 界面语言：system（跟随系统，默认）/ zh / en（settings.json 为准；旧安装器的 lang.txt
  // 只提供首次默认值；没选过时跟随系统语言，非中文环境回退英文）
  lang: '',
  theme: 'system',
  // 视觉配色主题与字体排版预设（与明暗模式正交，不影响外壳 nativeTheme.themeSource）
  themePreset: 'ocean',
  fontPreset: 'system',
  fontScale: 'default',
  // 看板娘（大肥鱼）形象预设：与隐藏开关解耦，脏值回退经典大肥鱼
  mascotStyle: 'classic',
  // 上次新建启动项停在哪个隔离方式档：下次打开「添加启动项」直接落在这里，不用每次重选
  launchIsolation: 'profile',
  panelTransparency: 30,
  reduceMotion: false,
  // 水面是整页 WebGL 动画，默认关掉省 GPU；想要背景的去设置里自己打开
  hideBackground: true,
  hideBigFish: false,
  // 多端同步入口开关：默认关闭，在「设置 → 常规」打开后左下角才显示 GitHub 登录
  multiDeviceSync: false,
  // 新用户引导：关掉或安装过 dshx CLI 技能后不再自动弹（跨浏览器、重启都记住）
  onboarding: { dshxSkillDismissed: false },
  // ---- 桌面端系统开关（Electron 外壳直接读 settings.json，见 shell/prefs.mjs）----
  // Chromium 硬件加速：关闭能规避显卡/驱动导致的白屏与闪退，代价是动画更吃 CPU，重启生效
  hardwareAcceleration: true,
  // 发现更新就默认在后台自动下载，下载完成后由用户确认重启安装
  autoUpdate: true,
  // dsh 实例启动完成 / 启动失败时发桌面通知（外壳实现）
  taskNotifications: true,
  // 通知是否带提示音；关掉只影响启动器自己发的通知
  notificationSound: true,
  // 关窗口 = 隐藏到托盘（开着才有后台实例可找回）；关掉就是真退出
  closeToTray: true,
  // 阻止系统空闲休眠（跑长任务时用）
  keepAwake: false,
  // 内置浏览器不校验 HTTPS 证书（自签名 / 过期证书的站点也能打开），只影响浏览器分区
  browserIgnoreCertificate: false,
  // 多开内存优化默认值（0 表示关闭对应释放/限制）
  tabDiscardMinutes: 10,
  windowDiscardMinutes: 2,
  mainWindowIdleMinutes: 5,
  guestIdleMinutes: 5,
  // V8 老生代堆软上限（MB）：0 = 不注入 --max-old-space-size，交给 V8 默认（按物理内存自适应）。
  // 早先默认写死 1024，旧重插件实例加载到 ~1GB 就 V8 heap OOM（exit 134）；现在默认放开。
  maxOldSpaceSize: 0,
  downloadSource: DEFAULT_SOURCE,
  // 启动器更新的下载源：direct（默认）/ mirror（国内加速）
  updateSource: DEFAULT_UPDATE_SOURCE,
  // 网络代理：off / system（默认，跟随系统）/ manual；手动模式看下面的 proxyUrl
  proxyMode: DEFAULT_PROXY_MODE,
  proxyUrl: '',
  // tab（默认浏览器）/ app（浏览器应用窗口）/ window（独立桌面窗口）/ internal（主窗口标签页）。
  openMode: DEFAULT_OPEN_MODE,
  // dsh 的用户目录（DSH_HOME）。留空 = 默认 ~/.dsh；用户把 .dsh 挪到别的盘时在这里指回去
  dshHome: '',
  // 跑 dsh 用哪个 node：bundled（启动器自带，默认）/ system（系统装的那个；路径留空就按 PATH 找）
  nodeRuntime: DEFAULT_NODE_RUNTIME,
  systemNodePath: '',
  // 单独登记的目录不依赖启动项，删掉最后一个 Profile 后仍能回到这里新建。
  dshHomes: [],
  dshHomeNames: {},
  remoteDshHomes: [],
  // 额外启动参数（一行文本，空格分词，含空格的值用引号包起来）
  args: '',
  // dsh web 的绑定方式：两种都注入 --host 127.0.0.1；lan 时启动器再在局域网 IP 的同一端口上
  // 起反向代理（lan-proxy.js），旧设置里的 0.0.0.0 写法照旧当 lan
  webBind: DEFAULT_WEB_BIND,
  autoStart: false,
  // 官方自定义插件市场的默认索引；已有 Profile 配置优先，不再预装第三方市场。
  pluginMarketSources: ['https://awesome-dsh-plugin.com/index.json'],
  // 可选的自定义应用市场清单 URL；留空时使用主仓库默认清单（离线回退内置兜底 JSON）。
  appMarketUrl: '',
  // 启动失败时按错误点名自动禁用问题插件（兼容模式），再重试
  autoDisablePlugins: true,
  // 装完新版本后自动清理更旧的版本（只留最新的和最近装的一个）。
  // 关掉就全部留着：回退时想退到哪个版本都在，代价是每个版本好几百 MB
  autoCleanVersions: true,
  keepVersions: 2,
  // 新版本默认用 pnpm 共享存储安装（失败自动回退 npm）
  versionInstallMethod: DEFAULT_VERSION_INSTALL_METHOD,
  // 把 dsh 的 shim 目录写进用户 PATH（HKCU\Environment），让系统里也能直接用 dsh
  systemPath: false,
  // 用户在更新弹窗里点过「不更新」的版本 { dsh?, self? }：同一个版本不再提示
  skippedUpdate: {},
  // S3 同步的存储桶（含密钥，本机明文存这个文件里；字段由 safeS3Config 补齐）
  s3: {},
  // WebDAV 同步（地址 + 账号密码，同样是明文存本机）
  webdav: {},
  // 本地目录（手动导出 / 导入；就一个路径）
  folder: {},
  // 单个 ZIP 文件（导出成一个包 / 从包导入）
  zip: {},
  // 同步范围与冲突策略
  sync: {},
  // 移动与远程访问（默认关闭；Cloudflare Tunnel token 单独加密存储，不落进 settings.json）
  remoteAccess: {
    ...DEFAULT_REMOTE_ACCESS,
    tunnel: { ...DEFAULT_REMOTE_ACCESS.tunnel },
  },
}

/** 下载源只认内置选项，历史文件里的脏值回默认镜像。 */
export function safeDownloadSource(value) {
  const name = String(value ?? '').trim()
  return DOWNLOAD_SOURCES[name] ? name : DEFAULT_SOURCE
}

/** 与官方市场一致：索引只接受无账号密码、无片段的 HTTP(S) URL。 */
export function safePluginMarketSources(value) {
  if (!Array.isArray(value)) throw new Error('插件源请填写地址列表')
  if (value.length > 32) throw new Error('插件源最多 32 个')
  const urls = value.map((item) => {
    if (typeof item !== 'string' || !item.trim() || item.length > 4096) throw new Error('插件源请填写完整的 HTTP/HTTPS 索引地址')
    let url
    try { url = new URL(item.trim()) } catch { throw new Error('插件源请填写完整的 HTTP/HTTPS 索引地址') }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.href.includes('#')) {
      throw new Error('插件源仅支持无账号密码、无片段的 HTTP/HTTPS 索引地址')
    }
    return url.href
  })
  return [...new Set(urls)]
}

/** 自定义应用市场清单 URL：留空 = 使用内置官方地址；填了只认无凭据、无片段的 HTTP(S) URL。 */
export function safeAppMarketUrl(value, { strict = false } = {}) {
  return safeOptionalHttpUrl(value, '应用市场清单地址', { strict })
}

/** 端口校验：1-65535 的整数，别的都当成没填（回默认端口）。 */
export function safePort(value) {
  const port = Number(value)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('端口要填 1-65535 之间的整数')
  }
  return port
}

// 版本号字符集的定义在 version.js（环境模块也要用它，又不能反过来 import 设置模块）；
// 这里接着导出，老的引用点不用改。
export { VERSION_RE }

/** profile 名会变成 ~/.dsh/profiles 下的目录名，只允许目录安全字符。 */
export function safeProfile(value) {
  const name = String(value ?? '').trim()
  if (!/^[A-Za-z0-9._-]{1,32}$/.test(name) || name === '.' || name === '..') {
    throw new Error('配置名只能用字母、数字、点、下划线、连字符（1-32 个字符）')
  }
  return name
}

/**
 * 每个实例（版本 × profile）手工钉的固定端口，键形如 `0.1.7@web`。
 *
 * 自动端口首次由系统挑选，之后尽量复用，保留浏览器权限和站点数据；手工固定的端口
 * 不会因为占用而换号。两类记录分开保存。
 *
 * 脏值直接丢掉（不抛）：这张表是「多几个键也无所谓」的附加信息，为了历史文件里的一条
 * 烂数据让整个设置读不出来不划算。键的两段分别按 VERSION_RE / safeProfile 的形状收，
 * 版本与 profile 都不含 @，所以只用认第一个 @。
 */
export function safeInstancePorts(value) {
  const out = {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out
  for (const [rawKey, rawPort] of Object.entries(value)) {
    const key = String(rawKey)
    const at = key.indexOf('@')
    if (at <= 0 || key.indexOf('@', at + 1) !== -1) continue
    const version = key.slice(0, at)
    const profile = key.slice(at + 1)
    if (!VERSION_RE.test(version)) continue
    if (!/^[A-Za-z0-9._-]{1,32}$/.test(profile) || profile === '.' || profile === '..') continue
    const port = Number(rawPort)
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue
    out[key] = port
  }
  return out
}

/** 按绝对目录隔离固定端口，坏的历史数据直接丢弃。 */
export function safeEnvironmentPorts(value) {
  const out = {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out
  for (const [rawHome, ports] of Object.entries(value)) {
    // 远端实例的 home 是 wsl://发行版/路径 或 ssh://连接/路径 的合成键，不是 Windows 路径。
    const remoteKey = String(rawHome)
    if ((remoteKey.startsWith('wsl://') || remoteKey.startsWith('ssh://')) && remoteKey.length <= 1024) {
      out[remoteKey] = safeInstancePorts(ports)
      continue
    }
    let home
    try { home = safeDshHome(rawHome) } catch { continue }
    if (home) out[home] = safeInstancePorts(ports)
  }
  return out
}

export const DEFAULT_LAUNCH_ID = '0000000000000000'
export const DEFAULT_LAUNCH = { id: DEFAULT_LAUNCH_ID, name: 'DSH', version: 'auto', profile: 'web', port: 0 }

/** 没选过版本类型的启动项（含所有老设置）按正式版（还没有正式版时由 effectiveChannel 退档）。 */
export const DEFAULT_UPDATE_CHANNEL = VERSION_CHANNEL.OFFICIAL

/** 启动项的版本类型（自动选版本和更新提醒都按它）；没填回默认，填了认不出的值要报错，别悄悄改成别的类型。 */
export function safeUpdateChannel(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_UPDATE_CHANNEL
  if (!VERSION_CHANNELS.includes(value)) throw new Error('版本类型只能是正式版、RC 或 Alpha')
  return value
}

/** 保留数量有下限，填错不能被当成 0 导致历史版本全部被清走。 */
export function safeKeepVersions(value) {
  if (value === undefined || value === null) return 2
  const count = Number(value)
  if (!Number.isInteger(count) || count < 1 || count > 20) throw new Error('保留版本数量应为 1 到 20')
  return count
}

/** 后台自动卸载 / 空闲释放的分钟数：0 表示关闭，允许 0 到 1440 分钟。 */
export function safeIdleMinutes(value, fallback = 0, label = '空闲超时') {
  if (value === undefined || value === null || value === '') return fallback
  const num = Number(value)
  if (!Number.isInteger(num) || num < 0 || num > 1440) {
    throw new Error(`${label}应为 0（关闭）或 1 到 1440 分钟`)
  }
  return num
}

/** dsh 子进程 V8 老生代堆软上限（MB）：0 表示不主动注入（默认），否则允许 256 到 32768 MB。 */
export function safeMaxOldSpaceSize(value, fallback = 0) {
  if (value === undefined || value === null || value === '') return fallback
  const num = Number(value)
  if (!Number.isInteger(num) || (num !== 0 && (num < 256 || num > 32768))) {
    throw new Error('V8 堆上限应为 0（不限制）或 256 到 32768 MB')
  }
  return num
}

/** 旧版 DEFAULTS.maxOldSpaceSize 写进 settings.json 的值：读取时按旧默认迁成 0，不当作用户显式设置。 */
const LEGACY_MAX_OLD_SPACE_SIZE = 1024

export const LAUNCH_ICONS = ['terminal', 'code', 'globe', 'folder', 'sparkles', 'rocket']

/** 图标只收固定名称或小型位图，避免把任意 SVG/外链放进管理页。 */
export function safeLaunchIcon(value) {
  if (value === undefined || value === '' || LAUNCH_ICONS.includes(value)) return value || 'terminal'
  if (typeof value !== 'string' || value.length > 131072) throw new Error('图标图片过大或格式不支持')
  const match = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(value)
  if (!match) throw new Error('图标只支持 PNG、JPEG 或 WebP 图片')
  const bytes = Buffer.from(match[2], 'base64')
  const valid = match[1] === 'png' ? bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))
    : match[1] === 'jpeg' ? bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
      : bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP'
  if (!valid) throw new Error('图标图片格式无效')
  return value
}

/** 启动项数量上限：应用市场上线后用户常同时保留多个应用入口，放宽至 60。 */
export const LAUNCH_PRESETS_MAX = 60
const SOURCE_APP_ID_RE = /^[a-z0-9][a-z0-9-]{1,47}$/
const SOURCE_APP_VERSION_RE = /^[0-9A-Za-z._+-]{1,24}$/

/** 历史设置里的坏启动项直接丢弃；默认入口始终存在，旧用户也无需迁移操作。 */
export function safeLaunchPresets(value) {
  const seen = new Set()
  const presets = (Array.isArray(value) ? value : []).slice(0, LAUNCH_PRESETS_MAX).flatMap((item) => {
    if (!item || typeof item !== 'object') return []
    const id = String(item.id ?? '')
    const name = String(item.name ?? '').trim()
    const version = String(item.version ?? '')
    let profile
    try { profile = safeProfile(item.profile) } catch { return [] }
    const port = Number(item.port ?? 0)
    if (!/^[a-f0-9]{16}$/.test(id) || seen.has(id) || !name || name.length > 32
      || !VERSION_RE.test(version) || !Number.isInteger(port) || port < 0 || port > 65535) return []
    seen.add(id)
    let icon = 'terminal'
    try { icon = safeLaunchIcon(item.icon) } catch { /* 旧设置里的坏图片退回默认图标，保留启动项。 */ }
    // backend 只认显式写出的 wsl / ssh；老启动项没有这个字段，仍按本机处理。
    const backend = item.backend === 'ssh' ? 'ssh' : item.backend === 'wsl' ? 'wsl' : 'local'
    const connectionId = safeConnectionId(item.connectionId)
    const remote = backend !== 'local'
    // SSH 必须有连接；WSL 老启动项允许暂时没有 connectionId（读取时会自动补）。
    if (backend === 'ssh' && !connectionId) return []
    let remoteHome = ''
    let workdir = ''
    if (remote) {
      try {
        remoteHome = safeWslPath(item.remoteHome ?? item.wslHome, '远端用户目录')
        workdir = safeWslPath(item.workdir ?? item.wslWorkdir, '远端项目目录')
      } catch { return [] }
    }
    let wslDistro = ''
    let wslHome = ''
    let wslWorkdir = ''
    let wslUser = ''
    if (backend === 'wsl') {
      // WSL 项不碰 Windows 的 safeDshHome / safeWorkdir：那些函数要求盘符绝对路径，
      // 会把 /root/.dsh 当相对路径拒掉。路径按 Linux 语义单独校验。
      try {
        wslDistro = safeWslDistro(item.wslDistro)
        wslHome = remoteHome
        wslWorkdir = workdir
        wslUser = safeWslUser(item.wslUser)
      } catch { return [] }
    }
    let dshHome = ''
    if (backend === 'local') {
      try { dshHome = safeDshHome(item.dshHome) } catch { return [] }
      // 旧设置里只写了项目目录的启动项：按当时的规则把数据目录补成 <项目>/.dsh，数据不搬家。
      // 有 dshHome 的以 dshHome 为准（保存过的启动项两者都有，值也是同一个）。
      if (!dshHome && item.workdir != null) {
        try {
          const workdir = safeWorkdir(item.workdir)
          if (workdir) dshHome = join(workdir, '.dsh')
        } catch { /* 旧字段坏了就回到默认目录，不丢掉启动项 */ }
      }
    }
    // 启动项最近用过的两个版本（当前用/上一次用）：清理旧版本时按启动项保留，给回退用。
    const usedVersion = String(item.usedVersion ?? '')
    const prevVersion = String(item.prevVersion ?? '')
    // 坏的通道值退回默认而不是丢掉启动项：通道只管提醒，不值得为它让用户的入口消失。
    let updateChannel = DEFAULT_UPDATE_CHANNEL
    try { updateChannel = safeUpdateChannel(item.updateChannel) } catch { /* 保留默认 */ }
    // 启动项用的环境（见 environments.js）。坏值只丢这个字段：启动时的收养会按目录、profile
    // 和版本把它接回原来的环境，不值得为它丢掉整条启动项。
    const environment = typeof item.environment === 'string' && ENVIRONMENT_ID_RE.test(item.environment) ? item.environment : ''
    // 启动项级代理：只有本机启动项有意义（远端实例的网络出口在远端机器上）。
    // 坏的模式/地址只丢这两个字段、退回继承全局，不值得为它让整个启动项消失。
    let proxyMode = ''
    let proxyUrl = ''
    if (backend === 'local') {
      const mode = safeLaunchProxyMode(item.proxyMode)
      if (mode !== DEFAULT_LAUNCH_PROXY_MODE) {
        if (mode === 'manual') {
          try { proxyUrl = safeLaunchProxyUrl(item.proxyUrl) } catch { proxyUrl = '' }
          if (proxyUrl) proxyMode = mode
        } else {
          proxyMode = mode
        }
      }
    }
    // 远端启动项可额外绑定远端设备上的环境 ID（与本机 environment 分开存放，避免本机环境收养误碰远端项）。
    const environmentId = remote && typeof item.environmentId === 'string' && ENVIRONMENT_ID_RE.test(item.environmentId) ? item.environmentId : ''
    // 应用市场来源溯源字段：用于检测配方更新与展示来源徽标；脏值只丢该字段不丢整条启动项。
    const sourceAppId = typeof item.sourceAppId === 'string' && SOURCE_APP_ID_RE.test(item.sourceAppId.trim())
      ? item.sourceAppId.trim() : ''
    const sourceAppVersion = sourceAppId && typeof item.sourceAppVersion === 'string' && SOURCE_APP_VERSION_RE.test(item.sourceAppVersion.trim())
      ? item.sourceAppVersion.trim() : ''
    const sourceRegistryUrl = sourceAppId ? safeAppMarketUrl(item.sourceRegistryUrl, { strict: false }) : ''
    return [{ id, name, version, profile, port,
      ...(environment ? { environment } : {}),
      ...(environmentId ? { environmentId } : {}),
      ...(sourceAppId ? { sourceAppId } : {}),
      ...(sourceAppVersion ? { sourceAppVersion } : {}),
      ...(sourceRegistryUrl ? { sourceRegistryUrl } : {}),
      ...(item.autoLaunch === true ? { autoLaunch: true } : {}),
      ...(updateChannel !== DEFAULT_UPDATE_CHANNEL ? { updateChannel } : {}),
      ...(proxyMode ? { proxyMode, ...(proxyMode === 'manual' ? { proxyUrl } : {}) } : {}),
      // auto 只是启动项的取值方式，不是用过的版本；留在历史里会把清理规则带偏。
      ...(VERSION_RE.test(usedVersion) && usedVersion !== 'auto' ? { usedVersion } : {}),
      ...(VERSION_RE.test(prevVersion) && prevVersion !== 'auto' ? { prevVersion } : {}),
      ...(dshHome ? { dshHome } : {}),
      ...(connectionId ? { connectionId } : {}),
      ...(remote ? { remoteHome, ...(workdir ? { workdir } : {}) } : {}),
      ...(backend === 'wsl' ? { backend: 'wsl', ...(wslDistro ? { wslDistro } : {}), ...(wslHome ? { wslHome } : {}), ...(wslWorkdir ? { wslWorkdir } : {}), ...(wslUser ? { wslUser } : {}), wslServiceMode: DEFAULT_WSL_SERVICE_MODE } : {}),
      ...(backend === 'ssh' ? { backend: 'ssh' } : {}),
      ...(icon !== 'terminal' ? { icon } : {}) }]
  })
  const builtin = presets.find((item) => item.id === DEFAULT_LAUNCH_ID) || { ...DEFAULT_LAUNCH }
  if (builtin.name === '默认启动') builtin.name = 'DSH'
  // 内置项只保证存在，不强制置顶；用户拖动后的顺序也要穿过保存和重启。
  return (presets.some((item) => item.id === DEFAULT_LAUNCH_ID) ? presets : [builtin, ...presets]).slice(0, LAUNCH_PRESETS_MAX)
}

/**
 * 把「额外启动参数」那行文本切成 argv：空白分词，单双引号里的内容原样保留
 * （`--msg "hello world"` → ['--msg', 'hello world']）。未闭合的引号按到行尾处理。
 */
export function parseArgs(text) {
  const out = []
  let current = ''
  let quote = ''
  let quoted = false
  for (const ch of String(text ?? '')) {
    if (quote) {
      if (ch === quote) quote = ''
      else current += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      quoted = true
      continue
    }
    if (/\s/.test(ch)) {
      if (current || quoted) out.push(current)
      current = ''
      quoted = false
      continue
    }
    current += ch
  }
  if (current || quoted) out.push(current)
  return out
}

/** 额外启动参数：只留文本，长度收个口（解析在 server.js 里做）。 */
export function safeArgs(value) {
  const text = String(value ?? '').trim()
  if (text.length > 2000) throw new Error('额外启动参数太长了（上限 2000 字符）')
  return text
}

/** 启动 profile：环境变量 DSH_PROFILE 优先（开发和测试用），其次 settings.json。 */
export function resolveProfile() {
  if (process.env.DSH_PROFILE) {
    try {
      return safeProfile(process.env.DSH_PROFILE)
    } catch { /* 环境变量不合法就退回设置 */ }
  }
  try {
    return safeProfile(loadSettingsSync().profile)
  } catch {
    return DEFAULT_PROFILE
  }
}

/** 界面语言偏好：只认 system / zh / en，其余当没设。 */
export function safeLang(value) {
  const lang = String(value ?? '').trim().toLowerCase()
  return lang === 'en' ? 'en' : lang === 'zh' ? 'zh' : lang === 'system' ? 'system' : ''
}

/** 设置页下拉的回显值：没选过（旧设置的空值）按「系统默认」显示。 */
export function safeLangPref(value) {
  return safeLang(value) || 'system'
}

const ZH_RE = /^zh(?:[-_]|$)/i
const EN_RE = /^en(?:[-_]|$)/i

/**
 * 外壳传进来的系统首选语言（DSH_SYSTEM_LANGS，逗号分隔，来自 Electron 的 getPreferredSystemLanguages）。
 * 界面只有中英两种：按用户排的顺序找第一个中文或英文，[ja-JP, zh-Hans-CN] 选中文，
 * [en-US, zh-Hans-CN] 仍是英文；一个都不是就返回 en。没有这个变量（旧外壳、npm start）返回空串。
 */
function preferredSystemLocale(env = process.env) {
  const langs = String(env.DSH_SYSTEM_LANGS || '').split(',').map((item) => item.trim()).filter(Boolean)
  if (!langs.length) return ''
  return langs.find((item) => ZH_RE.test(item) || EN_RE.test(item)) || 'en'
}

/**
 * 系统界面语言：中文环境用 zh，其余（含 C / POSIX / 空值）一律 en。
 * AppImage / deb 没有安装器写 lang.txt，换了 electron-builder 之后的 Windows /
 * macOS 也不再写，所以首次启动的默认语言靠这个决定。
 * 先认外壳给的系统首选语言（见 preferredSystemLocale）：从 Finder / 程序坞启动时没有 LANG，
 * ICU 会量成 en-US，Windows 上 ICU 又跟着区域格式走，都不等于用户的界面语言。
 * 没有外壳的值时才用 ICU 解析出的 locale（源码运行、旧外壳）。
 */
export function systemLang(locale = preferredSystemLocale() || Intl.DateTimeFormat().resolvedOptions().locale) {
  return ZH_RE.test(String(locale ?? '')) ? 'zh' : 'en'
}

/** 页面外观：跟随系统、浅色或深色；历史脏值回到跟随系统。 */
export function safeTheme(value) {
  return value === 'light' || value === 'dark' ? value : 'system'
}

/** 视觉色彩主题预设：仅认 6 套内置色板，脏值退回默认深海蓝。 */
export const THEME_PRESETS = Object.freeze(['ocean', 'graphite', 'sakura', 'forest', 'amber', 'violet'])
export const DEFAULT_THEME_PRESET = 'ocean'

export function safeThemePreset(value) {
  const name = String(value ?? '').trim().toLowerCase()
  return THEME_PRESETS.includes(name) ? name : DEFAULT_THEME_PRESET
}

/** 界面字体预设：仅认 4 套本地字体栈（零外部字体请求），脏值退回系统默认。 */
export const FONT_PRESETS = Object.freeze(['system', 'editorial', 'rounded', 'mono'])
export const DEFAULT_FONT_PRESET = 'system'

export function safeFontPreset(value) {
  const name = String(value ?? '').trim().toLowerCase()
  return FONT_PRESETS.includes(name) ? name : DEFAULT_FONT_PRESET
}

/** 字号密度：三档等比微调，脏值退回标准档，避免撑坏顶栏与标签高度。 */
export const FONT_SCALES = Object.freeze(['compact', 'default', 'comfortable'])
export const DEFAULT_FONT_SCALE = 'default'

export function safeFontScale(value) {
  const name = String(value ?? '').trim().toLowerCase()
  return FONT_SCALES.includes(name) ? name : DEFAULT_FONT_SCALE
}

/** 看板娘（大肥鱼）样式预设：9 套内置形象，历史脏值回退经典款。 */
export const MASCOT_STYLES = Object.freeze(['classic', 'big-fish', 'whale', 'sakura-cat', 'kitsune', 'cyber-fish', 'amber-daisy', 'star-cat', 'snow-dragon'])
export const DEFAULT_MASCOT_STYLE = 'classic'

export function safeMascotStyle(value) {
  const name = String(value ?? '').trim().toLowerCase()
  return MASCOT_STYLES.includes(name) ? name : DEFAULT_MASCOT_STYLE
}

/** 上次新建启动项选的隔离方式：只认三档，其余回到 Profile 隔离。 */
export function safeLaunchIsolation(value) {
  return value === 'home' || value === 'custom' ? value : 'profile'
}

/** 悬浮窗背景透明度，百分比；历史脏值回到默认值。 */
export function safePanelTransparency(value) {
  if (value === null || value === undefined || value === '') return DEFAULTS.panelTransparency
  const number = Number(value)
  return Number.isFinite(number) ? Math.max(0, Math.min(100, Math.round(number))) : DEFAULTS.panelTransparency
}

/**
 * Web 绑定方式：只认 loopback / lan（顺手收下 127.0.0.1 / 0.0.0.0 两种写法），
 * 别的值一律抛错——和端口、profile 一样，显式填错要让用户知道。
 */
export function safeWebBind(value) {
  const mode = String(value ?? '').trim().toLowerCase()
  if (mode === 'loopback' || mode === '127.0.0.1') return 'loopback'
  if (mode === 'lan' || mode === '0.0.0.0') return 'lan'
  throw new Error('Web 绑定只能选 回环(loopback) 或 局域网(lan)')
}

/** 管理页端口：环境变量 PORT（开发和测试用）优先，其次 settings.json。 */
export function resolvePort() {
  const fromEnv = Number(process.env.PORT || 0)
  if (Number.isInteger(fromEnv) && fromEnv > 0) return fromEnv
  try {
    return safePort(loadSettingsSync().port)
  } catch {
    return DEFAULT_PORT
  }
}

/** Web 绑定方式：设置文件里的脏值退回默认（回环），和端口、profile 一个口径。 */
export function resolveWebBind() {
  try {
    return safeWebBind(loadSettingsSync().webBind)
  } catch {
    return DEFAULT_WEB_BIND
  }
}

function hasInstall(dir) {
  return existsSync(join(dir, 'config.json')) || existsSync(join(dir, 'versions'))
}

export function safeDataDir(dir, { installDir = fileManager.installDir() } = {}) {
  if (typeof dir !== 'string' || !dir.trim()) throw new Error('版本目录不能为空')
  const trimmed = dir.trim()
  // 先判再 resolve：resolve 会把相对路径按当前工作目录补齐，补完就永远是绝对路径，
  // 倒过来判等于没有这条校验——用户在设置页填个 dsh-data 会安静地落到启动器所在目录
  if (!isAbsolute(trimmed)) throw new Error('请使用绝对路径')
  const resolved = resolve(trimmed)
  if (installDir && fileManager.containsPath(installDir, resolved)) {
    throw new Error(`不能把版本目录设在启动器安装目录内（${installDir}）：升级或卸载启动器时会清空安装目录，请选其他位置`)
  }
  return resolved
}

/**
 * 核心是不是装在 node_modules 里（`npm i -g dsh-x-core` 那种）。
 * 那种位置不能当数据目录：全局安装可能只读，升级又是整包替换，数据会跟着包一起没。
 */
export function packagedUnderNodeModules(dir = ROOT) {
  return /(^|[\\/])node_modules[\\/]/u.test(String(dir))
}

export function fallbackDataDir() {
  const local = join(ROOT, 'data')
  const installDir = fileManager.installDir()
  const localInsideInstall = Boolean(installDir && fileManager.containsPath(installDir, local))
  if (!localInsideInstall && hasInstall(local)) return local
  const userDir = fileManager.effectiveUserAppDir()
  if (userDir) {
    const roaming = join(userDir, 'data')
    if (hasInstall(roaming)) return roaming
    // 装好的启动器（有原生外壳）一律放每用户目录；macOS 的安装目录在 .app 包里，更是写不得。
    // npm 版的核心在 node_modules 里，同样不能落在包内。
    if (fileManager.launcherExecutable() || packagedUnderNodeModules()) return roaming
  }
  return local
}

function mergeStoredSettings(stored) {
  const merged = { ...DEFAULTS, ...stored }
  if (!('hideBackground' in stored) && 'disableBackgroundAnimation' in stored) {
    merged.hideBackground = stored.disableBackgroundAnimation === true
  }
  delete merged.disableBackgroundAnimation
  // 更新通道开关已撤：通道跟着当前版本走，旧文件里的键顺手清掉
  delete merged.acceptPrerelease
  // 内置插件的预置开关已撤（插件改由整合包分发），旧文件里的键顺手清掉
  delete merged.seedBundled
  delete merged.seedMarket
  try { merged.pluginMarketSources = safePluginMarketSources(merged.pluginMarketSources) } catch { merged.pluginMarketSources = [] }
  merged.appMarketUrl = safeAppMarketUrl(merged.appMarketUrl, { strict: false })
  delete merged.seedMemory
  try { merged.keepVersions = safeKeepVersions(merged.keepVersions) } catch { merged.keepVersions = 2 }
  try { merged.tabDiscardMinutes = safeIdleMinutes(merged.tabDiscardMinutes, DEFAULTS.tabDiscardMinutes, '后台标签卸载超时') } catch { merged.tabDiscardMinutes = DEFAULTS.tabDiscardMinutes }
  try { merged.windowDiscardMinutes = safeIdleMinutes(merged.windowDiscardMinutes, DEFAULTS.windowDiscardMinutes, '隐藏独立窗口释放超时') } catch { merged.windowDiscardMinutes = DEFAULTS.windowDiscardMinutes }
  try { merged.mainWindowIdleMinutes = safeIdleMinutes(merged.mainWindowIdleMinutes, DEFAULTS.mainWindowIdleMinutes, '托盘空闲释放主窗口超时') } catch { merged.mainWindowIdleMinutes = DEFAULTS.mainWindowIdleMinutes }
  try { merged.guestIdleMinutes = safeIdleMinutes(merged.guestIdleMinutes, DEFAULTS.guestIdleMinutes, '侧栏浏览器空闲释放超时') } catch { merged.guestIdleMinutes = DEFAULTS.guestIdleMinutes }
  // 旧版会把默认值 1024 全量写进 settings.json（页面从没暴露过这个输入框，所以带 1024 的老文件
  // 只可能是默认写入的），升级后按旧默认迁成 0（不限制）；带迁移标记的 1024 才是升级后显式设置。
  if (stored.maxOldSpaceSizeMigrated !== true && merged.maxOldSpaceSize === LEGACY_MAX_OLD_SPACE_SIZE) merged.maxOldSpaceSize = 0
  merged.maxOldSpaceSizeMigrated = true
  try { merged.maxOldSpaceSize = safeMaxOldSpaceSize(merged.maxOldSpaceSize, DEFAULTS.maxOldSpaceSize) } catch { merged.maxOldSpaceSize = DEFAULTS.maxOldSpaceSize }
  merged.versionInstallMethod = safeVersionInstallMethod(merged.versionInstallMethod)
  merged.nodeRuntime = safeNodeRuntime(merged.nodeRuntime)
  try { merged.systemNodePath = safeSystemNodePath(merged.systemNodePath) } catch { merged.systemNodePath = '' }
  merged.wsl = safeWslSettings(merged.wsl)
  merged.wslPorts = safeWslPorts(merged.wslPorts)
  merged.sshPorts = safeSshPorts(merged.sshPorts)
  merged.connections = safeConnections(merged.connections)
  // 旧 WSL 启动项还没引用连接：读取时补出稳定的连接并把 connectionId 填回去。
  const migrated = migrateLegacyWslPresets(merged.launchPresets, merged.connections, merged.wsl)
  merged.launchPresets = migrated.presets
  merged.connections = safeConnections(migrated.connections)
  merged.theme = safeTheme(merged.theme)
  merged.themePreset = safeThemePreset(merged.themePreset)
  merged.fontPreset = safeFontPreset(merged.fontPreset)
  merged.fontScale = safeFontScale(merged.fontScale)
  merged.mascotStyle = safeMascotStyle(merged.mascotStyle)
  merged.onboarding = safeOnboarding(merged.onboarding)
  merged.remoteAccess = safeRemoteAccess(merged.remoteAccess)
  return merged
}

/** Windows 上设置文件正被 rename 覆盖时，读会短暂撞上共享冲突，这不是“文件坏了”。 */
function settingsReadContention(error) {
  return Boolean(error) && ['EPERM', 'EACCES', 'EBUSY'].includes(error.code)
}

function sleepSyncMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

let settingsSyncCache = null

export function loadSettingsSync() {
  for (let attempt = 0; ; attempt += 1) {
    try {
      // 先 stat 再读文件：若读取期间发生并发写入，下次 stat 必然不同，不会把旧内容缓存成新 stat。
      const info = statSync(SETTINGS_FILE, { bigint: true })
      if (
        settingsSyncCache
        && settingsSyncCache.file === SETTINGS_FILE
        && settingsSyncCache.mtimeNs === info.mtimeNs
        && settingsSyncCache.ctimeNs === info.ctimeNs
        && settingsSyncCache.size === info.size
        && settingsSyncCache.ino === info.ino
      ) {
        return structuredClone(settingsSyncCache.value)
      }
      const parsed = mergeStoredSettings(JSON.parse(readFileSync(SETTINGS_FILE, 'utf8')))
      settingsSyncCache = {
        file: SETTINGS_FILE,
        mtimeNs: info.mtimeNs,
        ctimeNs: info.ctimeNs,
        size: info.size,
        ino: info.ino,
        value: parsed,
      }
      return structuredClone(parsed)
    } catch (error) {
      // 读失败但文件其实没坏（另一个进程正在替换）时重试；真坏了（没有错误码的 JSON 解析错、
      // 文件不存在）才回默认值。否则并行保存时随便一次读都会把设置“清空”。
      if (!settingsReadContention(error) || attempt >= 10) {
        settingsSyncCache = null
        return structuredClone(DEFAULTS)
      }
      sleepSyncMs(10 * Math.min(attempt + 1, 5))
    }
  }
}

export async function loadSettings() {
  for (let attempt = 0; ; attempt += 1) {
    try {
      // 复用与 loadSettingsSync 同一份高精度文件指纹缓存，避免高频 /api/state 与 /api/settings 重复读盘和 JSON.parse
      const info = await stat(SETTINGS_FILE, { bigint: true })
      if (
        settingsSyncCache
        && settingsSyncCache.file === SETTINGS_FILE
        && settingsSyncCache.mtimeNs === info.mtimeNs
        && settingsSyncCache.ctimeNs === info.ctimeNs
        && settingsSyncCache.size === info.size
        && settingsSyncCache.ino === info.ino
      ) {
        return structuredClone(settingsSyncCache.value)
      }
      const parsed = mergeStoredSettings(JSON.parse(await readFile(SETTINGS_FILE, 'utf8')))
      settingsSyncCache = {
        file: SETTINGS_FILE,
        mtimeNs: info.mtimeNs,
        ctimeNs: info.ctimeNs,
        size: info.size,
        ino: info.ino,
        value: parsed,
      }
      return structuredClone(parsed)
    } catch (error) {
      if (!settingsReadContention(error) || attempt >= 10) return { ...DEFAULTS }
      await new Promise((resolve) => setTimeout(resolve, 10 * Math.min(attempt + 1, 5)))
    }
  }
}

/** 跳过记录只留非空版本号，别让历史文件里的脏值影响更新提示。 */
function normalizeSkippedUpdate(value) {
  const out = {}
  for (const key of ['dsh', 'self']) {
    const version = value && typeof value === 'object' ? value[key] : ''
    if (typeof version === 'string' && version.trim()) out[key] = version.trim()
  }
  return out
}

/** S3 存储桶 + 同步范围：字段补全、脏值回默认；显式填错（桶名、端点）时抛给调用方。 */
export function safeSyncSettings(value) {
  const source = value && typeof value === 'object' ? value : {}
  return {
    // 用哪种远端：s3（默认，老配置里没这个字段就是它）/ webdav
    store: safeStoreType(source.store),
    scopes: safeScopeIds(source.scopes),
    policy: safePolicy(source.policy),
  }
}

// 并行启动会同时保存端口、历史和界面设置，读改写必须串行，避免不同字段相互覆盖。
let settingsWrites = Promise.resolve()
export function saveSettings(patch) {
  const result = settingsWrites.then(() => saveSettingsNow(patch))
  settingsWrites = result.catch(() => {})
  return result
}

async function saveSettingsNow(patch) {
  const current = await loadSettings()
  // 目录列表的增删也在同一读改写队列里，连续操作不会覆盖彼此。
  if (typeof patch === 'function') patch = patch(current)
  if (patch === null || patch === undefined) return current
  const merged = { ...current, ...patch }
  if (merged.dataDir) {
    try { merged.dataDir = safeDataDir(merged.dataDir) } catch { merged.dataDir = inferDataDir() }
  }
  if ('dataDir' in patch && patch.dataDir) merged.dataDir = safeDataDir(patch.dataDir)
  try {
    merged.dshHome = safeDshHome(merged.dshHome)
  } catch {
    merged.dshHome = ''
  }
  if ('dshHome' in patch) merged.dshHome = safeDshHome(patch.dshHome)
  // 历史文件里的脏端口值顺手修回默认；显式改端口时才把错误抛给调用方
  try {
    merged.port = safePort(merged.port)
  } catch {
    merged.port = DEFAULT_PORT
  }
  if ('port' in patch) merged.port = safePort(patch.port)
  // 同端口：脏值顺手修回默认，显式改 profile 时才把错误抛给调用方
  try {
    merged.profile = safeProfile(merged.profile)
  } catch {
    merged.profile = DEFAULT_PROFILE
  }
  if ('profile' in patch) merged.profile = safeProfile(patch.profile)
  merged.args = 'args' in patch ? safeArgs(patch.args) : safeArgs(merged.args)
  merged.instancePorts = safeInstancePorts('instancePorts' in patch ? patch.instancePorts : merged.instancePorts)
  merged.environmentPorts = safeEnvironmentPorts(merged.environmentPorts)
  merged.autoPorts = safeEnvironmentPorts(merged.autoPorts)
  merged.launchPresets = safeLaunchPresets(merged.launchPresets)
  merged.wsl = safeWslSettings('wsl' in patch ? patch.wsl : merged.wsl)
  merged.wslPorts = safeWslPorts('wslPorts' in patch ? patch.wslPorts : merged.wslPorts)
  merged.sshPorts = safeSshPorts('sshPorts' in patch ? patch.sshPorts : merged.sshPorts)
  merged.connections = safeConnections('connections' in patch ? patch.connections : merged.connections)
  merged.wslHiddenDistros = safeWslHiddenDistros('wslHiddenDistros' in patch ? patch.wslHiddenDistros : merged.wslHiddenDistros)
  merged.dshHomes = safeDshHomes(merged.dshHomes)
  merged.dshHomeNames = safeDshHomeNames(merged.dshHomeNames)
  merged.remoteDshHomes = safeRemoteDshHomes(merged.remoteDshHomes)
  merged.lang = 'lang' in patch ? safeLang(patch.lang) : safeLang(merged.lang)
  merged.theme = safeTheme(merged.theme)
  merged.themePreset = safeThemePreset('themePreset' in patch ? patch.themePreset : merged.themePreset)
  merged.fontPreset = safeFontPreset('fontPreset' in patch ? patch.fontPreset : merged.fontPreset)
  merged.fontScale = safeFontScale('fontScale' in patch ? patch.fontScale : merged.fontScale)
  merged.mascotStyle = safeMascotStyle('mascotStyle' in patch ? patch.mascotStyle : merged.mascotStyle)
  merged.onboarding = safeOnboarding('onboarding' in patch ? patch.onboarding : merged.onboarding)
  merged.nodeRuntime = 'nodeRuntime' in patch ? safeNodeRuntime(patch.nodeRuntime) : safeNodeRuntime(merged.nodeRuntime)
  merged.systemNodePath = 'systemNodePath' in patch ? safeSystemNodePath(patch.systemNodePath) : safeSystemNodePath(merged.systemNodePath)
  merged.launchIsolation = safeLaunchIsolation(merged.launchIsolation)
  merged.panelTransparency = safePanelTransparency(merged.panelTransparency)
  merged.reduceMotion = merged.reduceMotion === true
  merged.hideBackground = merged.hideBackground === true
  merged.hideBigFish = merged.hideBigFish === true
  merged.multiDeviceSync = merged.multiDeviceSync === true
  // 桌面端系统开关：只认布尔，脏值回默认（默认开的用 !== false，其余 === true）
  merged.hardwareAcceleration = merged.hardwareAcceleration !== false
  merged.autoUpdate = merged.autoUpdate !== false
  merged.taskNotifications = merged.taskNotifications !== false
  merged.notificationSound = merged.notificationSound !== false
  merged.closeToTray = merged.closeToTray !== false
  merged.keepAwake = merged.keepAwake === true
  // 内置浏览器开关与证书校验：和上面一组同一套布尔语义
  merged.browserIgnoreCertificate = merged.browserIgnoreCertificate === true
  if ('tabDiscardMinutes' in patch) merged.tabDiscardMinutes = safeIdleMinutes(patch.tabDiscardMinutes, DEFAULTS.tabDiscardMinutes, '后台标签卸载超时')
  else { try { merged.tabDiscardMinutes = safeIdleMinutes(merged.tabDiscardMinutes, DEFAULTS.tabDiscardMinutes, '后台标签卸载超时') } catch { merged.tabDiscardMinutes = DEFAULTS.tabDiscardMinutes } }
  if ('windowDiscardMinutes' in patch) merged.windowDiscardMinutes = safeIdleMinutes(patch.windowDiscardMinutes, DEFAULTS.windowDiscardMinutes, '隐藏独立窗口释放超时')
  else { try { merged.windowDiscardMinutes = safeIdleMinutes(merged.windowDiscardMinutes, DEFAULTS.windowDiscardMinutes, '隐藏独立窗口释放超时') } catch { merged.windowDiscardMinutes = DEFAULTS.windowDiscardMinutes } }
  if ('mainWindowIdleMinutes' in patch) merged.mainWindowIdleMinutes = safeIdleMinutes(patch.mainWindowIdleMinutes, DEFAULTS.mainWindowIdleMinutes, '托盘空闲释放主窗口超时')
  else { try { merged.mainWindowIdleMinutes = safeIdleMinutes(merged.mainWindowIdleMinutes, DEFAULTS.mainWindowIdleMinutes, '托盘空闲释放主窗口超时') } catch { merged.mainWindowIdleMinutes = DEFAULTS.mainWindowIdleMinutes } }
  if ('guestIdleMinutes' in patch) merged.guestIdleMinutes = safeIdleMinutes(patch.guestIdleMinutes, DEFAULTS.guestIdleMinutes, '侧栏浏览器空闲释放超时')
  else { try { merged.guestIdleMinutes = safeIdleMinutes(merged.guestIdleMinutes, DEFAULTS.guestIdleMinutes, '侧栏浏览器空闲释放超时') } catch { merged.guestIdleMinutes = DEFAULTS.guestIdleMinutes } }
  if ('maxOldSpaceSize' in patch) {
    merged.maxOldSpaceSize = safeMaxOldSpaceSize(patch.maxOldSpaceSize, DEFAULTS.maxOldSpaceSize)
    merged.maxOldSpaceSizeMigrated = true
  } else {
    if (merged.maxOldSpaceSizeMigrated !== true && merged.maxOldSpaceSize === LEGACY_MAX_OLD_SPACE_SIZE) merged.maxOldSpaceSize = 0
    merged.maxOldSpaceSizeMigrated = true
    try { merged.maxOldSpaceSize = safeMaxOldSpaceSize(merged.maxOldSpaceSize, DEFAULTS.maxOldSpaceSize) } catch { merged.maxOldSpaceSize = DEFAULTS.maxOldSpaceSize }
  }
  // 同 webBind：脏值顺手修回默认（回环），显式改绑定方式时才把错误抛给调用方
  try {
    merged.webBind = safeWebBind(merged.webBind)
  } catch {
    merged.webBind = DEFAULT_WEB_BIND
  }
  if ('webBind' in patch) merged.webBind = safeWebBind(patch.webBind)
  merged.downloadSource = safeDownloadSource(merged.downloadSource)
  merged.updateSource = updateSourceForDownload(merged.downloadSource)
  merged.updateSourceMigrated = true
  merged.openMode = safeOpenMode(merged.openMode)
  if ('openMode' in patch) merged.openMode = safeOpenMode(patch.openMode)
  merged.proxyMode = safeProxyMode(merged.proxyMode)
  if ('proxyMode' in patch) merged.proxyMode = safeProxyMode(patch.proxyMode)
  // 代理地址和端口/profile 同规矩：脏值顺手修回空（当没填），显式填错才把错误抛给页面
  try {
    merged.proxyUrl = safeProxyUrl(merged.proxyUrl)
  } catch {
    merged.proxyUrl = ''
  }
  if ('proxyUrl' in patch) merged.proxyUrl = safeProxyUrl(patch.proxyUrl)
  merged.autoStart = Boolean(merged.autoStart)
  merged.pluginMarketSources = safePluginMarketSources(merged.pluginMarketSources)
  merged.appMarketUrl = safeAppMarketUrl('appMarketUrl' in patch ? patch.appMarketUrl : merged.appMarketUrl, { strict: 'appMarketUrl' in patch })
  delete merged.seedMarket
  merged.autoDisablePlugins = merged.autoDisablePlugins !== false
  merged.autoCleanVersions = merged.autoCleanVersions !== false
  if ('keepVersions' in patch) merged.keepVersions = safeKeepVersions(patch.keepVersions)
  else { try { merged.keepVersions = safeKeepVersions(merged.keepVersions) } catch { merged.keepVersions = 2 } }
  merged.versionInstallMethod = 'versionInstallMethod' in patch
    ? safeVersionInstallMethod(patch.versionInstallMethod)
    : safeVersionInstallMethod(merged.versionInstallMethod)
  merged.skippedUpdate = normalizeSkippedUpdate(merged.skippedUpdate)
  // S3 同步：脏值顺手补全（密钥缺失只是「没配好」，不该让保存失败），显式填错才抛
  merged.s3 = safeS3Config('s3' in patch ? patch.s3 : merged.s3)
  merged.webdav = safeWebdavConfig('webdav' in patch ? patch.webdav : merged.webdav)
  merged.folder = safeFolderConfig('folder' in patch ? patch.folder : merged.folder)
  merged.zip = safeZipConfig('zip' in patch ? patch.zip : merged.zip)
  merged.sync = safeSyncSettings('sync' in patch ? patch.sync : merged.sync)
  merged.remoteAccess = safeRemoteAccess('remoteAccess' in patch ? patch.remoteAccess : merged.remoteAccess, { strict: 'remoteAccess' in patch })
  // 已废弃的 AI 修复配置：清掉历史文件里的残留字段
  for (const key of ['aiRepair', 'aiModel', 'aiBaseURL', 'aiApiKey', 'aiMaxRounds', 'aiAllowDestructive']) {
    delete merged[key]
  }
  await mkdir(SETTINGS_DIR, { recursive: true })
  // 读者包括同步的启动配置查询；用替换文件避免它读到写入一半的 JSON 后退回默认值。
  const temporary = `${SETTINGS_FILE}.${process.pid}.tmp`
  try {
    // 含 S3/WebDAV 凭据：POSIX 下只给属主读写权限（0600），避免同机其他用户读取
    await writeFile(temporary, JSON.stringify(merged, null, 2), { mode: 0o600 })
    // Windows 的短暂读句柄可能拒绝替换，等读者放手再试；始终保留原文件供读取。
    // 全量测试并行跑（几十个服务同时起落）时这种争用会持续更久，所以多留几轮退避。
    for (let attempt = 0; ; attempt++) {
      try { await rename(temporary, SETTINGS_FILE); break }
      catch (error) {
        if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= 10) throw error
        await new Promise((resolve) => setTimeout(resolve, 15 * Math.min(attempt + 1, 6)))
      }
    }
    // 写入完成后立即失效同步读缓存，避免同一文件系统时间刻度内连续写读命中旧快照
    settingsSyncCache = null
  } finally {
    await rm(temporary, { force: true }).catch(() => {})
  }
  return merged
}

/**
 * 迁移前给 settings.json 留一份原样备份；备份已经在就不再覆盖——留下的是「第一次迁移之前」
 * 的那份，之后多少次逐项收养都不会把它换成半新半旧的版本。
 * @returns 这次是否真的写了备份
 */
export async function backupSettingsOnce(suffix) {
  const target = `${SETTINGS_FILE}${suffix}`
  if (existsSync(target) || !existsSync(SETTINGS_FILE)) return false
  await writeFile(target, await readFile(SETTINGS_FILE))
  return true
}

export function inferDataDir() {
  if (process.env.DSH_VERSIONS_DATA) return process.env.DSH_VERSIONS_DATA
  return fallbackDataDir()
}

export function resolveDataDir() {
  const settings = loadSettingsSync()
  if (settings.dataDir) {
    try { return safeDataDir(settings.dataDir) } catch { /* 历史目录落在安装目录内等失效情况，回退默认 */ }
  }
  return inferDataDir()
}

export async function ensureSettings() {
  const stored = await loadSettings()
  let dataDir = ''
  if (stored.dataDir) {
    try { dataDir = safeDataDir(stored.dataDir) } catch { /* 失效目录回退默认 */ }
  }
  if (!dataDir) dataDir = inferDataDir()
  const patch = {}
  if (stored.dataDir !== dataDir) patch.dataDir = dataDir
  // 保留既有的下载源选择，旧更新源字段只作为兼容副本。
  const updateSource = updateSourceForDownload(stored.downloadSource)
  if (stored.updateSource !== updateSource || stored.updateSourceMigrated !== true) {
    Object.assign(patch, { updateSource, updateSourceMigrated: true })
  }
  if (!Object.keys(patch).length) return stored
  return saveSettings(patch)
}
