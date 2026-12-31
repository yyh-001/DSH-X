/**
 * 远程访问静态资产与桌面管理页反代处理器（`/_dshx/app/*` 与 `/_dshx/m/*`）。
 *
 * 从 src/remote-access.js 拆出：
 * - `serveUnpairedDesktopApp`：未配对状态下的统一桌面入口与白名单只读静态 UI 资产；
 * - `serveMobileStatic`：旧 `/_dshx/m/` 重定向、PWA manifest/图标、sw.js 与公开视觉资源；
 * - `proxyDesktopAppRequest`：已鉴权 `/_dshx/app/*` 透明反代至本机管理服务（带 HTML/CSS/JS 路径改写与 SSE 透传）。
 */
import { existsSync, realpathSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import http from 'node:http'
import { extname, join, resolve } from 'node:path'
import { extractDeviceToken } from '../device-auth.js'
import {
  COMPRESS_MIN_BYTES,
  DESKTOP_APP_ROOT_PATH,
  MOBILE_ROOT_PATH,
  appendVaryHeader,
  compressBuffer,
  isCompressibleContentType,
  negotiateEncoding,
} from '../remote-gateway.js'
import {
  DESKTOP_APP_PREFIX,
  HOP_BY_HOP_HEADERS,
  MAX_DESKTOP_REWRITE_BYTES,
  SAFE_MASCOT_ASSET_RE,
  SAFE_PUBLIC_ROOT_JS_RE,
  SHARED_PUBLIC_VISUAL_FILES,
  STATIC_MIME_TYPES,
  UNPAIRED_DESKTOP_STATIC_FILES,
  VALID_MASCOT_STYLES,
  VALID_VISUAL_THEMES,
  etagMatchesIfNoneMatch,
  isPathInside,
  rewriteDesktopAppCss,
  rewriteDesktopAppHtml,
  rewriteDesktopAppJs,
  sendJson,
  stripDesktopAppEtagTag,
  tagDesktopAppEtag,
} from './remote-access-sanitize.js'

const STATIC_COMPRESS_MAX_CACHE_BYTES = 2 * 1024 * 1024

export function createRemoteStaticHandlers({
  publicDir,
  deviceStore,
  resolveHostMeta,
  getManagerTarget,
  getCachedStaticCompressed,
  setCachedStaticCompressed,
}) {
  function renderUnpairedDesktopHtml(rawHtml, { hostMeta, addHost = false } = {}) {
    const escHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (ch) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }[ch]))
    const appVersion = escHtml(hostMeta?.version || '')
    const appLang = hostMeta?.lang === 'en' ? 'en' : 'zh'
    const appTheme = VALID_VISUAL_THEMES.has(hostMeta?.visual?.theme) ? hostMeta.visual.theme : 'system'
    const appThemePreset = hostMeta?.appearance?.themePreset || 'ocean'
    const appFontPreset = hostMeta?.appearance?.fontPreset || 'system'
    const appFontScale = hostMeta?.appearance?.fontScale || 'default'
    const appMascotStyle = VALID_MASCOT_STYLES.has(hostMeta?.visual?.mascotStyle) ? hostMeta.visual.mascotStyle : 'classic'
    const appHideBg = String(Boolean(hostMeta?.visual?.hideBackground))
    const appHideBigFish = String(Boolean(hostMeta?.visual?.hideBigFish))
    const filled = String(rawHtml || '')
      .replaceAll('__APP_VERSION__', appVersion)
      .replaceAll('__APP_ASSET_VERSION__', appVersion || '0')
      .replaceAll('__APP_LANG__', appLang)
      .replaceAll('__APP_THEME__', appTheme)
      .replaceAll('__APP_THEME_PRESET__', appThemePreset)
      .replaceAll('__APP_FONT_PRESET__', appFontPreset)
      .replaceAll('__APP_FONT_SCALE__', appFontScale)
      .replaceAll('__APP_MASCOT_STYLE__', appMascotStyle)
      .replaceAll('__APP_PANEL_TRANSPARENCY__', '15')
      .replaceAll('__APP_REDUCE_MOTION__', 'false')
      .replaceAll('__APP_HIDE_BACKGROUND__', appHideBg)
      .replaceAll('__APP_HIDE_BIG_FISH__', appHideBigFish)
    return rewriteDesktopAppHtml(filled, { unpaired: true, addHost })
  }

  /**
   * 未配对状态下的统一桌面入口 `/_dshx/app/` 与白名单静态 UI 资产服务（仅允许只读 GET/HEAD）。
   */
  async function serveUnpairedDesktopApp(req, res, ctx) {
    const { pathname, url } = ctx
    if (pathname === DESKTOP_APP_PREFIX) {
      const targetLocation = `${DESKTOP_APP_ROOT_PATH}${url.search || ''}`
      res.writeHead(302, {
        location: targetLocation,
        'cache-control': 'no-store',
        'x-frame-options': 'DENY',
        'referrer-policy': 'no-referrer',
        'x-content-type-options': 'nosniff',
      })
      res.end()
      return true
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJson(res, 401, { ok: false, error: 'unauthorized' }, {}, req)
      return true
    }

    let rel = pathname.slice(DESKTOP_APP_ROOT_PATH.length)
    try {
      rel = decodeURIComponent(rel)
    } catch {
      sendJson(res, 400, { ok: false, error: 'invalid_path' }, {}, req)
      return true
    }
    if (rel.includes('\0') || rel.includes('\\')) {
      sendJson(res, 400, { ok: false, error: 'invalid_path' }, {}, req)
      return true
    }
    if (rel && rel.split('/').some((seg) => seg === '..' || seg === '.')) {
      sendJson(res, 403, { ok: false, error: 'forbidden' }, {}, req)
      return true
    }
    const lowerRel = rel.toLowerCase()
    if (lowerRel === 'api' || lowerRel.startsWith('api/')) {
      sendJson(res, 401, { ok: false, error: 'unauthorized' }, {}, req)
      return true
    }

    const publicRoot = resolve(publicDir)

    // 1. 统一入口 HTML（`/_dshx/app/` 或 `/_dshx/app/index.html`）
    if (!rel || lowerRel === 'index.html') {
      const indexPath = resolve(publicRoot, 'index.html')
      if (!existsSync(indexPath)) {
        sendJson(res, 404, { ok: false, error: 'not_found' }, {}, req)
        return true
      }
      let info
      try {
        info = statSync(indexPath)
        const realRoot = realpathSync(publicRoot)
        const realTarget = realpathSync(indexPath)
        if (!info.isFile() || !isPathInside(realRoot, realTarget)) {
          sendJson(res, 404, { ok: false, error: 'not_found' }, {}, req)
          return true
        }
      } catch {
        sendJson(res, 404, { ok: false, error: 'not_found' }, {}, req)
        return true
      }

      const rawHtml = await readFile(indexPath, 'utf8')
      const rendered = renderUnpairedDesktopHtml(rawHtml, {
        hostMeta: resolveHostMeta(),
        addHost: url.searchParams.get('add') === '1',
      })
      const plainBuf = Buffer.from(rendered, 'utf8')
      const headers = {
        'content-type': STATIC_MIME_TYPES['.html'],
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
        'x-frame-options': 'DENY',
      }
      if (req.method === 'HEAD') {
        headers['content-length'] = String(plainBuf.byteLength)
        res.writeHead(200, headers)
        res.end()
        return true
      }
      let outBuf = plainBuf
      if (plainBuf.byteLength >= COMPRESS_MIN_BYTES) {
        headers.vary = appendVaryHeader(headers.vary)
        const encoding = negotiateEncoding(req.headers['accept-encoding'])
        if (encoding !== 'identity') {
          outBuf = await compressBuffer(plainBuf, encoding, { staticAsset: false })
          headers['content-encoding'] = encoding
        }
      }
      if (res.destroyed || res.writableEnded) return true
      headers['content-length'] = String(outBuf.byteLength)
      res.writeHead(200, headers)
      res.end(outBuf)
      return true
    }

    // 2. 桌面静态 UI 资产白名单（CSS / 前端根脚本 / 图标 / 背景图 / mascot/*）
    let filePath = ''
    let allowedRealRoot = publicRoot
    if (UNPAIRED_DESKTOP_STATIC_FILES.has(rel)) {
      filePath = resolve(publicRoot, rel)
    } else if (!rel.includes('/') && !rel.includes('..') && SAFE_PUBLIC_ROOT_JS_RE.test(rel)) {
      filePath = resolve(publicRoot, rel)
    } else if (rel.startsWith('mascot/')) {
      const assetName = rel.slice('mascot/'.length)
      if (!assetName || assetName.includes('/') || assetName.includes('..') || !SAFE_MASCOT_ASSET_RE.test(assetName)) {
        return false
      }
      const mascotRoot = resolve(publicRoot, 'mascot')
      filePath = resolve(mascotRoot, assetName)
      allowedRealRoot = mascotRoot
    } else {
      return false
    }

    if (!filePath || !existsSync(filePath)) {
      sendJson(res, 404, { ok: false, error: 'not_found' }, {}, req)
      return true
    }

    let info
    try {
      info = statSync(filePath)
      if (!info.isFile()) {
        sendJson(res, 404, { ok: false, error: 'not_found' }, {}, req)
        return true
      }
      const realRoot = realpathSync(allowedRealRoot)
      const realTarget = realpathSync(filePath)
      if (!isPathInside(realRoot, realTarget)) {
        sendJson(res, 403, { ok: false, error: 'forbidden' }, {}, req)
        return true
      }
    } catch {
      sendJson(res, 404, { ok: false, error: 'not_found' }, {}, req)
      return true
    }

    const ext = extname(filePath).toLowerCase()
    const contentType = STATIC_MIME_TYPES[ext] || 'application/octet-stream'
    const isCss = ext === '.css'
    const isJs = ext === '.js'
    const baseEtag = `W/"${info.size.toString(16)}-${info.mtimeMs.toString(16)}"`
    const etag = (isCss || isJs) ? tagDesktopAppEtag(baseEtag) : baseEtag
    const mayCompress = isCompressibleContentType(contentType)

    const headers = {
      'content-type': contentType,
      'cache-control': 'private, no-cache',
      etag,
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'x-frame-options': 'DENY',
    }
    if (mayCompress && info.size >= COMPRESS_MIN_BYTES) {
      headers.vary = appendVaryHeader(headers.vary)
    }

    if (etagMatchesIfNoneMatch(req.headers['if-none-match'], etag)) {
      const notModifiedHeaders = {
        etag,
        'cache-control': headers['cache-control'],
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
        'x-frame-options': 'DENY',
      }
      if (headers.vary) notModifiedHeaders.vary = headers.vary
      res.writeHead(304, notModifiedHeaders)
      res.end()
      return true
    }

    let rawBuf
    if (isCss) {
      rawBuf = Buffer.from(rewriteDesktopAppCss(await readFile(filePath, 'utf8')), 'utf8')
    } else if (isJs) {
      rawBuf = Buffer.from(rewriteDesktopAppJs(await readFile(filePath, 'utf8')), 'utf8')
    } else {
      rawBuf = await readFile(filePath)
    }
    if (res.destroyed || res.writableEnded) return true

    const compressible = mayCompress && rawBuf.byteLength >= COMPRESS_MIN_BYTES
    if (compressible) {
      headers.vary = appendVaryHeader(headers.vary)
    }
    if (req.method === 'HEAD') {
      headers['content-length'] = String(rawBuf.byteLength)
      res.writeHead(200, headers)
      res.end()
      return true
    }

    const encoding = compressible ? negotiateEncoding(req.headers['accept-encoding']) : 'identity'
    if (encoding !== 'identity') {
      const cacheKey = `desktopApp\0${resolve(filePath)}\0${info.mtimeMs}\0${info.size}\0${encoding}`
      let compressed = getCachedStaticCompressed(cacheKey)
      if (!compressed) {
        compressed = await compressBuffer(rawBuf, encoding, { staticAsset: true })
        if (rawBuf.byteLength <= STATIC_COMPRESS_MAX_CACHE_BYTES) {
          setCachedStaticCompressed(cacheKey, compressed)
        }
      }
      if (res.destroyed || res.writableEnded) return true
      headers['content-encoding'] = encoding
      headers['content-length'] = String(compressed.byteLength)
      res.writeHead(200, headers)
      res.end(compressed)
      return true
    }

    headers['content-length'] = String(rawBuf.byteLength)
    res.writeHead(200, headers)
    res.end(rawBuf)
    return true
  }

  async function serveMobileStatic(req, res, ctx) {
    const { pathname, url } = ctx
    const ua = String(req.headers['user-agent'] || '')

    if (pathname === '/_dshx/m' || pathname === MOBILE_ROOT_PATH || pathname === `${MOBILE_ROOT_PATH}index.html`) {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendJson(res, 405, { ok: false, error: 'method_not_allowed' })
        return true
      }
      let targetSearch = url.search || ''
      if (targetSearch && url.searchParams.get('add') !== '1') {
        const extracted = extractDeviceToken(req)
        const authed = extracted?.source === 'cookie' ? deviceStore.validateToken(extracted.token) : null
        if (authed && (url.searchParams.has('pair') || url.searchParams.has('code'))) {
          const cleanParams = new URLSearchParams(url.searchParams)
          cleanParams.delete('pair')
          cleanParams.delete('code')
          const qs = cleanParams.toString()
          targetSearch = qs ? `?${qs}` : ''
        }
      }
      const targetLocation = `${DESKTOP_APP_ROOT_PATH}${targetSearch}`
      res.writeHead(302, {
        location: targetLocation,
        'cache-control': 'no-store',
        'x-frame-options': 'DENY',
        'referrer-policy': 'no-referrer',
        'x-content-type-options': 'nosniff',
      })
      res.end()
      return true
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJson(res, 405, { ok: false, error: 'method_not_allowed' })
      return true
    }

    let rel = pathname.slice(MOBILE_ROOT_PATH.length)
    try {
      rel = decodeURIComponent(rel)
    } catch {
      sendJson(res, 400, { ok: false, error: 'invalid_path' })
      return true
    }
    if (!rel || rel.includes('\0') || rel.includes('\\')) {
      sendJson(res, 400, { ok: false, error: 'invalid_path' })
      return true
    }

    const mobileRoot = resolve(publicDir, 'mobile')
    const publicRoot = resolve(publicDir)
    let filePath = ''
    let allowedRealRoot = mobileRoot

    if (rel === 'icon.png' || rel === 'icon-rounded-512.png') {
      const candidates = [
        join(mobileRoot, 'icon.png'),
        resolve(publicDir, 'icon.png'),
        resolve(publicDir, '..', 'assets', 'icon.png'),
      ]
      filePath = candidates.find((p) => existsSync(p)) || ''
      allowedRealRoot = ''
    } else if (rel === 'icon-192.png' || rel === 'icon-rounded-192.png') {
      const candidates = [
        join(mobileRoot, 'icon-192.png'),
        join(mobileRoot, 'icon.png'),
        resolve(publicDir, 'icon.png'),
        resolve(publicDir, '..', 'assets', 'icon.png'),
      ]
      filePath = candidates.find((p) => existsSync(p)) || ''
      allowedRealRoot = ''
    } else if (rel === 'icon-maskable.png') {
      const candidates = [
        join(mobileRoot, 'icon-maskable.png'),
        resolve(publicDir, 'icon.png'),
        resolve(publicDir, '..', 'assets', 'icon.png'),
      ]
      filePath = candidates.find((p) => existsSync(p)) || ''
      allowedRealRoot = ''
    } else if (rel.startsWith('shared/')) {
      const sharedRel = rel.slice('shared/'.length)
      if (SHARED_PUBLIC_VISUAL_FILES.has(sharedRel)) {
        filePath = resolve(publicRoot, sharedRel)
        allowedRealRoot = publicRoot
      } else if (sharedRel.startsWith('mascot/')) {
        const assetName = sharedRel.slice('mascot/'.length)
        if (!SAFE_MASCOT_ASSET_RE.test(assetName)) {
          sendJson(res, 403, { ok: false, error: 'forbidden' })
          return true
        }
        const mascotRoot = resolve(publicRoot, 'mascot')
        filePath = resolve(mascotRoot, assetName)
        allowedRealRoot = mascotRoot
      } else {
        sendJson(res, 403, { ok: false, error: 'forbidden' })
        return true
      }
    } else {
      const candidate = resolve(mobileRoot, rel)
      if (!isPathInside(mobileRoot, candidate)) {
        sendJson(res, 403, { ok: false, error: 'forbidden' })
        return true
      }
      filePath = candidate
    }

    if (!filePath || !existsSync(filePath)) {
      sendJson(res, 404, { ok: false, error: 'not_found' })
      return true
    }

    let info
    try {
      info = statSync(filePath)
    } catch {
      sendJson(res, 404, { ok: false, error: 'not_found' })
      return true
    }
    if (!info.isFile()) {
      sendJson(res, 404, { ok: false, error: 'not_found' })
      return true
    }

    if (allowedRealRoot) {
      try {
        const realRoot = realpathSync(allowedRealRoot)
        const realTarget = realpathSync(filePath)
        if (!isPathInside(realRoot, realTarget)) {
          sendJson(res, 403, { ok: false, error: 'forbidden' })
          return true
        }
      } catch {
        sendJson(res, 404, { ok: false, error: 'not_found' })
        return true
      }
    }

    const ext = extname(filePath).toLowerCase()
    const isManifest = rel === 'manifest.json'
    const contentType = isManifest
      ? 'application/manifest+json; charset=utf-8'
      : (STATIC_MIME_TYPES[ext] || 'application/octet-stream')

    if (isManifest) {
      const isWinUa = /Windows/i.test(ua)
      const manifestEtag = `W/"${info.size}-${info.mtimeMs}${isWinUa ? '-win' : ''}"`
      if (etagMatchesIfNoneMatch(req.headers['if-none-match'], manifestEtag)) {
        res.writeHead(304, {
          etag: manifestEtag,
          'cache-control': 'no-store',
          vary: 'User-Agent',
        })
        res.end()
        return true
      }
      let bodyBuf = await readFile(filePath)
      if (isWinUa) {
        try {
          const parsed = JSON.parse(bodyBuf.toString('utf8'))
          if (Array.isArray(parsed.icons)) {
            const anyOnly = parsed.icons.filter((item) => item && item.purpose !== 'maskable')
            if (anyOnly.length > 0) {
              parsed.icons = anyOnly
              bodyBuf = Buffer.from(JSON.stringify(parsed, null, 2), 'utf8')
            }
          }
        } catch {
          // 保持原始 manifest 内容
        }
      }
      if (res.destroyed || res.writableEnded) return true
      const manifestHeaders = {
        'content-type': contentType,
        'cache-control': 'no-store',
        etag: manifestEtag,
        vary: 'User-Agent',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
        'x-frame-options': 'DENY',
        'content-length': String(bodyBuf.byteLength),
      }
      res.writeHead(200, manifestHeaders)
      res.end(req.method === 'HEAD' ? undefined : bodyBuf)
      return true
    }

    const absPath = resolve(filePath)
    const etag = `W/"${info.size}-${info.mtimeMs}"`
    const compressible = isCompressibleContentType(contentType) && info.size >= COMPRESS_MIN_BYTES

    const headers = {
      'content-type': contentType,
      'cache-control': rel === 'pill.js' ? 'no-store' : 'private, no-cache',
      etag,
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'x-frame-options': 'DENY',
    }
    if (compressible) {
      headers.vary = appendVaryHeader(headers.vary)
    }
    if (rel === 'sw.js') {
      headers['service-worker-allowed'] = '/'
    }

    if (etagMatchesIfNoneMatch(req.headers['if-none-match'], etag)) {
      const notModifiedHeaders = {
        etag,
        'cache-control': headers['cache-control'],
      }
      if (headers.vary) notModifiedHeaders.vary = headers.vary
      if (headers['service-worker-allowed']) {
        notModifiedHeaders['service-worker-allowed'] = headers['service-worker-allowed']
      }
      res.writeHead(304, notModifiedHeaders)
      res.end()
      return true
    }

    if (req.method === 'HEAD') {
      headers['content-length'] = String(info.size)
      res.writeHead(200, headers)
      res.end()
      return true
    }

    const encoding = compressible ? negotiateEncoding(req.headers['accept-encoding']) : 'identity'
    if (encoding !== 'identity') {
      const cacheKey = `${absPath}\0${info.mtimeMs}\0${info.size}\0${encoding}`
      let compressed = getCachedStaticCompressed(cacheKey)
      if (!compressed) {
        const raw = await readFile(filePath)
        compressed = await compressBuffer(raw, encoding, { staticAsset: true })
        if (raw.byteLength <= STATIC_COMPRESS_MAX_CACHE_BYTES) {
          setCachedStaticCompressed(cacheKey, compressed)
        }
      }
      if (res.destroyed || res.writableEnded) return true
      headers['content-encoding'] = encoding
      headers['content-length'] = String(compressed.byteLength)
      res.writeHead(200, headers)
      res.end(compressed)
      return true
    }

    const content = await readFile(filePath)
    if (res.destroyed || res.writableEnded) return true
    headers['content-length'] = String(content.byteLength)
    res.writeHead(200, headers)
    res.end(content)
    return true
  }

  /**
   * 将已鉴权的 `/_dshx/app/*` 请求透明反代到本机管理服务（`127.0.0.1:<PORT>`）。
   */
  async function proxyDesktopAppRequest(req, res, ctx) {
    const { pathname, url, auth, publicOrigin } = ctx
    if (pathname === DESKTOP_APP_PREFIX) {
      const targetLocation = `${DESKTOP_APP_ROOT_PATH}${url.search || ''}`
      res.writeHead(302, {
        location: targetLocation,
        'cache-control': 'no-store',
        'x-frame-options': 'DENY',
        'referrer-policy': 'no-referrer',
        'x-content-type-options': 'nosniff',
      })
      res.end()
      return true
    }

    const target = typeof getManagerTarget === 'function' ? getManagerTarget() : null
    const managerPort = Number(target?.port)
    if (!Number.isInteger(managerPort) || managerPort <= 0) {
      sendJson(res, 503, { ok: false, error: '管理服务尚未就绪' }, {}, req)
      return true
    }

    const upstreamPath = `${pathname.slice(DESKTOP_APP_PREFIX.length) || '/'}${url.search || ''}`
    const upstreamHeaders = {}
    for (const [rawKey, rawVal] of Object.entries(req.headers || {})) {
      if (rawVal === undefined) continue
      const key = rawKey.toLowerCase()
      if (HOP_BY_HOP_HEADERS.has(key)) continue
      if (key === 'cookie' || key === 'accept-encoding' || key === 'host' || key === 'origin' || key === 'referer') continue
      if (key === 'authorization' || key.startsWith('x-dshx-remote-')) continue
      if (key === 'if-none-match') {
        const cleaned = stripDesktopAppEtagTag(Array.isArray(rawVal) ? rawVal.join(', ') : rawVal)
        if (cleaned) upstreamHeaders[key] = cleaned
        continue
      }
      upstreamHeaders[key] = rawVal
    }
    upstreamHeaders.host = `127.0.0.1:${managerPort}`
    upstreamHeaders.origin = `http://127.0.0.1:${managerPort}`
    if (target.token) {
      upstreamHeaders.authorization = `Bearer ${target.token}`
    }
    upstreamHeaders['x-dshx-remote-app'] = '1'
    upstreamHeaders['x-dshx-remote-device-id'] = String(auth?.deviceId || '')
    if (publicOrigin) {
      upstreamHeaders['x-dshx-remote-origin'] = String(publicOrigin)
    }

    return new Promise((resolveProxy) => {
      let settled = false
      const done = () => {
        if (settled) return
        settled = true
        resolveProxy(true)
      }

      const upReq = http.request({
        hostname: '127.0.0.1',
        port: managerPort,
        method: req.method,
        path: upstreamPath,
        headers: upstreamHeaders,
      }, (upRes) => {
        const status = upRes.statusCode || 502
        const contentType = String(upRes.headers['content-type'] || '')
        const lowerCt = contentType.toLowerCase()
        const isSse = lowerCt.includes('text/event-stream')
        const isHtml = lowerCt.includes('text/html')
        const isCss = lowerCt.includes('text/css')
        const isJs = lowerCt.includes('javascript')
        const shouldRewrite = (isHtml || isCss || isJs)
          && req.method !== 'HEAD'
          && status !== 204
          && status !== 304

        const outHeaders = {}
        for (const [rawKey, rawVal] of Object.entries(upRes.headers || {})) {
          if (rawVal === undefined) continue
          const key = rawKey.toLowerCase()
          if (HOP_BY_HOP_HEADERS.has(key) || key === 'set-cookie') continue
          if (key === 'location' && typeof rawVal === 'string') {
            outHeaders[key] = (rawVal.startsWith('/') && !rawVal.startsWith('//') && !rawVal.startsWith('/_dshx/'))
              ? `${DESKTOP_APP_PREFIX}${rawVal}`
              : rawVal
            continue
          }
          if (key === 'etag' && typeof rawVal === 'string') {
            outHeaders[key] = tagDesktopAppEtag(rawVal)
            continue
          }
          outHeaders[key] = rawVal
        }
        outHeaders['x-frame-options'] = 'DENY'
        outHeaders['referrer-policy'] = 'no-referrer'
        outHeaders['x-content-type-options'] = 'nosniff'

        if (isSse) {
          upReq.setTimeout(0)
          delete outHeaders['content-length']
          delete outHeaders['content-encoding']
          outHeaders['cache-control'] = 'no-cache, no-transform'
          outHeaders.connection = 'keep-alive'
          outHeaders['x-accel-buffering'] = 'no'
          if (!res.destroyed && !res.writableEnded) {
            res.writeHead(status, outHeaders)
            if (typeof res.flushHeaders === 'function') res.flushHeaders()
            upRes.pipe(res)
          } else {
            upRes.resume()
          }
          upRes.on('end', done)
          upRes.on('error', () => {
            if (!res.writableEnded) res.destroy()
            done()
          })
          return
        }

        if (shouldRewrite) {
          const chunks = []
          let total = 0
          let overflowed = false
          upRes.on('data', (chunk) => {
            if (overflowed) return
            total += chunk.length
            if (total > MAX_DESKTOP_REWRITE_BYTES) {
              overflowed = true
              upRes.destroy()
              if (!res.headersSent && !res.writableEnded) {
                sendJson(res, 502, { ok: false, error: '管理页响应过大' }, {}, req)
              }
              done()
              return
            }
            chunks.push(chunk)
          })
          upRes.on('end', async () => {
            if (overflowed || res.destroyed || res.writableEnded) {
              done()
              return
            }
            try {
              const rawText = Buffer.concat(chunks, total).toString('utf8')
              const addHost = pathname === DESKTOP_APP_ROOT_PATH && url.searchParams.get('add') === '1'
              const rewritten = isHtml
                ? rewriteDesktopAppHtml(rawText, { addHost })
                : isCss
                  ? rewriteDesktopAppCss(rawText)
                  : rewriteDesktopAppJs(rawText)
              let outBuf = Buffer.from(rewritten, 'utf8')
              delete outHeaders['content-encoding']
              delete outHeaders['content-length']
              outHeaders['cache-control'] = isHtml ? 'no-store' : 'private, no-cache'

              const encoding = outBuf.byteLength >= COMPRESS_MIN_BYTES
                ? negotiateEncoding(req.headers['accept-encoding'])
                : 'identity'
              if (encoding !== 'identity' && isCompressibleContentType(contentType)) {
                outBuf = await compressBuffer(outBuf, encoding, { staticAsset: !isHtml })
                outHeaders['content-encoding'] = encoding
                outHeaders.vary = appendVaryHeader(outHeaders.vary)
              }
              if (res.destroyed || res.writableEnded) {
                done()
                return
              }
              outHeaders['content-length'] = String(outBuf.byteLength)
              res.writeHead(status, outHeaders)
              res.end(outBuf)
            } catch {
              if (!res.headersSent && !res.writableEnded) {
                sendJson(res, 502, { ok: false, error: '管理页响应改写失败' }, {}, req)
              }
            } finally {
              done()
            }
          })
          upRes.on('error', () => {
            if (!res.headersSent && !res.writableEnded) {
              sendJson(res, 502, { ok: false, error: '管理服务响应中断' }, {}, req)
            }
            done()
          })
          return
        }

        if (!res.destroyed && !res.writableEnded) {
          res.writeHead(status, outHeaders)
          if (req.method === 'HEAD' || status === 204 || status === 304) {
            upRes.resume()
            res.end()
            done()
            return
          }
          upRes.pipe(res)
        } else {
          upRes.resume()
        }
        upRes.on('end', done)
        upRes.on('error', () => {
          if (!res.writableEnded) res.destroy()
          done()
        })
      })

      upReq.on('error', () => {
        if (!res.headersSent && !res.writableEnded) {
          sendJson(res, 502, { ok: false, error: '管理服务连接失败' }, {}, req)
        }
        done()
      })

      req.on('aborted', () => {
        upReq.destroy()
        done()
      })
      res.on('close', () => {
        if (!res.writableEnded) upReq.destroy()
        done()
      })

      if (req.method === 'GET' || req.method === 'HEAD' || req.readableEnded) {
        upReq.end()
      } else {
        req.pipe(upReq)
      }
    })
  }

  return {
    serveUnpairedDesktopApp,
    serveMobileStatic,
    proxyDesktopAppRequest,
  }
}
