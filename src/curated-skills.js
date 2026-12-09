/**
 * DSH-X 精选技能清单客户端：从 GitHub 仓库读取 `docs/curated-skills.json`，不在代码里写死推荐列表，
 * 后续只需更新仓库中的 `docs/curated-skills.json` 即可在线热更新精选技能，无需发新版客户端。
 *
 * 拉取顺序与 `curated-plugins.js` 完全一致：
 * 内存缓存（TTL 内）→ GitHub / 多镜像候选链（gh-proxy / ghfast / jsDelivr 按下载源排序逐个回退）
 * → 磁盘缓存（上次成功结果）→ 核心内置/开发工作区兜底（断网首次也能看到精选）。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { curatedUrlCandidates } from './curated-plugins.js'
import { githubAvatarUrl } from './plugin-market.js'
import { netFetch } from './proxy.js'
import { DEFAULT_UPDATE_SOURCE } from './settings.js'
import { BUILTIN_SKILL_SOURCE } from './skills.js'

// 默认分支为 Staging，指向仓库里真实存在的精选技能清单，后续改此 JSON 即可在线热更新
export const CURATED_SKILLS_URL = 'https://raw.githubusercontent.com/yyh-001/DSH-X/Staging/docs/curated-skills.json'

const DEFAULT_TTL_MS = 15 * 60 * 1000
const FETCH_TIMEOUT_MS = 8_000
const MAX_MANIFEST_BYTES = 1024 * 1024
const VALID_TONES = new Set(['blue', 'indigo', 'cyan', 'purple', 'emerald', 'amber', 'pink'])
const SKILL_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i
const REPO_SOURCE_RE = /^[\w.-]+\/[\w.-]+$/
const REF_RE = /^[\w./-]+$/

const HERE = dirname(fileURLToPath(import.meta.url))
const BUNDLED_FALLBACK_MANIFEST = join(HERE, 'curated-skills.json')
const LOCAL_DEV_MANIFEST = fileURLToPath(new URL('../docs/curated-skills.json', import.meta.url))

function cleanText(value, maxLen = 240) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, maxLen)
}

function cleanIcon(value) {
  const text = cleanText(value, 200)
  return /^lucide-[a-z0-9-]+$/i.test(text) ? text : ''
}

function cleanSafeHttpsUrl(value) {
  const text = cleanText(value, 400)
  if (!text) return ''
  try {
    const parsed = new URL(text)
    if (parsed.protocol !== 'https:') return ''
    return parsed.toString()
  } catch {
    return ''
  }
}

function cleanSkillSource(raw) {
  const text = cleanText(raw, 240)
  if (!text) return ''
  if (text === BUILTIN_SKILL_SOURCE) return BUILTIN_SKILL_SOURCE
  if (REPO_SOURCE_RE.test(text)) return text
  const url = cleanSafeHttpsUrl(text)
  if (url && url.startsWith('https://github.com/')) return url
  return ''
}

function cleanRef(raw) {
  const text = cleanText(raw, 80)
  if (!text || text.includes('..') || !REF_RE.test(text)) return ''
  return text
}

export function parseCuratedSkillsManifest(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('精选技能清单格式无效')
  }
  const rawCategories = Array.isArray(raw.categories) ? raw.categories : []
  const categories = []
  const categoryIds = new Set()
  for (const item of rawCategories) {
    if (!item || typeof item !== 'object') continue
    const id = cleanText(item.id, 40)
    if (!id || categoryIds.has(id)) continue
    const zh = cleanText(item.zh || item.title || id, 60)
    const en = cleanText(item.en || zh, 60)
    const tone = VALID_TONES.has(item.tone) ? item.tone : 'blue'
    const icon = cleanIcon(item.icon)
    categoryIds.add(id)
    categories.push({ id, zh, en, tone, ...(icon ? { icon } : {}) })
  }

  const rawSkills = Array.isArray(raw.skills) ? raw.skills : []
  const skills = []
  const seen = new Set()
  for (const item of rawSkills) {
    if (!item || typeof item !== 'object') continue
    const skillId = cleanText(item.skillId || item.name, 64)
    if (!skillId || !SKILL_ID_RE.test(skillId)) continue
    const source = cleanSkillSource(item.source)
    if (!source) continue
    const id = `${source}/${skillId}`
    if (seen.has(id.toLowerCase())) continue
    const category = cleanText(item.category, 40)
    if (!category || (categoryIds.size && !categoryIds.has(category))) continue
    seen.add(id.toLowerCase())

    const builtin = source === BUILTIN_SKILL_SOURCE
    const ref = builtin ? '' : cleanRef(item.ref)
    const stars = Number.isFinite(Number(item.stars)) ? Math.max(0, Math.min(5, Math.round(Number(item.stars)))) : 0
    const icon = cleanIcon(item.icon)
    const titleEn = cleanText(item.titleEn, 120)
    const descriptionEn = cleanText(item.descriptionEn, 320)
    const badge = cleanText(item.badge, 32)
    const badgeEn = cleanText(item.badgeEn, 32)
    const sourceUrl = cleanSafeHttpsUrl(item.sourceUrl) || (REPO_SOURCE_RE.test(source) ? `https://github.com/${source}` : '')
    const pageUrl = cleanSafeHttpsUrl(item.pageUrl) || sourceUrl
    const owner = !builtin && REPO_SOURCE_RE.test(source) ? source.split('/')[0] : ''
    const avatarIcon = owner ? githubAvatarUrl(owner) : ''

    skills.push({
      id,
      skillId,
      name: cleanText(item.name || skillId, 64),
      source,
      ...(ref ? { ref } : {}),
      title: cleanText(item.title || skillId, 120),
      ...(titleEn ? { titleEn } : {}),
      description: cleanText(item.description, 320),
      ...(descriptionEn ? { descriptionEn } : {}),
      category,
      ...(stars ? { stars } : {}),
      ...(icon ? { icon } : (avatarIcon ? { icon: avatarIcon } : {})),
      ...(badge ? { badge } : {}),
      ...(badgeEn ? { badgeEn } : {}),
      isOfficial: Boolean(item.isOfficial || builtin),
      builtin,
      ...(sourceUrl ? { sourceUrl } : {}),
      ...(pageUrl ? { pageUrl } : {}),
    })
  }
  return {
    version: Number(raw.version) || 1,
    updatedAt: cleanText(raw.updatedAt, 40),
    categories,
    skills,
  }
}

function readJsonManifest(file) {
  if (!file || !existsSync(file)) return null
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    return parseCuratedSkillsManifest(raw)
  } catch {
    return null
  }
}

function writeJsonCache(file, parsed) {
  if (!file) return
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify({
      version: parsed.version,
      updatedAt: parsed.updatedAt,
      categories: parsed.categories,
      skills: parsed.skills,
    }, null, 2))
  } catch {
    // 磁盘缓存写失败不影响本次返回
  }
}

export function createCuratedSkillsClient({
  url = process.env.DSH_X_CURATED_SKILLS_URL || CURATED_SKILLS_URL,
  fetchFn = netFetch,
  getUpdateSource = () => DEFAULT_UPDATE_SOURCE,
  cacheFile = '',
  fallbackFiles = [BUNDLED_FALLBACK_MANIFEST, LOCAL_DEV_MANIFEST],
  ttlMs = DEFAULT_TTL_MS,
  timeoutMs = FETCH_TIMEOUT_MS,
  now = () => Date.now(),
} = {}) {
  let cached = null
  let cachedSource = 'github'
  let cachedUrl = url
  let fetchedAt = null
  let inflight = null

  function readFallbackManifest() {
    const list = Array.isArray(fallbackFiles) ? fallbackFiles : [fallbackFiles]
    for (const file of list) {
      const parsed = readJsonManifest(file)
      if (parsed) return parsed
    }
    return null
  }

  async function fetchRemote() {
    const targetUrl = String(url || '').trim()
    if (!targetUrl) throw new Error('未配置精选技能清单地址')
    const sourceMode = typeof getUpdateSource === 'function' ? getUpdateSource() : DEFAULT_UPDATE_SOURCE
    const candidates = curatedUrlCandidates(targetUrl, sourceMode)
    let lastError = null
    for (const candidate of candidates) {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(new Error('精选技能清单拉取超时')), timeoutMs)
      try {
        const response = await fetchFn(candidate, {
          signal: controller.signal,
          headers: { accept: 'application/json', 'cache-control': 'no-cache' },
        })
        if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText || ''}`.trim())
        const declaredLen = Number(response.headers?.get?.('content-length') || 0)
        if (declaredLen > MAX_MANIFEST_BYTES) throw new Error('精选技能清单体积超出限制')
        const text = await response.text()
        if (Buffer.byteLength(text, 'utf8') > MAX_MANIFEST_BYTES) throw new Error('精选技能清单体积超出限制')
        const parsed = parseCuratedSkillsManifest(JSON.parse(text))
        const source = candidate === targetUrl ? 'github' : 'mirror'
        cached = parsed
        cachedSource = source
        cachedUrl = candidate
        fetchedAt = now()
        writeJsonCache(cacheFile, parsed)
        return { manifest: parsed, source, url: candidate, error: '' }
      } catch (error) {
        lastError = error
      } finally {
        clearTimeout(timer)
      }
    }
    throw lastError || new Error('精选技能清单拉取失败')
  }

  async function load({ refresh = false } = {}) {
    if (!refresh && cached && fetchedAt !== null && (now() - fetchedAt) < ttlMs) {
      return {
        curatedCategories: cached.categories,
        curated: cached.skills,
        curatedUpdatedAt: cached.updatedAt,
        curatedUrl: cachedUrl || url,
        curatedSource: cachedSource || 'github',
        curatedError: '',
      }
    }
    if (!inflight || refresh) {
      const pending = fetchRemote().finally(() => {
        if (inflight === pending) inflight = null
      })
      inflight = pending
    }
    try {
      const { manifest, source, url: fetchedUrl, error } = await inflight
      return {
        curatedCategories: manifest.categories,
        curated: manifest.skills,
        curatedUpdatedAt: manifest.updatedAt,
        curatedUrl: fetchedUrl || url,
        curatedSource: source,
        curatedError: error,
      }
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error)
      if (cached) {
        return {
          curatedCategories: cached.categories,
          curated: cached.skills,
          curatedUpdatedAt: cached.updatedAt,
          curatedUrl: url,
          curatedSource: 'cache',
          curatedError: errMsg,
        }
      }
      const disk = readJsonManifest(cacheFile)
      if (disk) {
        cached = disk
        cachedSource = 'cache'
        return {
          curatedCategories: disk.categories,
          curated: disk.skills,
          curatedUpdatedAt: disk.updatedAt,
          curatedUrl: url,
          curatedSource: 'cache',
          curatedError: errMsg,
        }
      }
      const local = readFallbackManifest()
      if (local) {
        return {
          curatedCategories: local.categories,
          curated: local.skills,
          curatedUpdatedAt: local.updatedAt,
          curatedUrl: url,
          curatedSource: 'local',
          curatedError: '',
        }
      }
      return {
        curatedCategories: [],
        curated: [],
        curatedUpdatedAt: '',
        curatedUrl: url,
        curatedSource: 'none',
        curatedError: errMsg,
      }
    }
  }

  return {
    load,
    clear: () => {
      cached = null
      fetchedAt = null
    },
  }
}
