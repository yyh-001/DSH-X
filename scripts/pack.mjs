// Windows/macOS/Linux 打包：electron-builder 出安装包（NSIS / dmg / AppImage），
// 外壳自更新交给 electron-updater。
//
// 安装包里只有外壳（release/shell-stage → resources/app）：Electron main/tray/updater/preload/tabs
// + electron-updater 依赖。核心不再随安装包发——第一次启动由外壳从 npm 取 dsh-x-core，
// 所以外壳可以很久不发版、核心照发。
//
// 核心层（release/core-stage）只在打 npm 核心包时才组装，见 --stage-only：
//   node scripts/pack.mjs --stage-only && node scripts/pack-core.mjs
//
// --shell-stage-only 只组装外壳以检查文件布局；默认用 electron-builder 打包 shell-stage。

import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { chmod, cp, mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  NODE_VERSION,
  PKG,
  ROOT,
  VENDOR,
  copyAppFiles,
  copyNpmModules,
  copyPnpm as copyPnpmModule,
  download,
  downloadNodeFile,
  run,
} from './pack-common.mjs'
import { nodeShimPosix, nodeShimWindows } from '../src/electron-bin.js'

const IS_MAC = process.platform === 'darwin'
const IS_WINDOWS = process.platform === 'win32'
const IS_LINUX = process.platform === 'linux'
const ARCH = process.arch === 'arm64' ? 'arm64' : 'x64'
const DIST = `node-v${NODE_VERSION}-${IS_MAC ? 'darwin' : IS_WINDOWS ? 'win' : 'linux'}-${ARCH}`
const ARCHIVE = IS_WINDOWS ? `${DIST}.zip` : `${DIST}.tar.gz`
const EXTRACTED = join(VENDOR, DIST)
const SHELL_STAGE = join(ROOT, 'release', 'shell-stage')
const CORE_STAGE = join(ROOT, 'release', 'core-stage')
const SHELL_DIR = join(ROOT, 'shell')
const ELECTRON_BUILDER = join(ROOT, 'node_modules', 'electron-builder', 'cli.js')
const SHELL_PKG = JSON.parse(readFileSync(join(SHELL_DIR, 'package.json'), 'utf8'))
const ELECTRON_VERSION = JSON.parse(readFileSync(join(ROOT, 'node_modules', 'electron', 'package.json'), 'utf8')).version

// Linux 的 dsh 子进程不能用 Electron 自带的 Node：其 GTK 会先载入系统 GLib，
// 与 sharp 随包的 GLib 冲突。独立 Node 随平台外壳发，不进入跨平台的核心包。
const LINUX_NODE_VERSION = '24.22.3'
const LINUX_NODE_SHA256 = {
  x64: '4f2b175a6d53a5c617a80dba2676238a0688cef28c6da4eba35c7d844e66fcfb',
  arm64: '6e51a2ada00f0011cc266f65d98922b403d7ad88f809ca2aa615a5fe1ce6e86c',
}

async function copyLinuxHostNode() {
  if (!IS_LINUX) return
  const dist = `node-v${LINUX_NODE_VERSION}-linux-${process.arch}`
  const sha256 = LINUX_NODE_SHA256[process.arch]
  if (!sha256) throw new Error(`不支持的 Linux Node 架构：${process.arch}`)
  const name = `${dist}.tar.xz`
  const archive = join(VENDOR, name)
  await mkdir(VENDOR, { recursive: true })
  if (!existsSync(archive)) {
    const pending = `${archive}.${process.pid}.tmp`
    try {
      await download(`https://nodejs.org/dist/v${LINUX_NODE_VERSION}/${name}`, pending)
      await rename(pending, archive)
    } finally {
      await rm(pending, { force: true })
    }
  }
  if (createHash('sha256').update(readFileSync(archive)).digest('hex') !== sha256) {
    throw new Error(`Linux Node SHA-256 不匹配，请删掉缓存后重试：${archive}`)
  }
  const dir = join(SHELL_STAGE, 'node')
  await mkdir(dir, { recursive: true })
  run('tar', ['-xJf', archive, '-C', dir, '--strip-components=2', `${dist}/bin/node`])
  run('tar', ['-xJf', archive, '-C', dir, '--strip-components=1', `${dist}/LICENSE`])
}

async function ensureNode() {
  await mkdir(VENDOR, { recursive: true })
  if (existsSync(join(EXTRACTED, IS_WINDOWS ? 'node.exe' : 'bin/node'))) return
  const archive = join(VENDOR, ARCHIVE)
  await downloadNodeFile(ARCHIVE, archive)
  if (IS_WINDOWS) {
    await rm(EXTRACTED, { recursive: true, force: true })
    run('powershell', ['-NoProfile', '-Command', `$ErrorActionPreference = 'Stop'; Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory('${archive}', '${VENDOR}')`])
  }
  else run('tar', ['-xzf', archive, '-C', VENDOR])
}

/**
 * 核心的 node/ 目录：只有 npm/pnpm 的 JS 和包装脚本；node 本体由 Electron/外壳提供。
 * 核心包跨平台，所以两套包装都写：Windows 用 node.cmd / pnpm.cmd，mac 用 sh 脚本；
 * 同一个目录在两边都能用，PATH 按平台挑到对应的那个。
 */
async function copyNodeRuntime(nodeDir) {
  await mkdir(nodeDir, { recursive: true })
  const modules = join(EXTRACTED, IS_WINDOWS ? '' : 'lib', 'node_modules')
  await copyNpmModules(modules, nodeDir)
  await copyPnpmModule(nodeDir, join(modules, 'npm', 'bin', 'npm-cli.js'))

  // POSIX：DSH_ELECTRON_BIN 由外壳设置；没有时读核心写的 electron-bin 标记，
  // 再没有才依次试安装版的 Windows / mac / Linux 布局（见 src/electron-bin.js）
  const nodeShim = join(nodeDir, 'node')
  await writeFile(nodeShim, nodeShimPosix())
  await chmod(nodeShim, 0o755)
  const shims = { npm: 'npm/bin/npm-cli.js', npx: 'npm/bin/npx-cli.js', pnpm: 'pnpm/bin/pnpm.cjs', pnpx: 'pnpm/bin/pnpx.cjs' }
  for (const [name, cli] of Object.entries(shims)) {
    const file = join(nodeDir, name)
    await writeFile(file, [
      '#!/bin/sh',
      'dir="$(cd "$(dirname "$0")" && pwd)"',
      `exec "$dir/node" "$dir/node_modules/${cli}" "$@"`,
      '',
    ].join('\n'))
    await chmod(file, 0o755)
  }

  // Windows
  await writeFile(join(nodeDir, 'node.cmd'), nodeShimWindows())
  await writeFile(join(nodeDir, 'pnpm.cmd'), [
    '@ECHO off',
    'SETLOCAL',
    'SET "PNPM_JS=%~dp0node_modules\\pnpm\\bin\\pnpm.cjs"',
    'call "%~dp0node.cmd" "%PNPM_JS%" %*',
    '',
  ].join('\r\n'))
  await writeFile(join(nodeDir, 'pnpx.cmd'), [
    '@ECHO off',
    'SETLOCAL',
    'call "%~dp0node.cmd" "%~dp0node_modules\\pnpm\\bin\\pnpx.cjs" %*',
    '',
  ].join('\r\n'))
}

/** 核心层：npm 核心包的来源（安装包里已经不再带它）。 */
async function buildCoreStage() {
  await rm(CORE_STAGE, { recursive: true, force: true })
  await mkdir(CORE_STAGE, { recursive: true })
  await copyAppFiles(CORE_STAGE)
  await copyNodeRuntime(join(CORE_STAGE, 'node'))
  await writeFile(join(CORE_STAGE, 'package.json'), `${JSON.stringify({
    // 核心包跨平台：同一个 dsh-x-core 在 Windows / mac / Linux 上都能用，只有外壳按平台分开
    name: 'dsh-x-core',
    productName: 'DSH',
    version: PKG.version,
    private: true,
    type: 'module',
    main: 'server.js',
    // 核心按哪个 Electron 版本构建；外壳发现不一致就让用户更新外壳
    dshX: { electron: ELECTRON_VERSION },
    // SSH transport 的纯 JS 依赖；crypto 原生加速是可选的，不装也能跑
    dependencies: { ssh2: PKG.dependencies.ssh2 },
  }, null, 2)}\n`)
  const npm = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['install', '--omit=dev', '--omit=optional', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline'], {
    cwd: CORE_STAGE,
    stdio: 'inherit',
    windowsHide: false,
    shell: process.platform === 'win32',
  })
  if (npm.status !== 0) throw new Error('npm install (core stage) failed')
  console.log(`核心层：${CORE_STAGE}（${PKG.version}）`)
}

/** 外壳：安装包的 resources/app；版本来自 shell/package.json，和核心版本分开。 */
async function buildShellStage() {
  await rm(SHELL_STAGE, { recursive: true, force: true })
  await mkdir(SHELL_STAGE, { recursive: true })
  await cp(SHELL_DIR, join(SHELL_STAGE, 'shell'), { recursive: true })
  await copyLinuxHostNode()
  // 托盘 / 窗口图标（shell/main.mjs 的 ICON_FILE 指向 app 根目录的 assets）
  await cp(join(ROOT, 'src', 'assets'), join(SHELL_STAGE, 'assets'), { recursive: true })
  await writeFile(join(SHELL_STAGE, 'package.json'), `${JSON.stringify({
    // 这个 name 就是 deb 的包名——electron-builder 读的是 app 目录这份 package.json，
    // 不是仓库根那个，所以 apt remove 后面的名字由这里决定。
    name: 'dsh-x',
    productName: 'DSH-X',
    version: SHELL_PKG.version,
    private: true,
    type: 'module',
    description: 'DSH-X desktop shell',
    author: 'yyh',
    license: 'MIT',
    main: 'shell/main.mjs',
    // 外壳依赖版本从根 package.json 读，避免升级依赖时两处脱节
    dependencies: { 'electron-updater': PKG.devDependencies['electron-updater'] },
    // Cua Driver 按平台装可选原生依赖；缺少时不阻断外壳构建，运行时按可用性降级提示
    optionalDependencies: { '@trycua/cua-driver': PKG.optionalDependencies['@trycua/cua-driver'] },
  }, null, 2)}\n`)
  // 外壳自更新依赖装进 app 层
  const npm = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: SHELL_STAGE, stdio: 'inherit', windowsHide: false, shell: process.platform === 'win32' })
  if (npm.status !== 0) throw new Error('npm install (shell stage) failed')
  console.log(`外壳层：${SHELL_STAGE}（${SHELL_PKG.version}）`)
}

function buildInstaller() {
  if (!existsSync(ELECTRON_BUILDER)) throw new Error('缺少 electron-builder，先 npm install')
  const args = [ELECTRON_BUILDER, '--config', join(ROOT, 'electron-builder.config.mjs'), '--publish', 'never']
  if (IS_MAC) args.push('--mac', process.arch === 'arm64' ? '--arm64' : '--x64')
  else if (IS_LINUX) args.push('--linux')
  else args.push('--win')
  run(process.execPath, args)
  console.log(`安装包输出：${join(ROOT, 'release', 'eb')}`)
}

if (process.argv.includes('--stage-only')) {
  await ensureNode()
  await buildCoreStage()
  console.log('--stage-only：只组装核心层，不出安装包')
} else {
  await buildShellStage()
  if (!process.argv.includes('--shell-stage-only')) buildInstaller()
}
