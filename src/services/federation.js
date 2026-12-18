/**
 * 多端互通（统一方案：GitHub OAuth 登录 + 真端到端加密 WS + 本机回环代理 + 局域网直连优先 / Relay 兜底）。
 *
 * 设计要点：
 * 1. 身份与准入：用户通过 GitHub OAuth 登录（由 Relay 签发无状态个人令牌，强绑定唯一房间与设备上限）；
 *    Relay 绝不接触用户的 32 字节 E2EE 根密钥。
 * 2. 真端到端加密密钥建立（零用户码）：
 *    - 方式一（短口令）：本地用 scrypt(passphrase, 'dshx-fed-kdf-v1|' + githubUid) 派生 32B 密钥，
 *      口令不落盘、不出网，跨地无人值守也能直接解锁互通；
 *    - 方式二（在线一键批准）：新设备连入同账号房间后发起 X25519 ECDH 审批请求（带 6 位核对码），
 *      已解锁设备点「批准」后用临时共享密钥把 32B 根密钥加密同步给新设备，Relay 仅见密文。
 * 3. 唯一传输协议：直连（LAN / Tailscale / 隧道 `WS /_dshx/fed/ws`）与中转（`WS <relayUrl>/room/<roomId>`）
 *    共用同一套 `fed-channel.js` AES-256-GCM 双向通道，事件驱动实时推送，彻底告别轮询。
 * 4. 本机回环代理：打开远端实例走 `fed-bridge.js` 提供固定 `http://127.0.0.1:<port>/`，直入内置标签页。
 */
import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto'
import dgram from 'node:dgram'
import { existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs'
import http from 'node:http'
import { hostname as osHostname, networkInterfaces } from 'node:os'
import { join as joinPath } from 'node:path'
import { promisify } from 'node:util'
import { gunzip, gunzipSync, gzip, gzipSync } from 'node:zlib'
import { writeJsonAtomicSync } from '../fs-utils.js'
import { createSecretStore, isSecretEnvelope } from '../secret-store.js'
import { createLocalBridgeManager, createUpstreamAuthCache, handleInstanceBridgeStream } from './fed-bridge.js'
import { FED_WIRE_HELLO, createFedChannel } from './fed-channel.js'
import { acceptWebSocket, connectWebSocket } from './fed-ws.js'

export const FEDERATION_FILE = 'federation.json'
export const FEDERATION_KEY_FILE = 'federation-key'
export const FED_DISCOVERY_PORT = 41982
export const FED_DISCOVERY_MAGIC = 'DSHX_DISCOVER_V1'
export const FED_PREFIX = '/_dshx/fed/'
export const FED_WS_PATH = '/_dshx/fed/ws'
export const USER_CODE_PREFIX = 'dshx-fx-'
export const DEFAULT_RELAY_URL = 'https://relay.dsh-x.cn'

const SCHEMA = 2
const USER_ID_BYTES = 8
const SECRET_BYTES = 32
const MAX_PEERS = 32
const MAX_REVOKED = 64
const MAX_NAME_LEN = 64
const QUERY_INTERVAL_MS = 30_000
const RECONNECT_BASE_MS = 2000
const RECONNECT_MAX_MS = 30_000
const CONNECT_TIMEOUT_MS = 6000
const ACTION_RPC_TIMEOUT_MS = 60_000
const CORE_RPC_TIMEOUT_MS = 20_000
const RATE_WINDOW_MS = 60_000
const RATE_MAX_UPGRADES = 120
const RATE_MAX_ENTRIES = 512
const OAUTH_STATE_TTL_MS = 10 * 60_000
const DEVICE_ID_RE = /^fdev_[0-9a-f]{12}$/i
const REPLY_PROOF_PREFIX = 'dshx-fed-v2'
const FED_HTTP_MAX_BODY_BYTES = 4 * 1024 * 1024
const FED_HTTP_GZIP_THRESHOLD = 1024
const FED_HTTP_ASYNC_GZIP_THRESHOLD = 16 * 1024
const DIRECT_UPGRADE_COOLDOWN_MS = 10_000
const RELAY_BIN_FWD = 0x01
const gzipAsync = promisify(gzip)
const gunzipAsync = promisify(gunzip)

function encodeRelayBinForward(targetDeviceId, payloadBuf) {
  const idBuf = Buffer.from(String(targetDeviceId || ''), 'ascii')
  const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(payloadBuf)
  const out = Buffer.allocUnsafe(2 + idBuf.length + payload.length)
  out[0] = RELAY_BIN_FWD
  out[1] = idBuf.length
  idBuf.copy(out, 2)
  payload.copy(out, 2 + idBuf.length)
  return out
}

function decodeRelayBinForward(raw) {
  if (!Buffer.isBuffer(raw) || raw.length < 3 || raw[0] !== RELAY_BIN_FWD) return null
  const idLen = raw[1]
  if (idLen <= 0 || idLen > 64 || 2 + idLen > raw.length) return null
  const from = raw.subarray(2, 2 + idLen).toString('ascii').toLowerCase()
  return { from, payload: raw.subarray(2 + idLen) }
}

export function isFederationDeviceId(value) {
  return DEVICE_ID_RE.test(String(value || '').trim())
}

const CORE_PROXY_READ_EXACT = new Set([
  '/api/state',
  '/api/launch-log',
])
const CORE_PROXY_READ_PREFIXES = Object.freeze([
  '/api/versions',
  '/api/plugins',
  '/api/mcp',
  '/api/skills',
])

// core.http 全功能远程管理/会话代理白名单：严格排除 /api/federation 与 /api/settings，避免本机凭证越界暴露
const FED_HTTP_PREFIXES = Object.freeze([
  '/api/environments',
  '/api/versions',
  '/api/plugins',
  '/api/mcp',
  '/api/skills',
  '/api/packs',
  '/api/launch-presets',
  '/api/launch-log',
  '/api/dsh-homes',
  '/api/profiles',
  '/api/recover',
  '/api/profile-backups',
  '/api/sessions',
])
const FED_HTTP_EXACT = new Set([
  '/api/install',
  '/api/uninstall',
  '/api/storage/breakdown',
  '/api/plugin-profile',
  '/api/state',
])

export function isAllowedCoreProxyPath(path, method = 'GET') {
  const cleanMethod = String(method || 'GET').toUpperCase()
  if (cleanMethod !== 'GET' && cleanMethod !== 'HEAD') return false
  const clean = String(path || '')
  if (CORE_PROXY_READ_EXACT.has(clean)) return true
  return CORE_PROXY_READ_PREFIXES.some((prefix) => clean === prefix || clean.startsWith(`${prefix}/`))
}

export function isAllowedCoreHttpPath(pathname) {
  const clean = String(pathname || '')
  return FED_HTTP_EXACT.has(clean)
    || FED_HTTP_PREFIXES.some((prefix) => clean === prefix || clean.startsWith(`${prefix}/`))
}

/* ------------------------------------------------------------------ 纯函数：编码、KDF、发现签名与房间号 */

function hmacHex(secret, text) {
  return createHmac('sha256', secret).update(text, 'utf8').digest('hex')
}

function constantTimeEqualHex(a, b) {
  const left = Buffer.from(String(a || ''), 'utf8')
  const right = Buffer.from(String(b || ''), 'utf8')
  return left.byteLength === right.byteLength && timingSafeEqual(left, right)
}

export function createDeviceIdentity() {
  return {
    userId: randomBytes(USER_ID_BYTES).toString('hex'),
    deviceId: `fdev_${randomBytes(6).toString('hex')}`,
    secret: randomBytes(SECRET_BYTES),
  }
}

export function userIdFromAccountUid(accountUid) {
  return createHash('sha256')
    .update(`dshx-gh-uid|1|${String(accountUid || '').trim().toLowerCase()}`, 'utf8')
    .digest('hex')
    .slice(0, USER_ID_BYTES * 2)
}

export function encodeUserCode({ userId, secret }) {
  const uid = Buffer.from(String(userId || ''), 'hex')
  if (uid.length !== USER_ID_BYTES) throw new Error('用户 ID 格式不对')
  const key = Buffer.isBuffer(secret) ? secret : Buffer.from(String(secret || ''), 'hex')
  if (key.length !== SECRET_BYTES) throw new Error('用户密钥格式不对')
  return `${USER_CODE_PREFIX}${Buffer.concat([uid, key]).toString('base64url')}`
}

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

export function deriveRelayRoomId({ userId, secret = '' }) {
  return createHash('sha256')
    .update(`dshx-fed-room|1|${String(userId || '').toLowerCase()}|${String(secret || '').toLowerCase()}`, 'utf8')
    .digest('hex')
    .slice(0, 32)
}

function discoveryProofText({ deviceId, nonce, port, lanUrl, name }) {
  return `${REPLY_PROOF_PREFIX}|${deviceId}|${nonce}|${port}|${lanUrl}|${name}`
}

export function buildFedDiscoveryReply({ secret, deviceId, nonce, name = '', version = '', port = 0, lanUrl = '' }) {
  const cleanNonce = String(nonce || '').slice(0, 32)
  const cleanDev = String(deviceId || '')
  const cleanTitle = String(name || '').slice(0, MAX_NAME_LEN)
  const cleanPort = Number.isInteger(port) ? port : 0
  const cleanLanUrl = String(lanUrl || '')
  return {
    magic: FED_DISCOVERY_MAGIC,
    type: 'fed-reply',
    nonce: cleanNonce,
    deviceId: cleanDev,
    name: cleanTitle,
    version: String(version || ''),
    port: cleanPort,
    lanUrl: cleanLanUrl,
    proof: hmacHex(secret, discoveryProofText({
      deviceId: cleanDev,
      nonce: cleanNonce,
      port: cleanPort,
      lanUrl: cleanLanUrl,
      name: cleanTitle,
    })),
  }
}

export function verifyFedDiscoveryReply({ secret, payload, nonce }) {
  if (!payload || payload.magic !== FED_DISCOVERY_MAGIC || payload.type !== 'fed-reply') return false
  const cleanNonce = String(nonce ?? payload.nonce ?? '').slice(0, 32)
  if (!cleanNonce || String(payload.nonce || '') !== cleanNonce) return false
  const deviceId = String(payload.deviceId || '')
  if (!DEVICE_ID_RE.test(deviceId)) return false
  const port = Number.isInteger(payload.port) ? payload.port : 0
  const lanUrl = String(payload.lanUrl || '')
  const name = String(payload.name || '').slice(0, MAX_NAME_LEN)
  const expected = hmacHex(secret, discoveryProofText({ deviceId, nonce: cleanNonce, port, lanUrl, name }))
  return constantTimeEqualHex(expected, String(payload.proof || '').toLowerCase())
}

/* ------------------------------------------------------------------ 工具 */

function cleanName(value, fallback = '') {
  const text = String(value ?? '').replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ').trim().slice(0, MAX_NAME_LEN)
  return text || fallback
}

export function normalizeBaseUrl(value) {
  const text = String(value ?? '').trim()
  if (!text) throw new Error('地址不能为空')
  const withProto = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`
  let parsed
  try {
    parsed = new URL(withProto)
  } catch {
    throw new Error('地址格式不对，需要 http:// 或 https:// 开头的地址')
  }
  if (parsed.protocol === 'ws:') parsed.protocol = 'http:'
  else if (parsed.protocol === 'wss:') parsed.protocol = 'https:'
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('地址只支持 http://、https://、ws:// 或 wss://')
  }
  if (parsed.username || parsed.password || parsed.hash) {
    throw new Error('地址不能带账号密码或 # 片段')
  }
  return parsed.origin
}

function normalizeRelayUrl(value) {
  const text = String(value ?? '').trim()
  if (!text) return ''
  const withProto = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`
  let parsed
  try {
    parsed = new URL(withProto)
  } catch {
    throw new Error('中转地址格式不对，需要 https:// 或 wss:// 开头的地址')
  }
  if (parsed.protocol === 'http:') parsed.protocol = 'ws:'
  else if (parsed.protocol === 'https:') parsed.protocol = 'wss:'
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
    throw new Error('中转地址只支持 ws://、wss://、http:// 或 https://')
  }
  if (parsed.username || parsed.password || parsed.hash) {
    throw new Error('中转地址不能带账号密码或 # 片段')
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, '')
  return `${parsed.protocol}//${parsed.host}${cleanPath}`
}

function relayHttpOrigin(wsRelayUrl) {
  const parsed = new URL(normalizeRelayUrl(wsRelayUrl || DEFAULT_RELAY_URL))
  parsed.protocol = parsed.protocol === 'wss:' ? 'https:' : 'http:'
  return `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/, '')}`
}

function toWsUrl(httpBase, path) {
  const parsed = new URL(httpBase)
  parsed.protocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:'
  parsed.pathname = path
  parsed.search = ''
  return parsed.href
}

function isoNow(now) {
  return new Date(Number(now) || Date.now()).toISOString()
}

function ipv4Broadcast(address, netmask) {
  const toInt = (ip) => ip.split('.').reduce((acc, part) => (acc << 8) + (Number(part) & 255), 0) >>> 0
  if (![address, netmask].every((ip) => /^\d{1,3}(\.\d{1,3}){3}$/.test(String(ip || '')))) return ''
  const ip = toInt(address)
  const mask = toInt(netmask)
  const broadcast = ((ip & mask) | (~mask >>> 0)) >>> 0
  return [24, 16, 8, 0].map((shift) => (broadcast >>> shift) & 255).join('.')
}

function broadcastTargets() {
  const out = new Set(['255.255.255.255'])
  let ifaces = {}
  try { ifaces = networkInterfaces() || {} } catch { return [...out] }
  for (const list of Object.values(ifaces)) {
    for (const item of list || []) {
      if (item?.family !== 'IPv4' && item?.family !== 4) continue
      if (item.internal) continue
      const address = String(item.address || '')
      const broadcast = ipv4Broadcast(address, String(item.netmask || ''))
      if (broadcast && broadcast !== address) out.add(broadcast)
    }
  }
  return [...out]
}

function isTailscaleIp(ip) {
  const match = /^100\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(String(ip || ''))
  if (!match) return false
  const second = Number(match[1])
  return second >= 64 && second <= 127
}

function isPrivateLanIpv4(ip) {
  const text = String(ip || '')
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(text)) return true
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(text)) return true
  const m172 = /^172\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(text)
  return Boolean(m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31)
}

function detectVirtualLanUrls(port, primaryLanUrl = '') {
  if (!Number.isInteger(port) || port <= 0) return {}
  let ifaces = {}
  try { ifaces = networkInterfaces() || {} } catch { return {} }
  const out = {}
  const lanAlts = []
  const seen = new Set(primaryLanUrl ? [primaryLanUrl] : [])
  for (const list of Object.values(ifaces)) {
    for (const item of list || []) {
      if (item?.family !== 'IPv4' && item?.family !== 4) continue
      if (item.internal) continue
      const addr = String(item.address || '')
      if (!addr) continue
      if (isTailscaleIp(addr)) {
        if (!out.tailscale) out.tailscale = `http://${addr}:${port}`
        continue
      }
      if (isPrivateLanIpv4(addr)) {
        const candidate = `http://${addr}:${port}`
        if (!seen.has(candidate) && lanAlts.length < 4) {
          seen.add(candidate)
          lanAlts.push(candidate)
        }
      }
    }
  }
  if (lanAlts.length > 0) out.lanAlts = lanAlts
  return out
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

function requestLocalCore({ port, token, agent = undefined }, corePath, { method = 'GET' } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      method,
      path: corePath,
      ...(agent ? { agent } : {}),
      headers: {
        host: `127.0.0.1:${port}`,
        origin: `http://127.0.0.1:${port}`,
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        'x-dshx-remote-app': '1',
      },
      timeout: CORE_RPC_TIMEOUT_MS,
    }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let data = {}
        try { data = text ? JSON.parse(text) : {} } catch { data = {} }
        if ((res.statusCode || 500) >= 400) {
          const error = new Error(String(data?.error || `HTTP ${res.statusCode}`))
          error.statusCode = res.statusCode
          reject(error)
          return
        }
        if (corePath === '/api/state' || corePath.startsWith('/api/state?')) {
          if (Array.isArray(data.instances)) {
            data.instances = data.instances.map((item) => ({
              key: String(item?.remoteKey || item?.key || ''),
              version: String(item?.version || ''),
              profile: String(item?.profile || ''),
              status: String(item?.status || ''),
              ready: item?.status === 'running',
              backend: String(item?.backend || 'local'),
            }))
          }
          if (Array.isArray(data.versions)) {
            data.versions = data.versions.map((v) => ({
              version: v?.version || '',
              managed: Boolean(v?.managed),
              status: v?.status || 'stopped',
            }))
          }
          delete data.running
          delete data.connections
        }
        resolve(data)
      })
    })
    req.on('timeout', () => req.destroy(new Error('本机 core 响应超时')))
    req.on('error', reject)
    req.end()
  })
}

const FED_HTTP_FORWARD_HEADERS = new Set([
  'content-type',
  'accept',
  'x-dsh-home',
  'x-dsh-profile',
  'x-dsh-pack-name',
  'x-dsh-filename',
  'content-disposition',
])

function looksAlreadyCompressed(buf) {
  if (!buf || buf.length < 4) return false
  const b0 = buf[0]
  const b1 = buf[1]
  const b2 = buf[2]
  const b3 = buf[3]
  // ZIP (.dspack) / GZIP / PNG / JPEG / ZSTD / WOFF2 / WebP
  if (b0 === 0x50 && b1 === 0x4b && (b2 === 0x03 || b2 === 0x05)) return true
  if (b0 === 0x1f && b1 === 0x8b) return true
  if (b0 === 0x89 && b1 === 0x50 && b2 === 0x4e && b3 === 0x47) return true
  if (b0 === 0xff && b1 === 0xd8 && b2 === 0xff) return true
  if (b0 === 0x28 && b1 === 0xb5 && b2 === 0x2f && b3 === 0xfd) return true
  if (b0 === 0x77 && b1 === 0x4f && b2 === 0x46 && b3 === 0x32) return true
  if (buf.length >= 12 && b0 === 0x52 && b1 === 0x49 && b2 === 0x46 && b3 === 0x46
    && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return true
  return false
}

async function maybeCompressPayload(buf) {
  if (!buf || buf.length < FED_HTTP_GZIP_THRESHOLD || looksAlreadyCompressed(buf)) {
    return { buf: buf || Buffer.alloc(0), enc: '' }
  }
  try {
    // 大包走异步线程池，避免阻塞事件循环；小包直接同步省掉线程池调度开销
    const gz = buf.length >= FED_HTTP_ASYNC_GZIP_THRESHOLD
      ? await gzipAsync(buf, { level: 3 })
      : gzipSync(buf, { level: 3 })
    if (gz.length < buf.length) return { buf: gz, enc: 'gzip' }
  } catch { /* 压缩失败回退原文 */ }
  return { buf, enc: '' }
}

async function decodeRpcPayload(binary, base64Fallback = '', enc = '') {
  const raw = Buffer.isBuffer(binary) && binary.length > 0
    ? binary
    : (typeof base64Fallback === 'string' && base64Fallback ? Buffer.from(base64Fallback, 'base64') : Buffer.alloc(0))
  if (!raw.length) return raw
  if (enc === 'gzip') {
    return raw.length >= FED_HTTP_ASYNC_GZIP_THRESHOLD
      ? gunzipAsync(raw, { maxOutputLength: FED_HTTP_MAX_BODY_BYTES })
      : gunzipSync(raw, { maxOutputLength: FED_HTTP_MAX_BODY_BYTES })
  }
  return raw
}

function requestLocalCorePayload({ port, token, agent = undefined }, corePath, { method = 'GET', headers = {}, body = null, timeoutMs = 120_000 } = {}) {
  return new Promise((resolve, reject) => {
    const cleanMethod = String(method || 'GET').toUpperCase()
    const payloadBuf = body ? (Buffer.isBuffer(body) ? body : Buffer.from(body)) : null
    if (payloadBuf && payloadBuf.length > FED_HTTP_MAX_BODY_BYTES) {
      const error = new Error('跨设备同步数据超过单次传输限制')
      error.statusCode = 413
      reject(error)
      return
    }
    const reqHeaders = {
      host: `127.0.0.1:${port}`,
      origin: `http://127.0.0.1:${port}`,
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      'x-dshx-remote-app': '1',
    }
    if (headers && typeof headers === 'object') {
      for (const [rawKey, rawVal] of Object.entries(headers)) {
        const key = String(rawKey).toLowerCase()
        if (!FED_HTTP_FORWARD_HEADERS.has(key)) continue
        const val = String(Array.isArray(rawVal) ? rawVal[0] : (rawVal ?? '')).replace(/[\r\n\x00-\x1f\x7f]/g, '').trim()
        if (val) reqHeaders[key] = val.slice(0, 2048)
      }
    }
    if (payloadBuf && payloadBuf.length > 0) {
      reqHeaders['content-length'] = String(payloadBuf.length)
    }
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      method: cleanMethod,
      path: corePath,
      ...(agent ? { agent } : {}),
      headers: reqHeaders,
      timeout: Math.max(5000, Math.min(15 * 60_000, Number(timeoutMs) || 120_000)),
    }, (res) => {
      const chunks = []
      let total = 0
      res.on('data', (c) => {
        total += c.length
        if (total > FED_HTTP_MAX_BODY_BYTES) {
          req.destroy(Object.assign(new Error('远端响应体积超过单次传输限制'), { statusCode: 413 }))
          return
        }
        chunks.push(c)
      })
      res.on('end', () => {
        const buf = Buffer.concat(chunks)
        const status = Number(res.statusCode || 502)
        const responseHeaders = {}
        for (const [k, v] of Object.entries(res.headers || {})) {
          if (typeof v === 'string') responseHeaders[k] = v
        }
        resolve({
          ok: status >= 200 && status < 400,
          status,
          contentType: String(res.headers?.['content-type'] || 'application/json; charset=utf-8'),
          headers: responseHeaders,
          body: buf,
        })
      })
    })
    req.on('timeout', () => req.destroy(new Error('本机 core 响应超时')))
    req.on('error', reject)
    if (payloadBuf && payloadBuf.length > 0 && cleanMethod !== 'GET' && cleanMethod !== 'HEAD') {
      req.end(payloadBuf)
    } else {
      req.end()
    }
  })
}

/* ------------------------------------------------------------------ 控制器 */

export function createFederationController({
  appDir,
  getHostInfo = () => ({}),
  getGatewayUrls = () => ({}),
  getDefaultHome = () => '',
  getInstances = () => [],
  getLaunches = () => [],
  startLaunch = async () => { throw new Error('当前环境未提供启动能力') },
  stopInstance = async () => { throw new Error('当前环境未提供停止能力') },
  restartInstance = async () => { throw new Error('当前环境未提供重启能力') },
  getLogs = () => [],
  getCoreTarget = null,
  openExternalUrl = null,
  onLog = () => {},
  onChange = () => {},
  discoveryPort = FED_DISCOVERY_PORT,
  defaultRelayUrl = DEFAULT_RELAY_URL,
  now = () => Date.now(),
  queryIntervalMs = QUERY_INTERVAL_MS,
  connectTimeoutMs = CONNECT_TIMEOUT_MS,
} = {}) {
  if (!appDir) throw new Error('createFederationController 需要 appDir')
  const file = joinPath(appDir, FEDERATION_FILE)
  const secretStore = createSecretStore({ keyFile: joinPath(appDir, FEDERATION_KEY_FILE), forceFileKey: true })
  const authCache = createUpstreamAuthCache()

  /** @type {null | object} */
  let identity = null
  let secretPlain = ''
  let relayTokenPlain = ''
  let running = false

  const liveSessions = new Map()
  const dialingPeers = new Map()
  const peerRetryState = new Map()
  const lastDirectUpgradeProbe = new Map()
  const loopbackAgent = new http.Agent({ keepAlive: true, maxSockets: 16 })

  // Relay 长连接态
  let relayWs = null
  let relaySupportsBinary = false
  let relayRetryTimer = null
  let relayAttempt = 0
  let relayGeneration = 0
  let relayStatus = { connected: false, error: '', url: '' }
  const relayVirtualLinks = new Map()
  /** 待完成的 GitHub OAuth 状态：state -> { relayUrl, expiresAt } */
  const oauthStates = new Map()

  const pendingNonces = new Map()
  const upgradeRateBuckets = new Map()
  let discoverySocket = null
  let queryTimer = null
  let persistTimer = null
  let persistPending = false

  const bridgeManager = createLocalBridgeManager({
    getChannel: (deviceId) => liveSessions.get(String(deviceId || '').toLowerCase())?.channel || null,
  })

  if (!existsSync(appDir)) mkdirSync(appDir, { recursive: true })

  /* ------------------------------------------------ 身份持久化 */

  function hostVersion() {
    return String(getHostInfo()?.version || '')
  }

  function defaultDeviceName() {
    return cleanName(getHostInfo()?.hostName, cleanName(osHostname(), 'DSH-X'))
  }

  function isSecretUnlocked() {
    return Boolean(identity && secretPlain && /^[0-9a-f]{64}$/i.test(secretPlain))
  }

  function selfReachableUrls() {
    const gw = getGatewayUrls?.() || {}
    const out = {}
    for (const [k, raw] of [['lan', gw.lanUrl], ['custom', gw.customUrl], ['tunnel', gw.tunnelUrl]]) {
      if (!raw) continue
      try { out[k] = normalizeBaseUrl(raw) } catch { /* 忽略 */ }
    }
    const port = Number(gw.port)
    if (Number.isInteger(port) && port > 0) {
      Object.assign(out, detectVirtualLanUrls(port, out.lan || ''))
    }
    return out
  }

  function normalizePeer(raw) {
    const deviceId = String(raw?.deviceId || '').trim().toLowerCase()
    if (!DEVICE_ID_RE.test(deviceId)) return null
    const urls = raw?.urls && typeof raw.urls === 'object' ? raw.urls : {}
    const cleanUrls = {}
    for (const key of ['lan', 'tailscale', 'custom', 'tunnel', 'manual']) {
      try {
        const value = String(urls?.[key] || '').trim()
        if (value) cleanUrls[key] = normalizeBaseUrl(value)
      } catch { /* 坏地址丢弃 */ }
    }
    if (Array.isArray(urls?.lanAlts)) {
      const alts = []
      for (const item of urls.lanAlts) {
        if (alts.length >= 4) break
        try {
          const norm = normalizeBaseUrl(item)
          if (norm && norm !== cleanUrls.lan && !alts.includes(norm)) alts.push(norm)
        } catch { /* 忽略坏地址 */ }
      }
      if (alts.length) cleanUrls.lanAlts = alts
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

  function normalizeAccount(raw) {
    if (!raw || typeof raw !== 'object') return null
    const provider = String(raw.provider || '').trim().toLowerCase()
    const uid = String(raw.uid || '').trim().toLowerCase()
    const login = String(raw.login || '').trim().slice(0, 64)
    if (provider !== 'github' || !uid || !login) return null
    return {
      provider: 'github',
      uid,
      login,
      name: cleanName(raw.name, login),
    }
  }

  function normalizeIdentity(raw) {
    if (!raw || typeof raw !== 'object') return null
    const userId = String(raw.userId || '').trim()
    const deviceId = String(raw.deviceId || '').trim()
    const envelope = String(raw.secret || '').trim()
    const account = normalizeAccount(raw.account)
    if (!/^[0-9a-f]{16}$/i.test(userId)) return null
    if (!DEVICE_ID_RE.test(deviceId)) return null
    // 有 GitHub 账号时允许 secret 暂时为空（等待用户输入口令或在线设备批准）
    if (!account && !isSecretEnvelope(envelope)) return null
    if (envelope && !isSecretEnvelope(envelope)) return null
    const revoked = Array.isArray(raw.revoked)
      ? raw.revoked
        .map((item) => ({ deviceId: String(item?.deviceId || '').toLowerCase(), at: String(item?.at || '') }))
        .filter((item) => DEVICE_ID_RE.test(item.deviceId))
        .slice(0, MAX_REVOKED)
      : []
    const peers = Array.isArray(raw.peers)
      ? raw.peers.map(normalizePeer).filter(Boolean).slice(0, MAX_PEERS)
      : []
    let relayUrl = ''
    try { relayUrl = normalizeRelayUrl(raw.relayUrl || '') } catch { relayUrl = '' }
    return {
      schema: SCHEMA,
      enabled: raw.enabled === true,
      userId: userId.toLowerCase(),
      deviceId: deviceId.toLowerCase(),
      deviceName: cleanName(raw.deviceName, defaultDeviceName()),
      account,
      secret: envelope,
      relayUrl,
      relayInvite: String(raw.relayInvite || '').trim(),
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
      secretPlain = normalized.secret ? secretStore.reveal(normalized.secret) : ''
      relayTokenPlain = normalized.relayInvite
        ? (isSecretEnvelope(normalized.relayInvite) ? secretStore.reveal(normalized.relayInvite) : normalized.relayInvite)
        : ''
    } catch (error) {
      onLog(`多端互通身份读取失败：${error instanceof Error ? error.message : error}`)
      identity = null
      secretPlain = ''
      relayTokenPlain = ''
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

  function findPeer(deviceId) {
    const id = String(deviceId || '').trim().toLowerCase()
    return identity?.peers.find((peer) => peer.deviceId === id) || null
  }

  function upsertPeer(deviceId, patch = {}) {
    if (!identity) return null
    const id = String(deviceId || '').trim().toLowerCase()
    if (!DEVICE_ID_RE.test(id) || id === identity.deviceId) return null
    if (revokedSet().has(id)) return null
    let peer = findPeer(id)
    if (!peer) {
      if (identity.peers.length >= MAX_PEERS) return null
      peer = { deviceId: id, name: '', version: '', urls: {}, lastSeenAt: 0 }
      identity.peers.push(peer)
    }
    if (patch.name) peer.name = cleanName(patch.name, peer.name)
    if (patch.version) peer.version = String(patch.version)
    if (patch.urls && typeof patch.urls === 'object') {
      for (const key of ['lan', 'tailscale', 'custom', 'tunnel', 'manual']) {
        const raw = patch.urls[key]
        if (!raw) continue
        try { peer.urls[key] = normalizeBaseUrl(raw) } catch { /* 忽略坏地址 */ }
      }
      if (Array.isArray(patch.urls.lanAlts)) {
        const alts = []
        for (const item of patch.urls.lanAlts) {
          if (alts.length >= 4) break
          try {
            const norm = normalizeBaseUrl(item)
            if (norm && norm !== peer.urls.lan && !alts.includes(norm)) alts.push(norm)
          } catch { /* 忽略坏地址 */ }
        }
        if (alts.length) peer.urls.lanAlts = alts
        else delete peer.urls.lanAlts
      }
    }
    if (patch.lastSeenAt) peer.lastSeenAt = patch.lastSeenAt
    schedulePersist()
    return peer
  }

  function createIdentityFrom({ userId, secret, account = null, relayUrl = '', relayToken = '' } = {}) {
    const fresh = createDeviceIdentity()
    const keyHex = secret === '' ? '' : (secret ? Buffer.from(secret, 'hex').toString('hex') : fresh.secret.toString('hex'))
    const envelope = keyHex ? secretStore.protect(keyHex) : ''
    const cleanRelay = relayUrl ? normalizeRelayUrl(relayUrl) : ''
    const protectedToken = relayToken ? secretStore.protect(relayToken) : ''
    return {
      schema: SCHEMA,
      enabled: true,
      userId: userId || fresh.userId,
      deviceId: fresh.deviceId,
      deviceName: defaultDeviceName(),
      account,
      secret: envelope,
      relayUrl: cleanRelay,
      relayInvite: protectedToken,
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

  /* ------------------------------------------------ 本机快照构造与推送 */

  async function buildLocalSnapshot() {
    const [instances, launches] = await Promise.all([
      Promise.resolve(getInstances()),
      Promise.resolve(getLaunches()),
    ])
    return {
      deviceId: identity?.deviceId || '',
      deviceName: identity?.deviceName || defaultDeviceName(),
      version: hostVersion(),
      dshHome: String(getDefaultHome?.() || ''),
      urls: selfReachableUrls(),
      instances: (Array.isArray(instances) ? instances : []).map(sanitizeInstance),
      launches: (Array.isArray(launches) ? launches : []).map(sanitizeLaunch),
      updatedAt: now(),
    }
  }

  async function broadcastSnapshot(precomputed = null) {
    if (!identity?.enabled || !isSecretUnlocked() || liveSessions.size === 0) return
    let snap = precomputed
    if (!snap) {
      try { snap = await buildLocalSnapshot() } catch { return }
    }
    for (const session of liveSessions.values()) {
      if (session.channel.isReady()) session.channel.sendSnapshot(snap)
    }
  }

  /* ------------------------------------------------ 通道接线 */

  function registerChannelHandlers(channel) {
    channel.handleRpc('launch.start', async (params) => {
      const result = await startLaunch({
        launchId: typeof params?.launchId === 'string' ? params.launchId : '',
        version: typeof params?.version === 'string' ? params.version : '',
        profile: typeof params?.profile === 'string' ? params.profile : '',
      })
      const snapshot = await buildLocalSnapshot().catch(() => null)
      if (snapshot) void broadcastSnapshot(snapshot)
      return { ok: true, ...(result || {}), ...(snapshot ? { snapshot } : {}) }
    })

    channel.handleRpc('instance.stop', async (params) => {
      await stopInstance({
        key: typeof params?.key === 'string' ? params.key : '',
        version: typeof params?.version === 'string' ? params.version : '',
        profile: typeof params?.profile === 'string' ? params.profile : '',
      })
      const snapshot = await buildLocalSnapshot().catch(() => null)
      if (snapshot) void broadcastSnapshot(snapshot)
      return { ok: true, ...(snapshot ? { snapshot } : {}) }
    })

    channel.handleRpc('instance.restart', async (params) => {
      const result = await restartInstance({
        key: typeof params?.key === 'string' ? params.key : '',
        launchId: typeof params?.launchId === 'string' ? params.launchId : '',
        version: typeof params?.version === 'string' ? params.version : '',
        profile: typeof params?.profile === 'string' ? params.profile : '',
      })
      const snapshot = await buildLocalSnapshot().catch(() => null)
      if (snapshot) void broadcastSnapshot(snapshot)
      return { ok: true, ...(result || {}), ...(snapshot ? { snapshot } : {}) }
    })

    channel.handleRpc('instance.logs', async (params) => {
      const key = String(params?.key || '')
      const rawLimit = Number(params?.limit || 200)
      const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(500, Math.round(rawLimit))) : 200
      const lines = await Promise.resolve(getLogs({ key, limit }))
      return { ok: true, key, lines: Array.isArray(lines) ? lines : [] }
    })

    channel.handleRpc('state.get', async () => buildLocalSnapshot())

    channel.handleRpc('core.request', async (params) => {
      const rawPath = String(params?.path || '')
      const method = String(params?.method || 'GET').toUpperCase()
      const [pathname] = rawPath.split('?')
      if (!isAllowedCoreProxyPath(pathname, method)) {
        const error = new Error('core_path_not_allowed')
        error.statusCode = 403
        throw error
      }
      const target = typeof getCoreTarget === 'function' ? getCoreTarget() : null
      const port = Number(target?.port)
      if (!Number.isInteger(port) || port <= 0 || port > 65535) {
        const error = new Error('core_not_ready')
        error.statusCode = 503
        throw error
      }
      return requestLocalCore({ port, token: String(target?.token || ''), agent: loopbackAgent }, rawPath, { method })
    })

    channel.handleRpc('core.http', async (params, { binary } = {}) => {
      const rawPath = String(params?.path || '')
      const method = String(params?.method || 'GET').toUpperCase()
      const [pathname] = rawPath.split('?')
      if (!isAllowedCoreHttpPath(pathname)) {
        const error = new Error('core_path_not_allowed')
        error.statusCode = 403
        throw error
      }
      const target = typeof getCoreTarget === 'function' ? getCoreTarget() : null
      const port = Number(target?.port)
      if (!Number.isInteger(port) || port <= 0 || port > 65535) {
        const error = new Error('core_not_ready')
        error.statusCode = 503
        throw error
      }
      const bodyBuf = await decodeRpcPayload(binary, params?.bodyBase64, params?.enc)
      const res = await requestLocalCorePayload({ port, token: String(target?.token || ''), agent: loopbackAgent }, rawPath, {
        method,
        headers: params?.headers && typeof params.headers === 'object' ? params.headers : {},
        body: bodyBuf.length ? bodyBuf : null,
        timeoutMs: params?.timeoutMs,
      })
      const compressed = await maybeCompressPayload(res.body)
      if (params?.bin) {
        return {
          meta: {
            ok: res.ok,
            status: res.status,
            contentType: res.contentType,
            headers: res.headers,
            ...(compressed.enc ? { enc: compressed.enc } : {}),
          },
          __binary: compressed.buf,
        }
      }
      return {
        ok: res.ok,
        status: res.status,
        contentType: res.contentType,
        headers: res.headers,
        bodyBase64: res.body.toString('base64'),
      }
    })

    channel.onStream((stream, meta) => {
      void handleInstanceBridgeStream(stream, meta, {
        authCache,
        resolveInstance: async (instanceKey) => {
          const rows = await Promise.resolve(getInstances())
          return (Array.isArray(rows) ? rows : []).find((item) => (
            String(item?.key || '') === instanceKey
            && (item?.status === 'running' || item?.status === 'starting')
            && Number.isInteger(Number(item?.port))
            && Number(item.port) > 0
          )) || null
        },
      })
    })
  }

  function attachVerifiedChannel(channel, peerInfo, { transport, url = '' }) {
    if (!identity?.enabled || !isSecretUnlocked() || revokedSet().has(peerInfo.deviceId)) {
      channel.close('revoked_or_disabled')
      return null
    }
    const id = peerInfo.deviceId
    const existing = liveSessions.get(id)
    if (existing && existing.channel !== channel && existing.channel.isReady()) {
      if (transport === 'relay' && existing.transport !== 'relay') {
        channel.close('prefer_direct')
        return existing
      }
      if (transport === 'direct' || transport === 'inbound' || existing.transport === 'relay') {
        existing.channel.close('replaced_by_newer')
      }
    }

    const peer = upsertPeer(id, {
      name: peerInfo.deviceName,
      version: peerInfo.version,
      urls: peerInfo.urls,
      lastSeenAt: now(),
    })
    if (peer && url && transport === 'direct') peer.activeUrl = url

    const retry = peerRetryState.get(id)
    if (retry) {
      clearTimeout(retry.timer)
      peerRetryState.delete(id)
    }

    const session = { channel, snapshot: null, connectedAt: now(), transport, url }
    liveSessions.set(id, session)

    channel.onSnapshot((snap) => {
      if (liveSessions.get(id) !== session) return
      session.snapshot = snap
      upsertPeer(id, {
        name: snap?.deviceName,
        version: snap?.version,
        urls: snap?.urls,
        lastSeenAt: now(),
      })
      if (session.transport === 'relay') maybeUpgradeToDirect(id)
      onChange()
    })

    channel.onClose(() => {
      if (liveSessions.get(id) === session) {
        liveSessions.delete(id)
        onChange()
        if (running && identity?.enabled && isSecretUnlocked() && !revokedSet().has(id)) {
          const latestPeer = findPeer(id)
          if (latestPeer && peerCandidateBases(latestPeer).length > 0) {
            schedulePeerReconnect(id)
          }
        }
      }
    })

    void buildLocalSnapshot().then((snap) => {
      if (channel.isReady()) channel.sendSnapshot(snap)
    }).catch(() => {})

    if (transport === 'relay') maybeUpgradeToDirect(id)
    onChange()
    return session
  }

  function maybeUpgradeToDirect(deviceId) {
    if (!running || !identity?.enabled || !isSecretUnlocked()) return
    const id = String(deviceId || '').toLowerCase()
    const session = liveSessions.get(id)
    if (!session || session.transport !== 'relay' || !session.channel.isReady()) return
    const peer = findPeer(id)
    if (!peer || peerCandidateBases(peer).length === 0) return
    const ts = now()
    if (ts - (lastDirectUpgradeProbe.get(id) || 0) < DIRECT_UPGRADE_COOLDOWN_MS) return
    lastDirectUpgradeProbe.set(id, ts)
    void connectPeerDirect(peer)
  }

  /* ------------------------------------------------ 直连多链路竞速 */

  function peerCandidateBases(peer) {
    const seen = new Set()
    const out = []
    const push = (base) => {
      if (!base || seen.has(base)) return
      seen.add(base)
      out.push(base)
    }
    push(peer.activeUrl)
    push(peer.urls?.lan)
    if (Array.isArray(peer.urls?.lanAlts)) {
      for (const alt of peer.urls.lanAlts) push(alt)
    }
    for (const key of ['tailscale', 'custom', 'tunnel', 'manual']) {
      push(peer.urls?.[key])
    }
    return out
  }

  async function dialSingleBase(base, { signal } = {}) {
    if (!isSecretUnlocked()) throw new Error('请先输入互通口令或由在线设备批准解锁')
    const ws = await connectWebSocket(toWsUrl(base, FED_WS_PATH), {
      timeoutMs: connectTimeoutMs,
      signal,
    })
    const channel = createFedChannel({
      sendRaw: (buf) => ws.sendBinary(buf),
      onRaw: (fn) => ws.onMessage((msg) => { if (Buffer.isBuffer(msg)) fn(msg) }),
      closeRaw: (code, reason) => ws.close(code, reason),
      secret: secretPlain,
      getSelfInfo: () => ({
        deviceId: identity.deviceId,
        deviceName: identity.deviceName,
        version: hostVersion(),
        urls: selfReachableUrls(),
      }),
      getRevoked: revokedSet,
      now,
      transportKind: 'direct',
      transportUrl: base,
    })
    registerChannelHandlers(channel)
    ws.onClose(({ reason }) => channel._notifyRawClosed(reason || 'ws_closed'))
    ws.onError((err) => channel._notifyRawClosed(err?.message || 'ws_error'))
    try {
      const peerInfo = await channel.ready
      return { channel, peerInfo, base }
    } catch (error) {
      channel.close('handshake_failed')
      throw error
    }
  }

  async function connectPeerDirect(peer) {
    if (!identity?.enabled || !isSecretUnlocked() || !peer) return null
    const id = peer.deviceId
    const existing = liveSessions.get(id)
    if (existing && existing.transport !== 'relay' && existing.channel.isReady()) return existing
    if (dialingPeers.has(id)) return dialingPeers.get(id)

    const bases = peerCandidateBases(peer)
    if (!bases.length) return null

    const task = (async () => {
      const ac = new AbortController()
      let settled = false
      let winner = null
      let lastError = null

      const attempts = bases.map((base) => dialSingleBase(base, { signal: ac.signal })
        .then((res) => {
          if (settled) {
            res.channel.close('lost_race')
            return null
          }
          if (res.peerInfo.deviceId !== id) {
            res.channel.close('device_id_mismatch')
            throw new Error('对端设备 ID 不匹配')
          }
          settled = true
          winner = res
          ac.abort()
          return res
        })
        .catch((error) => {
          lastError = error
          return null
        }))

      await new Promise((resolve) => {
        let remaining = attempts.length
        for (const p of attempts) {
          p.then((res) => {
            if (res) { resolve(res); return }
            remaining -= 1
            if (remaining === 0) resolve(null)
          })
        }
      })

      if (winner) {
        return attachVerifiedChannel(winner.channel, winner.peerInfo, { transport: 'direct', url: winner.base })
      }
      const prev = peerRetryState.get(id) || { timer: null, attempt: 0, lastError: '' }
      prev.lastError = lastError instanceof Error ? lastError.message : String(lastError || '连接失败')
      peerRetryState.set(id, prev)
      if (running && identity?.enabled && isSecretUnlocked() && !liveSessions.has(id)) {
        schedulePeerReconnect(id)
      }
      return null
    })().finally(() => {
      dialingPeers.delete(id)
    })

    dialingPeers.set(id, task)
    return task
  }

  function schedulePeerReconnect(deviceId) {
    if (!running || !identity?.enabled || !isSecretUnlocked()) return
    const id = String(deviceId || '').toLowerCase()
    if (liveSessions.has(id) || revokedSet().has(id)) return
    const prev = peerRetryState.get(id) || { timer: null, attempt: 0, lastError: '' }
    if (prev.timer) return
    const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * (2 ** Math.min(prev.attempt, 4)))
    prev.attempt += 1
    prev.timer = setTimeout(() => {
      prev.timer = null
      const peer = findPeer(id)
      if (!running || !identity?.enabled || !isSecretUnlocked() || !peer || liveSessions.has(id)) return
      void connectPeerDirect(peer)
    }, delay)
    prev.timer.unref?.()
    peerRetryState.set(id, prev)
  }

  /* ------------------------------------------------ Relay 房间客户端 */

  function closeRelayConnection() {
    relayGeneration += 1
    if (relayRetryTimer) {
      clearTimeout(relayRetryTimer)
      relayRetryTimer = null
    }
    for (const [, link] of relayVirtualLinks) {
      link.channel?._notifyRawClosed('relay_closed')
    }
    relayVirtualLinks.clear()
    if (relayWs) {
      const ws = relayWs
      relayWs = null
      relaySupportsBinary = false
      try { ws.close(1000, 'stop') } catch { /* 已关 */ }
    }
    relayStatus = { connected: false, error: '', url: identity?.relayUrl || '' }
  }

  function dropRelayVirtualChannel(pid, link, reason) {
    if (relayVirtualLinks.get(pid) === link) relayVirtualLinks.delete(pid)
    link.channel?._notifyRawClosed(reason)
  }

  function ensureRelayVirtualChannel(peerId, { cid = '', replace = false } = {}) {
    const id = String(peerId || '').toLowerCase()
    if (!DEVICE_ID_RE.test(id) || !identity?.enabled || !isSecretUnlocked() || id === identity.deviceId || revokedSet().has(id)) return null
    const live = liveSessions.get(id)
    if (live && live.transport !== 'relay' && live.channel.isReady()) return null
    const existing = relayVirtualLinks.get(id)
    if (existing) {
      // Relay 返回的 cid 是“当前这条中转 WS 连接”的标识：对端重连后 cid 变化，旧虚通道已不可能再通，
      // 必须换掉；同时旧连接迟到的 left 因为 cid 不匹配会被忽略，不会再误杀新通道。
      const stale = replace || Boolean(cid && existing.peerCid && existing.peerCid !== cid)
      if (!stale) {
        if (cid && !existing.peerCid) existing.peerCid = cid
        return existing
      }
      dropRelayVirtualChannel(id, existing, 'relay_peer_reconnected')
    }

    const listeners = new Set()
    const link = { onRaw: listeners, channel: null, peerCid: String(cid || ''), leaveVerify: false }
    relayVirtualLinks.set(id, link)

    const channel = createFedChannel({
      sendRaw: (buf) => {
        if (!relayWs || !relayWs.isOpen()) return false
        if (relaySupportsBinary) {
          return relayWs.sendBinary(encodeRelayBinForward(id, buf))
        }
        return relayWs.sendText(JSON.stringify({
          r: 'fwd',
          from: identity.deviceId,
          to: id,
          d: Buffer.from(buf).toString('base64'),
        }))
      },
      onRaw: (fn) => {
        listeners.add(fn)
        return () => listeners.delete(fn)
      },
      closeRaw: () => {
        if (relayVirtualLinks.get(id) === link) relayVirtualLinks.delete(id)
      },
      secret: secretPlain,
      getSelfInfo: () => ({
        deviceId: identity.deviceId,
        deviceName: identity.deviceName,
        version: hostVersion(),
        urls: selfReachableUrls(),
      }),
      getRevoked: revokedSet,
      now,
      transportKind: 'relay',
      transportUrl: identity.relayUrl,
    })
    link.channel = channel
    registerChannelHandlers(channel)
    channel.onClose(() => {
      if (relayVirtualLinks.get(id) === link) relayVirtualLinks.delete(id)
    })
    void channel.ready.then((peerInfo) => {
      if (relayVirtualLinks.get(id) !== link) {
        channel.close('superseded')
        return
      }
      if (peerInfo.deviceId !== id) {
        channel.close('relay_peer_mismatch')
        return
      }
      attachVerifiedChannel(channel, peerInfo, { transport: 'relay', url: identity.relayUrl || '' })
    }).catch(() => {
      if (relayVirtualLinks.get(id) === link) relayVirtualLinks.delete(id)
    })
    return link
  }

  function dispatchRelayPayload(pid, buf, cid = '') {
    if (!Buffer.isBuffer(buf) || !buf.length) return
    let link = ensureRelayVirtualChannel(pid, { cid })
    if (!link) return
    // 对端重连时会在新连接上重发明文 hello；如果旧虚通道还活着（relay 的 joined/left 还在路上），
    // 把新 hello 喂给旧通道只会被当成「重复的握手帧」把两边都拆掉，这里直接换新通道再喂。
    if (buf[0] === FED_WIRE_HELLO && link.channel?.isReady()) {
      link = ensureRelayVirtualChannel(pid, { cid, replace: true })
      if (!link) return
    }
    for (const fn of [...link.onRaw]) {
      try { fn(buf) } catch { /* 忽略 */ }
    }
  }

  function handleRelayPeerLeft(pid, cid = '') {
    const link = relayVirtualLinks.get(pid)
    if (!link) return
    if (cid && link.peerCid) {
      // 旧连接被新连接替换后迟到的 left 带的是旧 cid，直接忽略；只有当前连接真正离开才拆。
      if (link.peerCid !== cid) return
      dropRelayVirtualChannel(pid, link, 'relay_peer_left')
      return
    }
    if (link.leaveVerify) return
    // 兼容旧版中转（不带 cid）：先用一次轻量 RPC 确认通道真的断了，避免把替换瞬间的迟到 left 当成下线。
    link.leaveVerify = true
    const channel = link.channel
    const finish = (alive) => {
      link.leaveVerify = false
      if (relayVirtualLinks.get(pid) !== link) return
      if (alive && channel?.isReady()) return
      dropRelayVirtualChannel(pid, link, 'relay_peer_left')
    }
    if (!channel?.isReady()) {
      setTimeout(() => finish(Boolean(channel?.isReady())), 500).unref?.()
      return
    }
    channel.call('state.get', {}, { timeoutMs: 1500 }).then(() => finish(true)).catch(() => finish(false))
  }

  /** 实际连接的中转地址：自定义地址留空且已登录 GitHub 时自动走官方默认中转，不把默认域名暴露到 UI。 */
  function activeRelayUrl() {
    if (!identity) return ''
    if (identity.relayUrl) return identity.relayUrl
    return identity.account ? normalizeRelayUrl(defaultRelayUrl) : ''
  }

  function scheduleRelayReconnect(errorMsg = '') {
    if (!running || !identity?.enabled || !activeRelayUrl()) return
    relayStatus = { connected: false, error: errorMsg, url: identity.relayUrl || '' }
    if (relayRetryTimer) return
    const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * (2 ** Math.min(relayAttempt, 4)))
    relayAttempt += 1
    relayRetryTimer = setTimeout(() => {
      relayRetryTimer = null
      void connectRelay()
    }, delay)
    relayRetryTimer.unref?.()
  }

  async function connectRelay() {
    const targetRelayUrl = activeRelayUrl()
    if (!running || !identity?.enabled || !targetRelayUrl) return
    if (relayWs && relayWs.isOpen()) return
    const gen = ++relayGeneration
    const roomId = deriveRelayRoomId({ userId: identity.userId, secret: secretPlain })
    const inviteQuery = relayTokenPlain ? `?invite=${encodeURIComponent(relayTokenPlain)}` : ''
    const endpoint = `${targetRelayUrl}/room/${roomId}${inviteQuery}`
    try {
      const ws = await connectWebSocket(endpoint, { timeoutMs: connectTimeoutMs })
      if (gen !== relayGeneration || !running || !identity?.enabled) {
        ws.close(1000, 'superseded')
        return
      }
      relayWs = ws
      relaySupportsBinary = false
      relayAttempt = 0
      relayStatus = { connected: true, error: '', url: identity.relayUrl || '' }
      onChange()

      ws.onMessage((raw) => {
        if (Buffer.isBuffer(raw)) {
          const decoded = decodeRelayBinForward(raw)
          if (!decoded) return
          dispatchRelayPayload(decoded.from, decoded.payload)
          return
        }
        let msg
        try { msg = JSON.parse(raw) } catch { return }
        if (!msg || typeof msg !== 'object') return

        if (msg.r === 'peers') {
          if (msg.bin === 1) relaySupportsBinary = true
          const list = Array.isArray(msg.peers) ? msg.peers : []
          const cidByPeer = new Map()
          if (Array.isArray(msg.details)) {
            for (const item of msg.details) {
              if (item && typeof item.id === 'string' && typeof item.cid === 'string' && item.cid) {
                cidByPeer.set(item.id.toLowerCase(), item.cid)
              }
            }
          }
          for (const pid of list) {
            ensureRelayVirtualChannel(pid, { cid: cidByPeer.get(String(pid).toLowerCase()) || '' })
          }
          return
        }
        if (msg.r === 'joined' && typeof msg.from === 'string') {
          ensureRelayVirtualChannel(msg.from, { cid: typeof msg.cid === 'string' ? msg.cid : '' })
          return
        }
        if (msg.r === 'left' && typeof msg.from === 'string') {
          handleRelayPeerLeft(msg.from.toLowerCase(), typeof msg.cid === 'string' ? msg.cid : '')
          return
        }
        if (msg.r === 'fwd' && typeof msg.from === 'string' && typeof msg.d === 'string') {
          const pid = msg.from.toLowerCase()
          let buf
          try { buf = Buffer.from(msg.d, 'base64') } catch { return }
          dispatchRelayPayload(pid, buf)
        }
      })

      ws.onClose(({ reason }) => {
        if (gen !== relayGeneration) return
        if (relayWs === ws) {
          relayWs = null
          relaySupportsBinary = false
        }
        for (const [, link] of relayVirtualLinks) {
          link.channel?._notifyRawClosed(reason || 'relay_disconnected')
        }
        relayVirtualLinks.clear()
        relayStatus = { connected: false, error: reason || '', url: identity?.relayUrl || '' }
        onChange()
        scheduleRelayReconnect(reason || '')
      })

      ws.sendText(JSON.stringify({
        r: 'join',
        from: identity.deviceId,
        ready: isSecretUnlocked(),
        name: identity.deviceName,
      }))
    } catch (error) {
      if (gen !== relayGeneration) return
      const message = error instanceof Error ? error.message : String(error)
      onLog(`中转连接失败：${message}`)
      scheduleRelayReconnect(message)
      onChange()
    }
  }

  /* ------------------------------------------------ 网关入站 WS 与局域网发现 */

  function allowUpgradeRate(ip) {
    const key = String(ip || 'unknown')
    const t = now()
    const bucket = upgradeRateBuckets.get(key)
    if (!bucket || t - bucket.start >= RATE_WINDOW_MS) {
      if (upgradeRateBuckets.size >= RATE_MAX_ENTRIES && !upgradeRateBuckets.has(key)) {
        for (const [k, b] of upgradeRateBuckets) {
          if (t - b.start >= RATE_WINDOW_MS) upgradeRateBuckets.delete(k)
        }
        if (upgradeRateBuckets.size >= RATE_MAX_ENTRIES) {
          const oldest = upgradeRateBuckets.keys().next().value
          if (oldest) upgradeRateBuckets.delete(oldest)
        }
      }
      upgradeRateBuckets.set(key, { start: t, count: 1 })
      return true
    }
    bucket.count += 1
    return bucket.count <= RATE_MAX_UPGRADES
  }

  function handleGatewayUpgrade(req, socket, head, ctx = {}) {
    const pathname = String(ctx.pathname || '')
    if (pathname !== FED_WS_PATH) return false
    if (!identity?.enabled || !isSecretUnlocked()) {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
      return true
    }
    if (!allowUpgradeRate(ctx.clientIP)) {
      socket.end('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n')
      return true
    }
    const ws = acceptWebSocket(req, socket, head)
    if (!ws) {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
      return true
    }
    const channel = createFedChannel({
      sendRaw: (buf) => ws.sendBinary(buf),
      onRaw: (fn) => ws.onMessage((msg) => { if (Buffer.isBuffer(msg)) fn(msg) }),
      closeRaw: (code, reason) => ws.close(code, reason),
      secret: secretPlain,
      getSelfInfo: () => ({
        deviceId: identity.deviceId,
        deviceName: identity.deviceName,
        version: hostVersion(),
        urls: selfReachableUrls(),
      }),
      getRevoked: revokedSet,
      now,
      transportKind: 'inbound',
      transportUrl: '',
    })
    registerChannelHandlers(channel)
    ws.onClose(({ reason }) => channel._notifyRawClosed(reason || 'ws_closed'))
    ws.onError((err) => channel._notifyRawClosed(err?.message || 'ws_error'))
    void channel.ready.then((peerInfo) => {
      attachVerifiedChannel(channel, peerInfo, { transport: 'inbound', url: '' })
    }).catch((error) => {
      onLog(`拒绝多端连接（${error?.message || error}）${ctx.clientIP ? ` 来自 ${ctx.clientIP}` : ''}`)
    })
    return true
  }

  function discoveryReply({ nonce, port = 0, lanUrl = '' } = {}) {
    if (!identity?.enabled || !isSecretUnlocked()) return null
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

  function sendQuery() {
    if (!discoverySocket || !identity?.enabled || !isSecretUnlocked()) return
    const t = now()
    if (pendingNonces.size >= 64) {
      for (const [k, exp] of pendingNonces) {
        if (exp <= t) pendingNonces.delete(k)
      }
      while (pendingNonces.size >= 64) {
        const oldest = pendingNonces.keys().next().value
        if (!oldest) break
        pendingNonces.delete(oldest)
      }
    }
    const nonce = randomBytes(8).toString('hex')
    pendingNonces.set(nonce, t + 120_000)
    const payload = Buffer.from(JSON.stringify({
      magic: FED_DISCOVERY_MAGIC,
      type: 'fed-query',
      nonce,
    }), 'utf8')
    for (const target of broadcastTargets()) {
      try { discoverySocket.send(payload, Number(discoveryPort), target, () => {}) } catch { /* 忽略 */ }
    }
  }

  function startDiscovery() {
    if (discoverySocket || !identity?.enabled || !isSecretUnlocked()) return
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
      if (msg.length > 1024) return
      let parsed
      try { parsed = JSON.parse(msg.toString('utf8')) } catch { return }
      if (!parsed || parsed.magic !== FED_DISCOVERY_MAGIC || parsed.type !== 'fed-reply') return
      if (!identity?.enabled || !isSecretUnlocked()) return
      const nonce = String(parsed.nonce || '')
      const expires = pendingNonces.get(nonce)
      if (!expires || expires <= now()) return
      if (!verifyFedDiscoveryReply({ secret: secretPlain, payload: parsed, nonce })) return
      const deviceId = String(parsed.deviceId || '').toLowerCase()
      if (!DEVICE_ID_RE.test(deviceId) || deviceId === identity.deviceId) return
      if (revokedSet().has(deviceId)) return

      let lanUrl = ''
      if (parsed.lanUrl) {
        try { lanUrl = normalizeBaseUrl(parsed.lanUrl) } catch { lanUrl = '' }
      }
      const peer = upsertPeer(deviceId, {
        name: parsed.name,
        version: parsed.version,
        urls: lanUrl ? { lan: lanUrl } : undefined,
        lastSeenAt: now(),
      })
      if (peer && lanUrl) void connectPeerDirect(peer)
      onChange()
    })
    socket.bind(0, () => {
      try { socket.setBroadcast(true) } catch { /* 忽略 */ }
      discoverySocket = socket
      sendQuery()
      if (queryIntervalMs > 0) {
        queryTimer = setInterval(sendQuery, queryIntervalMs)
        queryTimer.unref?.()
      }
    })
  }

  function stopDiscovery() {
    if (queryTimer) {
      clearInterval(queryTimer)
      queryTimer = null
    }
    if (!discoverySocket) return
    try { discoverySocket.close() } catch { /* 已关 */ }
    discoverySocket = null
    pendingNonces.clear()
  }

  /* ------------------------------------------------ GitHub OAuth 登录与短口令解锁 */

  function startGithubLogin({ callbackOrigin, relayUrl = '' } = {}) {
    const t = now()
    for (const [k, v] of oauthStates) {
      if (v.expiresAt <= t) oauthStates.delete(k)
    }
    const resolvedRelay = normalizeRelayUrl(relayUrl || identity?.relayUrl || defaultRelayUrl)
    const httpBase = relayHttpOrigin(resolvedRelay)
    const state = randomBytes(16).toString('hex')
    oauthStates.set(state, { relayUrl: resolvedRelay, expiresAt: t + OAUTH_STATE_TTL_MS })
    const authorizeUrl = new URL(`${httpBase}/auth/github/start`)
    authorizeUrl.searchParams.set('state', state)
    authorizeUrl.searchParams.set('callback', `${String(callbackOrigin || '').replace(/\/+$/, '')}/api/federation/oauth/callback`)
    // 前端统一用 window.open 打开（浏览器开新标签，Electron 由 setWindowOpenHandler 调 shell.openExternal），
    // 避免 Windows cmd /c start 拒绝带 & 和 % 的 OAuth URL，也避免重复弹两个标签页。
    return { ok: true, authorizeUrl: authorizeUrl.href, relayUrl: resolvedRelay }
  }

  function completeGithubLogin({ state, token, uid, login, name = '', secret = '' } = {}) {
    const cleanState = String(state || '').trim()
    const record = oauthStates.get(cleanState)
    oauthStates.delete(cleanState)
    if (!record || record.expiresAt <= now()) {
      throw new Error('登录状态已过期，请回到 DSH-X 重新点击 GitHub 登录')
    }
    const cleanUid = String(uid || '').trim().toLowerCase()
    const cleanLogin = String(login || '').trim().slice(0, 64)
    const cleanToken = String(token || '').trim()
    const cleanSecret = String(secret || '').trim().toLowerCase()
    if (!cleanUid || !cleanLogin || !cleanToken || !/^[0-9a-f]{64}$/.test(cleanSecret)) {
      throw new Error('登录回调缺少必要的账号凭证')
    }

    const derivedUserId = userIdFromAccountUid(cleanUid)
    const account = { provider: 'github', uid: cleanUid, login: cleanLogin, name: cleanName(name, cleanLogin) }

    stop()
    const defaultNormalized = normalizeRelayUrl(defaultRelayUrl)
    const customRelayUrl = record.relayUrl && record.relayUrl !== defaultNormalized ? record.relayUrl : ''
    if (identity && identity.userId === derivedUserId) {
      identity.account = account
      identity.enabled = true
      identity.relayUrl = customRelayUrl
      identity.relayInvite = secretStore.protect(cleanToken)
      identity.secret = secretStore.protect(cleanSecret)
      secretPlain = cleanSecret
      relayTokenPlain = cleanToken
    } else {
      bridgeManager.closeAll()
      identity = createIdentityFrom({
        userId: derivedUserId,
        secret: cleanSecret,
        account,
        relayUrl: customRelayUrl,
        relayToken: cleanToken,
      })
      secretPlain = cleanSecret
      relayTokenPlain = cleanToken
    }
    persistNow()
    start()
    onChange()
    onLog(`已使用 GitHub 账号 @${cleanLogin} 登录并自动开启多端互通`)
    return getIdentityView()
  }

  /* ------------------------------------------------ 对外本地管理 API */

  function getIdentityView({ includeSecret = true } = {}) {
    if (!identity) {
      return {
        enabled: false,
        hasIdentity: false,
        unlocked: false,
        account: null,
        deviceId: '',
        deviceName: cleanName(osHostname(), 'DSH-X'),
        userId: '',
        code: '',
        qrSvg: '',
        relayUrl: '',
        relayInvite: '',
        relayStatus: { connected: false, error: '', url: '' },
        createdAt: '',
        rotatedAt: '',
        revoked: [],
        peers: [],
      }
    }
    const code = (includeSecret && isSecretUnlocked())
      ? encodeUserCode({ userId: identity.userId, secret: secretPlain })
      : ''
    return {
      enabled: identity.enabled,
      hasIdentity: true,
      unlocked: isSecretUnlocked(),
      account: identity.account ? { ...identity.account } : null,
      deviceId: identity.deviceId,
      deviceName: identity.deviceName,
      userId: identity.userId,
      code,
      relayUrl: identity.relayUrl || '',
      relayInvite: includeSecret ? relayTokenPlain : '',
      relayStatus: { ...relayStatus },
      createdAt: identity.createdAt,
      rotatedAt: identity.rotatedAt,
      revoked: identity.revoked.map((item) => ({ ...item })),
      peers: deviceSummaries(),
    }
  }

  async function getIdentityViewWithQr({ includeSecret = true } = {}) {
    const view = getIdentityView({ includeSecret })
    if (!view.code) return { ...view, qrSvg: '' }
    const { renderQrSvg } = await import('../qrcode.js')
    return { ...view, qrSvg: renderQrSvg(view.code, { size: 200, margin: 2 }) }
  }

  function describePeerSync(peer) {
    const session = liveSessions.get(peer.deviceId)
    const online = Boolean(session && session.channel.isReady())
    const snap = session?.snapshot || null
    const retry = peerRetryState.get(peer.deviceId)
    return {
      deviceId: peer.deviceId,
      name: snap?.deviceName || peer.name || '',
      version: snap?.version || peer.version || '',
      dshHome: snap?.dshHome || '',
      online,
      transport: online ? session.transport : '',
      error: online ? '' : (retry?.lastError || ''),
      lastSeenAt: peer.lastSeenAt || 0,
      urls: { ...peer.urls },
      activeUrl: online ? (session.url || peer.activeUrl || '') : (peer.activeUrl || ''),
      capabilities: { federation: 2, ws: true, bridge: true },
      counts: snap ? {
        instances: Array.isArray(snap.instances) ? snap.instances.length : 0,
        launches: Array.isArray(snap.launches) ? snap.launches.length : 0,
      } : null,
      launches: Array.isArray(snap?.launches) ? snap.launches : [],
      instances: Array.isArray(snap?.instances) ? snap.instances : [],
    }
  }

  async function getState({ refresh = false } = {}) {
    if (!identity) {
      return { enabled: false, unlocked: false, self: null, relay: { connected: false, error: '', url: '' }, devices: [], updatedAt: now() }
    }
    if (refresh && identity.enabled && isSecretUnlocked()) {
      sendQuery()
      await Promise.all(identity.peers.map((peer) => {
        if (!liveSessions.has(peer.deviceId)) return connectPeerDirect(peer)
        return liveSessions.get(peer.deviceId).channel.call('state.get', {}, { timeoutMs: 4000 })
          .then((snap) => {
            const s = liveSessions.get(peer.deviceId)
            if (s) s.snapshot = snap
          })
          .catch(() => {})
      }))
    }
    return {
      enabled: identity.enabled,
      unlocked: isSecretUnlocked(),
      self: {
        deviceId: identity.deviceId,
        deviceName: identity.deviceName,
        userId: identity.userId,
        version: hostVersion(),
      },
      relay: { ...relayStatus },
      devices: identity.peers.map(describePeerSync),
      updatedAt: now(),
    }
  }

  async function getOverview({ refresh = false } = {}) {
    if (!identity || !identity.enabled || !isSecretUnlocked()) return { enabled: false, devices: [], updatedAt: now() }
    if (refresh) {
      await Promise.all(identity.peers.map(async (peer) => {
        const session = liveSessions.get(peer.deviceId)
        if (!session?.channel.isReady()) {
          await connectPeerDirect(peer)
          return
        }
        try {
          session.snapshot = await session.channel.call('state.get', {}, { timeoutMs: 4000 })
        } catch { /* 保持最近快照 */ }
      }))
    }
    const devices = identity.peers.map((peer) => {
      const session = liveSessions.get(peer.deviceId)
      const online = Boolean(session && session.channel.isReady())
      const snap = session?.snapshot || null
      return {
        deviceId: peer.deviceId,
        name: snap?.deviceName || peer.name || '',
        version: snap?.version || peer.version || '',
        online,
        transport: online ? session.transport : '',
        error: online ? '' : (peerRetryState.get(peer.deviceId)?.lastError || ''),
        launches: Array.isArray(snap?.launches) ? snap.launches : [],
        instances: Array.isArray(snap?.instances) ? snap.instances : [],
      }
    })
    return { enabled: true, devices, updatedAt: now() }
  }

  function disconnectAllSessions(reason = 'stopped') {
    for (const [, retry] of peerRetryState) {
      if (retry.timer) clearTimeout(retry.timer)
    }
    peerRetryState.clear()
    for (const [, session] of [...liveSessions]) {
      session.channel.close(reason)
    }
    liveSessions.clear()
    closeRelayConnection()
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
    stop()
    start()
    onChange()
    onLog('已加入同一用户的多端互通')
    return getIdentityView()
  }

  function leave() {
    stop()
    bridgeManager.closeAll()
    authCache.clear()
    identity = null
    secretPlain = ''
    relayTokenPlain = ''
    try {
      if (existsSync(file)) unlinkSync(file)
    } catch { /* 忽略 */ }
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
    bridgeManager.closeAll()
    start()
    onChange()
    onLog('端到端密钥已轮换：其他设备需要重新批准或输入新口令')
    return getIdentityView()
  }

  function setDeviceName(name) {
    if (!identity) throw new Error('还没有登录多端互通')
    const clean = cleanName(name)
    if (!clean) throw new Error('设备名称不能为空')
    identity.deviceName = clean
    persistNow()
    void broadcastSnapshot()
    onChange()
    return getIdentityView()
  }

  function setRelayConfig({ relayUrl = '', relayInvite } = {}) {
    if (!identity) throw new Error('还没有加入多端互通')
    const normalized = normalizeRelayUrl(relayUrl)
    const defaultNormalized = normalizeRelayUrl(defaultRelayUrl)
    identity.relayUrl = normalized && normalized !== defaultNormalized ? normalized : ''
    if (relayInvite !== undefined) {
      const cleanToken = String(relayInvite || '').trim().slice(0, 512)
      relayTokenPlain = cleanToken
      identity.relayInvite = cleanToken ? secretStore.protect(cleanToken) : ''
    }
    persistNow()
    closeRelayConnection()
    if (running && identity.enabled && activeRelayUrl()) {
      relayAttempt = 0
      void connectRelay()
    }
    onChange()
    return getIdentityView()
  }

  function revoke(deviceId) {
    if (!identity) throw new Error('还没有登录多端互通')
    const id = String(deviceId || '').trim().toLowerCase()
    if (!DEVICE_ID_RE.test(id)) throw new Error('设备 ID 格式不对')
    if (!identity.revoked.some((item) => item.deviceId === id)) {
      identity.revoked.unshift({ deviceId: id, at: isoNow(now()) })
      identity.revoked = identity.revoked.slice(0, MAX_REVOKED)
    }
    identity.peers = identity.peers.filter((peer) => peer.deviceId !== id)
    const session = liveSessions.get(id)
    if (session) {
      liveSessions.delete(id)
      session.channel.close('revoked')
    }
    const vlink = relayVirtualLinks.get(id)
    if (vlink) {
      relayVirtualLinks.delete(id)
      vlink.channel?.close('revoked')
    }
    const retry = peerRetryState.get(id)
    if (retry?.timer) clearTimeout(retry.timer)
    peerRetryState.delete(id)
    bridgeManager.closeDevice(id)
    persistNow()
    onChange()
    onLog(`已撤销设备 ${id}`)
    return getIdentityView()
  }

  function unrevoke(deviceId) {
    if (!identity) throw new Error('还没有登录多端互通')
    const id = String(deviceId || '').trim().toLowerCase()
    if (!DEVICE_ID_RE.test(id)) throw new Error('设备 ID 格式不对')
    identity.revoked = identity.revoked.filter((item) => item.deviceId !== id)
    persistNow()
    onChange()
    onLog(`已解除设备 ${id} 的撤销状态`)
    return getIdentityView()
  }

  async function addPeer(url) {
    if (!identity?.enabled || !isSecretUnlocked()) throw new Error('请先登录并解锁多端互通')
    const base = normalizeBaseUrl(url)
    const { channel, peerInfo } = await dialSingleBase(base)
    if (revokedSet().has(peerInfo.deviceId)) {
      channel.close('revoked')
      throw new Error('这台设备已被撤销，请先在已撤销列表里解除撤销')
    }
    const peer = upsertPeer(peerInfo.deviceId, {
      name: peerInfo.deviceName,
      version: peerInfo.version,
      urls: { ...(peerInfo.urls || {}), manual: base },
      lastSeenAt: now(),
    })
    if (!peer) {
      channel.close('peer_limit')
      throw new Error('设备数量已达上限')
    }
    const session = attachVerifiedChannel(channel, peerInfo, { transport: 'direct', url: base })
    try {
      const snap = await channel.call('state.get', {}, { timeoutMs: 4000 })
      if (session) session.snapshot = snap
    } catch { /* 等待自动快照 */ }
    persistNow()
    onChange()
    return describePeerSync(peer)
  }

  async function requireActiveSession(deviceId) {
    if (!identity?.enabled || !isSecretUnlocked()) throw new Error('多端互通未就绪')
    const id = String(deviceId || '').trim().toLowerCase()
    const peer = findPeer(id)
    if (!peer) throw new Error('设备不存在')
    let session = liveSessions.get(id)
    if (!session || !session.channel.isReady()) {
      session = await connectPeerDirect(peer)
    }
    if (!session || !session.channel.isReady()) throw new Error('对端设备当前离线')
    return session
  }

  async function refreshPeer(deviceId) {
    const peer = findPeer(deviceId)
    if (!peer) throw new Error('设备不存在')
    const session = liveSessions.get(peer.deviceId)
    if (!session || !session.channel.isReady()) {
      await connectPeerDirect(peer)
    } else {
      try {
        session.snapshot = await session.channel.call('state.get', {}, { timeoutMs: 4000 })
      } catch { /* 保持原态 */ }
    }
    onChange()
    return describePeerSync(peer)
  }

  async function peerState(deviceId) {
    const session = await requireActiveSession(deviceId)
    const snap = await session.channel.call('state.get', {}, { timeoutMs: 5000 })
    session.snapshot = snap
    return snap
  }

  async function peerAction(deviceId, action, payload = {}) {
    if (!['start', 'stop', 'restart'].includes(action)) throw new Error('不支持的操作')
    const session = await requireActiveSession(deviceId)
    const method = action === 'start' ? 'launch.start'
      : action === 'stop' ? 'instance.stop'
        : 'instance.restart'
    const result = await session.channel.call(method, {
      ...(payload.launchId ? { launchId: String(payload.launchId) } : {}),
      ...(payload.key ? { key: String(payload.key) } : {}),
      ...(payload.version ? { version: String(payload.version) } : {}),
      ...(payload.profile ? { profile: String(payload.profile) } : {}),
    }, { timeoutMs: ACTION_RPC_TIMEOUT_MS })
    if (result && typeof result === 'object' && result.snapshot && typeof result.snapshot === 'object') {
      // 新版对端已在动作返回里附带最新快照，省去额外一次 state.get 往返 RTT
      session.snapshot = result.snapshot
      delete result.snapshot
    } else {
      try {
        session.snapshot = await session.channel.call('state.get', {}, { timeoutMs: 4000 })
      } catch { /* 等待推送 */ }
    }
    onChange()
    return result
  }

  async function peerLogs(deviceId, { key = '', limit = 200 } = {}) {
    const session = await requireActiveSession(deviceId)
    return session.channel.call('instance.logs', {
      key: String(key || ''),
      limit: Math.max(1, Math.min(500, Number(limit) || 200)),
    }, { timeoutMs: 10_000 })
  }

  async function peerCore(deviceId, corePath, { method = 'GET' } = {}) {
    const clean = String(corePath || '')
    if (!clean.startsWith('/api/')) throw new Error('只支持代理 core 的 /api/ 路径')
    const session = await requireActiveSession(deviceId)
    return session.channel.call('core.request', { path: clean, method }, { timeoutMs: CORE_RPC_TIMEOUT_MS })
  }

  async function peerRequestPayload(deviceId, corePath, { method = 'GET', headers = {}, body = null, timeoutMs = 120_000 } = {}) {
    const clean = String(corePath || '')
    if (!clean.startsWith('/api/')) throw new Error('只支持代理 core 的 /api/ 路径')
    const session = await requireActiveSession(deviceId)
    const bodyBuf = body ? (Buffer.isBuffer(body) ? body : Buffer.from(body)) : null
    if (bodyBuf && bodyBuf.length > FED_HTTP_MAX_BODY_BYTES) {
      throw new Error('请求数据体积超过互通单次传输限制')
    }
    const callTimeout = Math.max(5000, Math.min(15 * 60_000, Number(timeoutMs) || 120_000))
    const reqCompressed = await maybeCompressPayload(bodyBuf)
    const resp = await session.channel.call('core.http', {
      path: clean,
      method: String(method || 'GET').toUpperCase(),
      headers: headers && typeof headers === 'object' ? headers : {},
      bin: 1,
      ...(reqCompressed.enc ? { enc: reqCompressed.enc } : {}),
      timeoutMs: callTimeout,
    }, {
      timeoutMs: callTimeout,
      ...(reqCompressed.buf.length > 0 ? { binary: reqCompressed.buf } : {}),
    })
    const respBody = await decodeRpcPayload(resp?.__binary, resp?.bodyBase64, resp?.enc)
    return {
      ok: Boolean(resp?.ok),
      status: Number(resp?.status || 502),
      contentType: String(resp?.contentType || 'application/json; charset=utf-8'),
      headers: resp?.headers && typeof resp.headers === 'object' ? resp.headers : {},
      body: respBody,
      text: respBody.toString('utf8'),
    }
  }

  async function peerOpen(deviceId, instanceKey) {
    const key = String(instanceKey || '').trim()
    if (!key) throw new Error('缺少实例 ID')
    const session = await requireActiveSession(deviceId)
    const snap = session.snapshot || await session.channel.call('state.get', {}, { timeoutMs: 4000 })
    const inst = (Array.isArray(snap?.instances) ? snap.instances : []).find((item) => (
      String(item?.key || '') === key && (item?.status === 'running' || item?.status === 'starting')
    ))
    if (!inst) {
      const error = new Error('实例没在运行，先在远端启动它')
      error.statusCode = 404
      throw error
    }
    return bridgeManager.ensureBridge(deviceId, key)
  }

  function triggerDiscover() {
    if (!identity?.enabled) return
    if (isSecretUnlocked()) {
      sendQuery()
      for (const peer of identity.peers) {
        if (!liveSessions.has(peer.deviceId)) void connectPeerDirect(peer)
      }
    }
    if (activeRelayUrl() && (!relayWs || !relayWs.isOpen())) {
      relayAttempt = 0
      void connectRelay()
    }
  }

  function start() {
    if (!identity?.enabled) return
    running = true
    if (isSecretUnlocked()) {
      startDiscovery()
      for (const peer of identity.peers) {
        void connectPeerDirect(peer)
      }
    }
    if (activeRelayUrl()) {
      void connectRelay()
    }
  }

  function stop() {
    running = false
    stopDiscovery()
    disconnectAllSessions('stopped')
    bridgeManager.closeAll()
    loopbackAgent.destroy()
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
    setRelayConfig,
    startGithubLogin,
    completeGithubLogin,
    revoke,
    unrevoke,
    addPeer,
    refreshPeer,
    triggerDiscover,
    peerState,
    peerCore,
    peerRequestPayload,
    listPeers: () => (identity?.enabled && isSecretUnlocked() ? identity.peers.map(describePeerSync) : []),
    peerOpen,
    peerAction,
    peerLogs,
    handleGatewayUpgrade,
    discoveryReply,
    notifyStateChanged: () => { void broadcastSnapshot() },
    start,
    stop,
    isEnabled: () => Boolean(identity?.enabled && isSecretUnlocked()),
    _debugInfo: () => ({
      file,
      hasIdentity: Boolean(identity),
      enabled: Boolean(identity?.enabled),
      unlocked: isSecretUnlocked(),
      account: identity?.account || null,
      deviceId: identity?.deviceId || '',
      userId: identity?.userId || '',
      relayUrl: identity?.relayUrl || '',
      peers: deviceSummaries(),
      liveCount: liveSessions.size,
      bridges: bridgeManager.list(),
    }),
  }
}
