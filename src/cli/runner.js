/**
 * `dshx` AI 控制面主路由器：保证任何正常路径、参数错误、网络异常或未捕获错误
 * 都只输出一份合法脱敏 JSON 信封，并返回语义化退出码。
 */
import { CORE_VERSION } from '../app-version.js'
import { parseArgv } from './args.js'
import { EXIT_CODES, normalizeError, usageError } from './errors.js'
import { redactText, redactValue } from './redact.js'
import { COMMAND_GROUPS, buildSchemaPayload } from './schema.js'

function formatJson(payload, pretty = false) {
  return pretty ? `${JSON.stringify(payload, null, 2)}\n` : `${JSON.stringify(payload)}\n`
}

/**
 * 执行一次 CLI 调用并返回 `{ exitCode, payload, stdout }`（便于单测与可执行入口共用）。
 */
export async function executeCli(argv) {
  const startedAt = Date.now()
  let pretty = false
  let commandLabel = 'schema'
  let metaExtras = {}

  try {
    const { positionals, globalOpts, flags } = parseArgv(argv)
    pretty = globalOpts.pretty

    // --version / -v
    if (globalOpts.version && positionals.length === 0) {
      commandLabel = 'version-info'
      const payload = {
        ok: true,
        data: { tool: 'dshx', version: CORE_VERSION, node: process.versions.node },
        meta: { command: commandLabel, elapsedMs: Date.now() - startedAt },
      }
      return { exitCode: EXIT_CODES.OK, payload, stdout: formatJson(payload, pretty) }
    }

    const [groupRaw, subRaw, ...rest] = positionals
    const group = String(groupRaw || '').trim().toLowerCase()
    const sub = String(subRaw || '').trim().toLowerCase()

    // 裸跑 `dshx`、`-h/--help`、`dshx schema [group]`、`dshx <group> [sub] --describe`
    if (!group || group === 'schema' || globalOpts.help || globalOpts.describe) {
      const targetGroup = group === 'schema' ? sub : group
      const targetSub = group === 'schema' ? (rest[0] || '') : sub
      commandLabel = targetGroup ? `schema ${targetGroup}` : 'schema'
      const schema = buildSchemaPayload(targetGroup, targetSub)
      if (!schema) {
        throw usageError(`Unknown command group or subcommand: "${[targetGroup, targetSub].filter(Boolean).join(' ')}".`, {
          hint: 'Run `dshx schema` to list all supported groups.',
          candidates: Object.keys(COMMAND_GROUPS).map((name) => ({ group: name, summary: COMMAND_GROUPS[name].summary })),
        })
      }
      const payload = {
        ok: true,
        data: schema,
        meta: { command: commandLabel, elapsedMs: Date.now() - startedAt },
      }
      return { exitCode: EXIT_CODES.OK, payload, stdout: formatJson(payload, pretty) }
    }

    commandLabel = sub && !['status', 'doctor', 'logs', 'api'].includes(group) ? `${group} ${sub}` : group

    if (!Object.hasOwn(COMMAND_GROUPS, group)) {
      throw usageError(`Unknown command group: "${group}".`, {
        hint: 'Run `dshx schema` to inspect all supported command groups.',
        candidates: Object.keys(COMMAND_GROUPS).map((name) => ({ group: name, summary: COMMAND_GROUPS[name].summary })),
        suggestedCommands: ['dshx schema', 'dshx status'],
      })
    }

    // 独立处理 daemon（status 永不自动拉起，start 自己拉起，stop 自己停止）
    if (group === 'daemon') {
      const { runDaemon } = await import('./commands/status.js')
      const data = await runDaemon(sub, rest, flags, globalOpts)
      const payload = {
        ok: true,
        data: redactValue(data),
        meta: { command: commandLabel, elapsedMs: Date.now() - startedAt },
      }
      return { exitCode: EXIT_CODES.OK, payload, stdout: formatJson(payload, pretty) }
    }

    // 离线优先命令：doctor --offline / logs --offline 绝不自动拉起守护进程
    if (group === 'doctor' && globalOpts.offline) {
      const { runDoctor } = await import('./commands/ops.js')
      const data = await runDoctor(null, positionals.slice(1), flags, globalOpts)
      const payload = {
        ok: true,
        data: redactValue(data),
        meta: { command: commandLabel, elapsedMs: Date.now() - startedAt, offline: true },
      }
      return { exitCode: EXIT_CODES.OK, payload, stdout: formatJson(payload, pretty) }
    }
    if (group === 'logs' && globalOpts.offline) {
      const { runLogs } = await import('./commands/ops.js')
      const data = await runLogs(null, positionals.slice(1), flags, globalOpts)
      const payload = {
        ok: true,
        data: redactValue(data),
        meta: { command: commandLabel, elapsedMs: Date.now() - startedAt, offline: true },
      }
      return { exitCode: EXIT_CODES.OK, payload, stdout: formatJson(payload, pretty) }
    }

    const { createClient } = await import('./client.js')
    let client
    try {
      client = await createClient(globalOpts, { autoStart: true })
    } catch (error) {
      if (group === 'task' && (error?.code === 'DAEMON_UNREACHABLE' || error?.code === 'DAEMON_START_TIMEOUT')) {
        const { CliError } = await import('./errors.js')
        throw new CliError({
          code: 'MANAGER_UNREACHABLE',
          message: error.message,
          exitCode: EXIT_CODES.DAEMON_UNREACHABLE,
          hint: error.hint,
          suggestedCommands: error.suggestedCommands,
        })
      }
      throw error
    }

    const scopeDevice = ['instance', 'backup', 'version', 'api', 'status', 'task'].includes(group)
    const scopeLaunch = ['instance', 'backup', 'api'].includes(group)
    const scopeHome = ['instance', 'backup', 'version', 'api'].includes(group)
    const needsScope = (scopeDevice && Boolean(globalOpts.device) && String(globalOpts.device).trim().toLowerCase() !== 'local')
      || (scopeLaunch && Boolean(globalOpts.launch))
      || (scopeHome && Boolean(globalOpts.home))
    if (needsScope) {
      const { applyGlobalScope } = await import('./resolvers.js')
      await applyGlobalScope(client, globalOpts, { scopeDevice, scopeLaunch, scopeHome })
    }
    metaExtras = {
      managerUrl: client.baseUrl,
      device: client.deviceMeta,
      autoStarted: client.autoStarted,
    }

    let rawData
    if (group === 'status') {
      const { runStatus } = await import('./commands/status.js')
      rawData = await runStatus(client, globalOpts)
    } else if (group === 'launch') {
      const { runLaunch } = await import('./commands/launch.js')
      rawData = await runLaunch(client, sub, rest, flags, globalOpts)
    } else if (group === 'task') {
      const { runTask } = await import('./commands/task.js')
      rawData = await runTask(client, sub, rest, flags, globalOpts)
    } else if (group === 'instance') {
      const { runInstance } = await import('./commands/instance.js')
      rawData = await runInstance(client, sub, rest, flags, globalOpts)
    } else if (group === 'data') {
      const { runData } = await import('./commands/data.js')
      rawData = await runData(client, sub, rest, flags, globalOpts)
    } else if (group === 'version') {
      const { runVersion } = await import('./commands/version.js')
      rawData = await runVersion(client, sub, rest, flags)
    } else if (group === 'remote') {
      const { runRemote } = await import('./commands/remote.js')
      rawData = await runRemote(client, sub, rest, flags, globalOpts)
    } else if (group === 'mobile') {
      const { runMobile } = await import('./commands/mobile.js')
      rawData = await runMobile(client, sub, rest, flags, globalOpts)
    } else if (group === 'doctor') {
      const { runDoctor } = await import('./commands/ops.js')
      rawData = await runDoctor(client, positionals.slice(1), flags, globalOpts)
    } else if (group === 'repair') {
      const { runRepair } = await import('./commands/ops.js')
      rawData = await runRepair(client, sub, rest, flags)
    } else if (group === 'backup') {
      const { runBackup } = await import('./commands/ops.js')
      rawData = await runBackup(client, sub, rest, flags)
    } else if (group === 'logs') {
      const { runLogs } = await import('./commands/ops.js')
      rawData = await runLogs(client, positionals.slice(1), flags, globalOpts)
    } else if (group === 'settings') {
      const { runSettings } = await import('./commands/ops.js')
      rawData = await runSettings(client, sub, rest, flags)
    } else if (group === 'api') {
      const { runApi } = await import('./commands/ops.js')
      rawData = await runApi(client, positionals.slice(1), flags)
    }

    const preservePairing = Boolean(rawData && typeof rawData === 'object' && rawData.__preservePairing === true)
    if (preservePairing) {
      const { __preservePairing, ...cleaned } = rawData
      rawData = cleaned
    }

    const safeData = redactValue(rawData, {
      preservePairing,
      preserveWorkflowTokens: group === 'api',
    })
    const payload = {
      ok: true,
      data: safeData,
      meta: {
        command: commandLabel,
        elapsedMs: Date.now() - startedAt,
        ...metaExtras,
      },
    }
    return { exitCode: EXIT_CODES.OK, payload, stdout: formatJson(payload, pretty) }
  } catch (error) {
    const cliErr = normalizeError(error)
    const payload = {
      ok: false,
      code: cliErr.code,
      message: redactText(cliErr.message),
      ...(cliErr.hint ? { hint: redactText(cliErr.hint) } : {}),
      ...(cliErr.candidates ? { candidates: redactValue(cliErr.candidates) } : {}),
      ...(cliErr.suggestedCommands ? { suggestedCommands: cliErr.suggestedCommands } : {}),
      ...(cliErr.details !== undefined ? { details: redactValue(cliErr.details) } : {}),
      meta: {
        command: commandLabel,
        elapsedMs: Date.now() - startedAt,
        ...metaExtras,
      },
    }
    return {
      exitCode: cliErr.exitCode,
      payload,
      stdout: formatJson(payload, pretty),
    }
  }
}
