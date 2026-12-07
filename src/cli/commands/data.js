/**
 * `dshx data`：DSH_HOME 数据目录、存储分析、会话查询、离线归档/置顶/删除与工作区管理。
 */
import { requirePositional } from '../args.js'
import { ambiguousError, notFoundError, usageError } from '../errors.js'
import { resolveDevice, resolveHome } from '../resolvers.js'

function isRemoteHomeKey(value) {
  return /^(?:wsl|ssh):\/\//i.test(String(value || ''))
}

async function resolveSessionItems(client, sessionIds, explicitHome) {
  if (!sessionIds.length) throw usageError('Provide at least one <sessionId>.')
  if (explicitHome) {
    const homeEntry = await resolveHome(client, explicitHome, { allowRaw: true })
    if (isRemoteHomeKey(homeEntry.home)) {
      const rem = await client.rawRequest('GET', '/api/sessions/remote', { query: { home: homeEntry.home } })
      const byId = new Map((rem?.sessions || []).map((s) => [s.sessionId, s]))
      return sessionIds.map((sessionId) => {
        const match = byId.get(sessionId)
        return {
          home: homeEntry.home,
          sessionId,
          ...(match?.remoteRawHome ? { remoteRawHome: match.remoteRawHome } : {}),
        }
      })
    }
    return sessionIds.map((sessionId) => ({ home: homeEntry.home, sessionId }))
  }

  // 未传 --home 时自动在所有本机目录中定位会话，避免 AI 反复拼写长路径
  const index = await client.rawRequest('GET', '/api/sessions')
  const all = Array.isArray(index?.sessions) ? index.sessions : []
  const items = []
  for (const sid of sessionIds) {
    const matches = all.filter((s) => s.sessionId === sid)
    if (matches.length === 1) {
      items.push({ home: matches[0].home, sessionId: sid })
    } else if (matches.length > 1) {
      throw ambiguousError(
        `Session "${sid}" exists in multiple data homes.`,
        matches.map((m) => ({ sessionId: m.sessionId, home: m.home, homeLabel: m.homeLabel || '' })),
        { hint: 'Pass --home <path|name> to disambiguate.' },
      )
    } else {
      throw notFoundError(`Session not found: "${sid}".`, {
        hint: 'Run `dshx data sessions` or specify --home <remoteKey> if the session is on WSL/SSH.',
      })
    }
  }
  return items
}

export async function runData(client, sub, args, flags, globalOpts) {
  const action = sub || 'homes'

  if (action === 'homes') {
    const data = await client.rawRequest('GET', '/api/sessions')
    const homes = Array.isArray(data?.homes) ? data.homes : []
    return {
      homes: homes.map((h) => ({
        home: h.home,
        displayPath: h.displayPath || h.home,
        label: h.label,
        deviceKind: h.deviceKind || h.source || 'local',
        deviceName: h.deviceName || 'local',
        connectionId: h.connectionId || '',
        isDefault: Boolean(h.isDefault),
        running: Boolean(h.running),
        sessionCount: h.sessionCount ?? null,
        activeCount: h.activeCount ?? null,
        archivedCount: h.archivedCount ?? null,
        bytes: h.bytes ?? null,
        profiles: h.profiles || [],
        presetCount: h.presetCount ?? (h.presets?.length || 0),
      })),
    }
  }

  if (action === 'home-add') {
    const pathArg = requirePositional(args, 0, 'path')
    const name = flags.string('name')
    const devRef = flags.string('device') || globalOpts.device
    if (devRef && devRef !== 'local') {
      const dev = await resolveDevice(client, devRef)
      return await client.rawRequest('POST', '/api/dsh-homes/add', {
        body: {
          kind: dev.kind,
          connectionId: dev.id,
          remoteHome: pathArg,
          ...(name ? { name } : {}),
        },
      })
    }
    return await client.rawRequest('POST', '/api/dsh-homes/add', {
      body: {
        home: pathArg,
        ...(name ? { name } : {}),
      },
    })
  }

  if (action === 'home-remove') {
    const target = requirePositional(args, 0, 'home|name|key')
    const resolved = await resolveHome(client, target)
    return await client.rawRequest('POST', '/api/dsh-homes/remove', {
      body: { home: resolved.home },
    })
  }

  if (action === 'home-rename') {
    const target = requirePositional(args, 0, 'home|name|key')
    const name = flags.string('name')
    if (!name) throw usageError('`dshx data home-rename` requires --name <newName>.')
    const resolved = await resolveHome(client, target)
    return await client.rawRequest('POST', '/api/dsh-homes/rename', {
      body: { home: resolved.home, name },
    })
  }

  if (action === 'stats') {
    const homeTarget = args[0] || flags.string('home') || globalOpts.home
    let homeKey = ''
    if (homeTarget) {
      homeKey = (await resolveHome(client, homeTarget)).home
    } else {
      const state = await client.rawRequest('GET', '/api/state')
      homeKey = state?.dshHome || ''
    }
    return await client.rawRequest('GET', '/api/sessions/home-stats', { query: { home: homeKey } })
  }

  if (action === 'sessions') {
    const homeTarget = flags.string('home') || globalOpts.home
    let list = []
    let homeMeta = null
    if (homeTarget) {
      const resolved = await resolveHome(client, homeTarget)
      homeMeta = resolved
      if (isRemoteHomeKey(resolved.home)) {
        const rem = await client.rawRequest('GET', '/api/sessions/remote', { query: { home: resolved.home } })
        list = Array.isArray(rem?.sessions) ? rem.sessions : []
      } else {
        const data = await client.rawRequest('GET', '/api/sessions')
        list = (Array.isArray(data?.sessions) ? data.sessions : [])
          .filter((s) => String(s.home || '').toLowerCase() === String(resolved.home || '').toLowerCase())
      }
    } else {
      const data = await client.rawRequest('GET', '/api/sessions')
      list = Array.isArray(data?.sessions) ? data.sessions : []
    }

    if (flags.bool('archived', false)) list = list.filter((s) => s.archived === true)
    if (flags.bool('active', false)) list = list.filter((s) => !s.archived && !s.isSubagent)
    if (flags.bool('blank', false)) list = list.filter((s) => s.blank === true)
    if (flags.bool('orphan', false)) list = list.filter((s) => s.orphan === true)
    const search = flags.string('search').toLowerCase()
    if (search) {
      list = list.filter((s) =>
        String(s.sessionId || '').toLowerCase().includes(search)
        || String(s.title || '').toLowerCase().includes(search)
        || String(s.workspacePath || '').toLowerCase().includes(search),
      )
    }

    const total = list.length
    const limit = globalOpts.limit || (globalOpts.full ? total : 50)
    const sliced = list.slice(0, limit)
    return {
      ...(homeMeta ? { home: homeMeta.home, homeLabel: homeMeta.label } : {}),
      total,
      returned: sliced.length,
      truncated: sliced.length < total,
      sessions: sliced.map((s) => globalOpts.full ? s : {
        sessionId: s.sessionId,
        home: s.home,
        homeLabel: s.homeLabel || '',
        title: s.title || '',
        workspacePath: s.workspacePath || '',
        archived: Boolean(s.archived),
        pinned: Boolean(s.pinned),
        blank: Boolean(s.blank),
        orphan: Boolean(s.orphan),
        isSubagent: Boolean(s.isSubagent),
        bytes: s.bytes ?? 0,
        updatedAt: s.updatedAt || s.mtimeMs || null,
      }),
    }
  }

  if (['archive', 'unarchive', 'pin', 'unpin'].includes(action)) {
    const items = await resolveSessionItems(client, args, flags.string('home') || globalOpts.home)
    return await client.rawRequest('POST', '/api/sessions/state', {
      body: { action, items },
    })
  }

  if (action === 'delete-preview' || action === 'delete') {
    const items = await resolveSessionItems(client, args, flags.string('home') || globalOpts.home)
    const endpoint = action === 'delete-preview' ? '/api/sessions/delete-preview' : '/api/sessions/delete'
    return await client.rawRequest('POST', endpoint, {
      body: {
        items,
        includeChildren: flags.bool('include-children', false),
        requireArchived: flags.bool('require-archived', false),
      },
    })
  }

  if (action === 'workspaces') {
    const homeTarget = flags.string('home') || globalOpts.home
    if (homeTarget) {
      const resolved = await resolveHome(client, homeTarget)
      if (isRemoteHomeKey(resolved.home)) {
        const rem = await client.rawRequest('GET', '/api/sessions/remote', { query: { home: resolved.home } })
        return { home: resolved.home, workspaces: Array.isArray(rem?.workspaces) ? rem.workspaces : [] }
      }
      const data = await client.rawRequest('GET', '/api/sessions')
      const workspaces = (Array.isArray(data?.workspaces) ? data.workspaces : [])
        .filter((w) => String(w.home || '').toLowerCase() === String(resolved.home || '').toLowerCase())
      return { home: resolved.home, workspaces }
    }
    const data = await client.rawRequest('GET', '/api/sessions')
    return { workspaces: Array.isArray(data?.workspaces) ? data.workspaces : [] }
  }

  if (action === 'workspace-remove') {
    const workspaceId = requirePositional(args, 0, 'workspaceId')
    const homeTarget = flags.string('home') || globalOpts.home
    let home = ''
    let remoteRawHome = ''
    if (homeTarget) {
      home = (await resolveHome(client, homeTarget)).home
      if (isRemoteHomeKey(home)) {
        const rem = await client.rawRequest('GET', '/api/sessions/remote', { query: { home } })
        const matched = (rem?.workspaces || []).find((w) => w.workspaceId === workspaceId || w.id === workspaceId)
        remoteRawHome = matched?.remoteRawHome || ''
      }
    } else {
      const data = await client.rawRequest('GET', '/api/sessions')
      const matches = (Array.isArray(data?.workspaces) ? data.workspaces : [])
        .filter((w) => w.workspaceId === workspaceId || w.id === workspaceId)
      if (matches.length === 1) home = matches[0].home
      else if (matches.length > 1) {
        throw ambiguousError(
          `Workspace "${workspaceId}" exists in multiple data homes.`,
          matches.map((m) => ({ workspaceId: m.workspaceId || m.id, home: m.home, path: m.path || '' })),
          { hint: 'Pass --home <path|name>.' },
        )
      } else {
        throw notFoundError(`Workspace not found: "${workspaceId}".`)
      }
    }
    return await client.rawRequest('POST', '/api/sessions/workspace/remove', {
      body: {
        home,
        workspaceId,
        deleteData: flags.bool('delete-data', false),
        ...(remoteRawHome ? { remoteRawHome } : {}),
      },
    })
  }

  throw usageError(`Unknown data subcommand: "${action}". Expected homes|home-add|home-remove|home-rename|stats|sessions|archive|unarchive|pin|unpin|delete-preview|delete|workspaces|workspace-remove.`)
}
