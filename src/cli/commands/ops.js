/**
 * `dshx` 运维与兜底命令组：doctor、repair、backup、logs、settings、api。
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { APP_DIR } from '../../filemanager.js'
import { requirePositional } from '../args.js'
import { usageError } from '../errors.js'

function readLocalLogText() {
  const parts = []
  for (const name of ['manager.log.1', 'manager.log']) {
    const file = join(APP_DIR, name)
    if (existsSync(file)) {
      try { parts.push(readFileSync(file, 'utf8')) } catch { /* ignore */ }
    }
  }
  return parts.join('\n')
}

function coerceSettingValue(raw) {
  const text = String(raw)
  if (text === 'true') return true
  if (text === 'false') return false
  if (text === 'null') return null
  if (/^-?\d+(?:\.\d+)?$/.test(text)) return Number(text)
  if ((text.startsWith('{') && text.endsWith('}')) || (text.startsWith('[') && text.endsWith(']'))) {
    try { return JSON.parse(text) } catch { /* fall through as string */ }
  }
  return text
}

/** `dshx doctor`：联机/离线综合健康诊断。 */
export async function runDoctor(client, _args, flags, globalOpts) {
  const checks = []
  const addCheck = (id, status, title, detail = '', hint = '') => {
    checks.push({ id, status, title, ...(detail ? { detail } : {}), ...(hint ? { hint } : {}) })
  }

  const nodeVer = process.versions.node
  const [major, minor] = nodeVer.split('.').map(Number)
  addCheck(
    'node-version',
    major > 22 || (major === 22 && minor >= 18) ? 'ok' : 'warn',
    `Node ${nodeVer}`,
    '',
    major < 22 || (major === 22 && minor < 18) ? 'DSH-X requires Node >= 22.18.0.' : '',
  )

  const settingsFile = join(APP_DIR, 'settings.json')
  let settingsOk = false
  try {
    if (existsSync(settingsFile)) JSON.parse(readFileSync(settingsFile, 'utf8'))
    settingsOk = true
    addCheck('settings-json', 'ok', existsSync(settingsFile) ? 'settings.json readable' : 'settings.json not created yet (using defaults)', settingsFile)
  } catch (error) {
    addCheck('settings-json', 'fail', 'settings.json is invalid JSON', error instanceof Error ? error.message : String(error))
  }

  const { resolveDataDir } = await import('../../settings.js')
  const dataDir = resolveDataDir()
  const shimDir = join(dataDir, '.bin')
  const hasDshxShim = existsSync(join(shimDir, process.platform === 'win32' ? 'dshx.cmd' : 'dshx'))
  addCheck(
    'dshx-shim',
    hasDshxShim ? 'ok' : 'info',
    hasDshxShim ? 'dshx CLI shim present in data .bin' : 'dshx CLI shim not yet generated in data .bin',
    shimDir,
    hasDshxShim ? '' : 'Start DSH-X manager once (`dshx daemon start`) to generate .bin shims.',
  )

  if (!client || globalOpts.offline) {
    const [{ discoverManager, resolveConfiguredPort }, { readManagerSession }] = await Promise.all([
      import('../client.js'),
      import('../../manager-auth.js'),
    ])
    const found = await discoverManager(globalOpts)
    const session = readManagerSession(APP_DIR)
    addCheck(
      'daemon',
      found ? 'ok' : 'warn',
      found ? `Manager reachable at ${found.baseUrl}` : `Manager offline (configured port ${globalOpts.port || resolveConfiguredPort()})`,
      found ? `v${found.version}` : (session ? `stale session port ${session.port}` : ''),
      found ? '' : 'Run `dshx daemon start` to launch headlessly.',
    )
    const verdict = checks.some((c) => c.status === 'fail') ? 'fail' : checks.some((c) => c.status === 'warn') ? 'warn' : 'ok'
    return {
      mode: 'offline',
      verdict,
      appDir: APP_DIR,
      dataDir,
      settingsOk,
      checks,
    }
  }

  const [stateRes, settingsRes] = await Promise.allSettled([
    client.rawRequest('GET', '/api/state'),
    client.rawRequest('GET', '/api/settings'),
  ])
  const state = stateRes.status === 'fulfilled' ? stateRes.value : null
  const settings = settingsRes.status === 'fulfilled' ? settingsRes.value : null

  addCheck('daemon', 'ok', `Manager online at ${client.baseUrl}`, `v${client.version}`)

  if (state) {
    const installedCount = Array.isArray(state.installed) ? state.installed.length : 0
    addCheck(
      'versions',
      installedCount > 0 ? 'ok' : 'warn',
      `${installedCount} DSH version(s) installed`,
      installedCount ? state.installed.join(', ') : '',
      installedCount ? '' : 'Run `dshx version check` and `dshx version install <version>`.',
    )
    if (state.failure) {
      addCheck('last-failure', 'fail', 'Recent launch failure recorded', state.failure.message || '', 'Run `dshx repair preview` or inspect `dshx logs`.')
    }
    if (state.recovery?.hasBackup) {
      addCheck('safe-recovery', 'warn', 'Profile is currently in safe-boot recovery mode', state.recovery.backup || '')
    }
    if (Array.isArray(state.health?.failed) && state.health.failed.length) {
      addCheck('page-health', 'warn', `${state.health.failed.length} failed web health check(s)`, state.health.failed.map((f) => f.url || f.message).join(', '))
    }
    if (state.autoFix && Array.isArray(state.autoFix.disabled) && state.autoFix.disabled.length) {
      addCheck('auto-fix', 'warn', `Auto-disabled ${state.autoFix.disabled.length} broken plugin(s)`, state.autoFix.disabled.join(', '))
    }
  }

  let network = null
  if (flags.bool('net', false)) {
    try {
      network = await client.rawRequest('POST', '/api/proxy/test', { body: {}, timeoutMs: 30_000 })
      addCheck('network', network?.ok === false ? 'warn' : 'ok', 'Network/proxy probe completed')
    } catch (error) {
      addCheck('network', 'warn', 'Network/proxy probe failed', error instanceof Error ? error.message : String(error))
    }
  }

  const verdict = checks.some((c) => c.status === 'fail') ? 'fail' : checks.some((c) => c.status === 'warn') ? 'warn' : 'ok'
  return {
    mode: 'online',
    verdict,
    appDir: APP_DIR,
    dataDir: state?.dataDir || dataDir,
    dshHome: state?.dshHome || '',
    profile: state?.profile || 'web',
    checks,
    failure: state?.failure || null,
    diagnosticRepairs: Array.isArray(state?.diagnosticRepairs) ? state.diagnosticRepairs : [],
    ...(network ? { network } : {}),
    ...(globalOpts.full && settings ? { settings } : {}),
  }
}

/** `dshx repair <preview|execute|rollback>`：结构化诊断修复。 */
export async function runRepair(client, sub, _args, flags) {
  const action = sub || 'preview'
  if (action === 'preview') {
    let binding = flags.json('binding', null)
    if (!binding) {
      const state = await client.rawRequest('GET', '/api/state')
      binding = state?.failure?.binding || state?.failure?.diagnosis?.binding || null
      if (!binding) {
        return { ok: true, available: false, message: 'No active failure binding to preview repair for.' }
      }
    }
    return await client.rawRequest('POST', '/api/diagnosis/repair/preview', { body: { binding } })
  }
  if (action === 'execute') {
    const id = flags.string('id')
    const actionId = flags.string('action')
    if (!id || !actionId) throw usageError('`dshx repair execute` requires --id <repairId> and --action <actionId>.')
    return await client.rawRequest('POST', '/api/diagnosis/repair/execute', { body: { id, actionId } })
  }
  if (action === 'rollback') {
    const id = flags.string('id')
    if (!id) throw usageError('`dshx repair rollback` requires --id <repairId>.')
    return await client.rawRequest('POST', '/api/diagnosis/repair/rollback', { body: { id } })
  }
  throw usageError(`Unknown repair subcommand: "${action}". Expected preview|execute|rollback.`)
}

/** `dshx backup <list|snapshot|restore|delete>`：配置快照与一键回滚。 */
export async function runBackup(client, sub, args, flags) {
  const action = sub || 'list'
  let profile = flags.string('profile')
  if (!profile) {
    const state = await client.get('/api/state').catch(() => null)
    profile = state?.profile || 'web'
  }

  if (action === 'list') {
    return await client.get('/api/profile-backups', { query: { profile } })
  }
  if (action === 'snapshot') {
    return await client.post('/api/profile-backups/snapshot', {
      profile,
      force: flags.bool('force', false),
    })
  }
  if (action === 'restore') {
    const id = requirePositional(args, 0, 'backupId')
    return await client.post('/api/profile-backups/restore', { profile, id }, { timeoutMs: 5 * 60 * 1000 })
  }
  if (action === 'delete') {
    const id = requirePositional(args, 0, 'backupId')
    return await client.post('/api/profile-backups/delete', { profile, id })
  }
  throw usageError(`Unknown backup subcommand: "${action}". Expected list|snapshot|restore|delete.`)
}

/** `dshx logs`：导出并过滤脱敏日志。 */
export async function runLogs(client, _args, flags, globalOpts) {
  let raw = ''
  let source = 'api'
  if (!client || globalOpts.offline) {
    raw = readLocalLogText()
    source = 'local-file'
  } else {
    raw = await client.rawRequest('GET', '/api/logs/export', { rawText: true })
  }
  let lines = String(raw || '').split(/\r?\n/).filter((line, idx, arr) => idx < arr.length - 1 || line !== '')
  const totalLines = lines.length
  const search = flags.string('search').toLowerCase()
  if (search) {
    lines = lines.filter((line) => line.toLowerCase().includes(search))
  }
  const tail = globalOpts.tail || (globalOpts.full ? lines.length : 100)
  const sliced = lines.slice(-tail)
  return {
    source,
    totalLines,
    matchedLines: lines.length,
    returnedLines: sliced.length,
    truncated: sliced.length < lines.length,
    lines: sliced,
  }
}

/** `dshx settings <get|set>`：读取或修改管理器设置。 */
export async function runSettings(client, sub, args, flags) {
  const action = sub || 'get'
  if (action === 'get') {
    const all = await client.rawRequest('GET', '/api/settings')
    const key = args[0]
    if (key) {
      return { key, value: Object.hasOwn(all, key) ? all[key] : undefined, exists: Object.hasOwn(all, key) }
    }
    return all
  }
  if (action === 'set') {
    const jsonPatch = flags.json('json', null)
    let patch
    if (jsonPatch && typeof jsonPatch === 'object' && !Array.isArray(jsonPatch)) {
      patch = jsonPatch
    } else {
      const key = requirePositional(args, 0, 'key', 'Pass <key> <value> or --json \'{"key": value}\'.')
      const rawValue = requirePositional(args, 1, 'value')
      patch = { [key]: coerceSettingValue(rawValue) }
    }
    const updated = await client.rawRequest('POST', '/api/settings', { body: patch })
    return {
      ok: true,
      appliedKeys: Object.keys(patch),
      settings: updated,
    }
  }
  throw usageError(`Unknown settings subcommand: "${action}". Expected get|set.`)
}

/** `dshx api <METHOD> <path> [--body '<json>'] [--query 'k=v']`：全控制面逃生舱。 */
export async function runApi(client, args, flags) {
  const method = requirePositional(args, 0, 'METHOD', 'Example: dshx api GET /api/state').toUpperCase()
  if (!['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'HEAD'].includes(method)) {
    throw usageError(`Unsupported HTTP method: "${method}".`)
  }
  const path = requirePositional(args, 1, 'path', 'Example: dshx api GET /api/state')
  if (!path.startsWith('/api/')) {
    throw usageError(`API path must start with "/api/", got "${path}".`)
  }
  const body = flags.has('body') ? flags.json('body') : undefined
  const query = flags.kvRecord('query')
  const response = await client.request(method, path, {
    ...(body !== undefined ? { body } : {}),
    ...(query ? { query } : {}),
  })
  return {
    method,
    path,
    response,
  }
}

export async function offlineSettingsSummary() {
  const { loadSettingsSync } = await import('../../settings.js')
  return loadSettingsSync()
}
