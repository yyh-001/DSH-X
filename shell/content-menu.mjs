/** 页面自有菜单优先。编辑操作交给触发右键的视图，保留富文本、图片粘贴和撤销栈。 */
export function showContentMenu({ event, params, contents, Menu, clipboard, lang }) {
  if (event.defaultPrevented || contents.isDestroyed()) return
  const owner = contents.getOwnerBrowserWindow()
  if (!owner || owner.isDestroyed()) return
  const url = contents.getURL()
  const frame = contents.mainFrame
  const flags = params.editFlags || {}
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
    add('撤销', 'Undo', flags.canUndo, () => contents.undo(), 'CmdOrCtrl+Z')
    add('重做', 'Redo', flags.canRedo, () => contents.redo(), process.platform === 'win32' ? 'Ctrl+Y' : 'CmdOrCtrl+Shift+Z')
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
