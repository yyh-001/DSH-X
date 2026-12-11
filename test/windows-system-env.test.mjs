/**
 * Windows `%SystemDrive%` 目录问题回归测试：
 * 1. ensureWindowsSystemEnv：宿主被精简/空环境拉起时兜底补齐 SystemDrive / SystemRoot /
 *    WINDIR / ProgramData / ComSpec / USERPROFILE / APPDATA / LOCALAPPDATA / TEMP / TMP，
 *    且按大小写不敏感查重（绝不造出 SYSTEMDRIVE + SystemDrive 重复键）；非 Windows 原样透传。
 * 2. src/compat/windows-env.mjs：在 dsh-ptc-runtime-node 与 libreoffice-kit 清理子进程环境时
 *    保留 SYSTEMDRIVE / PROGRAMDATA / COMSPEC，防止工作区里冒出字面量 `%SystemDrive%` 文件夹。
 * 3. shell/env.mjs 与 src/diagnostic-repair.js 的 Windows 系统变量兜底。
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { ensureWindowsSystemEnv } from '../src/services/runtime-env.js'
import { load, patchLibreOfficeEnv, patchPtcStartupEnv } from '../src/compat/windows-env.mjs'

const read = (rel) => readFileSync(fileURLToPath(new URL(`../${rel}`, import.meta.url)), 'utf8')

test('ensureWindowsSystemEnv：空/精简环境下补齐全部 Windows 基础系统变量，避免展开 %SystemDrive% 失败', () => {
  const out = ensureWindowsSystemEnv(
    { PATH: 'C:\\Windows\\System32', DSH_HOME: 'C:\\Users\\demo\\.dsh' },
    {
      isWindows: true,
      homedir: () => 'C:\\Users\\demo',
      tmpdir: () => 'C:\\Users\\demo\\AppData\\Local\\Temp',
    },
  )
  assert.equal(out.SystemRoot, 'C:\\Windows')
  assert.equal(out.WINDIR, 'C:\\Windows')
  assert.equal(out.SystemDrive, 'C:')
  assert.equal(out.ProgramData, 'C:\\ProgramData')
  assert.equal(out.ComSpec, 'C:\\Windows\\system32\\cmd.exe')
  assert.equal(out.USERPROFILE, 'C:\\Users\\demo')
  assert.equal(out.APPDATA, 'C:\\Users\\demo\\AppData\\Roaming')
  assert.equal(out.LOCALAPPDATA, 'C:\\Users\\demo\\AppData\\Local')
  assert.equal(out.TEMP, 'C:\\Users\\demo\\AppData\\Local\\Temp')
  assert.equal(out.TMP, 'C:\\Users\\demo\\AppData\\Local\\Temp')
})

test('ensureWindowsSystemEnv：从非 C 盘 SystemRoot 推导 SystemDrive，且大小写不敏感不制造重复键', () => {
  const out = ensureWindowsSystemEnv(
    {
      SYSTEMROOT: 'D:\\Windows',
      systemdrive: 'D:',
      userprofile: 'D:\\Users\\alice',
    },
    {
      isWindows: true,
      homedir: () => 'C:\\Users\\wrong',
      tmpdir: () => 'D:\\Temp',
    },
  )
  assert.equal(out.SYSTEMROOT, 'D:\\Windows')
  assert.equal('SystemRoot' in out, false, '已有 SYSTEMROOT 时不重复插入 SystemRoot')
  assert.equal(out.systemdrive, 'D:')
  assert.equal('SystemDrive' in out, false, '已有 systemdrive 时不重复插入 SystemDrive')
  assert.equal(out.ProgramData, 'D:\\ProgramData')
  assert.equal(out.WINDIR, 'D:\\Windows')
  assert.equal(out.ComSpec, 'D:\\Windows\\system32\\cmd.exe')
  assert.equal(out.APPDATA, 'D:\\Users\\alice\\AppData\\Roaming')
  assert.equal(out.LOCALAPPDATA, 'D:\\Users\\alice\\AppData\\Local')
  assert.equal(out.TEMP, 'D:\\Temp')
  assert.equal(out.TMP, 'D:\\Temp')
})

test('ensureWindowsSystemEnv：非 Windows 平台原样返回，不注入 Windows 变量', () => {
  const out = ensureWindowsSystemEnv({ PATH: '/usr/bin' }, { isWindows: false })
  assert.deepEqual(out, { PATH: '/usr/bin' })
})

test('compat/windows-env.mjs：为 dsh-ptc-runtime-node 与 libreoffice-kit 保留 SYSTEMDRIVE 与 PROGRAMDATA', () => {
  const ptcSample = `const STARTUP_ENVIRONMENT_NAMES = new Set([\n\t"PATH",\n\t"PATHEXT",\n\t"SYSTEMROOT",\n\t"WINDIR",\n\t"TEMP",\n\t"TMP"\n]);`
  const ptcPatched = patchPtcStartupEnv(ptcSample)
  assert.ok(ptcPatched && ptcPatched.includes('"SYSTEMDRIVE"') && ptcPatched.includes('"PROGRAMDATA"') && ptcPatched.includes('"COMSPEC"'))
  assert.equal(patchPtcStartupEnv(ptcPatched), null, '已打过补丁时不重复注入')
  assert.equal(patchPtcStartupEnv('const OTHER = new Set([])'), null, '不认识的源码原样跳过')

  const lokSample = `const NATIVE_ENVIRONMENT_KEYS = [\n\t"PATH",\n\t"SystemRoot",\n\t"SYSTEMROOT",\n\t"WINDIR",\n\t"COMSPEC",\n\t"PATHEXT"\n];`
  const lokPatched = patchLibreOfficeEnv(lokSample)
  assert.ok(lokPatched && lokPatched.includes('"SystemDrive"') && lokPatched.includes('"SYSTEMDRIVE"') && lokPatched.includes('"ProgramData"'))
  assert.equal(patchLibreOfficeEnv(lokPatched), null)

  // load 钩子只拦目标文件，其余模块原样放行
  const untouched = { format: 'module', source: ptcSample }
  assert.equal(load('file:///other/index.js', {}, () => untouched), untouched)
  const hitPtc = load('file:///node_modules/@deepseek-ai/dsh-ptc-runtime-node/lib/index.js', {}, () => untouched)
  assert.ok(hitPtc.source.includes('"SYSTEMDRIVE"'))
  const hitLok = load('file:///node_modules/@deepseek-ai/libreoffice-kit/lib/index.js', {}, () => ({ format: 'module', source: lokSample }))
  assert.ok(hitLok.source.includes('"SystemDrive"'))
})

test('shell/env.mjs 与 diagnostic-repair.js 均保留并兜底 SystemDrive / ProgramData', () => {
  const shellEnv = read('shell/env.mjs')
  const diag = read('src/diagnostic-repair.js')
  const reg = read('src/compat/register.mjs')
  assert.match(shellEnv, /process\.env\.SystemDrive/)
  assert.match(shellEnv, /process\.env\.ProgramData/)
  assert.match(diag, /'SystemDrive'/)
  assert.match(diag, /'ProgramData'/)
  assert.match(reg, /windows-env\.mjs/)
})

test('真实 dsh 0.3.0-alpha.1（本机已安装时）：PTC 与 LibreOffice Kit 锚点均命中', (t) => {
  const base = process.env.APPDATA
    ? join(process.env.APPDATA, 'DSH', 'data', 'versions', '0.3.0-alpha.1', 'node_modules', '@deepseek-ai')
    : ''
  const ptcFile = base ? join(base, 'dsh-ptc-runtime-node', 'lib', 'index.js') : ''
  const lokFile = base ? join(base, 'libreoffice-kit', 'lib', 'index.js') : ''
  if (!ptcFile || !existsSync(ptcFile)) {
    t.skip('未安装本地 0.3.0-alpha.1 运行时')
    return
  }
  assert.ok(patchPtcStartupEnv(readFileSync(ptcFile, 'utf8')), 'dsh-ptc-runtime-node/lib/index.js 锚点应命中')
  if (existsSync(lokFile)) {
    assert.ok(patchLibreOfficeEnv(readFileSync(lokFile, 'utf8')), 'libreoffice-kit/lib/index.js 锚点应命中')
  }
})
