import assert from 'node:assert/strict'
import { readEnSource } from './helpers/frontend-source.mjs'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const read = (name) => readFileSync(new URL(`../src/public/${name}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const page = [read('index.html'), read('version-manager.js'), read('connections-remote.js'), read('guided-launch.js'), read('profile-picker.js')].join('\n')
const css = read('launcher.css')

const at = (needle) => {
  const index = page.indexOf(needle)
  assert.ok(index >= 0, `页面里找不到 ${needle}`)
  return index
}

test('启动项只有一套表单：连接作为「目录」出现在三级选择窗里，不再有单独的 WSL 选项', () => {
  assert.doesNotMatch(page, /id="launchBackendTabs"/)
  assert.doesNotMatch(page, /id="launchWslEnvPick"/)
  assert.doesNotMatch(page, /id="wslPickDialog"/)
  assert.match(page, /id="launchWslDistro" hidden/)
  assert.match(page, /id="launchWslProfile" hidden/)
  assert.match(page, /id="launchWslHome" type="hidden"/)
  assert.match(page, /id="launchConnectionId" type="hidden"/)
  assert.match(page, /id="launchRemoteHome" type="hidden"/)
  assert.match(page, /id="launchWslWorkdirField" hidden/)
  assert.match(page, /function parseWslHomeKey\(/)
  assert.match(page, /function parseSshHomeKey\(/)
  assert.match(page, /for \(const connection of connectionsList\(\)\)/, '左栏把已保存连接当目录行')
  assert.match(page, /name: folderBaseName\('~\/\.dsh'\) \|\| connection\.name/, '连接行默认用文件夹名')
  assert.match(page, /row\.remote \? `\$\{server\}/, '本机用文件夹图标、远程用服务器图标区分')
  assert.match(page, /connectionHomeKey\(connection, '~\/\.dsh'\)/)
  assert.match(page, /async function selectPickerHome\(home\)[\s\S]{0,1200}?const connection = connectionForHomeKey\(home\)/, '选中连接目录走远端探测')
  assert.match(page, /function applyRemotePickerToLaunchForm\(connection, home, profile\)/)
  assert.match(page, /if \(connection && parsed\) applyRemotePickerToLaunchForm\(connection, parsed\.home, pickerProfile\)/)
})

test('新增目录弹窗用两个页签区分本机 / 远程连接，远程页签填连接 + 远端目录', () => {
  assert.match(page, /id="pickHomeAddDialog"/)
  assert.match(page, /id="pickHomeTabs"[^>]*data-active="local"/, '本机 / 远程连接做成页签，默认本机')
  assert.match(page, /data-pick-home-kind="local"[^>]*data-i18n="本机目录"/)
  assert.match(page, /data-pick-home-kind="wsl"[^>]*data-i18n="远程连接"/)
  assert.match(page, /function paintPickHomeKind\(kind\)/, '页签切换只切字段，不再用两个大按钮')
  assert.match(page, /id="pickHomeLocalPath"/, '本机页签有目录路径输入框')
  assert.match(page, /id="pickHomeLocalBrowse"/, '浏览按钮只回填路径，不直接登记')
  assert.match(page, /pickHomeKind === 'local'[\s\S]{0,500}?registerPickerHome\(path\)/, '本机页签点「添加」登记输入的路径')
  assert.match(page, /function paintPickHomeConnections\(selected = ''\)/, '远程页签列已保存连接')
  assert.match(page, /id="pickHomeWslDistro"/)
  assert.match(page, /id="pickHomeWslHome"/)
  assert.match(page, /function confirmPickHomeAdd\(\)[\s\S]{0,1400}?pickerHome = connectionHomeKey\(connection, home\)/)
  assert.doesNotMatch(page, /id="profilePickHomeAdd"/, '右上角不再重复放添加目录按钮')
  assert.doesNotMatch(page, /id="pickerNewConnection"/, '底部不再堆新建连接，统一走添加目录里的连接下拉')
  assert.match(page, /class="ghost icon-btn profile-pick-tool" id="pickerCreateProject"/, '创建项目是环境右上角的纯图标按钮')
  assert.match(page, /value="\$\{NEW_CONNECTION_OPTION\}"[\s\S]{0,80}?新建远程连接…/, '远程连接下拉最后一项是新建连接')
  assert.match(css, /\.pick-home-tabs::after \{[^}]*transition: transform (?:240ms|var\(--motion-[\w-]+\))/, '选中块滑动')
  assert.match(css, /html\.reduce-motion \.pick-home-tabs::after \{ transition: none; \}/, '减动效时关掉滑动')
})

test('远端也用本机版本选择器：版本组露出，数据源切到远端 core', () => {
  // 版本组还跟着「用哪个实例」：本机选了实例版本由实例定，远端或「自定义」才露出来（见 paintLaunchVersionGroup）
  assert.match(page, /launchLocalVersionGroupEl\.hidden = launchBackend === 'local' && Boolean\(document\.getElementById\('launchEnvironment'\)\?\.value\)/, '远端不藏版本组，本机选了实例才藏')
  assert.match(page, /function setLaunchBackend\([\s\S]{0,2000}?paintLaunchVersionGroup\(\)/, '切后端时重画版本组')
  assert.match(page, /document\.getElementById\('launchVersionField'\)\.hidden = false/, '版本下拉对连接可见')
  assert.match(page, /document\.getElementById\('launchManageVersions'\)\.hidden = false/, '管理版本按钮对连接可见')
  assert.match(page, /function versionTargetIsRemote\(\)/)
  assert.match(page, /getJson\('\/api\/state', versionScopeOptions\(\)\)/, '版本管理按启动项作用域读远端 state')
  assert.match(page, /post\('\/api\/install', \{ version \}, versionScopeOptions\(\)\)/, '安装走远端 core 代理')
  assert.match(page, /post\('\/api\/uninstall', \{ version \}, versionScopeOptions\(\)\)/, '卸载走远端 core 代理')
  assert.match(page, /version: versionValue \|\| 'auto'/, '远端启动项保存选中的版本')
  assert.match(page, /launchWslWorkdirFieldEl\.hidden = !wsl/, 'SSH 的项目目录不会生效，这一栏只留给 WSL')
  assert.doesNotMatch(page, /kind === 'ssh' \? '项目目录（选填）'/, 'SSH 启动项不再显示项目目录')
  assert.match(page, /launchWslLocationFieldsEl\.hidden = !remote/)
  assert.match(page, /if \(launchBackendIsRemote\(\)\) setLaunchBackend\('local'\)/, '选择本机目录时切回本机')
  assert.match(page, /launch-tag launch-tag-wsl/, '启动项卡片上有 WSL 标签')
  assert.match(page, /post\('\/api\/wsl\/path'/, 'WSL 目录选择要走 wslpath 转换接口')
})

test('常规设置里不再重复 WSL 默认值：发行版 / 用户目录都在连接里选', () => {
  assert.doesNotMatch(page, /id="wslDefaultDistro"/)
  assert.doesNotMatch(page, /id="wslDefaultHome"/)
  assert.doesNotMatch(page, /id="wslDshCommand"/)
  assert.match(page, /WSL 的默认值不再单独占一块设置/)
})

test('远端启动项不接环境：切到 WSL / SSH 藏起环境下拉，远端那条保存路径不带 environment', () => {
  // Profile 目录在远端（WSL / SSH 主机），启动器写不进插件清单也装不了依赖，所以远端启动项没有环境可选
  const backend = at('function setLaunchBackend')
  const body = page.slice(backend, page.indexOf('\n    }\n', backend))
  assert.match(body, /document\.getElementById\('launchEnvironmentField'\)\.hidden = remote/, '切到远端藏起环境下拉，切回本机再露出来')
  const submit = at('launchFormEl.onsubmit = async')
  const remoteBranch = page.slice(page.indexOf('if (remote) {', submit), page.indexOf('\n      const guided = !editingLaunchId', submit))
  assert.match(remoteBranch, /backend: launchBackendKind\(\)/, '这一段是远端的保存路径')
  assert.doesNotMatch(remoteBranch, /environment/, '远端保存不带环境')
})

test('连接来自状态推送；新建 WSL 连接时才按需拉发行版列表', () => {
  assert.match(page, /connections: Array\.isArray\(data\.connections\)/, '/api/state 自带连接列表')
  const ensure = page.indexOf('async function ensureWslInfo')
  assert.ok(ensure >= 0, '页面里要有 ensureWslInfo')
  assert.match(page.slice(ensure, ensure + 1200), /getJson\('\/api\/wsl'\)/)
  assert.match(page, /async function paintConnectionWslDistros\(selected = ''\)[\s\S]{0,300}?await ensureWslInfo\(\)/, '连接对话框才拉发行版列表')
  assert.doesNotMatch(page, /wslInfoLoaded/, '发行版列表不做跨会话缓存，靠服务端 10 秒缓存控成本')
})

test('远端配置可以直接删除：请求走 /api/remote/profile/remove', () => {
  assert.match(page, /const canRemove = !pickerBusy && \(row\.wsl \|\| Boolean\(row\.pack\) && row\.pack\?\.removable !== false\)/, '远端行也允许删除')
  assert.match(page, /post\('\/api\/remote\/profile\/remove', \{ connectionId: connection\.id, home: parsed\.home, profile \}\)/)
  assert.match(page, /删除\{kind\}「\{name\}」里的配置「\{profile\}」？/, '删除确认要说清是哪个连接里的哪一份')
  assert.match(page, /for \(const key of \[\.\.\.pickerWslProfileCache\.keys\(\)\]\)/, '删完清掉这份 Profile 的插件摘要缓存')
})

test('连接的 Linux 用户属于连接，不属于启动项', () => {
  assert.match(page, /id="connectionWslUser"/)
  assert.match(page, /body\.wslUser = connectionWslUserEl\.value\.trim\(\)/, '保存连接时带用户')
  assert.match(page, /launchWslUserFieldEl\.hidden = true/, '启动项不再显示用户字段')
  assert.match(page, /user: connection\?\.wslUser \|\| pickerWslUser\(\)/, 'WSL 打开目录按连接用户展开 ~')
  assert.match(page, /pickWslDirectory\(connection\.wslDistro, pickHomeWslHomeEl\.value, connection\.wslUser \|\| ''\)/, '添加目录按连接用户转换路径')
  assert.match(page, /connectionId=\$\{encodeURIComponent\(connection\.id\)\}&home=/, 'Profile 详情按连接 + 目录请求')
})

test('连接可以测试 / 编辑 / 删除，选择窗行尾也能编辑', () => {
  assert.match(page, /post\('\/api\/connections\/test', body\)/)
  assert.match(page, /post\('\/api\/connections\/remove', \{ id: connection\.id \}\)/)
  assert.match(page, /data-project-edit="\$\{escapeHtml\(row\.connection\.id\)\}"/, '连接行的铅笔打开项目编辑')
  assert.match(page, /void openConnectionDialog\(connection\)/)
  assert.match(page, /id="connectionDelete"/, '编辑连接时能删除')
  assert.match(page, /id="connectionKindTabs"/)
  assert.match(page, /id="projectDevice"/, '创建项目里能选设备')
  assert.match(page, /ADD_REMOTE_DEVICE/, '设备下拉里有添加远程设备')
})

test('目录下拉底部能创建项目：名称 + 设备 + 源文件夹', () => {
  assert.match(page, /id="pickerCreateProject"/)
  assert.match(page, /id="projectDialog"/)
  assert.match(page, /id="projectName"/)
  assert.match(page, /id="projectDevice"/)
  assert.match(page, /id="projectFolder"/)
  assert.match(page, /id="projectCreate"/)
  assert.match(page, /ADD_REMOTE_DEVICE/, '设备下拉里能添加远程设备')
  assert.match(page, /if \(!connection && !folder\)[\s\S]{0,160}?先选择源文件夹。/, '本机项目必须选目录')
  assert.match(page, /backend: connection\.kind, connectionId: connection\.id/, '远端项目带连接')
  assert.match(page, /dshHome: folder/, '本机项目把源文件夹作为 dsh 目录')
})

test('WSL 和本机一样有版本类型与兼容性检查', () => {
  assert.doesNotMatch(page, /launchChannelFieldEl\.hidden = wsl/)
  assert.match(page, /launchChannelFieldEl\.hidden = !autoVersion/, '自动版本时 WSL 也显示版本类型')
  assert.match(page, /launchUpdateChannelHintEl\.hidden = !autoVersion/)
  assert.doesNotMatch(page, /launchCheckCompatibilityEl\.hidden = versionTargetIsWsl\(\)/, '兼容性检查对 WSL 也开放')
  assert.match(page, /updateChannel: draftLaunchChannel\(\)/, 'WSL 保存也带版本类型')
  assert.match(page, /const scope = \{ launchId: '', home: target\.home \}/)
  assert.match(page, /scope\.wslUser = draftWslUserValue\(\)/)
  assert.match(page, /versionScopeState\?\.channelPlans\?\.\[channel\]/, '自动选版本读远端 state 的通道计划')
})

test('引导里的用户目录列表：本机 + 连接，WSL / SSH 都能直接建 Profile / 目录', () => {
  assert.match(page, /id="launchGuideDirTrigger"/)
  assert.match(page, /id="launchGuideDirPanel"/)
  assert.doesNotMatch(page, /id="launchGuideBackendTabs"/, '运行位置不再用分段按钮')
  assert.doesNotMatch(page, /id="launchGuideWslDistro"/, '发行版由连接决定，不再单独选')
  assert.match(page, /id="launchGuideWslHome"/, '会话隔离仍然能填远端用户目录')
  assert.match(page, /function setLaunchGuideDevice\(/)
  assert.match(page, /async function prepareGuidedLaunchRemote\(/)
  assert.match(page, /getJson\('\/api\/state', \{ home: key, launchId: '' \}\)/)
  assert.match(page, /post\('\/api\/profiles\/create', \{ profile: name \}, \{ home: key, launchId: '' \}\)/)
  assert.match(page, /post\('\/api\/profiles\/copy', \{ profile: name, source: copy\.profile, sourceHome \}, \{ home: key, launchId: '' \}\)/)
  assert.match(page, /launchIsolationFieldEl\.hidden = !creating/, '隔离方式不再因为远端整块藏掉')
  assert.match(page, /launchBackendIsRemote\(\)[\s\S]{0,300}?launchGuideBackend !== 'local'/, '引导里的设备参与后端判定')
})

test('连接弹窗用紧凑分段按钮，引导里的用户目录列表走应用内选择器', () => {
  assert.match(css, /\.connection-kind-tabs button\[aria-selected="true"\], \.connection-auth-tabs button\[aria-selected="true"\]/)
  assert.match(css, /\.connection-kind-tabs, \.connection-auth-tabs \{ display: inline-flex;/)
  assert.match(page, /id="launchGuideDirTrigger"/, '用户目录下拉是应用内富选择器')
})

test('WSL 发行版也走应用内下拉，不弹系统原生菜单', () => {
  assert.match(page, /id="launchGuideDirTrigger"/, '用户目录下拉是应用内富选择器')
  assert.doesNotMatch(page, /#connectionSshImport, #connectionWslDistro/, 'SSH 导入有自己的富选择面板，不再走通用 ui-select')
})

test('创建项目的设备下拉显示机器名、路径和在线绿点', () => {
  assert.match(page, /id="projectDeviceTrigger"/)
  assert.match(page, /id="projectDevicePanel"/)
  assert.match(page, /id="projectDevice" hidden/)
  assert.match(page, /projectDeviceStatusMark/)
  assert.match(page, /const host = runtime\.hostname[\s\S]{0,100}?const user = runtime\.osUser|runtime\.osUser/, '设备名优先用握手识别到的机器名 + 用户')
  assert.match(page, /projectDevicePath/)
  assert.match(css, /\.project-device-dot\.is-online/)
  assert.match(css, /\.project-device-option-text small/)
})

test('SSH config 导入是带搜索的富下拉：别名 + 用户@主机:端口', () => {
  assert.match(page, /id="connectionSshImportTrigger"/)
  assert.match(page, /id="connectionSshImportPanel"/)
  assert.match(page, /id="connectionSshImportSearch"/)
  assert.match(page, /id="connectionSshImportList"/)
  assert.match(page, /id="connectionSshImport" hidden/, '原生 select 只留作保存用的值源')
  assert.match(page, /搜索 SSH 配置别名/)
  assert.match(page, /lucide-chevron-down/)
  assert.match(page, /lucide-server/, '每个别名前有服务器图标')
  assert.match(page, /let connectionSshAliases = \[\]/)
  assert.match(page, /function paintSshImportList\(\)/)
  assert.match(page, /data-ssh-alias=/)
  assert.match(page, /\[item\.username, item\.host\]\.filter\(Boolean\)\.join\('@'\)/, '副标题是 user@host:port')
  assert.match(css, /\.connection-import-panel \{[\s\S]{0,200}?position: fixed/)
  assert.match(css, /\.connection-import-option\.is-selected \{[^}]*background: var\(--accent-soft\)/)
  assert.doesNotMatch(page, /connectionSshImportSearchEl\?\.focus\(\)/, '展开时不自动聚焦搜索框')
  assert.match(css, /#connectionSshImportSearch:focus-visible[\s\S]{0,80}?outline: none/, '聚焦不画高亮框')
})

test('目录栏不单独标注远程连接：就绪的连接只用绿点表示', () => {
  assert.match(page, /id="profilePickHomeCaption"/)
  assert.match(page, /profilePickHomeCaptionEl\.textContent = t\(homeCaption\)/, '挑启动环境时叫「环境」，复制 Profile 时叫「用户目录」')
  assert.doesNotMatch(page, /profile-pick-group/, '不再有「远程连接」分组标题')
  assert.match(page, /online: connectionRuntime\[connection\.id\]\?\.status === 'online'/, '连接就绪状态来自运行时')
  assert.match(page, /profile-pick-online-dot/, '就绪的远端行只加一个绿点')
  assert.match(page, /还没有其他环境/, '没有其它环境时用通用空状态')
  assert.match(css, /#profilePickHomes \{ display: flex; flex-direction: column;/, '空状态要能撑满列表高度')
  assert.match(css, /\.profile-pick-empty \{[^}]*place-content: center;/, '空状态居中')
  assert.match(css, /\.profile-pick-row\.is-selected \{[^}]*box-shadow: inset 0 0 0 1px var\(--accent-dim\)/, '选中行用细描边，不用左侧色条')
})

test('所有浏览目录按钮都是文件夹图标，不再写「浏览…」', () => {
  for (const id of ['pickDir', 'projectFolderBrowse', 'connectionSshKeyBrowse', 'pickLaunchWslWorkdir', 'pickHomeLocalBrowse', 'pickHomeWslBrowse']) {
    assert.match(page, new RegExp(`class="ghost browse-btn" id="${id}"[^>]*aria-label="浏览…"[^>]*><svg[^>]*><use href="/icons.svg#lucide-folder"/>`), `${id} 要换成文件夹图标`)
  }
  assert.doesNotMatch(page, />浏览…<\/button>/, '不再有文字版浏览按钮')
  assert.match(css, /\.ghost\.browse-btn \{[\s\S]{0,200}?width: var\(--control-height\)/, '图标按钮和输入框同高')
  assert.match(css, /#launchDialog \.control-row \.ghost\.browse-btn \{[\s\S]{0,120}?height: 38px/, '启动项弹窗里跟随 38px 控件')
})

test('选择窗的切换 / 增删动效：方向推入、删除淡出、新增高亮，且遵守减动效', () => {
  assert.match(css, /@keyframes profile-pick-refresh-right/)
  assert.match(css, /@keyframes profile-pick-refresh-left/)
  assert.match(css, /@keyframes profile-pick-row-out/)
  assert.match(css, /@keyframes profile-pick-row-new/)
  assert.match(css, /\.profile-pick-row\.is-removing \{ animation: profile-pick-row-out/)
  assert.match(css, /\.profile-pick-row\.is-new \{ animation: profile-pick-row-new/)
  assert.match(css, /html\.reduce-motion \.profile-pick-row\.is-removing/)
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{[\s\S]{0,300}?\.profile-pick-row\.is-new \{ animation: none; \}/)
  assert.match(page, /async function fadePickerRowOut\(row\)/)
  assert.match(page, /pickerNewRow = `home:\$\{added\}`/, '新增目录高亮')
  assert.match(page, /pickerNewRow = `profile:\$\{data\.createdProfile\}`/, '新建 Profile 高亮')
})

test('SSH 连接的配置行标注 SSH，不写成 WSL', () => {
  assert.match(page, /wsl: true, ssh: connection\.kind === 'ssh'/, '远端 Profile 要记住连接类型')
  assert.match(page, /row\.ssh \? 'SSH 里的配置' : 'WSL 里的配置'/, 'SSH 连接不能显示「WSL 里的配置」')
})

test('复制档不选设备：目标环境跟着来源三级菜单走', () => {
  assert.match(page, /function guideTargetIsSsh\(/)
  assert.match(page, /if \(copy\) \{[\s\S]{0,500}?key = copy\.home/, '复制目标目录来自来源')
  assert.match(page, /launchSourceMode === 'copy' && earlyCopy && \(parseSshHomeKey\(earlyCopy\.home\) \|\| parseWslHomeKey\(earlyCopy\.home\)\)/, '来源是远端时走远端建 Profile')
  assert.match(page, /connectionHomeKey\(connection, guideRemoteHomeValue\(\)\)/, 'WSL / SSH 都按连接 home 键定位远端目录')
})

test('WSL Profile 摘要：晚回来的旧请求不能把别的 Profile 的插件写进右栏', () => {
  const start = at('async function loadPickerWslProfile()')
  const body = page.slice(start, page.indexOf('\n  }\n', start))
  assert.match(body, /const token = \+\+pickerWslProfileToken/, '每次请求换号')
  assert.match(body, /const profile = pickerProfile/, '请求前先记下要读的是哪个 Profile')
  assert.match(body, /if \(token !== pickerWslProfileToken \|\| home !== pickerHome \|\| profile !== pickerProfile\) return\n\s*pickerWslProfileInfo = info/,
    '只有选中的还是这一项才落到右栏')
})

test('WSL / 更新按钮的英文文案：词条齐全，状态 tooltip 走 t()', () => {
  const en = readEnSource()
  for (const key of ['选择一个发行版…', 'WSL 里的 Profile', '这个 Profile 还没初始化', '更新外壳', '更新外壳到 {latest}', '更新核心', '更新核心到 {latest}', '更新']) {
    assert.ok(en.includes(`  ${JSON.stringify(key)}: `), `EN 缺 ${key}`)
  }
  assert.doesNotMatch(page, /`更新(外壳|核心)到 \$\{latest\}`/, '更新按钮的 title 不能绕过 t()')
  assert.match(page, /escapeHtml\(t\(info\.error \|\| '这个配置还没初始化'\)\)/, '远端返回的「还没初始化」也要翻译')
  const applyStart = at('function applyLang()')
  assert.match(page.slice(applyStart, page.indexOf('\n    }\n', applyStart)), /paintSelfPill\(\)/, '切语言后按状态重画更新按钮的 tooltip')
})
