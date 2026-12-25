/**
 * `dshx launch`：启动项（容器）全生命周期管理与日志查看。
 */
import { requirePositional } from '../args.js'
import { CliError, EXIT_CODES, usageError } from '../errors.js'
import { resolveDevice, resolveHome, resolveInstance, resolveLaunch } from '../resolvers.js'

function samePathLoose(left, right) {
  return String(left || '').trim().replace(/[\\/]+$/u, '').toLowerCase()
    === String(right || '').trim().replace(/[\\/]+$/u, '').toLowerCase()
}

function findMatchingInstance(preset, state) {
  const list = Array.isArray(state?.instances) ? state.instances : []
  const backend = preset.backend || 'local'
  const profile = preset.profile || state?.profile || 'web'
  const defHome = state?.dshHome || ''
  return list.find((proc) => {
    if (!proc) return false
    if ((proc.backend || 'local') !== backend) return false
    if (proc.profile !== profile) return false
    if (backend === 'local') {
      return samePathLoose(proc.home || defHome, preset.dshHome || defHome)
    }
    if (preset.connectionId && proc.connectionId) {
      return proc.connectionId === preset.connectionId
    }
    return true
  }) || null
}

function resolveStartVersion(preset, state) {
  const backend = preset.backend || 'local'
  if (preset.version && preset.version !== 'auto') return preset.version
  if (backend !== 'local') return 'auto'
  const channel = preset.updateChannel || 'official'
  const planInstalled = state?.channelPlans?.[channel]?.installed
  if (Array.isArray(planInstalled) && planInstalled[0]) return planInstalled[0]
  if (Array.isArray(state?.installed) && state.installed[0]) return state.installed[0]
  throw new CliError({
    code: 'OPERATION_FAILED',
    message: `No installed DSH version available to start launch "${preset.name}".`,
    exitCode: EXIT_CODES.OPERATION_FAILED,
    hint: 'Install a DSH version first with `dshx version check` and `dshx version install <version>`.',
    suggestedCommands: ['dshx version check', 'dshx version list'],
  })
}

async function readLaunchLogTail(client, launchId, lines = 40) {
  try {
    const res = await client.rawRequest('GET', '/api/launch-log', { query: { id: launchId } })
    const allLines = String(res?.text || '').split(/\r?\n/)
    return allLines.slice(-lines).join('\n').trim()
  } catch {
    return ''
  }
}

export async function runLaunch(client, sub, args, flags, globalOpts) {
  const action = sub || 'list'

  if (action === 'list') {
    const state = await client.rawRequest('GET', '/api/state')
    const presets = Array.isArray(state?.launchPresets) ? state.launchPresets : []
    return {
      launches: presets.map((preset) => {
        const live = findMatchingInstance(preset, state)
        return {
          id: preset.id,
          name: preset.name,
          backend: preset.backend || 'local',
          version: preset.version || 'auto',
          updateChannel: preset.updateChannel || 'official',
          profile: preset.profile || state?.profile || 'web',
          environment: preset.environment || preset.environmentId || '',
          ...(preset.sourceAppId ? { sourceAppId: preset.sourceAppId } : {}),
          ...(preset.sourceAppVersion ? { sourceAppVersion: preset.sourceAppVersion } : {}),
          dshHome: preset.dshHome || '',
          remoteHome: preset.remoteHome || preset.wslHome || '',
          connectionId: preset.connectionId || '',
          port: preset.port || 0,
          autoLaunch: preset.autoLaunch === true,
          status: live?.status || 'stopped',
          url: live?.url || null,
        }
      }),
    }
  }

  if (action === 'get') {
    const target = requirePositional(args, 0, 'id|name', 'Run `dshx launch list` to list launch presets.')
    const { launch, state } = await resolveLaunch(client, target, { commandPrefix: 'dshx launch get' })
    const live = findMatchingInstance(launch, state)
    return {
      launch,
      live: live || null,
    }
  }

  if (action === 'create') {
    const name = flags.string('name')
    if (!name) throw usageError('`dshx launch create` requires --name <name>.')
    const backend = flags.string('backend', 'local')
    const payload = {
      name,
      version: flags.string('version', 'auto'),
      profile: flags.string('profile', 'web'),
      backend,
    }
    if (flags.has('channel')) payload.updateChannel = flags.string('channel')
    if (flags.has('port')) payload.port = flags.int('port', 0, { min: 0, max: 65535 })
    if (flags.has('auto-launch')) payload.autoLaunch = flags.bool('auto-launch', true)
    if (flags.has('ensure-profile')) payload.ensureProfile = flags.bool('ensure-profile', true)

    const instanceRef = flags.string('instance')
    if (instanceRef) {
      if (backend === 'local') {
        const { instance } = await resolveInstance(client, instanceRef, { scoped: false })
        payload.environment = instance.id
      } else {
        payload.environmentId = instanceRef
      }
    }

    if (backend === 'local') {
      const homeRef = flags.string('home') || globalOpts.home
      if (homeRef) {
        const resolved = await resolveHome(client, homeRef, { allowRaw: true })
        payload.dshHome = resolved.home
      }
      if (flags.has('copy-from-profile')) {
        payload.copyFrom = {
          profile: flags.string('copy-from-profile'),
          home: flags.string('copy-from-home'),
        }
      }
    } else {
      const devRef = flags.string('device') || globalOpts.device
      if (devRef && devRef !== 'local') {
        const dev = await resolveDevice(client, devRef)
        payload.connectionId = dev.id
      }
      if (flags.has('remote-home')) payload.remoteHome = flags.string('remote-home')
      if (flags.has('workdir')) payload.workdir = flags.string('workdir')
      if (flags.has('wsl-distro')) payload.wslDistro = flags.string('wsl-distro')
      if (flags.has('wsl-user')) payload.wslUser = flags.string('wsl-user')
    }

    const saved = await client.rawRequest('POST', '/api/launch-presets', { body: payload })
    const presets = Array.isArray(saved?.launchPresets) ? saved.launchPresets : []
    const created = saved?.entry || presets.find((p) => p.name === name) || presets.at(-1) || null
    return { ok: true, launch: created, count: presets.length }
  }

  if (action === 'update') {
    const target = requirePositional(args, 0, 'id|name')
    const { launch } = await resolveLaunch(client, target, { commandPrefix: 'dshx launch update' })
    const payload = { ...launch }
    if (flags.has('name')) payload.name = flags.string('name')
    if (flags.has('version')) payload.version = flags.string('version')
    if (flags.has('profile')) payload.profile = flags.string('profile')
    if (flags.has('channel')) payload.updateChannel = flags.string('channel')
    if (flags.has('port')) payload.port = flags.int('port', 0, { min: 0, max: 65535 })
    if (flags.has('auto-launch')) payload.autoLaunch = flags.bool('auto-launch')
    if (flags.has('ensure-profile')) payload.ensureProfile = flags.bool('ensure-profile')
    if (flags.has('instance')) {
      const ref = flags.string('instance')
      if (!ref) {
        payload.environment = ''
      } else if ((payload.backend || 'local') === 'local') {
        const { instance } = await resolveInstance(client, ref, { scoped: false })
        payload.environment = instance.id
      } else {
        payload.environmentId = ref
      }
    }
    if (flags.has('home') && (payload.backend || 'local') === 'local') {
      const resolved = await resolveHome(client, flags.string('home'), { allowRaw: true })
      payload.dshHome = resolved.home
    }
    if (flags.has('remote-home') && (payload.backend || 'local') !== 'local') {
      payload.remoteHome = flags.string('remote-home')
    }
    if (flags.has('workdir') && (payload.backend || 'local') !== 'local') {
      payload.workdir = flags.string('workdir')
    }

    const saved = await client.rawRequest('POST', '/api/launch-presets', { body: payload })
    const presets = Array.isArray(saved?.launchPresets) ? saved.launchPresets : []
    const updated = presets.find((p) => p.id === launch.id) || saved?.entry || null
    return { ok: true, launch: updated }
  }

  if (action === 'remove') {
    const target = requirePositional(args, 0, 'id|name')
    const { launch } = await resolveLaunch(client, target, { commandPrefix: 'dshx launch remove' })
    await client.rawRequest('POST', '/api/launch-presets/remove', { body: { id: launch.id } })
    return { ok: true, removed: { id: launch.id, name: launch.name } }
  }

  if (action === 'start') {
    const target = requirePositional(args, 0, 'id|name', 'Run `dshx launch list` to inspect available launches.')
    const { launch, state } = await resolveLaunch(client, target, { commandPrefix: 'dshx launch start' })
    const existing = findMatchingInstance(launch, state)
    if (existing && existing.status === 'running' && existing.url) {
      return {
        id: launch.id,
        name: launch.name,
        alreadyRunning: true,
        status: existing.status,
        url: existing.url,
        version: existing.version,
        profile: existing.profile,
        home: existing.home,
      }
    }

    const version = resolveStartVersion(launch, state)
    const profile = launch.profile || state?.profile || 'web'
    const body = {
      version,
      profile,
      ...(flags.has('port') ? { port: flags.int('port', 0, { min: 0, max: 65535 }) } : {}),
      ...(launch.environmentId ? { environmentId: launch.environmentId } : {}),
    }

    const startTimeout = Math.max(globalOpts.timeoutMs || 15_000, 90_000)
    try {
      const started = await client.rawRequest('POST', '/api/start', {
        body,
        headers: { 'x-dsh-launch-id': launch.id },
        timeoutMs: startTimeout,
      })

      if (started?.cancelled) {
        return {
          id: launch.id,
          name: launch.name,
          cancelled: true,
          status: 'cancelled',
          url: null,
          version,
          profile,
        }
      }

      if (!globalOpts.wait) {
        return {
          id: launch.id,
          name: launch.name,
          status: started?.status || 'starting',
          url: started?.url || null,
          version: started?.version || version,
          profile,
        }
      }

      // 确认最终进入 running 状态（/api/start 通常已经等到 URL 就绪，这里兜底轮询防止瞬态）
      const deadline = Date.now() + Math.max(globalOpts.timeoutMs || 15_000, 5000)
      let latest = started
      while (Date.now() < deadline) {
        const snap = await client.rawRequest('GET', '/api/state')
        const live = findMatchingInstance(launch, snap)
        if (live && live.status === 'running' && live.url) {
          return {
            id: launch.id,
            name: launch.name,
            alreadyRunning: false,
            status: live.status,
            url: live.url,
            version: live.version,
            profile: live.profile,
            home: live.home,
          }
        }
        if (latest?.url && latest?.status === 'running') {
          return {
            id: launch.id,
            name: launch.name,
            alreadyRunning: false,
            status: latest.status,
            url: latest.url,
            version: latest.version || version,
            profile,
            home: latest.home || launch.dshHome || snap?.dshHome || '',
          }
        }
        await new Promise((r) => setTimeout(r, 200))
      }

      return {
        id: launch.id,
        name: launch.name,
        status: latest?.status || 'starting',
        url: latest?.url || null,
        version: latest?.version || version,
        profile,
      }
    } catch (error) {
      const snap = await client.rawRequest('GET', '/api/state').catch(() => null)
      const logTail = await readLaunchLogTail(client, launch.id, 40)
      throw new CliError({
        code: 'LAUNCH_FAILED',
        message: error instanceof Error ? error.message : String(error),
        exitCode: EXIT_CODES.OPERATION_FAILED,
        hint: `Inspect full logs with \`dshx launch log ${launch.id} --tail 100\` or diagnose via \`dshx doctor\`.`,
        suggestedCommands: [
          `dshx launch log ${launch.id} --tail 100`,
          'dshx doctor',
        ],
        details: {
          launchId: launch.id,
          launchName: launch.name,
          failure: snap?.failure || null,
          ...(logTail ? { logTail } : {}),
        },
      })
    }
  }

  if (action === 'stop') {
    const state = await client.rawRequest('GET', '/api/state')
    if (flags.bool('all', false)) {
      const running = (Array.isArray(state?.instances) ? state.instances : [])
        .filter((p) => p && ['running', 'starting', 'stopping'].includes(p.status))
      const stopped = []
      for (const proc of running) {
        await client.rawRequest('POST', '/api/stop', {
          body: { version: proc.version, profile: proc.profile, home: proc.home },
        })
        stopped.push({ version: proc.version, profile: proc.profile, home: proc.home })
      }
      return { ok: true, stopped }
    }

    const target = args[0]
    if (!target) {
      await client.rawRequest('POST', '/api/stop', { body: {} })
      return { ok: true, stoppedPrimary: true }
    }
    const { launch } = await resolveLaunch(client, target, { commandPrefix: 'dshx launch stop' })
    const live = findMatchingInstance(launch, state)
    if (!live || !['running', 'starting', 'stopping'].includes(live.status)) {
      return { ok: true, id: launch.id, name: launch.name, alreadyStopped: true }
    }
    await client.rawRequest('POST', '/api/stop', {
      body: { version: live.version, profile: live.profile, home: live.home },
      headers: { 'x-dsh-launch-id': launch.id },
    })
    return {
      ok: true,
      id: launch.id,
      name: launch.name,
      stopped: { version: live.version, profile: live.profile, home: live.home },
    }
  }

  if (action === 'restart') {
    const target = args[0]
    if (!target) {
      const result = await client.rawRequest('POST', '/api/restart', { body: {} })
      return { ok: true, restarted: result }
    }
    const { launch, state } = await resolveLaunch(client, target, { commandPrefix: 'dshx launch restart' })
    const live = findMatchingInstance(launch, state)
    if (live && ['running', 'starting', 'stopping'].includes(live.status)) {
      await client.rawRequest('POST', '/api/stop', {
        body: { version: live.version, profile: live.profile, home: live.home },
        headers: { 'x-dsh-launch-id': launch.id },
      })
    }
    return await runLaunch(client, 'start', [launch.id], flags, globalOpts)
  }

  if (action === 'log') {
    const target = requirePositional(args, 0, 'id|name')
    const { launch } = await resolveLaunch(client, target, { commandPrefix: 'dshx launch log' })
    if (flags.bool('clear', false)) {
      await client.rawRequest('POST', '/api/launch-log/clear', { body: { id: launch.id } })
      return { ok: true, id: launch.id, name: launch.name, cleared: true }
    }
    const res = await client.rawRequest('GET', '/api/launch-log', { query: { id: launch.id } })
    const lines = String(res?.text || '').split(/\r?\n/)
    const tail = globalOpts.tail || (globalOpts.full ? lines.length : 120)
    const sliced = lines.slice(-tail)
    return {
      id: launch.id,
      name: launch.name,
      at: res?.at || null,
      clipped: Boolean(res?.clipped) || sliced.length < lines.length,
      totalLines: lines.length,
      returnedLines: sliced.length,
      text: sliced.join('\n'),
      runs: Array.isArray(res?.runs) ? res.runs : [],
    }
  }

  throw usageError(`Unknown launch subcommand: "${action}". Expected list|get|create|update|remove|start|stop|restart|log.`)
}
