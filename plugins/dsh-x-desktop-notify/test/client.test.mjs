import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

/** 在假的浏览器环境里执行客户端插件，返回捕获到的工厂与可操作的事件/地址对象。 */
function loadClient() {
  const listeners = new Map()
  const location = { href: 'http://127.0.0.1:3799/?token=x' }
  Object.defineProperty(location, 'hash', {
    get() { return new URL(this.href).hash },
    set(value) {
      const next = new URL(this.href)
      next.hash = value
      this.href = next.href
    },
  })
  const history = {
    state: null,
    replaceState(_state, _title, url) { location.href = String(url) },
  }
  let registered = null
  const window = {
    location,
    history,
    __ModuleLoader__: { load(entry) { registered = entry } },
    addEventListener(type, listener) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type).add(listener)
    },
    removeEventListener(type, listener) { listeners.get(type)?.delete(listener) },
    dispatchEvent(event) {
      for (const listener of listeners.get(event.type) ?? []) listener(event)
    },
  }
  vm.runInNewContext(source, { window, URL, console, Event })
  assert.equal(registered?.id, 'dsh-x-desktop-notify')
  return { plugin: registered.factory({}), window, location, listeners }
}

/** 假的 Cordis 上下文：只实现客户端插件用到的 inject / effect / get。 */
function fakeContext() {
  const state = { openCalls: [], effects: [], workspace: null, sessions: null, changes: 0 }
  const ctx = {
    state,
    get(name) { return name === 'uiWorkspace' ? state.workspace : name === 'sessions' ? state.sessions : undefined },
    inject(_deps, callback) {
      const workspaceCtx = {
        get(name) { return name === 'uiWorkspace' ? state.workspace : name === 'sessions' ? state.sessions : undefined },
        get uiWorkspace() { return state.workspace },
        get sessions() { return state.sessions },
        effect(execute, _label) { state.effects.push(execute()) },
      }
      callback(workspaceCtx)
    },
  }
  return ctx
}

test('深链片段：只认本插件的会话 id，正常值解码后调用 uiWorkspace.openSession 并清掉片段', () => {
  const { plugin, window, location, listeners } = loadClient()
  const ctx = fakeContext()
  ctx.state.workspace = { openSession(id) { ctx.state.openCalls.push(id) } }
  window.location.href = 'http://127.0.0.1:3799/?token=x#dsh-x-session=session-abc%3A1'

  plugin.apply(ctx)
  assert.deepEqual(ctx.state.openCalls, ['session-abc:1'])
  assert.equal(window.location.href, 'http://127.0.0.1:3799/?token=x', '一次性片段消费后要清掉，刷新不能又跳回去')
  assert.equal(listeners.get('hashchange')?.size, 1)

  // 同一会话再次被点击：外壳重新写入片段，hashchange 监听会再次切换。
  window.location.hash = '#dsh-x-session=session-abc%3A1'
  window.dispatchEvent(new Event('hashchange'))
  assert.deepEqual(ctx.state.openCalls, ['session-abc:1', 'session-abc:1'])
  assert.equal(window.location.hash, '')
})

test('非深链锚点、损坏编码、过长 id 不碰当前视图', () => {
  const { plugin, window } = loadClient()
  const ctx = fakeContext()
  ctx.state.workspace = { openSession(id) { ctx.state.openCalls.push(id) } }
  for (const hash of ['#section', '#dsh-x-session=%E0%A4%A', '#dsh-x-session=' + 'x'.repeat(129), '#dsh-x-session=bad%20id']) {
    window.location.href = `http://127.0.0.1:3799/${hash}`
    plugin.apply(ctx)
    assert.equal(window.location.hash, hash, '不认识的锚点原样保留')
  }
  assert.deepEqual(ctx.state.openCalls, [])
})

test('uiWorkspace 晚到也能消费地址里的目标；没有目标时不动页面', () => {
  const { plugin, window, location } = loadClient()
  const ctx = fakeContext()
  location.href = 'http://127.0.0.1:3799/#dsh-x-session=late-session'
  ctx.state.workspace = null
  plugin.apply(ctx)
  assert.deepEqual(ctx.state.openCalls, [])

  // 模拟服务晚到：ctx.inject 的回调此时才执行（这里直接再跑一次带 workspace 的 apply）。
  ctx.state.workspace = { openSession(id) { ctx.state.openCalls.push(id) } }
  plugin.apply(ctx)
  assert.deepEqual(ctx.state.openCalls, ['late-session'])
  assert.equal(window.location.hash, '')

  location.href = 'http://127.0.0.1:3799/'
  plugin.apply(ctx)
  assert.deepEqual(ctx.state.openCalls, ['late-session'], '没有深链时不重复打开会话')
})

test('冷启动目录还是 pending：等列表 ready 才 openSession，清理时退订并移除监听', () => {
  const { plugin, window, listeners } = loadClient()
  const ctx = fakeContext()
  let snapshot = { phase: 'pending', ids: [], byId: {} }
  let onCatalogue = null
  let stopped = 0
  ctx.state.workspace = {
    openSession(id) {
      ctx.state.openCalls.push(id)
      // DSH 的 openSession 会同步更新会话目录并回调订阅者；不能因此再次进入自己。
      onCatalogue?.()
    },
  }
  ctx.state.sessions = {
    list: {
      getSnapshot: () => snapshot,
      subscribe(listener) { onCatalogue = listener; listener(); return () => { stopped += 1 } },
    },
  }
  window.location.href = 'http://127.0.0.1:3799/#dsh-x-session=cold-session'
  plugin.apply(ctx)
  assert.deepEqual(ctx.state.openCalls, [], '目录未就绪时不能把 unknown session 当成最终失败')
  assert.equal(window.location.hash, '#dsh-x-session=cold-session')

  snapshot = { phase: 'ready', ids: ['cold-session'], byId: { 'cold-session': { id: 'cold-session' } } }
  onCatalogue()
  assert.deepEqual(ctx.state.openCalls, ['cold-session'])
  assert.equal(window.location.hash, '')

  for (const cleanup of ctx.state.effects) cleanup?.()
  assert.equal(stopped, 1)
  assert.equal(listeners.get('hashchange')?.size ?? 0, 0)
})
