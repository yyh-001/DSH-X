import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { brotliDecompressSync, gunzipSync, gzipSync } from 'node:zlib'

import { createRemoteAccessController } from '../src/remote-access.js'
import {
  COMPRESS_MIN_BYTES,
  PILL_SCRIPT_TAG,
  appendVaryHeader,
  isCompressibleContentType,
  negotiateEncoding,
  startRemoteGateway,
} from '../src/remote-gateway.js'
import { safeRemoteAccess } from '../src/settings.js'

const PUBLIC_DIR = fileURLToPath(new URL('../src/public', import.meta.url))

function rawHttp(port, { method = 'GET', path = '/', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path,
      agent: false,
      headers: { host: `127.0.0.1:${port}`, ...headers },
    }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => {
        const buffer = Buffer.concat(chunks)
        resolve({
          status: res.statusCode,
          headers: res.headers,
          buffer,
          body: buffer.toString('utf8'),
        })
      })
    })
    req.on('error', reject)
    if (body !== null) req.write(body)
    req.end()
  })
}

function openRawWs(port, { path = '/api/remote.mux', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      const allHeaders = {
        Host: `127.0.0.1:${port}`,
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        ...headers,
      }
      let head = `GET ${path} HTTP/1.1\r\n`
      for (const [k, v] of Object.entries(allHeaders)) {
        head += `${k}: ${v}\r\n`
      }
      socket.write(`${head}\r\n`)
    })
    let buf = ''
    let settled = false
    const onData = (chunk) => {
      buf += chunk.toString('utf8')
      const idx = buf.indexOf('\r\n\r\n')
      if (idx === -1) return
      socket.off('data', onData)
      settled = true
      const status = Number(buf.slice(0, buf.indexOf('\r\n')).split(' ')[1] || 0)
      resolve({ socket, status, rest: buf.slice(idx + 4) })
    }
    socket.on('data', onData)
    socket.on('error', (err) => { if (!settled) reject(err) })
  })
}

test('negotiateEncoding / isCompressibleContentType / appendVaryHeader 单元测试', () => {
  assert.equal(COMPRESS_MIN_BYTES, 1024)

  // Accept-Encoding 协商：br 优先、gzip 次之、q=0 拒绝、非法 q 容错与通配符
  assert.equal(negotiateEncoding(undefined), 'identity')
  assert.equal(negotiateEncoding(''), 'identity')
  assert.equal(negotiateEncoding('   '), 'identity')
  assert.equal(negotiateEncoding('gzip, deflate, br'), 'br')
  assert.equal(negotiateEncoding('gzip, deflate, br, zstd'), 'br')
  assert.equal(negotiateEncoding('BR, GZIP'), 'br')
  assert.equal(negotiateEncoding('gzip, deflate'), 'gzip')
  assert.equal(negotiateEncoding('x-gzip'), 'gzip')
  assert.equal(negotiateEncoding('deflate, identity'), 'identity')
  assert.equal(negotiateEncoding('br;q=0, gzip'), 'gzip')
  assert.equal(negotiateEncoding('br;q=0.0, gzip;q=0.5'), 'gzip')
  assert.equal(negotiateEncoding('br;q=0, gzip;q=0'), 'identity')
  assert.equal(negotiateEncoding('gzip;q=0'), 'identity')
  assert.equal(negotiateEncoding('br;q=0.5, gzip;q=1.0'), 'gzip')
  assert.equal(negotiateEncoding('br;q=0.5, gzip;q=0.5'), 'br')
  assert.equal(negotiateEncoding('br;q=0.8, gzip;q=0.4'), 'br')
  assert.equal(negotiateEncoding('br;q=0, *'), 'gzip')
  assert.equal(negotiateEncoding('*;q=0'), 'identity')
  assert.equal(negotiateEncoding('*'), 'br')
  assert.equal(negotiateEncoding('br;q=bogus, gzip'), 'gzip')
  assert.equal(negotiateEncoding('br;q=-1, gzip'), 'gzip')
  assert.equal(negotiateEncoding('br;q=2, gzip'), 'gzip')
  assert.equal(negotiateEncoding(['gzip', 'br']), 'br')

  // 可压缩 MIME 判定（严格排除 SSE text/event-stream 与二进制格式）
  assert.equal(isCompressibleContentType('text/html; charset=utf-8'), true)
  assert.equal(isCompressibleContentType('text/css; charset=utf-8'), true)
  assert.equal(isCompressibleContentType('text/plain'), true)
  assert.equal(isCompressibleContentType('text/javascript; charset=utf-8'), true)
  assert.equal(isCompressibleContentType('application/javascript'), true)
  assert.equal(isCompressibleContentType('application/json; charset=utf-8'), true)
  assert.equal(isCompressibleContentType('application/manifest+json; charset=utf-8'), true)
  assert.equal(isCompressibleContentType('image/svg+xml'), true)
  assert.equal(isCompressibleContentType('text/event-stream'), false)
  assert.equal(isCompressibleContentType('text/event-stream; charset=utf-8'), false)
  assert.equal(isCompressibleContentType('image/png'), false)
  assert.equal(isCompressibleContentType('image/webp'), false)
  assert.equal(isCompressibleContentType('application/octet-stream'), false)
  assert.equal(isCompressibleContentType(''), false)
  assert.equal(isCompressibleContentType(undefined), false)

  // Vary 合并与去重
  assert.equal(appendVaryHeader(undefined), 'Accept-Encoding')
  assert.equal(appendVaryHeader('Origin'), 'Origin, Accept-Encoding')
  assert.equal(appendVaryHeader('Accept-Encoding, Origin'), 'Accept-Encoding, Origin')
  assert.equal(appendVaryHeader('accept-encoding'), 'accept-encoding')
  assert.equal(appendVaryHeader('*'), '*')
  assert.equal(appendVaryHeader(['Origin', 'User-Agent']), 'Origin, User-Agent, Accept-Encoding')
})

test('remote-gateway 代理压缩：胶囊注入 HTML、缓冲/流式 JSON 与 JS、小包跳过、SSE 零缓冲与各类豁免', async () => {
  const seen = []
  const largeHtmlBody = `<!doctype html><html><head><title>Big DSH</title></head><body><main>${'DSH-X mobile compression test block. '.repeat(120)}</main></body></html>`
  const smallHtmlBody = '<!doctype html><html><body><p>tiny html</p></body></html>'
  const largeJsonPayload = { ok: true, items: Array.from({ length: 80 }, (_, i) => ({ id: i, text: `session-item-${i}-payload` })) }
  const largeJsonText = JSON.stringify(largeJsonPayload)
  const smallJsonText = JSON.stringify({ ok: true, small: true })
  const largeJsText = `export const bundle = [${Array.from({ length: 120 }, (_, i) => `"module_entry_${i}"`).join(',')}];\n`
  const largeSvgText = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">${'<circle cx="50" cy="50" r="10"/>'.repeat(60)}</svg>`
  const binaryPng = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.alloc(4096, 0x42)])
  const preEncodedText = JSON.stringify({ preCompressed: true, data: 'already-gzipped-'.repeat(120) })
  const preEncodedGzip = gzipSync(Buffer.from(preEncodedText, 'utf8'))

  let releaseSecondSseChunk = null
  const upgradedSockets = new Set()

  const upstream = http.createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, headers: { ...req.headers } })
    const url = new URL(req.url, 'http://127.0.0.1')

    if (url.pathname === '/big.html') {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-length': String(Buffer.byteLength(largeHtmlBody)),
        vary: 'Origin',
        etag: '"upstream-html"',
      })
      res.end(req.method === 'HEAD' ? undefined : largeHtmlBody)
      return
    }

    if (url.pathname === '/small.html') {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-length': String(Buffer.byteLength(smallHtmlBody)),
      })
      res.end(req.method === 'HEAD' ? undefined : smallHtmlBody)
      return
    }

    if (url.pathname === '/api/big-buffered.json') {
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': String(Buffer.byteLength(largeJsonText)),
        vary: 'Origin',
        etag: '"json-v1"',
      })
      res.end(req.method === 'HEAD' ? undefined : largeJsonText)
      return
    }

    if (url.pathname === '/api/small.json') {
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': String(Buffer.byteLength(smallJsonText)),
      })
      res.end(smallJsonText)
      return
    }

    if (url.pathname === '/api/small-chunked.json') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
      res.write('{"ok":true,')
      setTimeout(() => res.end('"chunked":"small"}'), 10)
      return
    }

    if (url.pathname === '/api/big-single-chunk.json') {
      // 无 Content-Length 且单包立即写完：验证 1024B 探针切流式压缩不会丢尾包或挂起
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
      res.end(largeJsonText)
      return
    }

    if (url.pathname === '/assets/huge-stream.txt') {
      // 超过 1 MiB 已知体积：直接走流式压缩路径
      const huge = 'DSH-X large streaming text payload line.\n'.repeat(30_000)
      res.writeHead(200, {
        'content-type': 'text/plain; charset=utf-8',
        'content-length': String(Buffer.byteLength(huge)),
      })
      res.end(huge)
      return
    }

    if (url.pathname === '/assets/chunked.js') {
      res.writeHead(200, {
        'content-type': 'text/javascript; charset=utf-8',
        vary: 'Accept-Language',
      })
      const mid = Math.floor(largeJsText.length / 2)
      res.write(largeJsText.slice(0, mid))
      setTimeout(() => res.end(largeJsText.slice(mid)), 15)
      return
    }

    if (url.pathname === '/assets/bundle.js') {
      res.writeHead(200, {
        'content-type': 'application/javascript; charset=utf-8',
        'content-length': String(Buffer.byteLength(largeJsText)),
      })
      res.end(req.method === 'HEAD' ? undefined : largeJsText)
      return
    }

    if (url.pathname === '/assets/icon.svg') {
      res.writeHead(200, {
        'content-type': 'image/svg+xml',
        'content-length': String(Buffer.byteLength(largeSvgText)),
      })
      res.end(largeSvgText)
      return
    }

    if (url.pathname === '/assets/photo.png') {
      res.writeHead(200, {
        'content-type': 'image/png',
        'content-length': String(binaryPng.byteLength),
      })
      res.end(binaryPng)
      return
    }

    if (url.pathname === '/api/pre-encoded') {
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'content-encoding': 'gzip',
        'content-length': String(preEncodedGzip.byteLength),
      })
      res.end(preEncodedGzip)
      return
    }

    if (url.pathname === '/api/no-content') {
      res.writeHead(204, { 'content-type': 'application/json' }).end()
      return
    }

    if (url.pathname === '/api/not-modified') {
      res.writeHead(304, { etag: 'W/"unchanged"' }).end()
      return
    }

    if (url.pathname === '/api/events') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
      })
      // 故意超过 1024 字节，验证 SSE 即使体积超阈值也绝不缓冲或压缩
      res.write(`event: ping\ndata: ${'x'.repeat(1500)}\n\n`)
      releaseSecondSseChunk = () => {
        if (!res.writableEnded) {
          res.write('event: done\ndata: ok\n\n')
          res.end()
        }
      }
      return
    }

    res.writeHead(404).end('not found')
  })

  upstream.on('upgrade', (_req, socket) => {
    upgradedSockets.add(socket)
    socket.once('close', () => upgradedSockets.delete(socket))
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
    socket.on('data', (chunk) => socket.write(`echo:${chunk.toString('utf8')}`))
    socket.on('error', () => {})
  })

  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve))
  const upPort = upstream.address().port

  const gw = await startRemoteGateway({
    host: '127.0.0.1',
    port: 0,
    authenticateRequest: () => ({ deviceId: 'dev_comp', source: 'cookie' }),
    resolveInstance: () => ({ key: 'A', port: upPort }),
    listRunningInstances: () => [{ key: 'A', port: upPort }],
  })

  try {
    // 1. 胶囊注入 HTML：保留客户端 Accept-Encoding，上游仍收到 identity，返回客户端 br 压缩并含胶囊脚本
    const htmlBr = await rawHttp(gw.port, {
      path: '/big.html',
      headers: { accept: 'text/html', 'accept-encoding': 'gzip, deflate, br' },
    })
    assert.equal(htmlBr.status, 200)
    assert.equal(seen.at(-1).headers['accept-encoding'], 'identity', '为胶囊注入发往上游必须保持 identity')
    assert.equal(htmlBr.headers['content-encoding'], 'br')
    assert.match(String(htmlBr.headers.vary), /Origin/i)
    assert.match(String(htmlBr.headers.vary), /Accept-Encoding/i)
    assert.equal(Number(htmlBr.headers['content-length']), htmlBr.buffer.byteLength)
    assert.ok(htmlBr.buffer.byteLength < Buffer.byteLength(largeHtmlBody) * 0.5)
    const htmlBrDecoded = brotliDecompressSync(htmlBr.buffer).toString('utf8')
    assert.ok(htmlBrDecoded.includes(`${PILL_SCRIPT_TAG}</body>`))
    assert.ok(htmlBrDecoded.includes('DSH-X mobile compression test block.'))

    // 2. 胶囊注入 HTML：br;q=0 拒绝 br，回退 gzip
    const htmlGzip = await rawHttp(gw.port, {
      path: '/big.html',
      headers: { accept: 'text/html', 'accept-encoding': 'br;q=0, gzip;q=0.9' },
    })
    assert.equal(htmlGzip.status, 200)
    assert.equal(htmlGzip.headers['content-encoding'], 'gzip')
    assert.equal(Number(htmlGzip.headers['content-length']), htmlGzip.buffer.byteLength)
    const htmlGzipDecoded = gunzipSync(htmlGzip.buffer).toString('utf8')
    assert.ok(htmlGzipDecoded.includes(`${PILL_SCRIPT_TAG}</body>`))

    // 3. 胶囊注入 HTML：br;q=0, gzip;q=0 退回 identity，仍保留 Vary 与准确 Content-Length
    const htmlIdentity = await rawHttp(gw.port, {
      path: '/big.html',
      headers: { accept: 'text/html', 'accept-encoding': 'br;q=0, gzip;q=0' },
    })
    assert.equal(htmlIdentity.status, 200)
    assert.equal(htmlIdentity.headers['content-encoding'], undefined)
    assert.match(String(htmlIdentity.headers.vary), /Accept-Encoding/i)
    assert.equal(Number(htmlIdentity.headers['content-length']), htmlIdentity.buffer.byteLength)
    assert.ok(htmlIdentity.body.includes(`${PILL_SCRIPT_TAG}</body>`))

    // 4. 小 HTML (< 1024 B) 跳过压缩但仍注入胶囊脚本
    const htmlSmall = await rawHttp(gw.port, {
      path: '/small.html',
      headers: { accept: 'text/html', 'accept-encoding': 'br, gzip' },
    })
    assert.equal(htmlSmall.status, 200)
    assert.equal(htmlSmall.headers['content-encoding'], undefined)
    assert.equal(Number(htmlSmall.headers['content-length']), htmlSmall.buffer.byteLength)
    assert.ok(htmlSmall.body.includes(`${PILL_SCRIPT_TAG}</body>`))

    // 5. 代理缓冲 JSON（已知 Content-Length >= 1024 B）：br / gzip 压缩 + Vary 保留 + 弱化强 ETag
    const jsonBr = await rawHttp(gw.port, {
      path: '/api/big-buffered.json',
      headers: { 'accept-encoding': 'gzip, br' },
    })
    assert.equal(jsonBr.status, 200)
    assert.equal(jsonBr.headers['content-encoding'], 'br')
    assert.match(String(jsonBr.headers.vary), /Origin/i)
    assert.match(String(jsonBr.headers.vary), /Accept-Encoding/i)
    assert.equal(jsonBr.headers.etag, 'W/"json-v1"')
    assert.equal(Number(jsonBr.headers['content-length']), jsonBr.buffer.byteLength)
    assert.deepEqual(JSON.parse(brotliDecompressSync(jsonBr.buffer).toString('utf8')), largeJsonPayload)

    // 6. 代理缓冲 JS & SVG
    const jsGzip = await rawHttp(gw.port, {
      path: '/assets/bundle.js',
      headers: { 'accept-encoding': 'gzip' },
    })
    assert.equal(jsGzip.status, 200)
    assert.equal(jsGzip.headers['content-encoding'], 'gzip')
    assert.equal(Number(jsGzip.headers['content-length']), jsGzip.buffer.byteLength)
    assert.equal(gunzipSync(jsGzip.buffer).toString('utf8'), largeJsText)

    const svgBr = await rawHttp(gw.port, {
      path: '/assets/icon.svg',
      headers: { 'accept-encoding': 'br' },
    })
    assert.equal(svgBr.status, 200)
    assert.equal(svgBr.headers['content-encoding'], 'br')
    assert.equal(brotliDecompressSync(svgBr.buffer).toString('utf8'), largeSvgText)

    // 7. 代理流式 chunked JS（无 Content-Length，分片抵达 >= 1024 B）：流式压缩且无过期 Content-Length
    const chunkedJs = await rawHttp(gw.port, {
      path: '/assets/chunked.js',
      headers: { 'accept-encoding': 'br, gzip' },
    })
    assert.equal(chunkedJs.status, 200)
    assert.equal(chunkedJs.headers['content-encoding'], 'br')
    assert.equal(chunkedJs.headers['content-length'], undefined, '流式压缩不得带过期 Content-Length')
    assert.match(String(chunkedJs.headers.vary), /Accept-Language/i)
    assert.match(String(chunkedJs.headers.vary), /Accept-Encoding/i)
    assert.equal(brotliDecompressSync(chunkedJs.buffer).toString('utf8'), largeJsText)

    // 7b. 单包 chunked JSON（无 Content-Length）与 > 1 MiB 已知体积流式压缩
    const singleChunkBr = await rawHttp(gw.port, {
      path: '/api/big-single-chunk.json',
      headers: { 'accept-encoding': 'br' },
    })
    assert.equal(singleChunkBr.status, 200)
    assert.equal(singleChunkBr.headers['content-encoding'], 'br')
    assert.equal(singleChunkBr.headers['content-length'], undefined)
    assert.deepEqual(JSON.parse(brotliDecompressSync(singleChunkBr.buffer).toString('utf8')), largeJsonPayload)

    const hugeStreamRes = await rawHttp(gw.port, {
      path: '/assets/huge-stream.txt',
      headers: { 'accept-encoding': 'gzip' },
    })
    assert.equal(hugeStreamRes.status, 200)
    assert.equal(hugeStreamRes.headers['content-encoding'], 'gzip')
    assert.equal(hugeStreamRes.headers['content-length'], undefined)
    assert.match(String(hugeStreamRes.headers.vary), /Accept-Encoding/i)
    const hugeDecoded = gunzipSync(hugeStreamRes.buffer).toString('utf8')
    assert.equal(hugeDecoded.length, 'DSH-X large streaming text payload line.\n'.length * 30_000)
    assert.ok(hugeStreamRes.buffer.byteLength < hugeDecoded.length * 0.05)

    // 8. 小包跳过（< 1024 B，包括已知长度与 chunked）
    const smallJson = await rawHttp(gw.port, {
      path: '/api/small.json',
      headers: { 'accept-encoding': 'br, gzip' },
    })
    assert.equal(smallJson.status, 200)
    assert.equal(smallJson.headers['content-encoding'], undefined)
    assert.equal(smallJson.body, smallJsonText)

    const smallChunked = await rawHttp(gw.port, {
      path: '/api/small-chunked.json',
      headers: { 'accept-encoding': 'br, gzip' },
    })
    assert.equal(smallChunked.status, 200)
    assert.equal(smallChunked.headers['content-encoding'], undefined)
    assert.equal(Number(smallChunked.headers['content-length']), smallChunked.buffer.byteLength)
    assert.deepEqual(JSON.parse(smallChunked.body), { ok: true, chunked: 'small' })

    // 9. 非压缩 MIME（PNG）、上游已压缩响应、HEAD、204、304 均不得二次压缩或篡改
    const pngRes = await rawHttp(gw.port, {
      path: '/assets/photo.png',
      headers: { 'accept-encoding': 'br, gzip' },
    })
    assert.equal(pngRes.status, 200)
    assert.equal(pngRes.headers['content-encoding'], undefined)
    assert.ok(pngRes.buffer.equals(binaryPng))

    const preEncRes = await rawHttp(gw.port, {
      path: '/api/pre-encoded',
      headers: { 'accept-encoding': 'br, gzip' },
    })
    assert.equal(preEncRes.status, 200)
    assert.equal(preEncRes.headers['content-encoding'], 'gzip')
    assert.equal(gunzipSync(preEncRes.buffer).toString('utf8'), preEncodedText)

    const headRes = await rawHttp(gw.port, {
      method: 'HEAD',
      path: '/assets/bundle.js',
      headers: { 'accept-encoding': 'br, gzip' },
    })
    assert.equal(headRes.status, 200)
    assert.equal(headRes.headers['content-encoding'], undefined)
    assert.equal(headRes.buffer.byteLength, 0)

    const noContentRes = await rawHttp(gw.port, {
      path: '/api/no-content',
      headers: { 'accept-encoding': 'br, gzip' },
    })
    assert.equal(noContentRes.status, 204)
    assert.equal(noContentRes.headers['content-encoding'], undefined)

    const notModifiedRes = await rawHttp(gw.port, {
      path: '/api/not-modified',
      headers: { 'accept-encoding': 'br, gzip' },
    })
    assert.equal(notModifiedRes.status, 304)
    assert.equal(notModifiedRes.headers['content-encoding'], undefined)

    // 10. SSE（text/event-stream）必须零缓冲直通且无 content-encoding
    await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port: gw.port,
        path: '/api/events',
        headers: { accept: 'text/event-stream', 'accept-encoding': 'br, gzip' },
      }, (res) => {
        try {
          assert.equal(res.statusCode, 200)
          assert.match(String(res.headers['content-type']), /^text\/event-stream/i)
          assert.equal(res.headers['content-encoding'], undefined, 'SSE 严禁压缩')
        } catch (err) {
          reject(err)
          return
        }
        let received = ''
        let released = false
        res.on('data', (chunk) => {
          received += chunk.toString('utf8')
          // 收到首段事件说明上游尚未结束就已实时透传，此时再放行第二段
          if (!released && received.includes('event: ping')) {
            released = true
            releaseSecondSseChunk?.()
          }
        })
        res.on('end', () => {
          try {
            assert.equal(released, true, 'SSE 首段事件应在流关闭前即时抵达')
            assert.ok(received.includes('event: done\ndata: ok'))
            resolve()
          } catch (err) {
            reject(err)
          }
        })
        res.on('error', reject)
      })
      req.on('error', reject)
      req.end()
    })

    // 11. WebSocket 升级在携带 Accept-Encoding: br, gzip 时依然完全透传不受影响
    const ws = await openRawWs(gw.port, {
      path: '/api/remote.mux',
      headers: { 'Accept-Encoding': 'br, gzip' },
    })
    assert.equal(ws.status, 101)
    const echoed = new Promise((resolve) => {
      if (ws.rest) { resolve(ws.rest); return }
      ws.socket.once('data', (c) => resolve(c.toString('utf8')))
    })
    ws.socket.write('hello-ws')
    assert.equal(await echoed, 'echo:hello-ws')
    ws.socket.destroy()
  } finally {
    await gw.close()
    await new Promise((resolve) => {
      for (const s of upgradedSockets) s.destroy()
      upstream.close(() => resolve())
      upstream.closeAllConnections()
    })
  }
})

test('remote-access 静态移动资产 ETag/304、br/gzip 压缩缓存与 sendJson 控制面压缩', async () => {
  const appDir = mkdtempSync(join(tmpdir(), 'dshx-comp-access-'))
  let settingsState = { remoteAccess: safeRemoteAccess({ enabled: true, bindLan: false }) }
  const bigLogLines = Array.from({ length: 120 }, (_, i) => `[2026-12-07 12:00:${String(i % 60).padStart(2, '0')}] [dsh] worker line #${i} payload=ok`)

  const ctrl = createRemoteAccessController({
    appDir,
    publicDir: PUBLIC_DIR,
    getSettings: () => settingsState,
    updateSettings: async (next) => { settingsState = { ...settingsState, remoteAccess: next } },
    getHostInfo: () => ({ hostName: 'Compress-Box', version: '1.0.0-test' }),
    getInstances: () => [],
    getLaunches: () => [],
    getLogs: ({ limit }) => bigLogLines.slice(-limit),
    pickLanAddressFn: () => '',
  })

  try {
    const started = await ctrl.start()
    const port = started.gateway.port
    const rawRoutesJs = readFileSync(join(PUBLIC_DIR, 'mobile', 'routes.js'))
    const rawI18nJs = readFileSync(join(PUBLIC_DIR, 'mobile', 'i18n.js'))

    // 1. 静态资产 routes.js：br 压缩 + 弱 ETag + Vary + 准确 Content-Length + 高压缩比
    const routesBr = await rawHttp(port, {
      path: '/_dshx/m/routes.js',
      headers: { 'accept-encoding': 'gzip, deflate, br' },
    })
    assert.equal(routesBr.status, 200)
    assert.equal(routesBr.headers['content-encoding'], 'br')
    assert.match(String(routesBr.headers.vary), /Accept-Encoding/i)
    assert.match(String(routesBr.headers.etag), /^W\/"\d+-[\d.]+"$/)
    assert.equal(Number(routesBr.headers['content-length']), routesBr.buffer.byteLength)
    assert.ok(routesBr.buffer.byteLength < rawRoutesJs.byteLength * 0.4, 'routes.js brotli 体积应显著缩小')
    assert.ok(brotliDecompressSync(routesBr.buffer).equals(rawRoutesJs))

    // 第二次请求命中压缩缓存，字节完全一致
    const routesBrCached = await rawHttp(port, {
      path: '/_dshx/m/routes.js',
      headers: { 'accept-encoding': 'br' },
    })
    assert.equal(routesBrCached.status, 200)
    assert.equal(routesBrCached.headers['content-encoding'], 'br')
    assert.ok(routesBrCached.buffer.equals(routesBr.buffer))

    // 2. 静态资产 i18n.js：br;q=0 退回 gzip，且 ETag 稳定
    const i18nGzip = await rawHttp(port, {
      path: '/_dshx/m/i18n.js',
      headers: { 'accept-encoding': 'br;q=0, gzip' },
    })
    assert.equal(i18nGzip.status, 200)
    assert.equal(i18nGzip.headers['content-encoding'], 'gzip')
    assert.match(String(i18nGzip.headers.vary), /Accept-Encoding/i)
    assert.equal(Number(i18nGzip.headers['content-length']), i18nGzip.buffer.byteLength)
    assert.ok(gunzipSync(i18nGzip.buffer).equals(rawI18nJs))

    // 2b. 未配对桌面静态资产 /_dshx/app/theme.css 同样支持 br 压缩与 ETag/304
    const desktopCssBr = await rawHttp(port, {
      path: '/_dshx/app/theme.css',
      headers: { 'accept-encoding': 'br' },
    })
    assert.equal(desktopCssBr.status, 200)
    assert.equal(desktopCssBr.headers['content-encoding'], 'br')
    assert.ok(desktopCssBr.headers.etag)
    const desktopCss304 = await rawHttp(port, {
      path: '/_dshx/app/theme.css',
      headers: { 'if-none-match': desktopCssBr.headers.etag },
    })
    assert.equal(desktopCss304.status, 304)

    // 3. identity 请求返回原文但保留 ETag 与 Vary
    const routesPlain = await rawHttp(port, {
      path: '/_dshx/m/routes.js',
      headers: { 'accept-encoding': 'br;q=0, gzip;q=0' },
    })
    assert.equal(routesPlain.status, 200)
    assert.equal(routesPlain.headers['content-encoding'], undefined)
    assert.match(String(routesPlain.headers.vary), /Accept-Encoding/i)
    assert.equal(routesPlain.headers.etag, routesBr.headers.etag)
    assert.ok(routesPlain.buffer.equals(rawRoutesJs))

    // 4. ETag / If-None-Match -> 304（精确匹配、去 W/ 弱比较、多值列表、通配符与不匹配回退 200）
    const etag = routesBr.headers.etag
    const strongForm = etag.slice(2)
    for (const inm of [etag, strongForm, `"other-tag", ${etag}`, '*']) {
      const res304 = await rawHttp(port, {
        path: '/_dshx/m/routes.js',
        headers: { 'if-none-match': inm, 'accept-encoding': 'br, gzip' },
      })
      assert.equal(res304.status, 304, `If-None-Match=${inm} 应返回 304`)
      assert.equal(res304.buffer.byteLength, 0)
      assert.equal(res304.headers['content-encoding'], undefined)
      assert.equal(res304.headers.etag, etag)
      assert.match(String(res304.headers.vary), /Accept-Encoding/i)
    }

    const resMismatch = await rawHttp(port, {
      path: '/_dshx/m/routes.js',
      headers: { 'if-none-match': 'W/"0-0"', 'accept-encoding': 'br' },
    })
    assert.equal(resMismatch.status, 200)
    assert.equal(resMismatch.headers['content-encoding'], 'br')

    // 5. HEAD 永不压缩且返回原始字节数
    const routesHead = await rawHttp(port, {
      method: 'HEAD',
      path: '/_dshx/m/routes.js',
      headers: { 'accept-encoding': 'br, gzip' },
    })
    assert.equal(routesHead.status, 200)
    assert.equal(routesHead.headers['content-encoding'], undefined)
    assert.equal(routesHead.buffer.byteLength, 0)
    assert.equal(Number(routesHead.headers['content-length']), rawRoutesJs.byteLength)
    assert.equal(routesHead.headers.etag, etag)

    // 6. 小文件 manifest.json (< 1024 B) 与 PNG 图标不压缩，但仍支持 ETag / 304
    const manifestRes = await rawHttp(port, {
      path: '/_dshx/m/manifest.json',
      headers: { 'accept-encoding': 'br, gzip' },
    })
    assert.equal(manifestRes.status, 200)
    assert.equal(manifestRes.headers['content-encoding'], undefined)
    assert.match(String(manifestRes.headers.etag), /^W\/"/)
    const manifest304 = await rawHttp(port, {
      path: '/_dshx/m/manifest.json',
      headers: { 'if-none-match': manifestRes.headers.etag },
    })
    assert.equal(manifest304.status, 304)

    const iconRes = await rawHttp(port, {
      path: '/_dshx/m/icon.png',
      headers: { 'accept-encoding': 'br, gzip' },
    })
    assert.equal(iconRes.status, 200)
    assert.equal(iconRes.headers['content-encoding'], undefined)
    assert.match(String(iconRes.headers.etag), /^W\/"/)

    // 7. 控制面 JSON（sendJson）：先完成配对拿 Bearer Token
    const pairing = ctrl.createPairing()
    const pairRes = await rawHttp(port, {
      method: 'POST',
      path: '/_dshx/api/pair/complete',
      headers: { 'content-type': 'application/json', 'accept-encoding': 'br, gzip' },
      body: JSON.stringify({ code: pairing.code, deviceName: 'TestPhone', platform: 'ios' }),
    })
    assert.equal(pairRes.status, 200)
    const token = JSON.parse(pairRes.body).token

    // 小 JSON（/_dshx/api/health < 1024 B）与 HEAD 均不压缩
    const healthRes = await rawHttp(port, {
      path: '/_dshx/api/health',
      headers: { 'accept-encoding': 'br, gzip' },
    })
    assert.equal(healthRes.status, 200)
    assert.equal(healthRes.headers['content-encoding'], undefined)
    assert.equal(healthRes.headers['access-control-allow-origin'], '*')
    assert.equal(JSON.parse(healthRes.body).ok, true)

    const healthHead = await rawHttp(port, {
      method: 'HEAD',
      path: '/_dshx/api/health',
      headers: { 'accept-encoding': 'br, gzip' },
    })
    assert.equal(healthHead.status, 200)
    assert.equal(healthHead.headers['content-encoding'], undefined)
    assert.equal(healthHead.buffer.byteLength, 0)

    // 大 JSON（/_dshx/api/logs >= 1024 B）：br、gzip 与 q=0 identity 完整验证
    const logsBr = await rawHttp(port, {
      path: '/_dshx/api/logs?key=demo&limit=120',
      headers: { authorization: `Bearer ${token}`, 'accept-encoding': 'gzip, br' },
    })
    assert.equal(logsBr.status, 200)
    assert.equal(logsBr.headers['content-encoding'], 'br')
    assert.match(String(logsBr.headers.vary), /Accept-Encoding/i)
    assert.equal(Number(logsBr.headers['content-length']), logsBr.buffer.byteLength)
    const logsBrJson = JSON.parse(brotliDecompressSync(logsBr.buffer).toString('utf8'))
    assert.equal(logsBrJson.ok, true)
    assert.deepEqual(logsBrJson.lines, bigLogLines)

    const logsGzip = await rawHttp(port, {
      path: '/_dshx/api/logs?key=demo&limit=120',
      headers: { authorization: `Bearer ${token}`, 'accept-encoding': 'br;q=0, gzip' },
    })
    assert.equal(logsGzip.status, 200)
    assert.equal(logsGzip.headers['content-encoding'], 'gzip')
    assert.equal(Number(logsGzip.headers['content-length']), logsGzip.buffer.byteLength)
    assert.deepEqual(JSON.parse(gunzipSync(logsGzip.buffer).toString('utf8')).lines, bigLogLines)

    const logsPlain = await rawHttp(port, {
      path: '/_dshx/api/logs?key=demo&limit=120',
      headers: { authorization: `Bearer ${token}`, 'accept-encoding': 'br;q=0, gzip;q=0' },
    })
    assert.equal(logsPlain.status, 200)
    assert.equal(logsPlain.headers['content-encoding'], undefined)
    assert.match(String(logsPlain.headers.vary), /Accept-Encoding/i)
    assert.deepEqual(JSON.parse(logsPlain.body).lines, bigLogLines)
  } finally {
    await ctrl.stop()
    rmSync(appDir, { recursive: true, force: true })
  }
})

test('remote-access 静态压缩缓存：mtime 变化自动失效 & 超过 64 项上限平稳淘汰', async () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'dshx-comp-cache-'))
  const appDir = join(rootDir, 'app')
  const pubDir = join(rootDir, 'public')
  const mobileDir = join(pubDir, 'mobile')
  mkdirSync(mobileDir, { recursive: true })

  const targetFile = join(mobileDir, 'dynamic.js')
  const v1Text = `export const version = "v1";\n// ${'alpha '.repeat(300)}\n`
  const v2Text = `export const version = "v2-updated";\n// ${'beta '.repeat(320)}\n`
  writeFileSync(targetFile, v1Text, 'utf8')

  let settingsState = { remoteAccess: safeRemoteAccess({ enabled: true, bindLan: false }) }
  const ctrl = createRemoteAccessController({
    appDir,
    publicDir: pubDir,
    getSettings: () => settingsState,
    updateSettings: async (next) => { settingsState = { ...settingsState, remoteAccess: next } },
    pickLanAddressFn: () => '',
  })

  try {
    const started = await ctrl.start()
    const port = started.gateway.port

    const res1 = await rawHttp(port, {
      path: '/_dshx/m/dynamic.js',
      headers: { 'accept-encoding': 'br' },
    })
    assert.equal(res1.status, 200)
    assert.equal(res1.headers['content-encoding'], 'br')
    assert.equal(brotliDecompressSync(res1.buffer).toString('utf8'), v1Text)

    // 更新文件内容并推进 mtime，旧 ETag 应返回 200 且返回压缩后的新内容
    writeFileSync(targetFile, v2Text, 'utf8')
    const future = new Date(Date.now() + 5000)
    utimesSync(targetFile, future, future)

    const res2 = await rawHttp(port, {
      path: '/_dshx/m/dynamic.js',
      headers: { 'if-none-match': res1.headers.etag, 'accept-encoding': 'br' },
    })
    assert.equal(res2.status, 200)
    assert.notEqual(res2.headers.etag, res1.headers.etag)
    assert.equal(res2.headers['content-encoding'], 'br')
    assert.equal(brotliDecompressSync(res2.buffer).toString('utf8'), v2Text)

    // 连续写入并请求 70 个不同文件，验证 64 项有界缓存淘汰无异常
    for (let i = 0; i < 70; i++) {
      const name = `chunk-${i}.js`
      const content = `export const id = ${i}; /* ${'padding-'.repeat(200)} */\n`
      writeFileSync(join(mobileDir, name), content, 'utf8')
      const r = await rawHttp(port, {
        path: `/_dshx/m/${name}`,
        headers: { 'accept-encoding': 'br' },
      })
      assert.equal(r.status, 200)
      assert.equal(r.headers['content-encoding'], 'br')
      assert.equal(brotliDecompressSync(r.buffer).toString('utf8'), content)
    }
  } finally {
    await ctrl.stop()
    rmSync(rootDir, { recursive: true, force: true })
  }
})
