/**
 * 薄引导壳（shell/boot.mjs）+ 可热更桌面壳（core/shell/main.mjs）架构护栏：
 * 1. resolveDesktopShellEntry 优先级：活动核心 shell/main.mjs → 源码同目录 → 安装包内置基线核心；
 * 2. BOOT_SHELL_FILES 依赖闭环：薄引导壳里任意文件都不 import 非引导壳模块，避免安装包缺文件；
 * 3. 可热更桌面壳（core/shell/）不静态依赖 electron-updater，并导出 startDesktopShell；
 * 4. shell/env.mjs 二次加载守卫：热更核心里的 env.mjs 不覆写引导壳已定好的 DSH_BUNDLED_NODE；
 * 5. publish.yml 的外壳变更判定与 BOOT_SHELL_FILES 对齐，改 tabs/tray/main/window-ipc 不再触发安装包重建。
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { BOOT_SHELL_FILES, CORE_SHELL_EXCLUDED_FILES, resolveDesktopShellEntry } from '../shell/boot-resolve.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n')

test('resolveDesktopShellEntry 按「活动核心 → 源码同目录 → 内置基线核心」三级回退', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-boot-resolve-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const coreDir = join(dir, 'core-current')
  const bootDir = join(dir, 'app-shell')
  const bundledDir = join(dir, 'bundled-core')
  mkdirSync(join(coreDir, 'shell'), { recursive: true })
  mkdirSync(bootDir, { recursive: true })
  mkdirSync(join(bundledDir, 'shell'), { recursive: true })

  // 1. 三处都没有
  assert.deepEqual(resolveDesktopShellEntry({ coreDir, bootDir, bundledCoreDir: bundledDir }), { entry: '', source: '' })

  // 2. 只有内置基线核心有（老 core/current 缺 shell/ 时兜底）
  writeFileSync(join(bundledDir, 'shell', 'main.mjs'), '')
  assert.deepEqual(resolveDesktopShellEntry({ coreDir, bootDir, bundledCoreDir: bundledDir }), {
    entry: join(bundledDir, 'shell', 'main.mjs'),
    source: 'bundled',
  })

  // 3. 源码同目录有（dev:shell / npm run electron）优先于内置核心
  writeFileSync(join(bootDir, 'main.mjs'), '')
  assert.deepEqual(resolveDesktopShellEntry({ coreDir, bootDir, bundledCoreDir: bundledDir }), {
    entry: join(bootDir, 'main.mjs'),
    source: 'local',
  })

  // 4. 活动核心有（正式热更路径）最高优先
  writeFileSync(join(coreDir, 'shell', 'main.mjs'), '')
  assert.deepEqual(resolveDesktopShellEntry({ coreDir, bootDir, bundledCoreDir: bundledDir }), {
    entry: join(coreDir, 'shell', 'main.mjs'),
    source: 'core',
  })
})

test('薄引导壳文件清单自洽：全部存在且只引用清单内模块', () => {
  const bootSet = new Set(BOOT_SHELL_FILES)
  for (const name of BOOT_SHELL_FILES) {
    const full = join(ROOT, 'shell', name)
    assert.equal(existsSync(full), true, `BOOT_SHELL_FILES 缺少文件：shell/${name}`)
    if (!name.endsWith('.mjs')) continue
    const code = read(`shell/${name}`).replace(/\/\*[\s\S]*?\*\//g, '')
    assert.doesNotMatch(code, /from ['"]\.\.\//, `薄引导壳 shell/${name} 不能反向 import 核心目录`)
    for (const match of code.matchAll(/from ['"]\.\/([^'"]+)['"]/g)) {
      assert.equal(bootSet.has(match[1]), true, `薄引导壳 shell/${name} 引用了未入清单的模块 ./${match[1]}`)
    }
  }
})

test('可热更桌面壳（core/shell/）不静态依赖 electron-updater，且导出 startDesktopShell', () => {
  const excluded = new Set(CORE_SHELL_EXCLUDED_FILES)
  assert.ok(excluded.has('updater.mjs'), 'core/shell 必须排除强依赖 electron-updater 的 updater.mjs')
  assert.ok(excluded.has('boot.mjs'), 'core/shell 排除薄引导壳入口 boot.mjs')
  assert.ok(excluded.has('package.json'), 'core/shell 不带 shell/package.json，防止覆盖安装包外壳版本号')

  const main = read('shell/main.mjs')
  assert.doesNotMatch(main, /^import\s+\{[^}]*\}\s+from\s+['"]\.\/updater\.mjs['"]/m, 'shell/main.mjs 不得静态 import updater.mjs')
  assert.match(main, /export async function startDesktopShell\(/, 'shell/main.mjs 必须导出 startDesktopShell 给薄引导壳调用')
  assert.match(main, /BOOT\?\.createUpdater/, 'shell/main.mjs 优先使用薄引导壳注入的 createUpdater')

  // 检查所有会进 core/shell/ 的 .mjs 均不静态 import updater.mjs 或 electron-updater
  for (const name of readdirSync(join(ROOT, 'shell'))) {
    if (excluded.has(name) || !name.endsWith('.mjs')) continue
    const code = read(`shell/${name}`).replace(/\/\*[\s\S]*?\*\//g, '')
    assert.doesNotMatch(code, /from ['"]electron-updater['"]/, `可热更模块 shell/${name} 不能依赖 electron-updater`)
    assert.doesNotMatch(code, /from ['"]\.\/updater\.mjs['"]/, `可热更模块 shell/${name} 不能静态 import updater.mjs`)
  }
})

test('shell/boot.mjs 捕获桌面壳加载与启动异常并接入核心自动回滚', () => {
  const boot = read('shell/boot.mjs')
  assert.match(boot, /import \{ APP_DIR \} from '\.\/env\.mjs'/, 'env.mjs 必须是 boot.mjs 的首个 import')
  assert.match(boot, /app\.disableHardwareAcceleration\(\)/, '硬件加速必须在 app ready 前决定')
  assert.match(boot, /app\.requestSingleInstanceLock\(\)/, '单实例锁由薄引导壳抢占')
  assert.match(boot, /globalThis\.__DSH_BOOT__ = bootContext/, '加载桌面壳前挂上 __DSH_BOOT__')
  assert.match(boot, /desktopMod\.startDesktopShell\(bootContext\)/, '通过 startDesktopShell 启动热更桌面壳')
  assert.match(boot, /recoverCore\(coreDir, \{ error \}\)/, '热更桌面壳加载报错时触发自动回滚')
  assert.match(boot, /recoverCore\(coreDir, \{ pendingOnly: true, error \}\)/, '热更桌面壳初始化报错时对新核心触发回滚')
})

test('shell/env.mjs 二次加载不清除薄引导壳设置的 DSH_BUNDLED_NODE', () => {
  const envUrl = pathToFileURL(join(ROOT, 'shell', 'env.mjs')).href
  const script = `
    import assert from 'node:assert/strict'
    process.env.DSH_BUNDLED_NODE = '/opt/dsh-x/resources/app/node/node'
    globalThis.__DSH_ENV_INITIALIZED__ = true
    const mod = await import(${JSON.stringify(envUrl)})
    assert.ok(mod.APP_DIR)
    assert.equal(process.env.DSH_BUNDLED_NODE, '/opt/dsh-x/resources/app/node/node')
    console.log('ENV_IDEMPOTENT_OK')
  `
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 10_000 })
  assert.match(out, /ENV_IDEMPOTENT_OK/)
})

test('publish.yml 只在薄引导壳/安装包层变动时重打安装包，不把整目录 shell/ 与打包脚本算作外壳变更', () => {
  const workflow = read('.github/workflows/publish.yml')
  const bootPathsMatch = workflow.match(/boot_paths=\(([\s\S]*?)\)/)
  const bootRuntimeMatch = workflow.match(/boot_runtime_paths=\(([\s\S]*?)\)/)
  assert.ok(bootPathsMatch && bootRuntimeMatch, 'publish.yml 应定义 boot_paths 与 boot_runtime_paths')

  const parsePaths = (block) => block.trim().split(/\s+/).filter(Boolean)
  const bootPaths = parsePaths(bootPathsMatch[1])
  const bootRuntimePaths = parsePaths(bootRuntimeMatch[1])

  // 不再整目录监控 shell/
  assert.equal(bootPaths.includes('shell/'), false, 'boot_paths 不能包含整目录 shell/')
  assert.equal(bootRuntimePaths.includes('shell/'), false, 'boot_runtime_paths 不能包含整目录 shell/')
  // 热更桌面模块不在触发列表里
  for (const hotFile of ['shell/main.mjs', 'shell/tabs.mjs', 'shell/tray.mjs', 'shell/window-ipc.mjs', 'shell/browser-guests.mjs', 'shell/preload.cjs']) {
    assert.equal(bootPaths.includes(hotFile), false, `${hotFile} 应走核心热更，不触发重打安装包`)
  }
  // 打包脚本属于内核/构建层，改核心包清单或随包协议文件不应触发三平台安装包
  for (const buildFile of ['scripts/pack.mjs', 'scripts/pack-common.mjs']) {
    assert.equal(bootPaths.includes(buildFile), false, `${buildFile} 属于内核/构建层，不应触发重打安装包`)
  }
  // 每个薄引导壳文件都必须在两个列表里，防止漏配导致新引导壳未发安装包；
  // shell/package.json 例外：只比较版本号与关键字段，仅 license 等元数据变化不算外壳变更。
  for (const name of BOOT_SHELL_FILES) {
    if (name === 'package.json') continue
    assert.equal(bootPaths.includes(`shell/${name}`), true, `boot_paths 缺少 shell/${name}`)
    assert.equal(bootRuntimePaths.includes(`shell/${name}`), true, `boot_runtime_paths 缺少 shell/${name}`)
  }
  assert.equal(bootPaths.includes('shell/package.json'), false, 'shell/package.json 应由关键字段比较处理，不放进静态路径列表')
  assert.match(workflow, /shell_manifest_fields_changed\(\) \{/, 'publish.yml 应定义 shell/package.json 关键字段比较函数')
  assert.match(workflow, /shell_manifest_fields_changed "\$prev" "\$tag"/, 'prepare 应按关键字段判断外壳清单变化')
  assert.match(workflow, /shell_manifest_fields_changed "\$prev" "\$tag" version/, '外壳版本检查应忽略版本号本身比较其余关键字段')
  assert.match(workflow, /\["name", "version", "type", "main", "dependencies", "devDependencies"/, '关键字段应覆盖名称、版本、入口与依赖')
})
