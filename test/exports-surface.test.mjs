import assert from 'node:assert/strict'
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

/**
 * 公共模块的导出被谁具名导入/再导出，逐个对照现存导出。
 *
 * 动机：#63 把 APP_DIR 从 platform.js 挪进 filemanager.js 时漏了 shell/main.mjs，
 * 测试套件不加载 shell/（Electron 主进程才加载），结果打出来的安装包一起动就崩——
 * 这种「导出挪窝漏改消费者」只能靠结构检查兜住。
 *
 * 动态覆盖 src/*.{js,mjs}、src/routes/*.{js,mjs}、src/services/*.{js,mjs} 与非 Electron 的
 * shell/*.mjs，并按相对路径解析到精确目标模块，避免同名文件（如 src/sessions.js 与
 * src/routes/sessions.js）互相串台。
 */

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const SKIP = new Set(['node_modules', 'release', 'vendor', 'data', 'target'])
const MODULE_DIRS = ['src', 'src/routes', 'src/services', 'shell']

function* sources(dir) {
  for (const entry of readdirSync(dir)) {
    // 跳过点目录/点文件（.git、本地临时目录 .tmp-* 等）与构建产物目录，避免工作区杂项误伤
    if (entry.startsWith('.') || SKIP.has(entry)) continue
    const path = join(dir, entry)
    let info
    try {
      info = lstatSync(path)
    } catch {
      continue
    }
    if (info.isSymbolicLink()) continue
    if (info.isDirectory()) {
      yield* sources(path)
    } else if (/\.(js|mjs|cjs)$/.test(entry)) {
      yield path
    }
  }
}

/** 扫描并导入所有纯 Node 可加载的导出模块，按仓库相对路径索引。 */
async function loadExportedModules() {
  const modules = new Map()
  const deferred = []

  for (const dir of MODULE_DIRS) {
    const absDir = join(ROOT, dir)
    if (!existsSync(absDir)) continue
    for (const entry of readdirSync(absDir, { withFileTypes: true })) {
      if (!entry.isFile() || !/\.(js|mjs)$/.test(entry.name)) continue
      const rel = `${dir}/${entry.name}`
      const abs = join(absDir, entry.name)
      const text = readFileSync(abs, 'utf8')
      // 没有 export 的文件是 CLI / 独立入口脚本（start.js、plugin-tool.js 等），不能直接 import
      if (!/^\s*export\s/m.test(text)) continue
      // 仅 Electron 进程可用的模块在纯 Node 测试里跳过
      if (/^\s*import\b[^'"]*['"]electron['"]/m.test(text)) continue
      // shell/env.mjs 顶层会改 process.env，留到其余模块加载完再隔离加载并还原环境
      if (rel === 'shell/env.mjs') {
        deferred.push({ rel, abs })
        continue
      }
      try {
        modules.set(rel, await import(pathToFileURL(abs).href))
      } catch (error) {
        if (/\belectron\b/i.test(String(error?.message || ''))) continue
        throw error
      }
    }
  }

  for (const { rel, abs } of deferred) {
    const envKeys = ['PATH', 'DSH_RUNTIME_NODE', 'DSH_APP_WINDOW', 'DSH_INTERNAL_TABS', 'DSH_SHELL_PREFS']
    const saved = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]))
    try {
      modules.set(rel, await import(pathToFileURL(abs).href))
    } finally {
      for (const key of envKeys) {
        if (saved[key] === undefined) delete process.env[key]
        else process.env[key] = saved[key]
      }
    }
  }

  return modules
}

/** 提取相对路径的具名 import / export ... from；先剥注释，别把示例代码当成真的导入。 */
function relativeNamedRefs(rawSource, importerPath) {
  const source = rawSource.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
  const pattern = /(?:^|[\r\n])\s*(?:import|export)\s*(?:[\w$]+\s*,\s*)?\{([^}]*)\}\s*from\s*['"](\.[^'"]+)['"]/g
  const refs = []
  for (const match of source.matchAll(pattern)) {
    const targetRel = relative(ROOT, resolve(dirname(importerPath), match[2])).replace(/\\/g, '/')
    for (const item of match[1].split(',')) {
      const name = item.trim().split(/\s+as\s+/)[0]
      if (name) refs.push({ targetRel, name })
    }
  }
  return refs
}

test('对核心模块与非 Electron 外壳模块的具名导入/再导出都指向现存导出', async () => {
  const modules = await loadExportedModules()
  assert.ok(modules.size >= 50, `应覆盖绝大多数 src/ 与 shell/ 模块，实际仅加载 ${modules.size}`)

  const checked = []
  for (const file of sources(ROOT)) {
    const relImporter = relative(ROOT, file).replace(/\\/g, '/')
    const source = readFileSync(file, 'utf8')
    for (const { targetRel, name } of relativeNamedRefs(source, file)) {
      const namespace = modules.get(targetRel)
      if (!namespace) continue
      checked.push(`${relImporter} -> ${targetRel}:${name}`)
      assert.ok(name in namespace, `${relImporter} 从 ${targetRel} 导入的 ${name} 已不存在（导出挪窝时漏改了消费者？）`)
    }
  }
  assert.ok(checked.length >= 200, `至少该扫到几百条具名导入，实际 ${checked.length}`)
})
