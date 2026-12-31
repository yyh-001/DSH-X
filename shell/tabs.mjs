import { resolveDark, tabBaseColor } from './pages.mjs'
import { reorderBy, surfaceInk } from './model.mjs'

/**
 * 「DSH-X 内部标签页」：每个 dsh 实例一块独立的 WebContentsView，叠在管理页（窗口自己的 webContents）
 * 之上、菜单栏之下。不用 iframe：避免跨源嵌入限制，切换也不会重载会话、不丢草稿。
 *
 * 状态机逐条照搬已删的 Rust 外壳 launcher/tabs.rs（BrowserTabs，git 历史可查），管理页那一侧（public/internal-tabs.js）
 * 不用改：选中、排序都带请求编号，只有管理页画完、回执 present(serial) 之后才切换原生视图的可见性，
 * 中间始终有完整内容，不露出底层。
 */

/** 管理页还没报告菜单栏高度之前用的默认值（逻辑像素），和旧外壳 tabs.rs 的 HEADER_HEIGHT 一致。 */
const DEFAULT_HEADER_HEIGHT = 72
export class BrowserTabs {
  /**
   * @param {import('electron').BrowserWindow} window 主窗口；manager 就是它的 webContents
   * @param {object} hooks 外壳提供的行为：
   *   retire / dispose → 视图生命周期交给登记器，容器只管布局与呈现
   */
  constructor(window, hooks) {
    this.kind = 'internal'
    this.window = window
    this.manager = window.webContents
    this.hooks = hooks
    this.tabs = []
    this.selected = ''
    this.enabled = false
    this.lang = 'zh'
    this.theme = 'system'
    // 设置里的主题换算出来的实际深浅色：停止页是外壳自己画的，跟不上管理页的 CSS 变量（#58）
    this.dark = false
    this.rendered = ''
    this.headerHeight = DEFAULT_HEADER_HEIGHT
    this.geometry = ''
    this.presentation = 0
    this.renderedSelection = ''
    this.selectionRequest = null
    this.orderRequest = null
    this.detachResult = null
    this.stripLayout = null
    // 关闭当前标签时先保留旧画面，替代页面显示后再释放原生视图。
    this.retired = []
    this.retiredTimer = null
    this.retiredFlushMs = hooks?.retiredFlushMs ?? 150
    // 管理页有弹窗开着：原生标签页总叠在管理页之上，弹窗画不过它，只能先把标签页收起来。
    this.overlay = false
  }

  /** 菜单栏里是不是正显示着标签条（管理页的快捷键只在这时接管 ⌘W / ⌃Tab）。 */
  get active() {
    return this.enabled || this.tabs.length > 0
  }

  /**
   * 原生窗口还在不在。休眠唤醒后系统可能把窗口连同里面的视图一起收走（#117），
   * 这时对所有原生对象的调用都会抛 "Object has been destroyed"——包括 getter。
   */
  get alive() {
    return !this.window.isDestroyed()
  }

  preferences(enabled, lang, theme) {
    const langChanged = this.lang !== lang
    const themeChanged = this.theme !== theme
    this.enabled = enabled
    this.lang = lang
    this.theme = theme
    // 状态轮询每次都会走到这里；只有配色或语言真的变了才重画停止页，免得反复重载
    this.syncPlaceholder(langChanged)
    this.layout()
    // 标签底色是下面那块页面的颜色：启动器换主题时重采一次（页面自己换配色只能等下次选中，
    // 不做定时轮询 —— 每几秒叫醒一次渲染进程，页面就没法进深度节流了）。
    if (themeChanged) this.resampleSelected()
    this.render(false)
  }

  /** 系统深浅色在运行中变了：由外壳的 nativeTheme 'updated' 事件调用。 */
  systemThemeChanged() {
    const prev = this.dark
    this.syncPlaceholder(false)
    if (this.dark !== prev) this.resampleSelected()
  }

  /** 只动正显示停止页的标签（loaded 为空）：运行中的实例页面有自己的配色，重载会丢掉内容。 */
  syncPlaceholder(langChanged) {
    const dark = resolveDark(this.theme, this.hooks.systemDark?.() || false)
    if (dark === this.dark && !langChanged) return
    this.dark = dark
    this.paintBackgrounds()
  }

  /**
   * 刷一遍原生视图的底色。WebContentsView 不设底色就是白的：页面画出第一帧之前，
   * 露出来的是这块白（深色模式下就是打开标签页那一下白屏）。换主题时也要跟着换。
   */
  paintBackgrounds() {
    if (!this.alive) return
    const color = tabBaseColor(this.dark)
    for (const tab of [...this.tabs, ...this.retired]) tab.view?.setBackgroundColor(color)
  }

  tabBounds() {
    // 窗口已经销毁时没有布局可言：返回 null 让调用方跳过，别再碰原生对象（#117 的原生错误框）。
    if (!this.alive) return null
    const { width, height } = this.window.getContentBounds()
    // 管理页报告 CSS 像素，原生视图使用 DIP；页面缩放不能让内容层盖住标签栏。
    const top = Math.round(this.headerHeight * (this.manager.getZoomFactor?.() || 1))
    return { x: 0, y: top, width, height: Math.max(0, height - top) }
  }

  layout() {
    const bounds = this.tabBounds()
    if (!bounds) return
    const geometry = JSON.stringify(bounds)
    if (geometry === this.geometry) return
    this.geometry = geometry
    // 窗口拖拉缩放时只立刻重排当前可见页；隐藏标签页留到 present() 显示前再补齐，
    // 避免多个后台 Chromium 视图同时触发布局重排。
    for (const tab of [...this.tabs, ...this.retired]) {
      if (tab.visible === true && tab.view) {
        tab.view.setBounds(bounds)
        tab.appliedGeometry = geometry
      }
    }
  }

  /** 立即销毁已退场视图并清理兜底定时器；窗口最小化/隐藏导致 present() 未到达时由兜底调用。 */
  flushRetired() {
    if (this.retiredTimer !== null) {
      clearTimeout(this.retiredTimer)
      this.retiredTimer = null
    }
    if (!this.retired.length) return
    const items = this.retired.splice(0, this.retired.length)
    for (const item of items) {
      if (item.visible && item.view && !item.view.webContents?.isDestroyed?.()) {
        try { item.view.setVisible(false) } catch { /* ignore */ }
        item.visible = false
      }
      this.destroy(item)
    }
  }

  /** 为关闭的标签安排短兜底释放：正常重绘仍由 present() 立即接手，避免闪烁。 */
  scheduleRetiredFlush() {
    if (!this.retired.length) return
    if (!this.alive || this.manager?.isDestroyed?.()) {
      this.flushRetired()
      return
    }
    if (this.retiredTimer !== null) return
    const delay = Math.max(0, Number(this.retiredFlushMs) || 0)
    this.retiredTimer = setTimeout(() => {
      this.retiredTimer = null
      this.flushRetired()
    }, delay)
    this.retiredTimer?.unref?.()
  }

  /** 已卸载的标签页重新建回视图时，把新视图挂回当前宿主 contentView。 */
  mountView(tab) {
    if (!this.alive || !tab?.view) return
    const bounds = this.tabBounds()
    const geometry = bounds ? JSON.stringify(bounds) : ''
    tab.view.setVisible(false)
    tab.visible = false
    if (bounds) {
      tab.view.setBounds(bounds)
      tab.appliedGeometry = geometry
      if (!this.geometry) this.geometry = geometry
    }
    this.window.contentView.addChildView(tab.view)
  }

  present(serial) {
    if (this.window.isDestroyed()) {
      this.flushRetired()
      return
    }
    // 快速连点产生的旧绘制回执不能把页面切回去。只响应最新一次选择。
    if (serial !== this.presentation) return
    // 弹窗开着时按「选中管理页」呈现：露出完整弹窗，在任何标签下都能直接关掉；弹窗关了原样放回。
    const shown = this.overlay ? '' : this.selected
    const tab = this.tabs.find((item) => item.target.id === shown)
    // 先显示新页面，后隐藏旧页面；两者之间始终有完整内容，不露出管理页底层。
    if (tab && (tab.discarded || !tab.view)) this.hooks.restore?.(tab)
    if (tab && !tab.visible && tab.view) {
      // 隐藏期间窗口若发生缩放，在显示前补一次 setBounds，避免切过来时闪一下旧尺寸。
      if (this.geometry && tab.appliedGeometry !== this.geometry) {
        const bounds = this.tabBounds()
        if (bounds) {
          const geometry = JSON.stringify(bounds)
          this.geometry = geometry
          tab.view.setBounds(bounds)
          tab.appliedGeometry = geometry
        }
      }
      tab.view.setVisible(true)
      tab.visible = true
      this.hooks.touch?.(tab)
    }
    for (const item of [...this.tabs, ...this.retired]) {
      if (item.visible && item.target.id !== shown) {
        item.view?.setVisible(false)
        item.visible = false
        this.hooks.touch?.(item)
      }
    }
    this.flushRetired()
    if (this.window.isDestroyed()) return
    // 拖出后管理页还会回传 present；后台窗口的绘制回执只能更新画面，不能抢回焦点。
    if (!this.dragHold && this.window.isFocused?.() !== false) {
      if (shown) {
        if (tab?.view && !tab.view.webContents.isDestroyed?.()) tab.view.webContents.focus()
      } else if (!this.manager.isDestroyed?.()) {
        this.manager.focus()
      }
    }
    // 页面刚显示出来才画得准：采一次它的底色，给选中的标签用（标签要和下面那块页面同色才连得起来）。
    if (tab?.view) this.sampleSurface(tab)
  }

  /**
   * 采一次页面顶部的底色，交给管理页画选中的标签。
   * 取的是**这张标签正下方**那一点（不是页面左上角）：两栏布局的页面（左导航 + 右内容）
   * 左上角是导航，标签压在内容上，取左上角会差出几个色阶、接缝看得出来。
   * 页面能画的层不一定是 body，所以从那个点沿父链找第一个不透明的背景色；
   * 拿不到（页面没就绪、纯透明、被关掉）就留空串，管理页那边退回自己的主题色。
   */
  async sampleSurface(tab, { force = false } = {}) {
    // 已经采过底色且宿主深浅色未变时直接复用缓存，避免反复切换标签触发跨进程 executeJavaScript。
    if (!force && tab.surface && tab.surfaceDark === this.dark) return
    const epoch = tab.epoch
    const dark = this.dark
    const contents = tab.view?.webContents
    if (!contents || contents.isDestroyed()) return
    try {
      // 标签的中心 x 在管理页的 DOM 里：视图和管理页同宽同原点，这个 x 直接就是页面里的 x。
      const centerX = await this.manager
        .executeJavaScript(`window.launcherTabCenterX?.(${JSON.stringify(tab.target.id)}) ?? 0`, true)
        .catch(() => 0)
      const x = Math.max(4, Math.round(Number(centerX) || 8))
      const color = await contents.executeJavaScript(
        `(() => {
          const parse = (v) => {
            const m = /^rgba?\\(\\s*([\\d.]+)[ ,]+([\\d.]+)[ ,]+([\\d.]+)(?:\\s*[,/]\\s*([\\d.]+))?\\s*\\)$/i.exec(v || '')
            return m ? [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])] : null
          }
          const visible = (v) => !!v && v !== 'transparent' && !/rgba\\([^)]*,\\s*0(\\.0+)?\\s*\\)$/.test(v)
          const layers = []
          let fallback = ''
          for (let el = document.elementFromPoint(${x}, 8); el; el = el.parentElement) {
            const value = getComputedStyle(el).backgroundColor
            const c = parse(value)
            if (c) {
              if (c[3] <= 0) continue
              layers.push(c)
              if (c[3] >= 0.999) break
            } else if (!fallback && visible(value)) {
              fallback = value
            }
          }
          if (!layers.length) {
            const body = getComputedStyle(document.body).backgroundColor
            const c = parse(body)
            if (c && c[3] > 0) layers.push(c)
            else return fallback || (visible(body) ? body : '')
          }
          // 若页面顶栏是半透明底色，按从底到顶合成实色 rgb，避免选中标签在圆角搭接处出现双层竖线
          let [r, g, b, a] = layers[layers.length - 1]
          if (a < 0.999) {
            const root = parse(getComputedStyle(document.documentElement).backgroundColor)
            const [br, bg, bb] = root && root[3] >= 0.999 ? root : (matchMedia('(prefers-color-scheme: dark)').matches ? [24, 24, 27] : [255, 255, 255])
            r = r * a + br * (1 - a); g = g * a + bg * (1 - a); b = b * a + bb * (1 - a)
          }
          for (let i = layers.length - 2; i >= 0; i--) {
            const [lr, lg, lb, la] = layers[i]
            r = lr * la + r * (1 - la); g = lg * la + g * (1 - la); b = lb * la + b * (1 - la)
          }
          return 'rgb(' + Math.round(r) + ', ' + Math.round(g) + ', ' + Math.round(b) + ')'
        })()`,
        true,
      )
      const surface = typeof color === 'string' ? color.trim().slice(0, 40) : ''
      // 异步采色返回时视图可能已经迁到另一窗口，旧容器不能再改它的呈现状态。
      if (!this.tabs.includes(tab) || tab.epoch !== epoch) return
      // 记住本次采色对应的深浅色（即使页面固定配色、色值本身没变，也能命中后续切换缓存）。
      tab.surfaceDark = surface ? dark : undefined
      // 标签上的字也跟着底色走：底色亮用深字、暗用浅字（按亮度取，不看主题 —— 底色是下面那块页面给的）。
      const ink = surfaceInk(surface)
      if (surface === tab.surface && ink === tab.ink) return
      tab.ink = ink
      tab.surface = surface
      // 只有选中的那个标签要这个颜色；不是当前标签就等它被选中时再重画。
      if (tab.target.id === this.selected) this.render(false)
    } catch { /* 页面还没准备好：下次 present 再采 */ }
  }

  /** 重采当前选中标签的底色（页面配色变了、或者主题切了）。 */
  resampleSelected() {
    const tab = this.tabs.find((item) => item.target.id === this.selected)
    if (tab?.view) void this.sampleSurface(tab, { force: true })
  }

  /** 重载指定标签页；后台标签也能单独刷新，不重建视图、不触碰实例进程。 */
  reloadTab(id = this.selected) {
    const tab = this.tabs.find((item) => item.target.id === id)
    if (!tab) return false
    if (tab.discarded || !tab.view) {
      this.hooks.restore?.(tab)
      return true
    }
    if (!tab.view.webContents?.isDestroyed?.()) {
      tab.view.webContents.reload()
      return true
    }
    return false
  }

  /** 页面加载完再采一次（present 那次可能采到加载屏的颜色）；只关心正选中的那张。 */
  resample(id) {
    const tab = this.tabs.find((item) => item.target.id === id)
    if (!tab) return
    // 无论前台还是后台，页面重新加载完后旧采色缓存都作废；后台页等下次切回时再采。
    tab.surfaceDark = undefined
    if (tab.target.id !== this.selected) return
    // 首屏画出来再采：did-stop-loading 之后应用还会补一帧布局/主题。
    setTimeout(() => { if (this.tabs.includes(tab) && tab.target.id === this.selected) void this.sampleSurface(tab, { force: true }) }, 300)
  }

  attach(tab, { index = this.tabs.length, activate = true, selected, rollback = false } = {}) {
    // 宿主窗口没了就挂不上去；明确报错，别把 null 传给原生 setBounds。
    if (!this.alive) throw new Error('管理页窗口已销毁')
    const bounds = this.tabBounds()
    const geometry = JSON.stringify(bounds)
    tab.visible = false
    if (tab.view) {
      tab.view.setVisible(false)
      tab.view.setBounds(bounds)
      tab.appliedGeometry = geometry
      this.window.contentView.addChildView(tab.view)
    } else {
      tab.appliedGeometry = ''
    }
    if (!this.geometry) this.geometry = geometry
    this.tabs.splice(index, 0, tab)
    if (rollback) this.selected = selected
    else if (activate) this.selected = tab.target.id
    this.render(true)
  }

  detach(tab) {
    const index = this.tabs.indexOf(tab)
    const selected = this.selected
    if (!this.window.isDestroyed() && tab.view) this.window.contentView.removeChildView(tab.view)
    tab.view?.setVisible(false)
    tab.visible = false
    tab.appliedGeometry = ''
    tab.surfaceDark = undefined
    if (index >= 0) this.tabs.splice(index, 1)
    this.retired = this.retired.filter((item) => item !== tab)
    if (!this.retired.length && this.retiredTimer !== null) {
      clearTimeout(this.retiredTimer)
      this.retiredTimer = null
    }
    if (index >= 0 && this.selected === tab.target.id) this.selected = this.tabs[Math.max(0, index - 1)]?.target.id ?? ''
    this.render(true)
    return { index, selected }
  }

  reveal(tab, options) {
    this.selected = tab.target.id
    this.render(true)
    this.hooks.reveal(options)
  }

  changed() {
    this.render(false)
  }

  action(request) {
    const prevSelected = this.selected
    switch (request.action) {
      case 'select':
        if ('request' in request) this.selectionRequest = request.request
        if (!request.id || this.tabs.some((tab) => tab.target.id === request.id)) this.selected = request.id
        break
      case 'reorder':
        if (this.orderRequest !== null && request.request <= this.orderRequest) return
        this.tabs = reorderBy(this.tabs, request.ids, (tab) => tab.target.id)
        this.orderRequest = request.request
        break
      case 'close-tab':
        this.close(request.id)
        break
      case 'close-active':
        this.close(this.selected)
        break
      case 'next':
      case 'previous': {
        // 管理首页只属于启动器窗口；独立窗口正反循环都只在自己的标签之间切换。
        const ids = this.tabs.map((tab) => tab.target.id)
        if (this.kind === 'internal') ids.unshift('')
        const index = ids.indexOf(this.selected)
        this.selected = ids[(index + (request.action === 'previous' ? -1 : 1) + ids.length) % ids.length] ?? ''
        break
      }
      case 'reload': {
        const tab = this.tabs.find((item) => item.target.id === this.selected)
        if (tab) this.reloadTab(tab.target.id)
        else if (!this.manager.isDestroyed?.()) this.manager.reload()
        break
      }
      case 'layout':
        this.headerHeight = request.height
        this.layout()
        return
      case 'tab-strip':
        this.stripLayout = request
        return
      case 'present':
        this.present(request.serial)
        return
      case 'overlay':
        if (this.overlay === request.open) return
        this.overlay = request.open
        if (!this.overlay && this.selected) {
          const active = this.tabs.find((item) => item.target.id === this.selected)
          if (active && (active.discarded || !active.view)) this.hooks.restore?.(active)
        }
        // 换一个呈现序号，走同一条「管理页画完再回执」的路径切换可见性，不另开一套显示逻辑。
        this.render(true)
        return
      default:
        return
    }
    if (prevSelected !== this.selected) {
      if (prevSelected) {
        const prevTab = this.tabs.find((item) => item.target.id === prevSelected)
        if (prevTab) this.hooks.touch?.(prevTab)
      }
      if (this.selected) {
        const nextTab = this.tabs.find((item) => item.target.id === this.selected)
        if (nextTab) {
          this.hooks.touch?.(nextTab)
          if (nextTab.discarded || !nextTab.view) this.hooks.restore?.(nextTab)
        }
      }
    }
    this.layout()
    this.render(false)
  }

  close(id) {
    const index = this.tabs.findIndex((tab) => tab.target.id === id)
    if (index < 0) return
    // 只释放页面，不向服务端发 stop；关闭标签不等于关闭正在运行的 DSH 实例。
    this.retired.push(...this.tabs.splice(index, 1))
    this.hooks.retire(this.retired.at(-1))
    if (this.selected === id) this.selected = this.tabs[Math.max(0, index - 1)]?.target.id ?? ''
    this.scheduleRetiredFlush()
  }

  destroy(tab) {
    this.hooks.dispose(tab.viewId)
  }

  render(force) {
    if (this.window.isDestroyed()) return
    this.hooks.changed?.()
    if (force || this.presentation === 0 || this.renderedSelection !== this.selected || this.retired.length) {
      this.presentation += 1
      this.renderedSelection = this.selected
    }
    const value = JSON.stringify({
      active: this.selected,
      lang: this.lang,
      theme: this.theme,
      standalone: this.kind === 'window',
      reduceMotion: this.hooks.reducedMotion?.() === true,
      presentation: this.presentation,
      request: this.selectionRequest,
      orderRequest: this.orderRequest,
      detach: this.hooks.detach?.() || { supported: false, drag: false },
      detachResult: this.detachResult,
      // 新外壳有实例标签菜单（刷新页面 / 重启实例 / 移动标签）与「+」原地原生新建菜单；旧外壳不发这些字段，页面自动降级。
      tabMenu: true,
      addTabMenu: true,
      enabled: this.active,
      // 选中那块页面顶部的底色：管理页拿它画选中的标签，标签才和下面的页面连成一片。
      surface: this.tabs.find((tab) => tab.target.id === this.selected)?.surface || '',
      // ink 是配套的标签字色（底色亮就给深字）
      ink: this.tabs.find((tab) => tab.target.id === this.selected)?.ink || '',
      tabs: this.tabs.map((tab) => ({
        id: tab.target.id,
        title: tab.target.title,
        pageTitle: tab.pageTitle,
        stopped: tab.discarded ? (tab.target?.status !== 'running' && tab.target?.status !== 'starting') : !tab.loaded,
        discarded: Boolean(tab.discarded),
      })),
    })
    if (!force && value === this.rendered) return
    this.rendered = value
    this.manager.executeJavaScript(`window.updateInternalTabs?.(${value})`).catch(() => {})
  }
}
