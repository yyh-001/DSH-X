/**
 * 启动器统一动效原语与编排运行时：
 * - 统一时长刻度、语义物理缓动曲线与「减少动态」实时检测；
 * - 提供磁吸滑块指示器（installSlidingIndicator）、方向性面板与详情切换（transitionPane / autoObservePanes）、
 *   上限封顶的列表/卡片阶梯入场（staggerReveal，带签名防 1.5s SSE 轮询重播）、
 *   主题/字体平滑过渡（withThemeTransition：优先 View Transitions API，降级定时类名）、
 *   锚点方向感知弹层（syncPopoverPlacement）、轻提示动效（animateToast）及精细指针卡片微光（installSpotlight）。
 * 同时挂载到 globalThis.launcherMotion 与 globalThis.DSHMotion，100% 向后兼容既有脚本与单测沙箱。
 */
(() => {
  const doc = typeof document !== 'undefined' ? document : null
  const root = doc ? doc.documentElement : null
  const media = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null

  const duration = Object.freeze({
    // 与 launcher.css 的 --motion-* 五档基础刻度对齐，并扩展交互编排语义刻度
    micro: 90,
    instant: 120,
    fast: 150,
    base: 220,
    slow: 280,
    enter: 460,
    paneExit: 90,
    paneEnter: 260,
    detailEnter: 220,
    dialogOpen: 220,
    dialogClose: 170,
    disclosure: 220,
    tabGlide: 220,
    tabEnter: 180,
    pillSlide: 240,
    staggerStep: 24,
    staggerMax: 160,
    themeFade: 260,
    toastEnter: 220,
    toastExit: 160,
    listAdd: 420,
    listShift: 360,
    listRemove: 180,
    listDelay: 70,
    sortLift: 160,
    sortSettle: 200,
    bootOut: 300,
    bootStagger: 100,
  })

  const ease = Object.freeze({
    standard: 'cubic-bezier(.2, .8, .2, 1)',
    decelerate: 'cubic-bezier(.22, 1, .36, 1)',
    accelerate: 'cubic-bezier(.4, 0, 1, 1)',
    spring: 'cubic-bezier(.2, 1.3, .32, 1)',
    // 进阶物理曲线：silk 无过冲干脆收敛，snappy 面向瞬时反馈，springSoft / springCrisp 面向磁吸滑块与轻弹态
    silk: 'cubic-bezier(.16, 1, .3, 1)',
    snappy: 'cubic-bezier(.2, 0, 0, 1)',
    springSoft: 'cubic-bezier(.22, 1.18, .36, 1)',
    springCrisp: 'cubic-bezier(.18, 1.28, .3, 1)',
  })

  // WHATWG DOM §7.1：DOMTokenList.remove/add 即使目标类未变化也会重写 class 属性并触发 MutationRecord。
  // 统一先读后写，杜绝空操作在 Blink 中引发 MutationObserver 微任务或 rAF 死循环。
  function addClass(el, ...names) {
    const cl = el?.classList
    if (!cl?.add) return false
    let changed = false
    for (const name of names) {
      if (!cl.contains?.(name)) {
        cl.add(name)
        changed = true
      }
    }
    return changed
  }

  function removeClass(el, ...names) {
    const cl = el?.classList
    if (!cl?.remove) return false
    let changed = false
    for (const name of names) {
      if (cl.contains?.(name)) {
        cl.remove(name)
        changed = true
      }
    }
    return changed
  }

  function setStyleProp(el, prop, value) {
    const st = el?.style
    if (!st?.setProperty) return false
    if (typeof st.getPropertyValue === 'function' && st.getPropertyValue(prop) === value) return false
    st.setProperty(prop, value)
    return true
  }

  function removeStyleProp(el, prop) {
    const st = el?.style
    if (!st?.removeProperty) return false
    if (typeof st.getPropertyValue === 'function' && !st.getPropertyValue(prop)) return false
    st.removeProperty(prop)
    return true
  }

  function setHidden(el, value) {
    if (!el) return false
    const next = Boolean(value)
    if (Boolean(el.hidden) === next) return false
    el.hidden = next
    return true
  }

  // 同时认系统媒体查询、应用内类名与 data 属性（兼容 'true' 与 '1'），避免开场期或外部脚本只写 dataset 时漏判
  const reducedSources = () => {
    const rawAttr = root?.dataset?.reduceMotion ?? root?.getAttribute?.('data-reduce-motion')
    const m = media?.matches ? 1 : 0
    const c = root?.classList?.contains?.('reduce-motion') ? 1 : 0
    const a = (rawAttr === 'true' || rawAttr === '1') ? 1 : 0
    return (m << 2) | (c << 1) | a
  }
  const reduced = () => reducedSources() !== 0

  const listeners = new Set()
  let observer = null
  let lastReduced = false
  let lastReducedSources = 0
  const notify = () => {
    const sources = reducedSources()
    const state = sources !== 0
    // 无关 class 变更（如 theme-transitioning 或 Blink 空 remove）不会改变减少动态源位图，直接短路防循环
    if (state === lastReduced && sources === lastReducedSources) return
    lastReduced = state
    lastReducedSources = sources
    for (const listener of [...listeners]) listener(state)
  }

  function attach() {
    lastReducedSources = reducedSources()
    lastReduced = lastReducedSources !== 0
    media?.addEventListener?.('change', notify)
    if (typeof MutationObserver === 'function' && root && !observer) {
      observer = new MutationObserver(notify)
      observer.observe(root, { attributes: true, attributeFilter: ['data-reduce-motion', 'class'] })
    }
  }

  function detach() {
    media?.removeEventListener?.('change', notify)
    observer?.disconnect()
    observer = null
  }

  function onReduceChange(listener) {
    if (typeof listener !== 'function') return () => {}
    if (!listeners.size) attach()
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
      if (!listeners.size) detach()
    }
  }

  const scheduleFrame = (fn) => (
    typeof requestAnimationFrame === 'function'
      ? requestAnimationFrame(fn)
      : (typeof setTimeout === 'function' ? setTimeout(fn, 16) : (fn(), 0))
  )
  const cancelFrame = (id) => {
    if (!id) return
    if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(id)
    else if (typeof clearTimeout === 'function') clearTimeout(id)
  }

  /**
   * 装饰动画的共用帧时钟：看板娘和水面挂在同一个 rAF 上，固定 60fps 出帧。
   * 为什么要收口：两个循环各跑各的时，看板娘每个显示帧都更新（ProMotion 屏上就是 120 次/秒），
   * 水面另按 24fps 画，两拍错开，合成器几乎每个 vsync 都要把整窗重新合成、重算首页卡片的
   * backdrop-filter 模糊——GPU 占用就是这么堆起来的。同一拍改完再交一帧，高刷屏上也封顶 60。
   */
  const DECOR_FRAME_MS = 1000 / 60
  const frameListeners = new Set()
  let frameId = 0
  let lastFrame = 0
  const frameLoop = (now) => {
    frameId = 0
    if (!frameListeners.size) return
    // 留 1ms 余量：60Hz 下每个 vsync、120Hz 下每 2 个出一帧，不会因为计时抖动隔一拍跳一拍
    if (!lastFrame || now - lastFrame >= DECOR_FRAME_MS - 1) {
      lastFrame = now
      for (const listener of [...frameListeners]) listener(now)
    }
    if (frameListeners.size) frameId = requestAnimationFrame(frameLoop)
  }

  /** 订阅装饰帧；返回退订函数。没有订阅者时整个 rAF 循环停掉，不空转。 */
  function onFrame(listener) {
    if (typeof listener !== 'function' || typeof requestAnimationFrame !== 'function') return () => {}
    frameListeners.add(listener)
    if (!frameId) frameId = requestAnimationFrame(frameLoop)
    return () => {
      frameListeners.delete(listener)
      if (frameListeners.size || !frameId) return
      cancelAnimationFrame(frameId)
      frameId = 0
      lastFrame = 0
    }
  }

  function animate(node, frames, options = {}) {
    if (!node || reduced() || typeof node.animate !== 'function') return null
    return node.animate(frames, { duration: duration.base, easing: ease.standard, ...options })
  }

  // ---- 1. 磁吸滑块指示器（installSlidingIndicator） ----

  const indicatorMap = new WeakMap()
  const indicatorRegistry = new Set()

  // 这些容器已有 launcher.css 专属滑块（.nav-pill / ::after / ::before），自动扫描跳过以免双层叠影
  const INDICATOR_OWNED_SELECTOR = '.settings-nav, .launch-isolation-tabs, .pick-home-tabs, .environment-plugin-subtabs'
  const AUTO_INDICATOR_SELECTOR = [
    '[data-motion-indicator]:not([data-motion-indicator="off"])',
    '.ra-pair-tabs',
    '.ra-mode-seg',
    '.connection-kind-tabs',
    '.connection-auth-tabs',
    '.sess-device-bar',
    '.env-device-bar',
    '.font-scale-seg',
    '.seg',
  ].join(', ')

  function queryChildren(container, selector) {
    if (!container) return []
    if (selector && typeof container.querySelectorAll === 'function') {
      try {
        return [...container.querySelectorAll(selector)]
      } catch {
        // 某些轻量 mock DOM 不认 :scope，降级遍历直接子元素
      }
    }
    return container.children ? [...container.children] : []
  }

  function isElementHidden(node) {
    if (!node) return true
    if (node.hidden) return true
    if (typeof node.closest === 'function' && node.closest('[hidden]')) return true
    if (typeof node.getClientRects === 'function' && node.getClientRects().length === 0) return true
    return false
  }

  function findActiveTab(container, options) {
    if (typeof options.getActive === 'function') return options.getActive(container) || null
    if (typeof options.activeSelector === 'string' && typeof container.querySelector === 'function') {
      const hit = container.querySelector(options.activeSelector)
      if (hit) return hit
    }
    const items = queryChildren(container, options.itemSelector).filter((el) => (
      el && !el.hidden && !el.classList?.contains?.(options.indicatorClass || 'motion-indicator')
    ))
    for (const item of items) {
      if (item.getAttribute?.('aria-selected') === 'true') return item
      if (item.getAttribute?.('aria-pressed') === 'true') return item
      const current = item.getAttribute?.('aria-current')
      if (current === 'page' || current === 'true') return item
      if (item.classList?.contains?.('is-active') || item.classList?.contains?.('active')) return item
      if (item.dataset?.active === 'true') return item
      const input = item.querySelector?.('input[type="radio"], input[type="checkbox"]')
      if (input?.checked) return item
    }
    return null
  }

  function measureRelativeRect(container, target) {
    if (!container || !target) return null
    if (container.hidden || target.hidden) return null
    // 优先用 offset*（与滚动容器、祖先 CSS transform 解耦）；非直接 offsetParent 或单测 mock 时回退到 BCR
    const hasOffsets = typeof target.offsetWidth === 'number' && typeof target.offsetHeight === 'number'
      && typeof target.offsetLeft === 'number' && typeof target.offsetTop === 'number'
      && target.offsetWidth > 0 && target.offsetHeight > 0
      && (!target.offsetParent || target.offsetParent === container)
    if (hasOffsets) {
      return {
        x: target.offsetLeft,
        y: target.offsetTop,
        width: target.offsetWidth,
        height: target.offsetHeight,
      }
    }
    if (typeof container.getBoundingClientRect === 'function' && typeof target.getBoundingClientRect === 'function') {
      const cRect = container.getBoundingClientRect()
      const tRect = target.getBoundingClientRect()
      if (!tRect || tRect.width <= 0 || tRect.height <= 0 || !cRect || cRect.width <= 0) return null
      const scrollLeft = Number(container.scrollLeft) || 0
      const scrollTop = Number(container.scrollTop) || 0
      const clientLeft = Number(container.clientLeft) || 0
      const clientTop = Number(container.clientTop) || 0
      return {
        x: Math.round((tRect.left - cRect.left + scrollLeft - clientLeft) * 100) / 100,
        y: Math.round((tRect.top - cRect.top + scrollTop - clientTop) * 100) / 100,
        width: Math.round(tRect.width * 100) / 100,
        height: Math.round(tRect.height * 100) / 100,
      }
    }
    return null
  }

  function installSlidingIndicator(container, options = {}) {
    if (!container || container.dataset?.motionIndicator === 'off') {
      return { update: () => false, refresh: () => false, destroy: () => {}, isActive: () => false }
    }
    const existing = indicatorMap.get(container)
    if (existing) {
      existing.update({ instant: Boolean(options.instant) })
      return existing
    }

    const indicatorClass = options.indicatorClass || 'motion-indicator'
    const variant = options.variant || (container.dataset?.motionIndicator === 'underline' ? 'underline' : 'pill')
    const mode = options.mode || (variant === 'underline' ? 'transform' : 'auto')

    let pill = typeof container.querySelector === 'function'
      ? container.querySelector(`.${indicatorClass}`)
      : null
    let createdPill = false
    const mountPill = () => {
      if (!pill) return false
      if (pill.parentElement === container || pill.parentNode === container) return false
      if (typeof container.prepend === 'function') container.prepend(pill)
      else if (typeof container.insertBefore === 'function') container.insertBefore(pill, container.firstChild || null)
      else container.appendChild?.(pill)
      return true
    }
    if (!pill && doc && typeof doc.createElement === 'function') {
      pill = doc.createElement('span')
      pill.className = `${indicatorClass} ${indicatorClass}--${variant}`
      pill.setAttribute?.('aria-hidden', 'true')
      pill.dataset && (pill.dataset.motionRole = 'indicator')
      mountPill()
      createdPill = true
    }

    let destroyed = false
    let ready = false
    let pendingFrame = 0
    let settleFrame = 0
    let mutationObserver = null
    let resizeObserver = null
    let unsubReduce = null

    const setDisabledVisual = () => {
      ready = false
      cancelFrame(pendingFrame)
      pendingFrame = 0
      cancelFrame(settleFrame)
      settleFrame = 0
      removeClass(container, 'has-motion-indicator')
      removeClass(pill, 'is-ready', 'is-instant')
      setHidden(pill, true)
    }

    const update = ({ instant = false } = {}) => {
      if (destroyed) return false
      // 减少动态下彻底退回原生静态选中态，绝不产生任何滑块位移或过渡
      if (reduced()) {
        setDisabledVisual()
        return false
      }
      const active = findActiveTab(container, options)
      const geom = measureRelativeRect(container, active)
      if (!geom) {
        ready = false
        removeClass(container, 'has-motion-indicator')
        removeClass(pill, 'is-ready')
        return false
      }

      // 动态分段栏（如 #environmentDeviceBar）用 innerHTML 重绘选项时会冲掉预置的 .motion-indicator；
      // 定位前自动补挂回容器并强制本次瞬移落位，避免滑块游离导致选中项透明无高亮，或从 (0, 0) 飞入。
      const reattached = mountPill()
      const snap = instant || !ready || reattached
      setHidden(pill, false)
      addClass(container, 'has-motion-indicator')
      if (snap) addClass(pill, 'is-instant')

      // 同时写入 CSS 变量与 GPU transform，便于主题样式定制和纯 compositor 驱动
      setStyleProp(container, '--mi-x', `${geom.x}px`)
      setStyleProp(container, '--mi-y', `${geom.y}px`)
      setStyleProp(container, '--mi-w', `${geom.width}px`)
      setStyleProp(container, '--mi-h', `${geom.height}px`)
      if (pill?.style) {
        if (mode === 'transform') {
          const nextTransform = variant === 'underline'
            ? `translate3d(${geom.x}px, ${geom.y + geom.height}px, 0) scaleX(${geom.width})`
            : `translate3d(${geom.x}px, ${geom.y}px, 0) scaleX(${geom.width}) scaleY(${geom.height})`
          if (pill.style.transform !== nextTransform) pill.style.transform = nextTransform
        } else {
          const nextW = `${geom.width}px`
          const nextH = `${geom.height}px`
          const nextT = `translate3d(${geom.x}px, ${geom.y}px, 0)`
          if (pill.style.width !== nextW) pill.style.width = nextW
          if (pill.style.height !== nextH) pill.style.height = nextH
          if (pill.style.transform !== nextT) pill.style.transform = nextT
        }
      }

      ready = true
      addClass(pill, 'is-ready')
      if (snap) {
        cancelFrame(settleFrame)
        // 首次落位、重挂或窗口缩放后下一帧再恢复过渡，避免从 (0, 0) 飞入
        settleFrame = scheduleFrame(() => {
          settleFrame = 0
          if (!destroyed) removeClass(pill, 'is-instant')
        })
      }
      return true
    }

    const scheduleUpdate = (instant = false) => {
      if (destroyed || reduced()) return
      cancelFrame(pendingFrame)
      pendingFrame = scheduleFrame(() => {
        pendingFrame = 0
        update({ instant })
      })
    }

    const onInteract = () => {
      if (destroyed || reduced()) return
      scheduleUpdate(false)
    }
    container.addEventListener?.('click', onInteract)
    container.addEventListener?.('change', onInteract)

    if (typeof MutationObserver === 'function') {
      mutationObserver = new MutationObserver((records) => {
        if (destroyed || reduced()) return
        // 忽略指示器自身属性、容器自身 class 切换（has-motion-indicator）以及纯补挂 pill 产生的 childList，避免自我循环
        const meaningful = records.some((rec) => {
          if (rec.target === pill) return false
          if (rec.type === 'attributes' && rec.target === container && rec.attributeName === 'class') return false
          if (rec.type === 'childList' && rec.target === container
            && (!rec.removedNodes || rec.removedNodes.length === 0)
            && rec.addedNodes?.length === 1 && rec.addedNodes[0] === pill) {
            return false
          }
          return true
        })
        if (meaningful) scheduleUpdate(false)
      })
      try {
        mutationObserver.observe(container, {
          subtree: true,
          childList: true,
          attributes: true,
          attributeFilter: ['class', 'aria-selected', 'aria-pressed', 'aria-current', 'data-active', 'checked', 'hidden'],
        })
      } catch {
        // 轻量 mock observer 若不支持复杂 options，静默降级
      }
    }

    if (typeof ResizeObserver === 'function') {
      resizeObserver = new ResizeObserver(() => {
        if (destroyed || reduced()) return
        scheduleUpdate(true)
      })
      try { resizeObserver.observe(container) } catch {}
    }

    unsubReduce = onReduceChange((isReduced) => {
      if (isReduced) setDisabledVisual()
      else update({ instant: true })
    })

    const controller = {
      container,
      indicator: pill,
      update,
      refresh: () => update({ instant: true }),
      isActive: () => !destroyed && ready && !reduced(),
      destroy() {
        if (destroyed) return
        destroyed = true
        cancelFrame(pendingFrame)
        cancelFrame(settleFrame)
        container.removeEventListener?.('click', onInteract)
        container.removeEventListener?.('change', onInteract)
        mutationObserver?.disconnect()
        resizeObserver?.disconnect()
        unsubReduce?.()
        removeClass(container, 'has-motion-indicator')
        removeStyleProp(container, '--mi-x')
        removeStyleProp(container, '--mi-y')
        removeStyleProp(container, '--mi-w')
        removeStyleProp(container, '--mi-h')
        if (createdPill) pill?.remove?.()
        indicatorMap.delete(container)
        indicatorRegistry.delete(controller)
      },
    }

    indicatorMap.set(container, controller)
    indicatorRegistry.add(controller)
    update({ instant: true })
    return controller
  }

  function refreshIndicatorsIn(scope) {
    if (reduced()) return
    for (const ctrl of indicatorRegistry) {
      if (!scope || scope === doc || scope.contains?.(ctrl.container)) {
        ctrl.refresh()
      }
    }
  }

  // ---- 2. 方向性面板与详情切入（transitionPane / autoObservePanes） ----

  const paneAnimations = new WeakMap()
  const activePaneAnimations = new Set()

  function resolvePaneTarget(node) {
    if (!node) return null
    // 首页主卡片依赖 backdrop-filter 采样整页背景，绝不能给 #pane-control 自身加透明度/位移层
    if (node.id === 'pane-control') {
      return node.querySelector?.('.launch-presets') || null
    }
    return node
  }

  function transitionPane(node, options = {}) {
    const target = resolvePaneTarget(node)
    if (!target || reduced() || typeof target.animate !== 'function') return null

    const prev = paneAnimations.get(target)
    if (prev) {
      prev.cancel?.()
      paneAnimations.delete(target)
      activePaneAnimations.delete(prev)
    }

    const dir = Number(options.direction) || 0
    const axis = options.axis || (dir !== 0 ? 'x' : 'y')
    const dist = typeof options.distance === 'number'
      ? Math.abs(options.distance)
      : (axis === 'x' ? 10 : 6)
    const fromTransform = axis === 'x'
      ? `translate3d(${(dir < 0 ? -dist : dist)}px, 0, 0)`
      : `translate3d(0, ${dir < 0 ? -dist : dist}px, 0)`

    const ms = typeof options.duration === 'number' ? options.duration : duration.detailEnter
    const easing = options.easing || ease.silk

    // 用 backwards 而非 both：结束后立即交还样式，不压制后续交互或悬停态
    const anim = target.animate(
      [
        { opacity: 0, transform: fromTransform },
        { opacity: 1, transform: 'translate3d(0, 0, 0)' },
      ],
      { duration: ms, easing, fill: 'backwards' },
    )
    if (!anim) return null

    paneAnimations.set(target, anim)
    activePaneAnimations.add(anim)
    const cleanup = () => {
      if (paneAnimations.get(target) === anim) paneAnimations.delete(target)
      activePaneAnimations.delete(anim)
    }
    if (anim.finished && typeof anim.finished.then === 'function') {
      anim.finished.then(cleanup, cleanup)
    }
    return anim
  }

  // ---- 3. 封顶阶梯入场（staggerReveal，带列表身份签名防 SSE 轮询闪烁） ----

  const staggerSignatures = new WeakMap()
  const staggerItemAnimations = new WeakMap()
  const activeStaggerAnimations = new Set()

  function computeItemsSignature(items, explicit) {
    if (explicit !== undefined && explicit !== null) return String(explicit)
    return items.map((item, idx) => {
      const ds = item.dataset || {}
      // 优先读元素自身或其直接主键按钮上的稳定业务 ID，避免 SSE 状态文案/时间戳变化误触发重播
      let key = ds.id || ds.key || ds.launchKey || ds.envId || ds.environment || ds.remoteId
        || ds.connectionId || ds.home || ds.sessionId || ds.preset || ds.themePreset || ds.fontPreset
        || item.id
      if (!key && typeof item.querySelector === 'function') {
        const inner = item.querySelector('[data-environment], [data-home], [data-remote-id], [data-connection-id], [data-id], [data-key]')
        const ids = inner?.dataset
        if (ids) {
          key = ids.environment || ids.home || ids.remoteId || ids.connectionId || ids.id || ids.key || ''
        }
      }
      if (key) return key
      const snippet = String(item.textContent || '').trim().slice(0, 40)
      return snippet ? `${idx}:${snippet}` : String(idx)
    }).join('|')
  }

  function resetStagger(container) {
    if (container) staggerSignatures.delete(container)
  }

  function staggerReveal(container, itemSelector, options = {}) {
    if (!container || reduced()) return []
    if (isElementHidden(container)) return []

    const rawItems = queryChildren(container, itemSelector || ':scope > *')
    const items = rawItems.filter((item) => item && !item.hidden)
    if (!items.length) {
      staggerSignatures.set(container, '')
      return []
    }

    const signature = computeItemsSignature(items, options.signature ?? options.key)
    if (!options.force && staggerSignatures.get(container) === signature) {
      // 列表身份未变化（如 1.5s SSE 状态轮询重画），保持静默零闪烁
      return []
    }
    staggerSignatures.set(container, signature)

    const step = typeof options.step === 'number' && options.step >= 0 ? options.step : duration.staggerStep
    const maxDelay = typeof options.maxDelay === 'number' && options.maxDelay >= 0
      ? options.maxDelay
      : (typeof options.maxTotalDelay === 'number' && options.maxTotalDelay >= 0 ? options.maxTotalDelay : duration.staggerMax)
    const maxItems = typeof options.maxItems === 'number' && options.maxItems > 0 ? options.maxItems : 24
    const distance = typeof options.distance === 'number' ? options.distance : 8
    const ms = typeof options.duration === 'number' ? options.duration : duration.base
    const easing = options.easing || ease.silk

    const started = []
    const limit = Math.min(items.length, maxItems)
    for (let i = 0; i < limit; i += 1) {
      const item = items[i]
      if (typeof item.animate !== 'function') continue
      const prev = staggerItemAnimations.get(item)
      if (prev) {
        prev.cancel?.()
        staggerItemAnimations.delete(item)
        activeStaggerAnimations.delete(prev)
      }
      // 严格限制每项延迟不超过 maxDelay（默认 160ms），即使 50 项长列表依然瞬间到位
      const delay = Math.min(i * step, maxDelay)
      const anim = item.animate(
        [
          { opacity: 0, transform: `translate3d(0, ${distance}px, 0)` },
          { opacity: 1, transform: 'translate3d(0, 0, 0)' },
        ],
        { duration: ms, delay, easing, fill: 'backwards' },
      )
      if (!anim) continue
      staggerItemAnimations.set(item, anim)
      activeStaggerAnimations.add(anim)
      started.push(anim)
      const cleanup = () => {
        if (staggerItemAnimations.get(item) === anim) staggerItemAnimations.delete(item)
        activeStaggerAnimations.delete(anim)
      }
      if (anim.finished && typeof anim.finished.then === 'function') {
        anim.finished.then(cleanup, cleanup)
      }
    }
    return started
  }

  // ---- 4. 主题 / 色板 / 字体平滑过渡（withThemeTransition） ----

  let themeFadeTimer = 0
  let themeReduceUnsub = null
  // 递增代际号：防止连点切主题时，被跳过的旧过渡 finished/定时器回写，把新过渡刚挂上的类与变量提前清掉
  let themeTransitionSeq = 0

  function clearThemeTransitionState() {
    if (themeFadeTimer) {
      if (typeof clearTimeout === 'function') clearTimeout(themeFadeTimer)
      themeFadeTimer = 0
    }
    if (themeReduceUnsub) {
      themeReduceUnsub()
      themeReduceUnsub = null
    }
    removeClass(root, 'theme-transitioning', 'theme-vt-fade', 'theme-vt-radial')
    removeStyleProp(root, '--theme-x')
    removeStyleProp(root, '--theme-y')
    removeStyleProp(root, '--theme-r')
  }

  function watchThemeReduce() {
    if (themeReduceUnsub || !root) return
    themeReduceUnsub = onReduceChange((isReduced) => {
      if (isReduced) {
        themeTransitionSeq += 1
        clearThemeTransitionState()
      }
    })
  }

  function resolveOriginPoint(originEvent) {
    if (!originEvent) return null
    const src = originEvent.event || originEvent
    if (typeof src.clientX === 'number' && typeof src.clientY === 'number'
      && (src.clientX > 0 || src.clientY > 0)) {
      return { x: src.clientX, y: src.clientY }
    }
    if (typeof src.x === 'number' && typeof src.y === 'number') {
      return { x: src.x, y: src.y }
    }
    if (typeof src.getBoundingClientRect === 'function') {
      const rect = src.getBoundingClientRect()
      if (rect && rect.width > 0 && rect.height > 0) {
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
      }
    }
    return null
  }

  function withThemeTransition(fn, originEvent) {
    if (typeof fn !== 'function') return Promise.resolve()

    const seq = ++themeTransitionSeq

    // 减少动态模式：同步立即生效，绝不调用 startViewTransition 或挂过渡类
    if (reduced()) {
      clearThemeTransitionState()
      return Promise.resolve(fn())
    }

    const opts = originEvent && typeof originEvent === 'object' ? originEvent : null
    const fadeMs = typeof opts?.duration === 'number' && opts.duration > 0 ? opts.duration : duration.themeFade
    const forceClass = opts?.mode === 'class'

    const runClassFallback = (alreadyApplied) => {
      if (themeFadeTimer && typeof clearTimeout === 'function') {
        clearTimeout(themeFadeTimer)
        themeFadeTimer = 0
      }
      removeClass(root, 'theme-vt-fade', 'theme-vt-radial')
      addClass(root, 'theme-transitioning')
      watchThemeReduce()

      let result
      let syncError
      let threw = false
      if (!alreadyApplied) {
        try {
          result = fn()
        } catch (err) {
          syncError = err
          threw = true
        }
      }

      const scheduleCleanup = () => {
        if (typeof setTimeout === 'function') {
          themeFadeTimer = setTimeout(() => {
            themeFadeTimer = 0
            if (seq === themeTransitionSeq) clearThemeTransitionState()
          }, fadeMs)
        } else if (seq === themeTransitionSeq) {
          clearThemeTransitionState()
        }
      }

      if (threw) {
        if (seq === themeTransitionSeq) clearThemeTransitionState()
        return Promise.reject(syncError)
      }
      scheduleCleanup()
      return Promise.resolve(result)
    }

    // 优先使用原生 View Transitions API，兼顾径向光圈扩散与丝滑交叉淡入，永不锁死交互
    if (!forceClass && doc && typeof doc.startViewTransition === 'function') {
      clearThemeTransitionState()
      watchThemeReduce()
      const origin = resolveOriginPoint(originEvent)
      const vw = typeof innerWidth === 'number' ? innerWidth : 0
      const vh = typeof innerHeight === 'number' ? innerHeight : 0
      const useRadial = Boolean(origin && vw > 0 && vh > 0 && typeof root?.animate === 'function')
      if (useRadial) {
        const radius = Math.hypot(Math.max(origin.x, vw - origin.x), Math.max(origin.y, vh - origin.y))
        setStyleProp(root, '--theme-x', `${Math.round(origin.x)}px`)
        setStyleProp(root, '--theme-y', `${Math.round(origin.y)}px`)
        setStyleProp(root, '--theme-r', `${Math.ceil(radius)}px`)
        addClass(root, 'theme-vt-radial')
      } else {
        addClass(root, 'theme-vt-fade')
      }

      let invoked = false
      let vt
      try {
        vt = doc.startViewTransition(() => {
          invoked = true
          return fn()
        })
      } catch {
        return runClassFallback(invoked)
      }

      // Chromium 并发切主题跳过旧过渡时会同时 reject updateCallbackDone / ready / finished，
      // 无论是否径向模式都必须挂安全 catch，杜绝控制台 Uncaught (in promise): AbortError。
      vt?.updateCallbackDone?.catch?.(() => {})
      if (useRadial && vt?.ready && typeof vt.ready.then === 'function') {
        vt.ready.then(() => {
          if (seq !== themeTransitionSeq || reduced()) return
          const radius = Math.hypot(Math.max(origin.x, vw - origin.x), Math.max(origin.y, vh - origin.y))
          try {
            root.animate(
              {
                clipPath: [
                  `circle(0px at ${origin.x}px ${origin.y}px)`,
                  `circle(${Math.ceil(radius)}px at ${origin.x}px ${origin.y}px)`,
                ],
              },
              {
                duration: Math.max(fadeMs, 340),
                easing: ease.silk,
                pseudoElement: '::view-transition-new(root)',
              },
            )
          } catch {
            // 不支持 pseudoElement 时由 CSS 默认交叉淡入兜底
          }
        }).catch(() => {})
      } else {
        vt?.ready?.catch?.(() => {})
      }

      const finished = vt?.finished && typeof vt.finished.then === 'function'
        ? vt.finished
        : Promise.resolve()
      return finished.catch(() => {}).then(() => {
        if (seq === themeTransitionSeq) clearThemeTransitionState()
      })
    }

    return runClassFallback(false)
  }

  // ---- 5. 锚点方向感知弹层、轻提示与指针微光 ----

  function syncPopoverPlacement(panel, trigger) {
    if (!panel || panel.hidden) return null
    const anchor = trigger || (panel.id && doc?.querySelector?.(`[aria-controls="${panel.id}"]`))
    if (!anchor || typeof panel.getBoundingClientRect !== 'function' || typeof anchor.getBoundingClientRect !== 'function') {
      return null
    }
    const pRect = panel.getBoundingClientRect()
    const aRect = anchor.getBoundingClientRect()
    if (!pRect || !aRect) return null
    const placement = pRect.top + pRect.height * 0.5 < aRect.top + aRect.height * 0.5 ? 'top' : 'bottom'
    if (panel.dataset) panel.dataset.placement = placement
    return placement
  }

  function animateToast(node, entering = true) {
    if (!node || reduced() || typeof node.animate !== 'function') return null
    const frames = entering
      ? [
        { opacity: 0, transform: 'translate3d(0, -8px, 0) scale(.975)' },
        { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)' },
      ]
      : [
        { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)' },
        { opacity: 0, transform: 'translate3d(0, -6px, 0) scale(.98)' },
      ]
    return node.animate(frames, {
      duration: entering ? duration.toastEnter : duration.toastExit,
      easing: entering ? ease.silk : ease.accelerate,
      fill: 'backwards',
    })
  }

  const DEFAULT_SPOTLIGHT_SELECTOR = [
    '.theme-option',
    '.theme-swatch',
    '.font-option',
    '.font-card',
    '.pack-card',
    '.plugin-market-card',
    '.plugin-installed-card',
    '.remote-device-card',
    '.sess-ana-hero',
    '[data-motion-spotlight]',
  ].join(', ')

  function installSpotlight(targetRoot = doc, selector = DEFAULT_SPOTLIGHT_SELECTOR) {
    if (!targetRoot || typeof targetRoot.addEventListener !== 'function') {
      return { destroy: () => {} }
    }
    const fineMedia = typeof matchMedia === 'function' ? matchMedia('(hover: hover) and (pointer: fine)') : null
    let destroyed = false
    let activeCard = null
    let rafId = 0
    let lastX = 0
    let lastY = 0
    let scrolling = false
    let scrollTimer = 0

    const isEligible = () => !destroyed && !reduced() && (!fineMedia || fineMedia.matches !== false)

    const clearCard = () => {
      if (!activeCard) return
      if (activeCard.dataset) delete activeCard.dataset.spotlightActive
      activeCard = null
    }

    const flush = () => {
      rafId = 0
      if (!activeCard || !isEligible() || scrolling) return
      if (typeof activeCard.getBoundingClientRect !== 'function') return
      const rect = activeCard.getBoundingClientRect()
      if (!rect || rect.width <= 0 || rect.height <= 0) return
      const x = Math.max(0, Math.min(rect.width, lastX - rect.left))
      const y = Math.max(0, Math.min(rect.height, lastY - rect.top))
      activeCard.style?.setProperty?.('--mx', `${x.toFixed(1)}px`)
      activeCard.style?.setProperty?.('--my', `${y.toFixed(1)}px`)
    }

    const onPointerMove = (event) => {
      if (!isEligible() || scrolling) {
        clearCard()
        return
      }
      if (event.pointerType && event.pointerType !== 'mouse' && event.pointerType !== 'pen') return
      const hit = event.target?.closest?.(selector) || null
      if (hit !== activeCard) {
        clearCard()
        activeCard = hit
        if (activeCard?.dataset) activeCard.dataset.spotlightActive = 'true'
      }
      if (!activeCard) return
      lastX = event.clientX
      lastY = event.clientY
      if (!rafId) rafId = scheduleFrame(flush)
    }

    const onPointerLeave = () => {
      cancelFrame(rafId)
      rafId = 0
      clearCard()
    }

    // 滚动中暂缓指针坐标写入，保证长列表 60fps 滚动零额外重绘
    const onScroll = () => {
      if (!isEligible()) {
        clearCard()
        return
      }
      scrolling = true
      clearCard()
      if (scrollTimer && typeof clearTimeout === 'function') clearTimeout(scrollTimer)
      if (typeof setTimeout === 'function') {
        scrollTimer = setTimeout(() => {
          scrollTimer = 0
          scrolling = false
        }, 120)
      } else {
        scrolling = false
      }
    }

    targetRoot.addEventListener('pointermove', onPointerMove, { passive: true })
    targetRoot.addEventListener('pointerleave', onPointerLeave, { passive: true })
    targetRoot.addEventListener('scroll', onScroll, { passive: true, capture: true })

    const unsubReduce = onReduceChange((isReduced) => {
      if (isReduced) {
        cancelFrame(rafId)
        rafId = 0
        clearCard()
      }
    })

    return {
      destroy() {
        if (destroyed) return
        destroyed = true
        cancelFrame(rafId)
        if (scrollTimer && typeof clearTimeout === 'function') clearTimeout(scrollTimer)
        clearCard()
        targetRoot.removeEventListener('pointermove', onPointerMove)
        targetRoot.removeEventListener('pointerleave', onPointerLeave)
        targetRoot.removeEventListener('scroll', onScroll, true)
        unsubReduce?.()
      },
    }
  }

  // ---- 6. 面板 / 详情视图自动编排（autoObservePanes） ----

  const paneObserverMap = new WeakMap()

  function autoObservePanes(scope = doc) {
    if (!scope || typeof MutationObserver !== 'function' || typeof scope.querySelectorAll !== 'function') {
      return { refresh: () => {}, destroy: () => {} }
    }
    const existing = paneObserverMap.get(scope)
    if (existing) return existing

    let destroyed = false
    const observers = []
    const staggerFrames = new Map()

    const bySel = (sel) => (typeof scope.querySelector === 'function' ? scope.querySelector(sel) : null)

    const STAGGER_GRIDS = [
      // 注意：.profile-card 内部嵌套了 .pack-card，仅匹配外层卡片，避免父子双层叠动画
      { sel: '#environmentGrid', item: ':scope > .profile-card, :scope > .pack-card' },
      { sel: '#sessHomeGrid', item: '.profile-card' },
      { sel: '#remoteDeviceList', item: '.remote-device-card' },
      { sel: '#packGrid', item: ':scope > .profile-card, :scope > .pack-card' },
      { sel: '.theme-options', item: '.theme-option' },
      { sel: '.theme-presets', item: '.theme-swatch, .theme-option' },
      { sel: '.font-presets', item: '.font-card, .font-option' },
    ]

    const triggerPaneGrids = (paneEl) => {
      if (destroyed || reduced() || !paneEl) return
      if (root?.classList?.contains?.('launcher-loading') || root?.classList?.contains?.('launcher-entering')) return
      for (const cfg of STAGGER_GRIDS) {
        const grid = paneEl.querySelector?.(cfg.sel)
        if (grid && !isElementHidden(grid)) staggerReveal(grid, cfg.item)
      }
      for (const custom of queryChildren(paneEl, '[data-motion-stagger]')) {
        if (!isElementHidden(custom)) {
          staggerReveal(custom, custom.dataset?.motionStagger || ':scope > *')
        }
      }
    }

    // 6.1 监听一级 .pane 的 .active 切换：补刷新隐藏期滑块，并为无独立 WAAPI 的切换补柔滑入场
    const paneNodes = [...scope.querySelectorAll('.pane')]
    const prevActive = new Map(paneNodes.map((p) => [p, Boolean(p.classList?.contains?.('active'))]))
    for (const pane of paneNodes) {
      const obs = new MutationObserver(() => {
        if (destroyed) return
        const nowActive = Boolean(pane.classList?.contains?.('active'))
        const wasActive = prevActive.get(pane)
        prevActive.set(pane, nowActive)
        // index.html 的 showPane 在管理页被 dsh 标签盖着时直接切面板（data-motion-instant）：揭开那一刻面板
        // 必须已经画好。这里补的淡入从透明开始、卡片错峰还要等下一帧，都会让揭开时露出半透明的空面板。
        // 标记只管这一次激活，读到就清掉。
        const instant = nowActive && !wasActive && pane.dataset?.motionInstant === 'true'
        if (instant) delete pane.dataset.motionInstant
        if (nowActive && !wasActive && !reduced()) {
          scheduleFrame(() => {
            if (destroyed || reduced()) return
            refreshIndicatorsIn(pane)
            if (!instant) triggerPaneGrids(pane)
          })
          if (instant) return
          // 留一个微任务给 index.html 的 showPane() 先启动它的 WAAPI；若无动画在跑再补方向性入场
          Promise.resolve().then(() => {
            if (destroyed || reduced() || !pane.classList?.contains?.('active')) return
            const running = typeof pane.getAnimations === 'function' ? pane.getAnimations().length > 0 : false
            if (!running) transitionPane(pane, { direction: 0, axis: 'y', distance: 6 })
          })
        }
      })
      obs.observe(pane, { attributes: true, attributeFilter: ['class'] })
      observers.push(obs)
    }

    // 6.2 监听总览 ↔ 详情钻取对（实例页、数据页），补齐左右方向进退感
    const drillPairs = [
      ['#environmentOverview', '#environmentView'],
      ['#sessOverview', '#sessDetailView'],
    ]
    for (const [ovSel, dtSel] of drillPairs) {
      const overview = bySel(ovSel)
      const detail = bySel(dtSel)
      if (!overview || !detail) continue
      let wasOverviewHidden = Boolean(overview.hidden)
      let wasDetailHidden = Boolean(detail.hidden)
      const syncPair = () => {
        if (destroyed) return
        const ovHidden = Boolean(overview.hidden)
        const dtHidden = Boolean(detail.hidden)
        if (!reduced()) {
          if (wasDetailHidden && !dtHidden) {
            transitionPane(detail, { direction: 1, axis: 'x', distance: 12 })
            scheduleFrame(() => { if (!destroyed && !reduced()) refreshIndicatorsIn(detail) })
          } else if (wasOverviewHidden && !ovHidden) {
            transitionPane(overview, { direction: -1, axis: 'x', distance: 10 })
            scheduleFrame(() => { if (!destroyed && !reduced()) refreshIndicatorsIn(overview) })
          }
        }
        wasOverviewHidden = ovHidden
        wasDetailHidden = dtHidden
      }
      const pairObs = new MutationObserver(syncPair)
      pairObs.observe(overview, { attributes: true, attributeFilter: ['hidden'] })
      pairObs.observe(detail, { attributes: true, attributeFilter: ['hidden'] })
      observers.push(pairObs)
    }

    // 6.3 监听二级 Tab 面板显隐（远程页子页签、实例详情子页签、自定义 data-motion-pane）
    const subPanelSelectors = [
      '.remote-tab-panel',
      '#environmentPluginsBox',
      '#environmentMcpHost',
      '#environmentSkillsHost',
      '#environmentConfigBox',
      '[data-motion-pane]',
    ].join(', ')
    for (const panel of scope.querySelectorAll(subPanelSelectors)) {
      let wasHidden = Boolean(panel.hidden)
      const subObs = new MutationObserver(() => {
        if (destroyed) return
        const nowHidden = Boolean(panel.hidden)
        if (wasHidden && !nowHidden && !reduced()) {
          if (!panel.classList?.contains?.('is-tab-entering')) {
            transitionPane(panel, { direction: 0, axis: 'y', distance: 6, duration: 200 })
          }
          scheduleFrame(() => { if (!destroyed && !reduced()) refreshIndicatorsIn(panel) })
        }
        wasHidden = nowHidden
      })
      subObs.observe(panel, { attributes: true, attributeFilter: ['hidden'] })
      observers.push(subObs)
    }

    // 6.4 监听卡片网格子节点变化（如设备作用域筛选切换），靠签名机制跳过 SSE 同内容重画
    const gridTargets = [
      { sel: '#environmentGrid', item: ':scope > .profile-card, :scope > .pack-card' },
      { sel: '#sessHomeGrid', item: '.profile-card' },
      { sel: '#remoteDeviceList', item: '.remote-device-card' },
    ]
    for (const cfg of gridTargets) {
      const grid = bySel(cfg.sel)
      if (!grid) continue
      const gObs = new MutationObserver(() => {
        if (destroyed || reduced()) return
        if (root?.classList?.contains?.('launcher-loading') || root?.classList?.contains?.('launcher-entering')) return
        cancelFrame(staggerFrames.get(grid))
        staggerFrames.set(grid, scheduleFrame(() => {
          staggerFrames.delete(grid)
          if (!destroyed) staggerReveal(grid, cfg.item)
        }))
      })
      gObs.observe(grid, { childList: true })
      observers.push(gObs)
    }

    const controller = {
      refresh() {
        refreshIndicatorsIn(scope)
      },
      destroy() {
        if (destroyed) return
        destroyed = true
        for (const obs of observers) obs.disconnect()
        observers.length = 0
        for (const id of staggerFrames.values()) cancelFrame(id)
        staggerFrames.clear()
        paneObserverMap.delete(scope)
      },
    }
    paneObserverMap.set(scope, controller)
    return controller
  }

  // ---- 7. 浏览器环境自动挂载（仅在完整 DOM 存在时运行，避免污染最小单测沙箱） ----

  function scanAndAttachIndicators(scope = doc) {
    if (!scope || typeof scope.querySelectorAll !== 'function') return
    for (const el of scope.querySelectorAll(AUTO_INDICATOR_SELECTOR)) {
      if (el.matches?.(INDICATOR_OWNED_SELECTOR)) continue
      installSlidingIndicator(el)
    }
  }

  function observeDynamicChrome() {
    if (!doc || !doc.body || typeof MutationObserver !== 'function') return

    // 监听动态注入的分段控件（例如实例页远程设备切换条）以及固定下拉面板的上下展开方向
    const uiSelectHiddenState = new WeakMap()
    const watchUiSelectPanel = (panel) => {
      if (!panel || uiSelectHiddenState.has(panel)) return
      uiSelectHiddenState.set(panel, Boolean(panel.hidden))
      const pObs = new MutationObserver(() => {
        const nowHidden = Boolean(panel.hidden)
        const wasHidden = uiSelectHiddenState.get(panel)
        uiSelectHiddenState.set(panel, nowHidden)
        if (wasHidden && !nowHidden) {
          scheduleFrame(() => syncPopoverPlacement(panel))
        }
      })
      pObs.observe(panel, { attributes: true, attributeFilter: ['hidden'] })
    }

    for (const panel of doc.querySelectorAll('.ui-select-panel')) watchUiSelectPanel(panel)

    let scanFrame = 0
    const bodyObs = new MutationObserver((records) => {
      let needsScan = false
      for (const rec of records) {
        for (const node of rec.addedNodes || []) {
          if (!node || node.nodeType !== 1) continue
          if (node.classList?.contains?.('ui-select-panel')) watchUiSelectPanel(node)
          if (node.matches?.(AUTO_INDICATOR_SELECTOR) || node.querySelector?.(AUTO_INDICATOR_SELECTOR)) {
            needsScan = true
          }
        }
      }
      if (needsScan && !scanFrame) {
        scanFrame = scheduleFrame(() => {
          scanFrame = 0
          scanAndAttachIndicators(doc)
        })
      }
    })
    bodyObs.observe(doc.body, { childList: true, subtree: true })

    // 减少动态突然开启时，立即中止所有运行中的面板/阶梯动画，保证零残影
    onReduceChange((isReduced) => {
      if (!isReduced) return
      for (const anim of [...activePaneAnimations]) anim.cancel?.()
      activePaneAnimations.clear()
      for (const anim of [...activeStaggerAnimations]) anim.cancel?.()
      activeStaggerAnimations.clear()
      clearThemeTransitionState()
    })
  }

  function bootRuntime() {
    scanAndAttachIndicators(doc)
    autoObservePanes(doc)
    installSpotlight(doc)
    observeDynamicChrome()
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('resize', () => refreshIndicatorsIn(doc), { passive: true })
    }
  }

  // 严格门控：仅真实浏览器文档（含 querySelectorAll + addEventListener）才自举，不干扰无 DOM 单测沙箱
  if (root && doc && typeof doc.querySelectorAll === 'function' && typeof doc.addEventListener === 'function') {
    if (doc.readyState === 'loading') {
      doc.addEventListener('DOMContentLoaded', bootRuntime, { once: true })
    } else if (doc.readyState === 'interactive' || doc.readyState === 'complete') {
      bootRuntime()
    }
  }

  const api = Object.freeze({
    duration,
    ease,
    reduced,
    onReduceChange,
    onChange: onReduceChange,
    onFrame,
    animate,
    installSlidingIndicator,
    transitionPane,
    autoObservePanes,
    staggerReveal,
    resetStagger,
    withThemeTransition,
    animateToast,
    installSpotlight,
    syncPopoverPlacement,
  })

  globalThis.launcherMotion = api
  globalThis.DSHMotion = api
})()
