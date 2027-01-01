// 实例页面由登记器持有；宿主只借用视图，迁移不能触发 WebContents 的销毁。
import { dataUrl, idlePage, stoppedPage, tabBaseColor } from './pages.mjs'
import { crashPage } from './crash-guard.mjs'
import { PAGE_TITLE_MAX, followAction, isBootingUrl, parseTabTarget, sameOrigin } from './model.mjs'
import { sessionLinkTarget } from './desktop.mjs'

export function cleanTitle(value) {
  return [...String(value || '').replace(/https?:\/\/\S+/gi, '').replace(/[\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '')]
    .filter((char) => char >= ' ' && char !== '\u007f').slice(0, PAGE_TITLE_MAX).join('').trim()
}

export function instanceWindowTitle(record, duplicates = false) {
  const target = record.target
  const identity = [target.profile, target.version].filter(Boolean).join(' · ')
  return [...new Set([cleanTitle(target.title), cleanTitle(identity),
    duplicates ? cleanTitle(target.homeName) : '', cleanTitle(record.pageTitle)])].filter(Boolean).join(' — ').slice(0, 240) + ' — DSH-X'
}

// 旧核心只给 URL；只能从可信等待页或当前实例列表认领，未知地址不获得实例操作能力。
export function legacyWindowTarget(url, managerUrl, instances) {
  const known = instances.find((target) => target.url && sameOrigin(target.url, url))
  if (known) return known
  const parsed = new URL(url)
  if (sameOrigin(url, managerUrl) && isBootingUrl(url)) {
    const home = parsed.searchParams.get('home') || ''
    const version = parsed.searchParams.get('version') || ''
    const profile = parsed.searchParams.get('profile') || ''
    if (home && profile && version) return {
      id: JSON.stringify([home, home.startsWith('wsl://') ? '' : version, profile]),
      home, version, profile, title: parsed.searchParams.get('name') || `${profile} · ${version}`,
      url, status: 'starting', managed: true,
    }
  }
  return { id: `unmanaged:${parsed.origin}`, title: 'DSH', url, status: 'running', managed: false }
}

/** 取登记记录里仍存活的 WebContents；原生视图已销毁时不能直接读 webContents 属性（会抛）。 */
function liveContents(record) {
  const view = record?.view
  if (!view) return null
  try {
    const contents = view.webContents
    if (!contents || contents.isDestroyed?.()) return null
    return contents
  } catch {
    return null
  }
}

/**
 * 只取可跨进程的纯数据摘要。登记记录里握着 WebContentsView 与 ViewHost（Electron 对象 + 方法），
 * 原样丢给 utilityProcess 的 postMessage 会抛 DataCloneError，把宿主桥的整条 RPC 卡死（#175）。
 * 核心只用这个返回值确认「实例页已打开」，操作视图的事留在主进程。
 */
export function instanceViewSummary(record) {
  if (!record) return null
  const target = record.target || {}
  return {
    viewId: String(record.viewId || ''),
    presentation: String(record.host?.kind || ''),
    targetId: String(target.id || ''),
    title: String(target.title || ''),
    url: String(target.url || ''),
    status: String(target.status || ''),
    managed: Boolean(target.managed),
    visible: Boolean(record.visible),
    surface: String(record.surface || ''),
    pageTitle: String(record.pageTitle || ''),
    booting: Boolean(record.booting),
    discarded: Boolean(record.discarded),
  }
}

export function launchForView(record, launches) {
  return launches.find((row) => {
    const targetId = row.target?.id || row.viewId
    if (targetId) return targetId === record.target.id
    return record.launch && row.id === record.launch.id && row.instanceId === record.launch.instanceId
  })
}

export class InstanceViews {
  constructor(hooks) {
    this.hooks = hooks
    this.views = new Map()
    this.targets = new Map()
    this.serial = 0
    this.lang = 'zh'
    this.dark = false
    this.now = typeof hooks?.now === 'function' ? hooks.now : () => Date.now()
    this.internalDiscardMs = hooks?.internalDiscardMs ?? 10 * 60_000
    this.windowDiscardMs = hooks?.windowDiscardMs ?? 2 * 60_000
  }

  presentInstance(value, { presentation = 'internal', explicit = false } = {}) {
    const target = parseTabTarget(value)
    if (!target) throw new Error('无效的实例页面')
    // 旧核心没有标题元数据，但受管理页面的 id 已使用同一三元组；只解码，不另做路径规范化。
    if (target.managed && !target.home) {
      try {
        const parts = JSON.parse(target.id)
        if (Array.isArray(parts) && parts.length === 3 && parts.every((part) => typeof part === 'string')) {
          const [home, version, profile] = parts
          Object.assign(target, { home, profile, version: version || (home.startsWith('wsl://') ? 'auto' : ''), homeName: home })
        }
      } catch { /* 未知旧协议的 id 保持不透明，不猜实例 */ }
    }
    let record = this.targets.get(target.id)
    if (!record) {
      record = { viewId: `instance-view-${++this.serial}`, target, view: null, host: null,
        loaded: '', localUrl: '', pageTitle: '', visible: false, surface: '', ink: '', booting: false, epoch: 0,
        pendingSessionLink: '', lastActiveAt: this.now(), discarded: false }
      this.views.set(record.viewId, record)
      this.targets.set(target.id, record)
      try {
        // 带上实例身份：WSL 实例的视图要在创建时就定好路径换算（见 main.mjs 的 remotePreferences）。
        record.view = this.hooks.createView(record.viewId, target)
        record.view.setBackgroundColor(tabBaseColor(this.dark))
        this.transferView(record.viewId, this.hooks.createHost(presentation), { activate: false })
        this.update(record, target)
      } catch (error) {
        this.disposeView(record.viewId)
        throw error
      }
    } else {
      if (explicit && record.host.kind !== presentation) {
        // 在创建目标前拒绝，避免不可迁移的平台留下空窗口；首次直接开窗不受影响。
        if (this.hooks.canTransfer?.() === false) throw new Error('当前平台暂不支持已有页面跨窗迁移，请先关闭此标签后重新打开')
        this.transferView(record.viewId, this.hooks.createHost(presentation), { activate: false })
      }
      if (record.discarded || !record.view) this.restoreView(record)
      this.update(record, target)
    }
    this.focusInstance(target.id)
    return record
  }

  focusInstance(targetId) {
    const record = this.targets.get(targetId)
    if (!record || record.pendingClose) return false
    if (record.discarded || !record.view) this.restoreView(record)
    this.touch(record)
    record.host.reveal(record)
    return true
  }

  /** 刷新实例视图最近活跃时间戳（进入/切离前台或播放音频时更新）。 */
  touch(recordOrId) {
    const record = typeof recordOrId === 'string' ? this.views.get(recordOrId) : recordOrId
    if (!record || record.pendingClose) return
    record.lastActiveAt = this.now()
  }

  /** 卸载长时间不可见的后台视图，仅销毁 Chromium 视图释放渲染进程，绝不停止后端 dsh 实例。 */
  discardView(viewIdOrRecord) {
    const record = typeof viewIdOrRecord === 'string' ? this.views.get(viewIdOrRecord) : viewIdOrRecord
    if (!record || record.pendingClose || record.moving || record.discarded) return false
    const contents = record.view?.webContents
    if (contents && !contents.isDestroyed?.() && contents.isCurrentlyAudible?.()) {
      this.touch(record)
      return false
    }
    const view = record.view
    // 先将 record.view 置空并标为 discarded，避免 contents 'destroyed' 回调误走 disposeView 删掉标签占位。
    record.discarded = true
    record.visible = false
    record.loaded = ''
    record.localUrl = ''
    record.appliedGeometry = ''
    record.surfaceDark = undefined
    record.view = null
    if (view && record.host?.window && !record.host.window.isDestroyed?.()) {
      try { record.host.window.contentView.removeChildView(view) } catch { /* ignore */ }
    }
    if (contents) {
      try { this.hooks.onDiscard?.(contents, record) } catch { /* ignore */ }
      if (!contents.isDestroyed?.()) {
        try { contents.close({ waitForBeforeUnload: false }) } catch { /* ignore */ }
      }
    }
    record.host?.changed?.(record)
    return true
  }

  /** 切回已卸载的标签页时按保存的 target.url 即时重建 WebContentsView 并恢复显示。 */
  restoreView(viewIdOrRecord) {
    const record = typeof viewIdOrRecord === 'string' ? this.views.get(viewIdOrRecord) : viewIdOrRecord
    if (!record || record.pendingClose) return false
    if (!record.discarded && record.view && liveContents(record)) {
      this.touch(record)
      return false
    }
    const view = this.hooks.createView(record.viewId, record.target)
    view.setBackgroundColor(tabBaseColor(this.dark))
    record.view = view
    record.discarded = false
    record.loaded = ''
    record.localUrl = ''
    record.visible = false
    record.appliedGeometry = ''
    record.surfaceDark = undefined
    record.lastActiveAt = this.now()
    record.host?.mountView?.(record)
    this.update(record, record.target)
    return true
  }

  /**
   * 渲染进程反复崩溃后的降级：不再自动 reload（否则就是黑屏死循环），改为本地崩溃页。
   * 页面里嵌一个重新加载按钮指向实例地址，用户点了才再试一次；实例 URL 变（重启/换端口）时
   * update() 会自动清掉 crashed 标记回到正常跟随。
   */
  markCrashed(viewIdOrRecord) {
    const record = typeof viewIdOrRecord === 'string' ? this.views.get(viewIdOrRecord) : viewIdOrRecord
    if (!record || record.pendingClose || record.discarded || !record.view) return false
    const contents = liveContents(record)
    if (!contents) return false
    const page = dataUrl(crashPage(this.lang, this.dark, { retryUrl: record.target?.url || '' }))
    record.crashed = true
    record.crashedUrl = record.target?.url || ''
    record.loaded = ''
    this.load(record, page, true)
    record.host?.changed?.(record)
    return true
  }

  /** 页面成功导航到真实实例地址（用户点了崩溃页的重载）后清掉降级标记。 */
  notePageLoaded(viewIdOrRecord) {
    const record = typeof viewIdOrRecord === 'string' ? this.views.get(viewIdOrRecord) : viewIdOrRecord
    if (!record || !record.crashed) return false
    const contents = liveContents(record)
    if (!contents) return false
    if (record.localUrl && contents.getURL?.() === record.localUrl) return false
    record.crashed = false
    record.crashedUrl = ''
    record.host?.changed?.(record)
    return true
  }

  /** 巡检所有托管视图：对后台不可见超时且未播放音频的视图执行自动卸载。 */
  sweepIdleViews() {
    const current = this.now()
    const config = this.hooks.getDiscardConfig?.() || {}
    const internalMs = config.internalMs ?? this.internalDiscardMs
    const windowMs = config.windowMs ?? this.windowDiscardMs
    const discardedIds = []
    for (const record of this.views.values()) {
      if (record.pendingClose || record.moving || record.discarded || !record.view) continue
      const host = record.host
      const win = host?.window
      const hostVisible = Boolean(win && !win.isDestroyed?.() && win.isVisible?.() !== false && !win.isMinimized?.())
      const isSelectedInHost = host?.selected === record.target.id && !host?.overlay
      if (hostVisible && (record.visible || isSelectedInHost)) {
        record.lastActiveAt = current
        continue
      }
      if (record.booting) {
        record.lastActiveAt = current
        continue
      }
      const contents = record.view?.webContents
      if (contents && !contents.isDestroyed?.() && contents.isCurrentlyAudible?.()) {
        record.lastActiveAt = current
        continue
      }
      const threshold = host?.kind === 'window' ? windowMs : internalMs
      if (!(threshold > 0)) continue
      if (current - (record.lastActiveAt || 0) >= threshold) {
        if (this.discardView(record)) discardedIds.push(record.target.id)
      }
    }
    if (discardedIds.length) this.hooks.onSweepDiscarded?.(discardedIds)
    return discardedIds
  }

  /**
   * 把一条会话深链交给实例页面。DSH 是单页应用，会话选择只在客户端状态里；重载整个页面
   * 会丢正在编辑的草稿与连接，所以已加载的页面只改 location.hash，让客户端插件切换主视图。
   * 页面还在等待/加载时先记下目标，等加载落定后的 flushSessionLink 接着交付。
   */
  openSession(record, fragment) {
    if (!record || record.pendingClose || !sessionLinkTarget(fragment)) return false
    record.pendingSessionLink = fragment
    return this.flushSessionLink(record)
  }

  /**
   * 页面就绪时交付待处理的会话片段。只对真实 DSH 页面（同源且不是本地等待页）执行；
   * 脚本里用 JSON.stringify 编码，外层还会拒绝校验不通过的片段，页面内容无法注入代码。
   * @param {string|object} viewIdOrRecord - 视图 id 或登记记录。
   * @returns {boolean} 是否已发出页面内跳转；false 表示仍在等页面就绪或目标无效。
   */
  flushSessionLink(viewIdOrRecord) {
    const record = typeof viewIdOrRecord === 'string' ? this.views.get(viewIdOrRecord) : viewIdOrRecord
    if (!record || record.pendingClose || !record.pendingSessionLink) return false
    if (record.discarded || !record.view || record.localUrl || record.booting) return false
    const contents = record.view?.webContents
    if (!contents || contents.isDestroyed?.() || contents.isLoading?.()) return false
    if (!sameOrigin(contents.getURL?.() || '', record.target.url)) return false
    const fragment = record.pendingSessionLink
    if (!sessionLinkTarget(fragment)) {
      record.pendingSessionLink = ''
      return false
    }
    record.pendingSessionLink = ''
    try {
      const result = contents.executeJavaScript(
        // 用 replaceState 写入片段而不是直接赋 location.hash：后者会多压一条同样的历史记录，
        // 用户从会话退回时会像点了一次「没反应」。再手动派发 hashchange 通知已加载的页面。
        `(() => { const hash = ${JSON.stringify(fragment)}; if (location.hash !== hash) { const url = new URL(location.href); url.hash = hash; history.replaceState(history.state, '', url.href); } window.dispatchEvent(new Event('hashchange')); })()`,
      )
      if (typeof result?.catch === 'function') result.catch(() => {})
      return true
    } catch {
      return false
    }
  }

  // 整个移交同步完成，不在摘出与附加之间让出事件循环；失败原样回挂，绝不重建页面。
  transferView(viewId, destination, { index, activate = true, preservePage = false, focus = true } = {}) {
    const record = this.views.get(viewId)
    if (!record || record.pendingClose || record.moving) throw new Error('页面正在关闭或移动')
    if (record.host === destination) {
      if (activate && focus) destination.reveal(record)
      return record
    }
    const source = record.host
    // 统一拦住菜单、拖动和旧协议的重挂载；首次附加与同宿主操作仍然可用。
    if (source && this.hooks.canTransfer?.() === false) throw new Error('当前平台暂不支持已有页面跨窗迁移')
    const destinationSelection = destination.selected
    let position
    record.moving = true
    record.epoch++
    try {
      position = source?.detach(record)
      destination.attach(record, { index, activate })
      record.host = destination
      // 标题/聚焦失败也必须回挂；只有新宿主完成呈现后，才能释放旧的空窗口。
      destination.changed?.(record)
      if (activate && focus) destination.reveal(record)
      else if (activate) destination.present(destination.presentation)
    } catch (error) {
      destination.detach(record)
      if (destinationSelection !== undefined) {
        destination.selected = destinationSelection
        destination.render?.(true)
      }
      destination.disposeEmpty?.()
      if (source) {
        record.host = source
        source.attach(record, { ...position, rollback: true })
      }
      throw error
    } finally {
      record.moving = false
    }
    source?.disposeEmpty?.()
    // 显式拖出承诺保留整张页面，停止页也不例外；普通打开方式切换仍沿用本地页桥更新。
    if (record.localUrl && !preservePage) this.load(record, this.placeholder(record), true)
    if (activate && (record.discarded || !record.view)) {
      this.restoreView(record)
      if (focus) destination.reveal(record)
    }
    return record
  }

  retire(record) {
    record.pendingClose = true
    record.epoch++
    if (this.targets.get(record.target.id) === record) this.targets.delete(record.target.id)
  }

  disposeView(viewId) {
    const record = this.views.get(viewId)
    if (!record) return
    this.retire(record)
    this.views.delete(viewId)
    record.host?.detach(record)
    record.host?.disposeEmpty?.()
    // Electron 退出时先发 destroyed，再清理宿主；此时视图的 webContents getter 可能已为空。
    // 禁用 waitForBeforeUnload：页面挂着 beforeunload 确认框时 close() 会永远阻塞，导致渲染进程泄漏。
    const contents = liveContents(record)
    if (contents) contents.close({ waitForBeforeUnload: false })
  }

  dispose() {
    for (const id of [...this.views.keys()]) this.disposeView(id)
  }

  /**
   * 宿主窗口被系统销毁（休眠唤醒后见过，#117）：它名下的视图已经随窗口一起没了，
   * 这里只清登记，不能再对原生对象调 detach / setVisible / close。
   */
  dropHost(host) {
    if (!host) return
    for (const [viewId, record] of [...this.views]) {
      if (record.host !== host) continue
      this.retire(record)
      this.views.delete(viewId)
    }
  }

  load(record, url, local = false) {
    record.surface = ''
    record.localUrl = local ? url : ''
    const contents = liveContents(record)
    if (!contents) return
    try { contents.loadURL(url).catch(() => {}) } catch { /* 视图刚被销毁 */ }
  }

  placeholder(record) {
    return dataUrl(record.host?.kind === 'window' && record.target.managed
      ? idlePage(this.lang) : stoppedPage(this.lang, this.dark))
  }

  update(record, target) {
    // 旧核心后续快照没有元数据，不能覆盖等待页认领的目录和 profile。
    target = { ...record.target, ...target }
    // 已卸载的后台标签页只静默同步最新元数据，等切回重建时再加载，避免 1.5s 状态推送把后台页拉活。
    if (record.discarded || !record.view) {
      record.target = target
      record.host?.changed?.(record)
      return
    }
    // 降级崩溃页：同一实例地址保持崩溃页（等用户点重载），URL 变了（重启/换端口）自动恢复跟随。
    if (record.crashed) {
      const changed = (target.url || '') !== (record.crashedUrl || '')
      record.target = target
      if (!changed) {
        record.host?.changed?.(record)
        return
      }
      record.crashed = false
      record.crashedUrl = ''
      record.loaded = ''
    }
    // 原生对象可能已被销毁（窗口被系统收走 / 渲染进程崩溃后视图失效）：拿不到就就地重建，
    // 绝不能把 getURL() 的异常抛给状态轮询或托盘回调。
    const contents = liveContents(record)
    if (!contents) {
      record.target = target
      record.view = null
      record.discarded = true
      record.loaded = ''
      record.localUrl = ''
      record.appliedGeometry = ''
      this.restoreView(record)
      record.host?.changed?.(record)
      return
    }
    const action = followAction(record, target, contents.getURL())
    record.target = target
    if (action === 'adopt') {
      record.loaded = target.url
      record.booting = false
      record.localUrl = ''
    } else if (action === 'load') {
      const url = ['running', 'starting'].includes(target.status) ? target.url : ''
      if (record.loaded !== url || !record.loaded && !record.localUrl) {
        record.loaded = url
        record.booting = isBootingUrl(url)
        record.pageTitle = ''
        this.load(record, url || this.placeholder(record), !url)
      }
    }
    record.host?.changed?.(record)
    // 进度页自己跳到实例后 followAction 只做 adopt、不会重新 load，did-finish-load 可能已在
    // booting 标志清掉之前跑过；更新完状态后再交付一次待处理的会话深链，补上这个空档。
    this.flushSessionLink(record)
  }

  follow(instances, launches = []) {
    for (const record of this.targets.values()) {
      if (!record.target.managed) continue
      const next = instances.find((target) => target.id === record.target.id)
      const row = launchForView(record, launches)
      if (row) record.launch = { id: row.id, instanceId: row.instanceId }
      // 显式停止须撤掉等待页；启动失败没有 stopping，仍让等待页显示本次诊断。
      if (next?.status === 'stopping' || row?.status === 'stopping') record.booting = false
      // 起过一次的页面重启时回到自己的等待页；初次等待继续交给 /booting 诊断失败。
      const starting = next?.status === 'starting' || row?.status === 'starting'
      if (starting && !next?.url && !record.booting && this.hooks.bootUrl) {
        const url = this.hooks.bootUrl({ ...record.target, ...next })
        if (url) {
          record.loaded = url
          record.booting = true
          record.pageTitle = ''
          this.load(record, url)
        }
      }
      this.update(record, next || { ...record.target, url: '', status: row?.status || 'stopped' })
    }
  }

  preferences(lang, dark) {
    if (this.lang === lang && this.dark === dark) return
    this.lang = lang
    this.dark = dark
    for (const record of this.targets.values()) {
      try { record.view?.setBackgroundColor(tabBaseColor(dark)) } catch { /* 视图已销毁 */ }
      if (record.localUrl && record.view) this.load(record, this.placeholder(record), true)
    }
  }

  title(viewId, title) {
    const record = this.views.get(viewId)
    if (!record || record.pendingClose) return
    record.pageTitle = cleanTitle(title)
    record.host?.changed?.(record)
  }

  link(viewId, url) {
    const record = this.views.get(viewId)
    if (!record || record.pendingClose || !sameOrigin(url, record.target.url)) return false
    if (record.discarded || !record.view) {
      record.target = { ...record.target, url }
      return this.restoreView(record)
    }
    this.load(record, url)
    return true
  }

  recover(viewId) {
    const record = this.views.get(viewId)
    if (!record || record.pendingClose) return
    if (record.discarded || !record.view || !liveContents(record)) {
      record.view = null
      record.discarded = true
      this.restoreView(record)
      return
    }
    record.crashed = false
    record.crashedUrl = ''
    this.load(record, record.loaded || this.placeholder(record), !record.loaded)
  }

  localSender(event) {
    return [...this.targets.values()].find((record) => record.localUrl && record.target.managed
      && record.view?.webContents === event.sender && event.senderFrame === event.sender.mainFrame
      && event.senderFrame.url === record.localUrl)
  }
}
