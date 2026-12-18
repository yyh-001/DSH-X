/**
 * pnpm 共享存储的占用统计：虚拟 store 包名从真实 package.json 读（截断名 / peer 后缀 / 纯 .pnpm/node_modules 都不能猜错），
 * 物理占用按 (dev, ino) 去重并区分 nlink>1 的共享字节；缓存键含 store + 各版本指纹，forget 显式作废。
 */
import assert from 'node:assert/strict'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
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
  // 两个 pnpm 版本共享同一批 1500 字节：独立安装是 3000，实际物理只有一份 1500 + store 开销(1708 - 1500 = 208)，
  // 真实节省 = total - deduped = 3000 - storeLogical = 1292。
  assert.equal(result.sharedSavedBytes, Math.max(0, 3000 - fx.expected.storeLogical), '多版本共享时节省 = 版本逻辑和 - 去重后物理占用，且扣除 store 开销')
  assert.equal(result.sharedSavedBytes, Math.max(0, result.total - result.dedupedTotalBytes), '节省口径与 total / deduped 一致')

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
  assert.equal(afterStore.sharedSavedBytes, afterVersion.sharedSavedBytes - 703, 'store 自身新增占用不是节省，反而让真实节省减少')

  // 4. prune 掉 store 独占文件：storeBytes/deduped 变小，版本里的共享硬链接不受影响
  rmSync(fx.storeOnly)
  write(fx.indexDb, 'index-db-v3')
  const future = new Date(Date.now() + 5000)
  utimesSync(fx.indexDb, future, future)
  const afterPrune = await fx.stats.versionSizes()
  assert.equal(afterPrune.storeBytes, afterStore.storeBytes - fx.storeSizes.storeOnly)
  assert.equal(afterPrune.dedupedTotalBytes, afterStore.dedupedTotalBytes - fx.storeSizes.storeOnly)
  assert.equal(afterPrune.details['0.3.0-rc.4'].sharedBytes, 1500)
  assert.equal(afterPrune.sharedSavedBytes, afterStore.sharedSavedBytes + fx.storeSizes.storeOnly, '回收 store 孤立内容后真实节省回升')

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
  assert.equal(afterRemove.sharedSavedBytes, 0, '只剩一个 pnpm 版本共享 store 后不再有跨版本重复共享，真实节省夹到 0')
  assert.equal(afterRemove.storeBytes, refreshed.storeBytes)

  // 7. 并发调用共享同一份物理扫描结果
  const [left, right] = await Promise.all([fx.stats.versionSizes(), fx.stats.versionSizes()])
  assert.deepEqual(left, right)
  assert.deepEqual(left, afterRemove)
})

test('去重节省边界：单 pnpm 版本不虚报节省；store 为空时不报负值；多版本共享为正', async (t) => {
  // 只有一个 pnpm 版本（0.3.0-rc.4）+ 一个 npm 版本：物理占用还包含 store 自身开销，节省必须是 0 而不是虚报。
  const single = createFixture()
  t.after(() => { try { rmSync(single.root, { recursive: true, force: true }) } catch { /* 留给系统临时目录清理 */ } })
  single.state.installed = ['0.3.0-rc.4', '0.2.0']
  rmSync(single.v2, { recursive: true, force: true })
  const singleResult = await single.stats.versionSizes()
  assert.ok(singleResult.storeBytes > 0, 'store 仍在且有占用')
  assert.ok(singleResult.dedupedTotalBytes > singleResult.total, '单版本共享时实际物理占用包含 store 开销，比版本逻辑大小更大')
  assert.equal(singleResult.sharedSavedBytes, 0, '单 pnpm 版本绝不能把 store 自身占用当成节省')

  // store 目录不存在（storeBytes = 0）：没有共享时节省为 0，不能因为 store 缺失算出负数。
  const noStore = createFixture()
  t.after(() => { try { rmSync(noStore.root, { recursive: true, force: true }) } catch { /* 留给系统临时目录清理 */ } })
  noStore.state.installed = ['0.2.0']
  rmSync(noStore.storeDir, { recursive: true, force: true })
  const noStoreResult = await noStore.stats.versionSizes()
  assert.equal(noStoreResult.storeBytes, 0)
  assert.equal(noStoreResult.sharedSavedBytes, 0)

  // 多个 pnpm 版本真正共享重复内容时才产生正节省。
  const multi = createFixture()
  t.after(() => { try { rmSync(multi.root, { recursive: true, force: true }) } catch { /* 留给系统临时目录清理 */ } })
  const multiResult = await multi.stats.versionSizes()
  assert.ok(multiResult.sharedSavedBytes > 0, '两版共享 1500 字节且覆盖 store 开销时为正')
  assert.equal(multiResult.sharedSavedBytes, Math.max(0, multiResult.total - multiResult.dedupedTotalBytes))
})

test('物理统计缓存落盘：重建实例直接命中不重扫；指纹变化失效重算；缓存文件损坏回退不报错', async (t) => {
  const fx = createFixture()
  t.after(() => { try { rmSync(fx.root, { recursive: true, force: true }) } catch { /* 留给系统临时目录清理 */ } })
  const cacheFile = join(fx.appDir, 'physical-cache.json')
  const makeStats = () => createStorageStats({
    appDir: fx.appDir,
    getDataDir: () => fx.data,
    versionDir: (version) => join(fx.data, 'versions', version),
    homeDir: () => fx.home,
    safeProfile: (profile) => profile,
    profileDependencies: () => ({}),
    scanInstalled: () => [...fx.state.installed],
    isManaged: (version) => fx.state.installed.includes(version),
  })

  const first = await fx.stats.versionSizes()
  // 等 size-cache 的 500ms 延迟写落盘：后面新实例的逻辑大小也命中缓存，只有物理统计能证明是否真的没重扫。
  await new Promise((resolve) => setTimeout(resolve, 700))
  assert.ok(existsSync(cacheFile), '物理统计结果写入 physical-cache.json')
  const persisted = JSON.parse(readFileSync(cacheFile, 'utf8'))
  assert.equal(persisted.v, 1)
  assert.ok(Object.keys(persisted.entries).length > 0, '缓存文件含物理统计条目')

  // 改一个不在 8 个指纹探针里的深层文件：新实例如果重扫物理，deduped 会变大；命中落盘缓存则保持原值。
  const extraBytes = 4096
  writeBytes(join(fx.dirs.sdkDir, 'lib', 'deep-extra.bin'), extraBytes)
  const secondStats = makeStats()
  const second = await secondStats.versionSizes()
  assert.equal(second.versions['0.3.0-rc.4'], first.versions['0.3.0-rc.4'], '逻辑大小命中已落盘的 size-cache')
  assert.equal(second.dedupedTotalBytes, first.dedupedTotalBytes, '新进程重建 stats 实例命中物理落盘缓存，不重新 lstat')
  assert.equal(second.sharedSavedBytes, first.sharedSavedBytes)
  assert.equal(second.details['0.3.0-rc.4'].exclusiveBytes, first.details['0.3.0-rc.4'].exclusiveBytes)

  // 改指纹探针里的 .modules.yaml：key 变化，新实例必须失效重算并计入新增文件与文件内容。
  writeFileSync(join(fx.v1Modules, '.modules.yaml'), 'layoutVersion: 5\n# changed\n')
  const thirdStats = makeStats()
  const third = await thirdStats.versionSizes()
  assert.equal(third.versions['0.3.0-rc.4'], first.versions['0.3.0-rc.4'] + extraBytes + '# changed\n'.length)
  assert.equal(third.dedupedTotalBytes, first.dedupedTotalBytes + extraBytes + '# changed\n'.length, '指纹变化后不命中旧物理缓存，重新扫描')
  assert.equal(third.details['0.3.0-rc.4'].exclusiveBytes, first.details['0.3.0-rc.4'].exclusiveBytes + extraBytes + '# changed\n'.length)

  // 缓存文件损坏（坏 JSON）：不抛错，按没缓存重新统计并原子重写
  writeFileSync(cacheFile, '{ broken json')
  const fourthStats = makeStats()
  const fourth = await fourthStats.versionSizes()
  assert.equal(fourth.dedupedTotalBytes, third.dedupedTotalBytes)
  assert.equal(fourth.sharedSavedBytes, third.sharedSavedBytes)
  const repaired = JSON.parse(readFileSync(cacheFile, 'utf8'))
  assert.equal(repaired.v, 1)
  assert.ok(Object.keys(repaired.entries).length > 0, '损坏缓存被重新写成合法文件')

  // 缓存文件结构不对（坏条目 / 缺 roots）：坏条目被忽略，结果仍正确并重写
  writeFileSync(cacheFile, JSON.stringify({ v: 1, entries: { bad: { uniqueBytes: 'oops', roots: null } } }))
  const fifthStats = makeStats()
  const fifth = await fifthStats.versionSizes()
  assert.equal(fifth.dedupedTotalBytes, third.dedupedTotalBytes)
  assert.equal(JSON.parse(readFileSync(cacheFile, 'utf8')).v, 1)

  // forget* 明确清掉落盘缓存，防止下次重启误用旧物理结果
  fifthStats.forgetNodeModulesStats(fx.v1)
  assert.equal(existsSync(cacheFile), false, 'forgetNodeModulesStats 清掉落盘物理缓存')
})

test('P0-1/P0-3：store 孤儿统计排除元文件、v11 指纹探测、单趟 versionSizes、顶层 junction 与精确可释放物理估算', async (t) => {
  const fx = createFixture()
  t.after(() => { try { rmSync(fx.root, { recursive: true, force: true }) } catch { /* ignore */ } })

  // 1. 添加 pnpm v11 元文件（index.db-wal / index.db-shm / index.db-journal）与 v11/files 分桶文件
  writeBytes(join(fx.storeDir, 'v11', 'index.db-wal'), 1024)
  writeBytes(join(fx.storeDir, 'v11', 'index.db-shm'), 512)
  writeBytes(join(fx.storeDir, 'v11', 'index.db-journal'), 256)
  const sharedC = join(fx.storeDir, 'v11', 'files', 'cc', 'shared-c')
  const sharedD = join(fx.storeDir, 'v11', 'files', 'dd', 'shared-d')
  writeBytes(sharedC, 800)
  writeBytes(sharedD, 600)
  // sharedC 只被 v2 引用；sharedD 被 v2 和 v3 共同引用（不被 v1 引用）
  linkSync(sharedC, join(fx.v2, 'shared-c.bin'))
  linkSync(sharedD, join(fx.v2, 'shared-d.bin'))
  linkSync(sharedD, join(fx.v3, 'shared-d.bin'))

  // 2. 单趟 versionSizes：不应触发 nodeModulesStats 创建 size-cache.json
  const res = await fx.stats.versionSizes()
  assert.equal(existsSync(join(fx.appDir, 'size-cache.json')), false, 'versionSizes 单趟扫描不再调用 nodeModulesStats')
  assert.equal(res.storeOrphanBytes, fx.storeSizes.storeOnly, '仅统计非元文件的孤儿字节')
  assert.equal(res.storeOrphanFiles, 1, 'index.db / wal / shm / journal 不算孤儿')

  // 3. v11 指纹变化：仅改 v11/index.db-wal 或新增 v11/files 分桶即刷新缓存
  writeBytes(join(fx.storeDir, 'v11', 'files', 'ee', 'orphan-new'), 350)
  const afterBucket = await fx.stats.versionSizes()
  assert.equal(afterBucket.storeOrphanBytes, fx.storeSizes.storeOnly + 350)
  assert.equal(afterBucket.storeOrphanFiles, 2)

  // 4. 精确可释放物理空间预估：
  // - 只删 v2：v2 的独占 + sharedC（仅 v2+store 引用）可释放；sharedA/B（被 v1 引用）和 sharedD（被 v3 引用）不计入
  const reclaimV2 = await fx.stats.reclaimablePhysicalBytes(['0.3.0-rc.3'])
  const v2Detail = res.details['0.3.0-rc.3']
  // v2Detail.exclusiveBytes 是 nlink===1n；sharedC 是 nlink===2n（v2+store）所以不在 exclusiveBytes 里，但仅被 v2 引用所以必须计入可释放！
  assert.equal(reclaimV2, v2Detail.exclusiveBytes + 800, '单删 v2 含独占字节 + 即将变成孤儿的 sharedC')
  // - 同删 v2 与 v3：sharedD 被待删集合共同引用、不被保留的 v1 引用，必须计入且只算一次
  const reclaimV2V3 = await fx.stats.reclaimablePhysicalBytes(['0.3.0-rc.3', '0.2.0'])
  const v3Detail = res.details['0.2.0']
  assert.equal(reclaimV2V3, v2Detail.exclusiveBytes + v3Detail.exclusiveBytes + 800 + 600)

  // 5. 顶层 junction/symlink 统计修复：storeDir 与 version 目录本身是目录链接时仍能统计出真实大小
  const junctionRoot = mkdtempSync(join(tmpdir(), 'dsh-junction-stats-'))
  t.after(() => { try { rmSync(junctionRoot, { recursive: true, force: true }) } catch { /* ignore */ } })
  const realStore = join(junctionRoot, 'real-store')
  const linkStore = join(junctionRoot, 'link-store')
  const realVer = join(junctionRoot, 'real-ver')
  const linkVer = join(junctionRoot, 'link-ver')
  writeBytes(join(realStore, 'v11', 'files', 'aa', 'blob'), 1200)
  writeBytes(join(realVer, 'own.js'), 400)
  linkSync(join(realStore, 'v11', 'files', 'aa', 'blob'), join(realVer, 'linked.js'))
  let topLinked = false
  try {
    symlinkSync(realStore, linkStore, process.platform === 'win32' ? 'junction' : 'dir')
    symlinkSync(realVer, linkVer, process.platform === 'win32' ? 'junction' : 'dir')
    topLinked = true
  } catch { topLinked = false }
  if (topLinked) {
    const jStats = createStorageStats({
      appDir: join(junctionRoot, 'app'),
      getDataDir: () => junctionRoot,
      versionDir: () => linkVer,
      homeDir: () => join(junctionRoot, 'home'),
      safeProfile: (p) => p,
      profileDependencies: () => ({}),
      scanInstalled: () => ['0.3.0-rc.4'],
      isManaged: () => true,
    })
    const phys = await jStats.physicalUsage([linkStore, linkVer], { storeDir: linkStore })
    assert.equal(phys.roots.get(linkStore).logicalBytes, 1200, '顶层 junction store 不能被跳过成 0 B')
    assert.equal(phys.roots.get(linkVer).logicalBytes, 1600, '顶层 junction version 不能被跳过成 0 B')
    assert.equal(phys.uniqueBytes, 1600)
  }
})
