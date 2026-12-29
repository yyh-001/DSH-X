import { randomBytes } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { chmod, mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY'])
/** rmSync 在 Windows 上因只读属性、并发写入或句柄占用而失败时返回的码。 */
const RETRYABLE_RM_CODES = new Set(['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY'])
const SLEEP_CELL = new Int32Array(new SharedArrayBuffer(4))

function sleepSyncMs(ms) {
  Atomics.wait(SLEEP_CELL, 0, 0, ms)
}

/** 改动补丁层或技能文件前顺手留一份 .bak 备份；失败不阻塞主流程。 */
export function backupOnce(file) {
  try {
    if (existsSync(file)) copyFileSync(file, `${file}.bak`)
  } catch {
    // 备份失败不阻塞开关/写入本身
  }
}

/**
 * 递归清掉只读属性（Windows 的 FILE_ATTRIBUTE_READONLY）。
 *
 * Electron 内置运行时的 `fs.rmSync` 遇到只读文件抛出 `EPERM, Permission denied:`，
 * 独立 Node 会先清除只读位再重试。同一个 node 24.22.3 在 `ELECTRON_RUN_AS_NODE` 下失败、
 * 独立运行成功，差异来自 Electron，与 node 版本无关，升级运行时无法绕开。git 的
 * `objects/pack/*.{idx,pack,rev}` 为只读属性，带 `.git` 的技能目录都会触发。
 * chmod 在 Windows 上将写权限位映射为只读属性，0o666 即清除；单个条目失败不抛，
 * 由删除步骤报出实际原因。
 */
function clearReadOnlySync(target) {
  let info
  try {
    info = lstatSync(target)
  } catch {
    return
  }
  // 链接没有可清除的属性，也不能沿链接修改目标
  if (info.isSymbolicLink()) return
  try {
    chmodSync(target, info.isDirectory() ? 0o777 : 0o666)
  } catch {
    // 忽略：无法修改属性的条目由删除步骤报错
  }
  if (!info.isDirectory()) return
  let entries
  try {
    entries = readdirSync(target)
  } catch {
    return
  }
  for (const name of entries) clearReadOnlySync(join(target, name))
}

/**
 * 删一个文件或整棵目录树，`force` 语义等同 `rmSync({ recursive: true, force: true })`。
 *
 * 失败时先清除只读属性并重试一次，仍失败则原样抛出。删旧副本、删实例目录这类路径都会
 * 经过这里（技能目录里可能带 git 的只读 objects/pack/*），单个文件的属性不应导致整次
 * 操作失败；重试失败后由调用方决定降级还是上报。
 */
export function removePathSync(target) {
  try {
    rmSync(target, { recursive: true, force: true })
  } catch (error) {
    if (!RETRYABLE_RM_CODES.has(error?.code)) throw error
    clearReadOnlySync(target)
    rmSync(target, { recursive: true, force: true })
  }
}

/** 同步原子写文件：写同目录临时文件再改名，Windows 遇短暂句柄占用非忙等退避重试，失败清理临时文件。 */
export function writeFileAtomicSync(file, data, { encoding, mode } = {}) {
  mkdirSync(dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  try {
    const options = {}
    if (encoding !== undefined) options.encoding = encoding
    if (mode !== undefined) options.mode = mode
    if (Object.keys(options).length) writeFileSync(temp, data, options)
    else writeFileSync(temp, data)
    // POSIX 下显式 chmod 兜底，避免进程 umask 放宽敏感文件权限（如 0o600）
    if (mode !== undefined) {
      try { chmodSync(temp, mode) } catch { /* Windows 等平台忽略 */ }
    }
    for (let attempt = 0; ; attempt += 1) {
      try {
        renameSync(temp, file)
        return
      } catch (error) {
        if (!RETRYABLE_RENAME_CODES.has(error?.code) || attempt >= 5) throw error
        // 用 Atomics.wait 休眠等待杀毒软件/读者释放句柄，避免空转烧 CPU
        sleepSyncMs(15 * (attempt + 1))
      }
    }
  } finally {
    try { rmSync(temp, { force: true }) } catch { /* ignore */ }
  }
}

/** 同步原子写 JSON：写同目录临时文件再改名，Windows 遇短暂句柄占用非忙等退避重试，失败清理临时文件。 */
export function writeJsonAtomicSync(file, value, { mode } = {}) {
  writeFileAtomicSync(file, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode })
}

/** 异步原子写文件：写同目录临时文件再改名，Windows 遇短暂句柄占用异步退避重试，失败清理临时文件。 */
export async function writeFileAtomic(file, data, { encoding, mode } = {}) {
  await mkdir(dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  try {
    const options = {}
    if (encoding !== undefined) options.encoding = encoding
    if (mode !== undefined) options.mode = mode
    if (Object.keys(options).length) await writeFile(temp, data, options)
    else await writeFile(temp, data)
    if (mode !== undefined) {
      try { await chmod(temp, mode) } catch { /* Windows 等平台忽略 */ }
    }
    for (let attempt = 0; ; attempt += 1) {
      try {
        await rename(temp, file)
        return
      } catch (error) {
        if (!RETRYABLE_RENAME_CODES.has(error?.code) || attempt >= 5) throw error
        await new Promise((resolve) => setTimeout(resolve, 15 * (attempt + 1)))
      }
    }
  } finally {
    try { await rm(temp, { force: true }) } catch { /* ignore */ }
  }
}

/** 统一把未知异常转成人可读的消息串。 */
export function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}
