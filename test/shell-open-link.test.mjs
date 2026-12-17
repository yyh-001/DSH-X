import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import { sessionLink, sessionLinkInUrl, withSessionLink } from '../shell/desktop.mjs'

const source = readFileSync(new URL('../shell/main.mjs', import.meta.url), 'utf8')
const functionSource = name => {
  const start = source.indexOf(`function ${name}(`)
  return source.slice(start, source.indexOf('\n}', start) + 2)
}

for (const mode of ['internal', 'window']) {
  test(`管理页弹窗和导航的 ${mode} 迁移拒绝只提示一次，不逃出事件处理器`, () => {
    const contents = new EventEmitter(), errors = [], calls = [], external = []
    const message = '当前平台暂不支持已有页面跨窗迁移，请先关闭此标签后重新打开'
    const target = { id: 'existing-page', url: 'http://127.0.0.1:1234/' }
    contents.setWindowOpenHandler = handler => { contents.popup = handler }
    const context = vm.createContext({
      state: { lang: 'zh', instances: [target] }, mainWindow: { isDestroyed: () => false }, tabs: { kind: 'internal', alive: true },
      managerUrl: () => 'http://127.0.0.1:4321/',
      sameOrigin: (a, b) => new URL(a).origin === new URL(b).origin,
      isWebUrl: url => /^https?:/.test(url), internalMode: () => mode === 'internal', windowMode: () => mode === 'window',
      legacyWindowTarget: () => target,
      instanceViews: { presentInstance: (...args) => { calls.push(args); throw Error(message) } },
      shell: { openExternal: url => external.push(url) },
      dialog: { showErrorBox: (...args) => errors.push(args) },
      sessionLink, sessionLinkInUrl, withSessionLink,
    })
    vm.runInContext(['openInternalTab', 'openDshWindow', 'openLink', 'guardManager'].map(functionSource).join('\n'), context)
    context.guardManager(contents)
    assert.equal(contents.popup({ url: target.url }).action, 'deny')
    let prevented = 0
    assert.doesNotThrow(() => contents.emit('will-navigate', { preventDefault: () => prevented++ }, target.url))
    assert.equal(prevented, 1)
    assert.equal(calls.length, 2)
    assert.equal(errors.length, 2)
    assert.ok(errors.every(args => args[1] === message))
    assert.equal(external.length, 0)
    context.instanceViews.presentInstance = (...args) => calls.push(args)
    assert.equal(contents.popup({ url: target.url }).action, 'deny')
    assert.equal(calls.length, 3)
    assert.equal(errors.length, 2, '成功打开不提示错误')
    contents.popup({ url: 'https://example.com/' })
    assert.deepEqual(external, ['https://example.com/'])
  })
}

test('通知链接带会话片段：内部标签走就地切换，独立窗口保留片段，浏览器模式把带片段地址交给系统', () => {
  const target = { id: 'instance-1', url: 'http://127.0.0.1:4100/?token=abc', title: 'Web' }
  const session = '#dsh-x-session=session-1'
  const link = `http://127.0.0.1:4100/#dsh-x-session=session-1`
  const makeContext = (mode) => {
    const calls = []
    const external = []
    const context = vm.createContext({
      state: { lang: 'zh', instances: [target] },
      managerUrl: () => 'http://127.0.0.1:4321/',
      sameOrigin: (a, b) => new URL(a).origin === new URL(b).origin,
      isWebUrl: url => /^https?:/.test(url),
      internalMode: () => mode === 'internal',
      windowMode: () => mode === 'window',
      legacyWindowTarget: (url, _manager, instances) => instances.find((item) => new URL(item.url).origin === new URL(url).origin),
      sessionLink, sessionLinkInUrl, withSessionLink,
      mainWindow: { isDestroyed: () => false },
      tabs: { kind: 'internal', alive: true, action: () => {} },
      instanceViews: {
        presentInstance: (...args) => {
          calls.push(['present', ...args])
          return { id: 'record-1' }
        },
        openSession: (...args) => calls.push(['openSession', ...args]),
      },
      shell: { openExternal: url => external.push(url) },
      dialog: { showErrorBox: (...args) => { throw new Error(`不应报错：${args.join(' ')}`) } },
    })
    vm.runInContext(['openInternalTab', 'openDshWindow', 'openLink'].map(functionSource).join('\n'), context)
    return { context, calls, external }
  }

  const internal = makeContext('internal')
  internal.context.openLink(link)
  assert.equal(internal.calls[0][1].url, target.url, '内部标签仍用实例自己的认证地址，片段不能污染目标 URL')
  assert.equal(internal.calls[0][2].presentation, 'internal')
  assert.equal(internal.calls[0][2].explicit, true)
  assert.equal(internal.calls[1][0], 'openSession')
  assert.equal(internal.calls[1][1].id, 'record-1')
  assert.equal(internal.calls[1][2], session)
  assert.deepEqual(internal.external, [])

  const window = makeContext('window')
  window.context.openLink(link)
  assert.equal(window.calls[0][1].url, target.url, '独立窗口同样只按实例身份登记')
  assert.equal(window.calls[0][2].presentation, 'window')
  assert.equal(window.calls[0][2].explicit, true)
  assert.equal(window.calls[1][0], 'openSession')
  assert.equal(window.calls[1][1].id, 'record-1')
  assert.equal(window.calls[1][2], session)
  assert.deepEqual(window.external, [])

  const browser = makeContext('browser')
  browser.context.openLink(link)
  assert.deepEqual(browser.calls, [], '外部浏览器模式不改走实例页')
  assert.deepEqual(browser.external, [link], '完整通知地址连同片段交给系统浏览器')
})

test('页面加载完成后的会话深链交付挂在 did-stop-loading：Electron 在 did-finish-load 里仍报 loading', () => {
  const start = source.indexOf("contents.on('did-stop-loading'", source.indexOf('function createTabView'))
  const block = source.slice(start, source.indexOf("contents.on('before-input-event'", start))
  assert.match(block, /flushSessionLink\(id\)/, 'isLoading() 为 true 的 did-finish-load 只能先跳过，真正落定后要再交付')
  assert.match(block, /did-finish-load[\s\S]{0,200}flushSessionLink\(id\)/, '较早完成的版本也保留一次提前尝试')
})
