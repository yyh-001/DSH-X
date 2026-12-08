import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import vm from 'node:vm'

import { apply } from '../plugins/dsh-x-sidebar-browser/index.js'

const CLIENT_FILE = resolve(import.meta.dirname, '..', 'plugins', 'dsh-x-sidebar-browser', 'client.js')

/** 构造模拟 Node IncomingMessage + ServerResponse，离线驱动插件注册的 HTTP 路由。 */
function invokeRoute(route, { method = 'POST', body = '{}', peer } = {}) {
  const req = new EventEmitter()
  req.method = method
  req.headers = { host: '127.0.0.1:41280' }
  req.destroy = () => {}

  let statusCode = 0
  let headers = {}
  const chunks = []
  let resolveDone
  const done = new Promise((resolve) => { resolveDone = resolve })

  const res = new EventEmitter()
  res.destroyed = false
  res.writableEnded = false
  res.writeHead = (code, hdrs = {}) => {
    statusCode = code
    headers = hdrs
  }
  res.end = (chunk) => {
    if (chunk !== undefined) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
    res.writableEnded = true
    res.emit('finish')
    resolveDone({ statusCode, headers, body: Buffer.concat(chunks).toString('utf8') })
  }

  const pending = route.handler(req, res, peer)
  queueMicrotask(() => {
    req.emit('data', Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)))
    req.emit('end')
  })

  return {
    done: pending.then(() => done),
    abort() {
      res.destroyed = true
      res.emit('close')
      resolveDone({ statusCode, headers, body: Buffer.concat(chunks).toString('utf8') })
    },
  }
}

/** 构造最小 Host 上下文，捕获插件注册的 routes 和 sidebar_browser 工具。 */
function createHostFixture(connection) {
  const routes = new Map()
  const tools = new Map()
  const disposers = []
  const ctx = {
    connection,
    webServer: {
      register(route) {
        routes.set(route.path, route)
        return () => routes.delete(route.path)
      },
    },
    tools: {
      register(tool) {
        tools.set(tool.name, tool)
        return () => tools.delete(tool.name)
      },
    },
    systemPrompt: {
      section() { return () => {} },
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
    get() { return undefined },
  }
  apply(ctx)
  return {
    routes,
    tools,
    dispose() { for (const fn of disposers) fn() },
  }
}

test('dsh >= 0.2.3（无 requestRejection）：路由声明 auth=required，凭 webServer 传入的 owner peer 正常轮询并执行命令', async () => {
  // 模拟 dsh 0.2.3-alpha.4：ctx.connection 上不再有 requestRejection，只有 admit
  const fixture = createHostFixture({
    admit() { return { rejection: 401 } },
  })
  try {
    const pollRoute = fixture.routes.get('/dsh-x-sidebar-browser/poll')
    const resultRoute = fixture.routes.get('/dsh-x-sidebar-browser/result')
    assert.ok(pollRoute && resultRoute, '应注册 poll 和 result 两条精确路由')
    assert.equal(pollRoute.auth, 'required')
    assert.equal(resultRoute.auth, 'required')

    const ownerPeer = { principal: { kind: 'owner' }, signal: new AbortController().signal }
    const pollReq = invokeRoute(pollRoute, {
      body: { instance: 'page-1', session: 'sess-alpha4', waitMs: 5000 },
      peer: ownerPeer,
    })

    // 给 poll 一点时间挂上 waiter，然后由 AI 工具派发 status 命令
    await new Promise((r) => setTimeout(r, 20))
    const tool = fixture.tools.get('sidebar_browser')
    const toolPromise = tool.execute({ action: 'status' }, { agent: { id: 'sess-alpha4' } })

    const pollResp = await pollReq.done
    assert.equal(pollResp.statusCode, 200)
    const { commands } = JSON.parse(pollResp.body)
    assert.equal(commands.length, 1)
    assert.equal(commands[0].action, 'status')
    assert.equal(commands[0].session, 'sess-alpha4')

    const resResp = await invokeRoute(resultRoute, {
      body: { instance: 'page-1', commandId: commands[0].id, ok: true, value: { text: 'ok' } },
      peer: ownerPeer,
    }).done
    assert.equal(resResp.statusCode, 200)

    const toolValue = await toolPromise
    assert.equal(toolValue.text, 'ok')
  } finally {
    fixture.dispose()
  }
})

test('dsh >= 0.2.3 鉴权边界：非 owner peer 拒 403，已中止 peer 拒 401，未传 peer 回退 admit', async () => {
  let admitResult = { rejection: 403 }
  const fixture = createHostFixture({
    admit() { return admitResult },
  })
  try {
    const pollRoute = fixture.routes.get('/dsh-x-sidebar-browser/poll')

    const nonOwner = await invokeRoute(pollRoute, {
      body: { session: 's1', waitMs: 1000 },
      peer: { principal: { kind: 'guest' }, signal: new AbortController().signal },
    }).done
    assert.equal(nonOwner.statusCode, 403)

    const aborted = new AbortController()
    aborted.abort()
    const expiredPeer = await invokeRoute(pollRoute, {
      body: { session: 's1', waitMs: 1000 },
      peer: { principal: { kind: 'owner' }, signal: aborted.signal },
    }).done
    assert.equal(expiredPeer.statusCode, 401)

    const admitDenied = await invokeRoute(pollRoute, {
      body: { session: 's1', waitMs: 1000 },
    }).done
    assert.equal(admitDenied.statusCode, 403)

    admitResult = { peer: { principal: { kind: 'owner' }, signal: new AbortController().signal } }
    const admitAllowed = invokeRoute(pollRoute, {
      body: { session: 's1', waitMs: 1000 },
    })
    await new Promise((r) => setTimeout(r, 10))
    admitAllowed.abort()
    const res = await admitAllowed.done
    assert.equal(res.statusCode, 0) // 提前 close，不再回写 403/401
  } finally {
    fixture.dispose()
  }
})

test('dsh <= 0.2.2（旧版 requestRejection）与未知宿主（fail-closed）行为保持正确', async () => {
  let rejection = 401
  const legacy = createHostFixture({
    requestRejection() { return rejection },
  })
  try {
    const pollRoute = legacy.routes.get('/dsh-x-sidebar-browser/poll')
    const denied = await invokeRoute(pollRoute, { body: { session: 's1', waitMs: 1000 } }).done
    assert.equal(denied.statusCode, 401)

    rejection = undefined
    const req = invokeRoute(pollRoute, { body: { session: 's1', waitMs: 1000 } })
    await new Promise((r) => setTimeout(r, 20))
    const toolPromise = legacy.tools.get('sidebar_browser').execute({ action: 'status' }, { agent: { id: 's1' } })
    const pollResp = await req.done
    assert.equal(pollResp.statusCode, 200)
    const { commands } = JSON.parse(pollResp.body)
    assert.equal(commands.length, 1)

    await invokeRoute(legacy.routes.get('/dsh-x-sidebar-browser/result'), {
      body: { commandId: commands[0].id, ok: true, value: { text: 'legacy-ok' } },
    }).done
    assert.equal((await toolPromise).text, 'legacy-ok')
  } finally {
    legacy.dispose()
  }

  const unknownHost = createHostFixture({})
  try {
    const resp = await invokeRoute(unknownHost.routes.get('/dsh-x-sidebar-browser/poll'), {
      body: { session: 's1', waitMs: 1000 },
    }).done
    assert.equal(resp.statusCode, 401)
  } finally {
    unknownHost.dispose()
  }
})

test('client.js 切换会话时立即中止旧长轮询并以新 Session 重连，不卡 25 秒', async () => {
  const source = readFileSync(CLIENT_FILE, 'utf8')
  let pluginExport
  const listeners = new Set()
  let activeSession = ''
  const mounted = {
    getSnapshot: () => activeSession,
    subscribe(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
  }

  const polls = []
  let resolveSecondPoll
  const secondPollSeen = new Promise((resolve) => { resolveSecondPoll = resolve })

  const fakeFetch = (url, init) => {
    const body = JSON.parse(init.body)
    const entry = { url: String(url), body, aborted: false }
    polls.push(entry)
    if (polls.length === 2) resolveSecondPoll(entry)
    return new Promise((resolve, reject) => {
      init.signal.addEventListener('abort', () => {
        entry.aborted = true
        const err = new Error('aborted')
        err.name = 'AbortError'
        reject(err)
      }, { once: true })
    })
  }

  class FakeObserver { observe() {} disconnect() {} }
  const fakeDoc = {
    baseURI: 'http://127.0.0.1:41280/sessions/old',
    documentElement: {},
    head: { append() {} },
    getElementById() { return null },
    querySelector() { return null },
    querySelectorAll() { return [] },
    createElement() { return { style: {}, dataset: {}, setAttribute() {} } },
  }

  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(reg) { pluginExport = reg.factory(() => ({})) },
      },
    },
    document: fakeDoc,
    fetch: fakeFetch,
    URL,
    AbortController,
    MutationObserver: FakeObserver,
    ResizeObserver: FakeObserver,
    localStorage: { getItem() { return null }, setItem() {} },
    crypto: globalThis.crypto,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  }
  sandbox.globalThis = sandbox
  vm.runInNewContext(source, sandbox, { filename: CLIENT_FILE })

  const disposers = []
  pluginExport.apply({
    get(key) { return key === 'sidebarRight' ? { mounted } : undefined },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
  })

  try {
    // 等待第一次空会话轮询发出
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(polls.length, 1)
    assert.equal(polls[0].body.session, '')
    assert.equal(polls[0].url, 'http://127.0.0.1:41280/dsh-x-sidebar-browser/poll', '无 <base> 时应固定从站点根拼路径')

    // 切到新会话，应在毫秒级内打断旧长轮询并立刻发起新会话轮询
    const switchedAt = Date.now()
    activeSession = 'sess-new'
    for (const fn of [...listeners]) fn()

    const second = await Promise.race([
      secondPollSeen,
      new Promise((_, reject) => setTimeout(() => reject(new Error('timeout waiting for session switch re-poll')), 1500)),
    ])
    assert.equal(polls[0].aborted, true, '旧会话长轮询应被立即 abort')
    assert.equal(second.body.session, 'sess-new')
    assert.ok(Date.now() - switchedAt < 500, '切换会话后应无 900ms 退避立即重连')
  } finally {
    for (const fn of disposers) fn()
  }
})
