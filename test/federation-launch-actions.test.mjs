/**
 * 首页多端互通启动项（DESKTOP-xxx 行）：和本机启动项一样提供
 * 管理实例 / 查看日志 / 编辑启动项 / 重启 / 停止，并通过 x-dsh-connection 读取对端完整状态。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

const code = readFileSync(new URL('../src/public/federation-launch.js', import.meta.url), 'utf8')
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

function createHarness({ stateStatus = 200 } = {}) {
  const deviceId = 'fdev_0123456789ab'
  const listeners = {}
  const calls = []
  const errors = []
  const opened = []
  let refreshHomeCount = 0
  const document = {
    readyState: 'loading',
    addEventListener(type, listener) { (listeners[type] ||= []).push(listener) },
    removeEventListener() {},
    createElement(tag) {
      return {
        tagName: String(tag).toUpperCase(), className: '', style: {}, dataset: {}, children: [],
        setAttribute() {}, append(...nodes) { this.children.push(...nodes) }, remove() {},
        addEventListener() {}, set textContent(value) { this._text = value }, get textContent() { return this._text || '' },
      }
    },
    body: { append() {} },
  }
  const overview = {
    enabled: true,
    devices: [{
      deviceId,
      name: 'DESKTOP-VVK1FOG',
      online: true,
      transport: 'direct',
      launches: [
        { id: 'abcdefabcdefabcd', name: 'Office DSH', version: '0.3.0', profile: 'web', runningKey: '0000000000000000', autoLaunch: false },
        { id: '1111222233334444', name: 'Office Test', version: 'auto', profile: 'test', runningKey: '', autoLaunch: true },
      ],
      instances: [
        { key: '0000000000000000', version: '0.3.0', profile: 'web', status: 'running' },
      ],
    }],
  }
  const peerState = {
    dshHome: 'C:\\Users\\office\\.dsh',
    launchPresets: [
      {
        id: 'abcdefabcdefabcd', name: 'Office DSH', icon: 'rocket', version: '0.3.0', profile: 'web',
        environment: 'env_office_1', dshHome: 'C:\\Users\\office\\.dsh', autoLaunch: false,
        proxyMode: 'manual', proxyUrl: 'http://127.0.0.1:7890', backend: 'local',
      },
      {
        id: '1111222233334444', name: 'Office Test', icon: 'terminal', version: 'auto', profile: 'test',
        environment: 'env_office_2', dshHome: 'C:\\Users\\office\\.other-dsh', autoLaunch: true, backend: 'local',
      },
    ],
    // 对端 /api/state 的真实实例结构用 remoteKey（摘要快照里才叫 key）
    instances: [{ remoteKey: '0000000000000000', version: '0.3.0', profile: 'web', status: 'running' }],
  }
  const fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || 'GET', headers: { ...(init.headers || {}) }, body: init.body })
    if (String(url).startsWith('/api/federation/overview')) return response(overview)
    if (String(url) === '/api/state') {
      if (init.headers?.['x-dsh-connection'] !== deviceId) return response({ error: 'missing scope' }, 400)
      if (stateStatus !== 200) return response({ error: '对端设备当前离线' }, stateStatus)
      return response(peerState)
    }
    return response({ ok: true })
  }
  const t = (zh, vars) => {
    let out = String(zh ?? '')
    for (const [name, value] of Object.entries(vars || {})) out = out.split(`{${name}}`).join(String(value))
    return out
  }
  const context = vm.createContext({
    document,
    fetch,
    t,
    setTimeout,
    clearTimeout,
    console,
    notifyError: (error) => errors.push(error?.message || String(error)),
    refreshLaunchHome: () => { refreshHomeCount += 1 },
    openEnvironmentDetail: async (target, entry) => { opened.push({ kind: 'manage', target, entry }) },
    openEnvLaunchConfig: async (entry) => { opened.push({ kind: 'edit', entry }) },
    openLaunchLog: async (entry) => { opened.push({ kind: 'logs', entry }) },
  })
  context.window = context
  context.globalThis = context
  vm.runInContext(code, context, { filename: 'federation-launch.js' })
  const click = (dataset) => {
    const button = { dataset, disabled: false }
    const event = { target: { closest: (selector) => (selector === '[data-fed-action]' ? button : null) }, preventDefault() {} }
    for (const listener of listeners.click || []) listener(event)
    return button
  }
  return {
    deviceId, context, listeners, calls, errors, opened, click,
    get refreshHomeCount() { return refreshHomeCount },
  }
}

test('多端互通启动项行：停止/运行都露出与本机同权的管理、日志、编辑按钮', async () => {
  const h = createHarness()
  await h.context.refreshFederationOverview()
  await settle()
  const markup = h.context.federationLaunchMarkup()
  assert.match(markup, /Office DSH/)
  assert.match(markup, /DESKTOP-VVK1FOG/)
  // 运行中的项：管理/日志/编辑 + 重启/停止 + 打开
  assert.match(markup, /data-fed-action="manage"[^>]*title="管理实例"/)
  assert.match(markup, /data-fed-action="logs"[^>]*data-fed-launch="abcdefabcdefabcd"/)
  assert.match(markup, /data-fed-action="edit"[^>]*data-fed-launch="abcdefabcdefabcd"/)
  assert.match(markup, /data-fed-action="restart"[^>]*data-fed-key="0000000000000000"/)
  assert.match(markup, /data-fed-action="stop"[^>]*data-fed-key="0000000000000000"/)
  assert.match(markup, /data-fed-action="open"[^>]*data-fed-key="0000000000000000"/)
  // 已停止的项：仍有管理/日志/编辑，但只有启动，没有停止/重启
  const stoppedRow = markup.slice(markup.indexOf('data-launch-key="fed:fdev_0123456789ab:1111222233334444"'))
  assert.match(stoppedRow, /data-fed-action="manage"[^>]*data-fed-launch="1111222233334444"/)
  assert.match(stoppedRow, /data-fed-action="logs"[^>]*data-fed-launch="1111222233334444"/)
  assert.match(stoppedRow, /data-fed-action="edit"[^>]*data-fed-launch="1111222233334444"/)
  assert.match(stoppedRow, /data-fed-action="start"[^>]*data-fed-launch="1111222233334444"/)
  assert.doesNotMatch(stoppedRow, /data-fed-action="stop"|data-fed-action="restart"/)
  assert.deepEqual(JSON.parse(JSON.stringify(h.context.federationLaunchDevices())), [{
    deviceId: h.deviceId, name: 'DESKTOP-VVK1FOG', online: true, transport: 'direct', version: '', error: '',
  }])
})

test('多端互通启动项行：管理实例、日志、编辑均按对端完整启动项走设备作用域', async () => {
  const h = createHarness()
  await h.context.refreshFederationOverview()
  await settle()

  // 管理实例 → 选中对端 environment，作用域标记是 fedDeviceId，不是 entry.connectionId
  h.click({ fedAction: 'manage', fedDevice: h.deviceId, fedLaunch: 'abcdefabcdefabcd' })
  await settle()
  const manage = h.opened.find((item) => item.kind === 'manage')
  assert.ok(manage, '应打开实例管理弹窗')
  assert.equal(manage.target, 'env_office_1')
  assert.equal(manage.entry.fedDeviceId, h.deviceId)
  assert.equal(manage.entry.fedDeviceName, 'DESKTOP-VVK1FOG')
  assert.equal(manage.entry.id, 'abcdefabcdefabcd')
  assert.equal(manage.entry.backend, 'local', '保留对端原始 backend 供保存回写')
  assert.equal(manage.entry.environment, 'env_office_1')
  assert.equal(manage.entry.connectionId, undefined)
  const stateCall = h.calls.find((call) => call.url === '/api/state')
  assert.equal(stateCall.headers['x-dsh-connection'], h.deviceId)

  // 编辑 → 对端完整预设（图标/代理/环境都在）+ 互通归属标记
  h.click({ fedAction: 'edit', fedDevice: h.deviceId, fedLaunch: 'abcdefabcdefabcd' })
  await settle()
  const edit = h.opened.find((item) => item.kind === 'edit')
  assert.ok(edit, '应打开启动项编辑框')
  assert.equal(edit.entry.fedDeviceId, h.deviceId)
  assert.equal(edit.entry.icon, 'rocket')
  assert.equal(edit.entry.proxyMode, 'manual')
  assert.equal(edit.entry.proxyUrl, 'http://127.0.0.1:7890')
  assert.equal(edit.entry.environment, 'env_office_1')
  assert.equal(edit.entry.dshHome, 'C:\\Users\\office\\.dsh')

  // 日志 → 标准日志弹窗，带对端运行版本（auto 项也能拿到）
  h.click({ fedAction: 'logs', fedDevice: h.deviceId, fedLaunch: 'abcdefabcdefabcd' })
  await settle()
  const logs = h.opened.find((item) => item.kind === 'logs')
  assert.ok(logs, '应打开标准启动项日志弹窗')
  assert.equal(logs.entry.fedDeviceId, h.deviceId)
  assert.equal(logs.entry.id, 'abcdefabcdefabcd')
  assert.equal(logs.entry.version, '0.3.0')
  assert.equal(logs.entry.fedRunningVersion, '0.3.0')

  // 停止的 auto 项：日志仍能打开，没有运行版本也不影响拿 id 去对端读日志
  h.click({ fedAction: 'logs', fedDevice: h.deviceId, fedLaunch: '1111222233334444' })
  await settle()
  const stoppedLogs = h.opened.filter((item) => item.kind === 'logs').at(-1)
  assert.equal(stoppedLogs.entry.id, '1111222233334444')
  assert.equal(stoppedLogs.entry.version, 'auto')
  assert.equal(stoppedLogs.entry.fedRunningVersion, '')
})

test('多端互通启动项：对端状态读取失败时提示错误且不误开本机设置', async () => {
  const h = createHarness({ stateStatus: 503 })
  await h.context.refreshFederationOverview()
  await settle()
  h.click({ fedAction: 'edit', fedDevice: h.deviceId, fedLaunch: 'abcdefabcdefabcd' })
  await settle()
  assert.equal(h.opened.length, 0, '拿不到对端启动项时不能拿本机/空项顶替')
  assert.match(h.errors.at(-1) || '', /对端设备当前离线/)
})
