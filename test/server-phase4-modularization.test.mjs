import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { createMcpSkillsRouter, mergeCuratedSkillCatalog } from '../src/routes/mcp-skills.js'
import { createPluginsRouter, stripPackPluginIcons } from '../src/routes/plugins.js'

function createResponseRecorder() {
  const recorded = { status: null, payload: null }
  return {
    recorded,
    send(_res, status, payload) {
      recorded.status = status
      recorded.payload = payload
    },
  }
}

test('routes/mcp-skills.js：mergeCuratedSkillCatalog 自动补入缺失的官方内置技能并置顶分类', () => {
  const merged = mergeCuratedSkillCatalog({
    curated: [{ id: 'github:a/b:demo', source: 'a/b', skillId: 'demo' }],
    curatedCategories: [{ id: 'dev', zh: '开发', en: 'Dev' }],
    curatedUpdatedAt: '2026-12-13',
  }, {
    rootDir: '/app',
    builtinSource: 'dshx-builtin',
    resolveBuiltinSkillDir: () => '/app/skills/dshx-cli',
    listBuiltinSkillMarketItems: () => [{ id: 'builtin:dshx-cli', source: 'dshx-builtin', skillId: 'dshx-cli', name: 'dshx-cli' }],
  })
  assert.equal(merged.mode, 'curated')
  assert.equal(merged.categories[0].id, 'dshx')
  assert.equal(merged.items[0].skillId, 'dshx-cli')
  assert.equal(merged.items[0].badge, '内置')
  assert.equal(merged.total, 2)
})

test('routes/mcp-skills.js：MCP 详情参数校验、404 映射、远程宿主拦截与技能预览安装生命周期', async () => {
  const { recorded, send } = createResponseRecorder()
  const skillImports = new Map()
  const installedCalls = []
  const router = createMcpSkillsRouter({
    send,
    loadMcpModule: async () => ({
      listMcpServers: () => ({ servers: [] }),
      readMcpServerDetail: (_patch, { serverName }) => {
        if (serverName === 'missing') throw new Error('没有找到 MCP 服务器 missing')
        return { server: { id: 'mcp-1', serverName } }
      },
    }),
    targetMcpProfile: (url) => url.searchParams.get('profile') || 'web',
    patchFileFor: (p) => `/tmp/${p}/cordis.patch.yml`,
    getMcpProbeResults: () => ({}),
    lookupMcpProbeResult: () => ({ ok: true, latencyMs: 12 }),
    loadSettingsSync: () => ({ lang: 'zh' }),
    targetSkillsProfile: () => 'web',
    skillsPayload: () => ({ skills: [{ name: 'demo-skill' }] }),
    getProfileName: () => 'web',
    prepareSkillImport: async () => [{ id: 'demo-skill/SKILL.md', name: 'demo-skill', files: [{ path: 'SKILL.md', content: 'hi' }] }],
    skillRoots: () => ({ dsh: '/tmp/skills' }),
    rootDirOf: (roots, key) => roots[key || 'dsh'],
    homeDir: () => '/tmp/dsh',
    installSkillPackages: (root, packages, selected) => {
      installedCalls.push({ root, count: packages.length, selected })
      return { installed: ['demo-skill'] }
    },
    isRemoteDesktopAppRequest: (req) => Boolean(req.remoteApp),
    remoteHostOnlyError: '仅支持在本机打开文件夹',
    skillImports,
  })

  // 1) GET /api/mcp/detail 缺参 -> 400
  assert.equal(await router.handle({
    req: { method: 'GET' },
    res: {},
    url: new URL('http://127.0.0.1/api/mcp/detail'),
    body: {},
  }), true)
  assert.equal(recorded.status, 400)

  // 2) GET /api/mcp/detail 不存在 -> 404
  await router.handle({
    req: { method: 'GET' },
    res: {},
    url: new URL('http://127.0.0.1/api/mcp/detail?serverName=missing'),
    body: {},
  })
  assert.equal(recorded.status, 404)

  // 3) GET /api/mcp/detail 命中 -> 200 并附带 probe 结果
  await router.handle({
    req: { method: 'GET' },
    res: {},
    url: new URL('http://127.0.0.1/api/mcp/detail?serverName=context7&profile=work'),
    body: {},
  })
  assert.equal(recorded.status, 200)
  assert.equal(recorded.payload.profile, 'work')
  assert.equal(recorded.payload.probe.ok, true)

  // 4) POST /api/skills/open-folder 远程桌面访问直接拒绝
  await router.handle({
    req: { method: 'POST', remoteApp: true },
    res: {},
    url: new URL('http://127.0.0.1/api/skills/open-folder'),
    body: {},
  })
  assert.equal(recorded.status, 400)
  assert.match(recorded.payload.error, /仅支持在本机/)

  // 5) POST /api/skills/preview -> 返回 token（且剥离 files） -> POST /api/skills/install 消耗 token
  await router.handle({
    req: { method: 'POST' },
    res: {},
    url: new URL('http://127.0.0.1/api/skills/preview'),
    body: { source: 'owner/repo' },
  })
  assert.equal(recorded.status, 200)
  const token = recorded.payload.token
  assert.ok(token)
  assert.equal('files' in recorded.payload.skills[0], false)

  await router.handle({
    req: { method: 'POST' },
    res: {},
    url: new URL('http://127.0.0.1/api/skills/install'),
    body: { token, root: 'dsh', selected: ['demo-skill/SKILL.md'] },
  })
  assert.equal(recorded.status, 200)
  assert.deepEqual(recorded.payload.installed, ['demo-skill'])
  assert.equal(installedCalls.length, 1)
  assert.equal(skillImports.size, 0, '安装完成后应立即销毁一次性预览 token')

  // 6) 再次复用已销毁的 token -> 400
  await router.handle({
    req: { method: 'POST' },
    res: {},
    url: new URL('http://127.0.0.1/api/skills/install'),
    body: { token, root: 'dsh' },
  })
  assert.equal(recorded.status, 400)
  assert.match(recorded.payload.error, /已过期/)
})

test('routes/plugins.js：stripPackPluginIcons、405 校验、忙碌 409、官方包拦截与 upgrade-incompatible 状态恢复', async () => {
  const stripped = stripPackPluginIcons({
    packs: [{ id: 'p1', plugins: [{ name: 'a', icon: 'data:image/png;base64,xxx' }] }],
  })
  assert.equal('icon' in stripped.packs[0].plugins[0], false)

  const { recorded, send } = createResponseRecorder()
  let busy = false
  let invalidated = 0
  const busyTrace = []
  const router = createPluginsRouter({
    send,
    readJson: async () => ({}),
    safeVersion: (v) => {
      if (!/^\d+\.\d+\.\d+/.test(v)) throw new Error('非法版本号')
      return v
    },
    safeProfile: (p) => p || 'web',
    getProfileName: () => 'web',
    getPluginBusy: () => busy,
    setPluginBusy: (v) => { busy = v; busyTrace.push(v) },
    invalidatePluginUpdateCache: () => { invalidated += 1 },
    pluginProfileReport: async (v, p) => ({ version: v, profile: p }),
    packsPayload: () => ({ packs: [{ id: 'pack', plugins: [{ name: 'demo', icon: 'x' }] }] }),
    listPlugins: (_dir, opts) => ({ plugins: [{ name: 'demo', ...(opts?.includeIcons === false ? {} : { icon: 'x' }) }] }),
    profileDirOf: (p) => `/tmp/profiles/${p}`,
    autoFixForHome: () => null,
    recoveryPayload: () => null,
    resolveGithubPlugin: async () => null,
    normalizePluginSpec: (s) => String(s || '').trim(),
    bundleNameOf: (s) => s.split('@')[0] || s,
    profileDependencies: () => ({}),
    pluginCommandVersion: async () => '0.2.3',
    addPlugin: async () => {},
    removePlugin: async () => {},
    incompatibleDirectDeps: () => [{ name: '@deepseek-ai/dsh-web-app' }, { name: 'community-plugin' }],
    runPluginCommand: async () => {
      assert.equal(busy, true, '升级官方插件期间 pluginBusy 必须为 true')
    },
  })

  // 1) POST /api/plugin-market -> 405
  assert.equal(await router.handle({
    req: { method: 'POST' },
    res: {},
    url: new URL('http://127.0.0.1/api/plugin-market'),
  }), true)
  assert.equal(recorded.status, 405)

  // 2) GET /api/plugin-profile 非法版本 -> 400
  await router.handle({
    req: { method: 'GET' },
    res: {},
    url: new URL('http://127.0.0.1/api/plugin-profile?version=../bad'),
  })
  assert.equal(recorded.status, 400)

  // 3) GET /api/plugins?icons=0 剔除 packs 与 plugins 内 icon
  await router.handle({
    req: { method: 'GET' },
    res: {},
    url: new URL('http://127.0.0.1/api/plugins?icons=0'),
  })
  assert.equal(recorded.status, 200)
  assert.equal('icon' in recorded.payload.packs[0].plugins[0], false)
  assert.equal('icon' in recorded.payload.plugins[0], false)

  // 4) POST /api/plugins/add 拒绝 @deepseek-ai/* 官方组件
  await router.handle({
    req: { method: 'POST' },
    res: {},
    url: new URL('http://127.0.0.1/api/plugins/add'),
    body: { spec: '@deepseek-ai/dsh-otel' },
  })
  assert.equal(recorded.status, 400)
  assert.match(recorded.payload.error, /官方组件/)

  // 5) pluginBusy=true 时 POST /api/plugins/add 返回 409
  busy = true
  await router.handle({
    req: { method: 'POST' },
    res: {},
    url: new URL('http://127.0.0.1/api/plugins/add'),
    body: { spec: 'dsh-x-desktop-notify' },
  })
  assert.equal(recorded.status, 409)
  busy = false

  // 6) POST /api/plugins/add 成功会失效 pluginUpdateCache
  await router.handle({
    req: { method: 'POST' },
    res: {},
    url: new URL('http://127.0.0.1/api/plugins/add'),
    body: { spec: 'dsh-x-desktop-notify' },
  })
  assert.equal(recorded.status, 200)
  assert.equal(invalidated, 1)

  // 7) POST /api/plugins/upgrade-incompatible 只升级官方包、跳过第三方并在 finally 重置 pluginBusy
  await router.handle({
    req: { method: 'POST' },
    res: {},
    url: new URL('http://127.0.0.1/api/plugins/upgrade-incompatible'),
    body: { version: '0.2.3', profile: 'web' },
  })
  assert.equal(recorded.status, 200)
  assert.deepEqual(recorded.payload.upgraded, ['@deepseek-ai/dsh-web-app'])
  assert.deepEqual(recorded.payload.skipped, ['community-plugin'])
  assert.deepEqual(busyTrace, [true, false])
  assert.equal(busy, false)
})

test('ui-helpers.js：portalPopover 支持 body 挂载、边缘自动翻转、关闭归位与孤儿清理', () => {
  const uiHelpers = readFileSync(new URL('../src/public/ui-helpers.js', import.meta.url), 'utf8')
  const bodyChildren = []
  const body = {
    appendChild(node) {
      if (node.parentElement && Array.isArray(node.parentElement.children)) {
        node.parentElement.children = node.parentElement.children.filter((c) => c !== node)
      }
      node.parentElement = body
      if (!bodyChildren.includes(node)) bodyChildren.push(node)
      return node
    },
  }
  const origin = {
    isConnected: true,
    children: [],
    appendChild(node) {
      const idx = bodyChildren.indexOf(node)
      if (idx !== -1) bodyChildren.splice(idx, 1)
      node.parentElement = origin
      if (!origin.children.includes(node)) origin.children.push(node)
      return node
    },
  }
  const classes = new Set()
  const panel = {
    parentElement: origin,
    dataset: {},
    style: {},
    offsetHeight: 240,
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      contains: (c) => classes.has(c),
    },
    remove() {
      const idx = bodyChildren.indexOf(panel)
      if (idx !== -1) bodyChildren.splice(idx, 1)
      panel.parentElement = null
    },
  }
  origin.children.push(panel)

  const ctx = vm.createContext({
    document: {
      body,
      querySelectorAll: (sel) => (sel === 'body > .test-popover' ? [...bodyChildren] : []),
    },
    window: { innerWidth: 900, innerHeight: 700 },
  })
  vm.runInContext(uiHelpers, ctx)

  // 1) 正常向下展开并右对齐（650 - 280 = 370, 140 + 6 = 146）
  const anchor = { getBoundingClientRect: () => ({ left: 620, right: 650, top: 110, bottom: 140, width: 30 }) }
  const first = ctx.portalPopover(panel, anchor, { origin, maxWidth: 280, align: 'right', margin: 12, gap: 6 })
  assert.equal(panel.parentElement, body)
  assert.equal(first.left, 370)
  assert.equal(first.top, 146)
  assert.equal(first.placement, 'bottom')
  assert.equal(classes.has('is-positioned'), true)

  // 2) 底部空间不足自动向上翻转（620 - 240 - 6 = 374）
  const bottomAnchor = { getBoundingClientRect: () => ({ left: 620, right: 650, top: 620, bottom: 650, width: 30 }) }
  const second = ctx.portalPopover(panel, bottomAnchor, { origin, maxWidth: 280, align: 'right', margin: 12, gap: 6 })
  assert.equal(second.top, 374)
  assert.equal(second.placement, 'top')
  assert.equal(panel.dataset.placement, 'top')

  // 3) 关闭归位回原节点
  ctx.restorePortalPopover(panel, origin)
  assert.equal(panel.parentElement, origin)
  assert.equal(classes.has('is-positioned'), false)
  assert.equal(panel.dataset.placement, undefined)

  // 4) 再次挂载且原节点已断连时，cleanupPortalPopovers 清理孤儿节点并触发回调
  ctx.portalPopover(panel, anchor, { origin })
  origin.isConnected = false
  let cleaned = 0
  ctx.cleanupPortalPopovers('.test-popover', { onCleanup: () => { cleaned += 1 } })
  assert.equal(cleaned, 1)
  assert.equal(bodyChildren.length, 0)
  assert.equal(panel.parentElement, null)
})
