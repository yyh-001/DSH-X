/**
 * 多端互通中转重连回归：设备重连/旧连接被替换后，迟到的 left 不得把仍在线的新连接拆下线，
 * 远端实例回环代理在重连瞬间也不得返回 502/随后 503。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFederationController, decodeUserCode, deriveRelayRoomId } from '../src/services/federation.js'
import { acceptWebSocket, connectWebSocket } from '../src/services/fed-ws.js'
import { startRelayServer } from '../relay/node-relay.mjs'
import { FedRoom } from '../relay/cf-worker/src/index.js'

function makeDir(tag) {
  return mkdtempSync(join(tmpdir(), `dshx-fed-relay-${tag}-`))
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(predicate, { timeoutMs = 6000, intervalMs = 30 } = {}) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    try {
      const value = await predicate()
      if (value) return value
    } catch { /* 继续等 */ }
    await sleep(intervalMs)
  }
  throw new Error('等待条件超时')
}

function makeController(dir, overrides = {}) {
  return createFederationController({
    appDir: dir,
    getHostInfo: () => ({ hostName: 'Test-Box', version: '0.3.1-test' }),
    getInstances: () => [{
      key: '0.3.0-rc.4@web',
      version: '0.3.0-rc.4',
      profile: 'web',
      status: 'running',
      port: 4001,
      url: 'http://127.0.0.1:4001/?token=secret',
    }],
    getLaunches: () => [{ id: 'launch_1', name: 'DSH-X', version: '0.3.0-rc.4', profile: 'web', runningKey: '0.3.0-rc.4@web' }],
    getLogs: () => ['line-1'],
    discoveryPort: false,
    ...overrides,
  })
}

/** 可控中转：行为与正式 Relay 一致，可手动注入旧连接迟到的 left，用来稳定复现竞态。 */
function startControllableRelay({ withCid = true } = {}) {
  const rooms = new Map()
  let serial = 0
  const server = http.createServer((req, res) => {
    res.writeHead(404)
    res.end()
  })
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url || '/', 'http://relay.local')
    const roomId = /^\/room\/([0-9a-f]{16,64})$/i.exec(url.pathname)?.[1]?.toLowerCase()
    if (!roomId) {
      socket.end('HTTP/1.1 404 Not Found\r\n\r\n')
      return
    }
    const ws = acceptWebSocket(req, socket, head, { maxPayloadBytes: 1024 * 1024 })
    if (!ws) return
    let room = rooms.get(roomId)
    if (!room) {
      room = new Map()
      rooms.set(roomId, room)
    }
    const self = { ws, id: '', cid: `conn_${++serial}` }
    const messageOf = (raw) => {
      try { return JSON.parse(raw) } catch { return null }
    }
    const sendTo = (entry, msg) => {
      try { entry.ws.sendText(JSON.stringify(msg)) } catch { /* ignore */ }
    }
    const broadcast = (msg, except) => {
      for (const entry of room.values()) {
        if (entry === except) continue
        sendTo(entry, msg)
      }
    }
    ws.onMessage((raw, isBinary) => {
      if (isBinary) {
        if (!self.id || !Buffer.isBuffer(raw) || raw.length < 3 || raw[0] !== 0x01) return
        const idLen = raw[1]
        if (idLen <= 0 || idLen > 64 || 2 + idLen > raw.length) return
        const to = raw.subarray(2, 2 + idLen).toString('ascii').toLowerCase()
        const target = room.get(to)
        if (!target || target === self) return
        const fromBuf = Buffer.from(self.id, 'ascii')
        const payload = raw.subarray(2 + idLen)
        const out = Buffer.allocUnsafe(2 + fromBuf.length + payload.length)
        out[0] = 0x01
        out[1] = fromBuf.length
        fromBuf.copy(out, 2)
        payload.copy(out, 2 + fromBuf.length)
        target.ws.sendBinary(out)
        return
      }
      const msg = messageOf(raw)
      if (!msg || typeof msg !== 'object') return
      if (msg.r === 'join') {
        const devId = String(msg.from || '').trim().toLowerCase()
        const prev = room.get(devId)
        self.id = devId
        room.set(devId, self)
        const details = [...room.values()]
          .filter((entry) => entry !== self)
          .map((entry) => ({
            id: entry.id,
            ready: true,
            name: '',
            ...(withCid ? { cid: entry.cid } : {}),
          }))
        sendTo(self, {
          r: 'peers',
          bin: 1,
          peers: details.map((entry) => entry.id),
          details,
        })
        broadcast({
          r: 'joined',
          from: devId,
          ready: true,
          name: '',
          ...(withCid ? { cid: self.cid } : {}),
        }, self)
        if (prev && prev !== self) {
          try { prev.ws.close(1000, 'replaced') } catch { /* ignore */ }
        }
        return
      }
      if (self.id && msg.r === 'fwd' && typeof msg.to === 'string') {
        const target = room.get(msg.to.trim().toLowerCase())
        if (target && target !== self) sendTo(target, { ...msg, from: self.id })
      }
    })
    ws.onClose(() => {
      if (self.id && room.get(self.id) === self) {
        room.delete(self.id)
        broadcast({
          r: 'left',
          from: self.id,
          ...(withCid ? { cid: self.cid } : {}),
        }, self)
        if (room.size === 0) rooms.delete(roomId)
      }
    })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      resolve({
        url: `ws://127.0.0.1:${port}`,
        rooms,
        injectLeft(roomId, fromId, { cid, toId } = {}) {
          const room = rooms.get(roomId)
          if (!room) return
          for (const entry of room.values()) {
            if (!entry.id || entry.id === fromId) continue
            if (toId && entry.id !== toId) continue
            try { entry.ws.sendText(JSON.stringify({ r: 'left', from: fromId, ...(cid ? { cid } : {}) })) } catch { /* ignore */ }
          }
        },
        currentCid(roomId, deviceId) {
          return rooms.get(roomId)?.get(deviceId)?.cid || ''
        },
        close: () => new Promise((done) => {
          for (const room of rooms.values()) {
            for (const entry of room.values()) {
              try { entry.ws.close(1000, 'shutdown') } catch { /* ignore */ }
            }
          }
          rooms.clear()
          server.close(() => done())
          server.closeAllConnections?.()
        }),
      })
    })
  })
}

test('Relay 连接标识：同设备重连先按旧 cid 通知再带新 cid 广播 joined，旧连接迟到关闭不重复通知', async () => {
  const relay = await startRelayServer({ host: '127.0.0.1', port: 0, inviteCode: 'test' })
  const bMsgs = []
  let wsA = null
  let wsA2 = null
  let wsB = null
  try {
    wsA = await connectWebSocket(`${relay.url}/room/${'a'.repeat(32)}?invite=test`)
    wsB = await connectWebSocket(`${relay.url}/room/${'a'.repeat(32)}?invite=test`)
    wsB.onMessage((raw) => { if (typeof raw === 'string') bMsgs.push(JSON.parse(raw)) })
    wsB.sendText(JSON.stringify({ r: 'join', from: 'fdev_bbbbbbbbbbbb' }))
    await waitFor(() => bMsgs.some((msg) => msg.r === 'peers'))
    wsA.sendText(JSON.stringify({ r: 'join', from: 'fdev_aaaaaaaaaaaa' }))
    await waitFor(() => bMsgs.some((msg) => msg.r === 'joined' && msg.from === 'fdev_aaaaaaaaaaaa'))
    const joined1 = bMsgs.find((msg) => msg.r === 'joined' && msg.from === 'fdev_aaaaaaaaaaaa')
    assert.match(joined1.cid, /^[0-9a-f]{16}$/)

    // 同设备新连接替换旧连接：先按旧 cid 发 left 再发带新 cid 的 joined，旧连接随后关闭不再重复广播
    wsA2 = await connectWebSocket(`${relay.url}/room/${'a'.repeat(32)}?invite=test`)
    const before = bMsgs.length
    wsA2.sendText(JSON.stringify({ r: 'join', from: 'fdev_aaaaaaaaaaaa' }))
    await waitFor(() => bMsgs.filter((msg) => msg.r === 'joined' && msg.from === 'fdev_aaaaaaaaaaaa').length === 2)
    await sleep(120)
    const replaceMsgs = bMsgs.slice(before).filter((msg) => msg.from === 'fdev_aaaaaaaaaaaa')
    const leftOld = replaceMsgs.find((msg) => msg.r === 'left')
    const joined2 = replaceMsgs.find((msg) => msg.r === 'joined')
    assert.ok(leftOld && joined2, '替换旧连接应依次发出 old left 与 new joined')
    assert.equal(leftOld.cid, joined1.cid)
    assert.notEqual(joined2.cid, joined1.cid)
    assert.ok(replaceMsgs.indexOf(leftOld) < replaceMsgs.indexOf(joined2))
    assert.equal(replaceMsgs.filter((msg) => msg.r === 'left').length, 1, '旧连接迟到关闭不能再发 left')

    // 当前连接真的离开：left 必须带当前连接的 cid，客户端可据此与旧连接区分
    wsA2.close()
    await waitFor(() => bMsgs.some((msg) => msg.r === 'left' && msg.from === 'fdev_aaaaaaaaaaaa' && msg.cid === joined2.cid))
    const left = bMsgs.find((msg) => msg.r === 'left' && msg.from === 'fdev_aaaaaaaaaaaa' && msg.cid === joined2.cid)
    assert.equal(left.cid, joined2.cid)
  } finally {
    try { wsA?.close() } catch { /* ignore */ }
    try { wsA2?.close() } catch { /* ignore */ }
    try { wsB?.close() } catch { /* ignore */ }
    await relay.close()
  }
})

test('Cloudflare Relay：替换旧 socket 按 old left -> new joined 广播，旧 socket 迟到 close 不重复通知', async () => {
  const sent = []
  const makeSocket = (label) => {
    const socket = {
      label,
      attachment: { deviceId: '', ready: false, name: '', maxPeers: 8 },
      serializeAttachment(value) { this.attachment = JSON.parse(JSON.stringify(value)) },
      deserializeAttachment() { return this.attachment },
      send(payload) {
        const text = typeof payload === 'string' ? payload : new TextDecoder().decode(payload)
        sent.push({ to: label, msg: JSON.parse(text) })
      },
      close() {},
    }
    return socket
  }
  const sockets = []
  const ctx = {
    getWebSockets: () => sockets,
    acceptWebSocket: () => {},
  }
  const room = new FedRoom(ctx, {})
  const peerB = makeSocket('B')
  const oldA = makeSocket('oldA')
  const newA = makeSocket('newA')
  sockets.push(peerB, oldA, newA)

  await room.webSocketMessage(peerB, JSON.stringify({ r: 'join', from: 'fdev_bbbbbbbbbbbb', ready: true, name: 'B' }))
  await room.webSocketMessage(oldA, JSON.stringify({ r: 'join', from: 'fdev_aaaaaaaaaaaa', ready: true, name: 'A' }))
  const joinedOld = sent.find((item) => item.to === 'B' && item.msg.r === 'joined' && item.msg.from === 'fdev_aaaaaaaaaaaa')
  assert.ok(joinedOld?.msg.cid, 'joined 应携带连接 cid')

  sent.length = 0
  await room.webSocketMessage(newA, JSON.stringify({ r: 'join', from: 'fdev_aaaaaaaaaaaa', ready: true, name: 'A' }))
  const replaceMsgs = sent.filter((item) => item.to === 'B' && item.msg.from === 'fdev_aaaaaaaaaaaa')
  const leftOld = replaceMsgs.find((item) => item.msg.r === 'left')
  const joinedNew = replaceMsgs.find((item) => item.msg.r === 'joined')
  assert.ok(leftOld && joinedNew, '替换旧连接应先发 old left 再发 new joined')
  assert.equal(leftOld.msg.cid, joinedOld.msg.cid)
  assert.notEqual(joinedNew.msg.cid, joinedOld.msg.cid)
  assert.ok(replaceMsgs.indexOf(leftOld) < replaceMsgs.indexOf(joinedNew))

  sent.length = 0
  await room.webSocketClose(oldA)
  sockets.splice(sockets.indexOf(oldA), 1)
  assert.equal(sent.filter((item) => item.msg.r === 'left' && item.msg.from === 'fdev_aaaaaaaaaaaa').length, 0, '旧连接迟到 close 不能重复广播 left')

  await room.webSocketClose(newA)
  const left = sent.find((item) => item.msg.r === 'left' && item.msg.from === 'fdev_aaaaaaaaaaaa')
  assert.ok(left, '当前连接关闭应广播 left')
  assert.equal(left.msg.cid, joinedNew.msg.cid)
})

test('远端实例桥接：旧连接迟到的 left 不再打断页面请求，也不把设备变成离线', async () => {
  const dirHost = makeDir('host')
  const dirClient = makeDir('client')
  const relay = await startControllableRelay({ withCid: true })
  // 模拟响应有点慢的 dsh 实例：left 落在「已打开流、响应尚未回来」的窗口里
  const dsh = http.createServer((req, res) => {
    setTimeout(() => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end('<html>remote-ok</html>')
    }, 120)
  })
  const dshPort = await new Promise((resolve) => dsh.listen(0, '127.0.0.1', () => resolve(dsh.address().port)))
  const host = makeController(dirHost, {
    getInstances: () => [{
      key: '0.3.0-rc.4@web',
      version: '0.3.0-rc.4',
      profile: 'web',
      status: 'running',
      port: dshPort,
      url: `http://127.0.0.1:${dshPort}/?token=secret`,
    }],
  })
  const client = makeController(dirClient)
  try {
    const hostView = host.enable()
    const clientView = client.join({ code: hostView.code })
    host.setRelayConfig({ relayUrl: relay.url, relayInvite: 'x' })
    client.setRelayConfig({ relayUrl: relay.url, relayInvite: 'x' })
    await waitFor(async () => {
      const ov = await client.getOverview()
      return ov.devices.some((d) => d.deviceId === hostView.deviceId && d.online && d.transport === 'relay')
    })

    const opened = await client.peerOpen(hostView.deviceId, '0.3.0-rc.4@web')
    assert.match(opened.url, /^http:\/\/127\.0\.0\.1:\d+\/$/)

    const { userId, secret } = decodeUserCode(hostView.code)
    const roomId = deriveRelayRoomId({ userId, secret })
    const currentCid = relay.currentCid(roomId, hostView.deviceId)
    assert.ok(currentCid)

    // 模拟对端旧连接被替换后迟到的 left：旧 cid 不应该被当成当前连接离开
    const pending = fetch(opened.url)
    await sleep(30)
    relay.injectLeft(roomId, hostView.deviceId, { cid: 'stale_old_connection_cid', toId: clientView.deviceId })
    const res = await pending
    assert.equal(res.status, 200)
    assert.equal(await res.text(), '<html>remote-ok</html>')
    assert.equal((await client.getOverview()).devices[0]?.online, true)

    // 当前连接真的离开时仍必须立刻下线
    relay.injectLeft(roomId, hostView.deviceId, { cid: currentCid, toId: clientView.deviceId })
    await waitFor(async () => (await client.getOverview()).devices[0]?.online === false)
  } finally {
    client.stop()
    host.stop()
    await relay.close()
    await new Promise((resolve) => {
      dsh.closeAllConnections?.()
      dsh.close(resolve)
    })
    rmSync(dirHost, { recursive: true, force: true })
    rmSync(dirClient, { recursive: true, force: true })
  }
})

test('兼容旧版 Relay（left 不带 cid）：迟到 left 先探测链路存活，真离开仍会下线', async () => {
  const dirHost = makeDir('legacy-host')
  const dirClient = makeDir('legacy-client')
  const relay = await startControllableRelay({ withCid: false })
  const host = makeController(dirHost)
  const client = makeController(dirClient)
  try {
    const hostView = host.enable()
    const clientView = client.join({ code: hostView.code })
    host.setRelayConfig({ relayUrl: relay.url, relayInvite: 'x' })
    client.setRelayConfig({ relayUrl: relay.url, relayInvite: 'x' })
    await waitFor(async () => {
      const ov = await client.getOverview()
      return ov.devices.some((d) => d.deviceId === hostView.deviceId && d.online && d.transport === 'relay')
    })
    const { userId, secret } = decodeUserCode(hostView.code)
    const roomId = deriveRelayRoomId({ userId, secret })

    // 对端仍在线，只是旧连接迟到 left（无 cid）：探测 RPC 应确认通道还活着，不能掉线
    relay.injectLeft(roomId, hostView.deviceId, { toId: clientView.deviceId })
    await sleep(300)
    assert.equal((await client.getOverview()).devices[0]?.online, true)

    // 对端立即重启重连（旧连接 left 还在探测中，新连接已经发来 hello）：旧通道应被新握手替换而不是卡死
    host.stop()
    host.start()
    await waitFor(async () => {
      const clientOv = await client.getOverview()
      const hostOv = await host.getOverview()
      return clientOv.devices.some((d) => d.deviceId === hostView.deviceId && d.online && d.transport === 'relay')
        && hostOv.devices.some((d) => d.deviceId === clientView.deviceId && d.online && d.transport === 'relay')
    }, { timeoutMs: 5000 })

    // 对端真的停止后，relay 发出的 left（无 cid）经探测超时最终仍要判离线
    host.stop()
    await waitFor(async () => (await client.getOverview()).devices[0]?.online === false, { timeoutMs: 4000 })
  } finally {
    client.stop()
    host.stop()
    await relay.close()
    rmSync(dirHost, { recursive: true, force: true })
    rmSync(dirClient, { recursive: true, force: true })
  }
})
