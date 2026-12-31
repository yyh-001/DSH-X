/**
 * 远程访问公共纯函数、桌面壳路径改写（/_dshx/app）与响应脱敏器。
 *
 * 从 src/remote-access.js 拆出：所有函数无状态、不依赖控制器闭包，
 * 既让 remote-access.js 聚焦入站网关与通道编排，也便于单独复用和测试。
 */
import { sep } from 'node:path'
import { renderQrSvg } from '../qrcode.js'
import {
  COMPRESS_MIN_BYTES,
  DESKTOP_APP_ROOT_PATH,
  appendVaryHeader,
  compressBufferSync,
  negotiateEncoding,
} from '../remote-gateway.js'

export const MAX_JSON_BODY_BYTES = 64 * 1024
export const SHARED_PUBLIC_VISUAL_FILES = new Set([
  'mascot.css',
  'mascot.js',
  'water.js',
  'background-character.webp',
])
export const UNPAIRED_DESKTOP_STATIC_FILES = new Set([
  'launcher.css',
  'theme.css',
  'motion.css',
  'mascot.css',
  'launcher-boot.css',
  'icons.svg',
  'favicon.ico',
  'favicon.png',
  'icon.png',
  'background-character.webp',
])
export const SAFE_PUBLIC_ROOT_JS_RE = /^[a-z0-9._-]+\.js$/i
export const SAFE_MASCOT_ASSET_RE = /^[a-z0-9._-]+\.(?:webp|png|svg)$/i
export const LAUNCH_ID_RE = /^[A-Za-z0-9_-]{1,64}$/

export const VALID_VISUAL_THEMES = new Set(['light', 'dark', 'system'])
export const VALID_MASCOT_STYLES = new Set([
  'classic', 'big-fish', 'whale', 'sakura-cat', 'kitsune', 'cyber-fish',
  'amber-daisy', 'star-cat', 'snow-dragon',
])

export const DESKTOP_APP_PREFIX = '/_dshx/app'
export const DESKTOP_APP_ETAG_TAG = '-dshxapp1'
export const MAX_DESKTOP_REWRITE_BYTES = 16 * 1024 * 1024
export const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailers',
  'transfer-encoding',
  'upgrade',
])

export const STATIC_MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
}

export function sanitizeVisual(raw) {
  if (!raw || typeof raw !== 'object') return null
  const theme = VALID_VISUAL_THEMES.has(String(raw.theme || '').trim().toLowerCase())
    ? String(raw.theme).trim().toLowerCase()
    : ''
  const mascotStyle = VALID_MASCOT_STYLES.has(String(raw.mascotStyle || '').trim().toLowerCase())
    ? String(raw.mascotStyle).trim().toLowerCase()
    : ''
  const out = {}
  if (theme) out.theme = theme
  if (mascotStyle) out.mascotStyle = mascotStyle
  if (typeof raw.hideBigFish === 'boolean') out.hideBigFish = raw.hideBigFish
  if (typeof raw.hideBackground === 'boolean') out.hideBackground = raw.hideBackground
  return Object.keys(out).length ? out : null
}

function stripWeakPrefix(tag) {
  const trimmed = String(tag || '').trim()
  if (trimmed.startsWith('W/') || trimmed.startsWith('w/')) return trimmed.slice(2).trim()
  return trimmed
}

/** 按 RFC 9110 弱比较规则匹配 `If-None-Match` 与当前弱 ETag。 */
export function etagMatchesIfNoneMatch(ifNoneMatch, currentEtag) {
  if (!ifNoneMatch || !currentEtag) return false
  const raw = Array.isArray(ifNoneMatch) ? ifNoneMatch.join(',') : String(ifNoneMatch)
  const trimmed = raw.trim()
  if (!trimmed) return false
  if (trimmed === '*') return true
  const targetOpaque = stripWeakPrefix(currentEtag)
  for (const part of trimmed.split(',')) {
    const token = part.trim()
    if (!token) continue
    if (token === '*') return true
    if (stripWeakPrefix(token) === targetOpaque) return true
  }
  return false
}

export function sendJson(res, status, payload, extraHeaders = {}, req = null) {
  const plainBuf = Buffer.from(JSON.stringify(payload), 'utf8')
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...extraHeaders,
  }
  const method = String(req?.method || '').toUpperCase()
  const statusNoBody = status < 200 || status === 204 || status === 304
  const hasExistingEncoding = Boolean(res.getHeader?.('content-encoding'))
    || Object.keys(headers).some((k) => k.toLowerCase() === 'content-encoding')

  if (!statusNoBody && method !== 'HEAD' && !hasExistingEncoding && plainBuf.byteLength >= COMPRESS_MIN_BYTES) {
    const existingVary = []
    const presetVary = res.getHeader?.('vary')
    if (presetVary) existingVary.push(presetVary)
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === 'vary') {
        existingVary.push(headers[key])
        if (key !== 'vary') delete headers[key]
      }
    }
    headers.vary = appendVaryHeader(existingVary.length ? existingVary : undefined)

    const encoding = req ? negotiateEncoding(req.headers?.['accept-encoding']) : 'identity'
    if (encoding !== 'identity') {
      const compressed = compressBufferSync(plainBuf, encoding)
      headers['content-encoding'] = encoding
      headers['content-length'] = String(compressed.byteLength)
      res.writeHead(status, headers)
      res.end(compressed)
      return
    }
  }

  headers['content-length'] = String(plainBuf.byteLength)
  res.writeHead(status, headers)
  res.end(method === 'HEAD' || statusNoBody ? undefined : plainBuf)
}

export function readJsonBody(req, maxBytes = MAX_JSON_BODY_BYTES) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = []
    let total = 0
    let finished = false
    const fail = (message, statusCode) => {
      if (finished) return
      finished = true
      const err = new Error(message)
      err.statusCode = statusCode
      rejectBody(err)
    }
    req.on('data', (chunk) => {
      if (finished) return
      total += chunk.length
      if (total > maxBytes) {
        req.resume()
        fail('请求体过大', 413)
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (finished) return
      finished = true
      if (!total) {
        resolveBody({})
        return
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks, total).toString('utf8'))
        resolveBody(parsed && typeof parsed === 'object' ? parsed : {})
      } catch {
        const err = new Error('无效的 JSON 请求体')
        err.statusCode = 400
        rejectBody(err)
      }
    })
    req.on('error', (err) => fail(err?.message || '读取请求失败', 400))
  })
}

export function normalizeOrigin(raw) {
  if (!raw || typeof raw !== 'string') return ''
  try {
    const parsed = new URL(raw.trim())
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return ''
    return parsed.origin
  } catch {
    return ''
  }
}

/**
 * 注入到反代原版管理页 `<head>` 顶部的引导垫片：
 * 在首行脚本里透明补齐 `/_dshx/app` 前缀，让原版桌面端管理页零改动跑在网关子路径下。
 */
function buildDesktopAppBootstrapSnippet({ unpaired = false, addHost = false } = {}) {
  const modeFlags = []
  if (unpaired) modeFlags.push('window.__DSHX_REMOTE_UNPAIRED__=true;')
  if (addHost) modeFlags.push('window.__DSHX_REMOTE_ADD_HOST__=true;')
  return [
    '<link rel="manifest" href="/_dshx/m/manifest.json?v=3" />',
    '<link rel="apple-touch-icon" href="/_dshx/m/icon-maskable.png" />',
    '<meta name="apple-mobile-web-app-capable" content="yes" />',
    '<meta name="mobile-web-app-capable" content="yes" />',
    '<meta name="apple-mobile-web-app-title" content="DSH-X" />',
    '<script>(function(){',
    ...modeFlags,
    'var B="/_dshx/app";',
    'window.__DSHX_REMOTE_DESKTOP__=true;',
    'window.__DSHX_APP_BASE__=B;',
    'try{document.documentElement.classList.add("remote-desktop");}catch(e){}',
    'function rw(u){',
    'if(typeof u==="string"){return(u.charCodeAt(0)===47&&u.charCodeAt(1)!==47&&u.indexOf("/_dshx/")!==0)?B+u:u;}',
    'if(u&&typeof URL==="function"&&u instanceof URL&&u.origin===location.origin&&u.pathname.charCodeAt(0)===47&&u.pathname.indexOf("/_dshx/")!==0){',
    'var n=new URL(u.href);n.pathname=B+n.pathname;return n;}',
    'return u;}',
    'if(typeof window.fetch==="function"){var of=window.fetch.bind(window);window.fetch=function(i,init){',
    'if(typeof i==="string"||(typeof URL==="function"&&i instanceof URL)){return of(rw(i),init);}',
    'if(i&&typeof Request==="function"&&i instanceof Request){try{var p=new URL(i.url);if(p.origin===location.origin&&p.pathname.indexOf("/_dshx/")!==0){p.pathname=B+p.pathname;return of(new Request(p.href,i),init);}}catch(e){}}',
    'return of(i,init);};}',
    'if(typeof window.EventSource==="function"){var OE=window.EventSource;var WE=function(u,cfg){return cfg!==undefined?new OE(rw(u),cfg):new OE(rw(u));};WE.prototype=OE.prototype;WE.CONNECTING=OE.CONNECTING;WE.OPEN=OE.OPEN;WE.CLOSED=OE.CLOSED;window.EventSource=WE;}',
    'var oSA=Element.prototype.setAttribute;Element.prototype.setAttribute=function(k,v){var lk=String(k||"").toLowerCase();if((lk==="src"||lk==="href"||lk==="xlink:href")&&typeof v==="string"){v=rw(v);}return oSA.call(this,k,v);};',
    'if(typeof Element.prototype.setAttributeNS==="function"){var oSAN=Element.prototype.setAttributeNS;Element.prototype.setAttributeNS=function(ns,k,v){var lk=String(k||"").toLowerCase();if((lk==="href"||lk==="xlink:href")&&typeof v==="string"){v=rw(v);}return oSAN.call(this,ns,k,v);};}',
    'function wrapProp(Ctor,prop){if(!Ctor||!Ctor.prototype)return;var d=Object.getOwnPropertyDescriptor(Ctor.prototype,prop);if(!d||!d.set)return;Object.defineProperty(Ctor.prototype,prop,{configurable:true,enumerable:d.enumerable,get:d.get,set:function(v){return d.set.call(this,typeof v==="string"?rw(v):v);}});}',
    'wrapProp(window.HTMLScriptElement,"src");wrapProp(window.HTMLLinkElement,"href");wrapProp(window.HTMLImageElement,"src");',
    '})();</script>',
  ].join('')
}

/** 改写桌面管理页 HTML：补齐根相对资源前缀、安全区视口并注入引导垫片。 */
export function rewriteDesktopAppHtml(html, options = {}) {
  let out = String(html || '')
  out = out.replace(/(?<![-\w])(href|src)=(["'])\/(?!\/|_dshx\/)/gi, `$1=$2${DESKTOP_APP_PREFIX}/`)
  out = out.replace(/(['"`])\/icons\.svg#/g, `$1${DESKTOP_APP_PREFIX}/icons.svg#`)
  out = out.replace(/<meta\b([^>]*\bname=["']viewport["'][^>]*\bcontent=["'])([^"']*)(["'][^>]*)>/i, (full, pre, content, post) => {
    if (/viewport-fit\s*=/i.test(content)) return full
    return `<meta${pre}${content}, viewport-fit=cover${post}>`
  })
  const snippet = buildDesktopAppBootstrapSnippet({
    unpaired: Boolean(options?.unpaired),
    addHost: Boolean(options?.addHost),
  })
  if (/<head\b[^>]*>/i.test(out)) {
    return out.replace(/<head\b[^>]*>/i, (match) => `${match}${snippet}`)
  }
  return `${snippet}${out}`
}

/** 改写桌面管理页 CSS 里的根相对 `url("/...")`。 */
export function rewriteDesktopAppCss(css) {
  return String(css || '').replace(/url\(\s*(['"]?)\/(?!\/|_dshx\/)/gi, `url($1${DESKTOP_APP_PREFIX}/`)
}

/** 改写桌面管理页外链 JS 里的 `/icons.svg#` 与模板字符串里的根相对资源引用。 */
export function rewriteDesktopAppJs(js) {
  let out = String(js || '')
  out = out.replace(/(['"`])\/icons\.svg#/g, `$1${DESKTOP_APP_PREFIX}/icons.svg#`)
  out = out.replace(/(?<![-\w])(href|src)=(["'])\/(?!\/|_dshx\/)/gi, `$1=$2${DESKTOP_APP_PREFIX}/`)
  return out
}

export function tagDesktopAppEtag(etag) {
  const raw = String(etag || '').trim()
  if (!raw || raw.includes(DESKTOP_APP_ETAG_TAG)) return raw
  if (raw.endsWith('"')) return `${raw.slice(0, -1)}${DESKTOP_APP_ETAG_TAG}"`
  return `${raw}${DESKTOP_APP_ETAG_TAG}`
}

export function stripDesktopAppEtagTag(ifNoneMatch) {
  return String(ifNoneMatch || '').replaceAll(DESKTOP_APP_ETAG_TAG, '')
}

export function encodePairingPayload({ code, hostId = '', hostName = '', endpoints = {} }) {
  const cleanEndpoints = {}
  const lan = normalizeOrigin(endpoints.lan)
  const tunnel = normalizeOrigin(endpoints.tunnel)
  const custom = normalizeOrigin(endpoints.custom)
  if (lan) cleanEndpoints.lan = lan
  if (tunnel) cleanEndpoints.tunnel = tunnel
  if (custom) cleanEndpoints.custom = custom

  const payload = {
    code: String(code || '').trim(),
    ...(hostId ? { hostId: String(hostId).slice(0, 64) } : {}),
    ...(hostName ? { hostName: String(hostName).slice(0, 40) } : {}),
    ...(Object.keys(cleanEndpoints).length ? { endpoints: cleanEndpoints } : {}),
  }
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
}

export function buildPairingUrl(origin, payload) {
  const base = normalizeOrigin(origin)
  if (!base) return ''
  const code = String(payload?.code || '').trim()
  if (!code) return ''
  const params = new URLSearchParams()
  params.set('pair', code)
  const ep = payload?.endpoints || {}
  for (const key of ['lan', 'custom', 'tunnel']) {
    const clean = normalizeOrigin(ep[key] || '')
    if (clean && clean !== base) params.set(key, clean)
  }
  return `${base}${DESKTOP_APP_ROOT_PATH}#${params.toString()}`
}

export function renderSafeQrSvg(url, fallbackPayload) {
  if (!url) return ''
  try {
    return renderQrSvg(url, { ecc: 'L' })
  } catch {
    const origin = normalizeOrigin(url)
    if (!origin || !fallbackPayload?.code) return ''
    const minimal = `${origin}${DESKTOP_APP_ROOT_PATH}#pair=${encodeURIComponent(fallbackPayload.code)}`
    try {
      return renderQrSvg(minimal, { ecc: 'L' })
    } catch {
      return ''
    }
  }
}

export function isPathInside(rootDir, candidatePath) {
  const normRoot = process.platform === 'win32' ? rootDir.toLowerCase() : rootDir
  const normTarget = process.platform === 'win32' ? candidatePath.toLowerCase() : candidatePath
  return normTarget.startsWith(`${normRoot}${sep}`)
}

export function sanitizePublicInstance(inst, activeKey) {
  const status = String(inst?.status || (inst?.port ? 'running' : 'stopped'))
  const ready = inst?.ready !== undefined
    ? Boolean(inst.ready)
    : (status === 'running' && Number.isInteger(inst?.port) && inst.port > 0)
  return {
    key: String(inst?.key || ''),
    version: String(inst?.version || ''),
    profile: String(inst?.profile || ''),
    name: String(inst?.name || ''),
    status,
    ready,
    active: Boolean(activeKey && inst?.key === activeKey),
    startedAt: Number.isFinite(inst?.startedAt) ? inst.startedAt : null,
    target: inst?.target ?? 'local',
  }
}

export function sanitizePublicLaunch(launch) {
  return {
    id: String(launch?.id || ''),
    name: String(launch?.name || ''),
    version: String(launch?.version || ''),
    profile: String(launch?.profile || ''),
    target: launch?.target ?? 'local',
    runningKey: String(launch?.runningKey || ''),
    ...(launch?.autoLaunch !== undefined ? { autoLaunch: Boolean(launch.autoLaunch) } : {}),
  }
}

export function sanitizeAppearance(raw) {
  if (!raw || typeof raw !== 'object') return null
  const themePreset = typeof raw.themePreset === 'string' ? raw.themePreset.trim() : ''
  const fontPreset = typeof raw.fontPreset === 'string' ? raw.fontPreset.trim() : ''
  const fontScale = typeof raw.fontScale === 'string' ? raw.fontScale.trim() : ''
  if (!themePreset && !fontPreset && !fontScale) return null
  return {
    themePreset: themePreset || 'ocean',
    fontPreset: fontPreset || 'system',
    fontScale: fontScale || 'default',
  }
}

export function stripLaunchTokenFields(result) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return {}
  const { url: _url, launchToken: _token, ...rest } = result
  return rest
}

/** 仅保留 http(s)://host/pathname，彻底剥离 username、password、query 与 hash。 */
export function sanitizeHttpUrlNoSecrets(raw) {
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

export function redactUrlSecretsInText(text) {
  return String(text || '').replace(/\bhttps?:\/\/[^\s"'<>]+/gi, (match) => {
    const clean = sanitizeHttpUrlNoSecrets(match)
    return clean || '[url]'
  })
}

export function sanitizeVersionItem(item) {
  if (typeof item === 'string') {
    return { version: item.trim(), current: false, running: false }
  }
  return {
    version: String(item?.version || '').trim(),
    current: Boolean(item?.current),
    running: Boolean(item?.running),
  }
}

export function sanitizePublicPlugin(plugin) {
  return {
    name: String(plugin?.name || ''),
    displayName: String(plugin?.displayName || plugin?.title || plugin?.name || ''),
    version: String(plugin?.version || ''),
    latest: String(plugin?.latest || ''),
    enabled: Boolean(plugin?.enabled),
    official: Boolean(plugin?.official),
    incompatible: Boolean(plugin?.incompatible),
    description: String(plugin?.description || ''),
  }
}

/** MCP 脱敏视图：绝不返回 env 值、headers 凭据、args、cwd 或原始 config，URL 剥离认证与查询串。 */
export function sanitizePublicMcpServer(server) {
  const transport = server?.transport === 'streamable-http' ? 'streamable-http' : 'stdio'
  const envCount = server?.env && typeof server.env === 'object' && !Array.isArray(server.env)
    ? Object.keys(server.env).length
    : (Number.isInteger(server?.envCount) && server.envCount >= 0 ? server.envCount : 0)
  return {
    id: String(server?.id || ''),
    serverName: String(server?.serverName || ''),
    transport,
    enabled: typeof server?.enabled === 'boolean' ? server.enabled : server?.disabled !== true,
    command: transport === 'stdio' ? String(server?.command || '') : '',
    url: transport === 'streamable-http' ? sanitizeHttpUrlNoSecrets(server?.url) : '',
    description: String(server?.description || ''),
    envCount,
  }
}

export function sanitizePublicMcpProbeResult(item) {
  const ok = Boolean(item?.ok)
  const rawLatency = item?.latencyMs ?? item?.ms ?? 0
  const latencyMs = Number.isFinite(Number(rawLatency)) ? Math.max(0, Math.round(Number(rawLatency))) : 0
  const rawError = ok ? '' : redactUrlSecretsInText(item?.error ?? item?.detail ?? '').slice(0, 240)
  return {
    serverName: String(item?.serverName || ''),
    ok,
    stage: String(item?.stage || (ok ? 'ok' : 'error')),
    latencyMs,
    error: rawError,
  }
}

/** 技能脱敏视图：只保留相对 path 与元数据，绝不返回本地绝对目录或 file 路径。 */
export function sanitizePublicSkill(skill) {
  const rawPath = String(skill?.path || skill?.relPath || '').replace(/\\/g, '/')
  const safePath = (/^[A-Za-z]:\//.test(rawPath) || rawPath.startsWith('/')) ? '' : rawPath
  return {
    name: String(skill?.name || skill?.dirName || ''),
    path: safePath,
    root: String(skill?.root || ''),
    enabled: typeof skill?.enabled === 'boolean' ? skill.enabled : !skill?.disableModelInvocation,
    description: String(skill?.description || ''),
  }
}

export function sanitizeSyncSummary(summary) {
  if (!summary || typeof summary !== 'object') return null
  return {
    mode: String(summary.mode || ''),
    uploaded: Number(summary.uploaded) || 0,
    downloaded: Number(summary.downloaded) || 0,
    merged: Number(summary.merged) || 0,
    skipped: Number(summary.skipped) || 0,
    seconds: Number(summary.seconds) || 0,
    stopped: Boolean(summary.stopped),
    ...(Array.isArray(summary.notes) ? { notes: summary.notes.map((n) => redactUrlSecretsInText(n)).slice(0, 20) } : {}),
  }
}

export function sanitizeSyncState(state) {
  if (!state || typeof state !== 'object') return null
  const out = {
    phase: String(state.phase || ''),
    mode: String(state.mode || ''),
    at: Number.isFinite(state.at) ? state.at : null,
  }
  if (Number.isFinite(state.done)) out.done = state.done
  if (Number.isFinite(state.total)) out.total = state.total
  if (typeof state.label === 'string' && state.label) out.label = state.label
  if (typeof state.error === 'string' && state.error) {
    out.error = redactUrlSecretsInText(state.error).slice(0, 240)
  }
  if (state.summary && typeof state.summary === 'object') {
    out.summary = sanitizeSyncSummary(state.summary)
  }
  return out
}

/** 云同步脱敏状态：绝不返回 S3 密钥、WebDAV 帐密或本机目录/文件路径。 */
export function sanitizePublicSync(data) {
  const store = String(data?.store || 's3')
  const remoteUrl = (store === 'folder' || store === 'zip')
    ? ''
    : sanitizeHttpUrlNoSecrets(data?.remoteUrl)
  const rawScopes = Array.isArray(data?.scopes)
    ? data.scopes
    : (Array.isArray(data?.sync?.scopes) ? data.sync.scopes : [])
  const scopes = rawScopes
    .map((item) => (typeof item === 'string' ? item : String(item?.id || '')))
    .filter(Boolean)
  const policy = String(data?.policy || data?.sync?.policy || 'skip')
  return {
    store,
    configured: Boolean(data?.configured),
    missing: Array.isArray(data?.missing) ? data.missing.map(String).filter(Boolean) : [],
    remoteUrl,
    running: Boolean(data?.running),
    state: sanitizeSyncState(data?.state),
    scopes,
    policy,
  }
}
