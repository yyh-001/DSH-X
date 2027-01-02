import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

import { copyAppFiles } from '../scripts/pack-common.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const readText = (rel) => readFileSync(join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n')

function sliceBetween(source, startMark, endMark) {
  const start = source.indexOf(startMark)
  assert.ok(start >= 0, `未找到起始标记：${startMark}`)
  const end = source.indexOf(endMark, start)
  assert.ok(end > start, `未找到结束标记：${endMark}`)
  return source.slice(start, end)
}

function createHiddenStateHarness({ readyState = 'complete', hidden = false, rootClasses = [] } = {}) {
  const html = readText('src/public/index.html')
  const code = sliceBetween(
    html,
    '    // 外链功能脚本改用 defer 后',
    '      events.addEventListener(\'log\', (event) => {',
  ) + '\n    }\n'

  const classSet = new Set(rootClasses)
  const docListeners = new Map()
  const observers = []
  const intervals = []
  const applied = []
  const paintedHome = []
  let activeSource = null

  class FakeEventSource {
    constructor(url) {
      this.url = url
      this.listeners = new Map()
      this.closed = false
      activeSource = this
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, [])
      this.listeners.get(type).push(fn)
    }
    emit(type, payload) {
      const data = typeof payload === 'string' ? payload : JSON.stringify(payload)
      for (const fn of this.listeners.get(type) || []) fn({ data })
    }
    close() {
      this.closed = true
    }
  }

  class FakeMutationObserver {
    constructor(callback) {
      this.callback = callback
      this.targets = []
      observers.push(this)
    }
    observe(target, options) {
      this.targets.push({ target, options })
    }
    disconnect() {}
  }

  const documentElement = {
    classList: {
      contains: (name) => classSet.has(name),
      add: (name) => { classSet.add(name) },
      remove: (name) => { classSet.delete(name) },
    },
  }

  const document = {
    readyState,
    hidden,
    documentElement,
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, [])
      docListeners.get(type).push(fn)
    },
    emit(type) {
      for (const fn of docListeners.get(type) || []) fn({ type })
    },
  }

  const context = vm.createContext({
    document,
    window: { addEventListener() {} },
    EventSource: FakeEventSource,
    MutationObserver: FakeMutationObserver,
    setInterval(fn, ms) {
      intervals.push({ fn, ms })
      return intervals.length
    },
    state: { instances: [] },
    pluginProgress: null,
    packProgress: null,
    installProgress: null,
    packHintEl: { textContent: '' },
    paintBackupProgress() {},
    setPackProgress() {},
    describePackProgress: () => '',
    render() {},
    paintLaunchHome() { paintedHome.push(true) },
    applyState(data) { applied.push(data) },
  })
  context.globalThis = context

  vm.runInContext(
    code + '\nglobalThis.__debug = { listenEvents, handleIncomingState, flushPendingHiddenState, isStateRenderHidden, getLatestState: () => latestState, getPending: () => pendingHiddenStateRender };',
    context,
  )
  context.__debug.listenEvents()
  assert.ok(activeSource, 'listenEvents 应创建 EventSource 实例')

  const notifyRootClassMutation = () => {
    for (const obs of observers) {
      if (obs.targets.some((entry) => entry.target === documentElement)) {
        obs.callback([{ type: 'attributes', attributeName: 'class', target: documentElement }], obs)
      }
    }
  }

  return {
    context,
    document,
    documentElement,
    source: activeSource,
    applied,
    paintedHome,
    intervals,
    notifyRootClassMutation,
  }
}

test('background-character.webp：体积大幅缩减、具备合法 WebP 头且 launcher.css 已切换引用', () => {
  const pngPath = join(ROOT, 'src/public/background-character.png')
  const webpPath = join(ROOT, 'src/public/background-character.webp')
  assert.equal(existsSync(pngPath), true, '原 PNG 应保留在仓库中供壁纸导出与回滚')
  assert.equal(existsSync(webpPath), true, '优化后的 background-character.webp 必须存在')

  const pngSize = statSync(pngPath).size
  const webpSize = statSync(webpPath).size
  const header = readFileSync(webpPath).subarray(0, 12)
  assert.equal(header.toString('ascii', 0, 4), 'RIFF', 'WebP 文件应以 RIFF 开头')
  assert.equal(header.toString('ascii', 8, 12), 'WEBP', 'WebP 文件应含 WEBP 标识')
  assert.ok(webpSize < 250 * 1024, `WebP 体积应控制在 250 KiB 以内，实际 ${(webpSize / 1024).toFixed(1)} KiB`)
  assert.ok(webpSize < pngSize * 0.25, `WebP 应比原 PNG 缩减超过 75%（WebP=${webpSize} vs PNG=${pngSize}）`)

  const css = readText('src/public/launcher.css')
  assert.match(css, /\.backdrop-character\s*\{[\s\S]*?url\("\/background-character\.webp"\)/, 'launcher.css 应引用 /background-character.webp')
  assert.doesNotMatch(css, /background-character\.png/, 'launcher.css 不应再引用旧的 background-character.png')
})

test('pack-common.mjs：SKIP_PUBLIC 排除 background-character.png，打包产物只包含 WebP', async () => {
  const packCommon = readText('scripts/pack-common.mjs')
  const match = packCommon.match(/const\s+SKIP_PUBLIC\s*=\s*new\s+Set\(\[([\s\S]*?)\]\)/)
  assert.ok(match, 'scripts/pack-common.mjs 应定义 SKIP_PUBLIC')
  assert.match(match[1], /['"]background-character\.png['"]/, 'SKIP_PUBLIC 应包含 background-character.png')

  const out = mkdtempSync(join(tmpdir(), 'dsh-x-perf-pack-'))
  try {
    await copyAppFiles(out)
    assert.equal(existsSync(join(out, 'public', 'background-character.webp')), true, '打包产物应包含 background-character.webp')
    assert.equal(existsSync(join(out, 'public', 'background-character.png')), false, '打包产物不应包含退役的 background-character.png')
  } finally {
    rmSync(out, { recursive: true, force: true })
  }
})

test('index.html：首屏 7 个共享弹窗脚本与重型子页/水面脚本全部按需懒加载，共享脚本保持严格依赖顺序且延后钩子安全运行', () => {
  const html = readText('src/public/index.html')
  const expectedOrderedCoreLazy = [
    'diagnostics-repair.js',
    'version-manager.js',
    'launch-log-modal.js',
    'connections-remote.js',
    'guided-launch.js',
    'profile-picker.js',
    'env-launch-config.js',
  ]
  const expectedLazy = [
    'mcp-skills-page.js',
    'environments-page.js',
    'versions-page.js',
    'remote-access.js',
    'sessions-page.js',
    'water.js',
  ]

  const coreListStart = html.indexOf('const LAZY_CORE_MODAL_SCRIPTS = [')
  assert.ok(coreListStart > 0, 'index.html 应声明按需有序加载列表 LAZY_CORE_MODAL_SCRIPTS')
  const coreListEnd = html.indexOf(']', coreListStart)
  const coreBlock = html.slice(coreListStart, coreListEnd)

  let lastPos = -1
  for (const file of expectedOrderedCoreLazy) {
    const escaped = file.replaceAll('.', '\\.')
    assert.doesNotMatch(
      html,
      new RegExp(`<script\\b[^>]*\\bsrc="/${escaped}(?:\\?[^"]*)?"`, 'i'),
      `/${file} 不应作为静态 <script> 阻塞首屏解析，应走按需保序懒加载`,
    )
    const idx = coreBlock.indexOf(`/${file}`)
    assert.ok(idx > lastPos, `/${file} 应在 LAZY_CORE_MODAL_SCRIPTS 中严格保持原有加载顺序`)
    lastPos = idx
  }
  assert.match(html, /src="\/idle\.js(?:\?[^"]*)?"\s+defer/, '轻量空闲监控脚本仍随首屏 defer 加载')

  for (const file of expectedLazy) {
    const escaped = file.replaceAll('.', '\\.')
    assert.doesNotMatch(
      html,
      new RegExp(`<script\\b[^>]*\\bsrc="/${escaped}(?:\\?[^"]*)?"`, 'i'),
      `/${file} 不应作为静态 <script> 在首屏主页加载，应走按需懒加载`,
    )
    assert.match(
      html,
      new RegExp(`['"]/${escaped}(?:\\?[^'"]*)?['"]`),
      `LAZY_SUBPAGE_SCRIPTS 应声明 /${file}`,
    )
  }

  // 模拟 DOMContentLoaded 前（readyState === 'loading'）提前收到 SSE 与 state，验证占位与回放机制
  const h = createHiddenStateHarness({ readyState: 'loading', hidden: false })
  assert.equal(typeof h.context.versionTargetIsWsl, 'function')
  assert.equal(h.context.versionTargetIsWsl(), false)
  assert.deepEqual(Array.from(h.context.diagnosisIssueRows({})), [])

  h.source.emit('connection', { connectionId: 'c1', status: 'preparing' })
  h.source.emit('remoteAccess', { enabled: true })
  h.source.emit('state', { seq: 1, instances: [] })
  assert.equal(h.applied.length, 1, '可见状态下仍会立即应用首份 state')

  // 模拟延后脚本执行完毕并挂载真实导出
  const replayedPrepares = []
  const replayedRemote = []
  h.context.handlePrepareUpdate = (payload) => replayedPrepares.push(structuredClone(payload))
  h.context.remoteAccessUi = { applyStatus: (payload) => replayedRemote.push(structuredClone(payload)) }

  h.document.readyState = 'interactive'
  h.document.emit('DOMContentLoaded')
  assert.deepEqual(replayedPrepares, [{ connectionId: 'c1', status: 'preparing' }], 'DOMContentLoaded 后应回放提前到达的 connection 事件')
  assert.deepEqual(replayedRemote, [{ enabled: true }], 'DOMContentLoaded 后应回放提前到达的 remoteAccess 事件')
  assert.equal(h.applied.length, 2, 'DOMContentLoaded 后应使用完整加载后的模块补同步一次最新 state')
  assert.equal(h.applied[1].seq, 1)

  // DOMContentLoaded 之后在 remote-access.js 尚未懒加载前到达的 remoteAccess SSE 事件也要缓存并在脚本加载后回放
  h.context.remoteAccessUi = null
  h.source.emit('remoteAccess', { enabled: true, tunnel: 'connected' })
  h.context.remoteAccessUi = { applyStatus: (payload) => replayedRemote.push(structuredClone(payload)) }
  h.context.flushPendingRemoteAccessStatus()
  assert.deepEqual(replayedRemote[1], { enabled: true, tunnel: 'connected' }, '懒加载完成时应回放期间收到的 remoteAccess 状态')
})

function createLazyLoaderHarness({ readyState = 'complete' } = {}) {
  const html = readText('src/public/index.html')
  const lazyBlock = sliceBetween(
    html,
    '    // ---- 子页面重型脚本按需懒加载：',
    '    // ---- 面板切换：',
  )
  const paneLoadersLine = html.match(/^\s*const paneLoaders = .+$/m)?.[0]
  assert.ok(paneLoadersLine, 'index.html 应声明 paneLoaders')
  const syncRemoteBlock = sliceBetween(
    html,
    '    function syncRemoteAccessView(',
    '    function setRemoteTab(',
  )
  const envReloadBlock = sliceBetween(
    html,
    '    const lazyEnvironmentReload = async () => {',
    '    // 和服务端 ENVIRONMENT.AUTO_VERSION 同义',
  )

  const injected = []
  const removed = []
  const docListeners = new Map()
  const domById = new Map([
    ['environmentTabActions', { hidden: true }],
    ['environmentPluginActions', { hidden: true }],
    ['environmentPluginCommonActions', { hidden: true }],
    ['environmentMarketActions', { hidden: true }],
    ['envLaunchConfigDialog', { hidden: true }],
  ])

  const document = {
    readyState,
    head: {
      appendChild(el) {
        injected.push(el)
      },
    },
    createElement(tag) {
      const el = {
        tag,
        src: '',
        async: false,
        onload: null,
        onerror: null,
        remove() { removed.push(el) },
      }
      return el
    },
    getElementById(id) {
      return domById.get(id) || null
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, [])
      docListeners.get(type).push(fn)
    },
    emit(type) {
      for (const fn of docListeners.get(type) || []) fn({ type })
    },
  }

  let flushRemoteCalls = 0
  const context = vm.createContext({
    document,
    console: { error() {} },
    loadPlugins() {},
    loadSettings() {},
    logView: { flush() {} },
    currentPane: 'control',
    currentRemoteTab: 'devices',
    launchDialogEl: { hidden: true },
    launchPluginsDialogEl: { hidden: true },
    flushPendingRemoteAccessStatus() { flushRemoteCalls += 1 },
  })
  context.globalThis = context

  vm.runInContext(
    [
      lazyBlock,
      paneLoadersLine,
      syncRemoteBlock,
      envReloadBlock,
      'globalThis.__lazy = { LAZY_SUBPAGE_SCRIPTS, loadScriptOnce, ensureSubpageScript, loadLazyPane, paneLoaders, syncRemoteAccessView, environmentState, setCurrentPane: (p) => { currentPane = p }, setCurrentRemoteTab: (t) => { currentRemoteTab = t }, getFlushRemoteCalls: () => flushRemoteCalls };',
    ].join('\n'),
    context,
  )

  return { context, document, injected, removed, domById, getFlushRemoteCalls: () => flushRemoteCalls }
}

test('loadScriptOnce：并发单飞去重、加载后缓存复用，失败自动清理节点与缓存以支持重试', async () => {
  const h = createLazyLoaderHarness()
  const { loadScriptOnce } = h.context.__lazy

  // 1. 并发请求同一脚本仅注入一次 <script async>
  const p1 = loadScriptOnce('/sessions-page.js?v=test')
  const p2 = loadScriptOnce('/sessions-page.js?v=test')
  assert.equal(p1, p2)
  assert.equal(h.injected.length, 1)
  assert.equal(h.injected[0].async, true)
  assert.equal(h.injected[0].src, '/sessions-page.js?v=test')

  h.injected[0].onload()
  assert.equal(await p1, '/sessions-page.js?v=test')

  // 2. 加载成功后再次调用直接复用已解析 Promise，不重复注入
  assert.equal(await loadScriptOnce('/sessions-page.js?v=test'), '/sessions-page.js?v=test')
  assert.equal(h.injected.length, 1)

  // 3. 加载失败后移除失败节点、清理缓存并支持下次重试成功
  const failP = loadScriptOnce('/remote-access.js?v=test')
  assert.equal(h.injected.length, 2)
  h.injected[1].onerror()
  await assert.rejects(failP, /Failed to load script/)
  assert.equal(h.removed.length, 1)
  assert.equal(h.removed[0], h.injected[1])

  const retryP = loadScriptOnce('/remote-access.js?v=test')
  assert.equal(h.injected.length, 3)
  h.injected[2].onload()
  assert.equal(await retryP, '/remote-access.js?v=test')
})

test('按需子页懒加载：sessions / mcp / skills / environments / remote-access 均在激活时单飞加载并正确回放与转发', async () => {
  const h = createLazyLoaderHarness()
  const { paneLoaders, syncRemoteAccessView, environmentState, setCurrentPane, setCurrentRemoteTab } = h.context.__lazy

  // 1. sessions 面板首次打开按需加载，后续调用同步直达 sessionsUi.load
  let sessLoads = 0
  setCurrentPane('sessions')
  const sessP = paneLoaders.sessions()
  assert.equal(h.injected.length, 1)
  assert.match(h.injected[0].src, /^\/sessions-page\.js\?/)
  h.context.sessionsUi = { load: () => { sessLoads += 1; return 'sync-loaded' } }
  h.injected[0].onload()
  await sessP
  assert.equal(sessLoads, 1)
  assert.equal(paneLoaders.sessions(), 'sync-loaded', '加载后再次进入 sessions 应同步调用 load')
  assert.equal(h.injected.length, 1)

  // 2. remote 面板默认在 devices 页签时不加载 remote-access.js；切到 mobile 页签才按需加载并回放状态
  setCurrentPane('remote')
  setCurrentRemoteTab('devices')
  syncRemoteAccessView('remote', 'devices')
  assert.equal(h.injected.length, 1, '切进远程设备页签不应提前加载 remote-access.js')

  const viewEvents = []
  setCurrentRemoteTab('mobile')
  syncRemoteAccessView('remote', 'mobile')
  await Promise.resolve()
  assert.equal(h.injected.length, 2)
  assert.match(h.injected[1].src, /^\/remote-access\.js\?/)
  h.context.remoteAccessUi = { onViewChange: (pane, tab) => viewEvents.push([pane, tab]) }
  h.injected[1].onload()
  await new Promise((r) => setImmediate(r))
  assert.equal(h.getFlushRemoteCalls(), 1, 'remote-access.js 加载完成后应回放挂起的 SSE 状态')
  assert.deepEqual(viewEvents, [['remote', 'mobile']])

  // 3. 实例详情在 plugins 页签时 syncEnvironmentToolTab 同步切换动作栏且不加载 mcp-skills-page.js；切 mcp 才按需加载，若加载前切走则丢弃陈旧请求
  const tabActions = h.domById.get('environmentTabActions')
  const pluginActions = h.domById.get('environmentPluginActions')
  const marketActions = h.domById.get('environmentMarketActions')
  h.context.syncEnvironmentToolTab('plugins', { id: 'env-1' }, 'market')
  assert.equal(h.injected.length, 2, '停留在插件页签不应加载 mcp-skills-page.js')
  assert.equal(tabActions.hidden, false)
  assert.equal(pluginActions.hidden, true)
  assert.equal(marketActions.hidden, false)

  const toolSyncCalls = []
  h.context.syncEnvironmentToolTab('mcp', { id: 'env-1' }, 'installed')
  await Promise.resolve()
  assert.equal(h.injected.length, 3)
  assert.match(h.injected[2].src, /^\/mcp-skills-page\.js\?/)
  // 加载完成前用户切回 plugins：应取消之前的陈旧 mcp 请求
  h.context.syncEnvironmentToolTab('plugins', { id: 'env-1' }, 'installed')
  let mcpLoads = 0
  let skillLoads = 0
  h.context.syncEnvironmentToolTab = (tab, env, sub) => toolSyncCalls.push({ tab, envId: env?.id || '', sub })
  paneLoaders.mcp = () => { mcpLoads += 1 }
  paneLoaders.skills = () => { skillLoads += 1 }
  h.injected[2].onload()
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(toolSyncCalls, [], '加载完成前已切回 plugins 时不应误回放陈旧的 mcp 页签切换')

  // 切进 mcp / skills 主面板直接使用已注册的真实 loader，不重复注入脚本
  paneLoaders.mcp()
  paneLoaders.skills()
  assert.equal(mcpLoads, 1)
  assert.equal(skillLoads, 1)
  assert.equal(h.injected.length, 3)

  // 4. environments-page.js：首页无弹窗时 environmentState.reload 不触发加载；打开编辑弹窗后 reload 按需加载并转发
  setCurrentPane('control')
  await environmentState.reload()
  assert.equal(h.injected.length, 3, '首页无相关弹窗时关闭版本管理触发的 reload 不应拉取 environments-page.js')

  let envReloads = 0
  h.domById.get('envLaunchConfigDialog').hidden = false
  const envReloadP = environmentState.reload()
  assert.equal(h.injected.length, 4)
  assert.match(h.injected[3].src, /^\/environments-page\.js\?/)
  environmentState.reload = async () => { envReloads += 1 }
  h.injected[3].onload()
  await envReloadP
  assert.equal(envReloads, 1)
})

test('按需子页懒加载：DOMContentLoaded 前触发点击会等待 defer 共享脚本就绪后再注入子页脚本，跨页入口代理正确转发', async () => {
  const h = createLazyLoaderHarness({ readyState: 'loading' })
  const forwarded = []
  const openP = h.context.openSessionsForConnection('conn-ssh-1')
  await Promise.resolve()
  assert.equal(h.injected.length, 0, 'readyState === loading 时应等待 DOMContentLoaded 保证 defer 共享脚本先执行')

  h.document.readyState = 'interactive'
  h.document.emit('DOMContentLoaded')
  await new Promise((r) => setImmediate(r))
  assert.equal(h.injected.length, 1)
  assert.match(h.injected[0].src, /^\/sessions-page\.js\?/)
  h.context.openSessionsForConnection = async (id) => { forwarded.push(id); return `opened:${id}` }
  h.injected[0].onload()
  assert.equal(await openP, 'opened:conn-ssh-1')
  assert.deepEqual(forwarded, ['conn-ssh-1'])
})

test('i18n-en.js 按需条件加载：中文首屏由服务端剥离且切英文时前端预拉词典并重绘动态设置提示', () => {
  const html = readText('src/public/index.html')
  const server = readText('src/server.js')
  assert.match(server, /if\s*\(LANG === 'zh'\)\s*\{[\s\S]*?i18n-en\\\.js/, 'server.js 应在中文首屏剥离静态 i18n-en.js 标签')
  assert.match(html, /function ensureEnDict\(\)/, 'index.html 应提供 ensureEnDict() 按需加载英文词典')
  assert.match(html, /function queueSetting\(key, value\)\s*\{[\s\S]*?ensureEnDict\(\)/, '切语言为 en 入队保存时应主动预拉英文词典')
  assert.match(html, /function repaintSettingsHints\(\)/, '切换语言后应重绘设置页动态提示行')
  assert.match(html, /paintRemoteSettings\?\.\(\)/, '切换语言后若在远程页应同步重绘远程设备列表')
})

test('index.html：document.hidden 或 internal-dsh-active 期间合并 SSE state，恢复可见时立即单次 flush', () => {
  const h = createHiddenStateHarness({ readyState: 'complete', hidden: false })

  // 1. 可见状态：立即渲染
  h.source.emit('state', { seq: 1, instances: [] })
  assert.equal(h.applied.length, 1)
  assert.equal(h.applied[0].seq, 1)
  assert.equal(h.context.__debug.getPending(), false)

  // 2. document.hidden = true：多次 state / message 仅更新 latestState，不触发 applyState
  h.document.hidden = true
  h.source.emit('state', { seq: 2, instances: [{ status: 'starting' }] })
  h.source.emit('state', { seq: 3, instances: [{ status: 'starting' }] })
  h.source.emit('message', { seq: 4, installed: ['1.0.0'], instances: [] })
  assert.equal(h.applied.length, 1, 'document.hidden 期间不应触发 DOM 重绘')
  assert.equal(h.context.__debug.getPending(), true)
  assert.equal(h.context.__debug.getLatestState().seq, 4)

  // 隐藏期间 1s 秒表也不触发 paintLaunchHome
  h.context.state.instances = [{ status: 'starting' }]
  h.intervals[0].fn()
  assert.equal(h.paintedHome.length, 0, '隐藏期间启动秒表不应空转重绘')

  // 恢复可见：立即单次 flush 最新状态
  h.document.hidden = false
  h.document.emit('visibilitychange')
  assert.equal(h.applied.length, 2, 'visibilitychange 回到可见时应立即 flush 一次')
  assert.equal(h.applied[1].seq, 4, '应以合并后的最新快照刷新')
  assert.equal(h.context.__debug.getPending(), false)

  // 再次 visibilitychange 无待刷状态时不重复渲染
  h.document.emit('visibilitychange')
  assert.equal(h.applied.length, 2)

  // 可见后 1s 秒表恢复正常绘制
  h.intervals[0].fn()
  assert.equal(h.paintedHome.length, 1)

  // 3. internal-dsh-active 覆盖期间：合并 SSE state，摘除 class 时由 MutationObserver 立即单次 flush
  h.documentElement.classList.add('internal-dsh-active')
  h.source.emit('state', { seq: 5, instances: [] })
  h.source.emit('state', { seq: 6, instances: [] })
  assert.equal(h.applied.length, 2, 'internal-dsh-active 覆盖期间不应触发 applyState')
  assert.equal(h.context.__debug.getPending(), true)
  assert.equal(h.context.__debug.getLatestState().seq, 6)

  h.documentElement.classList.remove('internal-dsh-active')
  h.notifyRootClassMutation()
  assert.equal(h.applied.length, 3, '移除 internal-dsh-active 后应立即单次 flush')
  assert.equal(h.applied[2].seq, 6)
  assert.equal(h.context.__debug.getPending(), false)

  // 4. 双重隐藏（document.hidden + internal-dsh-active）：只解除一个不提前 flush，两者都解除才 flush 一次
  h.document.hidden = true
  h.documentElement.classList.add('internal-dsh-active')
  h.source.emit('state', { seq: 7, instances: [] })
  assert.equal(h.applied.length, 3)

  h.document.hidden = false
  h.document.emit('visibilitychange')
  assert.equal(h.applied.length, 3, '窗口可见但仍被 dsh 标签覆盖时继续延迟渲染')
  assert.equal(h.context.__debug.getPending(), true)

  h.documentElement.classList.remove('internal-dsh-active')
  h.notifyRootClassMutation()
  assert.equal(h.applied.length, 4, '两者都解除后立即单次 flush')
  assert.equal(h.applied[3].seq, 7)
  assert.equal(h.context.__debug.getPending(), false)
})
