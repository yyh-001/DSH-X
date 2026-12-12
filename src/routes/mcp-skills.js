import { randomBytes } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { dispatchRoutes } from './http.js'

const DEFAULT_SKILL_IMPORT_TTL = 10 * 60 * 1000

/**
 * 合并精选技能清单与本地官方内置技能（如 dshx-cli）。
 * 保持纯函数以便单测，并确保离线/未收录时内置技能依然位于首位。
 */
export function mergeCuratedSkillCatalog(loaded = {}, {
  rootDir = '',
  builtinSource = '',
  resolveBuiltinSkillDir = () => '',
  listBuiltinSkillMarketItems = () => [],
} = {}) {
  const items = (Array.isArray(loaded.curated) ? loaded.curated : []).filter((item) => (
    item.source !== builtinSource || Boolean(resolveBuiltinSkillDir(item.skillId, rootDir))
  ))
  const existingIds = new Set(items.map((item) => item.id))
  const extraBuiltins = listBuiltinSkillMarketItems(rootDir, '').filter((item) => !existingIds.has(item.id))
  const categories = Array.isArray(loaded.curatedCategories) ? [...loaded.curatedCategories] : []
  if (extraBuiltins.length && !categories.some((cat) => cat.id === 'dshx')) {
    categories.unshift({ id: 'dshx', zh: 'DSH-X 官方内置', en: 'Built into DSH-X', icon: 'lucide-terminal', tone: 'blue' })
  }
  const mergedItems = [
    ...extraBuiltins.map((item) => ({ ...item, category: 'dshx', badge: '内置', badgeEn: 'Built-in', icon: 'lucide-terminal' })),
    ...items,
  ]
  return {
    mode: 'curated',
    categories,
    items: mergedItems,
    total: mergedItems.length,
    updatedAt: loaded.curatedUpdatedAt || '',
    source: loaded.curatedSource || 'github',
    url: loaded.curatedUrl || '',
    error: loaded.curatedError || '',
  }
}

/**
 * 构建 `/api/mcp*`、`/api/mcp-market`、`/api/skills*`、`/api/skill-market` 路由器。
 * 所有重型模块加载器均由外层通过 deps 注入，避免 server.js 冷启动静态加载。
 */
export function createMcpSkillsRouter(deps = {}) {
  const {
    send,
    loadMcpModule,
    targetMcpProfile,
    patchFileFor,
    getMcpProbeResults,
    lookupMcpProbeResult,
    forgetMcpProbeResult,
    recordMcpProbeResults,
    probeMcpServers,
    probeTimeout,
    loadSettingsSync,
    ensureMcpMarketClient,
    editProfile,
    pushLog = () => {},
    targetSkillsProfile,
    skillsPayload,
    getProfileName = () => '',
    ensureCuratedSkillsClient,
    getCuratedSkillsClient = () => null,
    ensureSkillMarketClient,
    builtinSkillSource = 'dshx-builtin',
    resolveBuiltinSkillDir,
    listBuiltinSkillMarketItems,
    prepareBuiltinSkillImport,
    prepareSkillImport,
    installSkillPackages,
    rootDirOf,
    skillRoots,
    readSkill,
    createSkill,
    removeSkill,
    setSkillEnabled,
    setLocalSkillsEnabled,
    rootDir = '',
    getUpdateSource = () => '',
    homeDir,
    profileDirOf,
    syncActiveProfileSkills = () => {},
    loadToolMarketsModule,
    isRemoteDesktopAppRequest = () => false,
    remoteHostOnlyError = '',
    openDirectory,
    skillImports = new Map(),
    skillImportTtlMs = DEFAULT_SKILL_IMPORT_TTL,
  } = deps

  function pruneSkillImports() {
    const now = Date.now()
    for (const [token, item] of skillImports) {
      if (item.expires < now) skillImports.delete(token)
    }
  }

  const routes = [
    {
      method: 'GET',
      path: '/api/mcp',
      async handle({ res, url }) {
        const { listMcpServers } = await loadMcpModule()
        const targetProfile = targetMcpProfile(url, null)
        send(res, 200, {
          ...listMcpServers(patchFileFor(targetProfile)),
          profile: targetProfile,
          probeResults: getMcpProbeResults(targetProfile),
        })
      },
    },
    {
      method: 'GET',
      path: '/api/mcp/detail',
      async handle({ res, url }) {
        try {
          const { readMcpServerDetail } = await loadMcpModule()
          const targetProfile = targetMcpProfile(url, null)
          const serverName = String(url.searchParams.get('serverName') || '').trim()
          const id = String(url.searchParams.get('id') || '').trim()
          if (!serverName && !id) {
            send(res, 400, { error: '缺少 serverName 或 id 参数' })
            return
          }
          const stored = loadSettingsSync()
          const lang = stored.lang === 'en' ? 'en' : 'zh'
          const detail = readMcpServerDetail(patchFileFor(targetProfile), { serverName, id }, { lang })
          const probe = lookupMcpProbeResult(targetProfile, {
            id: detail.server?.id || id,
            serverName: detail.server?.serverName || serverName,
          })
          send(res, 200, {
            ...detail,
            probe,
            profile: targetProfile,
          })
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          const status = /没有找到|不存在/.test(message) ? 404 : 400
          send(res, status, { error: message })
        }
      },
    },
    {
      method: 'GET',
      path: '/api/mcp-market',
      async handle({ res, url }) {
        try {
          const stored = loadSettingsSync()
          const client = await ensureMcpMarketClient()
          const data = await client.query({
            mode: String(url.searchParams.get('mode') || 'curated'),
            q: String(url.searchParams.get('q') || ''),
            lang: stored.lang === 'en' ? 'en' : 'zh',
            limit: Number(url.searchParams.get('limit') || 30),
            cursor: String(url.searchParams.get('cursor') || ''),
            refresh: url.searchParams.get('refresh') === '1',
          })
          send(res, 200, data)
        } catch (error) {
          send(res, 400, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    {
      method: 'POST',
      path: '/api/mcp/save',
      async handle({ res, url, body }) {
        try {
          const { listMcpServers, saveMcpServer } = await loadMcpModule()
          const targetProfile = targetMcpProfile(url, body)
          const patch = patchFileFor(targetProfile)
          const spec = {
            ...body,
            forceReplace: body.forceReplace === true,
            adoptToInsert: body.adoptToInsert === true,
          }
          const result = await editProfile(targetProfile, () => saveMcpServer(patch, spec))
          forgetMcpProbeResult(targetProfile, { id: result.id || body.id, serverName: result.serverName || body.serverName })
          const extras = [
            result.repaired ? '覆盖了损坏区块' : '',
            result.migratedToInsert ? '已转为标准 insert 托管条目' : '',
            ...(result.warnings || []),
          ].filter(Boolean)
          pushLog(`MCP 服务器 ${body.serverName} 已保存（${body.transport === 'streamable-http' ? 'http' : 'stdio'}）${extras.length ? ` · ${extras.join('；')}` : ''}`)
          send(res, 200, {
            ok: true,
            warnings: result.warnings || [],
            repaired: result.repaired === true,
            adopted: result.adopted === true,
            migratedToInsert: result.migratedToInsert === true,
            id: result.id || '',
            ...listMcpServers(patch),
            profile: targetProfile,
            probeResults: getMcpProbeResults(targetProfile),
          })
        } catch (error) {
          send(res, 400, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    {
      method: 'POST',
      path: '/api/mcp/save-raw',
      async handle({ res, url, body }) {
        try {
          const { listMcpServers, saveMcpRawYaml } = await loadMcpModule()
          const targetProfile = targetMcpProfile(url, body)
          const patch = patchFileFor(targetProfile)
          const result = await editProfile(targetProfile, () => saveMcpRawYaml(patch, {
            id: body.id,
            serverName: body.serverName,
            rawYaml: body.rawYaml,
          }))
          forgetMcpProbeResult(targetProfile, { id: result.id || body.id, serverName: result.serverName || body.serverName })
          pushLog(`MCP 服务器 ${result.serverName || body.serverName || body.id} 原始 YAML 已保存`)
          send(res, 200, {
            ok: true,
            patchPath: result.patchPath,
            ...listMcpServers(patch),
            profile: targetProfile,
            probeResults: getMcpProbeResults(targetProfile),
          })
        } catch (error) {
          send(res, 400, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    {
      method: 'POST',
      path: '/api/mcp/probe',
      async handle({ res, url, body }) {
        // 真起进程 / 真连端点：一次一台或指定的几台，结果按入参顺序返回并写入内存探测缓存
        const { listMcpServers } = await loadMcpModule()
        const targetProfile = targetMcpProfile(url, body)
        const { servers } = listMcpServers(patchFileFor(targetProfile))
        const wantedNames = Array.isArray(body.serverNames) && body.serverNames.length
          ? new Set(body.serverNames.map((name) => String(name)))
          : null
        const wantedIds = Array.isArray(body.ids) && body.ids.length
          ? new Set(body.ids.map((id) => String(id)))
          : (typeof body.id === 'string' && body.id.trim() ? new Set([body.id.trim()]) : null)
        const targets = servers.filter((server) => {
          if (wantedIds) return wantedIds.has(String(server.id || ''))
          if (wantedNames) return wantedNames.has(server.serverName)
          return true
        })
        if (!targets.length) {
          send(res, 200, { ok: true, results: [], probeResults: getMcpProbeResults(targetProfile) })
          return
        }
        pushLog(`开始检测 ${targets.length} 个 MCP 服务器（会真起进程/连端点）…`)
        const results = await probeMcpServers(targets, probeTimeout(body.timeoutMs))
        recordMcpProbeResults(targetProfile, results)
        const passed = results.filter((item) => item.ok).length
        const failed = results.filter((item) => !item.ok)
        pushLog(`MCP 检测完成：${passed} 台在线${failed.length ? `，${failed.length} 台有问题（${failed.map((item) => `${item.serverName}:${item.stage}`).join('、')}）` : ''}`)
        send(res, 200, { ok: true, results, probeResults: getMcpProbeResults(targetProfile) })
      },
    },
    {
      method: 'POST',
      path: '/api/mcp/toggle',
      async handle({ res, url, body }) {
        const { listMcpServers, setMcpEnabled } = await loadMcpModule()
        const targetProfile = targetMcpProfile(url, body)
        const patch = patchFileFor(targetProfile)
        const name = String(body.serverName || '')
        // id 一起传：补丁层里 serverName 重复时也能精确开关点的那一条
        const result = await editProfile(targetProfile, () => setMcpEnabled(patch, { serverName: name, id: body.id }, body.enabled !== false))
        pushLog(`MCP 服务器 ${name} → ${body.enabled !== false ? '启用' : '停用'}${result.changed ? '' : '（无变化）'}`)
        send(res, 200, {
          ok: true,
          changed: result.changed,
          ...listMcpServers(patch),
          profile: targetProfile,
          probeResults: getMcpProbeResults(targetProfile),
        })
      },
    },
    {
      method: 'POST',
      path: '/api/mcp/remove',
      async handle({ res, url, body }) {
        const { listMcpServers, removeMcpServer } = await loadMcpModule()
        const targetProfile = targetMcpProfile(url, body)
        const patch = patchFileFor(targetProfile)
        const name = String(body.serverName || '')
        await editProfile(targetProfile, () => removeMcpServer(patch, { serverName: name, id: body.id }))
        forgetMcpProbeResult(targetProfile, { id: body.id, serverName: name })
        pushLog(`MCP 服务器 ${name} 已删除`)
        send(res, 200, {
          ok: true,
          ...listMcpServers(patch),
          profile: targetProfile,
          probeResults: getMcpProbeResults(targetProfile),
        })
      },
    },
    {
      method: 'GET',
      path: '/api/skills',
      async handle({ res, url }) {
        const skillProfile = targetSkillsProfile(url, null)
        send(res, 200, { ...skillsPayload(skillProfile), profile: skillProfile || getProfileName() })
      },
    },
    {
      method: 'GET',
      path: '/api/skill-market',
      async handle({ res, url }) {
        try {
          const mode = String(url.searchParams.get('mode') || 'market')
          const q = String(url.searchParams.get('q') || '')
          const refresh = url.searchParams.get('refresh') === '1'
          if (mode === 'curated') {
            const curatedClient = await ensureCuratedSkillsClient()
            const loaded = await curatedClient.load({ refresh })
            send(res, 200, mergeCuratedSkillCatalog(loaded, {
              rootDir,
              builtinSource: builtinSkillSource,
              resolveBuiltinSkillDir,
              listBuiltinSkillMarketItems,
            }))
            return
          }
          const client = await ensureSkillMarketClient()
          const page = Number(url.searchParams.get('page') || 0)
          const data = await client.query({
            mode,
            q,
            page,
            limit: Number(url.searchParams.get('limit') || 30),
            refresh,
          })
          // 首页与关键词搜索时将 DSH-X 官方内置技能（如 dshx-cli）置顶，即使离线也能按实例一键安装
          if (mode !== 'openai' && (!Number.isFinite(page) || page <= 0)) {
            const builtins = listBuiltinSkillMarketItems(rootDir, q)
            if (builtins.length) {
              const seen = new Set(builtins.map((item) => item.id))
              const rest = (Array.isArray(data.items) ? data.items : []).filter((item) => !seen.has(item.id))
              data.items = [...builtins, ...rest]
              data.total = Math.max(data.items.length, (Number(data.total) || 0) + builtins.length)
            }
          }
          send(res, 200, data)
        } catch (error) {
          send(res, 400, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    {
      method: 'POST',
      path: '/api/skills/market-install',
      async handle({ res, url, body }) {
        try {
          const source = String(body.source || '').trim()
          const skillId = String(body.skillId || '').trim()
          if (!source || !skillId) throw new Error('缺少技能来源或名称')
          const packages = source === builtinSkillSource
            ? prepareBuiltinSkillImport(skillId, rootDir)
            : await prepareSkillImport({
                source,
                skillId,
                ...(body.ref ? { ref: String(body.ref) } : {}),
              })
          const targetPkg = packages.find((item) =>
            item.name === skillId
            || item.id === `${skillId}/SKILL.md`
            || item.id.endsWith(`/${skillId}/SKILL.md`)
          ) || packages[0]
          if (!targetPkg) throw new Error(`未在仓库中找到技能「${skillId}」`)
          const skillProfile = targetSkillsProfile(url, body)
          const root = rootDirOf(skillRoots(homeDir(), skillProfile), body.root || 'dsh')
          const result = installSkillPackages(root, packages, [targetPkg.id])
          syncActiveProfileSkills(skillProfile)
          pushLog(`从市场安装技能完成：${result.installed.join('、')}`)
          send(res, 200, { ok: true, ...result, ...skillsPayload(skillProfile), profile: skillProfile || getProfileName() })
        } catch (error) {
          send(res, 400, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    {
      method: 'POST',
      path: '/api/skills/preview',
      async handle({ res, body }) {
        try {
          pruneSkillImports()
          const packages = await prepareSkillImport(body)
          while (skillImports.size >= 4) skillImports.delete(skillImports.keys().next().value)
          const token = randomBytes(16).toString('hex')
          skillImports.set(token, { packages, expires: Date.now() + skillImportTtlMs })
          send(res, 200, { token, skills: packages.map(({ files, ...item }) => item) })
        } catch (error) {
          send(res, 400, { error: error.message })
        }
      },
    },
    {
      method: 'POST',
      path: '/api/skills/install',
      async handle({ res, url, body }) {
        try {
          pruneSkillImports()
          const item = skillImports.get(body.token)
          if (!item) throw new Error('技能预览已过期，请重新检查来源')
          const skillProfile = targetSkillsProfile(url, body)
          const root = rootDirOf(skillRoots(homeDir(), skillProfile), body.root)
          const result = installSkillPackages(root, item.packages, body.selected)
          skillImports.delete(body.token)
          syncActiveProfileSkills(skillProfile)
          pushLog(`技能安装完成：${result.installed.join('、')}`)
          send(res, 200, { ok: true, ...result, ...skillsPayload(skillProfile), profile: skillProfile || getProfileName() })
        } catch (error) {
          send(res, 400, { error: error.message })
        }
      },
    },
    {
      method: 'GET',
      path: '/api/skills/market-detail',
      async handle({ res, url }) {
        try {
          const source = String(url.searchParams.get('source') || '').trim()
          const skillId = String(url.searchParams.get('skillId') || '').trim()
          const ref = String(url.searchParams.get('ref') || '').trim()
          if (!source || !skillId) throw new Error('缺少 source 或 skillId 参数')
          const { fetchMarketSkillDetail } = await loadToolMarketsModule()
          const detail = await fetchMarketSkillDetail({ source, skillId, ref }, {
            baseDir: rootDir,
            updateSource: getUpdateSource(),
          })
          // 若已加载精选技能清单，顺手补齐本地化标题/简介/分类/徽章，离线降级时卡片信息依然完整
          const curatedClient = getCuratedSkillsClient()
          if (curatedClient) {
            try {
              const loaded = await curatedClient.load()
              const hit = (loaded.curated || []).find((item) => item.source === detail.source && item.skillId === detail.skillId)
              if (hit) {
                if (hit.title && (!detail.title || detail.title === detail.skillId)) detail.title = hit.title
                if (hit.titleEn && !detail.titleEn) detail.titleEn = hit.titleEn
                if (hit.description && !detail.description) detail.description = hit.description
                if (hit.descriptionEn && !detail.descriptionEn) detail.descriptionEn = hit.descriptionEn
                if (hit.category) detail.category = hit.category
                if (hit.badge) detail.badge = hit.badge
                if (hit.badgeEn) detail.badgeEn = hit.badgeEn
                if (hit.stars) detail.stars = hit.stars
                if (hit.pageUrl && !detail.matchedPath) detail.pageUrl = hit.pageUrl
              }
            } catch {
              // 忽略精选元数据补全失败
            }
          }
          send(res, 200, detail)
        } catch (error) {
          send(res, 400, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    {
      method: 'GET',
      path: '/api/skills/detail',
      async handle({ res, url }) {
        const skillProfile = targetSkillsProfile(url, null)
        const root = rootDirOf(skillRoots(homeDir(), skillProfile), url.searchParams.get('root'))
        send(res, 200, readSkill(root, url.searchParams.get('path')))
      },
    },
    {
      method: 'POST',
      path: '/api/skills/create',
      async handle({ res, url, body }) {
        try {
          const skillProfile = targetSkillsProfile(url, body)
          const root = rootDirOf(skillRoots(homeDir(), skillProfile), body.root)
          const result = createSkill(root, body)
          syncActiveProfileSkills(skillProfile)
          pushLog(`技能 ${body.name || body.path} → 新增`)
          send(res, 200, { ok: true, ...result, ...skillsPayload(skillProfile), profile: skillProfile || getProfileName() })
        } catch (error) {
          send(res, 400, { error: error.message })
        }
      },
    },
    {
      method: 'POST',
      path: '/api/skills/delete',
      async handle({ res, url, body }) {
        try {
          const skillProfile = targetSkillsProfile(url, body)
          const root = rootDirOf(skillRoots(homeDir(), skillProfile), body.root)
          const result = removeSkill(root, body.path)
          syncActiveProfileSkills(skillProfile)
          pushLog(`技能 ${body.name || body.path} → 删除`)
          send(res, 200, { ok: true, ...result, ...skillsPayload(skillProfile), profile: skillProfile || getProfileName() })
        } catch (error) {
          send(res, 400, { error: error.message })
        }
      },
    },
    {
      method: 'POST',
      path: '/api/skills/toggle',
      async handle({ res, url, body }) {
        const skillProfile = targetSkillsProfile(url, body)
        const root = rootDirOf(skillRoots(homeDir(), skillProfile), body.root)
        setSkillEnabled(root, String(body.path || ''), body.enabled !== false)
        syncActiveProfileSkills(skillProfile)
        pushLog(`技能 ${body.path} → ${body.enabled !== false ? '启用' : '停用'}`)
        send(res, 200, { ok: true, ...skillsPayload(skillProfile), profile: skillProfile || getProfileName() })
      },
    },
    {
      method: 'POST',
      path: '/api/skills/open-folder',
      async handle({ req, res, url, body }) {
        if (isRemoteDesktopAppRequest(req)) {
          send(res, 400, { error: remoteHostOnlyError })
          return
        }
        // 在资源管理器里打开技能根目录（默认 ~/.dsh/skills 或实例自己的技能目录）；目录不存在就顺手建好
        const skillProfile = targetSkillsProfile(url, body)
        const dir = rootDirOf(skillRoots(homeDir(), skillProfile), body.root || 'dsh')
        await mkdir(dir, { recursive: true })
        await openDirectory(dir)
        pushLog(`已打开技能目录 ${dir}`)
        send(res, 200, { ok: true, dir })
      },
    },
    {
      method: 'POST',
      path: '/api/skills/local',
      async handle({ res, url, body }) {
        const skillProfile = targetSkillsProfile(url, body)
        const targetProfile = skillProfile || getProfileName()
        const enabled = body.enabled !== false
        await editProfile(targetProfile, () => setLocalSkillsEnabled(profileDirOf(targetProfile), enabled))
        pushLog(`本地技能加载 → ${enabled ? '启用' : '恢复默认'}${enabled ? '' : '（清除覆盖）'}`)
        send(res, 200, { ok: true, ...skillsPayload(skillProfile), profile: targetProfile })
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
