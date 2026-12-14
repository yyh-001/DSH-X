/**
 * 「添加启动项」三合一：隔离方式三档收进自定义表单。
 * 数据目录的「自动新建」和实例下拉的「自动新建 / 继承已有实例（复制）」都通过同一个保存接口落定。
 * 页面是无构建的原生 JS，这里做源码结构断言 + 把关键函数放进 vm 里跑。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

const read = (name) => readFileSync(new URL(`../src/public/${name}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const page = [read('index.html'), read('version-manager.js'), read('guided-launch.js'), read('profile-picker.js')].join('\n')
const css = read('launcher.css')

function findMark(mark, after = 0) {
  const direct = page.indexOf(mark, after)
  if (direct >= 0) return direct
  const dedented = mark.split('\n').map((line) => (line.startsWith('  ') ? line.slice(2) : line)).join('\n')
  return dedented !== mark ? page.indexOf(dedented, after) : -1
}

function section(from, to) {
  const start = findMark(from)
  assert.ok(start >= 0, `页面里找不到「${from}」`)
  const end = findMark(to, start + from.length)
  assert.ok(end > start, `「${from}」后面找不到「${to}」`)
  return page.slice(start, end)
}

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

const pathHelpers = section('    const normalizeHomePath =', '    let launchSourceMode =')

test('添加启动项直接露自定义表单：隔离方式三档收进同一个流程，不再按档切换', () => {
  const set = section('  function setLaunchIsolation(_mode, creating = true) {', '  /** 说明行')
  assert.match(set, /launchIsolation = 'custom'/)
  assert.match(set, /launchIsolationFieldEl\.hidden = true/)
  assert.match(set, /launchIsolationHeadEl\.hidden = true/)
  assert.match(set, /launchCustomFieldsEl\.hidden = false/)
  assert.match(set, /launchNameEl\.required = true/)
  assert.match(set, /launchAutoLaunchEl\.parentElement\.hidden = false/, '自动启动归在高级 tab，新建和编辑都保留')

  const open = section('    function openLaunchEditor(entry) {', '    async function closeLaunchEditor()')
  assert.match(open, /resetLaunchCustomDraft\(\)/, '每次打开都清掉上一次的自动新建 / 继承状态')
  assert.match(open, /setLaunchIsolation\('custom', !entry\)/, '新建和编辑都直接走自定义表单')
  assert.match(open, /if \(!entry && typeof setLaunchProfileMode === 'function'\) setLaunchProfileMode\('new'\)/, '新建默认选自动新建实例，只点保存就能建')
  assert.doesNotMatch(page, /setLaunchIsolation\(entry \? 'custom' : launchIsolationSaved/, '不再记住上次的隔离档位')
  assert.doesNotMatch(page, /queueSetting\('launchIsolation'/, '界面上没有档位可切，也就没有要记住的档位')

  const backend = section('    function setLaunchBackend(backend, entry = null, options = {}) {', '    // 老页面的测试桩只造了本机表单的节点')
  assert.match(backend, /launchIsolationFieldEl\.hidden = true/)
  assert.match(backend, /launchIsolationHeadEl\.hidden = true/)
  assert.match(backend, /launchCustomFieldsEl\.hidden = false/)
})

test('自定义表单里，数据目录能自动新建、实例能自动新建或继承（复制）已有实例', () => {
  const fields = section('<div class="launch-custom-fields" id="launchCustomFields">', '<!-- /launch-custom-fields -->')
  assert.match(fields, /id="launchAutoProfileField" hidden/)
  assert.match(fields, /<label for="launchProfileCustom"[^>]*>实例名称<\/label>/)
  assert.match(fields, /id="launchProfileCustom" type="text" maxlength="32"/)
  assert.match(css, /#launchAutoProfileField\[hidden\] \{ display: none; \}/, 'grid 的 home-field 会盖掉 hidden，要补一条')
  assert.match(css, /#launchDialog \.home-field \{ display: grid; gap: 6px; min-width: 0; \}/, '字段沿用自定义表单的统一样式')

  const guide = functionSource('paintGuideTarget')
  assert.match(guide, /data-guide-new-home="1"/, '数据下拉第一项是自动新建独立目录')
  assert.match(guide, /suggestIsolatedHome\(\)/, '自动新建亮出会建的路径')
  assert.match(guide, /launchHomeAutoNew/, '当前是不是自动新建，决定选中态与标签')

  const list = functionSource('paintLaunchCopyList')
  assert.match(list, /data-env-new="1"/, '实例下拉有自动新建配置')
  assert.match(list, /data-env-inherit="1"/, '实例下拉有继承已有实例（复制）')
  assert.match(list, /const newSelected = canAuto && mode === 'new'/, '下拉里给当前选中的「自动新建」打勾')
  assert.match(list, /aria-selected="\$\{newSelected\}"/)
  assert.match(list, /继承已有实例/)
  assert.match(list, /复制插件与配置，会话不跟过来/)
  assert.match(list, /const inheritSourceMode = Boolean\(forCustomEnv && typeof launchInheritPickMode !== 'undefined' && launchInheritPickMode\)/, '点继承后同一张实例下拉切成来源选择')
  assert.match(list, /data-env-inherit-back="1"/, '来源选择里可返回实例选项')
  assert.match(list, /选择要继承的实例/)
  assert.match(list, /还没有可继承的实例/)
  assert.match(list, /!item\.remote/, '继承来源只列本机实例')
  assert.match(list, /canAuto = forCustomEnv && !activeRemote && !\(typeof editingLaunchId !== 'undefined' && editingLaunchId\)/, '编辑启动项或远端时不提供自动新建')

  const click = section("launchCopyListEl?.addEventListener('click'", '    function selectGuideLocalHome(')
  assert.match(click, /\[data-env-new\]/)
  assert.match(click, /setLaunchProfileMode\('new'\)/)
  assert.match(click, /\[data-env-inherit\]/)
  assert.doesNotMatch(click, /openProfilePicker\('copy'\)/, '继承来源也在这张实例下拉里选，不再弹三栏选择窗')
  assert.match(click, /launchInheritPickMode = true/, '点继承留在当前下拉，切到来源列表')
  assert.match(click, /\[data-env-inherit-back\]/)
  assert.match(click, /event\.stopPropagation\(\)/, '下拉重绘后别让全局点击把面板收掉')
  assert.match(click, /const sourcePick = forCustomEnv && launchInheritPickMode/, '选来源时不要当成选现成实例')
  assert.match(click, /applyInheritedLaunchSource\(\)/)

  const triggerPaint = functionSource('paintLaunchEnvironmentPick')
  assert.ok(triggerPaint.includes("`${t('自动新建')} · ${profile}`"), '自动新建时实例触发器明示「自动新建」，不再伪装成现成实例')
  assert.ok(triggerPaint.includes("`${t('继承已有实例')} · ${profile}`"), '继承时实例触发器明示继承模式')

  const dirClick = section("launchGuideDirListEl?.addEventListener('click'", '    document.addEventListener(\'click\'')
  assert.match(dirClick, /\[data-guide-new-home\]/)
  assert.match(dirClick, /selectCustomAutoLaunchHome\(\)/)
})

test('新建不预选现成环境，留给默认的自动新建实例', () => {
  const envSource = read('environments-page.js')
  assert.match(envSource, /const pickedEnv = exact \|\| \(entry \? byProfile : null\)/, '没有 entry 时不挑第一个现成环境')
})

test('编辑启动项的常规 / 高级用 tab 切换：不再折叠，端口留在名称右侧', () => {
  const dialog = section('id="envLaunchConfigDialog"', 'id="notice"')
  assert.match(dialog, /id="envLaunchTabs"[^>]*role="tablist"[^>]*aria-label="启动项设置"/)
  assert.match(dialog, /id="envLaunchBasicTab"[^>]*data-env-launch-tab="basic"[^>]*aria-selected="true"[^>]*aria-controls="envLaunchBasicPanel"/)
  assert.match(dialog, /id="envLaunchAdvancedTab"[^>]*data-env-launch-tab="advanced"[^>]*aria-selected="false"[^>]*aria-controls="envLaunchAdvancedPanel"/)
  const basic = section('id="envLaunchBasicPanel"', 'id="envLaunchAdvancedPanel"')
  assert.match(basic, /class="env-launch-grid-top"[\s\S]*?id="envLaunchName"[\s\S]*?id="envLaunchPort"[\s\S]*?class="env-launch-grid-mid"/, '端口回到名称右侧原位')
  assert.match(basic, /id="envLaunchHomePick"[\s\S]*?id="envLaunchEnvironmentPick"/)
  const advanced = section('id="envLaunchAdvancedPanel"', 'class="env-launch-save-row"')
  assert.match(dialog, /class="env-launch-panel is-inactive" id="envLaunchAdvancedPanel"[^>]*aria-hidden="true"/, '高级 tab 默认隐藏但保留占位')
  assert.match(advanced, /id="envLaunchProxyField"[\s\S]*?id="envLaunchAutoLaunch"[\s\S]*?id="envLaunchDshHomeEnv"/)
  assert.doesNotMatch(advanced, /id="envLaunchRecover"/, '修复配置不再放在高级 tab 里')
  const footer = section('class="env-launch-save-row"', 'id="envLaunchSaveStatus"')
  assert.match(footer, /class="env-launch-save-left"[\s\S]*?id="envLaunchRecover"[\s\S]*?id="envLaunchDelete"/, '修复配置移到左下角，和删除启动项同组')
  assert.match(footer, /id="envLaunchSave"/)
  assert.doesNotMatch(dialog, /<details[^>]*envLaunchAdvanced/, '高级设置不再是折叠')
  assert.match(css, /\.env-launch-panels \{ display: grid; min-width: 0; \}/, '两块面板叠在同一格，以较高的一块撑住弹窗')
  assert.match(css, /\.env-launch-panels > \.env-launch-panel \{ grid-area: 1 \/ 1;/, '切换 tab 不改变窗口高度')
  assert.match(css, /\.env-launch-panel\.is-inactive \{ visibility: hidden; pointer-events: none; \}/, '非当前 tab 隐藏但仍占位')
  const js = read('env-launch-config.js')
  assert.match(js, /function paintEnvLaunchTab\(\)/)
  assert.match(js, /envLaunchTab = ['"]basic['"]/, '每次打开先停在常规 tab')
  assert.match(js, /envLaunchTab = tab\.dataset\.envLaunchTab === 'advanced' \? 'advanced' : 'basic'/)
  assert.ok(read('i18n-en.js').includes('"启动项设置": "Launch settings"'), 'tablist 读屏名有英文翻译')
})

test('添加启动项也和编辑启动项同款：常规 / 高级 tab，常规字段在前、高级字段收在第二个 tab', () => {
  const dialog = section('id="launchDialog"', '</form>')
  assert.match(dialog, /id="launchFieldTabs"[^>]*role="tablist"[\s\S]*?data-launch-tab="basic"[\s\S]*?data-launch-tab="advanced"/)
  assert.match(dialog, /id="launchFieldBasicTab"[^>]*aria-selected="true"[^>]*aria-controls="launchBasicFields"/)
  assert.match(dialog, /id="launchFieldAdvancedTab"[^>]*aria-selected="false"[^>]*aria-controls="launchAdvancedFields"/)
  const basic = section('id="launchBasicFields"', 'id="launchAdvancedFields"')
  assert.match(basic, /class="launch-custom-grid-top"[\s\S]*?id="launchName"[\s\S]*?id="launchPort"[\s\S]*?id="launchEnvPick"[\s\S]*?id="launchEnvironmentPick"[\s\S]*?id="launchAutoProfileField"/, '常规 tab 与编辑启动项同序：名称 / 端口 → 数据 → 实例，再接新建配置名')
  assert.doesNotMatch(basic, /id="launchProxyField"|id="launchAutoLaunch"|id="launchRecover"/, '代理 / 自动启动 / 修复配置不在常规 tab')
  const advanced = section('id="launchAdvancedFields"', '<!-- /launch-custom-fields -->')
  assert.match(dialog, /class="env-launch-panel launch-field-panel is-inactive" id="launchAdvancedFields"[^>]*aria-hidden="true"/, '高级 tab 默认隐藏但保留占位')
  assert.match(advanced, /id="launchProxyField"[\s\S]*?id="launchAutoLaunch"/, '代理与启动器自启放在高级 tab')
  const footer = section('class="env-launch-save-row launch-dialog-save-row"', '</form>')
  assert.match(footer, /class="env-launch-save-left"[\s\S]*?id="launchRecover"[\s\S]*?id="launchDelete"/, '修复配置和删除启动项一起放底部左下角')
  assert.match(footer, /id="launchSave"[^>]*data-i18n="保存"/, '保存按钮和编辑启动项一致，用「保存」文字')
  const script = read('version-manager.js')
  assert.match(script, /function paintLaunchFieldTab\(\)/)
  assert.match(script, /launchFieldTab = 'basic'\n\s+paintLaunchFieldTab\(\)/, '每次打开弹窗回到常规 tab')
  assert.match(script, /launchFieldTab = tab\.dataset\.launchTab === 'advanced' \? 'advanced' : 'basic'/)
  assert.match(css, /\.launch-dialog-tabs \{ margin-bottom: 14px; \}/)
  assert.match(css, /#launchDialog \.launch-dialog-save-row \{ flex: 0 0 auto; margin-top: 14px; padding-top: 12px;/)
})

test('英文界面补齐新下拉项的文案', () => {
  const dict = read('i18n-en.js')
  for (const key of [
    '留空自动取名', '继承已有实例', '新建一份空配置', '复制插件与配置，会话不跟过来',
    '先填一个配置名称', '这个目录里已经有「{name}」，换个名字再新建。',
    '选择要继承的实例', '还没有可继承的实例', '先填一个实例名称',
  ]) {
    assert.ok(dict.includes(`${JSON.stringify(key)}: `), `缺少英文翻译：${key}`)
  }
})

test('继承已有实例的选择窗：还没初始化的配置不能复制，指回「先启动一次」', () => {
  const usable = functionSource('pickerProfileUsable')
  assert.match(usable, /if \(!row\?\.web\) return false/, '不能起网页的配置不可选')
  assert.match(usable, /if \(pickerMode !== 'copy'\) return true/, '普通选择仍可选未初始化的模板')
  assert.match(usable, /Boolean\(row\.wsl \|\| row\.pack\)/, '复制来源必须有已初始化的清单')
  const paint = functionSource('paintPickerProfiles')
  assert.match(paint, /还没初始化，不能复制/)
  assert.match(paint, /profilePickConfirmEl\.disabled = !pickerRows\.some\(\(row\) => pickerProfileUsable\(row\)/)
})

function autoHarness({
  homeAuto = false, mode = 'new', home = '', profiles = ['web'], webProfiles = profiles,
  dshHomes = [], dataDir = 'C:\\data', dshHome = 'C:\\global', copy = null, typed = '',
} = {}) {
  const calls = { gets: [], posts: [] }
  const context = vm.createContext({
    t: (text, vars) => (vars ? Object.entries(vars).reduce((out, [key, value]) => out.split(`{${key}}`).join(value), text) : text),
    guideTargetIsRemote: () => false,
    state: { dataDir, dshHome, dshHomes, profiles, webProfiles, profilesByHome: {}, webProfilesByHome: {} },
    launchEntries: () => [],
    launchHomeAutoNew: homeAuto,
    launchProfileMode: mode,
    launchDshHomeEl: { value: home },
    launchProfileCustomEl: { value: typed, placeholder: '' },
    launchProfileEl: { value: '', innerHTML: '' },
    launchNameEl: { value: '', required: true },
    launchNameAuto: '',
    launchAutoProfileFieldEl: { hidden: true },
    launchAutoProfileHintEl: { hidden: true, textContent: '' },
    launchCopySource: copy,
    launchSourceMode: copy ? 'copy' : 'name',
    PLUGIN_HOME_MANAGE: '__manage__',
    RESERVED_PROFILE_NAMES: new Set(['node_modules', 'desktop', 'web', 'headless', 'acp', 'sdk', 'sdk-minimal']),
    paintLaunchHomes: () => {},
    launchHomePicked: '',
    getJson: async (url) => {
      calls.gets.push(url)
      const requested = decodeURIComponent(url.slice(url.indexOf('home=') + 5))
      return { home: requested || dshHome, profiles, webProfiles }
    },
    post: async (url, body) => {
      calls.posts.push([url, body])
      return { ok: true, dshHomes: [...dshHomes, body.home] }
    },
  })
  vm.runInContext(
    `${pathHelpers}\n${functionSource('suggestIsolatedHome')}\n${functionSource('suggestIsolatedProfile')}\n` +
    `${functionSource('suggestCopyProfile')}\n${functionSource('selectedCopy')}\n${functionSource('prepareCustomLaunchTarget')}`,
    context,
  )
  return { context, calls }
}

test('数据目录选「自动新建」：新目录落在数据目录 homes 下，自动登记并建模板配置', async () => {
  const h = autoHarness({ homeAuto: true, mode: 'new', profiles: [], webProfiles: [] })
  const target = await h.context.prepareCustomLaunchTarget()
  assert.equal(target.dshHome, 'C:\\data\\homes\\dsh')
  assert.equal(target.profile, 'web', '空目录默认新建能起网页的模板配置')
  assert.equal(target.name, 'web')
  assert.equal(target.copyFrom, undefined)
  assert.deepEqual(h.calls.posts.map(([url]) => url), ['/api/dsh-homes/add'], '新目录顺手登记到管理目录')
  assert.equal(h.calls.posts[0][1].home, 'C:\\data\\homes\\dsh')
  assert.equal(h.calls.gets.length, 1, '先探一次目录里有哪些配置')
  assert.deepEqual(h.context.state.profilesByHome['C:\\data\\homes\\dsh'], [])
})

test('数据目录继承全局时只新建配置：不登记新目录，名字按已有配置顺延', async () => {
  const h = autoHarness({ mode: 'new', profiles: ['web', 'work', 'home'], webProfiles: ['web', 'work', 'home'] })
  const target = await h.context.prepareCustomLaunchTarget()
  assert.equal(target.dshHome, '', '沿用全局目录时不把默认目录写死到启动项里')
  assert.equal(target.profile, 'work2', '建议名跳过已占用的 work / home，也不撞 web')
  assert.equal(target.name, 'work2')
  assert.deepEqual(h.calls.posts, [], '不新建目录，只由保存接口的 ensureProfile 建配置')

  // 已经填了名字：按填的来；已经存在则拒绝自动新建，避免悄悄复用旧配置。
  const named = autoHarness({ mode: 'new', profiles: ['web'] })
  named.context.launchProfileCustomEl.value = 'dev'
  assert.equal((await named.context.prepareCustomLaunchTarget()).profile, 'dev')
  const taken = autoHarness({ mode: 'new', profiles: ['web', 'work'], typed: 'work' })
  await assert.rejects(taken.context.prepareCustomLaunchTarget(), /已经有「work」，换个名字再新建/)
})

test('「继承已有实例」相当于复制：带 copyFrom 交给保存接口，目标名默认来源-copy', async () => {
  const h = autoHarness({
    mode: 'copy', profiles: ['web', 'ios-dev'], copy: { home: 'C:\\global', profile: 'ios-dev' },
  })
  const target = await h.context.prepareCustomLaunchTarget()
  assert.equal(target.profile, 'ios-dev-copy', '不沿用来源名，避免和目标目录已有配置重名')
  assert.equal(target.dshHome, '')
  assert.equal(target.copyFrom?.profile, 'ios-dev')
  assert.equal(target.copyFrom?.home, 'C:\\global')
  assert.deepEqual(h.calls.posts, [], '复制由 /api/launch-presets 的 copyFrom 一次完成')

  const renamed = autoHarness({
    mode: 'copy', profiles: ['web', 'ios-dev'], typed: 'ios-2', copy: { home: 'C:\\global', profile: 'ios-dev' },
  })
  assert.equal((await renamed.context.prepareCustomLaunchTarget()).profile, 'ios-2')

  const same = autoHarness({
    mode: 'copy', profiles: ['web', 'ios-dev'], typed: 'ios-dev', copy: { home: 'C:\\global', profile: 'ios-dev' },
  })
  await assert.rejects(same.context.prepareCustomLaunchTarget(), /不能和来源「ios-dev」一样/)
})

test('独立新目录也能继承已有实例：目录登记 + copyFrom 一起带进保存接口', async () => {
  const h = autoHarness({
    homeAuto: true, mode: 'copy', profiles: [], webProfiles: [],
    copy: { home: 'C:\\global', profile: 'ios-dev' },
  })
  const target = await h.context.prepareCustomLaunchTarget()
  assert.equal(target.dshHome, 'C:\\data\\homes\\dsh')
  assert.equal(target.profile, 'ios-dev-copy')
  assert.equal(target.copyFrom?.profile, 'ios-dev')
  assert.ok(h.calls.posts.some(([url]) => url === '/api/dsh-homes/add'), '独立目录照常登记')
})

test('只用现成配置 / 编辑启动项时不走自动目标，保存仍沿用下拉值', async () => {
  const h = autoHarness({ mode: 'existing', profiles: ['web'] })
  assert.equal(await h.context.prepareCustomLaunchTarget(), null)
  assert.deepEqual(h.calls.gets, [])
  assert.deepEqual(h.calls.posts, [])
})

test('保存接线：自动目标带 ensureProfile / copyFrom，其余仍是自定义表单原来的值', () => {
  const submit = section('    launchFormEl.onsubmit = async', '    launchDeleteEl.onclick = async')
  assert.match(submit, /prepareCustomLaunchTarget\(\)/)
  assert.match(submit, /if \(!autoTarget && !await refreshLaunchHomeProfiles\(true\)\) return/)
  assert.match(submit, /name: launchNameEl\.value\.trim\(\) \|\| autoTarget\?\.name/)
  assert.match(submit, /\.\.\.\(!autoTarget && launchFormEl\.elements\?\.launchEnvironment \? \{ environment:/)
  assert.match(submit, /profile: autoTarget \? autoTarget\.profile : launchProfile/)
  assert.match(submit, /dshHome: autoTarget \? autoTarget\.dshHome : launchDshHomeEl\.value\.trim\(\)/)
  assert.match(submit, /\.\.\.\(autoTarget\?\.copyFrom \? \{ copyFrom: autoTarget\.copyFrom \} : \{\}\)/)
  assert.match(submit, /\.\.\.\(autoTarget \? \{ ensureProfile: true \} : \{\}\)/)
  assert.match(submit, /proxyMode: launchProxyModeEl\.value/, '自定义表单的代理等字段新建时也提交')
})

test('实例下拉切到「自动新建」：收起现成实例、露配置名输入并代填启动项名', () => {
  const envSelect = { value: 'env-web', dataset: { saved: 'env-web' } }
  const envHint = { hidden: false }
  const field = { hidden: true }
  const input = { value: '', placeholder: '' }
  const hint = { hidden: true, textContent: '' }
  const name = { value: '', required: true }
  const context = vm.createContext({
    t: (text) => text,
    guideTargetIsRemote: () => false,
    state: { dshHome: 'C:\\global', profiles: ['web'], profilesByHome: {} },
    launchDshHomeEl: { value: '' },
    launchHomeAutoNew: false,
    launchProfileMode: 'existing',
    launchSourceMode: 'name',
    launchCopySource: null,
    launchCopyNameAuto: { profile: '', home: '', custom: '' },
    launchProfile: 'web',
    launchProfileEl: { value: 'web' },
    launchProfileCustomEl: input,
    launchNameEl: name,
    launchNameAuto: '',
    launchAutoProfileFieldEl: field,
    launchAutoProfileHintEl: hint,
    document: { getElementById: (id) => (id === 'launchEnvironment' ? envSelect : id === 'launchEnvironmentHint' ? envHint : null) },
    syncUiSelect: () => {},
    paintLaunchVersionGroup: () => {},
    paintLaunchProfiles: () => {},
    paintLaunchEnvironmentPick: () => {},
    paintLaunchCopy: () => {},
    fillCopyProfileName: () => {},
  })
  vm.runInContext(
    `${pathHelpers}\n${functionSource('suggestIsolatedProfile')}\n${functionSource('suggestCopyProfile')}\n` +
    `${functionSource('selectedCopy')}\n${functionSource('launchTargetProfiles')}\n${functionSource('suggestCustomProfile')}\n` +
    `${functionSource('syncCustomLaunchProfileName')}\n${functionSource('setLaunchProfileMode')}`,
    context,
  )
  context.setLaunchProfileMode('new')
  assert.equal(context.launchProfileMode, 'new')
  assert.equal(field.hidden, false, '配置名输入露出来')
  assert.equal(envSelect.value, '', '不再挂着原来选中的实例')
  assert.equal(envHint.hidden, true)
  assert.equal(context.launchProfile, 'work', '目标配置名按当前目录建议')
  assert.equal(name.value, 'work', '启动项名字跟着配置名自动代填')
  assert.equal(input.value, 'work', '配置名也直接填进输入框，不用手填')
  assert.equal(context.launchCopyNameAuto.custom, 'work', '记住这是系统代填的名字，切到继承时可让「来源-copy」接替')
  assert.equal(input.placeholder, 'work')
  assert.equal(hint.hidden, true, '自动新建没有复制说明')

  input.value = 'lab'
  context.syncCustomLaunchProfileName()
  assert.equal(context.launchProfile, 'lab')
  assert.equal(name.value, 'lab')

  // 用户手改过启动项名后，切下拉不再覆盖它
  name.value = '我的实验室'
  context.setLaunchProfileMode('existing')
  context.setLaunchProfileMode('new')
  assert.equal(name.value, '我的实验室')
})
