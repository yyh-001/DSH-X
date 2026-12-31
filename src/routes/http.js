/**
 * 管理页 HTTP 路由基础工具（零外部依赖）：
 * - HttpError：带状态码的业务错误，路由统一向上抛出由顶层响应；
 * - send / sendJson：统一回环响应头（默认允许 keep-alive，仅在停服或 401/403 时显式关闭连接）；
 * - readJson：声明式请求体上限与 JSON 解析；
 * - matchRoute / dispatchRoutes：轻量声明式路由匹配与分发，供各拆分路由模块复用。
 */
import {
  COMPRESS_MIN_BYTES,
  appendVaryHeader,
  compressBufferSync,
  isCompressibleContentType,
} from '../compress.js'

function hasHeader(headers, target) {
  if (!headers || typeof headers !== 'object') return false
  const lower = target.toLowerCase()
  return Object.keys(headers).some((key) => key.toLowerCase() === lower)
}

/** 带 HTTP 状态码的错误对象，供路由层抛出并由顶层 HTTP 处理器统一转成响应。 */
export class HttpError extends Error {
  constructor(statusCode, message, extra = null) {
    super(message)
    this.name = 'HttpError'
    this.statusCode = statusCode
    if (extra && typeof extra === 'object') Object.assign(this, extra)
  }
}

/** 统一写 HTTP 响应体与常用头；仅在停服或鉴权拒绝时强制 `connection: close`。 */
export function send(res, status, body, type = 'application/json; charset=utf-8', headers = {}, { shuttingDown = false } = {}) {
  let payload = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))
  let outHeaders = headers
  // 本机管理接口与静态页面也按 Accept-Encoding 压缩（原先只有远程网关压缩，本机明文传输 1.9MB 文本）。
  // 编码由 server.js 的请求入口协商并挂在 res._dshxEncoding 上；mock/测试环境未设置时保持原样。
  const encoding = res?._dshxEncoding
  const canCompress = (encoding === 'br' || encoding === 'gzip')
    && payload.length >= COMPRESS_MIN_BYTES
    && status !== 204 && status !== 304
    && isCompressibleContentType(type)
    && !hasHeader(headers, 'content-encoding')
    && res?.req?.method !== 'HEAD'
  if (canCompress) {
    payload = compressBufferSync(payload, encoding, { staticAsset: false })
    outHeaders = {
      ...headers,
      'content-encoding': encoding,
      vary: appendVaryHeader(headers?.vary, 'Accept-Encoding'),
    }
  } else if (status !== 204 && status !== 304 && isCompressibleContentType(type) && res?._dshxEncoding) {
    outHeaders = { ...headers, vary: appendVaryHeader(headers?.vary, 'Accept-Encoding') }
  }
  const forceClose = Boolean(shuttingDown) || status === 401 || status === 403
  res.writeHead(status, {
    'content-type': type,
    'content-length': payload.length,
    'cache-control': 'no-store',
    ...(forceClose ? { connection: 'close' } : {}),
    ...outHeaders,
  })
  res.end(payload)
}

/** 便捷写 JSON 响应。 */
export function sendJson(res, status, data, headers = {}, options = {}) {
  send(res, status, data, 'application/json; charset=utf-8', headers, options)
}

/** 声明式读取并解析 JSON 请求体，超限抛 413，非法 JSON 抛 400。 */
export async function readJson(req, {
  maxBytes = 4 * 1024 * 1024,
  tooLargeMessage = '请求体过大',
  invalidJsonMessage = '请求体不是有效的 JSON',
} = {}) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buf.length
    if (size > maxBytes) {
      throw new HttpError(413, tooLargeMessage)
    }
    chunks.push(buf)
  }
  if (!chunks.length) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new HttpError(400, invalidJsonMessage)
  }
}

/** 判断一条路由声明是否命中当前 method + pathname。 */
export function matchRoute(route, method, pathname) {
  if (!route) return false
  if (route.method) {
    const allowed = Array.isArray(route.method) ? route.method : [route.method]
    if (!allowed.includes(method)) return false
  }
  if (typeof route.path === 'string') return pathname === route.path
  if (route.path instanceof RegExp) return route.path.test(pathname)
  if (typeof route.match === 'function') return Boolean(route.match(pathname, method))
  return false
}

/** 顺序匹配并执行第一条命中的路由；未命中返回 false，已处理返回 true。 */
export async function dispatchRoutes(routes, ctx) {
  const method = ctx?.req?.method || ''
  const pathname = ctx?.url?.pathname || ''
  for (const route of routes) {
    if (!matchRoute(route, method, pathname)) continue
    await route.handle(ctx)
    return true
  }
  return false
}
