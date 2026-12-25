import assert from 'node:assert/strict'
import test from 'node:test'
import { showTabMenu } from '../shell/window-ipc.mjs'
import { BrowserTabs } from '../shell/tabs.mjs'

const TAB_ID = '["C:/home","1.2.3","web"]'

function menuHarness({
  lang = 'zh', managed = true, row = undefined, rows, trayAction, reloadTab = true, migrationSupported = true,
} = {}) {
  const calls = []
  let template = null
  let popupOpts = null
  const host = {
    window: { getTitle: () => 'DSH-X', isDestroyed: () => false },
    tabs: [{ target: { id: TAB_ID, managed, title: 'DSH', status: 'running', url: 'http://127.0.0.1:4000/' }, view: {} }],
    detacher: {
      available: (id) => id === TAB_ID,
      canCreateWindow: () => true,
      migrationSupported: () => migrationSupported,
      detach: (payload) => {
        calls.push(['detach', payload])
        host.detachResult = { id: payload.id, request: payload.request, status: 'success' }
      },
    },
    detachResult: null,
    render: (force) => calls.push(['render', force]),
  }
  if (reloadTab) host.reloadTab = (id) => { calls.push(['reload', id]); return true }
  const launcher = { window: { getTitle: () => 'DSH-X' }, tabs: [] }
  const launchRow = row !== undefined ? row : {
    id: 'entry-1', instanceId: 'instance-key', viewId: TAB_ID, name: 'Web', status: 'running', installed: true, busy: false,
    target: { id: TAB_ID, url: 'http://127.0.0.1:4000/', managed: true },
  }
  const state = { lang, launches: rows ?? (launchRow ? [launchRow] : []) }
  const deps = {
    Menu: { buildFromTemplate: (value) => ({ popup: (opts) => { template = value; popupOpts = opts } }) },
    getState: () => state,
    getTabs: () => launcher,
    tabHosts: () => [launcher, host],
    getInstanceViews: () => ({ targets: new Map(host.tabs.map((tab) => [tab.target.id, tab])) }),
    ...(trayAction === undefined ? { trayAction: (body) => { calls.push(['tray', body]); return Promise.resolve() } } : { trayAction }),
  }
  return {
    host, calls,
    open(request = 7) {
      template = null
      popupOpts = null
      showTabMenu({ id: TAB_ID, request }, false, host, deps)
      return {
        template,
        find: (label) => template?.find((item) => item.label === label),
        close: () => popupOpts?.callback(),
      }
    },
  }
}

const settle = () => new Promise((resolve) => setImmediate(resolve))

test('实例标签菜单提供刷新页面与重启实例，刷新只重载目标标签并回执解锁页面忙碌态', () => {
  const h = menuHarness()
  const menu = h.open()
  assert.deepEqual(menu.template.map((item) => item.label || item.type), ['刷新实例页面', '重启实例', 'separator', '移到新窗口', '移到启动器窗口'])
  assert.equal(menu.find('刷新实例页面').enabled, true)
  menu.find('刷新实例页面').click()
  assert.deepEqual(h.calls.filter(([kind]) => kind === 'reload'), [['reload', TAB_ID]])
  assert.equal(h.calls.some(([kind]) => kind === 'detach'), false)
  menu.close()
  assert.deepEqual(h.host.detachResult, { id: TAB_ID, request: 7, status: 'cancelled' })
  assert.equal(h.calls.some(([kind]) => kind === 'render'), true)
})

test('重启实例复用托盘重启请求，提交后禁用并阻止重复点击，落定后恢复可用', async () => {
  let release
  const h = menuHarness({
    trayAction: (body) => { h.calls.push(['tray', body]); return new Promise((resolve) => { release = resolve }) },
  })
  const menu = h.open()
  menu.find('重启实例').click()
  assert.deepEqual(h.calls.find(([kind]) => kind === 'tray'), ['tray', {
    id: 'entry-1', instanceId: 'instance-key', action: 'restart', targetId: TAB_ID,
  }])
  // 菜单关闭时的回执用于解除页面菜单按钮忙碌态，不应覆盖重启请求本身
  menu.close()
  assert.deepEqual(h.host.detachResult, { id: TAB_ID, request: 7, status: 'cancelled' })

  const pending = h.open()
  assert.equal(pending.find('重启实例'), undefined)
  assert.equal(pending.find('正在重启实例…').enabled, false)
  pending.find('正在重启实例…').click()
  assert.equal(h.calls.filter(([kind]) => kind === 'tray').length, 1, '重启未落定前不得重复提交')

  release({ ok: true })
  await settle()
  const ready = h.open()
  assert.equal(ready.find('重启实例').enabled, true)
  assert.equal(ready.find('正在重启实例…'), undefined)
})

test('实例不在运行、忙碌、未安装或状态对不上时禁用重启；缺少查询能力时禁用刷新', () => {
  const cases = [
    { row: null },
    { row: { id: 'entry-1', instanceId: 'key', viewId: TAB_ID, name: 'Web', status: 'stopped', installed: true, busy: false, target: null } },
    { row: { id: 'entry-1', instanceId: 'key', viewId: TAB_ID, name: 'Web', status: 'starting', installed: true, busy: false, target: { id: TAB_ID } } },
    { row: { id: 'entry-1', instanceId: 'key', viewId: TAB_ID, name: 'Web', status: 'running', installed: true, busy: true, target: { id: TAB_ID } } },
    { row: { id: 'entry-1', instanceId: 'key', viewId: TAB_ID, name: 'Web', status: 'running', installed: false, busy: false, target: { id: TAB_ID } } },
    { row: { id: 'entry-1', instanceId: 'key', viewId: TAB_ID, name: 'Web', status: 'running', installed: true, busy: false, target: { id: 'other-tab' } } },
  ]
  for (const { row } of cases) {
    const h = menuHarness({ row })
    assert.equal(h.open().find('重启实例').enabled, false, JSON.stringify(row))
  }
  const noAction = menuHarness({ trayAction: null })
  assert.equal(noAction.open().find('重启实例').enabled, false)
  const noReload = menuHarness({ reloadTab: false })
  assert.equal(noReload.open().find('刷新实例页面').enabled, false)
})

test('非实例标签不显示实例操作，不能跨窗迁移时仍保留实例操作但隐藏移动项', () => {
  const plain = menuHarness({ managed: false })
  const plainMenu = plain.open()
  assert.equal(plainMenu.find('刷新实例页面'), undefined)
  assert.equal(plainMenu.find('重启实例'), undefined)
  assert.deepEqual(plainMenu.template.map((item) => item.label), ['移到新窗口', '移到启动器窗口'])

  const instanceUnmovable = menuHarness({ migrationSupported: false })
  const onlyInstance = instanceUnmovable.open()
  assert.deepEqual(onlyInstance.template.map((item) => item.label), ['刷新实例页面', '重启实例'])

  const plainUnmovable = menuHarness({ managed: false, migrationSupported: false })
  const empty = plainUnmovable.open()
  assert.equal(empty.template, null)
  assert.deepEqual(plainUnmovable.host.detachResult, { id: TAB_ID, request: 7, status: 'cancelled' })
})

test('英文界面显示对应菜单文案', () => {
  const menu = menuHarness({ lang: 'en' }).open()
  assert.deepEqual(menu.template.map((item) => item.label || item.type), ['Reload Instance Page', 'Restart Instance', 'separator', 'Move to New Window', 'Move to Launcher Window'])
})

test('BrowserTabs.reloadTab 只重载指定标签，卸载中的标签走恢复流程，不切换当前选中页', () => {
  let restored = null
  const window = {
    isDestroyed: () => false,
    webContents: { isDestroyed: () => false, reload() {}, focus() {}, executeJavaScript: async () => 0 },
    contentView: { addChildView() {}, removeChildView() {} },
  }
  const tabs = new BrowserTabs(window, { restore: (tab) => { restored = tab }, reveal() {} })
  const reloads = []
  const make = (id, patch = {}) => ({
    target: { id, managed: true }, view: { webContents: { isDestroyed: () => false, reload: () => reloads.push(id) } }, ...patch,
  })
  const a = make('a'), b = make('b'), c = make('c', { discarded: true, view: null })
  tabs.tabs = [a, b, c]
  tabs.selected = 'a'
  assert.equal(tabs.reloadTab('b'), true)
  assert.deepEqual(reloads, ['b'])
  assert.equal(tabs.selected, 'a')
  assert.equal(tabs.reloadTab('c'), true)
  assert.equal(restored, c)
  assert.equal(tabs.reloadTab('missing'), false)
})
