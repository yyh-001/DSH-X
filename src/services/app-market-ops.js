/**
 * 应用市场写操作与事务编排服务：安装 / 更新 / 卸载 / 脱敏导出 / 两阶段导入。
 *
 * 复用现有 `Environment` + `Profile` + `LaunchPreset` 三层架构：
 * 每个市场或导入应用落地为「专属 Environment + 专属隔离 Profile + 溯源 LaunchPreset」，
 * 安装过程采用 LIFO 回滚栈保证原子性，避免中途 pnpm / 落盘失败留下半残目录或孤立启动项。
 */
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { cp, mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  APP_MARKET_SCHEMA_VERSION,
  MAX_APP_JSON_BYTES,
  isLockedPluginSpec,
  mapAppIconToLaunchIcon,
  pickAppText,
  searchAppRegistry,
  slugifyAppId,
  validateAppRecipe,
} from '../app-market.js'
import {
  EXPORT_KIND,
  exportKind,
  installedSatisfies,
  pickDshVersion,
  pinnedGithubSpec,
} from '../environment-pack.js'
import {
  ENVIRONMENT,
  appliedKey,
  createEnvironment,
  effectivePlugins,
  isLocalSpec,
  isOfficialPackage,
  newEnvironmentId,
  profilePluginList,
} from '../environments.js'
import { installedVersion, PROFILE_SKELETON_BUNDLES, slugName } from '../packs.js'
import { packageLooksLikeBundle, removeBundleMounted } from '../plugins.js'
import {
  DEFAULT_LAUNCH_ID,
  DEFAULT_UPDATE_CHANNEL,
  LAUNCH_PRESETS_MAX,
  safeLaunchPresets,
  safeProfile,
} from '../settings.js'
import { cmpVer, isExactVersion, parseVer, satisfiesRange } from '../version.js'
import { seedHomeModelPatchText, TEMPLATE_PROFILES } from './profiles.js'

const IMPORT_INSPECT_TTL_MS = 15 * 60 * 1000
const STRIPPED_EXPORT_FIELDS = Object.freeze([
  'dshHome',
  'port',
  'proxyMode',
  'proxyUrl',
  'backend',
  'connectionId',
  'remoteHome',
  'workdir',
  'cordis.patch.yml',
  'settings.yaml',
  '.env',
  '.npmrc',
  'mcp',
])

function skeletonForTemplate(template) {
  return template === 'headless' ? ['@deepseek-ai/dsh-base'] : [...PROFILE_SKELETON_BUNDLES]
}

function makeStatusError(message, status = 400, extra = {}) {
  const err = new Error(message)
  err.status = status
  Object.assign(err, extra)
  return err
}

function readTextSafe(file) {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return ''
  }
}

function recipeFingerprint(app) {
  return createHash('sha256').update(JSON.stringify(app)).digest('hex')
}

export function createAppMarketOps(deps = {}) {
  const {
    ensureAppMarketClient,
    loadSettingsSync,
    loadConfig,
    listedVersions,
    binPath,
    fetchRemote,
    installDsh,
    homeDir,
    defaultHome = homeDir,
    profileDirOf = (p) => join(homeDir(), 'profiles', safeProfile(p)),
    profileKey = (p) => `${homeDir()}\0${p}`,
    environmentStore,
    withEnvironmentWrite = (fn) => fn(),
    saveLaunchPreset,
    removeLaunchPreset,
    removeEnvironmentNow,
    commitEnvironmentUpdate = null,
    syncPresetVersions = null,
    runProfileInstall,
    getPluginBusy = () => false,
    setPluginBusy = () => {},
    getInstalling = () => null,
    getPendingVersionInstall = () => null,
    maintainingProfiles = new Set(),
    cliBlockedProfiles = new Set(['desktop']),
    emit = () => {},
    emitState = async () => {},
    pushLog = () => {},
    now = () => Date.now(),
  } = deps

  const importInspectCache = new Map()

  function pruneInspectCache() {
    const cutoff = now() - IMPORT_INSPECT_TTL_MS
    for (const [token, entry] of importInspectCache) {
      if (entry.at < cutoff) importInspectCache.delete(token)
    }
  }

  function emitAppProgress(state) {
    emit('progress', state ? { ...state, kind: 'app-market' } : { phase: 'idle', kind: 'app-market' })
  }

  async function installedDshVersions() {
    const config = await loadConfig()
    return listedVersions(config).filter((ver) => existsSync(binPath(ver)))
  }

  async function resolveTargetDshVersion(wantedRange, explicitVersion = '') {
    const installed = await installedDshVersions()
    const cleanExplicit = String(explicitVersion || '').trim()
    if (cleanExplicit) {
      if (!isExactVersion(cleanExplicit)) throw makeStatusError(`目标 DSH 版本不合法：${cleanExplicit}`, 400)
      return {
        version: cleanExplicit,
        installed: installed.includes(cleanExplicit),
        satisfies: satisfiesRange(cleanExplicit, wantedRange, { includePrerelease: true }),
      }
    }
    const local = pickDshVersion(wantedRange, { installed })
    if (local && local.installed) {
      return { version: local.version, installed: true, satisfies: true }
    }
    if (local && isExactVersion(wantedRange)) {
      return { version: local.version, installed: false, satisfies: true }
    }
    let published = []
    try {
      published = (await fetchRemote())?.versions || []
    } catch (error) {
      throw makeStatusError(`本机未安装满足「${wantedRange}」的 DSH，且获取远端版本列表失败：${error instanceof Error ? error.message : error}`, 400)
    }
    const picked = pickDshVersion(wantedRange, { installed, published })
    if (!picked) throw makeStatusError(`没有满足「${wantedRange}」的可用 DSH 版本`, 400)
    return { version: picked.version, installed: Boolean(picked.installed), satisfies: true }
  }

  function allocateProfileName(appId, requested = '') {
    const home = homeDir()
    const profilesRoot = join(home, 'profiles')
    const existing = new Set()
    try {
      for (const entry of readdirSync(profilesRoot)) existing.add(entry.toLowerCase())
    } catch { /* profiles 目录尚未创建 */ }

    const isTaken = (name) => {
      const low = name.toLowerCase()
      return existing.has(low)
        || TEMPLATE_PROFILES.includes(low)
        || cliBlockedProfiles.has(low)
        || low === 'node_modules'
        || name.startsWith('.')
        || maintainingProfiles.has(profileKey(name))
    }

    if (requested) {
      const clean = safeProfile(requested)
      if (isTaken(clean)) throw makeStatusError(`配置名「${clean}」已被占用或为系统保留名，请换一个`, 400)
      return clean
    }

    const base = `app-${slugName(appId, 'app')}`.slice(0, 28)
    if (!isTaken(base)) return base
    for (let i = 2; i < 200; i += 1) {
      const candidate = `${base.slice(0, 28 - String(i).length - 1)}-${i}`
      if (!isTaken(candidate)) return candidate
    }
    throw makeStatusError('无法为应用分配独立的配置名，请手动指定', 400)
  }

  function presetAppUpdateAvailable(preset, app, store) {
    if (!preset?.sourceAppId || preset.sourceAppId !== app.id) return false
    const left = parseVer(app.version)
    const right = parseVer(preset.sourceAppVersion || '')
    if (left && right && cmpVer(left, right) > 0) return true
    if (preset.environment && store) {
      const env = store.get(preset.environment)
      if (env) {
        const currentDeps = effectivePlugins(env).dependencies
        for (const plugin of app.plugins) {
          if (currentDeps[plugin.name] !== plugin.spec) return true
        }
      }
    }
    return false
  }

  /** 读取应用市场列表，并叠加本机已安装映射、可更新标记和本机 DSH 兼容状态。 */
  async function listMarket({ refresh = false, category = 'all', q = '', lang = '' } = {}) {
    const stored = loadSettingsSync()
    const effectiveLang = lang === 'en' || lang === 'zh' ? lang : (stored.lang === 'en' ? 'en' : 'zh')
    const client = await ensureAppMarketClient()
    const loaded = await client.load({ refresh })
    const searched = searchAppRegistry(loaded.registry, { category, q, lang: effectiveLang })
    const presets = safeLaunchPresets(stored.launchPresets)
    const store = environmentStore()
    const installedDsh = await installedDshVersions()

    const apps = searched.apps.map((app) => {
      const matchedPresets = presets
        .filter((item) => item.sourceAppId === app.id && item.backend !== 'wsl' && item.backend !== 'ssh')
        .map((item) => ({
          id: item.id,
          name: item.name,
          profile: item.profile,
          version: item.version,
          sourceAppVersion: item.sourceAppVersion || '',
          updateAvailable: presetAppUpdateAvailable(item, app, store),
        }))
      const localDsh = pickDshVersion(app.dshVersion, { installed: installedDsh })
      return {
        ...app,
        installed: matchedPresets.length > 0,
        installedPresets: matchedPresets,
        updateAvailable: matchedPresets.some((item) => item.updateAvailable),
        dshCompatibleLocal: Boolean(localDsh?.installed),
        localDshVersion: localDsh?.installed ? localDsh.version : '',
      }
    })

    return {
      ok: true,
      source: loaded.source,
      url: loaded.url,
      error: loaded.error,
      updatedAt: searched.updatedAt,
      categories: searched.categories,
      apps,
      total: searched.total,
      allCount: searched.allCount,
    }
  }

  /**
   * 原子化安装一个已校验的 `app` 配方。
   * 失败时按 LIFO 回滚栈清理半残 Profile 目录与 Environment，绝不留下孤立状态。
   */
  async function installAppRecipe(app, options = {}) {
    if (getPluginBusy() || getInstalling() || getPendingVersionInstall()) {
      throw makeStatusError('正在安装版本或修改插件，请等待当前操作完成后再试', 409)
    }

    const stored = loadSettingsSync()
    const presets = safeLaunchPresets(stored.launchPresets)
    if (presets.length >= LAUNCH_PRESETS_MAX) {
      throw makeStatusError(`最多保存 ${LAUNCH_PRESETS_MAX} 个启动项，请先移除不需要的应用`, 400)
    }

    const lang = stored.lang === 'en' ? 'en' : 'zh'
    const displayName = String(options.name || pickAppText(app.name, lang) || app.id).trim().slice(0, 32)
    if (!displayName) throw makeStatusError('应用名称不能为空', 400)

    const dshResolved = await resolveTargetDshVersion(app.dshVersion, options.dshVersion)
    if (!dshResolved.installed) {
      if (options.autoInstallDsh !== true) {
        throw makeStatusError(
          `安装「${displayName}」需要 DSH ${dshResolved.version}（兼容要求 ${app.dshVersion}），本机尚未安装`,
          409,
          { code: 'DSH_VERSION_REQUIRED', requiredVersion: dshResolved.version, dshRange: app.dshVersion },
        )
      }
      emitAppProgress({ phase: 'dsh', appId: app.id, name: displayName, version: dshResolved.version })
      pushLog(`[应用市场] 安装「${displayName}」前先安装兼容 DSH ${dshResolved.version}`)
      await installDsh(dshResolved.version)
    }

    const home = homeDir()
    const profilesRoot = join(home, 'profiles')
    await mkdir(profilesRoot, { recursive: true })
    const profile = allocateProfileName(app.id, options.profile)
    const profileDir = profileDirOf(profile)
    const pKey = profileKey(profile)

    const skeleton = skeletonForTemplate(app.profileTemplate)
    const dependencies = Object.fromEntries(app.plugins.map((item) => [item.name, item.spec]))
    const declaredBundles = app.plugins.filter((item) => item.bundle !== false).map((item) => item.name)
    const initialBundles = [...skeleton, ...declaredBundles.filter((name) => !skeleton.includes(name))]

    const rollbackStack = []
    const warnings = []
    let stagingDir = ''

    setPluginBusy(true)
    maintainingProfiles.add(pKey)
    emitAppProgress({ phase: 'prepare', appId: app.id, name: displayName, profile })
    pushLog(`[应用市场] 开始安装「${displayName}」(${app.id}@${app.version}) → 配置 ${profile}（DSH ${dshResolved.version}）`)

    try {
      // 1. 临时目录构建 Profile 骨架与全部锁定依赖，再落盘至目标目录
      stagingDir = mkdtempSync(join(profilesRoot, '.dsh-app-'))
      const manifest = {
        name: `dsh-profile-${profile}`,
        private: true,
        dsh: {
          profile: {
            bundles: initialBundles,
          },
        },
        dependencies,
      }
      await writeFile(join(stagingDir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`)
      await writeFile(join(stagingDir, 'pnpm-workspace.yaml'), 'packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\n')

      // 从主目录自动种入模型配置（兼容 DSH 0.3.0+ 的 profiles/web/cordis.patch.yml 与 settings.yaml.imported），装完应用直接可用。
      const modelPatch = seedHomeModelPatchText(home, { onWarn: (msg) => pushLog(`[应用市场] ${msg}`) })
      if (modelPatch) {
        await writeFile(join(stagingDir, 'cordis.patch.yml'), modelPatch)
      }

      await mkdir(profileDir)
      rollbackStack.push(async () => {
        await rm(profileDir, { recursive: true, force: true })
      })
      await cp(stagingDir, profileDir, { recursive: true })

      // 2. 单次 runProfileInstall 装齐全部锁定依赖（复用镜像回退与 junction 退路）
      emitAppProgress({ phase: 'install', appId: app.id, name: displayName, profile })
      await runProfileInstall(dshResolved.version, {
        profile,
        onProgress: (state) => emitAppProgress({ ...state, appId: app.id, name: displayName, profile }),
      })

      // 3. 装完后复核实际 bundle 标记，避免把非 bundle 依赖挂进层栈导致启动崩溃
      const finalBundles = [...initialBundles]
      for (const pkgName of declaredBundles) {
        if (!packageLooksLikeBundle(profileDir, pkgName)) {
          removeBundleMounted(profileDir, [pkgName])
          const idx = finalBundles.indexOf(pkgName)
          if (idx >= 0) finalBundles.splice(idx, 1)
          warnings.push(`${pkgName} 不含 dsh.bundle 或 cordis.patch.yml，已保留为依赖但未挂载进层栈`)
        }
      }

      // 4. 创建专属 Environment 并记录 applied 映射
      emitAppProgress({ phase: 'finalize', appId: app.id, name: displayName, profile })
      const env = await withEnvironmentWrite(() => {
        const store = environmentStore()
        const id = newEnvironmentId(app.id, new Set(store.list().map((item) => item.id)))
        const created = createEnvironment({
          id,
          name: displayName,
          dshVersion: dshResolved.version,
          updateChannel: DEFAULT_UPDATE_CHANNEL,
          description: pickAppText(app.summary, lang),
          list: { dependencies, bundles: finalBundles },
          source: {
            kind: ENVIRONMENT.SOURCE_KIND.MARKET,
            packId: app.id,
            packVersion: app.version,
            marketId: app.id,
            label: `应用市场：${displayName}`,
            following: false,
          },
          defaultChannel: DEFAULT_UPDATE_CHANNEL,
        })
        const savedEnv = store.save({ ...created, packVersion: app.version })
        const state = store.readState()
        const key = appliedKey(home, profile)
        state.applied[key] = {
          environment: savedEnv.id,
          list: { dependencies, bundles: finalBundles },
        }
        store.writeState(state)
        rollbackStack.push(async () => {
          await withEnvironmentWrite(() => {
            const st = store.readState()
            delete st.applied[key]
            store.writeState(st)
            store.remove(savedEnv.id)
          })
        })
        return savedEnv
      })

      // 5. 创建关联启动项并记录来源溯源字段
      const icon = mapAppIconToLaunchIcon(app.icon)
      const savedPresetResult = await saveLaunchPreset({
        name: displayName,
        version: dshResolved.version,
        profile,
        port: 0,
        environment: env.id,
        icon,
        sourceAppId: app.id,
        sourceAppVersion: app.version,
        sourceRegistryUrl: options.registryUrl || '',
      })
      const preset = savedPresetResult?.entry || savedPresetResult

      pushLog(`[应用市场] 已完成安装「${displayName}」（配置 ${profile}，DSH ${dshResolved.version}）`)
      await emitState()
      return {
        ok: true,
        preset,
        environment: env,
        profile,
        dshVersion: dshResolved.version,
        warnings,
        postInstallHints: pickAppText(app.requirements?.notes, lang),
        requirements: app.requirements,
      }
    } catch (error) {
      // 逆序回滚全部已落地资源，杜绝半残 Profile 或孤立 Environment
      for (const undo of [...rollbackStack].reverse()) {
        try { await undo() } catch (rbError) {
          pushLog(`[应用市场] 回滚失败：${rbError instanceof Error ? rbError.message : rbError}`)
        }
      }
      pushLog(`[应用市场] 安装「${displayName}」失败，已回滚：${error instanceof Error ? error.message : error}`)
      throw error
    } finally {
      if (stagingDir) await rm(stagingDir, { recursive: true, force: true }).catch(() => {})
      maintainingProfiles.delete(pKey)
      setPluginBusy(false)
      emitAppProgress(null)
    }
  }

  /** 从应用市场按 appId 安装。 */
  async function installFromMarket(body = {}) {
    const appId = String(body.appId || '').trim().toLowerCase()
    if (!appId) throw makeStatusError('缺少 appId 参数', 400)
    const client = await ensureAppMarketClient()
    const loaded = await client.load({ refresh: body.refresh === true })
    const app = (loaded.registry.apps || []).find((item) => item.id === appId)
    if (!app) throw makeStatusError(`应用市场里找不到应用「${appId}」`, 404)
    return installAppRecipe(app, {
      name: body.name,
      profile: body.profile,
      dshVersion: body.dshVersion,
      autoInstallDsh: body.autoInstallDsh === true,
      registryUrl: loaded.url || '',
    })
  }

  /** 按应用市场最新配方更新已安装应用（保留旧清单到 Environment history 支持一键回滚）。 */
  async function updateInstalledApp(body = {}) {
    const presetId = String(body.presetId || '').trim()
    if (!presetId) throw makeStatusError('缺少 presetId 参数', 400)
    const stored = loadSettingsSync()
    const preset = safeLaunchPresets(stored.launchPresets).find((item) => item.id === presetId)
    if (!preset) throw makeStatusError('启动项不存在', 404)
    if (!preset.sourceAppId) throw makeStatusError('该启动项不是从应用市场安装的，无法自动按配方更新', 400)
    if (!preset.environment) throw makeStatusError('该启动项未绑定实例清单，无法更新', 400)

    const client = await ensureAppMarketClient()
    const loaded = await client.load({ refresh: body.refresh === true })
    const app = (loaded.registry.apps || []).find((item) => item.id === preset.sourceAppId)
    if (!app) throw makeStatusError(`市场清单中已找不到「${preset.sourceAppId}」`, 404)

    const store = environmentStore()
    const beforeEnv = store.get(preset.environment)
    if (!beforeEnv) throw makeStatusError('关联实例已不存在', 404)

    const currentEffective = effectivePlugins(beforeEnv)
    const currentDshOk = currentEffective.dshVersion !== ENVIRONMENT.AUTO_VERSION
      && satisfiesRange(currentEffective.dshVersion, app.dshVersion, { includePrerelease: true })
    const targetDsh = currentDshOk
      ? { version: currentEffective.dshVersion, installed: true }
      : await resolveTargetDshVersion(app.dshVersion, body.dshVersion)

    if (!targetDsh.installed) {
      if (body.autoInstallDsh !== true) {
        throw makeStatusError(
          `更新「${preset.name}」需要 DSH ${targetDsh.version}（兼容要求 ${app.dshVersion}）`,
          409,
          { code: 'DSH_VERSION_REQUIRED', requiredVersion: targetDsh.version, dshRange: app.dshVersion },
        )
      }
      await installDsh(targetDsh.version)
    }

    const skeleton = skeletonForTemplate(app.profileTemplate)
    const nextDeps = Object.fromEntries(app.plugins.map((item) => [item.name, item.spec]))
    const nextBundles = [...skeleton, ...app.plugins.filter((item) => item.bundle !== false).map((item) => item.name)]

    const result = await withEnvironmentWrite(async () => {
      const env = store.get(preset.environment)
      if (!env) throw makeStatusError('关联实例已不存在', 404)
      const archived = store.archive(env)
      const nextEnv = {
        ...env,
        packVersion: app.version,
        source: {
          ...(env.source || {}),
          kind: ENVIRONMENT.SOURCE_KIND.MARKET,
          packId: app.id,
          packVersion: app.version,
          marketId: app.id,
          following: false,
        },
        base: {
          dshVersion: targetDsh.version,
          dependencies: nextDeps,
          bundles: nextBundles,
        },
        delta: { dshVersion: '', dependencies: {}, removed: [], bundlesAdded: [], bundlesRemoved: [] },
        updatedAt: new Date(now()).toISOString(),
      }
      let live = { applied: [], restartRequired: [] }
      if (targetDsh.version !== currentEffective.dshVersion) {
        if (typeof syncPresetVersions === 'function') await syncPresetVersions(store, nextEnv)
        store.save(nextEnv)
      } else if (typeof commitEnvironmentUpdate === 'function') {
        const committed = await commitEnvironmentUpdate(store, env, nextEnv)
        live = committed.live
      } else {
        store.save(nextEnv)
      }
      return { archived, environment: store.get(env.id) || nextEnv, live }
    })

    const savedPreset = await saveLaunchPreset({
      ...preset,
      version: targetDsh.version,
      sourceAppId: app.id,
      sourceAppVersion: app.version,
      sourceRegistryUrl: loaded.url || preset.sourceRegistryUrl || '',
    })

    pushLog(`[应用市场] 已更新「${preset.name}」到配方 ${app.version}（旧清单已归档：${result.archived}）`)
    await emitState()
    return {
      ok: true,
      preset: savedPreset?.entry || savedPreset,
      environment: result.environment,
      archived: result.archived,
      live: result.live,
    }
  }

  /**
   * 卸载应用：默认 `removeData=false` 仅移除启动项保留配置与数据；
   * 勾选 `removeData=true` 时进一步安全清理专属 Environment 与隔离 Profile（若未被其他启动项/进程占用）。
   */
  async function uninstallApp(body = {}) {
    const presetId = String(body.presetId || '').trim()
    const removeData = body.removeData === true
    if (!presetId) throw makeStatusError('缺少 presetId 参数', 400)
    if (presetId === DEFAULT_LAUNCH_ID) throw makeStatusError('默认 DSH 入口不能卸载', 400)

    const stored = loadSettingsSync()
    const presets = safeLaunchPresets(stored.launchPresets)
    const preset = presets.find((item) => item.id === presetId)
    if (!preset) throw makeStatusError('启动项不存在', 404)

    await removeLaunchPreset(presetId)

    let removedEnvironment = false
    let removedProfile = false
    const warnings = []

    if (removeData && preset.environment && preset.backend !== 'wsl' && preset.backend !== 'ssh') {
      const remainingPresets = safeLaunchPresets(loadSettingsSync().launchPresets)
      const stillUsed = remainingPresets.some((item) => item.environment === preset.environment)
      if (stillUsed) {
        warnings.push('关联实例仍被其他启动项使用，已保留实例与配置目录')
      } else if (typeof removeEnvironmentNow === 'function') {
        try {
          await removeEnvironmentNow(preset.environment, { removeProfile: true })
          removedEnvironment = true
          removedProfile = Boolean(preset.profile && preset.profile.toLowerCase() !== 'web')
        } catch (error) {
          warnings.push(`未能清理配置目录：${error instanceof Error ? error.message : error}`)
        }
      }
    }

    pushLog(`[应用市场] 已移除「${preset.name}」${removeData ? '（尝试同步清理专属配置）' : '（已保留配置与数据）'}`)
    return {
      ok: true,
      presetId,
      removeData,
      removedPreset: true,
      removedEnvironment,
      removedProfile,
      warnings,
    }
  }

  /**
   * 脱敏导出 `app.json`（严格白名单采集）：
   * 仅从启动项与关联实例提取应用元信息、兼容 DSH 版本与锁定第三方插件清单，
   * 绝不读取 `cordis.patch.yml` / `settings.yaml` / `.env` / 代理 / 本机路径 / 凭据。
   */
  async function exportAppRecipe(body = {}) {
    const presetId = String(body.presetId || '').trim()
    if (!presetId) throw makeStatusError('请选择要导出的应用', 400)
    const stored = loadSettingsSync()
    const preset = safeLaunchPresets(stored.launchPresets).find((item) => item.id === presetId)
    if (!preset) throw makeStatusError('启动项不存在', 404)
    if (preset.backend === 'wsl' || preset.backend === 'ssh') {
      throw makeStatusError('暂仅支持导出本机应用配方', 400)
    }

    const home = preset.dshHome || defaultHome()
    const profileDir = join(home, 'profiles', safeProfile(preset.profile))
    const lockText = readTextSafe(join(profileDir, 'pnpm-lock.yaml'))

    let deps = {}
    let bundles = []
    let dshVer = preset.version

    const store = environmentStore()
    const env = preset.environment ? store.get(preset.environment) : null
    if (env) {
      const eff = effectivePlugins(env)
      deps = { ...eff.dependencies }
      bundles = [...eff.bundles]
      dshVer = eff.dshVersion
    } else if (existsSync(join(profileDir, 'package.json'))) {
      const parsed = profilePluginList(JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8')))
      deps = { ...parsed.dependencies }
      bundles = [...parsed.bundles]
    }

    const warnings = []
    const strippedFields = [...STRIPPED_EXPORT_FIELDS]
    const plugins = []

    for (const [name, rawSpec] of Object.entries(deps)) {
      if (isOfficialPackage(name)) continue
      const spec = String(rawSpec || '').trim()
      if (isLocalSpec(spec)) {
        warnings.push(`已脱敏剔除本机路径依赖 ${name}（${spec}），分享给他人前请先发布到 npm 或 GitHub`)
        strippedFields.push(`plugin:${name}`)
        continue
      }
      const kind = exportKind(spec).kind
      let lockedSpec = spec
      if (kind === EXPORT_KIND.NPM) {
        const installed = installedVersion(profileDir, name)
        if (installed && installedSatisfies(installed, spec)) {
          lockedSpec = installed
        } else if (!isExactVersion(spec)) {
          warnings.push(`插件 ${name}（${spec}）未能从本机解析到精确版本，已跳过导出`)
          continue
        }
      } else if (kind === EXPORT_KIND.GITHUB) {
        const pinned = pinnedGithubSpec(spec, lockText)
        if (!pinned) {
          warnings.push(`插件 ${name}（${spec}）未能从锁文件解析 40 位 commit，已跳过导出`)
          continue
        }
        lockedSpec = pinned
      }
      const checked = isLockedPluginSpec(lockedSpec)
      if (!checked.ok) {
        warnings.push(`插件 ${name}（${lockedSpec}）不符合锁定规范（${checked.reason}），已跳过`)
        continue
      }
      plugins.push({
        name,
        spec: lockedSpec,
        bundle: bundles.includes(name),
      })
    }

    if (!plugins.length) {
      throw makeStatusError('该应用没有可导出的第三方锁定插件（官方组件不会进配方）', 400)
    }

    // 兼容 DSH 版本：auto 冻结为最近运行版本或本机已装最高版本
    let dshVersion = String(body.dshVersion || '').trim()
    if (!dshVersion) {
      if (isExactVersion(dshVer)) {
        dshVersion = `>=${dshVer}`
      } else if (preset.usedVersion && isExactVersion(preset.usedVersion)) {
        dshVersion = `>=${preset.usedVersion}`
      } else {
        const installed = await installedDshVersions()
        dshVersion = installed[0] ? `>=${installed[0]}` : '>=0.2.0-0'
      }
    }

    const exportName = String(body.name || preset.name || 'My App').trim().slice(0, 32)
    const id = slugifyAppId(body.id || preset.sourceAppId || exportName)
    const version = String(body.version || preset.sourceAppVersion || '1.0.0').trim()
    const summary = String(body.summary || env?.description || `${exportName} 应用配方`).trim().slice(0, 140)
    const category = String(body.category || 'tools').trim().toLowerCase()
    const notes = String(body.notes || '').trim().slice(0, 480)
    const safeIcon = preset.icon && !preset.icon.startsWith('data:') ? preset.icon : 'lucide-sparkles'
    if (preset.icon && preset.icon.startsWith('data:')) {
      warnings.push('自定义位图图标未写入轻量 app.json，已替换为默认 Lucide 图标')
      strippedFields.push('customIconDataUrl')
    }

    const draft = {
      schemaVersion: APP_MARKET_SCHEMA_VERSION,
      id,
      version,
      name: { zh: exportName, en: exportName },
      summary: { zh: summary, en: summary },
      category,
      icon: safeIcon,
      dshVersion,
      profileTemplate: bundles.includes('@deepseek-ai/dsh-web-app') ? 'web' : 'headless',
      plugins,
      requirements: {
        keys: [],
        externalApps: [],
        ...(notes ? { notes: { zh: notes, en: notes } } : {}),
      },
      tags: [],
    }

    const validated = validateAppRecipe(draft)
    if (!validated.ok) throw makeStatusError(validated.errors.join('；'), 400)
    const cleanRecipe = {
      ...validated.app,
      plugins: validated.app.plugins.map(({ name, spec, bundle }) => ({ name, spec, bundle })),
    }

    return {
      ok: true,
      filename: `${cleanRecipe.id}.app.json`,
      appJson: cleanRecipe,
      strippedFields,
      warnings,
    }
  }

  /** 两阶段导入第一步：校验上传的 `app.json`（不落盘），返回一次性确认 token 与风险报告。 */
  async function inspectImportApp(body = {}) {
    pruneInspectCache()
    let rawObj = null
    if (typeof body.content === 'string') {
      if (Buffer.byteLength(body.content, 'utf8') > MAX_APP_JSON_BYTES) {
        throw makeStatusError(`app.json 超过大小上限（${Math.round(MAX_APP_JSON_BYTES / 1024)} KB）`, 400)
      }
      try {
        rawObj = JSON.parse(body.content)
      } catch {
        throw makeStatusError('文件不是有效的 JSON 格式', 400)
      }
    } else if (body.content && typeof body.content === 'object') {
      const serialized = JSON.stringify(body.content)
      if (Buffer.byteLength(serialized, 'utf8') > MAX_APP_JSON_BYTES) {
        throw makeStatusError(`app.json 超过大小上限（${Math.round(MAX_APP_JSON_BYTES / 1024)} KB）`, 400)
      }
      rawObj = body.content
    } else {
      throw makeStatusError('请提供 app.json 文件内容', 400)
    }

    const validated = validateAppRecipe(rawObj, { allowMissingId: true })
    if (!validated.ok || !validated.app) {
      return {
        ok: false,
        token: '',
        app: null,
        dsh: null,
        errors: validated.errors,
        warnings: validated.warnings,
        risks: validated.risks,
      }
    }

    const app = validated.app
    const risks = [
      '来源：本地导入（第三方配方，未经官方应用市场审核，请确认插件来源可信）',
      ...validated.risks,
    ]
    const errors = [...validated.errors]
    const warnings = [...validated.warnings]

    let dsh = null
    try {
      const resolved = await resolveTargetDshVersion(app.dshVersion)
      dsh = { wanted: app.dshVersion, version: resolved.version, installed: resolved.installed }
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error))
    }

    const suggestedProfile = allocateProfileName(app.id)
    const token = errors.length ? '' : `${Date.now().toString(36)}-${randomBytes(8).toString('hex')}`
    if (token) {
      importInspectCache.set(token, {
        at: now(),
        app,
        fingerprint: recipeFingerprint(app),
      })
    }

    const lang = loadSettingsSync().lang === 'en' ? 'en' : 'zh'
    return {
      ok: errors.length === 0,
      token,
      app: {
        ...app,
        displayName: pickAppText(app.name, lang),
        displaySummary: pickAppText(app.summary, lang),
        requirements: {
          ...app.requirements,
          displayNotes: pickAppText(app.requirements?.notes, lang),
        },
      },
      dsh,
      suggestedProfile,
      errors,
      warnings,
      risks,
    }
  }

  /** 两阶段导入第二步：凭一次性 token 确认执行安装事务，防重放与防篡改。 */
  async function applyImportApp(body = {}) {
    pruneInspectCache()
    const token = String(body.token || '').trim()
    const cached = token ? importInspectCache.get(token) : null
    if (!cached) {
      throw makeStatusError('导入确认令牌已过期或已使用，请重新选择 app.json 文件', 400)
    }
    // 立即消费令牌，确保同一次确认无法被并发或重复重放
    importInspectCache.delete(token)
    if (recipeFingerprint(cached.app) !== cached.fingerprint) {
      throw makeStatusError('配方校验指纹异常，请重新导入', 400)
    }
    try {
      return await installAppRecipe(cached.app, {
        name: body.name,
        profile: body.profile,
        dshVersion: body.dshVersion,
        autoInstallDsh: body.autoInstallDsh === true,
        registryUrl: '',
      })
    } catch (error) {
      // 仅当提示需先确认安装 DSH 内核时退回令牌，让用户勾选后继续本次确认，其余错误不恢复令牌。
      if (error?.code === 'DSH_VERSION_REQUIRED') {
        importInspectCache.set(token, cached)
      }
      throw error
    }
  }

  return {
    listMarket,
    installAppRecipe,
    installFromMarket,
    updateInstalledApp,
    uninstallApp,
    exportAppRecipe,
    inspectImportApp,
    applyImportApp,
  }
}
