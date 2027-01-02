/**
 * 启动器自更新相关的轻量纯函数与脚本常量。
 * 从 services/self-update.js 拆出以便 server.js 保持对外公开导出，同时将 50 KB 自更新重服务推迟到按需加载。
 */
import { execFile, spawn } from 'node:child_process'
import { statSync, unlinkSync } from 'node:fs'
import { dirname } from 'node:path'
import { promisify } from 'node:util'
import { cmpVer, parseVer } from '../version.js'

const execFileAsync = promisify(execFile)

/**
 * mac 应用层增量更新的落地助手：等启动器退出 → 备份 Resources/app → 换上新目录 →
 * 重签整个 .app → open 重启 → 等启动标记；没等到就回滚、重签、重开旧版。
 */
export const MAC_APP_SWAP_SCRIPT = `
pid=$1; app=$2; staged=$3; bundle=$4; logfile=$5; marker=$6; backup=$7; identity=$8
log() { echo "[$(date '+%Y-%m-%dT%H:%M:%S')] $*" >>"$logfile" 2>/dev/null; }
sign() { codesign --force --deep --sign "$identity" "$bundle" >>"$logfile" 2>&1; }
n=0
while kill -0 "$pid" 2>/dev/null && [ "$n" -lt 450 ]; do sleep 0.2; n=$((n + 1)); done
if kill -0 "$pid" 2>/dev/null; then log "父进程 90 秒内没有退出，放弃更新（暂存目录保留，下次可重试）"; exit 1; fi
rm -f "$marker"
log "替换 $app"
rm -rf "$backup"
if ! mv "$app" "$backup" 2>>"$logfile"; then log "备份失败，放弃更新"; exit 1; fi
if ! mv "$staged" "$app" 2>>"$logfile"; then log "换入失败，回滚"; mv "$backup" "$app"; open "$bundle"; exit 1; fi
if ! sign; then
  log "重新签名失败，回滚"
  rm -rf "$app"
  mv "$backup" "$app"
  sign
  open "$bundle"
  exit 1
fi
# 包内容变了，旧包的隔离属性会让 Gatekeeper 再拦一次；内容已按签名清单逐个校验过
xattr -dr com.apple.quarantine "$bundle" >/dev/null 2>&1
open "$bundle"
n=0
while [ "$n" -lt 225 ]; do
  if [ -f "$marker" ]; then log "新版本启动成功，更新完成"; rm -rf "$backup"; exit 0; fi
  sleep 0.2; n=$((n + 1))
done
log "新版本 45 秒内没有启动成功，开始回滚"
pkill -f "^$bundle/Contents/MacOS/" >/dev/null 2>&1
sleep 1
rm -rf "$app"
mv "$backup" "$app"
sign
open "$bundle"
exit 1
`

export function macSignatureAllowsIncremental(text) {
  const output = String(text || '')
  if (/Signature=adhoc/.test(output)) return { ok: true, identity: '-' }
  if (/not signed at all/.test(output)) return { ok: true, identity: '-' }
  return { ok: false, reason: 'signed', error: '当前包使用固定证书签名，增量更新会破坏签名，请用完整安装包' }
}

/** Windows GUI 安装包独立于启动器运行；新日志有内容才说明安装引擎已开始执行。 */
export function launchWindowsInstaller(file, logFile, { timeoutMs = 15000 } = {}) {
  try { unlinkSync(logFile) } catch (error) { if (error.code !== 'ENOENT') throw error }
  const child = spawn(file, ['/silent', `/log=${logFile}`], {
    cwd: dirname(file),
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
  })
  return new Promise((resolvePromise, reject) => {
    let timer
    let settled = false
    const deadline = Date.now() + timeoutMs
    const finish = (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.removeListener('exit', onExit)
      child.unref()
      if (error) reject(error)
      else resolvePromise({ pid: child.pid, logFile })
    }
    const hasLog = () => {
      try { return statSync(logFile).size > 0 } catch { return false }
    }
    const onExit = (code, signal) => {
      if ((code === 0 || code === 3010) && hasLog()) finish()
      else finish(new Error(`安装程序在开始安装前退出（${signal || `退出码 ${code}`}）。日志：${logFile}`))
    }
    const check = () => {
      if (settled) return
      if (hasLog()) return finish()
      if (Date.now() >= deadline) {
        return finish(new Error(`安装程序尚未开始安装，启动器将保持运行。请检查安装程序是否被挂起或拦截。日志：${logFile}`))
      }
      timer = setTimeout(check, 100)
    }
    child.once('error', (error) => finish(new Error(`安装程序无法启动：${error.message}。日志：${logFile}`)))
    child.once('exit', onExit)
    child.once('spawn', check)
  })
}

/** 用 WScript.Shell 把若干 .lnk 的图标指到 iconTarget。没有快捷方式就直接返回。 */
export async function setShortcutIcon(links, iconTarget) {
  if (!links.length) return
  const quote = (value) => `'${String(value).replace(/'/g, "''")}'`
  const script = links
    .map((link) => `$p=${quote(link)}; $s=(New-Object -ComObject WScript.Shell).CreateShortcut($p); $s.IconLocation=${quote(`${iconTarget},0`)}; $s.Save()`)
    .join('; ')
  await execFileAsync('powershell', ['-NoProfile', '-Command', script], { windowsHide: true, timeout: 15000 })
}

/** 远端能给到的最新版（合并 dist-tags 与 versions，并允许按通道谓词 `accept` 过滤）。 */
export function latestRemoteFor(remote, accept = () => true) {
  const candidates = []
  for (const name of ['latest', 'next', 'alpha']) {
    const tag = typeof remote?.tags?.[name] === 'string' ? remote.tags[name].trim() : ''
    if (tag) candidates.push(tag)
  }
  for (const item of remote?.versions || []) {
    if (item) candidates.push(item)
  }
  let best = ''
  let bestParsed = null
  for (const item of candidates) {
    const parsed = parseVer(item)
    if (!parsed || !accept(item)) continue
    if (!bestParsed || cmpVer(parsed, bestParsed) > 0) {
      best = item
      bestParsed = parsed
    }
  }
  return best
}

/** 更高才算更新；相等或更低都不打扰。 */
export function isNewer(latest, current) {
  const next = parseVer(latest)
  const cur = parseVer(current)
  return Boolean(next && cur && cmpVer(next, cur) > 0)
}
