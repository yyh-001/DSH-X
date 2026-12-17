import * as nodeModule from 'node:module'

/**
 * Node 原生 V8 字节码编译缓存（Node 22.8+ / Electron 44 内置 Node 24）。
 *
 * 为什么走内部变量 `DSH_X_COMPILE_CACHE_DIR` + `module.enableCompileCache()`，
 * 而不是直接给子进程传 `NODE_COMPILE_CACHE`：
 * 1. dsh 子进程的环境变量会被 agent 在 shell 里拉起的用户 node/pnpm 进程继承；
 *    直接设 `NODE_COMPILE_CACHE` 会让用户项目脚本把字节码写进启动器缓存目录，长期膨胀且互相污染；
 *    这里读取后立即 delete，缓存只作用于当前 dsh 进程本身。
 * 2. dsh 是常驻服务，Windows 停止实例的兜底是 `taskkill /T /F`（强杀进程，不触发 Node 退出钩子），
 *    实测只开 `enableCompileCache` 不主动刷盘时，强杀后磁盘上会是 0 个缓存文件；
 *    因此提供 `scheduleFlush()`，在 `runProfile` 结束稳定后（以及兜底定时）主动 `flushCompileCache()`，
 *    不拖慢首启就绪，强杀后下次冷启动也能直接命中缓存。
 */

const COMPILE_CACHE_STATUS_FAILED = nodeModule.constants?.compileCacheStatus?.FAILED ?? 0
const COMPILE_CACHE_STATUS_DISABLED = nodeModule.constants?.compileCacheStatus?.DISABLED ?? 3

function noopController(status, reason = '') {
  return {
    enabled: false,
    status,
    reason,
    directory: '',
    flushNow: () => false,
    scheduleFlush: () => {},
    cancelFlush: () => {},
  }
}

export function installCompileCache(options = {}) {
  const env = options.env || process.env
  const enable = Object.prototype.hasOwnProperty.call(options, 'enable') ? options.enable : nodeModule.enableCompileCache
  const flush = Object.prototype.hasOwnProperty.call(options, 'flush') ? options.flush : nodeModule.flushCompileCache
  const debug = options.debug ?? (env.DSH_PERF_DEBUG === '1')
  const log = options.log || console.error
  const setTimer = options.setTimer || setTimeout
  const clearTimer = options.clearTimer || clearTimeout

  const dir = String(env.DSH_X_COMPILE_CACHE_DIR || '').trim()
  // 用完即删，避免泄露给 dsh 后续派生的 agent shell 子进程。
  if (Object.prototype.hasOwnProperty.call(env, 'DSH_X_COMPILE_CACHE_DIR')) {
    delete env.DSH_X_COMPILE_CACHE_DIR
  }

  if (env.DSH_PERF_COMPILE_CACHE === '0' || env.NODE_DISABLE_COMPILE_CACHE === '1') {
    return noopController('disabled', 'opt-out')
  }
  // 用户自己显式配了 NODE_COMPILE_CACHE 时尊重其配置，不覆盖。
  if (String(env.NODE_COMPILE_CACHE || '').trim()) {
    return noopController('skipped', 'user-env')
  }
  if (!dir) {
    return noopController('skipped', 'no-dir')
  }
  if (typeof enable !== 'function') {
    return noopController('unsupported', 'no-api')
  }

  let result
  try {
    result = enable(dir)
  } catch (error) {
    if (debug) log(`[perf] V8 编译缓存启用失败：${error instanceof Error ? error.message : error}`)
    return noopController('failed', 'error')
  }

  const code = result && typeof result === 'object' ? result.status : undefined
  if (code === COMPILE_CACHE_STATUS_FAILED || code === COMPILE_CACHE_STATUS_DISABLED) {
    if (debug) log(`[perf] V8 编译缓存未启用（status=${code}）：${result?.message || ''}`)
    return noopController(code === COMPILE_CACHE_STATUS_DISABLED ? 'disabled' : 'failed', result?.message || '')
  }

  const directory = String(result?.directory || dir)
  if (debug) log(`[perf] V8 编译缓存已启用：${directory}`)

  let timer = null
  const cancelFlush = () => {
    if (timer === null) return
    clearTimer(timer)
    timer = null
  }
  const flushNow = () => {
    cancelFlush()
    if (typeof flush !== 'function') return false
    try {
      flush()
      if (debug) log(`[perf] V8 编译缓存已落盘：${directory}`)
      return true
    } catch (error) {
      if (debug) log(`[perf] V8 编译缓存落盘失败：${error instanceof Error ? error.message : error}`)
      return false
    }
  }
  const scheduleFlush = (delayMs = 1500) => {
    cancelFlush()
    const wait = Math.max(0, Number(delayMs) || 0)
    timer = setTimer(() => {
      timer = null
      flushNow()
    }, wait)
    // 不阻止短命命令（例如 dsh plugin list）正常退出；正常退出时 Node 自己也会刷盘。
    timer?.unref?.()
  }

  return {
    enabled: true,
    status: 'enabled',
    reason: '',
    directory,
    flushNow,
    scheduleFlush,
    cancelFlush,
  }
}
