/**
 * HTTP 文本压缩的公共实现（零第三方依赖，只引 node:zlib）：
 * - negotiateEncoding / isCompressibleContentType / appendVaryHeader：协商与判断；
 * - compressBuffer / compressBufferSync / createCompressor：br / gzip 压缩。
 *
 * 单独成文件，供本机管理页（server.js / routes/http.js）和远程网关（remote-gateway.js）共用，
 * 同时不把远程网关的整套代码拖进 server.js 的冷启动路径（server-lazy-perf 用例要求它延迟加载）。
 */
import { promisify } from 'node:util'
import {
  brotliCompress,
  brotliCompressSync,
  constants as zlibConstants,
  createBrotliCompress,
  createGzip,
  gzip,
  gzipSync,
} from 'node:zlib'

/** 仅在响应体达到 1 KiB 时启用压缩，避免小载荷压缩反而膨胀并浪费 CPU。 */
export const COMPRESS_MIN_BYTES = 1024
const BROTLI_DYNAMIC_QUALITY = 4
const BROTLI_STATIC_QUALITY = 5
const GZIP_LEVEL = 6
const brotliCompressAsync = promisify(brotliCompress)
const gzipAsync = promisify(gzip)

/**
 * 解析 HTTP `Accept-Encoding` 请求头并协商压缩算法：
 * 优先选择 `br`（`q > 0`），其次 `gzip`（`q > 0`），均不支持时返回 `identity`。
 */
export function negotiateEncoding(acceptEncodingHeader) {
  if (!acceptEncodingHeader) return 'identity'
  const raw = Array.isArray(acceptEncodingHeader)
    ? acceptEncodingHeader.join(', ')
    : String(acceptEncodingHeader)
  if (!raw.trim()) return 'identity'

  const explicit = new Map()
  let wildcardQ = null

  for (const part of raw.split(',')) {
    const trimmed = part.trim()
    if (!trimmed) continue
    const segments = trimmed.split(';')
    let coding = segments[0].trim().toLowerCase()
    if (!coding) continue
    if (coding === 'x-gzip') coding = 'gzip'

    let q = 1
    let invalidQ = false
    for (let i = 1; i < segments.length; i++) {
      const param = segments[i].trim()
      if (!param) continue
      const eq = param.indexOf('=')
      if (eq === -1) continue
      const key = param.slice(0, eq).trim().toLowerCase()
      if (key !== 'q') continue
      const rawVal = param.slice(eq + 1).trim()
      const parsed = rawVal ? Number(rawVal) : Number.NaN
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
        invalidQ = true
      } else {
        q = parsed
      }
    }
    if (invalidQ) q = 0

    if (coding === '*') {
      wildcardQ = q
    } else if (coding === 'br' || coding === 'gzip') {
      const prev = explicit.get(coding)
      if (prev === undefined) explicit.set(coding, q)
      else if (prev === 0 || q === 0) explicit.set(coding, 0)
      else explicit.set(coding, Math.max(prev, q))
    }
  }

  const brQ = explicit.has('br') ? explicit.get('br') : (wildcardQ ?? 0)
  const gzipQ = explicit.has('gzip') ? explicit.get('gzip') : (wildcardQ ?? 0)

  if (brQ <= 0 && gzipQ <= 0) return 'identity'
  if (brQ > 0 && brQ >= gzipQ) return 'br'
  if (gzipQ > 0) return 'gzip'
  return 'identity'
}

/**
 * 判断 MIME 类型是否适合文本压缩：
 * 覆盖 `text/*`（严格排除 SSE `text/event-stream`）、`application/javascript`、`text/javascript`、
 * `application/json`（及 `application/*+json`）与 `image/svg+xml`。
 */
export function isCompressibleContentType(contentType) {
  const raw = Array.isArray(contentType) ? contentType[0] : contentType
  if (typeof raw !== 'string' || !raw) return false
  const mime = raw.split(';', 1)[0].trim().toLowerCase()
  if (!mime || mime === 'text/event-stream') return false
  if (mime.startsWith('text/')) return true
  if (
    mime === 'application/javascript'
    || mime === 'application/json'
    || mime === 'image/svg+xml'
    || (mime.startsWith('application/') && mime.endsWith('+json'))
  ) {
    return true
  }
  return false
}

/** 合并并保留原有 `Vary` 头值，确保不重复追加 `Accept-Encoding`。 */
export function appendVaryHeader(existing, token = 'Accept-Encoding') {
  if (!existing) return token
  const rawList = Array.isArray(existing) ? existing : [String(existing)]
  const items = []
  const seen = new Set()
  for (const entry of rawList) {
    for (const part of String(entry).split(',')) {
      const trimmed = part.trim()
      if (!trimmed) continue
      if (trimmed === '*') return '*'
      const lower = trimmed.toLowerCase()
      if (!seen.has(lower)) {
        seen.add(lower)
        items.push(trimmed)
      }
    }
  }
  if (!seen.has(token.toLowerCase())) {
    items.push(token)
  }
  return items.join(', ')
}

export function buildBrotliOptions({ staticAsset = false, sizeHint = 0 } = {}) {
  const params = {
    [zlibConstants.BROTLI_PARAM_QUALITY]: staticAsset ? BROTLI_STATIC_QUALITY : BROTLI_DYNAMIC_QUALITY,
    [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
  }
  if (Number.isInteger(sizeHint) && sizeHint > 0) {
    params[zlibConstants.BROTLI_PARAM_SIZE_HINT] = sizeHint
  }
  return { params }
}

/** 异步压缩完整缓冲区（在 libuv 线程池执行，不阻塞事件循环）。 */
export async function compressBuffer(buffer, encoding, { staticAsset = false } = {}) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer)
  if (encoding === 'br') {
    return brotliCompressAsync(buf, buildBrotliOptions({ staticAsset, sizeHint: buf.byteLength }))
  }
  if (encoding === 'gzip') {
    return gzipAsync(buf, { level: GZIP_LEVEL })
  }
  return buf
}

/** 同步压缩完整缓冲区（用于轻量 JSON 响应等同步路径）。 */
export function compressBufferSync(buffer, encoding, { staticAsset = false } = {}) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer)
  if (encoding === 'br') {
    return brotliCompressSync(buf, buildBrotliOptions({ staticAsset, sizeHint: buf.byteLength }))
  }
  if (encoding === 'gzip') {
    return gzipSync(buf, { level: GZIP_LEVEL })
  }
  return buf
}

export function createCompressor(encoding) {
  if (encoding === 'br') {
    return createBrotliCompress(buildBrotliOptions({ staticAsset: false }))
  }
  if (encoding === 'gzip') {
    return createGzip({ level: GZIP_LEVEL })
  }
  return null
}
