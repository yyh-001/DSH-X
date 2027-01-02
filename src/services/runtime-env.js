/**
 * 运行时环境、pnpm store 匹配、dsh CLI shim、Windows 注册表 PATH/DSH_HOME 与系统 Node 探测服务。
 *
 * 从 `src/server.js` 抽离：
 * - 纯函数（PATH 排序、`.modules.yaml` 读取、Node 版本范围解析、系统 Node 查找等）直接导出，
 *   可零副作用单测；
 * - 有状态或依赖服务器运行期配置（DATA、PORT、PROFILE_NAME、host、缓存）的能力收拢到
 *   `createRuntimeEnvService(deps)` 工厂，便于按依赖注入隔离测试。
 */
import { execFile as nodeExecFile, spawnSync as nodeSpawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { availableParallelism as osAvailableParallelism, homedir as osHomedir, tmpdir as osTmpdir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { APP_DIR, fileManager as defaultFileManager } from '../filemanager.js'
import { IN_ELECTRON, IS_WINDOWS, RUNTIME_NODE, RUNTIME_NODE_ENV } from '../platform.js'
import { proxyEnv as defaultProxyEnv } from '../proxy.js'
import {
  DEFAULTS,
  DOWNLOAD_SOURCES,
  loadSettingsSync as defaultLoadSettingsSync,
  safeDshHome,
  safeNodeRuntime,
  safePluginMarketSources,
  safeSystemNodePath,
} from '../settings.js'
import { cmpVer, parseVer, satisfiesRange } from '../version.js'

/** 轻量读取当前 npm 下载源，避免 runtime-env.js 静态依赖 63 KB 的 registry.js。 */
function defaultCurrentRegistry() {
  const fromEnv = (process.env.npm_config_registry || '').replace(/\/$/, '')
  if (fromEnv) return fromEnv
  const name = defaultLoadSettingsSync().downloadSource
  return DOWNLOAD_SOURCES[name] || DOWNLOAD_SOURCES[DEFAULTS.downloadSource]
}

/**
 * 自带运行时的 PATH 排序（纯函数；目录是否真的存在由调用方判断）。
 *
 * 自带目录默认排最前，但系统 PATH 里**已经有 pnpm** 时例外：store 主版本跟着 pnpm
 * 主版本走（8→v3、10→v10、11/12→v11），而 profile 的 `node_modules/.modules.yaml`
 * 记着当初建它的那次用的是哪个 store。拿错主版本的 pnpm 去动这个 profile，pnpm 会
 * 以 ERR_PNPM_UNEXPECTED_STORE 拒绝一切 add/remove，插件页的卸载、更新全红（#12）。
 */
export function orderRuntimePaths(parts, dir, preferredPnpm = '', hasCmd = (d, n) => defaultFileManager.hasCommand(d, n)) {
  const rest = parts.filter((item) => item !== dir)
  // 用户自己的工具链优先：有 pnpm 的目录排最前（#12 的 store 错配），其次是带 node 的目录。
  // 自带运行时只是兜底 —— agent 在 shell 里跑的 node 应该是用户自己那个，而不是我们的 22.19。
  const pnpmDir = preferredPnpm && hasCmd(preferredPnpm, 'pnpm') ? preferredPnpm : rest.find((item) => hasCmd(item, 'pnpm'))
  const nodeDir = rest.find((item) => hasCmd(item, 'node'))
  const ordered = [pnpmDir, nodeDir, dir, ...rest].filter(Boolean)
  return ordered.filter((item, index) => ordered.indexOf(item) === index)
}

/**
 * profile 的 `.modules.yaml` 记着建它那次用的 store 版本（`v3` / `v10` / `v11`…）；没有就是空串。
 * 两种写法都要认：pnpm 8 写的是无引号 yaml（`storeDir: C:\…\store\v3`），
 * pnpm 10/11 写的是带引号的 JSON（`"storeDir": "C:\\…\\store\\v11"`）。
 */
export function profileStoreVersion(dir) {
  try {
    const text = readFileSync(join(dir, 'node_modules', '.modules.yaml'), 'utf8')
    const found = /"?storeDir"?\s*:\s*("?)([^"\r\n]+)\1/.exec(text)
    return found ? basename(found[2].replace(/\\/g, '/')) : ''
  } catch {
    return ''
  }
}

/**
 * 把当前版本的命令行入口追加到 PATH **末尾**：agent 在 shell 里就能直接 `dsh xxx`，
 * 版本跟着启动器选的那个走（pyenv 的 shim 就是这个意思）。
 *
 * 追加而不是插队：用户自己 PATH 上本来就有 dsh 时优先用他的，我们只在后面的位置兜底。
 */
export function withVersionBin(pathValue, ...binDirs) {
  const parts = String(pathValue).split(delimiter).filter(Boolean)
  const add = binDirs.filter((dir) => dir && existsSync(dir) && !parts.includes(dir))
  if (!add.length) return pathValue
  return [...parts, ...add].join(delimiter)
}

/**
 * 在 PATH 字符串里加上/去掉一个目录（纯函数，方便单测）。
 * 加的时候追加在末尾，用户自己已有的命令仍然优先；去掉时清理空项与重复项。
 */
export function pathWithEntry(pathValue, dir, enabled) {
  const parts = String(pathValue || '').split(delimiter).map((item) => item.trim()).filter(Boolean)
  const without = parts.filter((item) => item.toLowerCase() !== String(dir).toLowerCase())
  const next = enabled ? [...without, dir] : without
  return next.join(delimiter)
}

/** 手动指令追加在末尾，让用户已有命令优先；目录作为 shell 字面量，不展开其中的 $。 */
export function manualPathCommand(dir) {
  return `export PATH="$PATH":'${String(dir).replaceAll("'", "'\\''")}'`
}

export function manualPathMessage(enabled, dir) {
  return enabled
    ? `需要在 shell 配置中手动添加：${manualPathCommand(dir)}；保存后重新打开终端。启动器不会修改 shell 配置。`
    : `如曾手动添加，请在 shell 配置中移除添加 ${dir} 的 PATH 配置，再重新打开终端。启动器不会修改 shell 配置。`
}

/** 手动配置 DSH_HOME 的 shell 指令（macOS / Linux 不自动改用户的 shell 配置文件）。 */
export function manualDshHomeCommand(dir) {
  return dir ? `export DSH_HOME='${String(dir).replaceAll("'", "'\\''")}'` : 'unset DSH_HOME'
}

export function manualDshHomeMessage(dir) {
  return dir
    ? `需要在 shell 配置中手动添加：${manualDshHomeCommand(dir)}；保存后重新打开终端。启动器不会修改 shell 配置。`
    : '如曾手动设置 DSH_HOME，请在 shell 配置中移除对应配置，再重新打开终端。启动器不会修改 shell 配置。'
}

/**
 * 在 PATH（或用户填的路径）里找系统 node。显式路径优先；只填命令名时按 PATH 找。
 * 返回路径或空串 —— 设置页据此说明「没找到系统 Node」。可注入 env/platform/exists 便于测试。
 */
export function findSystemNode(explicit = '', options = {}) {
  const env = options.env || process.env
  const platform = options.platform || process.platform
  const exists = options.exists || existsSync
  const name = platform === 'win32' ? 'node.exe' : 'node'
  const pathDelimiter = platform === 'win32' ? ';' : ':'
  const dirs = String(env.PATH || '').split(pathDelimiter)
    .map((dir) => dir.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean)
  const given = String(explicit || '').trim().replace(/^"(.*)"$/, '$1').trim()
  if (given) {
    if (exists(given)) return given
    // 只填了命令名（没带路径分隔符）：按 PATH 找。Windows 上还要补 PATHEXT 那几种后缀
    if (!/[\\/]/.test(given)) {
      const names = platform === 'win32' && !/\.[a-z0-9]+$/i.test(given)
        ? [given, `${given}.exe`, `${given}.cmd`, `${given}.bat`]
        : [given]
      for (const dir of dirs) {
        for (const candidate of names) {
          const file = join(dir, candidate)
          if (exists(file)) return file
        }
      }
    }
    return ''
  }
  for (const dir of dirs) {
    const file = join(dir, name)
    if (exists(file)) return file
  }
  return ''
}

/**
 * Windows 基础系统环境变量兜底（纯函数，可单测）。
 *
 * 如果宿主进程在精简/空环境下启动（缺 SystemDrive / SystemRoot / ProgramData / USERPROFILE 等），
 * Windows 缓存 API 展开 `%SystemDrive%\ProgramData\...` 失败时会把字面量 `%SystemDrive%` 当相对路径，
 * 直接在工作区 cwd 里不断冒出名为 `%SystemDrive%` 的目录。
 * 按大小写不敏感查已有键，绝不制造 `SYSTEMDRIVE` + `SystemDrive` 重复键。
 */
export function ensureWindowsSystemEnv(
  source = {},
  {
    isWindows = IS_WINDOWS,
    homedir = osHomedir,
    tmpdir = osTmpdir,
  } = {},
) {
  const env = { ...(source && typeof source === 'object' ? source : {}) }
  if (!isWindows) return env
  const keysByUpper = new Map()
  for (const key of Object.keys(env)) keysByUpper.set(key.toUpperCase(), key)
  const readVal = (name) => {
    const existingKey = keysByUpper.get(name.toUpperCase())
    return existingKey ? String(env[existingKey] ?? '').trim() : ''
  }
  const setIfMissing = (name, value) => {
    if (!value || readVal(name)) return
    env[name] = value
    keysByUpper.set(name.toUpperCase(), name)
  }

  const sysRoot = readVal('SystemRoot') || readVal('WINDIR') || 'C:\\Windows'
  const driveMatch = /^([A-Za-z]:)/.exec(sysRoot)
  const sysDrive = readVal('SystemDrive') || (driveMatch ? driveMatch[1] : 'C:')
  setIfMissing('SystemRoot', sysRoot)
  setIfMissing('WINDIR', sysRoot)
  setIfMissing('SystemDrive', sysDrive)
  setIfMissing('ProgramData', `${sysDrive}\\ProgramData`)
  setIfMissing('ComSpec', `${sysRoot.replace(/[\\/]+$/, '')}\\system32\\cmd.exe`)

  let profile = readVal('USERPROFILE')
  if (!profile) {
    const homeEnv = readVal('HOME')
    if (/^[A-Za-z]:[\\/]/.test(homeEnv)) {
      profile = homeEnv
    } else {
      try {
        const detected = String(homedir() || '').trim()
        if (/^[A-Za-z]:[\\/]/.test(detected)) profile = detected
      } catch { /* ignore */ }
    }
  }
  if (profile) {
    setIfMissing('USERPROFILE', profile)
    const cleanProfile = profile.replace(/[\\/]+$/, '')
    setIfMissing('APPDATA', `${cleanProfile}\\AppData\\Roaming`)
    setIfMissing('LOCALAPPDATA', `${cleanProfile}\\AppData\\Local`)
  }
  const localAppData = readVal('LOCALAPPDATA')
  let tempDir = readVal('TEMP') || readVal('TMP')
  if (!tempDir) {
    try {
      const detected = String(tmpdir() || '').trim()
      if (/^[A-Za-z]:[\\/]/.test(detected)) tempDir = detected
    } catch { /* ignore */ }
    if (!tempDir && localAppData) tempDir = `${localAppData.replace(/[\\/]+$/, '')}\\Temp`
  }
  if (tempDir) {
    setIfMissing('TEMP', tempDir)
    setIfMissing('TMP', tempDir)
  }
  return env
}

/**
 * 按本机逻辑核心数推导给 dsh 子进程的 libuv 线程池大小（UV_THREADPOOL_SIZE）：
 * Node 默认只有 4 个线程，并发扫目录、读插件、DNS 解析或加解密时容易排队；
 * 至少提到 8、上限封顶 16，兼顾并发 I/O 与子进程线程栈开销。
 */
export function recommendedThreadpoolSize(cores = osAvailableParallelism()) {
  const count = Number(cores)
  if (!Number.isFinite(count) || count <= 0) return 8
  return Math.min(16, Math.max(8, Math.floor(count)))
}

/**
 * 按 dsh 版本隔离的 V8 字节码编译缓存目录（落在 DATA/compile-cache/<版本>）。
 * 放在版本目录之外，避免被版本体积统计、pnpm 依赖优化扫进去；卸载/清理版本时同步删掉。
 */
export function compileCacheDir(dataDir, version) {
  const base = String(dataDir || '').trim()
  const raw = String(version || '').trim()
  if (!base || !raw) return ''
  const safe = raw.replace(/[^0-9A-Za-z._-]/g, '_')
  if (!safe || safe === '.' || safe === '..') return ''
  return join(base, 'compile-cache', safe)
}

/**
 * 解析 dsh `engines.node` 的最低版本下限（`>=x.y.z`、`^x.y.z` 或以 `||` 拼接的多段范围，
 * 例如 dsh 0.2.3-alpha.2+ 的 `^24.22.3 || >=26.13.1` → `24.22.3`）。
 * 任意分支不是可识别的 `>=x.y.z` / `^x.y.z` 时返回空串，避免拿不认识的写法瞎下结论。
 */
export function parseNodeRange(range) {
  const text = String(range || '').trim()
  if (!text) return ''
  let lowest = ''
  for (const rawBranch of text.split('||')) {
    const match = /^(?:>=|\^)\s*(\d+\.\d+\.\d+)$/.exec(rawBranch.trim())
    if (!match) return ''
    const ver = match[1]
    if (!lowest || cmpVer(parseVer(ver), parseVer(lowest)) < 0) lowest = ver
  }
  return lowest
}

/**
 * 构建运行时环境服务（封装 pnpm store 探测缓存、Node 版本缓存、DSH_HOME 缓存与 shim 写入）。
 */
export function createRuntimeEnvService(deps = {}) {
  const root = deps.root || ''
  const appDir = deps.appDir || APP_DIR
  const workerCompat = deps.workerCompat || ''
  const fileManager = deps.fileManager || defaultFileManager
  const isWindows = deps.isWindows ?? IS_WINDOWS
  const inElectron = deps.inElectron ?? IN_ELECTRON
  const runtimeNode = deps.runtimeNode || RUNTIME_NODE
  const runtimeNodeEnv = deps.runtimeNodeEnv || RUNTIME_NODE_ENV
  const hasInjectedExecFile = typeof deps.execFile === 'function'
  const hasInjectedSpawnSync = typeof deps.spawnSync === 'function'
  const getExecFile = () => (hasInjectedExecFile ? deps.execFile : nodeExecFile)
  const getSpawnSync = () => (hasInjectedSpawnSync ? deps.spawnSync : nodeSpawnSync)
  const loadSettingsSync = deps.loadSettingsSync || defaultLoadSettingsSync
  const currentRegistry = deps.currentRegistry || defaultCurrentRegistry
  const proxyEnv = deps.proxyEnv || defaultProxyEnv
  const getDataDir = deps.getDataDir || (() => '')
  const getPort = deps.getPort || (() => 0)
  const getProfileName = deps.getProfileName || (() => 'web')
  const getHost = deps.getHost || (() => ({}))
  const homeDir = deps.homeDir || (() => '')
  const profileDirOf = deps.profileDirOf || ((p) => join(homeDir(), 'profiles', p))
  const binPath = deps.binPath || (() => '')
  const scanInstalled = deps.scanInstalled || (() => [])
  const nodeOptionsPath = deps.nodeOptionsPath || ((t) => String(t))
  const decodeProcessOutput = deps.decodeProcessOutput || ((bytes) => Buffer.from(bytes).toString('utf8'))
  const pushLog = deps.pushLog || (() => {})

  const pnpmStoreCache = new Map()
  const nodeVersionCache = new Map()
  let userDshHomeCache = null
  let userDshHomeInFlight = null
  let userDshHomeGeneration = 0

  function hasCommand(dir, name) {
    return fileManager.hasCommand(dir, name)
  }

  /**
   * 直接问 pnpm：优先跑它自己的 `bin/pnpm.cjs`（npm 装的布局都长这样，连 node 都不用猜），
   * 否则把该目录顶到 PATH 最前面按命令名找 —— 独立安装器那种 `pnpm.exe` 走这条。
   */
  function probeStoreVersion(dir) {
    const cli = join(dir, 'node_modules', 'pnpm', 'bin', 'pnpm.cjs')
    const [command, args] = existsSync(cli)
      ? [runtimeNode, [cli, 'store', 'path']]
      : process.platform === 'win32'
        ? ['cmd', ['/c', 'pnpm', 'store', 'path']]
        : ['pnpm', ['store', 'path']]
    return new Promise((resolvePromise) => {
      getExecFile()(command, args, {
        cwd: dir,
        timeout: 20_000,
        windowsHide: true,
        env: { ...process.env, ...runtimeNodeEnv, PATH: `${dir}${delimiter}${process.env.PATH || ''}` },
      }, (error, stdout) => {
        resolvePromise(error ? '' : basename(String(stdout).trim().replace(/\\/g, '/')))
      })
    })
  }

  /** 问一个 pnpm 目录自己用哪个 store，取末段（v3/v10/v11…）。问不到就是空串；仅缓存有效结果。 */
  function pnpmStoreVersion(dir) {
    if (!pnpmStoreCache.has(dir)) {
      const pending = Promise.resolve()
        .then(() => probeStoreVersion(dir))
        .then((version) => {
          // 探测超时或失败返回空串时驱逐缓存，避免整个生命周期内一直跳过可用 pnpm
          if (!version && pnpmStoreCache.get(dir) === pending) pnpmStoreCache.delete(dir)
          return version
        }, (error) => {
          if (pnpmStoreCache.get(dir) === pending) pnpmStoreCache.delete(dir)
          throw error
        })
      pnpmStoreCache.set(dir, pending)
    }
    return pnpmStoreCache.get(dir)
  }

  /**
   * 候选里哪个 pnpm 的 store 跟 profile 记的对得上（返回目录）；一个都对不上就返回空串，
   * 调用方回退到「系统的优先」。probe 可换，便于测试。
   */
  async function pickPnpmDir(candidates, wanted, probe = pnpmStoreVersion) {
    if (!wanted) return ''
    for (const dir of candidates) {
      if (await probe(dir) === wanted) return dir
    }
    return ''
  }

  /** 系统 PATH 里最靠前的那个带 pnpm 的目录。 */
  function systemPnpmDir() {
    const parts = String(process.env.PATH || '').split(delimiter).filter(Boolean)
    return parts.find((item) => hasCommand(item, 'pnpm')) || ''
  }

  /** 桌面外壳可能继承旧 PATH；补查安装包内置工具链（resources/node / 旧版 resources/core/node）及已安装工具固定位置，用户 PATH 仍优先。 */
  function pnpmCandidates(pathValue, env = process.env, baseRoot = root) {
    const installerNode = process.resourcesPath ? join(process.resourcesPath, 'node') : ''
    const legacyBundledCoreNode = process.resourcesPath ? join(process.resourcesPath, 'core', 'node') : ''
    const candidates = [
      ...String(pathValue || '').split(delimiter).filter(Boolean),
      ...(installerNode ? [installerNode] : []),
      ...(legacyBundledCoreNode ? [legacyBundledCoreNode] : []),
      join(baseRoot, 'node'),
    ]
    if (env.PNPM_HOME) candidates.push(env.PNPM_HOME)
    if (env.APPDATA) candidates.push(join(env.APPDATA, 'npm'))
    if (env.LOCALAPPDATA) candidates.push(join(env.LOCALAPPDATA, 'pnpm'), join(env.LOCALAPPDATA, 'Programs', 'DSH', 'node'))
    return [...new Set(candidates)].filter((dir) => hasCommand(dir, 'pnpm'))
  }

  /**
   * 这份 profile 的插件操作该让哪个 pnpm 排最前。挑不出来就返回空串（排序回到「系统优先」），
   * 并把手上两边的 store 版本写进日志 —— 否则用户只能看到 pnpm 那句英文错。
   */
  async function preferredPnpmDir(profile) {
    const wanted = profileStoreVersion(profileDirOf(profile))
    const system = systemPnpmDir()
    const candidates = pnpmCandidates(process.env.PATH)
    const picked = await pickPnpmDir(candidates, wanted)
    if (picked) {
      // 只有「跟老规矩不一样」时才值得记一笔：系统那份仍然优先，改用它自己那份才是新行为
      if (picked !== system) pushLog(`[插件] 这个配置记的是 store ${wanted}，系统那份 pnpm 对不上，改用 ${picked} 里的`)
      return picked
    }
    if (!wanted || !candidates.length) return ''
    const have = []
    for (const dir of candidates) have.push((await pnpmStoreVersion(dir)) || '?')
    pushLog(`[插件] 这个配置记的是 store ${wanted}，机器上的 pnpm 是 ${have.join(' / ')}；若 pnpm 报 ERR_PNPM_UNEXPECTED_STORE 就是这个原因`)
    return ''
  }

  /**
   * 当前版本自己的命令行入口目录（node_modules/.bin，里面有 dsh / cordis 这些 shim）。
   * 从 bin 路径往上找 node_modules，兼容「启动器装的版本」和「系统装的 dsh」两种布局。
   */
  function versionBinDir(version) {
    let dir = dirname(binPath(version))
    for (let i = 0; i < 5; i += 1) {
      if (basename(dir) === 'node_modules') return join(dir, '.bin')
      if (dir === dirname(dir)) break
      dir = dirname(dir)
    }
    return ''
  }

  /** 相同内容就不重写：每次 spawnDsh 都会调 writeDshShims，Windows 下反复写 .cmd 会白白触发 Defender 扫描。 */
  function writeIfChanged(file, content) {
    try {
      if (readFileSync(file, 'utf8') === content) return
    } catch { /* 文件不存在或读不了：按需写入 */ }
    writeFileSync(file, content)
  }

  /**
   * 写一份「跟着启动器当前版本走」的 dsh 命令行入口，同时补齐 AI 控制面 dshx 入口。
   * 打包后的 node 就是 Electron 本体，shim 里要带上 ELECTRON_RUN_AS_NODE，否则 Electron 会按 GUI 起。
   */
  function writeDshShims(version, options = {}) {
    const target = options.dir ?? join(getDataDir(), '.bin')
    const bin = options.bin ?? binPath(version)
    if (!existsSync(bin)) return ''
    try {
      mkdirSync(target, { recursive: true })
      const node = runtimeNode
      const asNode = Boolean(runtimeNodeEnv.ELECTRON_RUN_AS_NODE)
      writeIfChanged(join(target, 'dsh.cmd'), `@ECHO off\r\n${asNode ? 'SET "ELECTRON_RUN_AS_NODE=1"\r\n' : ''}"${node}" "${bin}" %*\r\n`)
      const sh = join(target, 'dsh')
      writeIfChanged(sh, `#!/bin/sh\n${asNode ? 'ELECTRON_RUN_AS_NODE=1 ' : ''}exec "${node}" "${bin}" "$@"\n`)
      try {
        chmodSync(sh, 0o755)
      } catch { /* Windows 上无所谓 */ }
    } catch {
      return ''
    }
    writeDshxShims({ dir: target })
    return target
  }

  /**
   * 写一份 dshx CLI 命令行入口（AI 代理控制面），与 dsh 共用启动器运行时节点与 .bin 目录。
   * 独立于已安装的 dsh 版本，启动器一就绪就能让子进程和系统 PATH 里的 AI 直接调用 `dshx`。
   */
  function writeDshxShims(options = {}) {
    const target = options.dir ?? join(getDataDir(), '.bin')
    const bin = options.bin ?? join(root, 'cli.js')
    if (!existsSync(bin)) return ''
    try {
      mkdirSync(target, { recursive: true })
      const node = runtimeNode
      const asNode = Boolean(runtimeNodeEnv.ELECTRON_RUN_AS_NODE)
      writeIfChanged(join(target, 'dshx.cmd'), `@ECHO off\r\n${asNode ? 'SET "ELECTRON_RUN_AS_NODE=1"\r\n' : ''}"${node}" "${bin}" %*\r\n`)
      const sh = join(target, 'dshx')
      writeIfChanged(sh, `#!/bin/sh\n${asNode ? 'ELECTRON_RUN_AS_NODE=1 ' : ''}exec "${node}" "${bin}" "$@"\n`)
      try {
        chmodSync(sh, 0o755)
      } catch { /* Windows 上无所谓 */ }
    } catch {
      return ''
    }
    return target
  }

  /** 系统 PATH 里那份 dsh shim 放哪儿：固定目录，和「版本目录」可配置这件事解耦。 */
  function systemBinDir() {
    return join(appDir, 'bin')
  }

  /** 读/写用户级 PATH（Windows：HKCU\Environment，按 REG_EXPAND_SZ 原样写，不展开变量）。 */
  function readUserPath() {
    // 不传 encoding: 'utf8'，让 decodeProcessOutput 按中文 Windows 的本地代码页解码，避免写回时把中文路径变成 U+FFFD
    const out = getSpawnSync()('reg', ['query', 'HKCU\\Environment', '/v', 'Path'], { windowsHide: true })
    if (out.status !== 0) return ''
    const text = out.stdout ? decodeProcessOutput(out.stdout) : ''
    const line = text.split(/\r?\n/).find((item) => /\bPath\b\s+REG_/i.test(item))
    if (!line) return ''
    return line.replace(/^.*?REG_(?:EXPAND_)?SZ\s+/i, '').trim()
  }

  function writeUserPath(value) {
    const out = getSpawnSync()('reg', ['add', 'HKCU\\Environment', '/v', 'Path', '/t', 'REG_EXPAND_SZ', '/d', value, '/f'], { encoding: 'utf8', windowsHide: true })
    return out.status === 0
  }

  /**
   * 把 dsh 的 shim 目录加进/移出用户 PATH。Windows 走 HKCU\Environment 的 Path；
   * 其他平台不改用户的环境（mac 的 PATH 在 shell 配置里，交给用户自己加）。
   */
  function applySystemPath(enabled) {
    const dir = systemBinDir()
    if (!isWindows) {
      return { ok: false, dir, message: manualPathMessage(enabled, dir) }
    }
    const next = pathWithEntry(readUserPath(), dir, enabled)
    if (!writeUserPath(next)) return { ok: false, dir, message: '写用户 PATH 失败（注册表 HKCU\\Environment 不可写？）' }
    pushLog(enabled ? `已把 ${dir} 加到用户 PATH（新开的终端生效）` : `已把 ${dir} 从用户 PATH 移除`)
    return { ok: true, dir }
  }

  function parseUserDshHomeOutput(stdoutRaw) {
    const stdout = typeof stdoutRaw === 'string' ? stdoutRaw : (stdoutRaw ? decodeProcessOutput(stdoutRaw) : '')
    const line = stdout.split(/\r?\n/).find((item) => /\bDSH_HOME\b\s+REG_/i.test(item))
    if (!line) return ''
    const raw = line.replace(/^.*?REG_(?:EXPAND_)?SZ\s+/i, '').trim()
    if (!raw) return ''
    try { return safeDshHome(raw) } catch { return isAbsolute(raw) ? resolve(raw) : raw }
  }

  /** 读当前用户环境变量 DSH_HOME（Windows 读 HKCU\Environment；其他平台返回空串）。 */
  function readUserDshHome() {
    if (!isWindows) return ''
    const out = getSpawnSync()('reg', ['query', 'HKCU\\Environment', '/v', 'DSH_HOME'], { windowsHide: true })
    if (out.status !== 0) return ''
    return parseUserDshHomeOutput(out.stdout)
  }

  /** 异步读取用户环境变量 DSH_HOME（不阻塞事件循环；测试仅注入/mock spawnSync 时自动回退到同步读以尊重 mock）。 */
  function readUserDshHomeAsync() {
    if (!isWindows) return Promise.resolve('')
    const activeSpawnSync = getSpawnSync()
    const activeExecFile = getExecFile()
    const spawnSyncMocked = hasInjectedSpawnSync || Boolean(activeSpawnSync?.mock)
    const execFileMocked = hasInjectedExecFile || Boolean(activeExecFile?.mock)
    if (spawnSyncMocked && !execFileMocked) {
      return Promise.resolve().then(() => readUserDshHome())
    }
    return new Promise((resolvePromise) => {
      try {
        activeExecFile('reg', ['query', 'HKCU\\Environment', '/v', 'DSH_HOME'], {
          encoding: 'buffer',
          timeout: 5000,
          windowsHide: true,
        }, (error, stdout) => {
          if (error) {
            resolvePromise('')
            return
          }
          resolvePromise(parseUserDshHomeOutput(stdout))
        })
      } catch {
        resolvePromise('')
      }
    })
  }

  /** 取已缓存的用户环境变量 DSH_HOME；需要与系统同步时传 { refresh: true }。 */
  function currentUserDshHome({ refresh = false } = {}) {
    if (refresh || userDshHomeCache === null) {
      userDshHomeGeneration += 1
      userDshHomeInFlight = null
      userDshHomeCache = readUserDshHome()
    }
    return userDshHomeCache
  }

  /** 异步取用户环境变量 DSH_HOME（并发复用同一次注册表探测，且不覆盖后发生的写入；nonBlocking=true 时冷缓存立即返回并后台预热）。 */
  async function currentUserDshHomeAsync({ refresh = false, nonBlocking = false, onResolved = null } = {}) {
    if (!refresh && userDshHomeCache !== null) return userDshHomeCache
    if (!userDshHomeInFlight) {
      const gen = userDshHomeGeneration
      const pending = Promise.resolve()
        .then(() => readUserDshHomeAsync())
        .then((value) => {
          if (gen === userDshHomeGeneration) {
            const changed = userDshHomeCache !== value
            userDshHomeCache = value
            if (changed && typeof onResolved === 'function') onResolved(value)
            return value
          }
          return userDshHomeCache ?? value
        })
        .finally(() => {
          if (userDshHomeInFlight === pending) userDshHomeInFlight = null
        })
      userDshHomeInFlight = pending
    }
    if (nonBlocking && !refresh) return ''
    return userDshHomeInFlight
  }

  /**
   * 把指定的用户目录写入（或传空串移除）系统用户级环境变量 DSH_HOME，
   * 方便外部软件（如 Magpie）直接读取当前环境目录。
   */
  function applyUserDshHome(dir) {
    const target = dir ? safeDshHome(dir) : ''
    if (!isWindows) {
      return {
        ok: false,
        home: target,
        mode: 'manual',
        command: manualDshHomeCommand(target),
        message: manualDshHomeMessage(target),
      }
    }
    if (target) {
      const out = getSpawnSync()('reg', ['add', 'HKCU\\Environment', '/v', 'DSH_HOME', '/t', 'REG_SZ', '/d', target, '/f'], { encoding: 'utf8', windowsHide: true })
      if (out.status !== 0) {
        return { ok: false, home: currentUserDshHome(), mode: 'automatic', message: '写用户环境变量 DSH_HOME 失败（注册表 HKCU\\Environment 不可写？）' }
      }
      userDshHomeGeneration += 1
      userDshHomeInFlight = null
      userDshHomeCache = target
      pushLog(`已把用户环境变量 DSH_HOME 设为 ${target}（新开的终端或重新读取用户变量后生效）`)
      return { ok: true, home: target, mode: 'automatic' }
    }
    if (currentUserDshHome({ refresh: true })) {
      const out = getSpawnSync()('reg', ['delete', 'HKCU\\Environment', '/v', 'DSH_HOME', '/f'], { encoding: 'utf8', windowsHide: true })
      if (out.status !== 0) {
        return { ok: false, home: currentUserDshHome(), mode: 'automatic', message: '移除用户环境变量 DSH_HOME 失败（注册表 HKCU\\Environment 不可写？）' }
      }
    }
    userDshHomeGeneration += 1
    userDshHomeInFlight = null
    userDshHomeCache = ''
    pushLog('已移除用户环境变量 DSH_HOME')
    return { ok: true, home: '', mode: 'automatic' }
  }

  function withBundledRuntime(pathValue, preferredPnpm = '') {
    const installerNode = process.resourcesPath ? join(process.resourcesPath, 'node') : ''
    const legacyBundledCoreNode = process.resourcesPath ? join(process.resourcesPath, 'core', 'node') : ''
    const localNode = join(root, 'node')
    // 桌面安装包内置的 npm/pnpm 兜底工具链留在安装包原地（resources/node，兼容旧版 resources/core/node），
    // 不随 dsh-x-core 下载、也不重复拷贝到用户目录；源码运行则回退到 runtimeNode 所在目录。
    const hasTools = (dir) => Boolean(dir) && existsSync(join(dir, 'node_modules', 'pnpm', 'package.json'))
    const hasShim = (dir) => Boolean(dir) && hasCommand(dir, 'node')
    const dir = hasTools(installerNode)
      ? installerNode
      : hasTools(legacyBundledCoreNode)
        ? legacyBundledCoreNode
        : hasTools(localNode)
          ? localNode
          : (hasShim(installerNode) ? installerNode : hasShim(localNode) ? localNode : dirname(runtimeNode))
    // 原 PATH 已经完整保留，只补固定位置；再筛整条 PATH 会重复探测每个目录的 pnpm 后缀。
    const parts = [...String(pathValue).split(delimiter).filter(Boolean), ...pnpmCandidates('')]
    return orderRuntimePaths(parts, dir, preferredPnpm, hasCommand).join(delimiter)
  }

  /** 问一个 node 可执行文件的版本（`v24.9.0` → `24.9.0`）；失败结果也短缓存，坏路径不再每次设置页都卡满 5s。 */
  function nodeVersionOf(file) {
    if (!file) return ''
    const hit = nodeVersionCache.get(file)
    if (hit && (!hit.isEmpty || Date.now() - hit.at < 60_000)) return hit.version
    // 指向当前 Node 进程本身时直接读 process.versions.node，省一次同步 spawnSync
    if (!inElectron && fileManager.samePath(file, process.execPath) && process.versions?.node) {
      nodeVersionCache.set(file, { version: process.versions.node, isEmpty: false, at: Date.now() })
      return process.versions.node
    }
    let version = ''
    try {
      const out = getSpawnSync()(file, ['--version'], { encoding: 'utf8', timeout: 5000, windowsHide: true })
      const match = /^v?(\d+\.\d+\.\d+)/.exec(String(out.stdout || '').trim())
      if (match) version = match[1]
    } catch { /* 不是 node / 跑不起来 */ }
    nodeVersionCache.set(file, { version, isEmpty: !version, at: Date.now() })
    return version
  }

  function clearNodeVersionCache() {
    nodeVersionCache.clear()
  }

  /** 已装版本里所有合法的 Node 版本要求（用于既展示最低版本，又按完整 SemVer 范围精确校验）。 */
  function nodeRequirementsForInstalled() {
    const ranges = []
    let best = ''
    for (const version of scanInstalled()) {
      try {
        const file = join(dirname(binPath(version)), '..', 'package.json')
        const raw = String(JSON.parse(readFileSync(file, 'utf8')).engines?.node || '').trim()
        const min = parseNodeRange(raw)
        if (!min) continue
        ranges.push(raw)
        if (!best || cmpVer(parseVer(min), parseVer(best)) > 0) best = min
      } catch { /* 读不到就不算 */ }
    }
    return { requirement: best, ranges }
  }

  /**
   * 已装版本里最高的 Node 要求（dsh 的 package.json engines.node）。系统 node 低于它时设置页要
   * 提醒：dsh 自己不拦版本，报错会出现在别处，很难看出是 node 太老。
   */
  function nodeRequirementForInstalled() {
    return nodeRequirementsForInstalled().requirement
  }

  /**
   * 设置页「运行 dsh 的 Node」要显示的一切：配置值、现在生效的那个、系统里找到的那个。
   * Linux 安装包带独立 Node：不能再用 ELECTRON_RUN_AS_NODE 来判断是否选了「启动器自带」。
   * 源码运行（node start.js）时 dsh 就是用启动它的那个 node，这个设置没有意义（selectable=false）。
   */
  function nodeRuntimeView(stored) {
    const configured = safeNodeRuntime(stored.nodeRuntime)
    const configuredPath = safeSystemNodePath(stored.systemNodePath)
    const systemPath = findSystemNode(configuredPath)
    const system = systemPath ? { path: systemPath, version: nodeVersionOf(systemPath) } : null
    const bundledPath = (inElectron && process.env.DSH_BUNDLED_NODE) || process.execPath
    const bundled = {
      path: bundledPath,
      version: fileManager.samePath(bundledPath, process.execPath) ? process.versions.node : nodeVersionOf(bundledPath),
    }
    const bundledActive = inElectron && fileManager.samePath(runtimeNode, bundledPath)
    const effective = !inElectron
      ? { kind: 'system', path: process.execPath, version: process.versions.node }
      : bundledActive
        ? { kind: 'bundled', ...bundled }
        : { kind: 'system', path: runtimeNode, version: nodeVersionOf(runtimeNode) }
    const { requirement, ranges } = nodeRequirementsForInstalled()
    const pending = inElectron && (configured !== effective.kind
      || (configured === 'system' && system && !fileManager.samePath(effective.path, system.path)))
    const below = (version) => Boolean(
      version && ranges.some((range) => !satisfiesRange(version, range, { includePrerelease: false })),
    )
    return {
      selectable: inElectron,
      configured,
      configuredPath,
      bundled,
      system,
      effective,
      pending,
      requirement,
      systemTooOld: below(system?.version),
      effectiveTooOld: below(effective.version),
    }
  }

  /**
   * dsh 子进程与 AI 修复命令共用的环境变量（AI 靠这些变量拼出正确的 dsh 命令）。
   * @param options.profile 这次启动/操作实际使用的 profile（多开时不能回退全局默认 PROFILE_NAME）
   * @param options.pnpmDir 这次要让哪个 pnpm 目录排最前（插件操作按 profile 的 store 挑，见 preferredPnpmDir）
   */
  function dshEnv(version, options = {}) {
    const home = homeDir()
    const profileName = (typeof options.profile === 'string' && options.profile.trim())
      ? options.profile.trim()
      : getProfileName()
    const host = getHost()
    const workerCompatExists = workerCompat && existsSync(workerCompat)
    const cliEntry = join(root, 'cli.js')
    const hasUserThreadpool = Boolean(String(process.env.UV_THREADPOOL_SIZE || '').trim())
    const cacheDir = process.env.DSH_PERF_COMPILE_CACHE === '0'
      || String(process.env.NODE_DISABLE_COMPILE_CACHE || '').trim() === '1'
      || String(process.env.NODE_COMPILE_CACHE || '').trim()
      ? ''
      : compileCacheDir(getDataDir(), version)
    const env = ensureWindowsSystemEnv({
      ...process.env,
      // 打包后 RUNTIME_NODE 是 Electron 本体：子进程带这个变量才会按 node 跑（见 platform.js）
      ...runtimeNodeEnv,
      // 调大 libuv 线程池（必须在子进程启动前通过 env 传入，libuv 初始化后再改无效）；用户已显式配置时不覆盖。
      ...(!hasUserThreadpool ? { UV_THREADPOOL_SIZE: String(recommendedThreadpoolSize()) } : {}),
      // 按 dsh 版本隔离 V8 编译缓存：通过内部变量交给 perf/register.mjs 调用 enableCompileCache 后即删，
      // 不直接传 NODE_COMPILE_CACHE，避免 agent 在 shell 里跑用户项目 node 时反向污染缓存目录。
      ...(cacheDir ? { DSH_X_COMPILE_CACHE_DIR: cacheDir } : {}),
      DSH_HOME: home,
      DSH_NODE: runtimeNode,
      DSH_BIN: binPath(version),
      DSH_VERSION: version,
      DSH_PROFILE: profileName,
      ...(existsSync(cliEntry) ? { DSH_X_CLI: cliEntry } : {}),
      // 只给官方市场 schema 提供缺省值；用户保存过的 indexes（包括空数组）始终优先。
      DSH_X_PLUGIN_MARKET_SOURCES: JSON.stringify(safePluginMarketSources(loadSettingsSync().pluginMarketSources)),
      // 插件桌面 API 的发现信息：管理页端口每次启动可能顺延，插件不许硬编码 3780。
      // DSH_X_DESKTOP 只在真外壳接上 host.desktop 时给（浏览器模式 / 旧外壳没有），
      // 插件据此静默降级，不必先发一次注定 503 的请求。
      DSH_X_MANAGER_URL: `http://127.0.0.1:${getPort()}`,
      DSH_X_INSTANCE_KEY: `${version}@${profileName}`,
      ...(host.desktop ? { DSH_X_DESKTOP: '1' } : {}),
      // 只有「必须被 dsh 起的 worker 线程继承」的东西留在这里：worker 的 execArgv 是空的，
      // 命令行参数传不进去，只能靠 NODE_OPTIONS（路径写法见 nodeOptionsPath）。
      NODE_OPTIONS: [
        process.env.NODE_OPTIONS,
        workerCompatExists ? `--require ${nodeOptionsPath(workerCompat)}` : '',
      ].filter(Boolean).join(' '),
      npm_config_ignore_workspace_root_check: 'true',
      // 下载源也传给 dsh 子进程：插件安装/升级是 dsh 自己跑 pnpm，全链路与启动器保持同一源；
      // 支持单次调用通过 options.registry 显式覆盖（镜像源未同步时自动回退官方源重试）。
      npm_config_registry: options.registry || currentRegistry(),
      ...proxyEnv(),
      // 末尾追加两个目录：先是启动器写的 dsh shim（node 写死成启动器自己的），再是版本自己的 .bin。
      PATH: withVersionBin(withBundledRuntime(process.env.PATH || '', options.pnpmDir), join(getDataDir(), '.bin'), versionBinDir(version)),
    }, { isWindows })
    if (!cacheDir) delete env.DSH_X_COMPILE_CACHE_DIR
    return env
  }

  return {
    dshEnv,
    pnpmStoreVersion,
    pickPnpmDir,
    pnpmCandidates,
    preferredPnpmDir,
    versionBinDir,
    writeDshShims,
    writeDshxShims,
    systemBinDir,
    applySystemPath,
    readUserDshHome,
    readUserDshHomeAsync,
    currentUserDshHome,
    currentUserDshHomeAsync,
    applyUserDshHome,
    withBundledRuntime,
    nodeVersionOf,
    clearNodeVersionCache,
    nodeRequirementForInstalled,
    nodeRuntimeView,
  }
}
