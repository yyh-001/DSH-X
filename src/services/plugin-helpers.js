/**
 * 插件进程输出解码、错误人话化与悬空链接清理轻量工具。
 * 从 services/plugins-packs.js 拆出以便 server.js 保留全部同步导出，同时将插件/整合包/registry 重模块推迟到按需加载。
 */
import { lstatSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'

export const PACK_MARKET_TTL = 10 * 60 * 1000
export const PACK_INBOX_TTL = 6 * 60 * 60 * 1000

const NPM_NOISE = [
  /A complete log of this run can be found in:/i,
  /In most cases you or one of your dependencies are requesting/i,
  /a package version that doesn't exist\.?$/i,
]

function describeNpmFailureLite(text) {
  const lines = String(text || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  return lines
    .filter((line) => /^(?:npm )?(?:error|ERR!)/i.test(line))
    .map((line) => line.replace(/^(?:npm )?(?:error|ERR!)\s*/i, '').trim())
    .filter((line) => line && !/^code \S+$/i.test(line) && !NPM_NOISE.some((noise) => noise.test(line)))
    .slice(0, 2)
    .join('\n')
}

/** 兼容检查的拒绝不是 pnpm 故障；保留原因，别引导用户绕过检查强装。 */
export function describePluginFailure(output, label, code) {
  const text = String(output || '').replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
  if (/\bpnpm(?:\.cmd)?['"]?\s+(?:was not found|is not recognized|不是内部|\uFFFD)/i.test(text)) {
    return '找不到 pnpm，插件尚未更新。请安装 pnpm 并加入 PATH，或使用完整 DSH-X 安装包，然后重启启动器。'
  }
  const incompatible = text.match(/Plugin\s+(\S+)\s+is incompatible with dsh\s+([^\s:]+):\s*peerDependencies\s*(\{[\s\S]*?\})/i)
  if (incompatible) {
    let required = []
    try {
      const peers = JSON.parse(incompatible[3])
      required = [...new Set(Object.entries(peers).filter(([name]) => name.startsWith('@deepseek-ai/')).map(([, spec]) => String(spec)))]
    } catch { /* 声明格式变化时仍显示拒绝原因，不退回只有退出码。 */ }
    return `${incompatible[1]} 与当前使用的 DSH ${incompatible[2]} 不兼容。\n${required.length ? `插件要求的 DSH 组件版本：${required.join('、')}。\n` : ''}请先在版本管理中安装兼容的 DSH；如果此配置正在运行旧版，请停止旧版后再更新插件。`
  }
  const npmReason = describeNpmFailureLite(text)
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  const reasons = lines.filter((line) => /ERR_PNPM_|\bdsh:\s*(?:error|installation rejected|failed|cannot|could not)|\b(?:Error|EACCES|EPERM|ENOSPC|ECONNRESET|ETIMEDOUT|ENOTFOUND)\b/i.test(line))
    .filter((line) => !/plugin command failed; diagnostics:|nothing was installed|to accept the risk|--accept-risk/i.test(line))
  const reason = (npmReason || reasons.slice(0, 3).join('\n') || lines.filter((line) => !/plugin command failed; diagnostics:|nothing was installed|--accept-risk|^Progress:/i.test(line)).slice(-3).join('\n')).slice(0, 3000)
  return reason ? `${label} 失败\n${reason}` : `${label} 失败（退出码 ${code}，命令未提供具体原因；请查看日志）`
}

/** 同一条子进程流可能混有 Node 的 UTF-8 和 cmd 的 GBK；逐行辨认，保留原始中文原因。 */
export function decodeProcessOutput(bytes, platform = process.platform) {
  if (typeof bytes === 'string') return bytes
  if (!bytes) return ''
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
  catch { return platform === 'win32' ? new TextDecoder('gb18030').decode(bytes) : Buffer.from(bytes).toString('utf8') }
}

/**
 * 清掉 node_modules 里悬空的链接（断链），返回清掉的数量。
 */
export function pruneDanglingLinks(dir, depth = 1) {
  let removed = 0
  let entries = []
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return 0
  }
  for (const entry of entries) {
    const path = join(dir, entry.name)
    let isLink = false
    try {
      isLink = lstatSync(path).isSymbolicLink()
    } catch {
      continue
    }
    if (!isLink) {
      if (depth > 0 && entry.name.startsWith('@') && entry.isDirectory()) {
        removed += pruneDanglingLinks(path, depth - 1)
      }
      continue
    }
    try {
      statSync(path)
      continue
    } catch {
      try {
        unlinkSync(path)
        removed += 1
      } catch { /* 摘不掉就算了，别把安装本身搞挂 */ }
    }
  }
  return removed
}

/** 网络失败的说明：undici 只会给一句 fetch failed，真正的原因藏在 error.cause 里。 */
export function describeFetchError(error, url = '') {
  if (error?.proxyError) {
    return `走代理没通（${describeFetchError(error.proxyError, error.proxyUrl || '')}），直连也没通`
  }
  const cause = error?.cause
  const code = String(cause?.code || cause?.errno || '').toUpperCase()
  const causeMessage = String(cause?.message || '')
  const host = (() => {
    try {
      return new URL(String(url)).host
    } catch {
      return ''
    }
  })()
  if (code === 'ENOENT' || code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    return `${host || '域名'} 解析不出来（DNS 返回了空地址，通常是 DNS 被污染）`
  }
  if (['ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET', 'UND_ERR_HEADERS_TIMEOUT'].includes(code)) {
    return `连不上 ${host || '目标'}（${code}）`
  }
  if (/certificate|self.signed|CERT_|TLS|SSL/i.test(causeMessage)) {
    return `${host || '目标'} 的证书校验不过（${causeMessage}）`
  }
  const detail = error?.message || '请求失败'
  return `${host ? `${host}：` : ''}${detail}${code ? `（${code}）` : ''}`
}

/** 一个 release 里的整合包资产：.dspack 优先，其次 .zip（生态里的发布约定）；没有就是 null。 */
export function packAssetOf(payload) {
  const assets = Array.isArray(payload?.assets) ? payload.assets : []
  return assets.find((item) => /\.dspack$/i.test(item.name)) || assets.find((item) => /\.zip$/i.test(item.name)) || null
}
