import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  APP_MARKET_URL,
  createAppMarketClient,
  isLockedPluginSpec,
  mapAppIconToLaunchIcon,
  parseAppRecipe,
  parseAppRegistry,
  readBuiltinAppRegistry,
  searchAppRegistry,
  validateAppRecipe,
} from '../src/app-market.js'
import { safeAppMarketUrl, safeLaunchPresets } from '../src/settings.js'

const ROOT = fileURLToPath(new URL('..', import.meta.url))

test('内置 docs/app-market.json 可解析且包含 5 个种子应用与全部锁定依赖', () => {
  const raw = JSON.parse(readFileSync(join(ROOT, 'docs', 'app-market.json'), 'utf8'))
  const registry = parseAppRegistry(raw)
  assert.equal(registry.apps.length, 5)
  const ids = registry.apps.map((item) => item.id).sort()
  assert.deepEqual(ids, ['ds-bot', 'dsh-cc', 'meshy', 'open-design', 'tobs'])

  const openDesign = registry.apps.find((item) => item.id === 'open-design')
  assert.deepEqual(
    openDesign.plugins.map((p) => `${p.name}@${p.spec}`),
    ['dsh-open-design-preset@1.1.0', 'dsh-genui@0.3.6', 'dsh-ui-spec@0.1.1'],
  )

  const dshCc = registry.apps.find((item) => item.id === 'dsh-cc')
  assert.equal(dshCc.prerelease, true)
  assert.equal(dshCc.dshVersion, '>=0.3.0-rc.4')
  assert.deepEqual(dshCc.plugins.map((p) => `${p.name}@${p.spec}`), ['@dsh-cc/bundle-web@0.9.8-rc.2'])

  const builtin = readBuiltinAppRegistry()
  assert.equal(builtin.apps.length, 5)
})

test('isLockedPluginSpec 只接受精确 npm 版本和 40 位 commit 的 github 坐标，拦截不安全或浮动坐标', () => {
  assert.equal(isLockedPluginSpec('0.4.14').ok, true)
  assert.equal(isLockedPluginSpec('0.9.8-rc.2').ok, true)
  assert.equal(isLockedPluginSpec('github:Fei-Craft/DS-Bot#0123456789abcdef0123456789abcdef01234567').ok, true)
  assert.equal(isLockedPluginSpec('github:Fei-Craft/DS-Bot#0123456789abcdef0123456789abcdef01234567&path:/ds-bot').ok, true)

  for (const bad of [
    '',
    'latest',
    '^1.0.0',
    '~1.0.0',
    '>=1.0.0',
    'github:owner/repo',
    'github:owner/repo#main',
    'github:owner/repo#abcdef1',
    'github:owner/repo#0123456789abcdef0123456789abcdef01234567&path:/../evil',
    'file:../local',
    'link:/tmp/plugin',
    'portal:./foo',
    'https://evil.example/pkg.tgz',
    'git+https://github.com/a/b.git',
  ]) {
    assert.equal(isLockedPluginSpec(bad).ok, false, `应拒绝不安全或未锁定坐标：${bad}`)
  }
})

test('validateAppRecipe 拦截官方组件、本机路径、重复插件、高版本 schema，并提示 GitHub 来源风险', () => {
  const base = {
    schemaVersion: 1,
    id: 'demo-app',
    version: '1.0.0',
    name: { zh: '测试应用', en: 'Demo App' },
    summary: 'Demo summary',
    category: 'coding',
    dshVersion: '>=0.2.0-0',
    plugins: [{ name: 'demo-plugin', spec: '1.2.3' }],
  }

  assert.equal(validateAppRecipe(base).ok, true)
  assert.equal(validateAppRecipe({ ...base, schemaVersion: 2 }).ok, false)
  assert.equal(validateAppRecipe({ ...base, plugins: [{ name: '@deepseek-ai/dsh-web-app', spec: '0.2.0' }] }).ok, false)
  assert.equal(validateAppRecipe({ ...base, plugins: [{ name: 'demo-plugin', spec: 'file:/tmp/x' }] }).ok, false)
  assert.equal(validateAppRecipe({ ...base, plugins: [{ name: 'demo-plugin', spec: '1.0.0' }, { name: 'demo-plugin', spec: '1.0.1' }] }).ok, false)

  const ghRecipe = validateAppRecipe({
    ...base,
    plugins: [{ name: 'gh-plugin', spec: 'github:demo/repo#0123456789abcdef0123456789abcdef01234567' }],
  })
  assert.equal(ghRecipe.ok, true)
  assert.equal(ghRecipe.risks.length, 1)

  const autoId = parseAppRecipe({ ...base, id: '' }, { allowMissingId: true })
  assert.equal(autoId.id, 'demo-app')
})

test('searchAppRegistry 支持中英文切换、分类过滤与关键词搜索', () => {
  const registry = readBuiltinAppRegistry()
  const zh = searchAppRegistry(registry, { q: '3D', lang: 'zh' })
  assert.deepEqual(zh.apps.map((a) => a.id), ['meshy'])
  assert.equal(zh.apps[0].displayName, 'Meshy 3D')

  const en = searchAppRegistry(registry, { category: 'design', lang: 'en' })
  assert.deepEqual(en.apps.map((a) => a.id), ['open-design'])
  assert.equal(en.apps[0].categoryTitle, 'Design')

  assert.equal(mapAppIconToLaunchIcon('lucide-code-xml'), 'code')
  assert.equal(mapAppIconToLaunchIcon('lucide-globe'), 'globe')
  assert.equal(mapAppIconToLaunchIcon('lucide-box'), 'folder')
})

test('createAppMarketClient 支持远端拉取、镜像回退、磁盘缓存与内置兜底', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-app-market-client-'))
  try {
    const cacheFile = join(dir, 'app-market-cache.json')
    const builtinFile = join(dir, 'builtin.json')
    const sample = {
      schemaVersion: 1,
      updatedAt: '2026-12-20',
      categories: [{ id: 'coding', zh: '编程', en: 'Coding', icon: 'lucide-code-xml' }],
      apps: [{
        schemaVersion: 1,
        id: 'sample-app',
        version: '1.0.0',
        name: 'Sample',
        summary: 'Sample summary',
        category: 'coding',
        dshVersion: '>=0.2.0-0',
        plugins: [{ name: 'sample-plugin', spec: '1.0.0' }],
      }],
    }
    writeFileSync(builtinFile, JSON.stringify(sample))

    // 1. 远端镜像命中并写入磁盘缓存
    let calls = []
    let nowMs = 1_000
    const client = createAppMarketClient({
      url: APP_MARKET_URL,
      cacheFile,
      builtinFiles: [builtinFile],
      now: () => nowMs,
      fetchFn: async (candidate) => {
        calls.push(candidate)
        if (calls.length === 1) throw new Error('first mirror down')
        return {
          ok: true,
          status: 200,
          headers: new Map(),
          text: async () => JSON.stringify({ ...sample, updatedAt: '2026-12-21' }),
        }
      },
    })
    const first = await client.load()
    assert.equal(first.source, 'mirror')
    assert.equal(first.registry.updatedAt, '2026-12-21')
    assert.equal(calls.length, 2)

    // 2. TTL 内命中内存缓存，不再发请求
    const second = await client.load()
    assert.equal(second.registry.updatedAt, '2026-12-21')
    assert.equal(calls.length, 2)

    // 3. 远端全挂时退回磁盘缓存
    const clientDisk = createAppMarketClient({
      url: APP_MARKET_URL,
      cacheFile,
      builtinFiles: [builtinFile],
      fetchFn: async () => { throw new Error('offline') },
    })
    const fromDisk = await clientDisk.load()
    assert.equal(fromDisk.source, 'cache')
    assert.equal(fromDisk.registry.updatedAt, '2026-12-21')
    assert.match(fromDisk.error, /offline/)

    // 4. 无缓存且离线时退回内置兜底 JSON
    const clientBuiltin = createAppMarketClient({
      url: APP_MARKET_URL,
      cacheFile: join(dir, 'missing-cache.json'),
      builtinFiles: [builtinFile],
      fetchFn: async () => { throw new Error('offline') },
    })
    const fromBuiltin = await clientBuiltin.load()
    assert.equal(fromBuiltin.source, 'builtin')
    assert.equal(fromBuiltin.registry.updatedAt, '2026-12-20')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('settings 放宽启动项上限至 60，保留应用来源字段并校验 appMarketUrl', () => {
  const many = Array.from({ length: 65 }, (_, index) => ({
    id: index.toString(16).padStart(16, '0'),
    name: `App ${index}`,
    version: 'auto',
    profile: `app-${index}`,
    port: 0,
    sourceAppId: index === 1 ? 'ds-bot' : undefined,
    sourceAppVersion: index === 1 ? '1.0.0' : undefined,
    sourceRegistryUrl: index === 1 ? 'https://example.com/app-market.json' : undefined,
  }))
  const saved = safeLaunchPresets(many)
  assert.equal(saved.length, 60)
  const second = saved.find((item) => item.id === '0000000000000001')
  assert.equal(second.sourceAppId, 'ds-bot')
  assert.equal(second.sourceAppVersion, '1.0.0')
  assert.equal(second.sourceRegistryUrl, 'https://example.com/app-market.json')

  assert.equal(safeAppMarketUrl('https://example.com/app-market.json', { strict: true }), 'https://example.com/app-market.json')
  assert.throws(() => safeAppMarketUrl('ftp://bad.example/x.json', { strict: true }))
  assert.equal(safeAppMarketUrl('not-a-url', { strict: false }), '')
})
