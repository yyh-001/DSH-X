/**
 * 审查修复回归测试（外壳与自检）：
 * 1. shell/computer-use.mjs 的 applicationIcons 拒绝相对/非法路径并限制数组长度；
 * 2. skills/dsh-x-selfcheck/scripts/selfcheck.mjs 的 Linux userAppDir、DSH_APP_DIR 与 profile 技能根；
 * 3. shell/main.mjs 退出时的定时器清理、powerBlocker 停止、computerUse.dispose 限时等待及注释一致性。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

import { createComputerUseHost } from '../shell/computer-use.mjs'
import { skillRoots, userAppDir } from '../skills/dsh-x-selfcheck/scripts/selfcheck.mjs'

const read = (path) => readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url)), 'utf8')

function makeStubDriver() {
  const driver = {
    async callTool() {
      return { rawJson: JSON.stringify({ content: [], structuredContent: {} }) }
    },
    async shutdown() {},
    uniffiDestroy() {},
  }
  return async () => ({ CuaDriver: { create: () => driver } })
}

test('computer-use applicationIcons：拒绝相对路径与非法项，并限制批量长度上限', async () => {
  const requested = []
  const iconData = 'data:image/png;base64,AA=='
  const host = createComputerUseHost({
    platform: process.platform,
    loadDriver: makeStubDriver(),
    getFileIcon: async (filePath) => {
      requested.push(filePath)
      return iconData
    },
  })
  host.setEnabled(true)

  const validPath = join(tmpdir(), 'dsh-valid-app.exe')
  const longPath = join(tmpdir(), 'a'.repeat(4200))
  const nulPath = join(tmpdir(), 'bad\0app.exe')
  const mixed = await host.rpc({
    sessionId: 's1',
    id: '1',
    method: 'applicationIcons',
    params: {
      paths: [
        '',
        null,
        123,
        'relative/app.exe',
        './local.exe',
        '../escape.exe',
        'notepad.exe',
        nulPath,
        longPath,
        validPath,
      ],
    },
  })
  assert.deepEqual(requested, [validPath], '只允许合法绝对路径进入 getFileIcon')
  assert.deepEqual(mixed.result, { [validPath]: iconData })

  requested.length = 0
  const oversized = Array.from({ length: 100 }, (_, index) => join(tmpdir(), `dsh-app-${index}.exe`))
  const capped = await host.rpc({
    sessionId: 's1',
    id: '2',
    method: 'applicationIcons',
    params: { paths: oversized },
  })
  assert.equal(requested.length, 64, '单次最多处理 64 个图标路径')
  assert.equal(Object.keys(capped.result).length, 64)
  assert.equal(capped.result[oversized[0]], iconData)
  assert.equal(capped.result[oversized[63]], iconData)
  assert.equal(capped.result[oversized[64]], undefined)
})

test('computer-use RPC 入参边界与资源上限：文本/按键/等待时长/坐标校验与句柄/并发/审计上限', async () => {
  const calls = []
  const resolvers = []
  const driver = {
    async callTool(name, argsJson, opts) {
      const args = JSON.parse(argsJson || '{}')
      calls.push({ name, args })
      if (name === 'list_apps') {
        return {
          rawJson: JSON.stringify({
            content: [],
            structuredContent: {
              apps: [{ name: 'Notepad', pid: 4321, running: true, launch_path: 'C:\\Windows\\notepad.exe' }],
              processes: [],
            },
          }),
        }
      }
      if (name === 'list_windows') {
        return {
          rawJson: JSON.stringify({
            content: [],
            structuredContent: {
              windows: [{ window_id: 1001, app_name: 'Notepad', title: 'Untitled', bounds: { x: 0, y: 0, width: 800, height: 600 }, is_on_screen: true }],
            },
          }),
        }
      }
      if (name === 'get_window_state') {
        return {
          rawJson: JSON.stringify({
            content: [],
            structuredContent: { snapshot_id: 's1', tree_markdown: '[1] Window', truncated: false },
          }),
        }
      }
      if (name === 'bring_to_front') {
        return new Promise((resolve, reject) => {
          opts?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
          resolvers.push(() => resolve({ rawJson: JSON.stringify({ content: [], structuredContent: {} }) }))
        })
      }
      return { rawJson: JSON.stringify({ content: [], structuredContent: {} }) }
    },
    async shutdown() {},
    uniffiDestroy() {},
  }
  const host = createComputerUseHost({
    platform: 'win32',
    loadDriver: async () => ({ CuaDriver: { create: () => driver } }),
  })
  host.setEnabled(true)

  // 非对象 params 直接拒绝
  const badParams = await host.rpc({ sessionId: 's1', id: 'p0', method: 'listApps', params: ['not-an-object'] })
  assert.equal(badParams.error.code, 'INVALID_PARAMS')

  // selector / query 过长拒绝
  const longSel = await host.rpc({ sessionId: 's1', id: 'p1', method: 'getApp', params: { selector: 'a'.repeat(600) } })
  assert.equal(longSel.error.code, 'INVALID_PARAMS')

  const selected = await host.rpc({ sessionId: 's1', id: 'g1', method: 'getApp', params: { selector: 'Notepad' } })
  const appHandle = selected.result.appHandle

  // typeText / paste 超长文本（>10000）拒绝，不触达驱动
  const callsBefore = calls.length
  const longType = await host.rpc({ sessionId: 's1', id: 't1', method: 'typeText', params: { appHandle, text: 'x'.repeat(10_001) } })
  assert.equal(longType.error.code, 'INVALID_PARAMS')
  const longPaste = await host.rpc({ sessionId: 's1', id: 't2', method: 'paste', params: { appHandle, text: 'y'.repeat(10_001) } })
  assert.equal(longPaste.error.code, 'INVALID_PARAMS')

  // pressKey 空按键 / 超长按键 / 过多修饰键拒绝
  assert.equal((await host.rpc({ sessionId: 's1', id: 'k1', method: 'pressKey', params: { appHandle, key: '' } })).error.code, 'INVALID_PARAMS')
  assert.equal((await host.rpc({ sessionId: 's1', id: 'k2', method: 'pressKey', params: { appHandle, key: 'k'.repeat(65) } })).error.code, 'INVALID_PARAMS')
  assert.equal((await host.rpc({ sessionId: 's1', id: 'k3', method: 'pressKey', params: { appHandle, key: 'a', modifiers: Array(9).fill('ctrl') } })).error.code, 'INVALID_PARAMS')
  assert.equal((await host.rpc({ sessionId: 's1', id: 'k4', method: 'pressKey', params: { appHandle, key: 'a', modifiers: 'ctrl' } })).error.code, 'INVALID_PARAMS')

  // 非有限坐标 / 非法按钮 / 非法点击次数 / 非法 drag 时长拒绝（不静默点击 0,0）
  assert.equal((await host.rpc({ sessionId: 's1', id: 'c1', method: 'click', params: { appHandle, windowId: 1001, x: Number.NaN, y: 10 } })).error.code, 'INVALID_PARAMS')
  assert.equal((await host.rpc({ sessionId: 's1', id: 'c2', method: 'click', params: { appHandle, windowId: 1001, x: 10, y: Number.POSITIVE_INFINITY } })).error.code, 'INVALID_PARAMS')
  assert.equal((await host.rpc({ sessionId: 's1', id: 'c3', method: 'click', params: { appHandle, windowId: 1001, x: 10, y: 10, mouseButton: 'side' } })).error.code, 'INVALID_PARAMS')
  assert.equal((await host.rpc({ sessionId: 's1', id: 'c4', method: 'click', params: { appHandle, windowId: 1001, x: 10, y: 10, clickCount: 50 } })).error.code, 'INVALID_PARAMS')
  assert.equal((await host.rpc({ sessionId: 's1', id: 'c5', method: 'click', params: { appHandle, windowId: 1001, relative: true, x: -5, y: 10 } })).error.code, 'INVALID_PARAMS')
  assert.equal((await host.rpc({ sessionId: 's1', id: 'm1', method: 'mouseMove', params: { appHandle, windowId: 1001, x: 'bad', y: 10 } })).error.code, 'INVALID_PARAMS')
  assert.equal((await host.rpc({ sessionId: 's1', id: 'sc1', method: 'scroll', params: { appHandle, windowId: 1001, x: 10, y: 10, deltaLinesY: Number.NaN } })).error.code, 'INVALID_PARAMS')
  assert.equal((await host.rpc({ sessionId: 's1', id: 'd1', method: 'drag', params: { appHandle, windowId: 1001, fromX: 1, fromY: 1, toX: 2, toY: 2, durationMs: 60_000 } })).error.code, 'INVALID_PARAMS')
  assert.equal((await host.rpc({ sessionId: 's1', id: 'd2', method: 'drag', params: { appHandle, windowId: 1001, fromX: 1, fromY: 1, toX: 2, toY: 2, steps: 500 } })).error.code, 'INVALID_PARAMS')
  assert.equal(calls.length, callsBefore, '所有非法入参在调用底层驱动前即被拦截')

  // 多屏负绝对坐标仍然放行
  const negMove = await host.rpc({ sessionId: 's1', id: 'm2', method: 'mouseMove', params: { appHandle, windowId: 1001, x: -400, y: 120 } })
  assert.equal(negMove.result.dispatched, true)

  // wait 时长上限（<= 30000ms）与短等待放行
  assert.equal((await host.rpc({ sessionId: 's1', id: 'w1', method: 'wait', params: { durationMs: 30_001 } })).error.code, 'INVALID_PARAMS')
  assert.equal((await host.rpc({ sessionId: 's1', id: 'w2', method: 'wait', params: { durationMs: -1 } })).error.code, 'INVALID_PARAMS')
  const okWait = await host.rpc({ sessionId: 's1', id: 'w3', method: 'wait', params: { durationMs: 5 } })
  assert.deepEqual(okWait.result, { waitedMs: 5 })

  // appHandle 上限（64）：超过上限淘汰最旧句柄及其快照
  const handles = [appHandle]
  const firstState = await host.rpc({ sessionId: 's1', id: 'st0', method: 'getState', params: { appHandle } })
  assert.ok(firstState.result.snapshotId)
  for (let i = 0; i < 66; i += 1) {
    const res = await host.rpc({ sessionId: 's1', id: `h-${i}`, method: 'getApp', params: { selector: 'Notepad' } })
    handles.push(res.result.appHandle)
  }
  const evicted = await host.rpc({ sessionId: 's1', id: 'ev1', method: 'listWindows', params: { appHandle: handles[0] } })
  assert.equal(evicted.error.code, 'APP_ACCESS_REQUIRED', '超过 64 个句柄后最旧句柄应被淘汰')
  const latestHandle = handles.at(-1)
  const kept = await host.rpc({ sessionId: 's1', id: 'ev2', method: 'listWindows', params: { appHandle: latestHandle } })
  assert.equal(kept.result.length, 1)

  // 并发在途操作上限（32）：第 33 个直接报 TOO_MANY_REQUESTS
  const inflight = []
  for (let i = 0; i < 32; i += 1) {
    inflight.push(host.rpc({ sessionId: 's-conc', id: `op-${i}`, method: 'activate', params: { appHandle: latestHandle } }))
  }
  await new Promise((resolve) => setTimeout(resolve, 15))
  const overflow = await host.rpc({ sessionId: 's-conc', id: 'op-33', method: 'listApps', params: {} })
  assert.equal(overflow.error.code, 'TOO_MANY_REQUESTS')
  while (resolvers.length) resolvers.pop()()
  await Promise.all(inflight)

  // 审计日志严格有界（<= 200）
  for (let i = 0; i < 160; i += 1) {
    await host.rpc({ sessionId: 's-audit', id: `a-${i}`, method: 'listApps', params: {} })
  }
  assert.ok(host.auditLog().length <= 200, `审计日志应严格 <= 200，实际 ${host.auditLog().length}`)
})

test('selfcheck userAppDir：支持 Linux（XDG_CONFIG_HOME / ~/.config/DSH）与 DSH_APP_DIR 覆盖', () => {
  assert.equal(
    userAppDir({ platform: 'linux', env: { XDG_CONFIG_HOME: '/srv/xdg' }, home: '/home/tester' }),
    join('/srv/xdg', 'DSH'),
  )
  assert.equal(
    userAppDir({ platform: 'linux', env: {}, home: '/home/tester' }),
    join('/home/tester', '.config', 'DSH'),
  )
  assert.equal(
    userAppDir({ platform: 'linux', env: { XDG_CONFIG_HOME: '   ' }, home: '/home/tester' }),
    join('/home/tester', '.config', 'DSH'),
  )

  const override = join(tmpdir(), 'dsh-override-app-dir')
  assert.equal(
    userAppDir({ platform: 'linux', env: { DSH_APP_DIR: override, XDG_CONFIG_HOME: '/srv/xdg' }, home: '/home/tester' }),
    override,
    'Linux 下绝对路径 DSH_APP_DIR 优先于 XDG_CONFIG_HOME',
  )
  assert.equal(
    userAppDir({ platform: 'darwin', env: { DSH_APP_DIR: override }, home: '/Users/tester' }),
    override,
    'macOS 下绝对路径 DSH_APP_DIR 优先于 Application Support',
  )
  assert.equal(
    userAppDir({ platform: 'win32', env: { DSH_APP_DIR: override, APPDATA: 'C:\\Users\\tester\\AppData\\Roaming' }, home: 'C:\\Users\\tester' }),
    override,
    'Windows 下绝对路径 DSH_APP_DIR 优先于 APPDATA',
  )
  assert.equal(
    userAppDir({ platform: 'linux', env: { DSH_APP_DIR: 'relative/dsh' }, home: '/home/tester' }),
    join('/home/tester', '.config', 'DSH'),
    '相对路径的 DSH_APP_DIR 必须忽略并回退到平台目录',
  )
})

test('selfcheck skillRoots：存在 profile 独立技能目录时优先使用，不存在时只读回退全局目录', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-selfcheck-skills-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))

  const missingProfileSkills = join(home, 'profiles', 'work', 'skills')
  const before = skillRoots(home, 'work')
  assert.equal(before.find((root) => root.key === 'dsh')?.dir, join(home, 'skills'))
  assert.equal(existsSync(missingProfileSkills), false, '自检严格只读，不能自动创建 profile 技能目录')

  mkdirSync(missingProfileSkills, { recursive: true })
  const after = skillRoots(home, 'work')
  assert.equal(after.find((root) => root.key === 'dsh')?.dir, missingProfileSkills)
})

test('shell/main.mjs 退出清理：停止后台控制器、停止 powerBlocker、限时等待 computerUse.dispose', async () => {
  const main = read('shell/main.mjs')
  const prefs = read('shell/prefs.mjs')
  const autoUpdate = read('shell/auto-update.mjs')
  const tray = read('shell/tray.mjs')

  // 定时器句柄必须由控制器保管并在 stop() 中清理，避免退出时残留回调
  assert.match(autoUpdate, /delayTimer = setTimeoutImpl\(/)
  assert.match(autoUpdate, /intervalTimer = setIntervalImpl\(/)
  assert.match(tray, /pollTimer = setTimeoutImpl\(pollTray, pollMs\)/)
  assert.match(main, /autoUpdate\.stop\(\)/)
  assert.match(main, /trayController\.stop\(\)/)
  // 注释与实际行为/默认值保持一致
  assert.doesNotMatch(main, /电脑操作（Computer Use）[^;\n]*默认关闭/)
  assert.doesNotMatch(main, /1\.5 秒内作用到已有分区/)
  assert.doesNotMatch(prefs, /dsh-x-sidebar-browser/)

  // 抽出真实的 cleanupShellResources / exitApp / will-quit 代码段在隔离上下文中跑行为断言
  const tail = main.slice(main.indexOf('const COMPUTER_USE_DISPOSE_TIMEOUT_MS'))
  assert.ok(tail.includes('function cleanupShellResources()'))
  assert.ok(tail.includes('async function exitApp('))

  const createHarness = (disposeImpl) => {
    const events = []
    const stoppedBlockers = []
    let autoUpdateStops = 0
    let trayStops = 0
    const handlers = new Map()
    const sandbox = {
      Promise,
      setTimeout,
      clearTimeout,
      quitting: false,
      autoUpdate: {
        stop() {
          autoUpdateStops += 1
          events.push('autoUpdate:stop')
        },
      },
      trayController: {
        stop() {
          trayStops += 1
          events.push('tray:stop')
        },
      },
      powerBlocker: 42,
      powerSaveBlocker: {
        stop(id) {
          stoppedBlockers.push(id)
          events.push(`powerStop:${id}`)
        },
      },
      globalShortcut: { unregisterAll() { events.push('unregisterAll') } },
      computerUse: {
        dispose() {
          events.push('dispose:start')
          return disposeImpl(events)
        },
      },
      stopTabDrag() { events.push('stopTabDrag') },
      instanceViews: { dispose() { events.push('views:dispose') } },
      mainWindow: null,
      server: null,
      MAIN_WINDOW: {},
      showManager() {},
      revealWindow() {},
      quit() {},
      app: {
        on(name, fn) { handlers.set(name, fn) },
        exit(code) { events.push(`exit:${code}`) },
      },
    }
    vm.runInNewContext(tail, sandbox)
    return {
      sandbox,
      events,
      stoppedBlockers,
      handlers,
      counts: () => ({ autoUpdateStops, trayStops }),
    }
  }

  // 场景 1：正常退出时先停后台控制器与 powerBlocker，并等待 computerUse.dispose 完成后再 app.exit
  const clean = createHarness((events) => new Promise((resolve) => {
    setTimeout(() => {
      events.push('dispose:done')
      resolve()
    }, 30)
  }))
  await clean.sandbox.exitApp(0)
  assert.deepEqual(clean.counts(), { autoUpdateStops: 1, trayStops: 1 })
  assert.deepEqual(clean.stoppedBlockers, [42])
  assert.equal(clean.sandbox.powerBlocker, null)
  assert.ok(
    clean.events.indexOf('dispose:done') > -1 && clean.events.indexOf('dispose:done') < clean.events.indexOf('exit:0'),
    'exitApp 必须等 computerUse.dispose 完成后再调 app.exit',
  )
  // 幂等：重复调用清理不会二次 stop powerBlocker
  clean.sandbox.cleanupShellResources()
  assert.deepEqual(clean.stoppedBlockers, [42])

  // 场景 2：computerUse.dispose 卡死时有超时上限，不能把退出永远挂住
  const hung = createHarness(() => new Promise(() => {}))
  const startedAt = Date.now()
  await hung.sandbox.exitApp(7)
  const elapsed = Date.now() - startedAt
  assert.ok(elapsed >= 500 && elapsed < 2500, `超时兜底应在 ~600ms 放行，实际 ${elapsed}ms`)
  assert.ok(hung.events.includes('exit:7'))

  // 场景 3：will-quit 也停后台控制器、停止 powerBlocker，且吞掉 dispose 异步异常
  const willQuit = createHarness(() => Promise.reject(new Error('driver already gone')))
  willQuit.handlers.get('will-quit')()
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(willQuit.sandbox.quitting, true)
  assert.deepEqual(willQuit.counts(), { autoUpdateStops: 1, trayStops: 1 })
  assert.deepEqual(willQuit.stoppedBlockers, [42])
  assert.equal(willQuit.sandbox.powerBlocker, null)
  assert.ok(willQuit.events.includes('dispose:start'))
})
