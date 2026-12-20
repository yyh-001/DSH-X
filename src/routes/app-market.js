import { dispatchRoutes } from './http.js'

/**
 * 构建 `/api/app-market*` 路由器（按需懒加载，不阻塞 server.js 冷启动）。
 */
export function createAppMarketRouter(deps = {}) {
  const { send, readJson, ops } = deps

  async function resolveBody(req, body) {
    if (body !== undefined) return body
    return readJson(req)
  }

  function sendError(res, error) {
    const status = Number.isInteger(error?.status) ? error.status : 400
    send(res, status, {
      error: error instanceof Error ? error.message : String(error),
      ...(error?.code ? { code: error.code } : {}),
      ...(error?.requiredVersion ? { requiredVersion: error.requiredVersion } : {}),
      ...(error?.dshRange ? { dshRange: error.dshRange } : {}),
    })
  }

  const routes = [
    {
      method: 'GET',
      path: '/api/app-market',
      async handle({ res, url }) {
        try {
          const result = await ops.listMarket({
            refresh: url.searchParams.get('refresh') === '1',
            category: String(url.searchParams.get('category') || 'all'),
            q: String(url.searchParams.get('q') || ''),
            lang: String(url.searchParams.get('lang') || ''),
          })
          send(res, 200, result)
        } catch (error) {
          sendError(res, error)
        }
      },
    },
    {
      method: 'POST',
      path: '/api/app-market/install',
      async handle({ req, res, body }) {
        try {
          const payload = await resolveBody(req, body)
          send(res, 200, await ops.installFromMarket(payload))
        } catch (error) {
          sendError(res, error)
        }
      },
    },
    {
      method: 'POST',
      path: '/api/app-market/update',
      async handle({ req, res, body }) {
        try {
          const payload = await resolveBody(req, body)
          send(res, 200, await ops.updateInstalledApp(payload))
        } catch (error) {
          sendError(res, error)
        }
      },
    },
    {
      method: 'POST',
      path: '/api/app-market/uninstall',
      async handle({ req, res, body }) {
        try {
          const payload = await resolveBody(req, body)
          send(res, 200, await ops.uninstallApp(payload))
        } catch (error) {
          sendError(res, error)
        }
      },
    },
    {
      method: 'POST',
      path: '/api/app-market/export',
      async handle({ req, res, body }) {
        try {
          const payload = await resolveBody(req, body)
          send(res, 200, await ops.exportAppRecipe(payload))
        } catch (error) {
          sendError(res, error)
        }
      },
    },
    {
      method: 'POST',
      path: '/api/app-market/import/inspect',
      async handle({ req, res, body }) {
        try {
          const payload = await resolveBody(req, body)
          send(res, 200, await ops.inspectImportApp(payload))
        } catch (error) {
          sendError(res, error)
        }
      },
    },
    {
      method: 'POST',
      path: '/api/app-market/import/apply',
      async handle({ req, res, body }) {
        try {
          const payload = await resolveBody(req, body)
          send(res, 200, await ops.applyImportApp(payload))
        } catch (error) {
          sendError(res, error)
        }
      },
    },
  ]

  return {
    routes,
    handle(context) {
      return dispatchRoutes(routes, context)
    },
  }
}
