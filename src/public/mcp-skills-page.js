// 收进 IIFE 避免把局部状态与 DOM 引用泄漏到全局；仅暴露 index.html / paneLoaders 需要的入口
(() => {
// ---- MCP 服务器：写进 profile 补丁层里的 dsh-mcp-client 条目 ----
let instanceToolScope = { profile: '', home: '' }
let instanceToolMountKey = ''
function toolScopeOptions() {
  return (instanceToolScope.profile || instanceToolScope.home)
    ? { launchId: '', ...(instanceToolScope.home ? { home: instanceToolScope.home } : {}) }
    : {}
}
function withToolProfile(body = {}) {
  return instanceToolScope.profile ? { ...body, profile: instanceToolScope.profile } : body
}
const mcpListEl = document.getElementById('mcpList')
const mcpHintEl = document.getElementById('mcpHint')
const mcpSubtabsEl = document.getElementById('mcpSubtabs')
const mcpTotalCountEl = document.getElementById('mcpTotalCount')
const mcpSearchEl = document.getElementById('mcpSearch')
const mcpMarketPaneEl = document.getElementById('mcpMarketPane')
const mcpMarketListEl = document.getElementById('mcpMarketList')
const mcpMarketErrorEl = document.getElementById('mcpMarketError')
const mcpProbeEl = document.getElementById('mcpProbe')
const mcpRefreshEl = document.getElementById('mcpRefresh')
const mcpDialogEl = document.getElementById('mcpDialog')
const mcpDialogCloseEl = document.getElementById('mcpDialogClose')
const mcpDialogBannerEl = document.getElementById('mcpDialogBanner')
const mcpDialogModesEl = document.getElementById('mcpDialogModes')
const mcpFormPaneEl = document.getElementById('mcpFormPane')
const mcpPresetHintsEl = document.getElementById('mcpPresetHints')
const mcpRawPaneEl = document.getElementById('mcpRawPane')
const mcpRawPathEl = document.getElementById('mcpRawPath')
const mcpRawYamlEl = document.getElementById('mcpRawYaml')
const mcpDialogNoteEl = document.getElementById('mcpDialogNote')
const mcpNameEl = document.getElementById('mcpName')
const mcpTransportEl = document.getElementById('mcpTransport')
const mcpCommandEl = document.getElementById('mcpCommand')
const mcpUrlEl = document.getElementById('mcpUrl')
const mcpEnvEl = document.getElementById('mcpEnv')
const mcpHeadersEl = document.getElementById('mcpHeaders')
const mcpTimeoutEl = document.getElementById('mcpTimeout')
let mcpServers = []
let mcpSubTab = 'installed'
let mcpSearch = ''
const mcpProbeMap = new Map()
const mcpProbingKeys = new Set()
const mcpMarketState = {
  curatedCategories: [],
  curatedItems: [],
  curatedLoaded: false,
  registryItems: [],
  registryLoaded: false,
  nextCursor: null,
  loading: false,
  loadingMore: false,
  error: '',
  installingId: '',
  seq: 0,
  searchTimer: 0,
}

const transportLabel = (value) => value === 'streamable-http' ? 'HTTP' : 'stdio'
const isEnglishUi = () => typeof document !== 'undefined' && document.documentElement?.lang === 'en'

function mcpServerKeys(server) {
  const keys = []
  if (server?.id) keys.push(String(server.id))
  if (server?.serverName) keys.push(String(server.serverName))
  return keys
}

function storeMcpProbeResult(result) {
  if (!result || typeof result !== 'object') return
  if (result.id) mcpProbeMap.set(String(result.id), result)
  if (result.serverName) mcpProbeMap.set(String(result.serverName), result)
}

function clearMcpProbeFor(server) {
  for (const key of mcpServerKeys(server)) mcpProbeMap.delete(key)
}

function hydrateMcpProbes(probeResults) {
  if (!probeResults) return
  if (Array.isArray(probeResults)) {
    for (const item of probeResults) storeMcpProbeResult(item)
    return
  }
  if (typeof probeResults === 'object') {
    for (const [key, item] of Object.entries(probeResults)) {
      if (!item || typeof item !== 'object') continue
      mcpProbeMap.set(String(key), item)
      storeMcpProbeResult(item)
    }
  }
}

function getMcpProbe(server) {
  for (const key of mcpServerKeys(server)) {
    const found = mcpProbeMap.get(key)
    if (found) return found
  }
  return null
}

function mcpReadinessStatus(server) {
  if (server?.disabled) return 'disabled'
  if (mcpServerKeys(server).some((key) => mcpProbingKeys.has(key))) return 'probing'
  if (server?.broken) return 'error'
  const probe = getMcpProbe(server)
  if (probe?.ok === true) return 'ready'
  if (probe?.ok === false) return 'error'
  return 'unknown'
}

function mcpStatusLabel(status, probe) {
  if (status === 'ready') {
    return probe?.ms != null ? t('就绪 · {ms}ms', { ms: probe.ms }) : t('就绪')
  }
  if (status === 'probing') return t('探测中…')
  if (status === 'error') {
    const detail = probe?.detail || probe?.stage || ''
    return detail ? t('异常：{detail}', { detail }) : t('未就绪 / 探测异常')
  }
  if (status === 'disabled') return t('已停用')
  return t('未探测')
}

function createIconNode({ iconUrl = '', fallbackIcon = 'lucide-terminal', tone = 'blue' } = {}) {
  const iconEl = document.createElement('div')
  const safeIcon = safeIconUrl(iconUrl)
  iconEl.className = `plugin-market-icon tone-${tone}${safeIcon ? ` has-image${isAvatarIconUrl(safeIcon) ? ' has-avatar' : ''}` : ''}`
  if (safeIcon) {
    const img = document.createElement('img')
    img.src = safeIcon
    img.alt = ''
    img.loading = 'lazy'
    img.referrerPolicy = 'no-referrer'
    img.onerror = () => {
      iconEl.classList.remove('has-image', 'has-avatar')
      iconEl.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#${fallbackIcon}"/></svg>`
    }
    iconEl.append(img)
  } else {
    iconEl.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#${fallbackIcon}"/></svg>`
  }
  return iconEl
}

function createMcpIconWithDot({ iconUrl = '', fallbackIcon = 'lucide-terminal', tone = 'blue', status = 'unknown', probe = null } = {}) {
  const wrap = document.createElement('div')
  wrap.className = 'mcp-icon-wrap'
  const iconEl = createIconNode({ iconUrl, fallbackIcon, tone })
  const dot = document.createElement('span')
  dot.className = 'mcp-status-dot'
  dot.dataset.mcpStatus = status
  const label = mcpStatusLabel(status, probe)
  dot.title = label
  dot.setAttribute('aria-label', label)
  wrap.append(iconEl, dot)
  return wrap
}

function formatStarsBadge(stars) {
  if (stars === null || stars === undefined || stars === '') return ''
  if (typeof stars === 'number') {
    if (!Number.isFinite(stars) || stars <= 0) return ''
    return stars >= 1000 ? `★ ${(stars / 1000).toFixed(stars >= 10000 ? 0 : 1)}k` : `★ ${stars}`
  }
  const text = String(stars).trim()
  if (!text) return ''
  return text.startsWith('★') ? text : `★ ${text}`
}

function bindCardActivation(card, onOpen) {
  card.classList.add('is-clickable')
  card.tabIndex = 0
  card.addEventListener('click', (event) => {
    if (event.target?.closest?.('button, a, input, select, textarea, label')) return
    onOpen(card)
  })
  card.addEventListener('keydown', (event) => {
    if (event.target !== card) return
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      onOpen(card)
    }
  })
}

function normalizeMcpEnvHints(item) {
  const list = []
  if (Array.isArray(item?.env)) {
    for (const entry of item.env) {
      if (!entry || !entry.key) continue
      const labelParts = [entry.label, entry.hint && entry.hint !== entry.label ? entry.hint : ''].filter(Boolean)
      list.push({
        key: String(entry.key),
        label: labelParts.join(' — ') || String(entry.description || ''),
        required: entry.required !== false,
        placeholder: String(entry.placeholder || ''),
      })
    }
  } else if (Array.isArray(item?.envHints)) {
    for (const entry of item.envHints) {
      const key = String(entry?.key || entry?.name || '').trim()
      if (!key) continue
      const labelParts = [entry?.label || entry?.description, entry?.hint && entry.hint !== entry.description ? entry.hint : ''].filter(Boolean)
      list.push({
        key,
        label: labelParts.join(' — '),
        required: entry?.required !== undefined ? Boolean(entry.required) : (entry?.isRequired !== false),
        placeholder: String(entry?.placeholder || ''),
      })
    }
  }
  return list
}

function normalizeMcpHeadersHints(item) {
  if (Array.isArray(item?.headerHints)) {
    return item.headerHints
      .filter((entry) => entry && (entry.key || entry.name))
      .map((entry) => ({
        key: String(entry.key || entry.name).trim(),
        label: String(entry.label || entry.description || entry.hint || ''),
        placeholder: String(entry.placeholder || ''),
        required: entry.required !== undefined ? Boolean(entry.required) : Boolean(entry.isRequired || entry.isSecret),
      }))
  }
  const raw = item?.headers || item?.installConfig?.headers
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return Object.entries(raw).map(([key, value]) => {
      const valStr = String(value ?? '')
      const trimmed = valStr.trim()
      const isAuthHeader = /^authorization$/i.test(key) || /api[-_]?key|token|secret/i.test(key)
      const isPlaceholder = /YOUR_|REPLACE_|TOKEN|KEY|SECRET|<[^>]+>|\{[^}]+\}/i.test(valStr)
        || /^Bearer\s*$/i.test(trimmed)
        || (isAuthHeader && !trimmed)
      return {
        key,
        label: '',
        placeholder: valStr,
        required: isPlaceholder,
      }
    })
  }
  return []
}

function resolveMcpInstallConfig(item) {
  const cfg = item?.installConfig || {}
  const transport = cfg.transport || item?.transport || 'stdio'
  const isHttp = transport === 'streamable-http'
  const command = cfg.command || item?.command || ''
  const args = Array.isArray(cfg.args) ? cfg.args : (Array.isArray(item?.args) ? item.args : [])
  const url = cfg.url || item?.url || ''
  const rawEnvHints = normalizeMcpEnvHints(item)
  const rawHeadersHints = normalizeMcpHeadersHints(item)
  let envHints = rawEnvHints
  let headersHints = rawHeadersHints

  if (isHttp) {
    // streamable-http 无本机进程环境变量：将 env 中描述的请求头（如 github 的 Authorization）归并去重到 headersHints
    const merged = rawHeadersHints.map((entry) => ({ ...entry }))
    const byLower = new Map(merged.map((entry) => [entry.key.toLowerCase(), entry]))
    for (const entry of rawEnvHints) {
      const existing = byLower.get(entry.key.toLowerCase())
      if (existing) {
        existing.label = entry.label || existing.label
        existing.required = Boolean(existing.required || entry.required)
        existing.placeholder = entry.placeholder || existing.placeholder
      } else {
        const added = {
          key: entry.key,
          label: entry.label || '',
          placeholder: entry.placeholder || '',
          required: Boolean(entry.required),
        }
        merged.push(added)
        byLower.set(entry.key.toLowerCase(), added)
      }
    }
    headersHints = merged
    envHints = []
  }

  const envObj = (!isHttp && cfg.env && typeof cfg.env === 'object' && !Array.isArray(cfg.env))
    ? { ...cfg.env }
    : {}
  if (!isHttp) {
    // 仅给 stdio 必填项补空键名以便表单定位，绝不写入占位符示例值，也不把可选项（required: false）塞进一键安装载荷
    for (const hint of envHints) {
      if (hint.required === true && !(hint.key in envObj)) {
        envObj[hint.key] = ''
      }
    }
  }
  const headersObj = (cfg.headers && typeof cfg.headers === 'object' && !Array.isArray(cfg.headers))
    ? { ...cfg.headers }
    : ((item?.headers && typeof item.headers === 'object' && !Array.isArray(item.headers)) ? { ...item.headers } : {})
  const hasRequiredEnv = envHints.some((hint) => hint.required)
  const hasPlaceholderHeaders = headersHints.some((hint) => hint.required)
  const hasPlaceholderArgs = args.some((arg) => /YOUR_|<[^>]+>|\$\{[A-Z0-9_]+\}/i.test(String(arg)))
  const needsConfig = Boolean(item?.needsConfig) || hasRequiredEnv || hasPlaceholderHeaders || hasPlaceholderArgs || (!command && !url)
  return {
    serverName: cfg.name || item?.name || '',
    transport,
    command,
    args,
    url,
    env: envObj,
    headers: headersObj,
    envHints,
    headersHints,
    needsConfig,
  }
}

function mcpCategoryTitle(categoryId) {
  if (!categoryId) return ''
  const found = mcpMarketState.curatedCategories.find((group) => group.id === categoryId)
  if (!found) return ''
  return (isEnglishUi() && found.en) || found.zh || found.id
}

function findCuratedMcpMeta(server) {
  const target = String(server?.serverName || '').trim().toLowerCase()
  if (!target) return null
  return mcpMarketState.curatedItems.find((item) => {
    const name = String(item.name || item.installConfig?.name || '').trim().toLowerCase()
    const id = String(item.id || '').trim().toLowerCase()
    return name === target || id === target
  }) || null
}

function findInstalledMcpByName(name) {
  const target = String(name || '').trim().toLowerCase()
  if (!target) return null
  return mcpServers.find((server) => String(server.serverName || '').trim().toLowerCase() === target) || null
}
const setMcpHint = (text) => {
  mcpHintEl.textContent = text || ''
  mcpHintEl.hidden = !text || (mcpSubTab !== 'installed' && text === t('检测会真的起进程或连端点，可能需要几秒。'))
}
function syncMcpSubtabs() {
  mcpSubtabsEl?.querySelectorAll('[data-mcp-subtab]').forEach((button) => {
    const active = button.dataset.mcpSubtab === mcpSubTab
    button.classList.toggle('is-active', active)
    button.setAttribute('aria-selected', String(active))
  })
  if (mcpProbeEl) mcpProbeEl.hidden = mcpSubTab !== 'installed'
  globalThis.syncSubtabPill?.(mcpSubtabsEl)
}

function mcpRow(server) {
  const row = document.createElement('div')
  // 与已安装插件复用同一套双列卡片样式与紧凑开关/操作条
  row.className = `toggle plugin-row pack-row plugin-market-card plugin-installed-card mcp-card${server.disabled ? ' off' : ''}`
  const isHttp = server.transport === 'streamable-http'
  const probe = getMcpProbe(server)
  const status = mcpReadinessStatus(server)
  const timeoutText = !server.broken && server.toolCallTimeoutMs ? `${server.toolCallTimeoutMs}ms` : ''
  const summary = server.broken ? (server.error || t('补丁层里这行读不出来，删掉重加一次即可')) : (server.command || server.url || '')
  row.title = [server.serverName, transportLabel(server.transport), mcpStatusLabel(status, probe), summary].filter(Boolean).join(' · ')

  const head = document.createElement('div')
  head.className = 'plugin-installed-head'

  const iconTone = server.broken ? 'amber' : isHttp ? 'cyan' : toneForCardName(server.serverName)
  const iconId = server.broken ? 'lucide-triangle-alert' : isHttp ? 'lucide-globe' : 'lucide-terminal'
  const curatedMeta = findCuratedMcpMeta(server)
  const iconWrap = createMcpIconWithDot({
    iconUrl: server.icon || curatedMeta?.icon || '',
    fallbackIcon: iconId,
    tone: iconTone,
    status,
    probe,
  })

  const meta = document.createElement('div')
  meta.className = 'plugin-market-meta'
  const nameRow = document.createElement('div')
  nameRow.className = 'plugin-market-name'
  const name = document.createElement('span')
  name.className = 'plugin-name'
  name.textContent = server.serverName
  nameRow.append(name)

  // 头部副行保持极简（仅传输方式 + 超时或探测耗时），次要状态标签下沉到独立折行行 .mcp-card-badges，防止裁切碰撞右侧操作按钮
  const subRow = document.createElement('div')
  subRow.className = 'plugin-installed-sub'
  const transportTag = document.createElement('span')
  transportTag.className = `plugin-status plugin-market-tag${isHttp ? ' is-official' : ''}`
  transportTag.textContent = transportLabel(server.transport)
  subRow.append(transportTag)
  if (status === 'ready' && probe?.ms != null) {
    const latencyEl = document.createElement('span')
    latencyEl.className = 'plugin-version plugin-market-sub'
    latencyEl.textContent = `${probe.ms}ms`
    subRow.append(latencyEl)
  } else if (timeoutText) {
    const timeoutEl = document.createElement('span')
    timeoutEl.className = 'plugin-version plugin-market-sub'
    timeoutEl.textContent = timeoutText
    subRow.append(timeoutEl)
  }
  meta.append(nameRow, subRow)

  const actions = document.createElement('div')
  actions.className = 'plugin-installed-actions'
  const toggle = document.createElement('input')
  toggle.type = 'checkbox'
  toggle.checked = !server.disabled
  toggle.disabled = server.broken === true || server.toggleable === false
  toggle.setAttribute('aria-label', t('启用 {name}', { name: server.serverName }))
  if (server.toggleable === false) toggle.title = server.opaque || t('这一条的 disabled 写法表单接不住，只能改原文')
  toggle.onclick = (event) => { event.stopPropagation() }
  toggle.onchange = async () => {
    const enabled = toggle.checked
    if (typeof markSwitchPending === 'function') markSwitchPending(toggle, enabled)
    else { toggle.disabled = true; toggle.classList?.add?.('is-switching'); toggle.setAttribute?.('aria-busy', 'true') }
    row.classList?.toggle?.('off', !enabled)
    const waitMotion = () => (typeof switchMotionFinished === 'function'
      ? switchMotionFinished()
      : (globalThis.launcherMotion?.reduced?.() ? Promise.resolve() : new Promise((resolve) => setTimeout(resolve, 240))))
    try {
      const [data] = await Promise.all([
        post('/api/mcp/toggle', withToolProfile({ serverName: server.serverName, id: server.id, enabled }), toolScopeOptions()),
        waitMotion(),
      ])
      mcpServers = data.servers || []
      renderMcp()
    } catch (error) {
      setMcpHint(error.message)
      toggle.checked = !enabled
      row.classList?.toggle?.('off', enabled)
      toggle.classList?.remove?.('is-switching')
      toggle.removeAttribute?.('aria-busy')
      toggle.disabled = server.broken === true || server.toggleable === false
    }
  }
  const edit = document.createElement('button')
  edit.type = 'button'
  edit.className = 'ghost icon-btn'
  const needsMigrationOrRaw = server.editable === false || server.opaque || (server.source === 'profile' && server.inserted === false)
  edit.title = edit.ariaLabel = needsMigrationOrRaw
    ? t('编辑配置（支持转为托管或直接编辑原始 YAML）')
    : t('编辑')
  edit.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-pencil"/></svg>'
  edit.onclick = (event) => {
    event.stopPropagation()
    openMcpDialog(server)
  }
  const remove = document.createElement('button')
  remove.type = 'button'
  remove.className = 'ghost icon-btn card-danger-btn'
  const removable = server.removable !== false
  remove.title = remove.ariaLabel = removable ? t('删除') : t('这条 MCP 由上层配置提供，不能在这里删除；可以停用')
  remove.disabled = !removable
  remove.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-trash-2"/></svg>'
  remove.onclick = async (event) => {
    event.stopPropagation()
    remove.disabled = true
    try {
      const data = await post('/api/mcp/remove', withToolProfile({ serverName: server.serverName, id: server.id }), toolScopeOptions())
      clearMcpProbeFor(server)
      mcpServers = data.servers || []
      renderMcp()
      setMcpHint(t('已删除 {name}。dsh 在跑会热加载。', { name: server.serverName }))
    } catch (error) { setMcpHint(error.message) } finally { remove.disabled = false }
  }
  actions.append(toggle, edit, remove)
  head.append(iconWrap, meta, actions)
  row.append(head)

  const badgeNodes = []
  const pushBadge = (text, extraClass = '', tip = '') => {
    const tag = document.createElement('span')
    tag.className = `plugin-status plugin-market-tag${extraClass ? ` ${extraClass}` : ''}`
    tag.textContent = text
    if (tip) tag.title = tip
    badgeNodes.push(tag)
  }
  if (server.source === 'profile') {
    pushBadge(t('配置文件'), '', t('来自 profile 的 cordis.patch.yml（手写或别的工具写的），不是 DSH-X 添加的'))
  }
  if (server.source === 'manager') {
    pushBadge(t('MCP 管理器'), '', t('来自 DSH 0.3.0 的 MCP 管理器配置（mcp-manager 的 servers 或 mcp-manager/server 行）'))
  }
  if (server.source === 'profile' && server.inserted === false) {
    pushBadge(t('未生效（顶层）'), 'is-warn', t('顶层条目只覆盖已有 id；新增 MCP 服务器要写在 insert 里，点编辑可一键转为生效托管条目'))
  }
  if (server.broken) {
    pushBadge(t('条目损坏'), 'is-warn', server.error || '')
  } else if (server.opaque || server.editable === false) {
    pushBadge(t('无法表单编辑'), 'is-warn', server.opaque || server.error || t('包含表单无法直接解析的 YAML 语法，点编辑可查看原始 YAML 或转为托管'))
  }
  if (server.disabled) {
    pushBadge(t('已停用'))
  } else if (status === 'probing') {
    pushBadge(t('探测中…'), 'is-official')
  } else if (status === 'error' && !server.broken) {
    pushBadge(t('探测异常'), 'is-danger', probe?.detail || probe?.stage || '')
  } else if (status === 'ready' && Array.isArray(probe?.tools) && probe.tools.length) {
    pushBadge(t('{n} 个工具', { n: probe.tools.length }), 'is-ready')
  }
  if (badgeNodes.length) {
    const badgesRow = document.createElement('div')
    badgesRow.className = 'mcp-card-badges'
    badgesRow.append(...badgeNodes)
    row.append(badgesRow)
  }

  if (summary) {
    const desc = document.createElement('div')
    desc.className = 'plugin-desc plugin-market-desc plugin-installed-desc'
    desc.textContent = summary
    row.append(desc)
  }
  bindCardActivation(row, () => openMcpDetailModal({ server }))
  return row
}

function isMcpInstalled(item) {
  const target = String(item?.name || item?.installConfig?.name || '').trim().toLowerCase()
  if (!target) return false
  return mcpServers.some((server) => String(server.serverName || '').trim().toLowerCase() === target)
}

async function installOrConfigureMcpMarketItem(item, { onComplete } = {}) {
  const cfg = resolveMcpInstallConfig(item)
  if (cfg.needsConfig) {
    const noteText = typeof item.configHint === 'string'
      ? item.configHint
      : (item.configHint && typeof item.configHint === 'object'
          ? ((isEnglishUi() ? item.configHint.en || item.configHint.zh : item.configHint.zh || item.configHint.en) || '')
          : '')
    openMcpDialog({
      serverName: cfg.serverName,
      transport: cfg.transport,
      command: cfg.command,
      args: cfg.args,
      env: cfg.env,
      url: cfg.url,
      headers: cfg.headers,
    }, {
      fromPreset: true,
      note: noteText,
      envHints: cfg.envHints,
      headersHints: cfg.headersHints,
    })
    return { openedDialog: true }
  }
  mcpMarketState.installingId = item.id
  renderMcpMarket()
  try {
    const payload = {
      serverName: cfg.serverName,
      transport: cfg.transport || 'stdio',
      ...(cfg.command ? { command: cfg.command, args: cfg.args || [] } : {}),
      ...(cfg.url ? { url: cfg.url } : {}),
      ...(cfg.env && Object.keys(cfg.env).length ? { env: cfg.env } : {}),
      ...(cfg.headers && Object.keys(cfg.headers).length ? { headers: cfg.headers } : {}),
    }
    const data = await post('/api/mcp/save', withToolProfile(payload), toolScopeOptions())
    mcpServers = data.servers || []
    if (mcpTotalCountEl) mcpTotalCountEl.textContent = String(mcpServers.length)
    setMcpHint(t('{name} 已保存，dsh 在跑会热加载。', { name: payload.serverName }))
    if (typeof onComplete === 'function') onComplete(data)
    return { installed: true, data }
  } catch (error) {
    if (mcpMarketErrorEl) {
      mcpMarketErrorEl.textContent = error.message
      mcpMarketErrorEl.hidden = false
    } else {
      setMcpHint(error.message)
    }
    throw error
  } finally {
    mcpMarketState.installingId = ''
    renderMcpMarket()
  }
}

function mcpMarketCard(item, { toneOverride = '', index = 0 } = {}) {
  const installed = isMcpInstalled(item)
  const installing = mcpMarketState.installingId === item.id
  const busy = Boolean(mcpMarketState.installingId)
  const english = isEnglishUi()
  const cfg = resolveMcpInstallConfig(item)
  const isHttp = cfg.transport === 'streamable-http'
  const tone = toneOverride || item.tone || (isHttp ? 'cyan' : toneForCardName(item.name || item.title))
  const explicitLucide = typeof item.icon === 'string' && /^lucide-[a-z0-9-]+$/i.test(item.icon) ? item.icon : ''
  const fallbackIcon = explicitLucide || (isHttp ? 'lucide-globe' : 'lucide-terminal')
  const displayTitle = (english && (item.displayNameEn || item.titleEn)) || item.displayName || item.title || item.name
  const displaySummary = (english && (item.summaryEn || item.descriptionEn)) || item.summary || item.description || ''
  const badgeLabel = (english && item.badgeEn) || item.badge || ''

  const card = document.createElement('div')
  card.className = `plugin-market-card${installed ? ' is-installed' : ''}`
  card.style.setProperty('--i', String(Math.min(index, 12)))
  card.title = [displayTitle, displaySummary].filter(Boolean).join('\n')

  const iconWrap = createIconNode({
    iconUrl: explicitLucide ? '' : item.icon,
    fallbackIcon,
    tone,
  })

  const meta = document.createElement('div')
  meta.className = 'plugin-market-meta'
  const nameRow = document.createElement('div')
  nameRow.className = 'plugin-market-name'
  const titleEl = document.createElement('span')
  titleEl.textContent = displayTitle
  nameRow.append(titleEl)
  if (badgeLabel) {
    const badgeEl = document.createElement('span')
    const badgeTone = (badgeLabel === '官方' || badgeLabel === 'Official')
      ? ' is-official'
      : (badgeLabel === '推荐' || badgeLabel === 'Recommended' || badgeLabel === 'Featured')
        ? ' is-star'
        : (!cfg.needsConfig || badgeLabel === '免配置' || badgeLabel === 'Zero-config')
          ? ' is-ready'
          : ''
    badgeEl.className = `plugin-status plugin-market-tag${badgeTone}`
    badgeEl.textContent = badgeLabel
    nameRow.append(badgeEl)
  }
  const subEl = document.createElement('div')
  subEl.className = 'plugin-market-sub'
  const starsText = formatStarsBadge(item.stars)
  const subParts = [transportLabel(cfg.transport)]
  if (starsText) subParts.push(starsText)
  if (item.requires) subParts.push(item.requires)
  else if (item.packageName) subParts.push(item.packageName)
  if (item.version) subParts.push(`v${item.version}`)
  subEl.textContent = subParts.filter(Boolean).join(' · ')
  meta.append(nameRow, subEl)
  if (displaySummary) {
    const desc = document.createElement('div')
    desc.className = 'plugin-market-desc'
    desc.textContent = displaySummary
    meta.append(desc)
  }

  const cardActions = document.createElement('div')
  cardActions.className = 'tool-market-card-actions'
  const href = safeExternalHref(item.repo || item.homepage)
  if (href) {
    const link = document.createElement('a')
    link.className = 'ghost icon-btn plugin-market-link'
    link.href = href
    link.target = '_blank'
    link.rel = 'noopener noreferrer'
    link.title = t('官方网站')
    link.setAttribute('aria-label', t('官方网站'))
    link.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-external-link"/></svg>'
    link.onclick = (event) => { event.stopPropagation() }
    cardActions.append(link)
  }
  if (installed) {
    const badge = document.createElement('span')
    badge.className = 'plugin-market-installed'
    badge.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-check"/></svg><span>${escapeHtml(t('已安装'))}</span>`
    cardActions.append(badge)
  } else {
    const action = document.createElement('button')
    action.type = 'button'
    action.className = `ghost plugin-market-install${installing ? ' is-installing' : ''}`
    action.disabled = busy
    action.textContent = installing ? t('正在安装…') : (cfg.needsConfig ? t('配置并安装') : t('安装'))
    action.onclick = (event) => {
      event.stopPropagation()
      void installOrConfigureMcpMarketItem(item).catch(() => {})
    }
    cardActions.append(action)
  }
  card.append(iconWrap, meta, cardActions)
  bindCardActivation(card, () => openMcpDetailModal({ marketItem: item }))
  return card
}

function renderMcpMarket() {
  if (!mcpMarketListEl) return
  if (mcpRefreshEl) mcpRefreshEl.classList.toggle('is-loading', mcpMarketState.loading)
  const isRegistry = mcpSubTab === 'market'
  const rawItems = isRegistry ? mcpMarketState.registryItems : mcpMarketState.curatedItems
  const terms = mcpSearch.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const items = !isRegistry && terms.length
    ? rawItems.filter((item) => {
        const hay = [
          item.displayName, item.displayNameEn, item.title, item.titleEn, item.name,
          item.summary, item.summaryEn, item.description, item.descriptionEn,
          item.packageName, item.badge, item.badgeEn, item.requires, item.category,
          ...(Array.isArray(item.toolsPreview) ? item.toolsPreview : []),
        ].filter(Boolean).join('\n').toLowerCase()
        return terms.every((term) => hay.includes(term))
      })
    : rawItems

  if (mcpMarketErrorEl) {
    mcpMarketErrorEl.textContent = mcpMarketState.error || ''
    mcpMarketErrorEl.hidden = !mcpMarketState.error
  }
  mcpMarketListEl.textContent = ''
  if (mcpMarketState.loading && !items.length) {
    mcpMarketListEl.innerHTML = globalThis.marketLoadingHtml(t('加载中…'))
    return
  }
  if (!items.length) {
    const empty = document.createElement('div')
    empty.className = 'plugin-empty'
    empty.textContent = mcpMarketState.error
      ? t('暂时无法读取 MCP 市场')
      : (mcpSearch.trim() ? t('没有找到匹配的 MCP 服务器。') : t('还没有精选 MCP 服务器。'))
    mcpMarketListEl.append(empty)
    return
  }

  if (!isRegistry && mcpMarketState.curatedCategories.length) {
    const english = isEnglishUi()
    const renderedIds = new Set()
    let cardIdx = 0
    for (const group of mcpMarketState.curatedCategories) {
      const groupItems = items.filter((item) => item.category === group.id)
      if (!groupItems.length) continue
      const wrap = document.createElement('div')
      const head = document.createElement('div')
      head.className = 'plugin-market-group-title'
      const titleSpan = document.createElement('span')
      titleSpan.textContent = (english && group.en) || group.zh || group.id
      const countSpan = document.createElement('span')
      countSpan.className = 'plugin-market-group-count'
      countSpan.textContent = String(groupItems.length)
      head.append(titleSpan, countSpan)
      const grid = document.createElement('div')
      grid.className = 'plugin-market-grid'
      for (const item of groupItems) {
        renderedIds.add(item.id)
        grid.append(mcpMarketCard(item, { toneOverride: group.tone || '', index: cardIdx++ }))
      }
      wrap.append(head, grid)
      mcpMarketListEl.append(wrap)
    }
    const rest = items.filter((item) => !renderedIds.has(item.id))
    if (rest.length) {
      const grid = document.createElement('div')
      grid.className = 'plugin-market-grid'
      for (const item of rest) grid.append(mcpMarketCard(item, { index: cardIdx++ }))
      mcpMarketListEl.append(grid)
    }
    return
  }

  const grid = document.createElement('div')
  grid.className = 'plugin-market-grid'
  let cardIdx = 0
  for (const item of items) grid.append(mcpMarketCard(item, { index: cardIdx++ }))
  mcpMarketListEl.append(grid)

  if (isRegistry && mcpMarketState.nextCursor) {
    const moreBtn = document.createElement('button')
    moreBtn.type = 'button'
    moreBtn.className = 'ghost plugin-market-more'
    moreBtn.disabled = mcpMarketState.loadingMore
    moreBtn.textContent = mcpMarketState.loadingMore ? t('加载中…') : t('加载更多')
    moreBtn.onclick = () => { void loadMcpMarket({ append: true, cursor: mcpMarketState.nextCursor }) }
    mcpMarketListEl.append(moreBtn)
  }
}

async function loadMcpMarket({ refresh = false, append = false, cursor = '' } = {}) {
  const mode = mcpSubTab === 'market' ? 'registry' : 'curated'
  const seq = ++mcpMarketState.seq
  if (append) mcpMarketState.loadingMore = true
  else {
    mcpMarketState.loading = true
    mcpMarketState.error = ''
  }
  renderMcpMarket()
  try {
    const params = new URLSearchParams({ mode, limit: '30' })
    if (mode === 'registry' && mcpSearch.trim()) params.set('q', mcpSearch.trim())
    if (append && cursor) params.set('cursor', cursor)
    if (refresh) params.set('refresh', '1')
    const data = await getJson(`/api/mcp-market?${params.toString()}`)
    if (seq !== mcpMarketState.seq) return
    const nextItems = Array.isArray(data?.items) ? data.items : []
    if (mode === 'curated') {
      mcpMarketState.curatedCategories = Array.isArray(data?.categories) ? data.categories : []
      mcpMarketState.curatedItems = nextItems
      mcpMarketState.curatedLoaded = true
    } else {
      mcpMarketState.registryItems = append ? [...mcpMarketState.registryItems, ...nextItems] : nextItems
      mcpMarketState.registryLoaded = true
      mcpMarketState.nextCursor = data?.nextCursor || null
    }
    mcpMarketState.error = data?.error || ''
  } catch (error) {
    if (seq !== mcpMarketState.seq) return
    mcpMarketState.error = error instanceof Error ? error.message : String(error)
  } finally {
    if (seq === mcpMarketState.seq) {
      mcpMarketState.loading = false
      mcpMarketState.loadingMore = false
      renderMcpMarket()
    }
  }
}

function renderMcp() {
  if (mcpTotalCountEl) mcpTotalCountEl.textContent = String(mcpServers.length)
  syncMcpSubtabs()
  const isInstalled = mcpSubTab === 'installed'
  if (mcpListEl) mcpListEl.hidden = !isInstalled
  if (mcpMarketPaneEl) mcpMarketPaneEl.hidden = isInstalled
  if (mcpHintEl) {
    const defaultProbeHint = t('检测会真的起进程或连端点，可能需要几秒。')
    mcpHintEl.hidden = !mcpHintEl.textContent || (!isInstalled && mcpHintEl.textContent === defaultProbeHint)
  }
  if (!isInstalled) {
    renderMcpMarket()
    return
  }
  mcpRefreshEl?.classList.remove('is-loading')
  mcpListEl.textContent = ''
  const terms = mcpSearch.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const filtered = mcpServers.filter((server) => {
    if (!terms.length) return true
    const hay = `${server.serverName}\n${server.command || ''}\n${server.url || ''}\n${server.transport || ''}`.toLowerCase()
    return terms.every((term) => hay.includes(term))
  })
  if (!filtered.length) {
    const empty = document.createElement('div')
    empty.className = 'plugin-empty'
    empty.textContent = mcpServers.length ? t('没有匹配的 MCP 服务器。') : t('profile 的 cordis.patch.yml 和 MCP 管理器配置里还没有 MCP 服务器。点右上角「添加」写一台。')
    mcpListEl.append(empty)
    return
  }
  for (const server of filtered) mcpListEl.append(mcpRow(server))
}
mcpSubtabsEl?.addEventListener('click', (event) => {
  const btn = event.target.closest?.('[data-mcp-subtab]')
  if (!btn) return
  const next = btn.dataset.mcpSubtab || 'installed'
  if (next === mcpSubTab) return
  mcpSubTab = next
  if (mcpMarketErrorEl) mcpMarketErrorEl.hidden = true
  renderMcp()
  animateSubPane(next === 'installed' ? mcpListEl : mcpMarketPaneEl)
  if (next === 'curated' && !mcpMarketState.curatedLoaded) void loadMcpMarket()
  else if (next === 'market' && (!mcpMarketState.registryLoaded || mcpSearch.trim())) void loadMcpMarket()
})
if (mcpSearchEl) {
  mcpSearchEl.oninput = () => {
    mcpSearch = mcpSearchEl.value
    if (mcpSubTab === 'installed') {
      renderMcp()
      return
    }
    renderMcpMarket()
    if (mcpSubTab === 'market') {
      clearTimeout(mcpMarketState.searchTimer)
      mcpMarketState.searchTimer = setTimeout(() => {
        void loadMcpMarket()
      }, 250)
    }
  }
}

let mcpLoadSeq = 0
async function loadMcp() {
  const seq = ++mcpLoadSeq
  try {
    const query = instanceToolScope.profile ? `?profile=${encodeURIComponent(instanceToolScope.profile)}` : ''
    const data = await getJson(`/api/mcp${query}`, toolScopeOptions())
    if (seq !== mcpLoadSeq) return
    mcpServers = data.servers || []
    hydrateMcpProbes(data.probeResults)
    renderMcp()
    requestAnimationFrame(() => globalThis.syncSubtabPill?.(mcpSubtabsEl))
  } catch (error) {
    if (seq === mcpLoadSeq) setMcpHint(error.message)
  }
}

function syncMcpRows() {
  const stdio = mcpTransportEl.value !== 'streamable-http'
  for (const row of mcpDialogEl.querySelectorAll('[data-mcp-row]')) {
    row.hidden = stdio ? row.dataset.mcpRow !== 'stdio' : row.dataset.mcpRow !== 'http'
  }
}

let mcpOriginalCommand = null
const mcpDialogState = {
  isEdit: false,
  mode: 'form',
  server: null,
  forceReplace: false,
  adoptToInsert: false,
  rawLoaded: false,
  rawLoading: false,
  detailSeq: 0,
}

function setMcpDialogMode(nextMode) {
  const mode = nextMode === 'raw' ? 'raw' : 'form'
  mcpDialogState.mode = mode
  if (mcpDialogModesEl) {
    mcpDialogModesEl.querySelectorAll('[data-mcp-mode]').forEach((btn) => {
      const active = btn.dataset.mcpMode === mode
      btn.classList.toggle('is-active', active)
      btn.setAttribute('aria-selected', String(active))
    })
  }
  if (mcpFormPaneEl) mcpFormPaneEl.hidden = mode !== 'form'
  if (mcpRawPaneEl) mcpRawPaneEl.hidden = mode !== 'raw'
  const saveBtn = document.getElementById('mcpSave')
  if (saveBtn) {
    if (mode === 'raw') {
      saveBtn.textContent = t('保存原始 YAML')
      saveBtn.disabled = mcpDialogState.rawLoading
    } else if (mcpDialogState.adoptToInsert || mcpDialogState.forceReplace) {
      saveBtn.textContent = t('转为托管并保存')
      saveBtn.disabled = false
    } else {
      saveBtn.textContent = t('保存')
      saveBtn.disabled = false
    }
  }
}

function renderMcpPresetHints(envHints, headersHints) {
  if (!mcpPresetHintsEl) return
  mcpPresetHintsEl.textContent = ''
  const envList = Array.isArray(envHints) ? envHints : []
  const hdrList = Array.isArray(headersHints) ? headersHints : []
  if (!envList.length && !hdrList.length) {
    mcpPresetHintsEl.hidden = true
    return
  }
  const heading = document.createElement('div')
  heading.className = 'mcp-preset-hints-title'
  heading.textContent = t('配置参数说明')
  mcpPresetHintsEl.append(heading)
  const list = document.createElement('ul')
  list.className = 'mcp-preset-hints-list'
  for (const item of envList) {
    const li = document.createElement('li')
    const keyEl = document.createElement('code')
    keyEl.textContent = item.key
    const badgeEl = document.createElement('span')
    badgeEl.className = `plugin-market-tag${item.required ? ' is-warn' : ''}`
    badgeEl.textContent = item.required ? t('必填') : t('可选')
    li.append(keyEl, badgeEl)
    const descText = [item.label, item.placeholder ? t('示例：{example}', { example: item.placeholder }) : ''].filter(Boolean).join(' · ')
    if (descText) {
      const textEl = document.createElement('span')
      textEl.className = 'mcp-preset-hint-desc'
      textEl.textContent = descText
      li.append(textEl)
    }
    list.append(li)
  }
  for (const item of hdrList) {
    const li = document.createElement('li')
    const keyEl = document.createElement('code')
    keyEl.textContent = item.key
    const badgeEl = document.createElement('span')
    badgeEl.className = `plugin-market-tag${item.required ? ' is-warn' : ''}`
    badgeEl.textContent = item.required ? t('必填请求头') : t('可选请求头')
    li.append(keyEl, badgeEl)
    const descText = [item.label, item.placeholder ? t('示例：{example}', { example: item.placeholder }) : ''].filter(Boolean).join(' · ')
    if (descText) {
      const textEl = document.createElement('span')
      textEl.className = 'mcp-preset-hint-desc'
      textEl.textContent = descText
      li.append(textEl)
    }
    list.append(li)
  }
  mcpPresetHintsEl.append(list)
  mcpPresetHintsEl.hidden = false
}

async function fetchMcpRawDetailForDialog(server, seq) {
  mcpDialogState.rawLoading = true
  if (mcpRawPathEl) {
    mcpRawPathEl.textContent = t('正在读取原始 YAML…')
    mcpRawPathEl.hidden = false
  }
  if (mcpDialogState.mode === 'raw') {
    const saveBtn = document.getElementById('mcpSave')
    if (saveBtn) saveBtn.disabled = true
  }
  try {
    const params = new URLSearchParams()
    if (server.serverName) params.set('serverName', server.serverName)
    if (server.id) params.set('id', server.id)
    if (instanceToolScope.profile) params.set('profile', instanceToolScope.profile)
    const data = await getJson(`/api/mcp/detail?${params.toString()}`, toolScopeOptions())
    if (seq !== mcpDialogState.detailSeq) return
    mcpDialogState.rawLoaded = true
    if (mcpRawYamlEl) mcpRawYamlEl.value = typeof data?.rawYaml === 'string' ? data.rawYaml : ''
    if (mcpRawPathEl) {
      mcpRawPathEl.textContent = data?.patchPath ? t('配置文件：{path}', { path: data.patchPath }) : ''
      mcpRawPathEl.hidden = !mcpRawPathEl.textContent
    }
    if (data?.probe) storeMcpProbeResult(data.probe)
  } catch (error) {
    if (seq !== mcpDialogState.detailSeq) return
    if (mcpRawPathEl) {
      mcpRawPathEl.textContent = t('读取原始 YAML 失败：{error}', { error: error.message })
      mcpRawPathEl.hidden = false
    }
  } finally {
    if (seq === mcpDialogState.detailSeq) {
      mcpDialogState.rawLoading = false
      setMcpDialogMode(mcpDialogState.mode)
    }
  }
}

function openMcpDialog(server, { fromPreset = false, note = '', envHints = null, headersHints = null, preferredMode = '' } = {}) {
  const isEdit = Boolean(server) && !fromPreset
  const isOpaque = Boolean(isEdit && (server.editable === false || server.opaque || server.broken))
  const isTopLevel = Boolean(isEdit && server.source === 'profile' && server.inserted === false)
  mcpDialogState.isEdit = isEdit
  mcpDialogState.server = isEdit ? server : null
  mcpDialogState.forceReplace = isOpaque
  mcpDialogState.adoptToInsert = isTopLevel || isOpaque
  mcpDialogState.rawLoaded = false
  mcpDialogState.rawLoading = false
  const detailSeq = ++mcpDialogState.detailSeq

  mcpDialogEl.dataset.edit = isEdit ? server.serverName : ''
  // serverName 可能重复（手写条目的 serverName 不强制唯一），编辑时带上 id 才能精确定位
  mcpDialogEl.dataset.editId = isEdit ? (server.id || '') : ''
  document.getElementById('mcpDialogTitle').textContent = isEdit ? t('编辑 MCP 服务器') : t('添加 MCP 服务器')
  mcpNameEl.value = server?.serverName ?? ''
  mcpNameEl.disabled = isEdit
  mcpTransportEl.value = server?.transport === 'streamable-http' ? 'streamable-http' : 'stdio'
  // 直改 value 不会触发 change，触发器文案要手动同步（顺带把 i18n 后的选项文案刷上）
  syncUiSelect(mcpTransportEl)
  const quoteArg = (value) => /^[A-Za-z0-9_@./:=+-]+$/.test(String(value)) ? String(value) : JSON.stringify(String(value))
  mcpCommandEl.value = server?.command ? [server.command, ...(server.args || [])].map(quoteArg).join(' ') : ''
  // 文本框无法原样显示多行参数；用户没改命令时直接沿用 argv，避免编辑超时顺带改坏参数。
  mcpOriginalCommand = server ? { line: mcpCommandEl.value, command: server.command, args: server.args || [] } : null
  mcpUrlEl.value = server?.url ?? ''
  const envEntries = server?.env && typeof server.env === 'object' ? Object.entries(server.env) : []
  if (mcpEnvEl) mcpEnvEl.value = envEntries.map(([k, v]) => `${k}=${v ?? ''}`).join('\n')
  const hasHeaders = Boolean(server?.headers && Object.keys(server.headers).length)
  mcpHeadersEl.value = hasHeaders ? JSON.stringify(server.headers) : ''
  mcpTimeoutEl.value = server?.toolCallTimeoutMs ?? ''
  const hasHints = Boolean((Array.isArray(envHints) && envHints.length) || (Array.isArray(headersHints) && headersHints.length))
  resetMcpAdvanced(Boolean(hasHeaders || envEntries.length || server?.toolCallTimeoutMs || hasHints))
  renderMcpPresetHints(fromPreset ? envHints : null, fromPreset ? headersHints : null)

  if (mcpDialogBannerEl) {
    let bannerText = ''
    if (isOpaque && isTopLevel) {
      bannerText = t('这条配置写在顶层（在 dsh 中不会生效），且包含表单无法直接解析的高级写法。您可以切到「原始 YAML 编辑」保留原语法，或在「表单编辑（转为托管）」中核对参数并保存为标准托管条目。')
    } else if (isOpaque) {
      bannerText = t('这条配置包含表单无法直接解析的语法（{reason}）。建议在「原始 YAML 编辑」中直接修改以保留高级写法，或用表单重新保存覆盖为标准托管条目。', { reason: server.opaque || server.error || t('自定义 YAML 语法') })
    } else if (isTopLevel) {
      bannerText = t('这条配置位于配置文件顶层（未写入 insert 块），在 dsh 中可能不会生效。保存表单将自动转为生效的托管条目，或切换到「原始 YAML 编辑」手动调整。')
    }
    mcpDialogBannerEl.textContent = bannerText
    mcpDialogBannerEl.hidden = !bannerText
  }

  if (mcpDialogModesEl) {
    mcpDialogModesEl.hidden = !isEdit
    const formTabBtn = mcpDialogModesEl.querySelector('[data-mcp-mode="form"]')
    if (formTabBtn) {
      formTabBtn.textContent = (isOpaque || isTopLevel) ? t('表单编辑（转为托管）') : t('表单编辑')
    }
  }
  if (mcpRawYamlEl) mcpRawYamlEl.value = ''
  if (mcpRawPathEl) {
    mcpRawPathEl.textContent = ''
    mcpRawPathEl.hidden = true
  }

  if (note) {
    mcpDialogNoteEl.textContent = note
    mcpDialogNoteEl.hidden = false
  } else {
    mcpDialogNoteEl.hidden = true
  }
  syncMcpRows()
  const initialMode = isEdit ? (preferredMode || (isOpaque ? 'raw' : 'form')) : 'form'
  setMcpDialogMode(initialMode)
  if (isEdit) void fetchMcpRawDetailForDialog(server, detailSeq)
  showDialog(mcpDialogEl)
  if (!isEdit && !fromPreset) {
    mcpNameEl.focus()
  } else if (fromPreset) {
    if (mcpTransportEl.value === 'streamable-http') {
      if ((hasHeaders || (Array.isArray(headersHints) && headersHints.length)) && mcpHeadersEl) mcpHeadersEl.focus()
      else mcpUrlEl?.focus?.()
    } else if (envEntries.length && mcpEnvEl) {
      mcpEnvEl.focus()
    } else {
      mcpCommandEl?.focus?.()
    }
  } else if (initialMode === 'raw' && mcpRawYamlEl) {
    mcpRawYamlEl.focus()
  }
}

const closeMcpDialog = () => {
  mcpDialogState.detailSeq += 1
  void hideDialog(mcpDialogEl)
}
const noteInDialog = (text) => { mcpDialogNoteEl.textContent = text; mcpDialogNoteEl.hidden = !text }

async function saveMcp() {
  const button = document.getElementById('mcpSave')
  const targetName = mcpDialogEl.dataset.edit || mcpNameEl.value.trim()
  const targetId = mcpDialogEl.dataset.editId || ''

  if (mcpDialogState.mode === 'raw') {
    const rawYaml = String(mcpRawYamlEl?.value || '')
    if (!rawYaml.trim()) {
      noteInDialog(t('原始 YAML 不能为空'))
      return
    }
    button.disabled = true
    noteInDialog('')
    try {
      const payload = {
        ...(targetId ? { id: targetId } : {}),
        ...(targetName ? { serverName: targetName } : {}),
        rawYaml,
      }
      const data = await post('/api/mcp/save-raw', withToolProfile(payload), toolScopeOptions())
      clearMcpProbeFor({ id: targetId, serverName: targetName })
      if (data?.probeResults) hydrateMcpProbes(data.probeResults)
      mcpServers = data.servers || []
      closeMcpDialog()
      renderMcp()
      const notes = [...(data.warnings || [])]
      setMcpHint(notes.length ? notes.join('；') : t('{name} 已保存，dsh 在跑会热加载。', { name: targetName || t('MCP 服务器') }))
    } catch (error) {
      noteInDialog(error.message)
    } finally {
      button.disabled = false
    }
    return
  }

  const name = mcpNameEl.value.trim()
  const transport = mcpTransportEl.value
  const headers = mcpHeadersEl.value.trim()
  if (headers) {
    try {
      JSON.parse(headers)
    } catch {
      noteInDialog(t('请求头不是合法 JSON'))
      return
    }
  }
  let envLines
  if (transport === 'stdio' && mcpEnvEl) {
    envLines = mcpEnvEl.value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
    const bad = envLines.find((line) => line.indexOf('=') <= 0)
    if (bad) {
      noteInDialog(t('每行环境变量都要写 KEY=VALUE：{line}', { line: bad }))
      return
    }
  }
  const spec = {
    serverName: mcpDialogEl.dataset.edit || name,
    ...(targetId ? { id: targetId } : {}),
    transport,
    commandLine: transport === 'stdio' ? mcpCommandEl.value.trim() : undefined,
    ...(transport === 'stdio' && envLines !== undefined ? { env: envLines } : {}),
    url: transport === 'stdio' ? '' : mcpUrlEl.value.trim(),
    headers: transport === 'stdio' || !headers ? undefined : JSON.parse(headers),
    toolCallTimeoutMs: mcpTimeoutEl.value.trim() || undefined,
    ...(mcpDialogState.forceReplace ? { forceReplace: true } : {}),
    ...(mcpDialogState.adoptToInsert ? { adoptToInsert: true } : {}),
  }
  if (transport === 'stdio' && mcpOriginalCommand && mcpCommandEl.value === mcpOriginalCommand.line) {
    delete spec.commandLine
    spec.command = mcpOriginalCommand.command
    spec.args = mcpOriginalCommand.args
  }
  button.disabled = true
  noteInDialog('')
  try {
    const data = await post('/api/mcp/save', withToolProfile(spec), toolScopeOptions())
    clearMcpProbeFor({ id: targetId, serverName: spec.serverName })
    if (data?.probeResults) hydrateMcpProbes(data.probeResults)
    mcpServers = data.servers || []
    closeMcpDialog()
    renderMcp()
    const notes = [...(data.warnings || [])]
    setMcpHint(notes.length ? notes.join('；') : t('{name} 已保存，dsh 在跑会热加载。', { name: spec.serverName }))
  } catch (error) {
    noteInDialog(error.message)
  } finally {
    button.disabled = false
  }
}

document.getElementById('mcpAdd').onclick = () => openMcpDialog(null)
document.getElementById('mcpCancel').onclick = closeMcpDialog
if (mcpDialogCloseEl) mcpDialogCloseEl.onclick = closeMcpDialog
mcpDialogModesEl?.addEventListener('click', (event) => {
  const btn = event.target.closest?.('[data-mcp-mode]')
  if (!btn) return
  setMcpDialogMode(btn.dataset.mcpMode)
})
trapPackDialog(mcpDialogEl, closeMcpDialog)
mcpTransportEl.onchange = syncMcpRows
document.getElementById('mcpSave').onclick = saveMcp
const mcpAdvancedEl = document.getElementById('mcpAdvanced')
let mcpAdvancedMotion = null, mcpAdvancedOpening = null
function resetMcpAdvanced(open) {
  mcpAdvancedMotion?.cancel(); mcpAdvancedMotion = null; mcpAdvancedOpening = null
  mcpAdvancedEl.style.overflow = ''; mcpAdvancedEl.open = open
}
mcpAdvancedEl.querySelector('summary').onclick = (event) => {
  event.preventDefault()
  const opening = !(mcpAdvancedOpening ?? mcpAdvancedEl.open)
  const from = mcpAdvancedEl.getBoundingClientRect().height
  mcpAdvancedMotion?.cancel()
  if (isReducedMotion() || typeof mcpAdvancedEl.animate !== 'function') { resetMcpAdvanced(opening); return }
  mcpAdvancedEl.open = true
  mcpAdvancedEl.style.overflow = 'hidden'
  const target = opening ? mcpAdvancedEl.getBoundingClientRect().height : mcpAdvancedEl.querySelector('summary').getBoundingClientRect().height
  mcpAdvancedOpening = opening
  const animation = mcpAdvancedEl.animate([{ height: `${from}px` }, { height: `${target}px` }], { duration: MOTION.duration.disclosure, easing: MOTION.ease.standard, fill: 'both' })
  mcpAdvancedMotion = animation
  animation.finished.then(() => {
    if (mcpAdvancedMotion !== animation) return
    mcpAdvancedEl.open = opening; mcpAdvancedEl.style.overflow = ''; mcpAdvancedOpening = null; mcpAdvancedMotion = null; animation.cancel()
  }).catch(() => {})
}
document.getElementById('mcpRefresh').onclick = () => {
  if (mcpSubTab === 'installed') void loadMcp()
  else void loadMcpMarket({ refresh: true })
}

async function probeSingleMcp(server, { onStart } = {}) {
  const keys = mcpServerKeys(server)
  for (const key of keys) mcpProbingKeys.add(key)
  renderMcp()
  if (typeof onStart === 'function') onStart()
  try {
    const data = await post(
      '/api/mcp/probe',
      withToolProfile({ serverNames: [server.serverName], ...(server.id ? { id: server.id } : {}) }),
      toolScopeOptions(),
    )
    const results = Array.isArray(data?.results) ? data.results : []
    for (const item of results) storeMcpProbeResult(item)
    return results.find((item) => (server.id && item.id === server.id) || item.serverName === server.serverName) || results[0] || null
  } finally {
    for (const key of keys) mcpProbingKeys.delete(key)
    renderMcp()
  }
}

document.getElementById('mcpProbe').onclick = async () => {
  const button = document.getElementById('mcpProbe')
  button.disabled = true
  const activeKeys = []
  for (const server of mcpServers) {
    if (server.disabled || server.broken) continue
    for (const key of mcpServerKeys(server)) {
      mcpProbingKeys.add(key)
      activeKeys.push(key)
    }
  }
  renderMcp()
  setMcpHint(t('正在检测（真起进程 / 真连端点）…'))
  try {
    const data = await post('/api/mcp/probe', withToolProfile({}), toolScopeOptions())
    const results = data.results || []
    for (const item of results) storeMcpProbeResult(item)
    const ok = results.filter((item) => item.ok).length
    const failed = results.filter((item) => !item.ok)
    setMcpHint(failed.length
      ? t('{ok} 台可用，{bad} 台有问题：{list}', { ok, bad: failed.length, list: failed.map((item) => `${item.serverName}（${item.detail || item.stage}）`).join('；') })
      : t('{ok} 台都可用。', { ok }))
  } catch (error) {
    setMcpHint(error.message)
  } finally {
    for (const key of activeKeys) mcpProbingKeys.delete(key)
    button.disabled = false
    renderMcp()
  }
}

// ---- 统一详情弹窗渲染工具（MCP & 市场技能） ----
function appendDetailBadges(container, badges) {
  if (!container) return
  container.textContent = ''
  if (!badges.length) {
    container.hidden = true
    return
  }
  for (const item of badges) {
    const span = document.createElement('span')
    span.className = `plugin-status plugin-market-tag${item.tone ? ` ${item.tone}` : ''}`
    span.textContent = item.label
    if (item.title) span.title = item.title
    container.append(span)
  }
  container.hidden = false
}

function appendDetailMetaGrid(container, entries) {
  if (!container) return
  container.textContent = ''
  const valid = entries.filter((entry) => entry && entry.value)
  if (!valid.length) {
    container.hidden = true
    return
  }
  for (const entry of valid) {
    const cell = document.createElement('div')
    cell.className = `tool-detail-meta-item${entry.wide ? ' is-wide' : ''}`
    const label = document.createElement('span')
    label.className = 'tool-detail-meta-label'
    label.textContent = entry.label
    const val = document.createElement(entry.mono ? 'code' : 'span')
    val.className = `tool-detail-meta-value${entry.mono ? ' is-mono' : ''}`
    val.textContent = entry.value
    cell.append(label, val)
    container.append(cell)
  }
  container.hidden = false
}

function appendDetailChipsSection(container, titleText, chips) {
  if (!container) return
  container.textContent = ''
  const list = Array.isArray(chips) ? chips.filter(Boolean) : []
  if (!list.length) {
    container.hidden = true
    return
  }
  const head = document.createElement('div')
  head.className = 'tool-detail-section-head'
  const title = document.createElement('span')
  title.className = 'tool-detail-section-title'
  title.textContent = titleText
  head.append(title)
  const wrap = document.createElement('div')
  wrap.className = 'tool-detail-chips'
  for (const text of list) {
    const chip = document.createElement('span')
    chip.className = 'tool-detail-chip'
    chip.textContent = String(text)
    wrap.append(chip)
  }
  container.append(head, wrap)
  container.hidden = false
}

function appendMcpConfigHintsSection(container, { envHints = [], headersHints = [], installedEnv = null, installedHeaders = null } = {}) {
  if (!container) return
  container.textContent = ''
  const rows = []
  for (const item of envHints) {
    rows.push({
      key: item.key,
      badge: item.required ? t('必填环境变量') : t('可选环境变量'),
      warn: item.required,
      desc: [item.label, item.placeholder ? t('示例：{example}', { example: item.placeholder }) : ''].filter(Boolean).join(' · '),
    })
  }
  if (!envHints.length && installedEnv && typeof installedEnv === 'object') {
    for (const key of Object.keys(installedEnv)) {
      rows.push({
        key,
        badge: t('环境变量'),
        warn: false,
        desc: installedEnv[key] ? '••••••' : t('未设置'),
      })
    }
  }
  for (const item of headersHints) {
    rows.push({
      key: item.key,
      badge: item.required ? t('必填请求头') : t('可选请求头'),
      warn: item.required,
      desc: [item.label, item.placeholder ? t('示例：{example}', { example: item.placeholder }) : ''].filter(Boolean).join(' · '),
    })
  }
  if (!headersHints.length && installedHeaders && typeof installedHeaders === 'object') {
    for (const key of Object.keys(installedHeaders)) {
      rows.push({
        key,
        badge: t('请求头'),
        warn: false,
        desc: installedHeaders[key] ? '••••••' : '',
      })
    }
  }
  if (!rows.length) {
    container.hidden = true
    return
  }
  const head = document.createElement('div')
  head.className = 'tool-detail-section-head'
  const title = document.createElement('span')
  title.className = 'tool-detail-section-title'
  title.textContent = t('环境变量与请求头配置')
  head.append(title)
  const list = document.createElement('div')
  list.className = 'tool-detail-kv-list'
  for (const row of rows) {
    const item = document.createElement('div')
    item.className = 'tool-detail-kv-row'
    const keyEl = document.createElement('code')
    keyEl.textContent = row.key
    const badgeEl = document.createElement('span')
    badgeEl.className = `plugin-market-tag${row.warn ? ' is-warn' : ''}`
    badgeEl.textContent = row.badge
    item.append(keyEl, badgeEl)
    if (row.desc) {
      const descEl = document.createElement('span')
      descEl.className = 'tool-detail-kv-desc'
      descEl.textContent = row.desc
      item.append(descEl)
    }
    list.append(item)
  }
  container.append(head, list)
  container.hidden = false
}

async function openMcpDetailModal({ server = null, marketItem = null } = {}) {
  const modal = globalThis.toolDetailModal
  if (!modal?.el) return
  const seq = modal.nextSeq()
  modal.reset()

  const english = isEnglishUi()
  let activeServer = server || (marketItem ? findInstalledMcpByName(marketItem.name || marketItem.installConfig?.name) : null)
  let curatedMeta = marketItem || (activeServer ? findCuratedMcpMeta(activeServer) : null)
  let patchPath = ''
  let rawYaml = ''

  const paintMcpDetail = () => {
    if (!modal.isCurrent(seq)) return
    const cfg = curatedMeta ? resolveMcpInstallConfig(curatedMeta) : null
    const transport = activeServer?.transport || cfg?.transport || 'stdio'
    const isHttp = transport === 'streamable-http'
    const probe = activeServer ? getMcpProbe(activeServer) : null
    const status = activeServer ? mcpReadinessStatus(activeServer) : 'unknown'
    const iconTone = activeServer?.broken ? 'amber' : (curatedMeta?.tone || (isHttp ? 'cyan' : toneForCardName(activeServer?.serverName || curatedMeta?.name || '')))
    const explicitLucide = typeof curatedMeta?.icon === 'string' && /^lucide-[a-z0-9-]+$/i.test(curatedMeta.icon) ? curatedMeta.icon : ''
    const fallbackIcon = activeServer?.broken ? 'lucide-triangle-alert' : (explicitLucide || (isHttp ? 'lucide-globe' : 'lucide-terminal'))
    const iconHost = document.getElementById('toolDetailIcon')
    if (iconHost) {
      iconHost.textContent = ''
      if (activeServer) {
        iconHost.append(createMcpIconWithDot({
          iconUrl: activeServer.icon || (explicitLucide ? '' : curatedMeta?.icon || ''),
          fallbackIcon,
          tone: iconTone,
          status,
          probe,
        }))
      } else {
        iconHost.append(createIconNode({
          iconUrl: explicitLucide ? '' : curatedMeta?.icon || '',
          fallbackIcon,
          tone: iconTone,
        }))
      }
    }

    const titleText = activeServer
      ? (curatedMeta ? `${activeServer.serverName} · ${(english && (curatedMeta.displayNameEn || curatedMeta.titleEn)) || curatedMeta.displayName || curatedMeta.title || activeServer.serverName}` : activeServer.serverName)
      : ((english && (curatedMeta?.displayNameEn || curatedMeta?.titleEn)) || curatedMeta?.displayName || curatedMeta?.title || curatedMeta?.name || '')
    const titleEl = document.getElementById('toolDetailTitle')
    if (titleEl) titleEl.textContent = titleText

    const verEl = document.getElementById('toolDetailVersion')
    const starsText = formatStarsBadge(curatedMeta?.stars)
    const verText = curatedMeta?.version ? `v${curatedMeta.version}` : starsText
    if (verEl) {
      verEl.textContent = verText
      verEl.hidden = !verText
    }

    const badges = []
    badges.push({ label: transportLabel(transport), tone: isHttp ? 'is-official' : '' })
    const catTitle = mcpCategoryTitle(curatedMeta?.category)
    if (catTitle) badges.push({ label: catTitle })
    const curatedBadge = (english && curatedMeta?.badgeEn) || curatedMeta?.badge || ''
    if (curatedBadge) {
      const bTone = (curatedBadge === '官方' || curatedBadge === 'Official') ? 'is-official' : (curatedBadge === '推荐' || curatedBadge === 'Recommended' || curatedBadge === 'Featured') ? 'is-star' : 'is-ready'
      badges.push({ label: curatedBadge, tone: bTone })
    }
    if (activeServer?.source === 'profile') badges.push({ label: t('配置文件') })
    if (activeServer?.source === 'manager') badges.push({ label: t('MCP 管理器') })
    if (activeServer?.source === 'profile' && activeServer.inserted === false) badges.push({ label: t('未生效（顶层）'), tone: 'is-warn' })
    if (activeServer?.broken) badges.push({ label: t('条目损坏'), tone: 'is-warn' })
    else if (activeServer?.opaque || activeServer?.editable === false) badges.push({ label: t('无法表单编辑'), tone: 'is-warn' })
    if (activeServer?.disabled) badges.push({ label: t('已停用') })
    appendDetailBadges(document.getElementById('toolDetailBadges'), badges)

    const subEl = document.getElementById('toolDetailSub')
    const subText = patchPath || curatedMeta?.packageName || curatedMeta?.id || ''
    if (subEl) {
      subEl.textContent = subText
      subEl.hidden = !subText
    }

    const extEl = document.getElementById('toolDetailExternal')
    const extHref = safeExternalHref(curatedMeta?.repo || curatedMeta?.homepage)
    if (extEl) {
      if (extHref) {
        extEl.href = extHref
        extEl.hidden = false
      } else {
        extEl.hidden = true
      }
    }

    const descEl = document.getElementById('toolDetailDesc')
    const fullDesc = (english && (curatedMeta?.descriptionEn || curatedMeta?.summaryEn))
      || curatedMeta?.description || curatedMeta?.summary
      || (activeServer?.broken ? (activeServer.error || t('补丁层里这行读不出来，删掉重加一次即可')) : '')
    if (descEl) {
      descEl.textContent = fullDesc
      descEl.hidden = !fullDesc
    }

    const cmdText = activeServer?.command
      ? [activeServer.command, ...(activeServer.args || [])].join(' ')
      : (cfg?.command ? [cfg.command, ...(cfg.args || [])].join(' ') : '')
    const urlText = activeServer?.url || cfg?.url || ''
    const metaEntries = [
      { label: t('连接方式'), value: isHttp ? t('远程地址 (Streamable HTTP)') : t('本机命令 (stdio)') },
      cmdText ? { label: t('启动命令'), value: cmdText, mono: true, wide: true } : null,
      urlText ? { label: t('服务地址'), value: urlText, mono: true, wide: true } : null,
      activeServer?.toolCallTimeoutMs ? { label: t('超时时间'), value: `${activeServer.toolCallTimeoutMs} ms` } : null,
      starsText ? { label: t('GitHub 星标'), value: starsText } : null,
      curatedMeta?.requires ? { label: t('前置依赖'), value: curatedMeta.requires } : null,
      patchPath ? { label: t('配置文件'), value: patchPath, mono: true, wide: true } : null,
    ]
    appendDetailMetaGrid(document.getElementById('toolDetailMeta'), metaEntries)

    const probeSection = document.getElementById('toolDetailProbeSection')
    if (probeSection) {
      probeSection.textContent = ''
      if (activeServer) {
        const box = document.createElement('div')
        box.className = 'tool-detail-probe-card'
        const top = document.createElement('div')
        top.className = 'tool-detail-probe-top'
        const statusWrap = document.createElement('div')
        statusWrap.className = 'tool-detail-probe-status'
        const dot = document.createElement('span')
        dot.className = 'mcp-status-dot is-inline'
        dot.dataset.mcpStatus = status
        const statusText = document.createElement('strong')
        statusText.textContent = mcpStatusLabel(status, probe)
        statusWrap.append(dot, statusText)
        if (probe?.serverInfo?.name) {
          const infoEl = document.createElement('span')
          infoEl.className = 'tool-detail-probe-meta'
          infoEl.textContent = [probe.serverInfo.name, probe.serverInfo.version].filter(Boolean).join(' ')
          statusWrap.append(infoEl)
        }
        const probeBtn = document.createElement('button')
        probeBtn.type = 'button'
        probeBtn.className = 'ghost tool-detail-probe-btn'
        probeBtn.disabled = status === 'probing' || Boolean(activeServer.disabled) || Boolean(activeServer.broken)
        probeBtn.textContent = status === 'probing' ? t('探测中…') : t('立即探测')
        probeBtn.onclick = async () => {
          const errorEl = document.getElementById('toolDetailError')
          if (errorEl) { errorEl.textContent = ''; errorEl.hidden = true }
          try {
            await probeSingleMcp(activeServer, { onStart: paintMcpDetail })
          } catch (error) {
            if (modal.isCurrent(seq) && errorEl) {
              errorEl.textContent = error.message
              errorEl.hidden = false
            }
          } finally {
            paintMcpDetail()
          }
        }
        top.append(statusWrap, probeBtn)
        box.append(top)

        if (status === 'error' && (probe?.detail || probe?.stderr)) {
          const errLine = document.createElement('p')
          errLine.className = 'tool-detail-probe-err'
          errLine.textContent = probe.detail || probe.stderr
          box.append(errLine)
        }
        if (Array.isArray(probe?.tools) && probe.tools.length) {
          const toolsLabel = document.createElement('div')
          toolsLabel.className = 'tool-detail-probe-sub'
          toolsLabel.textContent = t('已发现 {n} 个工具', { n: probe.tools.length })
          const chips = document.createElement('div')
          chips.className = 'tool-detail-chips'
          for (const toolName of probe.tools) {
            const chip = document.createElement('span')
            chip.className = 'tool-detail-chip is-mono'
            chip.textContent = typeof toolName === 'string' ? toolName : (toolName?.name || '')
            if (chip.textContent) chips.append(chip)
          }
          box.append(toolsLabel, chips)
        }
        probeSection.append(box)
        probeSection.hidden = false
      } else {
        probeSection.hidden = true
      }
    }

    const previewTools = (english && Array.isArray(curatedMeta?.toolsPreviewEn) && curatedMeta.toolsPreviewEn.length)
      ? curatedMeta.toolsPreviewEn
      : (Array.isArray(curatedMeta?.toolsPreview) ? curatedMeta.toolsPreview : [])
    appendDetailChipsSection(document.getElementById('toolDetailHighlights'), t('核心能力亮点'), previewTools)

    appendMcpConfigHintsSection(document.getElementById('toolDetailConfigHints'), {
      envHints: cfg?.envHints || [],
      headersHints: cfg?.headersHints || [],
      installedEnv: activeServer?.env || null,
      installedHeaders: activeServer?.headers || null,
    })

    const yamlBox = document.getElementById('toolDetailYamlBox')
    const yamlContent = document.getElementById('toolDetailYamlContent')
    if (yamlBox && yamlContent) {
      if (activeServer && rawYaml) {
        yamlContent.textContent = rawYaml
        yamlBox.hidden = false
      } else {
        yamlBox.hidden = true
      }
    }

    const footer = document.getElementById('toolDetailFooter')
    if (footer) {
      footer.textContent = ''
      if (activeServer) {
        const removeBtn = document.createElement('button')
        removeBtn.type = 'button'
        removeBtn.className = 'ghost danger'
        removeBtn.textContent = t('删除')
        const removable = activeServer.removable !== false
        removeBtn.disabled = !removable
        removeBtn.title = removable ? '' : t('这条 MCP 由上层配置提供，不能在这里删除；可以停用')
        removeBtn.onclick = async () => {
          removeBtn.disabled = true
          try {
            const data = await post('/api/mcp/remove', withToolProfile({ serverName: activeServer.serverName, id: activeServer.id }), toolScopeOptions())
            clearMcpProbeFor(activeServer)
            mcpServers = data.servers || []
            renderMcp()
            setMcpHint(t('已删除 {name}。dsh 在跑会热加载。', { name: activeServer.serverName }))
            modal.close()
          } catch (error) {
            const errEl = document.getElementById('toolDetailError')
            if (errEl) { errEl.textContent = error.message; errEl.hidden = false }
            removeBtn.disabled = false
          }
        }

        const toggleBtn = document.createElement('button')
        toggleBtn.type = 'button'
        toggleBtn.className = 'ghost'
        toggleBtn.disabled = activeServer.broken === true || activeServer.toggleable === false
        toggleBtn.textContent = activeServer.disabled ? t('启用') : t('停用')
        toggleBtn.onclick = async () => {
          toggleBtn.disabled = true
          try {
            const nextEnabled = Boolean(activeServer.disabled)
            const data = await post('/api/mcp/toggle', withToolProfile({ serverName: activeServer.serverName, id: activeServer.id, enabled: nextEnabled }), toolScopeOptions())
            mcpServers = data.servers || []
            activeServer = mcpServers.find((item) => (activeServer.id && item.id === activeServer.id) || item.serverName === activeServer.serverName) || activeServer
            renderMcp()
            paintMcpDetail()
          } catch (error) {
            const errEl = document.getElementById('toolDetailError')
            if (errEl) { errEl.textContent = error.message; errEl.hidden = false }
            toggleBtn.disabled = activeServer.broken === true || activeServer.toggleable === false
          }
        }

        const editBtn = document.createElement('button')
        editBtn.type = 'button'
        editBtn.className = 'primary'
        editBtn.textContent = t('编辑')
        editBtn.onclick = async () => {
          const target = activeServer
          await modal.closeAsync()
          openMcpDialog(target)
        }

        const closeBtn = document.createElement('button')
        closeBtn.type = 'button'
        closeBtn.className = 'ghost'
        closeBtn.textContent = t('关闭')
        closeBtn.onclick = () => modal.close()
        footer.append(removeBtn, toggleBtn, closeBtn, editBtn)
      } else if (curatedMeta) {
        const closeBtn = document.createElement('button')
        closeBtn.type = 'button'
        closeBtn.className = 'ghost'
        closeBtn.textContent = t('关闭')
        closeBtn.onclick = () => modal.close()

        const installBtn = document.createElement('button')
        installBtn.type = 'button'
        installBtn.className = 'primary'
        const isInstalling = mcpMarketState.installingId === curatedMeta.id
        installBtn.disabled = Boolean(mcpMarketState.installingId)
        installBtn.textContent = isInstalling ? t('正在安装…') : (cfg?.needsConfig ? t('配置并安装') : t('安装'))
        installBtn.onclick = async () => {
          if (cfg?.needsConfig) {
            await modal.closeAsync()
            void installOrConfigureMcpMarketItem(curatedMeta)
            return
          }
          installBtn.disabled = true
          installBtn.textContent = t('正在安装…')
          try {
            await installOrConfigureMcpMarketItem(curatedMeta)
            activeServer = findInstalledMcpByName(cfg?.serverName || curatedMeta.name)
            paintMcpDetail()
          } catch (error) {
            const errEl = document.getElementById('toolDetailError')
            if (errEl) { errEl.textContent = error.message; errEl.hidden = false }
            installBtn.disabled = false
            installBtn.textContent = t('安装')
          }
        }
        footer.append(closeBtn, installBtn)
      }
    }
  }

  modal.open()
  paintMcpDetail()

  if (activeServer) {
    try {
      const params = new URLSearchParams()
      if (activeServer.serverName) params.set('serverName', activeServer.serverName)
      if (activeServer.id) params.set('id', activeServer.id)
      if (instanceToolScope.profile) params.set('profile', instanceToolScope.profile)
      const data = await getJson(`/api/mcp/detail?${params.toString()}`, toolScopeOptions())
      if (!modal.isCurrent(seq)) return
      if (data?.server) activeServer = { ...activeServer, ...data.server }
      if (data?.patchPath) patchPath = data.patchPath
      if (typeof data?.rawYaml === 'string') rawYaml = data.rawYaml
      if (data?.probe) storeMcpProbeResult(data.probe)
      if (data?.curatedMeta && !curatedMeta) curatedMeta = data.curatedMeta
      paintMcpDetail()
    } catch {
      // 详情补充拉取失败时保留已渲染的基础信息，不打断查看
    }
  }
}

// ---- 技能：~/.dsh/skills 与 ~/.agents/skills ----
const skillListEl = document.getElementById('skillList')
const skillHintEl = document.getElementById('skillHint')
const skillSubEl = document.getElementById('skillSub')
const skillSubtabsEl = document.getElementById('skillSubtabs')
const skillTotalCountEl = document.getElementById('skillTotalCount')
const skillSearchEl = document.getElementById('skillSearch')
const skillMarketPaneEl = document.getElementById('skillMarketPane')
const skillMarketListEl = document.getElementById('skillMarketList')
const skillMarketErrorEl = document.getElementById('skillMarketError')
const skillRefreshEl = document.getElementById('skillRefresh')
let skillItems = []
let skillSubTab = 'installed'
let skillSearch = ''
const skillMarketState = {
  curatedCategories: [],
  curatedItems: [],
  curatedLoaded: false,
  marketItems: [],
  marketLoaded: false,
  marketTotal: 0,
  page: 0,
  hasMore: false,
  loading: false,
  loadingMore: false,
  error: '',
  installingKey: '',
  seq: 0,
  searchTimer: 0,
}
function syncSkillSubtabs() {
  skillSubtabsEl?.querySelectorAll('[data-skill-subtab]').forEach((button) => {
    const active = button.dataset.skillSubtab === skillSubTab
    button.classList.toggle('is-active', active)
    button.setAttribute('aria-selected', String(active))
  })
  globalThis.syncSubtabPill?.(skillSubtabsEl)
}
async function openSkillDetail(skill) {
  const modal = globalThis.toolDetailModal
  if (!modal?.el || !skill) return
  const seq = modal.nextSeq()
  modal.reset()

  let currentSkill = skill
  const paintInstalledSkillDetail = () => {
    if (!modal.isCurrent(seq)) return
    const displayName = currentSkill.name || currentSkill.dirName
    const isBroken = !currentSkill.frontmatterOk
    const isAgents = currentSkill.root === 'agents'
    const iconTone = isBroken ? 'amber' : toneForCardName(displayName)
    const iconId = isBroken ? 'lucide-triangle-alert' : (isAgents ? 'lucide-book-open' : 'lucide-sparkles')

    const iconHost = document.getElementById('toolDetailIcon')
    if (iconHost) {
      iconHost.textContent = ''
      iconHost.append(createIconNode({ fallbackIcon: iconId, tone: iconTone }))
    }
    const titleEl = document.getElementById('toolDetailTitle')
    if (titleEl) titleEl.textContent = displayName

    const badges = [
      { label: isAgents ? '.agents' : '.dsh', tone: isAgents ? 'is-official' : '' },
      ...(currentSkill.linked ? [{ label: t('符号链接') }] : []),
      ...(isBroken ? [{ label: t('frontmatter 有问题'), tone: 'is-warn' }] : []),
      ...(currentSkill.disableModelInvocation ? [{ label: t('已停用') }] : []),
    ]
    appendDetailBadges(document.getElementById('toolDetailBadges'), badges)

    const subEl = document.getElementById('toolDetailSub')
    const pathText = currentSkill.file || currentSkill.relPath || ''
    if (subEl) {
      subEl.textContent = pathText
      subEl.hidden = !pathText
    }

    const descEl = document.getElementById('toolDetailDesc')
    const descText = currentSkill.frontmatterOk ? (currentSkill.description || '') : (currentSkill.frontmatterIssue || '')
    if (descEl) {
      descEl.textContent = descText
      descEl.hidden = !descText
    }

    appendDetailMetaGrid(document.getElementById('toolDetailMeta'), [
      { label: t('保存目录'), value: isAgents ? '.agents / skills' : '.dsh / skills', mono: true },
      { label: t('状态'), value: isBroken ? t('frontmatter 有问题') : (currentSkill.disableModelInvocation ? t('已停用') : t('已启用')) },
      pathText ? { label: t('文件路径'), value: pathText, mono: true, wide: true } : null,
    ])

    const footer = document.getElementById('toolDetailFooter')
    if (footer) {
      footer.textContent = ''
      const errEl = document.getElementById('toolDetailError')
      const showModalError = (msg) => {
        if (errEl) { errEl.textContent = msg; errEl.hidden = !msg }
      }

      const deleteBtn = document.createElement('button')
      deleteBtn.type = 'button'
      deleteBtn.className = 'ghost danger'
      deleteBtn.textContent = currentSkill.linked ? t('移除链接') : t('删除')
      deleteBtn.onclick = async () => {
        showModalError('')
        deleteBtn.disabled = true
        try {
          if (!await appConfirm(t(currentSkill.linked ? '移除技能「{name}」的链接？原始文件会保留。' : '删除技能「{name}」及其目录内的资源？此操作无法撤销。', { name: displayName }), { title: t('删除技能 {name}', { name: displayName }) })) return
          renderSkills(await post('/api/skills/delete', withToolProfile({ root: currentSkill.root, path: currentSkill.relPath }), toolScopeOptions()))
          skillHintEl.textContent = t('已删除 {name}。dsh 在跑会热加载。', { name: displayName })
          if (modal.isCurrent(seq)) modal.close()
        } catch (error) {
          showModalError(error.message)
        } finally {
          deleteBtn.disabled = false
        }
      }
      footer.append(deleteBtn)

      if (!isBroken) {
        const toggleBtn = document.createElement('button')
        toggleBtn.type = 'button'
        toggleBtn.className = 'ghost'
        toggleBtn.textContent = currentSkill.disableModelInvocation ? t('启用') : t('停用')
        toggleBtn.onclick = async () => {
          showModalError('')
          toggleBtn.disabled = true
          try {
            const nextEnabled = Boolean(currentSkill.disableModelInvocation)
            const data = await post('/api/skills/toggle', withToolProfile({ root: currentSkill.root, path: currentSkill.relPath, enabled: nextEnabled }), toolScopeOptions())
            renderSkills(data)
            const refreshed = skillItems.find((one) => one.root === currentSkill.root && one.relPath === currentSkill.relPath)
            if (refreshed) currentSkill = refreshed
            else currentSkill = { ...currentSkill, disableModelInvocation: !nextEnabled }
            if (modal.isCurrent(seq)) paintInstalledSkillDetail()
          } catch (error) {
            showModalError(error.message)
            toggleBtn.disabled = false
          }
        }
        footer.append(toggleBtn)
      }

      const closeBtn = document.createElement('button')
      closeBtn.type = 'button'
      closeBtn.className = 'ghost'
      closeBtn.textContent = t('关闭')
      closeBtn.onclick = () => modal.close()
      footer.append(closeBtn)
    }
  }

  modal.open()
  paintInstalledSkillDetail()
  if (typeof modal.setDocLoading === 'function') {
    modal.setDocLoading({
      title: 'SKILL.md',
      statusText: t('正在读取 SKILL.md…'),
      loadingText: t('正在读取 SKILL.md…'),
    })
  } else {
    const docSection = document.getElementById('toolDetailDocSection')
    const docContent = document.getElementById('toolDetailDocContent')
    if (docSection) docSection.hidden = false
    if (docContent) docContent.textContent = t('正在读取…')
  }

  try {
    const params = new URLSearchParams({ root: skill.root, path: skill.relPath, ...(instanceToolScope.profile ? { profile: instanceToolScope.profile } : {}) })
    const data = await getJson(`/api/skills/detail?${params}`, toolScopeOptions())
    if (!modal.isCurrent(seq)) return
    const mdText = String(data?.content || '')
    if (typeof modal.setDocContent === 'function') {
      modal.setDocContent({
        title: 'SKILL.md',
        markdown: mdText,
        emptyText: t('暂无 SKILL.md 内容。'),
      })
    } else {
      const docContent = document.getElementById('toolDetailDocContent')
      if (docContent) docContent.textContent = mdText || t('暂无 SKILL.md 内容。')
    }
  } catch (error) {
    if (!modal.isCurrent(seq)) return
    const errText = t('读取 SKILL.md 失败：{error}', { error: error.message })
    if (typeof modal.setDocContent === 'function') {
      modal.setDocContent({ title: 'SKILL.md', errorText: errText })
    } else {
      const docContent = document.getElementById('toolDetailDocContent')
      if (docContent) docContent.textContent = errText
    }
  }
}

const skillInstallDialogEl = document.getElementById('skillInstallDialog')
const skillInspectEl = document.getElementById('skillInspect')
const skillInstallGoEl = document.getElementById('skillInstallGo')
const skillImportListEl = document.getElementById('skillImportList')
const skillInstallErrorEl = document.getElementById('skillInstallError')
let skillSourceMode = 'github', skillImportToken = '', skillImportBusy = false, skillLocalFiles = [], skillLocalZip = null
function resetSkillImport() {
  skillImportToken = ''; skillImportListEl.replaceChildren(); skillImportListEl.hidden = true
  skillInstallGoEl.disabled = true
  document.getElementById('skillInspectHint').textContent = ''
  skillInstallErrorEl.textContent = ''
}
function positionSkillInspect() {
  const parent = document.getElementById(skillSourceMode === 'github' ? 'skillGithubFields' : 'skillLocalFields')
  parent.append(skillInspectEl)
  skillInspectEl.classList.toggle('is-local-source', skillSourceMode === 'local')
}
function animateSkillPart(element) {
  if (isReducedMotion()) return
  element.animate([{ opacity: 0, transform: 'translateY(5px)' }, { opacity: 1, transform: 'translateY(0)' }], { duration: MOTION.duration.fast, easing: MOTION.ease.standard })
}
positionSkillInspect()
function selectedSkillImports() { return [...skillImportListEl.querySelectorAll('input:checked')].map((input) => input.value) }
function setSkillImportBusy(busy) {
  skillImportBusy = busy
  skillInspectEl.classList.toggle('loading', busy)
  skillInstallGoEl.classList.toggle('loading', busy && Boolean(skillImportToken))
  for (const element of document.querySelectorAll('#skillSource, #skillRef, [data-skill-source], #skillChooseFolder, #skillChooseZip, #skillInspect')) element.disabled = busy
  skillInstallGoEl.disabled = busy || !skillImportToken || !selectedSkillImports().length
}
async function closeSkillInstall() {
  if (skillImportBusy) return
  if (await hideDialog(skillInstallDialogEl)) document.getElementById('skillAdd').focus()
}
document.getElementById('skillAdd').onclick = () => {
  resetSkillImport(); showDialog(skillInstallDialogEl)
  if (skillSourceMode === 'github') document.getElementById('skillSource').focus()
  else document.getElementById('skillChooseFolder').focus()
}
document.getElementById('skillInstallCancel').onclick = closeSkillInstall
document.getElementById('skillInstallClose').onclick = closeSkillInstall
trapPackDialog(skillInstallDialogEl, closeSkillInstall)
document.querySelectorAll('[data-skill-source]').forEach((button) => {
  button.onclick = () => {
    if (skillImportBusy) return
    skillSourceMode = button.dataset.skillSource; resetSkillImport()
    document.querySelectorAll('[data-skill-source]').forEach((one) => one.setAttribute('aria-pressed', String(one === button)))
    document.getElementById('skillGithubFields').hidden = skillSourceMode !== 'github'
    document.getElementById('skillLocalFields').hidden = skillSourceMode !== 'local'
    positionSkillInspect(); animateSkillPart(document.getElementById(skillSourceMode === 'github' ? 'skillGithubFields' : 'skillLocalFields'))
  }
})
for (const id of ['skillSource', 'skillRef']) document.getElementById(id).oninput = resetSkillImport
document.getElementById('skillChooseFolder').onclick = () => document.getElementById('skillFolderFiles').click()
document.getElementById('skillChooseZip').onclick = () => document.getElementById('skillZipFile').click()
document.getElementById('skillFolderFiles').onchange = (event) => {
  skillLocalFiles = [...event.target.files].filter((file) => !file.webkitRelativePath.split('/').some((part) => part === '.git' || part === 'node_modules'))
  skillLocalZip = null; resetSkillImport()
  document.getElementById('skillLocalName').textContent = t('已选择 {n} 个文件', { n: skillLocalFiles.length })
}
document.getElementById('skillZipFile').onchange = (event) => {
  skillLocalZip = event.target.files[0] || null; skillLocalFiles = []; resetSkillImport()
  document.getElementById('skillLocalName').textContent = skillLocalZip?.name || ''
}
function fileBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result).split(',')[1])
    reader.onerror = () => reject(new Error(t('文件读取失败')))
    reader.readAsDataURL(file)
  })
}
skillInspectEl.onclick = async () => {
  if (skillImportBusy) return
  resetSkillImport(); setSkillImportBusy(true)
  document.getElementById('skillInspectHint').textContent = t('正在检查技能…')
  try {
    let payload
    if (skillSourceMode === 'github') payload = { source: document.getElementById('skillSource').value.trim(), ref: document.getElementById('skillRef').value.trim() }
    else if (skillLocalZip) {
      if (skillLocalZip.size > 32 * 1024 * 1024) throw new Error(t('ZIP 最大 32 MB'))
      payload = { zip: await fileBase64(skillLocalZip) }
    } else {
      if (!skillLocalFiles.length) throw new Error(t('请先选择技能文件夹或 ZIP'))
      if (skillLocalFiles.length > 2000 || skillLocalFiles.reduce((sum, file) => sum + file.size, 0) > 16 * 1024 * 1024 || skillLocalFiles.some((file) => file.size > 2 * 1024 * 1024)) throw new Error(t('技能包过大：单文件最多 2 MB，总计最多 16 MB，2000 个文件'))
      payload = { files: [] }
      for (const file of skillLocalFiles) payload.files.push({ path: file.webkitRelativePath || file.name, base64: await fileBase64(file) })
    }
    const data = await post('/api/skills/preview', payload, toolScopeOptions())
    skillImportToken = data.token
    skillImportListEl.innerHTML = data.skills.map((skill) => `<label class="skill-import-choice"><input type="checkbox" value="${escapeHtml(skill.id)}" ${skill.issue ? 'disabled' : 'checked'} /><span><strong>${escapeHtml(skill.name)}</strong><small>${escapeHtml(skill.description)}</small><small>${escapeHtml(t('{n} 个文件', { n: skill.fileCount }))}</small>${skill.issue ? `<small class="skill-import-issue">${escapeHtml(skill.issue)}</small>` : ''}</span></label>`).join('')
    skillImportListEl.hidden = false
    animateSkillPart(skillImportListEl)
    skillImportListEl.onchange = () => { skillInstallGoEl.disabled = skillImportBusy || !selectedSkillImports().length }
    document.getElementById('skillInspectHint').textContent = t('找到 {n} 个技能', { n: data.skills.length })
  } catch (error) {
    skillInstallErrorEl.textContent = error.message
    document.getElementById('skillInspectHint').textContent = ''
  } finally { setSkillImportBusy(false) }
}
document.getElementById('skillInstallForm').onsubmit = async (event) => {
  event.preventDefault()
  if (skillImportBusy || !skillImportToken) return
  const selected = selectedSkillImports(); if (!selected.length) return
  setSkillImportBusy(true); skillInstallErrorEl.textContent = ''
  try {
    const data = await post('/api/skills/install', withToolProfile({ token: skillImportToken, selected, root: document.getElementById('skillInstallRoot').value }), toolScopeOptions())
    renderSkills(data); skillHintEl.textContent = t('已安装 {n} 个技能，dsh 在跑会热加载。', { n: data.installed.length })
    setSkillImportBusy(false); await closeSkillInstall(); resetSkillImport()
  } catch (error) { skillInstallErrorEl.textContent = error.message }
  finally { setSkillImportBusy(false) }
}

const skillEditorDialogEl = document.getElementById('skillEditorDialog')
const skillFormEl = document.getElementById('skillForm')
const skillSaveEl = document.getElementById('skillSave')
let skillSaving = false
async function closeSkillEditor() {
  if (skillSaving) return
  if (await hideDialog(skillEditorDialogEl)) document.getElementById('skillCreate').focus()
}
document.getElementById('skillCreate').onclick = () => {
  skillFormEl.reset()
  syncUiSelect(document.getElementById('skillRoot'))
  document.getElementById('skillFormError').textContent = ''
  showDialog(skillEditorDialogEl)
  document.getElementById('skillName').focus()
}
document.getElementById('skillCancel').onclick = closeSkillEditor
trapPackDialog(skillEditorDialogEl, closeSkillEditor)
skillFormEl.onsubmit = async (event) => {
  event.preventDefault()
  if (skillSaving) return
  skillSaving = true
  skillSaveEl.disabled = true
  document.getElementById('skillFormError').textContent = ''
  try {
    const name = document.getElementById('skillName').value.trim()
    const data = await post('/api/skills/create', withToolProfile({
      root: document.getElementById('skillRoot').value, name,
      description: document.getElementById('skillDescription').value,
      content: document.getElementById('skillContent').value,
    }), toolScopeOptions())
    renderSkills(data)
    skillHintEl.textContent = t('{name} 已保存，dsh 在跑会热加载。', { name })
    skillSaving = false
    await closeSkillEditor()
  } catch (error) {
    document.getElementById('skillFormError').textContent = error.message
  } finally {
    skillSaving = false
    skillSaveEl.disabled = false
  }
}

function skillRow(skill) {
  // 详情触发按钮和开关/删除各管一件事，点图标、名称或简介打开详情，点开关或删除不误触详情。
  const displayName = skill.name || skill.dirName
  const title = [displayName, skill.relPath, skill.frontmatterOk ? '' : skill.frontmatterIssue].filter(Boolean).join(' · ')
  const isBroken = !skill.frontmatterOk
  const status = isBroken ? t('frontmatter 有问题') : (skill.disableModelInvocation ? t('已停用') : '')
  const full = skill.frontmatterOk ? (skill.description || '') : (skill.frontmatterIssue || '')
  const truncated = full.length > 140 ? `${full.slice(0, 140)}…` : full
  const isAgents = skill.root === 'agents'
  const iconTone = isBroken ? 'amber' : toneForCardName(displayName)
  const iconId = isBroken ? 'lucide-triangle-alert' : isAgents ? 'lucide-book-open' : 'lucide-sparkles'
  const row = document.createElement('div')
  row.className = `toggle plugin-row pack-row plugin-market-card plugin-installed-card skill-card${skill.disableModelInvocation ? ' off' : ''}`
  row.title = title
  row.innerHTML = `<div class="plugin-installed-head">
      <button type="button" class="skill-open skill-card-trigger" aria-haspopup="dialog">
        <span class="plugin-market-icon tone-${iconTone}"><svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#${iconId}"/></svg></span>
        <span class="plugin-market-meta">
          <span class="plugin-market-name"><span class="plugin-name">${escapeHtml(displayName)}</span></span>
          <span class="plugin-installed-sub">
            <span class="plugin-status plugin-market-tag${isAgents ? ' is-official' : ''}">${escapeHtml(isAgents ? '.agents' : '.dsh')}</span>
            ${status ? `<span class="plugin-status plugin-market-tag${isBroken ? ' is-warn' : ''}">${escapeHtml(status)}</span>` : ''}
          </span>
        </span>
      </button>
      <div class="plugin-installed-actions">
        <input type="checkbox" ${skill.disableModelInvocation ? '' : 'checked'} ${skill.frontmatterOk ? '' : 'disabled'} aria-label="${escapeHtml(t('启用 {name}', { name: displayName }))}" />
        <button type="button" class="ghost icon-btn skill-delete card-danger-btn" aria-label="${escapeHtml(t('删除技能 {name}', { name: displayName }))}" title="${escapeHtml(t('删除'))}"><svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-trash-2"/></svg></button>
      </div>
    </div>
    ${truncated ? `<button type="button" class="skill-open-desc" title="${escapeHtml(full)}"><span class="plugin-desc plugin-installed-desc">${escapeHtml(truncated)}</span></button>` : ''}`
  const detail = row.querySelector('.skill-open')
  detail.onclick = (event) => { event.stopPropagation(); void openSkillDetail(skill, detail) }
  const detailDesc = row.querySelector('.skill-open-desc')
  if (detailDesc) detailDesc.onclick = (event) => { event.stopPropagation(); void openSkillDetail(skill, detail) }
  bindCardActivation(row, () => { void openSkillDetail(skill, detail) })
  const input = row.querySelector('input')
  input.onclick = (event) => { event.stopPropagation() }
  input.onchange = async () => {
    const enabled = input.checked
    if (typeof markSwitchPending === 'function') markSwitchPending(input, enabled)
    else { input.disabled = true; input.classList?.add?.('is-switching'); input.setAttribute?.('aria-busy', 'true') }
    row.classList?.toggle?.('off', !enabled)
    const waitMotion = () => (typeof switchMotionFinished === 'function'
      ? switchMotionFinished()
      : (globalThis.launcherMotion?.reduced?.() ? Promise.resolve() : new Promise((resolve) => setTimeout(resolve, 240))))
    try {
      const [data] = await Promise.all([
        post('/api/skills/toggle', withToolProfile({ root: skill.root, path: skill.relPath, enabled }), toolScopeOptions()),
        waitMotion(),
      ])
      renderSkills(data)
    } catch (error) {
      skillHintEl.textContent = error.message
      input.checked = !enabled
      row.classList?.toggle?.('off', enabled)
      input.classList?.remove?.('is-switching')
      input.removeAttribute?.('aria-busy')
      input.disabled = false
    }
  }
  const remove = row.querySelector('.skill-delete')
  remove.onclick = async (event) => {
    event.stopPropagation()
    remove.disabled = true
    try {
      if (!await appConfirm(t(skill.linked ? '移除技能「{name}」的链接？原始文件会保留。' : '删除技能「{name}」及其目录内的资源？此操作无法撤销。', { name: displayName }), { title: t('删除技能 {name}', { name: displayName }) })) return
      renderSkills(await post('/api/skills/delete', withToolProfile({ root: skill.root, path: skill.relPath }), toolScopeOptions()))
      skillHintEl.textContent = t('已删除 {name}。dsh 在跑会热加载。', { name: displayName })
      document.getElementById('skillAdd').focus()
    } catch (error) {
      notify(error.message)
    } finally {
      remove.disabled = false
      if (remove.isConnected) remove.focus()
    }
  }
  return row
}

function isSkillInstalled(item) {
  const id = String(item?.skillId || '').trim().toLowerCase()
  const name = String(item?.name || '').trim().toLowerCase()
  return skillItems.some((skill) => {
    const dir = String(skill.dirName || '').trim().toLowerCase()
    const sName = String(skill.name || '').trim().toLowerCase()
    return (id && (dir === id || sName === id)) || (name && (dir === name || sName === name))
  })
}

function formatInstallsBadge(count) {
  const n = Number(count) || 0
  if (!n) return ''
  if (n >= 1000) return `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k`
  return String(n)
}

async function installSkillMarketItem(item, displayTitle) {
  skillMarketState.installingKey = item.id
  if (skillMarketErrorEl) skillMarketErrorEl.hidden = true
  renderSkillMarket()
  try {
    const data = await post('/api/skills/market-install', withToolProfile({
      source: item.source,
      skillId: item.skillId,
      ...(item.ref ? { ref: item.ref } : {}),
      root: 'dsh',
    }), toolScopeOptions())
    skillMarketState.installingKey = ''
    renderSkills(data)
    skillHintEl.textContent = t('已安装技能 {name}，dsh 在跑会热加载。', { name: displayTitle })
    return data
  } catch (error) {
    skillMarketState.installingKey = ''
    if (skillMarketErrorEl) {
      skillMarketErrorEl.textContent = error.message
      skillMarketErrorEl.hidden = false
    } else {
      skillHintEl.textContent = error.message
    }
    renderSkillMarket()
    throw error
  }
}

async function openSkillMarketDetail(item, { toneOverride = '' } = {}) {
  const modal = globalThis.toolDetailModal
  if (!modal?.el) return
  const seq = modal.nextSeq()
  modal.reset()

  const english = isEnglishUi()
  const displayTitle = (english && item.titleEn) || item.title || item.skillId
  const displayDesc = (english && item.descriptionEn) || item.description || ''
  const isBuiltin = Boolean(item.builtin || item.source === 'dsh-x/builtin')
  const isOpenAi = item.source === 'openai/skills'
  const tone = toneOverride || (isBuiltin ? 'blue' : isOpenAi ? 'indigo' : toneForCardName(item.skillId))
  const explicitLucide = typeof item.icon === 'string' && /^lucide-[a-z0-9-]+$/i.test(item.icon) ? item.icon : ''
  const iconId = explicitLucide || (isBuiltin ? 'lucide-terminal' : (isOpenAi || item.isOfficial ? 'lucide-sparkles' : 'lucide-book-open'))
  const badgeLabel = (english && item.badgeEn) || item.badge || (isBuiltin ? t('内置') : isOpenAi ? 'OpenAI' : (item.isOfficial ? t('官方') : ''))
  const installText = formatInstallsBadge(item.installs)

  const iconHost = document.getElementById('toolDetailIcon')
  if (iconHost) {
    iconHost.textContent = ''
    iconHost.append(createIconNode({ iconUrl: explicitLucide ? '' : item.icon, fallbackIcon: iconId, tone }))
  }
  const titleEl = document.getElementById('toolDetailTitle')
  if (titleEl) titleEl.textContent = displayTitle

  const badges = []
  if (badgeLabel) {
    badges.push({ label: badgeLabel, tone: (isBuiltin || item.isOfficial || isOpenAi) ? 'is-official' : '' })
  }
  if (installText) badges.push({ label: t('{n} 次安装', { n: installText }) })
  appendDetailBadges(document.getElementById('toolDetailBadges'), badges)

  const subEl = document.getElementById('toolDetailSub')
  if (subEl) {
    subEl.textContent = isBuiltin ? t('DSH-X 官方内置') : `${item.source} / ${item.skillId}`
    subEl.hidden = false
  }

  const extEl = document.getElementById('toolDetailExternal')
  const extHref = safeExternalHref(item.pageUrl || item.sourceUrl)
  if (extEl) {
    if (extHref) {
      extEl.href = extHref
      extEl.hidden = false
    } else {
      extEl.hidden = true
    }
  }

  const descEl = document.getElementById('toolDetailDesc')
  if (descEl) {
    descEl.textContent = displayDesc
    descEl.hidden = !displayDesc
  }

  appendDetailMetaGrid(document.getElementById('toolDetailMeta'), [
    { label: t('技能来源'), value: isBuiltin ? t('DSH-X 官方内置') : item.source },
    { label: t('技能标识'), value: item.skillId, mono: true },
    item.ref ? { label: t('分支 / 版本'), value: item.ref, mono: true } : null,
    installText ? { label: t('安装量'), value: installText } : null,
  ])

  const docSection = document.getElementById('toolDetailDocSection')
  const docTitle = document.getElementById('toolDetailDocTitle')
  const docStatus = document.getElementById('toolDetailDocStatus')
  const docContent = document.getElementById('toolDetailDocContent')
  if (typeof modal.setDocLoading === 'function') {
    modal.setDocLoading({
      title: 'SKILL.md',
      statusText: t('正在读取 SKILL.md…'),
      loadingText: t('正在读取 SKILL.md…'),
    })
  } else if (docSection && docContent) {
    docSection.hidden = false
    if (docTitle) docTitle.textContent = 'SKILL.md'
    if (docStatus) {
      docStatus.textContent = t('正在读取 SKILL.md…')
      docStatus.hidden = false
    }
    docContent.textContent = t('正在读取…')
  }

  const paintFooter = () => {
    const footer = document.getElementById('toolDetailFooter')
    if (!footer) return
    footer.textContent = ''
    const installedNow = isSkillInstalled(item)
    const closeBtn = document.createElement('button')
    closeBtn.type = 'button'
    closeBtn.className = 'ghost'
    closeBtn.textContent = t('关闭')
    closeBtn.onclick = () => modal.close()
    if (installedNow) {
      const installedBadge = document.createElement('span')
      installedBadge.className = 'plugin-market-installed'
      installedBadge.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-check"/></svg><span>${escapeHtml(t('已安装'))}</span>`
      footer.append(installedBadge, closeBtn)
      return
    }
    const installBtn = document.createElement('button')
    installBtn.type = 'button'
    installBtn.className = 'primary'
    const isInstalling = skillMarketState.installingKey === item.id
    installBtn.disabled = Boolean(skillMarketState.installingKey)
    installBtn.textContent = isInstalling ? t('正在安装…') : t('安装')
    installBtn.onclick = async () => {
      installBtn.disabled = true
      installBtn.textContent = t('正在安装…')
      try {
        await installSkillMarketItem(item, displayTitle)
        if (modal.isCurrent(seq)) paintFooter()
      } catch (error) {
        if (modal.isCurrent(seq)) {
          const errEl = document.getElementById('toolDetailError')
          if (errEl) { errEl.textContent = error.message; errEl.hidden = false }
          paintFooter()
        }
      }
    }
    footer.append(closeBtn, installBtn)
  }

  paintFooter()
  modal.open()

  try {
    const params = new URLSearchParams({ source: item.source, skillId: item.skillId })
    if (item.ref) params.set('ref', item.ref)
    const data = await getJson(`/api/skills/market-detail?${params.toString()}`, toolScopeOptions())
    if (!modal.isCurrent(seq)) return
    if (docStatus) {
      if (data?.truncated) {
        docStatus.textContent = t('内容较长，已截断展示')
        docStatus.hidden = false
      } else {
        docStatus.hidden = true
      }
    }
    const remoteTitle = (english && data?.titleEn) || data?.title || ''
    if (remoteTitle && titleEl && !item.title) titleEl.textContent = remoteTitle
    const remoteDesc = (english && data?.descriptionEn) || data?.description || ''
    if (remoteDesc && !displayDesc && descEl) {
      descEl.textContent = remoteDesc
      descEl.hidden = false
    }
    if (data?.whenToUse) {
      appendDetailMetaGrid(document.getElementById('toolDetailMeta'), [
        { label: t('技能来源'), value: isBuiltin ? t('DSH-X 官方内置') : item.source },
        { label: t('技能标识'), value: item.skillId, mono: true },
        item.ref ? { label: t('分支 / 版本'), value: item.ref, mono: true } : null,
        installText ? { label: t('安装量'), value: installText } : null,
        { label: t('适用场景'), value: String(data.whenToUse), wide: true },
      ])
    }
    const remoteHref = safeExternalHref(data?.pageUrl || data?.sourceUrl)
    if (extEl && extEl.hidden && remoteHref) {
      extEl.href = remoteHref
      extEl.hidden = false
    }
    // 严格通过 textContent 写入原文，预览区经纯 DOM 构造，杜绝任何 HTML/脚本注入
    const skillError = !data?.content && data?.error ? t('读取 SKILL.md 失败：{error}', { error: data.error }) : ''
    if (typeof modal.setDocContent === 'function') {
      modal.setDocContent({
        title: 'SKILL.md',
        markdown: data?.content || '',
        errorText: skillError,
        emptyText: t('暂无 SKILL.md 内容。'),
        statusText: data?.truncated ? t('内容较长，已截断展示') : '',
        pageUrl: data?.pageUrl || item.pageUrl || '',
        sourceUrl: data?.sourceUrl || item.sourceUrl || '',
      })
    } else if (docContent) {
      docContent.textContent = data?.content || (skillError || t('暂无 SKILL.md 内容。'))
    }
  } catch (error) {
    if (!modal.isCurrent(seq)) return
    const errText = t('读取 SKILL.md 失败：{error}', { error: error.message })
    if (typeof modal.setDocContent === 'function') {
      modal.setDocContent({ title: 'SKILL.md', errorText: errText })
    } else {
      if (docStatus) docStatus.hidden = true
      if (docContent) docContent.textContent = errText
    }
  }
}

function skillMarketCard(item, { toneOverride = '' } = {}) {
  const installed = isSkillInstalled(item)
  const installing = skillMarketState.installingKey === item.id
  const busy = Boolean(skillMarketState.installingKey)
  const english = document.documentElement.lang === 'en'
  const displayTitle = (english && item.titleEn) || item.title || item.skillId
  const displayDesc = (english && item.descriptionEn) || item.description || ''
  const isBuiltin = Boolean(item.builtin || item.source === 'dsh-x/builtin')
  const isOpenAi = item.source === 'openai/skills'
  const tone = toneOverride || (isBuiltin ? 'blue' : isOpenAi ? 'indigo' : toneForCardName(item.skillId))
  const explicitLucide = typeof item.icon === 'string' && /^lucide-[a-z0-9-]+$/i.test(item.icon) ? item.icon : ''
  const iconId = explicitLucide || (isBuiltin ? 'lucide-terminal' : (isOpenAi || item.isOfficial ? 'lucide-sparkles' : 'lucide-book-open'))

  const card = document.createElement('div')
  card.className = `plugin-market-card${installed ? ' is-installed' : ''}`
  card.title = [displayTitle, displayDesc].filter(Boolean).join('\n')

  const iconWrap = createIconNode({ iconUrl: explicitLucide ? '' : item.icon, fallbackIcon: iconId, tone })

  const meta = document.createElement('div')
  meta.className = 'plugin-market-meta'
  const nameRow = document.createElement('div')
  nameRow.className = 'plugin-market-name'
  const titleEl = document.createElement('span')
  titleEl.textContent = displayTitle
  nameRow.append(titleEl)
  const badgeLabel = (english && item.badgeEn) || item.badge || (isBuiltin ? t('内置') : isOpenAi ? 'OpenAI' : (item.isOfficial ? t('官方') : ''))
  if (badgeLabel) {
    const tag = document.createElement('span')
    tag.className = `plugin-status plugin-market-tag${isBuiltin || item.isOfficial || isOpenAi ? ' is-official' : ''}`
    tag.textContent = badgeLabel
    nameRow.append(tag)
  }

  const subEl = document.createElement('div')
  subEl.className = 'plugin-market-sub'
  const installText = formatInstallsBadge(item.installs)
  const subParts = [isBuiltin ? t('DSH-X 官方内置') : item.source]
  if (installText) subParts.push(t('{n} 次安装', { n: installText }))
  subEl.textContent = subParts.filter(Boolean).join(' · ')
  meta.append(nameRow, subEl)
  if (displayDesc) {
    const desc = document.createElement('div')
    desc.className = 'plugin-market-desc'
    desc.textContent = displayDesc
    meta.append(desc)
  }

  const cardActions = document.createElement('div')
  cardActions.className = 'tool-market-card-actions'
  const href = safeExternalHref(item.pageUrl || item.sourceUrl)
  if (href) {
    const link = document.createElement('a')
    link.className = 'ghost icon-btn plugin-market-link'
    link.href = href
    link.target = '_blank'
    link.rel = 'noopener noreferrer'
    link.title = t('GitHub 仓库')
    link.setAttribute('aria-label', t('GitHub 仓库'))
    link.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-external-link"/></svg>'
    link.onclick = (event) => { event.stopPropagation() }
    cardActions.append(link)
  }

  if (installed) {
    const badge = document.createElement('span')
    badge.className = 'plugin-market-installed'
    badge.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#lucide-check"/></svg><span>${escapeHtml(t('已安装'))}</span>`
    cardActions.append(badge)
  } else {
    const action = document.createElement('button')
    action.type = 'button'
    action.className = `ghost plugin-market-install${installing ? ' is-installing' : ''}`
    action.disabled = busy
    action.textContent = installing ? t('正在安装…') : t('安装')
    action.onclick = (event) => {
      event.stopPropagation()
      void installSkillMarketItem(item, displayTitle).catch(() => {})
    }
    cardActions.append(action)
  }
  card.append(iconWrap, meta, cardActions)
  bindCardActivation(card, () => { void openSkillMarketDetail(item, { toneOverride }) })
  return card
}

function renderSkillMarket() {
  if (!skillMarketListEl) return
  if (skillRefreshEl) skillRefreshEl.classList.toggle('is-loading', skillMarketState.loading)
  const isCurated = skillSubTab === 'curated'
  const rawItems = isCurated ? skillMarketState.curatedItems : skillMarketState.marketItems
  const terms = skillSearch.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const items = isCurated && terms.length
    ? rawItems.filter((item) => {
        const hay = [
          item.title, item.titleEn, item.name, item.skillId,
          item.description, item.descriptionEn, item.source, item.badge, item.badgeEn,
        ].filter(Boolean).join('\n').toLowerCase()
        return terms.every((term) => hay.includes(term))
      })
    : rawItems

  if (skillMarketErrorEl) {
    skillMarketErrorEl.textContent = skillMarketState.error || ''
    skillMarketErrorEl.hidden = !skillMarketState.error
  }
  skillMarketListEl.textContent = ''
  if (skillMarketState.loading && !items.length) {
    skillMarketListEl.innerHTML = globalThis.marketLoadingHtml(
      isCurated ? t('正在从 GitHub 获取精选技能…') : t('加载中…')
    )
    return
  }
  if (!items.length) {
    const empty = document.createElement('div')
    empty.className = 'plugin-empty'
    empty.textContent = skillMarketState.error
      ? t('暂时无法读取技能市场')
      : (isCurated && !skillSearch.trim() ? t('还没有精选技能。') : t('没有找到匹配的技能。'))
    skillMarketListEl.append(empty)
    return
  }

  if (isCurated && skillMarketState.curatedCategories.length) {
    const english = document.documentElement.lang === 'en'
    const renderedIds = new Set()
    for (const group of skillMarketState.curatedCategories) {
      const groupItems = items.filter((item) => item.category === group.id)
      if (!groupItems.length) continue
      const wrap = document.createElement('div')
      const head = document.createElement('div')
      head.className = 'plugin-market-group-title'
      const titleSpan = document.createElement('span')
      titleSpan.textContent = (english && group.en) || group.zh || group.id
      const countSpan = document.createElement('span')
      countSpan.className = 'plugin-market-group-count'
      countSpan.textContent = String(groupItems.length)
      head.append(titleSpan, countSpan)
      const grid = document.createElement('div')
      grid.className = 'plugin-market-grid'
      for (const item of groupItems) {
        renderedIds.add(item.id)
        grid.append(skillMarketCard(item, { toneOverride: group.tone || '' }))
      }
      wrap.append(head, grid)
      skillMarketListEl.append(wrap)
    }
    const rest = items.filter((item) => !renderedIds.has(item.id))
    if (rest.length) {
      const grid = document.createElement('div')
      grid.className = 'plugin-market-grid'
      for (const item of rest) grid.append(skillMarketCard(item))
      skillMarketListEl.append(grid)
    }
    return
  }

  const grid = document.createElement('div')
  grid.className = 'plugin-market-grid'
  for (const item of items) grid.append(skillMarketCard(item))
  skillMarketListEl.append(grid)

  if (!isCurated && skillMarketState.hasMore) {
    const moreBtn = document.createElement('button')
    moreBtn.type = 'button'
    moreBtn.className = 'ghost plugin-market-more'
    moreBtn.disabled = skillMarketState.loadingMore
    moreBtn.textContent = skillMarketState.loadingMore ? t('加载中…') : t('加载更多')
    moreBtn.onclick = () => { void loadSkillMarket({ append: true, page: skillMarketState.page + 1 }) }
    skillMarketListEl.append(moreBtn)
  }
}

async function loadSkillMarket({ refresh = false, append = false, page = 0 } = {}) {
  const mode = skillSubTab === 'curated' ? 'curated' : 'market'
  const seq = ++skillMarketState.seq
  if (append) skillMarketState.loadingMore = true
  else {
    skillMarketState.loading = true
    skillMarketState.error = ''
  }
  renderSkillMarket()
  try {
    const params = new URLSearchParams({ mode })
    if (mode === 'market') {
      params.set('page', String(page))
      params.set('limit', '30')
      if (skillSearch.trim()) params.set('q', skillSearch.trim())
    }
    if (refresh) params.set('refresh', '1')
    const data = await getJson(`/api/skill-market?${params.toString()}`)
    if (seq !== skillMarketState.seq) return
    const nextItems = Array.isArray(data?.items) ? data.items : []
    if (mode === 'curated') {
      skillMarketState.curatedCategories = Array.isArray(data?.categories) ? data.categories : []
      skillMarketState.curatedItems = nextItems
      skillMarketState.curatedLoaded = true
    } else {
      skillMarketState.marketItems = append ? [...skillMarketState.marketItems, ...nextItems] : nextItems
      skillMarketState.marketLoaded = true
      skillMarketState.marketTotal = Number(data?.total) || 0
      skillMarketState.page = Number(data?.page) || 0
      skillMarketState.hasMore = Boolean(data?.hasMore)
    }
    skillMarketState.error = data?.error || ''
  } catch (error) {
    if (seq !== skillMarketState.seq) return
    skillMarketState.error = error instanceof Error ? error.message : String(error)
  } finally {
    if (seq === skillMarketState.seq) {
      skillMarketState.loading = false
      skillMarketState.loadingMore = false
      renderSkillMarket()
    }
  }
}

function renderSkillList() {
  if (skillTotalCountEl) skillTotalCountEl.textContent = String(skillItems.length)
  syncSkillSubtabs()
  const isInstalled = skillSubTab === 'installed'
  if (skillListEl) skillListEl.hidden = !isInstalled
  if (skillMarketPaneEl) skillMarketPaneEl.hidden = isInstalled
  if (!isInstalled) {
    renderSkillMarket()
    return
  }
  skillRefreshEl?.classList.remove('is-loading')
  skillListEl.textContent = ''
  const terms = skillSearch.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const filtered = skillItems.filter((skill) => {
    if (!terms.length) return true
    const hay = `${skill.name || ''}\n${skill.dirName || ''}\n${skill.description || ''}\n${skill.relPath || ''}`.toLowerCase()
    return terms.every((term) => hay.includes(term))
  })
  if (!filtered.length) {
    const empty = document.createElement('div')
    empty.className = 'plugin-empty'
    empty.textContent = skillItems.length ? t('没有匹配的技能。') : t('这两个目录里还没有本地技能。')
    skillListEl.append(empty)
  } else {
    for (const skill of filtered) skillListEl.append(skillRow(skill))
  }
}

function renderSkills(data) {
  skillItems = data.skills || []
  renderSkillList()
  if (data.roots) {
    skillSubEl.textContent = data.roots.map((root) => root.dir).join(' · ')
  }
}
skillSubtabsEl?.addEventListener('click', (event) => {
  const btn = event.target.closest?.('[data-skill-subtab]')
  if (!btn) return
  const raw = btn.dataset.skillSubtab
  const next = raw === 'market' ? 'market' : raw === 'curated' ? 'curated' : 'installed'
  if (next === skillSubTab) return
  skillSubTab = next
  if (skillMarketErrorEl) skillMarketErrorEl.hidden = true
  renderSkillList()
  animateSubPane(next === 'installed' ? skillListEl : skillMarketPaneEl)
  if (next === 'curated' && !skillMarketState.curatedLoaded) void loadSkillMarket()
  else if (next === 'market' && (!skillMarketState.marketLoaded || skillSearch.trim())) void loadSkillMarket()
})
if (skillSearchEl) {
  skillSearchEl.oninput = () => {
    skillSearch = skillSearchEl.value
    if (skillSubTab === 'installed') {
      renderSkillList()
      return
    }
    renderSkillMarket()
    if (skillSubTab === 'market') {
      clearTimeout(skillMarketState.searchTimer)
      skillMarketState.searchTimer = setTimeout(() => {
        void loadSkillMarket({ page: 0 })
      }, 250)
    }
  }
}

let skillsLoadSeq = 0
async function loadSkills() {
  const seq = ++skillsLoadSeq
  try {
    const query = instanceToolScope.profile ? `?profile=${encodeURIComponent(instanceToolScope.profile)}` : ''
    const data = await getJson(`/api/skills${query}`, toolScopeOptions())
    if (seq !== skillsLoadSeq) return
    renderSkills(data)
    requestAnimationFrame(() => globalThis.syncSubtabPill?.(skillSubtabsEl))
  } catch (error) {
    if (seq === skillsLoadSeq) skillHintEl.textContent = error.message
  }
}

document.getElementById('skillRefresh').onclick = () => {
  if (skillSubTab === 'installed') void loadSkills()
  else void loadSkillMarket({ refresh: true })
}
for (const [id, root] of [['skillOpenDsh', 'dsh'], ['skillOpenAgents', 'agents']]) {
  document.getElementById(id).onclick = async () => {
    const button = document.getElementById(id)
    button.disabled = true
    try {
      const data = await post('/api/skills/open-folder', withToolProfile({ root }), toolScopeOptions())
      skillHintEl.textContent = t('已打开 {dir}', { dir: data.dir || '' })
    } catch (error) { skillHintEl.textContent = error.message } finally { button.disabled = false }
  }
}

globalThis.openEnvironmentDetail = async (target, entry = null) => {
  if (!target) return
  const requestId = ++pluginDialogRequest
  pluginDialogOrigin = document.activeElement
  const envPanel = document.getElementById('environmentPanel')
  const host = document.getElementById('launchPluginsHost')
  if (!envPanel || !host || !launchPluginsDialogEl) return
  if (pluginPanelEl?.parentElement === host) document.getElementById('pane-plugins')?.append(pluginPanelEl)
  environmentState.closeDetail?.()
  pluginLaunchEntry = entry || null
  launchPluginScope = entry?.id || ''
  document.getElementById('launchPluginsTitle').textContent = entry?.name ? `${entry.name} · ${t('实例')}` : t('实例')
  moveKeepingFocus(launchPluginsCardEl.querySelector('.launch-plugins-head'), document.getElementById('launchPluginsClose'))
  const loadingEl = document.getElementById('launchPluginsLoading')
  launchPluginsCardEl.classList.add('is-loading')
  if (loadingEl) loadingEl.hidden = false
  host.hidden = true
  host.append(envPanel)
  environmentState.pendingOpen = target
  const opening = showDialog(launchPluginsDialogEl)
  document.getElementById('launchPluginsClose').focus()
  const reloading = environmentState.reload?.()
  if (!(await opening)) return
  await reloading
  if (launchPluginsDialogEl.hidden || launchPluginsDialogEl.dataset.dialogClosing || requestId !== pluginDialogRequest) return
  launchPluginsCardEl.classList.remove('is-loading')
  if (loadingEl) loadingEl.hidden = true
  host.hidden = false
  const top = envPanel.querySelector('#environmentView .pack-detail-top')
  if (top) moveKeepingFocus(top, document.getElementById('launchPluginsClose'))
  const subtabs = envPanel.querySelector('#environmentPluginSubtabs')
  if (subtabs) requestAnimationFrame(() => globalThis.syncSubtabPill?.(subtabs))
  const viewEl = envPanel.querySelector('#environmentView')
  if (viewEl && !isReducedMotion()) {
    viewEl.animate([{ opacity: 0, transform: 'translateY(5px)' }, { opacity: 1, transform: 'translateY(0)' }], { duration: MOTION.duration.fast, easing: MOTION.ease.decelerate })
  }
}
globalThis.syncEnvironmentToolTab = (tab = 'plugins', env = null, pluginSubTab = 'installed') => {
  const mcpPanel = document.getElementById('mcpPanel')
  const skillsPanel = document.getElementById('skillsPanel')
  const mcpHome = document.getElementById('pane-mcp')
  const skillsHome = document.getElementById('pane-skills')
  const mcpHost = document.getElementById('environmentMcpHost')
  const skillsHost = document.getElementById('environmentSkillsHost')
  const tabActions = document.getElementById('environmentTabActions')
  const mcpTop = mcpPanel?.querySelector('.pane-top')
  const skillsTop = skillsPanel?.querySelector('.pane-top')
  const mcpActions = document.getElementById('mcpAdd')?.closest('.plugin-actions')
  const skillsActions = document.getElementById('skillAdd')?.closest('.plugin-actions')
  const nextTab = env && (tab === 'mcp' || tab === 'skills') ? tab : 'plugins'
  instanceToolScope = nextTab !== 'plugins' && env
    ? { profile: env.targetProfile || 'web', home: env.targetHome || '' }
    : { profile: '', home: '' }
  if (mcpPanel) {
    const target = nextTab === 'mcp' && mcpHost ? mcpHost : mcpHome
    if (target && mcpPanel.parentElement !== target) target.append(mcpPanel)
  }
  if (skillsPanel) {
    const target = nextTab === 'skills' && skillsHost ? skillsHost : skillsHome
    if (target && skillsPanel.parentElement !== target) target.append(skillsPanel)
  }
  // 切进 MCP / 技能页签时把对应的操作图标放到页签栏右侧，切回或退回主面板时还原到原顶栏，避免页签下多出一排空白操作栏
  if (mcpActions && mcpTop && nextTab !== 'mcp' && mcpActions.parentElement !== mcpTop) {
    mcpTop.append(mcpActions)
  }
  if (skillsActions && skillsTop && nextTab !== 'skills' && skillsActions.parentElement !== skillsTop) {
    skillsTop.append(skillsActions)
  }
  if (tabActions) {
    const pluginActions = document.getElementById('environmentPluginActions')
    const pluginCommonActions = document.getElementById('environmentPluginCommonActions')
    const marketActions = document.getElementById('environmentMarketActions')
    const isMarketSubTab = tab === 'plugins' && (pluginSubTab === 'curated' || pluginSubTab === 'market')
    if (pluginCommonActions) pluginCommonActions.hidden = !env || tab !== 'plugins'
    if (pluginActions) pluginActions.hidden = !env || tab !== 'plugins' || pluginSubTab !== 'installed'
    if (marketActions) marketActions.hidden = !env || !isMarketSubTab
    const activeActions = nextTab === 'mcp' ? mcpActions : nextTab === 'skills' ? skillsActions : null
    if (activeActions && activeActions.parentElement !== tabActions) tabActions.append(activeActions)
    tabActions.hidden = !env || tab === 'config'
  }
  if (nextTab === 'plugins') {
    instanceToolMountKey = ''
    return
  }
  const nextKey = `${nextTab}:${env.id}:${instanceToolScope.profile}:${instanceToolScope.home}`
  if (instanceToolMountKey === nextKey) {
    requestAnimationFrame(() => globalThis.syncSubtabPill?.(nextTab === 'mcp' ? mcpSubtabsEl : skillSubtabsEl))
    return
  }
  instanceToolMountKey = nextKey
  if (nextTab === 'mcp') {
    mcpSubTab = 'installed'
    mcpSearch = ''
    mcpProbeMap.clear()
    mcpProbingKeys.clear()
    if (mcpSearchEl) mcpSearchEl.value = ''
    syncMcpSubtabs()
    renderMcp()
    requestAnimationFrame(() => globalThis.syncSubtabPill?.(mcpSubtabsEl))
    setMcpHint(t('检测会真的起进程或连端点，可能需要几秒。'))
    void loadMcp()
  } else {
    skillSubTab = 'installed'
    skillSearch = ''
    if (skillSearchEl) skillSearchEl.value = ''
    syncSkillSubtabs()
    renderSkillList()
    requestAnimationFrame(() => globalThis.syncSubtabPill?.(skillSubtabsEl))
    skillHintEl.textContent = ''
    void loadSkills()
  }
}


globalThis.renderMcp = renderMcp
globalThis.renderSkillList = renderSkillList
paneLoaders.mcp = loadMcp
paneLoaders.skills = loadSkills
})()
