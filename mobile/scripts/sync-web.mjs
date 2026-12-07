import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const MOBILE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const REPO_ROOT = resolve(MOBILE_DIR, '..')
const DEFAULT_SRC_MOBILE = join(REPO_ROOT, 'src', 'public', 'mobile')
const DEFAULT_SRC_ICON = join(REPO_ROOT, 'src', 'public', 'icon.png')
const DEFAULT_OVERLAY_BRIDGE = join(MOBILE_DIR, 'web-overlay', 'native-bridge.js')
const DEFAULT_WWW_DIR = join(MOBILE_DIR, 'www')

export const MOBILE_WEB_ASSETS = [
  'style.css',
  'app.js',
  'i18n.js',
  'routes.js',
  'pwa-guide.js',
  'manage.js',
  'manifest.json',
]

/**
 * 提取单个 JS 文件中通过相对路径引用的 ESM 模块说明符（`./...` 或 `../...`）。
 * 覆盖 static import/export-from、side-effect import 与 dynamic import()。
 */
export function extractRelativeEsmSpecifiers(source) {
  const cleaned = String(source || '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[ \t])\/\/[^\n]*/gm, '$1')

  const specifiers = new Set()
  const patterns = [
    /(?:^|[;\n])\s*(?:import|export)\s+(?:[\w$]+\s*,\s*)?(?:\{[^}]*\}|\*(?:\s+as\s+[\w$]+)?|[\w$]+)\s+from\s+['"](\.\.?\/[^'"]+)['"]/g,
    /(?:^|[;\n])\s*import\s+['"](\.\.?\/[^'"]+)['"]/g,
    /\bimport\s*\(\s*(?:['"](\.\.?\/[^'"]+)['"]|`(\.\.?\/[^`$]+)`)\s*(?:,[^)]*)?\)/g,
  ]

  for (const re of patterns) {
    let match
    while ((match = re.exec(cleaned)) !== null) {
      const spec = match[1] || match[2]
      if (spec) specifiers.add(spec)
    }
  }
  return [...specifiers]
}

/**
 * 校验目标目录内所有已复制 `.js` 文件的相对 ESM 导入目标是否全部存在，
 * 避免拆分模块漏打包导致 Capacitor WebView 启动后 404 永久白屏。
 */
export function verifyBundledEsmImports(outDir) {
  const missing = []
  const entries = readdirSync(outDir, { withFileTypes: true })
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.js')) continue
    const filePath = join(outDir, entry.name)
    const content = readFileSync(filePath, 'utf8')
    const specifiers = extractRelativeEsmSpecifiers(content)
    for (const specifier of specifiers) {
      const cleanRel = specifier.split(/[?#]/)[0]
      const targetPath = resolve(dirname(filePath), cleanRel)
      if (!existsSync(targetPath)) {
        missing.push(`${entry.name} -> ${specifier}`)
      }
    }
  }
  if (missing.length > 0) {
    throw new Error(
      `syncWeb 完整性校验失败：以下 ESM 相对导入目标缺失于 ${outDir}：\n- ${missing.join('\n- ')}`,
    )
  }
}

/**
 * 将网页版 `/_dshx/m/` 绝对资源引用改写为 Capacitor 本地包相对路径，并注入 `native-bridge.js`。
 * 保持原生 ESM 脚本加载顺序：native-bridge.js 必须在 app.js 之前同步挂上 window.DSHXNative。
 */
export function transformIndexHtml(rawHtml) {
  let html = String(rawHtml || '')
  html = html.replaceAll('/_dshx/m/', './')
  if (!html.includes('./native-bridge.js')) {
    const appScriptTag = '<script type="module" src="./app.js"></script>'
    if (html.includes(appScriptTag)) {
      html = html.replace(
        appScriptTag,
        `<script src="./native-bridge.js"></script>\n  ${appScriptTag}`,
      )
    } else {
      html = html.replace('</body>', '  <script src="./native-bridge.js"></script>\n</body>')
    }
  }
  return html
}

export function syncWeb({
  srcMobileDir = DEFAULT_SRC_MOBILE,
  srcIconPath = DEFAULT_SRC_ICON,
  overlayBridgePath = DEFAULT_OVERLAY_BRIDGE,
  outDir = DEFAULT_WWW_DIR,
} = {}) {
  if (!existsSync(srcMobileDir)) {
    throw new Error(`找不到手机端静态资源目录：${srcMobileDir}`)
  }
  if (!existsSync(overlayBridgePath)) {
    throw new Error(`找不到原生桥接脚本：${overlayBridgePath}`)
  }

  rmSync(outDir, { recursive: true, force: true })
  mkdirSync(outDir, { recursive: true })

  for (const name of MOBILE_WEB_ASSETS) {
    const src = join(srcMobileDir, name)
    if (existsSync(src)) {
      cpSync(src, join(outDir, name))
    }
  }

  const indexSrc = join(srcMobileDir, 'index.html')
  if (!existsSync(indexSrc)) {
    throw new Error(`找不到 index.html：${indexSrc}`)
  }
  const indexHtml = transformIndexHtml(readFileSync(indexSrc, 'utf8'))
  writeFileSync(join(outDir, 'index.html'), indexHtml, 'utf8')

  if (existsSync(srcIconPath)) {
    cpSync(srcIconPath, join(outDir, 'icon.png'))
  }
  cpSync(overlayBridgePath, join(outDir, 'native-bridge.js'))

  verifyBundledEsmImports(outDir)

  return { outDir }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { outDir } = syncWeb()
  console.log(`Synced mobile web assets to ${outDir}`)
}
