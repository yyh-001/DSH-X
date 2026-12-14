/**
 * SSH 无感重连：断线后不该把错误直接甩给用户，也不该重连一次就多出一份远端 core。
 *
 * 两条路分开验：
 * - request：隧道本地端口已经关了（连接被系统挂起 / 网络切换），请求要按远端端口重建隧道再试一次；
 * - start：远端 core 还活着（endpoint.json 还在、/api/state 有响应），就接回它，不再 spawn 第二份。
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import test from 'node:test'

const { SshRemoteCore } = await import('../src/ssh-core.js')

const CONNECTION = { id: 'ssh-reconnect-test', kind: 'ssh', host: '127.0.0.1', username: 'u' }

/** 一个当前没人监听的端口：模拟「隧道随 SSH 断开被关掉」后的本机地址。 */
async function deadPort() {
  const probe = createNetServer()
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const { port } = probe.address()
  await new Promise((resolve) => probe.close(resolve))
  return port
}

/** 假的远端 core：/api/state 有响应，token 能换到 cookie。 */
async function fakeCore() {
  const hits = { state: 0, token: 0, quit: 0 }
  const server = createServer((req, res) => {
    if (req.url.startsWith('/?token=')) {
      hits.token += 1
      res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'dsh-x=ok; Path=/' })
      res.end('ok')
      return
    }
    if (req.url === '/api/state') {
      hits.state += 1
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ installed: [], instances: [] }))
      return
    }
    if (req.url === '/api/quit') hits.quit += 1
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{}')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    port,
    hits,
    close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve) }),
  }
}

function fakeBackend(targetPort, { endpoint = null, onStream = null } = {}) {
  const calls = { openTunnel: [], exec: [], stream: 0, disposed: 0 }
  const backend = {
    calls,
    async resolveIdentity() {
      return { home: '/home/u', user: 'u' }
    },
    async exec(script) {
      calls.exec.push(script)
      if (String(script).includes('endpoint.json') && String(script).startsWith('cat ')) {
        return { ok: true, code: 0, stdout: endpoint ? JSON.stringify(endpoint) : '', stderr: '' }
      }
      return { ok: true, code: 0, stdout: '', stderr: '' }
    },
    async stream() {
      calls.stream += 1
      if (onStream) return onStream()
      throw new Error('不该重新拉起远端 core')
    },
    async openTunnel(port) {
      calls.openTunnel.push(port)
      return { port: targetPort, closed: false, close() { this.closed = true } }
    },
    async disposeAndWait() {
      calls.disposed += 1
    },
  }
  return backend
}

test('SSH core：隧道被关掉后，请求自动重建隧道并重试，用户看不到 ECONNREFUSED', async () => {
  const remote = await fakeCore()
  const port = await deadPort()
  const backend = fakeBackend(remote.port)
  const core = new SshRemoteCore({ connection: CONNECTION, version: '0.3.0', backend })
  core.port = 41234
  core.token = 'tok'
  core.cookie = 'dsh-x=ok'
  core.baseUrl = `http://127.0.0.1:${port}`
  core.tunnel = { closed: true, close() {} }

  try {
    const response = await core.request('/api/state')
    assert.equal(response.status, 200)
    assert.equal(response.ok, true)
    assert.deepEqual(backend.calls.openTunnel, [41234], '应按记下的远端端口重建隧道')
    assert.match(core.baseUrl, new RegExp(String(remote.port)), '重连后 baseUrl 要换到新隧道端口')
    assert.equal(remote.hits.state >= 1, true)
  } finally {
    await remote.close()
  }
})

test('SSH core：远端 core 还活着时 start() 接回它，不再拉起第二份', async () => {
  const remote = await fakeCore()
  const backend = fakeBackend(remote.port, { endpoint: { port: 41234, token: 'tok' } })
  const core = new SshRemoteCore({ connection: CONNECTION, version: '0.3.0', backend })

  try {
    await core.start()
    assert.equal(backend.calls.stream, 0, '接回成功就不该 spawn 新的远端 core')
    assert.deepEqual(backend.calls.openTunnel, [41234])
    assert.equal(core.attached, true)
    assert.equal(core.running, true)
    assert.equal(core.port, 41234)
    assert.equal(remote.hits.token >= 1, true, '接回时要用 endpoint.json 里的 token 换 cookie')
  } finally {
    await core.stop()
    await remote.close()
  }
})

test('SSH core：attach 之后再次断线，start() 仍然只重建隧道', async () => {
  const remote = await fakeCore()
  const backend = fakeBackend(remote.port, { endpoint: { port: 41234, token: 'tok' } })
  const core = new SshRemoteCore({ connection: CONNECTION, version: '0.3.0', backend })

  try {
    await core.start()
    // 模拟又断了一次：隧道关了、本机地址没了、手里还留着 cookie
    core.tunnel.closed = true
    core.baseUrl = `http://127.0.0.1:${await deadPort()}`
    core.lastOkAt = 0 // 真断开时中间总隔了几秒，探活窗口要过期
    await core.start()
    assert.equal(backend.calls.stream, 0, '断线重连不该新起 core')
    assert.equal(backend.calls.openTunnel.length, 2, '每次断线各重建一次隧道')
  } finally {
    await core.stop()
    await remote.close()
  }
})
