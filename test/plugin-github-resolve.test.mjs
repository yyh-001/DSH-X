/**
 * GitHub 仓库链接 / owner/repo 简写 / 本地 .tgz 插件源解析与接口集成测试（#121）。
 *
 * 100% 离线运行：使用本地 node:http 假 GitHub（raw + API）和假 npm registry，
 * 不访问任何外网地址；且在导入 server.js / plugins-packs.js 前先隔离用户目录。
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import { gzipSync } from 'node:zlib'
import {
  isValidNpmPackageName,
  parseGithubPluginSource,
  resolveLocalPluginSpec,
} from '../src/plugins.js'
import { readEnDict } from './helpers/frontend-source.mjs'
import { isolateUserHome } from './isolated-home.mjs'

/** 构造一份合法的 POSIX ustar .tgz 压缩包（零外部依赖，用于离线测试本地 .tgz 解析）。 */
function makeTgz(entries) {
  const blocks = []
  for (const [name, content] of Object.entries(entries)) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8')
    const header = Buffer.alloc(512, 0)
    header.write(name, 0, 100, 'utf8')
    header.write('0000644\0', 100, 8, 'ascii')
    header.write('0000000\0', 108, 8, 'ascii')
    header.write('0000000\0', 116, 8, 'ascii')
    header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii')
    header.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136, 12, 'ascii')
    header.fill(0x20, 148, 156)
    header[156] = 0x30
    header.write('ustar\0', 257, 6, 'ascii')
    header.write('00', 263, 2, 'ascii')
    let checksum = 0
    for (let i = 0; i < 512; i += 1) checksum += header[i]
    header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii')
    blocks.push(header)
    if (data.length > 0) {
      blocks.push(data)
      const rem = data.length % 512
      if (rem) blocks.push(Buffer.alloc(512 - rem, 0))
    }
  }
  blocks.push(Buffer.alloc(1024, 0))
  return gzipSync(Buffer.concat(blocks))
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createNetServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => resolve(port))
    })
  })
}

/** 启动本地假 GitHub 服务器：同时模拟 raw（/raw/:o/:r/:ref/package.json）和 API（/api/repos/:o/:r）。 */
async function startFakeGithub(repos) {
  const hits = []
  const server = createServer((req, res) => {
    const reqUrl = new URL(req.url, 'http://127.0.0.1')
    hits.push(reqUrl.pathname)
    if (reqUrl.pathname.startsWith('/raw/')) {
      const rest = reqUrl.pathname.slice('/raw/'.length)
      const parts = rest.split('/')
      const slug = `${parts[0]}/${parts[1]}`
      const file = parts.at(-1)
      const branch = parts.slice(2, -1).join('/')
      const entry = repos[slug]
      if (!entry || file !== 'package.json' || !Object.hasOwn(entry.branches || {}, branch)) {
        res.writeHead(404, { 'content-type': 'text/plain' })
        res.end('404: Not Found')
        return
      }
      const body = entry.branches[branch]
      if (body && typeof body === 'object' && typeof body.status === 'number') {
        res.writeHead(body.status, { 'content-type': 'text/plain' })
        res.end(body.text || '')
        return
      }
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
      res.end(typeof body === 'string' ? body : JSON.stringify(body))
      return
    }
    if (reqUrl.pathname.startsWith('/api/repos/')) {
      const slug = reqUrl.pathname.slice('/api/repos/'.length)
      const entry = repos[slug]
      if (!entry) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ message: 'Not Found' }))
        return
      }
      if (typeof entry.apiStatus === 'number' && entry.apiStatus !== 200) {
        res.writeHead(entry.apiStatus, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ message: 'Error' }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ full_name: slug, default_branch: entry.defaultBranch || 'main' }))
      return
    }
    res.writeHead(404)
    res.end('not found')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  return {
    rawBaseUrl: `${origin}/raw`,
    apiBaseUrl: `${origin}/api`,
    hits,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

/** 启动本地假 npm registry（支持普通包与 @scope/pkg）。 */
async function startFakeRegistry(packages) {
  const hits = []
  const server = createServer((req, res) => {
    const raw = decodeURIComponent(req.url.slice(1).split('?')[0])
    hits.push(raw)
    const entry = packages[raw]
    if (!entry) {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Not found' }))
      return
    }
    const versions = Object.fromEntries((entry.versions || []).map((v) => [v, { name: raw, version: v }]))
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ name: raw, 'dist-tags': entry.tags || {}, versions }))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    hits,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

// ---------------------------------------------------------------- 1. 纯函数解析与安全校验

test('parseGithubPluginSource：准确解析各种 GitHub URL 形态与 owner/repo 简写', () => {
  const cases = [
    ['https://github.com/octo/dsh-x-demo', { owner: 'octo', repo: 'dsh-x-demo', ref: '', explicitGithub: false }],
    ['http://github.com/octo/dsh-x-demo', { owner: 'octo', repo: 'dsh-x-demo', ref: '', explicitGithub: false }],
    ['https://www.github.com/octo/dsh-x-demo/', { owner: 'octo', repo: 'dsh-x-demo', ref: '', explicitGithub: false }],
    ['https://github.com/octo/dsh-x-demo.git', { owner: 'octo', repo: 'dsh-x-demo', ref: '', explicitGithub: false }],
    ['https://github.com/octo/dsh-x-demo.git/', { owner: 'octo', repo: 'dsh-x-demo', ref: '', explicitGithub: false }],
    ['https://github.com/octo/dsh-x-demo/tree/main', { owner: 'octo', repo: 'dsh-x-demo', ref: 'main', explicitGithub: false }],
    ['https://github.com/octo/dsh-x-demo/tree/feat/v2/', { owner: 'octo', repo: 'dsh-x-demo', ref: 'feat/v2', explicitGithub: false }],
    ['https://github.com/octo/dsh-x-demo#v1.2.3', { owner: 'octo', repo: 'dsh-x-demo', ref: 'v1.2.3', explicitGithub: false }],
    ['https://github.com/octo/dsh-x-demo#readme', { owner: 'octo', repo: 'dsh-x-demo', ref: '', explicitGithub: false }],
    ['https://github.com/octo/dsh-x-demo?tab=readme-ov-file#install', { owner: 'octo', repo: 'dsh-x-demo', ref: '', explicitGithub: false }],
    ['https://github.com/octo/dsh-x-demo/releases', { owner: 'octo', repo: 'dsh-x-demo', ref: '', explicitGithub: false }],
    ['https://github.com/octo/dsh-x-demo/releases/latest', { owner: 'octo', repo: 'dsh-x-demo', ref: '', explicitGithub: false }],
    ['https://github.com/octo/dsh-x-demo/releases/tag/v2.0.0', { owner: 'octo', repo: 'dsh-x-demo', ref: 'v2.0.0', explicitGithub: false }],
    ['https://github.com/octo/dsh-x-demo/commit/0123456789abcdef', { owner: 'octo', repo: 'dsh-x-demo', ref: '0123456789abcdef', explicitGithub: false }],
    ['github.com/octo/dsh-x-demo', { owner: 'octo', repo: 'dsh-x-demo', ref: '', explicitGithub: false }],
    ['www.github.com/octo/dsh-x-demo/tree/canary', { owner: 'octo', repo: 'dsh-x-demo', ref: 'canary', explicitGithub: false }],
    ['octo/dsh-x-demo', { owner: 'octo', repo: 'dsh-x-demo', ref: '', explicitGithub: false }],
    ['octo/dsh-x-demo.git', { owner: 'octo', repo: 'dsh-x-demo', ref: '', explicitGithub: false }],
    ['octo/dsh-x-demo#dev', { owner: 'octo', repo: 'dsh-x-demo', ref: 'dev', explicitGithub: false }],
    ['github:octo/dsh-x-demo', { owner: 'octo', repo: 'dsh-x-demo', ref: '', explicitGithub: true }],
    ['github:octo/dsh-x-demo#v1.0.0', { owner: 'octo', repo: 'dsh-x-demo', ref: 'v1.0.0', explicitGithub: true }],
    ['git+https://github.com/octo/dsh-x-demo.git#v1.0.0', { owner: 'octo', repo: 'dsh-x-demo', ref: 'v1.0.0', explicitGithub: true }],
  ]
  for (const [input, expected] of cases) {
    const parsed = parseGithubPluginSource(input)
    assert.ok(parsed, `应当识别为 GitHub 源：${input}`)
    assert.deepEqual(
      { owner: parsed.owner, repo: parsed.repo, ref: parsed.ref, explicitGithub: parsed.explicitGithub },
      expected,
      input,
    )
  }
})

test('parseGithubPluginSource：不误判 @scope/pkg、npm 包名、pkg@spec、本地路径、.tgz 与直链', () => {
  const nonGithub = [
    '',
    '   ',
    null,
    undefined,
    'dsh-x-memory',
    'dsh-x-memory@0.1.1',
    'dsh-x-memory@^1.0.0',
    'dsh-x-memory@latest',
    '@scope/pkg',
    '@scope/pkg@1.2.3',
    '@scope/pkg@^2.0.0',
    '@deepseek-ai/dsh-web-app',
    'dsh-x-gh@github:octo/dsh-x-gh',
    'dsh-x-gh@github:octo/dsh-x-gh#0123456789abcdef',
    '@acme/dsh-git-helper@git+https://github.com/acme/dsh-git-helper.git#sha&path:/packages/plugin',
    'dsh-x-local@file:/abs/path/foo.tgz',
    'dsh-x-local@link:/abs/dir',
    'file:/abs/path/foo.tgz',
    'link:/abs/dir',
    'portal:/abs/dir',
    './local/plugin',
    '../local/plugin',
    '/abs/path/plugin.tgz',
    'C:\\plugins\\demo.tgz',
    'D:/plugins/demo',
    'dist/my-plugin.tgz',
    'packs/my-plugin.tar.gz',
    'packs/my-pack.dspack',
    'packs/my-pack.zip',
    'https://example.com/my-plugin-1.0.0.tgz',
    'https://gitlab.com/octo/dsh-x-demo',
    'https://github.com/octo/dsh-x-demo/releases/download/v1.0.0/dsh-x-demo-1.0.0.tgz',
    'https://github.com/octo/dsh-x-demo/archive/refs/tags/v1.0.0.tar.gz',
    'https://github.com/octo/dsh-x-demo/archive/main.zip',
    'git@github.com:octo/dsh-x-demo.git',
  ]
  for (const input of nonGithub) {
    assert.equal(parseGithubPluginSource(input), null, `不应误判为 GitHub 源：${String(input)}`)
  }
})

test('parseGithubPluginSource & isValidNpmPackageName：拒绝注入、路径穿越与非法 GitHub / npm 名称', () => {
  const malicious = [
    'https://github.com/',
    'https://github.com/only-owner',
    'https://github.com/octo/../evil/repo',
    'https://github.com/octo/%2e%2e/evil',
    'https://github.com/-octo/repo',
    'https://github.com/octo/-repo',
    'https://github.com/octo/.git',
    'https://github.com/octo/repo;rm -rf /',
    'https://github.com/octo/repo$(whoami)',
    'https://github.com/octo/repo/tree/../../etc/passwd',
    'https://github.com/octo/repo/tree/-c',
    'https://github.com/octo/repo/tree/',
    'https://github.com/octo/repo/blob/main/package.json',
    'https://github.com/octo/repo/issues/121',
    'https://user:pass@github.com/octo/repo',
    'https://github.com:8443/octo/repo',
    'github.com/only-owner',
    'github:-octo/repo',
    'github:octo/repo;id',
    'github:octo/repo#../bad',
    '-octo/repo',
    'octo/-repo',
    'octo/..',
    'octo/.git',
    'octo/repo;id',
    'octo/repo$(whoami)',
    'octo/repo --upload-pack=x',
    'octo/repo#../secret',
  ]
  for (const input of malicious) {
    assert.throws(() => parseGithubPluginSource(input), Error, `应拒绝恶意或残缺 GitHub 输入：${input}`)
  }

  assert.equal(isValidNpmPackageName('dsh-x-demo'), true)
  assert.equal(isValidNpmPackageName('@acme/dsh_plugin.v2'), true)
  for (const bad of ['', 'UPPER-CASE', '.hidden', '_private', '__proto__', 'constructor', 'prototype', 'a..b', '../evil', 'pkg;id', 'pkg$(x)', 'a b', 'a'.repeat(215), null]) {
    assert.equal(isValidNpmPackageName(bad), false, `非法包名应被拦截：${String(bad)}`)
  }
})

test('resolveLocalPluginSpec：支持裸本地目录与 .tgz 压缩包并拒绝相对路径与非法清单', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-local-plugin-spec-'))
  try {
    const dir = join(root, 'my-dir-plugin')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'dsh-x-local-dir', version: '0.1.0' }))
    const resolvedDir = resolveLocalPluginSpec(dir)
    assert.equal(resolvedDir.name, 'dsh-x-local-dir')
    assert.equal(resolvedDir.envSpec, `dsh-x-local-dir@file:${dir.replace(/\\/g, '/')}`)
    assert.equal(resolvedDir.installSpec, `file:${dir.replace(/\\/g, '/')}`)

    const tgz = join(root, 'my-pack-1.0.0.tgz')
    writeFileSync(tgz, makeTgz({
      'package/package.json': JSON.stringify({ name: '@acme/local-tgz', version: '1.0.0' }),
      'package/index.js': 'export default {}\n',
    }))
    const resolvedTgz = resolveLocalPluginSpec(tgz)
    assert.equal(resolvedTgz.name, '@acme/local-tgz')
    assert.equal(resolvedTgz.envSpec, `@acme/local-tgz@file:${tgz.replace(/\\/g, '/')}`)

    assert.throws(() => resolveLocalPluginSpec('./relative.tgz'), /绝对路径/)
    assert.throws(() => resolveLocalPluginSpec('dist/relative.tgz'), /绝对路径/)
    assert.throws(() => resolveLocalPluginSpec(join(root, 'not-exist.tgz')), /找不到本地插件路径/)

    const officialTgz = join(root, 'official.tgz')
    writeFileSync(officialTgz, makeTgz({ 'package/package.json': JSON.stringify({ name: '@deepseek-ai/dsh-web-app', version: '1.0.0' }) }))
    assert.throws(() => resolveLocalPluginSpec(officialTgz), /官方组件/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// 注意：settings.js / server.js 在导入时会按 HOME 绑定设置目录，需在文件顶层先隔离一次。
const TEST_ROOT = mkdtempSync(join(tmpdir(), 'dsh-gh-plugin-suite-'))
const TEST_APP = isolateUserHome(TEST_ROOT)
const TEST_HOME = join(TEST_ROOT, 'home')
const TEST_DATA = join(TEST_ROOT, 'data')
mkdirSync(TEST_APP, { recursive: true })
test.after(() => {
  try { rmSync(TEST_ROOT, { recursive: true, force: true }) } catch { /* ignore */ }
})

// ---------------------------------------------------------------- 2. 离线异步解析器（本地假服务器）

test('resolveGithubPluginSpec：离线假服务器覆盖 npm 命中、GitHub 回退、分支回退与明确报错', async (t) => {
  const { resolveGithubPluginSpec } = await import('../src/services/plugins-packs.js')

  const github = await startFakeGithub({
    'octo/published-plugin': {
      defaultBranch: 'main',
      branches: {
        main: { name: 'dsh-x-published', version: '1.4.0', description: 'Published on npm' },
        canary: { name: 'dsh-x-published', version: '2.0.0-canary.1' },
      },
    },
    'octo/master-only-plugin': {
      defaultBranch: 'master',
      branches: {
        master: { name: 'dsh-x-master-only', version: '0.3.0' },
      },
    },
    'octo/custom-branch-plugin': {
      defaultBranch: 'develop',
      branches: {
        develop: { name: '@acme/dsh-develop', version: '0.5.0' },
      },
    },
    'octo/no-manifest': {
      defaultBranch: 'main',
      branches: {},
    },
    'octo/missing-name': {
      defaultBranch: 'main',
      branches: {
        main: { version: '1.0.0' },
      },
    },
    'octo/bad-json': {
      defaultBranch: 'main',
      branches: {
        main: '{ not-json',
      },
    },
    'octo/evil-name': {
      defaultBranch: 'main',
      branches: {
        main: { name: 'evil; rm -rf /', version: '1.0.0' },
      },
    },
    'octo/official-spoof': {
      defaultBranch: 'main',
      branches: {
        main: { name: '@deepseek-ai/dsh-web-app', version: '9.9.9' },
      },
    },
  })
  const registry = await startFakeRegistry({
    'dsh-x-published': { tags: { latest: '1.4.2' }, versions: ['1.4.0', '1.4.2'] },
  })
  t.after(async () => {
    await github.close()
    await registry.close()
  })

  const opts = {
    rawBaseUrl: github.rawBaseUrl,
    apiBaseUrl: github.apiBaseUrl,
    registryBaseUrl: registry.url,
  }

  await t.test('仓库插件已在 npm 发布：优先解析为 npm 精确版本', async () => {
    const res = await resolveGithubPluginSpec('https://github.com/octo/published-plugin', opts)
    assert.equal(res.kind, 'github')
    assert.equal(res.source, 'npm')
    assert.equal(res.name, 'dsh-x-published')
    assert.equal(res.version, '1.4.2')
    assert.equal(res.branch, 'main')
    assert.equal(res.envSpec, 'dsh-x-published@1.4.2')
    assert.equal(res.installSpec, 'dsh-x-published@1.4.2')
  })

  await t.test('显式 /tree/<分支> 或 github: 坐标：不替换为 npm，保留 GitHub 坐标与分支', async () => {
    const byTree = await resolveGithubPluginSpec('https://github.com/octo/published-plugin/tree/canary', opts)
    assert.equal(byTree.source, 'github')
    assert.equal(byTree.ref, 'canary')
    assert.equal(byTree.envSpec, 'dsh-x-published@github:octo/published-plugin#canary')
    assert.equal(byTree.installSpec, 'github:octo/published-plugin#canary')

    const byExplicit = await resolveGithubPluginSpec('github:octo/published-plugin', opts)
    assert.equal(byExplicit.source, 'github')
    assert.equal(byExplicit.envSpec, 'dsh-x-published@github:octo/published-plugin')
    assert.equal(byExplicit.installSpec, 'github:octo/published-plugin')
  })

  await t.test('仅在 master 分支且未发布到 npm：回退 master 并生成 pkg@github:owner/repo', async () => {
    const res = await resolveGithubPluginSpec('octo/master-only-plugin', opts)
    assert.equal(res.source, 'github')
    assert.equal(res.branch, 'master')
    assert.equal(res.name, 'dsh-x-master-only')
    assert.equal(res.envSpec, 'dsh-x-master-only@github:octo/master-only-plugin')
    assert.equal(res.installSpec, 'github:octo/master-only-plugin')
  })

  await t.test('非 main/master 默认分支：经 GitHub API 发现 default_branch 并成功读取 scoped 包名', async () => {
    const res = await resolveGithubPluginSpec('github.com/octo/custom-branch-plugin.git', opts)
    assert.equal(res.source, 'github')
    assert.equal(res.branch, 'develop')
    assert.equal(res.name, '@acme/dsh-develop')
    assert.equal(res.envSpec, '@acme/dsh-develop@github:octo/custom-branch-plugin')
    assert.equal(res.installSpec, 'github:octo/custom-branch-plugin')
  })

  await t.test('明确报错：缺少 package.json、仓库不存在、缺 name、非法 JSON、注入包名、官方包、网络不通', async () => {
    await assert.rejects(() => resolveGithubPluginSpec('octo/no-manifest', opts), /根目录没有 package\.json/)
    await assert.rejects(() => resolveGithubPluginSpec('octo/does-not-exist', opts), /找不到 GitHub 仓库/)
    await assert.rejects(() => resolveGithubPluginSpec('https://github.com/octo/published-plugin/tree/no-such-branch', opts), /分支或标签「no-such-branch」中找不到 package\.json/)
    await assert.rejects(() => resolveGithubPluginSpec('octo/published-plugin#no-such-branch', opts), /分支或标签「no-such-branch」中找不到 package\.json/)
    await assert.rejects(() => resolveGithubPluginSpec('octo/missing-name', opts), /缺少有效的 name 字段/)
    await assert.rejects(() => resolveGithubPluginSpec('octo/bad-json', opts), /package\.json 格式无效/)
    await assert.rejects(() => resolveGithubPluginSpec('octo/evil-name', opts), /不符合 npm 包名规范/)
    await assert.rejects(() => resolveGithubPluginSpec('octo/official-spoof', opts), /官方组件/)

    const closedPort = await freePort()
    await assert.rejects(
      () => resolveGithubPluginSpec('octo/published-plugin', {
        rawBaseUrl: `http://127.0.0.1:${closedPort}/raw`,
        apiBaseUrl: `http://127.0.0.1:${closedPort}/api`,
        registryBaseUrl: registry.url,
        timeoutMs: 2000,
      }),
      /无法访问 GitHub.*检查网络或代理设置/,
    )
  })
})

// ---------------------------------------------------------------- 3. 完整 HTTP API 集成测试

test('服务端集成：/api/plugins/resolve、/api/environments/plugins/add 与 /api/plugins/add 均支持 GitHub 链接与 owner/repo', async (t) => {
  const root = TEST_ROOT
  const app = TEST_APP
  const home = TEST_HOME
  const data = TEST_DATA
  const calls = join(root, 'commands.jsonl')
  writeFileSync(calls, '')

  const VERSION = '0.2.0'
  const OFFICIAL = '@deepseek-ai/dsh-web-app'
  const lib = join(data, 'versions', VERSION, 'node_modules', '@deepseek-ai', 'dsh', 'lib')
  mkdirSync(lib, { recursive: true })
  // 假 dsh：支持 npm spec、github:owner/repo 与 file: 安装，用于全离线端到端断言
  writeFileSync(join(lib, 'bin.js'), `
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const args = process.argv.slice(2)
if (args[0] === 'plugin') {
  const profile = args[args.indexOf('--profile') + 1]
  const dir = join(process.env.DSH_HOME, 'profiles', profile)
  const pkgFile = join(dir, 'package.json')
  const pkg = JSON.parse(readFileSync(pkgFile, 'utf8'))
  const verbAt = args.findIndex((value) => value === 'add' || value === 'remove' || value === 'install')
  const verb = args[verbAt]
  const spec = verb === 'install' ? '' : (args[verbAt + 1] === '-w' ? args[verbAt + 2] : args[verbAt + 1])
  appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ verb, spec }) + '\\n')
  if (verb === 'add') {
    let name, version
    if (spec.startsWith('github:')) {
      const repoName = spec.slice('github:'.length).split('#')[0].split('/')[1]
      name = repoName === 'gh-only-repo' ? 'dsh-x-gh-only' : repoName
      version = spec
    } else {
      const match = /^(@[^/@]+\\/[^@/]+|[^@/]+)(?:@(.+))?$/.exec(spec)
      name = match[1]
      version = match[2] || '1.0.0'
    }
    pkg.dependencies = { ...pkg.dependencies, [name]: version }
    const target = join(dir, 'node_modules', name)
    if (!existsSync(join(target, 'package.json'))) {
      mkdirSync(target, { recursive: true })
      writeFileSync(join(target, 'package.json'), JSON.stringify({ name, version, dsh: { bundle: { patch: 'cordis.patch.yml' } } }))
      writeFileSync(join(target, 'cordis.patch.yml'), '- insert:\\n    - id: row-' + name.replace(/[^a-z0-9-]/gi, '-') + '\\n      name: ' + name + '\\n')
    }
    writeFileSync(pkgFile, JSON.stringify(pkg, null, 2))
  }
}
`)
  writeFileSync(join(data, 'config.json'), JSON.stringify({ versions: [VERSION] }))

  const webDir = join(home, 'profiles', 'web')
  mkdirSync(join(webDir, 'node_modules', OFFICIAL), { recursive: true })
  writeFileSync(join(webDir, 'package.json'), JSON.stringify({
    dependencies: { [OFFICIAL]: VERSION },
    dsh: { profile: { bundles: [OFFICIAL] } },
  }, null, 2))
  writeFileSync(join(webDir, 'cordis.patch.yml'), '[]\n')
  writeFileSync(join(webDir, 'node_modules', OFFICIAL, 'package.json'), JSON.stringify({ name: OFFICIAL, version: VERSION }))

  const github = await startFakeGithub({
    'octo/pub-repo': {
      defaultBranch: 'main',
      branches: {
        main: { name: 'dsh-x-pub', version: '2.4.0' },
        canary: { name: 'dsh-x-pub', version: '2.5.0-canary.1' },
      },
    },
    'octo/gh-only-repo': {
      defaultBranch: 'main',
      branches: {
        main: { name: 'dsh-x-gh-only', version: '0.1.0' },
      },
    },
    'octo/empty-repo': {
      defaultBranch: 'main',
      branches: {},
    },
  })
  const registry = await startFakeRegistry({
    '@deepseek-ai/dsh': { tags: { latest: VERSION }, versions: [VERSION] },
    'dsh-x-pub': { tags: { latest: '2.4.0' }, versions: ['2.4.0'] },
    '@acme/scoped-pkg': { tags: { latest: '1.2.3' }, versions: ['1.2.3'] },
  })

  const prevEnv = {
    PORT: process.env.PORT,
    DSH_VERSIONS_DATA: process.env.DSH_VERSIONS_DATA,
    npm_config_registry: process.env.npm_config_registry,
    DSH_GITHUB_RAW_BASE: process.env.DSH_GITHUB_RAW_BASE,
    DSH_GITHUB_API_BASE: process.env.DSH_GITHUB_API_BASE,
  }
  const port = await freePort()
  process.env.PORT = String(port)
  process.env.DSH_VERSIONS_DATA = data
  process.env.npm_config_registry = registry.url
  process.env.DSH_GITHUB_RAW_BASE = github.rawBaseUrl
  process.env.DSH_GITHUB_API_BASE = github.apiBaseUrl

  writeFileSync(join(app, 'settings.json'), JSON.stringify({
    dataDir: data,
    dshHome: home,
    profile: 'web',
    seedMarket: false,
    systemPath: false,
    downloadSource: 'official',
  }))

  const server = await import('../src/server.js')
  const origin = await server.startServer()
  t.after(async () => {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    await server.stopAll()
    await github.close()
    await registry.close()
  })

  const postApi = async (path, body) => {
    const res = await fetch(origin + path, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    return { status: res.status, data: await res.json() }
  }
  const commands = () => readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))

  // 1. POST /api/plugins/resolve
  const rPub = await postApi('/api/plugins/resolve', { spec: 'https://github.com/octo/pub-repo' })
  assert.equal(rPub.status, 200, JSON.stringify(rPub))
  assert.equal(rPub.data.source, 'npm')
  assert.equal(rPub.data.envSpec, 'dsh-x-pub@2.4.0')

  const rGh = await postApi('/api/plugins/resolve', { spec: 'octo/gh-only-repo' })
  assert.equal(rGh.status, 200, JSON.stringify(rGh))
  assert.equal(rGh.data.source, 'github')
  assert.equal(rGh.data.envSpec, 'dsh-x-gh-only@github:octo/gh-only-repo')
  assert.equal(rGh.data.installSpec, 'github:octo/gh-only-repo')

  const rBad = await postApi('/api/plugins/resolve', { spec: 'https://github.com/octo/empty-repo' })
  assert.equal(rBad.status, 400)
  assert.match(rBad.data.error, /根目录没有 package\.json/)
  assert.doesNotMatch(rBad.data.error, /插件名不合法/)

  // 2. POST /api/environments/plugins/add（实例页「加入插件」主流程）
  const created = await postApi('/api/environments/create', { name: 'GitHub 插件测试', dshVersion: VERSION })
  assert.equal(created.status, 200, JSON.stringify(created))
  const envId = created.data.environment.id

  const addPub = await postApi('/api/environments/plugins/add', { id: envId, spec: 'https://github.com/octo/pub-repo.git/' })
  assert.equal(addPub.status, 200, JSON.stringify(addPub))
  assert.equal(addPub.data.plugin.name, 'dsh-x-pub')
  assert.equal(addPub.data.plugin.spec, '2.4.0')
  assert.equal(addPub.data.resolved.source, 'npm')

  const addGhOnly = await postApi('/api/environments/plugins/add', { id: envId, spec: 'octo/gh-only-repo' })
  assert.equal(addGhOnly.status, 200, JSON.stringify(addGhOnly))
  assert.equal(addGhOnly.data.plugin.name, 'dsh-x-gh-only')
  assert.equal(addGhOnly.data.plugin.spec, 'github:octo/gh-only-repo')
  assert.equal(addGhOnly.data.resolved.source, 'github')

  const addBranch = await postApi('/api/environments/plugins/add', { id: envId, spec: 'https://github.com/octo/pub-repo/tree/canary' })
  assert.equal(addBranch.status, 200, JSON.stringify(addBranch))
  assert.equal(addBranch.data.plugin.name, 'dsh-x-pub')
  assert.equal(addBranch.data.plugin.spec, 'github:octo/pub-repo#canary')

  // @scope/pkg 不应误判为 GitHub，仍走 npm registry
  const addScoped = await postApi('/api/environments/plugins/add', { id: envId, spec: '@acme/scoped-pkg' })
  assert.equal(addScoped.status, 200, JSON.stringify(addScoped))
  assert.equal(addScoped.data.plugin.name, '@acme/scoped-pkg')
  assert.equal(addScoped.data.plugin.spec, '1.2.3')
  assert.equal(addScoped.data.resolved, undefined)

  // 裸 .tgz 本地包路径直接可用
  const tgzPath = join(root, 'offline-demo-0.2.0.tgz')
  writeFileSync(tgzPath, makeTgz({ 'package/package.json': JSON.stringify({ name: 'dsh-x-tgz-demo', version: '0.2.0' }) }))
  const addTgz = await postApi('/api/environments/plugins/add', { id: envId, spec: tgzPath })
  assert.equal(addTgz.status, 200, JSON.stringify(addTgz))
  assert.equal(addTgz.data.plugin.name, 'dsh-x-tgz-demo')
  assert.equal(addTgz.data.plugin.spec, `file:${tgzPath.replace(/\\/g, '/')}`)

  // 无 package.json / 注入输入返回清晰 400，不报「插件名不合法」
  const addMissing = await postApi('/api/environments/plugins/add', { id: envId, spec: 'https://github.com/octo/empty-repo' })
  assert.equal(addMissing.status, 400)
  assert.match(addMissing.data.error, /根目录没有 package\.json/)
  assert.doesNotMatch(addMissing.data.error, /插件名不合法/)

  const addInjected = await postApi('/api/environments/plugins/add', { id: envId, spec: 'https://github.com/-bad/repo' })
  assert.equal(addInjected.status, 400)
  assert.match(addInjected.data.error, /GitHub 仓库地址不合法/)

  // 3. POST /api/plugins/add（直装到 profile 的链路同样自动解析 GitHub 链接与简写）
  const directPub = await postApi('/api/plugins/add', { spec: 'github.com/octo/pub-repo', profile: 'web' })
  assert.equal(directPub.status, 200, JSON.stringify(directPub))
  assert.equal(directPub.data.name, 'dsh-x-pub')
  assert.equal(directPub.data.spec, 'dsh-x-pub@2.4.0')
  assert.deepEqual(commands().at(-1), { verb: 'add', spec: 'dsh-x-pub@2.4.0' })

  const directGh = await postApi('/api/plugins/add', { spec: 'octo/gh-only-repo', profile: 'web' })
  assert.equal(directGh.status, 200, JSON.stringify(directGh))
  assert.equal(directGh.data.name, 'dsh-x-gh-only')
  assert.equal(directGh.data.spec, 'github:octo/gh-only-repo')
  assert.deepEqual(commands().at(-1), { verb: 'add', spec: 'github:octo/gh-only-repo' })
  const manifest = JSON.parse(readFileSync(join(webDir, 'package.json'), 'utf8'))
  assert.equal(manifest.dsh.profile.bundles.includes('dsh-x-gh-only'), true, 'GitHub 源插件应自动挂载到 bundles')

  // 重复添加同一个 GitHub 插件应在调 pnpm 之前被拦住
  const beforeCalls = commands().length
  const dupGh = await postApi('/api/plugins/add', { spec: 'https://github.com/octo/gh-only-repo', profile: 'web' })
  assert.equal(dupGh.status, 400)
  assert.match(dupGh.data.error, /已经在这个配置里/)
  assert.equal(commands().length, beforeCalls)
})

// ---------------------------------------------------------------- 4. 前端弹窗提示文案与中英词典

test('前端「加入插件」弹窗：文案明确提示支持 npm、GitHub 链接、owner/repo 与 .tgz，且 EN 词典齐备', () => {
  const code = readFileSync(new URL('../src/public/environments-page.js', import.meta.url), 'utf8')
  const dict = readEnDict()

  const labelEl = { dataset: {}, textContent: '' }
  const subtitleEl = { dataset: {}, textContent: '' }
  const specEl = { value: '', placeholder: '', dataset: {}, focus() {} }
  const makeStub = () => ({
    hidden: false,
    value: '',
    textContent: '',
    innerHTML: '',
    disabled: false,
    dataset: {},
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    setAttribute() {},
    addEventListener() {},
    querySelector: () => null,
    querySelectorAll: () => [],
    focus() {},
  })
  const nodes = new Map()
  const byId = (id) => {
    if (id === 'environmentSpec') return specEl
    if (id === 'environmentAddDialog') {
      if (!nodes.has(id)) {
        const dialog = makeStub()
        dialog.querySelector = (sel) => (sel === 'label[for="environmentSpec"]' ? labelEl : sel === '.dialog-subtitle' ? subtitleEl : null)
        nodes.set(id, dialog)
      }
      return nodes.get(id)
    }
    if (!nodes.has(id)) nodes.set(id, makeStub())
    return nodes.get(id)
  }

  let lang = 'zh'
  const environmentState = {}
  const ctx = vm.createContext({
    document: { getElementById: byId, querySelector: () => null, documentElement: { lang: 'zh-CN' } },
    globalThis: {},
    console,
    setTimeout,
    clearTimeout,
    URLSearchParams,
    AUTO_VERSION: 'auto',
    UPDATE_CHANNELS: ['official', 'rc', 'alpha'],
    UPDATE_CHANNEL_NAMES: { official: '正式版', rc: '预览版', alpha: '测试版' },
    paneLoaders: {},
    environmentState,
    state: { dshHome: '' },
    t: (zh) => (lang === 'en' ? (dict[zh] || zh) : zh),
    post: async () => ({}),
    getJson: async () => ({ environments: [] }),
    escapeHtml: (s) => String(s),
    notify() {},
    appConfirm: async () => true,
    installedList: () => [],
    createUiSelect() {},
    syncUiSelect() {},
    showPackDialog() {},
    hidePackDialog() {},
    trapPackDialog() {},
    packNotes: () => '',
    gridCardHtml: () => '',
    packMoreIcons: { copy: '', export: '', trash: '' },
    switchChannel: () => 'alpha',
    paintChannelSwitch() {},
    openVersionManager() {},
    recommendedVersion: () => '',
    paintCompatibilityResult() {},
    paintLaunchVersionGroup() {},
    openImportDialog() {},
    openExportDialog() {},
    launchChannel: () => 'alpha',
    setLaunchVersion() {},
  })
  vm.runInContext(code, ctx)

  // 中文提示应涵盖 npm、GitHub 链接、owner/repo、.tgz
  assert.match(specEl.placeholder, /https:\/\/github\.com\/owner\/repo/)
  assert.match(specEl.placeholder, /owner\/repo/)
  assert.match(specEl.placeholder, /\.tgz/)
  assert.match(subtitleEl.textContent, /npm/)
  assert.match(subtitleEl.textContent, /https:\/\/github\.com\/owner\/repo/)
  assert.match(subtitleEl.textContent, /owner\/repo/)
  assert.match(subtitleEl.textContent, /\.tgz/)
  assert.ok(labelEl.textContent.includes('GitHub'))

  // 切到英文后 repaint 必须同步切换文案
  lang = 'en'
  environmentState.repaint()
  assert.match(specEl.placeholder, /https:\/\/github\.com\/owner\/repo/)
  assert.match(specEl.placeholder, /\.tgz/)
  assert.doesNotMatch(specEl.placeholder, /[\u4e00-\u9fff]/, '英文模式占位符不应残留中文')
  assert.doesNotMatch(subtitleEl.textContent, /[\u4e00-\u9fff]/, '英文模式说明不应残留中文')
  assert.doesNotMatch(labelEl.textContent, /[\u4e00-\u9fff]/, '英文模式标签不应残留中文')
})
