#!/usr/bin/env node
/**
 * AI Agent PreToolUse 操作拦截（Edit / Write / MultiEdit）：
 * 禁止直接手改生成产物与高危敏感文件，报错时直接给出正确改法（exit 2）。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const PROTECTED_PATHS = [
  {
    re: /(^|\/)src\/public\/icons\.svg$/i,
    message: '[edit-guard] src/public/icons.svg 是自动生成的图标雪碧图，严禁手改。\n修法：编辑 scripts/icons/lucide-1.69.0/ 中的源图标后，执行 `npm run icons` 重新生成。',
  },
  {
    re: /(^|\/)release-key\.pem$/i,
    message: '[edit-guard] release-key.pem 是发版私钥，严禁通过 AI 工具改写或入库。\n修法：不要修改该文件，确保 release/ 位于 .gitignore 中。',
  },
  {
    re: /(^|\/)electron-bin$/i,
    message: '[edit-guard] electron-bin 是本机路径标记文件，严禁修改或提交。\n修法：跳过该文件，保持其在 .gitignore 中。',
  },
  {
    re: /(^|\/)\.env(\.local)?$/i,
    message: '[edit-guard] .env / .env.local 含本机敏感凭据，禁止 AI 直接改写。\n修法：如需示例配置请维护 .env.example，真实密钥由用户本地配置。',
  },
]

/** 检查目标文件路径是否受保护；允许返回 null，拦截返回带修法的提示。 */
export function checkEditPath(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) return null
  const norm = filePath.replace(/\\/g, '/')
  for (const rule of PROTECTED_PATHS) {
    if (rule.re.test(norm)) return rule.message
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
  const filePath = payload?.tool_input?.file_path ?? payload?.tool_input?.Path ?? payload?.tool_input?.notebook_path
  const reason = checkEditPath(filePath)
  if (reason) {
    process.stderr.write(`${reason}\n`)
    process.exit(2)
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
