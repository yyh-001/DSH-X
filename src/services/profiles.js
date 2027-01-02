/**
 * Profile（配置环境）的列举、创建/复制、重命名与本地路径依赖重定向服务。
 *
 * 从 `src/server.js` 抽离：
 * - `TEMPLATE_PROFILES`、`initializedProfiles`、`rebaseLocalDeps` 为纯函数/常量直接导出；
 * - 涉及并发锁、设置更新、整合包撤销记录迁移与重装依赖的 `listProfiles` / `renameProfile` / `createProfile`
 *   通过 `createProfilesService(deps)` 工厂注入依赖，便于单元测试隔离。
 */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileManager as defaultFileManager } from '../filemanager.js'
import {
  saveSettings as defaultSaveSettings,
  safeDshHome,
  safeEnvironmentPorts,
  safeInstancePorts,
  safeLaunchPresets,
  safeProfile,
} from '../settings.js'

export const TEMPLATE_PROFILES = ['web', 'headless', 'acp', 'sdk', 'sdk-minimal']

/** 磁盘上真的初始化过（目录里有 package.json）的 profile；不补默认名，环境迁移只认这些。 */
export function initializedProfiles(root) {
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name !== 'node_modules' && !entry.name.startsWith('.') && existsSync(join(root, entry.name, 'package.json')))
      .map((entry) => entry.name)
      .sort()
  } catch {
    return [] // 还没有 profiles 目录
  }
}

/**
 * 清单里的本地依赖（file: / link: / portal:）跟着 Profile 换位置。
 *
 * 相对路径以清单所在目录为基准——复制到另一个 Profile（甚至另一个用户目录）后，
 * 原样的 `link:../../plugins/x` 会指到不存在的目录，插件直接断。
 * 目标在旧目录里面的改成新目录下的对应位置；在旧目录外面的保留绝对路径，
 * 这样跨 home 的工作区仍指回原处，而不是复制完就坏。
 */
export function rebaseLocalDeps(manifest, fromDir, toDir) {
  let changed = false
  for (const key of ['dependencies', 'devDependencies', 'optionalDependencies']) {
    for (const [pkg, spec] of Object.entries(manifest?.[key] || {})) {
      const local = typeof spec === 'string' ? /^(file|link|portal):(.+)$/.exec(spec) : null
      if (!local) continue
      const target = isAbsolute(local[2]) ? local[2] : resolve(fromDir, local[2])
      // 前缀要带分隔符：`dsh-profiles-old` 不算 `dsh-profiles` 下面
      const inside = target.startsWith(`${fromDir}${sep}`)
      // 一律写成 /：pnpm 把 file:/link: 当 URL 解析，`file:C:\x` 会把盘符吃掉
      const nextPath = (inside ? join(toDir, relative(fromDir, target)) : target).replaceAll('\\', '/')
      const value = `${local[1]}:${nextPath}`
      if (value === spec) continue
      manifest[key][pkg] = value
      changed = true
    }
  }
  return changed
}

/**
 * 新建空白配置 / 安装市场应用时允许自动继承的模型条目白名单。
 *
 * 精确 id 与 name 对照上游 `@deepseek-ai/dsh@0.3.0-rc.4` 的 `dsh-base/cordis.patch.yml`：
 * - `llm-pi-ai` (`@deepseek-ai/dsh-llm-pi-ai`)：第三方/自定义模型 provider 路由（含 `providers`）
 * - `llm-deepseek` (`@deepseek-ai/dsh-llm-deepseek-api-key`)：官方 DeepSeek API 自定义端点/凭据引用名
 * - `agent-default-model` (`@deepseek-ai/dsh-agent-default-model`)：默认选中模型（`provider` + `model`，均必填）
 *
 * 严禁放行 `permission` / `sandbox-policy` / `approval` / `web-search` / `ui-chat` / `mcp` / `shell` 等条目，
 * 也绝不读取 `.credentials.yaml` 或 `.env`。
 */
const SEED_MODEL_ENTRIES = Object.freeze([
  {
    id: 'llm-pi-ai',
    name: '@deepseek-ai/dsh-llm-pi-ai',
    isValidConfig: hasNonEmptyProviders,
  },
  {
    id: 'llm-deepseek',
    name: '@deepseek-ai/dsh-llm-deepseek-api-key',
    isValidConfig: hasTopLevelMappingKey,
  },
  {
    id: 'agent-default-model',
    name: '@deepseek-ai/dsh-agent-default-model',
    isValidConfig: hasDefaultModelSelection,
  },
])

const SEED_MODEL_ENTRY_MAP = new Map(SEED_MODEL_ENTRIES.map((entry) => [entry.id, entry]))

function leadingSpaces(line) {
  let n = 0
  while (n < line.length && line[n] === ' ') n += 1
  return n
}

function hasTabIndent(line) {
  return /^[ \t]*\t/.test(line)
}

function stripInlineComment(raw) {
  let quote = ''
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]
    if (quote) {
      if (quote === '"' && ch === '\\') { i += 1; continue }
      if (quote === "'" && ch === "'" && raw[i + 1] === "'") { i += 1; continue }
      if (ch === quote) quote = ''
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; continue }
    if (ch === '#' && (i === 0 || /\s/.test(raw[i - 1]))) return raw.slice(0, i)
  }
  return raw
}

function unquoteYamlScalar(raw) {
  const text = stripInlineComment(String(raw ?? '')).trim()
  if (text.length >= 2 && text.startsWith("'") && text.endsWith("'")) {
    return text.slice(1, -1).replaceAll("''", "'")
  }
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    try { return JSON.parse(text) } catch { return text.slice(1, -1) }
  }
  return text
}

/** 解析单行 YAML 映射键（不处理流式对象；冒号后必须接行尾或空白）。 */
function parseMappingLine(line) {
  if (hasTabIndent(line)) return null
  const indent = leadingSpaces(line)
  const trimmed = line.slice(indent)
  if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('-')) return null
  if (trimmed[0] === '"' || trimmed[0] === "'") {
    const quote = trimmed[0]
    let i = 1
    while (i < trimmed.length) {
      if (quote === '"' && trimmed[i] === '\\') { i += 2; continue }
      if (quote === "'" && trimmed[i] === "'" && trimmed[i + 1] === "'") { i += 2; continue }
      if (trimmed[i] === quote) break
      i += 1
    }
    if (i >= trimmed.length) return null
    const colonMatch = /^[ \t]*:(.*)$/.exec(trimmed.slice(i + 1))
    if (!colonMatch) return null
    if (colonMatch[1] && !/^[ \t]/.test(colonMatch[1])) return null
    return { indent, key: unquoteYamlScalar(trimmed.slice(0, i + 1)), rest: colonMatch[1] }
  }
  const match = /^([^:\s][^:]*?)[ \t]*:(.*)$/.exec(trimmed)
  if (!match) return null
  if (match[2] && !/^[ \t]/.test(match[2])) return null
  return { indent, key: match[1].trim(), rest: match[2] }
}

/** 将块级配置行去公共缩进、裁掉尾部属于下一项的注释和空行；遇 Tab 或越界缩进返回空串。 */
function dedentConfigBlock(rawLines, parentIndent) {
  const lines = [...rawLines]
  while (lines.length > 0 && lines[0].trim() === '') lines.shift()
  while (lines.length > 0) {
    const last = lines[lines.length - 1]
    if (last.trim() === '' || (last.trimStart().startsWith('#') && leadingSpaces(last) <= parentIndent)) {
      lines.pop()
    } else {
      break
    }
  }
  let minIndent = Infinity
  for (const line of lines) {
    if (line.trim() === '') continue
    if (hasTabIndent(line)) return ''
    if (line.trimStart().startsWith('#')) continue
    const indent = leadingSpaces(line)
    if (indent <= parentIndent) return ''
    if (indent < minIndent) minIndent = indent
  }
  if (!Number.isFinite(minIndent)) return ''
  return lines
    .map((line) => {
      if (line.trim() === '') return ''
      const indent = leadingSpaces(line)
      return indent >= minIndent ? line.slice(minIndent) : line.trimStart()
    })
    .join('\n')
    .replace(/\n+$/, '')
}

function hasTopLevelMappingKey(body) {
  return body.split('\n').some((line) => {
    const parsed = parseMappingLine(line)
    return Boolean(parsed && parsed.indent === 0)
  })
}

function hasNonEmptyProviders(body) {
  const lines = body.split('\n')
  for (let i = 0; i < lines.length; i += 1) {
    const parsed = parseMappingLine(lines[i])
    if (!parsed || parsed.indent !== 0 || parsed.key !== 'providers') continue
    const inline = stripInlineComment(parsed.rest).trim()
    if (inline) return inline !== 'null' && inline !== '~'
    for (let j = i + 1; j < lines.length; j += 1) {
      const next = lines[j]
      if (next.trim() === '' || next.trimStart().startsWith('#')) continue
      return leadingSpaces(next) > 0
    }
    return false
  }
  return false
}

function hasDefaultModelSelection(body) {
  let hasProvider = false
  let hasModel = false
  for (const line of body.split('\n')) {
    const parsed = parseMappingLine(line)
    if (!parsed || parsed.indent !== 0) continue
    const val = stripInlineComment(parsed.rest).trim()
    if (!val || val === 'null' || val === '~') continue
    if (parsed.key === 'provider') hasProvider = true
    if (parsed.key === 'model') hasModel = true
  }
  return hasProvider && hasModel
}

function extractInlineFlowId(text) {
  const trimmed = String(text ?? '').trim()
  if (!trimmed.startsWith('{')) return ''
  try {
    const parsed = JSON.parse(trimmed)
    return typeof parsed?.id === 'string' ? parsed.id.trim() : ''
  } catch { /* 非严格 JSON 的 YAML 流式对象回退到保守匹配 */ }
  const match = /(?:^|[{,\s])(?:"id"|'id'|id)[ \t]*:[ \t]*("(?:[^"\\]|\\.)+"|'(?:[^']|'')+'|[^,\s}]+)/.exec(trimmed)
  return match ? unquoteYamlScalar(match[1]) : ''
}

/**
 * 解析一份 `cordis.patch.yml` 的顶层序列条目（纯文本保守子集，零外部依赖）：
 * 返回 `ids`（顶层已声明的 override id 集合，用于全局补丁去重）与 `configs`（白名单模型条目的去缩进 config 文本）。
 */
function parseCordisPatchText(patchYamlText, { onWarn = null, sourceLabel = '' } = {}) {
  const ids = new Set()
  const configs = new Map()
  const text = String(patchYamlText ?? '').replace(/^\uFEFF/, '')
  if (!text.trim()) return { ids, configs }
  const lines = text.split(/\r?\n/)

  let start = 0
  while (start < lines.length) {
    const trimmed = lines[start].trim()
    if (!trimmed || trimmed.startsWith('#') || /^---(?:\s|$)/.test(trimmed)) {
      start += 1
      continue
    }
    break
  }
  if (start >= lines.length) return { ids, configs }

  const firstLine = lines[start]
  const firstTrimmed = firstLine.trim()
  if (firstTrimmed === '[]') return { ids, configs }
  if (firstTrimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(lines.slice(start).join('\n'))
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (item && typeof item === 'object' && !Array.isArray(item) && !Object.hasOwn(item, 'insert') && typeof item.id === 'string' && item.id.trim()) {
            ids.add(item.id.trim())
          }
        }
      }
    } catch {
      onWarn?.(`跳过流式/无法解析的补丁文件：${sourceLabel || 'cordis.patch.yml'}`)
    }
    return { ids, configs }
  }

  if (hasTabIndent(firstLine) || !/^-(?:[ \t]|$)/.test(firstTrimmed)) {
    onWarn?.(`补丁文件不是标准块级列表，已安全跳过：${sourceLabel || 'cordis.patch.yml'}`)
    return { ids, configs }
  }

  const seqIndent = leadingSpaces(firstLine)
  const items = []
  let current = null
  for (let i = start; i < lines.length; i += 1) {
    const line = lines[i]
    const trimmed = line.trim()
    if (/^(?:\.\.\.|---)(?:\s|$)/.test(trimmed) && leadingSpaces(line) === 0) break
    if (!hasTabIndent(line) && leadingSpaces(line) === seqIndent && /^-(?:[ \t]|$)/.test(line.slice(seqIndent))) {
      if (current) items.push(current)
      current = [line]
      continue
    }
    if (trimmed && !trimmed.startsWith('#') && !hasTabIndent(line) && leadingSpaces(line) <= seqIndent) {
      onWarn?.(`补丁文件存在越界顶层行，已截断安全跳过：${sourceLabel || 'cordis.patch.yml'}`)
      break
    }
    if (current) current.push(line)
  }
  if (current) items.push(current)

  for (const rawItem of items) {
    const itemLines = [...rawItem]
    while (itemLines.length > 0) {
      const last = itemLines[itemLines.length - 1]
      if (last.trim() === '' || (last.trimStart().startsWith('#') && leadingSpaces(last) <= seqIndent)) {
        itemLines.pop()
      } else {
        break
      }
    }
    if (!itemLines.length) continue
    const afterDash = itemLines[0].slice(seqIndent + 1)
    const afterTrimmed = afterDash.trim()
    if (afterTrimmed.startsWith('{')) {
      const flowId = extractInlineFlowId(afterTrimmed)
      if (flowId) ids.add(flowId)
      if (flowId && SEED_MODEL_ENTRY_MAP.has(flowId)) {
        onWarn?.(`跳过流式写法条目 ${flowId}：${sourceLabel || 'cordis.patch.yml'}`)
      }
      continue
    }

    let keyIndent = -1
    let normLines = []
    if (!afterTrimmed || afterTrimmed.startsWith('#')) {
      for (let i = 1; i < itemLines.length; i += 1) {
        const line = itemLines[i]
        if (line.trim() === '' || line.trimStart().startsWith('#')) continue
        if (hasTabIndent(line)) { keyIndent = -1; break }
        const ind = leadingSpaces(line)
        if (ind > seqIndent) keyIndent = ind
        break
      }
      normLines = itemLines.slice(1)
    } else {
      if (hasTabIndent(afterDash)) continue
      keyIndent = seqIndent + 1 + leadingSpaces(afterDash)
      normLines = [`${' '.repeat(keyIndent)}${afterDash.trimStart()}`, ...itemLines.slice(1)]
    }
    if (keyIndent <= seqIndent) continue

    let id = ''
    let name = ''
    let hasInsert = false
    let configBlock = null
    let invalidItem = false

    for (let i = 0; i < normLines.length; i += 1) {
      const line = normLines[i]
      if (line.trim() === '' || line.trimStart().startsWith('#')) continue
      if (hasTabIndent(line)) { invalidItem = true; break }
      const ind = leadingSpaces(line)
      if (ind < keyIndent) { invalidItem = true; break }
      if (ind > keyIndent) continue
      const parsed = parseMappingLine(line)
      if (!parsed) { invalidItem = true; break }
      if (parsed.key === 'id') {
        id = unquoteYamlScalar(parsed.rest)
      } else if (parsed.key === 'name') {
        name = unquoteYamlScalar(parsed.rest)
      } else if (parsed.key === 'insert') {
        hasInsert = true
      } else if (parsed.key === 'config') {
        const inline = stripInlineComment(parsed.rest).trim()
        if (inline) {
          configBlock = { inline: true, lines: [] }
        } else {
          const collected = []
          let j = i + 1
          for (; j < normLines.length; j += 1) {
            const sub = normLines[j]
            if (sub.trim() === '' || sub.trimStart().startsWith('#')) {
              collected.push(sub)
              continue
            }
            if (hasTabIndent(sub)) { invalidItem = true; break }
            if (leadingSpaces(sub) > keyIndent) {
              collected.push(sub)
              continue
            }
            break
          }
          i = j - 1
          configBlock = { inline: false, lines: collected }
        }
      }
    }
    if (invalidItem || hasInsert || !id) continue
    ids.add(id)

    const spec = SEED_MODEL_ENTRY_MAP.get(id)
    if (!spec) continue
    if (name && name !== spec.name) continue
    if (!configBlock) continue
    if (configBlock.inline) {
      onWarn?.(`跳过流式 config 条目 ${id}：${sourceLabel || 'cordis.patch.yml'}`)
      continue
    }
    const body = dedentConfigBlock(configBlock.lines, keyIndent)
    if (!body || !spec.isValidConfig(body)) continue
    // 同文件重复声明同一 id 时按 Cordis 语义以后者为准
    configs.set(id, body)
  }

  return { ids, configs }
}

/** 从旧版 `settings.yaml` / `settings.yaml.imported` 中提取白名单模型段（块级文本搬运）。 */
function extractModelConfigsFromSettings(settingsYamlText, allowedIds, { onWarn = null, sourceLabel = '' } = {}) {
  const configs = new Map()
  const text = String(settingsYamlText ?? '').replace(/^\uFEFF/, '')
  if (!text.trim()) return configs
  const lines = text.split(/\r?\n/)
  const allowed = new Set(allowedIds)

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (line.trim() === '' || line.trimStart().startsWith('#') || /^---(?:\s|$)/.test(line.trim())) continue
    if (leadingSpaces(line) !== 0 || hasTabIndent(line)) continue
    const parsed = parseMappingLine(line)
    if (!parsed || parsed.indent !== 0 || !allowed.has(parsed.key)) continue
    const spec = SEED_MODEL_ENTRY_MAP.get(parsed.key)
    if (!spec) continue
    const inline = stripInlineComment(parsed.rest).trim()
    if (inline) {
      onWarn?.(`跳过流式配置段 ${parsed.key}：${sourceLabel || 'settings.yaml'}`)
      continue
    }
    const block = []
    let j = i + 1
    for (; j < lines.length; j += 1) {
      const sub = lines[j]
      if (sub.trim() === '' || sub.startsWith(' ') || sub.startsWith('#')) block.push(sub)
      else break
    }
    i = j - 1
    const body = dedentConfigBlock(block, 0)
    if (!body || !spec.isValidConfig(body)) continue
    configs.set(spec.id, body)
  }

  return configs
}

function renderModelPatchEntries(entries, header) {
  if (!entries.length) return ''
  const chunks = [header]
  for (const { id, name, body } of entries) {
    chunks.push(
      `- id: ${id}`,
      `  name: "${name}"`,
      '  config:',
      body.split('\n').map((line) => (line.trim() ? `    ${line}` : line)).join('\n'),
    )
  }
  return `${chunks.join('\n')}\n`
}

function readTextOptional(filePath) {
  try {
    return readFileSync(filePath, 'utf8')
  } catch {
    return ''
  }
}

/**
 * 从主目录的 settings.yaml 里把 llm-pi-ai 那一段原样抠出来，拼成一份可直接落盘的
 * cordis.patch.yml：新建空白配置时种进去，模型路由就不用每个配置重配一遍。
 *
 * 只做文本搬运、不解析成对象再序列化：核心没有 YAML 依赖，块缩进搬运后结构和原文一致，
 * 交给 dsh 自己的 YAML 解析器读。抠不到 providers（没有这一段、或是流式写法）就返回空串，
 * 当作没这回事——种入失败不能挡住建配置。
 */
export function homeModelPatchText(settingsYamlText) {
  const extracted = extractModelConfigsFromSettings(settingsYamlText, ['llm-pi-ai'])
  const body = extracted.get('llm-pi-ai')
  if (!body) return ''
  return renderModelPatchEntries(
    [{ id: 'llm-pi-ai', name: '@deepseek-ai/dsh-llm-pi-ai', body }],
    '# 从主目录 settings.yaml 种入的模型配置：新建配置时带过来的，之后在本配置的补丁层里单独改，互不影响。',
  )
}

/**
 * 从当前 DSH_HOME 采集可继承的模型配置并拼成可直接落盘的 `cordis.patch.yml`。
 *
 * - 仅提取白名单 3 项：`llm-pi-ai`、`llm-deepseek`、`agent-default-model`；
 *   绝不带入 `permission` / `sandbox-policy` / `approval` / `web-search` / `ui-chat` / `mcp` / `shell` 或凭据文件。
 * - 先读 `<home>/cordis.patch.yml`：已在全局补丁层声明的 entry `id` 跳过写入新 profile，
 *   由 DSH 启动时自动叠加全局层，避免静态快照遮蔽后续全局修改。
 * - 其余条目按鲜活度逐条（per-entry）回退采集：
 *   1. `<home>/profiles/web/cordis.patch.yml`（DSH 0.3.0+ 主 Web 配置）
 *   2. `<home>/settings.yaml`（DSH 0.2.x 兼容）
 *   3. `<home>/settings.yaml.imported`（DSH 0.3.0+ 首次迁移归档兜底）
 *   不跨其他非 `web` profile 扫盘，避免测试/插件专用配置的脏数据污染新建配置。
 */
export function seedHomeModelPatchText(home, { onWarn = null } = {}) {
  const baseHome = String(home ?? '').trim()
  if (!baseHome) return ''

  const globalPatchPath = join(baseHome, 'cordis.patch.yml')
  const globalIds = parseCordisPatchText(readTextOptional(globalPatchPath), {
    onWarn,
    sourceLabel: 'cordis.patch.yml',
  }).ids

  const wantedIds = SEED_MODEL_ENTRIES.map((entry) => entry.id).filter((id) => !globalIds.has(id))
  if (!wantedIds.length) return ''

  const collected = new Map()
  const fillFrom = (map) => {
    for (const id of wantedIds) {
      if (!collected.has(id) && map.has(id)) collected.set(id, map.get(id))
    }
  }

  const webPatchText = readTextOptional(join(baseHome, 'profiles', 'web', 'cordis.patch.yml'))
  if (webPatchText) {
    fillFrom(parseCordisPatchText(webPatchText, {
      onWarn,
      sourceLabel: 'profiles/web/cordis.patch.yml',
    }).configs)
  }

  if (collected.size < wantedIds.length) {
    const missing = wantedIds.filter((id) => !collected.has(id))
    const legacySettings = readTextOptional(join(baseHome, 'settings.yaml'))
    if (legacySettings) {
      fillFrom(extractModelConfigsFromSettings(legacySettings, missing, {
        onWarn,
        sourceLabel: 'settings.yaml',
      }))
    }
  }

  if (collected.size < wantedIds.length) {
    const missing = wantedIds.filter((id) => !collected.has(id))
    const importedSettings = readTextOptional(join(baseHome, 'settings.yaml.imported'))
    if (importedSettings) {
      fillFrom(extractModelConfigsFromSettings(importedSettings, missing, {
        onWarn,
        sourceLabel: 'settings.yaml.imported',
      }))
    }
  }

  const ordered = SEED_MODEL_ENTRIES
    .filter((entry) => collected.has(entry.id))
    .map((entry) => ({ id: entry.id, name: entry.name, body: collected.get(entry.id) }))

  return renderModelPatchEntries(
    ordered,
    '# 从主配置自动种入的模型配置：新建配置时带过来的，之后在本配置的补丁层里单独改，互不影响。',
  )
}

/**
 * 构建 Profile 管理服务（列举、创建/复制、原子重命名与失败回滚）。
 */
export function createProfilesService(deps = {}) {
  const fileManager = deps.fileManager || defaultFileManager
  const saveSettings = deps.saveSettings || defaultSaveSettings
  const getProfileName = deps.getProfileName || (() => 'web')
  const setProfileName = deps.setProfileName || (() => {})
  const homeDir = deps.homeDir || (() => '')
  const defaultHome = deps.defaultHome || homeDir
  const profileDirOf = deps.profileDirOf || ((p) => join(homeDir(), 'profiles', safeProfile(p)))
  const profileKey = deps.profileKey || ((p) => `${homeDir()}\0${p}`)
  const packDataDir = deps.packDataDir || (() => '')
  const packsPayload = deps.packsPayload || (() => ({}))
  const startingProfiles = deps.startingProfiles || new Set()
  const maintainingProfiles = deps.maintainingProfiles || new Set()
  const instanceList = deps.instanceList || (() => [])
  const withIdleProfile = deps.withIdleProfile || (async (_profile, fn) => fn())
  const withIdleProfileIn = deps.withIdleProfileIn || (async (_home, _profile, fn) => fn())
  const ensureProfileSkillsDir = deps.ensureProfileSkillsDir || (() => {})
  const profileSkeleton = deps.profileSkeleton || ((name) => ({ name: `dsh-profile-${name}`, private: true, dependencies: {} }))
  const runProfileInstall = deps.runProfileInstall || (async () => {})
  const pluginCommandVersion = deps.pluginCommandVersion || (async () => '')
  const onPortsUpdated = deps.onPortsUpdated || (() => {})
  const onPluginCacheReset = deps.onPluginCacheReset || (() => {})
  const onRenameAutoFix = deps.onRenameAutoFix || (() => {})
  const renameProfileInEnvironments = deps.renameProfileInEnvironments || (async () => {})
  const profileBootsWebIn = deps.profileBootsWebIn || (() => true)
  const snapshot = deps.snapshot || (async () => ({}))
  const emitState = deps.emitState || (async () => {})
  const pushLog = deps.pushLog || (() => {})
  const cliBlockedProfiles = deps.cliBlockedProfiles || new Set()

  /**
   * 可切换的 profile：磁盘上已初始化的 + 当前值。
   * 前导点开头的目录是启动器自己的内部目录（保留名 profile 的别名），不算 profile。
   */
  function listProfiles(root = join(homeDir(), 'profiles')) {
    const names = new Set(initializedProfiles(root))
    const current = getProfileName()
    if (current) names.add(current)
    return [...names].sort()
  }

  /** 改名要搬同一份依赖；Windows junction 常用绝对目标，直接 rename 会把插件链接留在旧目录。 */
  async function renameProfile(profile, nextName) {
    const from = safeProfile(profile)
    const name = safeProfile(nextName)
    if (from.startsWith('.') || from.toLowerCase() === 'node_modules' || cliBlockedProfiles.has(from.toLowerCase())) {
      throw new Error('系统配置不能重命名')
    }
    if (name.startsWith('.') || name.toLowerCase() === 'node_modules' || TEMPLATE_PROFILES.includes(name.toLowerCase()) || cliBlockedProfiles.has(name.toLowerCase())) {
      throw new Error('这个名称是系统保留名称，请换一个配置名称')
    }
    const original = profileDirOf(from)
    const target = profileDirOf(name)
    if (!existsSync(join(original, 'package.json')) || lstatSync(original).isSymbolicLink()) {
      throw new Error('只能重命名已初始化的配置目录')
    }
    if (from === name) return { ok: true, renamedProfile: name, ...(await packsPayload()) }
    const root = dirname(original)
    const home = homeDir()
    const sameHome = (left) => fileManager.samePath(left, home)
    const targetKey = profileKey(name)
    let moved = false
    let targetHeld = false
    try {
      await withIdleProfile(from, async () => {
        if (readdirSync(root).some((entry) => entry.toLowerCase() === name.toLowerCase())) throw new Error(`配置「${name}」已存在`)
        if (startingProfiles.has(targetKey) || maintainingProfiles.has(targetKey) || instanceList().some((proc) => proc.profile === name && sameHome(proc.home))) {
          throw new Error('正在修改这个配置，等操作结束再试')
        }
        maintainingProfiles.add(targetKey)
        targetHeld = true
        const links = []
        const writes = []
        const rebase = (path) => {
          if (!isAbsolute(path)) return path
          const rel = relative(original, path)
          return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) ? join(target, rel) : path
        }
        const scan = (dir) => {
          for (const entry of readdirSync(dir, { withFileTypes: true })) {
            const path = join(dir, entry.name)
            if (entry.isSymbolicLink()) {
              const before = readlinkSync(path)
              const after = rebase(before)
              if (after !== before) {
                let directory = true
                try { directory = statSync(path).isDirectory() } catch {}
                links.push({ path: join(target, relative(original, path)), before, after, type: directory ? fileManager.directoryLinkType : 'file' })
              }
            } else if (entry.isDirectory()) scan(path)
          }
        }
        scan(original)
        const rewrite = (path, content) => {
          const before = existsSync(path) ? readFileSync(path) : null
          writes.push({ path, before })
          mkdirSync(dirname(path), { recursive: true })
          writeFileSync(path, content)
        }
        const changedLinks = []
        const packFile = join(packDataDir(), 'packs', 'installed.json')
        try {
          renameSync(original, target)
          moved = true
          for (const link of links) {
            changedLinks.push(link)
            unlinkSync(link.path)
            symlinkSync(link.after, link.path, link.type)
          }
          const manifestFile = join(target, 'package.json')
          const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'))
          if (manifest.name === `dsh-profile-${from}`) manifest.name = `dsh-profile-${name}`
          for (const key of ['dependencies', 'devDependencies', 'optionalDependencies']) {
            for (const [pkg, spec] of Object.entries(manifest[key] || {})) {
              const local = typeof spec === 'string' ? /^(file|link|portal):(.+)$/.exec(spec) : null
              if (local) manifest[key][pkg] = `${local[1]}:${rebase(local[2])}`
            }
          }
          rewrite(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`)
          const pathText = (text) => {
            for (const [before, after] of [[original, target], [original.replaceAll('\\', '/'), target.replaceAll('\\', '/')], [original.replaceAll('\\', '\\\\'), target.replaceAll('\\', '\\\\')]]) {
              text = text.split(`${before}/`).join(`${after}/`).split(`${before}\\`).join(`${after}\\`).split(`${before}"`).join(`${after}"`).split(`${before}'`).join(`${after}'`)
            }
            return text
          }
          const bin = join(target, 'node_modules', '.bin')
          const metadata = [join(target, 'pnpm-lock.yaml'), join(target, 'node_modules', '.modules.yaml'), ...(existsSync(bin) ? readdirSync(bin).map((entry) => join(bin, entry)) : [])]
          for (const file of metadata) {
            if (!existsSync(file) || !lstatSync(file).isFile()) continue
            const before = readFileSync(file, 'utf8')
            const after = pathText(before)
            if (after !== before) rewrite(file, after)
          }
          const { readPackState, writePackState } = await import('../packs.js')
          const installed = readPackState(packDataDir())
          const prefix = `profiles/${from}/`
          const renamedPacks = installed.packs.map((record) => {
            if (record.profile !== from) return record
            const files = (record.files || []).map((item) => {
              if (!item.rel.startsWith(prefix)) return item
              const rel = `profiles/${name}/${item.rel.slice(prefix.length)}`
              if (item.existed) rewrite(join(record.backupDir, 'files', rel), readFileSync(join(record.backupDir, 'files', item.rel)))
              return { ...item, rel }
            })
            return { ...record, profile: name, files }
          })
          if (installed.packs.some((record) => record.profile === from)) {
            writes.push({ path: packFile, before: existsSync(packFile) ? readFileSync(packFile) : null })
            writePackState(packDataDir(), { packs: renamedPacks })
          }
          const ports = (value) => Object.fromEntries(Object.entries(safeInstancePorts(value)).map(([key, port]) => [key.endsWith(`@${from}`) ? `${key.slice(0, key.indexOf('@'))}@${name}` : key, port]))
          const saved = await saveSettings((current) => ({
            launchPresets: safeLaunchPresets(current.launchPresets).map((entry) => entry.profile === from && sameHome(entry.dshHome || defaultHome()) ? { ...entry, profile: name } : entry),
            ...(sameHome(defaultHome()) ? { profile: current.profile === from ? name : current.profile, instancePorts: ports(current.instancePorts) } : {}),
            environmentPorts: Object.fromEntries(Object.entries(safeEnvironmentPorts(current.environmentPorts)).map(([dir, value]) => [dir, sameHome(dir) ? ports(value) : value])),
            autoPorts: Object.fromEntries(Object.entries(safeEnvironmentPorts(current.autoPorts)).map(([dir, value]) => [dir, sameHome(dir) ? ports(value) : value])),
          }))
          onPortsUpdated(saved)
          if (sameHome(defaultHome())) {
            setProfileName(saved.profile)
          }
        } catch (error) {
          // 配置落盘失败也要回到旧名称，不能留下半改名的环境。
          for (const { path, before } of writes.reverse()) {
            if (before) writeFileSync(path, before)
            else if (existsSync(path)) unlinkSync(path)
          }
          for (const link of changedLinks.reverse()) {
            try { unlinkSync(link.path) } catch (err) { if (err.code !== 'ENOENT') throw err }
            symlinkSync(link.before, link.path, link.type)
          }
          if (moved) { renameSync(target, original); moved = false }
          throw error
        }
      })
    } finally {
      // 原锁文件跟着目录搬走，等 withIdleProfile 关闭句柄后在新位置清理。
      if (moved) { try { unlinkSync(join(target, 'lock')) } catch {} }
      if (targetHeld) maintainingProfiles.delete(targetKey)
    }
    onPluginCacheReset()
    onRenameAutoFix(home, from, name)
    await renameProfileInEnvironments(home, from, name).catch((error) => pushLog(`[实例] 改名后更新实例记录失败：${error instanceof Error ? error.message : error}`))
    pushLog(`已重命名配置「${from}」为「${name}」`)
    await emitState()
    return { ok: true, ...(await packsPayload()), renamedProfile: name, profile: name, state: await snapshot(), webProfiles: listProfiles().filter((p) => profileBootsWebIn(home, p)) }
  }

  /**
   * 建 Profile：`source` 给了就把那份配置复制过来（插件清单、开关、MCP、补丁层），
   * 复制完在目标环境里重装依赖。`sourceHome` 是来源所在的那个用户目录，空 = 当前环境。
   */
  async function createProfile(profile, source = '', sourceHome = '') {
    const name = safeProfile(profile)
    const from = source ? safeProfile(source) : ''
    if (name.startsWith('.') || name.toLowerCase() === 'node_modules' || TEMPLATE_PROFILES.includes(name.toLowerCase()) || cliBlockedProfiles.has(name.toLowerCase())) {
      throw new Error('这个名称是系统保留名称，请换一个配置名称')
    }
    const home = homeDir()
    const fromHome = from ? safeDshHome(sourceHome) || home : ''
    const root = join(home, 'profiles')
    await mkdir(root, { recursive: true })
    if (readdirSync(root).some((entry) => entry.toLowerCase() === name.toLowerCase())) throw new Error(`配置「${name}」已存在`)
    const original = from ? join(fromHome, 'profiles', from) : ''
    if (from && !existsSync(join(original, 'package.json'))) throw new Error(`配置「${from}」尚未初始化，不能复制`)
    const target = join(home, 'profiles', name)
    const targetKey = `${home}\0${name}`
    if (maintainingProfiles.has(targetKey)) throw new Error(`配置「${name}」正在修改，稍后再试`)
    await withIdleProfileIn(from ? fromHome : home, from || name, async () => {
      if (from) maintainingProfiles.add(targetKey)
      const staging = mkdtempSync(join(root, '.dsh-profile-'))
      let created = false
      try {
        if (from) {
          ensureProfileSkillsDir(fromHome, from)
          await cp(original, staging, {
            recursive: true,
            filter: (path) => !['node_modules', '.git', 'lock'].includes(basename(path)) && !lstatSync(path).isSymbolicLink(),
          })
        }
        const manifest = from ? JSON.parse(await readFile(join(staging, 'package.json'), 'utf8')) : await profileSkeleton(name)
        manifest.name = `dsh-profile-${name}`
        manifest.private = true
        if (from) rebaseLocalDeps(manifest, original, target)
        await writeFile(join(staging, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`)
        if (from) await rm(join(staging, 'pnpm-lock.yaml'), { force: true })
        if (!existsSync(join(staging, 'pnpm-workspace.yaml'))) await writeFile(join(staging, 'pnpm-workspace.yaml'), 'packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\n')
        await mkdir(target)
        created = true
        await cp(staging, target, { recursive: true })
        // 新建空白配置时把主配置里的模型路由与默认模型种进来（兼容 DSH 0.3.0+ 的
        // profiles/web/cordis.patch.yml 与 settings.yaml.imported，以及 0.2.x 的 settings.yaml），
        // 不然每个新配置都要重新配一遍模型（复制来源的分支上面已经连补丁层一起拷了，这里只补空白那条路）。
        // dsh 初始化 profile 时只在补丁层不存在才写模板，预置的这份不会被覆盖。
        if (!from) {
          const patchPath = join(target, 'cordis.patch.yml')
          if (!existsSync(patchPath)) {
            const patch = seedHomeModelPatchText(home, { onWarn: (msg) => pushLog(`[模型配置种入] ${msg}`) })
            if (patch) {
              writeFileSync(patchPath, patch)
              pushLog(`已把主目录里的模型配置带到「${name}」`)
            }
          }
        }
        if (['dependencies', 'devDependencies', 'optionalDependencies'].some((key) => Object.keys(manifest[key] || {}).length)) {
          await runProfileInstall(await pluginCommandVersion(name), { profile: name })
        }
        pushLog(from
          ? `已复制配置「${from}」为「${name}」${fromHome === home ? '' : `（来源目录 ${fromHome}）`}`
          : `已创建配置「${name}」`)
      } catch (error) {
        if (created) await rm(target, { recursive: true, force: true })
        throw error
      } finally {
        await rm(staging, { recursive: true, force: true })
        if (from) maintainingProfiles.delete(targetKey)
      }
    })
    await emitState()
    return { ok: true, createdProfile: name, ...(await packsPayload()) }
  }

  return {
    listProfiles,
    renameProfile,
    createProfile,
  }
}
