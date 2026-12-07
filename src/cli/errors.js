/**
 * `dshx` AI 控制面的统一错误类与语义化退出码。
 *
 * 退出码契约固定不变，方便 AI 代理在解析 stdout 前先按退出码分流：
 * - 0: 成功
 * - 2: 参数 / 用法 / 校验错误
 * - 3: 管理守护进程不可达或无头拉起超时
 * - 4: 目标不存在或匹配歧义（带 candidates）
 * - 5: 运行时操作 / 启动失败 / 状态冲突
 * - 6: 远端设备 / 网络 / 上游错误
 */

export const EXIT_CODES = Object.freeze({
  OK: 0,
  USAGE: 2,
  DAEMON_UNREACHABLE: 3,
  NOT_FOUND: 4,
  OPERATION_FAILED: 5,
  REMOTE_ERROR: 6,
})

export class CliError extends Error {
  /**
   * @param {object} options
   * @param {string} options.code 稳定错误码（大写蛇形）
   * @param {string} options.message 简明错误信息
   * @param {number} [options.exitCode] 语义化退出码
   * @param {string} [options.hint] 可执行的修复建议
   * @param {Array<object>} [options.candidates] 歧义/未命中时的候选列表
   * @param {Array<string>} [options.suggestedCommands] 下一步推荐命令
   * @param {object} [options.details] 结构化附加证据
   */
  constructor({
    code = 'OPERATION_FAILED',
    message = 'Operation failed',
    exitCode = EXIT_CODES.OPERATION_FAILED,
    hint = '',
    candidates = undefined,
    suggestedCommands = undefined,
    details = undefined,
  } = {}) {
    super(String(message || 'Operation failed'))
    this.name = 'CliError'
    this.code = String(code || 'OPERATION_FAILED')
    this.exitCode = Number.isInteger(exitCode) ? exitCode : EXIT_CODES.OPERATION_FAILED
    this.hint = hint ? String(hint) : ''
    if (Array.isArray(candidates) && candidates.length) this.candidates = candidates
    if (Array.isArray(suggestedCommands) && suggestedCommands.length) this.suggestedCommands = suggestedCommands
    if (details !== undefined && details !== null) this.details = details
  }
}

export function usageError(message, extra = {}) {
  return new CliError({
    code: 'USAGE_ERROR',
    message,
    exitCode: EXIT_CODES.USAGE,
    ...extra,
  })
}

export function notFoundError(message, extra = {}) {
  return new CliError({
    code: 'NOT_FOUND',
    message,
    exitCode: EXIT_CODES.NOT_FOUND,
    ...extra,
  })
}

export function ambiguousError(message, candidates = [], extra = {}) {
  return new CliError({
    code: 'AMBIGUOUS_TARGET',
    message,
    exitCode: EXIT_CODES.NOT_FOUND,
    candidates,
    ...extra,
  })
}

export function daemonUnreachableError(message, extra = {}) {
  return new CliError({
    code: 'DAEMON_UNREACHABLE',
    message,
    exitCode: EXIT_CODES.DAEMON_UNREACHABLE,
    ...extra,
  })
}

export function classifyHttpError(status, payload, { method = 'GET', path = '' } = {}) {
  const rawMessage = (payload && typeof payload === 'object' && typeof payload.error === 'string' && payload.error.trim())
    || (typeof payload === 'string' && payload.trim())
    || `HTTP ${status} from ${method} ${path}`
  const remoteCode = payload && typeof payload === 'object' && typeof payload.code === 'string' ? payload.code : ''

  if (remoteCode === 'remote-not-prepared' || remoteCode === 'remote-offline' || remoteCode === 'remote-unsupported') {
    return new CliError({
      code: 'REMOTE_ERROR',
      message: rawMessage,
      exitCode: EXIT_CODES.REMOTE_ERROR,
      hint: remoteCode === 'remote-not-prepared'
        ? 'Run `dshx remote prepare <device>` to deploy dsh-x-core on the remote device first.'
        : 'Check remote connectivity via `dshx remote test <device>` or `dshx remote overview`.',
      details: payload && typeof payload === 'object' ? { status, ...payload } : { status },
    })
  }
  if (status === 401 || status === 403) {
    return new CliError({
      code: 'UNAUTHORIZED',
      message: rawMessage,
      exitCode: EXIT_CODES.OPERATION_FAILED,
      hint: 'Check manager-token.json or pass --token <launchToken> matching the running DSH-X daemon.',
      details: { status, method, path },
    })
  }
  if (status === 404) {
    return new CliError({
      code: 'NOT_FOUND',
      message: rawMessage,
      exitCode: EXIT_CODES.NOT_FOUND,
      details: { status, method, path },
    })
  }
  if (status === 409) {
    return new CliError({
      code: 'CONFLICT',
      message: rawMessage,
      exitCode: EXIT_CODES.OPERATION_FAILED,
      hint: 'Another plugin/install/repair operation is in progress or state changed; retry after it finishes.',
      details: payload && typeof payload === 'object' ? { status, ...payload } : { status },
    })
  }
  if (status === 400 || status === 405 || status === 413 || status === 422) {
    return new CliError({
      code: 'BAD_REQUEST',
      message: rawMessage,
      exitCode: EXIT_CODES.USAGE,
      details: payload && typeof payload === 'object' ? { status, ...payload } : { status },
    })
  }
  if (status === 502 || status === 503 || status === 504) {
    return new CliError({
      code: 'REMOTE_ERROR',
      message: rawMessage,
      exitCode: EXIT_CODES.REMOTE_ERROR,
      details: payload && typeof payload === 'object' ? { status, ...payload } : { status },
    })
  }
  return new CliError({
    code: 'OPERATION_FAILED',
    message: rawMessage,
    exitCode: EXIT_CODES.OPERATION_FAILED,
    details: payload && typeof payload === 'object' ? { status, ...payload } : { status },
  })
}

export function normalizeError(error) {
  if (error instanceof CliError) return error
  const message = error instanceof Error ? error.message : String(error ?? 'Unknown error')
  const code = error?.code
  if (code === 'ECONNREFUSED' || code === 'ENOENT' || code === 'ECONNRESET' || /fetch failed/i.test(message)) {
    return new CliError({
      code: 'NETWORK_ERROR',
      message,
      exitCode: EXIT_CODES.REMOTE_ERROR,
    })
  }
  return new CliError({
    code: 'OPERATION_FAILED',
    message,
    exitCode: EXIT_CODES.OPERATION_FAILED,
  })
}
