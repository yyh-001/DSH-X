/**
 * 双键目标解析器：所有操作命令均支持传 ID 或人类/AI 可读名称，
 * 歧义或未命中时返回结构化 candidates + suggestedCommands，绝不盲猜。
 */
import { ambiguousError, notFoundError } from './errors.js'

function norm(value) {
  return String(value ?? '').trim().toLowerCase()
}

export function normPath(value) {
  return String(value ?? '').trim().replace(/[\\/]+$/u, '').toLowerCase()
}

export function samePathLoose(left, right, { allowEmpty = false } = {}) {
  const a = normPath(left)
  if (!allowEmpty && !a) return false
  return a === normPath(right)
}

function pathBaseName(value) {
  const trimmed = String(value ?? '').trim().replace(/[\\/]+$/u, '')
  if (!trimmed) return ''
  const parts = trimmed.split(/[\\/]/u).filter(Boolean)
  return parts[parts.length - 1] || trimmed
}

function isSyntheticRemoteHomeKey(value) {
  return /^(?:wsl|ssh):\/\//iu.test(String(value ?? '').trim())
}

function buildSshHomeKey(connectionId, remoteHome) {
  const id = String(connectionId || '').trim()
  if (!id) return ''
  const home = String(remoteHome || '~/.dsh').trim() || '~/.dsh'
  return `ssh://${id}/${encodeURIComponent(home)}`
}

function buildWslHomeKey(distro, remoteHome) {
  const name = String(distro || '').trim()
  if (!name) return ''
  const home = String(remoteHome || '~/.dsh').trim() || '~/.dsh'
  return `wsl://${encodeURIComponent(name)}/${encodeURIComponent(home)}`
}

/**
 * 从 `/api/state` 快照构建精简数据目录列表（本机默认/已登记/启动项目录 + 远端启动项合成目录），
 * 避免在 `status` 或 `resolveHome` 热路径触发全盘 `/api/sessions` 扫描。
 */
export function buildHomesFromState(state = {}) {
  if (!state || typeof state !== 'object') return []
  const defaultHome = typeof state.dshHome === 'string' ? state.dshHome.trim() : ''
  const registeredLocal = Array.isArray(state.dshHomes) ? state.dshHomes : []
  const namesObj = state.dshHomeNames && typeof state.dshHomeNames === 'object' ? state.dshHomeNames : {}
  const nameEntries = Object.entries(namesObj)
  const presets = Array.isArray(state.launchPresets) ? state.launchPresets : []
  const connections = Array.isArray(state.connections) ? state.connections : []
  const runningProcs = (Array.isArray(state.instances) ? state.instances : [])
    .filter((proc) => proc && ['running', 'starting', 'stopping'].includes(proc.status))

  const localPaths = []
  const addLocal = (dir) => {
    const text = typeof dir === 'string' ? dir.trim() : ''
    if (!text || isSyntheticRemoteHomeKey(text)) return
    if (!localPaths.some((existing) => samePathLoose(existing, text))) {
      localPaths.push(text)
    }
  }

  addLocal(defaultHome)
  for (const dir of registeredLocal) addLocal(dir)
  for (const preset of presets) {
    if (preset && (preset.backend || 'local') === 'local') addLocal(preset.dshHome)
  }
  for (const proc of runningProcs) addLocal(proc.home)

  const localHomes = localPaths.map((home) => {
    const customName = nameEntries.find(([dir]) => samePathLoose(dir, home))?.[1] || ''
    const isDefault = Boolean(defaultHome) && samePathLoose(home, defaultHome)
    const label = String(customName || '').trim() || (isDefault ? '默认目录' : (pathBaseName(home) || home))
    const running = runningProcs.some((proc) => samePathLoose(proc.home, home))
    return {
      home,
      displayPath: home,
      label,
      deviceKind: 'local',
      deviceName: '此电脑',
      isDefault,
      running,
      sessionCount: null,
      activeCount: null,
      archivedCount: null,
    }
  })

  const remoteByKey = new Map()
  const defaultWslDistro = String(state?.wsl?.defaultDistro || '').trim()
  const defaultWslHome = String(state?.wsl?.defaultHome || '~/.dsh').trim() || '~/.dsh'
  for (const preset of presets) {
    if (!preset || (preset.backend !== 'ssh' && preset.backend !== 'wsl')) continue
    const kind = preset.backend
    const conn = preset.connectionId
      ? connections.find((c) => c.id === preset.connectionId) || null
      : (kind === 'wsl' ? connections.find((c) => c.kind === 'wsl' && c.wslDistro === preset.wslDistro) || null : null)
    const distro = kind === 'wsl' ? String(conn?.wslDistro || preset.wslDistro || defaultWslDistro).trim() : ''
    const remoteHome = kind === 'ssh'
      ? (String(preset.remoteHome || '~/.dsh').trim() || '~/.dsh')
      : (String(preset.remoteHome || preset.wslHome || defaultWslHome).trim() || '~/.dsh')
    const key = kind === 'ssh'
      ? buildSshHomeKey(conn?.id || preset.connectionId, remoteHome)
      : buildWslHomeKey(distro, remoteHome)
    if (!key || remoteByKey.has(key)) continue
    const deviceName = String(conn?.name || (kind === 'wsl' ? distro : (preset.connectionId || ''))).trim()
    const suffix = remoteHome.split('/').filter(Boolean).pop() || remoteHome
    const label = remoteHome === '~/.dsh' ? deviceName : `${deviceName} · ${suffix}`
    const running = runningProcs.some((proc) => proc.home === key)
    remoteByKey.set(key, {
      home: key,
      displayPath: remoteHome,
      label,
      deviceKind: kind,
      deviceName,
      connectionId: conn?.id || preset.connectionId || '',
      isDefault: false,
      running,
      sessionCount: null,
      activeCount: null,
      archivedCount: null,
    })
  }

  return [...localHomes, ...remoteByKey.values()]
}

function resolveFromList(items, query, {
  kind,
  idOf,
  nameOf,
  extraKeysOf = () => [],
  candidateOf,
  commandPrefix = '',
  emptyHint = '',
}) {
  const q = norm(query)
  if (!q) {
    throw notFoundError(`Missing ${kind} target.`)
  }

  // 1. 精确 ID 命中
  const exactId = items.filter((item) => norm(idOf(item)) === q)
  if (exactId.length === 1) return exactId[0]

  // 2. 精确名称或辅助键命中
  const exactName = items.filter((item) => norm(nameOf(item)) === q || extraKeysOf(item).some((k) => norm(k) === q))
  if (exactName.length === 1) return exactName[0]
  if (exactName.length > 1) {
    const candidates = exactName.map(candidateOf)
    throw ambiguousError(
      `Multiple ${kind}s match "${query}".`,
      candidates,
      {
        hint: `Pass the exact ${kind} id.`,
        suggestedCommands: commandPrefix ? candidates.map((c) => `${commandPrefix} ${c.id}`) : undefined,
      },
    )
  }

  // 3. 唯一 ID 前缀或名称子串命中
  const partial = items.filter((item) => {
    const id = norm(idOf(item))
    const name = norm(nameOf(item))
    return (id && id.startsWith(q)) || (name && name.includes(q)) || extraKeysOf(item).some((k) => norm(k).includes(q))
  })
  if (partial.length === 1) return partial[0]
  if (partial.length > 1) {
    const candidates = partial.map(candidateOf)
    throw ambiguousError(
      `Multiple ${kind}s partially match "${query}".`,
      candidates,
      {
        hint: `Specify the exact ${kind} id from candidates.`,
        suggestedCommands: commandPrefix ? candidates.map((c) => `${commandPrefix} ${c.id}`) : undefined,
      },
    )
  }

  const allCandidates = items.slice(0, 10).map(candidateOf)
  throw notFoundError(`${kind} not found: "${query}".`, {
    hint: emptyHint || (allCandidates.length ? `Use one of the available ${kind} ids/names.` : `No ${kind}s configured.`),
    candidates: allCandidates.length ? allCandidates : undefined,
  })
}

export async function resolveLaunch(client, target, { commandPrefix = 'dshx launch get' } = {}) {
  const state = await client.rawRequest('GET', '/api/state')
  const presets = Array.isArray(state?.launchPresets) ? state.launchPresets : []
  const matched = resolveFromList(presets, target, {
    kind: 'launch',
    idOf: (item) => item.id,
    nameOf: (item) => item.name,
    candidateOf: (item) => ({
      id: item.id,
      name: item.name,
      backend: item.backend || 'local',
      version: item.version || 'auto',
      profile: item.profile || 'web',
    }),
    commandPrefix,
    emptyHint: 'Run `dshx launch list` to inspect available launch presets.',
  })
  return { launch: matched, state }
}

export async function resolveInstance(client, target, {
  commandPrefix = 'dshx instance get',
  scoped = true,
  includeIcons = false,
} = {}) {
  const options = includeIcons ? {} : { query: { icons: '0' } }
  const payload = scoped
    ? await client.get('/api/environments', options)
    : await client.rawRequest('GET', '/api/environments', options)
  const envs = Array.isArray(payload?.environments) ? payload.environments : []
  const matched = resolveFromList(envs, target, {
    kind: 'instance',
    idOf: (item) => item.id,
    nameOf: (item) => item.name,
    candidateOf: (item) => ({
      id: item.id,
      name: item.name,
      dshVersion: item.dshVersion || 'auto',
    }),
    commandPrefix,
    emptyHint: 'Run `dshx instance list` to inspect available instances.',
  })
  return { instance: matched, payload }
}

export async function resolveDevice(client, target, { commandPrefix = 'dshx remote test' } = {}) {
  if (norm(target) === 'local') {
    return { id: 'local', kind: 'local', name: 'local' }
  }
  const [connPayload, fedPayload] = await Promise.all([
    client.rawRequest('GET', '/api/connections'),
    client.rawRequest('GET', '/api/federation/state').catch(() => null),
  ])
  const connList = Array.isArray(connPayload?.connections) ? connPayload.connections : []
  const fedDevices = Array.isArray(fedPayload?.devices) ? fedPayload.devices : []
  const fedList = fedDevices
    .filter((dev) => dev && typeof dev.id === 'string' && dev.id.trim())
    .map((dev) => ({
      id: dev.id.trim(),
      name: String(dev.name || dev.hostname || dev.id).trim(),
      kind: 'federation',
      hostname: String(dev.hostname || '').trim(),
      online: dev.online === true,
    }))
  const list = [...connList, ...fedList]
  return resolveFromList(list, target, {
    kind: 'device',
    idOf: (item) => item.id,
    nameOf: (item) => item.name,
    extraKeysOf: (item) => [item.wslDistro, item.host, item.sshConfigAlias, item.hostname].filter(Boolean),
    candidateOf: (item) => ({
      id: item.id,
      name: item.name,
      kind: item.kind,
      target: item.kind === 'wsl'
        ? item.wslDistro
        : (item.kind === 'federation'
          ? `${item.hostname || item.id} (${item.online ? 'online' : 'offline'})`
          : `${item.username}@${item.host}:${item.port || 22}`),
    }),
    commandPrefix,
    emptyHint: 'Run `dshx remote list` to see configured WSL/SSH or paired federation devices.',
  })
}

function matchHomeFromList(homes, raw) {
  if (!Array.isArray(homes) || homes.length === 0) return null
  const needle = normPath(raw)
  const rawNorm = norm(raw)

  const exactPath = homes.filter((h) => normPath(h.home) === needle || normPath(h.displayPath) === needle)
  if (exactPath.length === 1) return exactPath[0]
  if (exactPath.length > 1) {
    const exactKey = exactPath.filter((h) => normPath(h.home) === needle)
    if (exactKey.length === 1) return exactKey[0]
    throw ambiguousError(
      `Multiple data homes match "${raw}".`,
      exactPath.map((h) => ({ home: h.home, label: h.label, device: h.deviceName || h.deviceKind || 'local' })),
      { hint: 'Pass the full home path or synthetic key (wsl://... or ssh://...).' },
    )
  }

  const exactLabel = homes.filter((h) => norm(h.label) === rawNorm)
  if (exactLabel.length === 1) return exactLabel[0]
  if (exactLabel.length > 1) {
    throw ambiguousError(
      `Multiple data homes match "${raw}".`,
      exactLabel.map((h) => ({ home: h.home, label: h.label, device: h.deviceName || h.deviceKind || 'local' })),
      { hint: 'Pass the full home path or synthetic key (wsl://... or ssh://...).' },
    )
  }

  const partial = homes.filter((h) => norm(h.label).includes(rawNorm) || normPath(h.home).includes(needle))
  if (partial.length === 1) return partial[0]
  if (partial.length > 1) {
    throw ambiguousError(
      `Multiple data homes partially match "${raw}".`,
      partial.map((h) => ({ home: h.home, label: h.label, device: h.deviceName || h.deviceKind || 'local' })),
      { hint: 'Pass the full home path or synthetic key.' },
    )
  }

  return null
}

export async function resolveHome(client, target, { allowRaw = false } = {}) {
  const raw = String(target || '').trim()
  if (!raw) throw notFoundError('Missing data home target.')

  // 优先从轻量 /api/state 命中本机与启动项目录，仅在未命中时回退全盘 /api/sessions 扫描
  const state = await client.rawRequest('GET', '/api/state').catch(() => null)
  const stateHomes = buildHomesFromState(state)
  const fromState = matchHomeFromList(stateHomes, raw)
  if (fromState) return fromState

  const data = await client.rawRequest('GET', '/api/sessions').catch(() => null)
  const sessionHomes = Array.isArray(data?.homes) ? data.homes : []
  const fromSessions = matchHomeFromList(sessionHomes, raw)
  if (fromSessions) return fromSessions

  if (allowRaw) {
    return { home: raw, label: raw, raw: true }
  }
  const candidatesSource = sessionHomes.length ? sessionHomes : stateHomes
  throw notFoundError(`Data home not found: "${raw}".`, {
    hint: 'Run `dshx data homes` to list registered data directories.',
    candidates: candidatesSource.slice(0, 10).map((h) => ({ home: h.home, label: h.label, device: h.deviceName || 'local' })),
  })
}

/** 根据全局 --device / --launch / --home 标志按命令组能力解析并挂载 HTTP 作用域请求头。 */
export async function applyGlobalScope(client, globalOpts, {
  scopeDevice = true,
  scopeLaunch = true,
  scopeHome = true,
} = {}) {
  const headers = {}
  let deviceLabel = 'local'

  if (scopeDevice && globalOpts.device && norm(globalOpts.device) !== 'local') {
    const dev = await resolveDevice(client, globalOpts.device)
    headers['x-dsh-connection'] = dev.id
    deviceLabel = dev.name ? `${dev.name} (${dev.id})` : dev.id
  }

  if (scopeLaunch && globalOpts.launch) {
    const { launch } = await resolveLaunch(client, globalOpts.launch)
    headers['x-dsh-launch-id'] = launch.id
  }

  if (scopeHome && globalOpts.home) {
    const resolved = await resolveHome(client, globalOpts.home, { allowRaw: true })
    headers['x-dsh-home'] = encodeURIComponent(resolved.home)
  }

  client.setScopeHeaders(headers, deviceLabel)
  return { headers, deviceLabel }
}
