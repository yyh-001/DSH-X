/**
 * 原生文件拖出（shell/file-drag.mjs）的纯 Node 用例。
 *
 * 外壳模块不顶层 import electron，ipcMain / app / nativeImage / assertOwner 都由假对象注入；
 * 真实临时目录用 os.tmpdir() 下的 mkdtemp，断言 Excel/Explorer 侧真正关心的东西：
 * 文件字节、唯一目录、图标兜底、清理时机、owner 归属和额度上限。
 */
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { FILE_DRAG_IPC, installFileDrag } from '../shell/file-drag.mjs'

const MODULE_FILE = fileURLToPath(new URL('../shell/file-drag.mjs', import.meta.url))
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms) })

async function exists(path) {
  try { await stat(path); return true } catch { return false }
}

async function waitFor(check, timeout = 2000) {
  const started = Date.now()
  while (Date.now() - started < timeout) {
    if (await check()) return
    await sleep(10)
  }
  assert.fail(`condition not met within ${timeout}ms`)
}

async function setup(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-x-file-drag-test-'))
  const handlers = new Map()
  const removedChannels = []
  const drags = []
  const iconsAsked = []
  const emptyIcon = { kind: 'empty-icon' }
  const ipcMain = {
    handle(channel, fn) { handlers.set(channel, fn) },
    removeHandler(channel) {
      removedChannels.push(channel)
      handlers.delete(channel)
    },
  }
  const nativeImage = { createEmpty: () => emptyIcon }
  const ownerA = { label: 'A', startDrag(item) { drags.push({ owner: 'A', item }) } }
  const ownerB = { label: 'B', startDrag(item) { drags.push({ owner: 'B', item }) } }
  const app = {
    getPath(name) {
      assert.equal(name, 'temp', '外壳只向 app 要临时目录')
      return root
    },
    async getFileIcon(file, opts) {
      iconsAsked.push({ file, opts })
      return { file }
    },
  }
  let activeOwner = ownerA
  let customAssertOwner = options.assertOwner || null
  const assertOwner = (event) => {
    if (event?.deny) throw new Error('file drag: rejected sender')
    if (customAssertOwner !== null) return customAssertOwner(event)
    return event?.owner ?? activeOwner
  }
  const drag = installFileDrag({
    ipcMain,
    app,
    nativeImage,
    assertOwner,
    retentionMs: options.retentionMs ?? 60_000,
    readyTimeoutMs: options.readyTimeoutMs ?? 0,
    maxBytes: options.maxBytes,
    maxFiles: options.maxFiles,
  })
  function invoke(channel, event, ...args) {
    const fn = handlers.get(channel)
    assert.equal(typeof fn, 'function', `未注册 IPC handler: ${channel}`)
    return fn(event, ...args)
  }
  t.after(async () => {
    await drag.dispose()
    await rm(root, { recursive: true, force: true })
  })
  return {
    root, handlers, removedChannels, drags, iconsAsked, app, nativeImage, emptyIcon, drag, invoke,
    owner: ownerA,
    otherOwner: ownerB,
    setOwner: (value) => { activeOwner = value },
    setAssertOwner: (value) => { customAssertOwner = value },
    ownerEvent: () => ({ owner: ownerA }),
  }
}

test('FILE_DRAG_IPC：常量、纯 Node 模块、注册与 dispose 注销', async (t) => {
  const source = readFileSync(MODULE_FILE, 'utf8')
  assert.doesNotMatch(source, /from\s+['"]electron['"]/, '不得静态 import electron')
  assert.doesNotMatch(source, /require\(\s*['"]electron['"]\s*\)/, '不得 require electron')
  assert.doesNotMatch(source, /import\(\s*['"]electron['"]\s*\)/, '不得动态 import electron')
  assert.equal(typeof installFileDrag, 'function')

  assert.deepEqual({ ...FILE_DRAG_IPC }, {
    prepare: 'dsh-x:file-drag-prepare',
    cancel: 'dsh-x:file-drag-cancel',
    start: 'dsh-x:file-drag-start',
    release: 'dsh-x:file-drag-release',
  })
  assert.ok(Object.isFrozen(FILE_DRAG_IPC), '频道表不可被调用方改写')

  const h = await setup(t)
  for (const channel of Object.values(FILE_DRAG_IPC)) assert.ok(h.handlers.has(channel))
  await h.drag.dispose()
  for (const channel of Object.values(FILE_DRAG_IPC)) {
    assert.ok(h.removedChannels.includes(channel), `dispose 应注销 ${channel}`)
    assert.ok(!h.handlers.has(channel))
  }
  await h.drag.dispose()
  assert.equal(h.removedChannels.filter((channel) => channel === FILE_DRAG_IPC.prepare).length, 1, 'dispose 幂等')
})

test('bytes：写入唯一临时文件，startDrag 成功后保留宽限再清理', async (t) => {
  const h = await setup(t, { retentionMs: 40 })
  const event = h.ownerEvent()
  const bytes = new TextEncoder().encode('hello drag')
  const handle = await h.invoke(FILE_DRAG_IPC.prepare, event, {
    kind: 'bytes', bytes, name: '报告.txt', mediaType: 'text/plain', outputExtension: 'txt',
  }, 'req-1')
  assert.equal(typeof handle, 'string')
  assert.equal(h.iconsAsked.length, 1)
  const file = h.iconsAsked[0].file
  assert.ok(file.startsWith(h.root), '导出文件应在 app temp 下')
  assert.equal(basename(file), '报告.txt')
  assert.deepEqual(new Uint8Array(await readFile(file)), bytes)
  assert.deepEqual(h.iconsAsked[0].opts, { size: 'normal' })

  // 同名文件用不同句柄/不同临时目录，互不覆盖。
  const handle2 = await h.invoke(FILE_DRAG_IPC.prepare, event, {
    kind: 'bytes', bytes: new Uint8Array([1, 2, 3]), name: '报告.txt', mediaType: 'text/plain',
  }, 'req-2')
  const file2 = h.iconsAsked[1].file
  assert.notEqual(dirname(file2), dirname(file))
  assert.equal(basename(file2), '报告.txt')
  assert.deepEqual(new Uint8Array(await readFile(file2)), new Uint8Array([1, 2, 3]))

  // 未 start 就 release：立刻回收；之后重复 start/release 幂等。
  await h.invoke(FILE_DRAG_IPC.release, event, handle2)
  assert.equal(await exists(dirname(file2)), false)
  assert.equal(await h.invoke(FILE_DRAG_IPC.start, event, handle2), false)
  await h.invoke(FILE_DRAG_IPC.release, event, handle2)

  assert.equal(await h.invoke(FILE_DRAG_IPC.start, event, handle), true)
  assert.equal(h.drags.length, 1)
  assert.equal(h.drags[0].owner, 'A')
  assert.equal(h.drags[0].item.file, file)
  assert.deepEqual(h.drags[0].item.icon, { file })
  // 已开始拖的句柄不能二次 start；release 后仍保留宽限，不能被立刻删掉。
  assert.equal(await h.invoke(FILE_DRAG_IPC.start, event, handle), false)
  await h.invoke(FILE_DRAG_IPC.release, event, handle)
  assert.equal(await exists(file), true, 'startDrag 成功后 release 不应立刻删文件')

  await waitFor(async () => !(await exists(dirname(file))))
  await waitFor(async () => (await readdir(h.root)).length === 0)
})

test('限制：总字节、文件数、参数与重复 requestId', async (t) => {
  const h = await setup(t, { maxBytes: 10, maxFiles: 2 })
  const event = h.ownerEvent()
  const bytes = (size) => new Uint8Array(size).fill(65)
  const prepare = (source, requestId) => h.invoke(FILE_DRAG_IPC.prepare, event, source, requestId)

  await assert.rejects(prepare({ kind: 'bytes', bytes: bytes(11), mediaType: 'text/plain' }, 'too-big'), /limit/i)
  await assert.rejects(prepare({ kind: 'bytes', bytes: 'not-bytes', mediaType: 'text/plain' }, 'bad-bytes'), /Invalid file drag request/)
  await assert.rejects(prepare({ kind: 'bytes', bytes: bytes(1), mediaType: 7 }, 'bad-media'), /Invalid file drag request/)
  await assert.rejects(prepare({ kind: 'bytes', bytes: bytes(1) }, 'no-media'), /Invalid file drag request/)
  await assert.rejects(prepare({ kind: 'bytes', bytes: bytes(1), mediaType: 'text/plain', name: 3 }, 'bad-name'), /Invalid file drag request/)
  for (const bad of ['', 'x'.repeat(129), 42, null]) {
    await assert.rejects(prepare({ kind: 'bytes', bytes: bytes(1), mediaType: 'text/plain' }, bad), /request identity/i)
  }

  const h1 = await prepare({ kind: 'bytes', bytes: bytes(4), mediaType: 'text/plain', name: 'a.bin' }, 'r1')
  assert.equal(typeof h1, 'string')
  await assert.rejects(prepare({ kind: 'bytes', bytes: bytes(1), mediaType: 'text/plain' }, 'r1'), /duplicate request identity/i)

  const h2 = await prepare({ kind: 'bytes', bytes: bytes(4), mediaType: 'text/plain', name: 'b.bin' }, 'r2')
  assert.equal(typeof h2, 'string')
  // 已挂 2 个句柄，总字节 8：再来 1 字节会先撞数量上限。
  await assert.rejects(prepare({ kind: 'bytes', bytes: bytes(1), mediaType: 'text/plain' }, 'r3'), /too many pending files/i)

  await h.invoke(FILE_DRAG_IPC.release, event, h2)
  // h2 释放后：总字节 4 + 7 = 11 > 10。
  await assert.rejects(prepare({ kind: 'bytes', bytes: bytes(7), mediaType: 'text/plain' }, 'r3'), /storage limit exceeded/i)
  const h3 = await prepare({ kind: 'bytes', bytes: bytes(6), mediaType: 'text/plain', name: 'c.bin' }, 'r3')
  assert.equal(typeof h3, 'string')

  // 重复/未知句柄的操作幂等。
  assert.equal(await h.invoke(FILE_DRAG_IPC.start, event, h3), true)
  assert.equal(await h.invoke(FILE_DRAG_IPC.start, event, h3), false)
  assert.equal(await h.invoke(FILE_DRAG_IPC.start, event, 'no-such-handle'), false)
  assert.equal(await h.invoke(FILE_DRAG_IPC.start, event, 123), false)
  await h.invoke(FILE_DRAG_IPC.release, event, 'no-such-handle')
  await h.invoke(FILE_DRAG_IPC.cancel, event, 'no-such-request')
  await h.invoke(FILE_DRAG_IPC.cancel, event, 123)
  await h.invoke(FILE_DRAG_IPC.release, event, h1)
  await h.invoke(FILE_DRAG_IPC.release, event, h3)
})

test('resource：返回 undefined，不占额度，同 requestId 可回退为 bytes', async (t) => {
  const h = await setup(t, { maxBytes: 8, maxFiles: 1 })
  const event = h.ownerEvent()
  const resource = await h.invoke(FILE_DRAG_IPC.prepare, event, {
    kind: 'resource',
    address: 'dsh://resource/session-1/attachment-2',
    mediaType: 'image/png',
    name: 'a.png',
    outputExtension: 'png',
    sha256: 'a'.repeat(64),
    size: 3,
  }, 'same-id')
  assert.equal(resource, undefined, '主进程拿不到授权地址，交给上游回退 bytes')
  assert.equal((await readdir(h.root)).length, 0, 'resource 不应建临时目录')
  assert.equal(h.iconsAsked.length, 0)

  // 上游 FileTransfers 捕获 undefined 后用同一 requestId 回退 bytes：不应被占用/额度卡住。
  const handle = await h.invoke(FILE_DRAG_IPC.prepare, event, {
    kind: 'bytes', bytes: new Uint8Array([9, 8, 7]), mediaType: 'image/png', name: 'a.img', outputExtension: 'png',
  }, 'same-id')
  assert.equal(typeof handle, 'string')
  assert.equal(basename(h.iconsAsked[0].file), 'a.png')
  await h.invoke(FILE_DRAG_IPC.release, event, handle)
  assert.equal((await readdir(h.root)).length, 0)

  await assert.rejects(h.invoke(FILE_DRAG_IPC.prepare, event, { kind: 'other', mediaType: 'text/plain' }, 'x'), /Invalid file drag request/)
  await assert.rejects(h.invoke(FILE_DRAG_IPC.prepare, event, { kind: 'resource', mediaType: 1 }, 'y'), /Invalid file drag request/)
})

test('cancel：中止写入中的请求，并回收未使用的就绪句柄', async (t) => {
  const h = await setup(t)
  const event = h.ownerEvent()

  // 1) 写入后卡在 getFileIcon：cancel 应让 prepare 最终拒绝并清掉已落盘的目录。
  const originalIcon = h.app.getFileIcon
  let releaseIcon
  let iconStarted
  const iconGate = new Promise((resolve) => { iconStarted = resolve })
  h.app.getFileIcon = (file, opts) => new Promise((resolve) => {
    iconStarted()
    releaseIcon = () => resolve(originalIcon.call(h.app, file, opts))
  })
  const pending = h.invoke(FILE_DRAG_IPC.prepare, event, {
    kind: 'bytes', bytes: new Uint8Array([7, 8]), mediaType: 'application/octet-stream', name: 'slow.bin',
  }, 'slow')
  await iconGate
  assert.equal(typeof releaseIcon, 'function', '写入应已完成并进入取图标阶段')
  assert.equal((await readdir(h.root)).length, 1, '此时临时目录已建好')
  const cancelled = assert.rejects(pending, /File preparation cancelled/)
  await h.invoke(FILE_DRAG_IPC.cancel, event, 'slow')
  assert.equal(typeof releaseIcon, 'function')
  releaseIcon()
  await cancelled
  await waitFor(async () => (await readdir(h.root)).length === 0)
  // 取消后 requestId 与额度已释放，可复用同一个 id。
  h.app.getFileIcon = originalIcon
  const reused = await h.invoke(FILE_DRAG_IPC.prepare, event, {
    kind: 'bytes', bytes: new Uint8Array([1]), mediaType: 'text/plain', name: 'reused.txt',
  }, 'slow')
  assert.equal(typeof reused, 'string')
  await h.invoke(FILE_DRAG_IPC.release, event, reused)

  // 2) 已就绪未使用：cancel 立刻回收，start 返回 false，release 不再出错。
  const ready = await h.invoke(FILE_DRAG_IPC.prepare, event, {
    kind: 'bytes', bytes: new Uint8Array([9]), mediaType: 'text/plain', name: 'ready.txt',
  }, 'ready')
  const readyFile = h.iconsAsked.at(-1).file
  assert.equal(await exists(readyFile), true)
  await h.invoke(FILE_DRAG_IPC.cancel, event, 'ready')
  assert.equal(await exists(dirname(readyFile)), false)
  assert.equal(await h.invoke(FILE_DRAG_IPC.start, event, ready), false)
  await h.invoke(FILE_DRAG_IPC.release, event, ready)
})

test('非 owner：assertOwner 抛错/返回别 owner 均被拒绝，不误删别窗文件', async (t) => {
  const h = await setup(t)
  const a = { owner: h.owner }
  const b = { owner: h.otherOwner }
  const denied = { deny: true }
  const attempts = [
    [FILE_DRAG_IPC.prepare, [{ kind: 'bytes', bytes: new Uint8Array([1]), mediaType: 'text/plain' }, 'x']],
    [FILE_DRAG_IPC.cancel, ['x']],
    [FILE_DRAG_IPC.start, ['x']],
    [FILE_DRAG_IPC.release, ['x']],
  ]
  for (const [channel, args] of attempts) {
    await assert.rejects(h.invoke(channel, denied, ...args), /rejected sender/, `${channel} 必须经 assertOwner`)
  }

  const handle = await h.invoke(FILE_DRAG_IPC.prepare, a, {
    kind: 'bytes', bytes: new Uint8Array([1, 2]), mediaType: 'text/plain', name: 'a.txt',
  }, 'req-a')
  const file = h.iconsAsked[0].file
  // B 拿着 A 的 handle / requestId 来操作：start false、release 与 cancel 不生效。
  assert.equal(await h.invoke(FILE_DRAG_IPC.start, b, handle), false)
  assert.equal(h.drags.length, 0)
  await h.invoke(FILE_DRAG_IPC.release, b, handle)
  await h.invoke(FILE_DRAG_IPC.cancel, b, 'req-a')
  assert.equal(await exists(file), true, '别窗不能回收 A 的文件')
  // A 自己仍可正常拖出。
  assert.equal(await h.invoke(FILE_DRAG_IPC.start, a, handle), true)
  assert.equal(h.drags.length, 1)
  assert.equal(h.drags[0].owner, 'A')
  await h.invoke(FILE_DRAG_IPC.release, a, handle)

  // assertOwner 不抛错但返回另一个 owner：句柄归属不符，start 仍为 false。
  const handle2 = await h.invoke(FILE_DRAG_IPC.prepare, a, {
    kind: 'bytes', bytes: new Uint8Array([3]), mediaType: 'text/plain', name: 'b.txt',
  }, 'req-b')
  const file2 = h.iconsAsked.at(-1).file
  h.setOwner(h.otherOwner)
  assert.equal(await h.invoke(FILE_DRAG_IPC.start, {}, handle2), false)
  assert.equal(h.drags.length, 1)
  h.setOwner(h.owner)
  assert.equal(await exists(file2), true)
  // 原 owner 的 release 才生效。
  await h.invoke(FILE_DRAG_IPC.release, a, handle2)
  assert.equal(await exists(file2), false)
})

test('icon 兜底、start 校验文件存在与 startDrag 失败清理', async (t) => {
  const h = await setup(t)
  const event = h.ownerEvent()

  // getFileIcon 拒绝：用 nativeImage.createEmpty() 兜底，仍可拖出。
  const originalIcon = h.app.getFileIcon
  h.app.getFileIcon = async () => { throw new Error('no icon') }
  const first = await h.invoke(FILE_DRAG_IPC.prepare, event, {
    kind: 'bytes', bytes: new Uint8Array([1]), mediaType: 'application/octet-stream', name: 'a.bin',
  }, 'icon-fail')
  assert.equal(typeof first, 'string')
  assert.equal(await h.invoke(FILE_DRAG_IPC.start, event, first), true)
  assert.equal(h.drags[0].item.icon, h.emptyIcon, '图标取不到时应传空图标')

  // 文件被外部工具删掉：start 返回 false 并清掉句柄。
  h.app.getFileIcon = originalIcon
  const second = await h.invoke(FILE_DRAG_IPC.prepare, event, {
    kind: 'bytes', bytes: new Uint8Array([2]), mediaType: 'application/octet-stream', name: 'gone.bin',
  }, 'gone')
  const secondFile = h.iconsAsked.at(-1).file
  await rm(dirname(secondFile), { recursive: true, force: true })
  assert.equal(await h.invoke(FILE_DRAG_IPC.start, event, second), false)
  await h.invoke(FILE_DRAG_IPC.release, event, second)

  // startDrag 抛错：返回 false 且立刻回收临时文件，重复 start 仍为 false。
  const third = await h.invoke(FILE_DRAG_IPC.prepare, event, {
    kind: 'bytes', bytes: new Uint8Array([3]), mediaType: 'application/octet-stream', name: 'boom.bin',
  }, 'boom')
  const thirdFile = h.iconsAsked.at(-1).file
  h.owner.startDrag = () => { throw new Error('drag failed') }
  assert.equal(await h.invoke(FILE_DRAG_IPC.start, event, third), false)
  assert.equal(await exists(dirname(thirdFile)), false)
  assert.equal(await h.invoke(FILE_DRAG_IPC.start, event, third), false)
})

test('未使用句柄的超时回收', async (t) => {
  const h = await setup(t, { readyTimeoutMs: 30 })
  const event = h.ownerEvent()
  const handle = await h.invoke(FILE_DRAG_IPC.prepare, event, {
    kind: 'bytes', bytes: new Uint8Array([1]), mediaType: 'text/plain', name: 'idle.txt',
  }, 'idle')
  const file = h.iconsAsked[0].file
  assert.equal(typeof handle, 'string')
  await waitFor(async () => !(await exists(dirname(file))))
  assert.equal(await h.invoke(FILE_DRAG_IPC.start, event, handle), false)
})

test('dispose：退出时中止在途写入、清空临时文件并注销 IPC', async (t) => {
  const h = await setup(t)
  const event = h.ownerEvent()
  const ready = await h.invoke(FILE_DRAG_IPC.prepare, event, {
    kind: 'bytes', bytes: new Uint8Array([1, 2, 3]), mediaType: 'text/plain', name: 'dispose.txt',
  }, 'dispose-ready')
  const readyFile = h.iconsAsked[0].file
  assert.equal(typeof ready, 'string')

  // 一个卡在取图标的在途 prepare：dispose 应先中止它，等它自己清掉临时目录，再清 ready 句柄。
  const originalIcon = h.app.getFileIcon
  let releaseIcon
  let iconStarted
  const gate = new Promise((resolve) => { iconStarted = resolve })
  h.app.getFileIcon = (file, opts) => new Promise((resolve) => {
    iconStarted()
    releaseIcon = () => resolve(originalIcon.call(h.app, file, opts))
  })
  const inflight = h.invoke(FILE_DRAG_IPC.prepare, event, {
    kind: 'bytes', bytes: new Uint8Array([4]), mediaType: 'text/plain', name: 'inflight.txt',
  }, 'dispose-inflight')
  await gate
  const failed = assert.rejects(inflight, /File drag closed|File preparation cancelled/)
  const disposing = h.drag.dispose()
  releaseIcon()
  await failed
  await disposing

  assert.equal(await exists(dirname(readyFile)), false, '就绪句柄的目录应被清掉')
  await waitFor(async () => (await readdir(h.root)).length === 0)
  for (const channel of Object.values(FILE_DRAG_IPC)) assert.ok(h.removedChannels.includes(channel))
  await h.drag.dispose() // 幂等
})
