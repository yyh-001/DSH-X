import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { parsePnpmProgress } from '../src/registry.js'

const html = readFileSync(fileURLToPath(new URL('../src/public/index.html', import.meta.url)), 'utf8')
const server = readFileSync(fileURLToPath(new URL('../src/server.js', import.meta.url)), 'utf8')
const pluginsRoute = readFileSync(fileURLToPath(new URL('../src/routes/plugins.js', import.meta.url)), 'utf8')
const envPage = readFileSync(fileURLToPath(new URL('../src/public/environments-page.js', import.meta.url)), 'utf8')
/** 页面里的一段：从 from 到 to（不含）。 */
const slice = (source, from, to) => {
  const start = source.indexOf(from)
  assert.ok(start >= 0, `找不到起点：${from}`)
  const end = source.indexOf(to, start)
  assert.ok(end > start, `找不到终点：${to}`)
  return source.slice(start, end)
}

// 插件更新：查的是 registry 上真实的最新版，升级复用 addPlugin（装和升同一条路）。
// 这几条钉的都是「容易在重构里悄悄丢掉的意图」，不是实现细节。

test('更新检查跳过官方组件，且不盲信 dist-tags 的最新', () => {
  assert.match(pluginsRoute, /path:\s*'\/api\/plugins\/updates'/, '查更新有独立接口')
  assert.match(server, /plugins\.filter\(\(plugin\) => !plugin\.official\)/, '官方组件（@deepseek-ai/*）不参与更新检查')
  assert.match(server, /const \{ versions, tags \} = await listPackage\(plugin\.name\)/, '走 registry 的版本列表')
  // 插件多是预发布版，dist-tags.latest 可能指向更旧的稳定版，必须按版本号比
  assert.match(server, /cmpVer\(parseVer\(latest\), parseVer\(plugin\.version\)\)/, '按版本号判断有没有更新')
})

test('装完回读磁盘确认版本真的换了，失败要说清', () => {
  assert.match(server, /async function updatePlugin\(name, \{ latest = '', profile = PROFILE_NAME \} = \{\}\)/)
  assert.match(server, /await addPlugin\(await pluginCommandVersion\(profile\), `\$\{name\}@\$\{target\}`, \{ profile \}\)/, '升级复用 addPlugin，并定向到目标 profile')
  assert.match(server, /const after = listPlugins\(profileDirOf\(profile\)\)\.plugins\.find/, '装完回读同一 profile 清单')
  assert.match(server, /不是 \$\{target\}（看终端日志/, '版本没换要报出来，而不是看成成功')
  assert.match(server, /pluginUpdateCache\.at = 0/, '更新完让下次检查重新拉')
})

test('全部更新逐个来：单个失败不影响其它，最后如实汇总', () => {
  assert.match(server, /async function updateAllPlugins\(profile = PROFILE_NAME\)/)
  assert.match(server, /failed\.push\(\{ name, error:/, '失败的插件要记下来')
  assert.match(server, /return \{ checked: names\.length, done, failed \}/)
})

test('更新入口：配置页不再更新插件；每个插件行自带「升级」图标按钮，按插件单独升到最新', () => {
  // 插件清单属于实例：配置页只管开关和数据（设计：配置只保留数据和插件设置）。检查更新、逐个「更新到 x」、
  // 「更新 N 个」/ 分组更新都不在配置页；实例页给非本地第三方插件行各自放「升级」图标，按 name 单独升级
  assert.ok(!/id="pluginCheckUpdates"/.test(html), '不再有单独的「检查更新」按钮')
  assert.ok(!/id="pluginUpdateAll"/.test(html), '不再有单独的「全部更新」按钮')
  assert.ok(!/id="pluginRefresh"/.test(html), '插件页顶部的刷新按钮也撤了')
  assert.doesNotMatch(html, /data-pack-check-updates|class="plugin-update"|data-update=/, '配置详情里没有检查更新、逐个更新的按钮')
  assert.doesNotMatch(html, /\/api\/plugins\/updates?['?`]/, '配置页不调插件的查更新 / 更新接口')
  assert.doesNotMatch(html, /\/api\/packs\/update|data-pack-update|data-group-update/, '没有「更新 N 个」和分组更新，也不调整合包更新接口')
  assert.doesNotMatch(server, /url\.pathname === '\/api\/packs\/update'/, '服务端的整合包更新接口也撤了')
  const bar = slice(html, '<div class="plugin-actions" id="environmentPluginActions">', '</div>')
  const upgrade = slice(bar, 'id="environmentUpgrade"', '</button>')
  assert.match(upgrade, /<use [^>]*#lucide-/)
  assert.equal(upgrade.slice(upgrade.indexOf('>') + 1).replace(/<[^>]+>/g, '').trim(), '', '批量升级按钮只显示图标')
  assert.match(envPage, /el\.upgrade\.hidden = !plugins\.some\(.*plugin\.versionEditable/, '有可编辑版本的插件就显示批量升级按钮，无需先检查更新')
  assert.match(bar, /id="environmentCheckPluginUpdates"[^>]*title="检查更新"[\s\S]*?#lucide-refresh-cw/, '右上角有刷新图标检查更新')
  const instanceRow = slice(envPage, '  function pluginRow(', '  function paintUpstream(')
  assert.match(instanceRow, /hasUpdate \? `<button class="plugin-update" type="button" data-upgrade-plugin="\$\{escapeHtml\(plugin\.name\)\}"[\s\S]*?t\('更新到 \{latest\}', \{ latest: updateInfo\.latest \}\)/, '只有有更新时才在插件行展示「更新到 x」按钮')
  assert.match(envPage, /el\.plugins\.querySelectorAll\('\[data-upgrade-plugin\]'\)[\s\S]*?post\('\/api\/environments\/plugins\/upgrade', \{ id: env\.id, name \}\)/, '按当前行插件名发升级请求')
  assert.match(envPage, /el\.upgrade\.onclick = \(\) => \{[\s\S]*?post\('\/api\/environments\/plugins\/upgrade', \{ id: env\.id \}\)/, '保留右上角批量升级入口')
  // 升级成功静默刷新列表不弹窗，失败才把错误列出来
  assert.match(envPage, /if \(failed\) notify\('', t\('升级结果'\), failed\)/)
  assert.doesNotMatch(envPage, /notify\(done \|\|/)
})

test('插件装/升级的进度：认得出 pnpm 的输出，也认百分比', () => {
  const state = { resolved: 0, reused: 0, downloaded: 0, added: 0, total: 0 }
  // 「要装多少个」只是给了分母，等 Progress 行再出进度
  assert.equal(parsePnpmProgress('Packages: +123', state), null)
  assert.equal(state.total, 123, '分母要记住')
  // 还在解析依赖图：没有确定的分母，交给页面用饱和曲线
  assert.deepEqual(parsePnpmProgress('Progress: resolved 5, reused 0, downloaded 0, added 0', state), { phase: 'resolve', done: 5 })
  // 开始写 node_modules：用「要装多少个」当分母，是真比例
  assert.deepEqual(
    parsePnpmProgress('Progress: resolved 123, reused 40, downloaded 3, added 12', state),
    { phase: 'download', done: 12, total: 123 },
  )
  assert.deepEqual(
    parsePnpmProgress('Progress: resolved 123, reused 40, downloaded 3, added 123, done', state),
    { phase: 'download', done: 123, total: 123 },
  )
  // 无关的输出（含 npm 那套的行）不能被误认，否则进度条会乱跳
  assert.equal(parsePnpmProgress('Done in 5.2s', state), null)
  assert.equal(parsePnpmProgress('http fetch GET 200 https://registry/x/-/y.tgz', state), null)
})

test('插件进度事件：配置页没有行内进度了，只给配置备份回退时的依赖重装画进度条', () => {
  assert.doesNotMatch(html, /class="plugin-row-progress"|function setPluginProgress\(/, '插件行不再有更新进度')
  assert.match(html, /if \(data\?\.kind === 'plugin'\) \{\s*pluginProgress = !data \|\| data\.phase === 'idle' \? null : data\s*paintBackupProgress\(\)/)
  assert.match(html, /const progress = pluginProgress && pluginProgress\.profile === backupProfile \? pluginProgress : null/, '只画正在回退的那个配置的进度')
})

test('服务端在插件操作期间发进度，结束时收掉', () => {
  assert.match(server, /function emitPluginProgress\(state\) \{/, '有专门的发进度函数')
  assert.match(server, /\{ \.\.\.state, kind: 'plugin', name: pluginProgressName, profile: pluginProgressProfile \}/, '事件要带 kind、插件名和 profile')
  assert.match(server, /const progress = parsePnpmProgress\(text, progressState\)/, 'runPluginCommand 里解析 pnpm 输出')
  assert.match(server, /pluginProgressName = pkg\s*\n\s*pluginProgressProfile = profile\s*\n\s*emitPluginProgress\(\{ phase: 'resolve' \}\)/, '开始时就绑定插件名与 profile')
  assert.match(server, /emitPluginProgress\(null\)/, '结束时收掉（成功失败都要收）')
})

test('插件行：配置页和实例页的第三方插件都用拨动开关；实例页再带「移除」和按需「更新到 x」', () => {
  const profileRow = slice(html, 'function pluginRowHtml(', 'function bindPluginRowEvents(')
  assert.match(profileRow, /<input type="checkbox" data-plugin=/, '配置页的插件行是开关')
  assert.doesNotMatch(profileRow, /plugin-update|plugin-remove|data-update|data-remove/, '配置页的插件行没有更新、卸载按钮')
  const instanceRow = slice(envPage, '  function pluginRow(', '  function paintUpstream(')
  assert.match(instanceRow, /<input type="checkbox" data-toggle-plugin="\$\{escapeHtml\(plugin\.name\)\}"/, '实例页的插件行使用拨动开关')
  assert.match(instanceRow, /plugin\.official \? '' : `<button class="ghost icon-btn" type="button" data-remove-plugin="\$\{escapeHtml\(plugin\.name\)\}"/, '第三方插件带「移除」，官方组件没有')
})

test('实例页插件 / MCP / 技能开关：切换时就地保留 DOM 播完动效，不立刻重绘打断过渡，且样式不闪暗', async () => {
  const css = readFileSync(fileURLToPath(new URL('../src/public/launcher.css', import.meta.url)), 'utf8')
  const mcpSkills = readFileSync(fileURLToPath(new URL('../src/public/mcp-skills-page.js', import.meta.url)), 'utf8')

  // 1. CSS：切换中不因 :disabled 闪暗，卡片禁用淡入淡出和按压弹性反馈齐全
  assert.match(css, /\.plugin-row input:disabled:not\(\.is-switching\)\s*\{[^}]*opacity:\s*0\.4/, '切换中的开关不应被 :disabled 降暗')
  assert.match(css, /\.plugin-installed-card \.plugin-market-icon\s*\{[^}]*transition:[^}]*opacity[^}]*filter/, '插件卡片图标应平滑过渡禁用态')
  assert.match(css, /\.plugin-installed-card input\[type="checkbox"\]:checked:active:not\(:disabled\)::after/, '紧凑卡片开关具备按压弹性反馈')

  // 2. MCP 与技能开关：等待动效结束再重绘列表，避免本地 10ms 响应截断滑轨过渡
  assert.match(mcpSkills, /api\/mcp\/toggle[\s\S]{0,160}waitMotion\(\)/, 'MCP 开关应等待过渡完成后再 renderMcp')
  assert.match(mcpSkills, /api\/skills\/toggle[\s\S]{0,160}waitMotion\(\)/, '技能开关应等待过渡完成后再 renderSkills')

  // 3. 实例页插件开关行为验证：点击当帧不重建 innerHTML、就地切 card.off、等动效与请求并行完成后再 load
  const toggleFn = slice(envPage, '  async function togglePluginSwitch(', '  /** 一次只做一件事：')
  const events = []
  let finishMotion = null
  const cardClasses = new Set(['plugin-installed-card'])
  const inputClasses = new Set()
  const attrs = {}
  const otherControl = { disabled: false }
  const input = {
    checked: false,
    disabled: false,
    classList: { add: (c) => inputClasses.add(c), remove: (c) => inputClasses.delete(c) },
    setAttribute: (k, v) => { attrs[k] = String(v) },
    closest: (sel) => (sel === '.plugin-installed-card' ? {
      classList: {
        toggle: (c, force) => { if (force) cardClasses.add(c); else cardClasses.delete(c) },
      },
    } : null),
  }
  const { default: vm } = await import('node:vm')
  const ctx = vm.createContext({
    busy: false,
    environmentState: { busy: false },
    el: { plugins: { querySelectorAll: () => [input, otherControl] } },
    markSwitchPending(control, enabled) {
      control.checked = enabled
      control.disabled = true
      control.classList.add('is-switching')
      control.setAttribute('aria-busy', 'true')
      events.push('markPending')
    },
    switchMotionFinished() {
      events.push('waitMotion')
      return new Promise((resolve) => { finishMotion = resolve })
    },
    async post(path, body) {
      events.push(`post:${path}:${body.name}:${body.enabled}`)
      return { ok: true }
    },
    notify(msg) { events.push(`notify:${msg}`) },
    async load() { events.push('load') },
    Promise,
  })
  vm.runInContext(toggleFn, ctx)

  const pending = ctx.togglePluginSwitch('env-1', 'ds-bot', false, input)
  // 请求虽然立刻完成，但动效还没结束：此时绝不能提前触发 load() 重建列表
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(inputClasses.has('is-switching'), true, '切换中的开关应带 is-switching 保持高亮不闪暗')
  assert.equal(attrs['aria-busy'], 'true')
  assert.equal(cardClasses.has('off'), true, '卡片应立即就地切换 .off 同步播放淡暗过渡')
  assert.equal(otherControl.disabled, true, '同列表其它按钮在请求期间应被锁定')
  assert.equal(events.includes('load'), false, '开关动效完成前不能调用 load() 打断过渡')

  finishMotion()
  await pending
  assert.deepEqual(events, ['markPending', 'post:/api/environments/plugins/toggle:ds-bot:false', 'waitMotion', 'load'])
  assert.equal(ctx.busy, false)
  assert.equal(ctx.environmentState.busy, false)
})
