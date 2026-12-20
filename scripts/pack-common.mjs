import { spawnSync } from 'node:child_process'
import { createWriteStream, existsSync, readFileSync } from 'node:fs'
import { copyFile, cp, mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'

/** Windows/macOS/Linux 打包共用的部分：拷哪些文件、pnpm 从哪来。 */

export const ROOT = fileURLToPath(new URL('..', import.meta.url))
export const PKG = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
// 发行包只用来取 npm（软件本体已经改用 Electron 自带的 Node，不再发 node.exe）；
// 这份缓存还留着，是为了两个平台的构建脚本共用、并且能离线重打。
export const NODE_VERSION = process.env.DSH_NODE_VERSION || '24.22.3'
// 便携目录兜底的那份 pnpm：要读得动现代 profile —— lockfile 9.0、pnpm-workspace.yaml
// 里的设置（后者 pnpm 10.6 起才认）。store 主版本也跟着 pnpm 主版本走（8→v3、10→v10、
// 11/12→v11），8.x 那份拿到 v11 store 的 profile 上会以 ERR_PNPM_UNEXPECTED_STORE 拒绝一切安装。
export const PNPM_VERSION = process.env.DSH_PNPM_VERSION || '11.28.5'
export const VENDOR = join(ROOT, 'vendor')
export const NODE_MIRRORS = [
  'https://npmmirror.com/mirrors/node',
  'https://nodejs.org/dist',
]

/** 启动器自己的源码文件（安装目录顶层）。 */
const APP_FILES = [
  'start.js',
  'cli.js',
  'server.js',
  'instance-link.js',
  'lan-proxy.js',
  'device-auth.js',
  'qrcode.js',
  'remote-gateway.js',
  'tunnel-cloudflare.js',
  'remote-access.js',
  'app-version.js',
  'shell-release.js',
  'startup-diagnosis.js',
  'runtime-diagnostics.mjs',
  'repair-plan.js',
  'diagnostic-repair.js',
  'repair-actions.js',
  'repair-probe.mjs', 'optional-analytics-proof.js', 'repair-evidence.js',
  'repair-dependencies.js', 'repair-uninstall.mjs',
  'configuration-evidence.js', 'diagnostic-command-error.js',
  'log-writer.js',
  'registry.js',
  'settings.js',
  'capabilities.js',
  'manager-auth.js',
  'remote.js',
  'remote-core.js',
  'remote-profile.js',
  'ssh.js',
  'ssh-core.js',
  'ssh-config.js',
  'secret-store.js',
  'wsl.js',
  'wsl-scripts.js',
  'proxy.js',
  'platform.js',
  'electron-bin.js',
  'filemanager.js',
  'filemanager-base.js',
  'fs-utils.js',
  'storage-stats.js',
  'sessions.js',
  'profile-backups.js',
  'plugins.js',
  'pre-update.js',
  'desktop.js',
  'desktop-plugins.js',
  'curated-plugins.js',
  'curated-skills.js',
  'app-market.js',
  'recovery.js',
  'packs.js',
  'environments.js', 'environment-pack.js', 'environment-upstream.js',
  'pack-market.js',
  'plugin-market.js',
  'tool-markets.js',
  'zip.js',
  'mcp.js',
  'skills.js',
  'sync.js',
  'version.js',
  'zipfile.js',
  'core-npm.js',
  'apply-update.mjs',
  'plugin-tool.js',
  'reserved-profile-boot.mjs',
  'stdio-unblock.cjs',
  'package.json',
]
// 不装进安装包的 public 素材（文件留在仓库里备回滚；要重新启用就从这份名单去掉）
const SKIP_PUBLIC = new Set([
  'head-v2.png', 'accessories-v2.png', 'ear.png',
  // v3 设计稿仅供回看；运行时使用 v8 / v9，不把旧图带进安装包
  'head-v3.png', 'tuft-v3.png', 'bow-v3.png',
  // v7 换装（docs/mascot-design/compose-v7.py）后退役的原版素材
  'base.png', 'base-dark.png', 'base-dark-soft.png', 'tuft.svg', 'tuft-dark.svg', 'bow.svg', 'bow-dark.svg',
  // v8 排布（docs/mascot-design/prepare-v8.py）后退役的 v7 均匀倍率版
  'head-v7.png', 'tuft-v7.png', 'bow-v7.png', 'ear-v7.png',
  // 全套看板娘转为透明 WebP（.webp）后退役的 PNG 原稿（留在仓库备重制/回滚，不打进安装包）
  'head-v8.png', 'tuft-v8.png', 'bow-v8.png', 'ear-v8.png',
  'head-v9.png', 'tuft-v9.png', 'bow-v9.png', 'ear-v9.png',
  'style-big-fish.png', 'style-whale.png', 'style-sakura-cat.png', 'style-kitsune.png', 'style-cyber-fish.png',
  // 背景立绘已转为 WebP（background-character.webp），保留原 PNG 供壁纸导出与回滚、不打进安装包
  'background-character.png',
])

export function run(command, args, cwd = ROOT) {
  const result = spawnSync(command, args, { cwd, stdio: 'inherit', windowsHide: false })
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} failed`)
}

export async function download(url, dest, { timeoutMs = 120_000 } = {}) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
  if (!res.ok) throw new Error(`下载失败 HTTP ${res.status} ${url}`)
  const pending = `${dest}.${process.pid}.tmp`
  try {
    await pipeline(res.body, createWriteStream(pending))
    await rename(pending, dest)
  } finally {
    await rm(pending, { force: true })
  }
}

/** 依次试各个镜像下载 node 发行包的某个文件（CI 环境优先官方源，本地优先国内镜像）。 */
export async function downloadNodeFile(file, dest) {
  const mirrors = process.env.CI || process.env.GITHUB_ACTIONS ? [...NODE_MIRRORS].reverse() : NODE_MIRRORS
  let last
  for (const mirror of mirrors) {
    const url = `${mirror}/v${NODE_VERSION}/${file}`
    try {
      console.log(`下载 ${url}`)
      await download(url, dest)
      return
    } catch (error) {
      console.warn(`下载失败（${url}）：${error?.message || error}`)
      last = error
    }
  }
  throw last
}

/** 把启动器的源码和静态资源拷进 out（node 运行时和原生外壳由各平台自己放）。 */
/**
 * 文件管理的两套实现都随核心包发：核心 npm 包是跨平台的，运行时由
 * filemanager.js 用动态 import 选当前平台那一套；外壳才按平台分开。
 */
const FILE_MANAGERS = ['filemanager-windows.js', 'filemanager-mac.js', 'filemanager-linux.js']

/**
 * 核心层的内容与平台无关（除了 node/ 包装脚本，两套都由 pack.mjs 写进去）。
 * 安装包的外壳才按平台分开：Windows 出 NSIS，mac 出 dmg。
 *
 * 仓库里运行时都在 src/，这里把它摊平拷进 out：安装包 / npm 核心包里的布局
 * 仍然是 server.js 在根，旧版外壳按老路径加载不受影响。
 */
export async function copyAppFiles(out) {
  await mkdir(join(out, 'public'), { recursive: true })
  await mkdir(join(out, 'assets'), { recursive: true })
  for (const file of [...APP_FILES, ...FILE_MANAGERS]) {
    // package.json 留在仓库根（版本、devDependencies 都在这），打包时再单独抄进去
    const source = file === 'package.json' ? join(ROOT, file) : join(ROOT, 'src', file)
    await copyFile(source, join(out, file))
  }
  await cp(join(ROOT, 'src', 'public'), join(out, 'public'), {
    recursive: true,
    filter: (src) => !SKIP_PUBLIC.has(basename(src)),
  })
  await cp(join(ROOT, 'src', 'assets'), join(out, 'assets'), { recursive: true })
  await cp(join(ROOT, 'src', 'perf'), join(out, 'perf'), { recursive: true })
  await cp(join(ROOT, 'src', 'compat'), join(out, 'compat'), { recursive: true })
  for (const dir of ['routes', 'services', 'cli']) {
    const source = join(ROOT, 'src', dir)
    // 路由、服务与 CLI 子目录存在时递归拷进核心根，避免新增拆分模块后打包漏文件
    if (existsSync(source)) await cp(source, join(out, dir), { recursive: true })
  }
  // 整合包配方（packs/）：随安装包发，插件页的「内置整合包」就地安装，不用联网去 Release 拿。
  // 插件本身不随包发（仓库的 plugins/ 只是源码与发布源，插件都从 npm 装）。
  await cp(join(ROOT, 'src', 'packs'), join(out, 'packs'), { recursive: true })
  // 内置官方技能（dshx-cli）与精选技能兜底清单：随核心包发，联网优先拉 GitHub 最新清单，离线也能按实例一键安装。
  const builtinCliSkill = join(ROOT, 'skills', 'dshx-cli')
  if (existsSync(builtinCliSkill)) {
    await cp(builtinCliSkill, join(out, 'skills', 'dshx-cli'), { recursive: true })
  }
  const curatedSkillsManifest = join(ROOT, 'docs', 'curated-skills.json')
  if (existsSync(curatedSkillsManifest)) {
    await copyFile(curatedSkillsManifest, join(out, 'curated-skills.json'))
  }
  const appMarketManifest = join(ROOT, 'docs', 'app-market.json')
  if (existsSync(appMarketManifest)) {
    await copyFile(appMarketManifest, join(out, 'app-market.json'))
  }
}

const BLOAT_DIRS = new Set(['docs', 'man', 'test', 'tests', '__tests__', '.github'])
const BLOAT_FILE_RE = /\.(?:md|markdown|map|d\.ts|d\.cts|d\.mts|tsbuildinfo)$/i

/**
 * 清理随包依赖（npm / pnpm / ssh2 / electron-updater）里的文档、手册、类型声明与 sourcemap：
 * 保留 LICENSE*、package.json 和所有运行时代码，既缩小安装包，也减少上千个零碎文件拷贝。
 */
export async function prunePackageBloat(dir) {
  if (!existsSync(dir)) return
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (BLOAT_DIRS.has(entry.name.toLowerCase())) {
        await rm(full, { recursive: true, force: true })
      } else {
        await prunePackageBloat(full)
      }
    } else if (entry.isFile()) {
      if (BLOAT_FILE_RE.test(entry.name) && !/^license/i.test(entry.name)) {
        await rm(full, { force: true })
      }
    }
  }
}

/**
 * 把 npm 从解压好的 node 发行包拷进 nodeDir/node_modules。
 *
 * 只拷 npm：corepack 以前跟着 node.exe 一起发，现在 dsh 子进程用 Electron 自带的 Node，
 * corepack 又依赖 node 本体，带进来只会多 1MB 死代码。pnpm 由 copyPnpm 另外准备。
 */
export async function copyNpmModules(modulesSrc, nodeDir) {
  await mkdir(join(nodeDir, 'node_modules'), { recursive: true })
  const dest = join(nodeDir, 'node_modules', 'npm')
  await cp(join(modulesSrc, 'npm'), dest, { recursive: true })
  await prunePackageBloat(dest)
}

/**
 * `dsh plugin` 是 pnpm 的透传器，PATH 上没有 pnpm 就完全装不了插件。机器上有没有全局
 * pnpm 全看运气，所以便携目录自带一个，启动器再把它加进子进程 PATH。
 * 命令行包装（pnpm / pnpm.cmd）由各平台自己写。
 *
 * npmCli 是用来装 pnpm 的 npm-cli.js；pnpm 是纯 JS 包，在哪个平台装出来都一样。
 */
export async function copyPnpm(nodeDir, npmCli) {
  const target = join(nodeDir, 'node_modules', 'pnpm')
  if (pnpmVersionOf(target) === PNPM_VERSION) return
  const staging = join(VENDOR, 'pnpm')
  const staged = join(staging, 'node_modules', 'pnpm')
  if (pnpmVersionOf(staged) !== PNPM_VERSION) {
    console.log(`下载 pnpm@${PNPM_VERSION}`)
    await mkdir(staging, { recursive: true })
    await writeFile(join(staging, 'package.json'), JSON.stringify({
      name: 'pnpm-bootstrap',
      private: true,
      dependencies: { pnpm: PNPM_VERSION },
    }, null, 2))
    await rm(staged, { recursive: true, force: true })
    await rm(join(staging, 'package-lock.json'), { force: true })
    // CI runner（海外）优先官方源、本地优先国内镜像，单源失败自动回退另一源
    const registries = process.env.CI || process.env.GITHUB_ACTIONS
      ? ['https://registry.npmjs.org', 'https://registry.npmmirror.com']
      : ['https://registry.npmmirror.com', 'https://registry.npmjs.org']
    let lastError = null
    for (const registry of registries) {
      try {
        run(process.execPath, [npmCli, 'install',
          `--registry=${registry}`, '--ignore-scripts', '--no-package-lock', '--no-audit', '--no-fund'], staging)
        lastError = null
        break
      } catch (error) {
        console.warn(`从 ${registry} 安装 pnpm@${PNPM_VERSION} 失败：${error?.message || error}`)
        lastError = error
      }
    }
    if (lastError) throw lastError
  }
  // 整目录替换：合并拷贝会把上一个版本的残留文件（pnpm 11 起 dist 是分块的）留在里面
  await rm(target, { recursive: true, force: true })
  await cp(staged, target, { recursive: true })
  await prunePackageBloat(target)
}

/**
 * 目录里那份 pnpm 的版本，没有或读不出来就是空串。判定看版本号、不看文件在不在 ——
 * 否则换了版本常量，缓存里那份旧的还会被继续发出去。
 */
function pnpmVersionOf(dir) {
  try {
    return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version || ''
  } catch {
    return ''
  }
}
