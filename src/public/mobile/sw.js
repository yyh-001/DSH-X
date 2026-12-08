// DSH-X 手机版 PWA Service Worker
// 只负责缓存 /_dshx/m/ 移动端静态壳资源与对 /_dshx/api/* 做网络优先兜底；
// 严禁拦截或缓存 / 及上游 dsh 实例路径，避免影响 dsh 实时会话、SSE 与 WebSocket。

const SHELL_CACHE = 'dshx-mobile-shell-v11'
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
]

// 图标属于可选静态资源：部分环境尚未映射 icon.png 时不能拖垮整个 SW 安装
const SHELL_OPTIONAL_URLS = [
  '/_dshx/m/icon-rounded-192.png',
  '/_dshx/m/icon-rounded-512.png',
  '/_dshx/m/icon-maskable.png',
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

  // 上游 dsh 路径、/_dshx/m/shared/* 视觉资源、manifest.json（确保始终读最新图标清单）、/_dshx/open/* 及 SSE 长连接彻底透传
  if (
    (!pathname.startsWith('/_dshx/m/') && !pathname.startsWith('/_dshx/api/')) ||
    pathname.startsWith('/_dshx/m/shared/') ||
    pathname === '/_dshx/m/manifest.json' ||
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

  // /_dshx/m/* 移动端静态壳：
  // - 浏览器顶层导航（mode === 'navigate'）走网络优先，确保已配对用户访问旧 /_dshx/m/ 链接时能立刻命中服务端 302 直达 /_dshx/app/，断网才回退缓存；
  // - 其余静态脚本/样式走缓存优先 + 后台静默更新（Stale-While-Revalidate）。
  const isNavShell =
    request.mode === 'navigate' ||
    pathname === '/_dshx/m/' ||
    pathname === '/_dshx/m/index.html'
  const cleanNavUrl = `${self.location.origin}/_dshx/m/`
  const cacheKey = isNavShell && url.search ? cleanNavUrl : request

  if (request.mode === 'navigate') {
    event.respondWith((async () => {
      const cache = await caches.open(SHELL_CACHE)
      try {
        // 原样透传 navigate 请求（保留 redirect: 'manual'），服务端返回 302 -> /_dshx/app/ 时浏览器原生跟随跳转
        const netRes = await fetch(request)
        if (netRes && netRes.ok && !netRes.redirected && (netRes.type === 'basic' || netRes.type === 'default')) {
          await cache.put(cacheKey, netRes.clone()).catch(() => {})
        }
        return netRes
      } catch {
        const cached =
          (await cache.match(cacheKey)) ||
          (await cache.match('/_dshx/m/')) ||
          (await cache.match('/_dshx/m/index.html')) ||
          (await cache.match(cleanNavUrl))
        if (cached) return cached
        throw new Error('Offline and no cached asset available')
      }
    })())
    return
  }

  const revalidate = async (cache) => {
    try {
      // 始终用 no-cache 触发服务端 ETag 校验，避免后台刷新读到陈旧 HTTP 缓存造成 HTML/CSS/JS 版本错配
      const fetchTarget = new Request(
        isNavShell && url.search ? cleanNavUrl : request.url,
        { cache: 'no-cache' }
      )
      const res = await fetch(fetchTarget)
      if (res.ok && !res.redirected && (res.type === 'basic' || res.type === 'default')) {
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
