import { HttpError } from './http.js'

function htmlCallbackPage(ok, title, subtitle) {
  const esc = (s) => String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
  return `<!doctype html><meta charset="utf-8"><title>${esc(title)}</title>`
    + '<body style="font-family:system-ui,-apple-system,sans-serif;max-width:460px;margin:72px auto;padding:0 20px;text-align:center;line-height:1.6;color:#1f2328">'
    + `<h2 style="margin-bottom:8px">${esc(title)}</h2>`
    + `<p style="color:#57606a">${esc(subtitle)}</p>`
    + (ok ? '<script>try{history.replaceState(null,"","/api/federation/oauth/callback");setTimeout(function(){window.close()},1200)}catch(e){}</script>' : '')
    + '</body>'
}

/**
 * `/api/federation/*`：多端互通的本机管理接口（GitHub 登录、口令/ECDH 批准、设备与实例代理）。
 */
export function createFederationRouter({ getController, send, readJson, getLocalOrigin = null }) {
  function replyError(res, error) {
    const status = Number.isInteger(error?.statusCode) && error.statusCode >= 400 && error.statusCode < 600
      ? error.statusCode
      : 400
    send(res, status, { error: error instanceof Error ? error.message : String(error) })
  }

  function isFromRemoteApp(req) {
    return String(req?.headers?.['x-dshx-remote-app'] || '') === '1'
  }

  async function handle({ req, res, url }) {
    const path = url.pathname
    if (path !== '/api/federation' && !path.startsWith('/api/federation/')) return false

    let ctrl
    try {
      ctrl = getController()
    } catch (error) {
      replyError(res, error)
      return true
    }

    try {
      const fromRemote = isFromRemoteApp(req)

      // GitHub OAuth 回调：由外部浏览器从 Relay 302 跳回本机 127.0.0.1，以一次性 oauthState 鉴权
      if (req.method === 'GET' && path === '/api/federation/oauth/callback') {
        try {
          const identity = ctrl.completeGithubLogin({
            state: url.searchParams.get('state') || '',
            token: url.searchParams.get('token') || '',
            uid: url.searchParams.get('uid') || '',
            login: url.searchParams.get('login') || '',
            name: url.searchParams.get('name') || '',
            secret: url.searchParams.get('secret') || '',
          })
          const loginName = identity?.account?.login ? `@${identity.account.login}` : 'GitHub'
          send(res, 200, htmlCallbackPage(true, 'GitHub 登录成功', `已绑定 ${loginName} 并自动开启多端互通，返回 DSH-X 即可直接使用。`), 'text/html; charset=utf-8')
        } catch (error) {
          send(res, 400, htmlCallbackPage(false, '登录失败', error instanceof Error ? error.message : String(error)), 'text/html; charset=utf-8')
        }
        return true
      }

      if (req.method === 'GET' && path === '/api/federation/identity') {
        send(res, 200, await ctrl.getIdentityViewWithQr({ includeSecret: !fromRemote }))
        return true
      }

      if (req.method === 'GET' && path === '/api/federation/state') {
        const refresh = url.searchParams.get('refresh') === '1'
        send(res, 200, await ctrl.getState({ refresh }))
        return true
      }

      if (req.method === 'GET' && path === '/api/federation/overview') {
        send(res, 200, await ctrl.getOverview({ refresh: url.searchParams.get('refresh') === '1' }))
        return true
      }

      if (req.method === 'POST' && path === '/api/federation/discover') {
        ctrl.triggerDiscover()
        send(res, 200, { ok: true, state: await ctrl.getState({ refresh: true }) })
        return true
      }

      // 涉及登录与密钥变更的敏感操作只在宿主机本机执行
      if (fromRemote && (
        path === '/api/federation/oauth/start'
        || path === '/api/federation/join'
        || path === '/api/federation/leave'
        || path === '/api/federation/rotate'
        || path === '/api/federation/relay'
      )) {
        throw new HttpError(403, '为保护多端互通密钥，请在宿主机本机执行此操作')
      }

      if (req.method === 'POST' && path === '/api/federation/oauth/start') {
        const body = await readJson(req)
        const origin = typeof getLocalOrigin === 'function' ? getLocalOrigin() : `http://${req.headers?.host || '127.0.0.1'}`
        send(res, 200, ctrl.startGithubLogin({
          callbackOrigin: origin,
          relayUrl: typeof body?.relayUrl === 'string' ? body.relayUrl : '',
        }))
        return true
      }

      if (req.method === 'POST' && path === '/api/federation/enable') {
        send(res, 200, { ok: true, identity: ctrl.enable() })
        return true
      }

      if (req.method === 'POST' && path === '/api/federation/disable') {
        send(res, 200, { ok: true, identity: ctrl.disable() })
        return true
      }

      if (req.method === 'POST' && path === '/api/federation/leave') {
        send(res, 200, { ok: true, identity: ctrl.leave() })
        return true
      }

      if (req.method === 'POST' && path === '/api/federation/rotate') {
        send(res, 200, { ok: true, identity: ctrl.rotate() })
        return true
      }

      if (req.method === 'POST' && path === '/api/federation/rename') {
        const body = await readJson(req)
        send(res, 200, { ok: true, identity: ctrl.setDeviceName(body?.name) })
        return true
      }

      if (req.method === 'POST' && path === '/api/federation/relay') {
        const body = await readJson(req)
        send(res, 200, {
          ok: true,
          identity: ctrl.setRelayConfig({
            relayUrl: typeof body?.relayUrl === 'string' ? body.relayUrl : '',
            ...(body?.relayInvite !== undefined ? { relayInvite: body.relayInvite } : {}),
          }),
        })
        return true
      }

      if (req.method === 'POST' && path === '/api/federation/devices') {
        const body = await readJson(req)
        const target = typeof body?.url === 'string' ? body.url.trim() : ''
        if (!target) throw new HttpError(400, '请填写对端地址')
        send(res, 200, { ok: true, device: await ctrl.addPeer(target) })
        return true
      }

      if (path.startsWith('/api/federation/devices/')) {
        const rest = path.slice('/api/federation/devices/'.length)
        const slash = rest.indexOf('/')
        if (slash <= 0) throw new HttpError(404, 'not found')
        let id = ''
        try { id = decodeURIComponent(rest.slice(0, slash)) } catch { throw new HttpError(400, '设备 ID 格式不对') }
        const action = rest.slice(slash + 1)

        if (req.method === 'POST' && action === 'refresh') {
          send(res, 200, { ok: true, device: await ctrl.refreshPeer(id) })
          return true
        }
        if (req.method === 'POST' && action === 'revoke') {
          send(res, 200, { ok: true, identity: ctrl.revoke(id) })
          return true
        }
        if (req.method === 'POST' && action === 'unrevoke') {
          send(res, 200, { ok: true, identity: ctrl.unrevoke(id) })
          return true
        }
        if (req.method === 'GET' && action === 'state') {
          send(res, 200, await ctrl.peerState(id))
          return true
        }
        if (req.method === 'GET' && action === 'logs') {
          send(res, 200, await ctrl.peerLogs(id, {
            key: url.searchParams.get('key') || '',
            limit: url.searchParams.get('limit') || 200,
          }))
          return true
        }
        if (req.method === 'POST' && action === 'open') {
          const body = await readJson(req)
          const bridged = await ctrl.peerOpen(id, body?.key)
          send(res, 200, { ok: true, ...bridged })
          return true
        }
        if (req.method === 'POST' && (action === 'start' || action === 'stop' || action === 'restart')) {
          const body = await readJson(req)
          send(res, 200, {
            ok: true,
            result: await ctrl.peerAction(id, action, {
              launchId: body?.launchId,
              key: body?.key,
              version: body?.version,
              profile: body?.profile,
            }),
          })
          return true
        }
        if (action === 'core' || action.startsWith('core/')) {
          const corePath = action === 'core' ? '/' : `/${action.slice('core/'.length)}`
          const method = String(req.method || 'GET').toUpperCase()
          send(res, 200, await ctrl.peerCore(id, `${corePath}${url.search || ''}`, { method }))
          return true
        }
      }

      send(res, 404, { error: 'not found' })
      return true
    } catch (error) {
      replyError(res, error)
      return true
    }
  }

  return { handle }
}
