/**
 * 右侧栏浏览器 guest 快捷键桥接单元测试（Issue #93）：
 * 1. 纯函数判定：宿主标签快捷键统一规则、dsh 默认/动态应用快捷键匹配、编辑快捷键与 IME 绝不劫持；
 * 2. 主进程控制器：动态注册 IPC 来源校验与上限、焦点交回宿主、guest/owner 销毁后监听器零泄漏；
 * 3. `shell/browser-guests.mjs` 租约生命周期：attachInput 清理幂等（只执行一次）、宿主跳转/销毁重置；
 * 4. `shell/preload-browser.cjs` 渲染桥：失焦 `<webview>`、订阅回调消费与标准 DOM `KeyboardEvent` 补发，
 *    且绝不篡改 `document.documentElement.dataset.platform`。
 */
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

import {
  DEFAULT_APP_SHORTCUTS,
  MAX_CUSTOM_SHORTCUTS,
  buildShortcutEventPayload,
  classifyGuestInput,
  createGuestShortcutController,
  formatShortcutSpec,
  isProtectedEditingInput,
  matchesShortcutSpec,
  normalizeInputKey,
  parseShortcutSpec,
  shortcutAction,
} from '../shell/window-ipc.mjs'

const read = (path) => readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url)), 'utf8')

const TEST_IPC = Object.freeze({
  acquire: 'dsh-x:browser-acquire',
  release: 'dsh-x:browser-release',
  openRequested: 'dsh-x:browser-open-requested',
  shortcut: 'dsh-x:browser-shortcut',
  shortcutsRegister: 'dsh-x:browser-shortcuts-register',
  shortcutsUnregister: 'dsh-x:browser-shortcuts-unregister',
  shortcutsSet: 'dsh-x:browser-shortcuts-set',
  shortcutsList: 'dsh-x:browser-shortcuts-list',
})

function keyDown(overrides = {}) {
  return {
    type: 'keyDown',
    key: '',
    code: '',
    control: false,
    meta: false,
    shift: false,
    alt: false,
    isAutoRepeat: false,
    isComposing: false,
    ...overrides,
  }
}

function makeFakeWebContents(url = 'http://127.0.0.1:9716/') {
  const wc = new EventEmitter()
  wc.destroyed = false
  wc.url = url
  wc.mainFrame = { url }
  wc.focusCount = 0
  wc.sent = []
  wc.closed = 0
  wc.isDestroyed = () => wc.destroyed
  wc.getURL = () => wc.url
  wc.focus = () => { wc.focusCount += 1 }
  wc.send = (channel, payload) => { wc.sent.push({ channel, payload }) }
  wc.setWindowOpenHandler = () => {}
  wc.close = () => {
    wc.closed += 1
    if (!wc.destroyed) {
      wc.destroyed = true
      wc.emit('destroyed')
    }
  }
  return wc
}

function loadBrowserGuestsInSandbox() {
  const raw = read('shell/browser-guests.mjs')
  const transformed = raw
    .replace(/import\s+\{\s*createHash,\s*randomUUID\s*\}\s+from\s+['"]node:crypto['"]/, '')
    .replace(/import\s+\{\s*app,\s*session\s*\}\s+from\s+['"]electron['"]/, '')
    .replace(/export\s+const\s+BROWSER_IPC/, 'const BROWSER_IPC')
    .replace(/export\s+class\s+DesktopBrowserGuests/, 'class DesktopBrowserGuests')
    + '\nglobalThis.BROWSER_IPC = BROWSER_IPC\nglobalThis.DesktopBrowserGuests = DesktopBrowserGuests\n'

  const sessions = new Map()
  const sandbox = {
    createHash,
    randomUUID,
    URL,
    console,
    app: { isPackaged: true },
    session: {
      fromPartition(name) {
        if (!sessions.has(name)) {
          sessions.set(name, {
            setCertificateVerifyProc() {},
            setPermissionRequestHandler() {},
            setPermissionCheckHandler() {},
            setDevicePermissionHandler() {},
            setDisplayMediaRequestHandler() {},
            on() {},
            webRequest: { onBeforeRequest() {} },
          })
        }
        return sessions.get(name)
      },
    },
  }
  vm.runInNewContext(transformed, sandbox, { filename: 'shell/browser-guests.mjs' })
  return { BROWSER_IPC: sandbox.BROWSER_IPC, DesktopBrowserGuests: sandbox.DesktopBrowserGuests }
}

function runPreloadWithDom({ protocol = 'http:', hostname = '127.0.0.1', activeTag = 'WEBVIEW' } = {}) {
  const exposed = {}
  const ipcListeners = new Map()
  const invoked = []
  const dispatched = []
  let blurCalls = 0

  class FakeKeyboardEvent {
    constructor(type, init = {}) {
      this.type = type
      Object.assign(this, init)
    }
  }

  const activeElement = activeTag
    ? { tagName: activeTag, blur() { blurCalls += 1 } }
    : null
  const body = {
    dispatchEvent(event) {
      dispatched.push(event)
      return true
    },
  }
  const doc = {
    activeElement,
    body,
    documentElement: { dataset: {}, classList: { add() {} } },
    addEventListener() {},
  }
  const win = { KeyboardEvent: FakeKeyboardEvent }
  const electron = {
    contextBridge: {
      exposeInMainWorld(name, value) { exposed[name] = value },
    },
    ipcRenderer: {
      on(channel, fn) { ipcListeners.set(channel, fn) },
      invoke: async (channel, ...args) => {
        invoked.push({ channel, args })
        return args[0] ?? []
      },
      send() {},
    },
    webUtils: { getPathForFile: () => '' },
  }
  const sandbox = {
    require: (id) => {
      if (id === 'electron') return electron
      throw new Error(`unexpected require: ${id}`)
    },
    location: { protocol, hostname },
    process: { platform: 'win32', argv: ['electron'] },
    document: doc,
    window: win,
    KeyboardEvent: FakeKeyboardEvent,
    console: { error() {} },
  }
  new vm.Script(read('shell/preload-browser.cjs'), { filename: 'shell/preload-browser.cjs' }).runInNewContext(sandbox)
  return {
    exposed,
    ipcListeners,
    invoked,
    dispatched,
    doc,
    blurCalls: () => blurCalls,
    emitIpc: (channel, payload) => ipcListeners.get(channel)?.({}, payload),
  }
}

/* ------------------------------------------------------------------ */
/* 架构边界与接线检查                                                  */
/* ------------------------------------------------------------------ */

test('IPC 常量、模块分层边界与外壳主进程接线保持一致，且不修改 dataset.platform', () => {
  const { BROWSER_IPC } = loadBrowserGuestsInSandbox()
  assert.deepEqual({ ...BROWSER_IPC }, TEST_IPC, 'browser-guests.mjs 的 BROWSER_IPC 频道完整')

  const preload = read('shell/preload-browser.cjs')
  for (const channel of Object.values(TEST_IPC)) {
    assert.ok(preload.includes(`'${channel}'`), `preload-browser.cjs 必须包含频道 ${channel}`)
  }
  const preloadCode = preload.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
  assert.doesNotMatch(preloadCode, /dataset\.platform/, '禁止盲目改写 documentElement.dataset.platform')

  const windowIpc = read('shell/window-ipc.mjs').replace(/\/\*[\s\S]*?\*\//g, '')
  assert.doesNotMatch(windowIpc, /from ['"]electron['"]/, 'window-ipc.mjs 不能顶层 import electron')
  assert.doesNotMatch(windowIpc, /from ['"]\.\.\//, 'window-ipc.mjs 不能反向 import src/')

  const main = read('shell/main.mjs')
  assert.match(main, /createGuestShortcutController/)
  assert.match(main, /guestShortcuts\.installIpc\(\{ ipcMain, browserGuestOwners \}\)/)
  assert.match(main, /browserGuests\.bind\(\s*contents,\s*\(guest, lease\) => guestShortcuts\.attachGuest/)
  assert.match(main, /onOwnerReset: \(owner\) => guestShortcuts\.clearOwner\(owner\)/)
})

/* ------------------------------------------------------------------ */
/* 宿主标签快捷键统一判定                                              */
/* ------------------------------------------------------------------ */

test('宿主标签与拖动取消快捷键在侧栏 guest 中与主进程保持统一', () => {
  for (const platform of ['win32', 'darwin', 'linux']) {
    const next = classifyGuestInput(keyDown({ control: true, key: 'Tab', code: 'Tab' }), { platform })
    assert.deepEqual(next, { kind: 'host-action', action: 'next', preventDefault: true })

    const prev = classifyGuestInput(keyDown({ meta: true, shift: true, key: 'Tab', code: 'Tab' }), { platform })
    assert.deepEqual(prev, { kind: 'host-action', action: 'previous', preventDefault: true })

    const close = classifyGuestInput(keyDown({ control: true, key: 'w', code: 'KeyW' }), { platform })
    assert.deepEqual(close, { kind: 'host-action', action: 'close-active', preventDefault: true })

    const reload = classifyGuestInput(keyDown({ meta: true, key: 'r', code: 'KeyR' }), { platform })
    assert.deepEqual(reload, { kind: 'host-action', action: 'reload', preventDefault: true })
  }

  // 拖动标签时的 Escape 取消拖动；未拖动时的 Escape 留给网页关弹窗
  assert.deepEqual(
    classifyGuestInput(keyDown({ key: 'Escape', code: 'Escape' }), { tabDragActive: true }),
    { kind: 'cancel-tab-drag', preventDefault: true },
  )
  assert.deepEqual(
    classifyGuestInput(keyDown({ key: 'Escape', code: 'Escape' }), { tabDragActive: false }),
    { kind: 'ignore', preventDefault: false },
  )

  // AltGr / Shift+W / IME 组字 / keyUp 不能误触宿主标签快捷键
  assert.equal(shortcutAction(keyDown({ control: true, alt: true, key: 'w', code: 'KeyW' }), true), null)
  assert.equal(shortcutAction(keyDown({ control: true, shift: true, key: 'W', code: 'KeyW' }), true), null)
  assert.equal(shortcutAction(keyDown({ control: true, key: 'w', isComposing: true }), true), null)
  assert.equal(shortcutAction(keyDown({ type: 'keyUp', control: true, key: 'w' }), true), null)
})

/* ------------------------------------------------------------------ */
/* dsh 默认应用快捷键与平台 / 输入法适配                               */
/* ------------------------------------------------------------------ */

test('默认 dsh 非编辑快捷键按平台正确转发，并兼容 CapsLock、中文标点与非拉丁布局', () => {
  const cases = [
    { key: 'k', code: 'KeyK', shift: false, expected: 'Mod+K', domKey: 'k', keyCode: 75 },
    { key: 'n', code: 'KeyN', shift: false, expected: 'Mod+N', domKey: 'n', keyCode: 78 },
    { key: 'N', code: 'KeyN', shift: true, expected: 'Mod+Shift+N', domKey: 'N', keyCode: 78 },
    { key: 'P', code: 'KeyP', shift: true, expected: 'Mod+Shift+P', domKey: 'P', keyCode: 80 },
    { key: 'b', code: 'KeyB', shift: false, expected: 'Mod+B', domKey: 'b', keyCode: 66 },
    { key: 'B', code: 'KeyB', shift: true, expected: 'Mod+Shift+B', domKey: 'B', keyCode: 66 },
    { key: '/', code: 'Slash', shift: false, expected: 'Mod+/', domKey: '/', keyCode: 191 },
    { key: ',', code: 'Comma', shift: false, expected: 'Mod+,', domKey: ',', keyCode: 188 },
  ]

  for (const item of cases) {
    // Windows / Linux 使用 Ctrl
    const win = classifyGuestInput(keyDown({ control: true, shift: item.shift, key: item.key, code: item.code }), {
      platform: 'win32',
      lease: 'lease-1',
    })
    assert.equal(win.kind, 'forward-app', `win32 ${item.expected}`)
    assert.equal(win.preventDefault, true)
    assert.equal(win.accelerator, item.expected)
    assert.deepEqual(win.payload, {
      key: item.domKey,
      code: item.code,
      keyCode: item.keyCode,
      ctrlKey: true,
      metaKey: false,
      shiftKey: item.shift,
      altKey: false,
      repeat: false,
      accelerator: item.expected,
      source: 'sidebar-browser',
      lease: 'lease-1',
    })

    // macOS 使用 Meta (⌘)
    const mac = classifyGuestInput(keyDown({ meta: true, shift: item.shift, key: item.key, code: item.code }), {
      platform: 'darwin',
      lease: 'lease-mac',
    })
    assert.equal(mac.kind, 'forward-app', `darwin ${item.expected}`)
    assert.equal(mac.payload.metaKey, true)
    assert.equal(mac.payload.ctrlKey, false)
    assert.equal(mac.payload.accelerator, item.expected)
  }

  // 跨平台隔离：Windows 的 Win+K 与 macOS 的 Ctrl+K（Emacs 行编辑）都不能被当成 Mod+K 劫持
  assert.equal(
    classifyGuestInput(keyDown({ meta: true, key: 'k', code: 'KeyK' }), { platform: 'win32' }).kind,
    'ignore',
  )
  assert.equal(
    classifyGuestInput(keyDown({ control: true, key: 'k', code: 'KeyK' }), { platform: 'darwin' }).kind,
    'ignore',
  )

  // CapsLock 开启时 Ctrl+K 的 input.key 为大写 'K' 但 shift=false：应仍命中 Mod+K 并规范为 'k'
  const caps = classifyGuestInput(keyDown({ control: true, shift: false, key: 'K', code: 'KeyK' }), { platform: 'win32' })
  assert.equal(caps.kind, 'forward-app')
  assert.equal(caps.accelerator, 'Mod+K')
  assert.equal(caps.payload.key, 'k')

  // 中文标点模式（非组字态）：Ctrl+， / Ctrl+、 回退物理 code 命中 Mod+, / Mod+/，并输出 ASCII 标点
  const zhComma = classifyGuestInput(keyDown({ control: true, key: '，', code: 'Comma' }), { platform: 'win32' })
  assert.equal(zhComma.kind, 'forward-app')
  assert.equal(zhComma.accelerator, 'Mod+,')
  assert.equal(zhComma.payload.key, ',')
  assert.equal(zhComma.payload.keyCode, 188)

  const zhSlash = classifyGuestInput(keyDown({ control: true, key: '、', code: 'Slash' }), { platform: 'win32' })
  assert.equal(zhSlash.kind, 'forward-app')
  assert.equal(zhSlash.accelerator, 'Mod+/')
  assert.equal(zhSlash.payload.key, '/')
  assert.equal(zhSlash.payload.keyCode, 191)

  // 非拉丁布局（如俄文布局 Ctrl+л 对应 KeyK）：仍命中 Mod+K
  const ru = classifyGuestInput(keyDown({ control: true, key: 'л', code: 'KeyK' }), { platform: 'linux' })
  assert.equal(ru.kind, 'forward-app')
  assert.equal(ru.accelerator, 'Mod+K')
  assert.equal(ru.payload.key, 'k')

  // 长按重复（isAutoRepeat=true）：只拦截 guest 默认行为，不重复往宿主连发
  const repeat = classifyGuestInput(keyDown({ control: true, key: 'k', code: 'KeyK', isAutoRepeat: true }), { platform: 'win32' })
  assert.deepEqual(repeat, { kind: 'swallow-repeat', accelerator: 'Mod+K', preventDefault: true })
})

/* ------------------------------------------------------------------ */
/* 绝不劫持常规文本编辑、普通输入与 IME 组字                           */
/* ------------------------------------------------------------------ */

test('绝不劫持文本编辑快捷键（C/V/X/A/Z/Y/F）、普通按键、AltGr 与 IME 组字', () => {
  const editingInputs = [
    // Windows / Linux 编辑快捷键
    keyDown({ control: true, key: 'c', code: 'KeyC' }),
    keyDown({ control: true, key: 'v', code: 'KeyV' }),
    keyDown({ control: true, shift: true, key: 'V', code: 'KeyV' }),
    keyDown({ control: true, key: 'x', code: 'KeyX' }),
    keyDown({ control: true, key: 'a', code: 'KeyA' }),
    keyDown({ control: true, key: 'z', code: 'KeyZ' }),
    keyDown({ control: true, shift: true, key: 'Z', code: 'KeyZ' }),
    keyDown({ control: true, key: 'y', code: 'KeyY' }),
    keyDown({ control: true, key: 'f', code: 'KeyF' }),
    // macOS 编辑快捷键
    keyDown({ meta: true, key: 'c', code: 'KeyC' }),
    keyDown({ meta: true, key: 'v', code: 'KeyV' }),
    keyDown({ meta: true, shift: true, key: 'V', code: 'KeyV' }),
    keyDown({ meta: true, key: 'x', code: 'KeyX' }),
    keyDown({ meta: true, key: 'a', code: 'KeyA' }),
    keyDown({ meta: true, key: 'z', code: 'KeyZ' }),
    keyDown({ meta: true, shift: true, key: 'Z', code: 'KeyZ' }),
    keyDown({ meta: true, key: 'y', code: 'KeyY' }),
    keyDown({ meta: true, key: 'f', code: 'KeyF' }),
    // 光标导航、删除与表单提交
    keyDown({ control: true, key: 'ArrowLeft', code: 'ArrowLeft' }),
    keyDown({ control: true, key: 'Backspace', code: 'Backspace' }),
    keyDown({ control: true, key: 'Enter', code: 'Enter' }),
    keyDown({ meta: true, key: 'Enter', code: 'Enter' }),
    // 普通打字、Shift 字母、方向键、裸修饰键
    keyDown({ key: 'k', code: 'KeyK' }),
    keyDown({ shift: true, key: 'P', code: 'KeyP' }),
    keyDown({ key: 'Enter', code: 'Enter' }),
    keyDown({ key: ' ', code: 'Space' }),
    keyDown({ key: 'Control', code: 'ControlLeft', control: true }),
    keyDown({ key: 'Meta', code: 'MetaLeft', meta: true }),
    // IME 组字期间的任何键（哪怕带 Ctrl+K）
    keyDown({ control: true, key: 'k', code: 'KeyK', isComposing: true }),
    keyDown({ control: true, key: 'Process', code: 'KeyK' }),
    keyDown({ control: true, key: 'Dead', code: 'KeyK' }),
    keyDown({ control: true, key: 'Unidentified', code: 'KeyK' }),
    // 欧洲键盘 AltGr（Ctrl+Alt）不能误触 Mod+K
    keyDown({ control: true, alt: true, key: 'k', code: 'KeyK' }),
    // keyUp 永不拦截（避免修饰键卡死）
    keyDown({ type: 'keyUp', control: true, key: 'k', code: 'KeyK' }),
  ]

  for (const platform of ['win32', 'darwin', 'linux']) {
    for (const input of editingInputs) {
      const decision = classifyGuestInput(input, { platform, customShortcuts: ['Mod+Shift+L'] })
      assert.deepEqual(
        decision,
        { kind: 'ignore', preventDefault: false },
        `${platform} 不应拦截 ${JSON.stringify(input)}`,
      )
    }
  }

  assert.equal(isProtectedEditingInput(keyDown({ control: true, key: 'c', code: 'KeyC' }), 'win32'), true)
  assert.equal(isProtectedEditingInput(keyDown({ control: true, key: 'k', code: 'KeyK' }), 'win32'), false)
  assert.equal(normalizeInputKey(keyDown({ key: 'Process', code: 'KeyK' })), '')
})

/* ------------------------------------------------------------------ */
/* 动态快捷键解析、校验与匹配                                          */
/* ------------------------------------------------------------------ */

test('parseShortcutSpec 规范化合法快捷键并拒绝裸键、编辑键与宿主保留键', () => {
  assert.equal(parseShortcutSpec('cmdorctrl+shift+l')?.accelerator, 'Mod+Shift+L')
  assert.equal(parseShortcutSpec('CommandOrControl+Slash')?.accelerator, 'Mod+/')
  assert.equal(parseShortcutSpec('Mod+Comma')?.accelerator, 'Mod+,')
  assert.equal(parseShortcutSpec({ key: 'j', mod: true, shift: true })?.accelerator, 'Mod+Shift+J')
  assert.equal(parseShortcutSpec({ accelerator: 'Alt+Shift+S' })?.accelerator, 'Alt+Shift+S')
  assert.equal(formatShortcutSpec(parseShortcutSpec('Ctrl+Alt+L')), 'Ctrl+Alt+L')

  const parsedCustom = parseShortcutSpec('Mod+Shift+L')
  assert.equal(matchesShortcutSpec(keyDown({ control: true, shift: true, key: 'L', code: 'KeyL' }), parsedCustom, 'win32'), true)
  assert.equal(matchesShortcutSpec(keyDown({ meta: true, shift: true, key: 'L', code: 'KeyL' }), parsedCustom, 'darwin'), true)
  assert.equal(matchesShortcutSpec(keyDown({ control: true, shift: false, key: 'l', code: 'KeyL' }), parsedCustom, 'win32'), false)

  // 非法、裸键、冲突、受保护编辑键与宿主保留键一律拒收
  const rejected = [
    '',
    '   ',
    'k',
    'Escape',
    'Shift+K',
    'Control',
    'Mod+Ctrl+K',
    'Mod+Meta+K',
    'Mod+Unknown+K',
    'Mod+' + 'x'.repeat(80),
    // 常规编辑快捷键
    'Mod+C', 'Ctrl+C', 'Meta+C',
    'Mod+V', 'Mod+Shift+V',
    'Mod+X', 'Mod+A', 'Mod+Z', 'Mod+Shift+Z', 'Mod+Y', 'Mod+F',
    'Mod+Backspace', 'Mod+Delete', 'Mod+ArrowLeft', 'Mod+Enter', 'Mod+Space',
    // 宿主标签保留快捷键
    'Mod+Tab', 'Ctrl+Shift+Tab', 'Mod+W', 'Ctrl+W', 'Mod+R', 'Meta+R',
    null,
    123,
    [],
    { key: 'c', mod: true },
  ]
  for (const spec of rejected) {
    assert.equal(parseShortcutSpec(spec), null, `应拒收 ${JSON.stringify(spec)}`)
  }
})

/* ------------------------------------------------------------------ */
/* 主进程控制器：IPC 安全校验、动态登记、多标签隔离与零泄漏清理        */
/* ------------------------------------------------------------------ */

test('createGuestShortcutController：IPC 来源校验、动态转发、焦点交回与销毁彻底清理', () => {
  const ipcHandlers = new Map()
  const hostActions = []
  let dragging = false
  let dragStopped = 0
  let canForward = true

  const controller = createGuestShortcutController({
    browserIpc: TEST_IPC,
    platform: 'win32',
    isTabDragActive: () => dragging,
    stopTabDrag: () => { dragStopped += 1; dragging = false },
  })

  const ownerA = makeFakeWebContents('http://127.0.0.1:9716/')
  const ownerB = makeFakeWebContents('http://localhost:9717/')
  const externalOwner = makeFakeWebContents('https://example.com/')
  const dataOwner = makeFakeWebContents('data:text/html,stopped')
  const unknownOwner = makeFakeWebContents('http://127.0.0.1:9718/')
  const browserGuestOwners = new Set([ownerA, ownerB, externalOwner, dataOwner])

  controller.installIpc({
    ipcMain: { handle: (ch, fn) => ipcHandlers.set(ch, fn) },
    browserGuestOwners,
  })

  // 1. 来源校验：未知 owner、子 iframe、外部网页、data: 占位页全部拒绝
  assert.throws(() => ipcHandlers.get(TEST_IPC.shortcutsRegister)({ sender: unknownOwner, senderFrame: unknownOwner.mainFrame }, ['Mod+J']), /unknown owner/)
  assert.throws(() => ipcHandlers.get(TEST_IPC.shortcutsRegister)({ sender: ownerA, senderFrame: { url: 'http://127.0.0.1:9716/sub' } }, ['Mod+J']), /main frame/)
  assert.throws(() => ipcHandlers.get(TEST_IPC.shortcutsRegister)({ sender: externalOwner, senderFrame: externalOwner.mainFrame }, ['Mod+J']), /loopback/)
  assert.throws(() => ipcHandlers.get(TEST_IPC.shortcutsRegister)({ sender: dataOwner, senderFrame: dataOwner.mainFrame }, ['Mod+J']), /loopback/)

  // 2. 合法 owner 注册自定义快捷键：自动过滤受保护键和默认键，受 MAX_CUSTOM_SHORTCUTS 上限保护
  const registered = ipcHandlers.get(TEST_IPC.shortcutsRegister)(
    { sender: ownerA, senderFrame: ownerA.mainFrame },
    ['Mod+J', 'Mod+C', 'Mod+K', 'Mod+Shift+L'],
  )
  assert.deepEqual(registered, ['Mod+J', 'Mod+Shift+L'])
  assert.deepEqual(ipcHandlers.get(TEST_IPC.shortcutsList)({ sender: ownerA, senderFrame: ownerA.mainFrame }), {
    defaults: [...DEFAULT_APP_SHORTCUTS],
    custom: ['Mod+J', 'Mod+Shift+L'],
  })
  // ownerB 隔离，不受 ownerA 影响
  assert.deepEqual(ipcHandlers.get(TEST_IPC.shortcutsList)({ sender: ownerB, senderFrame: ownerB.mainFrame }).custom, [])

  // 上限保护（最多 64 条）
  const many = []
  for (let i = 0; i < 26; i += 1) {
    const ch = String.fromCharCode(65 + i)
    many.push(`Alt+Shift+${ch}`, `Ctrl+Alt+${ch}`, `Meta+Alt+${ch}`)
  }
  const capped = controller.setShortcuts(ownerB, many)
  assert.equal(capped.length, MAX_CUSTOM_SHORTCUTS)
  controller.clearOwner(ownerB)

  // 3. 挂载 guest 并测试完整按键分派流程
  const guest1 = makeFakeWebContents('https://docs.example.com/')
  const guest2 = makeFakeWebContents('https://github.com/')
  const dispose1 = controller.attachGuest(ownerA, guest1, 'lease-1', {
    dispatchHostAction: (action) => { hostActions.push(action); return true },
    canForward: () => canForward,
  })
  const dispose2 = controller.attachGuest(ownerA, guest2, 'lease-2', {
    dispatchHostAction: (action) => { hostActions.push(action); return true },
    canForward: () => canForward,
  })
  assert.equal(guest1.listenerCount('before-input-event'), 1)
  assert.equal(controller.activeCounts().attachedGuests, 2)

  const sendKey = (guest, input) => {
    let prevented = false
    guest.emit('before-input-event', { preventDefault() { prevented = true } }, input)
    return prevented
  }

  // 宿主标签快捷键 -> 阻止 guest 默认并执行宿主标签动作
  assert.equal(sendKey(guest1, keyDown({ control: true, key: 'Tab', code: 'Tab' })), true)
  assert.equal(sendKey(guest1, keyDown({ control: true, shift: true, key: 'Tab', code: 'Tab' })), true)
  assert.equal(sendKey(guest1, keyDown({ control: true, key: 'r', code: 'KeyR' })), true)
  assert.equal(sendKey(guest1, keyDown({ control: true, key: 'w', code: 'KeyW' })), true)
  assert.deepEqual(hostActions, ['next', 'previous', 'reload', 'close-active'])
  assert.equal(ownerA.sent.length, 0)

  // 默认 dsh 快捷键与动态登记快捷键 -> 阻止 guest 默认、聚焦 owner 并通过 IPC 转发
  assert.equal(sendKey(guest1, keyDown({ control: true, key: 'k', code: 'KeyK' })), true)
  assert.equal(sendKey(guest2, keyDown({ control: true, key: 'j', code: 'KeyJ' })), true)
  assert.equal(ownerA.focusCount, 2)
  assert.equal(ownerA.sent.length, 2)
  assert.equal(ownerA.sent[0].channel, TEST_IPC.shortcut)
  assert.equal(ownerA.sent[0].payload.accelerator, 'Mod+K')
  assert.equal(ownerA.sent[0].payload.lease, 'lease-1')
  assert.equal(ownerA.sent[1].payload.accelerator, 'Mod+J')
  assert.equal(ownerA.sent[1].payload.lease, 'lease-2')

  // 长按重复：只阻止 guest 默认，不再重复发 IPC 或抢焦点
  assert.equal(sendKey(guest1, keyDown({ control: true, key: 'k', code: 'KeyK', isAutoRepeat: true })), true)
  assert.equal(ownerA.sent.length, 2)
  assert.equal(ownerA.focusCount, 2)

  // 文本编辑快捷键：绝不 preventDefault、绝不抢焦点、绝不发 IPC
  assert.equal(sendKey(guest1, keyDown({ control: true, key: 'c', code: 'KeyC' })), false)
  assert.equal(sendKey(guest1, keyDown({ control: true, key: 'v', code: 'KeyV' })), false)
  assert.equal(sendKey(guest1, keyDown({ control: true, key: 'f', code: 'KeyF' })), false)
  assert.equal(ownerA.sent.length, 2)
  assert.equal(ownerA.focusCount, 2)

  // 标签拖动时按 Escape 取消拖动
  dragging = true
  assert.equal(sendKey(guest1, keyDown({ key: 'Escape', code: 'Escape' })), true)
  assert.equal(dragStopped, 1)

  // 弹窗 overlay 或 pendingClose（canForward=false）时不再转发或抢焦点
  canForward = false
  assert.equal(sendKey(guest1, keyDown({ control: true, key: 'k', code: 'KeyK' })), false)
  assert.equal(ownerA.sent.length, 2)
  canForward = true

  // 取消注册 Mod+J 后不再转发
  ipcHandlers.get(TEST_IPC.shortcutsUnregister)({ sender: ownerA, senderFrame: ownerA.mainFrame }, ['Mod+J'])
  assert.equal(sendKey(guest2, keyDown({ control: true, key: 'j', code: 'KeyJ' })), false)
  assert.equal(ownerA.sent.length, 2)

  // 4. 清理验证：单独释放 guest1（幂等）+ clearOwner 彻底清空 guest2 与自定义登记
  dispose1()
  dispose1()
  assert.equal(guest1.listenerCount('before-input-event'), 0)
  assert.equal(controller.activeCounts().attachedGuests, 1)

  // 模拟 guest2 已销毁再清理：不抛错
  guest2.destroyed = true
  controller.clearOwner(ownerA)
  dispose2()
  assert.deepEqual(controller.activeCounts(), {
    ownersWithCustom: 0,
    ownersWithGuests: 0,
    attachedGuests: 0,
  })
})

/* ------------------------------------------------------------------ */
/* DesktopBrowserGuests 租约与 attachInput 清理生命周期                */
/* ------------------------------------------------------------------ */

test('DesktopBrowserGuests.bind：attachInput 清理严格执行一次，宿主跳转/销毁自动重置', async () => {
  const { DesktopBrowserGuests } = loadBrowserGuestsInSandbox()
  const guests = new DesktopBrowserGuests(() => ['http://127.0.0.1:9716'])
  const owner = makeFakeWebContents('http://127.0.0.1:9716/')
  const attached = []
  const disposals = []
  let resets = 0

  guests.bind(
    owner,
    (guest, id) => {
      attached.push({ guest, id })
      return () => { disposals.push(id) }
    },
    { onOwnerReset: () => { resets += 1 } },
  )

  const mountGuest = () => {
    const { lease, partition } = guests.acquire(owner, 'workspace-1')
    const preferences = { preload: '/evil.js', nodeIntegration: true, disablePopups: false }
    const params = { src: `about:blank#${lease}`, partition }
    let prevented = false
    owner.emit('will-attach-webview', { preventDefault() { prevented = true } }, preferences, params)
    assert.equal(prevented, false)
    assert.equal(preferences.preload, undefined, 'guest 不得拿到预加载')
    const guest = makeFakeWebContents(`about:blank#${lease}`)
    owner.emit('did-attach-webview', {}, guest)
    guest.emit('dom-ready')
    return { lease, guest }
  }

  // 1. 主动 release：清理只调用一次（随后 guest.close() 触发 destroyed 不会二次调用）
  const first = mountGuest()
  assert.equal(attached.length, 1)
  await guests.release(owner, first.lease)
  assert.deepEqual(disposals, [first.lease])
  assert.equal(guests.leases.size, 0)

  // 2. guest 直接销毁（如渲染崩溃/移出 DOM）：同样调用清理一次并删租约
  const second = mountGuest()
  second.guest.close()
  assert.deepEqual(disposals, [first.lease, second.lease])
  assert.equal(guests.leases.size, 0)

  // 3. 宿主整页导航（mainFrame && !inPlace）：释放全部租约并触发 onOwnerReset
  const third = mountGuest()
  owner.emit('did-start-navigation', {}, 'http://127.0.0.1:9716/other', false, true)
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(disposals, [first.lease, second.lease, third.lease])
  assert.equal(resets, 1)
  assert.equal(guests.leases.size, 0)

  // 页内哈希跳转（inPlace=true）不触发清理
  const fourth = mountGuest()
  owner.emit('did-start-navigation', {}, 'http://127.0.0.1:9716/other#hash', true, true)
  assert.equal(resets, 1)
  assert.equal(guests.leases.size, 1)

  // 宿主销毁：彻底释放残留租约并触发 onOwnerReset
  owner.close()
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(disposals, [first.lease, second.lease, third.lease, fourth.lease])
  assert.equal(resets, 2)
  assert.equal(guests.leases.size, 0)
})

/* ------------------------------------------------------------------ */
/* preload-browser.cjs 渲染进程桥：失焦 webview、订阅消费与 DOM 派发   */
/* ------------------------------------------------------------------ */

test('preload-browser.cjs：暴露 dshDesktop.keyboard，失焦 webview 并按需补发标准 KeyboardEvent', async () => {
  const harness = runPreloadWithDom({ activeTag: 'WEBVIEW' })
  const { dshDesktop } = harness.exposed

  assert.equal(dshDesktop.protocolVersion, 1)
  assert.ok(dshDesktop.browser)
  assert.ok(dshDesktop.keyboard)
  assert.equal(harness.doc.documentElement.dataset.platform, undefined, '绝不改写 dataset.platform')

  const payload = buildShortcutEventPayload(keyDown({ control: true, key: 'k', code: 'KeyK' }), {
    accelerator: 'Mod+K',
    lease: 'lease-93',
  })

  // 1. 无订阅者时：先让 <webview> 失焦，再向 body 补发可冒泡的 keydown KeyboardEvent
  harness.emitIpc(TEST_IPC.shortcut, payload)
  assert.equal(harness.blurCalls(), 1)
  assert.equal(harness.dispatched.length, 1)
  assert.equal(harness.dispatched[0].type, 'keydown')
  assert.equal(harness.dispatched[0].key, 'k')
  assert.equal(harness.dispatched[0].code, 'KeyK')
  assert.equal(harness.dispatched[0].keyCode, 75)
  assert.equal(harness.dispatched[0].which, 75)
  assert.equal(harness.dispatched[0].ctrlKey, true)
  assert.equal(harness.dispatched[0].metaKey, false)
  assert.equal(harness.dispatched[0].bubbles, true)
  assert.equal(harness.dispatched[0].cancelable, true)
  assert.equal(harness.dispatched[0].composed, true)

  // 2. 订阅者观察但未返回 true（以及坏监听者抛错）：仍照常补发 DOM 事件
  const observed = []
  const unsubBad = dshDesktop.keyboard.onShortcut(() => { throw new Error('boom') })
  const unsubObs = dshDesktop.keyboard.onShortcut((ev) => { observed.push(ev.accelerator) })
  harness.emitIpc(TEST_IPC.shortcut, payload)
  assert.deepEqual(observed, ['Mod+K'])
  assert.equal(harness.dispatched.length, 2)
  unsubBad()

  // 3. 订阅者返回 true 消费事件：跳过 DOM 补发，避免双触发
  const unsubConsume = dshDesktop.keyboard.onShortcut((ev) => ev.accelerator === 'Mod+K')
  harness.emitIpc(TEST_IPC.shortcut, payload)
  assert.equal(harness.dispatched.length, 2, '已由 onShortcut 消费时不应重复补发 DOM 事件')
  unsubConsume()
  unsubObs()

  // 取消订阅后不再回调，且恢复默认 DOM 补发
  harness.emitIpc(TEST_IPC.shortcut, payload)
  assert.deepEqual(observed, ['Mod+K', 'Mod+K'])
  assert.equal(harness.dispatched.length, 3)

  // 4. 非法负载静默忽略
  harness.emitIpc(TEST_IPC.shortcut, null)
  harness.emitIpc(TEST_IPC.shortcut, { key: '', code: 'KeyK', accelerator: 'Mod+K' })
  assert.equal(harness.dispatched.length, 3)

  // 5. 动态注册 / 取消 / 替换 / 查询走对应 IPC 频道
  await dshDesktop.keyboard.register('Mod+J')
  await dshDesktop.keyboard.unregister(['Mod+J'])
  await dshDesktop.keyboard.setShortcuts(['Mod+Shift+L'])
  await dshDesktop.keyboard.list()
  assert.deepEqual(JSON.parse(JSON.stringify(harness.invoked)), [
    { channel: TEST_IPC.shortcutsRegister, args: [['Mod+J']] },
    { channel: TEST_IPC.shortcutsUnregister, args: [['Mod+J']] },
    { channel: TEST_IPC.shortcutsSet, args: [['Mod+Shift+L']] },
    { channel: TEST_IPC.shortcutsList, args: [] },
  ])

  // 6. activeElement 不是 <webview>（如普通输入框）时不误调用 blur
  const nonWebview = runPreloadWithDom({ activeTag: 'INPUT' })
  nonWebview.emitIpc(TEST_IPC.shortcut, payload)
  assert.equal(nonWebview.blurCalls(), 0)
  assert.equal(nonWebview.dispatched.length, 1)
})
