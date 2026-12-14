import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { readEnSource } from './helpers/frontend-source.mjs'
import vm from 'node:vm'

const read = (name) => readFileSync(new URL(`../src/public/${name}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const page = [read('index.html'), read('version-manager.js'), read('connections-remote.js'), read('guided-launch.js'), read('profile-picker.js')].join('\n')
const findMark = (mark, after = 0) => {
  const direct = page.indexOf(mark, after)
  if (direct >= 0) return direct
  const dedented = mark.split('\n').map((line) => (line.startsWith('  ') ? line.slice(2) : line)).join('\n')
  return dedented !== mark ? page.indexOf(dedented, after) : -1
}
const section = (from, to) => {
  const start = findMark(from)
  return page.slice(start, findMark(to, start))
}
const homes = section('    function paintLaunchHomePath()', '    // ---- 连接管理')
// 目录下拉的候选列表和「环境」页共用一份实现，一起装进沙箱。
const homeList = section('    function homeOptions(current)', '    function paintPluginHomes()')
// 显示名会跳过「名字就是路径」的脏数据，判定要跟页面用同一份路径归一化。
const pathHelpers = section('    const normalizeHomePath =', '    let launchSourceMode =')
const recovery = section('    function recoveryOptions()', '    function renderRecovery()')
const save = section('    launchFormEl.onsubmit = async', '    launchDeleteEl.onclick = async')

function editor(getJson = async () => ({ home: 'D:/isolated', profiles: ['web'], webProfiles: ['web'] })) {
  const calls = []
  const elements = { launchRecover: {}, launchDshHomeTrigger: {} }
  const context = vm.createContext({
    launchDshHomeEl: { value: '' },
    launchProfileEl: {}, launchProfile: 'web', launchDialogEl: { hidden: false }, launchDialogRevision: 1,
    editingLaunchId: 'work', launchPluginScope: '', editorRecovery: null, recoveryHintEl: {},
    state: { dshHome: 'C:/global', profile: 'web', profiles: ['web'], webProfiles: ['web'], dshHomes: [], dshHomeNames: {},
      launchPresets: [{ id: 'work', profile: 'web', dshHome: 'D:/isolated' }] },
    launchHomeAutoNew: false,
    launchProfileMode: 'existing',
    t: (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, key) => values[key] ?? ''),
    escapeHtml: (text) => text.replaceAll('&', '&amp;').replaceAll('"', '&quot;'),
    document: { getElementById: (id) => elements[id] },
    syncUiSelect() {}, renderRecovery() {}, loadRecovery() {}, notify: (text) => calls.push(text),
    paintLaunchEnvTrigger() {}, paintPluginHomes() {},
    getJson, post: async (...args) => { calls.push(args); return {} },
    launchEntries: () => context.state.launchPresets,
    PLUGIN_HOME_MANAGE: '__manage__', openPluginHomesDialog() {},
    parseWslHomeKey: (key) => String(key).startsWith('wsl://') ? { distro: 'Debian', home: '~/.dsh' } : null,
  })
  vm.runInContext(pathHelpers + homeList + recovery + homes, context)
  return { context, elements, calls }
}

test('WSL / SSH 自动版本的启动请求始终带 auto，不带上一次用过的旧版本', () => {
  const start = section('    async function startLaunchInstance(', '    async function startVersion(')
  assert.match(start, /if \(remote && entry\?\.version === 'auto'\) version = 'auto'/, '在打开进度页前把版本改回 auto')
  assert.match(start, /const bootPage = openBootPage\(version, profile, launchId\)/, '进度页用纠正后的版本')
  assert.match(start, /post\('\/api\/start', \{ version, profile \}, \{ launchId \}\)/, '启动请求用纠正后的版本')
  assert.doesNotMatch(start, /if \(!wsl && !installedList\(\)\.includes\(version\)\)/, 'SSH 远端不能先跑本地安装')
})

test('目录下拉：第一项是本机，已保存的独立目录仍留在选项里', () => {
  const { context: c, elements } = editor()
  c.paintLaunchHomes('D:/isolated')
  assert.equal(c.launchDshHomeEl.value, 'D:/isolated')
  assert.equal(elements.launchDshHomeTrigger.title, 'D:/isolated', '完整路径挂在触发器上')
  assert.match(c.launchDshHomeEl.innerHTML, /<option value="">本机（C:\/global）<\/option>/, '空值项写清继承的是哪个目录')
  assert.match(c.launchDshHomeEl.innerHTML, /<option value="D:\/isolated">D:\/isolated<\/option>/, '启动项自己的目录不能从列表里消失')
  assert.equal(elements.launchRecover.disabled, false)
  assert.equal(c.recoveryOptions().launchId, 'work')
  c.state.dshHomeNames = { 'D:/isolated': '独立工作' }
  c.paintLaunchHomes('D:/isolated')
  assert.match(c.launchDshHomeEl.innerHTML, /独立工作（D:\/isolated）/, '命名过的目录带上名字')
  c.paintLaunchHomes('D:/new-draft')
  assert.equal(elements.launchRecover.disabled, true)
  assert.equal(c.recoveryOptions(), null, '未保存的独立目录不能误修全局 Profile')
  c.paintLaunchHomes('')
  assert.equal(c.launchDshHomeEl.value, '')
  assert.equal(elements.launchDshHomeTrigger.title, 'C:/global')
  assert.equal(c.recoveryOptions().launchId, '')
})

test('WSL 合成键不会当成本机目录出现在下拉里，也不会重复成两行', () => {
  const { context: c } = editor()
  c.state.instances = [{ version: '1.0.0', profile: 'web', home: 'wsl://Debian/~%2F.dsh' }]
  c.state.launchPresets.push({ id: 'wsl', profile: 'web', dshHome: 'wsl://Debian/~%2F.dsh' })
  c.paintLaunchHomes('')
  assert.doesNotMatch(c.launchDshHomeEl.innerHTML, /wsl:\/\//, 'WSL 行由选择窗单独渲染')
  c.paintLaunchHomes('wsl://Debian/~%2F.dsh')
  assert.doesNotMatch(c.launchDshHomeEl.innerHTML, /wsl:\/\//, '当前值也不能把合成键塞回本机目录')
})

test('目录的迟到响应不能覆盖另一次选择，目录检查后按新目录刷新 Profile', async () => {
  let resolve
  const { context: c } = editor(() => new Promise((done) => { resolve = done }))
  c.launchDshHomeEl.value = 'D:/old'
  const pending = c.refreshLaunchHomeProfiles(true)
  c.paintLaunchHomes('D:/new')
  resolve({ home: 'D:/old', profiles: ['old-profile'], webProfiles: ['old-profile'] })
  assert.equal(await pending, false)
  assert.equal(c.launchDshHomeEl.value, 'D:/new')
  assert.equal(c.state.profilesByHome, undefined)
  c.getJson = async () => ({ home: 'D:/new', profiles: ['web'], webProfiles: ['web'] })
  c.launchProfile = 'old-profile'
  assert.equal(await c.refreshLaunchHomeProfiles(true), true)
  assert.equal(c.launchProfile, 'web')
  assert.deepEqual(Array.from(c.state.profilesByHome['D:/new']), ['web'])
})

test('自定义档的用户目录交给目录下拉面板，底下的下拉只当真相源', () => {
  const field = section('id="launchEnvField"', 'id="launchEnvironmentField"')
  // 一行「数据」触发器：只挑数据目录（与下面的「实例」对应，启动项 = 数据 + 实例）
  assert.match(field, /<label for="launchEnvPick" data-i18n="数据">数据<\/label>/)
  assert.doesNotMatch(field, /目录与 Profile|启动环境|目录与配置|用户目录/, '旧叫法不再出现在这一格')
  assert.match(field, /id="launchEnvPick" aria-haspopup="listbox"/)
  assert.match(field, /id="launchEnvPickIcon"/)
  assert.match(field, /id="launchEnvPickValue"/)
  assert.doesNotMatch(field, /launchPickHome|launchResetHome|readonly/)
  assert.doesNotMatch(field, /<datalist|浏览…/)
  // 两个真下拉都还在（回填、保存、恢复都读它们），只是藏起来
  assert.match(field, /<select id="launchDshHome"[^>]*hidden><\/select>/)
  assert.match(field, /<select id="launchProfile" title="Profile" hidden><\/select>/)
  assert.ok(!page.includes('id="launchHomeSelectField"'), '目录下拉不再单独占一行')
  // 项目目录已经下线：编辑弹窗里选目录的只剩这一处
  assert.doesNotMatch(page, /id="launchWorkdir"|id="launchProjectDir"/)
  // 原生 select 得接进自绘那套，否则点开的是系统菜单（藏起来的这两个也在其中）
  assert.match(page, /querySelectorAll\('#launchDshHome[^']*#launchProfile[^']*#pluginHome/)

  // paintLaunchEnvTrigger 只显示用户目录名称与路径（不再拼 › profile）
  const iconUse = { href: '', setAttribute(k, v) { if (k === 'href') this.href = v } }
  const pickEl = {
    classList: { toggle() {}, remove() {}, add() {} },
    setAttribute(k, v) { this[k] = v },
    title: '',
  }
  const valueEl = { textContent: '' }
  const { context: c } = editor()
  Object.assign(c, {
    launchEnvPickEl: pickEl,
    launchEnvPickValueEl: valueEl,
    launchConnectionIdEl: { value: '' },
    launchRemoteHomeEl: { value: '' },
    launchWslHomeEl: { value: '' },
    launchWslDistroEl: { value: '' },
    launchBackendIsRemote: () => false,
    connectionById: () => null,
    pluginHomeName: () => '',
    folderBaseName: (p) => String(p).replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean).pop() || '',
    document: { getElementById: (id) => (id === 'launchEnvPickIcon' ? { querySelector: () => iconUse } : null) },
  })
  vm.runInContext(section('    function paintLaunchEnvTrigger()', '    function paintPickerHomes()'), c)
  c.paintLaunchEnvTrigger()
  assert.equal(valueEl.textContent, 'global · C:/global', '只展示目录名与路径')
  assert.doesNotMatch(valueEl.textContent, /›|web/, '不拼接 profile')
  assert.equal(iconUse.href, '/icons.svg#lucide-folder')
})

test('下拉末项是管理目录：选中它只开弹窗，不会把占位值当成目录', () => {
  const { context: c } = editor()
  let opened = 0
  c.openPluginHomesDialog = () => { opened += 1 }
  c.paintLaunchHomes('D:/isolated')
  assert.match(c.launchDshHomeEl.innerHTML, new RegExp(`<option value="${c.PLUGIN_HOME_MANAGE}">管理目录…</option>$`))
  c.launchDshHomeEl.value = c.PLUGIN_HOME_MANAGE
  c.launchDshHomeEl.onchange()
  assert.equal(opened, 1, '管理入口打开目录管理弹窗')
  assert.equal(c.launchDshHomeEl.value, 'D:/isolated', '关掉弹窗后还是原来选的那个目录')
})

test('环境页目录有增删时，启动项下拉跟着重铺', async () => {
  const { context: c } = editor()
  Object.assign(c, { pluginHomesBusy: false, packBusy: false, pluginUpdating: '', pluginRemoving: '', pluginAdding: false, pluginTogglePending: new Map(),
    pluginHome: '', pluginHomesErrorEl: { hidden: true }, paintPluginHomes() {}, pluginTargetHome: () => 'C:/global',
    paintLaunchHomeCustom() {}, resetPluginView() {}, renderPackGrid() {}, renderPackView() {}, loadPlugins() {} })
  vm.runInContext(section('    function applyHomes(', '    /** 左栏的「+ 添加目录」') + section('    async function changePluginHomeList(', '    pluginHomesAddEl.onclick'), c)
  c.paintLaunchHomes('D:/isolated')
  c.pickDirectoryPath = async () => ({ canceled: false, path: 'E:/新目录' })
  c.post = async () => ({ dshHomes: ['D:/isolated', 'E:/新目录'] })
  await c.changePluginHomeList('add')
  assert.match(c.launchDshHomeEl.innerHTML, /E:\/新目录/, '新登记的目录立刻能选')
  assert.equal(c.launchDshHomeEl.value, 'D:/isolated', '重铺选项不能改掉当前选择')
})

test('换目录走下拉的 change，拉回新目录的 Profile', async () => {
  const { context: c } = editor()
  c.paintLaunchHomes('')
  assert.equal(c.launchDshHomeEl.value, '', '空值仍表示沿用全局目录')
  assert.equal(typeof c.launchDshHomeEl.onchange, 'function', '下拉接上了目录切换')
  c.launchDshHomeEl.value = 'D:/isolated'
  assert.equal(await c.refreshLaunchHomeProfiles(true), true)
  assert.deepEqual(Array.from(c.state.profilesByHome['D:/isolated']), ['web'])
  assert.equal(c.launchDshHomeEl.value, 'D:/isolated', '服务端规范化后的路径要写回下拉')
})

// 中文界面把 dsh profile 叫「配置」：修复提示的两种说法（刚修过 / 只剩一份备份）和重启按钮都这么说
test('修复提示说「配置」：刚修过、只剩备份两种情形都不再写 Profile', () => {
  const { context: c } = editor()
  c.launchDshHomeEl.value = 'D:/isolated'
  Object.assign(c, { packBusy: false, installedList: () => ['1.0.0'], escapeHtml: (text) => String(text), launchPluginScope: 'work' })
  vm.runInContext(section('    function renderRecovery()', '    async function restoreRecovery('), c)
  c.editorRecovery = { home: 'D:/isolated', data: { profile: 'web', last: { backup: 'D:/isolated/profiles/web/cordis.patch.yml.bak-1', dropped: ['third-party'] } } }
  c.renderRecovery()
  assert.equal(c.recoveryHintEl.hidden, false)
  assert.match(c.recoveryHintEl.innerHTML, /^已修复配置 web：补丁层已备份，停用第三方插件 1 个，重启后生效。/)
  assert.match(c.recoveryHintEl.innerHTML, />启动 \/ 重启这个配置<\/button>/, '重启按钮也说配置')
  c.editorRecovery = { home: 'D:/isolated', data: { profile: 'web', last: null, backups: [{ path: 'D:/isolated/profiles/web/cordis.patch.yml.bak-2' }] } }
  c.renderRecovery()
  assert.equal(c.recoveryHintEl.hidden, false)
  assert.match(c.recoveryHintEl.innerHTML, /^配置 web 有一份配置备份，可还原。/, '只剩备份时的提示把 dsh profile 叫配置')
  assert.match(readEnSource(), /"配置 \{profile\} 有一份配置备份，可还原。": "Profile \{profile\} [^"]+"/, '英文仍叫 Profile')
  assert.doesNotMatch(c.recoveryHintEl.innerHTML, /Profile/, '修复提示里不再写 Profile')
})

test('独立目录的恢复提示不受全局状态推送覆盖，空作用域能明确回到全局目录', () => {
  const { context: c } = editor()
  c.launchDshHomeEl.value = 'D:/isolated'
  c.editorRecovery = { home: 'D:/isolated', data: { profile: 'web', last: { dropped: ['independent-plugin'] } } }
  c.state.recovery = { profile: 'web', last: { dropped: ['global-a', 'global-b'] } }
  Object.assign(c, { packBusy: false, installedList: () => [],
    escapeHtml: (text) => String(text), launchPluginScope: 'work' })
  vm.runInContext(section('    function renderRecovery()', '    async function restoreRecovery('), c)
  c.renderRecovery()
  assert.match(c.recoveryHintEl.innerHTML, /停用第三方插件 1 个/)
  c.launchDshHomeEl.value = ''
  c.renderRecovery()
  assert.equal(c.recoveryHintEl.hidden, true, '切换目录后不沿用另一份目录的恢复档')
  const css = readFileSync(new URL('../src/public/launcher.css', import.meta.url), 'utf8')
  assert.match(css, /#recoveryHint \{ display: none; \}/, '启动项弹窗底部不再展示配置备份还原提醒')
  vm.runInContext(section('    const scopedLaunchId =', '    const post ='), c)
  assert.equal(vm.runInContext("scopedLaunchId('/api/recover', '')", c), '')
  assert.equal(vm.runInContext("scopedLaunchId('/api/recover')", c), 'work')
})

test('直接回车保存也先检查新目录；坏路径不落盘，不改全局目录', async () => {
  for (const invalid of [false, true]) {
    const { context: c, calls } = editor(async () => {
      if (invalid) throw new Error('请使用绝对路径')
      return { home: 'D:/isolated', profiles: ['web'], webProfiles: ['web'] }
    })
    Object.assign(c, {
      launchFormEl: {}, launchSaveEl: { disabled: false }, launchNameEl: { value: '独立工作' },
      launchIcon: 'terminal', versionValue: 'auto', launchPortEl: { value: '' }, launchAutoLaunchEl: { checked: true },
      launchProxyModeEl: { value: 'inherit' }, launchProxyUrlEl: { value: '', hidden: true },
      launchDesktopEnhanceEl: { checked: false, disabled: false }, launchDesktopEnhanceHintEl: { textContent: '' },
      draftLaunchChannel: () => 'rc', closeLaunchEditor() {}, render() {},
    })
    c.launchDshHomeEl.value = invalid ? './bad' : 'D:/isolated'
    c.post = async (path, body) => { calls.push([path, body]); return { entry: { ...body, id: 'work' } } }
    vm.runInContext(save, c)
    await c.launchFormEl.onsubmit({ preventDefault() {} })
    const writes = calls.filter(Array.isArray)
    assert.equal(writes.length, invalid ? 0 : 1)
    if (!invalid) {
      assert.equal(writes[0][0], '/api/launch-presets')
      assert.equal(writes[0][1].dshHome, 'D:/isolated')
      assert.equal(writes[0][1].profile, 'web')
      assert.equal(writes[0][1].autoLaunch, true)
      assert.equal(writes[0][1].updateChannel, 'rc', '弹窗里三档开关选的更新提醒类别跟着保存')
    }
    assert.equal(c.state.dshHome, 'C:/global')
    assert.equal(c.launchSaveEl.disabled, false)
  }
})

test('环境修复和重启带启动项作用域，仅重启对应目录的实例', async () => {
  const { context: c, calls } = editor()
  Object.assign(c, { packBusy: false, recoveryHintEl: {}, appConfirm: async () => true,
    renderPackView() {}, loadPlugins() {}, selected: () => 'auto', installedList: () => ['1.0.0'],
    resolveLaunchVersion: () => '1.0.0' })
  c.launchDshHomeEl.value = 'D:/isolated'
  c.state.instances = [
    { version: '1.0.0', profile: 'web', home: 'D:/isolated' },
    { version: '2.0.0', profile: 'web', home: 'C:/global' },
  ]
  c.post = async (...args) => { calls.push(args); return { recovery: {} } }
  // 请求结果验证以服务端多目录用例为准；这里只执行页面动作，确认它把正确作用域传过去。
  c.loadRecovery = async () => {}
  vm.runInContext(section('    async function repairEnvironment(profile)', '    async function togglePlugin('), c)
  await c.repairEnvironment('web')
  assert.equal(calls[0][0], '/api/recover')
  assert.equal(calls[0][2].launchId, 'work')
  calls.length = 0
  await c.restartEnvironment('web')
  assert.deepEqual(calls.map(([url, body, options]) => [url, body.version, options.launchId]), [
    ['/api/stop', '1.0.0', 'work'], ['/api/start', '1.0.0', 'work'],
  ])
})

test('配置下拉末项是「编辑配置…」，选中它不当作 profile', () => {
  const { context: c } = editor()
  const editOption = '__edit_profile__'
  c.paintLaunchProfiles()
  assert.match(c.launchProfileEl.innerHTML, /<option value="web" selected>web<\/option>/)
  assert.match(c.launchProfileEl.innerHTML, new RegExp(`<option value="${editOption}">编辑配置…</option>$`))
  let jumped = 0
  c.openProfileInEnvironment = () => { jumped += 1 }
  c.launchProfileEl.value = editOption
  c.launchProfileEl.onchange()
  assert.equal(c.launchProfile, 'web', '占位项不能混进当前 profile')
  assert.equal(c.launchProfileEl.value, 'web', '选中跳转项后选择要还原')
  assert.equal(jumped, 1, '选中后跳到配置页')
})

test('编辑配置…：收起弹窗，配置页切到启动项选的那份目录并打开那张卡', async () => {
  const { context: c, calls } = editor()
  let pane = ''
  let opened = ''
  Object.assign(c, {
    launchDshHomeEl: { value: 'D:/isolated' }, launchProfile: 'work', launchDialogEl: { hidden: false },
    closeLaunchEditor: async () => { c.launchDialogEl.hidden = true },
    showPane: async (name) => { pane = name },
    sameHomePath: (left, right) => String(left).toLowerCase() === String(right).toLowerCase(),
    pluginTargetHome: () => 'C:/global',
    pluginHome: '',
    resetPluginView: () => { c.pluginsLoaded = false },
    renderPackGrid() {}, renderPackView() {},
    loadPlugins: async () => { c.pluginsLoaded = true; c.packState = { packs: [{ profile: 'work' }] } },
    openPack: (profile) => { opened = profile },
  })
  await c.openProfileInEnvironment()
  assert.equal(pane, 'plugins')
  assert.equal(c.pluginHome, 'D:/isolated', '配置页要跟着切到同一份用户目录')
  assert.equal(opened, 'work')
})

test('编辑配置…：还没初始化过的配置只提示怎么让它出现', async () => {
  const { context: c, calls } = editor()
  let opened = ''
  Object.assign(c, {
    launchDshHomeEl: { value: '' }, launchProfile: 'qa', launchDialogEl: { hidden: false },
    closeLaunchEditor: async () => {},
    showPane: async () => {},
    sameHomePath: (left, right) => left === right,
    pluginTargetHome: () => 'C:/global',
    pluginsLoaded: false,
    resetPluginView() {}, renderPackGrid() {}, renderPackView() {},
    loadPlugins: async () => { c.pluginsLoaded = true; c.packState = { packs: [] } },
    openPack: (profile) => { opened = profile },
  })
  await c.openProfileInEnvironment()
  assert.equal(opened, '', '没卡片时不能凭空打开详情')
  assert.match(calls.at(-1), /^配置「qa」还没初始化：先用它启动一次/)
  assert.match(readEnSource(), /"编辑配置…": "Edit profile…"/, '英文文案跟着补，英文仍叫 profile')
})

test('目录候选列表不把 SSH / WSL 合成键当成 Windows 目录', () => {
  const context = vm.createContext({
    state: {
      dshHome: 'C:/global',
      dshHomes: ['D:/extra'],
      launchPresets: [{ id: 'remote', name: '远端', dshHome: 'ssh://abc/~%2F.dsh' }],
      instances: [{ home: 'ssh://abc/~%2F.dsh' }, { home: 'wsl://Debian/~%2F.dsh' }],
    },
    parseWslHomeKey: (home) => home.startsWith('wsl://') ? { distro: 'Debian', home: '~/.dsh' } : null,
    parseSshHomeKey: (home) => home.startsWith('ssh://') ? { connectionId: 'abc', home: '~/.dsh' } : null,
    pluginHomeName: (home, fallback) => fallback,
  })
  vm.runInContext(homeList, context)
  const homes = [...context.homeOptions('ssh://abc/~%2F.dsh').keys()]
  assert.deepEqual(homes, ['D:/extra'], '远端的合成目录键只能以连接行的形式出现，不能混进本机目录')
})
