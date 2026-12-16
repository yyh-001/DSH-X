/**
 * DeepSeek 账号登录时替官方主进程做的那一步「打开授权页」。
 *
 * dsh 页面里有 `dshDesktop`，官方账号 UI 因此按桌面端分支走：只发起
 * `startSignIn(..., 'desktop')`，等原生壳看到 `waiting-browser` 后把 authorizeUrl
 * 交给系统浏览器。官方壳有 desktop-host 的主进程账号流；DSH-X 没跑那套 host，
 * 所以这里用实例自己的 loopback token 换 dsh cookie，轮询 account/getState，
 * 发现等待浏览器授权时调用外壳的「外部打开」。
 *
 * 只轮询真的在跑的实例；停掉、替换或退出后 state 会自动退场，不会在旧端口上
 * 一直重试。没有外壳（纯浏览器模式）时根本不启动。
 */
import { randomUUID } from 'node:crypto'

export const ACCOUNT_LOGIN_POLL_MS = 2000
const RPC_TIMEOUT_MS = 5000

/**
 * 从 dsh 打印的就绪地址里取出 origin 和一次性 token。
 * @param {unknown} value 形如 http://127.0.0.1:1234/?token=xxx 的地址。
 * @returns {{ origin: string, token: string } | null}
 */
export function parseInstanceLaunchUrl(value) {
  if (typeof value !== 'string') return null
  let url
  try { url = new URL(value) } catch { return null }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  const token = url.searchParams.get('token')
  if (!token) return null
  return { origin: url.origin, token }
}

/**
 * 只允许把 https 或无凭据的 loopback http 地址交给系统浏览器。
 * 授权地址来自本机 dsh 状态，仍然按不可信输入校验。
 * @param {unknown} value
 * @returns {string | null}
 */
export function loginDestination(value) {
  if (typeof value !== 'string' || !value) return null
  let url
  try { url = new URL(value) } catch { return null }
  if (url.username || url.password) return null
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) return null
  return url.href
}

function readSetCookie(response) {
  const headers = response?.headers
  if (!headers) return ''
  const list = typeof headers.getSetCookie === 'function'
    ? headers.getSetCookie()
    : (headers.get?.('set-cookie') ? [headers.get('set-cookie')] : [])
  return (Array.isArray(list) ? list : [])
    .map((item) => String(item).split(';', 1)[0].trim())
    .filter(Boolean)
    .join('; ')
}

/** 用启动地址里的 token 换 dsh 的会话 cookie（和页面首次打开走同一条路）。 */
async function exchangeCookie(origin, token, fetchImpl) {
  const response = await fetchImpl(`${origin}/?token=${encodeURIComponent(token)}`, {
    redirect: 'manual',
    signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
  })
  const cookie = readSetCookie(response)
  if (!cookie) throw new Error('dsh 没有返回会话凭据')
  return cookie
}

/** 调 dsh 的 Typert Remote，只返回 result.value；HTTP 状态码挂在 error.status 上供调用方判断。 */
async function rpc(fetchImpl, origin, cookie, namespace, method, args = {}) {
  const rpcId = randomUUID()
  const methodName = `${namespace}/${method}`
  const response = await fetchImpl(`${origin}/api/${methodName}`, {
    method: 'POST',
    redirect: 'error',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ type: 'client-request', rpcId, method: methodName, payload: { args } }),
    signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
  })
  if (!response.ok) {
    const error = new Error(`dsh RPC ${methodName} HTTP ${response.status}`)
    error.status = response.status
    throw error
  }
  const envelope = await response.json()
  if (!envelope || envelope.type !== 'server-response' || envelope.rpcId !== rpcId || envelope.result?.ok !== true) {
    throw new Error(`dsh RPC ${methodName} 返回不合法`)
  }
  return envelope.result.value
}

/**
 * @param {object} options
 * @param {typeof fetch} [options.fetchImpl]
 * @param {(url: string) => unknown} [options.openExternal] 外壳的外部打开实现。
 * @param {(proc: object) => boolean} [options.isActive] 实例是否还在跑；不在了就自动停表。
 * @param {(line: string) => void} [options.log]
 * @param {number} [options.pollMs]
 * @param {typeof setTimeout} [options.setTimeoutImpl]
 * @param {typeof clearTimeout} [options.clearTimeoutImpl]
 */
export function createAccountLoginWatcher({
  fetchImpl = fetch,
  openExternal = () => {},
  isActive = () => true,
  log = () => {},
  pollMs = ACCOUNT_LOGIN_POLL_MS,
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
} = {}) {
  const states = new Map()
  let disposed = false

  function stop(proc) {
    const state = states.get(proc)
    if (!state) return
    state.stopped = true
    clearTimeoutImpl(state.timer)
    states.delete(proc)
  }

  function stopAll() {
    disposed = true
    for (const proc of [...states.keys()]) stop(proc)
  }

  async function handleView(state, view) {
    const attempt = view && typeof view === 'object' ? view.attempt : null
    if (attempt?.phase !== 'waiting-browser' || typeof attempt.authorizeUrl !== 'string') return
    if (state.openedAttempt === attempt.id) return
    const destination = loginDestination(attempt.authorizeUrl)
    if (!destination) return
    try {
      await openExternal(destination)
      state.openedAttempt = attempt.id
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (state.lastError !== message) log(`DeepSeek 账号授权页打开失败：${message}`)
      state.lastError = message
    }
  }

  function watch(proc) {
    if (disposed || !proc || states.has(proc) || !isActive(proc)) return
    const target = parseInstanceLaunchUrl(proc.url)
    if (!target) return
    const state = {
      proc,
      stopped: false,
      timer: null,
      cookie: '',
      openedAttempt: null,
      lastError: '',
    }
    states.set(proc, state)
    const finish = () => {
      if (state.stopped || disposed || !isActive(proc)) {
        stop(proc)
        return false
      }
      return true
    }
    const schedule = () => {
      if (state.stopped || disposed) return
      state.timer = setTimeoutImpl(() => { void tick(state) }, pollMs)
      state.timer?.unref?.()
    }
    async function tick(state) {
      if (!finish()) return
      try {
        if (!state.cookie) state.cookie = await exchangeCookie(target.origin, target.token, fetchImpl)
        let view
        try {
          view = await rpc(fetchImpl, target.origin, state.cookie, 'account', 'getState')
        } catch (error) {
          // 会话过期/实例重启后 cookie 会失效：清掉，下一轮重新换。
          if (error?.status === 401 || error?.status === 403) state.cookie = ''
          throw error
        }
        await handleView(state, view)
        state.lastError = ''
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (state.lastError !== message) log(`DeepSeek 账号登录监听失败：${message}`)
        state.lastError = message
      } finally {
        schedule()
      }
    }
    void tick(state)
  }

  return { watch, stop, stopAll }
}
