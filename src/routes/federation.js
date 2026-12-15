import { HttpError } from './http.js'

/**
 * `/api/federation/*`：多端互通的本机管理接口（页面用，走管理页鉴权）。
 *
 * 职责只有一层：把 HTTP 请求翻译成 src/services/federation.js 的控制器调用。
 * 对端设备之间的接口不在这里——那是远程访问网关的 `/_dshx/fed/*`，由控制器自己验签。
 *
 * @param {object} deps
 * @param {() => object} deps.getController 取已创建的联邦控制器（懒加载，避免拖慢冷启动）
 * @param {(res: object, status: number, payload: object) => void} deps.send
 * @param {(req: object) => Promise<object>} deps.readJson
 */
export function createFederationRouter({ getController, send, readJson }) {
  function replyError(res, error) {
    const status = Number.isInteger(error?.statusCode) && error.statusCode >= 400 && error.statusCode < 600
      ? error.statusCode
      : 400
    send(res, status, { error: error instanceof Error ? error.message : String(error) })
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
      if (req.method === 'GET' && path === '/api/federation/identity') {
        send(res, 200, await ctrl.getIdentityViewWithQr())
        return true
      }

      if (req.method === 'GET' && path === '/api/federation/state') {
        const refresh = url.searchParams.get('refresh') === '1'
        send(res, 200, await ctrl.getState({ refresh }))
        return true
      }

      // 首页启动项列表用：各对端 core 的启动项/实例只读快照（8 秒缓存）
      if (req.method === 'GET' && path === '/api/federation/overview') {
        send(res, 200, await ctrl.getOverview({ refresh: url.searchParams.get('refresh') === '1' }))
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

      if (req.method === 'POST' && path === '/api/federation/join') {
        const body = await readJson(req)
        const code = typeof body?.code === 'string' ? body.code : ''
        if (!code.trim()) throw new HttpError(400, '请填写用户码')
        send(res, 200, {
          ok: true,
          identity: ctrl.join({
            code,
            deviceName: typeof body?.deviceName === 'string' ? body.deviceName : undefined,
          }),
        })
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
        try {
          id = decodeURIComponent(rest.slice(0, slash))
        } catch {
          throw new HttpError(400, '设备 ID 格式不对')
        }
        const action = rest.slice(slash + 1)

        if (req.method === 'POST' && action === 'refresh') {
          send(res, 200, { ok: true, device: await ctrl.refreshPeer(id) })
          return true
        }
        if (req.method === 'POST' && action === 'revoke') {
          send(res, 200, { ok: true, identity: ctrl.revoke(id) })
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
          const ticket = await ctrl.peerOpenTicket(id, body?.key)
          send(res, 200, { ok: true, ...ticket })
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
        // core 代理：`/api/federation/devices/:id/core/api/state` → 对端 core 的 `/api/state`。
        // 白名单在对端网关做（本机只做转发），P2 的启动项/实例页统一走这条，字段与 core 完全一致。
        if (action === 'core' || action.startsWith('core/')) {
          const corePath = action === 'core' ? '/' : `/${action.slice('core/'.length)}`
          const method = String(req.method || 'GET').toUpperCase()
          let body = ''
          if (method !== 'GET' && method !== 'HEAD') {
            body = JSON.stringify(await readJson(req))
          }
          send(res, 200, await ctrl.peerCore(id, `${corePath}${url.search || ''}`, { method, body }))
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
