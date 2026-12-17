/**
 * pnpm 共享存储的占用统计：虚拟 store 包名从真实 package.json 读（截断名 / peer 后缀 / 纯 .pnpm/node_modules 都不能猜错），
 * 物理占用按 (dev, ino) 去重并区分 nlink>1 的共享字节；缓存键含 store + 各版本指纹，forget 显式作废。
 */
import assert from 'node:assert/strict'
import { linkSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { createStorageStats } from '../src/storage-stats.js'

function write(path, content) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
  return Buffer.byteLength(content)
}

function writeBytes(path, bytes) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, Buffer.alloc(bytes))
  return bytes
}

/** 夹具里没有符号链接，直接按路径累加文件大小，作为逻辑字节的独立预期。 */
function walkSum(dir) {
  let total = 0
  let entries = []
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return 0 }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) total += walkSum(full)
    else if (entry.isFile()) total += statSync(full).size
  }
  return total
}

function createFixture() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-storage-stats-'))
  const data = join(root, 'data')
  const appDir = join(root, 'app')
  const home = join(root, 'home')
  const storeDir = join(data, 'pnpm-store')
  const indexDb = join(storeDir, 'v11', 'index.db')
  write(indexDb, 'index-db')
  const sharedA = join(storeDir, 'files', 'ab', 'shared-a')
  const sharedB = join(storeDir, 'files', 'cd', 'shared-b')
  const storeOnly = join(storeDir, 'files', 'ef', 'store-only')
  const storeSizes = {
    indexDb: 8,
    sharedA: writeBytes(sharedA, 1000),
    sharedB: writeBytes(sharedB, 500),
    storeOnly: writeBytes(storeOnly, 200),
  }
  const storeLogical = storeSizes.indexDb + storeSizes.sharedA + storeSizes.sharedB + storeSizes.storeOnly

  const versionsRoot = join(data, 'versions')
  const v1 = join(versionsRoot, '0.3.0-rc.4')
  const v2 = join(versionsRoot, '0.3.0-rc.3')
  const v3 = join(versionsRoot, '0.2.0')

  // 0.3.0-rc.4：pnpm 11 布局，含截断名、_peer@ver 后缀、.pnpm/node_modules、lock.yaml 与硬链接
  write(join(v1, '.dsh-install.json'), JSON.stringify({ installer: 'pnpm', pnpmVersion: '11.28.5', storeDir }))
  writeBytes(join(v1, 'payload.bin'), 64)
  const v1Modules = join(v1, 'node_modules')
  write(join(v1Modules, '.modules.yaml'), 'layoutVersion: 5\n')
  write(join(v1Modules, '.pnpm', 'lock.yaml'), 'lockfileVersion: 9\n')
  write(join(v1Modules, '.pnpm', 'node_modules', 'hoisted-marker'), 'hoisted')
  const sdkDir = join(v1Modules, '.pnpm', '@agentclientprotocol+sdk@1.4.0_zod@4.6.6', 'node_modules', '@agentclientprotocol', 'sdk')
  write(join(sdkDir, 'package.json'), JSON.stringify({
    name: '@agentclientprotocol/sdk', version: '1.4.0', dependencies: { 'left-pad': '1.3.0' },
  }))
  writeBytes(join(sdkDir, 'index.js'), 300)
  linkSync(sharedA, join(sdkDir, 'shared-a'))
  linkSync(sharedB, join(sdkDir, 'shared-b'))
  const leftPadDir = join(v1Modules, '.pnpm', 'left-pad@1.3.0_peer@2.0.0', 'node_modules', 'left-pad')
  write(join(leftPadDir, 'package.json'), JSON.stringify({ name: 'left-pad', version: '1.3.0' }))
  writeBytes(join(leftPadDir, 'index.js'), 120)
  const dshDir = join(v1Modules, '.pnpm', '@deepseek-ai+dsh@0.3.0-rc.4_peer@1.0.0', 'node_modules', '@deepseek-ai', 'dsh')
  write(join(dshDir, 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh', version: '0.3.0-rc.4', dependencies: { '@agentclientprotocol/sdk': '1.4.0' },
  }))
  write(join(dshDir, 'lib', 'bin.js'), '// bin\n')
  const subDir = join(v1Modules, '.pnpm', '@deepseek-ai+dsh-subprocess_ac880dd3deadbeef', 'node_modules', '@deepseek-ai', 'dsh-subprocess')
  write(join(subDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-subprocess', version: '0.3.0-rc.4' }))
  writeBytes(join(subDir, 'lib', 'index.js'), 200)
  // pnpm 顶层 node_modules/@scope/pkg 是指向 .pnpm 的符号链接（Windows 用 junction，无需管理员权限）。
  // 没有权限的机器上跳过创建；统计不应跟随它，否则真实包目录会被算两遍。
  let linked = false
  try {
    mkdirSync(join(v1Modules, '@deepseek-ai'), { recursive: true })
    symlinkSync(dshDir, join(v1Modules, '@deepseek-ai', 'dsh'), process.platform === 'win32' ? 'junction' : 'dir')
    linked = true
  } catch { linked = false }
  const v1Logical = walkSum(v1)

  // 0.3.0-rc.3：第二个 pnpm 版本，与 store 共享同样两个硬链接文件，另有自己的独占文件
  write(join(v2, '.dsh-install.json'), JSON.stringify({ installer: 'pnpm', pnpmVersion: '11.28.5', storeDir }))
  const v2Modules = join(v2, 'node_modules')
  write(join(v2Modules, '.modules.yaml'), 'layoutVersion: 5\n')
  const sharedPkgDir = join(v2Modules, '.pnpm', 'shared-pkg@1.0.0', 'node_modules', 'shared-pkg')
  write(join(sharedPkgDir, 'package.json'), JSON.stringify({ name: 'shared-pkg', version: '1.0.0' }))
  writeBytes(join(sharedPkgDir, 'own.js'), 300)
  linkSync(sharedA, join(sharedPkgDir, 'shared-a'))
  linkSync(sharedB, join(sharedPkgDir, 'shared-b'))
  const v2Logical = walkSum(v2)

  // 0.2.0：npm 风格扁平 node_modules，无安装记录 → 按 npm、不参与共享
  const v3Pkg = join(v3, 'node_modules', '@deepseek-ai', 'dsh')
  write(join(v3Pkg, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.0' }))
  write(join(v3Pkg, 'lib', 'bin.js'), '// bin\n')
  const v3Logical = walkSum(v3)

  const state = { installed: ['0.3.0-rc.4', '0.3.0-rc.3', '0.2.0'] }
  const stats = createStorageStats({
    appDir,
    getDataDir: () => data,
    versionDir: (version) => join(versionsRoot, version),
    homeDir: () => home,
    safeProfile: (profile) => profile,
    profileDependencies: () => ({}),
    scanInstalled: () => [...state.installed],
    isManaged: (version) => state.installed.includes(version),
  })

  return {
    root, data, appDir, home, storeDir, indexDb, sharedA, sharedB, storeOnly,
    storeSizes, storeLogical, v1, v2, v3, v1Modules, v2Modules,
    dirs: { sdkDir, leftPadDir, dshDir, subDir, sharedPkgDir },
    state, stats, linked,
    expected: {
      v1Logical, v2Logical, v3Logical,
      sharedPerPnpmVersion: 1500,
      storeLogical,
      dedupedTotalBytes: storeLogical + (v1Logical - 1500) + (v2Logical - 1500) + v3Logical,
    },
  }
}

test('pnpm 虚拟 store 真名解析、逻辑/去重占用与旧字段兼容', async (t) => {
  const fx = createFixture()
  t.after(() => { try { rmSync(fx.root, { recursive: true, force: true }) } catch { /* 留给系统临时目录清理 */ } })

  const modules = await fx.stats.nodeModulesStats(fx.v1)
  assert.equal(modules.bytes, walkSum(fx.v1Modules), 'node_modules 逻辑字节覆盖 lock.yaml 与 .pnpm/node_modules 里的真实文件')
  assert.ok(modules.sizes.has('@agentclientprotocol/sdk'), '带 _zod 后缀的目录名仍读真实包名')
  assert.ok(modules.sizes.has('@deepseek-ai/dsh-subprocess'), '截断名从 package.json 读回真名')
  assert.ok(modules.sizes.has('@deepseek-ai/dsh'))
  assert.ok(modules.sizes.has('left-pad'), '_peer@ver 后缀不影响真名')
  assert.equal(modules.sizes.has('node_modules'), false, '.pnpm/node_modules 不能变成假包')
  assert.equal(modules.graph.has('node_modules'), false)
  for (const key of [...modules.sizes.keys(), ...modules.graph.keys()]) {
    assert.ok(!key.includes('_peer') && !key.includes('_zod') && !key.includes('_ac880dd3'), `不应出现从目录名猜的包名：${key}`)
  }
  const leftPad = modules.sizes.get('left-pad')
  assert.equal(leftPad, walkSum(fx.dirs.leftPadDir))
  for (const deps of modules.graph.values()) {
    for (const dep of deps) assert.ok(modules.sizes.has(dep), `依赖图里的 ${dep} 应与 sizes 键一致`)
  }

  const breakdown = await fx.stats.storageBreakdown('0.3.0-rc.4', 'web')
  const segment = (key) => breakdown.segments.find((item) => item.key === key)?.bytes || 0
  const sdkBytes = walkSum(fx.dirs.sdkDir)
  const leftPadBytes = walkSum(fx.dirs.leftPadDir)
  const dshBytes = walkSum(fx.dirs.dshDir)
  const subBytes = walkSum(fx.dirs.subDir)
  assert.equal(segment('runtime'), dshBytes + subBytes, '@deepseek-ai/* 真名归到运行时')
  assert.equal(segment('runtime-deps'), sdkBytes + leftPadBytes)
  assert.equal(segment('plugin'), 0)
  assert.equal(segment('data'), 0)
  assert.equal(breakdown.total, fx.expected.v1Logical)
  assert.equal(segment('rest'), fx.expected.v1Logical - (dshBytes + subBytes + sdkBytes + leftPadBytes))
  const itemNames = breakdown.items.map((item) => item.name)
  for (const name of ['@agentclientprotocol/sdk', '@deepseek-ai/dsh', '@deepseek-ai/dsh-subprocess', 'left-pad']) {
    assert.ok(itemNames.includes(name), `items 应包含 ${name}`)
  }
  assert.ok(!itemNames.includes('node_modules'))
  assert.ok(!itemNames.some((name) => name.includes('_peer') || name.includes('_zod') || name.includes('_ac880')))

  const result = await fx.stats.versionSizes()
  assert.deepEqual(result.versions, {
    '0.3.0-rc.4': fx.expected.v1Logical,
    '0.3.0-rc.3': fx.expected.v2Logical,
    '0.2.0': fx.expected.v3Logical,
  })
  assert.equal(result.total, fx.expected.v1Logical + fx.expected.v2Logical + fx.expected.v3Logical)
  assert.equal(result.storeBytes, fx.expected.storeLogical)
  assert.equal(result.dedupedTotalBytes, fx.expected.dedupedTotalBytes, 'store 与版本、版本之间的硬链接只算一次')
  assert.equal(result.sharedSavedBytes, 1500 * 2, '两个 pnpm 版本各共享 1500 字节，逻辑合计含 store 后相减')

  assert.deepEqual(result.details['0.3.0-rc.4'], {
    installer: 'pnpm',
    shared: true,
    logicalBytes: fx.expected.v1Logical,
    exclusiveBytes: fx.expected.v1Logical - 1500,
    sharedBytes: 1500,
    storeDir: fx.storeDir,
  })
  assert.deepEqual(result.details['0.3.0-rc.3'], {
    installer: 'pnpm',
    shared: true,
    logicalBytes: fx.expected.v2Logical,
    exclusiveBytes: fx.expected.v2Logical - 1500,
    sharedBytes: 1500,
    storeDir: fx.storeDir,
  })
  assert.deepEqual(result.details['0.2.0'], {
    installer: 'npm',
    shared: false,
    logicalBytes: fx.expected.v3Logical,
    exclusiveBytes: fx.expected.v3Logical,
    sharedBytes: 0,
    storeDir: fx.storeDir,
  })
  for (const version of Object.keys(result.versions)) {
    const detail = result.details[version]
    assert.equal(detail.logicalBytes, result.versions[version], '旧字段 versions 与 details.logicalBytes 同口径')
    assert.equal(detail.exclusiveBytes + detail.sharedBytes, detail.logicalBytes)
  }
})

test('versionSizes 物理统计缓存随版本/store 指纹、forget 与删除刷新', async (t) => {
  const fx = createFixture()
  t.after(() => { try { rmSync(fx.root, { recursive: true, force: true }) } catch { /* 留给系统临时目录清理 */ } })

  const before = await fx.stats.versionSizes()
  assert.equal(before.dedupedTotalBytes, fx.expected.dedupedTotalBytes)

  // 1. 深层多文件、但 8 个指纹探针都没动：沿用缓存（与旧版缓存语义一致）
  writeBytes(join(fx.dirs.sdkDir, 'lib', 'extra.bin'), 4096)
  const stale = await fx.stats.versionSizes()
  assert.equal(stale.versions['0.3.0-rc.4'], before.versions['0.3.0-rc.4'])
  assert.equal(stale.dedupedTotalBytes, before.dedupedTotalBytes)

  // 2. 写 .modules.yaml 改版本指纹 → 版本内存/物理结果都重算
  writeFileSync(join(fx.v1Modules, '.modules.yaml'), 'layoutVersion: 5\n# installed\n')
  const afterVersion = await fx.stats.versionSizes()
  const v1AfterVersion = before.versions['0.3.0-rc.4'] + 4096 + '# installed\n'.length
  assert.equal(afterVersion.versions['0.3.0-rc.4'], v1AfterVersion)
  assert.equal(afterVersion.details['0.3.0-rc.4'].sharedBytes, 1500)
  assert.equal(afterVersion.details['0.3.0-rc.4'].exclusiveBytes, v1AfterVersion - 1500)
  assert.equal(afterVersion.dedupedTotalBytes, before.dedupedTotalBytes + 4096 + '# installed\n'.length)

  // 3. 版本指纹不变、只变 store（新增文件 + index.db）→ 全局缓存键带 store 指纹，必须重算
  writeBytes(join(fx.storeDir, 'files', 'zz', 'new-store.bin'), 700)
  write(fx.indexDb, 'index-db-v2')
  const afterStore = await fx.stats.versionSizes()
  assert.equal(afterStore.storeBytes, afterVersion.storeBytes + 700 + 3)
  assert.equal(afterStore.dedupedTotalBytes, afterVersion.dedupedTotalBytes + 700 + 3)
  assert.equal(afterStore.versions['0.3.0-rc.4'], v1AfterVersion)
  assert.equal(afterStore.sharedSavedBytes, afterVersion.sharedSavedBytes)

  // 4. prune 掉 store 独占文件：storeBytes/deduped 变小，版本里的共享硬链接不受影响
  rmSync(fx.storeOnly)
  write(fx.indexDb, 'index-db-v3')
  const future = new Date(Date.now() + 5000)
  utimesSync(fx.indexDb, future, future)
  const afterPrune = await fx.stats.versionSizes()
  assert.equal(afterPrune.storeBytes, afterStore.storeBytes - fx.storeSizes.storeOnly)
  assert.equal(afterPrune.dedupedTotalBytes, afterStore.dedupedTotalBytes - fx.storeSizes.storeOnly)
  assert.equal(afterPrune.details['0.3.0-rc.4'].sharedBytes, 1500)
  assert.equal(afterPrune.sharedSavedBytes, afterVersion.sharedSavedBytes)

  // 5. 深层新增不碰探针 + 显式 forgetNodeModulesStats：版本逻辑/独占与物理总量一起刷新
  writeBytes(join(fx.dirs.sdkDir, 'lib', 'forgotten.bin'), 777)
  const stillStale = await fx.stats.versionSizes()
  assert.equal(stillStale.versions['0.3.0-rc.4'], afterPrune.versions['0.3.0-rc.4'])
  fx.stats.forgetNodeModulesStats(fx.v1)
  const refreshed = await fx.stats.versionSizes()
  assert.equal(refreshed.versions['0.3.0-rc.4'], afterPrune.versions['0.3.0-rc.4'] + 777)
  assert.equal(refreshed.details['0.3.0-rc.4'].exclusiveBytes, afterPrune.details['0.3.0-rc.4'].exclusiveBytes + 777)
  assert.equal(refreshed.dedupedTotalBytes, afterPrune.dedupedTotalBytes + 777)

  // 6. 删除一个版本：列表/详情不再包含它，物理总量只减少它的独占字节，共享节省也少一份
  fx.state.installed = fx.state.installed.filter((version) => version !== '0.3.0-rc.3')
  rmSync(fx.v2, { recursive: true, force: true })
  const afterRemove = await fx.stats.versionSizes()
  assert.equal(afterRemove.versions['0.3.0-rc.3'], undefined)
  assert.equal(afterRemove.details['0.3.0-rc.3'], undefined)
  assert.equal(afterRemove.versions['0.3.0-rc.4'], refreshed.versions['0.3.0-rc.4'])
  assert.equal(afterRemove.dedupedTotalBytes, refreshed.dedupedTotalBytes - (fx.expected.v2Logical - 1500))
  assert.equal(afterRemove.sharedSavedBytes, refreshed.sharedSavedBytes - 1500)
  assert.equal(afterRemove.storeBytes, refreshed.storeBytes)

  // 7. 并发调用共享同一份物理扫描结果
  const [left, right] = await Promise.all([fx.stats.versionSizes(), fx.stats.versionSizes()])
  assert.deepEqual(left, right)
  assert.deepEqual(left, afterRemove)
})
