/**
 * 系统托盘、应用菜单与状态轮询控制器（外壳侧）。
 *
 * 与 shell/core-bootstrap.mjs 一致：不顶层 import electron，外部能力全部注入，
 * 以便 node --test 在纯 Node 环境下直接覆盖菜单构造、轮询启停与失败回退逻辑。
 * 不 import 核心 src/（外壳与核心分包独立更新）。
 */
import {
  LAUNCH_ACTIONS,
  launchActionEnabled,
  launchActionRequest,
  launchLabel,
  parseTrayState,
} from './model.mjs'

/** 托盘轮询 /api/tray 的间隔：用于旧核心 HTTP 回退，和 Rust 外壳一致。 */
export const TRAY_POLL_MS = 1500
/** 同进程核心已通过 setHost({ onStateChanged }) 即时推送状态，定时轮询仅作兜底（含外部改写 settings.json）。 */
export const TRAY_IN_PROCESS_POLL_MS = 10_000
export const TRAY_REQUEST_TIMEOUT_MS = 2000
/** 托盘里的启动 / 修复可能很慢，后台等它，不卡菜单。 */
export const TRAY_ACTION_TIMEOUT_MS = 120_000
/** 托盘图标被系统移除后重建的最小间隔：避免 Windows 把图标收进溢出区时来回重建。 */
export const TRAY_HEAL_MIN_MS = 30_000
/** 连续自动重建托盘的上限：达到后不再折腾，交给窗口/重新启动兜底。 */
export const TRAY_HEAL_MAX_ATTEMPTS = 4

/**
 * 构造 macOS 应用菜单。
 * 不用系统预设 Quit 项：预设项会绕过管理服务的收尾（停 dsh、通知页面），必须走自定义 quit()。
 */
export function buildAppMenu({ Menu, quit, tabHosts, closeWindow }) {
  return Menu.buildFromTemplate([
    {
      label: 'DSH-X',
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { label: 'Quit DSH-X', accelerator: 'Command+Q', click: () => quit() },
      ],
    },
    { role: 'editMenu' },
    {
      label: 'Window',
      submenu: [
        { role: 'minimize' },
        { role: 'togglefullscreen' },
        {
          id: 'detach-tab',
          label: '移到新窗口',
          enabled: false,
          click: (_item, window) => {
            const host = tabHosts().find((item) => item.window === window)
            if (host?.detacher.canCreateWindow(host.selected)) host.detacher.detach({ id: host.selected })
          },
        },
        { label: 'Close Window', accelerator: 'Command+W', click: (_item, window) => closeWindow(window) },
      ],
    },
  ])
}

/**
 * 创建托盘与轮询控制器：管理 Tray 生命周期、菜单去重重绘、/api/tray 定时轮询与托盘动作派发。
 */
export function createTrayController({
  Tray,
  Menu,
  isWindows = false,
  trayImage,
  getState,
  getServer,
  getManagerUrl,
  isQuitting,
  refreshPrefs,
  applyState,
  showManager,
  getMainWindow,
  quit,
  fetchImpl = fetch,
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
  pollMs: configuredPollMs,
  inProcessPollMs = TRAY_IN_PROCESS_POLL_MS,
  requestTimeoutMs = TRAY_REQUEST_TIMEOUT_MS,
  actionTimeoutMs = TRAY_ACTION_TIMEOUT_MS,
  shouldHealTray = () => false,
  log = console.log,
  now = () => Date.now(),
}) {
  let tray = null
  // 托盘菜单必须保留强引用：Electron 在 Windows 上只弱持有 setContextMenu 传入的 Menu，
  // 被 GC 后菜单会失效（部分版本还会连带图标异常）。
  let trayMenu = null
  let trayMenuKey = ''
  let lastTrayText = ''
  let pollTimer = null
  let stopped = false
  // 曾经成功创建过托盘：只有这种状态下才自动重建，避免无托盘桌面环境每轮重试 + 刷日志。
  let trayEverCreated = false
  let sawVisibleIcon = false
  let lastHealAt = 0
  let healAttempts = 0

  function trayAlive() {
    return Boolean(tray && !(typeof tray.isDestroyed === 'function' && tray.isDestroyed()))
  }

  function hasTray() {
    return trayAlive()
  }

  /**
   * 托盘图标当前可不可见。
   * - 'ok'：查得到有效矩形（或测试替身没有 getBounds，按可用处理）；
   * - 'hidden'：能查到但矩形为零（被系统收进溢出区 / 通知区未注册）；
   * - 'missing'：Tray 对象不存在、已销毁或 getBounds 抛错。
   */
  function trayIconState() {
    if (!trayAlive()) return 'missing'
    if (typeof tray.getBounds !== 'function') return 'ok'
    try {
      const bounds = tray.getBounds()
      if (!bounds || typeof bounds !== 'object') return 'ok'
      const width = Number(bounds.width) || 0
      const height = Number(bounds.height) || 0
      if (width > 0 && height > 0) {
        sawVisibleIcon = true
        return 'ok'
      }
      return 'hidden'
    } catch {
      return 'missing'
    }
  }

  /** 图标消失后要不要尝试重建：只有「以前确实显示过」且未超过重建上限才动手。 */
  function needsHeal() {
    if (!trayEverCreated) return false
    if (stopped || isQuitting()) return false
    const state = trayIconState()
    if (state === 'ok') return false
    if (state === 'hidden' && !sawVisibleIcon) return false
    if (healAttempts >= TRAY_HEAL_MAX_ATTEMPTS) return false
    return now() - lastHealAt >= TRAY_HEAL_MIN_MS
  }

  function recreateTray() {
    if (tray && typeof tray.destroy === 'function') {
      try { tray.destroy() } catch { /* 已经销毁 */ }
    }
    tray = null
    trayMenu = null
    trayMenuKey = ''
    return createTray()
  }

  /** 托盘图标丢失时重建（带限流）；返回是否尝试了重建。 */
  function healTray() {
    if (!needsHeal()) return false
    lastHealAt = now()
    healAttempts += 1
    log(`系统托盘图标不可用，重建托盘（第 ${healAttempts} 次）`)
    const created = recreateTray()
    return Boolean(created)
  }

  function createTray() {
    if (trayAlive()) return tray
    const image = trayImage()
    // Linux 缺 appindicator / 桌面环境没有托盘时 Tray 会抛：别让整个外壳起不来，
    // 记成没有托盘（关窗口就真退出，见 main.mjs 的 close 处理）
    try {
      tray = new Tray(image)
    } catch (error) {
      tray = null
      log(`系统托盘不可用，关窗口将直接退出：${error?.message || error}`)
      return null
    }
    trayEverCreated = true
    tray.setToolTip('DSH-X')
    // Windows 托盘点左键叫回管理页（右键才是菜单）；macOS 点菜单栏图标默认弹菜单，不抢。
    if (isWindows) tray.on('click', () => showManager())
    // 重建托盘时状态文本可能没变，必须把旧 key 清掉才能给新 Tray 装上菜单。
    trayMenuKey = ''
    syncTrayMenu()
    return tray
  }

  /**
   * 确保托盘可用：关窗口隐藏到托盘前调用。
   * 托盘对象还在就用它（图标在溢出区也算可用）；真丢了/从没建成才尝试（重建）创建。
   */
  function ensureTray() {
    if (trayAlive()) {
      healTray()
      return true
    }
    // 托盘真没了（或从没建成）：带限流重试创建，避免无托盘桌面每 30s 刷一条失败日志。
    const current = now()
    if (lastHealAt > 0 && current - lastHealAt < TRAY_HEAL_MIN_MS) return false
    lastHealAt = current
    trayEverCreated = true
    const created = createTray()
    return Boolean(created) && trayAlive()
  }

  /** 菜单只在内容变化时重建，轮询不会把用户正展开的子菜单拆掉。 */
  function syncTrayMenu() {
    if (!trayAlive()) return
    const state = getState()
    const en = state.lang === 'en'
    const key = JSON.stringify([
      en,
      state.launches.map((row) => [row.id, launchLabel(row, en), LAUNCH_ACTIONS.map(({ action }) => launchActionEnabled(row, action))]),
    ])
    if (key === trayMenuKey) return
    trayMenuKey = key
    tray.setToolTip('DSH-X')
    trayMenu = Menu.buildFromTemplate([
      { label: en ? 'Open DSH-X' : '打开启动器', click: () => showManager() },
      { type: 'separator' },
      ...state.launches.map((row) => ({
        label: launchLabel(row, en),
        submenu: LAUNCH_ACTIONS.map(({ action, zh, en: english }) => ({
          label: en ? english : zh,
          enabled: launchActionEnabled(row, action),
          click: () => {
            const body = launchActionRequest(row, action)
            if (body) void trayAction(body)
          },
        })),
      })),
      { type: 'separator' },
      { label: en ? 'Quit' : '退出', click: () => quit() },
    ])
    tray.setContextMenu(trayMenu)
  }

  /** 每隔一会儿取一次状态：托盘文案、标签页、独立窗口都跟着它走。 */
  async function pollTray() {
    pollTimer = null
    if (stopped || isQuitting()) return
    // 托盘图标被系统收走（Explorer 重启、通知区异常）时尽量自己补回来；
    // 只在没有可见窗口时做，避免用户正用着窗口时图标位置来回跳。
    try {
      if (shouldHealTray()) healTray()
    } catch { /* 托盘自愈失败不影响轮询 */ }
    // 设置页改完就落盘：文件变了才重读，硬件加速之外的开关都实时生效
    refreshPrefs()
    let inProcess = false
    try {
      // 核心就在本进程里：优先直接取，省掉周期性的本机 HTTP 与 JSON 解析；
      // 且状态变化由 setHost({ onStateChanged }) 即时推送，定时轮询仅作兜底。
      // 旧核心没有这个导出时退回原接口，仍按 1.5s 轮询，核心仍然可以独立于外壳更新。
      const server = getServer()
      inProcess = typeof server?.trayStateText === 'function'
      const text = inProcess
        ? server.trayStateText()
        : await (await fetchImpl(`${getManagerUrl()}api/tray`, { signal: AbortSignal.timeout(requestTimeoutMs) })).text()
      // 文本未变化（且非空）时跳过解析与 applyState，避免空闲轮询重复跑全链路状态分发。
      if (!text || text !== lastTrayText) {
        applyState(parseTrayState(text))
        lastTrayText = typeof text === 'string' ? text : ''
      }
    } catch { /* 下一轮再问 */ }
    const pollMs = configuredPollMs !== undefined
      ? configuredPollMs
      : (inProcess ? inProcessPollMs : TRAY_POLL_MS)
    if (!stopped && !isQuitting()) pollTimer = setTimeoutImpl(pollTray, pollMs)
  }

  function startPolling() {
    stopped = false
    if (pollTimer !== null) {
      clearTimeoutImpl(pollTimer)
      pollTimer = null
    }
    return pollTray()
  }

  /** 停止后续轮询并清掉挂起的定时器，退出路径可重复调用。 */
  function stop() {
    stopped = true
    lastTrayText = ''
    if (pollTimer !== null) {
      clearTimeoutImpl(pollTimer)
      pollTimer = null
    }
  }

  /** 托盘的启动项操作：后台请求，失败就把管理页叫出来、用页面自己的提示说明原因。 */
  async function trayAction(body) {
    const en = getState().lang === 'en'
    let error = ''
    try {
      const res = await fetchImpl(`${getManagerUrl()}api/tray/action`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(actionTimeoutMs),
      })
      if (!res.ok) error = (await res.json().catch(() => ({}))).error || (en ? 'Tray action failed. Check the logs.' : '托盘操作失败，请查看日志')
    } catch {
      error = en ? 'Unable to reach DSH-X. Check the logs.' : '无法连接启动器，请查看日志'
    }
    if (!error) return
    showManager()
    const mainWindow = getMainWindow()
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.executeJavaScript(`notify(${JSON.stringify(error)})`).catch(() => {})
    }
  }

  return {
    hasTray,
    isHealthy: () => trayAlive() && trayIconState() !== 'missing',
    trayIconState,
    trayIconEverVisible: () => sawVisibleIcon,
    ensureTray,
    healTray,
    createTray,
    syncTrayMenu,
    pollTray,
    startPolling,
    stop,
    trayAction,
  }
}
