#!/usr/bin/env node
/**
 * 提交前与 CI 快速门禁（零第三方依赖）：
 * 1. 敏感/禁止入库文件拦截（私钥、本机 electron-bin、.env 等）；
 * 2. 协作文档守门（AGENTS.md ≤100 行、REVIEW.md ≤60 行、子文档带「何时阅读」、本地链接有效）；
 * 3. JS/MJS/CJS 语法校验（node --check，并行批量执行）；
 * 4. 前后端/外壳分层边界校验（src/ 禁引 electron/shell/，shell/ 禁引 src/，public/ 禁引 node:/electron）；
 * 5. 增量反模式拦截（仅检查本次新增行 diff，不炸历史存量）：裸 fetch、散落 win32、直传 NODE_COMPILE_CACHE、
 *    launcher.css 新增硬编码 hex、HTML 新增手写 SVG <path>；
 * 6. 核心高频防呆契约测试（打包完整性、i18n、Electron 兼容、prefs、UI 防溢出）。
 *
 * 用法：
 *   node scripts/check.mjs            # 检查工作区变更 + 文档守门 + 核心契约
 *   node scripts/check.mjs --staged   # 仅检查暂存区变更（供 pre-commit hook 用）
 *   node scripts/check.mjs --all      # 全树静态检查 + 文档守门 + 核心契约（供 CI 用）
 *   node scripts/check.mjs --no-tests # 仅跑静态门禁，跳过核心契约单测
 */
import { execFile, spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

export const FORBIDDEN_PATTERNS = [
  { re: /(^|\/)release-key\.pem$/i, fix: '私钥严禁入库！执行 `git reset HEAD <文件>` 移出暂存区并妥善备份。' },
  { re: /(^|\/)electron-bin$/i, fix: 'electron-bin 是本机路径标记文件，执行 `git reset HEAD electron-bin` 并确保它在 .gitignore 中。' },
  { re: /(^|\/)\.env(\.local)?$/i, fix: '本地环境变量文件含密钥，执行 `git reset HEAD <文件>` 移出暂存区。' },
]

export const CORE_CONTRACT_TESTS = [
  'test/pack-completeness.test.mjs',
  'test/i18n-integrity.test.mjs',
  'test/electron-native-compat.test.mjs',
  'test/shell-prefs.test.mjs',
  'test/system-prefs.test.mjs',
  'test/ui-anti-slop-and-overflow.test.mjs',
]

const DOC_LIMITS = {
  'AGENTS.md': { maxLines: 100, fix: '根 AGENTS.md 超过 100 行，请把细则拆到子目录 AGENTS.md 或 docs/agents/*.md，并在根文档仅保留一行「何时阅读」入口。' },
  'REVIEW.md': { maxLines: 60, fix: 'REVIEW.md 超过 60 行，请保持精炼（只保留分级、必查项、举证与禁报清单，不写命名/排版类规则）。' },
}

const RAW_FETCH_EXEMPT = /^(src\/proxy\.js|src\/public\/|src\/compat\/|src\/perf\/)/
const RAW_WIN32_EXEMPT = /^(src\/filemanager.*\.js|src\/platform\.js|src\/compat\/|src\/perf\/|src\/public\/|src\/wsl.*\.js|src\/start\.js|src\/electron-bin\.js|src\/repair-.*\.mjs|src\/repair-.*\.js|src\/runtime-diagnostics\.js|src\/startup-diagnosis\.js)/
const SYNTAX_SKIP_PREFIX = /^(node_modules|vendor|release|data|mobile\/node_modules)\//

function gitText(args, root = ROOT) {
  const res = spawnSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
  if (res.status !== 0) return ''
  return String(res.stdout || '')
}

function gitLines(args, root = ROOT) {
  return gitText(args, root)
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean)
}

function getTargetFiles({ stagedOnly, checkAll }, root = ROOT) {
  if (checkAll) {
    return gitLines(['ls-files'], root)
  }
  if (stagedOnly) {
    return gitLines(['diff', '--cached', '--name-only', '--diff-filter=ACMR'], root)
  }
  const tracked = gitLines(['diff', '--name-only', 'HEAD', '--diff-filter=ACMR'], root)
  const untracked = gitLines(['ls-files', '--others', '--exclude-standard'], root)
  return [...new Set([...tracked, ...untracked])]
}

/** 解析 unified diff（-U0），提取每个文件本次新增的行（行号 + 内容）。 */
export function parseAddedLinesFromDiff(diffText) {
  const byFile = new Map()
  let currentFile = null
  let currentLine = 0

  for (const rawLine of String(diffText || '').split(/\r?\n/u)) {
    if (rawLine.startsWith('+++ b/')) {
      currentFile = rawLine.slice(6).replace(/\\/g, '/')
      if (!byFile.has(currentFile)) byFile.set(currentFile, [])
      continue
    }
    if (rawLine.startsWith('+++ /dev/null')) {
      currentFile = null
      continue
    }
    const hunk = rawLine.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/)
    if (hunk) {
      currentLine = Number(hunk[1])
      continue
    }
    if (!currentFile) continue
    if (rawLine.startsWith('+') && !rawLine.startsWith('+++')) {
      byFile.get(currentFile).push({ line: currentLine, text: rawLine.slice(1) })
      currentLine++
    }
  }
  return byFile
}

function collectAddedLines({ stagedOnly, checkAll }, root = ROOT) {
  if (checkAll) return new Map()
  const diffArgs = stagedOnly
    ? ['diff', '--cached', '-U0', '--diff-filter=ACMR']
    : ['diff', 'HEAD', '-U0', '--diff-filter=ACMR']
  const byFile = parseAddedLinesFromDiff(gitText(diffArgs, root))

  if (!stagedOnly) {
    const untracked = gitLines(['ls-files', '--others', '--exclude-standard'], root)
    for (const rel of untracked) {
      const norm = rel.replace(/\\/g, '/')
      const abs = join(root, rel)
      if (!existsSync(abs)) continue
      const ext = extname(norm).toLowerCase()
      if (!['.js', '.mjs', '.cjs', '.css', '.html'].includes(ext)) continue
      const lines = readFileSync(abs, 'utf8').split(/\r?\n/u)
      byFile.set(norm, lines.map((text, idx) => ({ line: idx + 1, text })))
    }
  }
  return byFile
}

export function checkForbiddenFiles(files) {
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

export function checkDocsIntegrity(root = ROOT) {
  const errors = []
  for (const [rel, cfg] of Object.entries(DOC_LIMITS)) {
    const abs = join(root, rel)
    if (!existsSync(abs)) {
      errors.push(`[文档缺失] 缺少 ${rel}\n  修法：补齐仓库根目录的 ${rel}。`)
      continue
    }
    const lineCount = readFileSync(abs, 'utf8').replace(/\r\n/g, '\n').trimEnd().split('\n').length
    if (lineCount > cfg.maxLines) {
      errors.push(`[文档超限] ${rel} 当前 ${lineCount} 行（上限 ${cfg.maxLines} 行）\n  修法：${cfg.fix}`)
    }
  }

  // 检查渐进式披露子文档是否标明「何时阅读」，并校验文档内本地相对链接无断链
  const docFiles = ['AGENTS.md', 'REVIEW.md', 'src/AGENTS.md', 'shell/AGENTS.md', 'src/public/AGENTS.md']
  const agentsDocsDir = join(root, 'docs', 'agents')
  if (existsSync(agentsDocsDir)) {
    for (const name of readdirSync(agentsDocsDir).sort()) {
      if (name.endsWith('.md')) docFiles.push(`docs/agents/${name}`)
    }
  }

  for (const rel of docFiles) {
    const abs = join(root, rel)
    if (!existsSync(abs)) continue
    const content = readFileSync(abs, 'utf8')
    if (rel !== 'AGENTS.md' && rel !== 'REVIEW.md') {
      if (!/何时阅读/.test(content)) {
        errors.push(`[缺少阅读时机] ${rel} 未声明「何时阅读」\n  修法：在文档顶部加一行 \`> 何时阅读：...\`，说明 AI 触发阅读该文档的条件。`)
      }
    }
    // 校验 Markdown 本地链接，忽略 http(s) / mailto / 纯锚点
    for (const match of content.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
      const rawTarget = match[1].trim().split(/\s+/)[0]
      if (/^(https?:|mailto:|#)/i.test(rawTarget)) continue
      const targetPath = rawTarget.split('#')[0]
      if (!targetPath) continue
      const resolved = resolve(dirname(abs), targetPath)
      if (!existsSync(resolved)) {
        errors.push(`[文档断链] ${rel} 引用了不存在的路径：${rawTarget}\n  修法：修正为当前仓库内真实路径，或删除失效链接。`)
      }
    }
  }

  return errors
}

export async function checkSyntax(files, root = ROOT, { checkAll = false } = {}) {
  const jsFiles = files
    .map((rel) => rel.replace(/\\/g, '/'))
    .filter((norm) => {
      if (SYNTAX_SKIP_PREFIX.test(norm)) return false
      // --all 模式下跳过 test/（CI 紧接着就会执行全量 npm test，避免 Windows 上多起 300+ 次 node --check 进程）
      if (checkAll && norm.startsWith('test/')) return false
      const ext = extname(norm).toLowerCase()
      return (ext === '.js' || ext === '.mjs' || ext === '.cjs') && existsSync(join(root, norm))
    })

  const errors = []
  const CONCURRENCY = 16
  let index = 0

  async function worker() {
    while (index < jsFiles.length) {
      const rel = jsFiles[index++]
      const abs = join(root, rel)
      try {
        await execFileAsync(process.execPath, ['--check', abs], { cwd: root, windowsHide: true })
      } catch (err) {
        const detail = String(err.stderr || err.stdout || err.message || '')
          .trim()
          .split(/\r?\n/u)
          .slice(0, 5)
          .join('\n  ')
        errors.push(`[语法错误] ${rel}\n  ${detail}\n  修法：修复上述语法错误后重跑 npm run check。`)
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, jsFiles.length) }, () => worker()))
  return errors
}

export function checkLayerBoundaries(files, root = ROOT) {
  const errors = []
  for (const rel of files) {
    const norm = rel.replace(/\\/g, '/')
    if (SYNTAX_SKIP_PREFIX.test(norm)) continue
    const ext = extname(norm).toLowerCase()
    if (!['.js', '.mjs', '.cjs'].includes(ext)) continue
    const abs = join(root, norm)
    if (!existsSync(abs)) continue
    const content = readFileSync(abs, 'utf8')

    if (norm.startsWith('src/') && !norm.startsWith('src/public/')) {
      if (/(?:from\s+['"]electron['"]|require\(\s*['"]electron['"]\s*\)|from\s+['"]\.\.\/shell\/)/.test(content)) {
        errors.push(
          `[分层越界] ${norm} 直接引用了 electron 或 shell/\n`
          + '  修法：核心层（src/）打包后独立运行，不能 import electron/shell；请改通过 setHost 契约或 /api/desktop 桥接。',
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
    if (norm.startsWith('src/public/')) {
      if (/(?:from\s+['"](?:electron|node:[^'"]+)['"]|require\(\s*['"](?:electron|node:[^'"]+)['"]\s*\))/.test(content)) {
        errors.push(
          `[分层越界] ${norm} 作为前端脚本引用了 electron 或 node:* 内置模块\n`
          + '  修法：前端页面同时运行在浏览器与 Electron，禁止直接 import electron/node:*，请改走后端 API 或 preload 桥接。',
        )
      }
    }
  }
  return errors
}

/** 增量反模式守门：只拦本次新增行，支持显式 `check-ignore: <原因>` 豁免。 */
export function checkIncrementalAntiPatterns(addedLinesByFile) {
  const errors = []

  for (const [norm, entries] of addedLinesByFile.entries()) {
    for (const { line, text } of entries) {
      const trimmed = text.trim()
      if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue
      if (/check-ignore:\s*\S+/.test(text)) continue

      // 1. src/ 新增裸 fetch(
      if (norm.startsWith('src/') && /\.(js|mjs|cjs)$/.test(norm) && !RAW_FETCH_EXEMPT.test(norm)) {
        if (/(?<![.\w$])fetch\s*\(/.test(text)) {
          errors.push(
            `[增量护栏 raw-fetch] ${norm}:${line}\n`
            + `  > ${trimmed}\n`
            + '  修法：外网请求请统一使用 netFetch（src/proxy.js），Node 22 全局 fetch 不认系统代理；如属本地/豁免调用请同行加 `// check-ignore: <原因>`。',
          )
        }
      }

      // 2. src/ 新增散落 process.platform === 'win32'
      if (norm.startsWith('src/') && /\.(js|mjs|cjs)$/.test(norm) && !RAW_WIN32_EXEMPT.test(norm)) {
        if (/process\.platform\s*===?\s*['"]win32['"]/.test(text)) {
          errors.push(
            `[增量护栏 raw-win32] ${norm}:${line}\n`
            + `  > ${trimmed}\n`
            + '  修法：跨平台文件/路径/打开/对话框差异请收口到 fileManager（src/filemanager.js）或 src/platform.js；如属底层例外请加 `// check-ignore: <原因>`。',
          )
        }
      }

      // 3. src/ 与 shell/ 禁止直接传 NODE_COMPILE_CACHE（src/perf/ 内部消费除外）
      if ((norm.startsWith('src/') || norm.startsWith('shell/')) && /\.(js|mjs|cjs)$/.test(norm) && !norm.startsWith('src/perf/')) {
        if (/\bNODE_COMPILE_CACHE\b/.test(text)) {
          errors.push(
            `[增量护栏 compile-cache] ${norm}:${line}\n`
            + `  > ${trimmed}\n`
            + '  修法：严禁直接设置/透传 NODE_COMPILE_CACHE 污染子进程，请改用内部变量 DSH_X_COMPILE_CACHE_DIR（由 src/perf/register.mjs 消费后清除）。',
          )
        }
      }

      // 4. launcher.css 非变量定义行禁止新增硬编码 hex 色值
      if (norm === 'src/public/launcher.css') {
        const isVarDecl = /^\s*--[\w-]+\s*:/.test(text)
        if (!isVarDecl && /#[0-9a-fA-F]{3,8}\b/.test(text)) {
          errors.push(
            `[增量护栏 css-hex] ${norm}:${line}\n`
            + `  > ${trimmed}\n`
            + '  修法：组件样式请消费 :root / 主题块中的 var(--*) 设计变量，不要新增硬编码色值；如确需独立常量请定义变量或加 `/* check-ignore: <原因> */`。',
          )
        }
      }

      // 5. src/public/*.html 禁止新增手写 SVG <path d=...>（统一走 icons.svg 雪碧图）
      if (norm.startsWith('src/public/') && norm.endsWith('.html')) {
        if (/<path\b[^>]*\bd=/.test(text)) {
          errors.push(
            `[增量护栏 raw-svg] ${norm}:${line}\n`
            + `  > ${trimmed}\n`
            + '  修法：页面图标统一用 <svg><use href="/icons.svg#lucide-xxx"/></svg>（源码放 scripts/icons/lucide-1.69.0/ 后跑 npm run icons）；如属既定自绘例外请加 `<!-- check-ignore: <原因> -->`。',
          )
        }
      }
    }
  }

  return errors
}

function runCoreContractTests(root = ROOT) {
  const existing = CORE_CONTRACT_TESTS.filter((file) => existsSync(join(root, file)))
  if (!existing.length) return true
  console.log(`\n[check] 运行 ${existing.length} 个核心契约单测…`)
  const res = spawnSync(process.execPath, ['--test', ...existing], {
    cwd: root,
    stdio: 'inherit',
  })
  return res.status === 0
}

async function main() {
  const args = new Set(process.argv.slice(2))
  const stagedOnly = args.has('--staged')
  const checkAll = args.has('--all')
  const skipTests = args.has('--no-tests')

  const startedAt = Date.now()
  const files = getTargetFiles({ stagedOnly, checkAll })
  const addedLines = collectAddedLines({ stagedOnly, checkAll })
  const modeLabel = checkAll ? '全树 (--all)' : stagedOnly ? '暂存区 (--staged)' : '工作区变更'
  console.log(`[check] 模式：${modeLabel}（扫描 ${files.length} 个文件）`)

  const errors = [
    ...checkForbiddenFiles(files),
    ...checkDocsIntegrity(ROOT),
    ...(await checkSyntax(files, ROOT, { checkAll })),
    ...checkLayerBoundaries(files, ROOT),
    ...checkIncrementalAntiPatterns(addedLines),
  ]

  if (errors.length) {
    console.error('\n[check] 静态门禁拦截到以下问题：\n')
    for (const err of errors) console.error(`✗ ${err}\n`)
    process.exit(1)
  }

  if (!skipTests) {
    const testsOk = runCoreContractTests(ROOT)
    if (!testsOk) {
      console.error('\n[check] 核心契约测试未通过，请按上方失败指引修复后再提交。')
      process.exit(1)
    }
  }

  console.log(`\n[check] 全部通过（${Date.now() - startedAt} ms）。`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main()
}
