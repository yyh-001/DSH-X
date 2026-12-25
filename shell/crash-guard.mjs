/**
 * 主进程异常与崩溃兜底（纯逻辑，不 import electron，node --test 可直接测）。
 *
 * 背景（#117 之后的 item 40）：Electron 主进程里未捕获的异常默认只弹一个错误框甚至静默放过，
 * 一旦异常发生在窗口/托盘生命周期里，界面就会「消失但进程还在」；渲染/GPU 进程崩溃也没有日志可查。
 * 这里把「记录、限流恢复、失败降级」三件事抽成可测的纯函数，由 shell/main.mjs 接线。
 */

/** 正常结束的渲染进程退出原因：不用重载。 */
export const CLEAN_EXIT_REASONS = Object.freeze(new Set(['clean-exit', 'killed']))

/**
 * 渲染进程反复崩溃后的本地降级页：不再无限 reload 黑屏，把原因说清楚并给一个重新加载入口
 * （retryUrl 由外壳生成，页面里只做整页跳转）。不依赖管理服务在不在，也不经过页面 IPC。
 * 单独放在 crash-guard.mjs（核心层）里，不动随安装包固化的 shell/pages.mjs，保持 shell_changed=0。
 */
export function crashPage(lang, dark, { retryUrl = '' } = {}) {
  const en = lang === 'en'
  const title = en ? 'This page keeps crashing' : '页面进程反复崩溃'
  const hint = en
    ? 'The desktop shell has logged the crash. Reload to try again; if it keeps happening, check the logs (manager.log / shell-crash.log).'
    : '已把崩溃原因写进外壳日志。可以点下面的按钮重新加载；如果一直崩溃，请查看日志（manager.log / shell-crash.log）。'
  const action = en ? 'Reload' : '重新加载'
  const [color, background, button] = dark ? ['#e7e9ee', '#15171c', '#3b6cff'] : ['#1c2436', '#f5f8ff', '#3b6cff']
  const script = retryUrl
    ? `<script>document.getElementById('retry').addEventListener('click',()=>{location.href=${JSON.stringify(String(retryUrl))}})</script>`
    : ''
  const control = retryUrl ? `<button id="retry" type="button">${action}</button>` : ''
  return `<!doctype html><html lang="${en ? 'en' : 'zh-CN'}"><head><meta charset="utf-8"><title>${title}</title><style>
  :root{color-scheme:${dark ? 'dark' : 'light'}}
  html,body{height:100%}body{margin:0;display:grid;place-items:center;background:${background};color:${color};font:14px/1.6 system-ui,sans-serif}
  .card{max-width:460px;padding:0 32px;text-align:center}h1{margin:0 0 10px;font-size:16px;font-weight:600}
  p{margin:0 0 20px;opacity:.82}button{border:0;border-radius:8px;padding:9px 22px;background:${button};color:#fff;font:inherit;cursor:pointer}
  </style></head><body><div class="card"><h1>${title}</h1><p>${hint}</p>${control}</div>${script}</body></html>`
}

/** 把任意抛出值整理成一行摘要 + 可落盘的堆栈。 */
export function describeError(error) {
  if (error instanceof Error) {
    const firstLine = `${error.name || 'Error'}: ${error.message || ''}`.trim()
    const stack = String(error.stack || firstLine).slice(0, 8000)
    return { firstLine, stack }
  }
  if (typeof error === 'string') return { firstLine: error.split('\n')[0].slice(0, 400), stack: error.slice(0, 8000) }
  try {
    const text = JSON.stringify(error)
    const firstLine = `NonError: ${String(text ?? error ?? '').slice(0, 400)}`
    return { firstLine, stack: firstLine }
  } catch {
    return { firstLine: `NonError: ${String(error)}`.slice(0, 400), stack: '' }
  }
}

/**
 * 崩溃日志：manager.log 里写一行（走 shellLog），同时把完整堆栈追加到 shell-crash.log。
 * 文件超过 maxBytes 时不再追加堆栈，避免日志把磁盘写爆（摘要行仍会进 manager.log）。
 */
export function createCrashJournal({
  file = '',
  append = null,
  statSize = null,
  maxBytes = 512 * 1024,
  now = () => Date.now(),
} = {}) {
  function record(kind, error, extra = '') {
    const at = new Date(now()).toISOString()
    const { firstLine, stack } = describeError(error)
    const suffix = extra ? ` ${extra}` : ''
    const line = `[${kind}] ${firstLine}${suffix}`
    if (file && typeof append === 'function') {
      try {
        const size = typeof statSize === 'function' ? statSize(file) : 0
        if (!(size > maxBytes)) {
          const detail = stack && stack !== firstLine ? `\n${stack}` : ''
          append(file, `[${at}] ${kind}${suffix}\n${detail}\n\n`)
        }
      } catch { /* 日志写不进去不影响主流程 */ }
    }
    return line
  }
  return { record }
}

/**
 * 主进程兜底：挂 uncaughtException / unhandledRejection，先记日志再做一个防抖恢复。
 * 注册监听后 Electron 自带的「只弹框、不退出也不恢复」行为不再生效（见 Electron main init）。
 * 恢复回调里只做「把托盘/窗口/日志补回来」这类幂等动作，绝不再抛出。
 */
export function createCrashGuard({
  journal,
  log = () => {},
  recover = null,
  recoverDelayMs = 1200,
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
} = {}) {
  let installed = false
  let timer = null
  let recoveries = 0
  const counts = { uncaughtException: 0, unhandledRejection: 0 }

  function record(kind, error, extra = '') {
    counts[kind] = (counts[kind] || 0) + 1
    let line
    try {
      line = journal?.record ? journal.record(kind, error, extra) : `${kind}: ${describeError(error).firstLine}`
    } catch {
      line = `${kind}: ${describeError(error).firstLine}`
    }
    try { log(line) } catch { /* ignore */ }
    return line
  }

  function scheduleRecover() {
    if (typeof recover !== 'function' || timer !== null) return false
    timer = setTimeoutImpl(() => {
      timer = null
      recoveries += 1
      try {
        recover()
      } catch (error) {
        record('crash-recover-failed', error)
      }
    }, Math.max(0, Number(recoverDelayMs) || 0))
    return true
  }

  function uncaughtException(error, origin) {
    record('uncaughtException', error, origin ? `origin=${origin}` : '')
    scheduleRecover()
  }

  function unhandledRejection(reason) {
    record('unhandledRejection', reason)
    scheduleRecover()
  }

  function install(proc = globalThis.process) {
    if (installed || !proc || typeof proc.on !== 'function') return false
    proc.on('uncaughtException', uncaughtException)
    proc.on('unhandledRejection', unhandledRejection)
    installed = true
    return true
  }

  function dispose(proc = globalThis.process) {
    if (!installed) return
    installed = false
    if (timer !== null) { clearTimeoutImpl(timer); timer = null }
    try {
      proc?.off?.('uncaughtException', uncaughtException)
      proc?.off?.('unhandledRejection', unhandledRejection)
    } catch { /* ignore */ }
  }

  return {
    install,
    dispose,
    uncaughtException,
    unhandledRejection,
    recoverNow() {
      if (timer !== null) { clearTimeoutImpl(timer); timer = null }
      recoveries += 1
      try { recover?.() } catch (error) { record('crash-recover-failed', error) }
    },
    get installed() { return installed },
    get pending() { return timer !== null },
    get recoveries() { return recoveries },
    get counts() { return { ...counts } },
  }
}

/**
 * 渲染进程崩溃恢复器：按 key 记录时间窗内的崩溃次数。
 * - 前 maxAttempts 次按退避延迟自动恢复；
 * - 超过上限改走 fallback（展示本地崩溃页/提示），不再无限重载导致黑屏死循环。
 * 返回 'clean' | 'recover' | 'fallback'。
 */
export function createRendererRecovery({
  recover = () => {},
  fallback = () => {},
  log = () => {},
  now = () => Date.now(),
  maxAttempts = 3,
  windowMs = 60_000,
  delays = [0, 500, 2000],
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
} = {}) {
  const entries = new Map()

  function entryFor(key) {
    let entry = entries.get(key)
    if (!entry) {
      entry = { hits: [], timer: null }
      entries.set(key, entry)
    }
    return entry
  }

  function cancelTimer(entry) {
    if (entry.timer === null) return
    try { clearTimeoutImpl(entry.timer) } catch { /* ignore */ }
    entry.timer = null
  }

  function gone(key, details = {}) {
    const reason = String(details?.reason || 'unknown')
    const exitCode = details?.exitCode
    if (CLEAN_EXIT_REASONS.has(reason)) {
      try { log(`渲染进程正常退出 key=${key} reason=${reason} exitCode=${exitCode}`) } catch { /* ignore */ }
      return 'clean'
    }
    const entry = entryFor(key)
    const current = now()
    entry.hits = entry.hits.filter((at) => current - at < windowMs)
    entry.hits.push(current)
    cancelTimer(entry)
    const attempt = entry.hits.length
    if (attempt > maxAttempts) {
      try { log(`渲染进程连续崩溃 key=${key} reason=${reason} 次数=${attempt}，切换到降级页面`) } catch { /* ignore */ }
      try { fallback(key, details, attempt) } catch (error) { try { log(`降级页面加载失败 key=${key} ${describeError(error).firstLine}`) } catch { /* ignore */ } }
      return 'fallback'
    }
    const delay = Math.max(0, Number(delays[Math.min(attempt - 1, delays.length - 1)]) || 0)
    const run = () => {
      entry.timer = null
      try {
        recover(key, details, attempt)
      } catch (error) {
        try { log(`渲染进程恢复失败 key=${key} ${describeError(error).firstLine}`) } catch { /* ignore */ }
      }
    }
    if (delay > 0) entry.timer = setTimeoutImpl(run, delay)
    else run()
    return 'recover'
  }

  function reset(key) {
    const entry = entries.get(key)
    if (!entry) return
    cancelTimer(entry)
    entries.delete(key)
  }

  function count(key) {
    const entry = entries.get(key)
    if (!entry) return 0
    const current = now()
    entry.hits = entry.hits.filter((at) => current - at < windowMs)
    return entry.hits.length
  }

  return { gone, reset, count }
}
