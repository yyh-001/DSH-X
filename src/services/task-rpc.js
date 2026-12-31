/**
 * 本机 DSH 0.3.x 实例 Typert Remote HTTP RPC 服务端代理（`POST /api/task/rpc`）。
 *
 * 设计目的：
 * 让云端总控或其它互联节点（通过 `x-dsh-connection` 经由 Federation / SSH / WSL 代理到本机）
 * 能够安全驱动本机运行中的 DSH 实例（`session/*` 与 `agentPresets/list`），实现
 * 「云端大脑统一调度 + 多端节点分散执行」的分布式任务派活，而无需把实例 `?token=` 或
 * `dsh-auth-*` Cookie 暴露到跨机网络。
 *
 * 安全边界：
 * - 严格白名单 `namespace/method`，拒绝任意路径转发；
 * - 仅允许连接本机 `backend === 'local'` 启动项对应的 loopback 实例（127.0.0.1 / localhost / ::1 且无 userinfo）；
 * - Cookie 仅驻留本进程内存，401/403 自动按最新实例状态刷新重试一次。
 */
import { randomUUID } from 'node:crypto'

export const ALLOWED_TASK_RPC_METHODS = Object.freeze(new Set([
  'session/list',
  'session/create',
  'session/prompt',
  'session/state',
  'session/wait',
  'session/cancel',
  'session/events',
  'agentPresets/list',
]))

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])
const DEFAULT_RPC_TIMEOUT_MS = 30_000
const MAX_RPC_TIMEOUT_MS = 120_000

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normPath(value) {
  return String(value ?? '').trim().replace(/[\\/]+$/u, '').toLowerCase()
}

function parseLoopbackUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return { ok: false, status: 409, code: 'INSTANCE_STOPPED', error: 'Running DSH instance has no ready URL.' }
  }
  let parsed
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    return { ok: false, status: 502, code: 'OPERATION_FAILED', error: 'Running DSH instance URL is invalid.' }
  }
  if (parsed.username || parsed.password) {
    return { ok: false, status: 403, code: 'OPERATION_FAILED', error: 'Instance URL credentials are forbidden.' }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, status: 403, code: 'OPERATION_FAILED', error: `Unsupported instance protocol: ${parsed.protocol}` }
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    return { ok: false, status: 403, code: 'OPERATION_FAILED', error: `Non-loopback host "${parsed.hostname}" rejected.` }
  }
  return {
    ok: true,
    origin: parsed.origin,
    token: parsed.searchParams.get('token') || '',
  }
}

function readSetCookieHeader(response) {
  const headers = response?.headers
  if (!headers) return ''
  const rawList = typeof headers.getSetCookie === 'function'
    ? headers.getSetCookie()
    : (headers.get?.('set-cookie') ? [headers.get('set-cookie')] : [])
  const pairs = (Array.isArray(rawList) ? rawList : [])
    .map((item) => String(item).split(';', 1)[0].trim())
    .filter((item) => item && item.includes('=') && !/[\r\n]/.test(item))
  const dshAuth = pairs.filter((pair) => pair.toLowerCase().startsWith('dsh-auth-'))
  return (dshAuth.length ? dshAuth : pairs).join('; ')
}

function findMatchingLocalInstance(preset, instances, { defaultProfile = 'web', defaultDshHome = '' } = {}) {
  const list = Array.isArray(instances) ? instances : []
  const profile = preset.profile || defaultProfile
  const expectedHome = normPath(preset.dshHome || defaultDshHome)
  return list.find((proc) => {
    if (!proc || (proc.backend || 'local') !== 'local') return false
    if (proc.profile !== profile) return false
    return normPath(proc.home || defaultDshHome) === expectedHome
  }) || null
}

/**
 * 创建本机 DSH 实例任务 RPC 处理器。
 */
export function createTaskRpcHandler({
  getLaunchPresets = () => [],
  getRunningInstances = () => [],
  getDefaultProfile = () => 'web',
  getDefaultDshHome = () => '',
  fetchImpl = fetch,
} = {}) {
  /** @type {Map<string, string>} `${origin}|${token}` -> Cookie header */
  const cookieCache = new Map()

  async function exchangeCookie(origin, token, { force = false, signal } = {}) {
    if (!token) {
      return { ok: false, status: 502, code: 'OPERATION_FAILED', error: 'Running DSH instance URL is missing its auth token.' }
    }
    const cacheKey = `${origin}|${token}`
    if (!force && cookieCache.has(cacheKey)) {
      return { ok: true, cookie: cookieCache.get(cacheKey) }
    }
    let response
    try {
      response = await fetchImpl(`${origin}/?token=${encodeURIComponent(token)}`, {
        method: 'GET',
        redirect: 'manual',
        signal,
      })
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      return { ok: false, status: 502, code: 'OPERATION_FAILED', error: `Failed to connect to local DSH instance: ${msg}` }
    }
    const cookie = readSetCookieHeader(response)
    if (!cookie) {
      return { ok: false, status: 502, code: 'OPERATION_FAILED', error: `Local DSH instance did not return a session cookie (HTTP ${response.status}).` }
    }
    cookieCache.set(cacheKey, cookie)
    if (cookieCache.size > 64) {
      const oldest = cookieCache.keys().next().value
      if (oldest !== undefined) cookieCache.delete(oldest)
    }
    return { ok: true, cookie }
  }

  function resolveRunningEndpoint(launchId) {
    const cleanId = String(launchId || '').trim()
    if (!cleanId) {
      return { ok: false, status: 400, code: 'INVALID_ARGUMENT', error: 'Missing launchId.' }
    }
    const presets = Array.isArray(getLaunchPresets()) ? getLaunchPresets() : []
    const preset = presets.find((item) => item && String(item.id || '').trim() === cleanId)
    if (!preset) {
      return { ok: false, status: 404, code: 'TARGET_NOT_FOUND', error: `Launch preset not found: "${cleanId}".` }
    }
    if ((preset.backend || 'local') !== 'local') {
      return {
        ok: false,
        status: 400,
        code: 'REMOTE_BACKEND_UNSUPPORTED',
        error: `Launch "${preset.name || cleanId}" uses non-local backend "${preset.backend}".`,
      }
    }
    const live = findMatchingLocalInstance(preset, getRunningInstances(), {
      defaultProfile: getDefaultProfile(),
      defaultDshHome: getDefaultDshHome(),
    })
    if (!live || live.status !== 'running' || !live.url) {
      return {
        ok: false,
        status: 409,
        code: 'INSTANCE_STOPPED',
        error: `Instance "${preset.name || cleanId}" (${cleanId}) is not running (status: ${live?.status || 'stopped'}).`,
      }
    }
    const endpoint = parseLoopbackUrl(live.url)
    if (!endpoint.ok) return endpoint
    return { ok: true, preset, live, endpoint }
  }

  /**
   * 执行一次白名单内 Typert HTTP RPC 并返回 `{ status, body }`。
   */
  async function invoke(body) {
    if (!isRecord(body)) {
      return { status: 400, body: { ok: false, code: 'INVALID_ARGUMENT', error: 'Request body must be a JSON object.' } }
    }
    const namespace = String(body.namespace || '').trim()
    const method = String(body.method || '').trim()
    const methodName = `${namespace}/${method}`
    if (!ALLOWED_TASK_RPC_METHODS.has(methodName)) {
      return {
        status: 400,
        body: { ok: false, code: 'INVALID_ARGUMENT', error: `RPC method "${methodName}" is not allowed.` },
      }
    }
    const args = isRecord(body.args) ? body.args : {}
    const rawTimeout = Number(body.timeoutMs)
    const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout >= 2000
      ? Math.min(Math.trunc(rawTimeout), MAX_RPC_TIMEOUT_MS)
      : DEFAULT_RPC_TIMEOUT_MS

    let resolved = resolveRunningEndpoint(body.launchId)
    if (!resolved.ok) {
      return { status: resolved.status, body: { ok: false, code: resolved.code, error: resolved.error } }
    }

    const attempt = async (endpoint, forceRefreshCookie) => {
      const signal = AbortSignal.timeout(timeoutMs)
      const auth = await exchangeCookie(endpoint.origin, endpoint.token, { force: forceRefreshCookie, signal })
      if (!auth.ok) return { done: true, status: auth.status, body: { ok: false, code: auth.code, error: auth.error } }

      const rpcId = randomUUID()
      let response
      try {
        response = await fetchImpl(`${endpoint.origin}/api/${methodName}`, {
          method: 'POST',
          redirect: 'error',
          headers: {
            'content-type': 'application/json',
            cookie: auth.cookie,
          },
          body: JSON.stringify({
            type: 'client-request',
            rpcId,
            method: methodName,
            payload: { args },
          }),
          signal,
        })
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error)
        const isTimeout = /abort|timeout/i.test(msg)
        return {
          done: true,
          status: isTimeout ? 504 : 502,
          body: { ok: false, code: isTimeout ? 'TIMEOUT' : 'OPERATION_FAILED', error: `DSH RPC ${methodName} failed: ${msg}` },
        }
      }

      if (response.status === 401 || response.status === 403) {
        return { done: false, authExpired: true, upstreamStatus: response.status }
      }

      const text = await response.text()
      let envelope = null
      if (text) {
        try { envelope = JSON.parse(text) } catch { envelope = null }
      }

      if (!response.ok) {
        return {
          done: true,
          status: response.status === 404 || response.status === 405 || response.status === 501 ? 501 : 502,
          body: {
            ok: false,
            upstreamStatus: response.status,
            envelope: isRecord(envelope) ? envelope : undefined,
            error: `DSH RPC ${methodName} failed (HTTP ${response.status}).`,
          },
        }
      }

      if (!isRecord(envelope) || envelope.type !== 'server-response' || envelope.rpcId !== rpcId || !isRecord(envelope.result)) {
        return {
          done: true,
          status: 502,
          body: { ok: false, code: 'DSH_API_UNSUPPORTED', error: `DSH RPC ${methodName} returned an unexpected envelope.` },
        }
      }

      if (envelope.result.ok !== true) {
        return {
          done: true,
          status: 502,
          body: {
            ok: false,
            upstreamStatus: response.status,
            envelope,
            error: envelope.result.error?.message || `DSH RPC ${methodName} failed.`,
          },
        }
      }

      return { done: true, status: 200, body: { ok: true, value: envelope.result.value } }
    }

    const first = await attempt(resolved.endpoint, false)
    if (first.done) return { status: first.status, body: first.body }

    // 401/403：实例可能已重启，重新解析一次运行中端口并强制重换 Cookie
    const refreshed = resolveRunningEndpoint(body.launchId)
    if (refreshed.ok) resolved = refreshed
    const second = await attempt(resolved.endpoint, true)
    if (second.done) return { status: second.status, body: second.body }

    return {
      status: 502,
      body: {
        ok: false,
        code: 'OPERATION_FAILED',
        error: `DSH instance authentication failed for ${methodName} after cookie refresh (HTTP ${second.upstreamStatus}).`,
      },
    }
  }

  return { invoke }
}
