/**
 * dsh-x-desktop-notify 的浏览器半部：消费通知里的会话深链。
 *
 * DSH 前端没有基于 URL 的路由，当前会话保存在客户端状态里；外壳点击通知后没法靠
 * 换一个页面地址直达对话。这里只监听 `#dsh-x-session=<id>` 片段，通过官方的
 * `uiWorkspace.openSession(id)` 切换主视图。外壳对已打开的标签页只改 location.hash
 * （不重载，草稿和事件连接都不丢），冷启动时则等页面加载完再触发同一条路径。
 */
(function () {
  const SESSION_HASH_PREFIX = '#dsh-x-session='
  const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/

  /**
   * 只认本插件的片段格式；编码不合法或 id 不像会话标识时当作普通锚点，不碰页面。
   * @param {string} hash - location.hash。
   * @returns {string} 合法会话 id；没有可打开的目标时为空串。
   */
  function sessionIdFromHash(hash) {
    const text = String(hash ?? '')
    if (!text.startsWith(SESSION_HASH_PREFIX)) return ''
    let id
    try {
      id = decodeURIComponent(text.slice(SESSION_HASH_PREFIX.length))
    } catch {
      return ''
    }
    return SESSION_ID_PATTERN.test(id) ? id : ''
  }

  window.__ModuleLoader__.load({
    id: 'dsh-x-desktop-notify',
    factory: () => {
      // 不把 uiWorkspace 写死到模块的 inject：老版本或精简 profile 没有它时，
      // 客户端插件仍应安静加载，等它在后头出现时 ctx.inject 再接管跳转。
      const inject = []

      /** 订阅会话目录变化；没有 sessions（老版本/精简 profile）时返回空清理函数。 */
      function subscribeSessions(context, listener) {
        let sessions
        try {
          sessions = context.get?.('sessions') ?? context.sessions
        } catch {
          return () => {}
        }
        const subscribe = sessions?.list?.subscribe
        if (typeof subscribe !== 'function') return () => {}
        try {
          const stop = subscribe.call(sessions.list, listener)
          return typeof stop === 'function' ? stop : () => {}
        } catch {
          return () => {}
        }
      }

      function apply(ctx) {
        const clearSessionHash = () => {
          try {
            const next = new URL(window.location.href)
            next.hash = ''
            window.history.replaceState(window.history.state, '', next.href)
          } catch {
            // 地址栏操作失败不影响已经完成的会话切换。
          }
        }

        ctx.inject(['uiWorkspace'], (workspaceCtx) => {
          workspaceCtx.effect(() => {
            // openSession 会同步触发 sessions.list 订阅；没有这个重入保护会把同一次跳转
            // 递归调用到栈溢出（片段要等 openSession 返回后才清）。
            let opening = false
            const openLinkedSession = () => {
              if (opening) return
              const sessionId = sessionIdFromHash(window.location.hash)
              if (!sessionId) return
              let workspace
              let sessions
              try {
                workspace = workspaceCtx.get?.('uiWorkspace') ?? workspaceCtx.uiWorkspace
                sessions = workspaceCtx.get?.('sessions') ?? workspaceCtx.sessions
              } catch {
                return
              }
              if (typeof workspace?.openSession !== 'function') return
              // 冷启动/刷新时 uiWorkspace 会比会话目录先就绪；此时候选列表还是 pending，
              // 直接 openSession 会被 SessionManager 判成 unknown session。等目录 ready
              // 后由下面的 list.subscribe 再试，不能在这里把片段清掉。
              const list = sessions?.list?.getSnapshot?.()
              if (list && list.phase !== 'ready') return
              opening = true
              try {
                workspace.openSession(sessionId)
              } catch (error) {
                console.warn('dsh-x-desktop-notify: 打开通知关联的会话失败', error)
                opening = false
                clearSessionHash()
                return
              }
              opening = false
              // 一次性深链：会话已经选中，再刷新时不能又跳回这条通知的会话。
              clearSessionHash()
            }

            window.addEventListener('hashchange', openLinkedSession)
            // SnapshotStore.subscribe 会先同步回调一次，先把 pending 的目录等成 ready。
            const stopCatalog = subscribeSessions(workspaceCtx, openLinkedSession)
            openLinkedSession()
            return () => {
              window.removeEventListener('hashchange', openLinkedSession)
              stopCatalog()
            }
          }, 'dsh-x-desktop-notify: open linked session')
        })
      }

      return { apply, inject }
    },
  })
})()
