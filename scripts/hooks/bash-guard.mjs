#!/usr/bin/env node
/**
 * AI Agent PreToolUse 操作拦截（Bash / Shell）：
 * 对应 .claude/settings.json，在执行高风险或已知高频翻车命令前拦截（exit 2），直接把修法告诉 Agent：
 * 1. 禁止把测试命令接管道（| head / | tail / Select-Object），防止缓冲吞掉真实失败输出；
 * 2. 禁止 git commit/push 使用 --no-verify 跳过提交前门禁；
 * 3. 禁止未经用户明确确认自动执行 npm run dist / scripts/pack.mjs 全量打包。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const TEST_CMD_RE = /(?:npm\s+(?:run\s+)?(?:test(?::affected)?|check|prove)\b|node\s+--test\b|node\s+scripts\/(?:run-tests|test-affected|check|prove-fix)\.mjs\b)/i
const PIPE_TRUNC_RE = /\|\s*(?:head|tail|more|less|grep|findstr|Select-Object)\b/i

/** 检查一条 shell 命令是否触犯操作护栏；通过返回 null，拦截返回带修法的错误文案。 */
export function checkBashCommand(command) {
  if (typeof command !== 'string' || !command.trim()) return null
  const cmd = command.trim()

  // 按换行与 ; / && / || 拆成单条子命令，逐段检查管道，避免跨命令误判
  const segments = cmd.split(/(?:\r?\n|;|&&|\|\|)+/u)
  for (const seg of segments) {
    if (TEST_CMD_RE.test(seg) && PIPE_TRUNC_RE.test(seg)) {
      return [
        '[bash-guard] 禁止把测试或门禁命令接管道（| head / | tail / Select-Object 会吞掉真实失败输出）。',
        '修法：直接运行测试命令以保留完整结果；如需落盘留证请用重定向：`npm test > test-run.log 2>&1`。',
      ].join('\n')
    }
  }

  // 禁止 --no-verify 或 git commit -n 绕过 pre-commit 门禁
  if (/\bgit\s+(?:commit|push)\b[^\n;&|]*(?:--no-verify\b)/.test(cmd)
    || /\bgit\s+commit\b[^\n;&|]*\s-[a-zA-Z]*n(?:\s|$)/.test(cmd)) {
    return [
      '[bash-guard] 禁止使用 --no-verify / -n 跳过提交前门禁。',
      '修法：先按 `npm run check` 的报错修法解决问题，再正常执行提交。',
    ].join('\n')
  }

  // 禁止未经明确确认自动打全量安装包（允许 --stage-only 组装核心，或显式带 DSH_ALLOW_DIST=1）
  const isFullDist = /\bnpm\s+run\s+dist\b/.test(cmd)
    || (/\bnode\s+scripts\/pack\.mjs\b/.test(cmd) && !/--stage-only\b/.test(cmd))
  if (isFullDist && !/\bDSH_ALLOW_DIST=1\b/.test(cmd)) {
    return [
      '[bash-guard] 硬规矩禁止自动执行 npm run dist / 全量打包。',
      '修法：仅在用户明确要求打包后执行；确认后请显式带 `DSH_ALLOW_DIST=1` 前缀再运行，本地验证请改用 `npm run dev:core` 或 `npm run stage:core`。',
    ].join('\n')
  }

  return null
}

function main() {
  let payload
  try {
    payload = JSON.parse(readFileSync(0, 'utf8'))
  } catch {
    return
  }
  const command = payload?.tool_input?.command ?? payload?.tool_input?.CommandLine
  const reason = checkBashCommand(command)
  if (reason) {
    process.stderr.write(`${reason}\n`)
    process.exit(2)
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
