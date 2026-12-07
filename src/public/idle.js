/**
 * 装饰动画的空闲开关：没人动或窗口失焦的时候别一直画。
 *
 * 看板娘和水波是纯装饰，但两个 rAF 循环一直跑。实测（旧 WebView2 外壳）这个页面可见时稳定吃掉
 * 约一个 CPU 核（渲染进程 43% + GPU 进程 69%，同一份页面在 Edge 里只要 ~15%），挂几天
 * 就是用户报的「启动器占着 1GB 内存、系统一直换页」。
 * - 窗口获焦时：90 秒没有任何输入就把 html 标成 launcher-idle；
 * - 窗口失焦时（blur 或 !document.hasFocus()）：5 秒后即进入 launcher-idle，避免后台桌面窗口空烧 GPU/CPU；
 * - mascot.js / water.js 的 active() 都看这个类，两个循环自己就停（它们本来就监听 documentElement 的 class）；
 *   窗口重新获焦（focus）或收到任何输入立即摘掉。
 */
(() => {
  const IDLE_MS = 90000
  const BLUR_IDLE_MS = 5000
  const CHECK_MS = 5000
  const root = document.documentElement
  const hasFocus = () => (typeof document.hasFocus === 'function' ? document.hasFocus() : true)
  let last = performance.now()
  let focused = hasFocus()
  let blurAt = focused ? null : last
  let blurTimer = null

  const clearBlurTimer = () => {
    if (blurTimer !== null) {
      clearTimeout(blurTimer)
      blurTimer = null
    }
  }

  const scheduleBlurCheck = (delay) => {
    clearBlurTimer()
    blurTimer = setTimeout(() => {
      blurTimer = null
      check()
    }, Math.max(0, delay))
  }

  const enterIdle = () => {
    if (!root.classList.contains('launcher-idle')) root.classList.add('launcher-idle')
  }

  const check = () => {
    // 页面本来就不可见时不用管（循环自己会停）；这里只处理「看得见但没人在用」。
    if (document.hidden) return
    const now = performance.now()
    if (now - last >= IDLE_MS) {
      enterIdle()
      return
    }
    const isFocused = focused && hasFocus()
    if (isFocused) return
    const since = blurAt === null ? last : Math.max(last, blurAt)
    const remaining = BLUR_IDLE_MS - (now - since)
    if (remaining <= 0) {
      enterIdle()
    } else if (blurTimer === null) {
      scheduleBlurCheck(remaining)
    }
  }

  const wake = () => {
    last = performance.now()
    // 没有这个类时 remove 不会写属性，也就不会惊动那两个 MutationObserver。
    if (root.classList.contains('launcher-idle')) root.classList.remove('launcher-idle')
    if (!focused && blurTimer === null) scheduleBlurCheck(BLUR_IDLE_MS)
  }

  const onFocus = (event) => {
    if (event?.target && event.target !== window) return
    focused = true
    blurAt = null
    clearBlurTimer()
    wake()
  }

  const onBlur = (event) => {
    if (event?.target && event.target !== window) return
    focused = false
    blurAt = performance.now()
    scheduleBlurCheck(BLUR_IDLE_MS)
  }

  for (const name of ['pointerdown', 'pointermove', 'pointerup', 'wheel', 'keydown', 'touchstart']) {
    window.addEventListener(name, wake, { passive: true, capture: true })
  }
  // focus/blur 不冒泡但会捕获；不能挂 capture:true，否则聚焦窗口内任何按钮/输入框失焦都会误触发窗口失焦。
  window.addEventListener('focus', onFocus, { passive: true })
  window.addEventListener('blur', onBlur, { passive: true })

  if (!focused) scheduleBlurCheck(BLUR_IDLE_MS)

  // 定时看而不是每次输入都重设定时器：指针一动就是几十次事件，没必要每次都动 api；失焦另配单次 timer，5 秒即响应不空醒。
  setInterval(check, CHECK_MS)
})()
