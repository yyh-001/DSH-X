import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const MOBILE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const REPO_ROOT = resolve(MOBILE_DIR, '..')
const DEFAULT_SRC_MOBILE = join(REPO_ROOT, 'src', 'public', 'mobile')
const DEFAULT_SRC_ICON = join(REPO_ROOT, 'src', 'public', 'icon.png')
const DEFAULT_OVERLAY_BRIDGE = join(MOBILE_DIR, 'web-overlay', 'native-bridge.js')
const DEFAULT_WWW_DIR = join(MOBILE_DIR, 'www')

export const MOBILE_WEB_ASSETS = [
  'style.css',
  'app.js',
  'i18n.js',
  'routes.js',
  'pwa-guide.js',
  'manage.js',
  'manifest.json',
]

/**
 * 提取单个 JS 文件中通过相对路径引用的 ESM 模块说明符（`./...` 或 `../...`）。
 * 覆盖 static import/export-from、side-effect import 与 dynamic import()。
 */
export function extractRelativeEsmSpecifiers(source) {
  const cleaned = String(source || '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[ \t])\/\/[^\n]*/gm, '$1')

  const specifiers = new Set()
  const patterns = [
    /(?:^|[;\n])\s*(?:import|export)(?:\s+(?:[\w$]+\s*,\s*)?(?:\{[^}]*\}|\*(?:\s+as\s+[\w$]+)?|[\w$]+)|\s*\{[^}]*\})\s*from\s*['"](\.\.?\/[^'"]+)['"]/g,
    /(?:^|[;\n])\s*import\s*['"](\.\.?\/[^'"]+)['"]/g,
    /\bimport\s*\(\s*(?:['"](\.\.?\/[^'"]+)['"]|`(\.\.?\/[^`$]+)`)\s*(?:,[^)]*)?\)/g,
  ]

  for (const re of patterns) {
    let match
    while ((match = re.exec(cleaned)) !== null) {
      const spec = match[1] || match[2]
      if (spec) specifiers.add(spec)
    }
  }
  return [...specifiers]
}

/**
 * 校验目标目录内所有已复制 `.js` 文件的相对 ESM 导入目标是否全部存在，
 * 避免拆分模块漏打包导致 Capacitor WebView 启动后 404 永久白屏。
 */
export function verifyBundledEsmImports(outDir) {
  const missing = []
  const entries = readdirSync(outDir, { withFileTypes: true })
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.js')) continue
    const filePath = join(outDir, entry.name)
    const content = readFileSync(filePath, 'utf8')
    const specifiers = extractRelativeEsmSpecifiers(content)
    for (const specifier of specifiers) {
      const cleanRel = specifier.split(/[?#]/)[0]
      const targetPath = resolve(dirname(filePath), cleanRel)
      if (!existsSync(targetPath)) {
        missing.push(`${entry.name} -> ${specifier}`)
      }
    }
  }
  if (missing.length > 0) {
    throw new Error(
      `syncWeb 完整性校验失败：以下 ESM 相对导入目标缺失于 ${outDir}：\n- ${missing.join('\n- ')}`,
    )
  }
}

const JS_REGEX_BEFORE_KEYWORDS = new Set([
  'return',
  'case',
  'throw',
  'else',
  'do',
  'typeof',
  'void',
  'delete',
  'in',
  'instanceof',
  'new',
  'of',
  'await',
  'yield',
  'export',
  'default',
])

const JS_CONTROL_HEADER_KEYWORDS = new Set(['if', 'while', 'for', 'with'])

const JS_OBJECT_BEFORE_KEYWORDS = new Set([
  'return',
  'throw',
  'yield',
  'await',
  'case',
  'default',
  'in',
  'of',
  'typeof',
  'void',
  'delete',
  'new',
  'instanceof',
])

const JS_OBJECT_BEFORE_PUNCTS = new Set([
  '=',
  '(',
  '[',
  ',',
  '?',
  ':',
  '+=',
  '-=',
  '*=',
  '/=',
  '%=',
  '**=',
  '&=',
  '|=',
  '^=',
  '<<=',
  '>>=',
  '>>>=',
  '&&=',
  '||=',
  '??=',
  '&&',
  '||',
  '??',
  '==',
  '!=',
  '===',
  '!==',
  '<',
  '<=',
  '>',
  '>=',
  '+',
  '-',
  '*',
  '/',
  '%',
  '**',
  '&',
  '|',
  '^',
  '<<',
  '>>',
  '>>>',
  '!',
  '~',
  '...',
])

const JS_SAFE_DROP_NL_AFTER = new Set([
  '{',
  '(',
  '[',
  ',',
  ';',
  ':',
  '?',
  '=',
  '+=',
  '-=',
  '*=',
  '/=',
  '%=',
  '**=',
  '&=',
  '|=',
  '^=',
  '<<=',
  '>>=',
  '>>>=',
  '&&=',
  '||=',
  '??=',
  '&&',
  '||',
  '??',
  '==',
  '!=',
  '===',
  '!==',
  '<',
  '<=',
  '>',
  '>=',
  '+',
  '-',
  '*',
  '/',
  '%',
  '**',
  '&',
  '|',
  '^',
  '<<',
  '>>',
  '>>>',
  '=>',
  '.',
  '?.',
  '...',
  '!',
  '~',
])

const JS_SAFE_DROP_NL_BEFORE = new Set([')', ']', '}', ',', ';'])

const JS_RESTRICTED_AFTER_KEYWORDS = new Set([
  'return',
  'throw',
  'break',
  'continue',
  'yield',
  'async',
])

const JS_KEEP_SPACE_AFTER_KEYWORDS = new Set(['import', 'export', 'from'])

const JS_MULTI_CHAR_PUNCTS = [
  '>>>=',
  '===',
  '!==',
  '>>>',
  '<<=',
  '>>=',
  '**=',
  '&&=',
  '||=',
  '??=',
  '...',
  '=>',
  '??',
  '&&',
  '||',
  '**',
  '<<',
  '>>',
  '<=',
  '>=',
  '==',
  '!=',
  '++',
  '--',
  '+=',
  '-=',
  '*=',
  '/=',
  '%=',
  '&=',
  '|=',
  '^=',
]

function isCssSpace(ch) {
  return ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f'
}

function isCssIdentChar(ch) {
  if (!ch) return false
  const c = ch.charCodeAt(0)
  return (
    (c >= 97 && c <= 122) ||
    (c >= 65 && c <= 90) ||
    (c >= 48 && c <= 57) ||
    ch === '-' ||
    ch === '_' ||
    c >= 0x80
  )
}

/**
 * 保守词法级 CSS 压缩器：
 * - 完整保留单/双引号字符串与 `url(...)` 内容；
 * - 移除 `/* ... *\/` 注释与多余空白/换行；
 * - 保留 `calc()` 运算符空白与选择器 `:` 前的后代组合器空白，仅清理安全标点周围空白与 `}` 前多余分号。
 */
export function minifyCss(css) {
  const src = String(css || '')
  const len = src.length
  const out = []
  let i = 0
  let pendingSpace = false
  let lastToken = ''

  const flushSpaceBefore = (nextChar) => {
    if (!pendingSpace) return
    pendingSpace = false
    if (out.length === 0) return
    if (lastToken === '{' || lastToken === '}' || lastToken === ';' || lastToken === ',') return
    if (lastToken === ':' && nextChar !== ';' && nextChar !== '}') return
    out.push(' ')
  }

  while (i < len) {
    const ch = src[i]

    if (isCssSpace(ch)) {
      pendingSpace = true
      i++
      continue
    }

    if (ch === '/' && src[i + 1] === '*') {
      i += 2
      while (i < len && !(src[i] === '*' && src[i + 1] === '/')) {
        i++
      }
      if (i < len) i += 2
      if (out.length > 0) pendingSpace = true
      continue
    }

    if (ch === '"' || ch === "'") {
      flushSpaceBefore(ch)
      const quote = ch
      const start = i
      i++
      while (i < len) {
        if (src[i] === '\\' && i + 1 < len) {
          i += 2
          continue
        }
        if (src[i] === quote) {
          i++
          break
        }
        i++
      }
      const strTok = src.slice(start, i)
      out.push(strTok)
      lastToken = 'string'
      continue
    }

    if (
      (ch === 'u' || ch === 'U') &&
      src.slice(i, i + 4).toLowerCase() === 'url(' &&
      (i === 0 || !isCssIdentChar(src[i - 1]))
    ) {
      flushSpaceBefore('u')
      i += 4
      while (i < len && isCssSpace(src[i])) i++
      let inner = ''
      if (i < len && (src[i] === '"' || src[i] === "'")) {
        const quote = src[i]
        const start = i
        i++
        while (i < len) {
          if (src[i] === '\\' && i + 1 < len) {
            i += 2
            continue
          }
          if (src[i] === quote) {
            i++
            break
          }
          i++
        }
        inner = src.slice(start, i)
        while (i < len && isCssSpace(src[i])) i++
        if (i < len && src[i] === ')') i++
      } else {
        const start = i
        while (i < len && src[i] !== ')') {
          if (src[i] === '\\' && i + 1 < len) {
            i += 2
            continue
          }
          i++
        }
        inner = src.slice(start, i).trim()
        if (i < len && src[i] === ')') i++
      }
      out.push(`url(${inner})`)
      lastToken = 'url'
      continue
    }

    if (ch === '{' || ch === '}' || ch === ';' || ch === ',') {
      if ((ch === ';' || ch === '}') && lastToken === ':' && pendingSpace) {
        out.push(' ')
      }
      pendingSpace = false
      if (ch === '}' && out.length > 0 && out[out.length - 1] === ';') {
        out.pop()
      }
      out.push(ch)
      lastToken = ch
      i++
      continue
    }

    if (ch === ':') {
      flushSpaceBefore(':')
      out.push(':')
      lastToken = ':'
      i++
      continue
    }

    flushSpaceBefore(ch)
    out.push(ch)
    lastToken = ch
    i++
  }

  return out.join('')
}

function isJsHorizontalSpace(ch) {
  return (
    ch === ' ' ||
    ch === '\t' ||
    ch === '\v' ||
    ch === '\f' ||
    ch === '\u00a0' ||
    ch === '\ufeff'
  )
}

function isJsLineTerminator(ch) {
  return ch === '\n' || ch === '\r' || ch === '\u2028' || ch === '\u2029'
}

function isAsciiDigit(ch) {
  if (!ch) return false
  const c = ch.charCodeAt(0)
  return c >= 48 && c <= 57
}

function isJsIdentStart(ch) {
  if (!ch) return false
  const c = ch.charCodeAt(0)
  if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || ch === '_' || ch === '$') return true
  if (c >= 0x80 && !isJsHorizontalSpace(ch) && !isJsLineTerminator(ch)) return true
  return false
}

function isJsIdentPart(ch) {
  if (!ch) return false
  return isJsIdentStart(ch) || isAsciiDigit(ch)
}

function isJsWordLike(token) {
  return token.type === 'word' || token.type === 'number'
}

function canJsSlashStartRegex(prev, prevWasProperty, prevClosedControlHeader, prevClosedBlock) {
  if (!prev) return true
  if (prev.type === 'word') {
    if (prevWasProperty) return false
    return JS_REGEX_BEFORE_KEYWORDS.has(prev.value)
  }
  if (prev.type === 'template_head' || prev.type === 'template_mid') return true
  if (
    prev.type === 'number' ||
    prev.type === 'string' ||
    prev.type === 'template_full' ||
    prev.type === 'template_tail' ||
    prev.type === 'regex'
  ) {
    return false
  }
  if (prev.type === 'punct') {
    if (prev.value === ')') return prevClosedControlHeader
    if (prev.value === ']') return false
    if (prev.value === '}') return prevClosedBlock
    if (prev.value === '++' || prev.value === '--') return false
    return true
  }
  return false
}

function isJsOpenBraceObjectLiteral(prev, prevWasProperty) {
  if (!prev) return false
  if (prev.type === 'template_head' || prev.type === 'template_mid') return true
  if (prev.type === 'word') {
    if (prevWasProperty) return false
    return JS_OBJECT_BEFORE_KEYWORDS.has(prev.value)
  }
  if (prev.type === 'punct') {
    return JS_OBJECT_BEFORE_PUNCTS.has(prev.value)
  }
  return false
}

function jsSeparatorBetween(prev, next) {
  if (!prev) return ''
  if (prev.type === 'template_head' || prev.type === 'template_mid') return ''
  if (next.type === 'template_mid' || next.type === 'template_tail') return ''

  if (next.hadNewline) {
    const canDropAfter = prev.type === 'punct' && JS_SAFE_DROP_NL_AFTER.has(prev.value)
    const canDropBefore = next.type === 'punct' && JS_SAFE_DROP_NL_BEFORE.has(next.value)
    const canDropBeforeChain =
      next.type === 'punct' &&
      (next.value === '.' || next.value === '?.') &&
      prev.type !== 'number' &&
      !(prev.type === 'word' && JS_RESTRICTED_AFTER_KEYWORDS.has(prev.value))
    const canDropBeforeClause =
      prev.type === 'punct' &&
      prev.value === '}' &&
      next.type === 'word' &&
      (next.value === 'else' || next.value === 'catch' || next.value === 'finally')
    if (!canDropAfter && !canDropBefore && !canDropBeforeChain && !canDropBeforeClause) {
      return '\n'
    }
  }

  if (isJsWordLike(prev) && isJsWordLike(next)) return ' '
  if (prev.type === 'number' && next.type === 'punct' && next.value === '.') return ' '
  if (prev.type === 'punct' && prev.value === '?' && next.value.startsWith('.')) return ' '
  if (prev.type === 'word' && JS_KEEP_SPACE_AFTER_KEYWORDS.has(prev.value)) return ' '
  if (prev.type === 'punct' && prev.value === '}' && next.type === 'word' && next.value === 'from') {
    return ' '
  }
  if (prev.type === 'word' && next.type === 'regex') return ' '
  if (prev.value.endsWith('+') && next.value.startsWith('+')) return ' '
  if (prev.value.endsWith('-') && next.value.startsWith('-')) return ' '
  if (prev.value === '/' && (next.value.startsWith('/') || next.value.startsWith('*'))) return ' '
  if (prev.value === '<' && next.value.startsWith('!')) return ' '
  if (prev.value === '--' && next.value.startsWith('>')) return ' '
  return ''
}

/**
 * 保守单遍词法扫描 JS/ESM 压缩器：
 * - 完整处理单/双引号字符串、嵌套 `${...}` 模板字符串、字符类与转义正则字面量（与除法 `/` 精确区分）、
 *   单行 `//` 与多行 `/* ... *\/` 注释；
 * - 在可能触发 ASI（自动分号插入）或受限语法（return/throw/break/continue/yield/async、++/-- 等）边界处保留 `\n`，
 *   确保无分号 ESM 源码 100% 语法等价且通过 `node --check`。
 */
export function minifyJs(js) {
  const src = String(js || '')
  const len = src.length
  const out = []

  let i = 0
  let hadNewline = false
  let prev = null
  let prevPrev = null
  let prevWasProperty = false
  let prevClosedControlHeader = false
  let prevClosedBlock = false

  const templateStack = []
  const parenStack = []
  const braceStack = []

  const emitToken = (type, value) => {
    const token = { type, value, hadNewline }
    const sep = jsSeparatorBetween(prev, token)
    if (sep) out.push(sep)
    out.push(value)
    prevWasProperty =
      prev !== null && prev.type === 'punct' && (prev.value === '.' || prev.value === '?.')
    prevPrev = prev
    prev = token
    hadNewline = false
  }

  const scanTemplateChunk = (isResume) => {
    const start = i
    i++ // skip opening ` or closing }
    while (i < len) {
      const c = src[i]
      if (c === '\\') {
        i += i + 1 < len ? 2 : 1
        continue
      }
      if (c === '`') {
        i++
        emitToken(isResume ? 'template_tail' : 'template_full', src.slice(start, i))
        return
      }
      if (c === '$' && src[i + 1] === '{') {
        i += 2
        templateStack.push({ braceDepth: 0 })
        emitToken(isResume ? 'template_mid' : 'template_head', src.slice(start, i))
        return
      }
      i++
    }
    emitToken(isResume ? 'template_tail' : 'template_full', src.slice(start, i))
  }

  while (i < len) {
    const ch = src[i]

    if (isJsLineTerminator(ch)) {
      hadNewline = true
      if (ch === '\r' && src[i + 1] === '\n') {
        i += 2
      } else {
        i++
      }
      continue
    }

    if (isJsHorizontalSpace(ch)) {
      i++
      continue
    }

    // Comments
    if (ch === '/' && src[i + 1] === '/') {
      i += 2
      while (i < len && !isJsLineTerminator(src[i])) {
        i++
      }
      continue
    }

    if (ch === '/' && src[i + 1] === '*') {
      i += 2
      while (i < len && !(src[i] === '*' && src[i + 1] === '/')) {
        if (isJsLineTerminator(src[i])) hadNewline = true
        i++
      }
      if (i < len) i += 2
      continue
    }

    // String literals
    if (ch === '"' || ch === "'") {
      const quote = ch
      const start = i
      i++
      while (i < len) {
        const c = src[i]
        if (c === '\\') {
          i += i + 1 < len ? 2 : 1
          continue
        }
        if (c === quote) {
          i++
          break
        }
        i++
      }
      emitToken('string', src.slice(start, i))
      continue
    }

    // Template literals
    if (ch === '`') {
      scanTemplateChunk(false)
      continue
    }

    // Closing brace of active template interpolation `${...}`
    if (ch === '}' && templateStack.length > 0 && templateStack[templateStack.length - 1].braceDepth === 0) {
      templateStack.pop()
      scanTemplateChunk(true)
      continue
    }

    // Regex literal vs division operator
    if (ch === '/' && canJsSlashStartRegex(prev, prevWasProperty, prevClosedControlHeader, prevClosedBlock)) {
      const start = i
      let j = i + 1
      let inClass = false
      let closed = false
      while (j < len) {
        const c = src[j]
        if (isJsLineTerminator(c)) break
        if (c === '\\') {
          j += j + 1 < len ? 2 : 1
          continue
        }
        if (c === '[') {
          inClass = true
          j++
          continue
        }
        if (c === ']') {
          inClass = false
          j++
          continue
        }
        if (c === '/' && !inClass) {
          j++
          while (j < len && isJsIdentPart(src[j])) j++
          closed = true
          break
        }
        j++
      }
      if (closed) {
        i = j
        emitToken('regex', src.slice(start, i))
        continue
      }
    }

    // Numbers
    if (isAsciiDigit(ch) || (ch === '.' && isAsciiDigit(src[i + 1]))) {
      const start = i
      if (ch === '0' && (src[i + 1] === 'x' || src[i + 1] === 'X')) {
        i += 2
        while (i < len && /[0-9a-fA-F_]/.test(src[i])) i++
      } else if (ch === '0' && (src[i + 1] === 'b' || src[i + 1] === 'B')) {
        i += 2
        while (i < len && /[01_]/.test(src[i])) i++
      } else if (ch === '0' && (src[i + 1] === 'o' || src[i + 1] === 'O')) {
        i += 2
        while (i < len && /[0-7_]/.test(src[i])) i++
      } else {
        if (ch === '.') {
          i++
          while (i < len && (isAsciiDigit(src[i]) || src[i] === '_')) i++
        } else {
          while (i < len && (isAsciiDigit(src[i]) || src[i] === '_')) i++
          if (src[i] === '.' && src[i + 1] !== '.') {
            i++
            while (i < len && (isAsciiDigit(src[i]) || src[i] === '_')) i++
          }
        }
        if (src[i] === 'e' || src[i] === 'E') {
          i++
          if (src[i] === '+' || src[i] === '-') i++
          while (i < len && (isAsciiDigit(src[i]) || src[i] === '_')) i++
        }
      }
      if (src[i] === 'n') i++
      emitToken('number', src.slice(start, i))
      continue
    }

    // Identifiers, keywords, and #private fields
    if (isJsIdentStart(ch) || (ch === '#' && isJsIdentStart(src[i + 1]))) {
      const start = i
      i++
      while (i < len) {
        if (isJsIdentPart(src[i])) {
          i++
        } else if (src[i] === '\\' && src[i + 1] === 'u') {
          i += 2
        } else {
          break
        }
      }
      emitToken('word', src.slice(start, i))
      continue
    }

    // Punctuators (longest match first; guard `?.` before decimal digit)
    let punct = ''
    if (ch === '?' && src[i + 1] === '.' && !isAsciiDigit(src[i + 2])) {
      punct = '?.'
    } else {
      for (const candidate of JS_MULTI_CHAR_PUNCTS) {
        if (src.startsWith(candidate, i)) {
          punct = candidate
          break
        }
      }
      if (!punct) punct = ch
    }

    if (punct === '(') {
      const isControl =
        prev !== null &&
        prev.type === 'word' &&
        !prevWasProperty &&
        (JS_CONTROL_HEADER_KEYWORDS.has(prev.value) ||
          (prev.value === 'await' && prevPrev !== null && prevPrev.type === 'word' && prevPrev.value === 'for'))
      parenStack.push(isControl)
    } else if (punct === ')') {
      prevClosedControlHeader = parenStack.pop() === true
    } else if (punct === '{') {
      if (templateStack.length > 0) {
        templateStack[templateStack.length - 1].braceDepth++
      }
      braceStack.push(isJsOpenBraceObjectLiteral(prev, prevWasProperty) ? 'object' : 'block')
    } else if (punct === '}') {
      if (templateStack.length > 0) {
        templateStack[templateStack.length - 1].braceDepth--
      }
      prevClosedBlock = braceStack.pop() !== 'object'
    }

    i += punct.length
    emitToken('punct', punct)
  }

  return out.join('')
}

/**
 * 将网页版 `/_dshx/m/` 绝对资源引用改写为 Capacitor 本地包相对路径，并注入 `native-bridge.js`。
 * 保持原生 ESM 脚本加载顺序：native-bridge.js 必须在 app.js 之前同步挂上 window.DSHXNative。
 */
export function transformIndexHtml(rawHtml) {
  let html = String(rawHtml || '')
  html = html.replaceAll('/_dshx/m/', './')
  if (!html.includes('./native-bridge.js')) {
    const appScriptTag = '<script type="module" src="./app.js"></script>'
    if (html.includes(appScriptTag)) {
      html = html.replace(
        appScriptTag,
        `<script src="./native-bridge.js"></script>\n  ${appScriptTag}`,
      )
    } else {
      html = html.replace('</body>', '  <script src="./native-bridge.js"></script>\n</body>')
    }
  }
  return html
}

export function syncWeb({
  srcMobileDir = DEFAULT_SRC_MOBILE,
  srcIconPath = DEFAULT_SRC_ICON,
  overlayBridgePath = DEFAULT_OVERLAY_BRIDGE,
  outDir = DEFAULT_WWW_DIR,
  minify = true,
} = {}) {
  if (!existsSync(srcMobileDir)) {
    throw new Error(`找不到手机端静态资源目录：${srcMobileDir}`)
  }
  if (!existsSync(overlayBridgePath)) {
    throw new Error(`找不到原生桥接脚本：${overlayBridgePath}`)
  }

  rmSync(outDir, { recursive: true, force: true })
  mkdirSync(outDir, { recursive: true })

  for (const name of MOBILE_WEB_ASSETS) {
    const src = join(srcMobileDir, name)
    if (!existsSync(src)) continue
    const dest = join(outDir, name)
    if (minify && name.endsWith('.js')) {
      writeFileSync(dest, minifyJs(readFileSync(src, 'utf8')), 'utf8')
    } else if (minify && name.endsWith('.css')) {
      writeFileSync(dest, minifyCss(readFileSync(src, 'utf8')), 'utf8')
    } else {
      cpSync(src, dest)
    }
  }

  const indexSrc = join(srcMobileDir, 'index.html')
  if (!existsSync(indexSrc)) {
    throw new Error(`找不到 index.html：${indexSrc}`)
  }
  const indexHtml = transformIndexHtml(readFileSync(indexSrc, 'utf8'))
  writeFileSync(join(outDir, 'index.html'), indexHtml, 'utf8')

  if (existsSync(srcIconPath)) {
    cpSync(srcIconPath, join(outDir, 'icon.png'))
  }
  const bridgeDest = join(outDir, 'native-bridge.js')
  if (minify) {
    writeFileSync(bridgeDest, minifyJs(readFileSync(overlayBridgePath, 'utf8')), 'utf8')
  } else {
    cpSync(overlayBridgePath, bridgeDest)
  }

  verifyBundledEsmImports(outDir)

  return { outDir }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { outDir } = syncWeb()
  console.log(`Synced mobile web assets to ${outDir}`)
}
