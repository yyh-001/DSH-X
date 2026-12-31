/**
 * 「安全启动」恢复档：把 profile 补丁层整体移出启动路径，并在清单里摘掉第三方 bundle。
 *
 * 语义对齐官方 desktop 的 sanitizeProfile（packages/boot/app-boot/src/profile-sanitize.ts）：
 * 备份即改名（不复制、不解析补丁内容）、已装的包不动、补丁层移走后坏 patch 不再挡启动。
 * 两处刻意不同：①清单 JSON 坏掉时只报 warning、不阻止补丁层改名（救援优先，官方是整单失败）；
 * ②额外支持「还原」（把备份改回来并把摘掉的 bundle 放回清单）——官方没有，DSH-X 的管理页要用。
 *
 * 所有函数都收 profileDir 参数（与 plugins.js 同风格），调用方负责传当前/目标 profile 目录。
 */
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'

import { patchPathOf } from './plugins.js'

/** 第三方 = 不在 @deepseek-ai 官方 scope 下的 bundle。 */
const OFFICIAL_BUNDLE_RE = /^@deepseek-ai\//

/** 备份文件名：`cordis.patch.yml.bak-<毫秒>`，撞名再加 `-序号`（与官方同款）。 */
const BACKUP_NAME_RE = /^cordis\.patch\.yml\.bak-\d+(?:-\d+)?$/
/** 侧车文件记着被摘掉的 bundle 列表，还原时放回去。 */
const sidecarOf = (backupPath) => `${backupPath}.json`

/** 0 字节空锁的宽限期（ms）：正常 open('wx') 到 write(pid) 是微秒级，超过此时间仍为空字节即为崩溃/强杀残留。 */
export const STALE_EMPTY_LOCK_MS = 10_000

const CREDENTIALS_LOCK_NAME = '.credentials.yaml.lock'

/**
 * profile 写独占：目录里一个存 PID 的 `lock` 文件（`wx` 独占创建；已存在则读 PID 探活，
 * 僵死就清掉重试）。与官方 desktop 的锁同名同语义——将来 dsh 自己也用这个名字时天然互斥。
 * @param operation 同步或异步操作，返回它的结果。
 * @param probe 属主探活（默认 process.kill(pid,0)）；用例注入它就无需真造一个死进程。
 * @param options 可选 `{ now, emptyGraceMs }`，便于测试超龄 0 字节空锁分支。
 */
export async function withProfileLock(profileDir, operation, probe, options) {
  mkdirSync(profileDir, { recursive: true, mode: 0o700 })
  const lockPath = join(profileDir, 'lock')
  let descriptor
  for (let attempt = 0; ; attempt += 1) {
    try {
      descriptor = openSync(lockPath, 'wx', 0o600)
      break
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      if (attempt >= 1) throw new Error('配置锁被占用，稍后再试')
      if (lockIsActive(lockPath, probe, options)) throw new Error('另一个配置操作正在进行，稍后再试')
      unlinkSync(lockPath) // 僵死锁（属主进程已不在，或超龄 0 字节空锁）：清掉再来一次
    }
  }
  try {
    writeFileSync(descriptor, String(process.pid))
    // 独占由 lock 文件的存在维持；Windows 下保持句柄打开会阻止整个 Profile 目录改名。
    closeSync(descriptor)
    descriptor = undefined
    return await operation()
  } finally {
    try { closeSync(descriptor) } catch { /* 已经关了 */ }
    try { unlinkSync(lockPath) } catch { /* 已经被清 */ }
  }
}

/** 锁属主还活着吗；`probe` 可注入，便于用例确定性地走「僵死锁」分支。 */
export function lockIsActive(lockPath, probe = (owner) => process.kill(owner, 0), options = {}) {
  let owner
  let info
  let raw
  try {
    info = lstatSync(lockPath)
    if (info.isSymbolicLink() || !info.isFile()) throw new Error('配置锁不是普通文件')
    raw = readFileSync(lockPath, 'utf8')
  } catch {
    return true // 读不动就当作有人在用，宁可不做也别踩
  }
  if (info.size === 0 && raw.length === 0) {
    const now = options?.now ?? Date.now()
    const emptyGraceMs = options?.emptyGraceMs ?? STALE_EMPTY_LOCK_MS
    // 刚建出来还没写完 PID 的空锁不能碰；超过宽限期仍是 0 字节则视为进程强杀/崩溃残留。
    return !(Number.isFinite(info.mtimeMs) && (now - info.mtimeMs) >= emptyGraceMs)
  }
  owner = Number.parseInt(raw.trim(), 10)
  if (!Number.isSafeInteger(owner) || owner <= 0) return true
  try {
    probe(owner)
    return true
  } catch (error) {
    return error?.code !== 'ESRCH'
  }
}

/**
 * 检查官方 `@deepseek-ai/dsh-atomic-write` 生成的写锁文件（如 `.credentials.yaml.lock`）。
 * 正常写锁内容为 `<pid>\n`；若进程在 `open('wx')` 与 `write(pid)` 之间被硬杀（Windows `taskkill /F` 等），
 * 会留下 0 字节空锁，官方 `holderExited()` 拒接不完整记录，导致同 `$DSH_HOME` 下所有实例启动 2 秒超时失败。
 */
export function inspectWriterLock(lockPath, options = {}) {
  const now = options?.now ?? Date.now()
  const emptyGraceMs = options?.emptyGraceMs ?? STALE_EMPTY_LOCK_MS
  const probe = options?.probe ?? ((pid) => process.kill(pid, 0))
  const selfPid = options?.selfPid ?? process.pid
  let info
  try {
    info = lstatSync(lockPath)
  } catch (error) {
    if (error?.code === 'ENOENT') return { exists: false, state: 'missing', lockPath }
    return { exists: true, state: 'unreadable', lockPath }
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    return { exists: true, state: 'unsafe', lockPath }
  }
  const ageMs = Number.isFinite(info.mtimeMs) ? Math.max(0, now - info.mtimeMs) : 0
  let raw
  try {
    raw = readFileSync(lockPath, 'utf8')
  } catch {
    return { exists: true, state: 'unreadable', size: info.size, ageMs, mtimeMs: info.mtimeMs, lockPath }
  }
  if (info.size === 0 && raw.length === 0) {
    return {
      exists: true,
      state: ageMs >= emptyGraceMs ? 'stale-empty' : 'active-empty',
      size: 0,
      ageMs,
      mtimeMs: info.mtimeMs,
      lockPath,
    }
  }
  if (/^\d+\r?\n?$/.test(raw)) {
    const pid = Number.parseInt(raw.trim(), 10)
    if (Number.isSafeInteger(pid) && pid > 0 && pid <= 2147483647) {
      if (pid === selfPid) {
        return { exists: true, state: 'active', pid, size: info.size, ageMs, mtimeMs: info.mtimeMs, lockPath }
      }
      try {
        probe(pid)
        return { exists: true, state: 'active', pid, size: info.size, ageMs, mtimeMs: info.mtimeMs, lockPath }
      } catch (error) {
        if (error?.code === 'ESRCH') {
          return { exists: true, state: 'stale-dead-pid', pid, size: info.size, ageMs, mtimeMs: info.mtimeMs, lockPath }
        }
        return { exists: true, state: 'active', pid, size: info.size, ageMs, mtimeMs: info.mtimeMs, lockPath }
      }
    }
  }
  return { exists: true, state: 'unknown', size: info.size, ageMs, mtimeMs: info.mtimeMs, lockPath }
}

/** 识别官方 dsh 启动日志中的 `.credentials.yaml.lock` 写锁超时报错。 */
export function isCredentialsLockTimeout(text) {
  const value = String(text ?? '')
  return (
    /(?:FILE_LOCK_TIMEOUT|timed out waiting for the writer lock)[\s\S]*\.credentials\.yaml\.lock/i.test(value)
    || /\.credentials\.yaml\.lock[\s\S]*(?:FILE_LOCK_TIMEOUT|timed out waiting for the writer lock)/i.test(value)
  )
}

/**
 * 清理 `$DSH_HOME/.credentials.yaml.lock` 残留僵死锁。
 * 默认仅清理超龄 0 字节空锁（官方不会自动接管）；失败后重试可传 `includeDeadPid: true` 一并清理死 PID 锁。
 * 删前二次复核 `lstat`（仍为普通文件且 mtime/size 未变化），避免误删并发新写出的活锁。
 */
export function recoverStaleCredentialsLock(homeDir, options = {}) {
  if (!homeDir) return { recovered: false, state: 'missing', lockPath: '' }
  const lockPath = join(homeDir, CREDENTIALS_LOCK_NAME)
  const status = inspectWriterLock(lockPath, options)
  const canRecover = status.state === 'stale-empty'
    || (options?.includeDeadPid === true && status.state === 'stale-dead-pid')
  if (!canRecover) return { recovered: false, ...status }
  try {
    const again = lstatSync(lockPath)
    if (again.isSymbolicLink() || !again.isFile()) return { recovered: false, state: 'unsafe', lockPath }
    if (again.mtimeMs !== status.mtimeMs || again.size !== status.size) {
      return { recovered: false, state: 'changed', lockPath }
    }
    if (status.state === 'stale-empty' && again.size !== 0) {
      return { recovered: false, state: 'changed', lockPath }
    }
    if (status.state === 'stale-dead-pid') {
      const recheck = inspectWriterLock(lockPath, options)
      if (recheck.state !== 'stale-dead-pid' || recheck.pid !== status.pid) {
        return { recovered: false, state: 'changed', lockPath }
      }
    }
    unlinkSync(lockPath)
    return {
      recovered: true,
      state: status.state,
      lockPath,
      ageMs: status.ageMs,
      pid: status.pid ?? null,
    }
  } catch (error) {
    if (error?.code === 'ENOENT') return { recovered: false, state: 'missing', lockPath }
    return { recovered: false, state: 'error', lockPath, error: error instanceof Error ? error.message : String(error) }
  }
}

/** 生成一个不撞名的备份路径；`now` 可注入，便于用例复现撞名分支。 */
export function nextBackupPath(patchPath, now = Date.now()) {
  const base = `${patchPath}.bak-${now}`
  let candidate = base
  for (let ordinal = 0; existsSync(candidate); ordinal += 1) candidate = `${base}-${ordinal + 1}`
  return candidate
}

/** profile 里现存的补丁层备份（新到旧）。侧车在就带上被摘掉的 bundle 列表与时间。 */
export function listPatchBackups(profileDir) {
  let names
  try {
    names = readdirSync(profileDir)
  } catch {
    return []
  }
  // 按「时间戳，再按撞名序号」排：只看最后一个 `-` 后面的数字会把 `.bak-<ts>-1` 当成 1，排到最旧去
  const order = (name) => {
    const match = /\.bak-(\d+)(?:-(\d+))?$/.exec(name)
    return match ? [Number(match[1]), Number(match[2] || 0)] : [0, 0]
  }
  return names
    .filter((name) => BACKUP_NAME_RE.test(name))
    .sort((a, b) => {
      const [left, right] = [order(a), order(b)]
      return right[0] - left[0] || right[1] - left[1] || b.localeCompare(a)
    })
    .map((name) => {
      const path = join(profileDir, name)
      let dropped = null
      let at = null
      let settled = false
      try {
        const parsed = JSON.parse(readFileSync(sidecarOf(path), 'utf8'))
        if (Array.isArray(parsed?.dropped)) {
          dropped = parsed.dropped
          if (Number.isFinite(parsed.at)) at = parsed.at
          settled = parsed.settled === true
        }
      } catch { /* 没侧车或坏了：只知道有这份备份 */ }
      return { name, path, dropped, at, settled }
    })
}

/**
 * 这份备份是不是 dsh 自己重建出来的空补丁层：去掉注释和空白后什么都没有（或只有 `[]` / `{}` / `null`）。
 * 读不动就当「不是」——宁可少串一份，也别把用户的真配置当成空补丁埋掉。
 */
function isEmptyPatch(path) {
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return false
  }
  const body = text.split(/\r?\n/).map((line) => line.replace(/(^|\s)#.*$/, '').trim()).filter(Boolean).join('')
  return body === '' || body === '[]' || body === '{}' || body === 'null' || body === '~'
}

/**
 * 还没处理的「安全启动」：只有安全启动会写侧车，普通改名（还原前挪开的现役补丁）没有；
 * 还原过一次就把这一串都标成 settled，之后不再冒出来。管理器重启后据此恢复「可还原」提示（#88）。
 *
 * 连着安全启动了几次（中间 dsh 重建了空补丁层、用户没再装插件）时，用户真正的配置在更早那份里，
 * 所以要往旧的方向串。但只能穿过「确实是 dsh 重建的空补丁」的那几份：摘掉列表为空、补丁层内容也是空的。
 * 以前不分青红皂白把所有未处理的都串起来，会出事：安全启动 A 摘了 x、y，用户后来卸了 x、
 * 自己配了一份新的补丁层 P2，安全启动 B 备份了 P2——还原时跳回 A，P2 被埋，bundles 还被放回
 * 已经不在 dependencies 里的 x，dsh 直接 `cannot resolve profile bundle "x"`。
 * 现在：较新的一份只要摘过东西或补丁层有内容，它就是用户在那之后的真实状态，链在它这里结束。
 * 被串过去的几份摘掉列表都是空的，所以合起来的 dropped 就是链尾那份自己的。
 */
export function latestRecovery(profileDir, backups = null) {
  const pending = []
  const list = Array.isArray(backups) ? backups : listPatchBackups(profileDir)
  for (const item of list) {
    if (!Array.isArray(item.dropped)) continue
    if (item.settled) break
    const newer = pending[pending.length - 1]
    if (newer && !(newer.dropped.length === 0 && isEmptyPatch(newer.path))) break
    pending.push(item)
  }
  if (!pending.length) return null
  const oldest = pending[pending.length - 1]
  const dropped = [...new Set(pending.flatMap((item) => item.dropped))]
  return { backup: oldest.path, dropped, at: pending[0].at ?? oldest.at }
}

/**
 * 只留下清单 `dependencies`（含 optionalDependencies）里还在的包：侧车记的是安全启动那一刻的 bundles，
 * 用户之后卸掉的插件再写回 bundles，dsh 会 `cannot resolve profile bundle` 起不来。
 * 清单里压根没有依赖表时判断不了（手写/很老的清单），原样放回。
 */
function installedOnly(manifest, names) {
  const tables = [manifest?.dependencies, manifest?.optionalDependencies].filter((table) => table && typeof table === 'object')
  if (!tables.length) return { kept: names, skipped: [] }
  const kept = []
  const skipped = []
  for (const name of names) (tables.some((table) => Object.hasOwn(table, name)) ? kept : skipped).push(name)
  return { kept, skipped }
}

/** 把还没处理的安全启动侧车都标成 settled：还原了其中一份，这一串就都算处理过了。 */
function settlePendingRecoveries(profileDir) {
  for (const item of listPatchBackups(profileDir)) {
    if (!Array.isArray(item.dropped) || item.settled) continue
    try {
      writeFileSync(sidecarOf(item.path), `${JSON.stringify({ at: item.at, dropped: item.dropped, settled: true }, null, 2)}\n`)
    } catch { /* 标不上只是提示会多出现一次 */ }
  }
}

/**
 * 安全启动：补丁层改名备份 + 清单里只留官方 bundle。
 * @returns `{ backup, dropped, warning }`：备份路径（本来就没有补丁层时为 null）、
 * 被摘掉的 bundle、以及清单读不动之类的告警（此时补丁层仍已改名）。
 */
export function sanitizeProfile(profileDir) {
  return withProfileLock(profileDir, () => {
    const patchPath = patchPathOf(profileDir)
    const backupPath = nextBackupPath(patchPath)
    let backup = null
    try {
      renameSync(patchPath, backupPath)
      backup = backupPath
    } catch (error) {
      // 本来就没有补丁层：只需处理 bundles
      if (error?.code !== 'ENOENT') throw error
    }
    let dropped = []
    let warning
    const manifestPath = join(profileDir, 'package.json')
    if (existsSync(manifestPath)) {
      try {
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
        const bundles = manifest?.dsh?.profile?.bundles
        if (Array.isArray(bundles)) {
          dropped = bundles.filter((name) => !OFFICIAL_BUNDLE_RE.test(name))
          if (dropped.length) {
            manifest.dsh.profile.bundles = bundles.filter((name) => OFFICIAL_BUNDLE_RE.test(name))
            writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
          }
        }
      } catch (error) {
        warning = `配置清单没动（${error instanceof Error ? error.message : error}）；补丁层已备份`
      }
    }
    if (backup) writeFileSync(sidecarOf(backup), `${JSON.stringify({ at: Date.now(), dropped }, null, 2)}\n`)
    return { backup, dropped, warning }
  })
}

/**
 * 还原一份补丁层备份：现役补丁先挪到新备份（不覆盖用户后来改的东西），再把选中的备份改回来，
 * 并按侧车把被摘掉的 bundle 放回清单。
 * @param backupPath 备份文件名或路径，必须在 profile 目录里、且符合备份命名。
 */
export function restoreProfileBackup(profileDir, backupPath) {
  const name = basename(String(backupPath ?? ''))
  if (!BACKUP_NAME_RE.test(name)) throw new Error('只认配置目录里的补丁层备份（cordis.patch.yml.bak-<时间戳>）')
  return withProfileLock(profileDir, () => {
    const target = join(profileDir, name)
    if (!existsSync(target)) throw new Error(`${name} 不在了`)
    const patchPath = patchPathOf(profileDir)
    let movedAside = null
    if (existsSync(patchPath)) {
      movedAside = nextBackupPath(patchPath)
      renameSync(patchPath, movedAside)
    }
    // 只看这份自己的侧车：latestRecovery 只穿过摘掉列表为空的备份，链上更新的几份没东西可放回；
    // 以前在这里把整串未处理的都合进来，会把之后已被用户卸掉的插件也塞回 bundles。
    renameSync(target, patchPath)
    let restoredBundles = []
    let skippedBundles = []
    const sidecar = sidecarOf(target)
    if (existsSync(sidecar)) {
      try {
        const own = JSON.parse(readFileSync(sidecar, 'utf8')).dropped
        const dropped = [...new Set(Array.isArray(own) ? own : [])]
        if (dropped.length) {
          const manifestPath = join(profileDir, 'package.json')
          const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
          const profile = manifest?.dsh?.profile
          if (profile && typeof profile === 'object') {
            const { kept, skipped } = installedOnly(manifest, dropped)
            skippedBundles = skipped
            const bundles = Array.isArray(profile.bundles) ? profile.bundles : (profile.bundles = [])
            for (const droppedName of kept) if (!bundles.includes(droppedName)) bundles.push(droppedName)
            if (kept.length) writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
            restoredBundles = kept
          }
        }
      } catch { /* 侧车或清单坏了：补丁层已经还原，bundle 列表手工改 */ }
      try { unlinkSync(sidecar) } catch { /* 已经不在 */ }
    }
    settlePendingRecoveries(profileDir)
    return { restored: name, movedAside, restoredBundles, skippedBundles }
  })
}
