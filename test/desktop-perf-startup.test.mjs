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

test('index.html：末尾 11 个功能脚本全部启用 defer 且保持原有顺序，延后钩子可在 DOMContentLoaded 前安全运行', () => {
  const html = readText('src/public/index.html')
  const expectedDeferred = [
    'diagnostics-repair.js',
    'version-manager.js',
    'launch-log-modal.js',
    'connections-remote.js',
    'guided-launch.js',
    'profile-picker.js',
    'mcp-skills-page.js',
    'env-launch-config.js',
    'environments-page.js',
    'remote-access.js',
    'sessions-page.js',
  ]

  const inlineEnd = html.lastIndexOf('</script>', html.indexOf('diagnostics-repair.js'))
  assert.ok(inlineEnd > 0, '主内联脚本应排在 11 个外链功能脚本之前')
  const tail = html.slice(inlineEnd)

  let lastPos = -1
  for (const file of expectedDeferred) {
    const escaped = file.replaceAll('.', '\\.')
    const m = tail.match(new RegExp(`<script\\s+src="/${escaped}(?:\\?[^"]*)?"([^>]*)></script>`))
    assert.ok(m, `未找到脚本标签：/${file}`)
    assert.match(m[1], /\bdefer\b/, `/${file} 应启用 defer 以避免阻塞首屏解析与首次绘制`)
    assert.ok(m.index > lastPos, `/${file} 应严格保持原有加载顺序`)
    lastPos = m.index
  }
  const idlePos = tail.indexOf('src="/idle.js"')
  assert.ok(idlePos > lastPos, '11 个延后功能脚本应仍排在 idle.js 等背景脚本之前')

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
