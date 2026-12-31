/**
 * 精选市场（app-market / curated-plugins / curated-skills）公共文本与分类清洗工具。
 */
export const VALID_MARKET_TONES = new Set(['blue', 'indigo', 'cyan', 'purple', 'emerald', 'amber', 'pink'])
export const LUCIDE_ICON_RE = /^lucide-[a-z0-9-]+$/i

export function cleanText(value, maxLen = 240) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, maxLen)
}

export function cleanLucideIcon(value) {
  const text = cleanText(value, 200)
  return LUCIDE_ICON_RE.test(text) ? text : ''
}

/** 统一解析精选插件/精选技能清单里的分类数组，去重并校验色调与图标名。 */
export function parseCuratedCategories(rawCategories) {
  const list = Array.isArray(rawCategories) ? rawCategories : []
  const categories = []
  const categoryIds = new Set()
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const id = cleanText(item.id, 40)
    if (!id || categoryIds.has(id)) continue
    const zh = cleanText(item.zh || item.title || id, 60)
    const en = cleanText(item.en || zh, 60)
    const tone = VALID_MARKET_TONES.has(item.tone) ? item.tone : 'blue'
    const icon = cleanLucideIcon(item.icon)
    categoryIds.add(id)
    categories.push({ id, zh, en, tone, ...(icon ? { icon } : {}) })
  }
  return { categories, categoryIds }
}
