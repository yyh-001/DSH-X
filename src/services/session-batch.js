/**
 * 跨主机（本机 + WSL / SSH / 多端互通）会话键解析与批量路由纯函数。
 * 从 routes/sessions.js 拆出以避免 server.js 冷启动静态加载 102 KB 的 sessions.js + routes/sessions.js。
 */
import { safeConnectionId } from '../settings.js'

const FED_DEVICE_ID_RE = /^fdev_[0-9a-f]{12}$/i
const DEFAULT_WSL_HOME = '~/.dsh'

export const SESSION_DELETE_EXCLUDED_SCOPES = Object.freeze([
  'workspace_files',
  'git_worktree',
  'memory',
  'attachments',
  'checkpoints_logs',
])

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

/** WSL 实例的 home 合成键（与 wsl.js 保持一致，避免为了解析键加载整份 wsl.js）。 */
export function wslHomeKeyLite(distro, home) {
  return `wsl://${encodeURIComponent(distro || '')}/${encodeURIComponent(home || DEFAULT_WSL_HOME)}`
}

export function parseWslHomeKeyLite(key) {
  const text = String(key || '')
  const match = /^wsl:\/\/([^/]*)\/(.*)$/.exec(text)
  if (!match) return null
  try {
    return { distro: decodeURIComponent(match[1]), home: decodeURIComponent(match[2]) }
  } catch {
    return null
  }
}

export function isRemoteHomeKey(key) {
  return Boolean(parseSshHomeKey(key) || parseWslHomeKeyLite(key) || parseFedHomeKey(key))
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
      excluded: [...SESSION_DELETE_EXCLUDED_SCOPES],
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
