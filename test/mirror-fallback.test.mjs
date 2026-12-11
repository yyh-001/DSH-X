/**
 * 镜像源未同步自动回退官方源的完整离线测试套件。
 *
 * 100% 离线、不访问公网：
 * - 通过 isolateUserHome 隔离设置目录，保证 currentRegistry() 稳定读取测试设置；
 * - 通过可控假 npm-cli.js 子进程、假 dsh 子进程与内存级 fetchImpl / get 替身验证真实回退链路。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { isolateUserHome } from './isolated-home.mjs'

// settings.js / registry.js 在加载时会按 HOME 绑定 APP_DIR，必须在顶层动态导入前先隔离用户目录。
const TEST_ROOT = mkdtempSync(join(realpathSync.native(tmpdir()), 'dsh-mirror-fallback-'))
const TEST_APP = isolateUserHome(TEST_ROOT)
mkdirSync(TEST_APP, { recursive: true })
writeFileSync(join(TEST_APP, 'settings.json'), JSON.stringify({ downloadSource: 'mirror' }))

test.after(() => {
  try { rmSync(TEST_ROOT, { recursive: true, force: true }) } catch { /* ignore */ }
})

const { DOWNLOAD_SOURCES } = await import('../src/settings.js')
const {
  createPackumentReader,
  currentRegistry,
  fallbackRegistryFor,
  installSpec,
  isMirrorStallOrNetworkFallbackError,
  isMirrorUnsyncedError,
} = await import('../src/registry.js')
const {
  CORE_PACKAGE,
  CORE_REGISTRIES,
  checkCoreUpdate,
  checkCoreUpdateAny,
  coreRegistries,
  coreTarballUrl,
  downloadCoreTarball,
  extractCoreTarball,
  fallbackCoreTarballUrl,
  fetchCoreMetadata,
  tarCommand,
} = await import('../src/core-npm.js')
const { createSelfUpdateService } = await import('../src/services/self-update.js')
const { createPluginsPacksService, resolveGithubPluginSpec } = await import('../src/services/plugins-packs.js')
const { createRuntimeEnvService } = await import('../src/services/runtime-env.js')
const { resolveLocalCoreTarball } = await import('../src/ssh-core.js')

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

function makeCoreTgzBuffer(workDir, version) {
  const srcRoot = join(workDir, `tar-src-${version}-${Math.random().toString(16).slice(2)}`)
  const pkgDir = join(srcRoot, 'package')
  mkdirSync(pkgDir, { recursive: true })
  writeFileSync(join(pkgDir, 'server.js'), `export const VERSION = ${JSON.stringify(version)}\n`)
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: CORE_PACKAGE, version }))
  const out = join(srcRoot, 'core.tgz')
  const packed = spawnSync(tarCommand(), ['-czf', out, '-C', srcRoot, 'package'], { encoding: 'utf8' })
  assert.equal(packed.status, 0, packed.stderr)
  const buf = readFileSync(out)
  const sha512 = `sha512-${createHash('sha512').update(buf).digest('base64')}`
  const shasum = createHash('sha1').update(buf).digest('hex')
  return { buf, sha512, shasum }
}

function makeFakeChild({ stdout = '', stderr = '', code = 0 }) {
  const child = new EventEmitter()
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  queueMicrotask(() => {
    if (stdout) child.stdout.emit('data', Buffer.from(stdout, 'utf8'))
    if (stderr) child.stderr.emit('data', Buffer.from(stderr, 'utf8'))
    child.emit('close', code)
  })
  return child
}

// ---------------------------------------------------------------- 1. 公共判定与回退辅助

test('isMirrorUnsyncedError 与 fallbackRegistryFor：精准识别镜像滞后，不误伤断网/权限/覆写源', async () => {
  const unsyncedSamples = [
    'notarget No matching version found for @deepseek-ai/dsh-experimental-client-ui-stats@0.2.3-alpha.4.',
    'npm error code ETARGET',
    'npm error code E404',
    'npm error 404 Not Found - GET https://registry.npmmirror.com/@deepseek-ai%2fdsh - Not found',
    "npm error 404  '@deepseek-ai/dsh@0.2.3-alpha.4' is not in this registry.",
    'HTTP 404',
    'registry 404 https://registry.npmmirror.com/@deepseek-ai%2fdsh',
    'tarball 404 https://registry.npmmirror.com/npm/-/npm-10.9.3.tgz',
    'ERR_PNPM_NO_MATCHING_VERSION  No matching version found for dsh-x-demo@1.2.3',
    'ERR_PNPM_FETCH_404  GET https://registry.npmmirror.com/dsh-x-demo: Not Found - 404',
    'No matching version for foo@2.0.0',
    new Error('notarget No matching version found for @deepseek-ai/dsh@0.2.3-alpha.4.'),
    Object.assign(new Error('npm 退出码 1'), { tail: ['npm error code ETARGET', 'npm error notarget'] }),
    Object.assign(new Error('fetch error'), { status: 404 }),
  ]
  for (const sample of unsyncedSamples) {
    assert.equal(isMirrorUnsyncedError(sample), true, `应识别为镜像未同步：${String(sample?.message || sample)}`)
  }

  const nonUnsyncedSamples = [
    '',
    null,
    undefined,
    'ECONNRESET',
    'ETIMEDOUT: connect ETIMEDOUT 1.2.3.4:443',
    'getaddrinfo ENOTFOUND registry.npmmirror.com',
    'connect ECONNREFUSED 127.0.0.1:7890',
    'fetch failed',
    'EACCES: permission denied, mkdir /opt/dsh',
    'EPERM: operation not permitted, unlink node_modules',
    'ENOSPC: no space left on device',
    'ERR_PNPM_UNEXPECTED_STORE: Unexpected store location',
    'UNKNOWN: unknown error, open C:\\dsh\\node_modules\\demo\\package.json',
    'Plugin foo is incompatible with dsh 0.1.9: peerDependencies {"@deepseek-ai/core":"^0.2.0"}',
    'foo 与当前使用的 DSH 0.1.9 不兼容。',
    'npm 退出码 1',
  ]
  for (const sample of nonUnsyncedSamples) {
    assert.equal(isMirrorUnsyncedError(sample), false, `不应误判为镜像未同步：${String(sample)}`)
  }

  await withEnv({ npm_config_registry: undefined }, () => {
    assert.equal(fallbackRegistryFor(DOWNLOAD_SOURCES.mirror), DOWNLOAD_SOURCES.official)
    assert.equal(fallbackRegistryFor(`${DOWNLOAD_SOURCES.mirror}/`), DOWNLOAD_SOURCES.official)
    assert.equal(fallbackRegistryFor('HTTPS://REGISTRY.NPMMIRROR.COM///'), DOWNLOAD_SOURCES.official)
    assert.equal(fallbackRegistryFor(DOWNLOAD_SOURCES.official), '')
    assert.equal(fallbackRegistryFor('http://127.0.0.1:4873'), '')
    assert.equal(fallbackRegistryFor(''), '')
    assert.equal(fallbackRegistryFor(null), '')
  })

  await withEnv({ npm_config_registry: DOWNLOAD_SOURCES.mirror }, () => {
    assert.equal(fallbackRegistryFor(DOWNLOAD_SOURCES.mirror), '', '显式设置 npm_config_registry 时禁止擅自回退')
  })

  await withEnv({ npm_config_registry: 'http://127.0.0.1:4873' }, () => {
    assert.equal(fallbackRegistryFor(DOWNLOAD_SOURCES.mirror), '', '显式覆写自定义源时不回退')
  })
})

// ---------------------------------------------------------------- 2. installSpec 自动回退官方源

test('installSpec：镜像源报传递依赖 notarget 时清理半截 node_modules、改写 .npmrc 并回退官方源重试成功', async () => {
  await withEnv({ npm_config_registry: undefined }, async () => {
    writeFileSync(join(TEST_APP, 'settings.json'), JSON.stringify({ downloadSource: 'mirror' }))
    assert.equal(currentRegistry(), DOWNLOAD_SOURCES.mirror)

    const workDir = mkdtempSync(join(TEST_ROOT, 'install-spec-'))
    const logFile = join(workDir, 'npm-calls.jsonl')
    const fakeNpmCli = join(workDir, 'fake-npm-cli.mjs')
    writeFileSync(fakeNpmCli, `
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const cwd = process.cwd()
const npmrc = existsSync(join(cwd, '.npmrc')) ? readFileSync(join(cwd, '.npmrc'), 'utf8') : ''
const hasStale = existsSync(join(cwd, 'node_modules', 'stale-partial-dep'))
const record = {
  args: process.argv.slice(2),
  envRegistry: process.env.npm_config_registry || '',
  npmrc,
  hasStale,
}
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(record) + '\\n')

if (record.envRegistry === ${JSON.stringify(DOWNLOAD_SOURCES.mirror)}) {
  mkdirSync(join(cwd, 'node_modules', 'stale-partial-dep'), { recursive: true })
  writeFileSync(join(cwd, 'node_modules', 'stale-partial-dep', 'broken.txt'), 'partial')
  process.stderr.write('npm error code ETARGET\\n')
  process.stderr.write('npm error notarget No matching version found for @deepseek-ai/dsh-experimental-client-ui-stats@0.2.3-alpha.4.\\n')
  process.stderr.write('npm error notarget In most cases you or one of your dependencies are requesting\\n')
  process.stderr.write("npm error notarget a package version that doesn't exist.\\n")
  process.exit(1)
}

if (record.envRegistry === ${JSON.stringify(DOWNLOAD_SOURCES.official)}) {
  const binDir = join(cwd, 'node_modules', '@deepseek-ai', 'dsh', 'lib')
  mkdirSync(binDir, { recursive: true })
  writeFileSync(join(binDir, 'bin.js'), '// installed from official\\n')
  process.stdout.write('added 42 packages in 1s\\n')
  process.exit(0)
}

process.stderr.write('unexpected registry: ' + record.envRegistry + '\\n')
process.exit(2)
`)

    const installDir = join(workDir, 'v0.2.3-alpha.4')
    const logs = []
    await installSpec(installDir, '@deepseek-ai/dsh', '0.2.3-alpha.4', (line) => {
      if (line) logs.push(line)
    }, { cli: fakeNpmCli })

    const calls = readFileSync(logFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
    assert.equal(calls.length, 2, '镜像失败后应自动回退官方源重试一次')
    assert.equal(calls[0].envRegistry, DOWNLOAD_SOURCES.mirror)
    assert.match(calls[0].npmrc, /registry=https:\/\/registry\.npmmirror\.com/)
    assert.equal(calls[1].envRegistry, DOWNLOAD_SOURCES.official)
    assert.match(calls[1].npmrc, /registry=https:\/\/registry\.npmjs\.org/)
    assert.equal(calls[1].hasStale, false, '重试前必须清掉镜像源留下的半截 node_modules')
    assert.equal(existsSync(join(installDir, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')), true)
    assert.ok(logs.some((line) => line.includes('自动回退官方源') && line.includes(DOWNLOAD_SOURCES.official)), `应记录中文回退提示：${logs.join(' | ')}`)
  })
})

test('installSpec：普通权限错误不回退官方源；官方源也失败时给出清晰上下文报错', async () => {
  await withEnv({ npm_config_registry: undefined }, async () => {
    writeFileSync(join(TEST_APP, 'settings.json'), JSON.stringify({ downloadSource: 'mirror' }))
    const workDir = mkdtempSync(join(TEST_ROOT, 'install-spec-err-'))

    // 1. 权限错误不触发回退
    const permLog = join(workDir, 'perm.jsonl')
    const permCli = join(workDir, 'perm-npm.mjs')
    writeFileSync(permCli, `
import { appendFileSync } from 'node:fs'
appendFileSync(${JSON.stringify(permLog)}, JSON.stringify({ registry: process.env.npm_config_registry }) + '\\n')
process.stderr.write('npm error code EACCES\\nnpm error syscall mkdir\\n')
process.exit(1)
`)
    await assert.rejects(
      () => installSpec(join(workDir, 'perm-dir'), '@deepseek-ai/dsh', '0.2.3-alpha.4', () => {}, { cli: permCli }),
      /syscall mkdir|EACCES/,
    )
    const permCalls = readFileSync(permLog, 'utf8').trim().split('\n').filter(Boolean)
    assert.equal(permCalls.length, 1, '本地权限错误绝不回退官方源')

    // 2. 官方源也失败时带清晰上下文
    const bothLog = join(workDir, 'both.jsonl')
    const bothCli = join(workDir, 'both-npm.mjs')
    writeFileSync(bothCli, `
import { appendFileSync } from 'node:fs'
appendFileSync(${JSON.stringify(bothLog)}, JSON.stringify({ registry: process.env.npm_config_registry }) + '\\n')
process.stderr.write('npm error code ETARGET\\nnpm error notarget No matching version found for @deepseek-ai/dsh@9.9.9.\\n')
process.exit(1)
`)
    await assert.rejects(
      () => installSpec(join(workDir, 'both-dir'), '@deepseek-ai/dsh', '9.9.9', () => {}, { cli: bothCli }),
      /已自动回退官方源[\s\S]*registry\.npmjs\.org[\s\S]*No matching version found/,
    )
    const bothCalls = readFileSync(bothLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
    assert.equal(bothCalls.length, 2)
    assert.equal(bothCalls[0].registry, DOWNLOAD_SOURCES.mirror)
    assert.equal(bothCalls[1].registry, DOWNLOAD_SOURCES.official)

    // 3. 显式设置 npm_config_registry 覆写时，即使报 notarget 也不擅自切回官方源
    const overrideLog = join(workDir, 'override.jsonl')
    const overrideCli = join(workDir, 'override-npm.mjs')
    writeFileSync(overrideCli, `
import { appendFileSync } from 'node:fs'
appendFileSync(${JSON.stringify(overrideLog)}, JSON.stringify({ registry: process.env.npm_config_registry }) + '\\n')
process.stderr.write('npm error code ETARGET\\nnpm error notarget No matching version found for @deepseek-ai/dsh@0.2.3-alpha.4.\\n')
process.exit(1)
`)
    await withEnv({ npm_config_registry: DOWNLOAD_SOURCES.mirror }, async () => {
      await assert.rejects(
        () => installSpec(join(workDir, 'override-dir'), '@deepseek-ai/dsh', '0.2.3-alpha.4', () => {}, { cli: overrideCli }),
        /No matching version found/,
      )
    })
    const overrideCalls = readFileSync(overrideLog, 'utf8').trim().split('\n').filter(Boolean)
    assert.equal(overrideCalls.length, 1, '环境变量覆写 registry 时绝不擅自回退官方源')
  })
})

// ---------------------------------------------------------------- 3. createPackumentReader 镜像回退

test('createPackumentReader：镜像源 404 或缺目标版本时回退官方源并缓存；自定义源绝不回退', async () => {
  await withEnv({ npm_config_registry: undefined }, async () => {
    const calls = []
    const reader = createPackumentReader({
      registry: () => DOWNLOAD_SOURCES.mirror,
      get: async (url) => {
        calls.push(url)
        if (url.startsWith(DOWNLOAD_SOURCES.mirror)) {
          if (url.endsWith('/@deepseek-ai%2fdsh')) {
            const err = new Error(`registry 404 ${url}`)
            err.status = 404
            throw err
          }
          if (url.endsWith('/npm')) {
            return { 'dist-tags': { latest: '10.9.2' }, versions: { '10.9.2': {} } }
          }
        }
        if (url === `${DOWNLOAD_SOURCES.official}/@deepseek-ai%2fdsh`) {
          return { 'dist-tags': { alpha: '0.2.3-alpha.4' }, versions: { '0.2.3-alpha.4': {} } }
        }
        if (url === `${DOWNLOAD_SOURCES.official}/npm`) {
          return { 'dist-tags': { latest: '10.9.3' }, versions: { '10.9.2': {}, '10.9.3': {} } }
        }
        throw new Error(`unexpected url: ${url}`)
      },
    })

    // 镜像 404 -> 回退官方源并缓存
    const meta1 = await reader('@deepseek-ai/dsh')
    assert.equal(meta1['dist-tags'].alpha, '0.2.3-alpha.4')
    assert.deepEqual(calls, [
      `${DOWNLOAD_SOURCES.mirror}/@deepseek-ai%2fdsh`,
      `${DOWNLOAD_SOURCES.official}/@deepseek-ai%2fdsh`,
    ])
    // 命中缓存不再请求
    const meta2 = await reader('@deepseek-ai/dsh')
    assert.equal(meta2, meta1)
    assert.equal(calls.length, 2)

    // 镜像 200 正常命中时不额外打官方源
    const npmMirror = await reader('npm')
    assert.equal(npmMirror['dist-tags'].latest, '10.9.2')
    assert.equal(calls.length, 3)

    // 显式指定镜像里还没有的版本时，再向官方源补查
    const npmWithTarget = await reader('npm', { version: '10.9.3' })
    assert.ok(npmWithTarget.versions['10.9.3'])
    assert.equal(calls.at(-1), `${DOWNLOAD_SOURCES.official}/npm`)

    // 自定义 / mock registry 失败时绝不擅自回退官方源
    const mockCalls = []
    const customReader = createPackumentReader({
      registry: () => 'http://127.0.0.1:4873',
      get: async (url) => {
        mockCalls.push(url)
        const err = new Error(`registry 404 ${url}`)
        err.status = 404
        throw err
      },
    })
    await assert.rejects(() => customReader('@deepseek-ai/dsh'), /registry 404/)
    assert.deepEqual(mockCalls, ['http://127.0.0.1:4873/@deepseek-ai%2fdsh'])
  })
})

// ---------------------------------------------------------------- 4. 插件与环境依赖安装回退

test('plugins-packs & runtime-env：插件/环境命令镜像报 ERR_PNPM_NO_MATCHING_VERSION / notarget 时自动切官方源重试成功', async () => {
  await withEnv({ npm_config_registry: undefined }, async () => {
    const workDir = mkdtempSync(join(TEST_ROOT, 'plugins-fallback-'))
    const home = join(workDir, 'home')
    const data = join(workDir, 'data')
    const profileDir = join(home, 'profiles', 'web')
    mkdirSync(profileDir, { recursive: true })
    writeFileSync(join(profileDir, 'package.json'), JSON.stringify({ dependencies: {}, dsh: { profile: { bundles: [] } } }))
    const fakeBin = join(workDir, 'bin.js')
    writeFileSync(fakeBin, '// fake bin\n')

    // 验证 runtime-env 的 dshEnv 支持 options.registry 单次覆盖
    const runtimeSvc = createRuntimeEnvService({
      root: workDir,
      appDir: TEST_APP,
      homeDir: () => home,
      getDataDir: () => data,
      binPath: () => fakeBin,
      loadSettingsSync: () => ({ pluginMarketSources: [] }),
      currentRegistry: () => DOWNLOAD_SOURCES.mirror,
      proxyEnv: () => ({}),
    })
    assert.equal(runtimeSvc.dshEnv('0.2.3-alpha.4').npm_config_registry, DOWNLOAD_SOURCES.mirror)
    assert.equal(
      runtimeSvc.dshEnv('0.2.3-alpha.4', { registry: DOWNLOAD_SOURCES.official }).npm_config_registry,
      DOWNLOAD_SOURCES.official,
    )

    const spawnCalls = []
    const logs = []
    const svc = createPluginsPacksService({
      root: workDir,
      getDataDir: () => data,
      homeDir: () => home,
      defaultHome: () => home,
      profileDirOf: (p) => join(home, 'profiles', p),
      listProfiles: () => ['web'],
      packDataDir: () => join(data, 'packs'),
      loadSettingsSync: () => ({ launchPresets: [] }),
      loadConfig: async () => ({ versions: ['0.2.3-alpha.4'] }),
      saveConfig: async () => {},
      listedVersions: () => ['0.2.3-alpha.4'],
      resolvePresetVersion: () => '0.2.3-alpha.4',
      liveInstanceList: () => [],
      profileDependencies: () => ({}),
      ensureProfileNpmrc: async () => {},
      ensureProfileAlias: (p) => p,
      preferredPnpmDir: async () => '',
      binPath: () => fakeBin,
      versionDir: (v) => join(data, 'versions', v),
      dshEnv: (ver, opts) => runtimeSvc.dshEnv(ver, opts),
      currentRegistry: () => DOWNLOAD_SOURCES.mirror,
      pushLog: (line) => logs.push(line),
      safeVersion: (v) => v,
      safeSpec: (s) => s,
      pruneVersions: async () => {},
      spawnDsh: (ver, args, _profile, options = {}) => {
        const env = { ...runtimeSvc.dshEnv(ver, options), ...(options.env || {}) }
        spawnCalls.push({ args, registry: env.npm_config_registry })
        // 权限错误不应触发重试（必须在通用 add 分支之前判断）
        if (args.includes('perm-fail')) {
          return makeFakeChild({
            stderr: 'Error: EACCES: permission denied\n',
            code: 1,
          })
        }
        // remove 命令不该触发镜像回退
        if (args.includes('remove')) {
          return makeFakeChild({
            stderr: 'ERR_PNPM_FETCH_404 unexpected\n',
            code: 1,
          })
        }
        // 模拟真实 peer 失败在镜像上报 ERR_PNPM_NO_MATCHING_VERSION、官方源超时，但关掉 auto-install-peers 后镜像直接成功
        if (args.includes('peer-only@1.0.0')) {
          if (args.includes('--config.auto-install-peers=false')) {
            return makeFakeChild({ stdout: 'Done in 0.2s\n', code: 0 })
          }
          if (env.npm_config_registry === DOWNLOAD_SOURCES.mirror) {
            return makeFakeChild({
              stderr: 'ERR_PNPM_NO_MATCHING_VERSION  No matching version found for @deepseek-ai/peer@^0.2.0\n',
              code: 1,
            })
          }
          return makeFakeChild({
            stderr: 'Error: connect ETIMEDOUT registry.npmjs.org:443\n',
            code: 1,
          })
        }
        // 首次 add 在镜像上报 ERR_PNPM_NO_MATCHING_VERSION；官方源成功
        if (args.includes('add') && env.npm_config_registry === DOWNLOAD_SOURCES.mirror) {
          return makeFakeChild({
            stderr: 'ERR_PNPM_NO_MATCHING_VERSION  No matching version found for dsh-x-fresh@1.0.0\n',
            code: 1,
          })
        }
        // 首次 install 在镜像上报 notarget；官方源成功
        if (args.includes('install') && env.npm_config_registry === DOWNLOAD_SOURCES.mirror) {
          return makeFakeChild({
            stderr: 'npm error notarget No matching version found for @deepseek-ai/dsh-experimental-client-ui-stats@0.2.3-alpha.4.\n',
            code: 1,
          })
        }
        return makeFakeChild({ stdout: 'Done in 0.5s\n', code: 0 })
      },
    })

    // 1. addPlugin：ERR_PNPM_NO_MATCHING_VERSION 自动切官方源成功
    await svc.addPlugin('0.2.3-alpha.4', 'dsh-x-fresh@1.0.0', { profile: 'web' })
    assert.equal(spawnCalls.length, 2)
    assert.equal(spawnCalls[0].registry, DOWNLOAD_SOURCES.mirror)
    assert.equal(spawnCalls[1].registry, DOWNLOAD_SOURCES.official)
    assert.ok(logs.some((line) => line.includes('自动回退官方源') && line.includes(DOWNLOAD_SOURCES.official)))

    // 2. runProfileInstall：notarget 自动切官方源成功
    const beforeInstall = spawnCalls.length
    await svc.runProfileInstall('0.2.3-alpha.4', { profile: 'web' })
    const installCalls = spawnCalls.slice(beforeInstall)
    assert.equal(installCalls.length, 2)
    assert.equal(installCalls[0].registry, DOWNLOAD_SOURCES.mirror)
    assert.equal(installCalls[1].registry, DOWNLOAD_SOURCES.official)

    // 3. 非镜像未同步错误（EACCES）不回退官方源
    const beforePerm = spawnCalls.length
    await assert.rejects(
      () => svc.runPluginCommand('0.2.3-alpha.4', ['add', 'perm-fail'], 'dsh plugin add perm-fail', { profile: 'web' }),
      /EACCES/,
    )
    assert.equal(spawnCalls.length - beforePerm, 1, '非镜像未同步错误不应回退官方源')

    // 4. remove 命令不触发镜像回退
    const beforeRemove = spawnCalls.length
    await assert.rejects(
      () => svc.runPluginCommand('0.2.3-alpha.4', ['remove', 'demo'], 'dsh plugin remove demo', { profile: 'web' }),
      /ERR_PNPM_FETCH_404/,
    )
    assert.equal(spawnCalls.length - beforeRemove, 1, '卸载命令不应回退官方源')

    // 5. 真正由 peer 导致的失败：即使官方源超时，addPlugin 仍保留首次 peer 线索并改用 auto-install-peers=false 重试成功
    const beforePeer = spawnCalls.length
    await svc.addPlugin('0.2.3-alpha.4', 'peer-only@1.0.0', { profile: 'web' })
    const peerCalls = spawnCalls.slice(beforePeer)
    assert.equal(peerCalls.length, 3)
    assert.equal(peerCalls[0].registry, DOWNLOAD_SOURCES.mirror)
    assert.equal(peerCalls[1].registry, DOWNLOAD_SOURCES.official)
    assert.ok(peerCalls[2].args.includes('--config.auto-install-peers=false'))
  })
})

test('resolveGithubPluginSpec（lookupPublishedNpmVersion）：未指定 registryBaseUrl 且镜像 404 时回退官方源查询', async () => {
  await withEnv({ npm_config_registry: undefined }, async () => {
    writeFileSync(join(TEST_APP, 'settings.json'), JSON.stringify({ downloadSource: 'mirror' }))
    const hits = []
    const fetcher = async (url) => {
      hits.push(url)
      if (url === 'https://raw.example.test/octo/fresh-plugin/main/package.json') {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          text: async () => JSON.stringify({ name: 'dsh-x-fresh-gh', version: '0.2.0' }),
        }
      }
      if (url === `${DOWNLOAD_SOURCES.mirror}/dsh-x-fresh-gh`) {
        return { ok: false, status: 404, headers: new Headers(), json: async () => ({ error: 'Not found' }) }
      }
      if (url === `${DOWNLOAD_SOURCES.official}/dsh-x-fresh-gh`) {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({ 'dist-tags': { latest: '0.2.1' }, versions: { '0.2.1': {} } }),
        }
      }
      return { ok: false, status: 404, headers: new Headers(), text: async () => '' }
    }

    const resolved = await resolveGithubPluginSpec('https://github.com/octo/fresh-plugin', {
      fetcher,
      rawBaseUrl: 'https://raw.example.test',
      apiBaseUrl: 'https://api.example.test',
    })
    assert.equal(resolved.source, 'npm')
    assert.equal(resolved.version, '0.2.1')
    assert.ok(hits.includes(`${DOWNLOAD_SOURCES.mirror}/dsh-x-fresh-gh`))
    assert.ok(hits.includes(`${DOWNLOAD_SOURCES.official}/dsh-x-fresh-gh`))

    // 显式传 registryBaseUrl 时绝不回退官方源
    const explicitHits = []
    const resolvedExplicit = await resolveGithubPluginSpec('https://github.com/octo/fresh-plugin', {
      fetcher: async (url) => {
        explicitHits.push(url)
        if (url === 'https://raw.example.test/octo/fresh-plugin/main/package.json') {
          return {
            ok: true,
            status: 200,
            headers: new Headers(),
            text: async () => JSON.stringify({ name: 'dsh-x-fresh-gh', version: '0.2.0' }),
          }
        }
        return { ok: false, status: 404, headers: new Headers(), text: async () => '' }
      },
      rawBaseUrl: 'https://raw.example.test',
      apiBaseUrl: 'https://api.example.test',
      registryBaseUrl: 'http://127.0.0.1:4873',
    })
    assert.equal(resolvedExplicit.source, 'github')
    assert.deepEqual(
      explicitHits.filter((u) => u.includes('dsh-x-fresh-gh')),
      ['http://127.0.0.1:4873/dsh-x-fresh-gh'],
    )
  })
})

// ---------------------------------------------------------------- 5. core-npm + self-update + ssh-core 回退与 sha512 校验

test('core-npm：coreRegistries / coreTarballUrl / fetchCoreMetadata / checkCoreUpdate(Any) 镜像 404 自动回退官方源', async () => {
  await withEnv({ DSH_CORE_REGISTRY: undefined }, async () => {
    assert.deepEqual(coreRegistries('mirror'), [CORE_REGISTRIES.mirror, CORE_REGISTRIES.official])
    assert.deepEqual(coreRegistries('official'), [CORE_REGISTRIES.official])
    assert.deepEqual(coreRegistries('direct'), [CORE_REGISTRIES.official])
    assert.equal(
      coreTarballUrl('https://registry.npmjs.org/', 'dsh-x-core', '0.5.0'),
      'https://registry.npmjs.org/dsh-x-core/-/dsh-x-core-0.5.0.tgz',
    )
    assert.equal(
      coreTarballUrl('https://registry.npmjs.org', '@scope/dsh-x-core', '0.5.0'),
      'https://registry.npmjs.org/@scope/dsh-x-core/-/dsh-x-core-0.5.0.tgz',
    )

    const officialMeta = {
      'dist-tags': { latest: '0.5.0', alpha: '0.6.0-alpha.1' },
      versions: {
        '0.5.0': {
          version: '0.5.0',
          dist: { tarball: coreTarballUrl(CORE_REGISTRIES.official, CORE_PACKAGE, '0.5.0'), integrity: 'sha512-abc' },
          dshX: { electron: '44.7.0' },
        },
        '0.6.0-alpha.1': {
          version: '0.6.0-alpha.1',
          dist: { tarball: coreTarballUrl(CORE_REGISTRIES.official, CORE_PACKAGE, '0.6.0-alpha.1'), integrity: 'sha512-def' },
          dshX: { electron: '44.7.0' },
        },
      },
    }

    const hits = []
    const fetchImpl = async (url) => {
      hits.push(url)
      if (url.startsWith(CORE_REGISTRIES.mirror)) {
        return { ok: false, status: 404, json: async () => ({}) }
      }
      if (url.startsWith(CORE_REGISTRIES.official)) {
        return { ok: true, status: 200, json: async () => officialMeta }
      }
      throw new Error(`unexpected url: ${url}`)
    }

    // 1. fetchCoreMetadata({ source: 'mirror' }) 镜像 404 自动回退官方源
    const meta = await fetchCoreMetadata({ source: 'mirror', fetchImpl })
    assert.equal(meta['dist-tags'].latest, '0.5.0')
    assert.deepEqual(hits, [
      `${CORE_REGISTRIES.mirror}/${CORE_PACKAGE}`,
      `${CORE_REGISTRIES.official}/${CORE_PACKAGE}`,
    ])

    // 2. 显式只传 registry 时不回退官方源（兼容单测）
    const explicitHits = []
    await assert.rejects(
      () => fetchCoreMetadata({
        registry: 'http://127.0.0.1:4873',
        fetchImpl: async (url) => { explicitHits.push(url); return { ok: false, status: 404 } },
      }),
      /HTTP 404/,
    )
    assert.deepEqual(explicitHits, [`http://127.0.0.1:4873/${CORE_PACKAGE}`])

    // 3. checkCoreUpdate 与 checkCoreUpdateAny 镜像 404 自动回退并记录命中 registry
    const upd = await checkCoreUpdate({ current: '0.4.0', source: 'mirror', electron: '44.7.0', fetchImpl })
    assert.equal(upd.available, true)
    assert.equal(upd.latest, '0.5.0')
    assert.equal(upd.release.registry, CORE_REGISTRIES.official)

    const updAny = await checkCoreUpdateAny({ current: '0.5.0', source: 'mirror', channels: ['official', 'alpha'], fetchImpl })
    assert.equal(updAny.available, true)
    assert.equal(updAny.latest, '0.6.0-alpha.1')
    assert.equal(updAny.release.registry, CORE_REGISTRIES.official)
  })

  // DSH_CORE_REGISTRY 显式覆写时只返回 [override]，且禁用 fallbackCoreTarballUrl
  await withEnv({ DSH_CORE_REGISTRY: 'http://127.0.0.1:5999/' }, () => {
    assert.deepEqual(coreRegistries('mirror'), ['http://127.0.0.1:5999'])
    assert.equal(
      fallbackCoreTarballUrl(`${CORE_REGISTRIES.mirror}/${CORE_PACKAGE}/-/${CORE_PACKAGE}-0.5.0.tgz`, '0.5.0', { source: 'mirror' }),
      '',
    )
  })
})

test('self-update 与 ssh-core：镜像 tarball 404 自动回退官方源下载并严格校验 sha512', {
  skip: spawnSync(tarCommand(), ['--version']).error ? '没有 tar' : false,
}, async () => {
  await withEnv({ DSH_CORE_REGISTRY: undefined, DSH_CORE_TARBALL: undefined }, async () => {
    const workDir = mkdtempSync(join(TEST_ROOT, 'core-tarball-fallback-'))
    const { buf, sha512, shasum } = makeCoreTgzBuffer(workDir, '0.9.1')
    const mirrorTarball = coreTarballUrl(CORE_REGISTRIES.mirror, CORE_PACKAGE, '0.9.1')
    const officialTarball = coreTarballUrl(CORE_REGISTRIES.official, CORE_PACKAGE, '0.9.1')

    const downloadedUrls = []
    const fakeCoreFetch = async (url) => {
      downloadedUrls.push(url)
      if (url === mirrorTarball) {
        return { ok: false, status: 404, headers: new Headers(), body: Readable.from([]) }
      }
      if (url === officialTarball) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-length': String(buf.length) }),
          body: Readable.from([buf]),
        }
      }
      throw new Error(`unexpected url: ${url}`)
    }

    const logs = []
    const svc = createSelfUpdateService({
      root: workDir,
      appDir: join(workDir, 'app'),
      appVersion: '0.9.0',
      shellVersion: '0.9.0',
      packaged: true,
      isWindows: true,
      isMac: false,
      isLinux: false,
      electronVersion: '44.7.0',
      isSplitCore: () => true,
      getUpdateSource: () => 'mirror',
      pushLog: (line) => logs.push(line),
      checkCoreUpdate: async () => ({
        available: true,
        latest: '0.9.1',
        release: {
          version: '0.9.1',
          electron: '44.7.0',
          tarball: mirrorTarball,
          integrity: sha512,
          shasum,
          registry: CORE_REGISTRIES.mirror,
        },
      }),
      downloadCoreTarball: (url, dest, opts) => downloadCoreTarball(url, dest, { ...opts, fetchImpl: fakeCoreFetch }),
      extractCoreTarball,
    })

    const res = await svc.downloadAppUpdate()
    assert.equal(res.ok, true)
    assert.equal(res.version, '0.9.1')
    assert.deepEqual(downloadedUrls, [mirrorTarball, officialTarball])
    assert.ok(logs.some((line) => line.includes('自动回退官方源')))
    assert.equal(svc.statusSummary().appStaged, '0.9.1')

    // 若官方源返回被篡改的 tarball，仍必须触发 sha512 校验失败
    const badSvc = createSelfUpdateService({
      root: workDir,
      appDir: join(workDir, 'app-bad'),
      appVersion: '0.9.0',
      shellVersion: '0.9.0',
      packaged: true,
      isWindows: true,
      isMac: false,
      isLinux: false,
      electronVersion: '44.7.0',
      isSplitCore: () => true,
      getUpdateSource: () => 'mirror',
      checkCoreUpdate: async () => ({
        available: true,
        latest: '0.9.1',
        release: {
          version: '0.9.1',
          electron: '44.7.0',
          tarball: mirrorTarball,
          integrity: sha512,
          shasum,
          registry: CORE_REGISTRIES.mirror,
        },
      }),
      downloadCoreTarball: (url, dest, opts) => downloadCoreTarball(url, dest, {
        ...opts,
        fetchImpl: async (targetUrl) => {
          if (targetUrl === mirrorTarball) return { ok: false, status: 404, headers: new Headers(), body: Readable.from([]) }
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-length': '10' }),
            body: Readable.from([Buffer.from('0123456789')]),
          }
        },
      }),
      extractCoreTarball,
    })
    await assert.rejects(() => badSvc.downloadAppUpdate(), /sha512 校验失败/)

    // ssh-core 的 resolveLocalCoreTarball：source='mirror' 生效，且镜像缺版本 / tarball 404 均回退官方源并校验 sha512
    const sshCache = join(workDir, 'ssh-cache')
    mkdirSync(sshCache, { recursive: true })
    const sshHits = []
    const sshFile = await resolveLocalCoreTarball('0.9.1', {
      cacheDir: sshCache,
      source: 'mirror',
      fetchImpl: async (url) => {
        sshHits.push(url)
        // 模拟镜像元数据 200 返回旧版本（缺 0.9.1），应自动补查官方源元数据
        if (url === `${CORE_REGISTRIES.mirror}/${CORE_PACKAGE}`) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ versions: { '0.9.0': { dist: { tarball: coreTarballUrl(CORE_REGISTRIES.mirror, CORE_PACKAGE, '0.9.0') } } } }),
          }
        }
        // 官方源元数据返回镜像 tarball 地址以同时覆盖 tarball 404 回退分支
        if (url === `${CORE_REGISTRIES.official}/${CORE_PACKAGE}`) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ versions: { '0.9.1': { dist: { tarball: mirrorTarball, integrity: sha512, shasum } } } }),
          }
        }
        if (url === mirrorTarball) {
          return { ok: false, status: 404, headers: new Headers(), body: Readable.from([]) }
        }
        if (url === officialTarball) {
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-length': String(buf.length) }),
            body: Readable.from([buf]),
          }
        }
        throw new Error(`unexpected ssh url: ${url}`)
      },
    })
    assert.equal(existsSync(sshFile), true)
    assert.deepEqual(readFileSync(sshFile), buf)
    assert.deepEqual(sshHits, [
      `${CORE_REGISTRIES.mirror}/${CORE_PACKAGE}`,
      `${CORE_REGISTRIES.official}/${CORE_PACKAGE}`,
      mirrorTarball,
      officialTarball,
    ])
  })
})

// ---------------------------------------------------------------- 6. 镜像卡死看门狗、超时环境变量与回源断连回退

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code !== 'ESRCH'
  }
}

test('isMirrorStallOrNetworkFallbackError：精准识别卡死、超时与镜像回源断连/5xx，不误判本地/兼容拒绝', () => {
  const positiveSamples = [
    Object.assign(new Error('npm stalled'), { code: 'ENPMSTALL', stalled: true }),
    Object.assign(new Error('stalled without code'), { stalled: true }),
    Object.assign(new Error('connect timeout'), { code: 'ETIMEDOUT' }),
    Object.assign(new Error('socket timeout'), { code: 'ESOCKETTIMEDOUT' }),
    Object.assign(new Error('bad gateway'), { status: 502 }),
    Object.assign(new Error('service unavailable'), { status: 503 }),
    Object.assign(new Error('gateway timeout'), { status: 504 }),
    'npm error code ETIMEDOUT\nnpm error network request failed',
    'npm error network timeout at: https://registry.npmmirror.com/@deepseek-ai/dsh',
    'npm http fetch GET 502 https://registry.npmmirror.com/@deepseek-ai%2fdsh-cua-animations',
    'npm error 503 Service Unavailable - GET https://r.cnpmjs.org/@deepseek-ai/dsh-cua-animations',
    'npm error 504 Gateway Timeout - GET https://registry.npmmirror.com/foo',
    'npm error network request to https://r.cnpmjs.org/@deepseek-ai/dsh-cua-animations failed, reason: read ECONNRESET',
    Object.assign(new Error('npm 退出码 1'), {
      tail: [
        'npm http fetch GET 302 https://r.cnpmjs.org/@deepseek-ai/dsh-cua-animations 58120ms',
        'npm error code ECONNRESET',
      ],
    }),
  ]
  for (const sample of positiveSamples) {
    assert.equal(isMirrorStallOrNetworkFallbackError(sample), true, `应识别为镜像卡死/回源故障：${String(sample?.message || sample)}`)
  }

  const negativeSamples = [
    '',
    null,
    undefined,
    'EACCES: permission denied, mkdir /opt/dsh',
    'EPERM: operation not permitted, unlink node_modules',
    'ENOSPC: no space left on device',
    'ERR_PNPM_UNEXPECTED_STORE: Unexpected store location',
    'Plugin foo is incompatible with dsh 0.3.0-alpha.1',
    'installation rejected: peer dependency mismatch',
    'foo 与当前使用的 DSH 0.3.0-alpha.1 不兼容。',
    'connect ECONNREFUSED 127.0.0.1:7890',
    'getaddrinfo ENOTFOUND example.invalid',
    'ECONNRESET',
    'npm 退出码 1',
  ]
  for (const sample of negativeSamples) {
    assert.equal(isMirrorStallOrNetworkFallbackError(sample), false, `不应误判为镜像卡死/回源故障：${String(sample)}`)
  }
})

test('installSpec：镜像源子进程无输出卡死时看门狗强杀并清理半截目录，无缝回退官方源安装成功', async () => {
  await withEnv({
    npm_config_registry: undefined,
    npm_config_fetch_timeout: undefined,
    npm_config_fetch_retries: undefined,
    npm_config_fetch_retry_mintimeout: undefined,
    npm_config_fetch_retry_maxtimeout: undefined,
    DSH_NPM_IDLE_TIMEOUT_MS: undefined,
  }, async () => {
    writeFileSync(join(TEST_APP, 'settings.json'), JSON.stringify({ downloadSource: 'mirror' }))
    const workDir = mkdtempSync(join(TEST_ROOT, 'install-stall-'))
    const logFile = join(workDir, 'calls.jsonl')
    const fakeNpmCli = join(workDir, 'stalling-npm-cli.mjs')
    writeFileSync(fakeNpmCli, `
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const cwd = process.cwd()
const npmrc = existsSync(join(cwd, '.npmrc')) ? readFileSync(join(cwd, '.npmrc'), 'utf8') : ''
const record = {
  pid: process.pid,
  envRegistry: process.env.npm_config_registry || '',
  fetchTimeout: process.env.npm_config_fetch_timeout || '',
  fetchRetries: process.env.npm_config_fetch_retries || '',
  retryMin: process.env.npm_config_fetch_retry_mintimeout || '',
  retryMax: process.env.npm_config_fetch_retry_maxtimeout || '',
  hasStale: existsSync(join(cwd, 'node_modules', 'stale-hung-dep')),
  npmrc,
}
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(record) + '\\n')

if (record.envRegistry === ${JSON.stringify(DOWNLOAD_SOURCES.mirror)}) {
  mkdirSync(join(cwd, 'node_modules', 'stale-hung-dep'), { recursive: true })
  writeFileSync(join(cwd, 'node_modules', 'stale-hung-dep', 'partial.txt'), 'hanging')
  process.stderr.write('npm http fetch GET 200 https://registry.npmmirror.com/@deepseek-ai%2fdsh 120ms\\n')
  // 模拟半开 TCP 连接无限挂死，无任何后续输出
  setInterval(() => {}, 60_000)
} else if (record.envRegistry === ${JSON.stringify(DOWNLOAD_SOURCES.official)}) {
  const binDir = join(cwd, 'node_modules', '@deepseek-ai', 'dsh', 'lib')
  mkdirSync(binDir, { recursive: true })
  writeFileSync(join(binDir, 'bin.js'), '// installed after stall fallback\\n')
  process.stdout.write('added 88 packages in 1s\\n')
  process.exit(0)
} else {
  process.stderr.write('unexpected registry: ' + record.envRegistry + '\\n')
  process.exit(2)
}
`)

    const installDir = join(workDir, 'v0.3.0-alpha.1')
    const logs = []
    await installSpec(installDir, '@deepseek-ai/dsh', '0.3.0-alpha.1', (line) => {
      if (line) logs.push(line)
    }, { cli: fakeNpmCli, idleTimeoutMs: 350, fallbackIdleTimeoutMs: 5000 })

    const calls = readFileSync(logFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
    assert.equal(calls.length, 2, '卡死中止后应自动回退官方源重试一次')
    assert.equal(calls[0].envRegistry, DOWNLOAD_SOURCES.mirror)
    assert.equal(calls[0].fetchTimeout, '20000', '镜像主尝试应收紧 fetch-timeout 为 20000ms')
    assert.equal(calls[0].fetchRetries, '1', '镜像主尝试应收紧 fetch-retries 为 1')
    assert.equal(calls[0].retryMin, '2000')
    assert.equal(calls[0].retryMax, '10000')
    assert.equal(isPidAlive(calls[0].pid), false, '卡死的镜像 npm 子进程必须已被彻底清理，不得残留僵尸进程')

    assert.equal(calls[1].envRegistry, DOWNLOAD_SOURCES.official)
    assert.equal(calls[1].fetchTimeout, '30000', '官方源重试恢复默认 fetch-timeout 30000ms')
    assert.equal(calls[1].fetchRetries, '2', '官方源重试恢复默认 fetch-retries 2')
    assert.equal(calls[1].hasStale, false, '回退前应清理半截 node_modules')
    assert.match(calls[1].npmrc, /registry=https:\/\/registry\.npmjs\.org/)
    assert.equal(existsSync(join(installDir, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')), true)
    assert.ok(logs.some((line) => line.includes('响应超时或下载卡顿') && line.includes(DOWNLOAD_SOURCES.official)), `日志应明确区分卡顿回退：${logs.join(' | ')}`)
  })
})

test('installSpec：r.cnpmjs.org 连续断连快速中止回退；自定义/覆写源卡死绝不误回退公网且保留外部超时覆盖', async () => {
  const workDir = mkdtempSync(join(TEST_ROOT, 'install-reset-and-custom-'))

  // 1. 镜像回源 r.cnpmjs.org 持续输出重试/ECONNRESET 时快速中止并回退官方源
  await withEnv({
    npm_config_registry: undefined,
    npm_config_fetch_timeout: '42000',
    npm_config_fetch_retries: '4',
    DSH_NPM_IDLE_TIMEOUT_MS: undefined,
  }, async () => {
    writeFileSync(join(TEST_APP, 'settings.json'), JSON.stringify({ downloadSource: 'mirror' }))
    const resetLog = join(workDir, 'reset-calls.jsonl')
    const resetCli = join(workDir, 'reset-npm.mjs')
    writeFileSync(resetCli, `
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const rec = {
  pid: process.pid,
  registry: process.env.npm_config_registry || '',
  fetchTimeout: process.env.npm_config_fetch_timeout || '',
  fetchRetries: process.env.npm_config_fetch_retries || '',
}
appendFileSync(${JSON.stringify(resetLog)}, JSON.stringify(rec) + '\\n')

if (rec.registry === ${JSON.stringify(DOWNLOAD_SOURCES.mirror)}) {
  let count = 0
  const t = setInterval(() => {
    count += 1
    process.stderr.write('npm http fetch GET https://r.cnpmjs.org/@deepseek-ai/dsh-cua-animations attempt #' + count + ' failed (ECONNRESET), will retry\\n')
  }, 40)
  t.ref()
} else {
  mkdirSync(join(process.cwd(), 'node_modules', '@deepseek-ai', 'dsh'), { recursive: true })
  writeFileSync(join(process.cwd(), 'node_modules', '@deepseek-ai', 'dsh', 'ok.txt'), 'ok')
  process.exit(0)
}
`)
    await installSpec(join(workDir, 'reset-dir'), '@deepseek-ai/dsh', '0.3.0-alpha.1', () => {}, {
      cli: resetCli,
      idleTimeoutMs: 5000,
    })
    const calls = readFileSync(resetLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    assert.equal(calls.length, 2, 'r.cnpmjs.org 连续断连应提前中止并自动回退官方源')
    assert.equal(calls[0].fetchTimeout, '42000', '外部 process.env.npm_config_fetch_timeout 应被保留')
    assert.equal(calls[0].fetchRetries, '4', '外部 process.env.npm_config_fetch_retries 应被保留')
    assert.equal(isPidAlive(calls[0].pid), false, '中止后的镜像进程不得残留')
    assert.equal(calls[1].registry, DOWNLOAD_SOURCES.official)
  })

  // 2. 自定义 / 环境变量覆写 registry 卡死时抛出 ENPMSTALL 且绝不擅自回退公网官方源
  const customLog = join(workDir, 'custom-calls.jsonl')
  const customCli = join(workDir, 'custom-stall.mjs')
  writeFileSync(customCli, `
import { appendFileSync } from 'node:fs'
appendFileSync(${JSON.stringify(customLog)}, JSON.stringify({ pid: process.pid, registry: process.env.npm_config_registry }) + '\\n')
setInterval(() => {}, 60_000)
`)
  await withEnv({
    npm_config_registry: 'http://127.0.0.1:4873',
    DSH_NPM_IDLE_TIMEOUT_MS: '250',
  }, async () => {
    let caught = null
    try {
      await installSpec(join(workDir, 'custom-dir'), '@deepseek-ai/dsh', '0.3.0-alpha.1', () => {}, { cli: customCli })
    } catch (error) {
      caught = error
    }
    assert.ok(caught, '自定义源卡死必须以超时错误拒绝')
    assert.equal(caught.code, 'ENPMSTALL')
    assert.equal(caught.stalled, true)
    assert.match(caught.message, /无任何输出/)
    const calls = readFileSync(customLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    assert.equal(calls.length, 1, '自定义 / 覆写 registry 卡死时绝不能回退公网官方源')
    assert.equal(calls[0].registry, 'http://127.0.0.1:4873')
    assert.equal(isPidAlive(calls[0].pid), false, '自定义源卡死子进程也必须被彻底清理')
  })

  // 3. 通过 options.env.npm_config_registry 显式传入自定义源时同样绝不回退公网官方源
  const optOverrideLog = join(workDir, 'opt-override.jsonl')
  const optOverrideCli = join(workDir, 'opt-override-stall.mjs')
  writeFileSync(optOverrideCli, `
import { appendFileSync } from 'node:fs'
appendFileSync(${JSON.stringify(optOverrideLog)}, JSON.stringify({ pid: process.pid, registry: process.env.npm_config_registry }) + '\\n')
setInterval(() => {}, 60_000)
`)
  await withEnv({ npm_config_registry: undefined, DSH_NPM_IDLE_TIMEOUT_MS: undefined }, async () => {
    writeFileSync(join(TEST_APP, 'settings.json'), JSON.stringify({ downloadSource: 'mirror' }))
    await assert.rejects(
      () => installSpec(join(workDir, 'opt-override-dir'), '@deepseek-ai/dsh', '0.3.0-alpha.1', () => {}, {
        cli: optOverrideCli,
        idleTimeoutMs: 250,
        env: { npm_config_registry: 'http://127.0.0.1:4874' },
      }),
      (err) => err?.code === 'ENPMSTALL' && err?.stalled === true,
    )
    const calls = readFileSync(optOverrideLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    assert.equal(calls.length, 1, 'options.env 覆写 registry 时绝不能回退公网官方源')
    assert.equal(calls[0].registry, 'http://127.0.0.1:4874')
    assert.equal(isPidAlive(calls[0].pid), false)
  })
})

test('plugins-packs：插件安装遇到镜像源 ETIMEDOUT 时也自动回退官方源重试成功', async () => {
  await withEnv({ npm_config_registry: undefined }, async () => {
    const workDir = mkdtempSync(join(TEST_ROOT, 'plugins-timeout-fallback-'))
    const home = join(workDir, 'home')
    const data = join(workDir, 'data')
    const profileDir = join(home, 'profiles', 'web')
    mkdirSync(profileDir, { recursive: true })
    writeFileSync(join(profileDir, 'package.json'), JSON.stringify({ dependencies: {}, dsh: { profile: { bundles: [] } } }))
    const fakeBin = join(workDir, 'bin.js')
    writeFileSync(fakeBin, '// fake bin\n')

    const runtimeSvc = createRuntimeEnvService({
      root: workDir,
      appDir: TEST_APP,
      homeDir: () => home,
      getDataDir: () => data,
      binPath: () => fakeBin,
      loadSettingsSync: () => ({ pluginMarketSources: [] }),
      currentRegistry: () => DOWNLOAD_SOURCES.mirror,
      proxyEnv: () => ({}),
    })

    const spawnCalls = []
    const logs = []
    const svc = createPluginsPacksService({
      root: workDir,
      getDataDir: () => data,
      homeDir: () => home,
      defaultHome: () => home,
      profileDirOf: (p) => join(home, 'profiles', p),
      listProfiles: () => ['web'],
      packDataDir: () => join(data, 'packs'),
      loadSettingsSync: () => ({ launchPresets: [] }),
      loadConfig: async () => ({ versions: ['0.3.0-alpha.1'] }),
      saveConfig: async () => {},
      listedVersions: () => ['0.3.0-alpha.1'],
      resolvePresetVersion: () => '0.3.0-alpha.1',
      liveInstanceList: () => [],
      profileDependencies: () => ({}),
      ensureProfileNpmrc: async () => {},
      ensureProfileAlias: (p) => p,
      preferredPnpmDir: async () => '',
      binPath: () => fakeBin,
      versionDir: (v) => join(data, 'versions', v),
      dshEnv: (ver, opts) => runtimeSvc.dshEnv(ver, opts),
      currentRegistry: () => DOWNLOAD_SOURCES.mirror,
      pushLog: (line) => logs.push(line),
      safeVersion: (v) => v,
      safeSpec: (s) => s,
      pruneVersions: async () => {},
      spawnDsh: (ver, args, _profile, options = {}) => {
        const env = { ...runtimeSvc.dshEnv(ver, options), ...(options.env || {}) }
        spawnCalls.push({ args, registry: env.npm_config_registry, fetchTimeout: env.npm_config_fetch_timeout })
        if (env.npm_config_registry === DOWNLOAD_SOURCES.mirror) {
          return makeFakeChild({
            stderr: 'ERR_PNPM_META_FETCH_FAIL  GET https://registry.npmmirror.com/demo-pkg: ETIMEDOUT\n',
            code: 1,
          })
        }
        return makeFakeChild({ stdout: 'Done in 0.4s\n', code: 0 })
      },
    })

    await svc.addPlugin('0.3.0-alpha.1', 'demo-pkg@1.0.0', { profile: 'web' })
    assert.equal(spawnCalls.length, 2)
    assert.equal(spawnCalls[0].registry, DOWNLOAD_SOURCES.mirror)
    assert.equal(spawnCalls[0].fetchTimeout, '20000')
    assert.equal(spawnCalls[1].registry, DOWNLOAD_SOURCES.official)
    assert.equal(spawnCalls[1].fetchTimeout, '30000')
    assert.ok(logs.some((line) => line.includes('响应超时或连接卡顿') && line.includes(DOWNLOAD_SOURCES.official)))
  })
})
