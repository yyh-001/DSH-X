/**
 * 双键目标解析器：所有操作命令均支持传 ID 或人类/AI 可读名称，
 * 歧义或未命中时返回结构化 candidates + suggestedCommands，绝不盲猜。
 */
import { ambiguousError, notFoundError } from './errors.js'

function norm(value) {
  return String(value ?? '').trim().toLowerCase()
}

function normPath(value) {
  return String(value ?? '').trim().replace(/[\\/]+$/u, '').toLowerCase()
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

export async function resolveInstance(client, target, { commandPrefix = 'dshx instance get', scoped = true } = {}) {
  const payload = scoped
    ? await client.get('/api/environments')
    : await client.rawRequest('GET', '/api/environments')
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
  const payload = await client.rawRequest('GET', '/api/connections')
  const list = Array.isArray(payload?.connections) ? payload.connections : []
  return resolveFromList(list, target, {
    kind: 'device',
    idOf: (item) => item.id,
    nameOf: (item) => item.name,
    extraKeysOf: (item) => [item.wslDistro, item.host, item.sshConfigAlias].filter(Boolean),
    candidateOf: (item) => ({
      id: item.id,
      name: item.name,
      kind: item.kind,
      target: item.kind === 'wsl' ? item.wslDistro : `${item.username}@${item.host}:${item.port || 22}`,
    }),
    commandPrefix,
    emptyHint: 'Run `dshx remote list` to see configured WSL/SSH devices.',
  })
}

export async function resolveHome(client, target, { allowRaw = false } = {}) {
  const raw = String(target || '').trim()
  if (!raw) throw notFoundError('Missing data home target.')
  const data = await client.rawRequest('GET', '/api/sessions').catch(() => null)
  const homes = Array.isArray(data?.homes) ? data.homes : []
  const needle = normPath(raw)

  const exactPath = homes.filter((h) => normPath(h.home) === needle || normPath(h.displayPath) === needle)
  if (exactPath.length === 1) return exactPath[0]

  const exactLabel = homes.filter((h) => norm(h.label) === norm(raw))
  if (exactLabel.length === 1) return exactLabel[0]
  if (exactLabel.length > 1) {
    throw ambiguousError(
      `Multiple data homes match "${raw}".`,
      exactLabel.map((h) => ({ home: h.home, label: h.label, device: h.deviceName || h.deviceKind || 'local' })),
      { hint: 'Pass the full home path or synthetic key (wsl://... or ssh://...).' },
    )
  }

  const partial = homes.filter((h) => norm(h.label).includes(norm(raw)) || normPath(h.home).includes(needle))
  if (partial.length === 1) return partial[0]
  if (partial.length > 1) {
    throw ambiguousError(
      `Multiple data homes partially match "${raw}".`,
      partial.map((h) => ({ home: h.home, label: h.label, device: h.deviceName || h.deviceKind || 'local' })),
      { hint: 'Pass the full home path or synthetic key.' },
    )
  }

  if (allowRaw) {
    return { home: raw, label: raw, raw: true }
  }
  throw notFoundError(`Data home not found: "${raw}".`, {
    hint: 'Run `dshx data homes` to list registered data directories.',
    candidates: homes.slice(0, 10).map((h) => ({ home: h.home, label: h.label, device: h.deviceName || 'local' })),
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
