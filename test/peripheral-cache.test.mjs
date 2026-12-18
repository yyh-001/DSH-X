/**
 * 外围缓存诊断/清理与启动自愈单测（全部在隔离临时目录内运行，绝不触碰真实用户数据）：
 * - removePluginProfilesForVersion：仅删除目标版本的 plugin-profile JSON；
 * - pruneCoreBackups：保留最新 1 份 current.bak-*，绝不触碰 current / previous；
 * - reconcileNpmBackups：崩溃残留恢复、已完成转换冗余备份清理、活跃进程/锁跳过；
 * - createPeripheralCacheService：白名单清理（webview / Electron 缓存 / pnpm-cache / npm-cache /
 *   非运行版本 compile-cache / 多余 core 备份），严守用户态防误删保护与锁定文件优雅跳过。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  createPeripheralCacheService,
  isStrictlyInside,
  pruneCoreBackups,
  reconcileNpmBackups,
  removePluginProfilesForVersion,
} from '../src/services/peripheral-cache.js'
import { npmCacheDir, pnpmCacheDir } from '../src/registry.js'
import { compileCacheDir } from '../src/services/runtime-env.js'

function writeBytes(path, bytes) {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, Buffer.alloc(bytes, 1))
  return bytes
}

function writeText(path, text) {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, text, 'utf8')
}

test('isStrictlyInside：严格路径边界校验，防路径逃逸与根目录误删', () => {
  const base = join(tmpdir(), 'dsh-inside-base')
  assert.equal(isStrictlyInside(base, join(base, 'sub')), true)
  assert.equal(isStrictlyInside(base, join(base, 'a', 'b')), true)
  assert.equal(isStrictlyInside(base, base), false, '不能等于父目录本身')
  assert.equal(isStrictlyInside(base, join(base, '..')), false, '不能逃逸到父级')
  assert.equal(isStrictlyInside(base, `${base}-other`), false, '不能匹配兄弟前缀')
})

test('removePluginProfilesForVersion：只清理对应版本，保留其他版本与非 JSON 文件', async (t) => {
  const appDir = mkdtempSync(join(tmpdir(), 'dsh-pp-'))
  t.after(() => { try { rmSync(appDir, { recursive: true, force: true }) } catch { /* ignore */ } })

  const dir = join(appDir, 'plugin-profile')
  writeText(join(dir, '0.3.0-rc.4@web.json'), '{}')
  writeText(join(dir, '0.3.0-rc.4@work.json'), '{}')
  writeText(join(dir, '0.3.0-rc.40@web.json'), '{}')
  writeText(join(dir, '0.3.0-rc.5@web.json'), '{}')
  writeText(join(dir, '0.3.0-rc.4@web.txt'), 'keep')

  const removed = await removePluginProfilesForVersion('0.3.0-rc.4', appDir)
  assert.equal(removed, 2)
  assert.equal(existsSync(join(dir, '0.3.0-rc.4@web.json')), false)
  assert.equal(existsSync(join(dir, '0.3.0-rc.4@work.json')), false)
  assert.equal(existsSync(join(dir, '0.3.0-rc.40@web.json')), true, '版本号前缀相似也不能误删')
  assert.equal(existsSync(join(dir, '0.3.0-rc.5@web.json')), true)
  assert.equal(existsSync(join(dir, '0.3.0-rc.4@web.txt')), true)
})

test('pruneCoreBackups：保留最新 1 份 current.bak-*，清理更早备份，绝不触碰 current / previous', async (t) => {
  const appDir = mkdtempSync(join(tmpdir(), 'dsh-core-bak-'))
  t.after(() => { try { rmSync(appDir, { recursive: true, force: true }) } catch { /* ignore */ } })

  const coreDir = join(appDir, 'core')
  const current = join(coreDir, 'current')
  const previous = join(coreDir, 'previous')
  const b1 = join(coreDir, 'current.bak-0.2.0')
  const b2 = join(coreDir, 'current.bak-0.3.0')
  const b3 = join(coreDir, 'current.bak-0.3.1')
  writeText(join(current, 'server.js'), '// current')
  writeText(join(previous, 'server.js'), '// previous')
  writeBytes(join(b1, 'data.bin'), 100)
  writeBytes(join(b2, 'data.bin'), 200)
  writeBytes(join(b3, 'data.bin'), 300)

  const now = Date.now()
  utimesSync(b1, new Date(now - 30_000), new Date(now - 30_000))
  utimesSync(b2, new Date(now - 20_000), new Date(now - 20_000))
  utimesSync(b3, new Date(now - 10_000), new Date(now - 10_000))

  const logs = []
  const removed = await pruneCoreBackups(coreDir, { keep: 1, activeCoreDir: current, pushLog: (l) => logs.push(l) })
  assert.deepEqual(removed.sort(), ['current.bak-0.2.0', 'current.bak-0.3.0'].sort())
  assert.equal(existsSync(b1), false)
  assert.equal(existsSync(b2), false)
  assert.equal(existsSync(b3), true, '最新的 1 份备份必须安全保留')
  assert.equal(existsSync(join(current, 'server.js')), true, '绝不触碰 current/')
  assert.equal(existsSync(join(previous, 'server.js')), true, '绝不触碰 previous/')
  assert.ok(logs.some((line) => /已清理多余核心历史备份/.test(line)))
})

test('pruneCoreBackups：完整备份优先于半删残骸保留，并按目录名时间戳倒序挑选最新备份', async (t) => {
  const appDir = mkdtempSync(join(tmpdir(), 'dsh-core-bak-order-'))
  t.after(() => { try { rmSync(appDir, { recursive: true, force: true }) } catch { /* ignore */ } })

  const coreDir = join(appDir, 'core')
  const current = join(coreDir, 'current')
  const olderComplete = join(coreDir, 'current.bak-20261218-172315-old')
  const latestComplete = join(coreDir, 'current.bak-20261218-180000-new')
  const halfDeleted = join(coreDir, 'current.bak-20261218-183000-partial')

  writeText(join(current, 'server.js'), '// current')
  writeText(join(current, 'package.json'), '{"name":"dsh-x-core"}')

  // 较早完整备份：含 package.json + src/server.js
  writeText(join(olderComplete, 'package.json'), '{"version":"0.3.1-rc.6"}')
  writeText(join(olderComplete, 'src', 'server.js'), '// older complete')

  // 最新完整备份：含 package.json + server.js
  writeText(join(latestComplete, 'package.json'), '{"version":"0.3.1-rc.7"}')
  writeText(join(latestComplete, 'server.js'), '// latest complete')

  // 旧的半删目录（缺少 package.json，仅残留 server.js 与残骸文件），且目录名时间戳与 mtime 都更新
  writeText(join(halfDeleted, 'server.js'), '// leftover')
  writeBytes(join(halfDeleted, 'node_modules', 'leftover.bin'), 128)

  const now = Date.now()
  utimesSync(latestComplete, new Date(now - 30_000), new Date(now - 30_000))
  utimesSync(olderComplete, new Date(now - 10_000), new Date(now - 10_000))
  utimesSync(halfDeleted, new Date(now), new Date(now))

  const removed = await pruneCoreBackups(coreDir, { keep: 1, activeCoreDir: current })
  assert.deepEqual(
    removed.sort(),
    ['current.bak-20261218-172315-old', 'current.bak-20261218-183000-partial'].sort(),
  )
  assert.equal(existsSync(latestComplete), true, '必须保留最新完整备份，不能因半删目录 mtime 更新而被误删')
  assert.equal(existsSync(olderComplete), false, '较早完整备份按目录名时间戳倒序应被清理')
  assert.equal(existsSync(halfDeleted), false, '缺少 package.json 的半删残骸必须优先被清理')
})

test('reconcileNpmBackups：损坏版本自动回滚恢复、完整版本冗余备份清理、活跃进程与忙锁安全跳过', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'dsh-reconcile-'))
  t.after(() => { try { rmSync(dataDir, { recursive: true, force: true }) } catch { /* ignore */ } })

  const versionDir = (ver) => join(dataDir, 'versions', ver)
  const tmpDir = join(dataDir, 'tmp')

  // 1) 版本缺失/损坏（缺 bin.js 且残存 .pnpm）+ 备份完整 + 死 PID → 自动恢复并置 store 孤儿标记
  const vRestore = '0.3.0-rc.4'
  const brokenTarget = versionDir(vRestore)
  mkdirSync(join(brokenTarget, 'node_modules', '.pnpm'), { recursive: true })
  writeText(join(brokenTarget, 'partial.txt'), 'broken')
  const restoreBackup = join(tmpDir, `npm-backup-${vRestore}-999991-1700000000`)
  writeText(join(restoreBackup, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'), '// restored bin')

  // 2) 版本已完整有效 + 残留冗余备份 → 安全删除备份
  const vClean = '0.3.0-rc.5'
  writeText(join(versionDir(vClean), 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'), '// complete bin')
  const cleanBackup = join(tmpDir, `npm-backup-${vClean}-999992-1700000001`)
  writeText(join(cleanBackup, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'), '// old npm bin')

  // 3) 属主 PID 仍存活 → 跳过
  const vAlive = '0.3.0-rc.6'
  const aliveBackup = join(tmpDir, `npm-backup-${vAlive}-424242-1700000002`)
  writeText(join(aliveBackup, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'), '// alive bin')

  // 4) 当前正处于转换/安装锁 → 跳过
  const vBusy = '0.3.0-rc.7'
  const busyBackup = join(tmpDir, `npm-backup-${vBusy}-999993-1700000003`)
  writeText(join(busyBackup, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'), '// busy bin')

  let orphaned = 0
  const forgotten = []
  let savedVersions = null
  const result = await reconcileNpmBackups({
    dataDir,
    versionDir,
    listedVersions: () => [vRestore, vClean],
    loadConfig: async () => ({ versions: [vClean] }),
    saveConfig: async (cfg) => { savedVersions = cfg.versions },
    isBusyVersion: (ver) => ver === vBusy,
    isPidAlive: (pid) => pid === 424242,
    forgetNodeModulesStats: (dir) => forgotten.push(dir),
    forgetStoreStats: () => forgotten.push('store'),
    onStoreOrphaned: () => { orphaned += 1 },
  })

  assert.deepEqual(result.restored, [vRestore])
  assert.deepEqual(result.cleaned, [vClean])
  assert.equal(readFileSync(join(versionDir(vRestore), 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'), 'utf8'), '// restored bin')
  assert.equal(existsSync(join(versionDir(vRestore), 'partial.txt')), false, '先清理残骸再恢复')
  assert.equal(existsSync(restoreBackup), false)
  assert.equal(existsSync(cleanBackup), false, '目标有效时清理冗余备份')
  assert.equal(existsSync(aliveBackup), true, '活跃进程备份不可误动')
  assert.equal(existsSync(busyBackup), true, '忙碌版本备份不可误动')
  assert.equal(orphaned, 1, '存在 .pnpm 残骸时通知标记待回收')
  assert.deepEqual(savedVersions, [vRestore, vClean])
  assert.ok(forgotten.includes(versionDir(vRestore)) && forgotten.includes('store'))
})

test('createPeripheralCacheService：白名单清理、严禁删用户态、Electron 锁定文件优雅跳过、忙碌拦截', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-peripheral-'))
  t.after(() => { try { rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ } })

  const appDir = join(root, 'app')
  const dataDir = join(root, 'data')

  // 1) webview + electron 缓存 + electron 用户数据（严禁删除！）
  writeBytes(join(appDir, 'webview', 'EBWebView', 'cache.dat'), 500)
  writeBytes(join(appDir, 'electron', 'Cache', 'Cache_Data', 'f_0001'), 1000)
  writeBytes(join(appDir, 'electron', 'Cache', 'Cache_Data', 'locked_data_0'), 400)
  writeBytes(join(appDir, 'electron', 'Code Cache', 'js', 'item.bin'), 300)
  writeBytes(join(appDir, 'electron', 'GPUCache', 'data_0'), 200)
  writeBytes(join(appDir, 'electron', 'DawnCache', 'shader.bin'), 150)
  writeBytes(join(appDir, 'electron', 'GrShaderCache', 'gr.bin'), 120)
  writeBytes(join(appDir, 'electron', 'ShaderCache', 'sh.bin'), 130)
  writeBytes(join(appDir, 'electron', 'Partitions', 'dsh', 'Cache', 'part_cache.bin'), 250)

  // 用户登录态与配置（严禁被清理）
  const protectedFiles = [
    join(appDir, 'electron', 'Network', 'Cookies'),
    join(appDir, 'electron', 'Local Storage', 'leveldb', '000003.log'),
    join(appDir, 'electron', 'IndexedDB', 'https_example.indexeddb.leveldb', 'CURRENT'),
    join(appDir, 'electron', 'Preferences'),
    join(appDir, 'electron', 'Partitions', 'dsh', 'Cookies'),
    join(appDir, 'electron', 'Partitions', 'dsh', 'Local Storage', 'leveldb', 'LOCK'),
    join(appDir, 'settings.json'),
  ]
  for (const file of protectedFiles) writeText(file, 'user-state-do-not-delete')

  // 2) pnpm-cache / npm-cache / compile-cache（运行中与空闲版本） / core 备份
  writeBytes(join(pnpmCacheDir(dataDir), 'metadata', 'a.json'), 700)
  writeBytes(join(npmCacheDir(dataDir), '_cacache', 'b.bin'), 800)
  writeBytes(join(compileCacheDir(dataDir, '0.3.0-rc.4'), 'v8.cache'), 600) // 运行中：必须保留
  writeBytes(join(compileCacheDir(dataDir, '0.3.0-rc.3'), 'v8.cache'), 900) // 未运行：可清理

  const bakOld = join(appDir, 'core', 'current.bak-0.2.0')
  const bakNew = join(appDir, 'core', 'current.bak-0.3.0')
  const coreCur = join(appDir, 'core', 'current')
  writeBytes(join(bakOld, 'old.js'), 350)
  writeBytes(join(bakNew, 'new.js'), 450)
  writeText(join(coreCur, 'server.js'), '// current core')
  const now = Date.now()
  utimesSync(bakOld, new Date(now - 20_000), new Date(now - 20_000))
  utimesSync(bakNew, new Date(now - 10_000), new Date(now - 10_000))

  // 非 Electron 模式下不暴露 webview
  const webModeSvc = createPeripheralCacheService({
    appDir,
    getDataDir: () => dataDir,
    inElectron: false,
    runningVersions: () => ['0.3.0-rc.4'],
    compileCacheDir,
    pnpmCacheDir,
    npmCacheDir,
    activeCoreDir: coreCur,
  })
  const webViewItems = (await webModeSvc.inspect()).items.map((item) => item.key)
  assert.equal(webViewItems.includes('webview'), false, '非 Electron 模式不清理 webview')

  // Electron 模式下含全部安全可清理项
  let busyMsg = ''
  const svc = createPeripheralCacheService({
    appDir,
    getDataDir: () => dataDir,
    inElectron: true,
    runningVersions: () => ['0.3.0-rc.4'],
    isBusy: () => busyMsg,
    compileCacheDir,
    pnpmCacheDir,
    npmCacheDir,
    activeCoreDir: coreCur,
    removeFile: async (path) => {
      if (path.endsWith('locked_data_0')) {
        const err = new Error('EBUSY: resource busy or locked')
        err.code = 'EBUSY'
        throw err
      }
      rmSync(path, { force: true })
    },
  })

  // 忙碌时拒绝清理（409）
  busyMsg = '正在安装 0.3.0-rc.5'
  await assert.rejects(svc.cleanup(), (err) => err.statusCode === 409 && /正在安装/.test(err.message))
  busyMsg = ''

  const before = await svc.inspect()
  assert.deepEqual(before.items.map((i) => i.key).sort(), ['compile-cache', 'core-backups', 'electron-cache', 'npm-cache', 'pnpm-cache', 'webview'])
  assert.equal(before.items.find((i) => i.key === 'webview').label, '旧版 WebView2 遗留')
  assert.equal(before.items.find((i) => i.key === 'compile-cache').bytes, 900, '只统计非运行版本的 compile-cache')
  assert.equal(before.items.find((i) => i.key === 'core-backups').bytes, 350, '只统计超出最新 1 份的历史备份')

  const cleaned = await svc.cleanup()
  assert.equal(cleaned.ok, true)
  assert.equal(cleaned.skippedFiles, 1, '被占用的 locked_data_0 应优雅跳过并计入 skippedFiles')
  assert.equal(cleaned.skippedBytes, 400)
  const expectedTotalBefore = 500 + (1000 + 400 + 300 + 200 + 150 + 120 + 130 + 250) + 700 + 800 + 900 + 350
  assert.equal(before.totalBytes, expectedTotalBefore)
  assert.equal(cleaned.freedBytes, expectedTotalBefore - 400, '实际释放字节精确扣除了被跳过的锁定文件')

  // 所有用户态文件 + 运行中版本 compile-cache + 最新 1 份 core 备份 + current core 必须完好无损！
  for (const file of protectedFiles) {
    assert.equal(existsSync(file), true, `严禁误删用户数据：${file}`)
  }
  assert.equal(existsSync(join(compileCacheDir(dataDir, '0.3.0-rc.4'), 'v8.cache')), true, '运行中版本 compile-cache 保留')
  assert.equal(existsSync(bakNew), true, '最新 1 份核心备份保留')
  assert.equal(existsSync(bakOld), false, '更早核心备份已清理')
  assert.equal(existsSync(join(coreCur, 'server.js')), true)
  assert.equal(existsSync(join(appDir, 'webview')), false)
  assert.equal(existsSync(pnpmCacheDir(dataDir)), false)
  assert.equal(existsSync(npmCacheDir(dataDir)), false)
  assert.equal(cleaned.after.totalBytes, 400, '清理后仅剩被占用的 400B 文件')
})
