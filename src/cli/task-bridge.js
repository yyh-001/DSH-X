/**
 * `dshx task` 复用型多实例任务桥接核心（零第三方依赖，可被 CLI 或未来 MCP 壳直接复用）。
 *
 * 职责边界：
 * - 目标解析：支持按 launchId / name / sourceAppId 匹配启动项；歧义返回 TARGET_AMBIGUOUS + candidates，未命中返回 TARGET_NOT_FOUND。
 * - 安全护栏：仅允许连接本机 loopback（127.0.0.1 / localhost / ::1 且无 userinfo），防 SSRF；
 *   实例 `?token=` 与换取的 `dsh-auth-*` Cookie 仅驻留进程内存，不外泄到返回值或错误信息。
 * - 运行时通信：通过运行中 DSH 0.3.x Web 实例的官方 Typert Remote HTTP RPC（`POST /api/<ns>/<method>`）
 *   完成 session/list、create、prompt、state、wait、cancel、events 与 agentPresets/list 调用；
 *   401/403 自动刷新 `/api/state` 并重换一次 Cookie。
 */
import { randomUUID } from 'node:crypto'
import { CliError, EXIT_CODES } from './errors.js'
import { normPath } from './resolvers.js'

export const MAX_WAIT_MS = 25_000
export const DEFAULT_RPC_TIMEOUT_MS = 15_000
export const DEFAULT_MAX_MESSAGES = 20

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])
const UNSUPPORTED_UPSTREAM_CODES = new Set([
  'gateway/method-not-found',
  'gateway/not-found',
  'gateway/endpoint-not-found',
  'gateway/arguments-invalid',
])

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function norm(value) {
  return String(value ?? '').trim().toLowerCase()
}

const samePathLoose = (left, right) => normPath(left) === normPath(right)

/** 校验并解析运行中实例的 loopback URL 与一次性 token；拒绝任何非回环或带账号密码的地址。 */
export function parseLoopbackInstanceUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new CliError({
      code: 'OPERATION_FAILED',
      message: 'Running DSH instance has no ready URL.',
      exitCode: EXIT_CODES.OPERATION_FAILED,
    })
  }
  let parsed
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    throw new CliError({
      code: 'OPERATION_FAILED',
      message: 'Running DSH instance URL is invalid.',
      exitCode: EXIT_CODES.OPERATION_FAILED,
    })
  }
  if (parsed.username || parsed.password) {
    throw new CliError({
      code: 'OPERATION_FAILED',
      message: 'Instance URL rejected by loopback security guard (credentials in URL are not allowed).',
      exitCode: EXIT_CODES.OPERATION_FAILED,
      details: { reason: 'URL_CREDENTIALS_FORBIDDEN' },
    })
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new CliError({
      code: 'OPERATION_FAILED',
      message: `Instance URL protocol "${parsed.protocol}" rejected by loopback security guard.`,
      exitCode: EXIT_CODES.OPERATION_FAILED,
      details: { reason: 'UNSUPPORTED_PROTOCOL' },
    })
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new CliError({
      code: 'OPERATION_FAILED',
      message: `Non-loopback instance host "${parsed.hostname}" rejected by SSRF guard.`,
      exitCode: EXIT_CODES.OPERATION_FAILED,
      details: { reason: 'NON_LOOPBACK_HOST' },
    })
  }
  const token = parsed.searchParams.get('token') || ''
  const port = Number(parsed.port) || (parsed.protocol === 'https:' ? 443 : 80)
  return {
    origin: parsed.origin,
    host: parsed.hostname,
    port,
    token,
  }
}

/** 在 `/api/state` 快照中查找与指定 launchPreset 匹配的运行中实例进程。 */
export function findMatchingInstance(preset, state) {
  const list = Array.isArray(state?.instances) ? state.instances : []
  const backend = preset.backend || 'local'
  const profile = preset.profile || state?.profile || 'web'
  const defHome = state?.dshHome || ''
  return list.find((proc) => {
    if (!proc) return false
    if ((proc.backend || 'local') !== backend) return false
    if (proc.profile !== profile) return false
    if (backend === 'local') {
      return samePathLoose(proc.home || defHome, preset.dshHome || defHome)
    }
    if (preset.connectionId && proc.connectionId) {
      return proc.connectionId === preset.connectionId
    }
    return true
  }) || null
}

function candidateOfPreset(preset, state) {
  const live = findMatchingInstance(preset, state)
  return {
    id: preset.id,
    name: preset.name,
    ...(preset.sourceAppId ? { sourceAppId: preset.sourceAppId } : {}),
    ...(preset.sourceAppVersion ? { sourceAppVersion: preset.sourceAppVersion } : {}),
    backend: preset.backend || 'local',
    profile: preset.profile || state?.profile || 'web',
    status: live?.status || 'stopped',
  }
}

/**
 * 解析目标启动项（支持 `launchId` / `name` / `sourceAppId`）：
 * - 显式传入 target：精确 ID → 精确名称 → 精确 sourceAppId → 唯一前缀/子串；歧义报 TARGET_AMBIGUOUS，未命中报 TARGET_NOT_FOUND。
 * - 省略 target：仅当存在唯一运行中本机实例（或全局仅 1 个本机启动项）时自动选中，否则报 TARGET_AMBIGUOUS 绝不盲猜。
 */
export function resolveTaskTarget(state, target = '', { commandPrefix = 'dshx task' } = {}) {
  const presets = Array.isArray(state?.launchPresets) ? state.launchPresets : []
  const raw = String(target || '').trim()

  if (!raw) {
    const runningLocal = presets.filter((preset) => {
      if ((preset.backend || 'local') !== 'local') return false
      const live = findMatchingInstance(preset, state)
      return live?.status === 'running'
    })
    if (runningLocal.length === 1) return runningLocal[0]
    if (runningLocal.length > 1) {
      const candidates = runningLocal.map((p) => candidateOfPreset(p, state))
      throw new CliError({
        code: 'TARGET_AMBIGUOUS',
        message: 'Multiple local DSH instances are running; specify --launch <id|name|sourceAppId>.',
        exitCode: EXIT_CODES.NOT_FOUND,
        candidates,
        hint: 'Pass --launch with the exact launch id, name, or sourceAppId.',
        suggestedCommands: candidates.map((c) => `${commandPrefix} --launch ${c.id}`),
      })
    }
    if (presets.length === 1) return presets[0]
    const candidates = presets.slice(0, 10).map((p) => candidateOfPreset(p, state))
    if (candidates.length === 0) {
      throw new CliError({
        code: 'TARGET_NOT_FOUND',
        message: 'No launch presets configured in DSH-X.',
        exitCode: EXIT_CODES.NOT_FOUND,
        hint: 'Create or install an app/launch preset first, then run `dshx launch list`.',
      })
    }
    throw new CliError({
      code: 'TARGET_AMBIGUOUS',
      message: 'Target launch is required when multiple launch presets exist.',
      exitCode: EXIT_CODES.NOT_FOUND,
      candidates,
      hint: 'Pass --launch <id|name|sourceAppId>.',
      suggestedCommands: candidates.slice(0, 5).map((c) => `${commandPrefix} --launch ${c.id}`),
    })
  }

  const q = norm(raw)

  const exactId = presets.filter((p) => norm(p.id) === q)
  if (exactId.length === 1) return exactId[0]

  const exactName = presets.filter((p) => norm(p.name) === q)
  if (exactName.length === 1) return exactName[0]
  if (exactName.length > 1) {
    const candidates = exactName.map((p) => candidateOfPreset(p, state))
    throw new CliError({
      code: 'TARGET_AMBIGUOUS',
      message: `Multiple launches match name "${raw}".`,
      exitCode: EXIT_CODES.NOT_FOUND,
      candidates,
      hint: 'Pass the exact launch id.',
      suggestedCommands: candidates.map((c) => `${commandPrefix} --launch ${c.id}`),
    })
  }

  const exactApp = presets.filter((p) => p.sourceAppId && norm(p.sourceAppId) === q)
  if (exactApp.length === 1) return exactApp[0]
  if (exactApp.length > 1) {
    const candidates = exactApp.map((p) => candidateOfPreset(p, state))
    throw new CliError({
      code: 'TARGET_AMBIGUOUS',
      message: `Multiple launches share sourceAppId "${raw}".`,
      exitCode: EXIT_CODES.NOT_FOUND,
      candidates,
      hint: 'Pass the exact launch id or name.',
      suggestedCommands: candidates.map((c) => `${commandPrefix} --launch ${c.id}`),
    })
  }

  const partial = presets.filter((p) => {
    const id = norm(p.id)
    const name = norm(p.name)
    const appId = norm(p.sourceAppId)
    return (id && id.startsWith(q)) || (name && name.includes(q)) || (appId && appId.includes(q))
  })
  if (partial.length === 1) return partial[0]
  if (partial.length > 1) {
    const candidates = partial.map((p) => candidateOfPreset(p, state))
    throw new CliError({
      code: 'TARGET_AMBIGUOUS',
      message: `Multiple launches partially match "${raw}".`,
      exitCode: EXIT_CODES.NOT_FOUND,
      candidates,
      hint: 'Pass the exact launch id from candidates.',
      suggestedCommands: candidates.map((c) => `${commandPrefix} --launch ${c.id}`),
    })
  }

  const allCandidates = presets.slice(0, 10).map((p) => candidateOfPreset(p, state))
  throw new CliError({
    code: 'TARGET_NOT_FOUND',
    message: `Launch target not found: "${raw}".`,
    exitCode: EXIT_CODES.NOT_FOUND,
    hint: 'Run `dshx launch list` to see available launches and sourceAppIds.',
    ...(allCandidates.length ? { candidates: allCandidates } : {}),
    suggestedCommands: ['dshx launch list'],
  })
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

function resolveStartVersion(preset, state) {
  if (preset.version && preset.version !== 'auto') return preset.version
  const channel = preset.updateChannel || 'official'
  const planInstalled = state?.channelPlans?.[channel]?.installed
  if (Array.isArray(planInstalled) && planInstalled[0]) return planInstalled[0]
  if (Array.isArray(state?.installed) && state.installed[0]) return state.installed[0]
  throw new CliError({
    code: 'OPERATION_FAILED',
    message: `No installed DSH version available to start "${preset.name}".`,
    exitCode: EXIT_CODES.OPERATION_FAILED,
    hint: 'Install a DSH version first with `dshx version check` and `dshx version install <version>`.',
    suggestedCommands: ['dshx version list', 'dshx version check'],
  })
}

function extractTextFromContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (typeof block === 'string') {
      parts.push(block)
    } else if (isRecord(block) && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    }
  }
  return parts.join('')
}

/**
 * 从 `session/wait` 或 `session/events` 返回的记录列表中按 `seq` 升序提取助手消息与末条终态文本。
 */
export function extractAssistantMessages(records, { afterSeq = -1 } = {}) {
  const list = Array.isArray(records) ? records : []
  const messages = []
  let lastTurnEnd = null
  for (const entry of list) {
    const ev = isRecord(entry) && entry.type === 'event' && isRecord(entry.event)
      ? entry.event
      : (isRecord(entry) ? entry : null)
    if (!ev || typeof ev.type !== 'string') continue
    const seq = Number.isSafeInteger(ev.seq) ? ev.seq : null
    if (seq !== null && seq <= afterSeq) continue
    if (ev.type === 'assistant/message') {
      const content = ev.data?.message?.content ?? ev.data?.content
      const text = extractTextFromContent(content)
      messages.push({
        ...(seq !== null ? { seq } : {}),
        ...(typeof ev.time === 'number' ? { time: ev.time } : {}),
        text,
      })
    } else if (ev.type === 'turn/end') {
      lastTurnEnd = {
        ...(seq !== null ? { seq } : {}),
        reason: isRecord(ev.data?.reason) ? ev.data.reason : null,
      }
    }
  }
  messages.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))
  const nonEmpty = messages.filter((m) => m.text && m.text.trim().length > 0)
  const assistantText = nonEmpty.length ? nonEmpty[nonEmpty.length - 1].text : ''
  return { messages, assistantText, lastTurnEnd }
}

function classifyRpcFailure(status, envelopeOrText, methodName) {
  if (status === 404 || status === 405 || status === 501) {
    return new CliError({
      code: 'DSH_API_UNSUPPORTED',
      message: `DSH instance does not support "${methodName}" (HTTP ${status}).`,
      exitCode: EXIT_CODES.OPERATION_FAILED,
      hint: 'Upgrade this launch preset to DSH >= 0.3.0-rc.2 with Typert Remote session/* API.',
    })
  }
  if (isRecord(envelopeOrText) && isRecord(envelopeOrText.result) && isRecord(envelopeOrText.result.error)) {
    const remote = envelopeOrText.result.error
    const code = typeof remote.code === 'string' ? remote.code : ''
    const msg = typeof remote.message === 'string' && remote.message.trim()
      ? remote.message.trim()
      : `DSH RPC ${methodName} failed`
    if (UNSUPPORTED_UPSTREAM_CODES.has(code) || /unknown (?:method|endpoint)|not implemented|unsupported/i.test(msg)) {
      return new CliError({
        code: 'DSH_API_UNSUPPORTED',
        message: `DSH instance does not support "${methodName}": ${msg}`,
        exitCode: EXIT_CODES.OPERATION_FAILED,
        hint: 'Upgrade this launch preset to DSH >= 0.3.0-rc.2 with Typert Remote session/* API.',
        details: { upstreamCode: code || undefined },
      })
    }
    if (code === 'session/writer-held') {
      return new CliError({
        code: 'SESSION_WRITER_HELD',
        message: msg,
        exitCode: EXIT_CODES.OPERATION_FAILED,
        hint: 'Another DSH instance sharing the same DSH_HOME currently owns this session writer lock. Create a new session or stop the other owner.',
        details: { upstreamCode: code },
      })
    }
    if (code === 'session/not-found') {
      return new CliError({
        code: 'TARGET_NOT_FOUND',
        message: msg,
        exitCode: EXIT_CODES.NOT_FOUND,
        details: { upstreamCode: code },
      })
    }
    return new CliError({
      code: 'OPERATION_FAILED',
      message: `${methodName} failed: ${msg}`,
      exitCode: EXIT_CODES.OPERATION_FAILED,
      details: { upstreamCode: code || undefined },
    })
  }
  return new CliError({
    code: 'OPERATION_FAILED',
    message: `DSH RPC ${methodName} failed (HTTP ${status}).`,
    exitCode: EXIT_CODES.OPERATION_FAILED,
  })
}

function buildPendingInputHint(launch, pendingInput) {
  const list = Array.isArray(pendingInput) ? pendingInput : []
  const labels = list.join(', ') || 'input'
  return `Instance "${launch.name}" (${launch.id}) is waiting for human ${labels}. Open it in DSH-X to approve or answer, then re-run \`dshx task get\`.`
}

/**
 * 创建多实例任务桥接器。Cookie 仅缓存在该实例内存中；401/403 自动刷新 `/api/state` 并重换一次 Cookie。
 */
export function createTaskBridge(client, { fetchImpl = fetch, timeoutMs = DEFAULT_RPC_TIMEOUT_MS } = {}) {
  /** @type {Map<string, string>} `${origin}|${token}` -> Cookie header value */
  const cookieCache = new Map()

  function isRemoteScoped() {
    return Boolean(client?.hasRemoteDevice)
  }

  function remoteDeviceFlagSuffix() {
    if (!isRemoteScoped()) return ''
    const connId = String(client?.scopeHeaders?.['x-dsh-connection'] || '').trim()
    return connId ? ` --device ${connId}` : ''
  }

  async function fetchManagerState() {
    try {
      return isRemoteScoped()
        ? await client.request('GET', '/api/state')
        : await client.rawRequest('GET', '/api/state')
    } catch (error) {
      if (error instanceof CliError && (error.code === 'DAEMON_UNREACHABLE' || error.code === 'DAEMON_START_TIMEOUT')) {
        throw new CliError({
          code: 'MANAGER_UNREACHABLE',
          message: error.message,
          exitCode: EXIT_CODES.DAEMON_UNREACHABLE,
          hint: error.hint,
          suggestedCommands: error.suggestedCommands,
        })
      }
      throw error
    }
  }

  async function exchangeCookie(origin, token, { force = false, signal } = {}) {
    if (!token) {
      throw new CliError({
        code: 'OPERATION_FAILED',
        message: 'Running DSH instance URL is missing its authentication token.',
        exitCode: EXIT_CODES.OPERATION_FAILED,
      })
    }
    const cacheKey = `${origin}|${token}`
    if (!force && cookieCache.has(cacheKey)) return cookieCache.get(cacheKey)

    let response
    try {
      response = await fetchImpl(`${origin}/?token=${encodeURIComponent(token)}`, {
        method: 'GET',
        redirect: 'manual',
        signal,
      })
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      throw new CliError({
        code: 'OPERATION_FAILED',
        message: `Failed to connect to local DSH instance at ${origin}: ${msg}`,
        exitCode: EXIT_CODES.OPERATION_FAILED,
      })
    }
    const cookie = readSetCookieHeader(response)
    if (!cookie) {
      throw new CliError({
        code: 'OPERATION_FAILED',
        message: `DSH instance at ${origin} did not return a dsh-auth session cookie (HTTP ${response.status}).`,
        exitCode: EXIT_CODES.OPERATION_FAILED,
      })
    }
    cookieCache.set(cacheKey, cookie)
    return cookie
  }

  async function ensureRunningLaunch(target, { autoStart = false, startTimeoutMs = 90_000, commandPrefix = 'dshx task' } = {}) {
    const state = await fetchManagerState()
    const launch = resolveTaskTarget(state, target, { commandPrefix })
    const backend = launch.backend || 'local'
    if (backend !== 'local') {
      throw new CliError({
        code: 'REMOTE_BACKEND_UNSUPPORTED',
        message: `Launch "${launch.name}" uses "${backend}" backend; dshx task currently supports local instances only.`,
        exitCode: EXIT_CODES.REMOTE_ERROR,
        hint: 'Use a local launch preset or manage remote instances via `dshx launch` / `dshx remote`.',
        details: { launchId: launch.id, backend },
      })
    }

    let live = findMatchingInstance(launch, state)
    let autoStartedInstance = false

    if (!live || live.status !== 'running' || !live.url) {
      if (!autoStart) {
        throw new CliError({
          code: 'INSTANCE_STOPPED',
          message: `Instance "${launch.name}" (${launch.id}) is not running (status: ${live?.status || 'stopped'}).`,
          exitCode: EXIT_CODES.OPERATION_FAILED,
          hint: `Start it with \`dshx launch start ${launch.id}\` or pass \`--auto-start\` (stagger cold \`--auto-start\` calls for apps sharing the same DSH_HOME).`,
          suggestedCommands: [`dshx launch start ${launch.id}`],
          details: { launchId: launch.id, name: launch.name, status: live?.status || 'stopped' },
        })
      }

      const version = resolveStartVersion(launch, state)
      const profile = launch.profile || state?.profile || 'web'
      const startReq = isRemoteScoped() ? client.request : client.rawRequest
      const started = await startReq('POST', '/api/start', {
        body: { version, profile },
        headers: { 'x-dsh-launch-id': launch.id },
        timeoutMs: Math.max(startTimeoutMs, 90_000),
      })
      autoStartedInstance = true

      const deadline = Date.now() + Math.max(timeoutMs, 15_000)
      while (Date.now() < deadline) {
        const snap = await fetchManagerState()
        const fresh = findMatchingInstance(launch, snap)
        if (fresh && fresh.status === 'running' && fresh.url) {
          live = fresh
          break
        }
        if (started?.status === 'running' && started?.url) {
          live = {
            version: started.version || version,
            profile,
            home: started.home || launch.dshHome || snap?.dshHome || '',
            status: 'running',
            url: started.url,
          }
          break
        }
        await new Promise((r) => setTimeout(r, 150))
      }

      if (!live || live.status !== 'running' || !live.url) {
        throw new CliError({
          code: 'OPERATION_FAILED',
          message: `Timed out waiting for instance "${launch.name}" (${launch.id}) to become ready.`,
          exitCode: EXIT_CODES.OPERATION_FAILED,
          hint: `Inspect launch logs via \`dshx launch log ${launch.id} --tail 80\`.`,
          suggestedCommands: [`dshx launch log ${launch.id} --tail 80`],
        })
      }
    }

    if (isRemoteScoped()) {
      let port = 0
      try {
        const parsed = new URL(String(live.url || '').trim())
        port = Number(parsed.port) || (parsed.protocol === 'https:' ? 443 : 80)
      } catch { port = 0 }
      return {
        launch,
        live,
        endpoint: { origin: '', host: 'remote', port, token: '' },
        autoStartedInstance,
        remoteProxy: true,
      }
    }

    const endpoint = parseLoopbackInstanceUrl(live.url)
    return { launch, live, endpoint, autoStartedInstance, remoteProxy: false }
  }

  /**
   * 针对已解析的启动项调用一次 Typert HTTP RPC：
   * - 本机模式：直连本机 loopback 实例，401/403 自动刷新 `/api/state` 与 Cookie 后重试一次；
   * - 远端 `--device` 模式：通过 `POST /api/task/rpc` 经由 `x-dsh-connection` 转发到远端 `dsh-x-core` 代理执行。
   */
  async function invokeRpc(ctx, namespace, method, args, { rpcTimeoutMs = timeoutMs } = {}) {
    const methodName = `${namespace}/${method}`
    if (ctx.remoteProxy) {
      let res
      try {
        res = await client.request('POST', '/api/task/rpc', {
          body: {
            launchId: ctx.launch.id,
            namespace,
            method,
            args,
            timeoutMs: Math.max(2000, rpcTimeoutMs),
          },
          timeoutMs: Math.max(rpcTimeoutMs + 5000, 15_000),
        })
      } catch (error) {
        if (error instanceof CliError) {
          const detail = error.details
          if (isRecord(detail?.envelope)) {
            throw classifyRpcFailure(detail.upstreamStatus || 502, detail.envelope, methodName)
          }
          if (detail?.upstreamStatus === 404 || detail?.upstreamStatus === 405 || detail?.upstreamStatus === 501) {
            throw classifyRpcFailure(detail.upstreamStatus, detail, methodName)
          }
        }
        throw error
      }
      if (!isRecord(res) || res.ok !== true) {
        throw classifyRpcFailure(res?.upstreamStatus || 502, res?.envelope ?? res, methodName)
      }
      return res.value
    }

    let currentEndpoint = ctx.endpoint

    const attempt = async (forceRefreshCookie) => {
      const signal = AbortSignal.timeout(Math.max(2000, rpcTimeoutMs))
      const cookie = await exchangeCookie(currentEndpoint.origin, currentEndpoint.token, {
        force: forceRefreshCookie,
        signal,
      })
      const rpcId = randomUUID()
      let response
      try {
        response = await fetchImpl(`${currentEndpoint.origin}/api/${methodName}`, {
          method: 'POST',
          redirect: 'error',
          headers: {
            'content-type': 'application/json',
            cookie,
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
        throw new CliError({
          code: /abort|timeout/i.test(msg) ? 'TIMEOUT' : 'OPERATION_FAILED',
          message: `DSH RPC ${methodName} failed: ${msg}`,
          exitCode: EXIT_CODES.OPERATION_FAILED,
        })
      }

      if (response.status === 401 || response.status === 403) {
        return { authExpired: true, status: response.status }
      }

      const text = await response.text()
      let envelope = null
      if (text) {
        try { envelope = JSON.parse(text) } catch { envelope = null }
      }

      if (!response.ok) {
        throw classifyRpcFailure(response.status, envelope ?? text, methodName)
      }
      if (!isRecord(envelope) || envelope.type !== 'server-response' || envelope.rpcId !== rpcId || !isRecord(envelope.result)) {
        throw new CliError({
          code: 'DSH_API_UNSUPPORTED',
          message: `DSH RPC ${methodName} returned an unexpected response envelope.`,
          exitCode: EXIT_CODES.OPERATION_FAILED,
          hint: 'Upgrade this launch preset to DSH >= 0.3.0-rc.2.',
        })
      }
      if (envelope.result.ok !== true) {
        throw classifyRpcFailure(response.status, envelope, methodName)
      }
      return { authExpired: false, value: envelope.result.value }
    }

    const first = await attempt(false)
    if (!first.authExpired) return first.value

    // 401/403：实例可能已重启换了端口或密钥，回查 /api/state 后强制重换一次 Cookie 再试
    const freshState = await fetchManagerState()
    const freshLive = findMatchingInstance(ctx.launch, freshState)
    if (freshLive && freshLive.status === 'running' && freshLive.url) {
      currentEndpoint = parseLoopbackInstanceUrl(freshLive.url)
      ctx.endpoint = currentEndpoint
      ctx.live = freshLive
    }
    const second = await attempt(true)
    if (second.authExpired) {
      throw new CliError({
        code: 'OPERATION_FAILED',
        message: `DSH instance authentication failed for ${methodName} after cookie refresh (HTTP ${second.status}).`,
        exitCode: EXIT_CODES.OPERATION_FAILED,
      })
    }
    return second.value
  }

  async function tryListAgentPresets(ctx) {
    try {
      const res = await invokeRpc(ctx, 'agentPresets', 'list', {}, { rpcTimeoutMs: 5000 })
      if (!isRecord(res) || !Array.isArray(res.presets)) return undefined
      return res.presets
        .filter((item) => isRecord(item) && typeof item.id === 'string' && item.id)
        .map((item) => ({
          id: item.id,
          name: typeof item.name === 'string' ? item.name : item.id,
          ...(typeof item.description === 'string' && item.description ? { description: item.description } : {}),
          isDefault: item.isDefault === true,
        }))
    } catch {
      return undefined
    }
  }

  async function listSessions({ target = '', limit = 0, onlyLive = false } = {}) {
    const ctx = await ensureRunningLaunch(target, { autoStart: false, commandPrefix: 'dshx task sessions' })
    const [listValue, presets] = await Promise.all([
      invokeRpc(ctx, 'session', 'list', { _request: {} }),
      tryListAgentPresets(ctx),
    ])
    const rawItems = Array.isArray(listValue?.items) ? listValue.items : []
    let items = rawItems
      .filter((item) => isRecord(item) && typeof item.sessionId === 'string')
      .map((item) => ({
        sessionId: item.sessionId,
        running: item.running === true,
        agentAvailable: item.agentAvailable === true,
        blank: item.blank === true,
        ...(typeof item.updatedAt === 'number' ? { updatedAt: item.updatedAt } : {}),
        ...(typeof item.cwd === 'string' && item.cwd ? { cwd: item.cwd } : {}),
        ...(typeof item.origin === 'string' && item.origin ? { origin: item.origin } : {}),
        ...(typeof item.parentSessionId === 'string' && item.parentSessionId ? { parentSessionId: item.parentSessionId } : {}),
        ...(typeof item.projections?.values?.sessionTitle === 'string' && item.projections.values.sessionTitle
          ? { title: item.projections.values.sessionTitle }
          : {}),
        ...(typeof item.projections?.values?.agentPreset === 'string' && item.projections.values.agentPreset
          ? { agentPreset: item.projections.values.agentPreset }
          : {}),
      }))
    if (onlyLive) items = items.filter((item) => item.agentAvailable || item.running)
    const total = items.length
    if (limit > 0 && items.length > limit) items = items.slice(0, limit)
    return {
      launchId: ctx.launch.id,
      name: ctx.launch.name,
      ...(ctx.launch.sourceAppId ? { sourceAppId: ctx.launch.sourceAppId } : {}),
      profile: ctx.live.profile,
      version: ctx.live.version,
      port: ctx.endpoint.port,
      total,
      sessions: items,
      ...(presets ? { availablePresets: presets } : {}),
    }
  }

  async function waitOrReadTask(ctx, { sessionId, afterSeq = -1, waitMs = 0, maxMessages = DEFAULT_MAX_MESSAGES }) {
    const clampedWaitMs = Math.max(0, Math.min(MAX_WAIT_MS, Math.trunc(Number(waitMs) || 0)))
    const safeAfterSeq = Number.isSafeInteger(afterSeq) && afterSeq >= -1 ? afterSeq : -1
    const safeMaxMessages = Number.isSafeInteger(maxMessages) && maxMessages > 0 ? maxMessages : DEFAULT_MAX_MESSAGES

    if (clampedWaitMs > 0) {
      const waitValue = await invokeRpc(
        ctx,
        'session',
        'wait',
        {
          request: {
            sessionId,
            timeoutMs: clampedWaitMs,
            afterSeq: safeAfterSeq,
            maxMessages: safeMaxMessages,
          },
        },
        { rpcTimeoutMs: clampedWaitMs + 10_000 },
      )
      const state = isRecord(waitValue?.state) ? waitValue.state : {}
      const pendingInput = Array.isArray(state.pendingInput) ? state.pendingInput : []
      const cursor = Number.isSafeInteger(state.cursor) ? state.cursor : safeAfterSeq
      const records = Array.isArray(waitValue?.output?.records) ? waitValue.output.records : []
      const truncated = waitValue?.output?.truncated === true
      const extracted = extractAssistantMessages(records, { afterSeq: safeAfterSeq })

      let status = 'completed'
      let actionHint
      if (waitValue?.reason === 'input-required' || pendingInput.length > 0) {
        status = 'input_required'
        actionHint = buildPendingInputHint(ctx.launch, pendingInput)
      } else if (waitValue?.reason === 'timeout') {
        status = 'timeout'
        actionHint = `Session is still running; call \`dshx task get${remoteDeviceFlagSuffix()} --launch ${ctx.launch.id} --session ${sessionId} --after-seq ${safeAfterSeq} --wait-ms 25000\` to continue waiting.`
      } else if (state.running === true) {
        status = 'running'
      } else if (extracted.messages.length === 0) {
        // 空闲且无新助手输出时，补读一次末尾事件以区分 cancelled / error 与正常 completed
        try {
          const evPage = await invokeRpc(ctx, 'session', 'events', {
            request: {
              address: { kind: 'session', sessionId },
              throughSeq: cursor >= 0 ? cursor : undefined,
              maxMessages: 4,
            },
          })
          const detail = extractAssistantMessages(evPage?.records, { afterSeq: safeAfterSeq })
          const endKind = detail.lastTurnEnd?.reason?.kind
          if (endKind === 'cancelled') status = 'cancelled'
          else if (endKind === 'error') status = 'error'
        } catch { /* 不影响主结果 */ }
      }

      return {
        launchId: ctx.launch.id,
        name: ctx.launch.name,
        ...(ctx.launch.sourceAppId ? { sourceAppId: ctx.launch.sourceAppId } : {}),
        sessionId,
        status,
        running: state.running === true,
        active: state.active === true,
        pendingInput,
        cursor,
        assistantText: extracted.assistantText,
        messages: extracted.messages,
        truncated,
        ...(actionHint ? { actionHint } : {}),
      }
    }

    // 非阻塞模式：session/state + session/events
    const state = await invokeRpc(ctx, 'session', 'state', { request: { sessionId } })
    const pendingInput = Array.isArray(state?.pendingInput) ? state.pendingInput : []
    const cursor = Number.isSafeInteger(state?.cursor) ? state.cursor : safeAfterSeq
    const eventsPage = await invokeRpc(ctx, 'session', 'events', {
      request: {
        address: { kind: 'session', sessionId },
        ...(cursor >= 0 ? { throughSeq: cursor } : {}),
        maxMessages: safeMaxMessages,
      },
    })
    const extracted = extractAssistantMessages(eventsPage?.records, { afterSeq: safeAfterSeq })
    let status = 'completed'
    let actionHint
    if (pendingInput.length > 0) {
      status = 'input_required'
      actionHint = buildPendingInputHint(ctx.launch, pendingInput)
    } else if (state?.running === true) {
      status = 'running'
    } else {
      const endKind = extracted.lastTurnEnd?.reason?.kind
      if (endKind === 'cancelled') status = 'cancelled'
      else if (endKind === 'error') status = 'error'
    }

    return {
      launchId: ctx.launch.id,
      name: ctx.launch.name,
      ...(ctx.launch.sourceAppId ? { sourceAppId: ctx.launch.sourceAppId } : {}),
      sessionId,
      status,
      running: state?.running === true,
      active: state?.active === true,
      pendingInput,
      cursor,
      assistantText: extracted.assistantText,
      messages: extracted.messages,
      truncated: eventsPage?.hasMore === true,
      ...(actionHint ? { actionHint } : {}),
    }
  }

  async function sendTask({
    target = '',
    prompt,
    sessionId = '',
    cwd = '',
    preset = '',
    mode = 'queue',
    autoStart = false,
    wait = false,
    waitMs = MAX_WAIT_MS,
    maxMessages = DEFAULT_MAX_MESSAGES,
  } = {}) {
    const ctx = await ensureRunningLaunch(target, { autoStart, commandPrefix: 'dshx task send' })

    let resolvedSessionId = String(sessionId || '').trim()
    let createdSession = false
    let resolvedPreset
    if (!resolvedSessionId) {
      const createReq = {
        ...(cwd ? { cwd } : {}),
        ...(preset ? { agentPreset: preset } : {}),
      }
      const created = await invokeRpc(ctx, 'session', 'create', { request: createReq })
      if (!created?.sessionId || typeof created.sessionId !== 'string') {
        throw new CliError({
          code: 'DSH_API_UNSUPPORTED',
          message: 'DSH session/create did not return a valid sessionId.',
          exitCode: EXIT_CODES.OPERATION_FAILED,
        })
      }
      resolvedSessionId = created.sessionId
      createdSession = true
      if (typeof created.agentPreset === 'string' && created.agentPreset) resolvedPreset = created.agentPreset
    }

    let startCursor = -1
    try {
      const before = await invokeRpc(ctx, 'session', 'state', { request: { sessionId: resolvedSessionId } })
      if (Number.isSafeInteger(before?.cursor)) startCursor = before.cursor
    } catch {
      startCursor = -1
    }

    const requestId = `dshx-${randomUUID()}`
    await invokeRpc(ctx, 'session', 'prompt', {
      request: {
        requestId,
        sessionId: resolvedSessionId,
        mode: mode === 'steer' ? 'steer' : 'queue',
        content: [{ type: 'text', text: prompt }],
      },
    })

    const base = {
      launchId: ctx.launch.id,
      name: ctx.launch.name,
      ...(ctx.launch.sourceAppId ? { sourceAppId: ctx.launch.sourceAppId } : {}),
      profile: ctx.live.profile,
      version: ctx.live.version,
      port: ctx.endpoint.port,
      sessionId: resolvedSessionId,
      createdSession,
      ...(resolvedPreset ? { agentPreset: resolvedPreset } : {}),
      requestId,
      startCursor,
      autoStartedInstance: ctx.autoStartedInstance,
    }

    if (!wait) {
      return {
        ...base,
        status: 'running',
        nextCommand: `dshx task get${remoteDeviceFlagSuffix()} --launch ${ctx.launch.id} --session ${resolvedSessionId} --after-seq ${startCursor} --wait-ms ${MAX_WAIT_MS}`,
      }
    }

    const waited = await waitOrReadTask(ctx, {
      sessionId: resolvedSessionId,
      afterSeq: startCursor,
      waitMs: waitMs > 0 ? waitMs : MAX_WAIT_MS,
      maxMessages,
    })
    return {
      ...base,
      status: waited.status,
      running: waited.running,
      active: waited.active,
      pendingInput: waited.pendingInput,
      cursor: waited.cursor,
      assistantText: waited.assistantText,
      messages: waited.messages,
      truncated: waited.truncated,
      ...(waited.actionHint ? { actionHint: waited.actionHint } : {}),
    }
  }

  async function getTask({
    target = '',
    sessionId,
    afterSeq = -1,
    waitMs = 0,
    maxMessages = DEFAULT_MAX_MESSAGES,
  } = {}) {
    const ctx = await ensureRunningLaunch(target, { autoStart: false, commandPrefix: 'dshx task get' })
    return await waitOrReadTask(ctx, { sessionId, afterSeq, waitMs, maxMessages })
  }

  async function cancelTask({ target = '', sessionId } = {}) {
    const ctx = await ensureRunningLaunch(target, { autoStart: false, commandPrefix: 'dshx task cancel' })
    const res = await invokeRpc(ctx, 'session', 'cancel', { request: { sessionId } })
    return {
      launchId: ctx.launch.id,
      name: ctx.launch.name,
      ...(ctx.launch.sourceAppId ? { sourceAppId: ctx.launch.sourceAppId } : {}),
      sessionId,
      cancelled: res?.accepted === true,
    }
  }

  async function getSessionEvents({
    target = '',
    sessionId,
    beforeSeq = undefined,
    throughSeq = undefined,
    maxMessages = DEFAULT_MAX_MESSAGES,
  } = {}) {
    const ctx = await ensureRunningLaunch(target, { autoStart: false, commandPrefix: 'dshx task events' })
    const req = {
      address: { kind: 'session', sessionId },
      ...(beforeSeq !== undefined ? { beforeSeq } : {}),
      ...(throughSeq !== undefined ? { throughSeq } : {}),
      ...(maxMessages !== undefined ? { maxMessages } : {}),
    }
    const page = await invokeRpc(ctx, 'session', 'events', { request: req })
    const records = Array.isArray(page?.records) ? page.records : []
    return {
      launchId: ctx.launch.id,
      name: ctx.launch.name,
      ...(ctx.launch.sourceAppId ? { sourceAppId: ctx.launch.sourceAppId } : {}),
      sessionId,
      cursor: Number.isSafeInteger(page?.cursor) ? page.cursor : -1,
      hasMore: page?.hasMore === true,
      count: records.length,
      records,
    }
  }

  return {
    listSessions,
    sendTask,
    getTask,
    cancelTask,
    getSessionEvents,
  }
}
