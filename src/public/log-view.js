(() => {
  // 页面只保留最近的日志；完整记录仍从后端导出，长时间挂着不会让 DOM 无限增长。
  const LIMIT = 400
  const LINE_LIMIT = 4000
  window.createLogView = (node, options = {}) => {
    const limit = Number.isInteger(options?.limit) && options.limit > 0 ? options.limit : LIMIT
    const lineLimit = Number.isInteger(options?.lineLimit) && options.lineLimit > 0 ? options.lineLimit : LINE_LIMIT
    const isSuspended = typeof options?.isSuspended === 'function' ? options.isSuspended : () => false
    let lines = []
    let timer = null
    let dirty = false
    function cancelTimer() {
      if (timer === null) return
      clearTimeout(timer)
      timer = null
    }
    function flush() {
      cancelTimer()
      if (!dirty || !node || isSuspended()) return false
      dirty = false
      const follow = node.scrollHeight - node.scrollTop - node.clientHeight < 24
      node.textContent = lines.join('\n')
      if (follow) node.scrollTop = node.scrollHeight
      return true
    }
    function onTimer() {
      timer = null
      flush()
    }
    return {
      append(batch) {
        if (!batch) return
        let added = 0
        for (const value of batch) {
          const text = String(value ?? '')
          lines.push(text.length > lineLimit ? `${text.slice(0, lineLimit)}…` : text)
          added += 1
        }
        if (!added) return
        if (lines.length > limit) lines.splice(0, lines.length - limit)
        dirty = true
        // 页面隐藏、被内置 dsh 标签覆盖或日志面板未打开时仅维护内存缓冲，零 DOM/布局读写。
        if (isSuspended()) {
          cancelTimer()
          return
        }
        // 安装期间会一口气收到很多行，合成一次更新；用户向上翻时不强行拉回底部。
        if (timer === null) timer = setTimeout(onTimer, 80)
      },
      flush,
      clear() {
        cancelTimer()
        lines = []
        if (!node) {
          dirty = false
          return
        }
        if (isSuspended()) {
          dirty = true
          return
        }
        dirty = false
        node.textContent = ''
      },
    }
  }
})()
