/**
 * SSH 隧道跨断线：底层 SSH 断开重连后本地隧道端口不变，已经打开的页面靠自己的重连原地恢复。
 * 用 ssh2 自带的 Server 在本机起一个最小 SSH 主机，把 direct-tcpip 转给一个真的 HTTP 服务。
 */
import assert from 'node:assert/strict'
import { createServer as createHttpServer, request as httpRequest } from 'node:http'
import { connect as connectNet } from 'node:net'
import test from 'node:test'

const { createSshBackend } = await import('../src/ssh.js')

let ssh2 = null
try {
  ssh2 = (await import('ssh2')).default
} catch (error) {
  if (error?.code !== 'ERR_MODULE_NOT_FOUND') throw error
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve(server.address().port))
  })
}

function get(port, path = '/', timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method: 'GET', timeout: timeoutMs }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('timeout', () => req.destroy(new Error('request timeout')))
    req.on('error', reject)
    req.end()
  })
}

test('SSH 隧道在底层连接断开重连后保持本地端口不变，并自动接回', async (t) => {
  if (!ssh2) {
    t.skip('缺少测试依赖 ssh2，请先在仓库根目录运行 npm ci --ignore-scripts')
    return
  }

  const target = createHttpServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('ok')
  })
  const targetPort = await listen(target)

  const activeClients = new Set()
  let acceptedConnections = 0
  let onClientClosed = null
  const sshServer = new ssh2.Server({
    hostKeys: [ssh2.utils.generateKeyPairSync('ed25519').private],
  }, (client) => {
    acceptedConnections += 1
    activeClients.add(client)
    client.on('error', () => {})
    client.on('close', () => {
      activeClients.delete(client)
      onClientClosed?.()
    })
    client.on('authentication', (ctx) => {
      if (ctx.method === 'password' && ctx.username === 'u' && ctx.password === 'p') ctx.accept()
      else ctx.reject()
    })
    client.on('ready', () => {
      client.on('tcpip', (accept) => {
        const channel = accept()
        const upstream = connectNet({ host: '127.0.0.1', port: targetPort })
        upstream.once('connect', () => {
          channel.pipe(upstream).pipe(channel)
        })
        upstream.on('error', () => { try { channel.close() } catch { /* 已关闭 */ } })
        channel.on('error', () => {})
        channel.on('close', () => upstream.destroy())
        upstream.on('close', () => { try { channel.close() } catch { /* 已关闭 */ } })
      })
    })
  })
  const sshPort = await listen(sshServer)

  const backend = createSshBackend({
    id: 'ssh-tunnel-test', kind: 'ssh', host: '127.0.0.1', port: sshPort,
    username: 'u', authType: 'password',
  }, { password: 'p' })

  try {
    const tunnel = await backend.openTunnel(targetPort)
    const first = await get(tunnel.port)
    assert.equal(first.status, 200)
    assert.equal(first.text, 'ok')

    // 服务端主动断掉这次 SSH 连接，模拟锁屏后网络/连接被系统掐断。
    for (const client of [...activeClients]) client.end()
    await new Promise((resolve) => {
      if (activeClients.size === 0) resolve()
      else {
        onClientClosed = resolve
        setTimeout(resolve, 2000).unref?.()
      }
    })

    // 页面自己的重连会继续打同一个本地端口：等 backend 发现连接已关并重连后应恢复。
    const deadline = Date.now() + 5000
    let lastError = null
    let recovered = null
    while (Date.now() < deadline) {
      try {
        recovered = await get(tunnel.port)
        break
      } catch (error) {
        lastError = error
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
    }
    assert.ok(recovered, `同一本地端口应能自动恢复：${lastError?.message || '没有响应'}`)
    assert.equal(recovered.status, 200)
    assert.equal(recovered.text, 'ok')
    assert.ok(acceptedConnections >= 2, `应重新建立 SSH 连接（实际 ${acceptedConnections} 次）`)
    const again = await backend.openTunnel(targetPort)
    assert.equal(again, tunnel, '断线重连后仍应是同一条隧道、同一个本地端口')
    assert.equal(again.port, tunnel.port)
  } finally {
    backend.dispose()
    for (const client of [...activeClients]) { try { client.end() } catch { /* 已关闭 */ } }
    await new Promise((resolve) => { try { sshServer.close(resolve) } catch { resolve() } })
    await new Promise((resolve) => { target.closeAllConnections?.(); target.close(resolve) })
  }
})
