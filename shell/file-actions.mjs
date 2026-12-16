/**
 * 官方 dshDesktop.fileActions 的原生侧实现。
 *
 * 上游的文件菜单只有在拿到 fileActions 桥时才显示「另存为」、把下载直接存进
 * Downloads 并把完成后的真实路径返回（从而能「在文件夹中显示」）；复制图片时
 * 跨域原图也靠主进程代取，避免页面 fetch 被 CORS 挡住。这里只处理由 dsh 标签页
 * 发来的请求，并把请求里的 URL 当不可信输入校验。
 */
import { randomUUID } from 'node:crypto'
import { closeSync, mkdirSync, openSync, rmSync } from 'node:fs'
import { extname, join } from 'node:path'

export const FILE_ACTIONS_IPC = Object.freeze({
  save: 'dsh-x:file-save',
  clipboardImageRead: 'dsh-x:clipboard-image-read',
})

const SAVE_TIMEOUT_MS = 5 * 60 * 1000
const IMAGE_TIMEOUT_MS = 30 * 1000
const MAX_IMAGE_BYTES = 64 * 1024 * 1024
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308])
const DOWNLOAD_FRAGMENT_PREFIX = '#dsh-x-download='
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])

/**
 * 校验并规范化渲染进程传来的保存请求。
 * @param {unknown} value
 */
export function normalizeSaveRequest(value) {
  if (!value || typeof value !== 'object') throw new Error('Invalid file save request')
  const { url: rawUrl, name, mediaType, mode } = value
  if (typeof rawUrl !== 'string' || (mode !== 'download' && mode !== 'saveAs')) {
    throw new Error('Invalid file save request')
  }
  if (name !== undefined && typeof name !== 'string') throw new Error('Invalid file save request')
  if (mediaType !== undefined && typeof mediaType !== 'string') throw new Error('Invalid file save request')
  let url
  try { url = new URL(rawUrl) } catch { throw new Error('Unsupported file source') }
  if (!['https:', 'http:', 'blob:', 'data:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Unsupported file source')
  }
  return { url: url.href, name, mediaType, mode }
}

/** 只留文件名本身，挡掉路径分隔符、控制字符和 Windows 不认的字符。 */
function sanitizeDownloadName(value) {
  if (typeof value !== 'string') return ''
  const base = value.split(/[\\/]/u).pop() || ''
  const cleaned = base
    .replace(/[<>:"/\\|?*\u0000-\u001f]/gu, '_')
    .replace(/[. ]+$/u, '')
    .trim()
  if (!cleaned || cleaned === '.' || cleaned === '..') return ''
  return cleaned.slice(0, 180)
}

export function safeDownloadName(name, fallback = 'download') {
  return sanitizeDownloadName(name) || sanitizeDownloadName(fallback) || 'download'
}

/** 在 Downloads 下占一个不重名的路径；占位文件由调用方在失败时删掉。 */
function reserveDestination(directory, name) {
  mkdirSync(directory, { recursive: true })
  const extension = extname(name)
  const stem = name.slice(0, name.length - extension.length) || name
  for (let index = 0; index < 10000; index += 1) {
    const destination = join(directory, index === 0 ? name : `${stem} (${index})${extension}`)
    try {
      closeSync(openSync(destination, 'wx'))
      return destination
    } catch (error) {
      if (error?.code === 'EEXIST') continue
      throw error
    }
  }
  throw new Error('无法在下载目录中创建文件')
}

/** 只允许 https/http，且不能带用户名密码；同时排除当前 Host 的同端口回环地址。 */
function checkedHttpUrl(value, applicationUrl) {
  let url
  try { url = new URL(value) } catch { throw new Error('Invalid image URL') }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw new Error('Invalid image URL')
  let application
  try { application = applicationUrl ? new URL(applicationUrl) : undefined } catch { application = undefined }
  if (application && url.port === application.port
    && (url.hostname === application.hostname || LOOPBACK_HOSTS.has(url.hostname))) {
    throw new Error('Invalid image URL')
  }
  return url
}

function asError(error, fallback) {
  return error instanceof Error ? error : new Error(fallback)
}

function removeReserved(entry) {
  if (!entry.reserved) return
  rmSync(entry.reserved, { force: true })
  entry.reserved = ''
}

/** 取消路径先尽力删一次；Windows 上文件仍被占用时由 done 处理器再删。 */
function cleanupReservedQuietly(entry) {
  if (!entry.reserved) return
  try { removeReserved(entry) } catch { /* done 处理器会再试；不要遮住取消结果 */ }
}

async function discardBody(response) {
  try { await response?.body?.cancel?.() } catch { /* 丢弃响应体失败不影响主错误 */ }
}

/**
 * @param {object} deps
 * @param {import('electron').IpcMain} deps.ipcMain
 * @param {import('electron').Session} deps.session
 * @param {import('electron').App} deps.app
 * @param {(event: object) => import('electron').WebContents} deps.assertOwner 只接受已绑定的 dsh 标签页，返回其 WebContents。
 * @param {string | (() => string)} [deps.hostUrl] 当前 dsh Host 的地址；用于禁止读回自己的同端口回环资源。缺省回退 owner.getURL()。
 * @param {typeof fetch} [deps.fetchImpl]
 * @param {typeof setTimeout} [deps.setTimeoutImpl]
 * @param {typeof clearTimeout} [deps.clearTimeoutImpl]
 * @param {(line: string) => void} [deps.log]
 */
export function installFileActions({
  ipcMain,
  session,
  app,
  assertOwner,
  hostUrl = '',
  fetchImpl = fetch,
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
  log = () => {},
}) {
  const pending = new Map()

  const hostFor = (owner) => {
    let value
    try { value = typeof hostUrl === 'function' ? hostUrl() : hostUrl } catch { value = '' }
    if (typeof value === 'string' && value) return value
    try { return owner.getURL?.() || '' } catch { return '' }
  }

  // 通过 #dsh-x-download=<uuid> 认领本模块发起的下载；通用下载监听会跳过带这个标记的。
  session.defaultSession.on('will-download', (_event, item, webContents) => {
    const chain = item.getURLChain?.() || []
    const source = chain[0] || item.getURL?.() || ''
    let hash = ''
    try { hash = new URL(source).hash } catch { return }
    if (!hash.startsWith(DOWNLOAD_FRAGMENT_PREFIX)) return
    const entry = pending.get(source)
    // webContents 缺失也不能当作自己的请求：只认发起这条下载的那个 WebContents。
    if (!entry || entry.owner !== webContents) {
      try { item.cancel?.() } catch { /* 已经结束 */ }
      return
    }
    entry.started()
    entry.item = item
    try {
      // 下载开始前后 owner 都可能已经销毁或换页；官方在这里也重新校验。
      assertOwner(entry.event)
      const fallback = item.getFilename?.() || 'download'
      const name = safeDownloadName(entry.request.name, fallback)
      const directory = app.getPath('downloads')
      if (entry.request.mode === 'saveAs') {
        item.setSaveDialogOptions?.({
          defaultPath: join(directory, name),
          properties: ['showOverwriteConfirmation', 'createDirectory'],
        })
      } else {
        const destination = reserveDestination(directory, name)
        entry.reserved = destination
        item.setSavePath?.(destination)
      }
      item.once?.('done', (_doneEvent, state) => {
        try {
          if (state !== 'completed') {
            removeReserved(entry)
            entry.finish(state === 'cancelled' ? { status: 'cancelled' } : new Error('File download interrupted'))
            return
          }
          if (!pending.has(source)) return
          assertOwner(entry.event)
          const savedPath = item.getSavePath?.()
          if (!savedPath) {
            removeReserved(entry)
            entry.finish(new Error('File download path unavailable'))
            return
          }
          entry.finish({ status: 'saved', path: savedPath })
        } catch (error) {
          entry.finish(asError(error, 'File download unavailable'))
        }
      })
    } catch (error) {
      try { item.cancel?.() } catch { /* 已经结束 */ }
      try {
        removeReserved(entry)
      } catch (cleanupError) {
        entry.finish(new AggregateError([asError(error, 'File download unavailable'), cleanupError], 'File download failed and its partial file could not be removed'))
        return
      }
      entry.finish(asError(error, 'File download unavailable'))
    }
  })

  ipcMain.handle(FILE_ACTIONS_IPC.save, (event, value) => {
    const owner = assertOwner(event)
    const request = normalizeSaveRequest(value)
    const target = new URL(request.url)
    target.hash = `dsh-x-download=${randomUUID()}`
    const url = target.href
    return new Promise((resolve, reject) => {
      let settled = false
      let timer
      const cleanup = () => {
        if (timer !== undefined) {
          clearTimeoutImpl(timer)
          timer = undefined
        }
        pending.delete(url)
        owner.removeListener?.('destroyed', cancel)
        owner.removeListener?.('did-start-navigation', navigate)
      }
      const finish = (result) => {
        if (settled) return
        settled = true
        cleanup()
        if (result instanceof Error) reject(result)
        else resolve(result)
      }
      const cancel = () => {
        const current = pending.get(url)
        finish({ status: 'cancelled' })
        try { current?.item?.cancel?.() } catch { /* 已经结束 */ }
        if (current) cleanupReservedQuietly(current)
      }
      const navigate = (_event, _url, inPlace, mainFrame) => {
        if (mainFrame && !inPlace) cancel()
      }
      const entry = {
        event,
        owner,
        request,
        item: null,
        reserved: '',
        finish,
        started: () => {
          // 与官方一致：下载真正开始后不再按「等下载开始」的超时误杀大文件。
          if (timer !== undefined) {
            clearTimeoutImpl(timer)
            timer = undefined
          }
        },
      }
      timer = setTimeoutImpl(() => {
        const current = pending.get(url)
        finish(new Error('File download timed out'))
        try { current?.item?.cancel?.() } catch { /* 已经结束 */ }
        if (current) cleanupReservedQuietly(current)
      }, SAVE_TIMEOUT_MS)
      timer?.unref?.()
      pending.set(url, entry)
      try {
        owner.once?.('destroyed', cancel)
        owner.on?.('did-start-navigation', navigate)
        owner.downloadURL(url)
      } catch (error) {
        finish(asError(error, 'File download unavailable'))
      }
    })
  })

  ipcMain.handle(FILE_ACTIONS_IPC.clipboardImageRead, async (event, value) => {
    const owner = assertOwner(event)
    if (typeof value !== 'string') throw new Error('Invalid image URL')
    const applicationUrl = hostFor(owner)
    let url = checkedHttpUrl(value, applicationUrl)
    const lifetime = new AbortController()
    const abort = () => { lifetime.abort() }
    const navigate = (_event, _url, inPlace, mainFrame) => {
      if (mainFrame && !inPlace) abort()
    }
    let timer
    try {
      owner.once?.('destroyed', abort)
      owner.on?.('did-start-navigation', navigate)
      timer = setTimeoutImpl(() => { lifetime.abort(new Error('Original image read timed out')) }, IMAGE_TIMEOUT_MS)
      timer?.unref?.()
      let response
      // 手动跟最多 20 跳，每一跳都重新过协议、凭据和 Host 回环校验。
      for (let redirects = 0;; redirects += 1) {
        lifetime.signal.throwIfAborted()
        response = await fetchImpl(url.href, {
          redirect: 'manual',
          credentials: 'omit',
          referrerPolicy: 'no-referrer',
          signal: lifetime.signal,
        })
        lifetime.signal.throwIfAborted()
        if (!REDIRECT_STATUS.has(response.status)) break
        await discardBody(response)
        const location = response.headers?.get?.('location')
        if (redirects >= 20 || !location) throw new Error('Invalid image redirect')
        let next
        try { next = new URL(location, url).href } catch { throw new Error('Invalid image redirect') }
        url = checkedHttpUrl(next, applicationUrl)
      }
      if (!response.ok) {
        await discardBody(response)
        throw new Error('Original image unavailable')
      }
      const reader = response.body?.getReader?.()
      if (!reader) throw new Error('Original image unavailable')
      const chunks = []
      let size = 0
      try {
        for (;;) {
          lifetime.signal.throwIfAborted()
          const chunk = await reader.read()
          lifetime.signal.throwIfAborted()
          if (chunk.done) break
          const bytes = Buffer.from(chunk.value)
          size += bytes.length
          if (size > MAX_IMAGE_BYTES) throw new Error('Original image exceeds the download limit')
          chunks.push(bytes)
        }
      } finally {
        try { await reader.cancel?.() } catch { /* 流可能已经结束 */ }
        try { reader.releaseLock?.() } catch { /* 没有 lock 也不影响 */ }
      }
      assertOwner(event)
      lifetime.signal.throwIfAborted()
      const bytes = Buffer.concat(chunks)
      log(`读取跨域原图 ${url.hostname}（${bytes.length} 字节）`)
      return {
        bytes: new Uint8Array(bytes),
        mediaType: response.headers?.get?.('content-type') || '',
      }
    } finally {
      if (timer !== undefined) clearTimeoutImpl(timer)
      owner.removeListener?.('destroyed', abort)
      owner.removeListener?.('did-start-navigation', navigate)
    }
  })
}
