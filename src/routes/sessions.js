/**
 * `/api/sessions/*` 路由模块与跨主机（本机 + WSL / SSH 远端）会话批量路由引擎。
 *
 * 从 `src/server.js` 按绞杀者模式抽离：
 * - 保留对 `partitionSessionItemsByTarget` / `executeSessionBatch` 的纯函数导出，
 *   便于无完整 HTTP 服务时直接单测混合本机与多远端 home 的拆分、映射与合并；
 * - 依赖通过 `createSessionsRouter(deps)` 注入，不耦合 `server.js` 的模块全局变量。
 */
import { existsSync } from 'node:fs'
import { basename, join, resolve, sep } from 'node:path'
import {
  analyzeHomeData,
  DELETE_EXCLUDED_SCOPES,
  deleteSessions,
  indexAllSessions,
  mutateSessionsState,
  previewDeleteSessions,
  readWorkspaceStorage,
  removeWorkspace,
  scanHomeSessions,
} from '../sessions.js'
import {
  safeConnectionId,
  safeConnections,
  safeDshHomeNames,
  safeLaunchPresets,
  safeRemoteDshHomes,
} from '../settings.js'
import { parseWslHomeKey, wslHomeKey } from '../wsl.js'
import { dispatchRoutes } from './http.js'

const FED_DEVICE_ID_RE = /^fdev_[0-9a-f]{12}$/i

/** 多端互通设备的 home 合成键。 */
export function fedHomeKey(deviceId, home) {
  const id = String(deviceId || '').trim().toLowerCase()
  return `fed://${id}/${encodeURIComponent(String(home || '~/.dsh').trim() || '~/.dsh')}`
}

export function parseFedHomeKey(key) {
  const text = String(key || '')
  if (!text.startsWith('fed://')) return null
  const rest = text.slice('fed://'.length)
  const slash = rest.indexOf('/')
  if (slash < 0) return null
  const id = rest.slice(0, slash).trim().toLowerCase()
  if (!FED_DEVICE_ID_RE.test(id)) return null
  try { return { deviceId: id, home: decodeURIComponent(rest.slice(slash + 1)) } } catch { return null }
}

/** SSH 实例的 home 合成键；与页面及 server.js 保持同一格式。 */
export function sshHomeKey(connectionId, home) {
  return `ssh://${safeConnectionId(connectionId)}/${encodeURIComponent(String(home || '~/.dsh').trim() || '~/.dsh')}`
}

export function parseSshHomeKey(key) {
  const text = String(key || '')
  if (!text.startsWith('ssh://')) return null
  const rest = text.slice('ssh://'.length)
  const slash = rest.indexOf('/')
  if (slash < 0) return null
  const id = safeConnectionId(rest.slice(0, slash))
  if (!id) return null
  try { return { connectionId: id, home: decodeURIComponent(rest.slice(slash + 1)) } } catch { return null }
}

export function isRemoteHomeKey(key) {
  return Boolean(parseSshHomeKey(key) || parseWslHomeKey(key) || parseFedHomeKey(key))
}

/** 按目标主机拆分会话批量操作：本机项归为一组，远端（WSL / SSH / 多端互通）按各自合成 home 键分别归组。 */
export function partitionSessionItemsByTarget(items) {
  const localItems = []
  const remoteGroups = new Map()
  for (const item of Array.isArray(items) ? items : []) {
    const home = typeof item?.home === 'string' ? item.home : ''
    if (isRemoteHomeKey(home)) {
      let list = remoteGroups.get(home)
      if (!list) {
        list = []
        remoteGroups.set(home, list)
      }
      list.push(item)
    } else {
      localItems.push(item)
    }
  }
  return { localItems, remoteGroups }
}

function mergeSessionReasons(target, source) {
  if (!source || typeof source !== 'object') return
  for (const [reason, count] of Object.entries(source)) {
    target[reason] = (target[reason] || 0) + Number(count || 0)
  }
}

function remapRemoteSessionEntries(list, home, label) {
  if (!Array.isArray(list)) return []
  return list.map((item) => {
    if (!item || typeof item !== 'object') return item
    return label !== undefined
      ? { ...item, home, ...(Object.hasOwn(item, 'homeLabel') ? { homeLabel: label } : {}) }
      : { ...item, home }
  })
}

/**
 * 混合本机与多远端 home 的会话批量路由：避免把整批误发到第一个远端，
 * 按目标分别执行并合并 succeeded / skipped / failed / freedBytes / runningHomes 等汇总字段。
 */
export async function executeSessionBatch({
  kind,
  items,
  includeChildren = false,
  runLocal,
  runRemote,
}) {
  const { localItems, remoteGroups } = partitionSessionItemsByTarget(items)
  const totalGroups = (localItems.length > 0 ? 1 : 0) + remoteGroups.size
  if (kind === 'delete-preview') {
    const merged = {
      targets: [],
      children: [],
      blocked: [],
      runningHomes: [],
      reasons: {},
      shares: [],
      excluded: [...DELETE_EXCLUDED_SCOPES],
      includeChildren: Boolean(includeChildren),
      totalDeleteCount: 0,
      estimatedFreedBytes: 0,
      targetBytes: 0,
      childrenBytes: 0,
    }
    const seenRunning = new Set()
    const appendPreview = (part, remoteEntry = null) => {
      if (!part || typeof part !== 'object') return
      const remap = (arr) => remoteEntry ? remapRemoteSessionEntries(arr, remoteEntry.home, remoteEntry.label) : (Array.isArray(arr) ? arr : [])
      const partTargets = remap(part.targets)
      const partChildren = remap(part.children)
      const partBlocked = remap(part.blocked)
      merged.targets.push(...partTargets)
      merged.children.push(...partChildren)
      merged.blocked.push(...partBlocked)
      for (const h of Array.isArray(part.runningHomes) ? part.runningHomes : []) {
        const mapped = remoteEntry ? { ...h, home: remoteEntry.home, label: remoteEntry.label } : h
        const key = String(mapped?.home || '')
        if (key && !seenRunning.has(key)) {
          seenRunning.add(key)
          merged.runningHomes.push(mapped)
        }
      }
      mergeSessionReasons(merged.reasons, part.reasons)
      if (Array.isArray(part.shares)) merged.shares.push(...part.shares)
      if (Array.isArray(part.excluded) && part.excluded.length) {
        merged.excluded = [...new Set([...merged.excluded, ...part.excluded])]
      }
      const tb = Number.isFinite(part.targetBytes) ? part.targetBytes : partTargets.reduce((sum, item) => sum + Number(item?.bytes || 0), 0)
      const cb = Number.isFinite(part.childrenBytes) ? part.childrenBytes : partChildren.reduce((sum, item) => sum + Number(item?.bytes || 0), 0)
      merged.targetBytes += tb
      merged.childrenBytes += cb
    }
    if (localItems.length > 0 || totalGroups === 0) {
      appendPreview(await runLocal(localItems))
    }
    for (const [homeKey, groupItems] of remoteGroups) {
      try {
        const { data, entry } = await runRemote(homeKey, groupItems)
        appendPreview(data, entry)
      } catch (error) {
        if (totalGroups === 1) throw error
        const message = error instanceof Error ? error.message : String(error)
        for (const item of groupItems) {
          merged.blocked.push({ home: homeKey, sessionId: item?.sessionId || '', reason: 'remote_error', message })
          merged.reasons.remote_error = (merged.reasons.remote_error || 0) + 1
        }
      }
    }
    merged.totalDeleteCount = merged.targets.length + (merged.includeChildren ? merged.children.length : 0)
    merged.estimatedFreedBytes = merged.targetBytes + (merged.includeChildren ? merged.childrenBytes : 0)
    return merged
  }

  const merged = {
    succeeded: [],
    skipped: [],
    failed: [],
    reasons: {},
    ...(kind === 'delete' ? { freedBytes: 0 } : {}),
  }
  const appendMutation = (part, remoteEntry = null) => {
    if (!part || typeof part !== 'object') return
    const remap = (arr) => remoteEntry ? remapRemoteSessionEntries(arr, remoteEntry.home) : (Array.isArray(arr) ? arr : [])
    merged.succeeded.push(...remap(part.succeeded))
    merged.skipped.push(...remap(part.skipped))
    merged.failed.push(...remap(part.failed))
    mergeSessionReasons(merged.reasons, part.reasons)
    if (kind === 'delete') merged.freedBytes += Number(part.freedBytes || 0)
  }
  if (localItems.length > 0 || totalGroups === 0) {
    appendMutation(await runLocal(localItems))
  }
  for (const [homeKey, groupItems] of remoteGroups) {
    try {
      const { data, entry } = await runRemote(homeKey, groupItems)
      appendMutation(data, entry)
    } catch (error) {
      if (totalGroups === 1) throw error
      const message = error instanceof Error ? error.message : String(error)
      for (const item of groupItems) {
        merged.failed.push({ home: homeKey, sessionId: item?.sessionId || '', reason: 'remote_error', message })
        merged.reasons.remote_error = (merged.reasons.remote_error || 0) + 1
      }
    }
  }
  return merged
}

/**
 * 构建 `/api/sessions/*` 路由器。所有状态源、远端 core 解析与文件系统能力均由 `deps` 注入。
 */
export function createSessionsRouter(deps) {
  const {
    send,
    fileManager,
    loadSettings,
    loadConfig,
    knownHomes,
    defaultHome,
    getProfileName,
    getWslSettings,
    getConnectionRuntime,
    environmentStore,
    instanceList,
    listProfiles,
    remoteCoreForSsh,
    remoteCoreForTarget,
    presetScope,
    resolvePresetVersion,
    launchScope,
    start,
    stop,
    openLocalUrl,
    pushLog,
    getFederationController = () => null,
  } = deps

  const isHomeActive = (target) => instanceList().some((proc) =>
    fileManager.samePath(proc.home, target) && ['starting', 'running', 'stopping'].includes(proc.status))

  const sessionHomeEntries = async () => {
    const stored = await loadSettings()
    const names = safeDshHomeNames(stored.dshHomeNames)
    const def = defaultHome()
    const defaultProfile = getProfileName()
    const presets = safeLaunchPresets(stored.launchPresets).filter((p) => (p.backend || 'local') === 'local')
    const envMap = new Map(environmentStore().list().map((env) => [env.id, env.name]))
    return knownHomes(stored).map((home) => {
      const customName = Object.entries(names).find(([dir]) => fileManager.samePath(dir, home))?.[1] || ''
      const isDefault = fileManager.samePath(home, def)
      const label = customName || (isDefault ? '默认目录' : (basename(home) || home))
      const linkedPresets = presets
        .filter((p) => fileManager.samePath(p.dshHome || def, home))
        .map((p) => ({
          id: p.id,
          name: p.name,
          profile: p.profile || defaultProfile,
          environment: p.environment || '',
          environmentName: (p.environment && envMap.get(p.environment)) || '',
          running: instanceList().some((proc) =>
            fileManager.samePath(proc.home, home) && proc.profile === (p.profile || defaultProfile) && ['starting', 'running'].includes(proc.status)),
        }))
      const profiles = listProfiles(join(home, 'profiles'))
      return { home, label, isDefault, running: isHomeActive(home), presets: linkedPresets, profiles }
    })
  }

  const remoteHomeEntries = async () => {
    const stored = await loadSettings()
    const connections = safeConnections(stored.connections)
    const allPresets = safeLaunchPresets(stored.launchPresets)
    const registered = safeRemoteDshHomes(stored.remoteDshHomes)
    const wslSettings = getWslSettings()
    const connectionRuntime = getConnectionRuntime()
    const defaultProfile = getProfileName()
    const byKey = new Map()
    const addRemote = (item) => {
      const conn = item.connectionId
        ? connections.find((c) => c.id === item.connectionId) || null
        : (item.kind === 'wsl' ? connections.find((c) => c.kind === 'wsl' && c.wslDistro === item.wslDistro) || null : null)
      const distro = item.kind === 'wsl' ? (conn?.wslDistro || item.wslDistro || wslSettings.defaultDistro) : ''
      const user = item.kind === 'wsl' ? (conn?.wslUser || item.wslUser || '') : (conn?.sshUser || '')
      const remoteHome = item.remoteHome || '~/.dsh'
      const key = item.kind === 'ssh'
        ? (conn ? sshHomeKey(conn.id, remoteHome) : (item.connectionId ? sshHomeKey(item.connectionId, remoteHome) : ''))
        : (distro ? wslHomeKey(distro, remoteHome) : '')
      if (!key) return
      const existing = byKey.get(key)
      const deviceName = conn?.name || (item.kind === 'wsl' ? distro : item.connectionId)
      const defaultLabel = remoteHome === '~/.dsh' ? deviceName : `${deviceName} · ${remoteHome.split('/').filter(Boolean).pop() || remoteHome}`
      const linkedPresets = allPresets
        .filter((p) => {
          if (p.backend !== item.kind) return false
          if (item.kind === 'ssh') return sshHomeKey(p.connectionId, p.remoteHome || '~/.dsh') === key
          const pConn = connections.find((c) => c.id === p.connectionId)
          const pDistro = pConn?.wslDistro || p.wslDistro || wslSettings.defaultDistro
          return wslHomeKey(pDistro, p.remoteHome || p.wslHome || wslSettings.defaultHome || '~/.dsh') === key
        })
        .map((p) => ({
          id: p.id,
          name: p.name,
          profile: p.profile || defaultProfile,
          environment: '',
          ...(p.environmentId ? { environmentId: p.environmentId } : {}),
          environmentName: '',
          running: instanceList().some((proc) => proc.home === key && proc.profile === (p.profile || defaultProfile) && ['starting', 'running'].includes(proc.status)),
        }))
      const runtime = conn ? (connectionRuntime.get(conn.id) || {}) : {}
      const running = instanceList().some((proc) => proc.home === key && ['starting', 'running', 'stopping'].includes(proc.status))
      if (existing) {
        if (item.name && !existing.customName) { existing.label = item.name; existing.customName = true }
        existing.registered = existing.registered || Boolean(item.registered)
        return
      }
      byKey.set(key, {
        home: key,
        displayPath: remoteHome,
        remoteHome,
        label: item.name || defaultLabel,
        customName: Boolean(item.name),
        source: item.kind,
        deviceKind: item.kind,
        deviceName,
        connectionId: conn?.id || item.connectionId || '',
        connectionStatus: runtime.status || 'offline',
        wslDistro: distro,
        wslUser: user,
        isDefault: false,
        running,
        exists: true,
        registered: Boolean(item.registered),
        sessionCount: null,
        activeCount: null,
        archivedCount: null,
        blankCount: null,
        orphanCount: null,
        bytes: null,
        presets: linkedPresets,
        presetCount: linkedPresets.length,
        profiles: [],
        profileCount: 0,
      })
    }
    for (const reg of registered) addRemote({ ...reg, registered: true })
    for (const p of allPresets) {
      if (p.backend === 'ssh' || p.backend === 'wsl') {
        addRemote({
          kind: p.backend,
          connectionId: p.connectionId,
          wslDistro: p.wslDistro,
          wslUser: p.wslUser,
          remoteHome: p.remoteHome || p.wslHome || '~/.dsh',
          registered: false,
        })
      }
    }
    // 纳入 GitHub 多端互通已发现的在线/已知设备，与 WSL/SSH 统一进入「数据」设备列表
    const fedCtrl = typeof getFederationController === 'function' ? getFederationController() : null
    const fedPeers = typeof fedCtrl?.listPeers === 'function' ? fedCtrl.listPeers() : []
    for (const peer of fedPeers) {
      if (!peer?.deviceId) continue
      const remoteHome = peer.dshHome || '~/.dsh'
      const key = fedHomeKey(peer.deviceId, remoteHome)
      if (byKey.has(key)) continue
      const name = peer.name || peer.deviceId
      byKey.set(key, {
        home: key,
        displayPath: remoteHome,
        remoteHome,
        label: name,
        customName: false,
        source: 'fed',
        deviceKind: 'fed',
        deviceName: name,
        connectionId: peer.deviceId,
        connectionStatus: peer.online ? 'online' : 'offline',
        wslDistro: '',
        wslUser: '',
        isDefault: false,
        running: Boolean(peer.counts?.instances),
        exists: true,
        registered: false,
        sessionCount: null,
        activeCount: null,
        archivedCount: null,
        blankCount: null,
        orphanCount: null,
        bytes: null,
        presets: [],
        presetCount: 0,
        profiles: [],
        profileCount: 0,
      })
    }
    return [...byKey.values()]
  }

  const resolveRemoteCoreForHomeKey = async (homeKey) => {
    const remotes = await remoteHomeEntries()
    const entry = remotes.find((r) => r.home === homeKey)
    if (!entry) throw new Error('未登记的远端用户目录')
    const fedKey = parseFedHomeKey(homeKey)
    if (fedKey) {
      const fedCtrl = typeof getFederationController === 'function' ? getFederationController() : null
      if (!fedCtrl || typeof fedCtrl.peerRequestPayload !== 'function') {
        throw new Error('多端互通尚未就绪')
      }
      return {
        entry,
        core: {
          requestPayload: (path, opts) => fedCtrl.peerRequestPayload(fedKey.deviceId, path, opts),
        },
        resolvedHome: fedKey.home || entry.remoteHome || '~/.dsh',
      }
    }
    const stored = await loadSettings()
    const conn = entry.connectionId ? safeConnections(stored.connections).find((c) => c.id === entry.connectionId) : null
    if (entry.source === 'ssh') {
      if (!conn) throw new Error('对应的 SSH 连接已不存在，请先检查远程设备')
      const { core, home: resolvedHome } = await remoteCoreForSsh(conn, entry.remoteHome)
      return { entry, core, resolvedHome }
    }
    const distro = conn?.wslDistro || entry.wslDistro
    const user = conn?.wslUser || entry.wslUser || ''
    if (!distro) throw new Error('未找到对应的 WSL 发行版')
    const { core, home: resolvedHome } = await remoteCoreForTarget({ distro, user, home: entry.remoteHome })
    return { entry, core, resolvedHome }
  }

  const remoteCoreJson = async (core, path, options = {}) => {
    const payload = await core.requestPayload(path, {
      method: options.method || 'GET',
      headers: { 'content-type': 'application/json', ...(options.headers || {}) },
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      timeoutMs: options.timeoutMs || 60_000,
    })
    let parsed = {}
    try { parsed = payload.text ? JSON.parse(payload.text) : {} } catch { parsed = { error: payload.text } }
    return { status: payload.status, data: parsed }
  }

  const routes = [
    {
      method: 'GET',
      path: '/api/sessions',
      async handle({ res }) {
        try {
          const [entries, remotes] = await Promise.all([sessionHomeEntries(), remoteHomeEntries()])
          const data = await indexAllSessions(entries)
          const metaByHome = new Map(entries.map((e) => [fileManager.pathKey(e.home), e]))
          const localHomes = data.homes.map((h) => {
            const meta = metaByHome.get(fileManager.pathKey(h.home))
            return {
              ...h,
              displayPath: h.home,
              deviceKind: 'local',
              deviceName: '此电脑',
              isDefault: Boolean(meta?.isDefault),
              presets: meta?.presets || [],
              presetCount: meta?.presets?.length || 0,
              profiles: meta?.profiles || [],
              profileCount: meta?.profiles?.length || 0,
            }
          })
          data.homes = [...localHomes, ...remotes]
          send(res, 200, data)
        } catch (error) {
          send(res, 500, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    {
      method: 'GET',
      path: '/api/sessions/remote',
      async handle({ res, url }) {
        try {
          const homeKey = url.searchParams.get('home') || ''
          const { entry, core, resolvedHome } = await resolveRemoteCoreForHomeKey(homeKey)
          const resRemote = await remoteCoreJson(core, '/api/sessions')
          if (resRemote.status === 404) {
            send(res, 200, { unsupported: true, home: entry, sessions: [], workspaces: [] })
            return
          }
          if (resRemote.status >= 400) throw new Error(resRemote.data?.error || `远端返回 HTTP ${resRemote.status}`)
          const remoteData = resRemote.data || {}
          const matchRemoteHome = (p) => String(p || '') === resolvedHome
          const matchedHome = (remoteData.homes || []).find((h) => matchRemoteHome(h.home))
            || (remoteData.homes || []).find((h) => h.isDefault)
            || remoteData.homes?.[0]
            || null
          const targetRemotePath = matchedHome?.home || resolvedHome
          // 把远端条目映射到本机合成键（保留 remoteRawHome 便于转发写操作）
          const sessions = (remoteData.sessions || [])
            .filter((s) => s.home === targetRemotePath)
            .map((s) => ({ ...s, home: entry.home, homeLabel: entry.label, remoteRawHome: s.home, source: entry.source }))
          const workspaces = (remoteData.workspaces || [])
            .filter((w) => w.home === targetRemotePath)
            .map((w) => ({ ...w, home: entry.home, homeLabel: entry.label, remoteRawHome: w.home, source: entry.source }))
          send(res, 200, {
            unsupported: false,
            home: {
              ...entry,
              resolvedPath: targetRemotePath,
              sessionCount: sessions.length,
              activeCount: sessions.filter((s) => !s.archived && !s.isSubagent).length,
              archivedCount: sessions.filter((s) => s.archived).length,
              blankCount: sessions.filter((s) => s.blank && !s.archived).length,
              orphanCount: sessions.filter((s) => s.orphan).length,
              bytes: sessions.reduce((sum, s) => sum + (s.bytes || 0), 0),
            },
            sessions,
            workspaces,
          })
        } catch (error) {
          send(res, 400, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    {
      method: 'GET',
      path: '/api/sessions/home-stats',
      async handle({ res, url }) {
        try {
          const target = url.searchParams.get('home') || ''
          if (isRemoteHomeKey(target)) {
            const { entry, core, resolvedHome } = await resolveRemoteCoreForHomeKey(target)
            const resRemote = await remoteCoreJson(core, `/api/sessions/home-stats?home=${encodeURIComponent(resolvedHome)}`)
            if (resRemote.status === 404) {
              send(res, 200, { unsupported: true, home: entry.home, label: entry.label, source: entry.source })
              return
            }
            if (resRemote.status >= 400) throw new Error(resRemote.data?.error || `远端返回 HTTP ${resRemote.status}`)
            send(res, 200, {
              ...resRemote.data,
              home: entry.home,
              displayPath: resolvedHome,
              label: entry.label,
              source: entry.source,
              deviceName: entry.deviceName,
              presets: entry.presets,
            })
            return
          }
          const entries = await sessionHomeEntries()
          const entry = entries.find((e) => fileManager.samePath(e.home, target))
          if (!entry) throw new Error('未登记的用户目录')
          const stats = await analyzeHomeData(entry.home, {
            homeLabel: entry.label,
            homeRunning: entry.running,
            isDefault: entry.isDefault,
            presets: entry.presets,
          })
          send(res, 200, { ...stats, source: 'local', deviceName: '此电脑', displayPath: entry.home })
        } catch (error) {
          send(res, 400, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    {
      method: 'POST',
      path: '/api/sessions/state',
      async handle({ res, body }) {
        try {
          const items = Array.isArray(body.items) ? body.items : []
          const action = String(body.action || '')
          const result = await executeSessionBatch({
            kind: 'state',
            items,
            runLocal: async (localItems) => {
              const entries = await sessionHomeEntries()
              return mutateSessionsState({
                items: localItems,
                action,
                allowedHomes: entries.map((e) => e.home),
                isHomeRunning: isHomeActive,
              })
            },
            runRemote: async (homeKey, groupItems) => {
              const { core, resolvedHome, entry } = await resolveRemoteCoreForHomeKey(homeKey)
              const mapped = groupItems.map((i) => ({ home: i.remoteRawHome || resolvedHome, sessionId: i.sessionId }))
              const resRemote = await remoteCoreJson(core, '/api/sessions/state', { method: 'POST', body: { action, items: mapped } })
              if (resRemote.status >= 400) throw new Error(resRemote.data?.error || `远端返回 HTTP ${resRemote.status}`)
              return { data: resRemote.data || {}, entry }
            },
          })
          if (result.succeeded.length) {
            pushLog(`[会话] 离线${action}完成：成功 ${result.succeeded.length}，跳过 ${result.skipped.length}，失败 ${result.failed.length}`)
          }
          send(res, 200, result)
        } catch (error) {
          send(res, 400, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    {
      method: 'POST',
      path: '/api/sessions/delete-preview',
      async handle({ res, body }) {
        try {
          const items = Array.isArray(body.items) ? body.items : []
          const includeChildren = body.includeChildren === true
          const requireArchived = body.requireArchived === true
          const preview = await executeSessionBatch({
            kind: 'delete-preview',
            items,
            includeChildren,
            runLocal: async (localItems) => {
              const entries = await sessionHomeEntries()
              return previewDeleteSessions({
                items: localItems,
                includeChildren,
                requireArchived,
                homeEntries: entries,
                isHomeRunning: isHomeActive,
              })
            },
            runRemote: async (homeKey, groupItems) => {
              const { core, resolvedHome, entry } = await resolveRemoteCoreForHomeKey(homeKey)
              const mapped = groupItems.map((i) => ({ home: i.remoteRawHome || resolvedHome, sessionId: i.sessionId }))
              const resRemote = await remoteCoreJson(core, '/api/sessions/delete-preview', {
                method: 'POST',
                body: { items: mapped, includeChildren, requireArchived },
              })
              if (resRemote.status >= 400) throw new Error(resRemote.data?.error || `远端返回 HTTP ${resRemote.status}`)
              return { data: resRemote.data || {}, entry }
            },
          })
          send(res, 200, preview)
        } catch (error) {
          send(res, 400, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    {
      method: 'POST',
      path: '/api/sessions/delete',
      async handle({ res, body }) {
        try {
          const items = Array.isArray(body.items) ? body.items : []
          const includeChildren = body.includeChildren === true
          const requireArchived = body.requireArchived === true
          const result = await executeSessionBatch({
            kind: 'delete',
            items,
            includeChildren,
            runLocal: async (localItems) => {
              const entries = await sessionHomeEntries()
              return deleteSessions({
                items: localItems,
                includeChildren,
                requireArchived,
                allowedHomes: entries.map((e) => e.home),
                isHomeRunning: isHomeActive,
              })
            },
            runRemote: async (homeKey, groupItems) => {
              const { core, resolvedHome, entry } = await resolveRemoteCoreForHomeKey(homeKey)
              const mapped = groupItems.map((i) => ({ home: i.remoteRawHome || resolvedHome, sessionId: i.sessionId }))
              const resRemote = await remoteCoreJson(core, '/api/sessions/delete', {
                method: 'POST',
                body: { items: mapped, includeChildren, requireArchived },
              })
              if (resRemote.status >= 400) throw new Error(resRemote.data?.error || `远端返回 HTTP ${resRemote.status}`)
              return { data: resRemote.data || {}, entry }
            },
          })
          pushLog(`[会话] 永久删除完成：成功 ${result.succeeded.length}，跳过 ${result.skipped.length}，失败 ${result.failed.length}，释放 ${result.freedBytes} B`)
          send(res, 200, result)
        } catch (error) {
          send(res, 400, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    {
      method: 'POST',
      path: '/api/sessions/workspace/remove',
      async handle({ res, body }) {
        try {
          if (isRemoteHomeKey(body.home)) {
            const { core, resolvedHome } = await resolveRemoteCoreForHomeKey(body.home)
            const resRemote = await remoteCoreJson(core, '/api/sessions/workspace/remove', {
              method: 'POST',
              body: { home: body.remoteRawHome || resolvedHome, workspaceId: body.workspaceId, deleteData: body.deleteData === true },
            })
            if (resRemote.status >= 400) throw new Error(resRemote.data?.error || `远端返回 HTTP ${resRemote.status}`)
            send(res, 200, resRemote.data)
            return
          }
          const entries = await sessionHomeEntries()
          const result = await removeWorkspace({
            home: body.home,
            workspaceId: body.workspaceId,
            deleteData: body.deleteData === true,
            allowedHomes: entries.map((e) => e.home),
            isHomeRunning: isHomeActive,
          })
          pushLog(`[会话] 已移除工作区 ${body.workspaceId}${body.deleteData ? '（含会话数据）' : '（仅从侧栏移除）'}`)
          send(res, 200, result)
        } catch (error) {
          send(res, 400, { error: error instanceof Error ? error.message : String(error), reason: error?.reason || '' })
        }
      },
    },
    {
      method: 'POST',
      path: '/api/sessions/reveal',
      async handle({ res, body }) {
        try {
          const entries = await sessionHomeEntries()
          const canonicalHome = entries.find((e) => fileManager.samePath(e.home, body.home || ''))?.home || ''
          if (!canonicalHome) throw new Error('只支持定位已登记用户目录里的会话或工作区')
          const rawTarget = String(body.path || '').trim()
          if (!rawTarget) throw new Error('缺少目标路径')
          const target = resolve(rawTarget)
          if (!existsSync(target)) throw new Error('该目录已不存在')
          const homeRoot = resolve(canonicalHome)
          const targetKey = fileManager.pathKey(target)
          const inHome = fileManager.samePath(target, homeRoot)
            || targetKey.startsWith(`${fileManager.pathKey(homeRoot)}${sep}`)
          let allowed = inHome
          if (!allowed) {
            const ws = await readWorkspaceStorage(canonicalHome)
            for (const rec of ws.workspaces.values()) {
              if (rec.path && fileManager.samePath(rec.path, target)) { allowed = true; break }
            }
            if (!allowed) {
              const scanned = await scanHomeSessions(canonicalHome, { homeRunning: isHomeActive(canonicalHome) })
              allowed = scanned.sessions.some((s) => s.workspacePath && fileManager.samePath(s.workspacePath, target))
            }
          }
          if (!allowed) throw new Error('只支持定位已知会话或工作区目录')
          await fileManager.revealPath(target)
          send(res, 200, { ok: true, path: target })
        } catch (error) {
          send(res, 400, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    {
      method: 'POST',
      path: '/api/sessions/open',
      async handle({ res, body }) {
        try {
          const rawHome = String(body.home || '').trim()
          const sessionId = String(body.sessionId || '').trim()
          const fedKey = parseFedHomeKey(rawHome)
          if (fedKey) {
            if (body.archived === true) throw new Error('已归档会话不能直接打开，请先取消归档')
            const fedCtrl = typeof getFederationController === 'function' ? getFederationController() : null
            if (!fedCtrl) throw new Error('多端互通尚未就绪')
            let snap = await fedCtrl.peerState(fedKey.deviceId)
            let inst = (Array.isArray(snap?.instances) ? snap.instances : []).find((i) => i?.status === 'running' || i?.status === 'starting')
            let mode = 'focused'
            if (!inst) {
              const firstLaunch = Array.isArray(snap?.launches) ? snap.launches[0] : null
              if (!firstLaunch) throw new Error('对端设备还没有可启动的实例')
              await fedCtrl.peerAction(fedKey.deviceId, 'start', {
                ...(firstLaunch.id ? { launchId: firstLaunch.id } : {}),
                ...(firstLaunch.version ? { version: firstLaunch.version } : {}),
                ...(firstLaunch.profile ? { profile: firstLaunch.profile } : {}),
              })
              snap = await fedCtrl.peerState(fedKey.deviceId)
              inst = (Array.isArray(snap?.instances) ? snap.instances : []).find((i) => i?.status === 'running' || i?.status === 'starting')
              mode = 'started'
            }
            if (!inst?.key) throw new Error('对端实例尚未就绪，请稍后再试')
            const bridge = await fedCtrl.peerOpen(fedKey.deviceId, inst.key)
            if (bridge?.url) await openLocalUrl(bridge.url)
            send(res, 200, {
              ok: true,
              mode,
              sessionId,
              url: bridge?.url || '',
              remote: true,
              connectionId: fedKey.deviceId,
              home: rawHome,
            })
            return
          }
          // 远端用户目录（wsl://... / ssh://...）：优先聚焦已有本机/隧道实例，否则启动匹配的远端启动项
          if (parseSshHomeKey(rawHome) || parseWslHomeKey(rawHome)) {
            if (body.archived === true) throw new Error('已归档会话不能直接打开，请先取消归档')
            const remotes = await remoteHomeEntries()
            const remoteEntry = remotes.find((r) => r.home === rawHome) || null
            const runningRemote = instanceList().find((proc) =>
              proc.home === rawHome && proc.status === 'running' && proc.url)
            if (!remoteEntry && !runningRemote) {
              throw new Error('只支持打开已登记远端用户目录里的会话')
            }
            if (runningRemote) {
              await openLocalUrl(runningRemote.url)
              send(res, 200, {
                ok: true,
                mode: 'focused',
                sessionId,
                url: runningRemote.url,
                remote: true,
                connectionId: remoteEntry?.connectionId || runningRemote.connectionId || '',
                home: rawHome,
              })
              return
            }
            const stored = await loadSettings()
            const connections = safeConnections(stored.connections)
            const wslSettings = getWslSettings()
            const allPresets = safeLaunchPresets(stored.launchPresets)
            const matched = allPresets.find((p) => {
              if (p.backend === 'ssh') return sshHomeKey(p.connectionId, p.remoteHome || '~/.dsh') === rawHome
              if (p.backend === 'wsl') {
                const pConn = connections.find((c) => c.id === p.connectionId)
                const pDistro = pConn?.wslDistro || p.wslDistro || wslSettings.defaultDistro
                return wslHomeKey(pDistro, p.remoteHome || p.wslHome || wslSettings.defaultHome || '~/.dsh') === rawHome
              }
              return false
            })
            if (!matched) {
              throw new Error('该远端用户目录还没有对应的启动项，请先在首页添加该设备的启动项')
            }
            // 带上 launchId，使远端启动链能读到启动项的 updateChannel、固定端口与远端 environmentId
            const scope = { ...presetScope(matched), launchId: matched.id }
            const config = await loadConfig()
            const defaultProfile = getProfileName()
            const targetVer = matched.version === 'auto'
              ? 'auto'
              : (resolvePresetVersion(matched, rawHome, config) || matched.version || 'auto')
            const started = await launchScope.run(scope, () => start(targetVer, matched.profile || defaultProfile))
            const live = instanceList().find((proc) =>
              proc.home === rawHome && proc.status === 'running' && proc.url)
            const targetUrl = started?.url || live?.url || ''
            if (targetUrl) await openLocalUrl(targetUrl)
            send(res, 200, {
              ok: true,
              mode: 'started',
              sessionId,
              url: targetUrl,
              remote: true,
              connectionId: remoteEntry?.connectionId || matched.connectionId || '',
              home: rawHome,
            })
            return
          }
          const entries = await sessionHomeEntries()
          const canonicalHome = entries.find((e) => fileManager.samePath(e.home, rawHome))?.home || ''
          if (!canonicalHome) throw new Error('只支持打开已登记用户目录里的会话')
          if (sessionId) {
            const ws = await readWorkspaceStorage(canonicalHome)
            if (ws.archivedSet.has(sessionId)) throw new Error('已归档会话不能直接打开，请先取消归档')
          }
          // 优先聚焦该用户目录已经跑起来的 Web 实例
          const runningProc = instanceList().find((proc) =>
            fileManager.samePath(proc.home, canonicalHome) && proc.status === 'running' && proc.url)
          if (runningProc) {
            await openLocalUrl(runningProc.url)
            send(res, 200, { ok: true, mode: 'focused', sessionId, url: runningProc.url })
            return
          }
          // 还没跑就按匹配该用户目录的启动项拉起
          const stored = await loadSettings()
          const presets = safeLaunchPresets(stored.launchPresets).filter((p) => (p.backend || 'local') === 'local')
          const matched = presets.find((p) => fileManager.samePath(p.dshHome || defaultHome(), canonicalHome))
          if (!matched) {
            throw new Error('该用户目录还没有对应的本机启动项，请先在首页添加或启动实例')
          }
          const scope = presetScope(matched)
          const config = await loadConfig()
          const targetVer = resolvePresetVersion(matched, canonicalHome, config)
          if (!targetVer) throw new Error('未找到可用的 DSH 版本，请先安装或启动一次')
          const defaultProfile = getProfileName()
          const started = await launchScope.run(scope, () => start(targetVer, matched.profile || defaultProfile))
          const live = instanceList().find((proc) =>
            fileManager.samePath(proc.home, canonicalHome) && proc.status === 'running' && proc.url)
          const targetUrl = started?.url || live?.url || ''
          if (targetUrl) await openLocalUrl(targetUrl)
          send(res, 200, { ok: true, mode: 'started', sessionId, url: targetUrl })
        } catch (error) {
          send(res, 400, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    {
      method: 'POST',
      path: '/api/sessions/stop-home',
      async handle({ res, body }) {
        try {
          const homes = Array.isArray(body.homes) ? body.homes : (body.home ? [body.home] : [])
          const [entries, remotes] = await Promise.all([sessionHomeEntries(), remoteHomeEntries()])
          const stoppedHomes = []
          for (const h of homes) {
            const raw = String(h || '').trim()
            if (isRemoteHomeKey(raw)) {
              const matchedRemote = remotes.find((r) => r.home === raw)
              if (!matchedRemote) continue
              if (!parseFedHomeKey(raw)) {
                const procs = instanceList().filter((proc) => proc.home === raw && ['starting', 'running', 'stopping'].includes(proc.status))
                for (const proc of procs) await stop(proc.version, proc.profile, proc.home)
              }
              try {
                const { core, resolvedHome } = await resolveRemoteCoreForHomeKey(raw)
                await remoteCoreJson(core, '/api/sessions/stop-home', { method: 'POST', body: { home: resolvedHome } })
              } catch { /* 远端未连或无运行实例 */ }
              stoppedHomes.push(raw)
              continue
            }
            const matched = entries.find((e) => fileManager.samePath(e.home, raw))
            if (!matched || stoppedHomes.some((t) => fileManager.samePath(t, matched.home))) continue
            const procs = instanceList().filter((proc) =>
              fileManager.samePath(proc.home, matched.home) && ['starting', 'running', 'stopping'].includes(proc.status))
            for (const proc of procs) await stop(proc.version, proc.profile, proc.home)
            stoppedHomes.push(matched.home)
          }
          if (!stoppedHomes.length) throw new Error('未指定有效的用户目录')
          send(res, 200, { ok: true, stoppedHomes })
        } catch (error) {
          send(res, 400, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
  ]

  return {
    sessionHomeEntries,
    remoteHomeEntries,
    handle: (ctx) => dispatchRoutes(routes, ctx),
  }
}
