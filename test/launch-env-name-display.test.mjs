/**
 * 启动项/实例显示名与关联配置回归用例。
 *
 * 覆盖三类回归：
 *   1) 实例页新建/复制/改名的实例没有独立参考配置时，targetProfile 不能再回退成 web，
 *      也不能让新实例在下拉框里和 web 撞名被去重掉；
 *   2) 实例改名、配置改名后，绑定它的启动项 profile / 实例显示名一起同步，不再残留旧名；
 *   3) 编辑启动项卡片/下拉显示真实的启动项名与实例名（new/old），内置徽标只给内置启动项。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import { packumentOf, startChannelServer } from './update-channel-fixture.mjs'
import { profileManifest, seedProfile } from './environments-fixture.mjs'

const read = (name) => readFileSync(new URL(`../src/public/${name}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const indexHtml = read('index.html')
const page = [indexHtml, read('version-manager.js'), read('guided-launch.js'), read('profile-picker.js')].join('\n')

function functionSource(name) {
  const start = [`    function ${name}(`, `    async function ${name}(`, `  function ${name}(`, `  async function ${name}(`]
    .map((mark) => page.indexOf(mark)).find((index) => index >= 0)
  assert.ok(start >= 0, `页面里找不到函数 ${name}()`)
  let depth = 0
  for (let i = page.indexOf('{', start); i < page.length; i += 1) {
    if (page[i] === '{') depth += 1
    else if (page[i] === '}') {
      depth -= 1
      if (depth === 0) return page.slice(start, i + 1)
    }
  }
  throw new Error(`函数 ${name}() 的花括号没有配平`)
}

const pathHelpers = (() => {
  const start = page.indexOf('    const normalizeHomePath =')
  const end = page.indexOf('    let launchSourceMode =', start)
  assert.ok(start >= 0 && end > start)
  return page.slice(start, end)
})()

// ---------------------------------------------------------------- 后端：实例名 / 目标配置

const env = await startChannelServer({
  prefix: 'dsh-env-name-display-',
  packument: packumentOf({ latest: '1.0.0' }, ['1.0.0']),
  installed: ['1.0.0'],
})
test.after(() => env.cleanup())

const okPost = async (path, body) => {
  const result = await env.call(path, body)
  assert.ok(result.ok, `${path} 失败：HTTP ${result.status} ${JSON.stringify(result.data)}`)
  return result.data
}
const listEnvs = async () => (await env.getJson('/api/environments')).environments
const envById = async (id) => (await listEnvs()).find((item) => item.id === id)
const storedPreset = (id) => (env.stored().launchPresets || []).find((item) => item.id === id)

test('实例页新建的 new 实例：界面配置名提示是 new 不是 web，绑定启动项后卡片配置名也是 new', async () => {
  const created = (await okPost('/api/environments/create', { name: 'new', dshVersion: '1.0.0' })).environment
  const view = await envById(created.id)
  assert.equal(view.name, 'new')
  assert.equal(view.profileHint, 'new', '新建实例给界面的配置名提示是实例名 new，不是 web')
  assert.notEqual(view.profileHint, 'web')
  assert.equal(view.targetProfileKnown, false, '没有绑定/写入记录的实例标记为参考配置未知')
  assert.equal(view.targetProfile, 'web', 'targetProfile 保留旧语义，插件/备份查阅兼容既有行为')

  const saved = (await okPost('/api/launch-presets', {
    name: 'dsh-new', version: '1.0.0', profile: view.profileHint, environment: created.id,
  })).entry
  assert.equal(saved.profile, 'new', '选实例保存时 profile 跟着实例走')
  assert.equal(storedPreset(saved.id).profile, 'new')
  assert.equal(saved.name, 'dsh-new')
})

test('复制实例得到独立参考配置，不会和原实例/默认 web 撞名；中文名也能得到唯一可用配置', async () => {
  const source = (await okPost('/api/environments/create', { name: 'source-one', dshVersion: '1.0.0' })).environment
  const copy = (await okPost('/api/environments/create', { name: 'old', from: source.id })).environment
  const copyView = await envById(copy.id)
  assert.equal(copyView.profileHint, 'old', '复制并改名后的实例用新实例名，不能显示成 web 或旧名')
  assert.notEqual(copyView.profileHint, 'web')

  const chinese = (await okPost('/api/environments/create', { name: '新实例', dshVersion: '1.0.0' })).environment
  const chineseView = await envById(chinese.id)
  assert.match(chineseView.profileHint, /^[A-Za-z0-9._-]{1,32}$/, '中文实例名回退到合法且唯一的配置名')
  assert.notEqual(chineseView.profileHint, 'web', '不能和默认 web 配置撞名')
  assert.equal(chineseView.profileHint, chinese.id)
})

test('实例改名不丢配置目录；配置改名时实例显示名、profileHint 与启动项 profile 一起同步', async () => {
  seedProfile(env.home, 'fresh', profileManifest('fresh'))
  const created = (await okPost('/api/environments/create', { name: 'fresh', dshVersion: '1.0.0' })).environment
  const view = await envById(created.id)
  assert.equal(view.profileHint, 'fresh')
  const saved = (await okPost('/api/launch-presets', {
    name: 'dsh-fresh', version: '1.0.0', profile: view.profileHint, environment: created.id,
  })).entry
  assert.equal(storedPreset(saved.id).profile, 'fresh')

  // 改实例显示名：启动项实际使用的配置目录不变（数据不搬），也不能被重置成 web
  await okPost('/api/environments/update', { id: created.id, name: 'dsh-renamed' })
  assert.equal((await envById(created.id)).name, 'dsh-renamed')
  assert.equal((await envById(created.id)).targetProfile, 'fresh', '绑定启动项的实例以实际使用的 profile 为准')
  assert.equal((await envById(created.id)).profileHint, 'fresh')
  assert.equal(storedPreset(saved.id).profile, 'fresh', '改实例显示名不能悄悄换掉启动项的配置目录')

  // 配置改名 fresh → final：启动项的 profile、实例的 targetProfile / profileHint 跟着改
  await okPost('/api/profiles/rename', { profile: 'fresh', name: 'final' })
  const renamedEnv = await envById(created.id)
  assert.equal(renamedEnv.targetProfile, 'final')
  assert.equal(renamedEnv.profileHint, 'final')
  assert.equal(storedPreset(saved.id).profile, 'final', '配置改名后启动项 profile 也跟着改，不再残留旧名')

  // 收养来的环境默认与配置同名：配置改名后实例显示名也要跟着改
  seedProfile(env.home, 'adopted-a', profileManifest('adopted-a'))
  const adoptedPreset = (await okPost('/api/launch-presets', {
    name: 'adopted-entry', version: '1.0.0', profile: 'adopted-a',
  })).entry
  const adoptedEnvId = adoptedPreset.environment
  assert.equal((await envById(adoptedEnvId)).name, 'adopted-a')
  await okPost('/api/profiles/rename', { profile: 'adopted-a', name: 'adopted-b' })
  const adoptedEnv = await envById(adoptedEnvId)
  assert.equal(adoptedEnv.name, 'adopted-b', '随配置名生成的实例显示名跟着配置改名')
  assert.equal(adoptedEnv.targetProfile, 'adopted-b')
  assert.equal(adoptedEnv.profileHint, 'adopted-b')
  assert.equal(storedPreset(adoptedPreset.id).profile, 'adopted-b')
})

// ---------------------------------------------------------------- 前端：编辑启动项下拉

function envPickerHarness({ envs, selectedId, launchProfile = 'web', launchMode = 'existing' }) {
  const valueEl = { textContent: '' }
  const pickEl = { classList: { toggle() {}, remove() {}, add() {} }, setAttribute() {}, title: '' }
  const iconUse = { href: '', setAttribute(k, v) { if (k === 'href') this.href = v } }
  const context = vm.createContext({
    state: { dshHome: 'C:\\global', profiles: [], webProfiles: [], profilesByHome: {}, webProfilesByHome: {}, dshHomes: [], launchPresets: [] },
    environmentState: { list: envs },
    launchEntries: () => context.state.launchPresets,
    homeOptions: () => new Map(),
    launchBackendIsRemote: () => false,
    connectionById: () => null,
    launchConnectionIdEl: { value: '' },
    launchRemoteHomeEl: { value: '' },
    launchWslHomeEl: { value: '' },
    launchDshHomeEl: { value: '' },
    launchProfile,
    launchProfileMode: launchMode,
    launchCopySource: null,
    launchCopyCandidates: [],
    launchCopyAnchorEl: null,
    launchCopyPickEl: { setAttribute() {} },
    launchEnvironmentPickEl: pickEl,
    launchEnvironmentPickValueEl: valueEl,
    launchCopyListEl: { innerHTML: '' },
    connectionForHomeKey: () => null,
    parseSshHomeKey: () => null,
    parseWslHomeKey: () => null,
    connectionTarget: () => '',
    launchHomeOf: () => '',
    escapeHtml: (v) => String(v),
    t: (text, vars = {}) => String(text).replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? ''),
    document: {
      getElementById: (id) => (
        id === 'launchEnvironmentPickIcon'
          ? { querySelector: () => iconUse }
          : id === 'launchEnvironment'
            ? { value: selectedId }
            : null
      ),
    },
  })
  vm.runInContext(`${pathHelpers}\n${functionSource('collectLaunchCopyItems')}\n${functionSource('paintLaunchCopyList')}\n${functionSource('paintLaunchEnvironmentPick')}`, context)
  return { context, valueEl }
}

test('编辑启动项的实例下拉按实例列出：新建/同名参考配置的实例不会被去重吞掉', () => {
  const { context } = envPickerHarness({
    envs: [
      { id: 'env-web', name: 'web', targetProfile: 'web', profileHint: 'web', targetHome: 'C:\\global', dshVersion: 'auto', updateChannel: 'official' },
      // 旧数据里新建实例也曾算出 web 的 targetProfile：即使撞名也必须列出这一项
      { id: 'env-new', name: 'new', targetProfile: 'web', profileHint: 'new', targetHome: 'C:\\global', dshVersion: '0.3.0-rc.5', updateChannel: 'official' },
    ],
    selectedId: 'env-new',
  })
  context.paintLaunchCopyList()
  const html = context.launchCopyListEl.innerHTML
  assert.match(html, /data-copy-index="1"[\s\S]*?<strong>new<\/strong>/, '新建实例出现在实例下拉里')
  assert.match(html, /<strong>web<\/strong>/, '原有实例照常显示')
})

test('首页添加启动项：同目录同配置的实例都可见，只勾选指定实例或新建方式', () => {
  const envs = [
    { id: 'env-web', name: 'web', targetProfile: 'web', dshVersion: '0.3.0-rc.1' },
    { id: 'env-new', name: '软件逆向分析', targetProfile: 'web', dshVersion: '0.4.0-alpha.1' },
  ]
  const { context } = envPickerHarness({ envs, selectedId: 'env-new' })
  context.launchCopyAnchorEl = context.launchEnvironmentPickEl
  const selected = () => {
    context.paintLaunchCopyList()
    const html = context.launchCopyListEl.innerHTML
    assert.match(html, /<strong>web<\/strong>/)
    assert.match(html, /<strong>软件逆向分析<\/strong>/)
    return [...html.matchAll(/aria-selected="true" (data-[\w-]+="\d+")/g)].map((m) => m[1])
  }
  assert.deepEqual(selected(), ['data-copy-index="1"'])
  context.launchProfileMode = 'new'
  assert.deepEqual(selected(), ['data-env-new="1"'])
  context.launchProfileMode = 'copy'
  context.launchCopySource = { home: context.state.dshHome, profile: 'web', envId: 'env-new' }
  assert.deepEqual(selected(), ['data-env-inherit="1"'])
  context.launchInheritPickMode = true
  assert.deepEqual(selected(), ['data-copy-index="1"'])
})

test('编辑启动项时选中实例按实例名显示，不因 profile 残留成 web 或旧值退回显示 web', () => {
  const { context, valueEl } = envPickerHarness({
    envs: [
      { id: 'env-new', name: 'new', targetProfile: 'web', profileHint: 'new', targetHome: 'C:\\global', dshVersion: '0.3.0-rc.5', updateChannel: 'official' },
      { id: 'env-old', name: 'dsh-old', targetProfile: 'web', profileHint: 'old', targetHome: 'C:\\global', dshVersion: '0.2.2-rc.5', updateChannel: 'official' },
    ],
    selectedId: 'env-new',
    launchProfile: 'web', // 旧数据残留：表单里缓存的 profile 还是 web
  })
  context.paintLaunchEnvironmentPick()
  assert.equal(valueEl.textContent, 'new · 0.3.0-rc.5')
  assert.doesNotMatch(valueEl.textContent, /web/)
})

test('编辑启动项打开时用选中实例的参考配置替换掉旧残留 profile', async () => {
  const source = read('environments-page.js')
  const start = source.indexOf("  // ---- 启动项编辑框里的「实例」下拉 ----")
  const end = source.indexOf('  globalThis.onLaunchEditorOpen =', start)
  assert.ok(start >= 0 && end > start, '找不到 fillLaunchEnvironments 片段')
  const slice = source.slice(start, end)
  const values = { profile: 'web', version: 'auto' }
  const calls = { setProfile: [], setVersion: [] }
  const envSelect = { innerHTML: '', value: '', dataset: {}, onchange: null }
  const envHint = { textContent: '', hidden: false }
  const context = vm.createContext({
    byId: (id) => (id === 'launchDialog' ? { hidden: false } : id === 'launchEnvironment' ? envSelect : id === 'launchEnvironmentHint' ? envHint : null),
    localEnvironments: [],
    AUTO_VERSION: 'auto',
    UPDATE_CHANNELS: ['official'],
    launchChannel: () => 'official',
    t: (text, vars = {}) => String(text).replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? ''),
    escapeHtml: String,
    syncUiSelect() {},
    versionText: (item) => item.dshVersion,
    thirdParty: () => [],
    paintLaunchVersionGroup() {},
    paintLaunchEnvironmentPick() {},
    paintLaunchCopyPick() {},
    get launchProfile() { return values.profile },
    set launchProfile(v) { values.profile = v },
    setLaunchVersion: (version, channel) => { values.version = version; values.channel = channel; calls.setVersion.push([version, channel]) },
    setLaunchProfile: (profile) => { values.profile = profile; calls.setProfile.push(profile) },
    fetchEnvironmentsForConnection: async () => {
      context.localEnvironments = [
        { id: 'env-old', name: 'dsh-old', targetProfile: 'web', profileHint: 'old', targetHome: '', dshVersion: '0.2.2-rc.5', updateChannel: 'official' },
      ]
      return context.localEnvironments
    },
  })
  vm.runInContext(`${slice}\nglobalThis.__fill = fillLaunchEnvironments`, context)
  await context.__fill({ id: 'p1', environment: 'env-old', profile: 'web', version: '0.2.2-rc.5', dshHome: '' })
  assert.deepEqual(calls.setProfile, ['old'], '旧残留 profile web 被实例的 old 替换')
  assert.equal(envSelect.value, 'env-old', '按环境 id 选中所属实例')
  assert.match(envSelect.innerHTML, /dsh-old · 0\.2\.2-rc\.5/)

  // 用户真的换到另一实例时 profile 也跟着切
  envSelect.value = 'env-old'
  values.profile = 'web'
  envSelect.dataset.saved = 'other-marker'
  envSelect.onchange()
  assert.equal(values.profile, 'old')
})

test('env-launch-config：换实例/仅保存时以实例参考配置为准，不再保留旧 profile', () => {
  const source = read('env-launch-config.js')
  assert.match(source, /const nextProfile = linkedEnv\?\.profileHint \|\| linkedEnv\?\.targetProfile \|\| entry\.profile \|\| 'web'/, '保存弹窗用绑定实例的 profileHint/targetProfile 同步 profile')
  assert.match(source, /list\.find\(\(item\) => item\.name === profile\)/, '按 profile 找实例时兼容实例显示名')
})

// ---------------------------------------------------------------- 首页启动项卡片

function cardHarness(entries) {
  const list = { innerHTML: '', querySelectorAll: () => [], insertAdjacentElement() {} }
  const context = vm.createContext({
    state: { dshHome: 'home', instances: [], installed: ['0.2.2-rc.5', '0.3.0-rc.5'], launchPresets: entries, installing: null },
    action: '', launchProfile: 'web',
    launchEntries: () => entries,
    installedList: () => ['0.2.2-rc.5', '0.3.0-rc.5'],
    resolveLaunchVersion: (entry) => entry.version,
    installedList: () => ['0.2.2-rc.5', '0.3.0-rc.5'],
    recommendedVersion: () => '0.3.0-rc.5',
    compareVersion: () => 0,
    latestRemoteVersion: () => '0.3.0-rc.5',
    launchLatestVersion: () => '',
    runningInfo: () => null,
    runningInfoForEntry: () => null,
    launchEntryTask: () => undefined,
    versionInstalls: new Map(),
    launchIconMarkup: () => '<svg></svg>',
    escapeHtml: (value) => String(value ?? ''),
    t: (text) => text,
    render() {}, notify() {}, openInstance: async () => {}, post: () => Promise.resolve({}),
    launchDialogEl: { hidden: true }, launchSaveEl: { disabled: false }, launchDeleteEl: { disabled: false }, launchDialogClosing: false,
    launchPresetsEl: list, launchHomeMarkup: '', launchAddEl: { hidden: true, disabled: false, focus() {} },
    DEFAULT_LAUNCH_ID: '0000000000000000',
    document: { activeElement: null },
    state: { dshHome: 'home', instances: [], installed: ['0.2.2-rc.5', '0.3.0-rc.5'], launchPresets: entries, installing: null },
  })
  vm.runInContext(indexHtml.slice(indexHtml.indexOf('    const launchActions ='), indexHtml.indexOf('    let launchHomeMarkup ='))
    + indexHtml.slice(indexHtml.indexOf('    function runningInfo('), indexHtml.indexOf('    function paintLaunchHomePath()'))
    + indexHtml.slice(indexHtml.indexOf('    function paintLaunchHome('), indexHtml.indexOf('    async function manageLaunchEntry(')), context)
  context.paintLaunchHome()
  return list.innerHTML
}

test('启动项卡片：内置徽标只给内置启动项，dsh-new 的配置显示 new 而不是 web', () => {
  const entries = [
    { id: '0000000000000000', name: 'dsh-old', version: '0.3.0-rc.5', profile: 'old', port: 0 },
    { id: 'abcdef0123456789', name: 'dsh-new', version: '0.3.0-rc.5', profile: 'new', port: 0, environment: 'env-new' },
  ]
  const html = cardHarness(entries)
  const cards = Object.fromEntries(html.split('data-launch-key="').slice(1).map((chunk) => [chunk.slice(0, chunk.indexOf('"')), chunk]))
  assert.match(cards['0000000000000000'], /class="launch-builtin">内置<\/span>/, '第一项内置启动项仍有内置徽标')
  assert.doesNotMatch(cards['abcdef0123456789'], /class="launch-builtin"/, '普通启动项不能误挂内置徽标')
  assert.match(cards['abcdef0123456789'], /class="launch-meta-home">new<\/span>/, '卡片显示实例配置名 new')
  assert.doesNotMatch(cards['abcdef0123456789'], /class="launch-meta-home">web<\/span>/, '不能显示成默认 web')
})
