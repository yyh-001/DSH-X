/**
 * M2 安装器（pnpm 优先 + npm 回退）离线单测。
 *
 * 不联网、不真装 657 个包：pnpm 子进程用假 ChildProcess（PassThrough 输出）替代，
 * 只验证参数/环境/进度/失败分类/清理回退/安装记录/plugins-packs 注入点；
 * 唯一的真实子进程是一个假的 npm CLI 脚本，用来钉住 installSpec 的老 npm 行为不变。
 */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { isolateUserHome } from './isolated-home.mjs'

// settings.js / registry.js 在加载时按 HOME 绑定 APP_DIR，必须先隔离用户目录再动态导入。
const TEST_ROOT = mkdtempSync(join(realpathSync.native(tmpdir()), 'dsh-pnpm-install-'))
const TEST_APP = isolateUserHome(TEST_ROOT)
mkdirSync(TEST_APP, { recursive: true })
writeFileSync(join(TEST_APP, 'settings.json'), JSON.stringify({ downloadSource: 'mirror' }))

test.after(() => {
  try { rmSync(TEST_ROOT, { recursive: true, force: true }) } catch { /* ignore */ }
})

const {
  INSTALL_RECORD_FILE,
  PNPM_APPROVED_BUILDS,
  PNPM_INSTALLER_VERSION,
  checkPnpmInstallSupport,
  currentRegistry,
  describePnpmFailure,
  findBundledPnpm,
  installSpec,
  installVersionSpec,
  isMirrorStallOrNetworkFallbackError,
  isMirrorUnsyncedError,
  parsePnpmProgress,
  pnpmStoreDir,
  prunePnpmStore,
  readInstallRecord,
  runPnpm,
  withRuntimeNode,
  writeInstallRecord,
} = await import('../src/registry.js')
const { RUNTIME_NODE, RUNTIME_NODE_ENV } = await import('../src/platform.js')
const { proxyEnv } = await import('../src/proxy.js')
const { createPluginsPacksService } = await import('../src/services/plugins-packs.js')

function workDir(label) {
  return mkdtempSync(join(TEST_ROOT, `${label}-`))
}

async function withEnv(patch, fn) {
  const saved = {}
  for (const [key, value] of Object.entries(patch)) {
    saved[key] = process.env[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  try {
    return await fn()
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

/** 假 ChildProcess：stdout/stderr 用 PassThrough，按需在 nextTick 输出并 close。 */
function fakeSpawn({ stdout = '', stderr = '', code = 0, pid = 4242, holdOpen = false, onSpawn } = {}) {
  const calls = []
  const spawnImpl = (command, args, options) => {
    calls.push({ command, args, options })
    const child = new EventEmitter()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.pid = pid
    child.exitCode = null
    child.signalCode = null
    child.killed = ''
    child.kill = (signal) => {
      if (child.exitCode !== null || child.signalCode !== null) return
      child.killed = signal || 'SIGTERM'
      child.signalCode = signal || 'SIGTERM'
      child.emit('close', null)
    }
    setImmediate(() => {
      try {
        if (onSpawn) onSpawn(child, args, options)
      } catch (error) {
        child.emit('error', error)
        return
      }
      if (holdOpen) return
      if (stdout) child.stdout.write(stdout)
      if (stderr) child.stderr.write(stderr)
      setImmediate(() => {
        if (child.exitCode !== null || child.signalCode !== null) return
        child.exitCode = code
        child.emit('close', code)
      })
    })
    return child
  }
  return { spawnImpl, calls }
}

function writeFakeInstalled(root, name, { bin = true, pendingBuilds = '', residue = false } = {}) {
  const libDir = join(root, 'node_modules', name, 'lib')
  mkdirSync(libDir, { recursive: true })
  if (bin) writeFileSync(join(libDir, 'bin.js'), '// fake dsh bin\n')
  writeFileSync(join(root, 'node_modules', '.modules.yaml'), `layoutVersion: 5\npendingBuilds:${pendingBuilds}\n`)
  if (residue) {
    writeFileSync(join(root, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n')
    writeFileSync(join(root, 'pnpm-workspace.yaml'), 'allowBuilds:\n  node-pty: true\n')
    writeFileSync(join(root, '.dsh-install.json'), '{"schema":1,"installer":"pnpm"}\n')
    writeFileSync(join(root, 'package.json'), '{"name":"dsh-version"}\n')
  }
}

function makeNpmInstaller(state = {}) {
  const calls = []
  const installNpm = async (root, name, range, onLog, options) => {
    calls.push({ root, name, range, options })
    state.beforeNpm = {
      nodeModules: existsSync(join(root, 'node_modules')),
      pnpmLock: existsSync(join(root, 'pnpm-lock.yaml')),
      pnpmWorkspace: existsSync(join(root, 'pnpm-workspace.yaml')),
      installRecord: existsSync(join(root, INSTALL_RECORD_FILE)),
      npmrc: existsSync(join(root, '.npmrc')),
    }
    if (state.fail) throw state.fail
    writeFakeInstalled(root, name)
    writeFileSync(join(root, '.npmrc'), 'registry=https://npm.example.test\naudit=false\n')
  }
  return { installNpm, calls, state }
}

function makePnpmFinder(version = '11.28.5', cli = 'C:/fake/node/node_modules/pnpm/bin/pnpm.cjs') {
  const calls = []
  const findPnpm = (onLog) => {
    calls.push({ onLog })
    return version ? { home: 'C:/fake/node', cli, version } : null
  }
  return { findPnpm, calls, cli }
}

// ---------------------------------------------------------------------------
// 参数 / 环境 / 进度 / 成功记录
// ---------------------------------------------------------------------------

test('installVersionSpec：pnpm 参数按实测拼装，不带 --ignore-scripts / 不预写 workspace，成功写安装记录且不调 npm', async () => {
  const root = workDir('pnpm-args')
  const dataDir = workDir('data')
  const name = '@deepseek-ai/dsh'
  const version = '0.3.0-rc.4'
  const finder = makePnpmFinder()
  const npm = makeNpmInstaller()
  const spawn = fakeSpawn({
    stdout: `Packages: +2\nProgress: resolved 2, reused 0, downloaded 2, added 2, done\nDone in 1.2s\n`,
    onSpawn: () => {
      // 断言在 pnpm 启动前，.npmrc 已经只写 registry（不会有 npm 那套 audit/fund）
      const npmrc = readFileSync(join(root, '.npmrc'), 'utf8')
      assert.equal(npmrc, `registry=${currentRegistry()}\n`)
      assert.equal(existsSync(join(root, 'pnpm-workspace.yaml')), false, '安装器不能预写 pnpm-workspace.yaml')
      writeFakeInstalled(root, name, { residue: true })
    },
  })
  const logs = []
  await installVersionSpec(root, name, version, (line, progress) => logs.push({ line, progress }), {
    dataDir,
    findPnpm: finder.findPnpm,
    installNpm: npm.installNpm,
    spawn: spawn.spawnImpl,
    pulseMs: 0,
  })

  assert.equal(npm.calls.length, 0, 'pnpm 成功时不该调 npm')
  assert.equal(spawn.calls.length, 1)
  const call = spawn.calls[0]
  assert.equal(call.command, RUNTIME_NODE)
  assert.equal(call.args[0], '--require')
  assert.ok(call.args[1].endsWith('stdio-unblock.cjs'))
  assert.equal(call.args[2], finder.cli)
  assert.deepEqual(call.args.slice(3), [
    'add', `${name}@${version}`,
    '--dir', root,
    '--store-dir', join(dataDir, 'pnpm-store'),
    '--cache-dir', join(dataDir, 'pnpm-cache'),
    '--registry', currentRegistry(),
    '--save-exact',
    '--allow-build=node-pty',
    '--allow-build=koffi',
    '--allow-build=protobufjs',
    '--allow-build=@deepseek-ai/dsh-subprocess-local',
  ])
  assert.equal(call.options.cwd, root)
  assert.equal(call.args.includes('--ignore-scripts'), false, '不能加 --ignore-scripts（会让 --allow-build 失效）')
  // 成功安装后 pnpm 自己写的锁文件/workspace 文件要保留
  assert.equal(existsSync(join(root, 'pnpm-workspace.yaml')), true)
  assert.equal(existsSync(join(root, 'pnpm-lock.yaml')), true)
  assert.ok(existsSync(join(root, 'node_modules', name, 'lib', 'bin.js')))

  const record = JSON.parse(readFileSync(join(root, INSTALL_RECORD_FILE), 'utf8'))
  assert.equal(record.schema, 1)
  assert.equal(record.installer, 'pnpm')
  assert.equal(record.pnpmVersion, '11.28.5')
  assert.equal(record.storeDir, join(dataDir, 'pnpm-store'))
  assert.equal(record.package, `${name}@${version}`)
  assert.ok(!Number.isNaN(Date.parse(record.installedAt)))
  assert.ok(record.installedAt.endsWith('Z'))
  assert.equal(logs.some((item) => /使用内置 pnpm 11\.28\.5 安装/.test(item.line)), true)
})

test('installVersionSpec 环境：保留 RUNTIME_NODE_ENV / PATH 兜底 / 代理变量，源走 pnpm_config_registry 且不写 store 环境变量', async () => {
  const root = workDir('pnpm-env')
  const dataDir = workDir('data')
  const name = '@deepseek-ai/dsh'
  const finder = makePnpmFinder()
  const npm = makeNpmInstaller()
  const spawn = fakeSpawn({
    stdout: 'Packages: +1\nProgress: resolved 1, reused 0, downloaded 1, added 1\n',
    onSpawn: () => writeFakeInstalled(root, name),
  })
  await withEnv({ npm_config_registry: 'https://registry.example.test/npm' }, async () => {
    {
      const current = currentRegistry()
      assert.equal(current, 'https://registry.example.test/npm')
      const hadElectronNode = Object.prototype.hasOwnProperty.call(RUNTIME_NODE_ENV, 'ELECTRON_RUN_AS_NODE')
      const previousElectronNode = RUNTIME_NODE_ENV.ELECTRON_RUN_AS_NODE
      RUNTIME_NODE_ENV.ELECTRON_RUN_AS_NODE = '1'
      try {
        await installVersionSpec(root, name, '0.3.0-rc.4', () => {}, {
          dataDir,
          findPnpm: finder.findPnpm,
          installNpm: npm.installNpm,
          spawn: spawn.spawnImpl,
          pulseMs: 0,
        })
      } finally {
        if (hadElectronNode) RUNTIME_NODE_ENV.ELECTRON_RUN_AS_NODE = previousElectronNode
        else delete RUNTIME_NODE_ENV.ELECTRON_RUN_AS_NODE
      }
      assert.equal(spawn.calls.length, 1)
      const env = spawn.calls[0].options.env
      assert.equal(env.ELECTRON_RUN_AS_NODE, '1', 'Electron-as-node 必须展开 RUNTIME_NODE_ENV')
      assert.equal(env.PATH, withRuntimeNode(process.env.PATH), 'PATH 末尾要带运行时 node 兜底目录')
      const proxy = proxyEnv()
      for (const [key, value] of Object.entries(proxy)) {
        assert.equal(env[key], value, `代理变量 ${key} 要透传给 pnpm`)
      }
      assert.equal(env.pnpm_config_registry, current)
      assert.equal('pnpm_config_store_dir' in env, false, '不能给子进程塞 store_dir 环境变量，只用 --store-dir')
      // --registry 与 pnpm_config_registry 双保险
      assert.equal(spawn.calls[0].args[spawn.calls[0].args.indexOf('--registry') + 1], current)
    }
  })
})

test('pnpm 进度：parsePnpmProgress 的 resolve/download 进度对象照常推给 onLog，[WARN]/postinstall/Done in 等行保留', async () => {
  const root = workDir('pnpm-progress')
  const dataDir = workDir('data')
  const name = '@deepseek-ai/dsh'
  const finder = makePnpmFinder()
  const npm = makeNpmInstaller()
  const spawn = fakeSpawn({
    stdout: [
      'Packages: +2',
      'Progress: resolved 0, reused 0, downloaded 0, added 0',
      'Progress: resolved 2, reused 0, downloaded 2, added 0',
      'Progress: resolved 2, reused 0, downloaded 2, added 2, done',
      '[WARN] GET https://registry.npmmirror.com/x error',
      'node-pty postinstall$ node scripts/post-install.js',
      'Done in 3.2s',
      '',
    ].join('\n'),
    onSpawn: () => writeFakeInstalled(root, name),
  })
  const logs = []
  await installVersionSpec(root, name, '0.3.0-rc.4', (line, progress) => logs.push({ line, progress }), {
    dataDir,
    findPnpm: finder.findPnpm,
    installNpm: npm.installNpm,
    spawn: spawn.spawnImpl,
    pulseMs: 0,
  })
  const progress = logs.map((item) => item.progress).filter(Boolean)
  assert.ok(progress.some((item) => item.phase === 'resolve' && item.done === 2), `应有 resolve 进度，实际：${JSON.stringify(progress)}`)
  assert.ok(progress.some((item) => item.phase === 'download' && item.done === 2 && item.total === 2), `应有 download 2/2 进度，实际：${JSON.stringify(progress)}`)
  const lines = logs.map((item) => item.line).filter(Boolean)
  assert.ok(lines.some((line) => /\u0000/.test(line) === false && /\[WARN\] GET https:\/\/registry\.npmmirror\.com\/x error/.test(line)))
  assert.ok(lines.some((line) => /node-pty postinstall\$/.test(line)))
  assert.ok(lines.some((line) => /Done in 3\.2s/.test(line)))
  assert.ok(lines.some((line) => /已安装 2\/2 个包/.test(line)))
  assert.ok(lines.some((line) => /已解析 2 个依赖/.test(line)))
  // parsePnpmProgress 本身保持导出契约不变
  const state = {}
  assert.equal(parsePnpmProgress('Packages: +9', state), null)
  assert.equal(state.total, 9)
  assert.deepEqual(parsePnpmProgress('Progress: resolved 1, reused 0, downloaded 1, added 0', state), { phase: 'resolve', done: 1 })
  assert.deepEqual(parsePnpmProgress('Progress: resolved 1, reused 0, downloaded 1, added 1', state), { phase: 'download', done: 1, total: 9 })
})

// ---------------------------------------------------------------------------
// runPnpm 失败分类 / 看门狗
// ---------------------------------------------------------------------------

test('runPnpm：ERR_PNPM_* 原样进错误消息；镜像未同步/卡顿分类仍能识别 pnpm 错误', async () => {
  const ignored = fakeSpawn({
    stderr: '\u001b[31m[ERR_PNPM_IGNORED_BUILDS]\u001b[39m Ignored build scripts: node-pty@1.2.0.\nRun "pnpm approve-builds" to pick which dependencies should be allowed to run scripts.\n',
    code: 1,
  })
  await assert.rejects(
    runPnpm('C:/fake/pnpm.cjs', ['add', 'x@1'], { onLog: () => {}, spawn: ignored.spawnImpl }),
    (error) => {
      assert.match(error.message, /\[ERR_PNPM_IGNORED_BUILDS\] Ignored build scripts: node-pty@1\.2\.0\./)
      assert.equal(error.message.includes('\u001b'), false, '错误消息要去掉 ANSI 颜色')
      assert.ok(Array.isArray(error.tail) && error.tail.length >= 1)
      return true
    },
  )
  assert.equal(ignored.calls[0].args[0], '--require', '仍然用 RUNTIME_NODE --require stdio-unblock.cjs 起 CLI')
  assert.ok(ignored.calls[0].args[1].endsWith('stdio-unblock.cjs'))
  assert.equal(ignored.calls[0].args[2], 'C:/fake/pnpm.cjs')
  assert.equal(ignored.calls[0].command, RUNTIME_NODE)

  const unsynced = fakeSpawn({
    stderr: 'npm-like noise\n[ERR_PNPM_NO_MATCHING_VERSION] No matching version found for @deepseek-ai/dsh@9.9.9\n',
    code: 1,
  })
  await assert.rejects(
    runPnpm('C:/fake/pnpm.cjs', ['add', 'x@9.9.9'], { onLog: () => {}, spawn: unsynced.spawnImpl }),
    (error) => isMirrorUnsyncedError(error),
  )

  const gateway = fakeSpawn({
    stderr: 'ERR_PNPM_FETCH_502 GET https://registry.npmmirror.com/@deepseek-ai%2fdsh: Bad Gateway\n',
    code: 1,
  })
  await assert.rejects(
    runPnpm('C:/fake/pnpm.cjs', ['add', 'x@1'], { onLog: () => {}, spawn: gateway.spawnImpl }),
    (error) => {
      assert.equal(isMirrorUnsyncedError(error), false)
      assert.equal(isMirrorStallOrNetworkFallbackError(error), true)
      return true
    },
  )
})

test('runPnpm 无输出看门狗：idle 超时终止子进程并抛 ENPMSTALL（stalled=true）', async () => {
  const spawn = fakeSpawn({ pid: 0, holdOpen: true })
  const logs = []
  await assert.rejects(
    runPnpm('C:/fake/pnpm.cjs', ['add', 'x@1'], {
      onLog: (line) => logs.push(line),
      idleTimeoutMs: 30,
      spawn: spawn.spawnImpl,
    }),
    (error) => {
      assert.equal(error.code, 'ENPMSTALL')
      assert.equal(error.stalled, true)
      assert.match(error.message, /pnpm 超过 30ms 无任何输出/)
      assert.equal(isMirrorStallOrNetworkFallbackError(error), true)
      return true
    },
  )
  assert.ok(logs.some((line) => /pnpm 超过 30ms 无任何输出/.test(line)))
})

test('describePnpmFailure：优先错误码行、去 ANSI、最多三行；没有错误码行时取末尾非 Progress 行', () => {
  assert.equal(describePnpmFailure(''), '')
  const ansi = '\u001b[31m[ERR_PNPM_FETCH_404]\u001b[39m GET https://x/@a%2fb: Not Found - 404\n' +
    'Progress: resolved 1, reused 0, downloaded 0, added 0\n' +
    'ERR_PNPM_FETCH_404 GET https://x/@a%2fb: Not Found - 404\n' +
    'pnpm error something else\n' +
    'tail one\ntail two\n'
  const described = describePnpmFailure(ansi)
  assert.equal(described.split('\n').length, 3)
  assert.match(described, /\[ERR_PNPM_FETCH_404\] GET https:\/\/x\/@a%2fb: Not Found - 404/)
  assert.match(described, /^ERR_PNPM_FETCH_404/m)
  assert.match(described, /^pnpm error something else$/m)
  assert.equal(described.includes('\u001b'), false)

  const fallback = describePnpmFailure('Progress: resolved 1, reused 0\nPackages: +2\nline A\nline B\nProgress: resolved 2\nline C\nline D\n')
  assert.equal(fallback, 'line B\nline C\nline D')
})

// ---------------------------------------------------------------------------
// 内置 pnpm 查找
// ---------------------------------------------------------------------------

test('findBundledPnpm：按 bundledNodeDirs 找 node_modules/pnpm/bin/pnpm.cjs，只接受 11.x', () => {
  const resources = workDir('resources')
  const pnpmHome = join(resources, 'node', 'node_modules', 'pnpm')
  mkdirSync(join(pnpmHome, 'bin'), { recursive: true })
  writeFileSync(join(pnpmHome, 'bin', 'pnpm.cjs'), '// fake pnpm cli\n')
  writeFileSync(join(pnpmHome, 'package.json'), JSON.stringify({ name: 'pnpm', version: '11.28.5' }))
  const hadResources = Object.prototype.hasOwnProperty.call(process, 'resourcesPath')
  const previous = process.resourcesPath
  process.resourcesPath = resources
  try {
    const found = findBundledPnpm()
    assert.ok(found)
    assert.equal(found.cli, join(pnpmHome, 'bin', 'pnpm.cjs'))
    assert.equal(found.version, '11.28.5')

    writeFileSync(join(pnpmHome, 'package.json'), JSON.stringify({ name: 'pnpm', version: '10.18.3' }))
    const logs = []
    assert.equal(findBundledPnpm((line) => logs.push(line)), null)
    assert.ok(logs.some((line) => /只接受 11\.x/.test(line)))

    writeFileSync(join(pnpmHome, 'package.json'), '{ bad json')
    const logs2 = []
    assert.equal(findBundledPnpm((line) => logs2.push(line)), null)
    assert.ok(logs2.some((line) => /package\.json 读取失败/.test(line)))
  } finally {
    if (hadResources) process.resourcesPath = previous
    else delete process.resourcesPath
  }
})

// ---------------------------------------------------------------------------
// 直接走 npm 的条件
// ---------------------------------------------------------------------------

test('installVersionSpec 直接 npm 条件：环境变量 / installer=npm / cli / 无 pnpm / 非 11.x / Node<22 / 版本<0.3.0-rc.1', async () => {
  const name = '@deepseek-ai/dsh'
  const directNpmCases = async (label, run) => {
    const root = workDir(`npm-${label}`)
    await run(root)
    return root
  }

  // DSH_X_PNPM_INSTALL=0：不找 pnpm、不跑 pnpm
  const rootEnv = await directNpmCases('env', async (root) => {
    const finder = makePnpmFinder()
    const npm = makeNpmInstaller()
    const spawn = fakeSpawn()
    await withEnv({ DSH_X_PNPM_INSTALL: '0' }, async () => {
      await installVersionSpec(root, name, '0.3.0-rc.4', () => {}, {
        dataDir: workDir('data'),
        findPnpm: finder.findPnpm,
        installNpm: npm.installNpm,
        spawn: spawn.spawnImpl,
      })
    })
    assert.equal(finder.calls.length, 0, 'DSH_X_PNPM_INSTALL=0 不应去找 pnpm')
    assert.equal(spawn.calls.length, 0)
    assert.equal(npm.calls.length, 1)
    assert.equal(readInstallRecord(root).installer, 'npm')
  })
  assert.ok(existsSync(join(rootEnv, INSTALL_RECORD_FILE)))

  // installer: 'npm' / options.cli / findPnpm 返回 null / 非 11.x / Node<22 / 版本门控
  const cases = [
    { label: 'installer-npm', opts: { installer: 'npm' }, range: '0.3.0-rc.4', finder: makePnpmFinder(), expectFinder: false },
    { label: 'cli', opts: { cli: 'C:/fake/npm-cli.js' }, range: '0.3.0-rc.4', finder: makePnpmFinder(), expectFinder: false },
    { label: 'no-pnpm', opts: {}, range: '0.3.0-rc.4', finder: makePnpmFinder(null), expectFinder: true },
    { label: 'pnpm-10', opts: {}, range: '0.3.0-rc.4', finder: makePnpmFinder('10.18.3'), expectFinder: true },
    { label: 'node-20', opts: { nodeVersion: '20.19.0' }, range: '0.3.0-rc.4', finder: makePnpmFinder(), expectFinder: true },
    { label: 'old-rc0', opts: {}, range: '0.3.0-rc.0', finder: makePnpmFinder(), expectFinder: true },
    { label: 'old-beta', opts: {}, range: '0.2.3', finder: makePnpmFinder(), expectFinder: true },
    { label: 'dist-tag', opts: {}, range: 'latest', finder: makePnpmFinder(), expectFinder: true },
  ]
  for (const item of cases) {
    const root = await directNpmCases(item.label, async (root) => {
      const npm = makeNpmInstaller()
      const spawn = fakeSpawn()
      await installVersionSpec(root, name, item.range, () => {}, {
        dataDir: workDir('data'),
        findPnpm: item.finder.findPnpm,
        installNpm: npm.installNpm,
        spawn: spawn.spawnImpl,
        ...item.opts,
      })
      assert.equal(item.finder.calls.length, item.expectFinder ? 1 : 0, `${item.label}: pnpm 查找次数`)
      assert.equal(spawn.calls.length, 0, `${item.label}: 不应启动 pnpm`)
      assert.equal(npm.calls.length, 1, `${item.label}: 应调一次 npm`)
      assert.equal(npm.calls[0].range, item.range)
      const record = readInstallRecord(root)
      assert.equal(record.installer, 'npm', `${item.label}: npm 记录`)
      assert.equal(record.package, `${name}@${item.range}`)
    })
    assert.ok(existsSync(join(root, 'node_modules', name, 'lib', 'bin.js')))
  }
})

test('checkPnpmInstallSupport：与安装器同口径判定版本/Node/pnpm 条件，供版本页显示「转为共享存储」', () => {
  const finder = makePnpmFinder()
  for (const range of ['0.3.0-rc.1', '0.3.0-rc.3', '0.3.0-rc.4', '0.3.0', '0.3.1-rc.1']) {
    assert.deepEqual(checkPnpmInstallSupport(range, { findPnpm: finder.findPnpm, nodeVersion: '24.22.3' }), {
      ok: true, pnpmVersion: '11.28.5', reason: '',
    }, `${range} 在已放宽的门控内`)
  }
  assert.equal(checkPnpmInstallSupport('0.3.0-rc.0', { findPnpm: finder.findPnpm, nodeVersion: '24.22.3' }).ok, false)
  assert.match(checkPnpmInstallSupport('0.3.0-rc.0', { findPnpm: finder.findPnpm, nodeVersion: '24.22.3' }).reason, /低于 0\.3\.0-rc\.1/)
  assert.equal(checkPnpmInstallSupport('0.2.3', { findPnpm: finder.findPnpm, nodeVersion: '24.22.3' }).ok, false)
  assert.equal(checkPnpmInstallSupport('0.3.0', { findPnpm: finder.findPnpm, nodeVersion: '20.19.0' }).ok, false)
  assert.equal(checkPnpmInstallSupport('0.3.0', { findPnpm: makePnpmFinder('10.18.3').findPnpm, nodeVersion: '24.22.3' }).ok, false)
  assert.equal(checkPnpmInstallSupport('0.3.0', { findPnpm: makePnpmFinder(null).findPnpm, nodeVersion: '24.22.3' }).ok, false)
  assert.equal(checkPnpmInstallSupport('latest', { findPnpm: finder.findPnpm, nodeVersion: '24.22.3' }).ok, false, '范围/tag 解析不了保守不算可转')
  return withEnv({ DSH_X_PNPM_INSTALL: '0' }, () => {
    assert.equal(checkPnpmInstallSupport('0.3.0', { findPnpm: finder.findPnpm, nodeVersion: '24.22.3' }).ok, false, '环境变量禁用 pnpm 时不能提示可转')
  })
})

test('installVersionSpec：installer=pnpm 强制模式失败不回退 npm，且条件不满足直接报错', async () => {
  const failRoot = workDir('pnpm-only-fail')
  const finder = makePnpmFinder()
  const npm = makeNpmInstaller()
  const logs = []
  const spawn = fakeSpawn({ stderr: '[ERR_PNPM_FETCH_502] bad gateway\n', code: 1 })
  await assert.rejects(installVersionSpec(failRoot, '@deepseek-ai/dsh', '0.3.0-rc.4', (line) => logs.push(line), {
    dataDir: workDir('data'),
    installer: 'pnpm',
    findPnpm: finder.findPnpm,
    installNpm: npm.installNpm,
    spawn: spawn.spawnImpl,
    pulseMs: 0,
  }), /pnpm 安装失败：.*ERR_PNPM_FETCH_502/)
  assert.equal(npm.calls.length, 0, '强制 pnpm 模式失败不能回退 npm')
  assert.equal(existsSync(join(failRoot, 'node_modules')), false, '失败后清掉暂存残留（整个暂存目录由调用方删）')

  const gateRoot = workDir('pnpm-only-gate')
  const gateNpm = makeNpmInstaller()
  await assert.rejects(installVersionSpec(gateRoot, '@deepseek-ai/dsh', '0.3.0-rc.0', () => {}, {
    dataDir: workDir('data'),
    installer: 'pnpm',
    findPnpm: finder.findPnpm,
    installNpm: gateNpm.installNpm,
    pulseMs: 0,
  }), /低于 0\.3\.0-rc\.1/)
  assert.equal(gateNpm.calls.length, 0)

  // DSH_X_PNPM_INSTALL=0 是显式覆盖：即使调用方要求 pnpm-only 也改用 npm，不能报错也不能启 pnpm
  const envRoot = workDir('pnpm-only-env-override')
  const envFinder = makePnpmFinder()
  const envNpm = makeNpmInstaller()
  const envSpawn = fakeSpawn()
  await withEnv({ DSH_X_PNPM_INSTALL: '0' }, async () => {
    await installVersionSpec(envRoot, '@deepseek-ai/dsh', '0.3.0-rc.3', () => {}, {
      dataDir: workDir('data'),
      installer: 'pnpm',
      findPnpm: envFinder.findPnpm,
      installNpm: envNpm.installNpm,
      spawn: envSpawn.spawnImpl,
      pulseMs: 0,
    })
  })
  assert.equal(envFinder.calls.length, 0, '环境变量禁用时不找 pnpm')
  assert.equal(envSpawn.calls.length, 0, '环境变量禁用时不启 pnpm')
  assert.equal(envNpm.calls.length, 1, '环境变量覆盖 pnpm-only，改用 npm')
  assert.equal(readInstallRecord(envRoot).installer, 'npm')
})

test('版本门控：0.3.0-rc.1 / rc.3 / rc.4 / 0.3.0 / 0.3.1-rc.1 等 >=0.3.0-rc.1 的版本走 pnpm', async () => {
  const name = '@deepseek-ai/dsh'
  for (const range of ['0.3.0-rc.1', '0.3.0-rc.3', '0.3.0-rc.4', '0.3.0-rc.10', '0.3.0', '0.3.1-rc.1', '0.4.0']) {
    const root = workDir('gate-pnpm')
    const finder = makePnpmFinder()
    const npm = makeNpmInstaller()
    const spawn = fakeSpawn({
      stdout: 'Packages: +1\nProgress: resolved 1, reused 0, downloaded 1, added 1\n',
      onSpawn: () => writeFakeInstalled(root, name),
    })
    await installVersionSpec(root, name, range, () => {}, {
      dataDir: workDir('data'),
      findPnpm: finder.findPnpm,
      installNpm: npm.installNpm,
      spawn: spawn.spawnImpl,
      pulseMs: 0,
    })
    assert.equal(spawn.calls.length, 1, `${range} 应走 pnpm`)
    assert.equal(npm.calls.length, 0, `${range} 不应走 npm`)
    assert.equal(readInstallRecord(root).installer, 'pnpm')
  }
})

// ---------------------------------------------------------------------------
// pnpm 失败 → 清理 → npm 回退
// ---------------------------------------------------------------------------

test('pnpm 非 0 退出：清理 node_modules/lock/workspace/记录/.npmrc 后回退 npm，记录改为 npm', async () => {
  const root = workDir('fallback-exit')
  const dataDir = workDir('data')
  const name = '@deepseek-ai/dsh'
  const finder = makePnpmFinder()
  const npm = makeNpmInstaller()
  const spawn = fakeSpawn({
    stderr: '[ERR_PNPM_IGNORED_BUILDS] Ignored build scripts: some-new-dep@1.0.0\n',
    code: 1,
    onSpawn: () => {
      mkdirSync(join(root, 'node_modules', '@deepseek-ai', 'dsh', 'lib'), { recursive: true })
      writeFileSync(join(root, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'), '// half installed')
      writeFileSync(join(root, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n')
      writeFileSync(join(root, 'pnpm-workspace.yaml'), 'allowBuilds: {}\n')
      writeFileSync(join(root, '.dsh-install.json'), '{"schema":1,"installer":"pnpm"}\n')
      writeFileSync(join(root, 'package.json'), '{"name":"dsh-version","dependencies":{"@deepseek-ai/dsh":"0.3.0-rc.4"}}\n')
    },
  })
  const logs = []
  await installVersionSpec(root, name, '0.3.0-rc.4', (line, progress) => logs.push({ line, progress }), {
    dataDir,
    findPnpm: finder.findPnpm,
    installNpm: npm.installNpm,
    spawn: spawn.spawnImpl,
    pulseMs: 0,
  })
  assert.equal(spawn.calls.length, 1)
  assert.equal(npm.calls.length, 1)
  assert.deepEqual(npm.state.beforeNpm, {
    nodeModules: false,
    pnpmLock: false,
    pnpmWorkspace: false,
    installRecord: false,
    npmrc: false,
  }, '回退 npm 前必须清干净 pnpm 残留（含 .npmrc，让 npm 重写）')
  assert.ok(logs.some((item) => /pnpm 安装失败：.*ERR_PNPM_IGNORED_BUILDS.*清理后改用 npm 安装/.test(item.line)))
  const record = readInstallRecord(root)
  assert.equal(record.installer, 'npm')
  assert.equal('pnpmVersion' in record, false)
  assert.ok(existsSync(join(root, 'node_modules', name, 'lib', 'bin.js')))
  assert.match(readFileSync(join(root, '.npmrc'), 'utf8'), /audit=false/, 'npm 的 .npmrc 是 npm 自己重写的')
  assert.equal(existsSync(join(root, 'pnpm-workspace.yaml')), false)
})

test('pnpm 返回 0 但缺 bin.js → 清理后回退 npm', async () => {
  const root = workDir('fallback-nobin')
  const name = '@deepseek-ai/dsh'
  const finder = makePnpmFinder()
  const npm = makeNpmInstaller()
  const spawn = fakeSpawn({
    stdout: 'Packages: +1\nProgress: resolved 1, reused 0, downloaded 1, added 1\n',
    code: 0,
    onSpawn: () => writeFakeInstalled(root, name, { bin: false, residue: true }),
  })
  const logs = []
  await installVersionSpec(root, name, '0.3.0-rc.4', (line) => logs.push(line), {
    dataDir: workDir('data'),
    findPnpm: finder.findPnpm,
    installNpm: npm.installNpm,
    spawn: spawn.spawnImpl,
    pulseMs: 0,
  })
  assert.equal(npm.calls.length, 1)
  assert.equal(npm.state.beforeNpm.nodeModules, false)
  assert.equal(npm.state.beforeNpm.pnpmLock, false)
  assert.ok(logs.some((line) => /找不到 node_modules\/@deepseek-ai\/dsh\/lib\/bin\.js/.test(line)))
  assert.equal(readInstallRecord(root).installer, 'npm')
})

test('P0-1/P0-2：importMethod 检测（hardlink vs copy / 跨卷警告）、缓存目录隔离（pnpm-cache / npm-cache）与失败回调', async () => {
  const name = '@deepseek-ai/dsh'

  // 1) 同卷硬链接：bin.js nlink > 1 且与 storeDir 同设备 → importMethod: 'hardlink'，无退化警告
  {
    const root = workDir('hardlink-ok')
    const dataDir = workDir('hardlink-data')
    const storeDir = join(dataDir, 'pnpm-store')
    const storeBlob = join(storeDir, 'v11', 'files', '00', 'bin-blob')
    mkdirSync(join(storeDir, 'v11', 'files', '00'), { recursive: true })
    writeFileSync(storeBlob, '// real bin content\n')
    const finder = makePnpmFinder()
    const npm = makeNpmInstaller()
    const spawn = fakeSpawn({
      stdout: 'Packages: +1\nProgress: resolved 1, reused 1, downloaded 0, added 1\n',
      onSpawn: (_child, _args, opts) => {
        assert.equal(opts.env.pnpm_config_cache_dir, join(dataDir, 'pnpm-cache'))
        mkdirSync(join(root, 'node_modules', name, 'lib'), { recursive: true })
        linkSync(storeBlob, join(root, 'node_modules', name, 'lib', 'bin.js'))
        writeFileSync(join(root, 'node_modules', '.modules.yaml'), 'layoutVersion: 5\npendingBuilds: []\n')
      },
    })
    const logs = []
    await installVersionSpec(root, name, '0.3.0-rc.4', (line) => logs.push(line), {
      dataDir,
      findPnpm: finder.findPnpm,
      installNpm: npm.installNpm,
      spawn: spawn.spawnImpl,
      pulseMs: 0,
    })
    const record = readInstallRecord(root)
    assert.equal(record.importMethod, 'hardlink')
    assert.equal(logs.some((line) => /退化为复制/.test(line)), false)
  }

  // 2) 非硬链接（nlink === 1）：记录 importMethod: 'copy' 并打印警告日志
  {
    const root = workDir('copy-degraded')
    const dataDir = workDir('copy-data')
    mkdirSync(join(dataDir, 'pnpm-store'), { recursive: true })
    const finder = makePnpmFinder()
    const npm = makeNpmInstaller()
    const spawn = fakeSpawn({
      stdout: 'Packages: +1\nProgress: resolved 1, reused 0, downloaded 1, added 1\n',
      onSpawn: () => writeFakeInstalled(root, name),
    })
    const logs = []
    await installVersionSpec(root, name, '0.3.0-rc.4', (line) => logs.push(line), {
      dataDir,
      findPnpm: finder.findPnpm,
      installNpm: npm.installNpm,
      spawn: spawn.spawnImpl,
      pulseMs: 0,
    })
    const record = readInstallRecord(root)
    assert.equal(record.importMethod, 'copy')
    assert.ok(logs.some((line) => /退化为复制（copy）/.test(line)))
  }

  // 3) pnpm 失败触发 onPnpmStoreTouched 回调
  {
    const root = workDir('touched-cb')
    const dataDir = workDir('touched-data')
    const finder = makePnpmFinder()
    const npm = makeNpmInstaller()
    const spawn = fakeSpawn({ stderr: '[ERR_PNPM_FETCH_404] 404\n', code: 1 })
    const touched = []
    await installVersionSpec(root, name, '0.3.0-rc.4', () => {}, {
      dataDir,
      findPnpm: finder.findPnpm,
      installNpm: npm.installNpm,
      spawn: spawn.spawnImpl,
      pulseMs: 0,
      onPnpmStoreTouched: (info) => touched.push(info),
    })
    assert.deepEqual(touched, [{ failed: true, fallbackToNpm: true }])
  }

  // 4) npm 安装注入隔离 npm_config_cache=<DATA>/npm-cache，不改进程环境变量
  {
    const root = workDir('npm-cache-iso')
    const dataDir = workDir('npm-cache-data')
    const fakeNpm = join(root, 'fake-npm-env.cjs')
    const cacheOut = join(root, 'seen-cache.txt')
    writeFileSync(fakeNpm, [
      "const fs = require('node:fs')",
      "const path = require('node:path')",
      `fs.writeFileSync(${JSON.stringify(cacheOut)}, process.env.npm_config_cache || '')`,
      "const dir = path.join(process.cwd(), 'node_modules', '@deepseek-ai', 'dsh', 'lib')",
      'fs.mkdirSync(dir, { recursive: true })',
      "fs.writeFileSync(path.join(dir, 'bin.js'), '// fake npm bin')",
    ].join('\n'))
    const prevEnvCache = process.env.npm_config_cache
    await installSpec(root, name, '0.3.0-rc.4', () => {}, { cli: fakeNpm, dataDir })
    assert.equal(readFileSync(cacheOut, 'utf8'), join(dataDir, 'npm-cache'))
    assert.equal(process.env.npm_config_cache, prevEnvCache, '不能污染父进程或用户全局环境变量')
  }
})

test('pnpm 返回 0 但 pendingBuilds 非空 / 写记录失败 → 清理后回退 npm；pendingBuilds 为空则成功', async () => {
  const name = '@deepseek-ai/dsh'
  // pendingBuilds 非空
  {
    const root = workDir('fallback-pending')
    const finder = makePnpmFinder()
    const npm = makeNpmInstaller()
    const spawn = fakeSpawn({
      stdout: 'Packages: +1\nProgress: resolved 1, reused 0, downloaded 1, added 1\n',
      onSpawn: () => writeFakeInstalled(root, name, {
        pendingBuilds: '\n  - node-pty@1.2.0\n  - koffi@3.1.1',
        residue: true,
      }),
    })
    const logs = []
    await installVersionSpec(root, name, '0.3.0-rc.4', (line) => logs.push(line), {
      dataDir: workDir('data'),
      findPnpm: finder.findPnpm,
      installNpm: npm.installNpm,
      spawn: spawn.spawnImpl,
      pulseMs: 0,
    })
    assert.equal(npm.calls.length, 1)
    assert.equal(npm.state.beforeNpm.nodeModules, false)
    assert.equal(npm.state.beforeNpm.pnpmWorkspace, false)
    assert.ok(logs.some((line) => /仍有未执行的构建脚本：.*node-pty@1\.2\.0.*koffi@3\.1\.1/.test(line)))
    assert.equal(readInstallRecord(root).installer, 'npm')
  }
  // pendingBuilds 内联空数组 → 成功
  {
    const root = workDir('ok-pending-empty')
    const finder = makePnpmFinder()
    const npm = makeNpmInstaller()
    const spawn = fakeSpawn({
      stdout: 'Packages: +1\nProgress: resolved 1, reused 0, downloaded 1, added 1\n',
      onSpawn: () => writeFakeInstalled(root, name, { pendingBuilds: ' []', residue: true }),
    })
    await installVersionSpec(root, name, '0.3.0-rc.4', () => {}, {
      dataDir: workDir('data'),
      findPnpm: finder.findPnpm,
      installNpm: npm.installNpm,
      spawn: spawn.spawnImpl,
      pulseMs: 0,
    })
    assert.equal(npm.calls.length, 0)
    assert.equal(readInstallRecord(root).installer, 'pnpm')
  }
  // 写记录失败（.dsh-install.json 被占成目录）→ 回退 npm
  {
    const root = workDir('fallback-record')
    mkdirSync(join(root, INSTALL_RECORD_FILE), { recursive: true })
    const finder = makePnpmFinder()
    const npm = makeNpmInstaller()
    const spawn = fakeSpawn({
      stdout: 'Packages: +1\nProgress: resolved 1, reused 0, downloaded 1, added 1\n',
      onSpawn: () => writeFakeInstalled(root, name, { residue: false }),
    })
    const logs = []
    await installVersionSpec(root, name, '0.3.0-rc.4', (line) => logs.push(line), {
      dataDir: workDir('data'),
      findPnpm: finder.findPnpm,
      installNpm: npm.installNpm,
      spawn: spawn.spawnImpl,
      pulseMs: 0,
    })
    assert.equal(npm.calls.length, 1)
    assert.ok(logs.some((line) => /pnpm 安装失败：.*清理后改用 npm 安装/.test(line)))
    assert.equal(readInstallRecord(root).installer, 'npm')
  }
})

test('pnpm 与 npm 都失败：抛 npm 错误（pnpm 原因留在日志和 cause）', async () => {
  const root = workDir('both-fail')
  const name = '@deepseek-ai/dsh'
  const finder = makePnpmFinder()
  const npm = makeNpmInstaller({ fail: new Error('npm error code E404\nnpm error 404 Not Found') })
  const spawn = fakeSpawn({
    stderr: '[ERR_PNPM_FETCH_404] GET https://registry.npmmirror.com/@deepseek-ai%2fdsh: Not Found - 404\n',
    code: 1,
  })
  const logs = []
  await assert.rejects(
    installVersionSpec(root, name, '0.3.0-rc.4', (line) => logs.push(line), {
      dataDir: workDir('data'),
      findPnpm: finder.findPnpm,
      installNpm: npm.installNpm,
      spawn: spawn.spawnImpl,
      pulseMs: 0,
    }),
    (error) => {
      assert.match(error.message, /\[ERR_PNPM_FETCH_404\]|E404|Not Found/) // npm 错误原样抛出
      assert.ok(error.cause instanceof Error)
      assert.match(error.cause.message, /ERR_PNPM_FETCH_404/)
      return true
    },
  )
  assert.equal(npm.calls.length, 1)
  assert.ok(logs.some((line) => /pnpm 安装失败：.*ERR_PNPM_FETCH_404.*清理后改用 npm 安装/.test(line)))
})

// ---------------------------------------------------------------------------
// 安装记录读写
// ---------------------------------------------------------------------------

test('readInstallRecord / writeInstallRecord：往返读写；缺文件、坏 JSON、非对象都返回 null', async () => {
  const dir = workDir('record')
  assert.equal(readInstallRecord(join(dir, 'missing')), null)
  const written = await writeInstallRecord(dir, {
    schema: 1,
    installer: 'pnpm',
    pnpmVersion: '11.28.5',
    storeDir: '/data/pnpm-store',
    package: '@deepseek-ai/dsh@0.3.0-rc.4',
    installedAt: '2026-12-18T00:00:00.000Z',
  })
  assert.equal(written.schema, 1)
  assert.deepEqual(readInstallRecord(dir), {
    schema: 1,
    installer: 'pnpm',
    pnpmVersion: '11.28.5',
    storeDir: '/data/pnpm-store',
    package: '@deepseek-ai/dsh@0.3.0-rc.4',
    installedAt: '2026-12-18T00:00:00.000Z',
  })
  assert.ok(readFileSync(join(dir, INSTALL_RECORD_FILE), 'utf8').endsWith('\n'))

  const minimal = await writeInstallRecord(join(dir, 'sub'), { installer: 'npm' })
  assert.equal(minimal.schema, 1)
  assert.ok(minimal.installedAt)
  assert.equal(readInstallRecord(join(dir, 'sub')).installer, 'npm')

  for (const [label, content] of [['broken', '{not json'], ['null', 'null'], ['array', '[]'], ['string', '"x"']]) {
    const badDir = join(dir, `bad-${label}`)
    mkdirSync(badDir, { recursive: true })
    writeFileSync(join(badDir, INSTALL_RECORD_FILE), content)
    assert.equal(readInstallRecord(badDir), null, `${label} 记录按 null 处理`)
  }
})

// ---------------------------------------------------------------------------
// store 路径 / prune
// ---------------------------------------------------------------------------

test('pnpmStoreDir 与 prunePnpmStore：调用内置 pnpm store prune --store-dir，不存在的目录/缺 pnpm 时跳过', async () => {
  assert.equal(pnpmStoreDir('/data/x'), join('/data/x', 'pnpm-store'))
  assert.equal(PNPM_INSTALLER_VERSION, '11.28.5')
  assert.deepEqual(PNPM_APPROVED_BUILDS, ['node-pty', 'koffi', 'protobufjs', '@deepseek-ai/dsh-subprocess-local'])

  const dataDir = workDir('prune-data')
  const storeDir = pnpmStoreDir(dataDir)
  mkdirSync(join(storeDir, 'v11'), { recursive: true })
  const calls = []
  const logs = []
  const result = await prunePnpmStore(storeDir, (line) => logs.push(line), {
    findPnpm: () => ({ home: 'C:/fake/node', cli: 'C:/fake/pnpm.cjs', version: '11.28.5' }),
    runPnpm: async (cli, args, options) => {
      calls.push({ cli, args, options })
      options.onLog('Removed 0 files (0 B)')
      options.onLog('Removed 0 packages')
    },
  })
  assert.deepEqual(result, { pruned: true })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].cli, 'C:/fake/pnpm.cjs')
  assert.deepEqual(calls[0].args, ['store', 'prune', '--store-dir', storeDir])
  assert.ok(logs.some((line) => /Removed 0 files/.test(line)))
  assert.ok(logs.some((line) => /Removed 0 packages/.test(line)))

  const missing = await prunePnpmStore(join(dataDir, 'nope'), () => {}, {
    findPnpm: () => { throw new Error('不该找 pnpm') },
    runPnpm: async () => { throw new Error('不该调用 pnpm') },
  })
  assert.deepEqual(missing, { pruned: false, reason: 'store-missing' })

  const noPnpm = await prunePnpmStore(storeDir, () => {}, {
    findPnpm: () => null,
    runPnpm: async () => { throw new Error('不该调用 pnpm') },
  })
  assert.deepEqual(noPnpm, { pruned: false, reason: 'pnpm-not-found' })

  const pnpm10 = await prunePnpmStore(storeDir, () => {}, {
    findPnpm: () => ({ home: 'C:/fake/node', cli: 'C:/fake/pnpm.cjs', version: '10.0.0' }),
    runPnpm: async () => { throw new Error('不该调用 pnpm') },
  })
  assert.deepEqual(pnpm10, { pruned: false, reason: 'pnpm-not-found' })
})

// ---------------------------------------------------------------------------
// 现有 npm installSpec 行为不回归
// ---------------------------------------------------------------------------

test('installSpec 仍是纯 npm：用注入的 npm CLI 走真实子进程成功安装，不写 .dsh-install.json', async () => {
  const root = workDir('npm-legacy')
  const name = '@deepseek-ai/dsh'
  const version = '0.3.0-rc.4'
  const fakeNpm = join(root, 'fake-npm-cli.cjs')
  writeFileSync(fakeNpm, [
    "const fs = require('node:fs')",
    "const path = require('node:path')",
    "const dir = path.join(process.cwd(), 'node_modules', '@deepseek-ai', 'dsh', 'lib')",
    'fs.mkdirSync(dir, { recursive: true })',
    "fs.writeFileSync(path.join(dir, 'bin.js'), '// fake npm bin')",
    "process.stdout.write('npm http fetch GET 200 https://registry.npmmirror.com/x 12ms\\n')",
    "process.stdout.write('added 1 package in 0.1s\\n')",
  ].join('\n'))
  const logs = []
  await withEnv({ npm_config_registry: 'https://registry.example.test/npm' }, async () => {
    await installSpec(root, name, version, (line, progress) => logs.push({ line, progress }), { cli: fakeNpm })
  })
  assert.ok(existsSync(join(root, 'node_modules', name, 'lib', 'bin.js')))
  assert.equal(existsSync(join(root, INSTALL_RECORD_FILE)), false, 'installSpec 老行为不写安装记录')
  const npmrc = readFileSync(join(root, '.npmrc'), 'utf8')
  assert.match(npmrc, /^registry=https:\/\/registry\.example\.test\/npm\n/)
  assert.match(npmrc, /audit=false/)
  assert.equal(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).name, 'dsh-version')
})

// ---------------------------------------------------------------------------
// plugins-packs 注入点
// ---------------------------------------------------------------------------

function makeServiceDeps({ dataDir, bin, config, logs, progressEvents, emitted, extra = {} }) {
  return {
    root: dataDir,
    getDataDir: () => dataDir,
    homeDir: () => join(dataDir, 'home'),
    defaultHome: () => join(dataDir, 'home'),
    profileDirOf: (profile) => join(dataDir, 'home', 'profiles', profile),
    listProfiles: () => ['web'],
    packDataDir: () => join(dataDir, 'packs'),
    loadSettingsSync: () => ({ launchPresets: [] }),
    loadConfig: async () => config.current,
    saveConfig: async (next) => { config.current = next },
    listedVersions: (conf) => conf.versions || [],
    resolvePresetVersion: () => '',
    liveInstanceList: () => [],
    profileDependencies: () => ({}),
    ensureProfileNpmrc: async () => {},
    ensureProfileAlias: (profile) => profile,
    preferredPnpmDir: async () => '',
    binPath: (version) => bin(version),
    versionDir: (version) => join(dataDir, 'versions', version),
    dshEnv: () => ({}),
    spawnDsh: () => { throw new Error('unused') },
    safeVersion: (value) => value,
    safeSpec: (value) => value,
    pruneVersions: async () => {},
    emitState: async () => {},
    emit: (...args) => emitted.push(args),
    pushLog: (line) => logs.push(line),
    setInstallProgress: (value) => progressEvents.push(value),
    ...extra,
  }
}

test('plugins-packs：install 默认注入点改为 installVersionSpecFn 并传 dataDir，进度/日志透传、旧 installSpecFn 注入仍兼容', async () => {
  const dataDir = workDir('svc-data')
  const version = '0.3.0-rc.4'
  const dir = join(dataDir, 'versions', version)
  const binFile = join(dir, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
  const name = '@deepseek-ai/dsh'

  // 1) 新注入名 installVersionSpecFn
  {
    const logs = []
    const progressEvents = []
    const emitted = []
    const config = { current: { versions: [] } }
    const calls = []
    const installVersionSpecFn = async (rootArg, pkgName, ver, onLog, options) => {
      calls.push({ rootArg, pkgName, ver, options })
      mkdirSync(join(binFile, '..'), { recursive: true })
      writeFileSync(binFile, '// fake installed bin')
      onLog('node-pty postinstall$ node scripts/post-install.js', { phase: 'download', done: 1, total: 2 })
      onLog('', { phase: 'resolve', done: 2 })
      onLog('done line')
    }
    const svc = createPluginsPacksService(makeServiceDeps({
      dataDir, bin: () => binFile, config, logs, progressEvents, emitted,
      extra: { installVersionSpecFn },
    }))
    await svc.install(version)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].rootArg, dir)
    assert.equal(calls[0].pkgName, name)
    assert.equal(calls[0].ver, version)
    assert.deepEqual(calls[0].options, { dataDir }, '要把 DATA 传给安装器作为 pnpm store 的根')
    assert.deepEqual(config.current.versions, [version])
    assert.deepEqual(progressEvents[0], { phase: 'resolve' })
    assert.deepEqual(emitted.find(([event]) => event === 'progress')[1], { phase: 'resolve' })
    assert.ok(progressEvents.some((item) => item?.phase === 'download' && item.done === 1 && item.total === 2))
    assert.ok(progressEvents.some((item) => item?.phase === 'resolve' && item.done === 2))
    assert.ok(logs.includes('node-pty postinstall$ node scripts/post-install.js'))
    assert.ok(logs.includes('done line'))
    assert.equal(logs.includes(''), false, '空行进度不写日志')
    assert.ok(logs.includes(`${version} 安装完成`))
    assert.equal(progressEvents.at(-1), null, '结束时 installProgress 清空')
    assert.deepEqual(emitted.at(-1), ['progress', { phase: 'idle' }])
  }

  // 2) 兼容旧注入名 installSpecFn
  {
    const dataDir2 = workDir('svc-data-legacy')
    const dir2 = join(dataDir2, 'versions', version)
    const binFile2 = join(dir2, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
    const logs = []
    const progressEvents = []
    const emitted = []
    const config = { current: { versions: [] } }
    let legacyCalls = 0
    const installSpecFn = async (rootArg, pkgName, ver, onLog) => {
      legacyCalls += 1
      mkdirSync(join(binFile2, '..'), { recursive: true })
      writeFileSync(binFile2, '// fake legacy npm')
      onLog('legacy npm line')
    }
    const svc = createPluginsPacksService(makeServiceDeps({
      dataDir: dataDir2, bin: () => binFile2, config, logs, progressEvents, emitted,
      extra: { installSpecFn },
    }))
    await svc.install(version)
    assert.equal(legacyCalls, 1, '老测试注入 installSpecFn 仍应被调用')
    assert.ok(logs.includes('legacy npm line'))
  }

  // 3) 安装失败：未列入 config 的版本目录被删掉
  {
    const failVersion = '0.3.0-rc.5'
    const failDir = join(dataDir, 'versions', failVersion)
    const logs = []
    const progressEvents = []
    const emitted = []
    const config = { current: { versions: [version] } }
    const svc = createPluginsPacksService(makeServiceDeps({
      dataDir, bin: (ver) => join(dataDir, 'versions', ver, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'),
      config, logs, progressEvents, emitted,
      extra: {
        installVersionSpecFn: async (rootArg) => {
          writeFileSync(join(rootArg, 'leftover.txt'), 'x')
          throw new Error('both failed')
        },
      },
    }))
    await assert.rejects(svc.install(failVersion), /both failed/)
    assert.equal(existsSync(failDir), false, '失败且未列入 config 的版本目录要清掉')
    assert.deepEqual(config.current.versions, [version], 'config 不变')
  }

  // 4) 安装方式设置映射到安装器选项：pnpm 默认不回退参数 / pnpm-only 强制 / npm 跳过 pnpm
  for (const [method, expectedInstaller] of [['pnpm', undefined], ['pnpm-only', 'pnpm'], ['npm', 'npm'], [undefined, undefined], ['auto', undefined]]) {
    const label = method || 'missing'
    const dataDir3 = workDir(`svc-method-${label}`)
    const dir3 = join(dataDir3, 'versions', version)
    const binFile3 = join(dir3, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
    const config3 = { current: { versions: [] } }
    const seen = []
    const svc = createPluginsPacksService(makeServiceDeps({
      dataDir: dataDir3, bin: () => binFile3, config: config3, logs: [], progressEvents: [], emitted: [],
      extra: {
        loadSettingsSync: () => ({ launchPresets: [], ...(method === undefined ? {} : { versionInstallMethod: method }) }),
        installVersionSpecFn: async (rootArg, pkgName, ver, onLog, options) => {
          seen.push({ rootArg, pkgName, ver, options })
          mkdirSync(join(binFile3, '..'), { recursive: true })
          writeFileSync(binFile3, '// fake installed bin')
        },
      },
    }))
    await svc.install(version)
    assert.equal(seen.length, 1, `${label}: 应调用安装器一次`)
    assert.deepEqual(seen[0].options, expectedInstaller ? { dataDir: dataDir3, installer: expectedInstaller } : { dataDir: dataDir3 }, `${label}: 安装器选项`)
  }
})
