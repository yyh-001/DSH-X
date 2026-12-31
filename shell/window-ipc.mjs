/**
 * 外壳窗口 IPC 路由与标签右键菜单（不顶层 import electron 或核心 src/）。
 *
 * 所有来自渲染进程的 `window.ipc.postMessage` 都在这里按发送方（管理页、独立标签窗顶栏、
 * 本地空闲占位页）校验来源与 mainFrame 后再分派，其他 webContents 发来的消息一律丢弃。
 */
import { launchForView } from './instance-views.mjs'
import { isLoopbackUrl, launchActionRequest, parseTabAction } from './model.mjs'
import { managerTabSender } from './tab-detach.mjs'

/** 单条 IPC 消息的长度上限：渲染进程只发短命令或轻量 JSON，拦掉异常大报文。 */
export const MAX_IPC_MESSAGE_LENGTH = 64 * 1024

/** 每个 dsh 标签页允许动态登记的侧栏浏览器透传快捷键上限，避免渲染进程无限塞入条目。 */
export const MAX_CUSTOM_SHORTCUTS = 64

/** 单条快捷键描述字符串的最大长度。 */
const MAX_SHORTCUT_SPEC_LENGTH = 64

/**
 * 焦点落在右侧栏浏览器 `<webview>` guest 时，默认透传回宿主 dsh 页面的非编辑快捷键（#93）。
 * - `Mod` 按平台解析：macOS 为 ⌘（Meta），Windows/Linux 为 Ctrl；
 * - 这些组合均不是网页正文编辑快捷键，且对应 dsh 常用命令面板 / 新会话 / 侧栏 / 快捷键说明 / 设置。
 */
export const DEFAULT_APP_SHORTCUTS = Object.freeze([
  'Mod+K',
  'Mod+N',
  'Mod+Shift+N',
  'Mod+Shift+P',
  'Mod+B',
  'Mod+Shift+B',
  'Mod+/',
  'Mod+,',
])

const BARE_MODIFIER_KEYS = new Set([
  'control',
  'meta',
  'shift',
  'alt',
  'altgraph',
  'capslock',
  'numlock',
  'scrolllock',
  'os',
  'super',
])

const IME_CONTROL_KEYS = new Set(['process', 'dead', 'unidentified'])

/** 物理键位 `code` → 规范化键值：用于在中文标点模式（如 `，`、`、`）或非拉丁键盘布局下兜底匹配。 */
const CODE_TO_KEY = Object.freeze({
  Slash: '/',
  Comma: ',',
  Period: '.',
  Backslash: '\\',
  BracketLeft: '[',
  BracketRight: ']',
  Minus: '-',
  Equal: '=',
  Backquote: '`',
  Semicolon: ';',
  Quote: "'",
  Tab: 'tab',
  Escape: 'escape',
  Enter: 'enter',
  NumpadEnter: 'enter',
  Space: ' ',
  Backspace: 'backspace',
  Delete: 'delete',
  Home: 'home',
  End: 'end',
  PageUp: 'pageup',
  PageDown: 'pagedown',
  ArrowUp: 'arrowup',
  ArrowDown: 'arrowdown',
  ArrowLeft: 'arrowleft',
  ArrowRight: 'arrowright',
})

const KEY_TO_CODE = Object.freeze({
  '/': 'Slash',
  ',': 'Comma',
  '.': 'Period',
  '\\': 'Backslash',
  '[': 'BracketLeft',
  ']': 'BracketRight',
  '-': 'Minus',
  '=': 'Equal',
  '`': 'Backquote',
  ';': 'Semicolon',
  "'": 'Quote',
  tab: 'Tab',
  escape: 'Escape',
  enter: 'Enter',
  ' ': 'Space',
  backspace: 'Backspace',
  delete: 'Delete',
  home: 'Home',
  end: 'End',
  pageup: 'PageUp',
  pagedown: 'PageDown',
  arrowup: 'ArrowUp',
  arrowdown: 'ArrowDown',
  arrowleft: 'ArrowLeft',
  arrowright: 'ArrowRight',
})

const KEY_TO_KEYCODE = Object.freeze({
  '/': 191,
  ',': 188,
  '.': 190,
  '\\': 220,
  '[': 219,
  ']': 221,
  '-': 189,
  '=': 187,
  '`': 192,
  ';': 186,
  "'": 222,
  tab: 9,
  escape: 27,
  enter: 13,
  ' ': 32,
  backspace: 8,
  delete: 46,
  home: 36,
  end: 35,
  pageup: 33,
  pagedown: 34,
  arrowleft: 37,
  arrowup: 38,
  arrowright: 39,
  arrowdown: 40,
})

const NAMED_KEY_DISPLAY = Object.freeze({
  tab: 'Tab',
  escape: 'Escape',
  enter: 'Enter',
  ' ': 'Space',
  backspace: 'Backspace',
  delete: 'Delete',
  home: 'Home',
  end: 'End',
  pageup: 'PageUp',
  pagedown: 'PageDown',
  arrowup: 'ArrowUp',
  arrowdown: 'ArrowDown',
  arrowleft: 'ArrowLeft',
  arrowright: 'ArrowRight',
})

const KEY_ALIASES = Object.freeze({
  esc: 'escape',
  slash: '/',
  comma: ',',
  period: '.',
  dot: '.',
  backslash: '\\',
  bracketleft: '[',
  bracketright: ']',
  minus: '-',
  equal: '=',
  backquote: '`',
  semicolon: ';',
  quote: "'",
  space: ' ',
  spacebar: ' ',
  return: 'enter',
  del: 'delete',
  up: 'arrowup',
  down: 'arrowdown',
  left: 'arrowleft',
  right: 'arrowright',
})

/** 无论是否由宿主动态登记，都绝不能从侧栏网页里劫持的常规文本编辑键。 */
const PROTECTED_EDIT_KEYS = new Set(['c', 'v', 'x', 'a', 'z', 'y', 'f'])
const PROTECTED_SHIFT_EDIT_KEYS = new Set(['v', 'z'])
const PROTECTED_NAV_EDIT_KEYS = new Set([
  'backspace',
  'delete',
  'arrowleft',
  'arrowright',
  'arrowup',
  'arrowdown',
  'home',
  'end',
  'enter',
  ' ',
])

function keyFromCode(code) {
  if (typeof code !== 'string' || !code) return ''
  if (/^Key[A-Z]$/.test(code)) return code.slice(3).toLowerCase()
  if (/^Digit[0-9]$/.test(code)) return code.slice(5)
  if (/^F(?:[1-9]|1[0-2])$/.test(code)) return code.toLowerCase()
  return CODE_TO_KEY[code] || ''
}

function normalizeSpecKey(raw) {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (trimmed === '+') return ''
  const lower = trimmed.toLowerCase()
  if (BARE_MODIFIER_KEYS.has(lower) || IME_CONTROL_KEYS.has(lower)) return ''
  if (lower in KEY_ALIASES) return KEY_ALIASES[lower]
  if (/^[a-z0-9]$/.test(lower)) return lower
  if (/^f(?:[1-9]|1[0-2])$/.test(lower)) return lower
  if (lower in KEY_TO_CODE) return lower
  const byCode = keyFromCode(trimmed)
  if (byCode) return byCode
  return ''
}

/**
 * 从 Electron `before-input-event` 的 `input` 提取规范化键值。
 * 优先尊重逻辑键位 `input.key`（照顾 Dvorak/AZERTY 布局），遇到 Shift 改变标点、
 * 中文标点模式（`，` / `、`）或非拉丁键盘布局时，再回退到物理 `input.code`。
 */
export function normalizeInputKey(input) {
  if (!input || typeof input !== 'object') return ''
  const rawKey = typeof input.key === 'string' ? input.key : ''
  const lower = rawKey.toLowerCase()
  if (BARE_MODIFIER_KEYS.has(lower) || IME_CONTROL_KEYS.has(lower)) return ''
  if (/^[a-z0-9]$/.test(lower)) return lower
  if (/^f(?:[1-9]|1[0-2])$/.test(lower)) return lower
  if (lower in KEY_TO_CODE) return lower
  return keyFromCode(input.code)
}

function codeForKey(normalizedKey, rawCode = '') {
  if (typeof rawCode === 'string' && rawCode) return rawCode
  if (/^[a-z]$/.test(normalizedKey)) return `Key${normalizedKey.toUpperCase()}`
  if (/^[0-9]$/.test(normalizedKey)) return `Digit${normalizedKey}`
  if (/^f(?:[1-9]|1[0-2])$/.test(normalizedKey)) return normalizedKey.toUpperCase()
  return KEY_TO_CODE[normalizedKey] || ''
}

function keyCodeForKey(normalizedKey) {
  if (/^[a-z]$/.test(normalizedKey)) return normalizedKey.toUpperCase().charCodeAt(0)
  if (/^[0-9]$/.test(normalizedKey)) return normalizedKey.charCodeAt(0)
  if (/^f(?:[1-9]|1[0-2])$/.test(normalizedKey)) return 111 + Number(normalizedKey.slice(1))
  return KEY_TO_KEYCODE[normalizedKey] || 0
}

function displayKeyForSpec(normalizedKey) {
  if (/^[a-z]$/.test(normalizedKey)) return normalizedKey.toUpperCase()
  if (/^f(?:[1-9]|1[0-2])$/.test(normalizedKey)) return normalizedKey.toUpperCase()
  return NAMED_KEY_DISPLAY[normalizedKey] || normalizedKey
}

function domKeyForInput(input, normalizedKey) {
  if (/^[a-z]$/.test(normalizedKey)) return input.shift ? normalizedKey.toUpperCase() : normalizedKey
  if (/^f(?:[1-9]|1[0-2])$/.test(normalizedKey)) return normalizedKey.toUpperCase()
  if (normalizedKey in NAMED_KEY_DISPLAY) return normalizedKey === ' ' ? ' ' : NAMED_KEY_DISPLAY[normalizedKey]
  // 标点在中文输入法下可能是全角 `，` / `、`：统一还原成 ASCII 标点，保证 dsh 的 `e.key === ','` 可命中。
  const raw = typeof input.key === 'string' ? input.key : ''
  if (raw.length === 1 && raw.charCodeAt(0) >= 0x20 && raw.charCodeAt(0) <= 0x7e) return raw
  return normalizedKey
}

function isProtectedSpec(parsed) {
  if (!parsed) return true
  const hasPrimary = parsed.mod || parsed.ctrl || parsed.meta
  if (!hasPrimary && !parsed.alt) return true
  if (hasPrimary && !parsed.alt) {
    if (!parsed.shift && PROTECTED_EDIT_KEYS.has(parsed.key)) return true
    if (parsed.shift && PROTECTED_SHIFT_EDIT_KEYS.has(parsed.key)) return true
    if (PROTECTED_NAV_EDIT_KEYS.has(parsed.key)) return true
    // 宿主标签快捷键（Ctrl/Cmd+Tab、W、R）由外壳统一接管，不允许被应用动态登记覆盖产生歧义。
    if (parsed.key === 'tab' || (parsed.key === 'w' && !parsed.shift) || parsed.key === 'r') return true
  }
  return false
}

/** 格式化已解析的快捷键为规范化加速器字符串（如 `Mod+K`、`Mod+Shift+P`、`Ctrl+Alt+L`）。 */
export function formatShortcutSpec(parsed) {
  const parts = []
  if (parsed.mod) parts.push('Mod')
  if (parsed.ctrl) parts.push('Ctrl')
  if (parsed.meta) parts.push('Meta')
  if (parsed.alt) parts.push('Alt')
  if (parsed.shift) parts.push('Shift')
  parts.push(displayKeyForSpec(parsed.key))
  return parts.join('+')
}

/**
 * 解析并校验一条快捷键描述（字符串如 `'Mod+Shift+P'`，或对象 `{ key, mod, shift }`）。
 * 拒绝裸按键、纯 Shift+字符、修饰键本体以及受保护的文本编辑快捷键，避免劫持侧栏网页正常输入。
 */
export function parseShortcutSpec(spec) {
  if (typeof spec === 'string') {
    const text = spec.trim()
    if (!text || text.length > MAX_SHORTCUT_SPEC_LENGTH) return null
    const tokens = text.split('+').map((part) => part.trim())
    if (tokens.length < 2 || tokens.some((part) => !part)) return null
    const rawKey = tokens.pop()
    const parsed = { mod: false, ctrl: false, meta: false, alt: false, shift: false, key: '' }
    for (const token of tokens) {
      const lower = token.toLowerCase()
      if (lower === 'mod' || lower === 'cmdorctrl' || lower === 'commandorcontrol') parsed.mod = true
      else if (lower === 'ctrl' || lower === 'control') parsed.ctrl = true
      else if (lower === 'meta' || lower === 'cmd' || lower === 'command' || lower === 'super') parsed.meta = true
      else if (lower === 'alt' || lower === 'option') parsed.alt = true
      else if (lower === 'shift') parsed.shift = true
      else return null
    }
    // `Mod` 与显式 `Ctrl`/`Meta` 语义冲突，直接拒收避免跨平台歧义。
    if (parsed.mod && (parsed.ctrl || parsed.meta)) return null
    const key = normalizeSpecKey(rawKey)
    if (!key) return null
    parsed.key = key
    if (isProtectedSpec(parsed)) return null
    return { ...parsed, accelerator: formatShortcutSpec(parsed) }
  }
  if (spec && typeof spec === 'object' && !Array.isArray(spec)) {
    if (typeof spec.accelerator === 'string') return parseShortcutSpec(spec.accelerator)
    const parsed = {
      mod: Boolean(spec.mod || spec.cmdOrCtrl || spec.commandOrControl),
      ctrl: Boolean(spec.ctrl || spec.ctrlKey || spec.control),
      meta: Boolean(spec.meta || spec.metaKey || spec.cmd || spec.command),
      alt: Boolean(spec.alt || spec.altKey),
      shift: Boolean(spec.shift || spec.shiftKey),
      key: normalizeSpecKey(spec.key || spec.code || ''),
    }
    if (!parsed.key || (parsed.mod && (parsed.ctrl || parsed.meta))) return null
    if (isProtectedSpec(parsed)) return null
    return { ...parsed, accelerator: formatShortcutSpec(parsed) }
  }
  return null
}

const DEFAULT_PARSED_APP_SHORTCUTS = Object.freeze(DEFAULT_APP_SHORTCUTS.map((item) => parseShortcutSpec(item)))

/**
 * 判断一条来自侧栏 guest 的按键是否属于「绝不可劫持」的普通输入 / IME 组字 / 文本编辑快捷键。
 */
export function isProtectedEditingInput(input, platform = process.platform) {
  if (!input || input.type !== 'keyDown') return true
  if (input.isComposing === true) return true
  const rawLower = typeof input.key === 'string' ? input.key.toLowerCase() : ''
  if (IME_CONTROL_KEYS.has(rawLower) || BARE_MODIFIER_KEYS.has(rawLower)) return true
  const hasAnyModifier = Boolean(input.control || input.meta || input.alt)
  if (!hasAnyModifier) return true
  const key = normalizeInputKey(input)
  if (!key) return true
  // 只要按下了 Ctrl 或 Meta（不含 Alt），常见文本编辑与光标导航快捷键一律留给 guest 网页自己处理。
  if ((input.control || input.meta) && !input.alt) {
    if (!input.shift && PROTECTED_EDIT_KEYS.has(key)) return true
    if (input.shift && PROTECTED_SHIFT_EDIT_KEYS.has(key)) return true
    if (PROTECTED_NAV_EDIT_KEYS.has(key)) return true
    // macOS 输入框的 Cocoa/Emacs 文本编辑键（⌃A/⌃E/⌃K/⌃H/⌃D 等）不能被当成跨平台应用快捷键。
    if (platform === 'darwin' && input.control && !input.meta && !input.shift) {
      if (['e', 'k', 'h', 'd', 'b', 'n', 'p', 't', 'o'].includes(key)) return true
    }
  }
  return false
}

/** 按平台解析 `Mod` 后，精确比对 `before-input-event` 的 `input` 是否命中某条已解析快捷键。 */
export function matchesShortcutSpec(input, parsed, platform = process.platform) {
  if (!input || !parsed || input.type !== 'keyDown' || input.isComposing === true) return false
  const wantCtrl = parsed.mod ? platform !== 'darwin' : parsed.ctrl
  const wantMeta = parsed.mod ? platform === 'darwin' : parsed.meta
  if (Boolean(input.control) !== wantCtrl) return false
  if (Boolean(input.meta) !== wantMeta) return false
  if (Boolean(input.alt) !== parsed.alt) return false
  if (Boolean(input.shift) !== parsed.shift) return false
  return normalizeInputKey(input) === parsed.key
}

/** 构造经 IPC 发回宿主 dsh 页面的快捷键事件负载（用于 `dshDesktop.keyboard` 与合成 `KeyboardEvent`）。 */
export function buildShortcutEventPayload(input, { accelerator, lease = '' } = {}) {
  const normalizedKey = normalizeInputKey(input)
  return {
    key: domKeyForInput(input, normalizedKey),
    code: codeForKey(normalizedKey, input.code),
    keyCode: keyCodeForKey(normalizedKey),
    ctrlKey: Boolean(input.control),
    metaKey: Boolean(input.meta),
    shiftKey: Boolean(input.shift),
    altKey: Boolean(input.alt),
    repeat: Boolean(input.isAutoRepeat),
    accelerator: typeof accelerator === 'string' ? accelerator : '',
    source: 'sidebar-browser',
    lease: typeof lease === 'string' ? lease : '',
  }
}

/**
 * 侧栏浏览器 guest `before-input-event` 的统一决策纯函数（#93）：
 * 1. 标签拖动期间的 Escape → 取消拖动；
 * 2. 宿主标签快捷键（Ctrl/Cmd+Tab、Shift+Tab、W、R）→ 与 tabs.mjs / main.mjs 保持完全统一；
 * 3. 普通输入 / IME / 文本编辑快捷键（C/V/X/A/Z/Y/F 等）→ 绝不拦截，原样留给侧栏网页；
 * 4. 命中默认或动态登记的 dsh 应用快捷键 → 首次按下转发回宿主，长按重复仅拦截 guest 避免误触发。
 */
export function classifyGuestInput(input, {
  platform = process.platform,
  tabDragActive = false,
  customShortcuts = [],
  lease = '',
  defaultShortcuts = DEFAULT_PARSED_APP_SHORTCUTS,
} = {}) {
  if (!input || input.type !== 'keyDown') return { kind: 'ignore', preventDefault: false }
  if (tabDragActive && input.key === 'Escape') {
    return { kind: 'cancel-tab-drag', preventDefault: true }
  }
  const hostAction = shortcutAction(input, true)
  if (hostAction) {
    return { kind: 'host-action', action: hostAction, preventDefault: true }
  }
  if (isProtectedEditingInput(input, platform)) {
    return { kind: 'ignore', preventDefault: false }
  }
  const candidates = []
  for (const item of defaultShortcuts) {
    const parsed = typeof item === 'string' ? parseShortcutSpec(item) : item
    if (parsed) candidates.push(parsed)
  }
  for (const item of customShortcuts) {
    const parsed = typeof item === 'string' ? parseShortcutSpec(item) : item
    if (parsed) candidates.push(parsed)
  }
  for (const parsed of candidates) {
    if (!matchesShortcutSpec(input, parsed, platform)) continue
    if (input.isAutoRepeat === true) {
      return { kind: 'swallow-repeat', accelerator: parsed.accelerator, preventDefault: true }
    }
    return {
      kind: 'forward-app',
      accelerator: parsed.accelerator,
      payload: buildShortcutEventPayload(input, { accelerator: parsed.accelerator, lease }),
      preventDefault: true,
    }
  }
  return { kind: 'ignore', preventDefault: false }
}

/**
 * 侧栏浏览器 guest 快捷键桥控制器（主进程侧，无顶层 electron 依赖）：
 * - 维护每个 dsh 标签页动态登记的自定义非编辑快捷键（按 owner 隔离，有数量上限）；
 * - 负责绑定与幂等解绑 guest `before-input-event`，在 guest / owner 销毁或导航时彻底清理无泄漏；
 * - 校验动态登记 IPC 必须来自已登记的顶层回环 dsh 标签页。
 */
export function createGuestShortcutController({
  browserIpc,
  platform = process.platform,
  isTabDragActive = () => false,
  stopTabDrag = () => {},
} = {}) {
  /** @type {Map<object, Map<string, object>>} */
  const customByOwner = new Map()
  /** @type {Map<object, Set<() => void>>} */
  const disposersByOwner = new Map()

  function customMapFor(owner, create = false) {
    let map = customByOwner.get(owner)
    if (!map && create) {
      map = new Map()
      customByOwner.set(owner, map)
    }
    return map
  }

  function listCustom(owner) {
    const map = customByOwner.get(owner)
    return map ? [...map.keys()] : []
  }

  function register(owner, specs) {
    const items = Array.isArray(specs) ? specs : [specs]
    const map = customMapFor(owner, true)
    for (const item of items) {
      if (map.size >= MAX_CUSTOM_SHORTCUTS) break
      const parsed = parseShortcutSpec(item)
      if (!parsed || DEFAULT_APP_SHORTCUTS.includes(parsed.accelerator)) continue
      map.set(parsed.accelerator, parsed)
    }
    if (map.size === 0) customByOwner.delete(owner)
    return listCustom(owner)
  }

  function unregister(owner, specs) {
    const map = customByOwner.get(owner)
    if (!map) return []
    const items = Array.isArray(specs) ? specs : [specs]
    for (const item of items) {
      const parsed = parseShortcutSpec(item)
      if (parsed) map.delete(parsed.accelerator)
    }
    if (map.size === 0) customByOwner.delete(owner)
    return listCustom(owner)
  }

  function setShortcuts(owner, specs) {
    customByOwner.delete(owner)
    return register(owner, specs)
  }

  function list(owner) {
    return {
      defaults: [...DEFAULT_APP_SHORTCUTS],
      custom: listCustom(owner),
    }
  }

  /** 清理某个宿主 dsh 标签页登记的全部动态快捷键及其名下残留的 guest 监听器。 */
  function clearOwner(owner) {
    customByOwner.delete(owner)
    const disposers = disposersByOwner.get(owner)
    if (!disposers) return
    disposersByOwner.delete(owner)
    for (const dispose of [...disposers]) dispose()
  }

  function assertAllowedOwner(event, browserGuestOwners) {
    const sender = event?.sender
    if (!sender || !browserGuestOwners.has(sender) || sender.isDestroyed?.()) {
      throw new Error('desktop keyboard: unknown owner')
    }
    if (!event.senderFrame || event.senderFrame !== sender.mainFrame || !isLoopbackUrl(event.senderFrame.url)) {
      throw new Error('desktop keyboard: loopback main frame required')
    }
    return sender
  }

  /** 安装动态快捷键注册 IPC；只放行已登记且位于回环顶层 frame 的 dsh 标签页。 */
  function installIpc({ ipcMain, browserGuestOwners }) {
    ipcMain.handle(browserIpc.shortcutsRegister, (event, specs) => {
      const owner = assertAllowedOwner(event, browserGuestOwners)
      return register(owner, specs)
    })
    ipcMain.handle(browserIpc.shortcutsUnregister, (event, specs) => {
      const owner = assertAllowedOwner(event, browserGuestOwners)
      return unregister(owner, specs)
    })
    ipcMain.handle(browserIpc.shortcutsSet, (event, specs) => {
      const owner = assertAllowedOwner(event, browserGuestOwners)
      return setShortcuts(owner, specs)
    })
    ipcMain.handle(browserIpc.shortcutsList, (event) => {
      const owner = assertAllowedOwner(event, browserGuestOwners)
      return list(owner)
    })
  }

  /**
   * 给一个刚挂载好的侧栏浏览器 guest `WebContents` 挂上 `before-input-event` 桥接，
   * 返回幂等清理函数（供 `DesktopBrowserGuests.bind` 的 `attachInput` 钩子保管）。
   */
  function attachGuest(owner, guest, lease, { dispatchHostAction = () => false, canForward = () => true } = {}) {
    if (!owner || !guest || owner.isDestroyed?.() || guest.isDestroyed?.()) return () => {}
    const onBeforeInput = (event, input) => {
      const customShortcuts = customByOwner.get(owner)?.values() || []
      const decision = classifyGuestInput(input, {
        platform,
        tabDragActive: isTabDragActive(),
        customShortcuts,
        lease,
      })
      if (decision.kind === 'ignore') return
      if (decision.kind === 'cancel-tab-drag') {
        event.preventDefault()
        stopTabDrag()
        return
      }
      if (owner.isDestroyed?.() || !canForward()) return
      if (decision.kind === 'host-action') {
        event.preventDefault()
        dispatchHostAction(decision.action)
        return
      }
      if (decision.kind === 'swallow-repeat') {
        event.preventDefault()
        return
      }
      if (decision.kind === 'forward-app') {
        event.preventDefault()
        // 把渲染焦点交回宿主 dsh 页面：guest 持有焦点时，即使宿主收到快捷键并弹出命令面板 / 新会话，
        // Chromium 的输入焦点仍可能停留在 OOPIF webview 里，用户紧接着打字会打进侧栏网页。
        if (typeof owner.focus === 'function' && !owner.isDestroyed?.()) owner.focus()
        if (!owner.isDestroyed?.()) owner.send(browserIpc.shortcut, decision.payload)
      }
    }
    guest.on('before-input-event', onBeforeInput)

    let disposed = false
    const dispose = () => {
      if (disposed) return
      disposed = true
      if (!guest.isDestroyed?.()) {
        if (typeof guest.removeListener === 'function') guest.removeListener('before-input-event', onBeforeInput)
        else if (typeof guest.off === 'function') guest.off('before-input-event', onBeforeInput)
      }
      const set = disposersByOwner.get(owner)
      if (set) {
        set.delete(dispose)
        if (set.size === 0) disposersByOwner.delete(owner)
      }
    }
    let set = disposersByOwner.get(owner)
    if (!set) {
      set = new Set()
      disposersByOwner.set(owner, set)
    }
    set.add(dispose)
    return dispose
  }

  return {
    register,
    unregister,
    setShortcuts,
    list,
    clearOwner,
    installIpc,
    attachGuest,
    /** 供单测核查内部映射已随销毁彻底清空。 */
    activeCounts: () => ({
      ownersWithCustom: customByOwner.size,
      ownersWithGuests: disposersByOwner.size,
      attachedGuests: [...disposersByOwner.values()].reduce((sum, set) => sum + set.size, 0),
    }),
  }
}

export function toggleMaximize(window) {
  if (window.isMaximized()) window.unmaximize()
  else window.maximize()
}

/**
 * 标签页 / 管理页的快捷键 → 标签操作。在主进程的 before-input-event 里判，不往远端页面注入脚本：
 * 远端页面不该能伪造这些操作，也不该因为我们的脚本吞掉它自己的按键。
 * ⌘R 只在标签页里接管（管理页的 ⌘R 由应用菜单的 Reload 处理）。
 */
export function shortcutAction(input, inTab) {
  if (!input || input.type !== 'keyDown' || input.isComposing === true || input.alt) return null
  if (!(input.meta || input.control)) return null
  const key = normalizeInputKey(input)
  if (key === 'tab') return input.shift ? 'previous' : 'next'
  if (key === 'w' && !input.shift) return 'close-active'
  if (key === 'r' && inTab) return 'reload'
  return null
}

/** 正在重启的实例：按实例标签身份挡住重复点击，跨宿主也生效，直到这次重启请求落定。 */
const pendingRestarts = new Set()

function isRestarting(id) {
  return pendingRestarts.has(id)
}

function setRestarting(id, value) {
  if (value) pendingRestarts.add(id)
  else pendingRestarts.delete(id)
}

/**
 * 标签顶栏右键 / 按钮菜单：实例标签可刷新页面、重启实例、拆到新窗口或移到已有窗口；
 * 取消或执行非移动操作时补发 cancelled 回执，解锁页面上的菜单忙碌态。
 */
export function showTabMenu({ id, request = null }, activeLabel = false, host, {
  Menu,
  getState,
  getTabs,
  tabHosts,
  getInstanceViews,
  trayAction,
}) {
  const targetHost = host ?? getTabs()
  const unavailable = () => {
    if (targetHost && request !== null) {
      targetHost.detachResult = { id, request, status: 'cancelled' }
      targetHost.render(false)
    }
  }
  if (!targetHost?.detacher?.available(id)) {
    unavailable()
    return
  }
  const state = getState()
  const en = state.lang === 'en'
  let chosen = false
  const move = (destination) => {
    chosen = true
    targetHost.detacher.detach({ id, request, source: 'menu', destination })
  }
  const tabs = getTabs()
  const destinations = tabHosts().filter((target) => target !== targetHost)
  const tab = targetHost.tabs?.find((item) => item?.target?.id === id)
  const record = tab ?? getInstanceViews?.()?.targets?.get(id)
  // 只给受管理的 DSH 实例标签增加实例操作；启动器、外部网页或应用市场等非实例标签不显示。
  const instance = Boolean(record) && record.target?.managed !== false
  const launches = Array.isArray(state.launches) ? state.launches : []
  const row = instance ? launches.find((item) => item && (item.target?.id === id || (!item.target && item.viewId === id))) : null
  const restarting = instance && isRestarting(id)
  const restartBody = row && !restarting ? launchActionRequest(row, 'restart') : null
  const canRestart = !restarting && Boolean(restartBody) && typeof trayAction === 'function'
  const canReload = instance && typeof targetHost.reloadTab === 'function'
  const template = []
  if (instance) {
    template.push({
      label: en ? 'Reload Instance Page' : '刷新实例页面',
      enabled: canReload,
      click: () => { if (canReload) targetHost.reloadTab(id) },
    })
    template.push({
      label: restarting ? (en ? 'Restarting Instance…' : '正在重启实例…') : (en ? 'Restart Instance' : '重启实例'),
      enabled: canRestart,
      click: () => {
        if (!canRestart || isRestarting(id)) return
        const body = launchActionRequest(row, 'restart')
        if (!body) return
        setRestarting(id, true)
        // 同步发起请求占住入口，再等它落定释放防重入标记；失败提示由 trayAction 自己处理。
        let pending
        try {
          pending = trayAction(body)
        } catch {
          setRestarting(id, false)
          return
        }
        void Promise.resolve(pending).catch(() => {}).finally(() => {
          setRestarting(id, false)
        })
      },
    })
  }
  // 不能跨窗迁移时（例如当前 Linux 运行时）仍保留实例操作，不展示点了也只会失败的移动项。
  const canMove = targetHost.detacher.migrationSupported?.() !== false
  if (canMove) {
    if (template.length) template.push({ type: 'separator' })
    template.push({
      label: activeLabel ? (en ? 'Move Active Tab to New Window' : '将当前标签移到新窗口') : (en ? 'Move to New Window' : '移到新窗口'),
      enabled: targetHost.detacher.canCreateWindow(id),
      click: () => move(),
    }, ...destinations.map((destination) => ({
      label: destination === tabs ? (en ? 'Move to Launcher Window' : '移到启动器窗口')
        : `${en ? 'Move to' : '移到'} ${destination.window.getTitle()}`,
      click: () => move(destination),
    })))
  }
  if (!template.length) {
    unavailable()
    return
  }
  Menu.buildFromTemplate(template).popup({
    window: targetHost.window,
    callback: () => {
      if (chosen || request === null) return
      targetHost.detachResult = { id, request, status: 'cancelled' }
      targetHost.render(false)
    },
  })
}

/** 顶栏「+」原生弹出菜单：直接悬浮在原生 WebContentsView 之上，不隐藏当前标签页也不跳回首页。 */
export function showAddTabMenu(action, host, { Menu, getState, getMainWindow }) {
  const targetHost = host
  if (!targetHost?.window || targetHost.window.isDestroyed()) return
  const en = getState().lang === 'en'
  const dispatchToManager = (choice) => {
    const win = getMainWindow?.() || targetHost.window
    if (!win || win.isDestroyed()) return
    win.webContents?.executeJavaScript(`window.onQuickLaunchMenuSelect?.(${JSON.stringify(choice)})`).catch(() => {})
  }
  const template = []
  const items = Array.isArray(action?.items) ? action.items : []
  if (items.length) {
    for (const item of items) {
      template.push({
        label: item.label,
        ...(item.sublabel ? { sublabel: item.sublabel } : {}),
        enabled: item.enabled !== false,
        click: () => dispatchToManager({ kind: 'launch', id: item.id }),
      })
    }
    template.push({ type: 'separator' })
  }
  template.push({
    label: action?.createLabel || (en ? 'Create new launch preset…' : '创建新的启动项…'),
    click: () => dispatchToManager({ kind: 'create' }),
  })
  const popupOpts = { window: targetHost.window }
  if (typeof action?.x === 'number' && Number.isFinite(action.x)) popupOpts.x = action.x
  if (typeof action?.y === 'number' && Number.isFinite(action.y)) popupOpts.y = action.y
  Menu.buildFromTemplate(template).popup(popupOpts)
}

/** 处理来自独立标签窗顶栏或管理页标签条的消息。 */
export function handleTabMessage(host, message, {
  getTabDrag,
  startTabDrag,
  stopTabDrag,
  showManager,
  showTabMenu: openTabMenu,
  showAddTabMenu: openAddTabMenu,
}) {
  switch (message) {
    case 'minimize': host.window.minimize(); return
    case 'maximize': toggleMaximize(host.window); return
    case 'close': host.window.close(); return
    case 'manager': showManager(); return
    case 'internal-tabs-ready':
      if (getTabDrag()?.host === host) stopTabDrag()
      host.detacher.lastRequest = -1
      host.detachResult = null
      host.render(true)
      return
  }
  const action = parseTabAction(message)
  const tabDrag = getTabDrag()
  if (action?.action === 'tab-drag') {
    if (action.active) startTabDrag(host, action.id, action.deferred === true, action.grab, action.point)
    else if (tabDrag?.host === host && tabDrag.id === action.id) {
      // 旧非实时顶栏只有 detach-tab 表示肯定松手；普通 end 也可能是 Escape。
      if (!tabDrag.deferred && !action.live) { stopTabDrag(); return }
      if (action.cancel !== true) tabDrag.update(action.point)
      stopTabDrag(action.cancel === true, action)
    }
  } else if (action?.action === 'tab-drag-move') {
    if (tabDrag?.host === host && tabDrag.id === action.id) tabDrag.update(action.point)
  } else if (action?.action === 'detach-tab') {
    if (action.source === 'drag' && tabDrag?.host === host && tabDrag.id === action.id) {
      tabDrag.update()
      stopTabDrag(false, action)
    } else { host.detacher.detach(action); stopTabDrag() }
  } else if (action?.action === 'tab-menu') openTabMenu(action, false, host)
  else if (action?.action === 'add-tab-menu') openAddTabMenu?.(action, host)
  else if (action) {
    if (tabDrag?.host === host && (action.action === 'overlay' && action.open
      || action.action === 'close-tab' && action.id === tabDrag.id)) stopTabDrag()
    host.action(action)
  }
}

/** 处理管理页发来的窗口操作、退出确认回答与内部标签页消息。 */
export function handleManagerMessage(message, {
  getMainWindow,
  getTabs,
  settleQuitConfirm,
  handleTabMessage: dispatchTabMessage,
}) {
  // 退出前确认框的回答（JSON）：和标签页操作共用这条通道，靠 action 区分
  if (message.startsWith('{')) {
    let value = null
    try { value = JSON.parse(message) } catch { /* 不是 JSON 就按原来的短命令走 */ }
    if (value?.action === 'quit-confirm') {
      settleQuitConfirm(value.ok === true)
      return
    }
  }
  const mainWindow = getMainWindow()
  switch (message) {
    // 三个平台的自绘窗口按钮共用原生窗口操作。
    case 'minimize': mainWindow?.minimize(); return
    case 'maximize': if (mainWindow) toggleMaximize(mainWindow); return
    // 走 close() 让窗口的 close 处理决定「隐藏到托盘还是退出」（Windows 的自绘关闭按钮也走这里）
    case 'close': mainWindow?.close(); return
    // 拖窗口走 CSS 的 -webkit-app-region（public/launcher.css 的 .electron-window header）：Chromium 没有
    // 「从页面里发起一次系统拖动」的接口，页面在 mousedown 时发的 drag 这里无事可做
    case 'drag': return
    default: return dispatchTabMessage(getTabs(), message)
  }
}

/** 处理本地空闲占位页（data: 页）发来的窄化消息：只认返回管理页与重新启动当前实例。 */
export function handleIdleMessage(record, message, {
  getState,
  showManager,
  trayAction,
}) {
  if (message === 'manager') {
    showManager()
    return
  }
  if (message !== 'launch') return
  const row = launchForView(record, getState().launches)
  const request = row && launchActionRequest(row, 'start')
  if (request) void trayAction(request)
  // 入口已被删除或改指其他实例时，不能误启动另一项。
  else showManager()
}

/** 按发送方 WebContents、mainFrame 与 URL 核验来源后分派 IPC 消息，其余一律丢弃。 */
export function registerIpcRouter({
  ipcMain,
  channel,
  isQuitting,
  getMainWindow,
  getTabs,
  getManagerUrl,
  getInstanceViews,
  tabHosts,
  handleManagerMessage: dispatchManagerMessage,
  handleTabMessage: dispatchTabMessage,
  handleIdleMessage: dispatchIdleMessage,
}) {
  const listener = (event, message) => {
    if (typeof message !== 'string' || message.length > MAX_IPC_MESSAGE_LENGTH) return
    // 移空源窗口和退出时仍可能收到已排队的呈现回执；销毁后的原生对象连 getter 也会抛错。
    if (isQuitting() || event.sender.isDestroyed() || !event.senderFrame) return
    const mainWindow = getMainWindow()
    const manager = mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents : null
    if (managerTabSender(event, manager, getManagerUrl())) return dispatchManagerMessage(message)
    const tabs = getTabs()
    const host = tabHosts().find((item) => item !== tabs && item.manager === event.sender
      && event.senderFrame === event.sender.mainFrame && event.senderFrame.url === item.chromeUrl)
    if (host) return dispatchTabMessage(host, message)
    const record = getInstanceViews()?.localSender(event)
    if (record) return dispatchIdleMessage(record, message)
  }
  ipcMain.on(channel, listener)
  return listener
}

/** 组装完整的窗口 IPC 控制器，供 shell/main.mjs 一次性接线。 */
export function createWindowIpc(deps) {
  const openTabMenu = (request, activeLabel = false, host = deps.getTabs()) => showTabMenu(request, activeLabel, host, deps)
  const openAddTabMenu = (action, host = deps.getTabs()) => showAddTabMenu(action, host, deps)
  const dispatchTab = (host, message) => handleTabMessage(host, message, { ...deps, showTabMenu: openTabMenu, showAddTabMenu: openAddTabMenu })
  const dispatchManager = (message) => handleManagerMessage(message, { ...deps, handleTabMessage: dispatchTab })
  const dispatchIdle = (record, message) => handleIdleMessage(record, message, deps)
  const register = () => registerIpcRouter({
    ...deps,
    handleManagerMessage: dispatchManager,
    handleTabMessage: dispatchTab,
    handleIdleMessage: dispatchIdle,
  })
  return {
    showTabMenu: openTabMenu,
    handleManagerMessage: dispatchManager,
    handleTabMessage: dispatchTab,
    handleIdleMessage: dispatchIdle,
    register,
  }
}
