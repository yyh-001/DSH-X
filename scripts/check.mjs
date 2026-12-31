#!/usr/bin/env node
/**
 * 提交前 3 秒快速门禁（零第三方依赖）：
 * 1. 敏感/禁止入库文件拦截（私钥、本机 electron-bin 等）；
 * 2. 变更 JS/MJS/CJS 文件的快速语法校验（node --check）；
 * 3. 前后端/外壳分层边界校验（src/ 禁引 electron 或 shell/，shell/ 禁引 src/）；
 * 4. 核心高频防呆契约测试（打包完整性、i18n、Electron 兼容、prefs、UI 防溢出）。
 *
 * 用法：
 *   node scripts/check.mjs           # 检查工作区全部变更 + 核心契约
 *   node scripts/check.mjs --staged  # 仅检查暂存区变更（供 pre-commit hook 用）
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const STAGED_ONLY = process.argv.includes('--staged')

const FORBIDDEN_PATTERNS = [
  { re: /(^|\/)release-key\.pem$/i, fix: '私钥严禁入库！执行 `git reset HEAD <文件>` 移出暂存区并妥善备份。' },
  { re: /(^|\/)electron-bin$/i, fix: 'electron-bin 是本机路径标记文件，执行 `git reset HEAD electron-bin` 并确保它在 .gitignore 中。' },
  { re: /(^|\/)\.env(\.local)?$/i, fix: '本地环境变量文件含密钥，执行 `git reset HEAD <文件>` 移出暂存区。' },
]

const CORE_CONTRACT_TESTS = [
  'test/pack-completeness.test.mjs',
  'test/i18n-integrity.test.mjs',
  'test/electron-native-compat.test.mjs',
  'test/shell-prefs.test.mjs',
  'test/system-prefs.test.mjs',
  'test/ui-anti-slop-and-overflow.test.mjs',
]

function gitLines(args) {
  const res = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' })
  if (res.status !== 0) return []
  return String(res.stdout || '')
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean)
}

function getChangedFiles() {
  if (STAGED_ONLY) {
    return gitLines(['diff', '--cached', '--name-only', '--diff-filter=ACMR'])
  }
  const tracked = gitLines(['diff', '--name-only', 'HEAD', '--diff-filter=ACMR'])
  const untracked = gitLines(['ls-files', '--others', '--exclude-standard'])
  return [...new Set([...tracked, ...untracked])]
}

function checkForbiddenFiles(files) {
  const errors = []
  for (const rel of files) {
    const norm = rel.replace(/\\/g, '/')
    for (const rule of FORBIDDEN_PATTERNS) {
      if (rule.re.test(norm)) {
        errors.push(`[敏感/禁入库文件] ${norm}\n  修法：${rule.fix}`)
      }
    }
  }
  return errors
}

function checkSyntax(files) {
  const errors = []
  const jsFiles = files.filter((rel) => {
    const ext = extname(rel).toLowerCase()
    return (ext === '.js' || ext === '.mjs' || ext === '.cjs') && existsSync(join(ROOT, rel))
  })
  for (const rel of jsFiles) {
    const abs = join(ROOT, rel)
    const res = spawnSync(process.execPath, ['--check', abs], { cwd: ROOT, encoding: 'utf8' })
    if (res.status !== 0) {
      const detail = String(res.stderr || res.stdout || '').trim().split(/\r?\n/u).slice(0, 5).join('\n  ')
      errors.push(`[语法错误] ${rel}\n  ${detail}\n  修法：修复上述语法错误后重跑 npm run check。`)
    }
  }
  return errors
}

function checkLayerBoundaries(files) {
  const errors = []
  for (const rel of files) {
    const norm = rel.replace(/\\/g, '/')
    const ext = extname(norm).toLowerCase()
    if (!['.js', '.mjs', '.cjs'].includes(ext)) continue
    const abs = join(ROOT, rel)
    if (!existsSync(abs)) continue
    const content = readFileSync(abs, 'utf8')

    if (norm.startsWith('src/') && !norm.startsWith('src/public/')) {
      if (/(?:from\s+['"]electron['"]|require\(\s*['"]electron['"]\s*\)|from\s+['"]\.\.\/shell\/)/.test(content)) {
        errors.push(
          `[分层越界] ${norm} 直接引用了 electron 或 shell/\n`
          + '  修法：核心层（src/）打包后独立运行，不能 import electron/shell；请改通过 host 接口或 /api/desktop 桥接。',
        )
      }
    }
    if (norm.startsWith('shell/') && norm !== 'shell/server-worker.mjs') {
      if (/from\s+['"]\.\.\/src\//.test(content)) {
        errors.push(
          `[分层越界] ${norm} 直接引用了 ../src/\n`
          + '  修法：外壳层（shell/）与核心独立打包，不能静态 import src/；请改通过管理页 HTTP 接口或 shell/server-bridge.mjs 通信。',
        )
      }
    }
  }
  return errors
}

function runCoreContractTests() {
  const existing = CORE_CONTRACT_TESTS.filter((file) => existsSync(join(ROOT, file)))
  if (!existing.length) return true
  console.log(`\n[check] 运行 ${existing.length} 个核心契约单测…`)
  const res = spawnSync(process.execPath, ['--test', ...existing], {
    cwd: ROOT,
    stdio: 'inherit',
  })
  return res.status === 0
}

const startedAt = Date.now()
const changed = getChangedFiles()
console.log(`[check] 模式：${STAGED_ONLY ? '暂存区 (--staged)' : '工作区变更'}（${changed.length} 个文件）`)

const errors = [
  ...checkForbiddenFiles(changed),
  ...checkSyntax(changed),
  ...checkLayerBoundaries(changed),
]

if (errors.length) {
  console.error('\n[check] 静态门禁拦截到以下问题：\n')
  for (const err of errors) console.error(`✗ ${err}\n`)
  process.exit(1)
}

const testsOk = runCoreContractTests()
if (!testsOk) {
  console.error('\n[check] 核心契约测试未通过，请按上方失败指引修复后再提交。')
  process.exit(1)
}

console.log(`\n[check] 全部通过（${Date.now() - startedAt} ms）。`)
