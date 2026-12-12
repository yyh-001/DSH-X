// 公共 UI 纯工具：图标色调、安全外链与图片地址校验（供 index.html / environments-page.js 等共用）
const CARD_ICON_TONES = ['blue', 'indigo', 'cyan', 'purple', 'emerald', 'amber', 'pink']

function toneForCardName(name) {
  let hash = 0
  for (const ch of String(name || '')) hash = ((hash * 31) + ch.charCodeAt(0)) >>> 0
  return CARD_ICON_TONES[hash % CARD_ICON_TONES.length]
}

function safeExternalHref(raw) {
  const value = String(raw || '').trim()
  return /^https?:\/\//i.test(value) ? value : ''
}

function safeIconUrl(raw) {
  const value = String(raw || '').trim()
  return /^(?:https?:\/\/|data:image\/(?:png|jpeg|webp|gif|svg\+xml);base64,)/i.test(value) ? value : ''
}

function isAvatarIconUrl(raw) {
  return /^https:\/\/(?:avatars\.githubusercontent\.com|github\.com)\//i.test(String(raw || '').trim())
}

// ---- 安全 Markdown / README 实时预览渲染器（纯 DOM 构造，绝不对外部文档使用 innerHTML） ----
const MD_NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00A0',
  middot: '\u00B7',
  mdash: '\u2014',
  ndash: '\u2013',
  hellip: '\u2026',
  copy: '\u00A9',
  reg: '\u00AE',
  trade: '\u2122',
}

const MD_DROP_WITH_BODY_TAGS = new Set([
  'script', 'style', 'iframe', 'object', 'svg', 'math', 'template', 'noscript', 'textarea', 'select', 'title',
])

const MD_DROP_VOID_TAGS = new Set([
  'embed', 'input', 'button', 'link', 'meta', 'base', 'param', 'source', 'track', 'area', 'form', 'fieldset', 'option',
])

const MD_SAFE_BLOCK_TAGS = new Set([
  'div', 'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote',
  'ul', 'ol', 'li', 'pre', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td',
  'details', 'summary', 'hr', 'picture', 'section', 'article', 'header', 'footer', 'figure', 'figcaption',
])

const MD_SAFE_INLINE_TAGS = new Set([
  'a', 'img', 'strong', 'b', 'em', 'i', 'code', 'del', 's', 'span', 'br', 'sub', 'sup', 'kbd', 'mark', 'small',
])

const MD_VOID_HTML_TAGS = new Set(['br', 'hr', 'img', 'source', 'wbr'])

function mdDecodeEntities(str) {
  return String(str || '').replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (full, body) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X'
        ? Number.parseInt(body.slice(2), 16)
        : Number.parseInt(body.slice(1), 10)
      if (Number.isFinite(code) && code > 0 && code <= 0x10FFFF) {
        try { return String.fromCodePoint(code) } catch { return full }
      }
      return full
    }
    const named = MD_NAMED_ENTITIES[body.toLowerCase()]
    return named !== undefined ? named : full
  })
}

function mdAppendText(parent, text) {
  if (!parent || text === '' || text == null) return
  const str = String(text)
  if (typeof document !== 'undefined' && typeof document.createTextNode === 'function') {
    parent.append(document.createTextNode(str))
  } else {
    parent.append(str)
  }
}

function mdSlugify(text) {
  return String(text || '')
    .trim()
    .toLowerCase()
    .replace(/[\u2000-\u206F\u2E00-\u2E7F\\'!"#$%&()*+,./:;<=>?@[\]^`{|}~]/g, '')
    .replace(/\s+/g, '-')
}

function resolveMarkdownBaseUrls({ repoUrl = '', homepage = '', pageUrl = '', sourceUrl = '', pkgName = '', readmeSource = '' } = {}) {
  const candidates = [sourceUrl, pageUrl, repoUrl, homepage]
  let gh = null
  for (const raw of candidates) {
    const val = String(raw || '').trim().replace(/^git\+/, '').replace(/\.git$/i, '')
    if (!val) continue
    const blobOrTree = val.match(/^https?:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/(?:tree|blob)\/([^/?#]+)(?:\/([^?#]*))?/i)
    if (blobOrTree) {
      let dir = String(blobOrTree[4] || '').replace(/^\/+|\/+$/g, '')
      if (/\/blob\//i.test(val) && /[^/]+\.[a-z0-9]{1,8}$/i.test(dir)) {
        dir = dir.includes('/') ? dir.slice(0, dir.lastIndexOf('/')) : ''
      }
      gh = { owner: blobOrTree[1], repo: blobOrTree[2], ref: blobOrTree[3], dir }
      break
    }
    const rawGh = val.match(/^https?:\/\/raw\.githubusercontent\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/([^/?#]+)(?:\/([^?#]*))?/i)
    if (rawGh) {
      let dir = String(rawGh[4] || '').replace(/^\/+|\/+$/g, '')
      if (/[^/]+\.[a-z0-9]{1,8}$/i.test(dir)) {
        dir = dir.includes('/') ? dir.slice(0, dir.lastIndexOf('/')) : ''
      }
      gh = { owner: rawGh[1], repo: rawGh[2], ref: rawGh[3], dir }
      break
    }
    const plain = val.match(/^https?:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)(?:\/?|[?#].*)$/i)
    if (plain) {
      gh = { owner: plain[1], repo: plain[2], ref: 'HEAD', dir: '' }
      break
    }
  }
  const ghPrefix = gh ? `${gh.owner}/${gh.repo}/${gh.ref}/${gh.dir ? `${gh.dir}/` : ''}` : ''
  const cleanPkg = String(pkgName || '').trim()
  const npmRawBase = cleanPkg ? `https://cdn.jsdelivr.net/npm/${encodeURIComponent(cleanPkg).replace(/%2F/gi, '/')}/` : ''
  const rawBase = readmeSource === 'npm' && npmRawBase
    ? npmRawBase
    : (gh ? `https://raw.githubusercontent.com/${ghPrefix}` : npmRawBase)
  const linkBase = gh
    ? `https://github.com/${gh.owner}/${gh.repo}/blob/${gh.ref}/${gh.dir ? `${gh.dir}/` : ''}`
    : (cleanPkg ? `https://www.npmjs.com/package/${encodeURIComponent(cleanPkg).replace(/%2F/gi, '/')}/` : '')
  return { rawBase, linkBase }
}

function mdIsRelativePath(url) {
  if (!url || url.startsWith('//') || url.startsWith('#')) return false
  return !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(url)
}

function resolveSafeMarkdownHref(rawHref, linkBase = '') {
  const val = mdDecodeEntities(String(rawHref || '').trim())
  if (!val) return null
  if (val.startsWith('#')) {
    let decoded = val.slice(1)
    try { decoded = decodeURIComponent(decoded) } catch { /* keep raw */ }
    return { type: 'anchor', anchor: decoded }
  }
  if (/^https?:\/\//i.test(val)) return { type: 'external', href: val }
  if (mdIsRelativePath(val) && /^https?:\/\//i.test(linkBase)) {
    try {
      const resolved = new URL(val, linkBase).href
      if (/^https?:\/\//i.test(resolved)) return { type: 'external', href: resolved }
    } catch { /* ignore invalid relative URL */ }
  }
  return null
}

function resolveSafeMarkdownImgSrc(rawSrc, rawBase = '') {
  const val = mdDecodeEntities(String(rawSrc || '').trim())
  if (!val) return ''
  if (/^https?:\/\//i.test(val)) return val
  if (mdIsRelativePath(val) && /^https?:\/\//i.test(rawBase)) {
    try {
      const resolved = new URL(val, rawBase).href
      if (/^https?:\/\//i.test(resolved)) return resolved
    } catch { /* ignore invalid relative URL */ }
  }
  return ''
}

function mdIsDarkTheme() {
  if (typeof document === 'undefined') return false
  const root = document.documentElement
  const ds = root?.dataset || {}
  if (ds.theme === 'dark' || ds.colorScheme === 'dark') return true
  if (ds.theme === 'light' || ds.colorScheme === 'light') return false
  return Boolean(root?.classList?.contains?.('dark'))
}

function mdParseHtmlAttrs(attrText) {
  const attrs = {}
  const re = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g
  let m
  while ((m = re.exec(attrText || '')) !== null) {
    const key = m[1].toLowerCase()
    if (key.startsWith('on') || key === 'style' || key === 'srcdoc') continue
    const val = m[2] ?? m[3] ?? m[4] ?? ''
    attrs[key] = mdDecodeEntities(val)
  }
  return attrs
}

function mdCreateSafeLink(rawHref, ctx) {
  const resolved = resolveSafeMarkdownHref(rawHref, ctx.linkBase)
  if (!resolved) return document.createElement('span')
  const a = document.createElement('a')
  if (resolved.type === 'anchor') {
    a.href = `#${encodeURIComponent(resolved.anchor)}`
    a.className = 'md-anchor-link'
    a.addEventListener('click', (event) => {
      event.preventDefault()
      const targetSlug = mdSlugify(resolved.anchor)
      const headings = ctx.root?.querySelectorAll?.('[data-md-anchor]') || []
      for (const h of headings) {
        if (h.dataset?.mdAnchor === targetSlug || h.dataset?.mdAnchorRaw === resolved.anchor.toLowerCase()) {
          h.scrollIntoView?.({ behavior: 'smooth', block: 'start' })
          break
        }
      }
    })
  } else {
    a.href = resolved.href
    a.target = '_blank'
    a.rel = 'noopener noreferrer'
  }
  return a
}

function mdCreateSafeImage(attrs, ctx) {
  const src = resolveSafeMarkdownImgSrc(attrs.src, ctx.rawBase)
  const alt = String(attrs.alt || '')
  if (!src) {
    if (!alt) return null
    const fallback = document.createElement('span')
    fallback.className = 'md-img-alt'
    fallback.textContent = alt
    return fallback
  }
  const img = document.createElement('img')
  img.setAttribute('src', src)
  img.setAttribute('alt', alt)
  img.setAttribute('loading', 'lazy')
  img.setAttribute('referrerpolicy', 'no-referrer')
  const widthStr = String(attrs.width || '').trim()
  const heightStr = String(attrs.height || '').trim()
  let numericHeight = 0
  if (/^\d+(?:\.\d+)?%?$/.test(widthStr)) {
    if (widthStr.endsWith('%')) {
      img.style.setProperty?.('width', widthStr)
    } else {
      const px = Math.min(1200, Math.max(12, Math.round(Number(widthStr))))
      img.setAttribute('width', String(px))
    }
  }
  if (/^\d+(?:\.\d+)?$/.test(heightStr)) {
    numericHeight = Math.min(800, Math.max(10, Math.round(Number(heightStr))))
    img.setAttribute('height', String(numericHeight))
  }
  const isBadge = /^https?:\/\/(?:img\.shields\.io|badgen\.net|badge\.fury\.io|codecov\.io|coveralls\.io)\//i.test(src)
    || (numericHeight > 0 && numericHeight <= 28)
  if (isBadge) img.classList.add('md-badge')
  return img
}

function mdApplyAlign(el, alignValue) {
  const a = String(alignValue || '').trim().toLowerCase()
  if (a === 'center') el.classList.add('md-align-center')
  else if (a === 'right') el.classList.add('md-align-right')
  else if (a === 'left') el.classList.add('md-align-left')
}

function mdFindMatchingClose(source, startIdx, tagName) {
  const lowerTag = tagName.toLowerCase()
  const re = new RegExp(`<(\\/)?${lowerTag}(?=[\\s/>])[^>]*>`, 'gi')
  re.lastIndex = startIdx
  let depth = 1
  let m
  while ((m = re.exec(source)) !== null) {
    const full = m[0]
    const isClose = Boolean(m[1])
    const isSelfClose = /\/\s*>$/.test(full)
    if (isClose) {
      depth -= 1
      if (depth === 0) return { innerEnd: m.index, afterClose: re.lastIndex }
    } else if (!isSelfClose) {
      depth += 1
    }
  }
  return { innerEnd: source.length, afterClose: source.length }
}

function mdRenderPicture(innerHtml, ctx) {
  const dark = mdIsDarkTheme()
  let chosenSrc = ''
  const sourceRe = /<source\b([^>]*)>/gi
  let sm
  while ((sm = sourceRe.exec(innerHtml)) !== null) {
    const attrs = mdParseHtmlAttrs(sm[1])
    const media = String(attrs.media || '').toLowerCase()
    const srcset = String(attrs.srcset || '').split(',')[0].trim().split(/\s+/)[0] || ''
    if (!srcset) continue
    if (dark && media.includes('prefers-color-scheme') && media.includes('dark')) {
      chosenSrc = srcset
      break
    }
    if (!dark && media.includes('prefers-color-scheme') && media.includes('light')) {
      chosenSrc = srcset
      break
    }
  }
  const imgMatch = innerHtml.match(/<img\b([^>]*)>/i)
  const imgAttrs = imgMatch ? mdParseHtmlAttrs(imgMatch[1]) : {}
  if (chosenSrc) imgAttrs.src = chosenSrc
  return mdCreateSafeImage(imgAttrs, ctx)
}

function mdParseInline(parent, rawText, ctx, depth = 0) {
  if (!rawText) return
  if (depth > 8) { mdAppendText(parent, mdDecodeEntities(rawText)); return }
  const text = String(rawText)
  let i = 0
  let buf = ''
  const flush = () => {
    if (buf) {
      mdAppendText(parent, mdDecodeEntities(buf))
      buf = ''
    }
  }

  while (i < text.length) {
    const ch = text[i]

    // 转义字符
    if (ch === '\\' && i + 1 < text.length && /[\\`*_{}[\]()#+\-.!|<>~]/.test(text[i + 1])) {
      buf += text[i + 1]
      i += 2
      continue
    }

    // 行内代码 `...` 或 ``...``
    if (ch === '`') {
      let ticks = 1
      while (text[i + ticks] === '`') ticks += 1
      const closeIdx = text.indexOf('`'.repeat(ticks), i + ticks)
      if (closeIdx !== -1) {
        flush()
        const codeEl = document.createElement('code')
        let codeVal = text.slice(i + ticks, closeIdx)
        if (codeVal.length >= 2 && codeVal.startsWith(' ') && codeVal.endsWith(' ') && codeVal.trim()) {
          codeVal = codeVal.slice(1, -1)
        }
        codeEl.textContent = codeVal
        parent.append(codeEl)
        i = closeIdx + ticks
        continue
      }
    }

    // HTML 注释 / 自动链接 / 安全内联 HTML
    if (ch === '<') {
      if (text.startsWith('<!--', i)) {
        const endCmt = text.indexOf('-->', i + 4)
        i = endCmt === -1 ? text.length : endCmt + 3
        continue
      }
      const autoLink = text.slice(i).match(/^<(https?:\/\/[^\s<>]+)>/i)
      if (autoLink) {
        flush()
        const a = mdCreateSafeLink(autoLink[1], ctx)
        a.textContent = autoLink[1]
        parent.append(a)
        i += autoLink[0].length
        continue
      }
      const tagMatch = text.slice(i).match(/^<(\/?)([a-zA-Z][a-zA-Z0-9-]*)((?:\s+[^<>]*)?)(\/?)>/)
      if (tagMatch) {
        const isClose = Boolean(tagMatch[1])
        const tag = tagMatch[2].toLowerCase()
        const attrStr = tagMatch[3] || ''
        const selfClose = Boolean(tagMatch[4]) || MD_VOID_HTML_TAGS.has(tag)
        const tagEnd = i + tagMatch[0].length
        if (MD_DROP_WITH_BODY_TAGS.has(tag)) {
          flush()
          if (!isClose && !selfClose) {
            const closeInfo = mdFindMatchingClose(text, tagEnd, tag)
            i = closeInfo.afterClose
          } else {
            i = tagEnd
          }
          continue
        }
        if (MD_DROP_VOID_TAGS.has(tag) || isClose) {
          flush()
          i = tagEnd
          continue
        }
        if (tag === 'br') {
          flush()
          parent.append(document.createElement('br'))
          i = tagEnd
          continue
        }
        if (tag === 'img') {
          flush()
          const img = mdCreateSafeImage(mdParseHtmlAttrs(attrStr), ctx)
          if (img) parent.append(img)
          i = tagEnd
          continue
        }
        if (tag === 'picture') {
          flush()
          const closeInfo = mdFindMatchingClose(text, tagEnd, 'picture')
          const img = mdRenderPicture(text.slice(tagEnd, closeInfo.innerEnd), ctx)
          if (img) parent.append(img)
          i = closeInfo.afterClose
          continue
        }
        if (MD_SAFE_INLINE_TAGS.has(tag)) {
          flush()
          const closeInfo = selfClose ? { innerEnd: tagEnd, afterClose: tagEnd } : mdFindMatchingClose(text, tagEnd, tag)
          const inner = text.slice(tagEnd, closeInfo.innerEnd)
          const attrs = mdParseHtmlAttrs(attrStr)
          const node = tag === 'a' ? mdCreateSafeLink(attrs.href, ctx) : document.createElement(tag)
          if (tag === 'code') node.textContent = mdDecodeEntities(inner)
          else mdParseInline(node, inner, ctx, depth + 1)
          parent.append(node)
          i = closeInfo.afterClose
          continue
        }
        // 其他未列入白名单的标签：去掉标签本身，保留内部纯文本
        flush()
        i = tagEnd
        continue
      }
    }

    // 链接包裹的图片 [![alt](img)](href)
    if (ch === '[' && text[i + 1] === '!') {
      const badgeMatch = text.slice(i).match(/^\[!\[([^\]]*)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)/)
      if (badgeMatch) {
        flush()
        const a = mdCreateSafeLink(badgeMatch[4], ctx)
        const img = mdCreateSafeImage({ src: badgeMatch[2], alt: badgeMatch[1] }, ctx)
        if (img) a.append(img)
        parent.append(a)
        i += badgeMatch[0].length
        continue
      }
    }

    // 图片 ![alt](src "title")
    if (ch === '!' && text[i + 1] === '[') {
      const imgMatch = text.slice(i).match(/^!\[([^\]]*)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)/)
      if (imgMatch) {
        flush()
        const img = mdCreateSafeImage({ src: imgMatch[2], alt: imgMatch[1] }, ctx)
        if (img) parent.append(img)
        i += imgMatch[0].length
        continue
      }
    }

    // 链接 [text](href "title")
    if (ch === '[') {
      const linkMatch = text.slice(i).match(/^\[([^\]]+)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)/)
      if (linkMatch) {
        flush()
        const a = mdCreateSafeLink(linkMatch[2], ctx)
        if (linkMatch[3]) a.title = mdDecodeEntities(linkMatch[3])
        mdParseInline(a, linkMatch[1], ctx, depth + 1)
        parent.append(a)
        i += linkMatch[0].length
        continue
      }
    }

    // 粗斜体 ***...*** / 粗体 **...** / __...__
    if (text.startsWith('***', i)) {
      const closeIdx = text.indexOf('***', i + 3)
      if (closeIdx > i + 3) {
        flush()
        const strong = document.createElement('strong')
        const em = document.createElement('em')
        mdParseInline(em, text.slice(i + 3, closeIdx), ctx, depth + 1)
        strong.append(em)
        parent.append(strong)
        i = closeIdx + 3
        continue
      }
    }
    if (text.startsWith('**', i) || text.startsWith('__', i)) {
      const marker = text.slice(i, i + 2)
      const closeIdx = text.indexOf(marker, i + 2)
      if (closeIdx > i + 2 && text[i + 2] !== ' ') {
        flush()
        const strong = document.createElement('strong')
        mdParseInline(strong, text.slice(i + 2, closeIdx), ctx, depth + 1)
        parent.append(strong)
        i = closeIdx + 2
        continue
      }
    }

    // 删除线 ~~...~~
    if (text.startsWith('~~', i)) {
      const closeIdx = text.indexOf('~~', i + 2)
      if (closeIdx > i + 2) {
        flush()
        const del = document.createElement('del')
        mdParseInline(del, text.slice(i + 2, closeIdx), ctx, depth + 1)
        parent.append(del)
        i = closeIdx + 2
        continue
      }
    }

    // 斜体 *...* 或 _..._（避免误伤 snake_case 标识符）
    if ((ch === '*' || (ch === '_' && (i === 0 || /[\s([{"'，。（]/.test(text[i - 1])))) && text[i + 1] !== ch && text[i + 1] !== ' ') {
      const closeIdx = text.indexOf(ch, i + 1)
      if (closeIdx > i + 1 && text[closeIdx - 1] !== ' ' && (ch !== '_' || closeIdx + 1 >= text.length || /[\s)\].,!?;:"'，。！？；：]/.test(text[closeIdx + 1]))) {
        flush()
        const em = document.createElement('em')
        mdParseInline(em, text.slice(i + 1, closeIdx), ctx, depth + 1)
        parent.append(em)
        i = closeIdx + 1
        continue
      }
    }

    // 裸链接 https://...
    if (ch === 'h' && (text.startsWith('https://', i) || text.startsWith('http://', i)) && (i === 0 || /[\s([（，。：:：]/.test(text[i - 1]))) {
      const bare = text.slice(i).match(/^https?:\/\/[^\s<>()[\]'"`]+/i)
      if (bare) {
        const cleaned = bare[0].replace(/[.,;:!?。，；：！？]+$/, '')
        flush()
        const a = mdCreateSafeLink(cleaned, ctx)
        a.textContent = cleaned
        parent.append(a)
        i += cleaned.length
        continue
      }
    }

    buf += ch
    i += 1
  }
  flush()
}

function mdParseHtmlFragment(parent, htmlText, ctx, depth = 0) {
  if (!htmlText) return
  if (depth > 8) { mdAppendText(parent, mdDecodeEntities(htmlText)); return }
  const src = String(htmlText)
  let i = 0
  while (i < src.length) {
    const lt = src.indexOf('<', i)
    if (lt === -1) {
      const rest = src.slice(i)
      if (rest.trim()) mdParseInline(parent, rest, ctx, depth + 1)
      break
    }
    if (lt > i) {
      const chunk = src.slice(i, lt)
      if (chunk.trim()) mdParseInline(parent, chunk, ctx, depth + 1)
      else if (chunk.includes(' ') && parent.children?.length) mdAppendText(parent, ' ')
    }
    if (src.startsWith('<!--', lt)) {
      const endCmt = src.indexOf('-->', lt + 4)
      i = endCmt === -1 ? src.length : endCmt + 3
      continue
    }
    const tagMatch = src.slice(lt).match(/^<(\/?)([a-zA-Z][a-zA-Z0-9-]*)((?:\s+[^<>]*)?)(\/?)>/)
    if (!tagMatch) {
      mdAppendText(parent, '<')
      i = lt + 1
      continue
    }
    const isClose = Boolean(tagMatch[1])
    const tag = tagMatch[2].toLowerCase()
    const attrStr = tagMatch[3] || ''
    const selfClose = Boolean(tagMatch[4]) || MD_VOID_HTML_TAGS.has(tag)
    const tagEnd = lt + tagMatch[0].length

    if (MD_DROP_WITH_BODY_TAGS.has(tag)) {
      if (!isClose && !selfClose) {
        const closeInfo = mdFindMatchingClose(src, tagEnd, tag)
        i = closeInfo.afterClose
      } else {
        i = tagEnd
      }
      continue
    }
    if (MD_DROP_VOID_TAGS.has(tag) || isClose) {
      i = tagEnd
      continue
    }
    if (tag === 'br' || tag === 'hr') {
      parent.append(document.createElement(tag))
      i = tagEnd
      continue
    }
    if (tag === 'img') {
      const img = mdCreateSafeImage(mdParseHtmlAttrs(attrStr), ctx)
      if (img) parent.append(img)
      i = tagEnd
      continue
    }
    if (tag === 'picture') {
      const closeInfo = mdFindMatchingClose(src, tagEnd, 'picture')
      const img = mdRenderPicture(src.slice(tagEnd, closeInfo.innerEnd), ctx)
      if (img) parent.append(img)
      i = closeInfo.afterClose
      continue
    }

    const attrs = mdParseHtmlAttrs(attrStr)
    const closeInfo = selfClose ? { innerEnd: tagEnd, afterClose: tagEnd } : mdFindMatchingClose(src, tagEnd, tag)
    const inner = src.slice(tagEnd, closeInfo.innerEnd)

    if (MD_SAFE_BLOCK_TAGS.has(tag)) {
      const el = document.createElement(tag === 'section' || tag === 'article' || tag === 'header' || tag === 'footer' ? 'div' : tag)
      mdApplyAlign(el, attrs.align)
      if (tag === 'details' && 'open' in attrs) el.open = true
      if ((tag === 'th' || tag === 'td')) {
        const cs = Number.parseInt(attrs.colspan, 10)
        const rs = Number.parseInt(attrs.rowspan, 10)
        if (cs > 1 && cs <= 20) el.setAttribute('colspan', String(cs))
        if (rs > 1 && rs <= 20) el.setAttribute('rowspan', String(rs))
      }
      if (tag === 'pre') {
        const code = document.createElement('code')
        code.textContent = mdDecodeEntities(inner.replace(/^<code\b[^>]*>|<\/code>$/gi, ''))
        el.append(code)
      } else if (tag === 'div' || tag === 'details' || tag === 'blockquote' || tag === 'figure') {
        if (/^\s*<(?:div|p|h[1-6]|ul|ol|table|picture|details|blockquote|hr|pre)\b/i.test(inner)) {
          mdParseHtmlFragment(el, inner, ctx, depth + 1)
        } else {
          mdParseBlocks(el, inner, ctx, depth + 1)
        }
      } else if (tag === 'table') {
        const wrap = document.createElement('div')
        wrap.className = 'md-table-wrap'
        mdParseHtmlFragment(el, inner, ctx, depth + 1)
        wrap.append(el)
        parent.append(wrap)
        i = closeInfo.afterClose
        continue
      } else if (tag === 'ul' || tag === 'ol' || tag === 'thead' || tag === 'tbody' || tag === 'tfoot' || tag === 'tr') {
        mdParseHtmlFragment(el, inner, ctx, depth + 1)
      } else {
        mdParseInline(el, inner.trim(), ctx, depth + 1)
        if (/^h[1-6]$/.test(tag)) {
          const headingText = el.textContent || ''
          el.dataset.mdAnchor = mdSlugify(headingText)
          el.dataset.mdAnchorRaw = headingText.trim().toLowerCase()
        }
      }
      parent.append(el)
      i = closeInfo.afterClose
      continue
    }

    if (MD_SAFE_INLINE_TAGS.has(tag)) {
      const node = tag === 'a' ? mdCreateSafeLink(attrs.href, ctx) : document.createElement(tag)
      if (tag === 'code') node.textContent = mdDecodeEntities(inner)
      else mdParseInline(node, inner, ctx, depth + 1)
      parent.append(node)
      i = closeInfo.afterClose
      continue
    }

    mdParseInline(parent, inner, ctx, depth + 1)
    i = closeInfo.afterClose
  }
}

function mdSplitTableRow(line) {
  let trimmed = line.trim()
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1)
  if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1)
  const cells = []
  let cur = ''
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] === '\\' && trimmed[i + 1] === '|') {
      cur += '|'
      i += 1
    } else if (trimmed[i] === '|') {
      cells.push(cur.trim())
      cur = ''
    } else {
      cur += trimmed[i]
    }
  }
  cells.push(cur.trim())
  return cells
}

function mdParseTableSeparator(line) {
  if (!line || !line.includes('|')) return null
  const cells = mdSplitTableRow(line)
  if (!cells.length) return null
  const aligns = []
  for (const c of cells) {
    if (!/^:?-{3,}:?$/.test(c)) return null
    if (c.startsWith(':') && c.endsWith(':')) aligns.push('center')
    else if (c.endsWith(':')) aligns.push('right')
    else if (c.startsWith(':')) aligns.push('left')
    else aligns.push('')
  }
  return aligns
}

function mdParseFrontmatter(lines) {
  if (lines[0]?.trim() !== '---') return null
  let end = -1
  for (let i = 1; i < Math.min(lines.length, 40); i += 1) {
    if (lines[i].trim() === '---') { end = i; break }
  }
  if (end < 2) return null
  const entries = []
  for (let i = 1; i < end; i += 1) {
    const m = lines[i].match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/)
    if (m) {
      const val = m[2].trim().replace(/^['"]|['"]$/g, '')
      if (val) entries.push({ key: m[1], value: val })
    }
  }
  if (!entries.length) return null
  return { entries, nextIndex: end + 1 }
}

function mdParseBlocks(parent, markdownText, ctx, depth = 0) {
  if (depth > 8) { mdAppendText(parent, markdownText); return }
  const normalized = String(markdownText || '').replace(/\r\n?/g, '\n')
  const lines = normalized.split('\n')
  let idx = 0

  // 顶层 YAML Frontmatter（常见于 SKILL.md）
  if (depth === 0) {
    const fm = mdParseFrontmatter(lines)
    if (fm) {
      const box = document.createElement('div')
      box.className = 'md-frontmatter'
      for (const item of fm.entries.slice(0, 8)) {
        const pill = document.createElement('div')
        pill.className = 'md-fm-item'
        const k = document.createElement('span')
        k.className = 'md-fm-key'
        k.textContent = item.key
        const v = document.createElement('span')
        v.className = 'md-fm-val'
        v.textContent = item.value
        pill.append(k, v)
        box.append(pill)
      }
      parent.append(box)
      idx = fm.nextIndex
    }
  }

  const isBlockStart = (lineIdx) => {
    const l = lines[lineIdx]
    if (l === undefined) return true
    const t = l.trim()
    if (!t) return true
    if (/^(?:`{3,}|~{3,})/.test(t)) return true
    if (/^#{1,6}\s+/.test(t)) return true
    if (/^(?:[-*_]\s*){3,}$/.test(t)) return true
    if (/^>\s?/.test(t)) return true
    if (/^[-*+]\s+/.test(t) || /^\d+[.)]\s+/.test(t)) return true
    if (/^<(?:div|p|h[1-6]|details|picture|table|blockquote|ul|ol|pre|hr|section|article|header|footer|figure|!--|script|style|iframe|svg)\b/i.test(t)) return true
    if (t.includes('|') && mdParseTableSeparator(lines[lineIdx + 1] || '')) return true
    return false
  }

  while (idx < lines.length) {
    const line = lines[idx]
    const trimmed = line.trim()
    if (!trimmed) { idx += 1; continue }

    // 1. 围栏代码块 ```lang ... ```
    const fence = trimmed.match(/^(`{3,}|~{3,})\s*([A-Za-z0-9_+.-]*)/)
    if (fence) {
      const fenceChar = fence[1][0]
      const fenceLen = fence[1].length
      const lang = fence[2] || ''
      const codeLines = []
      idx += 1
      const closeRe = new RegExp(`^\\s*${fenceChar === '`' ? '`' : '~'}{${fenceLen},}\\s*$`)
      while (idx < lines.length && !closeRe.test(lines[idx])) {
        codeLines.push(lines[idx])
        idx += 1
      }
      if (idx < lines.length) idx += 1
      const wrap = document.createElement('div')
      wrap.className = 'md-code-block'
      if (lang) {
        const badge = document.createElement('span')
        badge.className = 'md-code-lang'
        badge.textContent = lang
        wrap.append(badge)
      }
      const pre = document.createElement('pre')
      const code = document.createElement('code')
      code.textContent = codeLines.join('\n')
      pre.append(code)
      wrap.append(pre)
      parent.append(wrap)
      continue
    }

    // 2. HTML 注释或安全/危险块级 HTML（如 GitHub README 常用的 <div align="center"> / <picture> / <details>）
    const htmlStart = trimmed.match(/^<(!--|[a-zA-Z][a-zA-Z0-9-]*)(?=[\s/>]|$)/)
    if (htmlStart) {
      const tag = htmlStart[1].toLowerCase()
      if (tag === '!--') {
        let block = line
        while (!block.includes('-->') && idx + 1 < lines.length) {
          idx += 1
          block += `\n${lines[idx]}`
        }
        idx += 1
        continue
      }
      if (MD_DROP_WITH_BODY_TAGS.has(tag)) {
        const joined = lines.slice(idx).join('\n')
        const firstClose = joined.indexOf('>')
        if (firstClose !== -1 && !/\/\s*>$/.test(joined.slice(0, firstClose + 1))) {
          const closeInfo = mdFindMatchingClose(joined, firstClose + 1, tag)
          const consumed = joined.slice(0, closeInfo.afterClose)
          const consumedLines = consumed.split('\n').length
          const rest = joined.slice(closeInfo.afterClose)
          const nlIdx = rest.indexOf('\n')
          const tailOnLine = nlIdx === -1 ? rest : rest.slice(0, nlIdx)
          if (tailOnLine.trim()) {
            lines[idx + consumedLines - 1] = tailOnLine
            idx += consumedLines - 1
          } else {
            idx += Math.max(1, consumedLines)
          }
        } else {
          idx += 1
        }
        continue
      }
      if (MD_SAFE_BLOCK_TAGS.has(tag)) {
        const joined = lines.slice(idx).join('\n')
        const openMatch = joined.match(new RegExp(`^\\s*<${tag}(?=[\\s/>])[^>]*>`, 'i'))
        if (openMatch) {
          const isSelfClose = /\/\s*>$/.test(openMatch[0]) || MD_VOID_HTML_TAGS.has(tag)
          const closeInfo = isSelfClose
            ? { innerEnd: openMatch[0].length, afterClose: openMatch[0].length }
            : mdFindMatchingClose(joined, openMatch[0].length, tag)
          const snippet = joined.slice(0, closeInfo.afterClose)
          mdParseHtmlFragment(parent, snippet, ctx, depth + 1)
          const consumedLines = snippet.split('\n').length
          idx += Math.max(1, consumedLines)
          continue
        }
      }
    }

    // 3. ATX 标题 # .. ######
    const heading = trimmed.match(/^(#{1,6})\s+(.+?)\s*#*$/)
    if (heading) {
      const h = document.createElement(`h${heading[1].length}`)
      mdParseInline(h, heading[2], ctx, depth + 1)
      const headingText = h.textContent || heading[2]
      h.dataset.mdAnchor = mdSlugify(headingText)
      h.dataset.mdAnchorRaw = headingText.trim().toLowerCase()
      parent.append(h)
      idx += 1
      continue
    }

    // 4. 分割线 --- / *** / ___
    if (/^(?:[-*_]\s*){3,}$/.test(trimmed)) {
      parent.append(document.createElement('hr'))
      idx += 1
      continue
    }

    // 5. GFM 表格
    const tableAligns = trimmed.includes('|') ? mdParseTableSeparator(lines[idx + 1] || '') : null
    if (tableAligns) {
      const headers = mdSplitTableRow(lines[idx])
      idx += 2
      const wrap = document.createElement('div')
      wrap.className = 'md-table-wrap'
      const table = document.createElement('table')
      const thead = document.createElement('thead')
      const trHead = document.createElement('tr')
      for (let c = 0; c < headers.length; c += 1) {
        const th = document.createElement('th')
        mdApplyAlign(th, tableAligns[c])
        mdParseInline(th, headers[c], ctx, depth + 1)
        trHead.append(th)
      }
      thead.append(trHead)
      const tbody = document.createElement('tbody')
      while (idx < lines.length && lines[idx].trim() && lines[idx].includes('|')) {
        const rowCells = mdSplitTableRow(lines[idx])
        const tr = document.createElement('tr')
        for (let c = 0; c < headers.length; c += 1) {
          const td = document.createElement('td')
          mdApplyAlign(td, tableAligns[c])
          mdParseInline(td, rowCells[c] || '', ctx, depth + 1)
          tr.append(td)
        }
        tbody.append(tr)
        idx += 1
      }
      table.append(thead, tbody)
      wrap.append(table)
      parent.append(wrap)
      continue
    }

    // 6. 引用块 > ...（支持 GitHub Alerts [!NOTE]/[!TIP]/[!WARNING] 等）
    if (/^>\s?/.test(trimmed)) {
      const qLines = []
      while (idx < lines.length && (/^\s*>\s?/.test(lines[idx]) || (lines[idx].trim() && !isBlockStart(idx) && qLines.length))) {
        qLines.push(lines[idx].replace(/^\s*>\s?/, ''))
        idx += 1
      }
      const bq = document.createElement('blockquote')
      const alertMatch = (qLines[0] || '').trim().match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]$/i)
      if (alertMatch) {
        const kind = alertMatch[1].toLowerCase()
        bq.className = `md-alert is-${kind}`
        const title = document.createElement('div')
        title.className = 'md-alert-title'
        title.textContent = alertMatch[1].toUpperCase()
        bq.append(title)
        mdParseBlocks(bq, qLines.slice(1).join('\n'), ctx, depth + 1)
      } else {
        mdParseBlocks(bq, qLines.join('\n'), ctx, depth + 1)
      }
      parent.append(bq)
      continue
    }

    // 7. 无序 / 有序列表（支持缩进子列表与 GFM 任务勾选框）
    const listMatch = line.match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/)
    if (listMatch) {
      const baseIndent = listMatch[1].length
      const ordered = /^\d/.test(listMatch[2])
      const listEl = document.createElement(ordered ? 'ol' : 'ul')
      const itemRe = ordered ? /^(\s*)\d+[.)]\s+(.*)$/ : /^(\s*)[-*+]\s+(.*)$/
      while (idx < lines.length) {
        const curLine = lines[idx]
        if (!curLine.trim()) {
          if (idx + 1 < lines.length && itemRe.test(lines[idx + 1])) { idx += 1; continue }
          break
        }
        const m = curLine.match(itemRe)
        if (!m || m[1].length !== baseIndent) break
        const itemLines = [m[2]]
        idx += 1
        while (idx < lines.length) {
          const nextLine = lines[idx]
          if (!nextLine.trim()) break
          const nextIndent = (nextLine.match(/^(\s*)/) || ['', ''])[1].length
          if (nextIndent > baseIndent) {
            itemLines.push(nextLine.slice(Math.min(nextIndent, baseIndent + 2)))
            idx += 1
          } else {
            break
          }
        }
        const li = document.createElement('li')
        const taskMatch = itemLines[0].match(/^\[([ xX])\]\s+(.*)$/)
        if (taskMatch) {
          li.className = 'md-task-item'
          const box = document.createElement('span')
          const checked = taskMatch[1].toLowerCase() === 'x'
          box.className = `md-task-box${checked ? ' is-checked' : ''}`
          box.textContent = checked ? '\u2713' : ''
          box.setAttribute('aria-hidden', 'true')
          li.append(box)
          itemLines[0] = taskMatch[2]
        }
        if (itemLines.length === 1) {
          mdParseInline(li, itemLines[0], ctx, depth + 1)
        } else {
          const firstSpan = document.createElement('span')
          mdParseInline(firstSpan, itemLines[0], ctx, depth + 1)
          li.append(firstSpan)
          mdParseBlocks(li, itemLines.slice(1).join('\n'), ctx, depth + 1)
        }
        listEl.append(li)
      }
      parent.append(listEl)
      continue
    }

    // 8. Setext 标题（下一行 === 或 ---）
    if (idx + 1 < lines.length && /^\s*(?:={3,}|-{3,})\s*$/.test(lines[idx + 1])) {
      const h = document.createElement(lines[idx + 1].trim().startsWith('=') ? 'h1' : 'h2')
      mdParseInline(h, trimmed, ctx, depth + 1)
      const headingText = h.textContent || trimmed
      h.dataset.mdAnchor = mdSlugify(headingText)
      h.dataset.mdAnchorRaw = headingText.trim().toLowerCase()
      parent.append(h)
      idx += 2
      continue
    }

    // 9. 普通段落
    const paraLines = [line]
    idx += 1
    while (idx < lines.length && !isBlockStart(idx)) {
      if (/^\s*(?:={3,}|-{3,})\s*$/.test(lines[idx])) break
      paraLines.push(lines[idx])
      idx += 1
    }
    const p = document.createElement('p')
    for (let k = 0; k < paraLines.length; k += 1) {
      const rawLine = paraLines[k]
      const hardBreak = /(?:\s{2}|\\)$/.test(rawLine)
      const cleanLine = rawLine.replace(/(?:\s{2}|\\)$/, '').trim()
      mdParseInline(p, cleanLine, ctx, depth + 1)
      if (k < paraLines.length - 1) {
        if (hardBreak) p.append(document.createElement('br'))
        else mdAppendText(p, ' ')
      }
    }
    parent.append(p)
  }
}

function renderMarkdownPreview(container, markdownText, options = {}) {
  if (!container) return
  container.textContent = ''
  const text = String(markdownText || '')
  if (!text.trim()) return
  const bases = resolveMarkdownBaseUrls(options)
  const ctx = {
    root: container,
    rawBase: options.rawBase || bases.rawBase || '',
    linkBase: options.linkBase || bases.linkBase || '',
  }
  mdParseBlocks(container, text, ctx, 0)
}

// ---- 公共浮层 Portal 定位原语（避免卡片/容器 transform 或 overflow 劫持 position: fixed） ----
function portalPopover(panel, anchor, options = {}) {
  if (!panel || !anchor) return null
  const {
    origin = null,
    portal = true,
    align = 'right',
    maxWidth = 280,
    minWidth = 0,
    margin = 12,
    gap = 6,
    positionedClass = 'is-positioned',
    autoFlip = true,
  } = options

  if (positionedClass) panel.classList?.remove?.(positionedClass)
  if (panel.dataset) delete panel.dataset.placement

  if (portal && typeof document !== 'undefined' && document.body) {
    if (!panel._portalOrigin) {
      panel._portalOrigin = origin || panel.parentElement || null
    } else if (origin) {
      panel._portalOrigin = origin
    }
    if (panel.parentElement !== document.body) {
      document.body.appendChild(panel)
    }
  }

  const rect = anchor.getBoundingClientRect()
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1024
  const vh = typeof window !== 'undefined' ? window.innerHeight : 768
  const maxAllowedWidth = Math.max(120, vw - margin * 2)
  let width = maxWidth > 0 ? Math.min(maxWidth, maxAllowedWidth) : maxAllowedWidth
  if (align === 'match') {
    width = Math.min(maxAllowedWidth, Math.max(minWidth || 0, Math.round(rect.width || width)))
  } else if (minWidth > 0) {
    width = Math.min(maxAllowedWidth, Math.max(minWidth, width))
  }

  let left = align === 'left' || align === 'match'
    ? rect.left
    : (rect.right - width)
  left = Math.max(margin, Math.min(left, vw - width - margin))

  panel.style.width = `${width}px`
  panel.style.left = `${left}px`
  panel.style.top = '0px'

  const panelHeight = panel.offsetHeight || panel.getBoundingClientRect?.().height || 0
  let top = rect.bottom + gap
  let placement = 'bottom'
  if (autoFlip && top + panelHeight > vh - margin) {
    const above = rect.top - panelHeight - gap
    if (above >= margin || rect.top > vh - rect.bottom) {
      top = Math.max(margin, above)
      placement = 'top'
      if (panel.dataset) panel.dataset.placement = 'top'
    } else {
      top = Math.max(margin, vh - panelHeight - margin)
    }
  }
  panel.style.top = `${top}px`
  if (positionedClass) panel.classList?.add?.(positionedClass)
  return { left, top, width, placement }
}

function restorePortalPopover(panel, origin = null, options = {}) {
  if (!panel) return
  const { positionedClass = 'is-positioned' } = options
  if (positionedClass) panel.classList?.remove?.(positionedClass)
  if (panel.dataset) delete panel.dataset.placement
  const targetOrigin = origin || panel._portalOrigin || null
  if (targetOrigin?.isConnected) {
    if (panel.parentElement !== targetOrigin) targetOrigin.appendChild(panel)
  } else if (typeof document !== 'undefined' && panel.parentElement === document.body) {
    panel.remove()
  }
}

function cleanupPortalPopovers(selector, options = {}) {
  if (!selector || typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return
  const { positionedClass = 'is-positioned', onCleanup = null } = options
  for (const panel of document.querySelectorAll(`body > ${selector}`)) {
    if (typeof onCleanup === 'function') onCleanup(panel)
    if (positionedClass) panel.classList?.remove?.(positionedClass)
    if (panel.dataset) delete panel.dataset.placement
    panel.remove()
  }
}
