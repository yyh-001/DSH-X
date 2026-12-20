/**
 * `dshx status`（单次调用总览整个拓扑）与 `dshx daemon`（无头守护进程生命周期）。
 */
import { APP_DIR } from '../../filemanager.js'
import { readManagerSession } from '../../manager-auth.js'
import { createClient, discoverManager, resolveConfiguredPort, startManagerHeadless } from '../client.js'
import { usageError } from '../errors.js'
import { buildHomesFromState } from '../resolvers.js'

function samePathLoose(left, right) {
  return String(left || '').trim().replace(/[\\/]+$/u, '').toLowerCase()
    === String(right || '').trim().replace(/[\\/]+$/u, '').toLowerCase()
}

function matchRunningProc(preset, state) {
  const procs = Array.isArray(state?.instances) ? state.instances : []
  const backend = preset.backend || 'local'
  const profile = preset.profile || state?.profile || 'web'
  const defaultHome = state?.dshHome || ''
  return procs.find((proc) => {
    if (!proc || !['running', 'starting'].includes(proc.status)) return false
    if ((proc.backend || 'local') !== backend) return false
    if (proc.profile !== profile) return false
    if (backend === 'local') {
      return samePathLoose(proc.home || defaultHome, preset.dshHome || defaultHome)
    }
    if (preset.connectionId && proc.connectionId) {
      return proc.connectionId === preset.connectionId
    }
    return true
  }) || null
}

/** `dshx status`：单次调用返回 DSH-X 完整精简拓扑快照。 */
export async function runStatus(client, globalOpts = {}) {
  const full = Boolean(globalOpts?.full)
  const requests = [
    client.rawRequest('GET', '/api/state'),
    client.get('/api/environments', { query: full ? {} : { icons: '0' } }),
    client.rawRequest('GET', '/api/remote/overview?probe=0'),
    client.rawRequest('GET', '/api/remote-access/status'),
  ]
  if (full) {
    requests.push(client.rawRequest('GET', '/api/sessions'))
  }
  const [stateRes, envRes, remoteRes, mobileRes, sessionsRes] = await Promise.allSettled(requests)

  const state = stateRes.status === 'fulfilled' ? stateRes.value : {}
  const envs = envRes.status === 'fulfilled' ? envRes.value : {}
  const remote = remoteRes.status === 'fulfilled' ? remoteRes.value : {}
  const mobile = mobileRes.status === 'fulfilled' ? mobileRes.value : {}
  const sessions = sessionsRes?.status === 'fulfilled' ? sessionsRes.value : null

  const presets = Array.isArray(state?.launchPresets) ? state.launchPresets : []
  const runningProcs = (Array.isArray(state?.instances) ? state.instances : [])
    .filter((item) => item && ['running', 'starting', 'stopping'].includes(item.status))

  const compactLaunches = presets.map((preset) => {
    const live = matchRunningProc(preset, state)
    return {
      id: preset.id,
      name: preset.name,
      backend: preset.backend || 'local',
      version: preset.version || 'auto',
      profile: preset.profile || state?.profile || 'web',
      environment: preset.environment || preset.environmentId || '',
      ...(preset.sourceAppId ? { sourceAppId: preset.sourceAppId } : {}),
      ...(preset.sourceAppVersion ? { sourceAppVersion: preset.sourceAppVersion } : {}),
      home: preset.dshHome || preset.remoteHome || preset.wslHome || state?.dshHome || '',
      connectionId: preset.connectionId || '',
      port: preset.port || 0,
      autoLaunch: preset.autoLaunch === true,
      status: live ? live.status : 'stopped',
      url: live?.url || null,
    }
  })

  const compactInstances = (Array.isArray(envs?.environments) ? envs.environments : []).map((env) => ({
    id: env.id,
    name: env.name,
    dshVersion: env.dshVersion || 'auto',
    updateChannel: env.updateChannel || 'official',
    pluginCount: Array.isArray(env.plugins) ? env.plugins.filter((p) => !p.official).length : (env.pluginCount ?? 0),
    following: Boolean(env.following),
  }))

  const compactDevices = [
    {
      id: 'local',
      name: 'local',
      kind: 'local',
      status: 'online',
      runningInstances: runningProcs.filter((p) => (p.backend || 'local') === 'local').length,
    },
    ...(Array.isArray(remote?.connections) ? remote.connections : []).map((conn) => ({
      id: conn.id,
      name: conn.name,
      kind: conn.kind,
      target: conn.target,
      status: conn.status,
      runningCore: Boolean(conn.runningCore),
      runningInstances: conn.runningInstances || 0,
      lastError: conn.lastError || '',
    })),
  ]

  const homeEntries = full && Array.isArray(sessions?.homes)
    ? sessions.homes
    : buildHomesFromState(state)

  const compactHomes = homeEntries.map((h) => ({
    home: h.home,
    label: h.label,
    deviceKind: h.deviceKind || h.source || 'local',
    isDefault: Boolean(h.isDefault),
    running: Boolean(h.running),
    sessionCount: h.sessionCount ?? null,
    activeCount: h.activeCount ?? null,
    archivedCount: h.archivedCount ?? null,
  }))

  const payload = {
    daemon: {
      url: client.baseUrl,
      port: client.port,
      version: client.version,
      dataDir: state?.dataDir || '',
      dshHome: state?.dshHome || '',
      profile: state?.profile || 'web',
      installing: Boolean(state?.installing),
      syncRunning: Boolean(state?.syncRunning),
      autoStarted: client.autoStarted,
    },
    versions: {
      installed: Array.isArray(state?.installed) ? state.installed : [],
      channelPlans: state?.channelPlans || {},
    },
    devices: compactDevices,
    instances: compactInstances,
    homes: compactHomes,
    launches: compactLaunches,
    running: runningProcs.map((proc) => ({
      key: proc.key || `${proc.version}@${proc.profile}`,
      version: proc.version,
      profile: proc.profile,
      home: proc.home,
      backend: proc.backend || 'local',
      connectionId: proc.connectionId || '',
      status: proc.status,
      url: proc.url || null,
    })),
    mobile: {
      enabled: Boolean(mobile?.config?.enabled),
      gatewayRunning: Boolean(mobile?.gateway?.running),
      gatewayPort: mobile?.gateway?.port || 0,
      tunnelState: mobile?.tunnel?.state || 'stopped',
      tunnelUrl: mobile?.tunnel?.publicUrl || '',
      pairedDevices: Array.isArray(mobile?.devices) ? mobile.devices.length : (mobile?.deviceCount ?? 0),
    },
    alerts: {
      failure: state?.failure || null,
      recovery: state?.recovery?.hasBackup ? state.recovery : null,
      autoFix: state?.autoFix || null,
      healthFailed: Array.isArray(state?.health?.failed) && state.health.failed.length ? state.health.failed : [],
    },
  }

  if (full) {
    payload.raw = { state, environments: envs, remoteOverview: remote, mobile, ...(sessions ? { sessions } : {}) }
  }
  return payload
}

/** `dshx daemon <status|start|stop|wake>`：无头守护进程控制。 */
export async function runDaemon(sub, _args, _flags, globalOpts) {
  const action = sub || 'status'
  if (action === 'status') {
    const found = await discoverManager(globalOpts)
    const session = readManagerSession(APP_DIR)
    return {
      running: Boolean(found),
      url: found?.baseUrl || null,
      port: found?.port || null,
      version: found?.version || null,
      configuredPort: globalOpts.port || resolveConfiguredPort(),
      appDir: APP_DIR,
      hasSessionFile: Boolean(session),
      hasToken: Boolean(found?.token || session?.token),
    }
  }

  if (action === 'start') {
    const existing = await discoverManager(globalOpts)
    if (existing) {
      return {
        started: false,
        alreadyRunning: true,
        url: existing.baseUrl,
        port: existing.port,
        version: existing.version,
      }
    }
    const started = await startManagerHeadless(globalOpts)
    return {
      started: true,
      alreadyRunning: false,
      url: started.baseUrl,
      port: started.port,
      version: started.version,
      pid: started.pid,
    }
  }

  if (action === 'stop') {
    const existing = await discoverManager(globalOpts)
    if (!existing) {
      return { stopped: false, alreadyStopped: true }
    }
    const client = await createClient(globalOpts, { autoStart: false })
    await client.rawRequest('POST', '/api/quit', { body: {}, timeoutMs: 5000 }).catch(() => {})
    const deadline = Date.now() + Math.min(globalOpts.timeoutMs || 8000, 8000)
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 120))
      const stillUp = await discoverManager({ ...globalOpts, port: existing.port })
      if (!stillUp) {
        return { stopped: true, alreadyStopped: false, port: existing.port }
      }
    }
    return { stopped: false, timedOut: true, port: existing.port }
  }

  if (action === 'wake') {
    const client = await createClient(globalOpts, { autoStart: true })
    const res = await client.rawRequest('POST', '/api/wake', { body: {} })
    return { ok: true, woken: Boolean(res?.ok ?? true), url: client.baseUrl }
  }

  throw usageError(`Unknown daemon subcommand: "${action}". Expected status|start|stop|wake.`)
}
