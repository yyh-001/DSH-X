/**
 * CLI 输出脱敏：确保 AI 代理读取的任何 JSON、日志或错误文本都不会泄露管理令牌、
 * 云同步密钥、SSH 密码/口令、Authorization/Cookie 头或 API 密钥。
 */

const SENSITIVE_KEY_RE = /^(?:password|passphrase|secret|secretaccesskey|sessiontoken|passwordsecret|passphrasesecret|launchtoken|managertoken|cookie|set-cookie|authorization|apikey|api_key|accesskeysecret|privatekey|tunneltoken|refresh_token|access_token|bearer)$/i

const AUTH_SECRET_KEY_PARTS = /(?:password|passphrase|secret|authorization|cookie|privatekey)/i

/** 对任意纯文本做敏感信息打码。 */
export function redactText(input, { preservePairingUrl = false } = {}) {
  let text = String(input ?? '')
  if (!text) return ''
  text = text
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/giu, '$1[REDACTED]')
    .replace(/\b(authorization|cookie|set-cookie)\s*[:=]\s*[^\r\n;]+/giu, '$1=[REDACTED]')
    .replace(/\bdsh-auth-[A-Za-z0-9_-]+=[^\s;,"'`]+/giu, 'dsh-auth-[REDACTED]')
    .replace(/\b(password|passphrase|secret|secretAccessKey|sessionToken|apiKey|api_key|launchToken|managerToken|tunnelToken)\s*[:=]\s*\S+/giu, '$1=[REDACTED]')
    .replace(/\b(sk|ak|ghp|gho|github_pat)[-_][A-Za-z0-9_-]{8,}/gu, '$1-[REDACTED]')
  if (!preservePairingUrl) {
    text = text.replace(/([?&]token=)[^\s&"'`]+/giu, '$1[REDACTED]')
  }
  return text
}

/**
 * 深度脱敏输出对象。
 * - `preservePairing`: 仅用于 `dshx mobile pair` 显式索取一次性配对码/链接时，不误伤配对载荷。
 * - `preserveWorkflowTokens`: 保留导入/更新检查返回的一次性内部工作流 token 字段（非认证凭据）。
 */
export function redactValue(value, options = {}) {
  const { preservePairing = false, preserveWorkflowTokens = false, seen = new WeakSet(), keyName = '' } = options
  if (value === null || value === undefined) return value
  if (typeof value === 'string') {
    if (keyName) {
      if (SENSITIVE_KEY_RE.test(keyName) || AUTH_SECRET_KEY_PARTS.test(keyName)) {
        return value ? '[REDACTED]' : ''
      }
      if (keyName === 'token' && !preserveWorkflowTokens) {
        return value ? '[REDACTED]' : ''
      }
    }
    return redactText(value, { preservePairingUrl: preservePairing })
  }
  if (typeof value !== 'object') return value
  if (seen.has(value)) return '[Circular]'
  seen.add(value)
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, { preservePairing, preserveWorkflowTokens, seen }))
  }
  const out = {}
  for (const [key, item] of Object.entries(value)) {
    if (SENSITIVE_KEY_RE.test(key) || (AUTH_SECRET_KEY_PARTS.test(key) && typeof item === 'string' && !/^has[A-Z]/.test(key))) {
      out[key] = item ? '[REDACTED]' : item
      continue
    }
    if (key === 'token' && typeof item === 'string' && !preserveWorkflowTokens) {
      out[key] = item ? '[REDACTED]' : ''
      continue
    }
    out[key] = redactValue(item, { preservePairing, preserveWorkflowTokens, seen, keyName: key })
  }
  return out
}
