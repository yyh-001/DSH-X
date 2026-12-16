import { existsSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Electron 运行时瘦身：砍掉用不上的东西再打包。
 *
 * 为什么值得做：Electron 44（Chromium 152）自带的 locale.pak 从「每种语言一份」变成
 * 「每种语言 × 语法性别（FEMININE/MASCULINE/NEUTER）」——mac 包里 .lproj 有 659 个目录、
 * 约 48 MB，而我们的界面只有中文和英文；另外 libvk_swiftshader 是「没有 GPU 时用 CPU 跑
 * Vulkan」的兜底，正常机器都有 Metal / D3D，只有极端环境（部分虚拟机、强制禁用 GPU）才用得到。
 * 两项加起来约 64 MB（未压缩），安装包大概能小 25 MB 上下。Windows 上 locales/*.pak 同理。
 *
 * 和 asar / 裁 node_modules 不同，这里只动 Electron 自己的资源，不碰 app 目录：
 * 多语言缺了就回落到英文，软件渲染缺了只是极端环境下起不来（需要时用
 * DSH_MAC_KEEP_SWIFTSHADER=1 / DSH_WIN_KEEP_SWIFTSHADER=1 打包保留）。
 */

/** 界面语言白名单：英文（含 en_GB / en-US 等变体）和简体中文。 */
const KEPT_LOCALES = new Set(['en', 'zh_CN'])

/** 从 .lproj / locale.pak 的文件名判断要不要留。 */
export function keepLocale(name) {
  // Windows 的 locale 是 locales/en-US.pak，macOS 是 *.lproj；统一去后缀、把 - 当 _ 再比
  const base = name.replace(/\.(lproj|pak)$/i, '').replace(/-/g, '_')
  if (KEPT_LOCALES.has(base)) return true
  // 英文的地区变体（en_GB、en_FEMININE…）都很小，一起留着，避免系统语言是英式英语时菜单变中文
  return base.startsWith('en_')
}

function pathSize(target) {
  let size = 0
  try {
    const info = statSync(target)
    if (!info.isDirectory()) return info.size
    for (const entry of readdirSync(target)) size += pathSize(join(target, entry))
  } catch {
    // 路径不存在/读不了就当 0：裁剪是尽力而为，不能因为它让打包失败
  }
  return size
}

function remove(target) {
  if (!existsSync(target)) return 0
  const size = pathSize(target)
  rmSync(target, { recursive: true, force: true })
  return size
}

/** 删掉目录里不认识的 .lproj / .pak（Chromium / Electron 的多语言资源）。返回省下的字节数。 */
export function pruneLocales(dir, extension = '.lproj') {
  if (!existsSync(dir)) return 0
  let removed = 0
  for (const entry of readdirSync(dir)) {
    if (!entry.toLowerCase().endsWith(extension) || keepLocale(entry)) continue
    removed += remove(join(dir, entry))
  }
  return removed
}

/**
 * macOS：Electron.app/Contents/Frameworks/Electron Framework.framework/Versions/A 下的
 * Resources/*.lproj 与 Libraries/libvk_swiftshader.dylib。
 * 只在签名之前调用（签名后改内容会让签名失效）。
 */
export function pruneMacElectron(appRoot, { keepSwiftshader = process.env.DSH_MAC_KEEP_SWIFTSHADER === '1' } = {}) {
  const framework = join(appRoot, 'Contents', 'Frameworks', 'Electron Framework.framework', 'Versions', 'A')
  let removed = pruneLocales(join(framework, 'Resources'))
  if (!keepSwiftshader) {
    removed += remove(join(framework, 'Libraries', 'libvk_swiftshader.dylib'))
    removed += remove(join(framework, 'Libraries', 'vk_swiftshader_icd.json'))
  }
  // packager 正常情况下会删掉这个占位应用，出现就顺手清掉
  removed += remove(join(appRoot, 'Contents', 'Resources', 'default_app.asar'))
  return removed
}

/**
 * Windows：<安装目录>/locales/*.pak、根上的 vk_swiftshader.dll / vk_swiftshader_icd.json、
 * 以及 DXC（DirectX 着色器编译器，dxcompiler.dll + dxil.dll，约 26 MB）。
 * 布局比 mac 平：要裁的东西直接在 Electron 发行包根目录。
 *
 * DXC 只被 WebGPU / Dawn 用（我们的页面没用到）；D3D11 那边用 d3dcompiler_47.dll，那个不能删。
 * 需要 WebGPU 的时候用 DSH_WIN_KEEP_DXCOMPILER=1 打包保留。
 */
export function pruneWinElectron(appRoot, { keepSwiftshader = process.env.DSH_WIN_KEEP_SWIFTSHADER === '1' } = {}) {
  // 保留 en-US.pak 当兜底：Chromium 找不到当前语言时回落到它，全裁了界面会变英文还好，
  // 但更糟的是部分版本直接崩在资源加载上。
  let removed = pruneLocales(join(appRoot, 'locales'), '.pak')
  if (!keepSwiftshader) {
    removed += remove(join(appRoot, 'vk_swiftshader.dll'))
    removed += remove(join(appRoot, 'vk_swiftshader_icd.json'))
  }
  if (process.env.DSH_WIN_KEEP_DXCOMPILER !== '1') {
    removed += remove(join(appRoot, 'dxcompiler.dll'))
    removed += remove(join(appRoot, 'dxil.dll'))
  }
  // packager 正常情况下会删掉这个占位应用，出现就顺手清掉
  removed += remove(join(appRoot, 'resources', 'default_app.asar'))
  return removed
}

const ARCH_ENUM_NAMES = { 0: 'ia32', 1: 'x64', 2: 'armv7l', 3: 'arm64', 4: 'universal' }

function normalizeArch(arch) {
  if (typeof arch === 'number') return ARCH_ENUM_NAMES[arch] || ''
  return String(arch || '').trim().toLowerCase()
}

/**
 * 裁剪桌面安装包内置工具链（resources/node 或旧版 resources/core/node）里与目标平台/架构无关的 pnpm 原生辅助二进制：
 * - @reflink/reflink-<platform>-<arch>（每份约 350–400 KB，其他平台永远用不到）
 * - dist/vendor/fastlist-*.exe（仅 Windows 需要，macOS/Linux 全删，Windows x64/arm64 删掉 x86 版）
 * 不动仓库里的 release/node-stage，只在 afterPack 产物目录里做平台定向瘦身。
 */
export function pruneBundledCoreForPlatform(targetDir, { platform = process.platform, arch = process.arch } = {}) {
  if (!targetDir || !existsSync(targetDir)) return 0
  // 同时兼容传入 resources/node 与旧版 resources/core 目录
  const nodeDir = existsSync(join(targetDir, 'node_modules', 'pnpm'))
    ? targetDir
    : join(targetDir, 'node')
  if (!existsSync(nodeDir)) return 0
  const targetArch = normalizeArch(arch)
  let removed = 0

  const reflinkRoot = join(nodeDir, 'node_modules', 'pnpm', 'dist', 'node_modules', '@reflink')
  if (existsSync(reflinkRoot)) {
    const keepPrefix = targetArch && targetArch !== 'universal' ? `reflink-${platform}-${targetArch}` : `reflink-${platform}-`
    for (const entry of readdirSync(reflinkRoot)) {
      if (!entry.startsWith('reflink-')) continue
      if (entry.startsWith(keepPrefix)) continue
      removed += remove(join(reflinkRoot, entry))
    }
  }

  const vendorDir = join(nodeDir, 'node_modules', 'pnpm', 'dist', 'vendor')
  if (existsSync(vendorDir)) {
    for (const entry of readdirSync(vendorDir)) {
      if (!entry.toLowerCase().endsWith('.exe')) continue
      if (platform !== 'win32') {
        removed += remove(join(vendorDir, entry))
      } else if (targetArch === 'x64' && /x86\.exe$/i.test(entry)) {
        removed += remove(join(vendorDir, entry))
      } else if (targetArch === 'arm64' && /x86\.exe$/i.test(entry)) {
        removed += remove(join(vendorDir, entry))
      }
    }
  }

  return removed
}
