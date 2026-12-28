import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import { isolateUserHome } from './isolated-home.mjs'

const folder = mkdtempSync(join(tmpdir(), 'dsh-theme-font-'))
const appDir = isolateUserHome(folder)
process.env.DSH_VERSIONS_DATA = join(folder, 'data')
const {
  DEFAULTS,
  THEME_PRESETS,
  FONT_PRESETS,
  FONT_SCALES,
  MASCOT_STYLES,
  DEFAULT_MASCOT_STYLE,
  safeTheme,
  safeThemePreset,
  safeFontPreset,
  safeFontScale,
  safeMascotStyle,
  safeLaunchPresets,
  saveSettings,
  loadSettings,
  loadSettingsSync,
} = await import('../src/settings.js')
let startedServer = null
test.after(async () => {
  await startedServer?.stopAll?.()
  rmSync(folder, { recursive: true, force: true })
})

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const themeCss = read('../src/public/theme.css')
const launcherCss = read('../src/public/launcher.css')
const indexHtml = read('../src/public/index.html')
const bootJs = read('../src/public/launcher-boot.js')
const bootingHtml = read('../src/public/booting.html')
const tabWindowHtml = read('../src/public/tab-window.html')
const waterJs = read('../src/public/water.js')

const REQUIRED_SEMANTIC_TOKENS = [
  '--bg', '--bg-subtle', '--card', '--card-elevated', '--card-hover',
  '--line', '--line-strong', '--text', '--muted',
  '--accent', '--accent-hover', '--accent-soft', '--accent-dim', '--accent-ring', '--accent-fg',
  '--chrome-strip', '--settings-nav-bg', '--switch-off',
  '--surface-glass', '--shadow-sm', '--shadow-md', '--shadow-lg',
  '--water-top', '--water-mid', '--water-deep', '--water-foam',
]

function parseCssBlock(css, selectorNeedle) {
  const index = css.indexOf(selectorNeedle)
  assert.ok(index >= 0, `未找到选择器：${selectorNeedle}`)
  const open = css.indexOf('{', index)
  const close = css.indexOf('}', open)
  assert.ok(open > index && close > open, `选择器块未闭合：${selectorNeedle}`)
  const body = css.slice(open + 1, close)
  const vars = {}
  for (const match of body.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    vars[match[1]] = match[2].trim()
  }
  return vars
}

function hexToRgb(hex) {
  const clean = hex.replace('#', '')
  const full = clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean
  return [0, 2, 4].map((offset) => parseInt(full.slice(offset, offset + 2), 16))
}

function relativeLuminance([r, g, b]) {
  const lin = [r, g, b].map((c) => {
    const s = c / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2]
}

function contrastRatio(hexA, hexB) {
  const l1 = relativeLuminance(hexToRgb(hexA))
  const l2 = relativeLuminance(hexToRgb(hexB))
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
}

test('settings.js：导出 6 套主题、4 套字体、3 档字号预设及校验器，并兼容保留 safeTheme', async () => {
  assert.deepEqual([...THEME_PRESETS], ['ocean', 'graphite', 'sakura', 'forest', 'amber', 'violet'])
  assert.deepEqual([...FONT_PRESETS], ['system', 'editorial', 'rounded', 'mono'])
  assert.deepEqual([...FONT_SCALES], ['compact', 'default', 'comfortable'])
  assert.deepEqual([...MASCOT_STYLES], ['classic', 'big-fish', 'whale', 'sakura-cat', 'kitsune', 'cyber-fish', 'amber-daisy', 'star-cat', 'snow-dragon'])
  assert.equal(DEFAULT_MASCOT_STYLE, 'classic')
  assert.equal(Object.isFrozen(THEME_PRESETS), true)
  assert.equal(Object.isFrozen(FONT_PRESETS), true)
  assert.equal(Object.isFrozen(FONT_SCALES), true)
  assert.equal(Object.isFrozen(MASCOT_STYLES), true)

  assert.equal(DEFAULTS.theme, 'system')
  assert.equal(DEFAULTS.themePreset, 'ocean')
  assert.equal(DEFAULTS.fontPreset, 'system')
  assert.equal(DEFAULTS.fontScale, 'default')
  assert.equal(DEFAULTS.mascotStyle, 'classic')

  assert.equal(safeTheme('light'), 'light')
  assert.equal(safeTheme('dark'), 'dark')
  assert.equal(safeTheme('system'), 'system')
  assert.equal(safeTheme('invalid'), 'system')

  for (const preset of THEME_PRESETS) {
    assert.equal(safeThemePreset(preset), preset)
    assert.equal(safeThemePreset(`  ${preset.toUpperCase()}  `), preset)
  }
  for (const dirty of ['', null, undefined, 'neon', 42, {}]) {
    assert.equal(safeThemePreset(dirty), 'ocean')
    assert.equal(safeFontPreset(dirty), 'system')
    assert.equal(safeFontScale(dirty), 'default')
    assert.equal(safeMascotStyle(dirty), 'classic')
  }
  for (const font of FONT_PRESETS) assert.equal(safeFontPreset(` ${font.toUpperCase()} `), font)
  for (const scale of FONT_SCALES) assert.equal(safeFontScale(` ${scale.toUpperCase()} `), scale)
  for (const mascot of MASCOT_STYLES) assert.equal(safeMascotStyle(` ${mascot.toUpperCase()} `), mascot)

  const saved = await saveSettings({ theme: 'dark', themePreset: 'sakura', fontPreset: 'editorial', fontScale: 'comfortable', mascotStyle: 'kitsune' })
  assert.equal(saved.theme, 'dark')
  assert.equal(saved.themePreset, 'sakura')
  assert.equal(saved.fontPreset, 'editorial')
  assert.equal(saved.fontScale, 'comfortable')
  assert.equal(saved.mascotStyle, 'kitsune')

  const loaded = await loadSettings()
  assert.equal(loaded.themePreset, 'sakura')
  assert.equal(loaded.fontPreset, 'editorial')
  assert.equal(loaded.fontScale, 'comfortable')
  assert.equal(loaded.mascotStyle, 'kitsune')
  assert.equal(loadSettingsSync().themePreset, 'sakura')
  assert.equal(loadSettingsSync().mascotStyle, 'kitsune')

  // 磁盘上写入历史脏值时，loadSettings / loadSettingsSync 自动回退合法默认值
  writeFileSync(join(appDir, 'settings.json'), JSON.stringify({
    theme: 'bogus',
    themePreset: 'cyberpunk',
    fontPreset: 'comic-sans',
    fontScale: 'giant',
    mascotStyle: 'unknown-pet',
  }))
  const sanitized = await loadSettings()
  assert.equal(sanitized.theme, 'system')
  assert.equal(sanitized.themePreset, 'ocean')
  assert.equal(sanitized.fontPreset, 'system')
  assert.equal(sanitized.fontScale, 'default')
  assert.equal(sanitized.mascotStyle, 'classic')
  assert.equal(loadSettingsSync().themePreset, 'ocean')
  assert.equal(loadSettingsSync().mascotStyle, 'classic')
})

test('settings.js：远端启动项保留合法 environmentId，本机项和坏值不透传', () => {
  const validId = 'env-1234abcd'
  const presets = safeLaunchPresets([
    { id: '1111111111111111', name: 'SSH 远端', version: 'auto', profile: 'web', backend: 'ssh', connectionId: 'aaaaaaaaaaaaaaaa', environmentId: validId },
    { id: '2222222222222222', name: '本机项', version: 'auto', profile: 'web', environmentId: validId },
    { id: '3333333333333333', name: 'WSL 坏值', version: 'auto', profile: 'web', backend: 'wsl', wslDistro: 'Ubuntu', environmentId: '../evil' },
  ])
  assert.equal(presets.find((p) => p.id === '1111111111111111')?.environmentId, validId)
  assert.equal(presets.find((p) => p.id === '2222222222222222')?.environmentId, undefined)
  assert.equal(presets.find((p) => p.id === '3333333333333333')?.environmentId, undefined)
})

test('theme.css：6 套主题 × 明暗模式令牌完备且满足 WCAG 对比度基线', () => {
  for (const preset of THEME_PRESETS) {
    const lightVars = parseCssBlock(themeCss, `html[data-theme-preset="${preset}"]`)
    const darkVars = parseCssBlock(themeCss, `html[data-color-scheme="dark"][data-theme-preset="${preset}"]`)

    for (const [mode, vars] of [['light', lightVars], ['dark', darkVars]]) {
      for (const token of REQUIRED_SEMANTIC_TOKENS) {
        assert.ok(vars[token], `${preset} (${mode}) 缺少语义令牌 ${token}`)
      }
      const textOnCard = contrastRatio(vars['--text'], vars['--card'])
      const textOnBg = contrastRatio(vars['--text'], vars['--bg'])
      const mutedOnCard = contrastRatio(vars['--muted'], vars['--card'])
      const accentContrast = contrastRatio(vars['--accent-fg'], vars['--accent'])

      assert.ok(textOnCard >= 7.0, `${preset} (${mode}) 正文/卡片对比度不足：${textOnCard.toFixed(2)}`)
      assert.ok(textOnBg >= 7.0, `${preset} (${mode}) 正文/背景对比度不足：${textOnBg.toFixed(2)}`)
      assert.ok(mutedOnCard >= 4.5, `${preset} (${mode}) 次要文字对比度不足：${mutedOnCard.toFixed(2)}`)
      assert.ok(accentContrast >= 4.5, `${preset} (${mode}) 强调色按钮前景对比度不足：${accentContrast.toFixed(2)}`)
    }
  }
})

test('theme.css & launcher.css：4 套字体栈、3 档字号比例、语义令牌和组件样式完备', () => {
  for (const font of FONT_PRESETS) {
    const vars = parseCssBlock(themeCss, `html[data-font-preset="${font}"]`)
    assert.ok(vars['--font-sans'], `${font} 应定义 --font-sans`)
    assert.ok(vars['--font-display'], `${font} 应定义 --font-display`)
    assert.ok(vars['--font-mono'], `${font} 应定义 --font-mono`)
  }
  assert.equal(parseCssBlock(themeCss, 'html[data-font-scale="compact"]')['--font-scale'], '0.93')
  assert.equal(parseCssBlock(themeCss, 'html[data-font-scale="default"]')['--font-scale'], '1')
  assert.equal(parseCssBlock(themeCss, 'html[data-font-scale="comfortable"]')['--font-scale'], '1.07')

  assert.match(launcherCss, /body\s*\{[^}]*font-family:\s*var\(--font-sans\)/, 'body 应消费 --font-sans')
  assert.match(launcherCss, /body\s*\{[^}]*font-size:\s*calc\(15px \* var\(--font-scale\)\)/, 'body 字号应随 --font-scale 缩放')
  assert.match(launcherCss, /#log\s*\{[^}]*font-family:\s*var\(--font-mono\)/, '日志区应消费 --font-mono')

  // 非 :root 定义中不再残留硬编码深海蓝主题色，确保其他 5 套主题不会混入蓝色按钮/边框
  const afterRoot = launcherCss.slice(launcherCss.indexOf('}') + 1)
  for (const legacyHex of ['#3b6fe0', '#b9ccf0', '#cbdaf7', '#3462cb', '#c3d3ee', '#c7d8f7']) {
    assert.equal(afterRoot.includes(legacyHex), false, `launcher.css 主体不应再硬编码旧蓝调色值 ${legacyHex}`)
  }

  for (const selector of [
    '.palette-grid', '.palette-card', '.font-grid', '.font-card', '.font-card-head', '.font-scale-seg',
    '.choice-check', '.mascot-grid', '.mascot-card', '.mascot-thumb', '.mascot-hidden-hint',
    '.env-device-bar', '.env-remote-banner', '.conn-quick-actions',
  ]) {
    assert.ok(launcherCss.includes(selector), `launcher.css 应提供 ${selector} 样式`)
  }
  assert.equal(/content:\s*['"]✓['"]/.test(launcherCss), false, 'launcher.css 不应再用易受字体影响的文本对勾 ✓')
  const checkBadges = indexHtml.match(/class="choice-check"/g) || []
  assert.equal(checkBadges.length, 22, '外观页 3 模式 + 6 色彩 + 4 字体 + 9 看板娘卡片均应使用矢量 .choice-check')
  assert.equal((indexHtml.match(/class="font-card-head"/g) || []).length, 4, '字体卡标题行应并排容纳 .choice-check 避让样例文本')
})

test('index.html：引入 motion.css、提供完整外观控件并在首帧无闪烁恢复缓存预设', () => {
  const themeLinkIdx = indexHtml.indexOf('/theme.css')
  const motionLinkIdx = indexHtml.indexOf('/motion.css')
  assert.ok(themeLinkIdx > 0 && motionLinkIdx > themeLinkIdx, 'index.html 应在 theme.css 之后引入 /motion.css')

  for (const preset of THEME_PRESETS) {
    assert.match(indexHtml, new RegExp(`name="themePreset"\\s+value="${preset}"`), `外观页应包含 ${preset} 主题单选项`)
  }
  for (const font of FONT_PRESETS) {
    assert.match(indexHtml, new RegExp(`name="fontPreset"\\s+value="${font}"`), `外观页应包含 ${font} 字体单选项`)
  }
  for (const scale of FONT_SCALES) {
    assert.match(indexHtml, new RegExp(`name="fontScale"\\s+value="${scale}"`), `外观页应包含 ${scale} 字号密度单选项`)
  }
  for (const mascot of MASCOT_STYLES) {
    assert.match(indexHtml, new RegExp(`name="mascotStyle"\\s+value="${mascot}"`), `外观页应包含 ${mascot} 看板娘样式单选项`)
  }
  for (const asset of [
    '/mascot/head-v8.webp', '/mascot/head-v9.webp',
    '/mascot/style-big-fish.webp', '/mascot/style-whale.webp', '/mascot/style-sakura-cat.webp',
    '/mascot/style-kitsune.webp', '/mascot/style-cyber-fish.webp',
    '/mascot/style-amber-daisy.svg', '/mascot/style-star-cat.svg', '/mascot/style-snow-dragon.svg',
  ]) {
    assert.ok(indexHtml.includes(asset), `看板娘卡片应引用缩略图资源 ${asset}`)
  }
  assert.match(indexHtml, /DSHMotion[\s\S]{0,120}withThemeTransition/, '主题与字体切换应通过可选 DSHMotion.withThemeTransition 包裹')

  // 在模拟 DOM 中执行 <head> 首屏引导脚本，验证未替换占位符时从 localStorage 立即恢复且无闪烁
  const headScript = indexHtml.match(/<head>[\s\S]*?<script>([\s\S]*?)<\/script>/)?.[1]
  assert.ok(headScript, '应找到 index.html 头部引导脚本')
  const store = new Map([
    ['dsh-x-theme-preset', 'forest'],
    ['dsh-x-font-preset', 'editorial'],
    ['dsh-x-font-scale', 'comfortable'],
    ['dsh-x-mascot-style', 'sakura-cat'],
  ])
  const classes = new Set()
  const root = {
    dataset: {
      theme: 'system',
      themePreset: '__APP_THEME_PRESET__',
      fontPreset: '__APP_FONT_PRESET__',
      fontScale: '__APP_FONT_SCALE__',
      mascotStyle: '__APP_MASCOT_STYLE__',
      panelTransparency: '30',
      reduceMotion: 'false',
      hideBackground: 'true',
      hideBigFish: 'false',
    },
    style: { setProperty() {} },
    classList: { toggle: (name, on) => (on ? classes.add(name) : classes.delete(name)) },
  }
  const ctx = vm.createContext({
    document: { documentElement: root },
    matchMedia: () => ({ matches: true, addEventListener() {} }),
    localStorage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)) },
    window: {},
  })
  ctx.window = ctx
  vm.runInContext(headScript, ctx)

  assert.equal(root.dataset.colorScheme, 'dark')
  assert.equal(root.dataset.themePreset, 'forest')
  assert.equal(root.dataset.fontPreset, 'editorial')
  assert.equal(root.dataset.fontScale, 'comfortable')
  assert.equal(root.dataset.mascotStyle, 'sakura-cat')

  // 切换接口会立即写回 dataset 与 localStorage，并兜底过滤非法值
  ctx.setLauncherThemePreset('violet')
  ctx.setLauncherFontPreset('mono')
  ctx.setLauncherFontScale('compact')
  ctx.setLauncherMascotStyle('cyber-fish')
  assert.equal(root.dataset.themePreset, 'violet')
  assert.equal(store.get('dsh-x-theme-preset'), 'violet')
  assert.equal(root.dataset.fontPreset, 'mono')
  assert.equal(store.get('dsh-x-font-preset'), 'mono')
  assert.equal(root.dataset.fontScale, 'compact')
  assert.equal(store.get('dsh-x-font-scale'), 'compact')
  assert.equal(root.dataset.mascotStyle, 'cyber-fish')
  assert.equal(store.get('dsh-x-mascot-style'), 'cyber-fish')
  assert.equal(ctx.setLauncherThemePreset('bad-value'), 'violet', '非法值优先回退最近缓存的合法值')
  assert.equal(ctx.setLauncherMascotStyle('bad-pet'), 'cyber-fish', '非法看板娘值优先回退最近缓存的合法值')
})

test('launcher-boot.js / booting.html / tab-window.html / water.js：跨窗口缓存与动态配色同步', () => {
  // 1. launcher-boot.js 独立恢复缓存预设
  const bootStore = new Map([
    ['dsh-x-theme-preset', 'amber'],
    ['dsh-x-font-preset', 'rounded'],
    ['dsh-x-font-scale', 'compact'],
    ['dsh-x-mascot-style', 'whale'],
  ])
  const bootRoot = {
    dataset: { lang: 'zh', reduceMotion: 'true' },
    classList: { add() {}, remove() {}, contains: () => false },
  }
  const bootCtx = vm.createContext({
    document: {
      documentElement: bootRoot,
      getElementById: (id) => (id === 'launcherBoot' ? { hidden: true, classList: { add() {} } } : { textContent: '' }),
      querySelectorAll: () => [],
      addEventListener() {},
    },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    MutationObserver: class { observe() {} disconnect() {} },
    localStorage: { getItem: (k) => bootStore.get(k) ?? null },
    setTimeout,
    clearTimeout,
  })
  vm.runInContext(bootJs, bootCtx)
  assert.equal(bootRoot.dataset.themePreset, 'amber')
  assert.equal(bootRoot.dataset.fontPreset, 'rounded')
  assert.equal(bootRoot.dataset.fontScale, 'compact')
  assert.equal(bootRoot.dataset.mascotStyle, 'whale')

  // 2. booting.html 首屏脚本恢复缓存
  const bootingHead = bootingHtml.match(/<head>[\s\S]*?<script>([\s\S]*?)<\/script>/)?.[1]
  assert.ok(bootingHead)
  const bootingRoot = { dataset: { theme: 'light', themePreset: '__APP_THEME_PRESET__', fontPreset: '__APP_FONT_PRESET__', fontScale: '__APP_FONT_SCALE__' } }
  vm.runInContext(bootingHead, vm.createContext({
    document: { documentElement: bootingRoot },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    localStorage: { getItem: (k) => ({ 'dsh-x-theme-preset': 'sakura', 'dsh-x-font-preset': 'mono', 'dsh-x-font-scale': 'comfortable' }[k] ?? null) },
  }))
  assert.equal(bootingRoot.dataset.colorScheme, 'light')
  assert.equal(bootingRoot.dataset.themePreset, 'sakura')
  assert.equal(bootingRoot.dataset.fontPreset, 'mono')
  assert.equal(bootingRoot.dataset.fontScale, 'comfortable')

  // 3. tab-window.html 首屏恢复缓存并响应跨窗口 storage 事件
  const tabHead = tabWindowHtml.match(/<head>[\s\S]*?<script>([\s\S]*?)<\/script>/)?.[1]
  assert.ok(tabHead)
  const tabStore = new Map([
    ['dsh-x-theme', 'dark'],
    ['dsh-x-theme-preset', 'graphite'],
    ['dsh-x-font-preset', 'editorial'],
    ['dsh-x-font-scale', 'compact'],
  ])
  const tabRoot = { dataset: {} }
  let storageHandler = null
  const tabCtx = vm.createContext({
    document: { documentElement: tabRoot },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    localStorage: { getItem: (k) => tabStore.get(k) ?? null },
    window: { addEventListener: (name, fn) => { if (name === 'storage') storageHandler = fn } },
  })
  vm.runInContext(tabHead, tabCtx)
  assert.equal(tabRoot.dataset.colorScheme, 'dark')
  assert.equal(tabRoot.dataset.themePreset, 'graphite')
  assert.equal(tabRoot.dataset.fontPreset, 'editorial')
  assert.equal(tabRoot.dataset.fontScale, 'compact')

  tabStore.set('dsh-x-theme-preset', 'violet')
  storageHandler?.({ key: 'dsh-x-theme-preset' })
  assert.equal(tabRoot.dataset.themePreset, 'violet')

  // 4. water.js 动态读取 CSS 水面令牌并监听主题属性变更
  for (const token of ['--water-top', '--water-mid', '--water-deep', '--water-foam']) {
    assert.ok(waterJs.includes(token), `water.js 应动态读取 ${token}`)
  }
  assert.match(waterJs, /data-theme-preset/, 'water.js 应监听 data-theme-preset 变化以实时重绘水面配色')
})

test('server.js：/api/settings、/api/state 与首页占位符完整往返 mascotStyle', async () => {
  process.env.PORT = String(await new Promise((resolve) => {
    const probe = createServer().listen(0, '127.0.0.1', () => {
      const port = probe.address().port
      probe.close(() => resolve(port))
    })
  }))
  startedServer = await import('../src/server.js')
  const origin = await startedServer.startServer()

  const initial = await (await fetch(`${origin}/api/settings`)).json()
  assert.equal(initial.mascotStyle, 'classic', '默认返回经典大肥鱼')

  const saveRes = await fetch(`${origin}/api/settings`, {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ mascotStyle: 'sakura-cat' }),
  })
  assert.equal(saveRes.status, 200)
  assert.equal((await saveRes.json()).mascotStyle, 'sakura-cat')

  const stateRes = await (await fetch(`${origin}/api/state`)).json()
  assert.equal(stateRes.appearance?.mascotStyle, 'sakura-cat', '/api/state 外观快照应带 mascotStyle')

  const exchange = await fetch(startedServer.managerUrlWithToken(), { redirect: 'manual' })
  const cookie = String(exchange.headers.get('set-cookie') || '').split(';')[0]
  const pageHtml = await (await fetch(origin, { headers: { cookie } })).text()
  assert.match(pageHtml, /data-mascot-style="sakura-cat"/, '首页 HTML 应替换 __APP_MASCOT_STYLE__ 为当前样式')
  assert.doesNotMatch(pageHtml, /__APP_MASCOT_STYLE__/, '首页 HTML 不应残留占位符')

  // 脏值回退默认 classic，不报错也不污染 settings.json
  const dirtyRes = await fetch(`${origin}/api/settings`, {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ mascotStyle: 'not-a-mascot' }),
  })
  assert.equal(dirtyRes.status, 200)
  assert.equal((await dirtyRes.json()).mascotStyle, 'classic')
})

test('launcher.css & theme.css：内部标签悬停使用不透明底色且外扩圆角与主体无接缝', () => {
  // 1. .internal-tab 不再保留 1px 透明边框（否则 absolute 伪元素相对 padding-box 偏移 1px 并裁掉切线）
  const tabRule = launcherCss.match(/\.internal-tab\s*\{[^}]+\}/)?.[0] || ''
  assert.match(tabRule, /\bborder:\s*0\b/, '.internal-tab 应为 border: 0，避免 border-box 与 padding-box 错位')
  assert.doesNotMatch(tabRule, /border:\s*1px solid transparent/, '.internal-tab 不应保留 1px 透明边框')

  // 2. 外扩圆角贴底且向内探入 1px，左右各自用原位路径（无 scaleX(-1) 变换层误差）
  assert.match(
    launcherCss,
    /\.internal-tab::before,\s*\.internal-tab::after\s*\{[^}]*bottom:\s*0;[^}]*width:\s*calc\(var\(--tab-flare\)\s*\+\s*1px\)/,
    '外扩圆角应贴底并向内延伸 1px 防止高 DPI 子像素裂隙',
  )
  assert.match(launcherCss, /\.internal-tab::before\s*\{[^}]*clip-path:\s*path\("M12 0A12 12 0 0 1 0 12L13 12L13 0Z"\)/)
  assert.match(launcherCss, /\.internal-tab::after\s*\{[^}]*clip-path:\s*path\("M0 0L1 0A12 12 0 0 0 13 12L0 12Z"\)/)

  // 3. 悬停优先使用 --tab-hover，且暗色基座/石墨主题预混为不透明色，避免半透明 rgba 在搭接处叠出双竖线
  assert.match(launcherCss, /\.internal-tab:hover\s*\{[^}]*background:\s*var\(--tab-hover,\s*var\(--accent-soft\)\)/)
  const darkBase = parseCssBlock(themeCss, 'html[data-color-scheme="dark"],')
  assert.match(
    darkBase['--tab-hover'] || '',
    /^color-mix\(in srgb,\s*var\(--accent\)\s+\d+%,\s*var\(--chrome-strip\)\)$/,
    '暗色基座应把 --tab-hover 预混到不透明的 --chrome-strip 上',
  )
  const darkGraphite = parseCssBlock(themeCss, 'html[data-color-scheme="dark"][data-theme-preset="graphite"]')
  assert.match(
    darkGraphite['--tab-hover'] || '',
    /^color-mix\(in srgb,\s*var\(--accent\)\s+\d+%,\s*var\(--chrome-strip\)\)$/,
    '暗色石墨主题也应使用不透明预混的 --tab-hover',
  )
  // 浅色 6 套主题直接回退的 --accent-soft 必须都是不透明色值（非 rgba）
  for (const preset of THEME_PRESETS) {
    const lightVars = parseCssBlock(themeCss, `html[data-theme-preset="${preset}"]`)
    assert.match(lightVars['--accent-soft'] || '', /^#[0-9a-f]{3,6}$/i, `${preset} 浅色 --accent-soft 应为不透明 hex`)
  }
})
