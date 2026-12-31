/**
 * AI 协作门禁、操作拦截、自动选测与红→绿自证契约回归测试：
 * - 验证 scripts/check.mjs 的 --all 全树模式（防止 CI 空跑 0 文件）、文档守门、分层边界与增量反模式拦截；
 * - 验证 scripts/hooks/{bash,edit}-guard.mjs 与 .claude/settings.json 操作拦截与修法提示；
 * - 验证 scripts/test-affected.mjs 目录 + 词干选测与 mobile 联动；
 * - 验证 scripts/prove-fix.mjs 的红→绿结果分类；
 * - 验证 .github/workflows/ci.yml 使用 --all 执行静态门禁。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  checkDocsIntegrity,
  checkForbiddenFiles,
  checkIncrementalAntiPatterns,
  checkLayerBoundaries,
  parseAddedLinesFromDiff,
} from '../scripts/check.mjs'
import { checkBashCommand } from '../scripts/hooks/bash-guard.mjs'
import { checkEditPath } from '../scripts/hooks/edit-guard.mjs'
import { classifyProveResult, summarizeTestOutput } from '../scripts/prove-fix.mjs'
import { extractKeywords, selectAffectedPlan } from '../scripts/test-affected.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))

test('CI 配置调用 npm run check -- --all，且 --all 模式扫描真实 tracked 文件（不再空跑 0 文件）', () => {
  const ci = readFileSync(join(ROOT, '.github/workflows/ci.yml'), 'utf8')
  assert.match(ci, /npm run check -- --all/, '修复：ci.yml 必须使用 npm run check -- --all，避免干净检出时扫描 0 个文件')

  const res = spawnSync(process.execPath, ['scripts/check.mjs', '--all', '--no-tests'], {
    cwd: ROOT,
    encoding: 'utf8',
  })
  assert.equal(res.status, 0, `check --all --no-tests 失败：\n${res.stdout}\n${res.stderr}`)
  const match = (res.stdout || '').match(/扫描\s+(\d+)\s+个文件/)
  assert.ok(match && Number(match[1]) > 100, `期望 --all 模式扫描全仓 tracked 文件（>100），实际输出：${res.stdout}`)
})

test('当前仓库协作文档满足行数上限、何时阅读声明与零断链', () => {
  const errors = checkDocsIntegrity(ROOT)
  assert.deepEqual(errors, [], `文档守门存在问题：\n${errors.join('\n')}`)

  const agentsLines = readFileSync(join(ROOT, 'AGENTS.md'), 'utf8').trimEnd().split(/\r?\n/).length
  const reviewLines = readFileSync(join(ROOT, 'REVIEW.md'), 'utf8').trimEnd().split(/\r?\n/).length
  assert.ok(agentsLines <= 100, `AGENTS.md 行数超限：${agentsLines}`)
  assert.ok(reviewLines <= 60, `REVIEW.md 行数超限：${reviewLines}`)
})

test('checkDocsIntegrity 能拦截超长文档、缺何时阅读与断链并给出修法', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-x-doc-check-'))
  try {
    mkdirSync(join(dir, 'docs', 'agents'), { recursive: true })
    writeFileSync(join(dir, 'AGENTS.md'), Array.from({ length: 105 }, (_, i) => `line ${i}`).join('\n'))
    writeFileSync(join(dir, 'REVIEW.md'), '# REVIEW\n[bad](docs/agents/missing.md)\n')
    writeFileSync(join(dir, 'docs', 'agents', 'sample.md'), '# 无触发条件文档\n')

    const errors = checkDocsIntegrity(dir)
    assert.ok(errors.some((e) => e.includes('AGENTS.md') && e.includes('修法：')))
    assert.ok(errors.some((e) => e.includes('缺少阅读时机') && e.includes('sample.md')))
    assert.ok(errors.some((e) => e.includes('文档断链') && e.includes('missing.md')))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('checkForbiddenFiles 与 checkLayerBoundaries 拦截越界与敏感文件', () => {
  const forbidden = checkForbiddenFiles(['release/release-key.pem', 'electron-bin', '.env.local', 'src/server.js'])
  assert.equal(forbidden.length, 3)

  const dir = mkdtempSync(join(tmpdir(), 'dsh-x-layer-check-'))
  try {
    mkdirSync(join(dir, 'src', 'public'), { recursive: true })
    mkdirSync(join(dir, 'shell'), { recursive: true })
    writeFileSync(join(dir, 'src', 'bad-core.js'), "import { app } from 'electron'\n")
    writeFileSync(join(dir, 'shell', 'bad-shell.mjs'), "import x from '../src/settings.js'\n")
    writeFileSync(join(dir, 'src', 'public', 'bad-ui.js'), "import fs from 'node:fs'\n")

    const errors = checkLayerBoundaries(['src/bad-core.js', 'shell/bad-shell.mjs', 'src/public/bad-ui.js'], dir)
    assert.equal(errors.length, 3, `应拦截 3 处分层越界，实际：${errors.join('\n')}`)
    assert.ok(errors.every((e) => e.includes('修法：')))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('checkIncrementalAntiPatterns 只拦新增反模式并支持 check-ignore 豁免', () => {
  const diff = [
    'diff --git a/src/services/demo.js b/src/services/demo.js',
    '+++ b/src/services/demo.js',
    '@@ -10,0 +11,4 @@',
    '+const res = await fetch("https://example.com")',
    '+const ok = await fetch("http://127.0.0.1") // check-ignore: 本地环回',
    '+const win = process.platform === "win32"',
    '+process.env.NODE_COMPILE_CACHE = "/tmp"',
    'diff --git a/src/public/launcher.css b/src/public/launcher.css',
    '+++ b/src/public/launcher.css',
    '@@ -200,0 +201,3 @@',
    '+  --custom-ok: #112233;',
    '+  color: #ff00aa;',
    '+  background: #abcdef; /* check-ignore: 特殊过渡测试 */',
    'diff --git a/src/public/index.html b/src/public/index.html',
    '+++ b/src/public/index.html',
    '@@ -50,0 +51,2 @@',
    '+<svg><use href="/icons.svg#lucide-plus"/></svg>',
    '+<svg><path d="M0 0 L10 10"/></svg>',
  ].join('\n')

  const added = parseAddedLinesFromDiff(diff)
  const errors = checkIncrementalAntiPatterns(added)
  assert.equal(errors.length, 5, `期望拦截 5 条新增反模式，实际：\n${errors.join('\n')}`)
  assert.ok(errors.some((e) => e.includes('raw-fetch') && e.includes('netFetch')))
  assert.ok(errors.some((e) => e.includes('raw-win32') && e.includes('fileManager')))
  assert.ok(errors.some((e) => e.includes('compile-cache') && e.includes('DSH_X_COMPILE_CACHE_DIR')))
  assert.ok(errors.some((e) => e.includes('css-hex') && e.includes('#ff00aa')))
  assert.ok(errors.some((e) => e.includes('raw-svg') && e.includes('icons.svg')))
})

test('操作拦截 hooks（bash-guard / edit-guard）与 .claude/settings.json 正确拦截高危操作并给出修法', () => {
  const settings = JSON.parse(readFileSync(join(ROOT, '.claude/settings.json'), 'utf8'))
  assert.ok(Array.isArray(settings?.hooks?.PreToolUse) && settings.hooks.PreToolUse.length >= 2)
  assert.ok(existsSync(join(ROOT, 'scripts/hooks/bash-guard.mjs')))
  assert.ok(existsSync(join(ROOT, 'scripts/hooks/edit-guard.mjs')))

  // bash-guard 应拦截
  assert.match(checkBashCommand('npm test | head -n 20') || '', /修法：/)
  assert.match(checkBashCommand('node --test test/cli.test.mjs | Select-Object -Last 10') || '', /修法：/)
  assert.match(checkBashCommand('git commit --no-verify -m "x"') || '', /修法：/)
  assert.match(checkBashCommand('git commit -n -m "x"') || '', /修法：/)
  assert.match(checkBashCommand('npm run dist') || '', /修法：/)
  assert.match(checkBashCommand('node scripts/pack.mjs') || '', /修法：/)

  // bash-guard 应放行
  assert.equal(checkBashCommand('npm test'), null)
  assert.equal(checkBashCommand('npm test > test.log 2>&1'), null)
  assert.equal(checkBashCommand('git commit -m "fix: demo"'), null)
  assert.equal(checkBashCommand('npm run stage:core'), null)
  assert.equal(checkBashCommand('node scripts/pack.mjs --stage-only'), null)
  assert.equal(checkBashCommand('DSH_ALLOW_DIST=1 npm run dist'), null)

  // edit-guard 应拦截与放行
  assert.match(checkEditPath('C:\\repo\\src\\public\\icons.svg') || '', /npm run icons/)
  assert.match(checkEditPath('release/release-key.pem') || '', /私钥/)
  assert.match(checkEditPath('electron-bin') || '', /本机路径/)
  assert.match(checkEditPath('.env.local') || '', /敏感凭据/)
  assert.equal(checkEditPath('src/public/launcher.css'), null)
  assert.equal(checkEditPath('.env.example'), null)
})

test('test-affected 按目录与模块词干精准命中相关单测并联动 mobile/', () => {
  const allTests = readdirSync(join(ROOT, 'test')).filter((f) => f.endsWith('.test.mjs')).sort()

  assert.deepEqual(extractKeywords('src/profile-backups.js'), ['profile', 'backup'])

  const fmPlan = selectAffectedPlan(['src/filemanager-windows.js'], allTests)
  assert.ok(fmPlan.tests.includes('test/filemanager.test.mjs'), `应命中 filemanager.test.mjs，实际：${fmPlan.tests.join(', ')}`)

  const wslPlan = selectAffectedPlan(['src/wsl.js'], allTests)
  assert.ok(wslPlan.tests.includes('test/wsl.test.mjs') && wslPlan.tests.includes('test/wsl-path.test.mjs'))

  const mcpPlan = selectAffectedPlan(['src/mcp.js'], allTests)
  assert.ok(mcpPlan.tests.includes('test/mcp.test.mjs'))

  const mobilePlan = selectAffectedPlan(['mobile/web-overlay/native-bridge.js'], allTests)
  assert.equal(mobilePlan.runMobile, true)

  const docOnlyPlan = selectAffectedPlan(['README.md'], allTests)
  assert.deepEqual(docOnlyPlan.tests, [])
  assert.equal(docOnlyPlan.runMobile, false)

  const guardPlan = selectAffectedPlan(['AGENTS.md'], allTests)
  assert.ok(guardPlan.tests.includes('test/agent-guardrails.test.mjs'))
})

test('prove-fix 结果分类准确区分 PROVEN / NOT_PROVEN / GREEN_FAILED / CANNOT_PROVE', () => {
  assert.equal(classifyProveResult({ greenStatus: 1, redStatus: 1, redOutput: '' }).verdict, 'GREEN_FAILED')
  assert.equal(classifyProveResult({ greenStatus: 0, redStatus: 0, redOutput: '' }).verdict, 'NOT_PROVEN')
  assert.equal(
    classifyProveResult({ greenStatus: 0, redStatus: 1, redOutput: 'not ok 1 - bug\nAssertionError: expected 1' }).verdict,
    'PROVEN',
  )
  assert.equal(
    classifyProveResult({ greenStatus: 0, redStatus: 1, redOutput: 'Error [ERR_MODULE_NOT_FOUND]: Cannot find module' }).verdict,
    'CANNOT_PROVE',
  )

  const summary = summarizeTestOutput('ℹ tests 5\nℹ pass 4\nℹ fail 1\n✖ bad case')
  assert.deepEqual(summary, { total: '5', pass: '4', fail: '1', firstFailLine: '✖ bad case' })
})

test('prove-fix 端到端在临时 git 仓证实红 → 绿，并拦截去掉修复依然通过的伪测试', () => {
  const repo = mkdtempSync(join(tmpdir(), 'dsh-x-prove-e2e-'))
  try {
    mkdirSync(join(repo, 'scripts'), { recursive: true })
    mkdirSync(join(repo, 'src'), { recursive: true })
    mkdirSync(join(repo, 'test'), { recursive: true })

    // 复制 prove-fix.mjs 到临时仓库，构造一个带 bug 的基线提交
    writeFileSync(join(repo, 'package.json'), '{"type":"module"}\n')
    writeFileSync(join(repo, 'scripts', 'prove-fix.mjs'), readFileSync(join(ROOT, 'scripts/prove-fix.mjs'), 'utf8'))
    writeFileSync(join(repo, 'src', 'math.js'), 'export const add = (a, b) => a - b\n')

    const git = (args) => {
      const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8' })
      assert.equal(r.status, 0, `git ${args.join(' ')} 失败：${r.stderr}`)
    }
    git(['init', '-q'])
    git(['config', 'user.email', 'test@example.com'])
    git(['config', 'user.name', 'Test'])
    git(['add', '.'])
    git(['commit', '-q', '-m', 'chore: init'])

    // 应用真实修复 + 真实复现测试 -> 应判定 PROVEN
    writeFileSync(join(repo, 'src', 'math.js'), 'export const add = (a, b) => a + b\n')
    writeFileSync(
      join(repo, 'test', 'math.test.mjs'),
      "import assert from 'node:assert/strict'\nimport test from 'node:test'\nimport { add } from '../src/math.js'\ntest('add', () => assert.equal(add(2, 3), 5))\n",
    )
    const proven = spawnSync(process.execPath, ['scripts/prove-fix.mjs', '--test', 'test/math.test.mjs'], {
      cwd: repo,
      encoding: 'utf8',
    })
    assert.equal(proven.status, 0, `真实修复应通过 prove：\n${proven.stdout}\n${proven.stderr}`)
    assert.match(proven.stdout, /PROVEN/)

    // 伪测试（不依赖修复，去掉修复也绿） -> 应拦截为 NOT_PROVEN
    writeFileSync(
      join(repo, 'test', 'fake.test.mjs'),
      "import assert from 'node:assert/strict'\nimport test from 'node:test'\ntest('always pass', () => assert.equal(1, 1))\n",
    )
    const fake = spawnSync(process.execPath, ['scripts/prove-fix.mjs', '--test', 'test/fake.test.mjs'], {
      cwd: repo,
      encoding: 'utf8',
    })
    assert.notEqual(fake.status, 0, '伪测试不应通过 prove')
    assert.match(`${fake.stdout}\n${fake.stderr}`, /NOT_PROVEN/)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})
