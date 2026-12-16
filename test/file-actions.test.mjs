/**
 * 原生 fileActions 桥（shell/file-actions.mjs）的纯 Node 单测。
 *
 * 不依赖 Electron：用 EventEmitter 假 ipcMain/session/WebContents/item，
 * 用真实临时目录验证 Downloads 占位与去重，用假计时器验证超时和清理。
 */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  FILE_ACTIONS_IPC,
  installFileActions,
  normalizeSaveRequest,
  safeDownloadName,
} from '../shell/file-actions.mjs'

const OWNER_URL = 'http://127.0.0.1:43123/'
const ONE_MB = 1024 * 1024
const MAX_IMAGE_BYTES = 64 * ONE_MB

function createFakeTimers() {
  let nextId = 1
  const live = new Map()
  const calls = { set: 0, clear: 0 }
  const setTimeoutImpl = (fn, ms) => {
    const handle = {
      id: nextId++,
      ms,
      cleared: false,
      unrefed: false,
      unref() { this.unrefed = true },
      run() {
        if (this.cleared) return
        this.cleared = true
        live.delete(this.id)
        fn()
      },
    }
    live.set(handle.id, handle)
    calls.set += 1
    return handle
  }
  const clearTimeoutImpl = (handle) => {
    calls.clear += 1
    if (!handle) return
    handle.cleared = true
    live.delete(handle.id)
  }
  return { setTimeoutImpl, clearTimeoutImpl, live, calls }
}

function createOwner(url) {
  const owner = new EventEmitter()
  owner.destroyed = false
  owner.currentUrl = url
  owner.downloaded = []
  owner.onDownload = null
  owner.getURL = () => owner.currentUrl
  owner.downloadURL = (target) => {
    owner.downloaded.push(target)
    owner.onDownload?.(target)
  }
  return owner
}

function createHarness(t, { ownerUrl = OWNER_URL, hostUrl, downloads, fetchImpl, onDownload } = {}) {
  let dir = downloads
  if (!dir) {
    dir = mkdtempSync(join(tmpdir(), 'dsh-x-file-actions-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
  }
  const timers = createFakeTimers()
  const owner = createOwner(ownerUrl)
  owner.onDownload = onDownload
  const session = { defaultSession: new EventEmitter() }
  const handlers = new Map()
  const ipcMain = {
    handle(channel, listener) {
      assert.equal(handlers.has(channel), false, `重复注册 IPC：${channel}`)
      handlers.set(channel, listener)
    },
  }
  const app = { getPath(name) { assert.equal(name, 'downloads'); return dir } }
  const event = { sender: owner }
  const assertOwner = (received) => {
    if (received !== event) throw new Error('Rejected IPC sender')
    if (owner.destroyed) throw new Error('Owner destroyed')
    return owner
  }
  const logs = []
  installFileActions({
    ipcMain,
    session,
    app,
    assertOwner,
    ...(hostUrl === undefined ? {} : { hostUrl }),
    ...(fetchImpl === undefined ? {} : { fetchImpl }),
    setTimeoutImpl: timers.setTimeoutImpl,
    clearTimeoutImpl: timers.clearTimeoutImpl,
    log: (line) => logs.push(line),
  })
  const invoke = (channel, ...args) => {
    const handler = handlers.get(channel)
    assert.equal(typeof handler, 'function', `未注册 IPC：${channel}`)
    return handler(event, ...args)
  }
  return { dir, timers, owner, event, session, handlers, invoke, logs }
}

function createItem(url, { filename = 'download.bin', urlChain, itemUrl, throwOnSetSavePath } = {}) {
  const item = new EventEmitter()
  item.savePath = undefined
  item.saveDialogOptions = undefined
  item.savePathCalls = []
  item.cancelled = false
  item.getURLChain = () => urlChain === undefined ? [url] : urlChain
  item.getURL = () => itemUrl === undefined ? url : itemUrl
  item.getFilename = () => filename
  item.getMimeType = () => ''
  item.getSavePath = () => item.savePath
  item.setSaveDialogOptions = (options) => { item.saveDialogOptions = options }
  item.setSavePath = (path) => {
    item.savePath = path
    item.savePathCalls.push(path)
    if (throwOnSetSavePath) throw new Error(throwOnSetSavePath)
  }
  item.cancel = () => { item.cancelled = true }
  return item
}

function emitWillDownload(h, item, webContents = h.owner) {
  h.session.defaultSession.emit('will-download', {}, item, webContents)
}

function makeResponse({ status = 200, headers = {}, chunks = [] } = {}) {
  const state = { canceled: 0, released: 0, reads: 0, readerRequested: 0 }
  let index = 0
  let locked = false
  const reader = {
    async read() {
      state.reads += 1
      if (index >= chunks.length) return { done: true, value: undefined }
      return { done: false, value: chunks[index++] }
    },
    async cancel() {
      state.canceled += 1
      index = chunks.length
    },
    releaseLock() {
      state.released += 1
      locked = false
    },
  }
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get(name) { return headers[String(name).toLowerCase()] ?? null } },
    state,
    body: {
      getReader() {
        if (locked) throw new Error('reader already locked')
        locked = true
        state.readerRequested += 1
        return reader
      },
      async cancel() {
        state.canceled += 1
      },
    },
  }
}

function assertClean(h) {
  assert.equal(h.owner.listenerCount('destroyed'), 0, 'destroyed 监听应清理')
  assert.equal(h.owner.listenerCount('did-start-navigation'), 0, '导航监听应清理')
  assert.equal(h.timers.live.size, 0, '定时器应清理')
}

test('保存请求校验与下载名清洗', () => {
  assert.deepEqual(
    normalizeSaveRequest({ url: 'https://example.com/a?x=1#h', name: 'a.txt', mediaType: 'text/plain', mode: 'saveAs' }),
    { url: 'https://example.com/a?x=1#h', name: 'a.txt', mediaType: 'text/plain', mode: 'saveAs' },
  )
  assert.equal(normalizeSaveRequest({ url: 'blob:https://example.com/id', mode: 'download' }).url, 'blob:https://example.com/id')
  assert.equal(normalizeSaveRequest({ url: 'data:text/plain,hi', mode: 'download' }).url, 'data:text/plain,hi')
  for (const invalid of [
    null, [], { url: 'https://example.com/a', mode: 'open' },
    { url: 'file:///C:/a.txt', mode: 'download' },
    { url: 'javascript:alert(1)', mode: 'download' },
    { url: 'https://u:p@example.com/a', mode: 'download' },
    { url: 'https://example.com/a', mode: 'download', name: 7 },
    { url: 'https://example.com/a', mode: 'download', mediaType: [] },
  ]) {
    assert.throws(() => normalizeSaveRequest(invalid), /Invalid file save request|Unsupported file source/)
  }
  assert.equal(safeDownloadName('../a:b?.txt'), 'a_b_.txt')
  assert.equal(safeDownloadName('  evil.  '), 'evil')
  assert.equal(safeDownloadName('..', '../../fallback.txt'), 'fallback.txt')
  assert.equal(safeDownloadName('', ''), 'download')
  assert.equal(safeDownloadName('\\server\\share\\file.zip'), 'file.zip')
})

test('download 模式：自动存 Downloads、重名 (1)/(2) 去重并返回真实路径', async (t) => {
  const h = createHarness(t)
  writeFileSync(join(h.dir, 'report.txt'), 'old')
  writeFileSync(join(h.dir, 'report (1).txt'), 'old-1')
  const promise = h.invoke(FILE_ACTIONS_IPC.save, {
    url: 'https://example.com/report.txt?x=1#old', name: 'report.txt', mediaType: 'text/plain', mode: 'download',
  })
  assert.equal(h.owner.downloaded.length, 1)
  const url = h.owner.downloaded[0]
  const parsed = new URL(url)
  assert.equal(parsed.search, '?x=1')
  assert.match(parsed.hash, /^#dsh-x-download=/)
  assert.equal(h.timers.live.size, 1)
  assert.equal(h.owner.listenerCount('destroyed'), 1)
  assert.equal(h.owner.listenerCount('did-start-navigation'), 1)

  const item = createItem(url, { filename: 'server-name.bin' })
  emitWillDownload(h, item)
  const destination = join(h.dir, 'report (2).txt')
  assert.equal(item.savePath, destination)
  assert.equal(item.savePathCalls.length, 1)
  assert.equal(item.saveDialogOptions, undefined)
  assert.equal(existsSync(destination), true)
  assert.equal(h.timers.live.size, 0, 'will-download 接管后应清除等待启动的定时器')

  item.emit('done', {}, 'completed')
  assert.deepEqual(await promise, { status: 'saved', path: destination })
  assertClean(h)
  assert.equal(existsSync(join(h.dir, 'report.txt')), true)
  assert.equal(existsSync(join(h.dir, 'report (1).txt')), true)

  // pending 已删除：同一 URL 的迟到下载事件会被取消，且不会再占位。
  const late = createItem(url)
  emitWillDownload(h, late)
  assert.equal(late.cancelled, true)
  assert.equal(late.savePath, undefined)
  assert.equal(late.savePathCalls.length, 0)
})

test('download 模式：无扩展名重名递增，请求名不能逃出 Downloads', async (t) => {
  const h = createHarness(t)
  writeFileSync(join(h.dir, 'README'), 'old')
  const promise = h.invoke(FILE_ACTIONS_IPC.save, {
    url: 'https://example.com/README', name: '..\\..\\README', mode: 'download',
  })
  const url = h.owner.downloaded[0]
  const item = createItem(url)
  emitWillDownload(h, item)
  assert.equal(item.savePath, join(h.dir, 'README (1)'))
  assert.equal(item.cancelled, false)
  item.emit('done', {}, 'completed')
  assert.deepEqual(await promise, { status: 'saved', path: join(h.dir, 'README (1)') })
  assertClean(h)
})

test('saveAs：setSaveDialogOptions 使用 Downloads 默认名，完成返回路径、取消返回 cancelled', async (t) => {
  const h = createHarness(t)
  const promise = h.invoke(FILE_ACTIONS_IPC.save, {
    url: 'https://example.com/file.png#frag', name: '../sub/photo:1.png', mediaType: 'image/png', mode: 'saveAs',
  })
  const url = h.owner.downloaded[0]
  assert.notEqual(url, 'https://example.com/file.png#frag')
  const item = createItem(url, { filename: 'server-fallback.bin' })
  emitWillDownload(h, item)
  assert.deepEqual(item.saveDialogOptions, {
    defaultPath: join(h.dir, 'photo_1.png'),
    properties: ['showOverwriteConfirmation', 'createDirectory'],
  })
  assert.equal(item.savePathCalls.length, 0)
  assert.equal(existsSync(join(h.dir, 'photo_1.png')), false, 'saveAs 不应提前创建占位文件')
  assert.equal(h.timers.live.size, 0)
  const chosen = join(h.dir, 'chosen-by-user.png')
  item.savePath = chosen
  item.emit('done', {}, 'completed')
  assert.deepEqual(await promise, { status: 'saved', path: chosen })
  assertClean(h)

  const cancelledPromise = h.invoke(FILE_ACTIONS_IPC.save, {
    url: 'https://example.com/cancel.png', name: 'cancel.png', mode: 'saveAs',
  })
  const cancelledUrl = h.owner.downloaded.at(-1)
  const cancelledItem = createItem(cancelledUrl)
  emitWillDownload(h, cancelledItem)
  assert.equal(cancelledItem.saveDialogOptions.defaultPath, join(h.dir, 'cancel.png'))
  cancelledItem.emit('done', {}, 'cancelled')
  assert.deepEqual(await cancelledPromise, { status: 'cancelled' })
  assertClean(h)
})

test('下载超时：拒绝、清理 pending 与监听；迟到 will-download 被取消', async (t) => {
  const h = createHarness(t)
  const promise = h.invoke(FILE_ACTIONS_IPC.save, { url: 'https://example.com/slow.bin', name: 'slow.bin', mode: 'download' })
  const url = h.owner.downloaded[0]
  const timer = [...h.timers.live.values()][0]
  assert.equal(timer.ms, 5 * 60 * 1000)
  assert.equal(timer.unrefed, true)
  timer.run()
  await assert.rejects(promise, /File download timed out/)
  assertClean(h)

  const late = createItem(url)
  emitWillDownload(h, late)
  assert.equal(late.cancelled, true)
  assert.equal(late.savePath, undefined)
  assert.equal(existsSync(join(h.dir, 'slow.bin')), false)
})

test('取消：owner destroyed 清理占位文件、pending 与监听', async (t) => {
  const h = createHarness(t)
  const promise = h.invoke(FILE_ACTIONS_IPC.save, { url: 'https://example.com/cancel.bin', name: 'cancel.bin', mode: 'download' })
  const url = h.owner.downloaded[0]
  const item = createItem(url)
  emitWillDownload(h, item)
  const reserved = item.savePath
  assert.equal(reserved, join(h.dir, 'cancel.bin'))
  assert.equal(existsSync(reserved), true)
  h.owner.destroyed = true
  h.owner.emit('destroyed')
  assert.deepEqual(await promise, { status: 'cancelled' })
  assert.equal(item.cancelled, true)
  assert.equal(existsSync(reserved), false)
  assertClean(h)

  const late = createItem(url)
  emitWillDownload(h, late, h.owner)
  assert.equal(late.cancelled, true)
})

test('取消：仅主框架非就地导航取消；子框架和就地导航不打断下载', async (t) => {
  const h = createHarness(t)
  const promise = h.invoke(FILE_ACTIONS_IPC.save, { url: 'https://example.com/nav.bin', name: 'nav.bin', mode: 'download' })
  const url = h.owner.downloaded[0]
  const item = createItem(url)
  emitWillDownload(h, item)
  h.owner.emit('did-start-navigation', {}, 'https://example.com/in-place', true, true)
  h.owner.emit('did-start-navigation', {}, 'https://example.com/iframe', false, false)
  assert.equal(item.cancelled, false)
  assert.equal(existsSync(item.savePath), true)
  h.owner.emit('did-start-navigation', {}, 'https://example.com/elsewhere', false, true)
  assert.deepEqual(await promise, { status: 'cancelled' })
  assert.equal(item.cancelled, true)
  assert.equal(existsSync(item.savePath), false)
  assertClean(h)
})

test('下载中断、占位失败和错误 owner 的清理与拒绝', async (t) => {
  const h = createHarness(t)
  const interruptedPromise = h.invoke(FILE_ACTIONS_IPC.save, { url: 'https://example.com/fail.bin', name: 'fail.bin', mode: 'download' })
  const interruptedUrl = h.owner.downloaded[0]
  const interrupted = createItem(interruptedUrl)
  emitWillDownload(h, interrupted)
  const reserved = interrupted.savePath
  interrupted.emit('done', {}, 'interrupted')
  await assert.rejects(interruptedPromise, /File download interrupted/)
  assert.equal(existsSync(reserved), false)
  assertClean(h)

  const brokenPromise = h.invoke(FILE_ACTIONS_IPC.save, { url: 'https://example.com/broken.bin', name: 'broken.bin', mode: 'download' })
  const brokenUrl = h.owner.downloaded.at(-1)
  const broken = createItem(brokenUrl, { throwOnSetSavePath: 'disk full' })
  emitWillDownload(h, broken)
  await assert.rejects(brokenPromise, /disk full/)
  assert.equal(broken.cancelled, true)
  assert.equal(broken.savePathCalls.length, 1)
  assert.equal(existsSync(broken.savePath), false)
  assertClean(h)

  const ownedPromise = h.invoke(FILE_ACTIONS_IPC.save, { url: 'https://example.com/owned.bin', name: 'owned.bin', mode: 'download' })
  const ownedUrl = h.owner.downloaded.at(-1)
  const foreignItem = createItem(ownedUrl)
  emitWillDownload(h, foreignItem, new EventEmitter())
  assert.equal(foreignItem.cancelled, true)
  assert.equal(foreignItem.savePath, undefined)
  assert.equal(h.timers.live.size, 1, '错误 owner 不能消费真实请求')
  const ownedItem = createItem(ownedUrl)
  emitWillDownload(h, ownedItem)
  assert.equal(ownedItem.savePath, join(h.dir, 'owned.bin'))
  ownedItem.emit('done', {}, 'completed')
  assert.deepEqual(await ownedPromise, { status: 'saved', path: ownedItem.savePath })
  assertClean(h)
})

test('readClipboardImage：拒绝非 http(s)、凭据和同端口 Host 回环地址', async (t) => {
  let fetched = 0
  const h = createHarness(t, { fetchImpl: async () => { fetched += 1; throw new Error('unexpected fetch') } })
  for (const value of [
    'ftp://example.com/a.png', 'file:///C:/a.png', 'javascript:alert(1)',
    'http://user:pass@example.com/a.png', 7, null,
  ]) {
    await assert.rejects(h.invoke(FILE_ACTIONS_IPC.clipboardImageRead, value), /Invalid image URL/)
  }
  for (const value of [
    'http://127.0.0.1:43123/secret',
    'http://localhost:43123/secret',
    'http://[::1]:43123/secret',
  ]) {
    await assert.rejects(h.invoke(FILE_ACTIONS_IPC.clipboardImageRead, value), /Invalid image URL/)
  }
  assert.equal(fetched, 0)
  assert.equal(h.owner.listenerCount('destroyed'), 0)
  assert.equal(h.timers.live.size, 0)

  // 不同端口的回环地址可读；hostUrl 显式给出时也按 Host 的同端口规则拦截。
  const okResponse = makeResponse({ headers: { 'content-type': 'image/jpeg' }, chunks: [Uint8Array.of(7)] })
  const h2 = createHarness(t, { fetchImpl: async () => okResponse })
  const ok = await h2.invoke(FILE_ACTIONS_IPC.clipboardImageRead, 'http://localhost:43124/pic.jpg')
  assert.equal(ok.mediaType, 'image/jpeg')
  assert.deepEqual(Array.from(ok.bytes), [7])
  assertClean(h2)

  let customFetched = 0
  const h3 = createHarness(t, {
    ownerUrl: 'dsh-app://app/',
    hostUrl: () => 'http://127.0.0.1:5555/',
    fetchImpl: async () => { customFetched += 1; throw new Error('unexpected fetch') },
  })
  await assert.rejects(h3.invoke(FILE_ACTIONS_IPC.clipboardImageRead, 'http://localhost:5555/secret'), /Invalid image URL/)
  assert.equal(customFetched, 0)
})

test('readClipboardImage：手动跟重定向、每跳校验、返回 bytes/mediaType 并清理', async (t) => {
  const calls = []
  const first = makeResponse({ status: 302, headers: { location: '/next' } })
  const second = makeResponse({ headers: { 'content-type': 'image/png' }, chunks: [Uint8Array.of(1, 2), Uint8Array.of(3)] })
  const h = createHarness(t, {
    fetchImpl: async (href, options) => {
      calls.push({ href, options })
      if (new URL(href).pathname === '/start') return first
      if (href === 'https://img.example/next') return second
      throw new Error(`unexpected url ${href}`)
    },
  })
  const result = await h.invoke(FILE_ACTIONS_IPC.clipboardImageRead, 'https://img.example/start#fragment')
  // URL 交给 fetch 时会保留 fragment，但相对重定向会基于它解析；这里只关心校验后的绝对地址。
  assert.equal(calls.length, 2)
  assert.equal(new URL(calls[0].href).origin + new URL(calls[0].href).pathname, 'https://img.example/start')
  assert.equal(calls[1].href, 'https://img.example/next')
  assert.equal(calls[0].options.redirect, 'manual')
  assert.equal(calls[0].options.credentials, 'omit')
  assert.equal(calls[0].options.referrerPolicy, 'no-referrer')
  assert.ok(calls[0].options.signal instanceof AbortSignal)
  assert.deepEqual(Array.from(result.bytes), [1, 2, 3])
  assert.equal(result.mediaType, 'image/png')
  assert.equal(first.state.canceled, 1, '重定向响应体应取消')
  assert.equal(second.state.canceled, 1)
  assert.equal(second.state.released, 1)
  assertClean(h)
})

test('readClipboardImage：重定向目标同样校验；20 跳允许、21 跳拒绝', async (t) => {
  const redirectBody = makeResponse({ status: 302, headers: { location: 'http://127.0.0.1:43123/secret' } })
  let blockedCalls = 0
  const blocked = createHarness(t, {
    fetchImpl: async () => { blockedCalls += 1; return redirectBody },
  })
  await assert.rejects(blocked.invoke(FILE_ACTIONS_IPC.clipboardImageRead, 'https://img.example/start'), /Invalid image URL/)
  assert.equal(blockedCalls, 1)
  assert.equal(redirectBody.state.canceled, 1)
  assertClean(blocked)

  let allowedCalls = 0
  const allowed = createHarness(t, {
    fetchImpl: async () => {
      allowedCalls += 1
      if (allowedCalls <= 20) return makeResponse({ status: 302, headers: { location: `/r${allowedCalls}` } })
      return makeResponse({ headers: { 'content-type': 'image/png' }, chunks: [Uint8Array.of(9)] })
    },
  })
  const ok = await allowed.invoke(FILE_ACTIONS_IPC.clipboardImageRead, 'https://img.example/start')
  assert.deepEqual(Array.from(ok.bytes), [9])
  assert.equal(allowedCalls, 21)
  assertClean(allowed)

  let tooManyCalls = 0
  const tooMany = createHarness(t, {
    fetchImpl: async () => {
      tooManyCalls += 1
      return makeResponse({ status: 302, headers: { location: `/r${tooManyCalls}` } })
    },
  })
  await assert.rejects(tooMany.invoke(FILE_ACTIONS_IPC.clipboardImageRead, 'https://img.example/start'), /Invalid image redirect/)
  assert.equal(tooManyCalls, 21)
  assertClean(tooMany)

  const noLocation = createHarness(t, { fetchImpl: async () => makeResponse({ status: 302 }) })
  await assert.rejects(noLocation.invoke(FILE_ACTIONS_IPC.clipboardImageRead, 'https://img.example/start'), /Invalid image redirect/)
  assertClean(noLocation)
})

test('readClipboardImage：超过 64MB 拒绝并取消流，恰好 64MB 允许', async (t) => {
  const shared = new Uint8Array(ONE_MB)
  const overResponse = makeResponse({
    headers: { 'content-type': 'application/octet-stream' },
    chunks: [...Array.from({ length: 64 }, () => shared), Uint8Array.of(1)],
  })
  const over = createHarness(t, { fetchImpl: async () => overResponse })
  await assert.rejects(over.invoke(FILE_ACTIONS_IPC.clipboardImageRead, 'https://img.example/huge'), /exceeds the download limit/)
  assert.equal(overResponse.state.canceled, 1)
  assert.equal(overResponse.state.released, 1)
  assertClean(over)

  const exactChunks = Array.from({ length: 64 }, () => new Uint8Array(ONE_MB))
  const exactResponse = makeResponse({ headers: { 'content-type': 'application/octet-stream' }, chunks: exactChunks })
  const exact = createHarness(t, { fetchImpl: async () => exactResponse })
  const result = await exact.invoke(FILE_ACTIONS_IPC.clipboardImageRead, 'https://img.example/exact')
  assert.equal(result.bytes.byteLength, MAX_IMAGE_BYTES)
  assert.equal(result.mediaType, 'application/octet-stream')
  assert.equal(exactResponse.state.canceled, 1)
  assert.equal(exactResponse.state.released, 1)
  assertClean(exact)
})

test('readClipboardImage：非 2xx 丢弃响应体；owner 销毁与超时中止读取并清理', async (t) => {
  const notFoundBody = makeResponse({ status: 404 })
  const notFound = createHarness(t, { fetchImpl: async () => notFoundBody })
  await assert.rejects(notFound.invoke(FILE_ACTIONS_IPC.clipboardImageRead, 'https://img.example/missing'), /Original image unavailable/)
  assert.equal(notFoundBody.state.canceled, 1)
  assertClean(notFound)

  const pendingFetch = () => async (_href, options) => new Promise((_resolve, reject) => {
    if (options.signal.aborted) {
      reject(options.signal.reason)
      return
    }
    options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true })
  })

  const destroyedHarness = createHarness(t, { fetchImpl: pendingFetch() })
  const destroyedPromise = destroyedHarness.invoke(FILE_ACTIONS_IPC.clipboardImageRead, 'https://img.example/slow.png')
  assert.equal(destroyedHarness.owner.listenerCount('destroyed'), 1)
  assert.equal(destroyedHarness.owner.listenerCount('did-start-navigation'), 1)
  assert.equal(destroyedHarness.timers.live.size, 1)
  destroyedHarness.owner.destroyed = true
  destroyedHarness.owner.emit('destroyed')
  await assert.rejects(destroyedPromise)
  assertClean(destroyedHarness)

  const timeoutHarness = createHarness(t, { fetchImpl: pendingFetch() })
  const timeoutPromise = timeoutHarness.invoke(FILE_ACTIONS_IPC.clipboardImageRead, 'https://img.example/slow.png')
  const timer = [...timeoutHarness.timers.live.values()][0]
  assert.equal(timer.ms, 30 * 1000)
  assert.equal(timer.unrefed, true)
  timer.run()
  await assert.rejects(timeoutPromise, /Original image read timed out/)
  assertClean(timeoutHarness)
})
