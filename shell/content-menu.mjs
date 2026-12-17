// 聊天框由 Lexical 单独维护历史。只在当前焦点对应的输入框中查询两个布尔值，
// 不取回草稿正文。若新版更换了绑定结构，继续使用 Chromium 的原生菜单。
function composerHistory(x, y, keyboard, action, expected) {
  const root = document.activeElement
  if (!root?.matches('[data-composer-input][contenteditable="true"]')) return null
  // 键盘菜单跟随焦点，鼠标右键仍需命中当前聊天框。
  if (!action && !keyboard && !root.contains(document.elementFromPoint(x, y))) return null
  const editor = root.__lexicalEditor
  if (editor?._config?.namespace !== 'dsh-composer' || editor.getRootElement() !== root ||
      !editor.isEditable() || typeof editor._key !== 'string' || !(editor._commands instanceof Map)) return null
  const fiber = Object.keys(root).find(k => k.startsWith('__reactFiber$'))
  let node = fiber && root[fiber]
  for (let i = 0; node && i < 40; i++, node = node.return) {
    const runtime = node.memoizedProps?.keyboard?.draftEditor
    if (runtime?.editor !== editor) continue
    const h = runtime.history
    if (!Array.isArray(h?.undoStack) || !Array.isArray(h?.redoStack)) return null
    const keys = [...editor._commands.keys()]
    const undo = keys.find(c => c.type === 'UNDO_COMMAND')
    const redo = keys.find(c => c.type === 'REDO_COMMAND')
    if (!undo || !redo) return null
    const canUndo = !!h.undoStack.length, canRedo = !!h.redoStack.length
    if (!action) return { canUndo, canRedo, key: editor._key }
    if (editor._key !== expected) return false
    if (action === 'undo' && canUndo) return editor.dispatchCommand(undo, undefined)
    if (action === 'redo' && canRedo) return editor.dispatchCommand(redo, undefined)
    return false
  }
  return null
}

const menuRequests = new WeakMap()

/** 页面自有菜单优先。编辑操作交给触发右键的视图，保留富文本、图片粘贴和撤销栈。 */
export async function showContentMenu({ event, params, contents, Menu, clipboard, lang }) {
  if (event.defaultPrevented || contents.isDestroyed()) return
  const owner = contents.getOwnerBrowserWindow()
  if (!owner || owner.isDestroyed()) return
  const url = contents.getURL()
  const frame = contents.mainFrame
  const flags = { ...params.editFlags }
  const request = {}
  menuRequests.set(contents, request)
  let history
  const query = async (action, key) => {
    const args = JSON.stringify([params.x, params.y, params.menuSourceType === 'keyboard', action, key])
    return contents.executeJavaScript('(' + composerHistory.toString() + ')(...' + args + ')')
  }
  if (params.isEditable && params.formControlType === 'none' &&
      (params.frame === undefined || params.frame === frame)) {
    event.preventDefault()
    try { history = await query() } catch { /* 导航或编辑器尚未初始化 */ }
    if (contents.isDestroyed() || owner.isDestroyed() || menuRequests.get(contents) !== request ||
        contents.getOwnerBrowserWindow() !== owner || contents.mainFrame !== frame || contents.getURL() !== url) return
    if (typeof history?.key === 'string' && typeof history.canUndo === 'boolean' && typeof history.canRedo === 'boolean') {
      flags.canUndo = history.canUndo
      flags.canRedo = history.canRedo
    } else history = null
  }
  function edit(action) {
    if (!history) return contents[action]()
    if (contents.mainFrame !== frame || menuRequests.get(contents) !== request) return
    void query(action, history.key).catch(() => {})
  }
  const password = params.formControlType === 'input-password'
  const items = []
  const separate = () => { if (items.length) items.push({ type: 'separator' }) }
  function add(zh, en, enabled, run, accelerator) {
    items.push({
      label: lang === 'en' ? en : zh,
      enabled: Boolean(enabled),
      ...(accelerator ? { accelerator, registerAccelerator: false } : {}),
      click() {
        // 菜单展开时标签可能已关闭、跳转或移到另一个窗口。
        if (!enabled || contents.isDestroyed() || owner.isDestroyed()
          || contents.getOwnerBrowserWindow() !== owner || contents.mainFrame !== frame || contents.getURL() !== url) return
        run()
      },
    })
  }

  if (params.isEditable) {
    add('撤销', 'Undo', flags.canUndo, () => edit('undo'), 'CmdOrCtrl+Z')
    add('重做', 'Redo', flags.canRedo, () => edit('redo'), process.platform === 'win32' ? 'Ctrl+Y' : 'CmdOrCtrl+Shift+Z')
    separate()
    add('剪切', 'Cut', !password && flags.canCut, () => contents.cut(), 'CmdOrCtrl+X')
    add('复制', 'Copy', !password && flags.canCopy, () => contents.copy(), 'CmdOrCtrl+C')
    add('粘贴', 'Paste', flags.canPaste, () => contents.paste(), 'CmdOrCtrl+V')
    add('粘贴为纯文本', 'Paste as Plain Text', flags.canPaste, () => contents.pasteAndMatchStyle(), 'CmdOrCtrl+Shift+V')
    add('删除', 'Delete', flags.canDelete, () => contents.delete(), 'Delete')
    separate()
    add('全选', 'Select All', flags.canSelectAll, () => contents.selectAll(), 'CmdOrCtrl+A')
  } else if (params.selectionText && !password) {
    add('复制', 'Copy', flags.canCopy, () => contents.copy(), 'CmdOrCtrl+C')
    add('全选', 'Select All', flags.canSelectAll, () => contents.selectAll(), 'CmdOrCtrl+A')
  }

  const { linkURL, srcURL } = params
  if (/^(https?:\/\/|mailto:|tel:)/i.test(linkURL)) {
    separate()
    add('复制链接地址', 'Copy Link Address', true, () => clipboard.writeText(linkURL))
  }
  if (params.mediaType === 'image' && params.hasImageContents) {
    separate()
    add('复制图片', 'Copy Image', true, () => contents.copyImageAt(params.x, params.y))
    if (/^https?:\/\//i.test(srcURL)) add('复制图片地址', 'Copy Image Address', true, () => clipboard.writeText(srcURL))
    // 内嵌图片也会报 canSave=false。只允许图片来源，复用外壳已有的另存为流程。
    if (/^(https?:\/\/|blob:https?:\/\/|data:image\/)/i.test(srcURL)) {
      add('图片另存为…', 'Save Image As…', true, () => contents.downloadURL(srcURL))
    }
  }
  if (!items.length) return
  event.preventDefault()
  Menu.buildFromTemplate(items).popup({ window: owner, sourceType: params.menuSourceType })
}
