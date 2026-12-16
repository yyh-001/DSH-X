/**
 * dshDesktop 产品桥的边界：只有回环 dsh 页面能拿完整能力，外部页面只拿协议版本。
 * fileActions 的两个方法必须把请求原样转到外壳的 IPC 频道。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const read = (path) => readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url)), 'utf8')

function runPreload({ protocol = 'http:', hostname = '127.0.0.1' } = {}) {
  const exposed = {}
  const invoked = []
  const electron = {
    contextBridge: {
      exposeInMainWorld(name, value) { exposed[name] = value },
    },
    ipcRenderer: {
      on() {},
      send() {},
      invoke: (channel, ...args) => { invoked.push([channel, ...args]); return Promise.resolve({ ok: true }) },
    },
    webUtils: { getPathForFile: () => '' },
  }
  const sandbox = {
    require: (id) => {
      if (id === 'electron') return electron
      throw new Error(`unexpected require: ${id}`)
    },
    location: { protocol, hostname },
    process: { platform: 'win32', argv: ['electron'] },
    document: { documentElement: { classList: { add() {} } }, addEventListener() {} },
    console,
  }
  new vm.Script(read('shell/preload-browser.cjs'), { filename: 'shell/preload-browser.cjs' }).runInNewContext(sandbox)
  return { exposed, invoked }
}

test('回环 dsh 页面拿完整 dshDesktop；外部页面和 data 占位页只有 protocolVersion', () => {
  const loopback = runPreload()
  assert.equal(loopback.exposed.dshDesktop.protocolVersion, 1)
  assert.ok(loopback.exposed.dshDesktop.browser)
  assert.ok(loopback.exposed.dshDesktop.keyboard)
  assert.ok(loopback.exposed.dshDesktop.fileActions)
  assert.ok(loopback.exposed.dshDesktop.fileDrag)
  assert.ok(loopback.exposed.__DSH_HOST_PATHS__)
  assert.ok(loopback.exposed.dshOnboarding)

  for (const target of [{ protocol: 'https:', hostname: 'example.com' }, { protocol: 'data:', hostname: '' }]) {
    const page = runPreload(target)
    assert.deepEqual({ ...page.exposed.dshDesktop }, { protocolVersion: 1 })
    assert.equal(page.exposed.__DSH_HOST_PATHS__, undefined)
    assert.equal(page.exposed.dshOnboarding, undefined)
  }
})

test('dshDesktop.fileActions 把 save / readClipboardImage 转到外壳 IPC', async () => {
  const { exposed, invoked } = runPreload()
  const request = { url: 'https://example.com/a.png', name: 'a.png', mediaType: 'image/png', mode: 'saveAs' }
  await exposed.dshDesktop.fileActions.save(request)
  await exposed.dshDesktop.fileActions.readClipboardImage('https://cdn.example.com/a.png')
  assert.deepEqual(invoked, [
    ['dsh-x:file-save', request],
    ['dsh-x:clipboard-image-read', 'https://cdn.example.com/a.png'],
  ])
})

test('dshDesktop.fileDrag 把 prepare/cancel/start/release 转到外壳 IPC', async () => {
  const { exposed, invoked } = runPreload()
  const source = { kind: 'bytes', bytes: new Uint8Array([1, 2, 3]), mediaType: 'text/plain', name: 'a.txt' }
  await exposed.dshDesktop.fileDrag.prepare(source, 'request-1')
  exposed.dshDesktop.fileDrag.cancel('request-1')
  await exposed.dshDesktop.fileDrag.start('handle-1')
  exposed.dshDesktop.fileDrag.release('handle-1')
  assert.deepEqual(invoked.map(([channel]) => channel), [
    'dsh-x:file-drag-prepare',
    'dsh-x:file-drag-cancel',
    'dsh-x:file-drag-start',
    'dsh-x:file-drag-release',
  ])
  assert.equal(invoked[0][1], source)
  assert.equal(invoked[0][2], 'request-1')
  assert.equal(invoked[2][1], 'handle-1')
})
