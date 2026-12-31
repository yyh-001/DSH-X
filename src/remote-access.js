import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { hostname as osHostname } from 'node:os'
import { join } from 'node:path'
import { writeFileAtomicSync, writeJsonAtomicSync } from './fs-utils.js'
import {
  DeviceAuthStore,
  IpRateLimiter,
  PairingManager,
  SessionHandoffStore,
  WsTicketStore,
  buildClearDeviceCookie,
  buildDeviceCookie,
  cookieWriteCsrfOk,
  extractClientIP,
  extractDeviceToken,
  isLoopbackAddress,
} from './device-auth.js'
import { listLanAddresses, pickLanAddress } from './lan-proxy.js'
import {
  DESKTOP_APP_ROOT_PATH,
  HEALTH_PATH,
  MOBILE_ROOT_PATH,
  PAIR_COMPLETE_PATH,
  SESSION_HANDOFF_REDEEM_PATH,
  startRemoteGateway,
} from './remote-gateway.js'
import { createSecretStore, isSecretEnvelope } from './secret-store.js'
import {
  LAN_DISCOVERY_MAGIC,
  LAN_DISCOVERY_PORT,
  createLanDiscoveryResponder,
} from './services/lan-discovery.js'
import { createRemoteStaticHandlers } from './services/remote-access-static.js'
import {
  DESKTOP_APP_PREFIX,
  LAUNCH_ID_RE,
  buildPairingUrl,
  encodePairingPayload,
  normalizeOrigin,
  readJsonBody,
  redactUrlSecretsInText,
  renderSafeQrSvg,
  rewriteDesktopAppCss,
  rewriteDesktopAppHtml,
  rewriteDesktopAppJs,
  sanitizeAppearance,
  sanitizePublicInstance,
  sanitizePublicLaunch,
  sanitizePublicMcpProbeResult,
  sanitizePublicMcpServer,
  sanitizePublicPlugin,
  sanitizePublicSkill,
  sanitizePublicSync,
  sanitizeSyncSummary,
  sanitizeVersionItem,
  sanitizeVisual,
  sendJson,
  stripLaunchTokenFields,
} from './services/remote-access-sanitize.js'
import { safeRemoteAccess } from './settings.js'
import {
  CloudflareTunnelManager,
  getStableMachineId,
  probeCloudflareEdge,
} from './tunnel-cloudflare.js'

export {
  DESKTOP_APP_PREFIX,
  LAN_DISCOVERY_MAGIC,
  LAN_DISCOVERY_PORT,
  buildPairingUrl,
  encodePairingPayload,
  rewriteDesktopAppCss,
  rewriteDesktopAppHtml,
  rewriteDesktopAppJs,
}

/**
 * 移动与远程访问总控模块（Issue #124）：
 * 将设备级鉴权（device-auth）、离线二维码（qrcode）、统一反代网关（remote-gateway）与
 * Cloudflare Tunnel 托管（tunnel-cloudflare）粘合成一套自包含生命周期控制器，供 server.js 挂载。
 *
 * 为什么采用「127.0.0.1 主监听 + 可选局域网 IPv4 伴随监听」双监听器而不是直接绑 0.0.0.0：
 * - 和 lan-proxy.js 一脉相承：cloudflared 永远连本地 127.0.0.1:<port>，即使切换 Wi-Fi 或局域网
 *   端口被占用，公网隧道与本机访问都纹丝不动；
 * - 两个监听器共享同一份鉴权存储、控制面路由和吊销钩子，踢掉一台设备会同时掐断局域网与公网 WS。
 */

const TUNNEL_TOKEN_FILE = 'cf-tunnel-token.json'
const REMOTE_SECRET_KEY_FILE = 'remote-access-key'
const GATEWAY_PORT_FILE = 'remote-gateway-port'
const WS_TICKET_TTL_MS = 30_000
const HANDOFF_TICKET_TTL_MS = 30_000
const DEFAULT_LOGS_LIMIT = 150
const MAX_LOGS_LIMIT = 500
const STATIC_COMPRESS_CACHE_MAX = 64
const STATIC_COMPRESS_MAX_CACHE_BYTES = 2 * 1024 * 1024
const MAX_MOBILE_SSE_CLIENTS = 32
const MOBILE_SSE_HEARTBEAT_MS = 25_000
const STATE_NOTIFY_DEBOUNCE_MS = 200
const MAX_NOTICE_WAIT_SECONDS = 25
const MAX_NOTICE_WAITERS = 64

/** 原子写入敏感文件（0600 权限，复用 fs-utils 的跨平台重试逻辑）。 */
function writeJsonSecretAtomic(filePath, data) {
  writeJsonAtomicSync(filePath, data, { mode: 0o600 })
}

/**
 * 创建移动与远程访问控制器。
 *
 * @param {object} options
 * @param {string} options.appDir 持久化目录（通常是 APP_DIR），存放设备凭证、盐值、机器 ID、加密隧道 token
 * @param {string} options.publicDir 静态资源目录（包含 `mobile/` 与 `icon.png`）
 * @param {() => object} options.getSettings 读取当前设置（返回包含 `remoteAccess` 的完整设置对象或直接返回 `remoteAccess`）
 * @param {(nextRemoteAccess: object) => (void | Promise<void>)} options.updateSettings 持久化更新后的 `remoteAccess` 配置
 * @param {() => { hostId?: string, hostName?: string, version?: string }} [options.getHostInfo]
 * @param {() => (Array<object> | Promise<Array<object>>)} [options.getInstances]
 * @param {() => (Array<object> | Promise<Array<object>>)} [options.getLaunches]
 * @param {(params: { launchId?: string, version?: string, profile?: string }) => Promise<object>} [options.startLaunch]
 * @param {(params: { key?: string, version?: string, profile?: string }) => Promise<void>} [options.stopInstance]
 * @param {(params: { key?: string, limit: number }) => (Array<string> | Promise<Array<string>>)} [options.getLogs]
 * @param {() => (string | string[])} [options.getMirrorPrefix]
 * @param {(message: string) => void} [options.onLog]
 * @param {() => void} [options.onChange]
 * @param {() => string} [options.pickLanAddressFn]
 * @param {() => Array<{ address: string, name: string, recommended: boolean }>} [options.listLanAddressesFn]
 * @param {(opts?: object) => Promise<object>} [options.probeEdgeFn]
 * @param {object} [options.tunnelOptions] 透传给 CloudflareTunnelManager（测试注入用）
 * @param {number | false} [options.discoveryPort] 局域网 UDP 发现端口（默认 41982；传 0 使用系统空闲端口；传 false 或负数禁用）
 * @param {() => number} [options.now]
 * @param {object} [options.federation] 多端互通控制器（src/services/federation.js）：网关的 `/_dshx/fed/*`
 *   与 UDP 发现的同用户应答都回调给它，本模块不关心密钥与签名细节
 */
export function createRemoteAccessController({
  appDir,
  publicDir,
  getSettings,
  updateSettings,
  getHostInfo = () => ({}),
  getInstances = () => [],
  getLaunches = () => [],
  startLaunch = async () => { throw new Error('当前环境未提供实例启动能力') },
  stopInstance = async () => { throw new Error('当前环境未提供实例停止能力') },
  restartInstance = async () => { throw new Error('当前环境未提供实例重启能力') },
  saveLaunch = async () => { throw new Error('当前环境未提供启动项保存能力') },
  removeLaunch = async () => { throw new Error('当前环境未提供启动项删除能力') },
  getVersions = async () => ({ installed: [], current: '', latest: '', channel: 'stable', profiles: [], activeProfile: '' }),
  installVersion = async () => { throw new Error('当前环境未提供版本安装能力') },
  uninstallVersion = async () => { throw new Error('当前环境未提供版本卸载能力') },
  getPlugins = async () => ({ profile: '', profiles: [], plugins: [] }),
  togglePlugin = async () => { throw new Error('当前环境未提供插件开关能力') },
  updatePlugin = async () => { throw new Error('当前环境未提供插件更新能力') },
  getMcp = async () => ({ profile: '', profiles: [], servers: [] }),
  toggleMcp = async () => { throw new Error('当前环境未提供 MCP 开关能力') },
  probeMcp = async () => { throw new Error('当前环境未提供 MCP 探测能力') },
  getSkills = async () => ({ profile: '', profiles: [], localSkills: false, skills: [] }),
  toggleSkill = async () => { throw new Error('当前环境未提供技能开关能力') },
  setLocalSkills = async () => { throw new Error('当前环境未提供本地技能开关能力') },
  getSync = async () => ({ store: 's3', configured: false, missing: [], remoteUrl: '', running: false, state: null, scopes: [], policy: 'skip' }),
  runSync = async () => { throw new Error('当前环境未提供云同步能力') },
  stopSync = async () => ({ stopped: false, store: 's3', configured: false, missing: [], remoteUrl: '', running: false, state: null, scopes: [], policy: 'skip' }),
  getLogs = () => [],
  getMirrorPrefix = () => [],
  getManagerTarget = null,
  onLog = () => {},
  onChange = () => {},
  pickLanAddressFn = pickLanAddress,
  listLanAddressesFn = listLanAddresses,
  probeEdgeFn = probeCloudflareEdge,
  tunnelOptions = {},
  discoveryPort = LAN_DISCOVERY_PORT,
  now = () => Date.now(),
  federation = null,
} = {}) {
  if (!appDir) throw new Error('createRemoteAccessController 需要 appDir')
  if (!publicDir) throw new Error('createRemoteAccessController 需要 publicDir')
  if (typeof getSettings !== 'function') throw new Error('createRemoteAccessController 需要 getSettings')
  if (typeof updateSettings !== 'function') throw new Error('createRemoteAccessController 需要 updateSettings')

  mkdirSync(appDir, { recursive: true })

  // 隧道 token 使用纯 Node AES-256-GCM 独立加密存放在 <appDir>/cf-tunnel-token.json（0600），
  // 不进 settings.json，也避免 Windows 上频繁起 PowerShell DPAPI 子进程卡住事件循环。
  const tokenFile = join(appDir, TUNNEL_TOKEN_FILE)
  const tokenSecretStore = createSecretStore({
    keyFile: join(appDir, REMOTE_SECRET_KEY_FILE),
    forceFileKey: true,
  })

  function loadTunnelToken() {
    if (!existsSync(tokenFile)) return ''
    try {
      const parsed = JSON.parse(readFileSync(tokenFile, 'utf8'))
      const envVal = typeof parsed?.envelope === 'string' ? parsed.envelope : ''
      if (!isSecretEnvelope(envVal)) return ''
      return tokenSecretStore.reveal(envVal).trim()
    } catch {
      return ''
    }
  }

  function hasTunnelToken() {
    return Boolean(loadTunnelToken())
  }

  function saveTunnelToken(rawToken) {
    const clean = String(rawToken ?? '').trim()
    if (!clean) return
    const envelope = tokenSecretStore.protect(clean)
    writeJsonSecretAtomic(tokenFile, {
      version: 1,
      envelope,
      updatedAt: now(),
    })
  }

  function clearTunnelToken() {
    try { rmSync(tokenFile, { force: true }) } catch { /* 忽略 */ }
  }

  const gatewayPortFile = join(appDir, GATEWAY_PORT_FILE)

  function loadRememberedGatewayPort() {
    if (!existsSync(gatewayPortFile)) return 0
    try {
      const raw = readFileSync(gatewayPortFile, 'utf8').trim()
      if (!/^\d+$/.test(raw)) return 0
      const port = Number.parseInt(raw, 10)
      return Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : 0
    } catch {
      return 0
    }
  }

  function saveRememberedGatewayPort(port) {
    if (!Number.isInteger(port) || port < 1024 || port > 65535) return
    try {
      writeFileAtomicSync(gatewayPortFile, `${port}\n`, { encoding: 'utf8' })
    } catch {
      /* 记忆端口写入失败不影响网关正常提供服务 */
    }
  }

  const stableHostId = getStableMachineId(appDir).slice(0, 16)
  const pairingManager = new PairingManager({ now })
  const wsTickets = new WsTicketStore({ ttlMs: WS_TICKET_TTL_MS, now })
  const handoffTickets = new SessionHandoffStore({ ttlMs: HANDOFF_TICKET_TTL_MS, now })
  const pairRateLimiter = new IpRateLimiter({ windowMs: 60_000, maxRequests: 20, now })

  const discoveryEnabled = discoveryPort !== false
    && Number.isInteger(discoveryPort)
    && discoveryPort >= 0
    && discoveryPort <= 65535

  let loopbackGateway = null
  let lanGateway = null
  let gatewayState = {
    running: false,
    port: 0,
    lanHost: '',
    localUrl: '',
    lanUrl: '',
    error: '',
  }
  const lanDiscovery = createLanDiscoveryResponder({
    port: discoveryPort,
    enabled: discoveryEnabled,
    getGatewayState: () => gatewayState,
    resolveHostMeta: () => resolveHostMeta(),
    federation,
    onLog,
    now,
  })
  let lastEdgeProbe = null
  let pairingCache = null
  let opQueue = Promise.resolve()
  /** 移动壳静态资源压缩缓存：`${absPath}\0${mtimeMs}\0${size}\0${encoding}` -> Buffer，LRU 最多 64 项。 */
  const staticCompressCache = new Map()

  function getCachedStaticCompressed(cacheKey) {
    const hit = staticCompressCache.get(cacheKey)
    if (hit !== undefined) {
      staticCompressCache.delete(cacheKey)
      staticCompressCache.set(cacheKey, hit)
    }
    return hit
  }

  function setCachedStaticCompressed(cacheKey, buf) {
    if (staticCompressCache.has(cacheKey)) {
      staticCompressCache.delete(cacheKey)
    } else if (staticCompressCache.size >= STATIC_COMPRESS_CACHE_MAX) {
      const oldestKey = staticCompressCache.keys().next().value
      if (oldestKey !== undefined) staticCompressCache.delete(oldestKey)
    }
    staticCompressCache.set(cacheKey, buf)
  }

  const MAX_NOTICES = 100
  const LIVE_APPROVAL_TTL_MS = 10 * 60 * 1000
  const LIVE_DONE_TTL_MS = 60 * 1000
  const LIVE_ERROR_TTL_MS = 90 * 1000
  const LIVE_RUNNING_NOTICE_TTL_MS = 15 * 60 * 1000
  const noticeBootId = randomBytes(6).toString('hex')
  let noticeSeq = 0
  const noticeQueue = []
  let lastLiveNotice = null
  let cachedLiveInstances = []
  let lastBroadcastLiveSig = ''
  /** 已认证移动端实时 SSE 连接池：`{ res, deviceId, timer }`，上限 32 条防资源耗尽。 */
  const mobileSseClients = new Set()
  /** 通知长轮询等待者集合：`{ req, res, deviceId, since, limit, timer, settled }`。 */
  const noticeWaiters = new Set()
  let stateNotifyTimer = null

  function clearStateNotifyTimer() {
    if (stateNotifyTimer) {
      clearTimeout(stateNotifyTimer)
      stateNotifyTimer = null
    }
  }

  function removeSseClient(client) {
    if (!client) return
    if (client.timer) {
      clearInterval(client.timer)
      client.timer = null
    }
    mobileSseClients.delete(client)
  }

  function closeSseClient(client, { destroy = false } = {}) {
    if (!client) return
    removeSseClient(client)
    const { res } = client
    if (!res) return
    try {
      if (destroy) {
        if (!res.writableEnded && !res.destroyed) res.end()
        if (!res.destroyed) res.destroy()
      } else if (!res.writableEnded && !res.destroyed) {
        res.end()
      }
    } catch { /* 忽略已关闭连接 */ }
  }

  function closeDeviceSseClients(deviceId) {
    if (!deviceId || mobileSseClients.size === 0) return
    for (const client of [...mobileSseClients]) {
      if (client.deviceId === deviceId) {
        closeSseClient(client, { destroy: true })
      }
    }
  }

  function closeAllSseClients() {
    if (mobileSseClients.size === 0) return
    for (const client of [...mobileSseClients]) {
      closeSseClient(client, { destroy: true })
    }
  }

  function broadcastSse(eventName, payload) {
    if (mobileSseClients.size === 0) return
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`
    for (const client of [...mobileSseClients]) {
      const { res } = client
      if (!res || res.destroyed || res.writableEnded) {
        removeSseClient(client)
        continue
      }
      try {
        res.write(frame)
      } catch {
        closeSseClient(client, { destroy: true })
      }
    }
  }

  function readInstancesForLiveSync() {
    try {
      const raw = getInstances()
      if (Array.isArray(raw)) {
        cachedLiveInstances = raw
        return raw
      }
      if (raw && typeof raw.then === 'function') {
        raw.then((resolved) => {
          if (Array.isArray(resolved)) cachedLiveInstances = resolved
        }).catch(() => {})
      }
    } catch {
      // 忽略实例列表读取异常，沿用缓存
    }
    return cachedLiveInstances
  }

  /**
   * 汇总当前宿主机实时任务/实例态，供移动端 Android 16 实况胶囊通知（Live Updates）与
   * 远程顶栏状态同步消费；直接随 `/_dshx/api/notices` 长轮询下发，零额外心跳开销。
   */
  function buildLiveActivityState(instancesOverride = null) {
    const currentNow = now()
    const list = Array.isArray(instancesOverride) ? instancesOverride : readInstancesForLiveSync()
    const activeInstances = list.filter((inst) => inst && (inst.status === 'running' || inst.status === 'starting'))
    const runningInstances = activeInstances.filter((inst) => inst.status === 'running')
    const startingInstances = activeInstances.filter((inst) => inst.status === 'starting')
    const runningCount = runningInstances.length

    // 1. 优先展示尚未过期的事件通知（审批最高优，完成/报错短时展示后自动收起）
    if (lastLiveNotice) {
      const age = Math.max(0, currentNow - (Number(lastLiveNotice.time) || 0))
      const ttl = lastLiveNotice.kind === 'approval'
        ? LIVE_APPROVAL_TTL_MS
        : lastLiveNotice.kind === 'error'
          ? LIVE_ERROR_TTL_MS
          : lastLiveNotice.kind === 'running'
            ? LIVE_RUNNING_NOTICE_TTL_MS
            : LIVE_DONE_TTL_MS
      if (age <= ttl) {
        const status = lastLiveNotice.kind === 'approval'
          ? 'approval'
          : lastLiveNotice.kind === 'error'
            ? 'error'
            : lastLiveNotice.kind === 'running'
              ? 'running'
              : 'done'
        const shortText = status === 'approval'
          ? '待确认'
          : status === 'error'
            ? '出错'
            : status === 'running'
              ? '执行中'
              : '已完成'
        const progress = status === 'approval' ? 85 : status === 'running' ? 55 : 100
        return {
          status,
          title: lastLiveNotice.title || 'DSH-X',
          body: lastLiveNotice.body || lastLiveNotice.instanceName || getHostInfo()?.hostName || 'DSH-X',
          shortText,
          progress,
          startedAt: Number(lastLiveNotice.time) || currentNow,
          updatedAt: Number(lastLiveNotice.time) || currentNow,
          instanceKey: lastLiveNotice.instanceKey || '',
          instanceName: lastLiveNotice.instanceName || '',
          runningCount,
          seq: Number(lastLiveNotice.seq) || noticeSeq,
        }
      }
      lastLiveNotice = null
    }

    // 2. 无近期事件时，以正在启动或运行中的 DSH 实例驱动实况胶囊计时
    const primary = runningInstances[0] || startingInstances[0]
    if (primary) {
      const hostName = String(getHostInfo()?.hostName || 'DSH-X')
      const primaryName = String(primary.name || primary.title || primary.profile || primary.version || 'DSH')
      const isStartingOnly = runningCount === 0 && startingInstances.length > 0
      const startedAt = Number(primary.startedAt) || currentNow
      return {
        status: 'running',
        title: isStartingOnly
          ? `${primaryName} 正在启动`
          : runningCount > 1
            ? `${runningCount} 个实例运行中`
            : `${primaryName} 运行中`,
        body: runningCount > 1 ? `${primaryName} 等 · ${hostName}` : hostName,
        shortText: isStartingOnly ? '启动中' : (runningCount > 1 ? `${runningCount}运行中` : '运行中'),
        progress: isStartingOnly ? 30 : 65,
        startedAt,
        updatedAt: currentNow,
        instanceKey: String(primary.key || ''),
        instanceName: primaryName,
        runningCount,
        seq: noticeSeq,
      }
    }

    return {
      status: 'idle',
      title: '',
      body: '',
      shortText: '',
      progress: 0,
      startedAt: 0,
      updatedAt: currentNow,
      instanceKey: '',
      instanceName: '',
      runningCount: 0,
      seq: noticeSeq,
    }
  }

  function liveSignatureOf(live) {
    if (!live) return 'idle'
    return `${live.status}|${live.shortText}|${live.runningCount}|${live.instanceKey}|${live.title}|${live.seq}`
  }

  function notifyStateChanged() {
    if (mobileSseClients.size === 0 && noticeWaiters.size === 0) return
    if (stateNotifyTimer) return
    stateNotifyTimer = setTimeout(() => {
      stateNotifyTimer = null
      const live = buildLiveActivityState()
      const sig = liveSignatureOf(live)
      if (mobileSseClients.size > 0) {
        broadcastSse('state', { ts: now(), seq: noticeSeq, live })
      }
      // 实例启停导致实况胶囊状态切换时，主动唤醒后台长轮询立即刷新系统实况通知
      if (sig !== lastBroadcastLiveSig) {
        lastBroadcastLiveSig = sig
        if (noticeWaiters.size > 0) {
          wakeNoticeWaiters()
        }
      }
    }, STATE_NOTIFY_DEBOUNCE_MS)
    stateNotifyTimer.unref?.()
  }

  function settleNoticeWaiter(waiter, { unauthorized = false, includeNew = false, closeConn = false } = {}) {
    if (!waiter || waiter.settled) return
    waiter.settled = true
    if (waiter.timer) {
      clearTimeout(waiter.timer)
      waiter.timer = null
    }
    noticeWaiters.delete(waiter)
    const { req, res, since, limit } = waiter
    if (!res || res.headersSent || res.writableEnded || res.destroyed) return
    try {
      if (unauthorized) {
        sendJson(res, 401, { ok: false, error: 'unauthorized' }, { connection: 'close' }, req)
        return
      }
      const notices = includeNew
        ? noticeQueue.filter((item) => item.seq > since).slice(-limit)
        : []
      const live = buildLiveActivityState()
      lastBroadcastLiveSig = liveSignatureOf(live)
      sendJson(
        res,
        200,
        {
          ok: true,
          boot: noticeBootId,
          seq: noticeSeq,
          reset: false,
          notices,
          live,
        },
        closeConn ? { connection: 'close' } : {},
        req,
      )
    } catch { /* 忽略已关闭连接 */ }
  }

  function wakeNoticeWaiters() {
    if (noticeWaiters.size === 0) return
    for (const waiter of [...noticeWaiters]) {
      settleNoticeWaiter(waiter, { includeNew: true })
    }
  }

  function abortDeviceNoticeWaiters(deviceId, { unauthorized = true } = {}) {
    if (!deviceId || noticeWaiters.size === 0) return
    for (const waiter of [...noticeWaiters]) {
      if (waiter.deviceId === deviceId) {
        settleNoticeWaiter(waiter, { unauthorized, closeConn: true })
      }
    }
  }

  function closeAllNoticeWaiters({ unauthorized = false } = {}) {
    if (noticeWaiters.size === 0) return
    for (const waiter of [...noticeWaiters]) {
      settleNoticeWaiter(waiter, { unauthorized, closeConn: true })
    }
  }

  function classifyNoticeKind(title, explicitKind) {
    if (explicitKind === 'approval' || explicitKind === 'error' || explicitKind === 'done' || explicitKind === 'running') {
      return explicitKind
    }
    const text = String(title || '')
    if (/确认|审批|approv|confirm/i.test(text)) return 'approval'
    if (/失败|阻断|错误|fail|error|block/i.test(text)) return 'error'
    return 'done'
  }

  function pushNotice({ title = '', body = '', url = '', silent = false, instanceKey = '', instanceName = '', kind = '' } = {}) {
    const cleanTitle = String(title ?? '').replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 120)
    const cleanBody = String(body ?? '').replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+/g, '').trim().slice(0, 400)
    if (!cleanTitle && !cleanBody) return null
    const entry = {
      seq: ++noticeSeq,
      kind: classifyNoticeKind(cleanTitle, kind),
      title: cleanTitle || 'DSH-X',
      body: cleanBody,
      instanceKey: String(instanceKey || ''),
      instanceName: String(instanceName || ''),
      silent: Boolean(silent),
      url: String(url || ''),
      time: now(),
    }
    noticeQueue.push(entry)
    while (noticeQueue.length > MAX_NOTICES) {
      noticeQueue.shift()
    }
    lastLiveNotice = { ...entry }
    const live = buildLiveActivityState()
    lastBroadcastLiveSig = liveSignatureOf(live)
    broadcastSse('notice', {
      boot: noticeBootId,
      seq: entry.seq,
      notice: { ...entry },
      live,
    })
    wakeNoticeWaiters()
    return { ...entry }
  }

  function activeGateways() {
    const list = []
    if (loopbackGateway) list.push(loopbackGateway)
    if (lanGateway) list.push(lanGateway)
    return list
  }

  const deviceStore = new DeviceAuthStore(appDir, {
    pairingManager,
    now,
    onDeviceRemoved: (deviceId) => {
      wsTickets.revokeDevice(deviceId)
      handoffTickets.revokeDevice(deviceId)
      closeDeviceSseClients(deviceId)
      abortDeviceNoticeWaiters(deviceId, { unauthorized: true })
      for (const gw of activeGateways()) gw.disconnectDevice(deviceId)
    },
    onClearAll: () => {
      wsTickets.clearAll()
      handoffTickets.clearAll()
      clearStateNotifyTimer()
      closeAllSseClients()
      closeAllNoticeWaiters({ unauthorized: true })
      for (const gw of activeGateways()) gw.disconnectAll()
    },
  })

  const tunnelManager = new CloudflareTunnelManager({
    appDir,
    onStatus: () => emitChange(),
    onLog: (entry) => onLog(`[隧道] ${entry.text}`),
    ...tunnelOptions,
  })

  function emitChange() {
    try { onChange() } catch { /* 外部通知异常不影响控制器状态 */ }
  }

  function readConfig() {
    const raw = getSettings()
    const section = raw && typeof raw === 'object' && 'remoteAccess' in raw ? raw.remoteAccess : raw
    return safeRemoteAccess(section)
  }

  function resolveHostMeta() {
    const info = getHostInfo() || {}
    const appearance = sanitizeAppearance(info.appearance)
    const visual = sanitizeVisual(info.visual)
    return {
      hostId: String(info.hostId || stableHostId),
      hostName: String(info.hostName || osHostname() || 'DSH-X'),
      version: String(info.version || ''),
      ...(appearance ? { appearance } : {}),
      ...(visual ? { visual } : {}),
    }
  }

  function resolveEndpoints() {
    const config = readConfig()
    const tunnelStatus = tunnelManager.getStatus()
    const tunnelUrl = normalizeOrigin(tunnelStatus.publicUrl || config.tunnel.publicUrl || '')
    const lanUrl = normalizeOrigin(gatewayState.lanUrl || '')
    const customUrl = normalizeOrigin(config.customPublicUrl || '')
    return {
      lan: lanUrl,
      tunnel: tunnelUrl,
      custom: customUrl,
    }
  }

  function buildHostSummary() {
    const meta = resolveHostMeta()
    return {
      hostId: meta.hostId,
      hostName: meta.hostName,
      endpoints: resolveEndpoints(),
      ...(meta.appearance ? { appearance: meta.appearance } : {}),
    }
  }

  function currentAllowedOrigins() {
    const ep = resolveEndpoints()
    return [gatewayState.localUrl, ep.lan, ep.tunnel, ep.custom].filter(Boolean)
  }

  function formatPairingView(session) {
    if (!session) return null
    const meta = resolveHostMeta()
    const endpoints = resolveEndpoints()
    const primaryOrigin = endpoints.tunnel || endpoints.custom || endpoints.lan || gatewayState.localUrl
    const payload = {
      code: session.code,
      hostId: meta.hostId,
      hostName: meta.hostName,
      endpoints,
    }
    const url = buildPairingUrl(primaryOrigin, payload)
    const lanUrl = endpoints.lan ? buildPairingUrl(endpoints.lan, payload) : ''

    if (
      pairingCache
      && pairingCache.code === session.code
      && pairingCache.url === url
      && pairingCache.lanUrl === lanUrl
    ) {
      return { ...pairingCache, expiresAt: session.expiresAt }
    }

    const svg = renderSafeQrSvg(url, payload)
    const lanSvg = lanUrl ? (lanUrl === url ? svg : renderSafeQrSvg(lanUrl, payload)) : ''
    pairingCache = {
      code: session.code,
      expiresAt: session.expiresAt,
      url,
      lanUrl,
      svg,
      lanSvg,
    }
    return { ...pairingCache }
  }

  function getTunnelStatusView() {
    const st = tunnelManager.getStatus()
    return {
      state: st.state,
      mode: st.mode,
      publicUrl: st.publicUrl,
      subdomain: st.subdomain,
      locations: st.locations,
      edgeProbe: st.edgeProbe || lastEdgeProbe,
      lastError: st.lastError,
      binaryPath: st.binaryPath,
    }
  }

  function getGatewayStatusView() {
    return { ...gatewayState }
  }

  function getStatus() {
    const config = readConfig()
    const meta = resolveHostMeta()
    const latestSession = pairingManager.latestSession()
    return {
      config: {
        ...config,
        capabilities: {
          federation: federation?.isEnabled?.() ? 2 : 0,
        },
        tunnel: {
          ...config.tunnel,
          hasToken: hasTunnelToken(),
        },
      },
      // 设置页的「局域网地址」下拉要的是「自动会选哪一条」和「这台机器有哪些网卡」
      lan: {
        auto: pickLanAddressFn(),
        addresses: listLanAddressesFn(),
      },
      gateway: getGatewayStatusView(),
      tunnel: getTunnelStatusView(),
      devices: deviceStore.listDevices(),
      pairing: latestSession && gatewayState.running ? formatPairingView(latestSession) : null,
      host: {
        hostId: meta.hostId,
        hostName: meta.hostName,
      },
    }
  }

  /* ------------------------------------------------ 网关鉴权、静态壳与控制面 API */

  function authenticateRequest(req) {
    const extracted = extractDeviceToken(req)
    if (!extracted) return null
    const device = deviceStore.validateToken(extracted.token)
    if (!device) return null
    const isLoopbackPeer = isLoopbackAddress(req.socket?.remoteAddress || '')
    const clientIP = extractClientIP(req, { trustProxy: isLoopbackPeer })
    deviceStore.updateLastSeen(device.deviceId, clientIP)
    return { ...device, source: extracted.source }
  }

  function authenticateWs(req, url) {
    const ticket = url.searchParams.get('ws_ticket')
    if (!ticket) return null
    const validated = wsTickets.validate(ticket)
    if (!validated) return null
    const device = deviceStore.getDevice(validated.deviceId)
    if (!device) return null
    const isLoopbackPeer = isLoopbackAddress(req.socket?.remoteAddress || '')
    const clientIP = extractClientIP(req, { trustProxy: isLoopbackPeer })
    deviceStore.updateLastSeen(device.deviceId, clientIP)
    return { ...device, source: 'ws-ticket' }
  }

  async function resolveRunningInstances() {
    const list = await Promise.resolve(getInstances())
    if (!Array.isArray(list)) return []
    return list.filter((inst) => inst && inst.status === 'running' && Number.isInteger(inst.port) && inst.port > 0)
  }

  async function resolveInstanceByKey(key) {
    const running = await resolveRunningInstances()
    return running.find((inst) => inst.key === key) || null
  }

  const {
    serveUnpairedDesktopApp,
    serveMobileStatic,
    proxyDesktopAppRequest,
  } = createRemoteStaticHandlers({
    publicDir,
    deviceStore,
    resolveHostMeta,
    getManagerTarget,
    getCachedStaticCompressed,
    setCachedStaticCompressed,
  })

  async function handleControlRequest(req, res, ctx) {
    const { pathname, url, auth, clientIP, isSecure, activeInstanceKey } = ctx
    const replyJson = (status, payload, extraHeaders = {}) => sendJson(res, status, payload, extraHeaders, req)

    // 1. 手机 PWA 静态资产与旧入口重定向（公开：manifest.json / sw.js / pill.js / icon*.png 等）
    if (pathname === '/_dshx/m' || pathname.startsWith(MOBILE_ROOT_PATH)) {
      return serveMobileStatic(req, res, ctx)
    }

    // 1a. 统一入口 `/_dshx/app/*` 未配对只读静态外壳与静态 UI 资产白名单：
    // 未配对直接返回同一份桌面端 `index.html`（注入 `__DSHX_REMOTE_UNPAIRED__` 与可选 `__DSHX_REMOTE_ADD_HOST__`）
    // 及白名单 CSS/JS/图标/看板娘资产；严禁放开 `/_dshx/app/api/*` 或任何非白名单路径。
    if (
      (!auth || !auth.deviceId)
      && (pathname === DESKTOP_APP_PREFIX || pathname.startsWith(DESKTOP_APP_ROOT_PATH))
    ) {
      return serveUnpairedDesktopApp(req, res, ctx)
    }

    // 2. 公开健康检查与多链路测速端点（CORS 头已由 remote-gateway 写入）
    if (pathname === HEALTH_PATH) {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        replyJson(405, { ok: false, error: 'method_not_allowed' })
        return true
      }
      const meta = resolveHostMeta()
      const tunnel = tunnelManager.getStatus()
      if (req.method === 'HEAD') {
        res.writeHead(200)
        res.end()
        return true
      }
      replyJson(200, {
        ok: true,
        version: meta.version,
        hostId: meta.hostId,
        hostName: meta.hostName,
        ...(meta.appearance ? { appearance: meta.appearance } : {}),
        ...(meta.visual ? { visual: meta.visual } : {}),
        capabilities: {
          federation: federation?.isEnabled?.() ? 2 : 0,
        },
        tunnel: {
          state: tunnel.state,
          publicUrl: tunnel.publicUrl || readConfig().tunnel.publicUrl || '',
        },
      })
      return true
    }

    // 3. 一次性配对提交（公开，IP 限流已由 remote-gateway 拦截）
    if (pathname === PAIR_COMPLETE_PATH) {
      if (req.method !== 'POST') {
        replyJson(405, { ok: false, error: 'method_not_allowed' })
        return true
      }
      let body
      try {
        body = await readJsonBody(req)
      } catch (err) {
        replyJson(err.statusCode || 400, { ok: false, error: err.message })
        return true
      }
      const code = typeof body.code === 'string' ? body.code : ''
      if (!code.trim()) {
        replyJson(400, { ok: false, error: '缺少配对码' })
        return true
      }
      const paired = deviceStore.pairDevice({
        code,
        deviceName: body.deviceName,
        platform: body.platform,
        deviceKey: body.deviceKey,
        remoteIP: clientIP,
        pairingManager,
      })
      if (!paired) {
        replyJson(401, { ok: false, error: '配对码无效或已过期' })
        return true
      }
      pairingCache = null
      onLog(`新设备已配对：${paired.device.deviceName}（${paired.device.platform}，${clientIP || 'unknown'}）`)
      emitChange()
      replyJson(200, {
        ok: true,
        device: paired.device,
        token: paired.deviceToken,
        host: buildHostSummary(),
      }, {
        'set-cookie': buildDeviceCookie(paired.deviceToken, { secure: isSecure }),
      })
      return true
    }

    // 3a. 跨链路一次性交接兑换（公开 + IP 限流）：把同主机另一 Origin 签发的短票据换成本 Origin 的 HttpOnly Cookie
    if (pathname === SESSION_HANDOFF_REDEEM_PATH) {
      if (req.method !== 'POST') {
        replyJson(405, { ok: false, error: 'method_not_allowed' })
        return true
      }
      let body
      try {
        body = await readJsonBody(req)
      } catch (err) {
        replyJson(err.statusCode || 400, { ok: false, error: err.message })
        return true
      }
      const ticket = typeof body.ticket === 'string' ? body.ticket : ''
      if (!ticket.trim()) {
        replyJson(400, { ok: false, error: '缺少交接票据' })
        return true
      }
      const entry = handoffTickets.consume(ticket)
      if (!entry) {
        replyJson(401, { ok: false, error: '登录交接票据无效或已过期' })
        return true
      }
      const device = deviceStore.validateToken(entry.deviceToken, { remoteIP: clientIP })
      if (!device || device.deviceId !== entry.deviceId) {
        replyJson(401, { ok: false, error: '设备会话已失效' })
        return true
      }
      replyJson(200, {
        ok: true,
        device,
        host: buildHostSummary(),
      }, {
        'set-cookie': buildDeviceCookie(entry.deviceToken, { secure: isSecure }),
      })
      return true
    }

    // 4. 以下全部为已鉴权控制面 API（remote-gateway 已完成设备鉴权与非 GET CSRF 校验，此处做纵深兜底）
    if (!auth || !auth.deviceId) {
      replyJson(401, { ok: false, error: 'unauthorized' })
      return true
    }

    // 4a. 原版桌面端控制台反代（电脑与手机浏览器配对后统一使用）
    if (pathname === DESKTOP_APP_PREFIX || pathname.startsWith(DESKTOP_APP_ROOT_PATH)) {
      return proxyDesktopAppRequest(req, res, ctx)
    }

    const replyError = (err, fallbackStatus = 400) => {
      const status = Number.isInteger(err?.statusCode) && err.statusCode >= 400 && err.statusCode < 600
        ? err.statusCode
        : fallbackStatus
      const message = redactUrlSecretsInText(err instanceof Error ? err.message : String(err))
      replyJson(status, { ok: false, error: message })
    }

    if (pathname === '/_dshx/api/me' && req.method === 'GET') {
      const device = deviceStore.getDevice(auth.deviceId) || auth
      replyJson(200, {
        ok: true,
        device,
        host: buildHostSummary(),
      })
      return true
    }

    if (pathname === '/_dshx/api/logout' && req.method === 'POST') {
      // 先把清 Cookie 响应完整发回浏览器，再在连接结束时吊销本设备，避免 onDeviceRemoved 提前掐断本次 200 响应
      let revoked = false
      const revokeSelf = () => {
        if (revoked) return
        revoked = true
        deviceStore.removeDevice(auth.deviceId)
        emitChange()
      }
      res.once('finish', revokeSelf)
      res.once('close', revokeSelf)
      replyJson(200, { ok: true }, {
        'set-cookie': buildClearDeviceCookie({ secure: isSecure }),
      })
      return true
    }

    if (pathname === '/_dshx/api/instances' && req.method === 'GET') {
      const [rawInstances, rawLaunches] = await Promise.all([
        Promise.resolve(getInstances()),
        Promise.resolve(getLaunches()),
      ])
      const list = Array.isArray(rawInstances) ? rawInstances : []
      const running = list.filter((inst) => inst && inst.status === 'running' && Number.isInteger(inst.port) && inst.port > 0)
      const effectiveActiveKey = (activeInstanceKey && running.some((inst) => inst.key === activeInstanceKey))
        ? activeInstanceKey
        : (running.length === 1 ? running[0].key : '')

      replyJson(200, {
        ok: true,
        instances: list.map((inst) => sanitizePublicInstance(inst, effectiveActiveKey)),
        launches: (Array.isArray(rawLaunches) ? rawLaunches : []).map(sanitizePublicLaunch),
        activeInstanceKey: effectiveActiveKey,
      })
      return true
    }

    if (pathname === '/_dshx/api/instances/start' && req.method === 'POST') {
      let body
      try {
        body = await readJsonBody(req)
      } catch (err) {
        replyJson(err.statusCode || 400, { ok: false, error: err.message })
        return true
      }
      try {
        const result = await startLaunch({
          launchId: typeof body.launchId === 'string' ? body.launchId : '',
          version: typeof body.version === 'string' ? body.version : '',
          profile: typeof body.profile === 'string' ? body.profile : '',
        })
        replyJson(200, { ok: true, ...stripLaunchTokenFields(result) })
      } catch (err) {
        replyError(err)
      }
      return true
    }

    if (pathname === '/_dshx/api/instances/stop' && req.method === 'POST') {
      let body
      try {
        body = await readJsonBody(req)
      } catch (err) {
        replyJson(err.statusCode || 400, { ok: false, error: err.message })
        return true
      }
      try {
        const key = typeof body.key === 'string' ? body.key : ''
        await stopInstance({
          key,
          version: typeof body.version === 'string' ? body.version : '',
          profile: typeof body.profile === 'string' ? body.profile : '',
        })
        if (key) clearInstanceCookies(key)
        replyJson(200, { ok: true })
      } catch (err) {
        replyError(err)
      }
      return true
    }

    if (pathname === '/_dshx/api/instances/restart' && req.method === 'POST') {
      let body
      try {
        body = await readJsonBody(req)
      } catch (err) {
        replyJson(err.statusCode || 400, { ok: false, error: err.message })
        return true
      }
      try {
        const key = typeof body.key === 'string' ? body.key : ''
        const result = await restartInstance({
          key,
          launchId: typeof body.launchId === 'string' ? body.launchId : '',
          version: typeof body.version === 'string' ? body.version : '',
          profile: typeof body.profile === 'string' ? body.profile : '',
        })
        const restartedKey = typeof result?.key === 'string' && result.key ? result.key : key
        if (restartedKey) clearInstanceCookies(restartedKey)
        replyJson(200, { ok: true, ...stripLaunchTokenFields(result) })
      } catch (err) {
        replyError(err)
      }
      return true
    }

    if (pathname === '/_dshx/api/launches' && req.method === 'POST') {
      let body
      try {
        body = await readJsonBody(req)
      } catch (err) {
        replyJson(err.statusCode || 400, { ok: false, error: err.message })
        return true
      }
      try {
        const id = typeof body.id === 'string' ? body.id.trim() : ''
        if (id && !LAUNCH_ID_RE.test(id)) {
          replyJson(400, { ok: false, error: '无效的启动项 ID' })
          return true
        }
        const name = typeof body.name === 'string' ? body.name.trim() : ''
        if (!name) {
          replyJson(400, { ok: false, error: '启动项名称不能为空' })
          return true
        }
        const saved = await saveLaunch({
          ...(id ? { id } : {}),
          name,
          version: typeof body.version === 'string' ? body.version.trim() : '',
          profile: typeof body.profile === 'string' ? body.profile.trim() : '',
          ...(body.autoLaunch !== undefined ? { autoLaunch: Boolean(body.autoLaunch) } : {}),
        })
        const rawLaunch = saved && typeof saved === 'object' && 'launch' in saved ? saved.launch : saved
        replyJson(200, { ok: true, launch: sanitizePublicLaunch(rawLaunch) })
      } catch (err) {
        replyError(err)
      }
      return true
    }

    if (pathname.startsWith('/_dshx/api/launches/') && req.method === 'DELETE') {
      let targetId = ''
      try {
        targetId = decodeURIComponent(pathname.slice('/_dshx/api/launches/'.length))
      } catch {
        replyJson(400, { ok: false, error: '无效的启动项 ID' })
        return true
      }
      if (!targetId || !LAUNCH_ID_RE.test(targetId)) {
        replyJson(400, { ok: false, error: '无效的启动项 ID' })
        return true
      }
      try {
        await removeLaunch(targetId)
        replyJson(200, { ok: true })
      } catch (err) {
        replyError(err)
      }
      return true
    }

    if (pathname === '/_dshx/api/logs' && req.method === 'GET') {
      const key = String(url.searchParams.get('key') || '')
      const rawLimit = Number(url.searchParams.get('limit') || DEFAULT_LOGS_LIMIT)
      const limit = Number.isFinite(rawLimit)
        ? Math.max(1, Math.min(MAX_LOGS_LIMIT, Math.round(rawLimit)))
        : DEFAULT_LOGS_LIMIT
      try {
        const lines = await Promise.resolve(getLogs({ key, limit }))
        replyJson(200, { ok: true, key, lines: Array.isArray(lines) ? lines : [] })
      } catch (err) {
        replyError(err)
      }
      return true
    }

    if (pathname === '/_dshx/api/devices' && req.method === 'GET') {
      const devices = deviceStore.listDevices().map((dev) => ({
        ...dev,
        current: dev.deviceId === auth.deviceId,
      }))
      replyJson(200, { ok: true, devices })
      return true
    }

    if (pathname.startsWith('/_dshx/api/devices/') && req.method === 'PATCH') {
      let targetId = ''
      try {
        targetId = decodeURIComponent(pathname.slice('/_dshx/api/devices/'.length))
      } catch {
        replyJson(400, { ok: false, error: '无效的设备 ID' })
        return true
      }
      if (!targetId) {
        replyJson(400, { ok: false, error: '缺少设备 ID' })
        return true
      }
      let body
      try {
        body = await readJsonBody(req)
      } catch (err) {
        replyJson(err.statusCode || 400, { ok: false, error: err.message })
        return true
      }
      const cleanName = String(body.deviceName ?? '').replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ').trim()
      if (!cleanName) {
        replyJson(400, { ok: false, error: '设备名称不能为空' })
        return true
      }
      const device = deviceStore.renameDevice(targetId, cleanName)
      if (!device) {
        replyJson(404, { ok: false, error: '设备不存在' })
        return true
      }
      emitChange()
      replyJson(200, { ok: true, device })
      return true
    }

    if (pathname.startsWith('/_dshx/api/devices/') && req.method === 'DELETE') {
      let targetId = ''
      try {
        targetId = decodeURIComponent(pathname.slice('/_dshx/api/devices/'.length))
      } catch {
        replyJson(400, { ok: false, error: '无效的设备 ID' })
        return true
      }
      if (!targetId) {
        replyJson(400, { ok: false, error: '缺少设备 ID' })
        return true
      }
      const removed = deviceStore.removeDevice(targetId)
      if (!removed) {
        replyJson(404, { ok: false, error: '设备不存在' })
        return true
      }
      emitChange()
      const extraHeaders = targetId === auth.deviceId
        ? { 'set-cookie': buildClearDeviceCookie({ secure: isSecure }) }
        : {}
      replyJson(200, { ok: true }, extraHeaders)
      return true
    }

    if (pathname === '/_dshx/api/versions' && req.method === 'GET') {
      const check = url.searchParams.get('check') === '1'
      try {
        const data = await Promise.resolve(getVersions({ check }))
        replyJson(200, {
          ok: true,
          installed: Array.isArray(data?.installed) ? data.installed.map(sanitizeVersionItem).filter((v) => v.version) : [],
          current: String(data?.current || ''),
          latest: String(data?.latest || ''),
          channel: String(data?.channel || ''),
          profiles: Array.isArray(data?.profiles) ? data.profiles.map((p) => String(p || '')).filter(Boolean) : [],
          activeProfile: String(data?.activeProfile || ''),
        })
      } catch (err) {
        replyError(err)
      }
      return true
    }

    if (pathname === '/_dshx/api/versions/install' && req.method === 'POST') {
      let body
      try {
        body = await readJsonBody(req)
      } catch (err) {
        replyJson(err.statusCode || 400, { ok: false, error: err.message })
        return true
      }
      const version = typeof body.version === 'string' ? body.version.trim() : ''
      if (!version) {
        replyJson(400, { ok: false, error: '请指定要安装的版本号' })
        return true
      }
      try {
        const result = await installVersion(version)
        replyJson(200, { ok: true, version: String(result?.version || version) })
      } catch (err) {
        replyError(err)
      }
      return true
    }

    if (pathname === '/_dshx/api/versions/uninstall' && req.method === 'POST') {
      let body
      try {
        body = await readJsonBody(req)
      } catch (err) {
        replyJson(err.statusCode || 400, { ok: false, error: err.message })
        return true
      }
      const version = typeof body.version === 'string' ? body.version.trim() : ''
      if (!version) {
        replyJson(400, { ok: false, error: '请指定要卸载的版本号' })
        return true
      }
      try {
        const result = await uninstallVersion(version)
        replyJson(200, { ok: true, version: String(result?.version || version) })
      } catch (err) {
        replyError(err)
      }
      return true
    }

    if (pathname === '/_dshx/api/plugins' && req.method === 'GET') {
      const profile = String(url.searchParams.get('profile') || '').trim()
      try {
        const data = await Promise.resolve(getPlugins({ profile }))
        replyJson(200, {
          ok: true,
          profile: String(data?.profile || profile || ''),
          profiles: Array.isArray(data?.profiles) ? data.profiles.map((p) => String(p || '')).filter(Boolean) : [],
          plugins: Array.isArray(data?.plugins) ? data.plugins.map(sanitizePublicPlugin).filter((p) => p.name) : [],
        })
      } catch (err) {
        replyError(err)
      }
      return true
    }

    if (pathname === '/_dshx/api/plugins/toggle' && req.method === 'POST') {
      let body
      try {
        body = await readJsonBody(req)
      } catch (err) {
        replyJson(err.statusCode || 400, { ok: false, error: err.message })
        return true
      }
      const name = typeof body.name === 'string' ? body.name.trim() : ''
      if (!name) {
        replyJson(400, { ok: false, error: '请指定插件名称' })
        return true
      }
      const enabled = body.enabled !== false
      const profile = typeof body.profile === 'string' ? body.profile.trim() : ''
      try {
        const data = await togglePlugin({ name, enabled, profile })
        replyJson(200, {
          ok: true,
          changed: Boolean(data?.changed),
          profile: String(data?.profile || profile || ''),
          plugins: Array.isArray(data?.plugins) ? data.plugins.map(sanitizePublicPlugin).filter((p) => p.name) : [],
        })
      } catch (err) {
        replyError(err)
      }
      return true
    }

    if (pathname === '/_dshx/api/plugins/update' && req.method === 'POST') {
      let body
      try {
        body = await readJsonBody(req)
      } catch (err) {
        replyJson(err.statusCode || 400, { ok: false, error: err.message })
        return true
      }
      const all = body.all === true
      const name = typeof body.name === 'string' ? body.name.trim() : ''
      if (!all && !name) {
        replyJson(400, { ok: false, error: '请指定要更新的插件或选择全部更新' })
        return true
      }
      const profile = typeof body.profile === 'string' ? body.profile.trim() : ''
      try {
        const data = await updatePlugin({ name, all, profile })
        replyJson(200, {
          ok: true,
          profile: String(data?.profile || profile || ''),
          plugins: Array.isArray(data?.plugins) ? data.plugins.map(sanitizePublicPlugin).filter((p) => p.name) : [],
          updated: data?.updated ?? null,
        })
      } catch (err) {
        replyError(err)
      }
      return true
    }

    if (pathname === '/_dshx/api/mcp' && req.method === 'GET') {
      const profile = String(url.searchParams.get('profile') || '').trim()
      try {
        const data = await Promise.resolve(getMcp({ profile }))
        replyJson(200, {
          ok: true,
          profile: String(data?.profile || profile || ''),
          profiles: Array.isArray(data?.profiles) ? data.profiles.map((p) => String(p || '')).filter(Boolean) : [],
          servers: Array.isArray(data?.servers) ? data.servers.map(sanitizePublicMcpServer).filter((s) => s.serverName || s.id) : [],
        })
      } catch (err) {
        replyError(err)
      }
      return true
    }

    if (pathname === '/_dshx/api/mcp/toggle' && req.method === 'POST') {
      let body
      try {
        body = await readJsonBody(req)
      } catch (err) {
        replyJson(err.statusCode || 400, { ok: false, error: err.message })
        return true
      }
      const serverName = typeof body.serverName === 'string' ? body.serverName.trim() : ''
      const id = typeof body.id === 'string' ? body.id.trim() : ''
      if (!serverName && !id) {
        replyJson(400, { ok: false, error: '请指定 MCP 服务器名称' })
        return true
      }
      const enabled = body.enabled !== false
      const profile = typeof body.profile === 'string' ? body.profile.trim() : ''
      try {
        const data = await toggleMcp({ serverName, id, enabled, profile })
        replyJson(200, {
          ok: true,
          changed: Boolean(data?.changed),
          profile: String(data?.profile || profile || ''),
          servers: Array.isArray(data?.servers) ? data.servers.map(sanitizePublicMcpServer).filter((s) => s.serverName || s.id) : [],
        })
      } catch (err) {
        replyError(err)
      }
      return true
    }

    if (pathname === '/_dshx/api/mcp/probe' && req.method === 'POST') {
      let body
      try {
        body = await readJsonBody(req)
      } catch (err) {
        replyJson(err.statusCode || 400, { ok: false, error: err.message })
        return true
      }
      const serverNames = Array.isArray(body.serverNames)
        ? body.serverNames.map((n) => String(n || '').trim()).filter(Boolean)
        : undefined
      const profile = typeof body.profile === 'string' ? body.profile.trim() : ''
      try {
        const data = await probeMcp({ serverNames, profile })
        const rawResults = Array.isArray(data) ? data : (Array.isArray(data?.results) ? data.results : [])
        replyJson(200, {
          ok: true,
          results: rawResults.map(sanitizePublicMcpProbeResult),
        })
      } catch (err) {
        replyError(err)
      }
      return true
    }

    if (pathname === '/_dshx/api/skills' && req.method === 'GET') {
      const profile = String(url.searchParams.get('profile') || '').trim()
      try {
        const data = await Promise.resolve(getSkills({ profile }))
        replyJson(200, {
          ok: true,
          profile: String(data?.profile || profile || ''),
          profiles: Array.isArray(data?.profiles) ? data.profiles.map((p) => String(p || '')).filter(Boolean) : [],
          localSkills: Boolean(data?.localSkills),
          skills: Array.isArray(data?.skills) ? data.skills.map(sanitizePublicSkill).filter((s) => s.path || s.name) : [],
        })
      } catch (err) {
        replyError(err)
      }
      return true
    }

    if (pathname === '/_dshx/api/skills/toggle' && req.method === 'POST') {
      let body
      try {
        body = await readJsonBody(req)
      } catch (err) {
        replyJson(err.statusCode || 400, { ok: false, error: err.message })
        return true
      }
      const root = typeof body.root === 'string' ? body.root.trim() : ''
      const skillPath = typeof body.path === 'string' ? body.path.trim() : ''
      if (!root || !skillPath) {
        replyJson(400, { ok: false, error: '请指定技能目录与路径' })
        return true
      }
      const enabled = body.enabled !== false
      const profile = typeof body.profile === 'string' ? body.profile.trim() : ''
      try {
        const data = await toggleSkill({ root, path: skillPath, enabled, profile })
        replyJson(200, {
          ok: true,
          profile: String(data?.profile || profile || ''),
          localSkills: Boolean(data?.localSkills),
          skills: Array.isArray(data?.skills) ? data.skills.map(sanitizePublicSkill).filter((s) => s.path || s.name) : [],
        })
      } catch (err) {
        replyError(err)
      }
      return true
    }

    if (pathname === '/_dshx/api/skills/local' && req.method === 'POST') {
      let body
      try {
        body = await readJsonBody(req)
      } catch (err) {
        replyJson(err.statusCode || 400, { ok: false, error: err.message })
        return true
      }
      const enabled = body.enabled !== false
      const profile = typeof body.profile === 'string' ? body.profile.trim() : ''
      try {
        const data = await setLocalSkills({ enabled, profile })
        replyJson(200, {
          ok: true,
          profile: String(data?.profile || profile || ''),
          localSkills: Boolean(data?.localSkills),
          skills: Array.isArray(data?.skills) ? data.skills.map(sanitizePublicSkill).filter((s) => s.path || s.name) : [],
        })
      } catch (err) {
        replyError(err)
      }
      return true
    }

    if (pathname === '/_dshx/api/sync' && req.method === 'GET') {
      try {
        const data = await Promise.resolve(getSync())
        replyJson(200, { ok: true, ...sanitizePublicSync(data) })
      } catch (err) {
        replyError(err)
      }
      return true
    }

    if (pathname === '/_dshx/api/sync/run' && req.method === 'POST') {
      let body
      try {
        body = await readJsonBody(req)
      } catch (err) {
        replyJson(err.statusCode || 400, { ok: false, error: err.message })
        return true
      }
      const mode = body.mode === 'down' ? 'down' : body.mode === 'up' ? 'up' : ''
      if (!mode) {
        replyJson(400, { ok: false, error: '同步方向只能是 up 或 down' })
        return true
      }
      try {
        const data = await runSync({
          mode,
          scopes: Array.isArray(body.scopes) ? body.scopes.map(String) : undefined,
          policy: typeof body.policy === 'string' ? body.policy : undefined,
          force: body.force === true,
        })
        replyJson(200, {
          ok: true,
          summary: sanitizeSyncSummary(data?.summary),
          ...sanitizePublicSync(data),
        })
      } catch (err) {
        replyError(err)
      }
      return true
    }

    if (pathname === '/_dshx/api/sync/stop' && req.method === 'POST') {
      try {
        const data = await Promise.resolve(stopSync())
        replyJson(200, {
          ok: true,
          stopped: Boolean(data?.stopped),
          ...sanitizePublicSync(data),
        })
      } catch (err) {
        replyError(err)
      }
      return true
    }

    if (pathname === '/_dshx/api/ws-ticket' && req.method === 'POST') {
      const ticket = wsTickets.issue(auth.deviceId)
      if (!ticket) {
        replyJson(429, { ok: false, error: 'too_many_tickets' })
        return true
      }
      replyJson(200, { ok: true, ticket, expiresInMs: WS_TICKET_TTL_MS })
      return true
    }

    // 同主机跨链路切换（局域网 ↔ 公网隧道 ↔ 自定义域名）：为当前已鉴权设备签发 30s 一次性交接票据
    if (pathname === '/_dshx/api/session/handoff' && req.method === 'POST') {
      const extracted = extractDeviceToken(req)
      if (!extracted || !extracted.token) {
        replyJson(401, { ok: false, error: 'unauthorized' })
        return true
      }
      const verified = deviceStore.validateToken(extracted.token, { remoteIP: clientIP })
      if (!verified || verified.deviceId !== auth.deviceId) {
        replyJson(401, { ok: false, error: 'unauthorized' })
        return true
      }
      const ticket = handoffTickets.issue(auth.deviceId, extracted.token)
      if (!ticket) {
        replyJson(429, { ok: false, error: 'too_many_tickets' })
        return true
      }
      replyJson(200, { ok: true, ticket, expiresInMs: HANDOFF_TICKET_TTL_MS })
      return true
    }

    // 原生 App 壳持有持久化 Bearer Token 时，可在任意可用链路（LAN/Tunnel/自定义）静默换取 HttpOnly 会话 Cookie 以打开 WebView
    if (pathname === '/_dshx/api/session/bootstrap' && req.method === 'POST') {
      if (auth.source !== 'bearer') {
        replyJson(403, { ok: false, error: 'bearer_required' })
        return true
      }
      const extracted = extractDeviceToken(req)
      if (!extracted || extracted.source !== 'bearer' || !extracted.token) {
        replyJson(401, { ok: false, error: 'unauthorized' })
        return true
      }
      const device = deviceStore.getDevice(auth.deviceId) || auth
      replyJson(200, {
        ok: true,
        device,
        host: buildHostSummary(),
      }, {
        'set-cookie': buildDeviceCookie(extracted.token, { secure: isSecure }),
      })
      return true
    }

    if (pathname === '/_dshx/api/events') {
      if (req.method !== 'GET') {
        replyJson(405, { ok: false, error: 'method_not_allowed' })
        return true
      }
      if (req.destroyed || res.destroyed || res.writableEnded) {
        return true
      }
      while (mobileSseClients.size >= MAX_MOBILE_SSE_CLIENTS) {
        const oldest = mobileSseClients.values().next().value
        if (!oldest) break
        closeSseClient(oldest)
      }
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      })
      const meta = resolveHostMeta()
      const readyFrame = `event: ready\ndata: ${JSON.stringify({
        ok: true,
        hostId: meta.hostId,
        boot: noticeBootId,
        seq: noticeSeq,
      })}\n\n`
      const client = {
        res,
        deviceId: auth.deviceId,
        timer: null,
      }
      try {
        res.write(readyFrame)
      } catch {
        closeSseClient(client, { destroy: true })
        return true
      }
      if (res.destroyed || res.writableEnded) {
        return true
      }
      const timer = setInterval(() => {
        if (res.destroyed || res.writableEnded) {
          removeSseClient(client)
          return
        }
        try {
          res.write(': ping\n\n')
        } catch {
          closeSseClient(client, { destroy: true })
        }
      }, MOBILE_SSE_HEARTBEAT_MS)
      timer.unref?.()
      client.timer = timer
      mobileSseClients.add(client)

      const cleanup = () => {
        removeSseClient(client)
      }
      res.once('close', cleanup)
      res.once('error', cleanup)
      req.once('aborted', cleanup)
      req.once('close', () => {
        if (req.aborted || res.destroyed || res.writableEnded) cleanup()
      })
      return true
    }

    if (pathname === '/_dshx/api/notices' && req.method === 'GET') {
      const init = url.searchParams.get('init') === '1'
      const clientBoot = String(url.searchParams.get('boot') || '').trim()
      const since = Math.max(0, Number(url.searchParams.get('since') || 0) || 0)
      const rawLimit = Number(url.searchParams.get('limit') || 30)
      const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(50, Math.round(rawLimit))) : 30
      const rawWait = Number(url.searchParams.get('wait') || 0) || 0
      const waitSec = Number.isFinite(rawWait)
        ? Math.min(MAX_NOTICE_WAIT_SECONDS, Math.max(0, Math.floor(rawWait)))
        : 0
      if (init) {
        const live = buildLiveActivityState()
        lastBroadcastLiveSig = liveSignatureOf(live)
        replyJson(200, {
          ok: true,
          boot: noticeBootId,
          seq: noticeSeq,
          reset: false,
          notices: [],
          live,
        })
        return true
      }
      const reset = Boolean(clientBoot && clientBoot !== noticeBootId)
      const items = reset
        ? noticeQueue.slice(-limit)
        : noticeQueue.filter((item) => item.seq > since).slice(-limit)
      if (waitSec > 0 && !reset && items.length === 0) {
        if (req.destroyed || res.destroyed || res.writableEnded) {
          return true
        }
        while (noticeWaiters.size >= MAX_NOTICE_WAITERS) {
          const oldest = noticeWaiters.values().next().value
          if (!oldest) break
          settleNoticeWaiter(oldest, { includeNew: false })
        }
        const waiter = {
          req,
          res,
          deviceId: auth.deviceId,
          since,
          limit,
          timer: null,
          settled: false,
        }
        const cancelOnDisconnect = () => {
          if (waiter.settled) return
          waiter.settled = true
          if (waiter.timer) {
            clearTimeout(waiter.timer)
            waiter.timer = null
          }
          noticeWaiters.delete(waiter)
        }
        waiter.timer = setTimeout(() => {
          settleNoticeWaiter(waiter, { includeNew: false })
        }, waitSec * 1000)
        waiter.timer.unref?.()
        noticeWaiters.add(waiter)
        res.once('close', cancelOnDisconnect)
        res.once('error', cancelOnDisconnect)
        req.once('aborted', cancelOnDisconnect)
        req.once('close', () => {
          if (req.aborted || res.destroyed || res.writableEnded) cancelOnDisconnect()
        })
        return true
      }
      const live = buildLiveActivityState()
      lastBroadcastLiveSig = liveSignatureOf(live)
      replyJson(200, {
        ok: true,
        boot: noticeBootId,
        seq: noticeSeq,
        reset,
        notices: items,
        live,
      })
      return true
    }

    if (pathname === '/_dshx/api/notices/test' && req.method === 'POST') {
      const notice = pushNotice({
        title: 'DSH-X 测试通知',
        body: '手机端原生通知与实况胶囊已与电脑端成功联动',
        kind: 'done',
      })
      replyJson(200, { ok: true, notice, live: buildLiveActivityState() })
      return true
    }

    return false
  }

  /* ------------------------------------------------ 网关启停与双监听协调 */

  function buildSharedGatewayOptions() {
    return {
      authenticateRequest,
      authenticateWs,
      csrfCheck: (req) => cookieWriteCsrfOk(req, { allowedOrigins: currentAllowedOrigins() }),
      checkPairRateLimit: (clientIP) => pairRateLimiter.check(clientIP),
      handleControlRequest,
      onFedUpgrade: (req, socket, head, ctx) => (
        federation && typeof federation.handleGatewayUpgrade === 'function'
          ? federation.handleGatewayUpgrade(req, socket, head, ctx)
          : false
      ),
      resolveInstance: resolveInstanceByKey,
      listRunningInstances: resolveRunningInstances,
      injectReturnPill: true,
      entryPath: DESKTOP_APP_ROOT_PATH,
      onError: (msg) => onLog(`网关异常：${msg}`),
    }
  }

  const stopDiscoveryResponder = () => lanDiscovery.stop()
  const startDiscoveryResponder = () => lanDiscovery.start()

  async function stopGateway() {
    clearStateNotifyTimer()
    closeAllSseClients()
    closeAllNoticeWaiters({ unauthorized: false })
    const prevLoopback = loopbackGateway
    const prevLan = lanGateway
    loopbackGateway = null
    lanGateway = null
    await Promise.allSettled([
      stopDiscoveryResponder(),
      prevLan?.close?.(),
      prevLoopback?.close?.(),
    ])
    gatewayState = {
      running: false,
      port: 0,
      lanHost: '',
      localUrl: '',
      lanUrl: '',
      error: '',
    }
    pairingCache = null
  }

  /**
   * 这次网关要绑的局域网地址：设置里点名了网卡就用它——自动选择认不出 OpenP2P、Tailscale
   * 这类组网网卡，只能靠用户指定；指定的地址已经不在本机（换 Wi-Fi、拔网线、组网工具退出）时
   * 退回自动选择，否则用户换一次网络，局域网直连就永远是启动失败。
   */
  function resolveGatewayLanHost(config) {
    const pinned = String(config?.lanHost || '').trim()
    if (!pinned) return { address: pickLanAddressFn(), missing: false }
    const rows = listLanAddressesFn()
    const onNic = Array.isArray(rows) && rows.some((row) => row?.address === pinned)
    if (onNic) return { address: pinned, missing: false }
    return { address: pickLanAddressFn(), missing: true }
  }

  async function startGateway(config) {
    await stopGateway()
    const desiredPort = config.gatewayPort || 0
    const isAutoPort = desiredPort === 0
    const rememberedPort = isAutoPort ? loadRememberedGatewayPort() : 0
    const shared = buildSharedGatewayOptions()
    let usedRememberedPort = false

    const setGatewayStartError = (err, portForMsg) => {
      const message = err?.code === 'EADDRINUSE'
        ? `远程网关端口 ${portForMsg} 已被占用`
        : (err?.message || String(err))
      gatewayState = {
        running: false,
        port: 0,
        lanHost: '',
        localUrl: '',
        lanUrl: '',
        error: message,
      }
      onLog(`远程网关启动失败：${message}`)
    }

    try {
      if (isAutoPort && rememberedPort > 0) {
        try {
          loopbackGateway = await startRemoteGateway({
            ...shared,
            host: '127.0.0.1',
            port: rememberedPort,
          })
          usedRememberedPort = true
        } catch (err) {
          if (err?.code === 'EADDRINUSE' || err?.code === 'EACCES') {
            onLog(`上次自动分配的远程网关端口 ${rememberedPort} 已被占用，自动改用新空闲端口`)
            loopbackGateway = await startRemoteGateway({
              ...shared,
              host: '127.0.0.1',
              port: 0,
            })
          } else {
            throw err
          }
        }
      } else {
        loopbackGateway = await startRemoteGateway({
          ...shared,
          host: '127.0.0.1',
          port: desiredPort,
        })
      }
    } catch (err) {
      setGatewayStartError(err, desiredPort)
      throw err
    }

    let boundPort = loopbackGateway.port
    let lanHost = ''
    let lanUrl = ''
    let lanError = ''

    if (config.bindLan) {
      const pinnedLanHost = String(config.lanHost || '').trim()
      const { address: candidateLan, missing: pinnedMissing } = resolveGatewayLanHost(config)
      if (!candidateLan) {
        lanError = '未检测到可用的局域网 IPv4 地址，当前仅支持本机/隧道接入'
        onLog(lanError)
      } else {
        if (pinnedMissing) {
          lanError = `已选的局域网地址 ${pinnedLanHost} 不在本机网卡上，已自动改用 ${candidateLan}`
          onLog(lanError)
        }
        const formatLanError = (err, portNum) => (err?.code === 'EADDRINUSE'
          ? `局域网地址 ${candidateLan}:${portNum} 已被占用，当前仅保留本机/隧道入口`
          : `局域网网关监听失败（${candidateLan}:${portNum}）：${err?.message || err}`)

        try {
          lanGateway = await startRemoteGateway({
            ...shared,
            host: candidateLan,
            port: boundPort,
          })
          lanHost = candidateLan
          lanUrl = `http://${candidateLan}:${boundPort}`
          onLog(`局域网远程网关已监听 ${lanUrl}`)
        } catch (err) {
          if (usedRememberedPort && (err?.code === 'EADDRINUSE' || err?.code === 'EACCES')) {
            onLog(`上次自动分配的远程网关端口 ${rememberedPort} 在局域网地址 ${candidateLan} 上已被占用，自动改用新空闲端口`)
            const prevLoopback = loopbackGateway
            loopbackGateway = null
            await prevLoopback?.close?.().catch(() => {})
            try {
              loopbackGateway = await startRemoteGateway({
                ...shared,
                host: '127.0.0.1',
                port: 0,
              })
            } catch (retryErr) {
              setGatewayStartError(retryErr, 0)
              throw retryErr
            }
            boundPort = loopbackGateway.port
            try {
              lanGateway = await startRemoteGateway({
                ...shared,
                host: candidateLan,
                port: boundPort,
              })
              lanHost = candidateLan
              lanUrl = `http://${candidateLan}:${boundPort}`
              onLog(`局域网远程网关已监听 ${lanUrl}`)
            } catch (retryLanErr) {
              lanError = formatLanError(retryLanErr, boundPort)
              onLog(lanError)
            }
          } else {
            lanError = formatLanError(err, boundPort)
            onLog(lanError)
          }
        }
      }
    }

    if (isAutoPort) {
      saveRememberedGatewayPort(boundPort)
    }

    gatewayState = {
      running: true,
      port: boundPort,
      lanHost,
      localUrl: `http://127.0.0.1:${boundPort}`,
      lanUrl,
      error: lanError,
    }
    pairingCache = null
    if (config.bindLan === true && gatewayState.lanUrl && discoveryEnabled) {
      await startDiscoveryResponder()
    }
    onLog(`远程访问网关已就绪：${gatewayState.localUrl}${lanUrl ? `（局域网 ${lanUrl}）` : ''}`)
    emitChange()
    return getGatewayStatusView()
  }

  /* ------------------------------------------------ 串行队列与外部控制 API */

  function enqueue(task) {
    const run = opQueue.then(task)
    opQueue = run.catch(() => {})
    return run
  }

  async function startTunnelUnlocked({ persistEnabled = true } = {}) {
    const config = readConfig()
    if (!gatewayState.running) {
      if (!config.enabled) {
        throw new Error('请先启用移动与远程网关后再启动公网隧道')
      }
      await startGateway(config)
    }

    const tCfg = config.tunnel
    const token = tCfg.mode === 'token' ? loadTunnelToken() : ''
    if (tCfg.mode === 'token' && !token) {
      throw new Error('Token 模式需要先配置 Cloudflare Tunnel Token')
    }
    if (tCfg.mode === 'worker' && !tCfg.workerUrl) {
      throw new Error('Worker 模式需要先填写 Dispatcher Worker 地址')
    }

    const mirrorPrefix = typeof getMirrorPrefix === 'function' ? getMirrorPrefix() : []
    await tunnelManager.start({
      mode: tCfg.mode,
      targetPort: gatewayState.port,
      token,
      workerUrl: tCfg.workerUrl,
      inviteCode: tCfg.inviteCode,
      publicUrl: tCfg.publicUrl,
      edgeIPVersion: tCfg.edgeIPVersion,
      protocol: tCfg.protocol || 'http2',
      region: tCfg.region,
      dnsResolverAddrs: tCfg.dnsResolvers,
      mirrorPrefix,
    })

    if (persistEnabled && !config.tunnel.enabled) {
      const updated = safeRemoteAccess({
        ...config,
        capabilities: {
          federation: federation?.isEnabled?.() ? 2 : 0,
        },
        tunnel: { ...config.tunnel, enabled: true },
      })
      await updateSettings(updated)
    }

    emitChange()
    return {
      ok: true,
      tunnel: getTunnelStatusView(),
      gateway: getGatewayStatusView(),
    }
  }

  async function stopTunnelUnlocked({ persistDisabled = true } = {}) {
    await tunnelManager.stop()
    if (persistDisabled) {
      const config = readConfig()
      if (config.tunnel.enabled) {
        const updated = safeRemoteAccess({
          ...config,
          capabilities: {
          federation: federation?.isEnabled?.() ? 2 : 0,
        },
        tunnel: { ...config.tunnel, enabled: false },
        })
        await updateSettings(updated)
      }
    }
    emitChange()
    return {
      ok: true,
      tunnel: getTunnelStatusView(),
    }
  }

  async function start() {
    return enqueue(async () => {
      const config = readConfig()
      if (!config.enabled) return getStatus()
      try {
        await startGateway(config)
      } catch {
        return getStatus()
      }
      if (config.tunnel.enabled) {
        // 隧道启动可能涉及按需下载 cloudflared 或网络探测，不阻塞主服务启动完成
        void enqueue(() => startTunnelUnlocked({ persistEnabled: false })).catch((err) => {
          onLog(`自动启动隧道失败：${err?.message || err}`)
        })
      }
      return getStatus()
    })
  }

  async function applyConfig(patch = {}) {
    return enqueue(async () => {
      const current = readConfig()
      const patchObj = patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : {}
      const patchTunnel = patchObj.tunnel && typeof patchObj.tunnel === 'object' && !Array.isArray(patchObj.tunnel)
        ? patchObj.tunnel
        : null

      // 先校验并合并非敏感字段，校验失败时不动已有加密 token
      const mergedDraft = {
        ...current,
        ...patchObj,
        capabilities: {
          federation: federation?.isEnabled?.() ? 2 : 0,
        },
        tunnel: {
          ...current.tunnel,
          ...(patchTunnel || {}),
        },
      }
      // 显式剥离仅用于提交的凭据控制字段，绝不透传进 settings.json
      delete mergedDraft.tunnel.token
      delete mergedDraft.tunnel.clearToken
      delete mergedDraft.tunnel.hasToken

      const validated = safeRemoteAccess(mergedDraft, { strict: true })

      if (patchTunnel?.clearToken === true) {
        clearTunnelToken()
      } else if (typeof patchTunnel?.token === 'string' && patchTunnel.token.trim()) {
        saveTunnelToken(patchTunnel.token)
      }

      await updateSettings(validated)

      if (!validated.enabled) {
        await tunnelManager.stop()
        await stopGateway()
        emitChange()
        return getStatus()
      }

      const needRestartGateway = !gatewayState.running
        || current.gatewayPort !== validated.gatewayPort
        || current.bindLan !== validated.bindLan
        || current.lanHost !== validated.lanHost

      const prevPort = gatewayState.port
      if (needRestartGateway) {
        await startGateway(validated)
      }

      const tunnelWasActive = tunnelManager.getStatus().state !== 'stopped'
      if (!validated.tunnel.enabled) {
        if (tunnelWasActive) await tunnelManager.stop()
      } else {
        const tunnelChanged = current.tunnel.mode !== validated.tunnel.mode
          || current.tunnel.workerUrl !== validated.tunnel.workerUrl
          || current.tunnel.inviteCode !== validated.tunnel.inviteCode
          || current.tunnel.publicUrl !== validated.tunnel.publicUrl
          || current.tunnel.edgeIPVersion !== validated.tunnel.edgeIPVersion
          || current.tunnel.protocol !== validated.tunnel.protocol
          || current.tunnel.region !== validated.tunnel.region
          || current.tunnel.dnsResolvers !== validated.tunnel.dnsResolvers
          || Boolean(patchTunnel?.token)
          || prevPort !== gatewayState.port
        if (!tunnelWasActive || tunnelChanged) {
          void enqueue(() => startTunnelUnlocked({ persistEnabled: false })).catch((err) => {
            onLog(`应用配置后启动隧道失败：${err?.message || err}`)
          })
        }
      }

      pairingCache = null
      emitChange()
      return getStatus()
    })
  }

  function createPairing() {
    if (!gatewayState.running) {
      throw new Error('请先启用并启动移动与远程网关')
    }
    const session = pairingManager.generateSession()
    const pairing = formatPairingView(session)
    emitChange()
    return pairing
  }

  function listDevices() {
    return deviceStore.listDevices()
  }

  function renameDevice(deviceId, name) {
    const clean = String(name ?? '').trim()
    if (!clean) {
      const err = new Error('设备名称不能为空')
      err.statusCode = 400
      throw err
    }
    const updated = deviceStore.renameDevice(deviceId, clean)
    if (!updated) {
      const err = new Error('设备不存在')
      err.statusCode = 404
      throw err
    }
    emitChange()
    return updated
  }

  function revokeDevice(deviceId) {
    const ok = deviceStore.removeDevice(deviceId)
    if (!ok) {
      const err = new Error('设备不存在')
      err.statusCode = 404
      throw err
    }
    emitChange()
    return { ok: true }
  }

  function revokeAllDevices() {
    const removed = deviceStore.clearAll()
    emitChange()
    return { ok: true, removed }
  }

  function startTunnel() {
    return enqueue(() => startTunnelUnlocked({ persistEnabled: true }))
  }

  function stopTunnel() {
    return enqueue(() => stopTunnelUnlocked({ persistDisabled: true }))
  }

  async function probeEdge() {
    const edgeProbe = await probeEdgeFn()
    lastEdgeProbe = edgeProbe
    emitChange()
    return { ok: true, edgeProbe }
  }

  function clearInstanceCookies(instanceKey) {
    for (const gw of activeGateways()) {
      gw.clearInstanceCookies(instanceKey)
    }
  }

  async function stop() {
    return enqueue(async () => {
      clearStateNotifyTimer()
      closeAllSseClients()
      closeAllNoticeWaiters({ unauthorized: false })
      await stopDiscoveryResponder()
      await tunnelManager.stop()
      await stopGateway()
      staticCompressCache.clear()
      deviceStore.flush()
      wsTickets.close()
      handoffTickets.close()
    })
  }

  return {
    start,
    stop,
    getStatus,
    applyConfig,
    createPairing,
    listDevices,
    renameDevice,
    revokeDevice,
    revokeAllDevices,
    startTunnel,
    stopTunnel,
    probeEdge,
    clearInstanceCookies,
    pushNotice,
    notifyStateChanged,
    // 仅供离线集成测试检查内部状态
    _getActiveSocketCount: (deviceId) => activeGateways().reduce((sum, gw) => sum + gw.getActiveSocketCount(deviceId), 0),
    _getRealtimeCounts: () => ({ sse: mobileSseClients.size, noticeWaiters: noticeWaiters.size }),
    _getDiscoveryPort: () => lanDiscovery.getBoundPort(),
    _hasTunnelToken: hasTunnelToken,
  }
}
