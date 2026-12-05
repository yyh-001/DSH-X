import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { createCoreRecovery } from '../shell/core-recovery.mjs'
import {
  POSIX_NODE_SHIMS,
  bundledCoreDir,
  decideCoreAction,
  isElectronCompatible,
  readCorePackage,
  resolvePackagedCore,
  seedBundledCore,
} from '../shell/core-seed.mjs'

function makeCoreDir(dir, { version = '0.2.1', electron = '44.7.0', extraFiles = {}, includeServer = true, includePackage = true, withShims = false } = {}) {
  mkdirSync(dir, { recursive: true })
  if (includeServer) writeFileSync(join(dir, 'server.js'), `export const version = ${JSON.stringify(version)}\n`)
  if (includePackage) {
    const pkg = { name: 'dsh-x-core', version, main: 'server.js', ...(electron ? { dshX: { electron } } : {}) }
    writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg, null, 2))
  }
  if (withShims) {
    mkdirSync(join(dir, 'node'), { recursive: true })
    for (const shim of POSIX_NODE_SHIMS) writeFileSync(join(dir, 'node', shim), '#!/bin/sh\n')
  }
  for (const [rel, content] of Object.entries(extraFiles)) {
    const target = join(dir, rel)
    mkdirSync(join(target, '..'), { recursive: true })
    writeFileSync(target, content)
  }
}

function makeSandbox(t) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-bundled-core-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  const appDir = join(root, 'DSH')
  const resourcesDir = join(root, 'resources')
  return {
    root,
    appDir,
    resourcesDir,
    bundledDir: bundledCoreDir(resourcesDir),
    activeDir: join(appDir, 'core', 'current'),
    previousDir: join(appDir, 'core', 'previous'),
    pendingFile: join(appDir, 'core', 'pending'),
  }
}

test('shell/core-seed.mjs 遵守跨层边界：零 Electron 依赖、绝不 import src/', () => {
  const source = readFileSync(fileURLToPath(new URL('../shell/core-seed.mjs', import.meta.url)), 'utf8')
  const stripped = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
  assert.doesNotMatch(stripped, /from\s+['"]electron['"]/, 'core-seed.mjs 不能 import electron')
  assert.doesNotMatch(stripped, /from\s+['"]\.\.\//, 'core-seed.mjs 不能反向 import src/ 或仓库上层模块')
})

test('bundledCoreDir 与 readCorePackage：校验 server.js 与合法 package.json', (t) => {
  const s = makeSandbox(t)
  assert.equal(bundledCoreDir(''), '')
  assert.equal(s.bundledDir, join(s.resourcesDir, 'core'))
  assert.equal(readCorePackage(s.bundledDir), null)

  // 只有 package.json、缺 server.js 时算不完整
  makeCoreDir(s.bundledDir, { version: '0.2.1', includeServer: false })
  assert.equal(readCorePackage(s.bundledDir), null)

  // JSON 损坏时返回 null
  writeFileSync(join(s.bundledDir, 'server.js'), 'ok')
  writeFileSync(join(s.bundledDir, 'package.json'), '{broken json')
  assert.equal(readCorePackage(s.bundledDir), null)

  // 完整核心返回解析后的包信息
  makeCoreDir(s.bundledDir, { version: '0.2.1', electron: '44.7.0' })
  const pkg = readCorePackage(s.bundledDir)
  assert.equal(pkg?.version, '0.2.1')
  assert.equal(pkg?.dshX?.electron, '44.7.0')
  assert.equal(isElectronCompatible(pkg, '44.7.0'), true)
  assert.equal(isElectronCompatible(pkg, '44.7.1'), false)
  assert.equal(isElectronCompatible({ version: '0.2.0' }, '44.7.0'), true, '未声明 dshX.electron 按兼容处理')
})

test('decideCoreAction 决策表覆盖全部 6 类场景', () => {
  const pkg = (version, electron = '44.7.0') => ({ version, ...(electron ? { dshX: { electron } } : {}) })

  // 1. 首次安装（无 active、内置核心可用）→ 离线播种
  assert.equal(
    decideCoreAction({ activePkg: null, bundledPkg: pkg('0.2.1'), electronVersion: '44.7.0', failedVersions: [] }).action,
    'seed-bundled',
  )

  // 2. 老用户已有同版本 active → 沿用 active，不重复拷贝
  const same = decideCoreAction({ activePkg: pkg('0.2.1'), bundledPkg: pkg('0.2.1'), electronVersion: '44.7.0' })
  assert.equal(same.action, 'use-active')
  assert.equal(same.reason, 'active-up-to-date')

  // 3. 老用户已通过 npm 更新到更高版本（或正式版高于内置 rc）→ 绝不倒退覆盖
  assert.equal(
    decideCoreAction({ activePkg: pkg('0.2.5'), bundledPkg: pkg('0.2.1'), electronVersion: '44.7.0' }).action,
    'use-active',
  )
  assert.equal(
    decideCoreAction({ activePkg: pkg('0.2.1'), bundledPkg: pkg('0.2.1-rc.7'), electronVersion: '44.7.0' }).action,
    'use-active',
  )

  // 4. 用户安装了带更新核心的新安装包（含 rc → 正式版）→ 离线升级播种，允许失败时退回原 active
  const newer = decideCoreAction({ activePkg: pkg('0.2.1'), bundledPkg: pkg('0.2.3'), electronVersion: '44.7.0' })
  assert.equal(newer.action, 'seed-bundled')
  assert.equal(newer.reason, 'bundled-newer')
  assert.equal(newer.canFallbackActive, true)
  assert.equal(
    decideCoreAction({ activePkg: pkg('0.2.1-rc.6'), bundledPkg: pkg('0.2.1'), electronVersion: '44.7.0' }).action,
    'seed-bundled',
  )

  // 5. 跨 Electron 升级（旧 active 声明的 Electron 对不上，即使版本号更大）→ 用兼容内置核心离线升级
  const electronUpgrade = decideCoreAction({
    activePkg: pkg('0.2.5', '44.7.0'),
    bundledPkg: pkg('0.2.4', '45.0.0'),
    electronVersion: '45.0.0',
  })
  assert.equal(electronUpgrade.action, 'seed-bundled')
  assert.equal(electronUpgrade.reason, 'active-electron-mismatch')
  assert.equal(electronUpgrade.canFallbackActive, false)

  // 6a. 无 active 且内置核心在失败黑名单 → 回退 npm 在线拉取
  const failedBundled = decideCoreAction({
    activePkg: null,
    bundledPkg: pkg('0.2.1'),
    electronVersion: '44.7.0',
    failedVersions: ['0.2.1'],
  })
  assert.equal(failedBundled.action, 'download-npm')
  assert.equal(failedBundled.reason, 'bundled-failed')

  // 6b. 无 active 且无内置核心 / 内置核心 Electron 不兼容 → 回退 npm 在线拉取
  assert.equal(
    decideCoreAction({ activePkg: null, bundledPkg: null, electronVersion: '44.7.0' }).action,
    'download-npm',
  )
  assert.equal(
    decideCoreAction({ activePkg: null, bundledPkg: pkg('0.2.1', '43.0.0'), electronVersion: '44.7.0' }).action,
    'download-npm',
  )

  // 6c. 有效 active 存在、新版内置核心在黑名单或 Electron 不兼容 → 保持使用有效 active
  assert.equal(
    decideCoreAction({
      activePkg: pkg('0.2.1'),
      bundledPkg: pkg('0.2.3'),
      electronVersion: '44.7.0',
      failedVersions: ['0.2.3'],
    }).action,
    'use-active',
  )
  assert.equal(
    decideCoreAction({
      activePkg: pkg('0.2.1'),
      bundledPkg: pkg('0.2.3', '45.0.0'),
      electronVersion: '44.7.0',
    }).action,
    'use-active',
  )
})

test('seedBundledCore：离线原子播种、保留 node_modules/ssh2、升级备份 previous、写 pending 与补齐 POSIX 权限', (t) => {
  const s = makeSandbox(t)
  makeCoreDir(s.bundledDir, {
    version: '0.2.2',
    electron: '44.7.0',
    withShims: true,
    extraFiles: { 'node_modules/ssh2/package.json': '{"name":"ssh2"}' },
  })

  // 首次播种（含模拟 POSIX 平台 chmod）
  const chmodCalls = []
  const first = seedBundledCore({
    bundledDir: s.bundledDir,
    activeDir: s.activeDir,
    previousDir: s.previousDir,
    pendingFile: s.pendingFile,
    platform: 'linux',
    now: () => 123456,
    chmodImpl: (target, mode) => { chmodCalls.push([target, mode]) },
  })
  assert.equal(first.version, '0.2.2')
  assert.equal(first.backedUp, false)
  assert.equal(readCorePackage(s.activeDir)?.version, '0.2.2')
  assert.equal(existsSync(join(s.activeDir, 'node_modules', 'ssh2', 'package.json')), true)
  assert.equal(existsSync(s.previousDir), false)
  assert.equal(existsSync(`${s.activeDir}.seed-${process.pid}`), false, '暂存目录必须清理干净')
  assert.deepEqual(JSON.parse(readFileSync(s.pendingFile, 'utf8')), {
    version: '0.2.2',
    source: 'bundled',
    at: 123456,
  })
  assert.equal(chmodCalls.length, POSIX_NODE_SHIMS.length, '非 Windows 应为 5 个 POSIX 包装补齐 0o755')
  for (const [, mode] of chmodCalls) assert.equal(mode, 0o755)

  // Windows 不调 chmod
  const winChmod = []
  makeCoreDir(s.bundledDir, { version: '0.2.3', electron: '44.7.0', withShims: true })
  const upgrade = seedBundledCore({
    bundledDir: s.bundledDir,
    activeDir: s.activeDir,
    previousDir: s.previousDir,
    pendingFile: s.pendingFile,
    platform: 'win32',
    now: () => 234567,
    chmodImpl: () => { winChmod.push(true) },
  })
  assert.equal(upgrade.version, '0.2.3')
  assert.equal(upgrade.backedUp, true)
  assert.equal(winChmod.length, 0)
  assert.equal(readCorePackage(s.activeDir)?.version, '0.2.3')
  assert.equal(readCorePackage(s.previousDir)?.version, '0.2.2', '原有核心必须完整备份到 core/previous')
  assert.deepEqual(JSON.parse(readFileSync(s.pendingFile, 'utf8')), {
    version: '0.2.3',
    source: 'bundled',
    at: 234567,
  })

  // 在真实 POSIX 环境下验证实际可执行位已落盘
  if (process.platform !== 'win32') {
    makeCoreDir(s.bundledDir, { version: '0.2.4', electron: '44.7.0', withShims: true })
    seedBundledCore({
      bundledDir: s.bundledDir,
      activeDir: s.activeDir,
      previousDir: s.previousDir,
      pendingFile: s.pendingFile,
    })
    for (const shim of POSIX_NODE_SHIMS) {
      assert.ok((statSync(join(s.activeDir, 'node', shim)).mode & 0o111) !== 0, `${shim} 应具备可执行位`)
    }
  }
})

test('seedBundledCore 异常保护：拷贝、权限或原子换入失败时清理暂存且不破坏原 activeDir', (t) => {
  const s = makeSandbox(t)
  makeCoreDir(s.activeDir, { version: '0.2.1', extraFiles: { 'marker.txt': 'keep-me' } })
  makeCoreDir(s.bundledDir, { version: '0.2.3', withShims: true })

  // 1. 拷贝抛错
  assert.throws(() => seedBundledCore({
    bundledDir: s.bundledDir,
    activeDir: s.activeDir,
    previousDir: s.previousDir,
    pendingFile: s.pendingFile,
    cpImpl: (_src, dst) => {
      mkdirSync(dst, { recursive: true })
      writeFileSync(join(dst, 'partial.tmp'), 'half')
      throw new Error('ENOSPC')
    },
  }), /ENOSPC/)
  assert.equal(existsSync(`${s.activeDir}.seed-${process.pid}`), false, '失败后暂存目录已清理')
  assert.equal(readFileSync(join(s.activeDir, 'marker.txt'), 'utf8'), 'keep-me', '原有 activeDir 毫发无损')

  // 2. 非 Windows chmod 抛错
  assert.throws(() => seedBundledCore({
    bundledDir: s.bundledDir,
    activeDir: s.activeDir,
    previousDir: s.previousDir,
    pendingFile: s.pendingFile,
    platform: 'darwin',
    chmodImpl: () => { throw new Error('EPERM chmod') },
  }), /EPERM chmod/)
  assert.equal(existsSync(`${s.activeDir}.seed-${process.pid}`), false)
  assert.equal(readFileSync(join(s.activeDir, 'marker.txt'), 'utf8'), 'keep-me')

  // 3. 备份后最终换入抛错 → 自动从 previousDir 还原回 activeDir
  let renameCount = 0
  assert.throws(() => seedBundledCore({
    bundledDir: s.bundledDir,
    activeDir: s.activeDir,
    previousDir: s.previousDir,
    pendingFile: s.pendingFile,
    platform: 'win32',
    renameImpl: (from, to) => {
      renameCount += 1
      if (renameCount === 2) throw new Error('EXDEV swap failed')
      // 第 1 次（active -> previous）和第 3 次（previous -> active 回滚）走真重命名
      const content = readFileSync(join(from, 'marker.txt'), 'utf8')
      makeCoreDir(to, { version: '0.2.1', extraFiles: { 'marker.txt': content } })
      rmSync(from, { recursive: true, force: true })
    },
  }), /EXDEV swap failed/)
  assert.equal(existsSync(`${s.activeDir}.seed-${process.pid}`), false)
  assert.equal(readFileSync(join(s.activeDir, 'marker.txt'), 'utf8'), 'keep-me', '换入失败后必须把备份还回 activeDir')
})

test('resolvePackagedCore 端到端：首启离线播种、同版复用、高版不倒退、播种异常按需兜底', (t) => {
  const s = makeSandbox(t)
  makeCoreDir(s.bundledDir, { version: '0.2.1', electron: '44.7.0' })

  // 1. 首次启动：无 active，直接离线播种到 core/current
  const firstDir = resolvePackagedCore({
    activeDir: s.activeDir,
    bundledDir: s.bundledDir,
    previousDir: s.previousDir,
    pendingFile: s.pendingFile,
    electronVersion: '44.7.0',
    log() {},
    warn() {},
  })
  assert.equal(firstDir, s.activeDir)
  assert.equal(readCorePackage(s.activeDir)?.version, '0.2.1')

  // 2. 二次启动（同版本）：直接复用 active，不重新拷贝
  writeFileSync(join(s.activeDir, 'keep.txt'), 'untouched')
  const secondDir = resolvePackagedCore({
    activeDir: s.activeDir,
    bundledDir: s.bundledDir,
    previousDir: s.previousDir,
    pendingFile: s.pendingFile,
    electronVersion: '44.7.0',
    log() {},
    warn() {},
  })
  assert.equal(secondDir, s.activeDir)
  assert.equal(readFileSync(join(s.activeDir, 'keep.txt'), 'utf8'), 'untouched')

  // 3. 老用户通过 npm 更新到 0.2.5 后重装含 0.2.1 的安装包：绝不倒退覆盖
  makeCoreDir(s.activeDir, { version: '0.2.5', electron: '44.7.0', extraFiles: { 'npm-updated.txt': 'yes' } })
  const keptDir = resolvePackagedCore({
    activeDir: s.activeDir,
    bundledDir: s.bundledDir,
    previousDir: s.previousDir,
    pendingFile: s.pendingFile,
    electronVersion: '44.7.0',
    log() {},
    warn() {},
  })
  assert.equal(keptDir, s.activeDir)
  assert.equal(readCorePackage(s.activeDir)?.version, '0.2.5')
  assert.equal(readFileSync(join(s.activeDir, 'npm-updated.txt'), 'utf8'), 'yes')

  // 4. 装了含 0.2.6 的新安装包，但离线播种因意外 I/O 失败 → 仍保留可用老 active 继续启动
  makeCoreDir(s.bundledDir, { version: '0.2.6', electron: '44.7.0' })
  const fallbackActive = resolvePackagedCore({
    activeDir: s.activeDir,
    bundledDir: s.bundledDir,
    previousDir: s.previousDir,
    pendingFile: s.pendingFile,
    electronVersion: '44.7.0',
    log() {},
    warn() {},
    seedImpl: () => { throw new Error('EIO disk full') },
  })
  assert.equal(fallbackActive, s.activeDir, '有可用旧核心时播种异常应退回旧核心')

  // 5. 无可用 active 且播种异常 → 返回空串交由 setupCore() 在线兜底
  rmSync(s.activeDir, { recursive: true, force: true })
  const fallbackNpm = resolvePackagedCore({
    activeDir: s.activeDir,
    bundledDir: s.bundledDir,
    previousDir: s.previousDir,
    pendingFile: s.pendingFile,
    electronVersion: '44.7.0',
    log() {},
    warn() {},
    seedImpl: () => { throw new Error('EIO disk full') },
  })
  assert.equal(fallbackNpm, '', '无可用旧核心且播种失败应返回空串转在线下载')
})

test('与 core-recovery 联动防循环：内置核心起不来时拉黑并跳过，绝不死循环重播', (t) => {
  // 场景 A：全新安装，内置 0.2.3 启动失败 → recoverCore 删 current + 拉黑 0.2.3 → 重启跳过内置转在线下载
  const s1 = makeSandbox(t)
  makeCoreDir(s1.bundledDir, { version: '0.2.3', electron: '44.7.0' })
  let relaunches1 = 0
  const recovery1 = createCoreRecovery({ appDir: s1.appDir, relaunch: () => { relaunches1 += 1 }, log() {} })

  assert.equal(resolvePackagedCore({
    activeDir: s1.activeDir,
    bundledDir: s1.bundledDir,
    previousDir: s1.previousDir,
    pendingFile: s1.pendingFile,
    electronVersion: '44.7.0',
    failedVersions: recovery1.failedCoreVersions(),
    log() {},
    warn() {},
  }), s1.activeDir)
  assert.equal(existsSync(s1.pendingFile), true, '播种后应存在 core/pending 保护标记')

  // 模拟内置核心崩溃
  assert.equal(recovery1.recoverCore(s1.activeDir, { pendingOnly: true, error: new TypeError('broken bundled core') }), true)
  assert.equal(relaunches1, 1)
  assert.deepEqual(recovery1.failedCoreVersions(), ['0.2.3'])
  assert.equal(existsSync(s1.activeDir), false)

  // 重启后再次解析：因 0.2.3 已在黑名单，必须跳过内置核心并返回空串转 setupCore()
  assert.equal(resolvePackagedCore({
    activeDir: s1.activeDir,
    bundledDir: s1.bundledDir,
    previousDir: s1.previousDir,
    pendingFile: s1.pendingFile,
    electronVersion: '44.7.0',
    failedVersions: recovery1.failedCoreVersions(),
    log() {},
    warn() {},
  }), '')

  // 场景 B：老用户 0.2.1 离线升级到内置 0.2.3 失败 → recoverCore 还原 0.2.1 并拉黑 0.2.3 → 重启稳稳停在 0.2.1
  const s2 = makeSandbox(t)
  makeCoreDir(s2.activeDir, { version: '0.2.1', electron: '44.7.0' })
  makeCoreDir(s2.bundledDir, { version: '0.2.3', electron: '44.7.0' })
  const recovery2 = createCoreRecovery({ appDir: s2.appDir, relaunch() {}, log() {} })

  assert.equal(resolvePackagedCore({
    activeDir: s2.activeDir,
    bundledDir: s2.bundledDir,
    previousDir: s2.previousDir,
    pendingFile: s2.pendingFile,
    electronVersion: '44.7.0',
    failedVersions: recovery2.failedCoreVersions(),
    log() {},
    warn() {},
  }), s2.activeDir)
  assert.equal(readCorePackage(s2.activeDir)?.version, '0.2.3')
  assert.equal(readCorePackage(s2.previousDir)?.version, '0.2.1')

  assert.equal(recovery2.recoverCore(s2.activeDir, { pendingOnly: true, error: new SyntaxError('bad bundled') }), true)
  assert.equal(readCorePackage(s2.activeDir)?.version, '0.2.1', '应自动回滚到 previous 里的 0.2.1')
  assert.equal(resolvePackagedCore({
    activeDir: s2.activeDir,
    bundledDir: s2.bundledDir,
    previousDir: s2.previousDir,
    pendingFile: s2.pendingFile,
    electronVersion: '44.7.0',
    failedVersions: recovery2.failedCoreVersions(),
    log() {},
    warn() {},
  }), s2.activeDir)
  assert.equal(readCorePackage(s2.activeDir)?.version, '0.2.1', '重启后跳过已拉黑的 0.2.3，继续用 0.2.1')

  // 场景 C：npm 下载的新核 0.2.5 起不来且无 previous → recoverCore 删 0.2.5 并拉黑 0.2.5 → 重启离线用未拉黑的内置 0.2.1 恢复
  const s3 = makeSandbox(t)
  makeCoreDir(s3.activeDir, { version: '0.2.5', electron: '44.7.0' })
  makeCoreDir(s3.bundledDir, { version: '0.2.1', electron: '44.7.0' })
  writeFileSync(s3.pendingFile, JSON.stringify({ version: '0.2.5', at: 1 }))
  const recovery3 = createCoreRecovery({ appDir: s3.appDir, relaunch() {}, log() {} })

  assert.equal(recovery3.recoverCore(s3.activeDir, { pendingOnly: true, error: new TypeError('bad npm core') }), true)
  assert.equal(existsSync(s3.activeDir), false)
  assert.deepEqual(recovery3.failedCoreVersions(), ['0.2.5'])
  assert.equal(resolvePackagedCore({
    activeDir: s3.activeDir,
    bundledDir: s3.bundledDir,
    previousDir: s3.previousDir,
    pendingFile: s3.pendingFile,
    electronVersion: '44.7.0',
    failedVersions: recovery3.failedCoreVersions(),
    log() {},
    warn() {},
  }), s3.activeDir)
  assert.equal(readCorePackage(s3.activeDir)?.version, '0.2.1', '内置版本未在黑名单内，重启应离线用内置核心恢复')
})
