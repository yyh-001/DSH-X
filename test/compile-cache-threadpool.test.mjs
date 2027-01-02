import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { copyAppFiles } from '../scripts/pack-common.mjs'
import { installCompileCache } from '../src/perf/compile-cache.mjs'
import { compileCacheDir, dshEnv, recommendedThreadpoolSize } from '../src/server.js'

const ROOT = fileURLToPath(new URL('..', import.meta.url))

function withEnv(overrides, fn) {
  const prev = new Map()
  for (const [key, value] of Object.entries(overrides)) {
    prev.set(key, process.env[key])
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  try {
    return fn()
  } finally {
    for (const [key, value] of prev.entries()) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

function listFilesRecursive(dir) {
  if (!existsSync(dir)) return []
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...listFilesRecursive(full))
    else out.push(full)
  }
  return out
}

test('recommendedThreadpoolSize：按核心数夹在 8–16 之间，异常输入回退 8', () => {
  assert.equal(recommendedThreadpoolSize(1), 8)
  assert.equal(recommendedThreadpoolSize(4), 8)
  assert.equal(recommendedThreadpoolSize(8), 8)
  assert.equal(recommendedThreadpoolSize(12), 12)
  assert.equal(recommendedThreadpoolSize(16), 16)
  assert.equal(recommendedThreadpoolSize(32), 16)
  assert.equal(recommendedThreadpoolSize(0), 8)
  assert.equal(recommendedThreadpoolSize(-4), 8)
  assert.equal(recommendedThreadpoolSize(Number.NaN), 8)
})

test('compileCacheDir：按 dsh 版本隔离在 DATA/compile-cache/<版本>，拒绝非法片段', () => {
  assert.equal(compileCacheDir('D:\\DSH-Data', '0.2.3-alpha.2'), join('D:\\DSH-Data', 'compile-cache', '0.2.3-alpha.2'))
  assert.notEqual(compileCacheDir('D:\\DSH-Data', '0.2.3'), compileCacheDir('D:\\DSH-Data', '0.2.4'))
  assert.equal(compileCacheDir('', '0.2.3'), '')
  assert.equal(compileCacheDir('D:\\DSH-Data', ''), '')
  assert.equal(compileCacheDir('D:\\DSH-Data', '..'), '')
  assert.equal(compileCacheDir('D:\\DSH-Data', '.'), '')
})

test('dshEnv：自动注入 UV_THREADPOOL_SIZE 与按版本隔离的编译缓存变量，不覆写用户配置也不污染 NODE_COMPILE_CACHE', () => {
  withEnv({
    UV_THREADPOOL_SIZE: undefined,
    NODE_COMPILE_CACHE: undefined,
    NODE_DISABLE_COMPILE_CACHE: undefined,
    DSH_PERF_COMPILE_CACHE: undefined,
    DSH_X_COMPILE_CACHE_DIR: undefined,
  }, () => {
    const envA = dshEnv('0.2.3')
    const envB = dshEnv('0.2.4')
    const pool = Number(envA.UV_THREADPOOL_SIZE)
    assert.ok(pool >= 8 && pool <= 16, `期望 UV_THREADPOOL_SIZE 在 8..16，实际为 ${envA.UV_THREADPOOL_SIZE}`)
    assert.equal(envA.NODE_COMPILE_CACHE, undefined, '不直接传 NODE_COMPILE_CACHE，避免污染 agent shell 子进程')
    assert.ok(envA.DSH_X_COMPILE_CACHE_DIR.endsWith(join('compile-cache', '0.2.3')))
    assert.ok(envB.DSH_X_COMPILE_CACHE_DIR.endsWith(join('compile-cache', '0.2.4')))
    assert.notEqual(envA.DSH_X_COMPILE_CACHE_DIR, envB.DSH_X_COMPILE_CACHE_DIR)
  })

  // 用户显式指定 UV_THREADPOOL_SIZE 和 NODE_COMPILE_CACHE 时尊重用户配置
  withEnv({
    UV_THREADPOOL_SIZE: '24',
    NODE_COMPILE_CACHE: 'C:\\my-cache',
    DSH_X_COMPILE_CACHE_DIR: 'C:\\stale-dir',
  }, () => {
    const env = dshEnv('0.2.3')
    assert.equal(env.UV_THREADPOOL_SIZE, '24')
    assert.equal(env.NODE_COMPILE_CACHE, 'C:\\my-cache')
    assert.equal(env.DSH_X_COMPILE_CACHE_DIR, undefined)
  })

  // 显式关闭开关时不传缓存目录
  for (const off of [{ DSH_PERF_COMPILE_CACHE: '0' }, { NODE_DISABLE_COMPILE_CACHE: '1' }]) {
    withEnv({
      NODE_COMPILE_CACHE: undefined,
      NODE_DISABLE_COMPILE_CACHE: undefined,
      DSH_PERF_COMPILE_CACHE: undefined,
      DSH_X_COMPILE_CACHE_DIR: 'C:\\stale-dir',
      ...off,
    }, () => {
      const env = dshEnv('0.2.3')
      assert.equal(env.DSH_X_COMPILE_CACHE_DIR, undefined)
    })
  }
})

test('installCompileCache：消费并删除内部变量、尊重退出开关、老版本 Node 无报错、支持定时刷盘与去重', () => {
  // 1. 正常启用 + 删除 env + 定时刷盘去重
  const enabledDirs = []
  let flushCount = 0
  const timers = []
  const cleared = []
  const env = { DSH_X_COMPILE_CACHE_DIR: 'C:\\cache\\0.2.3' }
  const ctrl = installCompileCache({
    env,
    enable: (dir) => {
      enabledDirs.push(dir)
      return { status: 1, directory: dir }
    },
    flush: () => { flushCount += 1 },
    setTimer: (fn, ms) => {
      const handle = { id: timers.length + 1, fn, ms, unrefCalled: false, unref() { this.unrefCalled = true } }
      timers.push(handle)
      return handle
    },
    clearTimer: (handle) => { cleared.push(handle.id) },
  })
  assert.equal(ctrl.enabled, true)
  assert.equal('DSH_X_COMPILE_CACHE_DIR' in env, false, '消费后必须删除，防止传给子进程')
  assert.deepEqual(enabledDirs, ['C:\\cache\\0.2.3'])

  ctrl.scheduleFlush(15_000)
  assert.equal(timers.length, 1)
  assert.equal(timers[0].unrefCalled, true, '刷盘定时器必须 unref，不阻塞短命进程退出')

  ctrl.scheduleFlush(1500)
  assert.deepEqual(cleared, [1], '重新调度应取消前一次兜底定时器')
  assert.equal(timers.length, 2)
  timers[1].fn()
  assert.equal(flushCount, 1)

  // 2. 老版本 Node 缺少 API 时安静跳过
  const oldEnv = { DSH_X_COMPILE_CACHE_DIR: 'C:\\cache\\0.2.3' }
  const oldCtrl = installCompileCache({ env: oldEnv, enable: undefined, flush: undefined })
  assert.equal(oldCtrl.enabled, false)
  assert.equal(oldCtrl.status, 'unsupported')
  assert.equal('DSH_X_COMPILE_CACHE_DIR' in oldEnv, false)

  // 3. enable 抛错或返回 FAILED 时不阻塞启动
  const failCtrl = installCompileCache({
    env: { DSH_X_COMPILE_CACHE_DIR: 'C:\\cache\\0.2.3' },
    enable: () => { throw new Error('EACCES') },
  })
  assert.equal(failCtrl.enabled, false)
  assert.equal(failCtrl.status, 'failed')

  // 4. 用户配了 NODE_COMPILE_CACHE 时让位
  let called = false
  const userCtrl = installCompileCache({
    env: { DSH_X_COMPILE_CACHE_DIR: 'C:\\cache\\0.2.3', NODE_COMPILE_CACHE: 'C:\\user-cache' },
    enable: () => { called = true },
  })
  assert.equal(userCtrl.enabled, false)
  assert.equal(userCtrl.reason, 'user-env')
  assert.equal(called, false)
})

test('真实子进程端到端：--import perf/register.mjs 写入 V8 编译缓存且不向子进程泄露环境变量', () => {
  const work = mkdtempSync(join(tmpdir(), 'dsh-x-compile-cache-e2e-'))
  try {
    const cacheDir = join(work, 'compile-cache', '0.2.3')
    const modFile = join(work, 'sample.mjs')
    const entryFile = join(work, 'entry.mjs')
    writeFileSync(modFile, 'export function fib(n) { return n <= 1 ? n : fib(n - 1) + fib(n - 2) }\n')
    writeFileSync(entryFile, `
import { fib } from './sample.mjs'
console.log(JSON.stringify({
  fib: fib(12),
  hasInternalEnv: 'DSH_X_COMPILE_CACHE_DIR' in process.env,
  hasNodeCompileCache: 'NODE_COMPILE_CACHE' in process.env,
  uv: process.env.UV_THREADPOOL_SIZE,
}))
`)
    const registerUrl = pathToFileURL(join(ROOT, 'src', 'perf', 'register.mjs')).href
    for (let run = 1; run <= 2; run += 1) {
      const childEnv = { ...process.env, DSH_X_COMPILE_CACHE_DIR: cacheDir, UV_THREADPOOL_SIZE: '8' }
      delete childEnv.NODE_COMPILE_CACHE
      delete childEnv.NODE_DISABLE_COMPILE_CACHE
      delete childEnv.DSH_PERF_COMPILE_CACHE
      const res = spawnSync(process.execPath, ['--import', registerUrl, entryFile], {
        env: childEnv,
        encoding: 'utf8',
      })
      assert.equal(res.status, 0, `第 ${run} 次运行失败：${res.stderr}`)
      const payload = JSON.parse(res.stdout.trim())
      assert.equal(payload.fib, 144)
      assert.equal(payload.hasInternalEnv, false, 'DSH_X_COMPILE_CACHE_DIR 不应残留在进程 env 中')
      assert.equal(payload.hasNodeCompileCache, false, '不应写入 NODE_COMPILE_CACHE')
      assert.equal(payload.uv, '8')
    }
    const files = listFilesRecursive(cacheDir)
    assert.ok(files.length > 0, `应在版本隔离目录生成 V8 字节码缓存文件：${cacheDir}`)
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
})

test('copyAppFiles：核心打包产物包含 perf/compile-cache.mjs', async () => {
  const out = mkdtempSync(join(tmpdir(), 'dsh-x-compile-cache-pack-'))
  try {
    await copyAppFiles(out)
    assert.equal(existsSync(join(out, 'perf', 'compile-cache.mjs')), true)
  } finally {
    rmSync(out, { recursive: true, force: true })
  }
})

test('perf/register.mjs：启动期间取消兜底刷盘，避免同步 flushCompileCache 卡住冷启动', async () => {
  const { readFileSync } = await import('node:fs')
  const source = readFileSync(join(ROOT, 'src', 'perf', 'register.mjs'), 'utf8')
  const fallbackMatch = source.match(/compileCache\.scheduleFlush\((\d[\d_]*)\)/)
  assert.ok(fallbackMatch, '应保留兜底定时刷盘')
  const fallbackMs = Number(fallbackMatch[1].replaceAll('_', ''))
  assert.ok(fallbackMs >= 60_000, `兜底刷盘时间应 >= 60s 以免打断冷启，实际为 ${fallbackMs}`)
  assert.match(source, /onBegin:\s*\(\)\s*=>\s*\{[\s\S]*?compileCache\.cancelFlush\(\)/, '进入 runProfile 后应取消兜底定时器')
  assert.match(source, /onEnd:[\s\S]*?plugin-profile['"]\)\]\?\.ready\?\.\(\)/, 'runProfile 结束后通知启动账本收尾')
})
