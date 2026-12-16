/**
 * DeepSeek 账号桌面登录的外开桥。
 *
 * dsh 页面因为看到 dshDesktop 走 loginSource=desktop，官方主进程才会去开授权页；
 * DSH-X 没有官方主进程，这里用假 dsh HTTP 端点验证核心会拿 token 换 cookie、
 * 调 account/getState，并在 waiting-browser 时只打开一次授权地址。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import {
  createAccountLoginWatcher,
  loginDestination,
  parseInstanceLaunchUrl,
} from '../src/services/account-login.js'

const waitFor = async (check, timeoutMs = 1000) => {
  const started = Date.now()
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timed out')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

test('桌面壳启动补丁让 deepseek-account 按桌面平台上报，纯浏览器模式保持 web', () => {
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8')
  assert.match(server, /- id: deepseek-account\\n  config:\\n    desktopPlatform: !!js "process\.env\.DSH_X_DESKTOP === '1' && \['darwin', 'win32', 'linux'\]\.includes\(process\.platform\) \? process\.platform : null"/)
})

test('从就绪地址解析 origin/token，只接受 http(s) 且带 token 的地址', () => {
  assert.deepEqual(parseInstanceLaunchUrl('http://127.0.0.1:4321/?token=abc_DEF-123'), {
    origin: 'http://127.0.0.1:4321',
    token: 'abc_DEF-123',
  })
  assert.equal(parseInstanceLaunchUrl('http://127.0.0.1:4321/'), null)
  assert.equal(parseInstanceLaunchUrl('file:///C:/x?token=abc'), null)
  assert.equal(parseInstanceLaunchUrl(''), null)
  assert.equal(parseInstanceLaunchUrl(null), null)
})

test('授权地址只放行 https 和无凭据的 loopback http', () => {
  assert.equal(loginDestination('https://platform.deepseek.com/dsh/authorize?x=1'), 'https://platform.deepseek.com/dsh/authorize?x=1')
  assert.equal(loginDestination('http://127.0.0.1:9999/auth'), 'http://127.0.0.1:9999/auth')
  assert.equal(loginDestination('http://localhost:9999/auth'), 'http://localhost:9999/auth')
  assert.equal(loginDestination('http://example.com/auth'), null)
  assert.equal(loginDestination('javascript:alert(1)'), null)
  assert.equal(loginDestination('https://user:pass@example.com/auth'), null)
})

test('watcher 用 token 换 cookie，等待浏览器授权时外开一次，实例停掉后自动停止', async () => {
  const calls = []
  const opened = []
  let view = { status: 'signed-out', links: {}, attempt: { id: 'attempt-1', phase: 'initializing' } }
  let active = true
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url: String(url), options })
    if (String(url).includes('/?token=')) {
      assert.equal(String(url), 'http://127.0.0.1:4321/?token=secret-token')
      return { ok: true, status: 303, headers: { getSetCookie: () => ['dsh-session=abc; Path=/; HttpOnly'] } }
    }
    assert.equal(String(url), 'http://127.0.0.1:4321/api/account/getState')
    assert.equal(options.method, 'POST')
    assert.equal(options.headers.cookie, 'dsh-session=abc')
    const body = JSON.parse(options.body)
    assert.deepEqual(body, { type: 'client-request', rpcId: body.rpcId, method: 'account/getState', payload: { args: {} } })
    return {
      ok: true,
      status: 200,
      json: async () => ({ type: 'server-response', rpcId: body.rpcId, result: { ok: true, value: view } }),
    }
  }
  const watcher = createAccountLoginWatcher({
    fetchImpl,
    pollMs: 5,
    openExternal: async (url) => { opened.push(url) },
    isActive: () => active,
  })
  const proc = { key: 'v@web', url: 'http://127.0.0.1:4321/?token=secret-token', status: 'running' }
  watcher.watch(proc)
  await waitFor(() => calls.some((call) => call.url.endsWith('/api/account/getState')))
  assert.deepEqual(opened, [], '还没进入等待浏览器阶段不能外开')

  view = {
    status: 'signed-out',
    links: {},
    attempt: { id: 'attempt-1', phase: 'waiting-browser', authorizeUrl: 'https://platform.deepseek.com/auth?state=x' },
  }
  await waitFor(() => opened.length === 1)
  assert.equal(opened[0], 'https://platform.deepseek.com/auth?state=x')
  const rpcCalls = calls.filter((call) => call.url.endsWith('/api/account/getState')).length
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(opened.length, 1, '同一个 attempt 不能反复弹浏览器')
  assert.ok(calls.filter((call) => call.url.endsWith('/api/account/getState')).length > rpcCalls)

  view = {
    status: 'signed-out',
    links: {},
    attempt: { id: 'attempt-2', phase: 'waiting-browser', authorizeUrl: 'https://platform.deepseek.com/auth?state=y' },
  }
  await waitFor(() => opened.length === 2)
  assert.equal(opened[1], 'https://platform.deepseek.com/auth?state=y')

  active = false
  const beforeStop = calls.length
  await new Promise((resolve) => setTimeout(resolve, 40))
  assert.equal(calls.length, beforeStop, '实例不在跑以后不再请求')
  watcher.stop(proc)
})

test('不合法的 authorizeUrl 不交给系统浏览器', async () => {
  const opened = []
  const fetchImpl = async (url, options = {}) => {
    if (String(url).includes('/?token=')) return { ok: true, headers: { getSetCookie: () => ['dsh-session=abc'] } }
    const body = JSON.parse(options.body)
    return {
      ok: true,
      status: 200,
      json: async () => ({
        type: 'server-response',
        rpcId: body.rpcId,
        result: { ok: true, value: { attempt: { id: 'bad', phase: 'waiting-browser', authorizeUrl: 'javascript:alert(1)' } } },
      }),
    }
  }
  const watcher = createAccountLoginWatcher({
    fetchImpl,
    pollMs: 5,
    openExternal: async (url) => { opened.push(url) },
  })
  watcher.watch({ key: 'v@web', url: 'http://127.0.0.1:4321/?token=secret-token', status: 'running' })
  await new Promise((resolve) => setTimeout(resolve, 40))
  assert.deepEqual(opened, [])
  watcher.stopAll()
})
