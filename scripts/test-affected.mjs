#!/usr/bin/env node
/**
 * 按当前改动目录与模块词干自动挑选必跑测试集（零依赖，绝不吞输出）：
 * - 层 1：高风险公共层与目录映射（shell / cli / public / remote / self-update / pack / guardrails / mobile）
 * - 层 2：模块词干自动匹配全部 319 个 test/*.test.mjs（优先复合词匹配，防漏测也防泛匹配）
 * - 层 3：未命中任何单测的源码改动走核心契约兜底，并显式列出未映射文件
 *
 * 用法：
 *   npm run test:affected                          # 自动根据工作区变更挑测试并直接运行
 *   node scripts/test-affected.mjs --list          # 仅列出命中的测试文件，不执行
 *   node scripts/test-affected.mjs --base Staging  # 以指定 git ref 为基准
 *   node scripts/test-affected.mjs --files a,b     # 预览指定文件列表会命中哪些测试
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const TEST_DIR = join(ROOT, 'test')

const STOP_WORDS = new Set([
  'src', 'shell', 'scripts', 'public', 'routes', 'services', 'cli', 'lib', 'test', 'tests',
  'index', 'main', 'common', 'base', 'util', 'utils', 'helper', 'helpers', 'core', 'ops',
  'page', 'api', 'ui', 'js', 'mjs', 'cjs', 'css', 'html', 'json', 'md', 'yml', 'yaml',
  'dsh', 'x', 'app', 'mod', 'data', 'config', 'tools', 'hooks', 'check', 'guard', 'fix', 'prove', 'affected',
])

const PURE_DOC_RE = /^(?:README(?:\.en)?\.md|LICENSE|CHANGELOG\.md|docs\/(?!agents\/).*\.md|\.github\/(?:ISSUE_TEMPLATE\/|PULL_REQUEST_TEMPLATE\.md))/i

function singular(word) {
  if (word.length > 4 && word.endsWith('ies')) return `${word.slice(0, -3)}y`
  if (word.length > 3 && word.endsWith('s') && !word.endsWith('ss')) return word.slice(0, -1)
  return word
}

/** 从文件路径提取可用于匹配测试文件名的特征词干。 */
export function extractKeywords(filePath) {
  const norm = String(filePath || '').replace(/\\/g, '/')
  const base = norm.replace(/^.*\//, '').replace(/\.[a-z0-9]+$/i, '')
  const rawTokens = base
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 2 && !STOP_WORDS.has(w))
    .map(singular)
  return [...new Set(rawTokens)]
}

function testTokens(testFileName) {
  const base = testFileName.replace(/\.test\.mjs$/, '')
  return base.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).map(singular)
}

function matchByKeywords(filePath, allTests) {
  const keywords = extractKeywords(filePath)
  if (!keywords.length) return []

  // 多词干文件（如 profile-backups / app-market / lan-proxy）：优先匹配包含全部词干的测试，避免泛匹配
  if (keywords.length >= 2) {
    const compound = allTests.filter((name) => {
      const tokens = new Set(testTokens(name))
      return keywords.every((kw) => tokens.has(kw))
    })
    if (compound.length > 0) return compound.map((name) => `test/${name}`)
  }

  // 单词干或复合无命中时，匹配任意特征词干（过滤过宽词，防止拉起无关大批量测试）
  const broadWords = new Set(['remote', 'launch', 'plugin', 'profile', 'version', 'update', 'window', 'server', 'system', 'desktop', 'environment', 'repair', 'diagnostic'])
  const specific = keywords.filter((kw) => !broadWords.has(kw))
  const pool = specific.length > 0 ? specific : keywords

  const matched = allTests.filter((name) => {
    const tokens = new Set(testTokens(name))
    return pool.some((kw) => tokens.has(kw))
  })
  return matched.map((name) => `test/${name}`)
}

/**
 * 纯函数：根据变更文件列表和全部测试文件名，计算受影响测试计划。
 * @returns {{ tests: string[], runMobile: boolean, unmapped: string[] }}
 */
export function selectAffectedPlan(files, allTests) {
  const allSet = new Set(allTests.map((name) => `test/${name}`))
  const selected = new Set()
  const unmapped = []
  let runMobile = false
  let touchedRuntimeOrConfig = false

  const addIfExists = (rel) => {
    if (allSet.has(rel)) selected.add(rel)
  }
  const addMany = (list) => {
    for (const item of list) addIfExists(item)
  }
  const addByRegex = (re) => {
    for (const name of allTests) {
      if (re.test(name)) selected.add(`test/${name}`)
    }
  }

  for (const rawFile of files) {
    const file = rawFile.replace(/\\/g, '/')
    if (!file) continue

    if (file.startsWith('test/') && file.endsWith('.test.mjs')) {
      addIfExists(file)
      continue
    }

    if (PURE_DOC_RE.test(file)) continue

    let hitCountBefore = selected.size
    let mappedByRule = false

    // 协作规范 / 门禁 / hooks 改动
    if (/^(?:AGENTS\.md|REVIEW\.md|docs\/agents\/|src\/AGENTS\.md|shell\/AGENTS\.md|src\/public\/AGENTS\.md|scripts\/(?:check|test-affected|prove-fix)\.mjs|scripts\/hooks\/|\.claude\/settings\.json|\.githooks\/)/.test(file)) {
      addIfExists('test/agent-guardrails.test.mjs')
      mappedByRule = true
    }

    // 手机端改动：自动联动 mobile 离线测试
    if (file.startsWith('mobile/')) {
      runMobile = true
      addIfExists('test/mobile-pwa-modules.test.mjs')
      mappedByRule = true
    }

    // 外壳层
    if (file.startsWith('shell/') && !file.endsWith('AGENTS.md')) {
      touchedRuntimeOrConfig = true
      mappedByRule = true
      addMany([
        'test/shell-modules.test.mjs',
        'test/shell-prefs.test.mjs',
        'test/shell-desktop.test.mjs',
        'test/server-bridge.test.mjs',
        'test/review-shell-fixes.test.mjs',
      ])
      if (/tab|window|view|drag/.test(file)) {
        addMany([
          'test/internal-tabs-drag.test.mjs',
          'test/tab-instance-menu.test.mjs',
          'test/tab-drag-regressions.test.mjs',
          'test/tab-detach.test.mjs',
        ])
      }
      if (/boot|core-|updater|relaunch|env/.test(file)) {
        addMany(['test/thin-boot.test.mjs', 'test/core-fetch.test.mjs', 'test/core-recovery.test.mjs', 'test/bundled-core-seed.test.mjs'])
      }
    }

    // CLI
    if (file.startsWith('src/cli/') || file === 'src/cli.js') {
      touchedRuntimeOrConfig = true
      mappedByRule = true
      addMany(['test/cli.test.mjs', 'test/cli-task.test.mjs', 'test/cli-perf.test.mjs', 'test/remote-task-dispatch.test.mjs'])
    }

    // 前端界面与资源
    if (file.startsWith('src/public/') && !file.endsWith('AGENTS.md')) {
      touchedRuntimeOrConfig = true
      mappedByRule = true
      addMany([
        'test/i18n-integrity.test.mjs',
        'test/ui-anti-slop-and-overflow.test.mjs',
        'test/review-frontend-fixes.test.mjs',
      ])
      if (/index\.html|launcher\.css|about-updates/.test(file)) {
        addMany(['test/update-prompt.test.mjs', 'test/internal-tabs-drag.test.mjs'])
      }
    }

    // 注入钩子 compat / perf
    if (file.startsWith('src/compat/')) {
      touchedRuntimeOrConfig = true
      mappedByRule = true
      addMany(['test/compat-hooks.test.mjs', 'test/import-fatal.test.mjs'])
    }
    if (file.startsWith('src/perf/')) {
      touchedRuntimeOrConfig = true
      mappedByRule = true
      addMany(['test/perf-hooks.test.mjs', 'test/compile-cache-threadpool.test.mjs'])
    }

    // 远端 / 中继 / 联邦
    if (/^(?:src\/remote|src\/services\/(?:remote-|lan-discovery|fed-|federation|task-rpc)|src\/routes\/(?:remote-proxy|federation)|relay\/)/.test(file)) {
      touchedRuntimeOrConfig = true
      mappedByRule = true
      addMany([
        'test/remote-nodes.test.mjs',
        'test/remote-task-dispatch.test.mjs',
        'test/remote-access-integration.test.mjs',
        'test/federation.test.mjs',
      ])
    }

    // 自更新与系统配置
    if (/^(?:src\/services\/self-update|src\/core-npm|src\/settings|src\/apply-update|src\/pre-update|src\/shell-release)/.test(file)) {
      touchedRuntimeOrConfig = true
      mappedByRule = true
      addMany([
        'test/self-update-coordination.test.mjs',
        'test/system-prefs.test.mjs',
        'test/shell-prefs.test.mjs',
        'test/update-prompt.test.mjs',
      ])
    }

    // 应用市场 / 精选列表
    if (/^(?:src\/app-market|src\/curated-|src\/services\/market-utils|src\/services\/app-market)/.test(file)) {
      touchedRuntimeOrConfig = true
      mappedByRule = true
      addByRegex(/app-market|curated/)
    }

    // server / routes / services 公共契约
    if (/^(?:src\/server\.js|src\/routes\/|src\/services\/)/.test(file)) {
      touchedRuntimeOrConfig = true
      mappedByRule = true
      addMany(['test/server-modularization.test.mjs', 'test/review-backend-fixes.test.mjs'])
    }

    // 打包、CI 与依赖声明
    if (/^(?:scripts\/pack|electron-builder\.config\.mjs|package\.json|\.github\/workflows\/)/.test(file)) {
      touchedRuntimeOrConfig = true
      mappedByRule = true
      addMany(['test/electron-native-compat.test.mjs', 'test/pack-completeness.test.mjs', 'test/ci-release-config.test.mjs'])
    }

    // 技能与独立插件
    if (file.startsWith('skills/')) {
      mappedByRule = true
      addByRegex(/selfcheck-skill/)
    }
    if (file.startsWith('plugins/')) {
      touchedRuntimeOrConfig = true
      mappedByRule = true
      addMany(['test/pack-completeness.test.mjs', 'test/desktop-plugins.test.mjs'])
    }

    // 自动词干匹配：覆盖 src/ 其余全部业务模块（filemanager / wsl / ssh / mcp / skills / recovery / proxy / sync / zip 等）
    if (/^(?:src|shell|scripts|plugins)\//.test(file) && !file.endsWith('.md')) {
      touchedRuntimeOrConfig = true
      const kwMatches = matchByKeywords(file, allTests)
      if (kwMatches.length > 0) {
        addMany(kwMatches)
        mappedByRule = true
      }
    }

    if (!mappedByRule && selected.size === hitCountBefore) {
      unmapped.push(file)
    }
  }

  if (touchedRuntimeOrConfig || unmapped.length > 0) {
    addIfExists('test/pack-completeness.test.mjs')
  }
  if (unmapped.length > 0) {
    addIfExists('test/server-modularization.test.mjs')
  }

  return {
    tests: [...selected].sort(),
    runMobile,
    unmapped,
  }
}

function gitLines(args) {
  const res = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' })
  if (res.status !== 0) return []
  return String(res.stdout || '').split(/\r?\n/u).map((s) => s.trim()).filter(Boolean)
}

function changedFiles(baseRef) {
  const diff = gitLines(['diff', '--name-only', baseRef])
  const untracked = baseRef === 'HEAD' ? gitLines(['ls-files', '--others', '--exclude-standard']) : []
  return [...new Set([...diff, ...untracked])].map((f) => f.replace(/\\/g, '/'))
}

function main() {
  const argv = process.argv.slice(2)
  const listOnly = argv.includes('--list')
  const baseIdx = argv.indexOf('--base')
  const baseRef = baseIdx >= 0 && argv[baseIdx + 1] ? argv[baseIdx + 1] : 'HEAD'
  const filesIdx = argv.indexOf('--files')
  const explicitFiles = filesIdx >= 0 && argv[filesIdx + 1]
    ? argv[filesIdx + 1].split(',').map((s) => s.trim()).filter(Boolean)
    : null

  const allTests = readdirSync(TEST_DIR).filter((name) => name.endsWith('.test.mjs')).sort()
  const files = explicitFiles ?? changedFiles(baseRef)
  const plan = selectAffectedPlan(files, allTests)

  console.log(`[test:affected] 基准：${explicitFiles ? '--files' : baseRef}，变更文件 ${files.length} 个，命中必跑测试 ${plan.tests.length} 个${plan.runMobile ? ' + mobile 离线测试' : ''}：`)
  for (const t of plan.tests) console.log(`  - ${t}`)
  if (plan.runMobile) console.log('  - [mobile] npm --prefix mobile test')
  if (plan.unmapped.length) {
    console.log(`[test:affected] 未精确映射文件（已启用核心契约兜底）：${plan.unmapped.join(', ')}`)
  }

  if (listOnly) process.exit(0)
  if (!plan.tests.length && !plan.runMobile) {
    console.log('[test:affected] 未命中任何测试文件。')
    process.exit(0)
  }

  let exitCode = 0
  if (plan.tests.length > 0) {
    const res = spawnSync(process.execPath, ['--test', ...plan.tests], {
      cwd: ROOT,
      stdio: 'inherit',
    })
    if (res.status !== 0) exitCode = res.status ?? 1
  }

  if (exitCode === 0 && plan.runMobile && existsSync(join(ROOT, 'mobile', 'package.json'))) {
    console.log('\n[test:affected] 运行 mobile/ 离线测试…')
    const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm'
    const res = spawnSync(npmCmd, ['--prefix', 'mobile', 'test'], {
      cwd: ROOT,
      stdio: 'inherit',
    })
    if (res.status !== 0) exitCode = res.status ?? 1
  }

  process.exit(exitCode)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
