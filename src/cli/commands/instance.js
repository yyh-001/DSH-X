/**
 * `dshx instance`：实例（Environment）及其插件、MCP 服务器、技能控制面。
 * 风险写操作（profile 插件 / MCP 变更）前自动尝试静默快照，返回 rollbackCommand。
 */
import { readFileSync } from 'node:fs'
import { parseEnableDisable, requirePositional } from '../args.js'
import { usageError } from '../errors.js'
import { resolveInstance } from '../resolvers.js'

async function resolveProfileName(client, flags) {
  const explicit = flags.string('profile')
  if (explicit) return explicit
  const state = await client.get('/api/state').catch(() => null)
  return state?.profile || 'web'
}

async function runInstancePlugin(client, sub, args, flags, globalOpts = {}) {
  const action = sub || 'list'
  const instanceRef = flags.string('instance')

  if (action === 'list') {
    if (instanceRef) {
      const { instance } = await resolveInstance(client, instanceRef, { includeIcons: Boolean(globalOpts.full) })
      return { instanceId: instance.id, instanceName: instance.name, plugins: instance.plugins || [] }
    }
    const profile = await resolveProfileName(client, flags)
    const query = globalOpts.full ? { profile } : { profile, icons: '0' }
    const res = await client.get('/api/plugins', { query })
    return {
      profile: res?.profile || profile,
      plugins: Array.isArray(res?.plugins) ? res.plugins : [],
      packs: Array.isArray(res?.packs) ? res.packs : [],
      autoFix: res?.autoFix || null,
      recovery: res?.recovery || null,
    }
  }

  if (action === 'add') {
    const spec = requirePositional(args, 0, 'spec', 'Pass an npm package, GitHub owner/repo, or absolute local path.')
    if (instanceRef) {
      const { instance } = await resolveInstance(client, instanceRef)
      const res = await client.post('/api/environments/plugins/add', { id: instance.id, spec })
      return { ok: true, scope: 'instance', instanceId: instance.id, plugin: res?.plugin || { spec }, resolved: res?.resolved || null }
    }
    const profile = await resolveProfileName(client, flags)
    const backup = await client.tryProfileBackup(profile)
    const res = await client.post('/api/plugins/add', { profile, spec })
    return {
      ok: true,
      scope: 'profile',
      profile: res?.profile || profile,
      name: res?.name || '',
      spec: res?.spec || spec,
      ...(backup ? { backup } : {}),
    }
  }

  if (action === 'remove') {
    const name = requirePositional(args, 0, 'name')
    if (instanceRef) {
      const { instance } = await resolveInstance(client, instanceRef)
      await client.post('/api/environments/plugins/remove', { id: instance.id, name })
      return { ok: true, scope: 'instance', instanceId: instance.id, removed: name }
    }
    const profile = await resolveProfileName(client, flags)
    const backup = await client.tryProfileBackup(profile)
    await client.post('/api/plugins/remove', { profile, name })
    return { ok: true, scope: 'profile', profile, removed: name, ...(backup ? { backup } : {}) }
  }

  if (action === 'toggle') {
    const name = requirePositional(args, 0, 'name')
    const enabled = parseEnableDisable(flags, { required: true })
    if (instanceRef) {
      const { instance } = await resolveInstance(client, instanceRef)
      const res = await client.post('/api/environments/plugins/toggle', { id: instance.id, name, enabled })
      return { ok: true, scope: 'instance', instanceId: instance.id, name, enabled: Boolean(res?.enabled ?? enabled) }
    }
    const profile = await resolveProfileName(client, flags)
    const backup = await client.tryProfileBackup(profile)
    const res = await client.post('/api/plugins/toggle', { profile, name, enabled })
    return {
      ok: true,
      scope: 'profile',
      profile: res?.profile || profile,
      name,
      enabled,
      changed: Boolean(res?.changed),
      ...(backup ? { backup } : {}),
    }
  }

  if (action === 'updates') {
    if (instanceRef) {
      const { instance } = await resolveInstance(client, instanceRef)
      return await client.post('/api/environments/plugins/updates', { id: instance.id })
    }
    const profile = await resolveProfileName(client, flags)
    return await client.get('/api/plugins/updates', {
      query: { profile, ...(flags.bool('refresh', false) ? { refresh: '1' } : {}) },
    })
  }

  if (action === 'update') {
    const all = flags.bool('all', false)
    const name = args[0] || ''
    if (!all && !name) throw usageError('Pass a plugin <name> or --all.')
    if (flags.has('version') && (!instanceRef || all)) throw usageError('--version requires one plugin name and --instance.')
    if (instanceRef) {
      const { instance } = await resolveInstance(client, instanceRef)
      const res = flags.has('version')
        ? await client.post('/api/environments/plugins/version', { id: instance.id, name, version: flags.string('version') })
        : await client.post('/api/environments/plugins/upgrade', { id: instance.id, ...(all ? {} : { name }) })
      return { ok: true, scope: 'instance', instanceId: instance.id, upgraded: res?.upgraded || [], failed: res?.failed || [], skipped: res?.skipped || [] }
    }
    const profile = await resolveProfileName(client, flags)
    const backup = await client.tryProfileBackup(profile)
    const res = await client.post('/api/plugins/update', all ? { profile, all: true } : { profile, name })
    return {
      ok: true,
      scope: 'profile',
      profile: res?.profile || profile,
      ...(all ? { done: res?.done || [], failed: res?.failed || [] } : { name: res?.name || name, changed: Boolean(res?.changed), to: res?.to || '' }),
      ...(backup ? { backup } : {}),
    }
  }

  if (action === 'check-compat') {
    const version = flags.string('version')
    if (!version) throw usageError('`dshx instance plugin check-compat` requires --version <dshVersion>.')
    const profile = await resolveProfileName(client, flags)
    return await client.post('/api/plugins/check-compatibility', { version, profile })
  }

  throw usageError(`Unknown plugin subcommand: "${action}". Expected list|add|remove|toggle|update|updates|check-compat.`)
}

async function runInstanceMcp(client, sub, args, flags) {
  const action = sub || 'list'
  const profile = await resolveProfileName(client, flags)

  if (action === 'list') {
    return await client.get('/api/mcp', { query: { profile } })
  }

  if (action === 'save') {
    const jsonPatch = flags.json('json', null)
    const body = jsonPatch && typeof jsonPatch === 'object' ? { ...jsonPatch } : {}
    if (flags.has('name')) body.serverName = flags.string('name')
    if (flags.has('transport')) body.transport = flags.string('transport')
    if (flags.has('command')) body.command = flags.string('command')
    if (flags.has('command-line')) body.commandLine = flags.string('command-line')
    if (flags.has('url')) body.url = flags.string('url')
    if (flags.has('cwd')) body.cwd = flags.string('cwd')
    if (flags.has('arg')) body.args = flags.all('arg').map(String)
    else if (flags.has('args')) body.args = flags.string('args').split(/\s+/).filter(Boolean)
    const envRec = flags.kvRecord('env')
    if (envRec) body.env = envRec
    const headerRec = flags.kvRecord('header')
    if (headerRec) body.headers = headerRec
    if (flags.has('timeout-ms')) body.toolCallTimeoutMs = flags.int('timeout-ms', undefined, { min: 1 })
    if (flags.has('fail-on-startup-error')) body.failOnStartupError = flags.bool('fail-on-startup-error')
    if (!body.serverName) throw usageError('`dshx instance mcp save` requires --name <serverName> (or --json with serverName).')
    body.profile = profile

    const backup = await client.tryProfileBackup(profile)
    const res = await client.post('/api/mcp/save', body)
    return {
      ok: true,
      profile: res?.profile || profile,
      serverName: body.serverName,
      warnings: res?.warnings || [],
      repaired: Boolean(res?.repaired),
      servers: Array.isArray(res?.servers) ? res.servers : [],
      ...(backup ? { backup } : {}),
    }
  }

  if (action === 'toggle') {
    const serverName = requirePositional(args, 0, 'serverName')
    const enabled = parseEnableDisable(flags, { required: true })
    const backup = await client.tryProfileBackup(profile)
    const res = await client.post('/api/mcp/toggle', {
      profile,
      serverName,
      enabled,
      ...(flags.has('id') ? { id: flags.string('id') } : {}),
    })
    return {
      ok: true,
      profile: res?.profile || profile,
      serverName,
      enabled,
      changed: Boolean(res?.changed),
      ...(backup ? { backup } : {}),
    }
  }

  if (action === 'remove') {
    const serverName = requirePositional(args, 0, 'serverName')
    const backup = await client.tryProfileBackup(profile)
    const res = await client.post('/api/mcp/remove', {
      profile,
      serverName,
      ...(flags.has('id') ? { id: flags.string('id') } : {}),
    })
    return {
      ok: true,
      profile: res?.profile || profile,
      removed: serverName,
      remaining: Array.isArray(res?.servers) ? res.servers.length : 0,
      ...(backup ? { backup } : {}),
    }
  }

  if (action === 'probe') {
    const serverNames = args.filter(Boolean)
    const timeoutMs = flags.int('timeout-ms', undefined, { min: 500, max: 120_000 })
    const res = await client.post('/api/mcp/probe', {
      profile,
      ...(serverNames.length ? { serverNames } : {}),
      ...(timeoutMs ? { timeoutMs } : {}),
    })
    return { ok: true, profile, results: Array.isArray(res?.results) ? res.results : [] }
  }

  throw usageError(`Unknown mcp subcommand: "${action}". Expected list|save|toggle|remove|probe.`)
}

async function runInstanceSkill(client, sub, args, flags) {
  const action = sub || 'list'
  const profile = await resolveProfileName(client, flags)

  if (action === 'list') {
    return await client.get('/api/skills', { query: { profile } })
  }

  if (action === 'detail') {
    const relPath = requirePositional(args, 0, 'relPath')
    const root = flags.string('root', 'dsh')
    return await client.get('/api/skills/detail', { query: { profile, root, path: relPath } })
  }

  if (action === 'create') {
    const name = flags.string('name')
    const description = flags.string('description')
    let content = flags.string('content')
    if (!content && flags.has('file')) {
      content = readFileSync(flags.string('file'), 'utf8')
    }
    if (!name || !description || !content) {
      throw usageError('`dshx instance skill create` requires --name, --description, and --content (or --file).')
    }
    const root = flags.string('root', 'dsh')
    const res = await client.post('/api/skills/create', { profile, root, name, description, content })
    return { ok: true, profile, root, relPath: res?.relPath || `${name}/SKILL.md` }
  }

  if (action === 'toggle') {
    const relPath = requirePositional(args, 0, 'relPath')
    const enabled = parseEnableDisable(flags, { required: true })
    const root = flags.string('root', 'dsh')
    await client.post('/api/skills/toggle', { profile, root, path: relPath, enabled })
    return { ok: true, profile, root, path: relPath, enabled }
  }

  if (action === 'install') {
    const source = flags.string('source')
    if (!source) throw usageError('`dshx instance skill install` requires --source <owner/repo|url|path>.')
    const root = flags.string('root', 'dsh')
    const skillId = flags.string('skill-id')
    if (skillId) {
      const res = await client.post('/api/skills/market-install', {
        profile,
        root,
        source,
        skillId,
        ...(flags.has('ref') ? { ref: flags.string('ref') } : {}),
      })
      return { ok: true, profile, root, installed: res?.installed || [skillId] }
    }
    const preview = await client.post('/api/skills/preview', {
      source,
      ...(flags.has('ref') ? { ref: flags.string('ref') } : {}),
    })
    const ids = (Array.isArray(preview?.skills) ? preview.skills : []).map((s) => s.id)
    const res = await client.post('/api/skills/install', {
      profile,
      root,
      token: preview.token,
      selected: ids,
    })
    return { ok: true, profile, root, installed: res?.installed || ids }
  }

  if (action === 'delete') {
    const relPath = requirePositional(args, 0, 'relPath')
    const root = flags.string('root', 'dsh')
    const res = await client.post('/api/skills/delete', { profile, root, path: relPath })
    return { ok: true, profile, root, deleted: relPath, linked: Boolean(res?.linked) }
  }

  if (action === 'local') {
    const enabled = parseEnableDisable(flags, { required: true })
    await client.post('/api/skills/local', { profile, enabled })
    return { ok: true, profile, localSkillsEnabled: enabled }
  }

  throw usageError(`Unknown skill subcommand: "${action}". Expected list|detail|create|toggle|install|delete|local.`)
}

export async function runInstance(client, sub, args, flags, globalOpts = {}) {
  const action = sub || 'list'

  if (action === 'plugin' || action === 'plugins') {
    return await runInstancePlugin(client, args[0], args.slice(1), flags, globalOpts)
  }
  if (action === 'mcp') {
    return await runInstanceMcp(client, args[0], args.slice(1), flags)
  }
  if (action === 'skill' || action === 'skills') {
    return await runInstanceSkill(client, args[0], args.slice(1), flags)
  }

  if (action === 'list') {
    const data = await client.get('/api/environments', { query: globalOpts.full ? {} : { icons: '0' } })
    const list = Array.isArray(data?.environments) ? data.environments : []
    if (globalOpts.full) return data
    return {
      instances: list.map((env) => ({
        id: env.id,
        name: env.name,
        dshVersion: env.dshVersion || 'auto',
        updateChannel: env.updateChannel || 'official',
        pluginCount: Array.isArray(env.plugins) ? env.plugins.filter((p) => !p.official).length : 0,
        following: Boolean(env.following),
        usedByCount: Array.isArray(env.usedBy) ? env.usedBy.length : 0,
      })),
    }
  }

  if (action === 'get') {
    const target = requirePositional(args, 0, 'id|name')
    const { instance } = await resolveInstance(client, target, {
      commandPrefix: 'dshx instance get',
      includeIcons: Boolean(globalOpts.full),
    })
    return { instance }
  }

  if (action === 'create') {
    const name = flags.string('name')
    if (!name) throw usageError('`dshx instance create` requires --name <name>.')
    const body = { name }
    if (flags.has('dsh-version')) body.dshVersion = flags.string('dsh-version')
    if (flags.has('channel')) body.updateChannel = flags.string('channel')
    if (flags.has('from')) {
      const { instance } = await resolveInstance(client, flags.string('from'))
      body.from = instance.id
    }
    const res = await client.post('/api/environments/create', body)
    return { ok: true, instance: res?.environment || null }
  }

  if (action === 'update') {
    const target = requirePositional(args, 0, 'id|name')
    const { instance } = await resolveInstance(client, target, { commandPrefix: 'dshx instance update' })
    const body = { id: instance.id }
    if (flags.has('name')) body.name = flags.string('name')
    if (flags.has('dsh-version')) body.dshVersion = flags.string('dsh-version')
    if (flags.has('channel')) body.updateChannel = flags.string('channel')
    const res = await client.post('/api/environments/update', body)
    return { ok: true, instance: res?.environment || null }
  }

  if (action === 'remove') {
    const target = requirePositional(args, 0, 'id|name')
    const { instance } = await resolveInstance(client, target, { commandPrefix: 'dshx instance remove' })
    await client.post('/api/environments/remove', {
      id: instance.id,
      removeProfile: flags.bool('remove-profile', false),
    })
    return { ok: true, removed: { id: instance.id, name: instance.name } }
  }

  if (action === 'export') {
    const target = requirePositional(args, 0, 'id|name')
    const outPath = flags.string('out')
    if (!outPath) throw usageError('`dshx instance export` requires --out <path>.')
    const { instance } = await resolveInstance(client, target, { commandPrefix: 'dshx instance export' })
    const res = await client.post('/api/environments/export', {
      id: instance.id,
      target: flags.string('target', 'file'),
      path: outPath,
      ...(flags.has('name') ? { name: flags.string('name') } : {}),
      ...(flags.bool('include-skills', false) ? { includeSkills: true } : {}),
    })
    return { ok: true, ...res }
  }

  if (action === 'import') {
    const source = flags.string('source')
    const builtin = flags.string('builtin')
    if (!source && !builtin) {
      throw usageError('`dshx instance import` requires --source <path|owner/repo> or --builtin <name>.')
    }
    const inspect = await client.post('/api/environments/import/inspect', builtin ? { builtin } : { source })
    if (!inspect?.ok && Array.isArray(inspect?.errors) && inspect.errors.length) {
      throw usageError(`Import inspect failed: ${inspect.errors.join('; ')}`)
    }
    const imported = await client.post('/api/environments/import', {
      token: inspect.token,
      ...(flags.has('name') ? { name: flags.string('name') } : {}),
      ...(flags.bool('include-skills', false) ? { includeSkills: true } : {}),
    })
    return {
      ok: true,
      instance: imported?.environment || null,
      warnings: [...(inspect?.warnings || []), ...(imported?.warnings || [])],
    }
  }

  throw usageError(`Unknown instance subcommand: "${action}". Expected list|get|create|update|remove|export|import|plugin|mcp|skill.`)
}
