/**
 * 环境（Environment）编排服务：DSH 版本 + 插件清单的落地、收养、导入、导出与上游跟随。
 *
 * 规则与纯函数分别在 environments.js / environment-pack.js / environment-upstream.js，
 * 这里承载有副作用的编排：读写 profile 目录、协调写队列、装 DSH / 依赖、导入导出 .dspack
 * 或仓库目录，以及上游 release / 市场索引的更新检查与历史回切。
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { cmpVer, listPackage as defaultListPackage, packDirectory as defaultPackDirectory, parseVer } from '../registry.js'
import { isExactVersion, satisfiesRange } from '../version.js'
import {
  listPlugins as defaultListPlugins,
  readPluginPackageMeta as defaultReadPluginPackageMeta,
  setPluginEnabled,
} from '../plugins.js'
import { listPatchBackups, withProfileLock } from '../recovery.js'
import { marketRepository } from '../pack-market.js'
import {
  ensureProfileSkillsDir,
  exportSkillsEntries,
  importSkillsFromPack,
  profileSkillsDir,
  syncProfileSkills,
} from '../skills.js'
import {
  applyInstall,
  localized,
  parsePackArchive,
  parsePackDir,
  parsePackSource,
  installedVersion,
  MAX_PACK_BYTES,
  PACK_SUFFIX,
  planConfigInstall,
  PROFILE_SKELETON_BUNDLES,
  readPackState,
  rememberPack,
  sameInstall,
  slugName,
} from '../packs.js'
import {
  ENVIRONMENT,
  EnvironmentStore,
  appliedKey,
  createEnvironment,
  duplicateEnvironment,
  effectiveList,
  effectivePlugins,
  environmentVersionKey,
  foldPluginChanges,
  isFollowing,
  isLocalSpec,
  localSpecPath,
  isOfficialPackage,
  listForProfile,
  newEnvironmentId,
  planAdoption,
  profilePluginList,
  removeEnvironmentPlugin,
  safeEnvironmentId,
  safeEnvironmentName,
  safePluginName,
  samePluginList,
  setEnvironmentPlugin,
  setEnvironmentVersion,
  withPluginList,
  withoutRoleBundles,
} from '../environments.js'
import {
  ENVIRONMENT_PACK,
  EXPORT_KIND,
  configOnlyPack,
  environmentEntries,
  environmentFromPack,
  environmentManifest,
  environmentSource,
  exportKind,
  hasProfileData,
  installedSatisfies,
  isEnvironmentRepository,
  isFloatingSpec,
  isRegistryVersionSpec,
  declaredOfflineFiles,
  offlineFileName,
  offlineFilePath,
  offlineSpecFile,
  pickDshVersion,
  pinnedGithubSpec,
  releaseWorkflow,
  sensitiveTarballFiles,
  sha256,
  withMovedFiles,
  withOfflinePaths,
} from '../environment-pack.js'
import {
  ENVIRONMENT_UPSTREAM,
  eligibleCandidate,
  installedUpstream,
  isNewerUpstream,
  marketCandidate,
  releaseCandidate,
  updatedFromUpstream,
  upstreamUpdateReport,
} from '../environment-upstream.js'
import { writeZip } from '../zipfile.js'
import {
  DEFAULT_UPDATE_CHANNEL,
  backupSettingsOnce,
  safeDshHomes,
  safeLaunchPresets,
  safePluginMarketSources,
  safeProfile,
  safeUpdateChannel,
  VERSION_RE,
} from '../settings.js'
import { parseWslHomeKey } from '../wsl.js'
import { APP_DIR as DEFAULT_APP_DIR, fileManager } from '../filemanager.js'
import { parseSshHomeKey } from '../routes/sessions.js'
import { initializedProfiles, TEMPLATE_PROFILES } from './profiles.js'

export const errorText = (error) => (error instanceof Error ? error.message : String(error))

// 导入检查和上游更新检查共用 packInspectCache（下载的包都在 inbox，过期一起清），用 kind 区分是哪种检查
export const ENVIRONMENT_INSPECT = Object.freeze({ IMPORT: 'environment-import', UPDATE: 'environment-update' })

// 导入框只认实例文件（含导出的仓库目录）和 GitHub 仓库：直链看不出出处、也跟随不了上游；
// 实例市场先撤下，以后单独做。上游更新那条路不经过这里，市场来的旧实例照样能检查更新。
const IMPORT_SOURCE_KINDS = new Set([ENVIRONMENT.SOURCE_KIND.FILE, ENVIRONMENT.SOURCE_KIND.DIR, ENVIRONMENT.SOURCE_KIND.GITHUB])

// 页面按原文查英文翻译，改字要同步 index.html 的字典
export const IMPORT_SOURCE_ERROR = Object.freeze({
  UNKNOWN: '找不到这个实例文件，也认不出是 GitHub 仓库：给文件路径，或者 owner/repo',
  LINK: '只能从实例文件或 GitHub 仓库导入：下载链接请先下载成文件，或者填它的 GitHub 仓库（owner/repo）',
})

// 切回旧清单时拿回来的字段：插件清单、DSH 版本与版本类型、来源（上游的哪一版）和离线文件。
// 名字、描述、收养记录这些之后改过的照现在的：切回的是「装什么」，不是整份元数据
const RESTORED_FIELDS = Object.freeze(['base', 'delta', 'updateChannel', 'source', 'files', 'packVersion'])

const BYTES_PER_MB = 1024 * 1024
const megabytes = (bytes) => Math.ceil(bytes / BYTES_PER_MB)

/** 「名字@坐标」拆开：作用域包的名字自己带 @，要从第二个 @ 拆。 */
export function splitPluginSpec(input) {
  const text = String(input ?? '').trim()
  const at = text.indexOf('@', text.startsWith('@') ? 1 : 0)
  return at > 0 ? { name: text.slice(0, at), spec: text.slice(at + 1).trim() } : { name: text, spec: '' }
}

export function presetsEqual(left, right) {
  return JSON.stringify(left) === JSON.stringify(right)
}

/**
 * 双写：启动项上的 version / updateChannel 是环境的副本（环境才是准的）。旧版启动器只认启动项上的
 * 版本，版本不合法会整条丢掉启动项，所以这两个字段必须一直写着、写对。
 */
export function withEnvironmentVersions(presets, envs) {
  return presets.map((preset) => {
    const env = preset.environment ? envs.get(preset.environment) : null
    if (!env) return preset
    const { dshVersion, updateChannel } = effectivePlugins(env)
    const next = { ...preset, version: dshVersion }
    if (updateChannel === DEFAULT_UPDATE_CHANNEL) delete next.updateChannel
    else next.updateChannel = updateChannel
    return next
  })
}

export function createEnvironmentsOrchestrator(deps) {
  const {
    appDir = DEFAULT_APP_DIR,
    getRoot,
    getLang,
    getProfileName,
    getPluginBusy,
    setPluginBusy,
    getSyncRunning,
    maintainingProfiles,
    packInspectCache = new Map(),
    getPackInboxTtl = () => 6 * 60 * 60 * 1000,
    getPackMarketTtl = () => 10 * 60 * 1000,
    getStopTimeoutMs = () => 8000,
    setPackProgressName = () => {},
    emitPackProgress = () => {},
    emitPluginProgress = () => {},
    resetPluginUpdateCache = () => {},
    setLastExportPath = () => {},
    getPluginMarketClient = () => null,
    createWriteQueue,
    withLaunchPresetWrite,
    defaultHome,
    homeDir,
    instanceList,
    launchScope,
    launchIsRemote,
    binPath,
    profileDirOf,
    profileKey,
    packDataDir,
    packDataDirFor,
    profileBootsWeb = () => true,
    nudgeHotReload = () => '',
    loadConfig,
    listedVersions,
    resolvePresetVersion,
    unmatchedInstances,
    assertEntriesApart,
    stopInstancesOrphanedBy,
    waitExit,
    fetchRemote,
    emitState,
    pushLog,
    loadSettings,
    loadSettingsSync,
    saveSettings,
    openPackSource,
    prunePackInbox,
    marketEntries,
    githubJson,
    packAssetOf,
    install,
    runPluginCommand,
    runProfileInstall,
    editProfile,
    withIdleProfile,
    profileBusyReason,
    listProfiles,
    snapshotProfileConfig,
    pickDirectory,
    pickPackFile,
    listPackage = defaultListPackage,
    packDirectory = defaultPackDirectory,
    listPlugins = defaultListPlugins,
    readPluginPackageMeta = defaultReadPluginPackageMeta,
  } = deps

  /**
   * 环境清单放在启动器自己的目录（settings.json 旁边），不放进可改的数据目录：数据目录在设置里
   * 一改，版本跟着搬，环境要是也跟着那个目录走，所有启动项当场就找不到自己的环境了。
   */
  function environmentStore() {
    return new EnvironmentStore(join(appDir, ENVIRONMENT.DIR), { defaultChannel: DEFAULT_UPDATE_CHANNEL, log: pushLog })
  }

  // 环境清单和收养记录（state.json）都是读改写，串成一条队列。和启动项那条队列嵌套时
  // 永远是「启动项在外、环境在内」，两条队列不会互相等。队列里不做联网的事（查 registry
  // 之类）：每次启动、保存启动项都要排这条队，网络一慢全都跟着卡。
  const withEnvironmentWrite = createWriteQueue()

  /** 每个仓库最近的 release，和市场索引同一个缓存时长（设计稿「默认」：检查结果缓存 10 分钟）。 */
  const upstreamReleaseCache = new Map()

  /** profile 目录的 package.json：原文（失败时按字节还原）+ 解析结果；没有或解析不了给 null。 */
  function readProfileManifest(home, profile) {
    const file = join(home, 'profiles', profile, 'package.json')
    try {
      const text = readFileSync(file, 'utf8')
      return { file, text, manifest: JSON.parse(text) }
    } catch {
      return null
    }
  }

  function profileListIn(home, profile) {
    const current = readProfileManifest(home, profile)
    return current ? profilePluginList(current.manifest, dirname(current.file)) : null
  }

  /** 启动器认识的用户目录：默认目录、登记过的、启动项各自的、正在跑的实例的（按路径去重）。 */
  function knownHomes(settings) {
    const homes = []
    for (const home of [defaultHome(), ...safeDshHomes(settings.dshHomes), ...safeLaunchPresets(settings.launchPresets).map((entry) => entry.dshHome), ...instanceList().map((item) => item.home)]) {
      // 远端实例的 home 是 wsl://发行版/路径、ssh://连接/路径 这种合成键，不是本机目录，不扫也不收养
      if (home && !parseWslHomeKey(home) && !parseSshHomeKey(home) && !homes.some((item) => fileManager.samePath(item, home))) homes.push(home)
    }
    return homes
  }

  function scanProfileDirs(homes) {
    return homes.flatMap((home) => initializedProfiles(join(home, 'profiles')).map((profile) => ({ home, profile, list: profileListIn(home, profile) })))
  }

  /** 恢复档（安全启动）摘掉了第三方插件、还没还原：侧车里记着摘了什么，还原时删掉。 */
  function inRecovery(home, profile) {
    return listPatchBackups(join(home, 'profiles', profile)).some((item) => item.dropped?.length)
  }

  /**
   * 目录里的清单和上次写进去的不一样 = 有人在启动器之外改过（dsh 里装 / 删插件、旧版启动器、
   * dsh 命令行、同步引擎拉回来的清单）：把这份差别折算进当时写进去的那个环境，不提示、不丢。
   *
   * 不挂在实例退出事件上，而是在「要用到」的时候收：每次套用环境之前、启动时迁移、环境页取数据时。
   * 这样实例崩掉、启动器被强关、改动发生在启动器之外，都一样收得到；退出时再收一次只是重复。
   * @returns state 是否有变化（调用方负责写回）
   */
  function collectChangesNow(store, state, home, profile) {
    const key = appliedKey(home, profile)
    const record = state.applied[key]
    // 正在换环境的目录（清单已写、依赖在装、记录还没更新）不能收：会把新环境的清单记进旧环境。
    // 安全启动中的目录也不收：恢复档摘掉的第三方插件是临时的，收进去，共用这个环境的其他
    // Profile 下次启动也会跟着丢插件。
    if (!record || maintainingProfiles.has(key) || inRecovery(home, profile)) return false
    const list = profileListIn(home, profile)
    if (!list || samePluginList(record.list, list)) return false
    const env = store.get(record.environment)
    if (!env) {
      delete state.applied[key]
      return true
    }
    // 起不起网页（角色组件）是 Profile 的事，目录里换了不算插件改动
    const folded = foldPluginChanges(env, withoutRoleBundles(record.list), withoutRoleBundles(list))
    if (folded.changed) {
      store.save(folded.env)
      const { added, changed, removed } = folded.diff
      pushLog(`[实例] 配置「${profile}」里的插件改动记进实例「${env.name}」：新增 ${Object.keys(added).length}，换版本 ${Object.keys(changed).length}，删除 ${removed.length}${isFollowing(env) ? '（本地增量）' : ''}`)
    }
    state.applied[key] = { environment: env.id, list }
    return true
  }

  function collectProfileChanges(home, profile) {
    return withEnvironmentWrite(() => {
      const store = environmentStore()
      const state = store.readState()
      if (collectChangesNow(store, state, home, profile)) store.writeState(state)
    })
  }

  /** 所有写过环境的目录各查一次；一个目录读坏了只记日志，不挡其他目录。 */
  function collectAllNow(store) {
    const state = store.readState()
    let changed = false
    for (const key of Object.keys(state.applied)) {
      const [home, profile] = key.split('\0')
      try {
        changed = collectChangesNow(store, state, home, profile) || changed
      } catch (error) {
        pushLog(`[实例] 读取配置「${profile}」的插件改动失败：${errorText(error)}`)
      }
    }
    if (changed) store.writeState(state)
  }

  /** 环境页打开时用：插件页、dsh 里刚装的插件要立刻显示在环境里，不能等到实例停下。 */
  function collectAllProfileChanges() {
    return withEnvironmentWrite(() => collectAllNow(environmentStore()))
  }

  function recordAppliedList(home, profile, environment, list) {
    return withEnvironmentWrite(() => {
      const store = environmentStore()
      const state = store.readState()
      state.applied[appliedKey(home, profile)] = { environment, list: { dependencies: list.dependencies, bundles: list.bundles } }
      store.writeState(state)
    })
  }

  /**
   * 模板 Profile 第一次由 dsh 建出来之后：把建好的清单记成这个环境的起点。之后在 dsh 里装的插件，
   * 下次启动前才折得进这个环境（没有起点就分不清哪些是新装的）。
   */
  function recordBaseline(home, profile, environment) {
    return withEnvironmentWrite(() => {
      const store = environmentStore()
      const state = store.readState()
      const key = appliedKey(home, profile)
      const list = profileListIn(home, profile)
      if (state.applied[key] || !list) return
      state.applied[key] = { environment, list }
      store.writeState(state)
    })
  }

  /**
   * 目录里没有「写过哪个环境」的记录（dsh 命令行新建的、启动器之外拷来的、记录丢了的）却装着
   * 这次要套用的环境里没有的第三方插件：覆盖之前先把它们收进那个环境，不然这些插件哪儿都没有了
   * （设计稿：不提示、不丢）。只把目录里多出来 / 坐标不同的收进去（本地 file: / link: 插件也算），
   * 目录里比环境缺的不动——那份环境可能还给别的目录用着。
   * @returns 收完之后的这份环境，调用方据此算要写进目录的清单（不然会把刚收进去的又覆盖掉）
   */
  function preserveUnrecordedProfile(home, profile, env) {
    return withEnvironmentWrite(() => {
      const store = environmentStore()
      const state = store.readState()
      const key = appliedKey(home, profile)
      const list = profileListIn(home, profile)
      if (state.applied[key] || !list) return env
      const target = effectiveList(env)
      const extra = Object.keys(list.dependencies).filter((name) => !isOfficialPackage(name) && target.dependencies[name] !== list.dependencies[name])
      if (!extra.length) return env
      const extraDeps = Object.fromEntries(extra.map((name) => [name, list.dependencies[name]]))
      const after = {
        dependencies: { ...target.dependencies, ...extraDeps },
        bundles: [...target.bundles, ...list.bundles.filter((name) => extra.includes(name) && !target.bundles.includes(name))],
      }
      const folded = foldPluginChanges(env, withoutRoleBundles(target), withoutRoleBundles(after))
      if (folded.changed) store.save(folded.env)
      pushLog(`[实例] 配置「${profile}」里有不在实例里的插件（${extra.join('、')}），覆盖前已收进实例「${env.name}」`)
      return folded.changed ? folded.env : env
    })
  }

  /**
   * 恢复档还原时把摘掉的插件追加在挂载顺序末尾；目录写着某个环境时，按那时记下的顺序放回去
   * （只调顺序、插件一样，不用重装依赖）。不然下一次收集会把「顺序变了」当成用户在 dsh 里调的。
   */
  function restoreRecordedOrder(home, profile) {
    return withEnvironmentWrite(async () => {
      const record = environmentStore().readState().applied[appliedKey(home, profile)]
      const current = readProfileManifest(home, profile)
      if (!record || !current) return
      const list = profilePluginList(current.manifest, dirname(current.file))
      const sameSet = list.bundles.length === record.list.bundles.length && list.bundles.every((name) => record.list.bundles.includes(name))
      if (!sameSet || samePluginList(list, { ...list, bundles: record.list.bundles })) return
      // 只改挂载顺序，依赖表一个字不动（相对路径的本地坐标原样留着）
      const manifest = structuredClone(current.manifest)
      manifest.dsh.profile.bundles = [...record.list.bundles]
      await writeFile(current.file, `${JSON.stringify(manifest, null, 2)}\n`)
    })
  }

  /** 这个目录上还在停的实例：等它们真退出再动清单和 node_modules（Windows 上文件还被占着）。 */
  async function waitStoppingInstances(home, profile) {
    for (const proc of instanceList().filter((item) => item.profile === profile && fileManager.samePath(item.home, home) && item.status === 'stopping')) {
      if (!(await waitExit(proc.child, getStopTimeoutMs()))) {
        throw new Error(`配置「${profile}」上的 ${proc.version} 正在停止且尚未退出，请稍后再启动`)
      }
    }
  }

  /**
   * 收养没有环境的启动项（以及有清单、还没有环境的 profile 目录）。迁移和保存启动项共用这一份规则，
   * 见 environments.js 的 planAdoption。调用方要在两条写队列里。
   */
  function adoptNow(store, settings, presets, { scanAll = false } = {}) {
    // 全量扫只在启动迁移时做；保存一条启动项只看它自己那个目录
    const homes = scanAll ? knownHomes({ ...settings, launchPresets: presets }) : []
    const profiles = scanAll
      ? scanProfileDirs(homes)
      : presets.map((entry) => ({ home: entry.dshHome || defaultHome(), profile: entry.profile })).map(({ home, profile }) => ({ home, profile, list: profileListIn(home, profile) }))
    const state = store.readState()
    const plan = planAdoption({
      presets,
      profiles,
      environments: store.list(),
      state,
      packs: homes.flatMap((home) => readPackState(packDataDirFor(home)).packs.map((record) => ({ home, profile: record.profile, record }))),
      defaultHome: defaultHome(),
      defaultChannel: DEFAULT_UPDATE_CHANNEL,
    })
    // 一个环境写不进去不挡其他的：启动项先不挂那个环境，下次启动逐项发现时再收养。
    for (const env of plan.environments) {
      try {
        store.save(env)
      } catch (error) {
        pushLog(`[实例] 保存实例「${env.name}」失败：${errorText(error)}`)
      }
    }
    store.writeState(plan.state)
    for (const line of plan.log) pushLog(`[实例] ${line}`)
    const envs = new Map(store.list().map((env) => [env.id, env]))
    const bound = plan.presets.map((entry) => {
      if (!entry.environment || envs.has(entry.environment)) return entry
      const { environment, ...rest } = entry
      return rest
    })
    return withEnvironmentVersions(bound, envs)
  }

  /**
   * 启动时的旧数据迁移：在管理页开始服务、自动启动项开跑之前做。只读清单、不装东西、不联网，
   * 所以不拖慢启动。逐项发现逐项收养，重跑结果不变；失败的项写日志，下次启动再试。
   */
  async function migrateLegacyData() {
    await withLaunchPresetWrite(() => withEnvironmentWrite(async () => {
      const store = environmentStore()
      const settings = await loadSettings()
      const presets = safeLaunchPresets(settings.launchPresets)
      // 先收在启动器之外发生的插件改动（旧版启动器、dsh 命令行、同步），再收养。
      collectAllNow(store)
      const next = adoptNow(store, settings, presets, { scanAll: true })
      if (presetsEqual(next, presets)) return
      if (await backupSettingsOnce(ENVIRONMENT.SETTINGS_BACKUP_SUFFIX)) pushLog(`[实例] 迁移前已备份 settings.json（${ENVIRONMENT.SETTINGS_BACKUP_SUFFIX}）`)
      await saveSettings({ launchPresets: next })
    }))
  }

  /**
   * 模板 profile 第一次启动前还没有目录：先用 dsh 自己的命令按模板建好，这次启动就能把实例的插件装进去。
   * 以前交给 dsh 启动时去建，第一次起来只有模板自带的插件，要到第二次启动才套上实例，看着像实例没生效。
   * 用 `dsh plugin version-exemptions`：dsh 的插件命令见到没初始化的 profile 会先按模板初始化（和启动时
   * loadProfile 用的是同一个 initProfile、同一份模板），这条只读豁免表、不起 pnpm，是最轻的一条。
   * 只认模板名：自定义名没有 package.json 时 dsh 拒绝启动，插件命令却会按默认模板建一个，等于替用户新建了配置。
   * @returns {Promise<boolean>} 目录建好了返回 true
   */
  async function initTemplateProfile(version, profile) {
    if (!TEMPLATE_PROFILES.includes(profile) || !existsSync(binPath(version))) return false
    pushLog(`[实例] 配置「${profile}」还没初始化，先按模板建好，这次启动就套用实例`)
    // 老版本 dsh 没有这条命令会当成 pnpm 命令报错；目录建没建好以读到的清单为准，建不好调用方退回老路
    await runPluginCommand(version, ['version-exemptions'], 'dsh plugin version-exemptions', { profile })
      .catch((error) => pushLog(`[实例] 按模板初始化配置「${profile}」失败：${errorText(error)}`))
    return Boolean(readProfileManifest(homeDir(), profile))
  }

  /**
   * 启动项启动前把它的环境写进 profile 目录：清单一样就直接起，不一样才重写并装一次依赖。
   * 装失败按字节还原清单和锁文件、再把依赖装回去——只还原清单的话，清单换回来了、node_modules
   * 还是半截，dsh 照样起来但插件全没加载，用户看不出原因（第 0 步验证里见过）。
   * @returns {{baseline: string} | undefined} 目录没能提前建好时返回环境 id：启动成功后要记下起点
   */
  async function applyLaunchEnvironment(version, profile) {
    const launchId = launchScope.getStore()?.launchId
    // 远端启动项的 profile 在 WSL / SSH 主机上，本机写不进去；保存时也不给它们挂环境
    if (!launchId || launchIsRemote()) return undefined
    const preset = safeLaunchPresets(loadSettingsSync().launchPresets).find((item) => item.id === launchId)
    if (!preset?.environment || preset.profile !== profile) return undefined
    const home = homeDir()
    if (!readProfileManifest(home, profile) && !(await initTemplateProfile(version, profile))) {
      // 提前建不了（版本没装、不是模板名、dsh 命令失败）：让 dsh 启动时按模板建好，起来以后把建好的清单记成起点。
      pushLog(`[实例] 配置「${profile}」还没初始化，这次先由 dsh 按模板建好，下次启动再套用实例`)
      return { baseline: preset.environment }
    }
    if (inRecovery(home, profile)) {
      // 安全启动就是为了摘掉第三方插件把 dsh 救起来，这时再把环境写回去等于白救
      pushLog(`[实例] 配置「${profile}」处在安全启动状态，这次不套用实例；还原补丁层后恢复`)
      return undefined
    }
    await waitStoppingInstances(home, profile)
    await collectProfileChanges(home, profile)
    const storedEnv = environmentStore().get(preset.environment)
    if (!storedEnv) throw new Error(`启动项「${preset.name}」用的实例已不存在，请编辑启动项重新选择实例`)
    // 没收进环境的插件可能刚被折进去，后面算目标清单要用收完后的那份
    const env = await preserveUnrecordedProfile(home, profile, storedEnv)
    const current = readProfileManifest(home, profile)
    const list = profilePluginList(current.manifest, dirname(current.file))
    const target = listForProfile(effectiveList(env), list)
    const same = samePluginList(list, target)
    // 还在停的上面已经等它们退出了；剩下的才是真在用这个目录的
    const sharing = instanceList().filter((proc) => proc.profile === profile && fileManager.samePath(proc.home, home) && proc.status !== 'stopping')
    if (sharing.length && !same) {
      throw new Error(`配置「${profile}」正在被插件清单不同的实例使用（${sharing.map((proc) => proc.version).join('、')}）。同一个配置同时只能跑插件清单相同的实例：先停掉它，或给这个启动项换一个配置`)
    }
    if (same) {
      // 已经有实例在这个目录上跑：目录继续记在它那个环境名下，之后在 dsh 里装的插件才不会记错环境
      if (!sharing.length) await recordAppliedList(home, profile, env.id, list)
      return undefined
    }
    // 版本没装时不装依赖：dsh plugin 命令要用这个版本跑，下面 startNow 会报「未安装」。
    if (!existsSync(binPath(version))) return undefined
    const key = profileKey(profile)
    if (getPluginBusy() || getSyncRunning() || maintainingProfiles.has(key)) throw new Error('正在修改插件，等操作结束再启动')
    // 「回到这次启动前」的快照要拍换环境之前的样子（startWithRepair 里那次拍的已经是换过的了）
    await snapshotProfileConfig(profile).catch((error) => pushLog(`[备份] 配置 ${profile} 快照失败：${errorText(error)}`))
    pushLog(`[实例] 把实例「${env.name}」的插件清单写进配置「${profile}」，安装依赖…`)
    setPluginBusy(true)
    maintainingProfiles.add(key)
    try {
      await withProfileLock(profileDirOf(profile), async () => {
        const lockFile = join(dirname(current.file), 'pnpm-lock.yaml')
        const lockText = existsSync(lockFile) ? readFileSync(lockFile) : null
        await writeFile(current.file, `${JSON.stringify(withPluginList(current.manifest, target), null, 2)}\n`)
        try {
          await runProfileInstall(version, { profile })
        } catch (error) {
          await writeFile(current.file, current.text)
          if (lockText) await writeFile(lockFile, lockText)
          else await rm(lockFile, { force: true })
          const restored = await runProfileInstall(version, { profile }).then(() => true, () => false)
          throw new Error(`套用实例「${env.name}」失败，已恢复配置「${profile}」原来的插件清单${restored ? '' : '（依赖没能装回原样，可能要在插件页重新安装依赖）'}：${errorText(error)}`)
        }
      })
      // 记录要在清掉「正在改」标记之前写好：排在后面的收集看到的必须是新记录，不然会把新环境的
      // 清单当成旧环境的改动折进去
      await recordAppliedList(home, profile, env.id, target)
    } finally {
      setPluginBusy(false)
      maintainingProfiles.delete(key)
      emitPluginProgress(null)
    }
    resetPluginUpdateCache()
    pushLog(`[实例] 配置「${profile}」已换成实例「${env.name}」的插件清单`)
    return undefined
  }

  /** 这个环境现在写在哪个 profile 目录里：导出时从那儿读实测版本和锁文件。优先清单和环境一致的那个。 */
  function referenceProfile(store, env, state = store.readState()) {
    const list = effectivePlugins(env)
    const records = Object.entries(state.applied).filter(([, record]) => record.environment === env.id)
    const [key] = records.find(([, record]) => samePluginList(record.list, list)) || records[0] || []
    if (!key) return null
    const [home, profile] = key.split('\0')
    return { home, profile, dir: join(home, 'profiles', profile) }
  }

  /** 实例显示名/实例 id 推出来的可用配置名（只给没有真实参考配置的新建/复制实例当界面提示，不替代 targetProfile）。 */
  function environmentProfileHintName(env) {
    for (const candidate of [env.name, String(env.id || '').slice(0, 32)]) {
      try { return safeProfile(candidate) } catch { /* 实例名可以带中文/空格，不能当 profile 名就跳过。 */ }
    }
    return ''
  }

  /**
   * 计算实例关联的本地参考配置（优先已写入的参考目录，其次绑定它的本机启动项，最后回退默认 web）。
   * known=false 表示 targetProfile 只是兼容旧行为的默认值（web），不是实例真正绑定/用过的配置；
   * 界面编辑启动项时改用 profileHint（实例名/实例 id），避免把新建或复制实例的 new/old 显示成 web。
   */
  function environmentTargetProfile(store, env, presets = safeLaunchPresets(loadSettingsSync().launchPresets), state = undefined) {
    const ref = referenceProfile(store, env, state)
    if (ref) return { home: ref.home, profile: ref.profile, dir: ref.dir, known: true }
    const firstPreset = presets.find((entry) => entry.environment === env.id && !ENVIRONMENT.REMOTE_BACKENDS.includes(entry.backend))
    const home = firstPreset?.dshHome || defaultHome()
    const profile = firstPreset?.profile || 'web'
    // 旧数据里换环境/复制后可能把启动项 profile 残留成 web；实例名本身是合法配置名时视为未绑定，交给 profileHint 纠正。
    const staleWeb = firstPreset?.profile === 'web' && !env.source && !(env.adoptedFrom || []).length && env.name !== 'web' && Boolean(environmentProfileHintName(env))
    return { home, profile, dir: join(home, 'profiles', safeProfile(profile)), known: Boolean(firstPreset) && !staleWeb }
  }

  /** 随安装包发的环境配方：packs/ 下每个带 manifest.json 的目录（设计稿：两份内置配方变成内置环境）。 */
  function builtinRecipes() {
    const root = join(getRoot(), 'packs')
    const lang = getLang()
    let names = []
    try {
      names = readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort()
    } catch {
      return []
    }
    return names.flatMap((name) => {
      try {
        const manifest = JSON.parse(readFileSync(join(root, name, ENVIRONMENT_PACK.MANIFEST_FILE), 'utf8'))
        return [{
          path: join(root, name),
          name: String(manifest.name || name),
          displayName: localized(manifest.displayName, lang) || String(manifest.name || name),
          version: String(manifest.version || ''),
          description: localized(manifest.description, lang),
        }]
      } catch {
        return [] // 不是配方目录
      }
    })
  }

  /** 列表和保存响应共用一份视图结构，不能把磁盘上的 delta 当成页面上的差异摘要。 */
  function environmentView(env, viewContext) {
    const {
      store,
      state,
      lang,
      presets,
      cachedMarketIcons,
      includeIcons = true,
      profilePluginsCache = new Map(),
    } = viewContext
    const list = effectivePlugins(env)
    const following = isFollowing(env)
    const local = new Set([...Object.keys(env.delta.dependencies), ...env.delta.bundlesAdded])
    const usedPresets = presets.filter((entry) => entry.environment === env.id)
    const target = environmentTargetProfile(store, env, presets, state)
    const profileHint = target.known ? target.profile : (environmentProfileHintName(env) || target.profile)
    let refPluginMap = profilePluginsCache.get(target.dir)
    if (!refPluginMap) {
      const refPlugins = existsSync(join(target.dir, 'package.json'))
        ? listPlugins(target.dir, { lang, includeIcons }).plugins
        : []
      refPluginMap = new Map(refPlugins.map((item) => [item.name, item]))
      profilePluginsCache.set(target.dir, refPluginMap)
    }
    return {
      id: env.id,
      name: env.name,
      description: env.description || '',
      packVersion: env.packVersion || '',
      dshVersion: list.dshVersion,
      updateChannel: list.updateChannel,
      following,
      source: env.source,
      plugins: Object.entries(list.dependencies).map(([name, spec]) => {
        const official = isOfficialPackage(name)
        const localParsed = localSpecPath(spec)
        const localSpec = localParsed !== null
        const localDirPath = localSpec ? (isAbsolute(localParsed.path) ? localParsed.path : resolve(target.dir, localParsed.path)) : ''
        const refItem = refPluginMap.get(name)
        const refMeta = refItem && (refItem.description || refItem.title || (includeIcons && refItem.icon)) ? refItem : null
        const directMeta = localSpec
          ? readPluginPackageMeta(localDirPath, lang, { includeIcons })
          : (!refMeta ? readPluginPackageMeta(join(target.dir, 'node_modules', name), lang, { includeIcons }) : {})
        const pkgMeta = {
          title: refMeta?.title || directMeta.title || '',
          description: refMeta?.description || directMeta.description || '',
          icon: includeIcons ? (refMeta?.icon || directMeta.icon || '') : '',
        }
        const icon = includeIcons ? (pkgMeta.icon || cachedMarketIcons[name] || '') : ''
        const enabled = official ? true
          : refItem ? (refItem.toggleable ? refItem.enabled : list.bundles.includes(name))
          : list.bundles.includes(name)
        return {
          name, spec,
          ...(pkgMeta.title ? { title: pkgMeta.title } : {}),
          ...(pkgMeta.description ? { description: pkgMeta.description } : {}),
          ...(icon ? { icon } : {}),
          bundle: list.bundles.includes(name),
          enabled,
          official,
          local: localSpec,
          ...pluginVersionInfo(target, name, spec),
          offline: Boolean(env.files[name]),
          origin: local.has(name) ? ENVIRONMENT.PLUGIN_ORIGIN.LOCAL : ENVIRONMENT.PLUGIN_ORIGIN.UPSTREAM,
        }
      }),
      bundles: list.bundles,
      delta: following ? {
        dshVersion: env.delta.dshVersion,
        added: Object.keys(env.delta.dependencies).filter((name) => !Object.hasOwn(env.base.dependencies, name)),
        changed: Object.keys(env.delta.dependencies).filter((name) => Object.hasOwn(env.base.dependencies, name)),
        removed: env.delta.removed,
      } : null,
      usedBy: usedPresets.map((entry) => ({ id: entry.id, name: entry.name })),
      targetProfile: target.profile,
      // 没有真实参考配置（新建/复制/改过名的实例）给界面一个可用且不叫 web 的配置名提示：new/old 等实例名优先，
      // 中文名退回实例 id。启动项编辑/显示用它，绝不改写为了让旧逻辑读 web 的 targetProfile。
      profileHint,
      targetProfileKnown: target.known,
      targetHome: target.home,
      // 更新前存下的旧清单（新到旧），环境页「切回之前的版本」用
      history: store.history(env.id),
      applied: Object.entries(state.applied).filter(([, record]) => record.environment === env.id).map(([key]) => {
        const [home, profile] = key.split('\0')
        return { home, profile }
      }),
      // 现在就有正在跑的实例在用这个环境：页面据此说清改动会不会立刻生效
      running: runningInstancesForEnvironment(env, state, presets).map((item) => ({
        home: item.home, profile: item.profile, version: item.version,
        hotReload: item.hotReload, ...(item.reason ? { reason: item.reason } : {}),
      })),
    }
  }

  function environmentViewContext(store, { includeIcons = true } = {}) {
    const state = store.readState()
    const stored = loadSettingsSync()
    const lang = stored.lang === 'en' ? 'en' : 'zh'
    const presets = safeLaunchPresets(stored.launchPresets)
    const marketSources = safePluginMarketSources(stored.pluginMarketSources)
    const cachedMarketIcons = includeIcons ? (getPluginMarketClient()?.cachedIcons?.(marketSources) || {}) : {}
    const profilePluginsCache = new Map()
    return { store, state, lang, presets, cachedMarketIcons, includeIcons, profilePluginsCache }
  }

  /** 环境页的数据：生效的插件清单 + 哪些启动项在用 + 当前写在哪些 profile 目录里。 */
  async function environmentsPayload({ includeIcons = true } = {}) {
    await collectAllProfileChanges().catch((error) => pushLog(`[实例] 收集插件改动失败：${errorText(error)}`))
    const store = environmentStore()
    const environments = store.list()
    const viewContext = environmentViewContext(store, { includeIcons })
    return {
      environments: environments.map((env) => environmentView(env, viewContext)),
      // 页面输入框的上限跟着服务端的校验走，不在页面里另写一份
      limits: { nameMax: ENVIRONMENT.NAME_MAX },
      // 导出框不填版本号时服务端用的那个（页面拿它当占位提示）
      defaults: { packVersion: ENVIRONMENT_PACK.DEFAULT_PACK_VERSION },
      // 随安装包发的配方：环境页上列成内置环境的卡片，导入一次就是一个普通环境
      builtin: builtinRecipes().map((recipe) => ({
        name: recipe.name,
        displayName: recipe.displayName,
        description: recipe.description,
        version: recipe.version,
        imported: environments.some((env) => env.source?.kind === ENVIRONMENT.SOURCE_KIND.BUILTIN && env.source.packId === recipe.name),
      })),
    }
  }

  function requireEnvironment(store, id) {
    const env = store.get(safeEnvironmentId(id))
    if (!env) throw new Error('这个实例已不存在，请刷新后重试')
    return env
  }

  // ---- 实例页装 / 卸 / 升插件时，立刻应用到正在运行的实例 ----
  //
  // dsh 0.3 的 HMR 会盯着 profile 的 package.json 和 --patch 叠层：package.json 里的
  // dsh.profile.bundles 变了（装 / 卸 / 调序），它重新组合并带上新插件；只是依赖换了版本、
  // bundles 没变时它不重算，所以要另外动一下 DSH-X 自己传进去的 --patch 叠层（见 server.js 的
  // nudgeDshHotReload）。旧内核没有 dsh-hmr（或不是起网页的 profile）热加载无从谈起：环境照样
  // 保存，只把「需要重启」如实告诉页面，下次用它启动时套用。

  /** 依赖表比较：顺序无关。 */
  function sameDependencies(left = {}, right = {}) {
    const names = Object.keys(left)
    if (names.length !== Object.keys(right).length) return false
    return names.every((name) => Object.hasOwn(right, name) && left[name] === right[name])
  }

  /** 这个已安装的 dsh 版本有没有带热重载（dsh-hmr + base 组合包里的 hmr 行）。 */
  function versionSupportsHotReload(version) {
    try {
      // binPath = <…>/node_modules/@deepseek-ai/dsh/lib/bin.js：上一层 lib，再上一层才是包根
      const dshPackage = resolve(dirname(binPath(version)), '..')
      const siblings = dirname(dshPackage)
      if (!existsSync(join(siblings, 'dsh-hmr', 'package.json'))) return false
      const basePatch = join(siblings, 'dsh-base', 'cordis.patch.yml')
      if (!existsSync(basePatch)) return false
      return /^\s*-\s*id:\s*hmr\s*$/m.test(readFileSync(basePatch, 'utf8'))
    } catch {
      return false
    }
  }

  /** 运行中的实例能不能靠 HMR 自己加载改动；不能时 reason 说明为什么，页面据此提示需要重启。 */
  function hotReloadCapability(home, profile, version) {
    let bootsWeb = false
    try { bootsWeb = Boolean(profileBootsWeb(home, profile)) } catch { bootsWeb = false }
    if (!bootsWeb) return { ok: false, reason: 'profile-not-web' }
    if (!versionSupportsHotReload(version)) return { ok: false, reason: 'no-hmr' }
    return { ok: true, reason: '' }
  }

  /**
   * 这个环境现在落在哪些正在运行的本机实例上。两条线索都要看：
   * - state.applied：目录里写着它是哪个环境的（正常启动都会记）；
   * - 启动项绑定：插件列表相同、只是 DSH 版本不同的另一个环境后启动时，目录不会改记成它，
   *   但用它的启动项确实正在跑，改它的插件也该跟着让那个进程热加载。
   * 同一个目录同时有几个版本在跑时，优先挑能热加载的那个（插件命令只需要一个版本就能改目录）。
   */
  function runningInstancesForEnvironment(env, state, presets) {
    const live = instanceList().filter((proc) => proc && !proc.backend && proc.status === 'running')
    const found = new Map()
    for (const proc of live) {
      const key = appliedKey(proc.home, proc.profile)
      const record = state.applied?.[key]
      const bound = presets.some((entry) => entry.environment === env.id
        && entry.backend !== 'wsl' && entry.backend !== 'ssh'
        && entry.profile === proc.profile
        && fileManager.samePath(entry.dshHome || defaultHome(), proc.home))
      if (record?.environment !== env.id && !bound) continue
      const capability = hotReloadCapability(proc.home, proc.profile, proc.version)
      const candidate = {
        home: proc.home,
        profile: proc.profile,
        version: proc.version,
        hotReload: capability.ok,
        reason: capability.reason,
      }
      const current = found.get(key)
      if (!current || (candidate.hotReload && !current.hotReload)) found.set(key, candidate)
    }
    return [...found.values()]
  }

  /**
   * 清单里的依赖换成目录里实际装着的版本（只换原本写着精确版本、且 node_modules 里读得到版本的项）：
   * 环境清单被写成了新版、包还是旧的时，靠它发现「说好的版本其实没装上」。
   */
  function withInstalledDeps(list, dir) {
    const installed = new Map(listPlugins(dir, { includeIcons: false }).plugins.map((item) => [item.name, item.version]))
    const dependencies = Object.fromEntries(Object.entries(list.dependencies).map(([name, spec]) => {
      const version = installed.get(name)
      return [name, isExactVersion(spec) && version && isExactVersion(version) ? version : spec]
    }))
    return { ...list, dependencies }
  }

  /**
   * 把 afterEnv 对应的插件清单写进一个 profile 目录（正在跑的按热加载写，停了的一样写盘安装）。
   * 顺序是踩过坑的：
   * 1. 要卸的挂载先去掉：HMR 一看到 bundles 少了行就停掉、卸载这些插件；
   * 2. 依赖先按新清单写、挂载暂时还是旧列表（去掉要卸的）：HMR 只认 bundles 变化，
   *    不会在包还没装好时尝试加载新插件；这时跑一次 dsh plugin install；
   * 3. 最后才把要新增 / 调序的挂载写进去，让 HMR 在依赖已就位后重新组合；
   * 4. 挂载表没变（只是换了版本 / 改了依赖坐标）HMR 不会重算，再戳一下 DSH-X 的 --patch 叠层。
   * 任一步失败都按原字节还原清单与锁文件并装回原依赖，运行中的实例最多经历一次回弹。
   * hotReload：false 表示目录对应的实例没在跑（给停着的目录装新版本），写完不戳全局的叠层标记；
   * verifyInstalled：按 node_modules 里实际装着的版本算「写之前是什么版本」，清单超前于磁盘时也重新装一遍。
   * @returns 记录（含 targetList 和还原所需信息）；record.applied 表示真实写过目录
   */
  async function applyEnvironmentToTarget(target, afterEnv, { hotReload = true, verifyInstalled = false } = {}) {
    return launchScope.run({ home: target.home }, async () => {
      const dir = profileDirOf(target.profile)
      const manifestPath = join(dir, 'package.json')
      const lockPath = join(dir, 'pnpm-lock.yaml')
      const originalText = readFileSync(manifestPath, 'utf8')
      const originalManifest = JSON.parse(originalText)
      const lockText = existsSync(lockPath) ? readFileSync(lockPath) : null
      const currentList = profilePluginList(originalManifest, dir)
      // verifyInstalled：清单本身写着目标版本、node_modules 里却是旧版本时也要重新装一遍
      const fromList = verifyInstalled ? withInstalledDeps(currentList, dir) : currentList
      const targetList = listForProfile(effectiveList(afterEnv), fromList)
      const record = {
        home: target.home,
        profile: target.profile,
        version: target.version,
        manifestPath,
        lockPath,
        originalText,
        lockText,
        fromList,
        targetList,
        applied: false,
      }
      if (samePluginList(fromList, targetList)) return record
      await withProfileLock(dir, async () => {
        const manifest = originalManifest
        const write = (list) => writeFile(manifestPath, `${JSON.stringify(withPluginList(manifest, list), null, 2)}\n`)
        const removed = fromList.bundles.filter((name) => !targetList.bundles.includes(name))
        const workingBundles = fromList.bundles.filter((name) => !removed.includes(name))
        const depsChanged = !sameDependencies(fromList.dependencies, targetList.dependencies)
        const bundlesChanged = JSON.stringify(fromList.bundles) !== JSON.stringify(targetList.bundles)
        let steps = 0
        try {
          if (removed.length) {
            await write({ dependencies: fromList.dependencies, bundles: workingBundles })
            steps += 1
          }
          if (depsChanged) {
            await write({ dependencies: targetList.dependencies, bundles: workingBundles })
            steps += 1
          }
          if (depsChanged) await runProfileInstall(target.version, { profile: target.profile })
          if (steps === 0 || JSON.stringify(workingBundles) !== JSON.stringify(targetList.bundles)) {
            await write(targetList)
            steps += 1
          }
          // 挂载表没变，HMR 看 package.json 不会重算；换过一次依赖就得让它重新组合才能替换已加载模块。
          // nudgeHotReload 动的是全局共享的叠层标记，给停着的目录装依赖不能惊动别的正在跑的实例。
          if (hotReload && !bundlesChanged) await nudgeHotReload({ home: target.home, profile: target.profile })
          record.applied = true
        } catch (error) {
          try {
            await writeFile(manifestPath, originalText)
            if (lockText === null) await rm(lockPath, { force: true })
            else await writeFile(lockPath, lockText)
            // 目录已经被改过，就得把 node_modules 也装回原来的版本；装不回去也只记日志，别盖住原始错误。
            if (steps > 0) {
              await runProfileInstall(target.version, { profile: target.profile })
                .catch((rollbackError) => pushLog(`[实例] 配置「${target.profile}」热加载失败后恢复依赖失败：${errorText(rollbackError)}`))
            }
          } catch (rollbackError) {
            pushLog(`[实例] 配置「${target.profile}」热加载失败后还原清单失败：${errorText(rollbackError)}`)
          }
          throw error
        }
      })
      return record
    })
  }

  /** 把已经热改过的目录还原成动手前的样子（后面的目录失败或环境没存成时用）。 */
  async function rollbackLiveTarget(record) {
    if (!record.applied) return
    await launchScope.run({ home: record.home }, async () => {
      await withProfileLock(dirname(record.manifestPath), async () => {
        await writeFile(record.manifestPath, record.originalText)
        if (record.lockText === null) await rm(record.lockPath, { force: true })
        else await writeFile(record.lockPath, record.lockText)
        try {
          await runProfileInstall(record.version, { profile: record.profile })
          record.applied = false
        } catch (error) {
          pushLog(`[实例] 配置「${record.profile}」回滚依赖失败：${errorText(error)}`)
        }
      })
    })
  }

  /**
   * 这个环境已经落地的本机目录：state.applied 里记在它名下的，加上绑定它的本机启动项。
   * 只读本地清单与设置，不联网、不碰进程。
   */
  function boundLocalTargets(env, state, presets) {
    const found = new Map()
    const add = (home, profile) => {
      const key = appliedKey(home, profile)
      if (!home || !profile || !key || found.has(key)) return
      found.set(key, { home, profile })
    }
    for (const key of Object.keys(state.applied || {})) {
      if (state.applied[key]?.environment !== env.id) continue
      const [home, profile] = key.split('\0')
      add(home, profile)
    }
    for (const entry of presets) {
      if (entry.environment !== env.id || ENVIRONMENT.REMOTE_BACKENDS.includes(entry.backend)) continue
      add(entry.dshHome || defaultHome(), entry.profile)
    }
    return [...found.values()]
  }

  /**
   * 环境插件清单变了：找相关实例，正在跑且能热加载的当场写盘并触发热加载；跑着但不能热加载的记进
   * restartRequired（环境照常保存，下次启动生效）。任何一步失败都回滚已经动过的目录并抛错，
   * 调用方因此不会保存环境——失败时环境和运行中的实例都保持原样。
   * installIdle：把新清单也装进「停着的、已经初始化的」绑定目录。写插件版本（升级 / 指定版本）传它——
   * 只写清单不装依赖等于假装升过级（界面显示新版本、磁盘还是旧的，重启也不会补装）；
   * 装 / 卸 / 启停仍按原设计下次启动生效。
   */
  async function applyEnvironmentChangeToRunning(store, beforeEnv, afterEnv, { installIdle = false } = {}) {
    const result = { applied: [], restartRequired: [], records: [], installedIdle: 0 }
    if (!installIdle && samePluginList(effectiveList(beforeEnv), effectiveList(afterEnv))) return result
    const state = store.readState()
    const presets = safeLaunchPresets(loadSettingsSync().launchPresets)
    const targets = runningInstancesForEnvironment(beforeEnv, state, presets)
    const hot = []
    for (const target of targets) {
      if (target.hotReload) hot.push(target)
      else result.restartRequired.push({ ...target, reason: target.reason || 'no-hmr' })
    }
    // 正在跑的目录按上面那条路处理（含不支持热加载、只记 restartRequired 的），别再动一次；
    // 没有 package.json 的未初始化目录也不硬建，留给启动时按模板初始化。
    const running = new Set(instanceList().filter((proc) => proc && !proc.backend && proc.status !== 'stopped')
      .map((proc) => appliedKey(proc.home, proc.profile)))
    const idle = !installIdle ? [] : boundLocalTargets(beforeEnv, state, presets).filter((target) => {
      const key = appliedKey(target.home, target.profile)
      return !running.has(key) && !targets.some((item) => appliedKey(item.home, item.profile) === key)
        && existsSync(join(target.home, 'profiles', target.profile, 'package.json'))
    })
    if (!hot.length && !idle.length) return result
    const keys = [...hot, ...idle].map((target) => appliedKey(target.home, target.profile))
    if (getPluginBusy() || getSyncRunning() || keys.some((key) => maintainingProfiles.has(key))) {
      throw new Error('正在修改插件，等操作结束再试')
    }
    setPluginBusy(true)
    const added = []
    for (const key of keys) {
      if (!maintainingProfiles.has(key)) { maintainingProfiles.add(key); added.push(key) }
    }
    const done = []
    try {
      for (const target of hot) {
        const record = await applyEnvironmentToTarget(target, afterEnv, { verifyInstalled: installIdle })
        done.push(record)
        result.records.push(record)
        if (record.applied) result.applied.push({ home: target.home, profile: target.profile, version: target.version })
      }
      if (idle.length) {
        const config = await loadConfig()
        const list = effectiveList(afterEnv)
        for (const target of idle) {
          const preset = presets.find((entry) => entry.environment === beforeEnv.id && entry.profile === target.profile
            && !ENVIRONMENT.REMOTE_BACKENDS.includes(entry.backend)
            && fileManager.samePath(entry.dshHome || defaultHome(), target.home))
          const version = resolvePresetVersion(preset || { version: list.dshVersion, updateChannel: list.updateChannel, profile: target.profile }, target.home, config)
          // 本机没有这个 DSH 版本就装不了依赖：环境照存，下次（会先下载版本的）启动时套用
          if (!version || !existsSync(binPath(version))) continue
          const record = await applyEnvironmentToTarget({ ...target, version }, afterEnv, { hotReload: false, verifyInstalled: true })
          done.push(record)
          // 进 records 让外层把目录记进 state.applied；不进 applied，免得被当成「已热加载到运行中的实例」
          result.records.push(record)
          if (record.applied) result.installedIdle += 1
        }
      }
    } catch (error) {
      for (const record of [...done].reverse()) {
        await rollbackLiveTarget(record).catch((rollbackError) => pushLog(`[实例] 配置「${record.profile}」回滚失败：${errorText(rollbackError)}`))
      }
      result.records.length = 0
      result.applied.length = 0
      result.installedIdle = 0
      throw error
    } finally {
      setPluginBusy(false)
      for (const key of added) maintainingProfiles.delete(key)
    }
    return result
  }

  /**
   * 保存环境插件改动并把它应用到运行中的实例；任一步失败都回滚目录且不写环境。
   * 成功后把「目录里现在装的是这份环境清单」记进 state.applied，下一次收集改动时
   * 不会把刚热加载进去的插件又当成在 dsh 里手工装的改动重复并进环境。
   */
  async function commitEnvironmentPluginChange(store, beforeEnv, afterEnv, options = undefined) {
    const outcome = await applyEnvironmentChangeToRunning(store, beforeEnv, afterEnv, options)
    let saved
    try {
      saved = store.save(afterEnv)
      if (outcome.records.length) {
        const state = store.readState()
        for (const record of outcome.records) {
          state.applied[appliedKey(record.home, record.profile)] = { environment: saved.id, list: record.targetList }
        }
        store.writeState(state)
      }
    } catch (error) {
      for (const record of [...outcome.records].reverse()) {
        await rollbackLiveTarget(record).catch((rollbackError) => pushLog(`[实例] 配置「${record.profile}」回滚失败：${errorText(rollbackError)}`))
      }
      throw error
    }
    return { environment: saved, live: publicLiveOutcome(outcome), records: outcome.records, installedIdle: outcome.installedIdle }
  }

  function publicLiveOutcome(outcome) {
    return {
      applied: outcome.applied.map((item) => ({ home: item.home, profile: item.profile, version: item.version })),
      restartRequired: outcome.restartRequired.map((item) => ({
        home: item.home, profile: item.profile, version: item.version, reason: item.reason,
      })),
    }
  }

  /** 日志尾巴：写清楚这次改动是热加载了、要重启还是留到下次启动。 */
  function liveOutcomeSuffix(live, idleText) {
    if (live.applied.length && live.restartRequired.length) return '（已热加载到部分运行中的实例，其余需重启后生效）'
    if (live.applied.length) return '（已热加载到运行中的实例）'
    if (live.restartRequired.length) return '（运行中的实例需重启后生效）'
    return idleText
  }

  /**
   * 环境改了版本：所有用它的启动项跟着改副本（双写，见 withEnvironmentVersions）。
   * 先写启动项、成功了调用方再存环境：会让两条启动项撞到同一个实例时整个改动不生效。
   * @throws 改完会有启动项撞上时
   */
  async function syncPresetVersions(store, changed) {
    const envs = new Map(store.list().map((env) => [env.id, env]))
    envs.set(changed.id, changed)
    const config = await loadConfig()
    const orphansBefore = new Set(unmatchedInstances())
    await saveSettings((current) => {
      const presets = safeLaunchPresets(current.launchPresets)
      const next = withEnvironmentVersions(presets, envs)
      assertEntriesApart(presets, next, config)
      return presetsEqual(next, presets) ? {} : { launchPresets: next }
    })
    // 实例页换版本走的是这条，和编辑弹窗一样要把旧版本那份停掉（见 stopInstancesOrphanedBy）
    await stopInstancesOrphanedBy(orphansBefore)
  }

  /**
   * 复制一个环境：离线文件也拷一份到副本自己的 files/，坐标跟着换过去——不然删掉原环境，
   * 副本里指着原目录的离线插件就装不上了。
   */
  function duplicateWithFiles(store, source, { id, name }) {
    const copy = duplicateEnvironment(source, { id, name })
    const from = store.filesDir(source.id)
    if (!existsSync(from)) return copy
    const to = store.filesDir(id)
    cpSync(from, to, { recursive: true })
    return withMovedFiles(copy, from, to)
  }

  /** 新建：空环境（只有官方组件，跟新建 Profile 用同一份默认挂载）或复制已有环境。 */
  function createEnvironmentNow(body) {
    return withEnvironmentWrite(async () => {
      const store = environmentStore()
      const name = safeEnvironmentName(body.name)
      const taken = new Set(store.list().map((env) => env.id))
      const id = newEnvironmentId(name, taken)
      const env = body.from
        ? duplicateWithFiles(store, requireEnvironment(store, body.from), { id, name })
        : createEnvironment({
          id, name,
          dshVersion: body.dshVersion ?? ENVIRONMENT.AUTO_VERSION,
          updateChannel: body.updateChannel ? safeUpdateChannel(body.updateChannel) : DEFAULT_UPDATE_CHANNEL,
          list: { dependencies: {}, bundles: [...PROFILE_SKELETON_BUNDLES] },
          defaultChannel: DEFAULT_UPDATE_CHANNEL,
        })
      const saved = store.save(env)
      pushLog(`[实例] 已创建实例「${saved.name}」`)
      return { ok: true, environment: saved }
    })
  }

  /** 改名字 / DSH 版本；版本变了要同步所有启动项上的副本（说明和版本号在导出时填，见 exportEnvironmentNow）。 */
  function updateEnvironmentNow(body) {
    return withLaunchPresetWrite(() => withEnvironmentWrite(async () => {
      const store = environmentStore()
      let env = requireEnvironment(store, body.id)
      if (body.name !== undefined) env = { ...env, name: safeEnvironmentName(body.name) }
      const before = environmentVersionKey(env)
      if (body.dshVersion !== undefined || body.updateChannel !== undefined) {
        const current = effectivePlugins(env)
        env = setEnvironmentVersion(env, body.dshVersion ?? current.dshVersion, body.updateChannel === undefined ? current.updateChannel : safeUpdateChannel(body.updateChannel))
      }
      const next = { ...env, updatedAt: new Date().toISOString() }
      if (environmentVersionKey(next) !== before) await syncPresetVersions(store, next)
      const saved = store.save(next)
      await emitState()
      return { ok: true, environment: environmentView(saved, environmentViewContext(store)) }
    }))
  }

  function removeEnvironmentNow(id, { removeProfile = false } = {}) {
    // 两条队列都排：和保存启动项并发时，不能让启动项刚绑上一个正在删的环境
    return withLaunchPresetWrite(() => withEnvironmentWrite(async () => {
      const store = environmentStore()
      const env = requireEnvironment(store, id)
      const allPresets = safeLaunchPresets(loadSettingsSync().launchPresets)
      const users = allPresets.filter((entry) => entry.environment === env.id)
      if (users.length) throw new Error(`还有启动项在用这个实例：${users.map((entry) => entry.name).join('、')}，先给它们换一个实例`)
      const state = store.readState()
      const candidates = []
      const seenTargets = new Set()
      const addCandidate = (home, profile) => {
        const clean = String(profile || '').trim()
        if (!clean || clean.toLowerCase() === 'web') return
        const targetHome = home || defaultHome()
        const targetProfile = safeProfile(clean)
        const key = `${targetHome}\0${targetProfile}`
        if (seenTargets.has(key)) return
        seenTargets.add(key)
        candidates.push({ home: targetHome, profile: targetProfile })
      }
      for (const [key, record] of Object.entries(state.applied)) {
        if (record.environment === env.id) {
          if (removeProfile) {
            const [home, profile] = key.split('\0')
            addCandidate(home, profile)
          }
          delete state.applied[key]
        }
      }
      for (const [key, link] of Object.entries(state.links)) {
        if (link.environment === env.id) {
          if (removeProfile && link.profile) addCandidate(link.home, link.profile)
          delete state.links[key]
        }
      }
      if (removeProfile) {
        for (const item of env.adoptedFrom || []) addCandidate(item.home, item.profile)
        if (env.reference?.profile) addCandidate(env.reference.home, env.reference.profile)
      }
      // 从 profile 收养来的环境删了就是不要了：下次启动的迁移别再按那个目录把它生成回来
      if (env.id.startsWith(ENVIRONMENT.ADOPTED_PREFIX) && !state.dismissed.includes(env.id)) state.dismissed.push(env.id)
      store.writeState(state)
      store.remove(env.id)
      const removedDirs = []
      if (removeProfile && candidates.length) {
        const remainingEnvs = store.list()
        const activeProcs = instanceList()
        for (const { home, profile } of candidates) {
          const usedByPreset = allPresets.some((entry) => !ENVIRONMENT.REMOTE_BACKENDS.includes(entry.backend) && entry.profile === profile && fileManager.samePath(entry.dshHome || defaultHome(), home))
          const usedByEnv = remainingEnvs.some((other) => (
            Object.entries(state.applied).some(([appliedKeyStr, rec]) => {
              if (rec.environment !== other.id) return false
              const [appliedHome, appliedProfile] = appliedKeyStr.split('\0')
              return appliedProfile === profile && fileManager.samePath(appliedHome || defaultHome(), home)
            })
            || (other.adoptedFrom || []).some((item) => item.profile === profile && fileManager.samePath(item.home || defaultHome(), home))
          ))
          const running = activeProcs.some((proc) => proc.profile === profile && fileManager.samePath(proc.home || defaultHome(), home))
          if (usedByPreset || usedByEnv || running) continue
          const profileRoot = join(home, 'profiles', profile)
          if (existsSync(profileRoot)) {
            rmSync(profileRoot, { recursive: true, force: true })
            removedDirs.push(profileRoot)
          }
          const skillsRoot = profileSkillsDir(home, profile)
          if (existsSync(skillsRoot)) rmSync(skillsRoot, { recursive: true, force: true })
        }
      }
      pushLog(removedDirs.length
        ? `[实例] 已彻底删除实例「${env.name}」及配置目录（${removedDirs.join('、')}）`
        : `[实例] 已删除实例「${env.name}」（配置目录里的插件不动，下次换实例启动时才会替换）`)
      await emitState()
      return { ok: true }
    }))
  }

  /**
   * npm 上满足一个范围 / tag 的最高版本（空串 = latest）。加插件和导出环境钉版共用这一条规则。
   * @throws 查不到包或没有满足的版本
   */
  async function publishedVersionFor(name, spec = '') {
    let found
    try {
      found = await listPackage(name, { force: true })
    } catch (error) {
      throw new Error(`查不到 ${name} 的版本：${errorText(error)}`)
    }
    const { versions, tags } = found
    // 插件按 pnpm 的规则挑：范围不收预发布（DSH 版本那边才需要收，见 satisfiesRange）
    const wanted = !spec ? (tags.latest || versions[0]) : tags[spec] || versions.find((version) => satisfiesRange(version, spec, { includePrerelease: false }))
    if (!wanted) throw new Error(`${name} 没有满足「${spec || 'latest'}」的版本`)
    return wanted
  }

  /**
   * 环境只锁直接依赖（设计稿第 9 条）：npm 插件一律落成精确版本。不填版本 = 最新版，tag 和范围
   * 按 registry 解析成精确版本；github: / link: / file: 这类坐标原样记下（提交号和离线文件在导出时处理）。
   */
  async function resolvePluginSpec(input) {
    const { name: rawName, spec } = splitPluginSpec(input)
    const name = safePluginName(rawName)
    // 环境会写进好几个 profile 目录，相对路径在每个目录里指的都不是同一处
    const local = localSpecPath(spec)
    if (local && !isAbsolute(local.path)) throw new Error('本地插件请写绝对路径（实例会写进不同的配置目录，相对路径在每个目录里指的地方都不一样）')
    // 只有 npm 范围 / tag 要查 registry；精确版本、github、本地路径、别名这些原样记（分类和导出共用一份）
    if (spec && exportKind(spec).kind !== EXPORT_KIND.NPM) return { name, spec }
    return { name, spec: await publishedVersionFor(name, spec) }
  }

  async function addEnvironmentPluginNow(id, input) {
    requireEnvironment(environmentStore(), id)
    // 查 registry 在队列外面做；进队列再现读一次环境，只做一次短的读改写
    const { name, spec } = await resolvePluginSpec(input)
    return withEnvironmentWrite(async () => {
      const store = environmentStore()
      const env = requireEnvironment(store, id)
      // 先把在 dsh 里手工装 / 卸 / 升过的插件并进环境，再叠加这一次改动，免得热写目录覆盖掉它们
      collectAllNow(store)
      const current = requireEnvironment(store, id)
      const next = setEnvironmentPlugin(current, name, spec)
      const committed = await commitEnvironmentPluginChange(store, current, next)
      const live = committed.live
      pushLog(`[实例] 实例「${env.name}」加入 ${name}@${spec}${liveOutcomeSuffix(live, '（下次用它启动时安装）')}`)
      return { ok: true, environment: committed.environment, plugin: { name, spec }, live }
    })
  }

  async function removeEnvironmentPluginNow(id, name) {
    return withEnvironmentWrite(async () => {
      const store = environmentStore()
      const env = requireEnvironment(store, id)
      collectAllNow(store)
      const current = requireEnvironment(store, id)
      const next = removeEnvironmentPlugin(current, safePluginName(name))
      const committed = await commitEnvironmentPluginChange(store, current, next)
      const live = committed.live
      pushLog(`[实例] 实例「${env.name}」移除 ${name}${liveOutcomeSuffix(live, '（下次用它启动时生效）')}`)
      return { ok: true, environment: committed.environment, live }
    })
  }

  async function toggleEnvironmentPluginNow(body) {
    const id = safeEnvironmentId(body.id)
    const name = safePluginName(body.name)
    if (isOfficialPackage(name)) throw new Error('官方组件不提供开关')
    const enabled = body.enabled !== false
    const store = environmentStore()
    const env = requireEnvironment(store, id)
    const list = effectivePlugins(env)
    if (!Object.hasOwn(list.dependencies, name) && !list.bundles.includes(name)) {
      throw new Error(`实例里没有 ${name}`)
    }
    const target = environmentTargetProfile(store, env)
    if (existsSync(join(target.dir, 'package.json'))) {
      const installed = listPlugins(target.dir, { includeIcons: false }).plugins.find((item) => item.name === name)
      if (installed?.toggleable) {
        await launchScope.run({ home: target.home }, () => editProfile(target.profile, () => setPluginEnabled(target.dir, name, enabled)))
        if (enabled && !list.bundles.includes(name)) {
          await withEnvironmentWrite(() => {
            const current = requireEnvironment(store, id)
            const before = effectivePlugins(current)
            if (!before.bundles.includes(name)) {
              const folded = foldPluginChanges(current, before, { ...before, bundles: [...before.bundles, name] })
              if (folded.changed) store.save(folded.env)
            }
          })
        }
        pushLog(`[实例] 实例「${env.name}」插件 ${name} → ${enabled ? '启用' : '禁用'}`)
        return { ok: true, enabled }
      }
    }
    let live = { applied: [], restartRequired: [] }
    await withEnvironmentWrite(async () => {
      const current = requireEnvironment(store, id)
      const before = effectivePlugins(current)
      const nextBundles = enabled
        ? (before.bundles.includes(name) ? before.bundles : [...before.bundles, name])
        : before.bundles.filter((item) => item !== name)
      const folded = foldPluginChanges(current, before, { ...before, bundles: nextBundles })
      if (folded.changed) live = (await commitEnvironmentPluginChange(store, current, folded.env)).live
    })
    pushLog(`[实例] 实例「${env.name}」插件 ${name} → ${enabled ? '启用' : '禁用'}${liveOutcomeSuffix(live, '')}`)
    return { ok: true, enabled, live }
  }

  function pluginVersionInfo(target, name, spec) {
    const { kind } = exportKind(spec)
    // git 简写（octo/plugin#main、git@github.com:…）没有协议前缀，exportKind 会落成 NPM；
    // 只有真正的 registry 版本选择器才能按版本改写，否则会把 git 来源换成 registry 包。
    const registrySpec = kind === EXPORT_KIND.NPM && isRegistryVersionSpec(spec)
    const versionEditable = !isOfficialPackage(name) && (kind === EXPORT_KIND.EXACT || registrySpec)
    // 未绑定实例回退的 web 目录可能属于另一个实例，不能拿它的实装版本当这个实例的。
    const installed = versionEditable && target.known ? installedVersion(target.dir, name) : ''
    // current 是「真正在用的版本」，以磁盘上装着的为准：清单被写成新版、node_modules 还是旧版时，
    // 徽标、检查更新、升级的乐观锁都按装着的那个算，不能跟着清单冒充已升级。
    // 磁盘上读不到版本（还没装过）时：精确版本照清单原样算，范围依赖没有基准，留给调用方跳过。
    const exactSpec = kind === EXPORT_KIND.EXACT && versionEditable
    const version = exactSpec ? (isExactVersion(installed) ? installed : spec) : installed
    const current = isExactVersion(version) ? version : ''
    // 清单写着精确版本、磁盘上装着的却是另一个：界面据此标出「清单 x 待安装」
    const pendingInstall = exactSpec && Boolean(current) && current !== spec
    return { versionEditable, current, upgradable: Boolean(current), pendingInstall }
  }

  function pluginSnapshot(id) {
    const store = environmentStore()
    const env = requireEnvironment(store, id)
    return { specs: effectivePlugins(env).dependencies, target: environmentTargetProfile(store, env) }
  }

  async function environmentPluginVersions({ id, name }) {
    const { specs, target } = pluginSnapshot(id)
    if (typeof name !== 'string' || !Object.hasOwn(specs, name)) throw new Error('实例中没有这个插件')
    const spec = specs[name]
    const { versionEditable, current } = pluginVersionInfo(target, name, spec)
    if (!versionEditable) throw new Error('只能切换非官方 npm 插件的版本，不支持本地路径、GitHub 或别名')
    const { tags, versions } = await listPackage(name, { force: true })
    return { ok: true, id, name, spec, current, latest: tags.latest || '', tags, versions }
  }

  async function setEnvironmentPluginVersion({ id, name, version, expectedSpec }) {
    if (typeof version !== 'string' || !isExactVersion(version)) throw new Error('请指定精确版本号，例如 1.2.3')
    const { spec, current, versions, latest } = await environmentPluginVersions({ id, name })
    if (!versions.includes(version)) throw new Error(`npm 仓库中不存在版本 ${version}`)
    const result = await writePluginVersions(id, { [name]: spec }, [{ name, from: current, to: version }], [], true, expectedSpec)
    const available = Boolean(latest) && cmpVer(parseVer(latest), parseVer(version)) > 0
    return { ...result, changed: Boolean(result.upgraded.length), update: { current: version, latest, available } }
  }

  async function checkEnvironmentPluginUpdates(id, only = '') {
    const { specs, target } = pluginSnapshot(id)
    const plugins = []
    const skipped = []
    for (const [name, spec] of Object.entries(specs)) {
      if (only && name !== only) continue
      const { current, versionEditable } = pluginVersionInfo(target, name, spec)
      if (current) plugins.push({ name, current })
      else if (versionEditable) skipped.push(name)
    }
    const names = plugins.map(({ name }) => name)
    if (only && !names.length) throw new Error(`${only} 不是实例里可以升级的 npm 插件`)
    const found = []
    const failed = []
    const results = await Promise.all(plugins.map(async ({ name, current }) => {
      try {
        const { tags, versions } = await listPackage(name, { force: true })
        const latest = tags.latest || versions[0] || current
        return { current, latest, available: cmpVer(parseVer(latest), parseVer(current)) > 0 }
      } catch (error) {
        return { current, latest: '', available: false, error: error instanceof Error ? error.message : String(error) }
      }
    }))
    const updates = {}
    names.forEach((name, index) => {
      const item = results[index]
      updates[name] = item
      if ('error' in item) failed.push({ name, error: item.error })
      if (item.available) found.push({ name, from: item.current, to: item.latest })
    })
    return { names, updates, found, failed, skipped, specs }
  }

  /** 主动检查实例里各插件的新版本：走 registry 实时查询，并把结果返回给详情页标记。 */
  async function checkEnvironmentPluginUpdatesNow(id) {
    const { names, updates, failed, skipped } = await checkEnvironmentPluginUpdates(id)
    return { ok: true, id, updates, checkedCount: names.length, failed, skipped }
  }

  /**
   * 升级：npm 插件查最新版（官方组件和非 npm 坐标跳过），单个查不到不挡其他的。
   * 查版本在队列外；写的时候只升「查的时候是什么版本、现在还是那个版本」的，中间被改过的不动。
   * 版本以磁盘上实际装着的为准，写盘时把新版本真装进绑定的配置（停着的实例也装，见 installIdle）。
   */
  async function upgradeEnvironmentPluginsNow(id, only = '') {
    const { specs, found, failed, skipped } = await checkEnvironmentPluginUpdates(id, only)
    const result = await writePluginVersions(id, specs, found, failed)
    return { ...result, skipped }
  }

  function writePluginVersions(id, specs, found, failed, explicit = false, expectedSpec = undefined) {
    return withEnvironmentWrite(async () => {
      const store = environmentStore()
      collectAllNow(store)
      const env = requireEnvironment(store, id)
      const now = effectivePlugins(env).dependencies
      const target = environmentTargetProfile(store, env)
      const upgraded = found.filter(({ name, from, to }) => {
        // 范围不变时，pnpm 也可能已装上更新的版本，不能用旧查询覆盖。
        // current 取磁盘上真装着的版本：清单被写成新版、node_modules 还是旧的时，清单没变也照样重装一遍。
        if ((expectedSpec !== undefined && expectedSpec !== now[name]) || now[name] !== specs[name]
          || pluginVersionInfo(target, name, now[name]).current !== from) {
          const error = '插件已被移除或版本已变化，请刷新后重试'
          if (explicit) throw new Error(error)
          failed.push({ name, error })
          return false
        }
        return from !== to
      })
      let next = env
      // bundle: false = 挂载状态保持原样（只进依赖表的插件升级后也不会被顺手挂上）
      for (const item of upgraded) next = setEnvironmentPlugin(next, item.name, item.to, { bundle: false })
      let saved = env
      let live = { applied: [], restartRequired: [] }
      if (upgraded.length) {
        const committed = await commitEnvironmentPluginChange(store, env, next, { installIdle: true })
        saved = committed.environment
        live = committed.live
        // 停着的绑定目录也把新版本装进去了，别再对用户说「下次启动生效」
        const idleText = committed.installedIdle ? '（已安装到配置目录）' : '（下次用它启动时生效）'
        pushLog(`[实例] 实例「${env.name}」切换插件版本 ${upgraded.map((item) => `${item.name} ${item.from} → ${item.to}`).join('、')}${liveOutcomeSuffix(live, idleText)}`)
      }
      return { ok: true, environment: saved, upgraded, failed, live }
    })
  }

  /** Profile 改名后，收养记录、「写在哪个目录」/启动项链接和跟着旧配置名取的实例显示名一起改，不然界面还停在旧名。 */
  function renameProfileInEnvironments(home, from, to) {
    return withEnvironmentWrite(() => {
      const store = environmentStore()
      const state = store.readState()
      const before = appliedKey(home, from)
      let stateChanged = false
      if (state.applied[before]) {
        state.applied[appliedKey(home, to)] = state.applied[before]
        delete state.applied[before]
        stateChanged = true
      }
      for (const [id, link] of Object.entries(state.links || {})) {
        if (link?.home !== home || link?.profile !== from) continue
        state.links[id] = { ...link, profile: to }
        stateChanged = true
      }
      for (const env of store.list()) {
        const adopted = env.adoptedFrom.some((item) => item.home === home && item.profile === from)
        // 迁移/收养来的环境默认与配置同名：把配置改名后实例显示名也要跟着走，否则实例列表/下拉仍显示旧名。
        const name = env.name === from ? to : env.name
        if (!adopted && name === env.name) continue
        store.save({
          ...env,
          name,
          adoptedFrom: env.adoptedFrom.map((item) => (item.home === home && item.profile === from ? { ...item, profile: to } : item)),
        })
      }
      if (stateChanged) store.writeState(state)
    })
  }

  /** Profile 删掉了：忘掉「这个目录里写的是哪个环境」，以及指着它的启动项链接（环境本身留着）。 */
  function forgetProfileInEnvironments(home, profile) {
    return withEnvironmentWrite(() => {
      const store = environmentStore()
      const state = store.readState()
      delete state.applied[appliedKey(home, profile)]
      for (const [id, link] of Object.entries(state.links)) if (link.home === home && link.profile === profile) delete state.links[id]
      store.writeState(state)
    })
  }

  /** 启动项删掉了：它的链接也删，不然同一个 id 的默认启动项被重新补出来时会接回老环境。 */
  function forgetLaunchLinks(ids) {
    return withEnvironmentWrite(() => {
      const store = environmentStore()
      const state = store.readState()
      for (const id of ids) delete state.links[id]
      store.writeState(state)
    })
  }

  // ---- 环境文件：导入 / 导出（设计稿「环境文件」，第二期）----

  /** 市场条目 → 来源：带上它的 GitHub 仓库，导入后才能跟随上游。 */
  function marketPackSource(entry) {
    const repo = marketRepository(entry)
    return {
      kind: ENVIRONMENT.SOURCE_KIND.MARKET,
      id: String(entry.id || ''),
      url: String(entry.downloadUrl || ''),
      sha256: String(entry.sha256 || ''),
      size: Number(entry.size) || 0,
      name: String(entry.name || ''),
      repo: repo ? `${repo.owner}/${repo.repo}` : '',
    }
  }

  /** 请求体 → 来源：内置配方，或用户给的实例文件 / GitHub 仓库（见 IMPORT_SOURCE_KINDS）。 */
  function environmentImportSource(body) {
    if (body.builtin) {
      const recipe = builtinRecipes().find((item) => item.name === String(body.builtin))
      if (!recipe) throw new Error('没有这个内置实例')
      return { kind: ENVIRONMENT.SOURCE_KIND.BUILTIN, path: recipe.path, value: `内置：${recipe.displayName}` }
    }
    let source
    // parsePackSource 的报错还在教人贴链接（整合包那条老路也用它），导入这里换成只说文件和仓库的
    try { source = parsePackSource(String(body.source || '')) } catch { throw new Error(IMPORT_SOURCE_ERROR.UNKNOWN) }
    if (!IMPORT_SOURCE_KINDS.has(source.kind)) throw new Error(IMPORT_SOURCE_ERROR.LINK)
    return source
  }

  /** 检查过的包重新读一遍（导入那一步要离线文件的内容和配置，检查时没把它们留在内存里）。 */
  async function reopenPack(file) {
    return statSync(file).isDirectory() ? parsePackDir(file) : parsePackArchive(await readFile(file))
  }

  /** 清掉过期的检查结果：和 inbox 里的临时文件同一个寿命。 */
  function prunePackInspectCache(now = Date.now()) {
    const ttl = getPackInboxTtl()
    for (const [token, entry] of packInspectCache) {
      if (now - entry.at > ttl) packInspectCache.delete(token)
    }
  }

  /**
   * 取走一次检查结果（取走就不在了：同一次检查连点两下确认，只会导入一次）。
   * @returns 检查结果，或 null（过期、不存在、不是这种检查）
   */
  function claimInspect(token, kind) {
    const entry = token ? packInspectCache.get(token) : null
    if (entry?.kind !== kind || !existsSync(entry.file)) return null
    packInspectCache.delete(token)
    return entry
  }

  /** 包里决定导入结果的那部分：检查之后被换掉（本地文件改了、目录里的配方改了）就要重新检查。 */
  function importFingerprint(imported) {
    return sha256(JSON.stringify({
      list: imported.list,
      dshVersion: imported.dshVersion,
      offline: imported.offline.map((item) => [item.name, item.file, item.sha256]),
      profileData: imported.profileData,
    }))
  }

  /**
   * 凭 token 取走一次检查，重新读包、核对检查之后没被换过，再交给 fn 落地（导入和上游更新共用）。
   * fn 没成功（DSH 装失败、Profile 正忙……）就把检查放回去：用户直接再点一次，不用重新检查。
   * @param messages {stale: 检查过期时的话, changed: 包被换过时的话}
   * @param fn ({cached, pack, preview}) => 结果；preview = 检查时那份（DSH 版本、钉好的插件）+ 重新读出的 imported
   */
  async function withClaimedInspect(token, kind, messages, fn) {
    const cached = claimInspect(token, kind)
    if (!cached) throw new Error(messages.stale)
    let done = false
    try {
      if (cached.preview.errors.length) throw new Error(cached.preview.errors.join('；'))
      const pack = await reopenPack(cached.file)
      const imported = environmentFromPack(pack)
      if (importFingerprint(imported) !== cached.fingerprint) throw new Error(messages.changed)
      const result = await fn({ cached, pack, preview: { ...cached.preview, imported } })
      done = true
      return result
    } finally {
      if (!done) packInspectCache.set(token, cached)
    }
  }

  /** 这个 DSH 版本本机有没有（auto 跟着已装的版本走，算有）。 */
  function dshInstalled(version) {
    return version === ENVIRONMENT.AUTO_VERSION || existsSync(binPath(version))
  }

  /** 环境要用的 DSH 本机没有就先装上（几百 MB，要联网：别在环境的写队列里调）。 */
  async function ensureEnvironmentDsh(version, label) {
    if (dshInstalled(version)) return
    pushLog(`[实例] ${label}要 DSH ${version}，本机没有，先装上`)
    await install(version)
  }

  /**
   * 导入要用的 DSH 版本（规则见 environment-pack.js 的 pickDshVersion）。本机已有合适的就不联网；
   * 包里没写版本时跟随最新版本，和启动项的 auto 同义。
   * @returns {{version: string, installed: boolean, wanted: string}}
   * @throws 没有满足范围的版本，或本机没有、远端列表又取不到
   */
  async function importDshVersion(wanted) {
    const range = String(wanted || '').trim()
    if (!range) return { version: ENVIRONMENT.AUTO_VERSION, installed: true, wanted: '' }
    const installed = listedVersions(await loadConfig()).filter((version) => existsSync(binPath(version)))
    const local = pickDshVersion(range, { installed })
    if (local && (local.installed || isExactVersion(range))) return { ...local, wanted: range }
    let published
    try {
      published = (await fetchRemote()).versions || []
    } catch (error) {
      throw new Error(`本机没有满足「${range}」的 DSH，取远端版本列表也失败了：${errorText(error)}`)
    }
    const picked = pickDshVersion(range, { installed, published })
    if (!picked) throw new Error(`没有满足「${range}」的 DSH 版本`)
    return { ...picked, wanted: range }
  }

  /** 导入的 npm 范围 / tag 钉成此刻 npm 上满足的最高版本（环境里记的是精确版本）；查不到的原样留着并说明。 */
  async function pinnedImportList(list, warnings) {
    const pinned = await Promise.all(Object.entries(list.dependencies).map(async ([name, spec]) => {
      if (exportKind(spec).kind !== EXPORT_KIND.NPM) return [name, spec]
      try {
        return [name, await publishedVersionFor(name, spec)]
      } catch (error) {
        warnings.push(`${name} 没能钉成精确版本（${errorText(error)}），先按 ${spec} 导入`)
        return [name, spec]
      }
    }))
    return { ...list, dependencies: Object.fromEntries(pinned) }
  }

  /**
   * 检查一个包能不能导入成环境：要建的环境（npm 范围已钉成精确版本）、要装的 DSH、来源、问题与提醒。
   * fallbackRepo 见 environmentSource。
   */
  async function environmentImportPreview(pack, origin, { fallbackRepo = '' } = {}) {
    const imported = environmentFromPack(pack)
    const errors = [...imported.errors]
    const warnings = [...imported.warnings]
    let dsh = null
    try {
      dsh = await importDshVersion(imported.dshVersion)
      if (!dsh.wanted) warnings.push('包里没写 DSH 版本：先跟随最新版本，导入后可以在实例页钉一个版本')
    } catch (error) {
      errors.push(errorText(error))
    }
    const list = await pinnedImportList(imported.list, warnings)
    return { imported, list, dsh, source: environmentSource(origin, imported, { fallbackRepo }), errors, warnings }
  }

  /** 页面上列出来的离线文件：它们是可执行代码，比 npm 更难追溯（设计稿「风险」），确认前要让人看到。 */
  function offlineSummary(offline) {
    return offline.map((item) => ({ name: item.name, file: item.file, sha256: item.sha256, bytes: item.data.length }))
  }

  /** 清单里记的离线文件：插件名 → {file, sha256}（文件本身在环境 files/ 下，位置见 offlineFilePath）。 */
  function offlineRecords(offline) {
    return Object.fromEntries(offline.map((item) => [item.name, { file: item.file, sha256: item.sha256 }]))
  }

  /**
   * 下载 / 打开一个环境文件、算出导入预览，记进检查缓存（确认那一步凭 token 取用，不用再下一次）。
   * 导入和上游更新共用。
   * @param options.label 进度条上显示的名字
   * @param options.kind ENVIRONMENT_INSPECT 的一种
   * @param options.extra 一起记进缓存的东西（上游更新记下是哪个环境、检查时装的是哪一版）
   */
  async function inspectEnvironmentPack(source, { label, kind, fallbackRepo = '', extra = {} }) {
    setPackProgressName(label)
    emitPackProgress({ phase: 'fetch', done: 0, total: 0 })
    try {
      const opened = await openPackSource(source, { onProgress: (state) => emitPackProgress(state) })
      // 检查会往 inbox 落一份包，顺手清掉过期的：一次会话里检查很多个也不会把磁盘堆满
      void prunePackInbox()
      prunePackInspectCache()
      const preview = await environmentImportPreview(opened.pack, opened.origin, { fallbackRepo })
      // 记下检查时看到的东西：确认时用这一份（DSH 版本、钉好的插件），包被换过就拒绝
      packInspectCache.set(opened.token, {
        ...extra,
        kind, file: opened.file, source: opened.source, at: Date.now(),
        fingerprint: importFingerprint(preview.imported),
        preview: { list: preview.list, dsh: preview.dsh, source: preview.source, errors: preview.errors },
      })
      return { opened, preview }
    } finally {
      setPackProgressName('')
      emitPackProgress(null)
    }
  }

  /** 页面上的导入预览。离线文件单独列出来（见 offlineSummary）。 */
  function environmentImportPayload(token, opened, preview) {
    const { imported, list, dsh, source } = preview
    return {
      ok: preview.errors.length === 0,
      token,
      bytes: opened.bytes || opened.pack.bytes || 0,
      environment: {
        name: imported.name,
        packId: imported.packId,
        packVersion: imported.packVersion,
        description: imported.description,
        dshVersion: dsh?.version || '',
        dshWanted: dsh ? dsh.wanted : String(imported.dshVersion || ''),
        dshInstalled: Boolean(dsh?.installed),
        plugins: Object.entries(list.dependencies).map(([name, spec]) => ({
          name, spec,
          bundle: list.bundles.includes(name),
          official: isOfficialPackage(name),
          offline: Boolean(offlineSpecFile(spec)),
          local: isLocalSpec(spec) && !offlineSpecFile(spec),
        })),
        bundles: list.bundles,
        offline: offlineSummary(imported.offline),
        source,
      },
      profileData: { ...imported.profileData, available: hasProfileData(imported.profileData) },
      profiles: listProfiles(),
      errors: preview.errors,
      warnings: preview.warnings,
    }
  }

  async function inspectEnvironmentImport(body) {
    const label = String(body.source || body.builtin || '')
    const { opened, preview } = await inspectEnvironmentPack(environmentImportSource(body), { label, kind: ENVIRONMENT_INSPECT.IMPORT })
    pushLog(`[实例] 检查实例文件：${preview.imported.name} ${preview.imported.packVersion || ''}（${Object.keys(preview.list.dependencies).length} 个依赖、${preview.imported.offline.length} 个离线文件）${preview.errors.length ? '，有问题' : ''}`)
    return environmentImportPayload(opened.token, opened, preview)
  }

  /** 包里的离线文件落进环境的 files/（位置见 offlineFilePath）；返回清单里要记的那份（offlineRecords）。 */
  function writeOfflineFiles(filesDir, offline) {
    for (const item of offline) {
      const file = offlineFilePath(filesDir, item)
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, item.data)
    }
    return offlineRecords(offline)
  }

  /** 落地一个导入的环境：离线文件先写进环境自己的 files/，坐标换成那里的绝对路径，再存清单。 */
  function saveImportedEnvironment(name, { imported, list, dsh, source }) {
    const store = environmentStore()
    const id = newEnvironmentId(name, new Set(store.list().map((env) => env.id)))
    const filesDir = store.filesDir(id)
    try {
      const files = writeOfflineFiles(filesDir, imported.offline)
      const env = createEnvironment({
        id, name, source,
        dshVersion: dsh.version,
        description: imported.description,
        list: withOfflinePaths(list, imported.offline, filesDir),
        defaultChannel: DEFAULT_UPDATE_CHANNEL,
      })
      return store.save({
        ...env,
        ...(imported.packVersion ? { packVersion: imported.packVersion } : {}),
        files,
      })
    } catch (error) {
      // 半截的环境目录（离线文件写了、清单没存）留着会在列表里读坏一次，直接删掉
      rmSync(store.dir(id), { recursive: true, force: true })
      throw error
    }
  }

  /**
   * 包里的配置写进选的 Profile：走 packs.js 现成的写入 + 备份 + 回滚，记成一条只导配置、能撤销的安装记录
   * （设计稿第 10 条：默认不导，勾了才导）。插件清单不碰，那是环境的事。
   */
  function importProfileConfig(pack, profile, source) {
    const config = configOnlyPack(pack)
    return withIdleProfile(profile, async () => {
      const plan = planConfigInstall(config, { home: homeDir(), profile })
      if (!plan.ok) throw new Error(plan.errors.join('；'))
      const records = readPackState(packDataDir()).packs.filter((item) => item.profile === profile)
      const previousRecord = records.find((item) => sameInstall(item, { name: config.fields.name, profile, configOnly: true }))
      // 撤销靠按顺序还原备份：中间夹了别的包再重导，会把后来那次的配置一起冲掉
      if (previousRecord && previousRecord !== records.at(-1)) throw new Error('这个包的配置之后又导入过别的包，先撤销后面那次再重导')
      const result = await applyInstall(plan, { home: homeDir(), dataDir: packDataDir(), pack: config, source, previousRecord, log: pushLog })
      rememberPack(packDataDir(), result.record)
      return { profile, files: plan.writes.length }
    })
  }

  /**
   * 确认导入：（需要时）装 DSH → 建环境 → （勾了的话）配置写进 Profile。用的是检查时那份结果：
   * 用户看过的 DSH 版本和插件版本就是装进去的版本。
   * DSH 装不上就整个不导：环境里记着一个装不上的版本，启动时才发现更糟。配置导入排在最后，
   * 失败不撤环境（环境本身已经完整），把原因带回页面。
   */
  async function importEnvironmentNow(body) {
    return withClaimedInspect(String(body.token || ''), ENVIRONMENT_INSPECT.IMPORT, {
      stale: '这次检查已经过期，重新选择实例文件再试',
      changed: '实例文件在检查之后变了，重新检查一次再导入',
    }, async ({ cached, pack, preview }) => {
      const { imported } = preview
      const configProfile = body.profile ? safeProfile(String(body.profile)) : ''
      if (configProfile) {
        if (!hasProfileData(imported.profileData)) throw new Error('这个包里没有能导进配置的配置')
        // 先判掉，别装完几百 MB 的 DSH 才发现 Profile 正被占着
        const busy = profileBusyReason(homeDir(), configProfile)
        if (busy) throw new Error(busy)
      }
      const name = safeEnvironmentName(String(body.name || imported.name || ENVIRONMENT_PACK.FALLBACK_NAME).trim().slice(0, ENVIRONMENT.NAME_MAX))
      await ensureEnvironmentDsh(preview.dsh.version, `「${name}」`)
      const environment = await withEnvironmentWrite(() => saveImportedEnvironment(name, preview))
      pushLog(`[实例] 已导入实例「${environment.name}」（DSH ${preview.dsh.version}，${Object.keys(environment.base.dependencies).length} 个依赖${imported.offline.length ? `，${imported.offline.length} 个离线文件` : ''}${environment.source?.following ? `，跟随 ${environment.source.repo}` : ''}）`)
      let config = null
      if (configProfile) {
        try {
          config = await importProfileConfig(pack, configProfile, cached.source)
          pushLog(`[实例] 包里的配置已写进配置「${configProfile}」（${config.files} 个文件，可以在配置页撤销）`)
        } catch (error) {
          config = { profile: configProfile, error: errorText(error) }
          pushLog(`[实例] 配置写进配置「${configProfile}」失败：${config.error}`)
        }
      }
      if (body.includeSkills === true && (!configProfile || !config?.error) && pack.home?.some((item) => typeof item.path === 'string' && item.path.startsWith('skills/'))) {
        const skillProfile = configProfile || safeProfile(String(body.skillsProfile || 'web'))
        const importedSkills = importSkillsFromPack(ensureProfileSkillsDir(homeDir(), skillProfile), pack)
        if (importedSkills && skillProfile === getProfileName()) syncProfileSkills(homeDir(), skillProfile)
        if (importedSkills) pushLog(`[实例] 已把镜像里的技能写入配置「${skillProfile}」（${importedSkills} 个文件）`)
      }
      return { ok: true, environment, config }
    })
  }

  /** auto 的环境导出时冻结成此刻会用的那个精确版本（设计稿「迁移生成规则」）。 */
  async function frozenDshVersion(list, reference) {
    if (list.dshVersion !== ENVIRONMENT.AUTO_VERSION) return list.dshVersion
    const entry = { version: ENVIRONMENT.AUTO_VERSION, updateChannel: list.updateChannel, profile: reference?.profile || '' }
    const version = resolvePresetVersion(entry, reference?.home || homeDir(), await loadConfig())
    if (!version) throw new Error('这个实例跟着最新版本走，但本机还没装这一类的 DSH：先装一个版本，或在实例里钉一个版本再导出')
    return version
  }

  function readTextOrEmpty(file) {
    try {
      return readFileSync(file, 'utf8')
    } catch {
      return ''
    }
  }

  /**
   * 本地插件 → 离线文件：目录按 npm pack 的规则打包（各打各的临时目录：@foo/bar 和 foo-bar 打出来的
   * tarball 同名）；现成的 tarball 直接带（导入过的离线文件沿用原名）。
   */
  async function offlineFileFor(ctx, name, kind, path) {
    let data
    let version = ''
    if (kind === EXPORT_KIND.TARBALL) {
      data = await readFile(path)
    } else {
      version = String(JSON.parse(readTextOrEmpty(join(path, ENVIRONMENT_PACK.PACKAGE_FILE)) || '{}').version || '')
      data = await readFile(await packDirectory(path, mkdtempSync(join(ctx.scratch, 'pack-')), pushLog))
    }
    const digest = sha256(data)
    const known = ctx.env.files[name]?.sha256 === digest && !ctx.taken.has(ctx.env.files[name].file) ? ctx.env.files[name].file : ''
    const file = known || offlineFileName(name, VERSION_RE.test(version) ? version : '', digest, ctx.taken)
    ctx.taken.add(file)
    try {
      const secrets = sensitiveTarballFiles(data)
      if (secrets.length) ctx.warnings.push(`${name} 的离线文件里有像凭据的文件（${secrets.join('、')}）：确认过再发布`)
    } catch {
      ctx.warnings.push(`${name} 的离线文件读不开，没能检查里面有没有凭据`)
    }
    return { name, file, sha256: digest, data }
  }

  /** 本地坐标的路径：相对路径按这个环境写进去的那个 profile 目录算（pnpm 装的时候也是这么算的）。 */
  function localExportPath(path, reference) {
    return isAbsolute(path) || !reference ? path : resolve(reference.dir, path)
  }

  /**
   * 一个直接依赖导出成什么（设计稿「直接依赖怎么钉」）：钉好的坐标，或 null（没带上，原因进 warnings）。
   * 打成离线文件的推进 ctx.offline。
   */
  async function exportDependency(ctx, name, spec) {
    const { kind, path } = exportKind(spec)
    const { reference, warnings } = ctx
    if (kind === EXPORT_KIND.EXACT) return spec
    if (kind === EXPORT_KIND.OTHER) {
      if (isLocalSpec(spec)) warnings.push(`${name} 的坐标 ${spec} 是本机路径，别人那边装不上`)
      else if (isFloatingSpec(spec)) warnings.push(`${name} 的坐标 ${spec} 没钉到具体版本 / 提交，按原样导出：别人装到的可能和你不一样`)
      return spec
    }
    if (kind === EXPORT_KIND.NPM) {
      const installed = reference ? installedVersion(reference.dir, name) : ''
      if (installedSatisfies(installed, spec)) return installed
      try {
        return await publishedVersionFor(name, spec)
      } catch (error) {
        warnings.push(`${name} 没能钉成精确版本（${errorText(error)}），按 ${spec} 原样导出`)
        return spec
      }
    }
    if (kind === EXPORT_KIND.GITHUB) {
      const pinned = pinnedGithubSpec(spec, ctx.lockText)
      if (!pinned) warnings.push(`${name} 没能钉到提交（锁文件里找不到它装的那个提交），按 ${spec} 原样导出：别人装到的是那时的最新提交`)
      return pinned || spec
    }
    if (ctx.exclude.has(name)) {
      warnings.push(`${name} 是本地插件，这次没带离线文件，导出的实例里没有它`)
      return null
    }
    const local = localExportPath(path, reference)
    if (!existsSync(local)) {
      warnings.push(`${name} 指向的 ${local} 已经不在了，导出的实例里没有它`)
      return null
    }
    const item = await offlineFileFor(ctx, name, kind, local)
    ctx.offline.push(item)
    return `${ENVIRONMENT_PACK.OFFLINE_SPEC_PREFIX}${item.file}`
  }

  /**
   * 仓库目录模式要往里写的文件夹：空的，或者之前导出过的环境仓库。已经有别的 manifest.json
   * （网页项目、浏览器扩展……）就拒绝，免得覆盖别人的文件；在打包插件之前先判。
   * @returns 上次导出的清单原文（没有就是空串）
   */
  function repositoryManifest(dir) {
    const manifestText = readTextOrEmpty(join(dir, ENVIRONMENT_PACK.MANIFEST_FILE))
    if (!manifestText && !existsSync(join(dir, ENVIRONMENT_PACK.MANIFEST_FILE))) return ''
    if (!isEnvironmentRepository(readTextOrEmpty(join(dir, ENVIRONMENT_PACK.MARKER_FILE)), manifestText)) {
      throw new Error(`这个文件夹里已经有别的 ${ENVIRONMENT_PACK.MANIFEST_FILE}，不是之前导出的实例仓库：换一个空文件夹，或者选之前导出过的那个`)
    }
    return manifestText
  }

  /**
   * 仓库目录模式：清单、离线文件（和可选的 release 工作流）直接写进作者选的文件夹，提交、打 tag、
   * 推送都是作者的事。先写新文件，再按上次的清单删掉这次不要的离线文件——release 工作流会把整个
   * offline/ 打进包；不是上次清单里列的文件一律不碰。
   */
  async function writeEnvironmentRepository(dir, entries, { previousManifest, workflow, packName, warnings }) {
    for (const entry of entries) {
      const file = join(dir, entry.name)
      await mkdir(dirname(file), { recursive: true })
      await writeFile(file, entry.data)
    }
    const keep = new Set(entries.map((entry) => entry.name))
    for (const file of declaredOfflineFiles(previousManifest)) {
      if (!keep.has(`${ENVIRONMENT_PACK.OFFLINE_DIR}/${file}`)) await rm(join(dir, ENVIRONMENT_PACK.OFFLINE_DIR, file), { force: true })
    }
    if (!workflow) return
    const workflowFile = join(dir, ENVIRONMENT_PACK.WORKFLOW_FILE)
    // 作者可能改过工作流（换 runner、加步骤），已有的不覆盖
    if (existsSync(workflowFile)) {
      warnings.push(`${ENVIRONMENT_PACK.WORKFLOW_FILE} 已经在了，没有覆盖`)
      return
    }
    await mkdir(dirname(workflowFile), { recursive: true })
    await writeFile(workflowFile, releaseWorkflow(packName))
  }

  /**
   * 导出环境：只带 DSH 精确版本 + 插件清单 + 本地插件的离线文件（设计稿「导出只写」），
   * 不带补丁层、overrides、home、package.json 快照。
   */
  async function exportEnvironmentNow(body) {
    const store = environmentStore()
    const env = requireEnvironment(store, body.id)
    const target = body.target === ENVIRONMENT_PACK.TARGET_DIRECTORY ? ENVIRONMENT_PACK.TARGET_DIRECTORY : ENVIRONMENT_PACK.TARGET_FILE
    const name = String(body.name ?? '').trim().slice(0, ENVIRONMENT.NAME_MAX) || env.name
    const version = String(body.version || '').trim() || env.packVersion || ENVIRONMENT_PACK.DEFAULT_PACK_VERSION
    if (!ENVIRONMENT_PACK.PACK_VERSION_RE.test(version)) throw new Error('版本号只能用字母、数字和 . _ + - （不超过 24 个字符）')
    const repo = String(body.repo || '').trim()
    if (repo && !ENVIRONMENT.REPO_RE.test(repo)) throw new Error('仓库要写成 owner/repo')
    const description = body.description === undefined ? env.description || '' : String(body.description).slice(0, ENVIRONMENT.DESCRIPTION_MAX)
    const destination = String(body.path || '') || (target === ENVIRONMENT_PACK.TARGET_DIRECTORY
      ? await pickDirectory()
      : await pickPackFile({ save: true, defaultName: `${slugName(name, ENVIRONMENT_PACK.FALLBACK_NAME)}-${version}${PACK_SUFFIX}` }))
    if (!destination) return { ok: false, canceled: true }
    const previousManifest = target === ENVIRONMENT_PACK.TARGET_DIRECTORY ? repositoryManifest(destination) : ''

    const list = effectivePlugins(env)
    const reference = referenceProfile(store, env)
    const warnings = []
    const dshVersion = await frozenDshVersion(list, reference)
    if (reference && existsSync(join(reference.dir, ENVIRONMENT_PACK.MARKET_PLUGIN_DIR))) {
      warnings.push('dsh 里的插件市场插件自己装的插件不在 package.json 里，没有进这个实例文件')
    }
    const ctx = {
      env, reference, warnings,
      lockText: reference ? readTextOrEmpty(join(reference.dir, ENVIRONMENT_PACK.LOCK_FILE)) : '',
      exclude: new Set(Array.isArray(body.exclude) ? body.exclude.map(String) : []),
      scratch: mkdtempSync(join(tmpdir(), 'dsh-env-export-')),
      offline: [],
      taken: new Set(),
    }
    const dependencies = {}
    try {
      for (const [plugin, spec] of Object.entries(list.dependencies)) {
        const pinned = await exportDependency(ctx, plugin, spec)
        if (pinned) dependencies[plugin] = pinned
      }
    } finally {
      rmSync(ctx.scratch, { recursive: true, force: true })
    }
    // 没带上的插件连挂载一起去掉；官方组件只在挂载顺序里、不在依赖表里，照留
    const bundles = list.bundles.filter((plugin) => !Object.hasOwn(list.dependencies, plugin) || Object.hasOwn(dependencies, plugin))
    const manifest = environmentManifest({
      name, version, description, dshVersion, repo,
      list: { dependencies, bundles },
      offline: Object.fromEntries(ctx.offline.map((item) => [item.name, { file: `${ENVIRONMENT_PACK.OFFLINE_DIR}/${item.file}`, sha256: item.sha256 }])),
    })
    const entries = environmentEntries(manifest, ctx.offline)
    const skillsSource = body.includeSkills === true ? (reference || environmentTargetProfile(store, env)) : null
    const skillEntries = skillsSource ? exportSkillsEntries(ensureProfileSkillsDir(skillsSource.home, skillsSource.profile)) : []
    if (skillEntries.length) entries.push(...skillEntries)
    let bytes = 0
    if (target === ENVIRONMENT_PACK.TARGET_FILE) {
      // 先流式写到同目录的临时文件，再检查大小并改名：大实例不必在内存里拼出整份 ZIP；
      // 超限时目标位置保持原样（不留下半个包，也不破坏之前导出的同名文件）。
      const temp = join(dirname(destination), `.${basename(destination)}.export-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`)
      try {
        await writeZip(temp, entries.map((entry) => ({
          name: entry.name,
          buffer: Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data ?? '', 'utf8'),
        })))
        const size = statSync(temp).size
        // 导入端（parsePackArchive）按同一个上限拒收，自己导不回来的包别写出去
        if (size > MAX_PACK_BYTES) throw new Error(`导出的实例文件有 ${megabytes(size)} MB，超过上限 ${megabytes(MAX_PACK_BYTES)} MB：先排除几个本地插件再导出`)
        await rename(temp, destination)
        bytes = size
      } finally {
        rmSync(temp, { force: true })
      }
    } else {
      bytes = entries.reduce((total, entry) => total + Buffer.byteLength(entry.data), 0)
      if (bytes > MAX_PACK_BYTES) warnings.push(`这些文件打成 release 包后约 ${megabytes(bytes)} MB，超过上限 ${megabytes(MAX_PACK_BYTES)} MB，别人导入时会拒收：先排除几个本地插件再导出`)
      await writeEnvironmentRepository(destination, entries, { previousManifest, workflow: body.workflow === true, packName: manifest.name, warnings })
    }
    setLastExportPath(destination)
    // 导出时填的版本号和说明记回环境：下次导出从这里接着填
    await withEnvironmentWrite(() => {
      const latest = store.get(env.id)
      if (latest) store.save({ ...latest, packVersion: version, description })
    })
    pushLog(`[实例] 已导出实例「${env.name}」→ ${destination}（DSH ${dshVersion}，${Object.keys(dependencies).length} 个依赖${ctx.offline.length ? `，${ctx.offline.length} 个离线文件` : ''}${skillEntries.length ? `，${skillEntries.length} 个技能文件` : ''}${warnings.length ? `，${warnings.length} 条提醒` : ''}）`)
    return {
      ok: true,
      target,
      path: destination,
      bytes,
      dshVersion,
      plugins: Object.keys(dependencies).filter((plugin) => !isOfficialPackage(plugin)).length,
      offline: ctx.offline.map((item) => item.name),
      ...(skillEntries.length ? { skills: skillEntries.length } : {}),
      warnings,
    }
  }

  // ---- 跟随上游（设计稿「跟随上游」，第三期）----

  /**
   * 一个仓库最近的几个 release（GitHub 按发布时间新到旧排）。失败也缓存：GitHub 不通时每次进环境页
   * 都白等一轮、还白占匿名额度；「检查更新」按钮（force）照样重查。
   */
  async function upstreamReleases(repo, { force = false } = {}) {
    const cached = upstreamReleaseCache.get(repo)
    if (!force && cached && Date.now() - cached.at < getPackMarketTtl()) {
      if (cached.error) throw cached.error
      return cached.releases
    }
    try {
      const list = await githubJson(`https://api.github.com/repos/${repo}/releases?per_page=${ENVIRONMENT_UPSTREAM.RELEASES_PER_PAGE}`, {
        notFound: `找不到 ${repo} 这个仓库，或者它是私有的`,
        rateLimited: 'GitHub 接口限流了（匿名每小时 60 次）：过一会儿再检查更新',
      })
      const releases = Array.isArray(list) ? list : []
      upstreamReleaseCache.set(repo, { at: Date.now(), releases })
      return releases
    } catch (error) {
      upstreamReleaseCache.set(repo, { at: Date.now(), error })
      throw error
    }
  }

  /** 市场索引（读不到就当没有：在市场里的环境改问 GitHub，不让一处网络问题挡住检查）。 */
  async function marketOrNull(options) {
    try {
      return await marketEntries(options)
    } catch {
      return null
    }
  }

  /**
   * 市场里对应这个环境的条目：导入时记下的条目 id，或者同一个仓库里的同一个包
   * （一个仓库可以发好几个包，只认仓库会把环境「更新」成别的包）。
   */
  function marketEntryOf(env, market) {
    const { marketId, repo, packId } = env.source
    return market?.entries.find((entry) => {
      if (marketId && entry.id === marketId) return true
      const entryRepo = marketRepository(entry)
      return Boolean(entryRepo) && `${entryRepo.owner}/${entryRepo.repo}` === repo && (!packId || entry.name === packId)
    }) || null
  }

  /**
   * 跟随上游的环境此刻能提示的最新版本：在市场里的读市场索引（不占 GitHub 每小时 60 次的匿名额度），
   * 其余读仓库的 release（设计稿「默认」）。没挂 .dspack/.zip 的 release 不算：提示了也更新不了。
   * @param options.releasesOf 仓库 → release 列表（一次检查里同一个仓库只问一遍）
   * @returns {{installed, candidate, entry, release}} candidate 为 null：没有能提示的版本；
   *   entry：市场条目（走市场时）；release：candidate 对应的 GitHub release（走 GitHub 时，里面有资产列表）
   */
  async function latestUpstream(env, { market = null, releasesOf = upstreamReleases } = {}) {
    const installed = installedUpstream(env)
    const entry = marketEntryOf(env, market)
    if (entry) return { installed, candidate: eligibleCandidate([marketCandidate(entry)], installed), entry, release: null }
    const releases = (await releasesOf(env.source.repo)).filter((payload) => packAssetOf(payload))
    const candidate = eligibleCandidate(releases.map(releaseCandidate), installed)
    const release = candidate ? releases.find((payload) => String(payload.tag_name || '') === candidate.release) || null : null
    return { installed, candidate, entry: null, release }
  }

  /** 检查跟随上游的环境有没有新版本（环境页打开时查一次，「检查更新」按钮强制重查）。只提示，不自动应用。 */
  async function checkEnvironmentUpdatesNow(body) {
    const force = body.force === true
    const following = environmentStore().list().filter(isFollowing)
    const market = following.length ? await marketOrNull({ force }) : null
    // 几个环境跟着同一个上游很常见：这次检查里同一个仓库只问一遍 GitHub（强制重查时也是）
    const lookups = new Map()
    const releasesOf = (repo) => {
      if (!lookups.has(repo)) lookups.set(repo, upstreamReleases(repo, { force }))
      return lookups.get(repo)
    }
    const updates = {}
    for (const env of following) {
      try {
        const { installed, candidate } = await latestUpstream(env, { market, releasesOf })
        updates[env.id] = { available: isNewerUpstream(candidate, installed), installed, latest: candidate }
      } catch (error) {
        updates[env.id] = { available: false, error: errorText(error) }
      }
    }
    return { ok: true, updates }
  }

  /** 换上游层要用的那份：新包的 DSH 版本、钉好的插件（离线坐标换成环境 files/ 里的路径）、来源。 */
  function upstreamFrom(preview, filesDir) {
    const { imported, list, dsh, source } = preview
    return {
      dshVersion: dsh.version,
      list: withOfflinePaths(list, imported.offline, filesDir),
      source,
      packVersion: imported.packVersion,
      files: offlineRecords(imported.offline),
    }
  }

  /**
   * 检查之后环境已经换过上游版本（另一个页面先更新了、切回过旧清单）：拿那次的检查去应用，
   * 会悄悄把环境改回检查时看到的那一版，所以拒掉。
   */
  function assertSameUpstream(env, installed) {
    const now = installedUpstream(env)
    if (now.release !== installed.release || now.version !== installed.version) {
      throw new Error('这个实例在检查之后换过上游版本，重新检查一次再更新')
    }
  }

  /**
   * 检查一次上游更新：下载上游最新的环境文件，算出换上去之后的样子和差别给用户确认（设计稿「应用更新的步骤」）。
   * 什么都不写。
   */
  async function inspectEnvironmentUpdate(body) {
    const store = environmentStore()
    const env = requireEnvironment(store, body.id)
    if (!isFollowing(env)) throw new Error('这个实例不跟随上游')
    const { installed, candidate, entry, release } = await latestUpstream(env, { market: await marketOrNull() })
    if (!isNewerUpstream(candidate, installed)) throw new Error('上游没有比现在更新的版本')
    // GitHub 那条直接用检查时拿到的 release（里面就有资产列表），不再多问一次接口
    const source = entry ? marketPackSource(entry) : { kind: ENVIRONMENT.SOURCE_KIND.GITHUB, repo: env.source.repo, ref: candidate.release, release }
    const { opened, preview } = await inspectEnvironmentPack(source, {
      label: env.name,
      kind: ENVIRONMENT_INSPECT.UPDATE,
      fallbackRepo: env.source.repo,
      extra: { environment: env.id, installed },
    })
    // DSH 版本定不下来（范围没人满足、远端列表取不到）就算不出换上去的样子：把原因直接报出来
    if (!preview.dsh) throw new Error(preview.errors.join('；'))
    const next = updatedFromUpstream(env, upstreamFrom(preview, store.filesDir(env.id)))
    // 本地钉了 DSH 版本时上游换版本也照用本地的：要不要装看换完真正用的那个
    const dshVersion = effectivePlugins(next).dshVersion
    return {
      ok: preview.errors.length === 0,
      token: opened.token,
      environment: { id: env.id, name: env.name },
      installed,
      latest: candidate,
      dsh: { version: dshVersion, installed: dshInstalled(dshVersion) },
      report: upstreamUpdateReport(env, next),
      offline: offlineSummary(preview.imported.offline),
      errors: preview.errors,
      warnings: preview.warnings,
    }
  }

  /**
   * 确认更新：（需要时）装 DSH → 旧清单存进 history → 换上游层、重放本地增量 → 同步启动项上的版本副本。
   * discard：上游换了 DSH 版本时用户决定不留的那些本地插件改动。
   */
  async function applyEnvironmentUpdateNow(body) {
    const discard = Array.isArray(body.discard) ? body.discard.map(String) : []
    const result = await withClaimedInspect(String(body.token || ''), ENVIRONMENT_INSPECT.UPDATE, {
      stale: '这次检查已经过期，重新检查更新再试',
      changed: '上游的实例文件在检查之后变了，重新检查一次再更新',
    }, async ({ cached, preview }) => {
      const store = environmentStore()
      const current = requireEnvironment(store, cached.environment)
      assertSameUpstream(current, cached.installed)
      const planned = updatedFromUpstream(current, upstreamFrom(preview, store.filesDir(current.id)), { discard })
      await ensureEnvironmentDsh(effectivePlugins(planned).dshVersion, '上游更新')
      return withLaunchPresetWrite(() => withEnvironmentWrite(async () => {
        // 进队列现读：检查之后环境页上又改过的本地改动，一样跟着重放
        const env = requireEnvironment(store, cached.environment)
        if (!isFollowing(env)) throw new Error('这个实例已经不跟随上游了')
        assertSameUpstream(env, cached.installed)
        const filesDir = store.filesDir(env.id)
        writeOfflineFiles(filesDir, preview.imported.offline)
        const next = updatedFromUpstream(env, upstreamFrom(preview, filesDir), { discard })
        // 先存旧清单：后面哪一步失败，最多多出一份备份，不会启动项换了版本、环境却还是旧的
        const archived = store.archive(env)
        if (environmentVersionKey(next) !== environmentVersionKey(env)) {
          await syncPresetVersions(store, next)
          return { environment: store.save(next), archived, report: upstreamUpdateReport(env, next), live: { applied: [], restartRequired: [] } }
        }
        // 内核版本没变：插件清单的差别照常应用到运行中的实例（换版本时它会被停掉，下次启动才套新清单）
        const committed = await commitEnvironmentPluginChange(store, env, next)
        return { environment: committed.environment, archived, report: upstreamUpdateReport(env, next), live: committed.live }
      }))
    })
    pushLog(`[实例] 实例「${result.environment.name}」已更新到上游 ${result.environment.source?.release || result.environment.packVersion || ''}（旧清单存为 ${result.archived}）`)
    await emitState()
    return { ok: true, ...result }
  }

  /** 切回更新前存下的某一份清单（设计稿：备份旧清单，能切回去）。现在这份也先存一份，切错了还能切回来。 */
  async function restoreEnvironmentNow(body) {
    const store = environmentStore()
    const name = String(body.name || '')
    const wanted = store.readHistory(requireEnvironment(store, body.id).id, name)
    // 旧清单用的 DSH 可能早被自动清理删了：先装上再切（装版本要联网，不放进环境的写队列）
    await ensureEnvironmentDsh(effectivePlugins(wanted).dshVersion, '切回的旧清单')
    return withLaunchPresetWrite(() => withEnvironmentWrite(async () => {
      const env = requireEnvironment(store, body.id)
      const archived = store.readHistory(env.id, name)
      const restored = { ...env, updatedAt: new Date().toISOString() }
      for (const field of RESTORED_FIELDS) {
        if (Object.hasOwn(archived, field)) restored[field] = archived[field]
        else delete restored[field]
      }
      // 先存现在这份：后面同步启动项失败，最多多一份备份
      const saved = store.archive(env)
      if (environmentVersionKey(restored) !== environmentVersionKey(env)) {
        await syncPresetVersions(store, restored)
        const environment = store.save(restored)
        pushLog(`[实例] 实例「${env.name}」切回 ${name}（现在这份存为 ${saved}）`)
        await emitState()
        return { ok: true, environment, live: { applied: [], restartRequired: [] } }
      }
      // 只回到另一份插件清单（内核版本没变）：同样直接热加载到运行中的实例
      const committed = await commitEnvironmentPluginChange(store, env, restored)
      pushLog(`[实例] 实例「${env.name}」切回 ${name}（现在这份存为 ${saved}）${liveOutcomeSuffix(committed.live, '')}`)
      await emitState()
      return { ok: true, environment: committed.environment, live: committed.live }
    }))
  }

  // 环境页的写接口（三期都在这）：路径 → 处理函数。出错一律 400：坏包、过期的检查、不存在的环境、
  // 填错的版本号，都是请求本身的问题，页面拿 error 直接显示
  const ENVIRONMENT_ROUTES = Object.freeze({
    '/api/environments/create': (body) => createEnvironmentNow(body),
    '/api/environments/update': (body) => updateEnvironmentNow(body),
    '/api/environments/remove': (body) => removeEnvironmentNow(body.id, { removeProfile: body.removeProfile === true }),
    '/api/environments/plugins/add': (body) => addEnvironmentPluginNow(body.id, body.spec),
    '/api/environments/plugins/remove': (body) => removeEnvironmentPluginNow(body.id, body.name),
    '/api/environments/plugins/toggle': (body) => toggleEnvironmentPluginNow(body),
    '/api/environments/plugins/updates': (body) => checkEnvironmentPluginUpdatesNow(body.id),
    '/api/environments/plugins/versions': environmentPluginVersions,
    '/api/environments/plugins/version': setEnvironmentPluginVersion,
    '/api/environments/plugins/upgrade': (body) => upgradeEnvironmentPluginsNow(body.id, body.name ? String(body.name) : ''),
    '/api/environments/import/inspect': (body) => inspectEnvironmentImport(body),
    '/api/environments/import': (body) => importEnvironmentNow(body),
    '/api/environments/export': (body) => exportEnvironmentNow(body),
    '/api/environments/updates': (body) => checkEnvironmentUpdatesNow(body),
    '/api/environments/update/inspect': (body) => inspectEnvironmentUpdate(body),
    '/api/environments/update/apply': (body) => applyEnvironmentUpdateNow(body),
    '/api/environments/history/restore': (body) => restoreEnvironmentNow(body),
  })

  return {
    ENVIRONMENT_ROUTES,
    environmentStore,
    withEnvironmentWrite,
    knownHomes,
    adoptNow,
    migrateLegacyData,
    applyLaunchEnvironment,
    recordBaseline,
    restoreRecordedOrder,
    environmentsPayload,
    renameProfileInEnvironments,
    forgetProfileInEnvironments,
    forgetLaunchLinks,
    // 以下为内部编排方法，暴露给单测直接验证
    builtinRecipes,
    createEnvironmentNow,
    updateEnvironmentNow,
    removeEnvironmentNow,
    commitEnvironmentPluginChange,
    syncPresetVersions,
    addEnvironmentPluginNow,
    removeEnvironmentPluginNow,
    toggleEnvironmentPluginNow,
    checkEnvironmentPluginUpdatesNow,
    upgradeEnvironmentPluginsNow,
    inspectEnvironmentImport,
    importEnvironmentNow,
    exportEnvironmentNow,
    upstreamReleases,
    checkEnvironmentUpdatesNow,
    inspectEnvironmentUpdate,
    applyEnvironmentUpdateNow,
    restoreEnvironmentNow,
  }
}
