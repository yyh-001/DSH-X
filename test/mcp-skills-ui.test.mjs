import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const html = read('../src/public/index.html')
const css = read('../src/public/launcher.css')
const mcpSkillsJs = read('../src/public/mcp-skills-page.js')
const envPageJs = read('../src/public/environments-page.js')
const uiHelpersJs = read('../src/public/ui-helpers.js')

function createMiniDom() {
  const byIdMap = new Map()

  class MiniClassList {
    constructor(el) { this.el = el; this.set = new Set() }
    syncFromString(str) {
      this.set = new Set(String(str || '').split(/\s+/).filter(Boolean))
    }
    add(...names) { for (const n of names) if (n) this.set.add(n) }
    remove(...names) { for (const n of names) this.set.delete(n) }
    contains(name) { return this.set.has(name) }
    toggle(name, force) {
      const next = force === undefined ? !this.set.has(name) : Boolean(force)
      if (next) this.set.add(name)
      else this.set.delete(name)
      return next
    }
    toString() { return [...this.set].join(' ') }
  }

  class MiniElement {
    constructor(tagName = 'div', id = '') {
      this.tagName = String(tagName).toUpperCase()
      this.id = id
      this.parentElement = null
      this.children = []
      this.dataset = {}
      this.attributes = {}
      this.style = { setProperty() {}, removeProperty() {} }
      this.classList = new MiniClassList(this)
      this.listeners = new Map()
      this.hidden = false
      this.disabled = false
      this.checked = false
      this.open = false
      this.value = ''
      this.title = ''
      this.href = ''
      this.tabIndex = -1
      this.scrollTop = 0
      this._textContent = ''
      this._innerHTML = ''
      if (id) byIdMap.set(id, this)
    }
    get className() { return this.classList.toString() }
    set className(v) { this.classList.syncFromString(v) }
    get textContent() {
      if (this.children.length) return this.children.map((c) => c.textContent).join('')
      return this._textContent
    }
    set textContent(v) {
      this.children = []
      this._innerHTML = ''
      this._textContent = v == null ? '' : String(v)
    }
    get innerHTML() { return this._innerHTML }
    set innerHTML(v) {
      this._innerHTML = String(v ?? '')
      this.children = []
      this._textContent = ''
    }
    setAttribute(name, val) {
      this.attributes[name] = String(val)
      if (name === 'id') { this.id = String(val); byIdMap.set(this.id, this) }
      if (name === 'class') this.className = String(val)
      if (name.startsWith('data-')) {
        const camel = name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())
        this.dataset[camel] = String(val)
      }
    }
    getAttribute(name) { return this.attributes[name] ?? null }
    removeAttribute(name) { delete this.attributes[name] }
    append(...nodes) {
      for (const node of nodes) {
        if (node == null) continue
        if (typeof node === 'string') {
          this._textContent += node
        } else {
          if (node.parentElement) {
            node.parentElement.children = node.parentElement.children.filter((c) => c !== node)
          }
          node.parentElement = this
          this.children.push(node)
        }
      }
    }
    replaceChildren(...nodes) {
      this.children = []
      this._textContent = ''
      this.append(...nodes)
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, [])
      this.listeners.get(type).push(fn)
    }
    dispatch(type, event = {}) {
      const evt = {
        type,
        target: this,
        defaultPrevented: false,
        propagationStopped: false,
        preventDefault() { this.defaultPrevented = true },
        stopPropagation() { this.propagationStopped = true },
        ...event,
      }
      let cur = this
      while (cur) {
        const direct = cur[`on${type}`]
        if (typeof direct === 'function') direct.call(cur, evt)
        for (const fn of cur.listeners.get(type) || []) fn.call(cur, evt)
        if (evt.propagationStopped) break
        cur = cur.parentElement
      }
      return evt
    }
    matches(selector) {
      const parts = selector.split(',').map((s) => s.trim()).filter(Boolean)
      return parts.some((sel) => {
        if (sel.startsWith('.')) return this.classList.contains(sel.slice(1))
        if (sel.startsWith('#')) return this.id === sel.slice(1)
        const attrMatch = sel.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/)
        if (attrMatch) {
          const [, attr, expected] = attrMatch
          const camel = attr.startsWith('data-') ? attr.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase()) : null
          const val = (camel && camel in this.dataset) ? this.dataset[camel] : this.attributes[attr]
          return expected === undefined ? val !== undefined : val === expected
        }
        return this.tagName === sel.toUpperCase()
      })
    }
    closest(selector) {
      let cur = this
      while (cur) {
        if (cur.matches(selector)) return cur
        cur = cur.parentElement
      }
      return null
    }
    querySelectorAll(selector) {
      const out = []
      const walk = (node) => {
        for (const child of node.children) {
          if (child.matches(selector)) out.push(child)
          walk(child)
        }
      }
      walk(this)
      return out
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null }
    getBoundingClientRect() { return { height: 40, width: 200 } }
    focus() {}
    scrollTo() {}
  }

  const document = {
    documentElement: { lang: 'zh-CN' },
    activeElement: null,
    createElement: (tag) => new MiniElement(tag),
    getElementById: (id) => byIdMap.get(id) || new MiniElement('div', id),
    querySelectorAll: () => [],
  }

  const ensure = (id, tag = 'div') => byIdMap.get(id) || new MiniElement(tag, id)

  return { document, MiniElement, ensure, byIdMap }
}

function createMcpSkillsHarness({ getHandler, postHandler } = {}) {
  const { document, ensure } = createMiniDom()
  const dialogStates = new Map()
  const modalState = { opened: 0, closed: 0, seq: 0 }

  // 预建 mcpDialog 及内部控件
  const mcpDialog = ensure('mcpDialog', 'div')
  mcpDialog.hidden = true
  const mcpModes = ensure('mcpDialogModes', 'div')
  const modeFormBtn = document.createElement('button')
  modeFormBtn.dataset.mcpMode = 'form'
  const modeRawBtn = document.createElement('button')
  modeRawBtn.dataset.mcpMode = 'raw'
  mcpModes.append(modeFormBtn, modeRawBtn)

  const stdioRow = document.createElement('label')
  stdioRow.dataset.mcpRow = 'stdio'
  const httpRow = document.createElement('label')
  httpRow.dataset.mcpRow = 'http'
  mcpDialog.append(mcpModes, stdioRow, httpRow)

  const mcpAdvanced = ensure('mcpAdvanced', 'details')
  const mcpAdvSummary = document.createElement('summary')
  mcpAdvanced.append(mcpAdvSummary)

  // 预建 mcpSubtabs
  const mcpSubtabs = ensure('mcpSubtabs', 'div')
  for (const key of ['installed', 'curated', 'market']) {
    const b = document.createElement('button')
    b.dataset.mcpSubtab = key
    mcpSubtabs.append(b)
  }
  const skillSubtabs = ensure('skillSubtabs', 'div')
  for (const key of ['installed', 'curated', 'market']) {
    const b = document.createElement('button')
    b.dataset.skillSubtab = key
    skillSubtabs.append(b)
  }

  // 预建 toolDetailDialog 与全部节点
  const toolDetailDialog = ensure('toolDetailDialog', 'div')
  toolDetailDialog.hidden = true
  for (const id of [
    'toolDetailIcon', 'toolDetailTitle', 'toolDetailVersion', 'toolDetailBadges', 'toolDetailSub',
    'toolDetailExternal', 'toolDetailDesc', 'toolDetailMeta', 'toolDetailProbeSection',
    'toolDetailHighlights', 'toolDetailConfigHints', 'toolDetailYamlBox', 'toolDetailYamlContent',
    'toolDetailDocSection', 'toolDetailDocTitle', 'toolDetailDocStatus', 'toolDetailDocContent',
    'toolDetailError', 'toolDetailFooter', 'toolDetailClose', 'toolDetailCancel',
  ]) {
    ensure(id, id === 'toolDetailExternal' ? 'a' : id === 'toolDetailYamlBox' ? 'details' : 'div')
  }

  const toolDetailModal = {
    el: toolDetailDialog,
    nextSeq: () => ++modalState.seq,
    isCurrent: (seq) => seq === modalState.seq && !toolDetailDialog.hidden,
    open: () => { modalState.opened += 1; toolDetailDialog.hidden = false },
    close: () => { modalState.seq += 1; modalState.closed += 1; toolDetailDialog.hidden = true },
    closeAsync: async () => { modalState.seq += 1; modalState.closed += 1; toolDetailDialog.hidden = true },
    reset: () => {
      for (const id of [
        'toolDetailIcon', 'toolDetailTitle', 'toolDetailVersion', 'toolDetailBadges', 'toolDetailSub',
        'toolDetailDesc', 'toolDetailMeta', 'toolDetailProbeSection', 'toolDetailHighlights',
        'toolDetailConfigHints', 'toolDetailYamlContent', 'toolDetailDocContent', 'toolDetailError', 'toolDetailFooter',
      ]) {
        const el = document.getElementById(id)
        el.textContent = ''
      }
      document.getElementById('toolDetailYamlBox').hidden = true
      document.getElementById('toolDetailDocSection').hidden = true
      document.getElementById('toolDetailError').hidden = true
    },
  }

  const calls = { get: [], post: [] }
  const paneLoaders = {}
  const ctx = vm.createContext({
    document,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (fn) => fn(),
    t: (text, vars) => {
      if (!vars) return text
      return String(text).replace(/\{([A-Za-z0-9_]+)\}/g, (_, k) => (k in vars ? String(vars[k]) : `{${k}}`))
    },
    escapeHtml: (s) => String(s ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;'),
    safeExternalHref: (url) => (/^https?:\/\//i.test(String(url || '').trim()) ? String(url).trim() : ''),
    safeIconUrl: (url) => (/^https?:\/\//i.test(String(url || '').trim()) ? String(url).trim() : ''),
    isAvatarIconUrl: () => false,
    toneForCardName: () => 'blue',
    animateSubPane: () => {},
    isReducedMotion: () => true,
    MOTION: { duration: { fast: 0, disclosure: 0 }, ease: { standard: 'linear', decelerate: 'linear' } },
    syncUiSelect: () => {},
    showDialog: (d) => { d.hidden = false; dialogStates.set(d.id, true); return Promise.resolve(true) },
    hideDialog: (d) => { d.hidden = true; dialogStates.set(d.id, false); return Promise.resolve(true) },
    trapPackDialog: () => {},
    appConfirm: async () => true,
    notify: () => {},
    paneLoaders,
    marketLoadingHtml: (txt) => `<div>${txt}</div>`,
    toolDetailModal,
    getJson: async (url, opts) => {
      calls.get.push({ url, opts })
      if (getHandler) return getHandler(url, opts)
      return {}
    },
    post: async (url, body, opts) => {
      calls.post.push({ url, body, opts })
      if (postHandler) return postHandler(url, body, opts)
      return { servers: [] }
    },
  })
  ctx.globalThis = ctx
  vm.runInContext(mcpSkillsJs, ctx, { filename: 'mcp-skills-page.js' })
  return { ctx, document, ensure, calls, paneLoaders, modalState, mcpDialog, modeFormBtn, modeRawBtn }
}

test('MCP 卡片布局与右下角状态点：次要标签下沉独立折行行、5 态状态点、编辑按钮永不置灰、控件 click 不穿透详情弹窗', async () => {
  const servers = [
    {
      id: 'firecrawl-top',
      serverName: 'firecrawl',
      transport: 'streamable-http',
      url: 'https://mcp.firecrawl.dev/v2/mcp',
      source: 'profile',
      inserted: false,
      editable: false,
      opaque: '使用了 !!js 表达式',
      disabled: false,
      broken: false,
    },
    { id: 'ctx7', serverName: 'context7', transport: 'stdio', command: 'npx', args: ['-y', '@upstash/context7-mcp'] },
    { id: 'broken-one', serverName: 'broken-mcp', transport: 'stdio', broken: true, error: '语法错误' },
    { id: 'disabled-one', serverName: 'off-mcp', transport: 'stdio', command: 'node', disabled: true },
    { id: 'err-one', serverName: 'fail-mcp', transport: 'stdio', command: 'node' },
  ]

  const h = createMcpSkillsHarness({
    getHandler: async (url) => {
      if (url.startsWith('/api/mcp?')) return { servers }
      if (url === '/api/mcp') {
        return {
          servers,
          probeResults: {
            ctx7: { id: 'ctx7', serverName: 'context7', ok: true, ms: 42, tools: ['resolve-library-id', 'get-library-docs'] },
            'err-one': { id: 'err-one', serverName: 'fail-mcp', ok: false, stage: 'connect', detail: 'ECONNREFUSED' },
          },
        }
      }
      if (url.startsWith('/api/mcp/detail')) {
        return {
          ok: true,
          server: servers[0],
          patchPath: '~/.dsh/profiles/web/cordis.patch.yml',
          rawYaml: 'id: firecrawl-top\nurl: https://mcp.firecrawl.dev/v2/mcp\n',
        }
      }
      return {}
    },
  })

  await h.paneLoaders.mcp()
  const listEl = h.document.getElementById('mcpList')
  assert.equal(listEl.children.length, 5)

  const [firecrawlCard, readyCard, brokenCard, disabledCard, errCard] = listEl.children

  // 1) 状态点位于 .mcp-icon-wrap 内且 5 态映射准确（ready / error / disabled / unknown）
  const dotStatus = (card) => card.querySelector('.mcp-icon-wrap')?.querySelector('.mcp-status-dot')?.dataset.mcpStatus
  assert.equal(dotStatus(firecrawlCard), 'unknown')
  assert.equal(dotStatus(readyCard), 'ready')
  assert.equal(dotStatus(brokenCard), 'error')
  assert.equal(dotStatus(disabledCard), 'disabled')
  assert.equal(dotStatus(errCard), 'error')

  // 2) firecrawl 头部副行只放主传输标签（HTTP），次要状态标签下沉至 .mcp-card-badges
  const subText = firecrawlCard.querySelector('.plugin-installed-sub').textContent
  assert.equal(subText, 'HTTP')
  const badgesRow = firecrawlCard.querySelector('.mcp-card-badges')
  assert.ok(badgesRow, '应存在独立的 .mcp-card-badges 折行行')
  assert.match(badgesRow.textContent, /配置文件/)
  assert.match(badgesRow.textContent, /未生效（顶层）/)
  assert.match(badgesRow.textContent, /无法表单编辑/)

  // 3) editable === false 时编辑铅笔按钮不再禁用，且点击不触发详情弹窗
  const actionButtons = firecrawlCard.querySelector('.plugin-installed-actions').querySelectorAll('button')
  const editBtn = actionButtons[0]
  assert.equal(editBtn.disabled, false, 'editable === false 的条目铅笔编辑按钮必须可点击')
  editBtn.dispatch('click')
  assert.equal(h.modalState.opened, 0, '点击铅笔编辑按钮不应穿透触发详情弹窗')
  assert.equal(h.mcpDialog.hidden, false, '点击铅笔按钮应打开 #mcpDialog')
  assert.equal(h.document.getElementById('mcpDialogModes').hidden, false, '应展示表单/原始 YAML 切换栏')
  assert.match(h.document.getElementById('mcpDialogBanner').textContent, /顶层|原始 YAML/)
  assert.equal(h.document.getElementById('mcpRawPane').hidden, false, 'opaque 条目默认切到原始 YAML 编辑模式防误丢配置')
})

test('DSH 0.3.0 MCP 管理器来源：卡片标注管理器，上层配置不可删除的条目禁用删除', async () => {
  const managerServer = {
    id: 'mcp-manager:mcp-manager:github',
    serverName: 'github',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-github'],
    source: 'manager',
    inserted: true,
    editable: true,
    toggleable: true,
    removable: false,
  }
  const managerRow = {
    id: 'mcp-server-docs',
    serverName: 'docs',
    transport: 'streamable-http',
    url: 'https://mcp.example.com/mcp',
    source: 'manager',
    inserted: true,
    editable: true,
    toggleable: true,
    removable: true,
  }
  const h = createMcpSkillsHarness({
    getHandler: async (url) => {
      if (url === '/api/mcp' || url.startsWith('/api/mcp?')) return { servers: [managerServer, managerRow] }
      return {}
    },
  })
  await h.paneLoaders.mcp()
  const [lockedCard, removableCard] = h.document.getElementById('mcpList').children
  assert.match(lockedCard.textContent, /MCP 管理器/)
  const lockedRemove = lockedCard.querySelector('.card-danger-btn')
  assert.equal(lockedRemove.disabled, true, '上层配置的 MCP 不能从 DSH-X 删除')
  assert.match(lockedRemove.title, /上层配置/)
  assert.equal(removableCard.querySelector('.card-danger-btn').disabled, false, 'DSH 自己可定位的条目仍可删除')
})

test('MCP 编辑弹窗双模式：原始 YAML 保存走 /api/mcp/save-raw，表单保存走 /api/mcp/save 并带 forceReplace + adoptToInsert', async () => {
  const opaqueTopServer = {
    id: 'firecrawl-top',
    serverName: 'firecrawl',
    transport: 'streamable-http',
    url: 'https://mcp.firecrawl.dev/v2/mcp',
    source: 'profile',
    inserted: false,
    editable: false,
    opaque: '含 !!js 表达式',
  }

  const h = createMcpSkillsHarness({
    getHandler: async (url) => {
      if (url === '/api/mcp') return { servers: [opaqueTopServer] }
      if (url.startsWith('/api/mcp/detail')) {
        return {
          ok: true,
          server: opaqueTopServer,
          patchPath: 'C:/fake/cordis.patch.yml',
          rawYaml: 'id: firecrawl-top\nserverName: firecrawl\nurl: https://mcp.firecrawl.dev/v2/mcp\n',
        }
      }
      return {}
    },
    postHandler: async (url) => {
      if (url === '/api/mcp/save-raw' || url === '/api/mcp/save') {
        return { servers: [{ ...opaqueTopServer, inserted: true, editable: true, opaque: '' }] }
      }
      return {}
    },
  })

  await h.paneLoaders.mcp()
  const card = h.document.getElementById('mcpList').children[0]
  const editBtn = card.querySelector('.plugin-installed-actions').querySelectorAll('button')[0]

  // 路径 A：原始 YAML 编辑保存
  editBtn.dispatch('click')
  await new Promise((r) => setImmediate(r))
  assert.match(h.document.getElementById('mcpRawYaml').value, /firecrawl-top/)
  h.document.getElementById('mcpRawYaml').value = 'id: firecrawl-top\nserverName: firecrawl\nurl: https://mcp.firecrawl.dev/v3/mcp\n'
  await h.document.getElementById('mcpSave').onclick()
  const rawCall = h.calls.post.find((c) => c.url === '/api/mcp/save-raw')
  assert.ok(rawCall, '原始 YAML 模式应提交 POST /api/mcp/save-raw')
  assert.equal(rawCall.body.id, 'firecrawl-top')
  assert.equal(rawCall.body.serverName, 'firecrawl')
  assert.match(rawCall.body.rawYaml, /v3\/mcp/)

  // 路径 B：切换回「表单编辑（转为托管）」并保存
  editBtn.dispatch('click')
  await new Promise((r) => setImmediate(r))
  h.modeFormBtn.dispatch('click')
  assert.equal(h.document.getElementById('mcpFormPane').hidden, false)
  assert.equal(h.document.getElementById('mcpRawPane').hidden, true)
  await h.document.getElementById('mcpSave').onclick()
  const formCall = h.calls.post.find((c) => c.url === '/api/mcp/save')
  assert.ok(formCall, '表单模式应提交 POST /api/mcp/save')
  assert.equal(formCall.body.forceReplace, true, 'opaque 条目表单覆盖需携带 forceReplace: true')
  assert.equal(formCall.body.adoptToInsert, true, '顶层条目表单迁移需携带 adoptToInsert: true')
})

test('MCP 精选分类分组渲染 + 点击卡片打开详情弹窗 + 单台「立即探测」实时更新圆点与工具列表', async () => {
  const installed = {
    id: 'ctx7',
    serverName: 'context7',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@upstash/context7-mcp'],
  }
  const curatedResp = {
    categories: [
      { id: 'dev-docs', zh: '开发与文档', en: 'Dev & Docs', icon: 'lucide-code-xml', tone: 'blue' },
      { id: 'search-web', zh: '搜索与网页抓取', en: 'Search & Web', icon: 'lucide-globe', tone: 'cyan' },
    ],
    items: [
      {
        id: 'context7',
        name: 'context7',
        displayName: 'Context7',
        category: 'dev-docs',
        badge: '免配置',
        stars: '24.5k',
        summary: '拉取最新版开发文档',
        description: '完整介绍：实时获取任意开源库最新版本文档。',
        repo: 'https://github.com/upstash/context7',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@upstash/context7-mcp'],
        toolsPreview: ['resolve-library-id', 'get-library-docs'],
      },
      {
        id: 'firecrawl',
        name: 'firecrawl',
        displayName: 'Firecrawl',
        category: 'search-web',
        badge: '推荐',
        stars: '18k',
        summary: '网页抓取与结构化提取',
        description: '完整介绍：将任意网站转为干净 Markdown。',
        repo: 'https://github.com/mendableai/firecrawl-mcp-server',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', 'firecrawl-mcp'],
        env: [{ key: 'FIRECRAWL_API_KEY', label: 'Firecrawl API 密钥', required: true, placeholder: 'fc-xxx' }],
        toolsPreview: ['firecrawl_scrape', 'firecrawl_crawl'],
      },
    ],
  }

  let probeResolve
  const h = createMcpSkillsHarness({
    getHandler: async (url) => {
      if (url === '/api/mcp') return { servers: [installed] }
      if (url.startsWith('/api/mcp-market')) return curatedResp
      if (url.startsWith('/api/mcp/detail')) {
        return {
          ok: true,
          server: installed,
          patchPath: '~/.dsh/profiles/web/cordis.patch.yml',
          rawYaml: '- insert:\n    id: ctx7\n',
          curatedMeta: curatedResp.items[0],
        }
      }
      return {}
    },
    postHandler: async (url) => {
      if (url === '/api/mcp/probe') {
        return await new Promise((resolve) => { probeResolve = resolve })
      }
      return { servers: [installed] }
    },
  })

  await h.paneLoaders.mcp()

  // 1) 切到 MCP 精选签：应按 categories 分组渲染
  const curatedTab = h.document.getElementById('mcpSubtabs').querySelectorAll('button')[1]
  curatedTab.dispatch('click')
  await new Promise((r) => setImmediate(r))
  const marketList = h.document.getElementById('mcpMarketList')
  const groupTitles = marketList.querySelectorAll('.plugin-market-group-title')
  assert.equal(groupTitles.length, 2, '应按 backend categories 渲染 2 个分组')
  assert.match(groupTitles[0].textContent, /开发与文档/)
  assert.match(groupTitles[1].textContent, /搜索与网页抓取/)

  // 2) 点击需要配置 env 的 Firecrawl 安装按钮 -> 打开预填 #mcpDialog 并展示 #mcpPresetHints
  const firecrawlMarketCard = marketList.children[1].querySelector('.plugin-market-card')
  const installBtn = firecrawlMarketCard.querySelector('.plugin-market-install')
  installBtn.dispatch('click')
  assert.equal(h.mcpDialog.hidden, false)
  assert.equal(h.document.getElementById('mcpPresetHints').hidden, false, '应显示结构化环境变量提示区')
  assert.match(h.document.getElementById('mcpPresetHints').textContent, /FIRECRAWL_API_KEY/)
  h.mcpDialog.hidden = true

  // 3) 切回已安装签并点击卡片主体 -> 打开详情弹窗 -> 点「立即探测」实时切换 probing -> ready
  const installedTab = h.document.getElementById('mcpSubtabs').querySelectorAll('button')[0]
  installedTab.dispatch('click')
  const installedCard = h.document.getElementById('mcpList').children[0]
  installedCard.dispatch('click')
  await new Promise((r) => setImmediate(r))
  assert.equal(h.modalState.opened, 1, '点击 MCP 卡片应打开统一详情弹窗')
  assert.match(h.document.getElementById('toolDetailYamlContent').textContent, /id: ctx7/)
  assert.match(h.document.getElementById('toolDetailHighlights').textContent, /resolve-library-id/)

  const probeBtn = h.document.getElementById('toolDetailProbeSection').querySelector('.tool-detail-probe-btn')
  assert.ok(probeBtn, 'MCP 详情弹窗应包含单台「立即探测」按钮')
  const probePromise = probeBtn.onclick()
  // 探测进行中：列表卡片圆点与弹窗圆点均应立即切换为 probing（琥珀脉冲）
  const listDotWhileProbing = h.document.getElementById('mcpList').children[0].querySelector('.mcp-status-dot')
  assert.equal(listDotWhileProbing.dataset.mcpStatus, 'probing')
  probeResolve({ results: [{ id: 'ctx7', serverName: 'context7', ok: true, ms: 38, tools: ['resolve-library-id', 'get-library-docs'] }] })
  await probePromise

  const probeCall = h.calls.post.find((c) => c.url === '/api/mcp/probe')
  assert.deepEqual([...probeCall.body.serverNames], ['context7'])
  const listDotAfterProbe = h.document.getElementById('mcpList').children[0].querySelector('.mcp-status-dot')
  assert.equal(listDotAfterProbe.dataset.mcpStatus, 'ready', '单台探测成功后应实时将圆点更新为 ready')
  assert.match(h.document.getElementById('toolDetailProbeSection').textContent, /38ms/)
  assert.match(h.document.getElementById('toolDetailProbeSection').textContent, /get-library-docs/)
})

test('技能市场卡片点击弹出详情并安全转义 SKILL.md 内容（防 XSS），支持弹窗内一键安装', async () => {
  const xssPayload = '# Test Skill\n<script>window.__xss=1</script><img src=x onerror=alert(1)>'
  const skillItem = {
    id: 'openai/skills::pdf-reader',
    source: 'openai/skills',
    skillId: 'pdf-reader',
    title: 'PDF 阅读器',
    description: '提取 PDF 文本与表格',
    pageUrl: 'https://github.com/openai/skills/tree/main/skills/.curated/pdf-reader',
    installs: 3200,
    isOfficial: true,
  }

  const h = createMcpSkillsHarness({
    getHandler: async (url) => {
      if (url.startsWith('/api/skill-market')) {
        return { categories: [], items: [skillItem] }
      }
      if (url.startsWith('/api/skills/market-detail')) {
        return { ok: true, name: 'pdf-reader', content: xssPayload, sourceUrl: skillItem.pageUrl }
      }
      return { skills: [] }
    },
    postHandler: async (url) => {
      if (url === '/api/skills/market-install') {
        return { skills: [{ name: 'pdf-reader', dirName: 'pdf-reader', root: 'dsh', relPath: 'pdf-reader/SKILL.md', frontmatterOk: true }] }
      }
      return {}
    },
  })

  const curatedSkillTab = h.document.getElementById('skillSubtabs').querySelectorAll('button')[1]
  curatedSkillTab.dispatch('click')
  await new Promise((r) => setImmediate(r))

  const card = h.document.getElementById('skillMarketList').querySelector('.plugin-market-card')
  assert.ok(card, '应渲染技能精选卡片')
  card.dispatch('click')
  await new Promise((r) => setImmediate(r))

  assert.equal(h.modalState.opened, 1, '点击技能市场卡片应打开详情弹窗')
  const detailCall = h.calls.get.find((c) => c.url.startsWith('/api/skills/market-detail'))
  assert.ok(detailCall, '应调用 GET /api/skills/market-detail')
  const docEl = h.document.getElementById('toolDetailDocContent')
  assert.equal(docEl.textContent, xssPayload, 'SKILL.md 内容必须经 textContent 写入')
  assert.equal(docEl.innerHTML, '', '不可使用 innerHTML 注入外部 Markdown/HTML')

  // 点击弹窗内安装按钮
  const installBtn = h.document.getElementById('toolDetailFooter').querySelector('.primary')
  assert.ok(installBtn, '未安装技能的详情弹窗应提供主安装按钮')
  await installBtn.onclick()
  const installCall = h.calls.post.find((c) => c.url === '/api/skills/market-install')
  assert.equal(installCall?.body?.skillId, 'pdf-reader')
})

test('插件卡片详情弹窗结构与 XSS 防护：environments-page.js 完整接通 /api/plugins/detail 与卡片点击事件', () => {
  assert.match(envPageJs, /data-plugin-detail="/, '已安装插件卡片应标注可点击详情属性')
  assert.match(envPageJs, /data-plugin-market-detail="/, '精选与市场插件卡片应标注可点击详情属性')
  assert.match(envPageJs, /event\?\.stopPropagation\?\.\(\)/, '插件卡片内开关/升级/移除/安装按钮应阻止事件冒泡')
  assert.match(envPageJs, /getJson\(`\/api\/plugins\/detail\?\$\{params\.toString\(\)\}`/, '插件详情弹窗应请求 /api/plugins/detail')
  assert.match(envPageJs, /docContent\.textContent\s*=/, '外部插件 README 必须仅通过 textContent 写入以防 XSS')
  assert.match(envPageJs, /api\/environments\/plugins\/toggle/, '插件详情弹窗支持启停操作')
  assert.match(envPageJs, /api\/environments\/plugins\/remove/, '插件详情弹窗支持移除操作')
  assert.match(envPageJs, /api\/environments\/plugins\/upgrade/, '插件详情弹窗支持升级操作')
  assert.match(envPageJs, /api\/environments\/plugins\/add/, '插件详情弹窗支持安装操作')
})

test('样式与 HTML 合约：无 overflow 裁切圆点、z-index 层级、降级动画、移动端适配与 minifyJs 语法安全', async () => {
  // 1) .mcp-icon-wrap 不含 overflow: hidden，避免裁切右下角 .mcp-status-dot
  const iconWrapBlock = css.match(/\.mcp-icon-wrap\s*\{([^}]*)\}/)?.[1] || ''
  assert.ok(iconWrapBlock.includes('position: relative'), '.mcp-icon-wrap 应相对定位')
  assert.equal(/overflow\s*:\s*hidden/.test(iconWrapBlock), false, '.mcp-icon-wrap 不可设置 overflow: hidden')

  // 2) 5 态圆点 + reduce-motion
  for (const state of ['ready', 'probing', 'error', 'disabled', 'unknown']) {
    assert.match(css, new RegExp(`\\.mcp-status-dot\\[data-mcp-status="${state}"\\]`), `缺少 ${state} 状态点样式`)
  }
  assert.match(css, /html\.reduce-motion\s+\.mcp-status-dot\[data-mcp-status="probing"\]\s*\{\s*animation:\s*none;?\s*\}/)
  assert.match(css, /\.mcp-card-badges\s*\{[^}]*flex-wrap:\s*wrap/)
  assert.match(css, /#mcpDialog,\s*#toolDetailDialog[^{]*\{\s*z-index:\s*36;?\s*\}/)
  assert.match(css, /\.tool-detail-meta-grid\s*\{\s*grid-template-columns:\s*minmax\(0,\s*1fr\);?\s*\}/, '移动端应单列展示详情元信息网格')

  // 3) index.html 挂载 #toolDetailDialog、#mcpDialogModes、#mcpRawYaml 与 globalThis.toolDetailModal
  assert.match(html, /id="toolDetailDialog"/)
  assert.match(html, /id="mcpDialogBanner"/)
  assert.match(html, /id="mcpDialogModes"/)
  assert.match(html, /id="mcpRawYaml"/)
  assert.match(html, /id="mcpPresetHints"/)
  assert.match(html, /globalThis\.toolDetailModal\s*=/)

  // 4) 确认 mobile/scripts/sync-web.mjs 的 minifyJs 不会把新代码压坏
  const { minifyJs } = await import('../mobile/scripts/sync-web.mjs')
  for (const [name, src] of [['ui-helpers.js', uiHelpersJs], ['mcp-skills-page.js', mcpSkillsJs], ['environments-page.js', envPageJs]]) {
    const min = minifyJs(src)
    assert.doesNotThrow(() => new vm.Script(min), `${name} 经 minifyJs 压缩后必须仍是合法 JS`)
  }
})

test('回归：零配置精选 MCP（context7 / memory）一键安装不写入占位符或可选环境变量，必填项表单也不预填示例值', async () => {
  const curatedResp = {
    categories: [
      { id: 'dev-docs', zh: '开发与文档', en: 'Dev & Docs', icon: 'lucide-code-xml', tone: 'blue' },
      { id: 'reasoning-files', zh: '推理与文件', en: 'Reasoning & Files', icon: 'lucide-folder', tone: 'purple' },
    ],
    items: [
      {
        id: 'curated/context7',
        name: 'context7',
        displayName: 'Context7 实时文档',
        category: 'dev-docs',
        badge: '推荐',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@upstash/context7-mcp'],
        env: [{ key: 'CONTEXT7_API_KEY', label: 'Context7 API Key（可选）', required: false, placeholder: 'ctx7sk-...' }],
        needsConfig: false,
        installConfig: { name: 'context7', transport: 'stdio', command: 'npx', args: ['-y', '@upstash/context7-mcp'], env: {} },
      },
      {
        id: 'curated/memory',
        name: 'memory',
        displayName: 'Memory 知识图谱记忆',
        category: 'reasoning-files',
        badge: '官方',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-memory'],
        env: [{ key: 'MEMORY_FILE_PATH', label: '记忆文件路径（可选）', required: false, placeholder: '例如 C:/Users/you/.dsh/memory.jsonl' }],
        needsConfig: false,
        installConfig: { name: 'memory', transport: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-memory'], env: {} },
      },
      {
        id: 'curated/tavily',
        name: 'tavily',
        displayName: 'Tavily 搜索',
        category: 'dev-docs',
        badge: '推荐',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', 'tavily-mcp@latest'],
        env: [{ key: 'TAVILY_API_KEY', label: 'Tavily API Key', required: true, placeholder: 'tvly-xxx' }],
        needsConfig: true,
        installConfig: { name: 'tavily', transport: 'stdio', command: 'npx', args: ['-y', 'tavily-mcp@latest'], env: { TAVILY_API_KEY: '' } },
      },
    ],
  }

  const h = createMcpSkillsHarness({
    getHandler: async (url) => {
      if (url === '/api/mcp') return { servers: [] }
      if (url.startsWith('/api/mcp-market')) return curatedResp
      return {}
    },
    postHandler: async (_url, body) => ({ servers: [{ id: body.serverName, serverName: body.serverName, transport: body.transport }] }),
  })

  await h.paneLoaders.mcp()
  h.document.getElementById('mcpSubtabs').querySelectorAll('button')[1].dispatch('click')
  await new Promise((r) => setImmediate(r))

  const cards = h.document.getElementById('mcpMarketList').querySelectorAll('.plugin-market-card')
  assert.equal(cards.length, 3)

  // 1) 一键安装 context7：不应向 /api/mcp/save 发送含占位符的 env
  cards[0].querySelector('.plugin-market-install').dispatch('click')
  await new Promise((r) => setImmediate(r))
  const ctx7Post = h.calls.post.find((c) => c.url === '/api/mcp/save' && c.body.serverName === 'context7')
  assert.ok(ctx7Post, 'context7 应直接走一键安装 POST /api/mcp/save')
  assert.equal(ctx7Post.body.env, undefined, '零配置可选项绝不能把 placeholder 塞进 env')

  // 2) 一键安装 memory：不应发送非法示例路径 MEMORY_FILE_PATH
  const cardsAfter1 = h.document.getElementById('mcpMarketList').querySelectorAll('.plugin-market-card')
  cardsAfter1[2].querySelector('.plugin-market-install').dispatch('click')
  await new Promise((r) => setImmediate(r))
  const memPost = h.calls.post.find((c) => c.url === '/api/mcp/save' && c.body.serverName === 'memory')
  assert.ok(memPost, 'memory 应直接走一键安装 POST /api/mcp/save')
  assert.equal(memPost.body.env, undefined, 'memory 可选路径绝不能把中文示例路径写入 env')

  // 3) 必填项（tavily）：打开弹窗时 #mcpEnv 只填 KEY= 空值，不预填假示例 tvly-xxx，示例只在 #mcpPresetHints 展示
  const cardsAfter2 = h.document.getElementById('mcpMarketList').querySelectorAll('.plugin-market-card')
  cardsAfter2[1].querySelector('.plugin-market-install').dispatch('click')
  assert.equal(h.mcpDialog.hidden, false)
  assert.equal(h.document.getElementById('mcpEnv').value, 'TAVILY_API_KEY=', '必填项只预留空值等待用户输入，不写入假示例')
  assert.match(h.document.getElementById('mcpPresetHints').textContent, /tvly-xxx/, '示例值应在提示区展示')
})

test('回归：curated/github（streamable-http）归并去重 Authorization 请求头、标为必填并正确聚焦 mcpHeaders', async () => {
  const githubItem = {
    id: 'curated/github',
    name: 'github',
    displayName: 'GitHub 官方远程 MCP',
    category: 'collab-db',
    badge: '官方',
    transport: 'streamable-http',
    url: 'https://api.githubcopilot.com/mcp/',
    headers: { Authorization: 'Bearer ' },
    env: [
      {
        key: 'Authorization',
        label: 'Authorization 请求头（Bearer + GitHub PAT）',
        required: true,
        placeholder: 'Bearer ghp_...',
        hint: '创建 Fine-grained PAT 后填写',
      },
    ],
    needsConfig: true,
    configHint: '请在请求头 Authorization 字段填写 Bearer <你的 GitHub PAT>。',
    installConfig: {
      name: 'github',
      transport: 'streamable-http',
      url: 'https://api.githubcopilot.com/mcp/',
      headers: { Authorization: 'Bearer ' },
    },
  }

  const h = createMcpSkillsHarness({
    getHandler: async (url) => {
      if (url === '/api/mcp') return { servers: [] }
      if (url.startsWith('/api/mcp-market')) {
        return {
          categories: [{ id: 'collab-db', zh: '协作与数据库', en: 'Collaboration & DB', icon: 'lucide-server', tone: 'indigo' }],
          items: [githubItem],
        }
      }
      return {}
    },
  })

  const focusedIds = []
  for (const id of ['mcpName', 'mcpCommand', 'mcpUrl', 'mcpEnv', 'mcpHeaders']) {
    const node = h.document.getElementById(id)
    node.focus = () => focusedIds.push(id)
  }

  await h.paneLoaders.mcp()
  h.document.getElementById('mcpSubtabs').querySelectorAll('button')[1].dispatch('click')
  await new Promise((r) => setImmediate(r))

  const card = h.document.getElementById('mcpMarketList').querySelector('.plugin-market-card')
  assert.ok(card)

  // 1) 点击卡片主体打开详情弹窗：Authorization 只出现一次且标记为「必填请求头」，不含矛盾的「环境变量 / 可选请求头」
  card.dispatch('click')
  await new Promise((r) => setImmediate(r))
  const kvRows = h.document.getElementById('toolDetailConfigHints').querySelectorAll('.tool-detail-kv-row')
  assert.equal(kvRows.length, 1, 'Authorization 应归并去重为唯一一条请求头配置说明')
  assert.match(kvRows[0].textContent, /Authorization/)
  assert.match(kvRows[0].textContent, /必填请求头/)
  assert.doesNotMatch(kvRows[0].textContent, /可选请求头|环境变量/)
  assert.match(kvRows[0].textContent, /Bearer ghp_\.\.\./)

  // 2) 点击「配置并安装」：#mcpPresetHints 只显示 1 条必填请求头、#mcpEnv 为空、焦点落在 mcpHeaders
  card.querySelector('.plugin-market-install').dispatch('click')
  assert.equal(h.mcpDialog.hidden, false)
  const hintItems = h.document.getElementById('mcpPresetHints').querySelectorAll('li')
  assert.equal(hintItems.length, 1, '配置弹窗中 Authorization 应归并去重为 1 条')
  assert.match(hintItems[0].textContent, /必填请求头/)
  assert.doesNotMatch(hintItems[0].textContent, /可选请求头/)
  assert.equal(h.document.getElementById('mcpEnv').value, '', 'HTTP 预设不应往 #mcpEnv 塞入 Authorization')
  assert.equal(focusedIds.at(-1), 'mcpHeaders', 'streamable-http 预设应聚焦 mcpHeaders 输入框')
})

test('详情弹窗加载动画与安全 README/Markdown 实时预览：纯 DOM 构造、相对路径解析、防 XSS 与视图切换', () => {
  // 1) HTML 与 CSS 合约：加载骨架屏、状态转圈、预览容器、双标签页（README 在前 / 详细信息在后）与 reduce-motion 降级
  assert.match(html, /id="toolDetailTabsBar"/)
  assert.match(html, /id="toolDetailTabDoc"[^>]*data-detail-tab="doc"/)
  assert.match(html, /id="toolDetailTabInfo"[^>]*data-detail-tab="info"/)
  assert.ok(html.indexOf('id="toolDetailTabDoc"') < html.indexOf('id="toolDetailTabInfo"'), 'README 标签页必须排在详细信息标签页前面')
  assert.match(html, /id="toolDetailTabInk"/)
  assert.match(css, /\.tool-detail-card\.has-doc-tabs\s*\{[^}]*height:\s*min\(680px/)
  assert.match(css, /\.tool-detail-tab-ink\s*\{[^}]*transition:/)
  assert.match(html, /id="toolDetailInfoPane"/)
  assert.match(html, /id="toolDetailDocLoading"/)
  assert.match(html, /id="toolDetailDocPreview"/)
  assert.match(html, /id="toolDetailDocTabs"/)
  assert.doesNotMatch(html, /id="skillDetailDialog"/, '已安装技能详情应统一复用 #toolDetailDialog，不再保留重复弹窗')
  assert.match(css, /:where\(svg:has\(> use\[href\^="\/icons\.svg#"\]\)\)\s*\{\s*width:\s*1em;\s*height:\s*1em;/)
  assert.match(html, /setDocLoading:\s*\(/)
  assert.match(html, /setDocContent:\s*\(/)
  assert.match(css, /\.tool-detail-doc-loading\s*\{/)
  assert.match(css, /\.tool-detail-doc-status\.is-loading::before\s*\{/)
  assert.match(css, /\.tool-detail-md\s*\{/)
  assert.match(css, /html\.reduce-motion[\s\S]*?\.tool-detail-doc-status\.is-loading::before\s*\{\s*animation:\s*none;?\s*\}/)

  // 2) 在 MiniDom 沙箱中执行 ui-helpers.js 验证 renderMarkdownPreview
  const { document } = createMiniDom()
  const sandbox = vm.createContext({ document, URL })
  vm.runInContext(uiHelpersJs, sandbox, { filename: 'ui-helpers.js' })

  const collectNodes = (root) => {
    const list = []
    const walk = (n) => {
      list.push(n)
      for (const c of n.children || []) walk(c)
    }
    walk(root)
    return list
  }

  const host = document.createElement('div')
  const sampleReadme = [
    '---',
    'name: demo-skill',
    'description: Demo description',
    '---',
    '<div align="center">',
    '  <img src="src/public/mobile/icon.png" alt="DSH-X" width="84" />',
    '  <h1>DSH-X</h1>',
    '  <p><strong>开源启动器</strong> · <a href="README.en.md">English</a></p>',
    '</div>',
    '',
    '## 安装',
    '',
    '| 平台 | 命令 |',
    '| --- | :---: |',
    '| Windows | `npx dsh-x-core` |',
    '',
    '- [x] 已完成任务',
    '- [ ] 待办任务',
    '',
    '```sh',
    'npx dsh-x-core',
    '```',
    '',
    '<script>window.__pwned = 1</script>',
    '<img src="https://evil.example/a.png" onerror="alert(1)" />',
    '<iframe src="https://evil.example"></iframe>',
    '<svg onload="alert(2)"></svg>',
    '[恶意链接](javascript:alert(3))',
    '<a href="javascript:alert(4)">坏链接</a>',
  ].join('\n')

  sandbox.renderMarkdownPreview(host, sampleReadme, {
    repoUrl: 'https://github.com/yyh-001/DSH-X',
  })

  const nodes = collectNodes(host)
  const tags = new Set(nodes.map((n) => n.tagName))
  assert.equal(host.innerHTML, '', 'renderMarkdownPreview 严禁写入 innerHTML')
  assert.ok(tags.has('H1') && tags.has('H2'), '应渲染标题节点')
  assert.ok(tags.has('TABLE') && tags.has('THEAD') && tags.has('TBODY'), '应渲染 GFM 表格')
  assert.ok(tags.has('PRE') && tags.has('CODE'), '应渲染围栏代码块与行内代码')
  assert.ok(nodes.some((n) => n.classList.contains('md-frontmatter')), '应渲染 YAML frontmatter 信息条')
  assert.ok(nodes.some((n) => n.classList.contains('md-align-center')), '应保留 align="center" 居中样式')
  assert.ok(nodes.some((n) => n.classList.contains('md-task-box') && n.classList.contains('is-checked')), '应渲染任务勾选框')

  const imgs = nodes.filter((n) => n.tagName === 'IMG')
  const iconImg = imgs.find((img) => img.getAttribute('alt') === 'DSH-X')
  assert.equal(
    iconImg?.getAttribute('src'),
    'https://raw.githubusercontent.com/yyh-001/DSH-X/HEAD/src/public/mobile/icon.png',
    '相对路径图片应按仓库地址解析到 raw.githubusercontent.com',
  )
  assert.equal(iconImg?.getAttribute('width'), '84')

  const enLink = nodes.find((n) => n.tagName === 'A' && n.textContent === 'English')
  assert.equal(enLink?.href, 'https://github.com/yyh-001/DSH-X/blob/HEAD/README.en.md', '相对路径链接应解析到 GitHub blob 地址')

  // XSS 断言：绝不生成危险标签、事件属性或 javascript: 协议
  for (const dangerous of ['SCRIPT', 'IFRAME', 'SVG', 'STYLE', 'OBJECT', 'EMBED']) {
    assert.equal(tags.has(dangerous), false, `绝不能创建危险标签 <${dangerous}>`)
  }
  for (const n of nodes) {
    assert.equal(n.innerHTML, '', '任意子节点都不得使用 innerHTML')
    for (const attr of Object.keys(n.attributes || {})) {
      assert.equal(attr.toLowerCase().startsWith('on'), false, `绝不能保留事件属性 ${attr}`)
    }
    if (n.href) {
      assert.doesNotMatch(String(n.href), /^\s*javascript:/i, '绝不能保留 javascript: 链接')
    }
  }
})
