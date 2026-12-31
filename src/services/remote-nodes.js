/**
 * 统一出站远程节点注册表（WSL / SSH / Federation 三端收口）。
 *
 * 为什么要抽这一层：
 * 过去 `src/server.js` 与 `src/routes/remote-proxy.js` 到处散落着
 * `if (kind === 'fed') ... else if (kind === 'wsl') ... else ssh ...` 的分支。
 * 实际上在业务控制面眼里，WSL 发行版、SSH 远端机、以及多端互通（Federation）对端
 * 全部是同一个概念——「能响应 dsh-x-core HTTP API 的远端节点（RemoteNode）」。
 *
 * 本模块只保留一层极薄的传输分发：
 * - `resolveNode(rawId)`：统一解析 `fdev_<12hex>` / WSL / SSH 节点并给出结构化错误码；
 * - `openConnectionCore(connection, remoteHome)`：统一按连接类型打开 WSL/SSH 远端 core；
 * - `openTargetCore(target, remoteHome)`：统一返回 `{ core, home, identity }`（对 fed 自动封装同形客户端）；
 * - `stopConnectionCore(connection)`：统一停止 WSL/SSH 远端 core。
 */
import { safeConnectionId } from '../settings.js'

export const REMOTE_NODE_ERROR = Object.freeze({
  INVALID_CONNECTION_ID: 'invalid-connection-id',
  CONNECTION_NOT_FOUND: 'connection-not-found',
  REMOTE_NOT_PREPARED: 'remote-not-prepared',
  REMOTE_OFFLINE: 'remote-offline',
  REMOTE_UNSUPPORTED: 'remote-unsupported',
})

const FED_DEVICE_ID_RE = /^fdev_[0-9a-f]{12}$/i

export function isFederationNodeId(value) {
  return FED_DEVICE_ID_RE.test(String(value || '').trim())
}

/**
 * 创建统一出站远程节点管理器。
 * 所有平台/协议实现均通过 `deps` 注入，不耦合 `server.js` 全局状态，便于离线单测。
 */
export function createRemoteNodeRegistry(deps = {}) {
  const {
    getConnections = () => [],
    getFederationDevice = null,
    openWslCore = null,
    openSshCore = null,
    ensurePreparedCore = null,
    stopWslCore = null,
    stopSshCore = null,
  } = deps

  /** 解析任意远端目标 ID（多端互通 `fdev_*` 或已保存 WSL/SSH 连接 ID）。 */
  function resolveNode(rawId) {
    const rawText = String(rawId ?? '').trim()
    if (isFederationNodeId(rawText) && typeof getFederationDevice === 'function') {
      const id = rawText.toLowerCase()
      const fed = getFederationDevice(id)
      if (!fed) {
        const error = new Error('指定的互通设备不存在，请刷新后重试')
        error.remoteProxyCode = REMOTE_NODE_ERROR.CONNECTION_NOT_FOUND
        throw error
      }
      return { id, name: fed.name || id, kind: 'fed', fed }
    }
    const id = safeConnectionId(rawText)
    if (!id) {
      const error = new Error('远程连接 ID 不合法')
      error.remoteProxyCode = REMOTE_NODE_ERROR.INVALID_CONNECTION_ID
      throw error
    }
    const connection = getConnections().find((item) => item.id === id) || null
    if (!connection) {
      const error = new Error('指定的远程连接不存在，请刷新后重试')
      error.remoteProxyCode = REMOTE_NODE_ERROR.CONNECTION_NOT_FOUND
      throw error
    }
    return { id: connection.id, name: connection.name, kind: connection.kind, connection }
  }

  /** 按 WSL/SSH 连接类型直接打开（或复用）远端 core。 */
  async function openConnectionCore(connection, remoteHome = '~/.dsh') {
    const home = remoteHome || '~/.dsh'
    if (connection?.kind === 'wsl') {
      if (typeof openWslCore !== 'function') throw new Error('WSL 远端节点能力未挂载')
      return await openWslCore({
        distro: connection.wslDistro,
        user: connection.wslUser || '',
        home,
      })
    }
    if (typeof openSshCore !== 'function') throw new Error('SSH 远端节点能力未挂载')
    return await openSshCore(connection, home)
  }

  /** 统一打开目标节点（兼容 fed / wsl / ssh），返回同形 `{ core, home, identity }`。 */
  async function openTargetCore(target, requestedHome = '~/.dsh') {
    if (target?.kind === 'fed') {
      const fed = target.fed
      if (!fed?.online || typeof fed.requestPayload !== 'function') {
        const error = new Error(`对端设备「${target.name}」当前离线`)
        error.remoteProxyCode = REMOTE_NODE_ERROR.REMOTE_OFFLINE
        throw error
      }
      return {
        home: fed.dshHome || '',
        identity: { home: fed.dshHome || '' },
        core: { requestPayload: fed.requestPayload },
      }
    }
    if (typeof ensurePreparedCore === 'function') {
      return await ensurePreparedCore(target.connection, requestedHome)
    }
    return await openConnectionCore(target.connection, requestedHome)
  }

  /** 按 WSL/SSH 连接类型统一停止远端 core。 */
  async function stopConnectionCore(connection) {
    if (connection?.kind === 'wsl') {
      if (typeof stopWslCore !== 'function') throw new Error('WSL 远端停止能力未挂载')
      await stopWslCore({
        distro: connection.wslDistro,
        user: connection.wslUser || '',
      })
      return
    }
    if (typeof stopSshCore !== 'function') throw new Error('SSH 远端停止能力未挂载')
    await stopSshCore(connection.id)
  }

  return {
    resolveNode,
    openConnectionCore,
    openTargetCore,
    stopConnectionCore,
  }
}
