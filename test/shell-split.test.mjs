import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { coreSetupPage, coreSetupPaintScript } from '../shell/pages.mjs'

const read = (path) => readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url)), 'utf8')

test('外壳不依赖核心模块，核心目录在运行时解析', () => {
  const main = read('shell/main.mjs')
  assert.doesNotMatch(main, /from '\.\.\/platform\.js'/, '外壳不再顶层 import 核心的 platform.js')
  assert.doesNotMatch(main, /from '\.\.\/filemanager\.js'/, '外壳不再顶层 import 核心的 filemanager.js')
  assert.match(main, /DSH_CORE_DIR/, 'CLI 用 DSH_CORE_DIR 指定核心')
  assert.match(main, /core', 'current'/, '安装版优先加载用户目录的 core/current')
  assert.match(main, /DSH_CORE = '1'/, '加载核心前标成打包态')
  assert.match(main, /pathToFileURL\(join\(coreDir, 'server\.js'\)\)/, '动态 import 核心的 server.js')
  assert.match(main, /TRAY_ICON_FILE.*tray\.ico/s, 'Windows 托盘用带圆角的 tray.ico，不用方形 icon.png')
  assert.match(main, /function trayImage\(\)[\s\S]*?if \(IS_WINDOWS\) return source/, 'Windows 托盘把多尺寸 ICO 原样交给 Electron，按 DPI 取帧')
  assert.doesNotMatch(main, /createFromPath\(TRAY_ICON_FILE\)\.resize/, '托盘不再统一缩到 16px：ICO 的 20/24/32 帧会全丢，系统放大就糊')
  assert.match(main, /scaleFactor: 2/, 'mac/Linux 补一档 2x，Retina 菜单栏不糊')
})

test('核心更新换的是用户目录 core/current，不再碰 resources/app', () => {
  const server = read('src/server.js')
  assert.match(server, /join\(APP_DIR, 'core', 'current'\)/)
  assert.match(server, /fileManager\.samePath\(ROOT, activeCore\)/, '已经在 core/current 时走原地替换助手')
  assert.match(server, /writeFileSync\(pending/, '首次换核心写 pending 标记，外壳启动失败可回退')
  assert.doesNotMatch(server, /chmodSync\(script, 0o755\)[\s\S]{0,200}MAC_APP_SWAP_SCRIPT/, '核心更新不再重签 mac 包')
})

test('构建把外壳和核心分成两个 stage，安装包内置 resources/core 且独立 npm 核心包仍可单独组装', () => {
  const pack = read('scripts/pack.mjs')
  assert.match(pack, /shell-stage/)
  assert.match(pack, /core-stage/)
  assert.match(pack, /name: 'dsh-x-core'/, '核心包跨平台，只有一个名字')
  assert.match(pack, /main: 'server\.js'/, '核心 package.json 指向 server.js')
  assert.match(pack, /main: 'shell\/boot\.mjs'/, '薄引导壳 package.json 指向 shell/boot.mjs')
  assert.match(pack, /BOOT_SHELL_FILES/, '外壳 stage 只装薄引导壳文件，桌面主界面随核心热更')
  assert.match(pack, /CORE_SHELL_EXCLUDED_FILES/, '核心 stage 复制可热更桌面壳并排除引导壳专属文件与 updater.mjs')
  assert.match(pack, /--stage-only[\s\S]*?await buildCoreStage\(\)[\s\S]*?--shell-stage-only[\s\S]*?await ensureNode\(\)[\s\S]*?buildCoreStage\(\)[\s\S]*?buildNodeStage\(\)[\s\S]*?buildShellStage\(\)[\s\S]*?buildInstaller\(\)/,
    '纯核心 --stage-only 不下载 Node/pnpm；默认 npm run dist 组装 core-stage + node-stage + shell-stage 并打安装包')
  const builder = read('electron-builder.config.mjs')
  assert.match(builder, /app: 'release\/shell-stage'/)
  assert.match(builder, /extraResources:\s*\[[\s\S]*?from:\s*'release\/core-stage'[\s\S]*?to:\s*'core'/, '安装包内置 release/core-stage 到 resources/core')
  assert.match(builder, /from:\s*'release\/core-stage\/node_modules'[\s\S]*?to:\s*'core\/node_modules'/, '必须单独映射 core-stage/node_modules，避开 electron-builder 默认过滤根目录 node_modules')
  assert.match(builder, /from:\s*'release\/node-stage'[\s\S]*?to:\s*'node'/, '桌面安装包内置 npm/pnpm 兜底工具链到 resources/node')
  assert.match(builder, /from:\s*'release\/node-stage\/node_modules'[\s\S]*?to:\s*'node\/node_modules'/, '必须单独映射 node-stage/node_modules，避开 electron-builder 跳过根目录 node_modules')
  assert.match(builder, /target: 'AppImage'/, 'Linux 出 AppImage')
  assert.match(builder, /minimumSystemVersion: '13\.0'/, 'macOS 最低版本跟 Electron 44（Chromium 152）对齐')
  const core = read('scripts/pack-core.mjs')
  assert.match(core, /release', 'core-stage'/)
  assert.match(core, /main: 'server\.js'/)
  assert.match(core, /'dsh-x-core'/, 'pack-core 默认包名跨平台')
  const common = read('scripts/pack-common.mjs')
  assert.match(common, /filemanager-windows\.js/)
  assert.match(common, /filemanager-mac\.js/)
  assert.match(common, /filemanager-linux\.js/)
})

test('外壳优先离线播种内置核心，本地均不可用时回退从 npm 取兼容版本', () => {
  const main = read('shell/main.mjs')
  const bootstrap = read('shell/core-bootstrap.mjs')
  assert.match(main, /from '\.\/core-seed\.mjs'/, '外壳引入 core-seed.mjs 处理离线播种与版本决策')
  assert.match(main, /bundledCoreDir\(process\.resourcesPath\)/, '安装版内置核心位于 process.resourcesPath/core')
  assert.match(main, /resolvePackagedCore\(/, '打包态核心解析统一走 resolvePackagedCore')
  assert.match(main, /from '\.\/core-bootstrap\.mjs'/)
  assert.match(bootstrap, /from '\.\/core-fetch\.mjs'/)
  assert.match(main, /await setupCore\(\)/, '本地与内置核心均不可用时回退在线下载')
  assert.match(bootstrap, /pickCoreRelease\(metadata, \{[\s\S]*?electron: process\.versions\.electron/, '挑兼容版本，不盲拿 dist-tag 头部')
  assert.match(main, /previousCore: PREVIOUS_CORE/, '换核心前把旧的留一份，起不来能回滚')
  assert.match(bootstrap, /async function setupCore\(\)[\s\S]*?writeFileSync\(join\(appDir, 'core', 'pending'\)[\s\S]*?return activeCore/,
    '在线装好的核心也写 pending：起不来时 recoverCore 才能记下坏版本，不会下载同一版死循环')
  assert.match(bootstrap, /skip: failedCoreVersions\(\)/, '起不来的版本按列表跳过，两个坏版本不会来回转')
  const fetchCore = read('shell/core-fetch.mjs')
  assert.match(fetchCore, /registry\.npmmirror\.com[\s\S]*?registry\.npmjs\.org/, '镜像优先，失败退回官方')
  assert.match(fetchCore, /sha512/, '下载后校验 integrity')
  assert.match(fetchCore, /--strip-components=1/, '解压剥掉 npm tarball 的 package/ 层')
})

test('外壳版本和核心版本分开：shell/package.json + 关于页显示两行', () => {
  const shell = JSON.parse(read('shell/package.json'))
  const root = JSON.parse(read('package.json'))
  assert.ok(shell.version, 'shell/package.json 有外壳版本')
  assert.ok(root.version, '根 package.json 是核心版本')
  const html = read('src/public/index.html')
  assert.match(html, /id="aboutShellVersion"/)
  assert.match(html, /data\.shell\?\.current/, '关于页从 /api/self 回填外壳版本')
  assert.match(html, /DSH-X 核心/, '核心和外壳在更新弹窗里分开显示')
})

test('首启下载页：实时进度与下载源，总大小未知时走不确定态', () => {
  const zh = coreSetupPage('zh')
  for (const id of ['hint', 'track', 'bar', 'detail', 'source']) {
    assert.match(zh, new RegExp(`id="${id}"`), `下载页缺少 #${id}`)
  }
  assert.match(zh, /is-indeterminate/, '总大小未知时进度条要滑动，不能停在 0%')
  assert.match(zh, /html, body \{[^}]*overflow: hidden/, '页面禁止滚动，窗口右侧不能冒出滚动条')
  assert.match(zh, /正在连接下载源/)
  assert.doesNotMatch(zh, /取消/, '首启窗口不放取消按钮')
  const en = coreSetupPage('en')
  assert.match(en, /Contacting the download source/)

  const bootstrap = read('shell/core-bootstrap.mjs')
  assert.match(bootstrap, /width: 480,[\s\S]{0,40}height: 280/, '窗口要放得下整页内容，别靠滚动条')
  assert.match(bootstrap, /paintCoreSetup\(/, '进度统一走节流绘制')
  assert.match(bootstrap, /paintAt/, '每个 chunk 都跨进程执行会让窗口发卡')
  assert.match(bootstrap, /下载源：/, '窗口要显示实际下载源')
  assert.match(bootstrap, /timeoutMs: index === 0 \? 6_000/, '慢镜像 6 秒就换官方源')
  assert.match(bootstrap, /tarballFor\(alternate/, 'tarball 下载失败换源重试')
  assert.match(bootstrap, /await paint\(\{ phase \}, \{ immediate: true \}\)/, '解压前同步画「安装中」')
  assert.match(bootstrap, /const percent = extracting \? 100 :/, '解压时进度条保持满格，别看起来从 0 重来')
  assert.match(bootstrap, /indeterminate: !extracting && !known/, '解压阶段不要切回不确定态')
  assert.match(bootstrap, /setTimeout\(resolve, 80\)/, '解压前留一帧，窗口别停在 100% 就消失')
  assert.match(bootstrap, /1_200 - \(Date\.now\(\) - shownAt\)/, '网快时窗口至少留 1.2 秒，别一闪而过')
  assert.match(read('shell/core-fetch.mjs'), /await onPhase\?\.\('extract'\)/, '解压阶段回调要 await')
})

test('下载窗口注入脚本必须是合法 JS，并能更新进度/来源', () => {
  const nodes = {
    bar: { style: {} },
    track: { classList: { value: null, toggle(name, on) { this.value = [name, on] } } },
    hint: { textContent: '' },
    detail: { textContent: '' },
    source: { textContent: '' },
  }
  const document = { getElementById: (id) => nodes[id] }
  const script = coreSetupPaintScript({ percent: 42, indeterminate: false, hint: '下载中', detail: '1.0 MB / 2.0 MB · 50%', source: '下载源：example.test' })
  // 解析失败会直接抛 SyntaxError（曾因为 bar.style.width = 50% 少引号整段被空 catch 吞掉）
  assert.doesNotThrow(() => new Function('document', script))
  new Function('document', script)(document)
  assert.equal(nodes.bar.style.width, '42%')
  assert.deepEqual(nodes.track.classList.value, ['is-indeterminate', false])
  assert.equal(nodes.hint.textContent, '下载中')
  assert.equal(nodes.detail.textContent, '1.0 MB / 2.0 MB · 50%')
  assert.equal(nodes.source.textContent, '下载源：example.test')
  // 总大小未知：不确定态 + 百分号仍被正确引起来
  const unknown = coreSetupPaintScript({ percent: 0, indeterminate: true, hint: 'h', detail: '已下载 0.5 MB' })
  new Function('document', unknown)(document)
  assert.equal(nodes.bar.style.width, '0%')
  assert.deepEqual(nodes.track.classList.value, ['is-indeterminate', true])
})
