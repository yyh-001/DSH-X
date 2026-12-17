/**
 * 启动项日志弹窗（多端互通）：对端启动项的日志/耗时/空间/清空请求带 x-dsh-connection，
 * 走本机同一套标准日志弹窗；本机启动项仍走原有 getJson/post。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

const code = readFileSync(new URL('../src/public/launch-log-modal.js', import.meta.url), 'utf8')
const settle = async () => {
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

function response(json, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    async json() { return structuredClone(json) },
  }
}

function createHarness() {
  const elements = new Map()
  const el = (id) => {
    if (!elements.has(id)) {
      elements.set(id, {
        id, hidden: false, textContent: '', innerHTML: '', title: '', style: {}, dataset: {}, attrs: {},
        scrollTop: 0, scrollHeight: 120, clientHeight: 40, tabIndex: 0,
        setAttribute(name, value) { this.attrs[name] = String(value) },
        append() {}, focus() {}, replaceChildren() {}, contains: () => false,
        classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
      })
    }
    return elements.get(id)
  }
  const tab = (key) => ({ dataset: { logTab: key }, hidden: false, attrs: {}, tabIndex: 0, setAttribute(name, value) { this.attrs[name] = String(value) } })
  const tabs = ['raw', 'time', 'space'].map(tab)
  const panels = { raw: { hidden: false, dataset: {} }, time: { hidden: true, dataset: {} }, space: { hidden: true, dataset: {} } }
  const fetchCalls = []
  const localGet = []
  const localPost = []
  const notices = []
  const document = {
    activeElement: null,
    getElementById: el,
    createElement: (tag) => ({
      tagName: String(tag).toUpperCase(), className: '', style: {}, dataset: {}, hidden: false,
      setAttribute() {}, append() {}, remove() {}, click() {}, focus() {},
      classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    }),
    body: { append() {} },
  }
  const context = vm.createContext({
    console,
    document,
    window: null,
    location: { href: 'http://127.0.0.1:3780/' },
    URL: { createObjectURL: () => 'blob:test', revokeObjectURL() {} },
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    structuredClone,
    t: (zh, vars) => {
      let out = String(zh ?? '')
      for (const [name, value] of Object.entries(vars || {})) out = out.split(`{${name}}`).join(String(value))
      return out
    },
    escapeHtml: (value) => String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch])),
    formatBytes: (value) => `${value}B`,
    state: { dshHome: 'C:\\Users\\local\\.dsh' },
    launchWslDistroOf: () => '',
    resolveLaunchVersion: (entry) => entry.version || '0.3.0',
    runningInfo: () => null,
    viewedDiagnosis: new Set(),
    paintLaunchHome: () => {},
    showDialog: async () => true,
    hideDialog: async () => true,
    appConfirm: async () => true,
    notify: (message) => notices.push(message),
    launchLogDialogEl: el('launchLogDialog'),
    launchLogTextEl: el('launchLogText'),
    launchLogRawEmptyEl: el('launchLogRawEmpty'),
    launchLogHintEl: el('launchLogHint'),
    launchLogToolsEl: el('launchLogTools'),
    launchLogLoadingEl: el('launchLogLoading'),
    launchLogRefreshSpinEl: el('launchLogRefreshSpin'),
    launchLogSubtitleEl: el('launchLogSubtitle'),
    launchLogRssEl: el('launchLogRss'),
    launchLogWindowEl: el('launchLogWindow'),
    launchLogPluginsEl: el('launchLogPlugins'),
    launchLogTimeEmptyEl: el('launchLogTimeEmpty'),
    launchLogSpaceEl: el('launchLogSpace'),
    launchLogSpaceMetaEl: el('launchLogSpaceMeta'),
    launchLogSpaceBodyEl: el('launchLogSpaceBody'),
    launchLogSpaceEmptyEl: el('launchLogSpaceEmpty'),
    launchLogDiagnosisEl: el('launchLogDiagnosis'),
    launchLogDiagnosisMetaEl: el('launchLogDiagnosisMeta'),
    launchLogDiagnosisRowsEl: el('launchLogDiagnosisRows'),
    launchLogCardEl: el('launchLogCard'),
    launchLogTabButtons: tabs,
    launchLogTabsEl: el('launchLogTabs'),
    launchLogPanels: panels,
    launchLogTab: 'raw',
    launchLogShownIndex: -1,
    launchLogAvailable: { diagnosis: false },
    getJson: async (path) => {
      localGet.push(path)
      if (path.startsWith('/api/launch-log')) return { id: 'local1', text: '[2026-12-17T00:00:00.000Z] [0.3.0/web] local hello' }
      if (path.startsWith('/api/plugin-profile')) return { missing: true }
      if (path.startsWith('/api/storage/breakdown')) return { segments: [] }
      return {}
    },
    post: async (path, body) => {
      localPost.push({ path, body })
      return { ok: true }
    },
    fetch: async (url, init = {}) => {
      fetchCalls.push({ url: String(url), method: init.method || 'GET', headers: { ...(init.headers || {}) }, body: init.body })
      if (String(url).startsWith('/api/launch-log?id=')) {
        return response({ id: 'remote1', text: '[2026-12-17T00:00:00.000Z] [0.3.0/web] remote hello', runs: [] })
      }
      if (String(url).startsWith('/api/plugin-profile')) return response({ missing: true })
      if (String(url).startsWith('/api/storage/breakdown')) return response({ segments: [], items: [] })
      if (String(url) === '/api/launch-log/clear') return response({ ok: true })
      return response({ ok: true })
    },
  })
  context.window = context
  context.globalThis = context
  vm.runInContext(code, context, { filename: 'launch-log-modal.js' })
  return { context, elements, el, fetchCalls, localGet, localPost, notices }
}

test('远端启动项日志：标准日志弹窗按 x-dsh-connection 读取对端日志/耗时/占用并可清空', async () => {
  const h = createHarness()
  const entry = {
    id: 'abcdefabcdefabcd',
    name: 'Office DSH',
    version: '0.3.0',
    profile: 'web',
    dshHome: 'C:\\Users\\office\\.dsh',
    backend: 'local',
    fedDeviceId: 'fdev_0123456789ab',
    fedDeviceName: 'DESKTOP-VVK1FOG',
    fedRunningVersion: '0.3.0',
    runningKey: '0000000000000000',
  }
  await h.context.openLaunchLog(entry)
  await settle()

  assert.equal(h.localGet.length, 0, '对端启动项不能走本机 getJson 读到同名本机日志')
  assert.equal(h.localPost.length, 0, '对端启动项不能走本机 post')
  const logCall = h.fetchCalls.find((call) => call.url.startsWith('/api/launch-log?id='))
  assert.ok(logCall, '应读取对端启动项日志')
  assert.equal(logCall.url, '/api/launch-log?id=abcdefabcdefabcd')
  assert.equal(logCall.headers['x-dsh-connection'], 'fdev_0123456789ab')
  assert.match(h.el('launchLogText').textContent, /remote hello/, '日志正文应来自对端')
  assert.equal(h.el('launchLogText').hidden, false)
  assert.match(h.el('launchLogSubtitle').textContent, /Office DSH/)
  assert.match(h.el('launchLogSubtitle').textContent, /GitHub 互通 · DESKTOP-VVK1FOG/)
  assert.doesNotMatch(h.el('launchLogSubtitle').textContent, /C:\\Users\\local/, '副标题不能混入本机数据目录')

  const profileCall = h.fetchCalls.find((call) => call.url.startsWith('/api/plugin-profile'))
  assert.ok(profileCall, '有版本号时应读取对端耗时账本')
  assert.equal(profileCall.headers['x-dsh-connection'], 'fdev_0123456789ab')
  const storageCall = h.fetchCalls.find((call) => call.url.startsWith('/api/storage/breakdown'))
  assert.ok(storageCall, '应读取对端空间占用')
  assert.equal(storageCall.headers['x-dsh-connection'], 'fdev_0123456789ab')

  await h.context.clearLaunchLog()
  const clearCall = h.fetchCalls.find((call) => call.url === '/api/launch-log/clear')
  assert.ok(clearCall, '清空日志应发到对端')
  assert.equal(clearCall.method, 'POST')
  assert.equal(clearCall.headers['x-dsh-connection'], 'fdev_0123456789ab')
  assert.deepEqual(JSON.parse(clearCall.body), { id: 'abcdefabcdefabcd' })
  h.context.closeLaunchLog()
})

test('本机启动项日志仍走原有 getJson/post，不因远端分支被改道', async () => {
  const h = createHarness()
  await h.context.openLaunchLog({ id: 'local1', name: '本机 web', version: '0.3.0', profile: 'web', backend: 'local' })
  await settle()
  assert.ok(h.localGet.some((path) => path.startsWith('/api/launch-log?id=local1')))
  assert.equal(h.fetchCalls.length, 0, '本机日志请求不应自动带远端作用域')
  h.context.closeLaunchLog()
})
