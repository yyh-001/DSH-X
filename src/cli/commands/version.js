/**
 * `dshx version`：DSH 版本列表、远端检查、安装、卸载、体积统计与依赖去重优化（支持 --device）。
 */
import { requirePositional } from '../args.js'
import { usageError } from '../errors.js'

export async function runVersion(client, sub, args, flags) {
  const action = sub || 'list'

  if (action === 'list') {
    const state = await client.get('/api/state')
    return {
      installing: Boolean(state?.installing),
      installed: Array.isArray(state?.installed) ? state.installed : [],
      versions: Array.isArray(state?.versions) ? state.versions : [],
      channelPlans: state?.channelPlans || {},
    }
  }

  if (action === 'check') {
    const refresh = flags.bool('refresh', false)
    return await client.get('/api/versions/check', {
      query: refresh ? { refresh: '1' } : {},
    })
  }

  if (action === 'install') {
    const version = requirePositional(args, 0, 'version', 'Run `dshx version check` to see available DSH versions.')
    await client.post('/api/install', { version }, { timeoutMs: 10 * 60 * 1000 })
    const state = await client.get('/api/state').catch(() => null)
    return {
      ok: true,
      installedVersion: version,
      installed: Array.isArray(state?.installed) ? state.installed : undefined,
    }
  }

  if (action === 'uninstall') {
    const version = requirePositional(args, 0, 'version')
    await client.post('/api/uninstall', { version }, { timeoutMs: 3 * 60 * 1000 })
    return { ok: true, uninstalledVersion: version }
  }

  if (action === 'sizes') {
    return await client.get('/api/versions/sizes', { timeoutMs: 120_000 })
  }

  if (action === 'optimize') {
    const version = requirePositional(args, 0, 'version')
    return await client.post('/api/versions/optimize', { version }, { timeoutMs: 5 * 60 * 1000 })
  }

  throw usageError(`Unknown version subcommand: "${action}". Expected list|check|install|uninstall|sizes|optimize.`)
}
