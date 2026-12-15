/**
 * 多端互通（同一用户下的设备联邦）—— 身份、用户码、HMAC 鉴权、局域网发现与对端客户端。
 *
 * 设计见 docs/federation.md。改之前先读这三条硬约束：
 *
 * 1. 用户密钥只在设备之间**线下**传递（复制 / 二维码），绝不经过网络。局域网是明文 HTTP，
 *    走网络传秘密等于广播；线上只出现 HMAC 签名，嗅探者拿不到能冒充设备的东西。
 * 2. 每台设备有自己的 deviceId。撤销按 deviceId 生效；密钥泄露只能靠轮换覆盖——
 *    撤销列表挡得住已知设备，挡不住被抄走的密钥。
 * 3. 设备间接口只挂在远程访问网关上（`/_dshx/fed/*`）。网关没开就没有暴露面；默认关闭。
 *
 * 模块边界：这里不 import remote-access.js / remote-gateway.js。远程访问控制器通过
 * options.federation 拿到本控制器，网关侧的 fed 分支和 UDP 发现应答都由它回调过来；
 * 反过来本模块只通过 netFetch 发请求，不依赖网关内部实现。
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import dgram from 'node:dgram'
import { existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs'
import http from 'node:http'
import { hostname as osHostname, networkInterfaces } from 'node:os'
// 注意：下面还要导出一个对外的 join()（加入用户），这里给 path.join 起别名，别被遮蔽
import { join as joinPath } from 'node:path'
import { writeJsonAtomicSync } from '../fs-utils.js'
import { netFetch } from '../proxy.js'
import { createSecretStore, isSecretEnvelope } from '../secret-store.js'

/** 身份文件：独立于 settings.json。密钥类内容与普通设置分开，坏一边不连累另一边。 */
export const FEDERATION_FILE = 'federation.json'
export const FEDERATION_KEY_FILE = 'federation-key'
/** 与 remote-access.js 的 LAN_DISCOVERY_PORT / LAN_DISCOVERY_MAGIC 同一条发现通道（用例里断言两边一致）。 */
export const FED_DISCOVERY_PORT = 41982
export const FED_DISCOVERY_MAGIC = 'DSHX_DISCOVER_V1'
export const FED_PREFIX = '/_dshx/fed/'
export const USER_CODE_PREFIX = 'dshx-fx-'
export const FED_HEADER = Object.freeze({
  device: 'x-dshx-fed-device',
  ts: 'x-dshx-fed-ts',
  nonce: 'x-dshx-fed-nonce',
  sig: 'x-dshx-fed-sig',
})

const SCHEMA = 1
const USER_ID_BYTES = 8
const SECRET_BYTES = 32
const MAX_PEERS = 32
const MAX_REVOKED = 64
const MAX_NAME_LEN = 64
const MAX_BODY_BYTES = 64 * 1024
/** 代理到 core 的请求体上限：启动项/插件操作都是小 JSON，留足余量但不做无上限缓冲。 */
const PROXY_MAX_BODY_BYTES = 4 * 1024 * 1024
/** 打开远端实例的一次性票据：够用户点一下，过期即失效，不落盘。 */
const OPEN_TICKET_TTL_MS = 60_000
const TS_WINDOW_MS = 120_000
const NONCE_TTL_MS = 5 * 60_000
const MAX_NONCE_ENTRIES = 4096
const FETCH_TIMEOUT_MS = 2500
const QUERY_INTERVAL_MS = 30_000
const POLL_INTERVAL_MS = 60_000
const POLL_MAX_PEERS = 4
const PEER_CACHE_MS = 5000
const RATE_WINDOW_MS = 60_000
const RATE_MAX_REQUESTS = 300
const RATE_MAX_ENTRIES = 512
const DEVICE_ID_RE = /^fdev_[0-9a-f]{12}$/i

/**
 * 允许跨设备代理的 core 路径。白名单而不是全放：core 的管理 API 里有安装/卸载、设置、
 * 打开本机文件这类操作，先只放开启动项与实例需要的三条链路。
 * 前缀匹配按 `/` 边界，避免 `/api/plugins-evil` 混进来。
 */
const CORE_PROXY_EXACT = new Set([
  '/api/state',
  '/api/start',
  '/api/stop',
  '/api/restart',
  '/api/launch',
  '/api/launch-presets',
  '/api/launch-presets/remove',
  '/api/launch-log',
])
const CORE_PROXY_PREFIXES = Object.freeze([
  '/api/versions',
  '/api/plugins',
  '/api/mcp',
  '/api/skills',
])

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])

/** core 代理白名单：路径必须落在这里，查询串另行拼接、不参与匹配。 */
export function isAllowedCoreProxyPath(path) {
  const clean = String(path || '')
  if (CORE_PROXY_EXACT.has(clean)) return true
  return CORE_PROXY_PREFIXES.some((prefix) => clean === prefix || clean.startsWith(`${prefix}/`))
}

const REPLY_PROOF_PREFIX = 'dshx-fed'

/* ------------------------------------------------------------------ 纯函数：编码与签名 */

function hmacHex(secret, text) {
  return createHmac('sha256', secret).update(text, 'utf8').digest('hex')
}

function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** 定长比较：长度不同直接 false，避免 timingSafeEqual 抛异常。 */
function constantTimeEqualHex(a, b) {
  const left = Buffer.from(String(a || ''), 'utf8')
  const right = Buffer.from(String(b || ''), 'utf8')
  return left.byteLength === right.byteLength && timingSafeEqual(left, right)
}

/** 新设备身份：userId 是「同一用户」的稳定标识，deviceId 是这台机器的标识。 */
export function createDeviceIdentity() {
  return {
    userId: randomBytes(USER_ID_BYTES).toString('hex'),
    deviceId: `fdev_${randomBytes(6).toString('hex')}`,
    secret: randomBytes(SECRET_BYTES),
  }
}

/**
 * 用户码：`dshx-fx-` + base64url(userId ‖ secret)。
 * 不用 base32 自己写表：Node 原生 base64url 足够短（40 字节 → 54 字符），复制和二维码都够用。
 */
export function encodeUserCode({ userId, secret }) {
  const uid = Buffer.from(String(userId || ''), 'hex')
  if (uid.length !== USER_ID_BYTES) throw new Error('用户 ID 格式不对')
  const key = Buffer.isBuffer(secret) ? secret : Buffer.from(String(secret || ''), 'hex')
  if (key.length !== SECRET_BYTES) throw new Error('用户密钥格式不对')
  return `${USER_CODE_PREFIX}${Buffer.concat([uid, key]).toString('base64url')}`
}

/** 解析用户码；任何长度 / 前缀 / base64 问题都抛同一条中文错误，别把细节当提示。 */
export function decodeUserCode(code) {
  const text = String(code ?? '').trim()
  if (!text.startsWith(USER_CODE_PREFIX)) throw new Error('用户码格式不对，应以 dshx-fx- 开头')
  const raw = text.slice(USER_CODE_PREFIX.length)
  if (!/^[A-Za-z0-9_-]+$/.test(raw)) throw new Error('用户码格式不对')
  let bytes
  try {
    bytes = Buffer.from(raw, 'base64url')
  } catch {
    throw new Error('用户码格式不对')
  }
  if (bytes.length !== USER_ID_BYTES + SECRET_BYTES) throw new Error('用户码长度不对')
  return {
    userId: bytes.subarray(0, USER_ID_BYTES).toString('hex'),
    secret: bytes.subarray(USER_ID_BYTES).toString('hex'),
  }
}

/** 签名串固定六段、换行分隔；body 用 SHA-256 hex，GET 传空串。改格式等于改协议，两边必须同版本。 */
export function fedRequestSignature({ secret, deviceId, method, path, ts, nonce, bodyHash = '' }) {
  const canonical = [
    String(method || '').toUpperCase(),
    String(path || ''),
    String(ts),
    String(nonce),
    String(deviceId),
    String(bodyHash || ''),
  ].join('\n')
  return hmacHex(secret, canonical)
}

/** 生成一组请求头：时间戳与 nonce 都现场生成，调用方不要复用。 */
export function signFedRequest({ secret, deviceId, method, path, body = '', ts = Date.now(), nonce = randomBytes(8).toString('hex') }) {
  const bodyHash = sha256Hex(String(body ?? ''))
  return {
    [FED_HEADER.device]: String(deviceId),
    [FED_HEADER.ts]: String(ts),
    [FED_HEADER.nonce]: String(nonce),
    [FED_HEADER.sig]: fedRequestSignature({ secret, deviceId, method, path, ts, nonce, bodyHash }),
  }
}

/**
 * 校验签名。返回 `{ ok, code }` 而不是抛异常：网关侧要把「缺头 / 时钟偏移 / 重放 / 签名错」
 * 分开记账，但对外都只回一个 403，不告诉对方差在哪。
 *
 * @param {object} input
 * @param {string|Buffer} input.secret
 * @param {string} input.method
 * @param {string} input.path  pathname + search（查询参数也进签名，防半路改 key）
 * @param {object} input.headers
 * @param {string} [input.bodyHash]
 * @param {number} [input.now]
 * @param {Map<string, number>} [input.seenNonces] 键 `deviceId|nonce` → 过期时间（毫秒）
 * @param {Set<string>} [input.revoked]
 */
export function verifyFedRequest({
  secret,
  method,
  path,
  headers,
  bodyHash = '',
  now = Date.now(),
  seenNonces = new Map(),
  revoked = new Set(),
  tsWindowMs = TS_WINDOW_MS,
}) {
  const rawDevice = headers?.[FED_HEADER.device]
  const rawTs = headers?.[FED_HEADER.ts]
  const rawNonce = headers?.[FED_HEADER.nonce]
  const rawSig = headers?.[FED_HEADER.sig]
  const deviceId = String(Array.isArray(rawDevice) ? rawDevice[0] : rawDevice || '').trim()
  const tsText = String(Array.isArray(rawTs) ? rawTs[0] : rawTs || '').trim()
  const nonce = String(Array.isArray(rawNonce) ? rawNonce[0] : rawNonce || '').trim()
  const sig = String(Array.isArray(rawSig) ? rawSig[0] : rawSig || '').trim()
  if (!deviceId || !tsText || !nonce || !sig) return { ok: false, code: 'missing-headers' }
  if (!DEVICE_ID_RE.test(deviceId)) return { ok: false, code: 'bad-device' }
  if (revoked && revoked.has(deviceId)) return { ok: false, code: 'revoked' }
  if (!/^[0-9]{10,16}$/.test(tsText)) return { ok: false, code: 'bad-ts' }
  const ts = Number(tsText)
  if (!Number.isFinite(ts) || Math.abs(Number(now) - ts) > tsWindowMs) return { ok: false, code: 'bad-ts' }
  if (!/^[0-9a-f]{8,64}$/i.test(nonce)) return { ok: false, code: 'bad-nonce' }
  if (!/^[0-9a-f]{64}$/i.test(sig)) return { ok: false, code: 'bad-signature' }

  const nonceKey = `${deviceId}|${nonce}`
  const seenUntil = seenNonces.get(nonceKey)
  if (seenUntil && seenUntil > now) return { ok: false, code: 'replay' }

  const expected = fedRequestSignature({ secret, deviceId, method, path, ts, nonce, bodyHash })
  if (!constantTimeEqualHex(expected, sig.toLowerCase())) return { ok: false, code: 'bad-signature' }

  // 验过才记 nonce：伪造包不能把表灌满
  seenNonces.set(nonceKey, Number(now) + NONCE_TTL_MS)
  return { ok: true, code: 'ok', deviceId }
}

/* ------------------------------------------------------------------ 局域网发现包 */

export function buildFedDiscoveryReply({ secret, deviceId, nonce, name = '', version = '', port = 0, lanUrl = '' }) {
  const cleanNonce = String(nonce || '').slice(0, 32)
  return {
    magic: FED_DISCOVERY_MAGIC,
    type: 'fed-reply',
    nonce: cleanNonce,
    deviceId: String(deviceId || ''),
    name: String(name || '').slice(0, MAX_NAME_LEN),
    version: String(version || ''),
    port: Number.isInteger(port) ? port : 0,
    lanUrl: String(lanUrl || ''),
    proof: hmacHex(secret, `${REPLY_PROOF_PREFIX}|${deviceId}|${cleanNonce}`),
  }
}

/** 同用户证明：应答方用共享密钥对 deviceId+nonce 签名。验不过说明不是同一用户（或密钥已轮换）。 */
export function verifyFedDiscoveryReply({ secret, payload, nonce }) {
  if (!payload || payload.magic !== FED_DISCOVERY_MAGIC || payload.type !== 'fed-reply') return false
  const cleanNonce = String(nonce ?? payload.nonce ?? '').slice(0, 32)
  if (!cleanNonce || String(payload.nonce || '') !== cleanNonce) return false
  const deviceId = String(payload.deviceId || '')
  if (!DEVICE_ID_RE.test(deviceId)) return false
  const expected = hmacHex(secret, `${REPLY_PROOF_PREFIX}|${deviceId}|${cleanNonce}`)
  return constantTimeEqualHex(expected, String(payload.proof || '').toLowerCase())
}

/* ------------------------------------------------------------------ 工具 */

function cleanName(value, fallback = '') {
  const text = String(value ?? '').replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ').trim().slice(0, MAX_NAME_LEN)
  return text || fallback
}

function normalizeBaseUrl(value) {
  const text = String(value ?? '').trim()
  if (!text) throw new Error('地址不能为空')
  const withProto = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`
  let parsed
  try {
    parsed = new URL(withProto)
  } catch {
    throw new Error('地址格式不对，需要 http:// 或 https:// 开头的地址')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('地址只支持 http:// 或 https://')
  }
  if (parsed.username || parsed.password || parsed.hash) {
    throw new Error('地址不能带账号密码或 # 片段')
  }
  return parsed.origin
}

function isoNow(now) {
  return new Date(Number(now) || Date.now()).toISOString()
}

/** 从 netmask 算 IPv4 定向广播地址；算不出来就跳过（不同网段的 255.255.255.255 也能兜底）。 */
function ipv4Broadcast(address, netmask) {
  const toInt = (ip) => ip.split('.').reduce((acc, part) => (acc << 8) + (Number(part) & 255), 0) >>> 0
  const parts = [address, netmask]
  if (!parts.every((ip) => /^\d{1,3}(\.\d{1,3}){3}$/.test(String(ip || '')))) return ''
  const ip = toInt(address)
  const mask = toInt(netmask)
  const broadcast = ((ip & mask) | (~mask >>> 0)) >>> 0
  return [24, 16, 8, 0].map((shift) => (broadcast >>> shift) & 255).join('.')
}

function broadcastTargets() {
  const out = new Set(['255.255.255.255'])
  let ifaces = {}
  try {
    ifaces = networkInterfaces() || {}
  } catch {
    return [...out]
  }
  for (const list of Object.values(ifaces)) {
    for (const item of list || []) {
      const family = item?.family
      if (family !== 'IPv4' && family !== 4) continue
      if (item.internal) continue
      const address = String(item.address || '')
      const netmask = String(item.netmask || '')
      const broadcast = ipv4Broadcast(address, netmask)
      if (broadcast && broadcast !== address) out.add(broadcast)
    }
  }
  return [...out]
}

function sanitizeInstance(inst) {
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
    startedAt: Number.isFinite(inst?.startedAt) ? inst.startedAt : null,
    target: inst?.target ?? 'local',
  }
}

function sanitizeLaunch(launch) {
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

function replyJson(res, status, payload) {
  if (res.writableEnded || res.headersSent) return
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'no-store',
  })
  res.end(body)
}

async function readBodyText(req, limit = MAX_BODY_BYTES) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buf.length
    if (size > limit) throw Object.assign(new Error('请求体过大'), { statusCode: 413 })
    chunks.push(buf)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/* ------------------------------------------------------------------ 控制器 */

/**
 * @param {object} options
 * @param {string} options.appDir 持久化目录（通常是 APP_DIR）
 * @param {() => { hostName?: string, version?: string }} [options.getHostInfo]
 * @param {() => Array<object>} [options.getInstances]
 * @param {() => Array<object>} [options.getLaunches]
 * @param {(params: object) => Promise<object>} [options.startLaunch]
 * @param {(params: object) => Promise<void>} [options.stopInstance]
 * @param {(params: object) => Promise<object>} [options.restartInstance]
 * @param {(params: { key?: string, limit: number }) => (Array<string> | Promise<Array<string>>)} [options.getLogs]
 * @param {(message: string) => void} [options.onLog]
 * @param {() => void} [options.onChange]
 * @param {number|false} [options.discoveryPort] UDP 发现端口（默认 41982；false/负数禁用）
 * @param {Function} [options.fetchImpl] 测试注入
 * @param {() => number} [options.now]
 * @param {(() => { port: number, token?: string } | null)} [options.getCoreTarget]
 *   本机 core 管理端口与 launch token：`/_dshx/fed/proxy/*` 用它把请求转给 core。
 *   不提供时 fed 代理返回 503（例如 core 还没起来）。
 */
export function createFederationController({
  appDir,
  getHostInfo = () => ({}),
  getInstances = () => [],
  getLaunches = () => [],
  startLaunch = async () => { throw new Error('当前环境未提供启动能力') },
  stopInstance = async () => { throw new Error('当前环境未提供停止能力') },
  restartInstance = async () => { throw new Error('当前环境未提供重启能力') },
  getLogs = () => [],
  onLog = () => {},
  onChange = () => {},
  discoveryPort = FED_DISCOVERY_PORT,
  fetchImpl = netFetch,
  now = () => Date.now(),
  queryIntervalMs = QUERY_INTERVAL_MS,
  pollIntervalMs = POLL_INTERVAL_MS,
  fetchTimeoutMs = FETCH_TIMEOUT_MS,
  getCoreTarget = null,
} = {}) {
  if (!appDir) throw new Error('createFederationController 需要 appDir')
  const file = joinPath(appDir, FEDERATION_FILE)
  // 用本地密钥文件 + AES-GCM，不走 Windows DPAPI：发现循环每 30 秒碰一次密钥，
  // 每次起 PowerShell 会把事件循环拖住（和隧道 token 用同一条理由）。
  const secretStore = createSecretStore({ keyFile: joinPath(appDir, FEDERATION_KEY_FILE), forceFileKey: true })

  /** @type {null | {schema:number,enabled:boolean,userId:string,deviceId:string,deviceName:string,secret:string,createdAt:string,rotatedAt:string,revoked:Array<{deviceId:string,at:string}>,peers:Array<object>}} */
  let identity = null
  let secretPlain = ''
  const seenNonces = new Map()
  const pendingNonces = new Map()
  /** 一次性打开票据：ticket → { deviceId, instanceKey, expiresAt }。只在内存里，重启即作废。 */
  const openTickets = new Map()
  const peerCache = new Map()
  let overviewCache = null
  const peerInflight = new Map()
  const rateBuckets = new Map()
  let discoverySocket = null
  let queryTimer = null
  let pollTimer = null
  let persistTimer = null
  let persistPending = false
  let pollCursor = 0

  if (!existsSync(appDir)) mkdirSync(appDir, { recursive: true })

  /* ------------------------------------------------ 身份读写 */

  function hostVersion() {
    return String(getHostInfo()?.version || '')
  }

  function defaultDeviceName() {
    return cleanName(getHostInfo()?.hostName, cleanName(osHostname(), 'DSH-X'))
  }

  function normalizePeer(raw) {
    const deviceId = String(raw?.deviceId || '').trim()
    if (!DEVICE_ID_RE.test(deviceId)) return null
    const urls = raw?.urls && typeof raw.urls === 'object' ? raw.urls : {}
    const cleanUrls = {}
    for (const key of ['lan', 'custom', 'tunnel', 'manual']) {
      try {
        const value = String(urls?.[key] || '').trim()
        if (value) cleanUrls[key] = normalizeBaseUrl(value)
      } catch { /* 坏地址只丢这一条链路 */ }
    }
    const lastSeenAt = Number(raw?.lastSeenAt)
    return {
      deviceId,
      name: cleanName(raw?.name, ''),
      version: String(raw?.version || ''),
      urls: cleanUrls,
      lastSeenAt: Number.isFinite(lastSeenAt) && lastSeenAt > 0 ? lastSeenAt : 0,
    }
  }

  function normalizeIdentity(raw) {
    if (!raw || typeof raw !== 'object') return null
    const userId = String(raw.userId || '').trim()
    const deviceId = String(raw.deviceId || '').trim()
    const envelope = String(raw.secret || '').trim()
    if (!/^[0-9a-f]{16}$/i.test(userId)) return null
    if (!DEVICE_ID_RE.test(deviceId)) return null
    if (!isSecretEnvelope(envelope)) return null
    const revoked = Array.isArray(raw.revoked)
      ? raw.revoked
        .map((item) => ({ deviceId: String(item?.deviceId || ''), at: String(item?.at || '') }))
        .filter((item) => DEVICE_ID_RE.test(item.deviceId))
        .slice(0, MAX_REVOKED)
      : []
    const peers = Array.isArray(raw.peers)
      ? raw.peers.map(normalizePeer).filter(Boolean).slice(0, MAX_PEERS)
      : []
    return {
      schema: SCHEMA,
      enabled: raw.enabled === true,
      userId: userId.toLowerCase(),
      deviceId: deviceId.toLowerCase(),
      deviceName: cleanName(raw.deviceName, defaultDeviceName()),
      secret: envelope,
      createdAt: String(raw.createdAt || ''),
      rotatedAt: String(raw.rotatedAt || ''),
      revoked,
      peers,
    }
  }

  function load() {
    if (!existsSync(file)) return
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      const normalized = normalizeIdentity(parsed)
      if (!normalized) {
        onLog('多端互通身份文件无法识别，已按未加入处理（原文件保留）')
        return
      }
      identity = normalized
      secretPlain = secretStore.reveal(normalized.secret)
    } catch (error) {
      onLog(`多端互通身份读取失败：${error instanceof Error ? error.message : error}`)
      identity = null
      secretPlain = ''
    }
  }

  function persistNow() {
    if (!identity) return
    try {
      writeJsonAtomicSync(file, identity, { mode: 0o600 })
    } catch (error) {
      onLog(`多端互通身份写入失败：${error instanceof Error ? error.message : error}`)
    }
  }

  /** 发现回包会频繁更新 lastSeenAt：落盘合并成 3 秒一次，别让 UDP 噪声变成磁盘写入。 */
  function schedulePersist() {
    persistPending = true
    if (persistTimer) return
    persistTimer = setTimeout(() => {
      persistTimer = null
      if (!persistPending) return
      persistPending = false
      persistNow()
    }, 3000)
    persistTimer.unref?.()
  }

  function revokedSet() {
    return new Set((identity?.revoked || []).map((item) => item.deviceId))
  }

  function createIdentityFrom({ userId, secret } = {}) {
    const fresh = createDeviceIdentity()
    const key = secret ? Buffer.from(secret, 'hex') : fresh.secret
    const envelope = secretStore.protect(key.toString('hex'))
    return {
      schema: SCHEMA,
      enabled: true,
      userId: userId || fresh.userId,
      deviceId: fresh.deviceId,
      deviceName: defaultDeviceName(),
      secret: envelope,
      createdAt: isoNow(now()),
      rotatedAt: '',
      revoked: [],
      peers: [],
    }
  }

  function deviceSummaries() {
    return (identity?.peers || []).map((peer) => ({
      deviceId: peer.deviceId,
      name: peer.name,
      version: peer.version,
      urls: { ...peer.urls },
      lastSeenAt: peer.lastSeenAt,
    }))
  }

  /* ------------------------------------------------ 本地 API 数据 */

  function getIdentityView() {
    if (!identity) {
      return {
        enabled: false,
        hasIdentity: false,
        deviceId: '',
        deviceName: cleanName(osHostname(), 'DSH-X'),
        userId: '',
        code: '',
        qrSvg: '',
        createdAt: '',
        rotatedAt: '',
        peers: [],
      }
    }
    const code = encodeUserCode({ userId: identity.userId, secret: secretPlain })
    return {
      enabled: identity.enabled,
      hasIdentity: true,
      deviceId: identity.deviceId,
      deviceName: identity.deviceName,
      userId: identity.userId,
      code,
      createdAt: identity.createdAt,
      rotatedAt: identity.rotatedAt,
      peers: deviceSummaries(),
    }
  }

  /**
   * 管理页要二维码时按需加载 qrcode：server.js 冷导入不能把二维码模块拉进来
   * （test/server-lazy-perf.test.mjs 会盯着），所以这里用动态 import。
   */
  async function getIdentityViewWithQr() {
    const view = getIdentityView()
    if (!view.code) return { ...view, qrSvg: '' }
    const { renderQrSvg } = await import('../qrcode.js')
    return { ...view, qrSvg: renderQrSvg(view.code, { size: 200, margin: 2 }) }
  }

  function enable() {
    if (!identity) {
      identity = createIdentityFrom()
      secretPlain = secretStore.reveal(identity.secret)
    }
    identity.enabled = true
    persistNow()
    start()
    onChange()
    onLog(`多端互通已开启（本机 ${identity.deviceName}）`)
    return getIdentityView()
  }

  function disable() {
    if (!identity) return getIdentityView()
    identity.enabled = false
    persistNow()
    stop()
    onChange()
    onLog('多端互通已关闭（身份与设备列表保留）')
    return getIdentityView()
  }

  function join({ code, deviceName } = {}) {
    const parsed = decodeUserCode(code)
    if (identity && identity.userId !== parsed.userId) {
      throw new Error('这台机器已经加入了另一组用户；先退出再加入新的用户码')
    }
    if (!identity) {
      identity = createIdentityFrom(parsed)
      identity.deviceName = cleanName(deviceName, identity.deviceName)
      secretPlain = secretStore.reveal(identity.secret)
    } else {
      identity.secret = secretStore.protect(parsed.secret)
      secretPlain = parsed.secret
      identity.enabled = true
      if (deviceName) identity.deviceName = cleanName(deviceName, identity.deviceName)
    }
    persistNow()
    start()
    onChange()
    onLog('已加入同一用户的多端互通')
    return getIdentityView()
  }

  function leave() {
    stop()
    identity = null
    secretPlain = ''
    peerCache.clear()
    try {
      // 直接删：退出是用户意图，不留备份（备份里同样有密钥）
      if (existsSync(file)) unlinkSync(file)
    } catch { /* 删除失败也不阻塞退出：内存里已经重置 */ }
    onChange()
    onLog('已退出多端互通')
    return getIdentityView()
  }

  function rotate() {
    if (!identity) throw new Error('还没有加入多端互通')
    const fresh = randomBytes(SECRET_BYTES).toString('hex')
    identity.secret = secretStore.protect(fresh)
    secretPlain = fresh
    identity.rotatedAt = isoNow(now())
    persistNow()
    stop()
    start()
    onChange()
    onLog('用户码已轮换：其他设备需要用新用户码重新加入')
    return getIdentityView()
  }

  function setDeviceName(name) {
    if (!identity) throw new Error('还没有加入多端互通')
    const clean = cleanName(name)
    if (!clean) throw new Error('设备名称不能为空')
    identity.deviceName = clean
    persistNow()
    onChange()
    return getIdentityView()
  }

  function revoke(deviceId) {
    if (!identity) throw new Error('还没有加入多端互通')
    const id = String(deviceId || '').trim().toLowerCase()
    if (!DEVICE_ID_RE.test(id)) throw new Error('设备 ID 格式不对')
    if (!identity.revoked.some((item) => item.deviceId === id)) {
      identity.revoked.unshift({ deviceId: id, at: isoNow(now()) })
      identity.revoked = identity.revoked.slice(0, MAX_REVOKED)
    }
    identity.peers = identity.peers.filter((peer) => peer.deviceId !== id)
    peerCache.delete(id)
    overviewCache = null
    persistNow()
    onChange()
    onLog(`已撤销设备 ${id}`)
    return getIdentityView()
  }

  /* ------------------------------------------------ 对端请求 */

  function findPeer(deviceId) {
    const id = String(deviceId || '').trim().toLowerCase()
    return identity?.peers.find((peer) => peer.deviceId === id) || null
  }

  function peerBases(peer) {
    const seen = new Set()
    const out = []
    for (const key of ['active', 'lan', 'custom', 'tunnel', 'manual']) {
      const base = key === 'active' ? peer.activeUrl : peer.urls?.[key]
      if (!base || seen.has(base)) continue
      seen.add(base)
      out.push(base)
    }
    return out
  }

  async function callBase(base, path, { method = 'GET', body = '' } = {}) {
    const headers = signFedRequest({
      secret: secretPlain,
      deviceId: identity.deviceId,
      method,
      path,
      body,
      ts: now(),
    })
    const res = await fetchImpl(`${base}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...headers },
      ...(method === 'GET' || method === 'HEAD' ? {} : { body }),
      signal: AbortSignal.timeout(fetchTimeoutMs),
    })
    const text = await res.text()
    let data = {}
    try {
      data = text ? JSON.parse(text) : {}
    } catch {
      data = {}
    }
    if (!res.ok) {
      const error = new Error(String(data?.error || `HTTP ${res.status}`))
      error.statusCode = res.status
      throw error
    }
    return data
  }

  /** 依次尝试对端的各条链路；成功的那条记成 activeUrl，下次优先。 */
  async function callPeer(peer, path, options = {}) {
    if (!identity?.enabled) throw new Error('多端互通未开启')
    const bases = peerBases(peer)
    if (!bases.length) throw new Error('这条设备记录还没有可用地址')
    let lastError = null
    for (const base of bases) {
      try {
        const data = await callBase(base, path, options)
        if (peer.activeUrl !== base) peer.activeUrl = base
        peer.lastSeenAt = now()
        if (data?.version) peer.version = String(data.version)
        if (data?.deviceName) peer.name = cleanName(data.deviceName, peer.name)
        schedulePersist()
        return data
      } catch (error) {
        lastError = error
      }
    }
    throw lastError || new Error('连接对端失败')
  }

  function cachePeer(deviceId, data) {
    peerCache.set(deviceId, { at: now(), data })
    return data
  }

  async function describePeer(peer, { refresh = false } = {}) {
    const cached = peerCache.get(peer.deviceId)
    if (!refresh && cached && now() - cached.at < PEER_CACHE_MS) return cached.data
    const inflight = peerInflight.get(peer.deviceId)
    if (inflight) return inflight
    const task = (async () => {
      try {
        const info = await callPeer(peer, `${FED_PREFIX}info`)
        return cachePeer(peer.deviceId, {
          deviceId: peer.deviceId,
          name: peer.name || cleanName(info?.deviceName, ''),
          version: String(info?.version || peer.version || ''),
          online: true,
          error: '',
          lastSeenAt: peer.lastSeenAt || 0,
          urls: { ...peer.urls },
          activeUrl: peer.activeUrl || '',
          capabilities: info?.capabilities || {},
          counts: info?.counts || null,
        })
      } catch (error) {
        return cachePeer(peer.deviceId, {
          deviceId: peer.deviceId,
          name: peer.name || '',
          version: peer.version || '',
          online: false,
          error: error instanceof Error ? error.message : String(error),
          lastSeenAt: peer.lastSeenAt || 0,
          urls: { ...peer.urls },
          activeUrl: peer.activeUrl || '',
          capabilities: {},
          counts: null,
        })
      } finally {
        peerInflight.delete(peer.deviceId)
      }
    })()
    peerInflight.set(peer.deviceId, task)
    return task
  }

  async function getState({ refresh = false } = {}) {
    if (!identity) {
      return { enabled: false, self: null, devices: [], updatedAt: now() }
    }
    const devices = await Promise.all(identity.peers.map((peer) => describePeer(peer, { refresh })))
    return {
      enabled: identity.enabled,
      self: {
        deviceId: identity.deviceId,
        deviceName: identity.deviceName,
        userId: identity.userId,
        version: hostVersion(),
      },
      devices,
      updatedAt: now(),
    }
  }

  /**
   * 首页启动项列表用：把各对端 core 的 `/api/state` 收成一份只读快照。
   *
   * 为什么在服务端聚合而不是页面逐台拉：页面要跟着状态推送频繁重绘，逐台拉会把
   * N 个设备的请求、失败重试和字段裁剪全压到渲染线程；这里 8 秒缓存一次，
   * 页面只认一个 JSON。字段只留启动项与实例的关键列，路径与 token 不出对端。
   */
  async function getOverview({ refresh = false } = {}) {
    if (!identity) return { enabled: false, devices: [], updatedAt: now() }
    const stamp = now()
    if (!refresh && overviewCache && stamp - overviewCache.at < 8000) return overviewCache.data
    const devices = await Promise.all(identity.peers.map(async (peer) => {
      const base = {
        deviceId: peer.deviceId,
        name: peer.name || '',
        version: peer.version || '',
        online: false,
        error: '',
        launches: [],
        instances: [],
      }
      try {
        const state = await peerCore(peer.deviceId, '/api/state')
        return {
          ...base,
          online: true,
          launches: (Array.isArray(state?.launchPresets) ? state.launchPresets : []).map((preset) => ({
            id: String(preset?.id || ''),
            name: String(preset?.name || ''),
            version: String(preset?.version || ''),
            profile: String(preset?.profile || ''),
            autoLaunch: Boolean(preset?.autoLaunch),
          })),
          instances: (Array.isArray(state?.instances) ? state.instances : []).map((inst) => ({
            // core /api/state 里实例键叫 remoteKey（instance-link 的稳定标识），fed 的启停/日志都用它
            key: String(inst?.key || inst?.remoteKey || ''),
            version: String(inst?.version || ''),
            profile: String(inst?.profile || ''),
            status: String(inst?.status || ''),
            ready: Boolean(inst?.ready),
          })),
        }
      } catch (error) {
        return {
          ...base,
          name: peer.name || '',
          error: error instanceof Error ? error.message : String(error),
        }
      }
    }))
    const data = { enabled: identity.enabled, devices, updatedAt: stamp }
    overviewCache = { at: stamp, data }
    return data
  }

  async function addPeer(url) {
    if (!identity) throw new Error('还没有加入多端互通')
    const base = normalizeBaseUrl(url)
    const info = await callBase(base, `${FED_PREFIX}info`)
    const deviceId = String(info?.deviceId || '').toLowerCase()
    if (!DEVICE_ID_RE.test(deviceId)) throw new Error('对端没有返回有效的设备 ID（可能不是同一用户或版本太旧）')
    if (deviceId === identity.deviceId) throw new Error('这是本机的地址')
    if (identity.revoked.some((item) => item.deviceId === deviceId)) {
      throw new Error('这台设备已被撤销；先解除撤销再添加（或换一个用户码）')
    }
    let peer = findPeer(deviceId)
    if (!peer) {
      if (identity.peers.length >= MAX_PEERS) throw new Error('设备数量已达上限')
      peer = { deviceId, name: '', version: '', urls: {}, lastSeenAt: 0 }
      identity.peers.push(peer)
    }
    peer.urls.manual = base
    peer.name = cleanName(info?.deviceName, peer.name)
    peer.version = String(info?.version || peer.version || '')
    peer.lastSeenAt = now()
    overviewCache = null
    persistNow()
    onChange()
    const described = await describePeer(peer, { refresh: true })
    return described
  }

  async function peerState(deviceId, { refresh = true } = {}) {
    const peer = findPeer(deviceId)
    if (!peer) throw new Error('设备不存在')
    return cachePeer(peer.deviceId, await callPeer(peer, `${FED_PREFIX}state`))
  }

  async function peerAction(deviceId, action, payload = {}) {
    const peer = findPeer(deviceId)
    if (!peer) throw new Error('设备不存在')
    if (!['start', 'stop', 'restart'].includes(action)) throw new Error('不支持的操作')
    const body = JSON.stringify({
      ...(payload.launchId ? { launchId: String(payload.launchId) } : {}),
      ...(payload.key ? { key: String(payload.key) } : {}),
      ...(payload.version ? { version: String(payload.version) } : {}),
      ...(payload.profile ? { profile: String(payload.profile) } : {}),
    })
    const data = await callPeer(peer, `${FED_PREFIX}${action}`, { method: 'POST', body })
    peerCache.delete(peer.deviceId)
    overviewCache = null
    onChange()
    return data
  }

  async function peerLogs(deviceId, { key = '', limit = 200 } = {}) {
    const peer = findPeer(deviceId)
    if (!peer) throw new Error('设备不存在')
    const safeLimit = Math.max(1, Math.min(500, Number(limit) || 200))
    const query = new URLSearchParams({ key: String(key || ''), limit: String(safeLimit) })
    return callPeer(peer, `${FED_PREFIX}logs?${query.toString()}`)
  }

  /**
   * 调对端 core 的 `/api/*`（经对端网关验签后代理）。P2 的启动项/实例页走这条：
   * 返回 core 原样 JSON，不再把字段翻译成 fed 自己的一套。
   */
  async function peerCore(deviceId, corePath, { method = 'GET', body = '' } = {}) {
    const peer = findPeer(deviceId)
    if (!peer) throw new Error('设备不存在')
    const clean = String(corePath || '')
    if (!clean.startsWith('/api/')) throw new Error('只支持代理 core 的 /api/ 路径')
    return callPeer(peer, `${FED_PREFIX}proxy${clean}`, { method, body })
  }

  /** 本机要打开远端实例：向对端要一张一次性票据（60 秒、一次有效）。 */
  async function peerOpenTicket(deviceId, instanceKey) {
    const peer = findPeer(deviceId)
    if (!peer) throw new Error('设备不存在')
    const key = String(instanceKey || '').trim()
    if (!key) throw new Error('缺少实例 ID')
    return callPeer(peer, `${FED_PREFIX}open-ticket`, {
      method: 'POST',
      body: JSON.stringify({ key }),
    })
  }

  async function refreshPeer(deviceId) {
    const peer = findPeer(deviceId)
    if (!peer) throw new Error('设备不存在')
    peerCache.delete(peer.deviceId)
    return describePeer(peer, { refresh: true })
  }

  /* ------------------------------------------------ 网关侧：fed 接口 */

  function allowRate(ip) {
    const key = String(ip || 'unknown')
    const t = now()
    const bucket = rateBuckets.get(key)
    if (!bucket || t - bucket.start >= RATE_WINDOW_MS) {
      if (rateBuckets.size >= RATE_MAX_ENTRIES && !rateBuckets.has(key)) rateBuckets.clear()
      rateBuckets.set(key, { start: t, count: 1 })
      return true
    }
    bucket.count += 1
    return bucket.count <= RATE_MAX_REQUESTS
  }

  function pruneNonces() {
    if (seenNonces.size <= MAX_NONCE_ENTRIES) return
    const t = now()
    for (const [key, expiry] of seenNonces) {
      if (expiry <= t) seenNonces.delete(key)
    }
    if (seenNonces.size > MAX_NONCE_ENTRIES) seenNonces.clear()
  }

  function discoveryReply({ nonce, port = 0, lanUrl = '' } = {}) {
    if (!identity?.enabled) return null
    return buildFedDiscoveryReply({
      secret: secretPlain,
      deviceId: identity.deviceId,
      nonce,
      name: identity.deviceName,
      version: hostVersion(),
      port,
      lanUrl,
    })
  }

  /** 一次性打开票据：只在本机内存，重启即失效；对端拿 ticket 换设备 Cookie 后 303 到实例页。 */
  function issueOpenTicket({ deviceId, instanceKey }) {
    const stamp = now()
    for (const [key, value] of openTickets) {
      if (value.expiresAt <= stamp) openTickets.delete(key)
    }
    if (openTickets.size > 512) openTickets.clear()
    const ticket = randomBytes(24).toString('hex')
    openTickets.set(ticket, { deviceId, instanceKey, expiresAt: stamp + OPEN_TICKET_TTL_MS })
    return ticket
  }

  /** 兑换即删除：同一个链接第二次打开直接失效。 */
  function consumeOpenTicket(ticket) {
    const clean = String(ticket || '').trim()
    if (!clean) return null
    const record = openTickets.get(clean)
    if (!record) return null
    openTickets.delete(clean)
    if (record.expiresAt <= now()) return null
    return record
  }

  function touchPeerFromRequest(deviceId) {
    const peer = findPeer(deviceId)
    if (!peer) return
    peer.lastSeenAt = now()
    schedulePersist()
  }

  /**
   * 验签后的请求转发给本机 core（`127.0.0.1:<管理端口>`）。
   *
   * 为什么走 core 的现成 `/api/*` 而不是在 fed 里再实现一套：启动项、实例、版本、插件
   * 这些语义 core 已经有了，页面也在用；代理过去只差一次 Bearer token 与 Host/Origin 改写。
   * 复用 `proxyDesktopAppRequest` 验证过的头部口径：Host/Origin 指回环、带 launch token、
   * 标 `x-dshx-remote-app`（core 据此拦掉远端不该做的操作）。
   */
  function proxyCoreRequest(req, res, { method, pathname, url, bodyText, deviceId, publicOrigin }) {
    const corePath = pathname.slice(`${FED_PREFIX}proxy`.length) || '/'
    if (!isAllowedCoreProxyPath(corePath)) {
      replyJson(res, 404, { ok: false, error: 'core_path_not_allowed' })
      return true
    }
    const target = typeof getCoreTarget === 'function' ? getCoreTarget() : null
    const port = Number(target?.port)
    const token = String(target?.token || '')
    if (!Number.isInteger(port) || port <= 0 || port > 65535) {
      replyJson(res, 503, { ok: false, error: 'core_not_ready' })
      return true
    }

    const upstreamHeaders = {}
    for (const [rawKey, rawVal] of Object.entries(req.headers || {})) {
      if (rawVal === undefined) continue
      const key = rawKey.toLowerCase()
      if (HOP_BY_HOP_HEADERS.has(key)) continue
      if (key === 'cookie' || key === 'authorization' || key === 'host' || key === 'origin' || key === 'referer') continue
      if (key === 'content-length' || key.startsWith('x-dshx-fed-')) continue
      upstreamHeaders[key] = rawVal
    }
    upstreamHeaders.host = `127.0.0.1:${port}`
    upstreamHeaders.origin = `http://127.0.0.1:${port}`
    if (token) upstreamHeaders.authorization = `Bearer ${token}`
    upstreamHeaders['x-dshx-remote-app'] = '1'
    upstreamHeaders['x-dshx-remote-device-id'] = String(deviceId || '')
    if (publicOrigin) upstreamHeaders['x-dshx-remote-origin'] = String(publicOrigin)

    const payload = Buffer.from(String(bodyText || ''), 'utf8')
    if (payload.length) upstreamHeaders['content-length'] = String(payload.length)
    const upstreamPath = `${corePath}${url?.search || ''}`

    const upReq = http.request({
      hostname: '127.0.0.1',
      port,
      method,
      path: upstreamPath,
      headers: upstreamHeaders,
    }, (upRes) => {
      const outHeaders = {}
      for (const [rawKey, rawVal] of Object.entries(upRes.headers || {})) {
        if (rawVal === undefined) continue
        const key = rawKey.toLowerCase()
        if (HOP_BY_HOP_HEADERS.has(key) || key === 'set-cookie') continue
        outHeaders[key] = rawVal
      }
      if (res.destroyed || res.writableEnded) {
        upRes.resume()
        return
      }
      res.writeHead(upRes.statusCode || 502, outHeaders)
      upRes.pipe(res)
    })
    upReq.on('error', (error) => {
      if (!res.headersSent && !res.writableEnded) {
        replyJson(res, 502, { ok: false, error: `core_unreachable: ${error?.message || 'unknown'}` })
      } else if (!res.writableEnded) {
        res.destroy()
      }
    })
    // 远端 core 卡住时不要让这条 fed 请求挂着：30 秒足够 /api/state 与启停返回
    upReq.setTimeout(30_000, () => {
      upReq.destroy(new Error('core request timeout'))
    })
    res.on('close', () => {
      if (!upReq.destroyed) upReq.destroy()
    })
    if (payload.length) upReq.write(payload)
    upReq.end()
    return true
  }

  async function handleGatewayRequest(req, res, ctx = {}) {
    const pathname = String(ctx.pathname || '')
    if (!pathname.startsWith(FED_PREFIX)) return false
    if (!identity?.enabled) {
      replyJson(res, 404, { ok: false, error: 'federation_not_enabled' })
      return true
    }
    if (!allowRate(ctx.clientIP)) {
      replyJson(res, 429, { ok: false, error: 'rate_limited' })
      return true
    }

    const method = String(req.method || 'GET').toUpperCase()
    const isProxy = pathname.startsWith(`${FED_PREFIX}proxy/`)
    let bodyText = ''
    if (method !== 'GET' && method !== 'HEAD') {
      try {
        bodyText = await readBodyText(req, isProxy ? PROXY_MAX_BODY_BYTES : MAX_BODY_BYTES)
      } catch (error) {
        replyJson(res, error?.statusCode || 400, { ok: false, error: error instanceof Error ? error.message : '请求体读取失败' })
        return true
      }
    }

    pruneNonces()
    const path = `${pathname}${ctx.url?.search || ''}`
    const verified = verifyFedRequest({
      secret: secretPlain,
      method,
      path,
      headers: req.headers,
      bodyHash: sha256Hex(bodyText),
      now: now(),
      seenNonces,
      revoked: revokedSet(),
    })
    if (!verified.ok) {
      // 对外只回 403，不告诉对方差在哪个头；日志里记一次便于排查时钟/重放问题
      onLog(`拒绝多端请求（${verified.code}）${ctx.clientIP ? ` 来自 ${ctx.clientIP}` : ''}`)
      replyJson(res, 403, { ok: false, error: 'unauthorized' })
      return true
    }
    touchPeerFromRequest(verified.deviceId)

    // core 代理：验签通过后原样转给本机 core，响应（含流式）直接回给对方
    if (isProxy) {
      return proxyCoreRequest(req, res, {
        method,
        pathname,
        url: ctx.url,
        bodyText,
        deviceId: verified.deviceId,
        publicOrigin: ctx.publicOrigin,
      })
    }

    let body = {}
    if (bodyText) {
      try {
        body = JSON.parse(bodyText)
      } catch {
        replyJson(res, 400, { ok: false, error: '请求体不是有效的 JSON' })
        return true
      }
    }

    try {
      if (pathname === `${FED_PREFIX}info` && method === 'GET') {
        const instances = await Promise.resolve(getInstances())
        const launches = await Promise.resolve(getLaunches())
        replyJson(res, 200, {
          ok: true,
          deviceId: identity.deviceId,
          deviceName: identity.deviceName,
          version: hostVersion(),
          capabilities: { federation: 1 },
          counts: {
            instances: Array.isArray(instances) ? instances.length : 0,
            launches: Array.isArray(launches) ? launches.length : 0,
          },
        })
        return true
      }

      if (pathname === `${FED_PREFIX}state` && method === 'GET') {
        const [instances, launches] = await Promise.all([
          Promise.resolve(getInstances()),
          Promise.resolve(getLaunches()),
        ])
        replyJson(res, 200, {
          ok: true,
          deviceId: identity.deviceId,
          deviceName: identity.deviceName,
          version: hostVersion(),
          instances: (Array.isArray(instances) ? instances : []).map(sanitizeInstance),
          launches: (Array.isArray(launches) ? launches : []).map(sanitizeLaunch),
          activeInstanceKey: '',
        })
        return true
      }

      if (pathname === `${FED_PREFIX}open-ticket` && method === 'POST') {
        const key = typeof body.key === 'string' ? body.key : ''
        if (!key) {
          replyJson(res, 400, { ok: false, error: '缺少实例 ID' })
          return true
        }
        const instances = await Promise.resolve(getInstances())
        const target = (Array.isArray(instances) ? instances : []).find((item) => (
          String(item?.key || '') === key
          && (item?.status === 'running' || item?.status === 'starting')
        ))
        if (!target) {
          replyJson(res, 404, { ok: false, error: '实例没在运行，先在远端启动它' })
          return true
        }
        const origin = String(ctx.publicOrigin || '').replace(/\/+$/, '')
        if (!origin) {
          replyJson(res, 503, { ok: false, error: '拿不到对端访问地址' })
          return true
        }
        const ticket = issueOpenTicket({ deviceId: verified.deviceId, instanceKey: String(target.key) })
        replyJson(res, 200, {
          ok: true,
          ticket,
          url: `${origin}/_dshx/fed/open?t=${ticket}`,
          expiresAt: now() + OPEN_TICKET_TTL_MS,
        })
        return true
      }

      if (pathname === `${FED_PREFIX}start` && method === 'POST') {
        replyJson(res, 200, { ok: true, ...(await startLaunch({
          launchId: typeof body.launchId === 'string' ? body.launchId : '',
          version: typeof body.version === 'string' ? body.version : '',
          profile: typeof body.profile === 'string' ? body.profile : '',
        }) || {}) })
        return true
      }

      if (pathname === `${FED_PREFIX}stop` && method === 'POST') {
        await stopInstance({
          key: typeof body.key === 'string' ? body.key : '',
          version: typeof body.version === 'string' ? body.version : '',
          profile: typeof body.profile === 'string' ? body.profile : '',
        })
        replyJson(res, 200, { ok: true })
        return true
      }

      if (pathname === `${FED_PREFIX}restart` && method === 'POST') {
        replyJson(res, 200, { ok: true, ...(await restartInstance({
          key: typeof body.key === 'string' ? body.key : '',
          launchId: typeof body.launchId === 'string' ? body.launchId : '',
          version: typeof body.version === 'string' ? body.version : '',
          profile: typeof body.profile === 'string' ? body.profile : '',
        }) || {}) })
        return true
      }

      if (pathname === `${FED_PREFIX}logs` && method === 'GET') {
        const key = String(ctx.url?.searchParams?.get('key') || '')
        const rawLimit = Number(ctx.url?.searchParams?.get('limit') || 200)
        const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(500, Math.round(rawLimit))) : 200
        const lines = await Promise.resolve(getLogs({ key, limit }))
        replyJson(res, 200, { ok: true, key, lines: Array.isArray(lines) ? lines : [] })
        return true
      }
    } catch (error) {
      replyJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
      return true
    }

    replyJson(res, 404, { ok: false, error: 'not_found' })
    return true
  }

  /* ------------------------------------------------ 局域网发现 */

  function startDiscovery() {
    if (discoverySocket || !identity?.enabled) return
    if (discoveryPort === false || Number(discoveryPort) <= 0) return
    const port = Number(discoveryPort)
    if (!Number.isInteger(port) || port > 65535) return
    let socket
    try {
      socket = dgram.createSocket({ type: 'udp4', reuseAddr: true })
    } catch (error) {
      onLog(`多端发现初始化失败：${error instanceof Error ? error.message : error}`)
      return
    }
    socket.on('error', (error) => {
      onLog(`多端发现异常：${error?.message || error}`)
      stopDiscovery()
    })
    socket.on('message', (msg) => {
      if (msg.length > 512) return
      let parsed
      try {
        parsed = JSON.parse(msg.toString('utf8'))
      } catch {
        return
      }
      if (!parsed || parsed.magic !== FED_DISCOVERY_MAGIC || parsed.type !== 'fed-reply') return
      if (!identity?.enabled) return
      const nonce = String(parsed.nonce || '')
      const expires = pendingNonces.get(nonce)
      if (!expires || expires <= now()) return
      if (!verifyFedDiscoveryReply({ secret: secretPlain, payload: parsed, nonce })) return
      const deviceId = String(parsed.deviceId || '').toLowerCase()
      if (!DEVICE_ID_RE.test(deviceId) || deviceId === identity.deviceId) return
      if (revokedSet().has(deviceId)) return
      let peer = findPeer(deviceId)
      if (!peer) {
        if (identity.peers.length >= MAX_PEERS) return
        peer = { deviceId, name: '', version: '', urls: {}, lastSeenAt: 0 }
        identity.peers.push(peer)
      }
      peer.name = cleanName(parsed.name, peer.name)
      peer.version = String(parsed.version || peer.version || '')
      if (parsed.lanUrl) {
        try {
          peer.urls.lan = normalizeBaseUrl(parsed.lanUrl)
        } catch { /* 坏地址忽略 */ }
      }
      peer.lastSeenAt = now()
      peerCache.delete(deviceId)
      schedulePersist()
      onChange()
    })
    socket.bind(0, () => {
      try {
        socket.setBroadcast(true)
      } catch { /* 某些系统不允许广播；定向地址仍在试 */ }
      discoverySocket = socket
      sendQuery()
    })
  }

  function stopDiscovery() {
    if (queryTimer) {
      clearInterval(queryTimer)
      queryTimer = null
    }
    if (!discoverySocket) return
    try {
      discoverySocket.close()
    } catch { /* 已关闭 */ }
    discoverySocket = null
    pendingNonces.clear()
  }

  function sendQuery() {
    if (!discoverySocket || !identity?.enabled) return
    const nonce = randomBytes(8).toString('hex')
    pendingNonces.set(nonce, now() + 120_000)
    if (pendingNonces.size > 64) pendingNonces.clear()
    const payload = Buffer.from(JSON.stringify({
      magic: FED_DISCOVERY_MAGIC,
      type: 'fed-query',
      nonce,
    }), 'utf8')
    for (const target of broadcastTargets()) {
      try {
        discoverySocket.send(payload, Number(discoveryPort), target, () => {})
      } catch { /* 单条广播失败不影响其他网卡 */ }
    }
  }

  function startPolling() {
    if (pollTimer) return
    pollTimer = setInterval(() => {
      if (!identity?.enabled) return
      const peers = identity.peers
      if (!peers.length) return
      const slice = []
      for (let i = 0; i < Math.min(POLL_MAX_PEERS, peers.length); i += 1) {
        slice.push(peers[(pollCursor + i) % peers.length])
      }
      pollCursor = (pollCursor + POLL_MAX_PEERS) % peers.length
      for (const peer of slice) {
        describePeer(peer, { refresh: true }).catch(() => {})
      }
      // 轮询只负责在线态；发现查询走 discoverySocket 自己的 30 秒节奏
    }, pollIntervalMs)
    pollTimer.unref?.()
  }

  function stopPolling() {
    if (!pollTimer) return
    clearInterval(pollTimer)
    pollTimer = null
  }

  function start() {
    if (!identity?.enabled) return
    startDiscovery()
    startPolling()
  }

  function stop() {
    stopDiscovery()
    stopPolling()
    if (persistTimer) {
      clearTimeout(persistTimer)
      persistTimer = null
    }
    if (persistPending) {
      persistPending = false
      persistNow()
    }
  }

  load()

  return {
    getIdentityView,
    getIdentityViewWithQr,
    getState,
    getOverview,
    enable,
    disable,
    join,
    leave,
    rotate,
    setDeviceName,
    revoke,
    addPeer,
    refreshPeer,
    peerState,
    peerCore,
    peerOpenTicket,
    peerAction,
    peerLogs,
    handleGatewayRequest,
    discoveryReply,
    consumeOpenTicket,
    start,
    stop,
    isEnabled: () => Boolean(identity?.enabled),
    // 用例用：不暴露密钥，只给设备 ID 与设备列表
    _debugInfo: () => ({
      file,
      hasIdentity: Boolean(identity),
      enabled: Boolean(identity?.enabled),
      deviceId: identity?.deviceId || '',
      userId: identity?.userId || '',
      peers: deviceSummaries(),
    }),
  }
}
