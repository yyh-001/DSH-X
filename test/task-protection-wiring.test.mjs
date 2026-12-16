/**
 * 任务级保护的接线：核心的退出/更新/重启路由必须经过活动任务检查，
 * 外壳必须把「继续 / 取消」交给原生对话框，默认按钮留给取消。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const read = (path) => readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url)), 'utf8')

test('退出 / 更新 / 重启前的任务风险接线完整，原生确认默认落在取消', () => {
  const main = read('shell/main.mjs')
  const server = read('src/server.js')
  assert.match(main, /confirmTaskRisk:\s*\(request\)\s*=>\s*confirmTaskRisk\(request\)/, '核心能回调外壳的原生确认')
  assert.match(main, /server\.inspectActiveTasks\(\)/, '退出前查活动任务')
  assert.match(main, /defaultId:\s*1,[\s\S]{0,80}cancelId:\s*1,/, '回车不能误中断任务')
  for (const kind of ['shell-update', 'self-install', 'core-update', 'restart']) {
    assert.match(server, new RegExp(`allowInterruptTasks\\('${kind}'\\)`), `${kind} 路由没有任务门`)
  }
  assert.match(server, /typeof host\.confirmTaskRisk !== 'function'/, '纯浏览器 / 单测宿主保持原流程')
  assert.match(server, /risky:\s*activeTasks \|\| scheduledTasks \|\| unknown/, 'unknown 也必须当作风险')
})
