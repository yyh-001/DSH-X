import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { readEnSource } from './helpers/frontend-source.mjs'
import { fileURLToPath } from 'node:url'

const html = readFileSync(fileURLToPath(new URL('../src/public/index.html', import.meta.url)), 'utf8')
const css = readFileSync(fileURLToPath(new URL('../src/public/launcher.css', import.meta.url)), 'utf8')
const start = readFileSync(fileURLToPath(new URL('../src/start.js', import.meta.url)), 'utf8')
const shellMain = readFileSync(fileURLToPath(new URL('../shell/main.mjs', import.meta.url)), 'utf8')
const shellAutoUpdate = readFileSync(fileURLToPath(new URL('../shell/auto-update.mjs', import.meta.url)), 'utf8')

// dsh 是第三方插件的宿主：新版本可能让插件失效（插件市场就出过），所以升级必须先确认。
const RISK = '升级会停掉 dsh 再安装新版本。插件可能不兼容而失效、甚至页面打不开；旧版本会保留，随时可切回。'

test('启动时不再自动弹更新弹窗', () => {
  // 页面不再读 /api/pending：那个接口是「启动时先问一句」的老路
  assert.ok(!html.includes("/api/pending'"), '页面不该再去读 /api/pending')
  assert.match(html, /let askBlocking = false/, '弹窗没打开时不该拦着启动')
  assert.match(html, /function showAsk\(update\) \{[\s\S]{0,40}?askBlocking = true/, '弹窗打开时才置位')
  // 启动器那一侧也不再带着 ?ask 打开页面、不再预查更新
  assert.ok(!start.includes('?ask=update'), '启动时不该带 ?ask 打开页面')
  assert.ok(!start.includes('pendingUpdate'), '启动时不该预查有没有更新')
})

test('首页的更新按钮只弹确认，不直接升级', () => {
  assert.match(
    html,
    /updateEl\.onclick = \(\) => \{[\s\S]{0,400}?showAsk\(\{ dsh: \{ current: selected\(\) \|\| latest, latest \} \}\)/,
    '更新按钮打开确认弹窗',
  )
  assert.ok(!/updateEl\.onclick = async/.test(html), '更新按钮不该再直接跑升级')
  // 真正的升级动作挪进弹窗，由确认按钮触发
  assert.match(html, /async function updateToLatest\(latest\)/)
  assert.match(html, /await updateToLatest\(update\.dsh\.latest\)/)
})

test('dsh 升级确认里写明了风险', () => {
  assert.ok(html.includes(`'${RISK}'`), '风险说明要作为 dsh 那一行的提示传进去')
  assert.ok(readEnSource().includes('"Upgrading stops dsh and installs the new version.'), '英文界面要有对应文案')
  assert.match(css, /\.ask-risk \{/, '风险块要有自己的样式')
  assert.match(html, /t\('更新到 \{latest\}', \{ latest: update\.dsh\.latest \}\)/, '按钮文案用「更新到 x」')
})

test('更新内容拉取期间显示转圈', () => {
  // 读取 release notes 要走网络，空白或一行静态文字看着像卡死
  assert.match(html, /notesSpinner\.className = 'ask-notes-spinner'/, '加载态要有转圈元素')
  assert.match(html, /className = 'ask-notes-loading'/, '转圈和文字排成一行')
  assert.match(html, /notes\.append\(notesLoading\)/, '加载行先摆进更新内容块')
  assert.match(html, /\.then\(\(data\) => renderNotes\(notes, data\)\)/, '内容回来就整块替换')
  assert.match(css, /\.ask-notes-spinner \{[^}]*animation: spin/, '转圈复用 spin 关键帧')
  assert.match(css, /html\.reduce-motion \.ask-notes-spinner \{ animation: none; \}/, '减动效时停转')
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{ \.ask-notes-spinner \{ animation: none; \} \}/, '系统减动效时停转')
})

test('启动器自更新仍然点按钮才弹', () => {
  assert.match(html, /selfUpdateEl\.onclick = \(\) => \{[\s\S]{0,500}?showAsk\(\{[\s\S]{0,300}?dsh: null,[\s\S]{0,300}?shell:/)
})

test('外壳自更新走 electron-updater，核心仍走 npm', () => {
  // 外壳：检查/下载/安装三个接口 + 弹窗里单独一行
  assert.match(html, /post\('\/api\/shell-update\/check'\)/, '关于页检查外壳更新')
  assert.match(html, /async function startShellUpdate\(btn\)/, '外壳更新有独立的下载/安装流程')
  assert.match(html, /post\('\/api\/shell-update\/download'\)/)
  assert.match(html, /post\('\/api\/shell-update\/install'\)/)
  assert.match(html, /t\('DSH-X 外壳'\)/, '弹窗里外壳和核心分开显示')
  assert.match(html, /t\('DSH-X 核心'\)/, '核心那一行不再叫「启动器」')
  // 核心：npm 的 app-download/app-apply 还在
  assert.match(html, /post\('\/api\/self\/app-download'\)/)
  assert.match(html, /post\('\/api\/self\/app-apply'\)/)
  assert.match(html, /本次只更新核心（约 12 MB 的 npm 包）/, '核心更新只换核心，不换外壳')
  // 主进程里的 updater 通过 host 暴露，SSE 事件名是 shellUpdate
  assert.match(html, /addEventListener\('shellUpdate'/)
})

test('升级正在运行的实例后要收掉「正在安装」', () => {
  // wasLive 分支启动完直接 return：漏掉 action 清理，首页会一直停在安装态、按钮全锁死
  assert.match(
    html,
    /if \(wasLive\) \{[\s\S]{0,400}?await startVersion\(latest[\s\S]{0,300}?action = ''\r?\n\s*render\(\)\r?\n\s*return/,
    '启动完返回前要先清掉 action 并重绘',
  )
})

test('自动更新只下载，安装留给用户', () => {
  // 自动下载的是 DSH-X 外壳/核心，不是 dsh 版本；装不装、什么时候重启由用户点首页「更新」决定
  const tick = shellAutoUpdate.match(/async function autoUpdateTick\(\)[\s\S]*?\n  \}/)
  assert.ok(tick, 'autoUpdateTick 还在 shell/auto-update.mjs')
  assert.match(tick[0], /api\/self\/app-download/, '核心更新照常自动下载')
  assert.doesNotMatch(tick[0], /app-apply/, '自动路径不应用核心更新')
  assert.doesNotMatch(shellMain, /maybeInstallShellUpdate/, '没有自动安装外壳的路径')
  assert.doesNotMatch(shellAutoUpdate, /maybeInstallShellUpdate/, '自动更新模块没有自动安装外壳的路径')
  assert.match(shellAutoUpdate, /snapshot\.status === 'ready'\) notifyUpdateReady/, '外壳下完只提醒，不自动安装')
  assert.match(shellMain, /updater\.subscribe\(\(snapshot\) => autoUpdate\.handleShellUpdateSnapshot\(snapshot\)\)/, '外壳把 updater 推送交给自动更新控制器')
})

test('左上角更新提示只露图标：状态和版本放 title，不往按钮里写文字', () => {
  assert.match(html, /id="selfUpdate"[^>]*><svg[^>]*><use href="\/icons\.svg#lucide-download"/, '按钮里是下载图标')
  assert.doesNotMatch(html, /id="selfUpdate"[^>]*data-i18n="更新"/, '不能挂文字 i18n，否则切语言会把图标擦掉')
  assert.match(html, /selfUpdateEl\.dataset\.state = state/, '状态写到 data-state')
  assert.doesNotMatch(html, /selfUpdateEl\.textContent =/, '不再改按钮文字')
  assert.match(css, /\.self-update\[data-state="ready"\]::after/, '下载完用右上角小点提示')
  assert.match(css, /\.self-update\[data-state="downloading"\] svg \{ animation/, '下载中图标呼吸')
  assert.match(css, /html\.reduce-motion \.self-update\[data-state="downloading"\] svg \{ animation: none; \}/, '减动效时停止呼吸')
})

test('更新按钮跟字标垂直居中，入场只淡入不位移', () => {
  const boot = readFileSync(fileURLToPath(new URL('../src/public/launcher-boot.css', import.meta.url)), 'utf8')
  assert.match(css, /\.brand-block \{ display: flex; align-items: center;/, '字标和更新按钮按中线对齐')
  assert.match(boot, /\.brand-block \.self-update \{ animation: launcher-module-fade-in/, '按钮只淡入')
  assert.doesNotMatch(boot, /\.brand-block \.self-update[^}]*launcher-module-in/, '不再跟着版本号一起上滑')
  assert.match(boot, /@keyframes launcher-module-fade-in/, '淡入关键帧存在')
})

test('更新确认弹窗固定尺寸，版本说明长短不再改变卡片大小', () => {
  assert.match(css, /#ask \.ask-card \{[^}]*height: 560px/, '弹窗高度要固定')
  assert.match(css, /\.ask-items \{[^}]*overflow-y: auto/, '正文在卡片内滚动，不能把弹窗撑长')
})

test('外壳与核心同时有更新时只提示外壳安装包，不再同时显示核心更新', () => {
  const server = readFileSync(fileURLToPath(new URL('../src/server.js', import.meta.url)), 'utf8')
  const selfUpdateService = readFileSync(fileURLToPath(new URL('../src/services/self-update.js', import.meta.url)), 'utf8')
  const packCore = readFileSync(fileURLToPath(new URL('../scripts/pack-core.mjs', import.meta.url)), 'utf8')
  const pack = readFileSync(fileURLToPath(new URL('../scripts/pack.mjs', import.meta.url)), 'utf8')
  assert.match(server, /resolveSelfUpdate\(\{ refresh, shellUpdate: host\.shellUpdate \|\| null \}\)/, '/api/self 走统一的 resolveSelfUpdate 协调决策')
  assert.match(selfUpdateService, /SHELL_ACTIVE_STATUSES = new Set\(\['available', 'downloading', 'ready', 'manual'\]\)/, '识别外壳激活状态')
  assert.match(selfUpdateService, /if \(shellHasUpdate\) \{[\s\S]{0,180}?reason: 'shell'/, '外壳有更新时不再同时报核心更新')
  assert.match(selfUpdateService, /if \(release\.shell && isNewer\(release\.shell, shellVersion\)\)/, '核心元数据 dshX.shell 高于当前外壳时禁止核心通道抢跑')
  assert.match(packCore, /dshX:\s*\{[\s\S]{0,120}?electron[\s\S]{0,80}?\.\.\.\(shell \? \{ shell \} : \{\}\)/, '核心 npm 包写入配套外壳版本 dshX.shell')
  assert.match(pack, /dshX: \{ electron: ELECTRON_VERSION, shell: SHELL_PKG\.version \}/, '内置核心阶段写入配套外壳版本 dshX.shell')
  assert.match(html, /const shell = await post\('\/api\/shell-update\/check'\)[\s\S]{0,120}?const data = await getJson\('\/api\/self\?refresh=1'\)/, '关于页检查更新先查外壳、再查 /api/self')
  assert.match(html, /if \(update\.self && !shell\)/, '弹窗里只要存在外壳更新行就不再叠核心更新行')
  assert.match(html, /showAsk\(\{ dsh: null, shell: shellState, self: null \}\)/, '关于页检查出外壳更新时只传 shell，不叠 self')
  assert.match(html, /安装包已内置最新核心/, '外壳更新文案明确告知已内置最新核心')
  assert.match(html, /通过镜像下载 \{latest\}/, '外壳直连失败时提供国内镜像回退下载按钮')
  assert.match(shellAutoUpdate, /updaterState\?\.status === 'checking' \|\| isShellUpdateActive\(updaterState\)/, '自动更新在外壳检查中或有外壳更新时让路')
})

test('新版软件更新弹窗：默认自动下载、状态胶囊与跳过/稍后/立即重启底栏布局', () => {
  assert.match(html, /id="askTitle"[^>]*data-i18n="软件更新"/, '弹窗标题为「软件更新」')
  assert.match(html, /id="askSubtitle"[^>]*data-i18n="发现新版本可用"/, '弹窗带副标题「发现新版本可用」')
  assert.match(html, /id="askStatus"/, '底部具备状态胶囊容器')
  assert.match(html, /id="askSkip"[^>]*data-i18n="跳过此版本"/, '左侧提供「跳过此版本」按钮')
  assert.match(html, /id="askLater"[^>]*data-i18n="稍后"/, '右侧提供「稍后」按钮')
  assert.match(html, /setAskStatus\('ready', t\('下载完成！准备安装。'\)\)/, '下载就绪态显示「下载完成！准备安装。」')
  assert.match(html, /setRestartButtonLabel\([^,]+, t\('立即重启'\)\)/, '下载就绪态主按钮显示「立即重启」')
  assert.match(css, /\.ask-status-banner\[data-status="ready"\]/, '就绪状态胶囊具备独立绿勾样式')
  assert.match(css, /\.ask-actions \.ask-skip-btn \{[^}]*margin-right: auto/, '跳过此版本固定在底栏最左侧')
})
