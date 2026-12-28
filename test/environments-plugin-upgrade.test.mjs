/**
 * 实例插件升级要真装进目标配置（issue #168）：只改环境清单、磁盘还是旧版本，等于假更新。
 *
 * 需求：
 *   - 实例没在运行、但配置目录已经初始化（有 package.json）时点「更新到 x.y.z」：
 *     依赖真的装进那个目录、清单跟着换成新版本；不再只写 environment.json
 *   - 装不上就明确失败：环境清单保持原样，配置目录按字节还原
 *   - 版本徽标和检查更新以磁盘上实际装着的版本为准（清单写错也能恢复提示更新）
 *   - 给停着的目录装依赖不能去戳「热加载」那条全局叠层
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { packumentOf, startChannelServer } from './update-channel-fixture.mjs'
import {
  BASE, WEB, bootCalls, installCalls, profileManifest, profileManifestPath, readJson, recordingBin,
  seedProfile, setPluginExit, startPluginRegistry,
} from './environments-fixture.mjs'

const env = await startChannelServer({
  prefix: 'dsh-env-upgrade-',
  packument: packumentOf({ latest: '1.1.0' }, ['1.0.0', '1.1.0']),
  installed: ['1.0.0', '1.1.0'],
  bin: recordingBin,
})
const registry = await startPluginRegistry({
  '@deepseek-ai/dsh': { tags: { latest: '1.1.0' }, versions: ['1.0.0', '1.1.0'] },
  'dsh-x-foo': { tags: { latest: '2.0.0' }, versions: ['1.0.0', '2.0.0'] },
})
process.env.npm_config_registry = registry.url
test.after(async () => {
  await env.cleanup()
  await registry.close()
})

async function okPost(path, body) {
  const result = await env.call(path, body)
  assert.ok(result.ok, `${path} 失败：HTTP ${result.status} ${JSON.stringify(result.data)}`)
  return result.data
}
const envView = async (id) => (await env.getJson('/api/environments')).environments.find((item) => item.id === id)
const pluginOf = (view, name) => (view?.plugins || []).find((item) => item.name === name)
const depsIn = (home, profile) => readJson(profileManifestPath(home, profile)).dependencies || {}
const savePreset = (body) => okPost('/api/launch-presets', body).then((data) => data.entry)
const overlayPath = () => join(env.data, 'shell', 'sidebar-browser.patch.yml')

/** 在配置目录里写下「node_modules 里实际装着的版本」，用来验「磁盘版本」这条线索。 */
function plantInstalled(home, profile, name, version) {
  const dir = join(home, 'profiles', profile, 'node_modules', ...name.split('/'))
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version }))
}

/** 一个停着、但配置目录已经初始化的实例：清单里已经装着插件，并且真的在 node_modules 里。 */
async function stoppedInstance(label, { manifestVersion, diskVersion }) {
  const profile = `${label}-${manifestVersion}-${diskVersion}`
  seedProfile(env.home, profile, profileManifest(profile, {
    dependencies: { 'dsh-x-foo': manifestVersion },
    bundles: [BASE, WEB, 'dsh-x-foo'],
  }))
  plantInstalled(env.home, profile, 'dsh-x-foo', diskVersion)
  const { environment } = await okPost('/api/environments/create', { name: `停止升级 ${label} ${manifestVersion}`, dshVersion: '1.0.0' })
  for (const spec of [`dsh-x-foo@${manifestVersion}`]) await okPost('/api/environments/plugins/add', { id: environment.id, spec })
  const entry = await savePreset({ name: `停止升级 ${label} ${manifestVersion}`, version: '1.0.0', profile, environment: environment.id })
  return { profile, envId: environment.id, entry }
}

test('实例没在运行：升级把依赖真的装进配置目录，不再只改环境清单', async () => {
  const { profile, envId } = await stoppedInstance('idle', { manifestVersion: '1.0.0', diskVersion: '1.0.0' })
  assert.equal(installCalls(env.home, profile).length, 0, '还没有装过依赖')
  const before = await envView(envId)
  assert.equal(pluginOf(before, 'dsh-x-foo').spec, '1.0.0')
  assert.equal(pluginOf(before, 'dsh-x-foo').current, '1.0.0', '徽标版本看磁盘')
  assert.equal(pluginOf(before, 'dsh-x-foo').pendingInstall, false, '清单和磁盘一致时不该提示待安装')
  assert.deepEqual(depsIn(env.home, profile), { 'dsh-x-foo': '1.0.0' })

  const result = await okPost('/api/environments/plugins/upgrade', { id: envId })
  assert.deepEqual((result.upgraded || []).map((item) => [item.name, item.from, item.to]), [['dsh-x-foo', '1.0.0', '2.0.0']])
  assert.deepEqual(result.live.applied, [], '没有实例在跑，不算热加载')
  assert.deepEqual(result.live.restartRequired, [], '也没有需要重启的实例')

  const installs = installCalls(env.home, profile)
  assert.equal(installs.length, 1, '停着的实例也要真跑一次依赖安装')
  assert.deepEqual(JSON.parse(installs[0].manifest).dependencies, { 'dsh-x-foo': '2.0.0' }, '装依赖时清单里已是新版本')
  assert.deepEqual(depsIn(env.home, profile), { 'dsh-x-foo': '2.0.0' }, '配置目录的依赖声明换成了新版本')
  assert.equal(bootCalls(env.home, profile).length, 0, '不能靠拉起实例来装')
  assert.equal(pluginOf(await envView(envId), 'dsh-x-foo').spec, '2.0.0', '环境清单也换成新版本')
  // 停着的目录不走热加载那条路：不能去戳全局共享的叠层标记打扰别的实例
  assert.equal(!existsSync(overlayPath()) || !readFileSync(overlayPath(), 'utf8').includes('dsh-x-hot-reload'), true,
    '给停着的目录装依赖不该触发热加载叠层')
})

test('清单写了新版本、磁盘还是旧版本：照样提示有更新，升级会把旧包换成新版本', async () => {
  const { profile, envId } = await stoppedInstance('drift', { manifestVersion: '2.0.0', diskVersion: '1.0.0' })
  const view = await envView(envId)
  assert.equal(pluginOf(view, 'dsh-x-foo').spec, '2.0.0', '清单里写的是新版本')
  assert.equal(pluginOf(view, 'dsh-x-foo').current, '1.0.0', '徽标显示磁盘上实际装着的旧版本')
  assert.equal(pluginOf(view, 'dsh-x-foo').pendingInstall, true, '清单超前于磁盘时标出待安装的清单版本')

  const check = await okPost('/api/environments/plugins/updates', { id: envId })
  assert.equal(check.updates['dsh-x-foo']?.current, '1.0.0', '比对基准是磁盘上的版本')
  assert.equal(check.updates['dsh-x-foo']?.available, true, '清单超前不能盖住「还有更新」')
  assert.equal(check.updates['dsh-x-foo']?.latest, '2.0.0')

  const result = await okPost('/api/environments/plugins/upgrade', { id: envId })
  assert.deepEqual((result.upgraded || []).map((item) => [item.name, item.from, item.to]), [['dsh-x-foo', '1.0.0', '2.0.0']])
  const installs = installCalls(env.home, profile)
  assert.equal(installs.length, 1, '清单已经写着目标版本，也要重新装一次把旧包装上去')
  assert.deepEqual(JSON.parse(installs[0].manifest).dependencies, { 'dsh-x-foo': '2.0.0' })
  assert.equal(pluginOf(await envView(envId), 'dsh-x-foo').spec, '2.0.0')
})

test('停着的实例装不上：明确报错，环境清单与配置目录都保持原样', async () => {
  const { profile, envId } = await stoppedInstance('fail', { manifestVersion: '1.0.0', diskVersion: '1.0.0' })
  const manifestBefore = readFileSync(profileManifestPath(env.home, profile), 'utf8')
  const depsBefore = depsIn(env.home, profile)
  setPluginExit(env.home, 1)
  let failed
  try {
    failed = await env.call('/api/environments/plugins/upgrade', { id: envId })
  } finally {
    setPluginExit(env.home, 0)
  }
  assert.equal(failed.ok, false, '装不上要报错，不能假装升级成功')
  assert.equal(typeof failed.data?.error, 'string')
  assert.equal(readFileSync(profileManifestPath(env.home, profile), 'utf8'), manifestBefore, '配置目录的清单按字节还原')
  assert.deepEqual(depsIn(env.home, profile), depsBefore)
  assert.equal(pluginOf(await envView(envId), 'dsh-x-foo').spec, '1.0.0', '失败时环境清单不能改成新版本')
  const check = await okPost('/api/environments/plugins/updates', { id: envId })
  assert.equal(check.updates['dsh-x-foo']?.available, true, '失败之后仍然提示有更新')
})
