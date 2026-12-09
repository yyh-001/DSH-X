// DSH-X 统一桌面 UI PWA Service Worker
// 负责预缓存 /_dshx/app/ 桌面端核心外壳静态资源（Stale-While-Revalidate），
// 对 /_dshx/app/api/* 与 /_dshx/api/* 强制 Network-First 且绝不缓存鉴权响应；
// 严禁拦截或缓存 / 及上游 dsh 实例路径，避免影响 dsh 实时会话、SSE 与 WebSocket。

const SHELL_CACHE = 'dshx-mobile-shell-v13'
const LEGACY_API_CACHE = 'dshx-mobile-api-v1'

const SHELL_CORE_URLS = [
  '/_dshx/app/',
  '/_dshx/app/launcher.css',
  '/_dshx/app/theme.css',
  '/_dshx/app/motion.css',
  '/_dshx/app/mascot.css',
  '/_dshx/app/launcher-boot.css',
  '/_dshx/app/launcher-boot.js',
  '/_dshx/app/motion.js',
  '/_dshx/app/launch-list.js',
  '/_dshx/app/remote-shell.js',
  '/_dshx/app/water.js',
  '/_dshx/app/mascot.js',
  '/_dshx/app/icons.svg',
  '/_dshx/m/manifest.json',
]

// 可选静态资源（英文词典、背景图、PWA 图标等）：单文件不可用时不能拖垮整个 SW 安装
const SHELL_OPTIONAL_URLS = [
  '/_dshx/app/i18n-en.js',
  '/_dshx/app/idle.js',
  '/_dshx/app/ui-helpers.js',
  '/_dshx/app/log-view.js',
  '/_dshx/app/background-character.webp',
  '/_dshx/app/favicon.png',
  '/_dshx/m/icon-rounded-192.png',
  '/_dshx/m/icon-rounded-512.png',
  '/_dshx/m/icon-maskable.png',
]

function isApiPath(pathname) {
  return (
    pathname === '/_dshx/api' ||
    pathname.startsWith('/_dshx/api/') ||
    pathname === '/_dshx/app/api' ||
    pathname.startsWith('/_dshx/app/api/')
  )
}

function isPassthroughPath(pathname) {
  if (!pathname.startsWith('/_dshx/')) return true
  if (
    pathname === '/_dshx/api/events' ||
    pathname === '/_dshx/app/api/events' ||
    pathname.startsWith('/_dshx/open/') ||
    pathname === '/_dshx/m/sw.js' ||
    pathname === '/_dshx/m/pill.js' ||
    pathname === '/_dshx/app/booting' ||
    pathname.startsWith('/_dshx/app/booting/') ||
    pathname === '/_dshx/app/tab-window.html'
  ) {
    return true
  }
  return false
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(SHELL_CACHE)
    // 绕过浏览器 HTTP 缓存，确保升级后的统一桌面外壳立即可用
    await cache.addAll(SHELL_CORE_URLS.map((url) => new Request(url, { cache: 'reload' })))
    await Promise.all(
      SHELL_OPTIONAL_URLS.map(async (url) => {
        try {
          const res = await fetch(new Request(url, { cache: 'reload' }))
          if (res.ok && !res.redirected) await cache.put(url, res)
        } catch {
          // 忽略可选静态资源拉取失败
        }
      })
    )
    await self.skipWaiting()
  })())
})

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'CLEAR_API_CACHE') {
    const task = caches.delete(LEGACY_API_CACHE).catch(() => {})
    if (typeof event.waitUntil === 'function') event.waitUntil(task)
  }
})

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys()
    await Promise.all(
      keys
        .filter((key) => key !== SHELL_CACHE)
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

  // 非 /_dshx/ 根路径上游 DSH、/_dshx/open/*、SSE 长连接与 sw.js / pill.js / booting 彻底透传
  if (isPassthroughPath(pathname)) {
    return
  }

  // /_dshx/app/api/* 与 /_dshx/api/*：强制 Network-First，绝不缓存鉴权响应；断网返回离线 JSON
  if (isApiPath(pathname)) {
    event.respondWith((async () => {
      try {
        const res = await fetch(request)
        if (res.status === 401) {
          await caches.delete(LEGACY_API_CACHE).catch(() => {})
        }
        return res
      } catch {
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

  const isDesktopAppAsset = pathname === '/_dshx/app' || pathname.startsWith('/_dshx/app/')
  const isMobilePwaAsset = pathname === '/_dshx/m' || pathname.startsWith('/_dshx/m/')
  if (!isDesktopAppAsset && !isMobilePwaAsset) {
    return
  }

  const cleanAppUrl = `${self.location.origin}/_dshx/app/`
  const isAppEntry = pathname === '/_dshx/app/' || pathname === '/_dshx/app/index.html'
  const isLegacyEntry =
    pathname === '/_dshx/m' ||
    pathname === '/_dshx/m/' ||
    pathname === '/_dshx/m/index.html'

  // 顶层文档导航（mode === 'navigate'）与旧 /_dshx/m/ 入口走 Network-First：
  // 在线时始终反映最新配对态与服务端 302 重定向，断网时直接回退到预缓存的原版桌面端 /_dshx/app/ 外壳。
  if (request.mode === 'navigate' || isLegacyEntry) {
    event.respondWith((async () => {
      const cache = await caches.open(SHELL_CACHE)
      try {
        const netRes = await fetch(request)
        if (
          isAppEntry &&
          !url.search &&
          netRes &&
          netRes.ok &&
          !netRes.redirected &&
          (netRes.type === 'basic' || netRes.type === 'default')
        ) {
          await cache.put(cleanAppUrl, netRes.clone()).catch(() => {})
        }
        return netRes
      } catch {
        const cached =
          (await cache.match(cleanAppUrl)) ||
          (await cache.match('/_dshx/app/'))
        if (cached) return cached
        throw new Error('Offline and no cached asset available')
      }
    })())
    return
  }

  // 静态 UI 资产（CSS / JS / SVG / 图标 / manifest.json）：
  // 采用 Stale-While-Revalidate，缓存键统一剥离查询串（?v=... 或 ?pair=...），
  // 既让离线带版本号查询的桌面资源直接命中预缓存，也避免一次性配对参数进入 CacheStorage。
  const cleanAssetUrl = isAppEntry ? cleanAppUrl : `${self.location.origin}${pathname}`

  const revalidate = async (cache) => {
    try {
      const fetchTarget = new Request(
        isAppEntry ? cleanAppUrl : request.url,
        { cache: 'no-cache' }
      )
      const res = await fetch(fetchTarget)
      if (res.ok && !res.redirected && (res.type === 'basic' || res.type === 'default')) {
        await cache.put(cleanAssetUrl, res.clone()).catch(() => {})
      }
      return res
    } catch {
      return null
    }
  }

  event.respondWith((async () => {
    const cache = await caches.open(SHELL_CACHE)
    const cached =
      (await cache.match(cleanAssetUrl)) ||
      (await cache.match(pathname)) ||
      (!url.search ? await cache.match(request) : undefined) ||
      (isAppEntry ? await cache.match('/_dshx/app/') : undefined)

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
