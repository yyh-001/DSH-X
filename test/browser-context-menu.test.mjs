/**
 * 内置浏览器 guest 右键菜单单元测试（Issue #161）：
 * 1. 纯模板构造：编辑/选中文本、链接协议白名单、图片、导航禁用态、检查元素、中英文文案；
 * 2. 主进程弹出与点击安全护栏：已处理、已销毁、无宿主窗口不弹；禁用项与销毁后点击不执行；
 * 3. browser-guests 绑定：同一 guest 只绑一次 context-menu、释放/销毁后不再回调、新标签 IPC 校验。
 * 4. main.mjs 接线与语言来源结构检查（Electron 模块离线不能直接 import）。
 */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

import {
  buildBrowserContextMenuTemplate,
  navigateHistory,
  readNavigationState,
  safeBrowserUrl,
  safeExternalUrl,
  showBrowserContextMenu,
} from '../shell/browser-menu.mjs'

const read = (path) => readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url)), 'utf8')

function createMenuHarness(params = {}, options = {}) {
  const calls = []
  const owner = { isDestroyed: () => false }
  const navigationHistory = options.navigationHistory === undefined
    ? {
        canGoBack: () => options.canGoBack ?? false,
        canGoForward: () => options.canGoForward ?? false,
        goBack: () => calls.push('goBack'),
        goForward: () => calls.push('goForward'),
      }
    : options.navigationHistory
  const contents = {
    isDestroyed: () => false,
    getOwnerBrowserWindow: () => owner,
    cut: () => calls.push('cut'),
    copy: () => calls.push('copy'),
    paste: () => calls.push('paste'),
    selectAll: () => calls.push('selectAll'),
    copyImageAt: (x, y) => calls.push(['copyImageAt', x, y]),
    inspectElement: (x, y) => calls.push(['inspectElement', x, y]),
    reload: () => calls.push('reload'),
    navigationHistory,
    ...(options.contents || {}),
  }
  const clipboard = { writeText: (text) => calls.push(['writeText', text]) }
  const state = {
    lang: options.lang ?? 'zh',
    contents,
    clipboard,
    openExternal: (url) => calls.push(['openExternal', url]),
    openInNewTab: (url) => calls.push(['openInNewTab', url]),
    devTools: options.devTools ?? true,
    ...(options.state || {}),
  }
  const items = buildBrowserContextMenuTemplate(params, state)
  const find = (label) => items.find((item) => item.label === label)
  const labels = () => items.filter((item) => item.type !== 'separator').map((item) => item.label)
  return { items, find, labels, calls, contents, owner, clipboard, state }
}

test('可编辑项：按 editFlags 显示与启用剪切/复制/粘贴/全选，密码框不暴露复制剪切', () => {
  const { find, calls, labels } = createMenuHarness({
    isEditable: true,
    editFlags: { canCut: true, canCopy: true, canPaste: false, canSelectAll: true },
  })
  assert.deepEqual(labels().slice(0, 4), ['剪切', '复制', '粘贴', '全选'])
  assert.equal(find('剪切').enabled, true)
  assert.equal(find('复制').enabled, true)
  assert.equal(find('粘贴').enabled, false)
  assert.equal(find('全选').enabled, true)
  find('剪切').click()
  find('复制').click()
  find('粘贴').click()
  find('全选').click()
  assert.deepEqual(calls, ['cut', 'copy', 'selectAll'])

  const password = createMenuHarness({
    isEditable: true,
    formControlType: 'input-password',
    editFlags: { canCut: true, canCopy: true, canPaste: true, canSelectAll: true },
  })
  assert.equal(password.find('剪切').enabled, false)
  assert.equal(password.find('复制').enabled, false)
  assert.equal(password.find('粘贴').enabled, true)
})

test('非可编辑但有选中文字时只显示复制，选中文本按 editFlags 启用', () => {
  const { find, calls, labels } = createMenuHarness({
    selectionText: 'hello',
    editFlags: { canCopy: true },
  })
  assert.deepEqual(labels().slice(0, 1), ['复制'])
  assert.equal(find('剪切'), undefined)
  assert.equal(find('粘贴'), undefined)
  find('复制').click()
  assert.deepEqual(calls, ['copy'])

  const disabled = createMenuHarness({ selectionText: 'hello', editFlags: { canCopy: false } })
  disabled.find('复制').click()
  assert.deepEqual(disabled.calls, [])
})

test('链接项：白名单外协议不生成菜单，安全链接可新标签/系统浏览器/复制链接', () => {
  for (const linkURL of ['javascript:alert(1)', 'file:///private/secret', 'data:text/html,hi', 'vbscript:msgbox(1)']) {
    const harness = createMenuHarness({ linkURL })
    for (const label of ['在新标签页打开', '在系统浏览器打开', '复制链接地址']) {
      assert.equal(harness.find(label), undefined, `${linkURL} 不应显示 ${label}`)
    }
  }
  assert.equal(safeExternalUrl('javascript:alert(1)'), '')
  assert.equal(safeExternalUrl('file:///tmp/a'), '')
  assert.equal(safeExternalUrl('data:text/plain,hello'), '')
  assert.equal(safeBrowserUrl('https://user:pass@example.org/'), '')

  const safe = createMenuHarness({ linkURL: 'https://example.org/page' })
  safe.find('在新标签页打开').click()
  safe.find('在系统浏览器打开').click()
  safe.find('复制链接地址').click()
  assert.deepEqual(safe.calls, [
    ['openInNewTab', 'https://example.org/page'],
    ['openExternal', 'https://example.org/page'],
    ['writeText', 'https://example.org/page'],
  ])

  // mailto 只允许交给系统打开/复制，新标签页只放行 http(s)
  const mail = createMenuHarness({ linkURL: 'mailto:help@example.org' })
  assert.equal(mail.find('在新标签页打开'), undefined)
  mail.find('在系统浏览器打开').click()
  mail.find('复制链接地址').click()
  assert.deepEqual(mail.calls, [
    ['openExternal', 'mailto:help@example.org'],
    ['writeText', 'mailto:help@example.org'],
  ])

  // 宿主没有新标签 handler 时不显示该项
  const noHost = createMenuHarness({ linkURL: 'https://example.org/page' }, { state: { openInNewTab: undefined } })
  assert.equal(noHost.find('在新标签页打开'), undefined)
  assert.ok(noHost.find('在系统浏览器打开'))
})

test('图片项：复制图片走 copyImageAt，地址只复制 http(s)，内嵌/危险地址不暴露复制地址', () => {
  const image = createMenuHarness({ mediaType: 'image', srcURL: 'https://example.org/pic.png', x: 8, y: 12 })
  image.find('复制图片').click()
  image.find('复制图片地址').click()
  assert.deepEqual(image.calls, [
    ['copyImageAt', 8, 12],
    ['writeText', 'https://example.org/pic.png'],
  ])

  for (const srcURL of ['data:image/png;base64,AAAA', 'javascript:alert(1)', 'file:///secret.png']) {
    const harness = createMenuHarness({ mediaType: 'image', srcURL, x: 1, y: 2 })
    assert.ok(harness.find('复制图片'), `${srcURL} 仍可复制图片本身`)
    assert.equal(harness.find('复制图片地址'), undefined, `${srcURL} 不应可复制图片地址`)
  }

  const noSrc = createMenuHarness({ mediaType: 'image', x: 1, y: 2 })
  assert.equal(noSrc.find('复制图片'), undefined)
  assert.equal(noSrc.find('复制图片地址'), undefined)
})

test('导航项：优先使用 Electron 44 navigationHistory，旧版 canGoBack/canGoForward 仍兼容', () => {
  const modern = createMenuHarness({}, { canGoBack: true, canGoForward: false })
  assert.equal(modern.find('后退').enabled, true)
  assert.equal(modern.find('前进').enabled, false)
  assert.equal(modern.find('刷新').enabled, true)
  modern.find('后退').click()
  modern.find('前进').click()
  modern.find('刷新').click()
  assert.deepEqual(modern.calls, ['goBack', 'reload'])

  const legacyCalls = []
  const legacyContents = {
    canGoBack: () => true,
    canGoForward: () => true,
    goBack: () => legacyCalls.push('goBack'),
    goForward: () => legacyCalls.push('goForward'),
    reload: () => legacyCalls.push('reload'),
  }
  const legacy = createMenuHarness({}, { contents: legacyContents, navigationHistory: null })
  assert.deepEqual(readNavigationState(legacyContents), { canGoBack: true, canGoForward: true })
  assert.equal(legacy.find('后退').enabled, true)
  assert.equal(legacy.find('前进').enabled, true)
  legacy.find('后退').click()
  legacy.find('前进').click()
  assert.deepEqual(legacyCalls, ['goBack', 'goForward'])
  assert.equal(navigateHistory({}, 'back'), false)

  const disabled = createMenuHarness({}, { navigationHistory: null, contents: { reload: () => {} } })
  assert.equal(disabled.find('后退').enabled, false)
  assert.equal(disabled.find('前进').enabled, false)
  assert.equal(disabled.find('刷新').enabled, true)
})

test('检查元素按 devTools 开关显隐，点击传准确坐标', () => {
  const enabled = createMenuHarness({ x: 21, y: 34 })
  enabled.find('检查元素').click()
  assert.deepEqual(enabled.calls, [['inspectElement', 21, 34]])

  const hidden = createMenuHarness({ x: 21, y: 34 }, { devTools: false })
  assert.equal(hidden.find('检查元素'), undefined)
})

test('中英文文案跟随外壳语言状态', () => {
  const params = {
    isEditable: true,
    editFlags: { canCut: true, canCopy: true, canPaste: true, canSelectAll: true },
    linkURL: 'https://example.org/page',
    mediaType: 'image',
    srcURL: 'https://example.org/pic.png',
    x: 1,
    y: 2,
  }
  const en = createMenuHarness(params, { lang: 'en', canGoBack: true, canGoForward: true })
  for (const label of [
    'Cut', 'Copy', 'Paste', 'Select All',
    'Open in New Tab', 'Open in System Browser', 'Copy Link Address',
    'Copy Image', 'Copy Image Address',
    'Back', 'Forward', 'Reload', 'Inspect Element',
  ]) {
    assert.ok(en.find(label), `英文菜单缺少 ${label}`)
  }
  const zh = createMenuHarness(params, { lang: 'zh', canGoBack: true, canGoForward: true })
  for (const label of [
    '剪切', '复制', '粘贴', '全选',
    '在新标签页打开', '在系统浏览器打开', '复制链接地址',
    '复制图片', '复制图片地址',
    '后退', '前进', '刷新', '检查元素',
  ]) {
    assert.ok(zh.find(label), `中文菜单缺少 ${label}`)
  }
})

test('弹出护栏：已处理/已销毁/无宿主窗口不弹，正常弹窗传宿主窗口并阻止默认菜单', () => {
  const owner = { isDestroyed: () => false }
  const contents = {
    isDestroyed: () => false,
    getOwnerBrowserWindow: () => owner,
    reload() {},
  }
  const popups = []
  const Menu = {
    buildFromTemplate(template) {
      return { popup(options) { popups.push({ template, options }) } }
    },
  }
  const event = (prevented = false) => ({
    defaultPrevented: prevented,
    preventDefault() { this.defaultPrevented = true },
  })

  const blocked = event(true)
  assert.equal(showBrowserContextMenu({ event: blocked, params: {}, contents, Menu }), false)
  assert.equal(popups.length, 0)

  const destroyedEvent = event()
  const destroyed = { ...contents, isDestroyed: () => true }
  assert.equal(showBrowserContextMenu({ event: destroyedEvent, params: {}, contents: destroyed, Menu }), false)
  assert.equal(popups.length, 0)

  const noOwnerEvent = event()
  assert.equal(showBrowserContextMenu({
    event: noOwnerEvent, params: {}, contents: { ...contents, getOwnerBrowserWindow: () => null }, Menu,
  }), false)
  assert.equal(popups.length, 0)

  const okEvent = event()
  assert.equal(showBrowserContextMenu({ event: okEvent, params: {}, contents, Menu, lang: 'zh' }), true)
  assert.equal(okEvent.defaultPrevented, true)
  assert.equal(popups.length, 1)
  assert.equal(popups[0].options.window, owner)
  assert.ok(popups[0].template.some((item) => item.label === '刷新'))

  // 菜单展开后视图被销毁：点击不再执行动作
  const harness = createMenuHarness({ isEditable: true, editFlags: { canPaste: true } })
  harness.contents.isDestroyed = () => true
  harness.find('粘贴').click()
  assert.deepEqual(harness.calls, [])
})

function makeFakeWebContents(url = 'http://127.0.0.1:9716/') {
  const wc = new EventEmitter()
  wc.destroyed = false
  wc.url = url
  wc.sent = []
  wc.isDestroyed = () => wc.destroyed
  wc.getURL = () => wc.url
  wc.setWindowOpenHandler = () => {}
  wc.send = (channel, payload) => { wc.sent.push({ channel, payload }) }
  wc.close = () => {
    if (!wc.destroyed) {
      wc.destroyed = true
      wc.emit('destroyed')
    }
  }
  return wc
}

test('browser-guests：同一 guest 只绑定一次 context-menu，释放/销毁后不再回调，新标签 IPC 受租约与协议校验', async () => {
  const { createHash, randomUUID } = await import('node:crypto')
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
  const { BROWSER_IPC, DesktopBrowserGuests } = sandbox

  const menus = []
  const guests = new DesktopBrowserGuests(() => ['http://127.0.0.1:9716'], {
    onGuestContextMenu: (event, params, guest) => menus.push({ event, params, guest }),
  })
  const owner = makeFakeWebContents('http://127.0.0.1:9716/')
  guests.bind(owner)

  const { lease, partition } = guests.acquire(owner, 'workspace-1')
  const preferences = {}
  const params = { src: `about:blank#${lease}`, partition }
  owner.emit('will-attach-webview', { preventDefault() {} }, preferences, params)
  const guest = makeFakeWebContents(`about:blank#${lease}`)
  owner.emit('did-attach-webview', {}, guest)
  assert.equal(guest.listenerCount('context-menu'), 1)

  // dom-ready 前租约尚未挂到 guest：不弹菜单
  guest.emit('context-menu', { defaultPrevented: false }, {})
  assert.equal(menus.length, 0)

  guest.emit('dom-ready')
  // 已挂上后再重入 did-attach-webview，也不能给同一 guest 叠第二个 context-menu 监听
  owner.emit('did-attach-webview', {}, guest)
  assert.equal(guest.listenerCount('context-menu'), 1)
  guest.emit('context-menu', { defaultPrevented: false }, { x: 1 })
  assert.equal(menus.length, 1)
  assert.equal(menus[0].guest, guest)

  // 新标签复用 openRequested IPC（发给宿主 owner）；危险协议与宿主自身地址被拒绝
  assert.equal(guests.openInNewTab(guest, 'https://example.org/path'), true)
  assert.deepEqual(JSON.parse(JSON.stringify(owner.sent.at(-1))), {
    channel: BROWSER_IPC.openRequested,
    payload: { lease, url: 'https://example.org/path' },
  })
  const sentBefore = owner.sent.length
  assert.equal(guests.openInNewTab(guest, 'javascript:alert(1)'), false)
  assert.equal(guests.openInNewTab(guest, 'http://127.0.0.1:9716/'), false)
  assert.equal(owner.sent.length, sentBefore)

  // 释放租约后 guest 销毁，旧监听器仍在（外部持有）也不再回调
  await guests.release(owner, lease)
  guest.emit('context-menu', { defaultPrevented: false }, {})
  assert.equal(menus.length, 1)
  assert.equal(guests.openInNewTab(guest, 'https://example.org/other'), false)
})

test('接线检查：main.mjs 为 guest 注入菜单并二次校验外链协议，语言跟随 state.lang', () => {
  const main = read('shell/main.mjs')
  const guests = read('shell/browser-guests.mjs')
  assert.match(main, /import \{ safeExternalUrl, showBrowserContextMenu \} from '\.\/browser-menu\.mjs'/)
  assert.match(main, /onGuestContextMenu: \(event, params, guest\) => showBrowserContextMenu\(\{/)
  assert.match(main, /lang: state\.lang/)
  assert.match(main, /devTools: !app\.isPackaged/)
  assert.match(main, /openInNewTab: \(url\) => browserGuests\.openInNewTab\(guest, url\)/)
  assert.match(main, /const target = safeExternalUrl\(url\)[\s\S]{0,120}?shell\.openExternal\(target\)/)
  assert.match(guests, /guest\.on\('context-menu'/)
  assert.match(guests, /this\.contextMenuBound\.has\(guest\)/)
  assert.match(guests, /openInNewTab\(guest, value\)/)
  // 插件侧只是操作官方 webview，不另起 iframe/webview 宿主；菜单不应写进插件
  const pluginClient = read('plugins/dsh-x-sidebar-browser/client.js')
  assert.doesNotMatch(pluginClient, /contextmenu|context-menu/i)
})
