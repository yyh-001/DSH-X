/**
 * DSH-X Relay 无状态个人令牌签发与校验工具（零依赖）。
 *
 * 令牌格式：v1.<base64url(JSON)>.<hmac-sha256前32位hex>
 * 支持字段：
 * - u: 唯一用户标识（如 gh:123456）
 * - l: 可选展示登录名（如 octocat）
 * - e: 过期时间戳（秒）
 * - m: 该用户房间允许的最大同时在线设备数
 */
import { createHmac, timingSafeEqual } from 'node:crypto'
import { fileURLToPath } from 'node:url'

const TOKEN_VERSION = 'v1'

function signPayload(secret, encodedPayload) {
  return createHmac('sha256', String(secret))
    .update(`dshx-relay-token|${TOKEN_VERSION}|${encodedPayload}`, 'utf8')
    .digest('hex')
    .slice(0, 32)
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a || ''), 'utf8')
  const right = Buffer.from(String(b || ''), 'utf8')
  return left.byteLength === right.byteLength && timingSafeEqual(left, right)
}

export function issueRelayToken({ secret, uid, login = '', days = 90, maxDevices = 8, now = Date.now() }) {
  const cleanSecret = String(secret || '').trim()
  const cleanUid = String(uid || '').trim().toLowerCase()
  if (!cleanSecret) throw new Error('缺少 RELAY_MASTER_SECRET')
  if (!/^[a-z0-9:._-]{1,64}$/.test(cleanUid)) throw new Error('uid 格式不合法')
  const exp = Math.floor(now / 1000) + Math.max(60, Math.round(Number(days || 90) * 86400))
  const max = Math.max(2, Math.min(32, Math.round(Number(maxDevices || 8))))
  const payload = { u: cleanUid, e: exp, m: max }
  const cleanLogin = String(login || '').trim().slice(0, 48)
  if (cleanLogin) payload.l = cleanLogin
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  const sig = signPayload(cleanSecret, encoded)
  return `${TOKEN_VERSION}.${encoded}.${sig}`
}

export function verifyRelayToken(token, { secret, revokedUids = new Set(), now = Date.now() }) {
  const raw = String(token || '').trim()
  const parts = raw.split('.')
  if (parts.length !== 3 || parts[0] !== TOKEN_VERSION) return { ok: false, reason: 'bad_format' }
  const [, encoded, sig] = parts
  if (!encoded || !/^[0-9a-f]{32}$/i.test(sig)) return { ok: false, reason: 'bad_format' }
  const expected = signPayload(secret, encoded)
  if (!safeEqual(expected, sig.toLowerCase())) return { ok: false, reason: 'bad_signature' }
  let payload
  try {
    payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'))
  } catch {
    return { ok: false, reason: 'bad_payload' }
  }
  const uid = String(payload?.u || '').trim().toLowerCase()
  const login = String(payload?.l || '').trim()
  const exp = Number(payload?.e || 0)
  const maxDevices = Math.max(2, Math.min(32, Number(payload?.m || 8)))
  if (!uid || !Number.isFinite(exp)) return { ok: false, reason: 'bad_payload' }
  if (revokedUids.has(uid)) return { ok: false, reason: 'revoked' }
  if (Math.floor(now / 1000) > exp) return { ok: false, reason: 'expired' }
  const boundRoomId = createHmac('sha256', String(secret))
    .update(`dshx-relay-bound-room|${uid}`, 'utf8')
    .digest('hex')
    .slice(0, 32)
  return { ok: true, uid, login, exp, maxDevices, boundRoomId }
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]
if (isMain) {
  const args = process.argv.slice(2)
  const getArg = (flag, fallback = '') => {
    const idx = args.indexOf(flag)
    return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : fallback
  }
  const secret = process.env.RELAY_MASTER_SECRET || getArg('--secret')
  const uid = getArg('--uid')
  const login = getArg('--login', '')
  const days = Number(getArg('--days', '90'))
  const maxDevices = Number(getArg('--max-devices', '8'))
  if (!secret || !uid) {
    console.error('用法：RELAY_MASTER_SECRET=<密钥> node relay/issue-token.mjs --uid <用户标识> [--login <用户名>] [--days 90] [--max-devices 8]')
    process.exit(1)
  }
  console.log(issueRelayToken({ secret, uid, login, days, maxDevices }))
}
