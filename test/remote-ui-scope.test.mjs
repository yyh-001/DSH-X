/**
 * 互联互通（Unified Remote Device Management）前端作用域与交互全链路单测：
 * 在零依赖的轻量假 DOM + Node vm 沙箱里真实跑起 5 个前端模块：
 *   1) environments-page.js：设备作用域栏、x-dsh-connection 透传与拦截边界、未就绪引导卡与自动重拉、推/拉弹窗、本地 popup 隔离；
 *   2) connections-remote.js：/api/remote/overview 实时状态、管理实例/管理数据快捷入口、唤醒与 prepare 联动；
 *   3) sessions-page.js：openSessionsForConnection 按连接筛选、远端会话「打开」放行与 /api/sessions/open、详情头跳转实例；
 *   4) guided-launch.js & env-launch-config.js：远端启动项按 x-dsh-connection 读取可选远端实例、离线保留原 environmentId、提交注入 environmentId。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8')
const html = read('../src/public/index.html')
const markupOnlyHtml = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
const envPageCode = read('../src/public/environments-page.js')
const connPageCode = read('../src/public/connections-remote.js')
const sessionsPageCode = read('../src/public/sessions-page.js')
const guidedLaunchCode = read('../src/public/guided-launch.js')
const envLaunchConfigCode = read('../src/public/env-launch-config.js')
const federationCode = read('../src/public/federation.js')

// ---- 轻量假 DOM（兼容 5 个前端脚本全部用到的标准 DOM API） ----
const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr'])
const RAW = new Set(['script', 'style', 'textarea', 'title'])
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0', hellip: '…', times: '×', middot: '·', mdash: '—', ndash: '–', rarr: '→', larr: '←' }
const decode = (text) => text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity) => (entity[0] === '#'
  ? String.fromCodePoint(entity[1].toLowerCase() === 'x' ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10))
  : ENTITIES[entity.toLowerCase()] ?? match))
const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
const kebab = (key) => key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)
const t = (zh, vars) => {
  let text = String(zh ?? '')
  for (const [name, value] of Object.entries(vars || {})) text = text.split(`{${name}}`).join(String(value))
  return text
}

class FakeEvent {
  constructor(type, init = {}) {
    Object.assign(this, { type, bubbles: false, cancelable: false, key: '', ...init })
    this.defaultPrevented = false
    this.target = this.currentTarget = null
  }
  preventDefault() { if (this.cancelable) this.defaultPrevented = true }
  stopPropagation() { this.stopped = true }
  stopImmediatePropagation() { this.stopped = this.immediate = true }
}

function* walk(node) {
  for (const child of node.childNodes) {
    if (child.nodeType !== 1) continue
    yield child
    yield* walk(child)
  }
}

function parseCompound(text) {
  const compound = { tag: '', ids: [], classes: [], attrs: [], nots: [], pseudos: [] }
  const re = /#([\w-]+)|\.([\w-]+)|\[\s*([\w:-]+)\s*(?:([~^$*]?=)\s*(?:"([^"]*)"|'([^']*)'|([^\]\s]+)))?\s*\]|:not\(([^)]*)\)|:([\w-]+)|(\*|[a-zA-Z][\w-]*)/gy
  let match
  while (re.lastIndex < text.length && (match = re.exec(text))) {
    if (match[1]) compound.ids.push(match[1])
    else if (match[2]) compound.classes.push(match[2])
    else if (match[3]) compound.attrs.push({ name: match[3].toLowerCase(), op: match[4], value: match[5] ?? match[6] ?? match[7] })
    else if (match[8] !== undefined) compound.nots.push(...parseSelector(match[8]))
    else if (match[9]) compound.pseudos.push(match[9])
    else compound.tag = match[10] === '*' ? '' : match[10].toLowerCase()
  }
  return compound
}
function parseSelector(selector) {
  return selector.split(',').map((group) => {
    const parts = []
    let combinator = ' '
    for (const token of group.trim().replace(/\s*>\s*/g, ' > ').split(/\s+/)) {
      if (token === '>') { combinator = '>'; continue }
      parts.push({ combinator, compound: parseCompound(token) })
      combinator = ' '
    }
    return parts
  })
}
function matchCompound(el, c) {
  if (c.tag && el.localName !== c.tag) return false
  if (c.ids.some((id) => el.getAttribute('id') !== id)) return false
  if (c.classes.some((name) => !el.classList.contains(name))) return false
  for (const { name, op, value } of c.attrs) {
    const actual = el.getAttribute(name)
    if (actual === null) return false
    if (op === '=' && actual !== value) return false
    if (op === '^=' && !actual.startsWith(value)) return false
    if (op === '$=' && !actual.endsWith(value)) return false
    if (op === '*=' && !actual.includes(value)) return false
    if (op === '~=' && !actual.split(/\s+/).includes(value)) return false
  }
  if (c.nots.some((parts) => matchParts(el, parts, parts.length - 1))) return false
  for (const pseudo of c.pseudos) {
    if (pseudo === 'checked' && !el.checked) return false
    if (pseudo === 'disabled' && !el.disabled) return false
    if (pseudo === 'enabled' && el.disabled) return false
  }
  return true
}
function matchParts(el, parts, index) {
  if (!matchCompound(el, parts[index].compound)) return false
  if (index === 0) return true
  let parent = el.parentElement
  if (parts[index].combinator === '>') return Boolean(parent) && matchParts(parent, parts, index - 1)
  for (; parent; parent = parent.parentElement) if (matchParts(parent, parts, index - 1)) return true
  return false
}
const matches = (el, selector) => parseSelector(selector).some((parts) => matchParts(el, parts, parts.length - 1))

class FakeNode {
  constructor() { this.childNodes = []; this.parentNode = null; this.listeners = {} }
  appendChild(node) {
    if (node.parentNode) {
      const idx = node.parentNode.childNodes.indexOf(node)
      if (idx >= 0) node.parentNode.childNodes.splice(idx, 1)
    }
    node.parentNode = this
    this.childNodes.push(node)
    return node
  }
  insertBefore(node, ref) {
    if (!ref) return this.appendChild(node)
    if (node.parentNode) {
      const oldIdx = node.parentNode.childNodes.indexOf(node)
      if (oldIdx >= 0) node.parentNode.childNodes.splice(oldIdx, 1)
    }
    const idx = this.childNodes.indexOf(ref)
    node.parentNode = this
    if (idx < 0) this.childNodes.push(node)
    else this.childNodes.splice(idx, 0, node)
    return node
  }
  append(...nodes) { for (const node of nodes) this.appendChild(typeof node === 'string' ? new FakeText(node) : node) }
  get firstChild() { return this.childNodes[0] || null }
  get nextSibling() {
    if (!this.parentNode) return null
    const idx = this.parentNode.childNodes.indexOf(this)
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] || null) : null
  }
  get previousSibling() {
    if (!this.parentNode) return null
    const idx = this.parentNode.childNodes.indexOf(this)
    return idx > 0 ? this.parentNode.childNodes[idx - 1] : null
  }
  get children() { return this.childNodes.filter((node) => node.nodeType === 1) }
  get firstElementChild() { return this.children[0] || null }
  contains(node) { for (let n = node; n; n = n.parentNode) if (n === this) return true; return false }
  querySelectorAll(selector) {
    const groups = parseSelector(selector)
    return [...walk(this)].filter((el) => groups.some((parts) => matchParts(el, parts, parts.length - 1)))
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null }
  addEventListener(type, listener) { (this.listeners[type] ||= []).push(listener) }
  removeEventListener(type, listener) { this.listeners[type] = (this.listeners[type] || []).filter((one) => one !== listener) }
  dispatchEvent(event) {
    event.target = this
    const path = []
    for (let node = this; node; node = node.parentNode) path.push(node)
    for (const node of event.bubbles ? path : [this]) {
      event.currentTarget = node
      for (const listener of [...(node.listeners[event.type] || [])]) {
        typeof listener === 'function' ? listener.call(node, event) : listener.handleEvent(event)
        if (event.immediate) break
      }
      if (!event.immediate && typeof node[`on${event.type}`] === 'function') node[`on${event.type}`](event)
      if (event.stopped) break
    }
    return !event.defaultPrevented
  }
}

class FakeText {
  constructor(data) { this.nodeType = 3; this.data = data; this.parentNode = null }
  get textContent() { return this.data }
}

class FakeElement extends FakeNode {
  constructor(tag, doc) {
    super()
    this.nodeType = 1
    this.localName = tag
    this.tagName = tag.toUpperCase()
    this.ownerDocument = doc
    this.attributes = new Map()
    this.style = { setProperty() {}, removeProperty() {}, getPropertyValue: () => '' }
    this.inert = false
    this._value = null
    const element = this
    this.dataset = new Proxy({}, {
      get: (target, key) => (typeof key === 'string' ? element.getAttribute(`data-${kebab(key)}`) ?? undefined : undefined),
      set: (target, key, value) => { element.setAttribute(`data-${kebab(key)}`, String(value)); return true },
      deleteProperty: (target, key) => { element.removeAttribute(`data-${kebab(key)}`); return true },
      has: (target, key) => element.hasAttribute(`data-${kebab(key)}`),
    })
    this.classList = {
      contains: (name) => element.className.split(/\s+/).includes(name),
      add: (...names) => { for (const name of names) if (!element.classList.contains(name)) element.className = `${element.className} ${name}`.trim() },
      remove: (...names) => { element.className = element.className.split(/\s+/).filter((one) => one && !names.includes(one)).join(' ') },
      toggle: (name, force) => {
        const on = force === undefined ? !element.classList.contains(name) : Boolean(force)
        on ? element.classList.add(name) : element.classList.remove(name)
        return on
      },
    }
  }
  getAttribute(name) { return this.attributes.has(name.toLowerCase()) ? this.attributes.get(name.toLowerCase()) : null }
  setAttribute(name, value) { this.attributes.set(name.toLowerCase(), String(value)) }
  hasAttribute(name) { return this.attributes.has(name.toLowerCase()) }
  removeAttribute(name) { this.attributes.delete(name.toLowerCase()) }
  toggleAttribute(name, force) {
    const on = force === undefined ? !this.hasAttribute(name) : Boolean(force)
    on ? this.setAttribute(name, '') : this.removeAttribute(name)
    return on
  }
  get id() { return this.getAttribute('id') || '' }
  set id(value) { this.setAttribute('id', value) }
  get className() { return this.getAttribute('class') || '' }
  set className(value) { this.setAttribute('class', value) }
  get title() { return this.getAttribute('title') || '' }
  set title(value) { this.setAttribute('title', value) }
  get ariaLabel() { return this.getAttribute('aria-label') }
  set ariaLabel(value) { this.setAttribute('aria-label', value) }
  get placeholder() { return this.getAttribute('placeholder') || '' }
  set placeholder(value) { this.setAttribute('placeholder', value) }
  get parentElement() { return this.parentNode instanceof FakeElement ? this.parentNode : null }
  get isConnected() { return this.ownerDocument.contains(this) }
  get hidden() { return this.hasAttribute('hidden') }
  set hidden(value) { this.toggleAttribute('hidden', Boolean(value)) }
  get disabled() { return this.hasAttribute('disabled') }
  set disabled(value) { this.toggleAttribute('disabled', Boolean(value)) }
  get required() { return this.hasAttribute('required') }
  set required(value) { this.toggleAttribute('required', Boolean(value)) }
  get checked() { return this._checked ?? this.hasAttribute('checked') }
  set checked(value) { this._checked = Boolean(value) }
  get open() { return this.hasAttribute('open') }
  set open(value) { this.toggleAttribute('open', Boolean(value)) }
  get type() {
    const type = (this.getAttribute('type') || '').toLowerCase()
    if (this.localName === 'button') return ['button', 'reset'].includes(type) ? type : 'submit'
    return type || 'text'
  }
  set type(value) { this.setAttribute('type', value) }
  get maxLength() { return parseInt(this.getAttribute('maxlength'), 10) || -1 }
  set maxLength(value) { this.setAttribute('maxlength', String(value)) }
  get options() { return this.querySelectorAll('option') }
  get value() {
    if (this.localName === 'select') {
      const options = this.options
      if (this._value === null) return (options.find((o) => o.hasAttribute('selected')) || options[0])?.value ?? ''
      return options.some((o) => o.value === this._value) ? this._value : ''
    }
    if (this.localName === 'option') return this.getAttribute('value') ?? this.textContent
    if (this._value !== null) return this._value
    return this.localName === 'textarea' ? this.textContent : this.getAttribute('value') ?? ''
  }
  set value(value) { this._value = String(value) }
  get form() { return this.closest('form') }
  get elements() { return this.querySelectorAll('input, select, textarea, button') }
  get textContent() { return this.childNodes.map((node) => node.textContent).join('') }
  set textContent(value) {
    for (const node of this.childNodes) node.parentNode = null
    this.childNodes = []
    if (value !== '' && value != null) this.appendChild(new FakeText(String(value)))
  }
  get innerHTML() { return this.childNodes.map(serialize).join('') }
  set innerHTML(value) {
    this.textContent = ''
    if (this.localName === 'select') this._value = null
    parseInto(this, String(value), this.ownerDocument)
  }
  insertAdjacentHTML(position, markup) {
    const holder = new FakeElement('div', this.ownerDocument)
    holder.innerHTML = markup
    const nodes = [...holder.childNodes]
    if (position === 'beforeend') this.append(...nodes)
    else if (position === 'afterbegin') {
      const first = this.childNodes[0] || null
      for (const n of nodes) this.insertBefore(n, first)
    } else if (position === 'afterend' && this.parentNode) {
      const ref = this.nextSibling
      for (const n of nodes) this.parentNode.insertBefore(n, ref)
    } else throw new Error(`不支持 insertAdjacentHTML(${position})`)
  }
  replaceChildren(...nodes) { this.textContent = ''; this.append(...nodes) }
  remove() {
    if (!this.parentNode) return
    const idx = this.parentNode.childNodes.indexOf(this)
    if (idx >= 0) this.parentNode.childNodes.splice(idx, 1)
    this.parentNode = null
  }
  matches(selector) { return matches(this, selector) }
  closest(selector) { for (let el = this; el; el = el.parentElement) if (matches(el, selector)) return el; return null }
  getBoundingClientRect() { return { top: 0, left: 0, width: 100, height: 30, right: 100, bottom: 30 } }
  scrollTo() {}
  scrollIntoView() {}
  select() {}
  focus() { this.ownerDocument.focused = this }
  blur() { if (this.ownerDocument.focused === this) this.ownerDocument.focused = null }
  click() {
    if (this.disabled) return
    const event = new FakeEvent('click', { bubbles: true, cancelable: true })
    this.dispatchEvent(event)
    if (event.defaultPrevented) return
    if (this.localName === 'input' && this.type === 'checkbox') this.checked = !this.checked
    if (this.localName === 'button' && this.type === 'submit' && this.form) this.form.requestSubmit(this)
  }
  requestSubmit(submitter = null) {
    const event = new FakeEvent('submit', { bubbles: true, cancelable: true, submitter })
    this.dispatchEvent(event)
  }
}

function serialize(node) {
  if (node.nodeType === 3) return escapeHtml(node.data)
  const attrs = [...node.attributes].map(([name, value]) => (value === '' ? ` ${name}` : ` ${name}="${escapeHtml(value)}"`)).join('')
  return VOID.has(node.localName) ? `<${node.localName}${attrs}>` : `<${node.localName}${attrs}>${node.childNodes.map(serialize).join('')}</${node.localName}>`
}
function parseInto(parent, markup, doc) {
  const stack = [parent]
  const top = () => stack[stack.length - 1]
  const tagRe = /<!--[\s\S]*?-->|<![^>]*>|<\/([a-zA-Z][\w:-]*)\s*>|<([a-zA-Z][\w:-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g
  let last = 0
  let match
  const text = (value) => { if (value) top().appendChild(new FakeText(decode(value))) }
  while ((match = tagRe.exec(markup))) {
    text(markup.slice(last, match.index))
    last = tagRe.lastIndex
    if (match[1]) {
      const tag = match[1].toLowerCase()
      const at = stack.findLastIndex((node, index) => index > 0 && node.localName === tag)
      if (at > 0) stack.length = at
      continue
    }
    if (!match[2]) continue
    const tag = match[2].toLowerCase()
    let attrText = match[3] || ''
    const selfClosing = /\/\s*$/.test(attrText)
    if (selfClosing) attrText = attrText.replace(/\/\s*$/, '')
    if ((tag === 'li' || tag === 'option') && top().localName === tag) stack.pop()
    const el = new FakeElement(tag, doc)
    for (const attr of attrText.matchAll(/([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g)) {
      el.attributes.set(attr[1].toLowerCase(), decode(attr[2] ?? attr[3] ?? attr[4] ?? ''))
    }
    top().appendChild(el)
    if (RAW.has(tag)) {
      const endRe = new RegExp(`</${tag}\\s*>`, 'ig')
      endRe.lastIndex = last
      const end = endRe.exec(markup)
      const stop = end ? end.index : markup.length
      if (stop > last) el.appendChild(new FakeText(markup.slice(last, stop)))
      last = tagRe.lastIndex = end ? endRe.lastIndex : markup.length
      continue
    }
    if (!selfClosing && !VOID.has(tag)) stack.push(el)
  }
  text(markup.slice(last))
}

class FakeDocument extends FakeNode {
  constructor(markup) {
    super()
    this.nodeType = 9
    this.focused = null
    parseInto(this, markup, this)
  }
  get documentElement() { return this.children.find((node) => node.localName === 'html') }
  get body() { return this.querySelector('body') }
  get activeElement() { return this.focused || this.body }
  getElementById(id) { for (const el of walk(this)) if (el.getAttribute('id') === id) return el; return null }
  createElement(tag) { return new FakeElement(tag.toLowerCase(), this) }
  createElementNS(_ns, tag) { return new FakeElement(tag.toLowerCase(), this) }
  createTextNode(data) { return new FakeText(data) }
}

const settle = async () => {
  for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

const makeEnv = (id, name, extra = {}) => ({
  id, name, dshVersion: '0.2.1', updateChannel: 'official', plugins: [], usedBy: [], applied: [], history: [],
  following: false, source: null, delta: null, targetProfile: 'web', targetHome: '', ...extra,
})

function normalizeHeaders(raw) {
  const out = {}
  if (!raw) return out
  if (typeof raw.forEach === 'function') {
    raw.forEach((v, k) => { out[String(k).toLowerCase()] = String(v) })
    return out
  }
  for (const [k, v] of Object.entries(raw)) out[k.toLowerCase()] = String(v)
  return out
}

function createHarness({ connections = [], runtime = {}, fetchHandler } = {}) {
  const doc = new FakeDocument(markupOnlyHtml)
  const fetchLog = []
  const notices = []
  const preparedCalls = []
  const paneHistory = []
  const appState = {
    dshHome: 'C:\\Users\\demo\\.dsh',
    dshHomes: [],
    dshHomeNames: {},
    dataDir: 'C:\\Users\\demo\\data',
    profiles: ['web'],
    webProfiles: ['web'],
    profilesByHome: {},
    webProfilesByHome: {},
    installed: ['0.2.1'],
    instances: [],
    launchPresets: [{ id: 'default', name: 'DSH', version: 'auto', profile: 'web', updateChannel: 'official' }],
    connections,
    connectionRuntime: runtime,
    userDshHome: '',
  }

  const rawFetch = async (url, init = {}) => {
    const method = String(init.method || 'GET').toUpperCase()
    const headers = normalizeHeaders(init.headers)
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined
    fetchLog.push({ method, url: String(url), headers, body })
    const result = await fetchHandler({ method, url: String(url), headers, body })
    const status = result?.status ?? 200
    const json = result?.json ?? result ?? {}
    return {
      ok: status >= 200 && status < 300,
      status,
      statusText: status === 200 ? 'OK' : 'Error',
      async json() { return structuredClone(json) },
    }
  }

  const getJson = (path, options = {}) => context.fetch(path, {
    cache: 'no-store',
    headers: {
      ...(options?.connectionId ? { 'x-dsh-connection': options.connectionId } : {}),
      ...(options?.headers || {}),
    },
  }).then(async (res) => {
    const data = await res.json()
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
    return data
  })

  const post = (path, body = {}, options = {}) => context.fetch(path, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(options?.connectionId ? { 'x-dsh-connection': options.connectionId } : {}),
      ...(options?.headers || {}),
    },
    body: JSON.stringify(body),
  }).then(async (res) => {
    const data = await res.json()
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
    return data
  })

  const connectionsList = () => appState.connections
  const connectionById = (id) => connectionsList().find((c) => c.id === id) || null
  const connectionTarget = (conn) => (conn?.kind === 'ssh' ? `${conn.username}@${conn.host}:${conn.port}` : [conn?.wslDistro, conn?.wslUser].filter(Boolean).join(' · '))
  const parseSshHomeKey = (key) => {
    const s = String(key || '')
    if (!s.startsWith('ssh://')) return null
    const rest = s.slice(6)
    const idx = rest.indexOf('/')
    return idx < 0 ? null : { connectionId: rest.slice(0, idx), home: decodeURIComponent(rest.slice(idx + 1)) }
  }
  const parseWslHomeKey = (key) => {
    const s = String(key || '')
    if (!s.startsWith('wsl://')) return null
    const rest = s.slice(6)
    const idx = rest.indexOf('/')
    return idx < 0 ? null : { distro: rest.slice(0, idx), home: decodeURIComponent(rest.slice(idx + 1)) }
  }
  const connectionForHomeKey = (key) => {
    const ssh = parseSshHomeKey(key)
    if (ssh) return connectionById(ssh.connectionId)
    const wsl = parseWslHomeKey(key)
    if (wsl) return connectionsList().find((c) => c.kind === 'wsl' && c.wslDistro === wsl.distro) || null
    return null
  }
  const connectionHomeKey = (conn, home = '~/.dsh') => (conn?.kind === 'ssh'
    ? `ssh://${conn.id}/${encodeURIComponent(home)}`
    : `wsl://${conn?.wslDistro}/${encodeURIComponent(home)}`)

  let currentPane = 'control'
  const paneLoaders = {}
  const showPane = async (name) => {
    paneHistory.push(name)
    for (const p of doc.querySelectorAll('.pane')) p.classList.remove('active')
    const pane = doc.getElementById(`pane-${name}`)
    if (pane) pane.classList.add('active')
    currentPane = name
    await paneLoaders[name]?.()
  }

  const context = vm.createContext({
    document: doc,
    location: { origin: 'http://127.0.0.1:4567' },
    URL,
    URLSearchParams,
    Headers,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    setImmediate,
    queueMicrotask,
    structuredClone,
    requestAnimationFrame: (cb) => setTimeout(cb, 0),
    cancelAnimationFrame: clearTimeout,
    addEventListener() {},
    removeEventListener() {},
    Event: FakeEvent,
    KeyboardEvent: FakeEvent,
    CustomEvent: FakeEvent,
    navigator: { clipboard: { writeText: async () => {} } },
    getComputedStyle: () => ({ opacity: '1', transform: 'none' }),
    matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
    fetch: rawFetch,
    getJson,
    post,
    t,
    escapeHtml,
    notify: (msg, title) => notices.push({ msg, title }),
    notifyError: (err) => notices.push({ msg: err?.message || String(err), title: 'error' }),
    appConfirm: async () => true,
    state: appState,
    DEFAULT_LAUNCH_ID: 'default',
    AUTO_VERSION: 'auto',
    UPDATE_CHANNELS: ['official', 'rc', 'alpha'],
    UPDATE_CHANNEL_NAMES: { official: '正式版', rc: '预览版', alpha: '测试版' },
    LAUNCH_ICON_PATHS: { terminal: 'terminal' },
    LAUNCH_ICON_NAMES: { terminal: '终端' },
    launchIconMarkup: () => '<svg></svg>',
    installedList: () => appState.installed,
    recommendedVersion: () => '0.2.1',
    switchChannel: (input) => ['official', 'rc', 'alpha'][Number(input.value)] || 'official',
    paintChannelSwitch() {},
    createUiSelect() {},
    syncUiSelect() {},
    closeUiSelect() {},
    openVersionManager() {},
    paintCompatibilityResult() {},
    paintLaunchVersionGroup() {},
    setLaunchVersion() {},
    setLaunchProfile() {},
    launchChannel: (entry) => entry?.updateChannel || 'official',
    launchEntries: () => appState.launchPresets,
    updateLaunchEntry: (saved) => {
      const idx = appState.launchPresets.findIndex((x) => x.id === saved.id)
      if (idx >= 0) appState.launchPresets[idx] = saved
      else appState.launchPresets.push(saved)
    },
    render() {},
    applyState(data) { Object.assign(appState, data || {}) },
    openImportDialog() {},
    inspectPack: async () => {},
    openExportDialog() {},
    packNotes: () => '',
    packMoreIcons: { copy: '', export: '', trash: '' },
    gridCardHtml: ({ data, name, menu = '' }) => `<div class="pack-card"><button type="button" ${Object.entries(data).map(([k, v]) => `data-${kebab(k)}="${escapeHtml(v)}"`).join(' ')}>${escapeHtml(name)}</button><details>${menu}</details></div>`,
    environmentState: { pendingOpen: '', defaults: {}, list: [], reload: null },
    paneLoaders,
    showPane,
    get currentPane() { return currentPane },
    set currentPane(v) { currentPane = v },
    connectionsList,
    connectionById,
    connectionTarget,
    connectionHomeKey,
    connectionForHomeKey,
    parseSshHomeKey,
    parseWslHomeKey,
    connectionLabel: (c) => `${c.kind.toUpperCase()} · ${c.name}`,
    connectionRuntime: runtime,
    connectionPrepares: {},
    startConnectionPrepare: async (id) => { preparedCalls.push(id) },
    openConnectionDialog: async () => {},
    openRemoteSettingsPage: () => {},
    setRemoteTab() {},
    normalizeHomePath: (p) => String(p || '').replace(/[\\/]+$/, '').toLowerCase(),
    sameHomePath: (a, b) => String(a || '').replace(/[\\/]+$/, '').toLowerCase() === String(b || '').replace(/[\\/]+$/, '').toLowerCase(),
    homeOptions: () => new Map(),
    homeOptionLabel: (h, l) => l || h,
    pluginHomeName: (_h, fb) => fb || '',
    folderBaseName: (p) => String(p || '').split(/[\\/]/).filter(Boolean).pop() || '',
    isReducedMotion: () => true,
    MOTION: { duration: { fast: 100, base: 150 }, ease: { standard: 'ease' } },
    showPackDialog: (dialog, focus) => { dialog.hidden = false; focus?.focus?.() },
    hidePackDialog: async (dialog) => { dialog.hidden = true; return true },
    forceHidePackDialog: async (dialog) => { dialog.hidden = true; return true },
    trapPackDialog() {},
    showDialog: async (dialog) => { dialog.hidden = false; return true },
    hideDialog: async (dialog) => { dialog.hidden = true; return true },
    // 连接页、引导页、启动项配置页引用的 DOM 全局
    connectionDialogEl: doc.getElementById('connectionDialog'),
    connectionFormEl: doc.getElementById('connectionForm'),
    connectionKindTabsEl: doc.getElementById('connectionKindTabs'),
    connectionAuthTabsEl: doc.getElementById('connectionAuthTabs'),
    connectionDialogSubtitleEl: doc.getElementById('connectionDialogSubtitle'),
    connectionNameEl: doc.getElementById('connectionName'),
    connectionWslFieldsEl: doc.getElementById('connectionWslFields'),
    connectionWslDistroEl: doc.getElementById('connectionWslDistro'),
    connectionWslUserEl: doc.getElementById('connectionWslUser'),
    connectionWslHintEl: doc.getElementById('connectionWslHint'),
    connectionSshFieldsEl: doc.getElementById('connectionSshFields'),
    connectionSshImportWrapEl: doc.getElementById('connectionSshImportWrap'),
    connectionSshImportEl: doc.getElementById('connectionSshImport'),
    connectionSshImportTriggerEl: doc.getElementById('connectionSshImportTrigger'),
    connectionSshImportPanelEl: doc.getElementById('connectionSshImportPanel'),
    connectionSshImportSearchEl: doc.getElementById('connectionSshImportSearch'),
    connectionSshImportListEl: doc.getElementById('connectionSshImportList'),
    connectionSshHostEl: doc.getElementById('connectionSshHost'),
    connectionSshPortEl: doc.getElementById('connectionSshPort'),
    connectionSshUserEl: doc.getElementById('connectionSshUser'),
    connectionSshPasswordFieldEl: doc.getElementById('connectionSshPasswordField'),
    connectionSshPasswordEl: doc.getElementById('connectionSshPassword'),
    connectionSshKeyFieldsEl: doc.getElementById('connectionSshKeyFields'),
    connectionSshKeyPathEl: doc.getElementById('connectionSshKeyPath'),
    connectionSshPassphraseEl: doc.getElementById('connectionSshPassphrase'),
    connectionSshHintEl: doc.getElementById('connectionSshHint'),
    connectionErrorEl: doc.getElementById('connectionError'),
    connectionSaveEl: doc.getElementById('connectionSave'),
    connectionTestEl: doc.getElementById('connectionTest'),
    connectionProgressDialogEl: doc.getElementById('connectionProgressDialog'),
    connectionProgressTitleEl: doc.getElementById('connectionProgressTitle'),
    connectionProgressTargetEl: doc.getElementById('connectionProgressTarget'),
    connectionProgressKindEl: doc.getElementById('connectionProgressKind'),
    connectionProgressStatusEl: doc.getElementById('connectionProgressStatus'),
    connectionProgressStepsEl: doc.getElementById('connectionProgressSteps'),
    connectionProgressLogToggleEl: doc.getElementById('connectionProgressLogToggle'),
    connectionProgressLogCountEl: doc.getElementById('connectionProgressLogCount'),
    connectionProgressLogLinesEl: doc.getElementById('connectionProgressLogLines'),
    connectionProgressCopyEl: doc.getElementById('connectionProgressCopy'),
    connectionProgressBackgroundEl: doc.getElementById('connectionProgressBackground'),
    connectionProgressCancelEl: doc.getElementById('connectionProgressCancel'),
    projectDialogEl: doc.getElementById('projectDialog'),
    projectFormEl: doc.getElementById('projectForm'),
    projectDialogTitleEl: doc.getElementById('projectDialogTitle'),
    projectSubmitLabelEl: doc.getElementById('projectSubmitLabel'),
    projectNameEl: doc.getElementById('projectName'),
    projectDeviceEl: doc.getElementById('projectDevice'),
    projectDeviceTriggerEl: doc.getElementById('projectDeviceTrigger'),
    projectDevicePanelEl: doc.getElementById('projectDevicePanel'),
    projectDeviceListEl: doc.getElementById('projectDeviceList'),
    projectDeviceLabelEl: doc.getElementById('projectDeviceLabel'),
    projectDeviceIconEl: doc.getElementById('projectDeviceIcon'),
    projectDeviceStatusEl: doc.getElementById('projectDeviceStatus'),
    projectFolderEl: doc.getElementById('projectFolder'),
    projectFolderHintEl: doc.getElementById('projectFolderHint'),
    projectErrorEl: doc.getElementById('projectError'),
    projectCreateEl: doc.getElementById('projectCreate'),
    projectDevicePicked: 'local',
    profilePickDialogEl: doc.getElementById('profilePickDialog'),
    pickHomeAddDialogEl: doc.getElementById('pickHomeAddDialog'),
    remoteDeviceListEl: doc.getElementById('remoteDeviceList'),
    launchDialogEl: doc.getElementById('launchDialog'),
    launchPluginsDialogEl: doc.getElementById('launchPluginsDialog'),
    pluginLaunchEntry: null,
    pickerAwaitingConnection: '',
    // guided-launch 需要的全局变量
    launchIsolation: 'profile',
    launchIsolationSaved: 'profile',
    launchSourceMode: 'name',
    launchCopySource: null,
    launchCopyNameAuto: { profile: '', home: '' },
    launchGuideBackend: 'local',
    launchGuideConnectionId: '',
    launchBackend: 'local',
    editingLaunchId: '',
    launchProfile: 'web',
    launchWslProfiles: [],
    versionScopeState: null,
    PLUGIN_HOME_MANAGE: '__manage__',
    launchNameEl: doc.getElementById('launchName'),
    launchDshHomeEl: doc.getElementById('launchDshHome'),
    launchConnectionIdEl: doc.getElementById('launchConnectionId'),
    launchRemoteHomeEl: doc.getElementById('launchRemoteHome'),
    launchWslDistroEl: doc.getElementById('launchWslDistro'),
    launchWslHomeEl: doc.getElementById('launchWslHome'),
    launchWslUserEl: doc.getElementById('launchWslUser'),
    launchAutoLaunchEl: doc.getElementById('launchAutoLaunch'),
    launchAutoLaunchGuidedEl: doc.getElementById('launchAutoLaunchGuided'),
    launchIsolationFieldEl: doc.getElementById('launchIsolationField'),
    launchIsolationHeadEl: doc.getElementById('launchIsolationHead'),
    launchIsolationHintEl: doc.getElementById('launchIsolationHint'),
    launchCustomFieldsEl: doc.getElementById('launchCustomFields'),
    launchGuideFieldEl: doc.getElementById('launchGuideField'),
    launchGuideDeviceFieldEl: doc.getElementById('launchGuideDeviceField'),
    launchGuideDirFieldEl: doc.getElementById('launchGuideDirField'),
    launchGuideWslHomeFieldEl: doc.getElementById('launchGuideWslHomeField'),
    launchGuideWslHomeEl: doc.getElementById('launchGuideWslHome'),
    launchGuideTargetHintEl: doc.getElementById('launchGuideTargetHint'),
    launchGuideDeviceEl: doc.getElementById('launchGuideDevice'),
    launchGuideDirTriggerEl: doc.getElementById('launchGuideDirTrigger'),
    launchGuideDirPanelEl: doc.getElementById('launchGuideDirPanel'),
    launchGuideDirListEl: doc.getElementById('launchGuideDirList'),
    launchGuideDirLabelEl: doc.getElementById('launchGuideDirLabel'),
    launchGuideDirIconEl: doc.getElementById('launchGuideDirIcon'),
    launchGuideDirStatusEl: doc.getElementById('launchGuideDirStatus'),
    launchHomeCustomEl: doc.getElementById('launchHomeCustom'),
    launchProfileCustomEl: doc.getElementById('launchProfileCustom'),
    launchHomeProfileEl: doc.getElementById('launchHomeProfile'),
    launchSourceTabsEl: doc.getElementById('launchSourceTabs'),
    launchSourceCopyPanelEl: doc.getElementById('launchSourceCopyPanel'),
    launchCopyPanelEl: doc.getElementById('launchCopyPanel'),
    launchCopyListEl: doc.getElementById('launchCopyList'),
    launchCopyPickEl: doc.getElementById('launchCopyPick'),
    launchEnvironmentPickEl: doc.getElementById('launchEnvironmentPick'),
    launchEnvPickEl: doc.getElementById('launchEnvPick'),
    launchRecoverEl: doc.getElementById('launchRecover'),
    launchIsGuided: () => !context.editingLaunchId && context.launchIsolation !== 'custom',
    launchBackendIsRemote: () => (context.launchIsGuided() ? context.launchGuideBackend !== 'local' : (context.launchBackend === 'wsl' || context.launchBackend === 'ssh')),
    paintLaunchCopy() {},
    paintLaunchEnvironmentPick() {},
    paintLaunchEnvTrigger() {},
    paintLaunchHomes() {},
    setLaunchBackend(b) { context.launchBackend = b },
    applyRemotePickerToLaunchForm(conn, home) {
      context.launchBackend = conn.kind
      if (context.launchConnectionIdEl) context.launchConnectionIdEl.value = conn.id
      if (context.launchRemoteHomeEl) context.launchRemoteHomeEl.value = home
    },
    loadVersionScopeState: async () => null,
    refreshRemoteProfiles: async () => true,
    queueSetting() {},
    openProfilePicker: async () => {},
    openPluginHomesDialog() {},
    defaultCopySource: () => null,
    selectedCopy: () => null,
    packBusy: false,
  })
  context.window = context
  context.globalThis = context
  return { doc, context, appState, fetchLog, notices, preparedCalls, paneHistory }
}

const CONN_WSL = { id: 'aaaaaaaaaaaaaaaa', kind: 'wsl', name: 'Ubuntu 开发机', wslDistro: 'Ubuntu', wslUser: 'alice' }
const CONN_SSH = { id: 'bbbbbbbbbbbbbbbb', kind: 'ssh', name: '生产主机', host: '10.0.0.8', port: 22, username: 'root' }

test('实例页设备作用域栏：切换远端设备透传 x-dsh-connection、不污染本机 list，且拦截器严格遵循路由边界', async () => {
  const localEnvs = [makeEnv('local-1', '本机默认')]
  const wslEnvs = [makeEnv('wsl-1', 'Ubuntu 研究环境', { dshVersion: '0.2.3' })]
  const h = createHarness({
    connections: [CONN_WSL, CONN_SSH],
    runtime: { [CONN_WSL.id]: { status: 'online' }, [CONN_SSH.id]: { status: 'offline' } },
    fetchHandler: ({ url, headers }) => {
      const conn = headers['x-dsh-connection'] || ''
      if (url === '/api/environments') {
        return { json: { environments: conn === CONN_WSL.id ? wslEnvs : localEnvs, builtin: [], limits: { nameMax: 24 }, defaults: {} } }
      }
      if (url === '/api/state') {
        return { json: { installed: conn === CONN_WSL.id ? ['0.2.3', '0.2.2'] : ['0.2.1'] } }
      }
      return { json: { ok: true } }
    },
  })

  vm.runInContext(envPageCode, h.context, { filename: 'environments-page.js' })
  // 不破坏 wave-1 与 e2e-report-ui 的契约
  assert.match(envPageCode, /environmentState\.repaint = \(\) => paint\(\)/)

  await h.context.showPane('environments')
  await settle()

  const bar = h.doc.getElementById('environmentDeviceBar')
  assert.ok(bar, '应注入设备作用域栏 #environmentDeviceBar')
  const pills = bar.querySelectorAll('[data-env-device]')
  assert.deepEqual(pills.map((p) => p.dataset.envDevice), ['local', CONN_WSL.id, CONN_SSH.id])
  assert.ok(bar.querySelector('[data-env-add-device]'), '应包含快速「+ 添加设备」入口')
  assert.equal(h.context.environmentState.list.length, 1)
  assert.equal(h.context.environmentState.list[0].id, 'local-1')

  // 点击切换到 WSL 远端设备
  pills[1].click()
  await settle()

  const envCalls = h.fetchLog.filter((c) => c.url === '/api/environments')
  assert.equal(envCalls.at(-1).headers['x-dsh-connection'], CONN_WSL.id, '切到远端设备后 /api/environments 必须携带 x-dsh-connection')
  assert.equal(h.context.environmentState.list[0].id, 'local-1', '切到远端设备不能污染本机 environmentState.list')
  const banner = h.doc.getElementById('environmentRemoteBanner')
  assert.equal(banner.hidden, false, '选中远端设备时应展示上下文横幅')
  assert.match(banner.textContent, /Ubuntu 开发机/)
  assert.ok(h.doc.getElementById('environmentGrid').querySelector('[data-environment="wsl-1"]'), '应渲染远端实例卡片')

  // 检验 fetch 拦截器：post('/api/environments/*') / MCP / Skills / Install 透传，market / state / pick-file / remote 绝不注入
  h.fetchLog.length = 0
  await h.context.post('/api/environments/create', { name: '远端新建' })
  await h.context.fetch('/api/mcp?profile=web')
  await h.context.fetch('/api/skills')
  await h.context.fetch('/api/install', { method: 'POST', body: JSON.stringify({ version: '0.2.3' }) })
  await h.context.fetch('/api/state')
  await h.context.fetch('/api/plugin-market?scope=curated')
  await h.context.fetch('/api/packs/pick-file', { method: 'POST', body: '{}' })
  await h.context.fetch('/api/remote/overview')
  await h.context.fetch('/api/mcp', { headers: { 'x-dsh-launch-id': 'preset-1' } })

  const byUrl = (prefix) => h.fetchLog.find((c) => c.url.startsWith(prefix))
  assert.equal(byUrl('/api/environments/create').headers['x-dsh-connection'], CONN_WSL.id, '远端新建实例必须携带 x-dsh-connection')
  assert.equal(byUrl('/api/mcp?profile=web').headers['x-dsh-connection'], CONN_WSL.id)
  assert.equal(byUrl('/api/skills').headers['x-dsh-connection'], CONN_WSL.id)
  assert.equal(byUrl('/api/install').headers['x-dsh-connection'], CONN_WSL.id)
  assert.equal(byUrl('/api/state').headers['x-dsh-connection'], undefined, '/api/state 心跳不能被自动劫持')
  assert.equal(byUrl('/api/plugin-market').headers['x-dsh-connection'], undefined, '市场目录应保持本机请求')
  assert.equal(byUrl('/api/packs/pick-file').headers['x-dsh-connection'], undefined, '本机文件框路由不能透传远端')
  assert.equal(byUrl('/api/remote/overview').headers['x-dsh-connection'], undefined, '/api/remote/* 不能透传')
  assert.equal(h.fetchLog.find((c) => c.url === '/api/mcp').headers['x-dsh-connection'], undefined, '已有 x-dsh-launch-id 时不覆盖')

  // 离开实例页后拦截器自动停止注入
  await h.context.showPane('control')
  h.fetchLog.length = 0
  await h.context.fetch('/api/mcp')
  assert.equal(h.fetchLog[0].headers['x-dsh-connection'], undefined, '离开实例页后不再注入 x-dsh-connection')
})

test('启动项弹窗直接管理远端启动项：按启动项绑定的连接透传 x-dsh-connection，不依赖实例页当前设备', async () => {
  const localEnvs = [makeEnv('local-1', '本机默认')]
  const wslEnvs = [makeEnv('wsl-1', 'WSL 实例', { dshVersion: '0.2.3' })]
  const sshEnvs = [makeEnv('ssh-1', 'SSH 实例', { dshVersion: '0.2.4' })]
  const h = createHarness({
    connections: [CONN_WSL, CONN_SSH],
    runtime: { [CONN_WSL.id]: { status: 'online' }, [CONN_SSH.id]: { status: 'online' } },
    fetchHandler: ({ url, headers }) => {
      const conn = headers['x-dsh-connection'] || ''
      if (url === '/api/environments') {
        const environments = conn === CONN_SSH.id ? sshEnvs : conn === CONN_WSL.id ? wslEnvs : localEnvs
        return { json: { environments, builtin: [], limits: { nameMax: 24 }, defaults: {} } }
      }
      if (url === '/api/state') return { json: { installed: ['0.2.4'] } }
      return { json: { ok: true } }
    },
  })
  vm.runInContext(envPageCode, h.context, { filename: 'environments-page.js' })
  await h.context.environmentsUi.setConnection(CONN_WSL.id)
  await settle()

  // 模拟从首页 SSH 启动项打开「管理实例」：实例面板挂进启动项弹窗，作用域应由启动项自己的连接决定
  const dialog = h.doc.getElementById('launchPluginsDialog')
  const host = h.doc.getElementById('launchPluginsHost')
  const panel = h.doc.getElementById('environmentPanel')
  h.context.pluginLaunchEntry = { id: 'ssh-entry', name: '生产入口', backend: 'ssh', connectionId: CONN_SSH.id, profile: 'web' }
  dialog.hidden = false
  host.appendChild(panel)

  assert.equal(h.context.environmentsUi.getConnection(), CONN_WSL.id, '弹窗不能改写实例页选中的设备')
  assert.equal(h.context.environmentState.getActiveConnectionId(), CONN_SSH.id, '弹窗内作用域应取启动项绑定的 SSH 连接')

  h.fetchLog.length = 0
  await h.context.environmentState.reload()
  await settle()
  const envCall = h.fetchLog.find((c) => c.url === '/api/environments')
  assert.equal(envCall.headers['x-dsh-connection'], CONN_SSH.id, '弹窗内拉取实例列表必须带启动项连接')
  assert.equal(h.doc.getElementById('environmentGrid').querySelector('[data-environment="ssh-1"]') !== null, true)

  h.fetchLog.length = 0
  await h.context.post('/api/environments/create', { name: '弹窗直管' })
  await h.context.fetch('/api/mcp?profile=web')
  await h.context.fetch('/api/skills')
  assert.equal(h.fetchLog.find((c) => c.url === '/api/environments/create').headers['x-dsh-connection'], CONN_SSH.id)
  assert.equal(h.fetchLog.find((c) => c.url === '/api/mcp?profile=web').headers['x-dsh-connection'], CONN_SSH.id)
  assert.equal(h.fetchLog.find((c) => c.url === '/api/skills').headers['x-dsh-connection'], CONN_SSH.id)
  assert.equal(h.doc.getElementById('environmentDeviceBar').hidden, true, '启动项弹窗内不显示设备切换栏')

  // 本机启动项的弹窗仍强制本机作用域，不被实例页选中的 WSL 设备带偏
  h.context.pluginLaunchEntry = { id: 'local-entry', name: '本机入口', backend: 'local', profile: 'web' }
  assert.equal(h.context.environmentState.getActiveConnectionId(), '')
  h.fetchLog.length = 0
  await h.context.post('/api/environments/create', { name: '本机新建' })
  assert.equal(h.fetchLog.find((c) => c.url === '/api/environments/create').headers['x-dsh-connection'], undefined)

  // 关闭弹窗后回到实例页自己的设备作用域
  dialog.hidden = true
  h.context.pluginLaunchEntry = null
  assert.equal(h.context.environmentState.getActiveConnectionId(), CONN_WSL.id)
  h.fetchLog.length = 0
  await h.context.fetch('/api/mcp?profile=web')
  assert.equal(h.fetchLog[0].headers['x-dsh-connection'], undefined, '弹窗关闭后拦截器恢复原作用域')
})

test('实例页未就绪远端设备：渲染内联「连接并初始化远端环境」引导卡，并在 prepare ready 后自动刷新', async () => {
  let prepared = false
  const h = createHarness({
    connections: [CONN_SSH],
    runtime: { [CONN_SSH.id]: { status: 'offline' } },
    fetchHandler: ({ url, headers }) => {
      if (url === '/api/environments' && headers['x-dsh-connection'] === CONN_SSH.id) {
        if (!prepared) {
          return { status: 503, json: { error: '远端核心未安装', code: 'remote-not-prepared' } }
        }
        return { json: { environments: [makeEnv('ssh-1', '生产实例')], builtin: [], limits: { nameMax: 24 }, defaults: {} } }
      }
      return { json: { environments: [], builtin: [], limits: { nameMax: 24 }, defaults: {} } }
    },
  })

  vm.runInContext(envPageCode, h.context, { filename: 'environments-page.js' })
  await h.context.openEnvironmentsForConnection(CONN_SSH.id)
  await settle()

  const stateCard = h.doc.getElementById('environmentRemoteState')
  assert.equal(stateCard.hidden, false, '远端未就绪时应显示内联引导卡')
  const prepareBtn = stateCard.querySelector('[data-env-prepare-remote]')
  assert.ok(prepareBtn, '应提供一键「连接并初始化远端环境」按钮')
  assert.match(prepareBtn.textContent, /连接并初始化远端环境/)
  assert.equal(h.notices.length, 0, '不弹原始报错提示窗')

  prepareBtn.click()
  assert.deepEqual(h.preparedCalls, [CONN_SSH.id], '点击引导卡按钮应复用 startConnectionPrepare')

  // 模拟 prepare 完成推送：自动刷新远端实例并隐藏引导卡
  prepared = true
  h.context.connectionRuntime[CONN_SSH.id] = { status: 'online' }
  h.context.environmentsUi.onConnectionStateChange({ connectionId: CONN_SSH.id, status: 'ready' })
  await settle()

  assert.equal(stateCard.hidden, true, '远端就绪并拉取成功后应收起引导卡')
  assert.ok(h.doc.getElementById('environmentGrid').querySelector('[data-environment="ssh-1"]'), '自动加载出远端实例')
})

test('实例页推送到远程与拉取到本机：提交正确的 /api/remote/environments/push|pull 载荷', async () => {
  const localEnvs = [makeEnv('local-1', '本机开发环境')]
  const remoteEnvs = [makeEnv('remote-1', '远端生产环境')]
  const h = createHarness({
    connections: [CONN_WSL, CONN_SSH],
    runtime: { [CONN_WSL.id]: { status: 'online' }, [CONN_SSH.id]: { status: 'online' } },
    fetchHandler: ({ url, headers, body }) => {
      const conn = headers['x-dsh-connection'] || ''
      const isRemote = Boolean(conn && conn !== 'local')
      if (url === '/api/environments') {
        return { json: { environments: isRemote ? remoteEnvs : localEnvs, builtin: [], limits: { nameMax: 24 }, defaults: {} } }
      }
      if (url === '/api/remote/environments/push') {
        return { json: { ok: true, direction: 'push', connectionId: body.connectionId, environment: { id: 'pushed-1', name: body.name || '本机开发环境' } } }
      }
      if (url === '/api/remote/environments/pull') {
        return { json: { ok: true, direction: 'pull', connectionId: body.connectionId, environment: { id: 'pulled-1', name: body.name || '远端生产环境' } } }
      }
      return { json: { ok: true } }
    },
  })

  vm.runInContext(envPageCode, h.context, { filename: 'environments-page.js' })
  await h.context.showPane('environments')
  await settle()

  // 本机卡片菜单 -> 推送到远程
  const pushMenuBtn = h.doc.getElementById('environmentGrid').querySelector('[data-environment-push="local-1"]')
  assert.ok(pushMenuBtn, '本机实例卡片菜单应包含「推送到远程」')
  pushMenuBtn.click()
  await settle()

  const pushDlg = h.doc.getElementById('environmentPushDialog')
  assert.equal(pushDlg.hidden, false)
  pushDlg.querySelector(`[data-push-conn="${CONN_SSH.id}"]`).click()
  h.doc.getElementById('environmentPushName').value = '同步到生产'
  h.doc.getElementById('environmentPushSubmit').click()
  await settle()

  const pushCall = h.fetchLog.find((c) => c.url === '/api/remote/environments/push')
  assert.deepEqual(pushCall.body, { connectionId: CONN_SSH.id, environmentId: 'local-1', name: '同步到生产' })
  assert.equal(pushDlg.hidden, true)

  // 切到远端卡片菜单 -> 拉取到本机
  await h.context.openEnvironmentsForConnection(CONN_SSH.id)
  await settle()
  const pullMenuBtn = h.doc.getElementById('environmentGrid').querySelector('[data-environment-pull="remote-1"]')
  assert.ok(pullMenuBtn, '远端实例卡片菜单应包含「拉取到本机」')
  pullMenuBtn.click()
  await settle()

  const pullDlg = h.doc.getElementById('environmentPullDialog')
  assert.equal(pullDlg.hidden, false)
  h.doc.getElementById('environmentPullName').value = '拉回本机副本'
  h.doc.getElementById('environmentPullSubmit').click()
  await settle()

  const pullCall = h.fetchLog.find((c) => c.url === '/api/remote/environments/pull')
  assert.deepEqual(pullCall.body, { connectionId: CONN_SSH.id, environmentId: 'remote-1', name: '拉回本机副本' })
  assert.equal(pullDlg.hidden, true)
})

test('实例页远端作用域下读取本机实例（横幅「推送本机实例」与 fetchForConnection("")）：显式附带 x-dsh-connection: local 不发生作用域串台', async () => {
  const localEnvs = [makeEnv('local-only-1', '本机独有实例')]
  const sshEnvs = [makeEnv('ssh-only-1', '远端独有实例')]
  const h = createHarness({
    connections: [CONN_SSH],
    runtime: { [CONN_SSH.id]: { status: 'online' } },
    fetchHandler: ({ url, headers }) => {
      const conn = headers['x-dsh-connection'] || ''
      if (url === '/api/environments') {
        // 模拟后端 parseConnectionHeader：空值或 'local' 路由到本机，其余路由到对应连接
        const isRemote = Boolean(conn && conn !== 'local')
        return { json: { environments: isRemote ? sshEnvs : localEnvs, builtin: [], limits: { nameMax: 24 }, defaults: {} } }
      }
      if (url === '/api/state') {
        return { json: { installed: ['0.2.1'] } }
      }
      return { json: { ok: true } }
    },
  })

  vm.runInContext(envPageCode, h.context, { filename: 'environments-page.js' })
  // 模拟从「远程连接」页直接点「管理实例」进入 #pane-environments，此时 localEnvironments 尚未拉取为空
  await h.context.openEnvironmentsForConnection(CONN_SSH.id)
  await settle()

  assert.equal(h.doc.getElementById('pane-environments').classList.contains('active'), true)
  assert.equal(h.context.environmentState.list.length, 0, '尚未拉取本机列表前 environmentState.list 应为空')
  assert.ok(h.doc.getElementById('environmentGrid').querySelector('[data-environment="ssh-only-1"]'))

  // 点击远端上下文横幅上的「推送本机实例」按钮
  h.fetchLog.length = 0
  const bannerPushBtn = h.doc.getElementById('environmentRemoteBanner').querySelector('[data-env-remote-push-local]')
  assert.ok(bannerPushBtn, '远端上下文横幅应包含「推送本机实例」入口')
  bannerPushBtn.click()
  await settle()

  const bannerEnvCalls = h.fetchLog.filter((c) => c.url === '/api/environments')
  assert.equal(bannerEnvCalls.length, 1, '打开推送弹窗应补拉一次本机实例')
  assert.equal(bannerEnvCalls[0].headers['x-dsh-connection'], 'local', '远端作用域下读取本机实例必须显式附带 x-dsh-connection: local')
  assert.notEqual(bannerEnvCalls[0].headers['x-dsh-connection'], CONN_SSH.id, '绝不能被拦截器改写成远端连接 ID')
  assert.deepEqual(h.context.environmentState.list.map((e) => e.id), ['local-only-1'], 'environmentState.list 只能写入本机实例')

  const pushSelect = h.doc.getElementById('environmentPushEnvSelect')
  assert.ok(pushSelect, '推送弹窗应渲染本机实例下拉框')
  assert.deepEqual(pushSelect.options.map((o) => o.value), ['local-only-1'], '推送下拉选项必须是本机实例而非远端实例')

  // 直接调用 environmentsUi.fetchForConnection('') 同样必须显式附带 x-dsh-connection: local
  h.fetchLog.length = 0
  const fetchedLocal = await h.context.environmentsUi.fetchForConnection('')
  assert.deepEqual(fetchedLocal.map((e) => e.id), ['local-only-1'])
  const directCall = h.fetchLog.find((c) => c.url === '/api/environments')
  assert.equal(directCall.headers['x-dsh-connection'], 'local')
})

test('远程连接页控制中心：展示 /api/remote/overview 实时状态并提供「管理实例 / 管理数据 / 唤醒」一键操作', async () => {
  const jumpedEnvs = []
  const jumpedSessions = []
  const h = createHarness({
    connections: [CONN_WSL, CONN_SSH],
    runtime: { [CONN_WSL.id]: { status: 'online' }, [CONN_SSH.id]: { status: 'error', error: 'SSH auth failed' } },
    fetchHandler: ({ url }) => {
      if (url === '/api/remote/overview') {
        return {
          json: {
            ok: true,
            at: Date.now(),
            connections: [
              { id: CONN_WSL.id, name: CONN_WSL.name, kind: 'wsl', ready: true, status: 'online', runningCore: true, runningInstances: 2, counts: { environments: 4, runningInstances: 2 } },
              { id: CONN_SSH.id, name: CONN_SSH.name, kind: 'ssh', ready: false, status: 'error', runningCore: false, runningInstances: 0, coreVersion: '0.2.0', lastError: 'SSH auth failed', counts: null },
            ],
          },
        }
      }
      return { json: { ok: true } }
    },
  })
  h.context.openEnvironmentsForConnection = async (id) => { jumpedEnvs.push(id) }
  h.context.openSessionsForConnection = async (id) => { jumpedSessions.push(id) }
  h.context.currentPane = 'remote'

  vm.runInContext(connPageCode, h.context, { filename: 'connections-remote.js' })
  await h.context.loadRemoteOverview({ force: true })
  await settle()

  const listEl = h.doc.getElementById('remoteDeviceList')
  const wslCard = listEl.querySelector(`[data-remote-id="${CONN_WSL.id}"]`)
  const sshCard = listEl.querySelector(`[data-remote-id="${CONN_SSH.id}"]`)
  assert.match(wslCard.textContent, /核心运行中/)
  assert.match(wslCard.textContent, /2 个运行中/)
  assert.match(wslCard.textContent, /4 个实例/)
  assert.match(sshCard.textContent, /连接失败/)
  const sshConnectBtn = sshCard.querySelector('[data-remote-connect]')
  assert.ok(sshConnectBtn, '离线且已装核心的远端设备应提供唤醒图标按钮')
  assert.equal(sshConnectBtn.textContent.trim(), '', '设备行连接/唤醒按钮应为纯图标不带文字')
  assert.match(sshConnectBtn.getAttribute('title') || '', /唤醒/)
  assert.match(sshConnectBtn.getAttribute('aria-label') || '', /唤醒/)

  const wslEnvBtn = wslCard.querySelector('.conn-quick-actions [data-remote-manage-envs]')
  const wslSessionBtn = wslCard.querySelector('.conn-quick-actions [data-remote-manage-sessions]')
  assert.equal(wslEnvBtn.textContent.trim(), '', '管理实例快捷按钮应为纯图标不带文字')
  assert.equal(wslSessionBtn.textContent.trim(), '', '管理数据快捷按钮应为纯图标不带文字')
  assert.equal(wslEnvBtn.getAttribute('aria-label'), '管理实例')
  assert.equal(wslSessionBtn.getAttribute('aria-label'), '管理数据')

  wslEnvBtn.click()
  wslSessionBtn.click()
  assert.deepEqual(jumpedEnvs, [CONN_WSL.id])
  assert.deepEqual(jumpedSessions, [CONN_WSL.id])
})

test('会话全选仅作用于当前目录和筛选结果，已归档筛选删除时仍要求归档状态', async () => {
  const home = '/data/a'
  const sessions = [
    { home, sessionId: 'active', title: '测试' },
    { home, sessionId: 'a1', title: '测试一', archived: true },
    { home, sessionId: 'a2', title: '测试二', archived: true },
    { home, sessionId: 'keep', title: '保留', archived: true },
    { home: '/data/b', sessionId: 'other', title: '测试三', archived: true },
  ]
  const h = createHarness({ fetchHandler: ({ url }) => {
    if (url === '/api/sessions') return { homes: [{ home, label: 'A' }], sessions, workspaces: [] }
    if (url === '/api/sessions/delete-preview') return { targets: [], children: [], blocked: [], targetBytes: 0 }
    throw new Error(url)
  } })
  vm.runInContext(sessionsPageCode, h.context, { filename: 'sessions-page.js' })
  await h.context.openSessionsForConnection('local')
  const byId = (id) => h.doc.getElementById(id)
  byId('sessHomeGrid').querySelector('[data-home]').click()
  const select = byId('sessSelectAll')
  const checks = () => byId('sessListHost').querySelectorAll('.sess-check').map((el) => el.checked)
  assert.equal(select.hidden, false)
  select.click()
  assert.deepEqual(checks(), [true])
  select.click()
  assert.deepEqual(checks(), [false])

  byId('sessStatusFilter').value = 'archived'
  byId('sessStatusFilter').dispatchEvent(new FakeEvent('change'))
  assert.deepEqual(checks(), [false, false, false])
  const search = (value) => {
    byId('sessSearch').value = value
    byId('sessSearch').dispatchEvent(new FakeEvent('input'))
  }
  search('不存在')
  assert.equal(select.disabled, true)
  search('测试')
  assert.equal(byId('sessArchiveToolbar').hidden, true)
  select.click()
  assert.deepEqual(checks(), [true, true])
  assert.equal(select.textContent, '取消全选')
  byId('sessBulkDelete').click()
  await settle()
  const preview = h.fetchLog.find((c) => c.url === '/api/sessions/delete-preview')
  assert.equal(preview.body.requireArchived, true)
  assert.deepEqual(preview.body.items.map((s) => s.sessionId).sort(), ['a1', 'a2'])
  assert.ok(!h.fetchLog.some((c) => c.url === '/api/sessions/delete'))
  byId('sessDeleteCancel').click()
  search('')
  assert.deepEqual(checks(), [false, false, false])
  byId('sessTabs').querySelector('[data-sess-tab="archived"]').click()
  assert.equal(byId('sessArchiveToolbar').hidden, false)
  select.click()
  assert.deepEqual(checks(), [true, true, true])
  byId('sessTabs').querySelector('[data-sess-tab="workspaces"]').click()
  assert.equal(select.hidden, true)
})

test('数据页远端同权体验：openSessionsForConnection 筛选、远端会话可点击打开、详情头可跳转该设备实例', async () => {
  const jumpedEnvs = []
  const sshHomeKey = `ssh://${CONN_SSH.id}/${encodeURIComponent('~/.dsh')}`
  const wslHomeKey = `wsl://${CONN_WSL.wslDistro}/${encodeURIComponent('~/.dsh')}`
  const h = createHarness({
    connections: [CONN_WSL, CONN_SSH],
    runtime: { [CONN_SSH.id]: { status: 'online' } },
    fetchHandler: ({ url, body }) => {
      if (url === '/api/sessions') {
        return {
          json: {
            homes: [
              { home: 'C:\\Users\\demo\\.dsh', label: '默认目录', deviceKind: 'local', isDefault: true, sessionCount: 1, bytes: 1024, presetCount: 1 },
              { home: wslHomeKey, label: 'Ubuntu 数据', deviceKind: 'wsl', deviceName: CONN_WSL.name, connectionId: CONN_WSL.id, sessionCount: null, registered: true, presetCount: 0 },
              { home: sshHomeKey, label: '生产数据', deviceKind: 'ssh', deviceName: CONN_SSH.name, connectionId: CONN_SSH.id, connectionStatus: 'online', sessionCount: null, registered: true, presetCount: 1 },
            ],
            sessions: [],
            workspaces: [],
          },
        }
      }
      if (url.startsWith('/api/sessions/remote?')) {
        return {
          json: {
            home: { home: sshHomeKey, sessionCount: 1, activeCount: 1, archivedCount: 0, blankCount: 0, bytes: 2048 },
            workspaces: [],
            sessions: [
              {
                home: sshHomeKey,
                sessionId: 'sess-remote-001',
                title: '远端排查日志',
                source: 'ssh',
                archived: false,
                pinned: false,
                blank: false,
                isSubagent: false,
                updatedAt: Date.now(),
                createdAt: Date.now(),
                bytes: 512,
              },
            ],
          },
        }
      }
      if (url === '/api/sessions/open') {
        return { json: { ok: true, mode: 'focused', sessionId: body.sessionId, url: 'http://127.0.0.1:9999', remote: true, connectionId: CONN_SSH.id, home: body.home } }
      }
      return { json: { ok: true } }
    },
  })
  h.context.openEnvironmentsForConnection = async (id) => { jumpedEnvs.push(id) }

  vm.runInContext(sessionsPageCode, h.context, { filename: 'sessions-page.js' })
  await h.context.openSessionsForConnection(CONN_SSH.id)
  await settle()

  const filterBar = h.doc.getElementById('sessConnFilterBar')
  assert.equal(filterBar.hidden, false, '按连接筛选时应展示筛选条')
  assert.match(filterBar.textContent, /生产主机/)
  const homeCards = h.doc.getElementById('sessHomeGrid').querySelectorAll('[data-home]')
  assert.equal(homeCards.length, 1, '应仅展示所选连接对应的远端用户目录')
  assert.equal(homeCards[0].dataset.home, sshHomeKey)

  // 进入远端目录详情
  homeCards[0].click()
  await settle()

  const manageEnvsBtn = h.doc.getElementById('sessDetailManageEnvs')
  assert.equal(manageEnvsBtn.hidden, false, '远端目录详情头应展示「管理该设备实例」按钮')
  manageEnvsBtn.click()
  assert.deepEqual(jumpedEnvs, [CONN_SSH.id])

  // 远端会话的「打开实例」按钮不再禁用，点击后调用 POST /api/sessions/open
  const openBtn = h.doc.getElementById('sessListHost').querySelector('.sess-actions .sess-icon-btn')
  assert.ok(openBtn, '应渲染会话操作按钮')
  assert.equal(openBtn.disabled, false, '未归档远端会话应允许直接点击打开')
  openBtn.click()
  await settle()

  const openCall = h.fetchLog.find((c) => c.url === '/api/sessions/open')
  assert.ok(openCall, '应发送 POST /api/sessions/open')
  assert.deepEqual(openCall.body, { home: sshHomeKey, sessionId: 'sess-remote-001', archived: false })
  assert.match(h.doc.getElementById('sessNotice').textContent, /已聚焦运行中的远端实例/)
})

test('远端启动项配置（guided-launch & env-launch-config）：支持可选远端实例加载、离线降级与 environmentId 持久化', async () => {
  let sshOnline = true
  const h = createHarness({
    connections: [CONN_SSH],
    runtime: { [CONN_SSH.id]: { status: 'online' } },
    fetchHandler: ({ url, headers, body }) => {
      if (url === '/api/environments' && headers['x-dsh-connection'] === CONN_SSH.id) {
        if (!sshOnline) return { status: 503, json: { error: '连接离线', code: 'remote-offline' } }
        return { json: { environments: [makeEnv('remote-env-a', '远程开发套件', { dshVersion: '0.2.4' })] } }
      }
      if (url === '/api/launch-presets') {
        return { json: { entry: { id: body.id || 'remote-preset-1', ...body } } }
      }
      return { json: { ok: true } }
    },
  })

  vm.runInContext(guidedLaunchCode, h.context, { filename: 'guided-launch.js' })
  vm.runInContext(envLaunchConfigCode, h.context, { filename: 'env-launch-config.js' })

  // 1) guided-launch：编辑远端启动项时读取远端实例并在 POST /api/launch-presets 时补入 environmentId
  h.context.launchDialogEl.hidden = false
  h.context.editingLaunchId = 'remote-preset-1'
  h.context.launchBackend = 'ssh'
  h.context.launchConnectionIdEl.value = CONN_SSH.id
  h.context.syncLaunchRemoteEnvironment({ id: 'remote-preset-1', backend: 'ssh', connectionId: CONN_SSH.id, environmentId: 'remote-env-a' })
  await settle()

  const remoteSelect = h.doc.getElementById('launchRemoteEnvSelect')
  assert.ok(remoteSelect, '应在启动项对话框中渲染远端实例下拉')
  assert.equal(remoteSelect.value, 'remote-env-a')
  await h.context.post('/api/launch-presets', { id: 'remote-preset-1', name: '生产入口', backend: 'ssh', connectionId: CONN_SSH.id, remoteHome: '~/.dsh', profile: 'web', version: 'auto' })
  const savedGuided = h.fetchLog.find((c) => c.url === '/api/launch-presets')
  assert.equal(savedGuided.body.environmentId, 'remote-env-a', '远端启动项保存时应透传选中的 environmentId')

  // 2) env-launch-config：离线打开远端启动项，优雅降级且保留原 environmentId，再修改并保存
  sshOnline = false
  h.context.connectionRuntime[CONN_SSH.id] = { status: 'offline' }
  const remoteEntry = { id: 'remote-preset-2', name: '离线远端项', backend: 'ssh', connectionId: CONN_SSH.id, remoteHome: '~/.dsh', profile: 'web', version: 'auto', environmentId: 'kept-offline-id' }
  h.appState.launchPresets.push(remoteEntry)
  h.fetchLog.length = 0
  await h.context.openEnvLaunchConfig(remoteEntry)
  await settle()

  assert.equal(h.doc.getElementById('envLaunchConfigDialog').hidden, false)
  assert.equal(h.doc.getElementById('envLaunchRecover').hidden, true, '远端启动项不显示本机恢复按钮')
  assert.equal(h.doc.getElementById('envLaunchDshHomeEnv').disabled, true, '远端启动项禁用本机 DSH_HOME 环境变量开关')
  assert.equal(h.doc.getElementById('envLaunchEnvironment').value, 'kept-offline-id', '远端离线时必须保留原有 environmentId')

  // 在线重拉并切换为空（不指定实例），触发持久化
  sshOnline = true
  h.context.connectionRuntime[CONN_SSH.id] = { status: 'online' }
  await h.context.openEnvLaunchConfig(remoteEntry)
  await settle()
  h.doc.getElementById('envLaunchEnvironment').value = 'remote-env-a'
  h.doc.getElementById('envLaunchEnvironment').onchange()
  await settle()

  const savedConfig = h.fetchLog.find((c) => c.url === '/api/launch-presets')
  assert.ok(savedConfig, '切换远端实例后应自动保存')
  assert.equal(savedConfig.body.environmentId, 'remote-env-a')
  assert.equal(savedConfig.body.connectionId, CONN_SSH.id)

  // 再清空远端实例绑定（选回「不指定实例（按远端默认）」）
  h.fetchLog.length = 0
  h.doc.getElementById('envLaunchEnvironment').value = ''
  h.doc.getElementById('envLaunchEnvironment').onchange()
  await settle()
  const clearedConfig = h.fetchLog.find((c) => c.url === '/api/launch-presets')
  assert.ok(clearedConfig, '清空远端实例绑定也应触发保存')
  assert.equal(clearedConfig.body.environmentId, '')
})

test('多端互通的启动项配置与实例弹窗：按 fedDeviceId 走设备作用域、复用本机弹窗且不污染本机启动项', async () => {
  const FED_ID = 'fdev_0123456789ab'
  const FED_DEVICE = { deviceId: FED_ID, name: 'DESKTOP-VVK1FOG', online: true, transport: 'direct', version: '0.3.1', error: '' }
  const remoteEnvs = [
    makeEnv('env_fed_1', '对端实例一', { dshVersion: '0.3.0', targetHome: 'C:\\Users\\office\\.dsh' }),
    makeEnv('env_fed_2', '对端实例二', { dshVersion: '0.3.1', targetHome: 'C:\\Users\\office\\.other-dsh' }),
  ]
  const h = createHarness({
    connections: [],
    runtime: {},
    fetchHandler: ({ url, method, headers, body }) => {
      const conn = headers['x-dsh-connection'] || ''
      if (url === '/api/environments') {
        return { json: { environments: conn === FED_ID ? remoteEnvs : [makeEnv('local-1', '本机实例')], builtin: [], limits: { nameMax: 24 }, defaults: {} } }
      }
      if (url === '/api/launch-presets' && method === 'POST') {
        return { json: { entry: { ...body, icon: body.icon || 'terminal', name: body.name || body.id } } }
      }
      if (url === '/api/launch-presets/remove') return { json: { ok: true } }
      return { json: { ok: true } }
    },
  })
  h.context.federationLaunchDevices = () => [FED_DEVICE]
  vm.runInContext(envPageCode, h.context, { filename: 'environments-page.js' })
  vm.runInContext(envLaunchConfigCode, h.context, { filename: 'env-launch-config.js' })

  // 故意用和本机默认启动项一样的 id，验证不会被本机 state.launchPresets 的同 id 项顶替
  const fedEntry = {
    id: 'default', name: 'Office DSH', icon: 'terminal', version: '0.3.0', profile: 'web',
    environment: 'env_fed_1', dshHome: 'C:\\Users\\office\\.dsh', autoLaunch: false,
    proxyMode: 'manual', proxyUrl: 'http://127.0.0.1:7890', backend: 'local',
    fedDeviceId: FED_ID, fedDeviceName: 'DESKTOP-VVK1FOG',
  }
  h.fetchLog.length = 0
  await h.context.openEnvLaunchConfig(fedEntry)
  await settle()

  assert.equal(h.doc.getElementById('envLaunchConfigDialog').hidden, false, '对端启动项复用本机编辑启动项弹窗')
  const envCall = h.fetchLog.find((call) => call.url === '/api/environments')
  assert.equal(envCall.headers['x-dsh-connection'], FED_ID, '编辑框应带设备作用域读取对端实例列表')
  const envSelect = h.doc.getElementById('envLaunchEnvironment')
  assert.equal(envSelect.value, 'env_fed_1')
  assert.deepEqual(envSelect.options.map((option) => option.value), ['', 'env_fed_1', 'env_fed_2'], '应列出对端实例')
  assert.equal(h.doc.getElementById('envLaunchName').value, 'Office DSH', '同 id 也必须编辑对端启动项')
  assert.equal(h.doc.getElementById('envLaunchHomePick').disabled, true, '数据目录由对端决定，不可按本机目录挑')
  assert.match(h.doc.getElementById('envLaunchHomePickValue').textContent, /DESKTOP-VVK1FOG/)
  assert.match(h.doc.getElementById('envLaunchHomePickValue').textContent, /C:\\Users\\office\\\.dsh/)
  assert.equal(h.doc.getElementById('envLaunchDshHomeEnv').disabled, true, '不把对端目录写成宿主环境变量')
  assert.equal(h.doc.getElementById('envLaunchRecover').hidden, true, '不对对端启动项显示本机修复配置')
  assert.equal(h.doc.getElementById('envLaunchProxyField').hidden, false, '对端本机启动项自己的代理设置仍可编辑')
  assert.equal(h.doc.getElementById('envLaunchProxyMode').value, 'manual')
  assert.equal(h.doc.getElementById('envLaunchProxyUrl').value, 'http://127.0.0.1:7890')

  // 改名字保存：请求带 x-dsh-connection 发到对端，响应不写进本机 state.launchPresets
  h.fetchLog.length = 0
  h.doc.getElementById('envLaunchName').value = 'Office DSH 2'
  await h.context.flushEnvLaunchSave()
  await settle()
  const saveCall = h.fetchLog.find((call) => call.url === '/api/launch-presets' && call.method === 'POST')
  assert.ok(saveCall, '保存应提交到 /api/launch-presets')
  assert.equal(saveCall.headers['x-dsh-connection'], FED_ID, '保存必须落到对端设备 core')
  assert.equal(saveCall.body.id, 'default')
  assert.equal(saveCall.body.name, 'Office DSH 2')
  assert.equal(saveCall.body.environment, 'env_fed_1')
  assert.equal(saveCall.body.dshHome, 'C:\\Users\\office\\.dsh')
  assert.equal(saveCall.body.backend, undefined, '对端本机启动项不能按本机 WSL/SSH 载荷带上 backend')
  assert.equal(saveCall.body.proxyMode, 'manual')
  assert.equal(saveCall.body.proxyUrl, 'http://127.0.0.1:7890')
  assert.equal(h.appState.launchPresets.length, 1, '不能把对端启动项塞进本机列表')
  assert.equal(h.appState.launchPresets[0].id, 'default')
  assert.equal(h.appState.launchPresets[0].name, 'DSH')

  // 切到对端另一个实例：版本/环境跟着该实例走
  h.fetchLog.length = 0
  envSelect.value = 'env_fed_2'
  envSelect.onchange()
  await settle()
  const switchCall = h.fetchLog.find((call) => call.url === '/api/launch-presets' && call.method === 'POST')
  assert.ok(switchCall, '切换实例应触发保存')
  assert.equal(switchCall.headers['x-dsh-connection'], FED_ID)
  assert.equal(switchCall.body.environment, 'env_fed_2')
  assert.equal(switchCall.body.version, '0.3.1')

  // 删除对端启动项：删除请求也带作用域，且不动本机启动项
  const removable = {
    ...fedEntry, id: 'abcdefabcdefabce', name: '待删除对端项', environment: 'env_fed_1', version: '0.3.0',
  }
  await h.context.openEnvLaunchConfig(removable)
  await settle()
  h.fetchLog.length = 0
  await h.doc.getElementById('envLaunchDelete').onclick()
  await settle()
  const removeCall = h.fetchLog.find((call) => call.url === '/api/launch-presets/remove')
  assert.ok(removeCall, '应提交删除请求')
  assert.equal(removeCall.headers['x-dsh-connection'], FED_ID)
  assert.deepEqual(removeCall.body, { id: 'abcdefabcdefabce' })
  assert.equal(h.appState.launchPresets.some((item) => item.id === 'abcdefabcdefabce'), false, '不能在本机启动项里留下幽灵项')

  // 从首页点对端启动项的「管理实例」：实例弹窗作用域取 fedDeviceId，内部请求自动透传
  const dialog = h.doc.getElementById('launchPluginsDialog')
  const host = h.doc.getElementById('launchPluginsHost')
  const panel = h.doc.getElementById('environmentPanel')
  h.context.pluginLaunchEntry = { ...fedEntry, id: 'abcdefabcdefabcd', environment: 'env_fed_1' }
  dialog.hidden = false
  host.appendChild(panel)
  assert.equal(h.context.environmentState.getActiveConnectionId(), FED_ID, '实例弹窗作用域应取所属互通设备')
  h.fetchLog.length = 0
  await h.context.environmentState.reload()
  await settle()
  const hostedEnvCall = h.fetchLog.find((call) => call.url === '/api/environments')
  assert.equal(hostedEnvCall.headers['x-dsh-connection'], FED_ID, '弹窗内拉取实例列表必须带对端设备作用域')
  assert.ok(h.doc.getElementById('environmentGrid').querySelector('[data-environment="env_fed_1"]'), '应渲染对端实例卡片')
  h.fetchLog.length = 0
  await h.context.post('/api/environments/plugins/toggle', { id: 'env_fed_1', name: 'demo-plugin', enabled: false })
  assert.equal(h.fetchLog.find((call) => call.url === '/api/environments/plugins/toggle').headers['x-dsh-connection'], FED_ID, '弹窗内管理动作应透传到对端设备')
  dialog.hidden = true
  h.context.pluginLaunchEntry = null
})

test('数据页目录卡片三点菜单：同内容重载不重建 DOM、展开保持，数据变化保留展开，Esc 与点外关闭', async () => {
  let homeLabel = '默认目录'
  const h = createHarness({
    fetchHandler: ({ url }) => {
      if (url === '/api/sessions') {
        return {
          json: {
            homes: [{
              home: 'C:\\Users\\demo\\.dsh', label: homeLabel, deviceKind: 'local', isDefault: true,
              sessionCount: 1, bytes: 1024, presetCount: 0,
            }],
            sessions: [],
            workspaces: [],
          },
        }
      }
      return { json: { ok: true } }
    },
  })
  vm.runInContext(sessionsPageCode, h.context, { filename: 'sessions-page.js' })
  await h.context.sessionsUi.load()
  await settle()
  const grid = h.doc.getElementById('sessHomeGrid')
  const details = grid.querySelector('details.profile-menu')
  assert.ok(details, '目录卡片带三点菜单')
  details.open = true

  // 模拟 SSE 触发的同内容重载：不重写卡片 DOM，菜单保持展开（修复闪现消失）
  await h.context.sessionsUi.load()
  await settle()
  assert.equal(grid.querySelector('details.profile-menu'), details, '同内容重载不替换卡片 DOM')
  assert.equal(details.open, true, '菜单保持展开不消失')

  // 数据变化时正常重绘，但保留当前展开的菜单
  homeLabel = '默认目录 2'
  await h.context.sessionsUi.load()
  await settle()
  const nextDetails = grid.querySelector('details.profile-menu')
  assert.notEqual(nextDetails, details, '内容变化正常重绘')
  assert.equal(nextDetails.open, true, '重绘保留已展开的菜单')

  // Esc 收起
  h.doc.dispatchEvent(new FakeEvent('keydown', { key: 'Escape', bubbles: true }))
  assert.equal(nextDetails.open, false, 'Esc 收起菜单')

  // 重新打开后点击菜单外部收起
  nextDetails.open = true
  const outside = h.doc.getElementById('sessRefresh')
  outside.dispatchEvent(new FakeEvent('pointerdown', { bubbles: true }))
  assert.equal(nextDetails.open, false, '点击菜单外收起')
})

test('远程设备卡片：多端互通设备只展示远端日志（加载/空/错误/刷新），不再渲染启动项列表', async () => {
  let logsReply = { lines: ['boot ok', 'ready'] }
  let logsFail = false
  const peer = {
    deviceId: 'fdev_0123456789ab', name: 'office', online: true, transport: 'direct', version: '0.3.1',
    launches: [{ id: 'l1', name: 'DSH-X' }, { id: 'l2', name: 'test' }],
    counts: { instances: 0, launches: 2 },
  }
  const h = createHarness({
    fetchHandler: ({ url }) => {
      if (url === '/api/federation/identity') return { json: { hasIdentity: true, account: { login: 'demo' }, unlocked: true, deviceId: 'fdev_aaaaaaaaaaaa', deviceName: 'local' } }
      if (url === '/api/federation/state') return { json: { enabled: true, devices: [peer] } }
      if (url.startsWith('/api/federation/devices/fdev_0123456789ab/logs')) {
        if (logsFail) return { status: 500, json: { error: '对端离线' } }
        return { json: logsReply }
      }
      return { json: { ok: true } }
    },
  })
  h.context.dispatchEvent = () => {}
  vm.runInContext(federationCode, h.context, { filename: 'federation.js' })
  h.context.federationUi.onViewChange('remote', 'devices')
  await settle()
  const peerList = h.doc.getElementById('fedPeerList')
  const card = peerList.querySelector('.fed-peer-card')
  assert.ok(card, '应渲染多端互通设备卡片')
  assert.doesNotMatch(card.innerHTML, /ra-device-launch|fed-peer-launches|data-fed-action/, '卡片不再渲染远端启动项列表与打开/启动/停止/编辑动作')
  assert.match(card.textContent, /office/, '保留设备名称等设备信息')
  assert.match(card.textContent, /在线/, '保留在线状态')
  assert.doesNotMatch(federationCode, /remoteDeviceBar|renderDeviceBar|data-remote-filter|data-remote-pill-add/, '远程页不再渲染顶部设备筛选 chips')
  assert.equal(h.doc.getElementById('remoteDevicesPanel').classList.contains('has-fed-peers'), true, '存在互通设备时隐藏手填连接空态')

  // 展开卡片：加载远端日志
  card.querySelector('.remote-device-hit').click()
  await settle()
  const logsCard = peerList.querySelector('.fed-peer-card')
  const body = logsCard.querySelector('.fed-peer-logs-body')
  assert.ok(body, '展开后有远端日志面板')
  assert.equal(logsCard.querySelector('.fed-peer-logs').dataset.fedLogs, 'fdev_0123456789ab', '日志面板绑定当前设备')
  assert.match(body.textContent, /boot ok[\s\S]*ready/, '展示远端日志内容')
  assert.equal(logsCard.querySelector('[data-fed-logs-refresh]').disabled, false, '加载完成后刷新按钮可用')

  // 空日志
  logsReply = { lines: [] }
  logsCard.querySelector('[data-fed-logs-refresh]').click()
  await settle()
  assert.equal(peerList.querySelector('.fed-peer-logs-body').textContent, '还没有日志')

  // 错误状态 + 刷新
  logsFail = true
  peerList.querySelector('[data-fed-logs-refresh]').click()
  await settle()
  assert.match(peerList.querySelector('.fed-peer-logs-body').textContent, /加载日志失败：对端离线/)
  logsFail = false
  logsReply = { lines: ['恢复后的日志'] }
  peerList.querySelector('[data-fed-logs-refresh]').click()
  await settle()
  assert.match(peerList.querySelector('.fed-peer-logs-body').textContent, /恢复后的日志/)
})
