/**
 * DSH-X 应用市场配方（app.json）与清单（registry.json）的校验、检索与拉取客户端。
 *
 * 拉取策略与 `src/curated-plugins.js` 保持一致（轻量化、离线可用、零第三方依赖）：
 * 内存 TTL 缓存 → 远端 URL（GitHub raw 自动展开镜像链，走 netFetch 继承代理）
 * → 磁盘缓存 → 主仓库内置兜底 JSON（打包态在核心根 app-market.json，源码态在 docs/app-market.json）。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { curatedUrlCandidates } from './curated-plugins.js'
import { isValidGithubOwner, isValidGithubRepo, isValidNpmPackageName } from './plugins.js'
import { netFetch } from './proxy.js'
import { DEFAULT_UPDATE_SOURCE, LAUNCH_ICONS } from './settings.js'
import { isExactVersion, isVersionRange } from './version.js'

export const APP_MARKET_SCHEMA_VERSION = 1
export const APP_MARKET_URL = 'https://raw.githubusercontent.com/yyh-001/DSH-X/Staging/docs/app-market.json'
export const MAX_APP_JSON_BYTES = 256 * 1024
export const MAX_REGISTRY_BYTES = 2 * 1024 * 1024
export const MAX_APP_PLUGINS = 30
export const MAX_APP_TAGS = 8

export const APP_ID_RE = /^[a-z0-9][a-z0-9-]{1,47}$/
export const APP_VERSION_RE = /^[0-9A-Za-z._+-]{1,24}$/
const OFFICIAL_PACKAGE_RE = /^@deepseek-ai\//
const LUCIDE_ICON_RE = /^lucide-[a-z0-9-]+$/i
const LOCKED_GITHUB_SPEC_RE = /^github:([^/#\s]+)\/([^/#\s]+)#([0-9a-f]{40})(?:&path:\/([A-Za-z0-9._/-]+))?$/
const LOCAL_OR_REMOTE_UNSAFE_RE = /^(?:file:|link:|portal:|workspace:|https?:|git\+|git:|ssh:|git@|\.{0,2}\/|[A-Za-z]:[\\/])/i
const REPO_SLUG_RE = /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,37}[A-Za-z0-9])?\/[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/

const DEFAULT_TTL_MS = 15 * 60 * 1000
const FETCH_TIMEOUT_MS = 8_000

const HERE = dirname(fileURLToPath(import.meta.url))
// 打包进 dsh-x-core 时 app-market.json 位于核心根；源码态直接读 docs/app-market.json。
const BUILTIN_FALLBACK_FILES = [
  join(HERE, 'app-market.json'),
  join(HERE, '..', 'docs', 'app-market.json'),
]

export const DEFAULT_APP_CATEGORIES = Object.freeze([
  { id: 'agents', zh: '多智能体与 Bot', en: 'Agents & Bots', icon: 'lucide-sparkles' },
  { id: 'design', zh: 'UI 与产品设计', en: 'Design', icon: 'lucide-image' },
  { id: 'creative', zh: '3D 与创意生成', en: '3D & Creative', icon: 'lucide-box' },
  { id: 'coding', zh: '编程工作流', en: 'Coding Workflows', icon: 'lucide-code-xml' },
  { id: 'productivity', zh: '效率与工具', en: 'Productivity', icon: 'lucide-rocket' },
  { id: 'tools', zh: '其他工具', en: 'Tools', icon: 'lucide-wrench' },
])

function cleanText(value, maxLen = 240) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, maxLen)
}

/** 读取单语或 `{ zh, en }` 双语文本；缺失时优雅回退另一语言。 */
export function pickAppText(value, lang = 'zh') {
  if (typeof value === 'string') return value.trim()
  if (!value || typeof value !== 'object' || Array.isArray(value)) return ''
  const order = lang === 'en' ? ['en', 'en-US', 'zh', 'zh-CN'] : ['zh', 'zh-CN', 'en', 'en-US']
  for (const key of order) {
    if (typeof value[key] === 'string' && value[key].trim()) return value[key].trim()
  }
  for (const item of Object.values(value)) {
    if (typeof item === 'string' && item.trim()) return item.trim()
  }
  return ''
}

function normalizeLocalized(value, maxLen) {
  if (typeof value === 'string') {
    const text = cleanText(value, maxLen)
    return text ? { zh: text, en: text } : null
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const zh = cleanText(value.zh || value['zh-CN'] || '', maxLen)
  const en = cleanText(value.en || value['en-US'] || '', maxLen)
  if (!zh && !en) return null
  return { zh: zh || en, en: en || zh }
}

function safeHttpsUrl(value, { allowHttp = false } = {}) {
  const text = String(value ?? '').trim()
  if (!text) return ''
  if (text.length > 512 || /[\s\x00-\x1f\x7f]/.test(text)) return null
  try {
    const parsed = new URL(text)
    const allowed = allowHttp ? (parsed.protocol === 'https:' || parsed.protocol === 'http:') : parsed.protocol === 'https:'
    if (!allowed || parsed.username || parsed.password || parsed.hash) return null
    return parsed.href
  } catch {
    return null
  }
}

/** 校验插件版本坐标是否已锁定（精确 npm 版本或 40 位 commit 的 github 坐标）。 */
export function isLockedPluginSpec(spec) {
  const value = String(spec ?? '').trim()
  if (!value || value.length > 256 || /[\s\x00-\x1f\x7f]/.test(value)) {
    return { ok: false, kind: '', reason: '插件版本坐标不能为空或含非法字符' }
  }
  if (LOCAL_OR_REMOTE_UNSAFE_RE.test(value)) {
    return { ok: false, kind: '', reason: `禁止使用本机路径或未受控远端坐标：${value}` }
  }
  if (isExactVersion(value)) {
    return { ok: true, kind: 'npm', version: value }
  }
  const gh = LOCKED_GITHUB_SPEC_RE.exec(value)
  if (gh) {
    const [, owner, repo, commit, subPath = ''] = gh
    if (!isValidGithubOwner(owner) || !isValidGithubRepo(repo)) {
      return { ok: false, kind: '', reason: `GitHub 仓库坐标不合法：${value}` }
    }
    if (subPath && (subPath.includes('..') || subPath.includes('//'))) {
      return { ok: false, kind: '', reason: `GitHub 子路径不合法：${value}` }
    }
    return { ok: true, kind: 'github', owner, repo, commit, subPath }
  }
  if (value.startsWith('github:')) {
    return { ok: false, kind: '', reason: `GitHub 依赖必须锁定 40 位完整 commit 哈希：${value}` }
  }
  return { ok: false, kind: '', reason: `插件依赖必须锁定精确版本号（不能使用范围或标签）：${value}` }
}

/** 将应用配方图标安全映射到启动项 `safeLaunchIcon` 可接受的内置图标名。 */
export function mapAppIconToLaunchIcon(icon) {
  const raw = String(icon ?? '').trim().toLowerCase()
  if (LAUNCH_ICONS.includes(raw)) return raw
  const lucide = raw.startsWith('lucide-') ? raw.slice(7) : raw
  if (['code-xml', 'code', 'terminal'].includes(lucide)) return lucide === 'terminal' ? 'terminal' : 'code'
  if (['globe', 'server', 'external-link'].includes(lucide)) return 'globe'
  if (['folder', 'folder-code', 'folder-plus', 'file-archive', 'box', 'package'].includes(lucide)) return 'folder'
  if (['rocket', 'zap'].includes(lucide)) return 'rocket'
  if (['sparkles', 'image', 'star', 'sun'].includes(lucide)) return 'sparkles'
  return 'sparkles'
}

export function slugifyAppId(value, fallback = 'custom-app') {
  const slug = String(value ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  if (slug.length >= 2 && APP_ID_RE.test(slug)) return slug
  return fallback
}

/**
 * 校验并规范化单份 `app.json` 配方。
 * 不抛异常，返回 `{ ok, app, errors, warnings, risks }` 供安装预检、导入审核与 CI 脚本共用。
 */
export function validateAppRecipe(raw, { allowMissingId = false, categoryIds = null } = {}) {
  const errors = []
  const warnings = []
  const risks = []

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, app: null, errors: ['配方必须是有效的 JSON 对象'], warnings, risks }
  }

  const schemaVersion = Number(raw.schemaVersion)
  if (!Number.isInteger(schemaVersion) || schemaVersion < 1) {
    errors.push('缺少有效的 schemaVersion（应为 1）')
  } else if (schemaVersion > APP_MARKET_SCHEMA_VERSION) {
    errors.push(`配方版本（schemaVersion=${schemaVersion}）高于当前 DSH-X 支持的版本（${APP_MARKET_SCHEMA_VERSION}），请先更新 DSH-X`)
  }

  const name = normalizeLocalized(raw.name, 32)
  if (!name) errors.push('缺少应用名称 name（1-32 字符）')

  let id = cleanText(raw.id, 48).toLowerCase()
  if (!id && allowMissingId && name) {
    id = slugifyAppId(name.en || name.zh)
    warnings.push(`配方未填写 id，已自动生成：${id}`)
  }
  if (!APP_ID_RE.test(id)) {
    errors.push(`应用 id 不合法（需 2-48 位小写字母、数字或连字符）：${id || '（空）'}`)
  }

  const version = cleanText(raw.version || '1.0.0', 24)
  if (!APP_VERSION_RE.test(version)) {
    errors.push(`配方版本号不合法：${version || '（空）'}`)
  }

  const summary = normalizeLocalized(raw.summary, 140)
  if (!summary) errors.push('缺少一句话简介 summary')

  const description = raw.description ? normalizeLocalized(raw.description, 1000) : null

  const validCats = categoryIds instanceof Set && categoryIds.size
    ? categoryIds
    : new Set(DEFAULT_APP_CATEGORIES.map((item) => item.id))
  const rawCategory = cleanText(raw.category || 'tools', 32).toLowerCase()
  const category = validCats.has(rawCategory) ? rawCategory : (allowMissingId ? 'tools' : '')
  if (!category) errors.push(`未知分类 category：${rawCategory}`)

  let icon = 'lucide-sparkles'
  if (raw.icon !== undefined && raw.icon !== '') {
    const iconText = cleanText(raw.icon, 256)
    if (LUCIDE_ICON_RE.test(iconText) || LAUNCH_ICONS.includes(iconText)) {
      icon = iconText
    } else {
      const url = safeHttpsUrl(iconText)
      if (url) icon = url
      else errors.push(`图标格式不支持（仅允许 lucide-* 名称或 https:// 图标链接）：${iconText.slice(0, 64)}`)
    }
  }

  const author = cleanText(raw.author, 64)
  const homepage = raw.homepage ? safeHttpsUrl(raw.homepage) : ''
  if (raw.homepage && homepage === null) errors.push('homepage 必须是无账号密码、无片段的 https:// 地址')

  let repository = ''
  if (raw.repository) {
    const repoText = cleanText(raw.repository, 200)
    if (REPO_SLUG_RE.test(repoText)) {
      repository = repoText
    } else {
      const repoUrl = safeHttpsUrl(repoText)
      const ghMatch = repoUrl ? /^https:\/\/github\.com\/([^/]+\/[^/]+?)(?:\.git)?\/?$/i.exec(repoUrl) : null
      if (ghMatch && REPO_SLUG_RE.test(ghMatch[1])) repository = ghMatch[1]
      else errors.push(`repository 需填写 owner/repo 或 GitHub 仓库链接：${repoText}`)
    }
  }

  const dshVersion = cleanText(raw.dshVersion, 64)
  if (!dshVersion) {
    errors.push('缺少兼容 DSH 版本要求 dshVersion（如 >=0.2.0-0）')
  } else if (!isExactVersion(dshVersion) && !isVersionRange(dshVersion)) {
    errors.push(`兼容 DSH 版本写法不合法：${dshVersion}`)
  }

  const profileTemplate = raw.profileTemplate === 'headless' ? 'headless' : 'web'
  if (raw.profileTemplate !== undefined && raw.profileTemplate !== 'web' && raw.profileTemplate !== 'headless') {
    errors.push(`profileTemplate 仅支持 web 或 headless：${String(raw.profileTemplate)}`)
  }

  const rawPlugins = Array.isArray(raw.plugins) ? raw.plugins : null
  const plugins = []
  const seenPlugins = new Set()
  if (!rawPlugins || !rawPlugins.length) {
    errors.push('plugins 必须是非空数组（至少包含 1 个插件）')
  } else if (rawPlugins.length > MAX_APP_PLUGINS) {
    errors.push(`单个应用最多声明 ${MAX_APP_PLUGINS} 个插件`)
  } else {
    for (const item of rawPlugins) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        errors.push('plugins 中的条目必须是对象')
        continue
      }
      const pkgName = typeof item.name === 'string' ? item.name.trim() : ''
      if (!isValidNpmPackageName(pkgName)) {
        errors.push(`插件名不符合 npm 包名规范：${pkgName || '（空）'}`)
        continue
      }
      if (OFFICIAL_PACKAGE_RE.test(pkgName)) {
        errors.push(`配方不得包含官方组件（随 DSH 内核自动提供）：${pkgName}`)
        continue
      }
      if (seenPlugins.has(pkgName)) {
        errors.push(`plugins 中存在重复插件：${pkgName}`)
        continue
      }
      const specText = typeof item.spec === 'string' ? item.spec.trim() : ''
      const locked = isLockedPluginSpec(specText)
      if (!locked.ok) {
        errors.push(`${pkgName}：${locked.reason}`)
        continue
      }
      seenPlugins.add(pkgName)
      if (locked.kind === 'github') {
        risks.push(`插件 ${pkgName} 来自 GitHub 仓库（${locked.owner}/${locked.repo}@${locked.commit.slice(0, 7)}），非 npm 官方源`)
      }
      plugins.push({
        name: pkgName,
        spec: specText,
        bundle: item.bundle !== false,
        sourceType: locked.kind,
      })
    }
  }

  // requirements 仅作为只读提示：绝不承载真实凭据，只允许声明名称与说明。
  const rawReq = raw.requirements && typeof raw.requirements === 'object' && !Array.isArray(raw.requirements)
    ? raw.requirements
    : {}
  const keys = []
  for (const entry of Array.isArray(rawReq.keys) ? rawReq.keys.slice(0, 12) : []) {
    if (!entry || typeof entry !== 'object') continue
    const keyName = cleanText(entry.name, 64)
    const label = cleanText(entry.label, 140)
    if (!keyName && !label) continue
    const url = entry.url ? safeHttpsUrl(entry.url) : ''
    keys.push({
      name: keyName || 'API_KEY',
      label: label || keyName,
      required: entry.required === true,
      ...(url ? { url } : {}),
    })
  }
  const externalApps = (Array.isArray(rawReq.externalApps) ? rawReq.externalApps : [])
    .map((item) => cleanText(item, 120))
    .filter(Boolean)
    .slice(0, 8)
  const notes = rawReq.notes ? normalizeLocalized(rawReq.notes, 480) : null

  const tags = [...new Set(
    (Array.isArray(raw.tags) ? raw.tags : [])
      .map((item) => cleanText(item, 32).toLowerCase())
      .filter(Boolean),
  )].slice(0, MAX_APP_TAGS)

  const prerelease = raw.prerelease === true
  if (prerelease) {
    warnings.push('此应用配方标注为预发布版本，建议留意兼容的 DSH 版本要求')
  }

  const app = errors.length
    ? null
    : {
        schemaVersion: APP_MARKET_SCHEMA_VERSION,
        id,
        version,
        name,
        summary,
        ...(description ? { description } : {}),
        category,
        icon,
        ...(author ? { author } : {}),
        ...(homepage ? { homepage } : {}),
        ...(repository ? { repository } : {}),
        dshVersion,
        profileTemplate,
        ...(prerelease ? { prerelease: true } : {}),
        plugins,
        requirements: {
          keys,
          externalApps,
          ...(notes ? { notes } : {}),
        },
        tags,
      }

  return { ok: errors.length === 0, app, errors, warnings, risks }
}

export function parseAppRecipe(raw, options = {}) {
  const result = validateAppRecipe(raw, options)
  if (!result.ok) throw new Error(result.errors.join('；'))
  return result.app
}

export function parseAppRegistry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('应用市场清单不是有效的 JSON 对象')
  }
  const schemaVersion = Number(raw.schemaVersion)
  if (!Number.isInteger(schemaVersion) || schemaVersion < 1 || schemaVersion > APP_MARKET_SCHEMA_VERSION) {
    throw new Error(`不支持的应用市场清单版本：${String(raw.schemaVersion ?? '')}`)
  }

  const rawCategories = Array.isArray(raw.categories) && raw.categories.length
    ? raw.categories
    : DEFAULT_APP_CATEGORIES
  const categories = []
  const categoryIds = new Set()
  for (const item of rawCategories) {
    if (!item || typeof item !== 'object') continue
    const id = cleanText(item.id, 32).toLowerCase()
    if (!id || categoryIds.has(id)) continue
    const zh = cleanText(item.zh || item.title || id, 48)
    const en = cleanText(item.en || zh, 48)
    const icon = LUCIDE_ICON_RE.test(cleanText(item.icon, 64)) ? cleanText(item.icon, 64) : 'lucide-package'
    categoryIds.add(id)
    categories.push({ id, zh, en, icon })
  }

  const rawApps = Array.isArray(raw.apps) ? raw.apps : null
  if (!rawApps) throw new Error('应用市场清单缺少 apps 数组')

  const apps = []
  const seen = new Set()
  for (const item of rawApps) {
    const validated = validateAppRecipe(item, { categoryIds })
    if (!validated.ok || !validated.app) continue
    if (seen.has(validated.app.id)) continue
    seen.add(validated.app.id)
    apps.push(validated.app)
  }

  return {
    schemaVersion: APP_MARKET_SCHEMA_VERSION,
    updatedAt: cleanText(raw.updatedAt, 40),
    categories,
    apps,
  }
}

export function searchAppRegistry(registry, { category = 'all', q = '', lang = 'zh' } = {}) {
  const terms = String(q || '').trim().toLowerCase().split(/\s+/).filter(Boolean)
  const selected = String(category || 'all').trim().toLowerCase() || 'all'
  const categoryMap = new Map((registry.categories || []).map((cat) => [cat.id, cat]))

  const matchesTerms = (app) => {
    if (!terms.length) return true
    const blob = [
      app.id,
      app.name?.zh, app.name?.en,
      app.summary?.zh, app.summary?.en,
      app.description?.zh, app.description?.en,
      app.author,
      ...(app.tags || []),
      ...(app.plugins || []).map((p) => p.name),
    ].filter(Boolean).join('\n').toLowerCase()
    return terms.every((term) => blob.includes(term))
  }

  const textMatched = (registry.apps || []).filter(matchesTerms)
  const counts = new Map()
  for (const app of textMatched) counts.set(app.category, (counts.get(app.category) || 0) + 1)

  const filtered = selected === 'all'
    ? textMatched
    : textMatched.filter((app) => app.category === selected)

  const apps = filtered.map((app) => {
    const cat = categoryMap.get(app.category)
    return {
      ...app,
      displayName: pickAppText(app.name, lang) || app.id,
      displaySummary: pickAppText(app.summary, lang),
      displayDescription: pickAppText(app.description, lang) || pickAppText(app.summary, lang),
      categoryTitle: cat ? (lang === 'en' ? cat.en : cat.zh) : app.category,
      requirements: {
        ...app.requirements,
        displayNotes: pickAppText(app.requirements?.notes, lang),
      },
    }
  })

  const categories = (registry.categories || []).map((cat) => ({
    id: cat.id,
    title: lang === 'en' ? cat.en : cat.zh,
    zh: cat.zh,
    en: cat.en,
    icon: cat.icon,
    count: counts.get(cat.id) || 0,
  }))

  return {
    updatedAt: registry.updatedAt || '',
    categories,
    apps,
    total: apps.length,
    allCount: textMatched.length,
  }
}

function readRegistryFile(file) {
  if (!file || !existsSync(file)) return null
  try {
    return parseAppRegistry(JSON.parse(readFileSync(file, 'utf8')))
  } catch {
    return null
  }
}

function writeRegistryCache(file, registry) {
  if (!file) return
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify(registry, null, 2))
  } catch {
    // 磁盘缓存写失败不影响本次返回
  }
}

export function readBuiltinAppRegistry(files = BUILTIN_FALLBACK_FILES) {
  for (const file of files) {
    const parsed = readRegistryFile(file)
    if (parsed) return parsed
  }
  return { schemaVersion: APP_MARKET_SCHEMA_VERSION, updatedAt: '', categories: [...DEFAULT_APP_CATEGORIES], apps: [] }
}

/**
 * 构建应用市场客户端：支持「主仓库内置兜底 JSON + 可选远端清单 URL」。
 */
export function createAppMarketClient({
  url = process.env.DSH_X_APP_MARKET_URL || APP_MARKET_URL,
  getUrl = null,
  fetchFn = netFetch,
  getUpdateSource = () => DEFAULT_UPDATE_SOURCE,
  cacheFile = '',
  builtinFiles = BUILTIN_FALLBACK_FILES,
  ttlMs = DEFAULT_TTL_MS,
  timeoutMs = FETCH_TIMEOUT_MS,
  now = () => Date.now(),
} = {}) {
  const memory = new Map()
  const inflight = new Map()

  function resolveUrl(explicit = '') {
    const custom = String(explicit || (typeof getUrl === 'function' ? getUrl() : '') || '').trim()
    return custom || String(url || APP_MARKET_URL).trim()
  }

  async function fetchRemote(targetUrl) {
    const sourceMode = typeof getUpdateSource === 'function' ? getUpdateSource() : DEFAULT_UPDATE_SOURCE
    const candidates = curatedUrlCandidates(targetUrl, sourceMode)
    let lastError = null
    for (const candidate of candidates) {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(new Error('应用市场清单拉取超时')), timeoutMs)
      try {
        const res = await fetchFn(candidate, {
          signal: controller.signal,
          headers: { accept: 'application/json', 'cache-control': 'no-cache' },
        })
        if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText || ''}`.trim())
        const declaredLen = Number(res.headers?.get?.('content-length') || 0)
        if (declaredLen > MAX_REGISTRY_BYTES) throw new Error('应用市场清单体积超出限制')
        const text = await res.text()
        if (Buffer.byteLength(text, 'utf8') > MAX_REGISTRY_BYTES) throw new Error('应用市场清单体积超出限制')
        const parsed = parseAppRegistry(JSON.parse(text))
        const source = candidate === targetUrl ? 'remote' : 'mirror'
        const record = { registry: parsed, source, url: candidate, fetchedAt: now() }
        memory.set(targetUrl, record)
        // 仅当拉取默认源时写磁盘缓存，避免临时自定义 URL 覆盖默认缓存。
        if (targetUrl === url) writeRegistryCache(cacheFile, parsed)
        return record
      } catch (error) {
        lastError = error
      } finally {
        clearTimeout(timer)
      }
    }
    throw lastError || new Error('应用市场清单拉取失败')
  }

  async function load({ refresh = false, customUrl = '' } = {}) {
    const targetUrl = resolveUrl(customUrl)
    const hit = memory.get(targetUrl)
    if (!refresh && hit && (now() - hit.fetchedAt) < ttlMs) {
      return { registry: hit.registry, source: hit.source, url: hit.url, error: '' }
    }
    if (!inflight.has(targetUrl) || refresh) {
      const task = fetchRemote(targetUrl).finally(() => {
        if (inflight.get(targetUrl) === task) inflight.delete(targetUrl)
      })
      inflight.set(targetUrl, task)
    }
    try {
      const record = await inflight.get(targetUrl)
      return { registry: record.registry, source: record.source, url: record.url, error: '' }
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error)
      if (hit) return { registry: hit.registry, source: 'cache', url: targetUrl, error: errMsg }
      if (targetUrl === url) {
        const disk = readRegistryFile(cacheFile)
        if (disk) {
          memory.set(targetUrl, { registry: disk, source: 'cache', url: targetUrl, fetchedAt: 0 })
          return { registry: disk, source: 'cache', url: targetUrl, error: errMsg }
        }
      }
      const builtin = readBuiltinAppRegistry(builtinFiles)
      return { registry: builtin, source: 'builtin', url: targetUrl, error: errMsg }
    }
  }

  return { load, resolveUrl, clear: () => memory.clear() }
}
