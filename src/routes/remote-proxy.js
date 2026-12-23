/**
 * 互联互通（Unified Remote Device Management）路由模块：
 * 1. `x-dsh-connection` 设备作用域代理：将管理路由无损转发到已保存 WSL/SSH 连接对应的远端 `dsh-x-core`
 *    （保留查询参数、x-dsh-home / x-dsh-profile、二进制 `.dspack` 请求/响应体，转发前剥离循环与鉴权头）；
 * 2. `GET /api/remote/overview`：零阻塞汇总全部远端设备的在线/核心/实例计数与缓存摘要；
 * 3. `POST /api/remote/environments/push` 与 `POST /api/remote/environments/pull`：
 *    基于 `.dspack` 导出/导入逻辑完成跨设备实例镜像双向同步；
 * 4. `POST|GET /api/environments/export-pack` 与 `POST /api/environments/import/upload`：
 *    供跨设备镜像同步与远端浏览器直接上传/下载 `.dspack` 二进制包。
 */
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  effectivePlugins,
  isOfficialPackage,
  safeEnvironmentId,
  safeEnvironmentName,
} from '../environments.js'
import { MAX_PACK_BYTES, PACK_SUFFIX, slugName } from '../packs.js'
import { safeConnectionId, safeProfile, safeWslPath } from '../settings.js'
import { parseWslHomeKey, sameWslDistro } from '../wsl.js'
import { dispatchRoutes, HttpError } from './http.js'
import { parseSshHomeKey } from './sessions.js'

/** 远端设备代理与同步统一结构化错误码，前端据此展示引导卡片而非原始报错。 */
export const REMOTE_PROXY_ERROR = Object.freeze({
  INVALID_CONNECTION_ID: 'invalid-connection-id',
  CONNECTION_NOT_FOUND: 'connection-not-found',
  REMOTE_NOT_PREPARED: 'remote-not-prepared',
  REMOTE_OFFLINE: 'remote-offline',
  REMOTE_UNSUPPORTED: 'remote-unsupported',
})

/** 允许按 `x-dsh-connection` 转发到远端 `dsh-x-core` 的管理路由前缀（严格按 `/` 边界匹配）。 */
export const CONNECTION_PROXY_PREFIXES = Object.freeze([
  '/api/environments',
  '/api/versions',
  '/api/plugins',
  '/api/mcp',
  '/api/skills',
  '/api/packs',
  '/api/launch-presets',
  // 启动项日志：查看/导出/清空都要落在设置所属的设备上，否则多端互通行打开的是本机同名启动项的日志。
  '/api/launch-log',
  '/api/dsh-homes',
  '/api/profiles',
  '/api/recover',
  '/api/profile-backups',
])

export const CONNECTION_PROXY_EXACT = Object.freeze(new Set([
  '/api/install',
  '/api/uninstall',
  '/api/storage/breakdown',
  '/api/plugin-profile',
  '/api/state',
]))

const OVERVIEW_CACHE_TTL_MS = 30_000
const OVERVIEW_PROBE_TIMEOUT_MS = 2500
const DEFAULT_JSON_MAX_BYTES = 4 * 1024 * 1024
const SKILL_PREVIEW_MAX_BYTES = 48 * 1024 * 1024

/** 判断给定路径是否属于设备作用域管理代理白名单（市场元数据等全局只读接口留在本机）。 */
export function isConnectionProxyRoute(pathname) {
  const path = String(pathname || '')
  return CONNECTION_PROXY_EXACT.has(path)
    || CONNECTION_PROXY_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`))
}

const FED_DEVICE_ID_RE = /^fdev_[0-9a-f]{12}$/i

export function isFederationConnectionId(value) {
  return FED_DEVICE_ID_RE.test(String(value || '').trim())
}

export function parseFedHomeKey(rawKey) {
  const text = String(rawKey || '').trim()
  if (!text.startsWith('fed://')) return null
  const rest = text.slice('fed://'.length)
  const slash = rest.indexOf('/')
  if (slash <= 0) return null
  const deviceId = rest.slice(0, slash).trim().toLowerCase()
  if (!isFederationConnectionId(deviceId)) return null
  try {
    return { deviceId, home: decodeURIComponent(rest.slice(slash + 1)) }
  } catch {
    return null
  }
}

/**
 * 解析 `x-dsh-connection` 请求头：
 * - 缺省、空串或 `'local'` 视作本机请求，不走远端代理；
 * - 其它非空值必须通过 `safeConnectionId` 校验（16 位小写十六进制）或为 `fdev_<12hex>` 多端互通设备 ID。
 */
export function parseConnectionHeader(headers) {
  const rawValue = headers?.['x-dsh-connection']
  const first = Array.isArray(rawValue) ? rawValue[0] : rawValue
  const raw = String(first ?? '').trim()
  if (!raw || raw.toLowerCase() === 'local') {
    return { scoped: false, valid: true, connectionId: '', raw: '' }
  }
  const connectionId = safeConnectionId(raw) || (isFederationConnectionId(raw) ? raw.toLowerCase() : '')
  return { scoped: true, valid: Boolean(connectionId), connectionId, raw }
}

/** 清理单值 HTTP 头中的控制字符，防止头注入。 */
function cleanHeaderValue(value, maxLen = 1024) {
  const raw = Array.isArray(value) ? value[0] : value
  const text = String(raw ?? '').replace(/[\r\n\x00-\x1f\x7f]/g, '').trim()
  return text.length > maxLen ? text.slice(0, maxLen) : text
}

/**
 * 将请求头里的 `x-dsh-home` 统一规范为远端 Linux/POSIX 绝对路径：
 * - 兼容合成键（`ssh://<id>/...`、`wsl://<distro>/...`）与 `~/...`；
 * - 忽略误传的 Windows 盘符路径（例如从本机状态带过来的 `C:\...`），防止远端 `safeDshHome` 报错。
 */
export function normalizeRemoteHomeHeader(rawHeader, { connectionId = '', resolvedHome = '', identityHome = '' } = {}) {
  const cleaned = cleanHeaderValue(rawHeader, 2048)
  if (!cleaned) return ''
  let decoded = cleaned
  try { decoded = decodeURIComponent(cleaned) } catch { decoded = cleaned }
  let candidate = decoded.trim()
  if (!candidate) return ''
  // 多端互通对端可能是 Windows/macOS/Linux：只有显式带匹配的 fed:// 键时保留真实远端路径
  if (isFederationConnectionId(connectionId)) {
    const fedKey = parseFedHomeKey(candidate)
    if (fedKey && fedKey.deviceId === connectionId.toLowerCase()) {
      return fedKey.home || ''
    }
    return ''
  }
  const sshKey = parseSshHomeKey(candidate)
  if (sshKey) {
    if (connectionId && sshKey.connectionId !== connectionId) return ''
    candidate = sshKey.home
  } else {
    const wslKey = parseWslHomeKey(candidate)
    if (wslKey) candidate = wslKey.home
  }
  // 屏蔽 Windows 本地路径，避免污染远端 Linux 的 DSH_HOME 作用域
  if (/^[A-Za-z]:[\\/]|^\\\\/.test(candidate)) return ''
  let normalized = ''
  try { normalized = safeWslPath(candidate, '远端用户目录') } catch { return '' }
  if (!normalized) return ''
  if (normalized === '~' || normalized.startsWith('~/')) {
    const base = String(identityHome || '').replace(/\/+$/, '')
    if (base && base.startsWith('/')) {
      return normalized === '~' ? base : `${base}/${normalized.slice(2)}`.replace(/\/+/g, '/')
    }
    return resolvedHome && resolvedHome.startsWith('/') ? resolvedHome : ''
  }
  return normalized
}

/**
 * 构造发往远端 `dsh-x-core` 的请求头：
 * - 永远剥离 `x-dsh-connection` 防止代理自环；
 * - 剥离 `cookie` / `origin` / `referer` / `host`（远端 core 监听在不同端口且使用自己的会话 cookie，
 *   保留本机 Origin 会被远端 `sameSiteRequest` 误拦成 403）。
 */
export function buildForwardHeaders(incomingHeaders = {}, { connectionId = '', resolvedHome = '', identityHome = '' } = {}) {
  const out = {}
  const contentType = cleanHeaderValue(incomingHeaders['content-type'], 256)
  if (contentType) out['content-type'] = contentType
  const accept = cleanHeaderValue(incomingHeaders.accept, 256)
  if (accept) out.accept = accept

  const normalizedHome = normalizeRemoteHomeHeader(incomingHeaders['x-dsh-home'], {
    connectionId,
    resolvedHome,
    identityHome,
  })
  if (normalizedHome) {
    out['x-dsh-home'] = encodeURIComponent(normalizedHome)
  }

  const rawProfile = cleanHeaderValue(incomingHeaders['x-dsh-profile'], 64)
  if (rawProfile) {
    try {
      out['x-dsh-profile'] = safeProfile(rawProfile)
    } catch {
      // 非法 profile 头直接忽略，由远端默认 profile 兜底
    }
  }

  for (const name of ['x-dsh-pack-name', 'x-dsh-filename', 'content-disposition']) {
    const value = cleanHeaderValue(incomingHeaders[name], 512)
    if (value) out[name] = value
  }
  return out
}

/** 仅向本机浏览器回传安全的业务响应头；绝不泄露远端 `set-cookie` 或内部认证头。 */
export function filterResponseHeaders(upstreamHeaders = {}) {
  const out = {}
  if (!upstreamHeaders || typeof upstreamHeaders !== 'object') return out
  for (const [rawKey, rawVal] of Object.entries(upstreamHeaders)) {
    const key = String(rawKey).toLowerCase()
    if (key === 'content-disposition' || key === 'etag' || key === 'x-dsh-export-meta' || key === 'x-dsh-pack-name') {
      const value = cleanHeaderValue(rawVal, 4096)
      if (value) out[key] = value
    }
  }
  return out
}

/** 无损读取原始请求体为 Buffer（不经 UTF-8 编解码，确保 `.dspack` ZIP 二进制字节完全一致）。 */
export async function readRawBody(req, { maxBytes = DEFAULT_JSON_MAX_BYTES, tooLargeMessage = '请求体过大' } = {}) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buf.length
    if (size > maxBytes) throw new HttpError(413, tooLargeMessage)
    chunks.push(buf)
  }
  return chunks.length ? Buffer.concat(chunks) : Buffer.alloc(0)
}

/** 脱敏远端报错，防止密码、口令、launch token、密钥泄露给前端或日志。 */
export function sanitizeRemoteError(error, redactFn = (text) => text) {
  const raw = error instanceof Error ? error.message : String(error ?? '远端请求失败')
  const redacted = String(redactFn(raw) ?? raw)
    .replace(/([?&]token=)[^\s&]+/giu, '$1***')
    .replace(/\b(token|password|passphrase|secret|authorization|cookie)\s*[:=]\s*\S+/giu, '$1=***')
    .replace(/\b(sk|ak)-[A-Za-z0-9_-]{8,}/gu, '$1-***')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/gu, '')
    .trim()
  return (redacted || '远端设备通信失败').slice(0, 600)
}

/** 归类远端连接/代理异常，产出统一的 HTTP 状态码与结构化错误码。 */
export function classifyRemoteError(error, { redactFn } = {}) {
  const message = sanitizeRemoteError(error, redactFn)
  if (error instanceof HttpError) {
    return {
      status: error.statusCode,
      code: error.code || REMOTE_PROXY_ERROR.REMOTE_OFFLINE,
      message,
      reasonCode: error.reasonCode || '',
      prepareStatus: error.prepareStatus || '',
    }
  }
  const explicitCode = error?.remoteProxyCode || ''
  if (explicitCode === REMOTE_PROXY_ERROR.REMOTE_NOT_PREPARED) {
    return {
      status: 503,
      code: REMOTE_PROXY_ERROR.REMOTE_NOT_PREPARED,
      message,
      reasonCode: error?.reasonCode || '',
      prepareStatus: error?.prepareStatus || '',
    }
  }
  if (explicitCode === REMOTE_PROXY_ERROR.CONNECTION_NOT_FOUND) {
    return { status: 404, code: REMOTE_PROXY_ERROR.CONNECTION_NOT_FOUND, message, reasonCode: '', prepareStatus: '' }
  }
  if (explicitCode === REMOTE_PROXY_ERROR.INVALID_CONNECTION_ID) {
    return { status: 400, code: REMOTE_PROXY_ERROR.INVALID_CONNECTION_ID, message, reasonCode: '', prepareStatus: '' }
  }
  return {
    status: 503,
    code: REMOTE_PROXY_ERROR.REMOTE_OFFLINE,
    message,
    reasonCode: typeof error?.reasonCode === 'string' ? error.reasonCode : '',
    prepareStatus: '',
  }
}

/** 从原始环境对象或视图对象提取统一精简摘要。 */
export function summarizeEnvironment(env) {
  if (!env || typeof env !== 'object') return null
  let dshVersion = String(env.dshVersion || '')
  let pluginCount = 0
  if (env.base && typeof env.base === 'object') {
    const effective = effectivePlugins(env)
    dshVersion = effective.dshVersion
    pluginCount = Object.keys(effective.dependencies || {}).filter((name) => !isOfficialPackage(name)).length
  } else if (Array.isArray(env.plugins)) {
    pluginCount = env.plugins.filter((item) => item && !item.official).length
  }
  return {
    id: String(env.id || ''),
    name: String(env.name || ''),
    dshVersion: dshVersion || 'auto',
    pluginCount,
  }
}

function connectionTargetLabel(connection) {
  if (connection.kind === 'wsl') {
    return ['WSL', connection.wslDistro, connection.wslUser].filter(Boolean).join(' · ')
  }
  return `${connection.username}@${connection.host}:${connection.port || 22}`
}

function isZipBuffer(buf) {
  return Buffer.isBuffer(buf) && buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b
}

function remoteProxyMaxBytes(pathname, contentType) {
  if (pathname === '/api/skills/preview') return SKILL_PREVIEW_MAX_BYTES
  const lower = String(contentType || '').toLowerCase()
  // JSON 上传体是 base64（约 4/3 倍），上限要和 extractUploadedPackPayload 里保持一致
  if (pathname === '/api/environments/import/upload') {
    return lower.includes('application/json') ? Math.ceil(MAX_PACK_BYTES * 1.4) : MAX_PACK_BYTES
  }
  if (lower.includes('octet-stream') || lower.includes('zip') || lower.includes('multipart/form-data')) {
    return MAX_PACK_BYTES
  }
  return DEFAULT_JSON_MAX_BYTES
}

function parseJsonSafe(text) {
  if (!text) return null
  try { return JSON.parse(text) } catch { return null }
}

/**
 * 构建远端代理与互联互通路由器。
 * 所有状态源与核心能力通过 `deps` 注入，不耦合 `server.js` 模块全局变量，便于离线单测。
 */
export function createRemoteProxyRouter(deps) {
  const {
    send,
    readJson,
    getConnections,
    getAppVersion = () => '',
    getConnectionRuntime = () => new Map(),
    getConnectionPrepares = () => new Map(),
    getConnectionTests = () => new Map(),
    instanceList = () => [],
    findLiveCore = () => null,
    ensureRemoteCore,
    getFederationDevice = null,
    exportLocalEnvironment,
    inspectLocalEnvironmentImport,
    importLocalEnvironment,
    packInboxDir = () => join(tmpdir(), 'dsh-x-pack-inbox'),
    redact = (text) => text,
    pushLog = () => {},
    emitState = async () => {},
  } = deps

  // 轻量内存缓存：只记录运行中远端 core 的数量摘要，供 /api/remote/overview 零阻塞返回
  const overviewCountsCache = new Map()
  const overviewProbeInFlight = new Set()

  function updateCachedCounts(connectionId, patch) {
    if (!connectionId || !patch) return
    const prev = overviewCountsCache.get(connectionId) || {
      environments: null,
      versions: null,
      profiles: null,
      runningInstances: null,
      cachedAt: 0,
    }
    overviewCountsCache.set(connectionId, {
      ...prev,
      ...patch,
      cachedAt: Date.now(),
    })
  }

  function forgetConnectionCache(connectionId) {
    if (connectionId) overviewCountsCache.delete(connectionId)
    else overviewCountsCache.clear()
  }

  /** 仅针对已在跑的远端 core 做后台轻量刷新，不阻塞当前 overview 响应、绝不唤醒离线主机。 */
  function scheduleOverviewProbe(connection, core) {
    if (!core?.running || overviewProbeInFlight.has(connection.id)) return
    overviewProbeInFlight.add(connection.id)
    void (async () => {
      try {
        const [statePayload, envPayload] = await Promise.all([
          core.requestPayload('/api/state', { timeoutMs: OVERVIEW_PROBE_TIMEOUT_MS }).catch(() => null),
          core.requestPayload('/api/environments', { timeoutMs: OVERVIEW_PROBE_TIMEOUT_MS }).catch(() => null),
        ])
        const patch = {}
        if (statePayload?.ok) {
          const state = parseJsonSafe(statePayload.text)
          if (state) {
            if (Array.isArray(state.installed)) patch.versions = state.installed.length
            if (Array.isArray(state.profiles)) patch.profiles = state.profiles.length
            if (Array.isArray(state.instances)) {
              patch.runningInstances = state.instances.filter((item) => item?.status === 'running' || item?.status === 'starting').length
            }
          }
        }
        if (envPayload?.ok) {
          const envData = parseJsonSafe(envPayload.text)
          if (Array.isArray(envData?.environments)) patch.environments = envData.environments.length
        }
        if (Object.keys(patch).length) updateCachedCounts(connection.id, patch)
      } catch {
        // 后台探针失败静默忽略，绝不影响 overview 主流程
      } finally {
        overviewProbeInFlight.delete(connection.id)
      }
    })()
  }

  function matchingLiveInstances(connection) {
    return instanceList().filter((proc) => {
      if (!proc || !['starting', 'running'].includes(proc.status)) return false
      if (connection.kind === 'ssh') {
        return proc.backend === 'ssh' && proc.connectionId === connection.id
      }
      if (proc.backend !== 'wsl') return false
      if (proc.connectionId) return proc.connectionId === connection.id
      return sameWslDistro(proc.distro, connection.wslDistro)
        && (proc.wslUser || '') === (connection.wslUser || '')
    })
  }

  function resolveTargetDevice(rawId) {
    const rawText = String(rawId ?? '').trim()
    if (isFederationConnectionId(rawText) && typeof getFederationDevice === 'function') {
      const id = rawText.toLowerCase()
      const fed = getFederationDevice(id)
      if (!fed) {
        const error = new Error('指定的互通设备不存在，请刷新后重试')
        error.remoteProxyCode = REMOTE_PROXY_ERROR.CONNECTION_NOT_FOUND
        throw error
      }
      return { id, name: fed.name || id, kind: 'fed', fed }
    }
    const id = safeConnectionId(rawText)
    if (!id) {
      const error = new Error('远程连接 ID 不合法')
      error.remoteProxyCode = REMOTE_PROXY_ERROR.INVALID_CONNECTION_ID
      throw error
    }
    const connection = getConnections().find((item) => item.id === id) || null
    if (!connection) {
      const error = new Error('指定的远程连接不存在，请刷新后重试')
      error.remoteProxyCode = REMOTE_PROXY_ERROR.CONNECTION_NOT_FOUND
      throw error
    }
    return { id: connection.id, name: connection.name, kind: connection.kind, connection }
  }

  async function ensureTargetRemoteCore(target, requestedHome = '~/.dsh') {
    if (target.kind === 'fed') {
      const fed = target.fed
      if (!fed?.online || typeof fed.requestPayload !== 'function') {
        const error = new Error(`对端设备「${target.name}」当前离线`)
        error.remoteProxyCode = REMOTE_PROXY_ERROR.REMOTE_OFFLINE
        throw error
      }
      return {
        home: fed.dshHome || '',
        identity: { home: fed.dshHome || '' },
        core: { requestPayload: fed.requestPayload },
      }
    }
    return ensureRemoteCore(target.connection, requestedHome)
  }

  function extractRequestedRemoteHome(reqHeaders) {
    const raw = cleanHeaderValue(reqHeaders?.['x-dsh-home'], 2048)
    if (!raw) return '~/.dsh'
    let decoded = raw
    try { decoded = decodeURIComponent(raw) } catch { decoded = raw }
    const sshKey = parseSshHomeKey(decoded)
    if (sshKey) return sshKey.home || '~/.dsh'
    const wslKey = parseWslHomeKey(decoded)
    if (wslKey) return wslKey.home || '~/.dsh'
    if (/^[A-Za-z]:[\\/]|^\\\\/.test(decoded)) return '~/.dsh'
    try { return safeWslPath(decoded, '远端用户目录') || '~/.dsh' } catch { return '~/.dsh' }
  }

  /**
   * 设备作用域代理入口：在 `handleApi` 鉴权与 CSRF 检查之后、本机路由之前执行。
   * 返回 `true` 表示请求已被处理（已代理或已返回结构化错误），`false` 表示按原路径继续。
   */
  async function handleConnectionScopedRequest({ req, res, url }) {
    const parsed = parseConnectionHeader(req.headers)
    if (!parsed.scoped) return false
    if (!isConnectionProxyRoute(url.pathname)) return false

    if (!parsed.valid) {
      send(res, 400, {
        error: '远程连接 ID 不合法',
        code: REMOTE_PROXY_ERROR.INVALID_CONNECTION_ID,
      })
      return true
    }

    let target
    try {
      target = resolveTargetDevice(parsed.connectionId)
    } catch (error) {
      const mapped = classifyRemoteError(error, { redactFn: redact })
      send(res, mapped.status, {
        error: mapped.message,
        code: mapped.code,
        connectionId: parsed.connectionId,
      })
      return true
    }

    let remoteCtx
    try {
      remoteCtx = await ensureTargetRemoteCore(target, extractRequestedRemoteHome(req.headers))
    } catch (error) {
      const mapped = classifyRemoteError(error, { redactFn: redact })
      send(res, mapped.status, {
        error: mapped.message,
        code: mapped.code,
        connectionId: target.id,
        ...(mapped.reasonCode ? { reasonCode: mapped.reasonCode } : {}),
        ...(mapped.prepareStatus ? { prepareStatus: mapped.prepareStatus } : {}),
      })
      return true
    }

    const method = String(req.method || 'GET').toUpperCase()
    const hasBody = method !== 'GET' && method !== 'HEAD'
    let rawBody
    if (hasBody) {
      const limit = remoteProxyMaxBytes(url.pathname, req.headers['content-type'])
      try {
        rawBody = await readRawBody(req, { maxBytes: limit, tooLargeMessage: '请求体超过允许上限' })
      } catch (error) {
        const status = error instanceof HttpError ? error.statusCode : 400
        send(res, status, { error: error instanceof Error ? error.message : String(error) })
        return true
      }
    }

    const forwardHeaders = buildForwardHeaders(req.headers, {
      connectionId: target.id,
      resolvedHome: remoteCtx.home || '',
      identityHome: remoteCtx.identity?.home || '',
    })
    if (hasBody && !forwardHeaders['content-type']) {
      forwardHeaders['content-type'] = 'application/json'
    }

    try {
      const payload = await remoteCtx.core.requestPayload(url.pathname + url.search, {
        method,
        headers: forwardHeaders,
        ...(hasBody ? { body: rawBody } : {}),
        timeoutMs: 15 * 60 * 1000,
      })
      // 顺手利用成功的列表/状态响应刷新 overview 计数缓存，零额外往返
      if (payload.ok && (url.pathname === '/api/environments' || url.pathname === '/api/state')) {
        const parsedJson = parseJsonSafe(payload.text)
        if (url.pathname === '/api/environments' && Array.isArray(parsedJson?.environments)) {
          updateCachedCounts(target.id, { environments: parsedJson.environments.length })
        } else if (url.pathname === '/api/state' && parsedJson) {
          const patch = {}
          if (Array.isArray(parsedJson.installed)) patch.versions = parsedJson.installed.length
          if (Array.isArray(parsedJson.profiles)) patch.profiles = parsedJson.profiles.length
          if (Array.isArray(parsedJson.instances)) {
            patch.runningInstances = parsedJson.instances.filter((item) => item?.status === 'running' || item?.status === 'starting').length
          }
          if (Object.keys(patch).length) updateCachedCounts(target.id, patch)
        }
      }
      const responseBody = Buffer.isBuffer(payload.body) ? payload.body : Buffer.from(String(payload.text ?? ''), 'utf8')
      const responseHeaders = filterResponseHeaders(payload.headers)
      send(res, payload.status || 502, responseBody, payload.contentType || 'application/json; charset=utf-8', responseHeaders)
      return true
    } catch (error) {
      const mapped = classifyRemoteError(error, { redactFn: redact })
      send(res, mapped.status, {
        error: mapped.message,
        code: mapped.code,
        connectionId: target.id,
        ...(mapped.reasonCode ? { reasonCode: mapped.reasonCode } : {}),
      })
      return true
    }
  }

  /** 将本机环境导出为内存 `.dspack` Buffer，并在 `finally` 中清掉临时目录。 */
  async function exportLocalPackBuffer({ id, name = '', includeSkills = false }) {
    const envId = safeEnvironmentId(id)
    const customName = name ? safeEnvironmentName(name) : ''
    const scratch = await mkdtemp(join(tmpdir(), 'dsh-env-pack-'))
    const filePath = join(scratch, `${slugName(customName || envId, 'environment')}${PACK_SUFFIX}`)
    try {
      const exported = await exportLocalEnvironment({
        id: envId,
        target: 'file',
        path: filePath,
        ...(customName ? { name: customName } : {}),
        ...(includeSkills ? { includeSkills: true } : {}),
      })
      if (!exported?.ok) throw new Error(exported?.error || '导出实例镜像失败')
      const buffer = await readFile(filePath)
      return { buffer, exported }
    } finally {
      await rm(scratch, { recursive: true, force: true }).catch(() => {})
    }
  }

  /** 从原始 `.dspack` Buffer 执行本机检查并导入，返回创建的本机环境与警告。 */
  async function importLocalPackBuffer(buffer, { name = '', autoImport = true, includeSkills = false } = {}) {
    if (!isZipBuffer(buffer)) throw new Error('上传的内容不是有效的 .dspack 压缩包')
    if (buffer.length > MAX_PACK_BYTES) throw new Error(`实例包体积超过上限（${Math.round(MAX_PACK_BYTES / 1048576)} MB）`)
    const customName = name ? safeEnvironmentName(name) : ''
    // autoImport=false 时文件必须留在 packInboxDir 里，供后续 POST /api/environments/import 凭 token 二次读取
    const dir = autoImport
      ? await mkdtemp(join(tmpdir(), 'dsh-env-import-'))
      : join(packInboxDir(), `upload-${randomBytes(8).toString('hex')}`)
    await mkdir(dir, { recursive: true })
    const filePath = join(dir, `upload${PACK_SUFFIX}`)
    let keepInboxFile = false
    try {
      await writeFile(filePath, buffer)
      const inspect = await inspectLocalEnvironmentImport({ source: filePath })
      if (!autoImport) {
        keepInboxFile = true
        return { inspect, imported: null }
      }
      if (!inspect?.ok) {
        const reason = Array.isArray(inspect?.errors) && inspect.errors.length
          ? inspect.errors.join('；')
          : '实例镜像校验未通过'
        throw new Error(reason)
      }
      const imported = await importLocalEnvironment({
        token: inspect.token,
        ...(customName ? { name: customName } : {}),
        ...(includeSkills ? { includeSkills: true } : {}),
      })
      return { inspect, imported }
    } finally {
      if (autoImport || !keepInboxFile) await rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  }

  /** 兼容读取二进制流或 `{ base64 }` JSON 上传体。 */
  async function extractUploadedPackPayload(req, url) {
    const contentType = String(req.headers['content-type'] || '').toLowerCase()
    if (contentType.includes('application/json')) {
      const body = await readJson(req, { maxBytes: Math.ceil(MAX_PACK_BYTES * 1.4), tooLargeMessage: '上传的实例包过大' })
      const base64 = typeof body.base64 === 'string' ? body.base64.trim() : ''
      if (!base64) throw new Error('缺少实例包数据')
      return {
        buffer: Buffer.from(base64, 'base64'),
        name: typeof body.name === 'string' ? body.name.trim() : '',
        autoImport: body.autoImport === true,
        includeSkills: body.includeSkills === true,
      }
    }
    const buffer = await readRawBody(req, { maxBytes: MAX_PACK_BYTES, tooLargeMessage: `上传的实例包体积超过上限（${Math.round(MAX_PACK_BYTES / 1048576)} MB）` })
    const headerName = cleanHeaderValue(req.headers['x-dsh-pack-name'], 256)
    let decodedHeaderName = ''
    if (headerName) {
      try { decodedHeaderName = decodeURIComponent(headerName) } catch { decodedHeaderName = headerName }
    }
    return {
      buffer,
      name: String(url.searchParams.get('name') || decodedHeaderName || '').trim(),
      autoImport: url.searchParams.get('autoImport') === '1' || url.searchParams.get('autoImport') === 'true',
      includeSkills: url.searchParams.get('includeSkills') === '1' || url.searchParams.get('includeSkills') === 'true',
    }
  }

  const routes = [
    {
      method: 'GET',
      path: '/api/remote/overview',
      async handle({ res, url }) {
        const connections = getConnections()
        const runtimeMap = getConnectionRuntime()
        const prepareMap = getConnectionPrepares()
        const testMap = getConnectionTests()
        const probeEnabled = url.searchParams.get('probe') !== '0'
        const now = Date.now()
        const list = connections.map((conn) => {
          const liveCore = findLiveCore(conn)
          const runningCore = Boolean(liveCore?.running)
          const runtime = runtimeMap.get(conn.id) || {}
          const prepare = prepareMap.get(conn.id) || null
          const testResult = testMap.get(conn.id) || null
          const liveProcs = matchingLiveInstances(conn)
          const cached = overviewCountsCache.get(conn.id) || null

          // 仅对已在跑的 core 异步刷新计数缓存；绝不等待离线主机
          if (runningCore && probeEnabled && (!cached || now - cached.cachedAt > OVERVIEW_CACHE_TTL_MS)) {
            scheduleOverviewProbe(conn, liveCore)
          }

          const prepareStatus = prepare?.status || ''
          let status = 'offline'
          if (runningCore) status = 'online'
          else if (prepareStatus === 'running' || prepareStatus === 'awaiting-install') status = prepareStatus
          else if (runtime.status === 'error' || prepareStatus === 'error') status = 'error'
          else if (runtime.status === 'online') status = 'online'

          const rawError = prepareStatus === 'error'
            ? prepare.error
            : (runtime.error || (testResult?.status === 'error' ? testResult.error : ''))

          return {
            id: conn.id,
            name: conn.name,
            kind: conn.kind,
            target: connectionTargetLabel(conn),
            ready: runningCore,
            status,
            runningCore,
            runningInstances: liveProcs.length,
            runningInstanceKeys: liveProcs.map((proc) => `${proc.version}@${proc.profile}`),
            lastError: rawError ? sanitizeRemoteError(rawError, redact) : '',
            hostname: runtime.hostname || (conn.kind === 'wsl' ? conn.wslDistro : conn.host) || '',
            osUser: runtime.osUser || (conn.kind === 'wsl' ? conn.wslUser || '' : conn.username || ''),
            remoteHome: runtime.remoteHome || '',
            coreVersion: runtime.version || (runningCore ? getAppVersion() : ''),
            prepareStatus,
            counts: runningCore && cached ? { ...cached } : null,
          }
        })
        send(res, 200, { ok: true, at: now, connections: list })
      },
    },
    {
      method: ['GET', 'POST'],
      path: '/api/environments/export-pack',
      async handle({ req, res, url }) {
        try {
          const body = req.method === 'POST' ? await readJson(req) : {}
          const id = String(req.method === 'POST' ? (body.id ?? '') : (url.searchParams.get('id') || '')).trim()
          const name = String(req.method === 'POST' ? (body.name ?? '') : (url.searchParams.get('name') || '')).trim()
          const includeSkills = req.method === 'POST'
            ? body.includeSkills === true
            : url.searchParams.get('includeSkills') === '1'
          const { buffer, exported } = await exportLocalPackBuffer({ id, name, includeSkills })
          const fileName = `${slugName(name || id, 'environment')}${PACK_SUFFIX}`
          const meta = encodeURIComponent(JSON.stringify({
            dshVersion: exported.dshVersion || '',
            plugins: exported.plugins || 0,
            offline: exported.offline || [],
            warnings: exported.warnings || [],
          }))
          send(res, 200, buffer, 'application/octet-stream', {
            'content-disposition': `attachment; filename="${fileName}"`,
            'x-dsh-export-meta': meta,
          })
        } catch (error) {
          send(res, 400, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    {
      method: 'POST',
      path: '/api/environments/import/upload',
      async handle({ req, res, url }) {
        try {
          const { buffer, name, autoImport, includeSkills } = await extractUploadedPackPayload(req, url)
          const { inspect, imported } = await importLocalPackBuffer(buffer, { name, autoImport, includeSkills })
          if (!autoImport) {
            send(res, 200, inspect)
            return
          }
          await emitState().catch(() => {})
          send(res, 200, {
            ok: true,
            environment: imported.environment,
            summary: summarizeEnvironment(imported.environment),
            warnings: inspect?.warnings || [],
          })
        } catch (error) {
          const status = error instanceof HttpError ? error.statusCode : 400
          send(res, status, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    {
      method: 'POST',
      path: '/api/remote/environments/push',
      async handle({ req, res }) {
        let connection
        let environmentId
        let customName = ''
        let includeSkills = false
        try {
          const body = await readJson(req)
          connection = resolveTargetDevice(body.connectionId)
          environmentId = safeEnvironmentId(body.environmentId)
          customName = body.name ? safeEnvironmentName(body.name) : ''
          includeSkills = body.includeSkills === true
        } catch (error) {
          const mapped = classifyRemoteError(error, { redactFn: redact })
          const status = error?.remoteProxyCode ? mapped.status : 400
          send(res, status, {
            error: mapped.message,
            ...(error?.remoteProxyCode ? { code: mapped.code } : {}),
          })
          return
        }

        let remoteCtx
        try {
          remoteCtx = await ensureTargetRemoteCore(connection, '~/.dsh')
        } catch (error) {
          const mapped = classifyRemoteError(error, { redactFn: redact })
          send(res, mapped.status, {
            error: mapped.message,
            code: mapped.code,
            connectionId: connection.id,
            ...(mapped.reasonCode ? { reasonCode: mapped.reasonCode } : {}),
            ...(mapped.prepareStatus ? { prepareStatus: mapped.prepareStatus } : {}),
          })
          return
        }

        try {
          const { buffer, exported } = await exportLocalPackBuffer({
            id: environmentId,
            name: customName,
            includeSkills,
          })
          const params = new URLSearchParams({ autoImport: '1' })
          if (customName) params.set('name', customName)
          if (includeSkills) params.set('includeSkills', '1')
          const uploadRes = await remoteCtx.core.requestPayload(`/api/environments/import/upload?${params.toString()}`, {
            method: 'POST',
            headers: {
              'content-type': 'application/octet-stream',
              ...(customName ? { 'x-dsh-pack-name': encodeURIComponent(customName) } : {}),
            },
            body: buffer,
            timeoutMs: 15 * 60 * 1000,
          })
          if (uploadRes.status === 404) {
            send(res, 501, {
              error: '远端 dsh-x-core 版本较旧，不支持环境镜像推送，请先更新远端核心',
              code: REMOTE_PROXY_ERROR.REMOTE_UNSUPPORTED,
              connectionId: connection.id,
            })
            return
          }
          const remoteJson = parseJsonSafe(uploadRes.text) || {}
          if (!uploadRes.ok) {
            send(res, uploadRes.status >= 400 && uploadRes.status < 600 ? uploadRes.status : 502, {
              error: sanitizeRemoteError(remoteJson.error || `远端导入失败（HTTP ${uploadRes.status}）`, redact),
              code: remoteJson.code || REMOTE_PROXY_ERROR.REMOTE_OFFLINE,
              connectionId: connection.id,
            })
            return
          }
          const created = remoteJson.summary || summarizeEnvironment(remoteJson.environment) || {
            id: String(remoteJson.environment?.id || ''),
            name: customName || String(remoteJson.environment?.name || ''),
            dshVersion: exported.dshVersion || 'auto',
            pluginCount: exported.plugins || 0,
          }
          // 推送成功后失效该设备的实例数缓存，下次 overview 自动刷新
          overviewCountsCache.delete(connection.id)
          pushLog(`[互联] 已将本机实例「${environmentId}」推送到 ${connection.name}（远端实例 ${created.id || created.name}，${buffer.length} B）`)
          send(res, 200, {
            ok: true,
            direction: 'push',
            connectionId: connection.id,
            sourceEnvironmentId: environmentId,
            bytes: buffer.length,
            dshVersion: exported.dshVersion || created.dshVersion || 'auto',
            warnings: [...(exported.warnings || []), ...(Array.isArray(remoteJson.warnings) ? remoteJson.warnings : [])],
            environment: created,
          })
        } catch (error) {
          const status = error instanceof HttpError ? error.statusCode : 400
          send(res, status, { error: sanitizeRemoteError(error, redact), connectionId: connection.id })
        }
      },
    },
    {
      method: 'POST',
      path: '/api/remote/environments/pull',
      async handle({ req, res }) {
        let connection
        let environmentId
        let customName = ''
        let includeSkills = false
        try {
          const body = await readJson(req)
          connection = resolveTargetDevice(body.connectionId)
          environmentId = safeEnvironmentId(body.environmentId)
          customName = body.name ? safeEnvironmentName(body.name) : ''
          includeSkills = body.includeSkills === true
        } catch (error) {
          const mapped = classifyRemoteError(error, { redactFn: redact })
          const status = error?.remoteProxyCode ? mapped.status : 400
          send(res, status, {
            error: mapped.message,
            ...(error?.remoteProxyCode ? { code: mapped.code } : {}),
          })
          return
        }

        let remoteCtx
        try {
          remoteCtx = await ensureTargetRemoteCore(connection, '~/.dsh')
        } catch (error) {
          const mapped = classifyRemoteError(error, { redactFn: redact })
          send(res, mapped.status, {
            error: mapped.message,
            code: mapped.code,
            connectionId: connection.id,
            ...(mapped.reasonCode ? { reasonCode: mapped.reasonCode } : {}),
            ...(mapped.prepareStatus ? { prepareStatus: mapped.prepareStatus } : {}),
          })
          return
        }

        try {
          const exportRes = await remoteCtx.core.requestPayload('/api/environments/export-pack', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              id: environmentId,
              ...(customName ? { name: customName } : {}),
              ...(includeSkills ? { includeSkills: true } : {}),
            }),
            timeoutMs: 15 * 60 * 1000,
          })
          if (exportRes.status === 404) {
            send(res, 501, {
              error: '远端 dsh-x-core 版本较旧，不支持环境镜像拉取，请先更新远端核心',
              code: REMOTE_PROXY_ERROR.REMOTE_UNSUPPORTED,
              connectionId: connection.id,
            })
            return
          }
          if (!exportRes.ok) {
            const errJson = parseJsonSafe(exportRes.text) || {}
            send(res, exportRes.status >= 400 && exportRes.status < 600 ? exportRes.status : 502, {
              error: sanitizeRemoteError(errJson.error || `远端导出失败（HTTP ${exportRes.status}）`, redact),
              code: errJson.code || REMOTE_PROXY_ERROR.REMOTE_OFFLINE,
              connectionId: connection.id,
            })
            return
          }
          const packBuffer = Buffer.isBuffer(exportRes.body) ? exportRes.body : Buffer.from(String(exportRes.text || ''), 'binary')
          const rawMeta = cleanHeaderValue(exportRes.headers?.['x-dsh-export-meta'], 4096)
          let exportMeta = {}
          if (rawMeta) {
            try { exportMeta = JSON.parse(decodeURIComponent(rawMeta)) } catch { exportMeta = {} }
          }
          const { inspect, imported } = await importLocalPackBuffer(packBuffer, {
            name: customName,
            autoImport: true,
            includeSkills,
          })
          const created = summarizeEnvironment(imported.environment)
          await emitState().catch(() => {})
          pushLog(`[互联] 已从 ${connection.name} 拉取远端实例「${environmentId}」到本机（${created?.id || created?.name}，${packBuffer.length} B）`)
          send(res, 200, {
            ok: true,
            direction: 'pull',
            connectionId: connection.id,
            sourceEnvironmentId: environmentId,
            bytes: packBuffer.length,
            dshVersion: created?.dshVersion || exportMeta.dshVersion || 'auto',
            warnings: [...(Array.isArray(exportMeta.warnings) ? exportMeta.warnings : []), ...(inspect?.warnings || [])],
            environment: created,
          })
        } catch (error) {
          const status = error instanceof HttpError ? error.statusCode : 400
          send(res, status, { error: sanitizeRemoteError(error, redact), connectionId: connection.id })
        }
      },
    },
  ]

  return {
    handleConnectionScopedRequest,
    handle: (ctx) => dispatchRoutes(routes, ctx),
    updateCachedCounts,
    forgetConnectionCache,
  }
}
