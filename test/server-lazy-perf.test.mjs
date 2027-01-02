import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { copyAppFiles } from '../scripts/pack-common.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const SERVER_URL = pathToFileURL(join(ROOT, 'src', 'server.js')).href
const ISOLATED_HOME_URL = pathToFileURL(join(ROOT, 'test', 'isolated-home.mjs')).href

async function freePort() {
  return new Promise((resolve) => {
    const probe = createNetServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address()
      probe.close(() => resolve(port))
    })
  })
}

test('server.js 冷导入与本地 startServer() 保留全量导出且不加载 ssh2 / SSH / 市场 / 远程网关 / MCP 等低频重模块', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-server-lazy-'))
  const port = await freePort()
  const scriptPath = join(root, 'probe.mjs')
  writeFileSync(scriptPath, `
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { createRequire, registerHooks } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const loadedEsm = new Set()
if (typeof registerHooks === 'function') {
  registerHooks({
    load(url, context, nextLoad) {
      if (url.startsWith('file:')) {
        loadedEsm.add(fileURLToPath(url).replace(/\\\\/g, '/'))
      } else {
        loadedEsm.add(url)
      }
      return nextLoad(url, context)
    },
  })
}

const { isolateUserHome } = await import(${JSON.stringify(ISOLATED_HOME_URL)})
const root = ${JSON.stringify(root)}
const appDir = isolateUserHome(root)
mkdirSync(appDir, { recursive: true })
writeFileSync(join(appDir, 'settings.json'), JSON.stringify({
  dataDir: join(root, 'data'),
  dshHome: join(root, 'home'),
  profile: 'web',
  lang: 'zh',
  theme: 'light',
  seedMarket: false,
}))
process.env.PORT = ${JSON.stringify(String(port))}

const cjsRequire = createRequire(import.meta.url)
const hasLoaded = (fragment) => {
  for (const entry of loadedEsm) {
    if (entry.includes(fragment)) return true
  }
  for (const key of Object.keys(cjsRequire.cache)) {
    if (key.replace(/\\\\/g, '/').includes(fragment)) return true
  }
  return false
}

const server = await import(${JSON.stringify(SERVER_URL)})

// 1. 关键公开导出全部保留
const requiredExports = [
  'startServer',
  'stopAll',
  'createTemplateFileCache',
  'connectionSecretsStore',
  'installerUrl',
  'managerUrlWithToken',
  'publicFailure',
  'versionsToKeep',
  'autoCleanEnabled',
  'shutdown',
  'notifyShutdown',
  'incompatibleDirectDeps',
  'trayStateText',
  'createStateEmitter',
  'lanBindActive',
  'nodeOptionsPath',
  'aliasProfileName',
  'ensureProfileAlias',
  'dshArgs',
  'pendingUpdate',
  'refreshShortcuts',
  'setShortcutIcon',
  'decodeProcessOutput',
  'describePluginFailure',
  'checkWebPage',
  'pageBundleUrls',
  'resolveWslAutoVersion',
  'dshToleratesOptionalFailures',
  'launchInstalled',
  'restartInstalled',
  'setHost',
  'listProfiles',
  'rebaseLocalDeps',
  'chromiumCandidates',
  'findChromiumBrowser',
  'appWindowArgs',
  'internalTabTarget',
  'openRoute',
  'instanceTargetFromUrl',
  'pruneDanglingLinks',
  'pruneVersions',
  'recordLaunchUse',
  'snapshot',
  'stop',
  'executeSessionBatch',
  'partitionSessionItemsByTarget',
  'dshEnv',
  'writeDshShims',
  'writeDshxShims',
  'launchWindowsInstaller',
  'MAC_APP_SWAP_SCRIPT',
  'macSignatureAllowsIncremental',
]
for (const name of requiredExports) {
  assert.ok(name in server, \`缺少导出：\${name}\`)
}

const deferredAtBoot = [
  '/node_modules/ssh2/',
  '/src/ssh.js',
  '/src/ssh-core.js',
  '/src/ssh-config.js',
  '/src/tool-markets.js',
  '/src/plugin-market.js',
  '/src/curated-plugins.js',
  '/src/remote-access.js',
  '/src/remote-gateway.js',
  '/src/tunnel-cloudflare.js',
  '/src/device-auth.js',
  '/src/qrcode.js',
  '/src/mcp.js',
  '/src/routes/remote-proxy.js',
  '/src/lan-proxy.js',
  '/src/pre-update.js',
  // 重构后新增延迟加载的低频重模块（冷启 + 常规本地页面零加载）
  '/src/sync.js',
  '/src/registry.js',
  '/src/plugins.js',
  '/src/packs.js',
  '/src/recovery.js',
  '/src/skills.js',
  '/src/environments.js',
  '/src/services/environments-orchestrator.js',
  '/src/services/plugins-packs.js',
  '/src/services/profiles.js',
  '/src/services/remote-nodes.js',
  '/src/instance-link.js',
  '/src/remote-core.js',
  '/src/sessions.js',
  '/src/routes/sessions.js',
  '/src/routes/plugins.js',
  '/src/routes/mcp-skills.js',
  '/src/routes/onboarding.js',
  '/src/services/federation.js',
  '/src/services/self-update.js',
  '/src/storage-stats.js',
  '/src/profile-backups.js',
]

// 2. 仅 import server.js 后，低频重模块、wsl 与 ssh2 均未进入模块缓存
for (const mod of [...deferredAtBoot, '/src/wsl.js']) {
  assert.equal(hasLoaded(mod), false, \`import server.js 不应加载 \${mod}\`)
}

// 3. 普通本地 startServer() + 常规首页/状态/设置请求后，低频模块仍保持未加载
const origin = await server.startServer()
try {
  const pingRes = await fetch(\`\${origin}/api/ping\`)
  assert.equal(pingRes.status, 200)
  const stateRes = await fetch(\`\${origin}/api/state\`)
  assert.equal(stateRes.status, 200)
  const connRes = await fetch(\`\${origin}/api/connections\`)
  assert.equal(connRes.status, 200)
  const bootSetRes = await fetch(\`\${origin}/api/settings?boot=1\`)
  assert.equal(bootSetRes.status, 200)
  assert.equal(hasLoaded('/src/wsl.js'), false, '冷启动首页与 ?boot=1 设置通道不应加载 /src/wsl.js')

  const exchange = await fetch(server.managerUrlWithToken(), { redirect: 'manual' })
  const cookie = String(exchange.headers.get('set-cookie') || '').split(';')[0]
  assert.ok(cookie, '应下发管理页会话 cookie')

  const htmlZh1 = await (await fetch(origin, { headers: { cookie } })).text()
  const htmlZh2 = await (await fetch(origin, { headers: { cookie } })).text()
  assert.equal(htmlZh1, htmlZh2)
  assert.doesNotMatch(htmlZh1, /__APP_VERSION__|__APP_LANG__|__APP_THEME__/)
  assert.doesNotMatch(htmlZh1, /<script\\b[^>]*\\bsrc="\\/i18n-en\\.js/i, '中文首屏应剥离 i18n-en.js')

  // 切换语言与主题后，即便原始模板仍在内存缓存，每次请求仍实时替换占位符与语言脚本
  const setEn = await fetch(\`\${origin}/api/settings\`, {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ lang: 'en', theme: 'dark', themePreset: 'forest' }),
  })
  assert.equal(setEn.status, 200)
  const htmlEn = await (await fetch(origin, { headers: { cookie } })).text()
  assert.match(htmlEn, /<script\\b[^>]*\\bsrc="\\/i18n-en\\.js/i, '切到英文后应保留 i18n-en.js')
  assert.match(htmlEn, /forest/)
  assert.doesNotMatch(htmlEn, /__APP_VERSION__|__APP_LANG__|__APP_THEME__|__APP_THEME_PRESET__/)

  for (const mod of deferredAtBoot) {
    assert.equal(hasLoaded(mod), false, \`常规本地运行不应加载 \${mod}\`)
  }

  // 4. 按需触发低频路由时，对应模块动态加载并正常工作，且仍不误拉 ssh2
  const sshCfg = await fetch(\`\${origin}/api/connections/ssh-config\`)
  assert.equal(sshCfg.status, 200)
  assert.equal(hasLoaded('/src/ssh-config.js'), true)
  assert.equal(hasLoaded('/node_modules/ssh2/'), false)

  const mcpRes = await fetch(\`\${origin}/api/mcp\`)
  assert.equal(mcpRes.status, 200)
  assert.equal(hasLoaded('/src/mcp.js'), true)

  const raRes = await fetch(\`\${origin}/api/remote-access/status\`)
  assert.equal(raRes.status, 200)
  const raData = await raRes.json()
  assert.equal(raData.config.enabled, false)
  assert.equal(hasLoaded('/src/remote-access.js'), true)

  const ovRes = await fetch(\`\${origin}/api/remote/overview?probe=0\`)
  assert.equal(ovRes.status, 200)
  assert.equal(hasLoaded('/src/routes/remote-proxy.js'), true)
  assert.equal(hasLoaded('/src/ssh.js'), false, '无 SSH 连接时 overview 不应加载 ssh.js')
  assert.equal(hasLoaded('/src/ssh-core.js'), false, '无 SSH 连接时 overview 不应加载 ssh-core.js')
  assert.equal(hasLoaded('/node_modules/ssh2/'), false, '无 SSH 操作时绝不应加载 ssh2')
} finally {
  await server.stopAll()
}
console.log(JSON.stringify({ ok: true, loadedCount: loadedEsm.size }))
`)

  try {
    const run = spawnSync(process.execPath, [scriptPath], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 25_000,
      windowsHide: true,
    })
    assert.equal(run.status, 0, `子进程断言失败：\nSTDOUT:\n${run.stdout}\nSTDERR:\n${run.stderr}`)
    const lastLine = run.stdout.trim().split(/\r?\n/).at(-1)
    assert.equal(JSON.parse(lastLine).ok, true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('createTemplateFileCache：按 mtimeMs:size 命中内存缓存、避免重复读盘、并发去重并在文件变更后立即失效', async () => {
  const { createTemplateFileCache } = await import('../src/server.js')
  const dir = mkdtempSync(join(tmpdir(), 'dsh-tpl-cache-'))
  try {
    const filePath = join(dir, 'index.html')
    writeFileSync(filePath, '<html>__APP_LANG__:v1</html>', 'utf8')

    let diskReads = 0
    const cache = createTemplateFileCache(async (p) => {
      diskReads += 1
      return readFile(p, 'utf8')
    })

    // 首次读取命中磁盘
    const info1 = statSync(filePath)
    const first = await cache.read(filePath, info1)
    assert.equal(first, '<html>__APP_LANG__:v1</html>')
    assert.equal(diskReads, 1)
    assert.equal(cache.readCount, 1)

    // 文件未变时重复读取 5 次：0 次额外读盘
    for (let i = 0; i < 5; i += 1) {
      const hit = await cache.read(filePath, statSync(filePath))
      assert.equal(hit, '<html>__APP_LANG__:v1</html>')
    }
    assert.equal(diskReads, 1, '未变更的模板不应重复读盘')

    // 修改内容导致 size 变化：自动失效并读出新内容
    writeFileSync(filePath, '<html>__APP_LANG__:v2-longer-body</html>', 'utf8')
    const second = await cache.read(filePath, statSync(filePath))
    assert.equal(second, '<html>__APP_LANG__:v2-longer-body</html>')
    assert.equal(diskReads, 2)

    // 等长修改 + mtimeMs 变化：仍能精准失效并读出新内容
    writeFileSync(filePath, '<html>__APP_LANG__:v3-longer-body</html>', 'utf8')
    const future = new Date(Date.now() + 5000)
    utimesSync(filePath, future, future)
    const third = await cache.read(filePath, statSync(filePath))
    assert.equal(third, '<html>__APP_LANG__:v3-longer-body</html>')
    assert.equal(diskReads, 3)

    // clear() 后并发请求同一 key 只触发一次底层读盘
    cache.clear()
    const info3 = statSync(filePath)
    const concurrent = await Promise.all([
      cache.read(filePath, info3),
      cache.read(filePath, info3),
      cache.read(filePath, info3),
    ])
    assert.deepEqual(concurrent, [third, third, third])
    assert.equal(diskReads, 4, '并发冷读应合并为单次读盘')

    // 读盘失败不污染缓存，后续可恢复
    let shouldFail = true
    const flaky = createTemplateFileCache(async (p) => {
      if (shouldFail) throw new Error('transient read error')
      return readFile(p, 'utf8')
    })
    await assert.rejects(() => flaky.read(filePath, info3), /transient read error/)
    shouldFail = false
    assert.equal(await flaky.read(filePath, info3), third)

    // 慢旧读晚于新读完成时，不得把旧内容写回覆盖新缓存
    let releaseSlow
    const slowPromise = new Promise((resolve) => { releaseSlow = resolve })
    let calls = 0
    const raceCache = createTemplateFileCache(async () => {
      calls += 1
      if (calls === 1) return slowPromise
      return 'NEW_CONTENT'
    })
    const pOld = raceCache.read(filePath, { mtimeMs: 1000, size: 10 })
    const pNew = raceCache.read(filePath, { mtimeMs: 2000, size: 11 })
    assert.equal(await pNew, 'NEW_CONTENT')
    releaseSlow('OLD_CONTENT')
    assert.equal(await pOld, 'OLD_CONTENT')
    assert.equal(await raceCache.read(filePath, { mtimeMs: 2000, size: 11 }), 'NEW_CONTENT')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('HTTP 静态服务 index.html 模板缓存端到端：内容不变命中缓存，修改 mtime/内容后立即返回新版且保留占位符替换', async () => {
  const out = mkdtempSync(join(tmpdir(), 'dsh-index-cache-e2e-'))
  const port = await freePort()
  try {
    await copyAppFiles(out)
    const indexPath = join(out, 'public', 'index.html')
    const initialHtml = '<!doctype html><html data-lang="__APP_LANG__" data-theme="__APP_THEME__" data-ver="__APP_VERSION__"><head><script src="/i18n-en.js"></script></head><body>REV_ONE</body></html>'
    writeFileSync(indexPath, initialHtml, 'utf8')

    const scriptPath = join(out, 'e2e-index-cache.mjs')
    writeFileSync(scriptPath, `
import assert from 'node:assert/strict'
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const { isolateUserHome } = await import(${JSON.stringify(ISOLATED_HOME_URL)})
const root = ${JSON.stringify(out)}
const appDir = isolateUserHome(join(root, 'user'))
mkdirSync(appDir, { recursive: true })
writeFileSync(join(appDir, 'settings.json'), JSON.stringify({
  dataDir: join(root, 'data'),
  dshHome: join(root, 'home'),
  profile: 'web',
  lang: 'zh',
  theme: 'light',
  seedMarket: false,
}))
process.env.PORT = ${JSON.stringify(String(port))}

const server = await import(pathToFileURL(join(root, 'server.js')).href)
const origin = await server.startServer()
try {
  const exchange = await fetch(server.managerUrlWithToken(), { redirect: 'manual' })
  const cookie = String(exchange.headers.get('set-cookie') || '').split(';')[0]
  const indexPath = join(root, 'public', 'index.html')

  const r1 = await (await fetch(origin, { headers: { cookie } })).text()
  assert.match(r1, /REV_ONE/)
  assert.match(r1, /data-lang="zh"/)
  assert.doesNotMatch(r1, /i18n-en\\.js/)
  assert.doesNotMatch(r1, /__APP_VERSION__/)

  // 相同 mtime/size 下二次请求命中缓存并返回一致内容
  const r2 = await (await fetch(origin, { headers: { cookie } })).text()
  assert.equal(r2, r1)

  // 修改 index.html（等长替换 + 更新 mtime）：缓存失效并立刻返回 REV_TWO
  writeFileSync(indexPath, '<!doctype html><html data-lang="__APP_LANG__" data-theme="__APP_THEME__" data-ver="__APP_VERSION__"><head><script src="/i18n-en.js"></script></head><body>REV_TWO</body></html>', 'utf8')
  const bumped = new Date(Date.now() + 5000)
  utimesSync(indexPath, bumped, bumped)

  const r3 = await (await fetch(origin, { headers: { cookie } })).text()
  assert.match(r3, /REV_TWO/)
  assert.doesNotMatch(r3, /REV_ONE/)
  assert.match(r3, /data-lang="zh"/)
  assert.doesNotMatch(r3, /i18n-en\\.js/)
} finally {
  await server.stopAll()
}
console.log('E2E_INDEX_CACHE_OK')
`)

    const run = spawnSync(process.execPath, [scriptPath], {
      cwd: out,
      encoding: 'utf8',
      timeout: 25_000,
      windowsHide: true,
    })
    assert.equal(run.status, 0, `E2E 缓存测试失败：\nSTDOUT:\n${run.stdout}\nSTDERR:\n${run.stderr}`)
    assert.match(run.stdout, /E2E_INDEX_CACHE_OK/)
  } finally {
    rmSync(out, { recursive: true, force: true })
  }
})
