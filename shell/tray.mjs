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
  computerUse,
  computerUseShortcut,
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
  log = console.log,
}) {
  let tray = null
  let trayMenuKey = ''
  let lastTrayText = ''
  let pollTimer = null
  let stopped = false

  function hasTray() {
    return Boolean(tray)
  }

  function createTray() {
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
    tray.setToolTip('DSH-X')
    // Windows 托盘点左键叫回管理页（右键才是菜单）；macOS 点菜单栏图标默认弹菜单，不抢。
    if (isWindows) tray.on('click', () => showManager())
    syncTrayMenu()
    return tray
  }

  /** 菜单只在内容变化时重建，轮询不会把用户正展开的子菜单拆掉。 */
  function syncTrayMenu() {
    if (!tray) return
    const state = getState()
    const en = state.lang === 'en'
    const cu = computerUse.status()
    const showCu = cu.enabled || cu.running || cu.halted
    const cuLabel = cu.running
      ? (en ? `Computer Use: Active${cu.currentApp ? ` (${cu.currentApp})` : ''}` : `电脑操作：运行中${cu.currentApp ? `（${cu.currentApp}）` : ''}`)
      : cu.halted
        ? (en ? 'Computer Use: Stopped' : '电脑操作：已停止')
        : (en ? 'Computer Use: Ready' : '电脑操作：已就绪')
    const key = JSON.stringify([
      en,
      showCu,
      cuLabel,
      cu.halted,
      cu.enabled,
      state.launches.map((row) => [row.id, launchLabel(row, en), LAUNCH_ACTIONS.map(({ action }) => launchActionEnabled(row, action))]),
    ])
    if (key === trayMenuKey) return
    trayMenuKey = key
    tray.setToolTip(cu.running
      ? (en ? `DSH-X · Computer Use active${cu.currentApp ? ` (${cu.currentApp})` : ''}` : `DSH-X · 正在电脑操作${cu.currentApp ? `（${cu.currentApp}）` : ''}`)
      : 'DSH-X')
    const cuMenuItems = showCu ? [
      { label: cuLabel, enabled: false },
      ...(cu.halted && cu.enabled
        ? [{ label: en ? 'Resume Computer Use' : '恢复电脑操作', click: () => { try { computerUse.resume() } catch { /* ignore */ } } }]
        : cu.enabled
          ? [{ label: en ? 'Stop Computer Use' : '停止电脑操作', accelerator: computerUseShortcut, click: () => void computerUse.stop('tray') }]
          : []),
      { type: 'separator' },
    ] : []
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: en ? 'Open DSH-X' : '打开启动器', click: () => showManager() },
      { type: 'separator' },
      ...cuMenuItems,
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
    ]))
  }

  /** 每隔一会儿取一次状态：托盘文案、标签页、独立窗口都跟着它走。 */
  async function pollTray() {
    pollTimer = null
    if (stopped || isQuitting()) return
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
    createTray,
    syncTrayMenu,
    pollTray,
    startPolling,
    stop,
    trayAction,
  }
}
