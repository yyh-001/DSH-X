/**
 * 自动安装 DSH 的 npm 探测/回退下载路径回归测试（item 41）。
 *
 * rc.10 里 ensureNpmOnce 重构后遗留了未声明的 found/current：本机没有兼容 npm 时一进
 * 下载分支就抛 ReferenceError，pnpm 失败回退 npm（或直接走 npm）的安装全部失败。
 * 通过 createNpmEnsurer 注入假 npm 目录 / 假版本 / 假下载器，离线覆盖成功与失败路径。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { createNpmEnsurer } from '../src/registry.js'

function makeEnsurer(over = {}) {
  const state = {
    installed: false,
    version: '',
    installs: [],
    lookups: 0,
    logs: [],
  }
  const ensure = createNpmEnsurer({
    homes: ['/bundle/node'],
    cliFor: (home) => `${home}/npm-cli.js`,
    exists: () => state.installed,
    readVersion: async () => state.version,
    compatible: (version) => version === '10.9.3',
    latestCompatible: async () => {
      state.lookups += 1
      return '10.9.3'
    },
    install: async (home, version, onLog) => {
      state.installs.push({ home, version })
      state.installed = true
      state.version = version
      onLog(`下载 npm@${version}`)
    },
    localNode: '/app/node',
    registry: () => 'https://registry.npmjs.org',
    nodeVersion: '24.15.0',
    ...over,
  })
  return { ensure, state }
}

test('找不到任何 npm：不抛 found is not defined，下载兼容 npm 后返回本地目录', async () => {
  const { ensure, state } = makeEnsurer()
  const result = await ensure((line) => state.logs.push(line))
  assert.deepEqual(result, { home: '/app/node', cli: '/app/node/npm-cli.js' })
  assert.deepEqual(state.installs, [{ home: '/app/node', version: '10.9.3' }])
  assert.ok(state.logs.includes('未找到 npm，正在下载 10.9.3'), `缺少未找到提示：${state.logs.join(' | ')}`)
  assert.ok(state.logs.includes('下载 npm@10.9.3'))
  assert.ok(state.logs.includes('npm 10.9.3 · https://registry.npmjs.org'))
})

test('本机 npm 与当前 Node 不兼容：说明原因并改下兼容版本，不抛 current is not defined', async () => {
  const { ensure, state } = makeEnsurer({
    exists: () => true,
    readVersion: () => state.version,
  })
  state.version = '10.0.0'
  const result = await ensure((line) => state.logs.push(line))
  assert.deepEqual(result, { home: '/app/node', cli: '/app/node/npm-cli.js' })
  assert.deepEqual(state.installs, [{ home: '/app/node', version: '10.9.3' }])
  assert.ok(
    state.logs.includes('npm 10.0.0 与 Node 24.15.0 不匹配，改用 10.9.3'),
    `缺少版本不匹配提示：${state.logs.join(' | ')}`,
  )
})

test('多候选 npm：跳过不兼容的内置 npm，直接复用后面兼容的那份，不联网重下', async () => {
  const clis = new Map([
    ['/bundle/node', '10.0.0'],
    ['/runtime/bin', '10.9.3'],
  ])
  const state = { installed: true, installs: [], logs: [] }
  const ensure = createNpmEnsurer({
    homes: ['/bundle/node', '/runtime/bin'],
    cliFor: (home) => `${home}/npm-cli.js`,
    exists: () => state.installed,
    readVersion: async (cli) => clis.get(cli.replace(/\/npm-cli\.js$/, '')) || '',
    compatible: (version) => version === '10.9.3',
    latestCompatible: async () => '10.9.3',
    install: async (home, version) => { state.installs.push({ home, version }) },
    localNode: '/app/node',
    registry: () => 'https://registry.npmjs.org',
    nodeVersion: '24.15.0',
  })
  const result = await ensure((line) => state.logs.push(line))
  assert.deepEqual(result, { home: '/runtime/bin', cli: '/runtime/bin/npm-cli.js' })
  assert.equal(state.installs.length, 0, '已有兼容 npm 时不该下载')
  assert.ok(state.logs.includes('使用 npm 10.9.3 · https://registry.npmjs.org'))
})

test('成功结果会被缓存：并发/重复调用只下载一次', async () => {
  const { ensure, state } = makeEnsurer()
  const [a, b] = await Promise.all([
    ensure((line) => state.logs.push(line)),
    ensure((line) => state.logs.push(line)),
  ])
  assert.deepEqual(a, b)
  assert.equal(state.installs.length, 1)
})

test('npm 下载失败：错误原样抛出，且清掉缓存让下次调用能重试成功', async () => {
  let attempts = 0
  const base = makeEnsurer({
    install: async (home, version) => {
      attempts += 1
      if (attempts === 1) throw new Error('读取 npm@10.9.3 的 tarball 失败：404 Not Found')
      base.state.installed = true
      base.state.version = version
      base.state.installs.push({ home, version })
    },
  })
  await assert.rejects(base.ensure(() => {}), /读取 npm@10\.9\.3 的 tarball 失败：404 Not Found/)
  const result = await base.ensure(() => {})
  assert.deepEqual(result, { home: '/app/node', cli: '/app/node/npm-cli.js' })
  assert.equal(attempts, 2, '失败后必须重置缓存，允许重试')
  assert.deepEqual(base.state.installs, [{ home: '/app/node', version: '10.9.3' }])
})

test('查询最新兼容 npm 失败：错误原样抛出，网络恢复后可重试', async () => {
  let lookups = 0
  const base = makeEnsurer({
    latestCompatible: async () => {
      lookups += 1
      if (lookups === 1) throw new Error('读取 npm 的 npm 元数据失败：没有可用的 registry')
      return '10.9.3'
    },
  })
  await assert.rejects(base.ensure(() => {}), /读取 npm 的 npm 元数据失败/)
  const result = await base.ensure(() => {})
  assert.deepEqual(result, { home: '/app/node', cli: '/app/node/npm-cli.js' })
  assert.equal(lookups, 2)
  assert.deepEqual(base.state.installs, [{ home: '/app/node', version: '10.9.3' }])
})
