/**
 * 电脑操作插件（dsh-x-computer-use）退役回归测试：
 * dsh 0.2.3+ 的官方 `@deepseek-ai/dsh-cua-bundle` 已原生支持 macOS 与 Windows，
 * DSH-X 不再托管自有桌面驱动或暴露 `/api/computer-use/*` 与 `/api/desktop/computer`，
 * 旧 profile 若仍残留 `dsh-x-computer-use` 会因缺少 `computer` 能力与 `DSH_X_COMPUTER_USE` 自动静默让位。
 */
import assert from 'node:assert/strict'
import { isolateUserHome } from './isolated-home.mjs'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const read = (path) => readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url)), 'utf8')

test('dsh-x-computer-use 已退役：外壳不再暴露 computer 能力、不注 DSH_X_COMPUTER_USE、页面不再挂入口', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-computer-use-retired-'))
  const app = isolateUserHome(root)
  const home = join(root, 'home')
  const data = join(root, 'data')
  const probe = createServer()
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const port = probe.address().port
  await new Promise((resolve) => probe.close(resolve))
  mkdirSync(app, { recursive: true })
  const profile = join(home, 'profiles', 'web')
  mkdirSync(profile, { recursive: true })
  writeFileSync(join(profile, 'package.json'), JSON.stringify({ private: true, dsh: { profile: { bundles: [] } } }))
  writeFileSync(join(app, 'settings.json'), JSON.stringify({ dataDir: data, dshHome: home, profile: 'web', seedMarket: false }))
  process.env.APPDATA = root
  process.env.PORT = String(port)
  process.env.DSH_VERSIONS_DATA = data
  process.env.DSH_AGENTS_HOME = join(root, 'agents')
  const server = await import('../src/server.js')
  const base = await server.startServer()
  t.after(async () => {
    await server.stopAll()
    try { rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
  })

  server.setHost({
    desktop: {
      info: () => ({
        theme: 'dark',
        versions: { shell: '0.1.27', electron: '44.7.0' },
      }),
    },
  })

  // /api/desktop 不再声明 computer 能力，也不再往 dsh 子进程注入 DSH_X_COMPUTER_USE
  const desktopInfo = await (await fetch(`${base}/api/desktop`)).json()
  assert.equal(desktopInfo.available, true)
  assert.equal(desktopInfo.capabilities.includes('computer'), false)
  assert.equal('computer' in desktopInfo, false)
  assert.equal('DSH_X_COMPUTER_USE' in server.dshEnv('0.2.3-alpha.4'), false)

  // /api/desktop/computer 与 /api/computer-use/* 均已下线（404）
  const rpcRes = await fetch(`${base}/api/desktop/computer`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ op: 'status' }),
  })
  assert.equal(rpcRes.status, 404)

  for (const [method, path] of [
    ['GET', '/api/computer-use'],
    ['POST', '/api/computer-use/stop'],
    ['POST', '/api/computer-use/resume'],
    ['POST', '/api/computer-use/install'],
  ]) {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: method === 'POST' ? { 'content-type': 'application/json', origin: base } : undefined,
      body: method === 'POST' ? '{}' : undefined,
    })
    assert.equal(res.status, 404, `${method} ${path} 应返回 404`)
  }

  // desktop-plugins.js 与前端页面均不再引用 dsh-x-computer-use
  const desktopPlugins = await import('../src/desktop-plugins.js')
  assert.equal('COMPUTER_USE_PLUGIN' in desktopPlugins, false)
  assert.equal(desktopPlugins.DESKTOP_PLUGINS.some((plugin) => plugin.name === 'dsh-x-computer-use'), false)

  const html = read('src/public/index.html')
  const envPage = read('src/public/environments-page.js')
  assert.doesNotMatch(html, /id="computerUse"|id="computerUseInstall"|id="computerUseStop"|id="computerUseAuditList"|id="computerUseBoundaryHint"/)
  assert.doesNotMatch(envPage, /dsh-x-computer-use/)
})
