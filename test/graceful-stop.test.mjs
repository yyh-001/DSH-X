/**
 * #145：Windows 停止实例时，preload 不能直接 process.kill(pid, 'SIGTERM')——Windows 上那是
 * TerminateProcess，dsh 的 SIGTERM 处理器（profile-boot → fiber.dispose → 插件清理）走不到。
 * 管理器通过已鉴权的实例管道发停止指令，preload 在进程内触发同一个监听器，等它自己退出；
 * 管道断开（启动器退出/崩溃）也走同一条优雅退出路径。没有监听器的进程仍按原方式结束。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createInstanceLink } from '../src/instance-link.js'

const preload = fileURLToPath(new URL('../src/compat/instance-link.cjs', import.meta.url))
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function until(check, message, timeoutMs = 8000) {
  const end = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() >= end) assert.fail(message)
    await delay(20)
  }
}

/** 假 dsh：注册和 profile-boot 同语义的 SIGTERM 监听器（dispose 一会儿再退出 0），并打印就绪行。 */
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-graceful-stop-'))
  const entry = join(dir, 'entry.cjs')
  writeFileSync(entry, [
    "const { writeFileSync } = require('node:fs')",
    "const { join } = require('node:path')",
    "process.on('SIGTERM', () => { setTimeout(() => { writeFileSync(join(__dirname, 'cleaned.marker'), 'cleaned'); process.exit(0) }, 120) })",
    "console.log('dsh web: http://127.0.0.1:43210/?token=graceful')",
    'setInterval(() => {}, 1000)',
  ].join('\n'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return { entry, marker: join(dir, 'cleaned.marker') }
}

async function launch(t, entry) {
  const link = await createInstanceLink({ entry, profile: 'web', timeoutMs: 2000 })
  const child = spawn(process.execPath, ['--require', preload, entry, 'web'], {
    env: { ...process.env, ...link.env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  link.bind(child)
  let stdout = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => { stdout += chunk })
  t.after(async () => {
    link.revoke()
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    if (child.exitCode === null && child.signalCode === null) await once(child, 'exit')
  })
  await until(() => stdout.includes('dsh web:'), 'fake dsh must announce readiness')
  return { link, child }
}

test('停止请求经实例管道触发进程内 SIGTERM 处理器，清理完成后才退出', async (t) => {
  const f = fixture(t)
  const { link, child } = await launch(t, f.entry)
  const exited = once(child, 'exit')
  // 就绪行和握手帧一前一后写进管道；轮询到 requestShutdown 真正把帧写进已认证的连接为止。
  await until(() => link.requestShutdown(child), 'shutdown frame must reach the connected instance')
  const [code, signal] = await exited
  assert.equal(code, 0, `exit code must come from the graceful handler, got code=${code} signal=${signal}`)
  assert.equal(signal, null)
  assert.equal(readFileSync(f.marker, 'utf8'), 'cleaned', '插件 dispose 里的清理必须先跑完')
})

test('实例管道断开时也先触发进程内 SIGTERM 处理器，而不是直接硬杀', async (t) => {
  const f = fixture(t)
  const { link, child } = await launch(t, f.entry)
  const exited = once(child, 'exit')
  // 等握手帧被服务端收下（revoke 之前让连接稳定下来；即使没握上手，断开也会走同一个 fail 路径）。
  await delay(250)
  link.revoke()
  const [code, signal] = await exited
  assert.equal(code, 0, `exit code must come from the graceful handler, got code=${code} signal=${signal}`)
  assert.equal(signal, null)
  assert.equal(readFileSync(f.marker, 'utf8'), 'cleaned')
})
