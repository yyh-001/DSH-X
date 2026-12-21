// 把核心层打成 npm 核心包：dsh-x-core@<版本>。
//
//   node scripts/pack-core.mjs                    # 用 release/core-stage，当前核心版本
//   node scripts/pack-core.mjs --version 0.1.21   # 本地演示用假版本
//   node scripts/pack-core.mjs --publish          # 发到 npm（CI 里用 NPM_TOKEN）
//
// 核心包跨平台：两套 filemanager 和两套 node 包装都在里面，Windows 和 mac 共用同一个包。
// 发布脚本只做打包，不碰安装包；安装包仍然由 pack.mjs 出（外壳 + 基线核心）。

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { cp, mkdir, rm, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { versionChannel } from '../src/version.js'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const DEFAULT_APP = join(ROOT, 'release', 'core-stage')

function argValue(name, fallback = '') {
  const index = process.argv.indexOf(name)
  return index >= 0 ? String(process.argv[index + 1] ?? '') : fallback
}

function npmCommand() {
  return process.platform === 'win32' ? 'npm.cmd' : 'npm'
}

function run(command, args, cwd = ROOT) {
  const result = spawnSync(command, args, { cwd, stdio: 'inherit', windowsHide: false, shell: process.platform === 'win32' })
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} failed`)
}

export function corePackageName() {
  return process.env.DSH_CORE_PACKAGE || 'dsh-x-core'
}

/** 生成核心 tarball（仅含启动器代码、前端与 ssh2，不含 npm/pnpm）；返回路径与完整性信息（演示和 CI 共用）。 */
export async function buildCorePackage({ appDir = DEFAULT_APP, version, outDir = join(ROOT, 'release'), electronVersion, shellVersion, name } = {}) {
  if (!existsSync(join(appDir, 'server.js'))) throw new Error(`缺少核心层：${appDir}（先跑 npm run stage:core）`)
  const rootPkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  const pkgVersion = String(version || rootPkg.version)
  const electron = String(electronVersion || JSON.parse(readFileSync(join(ROOT, 'node_modules', 'electron', 'package.json'), 'utf8')).version)
  let shell = String(shellVersion || '').trim()
  if (!shell) {
    try {
      shell = String(JSON.parse(readFileSync(join(ROOT, 'shell', 'package.json'), 'utf8')).version || '').trim()
    } catch { /* 非仓库根调用时允许缺省 */ }
  }
  const packageName = String(name || corePackageName())
  const staging = join(outDir, `.core-pack-${process.pid}`)
  const excludedNode = join(appDir, 'node')
  await rm(staging, { recursive: true, force: true })
  await mkdir(staging, { recursive: true })
  // dsh-x-core 只带启动器自己的代码、前端、整合包配方与 ssh2；npm/pnpm 留在桌面安装包的 resources/node 里给干净电脑兜底
  await cp(appDir, staging, {
    recursive: true,
    filter: (src) => src !== excludedNode,
  })
  // 根 LICENSE 与第三方声明随 npm 核心包一起发布（不在 pack-common.mjs 的 APP_FILES 中，避免触发外壳重建或破坏源码对齐校验）
  for (const legalFile of ['LICENSE', 'THIRD-PARTY-NOTICES.md']) {
    const srcLegal = join(ROOT, legalFile)
    if (existsSync(srcLegal)) await cp(srcLegal, join(staging, legalFile))
  }
  await writeFile(join(staging, 'package.json'), `${JSON.stringify({
    name: packageName,
    productName: 'DSH',
    version: pkgVersion,
    private: false,
    license: rootPkg.license || 'SEE LICENSE IN LICENSE',
    // npm trusted publishing 要求包里的 repository.url 和 GitHub 仓库完全一致，否则 OIDC 发布会被拒
    repository: rootPkg.repository,
    type: 'module',
    // 核心由外壳用 server.js 启动，不是 Electron 入口
    main: 'server.js',
    // npm 版入口：npm i -g 之后 dsh-x-core 直接起 web 管理页，dshx 提供 AI 原生 JSON 控制面。
    bin: { 'dsh-x-core': 'start.js', dshx: 'cli.js' },
    engines: { node: '>=22.18.0' },
    files: ['**/*'],
    // SSH transport 的依赖必须随核心包走：npm pack 默认不带 node_modules。
    dependencies: rootPkg.dependencies || {},
    bundleDependencies: ['ssh2'],
    // 核心按哪个 Electron 与外壳版本构建；外壳低于配套版本或 Electron 不一致时，只提示更新外壳安装包
    dshX: { electron, ...(shell ? { shell } : {}) },
  }, null, 2)}\n`)
  await mkdir(outDir, { recursive: true })
  try {
    run(npmCommand(), ['pack', '--pack-destination', outDir], staging)
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
  const tgzPath = join(outDir, `${packageName}-${pkgVersion}.tgz`)
  if (!existsSync(tgzPath)) throw new Error(`npm pack 没有产出 ${tgzPath}`)
  const bytes = readFileSync(tgzPath)
  return {
    packageName,
    version: pkgVersion,
    tgzPath,
    size: bytes.length,
    integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
    shasum: createHash('sha1').update(bytes).digest('hex'),
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const appDir = argValue('--app', DEFAULT_APP)
  const version = argValue('--version')
  const outDir = argValue('--out', join(ROOT, 'release'))
  const result = await buildCorePackage({ appDir, version, outDir })
  console.log(`核心包：${basename(result.tgzPath)}（${(result.size / 1048576).toFixed(1)} MB）`)
  console.log(`integrity：${result.integrity}`)
  if (process.argv.includes('--publish')) {
    const tag = { official: 'latest', rc: 'rc', alpha: 'alpha' }[versionChannel(result.version)] || 'latest'
    const npm = npmCommand()
    // 只改外壳的版本里核心版本不变：同一个核心包已经发过就跳过
    const existing = spawnSync(npm, ['view', `${result.packageName}@${result.version}`, 'version'], { encoding: 'utf8', windowsHide: true, shell: process.platform === 'win32' })
    if (existing.status === 0 && existing.stdout.trim()) {
      console.log(`${result.packageName}@${result.version} 已经在 npm 上，跳过发布`)
    } else {
      run(npm, ['publish', result.tgzPath, '--tag', tag, '--access', 'public'])
      console.log(`已发布 ${result.packageName}@${result.version}（${tag}）`)
    }
  }
}
