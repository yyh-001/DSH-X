import { readFileSync } from 'node:fs'

export const DEFAULT_IDLE_MEMORY_CONFIG = Object.freeze({
  tabDiscardMs: 10 * 60_000,
  windowDiscardMs: 2 * 60_000,
  mainWindowIdleMs: 5 * 60_000,
  guestIdleMs: 5 * 60_000,
})

function parseMinutesMs(raw, fallbackMs) {
  if (raw === undefined || raw === null || raw === '') return fallbackMs
  const num = Number(raw)
  if (!Number.isFinite(num) || num < 0 || num > 1440) return fallbackMs
  return Math.round(num) * 60_000
}

function parseMsOverride(raw, fallbackMs) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallbackMs
  const num = Number(raw)
  if (!Number.isFinite(num) || num < 0) return fallbackMs
  return Math.round(num)
}

/**
 * 读取空闲内存回收阈值（毫秒）。
 * 环境变量优先（`0` 表示关闭），其次读 settings.json 的分钟配置，不依赖启动期薄引导壳 prefs.mjs。
 */
export function readIdleMemoryConfig({ prefsFile = '', env = process.env } = {}) {
  let stored = {}
  if (prefsFile) {
    try {
      const parsed = JSON.parse(readFileSync(prefsFile, 'utf8'))
      if (parsed && typeof parsed === 'object') stored = parsed
    } catch { /* 读取失败回默认 */ }
  }
  return {
    tabDiscardMs: parseMsOverride(env?.DSH_TAB_DISCARD_MS, parseMinutesMs(stored.tabDiscardMinutes, DEFAULT_IDLE_MEMORY_CONFIG.tabDiscardMs)),
    windowDiscardMs: parseMsOverride(env?.DSH_WINDOW_DISCARD_MS, parseMinutesMs(stored.windowDiscardMinutes, DEFAULT_IDLE_MEMORY_CONFIG.windowDiscardMs)),
    mainWindowIdleMs: parseMsOverride(env?.DSH_MAIN_WINDOW_IDLE_MS, parseMinutesMs(stored.mainWindowIdleMinutes, DEFAULT_IDLE_MEMORY_CONFIG.mainWindowIdleMs)),
    guestIdleMs: parseMsOverride(env?.DSH_GUEST_IDLE_MS, parseMinutesMs(stored.guestIdleMinutes, DEFAULT_IDLE_MEMORY_CONFIG.guestIdleMs)),
  }
}

/**
 * 托盘隐藏后的主窗口空闲销毁控制器：
 * 当主窗口隐藏到托盘且没有任何活跃（未卸载）的内部标签页持续超过阈值时，
 * 安全销毁 BrowserWindow 释放管理页渲染进程与 GPU 占用；下次点击托盘或打开管理页时由 showManager() 重建。
 */
export function createMainWindowIdleController({
  getMainWindow = () => null,
  getTabs = () => null,
  hasTray = () => false,
  isQuitting = () => false,
  isQuitConfirmActive = () => false,
  isTabDragActive = () => false,
  getIdleMs = () => DEFAULT_IDLE_MEMORY_CONFIG.mainWindowIdleMs,
  onDestroyIdle = (win) => { if (win && !win.isDestroyed?.()) win.destroy() },
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
  now = () => Date.now(),
  log = () => {},
} = {}) {
  let timer = null
  let idleSince = 0

  function hasActiveInternalTabs() {
    const list = getTabs()?.tabs || []
    return list.some((tab) => !tab?.discarded && tab?.view && !tab.view.webContents?.isDestroyed?.())
  }

  function clearTimer() {
    if (timer === null) return
    clearTimeoutImpl(timer)
    timer = null
  }

  function cancel() {
    idleSince = 0
    clearTimer()
  }

  function canDestroy() {
    if (isQuitting() || isQuitConfirmActive() || isTabDragActive()) return false
    const win = getMainWindow()
    if (!win || win.isDestroyed?.() || win.isVisible?.()) return false
    if (!hasTray()) return false
    if (hasActiveInternalTabs()) return false
    return true
  }

  function evaluate() {
    const win = getMainWindow()
    if (isQuitting() || !win || win.isDestroyed?.() || win.isVisible?.()) {
      cancel()
      return false
    }
    if (!hasTray() || hasActiveInternalTabs()) {
      cancel()
      return false
    }
    const idleMs = Number(getIdleMs())
    if (!Number.isFinite(idleMs) || idleMs <= 0) {
      cancel()
      return false
    }
    const current = now()
    if (!idleSince) idleSince = current
    const elapsed = current - idleSince
    if (elapsed >= idleMs) {
      if (!canDestroy()) {
        // 正在等退出确认或拖拽时顺延再检，避免打断当前交互。
        clearTimer()
        timer = setTimeoutImpl(() => {
          timer = null
          evaluate()
        }, Math.min(5000, Math.max(200, idleMs)))
        timer?.unref?.()
        return false
      }
      cancel()
      log('管理页窗口托盘空闲超时，释放渲染进程')
      onDestroyIdle(win)
      return true
    }
    clearTimer()
    timer = setTimeoutImpl(() => {
      timer = null
      evaluate()
    }, Math.max(1, idleMs - elapsed))
    timer?.unref?.()
    return false
  }

  return {
    cancel,
    evaluate,
    onShow: cancel,
    onHide: evaluate,
    onTabsChanged: evaluate,
    stop: cancel,
    get idleSince() { return idleSince },
    get pending() { return timer !== null },
  }
}
