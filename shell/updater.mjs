// 外壳/Electron 的自更新：electron-updater（NSIS / dmg）。
//
// 核心（用户目录的 core/current）由 npm 通道更新；这里只管安装包本身——
// Electron 版本、外壳窗口/托盘/更新器代码。状态通过 host 暴露给管理页，进度走 SSE shellUpdate 事件。

import { app, net } from 'electron'
import electronUpdater from 'electron-updater'

const { autoUpdater } = electronUpdater
const APP_REPO = 'yyh-001/DSH-X'
const RELEASES_PAGE_URL = `https://github.com/${APP_REPO}/releases`
const RELEASES_ATOM_URL = `${RELEASES_PAGE_URL}.atom`
const RELEASES_API_URL = `https://api.github.com/repos/${APP_REPO}/releases`

/**
 * mac 包是临时签名，electron-updater 换不上去；发布页也不再放 zip / latest-mac.yml，
 * 干脆当不支持，免得每次启动都报查不到更新清单。DSH_UPDATE_FEED 留给本地演练。
 *
 * Linux 只有 AppImage 能自更新：electron-updater 靠 APPIMAGE 环境变量找到要替换的那个文件。
 * deb 装出来的是 /opt 下的普通目录，没有这个变量，硬查会抛 "APPIMAGE env is not defined"，
 * 所以这里先当不支持——用户从发布页换包，核心那层照旧走 npm。DSH_UPDATE_FEED 同样留给演练。
 */
const SHELL_UPDATE_SUPPORTED =
  (process.platform !== 'darwin' || Boolean(process.env.DSH_UPDATE_FEED)) &&
  (process.platform !== 'linux' || Boolean(process.env.APPIMAGE) || Boolean(process.env.DSH_UPDATE_FEED))

/** electron-updater 的报错带一大段 HTTP 头/堆栈；页面只留第一句，缺 latest.yml 时给人话。 */
function friendlyError(error) {
  const raw = error?.message || String(error)
  if (/Cannot find latest.yml/i.test(raw)) return '发布页还没有外壳更新资产（latest.yml）'
  return String(raw).split('\n')[0]
}

/** 预发布通道（rc / alpha …）就是 semver 预发布段的第一节；正式版返回空串。 */
function prereleaseChannelOf(version) {
  const match = /^\d+\.\d+\.\d+-([0-9A-Za-z-]+)(?:\.|$)/.exec(String(version || '').trim().replace(/^v/i, ''))
  return match ? match[1] : ''
}

/** electron-builder 的清单名按平台/架构区分（和 electron-updater Provider.getChannelFilePrefix 对齐）。 */
function feedFileForPlatform(platform, arch) {
  if (platform !== 'linux') return 'latest.yml'
  return `latest-linux${arch === 'x64' ? '' : `-${arch}`}.yml`
}

/**
 * 从 Windows 打包态的 process.execPath 提取当前安装目录，传给 electron-updater 作为 /D= 目标。
 * 这样即使用户把软件装在 D 盘等自定义目录、或注册表残留旧路径，静默更新也会原地覆盖当前目录，
 * 不会装回 C 盘默认路径导致两份安装打架。
 */
function resolveWinInstallDir(execPath) {
  const raw = String(execPath || '').trim()
  if (!raw) return ''
  const normalized = raw.replace(/[\\/]+$/, '')
  const sep = Math.max(normalized.lastIndexOf('\\'), normalized.lastIndexOf('/'))
  if (sep <= 0) return ''
  const dir = normalized.slice(0, sep)
  // 防止把盘符根目录（如 D:）当成安装目录传给 NSIS
  if (/^[A-Za-z]:$/.test(dir)) return ''
  return dir
}

/** Atom feed 的正文是转义 HTML，只从 entry 头部（content 之前）取 tag 链接，避免把正文里提到的旧版本链接当成发布版本。 */
function releaseTagsFromAtom(xml) {
  const tags = []
  for (const match of String(xml || '').matchAll(/<entry\b[\s\S]*?<\/entry>/g)) {
    const header = match[0].split(/<content\b/)[0]
    const href = /<link\b[^>]*\bhref=["']([^"']+)["']/.exec(header)?.[1] || ''
    const tag = /\/releases\/tag\/([^/?#"']+)\/?$/.exec(href)?.[1]
    if (tag) tags.push(decodeURIComponent(tag))
  }
  return tags
}

async function probeReleaseFeed(fetchImpl, tag, feedFile) {
  const url = `${RELEASES_PAGE_URL}/download/${encodeURIComponent(tag)}/${feedFile}`
  const res = await fetchImpl(url, { method: 'HEAD', cache: 'no-store' })
  if (res.ok) return true
  if (res.status === 404) return false
  throw new Error(`检查外壳更新清单失败（HTTP ${res.status}）`)
}

/**
 * 纯核心预发布 Release 没有安装包与 latest*.yml。electron-updater 的 GitHubProvider 只会取 Atom feed
 * 第一条同通道的预发布 tag，于是会卡在纯核心 tag 上报找不到清单；这里先自己找到最近一个「外壳发版」
 * （Release 资产的清单确实存在）的 tag，再把 generic feed 指到该 tag 的下载目录，纯核心 tag 直接跳过。
 * Atom 只给最近 10 条，连续超过 10 个纯核心版本时退回 Releases API 往前翻；不常用 GitHub API，避免限流。
 */
async function resolvePrereleaseFeedTag({ version, fetchImpl }) {
  const channel = prereleaseChannelOf(version)
  if (!channel) return ''
  const feedFile = feedFileForPlatform(process.platform, process.arch)
  const matchesChannel = (tag) => prereleaseChannelOf(tag) === channel
  const atom = await fetchImpl(RELEASES_ATOM_URL, {
    headers: { accept: 'application/atom+xml, application/xml, text/xml, */*', 'cache-control': 'no-cache' },
    cache: 'no-store',
  })
  if (!atom.ok) throw new Error(`读取发布记录失败（HTTP ${atom.status}）`)
  for (const tag of releaseTagsFromAtom(await atom.text())) {
    if (!matchesChannel(tag)) continue
    if (await probeReleaseFeed(fetchImpl, tag, feedFile)) return tag
  }
  for (let page = 1; page <= 5; page++) {
    const url = `${RELEASES_API_URL}?per_page=100&page=${page}`
    const res = await fetchImpl(url, {
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'dsh-x-updater', 'cache-control': 'no-cache' },
      cache: 'no-store',
    })
    if (!res.ok) throw new Error(`读取发布列表失败（HTTP ${res.status}）`)
    const releases = await res.json().catch(() => [])
    if (!Array.isArray(releases) || releases.length === 0) break
    for (const release of releases) {
      if (!release || release.draft) continue
      const tag = String(release.tag_name || '')
      if (!matchesChannel(tag)) continue
      if ((release.assets || []).some((asset) => asset && asset.name === feedFile)) return tag
    }
    if (releases.length < 100) break
  }
  return ''
}

/**
 * @param {object} options
 * @param {() => Promise<void>} [options.onBeforeInstall] 安装前收尾（停 dsh、关服务）
 * @param {string} [options.version] 外壳版本（源码运行时 app.getVersion() 可能是 Electron 的版本）
 * @param {(url: string, init?: RequestInit) => Promise<Response>} [options.fetchImpl] 测试注入；默认走 Electron net.fetch（跟随系统代理）
 */
export function createUpdater({ onBeforeInstall, version, fetchImpl } = {}) {
  const enabled = SHELL_UPDATE_SUPPORTED && (app.isPackaged || Boolean(process.env.DSH_UPDATE_FEED))
  const currentVersion = String(version || app.getVersion())
  const currentIsPrerelease = currentVersion.includes('-')
  const httpFetch = fetchImpl || ((url, init) => net.fetch(url, init))
  const state = {
    status: enabled ? 'idle' : 'disabled',
    current: currentVersion,
    latest: '',
    progress: null,
    error: '',
    checkedAt: 0,
  }
  let checkInFlight = null
  let lastAttemptAt = 0
  const listeners = new Set()
  const snapshot = () => ({ ...state, progress: state.progress ? { ...state.progress } : null })
  const emit = () => {
    const value = snapshot()
    for (const listener of listeners) {
      try { listener(value) } catch { /* 页面不在也不影响更新 */ }
    }
  }
  if (enabled) {
    autoUpdater.autoDownload = false
    // 官方桌面端也是 false：设置页的「自动更新」只负责下载，装不装由用户点首页「更新」
    // 决定；设成 true 会让 electron-updater 在正常退出时静默安装，和这条约定冲突。
    autoUpdater.autoInstallOnAppQuit = false
    // 当前外壳自己就是预发布版时必须继续收预发布，否则等于把自己的通道降级了
    // （和 electron-updater 对 currentVersion 的默认判断一致）
    autoUpdater.allowPrerelease = currentIsPrerelease
    if (process.platform === 'win32' && app.isPackaged) {
      const installDir = resolveWinInstallDir(process.execPath)
      if (installDir) autoUpdater.installDirectory = installDir
    }
    if (process.env.DSH_UPDATE_FEED) {
      autoUpdater.setFeedURL({ provider: 'generic', url: process.env.DSH_UPDATE_FEED })
    }
    autoUpdater.on('checking-for-update', () => { state.status = 'checking'; state.error = ''; emit() })
    autoUpdater.on('update-available', (info) => { state.status = 'available'; state.latest = String(info?.version || ''); state.checkedAt = Date.now(); emit() })
    autoUpdater.on('update-not-available', () => { state.status = 'current'; state.latest = ''; state.checkedAt = Date.now(); emit() })
    autoUpdater.on('download-progress', (progress) => {
      state.status = 'downloading'
      state.progress = {
        percent: Number(progress?.percent) || 0,
        transferred: Number(progress?.transferred) || 0,
        total: Number(progress?.total) || 0,
      }
      emit()
    })
    autoUpdater.on('update-downloaded', (info) => {
      state.status = 'ready'
      state.latest = String(info?.version || state.latest)
      state.progress = { percent: 100, transferred: state.progress?.total || 0, total: state.progress?.total || 0 }
      emit()
    })
    autoUpdater.on('error', (error) => {
      state.status = 'error'
      state.error = friendlyError(error)
      emit()
    })
  }

  return {
    state: snapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    async check({ maxAgeMs = 0 } = {}) {
      if (!enabled) return snapshot()
      if (state.status === 'downloading' || state.status === 'ready') return snapshot()
      // 合并并发检查：启动检查、/api/self 与定时复查撞在一起时复用同一轮请求
      if (checkInFlight) return checkInFlight
      if (maxAgeMs > 0 && lastAttemptAt > 0 && Date.now() - lastAttemptAt < maxAgeMs) {
        return snapshot()
      }
      state.status = 'checking'
      state.error = ''
      emit()
      checkInFlight = (async () => {
        try {
          // 纯核心预发布没有清单与安装包：先定位最近一个真有本平台清单的同通道外壳 tag，再把
          // electron-updater 的 feed 限定到那个 tag；不这样做它会去最新的纯核心 tag 找 latest*.yml。
          if (!process.env.DSH_UPDATE_FEED && currentIsPrerelease) {
            const tag = await resolvePrereleaseFeedTag({ version: currentVersion, fetchImpl: httpFetch })
            if (!tag) throw new Error('没有找到带更新清单的外壳发布版本')
            autoUpdater.setFeedURL({ provider: 'generic', url: `${RELEASES_PAGE_URL}/download/${encodeURIComponent(tag)}/` })
          }
          await autoUpdater.checkForUpdates()
        } catch (error) {
          state.status = 'error'
          state.error = friendlyError(error)
          emit()
        } finally {
          lastAttemptAt = Date.now()
          if (state.status === 'current' || state.status === 'available') state.checkedAt = lastAttemptAt
          checkInFlight = null
        }
        return snapshot()
      })()
      return checkInFlight
    },
    /** 等待在途的外壳检查落地（带上限，防止国内 GitHub 挂起拖死首屏 /api/self）。 */
    async waitForCheck(timeoutMs = 8_000) {
      if (!enabled || !checkInFlight) return snapshot()
      const ms = Math.max(0, Number(timeoutMs) || 0)
      if (!ms) return snapshot()
      let timer = null
      try {
        await Promise.race([
          checkInFlight,
          new Promise((resolve) => { timer = setTimeout(resolve, ms) }),
        ])
      } finally {
        if (timer !== null) clearTimeout(timer)
      }
      return snapshot()
    },
    async download() {
      if (!enabled) return snapshot()
      if (state.status === 'ready') return snapshot()
      try {
        await autoUpdater.downloadUpdate()
      } catch (error) {
        state.status = 'error'
        state.error = friendlyError(error)
        emit()
      }
      return snapshot()
    },
    async install() {
      if (!enabled || state.status !== 'ready') return false
      if (onBeforeInstall) await onBeforeInstall()
      // 静默安装并自动拉起新版；before-quit 里已经放行（调用方负责置 quitting）
      autoUpdater.quitAndInstall(true, true)
      return true
    },
  }
}
