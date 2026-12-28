/**
 * 实例页装 / 卸 / 升插件时正在运行的实例：支持 HMR 的内核立刻热加载，不支持的如实说要重启。
 *
 * 需求：
 *   - 启动项在跑、内核带 dsh-hmr（且是起网页的 profile）→ 在实例页装 / 卸 / 升插件，
 *     Profile 目录当场更新、依赖当场安装，不重启进程、不再拉起一次 dsh；响应里的 live 说清楚结果
 *   - 装插件必须先把依赖装好、再让 dsh.profile.bundles 带上它（否则 HMR 会在包还没装好时去加载）
 *   - 只换依赖版本、挂载表没变时，戳一下 DSH-X 自己的 --patch 叠层让 HMR 重新组合
 *   - 内核不支持热加载时：环境照样保存，Profile 不动，响应列出 restartRequired，下次启动生效
 *   - 安装失败：环境不保存，package.json 按字节还原，运行中的实例不受影响
 */
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { packumentOf, startChannelServer } from './update-channel-fixture.mjs'
import {
  BASE, WEB, bootCalls, installCalls, profileManifest, profileManifestPath, readJson, recordingBin,
  seedProfile, setPluginExit, startPluginRegistry,
} from './environments-fixture.mjs'

const env = await startChannelServer({
  prefix: 'dsh-env-hot-',
  packument: packumentOf({ latest: '1.1.0' }, ['1.0.0', '1.1.0']),
  installed: ['1.0.0', '1.1.0'],
  bin: recordingBin,
})
// 插件版本解析 / 升级检查走这个 registry（dsh 本体也在里面，远端版本列表照样答得上来）
const registry = await startPluginRegistry({
  '@deepseek-ai/dsh': { tags: { latest: '1.1.0' }, versions: ['1.0.0', '1.1.0'] },
  'dsh-x-foo': { tags: { latest: '2.0.0' }, versions: ['1.0.0', '2.0.0'] },
  'dsh-x-drop': { tags: { latest: '1.0.0' }, versions: ['1.0.0'] },
})
process.env.npm_config_registry = registry.url
test.after(async () => {
  await env.cleanup()
  await registry.close()
})

async function okPost(path, body, headers) {
  const result = await env.call(path, body, headers)
  assert.ok(result.ok, `${path} 失败：HTTP ${result.status} ${JSON.stringify(result.data)}`)
  return result.data
}
const envView = async (id) => (await env.getJson('/api/environments')).environments.find((item) => item.id === id)
const depsOf = (view) => Object.fromEntries((view?.plugins || []).filter((item) => item.spec).map((item) => [item.name, item.spec]))
const savePreset = (body) => okPost('/api/launch-presets', body).then((data) => data.entry)
const launchHeader = (entry) => ({ 'x-dsh-launch-id': entry.id })
const startEntry = (entry) => env.call('/api/start', { version: entry.version, profile: entry.profile }, launchHeader(entry))
const stopEntry = (entry) => okPost('/api/stop', { version: entry.version, profile: entry.profile, home: entry.dshHome || env.home }, launchHeader(entry))
async function mustStart(entry) {
  const result = await startEntry(entry)
  assert.ok(result.ok, `启动「${entry.name}」失败：HTTP ${result.status} ${JSON.stringify(result.data)}`)
  return result.data
}
const live = async (profile) => (await env.state()).instances.filter((item) => item.home === env.home && item.profile === profile && ['starting', 'running'].includes(item.status))
const listIn = (home, profile) => {
  const manifest = readJson(profileManifestPath(home, profile))
  return { dependencies: manifest.dependencies || {}, bundles: manifest.dsh?.profile?.bundles || [] }
}
const overlayPath = () => join(env.data, 'shell', 'sidebar-browser.patch.yml')

/** 给某个假内核补上 dsh-hmr 与 base 组合包的 hmr 行，让能力探测认它支持热加载。 */
function enableHotReload(version) {
  const modules = join(env.data, 'versions', version, 'node_modules', '@deepseek-ai')
  mkdirSync(join(modules, 'dsh-hmr'), { recursive: true })
  writeFileSync(join(modules, 'dsh-hmr', 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-hmr', version }))
  mkdirSync(join(modules, 'dsh-base'), { recursive: true })
  writeFileSync(join(modules, 'dsh-base', 'cordis.patch.yml'), "- id: hmr\n  name: '@deepseek-ai/dsh-hmr'\n")
}

async function createEnv(name, dshVersion, specs = []) {
  const { environment } = await okPost('/api/environments/create', { name, dshVersion })
  for (const spec of specs) await okPost('/api/environments/plugins/add', { id: environment.id, spec })
  return environment
}

test.before(() => {
  enableHotReload('1.0.0')
})

test('运行中装插件：依赖先装好、挂载后加上，不重启实例，响应说明已热加载', async () => {
  const profile = 'hot-add'
  seedProfile(env.home, profile, profileManifest(profile))
  const target = await createEnv('热加载装', '1.0.0')
  const entry = await savePreset({ name: '热加载装', version: '1.0.0', profile, environment: target.id })
  await mustStart(entry)
  assert.equal(installCalls(env.home, profile).length, 0, '启动时清单一致，不该装依赖')
  assert.equal(bootCalls(env.home, profile).length, 1)

  const result = await okPost('/api/environments/plugins/add', { id: target.id, spec: 'dsh-x-foo@1.0.0' })
  assert.deepEqual(result.live, {
    applied: [{ home: env.home, profile, version: '1.0.0' }],
    restartRequired: [],
  }, '运行中的实例要当场热加载，没有需要重启的')

  const view = await envView(target.id)
  assert.equal(depsOf(view)['dsh-x-foo'], '1.0.0')
  assert.deepEqual(view.bundles, [BASE, WEB, 'dsh-x-foo'])
  assert.deepEqual(view.running, [{ home: env.home, profile, version: '1.0.0', hotReload: true }])
  assert.deepEqual(view.applied.find((item) => item.profile === profile), { home: env.home, profile }, '目录仍记在这个实例名下')

  const installs = installCalls(env.home, profile)
  assert.equal(installs.length, 1, '装插件时要在运行中的目录里跑一次依赖安装')
  const atInstall = JSON.parse(installs[0].manifest)
  assert.deepEqual(atInstall.dependencies, { 'dsh-x-foo': '1.0.0' }, '装依赖时清单里已有新插件')
  assert.deepEqual(atInstall.dsh.profile.bundles, [BASE, WEB], '装依赖完成前不能把新插件挂进 bundles（HMR 会在包还没装好时去加载）')
  assert.deepEqual(listIn(env.home, profile), { dependencies: { 'dsh-x-foo': '1.0.0' }, bundles: [BASE, WEB, 'dsh-x-foo'] }, '装完再挂载')

  assert.deepEqual((await live(profile)).map((item) => item.version), ['1.0.0'], '实例一直在跑')
  assert.equal(bootCalls(env.home, profile).length, 1, '不能靠重启实例来加载')
  await stopEntry(entry)
})

test('运行中卸插件：从挂载和依赖里去掉并同步依赖，不用重启', async () => {
  const profile = 'hot-remove'
  seedProfile(env.home, profile, profileManifest(profile))
  const target = await createEnv('热加载卸', '1.0.0', ['dsh-x-drop@1.0.0'])
  const entry = await savePreset({ name: '热加载卸', version: '1.0.0', profile, environment: target.id })
  await mustStart(entry)
  assert.deepEqual(listIn(env.home, profile), { dependencies: { 'dsh-x-drop': '1.0.0' }, bundles: [BASE, WEB, 'dsh-x-drop'] })

  const result = await okPost('/api/environments/plugins/remove', { id: target.id, name: 'dsh-x-drop' })
  assert.deepEqual(result.live.applied, [{ home: env.home, profile, version: '1.0.0' }])
  assert.deepEqual(listIn(env.home, profile), { dependencies: {}, bundles: [BASE, WEB] }, '挂载和依赖都要去掉')
  assert.equal(installCalls(env.home, profile).length, 2, '启动时装过一次，卸的时候要同步一次依赖')
  const atRemove = JSON.parse(installCalls(env.home, profile)[1].manifest)
  assert.deepEqual(atRemove.dsh.profile.bundles, [BASE, WEB], '依赖卸载前挂载已经去掉')
  assert.deepEqual(depsOf(await envView(target.id)), {})
  assert.equal(bootCalls(env.home, profile).length, 1, '没有重启')
  await stopEntry(entry)
})

test('运行中升级插件：换依赖版本并戳 --patch 叠层让 HMR 重算，不重启', async () => {
  const profile = 'hot-upgrade'
  seedProfile(env.home, profile, profileManifest(profile))
  const target = await createEnv('热加载升', '1.0.0', ['dsh-x-foo@1.0.0'])
  const entry = await savePreset({ name: '热加载升', version: '1.0.0', profile, environment: target.id })
  await mustStart(entry)
  assert.deepEqual(listIn(env.home, profile), { dependencies: { 'dsh-x-foo': '1.0.0' }, bundles: [BASE, WEB, 'dsh-x-foo'] })
  const overlayBefore = readFileSync(overlayPath(), 'utf8')

  const result = await okPost('/api/environments/plugins/upgrade', { id: target.id, name: 'dsh-x-foo' })
  assert.deepEqual((result.upgraded || []).map((item) => [item.name, item.from, item.to]), [['dsh-x-foo', '1.0.0', '2.0.0']])
  assert.deepEqual(result.live.applied, [{ home: env.home, profile, version: '1.0.0' }], '版本升级也要热生效')
  assert.equal(depsOf(await envView(target.id))['dsh-x-foo'], '2.0.0')

  const installs = installCalls(env.home, profile)
  assert.equal(installs.length, 2, '升级要把新版本装进运行中的目录')
  const atInstall = JSON.parse(installs[1].manifest)
  assert.deepEqual(atInstall.dependencies, { 'dsh-x-foo': '2.0.0' })
  assert.deepEqual(atInstall.dsh.profile.bundles, [BASE, WEB, 'dsh-x-foo'], '版本升级不增删挂载')
  assert.deepEqual(listIn(env.home, profile), { dependencies: { 'dsh-x-foo': '2.0.0' }, bundles: [BASE, WEB, 'dsh-x-foo'] })

  const overlayAfter = readFileSync(overlayPath(), 'utf8')
  assert.notEqual(overlayAfter, overlayBefore, '挂载表没变，HMR 不会因 manifest 重算：要改 --patch 叠层戳它重新组合')
  assert.match(overlayAfter, /^- id: ui-sidebar-browser$/m, '叠层里原有的放行补丁不能被刷掉')
  assert.match(overlayAfter, /^# dsh-x-hot-reload: \S+$/m)
  assert.equal(bootCalls(env.home, profile).length, 1, '没有重启')
  await stopEntry(entry)
})

test('内核不支持热加载：环境照常保存，正在运行的 Profile 不动，并返回 restartRequired', async () => {
  const profile = 'hot-plain'
  seedProfile(env.home, profile, profileManifest(profile))
  const target = await createEnv('不支持热加载', '1.1.0')
  const entry = await savePreset({ name: '不支持热加载', version: '1.1.0', profile, environment: target.id })
  await mustStart(entry)
  const before = readFileSync(profileManifestPath(env.home, profile), 'utf8')

  const result = await okPost('/api/environments/plugins/add', { id: target.id, spec: 'dsh-x-foo@1.0.0' })
  assert.deepEqual(result.live.applied, [])
  assert.deepEqual(result.live.restartRequired, [{ home: env.home, profile, version: '1.1.0', reason: 'no-hmr' }])
  assert.equal(readFileSync(profileManifestPath(env.home, profile), 'utf8'), before, '不支持热加载时不能悄悄改正在用的清单')
  assert.equal(installCalls(env.home, profile).length, 0)
  assert.equal(bootCalls(env.home, profile).length, 1)
  const view = await envView(target.id)
  assert.equal(depsOf(view)['dsh-x-foo'], '1.0.0', '环境本身照常记下新插件')
  assert.deepEqual(view.running, [{ home: env.home, profile, version: '1.1.0', hotReload: false, reason: 'no-hmr' }])
  await stopEntry(entry)
})

test('热加载失败：不保存环境，package.json 按字节还原，运行中的实例还在', async () => {
  const profile = 'hot-fail'
  seedProfile(env.home, profile, profileManifest(profile))
  const target = await createEnv('热加载失败', '1.0.0')
  const entry = await savePreset({ name: '热加载失败', version: '1.0.0', profile, environment: target.id })
  await mustStart(entry)
  const original = readFileSync(profileManifestPath(env.home, profile), 'utf8')
  setPluginExit(env.home, 1)
  let failed
  try {
    failed = await env.call('/api/environments/plugins/add', { id: target.id, spec: 'dsh-x-foo@1.0.0' })
  } finally {
    setPluginExit(env.home, 0)
  }
  assert.equal(failed.ok, false, '装不上就要报错，不能假装已热加载')
  assert.equal(typeof failed.data?.error, 'string')
  assert.equal(readFileSync(profileManifestPath(env.home, profile), 'utf8'), original, '清单要按字节还原')
  assert.deepEqual(depsOf(await envView(target.id)), {}, '失败时环境保持原样')
  assert.deepEqual((await live(profile)).map((item) => item.version), ['1.0.0'], '运行中的实例不受影响')

  // 修好后再装一次，能正常热加载；说明上一次失败没有留下半截状态
  const retry = await okPost('/api/environments/plugins/add', { id: target.id, spec: 'dsh-x-foo@1.0.0' })
  assert.deepEqual(retry.live.applied, [{ home: env.home, profile, version: '1.0.0' }])
  assert.deepEqual(listIn(env.home, profile), { dependencies: { 'dsh-x-foo': '1.0.0' }, bundles: [BASE, WEB, 'dsh-x-foo'] })
  await stopEntry(entry)
})

test('运行中指定旧版：安装选中版本、保持挂载并触发热加载，不重启', async (t) => {
  const profile = 'hot-change'
  const version = '1.0.0'
  seedProfile(env.home, profile, profileManifest(profile))
  const { id } = await createEnv(profile, version, ['dsh-x-foo@2.0.0'])
  const entry = await savePreset({ name: profile, version, profile, environment: id })
  await mustStart(entry)
  t.after(() => stopEntry(entry))
  assert.deepEqual(listIn(env.home, profile), { dependencies: { 'dsh-x-foo': '2.0.0' }, bundles: [BASE, WEB, 'dsh-x-foo'] })
  const overlay = readFileSync(overlayPath())

  const body = { id, name: 'dsh-x-foo', version: '1.0.0' }
  const result = await okPost('/api/environments/plugins/version', body)
  assert.deepEqual(result.live, { applied: [{ home: env.home, profile, version }], restartRequired: [] })
  assert.equal(depsOf(await envView(body.id))[body.name], body.version)
  const installs = installCalls(env.home, profile)
  assert.equal(installs.length, 2)
  const atInstall = JSON.parse(installs[1].manifest)
  const dependencies = { [body.name]: body.version }
  const bundles = [BASE, WEB, body.name]
  assert.deepEqual(atInstall.dependencies, dependencies)
  assert.deepEqual(atInstall.dsh.profile.bundles, bundles)
  assert.deepEqual(listIn(env.home, profile), { dependencies, bundles })
  assert.notDeepEqual(readFileSync(overlayPath()), overlay)
  assert.deepEqual((await live(profile)).map((item) => item.version), [version])
  assert.equal(bootCalls(env.home, profile).length, 1)
})
