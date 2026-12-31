/**
 * 统一出站远程节点注册表（src/services/remote-nodes.js）单测：
 * 验证 WSL / SSH / Federation 三类节点在同一套抽象下完成解析、打开、停止与结构化错误映射。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import {
  REMOTE_NODE_ERROR,
  createRemoteNodeRegistry,
  isFederationNodeId,
} from '../src/services/remote-nodes.js'

test('isFederationNodeId 精确识别 fdev_<12hex> 设备 ID', () => {
  assert.equal(isFederationNodeId('fdev_0123456789ab'), true)
  assert.equal(isFederationNodeId('FDEV_ABCDEF012345'), true)
  assert.equal(isFederationNodeId('0123456789abcdef'), false)
  assert.equal(isFederationNodeId('local'), false)
})

test('createRemoteNodeRegistry 统一分发 WSL / SSH / Federation 节点解析、打开与停止', async () => {
  const calls = []
  const connections = [
    { id: '1111111111111111', name: 'Ubuntu WSL', kind: 'wsl', wslDistro: 'Ubuntu', wslUser: 'dev' },
    { id: '2222222222222222', name: 'Prod SSH', kind: 'ssh', host: '10.0.0.8' },
  ]
  const fedDevices = new Map([
    ['fdev_aabbccddeeff', {
      id: 'fdev_aabbccddeeff',
      name: 'MacBook',
      online: true,
      dshHome: '/Users/me/.dsh',
      requestPayload: async (path) => ({ ok: true, status: 200, text: `fed:${path}` }),
    }],
    ['fdev_000000000000', {
      id: 'fdev_000000000000',
      name: 'Offline PC',
      online: false,
      dshHome: '',
    }],
  ])

  const registry = createRemoteNodeRegistry({
    getConnections: () => connections,
    getFederationDevice: (id) => fedDevices.get(id) || null,
    openWslCore: async (opts) => {
      calls.push(['openWsl', opts])
      return { home: opts.home, core: { kind: 'wsl' } }
    },
    openSshCore: async (conn, home) => {
      calls.push(['openSsh', conn.id, home])
      return { home, core: { kind: 'ssh' } }
    },
    stopWslCore: async (opts) => { calls.push(['stopWsl', opts]) },
    stopSshCore: async (id) => { calls.push(['stopSsh', id]) },
  })

  // 1. WSL 节点解析、打开与停止
  const wslNode = registry.resolveNode('1111111111111111')
  assert.equal(wslNode.kind, 'wsl')
  const wslCtx = await registry.openTargetCore(wslNode, '~/.dsh')
  assert.equal(wslCtx.core.kind, 'wsl')
  await registry.stopConnectionCore(wslNode.connection)

  // 2. SSH 节点解析、打开与停止
  const sshNode = registry.resolveNode('2222222222222222')
  assert.equal(sshNode.kind, 'ssh')
  const sshCtx = await registry.openTargetCore(sshNode, '/srv/.dsh')
  assert.equal(sshCtx.core.kind, 'ssh')
  await registry.stopConnectionCore(sshNode.connection)

  // 3. Federation 节点解析与打开（返回同形 requestPayload 客户端）
  const fedNode = registry.resolveNode('FDEV_AABBCCDDEEFF')
  assert.equal(fedNode.kind, 'fed')
  assert.equal(fedNode.id, 'fdev_aabbccddeeff')
  const fedCtx = await registry.openTargetCore(fedNode)
  assert.equal(fedCtx.home, '/Users/me/.dsh')
  assert.equal((await fedCtx.core.requestPayload('/api/state')).text, 'fed:/api/state')

  // 4. 离线与非法 ID 返回统一结构化错误码
  const offlineNode = registry.resolveNode('fdev_000000000000')
  await assert.rejects(
    () => registry.openTargetCore(offlineNode),
    (err) => err?.remoteProxyCode === REMOTE_NODE_ERROR.REMOTE_OFFLINE,
  )
  assert.throws(
    () => registry.resolveNode('bad-id'),
    (err) => err?.remoteProxyCode === REMOTE_NODE_ERROR.INVALID_CONNECTION_ID,
  )
  assert.throws(
    () => registry.resolveNode('9999999999999999'),
    (err) => err?.remoteProxyCode === REMOTE_NODE_ERROR.CONNECTION_NOT_FOUND,
  )

  assert.deepEqual(calls, [
    ['openWsl', { distro: 'Ubuntu', user: 'dev', home: '~/.dsh' }],
    ['stopWsl', { distro: 'Ubuntu', user: 'dev' }],
    ['openSsh', '2222222222222222', '/srv/.dsh'],
    ['stopSsh', '2222222222222222'],
  ])
})
