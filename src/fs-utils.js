import { randomBytes } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { chmod, mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY'])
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
