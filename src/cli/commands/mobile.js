/**
 * `dshx mobile`：移动与远程访问网关、配对码/链接签发、授权设备与 Cloudflare 隧道管理。
 */
import { requirePositional } from '../args.js'
import { usageError } from '../errors.js'

function compactPairing(pairing, full) {
  if (!pairing || typeof pairing !== 'object' || full) return pairing
  const { svg, lanSvg, qrSvg, ...rest } = pairing
  return { ...rest, hasQrSvg: Boolean(svg || lanSvg || qrSvg) }
}

export async function runMobile(client, sub, args, flags, globalOpts) {
  const action = sub || 'status'

  if (action === 'status') {
    const res = await client.rawRequest('GET', '/api/remote-access/status')
    if (!globalOpts.full && res?.pairing) {
      return { ...res, pairing: compactPairing(res.pairing, false) }
    }
    return res
  }

  if (action === 'enable') {
    const patch = { enabled: true }
    if (flags.has('port')) patch.gatewayPort = flags.int('port', undefined, { min: 1024, max: 65535 })
    if (flags.has('lan')) patch.bindLan = flags.bool('lan')
    if (flags.has('lan-host')) patch.lanHost = flags.string('lan-host')
    const res = await client.rawRequest('POST', '/api/remote-access/config', { body: patch })
    return !globalOpts.full && res?.pairing ? { ...res, pairing: compactPairing(res.pairing, false) } : res
  }

  if (action === 'disable') {
    return await client.rawRequest('POST', '/api/remote-access/config', { body: { enabled: false } })
  }

  if (action === 'config') {
    const jsonPatch = flags.json('json', null)
    const patch = jsonPatch && typeof jsonPatch === 'object' ? { ...jsonPatch } : {}
    if (flags.has('enabled')) patch.enabled = flags.bool('enabled')
    if (flags.has('port')) patch.gatewayPort = flags.int('port', undefined, { min: 1024, max: 65535 })
    if (flags.has('lan')) patch.bindLan = flags.bool('lan')
    // 多网卡（VPN / OpenP2P / 虚拟机）时自动挑的那张手机可能连不上；传空串退回自动选择
    if (flags.has('lan-host')) patch.lanHost = flags.string('lan-host')
    const tunnel = patch.tunnel && typeof patch.tunnel === 'object' ? { ...patch.tunnel } : {}
    let touchedTunnel = false
    if (flags.has('tunnel-enabled')) { tunnel.enabled = flags.bool('tunnel-enabled'); touchedTunnel = true }
    if (flags.has('tunnel-mode')) { tunnel.mode = flags.string('tunnel-mode'); touchedTunnel = true }
    if (flags.has('public-url')) { tunnel.publicUrl = flags.string('public-url'); touchedTunnel = true }
    if (flags.has('worker-url')) { tunnel.workerUrl = flags.string('worker-url'); touchedTunnel = true }
    if (flags.has('invite-code')) { tunnel.inviteCode = flags.string('invite-code'); touchedTunnel = true }
    if (flags.has('tunnel-token')) { tunnel.token = flags.string('tunnel-token'); touchedTunnel = true }
    if (touchedTunnel) patch.tunnel = tunnel
    if (!Object.keys(patch).length) {
      throw usageError('`dshx mobile config` requires --json <obj> or at least one config flag.')
    }
    return await client.rawRequest('POST', '/api/remote-access/config', { body: patch })
  }

  if (action === 'pair') {
    const res = await client.rawRequest('POST', '/api/remote-access/pair', { body: {} })
    return {
      __preservePairing: true,
      ok: true,
      pairing: compactPairing(res?.pairing, globalOpts.full),
    }
  }

  if (action === 'devices') {
    return await client.rawRequest('GET', '/api/remote-access/devices')
  }

  if (action === 'rename-device') {
    const id = requirePositional(args, 0, 'deviceId')
    const name = flags.string('name')
    if (!name) throw usageError('`dshx mobile rename-device` requires --name <newName>.')
    return await client.rawRequest('PATCH', `/api/remote-access/devices/${encodeURIComponent(id)}`, {
      body: { deviceName: name },
    })
  }

  if (action === 'revoke') {
    if (flags.bool('all', false)) {
      return await client.rawRequest('DELETE', '/api/remote-access/devices')
    }
    const id = requirePositional(args, 0, 'deviceId', 'Pass <deviceId> or --all.')
    return await client.rawRequest('DELETE', `/api/remote-access/devices/${encodeURIComponent(id)}`)
  }

  if (action === 'tunnel-start') {
    return await client.rawRequest('POST', '/api/remote-access/tunnel/start', { body: {}, timeoutMs: 90_000 })
  }

  if (action === 'tunnel-stop') {
    return await client.rawRequest('POST', '/api/remote-access/tunnel/stop', { body: {} })
  }

  if (action === 'tunnel-probe') {
    return await client.rawRequest('POST', '/api/remote-access/tunnel/probe', { body: {}, timeoutMs: 30_000 })
  }

  throw usageError(`Unknown mobile subcommand: "${action}". Expected status|enable|disable|config|pair|devices|rename-device|revoke|tunnel-start|tunnel-stop|tunnel-probe.`)
}
