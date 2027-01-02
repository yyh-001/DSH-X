/**
 * 同步配置纯校验与展示路径辅助（零重型依赖）。
 * 从 sync.js 拆出供 settings.js 与 server.js 冷启动阶段复用，避免启动时静态加载 86 KB sync.js / zipfile.js。
 */
import { isAbsolute } from 'node:path'

export const SYNC_NAMESPACE = 'dsh-x/v1'
export const STORE_TYPES = ['s3', 'webdav', 'folder', 'zip']

export const SYNC_SCOPES = [
  { id: 'sessions', label: '会话记录', hint: '每个项目的聊天记录（session.jsonl.zstd）' },
  { id: 'attachments', label: '附件', hint: '对话里贴的图片和文件' },
  { id: 'plugins', label: '插件与配置', hint: '当前配置的插件清单、补丁层（拉下来后自动重装依赖）' },
  { id: 'skills', label: '技能', hint: 'dsh 与 agents 两个用户级技能目录' },
  { id: 'memory', label: '记忆', hint: 'dsh 的长期记忆目录' },
]

export const DEFAULT_SCOPE_IDS = ['sessions', 'attachments', 'plugins']
export const CONFLICT_POLICIES = ['skip', 'overwrite', 'duplicate']
export const DEFAULT_POLICY = 'skip'

export function safeStoreType(value) {
  return STORE_TYPES.includes(value) ? value : 's3'
}

export function safeScopeIds(value) {
  const list = Array.isArray(value) ? value : DEFAULT_SCOPE_IDS
  const known = SYNC_SCOPES.map((scope) => scope.id)
  const picked = list.map((id) => String(id)).filter((id) => known.includes(id))
  return [...new Set(picked)]
}

export function safePolicy(value) {
  return CONFLICT_POLICIES.includes(value) ? value : DEFAULT_POLICY
}

export function s3Endpoint(endpoint) {
  const text = String(endpoint ?? '').trim().replace(/\/+$/, '')
  if (!text) return ''
  if (/^https?:\/\//i.test(text)) return text
  return `https://${text}`
}

export function s3DisplayUrl(config = {}) {
  const endpoint = s3Endpoint(config.endpoint)
  if (!endpoint) return ''
  const prefix = String(config.prefix ?? '').trim().replace(/^\/+|\/+$/g, '')
  const base = `${endpoint}/${config.bucket || ''}`
  return prefix ? `${base}/${prefix}` : base
}

export function parseS3Address(value, region = '') {
  const text = String(value ?? '').trim()
  const match = /^s3:\/\/([^/]+)(?:\/(.*))?$/i.exec(text)
  if (!match) return null
  return {
    bucket: match[1],
    prefix: (match[2] || '').replace(/^\/+|\/+$/g, ''),
    endpoint: `https://s3.${String(region || '').trim() || 'us-east-1'}.amazonaws.com`,
  }
}

export function safeS3Config(value) {
  const source = value && typeof value === 'object' ? value : {}
  const region = String(source.region ?? '').trim()
  const raw = String(source.endpoint ?? '').trim()
  const address = parseS3Address(raw, region)
  const bucket = String(address ? address.bucket : source.bucket ?? '').trim()
  const prefix = String(address ? address.prefix : source.prefix ?? '').trim().replace(/^\/+|\/+$/g, '')
  const style = ['auto', 'path', 'virtual'].includes(source.style) ? source.style : 'auto'
  const config = {
    endpoint: address ? address.endpoint : s3Endpoint(raw),
    region: region || 'us-east-1',
    bucket,
    prefix,
    accessKeyId: String(source.accessKeyId ?? '').trim(),
    secretAccessKey: String(source.secretAccessKey ?? '').trim(),
    sessionToken: String(source.sessionToken ?? '').trim(),
    style,
    insecure: source.insecure === true,
  }
  if (bucket && !/^[A-Za-z0-9._-]{1,255}$/.test(bucket)) {
    throw new Error('桶名只能用字母、数字、点、下划线、连字符')
  }
  if (prefix.includes('..')) throw new Error('桶内前缀不能包含 ..')
  if (config.endpoint && !/^https?:\/\/[^\s]+$/i.test(config.endpoint)) {
    throw new Error('存储端点要像 https://s3.us-east-1.amazonaws.com 这样')
  }
  if (config.endpoint && config.endpoint.includes('://') && !URL.canParse(config.endpoint)) {
    throw new Error('存储端点不是个能解析的地址')
  }
  return config
}

export function s3Configured(config = {}) {
  return Boolean(config.endpoint && config.bucket && config.accessKeyId && config.secretAccessKey)
}

export function s3Missing(config = {}) {
  const missing = []
  if (!config.endpoint) missing.push('存储端点')
  if (!config.bucket) missing.push('桶名')
  if (!config.accessKeyId) missing.push('AccessKey')
  if (!config.secretAccessKey) missing.push('SecretKey')
  return missing
}

export function safeFolderConfig(value) {
  const source = value && typeof value === 'object' ? value : {}
  const path = String(source.path ?? '').trim()
  if (path && !isAbsolute(path)) throw new Error('导出目录要填绝对路径（例如 D:\\dsh-backup）')
  return { path }
}

export function folderConfigured(config = {}) {
  return Boolean(config.path)
}

export function folderMissing(config = {}) {
  return config.path ? [] : ['导出目录']
}

export function folderDisplayUrl(config = {}) {
  return String(config.path ?? '')
}

export function safeZipConfig(value) {
  const source = value && typeof value === 'object' ? value : {}
  const path = String(source.path ?? '').trim()
  if (path && !isAbsolute(path)) throw new Error('ZIP 文件要填绝对路径（例如 D:\\dsh-backup.zip）')
  if (path && !/\.zip$/i.test(path)) throw new Error('ZIP 文件要以 .zip 结尾')
  return { path }
}

export function zipConfigured(config = {}) {
  return Boolean(config.path)
}

export function zipMissing(config = {}) {
  return config.path ? [] : ['ZIP 文件']
}

export function zipDisplayUrl(config = {}) {
  return String(config.path ?? '')
}

export function safeWebdavConfig(value) {
  const source = value && typeof value === 'object' ? value : {}
  const config = {
    url: String(source.url ?? '').trim(),
    username: String(source.username ?? '').trim(),
    password: String(source.password ?? '').trim(),
    prefix: String(source.prefix ?? '').trim().replace(/^\/+|\/+$/g, ''),
    insecure: source.insecure === true,
  }
  if (config.prefix.includes('..')) throw new Error('目录前缀不能包含 ..')
  if (config.url) {
    if (!/^https?:\/\/[^\s]+$/i.test(config.url)) {
      throw new Error('WebDAV 地址要像 https://dav.jianguoyun.com/dav/你的目录 这样（带 http/https）')
    }
    if (!URL.canParse(config.url)) throw new Error('WebDAV 地址不是个能解析的地址')
  }
  return config
}

export function webdavConfigured(config = {}) {
  return Boolean(config.url && config.username && config.password)
}

export function webdavMissing(config = {}) {
  const missing = []
  if (!config.url) missing.push('WebDAV 地址')
  if (!config.username) missing.push('用户名')
  if (!config.password) missing.push('密码')
  return missing
}

function decodePathname(pathname) {
  try {
    return decodeURIComponent(String(pathname ?? ''))
  } catch {
    return String(pathname ?? '')
  }
}

export function webdavDisplayUrl(config = {}) {
  if (!config.url) return ''
  let base
  try {
    base = new URL(config.url)
  } catch {
    return config.url
  }
  if (!base.pathname.endsWith('/')) base.pathname += '/'
  const prefix = config.prefix ? `${config.prefix}/` : ''
  return `${base.origin}${decodePathname(base.pathname)}${prefix}${SYNC_NAMESPACE}`
}

export function storeConfigured(config = {}) {
  switch (safeStoreType(config.store)) {
    case 'webdav': return webdavConfigured(config.webdav)
    case 'folder': return folderConfigured(config.folder)
    case 'zip': return zipConfigured(config.zip)
    default: return s3Configured(config.s3)
  }
}

export function storeMissing(config = {}) {
  switch (safeStoreType(config.store)) {
    case 'webdav': return webdavMissing(config.webdav)
    case 'folder': return folderMissing(config.folder)
    case 'zip': return zipMissing(config.zip)
    default: return s3Missing(config.s3)
  }
}

export function storeDisplayUrl(config = {}) {
  switch (safeStoreType(config.store)) {
    case 'webdav': return webdavDisplayUrl(config.webdav || {})
    case 'folder': return folderDisplayUrl(config.folder || {})
    case 'zip': return zipDisplayUrl(config.zip || {})
    default: return s3DisplayUrl(config.s3 || {})
  }
}
