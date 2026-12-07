/**
 * `dshx remote`：WSL / SSH 远程设备连接、准备初始化、远端状态探测、生命周期控制与实例镜像双向推拉。
 */
import { requirePositional } from '../args.js'
import { CliError, EXIT_CODES, usageError } from '../errors.js'
import { resolveDevice, resolveInstance } from '../resolvers.js'

export async function runRemote(client, sub, args, flags, globalOpts) {
  const action = sub || 'list'

  if (action === 'list') {
    return await client.rawRequest('GET', '/api/connections')
  }

  if (action === 'overview') {
    const probe = flags.bool('probe', true)
    return await client.rawRequest('GET', '/api/remote/overview', {
      query: probe ? {} : { probe: '0' },
    })
  }

  if (action === 'test') {
    const target = requirePositional(args, 0, 'id|name')
    const dev = await resolveDevice(client, target, { commandPrefix: 'dshx remote test' })
    if (dev.id === 'local') throw usageError('`dshx remote test` requires a remote WSL or SSH device.')
    return await client.rawRequest('POST', '/api/connections/test', { body: { id: dev.id } })
  }

  if (action === 'add') {
    const kind = flags.string('kind')
    if (kind !== 'wsl' && kind !== 'ssh') {
      throw usageError('`dshx remote add` requires --kind wsl or --kind ssh.')
    }
    const name = flags.string('name')
    if (!name) throw usageError('`dshx remote add` requires --name <name>.')
    const body = { kind, name }
    if (kind === 'wsl') {
      const distro = flags.string('wsl-distro') || flags.string('distro')
      if (!distro) throw usageError('`dshx remote add --kind wsl` requires --wsl-distro <distro>.')
      body.wslDistro = distro
      if (flags.has('wsl-user') || flags.has('user')) body.wslUser = flags.string('wsl-user') || flags.string('user')
    } else {
      if (flags.has('host')) body.host = flags.string('host')
      if (flags.has('port')) body.port = flags.int('port', 22, { min: 1, max: 65535 })
      if (flags.has('username') || flags.has('user')) body.username = flags.string('username') || flags.string('user')
      if (flags.has('auth-type')) body.authType = flags.string('auth-type')
      if (flags.has('private-key')) body.privateKeyPath = flags.string('private-key')
      if (flags.has('ssh-alias')) body.sshConfigAlias = flags.string('ssh-alias')
      if (flags.has('password')) body.password = flags.string('password')
      if (flags.has('passphrase')) body.passphrase = flags.string('passphrase')
      if (flags.has('fingerprint')) body.hostKeyFingerprint = flags.string('fingerprint')
    }
    return await client.rawRequest('POST', '/api/connections', { body })
  }

  if (action === 'remove') {
    const target = requirePositional(args, 0, 'id|name')
    const dev = await resolveDevice(client, target, { commandPrefix: 'dshx remote remove' })
    if (dev.id === 'local') throw usageError('Cannot remove local device.')
    await client.rawRequest('POST', '/api/connections/remove', { body: { id: dev.id } })
    return { ok: true, removed: { id: dev.id, name: dev.name, kind: dev.kind } }
  }

  if (action === 'prepare') {
    const target = requirePositional(args, 0, 'id|name')
    const dev = await resolveDevice(client, target, { commandPrefix: 'dshx remote prepare' })
    if (dev.id === 'local') throw usageError('`dshx remote prepare` requires a remote WSL or SSH device.')
    const started = await client.rawRequest('POST', '/api/connections/prepare', { body: { id: dev.id } })
    if (!globalOpts.wait) return started

    const deadline = Date.now() + Math.max(globalOpts.timeoutMs || 15_000, 120_000)
    let latest = started?.prepare || null
    while (Date.now() < deadline) {
      const res = await client.rawRequest('GET', '/api/connections/prepare', { query: { id: dev.id } })
      latest = res?.prepare || latest
      if (!latest || ['ready', 'awaiting-install', 'error', 'cancelled'].includes(latest.status)) {
        break
      }
      await new Promise((r) => setTimeout(r, 350))
    }
    if (latest?.status === 'error') {
      throw new CliError({
        code: 'REMOTE_ERROR',
        message: latest.error || `Remote prepare failed for "${dev.name}"`,
        exitCode: EXIT_CODES.REMOTE_ERROR,
        details: { prepare: latest },
      })
    }
    return {
      ok: true,
      prepare: latest,
      ...(latest?.status === 'awaiting-install'
        ? { suggestedCommands: [`dshx remote prepare-confirm ${dev.id}`] }
        : {}),
    }
  }

  if (action === 'prepare-confirm') {
    const target = requirePositional(args, 0, 'id|name')
    const dev = await resolveDevice(client, target)
    return await client.rawRequest('POST', '/api/connections/prepare/confirm', { body: { id: dev.id } })
  }

  if (action === 'prepare-cancel') {
    const target = requirePositional(args, 0, 'id|name')
    const dev = await resolveDevice(client, target)
    return await client.rawRequest('POST', '/api/connections/prepare/cancel', { body: { id: dev.id } })
  }

  if (action === 'inspect') {
    const target = requirePositional(args, 0, 'id|name')
    const dev = await resolveDevice(client, target, { commandPrefix: 'dshx remote inspect' })
    if (dev.id === 'local') throw usageError('`dshx remote inspect` requires a remote WSL or SSH device.')
    const home = flags.string('home') || globalOpts.home || '~/.dsh'
    return await client.rawRequest('GET', '/api/remote/inspect', {
      query: { connectionId: dev.id, home },
      timeoutMs: 60_000,
    })
  }

  if (action === 'control') {
    const target = requirePositional(args, 0, 'id|name')
    const dev = await resolveDevice(client, target)
    const op = flags.string('action')
    if (!['disconnect', 'stop', 'restart'].includes(op)) {
      throw usageError('`dshx remote control` requires --action disconnect|stop|restart.')
    }
    return await client.rawRequest('POST', '/api/connections/remote', {
      body: { id: dev.id, action: op },
      timeoutMs: 60_000,
    })
  }

  if (action === 'push') {
    const devRef = flags.string('device') || globalOpts.device || args[0]
    const instRef = flags.string('instance') || args[1]
    if (!devRef || !instRef) {
      throw usageError('`dshx remote push` requires --device <id|name> and --instance <id|name>.')
    }
    const dev = await resolveDevice(client, devRef)
    const { instance } = await resolveInstance(client, instRef, { scoped: false })
    return await client.rawRequest('POST', '/api/remote/environments/push', {
      body: {
        connectionId: dev.id,
        environmentId: instance.id,
        ...(flags.has('name') ? { name: flags.string('name') } : {}),
        ...(flags.bool('include-skills', false) ? { includeSkills: true } : {}),
      },
      timeoutMs: 10 * 60 * 1000,
    })
  }

  if (action === 'pull') {
    const devRef = flags.string('device') || globalOpts.device || args[0]
    const instRef = flags.string('instance') || args[1]
    if (!devRef || !instRef) {
      throw usageError('`dshx remote pull` requires --device <id|name> and --instance <remoteEnvId|name>.')
    }
    const dev = await resolveDevice(client, devRef)
    // 支持传远端实例名或 ID：通过 x-dsh-connection 解析远端环境列表
    let remoteEnvId = instRef
    try {
      const remoteEnvs = await client.rawRequest('GET', '/api/environments', {
        headers: { 'x-dsh-connection': dev.id },
      })
      const list = Array.isArray(remoteEnvs?.environments) ? remoteEnvs.environments : []
      const matched = list.find((e) => e.id === instRef)
        || list.find((e) => String(e.name || '').toLowerCase() === instRef.toLowerCase())
      if (matched) remoteEnvId = matched.id
    } catch { /* 若列表暂不可取，直接透传 raw ID 由后端校验 */ }
    return await client.rawRequest('POST', '/api/remote/environments/pull', {
      body: {
        connectionId: dev.id,
        environmentId: remoteEnvId,
        ...(flags.has('name') ? { name: flags.string('name') } : {}),
        ...(flags.bool('include-skills', false) ? { includeSkills: true } : {}),
      },
      timeoutMs: 10 * 60 * 1000,
    })
  }

  throw usageError(`Unknown remote subcommand: "${action}". Expected list|overview|test|add|remove|prepare|prepare-confirm|prepare-cancel|inspect|control|push|pull.`)
}
