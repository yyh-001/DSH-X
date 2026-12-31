/**
 * `dshx` 守护进程发现、无头自动拉起（DSH_NO_OPEN=1）、Bearer 鉴权与作用域请求客户端。
 */
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { APP_DIR } from '../filemanager.js'
import { readManagerSession } from '../manager-auth.js'
import {
  CliError,
  EXIT_CODES,
  classifyHttpError,
  daemonUnreachableError,
} from './errors.js'

const DEFAULT_PORT = 3780
const PORT_SCAN = 16
const PORT_SCAN_BATCH_SIZE = 4
const PORT_SCAN_PROBE_TIMEOUT_MS = 450
const DEFAULT_PING_TIMEOUT_MS = 1200

function isValidPort(value) {
  return Number.isInteger(value) && value >= 1 && value <= 65535
}

/** 轻量读取配置端口（PORT 环境变量 > APP_DIR/settings.json > 3780），避免拉入 settings.js -> sync.js。 */
export function resolveConfiguredPort() {
  const fromEnv = Number(process.env.PORT || 0)
  if (isValidPort(fromEnv)) return fromEnv
  try {
    const file = join(APP_DIR, 'settings.json')
    if (existsSync(file)) {
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      const fromFile = Number(parsed?.port)
      if (isValidPort(fromFile)) return fromFile
    }
  } catch { /* ignore unreadable or invalid settings.json */ }
  return DEFAULT_PORT
}

/** 分批并发探测本机端口窗口（每批 4 并发），按端口升序确定性返回首个命中的管理器。 */
export async function scanManagerPorts(preferredPort, {
  scanCount = PORT_SCAN,
  batchSize = PORT_SCAN_BATCH_SIZE,
  timeoutMs = PORT_SCAN_PROBE_TIMEOUT_MS,
  probe = probeManagerUrl,
} = {}) {
  const start = Number(preferredPort)
  if (!isValidPort(start)) return null
  const step = Math.max(1, Math.trunc(Number(batchSize) || PORT_SCAN_BATCH_SIZE))
  const total = Math.max(1, Math.trunc(Number(scanCount) || PORT_SCAN))
  for (let offset = 0; offset < total; offset += step) {
    const batch = []
    for (let i = 0; i < step && offset + i < total; i += 1) {
      const candidate = start + offset + i
      if (candidate > 65535) break
      batch.push(candidate)
    }
    if (!batch.length) break
    const results = await Promise.all(
      batch.map((candidate) => probe(`http://127.0.0.1:${candidate}`, timeoutMs)),
    )
    const matched = results.find(Boolean)
    if (matched) return matched
  }
  return null
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function normalizeBaseUrl(raw) {
  let parsed
  try {
    parsed = new URL(String(raw || '').trim())
  } catch {
    throw new CliError({
      code: 'INVALID_ARGUMENT',
      message: `Invalid manager URL: ${raw}`,
      exitCode: EXIT_CODES.USAGE,
    })
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new CliError({
      code: 'INVALID_ARGUMENT',
      message: `Manager URL must use http or https: ${raw}`,
      exitCode: EXIT_CODES.USAGE,
    })
  }
  return `${parsed.protocol}//${parsed.host}`
}

/** 探测指定地址是否为 DSH-X 管理器（依赖 /api/ping 的 { app: 'dsh-x' } 身份标记）。 */
export async function probeManagerUrl(baseUrl, timeoutMs = DEFAULT_PING_TIMEOUT_MS) {
  const clean = String(baseUrl || '').replace(/\/+$/, '')
  if (!clean) return null
  try {
    const res = await fetch(`${clean}/api/ping`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) return null
    const data = await res.json().catch(() => null)
    if (data?.app !== 'dsh-x') return null
    const parsedUrl = new URL(clean)
    const port = Number(data.port) || Number(parsedUrl.port) || (parsedUrl.protocol === 'https:' ? 443 : 80)
    return {
      baseUrl: clean,
      port,
      version: String(data.version || ''),
    }
  } catch {
    return null
  }
}

/** 按优先级发现已在运行的 DSH-X 管理器。 */
export async function discoverManager(globalOpts = {}) {
  const session = readManagerSession(APP_DIR)
  const explicitToken = String(globalOpts.token || process.env.DSH_X_MANAGER_TOKEN || '').trim()

  const attachToken = (found) => {
    if (!found) return null
    let token = explicitToken
    if (!token && session?.token && (!session.port || Number(session.port) === Number(found.port))) {
      token = String(session.token)
    }
    return { ...found, token }
  }

  // 1. 显式 --url
  if (globalOpts.url) {
    const base = normalizeBaseUrl(globalOpts.url)
    const found = await probeManagerUrl(base, Math.min(globalOpts.timeoutMs || 5000, 5000))
    return attachToken(found)
  }

  // 2. 显式 --port
  if (globalOpts.port) {
    const found = await probeManagerUrl(`http://127.0.0.1:${globalOpts.port}`)
    return attachToken(found)
  }

  // 3. 子进程注入的 DSH_X_MANAGER_URL（dsh 子进程里的 AI 开箱即用）
  if (process.env.DSH_X_MANAGER_URL) {
    try {
      const base = normalizeBaseUrl(process.env.DSH_X_MANAGER_URL)
      const found = await probeManagerUrl(base)
      if (found) return attachToken(found)
    } catch { /* 继续回退到 session / 端口探测 */ }
  }

  // 4. APP_DIR/manager-token.json 记录的最近会话端口
  if (session?.port) {
    const found = await probeManagerUrl(`http://127.0.0.1:${session.port}`)
    if (found) return attachToken(found)
  } else if (session?.url) {
    try {
      const parsed = new URL(session.url)
      const found = await probeManagerUrl(`${parsed.protocol}//${parsed.host}`)
      if (found) return attachToken(found)
    } catch { /* ignore */ }
  }

  // 5. 配置端口及其顺延窗口（PORT / settings.json / 3780），按 4 并发分批探测
  const preferred = resolveConfiguredPort()
  const scanned = await scanManagerPorts(preferred)
  if (scanned) return attachToken(scanned)

  return null
}

/**
 * 以无头脱离模式（DSH_NO_OPEN=1）自动拉起本机 dsh-x-core，等待 /api/ping 与 session token 就绪。
 */
export async function startManagerHeadless(globalOpts = {}) {
  const startScript = fileURLToPath(new URL('../start.js', import.meta.url))
  if (!existsSync(startScript)) {
    throw daemonUnreachableError(`Cannot locate DSH-X manager entry script: ${startScript}`, {
      hint: 'Verify DSH-X installation integrity or pass --url to connect to an existing daemon.',
    })
  }

  const env = { ...process.env, DSH_NO_OPEN: '1' }
  delete env.DSH_APP_WINDOW
  if (globalOpts.port) env.PORT = String(globalOpts.port)

  const child = spawn(process.execPath, [startScript], {
    env,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  })
  child.unref()

  const deadline = Date.now() + Math.max(2000, Number(globalOpts.timeoutMs) || 15_000)
  while (Date.now() < deadline) {
    await sleep(140)
    const found = await discoverManager({ ...globalOpts, url: '' })
    if (found) {
      // 确保 manager-token.json 已经同步落盘（startServer 在 listen 后同步写 session）
      let token = found.token
      if (!token) {
        for (let i = 0; i < 4; i += 1) {
          const fresh = readManagerSession(APP_DIR)
          if (fresh?.token && (!fresh.port || Number(fresh.port) === Number(found.port))) {
            token = String(fresh.token)
            break
          }
          await sleep(80)
        }
      }
      return {
        ...found,
        token,
        autoStarted: true,
        pid: child.pid || null,
      }
    }
  }

  throw new CliError({
    code: 'DAEMON_START_TIMEOUT',
    message: `Timed out waiting for headless DSH-X manager to start (${globalOpts.timeoutMs || 15_000}ms).`,
    exitCode: EXIT_CODES.DAEMON_UNREACHABLE,
    hint: `Inspect ${APP_DIR}/manager.log or run \`dshx doctor --offline\`.`,
    suggestedCommands: ['dshx doctor --offline', 'dshx logs --offline --tail 80'],
  })
}

export async function ensureManager(globalOpts = {}, { autoStart = true } = {}) {
  const existing = await discoverManager(globalOpts)
  if (existing) return { ...existing, autoStarted: false }

  if (!autoStart || globalOpts.noAutoStart || globalOpts.url) {
    const targetDesc = globalOpts.url || (globalOpts.port ? `http://127.0.0.1:${globalOpts.port}` : `port ${resolveConfiguredPort()}`)
    throw daemonUnreachableError(`DSH-X manager is not reachable at ${targetDesc}.`, {
      hint: globalOpts.url
        ? 'Verify --url is running and reachable.'
        : 'Run `dshx daemon start` or omit --no-auto-start to auto-spawn DSH-X headlessly.',
      suggestedCommands: ['dshx daemon start', 'dshx doctor --offline'],
    })
  }

  return await startManagerHeadless(globalOpts)
}

/** 创建带自动发现、Bearer 鉴权、作用域头和无感备份能力的 API 客户端。 */
export async function createClient(globalOpts = {}, { autoStart = true } = {}) {
  const conn = await ensureManager(globalOpts, { autoStart })
  let resolvedScopeHeaders = null
  let resolvedDeviceMeta = 'local'

  async function rawRequest(method, path, {
    body = undefined,
    query = undefined,
    headers = {},
    timeoutMs = undefined,
    rawText = false,
  } = {}) {
    const upper = String(method || 'GET').toUpperCase()
    const cleanPath = String(path || '').startsWith('/') ? String(path) : `/${path}`
    const url = new URL(`${conn.baseUrl}${cleanPath}`)
    if (query && typeof query === 'object') {
      for (const [key, value] of Object.entries(query)) {
        if (value === undefined || value === null || value === '') continue
        url.searchParams.set(key, String(value))
      }
    }

    const reqHeaders = { ...headers }
    if (conn.token && !reqHeaders.authorization) {
      reqHeaders.authorization = `Bearer ${conn.token}`
    }
    let payloadBody
    if (body !== undefined && upper !== 'GET' && upper !== 'HEAD') {
      if (Buffer.isBuffer(body) || typeof body === 'string') {
        payloadBody = body
      } else {
        reqHeaders['content-type'] = reqHeaders['content-type'] || 'application/json'
        payloadBody = JSON.stringify(body)
      }
    }

    const effectiveTimeout = timeoutMs ?? Math.max(globalOpts.timeoutMs || 15_000, upper === 'POST' ? 120_000 : 30_000)
    let res
    try {
      res = await fetch(url, {
        method: upper,
        headers: reqHeaders,
        ...(payloadBody !== undefined ? { body: payloadBody } : {}),
        cache: 'no-store',
        signal: AbortSignal.timeout(effectiveTimeout),
      })
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      throw new CliError({
        code: /abort|timeout/i.test(msg) ? 'TIMEOUT' : 'NETWORK_ERROR',
        message: `${upper} ${cleanPath} failed: ${msg}`,
        exitCode: EXIT_CODES.REMOTE_ERROR,
      })
    }

    const contentType = String(res.headers.get('content-type') || '').toLowerCase()
    const text = await res.text()
    let parsed = null
    if (text && (contentType.includes('application/json') || (!rawText && (text.startsWith('{') || text.startsWith('['))))) {
      try { parsed = JSON.parse(text) } catch { parsed = null }
    }

    if (!res.ok) {
      throw classifyHttpError(res.status, parsed ?? text, { method: upper, path: cleanPath })
    }
    if (rawText) return text
    return parsed !== null ? parsed : text
  }

  function setScopeHeaders(headers, deviceName = 'local') {
    resolvedScopeHeaders = { ...headers }
    resolvedDeviceMeta = deviceName || 'local'
  }

  async function request(method, path, options = {}) {
    const mergedHeaders = {
      ...(resolvedScopeHeaders || {}),
      ...(options.headers || {}),
    }
    return await rawRequest(method, path, { ...options, headers: mergedHeaders })
  }

  /**
   * 风险写操作前静默创建配置快照；不阻塞主操作，成功时返回可供 AI 一键回滚的元数据。
   */
  async function tryProfileBackup(profile, extraHeaders = {}) {
    if (!profile) return null
    try {
      const res = await request('POST', '/api/profile-backups/snapshot', {
        body: { profile, force: false },
        headers: extraHeaders,
        timeoutMs: 10_000,
      })
      const id = res?.backup?.id
      if (!id) return null
      const scopeParts = []
      if (globalOpts.device && globalOpts.device !== 'local') scopeParts.push(`--device ${globalOpts.device}`)
      if (globalOpts.home) scopeParts.push(`--home ${JSON.stringify(globalOpts.home)}`)
      const scopeSuffix = scopeParts.length ? ` ${scopeParts.join(' ')}` : ''
      return {
        id,
        profile,
        rollbackCommand: `dshx backup restore ${id} --profile ${profile}${scopeSuffix}`,
      }
    } catch {
      return null
    }
  }

  return {
    baseUrl: conn.baseUrl,
    port: conn.port,
    version: conn.version,
    token: conn.token,
    autoStarted: Boolean(conn.autoStarted),
    get deviceMeta() { return resolvedDeviceMeta },
    get scopeHeaders() { return { ...resolvedScopeHeaders } },
    get hasRemoteDevice() {
      const connId = String(resolvedScopeHeaders?.['x-dsh-connection'] || '').trim()
      return Boolean(connId && connId.toLowerCase() !== 'local')
    },
    setScopeHeaders,
    rawRequest,
    request,
    get: (path, options = {}) => request('GET', path, options),
    post: (path, body = {}, options = {}) => request('POST', path, { ...options, body }),
    patch: (path, body = {}, options = {}) => request('PATCH', path, { ...options, body }),
    del: (path, options = {}) => request('DELETE', path, options),
    tryProfileBackup,
  }
}
