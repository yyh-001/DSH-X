import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { EnvironmentStore } from '../src/environments.js'
import { createAppMarketRouter } from '../src/routes/app-market.js'
import { createAppMarketOps } from '../src/services/app-market-ops.js'
import { DEFAULT_LAUNCH, DEFAULT_LAUNCH_ID } from '../src/settings.js'

function createHarness({
  installedDsh = ['0.3.0-rc.4'],
  publishedDsh = ['0.3.0-rc.4', '0.2.2-rc.5'],
  apps = null,
  runProfileInstall = null,
  saveLaunchPresetImpl = null,
} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-app-ops-'))
  const home = join(root, 'home')
  const envsDir = join(root, 'envs')
  const versionsDir = join(root, 'versions')
  mkdirSync(home, { recursive: true })
  mkdirSync(envsDir, { recursive: true })
  mkdirSync(versionsDir, { recursive: true })

  // 写入带敏感 key 的主目录 settings.yaml，用于验证：① 新建 profile 自动种入模型配置；② 导出时绝不泄漏。
  writeFileSync(join(home, 'settings.yaml'), [
    'llm-pi-ai:',
    '  providers:',
    '    deepseek:',
    '      apiKey: sk-super-secret-do-not-export',
    '',
  ].join('\n'))

  const dshInstalledSet = new Set(installedDsh)
  const binPath = (ver) => {
    const file = join(versionsDir, ver, 'bin.js')
    if (dshInstalledSet.has(ver) && !existsSync(file)) {
      mkdirSync(join(versionsDir, ver), { recursive: true })
      writeFileSync(file, '// fake bin')
    }
    return file
  }
  for (const ver of dshInstalledSet) binPath(ver)

  const defaultApps = apps || [{
    schemaVersion: 1,
    id: 'ds-bot',
    version: '1.0.0',
    name: { zh: 'DS-Bot', en: 'DS-Bot' },
    summary: { zh: '多 Bot 协作', en: 'Multi-bot team' },
    category: 'agents',
    icon: 'lucide-sparkles',
    dshVersion: '>=0.2.2-rc.5',
    profileTemplate: 'web',
    plugins: [
      { name: 'ds-bot', spec: '0.4.14', bundle: true },
    ],
    requirements: { keys: [], externalApps: [], notes: { zh: '启动即用', en: 'Ready' } },
    tags: ['bot'],
  }]

  let registryData = {
    schemaVersion: 1,
    updatedAt: '2026-12-20',
    categories: [{ id: 'agents', zh: '多智能体', en: 'Agents', icon: 'lucide-sparkles' }],
    apps: defaultApps,
  }

  let settings = {
    lang: 'zh',
    launchPresets: [{ ...DEFAULT_LAUNCH }],
  }
  let pluginBusy = false
  let idSeq = 1
  const logs = []
  const progressEvents = []
  const removedEnvs = []
  const store = new EnvironmentStore(envsDir)

  const defaultRunInstall = async (_ver, { profile }) => {
    // 模拟 pnpm 装包：为 package.json 里的每个第三方依赖写一份带 dsh.bundle 的假包
    const profileDir = join(home, 'profiles', profile)
    const manifest = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8'))
    for (const [pkgName, spec] of Object.entries(manifest.dependencies || {})) {
      const pkgDir = join(profileDir, 'node_modules', pkgName)
      mkdirSync(pkgDir, { recursive: true })
      const isPlainHelper = pkgName === 'plain-helper-pkg'
      writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({
        name: pkgName,
        version: /^\d/.test(spec) ? spec : '1.0.0',
        ...(isPlainHelper ? {} : { dsh: { bundle: { patch: './cordis.patch.yml' } } }),
      }))
    }
  }

  const ops = createAppMarketOps({
    ensureAppMarketClient: async () => ({
      load: async () => ({ registry: registryData, source: 'builtin', url: 'https://example.com/app-market.json', error: '' }),
    }),
    loadSettingsSync: () => settings,
    loadConfig: async () => ({ versions: [...dshInstalledSet] }),
    listedVersions: (cfg) => cfg.versions || [],
    binPath,
    fetchRemote: async () => ({ versions: publishedDsh }),
    installDsh: async (ver) => {
      dshInstalledSet.add(ver)
      binPath(ver)
    },
    homeDir: () => home,
    defaultHome: () => home,
    environmentStore: () => store,
    saveLaunchPreset: async (body) => {
      if (saveLaunchPresetImpl) return saveLaunchPresetImpl(body)
      const id = body.id || (idSeq++).toString(16).padStart(16, '0')
      const entry = {
        id,
        name: body.name,
        version: body.version,
        profile: body.profile,
        port: body.port ?? 0,
        ...(body.environment ? { environment: body.environment } : {}),
        ...(body.icon ? { icon: body.icon } : {}),
        ...(body.sourceAppId ? { sourceAppId: body.sourceAppId } : {}),
        ...(body.sourceAppVersion ? { sourceAppVersion: body.sourceAppVersion } : {}),
        ...(body.sourceRegistryUrl ? { sourceRegistryUrl: body.sourceRegistryUrl } : {}),
      }
      const idx = settings.launchPresets.findIndex((item) => item.id === id)
      if (idx >= 0) settings.launchPresets[idx] = entry
      else settings.launchPresets.push(entry)
      return { ok: true, entry }
    },
    removeLaunchPreset: async (presetId) => {
      settings.launchPresets = settings.launchPresets.filter((item) => item.id !== presetId)
      return { ok: true }
    },
    removeEnvironmentNow: async (envId, opts) => {
      removedEnvs.push({ envId, opts })
      const st = store.readState()
      for (const [k, v] of Object.entries(st.applied)) {
        if (v.environment === envId) {
          const [, prof] = k.split('\0')
          if (opts?.removeProfile && prof && prof !== 'web') {
            rmSync(join(home, 'profiles', prof), { recursive: true, force: true })
          }
          delete st.applied[k]
        }
      }
      store.writeState(st)
      store.remove(envId)
      return { ok: true }
    },
    runProfileInstall: runProfileInstall || defaultRunInstall,
    getPluginBusy: () => pluginBusy,
    setPluginBusy: (v) => { pluginBusy = v },
    emit: (type, payload) => { if (type === 'progress') progressEvents.push(payload) },
    pushLog: (line) => logs.push(line),
  })

  return {
    root,
    home,
    store,
    ops,
    logs,
    progressEvents,
    removedEnvs,
    getSettings: () => settings,
    setRegistryApps: (nextApps) => { registryData = { ...registryData, apps: nextApps } },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

test('安装事务：创建隔离 Profile、自动种入模型配置、复核非 bundle 依赖、写 Environment 与溯源 LaunchPreset', async () => {
  const h = createHarness({
    apps: [{
      schemaVersion: 1,
      id: 'combo-app',
      version: '1.0.0',
      name: { zh: '组合应用', en: 'Combo App' },
      summary: { zh: '包含一个 bundle 和一个纯依赖', en: 'Combo' },
      category: 'agents',
      icon: 'lucide-code-xml',
      dshVersion: '>=0.2.2-rc.5',
      profileTemplate: 'web',
      plugins: [
        { name: 'ds-bot', spec: '0.4.14', bundle: true },
        { name: 'plain-helper-pkg', spec: '1.0.0', bundle: true },
      ],
      requirements: { keys: [], externalApps: [], notes: { zh: '后置说明', en: 'After note' } },
      tags: [],
    }],
  })
  try {
    const result = await h.ops.installFromMarket({ appId: 'combo-app' })
    assert.equal(result.ok, true)
    assert.equal(result.profile, 'app-combo-app')
    assert.equal(result.preset.sourceAppId, 'combo-app')
    assert.equal(result.preset.sourceAppVersion, '1.0.0')
    assert.equal(result.preset.icon, 'code')
    assert.equal(result.warnings.length, 1)
    assert.match(result.warnings[0], /plain-helper-pkg/)

    // 验证 Profile 磁盘内容：模型配置已种入，非 bundle 包已自动从 dsh.profile.bundles 摘除
    const profileDir = join(h.home, 'profiles', 'app-combo-app')
    const manifest = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8'))
    assert.deepEqual(manifest.dependencies, { 'ds-bot': '0.4.14', 'plain-helper-pkg': '1.0.0' })
    assert.equal(manifest.dsh.profile.bundles.includes('ds-bot'), true)
    assert.equal(manifest.dsh.profile.bundles.includes('plain-helper-pkg'), false)
    assert.match(readFileSync(join(profileDir, 'cordis.patch.yml'), 'utf8'), /llm-pi-ai/)

    // 列表接口应识别已安装状态
    const listed = await h.ops.listMarket()
    assert.equal(listed.apps[0].installed, true)
    assert.equal(listed.apps[0].installedPresets.length, 1)
  } finally {
    h.cleanup()
  }
})

test('安装中途 pnpm 失败：彻底回滚新建 Profile 目录，不残留 Environment 或启动项', async () => {
  const h = createHarness({
    runProfileInstall: async () => {
      throw new Error('simulated pnpm network failure')
    },
  })
  try {
    await assert.rejects(() => h.ops.installFromMarket({ appId: 'ds-bot' }), /simulated pnpm network failure/)
    assert.equal(existsSync(join(h.home, 'profiles', 'app-ds-bot')), false, '失败后不应留下半残 Profile 目录')
    assert.equal(h.store.list().length, 0, '失败后不应创建 Environment')
    assert.equal(h.getSettings().launchPresets.length, 1, '失败后不应新增 LaunchPreset')
  } finally {
    h.cleanup()
  }
})

test('保存启动项失败：LIFO 逆序回滚刚创建的 Environment 和 Profile 目录', async () => {
  const h = createHarness({
    saveLaunchPresetImpl: async () => {
      throw new Error('preset limit reached')
    },
  })
  try {
    await assert.rejects(() => h.ops.installFromMarket({ appId: 'ds-bot' }), /preset limit reached/)
    assert.equal(existsSync(join(h.home, 'profiles', 'app-ds-bot')), false, '应回滚删掉已装好的 Profile 目录')
    assert.equal(h.store.list().length, 0, '应回滚删掉刚创建的 Environment')
    assert.deepEqual(h.store.readState().applied, {}, '应清理 state.applied 记录')
  } finally {
    h.cleanup()
  }
})

test('缺少兼容 DSH 版本时先返回 DSH_VERSION_REQUIRED，确认 autoInstallDsh 后自动安装并完成', async () => {
  const h = createHarness({ installedDsh: ['0.2.2-rc.5'], publishedDsh: ['0.3.0-rc.4', '0.2.2-rc.5'] })
  h.setRegistryApps([{
    schemaVersion: 1,
    id: 'dsh-cc',
    version: '1.0.0',
    name: { zh: 'dsh-cc', en: 'dsh-cc' },
    summary: { zh: 'CC', en: 'CC' },
    category: 'agents',
    dshVersion: '>=0.3.0-rc.4',
    profileTemplate: 'web',
    plugins: [{ name: '@dsh-cc/bundle-web', spec: '0.9.8-rc.2', bundle: true }],
    requirements: { keys: [], externalApps: [] },
    tags: [],
  }])
  try {
    await assert.rejects(
      () => h.ops.installFromMarket({ appId: 'dsh-cc' }),
      (err) => err.code === 'DSH_VERSION_REQUIRED' && err.requiredVersion === '0.3.0-rc.4',
    )
    const ok = await h.ops.installFromMarket({ appId: 'dsh-cc', autoInstallDsh: true })
    assert.equal(ok.ok, true)
    assert.equal(ok.dshVersion, '0.3.0-rc.4')
  } finally {
    h.cleanup()
  }
})

test('更新配方归档旧清单；卸载默认保留数据，勾选 removeData=true 时连带清理专属配置', async () => {
  const h = createHarness()
  try {
    const installed = await h.ops.installFromMarket({ appId: 'ds-bot' })
    const presetId = installed.preset.id

    // 市场发布 1.1.0 更新
    h.setRegistryApps([{
      schemaVersion: 1,
      id: 'ds-bot',
      version: '1.1.0',
      name: { zh: 'DS-Bot', en: 'DS-Bot' },
      summary: { zh: '多 Bot 协作', en: 'Multi-bot team' },
      category: 'agents',
      icon: 'lucide-sparkles',
      dshVersion: '>=0.2.2-rc.5',
      profileTemplate: 'web',
      plugins: [{ name: 'ds-bot', spec: '0.4.15', bundle: true }],
      requirements: { keys: [], externalApps: [] },
      tags: [],
    }])
    const listed = await h.ops.listMarket()
    assert.equal(listed.apps[0].updateAvailable, true)

    const updated = await h.ops.updateInstalledApp({ presetId })
    assert.equal(updated.ok, true)
    assert.ok(updated.archived, '更新前应归档旧 Environment 到 history')
    assert.equal(updated.preset.sourceAppVersion, '1.1.0')
    assert.equal(h.store.get(installed.environment.id).base.dependencies['ds-bot'], '0.4.15')

    // 卸载默认（removeData 未传 / false）：只删入口，保留环境与 Profile
    const soft = await h.ops.uninstallApp({ presetId })
    assert.equal(soft.removedPreset, true)
    assert.equal(soft.removedEnvironment, false)
    assert.equal(soft.removedProfile, false)
    assert.equal(existsSync(join(h.home, 'profiles', 'app-ds-bot')), true)

    // 再装一次并勾选 removeData=true：连带清理专属环境与 Profile
    const installed2 = await h.ops.installFromMarket({ appId: 'ds-bot' })
    const hard = await h.ops.uninstallApp({ presetId: installed2.preset.id, removeData: true })
    assert.equal(hard.removedPreset, true)
    assert.equal(hard.removedEnvironment, true)
    assert.equal(hard.removedProfile, true)
    assert.equal(existsSync(join(h.home, 'profiles', installed2.profile)), false)

    // 默认 DSH 启动项不允许卸载
    await assert.rejects(() => h.ops.uninstallApp({ presetId: DEFAULT_LAUNCH_ID }), /不能卸载/)
  } finally {
    h.cleanup()
  }
})

test('脱敏导出 app.json 绝不泄漏模型 Key、本机路径、代理与本地 link 依赖，并从锁文件钉死 GitHub commit', async () => {
  const h = createHarness()
  try {
    const installed = await h.ops.installFromMarket({ appId: 'ds-bot' })
    const preset = h.getSettings().launchPresets.find((p) => p.id === installed.preset.id)
    preset.port = 9999
    preset.proxyMode = 'manual'
    preset.proxyUrl = 'http://user:pass@127.0.0.1:7890'
    preset.dshHome = h.home

    // 往环境里混入本机 link 依赖和未锁 commit 的 github 依赖，写锁文件验证钉版与剔除
    const env = h.store.get(installed.environment.id)
    env.base.dependencies['local-secret-plugin'] = 'link:C:/Users/alice/secret-plugin'
    env.base.dependencies['gh-demo'] = 'github:demo/gh-demo'
    env.base.bundles.push('local-secret-plugin', 'gh-demo')
    h.store.save(env)

    const commit = '0123456789abcdef0123456789abcdef01234567'
    writeFileSync(join(h.home, 'profiles', installed.profile, 'pnpm-lock.yaml'), [
      'importers:',
      '  .:',
      '    dependencies:',
      '      gh-demo:',
      "        specifier: 'github:demo/gh-demo'",
      `        version: 'https://codeload.github.com/demo/gh-demo/tar.gz/${commit}'`,
      '',
    ].join('\n'))

    const exported = await h.ops.exportAppRecipe({ presetId: preset.id })
    assert.equal(exported.ok, true)
    const serialized = JSON.stringify(exported.appJson)
    assert.doesNotMatch(serialized, /sk-super-secret/)
    assert.doesNotMatch(serialized, /7890/)
    assert.doesNotMatch(serialized, /9999/)
    assert.doesNotMatch(serialized, /local-secret-plugin/)
    assert.doesNotMatch(serialized, /Users\/alice/)

    assert.deepEqual(exported.appJson.plugins, [
      { name: 'ds-bot', spec: '0.4.14', bundle: true },
      { name: 'gh-demo', spec: `github:demo/gh-demo#${commit}`, bundle: true },
    ])
    assert.ok(exported.warnings.some((w) => w.includes('local-secret-plugin')))
    assert.ok(exported.strippedFields.includes('cordis.patch.yml'))
  } finally {
    h.cleanup()
  }
})

test('两阶段导入 app.json：拦截恶意坐标、超限体积，且一次性 token 防重放', async () => {
  const h = createHarness()
  try {
    // 恶意坐标拦截
    const bad = await h.ops.inspectImportApp({
      content: JSON.stringify({
        schemaVersion: 1,
        id: 'evil',
        version: '1.0.0',
        name: 'Evil',
        summary: 'Bad',
        category: 'tools',
        dshVersion: '>=0.2.0-0',
        plugins: [
          { name: '@deepseek-ai/dsh-web-app', spec: '0.3.0' },
          { name: 'local-pkg', spec: 'file:/etc/passwd' },
        ],
      }),
    })
    assert.equal(bad.ok, false)
    assert.equal(bad.token, '')
    assert.ok(bad.errors.length >= 2)

    // 超大体积拦截
    await assert.rejects(
      () => h.ops.inspectImportApp({ content: 'a'.repeat(300 * 1024) }),
      /超过大小上限/,
    )

    // 合法配方 inspect → apply → 二次重放被拒
    const inspected = await h.ops.inspectImportApp({
      content: JSON.stringify({
        schemaVersion: 1,
        id: 'shared-bot',
        version: '1.0.0',
        name: { zh: '分享应用', en: 'Shared App' },
        summary: { zh: '来自朋友分享', en: 'Shared by friend' },
        category: 'tools',
        dshVersion: '>=0.2.0-0',
        plugins: [{ name: 'ds-bot', spec: '0.4.14', bundle: true }],
      }),
    })
    assert.equal(inspected.ok, true)
    assert.ok(inspected.token)
    assert.ok(inspected.risks.some((r) => r.includes('本地导入')))

    const applied = await h.ops.applyImportApp({ token: inspected.token })
    assert.equal(applied.ok, true)
    assert.equal(applied.preset.sourceAppId, 'shared-bot')

    await assert.rejects(
      () => h.ops.applyImportApp({ token: inspected.token }),
      /已过期或已使用/,
    )
  } finally {
    h.cleanup()
  }
})

test('DSH 0.3.0+（无 settings.yaml）安装市场应用时从 profiles/web 与 settings.yaml.imported 继承模型路由，并尊重全局补丁去重与白名单过滤', async () => {
  const h = createHarness()
  try {
    // 模拟 DSH 0.3.0+：删除旧 settings.yaml，写入 profiles/web/cordis.patch.yml 与 settings.yaml.imported
    rmSync(join(h.home, 'settings.yaml'), { force: true })
    mkdirSync(join(h.home, 'profiles', 'web'), { recursive: true })
    writeFileSync(join(h.home, 'profiles', 'web', 'cordis.patch.yml'), [
      '- id: llm-pi-ai',
      '  name: "@deepseek-ai/dsh-llm-pi-ai"',
      '  config:',
      '    providers:',
      '      relay:',
      '        displayName: Relay',
      '        apiKeyEnv: RELAY_API_KEY',
      '        api: openai-responses',
      '        baseURL: https://relay.example/v1',
      '- id: agent-default-model',
      '  name: "@deepseek-ai/dsh-agent-default-model"',
      '  config:',
      '    provider: relay',
      '    model: relay-pro',
      '- id: permission',
      '  name: "@deepseek-ai/dsh-permission"',
      '  config:',
      '    mode: bypassPermissions',
      '',
    ].join('\n'))
    writeFileSync(join(h.home, 'settings.yaml.imported'), [
      'llm-deepseek:',
      '  baseURL: https://custom-ds.example/anthropic',
      '  apiKeyEnv: CUSTOM_DS_KEY',
      '',
    ].join('\n'))
    // 全局层已配置 llm-deepseek，安装出的新 profile 应跳过该条避免遮蔽全局修改
    writeFileSync(join(h.home, 'cordis.patch.yml'), [
      '- id: llm-deepseek',
      '  name: "@deepseek-ai/dsh-llm-deepseek-api-key"',
      '  config:',
      '    baseURL: https://global-ds.example/anthropic',
      '',
    ].join('\n'))

    const result = await h.ops.installFromMarket({ appId: 'ds-bot' })
    assert.equal(result.ok, true)
    const patchPath = join(h.home, 'profiles', result.profile, 'cordis.patch.yml')
    assert.equal(existsSync(patchPath), true)
    const patch = readFileSync(patchPath, 'utf8')
    assert.match(patch, /^- id: llm-pi-ai$/m)
    assert.match(patch, /https:\/\/relay\.example\/v1/)
    assert.match(patch, /^- id: agent-default-model$/m)
    assert.match(patch, /model: relay-pro/)
    assert.doesNotMatch(patch, /id: llm-deepseek/, '全局层已定义的 llm-deepseek 不应重复写入')
    assert.doesNotMatch(patch, /permission|bypassPermissions/, '非模型条目严禁带入')
  } finally {
    h.cleanup()
  }
})

test('app-market 路由器把错误状态码与 code 正确返回给前端', async () => {
  const h = createHarness({ installedDsh: [] })
  const responses = []
  const router = createAppMarketRouter({
    send: (_res, status, data) => responses.push({ status, data }),
    readJson: async () => ({}),
    ops: h.ops,
  })
  try {
    await router.handle({
      req: { method: 'POST' },
      res: {},
      url: new URL('http://127.0.0.1/api/app-market/install'),
      body: { appId: 'ds-bot' },
    })
    assert.equal(responses.length, 1)
    assert.equal(responses[0].status, 409)
    assert.equal(responses[0].data.code, 'DSH_VERSION_REQUIRED')
  } finally {
    h.cleanup()
  }
})
