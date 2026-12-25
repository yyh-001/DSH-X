/**
 * 右侧栏浏览器 guest 的租约与隔离策略。
 *
 * 这份实现直接取自官方 DSH Desktop（MIT，Copyright (c) 2026 Anywhere Labs）的
 * `dsh-desktop-next/src/browser-guests.ts`，策略逐条保留：租约一次性、partition 按 workspace、
 * `will-attach-webview` 校验后清空渲染进程传来的 webPreferences、guest 拒绝权限/下载/原生弹窗、
 * 导航只放行无凭据 HTTP(S)。和官方唯一的差别是 owner 从「应用主窗口」换成了 dsh 标签页的
 * WebContents（DSH-X 每个 dsh 实例一块 WebContentsView）。
 *
 * 官方仓库：https://github.com/anywhere-labs/dsh-desktop
 */
import { createHash, randomUUID } from 'node:crypto'
import { app, session } from 'electron'

/** 外壳 ↔ dsh 页面的 IPC 频道：preload-browser.cjs、window-ipc.mjs 和 main.mjs 共用。 */
export const BROWSER_IPC = Object.freeze({
  acquire: 'dsh-x:browser-acquire',
  release: 'dsh-x:browser-release',
  openRequested: 'dsh-x:browser-open-requested',
  shortcut: 'dsh-x:browser-shortcut',
  shortcutsRegister: 'dsh-x:browser-shortcuts-register',
  shortcutsUnregister: 'dsh-x:browser-shortcuts-unregister',
  shortcutsSet: 'dsh-x:browser-shortcuts-set',
  shortcutsList: 'dsh-x:browser-shortcuts-list',
})

/** Owns workspace storage partitions independently from individual tab guests. */
export class DesktopBrowserGuests {
  /**
   * @param {() => readonly string[]} hostOrigins 当前所有 dsh 实例的 origin，guest 不能访问。
   * @param {{ ignoreCertificateErrors?: () => boolean }} [options] 证书策略（读 settings.json 的外壳开关）。
   */
  constructor(hostOrigins, { ignoreCertificateErrors = () => false, now = () => Date.now(), isOwnerVisible = null, guestIdleMs = 5 * 60_000, onGuestContextMenu = null, log = () => {}, setTimeoutImpl = null, guestCrashDelays = [400, 1500] } = {}) {
    this.hostOrigins = hostOrigins
    this.ignoreCertificateErrors = ignoreCertificateErrors
    this.now = typeof now === 'function' ? now : () => Date.now()
    this.isOwnerVisible = typeof isOwnerVisible === 'function' ? isOwnerVisible : null
    this.guestIdleMs = guestIdleMs
    this.log = typeof log === 'function' ? log : () => {}
    // 单测可能把类源码放进精简 vm 上下文（没有 setTimeout），这时退回立即重载而不是构造就报错。
    this.setTimeoutImpl = typeof setTimeoutImpl === 'function' ? setTimeoutImpl : (typeof setTimeout === 'function' ? setTimeout : null)
    this.guestCrashDelays = guestCrashDelays
    // guest 渲染进程崩溃次数（按 lease）：只重载有限次，之后释放租约让侧栏重建，不无限黑屏。
    this.guestCrashes = new Map()
    // guest 是独立 WebContents，主窗口页面的 context-menu 收不到；由主进程注入菜单回调。
    this.onGuestContextMenu = typeof onGuestContextMenu === 'function' ? onGuestContextMenu : null
    // 同一 guest 只绑一次 context-menu，避免 did-attach-webview 重入时弹出多份菜单。
    this.contextMenuBound = new WeakSet()
    this.partitions = new Map()
    this.leases = new Map()
    this.ownerActivity = new Map()
  }

  /**
   * Reserve one guest in a workspace's process-lifetime partition.
   * @param {import('electron').WebContents} owner authenticated dsh tab WebContents.
   * @param {unknown} workspace workspace identity received over IPC.
   */
  acquire(owner, workspace) {
    if (typeof workspace !== 'string' || workspace.length === 0 || workspace.length > 4096) {
      throw new Error('desktop browser: a workspace storage identity is required')
    }
    let partition = this.partitions.get(workspace)
    if (partition === undefined) {
      // 官方桌面端用进程内临时分区（重启就掉登录态）；DSH-X 要的是「登录一次一直用」，
      // 所以按 workspace 派生一个稳定分区，交给 Electron 的 persist: 存储。
      // 名字里只放哈希，不把工作区路径写进磁盘目录名。
      const account = createHash('sha256').update(workspace).digest('hex').slice(0, 16)
      partition = `persist:dsh-sidebar-browser-${account}`
      this.configureSession(session.fromPartition(partition))
      this.partitions.set(workspace, partition)
    }
    const lease = randomUUID()
    const current = this.now()
    if (!this.ownerActivity.has(owner)) {
      this.ownerActivity.set(owner, { visible: true, lastActiveAt: current })
    }
    this.leases.set(lease, { owner, partition, attached: false, lastActiveAt: current })
    return { lease, partition }
  }

  /** 记录宿主标签页显隐状态，后台倒计时从离开前台那一刻起算。 */
  touchOwner(owner, visible = true) {
    if (!owner) return
    const current = this.now()
    const prev = this.ownerActivity.get(owner)
    if (visible) {
      this.ownerActivity.set(owner, { visible: true, lastActiveAt: current })
      for (const lease of this.leases.values()) {
        if (lease.owner === owner) lease.lastActiveAt = current
      }
      return
    }
    const hiddenAt = prev?.visible === false && prev.lastActiveAt ? prev.lastActiveAt : current
    this.ownerActivity.set(owner, { visible: false, lastActiveAt: hiddenAt })
  }

  /** 释放指定宿主标签页的全部 guest 渲染进程，保留 persist: 分区磁盘 Cookie 与登录态。 */
  async releaseOwner(owner) {
    if (!owner) return 0
    const ids = []
    for (const [id, lease] of this.leases) {
      if (lease.owner === owner) ids.push(id)
    }
    for (const id of ids) {
      await this.release(owner, id).catch((error) => { console.error(error) })
    }
    if (owner.isDestroyed?.()) this.ownerActivity.delete(owner)
    return ids.length
  }

  /** 巡检长期处于不可见宿主下的 guest，超时释放其渲染进程并保留 persist: 存储。 */
  async sweepIdleGuests({ idleMs = this.guestIdleMs } = {}) {
    const threshold = Number(idleMs)
    if (!Number.isFinite(threshold) || threshold <= 0) return []
    const current = this.now()
    const released = []
    for (const [id, lease] of [...this.leases]) {
      const owner = lease.owner
      if (!owner || owner.isDestroyed?.()) {
        await this.release(owner, id).catch(() => {})
        released.push({ id, partition: lease.partition })
        continue
      }
      const tracked = this.ownerActivity.get(owner)
      const visible = this.isOwnerVisible ? this.isOwnerVisible(owner) : (tracked?.visible ?? true)
      if (visible) {
        this.touchOwner(owner, true)
        continue
      }
      if (tracked?.visible !== false) {
        this.touchOwner(owner, false)
        continue
      }
      if (lease.guest && !lease.guest.isDestroyed?.() && lease.guest.isCurrentlyAudible?.()) {
        lease.lastActiveAt = current
        this.ownerActivity.set(owner, { visible: false, lastActiveAt: current })
        continue
      }
      const activeAt = Math.max(lease.lastActiveAt || 0, tracked?.lastActiveAt || 0)
      if (current - activeAt >= threshold) {
        const partition = lease.partition
        await this.release(owner, id).catch((error) => { console.error(error) })
        released.push({ id, partition })
      }
    }
    return released
  }

  /**
   * Release only a lease issued to this dsh tab; workspace storage survives.
   * @param {import('electron').WebContents} owner authenticated IPC sender.
   * @param {unknown} id lease received over IPC.
   */
  async release(owner, id) {
    if (typeof id !== 'string') throw new Error('desktop browser: invalid guest lease')
    const lease = this.leases.get(id)
    if (lease === undefined) return
    if (lease.owner !== owner) throw new Error('desktop browser: guest belongs to another window')
    // 先置空再释放输入监听：下面 guest.close() 随后会触发 destroyed，防止清理回调执行两次。
    const releaseInput = lease.releaseInput
    lease.releaseInput = undefined
    releaseInput?.()
    this.leases.delete(id)
    const guest = lease.guest
    if (guest !== undefined && !guest.isDestroyed()) {
      const destroyed = new Promise((resolve) => { guest.once('destroyed', resolve) })
      guest.close({ waitForBeforeUnload: false })
      await destroyed
    }
  }

  /**
   * Install attachment checks before the dsh document can create a webview.
   * @param {import('electron').WebContents} owner dsh tab WebContents.
   * @param {(guest: import('electron').WebContents, name: string) => () => void} [attachInput]
   * @param {{ onOwnerReset?: (owner: import('electron').WebContents) => void }} [options]
   */
  bind(owner, attachInput = () => () => {}, { onOwnerReset } = {}) {
    owner.on('will-attach-webview', (event, preferences, params) => {
      const id = typeof params.src === 'string' && params.src.startsWith('about:blank#')
        ? params.src.slice('about:blank#'.length) : ''
      const lease = this.leases.get(id)
      if (lease === undefined || lease.owner !== owner || lease.attached || params.partition !== lease.partition) {
        event.preventDefault()
        return
      }
      lease.attached = true
      // Keep Electron's allowpopups dispatch flag; the guest handler still denies native windows.
      for (const key of Object.keys(preferences)) {
        if (key !== 'disablePopups') Reflect.deleteProperty(preferences, key)
      }
      Object.assign(preferences, {
        partition: lease.partition,
        nodeIntegration: false, nodeIntegrationInWorker: false, nodeIntegrationInSubFrames: false,
        contextIsolation: true, sandbox: true, webSecurity: true, allowRunningInsecureContent: false,
        webviewTag: false, plugins: false, navigateOnDragDrop: false, disableDialogs: true,
        devTools: !app.isPackaged,
      })
      params.httpreferrer = ''
    })
    owner.on('did-attach-webview', (_event, guest) => {
      let attachedLease
      if (this.onGuestContextMenu !== null && !this.contextMenuBound.has(guest)) {
        this.contextMenuBound.add(guest)
        // 租约在 dom-ready 校验后才挂到 lease.guest；事件触发时再核对一次，释放/销毁后自动失配。
        guest.on('context-menu', (event, params) => {
          const lease = attachedLease === undefined ? undefined : this.leases.get(attachedLease)
          if (attachedLease === undefined || lease?.guest !== guest || lease.owner !== owner || owner.isDestroyed?.()) return
          this.onGuestContextMenu(event, params, guest)
        })
        guest.once('destroyed', () => { this.contextMenuBound.delete(guest) })
      }
      // The first document is an inert about:blank carrying the approved lease.
      // Bind on the main-process event before the renderer can navigate the ready guest.
      guest.once('dom-ready', () => {
        const url = guest.getURL()
        const id = url.startsWith('about:blank#') ? url.slice('about:blank#'.length) : ''
        const lease = this.leases.get(id)
        if (lease === undefined || lease.owner !== owner || lease.guest !== undefined) {
          guest.close({ waitForBeforeUnload: false })
          return
        }
        if (guest.isDestroyed()) return
        lease.guest = guest
        lease.lastActiveAt = this.now()
        attachedLease = id
        const releaseInput = attachInput(guest, id)
        if (typeof releaseInput === 'function') lease.releaseInput = releaseInput
        guest.once('destroyed', () => {
          const cleanup = lease.releaseInput
          lease.releaseInput = undefined
          cleanup?.()
          this.leases.delete(id)
        })
      })
      guest.setWindowOpenHandler(({ url, postBody }) => {
        const lease = attachedLease === undefined ? undefined : this.leases.get(attachedLease)
        if (attachedLease !== undefined && lease?.guest === guest && lease.owner === owner && !owner.isDestroyed()
          && postBody === undefined && this.allowedNavigation(url)) {
          owner.send(BROWSER_IPC.openRequested, { lease: attachedLease, url: new URL(url).href })
        }
        return { action: 'deny' }
      })
      guest.on('will-frame-navigate', (event) => {
        if (event.isMainFrame && !this.allowedNavigation(event.url)) event.preventDefault()
      })
      guest.on('will-redirect', (event, url, _inPlace, mainFrame) => {
        if (mainFrame && !this.allowedNavigation(url)) event.preventDefault()
      })
      guest.on('will-attach-webview', (event) => { event.preventDefault() })
      guest.on('login', (event, _details, _authInfo, callback) => { event.preventDefault(); callback() })
      // 侧栏浏览器 guest 渲染进程崩溃：重新加载有限次；仍失败就释放租约，交回宿主重建。
      guest.on('render-process-gone', (_event, details = {}) => {
        const reason = String(details.reason || 'unknown')
        if (reason === 'clean-exit' || reason === 'killed') return
        const leaseId = attachedLease
        const lease = leaseId === undefined ? undefined : this.leases.get(leaseId)
        const key = leaseId ?? 'unattached'
        const count = (this.guestCrashes.get(key) || 0) + 1
        this.guestCrashes.set(key, count)
        try { this.log(`侧栏浏览器页面进程退出 reason=${reason} 次数=${count}`) } catch { /* ignore */ }
        const delay = this.guestCrashDelays[Math.min(count - 1, this.guestCrashDelays.length - 1)]
        if (count <= this.guestCrashDelays.length && guest && !guest.isDestroyed?.()) {
          const run = () => { if (!guest.isDestroyed?.()) { try { guest.reload() } catch { /* 窗口已关 */ } } }
          if (this.setTimeoutImpl) this.setTimeoutImpl(run, Math.max(0, Number(delay) || 0))
          else run()
          return
        }
        this.guestCrashes.delete(key)
        if (leaseId !== undefined && lease?.owner === owner) void this.release(owner, leaseId).catch(() => {})
      })
      guest.once('destroyed', () => { if (attachedLease !== undefined) this.guestCrashes.delete(attachedLease) })
    })
    const releaseAll = () => {
      for (const [id, lease] of this.leases) {
        if (lease.owner === owner) void this.release(owner, id).catch((error) => { console.error(error) })
      }
      if (owner.isDestroyed?.()) this.ownerActivity.delete(owner)
      // 宿主页面整页跳转、崩溃或销毁时，连同该页动态登记的快捷键一并清掉，避免旧文档状态残留。
      onOwnerReset?.(owner)
    }
    owner.on('did-start-navigation', (_event, _url, inPlace, mainFrame) => {
      if (mainFrame && !inPlace) releaseAll()
    })
    owner.on('render-process-gone', releaseAll)
    owner.once('destroyed', releaseAll)
  }

  configureSession(browserSession) {
    this.applyCertificatePolicy(browserSession)
    browserSession.setPermissionRequestHandler((_contents, _permission, callback) => { callback(false) })
    browserSession.setPermissionCheckHandler(() => false)
    browserSession.setDevicePermissionHandler(() => false)
    browserSession.setDisplayMediaRequestHandler((_request, callback) => { callback({}) })
    browserSession.on('will-download', (event) => { event.preventDefault() })
    browserSession.webRequest.onBeforeRequest((details, callback) => {
      let url
      try {
        url = new URL(details.url)
      } catch {
        callback({ cancel: true })
        return
      }
      const network = ['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol)
      callback({ cancel: network
        ? url.username !== '' || url.password !== '' || this.isApplicationHost(url)
        : !['about:', 'data:', 'blob:'].includes(url.protocol) })
    })
  }

  /**
   * 忽略证书校验只作用于内置浏览器的 guest 分区（管理页和 dsh 页面照常校验）。
   * callback(-3) 是 Electron 的「按 Chromium 默认结果走」，关掉开关时用它恢复默认校验。
   * 只在分区第一次创建时套一次策略：改设置后重启启动器才生效，不跟外壳的轮询。
   */
  applyCertificatePolicy(browserSession) {
    if (this.ignoreCertificateErrors()) browserSession.setCertificateVerifyProc((_request, callback) => callback(0))
    else browserSession.setCertificateVerifyProc((_request, callback) => callback(-3))
  }

  /**
   * 右键「在新标签页打开」：复用 setWindowOpenHandler 的租约、宿主与协议校验，
   * 通过同一 IPC 让宿主（官方右侧栏 Browser）自己开新标签；租约失效时返回 false。
   */
  openInNewTab(guest, value) {
    if (!guest || guest.isDestroyed?.() || !this.allowedNavigation(value)) return false
    for (const [id, lease] of this.leases) {
      if (lease.guest !== guest) continue
      if (!lease.owner || lease.owner.isDestroyed?.()) return false
      lease.owner.send(BROWSER_IPC.openRequested, { lease: id, url: new URL(value).href })
      return true
    }
    return false
  }

  allowedNavigation(value) {
    if (!URL.canParse(value)) return false
    const url = new URL(value)
    return ['http:', 'https:'].includes(url.protocol) && url.username === '' && url.password === ''
      && !this.isApplicationHost(url)
  }

  isApplicationHost(url) {
    // Next may expose the same Host generation on several origins (loopback plus LAN HTTPS),
    // so every currently published Host origin is withheld from guests, not just one.
    return this.hostOrigins().some((value) => {
      if (!URL.canParse(value)) return false
      const host = new URL(value)
      return url.port === host.port
        && (url.hostname === host.hostname || ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
    })
  }
}
