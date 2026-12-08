import assert from 'node:assert/strict'
import test from 'node:test'

import { createSelfUpdateService } from '../src/services/self-update.js'
import { fallbackShellAssetMatcher, fallbackShellAssetName } from '../src/shell-release.js'

/**
 * 双层更新统一协调（外壳优先 + dshX.shell 协同 + 国内失败镜像回退）的行为单测：
 * 覆盖启动竞态、托盘过期复查、纯核心快通道、老核心包兼容与国内 GitHub 直连失败兜底。
 */

function makeService(overrides = {}) {
  const emitted = []
  let clock = 1_000_000
  const service = createSelfUpdateService({
    root: 'C:\\mock\\core\\current',
    appDir: 'C:\\mock',
    appVersion: '0.2.1-rc.7',
    shellVersion: '0.2.1-rc.7',
    isWindows: true,
    isMac: false,
    isLinux: false,
    packaged: true,
    inElectron: true,
    electronVersion: '44.7.0',
    isSplitCore: () => true,
    getUpdateSource: () => 'mirror',
    fallbackShellAssetMatcher: () => fallbackShellAssetMatcher('win32', 'x64'),
    fallbackShellAssetName: (ver) => fallbackShellAssetName(ver, 'win32', 'x64'),
    emit: (event, payload) => emitted.push({ event, payload }),
    now: () => clock,
    ...overrides,
  })
  return { service, emitted, advance: (ms) => { clock += ms } }
}

const WIN_RELEASES = [
  {
    tag_name: 'v0.2.1-rc.8',
    prerelease: true,
    html_url: 'https://github.com/yyh-001/DSH-X/releases/tag/v0.2.1-rc.8',
    assets: [
      {
        name: 'DSH-X-0.2.1-rc.8-win-x64.exe',
        browser_download_url: 'https://github.com/yyh-001/DSH-X/releases/download/v0.2.1-rc.8/DSH-X-0.2.1-rc.8-win-x64.exe',
      },
    ],
  },
]

test('启动竞态：外壳正在 checking 时等待落地，查到新外壳后不查也不报核心更新', async () => {
  let coreChecks = 0
  let shellState = { status: 'checking', current: '0.2.1-rc.7', latest: '', error: '' }
  const { service } = makeService({
    checkCoreUpdate: async () => {
      coreChecks += 1
      return { available: true, latest: '0.2.1-rc.8', release: { version: '0.2.1-rc.8', electron: '44.7.0', shell: '0.2.1-rc.8' } }
    },
  })
  const shellUpdate = {
    state: () => shellState,
    waitForCheck: async () => {
      shellState = { status: 'available', current: '0.2.1-rc.7', latest: '0.2.1-rc.8', error: '' }
      return shellState
    },
  }

  const res = await service.resolveSelfUpdate({ shellUpdate })
  assert.equal(res.shell.status, 'available')
  assert.equal(res.shell.latest, '0.2.1-rc.8')
  assert.equal(res.app.available, false)
  assert.equal(res.app.reason, 'shell')
  assert.equal(coreChecks, 0, '外壳已发现更新后不应再查 npm 核心')
})

test('启动竞态（老核心包无 dshX.shell）：外壳 checking 超时未返回时暂缓核心提示，绝不抢跑', async () => {
  const { service } = makeService({
    checkCoreUpdate: async () => ({
      available: true,
      latest: '0.2.1-rc.8',
      release: { version: '0.2.1-rc.8', electron: '44.7.0', shell: '' },
    }),
  })
  const shellUpdate = {
    state: () => ({ status: 'checking', current: '0.2.1-rc.7', latest: '', error: '' }),
    waitForCheck: async () => ({ status: 'checking', current: '0.2.1-rc.7', latest: '', error: '' }),
  }

  const res = await service.resolveSelfUpdate({ shellUpdate })
  assert.equal(res.shell.status, 'checking')
  assert.equal(res.app.available, false)
  assert.equal(res.app.reason, 'shell-checking')
})

test('纯核心发版（dshX.shell <= 当前外壳）：即使 GitHub 慢或失败也能秒走 12MB 轻量核心更新', async () => {
  const { service } = makeService({
    appVersion: '0.2.1-rc.8',
    shellVersion: '0.2.1-rc.8',
    netFetch: async () => { throw new Error('github timeout') },
    checkCoreUpdate: async () => ({
      available: true,
      latest: '0.2.1-rc.9',
      release: {
        version: '0.2.1-rc.9',
        tarball: 'https://registry.npmmirror.com/dsh-x-core/-/dsh-x-core-0.2.1-rc.9.tgz',
        electron: '44.7.0',
        shell: '0.2.1-rc.8',
      },
    }),
  })

  // 场景 A：外壳仍在 checking（国内 GitHub 卡住）
  const resChecking = await service.resolveSelfUpdate({
    shellUpdate: {
      state: () => ({ status: 'checking', current: '0.2.1-rc.8', latest: '', error: '' }),
      waitForCheck: async () => ({ status: 'checking', current: '0.2.1-rc.8', latest: '', error: '' }),
    },
  })
  assert.equal(resChecking.app.available, true)
  assert.equal(resChecking.app.latest, '0.2.1-rc.9')
  assert.equal(resChecking.app.requiredShell, '0.2.1-rc.8')

  // 场景 B：外壳直连 GitHub 报错（error），且镜像 Releases API 也不可用
  const resError = await service.resolveSelfUpdate({
    refresh: true,
    shellUpdate: {
      state: () => ({ status: 'error', current: '0.2.1-rc.8', latest: '', error: 'ETIMEDOUT' }),
      check: async () => ({ status: 'error', current: '0.2.1-rc.8', latest: '', error: 'ETIMEDOUT' }),
    },
  })
  assert.equal(resError.app.available, true)
  assert.equal(resError.app.latest, '0.2.1-rc.9')
})

test('dshX.shell 协同：外壳停在旧 current 时，核心元数据发现新版外壳立即反向触发外壳检查并拒绝直接下核心', async () => {
  let checkCalls = 0
  let shellState = { status: 'current', current: '0.2.1-rc.7', latest: '', error: '' }
  const { service } = makeService({
    checkCoreUpdate: async () => ({
      available: true,
      latest: '0.2.1-rc.8',
      release: {
        version: '0.2.1-rc.8',
        tarball: 'https://registry.npmmirror.com/dsh-x-core/-/dsh-x-core-0.2.1-rc.8.tgz',
        electron: '44.7.0',
        shell: '0.2.1-rc.8',
      },
    }),
  })
  const shellUpdate = {
    state: () => shellState,
    check: async () => {
      checkCalls += 1
      shellState = { status: 'available', current: '0.2.1-rc.7', latest: '0.2.1-rc.8', error: '' }
      return shellState
    },
  }

  const res = await service.resolveSelfUpdate({ shellUpdate })
  assert.equal(checkCalls, 1, '发现 dshX.shell > 当前外壳时应立刻刷新外壳检查')
  assert.equal(res.shell.status, 'available')
  assert.equal(res.shell.latest, '0.2.1-rc.8')
  assert.equal(res.app.available, false)
  assert.equal(res.app.reason, 'shell')
  assert.equal(res.appStaged, '')

  await assert.rejects(
    () => service.downloadAppUpdate(),
    /新版外壳安装包/,
    '直接调核心下载接口也必须被 dshX.shell 护栏拦截',
  )
})

test('国内 GitHub 直连失败回退：electron-updater 报 error 时自动走镜像源查发布页并提供加速下载链接', async () => {
  const fetched = []
  const { service, emitted } = makeService({
    netFetch: async (url) => {
      fetched.push(url)
      if (url.startsWith('https://gh-proxy.com/')) {
        return new Response(JSON.stringify(WIN_RELEASES), { status: 200 })
      }
      return new Response('', { status: 500 })
    },
    checkCoreUpdate: async () => ({
      available: true,
      latest: '0.2.1-rc.8',
      release: { version: '0.2.1-rc.8', electron: '44.7.0', shell: '' },
    }),
  })
  const shellUpdate = {
    state: () => ({ status: 'error', current: '0.2.1-rc.7', latest: '', error: 'net::ERR_CONNECTION_TIMED_OUT' }),
  }

  const res = await service.resolveSelfUpdate({ shellUpdate })
  assert.equal(fetched[0], 'https://gh-proxy.com/https://api.github.com/repos/yyh-001/DSH-X/releases?per_page=30')
  assert.equal(res.shell.status, 'manual')
  assert.equal(res.shell.fallback, true)
  assert.equal(res.shell.mirror, true)
  assert.equal(res.shell.latest, '0.2.1-rc.8')
  assert.equal(
    res.shell.url,
    'https://gh-proxy.com/https://github.com/yyh-001/DSH-X/releases/download/v0.2.1-rc.8/DSH-X-0.2.1-rc.8-win-x64.exe',
  )
  assert.equal(
    res.shell.directUrl,
    'https://github.com/yyh-001/DSH-X/releases/download/v0.2.1-rc.8/DSH-X-0.2.1-rc.8-win-x64.exe',
  )
  assert.equal(res.app.available, false)
  assert.equal(res.app.reason, 'shell')
  assert.equal(emitted.filter((item) => item.event === 'shellUpdate').length, 1)
})

test('国内全线连不上 GitHub API，但 npmmirror 的 dshX.shell 确认有新版外壳：兜底生成镜像下载链接，不降级成更核心', async () => {
  const { service } = makeService({
    netFetch: async () => { throw new Error('network down') },
    checkCoreUpdate: async () => ({
      available: true,
      latest: '0.2.1-rc.8',
      release: { version: '0.2.1-rc.8', electron: '44.7.0', shell: '0.2.1-rc.8' },
    }),
  })
  const shellUpdate = {
    state: () => ({ status: 'error', current: '0.2.1-rc.7', latest: '', error: 'ETIMEDOUT' }),
  }

  const res = await service.resolveSelfUpdate({ shellUpdate })
  assert.equal(res.shell.status, 'manual')
  assert.equal(res.shell.fallback, true)
  assert.equal(res.shell.mirror, true)
  assert.equal(res.shell.latest, '0.2.1-rc.8')
  assert.equal(
    res.shell.url,
    'https://gh-proxy.com/https://github.com/yyh-001/DSH-X/releases/download/v0.2.1-rc.8/DSH-X-0.2.1-rc.8-win-x64.exe',
  )
  assert.equal(res.app.available, false)
  assert.equal(res.app.reason, 'shell')
})

test('外壳直连失败但镜像 Releases API 确认没有新版外壳时，老纯核心包仍可正常更新；若 API 也失败且无 dshX.shell 则暂缓核心', async () => {
  // 1. 镜像 API 返回 200 且无更新外壳 → 放行核心更新
  const confirmed = makeService({
    appVersion: '0.2.1-rc.8',
    shellVersion: '0.2.1-rc.8',
    netFetch: async () => new Response(JSON.stringify(WIN_RELEASES), { status: 200 }),
    checkCoreUpdate: async () => ({
      available: true,
      latest: '0.2.1-rc.9',
      release: { version: '0.2.1-rc.9', electron: '44.7.0', shell: '' },
    }),
  })
  const resOk = await confirmed.service.resolveSelfUpdate({
    shellUpdate: { state: () => ({ status: 'error', current: '0.2.1-rc.8', latest: '', error: 'ETIMEDOUT' }) },
  })
  assert.equal(resOk.app.available, true)
  assert.equal(resOk.app.latest, '0.2.1-rc.9')

  // 2. 镜像 API 也失败且核心未声明 dshX.shell → 无法确认外壳状态，不冒险先更核心
  const unconfirmed = makeService({
    appVersion: '0.2.1-rc.7',
    shellVersion: '0.2.1-rc.7',
    netFetch: async () => { throw new Error('offline') },
    checkCoreUpdate: async () => ({
      available: true,
      latest: '0.2.1-rc.8',
      release: { version: '0.2.1-rc.8', electron: '44.7.0', shell: '' },
    }),
  })
  const resBlocked = await unconfirmed.service.resolveSelfUpdate({
    shellUpdate: { state: () => ({ status: 'error', current: '0.2.1-rc.7', latest: '', error: 'ETIMEDOUT' }) },
  })
  assert.equal(resBlocked.app.available, false)
  assert.equal(resBlocked.app.reason, 'shell-unknown')
})
