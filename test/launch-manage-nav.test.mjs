import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { readEnDict } from './helpers/frontend-source.mjs'

// owner 纠偏（item 31/34/35）：设置侧栏还原成 item27 之前的单组列表，常规里保留「主页视图」；
// 主页右侧「+」恢复为添加启动项，应用市场入口放到设置常规；图标上的「…」移除、只保留右键菜单。
const html = readFileSync(new URL('../src/public/index.html', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const css = readFileSync(new URL('../src/public/launcher.css', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const versionManager = readFileSync(new URL('../src/public/version-manager.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const dict = readEnDict()

test('设置侧栏还原为单组旧列表：常规 → 实例 → 版本 → 数据 → 远程，外观/日志/高级/关于保留', () => {
  const navStart = html.indexOf('<aside class="settings-nav')
  const navEnd = html.indexOf('</aside>', navStart)
  const nav = html.slice(navStart, navEnd)
  assert.match(nav, /<div class="nav-label" data-i18n="设置">设置<\/div>/)
  assert.doesNotMatch(nav, /运行管理|data-pane="launches"|启动项管理/)
  assert.equal(nav.split('<div class="nav-group">').length - 1, 1, '侧栏只有一个导航分组')
  const items = [...nav.matchAll(/class="nav-item[^"]*"[^>]*data-pane="([^"]+)"(?:[^>]*data-category="([^"]+)")?/g)]
    .map(([, pane, category]) => `${pane}:${category || ''}`)
  assert.deepEqual(items, [
    'control:',
    'settings:general',
    'environments:',
    'versions:',
    'sessions:',
    'remote:',
    'plugins:',
    'settings:appearance',
    'mcp:',
    'skills:',
    'log:',
    'settings:advanced',
    'settings:about',
  ], '旧设置列表及顺序完整还原（含隐藏项）')
})

test('移除 item27 启动项管理页与旧设置市场入口；常规保留主页视图并新增显眼的「打开应用市场」入口', () => {
  assert.doesNotMatch(html, /id="pane-launches"|id="launchManageList"|id="launchManageHint"|id="launchesAdd"|id="launchesGoHome"/)
  assert.doesNotMatch(html, /paintLaunchManage|launches:\s*\(\)\s*=>/)
  assert.doesNotMatch(html, /id="settingsOpenMarket"/)
  assert.doesNotMatch(css, /\.launch-manage-(?:list|row|icon|copy|name|meta|actions)\b/)
  const generalStart = html.indexOf('<section class="set-section" data-category="general"')
  const generalEnd = html.indexOf('<section class="set-section" data-category="appearance"', generalStart)
  const general = html.slice(generalStart, generalEnd)
  assert.match(general, /<span class="set-name" data-i18n="主页视图">主页视图<\/span>/)
  assert.match(general, /id="openAppMarketRow"[\s\S]*?<button class="primary app-market-open-btn" id="openAppMarketBtn"/)
  assert.match(general, /id="openAppMarketBtn"[\s\S]{0,260}?data-i18n="打开应用市场">打开应用市场<\/span>/)
  assert.match(general, /<select id="launchViewMode">[\s\S]*?<option value="grid" data-i18n="宫格">宫格<\/option>[\s\S]*?<option value="list" data-i18n="列表" selected>列表<\/option>/)
  // 保留原有常规设置项
  for (const key of ['开机自启', '界面语言', '打开 dsh 的方式', '多端同步', '默认插件源', '应用市场清单地址']) {
    assert.ok(general.includes(`data-i18n="${key}"`), `常规里原设置项 ${key} 仍在`)
  }
})

test('主页视图持久化；主页「+」打开添加启动项，设置里的「打开应用市场」打开市场弹窗', () => {
  assert.match(html, /localStorage\.getItem\('dsh-x-launch-view'\) \|\| 'list'/)
  assert.match(html, /const next = mode === 'grid' \? 'grid' : 'list'/, '无保存偏好或非法值默认列表')
  assert.match(html, /setLaunchViewMode\('list', \{ persist: false \}\)/, '读取偏好失败时也回退列表')
  assert.match(html, /localStorage\.setItem\('dsh-x-launch-view', next\)/)
  assert.match(html, /launchViewModeEl\?\.addEventListener\('change', \(\) => setLaunchViewMode\(launchViewModeEl\.value\)\)/)
  assert.match(html, /const addLabel = t\('添加启动项'\)/)
  assert.match(versionManager, /launchAddEl\.onclick = \(\) => openLaunchEditor\(\)/)
  assert.doesNotMatch(versionManager, /openAppMarketFromHome/)
  assert.match(html, /globalThis\.openAppMarketFromHome = async \(\) => \{[\s\S]*?ensureSubpageScript\('appMarket'\)[\s\S]*?appMarketUi\?\.open\?\.\(\)/)
  assert.match(html, /document\.getElementById\('openAppMarketBtn'\)\?\.addEventListener\('click', \(\) => \{ void globalThis\.openAppMarketFromHome\?\.\(\) \}\)/)
  assert.doesNotMatch(html, /id="appMarketBack"|data-i18n="返回主页"|showPane\('app-market'\)/)
})

test('主页宫格图标去掉「…」按钮，管理操作只走右键菜单，左键仍直接启动', () => {
  assert.doesNotMatch(html, /class="launch-more"|data-launch-menu|data-launch-menu/)
  assert.doesNotMatch(css, /\.launch-more\b/)
  assert.match(css, /\.launch-presets\[data-view="grid"\] \.launch-preset\.is-menu-open \.launch-actions\s*\{\s*display:\s*flex;\s*\}/)
  assert.match(html, /launchPresetsEl\?\.addEventListener\('contextmenu', \(event\) => \{[\s\S]*?tile\.classList\.toggle\('is-menu-open', open\)/)
  assert.match(html, /const launchBtn = tile\.querySelector\('\[data-launch-id\]'\)[\s\S]*?launchBtn\.click\(\)/)
})

test('英文词典覆盖主页视图与设置里的应用市场入口文案', () => {
  for (const key of ['主页视图', '选择主页显示为手机图标式宫格或紧凑列表。', '打开应用市场', '浏览并安装精选应用，或导入 app.json 配方。', '添加启动项', '应用市场', '宫格', '列表']) {
    assert.ok(dict[key], `英文词典缺少「${key}」`)
  }
})

test('主页视图下拉并入设置页自绘下拉，外部切换时同步触发器', () => {
  const uiSelectList = html.match(/document\.querySelectorAll\('([^']*#launchViewMode[^']*)'\)/)?.[1] || ''
  assert.ok(uiSelectList.includes('#launchViewMode'), '主页视图下拉进自绘下拉名单')
  assert.match(html, /launchViewModeEl\.value = next[\s\S]{0,160}?syncUiSelect\(launchViewModeEl\)/, 'localStorage 回填时同步自绘触发器')
  assert.match(css, /\.set-control \.ui-select:has\(#launchViewMode\) \{ width: 152px; \}/, '主页视图下拉与设置页窄控件同宽')
})
