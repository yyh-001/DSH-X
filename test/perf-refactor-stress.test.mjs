/**
 * 重构后的高并发缓存、外部写入即时失效、SSE 断连防泄漏与异常路径压力测试。
 *
 * 专门验证性能优化（单飞合并、压缩缓存、boot 快速设置、静态文件缓存）在并发压力、
 * 外部直接改盘、恶意/畸形请求与高频 SSE 断连场景下不引入脏读、内存泄漏或崩溃。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { brotliDecompressSync } from 'node:zlib'
import { isolateUserHome } from './isolated-home.mjs'

async function freePort() {
  return new Promise((resolve) => {
    const probe = createNetServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address()
      probe.close(() => resolve(port))
    })
  })
}

function rawReq(port, { method = 'GET', path = '/', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }))
    })
    req.on('error', reject)
    if (body !== null) req.write(body)
    req.end()
  })
}

test('并发 /api/state 单飞与压缩缓存、外部 saveSettings 即时失效、boot 设置通道、SSE 突刺断连与异常路径回归', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-perf-stress-'))
  const appDir = isolateUserHome(root)
  const dataDir = join(root, 'data')
  const dshHome = join(root, 'home')
  mkdirSync(appDir, { recursive: true })
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(dshHome, { recursive: true })
  writeFileSync(join(appDir, 'settings.json'), JSON.stringify({
    dataDir,
    dshHome,
    profile: 'web',
    lang: 'zh',
    theme: 'light',
    autoUpdate: false,
    multiDeviceSync: false,
    remoteAccess: { enabled: false },
  }))

  const port = await freePort()
  process.env.PORT = String(port)
  const server = await import('../src/server.js')
  const { saveSettings } = await import('../src/settings.js')
  const origin = await server.startServer()
  const actualPort = Number(new URL(origin).port)

  try {
    // 1. 交换会话 cookie
    const authRes = await fetch(server.managerUrlWithToken(), { redirect: 'manual' })
    const cookie = String(authRes.headers.get('set-cookie') || '').split(';')[0]
    assert.ok(cookie, '应下发认证 cookie')

    // 2. 50 路并发 GET /api/state（含 br 压缩与明文混合），结果一致且全部 200
    const burst = await Promise.all(
      Array.from({ length: 50 }, (_, idx) => rawReq(actualPort, {
        path: '/api/state',
        headers: {
          cookie,
          'accept-encoding': idx % 2 === 0 ? 'br, gzip' : 'identity',
        },
      })),
    )
    for (const [idx, res] of burst.entries()) {
      assert.equal(res.status, 200, `并发请求 #${idx} 应返回 200`)
      const decoded = res.headers['content-encoding'] === 'br'
        ? brotliDecompressSync(res.body).toString('utf8')
        : res.body.toString('utf8')
      const json = JSON.parse(decoded)
      assert.equal(json.profile, 'web')
    }

    // 3. 外部直接调用 saveSettings 改盘后，在 350ms 缓存窗口内立刻请求 /api/state 必须看到新值（不脏读）
    const presetId = 'aabbccdd11223344'
    await saveSettings({
      launchPresets: [{ id: presetId, name: 'ExternalWrite', version: 'auto', profile: 'web', dshHome }],
    })
    const freshAfterExternal = await rawReq(actualPort, { path: '/api/state', headers: { cookie, 'accept-encoding': 'br' } })
    assert.equal(freshAfterExternal.status, 200)
    const freshBody = JSON.parse(
      freshAfterExternal.headers['content-encoding'] === 'br'
        ? brotliDecompressSync(freshAfterExternal.body).toString('utf8')
        : freshAfterExternal.body.toString('utf8'),
    )
    assert.ok(
      freshBody.launchPresets.some((p) => p.id === presetId && p.name === 'ExternalWrite'),
      '外部 saveSettings 改盘后，/api/state 必须立刻使压缩与快照缓存失效',
    )

    // 4. GET /api/settings?boot=1 快速通道 + POST /api/settings 写后立即失效缓存
    const bootRes = await rawReq(actualPort, { path: '/api/settings?boot=1', headers: { cookie } })
    assert.equal(bootRes.status, 200)
    const bootJson = JSON.parse(bootRes.body.toString('utf8'))
    assert.equal(bootJson.theme, 'light')

    const postSet = await rawReq(actualPort, {
      method: 'POST',
      path: '/api/settings',
      headers: { cookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ theme: 'dark' }),
    })
    assert.equal(postSet.status, 200)
    const afterSet = await rawReq(actualPort, { path: '/api/settings?boot=1', headers: { cookie } })
    assert.equal(JSON.parse(afterSet.body.toString('utf8')).theme, 'dark', 'POST /api/settings 后 boot 缓存必须立即更新')

    // 5. 静态资源缓存策略：首页始终 no-store（含压缩暖命中），带 ?v= 为 immutable，不带 ?v= 为 no-cache
    const indexCold = await rawReq(actualPort, { path: '/', headers: { cookie, 'accept-encoding': 'br' } })
    assert.equal(indexCold.status, 200)
    assert.equal(indexCold.headers['cache-control'], 'no-store')
    const indexWarm = await rawReq(actualPort, { path: '/', headers: { cookie, 'accept-encoding': 'br' } })
    assert.equal(indexWarm.status, 200)
    assert.equal(indexWarm.headers['cache-control'], 'no-store')

    const versionedCss = await rawReq(actualPort, { path: '/launcher.css?v=test-1', headers: { cookie, 'accept-encoding': 'br' } })
    assert.equal(versionedCss.status, 200)
    assert.match(String(versionedCss.headers['cache-control'] || ''), /immutable/)
    assert.equal(versionedCss.headers['content-encoding'], 'br')

    const unversionedCss = await rawReq(actualPort, { path: '/launcher.css', headers: { cookie } })
    assert.equal(unversionedCss.status, 200)
    assert.equal(unversionedCss.headers['cache-control'], 'no-cache')

    // 6. 30 路高频 SSE 连接后立即强制销毁套接字（防 clients 集合泄漏与崩溃）
    await Promise.all(
      Array.from({ length: 30 }, () => new Promise((resolve) => {
        const req = http.request({ host: '127.0.0.1', port: actualPort, path: '/api/events', headers: { cookie } }, (res) => {
          res.once('data', () => {
            req.destroy()
            resolve()
          })
          res.on('error', () => resolve())
        })
        req.on('error', () => resolve())
        req.end()
      })),
    )
    // 断连风暴后触发一次状态广播与快照读取，确认服务健康无残留写入异常
    const postAfterSse = await rawReq(actualPort, {
      method: 'POST',
      path: '/api/settings',
      headers: { cookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ theme: 'light' }),
    })
    assert.equal(postAfterSse.status, 200)

    // 7. 异常与安全边界路径：DNS 重绑定 Host 拒 403、跨站无 cookie GET 拒 401、畸形 JSON 拒 400、非法 launch-log id 拒 400、未知路由 404
    const rebind = await rawReq(actualPort, { path: '/api/state', headers: { host: 'evil.example.com' } })
    assert.equal(rebind.status, 403)

    const unauth = await rawReq(actualPort, { path: '/api/state', headers: { origin: 'https://evil.example.com' } })
    assert.equal(unauth.status, 401)

    const badJson = await rawReq(actualPort, {
      method: 'POST',
      path: '/api/settings',
      headers: { cookie, origin, 'content-type': 'application/json' },
      body: '{invalid-json',
    })
    assert.equal(badJson.status, 400)

    const badLaunchLog = await rawReq(actualPort, { path: '/api/launch-log?id=../etc/passwd', headers: { cookie } })
    assert.equal(badLaunchLog.status, 400)

    const unknownApi = await rawReq(actualPort, { path: '/api/does-not-exist-xyz', headers: { cookie } })
    assert.equal(unknownApi.status, 404)
  } finally {
    await server.stopAll()
    rmSync(root, { recursive: true, force: true })
  }
})
