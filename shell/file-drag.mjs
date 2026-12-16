/**
 * 聊天文件拖出到资源管理器 / 访达：主进程侧的临时导出与原生 startDrag。
 *
 * 语义对齐官方 DSH Desktop 的 file-drag-files / file-drag（MIT，Copyright (c) 2026 Anywhere Labs），
 * 但只实现 DSH-X 能真正兑现的部分：dsh 实例不向主进程暴露授权资源地址（resource），
 * 这里对 resource 直接返回 undefined，上游 FileTransfers 会自动回退成 bytes 再来 prepare。
 *
 * 不顶层 import electron：ipcMain、app、nativeImage、assertOwner 全部由 shell/main.mjs 注入，
 * node --test 才能直接加载本模块（和 shell/permissions.mjs、window-ipc.mjs 同一套分层约定）。
 */
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/** 外壳 ↔ dsh 页面的 IPC 频道；preload-browser.cjs 的 fileDrag 桥必须与这里一致。 */
export const FILE_DRAG_IPC = Object.freeze({
  prepare: 'dsh-x:file-drag-prepare',
  cancel: 'dsh-x:file-drag-cancel',
  start: 'dsh-x:file-drag-start',
  release: 'dsh-x:file-drag-release',
})

/** 单次拖出的总暂存上限，和官方 MAX_TOTAL_DRAG_FILE_BYTES 一致。 */
export const MAX_TOTAL_DRAG_FILE_BYTES = 64 * 1024 * 1024
/** 同时挂着未回收的临时文件数量上限（含正在写入的）。 */
export const MAX_DRAG_FILES = 32
/** 成功交给系统拖放后的保留宽限：Explorer / Finder 可能稍后才真正读取文件。 */
export const DRAIN_RETENTION_MS = 60_000
/** 没开始拖动的就绪句柄最多留多久：客户端崩溃、没发 release 时不至于永久占盘。 */
export const READY_TIMEOUT_MS = 5 * 60_000

const MAX_REQUEST_ID_LENGTH = 128
const MAX_NAME_LENGTH = 120
const TEMP_PREFIX = 'dsh-x-file-drag-'
/** Windows 保留设备名，命中时加前缀，否则资源管理器里双击会打开设备。 */
const RESERVED_NAMES = new Set([
  'con', 'prn', 'aux', 'nul',
  'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8', 'com9',
  'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9',
])
const MIME_EXTENSIONS = Object.freeze({
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
  'text/plain': 'txt',
  'text/markdown': 'md',
  'application/json': 'json',
  'application/pdf': 'pdf',
  'application/zip': 'zip',
})

function cleanExtension(value) {
  if (typeof value !== 'string') return ''
  return value.replace(/^\.+/, '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 16)
}

function extensionForMediaType(mediaType) {
  const lower = String(mediaType || '').split(';')[0].trim().toLowerCase()
  return MIME_EXTENSIONS[lower] || ''
}

/**
 * 把来源给的名字收敛成单段安全文件名。
 * 只取最后一段并删掉路径分隔符，保证 join 临时目录后不会逃出去；控制字符、
 * Windows 非法字符、尾部点和空格都清掉，再按 outputExtension 校正后缀。
 */
function dragFileName(source) {
  let raw = typeof source.name === 'string' ? source.name : ''
  raw = raw.replace(/\\/g, '/').split('/').pop() ?? ''
  raw = raw
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '')
    .replace(/\.+$/g, '')
    .replace(/[ .]+$/g, '')
    .trim()
  const wantedExt = cleanExtension(source.outputExtension)
  if (wantedExt) {
    const dot = raw.lastIndexOf('.')
    const base = dot > 0 ? raw.slice(0, dot) : raw
    raw = `${base || 'file'}.${wantedExt}`
  }
  if (!raw) {
    const ext = extensionForMediaType(source.mediaType)
    raw = ext ? `file.${ext}` : 'file'
  }
  if (raw.length > MAX_NAME_LENGTH) {
    const dot = raw.lastIndexOf('.')
    const ext = dot > 0 && raw.length - dot <= 17 ? raw.slice(dot) : ''
    raw = raw.slice(0, MAX_NAME_LENGTH - ext.length).replace(/[. ]+$/g, '') + ext
  }
  if (!raw) raw = 'file'
  if (RESERVED_NAMES.has(raw.split('.')[0].toLowerCase())) raw = `_${raw}`
  return raw
}

function validateSource(source) {
  if (typeof source !== 'object' || source === null || Array.isArray(source)) throw new Error('Invalid file drag request')
  if (source.kind !== 'bytes' && source.kind !== 'resource') throw new Error('Invalid file drag request')
  if (typeof source.mediaType !== 'string') throw new Error('Invalid file drag request')
  if (source.name !== undefined && typeof source.name !== 'string') throw new Error('Invalid file drag request')
  if (source.outputExtension !== undefined && typeof source.outputExtension !== 'string') throw new Error('Invalid file drag request')
  if (source.kind === 'resource') return { kind: 'resource' }
  if (!(source.bytes instanceof Uint8Array)) throw new Error('Invalid file drag request')
  return { kind: 'bytes', bytes: source.bytes }
}

/**
 * 安装文件拖出 IPC。所有依赖都注入，返回的 dispose 供退出前清空临时文件并注销 handler。
 *
 * @param {object} options
 * @param {{ handle: Function, removeHandler?: Function }} options.ipcMain
 * @param {{ getPath: Function, getFileIcon?: Function }} options.app app.getPath('temp') / getFileIcon
 * @param {(event: unknown) => object} options.assertOwner 校验 dsh 标签页 sender，返回它的 WebContents
 * @param {{ createEmpty?: Function }} [options.nativeImage] 取不到文件图标时的空图标兜底
 * @param {number} [options.maxBytes] 全部未回收导出文件的总字节上限
 * @param {number} [options.maxFiles] 同时挂着的导出（含写入中）数量上限
 * @param {number} [options.retentionMs] startDrag 成功后保留多久再删（默认 60s）
 * @param {number} [options.readyTimeoutMs] 就绪但一直没开始拖动的超时回收（0 关闭，默认 5 分钟）
 * @param {string} [options.tempRoot] 覆盖临时目录（测试用；默认 app.getPath('temp')）
 * @param {Console} [options.logger] 清理失败日志出口
 * @returns {{ dispose: () => Promise<void> }}
 */
export function installFileDrag({
  ipcMain,
  app,
  assertOwner,
  nativeImage = null,
  maxBytes = MAX_TOTAL_DRAG_FILE_BYTES,
  maxFiles = MAX_DRAG_FILES,
  retentionMs = DRAIN_RETENTION_MS,
  readyTimeoutMs = READY_TIMEOUT_MS,
  tempRoot,
  logger = console,
} = {}) {
  if (!ipcMain || typeof ipcMain.handle !== 'function') throw new TypeError('installFileDrag: ipcMain.handle is required')
  if (!app || typeof app.getPath !== 'function') throw new TypeError('installFileDrag: app.getPath is required')
  if (typeof assertOwner !== 'function') throw new TypeError('installFileDrag: assertOwner is required')
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new TypeError('installFileDrag: maxBytes must be a positive integer')
  if (!Number.isSafeInteger(maxFiles) || maxFiles < 1) throw new TypeError('installFileDrag: maxFiles must be a positive integer')
  if (typeof retentionMs !== 'number' || !Number.isFinite(retentionMs) || retentionMs < 0) throw new TypeError('installFileDrag: retentionMs must be a nonnegative number')
  if (typeof readyTimeoutMs !== 'number' || !Number.isFinite(readyTimeoutMs) || readyTimeoutMs < 0) throw new TypeError('installFileDrag: readyTimeoutMs must be a nonnegative number')

  const tempBase = typeof tempRoot === 'string' && tempRoot ? tempRoot : app.getPath('temp')
  /** requestId → entry：从 prepare 开始一直留到最终回收，用来拒绝重复 requestId 与按请求取消。 */
  const requests = new Map()
  /** handle → entry：只有写成功、可被 start/release 的才进这张表。 */
  const handles = new Map()
  /** 进行中的写入 / 删除；dispose 先中止写入再等它们收尾。 */
  const pending = new Set()
  let stagedBytes = 0
  let disposed = false
  let disposePromise = null

  function track(promise) {
    pending.add(promise)
    const clear = () => { pending.delete(promise) }
    promise.then(clear, clear)
    return promise
  }

  function clearTimer(entry) {
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer)
      entry.timer = undefined
    }
  }

  function armTimer(entry, delayMs, label) {
    clearTimer(entry)
    const timer = setTimeout(() => {
      entry.timer = undefined
      removeEntry(entry).catch((error) => { logger?.error?.(`[file-drag] ${label} cleanup failed`, error) })
    }, Math.max(0, delayMs))
    timer.unref?.()
    entry.timer = timer
  }

  async function iconFor(filePath) {
    try {
      if (typeof app.getFileIcon === 'function') {
        const icon = await app.getFileIcon(filePath, { size: 'normal' })
        if (icon) return icon
      }
    } catch { /* 取文件图标失败不阻止拖出，下面给空图标 */ }
    try {
      return typeof nativeImage?.createEmpty === 'function' ? nativeImage.createEmpty() : undefined
    } catch {
      return undefined
    }
  }

  /**
   * 回收一个导出：清定时器、从两张表摘掉、删临时目录、归还字节额度。
   * 重复调用返回同一个 Promise（removing），不会重复扣 stagedBytes。
   */
  function removeEntry(entry) {
    if (entry.removing) return entry.removing
    entry.status = 'removing'
    clearTimer(entry)
    if (entry.handle !== undefined) handles.delete(entry.handle)
    if (requests.get(entry.requestId) === entry) requests.delete(entry.requestId)
    const run = (async () => {
      try {
        if (entry.directory !== undefined) await rm(entry.directory, { recursive: true, force: true })
      } catch (error) {
        logger?.error?.('[file-drag] failed to remove temporary export', error)
      } finally {
        if (entry.accounted) {
          entry.accounted = false
          stagedBytes -= entry.bytes
        }
      }
    })()
    entry.removing = track(run)
    return entry.removing
  }

  function authorize(event) {
    if (disposed) throw new Error('File drag closed')
    const owner = assertOwner(event)
    if (!owner || typeof owner !== 'object') throw new Error('File drag: rejected sender')
    if (typeof owner.isDestroyed === 'function' && owner.isDestroyed()) throw new Error('File drag: rejected sender')
    return owner
  }

  async function writePrepared(entry, bytes, signal) {
    try {
      const directory = await mkdtemp(join(tempBase, TEMP_PREFIX))
      entry.directory = directory
      if (signal.aborted) throw signal.reason ?? new Error('File preparation cancelled')
      const filePath = join(directory, entry.fileName)
      entry.filePath = filePath
      await writeFile(filePath, bytes, { flag: 'wx', mode: 0o600, signal })
      if (signal.aborted) throw signal.reason ?? new Error('File preparation cancelled')
      entry.icon = await iconFor(filePath)
      if (signal.aborted) throw signal.reason ?? new Error('File preparation cancelled')
      if (disposed) throw new Error('File drag closed')
      const handle = randomUUID()
      entry.handle = handle
      entry.status = 'ready'
      entry.controller = undefined
      handles.set(handle, entry)
      if (readyTimeoutMs > 0) armTimer(entry, readyTimeoutMs, 'ready timeout')
      return handle
    } catch (error) {
      // 走统一的幂等回收：目录可能已建好、字节额度可能已占，不能在这里各清一半。
      await removeEntry(entry)
      throw error
    }
  }

  async function handlePrepare(event, source, requestId) {
    const owner = authorize(event)
    if (typeof requestId !== 'string' || requestId.length === 0 || requestId.length > MAX_REQUEST_ID_LENGTH) {
      throw new Error('File drag: invalid request identity')
    }
    if (requests.has(requestId)) throw new Error('File drag: duplicate request identity')
    const parsed = validateSource(source)
    // dsh 子进程拿不到主进程的授权资源地址；明确返回 undefined，让上游 FileTransfers 回退 bytes。
    if (parsed.kind === 'resource') return undefined
    const size = parsed.bytes.byteLength
    if (size > maxBytes - stagedBytes) throw new Error('File drag temporary storage limit exceeded')
    if (requests.size >= maxFiles) throw new Error('File drag: too many pending files')

    const controller = new AbortController()
    const entry = {
      requestId,
      owner,
      fileName: dragFileName(source),
      bytes: size,
      status: 'preparing',
      controller,
      handle: undefined,
      directory: undefined,
      filePath: undefined,
      icon: undefined,
      timer: undefined,
      removing: undefined,
      accounted: true,
    }
    requests.set(requestId, entry)
    stagedBytes += size
    const operation = writePrepared(entry, parsed.bytes, controller.signal)
    track(operation)
    return operation
  }

  async function handleCancel(event, requestId) {
    const owner = authorize(event)
    if (typeof requestId !== 'string') return
    const entry = requests.get(requestId)
    if (!entry || entry.owner !== owner) return
    if (entry.status === 'preparing') {
      entry.controller?.abort(new Error('File preparation cancelled'))
      return
    }
    // 已就绪但还没开始拖：立刻回收，start 随后会因句柄不存在 / 状态不符返回 false。
    if (entry.status === 'ready') await removeEntry(entry)
    // retained / removing：文件可能已被系统拖放读取，交给保留宽限定时器，不在这里抢删。
  }

  async function handleStart(event, handle) {
    const owner = authorize(event)
    if (typeof handle !== 'string') return false
    const entry = handles.get(handle)
    if (!entry || entry.status !== 'ready' || entry.owner !== owner) return false
    clearTimer(entry)
    let info
    try {
      info = await stat(entry.filePath)
    } catch {
      info = null
    }
    // stat 期间可能被 cancel/release/dispose 摘掉；状态变了就不能再启动拖动。
    if (!info || !info.isFile() || entry.status !== 'ready' || handles.get(handle) !== entry) {
      if (entry.status === 'ready') await removeEntry(entry)
      return false
    }
    try {
      const icon = entry.icon ?? await iconFor(entry.filePath)
      if (entry.status !== 'ready' || handles.get(handle) !== entry) return false
      const started = owner.startDrag({ file: entry.filePath, icon })
      if (started === false) throw new Error('File drag start was refused')
    } catch {
      // 官方同样静默返回 false（拖放被系统拒绝/窗口已销毁），上游 FileTransfers 会显示失败反馈。
      await removeEntry(entry)
      return false
    }
    entry.icon = undefined
    entry.status = 'retained'
    armTimer(entry, retentionMs, 'retention')
    return true
  }

  async function handleRelease(event, handle) {
    const owner = authorize(event)
    if (typeof handle !== 'string') return
    const entry = handles.get(handle)
    if (!entry || entry.owner !== owner) return
    if (entry.status === 'removing') return entry.removing
    // retained：已经交给系统拖放，保留宽限到期由定时器回收；只释放未使用的准备。
    if (entry.status === 'ready') await removeEntry(entry)
  }

  ipcMain.handle(FILE_DRAG_IPC.prepare, handlePrepare)
  ipcMain.handle(FILE_DRAG_IPC.cancel, handleCancel)
  ipcMain.handle(FILE_DRAG_IPC.start, handleStart)
  ipcMain.handle(FILE_DRAG_IPC.release, handleRelease)

  function removeHandlers() {
    if (typeof ipcMain.removeHandler !== 'function') return
    for (const channel of Object.values(FILE_DRAG_IPC)) {
      try { ipcMain.removeHandler(channel) } catch { /* 已被移除 */ }
    }
  }

  /**
   * 退出前调用：先注销入口并中止所有在途写入，等在途写入自清理，再清空就绪/保留中的文件。
   * 幂等，重复调用返回同一个 Promise。
   */
  function dispose() {
    if (disposePromise) return disposePromise
    disposed = true
    removeHandlers()
    for (const entry of requests.values()) {
      if (entry.status === 'preparing') entry.controller?.abort(new Error('File drag closed'))
    }
    disposePromise = (async () => {
      await Promise.allSettled([...pending])
      const removals = []
      for (const entry of [...requests.values()]) removals.push(removeEntry(entry))
      await Promise.allSettled(removals)
      await Promise.allSettled([...pending])
    })()
    return disposePromise
  }

  return { dispose }
}
