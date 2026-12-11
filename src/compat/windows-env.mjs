/**
 * Windows 系统环境变量保留补丁（防工作区冒出字面量 `%SystemDrive%` 目录）。
 *
 * 问题：
 * 1. `@deepseek-ai/dsh-ptc-runtime-node` 拉起 PTC 子进程（在打包版里就是带
 *    `ELECTRON_RUN_AS_NODE=1` 的 Electron）时，只保留 `PATH / PATHEXT / SYSTEMROOT /
 *    WINDIR / TEMP / TMP` 六个系统变量，把 `SystemDrive`、`ProgramData` 与 `ComSpec`
 *    全删掉了；
 * 2. `@deepseek-ai/libreoffice-kit` 拉起原生辅助进程时的白名单同样漏了 `SystemDrive`
 *    与 `ProgramData`。
 *
 * 当子进程在 `cwd = workspace` 下触发 Windows 缓存/加密/字体 API（展开 `%SystemDrive%\ProgramData\...`）
 * 而进程环境里缺少 `SystemDrive` 时，Windows 会保留字面量 `%SystemDrive%` 当相对路径，
 * 直接在工作区根目录下建出名为 `%SystemDrive%` 的文件夹。
 *
 * 这里只把 `SYSTEMDRIVE`、`PROGRAMDATA`、`COMSPEC` 补回白名单（不放宽任何凭据或用户目录，
 * 不动 `clearProgramEnvironment` 对用户脚本侧 `process.env` 的置空）；锚点不匹配时自动跳过。
 */
const PTC_ANCHOR = 'const STARTUP_ENVIRONMENT_NAMES = new Set(['
const PTC_ADDITIONS = ['"SYSTEMDRIVE"', '"PROGRAMDATA"', '"COMSPEC"']

const LOK_ANCHOR = 'const NATIVE_ENVIRONMENT_KEYS = ['
const LOK_ADDITIONS = ['"SystemDrive"', '"SYSTEMDRIVE"', '"ProgramData"', '"PROGRAMDATA"']

function isPtcTarget(url) {
  return /\/dsh-ptc-runtime-node\/lib\/(?:index|persistent-process|process)\.js(?:\?.*)?$/.test(url)
}

function isLibreOfficeTarget(url) {
  return /\/libreoffice-kit\/lib\/(?:index|cli|editor)\.js(?:\?.*)?$/.test(url)
}

export function patchPtcStartupEnv(source) {
  if (!source.includes(PTC_ANCHOR) || source.includes('"SYSTEMDRIVE"')) return null
  return source.replace(PTC_ANCHOR, `${PTC_ANCHOR}\n\t${PTC_ADDITIONS.join(',\n\t')},`)
}

export function patchLibreOfficeEnv(source) {
  if (!source.includes(LOK_ANCHOR) || source.includes('"SYSTEMDRIVE"')) return null
  return source.replace(LOK_ANCHOR, `${LOK_ANCHOR}\n\t${LOK_ADDITIONS.join(',\n\t')},`)
}

export function load(url, context, nextLoad) {
  const result = nextLoad(url, context)
  const ptc = isPtcTarget(url)
  const lok = !ptc && isLibreOfficeTarget(url)
  if ((!ptc && !lok) || result.format !== 'module' || result.source === undefined) return result
  const source = Buffer.isBuffer(result.source) ? result.source.toString('utf8') : String(result.source)
  const patched = ptc ? patchPtcStartupEnv(source) : patchLibreOfficeEnv(source)
  if (patched === null) return result
  if (process.env.DSH_PERF_DEBUG === '1') {
    console.error(`[compat] Windows 系统变量保留: ${ptc ? 'dsh-ptc-runtime-node' : 'libreoffice-kit'}`)
  }
  return { ...result, source: patched }
}
