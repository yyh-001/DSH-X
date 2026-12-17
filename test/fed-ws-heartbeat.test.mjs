import { test } from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { computeWsAccept, connectWebSocket, encodeWsFrame } from '../src/services/fed-ws.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(predicate, timeoutMs) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return true
    await sleep(20)
  }
  return predicate()
}

test('WebSocket 心跳：对端仍在发数据时，被大数据排队的 PONG 不会把连接判死；静默后才判死', async () => {
  const sockets = new Set()
  let ticker = null
  let stopTicker = null

  const server = net.createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => {})
    let head = ''
    const onData = (chunk) => {
      head += chunk.toString('latin1')
      if (!head.includes('\r\n\r\n')) return
      socket.off('data', onData)
      socket.on('data', () => {}) // 丢弃客户端的 PING 帧：本用例模拟 PONG 被排在数据帧后面，迟迟不到
      const key = /sec-websocket-key:\s*(\S+)/i.exec(head)?.[1] || ''
      socket.write([
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${computeWsAccept(key)}`,
        '',
        '',
      ].join('\r\n'))
      if (ticker) clearInterval(ticker)
      ticker = setInterval(() => {
        if (!socket.destroyed) socket.write(encodeWsFrame(0x1, 'tick'))
      }, 25)
      stopTicker = setTimeout(() => {
        if (ticker) { clearInterval(ticker); ticker = null }
      }, 700)
      stopTicker.unref?.()
    }
    socket.on('data', onData)
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  let ws
  try {
    ws = await connectWebSocket(`ws://127.0.0.1:${server.address().port}/`, {
      timeoutMs: 2000,
      pingIntervalMs: 60,
      pongTimeoutMs: 180,
    })
    let closed = null
    let messages = 0
    ws.onMessage((msg, isBinary) => { if (!isBinary && msg === 'tick') messages += 1 })
    ws.onClose((info) => { closed = info })

    // 连续 700ms 只下发数据、从不回 PONG：每次 ping 的 180ms 等待都被后续数据帧解除。
    await sleep(500)
    assert.equal(closed, null, '数据帧还在到达时不应因 PONG 未到而关闭连接')
    assert.ok(messages >= 8, `应当确实收到了持续下发的数据帧（实际 ${messages}）`)

    // 数据停发后，确认原来的死链检测没有被废掉：下一次 ping 等不到任何入站数据就按 pong_timeout 关闭。
    const didClose = await waitFor(() => closed !== null, 2500)
    assert.equal(didClose, true, '对端完全静默后应触发 pong_timeout')
    assert.equal(closed.reason, 'pong_timeout')
  } finally {
    if (ticker) clearInterval(ticker)
    if (stopTicker) clearTimeout(stopTicker)
    try { ws?.close(1000, 'test_done') } catch { /* 已关 */ }
    for (const socket of sockets) socket.destroy()
    await new Promise((resolve) => server.close(resolve))
  }
})
