import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import { parseUrlPairing } from '../src/public/mobile/routes.js'

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8').replace(/\r\n/g, '\n')

function sliceBetween(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker)
  assert.ok(start >= 0, `找不到起点：${startMarker}`)
  const end = source.indexOf(endMarker, start)
  assert.ok(end > start, `找不到终点：${endMarker}`)
  return source.slice(start, end)
}

test('mobile/sw.js：install 使用 cache:reload；API 401 与 CLEAR_API_CACHE 立即清除 API_CACHE', async () => {
  const swCode = read('../src/public/mobile/sw.js')

  const store = new Map()
  const addAllBatches = []
  const deletedCaches = []

  const fakeCaches = {
    async open(name) {
      if (!store.has(name)) store.set(name, new Map())
      const bucket = store.get(name)
      return {
        async addAll(items) {
          addAllBatches.push(items)
          for (const item of items) {
            const key = typeof item === 'string' ? item : item.url
            bucket.set(key, new Response('cached-shell', { status: 200 }))
          }
        },
        async put(req, res) {
          const key = typeof req === 'string' ? req : req.url
          bucket.set(key, res)
        },
        async match(req) {
          const key = typeof req === 'string' ? req : req.url
          return bucket.get(key)
        },
      }
    },
    async match(req) {
      const key = typeof req === 'string' ? req : req.url
      for (const bucket of store.values()) {
        if (bucket.has(key)) return bucket.get(key)
      }
      return undefined
    },
    async keys() {
      return [...store.keys()]
    },
    async delete(name) {
      deletedCaches.push(name)
      return store.delete(name)
    },
  }

  const listeners = new Map()
  let fetchHandler = async () => new Response('ok', { status: 200 })

  class FakeRequest {
    constructor(input, init = {}) {
      this.url = typeof input === 'string' ? input : input.url
      this.method = (init.method || 'GET').toUpperCase()
      this.cache = init.cache || 'default'
      this.mode = init.mode || 'cors'
    }
  }

  const selfObj = {
    location: { origin: 'https://demo.example' },
    addEventListener(type, fn) {
      listeners.set(type, fn)
    },
    async skipWaiting() {},
    clients: { async claim() {} },
  }

  const ctx = vm.createContext({
    self: selfObj,
    caches: fakeCaches,
    Request: FakeRequest,
    Response,
    URL,
    fetch: (req) => fetchHandler(req),
  })
  vm.runInContext(swCode, ctx, { filename: 'sw.js' })

  // 1. install：静态核心资源必须用 Request({ cache: 'reload' }) 拉取
  let installPromise
  listeners.get('install')({ waitUntil(p) { installPromise = p } })
  await installPromise
  assert.equal(addAllBatches.length, 1)
  assert.ok(addAllBatches[0].length >= 5)
  for (const req of addAllBatches[0]) {
    assert.ok(req instanceof FakeRequest, 'SHELL_CORE_URLS 应包装为 Request 实例')
    assert.equal(req.cache, 'reload', `${req.url} 应使用 cache: reload`)
  }

  const dispatchFetch = async (url) => {
    let responsePromise
    listeners.get('fetch')({
      request: new FakeRequest(url, { method: 'GET' }),
      respondWith(p) { responsePromise = p },
    })
    return responsePromise
  }

  // 2. 正常 200 鉴权 API 绝不写入缓存（Network-First 不落缓存）
  fetchHandler = async () => new Response(JSON.stringify({ ok: true, device: { deviceId: 'dev-1' } }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })
  const okRes = await dispatchFetch('https://demo.example/_dshx/api/me')
  assert.equal(okRes.status, 200)
  assert.equal(store.has('dshx-mobile-api-v1'), false, '鉴权 API 响应绝不能落入 API_CACHE')

  const okAppApiRes = await dispatchFetch('https://demo.example/_dshx/app/api/state')
  assert.equal(okAppApiRes.status, 200)
  assert.equal(store.has('dshx-mobile-api-v1'), false, '/_dshx/app/api/* 绝不能落入 API_CACHE')

  // 3. 若存在历史遗留 API_CACHE，任意 /_dshx/api/* 返回 401 时立即删除
  const legacyApiCache = await fakeCaches.open('dshx-mobile-api-v1')
  await legacyApiCache.put('https://demo.example/_dshx/api/me', new Response('stale', { status: 200 }))
  fetchHandler = async () => new Response(JSON.stringify({ ok: false, error: 'Unauthorized' }), { status: 401 })
  const unauthRes = await dispatchFetch('https://demo.example/_dshx/api/instances')
  assert.equal(unauthRes.status, 401)
  assert.equal(store.has('dshx-mobile-api-v1'), false, '401 后遗留 API_CACHE 必须被立刻清除')

  // 4. 紧接着断网请求 /_dshx/api/me 不能再用旧缓存冒充已登录
  fetchHandler = async () => { throw new Error('offline') }
  const offlineRes = await dispatchFetch('https://demo.example/_dshx/api/me')
  assert.equal(offlineRes.status, 503)
  const offlineBody = await offlineRes.json()
  assert.equal(offlineBody.offline, true)

  // 5. message { type: 'CLEAR_API_CACHE' } 也能立即清除遗留 API_CACHE
  const apiCache = await fakeCaches.open('dshx-mobile-api-v1')
  await apiCache.put('https://demo.example/_dshx/api/me', new Response('stale', { status: 200 }))
  assert.equal(store.has('dshx-mobile-api-v1'), true)
  let msgPromise
  listeners.get('message')({ data: { type: 'CLEAR_API_CACHE' }, waitUntil(p) { msgPromise = p } })
  await msgPromise
  assert.equal(store.has('dshx-mobile-api-v1'), false, 'CLEAR_API_CACHE 消息应删除遗留 API_CACHE')
  assert.ok(deletedCaches.includes('dshx-mobile-api-v1'))
})

test('mobile/routes.js：支持 #pair= 哈希优先解析、兼容 ?pair= 与 replaceState 清理，且旧 mobile/{index.html,style.css,app.js} 已删除', () => {
  for (const deprecated of ['index.html', 'style.css', 'app.js']) {
    assert.equal(
      existsSync(new URL(`../src/public/mobile/${deprecated}`, import.meta.url)),
      false,
      `已退役文件 src/public/mobile/${deprecated} 应已彻底删除`,
    )
  }

  // 运行时测试 parseUrlPairing()（独立原生 ES 模块 mobile/routes.js）
  function runParse(href) {
    const urlObj = new URL(href)
    const replaced = []
    const parsed = parseUrlPairing(
      {
        href: urlObj.href,
        origin: urlObj.origin,
        search: urlObj.search,
        hash: urlObj.hash,
      },
      {
        replaceState(_state, _title, nextUrl) {
          replaced.push(nextUrl)
        },
      },
    )
    return { parsed, replaced }
  }

  const payloadB64 = Buffer.from(JSON.stringify({
    code: 'PAIR_HASH_123',
    hostId: 'host-a',
    hostName: 'Workstation',
    endpoints: { lan: 'http://192.168.1.9:9000' },
  }), 'utf8').toString('base64url')

  // 1. #pair= hash 解析 + 地址栏剥离 hash
  const hashRes = runParse(`https://box.example/_dshx/m/#pair=${payloadB64}&name=MyPhone`)
  assert.equal(hashRes.parsed.code, 'PAIR_HASH_123')
  assert.equal(hashRes.parsed.hostId, 'host-a')
  assert.equal(hashRes.parsed.hostName, 'Workstation')
  assert.equal(hashRes.parsed.deviceName, 'MyPhone')
  assert.equal(hashRes.parsed.endpoints.lan, 'http://192.168.1.9:9000')
  assert.deepEqual(hashRes.replaced, ['/_dshx/m/'])

  // 2. ?pair= 旧查询参数兼容解析 + 剥离 query
  const queryRes = runParse('https://box.example/_dshx/m/?pair=LEGACY_CODE&name=OldQR&foo=1')
  assert.equal(queryRes.parsed.code, 'LEGACY_CODE')
  assert.equal(queryRes.parsed.deviceName, 'OldQR')
  assert.deepEqual(queryRes.replaced, ['/_dshx/m/?foo=1'])

  // 3. 同时存在 ?pair= 与 #pair= 时 hash 优先，且两边配对参数一并清除
  const bothRes = runParse('https://box.example/_dshx/m/?pair=OLD_QUERY#pair=NEW_HASH&name=Phone2')
  assert.equal(bothRes.parsed.code, 'NEW_HASH')
  assert.equal(bothRes.parsed.deviceName, 'Phone2')
  assert.deepEqual(bothRes.replaced, ['/_dshx/m/'])
})

test('index.html：noteLink 与 renderNotes 拒绝非 http(s) 协议，且不向 DOM 追加 null', () => {
  const html = read('../src/public/index.html')
  const uiHelpers = read('../src/public/ui-helpers.js')
  const noteSection = sliceBetween(html, '    function noteLink(href) {', '    function askRow(')

  function makeSandbox(withHelpers) {
    const created = []
    const ctx = vm.createContext({
      t: (s) => s,
      document: {
        createElement(tag) {
          const el = { tagName: tag.toUpperCase(), className: '', href: '', target: '', rel: '', textContent: '' }
          created.push(el)
          return el
        },
      },
    })
    if (withHelpers) vm.runInContext(uiHelpers, ctx)
    vm.runInContext(noteSection, ctx)
    return { ctx, created }
  }

  for (const withHelpers of [true, false]) {
    const { ctx } = makeSandbox(withHelpers)
    const ok = ctx.noteLink('https://github.com/org/repo/releases/tag/v1.0.0')
    assert.ok(ok, `withHelpers=${withHelpers}: https 应返回链接节点`)
    assert.equal(ok.href, 'https://github.com/org/repo/releases/tag/v1.0.0')

    assert.equal(ctx.noteLink('javascript:alert(1)'), null)
    assert.equal(ctx.noteLink('data:text/html,<script>alert(1)</script>'), null)
    assert.equal(ctx.noteLink('file:///C:/Windows/win.ini'), null)
    assert.equal(ctx.noteLink(''), null)

    const appended = []
    const box = { textContent: '', append(...nodes) { appended.push(...nodes) } }
    ctx.renderNotes(box, { blocks: [{ type: 'p', text: 'hello' }], url: 'javascript:alert(1)' })
    assert.equal(appended.length, 1, '非法协议链接不能追加到 DOM')
    assert.equal(appended[0].textContent, 'hello')
  }
})

test('index.html：paintLaunchHome 过滤非 http(s) live.url 并在 markup 未变时跳过重绑事件', () => {
  const html = read('../src/public/index.html')
  const uiHelpers = read('../src/public/ui-helpers.js')
  const keys = sliceBetween(html, '    const launchActions =', '    let launchHomeMarkup =')
  const paint = sliceBetween(html, '    function paintLaunchHome(', '    async function manageLaunchEntry(')

  let qsaCalls = 0
  const list = {
    innerHTML: '',
    querySelectorAll() {
      qsaCalls += 1
      return []
    },
    insertAdjacentElement() {},
  }
  const entries = [
    { id: 'safe', name: 'Safe', version: '0.2.0', profile: 'web' },
    { id: 'evil', name: 'Evil', version: '0.2.0', profile: 'evil' },
  ]
  const instances = [
    { version: '0.2.0', profile: 'web', home: '/h', status: 'running', url: 'http://127.0.0.1:4321' },
    { version: '0.2.0', profile: 'evil', home: '/h', status: 'running', url: 'javascript:alert(1)' },
  ]
  const ctx = vm.createContext({
    state: { dshHome: '/h', dshHomeNames: {}, instances, installed: ['0.2.0'], launchPresets: entries, installing: null, failure: null },
    action: '',
    launchEntries: () => entries,
    installedList: () => ['0.2.0'],
    resolveLaunchVersion: (e) => e.version,
    launchLatestVersion: () => '0.2.0',
    compareVersion: () => 0,
    runningInfo: (v, p) => instances.find((i) => i.version === v && i.profile === p) || null,
    launchHomeOf: () => '/h',
    launchTargetLabel: () => '',
    pluginHomeName: () => '',
    diagnosisIssueRows: () => [],
    diagnosisSeenKey: () => '',
    viewedDiagnosis: new Set(),
    startupElapsed: () => 1,
    startupPhaseText: () => '',
    launchIconMarkup: () => '<svg></svg>',
    lanErrorText: (e) => e,
    escapeHtml: (v) => String(v ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;'),
    t: (s) => s,
    render() {},
    openInstance: async () => {},
    notify() {},
    notifyError() {},
    post: async () => ({}),
    openBootPage: async () => true,
    launchPresetsEl: list,
    launchDialogEl: { hidden: true },
    launchSaveEl: { disabled: false },
    launchDeleteEl: { disabled: false },
    launchDialogClosing: false,
    launchHomeMarkup: '',
    launchAddEl: { hidden: true, disabled: false, focus() {}, title: '', ariaLabel: '' },
    DEFAULT_LAUNCH_ID: 'safe',
    document: { activeElement: null },
  })
  vm.runInContext(uiHelpers + '\n' + keys + '\n' + paint, ctx)

  ctx.paintLaunchHome()
  assert.match(list.innerHTML, /href="http:\/\/127\.0\.0\.1:4321"/, '合法 http 地址正常渲染')
  assert.doesNotMatch(list.innerHTML, /javascript:alert/, '非 http(s) 地址不得渲染进 href')
  assert.ok(qsaCalls > 0, '首次渲染绑定事件')

  const afterFirst = qsaCalls
  ctx.paintLaunchHome()
  assert.equal(qsaCalls, afterFirst, 'markup 未变时不应重复 querySelectorAll 与重绑事件')
})

test('connections-remote.js：paintRemoteSettings 在内容未变时不覆写 innerHTML 且移除死循环 data-remote-test', () => {
  const remoteJs = read('../src/public/connections-remote.js')
  const remoteSection = sliceBetween(remoteJs, '  const remoteExpanded = new Set()', '  function openRemoteSettingsPage()')
  assert.doesNotMatch(remoteSection, /data-remote-test/, '死代码 [data-remote-test] 循环应已移除')

  let innerHtmlWrites = 0
  let htmlValue = ''
  const remoteListEl = {
    get innerHTML() { return htmlValue },
    set innerHTML(v) { innerHtmlWrites += 1; htmlValue = v },
    querySelectorAll: () => [],
  }
  const connections = [{ id: 'c1', kind: 'ssh', name: 'Prod', host: '10.0.0.1', username: 'ops' }]
  const runtime = { c1: { status: 'online', version: '0.2.0', hostname: 'prod-1', osUser: 'ops', remoteHome: '~/.dsh' } }
  const ctx = vm.createContext({
    remoteDeviceListEl: remoteListEl,
    remoteDeviceSearchEl: { value: '' },
    remoteDeviceCountEl: { textContent: '' },
    connectionsList: () => connections,
    remoteDeviceProjects: () => [],
    remoteDeviceDisplayName: (c) => c.name,
    remoteDeviceStatus: () => ({ className: 'is-online', text: '在线' }),
    connectionTarget: (c) => c.host,
    connectionRuntime: runtime,
    remoteRelativeTime: () => '刚刚',
    escapeHtml: (v) => String(v ?? ''),
    t: (s, vars = {}) => String(s).replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? ''),
  })
  vm.runInContext(remoteSection, ctx)

  ctx.paintRemoteSettings()
  assert.equal(innerHtmlWrites, 1)
  ctx.paintRemoteSettings()
  assert.equal(innerHtmlWrites, 1, 'SSE 状态未引起列表变化时不得覆写 innerHTML（防止折叠已展开的日志/菜单）')

  runtime.c1.version = '0.2.1'
  ctx.paintRemoteSettings()
  assert.equal(innerHtmlWrites, 2, '远端数据真正变化时正常刷新列表')
})

test('connections-remote.js：远端设备三点菜单展开时挂载到 document.body 防卡片 transform 劫持定位，关闭后归位', () => {
  const remoteJs = read('../src/public/connections-remote.js')
  const motionCss = read('../src/public/motion.css')
  const remoteSection = sliceBetween(remoteJs, '  const remoteExpanded = new Set()', '  function openRemoteSettingsPage()')

  const bodyChildren = []
  const body = {
    appendChild(node) {
      if (node.parentElement === menu) menu.children = menu.children.filter((c) => c !== node)
      node.parentElement = body
      if (!bodyChildren.includes(node)) bodyChildren.push(node)
      return node
    },
  }
  const panelClasses = new Set()
  const panel = {
    parentElement: null,
    dataset: {},
    style: {},
    offsetHeight: 260,
    classList: {
      add: (c) => panelClasses.add(c),
      remove: (c) => panelClasses.delete(c),
      contains: (c) => panelClasses.has(c),
    },
    remove() {
      const i = bodyChildren.indexOf(panel)
      if (i !== -1) bodyChildren.splice(i, 1)
      panel.parentElement = null
    },
  }
  const summary = {
    getBoundingClientRect: () => ({ left: 680, right: 706, top: 140, bottom: 166 }),
  }
  const listeners = new Map()
  const menu = {
    open: false,
    isConnected: true,
    children: [panel],
    appendChild(node) {
      if (node.parentElement === body) {
        const i = bodyChildren.indexOf(node)
        if (i !== -1) bodyChildren.splice(i, 1)
      }
      node.parentElement = menu
      if (!menu.children.includes(node)) menu.children.push(node)
      return node
    },
    querySelector: (sel) => (sel === 'summary' ? summary : sel === '.remote-device-menu-panel' ? panel : null),
    addEventListener: (type, fn) => listeners.set(type, fn),
  }
  panel.parentElement = menu

  const remoteListEl = {
    innerHTML: '',
    querySelectorAll: (sel) => (sel === '.remote-device-menu' ? [menu] : []),
  }
  const ctx = vm.createContext({
    document: {
      body,
      querySelectorAll: (sel) => (sel === 'body > .remote-device-menu-panel' ? [...bodyChildren] : []),
    },
    window: { innerWidth: 1000, innerHeight: 800 },
    remoteDeviceListEl: remoteListEl,
    remoteDeviceSearchEl: { value: '' },
    remoteDeviceCountEl: { textContent: '' },
    connectionsList: () => [{ id: 'c1', kind: 'ssh', name: 'Prod', host: '10.0.0.1', username: 'ops' }],
    remoteDeviceProjects: () => [],
    remoteDeviceDisplayName: (c) => c.name,
    remoteDeviceStatus: () => ({ className: 'is-online', text: '在线' }),
    connectionTarget: (c) => c.host,
    connectionRuntime: { c1: { status: 'online' } },
    remoteRelativeTime: () => '刚刚',
    escapeHtml: (v) => String(v ?? ''),
    t: (s, vars = {}) => String(s).replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? ''),
  })
  vm.runInContext(remoteSection, ctx)
  ctx.paintRemoteSettings()

  // 1) 展开菜单：panel 必须挂载到 document.body，且按按钮视口位置紧贴下方右对齐（706 - 280 = 426, 166 + 6 = 172）
  menu.open = true
  listeners.get('toggle')()
  assert.equal(panel.parentElement, body, '展开时弹层应挂载到 document.body，避免被卡片 hover transform 劫持 position: fixed')
  assert.equal(panel.style.left, '426px')
  assert.equal(panel.style.top, '172px')
  assert.equal(panelClasses.has('is-positioned'), true)
  assert.equal(panel.dataset.placement, undefined)

  // 2) 关闭菜单：panel 必须还原回原 <details> 且清理定位态
  menu.open = false
  listeners.get('toggle')()
  assert.equal(panel.parentElement, menu, '关闭后弹层应归位回原菜单节点')
  assert.equal(panelClasses.has('is-positioned'), false)

  // 3) 靠窗口底部时自动向上翻转并标记 data-placement="top"
  summary.getBoundingClientRect = () => ({ left: 680, right: 706, top: 650, bottom: 676 })
  menu.open = true
  listeners.get('toggle')()
  assert.equal(panel.style.top, '384px', '底部空间不足时应向上翻转（650 - 260 - 6 = 384）')
  assert.equal(panel.dataset.placement, 'top')

  // 4) motion.css 在菜单展开期间不再给该卡片施加 hover transform
  assert.match(motionCss, /\.remote-device-card:hover:not\(:has\(\.remote-device-menu\[open\]\)\)/)
})

test('launcher.css：Electron 弹窗声明 no-drag 且打开时暂停顶栏拖动，防止弹窗右上角关闭按钮上半截被拖动区吞掉', () => {
  const launcherCss = read('../src/public/launcher.css')
  assert.match(launcherCss, /\.ask,\s*\.ask-card,\s*dialog\s*\{\s*-webkit-app-region:\s*no-drag;?\s*\}/)
  assert.match(launcherCss, /body:has\(\.ask:not\(\[hidden\]\),\s*dialog\[open\]\)\s+header\s*\{\s*-webkit-app-region:\s*no-drag;?\s*\}/)
})

test('launcher.css：数据页设备筛选条（.sess-conn-filter-bar）与操作按钮图标具备明确尺寸与弹性排版', () => {
  const launcherCss = read('../src/public/launcher.css')
  assert.match(launcherCss, /\.sess-conn-filter-label\s*\{[^}]*display:\s*inline-flex/)
  assert.match(launcherCss, /\.sess-conn-filter-label\s+svg\s*\{[^}]*width:\s*15px;[^}]*height:\s*15px/)
  assert.match(launcherCss, /\.sess-conn-filter-actions\s*\{[^}]*display:\s*inline-flex/)
  assert.match(launcherCss, /\.sess-action-btn\s*\{[^}]*display:\s*inline-flex/)
  assert.match(launcherCss, /\.sess-action-btn\s+svg\s*\{[^}]*width:\s*14px;[^}]*height:\s*14px/)
})

test('connections-remote.js：远端设备卡片展开/收起原地切换类并触发网格高度过渡，日志 details 接入平滑展开动画', () => {
  const remoteJs = read('../src/public/connections-remote.js')
  const launcherCss = read('../src/public/launcher.css')
  const html = read('../src/public/index.html')
  const remoteSection = sliceBetween(remoteJs, '  const remoteExpanded = new Set()', '  function openRemoteSettingsPage()')

  assert.match(launcherCss, /\.remote-device-detail-wrap\s*\{[^}]*grid-template-rows:\s*0fr/)
  assert.match(launcherCss, /\.remote-device-card\.is-expanded\s+\.remote-device-detail-wrap\s*\{[^}]*grid-template-rows:\s*1fr/)
  assert.match(html, /\.plugin-group,\s*\.pack-advanced,\s*\.pack-import-source,\s*\.plugin-packs,\s*\.remote-device-logs/)

  const cardClasses = new Set()
  const wrapAttrs = {}
  const wrap = {
    inert: true,
    setAttribute: (k, v) => { wrapAttrs[k] = String(v) },
    removeAttribute: (k) => { delete wrapAttrs[k] },
  }
  const triggerAttrs = {}
  const trigger = {
    dataset: { remoteExpand: 'c1' },
    setAttribute: (k, v) => { triggerAttrs[k] = String(v) },
    closest: (sel) => (sel === '.remote-device-card' ? card : null),
  }
  const card = {
    dataset: { remoteId: 'c1' },
    classList: {
      toggle: (cls, force) => { if (force) cardClasses.add(cls); else cardClasses.delete(cls) },
    },
    querySelector: (sel) => (sel === '.remote-device-detail-wrap' ? wrap : null),
    querySelectorAll: (sel) => (sel === '[data-remote-expand]' ? [trigger] : []),
  }

  let innerHtmlWrites = 0
  const remoteListEl = {
    _html: '',
    get innerHTML() { return this._html },
    set innerHTML(v) { innerHtmlWrites += 1; this._html = v },
    querySelectorAll: (sel) => (sel === '.remote-device-card' ? [card] : sel === '[data-remote-expand]' ? [trigger] : []),
  }
  const ctx = vm.createContext({
    remoteDeviceListEl: remoteListEl,
    remoteDeviceSearchEl: { value: '' },
    remoteDeviceCountEl: { textContent: '' },
    connectionsList: () => [{ id: 'c1', kind: 'wsl', name: 'Debian', wslDistro: 'Debian' }],
    remoteDeviceProjects: () => [],
    remoteDeviceDisplayName: (c) => c.name,
    remoteDeviceStatus: () => ({ className: '', text: '未连接' }),
    connectionTarget: (c) => c.wslDistro,
    connectionRuntime: {},
    remoteRelativeTime: () => '刚刚',
    escapeHtml: (v) => String(v ?? ''),
    t: (s, vars = {}) => String(s).replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? ''),
  })
  vm.runInContext(remoteSection, ctx)
  ctx.paintRemoteSettings()
  assert.equal(innerHtmlWrites, 1)
  assert.equal(cardClasses.has('is-expanded'), false)
  assert.equal(wrap.inert, true)

  // 点击展开：原地切换类，不得重写 innerHTML（否则 CSS 高度与箭头旋转过渡会被打断）
  trigger.onclick()
  assert.equal(innerHtmlWrites, 1, '展开设备卡片不得重建 innerHTML')
  assert.equal(cardClasses.has('is-expanded'), true)
  assert.equal(triggerAttrs['aria-expanded'], 'true')
  assert.equal(wrap.inert, false)
  assert.equal(wrapAttrs['aria-hidden'], undefined)

  // 再次点击收起：原地收起且恢复 inert
  trigger.onclick()
  assert.equal(innerHtmlWrites, 1, '收起设备卡片不得重建 innerHTML')
  assert.equal(cardClasses.has('is-expanded'), false)
  assert.equal(triggerAttrs['aria-expanded'], 'false')
  assert.equal(wrap.inert, true)
  assert.equal(wrapAttrs['aria-hidden'], 'true')
})

test('index.html：listenEvents 的 log 处理合并单批多次进度 render() 且在英文模式下识别「正在解析依赖…」', () => {
  const html = read('../src/public/index.html')
  const logListener = sliceBetween(
    html,
    "      events.addEventListener('log', (event) => {",
    '      // 更新下载的进度：',
  )

  let renderCount = 0
  let appended = []
  let onLog = null
  const ctx = vm.createContext({
    events: {
      addEventListener(type, fn) {
        if (type === 'log') onLog = fn
      },
    },
    logView: { append(lines) { appended.push(...lines) } },
    installProgress: null,
    // 模拟英文界面：t('解析依赖') 不再以中文开头
    t: (zh) => (zh === '解析依赖' ? 'Resolving dependencies' : zh),
    render() { renderCount += 1 },
  })
  vm.runInContext(logListener, ctx)
  assert.equal(typeof onLog, 'function')

  // 1. 单批多条进度日志：只触发一次 render()，并落到最后一条进度
  onLog({
    data: JSON.stringify({
      lines: [
        '下载 12 个包',
        '已解开 1/12',
        '已解开 5/12',
        '已解开 12/12',
      ],
    }),
  })
  assert.equal(renderCount, 1, '同一批多行进度只应合并触发一次 render()')
  assert.deepEqual({ ...ctx.installProgress }, { phase: 'download', done: 12, total: 12 })

  // 2. 英文模式下识别服务端中文原文「正在解析依赖…」与「解析依赖…」
  onLog({ data: JSON.stringify({ line: '正在解析依赖…' }) })
  assert.equal(renderCount, 2)
  assert.deepEqual({ ...ctx.installProgress }, { phase: 'resolve' })

  ctx.installProgress = null
  onLog({ data: JSON.stringify({ line: '解析依赖…' }) })
  assert.equal(renderCount, 3)
  assert.deepEqual({ ...ctx.installProgress }, { phase: 'resolve' })

  // 3. 普通无关日志不触发 render()
  onLog({ data: JSON.stringify({ lines: ['ordinary info log', 'another line'] }) })
  assert.equal(renderCount, 3)
  assert.equal(appended.length, 8)
})

test('sessions-page.js：移除 fail-open 的 esc 兜底，无全局 escapeHtml 时仍转义全部 5 类 HTML 特殊字符', () => {
  const code = read('../src/public/sessions-page.js')
  assert.doesNotMatch(code, /typeof escapeHtml === 'function' \? escapeHtml : \(v\) => String\(v \?\? ''\)/, '不应残留 fail-open 兜底')

  const escDef = sliceBetween(code, '  const escHtml = ', '  const byId = ')
  const ctx = vm.createContext({})
  vm.runInContext(escDef + '\nglobalThis.escHtml = escHtml', ctx)

  const escaped = ctx.escHtml(`<img src="x" onerror='alert(1)'> & text`)
  assert.equal(escaped, '&lt;img src=&quot;x&quot; onerror=&#39;alert(1)&#39;&gt; &amp; text')
})

test('environments-page.js：安全图标校验委托给 ui-helpers.js 且兜底分支也拒绝 javascript: 协议', () => {
  const envCode = read('../src/public/environments-page.js')
  assert.match(envCode, /typeof toneForCardName === 'function'/)
  assert.match(envCode, /typeof safeIconUrl === 'function'/)
  assert.match(envCode, /typeof isAvatarIconUrl === 'function'/)

  // 单独抽 pluginRow（无 renderPluginIconHtml 兜底分支）：传入 javascript: 图标不能输出 <img src="javascript:...">
  const rowFn = sliceBetween(envCode, '  function pluginRow(', '  /** 跟随上游那一行')
  const uiHelpers = read('../src/public/ui-helpers.js')
  const ctx = vm.createContext({
    openedId: 'env-1',
    busy: false,
    LOCAL_ORIGIN: 'local',
    exactVersionSpec: () => true,
    escapeHtml: (v) => String(v ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;'),
    t: (s) => s,
  })
  vm.runInContext(uiHelpers + '\n' + rowFn, ctx)

  const evilHtml = ctx.pluginRow({ name: 'bad-pkg', spec: '1.0.0', enabled: true, official: false, icon: 'javascript:alert(1)' })
  assert.doesNotMatch(evilHtml, /javascript:alert/, 'fallback <img> 分支也必须拦截非法协议')
  assert.match(evilHtml, /#lucide-package/, '非法图标 URL 应退回默认矢量图标')

  const goodHtml = ctx.pluginRow({ name: 'good-pkg', spec: '1.0.0', enabled: true, official: false, icon: 'https://cdn.example/a.png' })
  assert.match(goodHtml, /<img src="https:\/\/cdn\.example\/a\.png"/)
})

test('i18n-en.js 懒加载：EN 缺失时 t() 安全回退中文，ensureEnDict() 幂等按需注入并在加载后刷新文案', async () => {
  const html = read('../src/public/index.html')
  const enJs = read('../src/public/i18n-en.js')

  // 1. i18n-en.js 既保留 const EN = { ... }（供 frontend-source.mjs 解析），又挂载 globalThis.EN
  assert.match(enJs, /^const EN = \{/m)
  assert.match(enJs, /globalThis\.EN = EN\b/)

  // 2. 在没有全局 EN 的上下文里运行 t() 与 ensureEnDict()
  const i18nBlock = sliceBetween(html, "    const EN_DICT_URL = '", '    function applyLang() {')
  const appendedScripts = []
  let applied = 0
  let repainted = 0
  const ctx = vm.createContext({
    lang: 'en',
    document: {
      head: {
        appendChild(el) {
          appendedScripts.push(el)
        },
      },
      createElement(tag) {
        return { tag, src: '', async: false, onload: null, onerror: null }
      },
    },
    applyLang() { applied += 1 },
    repaintForLang() { repainted += 1 },
  })
  vm.runInContext(i18nBlock + '\nglobalThis.__t = t; globalThis.__ensureEnDict = ensureEnDict', ctx)

  // 未加载 EN 时不抛 ReferenceError，原样返回中文并照常替换变量
  assert.equal(ctx.__t('设置'), '设置')
  assert.equal(ctx.__t('更新到 {latest}', { latest: '1.2.3' }), '更新到 1.2.3')

  // 并发调用 ensureEnDict() 只注入一次 <script>
  const p1 = ctx.__ensureEnDict()
  const p2 = ctx.__ensureEnDict()
  assert.equal(appendedScripts.length, 1, '重复调用应复用同一个加载 Promise')
  assert.match(appendedScripts[0].src, /^\/i18n-en\.js(?:\?|$)/)
  assert.equal(appendedScripts[0].async, true)

  // 模拟脚本加载完成并写入 globalThis.EN
  ctx.EN = { '设置': 'Settings', '更新到 {latest}': 'Update to {latest}' }
  appendedScripts[0].onload()
  const [r1, r2] = await Promise.all([p1, p2])
  assert.equal(r1, ctx.EN)
  assert.equal(r2, ctx.EN)
  assert.equal(applied, 1, '词典就绪后触发 applyLang')
  assert.equal(repainted, 1, '词典就绪后触发 repaintForLang')
  assert.equal(ctx.__t('设置'), 'Settings')
  assert.equal(ctx.__t('更新到 {latest}', { latest: '1.2.3' }), 'Update to 1.2.3')

  // 已有 EN 后再次调用不再注入新脚本
  const r3 = await ctx.__ensureEnDict()
  assert.equal(r3, ctx.EN)
  assert.equal(appendedScripts.length, 1)

  // 模拟首次加载失败后重置 enDictPromise，允许下次重试
  const errScripts = []
  const errCtx = vm.createContext({
    lang: 'en',
    document: {
      head: { appendChild(el) { errScripts.push(el) } },
      createElement(tag) { return { tag, src: '', async: false, onload: null, onerror: null } },
    },
    applyLang() {},
    repaintForLang() {},
  })
  vm.runInContext(i18nBlock + '\nglobalThis.__ensureEnDict = ensureEnDict', errCtx)
  const failP = errCtx.__ensureEnDict()
  assert.equal(errScripts.length, 1)
  errScripts[0].onerror()
  assert.equal(await failP, null)
  const retryP = errCtx.__ensureEnDict()
  assert.equal(errScripts.length, 2, '加载失败后再次调用应能重试注入脚本')
  errCtx.EN = { '设置': 'Settings' }
  errScripts[1].onload()
  assert.deepEqual({ ...(await retryP) }, { '设置': 'Settings' })
})
