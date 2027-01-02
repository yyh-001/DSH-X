import assert from 'node:assert/strict'
import { readEnDict, readEnSource } from './helpers/frontend-source.mjs'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const html = readFileSync(fileURLToPath(new URL('../src/public/index.html', import.meta.url)), 'utf8')
const css = readFileSync(new URL('../src/public/launcher.css', import.meta.url), 'utf8')
const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8')

/** 页面里那段没有打包器的内联脚本（改设置页时最容易碰坏它）。 */
const inlineScripts = () => {
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
  assert.ok(scripts.length, '页面里应该有内联脚本')
  return scripts.map((match) => match[1])
}

test('设置页有版本目录入口，用整行的设置项样式，旁边是目录选择按钮', () => {
  // 版本目录是长路径，用 .set-row.stacked 占一整行，输入框铺满并带文件夹图标按钮；profile / 端口仍是窄行
  // 标签上带着 data-i18n（静态文案走的是 t() 那条线），所以只认标签文字，不管属性
  assert.match(
    html,
    /<div class="set-row stacked">[\s\S]{0,600}?<input id="dataDir" type="text" \/>[\s\S]{0,200}?<button class="ghost browse-btn" id="pickDir"/,
    '版本目录单独占一行（.set-row.stacked），旁边有目录选择按钮',
  )
  assert.match(html, /post\('\/api\/pick-dir'/, '浏览按钮走 /api/pick-dir')
  assert.match(css, /\.set-row\.stacked \{ display: block; \}/, '整行样式存在')
  assert.ok(!/<select id="profile"/.test(html), '插件页不再有 profile 选择器（环境卡片就是入口）')
  assert.match(html, /<p class="hint" id="dataDirHint"><\/p>/, '提示行复用 .hint（空内容自动隐藏）')
  // 文本输入框本来就在样式表里，新控件不需要额外 CSS（password 也走这条规则）
  assert.match(css, /input\[type=text\], input\[type=number\], input\[type=password\], select \{/)
})

test('顶栏四个 tab 已取消，设置分类在左侧导航，主页右上角是齿轮入口', () => {
  assert.ok(!/<nav>/.test(html), '顶栏那排 tab 应该去掉')
  assert.ok(!/data-tab=/.test(html), '不该再用 data-tab 切页面')
  assert.match(html, /<button type="button" class="gear-btn" id="settingsEntry"/, '右上角是设置入口')
  // 控制仍是主界面：落地就是它，回到控制时把左侧导航收起来，主页还是那张控制卡片
  assert.match(html, /<main class="home">/, '落地时是控制面板')
  assert.match(css, /main\.home \.settings-nav \{ display: none; \}/, '主界面不显示左侧导航')
  for (const [pane, label] of [['control', '控制'], ['plugins', '插件'], ['log', '日志'], ['settings', '设置']]) {
    assert.match(html, new RegExp(`class="nav-item[^"]*" data-pane="${pane}"`), `${label} 要在左侧导航里`)
    assert.match(html, new RegExp(`<section class="pane[^"]*" id="pane-${pane}">`), `${label} 的面板要在设置页里`)
  }
  for (const category of ['general', 'appearance', 'advanced', 'about']) {
    assert.match(html, new RegExp(`data-pane="settings" data-category="${category}"`), `${category} 有独立的导航入口`)
    assert.match(html, new RegExp(`class="set-section" data-category="${category}"`), `${category} 有独立的设置内容`)
  }
  // dsh 不再单开一类：入口没了，那组设置项并进了常规（给个 set-caption 小标题）
  assert.doesNotMatch(html, /data-category="dsh"/, 'dsh 分类已经并进常规')
  assert.match(
    html,
    /<section class="set-section" data-category="general"[\s\S]{0,3000}?<div class="set-caption"[^>]*>dsh<\/div>[\s\S]{0,3000}?id="pluginMarketSourcesEdit"/,
    '默认插件源在常规设置中（列表收起，只留编辑入口）',
  )
  // 实际编辑放在弹窗里：设置行不再直接摆一个大文本框，点铅笔才展开
  assert.match(
    html,
    /<div class="ask" id="pluginSourcesDialog"[\s\S]*?id="pluginMarketSources"/,
    '默认插件源的编辑框在弹窗里',
  )
  // profile 选择器整体撤了：插件页以环境卡片为入口，常规里也不再重复一份
  assert.doesNotMatch(
    html,
    /<section class="set-section" data-category="general"[\s\S]{0,4000}?<select id="profile"[^>]*>/,
    '常规里没有 profile 选择器',
  )
  assert.ok(!/profileEl/.test(html), 'profile 选择器的脚本也一并撤掉')
  assert.match(html, /section\.hidden = section\.dataset\.category !== nextCategory/, '切换分类只显示对应设置')
  // 齿轮在设置与主界面之间切面板（设置不再开独立标签页：多一页渲染进程就多一百多兆）
  // 「设置在前台」要扣掉被 dsh 标签盖住的情况（行为见 settings-nav-surface.test.mjs）
  assert.match(html, /gearEl\.onclick = \(\) => \{\s+const target = settingsShown\(\) \? 'control' : 'settings'[\s\S]{0,220}?window\.internalTabs\?\.showManager\(\)[\s\S]{0,120}?return showPane\(target, currentSettingsCategory\)/, '齿轮在设置与主界面间切换（先定目标再请外壳切回管理页）')
  assert.doesNotMatch(html, /settings-page|openSettingsTab/, '不再有「设置单独一页」那套')
  assert.match(html, /const paneLoaders = \{[^}]*plugins: loadPlugins[^}]*settings: loadSettings[^}]*\}/, '进面板时才按需加载')
  const mcpSkills = readFileSync(new URL('../src/public/mcp-skills-page.js', import.meta.url), 'utf8')
  assert.match(mcpSkills, /paneLoaders\.mcp = loadMcp/)
  assert.match(mcpSkills, /paneLoaders\.skills = loadSkills/)
})

test('设置页左侧导航靠底色和内容区分开，不画分隔线', () => {
  const theme = readFileSync(new URL('../src/public/theme.css', import.meta.url), 'utf8')
  assert.match(css, /\.settings-nav \{[^}]*background: var\(--settings-nav-bg\)/, '导航有自己的底色')
  assert.doesNotMatch(css, /\.settings-nav \{[^}]*border-right/, '不再画中间那条线')
  assert.match(css, /--settings-nav-bg: #/, '亮色有一档导航底色')
  assert.match(theme, /--settings-nav-bg: #/, '暗色也有一档，别和内容区同色')
})

test('设置改变后自动提交，目录留空时拒绝提交', () => {
  assert.doesNotMatch(html, /id="saveSettings"/, '不再显示保存按钮')
  assert.match(html, /autoStartEl\.onchange = \(\) => queueSetting\('autoStart', autoStartEl\.checked\)/)
  assert.match(html, /uiLangEl\.onchange = \(\) => queueSetting\('lang', uiLangEl\.value\)/)
  assert.match(html, /dataDirEl\.onchange = \(\) => \{[\s\S]*?if \(dir\) queueSetting\('dataDir', dir\)/)
  assert.match(html, /const data = await post\('\/api\/settings', patch\)/)
})

test('读到的设置填进版本目录输入框，并说明迁移语义', () => {
  assert.match(html, /if \('dataDir' in data\) \{[\s\S]*?dataDirEl\.value = String\(data\.dataDir \?\? ''\)/)
  // 迁移提示走 t()，切换界面语言时仍能翻译。
  assert.match(html, /dataDirHint\.textContent = t\('仅用于新安装的版本，已有版本不迁移。'/)
})

test('改过目录的保存提示说明立即生效和不迁移', () => {
  // 末尾斜杠不该误判成"改过"：用户常带着 '\' 保存
  assert.match(html, /const normDir = \(value\) => String\(value \?\? ''\)\.trim\(\)\.replace\(\/\[\\\\\/\]\+\$\/, ''\)/)
  assert.match(html, /normDir\(data\.dataDir\) !== normDir\(patch\.dataDir\)/)
  // 新目录名用 {dir} 占位传进去，别只断言写死了半句
  assert.match(
    html,
    /t\('已保存。版本目录已改为 \{dir\}（立即生效）[\s\S]{0,60}?\{ dir: data\.dataDir \}\)/,
    '提示里用 {dir} 占位，并把新目录填进去',
  )
})

test('自动清理旧版本：唯一编辑入口迁到版本页，改动即保存，读 overview 时回显', () => {
  // 自动清理的开关与保留个数整组迁到「设置 → 版本」；常规设置里不能再留一份，
  // 否则两个入口各自回显，会把刚改好的值打回旧值。
  assert.doesNotMatch(html, /id="autoCleanVersions"/, '常规设置里不再有旧的自动清理开关')
  assert.match(
    html,
    /<section class="pane" id="pane-versions"[\s\S]*?id="versionsSettingsPanel"[\s\S]*?id="versionsAutoClean"[\s\S]*?id="versionsKeepCount"/,
    '自动清理开关与保留个数在版本页的设置 tab',
  )
  const versionsPage = readFileSync(new URL('../src/public/versions-page.js', import.meta.url), 'utf8')
  assert.match(versionsPage, /post\('\/api\/settings', \{ autoCleanVersions: enabled \}\)/, '开关改动即保存')
  assert.match(versionsPage, /post\('\/api\/settings', \{ keepVersions: value \}\)/, '保留个数改动即保存')
  assert.match(
    versionsPage,
    /els\.versionsAutoClean\.checked = overview \? overview\.autoClean\.enabled !== false : false/,
    '读 overview 的 autoClean 回显；缺省当开着，只有 false 才显示成关',
  )
  // 服务端三处都得认这个键：读出来给页面、写回去、默认值
  const server = readFileSync(fileURLToPath(new URL('../src/server.js', import.meta.url)), 'utf8')
  const settings = readFileSync(fileURLToPath(new URL('../src/settings.js', import.meta.url)), 'utf8')
  assert.match(server, /autoCleanVersions: autoCleanEnabled\(stored\)/, '读设置时交给页面')
  assert.match(server, /'autoCleanVersions' in body \? \{ autoCleanVersions: body\.autoCleanVersions !== false \}/, '保存时认这个键')
  assert.match(settings, /autoCleanVersions: true,/, '默认值在 DEFAULTS 里')
  assert.match(settings, /merged\.autoCleanVersions = merged\.autoCleanVersions !== false/, '存盘时归一成布尔')
  // 英文也要有，否则界面切成英文这里还是中文
  const dict = readEnDict()
  for (const key of ['安装新版本后自动清理旧版本', '保留最近几个版本', '清理未使用版本']) {
    assert.ok(dict[key], `「${key.slice(0, 12)}…」有英文`)
  }
})

test('设置页有「关于」：核心/外壳版本，按钮主动检查更新', () => {
  assert.match(html, /<section class="set-section" data-category="about"[\s\S]*?id="aboutVersion"[\s\S]*?id="aboutCheckUpdate"/, '关于里有当前版本和检查更新按钮')
  assert.match(html, /id="aboutShellVersion"/, '关于里单独显示外壳版本')
  assert.match(html, /<p class="hint" id="aboutUpdateHint" role="status" aria-live="polite"><\/p>/, '检查结果用 hint 行显示')
  assert.match(html, /const aboutVersion = document\.getElementById\('aboutVersion'\)/, '加载 /api/self 时回填核心版本')
  assert.match(html, /const aboutShellVersion = document\.getElementById\('aboutShellVersion'\)/, '加载 /api/self 时回填外壳版本')
  assert.match(html, /getJson\('\/api\/self\?refresh=1'\)/, '按钮绕开缓存重新检查')
  assert.match(html, /showAsk\(\{ dsh: null, self: \{ current: data\.current, latest: data\.latest, url: data\.url \} \}\)/, '有更新时打开更新弹窗')
  assert.match(html, /已是最新版本（核心 \{core\}，外壳 \{shell\}）/, '都最新时同时报两个版本')
  assert.match(html, /核心更新检查失败：\{message\}/, '核心检查失败单独提示')
  assert.match(html, /data\.app\?\.reason === 'manifest'/, 'npm 元数据取不到时也如实报错')
  assert.match(html, /data\.app\?\.reason === 'electron'/, '核心需要新版 Electron 时提示先更新外壳')
  const server = readFileSync(fileURLToPath(new URL('../src/server.js', import.meta.url)), 'utf8')
  const selfUpdateService = readFileSync(fileURLToPath(new URL('../src/services/self-update.js', import.meta.url)), 'utf8')
  assert.match(server, /const refresh = url\.searchParams\.get\('refresh'\) === '1'/, 'refresh=1 解析成布尔')
  assert.match(server, /resolveSelfUpdate\(\{ refresh,/, '/api/self 把 refresh 传给统一更新协调')
  assert.match(selfUpdateService, /checkAppUpdate\(\{ force: refresh \}\)/, '核心清单也绕缓存')
  const dict = readEnDict()
  for (const key of ['关于', '关于 DSH-X', '当前版本', '外壳版本', 'DSH-X 核心', '检查更新', '正在检查…', '发现新版本 {latest}，正在打开更新窗口…', '检查更新失败：{message}', '核心已是最新；外壳更新检查失败：{message}', '查看当前版本并检查更新。']) {
    assert.ok(dict[key], `「${key.slice(0, 12)}…」有英文`)
  }
})

test('内联脚本仍能解析', () => {
  // 只编译不运行：语法坏了这里就炸，运行时的行为靠上面的结构断言看住
  for (const script of inlineScripts()) new vm.Script(script)
})

test('设置页用一个下载源选择统管插件、实例文件和启动器更新', () => {
  assert.match(html, /<select id="downloadSource"><\/select>/, '统一下载源下拉选项由服务端给')
  assert.doesNotMatch(html, /<select id="updateSource"/, '不再单独暴露启动器更新源')
  assert.match(html, /queueSetting\('downloadSource'/, '统一下载源改动即保存')
  // 提示行由 describeSource 按选中的源拼出来：前半句说统管范围（导入用的 .dspack 现在叫「实例文件」），后半句说这个源的代价
  const start = html.indexOf('    const describeSource = ')
  assert.ok(start >= 0, '提示行由 describeSource 拼')
  const source = html.slice(start, html.indexOf('\n    const argsEl', start))
  const context = vm.createContext({ t: (text) => text })
  vm.runInContext(source.replace('const describeSource', 'globalThis.describeSource'), context)
  assert.equal(context.describeSource('official'), '用于版本、插件、实例文件和启动器更新。官方源更新及时，国内直连可能较慢。', '提示明确说明统管范围')
  assert.equal(context.describeSource('mirror'), '用于版本、插件、实例文件和启动器更新。镜像较快，新版本可能稍有延迟。')
  const dict = readEnDict()
  assert.equal(dict['用于版本、插件、实例文件和启动器更新。'], 'Used for versions, plugins, instance files and launcher updates. ')
  assert.doesNotMatch(html, /用于版本、插件、整合包和启动器更新/, '旧说法连同英文词条一起撤掉')
})

test('设置页有「打开 dsh 的方式」：两项可选、改动即保存', () => {
  assert.match(html, /<select id="openMode"><\/select>/, '下拉的选项由服务端给')
  assert.match(html, /queueSetting\('openMode'/, '改动即保存')
  // 用自绘下拉统一处理：认这份 selector 名单里有没有它，别把整行的形状钉死（名单一直在长）
  const uiSelectList = html.match(/document\.querySelectorAll\('([^']*#openMode[^']*)'\)/)?.[1] || ''
  assert.ok(uiSelectList.includes('#openMode'), '打开方式进自绘下拉名单')
})

test('旧同步界面已撤出首页，兼容接口与插件引擎仍保留', () => {
  assert.doesNotMatch(html, /id="pane-sync"|async function loadSync|paintSyncActions|\/api\/sync/)
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8')
  assert.match(server, /url.pathname === '\/api\/sync\/save'/)
  assert.match(server, /url.pathname === '\/api\/sync\/run'/)
  assert.match(readFileSync(new URL('../plugins/dsh-x-sync/lib/index.js', import.meta.url), 'utf8'), /engine\/sync\.js/)
})

test('设置页已撤除旧「AI 自检」卡片，改在实例「技能 → 技能市场」按实例提供内置 dshx-cli 技能', () => {
  assert.doesNotMatch(html, /id="copySelfcheckPrompt"/, '旧复制自检按钮已从设置页移除')
  assert.doesNotMatch(html, /data-i18n="AI 自检"/, '旧 AI 自检分组已从设置页移除')
  assert.doesNotMatch(html, /让 AI 给 DSH-X 做体检/, '旧体检文案已移除')
  const skillsPage = readFileSync(new URL('../src/public/mcp-skills-page.js', import.meta.url), 'utf8')
  // 技能市场的路由已从 server.js 拆到 routes/mcp-skills.js（server.js 只剩 import 与挂载），
  // 置顶与离线安装的断言跟着代码走，别再盯着 server.js 找它已经搬走的实现。
  const skillRoutes = readFileSync(new URL('../src/routes/mcp-skills.js', import.meta.url), 'utf8')
  assert.match(server, /(?:import \{ createMcpSkillsRouter \} from '\.\/routes\/mcp-skills\.js'|import\('\.\/routes\/mcp-skills\.js'\)[\s\S]{0,80}createMcpSkillsRouter)/, 'server.js 挂载拆出的技能市场路由')
  assert.match(skillRoutes, /listBuiltinSkillMarketItems\(rootDir, q\)/, '技能市场将内置技能（dshx-cli）置顶')
  assert.match(skillRoutes, /source === builtinSkillSource[\s\S]{0,120}?prepareBuiltinSkillImport\(skillId, rootDir\)/, '内置技能离线直接装进当前选定实例')
  assert.match(skillsPage, /dsh-x\/builtin/, '技能市场卡片识别 DSH-X 官方内置技能')
  const dict = readEnDict()
  assert.equal(dict['DSH-X 官方内置'], 'Built into DSH-X')
})

test('外观跟着状态推送走：设置标签里换主题，管窗口的那一页不用刷新也能跟上', () => {
  // 外观在 /api/state 里带一份，页面收到推送就同步（原来只有设置页自己变，别的页要整页刷新）
  assert.match(server, /appearance: \{[\s\S]{0,220}?theme: THEME[\s\S]{0,220}?hideBigFish: HIDE_BIG_FISH/, '状态里带外观：主题/透明度/减少动效/背景')
  assert.match(html, /if \(data\.appearance && typeof data\.appearance === 'object'\) fillSettings\(data\.appearance\)/, '页面收到状态就同步外观')
  // 复用 fillSettings 那条已有路径（含 pendingSettings 保护），别另写一份换主题的逻辑
  assert.match(html, /if \('theme' in data\) \{[\s\S]{0,220}?window\.setLauncherTheme\(savedTheme\)/, 'fillSettings 里换主题那一条还在')
})

test('水面背景默认关：新装不跑 WebGL 动画，想开在设置里打开', () => {
  const settings = readFileSync(fileURLToPath(new URL('../src/settings.js', import.meta.url)), 'utf8')
  assert.match(settings, /hideBackground: true,/, 'DEFAULTS 里默认关')
})

test('常规的系统组有六个桌面端开关，成败都按服务端回值回显', () => {
  // 键名和 shell/prefs.mjs / settings.js 的 DEFAULTS 是同一组，别在页面里改名
  const ids = ['hardwareAcceleration', 'autoUpdate', 'taskNotifications', 'notificationSound', 'closeToTray', 'keepAwake']
  for (const id of ids) {
    assert.match(html, new RegExp(`<input id="${id}" type="checkbox" />`), `${id} 是复选框`)
    assert.match(html, new RegExp(`\\['${id}', document\\.getElementById\\('${id}'\\)\\]`), `${id} 进 systemPrefRows`)
  }
  assert.match(html, /<section class="set-section" data-category="general"[\s\S]*?<div class="set-caption" data-i18n="系统">系统<\/div>/, '系统组在常规里')
  assert.match(html, /input\.onchange = \(\) => queueSetting\(key, input\.checked\)/, '开关走统一保存链路')
  assert.match(html, /if \(systemPrefRows\.some\(\(\[key\]\) => key in patch\)\) showSystemPrefs\(data\)/, '保存后用服务端归一化后的值回显')
  assert.match(html, /input\.checked = savedSystemPrefs\[key\] === true/, '保存失败回滚到最近一次成功的值')
  // 旧外壳 / 浏览器里整组禁用并说明原因（能力字段只在完整设置里，外观推送不带）
  assert.match(html, /if \(!\('desktopShell' in data\) && !\('shellPrefs' in data\)\) return/, '外观推送不能把整组误禁用')
  assert.match(html, /data\.desktopShell === true && data\.shellPrefs === true/, '能力判断用两个字段')
  const dict = readEnDict()
  for (const key of ['系统', 'Chrome 硬件加速', '自动下载 DSH-X 更新', '任务通知', '通知声音', '关闭窗口时隐藏到托盘', '保持电脑运行']) {
    assert.ok(dict[key], `「${key}」有英文`)
  }
})

test('浏览器安全与数据放进常规：证书开关走统一保存链路，清理按钮走 /api/browser/*', () => {
  assert.match(html, /<input id="browserIgnoreCertificate" type="checkbox" \/>/, '证书开关是复选框')
  assert.match(html, /\['browserIgnoreCertificate', document\.getElementById\('browserIgnoreCertificate'\)\]/, '进 browserPrefRows')
  assert.match(html, /<section class="set-section" data-category="general"[^>]*aria-labelledby="settingsBrowserTitle"[\s\S]*?data-i18n="忽略证书校验"[\s\S]*?id="browserClearCache"[\s\S]*?id="browserClearAll"/, '证书校验与浏览数据在常规的同一组里')
  assert.doesNotMatch(html, /data-category="browser"/, '不再是独立分类')
  assert.match(html, /id="browserClearCache" type="button" data-i18n="清除缓存"/, '清缓存按钮')
  assert.match(html, /id="browserClearAll" type="button" data-i18n="清除全部"/, '清全部按钮')
  assert.match(html, /post\(kind === 'cache' \? '\/api\/browser\/clear-cache' : '\/api\/browser\/clear-data'\)/, '两个按钮各走一条接口')
  assert.match(html, /if \(!\('desktopShell' in data\) && !\('browserHost' in data\)\) return/, '外观推送不能把整组误禁用')
  assert.match(html, /data\.desktopShell === true && data\.browserHost === true/, '能力判断用 desktopShell + browserHost')
  assert.match(html, /if \(browserPrefRows\.some\(\(\[key\]\) => key in patch\)\) showBrowserPrefs\(data\)/, '保存后回显')
  const dict = readEnDict()
  for (const key of ['浏览器', '忽略证书校验', '清除内置浏览器缓存', '清除全部浏览器数据', '清除缓存', '清除全部']) {
    assert.ok(dict[key], `「${key}」有英文`)
  }
})

test('界面语言有「系统默认」选项并默认选中', () => {
  assert.match(
    html,
    /<select id="uiLang">\s*<option value="system" data-i18n="系统默认">系统默认<\/option>\s*<option value="zh">中文<\/option>\s*<option value="en">English<\/option>\s*<\/select>/,
    '系统默认排第一（默认选项），后面才是中文 / English',
  )
  assert.match(readEnSource(), /"系统默认": "System default",/, '英文界面有翻译')
  assert.match(html, /uiLangEl\.value = pref === 'zh' \|\| pref === 'en' \? pref : 'system'/, '回显时按偏好落位，缺省落在系统默认')
  assert.match(html, /if \('lang' in data && data\.lang &&[\s\S]{0,120}?applyLang\(\)/, '设置刷新时界面语言跟着运行时语言切，下拉和界面不能各说各话')
})

test('默认插件源的铅笔和主页启动项图标同一套：无边框、悬停才铺底色', () => {
  const button = html.match(/<button[^>]*id="pluginMarketSourcesEdit"[^>]*>/)?.[0] || ''
  assert.match(button, /class="set-edit"/, '用设置页自己的铅笔样式')
  assert.doesNotMatch(button, /ghost|icon-btn/, '不再套白底描边的 ghost 按钮')
  assert.match(css, /\.set-control \.set-edit \{[^}]*border: 0;[^}]*background: transparent;/, '静止无边框无底色')
  assert.match(css, /\.set-control \.set-edit:hover:not\(:disabled\) \{[^}]*background: var\(--accent-soft\)/, '悬停才铺浅色')
  assert.match(css, /\.set-control \.set-edit svg \{ width: 18px; height: 18px; \}/, '图标尺寸和启动项卡片一致')
})

test('运行 dsh 的 Node：下拉固定在行尾，系统 Node 的路径输入在下方展开', () => {
  assert.match(html, /<div class="set-row" id="nodeRuntimeRow">[\s\S]{0,200}?运行 dsh 的 Node/, '这一行不再是整行竖排')
  assert.doesNotMatch(html, /<div class="set-row stacked">\s*<div class="set-text">\s*<span class="set-name" data-i18n="运行 dsh 的 Node"/, '不再用 stacked 把下拉挤到下一行')
  assert.match(css, /#nodeRuntimeRow \.set-control \{[^}]*flex-direction: column;[^}]*align-items: flex-end;/, '下拉靠右，路径输入在下面')
  assert.match(css, /#nodeRuntimeRow \.set-control input\[type=text\] \{ width: 100%; \}/, '路径输入撑满这一列')
})

test('网络代理：下拉与测试按钮固定在行尾，手动模式的地址输入在下方展开', () => {
  assert.match(html, /<div class="set-row" id="proxyRow">[\s\S]{0,200}?网络代理/, '网络代理行不再是整行竖排')
  assert.doesNotMatch(html, /<div class="set-row stacked">\s*<div class="set-text">\s*<span class="set-name" data-i18n="网络代理"/, '不再用 stacked 把代理下拉挤到左侧下一行')
  assert.match(css, /#proxyRow \.set-control \{[^}]*flex-direction: column;[^}]*align-items: flex-end;/, '下拉与测试按钮靠右，地址输入在下面')
  assert.match(css, /#proxyRow \.proxy-head-actions \{[^}]*justify-content: flex-end;/, '下拉与测试按钮横向靠右对齐')
})

test('常规默认插件源：列表摘要 + 明确的编辑按钮 + 弹窗预览/恢复默认', () => {
  assert.match(html, /id="pluginMarketSourcesRow"[\s\S]{0,1200}?id="pluginMarketSourcesList"/, '列表行带插件源摘要容器')
  assert.match(html, /id="pluginMarketSourcesList" hidden/, '摘要初始隐藏，等设置回填')
  assert.match(html, /id="pluginMarketSourcesCount" hidden/, '数量徽章初始隐藏')
  assert.match(html, /id="pluginMarketSourcesEmpty"[^>]*data-i18n="未配置插件源，保存后不会读取任何插件源。"/, '空列表有明确说明')
  assert.match(
    html,
    /id="pluginMarketSourcesEdit"[^>]*>[\s\S]{0,320}?<span class="set-edit-label" data-i18n="编辑">编辑<\/span>/,
    '铅笔旁写「编辑」，不再只有图标',
  )
  assert.match(html, /id="pluginMarketSourcesEdit"[^>]*aria-haspopup="dialog"/, '编辑按钮声明打开弹窗')
  assert.match(css, /#pluginMarketSourcesEdit \{[^}]*width: auto;[^}]*border: 1px solid var\(--line\);[^}]*font-size: 12px;/, '编辑按钮用主题描边按钮样式')
  assert.match(css, /html\[data-color-scheme="dark"\] #pluginMarketSourcesEdit \{[^}]*background-color: var\(--bg-subtle\)/, '暗色下按钮底色跟随主题')
  assert.match(css, /\.set-row\.is-editing \{[^}]*box-shadow: inset 3px 0 0 var\(--accent\)/, '编辑中的行有强调反馈')
  assert.match(css, /\.set-source-item \{[^}]*background: var\(--bg-subtle\);[^}]*font-family: var\(--font-mono\)|.set-source-item \{[^}]*background: var\(--bg-subtle\)/, '插件源用暗色代码块式标签')
  assert.match(css, /\.set-source-url \{[^}]*text-overflow: ellipsis;/, '长地址省略显示')
  assert.match(css, /#pluginSourcesForm \.dialog-subtitle \{ margin: 6px 0 0; \}/, '编辑弹窗有副标题')
  assert.match(css, /\.plugin-sources-preview \{[^}]*max-height: 132px;[^}]*overflow-y: auto;/, '多地址预览可滚动')
  assert.match(html, /id="pluginSourcesPreview" aria-live="polite"/, '编辑弹窗内实时预览')
  assert.match(html, /id="pluginSourcesReset" type="button" data-i18n="恢复默认"/, '弹窗提供恢复默认')
  assert.match(html, /id="pluginSourcesHint"[^>]*data-i18n="可修改或清空；DSH 中已有配置优先。下次启动 dsh 生效。"/, '原有说明保留')
  assert.match(html, /const parsePluginSourceLines = /, '解析逐行地址')
  assert.match(html, /function validPluginSourceUrl\(line\)/, '校验完整 http/https 链接')
  assert.match(html, /function paintPluginMarketSources\(list\)/, '列表摘要绘制')
  assert.match(html, /function paintPluginSourcesPreview\(\)/, '弹窗预览绘制')
  assert.match(html, /paintPluginMarketSources\(sources\)[\s\S]{0,120}?paintPluginSourcesPreview\(\)/, '读设置时同步摘要与预览')
  assert.match(html, /pluginMarketSourcesRowEl\?\.classList\.add\('is-editing'\)/, '打开编辑时标记所在行')
  assert.match(html, /pluginMarketSourcesRowEl\?\.classList\.remove\('is-editing'\)/, '关闭编辑时清掉标记')
  assert.match(html, /pluginSourcesResetEl\?\.addEventListener\('click',[\s\S]{0,200}?pluginMarketSourcesEl\.placeholder\.trim\(\)/, '恢复默认用输入框自带的默认地址')
  assert.match(html, /paintPluginMarketSources\(lines\)\s+queueSetting\('pluginMarketSources', lines\)/, '提交保存前立即更新摘要')
  assert.match(html, /if \('pluginMarketSources' in patch && !pendingSettings\.has\('pluginMarketSources'\)\)/, '保存结果/失败都会回写摘要')
  const dict = readEnDict()
  for (const key of ['可在右侧编辑默认插件源列表。', '当前 {n} 个插件源', '未配置插件源，保存后不会读取任何插件源。', '用于插件页的应用市场索引；每行一个地址，DSH 中已有配置优先。', '共 {n} 个地址', '尚无地址，保存后将清空插件源。', '无效链接']) {
    assert.ok(dict[key], `英文词典缺少「${key}」`)
  }
})

test('常规应用市场清单地址与主页视图：输入框/下拉跟主题一致，自定义焦点与占位色', () => {
  assert.match(
    html,
    /<div class="set-row" id="appMarketUrlRow">[\s\S]*?<div class="set-field">[\s\S]{0,160}?<svg[^>]*><use href="\/icons\.svg#lucide-globe"\/><\/svg>[\s\S]{0,500}?<input id="appMarketUrl" type="url"/,
    '清单地址输入框带地址图标并保留原 id/type',
  )
  assert.match(css, /input\[type=url\], input\[type=text\], input\[type=number\], input\[type=password\], select \{/, 'type=url 与文本输入共用主题控件基础样式')
  assert.match(css, /input\[type=url\]:focus, input\[type=text\]:focus, input\[type=number\]:focus, input\[type=password\]:focus, select:focus \{[^}]*border-color: var\(--accent\);[^}]*box-shadow: 0 0 0 3px var\(--accent-ring\)/, '输入框聚焦有主题描边与光环')
  assert.match(css, /\.set-control \.set-field \{[^}]*width: 340px; max-width: 100%/, '输入框与设置页控件列同宽')
  assert.match(css, /\.set-field > input \{[^}]*padding-left: 34px;/, '给左侧地址图标留位')
  assert.match(css, /\.set-field:focus-within > svg \{[^}]*color: var\(--accent\)/, '聚焦时地址图标跟着高亮')
  assert.match(css, /\.set-control \.set-field input::placeholder \{[^}]*color: color-mix\(in srgb, var\(--muted\) 78%, transparent\)/, '占位文字用柔和的主题 muted 色')
  const theme = readFileSync(new URL('../src/public/theme.css', import.meta.url), 'utf8')
  assert.match(theme, /html\[data-color-scheme="dark"\] input\[type=url\],[\s\S]{0,900}?background-color: var\(--bg-subtle\);[\s\S]{0,180}?border-color: var\(--line\)/, '暗色下输入框用主题深底与描边')
  assert.match(theme, /html\[data-color-scheme="dark"\] \.set-row\.is-editing \{[^}]*box-shadow: inset 3px 0 0 var\(--accent\)/, '暗色保留编辑行强调')
  assert.match(html, /document\.querySelectorAll\('[^']*#launchViewMode[^']*'\)/, '主页视图下拉走自绘下拉')
  assert.match(css, /\.set-control \.ui-select:has\(#launchViewMode\) \{ width: 152px; \}/, '主页视图下拉宽度与窄控件一致')
  assert.match(css, /#openAppMarketBtn \{[^}]*height: var\(--control-height\);[^}]*border-radius: var\(--control-radius\)/, '设置里的打开应用市场按钮用紧凑主题控件尺寸')
})

test('常规应用市场入口紧邻清单地址：显眼的「打开应用市场」主按钮，暗色主题沿用主题强调色', () => {
  const start = html.indexOf('<div class="set-row" id="appMarketUrlRow">')
  const end = html.indexOf('<div class="set-row" id="launchViewModeRow">', start)
  const block = html.slice(start, end)
  assert.match(block, /id="openAppMarketRow"/, '入口放在常规清单地址旁边')
  assert.match(block, /<button class="primary app-market-open-btn" id="openAppMarketBtn"/, '应用市场入口是显眼的主按钮')
  assert.match(block, /<use href="\/icons\.svg#lucide-package-plus"\/><\/svg><span data-i18n="打开应用市场">打开应用市场<\/span>/, '按钮带图标与明确文案')
  assert.match(html, /document\.getElementById\('openAppMarketBtn'\)\?\.addEventListener\('click', \(\) => \{ void globalThis\.openAppMarketFromHome\?\.\(\) \}\)/, '点击绑定打开应用市场弹窗')
  assert.match(css, /#openAppMarketBtn \{[^}]*white-space: nowrap;/, '按钮文字不折行')
  const theme = readFileSync(new URL('../src/public/theme.css', import.meta.url), 'utf8')
  assert.match(theme, /html\[data-color-scheme="dark"\] \.primary,[\s\S]{0,260}?background: var\(--accent\);/, '暗色主题沿用主题主按钮配色')
})

test('关于页移除许可协议行，按钮与文案一并清理，其余项保留', () => {
  const start = html.indexOf('<section class="set-section" data-category="about"')
  const end = html.indexOf('</section>', start)
  const about = html.slice(start, end)
  assert.ok(start > 0 && end > start, '找到关于分区')
  assert.doesNotMatch(about, /许可协议|查看许可|MITNC-1\.0|THIRD-PARTY-NOTICES|blob\/master\/LICENSE/, '关于页不再有许可协议行/按钮/文案')
  for (const key of ['当前版本', '外壳版本', '更新说明', 'GitHub']) {
    assert.ok(about.includes(`data-i18n="${key}"`), `关于页仍保留 ${key}`)
  }
  assert.match(about, /id="aboutVersion"/)
  assert.match(about, /id="aboutShellVersion"/)
  assert.match(about, /id="aboutCheckUpdate"/)
  assert.match(about, /id="aboutChangelogBtn"/)
  const dict = readEnDict()
  for (const key of ['许可协议', 'MITNC-1.0（源码可见许可，排除 Anthropic, PBC；详见 LICENSE 与 THIRD-PARTY-NOTICES.md）', '查看许可']) {
    assert.ok(!(key in dict), `英文词典已清理废弃词条：${key}`)
  }
})
