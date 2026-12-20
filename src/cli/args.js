/**
 * 零依赖确定性参数解析器：专为 AI 代理调用设计（无交互、严格报错、可重复标志）。
 */
import { usageError } from './errors.js'

const GLOBAL_VALUE_FLAGS = new Set([
  'device',
  'launch',
  'home',
  'url',
  'manager-port',
  'port',
  'token',
  'timeout',
  'limit',
  'tail',
])

const GLOBAL_BOOL_FLAGS = new Set([
  'auto-start',
  'wait',
  'pretty',
  'full',
  'describe',
  'help',
  'offline',
])

const SHORT_MAP = Object.freeze({
  h: 'help',
  v: 'version',
  d: 'device',
  p: 'port',
})

/** 将 argv 拆成位置参数与标志映射（同名标志保留数组，便于 `--env K=V` 等多值参数）。 */
export function parseArgv(argv) {
  const positionals = []
  const rawFlags = new Map()
  let afterDoubleDash = false

  const pushFlag = (name, value) => {
    const list = rawFlags.get(name)
    if (list) list.push(value)
    else rawFlags.set(name, [value])
  }

  for (let i = 0; i < argv.length; i += 1) {
    const token = String(argv[i] ?? '')
    if (afterDoubleDash) {
      positionals.push(token)
      continue
    }
    if (token === '--') {
      afterDoubleDash = true
      continue
    }
    if (token.startsWith('--') && token.length > 2) {
      const body = token.slice(2)
      const eq = body.indexOf('=')
      if (eq > 0) {
        pushFlag(body.slice(0, eq), body.slice(eq + 1))
        continue
      }
      if (body.startsWith('no-') && body.length > 3) {
        const positive = body.slice(3)
        pushFlag(positive, false)
        continue
      }
      const next = argv[i + 1]
      const isVersionInfoFlag = body === 'version' && positionals.length === 0 && (next === undefined || String(next).startsWith('-'))
      const isKnownBool = isVersionInfoFlag
        || GLOBAL_BOOL_FLAGS.has(body)
        || body === 'enable'
        || body === 'disable'
        || body === 'all'
        || body === 'force'
        || body === 'refresh'
        || body === 'clear'
        || body === 'net'
        || body === 'archived'
        || body === 'active'
        || body === 'blank'
        || body === 'orphan'
        || body === 'include-children'
        || body === 'require-archived'
        || body === 'delete-data'
        || body === 'include-skills'
        || body === 'remove-profile'
        || body === 'auto-launch'
        || body === 'ensure-profile'
        || body === 'lan'
        || body === 'tunnel-enabled'
        || body === 'probe'
        || body === 'fail-on-startup-error'
        || body === 'only-live'
      const nextText = next === undefined ? '' : String(next)
      const nextIsValue = next !== undefined && (!nextText.startsWith('-') || nextText === '-' || /^-\d+$/.test(nextText))
      if (!isKnownBool && nextIsValue) {
        pushFlag(body, nextText)
        i += 1
      } else {
        pushFlag(body, true)
      }
      continue
    }
    if (token.startsWith('-') && token.length === 2) {
      const mapped = SHORT_MAP[token.slice(1)]
      if (!mapped) throw usageError(`Unknown short flag: ${token}`)
      if (GLOBAL_VALUE_FLAGS.has(mapped)) {
        const next = argv[i + 1]
        if (next === undefined) throw usageError(`Missing value for ${token}`)
        pushFlag(mapped, String(next))
        i += 1
      } else {
        pushFlag(mapped, true)
      }
      continue
    }
    positionals.push(token)
  }

  const getLast = (name) => {
    const list = rawFlags.get(name)
    return list ? list[list.length - 1] : undefined
  }
  const getAll = (name) => rawFlags.get(name) || []
  const has = (name) => rawFlags.has(name)

  const groupHint = String(positionals[0] || '').trim().toLowerCase()
  const portIsManagerPort = has('manager-port') || (has('port') && ['', 'schema', 'status', 'daemon', 'doctor', 'logs', 'api', 'settings', 'backup', 'repair', 'version', 'instance', 'data', 'task'].includes(groupHint))
  const rawManagerPort = has('manager-port') ? getLast('manager-port') : (portIsManagerPort ? getLast('port') : undefined)

  const globalOpts = {
    device: flagString(getLast('device')),
    launch: flagString(getLast('launch')),
    home: flagString(getLast('home')),
    url: flagString(getLast('url')),
    port: rawManagerPort !== undefined ? parseIntFlag(has('manager-port') ? 'manager-port' : 'port', rawManagerPort, { min: 1, max: 65535 }) : 0,
    token: flagString(getLast('token')),
    timeoutMs: has('timeout') ? parseIntFlag('timeout', getLast('timeout'), { min: 500, max: 600_000 }) : 15_000,
    noAutoStart: getLast('auto-start') === false,
    wait: getLast('wait') !== false,
    pretty: getLast('pretty') === true,
    full: getLast('full') === true,
    describe: getLast('describe') === true,
    help: getLast('help') === true,
    version: getLast('version') === true,
    offline: getLast('offline') === true,
    limit: has('limit') ? parseIntFlag('limit', getLast('limit'), { min: 1, max: 10_000 }) : 0,
    tail: has('tail') ? parseIntFlag('tail', getLast('tail'), { min: 1, max: 10_000 }) : 0,
  }

  return {
    positionals,
    globalOpts,
    flags: {
      has,
      get: getLast,
      all: getAll,
      string: (name, fallback = '') => {
        const val = getLast(name)
        if (val === undefined || val === false) return fallback
        if (val === true) throw usageError(`Flag --${name} requires a value`)
        return String(val)
      },
      bool: (name, fallback = undefined) => {
        const val = getLast(name)
        if (val === undefined) return fallback
        if (typeof val === 'boolean') return val
        const text = String(val).trim().toLowerCase()
        if (['1', 'true', 'yes', 'on'].includes(text)) return true
        if (['0', 'false', 'no', 'off'].includes(text)) return false
        throw usageError(`Flag --${name} expects a boolean, got "${val}"`)
      },
      int: (name, fallback = undefined, bounds = {}) => {
        const val = getLast(name)
        if (val === undefined) return fallback
        return parseIntFlag(name, val, bounds)
      },
      json: (name, fallback = undefined) => {
        const val = getLast(name)
        if (val === undefined) return fallback
        if (typeof val !== 'string') throw usageError(`Flag --${name} requires a JSON string`)
        try {
          return JSON.parse(val)
        } catch (error) {
          throw usageError(`Invalid JSON for --${name}: ${error instanceof Error ? error.message : String(error)}`)
        }
      },
      kvRecord: (name) => parseKeyValueList(getAll(name), name),
    },
  }
}

function flagString(value) {
  if (value === undefined || value === false) return ''
  if (value === true) throw usageError('Expected string value for flag')
  return String(value).trim()
}

export function parseIntFlag(name, value, { min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER } = {}) {
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw usageError(`Flag --${name} must be an integer between ${min} and ${max}, got "${value}"`)
  }
  return parsed
}

export function parseKeyValueList(entries, flagName) {
  const out = {}
  let count = 0
  for (const item of entries) {
    if (typeof item !== 'string') throw usageError(`Flag --${flagName} expects KEY=VALUE`)
    const eq = item.indexOf('=')
    if (eq <= 0) throw usageError(`Flag --${flagName} expects KEY=VALUE, got "${item}"`)
    out[item.slice(0, eq)] = item.slice(eq + 1)
    count += 1
  }
  return count ? out : undefined
}

export function requirePositional(args, index, label, hint = '') {
  const value = args[index]
  if (typeof value !== 'string' || !value.trim()) {
    throw usageError(`Missing required argument <${label}>`, hint ? { hint } : {})
  }
  return value.trim()
}

export function parseEnableDisable(flags, { required = true, defaultValue = true } = {}) {
  const hasEnable = flags.has('enable')
  const hasDisable = flags.has('disable')
  const hasEnabled = flags.has('enabled')
  if (hasEnable && hasDisable) throw usageError('Cannot specify both --enable and --disable')
  if (hasEnable) return true
  if (hasDisable) return false
  if (hasEnabled) return flags.bool('enabled', defaultValue)
  if (required) throw usageError('Specify --enable or --disable')
  return defaultValue
}
