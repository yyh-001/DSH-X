#!/usr/bin/env node
/**
 * DSH-X 应用市场配方目录校验与聚合脚本（零依赖纯 Node）。
 *
 * 用法：
 *   node scripts/validate-app-registry.mjs --check            # 校验 registry/ 下全部配方及 docs/app-market.json 一致性
 *   node scripts/validate-app-registry.mjs --build            # 校验并聚合生成 docs/app-market.json
 *   node scripts/validate-app-registry.mjs --check --online   # 额外只读核验 npm / GitHub 锁定版本与 dsh.bundle 元数据
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { APP_MARKET_SCHEMA_VERSION, isLockedPluginSpec, validateAppRecipe } from '../src/app-market.js'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const REGISTRY_DIR = join(ROOT, 'registry')
const CATEGORIES_FILE = join(REGISTRY_DIR, 'categories.json')
const APPS_DIR = join(REGISTRY_DIR, 'apps')
const OUTPUT_FILE = join(ROOT, 'docs', 'app-market.json')

function loadJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'))
}

function collectRegistry() {
  const errors = []
  const warnings = []

  if (!existsSync(CATEGORIES_FILE)) {
    throw new Error(`缺少分类文件：${CATEGORIES_FILE}`)
  }
  const categories = loadJson(CATEGORIES_FILE)
  if (!Array.isArray(categories) || !categories.length) {
    throw new Error('registry/categories.json 必须是非空数组')
  }
  const categoryIds = new Set()
  for (const cat of categories) {
    if (!cat?.id || !cat?.zh || !cat?.en) {
      errors.push(`分类条目字段不完整：${JSON.stringify(cat)}`)
      continue
    }
    if (categoryIds.has(cat.id)) errors.push(`重复分类 id：${cat.id}`)
    categoryIds.add(cat.id)
  }

  if (!existsSync(APPS_DIR)) {
    throw new Error(`缺少应用配方目录：${APPS_DIR}`)
  }

  const dirs = readdirSync(APPS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()

  const apps = []
  const seenIds = new Set()
  for (const dirName of dirs) {
    const file = join(APPS_DIR, dirName, 'app.json')
    if (!existsSync(file)) {
      errors.push(`应用目录缺少 app.json：registry/apps/${dirName}/app.json`)
      continue
    }
    let raw
    try {
      raw = loadJson(file)
    } catch (error) {
      errors.push(`JSON 解析失败（registry/apps/${dirName}/app.json）：${error.message}`)
      continue
    }
    const res = validateAppRecipe(raw, { categoryIds })
    for (const msg of res.errors) errors.push(`[${dirName}] ${msg}`)
    for (const msg of res.warnings) warnings.push(`[${dirName}] ${msg}`)
    if (!res.ok || !res.app) continue

    if (res.app.id !== dirName) {
      errors.push(`[${dirName}] 配方 id（${res.app.id}）必须与目录名一致`)
      continue
    }
    if (seenIds.has(res.app.id)) {
      errors.push(`[${dirName}] 重复的应用 id：${res.app.id}`)
      continue
    }
    if (!raw.name || typeof raw.name !== 'object' || !raw.name.zh || !raw.name.en) {
      warnings.push(`[${dirName}] 建议为 name 同时提供 zh / en 双语字段`)
    }
    if (!raw.summary || typeof raw.summary !== 'object' || !raw.summary.zh || !raw.summary.en) {
      warnings.push(`[${dirName}] 建议为 summary 同时提供 zh / en 双语字段`)
    }
    seenIds.add(res.app.id)
    // 输出到聚合清单时去掉内部派生字段 sourceType，保持 app.json 结构纯净
    apps.push({
      ...res.app,
      plugins: res.app.plugins.map(({ name, spec, bundle }) => ({ name, spec, bundle })),
    })
  }

  return { categories, apps, errors, warnings }
}

async function verifyOnline(apps) {
  const errors = []
  const notes = []
  for (const app of apps) {
    for (const plugin of app.plugins) {
      const locked = isLockedPluginSpec(plugin.spec)
      if (!locked.ok) {
        errors.push(`[${app.id}] ${plugin.name}@${plugin.spec}：${locked.reason}`)
        continue
      }
      if (locked.kind === 'npm') {
        const url = `https://registry.npmjs.org/${plugin.name.replace('/', '%2F')}/${encodeURIComponent(plugin.spec)}`
        try {
          const res = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(12_000) })
          if (!res.ok) {
            errors.push(`[${app.id}] npm 包不存在或无法访问：${plugin.name}@${plugin.spec}（HTTP ${res.status}）`)
            continue
          }
          const meta = await res.json()
          const hasDsh = meta?.dsh !== undefined
          if (plugin.bundle && !hasDsh) {
            notes.push(`[${app.id}] 注意：${plugin.name}@${plugin.spec} 的 package.json 未声明 dsh 字段（需确认是否含根目录 cordis.patch.yml）`)
          } else {
            notes.push(`[${app.id}] OK ${plugin.name}@${plugin.spec} (dsh=${JSON.stringify(meta?.dsh ?? null)})`)
          }
        } catch (error) {
          errors.push(`[${app.id}] 在线核验 ${plugin.name}@${plugin.spec} 失败：${error.message}`)
        }
      } else if (locked.kind === 'github') {
        const pathPrefix = locked.subPath ? `${locked.subPath.replace(/^\/+|\/+$/g, '')}/` : ''
        const url = `https://raw.githubusercontent.com/${locked.owner}/${locked.repo}/${locked.commit}/${pathPrefix}package.json`
        try {
          const res = await fetch(url, { headers: { 'user-agent': 'dsh-x-registry-check' }, signal: AbortSignal.timeout(12_000) })
          if (!res.ok) {
            errors.push(`[${app.id}] GitHub commit package.json 不可读：${url}（HTTP ${res.status}）`)
            continue
          }
          const meta = await res.json()
          if (meta?.name !== plugin.name) {
            errors.push(`[${app.id}] GitHub package.json 包名不匹配：期望 ${plugin.name}，实际 ${meta?.name}`)
            continue
          }
          notes.push(`[${app.id}] OK ${plugin.name}@${plugin.spec}`)
        } catch (error) {
          errors.push(`[${app.id}] 在线核验 GitHub ${plugin.name} 失败：${error.message}`)
        }
      }
    }
  }
  return { errors, notes }
}

function buildPayload(categories, apps, updatedAt) {
  return `${JSON.stringify({
    schemaVersion: APP_MARKET_SCHEMA_VERSION,
    updatedAt,
    categories,
    apps,
  }, null, 2)}\n`
}

async function main() {
  const args = new Set(process.argv.slice(2))
  const doBuild = args.has('--build')
  const doCheck = args.has('--check') || !doBuild
  const doOnline = args.has('--online')

  const { categories, apps, errors, warnings } = collectRegistry()
  for (const w of warnings) console.warn(`WARN: ${w}`)
  if (errors.length) {
    for (const e of errors) console.error(`ERROR: ${e}`)
    process.exitCode = 1
    return
  }

  if (doOnline) {
    const online = await verifyOnline(apps)
    for (const n of online.notes) console.log(n)
    if (online.errors.length) {
      for (const e of online.errors) console.error(`ONLINE ERROR: ${e}`)
      process.exitCode = 1
      return
    }
  }

  // 保持 updatedAt 稳定：已有聚合文件且内容相同时沿用既有日期，避免 --check 跨天误报。
  const existing = existsSync(OUTPUT_FILE) ? loadJson(OUTPUT_FILE) : null
  const today = new Date().toISOString().slice(0, 10)
  const expectedWithExistingDate = existing?.updatedAt
    ? buildPayload(categories, apps, existing.updatedAt)
    : null
  const expectedToday = buildPayload(categories, apps, today)

  if (doBuild) {
    const currentText = existsSync(OUTPUT_FILE) ? readFileSync(OUTPUT_FILE, 'utf8').replace(/\r\n/g, '\n') : ''
    const nextText = (expectedWithExistingDate && currentText === expectedWithExistingDate)
      ? expectedWithExistingDate
      : expectedToday
    writeFileSync(OUTPUT_FILE, nextText, 'utf8')
    console.log(`Built ${OUTPUT_FILE} (${apps.length} apps, ${categories.length} categories)`)
    return
  }

  if (doCheck) {
    if (!existsSync(OUTPUT_FILE)) {
      console.error(`ERROR: 缺少聚合文件 ${OUTPUT_FILE}，请运行 node scripts/validate-app-registry.mjs --build`)
      process.exitCode = 1
      return
    }
    const currentText = readFileSync(OUTPUT_FILE, 'utf8').replace(/\r\n/g, '\n')
    if (currentText !== expectedWithExistingDate && currentText !== expectedToday) {
      console.error('ERROR: docs/app-market.json 与 registry/ 源码不一致，请运行 node scripts/validate-app-registry.mjs --build 更新')
      process.exitCode = 1
      return
    }
    console.log(`OK: validated ${apps.length} apps and ${categories.length} categories in docs/app-market.json`)
  }
}

await main()
