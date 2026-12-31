#!/usr/bin/env node
/**
 * 按当前改动目录自动挑选必跑测试集（零依赖，绝不吞输出）：
 *
 * 用法：
 *   npm run test:affected                # 自动根据工作区变更挑测试并直接运行
 *   node scripts/test-affected.mjs --list # 仅列出命中的测试文件，不执行
 *   node scripts/test-affected.mjs --base origin/Staging
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const TEST_DIR = join(ROOT, 'test')
const LIST_ONLY = process.argv.includes('--list')
const baseIdx = process.argv.indexOf('--base')
const BASE_REF = baseIdx >= 0 && process.argv[baseIdx + 1] ? process.argv[baseIdx + 1] : 'HEAD'

const ALL_TESTS = readdirSync(TEST_DIR).filter((name) => name.endsWith('.test.mjs')).sort()

function gitLines(args) {
  const res = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' })
  if (res.status !== 0) return []
  return String(res.stdout || '').split(/\r?\n/u).map((s) => s.trim()).filter(Boolean)
}

function changedFiles() {
  const diff = gitLines(['diff', '--name-only', BASE_REF])
  const untracked = BASE_REF === 'HEAD' ? gitLines(['ls-files', '--others', '--exclude-standard']) : []
  return [...new Set([...diff, ...untracked])].map((f) => f.replace(/\\/g, '/'))
}

function matchTests(regex) {
  return ALL_TESTS.filter((name) => regex.test(name)).map((name) => `test/${name}`)
}

function selectTests(files) {
  const selected = new Set([
    'test/pack-completeness.test.mjs',
  ])

  for (const file of files) {
    if (file.startsWith('test/') && file.endsWith('.test.mjs') && existsSync(join(ROOT, file))) {
      selected.add(file)
      continue
    }
    if (file.startsWith('shell/')) {
      for (const t of [
        'test/shell-modules.test.mjs',
        'test/shell-prefs.test.mjs',
        'test/shell-desktop.test.mjs',
        'test/server-bridge.test.mjs',
        'test/review-shell-fixes.test.mjs',
        'test/internal-tabs-drag.test.mjs',
        'test/tab-instance-menu.test.mjs',
        'test/tab-drag-regressions.test.mjs',
      ]) selected.add(t)
    }
    if (file.startsWith('src/cli/') || file === 'src/cli.js') {
      for (const t of [
        'test/cli.test.mjs',
        'test/cli-task.test.mjs',
        'test/cli-perf.test.mjs',
        'test/remote-task-dispatch.test.mjs',
      ]) selected.add(t)
    }
    if (file.startsWith('src/public/')) {
      for (const t of [
        'test/i18n-integrity.test.mjs',
        'test/update-prompt.test.mjs',
        'test/ui-anti-slop-and-overflow.test.mjs',
        'test/internal-tabs-drag.test.mjs',
        'test/review-frontend-fixes.test.mjs',
      ]) selected.add(t)
    }
    if (/^(src\/remote|src\/services\/(remote-|lan-discovery)|src\/routes\/remote-proxy|relay\/)/.test(file)) {
      for (const t of [
        'test/remote-nodes.test.mjs',
        'test/remote-task-dispatch.test.mjs',
        'test/remote-access-integration.test.mjs',
        'test/federation.test.mjs',
      ]) selected.add(t)
    }
    if (/^(src\/services\/self-update|src\/core-npm|src\/settings|src\/apply-update)/.test(file)) {
      for (const t of [
        'test/self-update-coordination.test.mjs',
        'test/system-prefs.test.mjs',
        'test/shell-prefs.test.mjs',
        'test/update-prompt.test.mjs',
      ]) selected.add(t)
    }
    if (/^(src\/app-market|src\/curated-|src\/services\/market-utils)/.test(file)) {
      for (const t of matchTests(/app-market|curated/)) selected.add(t)
    }
    if (/^(src\/server\.js|src\/routes\/|src\/services\/)/.test(file)) {
      for (const t of [
        'test/server-modularization.test.mjs',
        'test/review-backend-fixes.test.mjs',
      ]) selected.add(t)
    }
    if (/^(scripts\/pack|electron-builder\.config\.mjs|package\.json)/.test(file)) {
      selected.add('test/electron-native-compat.test.mjs')
      selected.add('test/pack-completeness.test.mjs')
    }
  }

  return [...selected].filter((file) => existsSync(join(ROOT, file))).sort()
}

const files = changedFiles()
const tests = selectTests(files)
console.log(`[test:affected] 基准：${BASE_REF}，变更文件 ${files.length} 个，命中必跑测试 ${tests.length} 个：`)
for (const t of tests) console.log(`  - ${t}`)

if (LIST_ONLY) process.exit(0)
if (!tests.length) {
  console.log('[test:affected] 未命中任何测试文件。')
  process.exit(0)
}

const res = spawnSync(process.execPath, ['--test', ...tests], {
  cwd: ROOT,
  stdio: 'inherit',
})
process.exit(res.status ?? 1)
