/**
 * 内置浏览器 guest（右侧栏官方 Browser tab 的 `<webview>`）的原生右键菜单。
 *
 * guest 是独立 WebContents，主窗口 / dsh 页面的 `context-menu` 监听收不到它的事件
 * （见 shell/browser-guests.mjs 的 did-attach-webview），而插件 dsh-x-sidebar-browser
 * 只操作官方渲染的 webview、不负责画菜单，所以菜单必须由外壳主进程补上。
 *
 * 模板构造是纯函数（不 import Electron），node --test 可直接覆盖所有分支；真正的
 * Menu.popup 由主进程调用 showBrowserContextMenu 完成。
 *
 * 安全边界：链接与图片地址只放行白名单协议（http/https；交给系统打开另许可 mailto:），
 * 绝不把 javascript:/file:/data: 传给 shell.openExternal；新标签页还交给
 * browser-guests 的租约与 allowedNavigation 再校验一次。
 */

const EXTERNAL_PROTOCOLS = new Set(['http:', 'https:', 'mailto:'])
const BROWSER_PROTOCOLS = new Set(['http:', 'https:'])

function parseUrl(value) {
  if (typeof value !== 'string' || value.length === 0 || /[\u0000-\u001f\u007f]/.test(value)) return null
  try {
    return new URL(value)
  } catch {
    return null
  }
}

/** 给系统浏览器 / openExternal 的地址白名单：http(s)，以及不需要浏览器页面的 mailto:。 */
export function safeExternalUrl(value) {
  const url = parseUrl(value)
  if (!url || !EXTERNAL_PROTOCOLS.has(url.protocol)) return ''
  return value
}

/** 内置浏览器新标签页只接受无凭据的 http(s)；browser-guests.allowedNavigation 还会再校验。 */
export function safeBrowserUrl(value) {
  const url = parseUrl(value)
  if (!url || !BROWSER_PROTOCOLS.has(url.protocol)) return ''
  if (url.username !== '' || url.password !== '') return ''
  return value
}

/**
 * Electron 44 的历史导航 API 在 navigationHistory 上；旧版本或测试替身可能还只有
 * contents.canGoBack()/canGoForward()，两套都要认，不能只写一边。
 */
export function readNavigationState(contents) {
  const history = contents?.navigationHistory
  const canGoBack = typeof history?.canGoBack === 'function'
    ? Boolean(history.canGoBack())
    : typeof contents?.canGoBack === 'function' ? Boolean(contents.canGoBack()) : false
  const canGoForward = typeof history?.canGoForward === 'function'
    ? Boolean(history.canGoForward())
    : typeof contents?.canGoForward === 'function' ? Boolean(contents.canGoForward()) : false
  return { canGoBack, canGoForward }
}

/** 执行后退 / 前进；同样兼容 navigationHistory 与旧版 WebContents 方法。 */
export function navigateHistory(contents, direction) {
  const history = contents?.navigationHistory
  if (direction === 'back') {
    if (typeof history?.goBack === 'function') { history.goBack(); return true }
    if (typeof contents?.goBack === 'function') { contents.goBack(); return true }
  } else if (direction === 'forward') {
    if (typeof history?.goForward === 'function') { history.goForward(); return true }
    if (typeof contents?.goForward === 'function') { contents.goForward(); return true }
  }
  return false
}

/**
 * 构造 guest 右键菜单模板。
 *
 * @param {Record<string, any>} params Electron `context-menu` 事件的参数
 * @param {{
 *   contents: any, clipboard?: any, owner?: any, lang?: string,
 *   openExternal?: (url: string) => void, openInNewTab?: (url: string) => void,
 *   devTools?: boolean, canGoBack?: boolean, canGoForward?: boolean,
 * }} state
 */
export function buildBrowserContextMenuTemplate(params, state = {}) {
  const contents = state.contents
  if (!contents || typeof contents !== 'object') return []
  const p = params && typeof params === 'object' ? params : {}
  const lang = state.lang === 'en' ? 'en' : 'zh'
  const flags = p.editFlags && typeof p.editFlags === 'object' ? p.editFlags : {}
  const items = []
  const separate = () => {
    if (items.length > 0 && items[items.length - 1].type !== 'separator') items.push({ type: 'separator' })
  }
  const alive = () => !(typeof contents.isDestroyed === 'function' && contents.isDestroyed())
    && !(state.owner && typeof state.owner.isDestroyed === 'function' && state.owner.isDestroyed())

  function add(zh, en, enabled, run, accelerator) {
    items.push({
      label: lang === 'en' ? en : zh,
      enabled: Boolean(enabled),
      ...(accelerator ? { accelerator, registerAccelerator: false } : {}),
      click() {
        if (!enabled || !alive()) return
        run()
      },
    })
  }

  // 编辑项：密码框即使 Chromium 说 canCopy/canCut 也不把明文塞进剪贴板。
  const password = p.formControlType === 'input-password'
  if (p.isEditable) {
    add('剪切', 'Cut', !password && flags.canCut === true, () => contents.cut?.(), 'CmdOrCtrl+X')
    add('复制', 'Copy', !password && flags.canCopy === true, () => contents.copy?.(), 'CmdOrCtrl+C')
    add('粘贴', 'Paste', flags.canPaste === true, () => contents.paste?.(), 'CmdOrCtrl+V')
    add('全选', 'Select All', flags.canSelectAll === true, () => contents.selectAll?.(), 'CmdOrCtrl+A')
  } else if (typeof p.selectionText === 'string' && p.selectionText.length > 0) {
    add('复制', 'Copy', !password && flags.canCopy !== false, () => contents.copy?.(), 'CmdOrCtrl+C')
  }

  // 链接项：只认白名单协议；javascript:/file:/data: 一项都不生成。
  const rawLink = typeof p.linkURL === 'string' ? p.linkURL : ''
  const externalLink = safeExternalUrl(rawLink)
  const browserLink = safeBrowserUrl(rawLink)
  if (externalLink) {
    separate()
    // 宿主（官方 sidebar-browser）通过 BROWSER_IPC.openRequested 在侧栏新标签打开；
    // 没有这个 handler 时（例如纯测试或旧宿主）不显示该项。
    if (browserLink && typeof state.openInNewTab === 'function') {
      add('在新标签页打开', 'Open in New Tab', true, () => {
        const target = safeBrowserUrl(rawLink)
        if (target) state.openInNewTab(target)
      })
    }
    add('在系统浏览器打开', 'Open in System Browser', true, () => {
      const target = safeExternalUrl(rawLink)
      if (target && typeof state.openExternal === 'function') state.openExternal(target)
    })
    add('复制链接地址', 'Copy Link Address', true, () => {
      clipboardWrite(state.clipboard, rawLink)
    })
  }

  // 图片项：提示明确按 mediaType + srcURL 判断；地址仅复制 http(s)，内嵌 data: 只允许复制图片本身。
  const srcURL = typeof p.srcURL === 'string' ? p.srcURL : ''
  if (p.mediaType === 'image' && srcURL.length > 0) {
    separate()
    const canCopyImage = p.hasImageContents !== false && typeof contents.copyImageAt === 'function'
    add('复制图片', 'Copy Image', canCopyImage, () => contents.copyImageAt?.(p.x, p.y))
    if (safeBrowserUrl(srcURL)) {
      add('复制图片地址', 'Copy Image Address', true, () => {
        clipboardWrite(state.clipboard, srcURL)
      })
    }
  }

  // 页面导航：navigationHistory 是 Electron 44 的正式 API，旧版 canGoBack 走兼容分支。
  separate()
  const computed = readNavigationState(contents)
  const canGoBack = typeof state.canGoBack === 'boolean' ? state.canGoBack : computed.canGoBack
  const canGoForward = typeof state.canGoForward === 'boolean' ? state.canGoForward : computed.canGoForward
  add('后退', 'Back', canGoBack, () => navigateHistory(contents, 'back'))
  add('前进', 'Forward', canGoForward, () => navigateHistory(contents, 'forward'))
  add('刷新', 'Reload', true, () => contents.reload?.())

  // 检查元素与 guest 的 devTools 偏好保持一致：browser-guests 只在非打包态打开 devTools。
  if (state.devTools !== false && typeof contents.inspectElement === 'function') {
    separate()
    add('检查元素', 'Inspect Element', true, () => contents.inspectElement(p.x, p.y))
  }

  return items
}

function clipboardWrite(clipboard, text) {
  if (typeof clipboard?.writeText === 'function') clipboard.writeText(text)
}

/**
 * 在 guest 上弹出菜单；与 shell/content-menu.mjs 一样，已处理或已销毁的视图不重复弹。
 */
export function showBrowserContextMenu({ event, params, contents, Menu, clipboard, lang, openExternal, openInNewTab, devTools } = {}) {
  if (event?.defaultPrevented) return false
  if (!contents || typeof contents !== 'object') return false
  if (typeof contents.isDestroyed === 'function' && contents.isDestroyed()) return false
  const owner = typeof contents.getOwnerBrowserWindow === 'function' ? contents.getOwnerBrowserWindow() : null
  if (!owner || (typeof owner.isDestroyed === 'function' && owner.isDestroyed())) return false
  if (!Menu || typeof Menu.buildFromTemplate !== 'function') return false
  const template = buildBrowserContextMenuTemplate(params, {
    contents, clipboard, owner, lang, openExternal, openInNewTab, devTools,
  })
  if (template.length === 0) return false
  event?.preventDefault?.()
  Menu.buildFromTemplate(template).popup({ window: owner, sourceType: params?.menuSourceType })
  return true
}
