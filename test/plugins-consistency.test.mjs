import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { COMPUTER_USE_PLUGIN, DESKTOP_PLUGINS, parseDshVersion } from '../src/desktop-plugins.js'

/**
 * 首方插件清单与同步引擎一致性护栏：
 * 1. src/desktop-plugins.js 中声明的精确版本（spec）与最低内核要求（minDsh）
 *    必须与 plugins/<name>/package.json 严格一致，避免一键安装装到旧版或版本门槛漂移。
 * 2. plugins/dsh-x-sync/lib/engine/* 必须严格按 plugins/dsh-x-sync/scripts/sync-engine.mjs
 *    的规则与 src/{sync,zipfile,version}.js 保持同步，避免启动器侧安全/逻辑修复未同步到插件。
 */

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8')
const normalizeLf = (text) => text.replace(/\r\n/g, '\n')

/** 从 dsh.compatibility.dsh（如 ">=0.2.1-rc.2 <0.3.0-0"）中提取下限版本号。 */
function extractMinDsh(range) {
  const match = String(range ?? '').trim().match(/^>=\s*([^\s<>=]+)/)
  return match ? match[1] : null
}

/** 从 sync-engine.mjs 读取它负责拷贝的文件列表，避免脚本加了新文件而测试漏查。 */
function readSyncEngineFiles() {
  const script = read('plugins/dsh-x-sync/scripts/sync-engine.mjs')
  const match = script.match(/const\s+FILES\s*=\s*\[([^\]]+)\]/)
  assert.ok(match, 'plugins/dsh-x-sync/scripts/sync-engine.mjs 中找不到 const FILES = [...]')
  return [...match[1].matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1])
}

test('src/desktop-plugins.js 的 spec 与 minDsh 与 plugins/*/package.json 严格一致', () => {
  const entries = [...DESKTOP_PLUGINS, COMPUTER_USE_PLUGIN]
  assert.ok(entries.length > 0, 'desktop-plugins.js 至少应声明一个首方插件')

  for (const entry of entries) {
    const manifestPath = join(ROOT, 'plugins', entry.name, 'package.json')
    assert.equal(existsSync(manifestPath), true, `找不到插件清单：plugins/${entry.name}/package.json`)

    const pkg = JSON.parse(readFileSync(manifestPath, 'utf8'))
    assert.equal(pkg.name, entry.name, `${entry.name} 的 package.json name 不匹配`)
    // 一键安装与按需添加钉死精确版本：改完插件版本未同步 desktop-plugins.js 会导致装到旧包
    assert.equal(
      entry.spec,
      pkg.version,
      `src/desktop-plugins.js 中 ${entry.name}.spec (${entry.spec}) 与 plugins/${entry.name}/package.json version (${pkg.version}) 不一致`,
    )

    assert.notEqual(parseDshVersion(entry.minDsh), null, `${entry.name}.minDsh (${entry.minDsh}) 不是合法版本号`)
    const declaredMin = extractMinDsh(pkg.dsh?.compatibility?.dsh)
    assert.ok(declaredMin, `plugins/${entry.name}/package.json 缺少有效的 dsh.compatibility.dsh 下限`)
    assert.equal(
      entry.minDsh,
      declaredMin,
      `src/desktop-plugins.js 中 ${entry.name}.minDsh (${entry.minDsh}) 与 package.json dsh.compatibility.dsh 下限 (${declaredMin}) 不一致`,
    )
  }
})

test('plugins/dsh-x-sync/lib/engine 与 src/ 严格按 sync-engine.mjs 规则保持同步', () => {
  const files = readSyncEngineFiles()
  assert.ok(files.includes('sync.js'), `sync-engine.mjs 的 FILES 必须包含 sync.js，实际：${files.join(', ')}`)

  // 确认 sync-engine.mjs 自身的默认路径在当前仓库结构下能命中 src/sync.js
  const pluginRoot = join(ROOT, 'plugins', 'dsh-x-sync')
  const resolvedSource = [resolve(pluginRoot, '..', '..'), resolve(pluginRoot, '..', 'strategies')]
    .flatMap((dir) => [join(dir, 'src'), dir])
    .find((dir) => existsSync(join(dir, 'sync.js')))
  assert.equal(resolvedSource, join(ROOT, 'src'), 'sync-engine.mjs 默认路径应解析到当前仓库的 src/ 目录')

  for (const name of files) {
    const srcText = normalizeLf(read(`src/${name}`))
    const expectedHeader = `// ⚠ 这个文件是从 DSH-X 启动器仓库拷过来的（strategies/src/${name}），别在这里改：\n// 改那边，然后在本目录跑 \`npm run sync-engine\` 重新拷贝。\n`
    const expected = expectedHeader + srcText
    const actual = normalizeLf(read(`plugins/dsh-x-sync/lib/engine/${name}`))

    assert.equal(
      actual,
      expected,
      `plugins/dsh-x-sync/lib/engine/${name} 与 src/${name} 不一致，请在 plugins/dsh-x-sync 目录运行 npm run sync-engine`,
    )
  }
})

test('plugins/dsh-x-sync/package.json 元信息完整且包含 sync-engine 脚本', () => {
  const pkg = JSON.parse(read('plugins/dsh-x-sync/package.json'))
  assert.equal(pkg.name, 'dsh-x-sync')
  assert.match(pkg.version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/, `dsh-x-sync 版本号不合法：${pkg.version}`)
  assert.equal(pkg.scripts?.['sync-engine'], 'node scripts/sync-engine.mjs')
})
