/**
 * Profile 插件开关：读写 dsh 用户补丁层 cordis.patch.yml。
 *
 * 机制与 dshmarket 的 lib/patch.js 相同——`- id: <行> / disabled: true` 停掉一条
 * loader 行，删掉该块即恢复；dsh 每次启动都会应用这层补丁，运行中还会热加载。
 * 因为只动文件、不需要 dsh 在跑，dsh 起不来时这里才是唯一能用的开关。
 *
 * 安全线（对齐市场实现，别把坏状态写得更坏）：
 * - 行 id 只允许 [A-Za-z0-9_.-]；补丁文件不是合法条目数组时拒绝追加；
 * - 删掉最后一行后恢复模板的 `[]` 占位，否则整个 profile 起不来；
 * - 官方包（@deepseek-ai/*）与市场自管行（mkt-/client-）不提供开关。
 */
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { extname, isAbsolute, join, relative, resolve, sep, win32 } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { backupOnce } from './fs-utils.js'

const ROW_ID_RE = /^[A-Za-z0-9_.-]+$/
const MAX_PLUGIN_ICON_BYTES = 256 * 1024
const PLUGIN_ICON_TYPES = new Map([
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
])
/** 官方组件：关掉任何一条都可能让 dsh 起不来。 */
const PROTECTED_PACKAGE_RE = /^@deepseek-ai\//
/** 市场自己的运行时命名空间，永久补丁行会变成孤儿。 */
const MARKET_ROW_RE = /^(?:mkt-|client-|include:)/

/** 启动失败输出里点名的失败插件行：failed to import/apply loader entry <行> (<包>)。 */
const FAILED_ROW_RE = /failed to (?:import|apply) loader entry\s+(\S+)\s+\(([^)\s]+)\)/g

/** 启动失败输出里解析不到的 profile bundle（依赖缺失或断链，可重建修复）。 */
const UNRESOLVED_BUNDLE_RE = /cannot resolve profile bundle\s+"([^"]+)"/g

/**
 * 从启动失败输出里认出被点名的已装插件。
 *
 * 报错形状一直在变，按形状解析必然漏：老的是 `failed to import loader entry X (pkg)`，
 * 新版会变成 `failed to apply loader entry <核心 loader>`，而真正出问题的插件藏在 cause
 * 里（`typert-loader: dsh-cost-meter invocation "..." result codec has no create()`）。
 * 所以反过来做——拿已装插件的名字去文本里找，谁被点名就是谁；越靠前出现的越可能是根因，
 * 因为 cause 的开头就是第一个失败项。
 */
export function pluginsNamedInFailure(profileDir, text) {
  const haystack = String(text ?? '')
  const found = []
  for (const plugin of listPlugins(profileDir, { includeIcons: false }).plugins) {
    if (!plugin.enabled || !plugin.toggleable || plugin.official || !plugin.ids.length) continue
    // 包名整词匹配，别让 dsh-cost 命中 dsh-cost-meter
    const pattern = new RegExp(`(^|[^\\w@/.-])${escapeRegExp(plugin.name)}(?![\\w-])`)
    const at = haystack.search(pattern)
    if (at < 0) continue
    found.push({ name: plugin.name, ids: plugin.ids, at })
  }
  found.sort((a, b) => a.at - b.at)
  return found
}

export function profileDirOf(dshHome, profile = 'web') {
  return join(dshHome, 'profiles', profile)
}

export function patchPathOf(profileDir) {
  return join(profileDir, 'cordis.patch.yml')
}

/** readPatchState 的 mtime+size 缓存：/api/state 轮询每秒都会重读同一个补丁层，没变就不用再解析。 */
const patchStateCache = new Map()
const PATCH_STATE_CACHE_MAX = 64

/** 读用户补丁层里已有的禁用/强制启用行（行扫描，不解析 YAML）。 */
export function readPatchState(patchPath) {
  let info = null
  try {
    info = statSync(patchPath, { throwIfNoEntry: false })
  } catch {
    info = null
  }
  const stamp = info ? `${info.mtimeMs}:${info.size}` : 'missing'
  const cached = patchStateCache.get(patchPath)
  if (cached && cached.stamp === stamp) {
    return { disables: [...cached.disables], forced: [...cached.forced], text: cached.text }
  }
  let text = ''
  try {
    text = readFileSync(patchPath, 'utf8')
  } catch {
    // 没有补丁文件 = 空状态
  }
  const disables = []
  const forced = []
  const lines = text.split(/\r?\n/)
  for (let index = 0; index < lines.length; index += 1) {
    const match = /^- id:\s*['"]?([A-Za-z0-9_.-]+)['"]?\s*$/.exec(lines[index] ?? '')
    if (!match) continue
    // 一条 patch 行是 YAML 映射，键顺序不固定：dsh 自己就会把 disabled 加到已有行
    // 的其它键后面（dsh-plugin-manager 用 setIn 写在原行上），所以整行扫。
    // 只认正好两个缩进的键——再深一级是 config 里的同名字段，不是这一行的开关。
    for (let cursor = index + 1; cursor < lines.length && !/^- /.test(lines[cursor]); cursor += 1) {
      const flag = /^ {2}disabled:\s*(true|false)\s*$/.exec(lines[cursor])
      if (!flag) continue
      if (flag[1] === 'true') disables.push(match[1])
      else forced.push(match[1])
      break
    }
  }
  if (patchStateCache.has(patchPath)) patchStateCache.delete(patchPath)
  patchStateCache.set(patchPath, { stamp, disables: [...disables], forced: [...forced], text })
  while (patchStateCache.size > PATCH_STATE_CACHE_MAX) {
    patchStateCache.delete(patchStateCache.keys().next().value)
  }
  return { disables, forced, text }
}

/** 插件补丁 `- insert:` 块里插入的 loader 行 id（4 空格缩进，避免误吞 config 里的 id）。 */
export function insertedIds(text) {
  const ids = []
  let inInsert = false
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (/^- /.test(line)) inInsert = /^- insert:\s*$/.test(line)
    if (!inInsert) continue
    const match = /^ {4}- id:\s*['"]?([A-Za-z0-9_.-]+)['"]?\s*$/.exec(line)
    if (match) ids.push(match[1])
  }
  return ids
}

/**
 * 已装包是不是一个可挂载进 `dsh.profile.bundles` 的 bundle。
 *
 * 只看磁盘上的声明，不为猜包名服务：`dsh` 字段（任何形状）或根目录的
 * `cordis.patch.yml` 都算 bundle；纯依赖/客户端插件没有这两样，挂进层栈只会让
 * dsh 启动时解析不到 bundle 而整棵插件树失败。
 */
export function packageLooksLikeBundle(profileDir, packageName) {
  const pkgDir = join(profileDir, 'node_modules', packageName)
  try {
    const manifest = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'))
    if (manifest?.dsh !== undefined) return true
  } catch {
    return false
  }
  return existsSync(join(pkgDir, 'cordis.patch.yml'))
}

/** 已安装包行号缓存：插件清单每次刷新都会对每个包做 2–3 次同步读盘，包没变就别重复读。 */
const rowIdsCache = new Map()
const ROW_IDS_CACHE_MAX = 500

function fileStamp(file) {
  try {
    const st = statSync(file, { throwIfNoEntry: false })
    return st && st.isFile() ? `${st.mtimeMs}:${st.size}` : ''
  } catch {
    return ''
  }
}

/** 一个已安装插件包拥有的 loader 行：声明的 dsh.bundle.patch + 根目录 cordis.patch.yml。 */
export function packageRowIds(profileDir, packageName) {
  const pkgDir = join(profileDir, 'node_modules', packageName)
  const manifestPath = join(pkgDir, 'package.json')
  const legacyPath = join(pkgDir, 'cordis.patch.yml')
  const cacheKey = `${profileDir}\0${packageName}`
  const manifestStamp = fileStamp(manifestPath)
  let manifest = null
  if (manifestStamp) {
    try {
      manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    } catch { /* 清单损坏按无声明处理 */ }
  }
  const declared = typeof manifest?.dsh?.bundle?.patch === 'string' && manifest.dsh.bundle.patch.trim()
    ? join(pkgDir, manifest.dsh.bundle.patch)
    : ''
  const declaredStamp = declared ? fileStamp(declared) : ''
  const stamp = `${manifestStamp}|${declared}:${declaredStamp}|${fileStamp(legacyPath)}`
  const cached = rowIdsCache.get(cacheKey)
  if (cached && cached.stamp === stamp) return [...cached.ids]

  const ids = new Set()
  try {
    if (declared && declaredStamp) for (const id of insertedIds(readFileSync(declared, 'utf8'))) ids.add(id)
  } catch {
    // 声明文件读不到：交给调用方
  }
  try {
    for (const id of insertedIds(readFileSync(legacyPath, 'utf8'))) ids.add(id)
  } catch {
    // 没有传统位置的补丁
  }
  const list = [...ids]
  if (rowIdsCache.has(cacheKey)) rowIdsCache.delete(cacheKey)
  rowIdsCache.set(cacheKey, { stamp, ids: list })
  while (rowIdsCache.size > ROW_IDS_CACHE_MAX) {
    rowIdsCache.delete(rowIdsCache.keys().next().value)
  }
  return [...list]
}

function resolveExportedIconPath(entry) {
  if (typeof entry === 'string') return entry.trim()
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return ''
  for (const key of ['default', 'import', 'require']) {
    const hit = resolveExportedIconPath(entry[key])
    if (hit) return hit
  }
  for (const value of Object.values(entry)) {
    const hit = resolveExportedIconPath(value)
    if (hit) return hit
  }
  return ''
}

const PLUGIN_META_CACHE_MAX = 500
/**
 * 插件包元数据缓存（`pkgDir\0lang` → 指纹 + 元数据），按 mtimeMs:size 校验失效，
 * 避免每次 /api/plugins 和 /api/environments 重复同步读盘与 base64 编码图标。
 */
const pluginMetaCache = new Map()

export function clearPluginMetaCache() {
  pluginMetaCache.clear()
  rowIdsCache.clear()
  patchStateCache.clear()
}

function statStamp(filePath) {
  try {
    const st = statSync(filePath, { throwIfNoEntry: false })
    if (!st || !st.isFile()) return ''
    return `${st.mtimeMs}:${st.size}`
  } catch {
    return ''
  }
}

function statDirExists(dirPath) {
  try {
    const st = statSync(dirPath, { throwIfNoEntry: false })
    return Boolean(st && st.isDirectory())
  } catch {
    return false
  }
}

function localeFingerprint(pkgDir, locales) {
  const localeDir = join(pkgDir, 'locale')
  if (!statDirExists(localeDir)) return ''
  return locales.map((code) => statStamp(join(localeDir, `${code}.json`))).join('|')
}

function setPluginMetaCache(key, entry) {
  if (pluginMetaCache.has(key)) pluginMetaCache.delete(key)
  pluginMetaCache.set(key, entry)
  while (pluginMetaCache.size > PLUGIN_META_CACHE_MAX) {
    const oldestKey = pluginMetaCache.keys().next().value
    pluginMetaCache.delete(oldestKey)
  }
}

function isIconCacheValid(entry) {
  if (!entry.iconChecked) return false
  if (entry.iconTarget) {
    if (statStamp(entry.iconTarget) !== entry.iconStamp) return false
    if (entry.iconCandidate && entry.iconCandidate !== entry.iconTarget) {
      return statStamp(entry.iconCandidate) === entry.iconStamp
    }
    return true
  }
  if (entry.iconCandidate) {
    return statStamp(entry.iconCandidate) === ''
  }
  return true
}

/** 按官方 DSH 规范从插件包内读取真实图标与文件指纹：仅认包目录内 ≤ 256 KiB 的 SVG/PNG/JPEG/WebP，不执行包代码。 */
function readPluginIconInfo(pkgDir, manifest) {
  const empty = { icon: '', iconCandidate: '', iconTarget: '', iconStamp: '' }
  try {
    const rel = manifest?.icon === undefined
      ? resolveExportedIconPath(manifest?.exports?.['./icon'])
      : (typeof manifest.icon === 'string' ? manifest.icon.trim() : '')
    if (!rel || isAbsolute(rel) || win32.isAbsolute(rel) || /^[A-Za-z][A-Za-z\d+.-]*:/u.test(rel)) return empty
    const root = realpathSync(pkgDir)
    const candidate = resolve(root, rel)
    const candidateInside = relative(root, candidate)
    if (!candidateInside || candidateInside === '..' || candidateInside.startsWith(`..${sep}`) || isAbsolute(candidateInside)) {
      return empty
    }
    if (!existsSync(candidate)) {
      return { icon: '', iconCandidate: candidate, iconTarget: '', iconStamp: '' }
    }
    const target = realpathSync(candidate)
    const inside = relative(root, target)
    if (!inside || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
      return { icon: '', iconCandidate: candidate, iconTarget: '', iconStamp: '' }
    }
    const stat = statSync(target)
    const stamp = stat.isFile() ? `${stat.mtimeMs}:${stat.size}` : ''
    const mediaType = PLUGIN_ICON_TYPES.get(extname(target).toLowerCase())
    if (!mediaType) {
      return { icon: '', iconCandidate: candidate, iconTarget: target, iconStamp: stamp }
    }
    if (!stat.isFile() || stat.size > MAX_PLUGIN_ICON_BYTES) {
      return { icon: '', iconCandidate: candidate, iconTarget: target, iconStamp: stamp }
    }
    const bytes = readFileSync(target)
    if (bytes.length > MAX_PLUGIN_ICON_BYTES) {
      return { icon: '', iconCandidate: candidate, iconTarget: target, iconStamp: stamp }
    }
    return {
      icon: `data:${mediaType};base64,${bytes.toString('base64')}`,
      iconCandidate: candidate,
      iconTarget: target,
      iconStamp: stamp,
    }
  } catch {
    return empty
  }
}

/** 从插件包目录读取版本、本地化标题、一句话介绍与真实图标（带 mtimeMs:size 缓存）。 */
export function readPluginPackageMeta(pkgDir, lang = 'zh', options = {}) {
  if (lang && typeof lang === 'object') {
    options = lang
    lang = options.lang ?? 'zh'
  }
  const includeIcons = options?.includeIcons !== false
  if (!pkgDir) return { version: '', title: '', description: '', icon: '' }
  const keyLang = typeof lang === 'string' ? lang : 'zh'
  const cacheKey = `${pkgDir}\0${keyLang}`
  const pkgFile = join(pkgDir, 'package.json')
  const pkgStamp = statStamp(pkgFile)
  if (!pkgStamp) {
    pluginMetaCache.delete(cacheKey)
    return { version: '', title: '', description: '', icon: '' }
  }
  const locales = keyLang === 'en' ? ['en', 'en-US'] : ['zh', 'zh-CN', 'zh-Hans']
  const locStamp = localeFingerprint(pkgDir, locales)
  const cached = pluginMetaCache.get(cacheKey)
  if (cached && cached.pkgStamp === pkgStamp && cached.locStamp === locStamp) {
    if (!includeIcons) {
      // LRU 刷新位置，不覆盖已缓存的图标信息
      setPluginMetaCache(cacheKey, cached)
      return { version: cached.version, title: cached.title, description: cached.description, icon: '' }
    }
    if (isIconCacheValid(cached)) {
      setPluginMetaCache(cacheKey, cached)
      return { version: cached.version, title: cached.title, description: cached.description, icon: cached.icon }
    }
  }
  try {
    const manifest = JSON.parse(readFileSync(pkgFile, 'utf8'))
    let locMeta = null
    if (locStamp) {
      for (const code of locales) {
        try {
          const parsed = JSON.parse(readFileSync(join(pkgDir, 'locale', `${code}.json`), 'utf8'))
          if (parsed?.meta && typeof parsed.meta === 'object') {
            locMeta = parsed.meta
            break
          }
        } catch {
          // 没有对应语言文件时退回 package.json
        }
      }
    }
    const clean = (value) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '')
    const title = clean(locMeta?.title) || clean(manifest.meta?.title) || clean(manifest.dshhub?.displayName)
    const rawDesc = clean(locMeta?.description) || clean(manifest.meta?.description) || clean(manifest.dshhub?.summary) || clean(manifest.description)
    const version = String(manifest.version || '')
    const description = rawDesc.length > 140 ? `${rawDesc.slice(0, 139)}…` : rawDesc
    const iconInfo = includeIcons
      ? readPluginIconInfo(pkgDir, manifest)
      : { icon: '', iconCandidate: '', iconTarget: '', iconStamp: '' }
    const entry = {
      pkgStamp,
      locStamp,
      version,
      title,
      description,
      iconChecked: includeIcons,
      icon: iconInfo.icon,
      iconCandidate: iconInfo.iconCandidate,
      iconTarget: iconInfo.iconTarget,
      iconStamp: iconInfo.iconStamp,
    }
    setPluginMetaCache(cacheKey, entry)
    return { version, title, description, icon: includeIcons ? entry.icon : '' }
  } catch {
    pluginMetaCache.delete(cacheKey)
    return { version: '', title: '', description: '', icon: '' }
  }
}

/** 已装插件自带的版本、一句话自述与图标（读不到不影响其余字段）。 */
function packageMeta(profileDir, name, lang = 'zh', options = {}) {
  return readPluginPackageMeta(join(profileDir, 'node_modules', name), lang, options)
}

/** 已装插件清单 + 当前开关状态（无需 dsh 在跑）。 */
export function listPlugins(profileDir, { lang = 'zh', includeIcons = true } = {}) {
  const patchPath = patchPathOf(profileDir)
  const state = readPatchState(patchPath)
  let manifest = {}
  try {
    manifest = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8'))
  } catch {
    // 空 profile：返回空清单
  }
  const deps = Object.keys(manifest?.dependencies ?? {}).sort()
  // 0.2.x 起层栈只挂载 dsh.profile.bundles 里的包：包还在依赖里、但被「安全启动」
  // 摘出了清单时，它其实不会被加载，列表里必须显示成关闭（打开开关会重新挂回去，
  // 见 setPluginEnabled）。客户端插件没有加载行，不参与挂载判断。
  // 清单里根本没有 bundles 数组（0.1.x / 自定义清单）时没有「挂载」这层语义，按挂着算：
  // 否则全部插件显示成关闭，而 ensureBundleMounted 对这种清单又故意不动，开关永远打不开。
  const bundles = Array.isArray(manifest?.dsh?.profile?.bundles) ? manifest.dsh.profile.bundles : null
  const plugins = deps.map((name) => {
    const ids = packageRowIds(profileDir, name)
    const official = PROTECTED_PACKAGE_RE.test(name)
    const marketOwned = ids.length > 0 && ids.every((id) => MARKET_ROW_RE.test(id))
    const disabled = ids.some((id) => state.disables.includes(id))
    const mounted = !ids.length || !bundles || bundles.includes(name)
    let toggleable = true
    let reason = ''
    if (!ids.length) {
      toggleable = false
      reason = '没有可开关的加载行（客户端插件，由插件市场管理）'
    } else if (official) {
      toggleable = false
      reason = '官方组件，不提供开关'
    } else if (marketOwned) {
      toggleable = false
      reason = '市场自管行，不提供开关'
    }
    const meta = packageMeta(profileDir, name, lang, { includeIcons })
    return {
      name,
      version: meta.version,
      title: meta.title,
      description: meta.description,
      ...(includeIcons && meta.icon ? { icon: meta.icon } : {}),
      ids,
      enabled: mounted && !disabled,
      mounted,
      toggleable,
      reason,
      official,
    }
  })
  return { profileDir, patchPath, plugins, disables: state.disables }
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function block(rowId, disabled) {
  return `- id: ${rowId}\n  disabled: ${disabled ? 'true' : 'false'}\n`
}

/**
 * 补丁文件是否还是合法的顶层条目数组（行级启发式，宁可拒绝也不写坏）。
 * mcp.js 写自己的 insert 区块之前也过一遍这个，两边策略必须一致。
 */
export function looksLikeEntryList(text) {
  const lines = text.split(/\r?\n/).filter((line) => line.trim() !== '' && !line.trim().startsWith('#'))
  if (!lines.length) return true
  if (lines.length === 1 && /^\[\s*\]$/.test(lines[0].trim())) return true
  // 裸 `-` 也是合法的序列条目（映射写在缩进的下一行），别把它当成坏文件
  if (lines.some((line) => /^\S/.test(line) && !/^-(?:[ \t]|$)/.test(line))) return false
  if (lines.some((line) => /^\[\s*\]$|^\{\s*\}$/.test(line.trim()))) return false
  return true
}

/** 追加一行禁用/强制启用（纯文本变换，便于一次写多行）。 */
export function appendRowBlock(text, rowId, disabled) {
  const row = block(rowId, disabled)
  const core = String(text ?? '').trim()
  if (core === '') return { ok: true, text: row }
  const withoutComments = core.replace(/^[ \t]*#.*$/gmu, '').trim()
  if (withoutComments === '') {
    const head = text.endsWith('\n') ? text : `${text}\n`
    return { ok: true, text: `${head}${row}` }
  }
  if (withoutComments === '[]' || withoutComments === '[ ]') {
    const commented = text.replace(/^[ \t]*\[[ \t]*\][ \t]*(?:#.*)?(?:\r?\n|$)/mu, '# []\n')
    const head = commented.endsWith('\n') ? commented : `${commented}\n`
    return { ok: true, text: `${head}${row}` }
  }
  const lastContent = text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '' && !line.startsWith('#')).pop() ?? ''
  if (/^[[{]/.test(lastContent)) {
    return { ok: false, reason: '补丁层以顶层流式结构结尾，拒绝自动追加；请先把 cordis.patch.yml 整理成条目列表' }
  }
  if (!looksLikeEntryList(text)) {
    return { ok: false, reason: '补丁层不是合法的条目数组，已拒绝写入以免破坏；请先修正 cordis.patch.yml' }
  }
  const head = text.endsWith('\n') ? text : `${text}\n`
  return { ok: true, text: `${head}${row}` }
}

/**
 * 删掉某一行里的 `disabled: <值>`（键在行里的位置不限，别的覆盖键留着；整行只剩它就整行删掉）。
 * 位置不限这条是必要的：#9 里就有人遇到 `disabled` 不在第二行的补丁行。
 *
 * 同一个 id 在补丁层里可以出现多块——dsh 自己的配置面板就是这么写的：一块带 `config`
 * 覆盖皮肤参数，另一块只有 `disabled: true`（关掉它）。所以这里必须把整份文件扫完。
 * 早先找到第一块就 return，第一块是 config 块时根本看不到后面那块 disabled，于是
 * 「禁用 → 启用」永远返回 changed: false，插件再也开不回来（2026-11 的 claude 皮肤
 * 就是这么卡死的，卸载重装也没用：补丁层不归 pnpm 管）。
 */
function removeRowBlock(text, rowId, disabled = true) {
  const want = disabled ? 'true' : 'false'
  const idRe = new RegExp(`^- id:\\s*['"]?${escapeRegExp(rowId)}['"]?\\s*$`)
  const valueRe = new RegExp(`^ {2}disabled:\\s*${want}\\s*$`)
  const lines = String(text ?? '').split('\n')
  let changed = false
  for (let index = 0; index < lines.length; index += 1) {
    if (!idRe.test(lines[index])) continue
    let rowEnd = index + 1
    while (rowEnd < lines.length && !/^- /.test(lines[rowEnd])) rowEnd += 1
    const row = lines.slice(index, rowEnd)
    const at = row.findIndex((line, pos) => pos > 0 && valueRe.test(line))
    if (at < 0) continue
    const kept = row.filter((_, pos) => pos !== at)
    const stillHasKeys = kept.slice(1).some((line) => line.trim() !== '')
    const replacement = stillHasKeys ? kept : []
    lines.splice(index, rowEnd - index, ...replacement)
    changed = true
    // 接着从替换后的位置往后扫：同一 id 可能还有一块要处理
    index += replacement.length - 1
  }
  return changed ? lines.join('\n') : text
}

const removeDisableBlock = (text, rowId) => removeRowBlock(text, rowId, true)
const appendDisableBlock = (text, rowId) => appendRowBlock(text, rowId, true)

/** 补丁层空了就把模板的 `[]` 占位恢复回来（否则 dsh 拒绝启动整个 profile）。 */
function ensurePlaceholder(text) {
  if (text.replace(/^[ \t]*#.*$/gmu, '').trim() !== '') return text
  const revived = text.replace(/^[ \t]*#[ \t]*\[[ \t]*\][ \t]*(?:\r?\n|$)/mu, '[]\n')
  if (revived !== text) return revived
  return text === '' || text.endsWith('\n') ? `${text}[]\n` : `${text}\n[]\n`
}

/** 禁用一条 loader 行（幂等）。返回是否发生变化。 */
export function disableRowId(profileDir, rowId) {
  if (!ROW_ID_RE.test(rowId)) throw new Error(`行 id ${rowId} 含特殊字符，不能写入补丁层`)
  if (MARKET_ROW_RE.test(rowId)) throw new Error(`行 id ${rowId} 由插件市场自管，不写入补丁层`)
  const patchPath = patchPathOf(profileDir)
  const state = readPatchState(patchPath)
  if (state.disables.includes(rowId)) return { ok: true, changed: false }
  const result = appendDisableBlock(state.text, rowId)
  if (!result.ok) throw new Error(result.reason)
  backupOnce(patchPath)
  writeFileSync(patchPath, result.text)
  return { ok: true, changed: true }
}

/** 重新启用一条 loader 行：删掉禁用块。返回是否发生变化。 */
export function enableRowId(profileDir, rowId) {
  if (!ROW_ID_RE.test(rowId)) throw new Error(`行 id ${rowId} 含特殊字符`)
  const patchPath = patchPathOf(profileDir)
  const state = readPatchState(patchPath)
  const next = removeDisableBlock(state.text, rowId)
  if (next === state.text) return { ok: true, changed: false }
  backupOnce(patchPath)
  writeFileSync(patchPath, ensurePlaceholder(next))
  return { ok: true, changed: true }
}

/**
 * 一次性摘掉若干行的禁用块（卸载插件后清掉它留下的开关状态）。
 *
 * 不清理的话，补丁层会留下指向已卸载包的 `disabled: true`；这个包以后重装时
 * 会莫名其妙地处于禁用状态，而用户早已不记得关过它。只删 `disabled: true`，
 * 行里别的覆盖键留着；整行只剩 id/disabled 时按现有规则整块删掉。
 */
export function dropRowDisables(profileDir, rowIds) {
  const ids = [...new Set(rowIds)].filter((id) => ROW_ID_RE.test(id) && !MARKET_ROW_RE.test(id))
  if (!ids.length) return { ok: true, changed: false }
  const patchPath = patchPathOf(profileDir)
  const state = readPatchState(patchPath)
  let text = state.text
  for (const id of ids) text = removeDisableBlock(text, id)
  if (text === state.text) return { ok: true, changed: false }
  backupOnce(patchPath)
  writeFileSync(patchPath, ensurePlaceholder(text))
  return { ok: true, changed: true }
}

/**
 * 强制启用/取消强制启用一条 loader 行（写/删 `disabled: false` 覆盖块）。
 *
 * 官方模板会把某些行 patch 成 disabled（如 web 模板默认关掉本地技能加载），
 * 插件页的开关对官方包不开放，但用户层覆盖是合法的——技能总开关走这里。
 */
export function forceRowId(profileDir, rowId, forced) {
  if (!ROW_ID_RE.test(rowId)) throw new Error(`行 id ${rowId} 含特殊字符`)
  if (MARKET_ROW_RE.test(rowId)) throw new Error(`行 id ${rowId} 由插件市场自管，不写入补丁层`)
  const patchPath = patchPathOf(profileDir)
  const state = readPatchState(patchPath)
  if (forced) {
    if (state.forced.includes(rowId)) return { ok: true, changed: false }
    const result = appendRowBlock(state.text, rowId, false)
    if (!result.ok) throw new Error(result.reason)
    backupOnce(patchPath)
    writeFileSync(patchPath, result.text)
    return { ok: true, changed: true }
  }
  const next = removeRowBlock(state.text, rowId, false)
  if (next === state.text) return { ok: true, changed: false }
  backupOnce(patchPath)
  writeFileSync(patchPath, ensurePlaceholder(next))
  return { ok: true, changed: true }
}

/** 按包名整包开关。 */
export function setPluginEnabled(profileDir, packageName, enabled) {
  if (PROTECTED_PACKAGE_RE.test(packageName)) throw new Error('官方组件不提供开关')
  const ids = packageRowIds(profileDir, packageName)
  if (!ids.length) throw new Error(`${packageName} 没有可开关的加载行`)
  const targets = ids.filter((id) => !MARKET_ROW_RE.test(id))
  if (!targets.length) throw new Error(`${packageName} 的加载行由市场自管，不提供开关`)
  const patchPath = patchPathOf(profileDir)
  const initial = readPatchState(patchPath)
  const disabledSet = new Set(initial.disables)
  let text = initial.text
  let changed = false
  for (const id of targets) {
    if (enabled) {
      const next = removeDisableBlock(text, id)
      if (next !== text) {
        text = next
        disabledSet.delete(id)
        changed = true
      }
    } else {
      if (disabledSet.has(id)) continue
      const result = appendDisableBlock(text, id)
      if (!result.ok) throw new Error(result.reason)
      text = result.text
      disabledSet.add(id)
      changed = true
    }
  }
  if (changed) {
    backupOnce(patchPath)
    writeFileSync(patchPath, ensurePlaceholder(text))
  }
  // 「启用」要保证真的挂上：0.2.x 的 dsh 只挂载清单 bundles 里的插件，已挂载时是空操作
  const mounted = enabled ? ensureBundleMounted(profileDir, packageName).changed : false
  return { ok: true, changed, ids: targets, mounted }
}

/** 从安装 spec（`pkg@1.2`、`@scope/pkg@1.2`、file:/git: 源）里取出纯包名；本地/远端源取不出，返回空串。 */
export function bundleNameOf(spec) {
  const value = String(spec ?? '')
  // 本地 / 远端源取不出包名，要装完对比依赖才知道。scp 形态的 `git@host:user/repo.git` 也算：
  // 不排除的话下面的正则会把它当成包名 `git` + 版本 `host:...`，插件装上了却永远挂不上去。
  if (/^(?:file:|link:|git\+|git:|ssh:|github:|gitlab:|bitbucket:|https?:|git@)/.test(value) || value.includes('://')) return ''
  // 带 scope 的包名里那个 `@` 是名字的一部分（`@scope/pkg`），版本号才是名字之后那个 `@`。
  // 按 `@` 直接 split 会把 `@scope/pkg@1.2` 切成 `scope/pkg` + `1.2`，拼回来的
  // `@scope/pkg/1.2` 是个不存在的包名：dsh 解析不到 bundle，插件会一直起不来。
  const match = /^(@[^/@]+\/[^@/]+|[^@/]+)(?:@[^@]*)?$/.exec(value)
  return match ? match[1] : ''
}

/**
 * 把插件写进 profile 清单的 `dsh.profile.bundles`（0.2.x 起这是唯一挂载依据）。
 * 0.1.x 的 `dsh plugin add` 会顺手写，0.2.1-alpha.1 起是纯 pnpm 透传不再写——
 * 不补的话，启动器装完/启用的插件在 dsh 里永远是关闭状态，只能进 dsh 手动开。
 * bundles 不是数组的老清单不动（语义拿不准的东西别碰）。
 */
export function ensureBundleMounted(profileDir, spec) {
  const packageName = bundleNameOf(spec)
  if (!packageName) return { ok: false, changed: false, name: '', reason: '本地/远端源取不出包名' }
  const manifestPath = join(profileDir, 'package.json')
  let manifest
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch {
    return { ok: false, changed: false, name: packageName, reason: '配置清单读不了' }
  }
  const bundles = manifest?.dsh?.profile?.bundles
  if (!Array.isArray(bundles)) return { ok: false, changed: false, name: packageName, reason: '清单里没有 bundles 字段' }
  if (bundles.includes(packageName)) return { ok: true, changed: false, name: packageName }
  bundles.push(packageName)
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
  return { ok: true, changed: true, name: packageName }
}

/**
 * 把指定的包名从 `dsh.profile.bundles` 里摘掉（卸载插件时用；pnpm remove 只改依赖，不改层栈）。
 *
 * @param {string} profileDir - profile 目录。
 * @param {string[]} names - 要摘掉的包名。
 * @returns {{ ok: boolean, changed: boolean, reason?: string }} 结果。
 */
export function removeBundleMounted(profileDir, names) {
  const manifestPath = join(profileDir, 'package.json')
  let manifest
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch {
    return { ok: false, changed: false, reason: '配置清单读不了' }
  }
  const bundles = manifest?.dsh?.profile?.bundles
  if (!Array.isArray(bundles)) return { ok: false, changed: false, reason: '清单里没有 bundles 字段' }
  const drop = new Set(names)
  const next = bundles.filter((name) => !drop.has(name))
  if (next.length === bundles.length) return { ok: true, changed: false }
  manifest.dsh.profile.bundles = next
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
  return { ok: true, changed: true }
}

/** 找到某条 loader 行属于哪个已装插件（找不到返回空串，例如传递挂载的行）。 */
export function ownerOfRow(profileDir, rowId) {
  try {
    const manifest = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8'))
    for (const name of Object.keys(manifest?.dependencies ?? {})) {
      if (packageRowIds(profileDir, name).includes(rowId)) return name
    }
  } catch {
    // profile 清单不可读：按未知属主处理
  }
  return ''
}

/** 从启动失败输出里解析被点名的失败插件行（去重）。 */
export function parseFailedRows(text) {
  const found = []
  const seen = new Set()
  for (const match of String(text ?? '').matchAll(FAILED_ROW_RE)) {
    const key = `${match[1]} ${match[2]}`
    if (seen.has(key)) continue
    seen.add(key)
    found.push({ id: match[1], pkg: match[2] })
  }
  return found
}

/**
 * 从启动失败输出里解析解析不到的 profile bundle（去重）。
 *
 * 这条错误说明 profile 的 node_modules 里那个包不在（没装、或 pnpm 中途被打断
 * 只留了断链），重装 profile 依赖即可修复——dsh 的报错信息也是这么建议的。
 */
export function parseUnresolvedBundles(text) {
  const found = []
  const seen = new Set()
  for (const match of String(text ?? '').matchAll(UNRESOLVED_BUNDLE_RE)) {
    if (seen.has(match[1])) continue
    seen.add(match[1])
    found.push(match[1])
  }
  return found
}

// ---- GitHub 仓库与本地包插件源解析（纯规则 / 仅本地文件读取，不触网）----

/**
 * 严格的 npm 包名规则：用于校验远端 GitHub 仓库或本地压缩包里读出的 package.json `name`。
 * 远端内容不可信，必须拦截大写异常名、空白、shell 元字符、`.`/`_` 开头、路径穿越与原型键名，
 * 避免被注入进 pnpm 参数或 dependencies 对象。
 */
const STRICT_NPM_NAME_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/
const RESERVED_PROP_NAMES = new Set(['__proto__', 'constructor', 'prototype'])

/** GitHub 用户名 / 组织名：1-39 位，首尾只能是字母数字，避免 `-` 开头触发 CLI 参数注入。 */
const GITHUB_OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,37}[A-Za-z0-9])?$/
/** GitHub 仓库名：1-100 位，禁止 `-` 或 `.` 开头、禁止 `..` 与末尾 `.`。 */
const GITHUB_REPO_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/
/** Git 分支 / 标签 / 提交号：允许斜杠（如 feat/v2），但禁止 `..`、`//` 与 `-`/`.`/`/` 开头或结尾。 */
const GITHUB_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/
const LOCAL_ARCHIVE_EXT_RE = /\.(?:tgz|tar\.gz|zip|dspack)$/i
const TARBALL_EXT_RE = /\.(?:tgz|tar\.gz)$/i
const MAX_LOCAL_TARBALL_BYTES = 64 * 1024 * 1024
const MAX_MANIFEST_BYTES = 1024 * 1024
const TAR_BLOCK = 512
const PAX_PATH_RE = /(?:^|\n)\d+ path=([^\n]*)\n/
const NUL_TAIL_RE = /\0.*$/s

export function isValidNpmPackageName(value) {
  if (typeof value !== 'string') return false
  const name = value.trim()
  if (!name || name !== value || name.length > 214) return false
  if (!STRICT_NPM_NAME_RE.test(name)) return false
  if (name.includes('..') || RESERVED_PROP_NAMES.has(name)) return false
  return true
}

export function isValidGithubOwner(value) {
  return typeof value === 'string' && GITHUB_OWNER_RE.test(value)
}

export function isValidGithubRepo(value) {
  if (typeof value !== 'string' || !GITHUB_REPO_RE.test(value)) return false
  if (value === '.' || value === '..' || value.includes('..') || value.endsWith('.')) return false
  return true
}

export function isValidGithubRef(value) {
  if (typeof value !== 'string' || !GITHUB_REF_RE.test(value)) return false
  if (value.includes('..') || value.includes('//') || value.endsWith('/') || value.endsWith('.')) return false
  return true
}

function decodeSegment(segment) {
  try {
    return decodeURIComponent(segment)
  } catch {
    throw new Error('GitHub 仓库地址包含无效的百分号编码')
  }
}

function parseGithubUrlParts(rawInput, urlText, { explicitGithub = false } = {}) {
  if (/[\s\x00-\x1f\x7f]/.test(rawInput)) {
    throw new Error('GitHub 仓库地址不合法：不能包含空白或控制字符')
  }
  // 必须在 new URL() 规范化之前检测路径穿越：URL 构造器会悄悄把 /owner/../evil 折叠掉
  const withoutScheme = urlText.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')
  const slashAt = withoutScheme.indexOf('/')
  const rawPath = slashAt >= 0 ? withoutScheme.slice(slashAt) : ''
  if (/(?:^|\/|%2f)(?:\.|%2e){1,2}(?:\/|%2f|\?|#|$)/i.test(rawPath)) {
    throw new Error('GitHub 仓库地址不合法：不能包含相对路径段')
  }
  let url
  try {
    url = new URL(urlText)
  } catch {
    throw new Error('GitHub 仓库地址格式无效，请填写形如 https://github.com/owner/repo 的地址')
  }
  const host = url.hostname.toLowerCase()
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || (host !== 'github.com' && host !== 'www.github.com')) {
    return null
  }
  if (url.username || url.password || url.port) {
    throw new Error('GitHub 仓库地址不合法：不支持携带账号、密码或自定义端口')
  }
  const segments = url.pathname.split('/').filter(Boolean).map(decodeSegment)
  const subKind = (segments[2] || '').toLowerCase()
  const subNext = (segments[3] || '').toLowerCase()
  // release 附件下载链接、源码归档包与 raw 文件链接属于直链文件，不按仓库主页解析
  if ((subKind === 'releases' && subNext === 'download') || subKind === 'archive' || subKind === 'raw') {
    return null
  }
  if (segments.length < 2) {
    throw new Error('GitHub 仓库地址不完整：请填写包含 owner/repo 的仓库地址')
  }
  const owner = segments[0]
  const repo = segments[1].replace(/\.git$/i, '')
  if (!isValidGithubOwner(owner) || !isValidGithubRepo(repo)) {
    throw new Error('GitHub 仓库地址不合法：仓库所有者或名称格式无效')
  }
  let ref = ''
  if (segments.length === 2) {
    const rawHash = url.hash ? decodeSegment(url.hash.slice(1)).trim() : ''
    // 用户常直接复制带 #readme 或 ?tab=readme-ov-file 的仓库主页链接，忽略文档锚点
    if (rawHash && !/^readme$/i.test(rawHash) && url.searchParams.get('tab') !== 'readme-ov-file') {
      if (!isValidGithubRef(rawHash)) throw new Error('GitHub 分支或标签名不合法')
      ref = rawHash
    }
  } else if (subKind === 'tree') {
    const branch = segments.slice(3).join('/')
    if (!branch) throw new Error('GitHub 仓库地址不合法：/tree/ 后缺少分支或标签名')
    if (!isValidGithubRef(branch)) throw new Error('GitHub 分支或标签名不合法')
    ref = branch
  } else if (subKind === 'releases') {
    if (segments.length === 3 || (segments.length === 4 && subNext === 'latest')) {
      ref = ''
    } else if (subNext === 'tag' && segments.length >= 5) {
      const tag = segments.slice(4).join('/')
      if (!isValidGithubRef(tag)) throw new Error('GitHub 标签名不合法')
      ref = tag
    } else {
      throw new Error('GitHub 仓库地址不合法：请填写仓库主页、/tree/<分支> 或 /releases/tag/<标签> 链接')
    }
  } else if (subKind === 'commit' && segments.length === 4) {
    const sha = segments[3]
    if (!isValidGithubRef(sha)) throw new Error('GitHub 提交号不合法')
    ref = sha
  } else {
    throw new Error('请填写 GitHub 仓库主页或分支地址（例如 https://github.com/owner/repo），不要使用具体文件、Issue 或 PR 链接')
  }
  return { owner, repo, ref, explicitGithub, input: rawInput }
}

/**
 * 识别用户粘贴的 GitHub 仓库链接或 `owner/repo` 简写（纯函数，不联网）。
 *
 * 识别范围：
 * - `https://github.com/owner/repo` / `http://github.com/owner/repo`（含 `www.`、`.git`、尾斜杠、`/tree/<ref>`、`/releases/tag/<tag>`、`#<ref>`）
 * - `github.com/owner/repo`（省略协议）
 * - `github:owner/repo` / `git+https://github.com/owner/repo.git`
 * - `owner/repo`（不含 `@`、非本地路径 / `.tgz`、非 `pkg@spec`）
 *
 * 不是 GitHub 源时返回 null（例如 `@scope/pkg`、`pkg@1.0.0`、`pkg@github:o/r`、本地路径、非 GitHub 链接）；
 * 明确长得像 GitHub 源但格式非法或疑似注入时抛出明确中文错误，避免落回「插件名不合法」。
 */
export function parseGithubPluginSource(input) {
  if (typeof input !== 'string') return null
  const text = input.trim()
  if (!text) return null

  // 1. 完整 URL 或 git+https://github.com/...
  if (/^(?:git\+)?https?:\/\//i.test(text)) {
    const explicitGithub = /^git\+/i.test(text)
    const normalized = explicitGithub ? text.slice(4) : text
    if (!/^https?:\/\/(?:[^/\s@]+@)?(?:www\.)?github\.com(?::\d+)?(?:\/|\?|#|$)/i.test(normalized)) {
      return null
    }
    return parseGithubUrlParts(text, normalized, { explicitGithub })
  }

  // 2. 省略协议的 github.com/owner/repo
  if (/^(?:www\.)?github\.com(?:\/|\?|#|$)/i.test(text)) {
    return parseGithubUrlParts(text, `https://${text}`, { explicitGithub: false })
  }

  // 3. 裸 github:owner/repo[#ref]（带 `pkg@github:` 前缀的不会进这里，保持原样）
  if (/^github:/i.test(text)) {
    if (/[\s\x00-\x1f\x7f]/.test(text)) {
      throw new Error('GitHub 仓库坐标不合法：不能包含空白或控制字符')
    }
    const rest = text.slice('github:'.length)
    const hashAt = rest.indexOf('#')
    const repoPart = hashAt >= 0 ? rest.slice(0, hashAt) : rest
    const ref = hashAt >= 0 ? rest.slice(hashAt + 1) : ''
    const parts = repoPart.split('/')
    if (parts.length !== 2) {
      throw new Error('GitHub 仓库坐标不合法：请填写形如 github:owner/repo 的格式')
    }
    const owner = parts[0]
    const repo = parts[1].replace(/\.git$/i, '')
    if (!isValidGithubOwner(owner) || !isValidGithubRepo(repo)) {
      throw new Error('GitHub 仓库坐标不合法：仓库所有者或名称格式无效')
    }
    if (ref && !isValidGithubRef(ref)) {
      throw new Error('GitHub 分支或标签名不合法')
    }
    return { owner, repo, ref, explicitGithub: true, input: text }
  }

  // 4. `owner/repo` 简写：先排除 npm 作用域包（@scope/pkg）、pkg@spec、本地路径与其它协议
  if (
    text.startsWith('@')
    || text.startsWith('.')
    || text.startsWith('/')
    || text.startsWith('\\')
    || /^[A-Za-z]:[\\/]/.test(text)
    || text.includes('@')
    || text.includes(':')
    || text.includes('\\')
    || !text.includes('/')
  ) {
    return null
  }

  const hashAt = text.indexOf('#')
  const repoPart = hashAt >= 0 ? text.slice(0, hashAt) : text
  const ref = hashAt >= 0 ? text.slice(hashAt + 1) : ''
  // 类似 dist/plugin.tgz 的相对归档路径不能误判为 GitHub 简写
  if (LOCAL_ARCHIVE_EXT_RE.test(repoPart)) return null

  const parts = repoPart.split('/')
  if (parts.length !== 2) return null
  if (!parts[0] || !parts[1]) return null

  const owner = parts[0]
  const repo = parts[1].replace(/\.git$/i, '')
  if (!isValidGithubOwner(owner) || !isValidGithubRepo(repo)) {
    throw new Error('GitHub 仓库格式不合法：请填写形如 owner/repo 或 https://github.com/owner/repo 的地址')
  }
  if (ref && !isValidGithubRef(ref)) {
    throw new Error('GitHub 分支或标签名不合法')
  }
  return { owner, repo, ref, explicitGithub: false, input: text }
}

/** 从 gzip 压缩的 npm tarball（.tgz）中安全提取顶层 package.json（零第三方依赖）。 */
function readTarballPackageJson(buffer) {
  const tar = gunzipSync(buffer, { maxOutputLength: MAX_LOCAL_TARBALL_BYTES })
  let offset = 0
  let paxPath = ''
  let gnuLongName = ''
  let fallback = null

  while (offset + TAR_BLOCK <= tar.length) {
    const header = tar.subarray(offset, offset + TAR_BLOCK)
    if (header.every((byte) => byte === 0)) break
    const sizeText = header.subarray(124, 136).toString('ascii').replace(NUL_TAIL_RE, '').trim()
    const size = parseInt(sizeText || '0', 8)
    if (!Number.isFinite(size) || size < 0) break
    const typeFlag = String.fromCharCode(header[156] || 48)
    const dataStart = offset + TAR_BLOCK
    const dataEnd = dataStart + size
    if (dataEnd > tar.length) break

    if (typeFlag === 'x') {
      const match = PAX_PATH_RE.exec(tar.subarray(dataStart, dataEnd).toString('utf8'))
      paxPath = match ? match[1] : ''
    } else if (typeFlag === 'L') {
      gnuLongName = tar.subarray(dataStart, dataEnd).toString('utf8').replace(NUL_TAIL_RE, '')
    } else if (typeFlag === 'g') {
      // 全局 PAX 头不对应具体文件
    } else {
      const namePart = header.subarray(0, 100).toString('utf8').replace(NUL_TAIL_RE, '')
      const prefixPart = header.subarray(345, 500).toString('utf8').replace(NUL_TAIL_RE, '')
      const rawName = (paxPath || gnuLongName || (prefixPart ? `${prefixPart}/${namePart}` : namePart))
        .replace(/\\/g, '/')
        .replace(/^\.\//, '')
      paxPath = ''
      gnuLongName = ''

      const isRegular = typeFlag === '0' || typeFlag === '\0'
      if (isRegular && size > 0 && size <= MAX_MANIFEST_BYTES) {
        const parts = rawName.split('/').filter(Boolean)
        const isRootManifest = (parts.length === 1 && parts[0] === 'package.json')
          || (parts.length === 2 && parts[1] === 'package.json')
        if (isRootManifest) {
          const text = tar.subarray(dataStart, dataEnd).toString('utf8')
          if (rawName === 'package/package.json' || rawName === 'package.json') return JSON.parse(text)
          if (!fallback) fallback = text
        }
      }
    }
    offset = dataStart + Math.ceil(size / TAR_BLOCK) * TAR_BLOCK
  }
  return fallback ? JSON.parse(fallback) : null
}

/**
 * 识别未带 `pkg@` 前缀的裸本地插件目录或 `.tgz` 路径，并从 package.json 提取包名。
 * 这样用户在「加入插件」弹窗里直接粘贴 `.tgz` 或本地插件目录路径时也能一键加入实例，
 * 而不必手写 `包名@file:/绝对路径`。
 */
export function resolveLocalPluginSpec(input) {
  if (typeof input !== 'string') return null
  const text = input.trim()
  if (!text) return null

  let protocol = ''
  let rawPath = ''
  const protoMatch = /^(file:|link:|portal:)(.+)$/i.exec(text)
  if (protoMatch) {
    protocol = protoMatch[1].toLowerCase()
    rawPath = protoMatch[2].trim()
  } else if (isAbsolute(text) || win32.isAbsolute(text) || /^\.{1,2}[\\/]/.test(text)) {
    protocol = 'file:'
    rawPath = text
  } else if (TARBALL_EXT_RE.test(text) && !text.includes('@') && !/^https?:\/\//i.test(text)) {
    protocol = 'file:'
    rawPath = text
  } else {
    return null
  }

  if (!isAbsolute(rawPath) && !win32.isAbsolute(rawPath)) {
    throw new Error('本地插件请写绝对路径（实例会写进不同的配置目录，相对路径在每个目录里指的地方都不一样）')
  }
  if (/[\x00-\x1f\x7f]/.test(rawPath)) {
    throw new Error('本地插件路径包含非法字符')
  }
  if (!existsSync(rawPath)) {
    throw new Error(`找不到本地插件路径：${rawPath}`)
  }

  let stat
  try {
    stat = statSync(rawPath)
  } catch {
    throw new Error(`无法读取本地插件路径：${rawPath}`)
  }

  let manifest = null
  if (stat.isDirectory()) {
    const pkgFile = join(rawPath, 'package.json')
    if (!existsSync(pkgFile)) {
      throw new Error(`本地插件目录缺少 package.json：${rawPath}`)
    }
    try {
      manifest = JSON.parse(readFileSync(pkgFile, 'utf8'))
    } catch {
      throw new Error(`本地插件目录的 package.json 格式无效：${pkgFile}`)
    }
  } else if (stat.isFile()) {
    if (!TARBALL_EXT_RE.test(rawPath)) {
      throw new Error('本地插件仅支持包含 package.json 的目录或 .tgz 压缩包')
    }
    if (stat.size > MAX_LOCAL_TARBALL_BYTES) {
      throw new Error('本地插件压缩包过大（上限 64 MB）')
    }
    try {
      manifest = readTarballPackageJson(readFileSync(rawPath))
    } catch {
      throw new Error(`无法从本地 .tgz 包读取 package.json：${rawPath}`)
    }
    if (!manifest) {
      throw new Error(`本地 .tgz 包内找不到 package.json：${rawPath}`)
    }
  } else {
    throw new Error(`本地插件路径既不是目录也不是文件：${rawPath}`)
  }

  const rawName = typeof manifest?.name === 'string' ? manifest.name.trim() : ''
  if (!rawName) {
    throw new Error('本地插件的 package.json 缺少有效的 name 字段')
  }
  if (!isValidNpmPackageName(rawName)) {
    throw new Error(`本地插件的包名「${rawName.slice(0, 64)}」不符合 npm 包名规范`)
  }
  if (PROTECTED_PACKAGE_RE.test(rawName)) {
    throw new Error('官方组件随 DSH 安装，不能单独添加')
  }

  // Windows 反斜杠换成正斜杠：file:C:\x 在 pnpm 的 URL 解析里会把盘符吃掉
  const coord = `${protocol}${rawPath.replace(/\\/g, '/')}`
  return {
    kind: 'local',
    name: rawName,
    source: 'local',
    spec: `${rawName}@${coord}`,
    envSpec: `${rawName}@${coord}`,
    installSpec: coord,
  }
}

// ---- 插件完整详情读取（已安装本地包 + 精选/市场元数据 + 按需 README 优雅降级）----

const MAX_PLUGIN_README_BYTES = 256 * 1024
const MAX_NPM_LATEST_BYTES = 512 * 1024
const PLUGIN_REMOTE_DETAIL_TTL_MS = 10 * 60 * 1000
const PLUGIN_REMOTE_DETAIL_CACHE_MAX = 200
const README_NAME_PRIORITY = ['readme.md', 'readme.markdown', 'readme.txt', 'readme']

const pluginRemoteDetailCache = new Map()

export function clearPluginDetailCache() {
  pluginRemoteDetailCache.clear()
}

function setPluginRemoteDetailCache(key, entry) {
  if (pluginRemoteDetailCache.has(key)) pluginRemoteDetailCache.delete(key)
  pluginRemoteDetailCache.set(key, entry)
  while (pluginRemoteDetailCache.size > PLUGIN_REMOTE_DETAIL_CACHE_MAX) {
    const oldest = pluginRemoteDetailCache.keys().next().value
    pluginRemoteDetailCache.delete(oldest)
  }
}

function cleanFullText(value) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
}

function cleanSafeHttpUrl(raw) {
  const text = String(raw || '').trim()
  if (!text) return ''
  try {
    const parsed = new URL(text)
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return parsed.href
  } catch {
    // 非法 URL 一律丢弃
  }
  return ''
}

function normalizeRepositoryUrl(repo) {
  const raw = typeof repo === 'string'
    ? repo.trim()
    : (repo && typeof repo === 'object' && typeof repo.url === 'string' ? repo.url.trim() : '')
  if (!raw) return ''
  if (/^git@github\.com:([^/\s]+)\/([^/\s#?]+?)(?:\.git)?$/i.test(raw)) {
    const m = /^git@github\.com:([^/\s]+)\/([^/\s#?]+?)(?:\.git)?$/i.exec(raw)
    if (isValidGithubOwner(m[1]) && isValidGithubRepo(m[2])) {
      return `https://github.com/${m[1]}/${m[2]}`
    }
    return ''
  }
  if (/^github:/i.test(raw)) {
    const parts = raw.slice('github:'.length).split('#')[0].split('/')
    if (parts.length === 2 && isValidGithubOwner(parts[0]) && isValidGithubRepo(parts[1].replace(/\.git$/i, ''))) {
      return `https://github.com/${parts[0]}/${parts[1].replace(/\.git$/i, '')}`
    }
    return ''
  }
  const stripped = raw.replace(/^git\+/i, '').replace(/\.git(?=[#?]|$)/i, '')
  const safe = cleanSafeHttpUrl(stripped)
  if (safe) return safe
  // `owner/repo` 简写（package.json 常见 repository 写法）
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(raw)) {
    const [owner, name] = raw.split('/')
    if (isValidGithubOwner(owner) && isValidGithubRepo(name)) {
      return `https://github.com/${owner}/${name}`
    }
  }
  return ''
}

function extractGithubRepoFromAny(value) {
  const text = String(value || '').trim()
  if (!text) return null
  // 处理 pkg@github:owner/repo 或 pkg@git+https://github.com/owner/repo.git#commit
  const atGithub = /@(github:[^\s]+|git\+https?:\/\/github\.com\/[^\s]+)/i.exec(text)
  const candidate = atGithub ? atGithub[1] : text
  try {
    const parsed = parseGithubPluginSource(candidate.split('&')[0])
    if (parsed && parsed.owner && parsed.repo) return { owner: parsed.owner, repo: parsed.repo }
  } catch {
    // 非 GitHub 地址，忽略
  }
  const normalized = normalizeRepositoryUrl(candidate)
  if (normalized) {
    try {
      const parsed = parseGithubPluginSource(normalized)
      if (parsed && parsed.owner && parsed.repo) return { owner: parsed.owner, repo: parsed.repo }
    } catch {
      // 忽略
    }
  }
  return null
}

function normalizeAuthorText(author) {
  if (typeof author === 'string') return author.trim()
  if (!author || typeof author !== 'object' || Array.isArray(author)) return ''
  const name = typeof author.name === 'string' ? author.name.trim() : ''
  const email = typeof author.email === 'string' ? author.email.trim() : ''
  if (name && email) return `${name} <${email}>`
  return name || email
}

function normalizeLicenseText(license) {
  if (typeof license === 'string') return license.trim()
  if (license && typeof license === 'object' && typeof license.type === 'string') return license.type.trim()
  return ''
}

function safeDepsObject(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {}
  const out = {}
  for (const [k, v] of Object.entries(obj)) {
    if (!k || RESERVED_PROP_NAMES.has(k)) continue
    out[k] = String(v ?? '')
  }
  return out
}

function readFileBoundedUtf8(filePath, maxBytes) {
  const stat = statSync(filePath)
  if (!stat.isFile()) return { text: '', truncated: false }
  const toRead = Math.min(stat.size, maxBytes)
  const buf = Buffer.alloc(toRead)
  const fd = openSync(filePath, 'r')
  try {
    let offset = 0
    while (offset < toRead) {
      const bytes = readSync(fd, buf, offset, toRead - offset, offset)
      if (bytes <= 0) break
      offset += bytes
    }
    return {
      text: buf.subarray(0, offset).toString('utf8'),
      truncated: stat.size > maxBytes,
    }
  } finally {
    closeSync(fd)
  }
}

/** 在插件包根目录大小写不敏感匹配 README 文件，严格校验 realpath 防止符号链接路径穿越，上限 256 KiB。 */
function readLocalPluginReadme(pkgDir, maxBytes = MAX_PLUGIN_README_BYTES) {
  try {
    const pkgRealRoot = realpathSync(pkgDir)
    const entries = readdirSync(pkgRealRoot, { withFileTypes: true })
    let best = null
    let bestRank = 99
    for (const entry of entries) {
      const lower = entry.name.toLowerCase()
      const rank = README_NAME_PRIORITY.indexOf(lower)
      if (rank < 0 || rank >= bestRank) continue
      best = entry.name
      bestRank = rank
    }
    if (!best) return { readme: '', readmeFile: '', readmeTruncated: false }
    const candidate = join(pkgRealRoot, best)
    const targetReal = realpathSync(candidate)
    const inside = relative(pkgRealRoot, targetReal)
    if (!inside || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
      return { readme: '', readmeFile: '', readmeTruncated: false }
    }
    const { text, truncated } = readFileBoundedUtf8(targetReal, maxBytes)
    return { readme: text, readmeFile: best, readmeTruncated: truncated }
  } catch {
    return { readme: '', readmeFile: '', readmeTruncated: false }
  }
}

function readLocaleMeta(pkgRealRoot, codes) {
  for (const code of codes) {
    try {
      const candidate = join(pkgRealRoot, 'locale', `${code}.json`)
      if (!existsSync(candidate)) continue
      const targetReal = realpathSync(candidate)
      const inside = relative(pkgRealRoot, targetReal)
      if (!inside || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) continue
      const parsed = JSON.parse(readFileSync(targetReal, 'utf8'))
      if (parsed?.meta && typeof parsed.meta === 'object') return parsed.meta
    } catch {
      // 忽略单个损坏或缺失的 locale 文件
    }
  }
  return null
}

async function readResponseBoundedText(res, maxBytes) {
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader()
    const chunks = []
    let total = 0
    let truncated = false
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value)
        if (total + chunk.length > maxBytes) {
          const remain = maxBytes - total
          if (remain > 0) chunks.push(chunk.subarray(0, remain))
          truncated = true
          try { await reader.cancel() } catch { /* ignore */ }
          break
        }
        chunks.push(chunk)
        total += chunk.length
      }
    } finally {
      try { reader.releaseLock() } catch { /* ignore */ }
    }
    return { text: Buffer.concat(chunks).toString('utf8'), truncated }
  }
  const raw = await res.text()
  const buf = Buffer.from(raw, 'utf8')
  if (buf.length <= maxBytes) return { text: raw, truncated: false }
  return { text: buf.subarray(0, maxBytes).toString('utf8'), truncated: true }
}

async function fetchRemotePluginSupplement({
  pkgName,
  repository,
  homepage,
  installSpec,
  registryUrl,
  updateSource,
  fetchFn,
  timeoutMs,
  now = Date.now,
}) {
  const cacheKey = `${pkgName}\0${repository || installSpec || ''}`
  const hit = pluginRemoteDetailCache.get(cacheKey)
  if (hit && now() - hit.fetchedAt < PLUGIN_REMOTE_DETAIL_TTL_MS) {
    return hit.data
  }

  const doFetch = fetchFn || (await import('./proxy.js')).netFetch
  const { curatedUrlCandidates } = await import('./curated-plugins.js')
  const deadline = now() + Math.max(1000, timeoutMs)
  const out = {
    version: '',
    description: '',
    author: '',
    license: '',
    homepage: '',
    repository: '',
    keywords: [],
    dependencies: {},
    peerDependencies: {},
    readme: '',
    readmeFile: '',
    readmeTruncated: false,
    readmeSource: '',
  }

  let ghRepo = extractGithubRepoFromAny(repository)
    || extractGithubRepoFromAny(homepage)
    || extractGithubRepoFromAny(installSpec)
  let repoDir = ''

  const isLocalOrGitOnly = /^(?:file:|link:|portal:)/i.test(String(installSpec || ''))
    || /@(?:file:|link:|portal:|git\+|github:)/i.test(String(installSpec || ''))

  // 1. 若属于 npm 包，短超时查一次 `<registry>/<pkg>/latest` 补全 author/license/repository/keywords
  if (!isLocalOrGitOnly && !PROTECTED_PACKAGE_RE.test(pkgName) && now() < deadline) {
    const baseReg = String(registryUrl || 'https://registry.npmjs.org').replace(/\/+$/, '')
    const latestUrl = `${baseReg}/${encodeURIComponent(pkgName).replace(/%2F/gi, '/')}/latest`
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), Math.max(500, Math.min(2500, deadline - now())))
    try {
      const res = await doFetch(latestUrl, {
        headers: { accept: 'application/json' },
        signal: controller.signal,
      })
      if (res.ok) {
        const { text } = await readResponseBoundedText(res, MAX_NPM_LATEST_BYTES)
        const doc = JSON.parse(text)
        if (doc && typeof doc === 'object') {
          out.version = typeof doc.version === 'string' ? doc.version : ''
          out.description = cleanFullText(doc.description)
          out.author = normalizeAuthorText(doc.author)
          out.license = normalizeLicenseText(doc.license)
          out.homepage = cleanSafeHttpUrl(doc.homepage)
          out.repository = normalizeRepositoryUrl(doc.repository)
          if (doc.repository && typeof doc.repository === 'object' && typeof doc.repository.directory === 'string') {
            const cleanDir = doc.repository.directory.trim().replace(/^\/+|\/+$/g, '')
            if (cleanDir && !cleanDir.includes('..') && /^[A-Za-z0-9._/-]+$/.test(cleanDir)) {
              repoDir = cleanDir
            }
          }
          out.keywords = Array.isArray(doc.keywords)
            ? doc.keywords.filter((k) => typeof k === 'string' && k.trim()).map((k) => k.trim())
            : []
          out.dependencies = safeDepsObject(doc.dependencies)
          out.peerDependencies = safeDepsObject(doc.peerDependencies)
          if (typeof doc.readme === 'string' && doc.readme.trim()) {
            const buf = Buffer.from(doc.readme, 'utf8')
            out.readme = buf.length > MAX_PLUGIN_README_BYTES ? buf.subarray(0, MAX_PLUGIN_README_BYTES).toString('utf8') : doc.readme
            out.readmeFile = 'README.md'
            out.readmeTruncated = buf.length > MAX_PLUGIN_README_BYTES
            out.readmeSource = 'npm'
          }
          if (!ghRepo) {
            ghRepo = extractGithubRepoFromAny(out.repository) || extractGithubRepoFromAny(out.homepage)
          }
        }
      }
    } catch {
      // 短超时或网络不可用时静默降级
    } finally {
      clearTimeout(timer)
    }
  }

  // 2. 若仍缺 README：
  //    - npm 包优先尝试 jsDelivr 读取随包发布的自身 README.md（避免 monorepo 仓库误读根 README）
  //    - 再回退 GitHub 镜像链（优先使用 package.json 的 repository.directory 子目录）
  if (!out.readme && !isLocalOrGitOnly && !PROTECTED_PACKAGE_RE.test(pkgName) && now() < deadline) {
    const cdnUrls = [
      `https://fastly.jsdelivr.net/npm/${pkgName}/README.md`,
      `https://cdn.jsdelivr.net/npm/${pkgName}/README.md`,
    ]
    for (const candidate of cdnUrls) {
      if (now() >= deadline) break
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), Math.max(500, Math.min(2000, deadline - now())))
      try {
        const res = await doFetch(candidate, {
          headers: { accept: 'text/plain, text/markdown, */*' },
          signal: controller.signal,
        })
        if (res.status === 404) break
        if (!res.ok) continue
        const { text, truncated } = await readResponseBoundedText(res, MAX_PLUGIN_README_BYTES)
        if (/^\s*(?:<!doctype\s+html|<html\b)/i.test(text)) continue
        if (text.trim()) {
          out.readme = text
          out.readmeFile = 'README.md'
          out.readmeTruncated = truncated
          out.readmeSource = 'npm'
          break
        }
      } catch {
        // 尝试下一个源
      } finally {
        clearTimeout(timer)
      }
    }
  }

  if (!out.readme && ghRepo && now() < deadline) {
    const subPath = repoDir ? `${repoDir}/README.md` : 'README.md'
    const rawUrl = `https://raw.githubusercontent.com/${ghRepo.owner}/${ghRepo.repo}/HEAD/${subPath}`
    const candidates = curatedUrlCandidates(rawUrl, updateSource)
    for (const candidate of candidates) {
      if (now() >= deadline) break
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), Math.max(500, Math.min(2500, deadline - now())))
      try {
        const res = await doFetch(candidate, {
          headers: { accept: 'text/plain, text/markdown, */*' },
          signal: controller.signal,
        })
        if (res.status === 404) break
        if (!res.ok) continue
        const { text, truncated } = await readResponseBoundedText(res, MAX_PLUGIN_README_BYTES)
        if (/^\s*(?:<!doctype\s+html|<html\b)/i.test(text)) continue
        if (text.trim()) {
          out.readme = text
          out.readmeFile = 'README.md'
          out.readmeTruncated = truncated
          out.readmeSource = 'github'
          break
        }
      } catch {
        // 尝试下一个镜像
      } finally {
        clearTimeout(timer)
      }
    }
  }

  if (out.readme || out.version || out.description) {
    setPluginRemoteDetailCache(cacheKey, { fetchedAt: now(), data: out })
  }
  return out
}

/**
 * 读取插件完整详情（已安装 / 精选 / 插件市场统一接口）：
 * - 已安装：读 `node_modules/<pkg>/package.json`（完整未截断描述、中英本地化、version、author、license、
 *   homepage、repository、keywords、dependencies、peerDependencies、dsh 元数据）、启停/挂载状态、`pkgDir`、
 *   以及大小写不敏感的包内 `README.md`（限 256 KiB，严格防路径穿越）；
 * - 精选/市场：整合 `curated-plugins` + `plugin-market` 缓存元数据，按需短超时拉取 npm/GitHub README（失败优雅降级）。
 */
export async function readPluginDetail({
  dshHome = '',
  profile = 'web',
  profileDir = '',
  envId = '',
  name = '',
  source = '',
  lang = 'zh',
  curatedPlugin = null,
  curatedPlugins = null,
  marketEntry = null,
  desktopEnhance = null,
  envSpec = '',
  inEnvironment = null,
  registryUrl = '',
  updateSource = 'mirror',
  fetchFn = null,
  readmeTimeoutMs = 4500,
  skipRemoteReadme = false,
  now = Date.now,
} = {}) {
  const pkgName = String(name || '').trim()
  if (!pkgName || !isValidNpmPackageName(pkgName)) {
    throw new Error(`插件名不合法：${pkgName.slice(0, 64) || '（空）'}`)
  }

  const resolvedProfileDir = profileDir || (dshHome ? profileDirOf(dshHome, profile || 'web') : '')
  let installed = false
  let enabled = false
  let mounted = false
  let toggleable = false
  let reason = ''
  let official = PROTECTED_PACKAGE_RE.test(pkgName)
  let ids = []
  let pkgDir = ''

  let localVersion = ''
  let titleZh = ''
  let titleEn = ''
  let descZh = ''
  let descEn = ''
  let localAuthor = ''
  let localLicense = ''
  let localHomepage = ''
  let localRepository = ''
  let localKeywords = []
  let localDeps = {}
  let localPeerDeps = {}
  let localDsh = null
  let localIcon = ''
  let readme = ''
  let readmeFile = ''
  let readmeTruncated = false
  let readmeSource = ''

  if (resolvedProfileDir) {
    const nmResolved = resolve(resolvedProfileDir, 'node_modules')
    const candidatePkgDir = resolve(nmResolved, pkgName)
    const relToNm = relative(nmResolved, candidatePkgDir)
    if (!relToNm || relToNm === '..' || relToNm.startsWith(`..${sep}`) || isAbsolute(relToNm)) {
      throw new Error('插件路径越界')
    }

    const listed = listPlugins(resolvedProfileDir, { lang, includeIcons: true })
    const hit = listed.plugins.find((item) => item.name === pkgName) || null
    if (hit) {
      installed = true
      enabled = hit.enabled
      mounted = hit.mounted
      toggleable = hit.toggleable
      reason = hit.reason
      official = hit.official
      ids = Array.isArray(hit.ids) ? [...hit.ids] : []
      localVersion = hit.version || ''
      localIcon = hit.icon || ''
    }

    const pkgJsonPath = join(candidatePkgDir, 'package.json')
    if (existsSync(pkgJsonPath)) {
      installed = true
      pkgDir = candidatePkgDir
      if (!ids.length) ids = packageRowIds(resolvedProfileDir, pkgName)
      try {
        const pkgRealRoot = realpathSync(candidatePkgDir)
        const manifest = JSON.parse(readFileSync(join(pkgRealRoot, 'package.json'), 'utf8'))
        const zhMeta = readLocaleMeta(pkgRealRoot, ['zh', 'zh-CN', 'zh-Hans'])
        const enMeta = readLocaleMeta(pkgRealRoot, ['en', 'en-US'])
        localVersion = String(manifest.version || localVersion || '')
        titleZh = cleanFullText(zhMeta?.title) || cleanFullText(manifest.meta?.title) || cleanFullText(manifest.dshhub?.displayName)
        titleEn = cleanFullText(enMeta?.title) || cleanFullText(manifest.meta?.titleEn)
        descZh = cleanFullText(zhMeta?.description)
          || cleanFullText(manifest.meta?.description)
          || cleanFullText(manifest.dshhub?.summary)
          || cleanFullText(manifest.description)
        descEn = cleanFullText(enMeta?.description)
          || cleanFullText(manifest.meta?.descriptionEn)
          || cleanFullText(manifest.description)
        localAuthor = normalizeAuthorText(manifest.author)
        localLicense = normalizeLicenseText(manifest.license)
        localHomepage = cleanSafeHttpUrl(manifest.homepage)
        localRepository = normalizeRepositoryUrl(manifest.repository)
        const rawKeywords = Array.isArray(manifest.keywords)
          ? manifest.keywords
          : (Array.isArray(manifest.dshhub?.keywords) ? manifest.dshhub.keywords : [])
        localKeywords = rawKeywords.filter((k) => typeof k === 'string' && k.trim()).map((k) => k.trim())
        localDeps = safeDepsObject(manifest.dependencies)
        localPeerDeps = safeDepsObject(manifest.peerDependencies)
        localDsh = manifest.dsh && typeof manifest.dsh === 'object' && !Array.isArray(manifest.dsh) ? manifest.dsh : null
        if (!localIcon) localIcon = readPluginIconInfo(candidatePkgDir, manifest).icon
      } catch {
        // package.json 损坏时仍返回基础字段，不影响页面展示
      }

      const localReadme = readLocalPluginReadme(candidatePkgDir, MAX_PLUGIN_README_BYTES)
      if (localReadme.readme) {
        readme = localReadme.readme
        readmeFile = localReadme.readmeFile
        readmeTruncated = localReadme.readmeTruncated
        readmeSource = 'local'
      }
    }
  }

  const curated = curatedPlugin
    || (Array.isArray(curatedPlugins) ? curatedPlugins.find((item) => item?.name === pkgName) || null : null)
  const market = marketEntry && typeof marketEntry === 'object' ? marketEntry : null
  const desktop = desktopEnhance && typeof desktopEnhance === 'object' ? desktopEnhance : null

  const cleanSource = ['installed', 'curated', 'market'].includes(String(source || '').trim())
    ? String(source).trim()
    : (installed ? 'installed' : curated ? 'curated' : market ? 'market' : '')

  const installSpec = String(curated?.installSpec || market?.installSpec || desktop?.installSpec || pkgName)
  let version = localVersion || String(market?.version || '')
  let author = localAuthor || String(market?.author || '')
  let license = localLicense
  let homepage = localHomepage || cleanSafeHttpUrl(market?.homepage)
  let repository = localRepository
    || normalizeRepositoryUrl(market?.repository)
    || (() => {
      const gh = extractGithubRepoFromAny(installSpec)
      return gh ? `https://github.com/${gh.owner}/${gh.repo}` : ''
    })()
  let keywords = localKeywords.length
    ? localKeywords
    : (Array.isArray(market?.keywords) ? market.keywords.filter((k) => typeof k === 'string' && k.trim()) : [])
  let dependencies = localDeps
  let peerDependencies = localPeerDeps

  const isEn = lang === 'en'
  let description = isEn
    ? (descEn || curated?.descriptionEn || market?.description || descZh || curated?.description || '')
    : (descZh || curated?.description || market?.description || descEn || '')
  const descriptionEn = descEn || curated?.descriptionEn || ''
  const title = isEn
    ? (titleEn || curated?.titleEn || curated?.title || titleZh || market?.title || desktop?.label || pkgName)
    : (titleZh || curated?.title || market?.title || desktop?.label || pkgName)
  const titleEnOut = titleEn || curated?.titleEn || ''

  // 精选/市场插件（未在本地读到 README 时）按需短超时补拉远端元数据/README，失败静默降级；
  // 已安装插件仅读本地 package.json 与包内 README，避免私有/本地插件无 README 时阻塞等外网
  const shouldFetchRemote = !readme
    && !skipRemoteReadme
    && !official
    && (!installed || cleanSource === 'curated' || cleanSource === 'market')
  if (shouldFetchRemote) {
    const remote = await fetchRemotePluginSupplement({
      pkgName,
      repository,
      homepage,
      installSpec,
      registryUrl,
      updateSource,
      fetchFn,
      timeoutMs: readmeTimeoutMs,
      now,
    })
    if (!version && remote.version) version = remote.version
    if (!description && remote.description) description = remote.description
    if (!author && remote.author) author = remote.author
    if (!license && remote.license) license = remote.license
    if (!homepage && remote.homepage) homepage = remote.homepage
    if (!repository && remote.repository) repository = remote.repository
    if (!keywords.length && remote.keywords.length) keywords = remote.keywords
    if (!Object.keys(dependencies).length && Object.keys(remote.dependencies).length) dependencies = remote.dependencies
    if (!Object.keys(peerDependencies).length && Object.keys(remote.peerDependencies).length) peerDependencies = remote.peerDependencies
    if (remote.readme) {
      readme = remote.readme
      readmeFile = remote.readmeFile
      readmeTruncated = remote.readmeTruncated
      readmeSource = remote.readmeSource
    }
  }

  const sourceTag = String(
    curated?.sourceTag
    || (market?.sourceType === 'git' ? 'GitHub' : (market ? 'Market' : (desktop ? 'Official' : '')))
  )
  const badge = official
    ? (isEn ? 'Official' : '官方')
    : (curated?.sourceTag
      || (curated?.stars >= 5 ? (isEn ? 'Curated' : '精选') : '')
      || (desktop ? (isEn ? 'Desktop' : '桌面增强') : ''))

  return {
    ok: true,
    name: pkgName,
    source: cleanSource,
    profile: profile || '',
    envId: envId || '',
    title,
    titleEn: titleEnOut,
    version,
    description,
    descriptionEn,
    author,
    license,
    homepage,
    repository,
    keywords,
    dependencies,
    peerDependencies,
    dsh: localDsh,
    installed,
    enabled,
    mounted,
    toggleable,
    reason,
    official,
    ids,
    pkgDir,
    installSpec,
    ...(envSpec ? { envSpec } : {}),
    ...(inEnvironment !== null ? { inEnvironment: Boolean(inEnvironment) } : {}),
    category: String(curated?.category || market?.category || ''),
    categoryTitle: String(market?.categoryTitle || ''),
    stars: Number(curated?.stars) || 0,
    badge,
    sourceTag,
    icon: localIcon || String(market?.icon || curated?.icon || ''),
    readme,
    readmeFile,
    readmeTruncated,
    readmeSource,
  }
}
