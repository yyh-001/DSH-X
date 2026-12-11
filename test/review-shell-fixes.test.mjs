/**
 * 审查修复回归测试（外壳与自检）：
 * 1. skills/dsh-x-selfcheck/scripts/selfcheck.mjs 的 Linux userAppDir、DSH_APP_DIR 与 profile 技能根；
 * 2. shell/main.mjs 退出时的定时器清理、powerBlocker 停止及注释一致性。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

import { skillRoots, userAppDir } from '../skills/dsh-x-selfcheck/scripts/selfcheck.mjs'

const read = (path) => readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url)), 'utf8')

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

test('shell/main.mjs 退出清理：停止后台控制器、停止 powerBlocker、清理视图与拖拽', async () => {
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
  assert.doesNotMatch(main, /1\.5 秒内作用到已有分区/)
  assert.doesNotMatch(prefs, /dsh-x-sidebar-browser/)

  // 抽出真实的 cleanupShellResources / exitApp / will-quit 代码段在隔离上下文中跑行为断言
  const tail = main.slice(main.indexOf('let exiting = false'))
  assert.ok(tail.includes('function cleanupShellResources()'))
  assert.ok(tail.includes('async function exitApp('))

  const createHarness = () => {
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

  // 场景 1：正常退出时先停后台控制器、powerBlocker 与视图，再调 app.exit
  const clean = createHarness()
  await clean.sandbox.exitApp(0)
  assert.deepEqual(clean.counts(), { autoUpdateStops: 1, trayStops: 1 })
  assert.deepEqual(clean.stoppedBlockers, [42])
  assert.equal(clean.sandbox.powerBlocker, null)
  assert.ok(
    clean.events.indexOf('views:dispose') > -1 && clean.events.indexOf('views:dispose') < clean.events.indexOf('exit:0'),
    'exitApp 必须先清理视图再调 app.exit',
  )
  // 幂等：重复调用清理不会二次 stop powerBlocker
  clean.sandbox.cleanupShellResources()
  assert.deepEqual(clean.stoppedBlockers, [42])

  // 场景 2：will-quit 也停后台控制器并停止 powerBlocker
  const willQuit = createHarness()
  willQuit.handlers.get('will-quit')()
  assert.equal(willQuit.sandbox.quitting, true)
  assert.deepEqual(willQuit.counts(), { autoUpdateStops: 1, trayStops: 1 })
  assert.deepEqual(willQuit.stoppedBlockers, [42])
})
