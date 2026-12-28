(() => {
  const tip = document.createElement('div')
  tip.className = 'icon-tooltip'
  tip.setAttribute('role', 'tooltip')
  tip.hidden = true
  document.body.append(tip)
  const gap = 8, hoverDelay = 300
  const aria = 'aria-label'
  let active, title, temporaryName, timer, frame

  function hide() {
    if (!active) return
    clearTimeout(timer)
    cancelAnimationFrame(frame)
    tip.hidden = true
    // 同一轮事件里可能先写标题再关闭，不能把尚未通知的改动覆盖掉。
    const pending = observer.takeRecords()
    observer.disconnect()
    if (title && active.getAttribute('title') === '' && !pending.some(m => m.attributeName === 'title')) active.title = title
    if (temporaryName && !pending.some(m => m.attributeName === aria)) active.removeAttribute(aria)
    active = null
  }

  function unavailable(el) {
    return !el.isConnected || el.hidden || el.disabled || el.matches(':disabled, [aria-disabled="true"]')
      || el.checkVisibility?.({ visibilityProperty: true }) === false
  }

  // 仅检查当前目标；父层隐藏或整行被替换不会触发按钮自身的属性观察器。
  function watch() {
    if (unavailable(active)) return hide()
    frame = requestAnimationFrame(watch)
  }

  function show() {
    clearTimeout(timer)
    if (unavailable(active)) return hide()
    tip.textContent = title || active.getAttribute(aria)
    tip.hidden = false
    const box = active.getBoundingClientRect()
    const { width, height } = tip.getBoundingClientRect()
    const clamp = (pos, limit) => Math.max(gap, Math.min(pos, limit - gap))
    const below = box.bottom + gap
    const top = below + height + gap <= window.innerHeight ? below : box.top - gap - height
    tip.style.left = `${clamp(box.left + (box.width - width) / 2, window.innerWidth - width)}px`
    tip.style.top = `${clamp(top, window.innerHeight - height)}px`
  }

  const observer = new MutationObserver(sync)
  function sync(changes) {
    observer.disconnect()
    if (changes.some(m => m.attributeName === aria)) temporaryName = false
    if (changes.some(m => m.attributeName === 'title')) {
      title = active.title
      if (!title) return hide()
    }
    if (!title && !active.getAttribute(aria)) return hide()
    if (title) {
      temporaryName = temporaryName || !active.hasAttribute(aria)
      if (temporaryName) active.setAttribute(aria, title)
      // 空属性既阻止继承父级提示，又能让外部 removeAttribute 可观察。
      active.title = ''
    }
    observer.observe(active, { attributeFilter: ['title', aria, 'hidden', 'disabled', 'aria-disabled'] })
    if (!tip.hidden) show()
  }

  function enter(event, immediate) {
    const el = event.target.closest('button, summary, a, [role="button"]')
    if (!el || (immediate && !el.matches(':focus-visible'))) return
    if (el === active) return immediate && show()
    if (el.matches('.mascot-puppet, [data-launch-drag-handle]') || unavailable(el) || (el.innerText ?? el.textContent).trim()) return
    if (!el.title && !el.getAttribute(aria)) return
    hide()
    active = el
    title = el.title
    temporaryName = false
    sync([])
    watch()
    if (immediate) show()
    else timer = setTimeout(show, hoverDelay)
  }
  document.addEventListener('pointerover', e => {
    if (e.pointerType === 'mouse' || e.pointerType === 'pen') enter(e, false)
  })
  document.addEventListener('pointerout', e => {
    if (active?.contains(e.target) && !active.contains(e.relatedTarget)) hide()
  })
  document.addEventListener('focusin', e => enter(e, true))
  document.addEventListener('focusout', e => { if (active?.contains(e.target)) hide() })
  document.addEventListener('keydown', e => { if (e.key === 'Escape') hide() }, true)
  for (const type of ['pointerdown', 'click', 'scroll']) document.addEventListener(type, hide, true)
  window.addEventListener('blur', hide)
  window.addEventListener('resize', hide)
})()
