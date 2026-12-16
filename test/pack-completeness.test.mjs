import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, relative } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { copyAppFiles } from '../scripts/pack-common.mjs'

/**
 * 打包完整性与构建/CI 护栏回归：
 * - src/ 顶层运行时源码与 scripts/pack-common.mjs 的 APP_FILES + FILE_MANAGERS 严格一致
 * - copyAppFiles(out) 实际复制所有顶层文件、所有运行时 JS 子目录（compat/perf/routes/services 等）、
 *   静态资源与整合包，且排除 SKIP_PUBLIC，并在复制后的扁平目录里能正常 import('./server.js')
 * - plugins/dsh-x-sync/lib/engine/* 与 src/{sync,zipfile,version}.js 逐字节一致（防安全修复漂移）
 * - macOS 签名脚本导出的变量名与 electron-builder.config.mjs 对齐且将临时钥匙串加入搜索列表
 * - scripts/pack.mjs / electron-builder.config.mjs afterPack / publish.yml 的关键契约不回归
 */

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8')
const normalizeLf = (text) => text.replace(/\r\n/g, '\n')

function extractStringArray(source, name) {
  const match = source.match(new RegExp(`const\\s+${name}\\s*=\\s*(?:new\\s+Set\\()?\\[([\\s\\S]*?)\\]`))
  assert.ok(match, `在 scripts/pack-common.mjs 中找不到 const ${name}`)
  return [...match[1].matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1])
}

function collectFiles(dir, predicate = () => true) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...collectFiles(full, predicate))
    else if (entry.isFile() && predicate(full)) out.push(full)
  }
  return out
}

test('src/ 顶层源码文件与 pack-common.mjs 的 APP_FILES + FILE_MANAGERS 100% 对齐（无遗漏、无陈旧项、无重复）', () => {
  const srcFiles = readdirSync(join(ROOT, 'src'), { withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(js|mjs|cjs)$/.test(entry.name))
    .map((entry) => entry.name)
    .sort()

  const packCommon = read('scripts/pack-common.mjs')
  const appFiles = extractStringArray(packCommon, 'APP_FILES')
  const fileManagers = extractStringArray(packCommon, 'FILE_MANAGERS')

  assert.ok(appFiles.includes('package.json'), 'APP_FILES 应包含根 package.json')
  const declared = [...appFiles.filter((file) => file !== 'package.json'), ...fileManagers]
  const duplicates = declared.filter((file, index) => declared.indexOf(file) !== index)
  assert.deepEqual(duplicates, [], `pack-common.mjs 存在重复声明：${duplicates.join(', ')}`)

  const srcSet = new Set(srcFiles)
  const declaredSet = new Set(declared)
  const missing = srcFiles.filter((file) => !declaredSet.has(file))
  const stale = declared.filter((file) => !srcSet.has(file))

  assert.deepEqual(missing, [], `src/ 存在未加入 pack-common.mjs 的运行时文件：${missing.join(', ')}`)
  assert.deepEqual(stale, [], `pack-common.mjs 存在 src/ 中已不存在的陈旧项：${stale.join(', ')}`)
})

test('copyAppFiles() 行为验证：复制全部运行时 JS 子目录、静态资源、排除 SKIP_PUBLIC 且产物可 import server.js', async () => {
  const packCommon = read('scripts/pack-common.mjs')
  const skipPublic = new Set(extractStringArray(packCommon, 'SKIP_PUBLIC'))
  const srcDir = join(ROOT, 'src')
  // 非运行时代码子目录：public / packs / assets 单独校验，node / data 是本地运行时杂项
  const nonCodeDirs = new Set(['public', 'packs', 'assets', 'node', 'data'])

  const out = mkdtempSync(join(tmpdir(), 'dsh-x-pack-complete-'))
  try {
    await copyAppFiles(out)

    // 1. 顶层源码与根 package.json
    assert.ok(existsSync(join(out, 'package.json')), '应复制根 package.json')
    for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
      if (entry.isFile() && /\.(js|mjs|cjs)$/.test(entry.name)) {
        assert.ok(existsSync(join(out, entry.name)), `顶层文件缺失：${entry.name}`)
      }
    }

    // 2. 所有含 .js/.mjs/.cjs 的运行时子目录（compat、perf、routes、services 及未来新增子目录）
    const checkedRuntimeDirs = []
    for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || nonCodeDirs.has(entry.name)) continue
      const jsFiles = collectFiles(join(srcDir, entry.name), (file) => /\.(js|mjs|cjs)$/.test(file))
      if (jsFiles.length === 0) continue
      checkedRuntimeDirs.push(entry.name)
      for (const file of jsFiles) {
        const rel = relative(srcDir, file)
        assert.ok(existsSync(join(out, rel)), `运行时子目录文件未被 copyAppFiles 复制：${rel}`)
      }
    }
    assert.ok(checkedRuntimeDirs.includes('compat') && checkedRuntimeDirs.includes('perf'), `至少应覆盖 compat 与 perf，实际：${checkedRuntimeDirs.join(', ')}`)

    // 3. public/ 复制与 SKIP_PUBLIC 过滤
    const publicSrcFiles = collectFiles(join(srcDir, 'public'))
    let excludedCount = 0
    for (const file of publicSrcFiles) {
      const rel = relative(srcDir, file)
      const dest = join(out, rel)
      if (skipPublic.has(basename(file))) {
        excludedCount++
        assert.equal(existsSync(dest), false, `SKIP_PUBLIC 中的旧素材不应被复制：${rel}`)
      } else {
        assert.equal(existsSync(dest), true, `public 资源未被复制：${rel}`)
      }
    }
    assert.ok(excludedCount > 0, 'SKIP_PUBLIC 应至少命中一份仓库中保留的旧素材')

    // 4. 在扁平化产物目录直接 import('./server.js')，验证所有拆分模块与传递依赖在核心包布局下可解析
    const smoke = spawnSync(process.execPath, ['--input-type=module', '-e', "await import('./server.js')"], {
      cwd: out,
      env: { ...process.env, APPDATA: join(out, 'test-user'), DSH_VERSIONS_DATA: join(out, 'test-data') },
      encoding: 'utf8',
      timeout: 10_000,
      windowsHide: true,
    })
    assert.equal(smoke.status, 0, `在 copyAppFiles 输出目录导入 server.js 失败：${smoke.error?.message || smoke.stderr}`)
  } finally {
    rmSync(out, { recursive: true, force: true })
  }
})

test('plugins/dsh-x-sync/lib/engine/{sync,zipfile,version}.js 去掉 2 行文件头后与 src/ 逐字节一致', () => {
  const engineFiles = ['sync.js', 'zipfile.js', 'version.js']
  for (const name of engineFiles) {
    const srcText = normalizeLf(read(`src/${name}`))
    const pluginRaw = normalizeLf(read(`plugins/dsh-x-sync/lib/engine/${name}`))
    const lines = pluginRaw.split('\n')

    assert.ok(lines.length >= 2, `plugins/dsh-x-sync/lib/engine/${name} 缺少 2 行生成文件头`)
    assert.ok(lines[0].startsWith('// ⚠ ') && lines[0].includes(`src/${name}`), `${name} 第 1 行文件头应指向 src/${name}，实际：${lines[0]}`)
    assert.ok(lines[1].startsWith('// '), `${name} 第 2 行应为生成提示注释，实际：${lines[1]}`)

    const stripped = lines.slice(2).join('\n')
    assert.equal(
      stripped,
      srcText,
      `plugins/dsh-x-sync/lib/engine/${name} 与 src/${name} 不一致，请运行 node plugins/dsh-x-sync/scripts/sync-engine.mjs 重新同步`,
    )
  }
})

test('setup-mac-signing.sh 导出 DSH_MAC_IDENTITY 与 electron-builder.config.mjs 对齐，且加入用户钥匙串搜索列表', () => {
  const script = read('scripts/setup-mac-signing.sh')
  const builder = read('electron-builder.config.mjs')

  assert.match(builder, /process\.env\.DSH_MAC_IDENTITY/, 'electron-builder.config.mjs 应读取 DSH_MAC_IDENTITY')
  assert.match(script, /DSH_MAC_IDENTITY=%s/, 'setup-mac-signing.sh 必须导出 DSH_MAC_IDENTITY 给 electron-builder')
  assert.match(script, /DSH_MAC_SIGNING_IDENTITY=%s/, 'setup-mac-signing.sh 需保留 DSH_MAC_SIGNING_IDENTITY 兼容 mac-signing.mjs')
  assert.match(script, /security list-keychains -d user -s\b/, 'setup-mac-signing.sh 必须把临时钥匙串加入用户搜索列表')
})

test('scripts/pack.mjs 外壳依赖版本来自根 package.json，不写死版本号', () => {
  const pack = read('scripts/pack.mjs')
  assert.match(pack, /PKG\.devDependencies\['electron-updater'\]/, 'electron-updater 版本应取自 PKG.devDependencies')
  assert.doesNotMatch(pack, /@trycua\/cua-driver/, '电脑操作已退役，外壳不再打包 @trycua/cua-driver')
})

test('electron-builder.config.mjs 的 afterPack 钩子在 win32 / darwin / linux 均安全裁剪运行时', async () => {
  const config = (await import(pathToFileURL(join(ROOT, 'electron-builder.config.mjs')).href)).default
  assert.equal(typeof config.afterPack, 'function', 'electron-builder.config.mjs 应配置 afterPack 函数')

  const root = mkdtempSync(join(tmpdir(), 'dsh-x-afterpack-'))
  try {
    // Windows 扁平布局
    const winDir = join(root, 'win-unpacked')
    mkdirSync(join(winDir, 'locales'), { recursive: true })
    mkdirSync(join(winDir, 'resources', 'core'), { recursive: true })
    writeFileSync(join(winDir, 'resources', 'core', 'server.js'), 'bundled core')
    writeFileSync(join(winDir, 'locales', 'en-US.pak'), Buffer.alloc(128, 1))
    writeFileSync(join(winDir, 'locales', 'zh-CN.pak'), Buffer.alloc(128, 1))
    writeFileSync(join(winDir, 'locales', 'fr.pak'), Buffer.alloc(256, 1))
    writeFileSync(join(winDir, 'vk_swiftshader.dll'), Buffer.alloc(512, 1))
    await config.afterPack({ electronPlatformName: 'win32', appOutDir: winDir })
    assert.equal(existsSync(join(winDir, 'locales', 'en-US.pak')), true)
    assert.equal(existsSync(join(winDir, 'locales', 'zh-CN.pak')), true)
    assert.equal(existsSync(join(winDir, 'locales', 'fr.pak')), false)
    assert.equal(existsSync(join(winDir, 'vk_swiftshader.dll')), false)
    assert.equal(existsSync(join(winDir, 'resources', 'core', 'server.js')), true, 'afterPack 不能误删 Windows 内置 resources/core')

    // macOS .app 布局（appOutDir 是 .app 的父目录）
    const macDir = join(root, 'mac-arm64')
    const macRes = join(macDir, 'DSH-X.app', 'Contents', 'Frameworks', 'Electron Framework.framework', 'Versions', 'A', 'Resources')
    const macLib = join(macDir, 'DSH-X.app', 'Contents', 'Frameworks', 'Electron Framework.framework', 'Versions', 'A', 'Libraries')
    const macBundledCore = join(macDir, 'DSH-X.app', 'Contents', 'Resources', 'core')
    mkdirSync(join(macRes, 'zh_CN.lproj'), { recursive: true })
    mkdirSync(join(macRes, 'de.lproj'), { recursive: true })
    mkdirSync(macLib, { recursive: true })
    mkdirSync(macBundledCore, { recursive: true })
    writeFileSync(join(macBundledCore, 'server.js'), 'bundled core')
    writeFileSync(join(macRes, 'zh_CN.lproj', 'locale.pak'), Buffer.alloc(128, 1))
    writeFileSync(join(macRes, 'de.lproj', 'locale.pak'), Buffer.alloc(256, 1))
    writeFileSync(join(macLib, 'libvk_swiftshader.dylib'), Buffer.alloc(512, 1))
    await config.afterPack({
      electronPlatformName: 'darwin',
      appOutDir: macDir,
      packager: { appInfo: { productFilename: 'DSH-X' } },
    })
    assert.equal(existsSync(join(macRes, 'zh_CN.lproj')), true)
    assert.equal(existsSync(join(macRes, 'de.lproj')), false)
    assert.equal(existsSync(join(macLib, 'libvk_swiftshader.dylib')), false)
    assert.equal(existsSync(join(macBundledCore, 'server.js')), true, 'afterPack 不能误删 macOS 内置 Contents/Resources/core')

    // Linux 布局：只裁非白名单 locale，不误伤软件渲染与内置核心
    const linuxDir = join(root, 'linux-unpacked')
    mkdirSync(join(linuxDir, 'locales'), { recursive: true })
    mkdirSync(join(linuxDir, 'resources', 'core'), { recursive: true })
    writeFileSync(join(linuxDir, 'resources', 'core', 'server.js'), 'bundled core')
    writeFileSync(join(linuxDir, 'locales', 'en-US.pak'), Buffer.alloc(128, 1))
    writeFileSync(join(linuxDir, 'locales', 'ja.pak'), Buffer.alloc(256, 1))
    writeFileSync(join(linuxDir, 'libvk_swiftshader.so'), Buffer.alloc(512, 1))
    await config.afterPack({ electronPlatformName: 'linux', appOutDir: linuxDir })
    assert.equal(existsSync(join(linuxDir, 'locales', 'en-US.pak')), true)
    assert.equal(existsSync(join(linuxDir, 'locales', 'ja.pak')), false)
    assert.equal(existsSync(join(linuxDir, 'libvk_swiftshader.so')), true)
    assert.equal(existsSync(join(linuxDir, 'resources', 'core', 'server.js')), true, 'afterPack 不能误删 Linux 内置 resources/core')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('electron-builder.config.mjs 的 extraResources 完整带入内置核心及其 node_modules 依赖', async () => {
  const config = (await import(pathToFileURL(join(ROOT, 'electron-builder.config.mjs')).href)).default
  assert.ok(Array.isArray(config.extraResources), 'extraResources 必须是数组')
  assert.ok(
    config.extraResources.some((entry) => entry?.from === 'release/core-stage' && entry?.to === 'core'),
    'extraResources 必须包含 release/core-stage → core',
  )
  assert.ok(
    config.extraResources.some((entry) => entry?.from === 'release/core-stage/node_modules' && entry?.to === 'core/node_modules'),
    'extraResources 必须显式包含 release/core-stage/node_modules → core/node_modules（避开 electron-builder 跳过根 node_modules）',
  )
})

test('publish.yml 用草稿 Release + publish-release 门禁，监测外壳依赖变动，且无废弃 pack-mac 探测', () => {
  const workflow = read('.github/workflows/publish.yml')
  assert.match(workflow, /devDependencies:electron-updater/, 'shell_changed 应检测 electron-updater 变动')
  assert.doesNotMatch(workflow, /@trycua\/cua-driver/, '电脑操作已退役，shell_changed 不再检测 @trycua/cua-driver')
  assert.match(workflow, /--draft\s+--title/, 'prepare 初始创建 Release 必须带 --draft')
  assert.match(workflow, /^  publish-release:/m, '必须存在最终发布用的 publish-release job')
  assert.match(workflow, /gh release edit "\$tag" "\$\{args\[@\]\}"/, 'publish-release 应通过 gh release edit 正式发布')
  assert.match(workflow, /--draft=false/, 'publish-release 必须取消草稿状态')
  assert.doesNotMatch(workflow, /scripts\/pack-mac\.mjs/, 'publish.yml 不应保留废弃的 pack-mac.mjs 存在性探测')
  assert.doesNotMatch(workflow, /@electron\/packager/, 'publish.yml 不应保留过时的 @electron/packager 注释')
  assert.doesNotMatch(workflow, /DSH-Setup\.exe|legacy-updater-bridge/, 'publish.yml 已退役旧版 DSH-Setup.exe 兼容桥')
})

test('安装包体积优化契约：最高压缩、macOS ULFO、内置核心按平台裁剪跨平台辅助二进制', async () => {
  const config = (await import(pathToFileURL(join(ROOT, 'electron-builder.config.mjs')).href)).default
  const { pruneBundledCoreForPlatform } = await import(pathToFileURL(join(ROOT, 'scripts/electron-prune.mjs')).href)

  assert.equal(config.compression, 'maximum', 'electron-builder 应启用 maximum 压缩（NSIS LZMA Ultra + Linux AppImage xz/zstd）')
  assert.equal(config.dmg?.format, 'ULFO', 'macOS DMG 应使用 Apple 原生 LZFSE（ULFO）')

  const tmp = mkdtempSync(join(tmpdir(), 'dsh-x-core-prune-'))
  try {
    const reflink = join(tmp, 'node', 'node_modules', 'pnpm', 'dist', 'node_modules', '@reflink')
    const vendor = join(tmp, 'node', 'node_modules', 'pnpm', 'dist', 'vendor')
    for (const d of ['reflink-win32-x64-msvc', 'reflink-darwin-arm64', 'reflink-darwin-x64']) {
      mkdirSync(join(reflink, d), { recursive: true })
      writeFileSync(join(reflink, d, 'bin.node'), Buffer.alloc(1024, 1))
    }
    mkdirSync(vendor, { recursive: true })
    writeFileSync(join(vendor, 'fastlist-0.3.0-x64.exe'), Buffer.alloc(2048, 2))
    writeFileSync(join(vendor, 'fastlist-0.3.0-x86.exe'), Buffer.alloc(1024, 3))

    const removed = pruneBundledCoreForPlatform(tmp, { platform: 'win32', arch: 1 })
    assert.equal(removed, 1024 * 2 + 1024)
    assert.equal(existsSync(join(reflink, 'reflink-win32-x64-msvc')), true)
    assert.equal(existsSync(join(reflink, 'reflink-darwin-arm64')), false)
    assert.equal(existsSync(join(vendor, 'fastlist-0.3.0-x64.exe')), true)
    assert.equal(existsSync(join(vendor, 'fastlist-0.3.0-x86.exe')), false)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('pages.yml 排除 docs/mascot-design 原始设计稿（既不触发部署，也不打进 Pages 产物）', () => {
  const pages = read('.github/workflows/pages.yml')
  assert.match(pages, /['"]!docs\/mascot-design\/\*\*['"]/, 'pages.yml paths 应排除 !docs/mascot-design/**')
  assert.match(pages, /rm\s+-rf\s+_site\/mascot-design/, 'pages.yml 应在组装站点目录时剔除 _site/mascot-design')
  assert.match(pages, /upload-pages-artifact@v3[\s\S]*?path:\s*_site\b/, 'upload-pages-artifact 应上传裁剪后的 _site 目录而非原始 docs')
  assert.doesNotMatch(pages, /upload-pages-artifact@v3[\s\S]*?path:\s*docs\b/, 'upload-pages-artifact 不应直接上传含原始设计稿的 docs 目录')
})
