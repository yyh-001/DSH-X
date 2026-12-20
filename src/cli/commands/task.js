/**
 * `dshx task`：面向 Orca / AI Agent / 终端脚本的通用多实例任务派发、状态轮询与取消命令组。
 */
import { readFileSync } from 'node:fs'
import { usageError } from '../errors.js'
import { createTaskBridge, DEFAULT_MAX_MESSAGES, MAX_WAIT_MS } from '../task-bridge.js'

function readStdinUtf8() {
  return new Promise((resolve, reject) => {
    const chunks = []
    process.stdin.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    process.stdin.on('error', reject)
  })
}

async function resolvePromptInput(flags) {
  const hasPrompt = flags.has('prompt')
  const hasPromptFile = flags.has('prompt-file')
  if (hasPrompt && hasPromptFile) {
    throw usageError('Specify either --prompt or --prompt-file, not both.')
  }
  if (!hasPrompt && !hasPromptFile) {
    throw usageError('`dshx task send` requires --prompt <text> or --prompt-file <path|->.')
  }
  let text = ''
  if (hasPrompt) {
    text = flags.string('prompt')
  } else {
    const fileRef = flags.string('prompt-file')
    if (!fileRef) throw usageError('Flag --prompt-file requires a file path or "-".')
    if (fileRef === '-') {
      text = await readStdinUtf8()
    } else {
      try {
        text = readFileSync(fileRef, 'utf8')
      } catch (error) {
        throw usageError(`Cannot read --prompt-file "${fileRef}": ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }
  if (!text.trim()) {
    throw usageError('Prompt text must not be empty or whitespace-only.')
  }
  return text
}

function resolveTargetArg(args, globalOpts) {
  const positional = typeof args[0] === 'string' ? args[0].trim() : ''
  const flagTarget = String(globalOpts.launch || '').trim()
  if (positional && flagTarget && positional !== flagTarget) {
    throw usageError('Specify target either as positional <target> or via --launch, not both with different values.')
  }
  return flagTarget || positional
}

function requireSessionFlag(flags, sub) {
  const sessionId = flags.string('session').trim()
  if (!sessionId) {
    throw usageError(`\`dshx task ${sub}\` requires --session <sessionId>.`, {
      hint: 'Run `dshx task sessions --launch <target>` to inspect available sessions.',
    })
  }
  return sessionId
}

export async function runTask(client, sub, args, flags, globalOpts) {
  const action = sub || 'sessions'
  const bridge = createTaskBridge(client, { timeoutMs: globalOpts.timeoutMs })

  if (action === 'sessions') {
    const target = resolveTargetArg(args, globalOpts)
    const limit = globalOpts.limit || (flags.has('limit') ? flags.int('limit', 0, { min: 1, max: 1000 }) : 0)
    const onlyLive = flags.bool('only-live', false)
    return await bridge.listSessions({ target, limit, onlyLive })
  }

  if (action === 'send') {
    const target = resolveTargetArg(args, globalOpts)
    const prompt = await resolvePromptInput(flags)
    const sessionId = flags.string('session').trim()
    const cwd = flags.string('cwd').trim()
    const preset = flags.string('preset').trim()
    const mode = flags.string('mode', 'queue').trim().toLowerCase()
    if (mode !== 'queue' && mode !== 'steer') {
      throw usageError(`Invalid --mode "${mode}". Expected "queue" or "steer".`)
    }
    // 默认安全策略：--auto-start 默认 false（不自动拉起已停止实例），--wait 默认 false（异步秒回）
    const autoStart = flags.bool('auto-start', false)
    const wait = flags.bool('wait', false)
    const waitMs = flags.has('wait-ms')
      ? flags.int('wait-ms', MAX_WAIT_MS, { min: 1, max: MAX_WAIT_MS })
      : MAX_WAIT_MS
    const maxMessages = flags.has('max-messages')
      ? flags.int('max-messages', DEFAULT_MAX_MESSAGES, { min: 1, max: 200 })
      : DEFAULT_MAX_MESSAGES

    return await bridge.sendTask({
      target,
      prompt,
      sessionId,
      cwd,
      preset,
      mode,
      autoStart,
      wait,
      waitMs,
      maxMessages,
    })
  }

  if (action === 'get') {
    const target = resolveTargetArg(args, globalOpts)
    const sessionId = requireSessionFlag(flags, 'get')
    const afterSeq = flags.has('after-seq')
      ? flags.int('after-seq', -1, { min: -1, max: Number.MAX_SAFE_INTEGER })
      : -1
    const waitMs = flags.has('wait-ms')
      ? flags.int('wait-ms', 0, { min: 0, max: MAX_WAIT_MS })
      : 0
    const maxMessages = flags.has('max-messages')
      ? flags.int('max-messages', DEFAULT_MAX_MESSAGES, { min: 1, max: 200 })
      : DEFAULT_MAX_MESSAGES

    return await bridge.getTask({
      target,
      sessionId,
      afterSeq,
      waitMs,
      maxMessages,
    })
  }

  if (action === 'cancel') {
    const target = resolveTargetArg(args, globalOpts)
    const sessionId = requireSessionFlag(flags, 'cancel')
    return await bridge.cancelTask({ target, sessionId })
  }

  if (action === 'events') {
    const target = resolveTargetArg(args, globalOpts)
    const sessionId = requireSessionFlag(flags, 'events')
    const beforeSeq = flags.has('before-seq')
      ? flags.int('before-seq', 0, { min: 0, max: Number.MAX_SAFE_INTEGER })
      : undefined
    const throughSeq = flags.has('through-seq')
      ? flags.int('through-seq', 0, { min: 0, max: Number.MAX_SAFE_INTEGER })
      : undefined
    const maxMessages = flags.has('max-messages')
      ? flags.int('max-messages', DEFAULT_MAX_MESSAGES, { min: 1, max: 200 })
      : DEFAULT_MAX_MESSAGES

    return await bridge.getSessionEvents({
      target,
      sessionId,
      beforeSeq,
      throughSeq,
      maxMessages,
    })
  }

  throw usageError(`Unknown task subcommand: "${action}". Expected sessions|send|get|cancel|events.`)
}
