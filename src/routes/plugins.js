import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dispatchRoutes } from './http.js'

/**
 * `binPath(version)` 会穿过 pnpm 的 `node_modules/@deepseek-ai/dsh` 链接，而 CJS 解析是顺着锚点路径
 * 字面向上一层层层找 node_modules 的 —— 版本目录根部缺 hoisted 链接时（#169），走链接路径连 dsh 自己
 * 的依赖都解析不到。realpath 之后锚点落进 `.pnpm` 实体目录；realpath 失败就用回原路径。
 */
function realAnchorPath(path) {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

/**
 * 过滤掉 packs 卡片里内嵌插件的 icon 字段，配合 `/api/plugins?icons=0` 瘦身首屏响应。
 */
export function stripPackPluginIcons(packsPayload = {}) {
  const result = { ...packsPayload }
  if (Array.isArray(result.packs)) {
    result.packs = result.packs.map((card) => (
      Array.isArray(card.plugins)
        ? { ...card, plugins: card.plugins.map(({ icon: _icon, ...rest }) => rest) }
        : card
    ))
  }
  return result
}

/**
 * 构建 `/api/plugin-profile`、`/api/plugin-market` 与 `/api/plugins/*` 路由器。
 * 所有重型模块加载器均由外层通过 deps 注入，保持 server.js 冷启动懒加载边界。
 */
export function createPluginsRouter(deps = {}) {
  const {
    send,
    readJson,
    safeVersion,
    safeProfile,
    safeEnvironmentId,
    safePluginMarketSources,
    getProfileName = () => '',
    getUpdateSource = () => '',
    getPluginBusy = () => false,
    setPluginBusy = () => {},
    invalidatePluginUpdateCache = () => {},
    pluginProfileReport,
    requestPluginProfileRefresh,
    scanInstalled,
    binPath,
    loadPreUpdateModule,
    profileDirOf,
    loadSettingsSync,
    environmentStore,
    effectivePlugins,
    getCuratedPluginsClient = () => null,
    ensureCuratedPluginsClient,
    getPluginMarketClient = () => null,
    ensurePluginMarketClient,
    pluginMarketEntryCache = new Map(),
    rememberPluginMarketEntries = () => {},
    desktopPlugins = [],
    readPluginDetail,
    homeDir,
    currentRegistry,
    packsPayload,
    listPlugins,
    autoFixForHome,
    recoveryPayload,
    checkPluginUpdates,
    resolvePluginInput,
    normalizePluginSpec,
    bundleNameOf,
    resolveGithubPlugin,
    profileDependencies,
    pluginCommandVersion,
    addPlugin,
    removePlugin,
    editProfile,
    setPluginEnabled,
    updateAllPlugins,
    updatePlugin,
    versionRe = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/,
    incompatibleDirectDeps,
    runPluginCommand,
    pushLog = () => {},
  } = deps

  async function resolveBody(req, body) {
    if (body !== undefined) return body
    return readJson(req)
  }

  const routes = [
    {
      method: 'GET',
      path: '/api/plugin-profile',
      async handle({ res, url }) {
        // 账本按「版本@profile」存在数据目录里；参数非法回 400，别让它拼进文件路径。
        try {
          const version = safeVersion(url.searchParams.get('version') || '')
          const profile = safeProfile(url.searchParams.get('profile') || getProfileName())
          send(res, 200, await pluginProfileReport(version, profile))
        } catch (error) {
          send(res, 400, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    {
      method: 'POST',
      path: '/api/plugin-profile/refresh',
      async handle({ req, res, body }) {
        try {
          const payload = await resolveBody(req, body)
          const version = safeVersion(payload.version || '')
          const profile = safeProfile(payload.profile || getProfileName())
          requestPluginProfileRefresh?.(version, profile)
          send(res, 200, { ok: true, version, profile })
        } catch (error) {
          send(res, 400, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    {
      method: 'POST',
      path: '/api/plugins/check-compatibility',
      async handle({ req, res, body }) {
        try {
          const payload = await resolveBody(req, body)
          const version = safeVersion(payload.version)
          const profile = safeProfile(payload.profile || getProfileName())
          // 目标可以尚未安装；只借用本地 Harness 的 semver，不导入其启动代码或插件实现。
          let semver
          for (const installed of [version, ...scanInstalled()]) {
            try {
              const require = createRequire(realAnchorPath(binPath(installed)))
              // pnpm 的严格依赖布局不会把 app-boot 的 semver 提升到 CLI 旁边。
              try { semver = createRequire(require.resolve('@deepseek-ai/dsh-app-boot'))('semver') }
              catch { semver = require('semver') }
              break
            } catch { /* 尝试下一份本地运行时 */ }
          }
          if (!semver) throw new Error('请先安装一个 DSH 版本以提供兼容性检查。')
          if (!semver.valid(version)) throw new Error('Invalid dsh target version')
          const { checkPluginCompatibility } = await loadPreUpdateModule()
          const result = checkPluginCompatibility(profileDirOf(profile), version,
            (target, range) => semver.satisfies(target, range, { includePrerelease: true }))
          send(res, 200, { ...result, profile })
        } catch (error) {
          send(res, 400, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    {
      method: 'GET',
      path: '/api/plugins/detail',
      async handle({ res, url }) {
        try {
          const name = String(url.searchParams.get('name') || '').trim()
          if (!name) throw new Error('缺少插件名 name 参数')
          const rawProfile = String(url.searchParams.get('profile') || '').trim()
          const profile = safeProfile(rawProfile || getProfileName())
          const rawEnvId = String(url.searchParams.get('envId') || '').trim()
          const envId = rawEnvId ? safeEnvironmentId(rawEnvId) : ''
          const source = String(url.searchParams.get('source') || '').trim()
          const stored = loadSettingsSync()
          const lang = stored.lang === 'en' ? 'en' : 'zh'

          let envSpec = ''
          let inEnvironment = null
          if (envId) {
            const env = environmentStore().get(envId)
            if (env) {
              const eff = effectivePlugins(env)
              inEnvironment = Object.hasOwn(eff.dependencies, name)
              envSpec = eff.dependencies[name] || ''
            }
          }

          let curatedPlugin = null
          const curatedInstance = getCuratedPluginsClient()
          if (source === 'curated' || curatedInstance) {
            try {
              const loaded = await (curatedInstance || await ensureCuratedPluginsClient()).load()
              curatedPlugin = (loaded.curated || []).find((item) => item.name === name) || null
            } catch {
              // 精选清单读取失败不影响插件详情返回
            }
          }

          let marketEntry = pluginMarketEntryCache.get(name) || null
          const marketInstance = getPluginMarketClient()
          if (!marketEntry && (source === 'market' || marketInstance)) {
            try {
              const sources = safePluginMarketSources(stored.pluginMarketSources)
              if (sources.length) {
                const client = marketInstance || await ensurePluginMarketClient()
                const queried = await client.query(sources, { q: name, lang, limit: 30 })
                rememberPluginMarketEntries(queried.entries)
                marketEntry = (queried.entries || []).find((item) => item.name === name) || pluginMarketEntryCache.get(name) || null
              }
            } catch {
              // 市场索引查询失败静默降级
            }
          }

          const desktopHit = desktopPlugins.find((item) => item.name === name) || null
          const desktopEnhance = desktopHit
            ? {
                name: desktopHit.name,
                spec: desktopHit.spec,
                installSpec: `${desktopHit.name}@${desktopHit.spec}`,
                label: desktopHit.label,
                minDsh: desktopHit.minDsh,
              }
            : null

          const detail = await readPluginDetail({
            dshHome: homeDir(),
            profile,
            envId,
            name,
            source,
            lang,
            curatedPlugin,
            marketEntry,
            desktopEnhance,
            envSpec,
            inEnvironment,
            registryUrl: currentRegistry(),
            updateSource: getUpdateSource(),
          })
          send(res, 200, detail)
        } catch (error) {
          send(res, 400, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    {
      method: 'GET',
      path: '/api/plugins',
      async handle({ res, url }) {
        // 浏览插件的 profile 与启动默认值分开；查看另一份配置不能偷偷改变启动行为。
        const profile = safeProfile(url.searchParams.get('profile') || getProfileName())
        const includeIcons = url.searchParams.get('icons') !== '0'
        // icons=0 时直接让 packsPayload 跳过图标读取与 base64 编码，别算完再剥掉。
        const packs = includeIcons
          ? packsPayload()
          : stripPackPluginIcons(packsPayload({ includeIcons: false }))
        send(res, 200, {
          ...packs,
          ...listPlugins(profileDirOf(profile), { includeIcons }),
          profile,
          autoFix: autoFixForHome(),
          recovery: recoveryPayload(profile),
        })
      },
    },
    {
      method: 'GET',
      path: '/api/plugins/updates',
      async handle({ res, url }) {
        try {
          const profile = safeProfile(url.searchParams.get('profile') || getProfileName())
          send(res, 200, { ...(await checkPluginUpdates({ force: url.searchParams.get('refresh') === '1', profile })), profile })
        } catch (error) {
          send(res, 500, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    {
      path: '/api/plugin-market',
      async handle({ req, res, url }) {
        if (req.method !== 'GET') {
          send(res, 405, { error: '/api/plugin-market 只支持 GET' })
          return
        }
        try {
          const stored = loadSettingsSync()
          const refresh = url.searchParams.get('refresh') === '1'
          const scope = String(url.searchParams.get('scope') || '').trim()
          const curatedPromise = ensureCuratedPluginsClient().then((client) => client.load({ refresh }))
          let marketResult = {
            sources: [],
            activeUrl: '',
            categories: [],
            entries: [],
            marketIcons: {},
            total: 0,
            nextOffset: null,
            error: '',
          }
          let curatedResult
          if (scope === 'curated') {
            curatedResult = await curatedPromise
            marketResult.marketIcons = getPluginMarketClient()?.cachedIcons?.(safePluginMarketSources(stored.pluginMarketSources)) || {}
          } else {
            const sources = safePluginMarketSources(stored.pluginMarketSources)
            const marketPromise = ensurePluginMarketClient().then((client) => client.query(sources, {
              activeUrl: String(url.searchParams.get('source') || ''),
              category: String(url.searchParams.get('category') || 'all'),
              q: String(url.searchParams.get('q') || ''),
              lang: stored.lang === 'en' ? 'en' : 'zh',
              offset: Number(url.searchParams.get('offset') || 0),
              limit: Number(url.searchParams.get('limit') || 60),
              refresh,
            }))
            ;[marketResult, curatedResult] = await Promise.all([marketPromise, curatedPromise])
            rememberPluginMarketEntries(marketResult.entries)
          }
          send(res, 200, {
            ...marketResult,
            desktopEnhance: desktopPlugins.map((plugin) => ({
              name: plugin.name,
              spec: plugin.spec,
              installSpec: `${plugin.name}@${plugin.spec}`,
              label: plugin.label,
              minDsh: plugin.minDsh,
            })),
            ...curatedResult,
          })
        } catch (error) {
          send(res, 400, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    {
      method: 'POST',
      path: '/api/plugins/resolve',
      async handle({ req, res, body }) {
        const payload = await resolveBody(req, body)
        try {
          const raw = typeof payload.spec === 'string' ? payload.spec.trim() : ''
          if (!raw) throw new Error('请填写插件包名、GitHub 地址或本地路径')
          const resolved = await resolvePluginInput(raw)
          if (resolved) {
            send(res, 200, { ok: true, ...resolved })
            return
          }
          const spec = normalizePluginSpec(raw)
          send(res, 200, {
            ok: true,
            kind: 'spec',
            name: bundleNameOf(spec),
            source: spec.startsWith('file:') ? 'local' : (spec.includes('://') || spec.startsWith('git@') ? 'remote' : 'npm'),
            spec,
            envSpec: spec,
            installSpec: spec,
          })
        } catch (error) {
          send(res, 400, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    {
      method: 'POST',
      path: '/api/plugins/add',
      async handle({ req, res, body }) {
        const payload = await resolveBody(req, body)
        try {
          if (getPluginBusy()) {
            send(res, 409, { error: '正在安装或卸载插件，等它结束再试' })
            return
          }
          const profile = safeProfile(String(payload.profile || getProfileName()))
          const resolved = await resolveGithubPlugin(payload.spec)
          const spec = normalizePluginSpec(resolved ? resolved.installSpec : payload.spec)
          const name = resolved?.name || bundleNameOf(spec)
          const target = profileDirOf(profile)
          // 官方组件随 dsh 版本走，单独装/换版本会和运行时的 @deepseek-ai/* 对不上。
          if (name && name.startsWith('@deepseek-ai/')) throw new Error('官方组件随 dsh 安装，不能单独添加')
          if (name && Object.hasOwn(profileDependencies(target), name)) {
            throw new Error(`${name} 已经在这个配置里；要升级请用插件行的更新按钮`)
          }
          const version = await pluginCommandVersion(profile)
          await addPlugin(version, spec, { profile })
          invalidatePluginUpdateCache()
          pushLog(`插件 ${name || spec} 已装进 ${profile}（重启 dsh 后生效）`)
          send(res, 200, {
            ok: true,
            spec,
            name,
            ...(resolved ? { resolved } : {}),
            ...packsPayload(),
            ...listPlugins(target),
            profile,
            autoFix: autoFixForHome(),
            recovery: recoveryPayload(profile),
          })
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          pushLog(`添加插件失败：${message}`)
          send(res, 400, { error: message })
        }
      },
    },
    {
      method: 'POST',
      path: '/api/plugins/remove',
      async handle({ req, res, body }) {
        const payload = await resolveBody(req, body)
        try {
          if (getPluginBusy()) {
            send(res, 409, { error: '正在安装或卸载插件，等它结束再试' })
            return
          }
          const profile = safeProfile(String(payload.profile || getProfileName()))
          const name = String(payload.name || '').trim()
          if (!name) throw new Error('请选择要卸载的插件')
          if (name.startsWith('@deepseek-ai/')) throw new Error('官方组件随 dsh 安装，不能在这里卸载')
          const target = profileDirOf(profile)
          if (!Object.hasOwn(profileDependencies(target), name)) throw new Error(`这个配置里没有装 ${name}`)
          const version = await pluginCommandVersion(profile)
          await removePlugin(version, name, { profile })
          invalidatePluginUpdateCache()
          send(res, 200, {
            ok: true,
            name,
            ...packsPayload(),
            ...listPlugins(target),
            profile,
            autoFix: autoFixForHome(),
            recovery: recoveryPayload(profile),
          })
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          pushLog(`卸载插件失败：${message}`)
          send(res, 400, { error: message })
        }
      },
    },
    {
      method: 'POST',
      path: '/api/plugins/toggle',
      async handle({ req, res, body }) {
        const payload = await resolveBody(req, body)
        const name = String(payload.name || '')
        const enabled = payload.enabled !== false
        // 整合包卡片可能装在别的 profile 上，切换插件时得能指定目标（不传就是当前 profile）
        const currentProfile = getProfileName()
        const profile = safeProfile(String(payload.profile || currentProfile))
        const target = profileDirOf(profile)
        const result = await editProfile(profile, () => setPluginEnabled(target, name, enabled))
        const where = payload.profile && String(payload.profile) !== currentProfile ? `（配置 ${payload.profile}）` : ''
        pushLog(`插件 ${name} → ${enabled ? '启用' : '禁用'}${where}${result.changed ? '' : result.mounted ? '（补挂载）' : '（无变化）'}`)
        send(res, 200, {
          ok: true,
          changed: result.changed,
          ...packsPayload(),
          ...listPlugins(target),
          profile,
          autoFix: autoFixForHome(),
          recovery: recoveryPayload(profile),
        })
      },
    },
    {
      method: 'POST',
      path: '/api/plugins/update',
      async handle({ req, res, body }) {
        const payload = await resolveBody(req, body)
        try {
          const profile = safeProfile(String(payload.profile || getProfileName()))
          const result = payload.all ? await updateAllPlugins(profile) : await updatePlugin(String(payload.name || ''), { profile })
          pushLog(payload.all
            ? `插件更新完成：成功 ${result.done.length} 个${result.failed.length ? `，失败 ${result.failed.length} 个` : ''}（重启 dsh 后生效）`
            : `${result.name} ${result.changed ? `已更新到 ${result.to}` : '已是最新'}（重启 dsh 后生效）`)
          send(res, 200, {
            ok: true,
            ...result,
            ...listPlugins(profileDirOf(profile)),
            profile,
            autoFix: autoFixForHome(),
            recovery: recoveryPayload(profile),
          })
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          pushLog(`插件更新失败：${message}`)
          send(res, 400, { error: message })
        }
      },
    },
    {
      method: 'POST',
      path: '/api/plugins/upgrade-incompatible',
      async handle({ req, res, body }) {
        const payload = await resolveBody(req, body)
        try {
          if (getPluginBusy()) {
            send(res, 409, { error: '正在安装或卸载插件，等它结束再试' })
            return
          }
          const profile = safeProfile(String(payload.profile || getProfileName()))
          const version = String(payload.version || '')
          if (!versionRe.test(version)) throw new Error('版本号不正确')
          const candidates = incompatibleDirectDeps(profileDirOf(profile), version)
          const official = candidates.map((item) => item.name).filter((name) => name.startsWith('@deepseek-ai/'))
          const skipped = candidates.map((item) => item.name).filter((name) => !name.startsWith('@deepseek-ai/'))
          if (!official.length) throw new Error('没有可自动升级的官方插件，请在插件市场里处理')
          setPluginBusy(true)
          try {
            for (const name of official) {
              await runPluginCommand(version, ['add', `${name}@${version}`], `升级 ${name}`, { profile })
            }
          } finally {
            setPluginBusy(false)
          }
          pushLog(`插件升级到 ${version}：${official.join('、')}（重启实例后生效）`)
          send(res, 200, { ok: true, upgraded: official, skipped })
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          pushLog(`插件升级失败：${message}`)
          send(res, 400, { error: message })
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
