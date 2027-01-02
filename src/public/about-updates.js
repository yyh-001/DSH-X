// 设置 → 关于 → 更新说明：每次点击时向后端拉取 GitHub Releases Atom，按发布时间渲染时间线。
// 这里只展示后端解析并清洗过的文本块，不把远端 HTML 当 DOM 插入，也不在页面加载时预取。
(() => {
  const tr = (zh, vars) => (typeof t === 'function' ? t(zh, vars) : zh)
  const dialog = document.getElementById('aboutChangelogDialog')
  const openBtn = document.getElementById('aboutChangelogBtn')
  const closeBtn = document.getElementById('aboutChangelogClose')
  const body = document.getElementById('aboutChangelogBody')
  if (!dialog || !openBtn || !body) return

  const ALL_RELEASES_URL = 'https://github.com/yyh-001/DSH-X/releases'
  let previousFocus = null
  let requestId = 0

  function safeHref(raw) {
    try {
      const parsed = new URL(String(raw || ''), 'https://github.com')
      if (parsed.protocol !== 'https:' || parsed.hostname !== 'github.com') return ''
      return parsed.href
    } catch {
      return ''
    }
  }

  function formatDate(value) {
    if (!value) return ''
    const date = new Date(value)
    if (!Number.isFinite(date.getTime())) return String(value)
    const locale = document.documentElement.lang === 'en' ? 'en-US' : 'zh-CN'
    try {
      return new Intl.DateTimeFormat(locale, {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      }).format(date)
    } catch {
      return date.toLocaleString()
    }
  }

  function externalLink(href, text, className) {
    const safe = safeHref(href)
    if (!safe) return null
    const link = document.createElement('a')
    link.href = safe
    link.target = '_blank'
    link.rel = 'noreferrer'
    if (className) link.className = className
    link.textContent = text
    return link
  }

  function titleNode(entry, href) {
    const text = entry.title || (entry.version ? `v${entry.version}` : '')
    if (!href) {
      const span = document.createElement('span')
      span.className = 'about-release-title'
      span.textContent = text
      return span
    }
    const link = externalLink(href, text, 'about-release-title')
    return link
  }

  function renderLoading() {
    body.textContent = ''
    const wrap = document.createElement('div')
    wrap.className = 'about-changelog-loading'
    const spinner = document.createElement('span')
    spinner.className = 'ask-notes-spinner'
    spinner.setAttribute('aria-hidden', 'true')
    wrap.append(spinner, document.createTextNode(tr('正在读取更新说明…')))
    body.append(wrap)
  }

  function renderError(message) {
    body.textContent = ''
    const text = document.createElement('p')
    text.className = 'about-changelog-error'
    text.textContent = tr('读取更新说明失败：{message}', { message: message || '' })
    body.append(text)
    const actions = document.createElement('div')
    actions.className = 'about-changelog-actions'
    const retry = document.createElement('button')
    retry.type = 'button'
    retry.className = 'ghost'
    retry.textContent = tr('重试')
    retry.onclick = () => void load()
    actions.append(retry)
    const all = externalLink(ALL_RELEASES_URL, tr('在 GitHub 上查看全部发布记录 →'), 'about-changelog-all')
    if (all) actions.append(all)
    body.append(actions)
  }

  function renderTimeline(data) {
    body.textContent = ''
    if (data?.error) {
      renderError(data.error)
      return
    }
    const entries = Array.isArray(data?.entries) ? data.entries : []
    if (!entries.length) {
      const empty = document.createElement('p')
      empty.className = 'about-changelog-empty'
      empty.textContent = tr('暂无发布记录。')
      body.append(empty)
      const all = externalLink(safeHref(data?.url) || ALL_RELEASES_URL, tr('在 GitHub 上查看全部发布记录 →'), 'about-changelog-all')
      if (all) body.append(all)
      return
    }

    const timeline = document.createElement('div')
    timeline.className = 'about-timeline'
    for (const entry of entries) {
      const item = document.createElement('article')
      item.className = 'about-release'
      const href = safeHref(entry.url)
      const head = document.createElement('div')
      head.className = 'about-release-head'
      head.append(titleNode(entry, href))
      if (entry.version && String(entry.version).includes('-')) {
        const tag = document.createElement('span')
        tag.className = 'about-release-tag'
        tag.textContent = tr('预发布')
        head.append(tag)
      }
      if (entry.updated) {
        const time = document.createElement('time')
        time.className = 'about-release-time'
        time.dateTime = String(entry.updated)
        time.textContent = formatDate(entry.updated)
        head.append(time)
      }
      item.append(head)

      const notes = document.createElement('div')
      notes.className = 'about-release-notes'
      const blocks = Array.isArray(entry.blocks) ? entry.blocks : []
      if (!blocks.length) {
        const empty = document.createElement('p')
        empty.className = 'about-release-empty'
        empty.textContent = tr('这个版本没有可显示的更新内容。')
        notes.append(empty)
      } else {
        for (const block of blocks) {
          const tag = block?.type === 'li' ? 'div' : block?.type === 'h' ? 'h4' : 'p'
          const el = document.createElement(tag)
          el.className = `note-${block?.type || 'p'}`
          el.textContent = String(block?.text || '')
          notes.append(el)
        }
      }
      item.append(notes)
      const more = externalLink(href, tr('在 GitHub 上查看这个版本 →'), 'about-release-more')
      if (more) item.append(more)
      timeline.append(item)
    }
    body.append(timeline)
    const all = externalLink(safeHref(data?.url) || ALL_RELEASES_URL, tr('在 GitHub 上查看全部发布记录 →'), 'about-changelog-all')
    if (all) body.append(all)
  }

  async function load() {
    const current = ++requestId
    renderLoading()
    const lang = document.documentElement.lang === 'en' ? 'en' : 'zh'
    try {
      const res = await fetch(`/api/changelog?kind=self&list=1&refresh=1&lang=${lang}`, { cache: 'no-store' })
      const data = await res.json().catch(() => ({}))
      if (current !== requestId) return
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
      renderTimeline(data)
    } catch (error) {
      if (current !== requestId) return
      renderError(error instanceof Error ? error.message : String(error || ''))
    }
  }

  function open() {
    previousFocus = document.activeElement
    if (typeof globalThis.showDialog === 'function') void globalThis.showDialog(dialog)
    else {
      dialog.hidden = false
      dialog.inert = false
    }
    closeBtn?.focus?.()
    void load()
  }

  function close() {
    requestId += 1
    if (typeof globalThis.hideDialog === 'function') void globalThis.hideDialog(dialog)
    else {
      dialog.hidden = true
      dialog.inert = false
    }
    if (previousFocus && typeof previousFocus.focus === 'function') previousFocus.focus()
  }

  globalThis.openAboutChangelog = open
  openBtn.addEventListener('click', open)
  closeBtn?.addEventListener('click', close)
  dialog.addEventListener('click', (event) => {
    if (event.target === dialog) close()
  })
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !dialog.hidden) close()
  })
})()
