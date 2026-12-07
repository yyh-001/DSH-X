// DSH-X 手机版 PWA Service Worker
// 只负责缓存 /_dshx/m/ 移动端静态壳资源与对 /_dshx/api/* 做网络优先兜底；
// 严禁拦截或缓存 / 及上游 dsh 实例路径，避免影响 dsh 实时会话、SSE 与 WebSocket。

const SHELL_CACHE = 'dshx-mobile-shell-v3'
const API_CACHE = 'dshx-mobile-api-v1'

const SHELL_CORE_URLS = [
  '/_dshx/m/',
  '/_dshx/m/index.html',
  '/_dshx/m/style.css',
  '/_dshx/m/app.js',
  '/_dshx/m/manage.js',
  '/_dshx/m/i18n.js',
  '/_dshx/m/routes.js',
  '/_dshx/m/pwa-guide.js',
  '/_dshx/m/manifest.json',
]

// 图标属于可选静态资源：部分环境尚未映射 icon.png 时不能拖垮整个 SW 安装
const SHELL_OPTIONAL_URLS = [
  '/_dshx/m/icon.png',
]

// 只对无敏感凭证且适合离线只读展示的 API 路径允许写离线兜底缓存；
// health（用于测速选路）、pair/*、logs、devices 始终直连不落缓存。
function isCacheableApiPath(pathname) {
  return pathname === '/_dshx/api/instances' || pathname === '/_dshx/api/me'
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(SHELL_CACHE)
    // 绕过浏览器 HTTP 缓存，确保核心升级后的新静态壳立即可用
    await cache.addAll(SHELL_CORE_URLS.map((url) => new Request(url, { cache: 'reload' })))
    await Promise.all(
      SHELL_OPTIONAL_URLS.map(async (url) => {
        try {
          const res = await fetch(new Request(url, { cache: 'reload' }))
          if (res.ok) await cache.put(url, res)
        } catch {
          // 忽略可选图标拉取失败
        }
      })
    )
    await self.skipWaiting()
  })())
})

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'CLEAR_API_CACHE') {
    const task = caches.delete(API_CACHE).catch(() => {})
    if (typeof event.waitUntil === 'function') event.waitUntil(task)
  }
})

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys()
    await Promise.all(
      keys
        .filter((key) => key !== SHELL_CACHE && key !== API_CACHE)
        .map((key) => caches.delete(key))
    )
    await self.clients.claim()
  })())
})

self.addEventListener('fetch', (event) => {
  const { request } = event
  if (request.method !== 'GET') return

  let url
  try {
    url = new URL(request.url)
  } catch {
    return
  }

  // 非同源请求（例如跨链路测速探测其他端点的 /_dshx/api/health）直接放行，避免 SW 吞掉超时信号
  if (url.origin !== self.location.origin) return

  const { pathname } = url

  // 上游 dsh 路径、/_dshx/open/* 及 SSE 长连接 /_dshx/api/events 彻底透传，绝不介入也不缓存
  if (
    (!pathname.startsWith('/_dshx/m/') && !pathname.startsWith('/_dshx/api/')) ||
    pathname === '/_dshx/api/events'
  ) {
    return
  }

  // API 路径：网络优先，避免读到陈旧状态；断网时仅对白名单只读接口回退缓存，其余返回离线 JSON
  if (pathname.startsWith('/_dshx/api/')) {
    event.respondWith((async () => {
      try {
        const res = await fetch(request)
        if (res.status === 401) {
          // 凭据被吊销或失效时立即清掉离线 API 缓存，避免断网回放旧会话进入已鉴权控制台
          await caches.delete(API_CACHE).catch(() => {})
        } else if (res.ok && isCacheableApiPath(pathname)) {
          const cache = await caches.open(API_CACHE)
          cache.put(request, res.clone()).catch(() => {})
        }
        return res
      } catch {
        if (isCacheableApiPath(pathname)) {
          const cached = await caches.match(request)
          if (cached) return cached
        }
        return new Response(
          JSON.stringify({ ok: false, offline: true, error: 'Network unavailable' }),
          {
            status: 503,
            headers: { 'Content-Type': 'application/json; charset=utf-8' },
          }
        )
      }
    })())
    return
  }

  // /_dshx/m/* 移动端静态壳：缓存优先 + 后台静默更新（Stale-While-Revalidate），
  // PWA 再次打开时 0ms 直接命中本地 CacheStorage 绘制外壳，同时后台通过 event.waitUntil 拉新更新缓存。
  const isNavShell =
    request.mode === 'navigate' ||
    pathname === '/_dshx/m/' ||
    pathname === '/_dshx/m/index.html'
  const cleanNavUrl = `${self.location.origin}/_dshx/m/`
  const cacheKey = isNavShell && url.search ? cleanNavUrl : request

  const revalidate = async (cache) => {
    try {
      const fetchTarget =
        isNavShell && url.search ? new Request(cleanNavUrl, { cache: 'no-cache' }) : request
      const res = await fetch(fetchTarget)
      if (res.ok && (res.type === 'basic' || res.type === 'default')) {
        await cache.put(cacheKey, res.clone()).catch(() => {})
      }
      return res
    } catch {
      return null
    }
  }

  event.respondWith((async () => {
    const cache = await caches.open(SHELL_CACHE)
    let cached = await cache.match(cacheKey)
    if (!cached && isNavShell) {
      cached =
        (await cache.match('/_dshx/m/')) ||
        (await cache.match('/_dshx/m/index.html')) ||
        (await cache.match(cleanNavUrl))
    }

    if (cached) {
      const bgUpdate = revalidate(cache)
      if (typeof event.waitUntil === 'function') {
        event.waitUntil(bgUpdate)
      }
      return cached
    }

    const networkRes = await revalidate(cache)
    if (networkRes) return networkRes
    throw new Error('Offline and no cached asset available')
  })())
})
