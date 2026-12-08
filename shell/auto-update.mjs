/**
 * 双层后台自动更新调度器（只下载，不安装）。
 *
 * 两层各自更新：核心走 npm（管理服务的 /api/self/app-download），外壳走 electron-updater。
 * 自动路径永远只做下载与「去首页点更新」提醒，不自动替换/重启，避免打断正在运行的 dsh 实例。
 * 不顶层 import electron 或核心 src/，便于纯 Node 单元测试直接注入时钟与假接口。
 */

export const AUTO_UPDATE_INTERVAL_MS = 60 * 1000
export const AUTO_UPDATE_INITIAL_DELAY_MS = 15_000
/** 常驻托盘时定期复查外壳的间隔（与核心缓存 30 分钟对齐），避免外壳停在启动时的旧状态导致核心先跑。 */
export const SHELL_RECHECK_INTERVAL_MS = 30 * 60 * 1000

/** 有外壳更新的状态：安装包已内置最新核心，此时不再重复自动下载核心 npm 包。 */
const SHELL_UPDATE_ACTIVE = new Set(['available', 'downloading', 'ready', 'manual'])
const isShellUpdateActive = (shell) => Boolean(shell && SHELL_UPDATE_ACTIVE.has(shell.status))

/** 核心不可在此时下载的原因（外壳已有更新、仍在检查或无法确认外壳已最新）。 */
const CORE_BLOCKED_REASONS = new Set(['shell', 'shell-checking', 'shell-unknown'])

export function createAutoUpdateController({
  getPrefs,
  getState,
  getServer,
  getUpdater,
  getManagerUrl,
  isQuitting,
  notifyUser,
  fetchImpl = fetch,
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
  setIntervalImpl = setInterval,
  clearIntervalImpl = clearInterval,
  initialDelayMs = AUTO_UPDATE_INITIAL_DELAY_MS,
  intervalMs = AUTO_UPDATE_INTERVAL_MS,
  shellRecheckIntervalMs = SHELL_RECHECK_INTERVAL_MS,
  now = () => Date.now(),
  log = console.log,
}) {
  /** 同一个版本的下载完成提醒只发一次。 */
  const notified = new Set()
  let coreAutoBusy = false
  let coreAutoLastAt = 0
  let shellCheckLastAt = 0
  let shellAutoDownloading = false
  let delayTimer = null
  let intervalTimer = null
  let stopped = false

  function notifyUpdateReady(version, layer) {
    const key = `${layer}:${version}`
    if (notified.has(key)) return
    notified.add(key)
    const en = getState().lang === 'en'
    notifyUser(
      en ? 'Update downloaded' : '更新已下载',
      en ? `${version || 'The new version'} is downloaded. Install it from the Update button on the home page.`
        : `${version || '新版本'} 已下载，点首页的「更新」按钮完成安装。`,
    )
  }

  /** 管理服务的本机请求：自动更新用，超时按下载量给。 */
  async function managerRequest(path, { method = 'GET', timeout = 30_000 } = {}) {
    const res = await fetchImpl(`${getManagerUrl()}${path}`, {
      method,
      body: method === 'POST' ? '{}' : undefined,
      signal: AbortSignal.timeout(timeout),
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
    return data
  }

  /** 核心（npm）自动更新：先确保外壳检查未过期且无外壳更新，仅当外壳已是最新时才下载核心包。 */
  async function autoUpdateTick() {
    if (!getPrefs().autoUpdate || !getServer() || isQuitting() || stopped || coreAutoBusy) return
    if (!getManagerUrl()) return
    // 外壳检查中先让路，避免抢先下载核心包；外壳已有更新时安装包已自带核心，不再重复下核心 npm 包
    const updater = getUpdater()
    let updaterState = updater?.state?.()
    if (updaterState?.status === 'checking' || isShellUpdateActive(updaterState)) return
    const currentNow = now()
    if (coreAutoLastAt > 0 && currentNow - coreAutoLastAt < intervalMs - 5000) return
    coreAutoLastAt = currentNow
    coreAutoBusy = true
    try {
      // 常驻托盘超过 shellRecheckIntervalMs 后先复查外壳，防止旧 current/error 状态放行核心更新
      if (updater && typeof updater.check === 'function' && updaterState?.status !== 'disabled') {
        const lastShellAt = Math.max(shellCheckLastAt, Number(updaterState?.checkedAt) || 0)
        if (lastShellAt === 0 && updaterState?.status === 'current') {
          // 首次见到没有时间戳的 current 时锚定计时起点，满一轮周期后再复查
          shellCheckLastAt = currentNow
        } else {
          const needShellCheck = updaterState?.status === 'idle'
            || (lastShellAt > 0 && currentNow - lastShellAt >= shellRecheckIntervalMs)
            || (lastShellAt === 0 && updaterState?.status === 'error')
          if (needShellCheck) {
            shellCheckLastAt = currentNow
            updaterState = await updater.check({ maxAgeMs: shellRecheckIntervalMs }).catch(() => updater.state?.())
            if (updaterState?.status === 'checking' || isShellUpdateActive(updaterState)) return
          }
        }
      }
      const self = await managerRequest('api/self')
      if (isShellUpdateActive(self.shell) || isShellUpdateActive(getUpdater()?.state?.())) return
      if (CORE_BLOCKED_REASONS.has(self.app?.reason)) return
      const target = self.appStaged || (self.app?.available ? self.app.latest : '')
      if (!target) return
      if (!self.appStaged) await managerRequest('api/self/app-download', { method: 'POST', timeout: 180_000 })
      notifyUpdateReady(target, 'core')
    } catch (error) {
      log(`自动更新下载失败：${error?.message || error}`)
    } finally {
      coreAutoBusy = false
    }
  }

  /** 外壳（electron-updater）自动更新：只下载，安装由用户在首页「更新」里确认。下载由 updater 的订阅触发。 */
  async function downloadShellUpdate() {
    const updater = getUpdater()
    if (!getPrefs().autoUpdate || !updater || isQuitting() || stopped || shellAutoDownloading) return
    shellAutoDownloading = true
    try {
      await updater.download()
    } catch (error) {
      log(`外壳自动更新下载失败：${error?.message || error}`)
    } finally {
      shellAutoDownloading = false
    }
  }

  /** 响应 updater.subscribe 推送：发现新版就只下载，下完只提醒一次。 */
  function handleShellUpdateSnapshot(snapshot) {
    if (!getPrefs().autoUpdate || !snapshot) return
    if (snapshot.status === 'available') void downloadShellUpdate()
    else if (snapshot.status === 'ready') notifyUpdateReady(snapshot.latest || snapshot.current, 'shell')
  }

  function start() {
    stop()
    stopped = false
    delayTimer = setTimeoutImpl(() => {
      delayTimer = null
      void autoUpdateTick()
    }, initialDelayMs)
    intervalTimer = setIntervalImpl(() => void autoUpdateTick(), intervalMs)
  }

  /** 停止后台定时器：退出路径可重复调用，防止进程退出前残留定时回调。 */
  function stop() {
    stopped = true
    if (delayTimer !== null) {
      clearTimeoutImpl(delayTimer)
      delayTimer = null
    }
    if (intervalTimer !== null) {
      clearIntervalImpl(intervalTimer)
      intervalTimer = null
    }
  }

  return {
    start,
    stop,
    tick: autoUpdateTick,
    downloadShellUpdate,
    handleShellUpdateSnapshot,
    notifyUpdateReady,
  }
}
