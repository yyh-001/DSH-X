import assert from 'node:assert/strict'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { isolateUserHome } from './isolated-home.mjs'

// 必须在导入任何依赖 settings.js / filemanager.js 的业务模块前隔离 APP_DIR 与用户目录
const serverRoot = mkdtempSync(join(tmpdir(), 'dsh-detail-apis-'))
const serverHome = join(serverRoot, 'home')
const serverApp = isolateUserHome(serverRoot)
mkdirSync(serverApp, { recursive: true })
const serverPort = await new Promise((resolve) => {
  const probe = createNetServer().listen(0, '127.0.0.1', () => {
    const { port } = probe.address()
    probe.close(() => resolve(port))
  })
})
process.env.PORT = String(serverPort)
writeFileSync(join(serverApp, 'settings.json'), JSON.stringify({
  dataDir: join(serverRoot, 'data'),
  dshHome: serverHome,
  profile: 'web',
  seedMarket: false,
}))

const { clearPluginDetailCache, readPluginDetail } = await import('../src/plugins.js')
const { isConnectionProxyRoute } = await import('../src/routes/remote-proxy.js')

/** 极简本地 Streamable-HTTP MCP 测试桩，支持 initialize 与 tools/list 握手。 */
async function startMockMcpHttpServer() {
  const server = createHttpServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => { raw += chunk })
    req.on('end', () => {
      let rpc = {}
      try { rpc = JSON.parse(raw || '{}') } catch { /* ignore */ }
      res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'test-session-1' })
      if (rpc.method === 'initialize') {
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: rpc.id,
          result: {
            protocolVersion: '2024-11-05',
            serverInfo: { name: 'mock-http-mcp', version: '1.0.0' },
          },
        }))
        return
      }
      if (rpc.method === 'tools/list') {
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: rpc.id,
          result: {
            tools: [{ name: 'ping_tool', description: 'Ping' }],
          },
        }))
        return
      }
      res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id ?? 1, result: {} }))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

test('新增详情与原文保存接口全部位于远端设备代理白名单内', () => {
  for (const route of [
    '/api/plugins/detail',
    '/api/skills/market-detail',
    '/api/mcp/detail',
    '/api/mcp/save-raw',
  ]) {
    assert.equal(isConnectionProxyRoute(route), true, `${route} 必须命中 CONNECTION_PROXY_PREFIXES`)
  }
})

test('readPluginDetail：已安装插件完整元数据、大小写不敏感 README、256 KiB 截断与路径穿越防护', async () => {
  clearPluginDetailCache()
  const root = mkdtempSync(join(tmpdir(), 'dsh-plugin-detail-'))
  try {
    const home = join(root, 'home')
    const profileDir = join(home, 'profiles', 'web')
    const pkgDir = join(profileDir, 'node_modules', 'demo-rich-plugin')
    mkdirSync(join(pkgDir, 'locale'), { recursive: true })

    const longDesc = '这是一段超过一百四十个字符的完整未截断中文插件描述：'.repeat(6)
    const longDescEn = 'Full untruncated English plugin description exceeding 140 characters. '.repeat(4).trim()

    writeFileSync(join(profileDir, 'package.json'), JSON.stringify({
      dependencies: { 'demo-rich-plugin': '2.3.4' },
      dsh: { profile: { bundles: ['demo-rich-plugin'] } },
    }))
    writeFileSync(join(profileDir, 'cordis.patch.yml'), '[]\n')
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({
      name: 'demo-rich-plugin',
      version: '2.3.4',
      description: longDescEn,
      author: { name: 'Alice Dev', email: 'alice@example.com' },
      license: 'MIT',
      homepage: 'https://example.com/demo-rich-plugin',
      repository: { type: 'git', url: 'git+https://github.com/acme/demo-rich-plugin.git' },
      keywords: ['dsh', 'tools', 'demo'],
      dependencies: { 'helper-lib': '^1.0.0' },
      peerDependencies: { '@deepseek-ai/dsh-core': '^0.2.0' },
      dsh: { bundle: { patch: 'cordis.patch.yml' } },
    }))
    writeFileSync(join(pkgDir, 'locale', 'zh.json'), JSON.stringify({
      meta: { title: '丰富测试插件', description: longDesc },
    }))
    writeFileSync(join(pkgDir, 'locale', 'en.json'), JSON.stringify({
      meta: { title: 'Rich Demo Plugin', description: longDescEn },
    }))
    writeFileSync(join(pkgDir, 'cordis.patch.yml'), '- insert:\n    - id: rich-row\n      name: demo-rich-plugin\n')
    writeFileSync(join(pkgDir, 'readme.MD'), '# Rich Demo Plugin\n\nComplete local docs.\n')

    const detailZh = await readPluginDetail({
      dshHome: home,
      profile: 'web',
      name: 'demo-rich-plugin',
      source: 'installed',
      lang: 'zh',
    })
    assert.equal(detailZh.ok, true)
    assert.equal(detailZh.installed, true)
    assert.equal(detailZh.enabled, true)
    assert.equal(detailZh.mounted, true)
    assert.equal(detailZh.version, '2.3.4')
    assert.equal(detailZh.title, '丰富测试插件')
    assert.equal(detailZh.description, longDesc, '详情页描述不得被 140 字符截断')
    assert.ok(detailZh.description.length > 140)
    assert.equal(detailZh.author, 'Alice Dev <alice@example.com>')
    assert.equal(detailZh.license, 'MIT')
    assert.equal(detailZh.homepage, 'https://example.com/demo-rich-plugin')
    assert.equal(detailZh.repository, 'https://github.com/acme/demo-rich-plugin')
    assert.deepEqual(detailZh.keywords, ['dsh', 'tools', 'demo'])
    assert.deepEqual(detailZh.dependencies, { 'helper-lib': '^1.0.0' })
    assert.deepEqual(detailZh.peerDependencies, { '@deepseek-ai/dsh-core': '^0.2.0' })
    assert.deepEqual(detailZh.dsh, { bundle: { patch: 'cordis.patch.yml' } })
    assert.equal(detailZh.pkgDir, pkgDir)
    assert.equal(detailZh.readmeFile, 'readme.MD')
    assert.equal(detailZh.readmeSource, 'local')
    assert.equal(detailZh.readmeTruncated, false)
    assert.match(detailZh.readme, /Complete local docs/)

    const detailEn = await readPluginDetail({
      dshHome: home,
      profile: 'web',
      name: 'demo-rich-plugin',
      source: 'installed',
      lang: 'en',
    })
    assert.equal(detailEn.title, 'Rich Demo Plugin')
    assert.equal(detailEn.description, longDescEn)

    // 超过 256 KiB 的 README 应安全截断
    writeFileSync(join(pkgDir, 'readme.MD'), 'X'.repeat(300 * 1024))
    const bigDetail = await readPluginDetail({ dshHome: home, profile: 'web', name: 'demo-rich-plugin' })
    assert.equal(bigDetail.readmeTruncated, true)
    assert.equal(Buffer.byteLength(bigDetail.readme, 'utf8'), 256 * 1024)

    // 非法包名与路径穿越一律拒绝
    for (const badName of ['', '../outside', '..\\outside', '@scope/../evil', 'a/b/c', '__proto__', 'BAD_CAPS']) {
      await assert.rejects(
        readPluginDetail({ dshHome: home, profile: 'web', name: badName }),
        /插件名不合法/,
        `非法包名应被拦截: ${badName}`
      )
    }

    // 指向包外文件的符号链接 README 不得被读取
    const secretFile = join(root, 'secret.txt')
    writeFileSync(secretFile, 'TOP_SECRET_HOST_CONTENT')
    const symPkgDir = join(profileDir, 'node_modules', 'symlink-trap-pkg')
    mkdirSync(symPkgDir, { recursive: true })
    writeFileSync(join(symPkgDir, 'package.json'), JSON.stringify({ name: 'symlink-trap-pkg', version: '1.0.0' }))
    let symlinkCreated = false
    try {
      symlinkSync(secretFile, join(symPkgDir, 'README.md'))
      symlinkCreated = true
    } catch {
      // Windows 无管理员/开发者模式权限时允许跳过符号链接创建
    }
    if (symlinkCreated) {
      const symDetail = await readPluginDetail({ dshHome: home, profile: 'web', name: 'symlink-trap-pkg', skipRemoteReadme: true })
      assert.equal(symDetail.readme, '', '符号链接越界 README 不得泄漏宿主文件')
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('readPluginDetail：精选/市场插件整合元数据、拉取远端 README 及断网优雅降级', async () => {
  clearPluginDetailCache()
  const curatedPlugin = {
    name: 'dsh-awesome-tool',
    title: '精选工具插件',
    titleEn: 'Awesome Tool Plugin',
    description: '本地精选简介',
    descriptionEn: 'Curated English summary',
    category: 'perf',
    stars: 5,
    installSpec: 'dsh-awesome-tool@github:acme/dsh-awesome-tool',
    sourceTag: 'GitHub',
    icon: 'lucide-rocket',
  }

  // 1. GitHub README 拉取成功
  const okDetail = await readPluginDetail({
    name: 'dsh-awesome-tool',
    source: 'curated',
    curatedPlugin,
    fetchFn: async (url) => {
      if (url.includes('/acme/dsh-awesome-tool/HEAD/README.md')) {
        return new Response('# Awesome Tool\n\nRemote GitHub README.\n')
      }
      return new Response('', { status: 404 })
    },
    updateSource: 'direct',
  })
  assert.equal(okDetail.ok, true)
  assert.equal(okDetail.installed, false)
  assert.equal(okDetail.title, '精选工具插件')
  assert.equal(okDetail.sourceTag, 'GitHub')
  assert.equal(okDetail.repository, 'https://github.com/acme/dsh-awesome-tool')
  assert.equal(okDetail.readmeSource, 'github')
  assert.match(okDetail.readme, /Remote GitHub README/)

  // 2. 市场插件 + 断网优雅降级（不影响返回基础元数据）
  clearPluginDetailCache()
  const offlineDetail = await readPluginDetail({
    name: 'dsh-offline-pkg',
    source: 'market',
    marketEntry: {
      name: 'dsh-offline-pkg',
      title: 'Offline Market Plugin',
      description: 'From market index',
      version: '1.4.0',
      author: 'maker',
      homepage: 'https://example.com/offline',
      installSpec: 'dsh-offline-pkg@1.4.0',
      sourceType: 'npm',
      icon: 'https://avatars.githubusercontent.com/maker?s=96',
    },
    fetchFn: async () => { throw new Error('offline') },
    readmeTimeoutMs: 1200,
  })
  assert.equal(offlineDetail.ok, true)
  assert.equal(offlineDetail.version, '1.4.0')
  assert.equal(offlineDetail.author, 'maker')
  assert.equal(offlineDetail.description, 'From market index')
  assert.equal(offlineDetail.readme, '')

  // 3. monorepo 内的 npm 插件应优先读取随包发布的 jsDelivr README，而非误读整个 monorepo 根仓库的 README
  clearPluginDetailCache()
  const monoDetail = await readPluginDetail({
    name: 'dsh-x-desktop-notify',
    source: 'curated',
    curatedPlugin: {
      name: 'dsh-x-desktop-notify',
      title: '原生通知',
      version: '0.1.1',
      repository: 'https://github.com/yyh-001/DSH-X',
    },
    fetchFn: async (url) => {
      if (url.includes('/dsh-x-desktop-notify/latest')) {
        return new Response(JSON.stringify({
          name: 'dsh-x-desktop-notify',
          version: '0.1.1',
          repository: { type: 'git', url: 'git+https://github.com/yyh-001/DSH-X.git' },
        }))
      }
      if (url.includes('jsdelivr.net/npm/dsh-x-desktop-notify/README.md')) {
        return new Response('# dsh-x-desktop-notify\n\nPackage own README.\n')
      }
      if (url.includes('/yyh-001/DSH-X/HEAD/README.md')) {
        return new Response('# DSH-X\n\nMonorepo root README.\n')
      }
      return new Response('', { status: 404 })
    },
    updateSource: 'direct',
  })
  assert.equal(monoDetail.readmeSource, 'npm')
  assert.match(monoDetail.readme, /Package own README/)
  assert.doesNotMatch(monoDetail.readme, /Monorepo root README/)
})

test('HTTP API 端到端：插件/技能/MCP 详情、MCP 分类精选、save-raw、forceReplace/adoptToInsert 与探测缓存', async (t) => {
  const root = serverRoot
  const home = serverHome
  const mockMcp = await startMockMcpHttpServer()
  t.after(() => mockMcp.close())
  t.after(() => rmSync(root, { recursive: true, force: true }))

  // 准备一个已安装插件与一个含顶层 opaque 条目 + 可探测 HTTP 条目的 cordis.patch.yml
  const profileDir = join(home, 'profiles', 'web')
  const pkgDir = join(profileDir, 'node_modules', 'demo-plugin')
  mkdirSync(pkgDir, { recursive: true })
  writeFileSync(join(profileDir, 'package.json'), JSON.stringify({
    dependencies: { 'demo-plugin': '1.2.0' },
    dsh: { profile: { bundles: ['demo-plugin'] } },
  }))
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({
    name: 'demo-plugin',
    version: '1.2.0',
    description: 'Detailed plugin description for HTTP endpoint verification.',
    author: 'Tester',
    license: 'Apache-2.0',
    dsh: { bundle: { patch: 'cordis.patch.yml' } },
  }))
  writeFileSync(join(pkgDir, 'cordis.patch.yml'), '- insert:\n    - id: demo-row\n      name: demo-plugin\n')
  writeFileSync(join(pkgDir, 'README.md'), '# Demo Plugin\n\nHello from README.\n')

  writeFileSync(join(profileDir, 'cordis.patch.yml'), [
    '- id: top-opaque',
    "  name: '@deepseek-ai/dsh-mcp-client'",
    '  disabled: true',
    '  config:',
    '    serverName: firecrawl',
    '    transport: streamable-http',
    '    url: https://mcp.firecrawl.dev/v2/mcp',
    '    headers:',
    '      Authorization: !!js process.env.FC_KEY',
    '# ==== dshx-mcp:begin mock-http ====',
    '- insert:',
    `    - ${JSON.stringify({
      id: 'dshx-mcp-mock-http',
      name: '@deepseek-ai/dsh-mcp-client',
      config: { serverName: 'mock-http', transport: 'streamable-http', url: mockMcp.url },
    })}`,
    '# ==== dshx-mcp:end ====',
    '',
  ].join('\n'))

  const server = await import('../src/server.js')
  const origin = await server.startServer()
  t.after(() => server.stopAll())

  const getJson = async (path, expectedStatus = 200) => {
    const res = await fetch(origin + path, { headers: { origin } })
    const data = await res.json()
    assert.equal(res.status, expectedStatus, `${path}: ${JSON.stringify(data)}`)
    return data
  }
  const postJson = async (path, body, expectedStatus = 200, customOrigin = origin) => {
    const res = await fetch(origin + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: customOrigin },
      body: JSON.stringify(body),
    })
    const data = await res.json()
    assert.equal(res.status, expectedStatus, `${path}: ${JSON.stringify(data)}`)
    return data
  }

  // 1. GET /api/plugins/detail
  const plugDetail = await getJson('/api/plugins/detail?name=demo-plugin&profile=web&source=installed')
  assert.equal(plugDetail.ok, true)
  assert.equal(plugDetail.name, 'demo-plugin')
  assert.equal(plugDetail.version, '1.2.0')
  assert.equal(plugDetail.license, 'Apache-2.0')
  assert.equal(plugDetail.installed, true)
  assert.equal(plugDetail.enabled, true)
  assert.match(plugDetail.readme, /Hello from README/)
  await getJson('/api/plugins/detail?name=../outside&profile=web', 400)
  await getJson('/api/plugins/detail?name=demo-plugin&profile=../bad', 400)

  // 2. GET /api/skills/market-detail（内置技能离线可读 + 路径穿越拒绝）
  const skillDetail = await getJson('/api/skills/market-detail?source=dsh-x/builtin&skillId=dshx-cli')
  assert.equal(skillDetail.ok, true)
  assert.equal(skillDetail.builtin, true)
  assert.ok(skillDetail.content.includes('dshx'))
  await getJson('/api/skills/market-detail?source=dsh-x/builtin&skillId=../secret', 400)
  await getJson('/api/skills/market-detail?source=../evil/repo&skillId=demo', 400)

  // 3. GET /api/mcp-market?mode=curated 返回 categories + 16 条精选
  const mcpMarket = await getJson('/api/mcp-market?mode=curated')
  assert.equal(mcpMarket.categories.length, 5)
  assert.equal(mcpMarket.items.length, 16)

  // 4. GET /api/mcp/detail 返回 rawYaml、opaqueAll 与 curatedMeta
  const mcpDetail = await getJson('/api/mcp/detail?serverName=firecrawl&id=top-opaque&profile=web')
  assert.equal(mcpDetail.ok, true)
  assert.equal(mcpDetail.server.id, 'top-opaque')
  assert.match(mcpDetail.rawYaml, /Authorization: !!js process\.env\.FC_KEY/)
  assert.ok(mcpDetail.opaqueAll.length >= 1)
  assert.equal(mcpDetail.curatedMeta?.name, 'firecrawl')
  await getJson('/api/mcp/detail?serverName=no-such-mcp&profile=web', 404)

  // 5. POST /api/mcp/save-raw：CSRF 校验 + 非法 YAML 拒绝 + 合法原文保存
  await postJson('/api/mcp/save-raw', { id: 'top-opaque', serverName: 'firecrawl', rawYaml: '- id: x\n' }, 403, 'https://evil.example')
  await postJson('/api/mcp/save-raw', { id: 'top-opaque', serverName: 'firecrawl', rawYaml: 'invalid yaml line\n', profile: 'web' }, 400)
  const rawSaved = await postJson('/api/mcp/save-raw', {
    id: 'top-opaque',
    serverName: 'firecrawl',
    profile: 'web',
    rawYaml: mcpDetail.rawYaml.replace('process.env.FC_KEY', 'process.env.FC_KEY_2'),
  })
  assert.equal(rawSaved.ok, true)
  assert.match(readFileSync(join(profileDir, 'cordis.patch.yml'), 'utf8'), /FC_KEY_2/)

  // 6. POST /api/mcp/save：默认拒写 opaque，传 forceReplace + adoptToInsert 转为标准 insert 托管块
  await postJson('/api/mcp/save', {
    id: 'top-opaque',
    serverName: 'firecrawl',
    transport: 'streamable-http',
    url: 'https://mcp.firecrawl.dev/v2/mcp',
    profile: 'web',
  }, 400)
  const migrated = await postJson('/api/mcp/save', {
    id: 'top-opaque',
    serverName: 'firecrawl',
    transport: 'streamable-http',
    url: 'https://mcp.firecrawl.dev/v2/mcp',
    headers: { Authorization: 'Bearer fc-ok' },
    forceReplace: true,
    adoptToInsert: true,
    profile: 'web',
  })
  assert.equal(migrated.ok, true)
  assert.equal(migrated.migratedToInsert, true)
  const migratedSrv = migrated.servers.find((s) => s.id === 'top-opaque')
  assert.equal(migratedSrv.source, 'dshx')
  assert.equal(migratedSrv.inserted, true)
  assert.equal(migratedSrv.disabled, true)

  // 7. POST /api/mcp/probe 单台探测 + 内存缓存随 GET /api/mcp 与 GET /api/mcp/detail 返回
  const probed = await postJson('/api/mcp/probe', { serverNames: ['mock-http'], profile: 'web', timeoutMs: 5000 })
  assert.equal(probed.ok, true)
  assert.equal(probed.results.length, 1)
  assert.equal(probed.results[0].ok, true)
  assert.equal(probed.results[0].id, 'dshx-mcp-mock-http')
  assert.deepEqual(probed.results[0].tools, ['ping_tool'])
  assert.ok(probed.results[0].probedAt > 0)

  const mcpList = await getJson('/api/mcp?profile=web')
  assert.equal(mcpList.probeResults['dshx-mcp-mock-http']?.ok, true)
  assert.equal(mcpList.probeResults['mock-http']?.ok, true)

  const mockDetail = await getJson('/api/mcp/detail?serverName=mock-http&id=dshx-mcp-mock-http&profile=web')
  assert.equal(mockDetail.probe?.ok, true)
  assert.deepEqual(mockDetail.probe?.tools, ['ping_tool'])

  // 删除后同步清掉缓存中的探测条目
  const afterRemove = await postJson('/api/mcp/remove', { serverName: 'mock-http', id: 'dshx-mcp-mock-http', profile: 'web' })
  assert.equal(afterRemove.probeResults['dshx-mcp-mock-http'], undefined)
})
