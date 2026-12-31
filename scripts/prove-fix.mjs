#!/usr/bin/env node
/**
 * 修 Bug 红→绿自证脚本（借鉴 Codync Prove check，轻量本地化，绝不破坏当前工作区）：
 * 1. 在当前工作区（含修复）跑复现测试，确认 GREEN（全绿）；
 * 2. 用临时 detached git worktree 检出基准版本（无修复），仅拷入本次复现测试文件并复用 node_modules 联接，
 *    重跑测试确认 RED（至少 1 条断言失败）；
 * 3. 输出可直接附在汇报/PR 里的真实证据摘要。
 *
 * 用法：
 *   npm run prove                                       # 自动识别工作区中改动的 test/*.test.mjs
 *   node scripts/prove-fix.mjs --test test/foo.test.mjs # 指定复现测试文件（可传多次）
 *   node scripts/prove-fix.mjs --base origin/Staging    # 指定无修复的基准 commit/ref
 */
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmdirSync, rmSync, symlinkSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const LOAD_OR_SYNTAX_ERROR_RE = /(?:ERR_MODULE_NOT_FOUND|SyntaxError:.*does not provide an export|Cannot find module|Cannot find package)/i

/** 根据绿测/红测结果分类证明结论，供 CLI 与单测复用。 */
export function classifyProveResult({ greenStatus, redStatus, redOutput = '' }) {
  if (greenStatus !== 0) {
    return {
      verdict: 'GREEN_FAILED',
      ok: false,
      summary: '当前修复态（绿测）未通过，请先修绿再执行 prove。',
    }
  }
  if (redStatus === 0) {
    return {
      verdict: 'NOT_PROVEN',
      ok: false,
      summary: '去掉修复后复现测试依然通过！该测试无法证明缺陷已被修复，请补强断言使其在无修复时明确失败。',
    }
  }
  // 如果所有失败都只是模块/导出不存在导致无法加载，而非行为断言失败，需提示使用者甄别
  const hasAssertionFailure = /(?:AssertionError|not ok \d+|✖|failing tests:)/i.test(redOutput)
  if (LOAD_OR_SYNTAX_ERROR_RE.test(redOutput) && !hasAssertionFailure) {
    return {
      verdict: 'CANNOT_PROVE',
      ok: false,
      summary: '无修复基准下测试仅因缺少新文件/新导出而加载失败，未执行到行为断言；请优先在既有入口上复现故障。',
    }
  }
  return {
    verdict: 'PROVEN',
    ok: true,
    summary: '已证实红 → 绿：去掉修复时复现测试失败，加回修复后全绿。',
  }
}

/** 从 node --test 输出提取简洁的通过/失败计数与首条失败标题。 */
export function summarizeTestOutput(output) {
  const text = String(output || '')
  const pass = text.match(/pass\s+(\d+)/i)?.[1] ?? '?'
  const fail = text.match(/fail\s+(\d+)/i)?.[1] ?? '?'
  const total = text.match(/tests\s+(\d+)/i)?.[1] ?? '?'
  const firstFailLine = text
    .split(/\r?\n/u)
    .map((l) => l.trim())
    .find((l) => /^(?:✖|not ok \d+|AssertionError)/.test(l)) || ''
  return { total, pass, fail, firstFailLine }
}

function gitLines(args) {
  const res = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' })
  if (res.status !== 0) return []
  return String(res.stdout || '').split(/\r?\n/u).map((s) => s.trim()).filter(Boolean)
}

function discoverChangedFiles(baseRef) {
  const tracked = gitLines(['diff', '--name-only', baseRef])
  const untracked = baseRef === 'HEAD' ? gitLines(['ls-files', '--others', '--exclude-standard']) : []
  return [...new Set([...tracked, ...untracked])].map((f) => f.replace(/\\/g, '/'))
}

function runNodeTest(cwd, testFiles) {
  // 清除外层 node --test 注入的上下文环境变量，避免在嵌套单测中调用 prove 时子进程静默跳过或吞输出
  const env = { ...process.env }
  delete env.NODE_TEST_CONTEXT
  const res = spawnSync(process.execPath, ['--test', '--test-reporter=spec', ...testFiles], {
    cwd,
    env,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  })
  return {
    status: res.status ?? 1,
    output: `${res.stdout || ''}\n${res.stderr || ''}`.trim(),
  }
}

function parseArgs(argv) {
  let baseRef = 'HEAD'
  const explicitTests = []
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--base' && argv[i + 1]) {
      baseRef = argv[++i]
    } else if (argv[i] === '--test' && argv[i + 1]) {
      explicitTests.push(argv[++i].replace(/\\/g, '/'))
    }
  }
  return { baseRef, explicitTests }
}

function main() {
  const { baseRef, explicitTests } = parseArgs(process.argv.slice(2))
  const changed = discoverChangedFiles(baseRef)
  const testFiles = explicitTests.length
    ? explicitTests
    : changed.filter((f) => f.startsWith('test/') && f.endsWith('.test.mjs') && existsSync(join(ROOT, f)))

  if (!testFiles.length) {
    console.error('[prove] 未发现变更的复现测试文件。\n修法：先在 test/ 下补充复现用例，或用 `node scripts/prove-fix.mjs --test test/<文件>.test.mjs` 指定。')
    process.exit(1)
  }

  const nonTestChanges = changed.filter((f) => !f.startsWith('test/'))
  if (!nonTestChanges.length && !explicitTests.length) {
    console.log('[prove] 当前仅改动了测试文件，无源码修复可对比（Nothing to prove）。')
    process.exit(0)
  }

  // 1. 绿测（当前工作区含修复）
  console.log(`[prove] 1/2 含修复态（GREEN）：node --test ${testFiles.join(' ')}`)
  const green = runNodeTest(ROOT, testFiles)
  const greenSummary = summarizeTestOutput(green.output)
  console.log(`  -> exit=${green.status}, tests=${greenSummary.total}, pass=${greenSummary.pass}, fail=${greenSummary.fail}`)
  if (green.status !== 0) {
    console.error(`\n${green.output}\n`)
    console.error('[prove] GREEN_FAILED：当前修复态测试未通过，请先修绿再证明。')
    process.exit(1)
  }

  // 2. 红测（临时 worktree 检出无修复的 baseRef，仅拷入复现测试文件）
  const tempParent = mkdtempSync(join(tmpdir(), 'dsh-x-prove-'))
  const worktreeDir = join(tempParent, 'base')
  const nmLink = join(worktreeDir, 'node_modules')
  let red = { status: 0, output: '' }

  try {
    const addWt = spawnSync('git', ['worktree', 'add', '--detach', '--quiet', worktreeDir, baseRef], {
      cwd: ROOT,
      encoding: 'utf8',
    })
    if (addWt.status !== 0) {
      throw new Error(`创建临时 worktree 失败：${addWt.stderr || addWt.stdout}`)
    }

    // 复用仓库根目录 node_modules，避免复制大目录
    const rootNm = join(ROOT, 'node_modules')
    if (existsSync(rootNm) && !existsSync(nmLink)) {
      symlinkSync(rootNm, nmLink, process.platform === 'win32' ? 'junction' : 'dir')
    }

    for (const rel of testFiles) {
      const srcAbs = join(ROOT, rel)
      const dstAbs = join(worktreeDir, rel)
      mkdirSync(dirname(dstAbs), { recursive: true })
      copyFileSync(srcAbs, dstAbs)
    }

    console.log(`[prove] 2/2 去修复态（RED，基于 ${baseRef}）：node --test ${testFiles.join(' ')}`)
    red = runNodeTest(worktreeDir, testFiles)
    const redSummary = summarizeTestOutput(red.output)
    console.log(`  -> exit=${red.status}, tests=${redSummary.total}, pass=${redSummary.pass}, fail=${redSummary.fail}`)
    if (redSummary.firstFailLine) {
      console.log(`  -> 首条失败：${redSummary.firstFailLine}`)
    }
  } finally {
    // 先拆 junction/symlink 本身，绝不递归进入根 node_modules
    if (existsSync(nmLink)) {
      try {
        if (process.platform === 'win32') rmdirSync(nmLink)
        else unlinkSync(nmLink)
      } catch {}
    }
    spawnSync('git', ['worktree', 'remove', '--force', worktreeDir], { cwd: ROOT, stdio: 'ignore' })
    rmSync(tempParent, { recursive: true, force: true })
  }

  const verdict = classifyProveResult({
    greenStatus: green.status,
    redStatus: red.status,
    redOutput: red.output,
  })

  console.log(`\n[prove] 结论：${verdict.verdict} — ${verdict.summary}`)
  if (!verdict.ok) {
    process.exit(1)
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
