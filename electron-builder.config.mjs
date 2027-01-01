import { join } from 'node:path'

/**
 * electron-builder 配置：外壳/Electron 的自更新交给 electron-updater。
 *
 * 安装包同时带外壳与基线核心：
 * - resources/app（release/shell-stage）：外壳，版本 = shell/package.json
 * - resources/core（release/core-stage）：当前版本核心，新装或离线环境直接离线播种到用户目录 core/current
 *   （见 shell/core-seed.mjs）；老用户已有兼容且更新的 core/current 时绝不覆盖。
 *
 * 两个通道各自更新自己那层：
 * - 外壳/Electron：electron-updater（NSIS/dmg/AppImage），外壳有变动时才重出安装包
 * - 核心：npm（dsh-x-core / core-npm.js），纯核心发版只推 npm，换用户目录的 core/current
 *
 * asar: false：dsh 子进程和 compat/perf 钩子要按真实路径读文件，asar 里读不到。
 * 签名：Windows 暂不签名（SmartScreen 会警告）；macOS 没有 Developer ID 时用 ad-hoc 签名
 * （identity: '-'），否则未签名的 arm64 包会被 Gatekeeper 判成「已损坏」，连启动都不行。
 * mac 只出 dmg，不打包 zip（也就没有 latest-mac.yml）；以后拿到 Developer ID，把 zip 目标
 * 加回来，并放开 shell/updater.mjs 里的 mac 限制。
 *
 * 发布资产统一命名：DSH-X-<版本>-<平台>-<架构>.<扩展名>，架构一律用 Node 的 x64 / arm64。
 * electron-builder 的 ${arch} 在 AppImage 上展开成 x86_64、deb 上展开成 amd64，同一份 x64 包
 * 会出现两种写法；Linux 目标本来就按打包机架构出包（见 linux.target 的注释），
 * 直接用 process.arch 当标签，两种格式就一致了。交叉编译（--arm64 跑在 x64 上）不支持，
 * 配置里也没有任何 target 钉架构，所以 process.arch 就是实际产出的架构。
 */
const LINUX_ARCH = process.arch
// CI 的 macos 矩阵按架构拆成 arm64 / x64 两台 runner，通过 DSH_MAC_ARCH 让每台只出对应架构 dmg，
// 避免 target.arch 写死双架构后既重复打包又只能单点上传（v0.2.1-rc.6 因 arm64 被取消导致两份 dmg 全缺）；
// 未设置时默认同时出 ['arm64', 'x64']，兼容本地手工打包与默认配置校验。
const MAC_ARCHES = process.env.DSH_MAC_ARCH === 'arm64' || process.env.DSH_MAC_ARCH === 'x64'
  ? [process.env.DSH_MAC_ARCH]
  : ['arm64', 'x64']

export default {
  appId: 'io.github.yyh-001.dsh-x',
  productName: 'DSH-X',
  copyright: 'Copyright (C) 2026 yyh',
  directories: {
    app: 'release/shell-stage',
    output: 'release/eb',
    buildResources: 'src/assets',
  },
  asar: false,
  npmRebuild: false,
  // 最高压缩：NSIS 启用 LZMA Ultra Solid、Linux AppImage 从默认 gzip 切到 xz/zstd（直砍 ~35–42 MB）
  compression: 'maximum',
  files: ['**/*'],
  extraResources: [
    // 内置当前版本核心（release/core-stage → resources/core，不含 npm/pnpm，仅 ~8 MB）：
    // 新装或离线环境直接秒级播种到用户目录 core/current；老用户已有更新的 core/current 时绝不覆盖。
    { from: 'release/core-stage', to: 'core' },
    // electron-builder 的 createFilter 会硬编码跳过 matcher 根目录的 node_modules，
    // 必须单独把 core-stage/node_modules（ssh2 及其纯 JS 传递依赖）映射进去，否则 SSH 远端后端缺包。
    { from: 'release/core-stage/node_modules', to: 'core/node_modules' },
    // 桌面安装包内置的 npm / pnpm 兜底工具链（留在安装包原地 resources/node，不进 dsh-x-core，也不拷贝进用户目录）
    { from: 'release/node-stage', to: 'node' },
    { from: 'release/node-stage/node_modules', to: 'node/node_modules' },
  ],
  // 打包后、签名前裁剪 Electron 自带的多语言、软件渲染库以及内置工具链里非本平台的辅助二进制（详见 scripts/electron-prune.mjs）。
  // 用动态 import 保持配置顶层只依赖 node:path（见 test/linux-arm64-release.test.mjs）。
  async afterPack(context) {
    const { pruneBundledCoreForPlatform, pruneLocales, pruneMacElectron, pruneWinElectron } = await import('./scripts/electron-prune.mjs')
    let pruned = 0
    let nodeDir = ''
    if (context.electronPlatformName === 'darwin') {
      const appName = context.packager?.appInfo?.productFilename || 'DSH-X'
      const appRoot = join(context.appOutDir, `${appName}.app`)
      pruned += pruneMacElectron(appRoot)
      nodeDir = join(appRoot, 'Contents', 'Resources', 'node')
    } else if (context.electronPlatformName === 'win32') {
      pruned += pruneWinElectron(context.appOutDir)
      nodeDir = join(context.appOutDir, 'resources', 'node')
    } else if (context.electronPlatformName === 'linux') {
      // Linux 与 Windows 同为扁平 locales/*.pak；保留软件渲染（部分 Linux 虚拟机/无 GPU 环境会用到）
      pruned += pruneLocales(join(context.appOutDir, 'locales'), '.pak')
      nodeDir = join(context.appOutDir, 'resources', 'node')
    }
    if (nodeDir) {
      pruned += pruneBundledCoreForPlatform(nodeDir, {
        platform: context.electronPlatformName,
        arch: context.arch,
      })
    }
    if (pruned > 0) console.log(`已裁剪安装包运行时：省下 ${(pruned / 1048576).toFixed(1)} MB`)
  },
  publish: [
    {
      provider: 'github',
      owner: 'yyh-001',
      repo: 'DSH-X',
      releaseType: 'release',
    },
  ],
  win: {
    target: [{ target: 'nsis', arch: ['x64'] }],
    icon: join('src', 'assets', 'dsh.ico'),
    executableName: 'DSH',
    artifactName: 'DSH-X-${version}-win-x64.${ext}',
  },
  nsis: {
    oneClick: false,
    perMachine: false,
    allowElevation: false,
    allowToChangeInstallationDirectory: true,
    createDesktopShortcut: true,
    createStartMenuShortcut: true,
    shortcutName: 'DSH-X',
    uninstallDisplayName: 'DSH-X',
    deleteAppDataOnUninstall: false,
    runAfterFinish: true,
    include: join('scripts', 'nsis-installer.nsh'),
    installerIcon: join('src', 'assets', 'dsh.ico'),
    uninstallerIcon: join('src', 'assets', 'dsh.ico'),
  },
  mac: {
    target: [{ target: 'dmg', arch: MAC_ARCHES }],
    icon: join('src', 'assets', 'icon.png'),
    category: 'public.app-category.developer-tools',
    // Electron 44（Chromium 152）起 macOS 12 不再受支持；显式对齐，别只靠 Electron 自带
    // Info.plist 里的值——换 Electron 版本时这里会直接提醒改 README 和发版说明。
    minimumSystemVersion: '13.0',
    executableName: 'DSH',
    artifactName: 'DSH-X-${version}-mac-${arch}.${ext}',
    // 没有固定证书时用 ad-hoc 签名（'-'）；有证书的 tag 构建交给 electron-builder 自动发现
    identity: process.env.DSH_MAC_IDENTITY || (process.env.DSH_MAC_REQUIRE_SIGNED === '1' ? undefined : '-'),
    hardenedRuntime: false,
    gatekeeperAssess: false,
  },
  dmg: {
    title: 'DSH-X',
    // ULFO（Apple LZFSE，macOS 10.11+ 原生支持，我们最低要求 13.0）：体积小于 UDZO 且打包与挂载速度远快于 UDBZ
    format: 'ULFO',
    artifactName: 'DSH-X-${version}-mac-${arch}.${ext}',
  },
  linux: {
    // 不写 arch：electron-builder 按打包机的架构出包。CI 的 linux job 在 x64 与原生 arm64
    // runner 上各跑一次，各出各的；写死 ['x64', 'arm64'] 会让每台机器都交叉打另一份，
    // 两个 job 上传同名资产互相 clobber（mac dmg 踩过）。文件名里的 LINUX_ARCH 让两种架构
    // 互不重名，更新清单 electron-builder 自己按架构命名：x64 是 latest-linux.yml，
    // arm64 是 latest-linux-arm64.yml，electron-updater 也按 process.arch 去找。
    target: [
      // AppImage：单个文件、全发行版通用，也是 electron-updater 在 Linux 上唯一认的形态
      // （它靠 APPIMAGE 环境变量找到要替换的那个文件）。
      { target: 'AppImage' },
      // deb：给 Debian / Ubuntu 系一个装进系统、能从菜单启动、能被 apt 卸干净的包。
      // 代价是自更新断掉——deb 装出来的进程没有 APPIMAGE 变量，updater.mjs 那边会当不支持，
      // 用户得手动换包；核心那层（core/current）照旧走 npm，不受影响。
      { target: 'deb' },
    ],
    icon: join('src', 'assets', 'icon.png'),
    category: 'Development',
    executableName: 'DSH',
    artifactName: `DSH-X-\${version}-linux-${LINUX_ARCH}.\${ext}`,
    synopsis: 'DeepSeek Harness launcher',
    description: 'DeepSeek Harness 桌面启动器',
    // deb 的 Maintainer 字段是必填的，不填 electron-builder 直接报错。
    // 用 GitHub 的 noreply 地址，不把真实邮箱写进包元信息。
    maintainer: 'yyh <yyh@users.noreply.github.com>',
  },
  deb: {
    // 不写就是 Section: default；devel 让它在 apt 里归到开发工具，和 .desktop 的
    // Categories（linux.category: Development）对上。
    packageCategory: 'devel',
  },
}
