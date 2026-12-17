import { runInNewContext } from 'node:vm'
import test from 'node:test'
import assert from 'node:assert/strict'
import { showContentMenu } from '../shell/content-menu.mjs'

function open(params, lang = 'zh', prevented = false) {
  const calls = []
  const owner = { isDestroyed: () => false }
  const contents = {
    isDestroyed: () => false,
    getOwnerBrowserWindow: () => owner,
    getURL: () => 'https://example.org/',
    paste: () => calls.push('paste'),
    copy: () => calls.push('copy'),
    copyImageAt: (x, y) => calls.push([x, y]),
    downloadURL: (url) => calls.push(url),
  }
  const clipboard = { writeText: (text) => calls.push(text) }
  let items = []
  const Menu = {
    buildFromTemplate: (template) => ({
      popup({ window }) {
        assert.equal(window, owner)
        items = template
      },
    }),
  }
  const event = { defaultPrevented: prevented, preventDefault() { this.defaultPrevented = true } }
  showContentMenu({ event, params, contents, Menu, clipboard, lang })
  return { items, find: (label) => items.find((item) => item.label === label), calls, contents, event }
}

test('输入框按 Chromium 编辑标志启用操作，粘贴交给右键所在的视图', () => {
  const { find, calls, event } = open({ isEditable: true, editFlags: { canPaste: true, canUndo: true } })
  assert.equal(event.defaultPrevented, true)
  assert.equal(find('粘贴').enabled, true)
  assert.equal(find('粘贴为纯文本').enabled, true)
  assert.equal(find('撤销').enabled, true)
  for (const label of ['复制', '剪切', '删除', '重做']) assert.equal(find(label).enabled, false)
  find('粘贴').click()
  assert.deepEqual(calls, ['paste'])
})

test('普通粘贴、纯文本粘贴和剪切分别交给编辑器，禁用操作和已销毁的视图不会触发', () => {
  const { find, calls, contents } = open({ isEditable: true, editFlags: { canPaste: true, canCut: true } })
  contents.pasteAndMatchStyle = () => calls.push('plain')
  contents.cut = () => calls.push('cut')
  find('粘贴为纯文本').click()
  find('剪切').click()
  find('复制').click()
  contents.isDestroyed = () => true
  find('粘贴').click()
  assert.deepEqual(calls, ['plain', 'cut'])
})

test('即使编辑标志允许，密码框也不能剪切或复制', () => {
  const { find } = open({ isEditable: true, formControlType: 'input-password', editFlags: { canCopy: true, canCut: true } })
  assert.equal(find('复制').enabled, false)
  assert.equal(find('剪切').enabled, false)
})

test('英文界面选中文字可复制，不显示剪切或粘贴', () => {
  const { find, calls } = open({ selectionText: 'text', editFlags: { canCopy: true } }, 'en')
  assert.equal(find('Cut'), undefined)
  assert.equal(find('Paste'), undefined)
  find('Copy').click()
  assert.deepEqual(calls, ['copy'])
})

test('图文链接分别操作，内嵌图片使用窗口原有下载流程', () => {
  const srcURL = 'data:image/png;base64,AAAA'
  const linkURL = 'https://example.org/page'
  const { find, calls } = open({ x: 8, y: 12, linkURL, mediaType: 'image', srcURL, hasImageContents: true })
  find('复制链接地址').click()
  find('复制图片').click()
  find('图片另存为…').click()
  assert.deepEqual(calls, [linkURL, [8, 12], srcURL])
  assert.equal(open({ mediaType: 'image', hasImageContents: true, srcURL: 'file:///private' }).find('图片另存为…'), undefined)
})

test('不接管空白区域和已处理的菜单，页面切换后不再执行旧操作', () => {
  assert.equal(open({}).event.defaultPrevented, false)
  assert.equal(open({ isEditable: true }, 'zh', true).items.length, 0)
  const { find, calls, contents } = open({ isEditable: true, editFlags: { canPaste: true } })
  contents.getURL = () => 'https://example.org/other'
  find('粘贴').click()
  assert.deepEqual(calls, [])
})

test('链接菜单不暴露本地路径或脚本，图片地址仅用于可复制的网址', () => {
  for (const linkURL of ['file:///private', 'javascript:alert(1)', 'data:text/plain,hello']) {
    assert.equal(open({ linkURL }).items.length, 0)
  }
  const srcURL = 'https://example.org/pic.png'
  const { find, calls } = open({ mediaType: 'image', hasImageContents: true, srcURL })
  find('复制图片地址').click()
  assert.deepEqual(calls, [srcURL])
  assert.equal(open({ mediaType: 'image', hasImageContents: false, srcURL }).items.length, 0)
})


function composer() {
  const undo = { type: 'UNDO_COMMAND' }
  const redo = { type: 'REDO_COMMAND' }
  const history = { undoStack: [], redoStack: ['草稿'] }
  const editor = {
    _config: { namespace: 'dsh-composer' }, _key: 'draft',
    _commands: new Map([[undo, []], [redo, []]]),
    getRootElement: () => root, isEditable: () => true,
    dispatchCommand(command) {
      const { undoStack, redoStack } = history
      if (command === redo) undoStack.push(redoStack.pop())
      if (command === undo) redoStack.push(undoStack.pop())
      return true
    },
  }
  const draftEditor = { editor, history }
  const root = {
    __lexicalEditor: editor, __reactFiber$test: { memoizedProps: { keyboard: { draftEditor } } },
    matches: () => true, contains: node => node === root,
  }
  const document = { activeElement: root, elementFromPoint: x => x === 20 ? root : null }
  const owner = { isDestroyed: () => false }
  const contents = {
    mainFrame: {}, isDestroyed: () => false, getOwnerBrowserWindow: () => owner, getURL: () => 'http://localhost/',
    executeJavaScript: async code => runInNewContext(code, { document, Map }),
  }
  async function menu(menuSourceType, x = 0) {
    let items
    const Menu = { buildFromTemplate: list => ({ popup() { items = list } }) }
    const params = { menuSourceType, x, y: 0, frame: contents.mainFrame, isEditable: true,
      formControlType: 'none', editFlags: { canUndo: false, canRedo: false } }
    await showContentMenu({ event: { preventDefault() {} }, params, contents, Menu })
    return label => items?.find(item => item.label === label)
  }
  return { menu, editor, history, contents }
}

test('原生重做为灰时，鼠标和键盘菜单可交替操作聊天框历史', async () => {
  const { menu, history } = composer()
  const mouse = await menu('mouse', 20)
  assert.equal(mouse('重做').enabled, true)
  mouse('重做').click()
  const keyboard = await menu('keyboard')
  assert.equal(keyboard('重做').enabled, false)
  assert.equal(keyboard('撤销').enabled, true)
  keyboard('撤销').click()
  assert.deepEqual(history, { undoStack: [], redoStack: ['草稿'] })
  assert.equal((await menu('keyboard'))('重做').enabled, true)
})

test('鼠标未命中或菜单打开后编辑器已切换时，不操作聊天框历史', async () => {
  const { menu, editor, history } = composer()
  assert.equal((await menu('mouse'))('重做').enabled, false)
  const keyboard = await menu('keyboard')
  assert.equal(keyboard('重做').enabled, true)
  editor._key = 'other'
  keyboard('重做').click()
  assert.deepEqual(history.redoStack, ['草稿'])
})

test('查询期间切换页面时丢弃菜单，探测失败时保留原生菜单', async () => {
  const { menu, contents } = composer()
  const pending = menu('keyboard')
  contents.mainFrame = {}
  assert.equal((await pending)('重做'), undefined)
  contents.executeJavaScript = async () => { throw Error('编辑器不可用') }
  assert.equal((await menu('keyboard'))('重做').enabled, false)
})
