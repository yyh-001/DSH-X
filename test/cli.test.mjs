/**
 * `dshx` AI 原生控制面 CLI 全链路回归测试：
 * 1. ManagerAuth Bearer 令牌鉴权（正确通过、错误/空值拒绝、不破坏 cookie）；
 * 2. 紧凑单行 JSON 契约、零 ANSI 输出、自发现 schema 与语义化退出码；
 * 3. 深度脱敏（密钥/密码/Authorization/Cookie/token）；
 * 4. 无头自动拉起（DSH_NO_OPEN=1）、--no-auto-start 退出码 3 与 daemon 启停；
 * 5. 实例/启动项/MCP/技能/数据目录/设置/移动端/备份/日志/诊断/api 逃生舱端到端操作；
 * 6. 开箱即用 dshx shim 注入（含 ELECTRON_RUN_AS_NODE=1）与扁平化打包布局可运行性。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { copyAppFiles } from '../scripts/pack-common.mjs'
import { parseArgv } from '../src/cli/args.js'
import { runInstance } from '../src/cli/commands/instance.js'
import { EXIT_CODES } from '../src/cli/errors.js'
import { redactText, redactValue } from '../src/cli/redact.js'
import { ManagerAuth } from '../src/manager-auth.js'
import { createRuntimeEnvService } from '../src/services/runtime-env.js'
import { isolateUserHome } from './isolated-home.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const CLI_PATH = join(ROOT, 'src', 'cli.js')
const ANSI_RE = /\x1b\[[0-9;]*m/

async function freePort() {
  const probe = createServer()
  await new Promise((resolve, reject) => probe.on('error', reject).listen(0, '127.0.0.1', resolve))
  const port = probe.address().port
  await new Promise((resolve) => probe.close(resolve))
  return port
}

function runDshx(args, env = {}, scriptPath = CLI_PATH) {
  const cleanEnv = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith('DSH_')),
  )
  const result = spawnSync(process.execPath, [scriptPath, ...args], {
    env: { ...cleanEnv, ...env },
    encoding: 'utf8',
    timeout: 30_000,
    windowsHide: true,
  })
  assert.equal(result.error, undefined, `spawn error: ${result.error?.message}`)
  assert.doesNotMatch(result.stdout, ANSI_RE, `stdout must not contain ANSI codes: ${result.stdout}`)
  const trimmed = result.stdout.trim()
  assert.ok(trimmed.length > 0, `stdout must be non-empty JSON; stderr=${result.stderr}`)
  if (!args.includes('--pretty')) {
    assert.equal(trimmed.split(/\r?\n/).length, 1, `default output must be single-line compact JSON: ${trimmed}`)
  }
  const json = JSON.parse(trimmed)
  return { status: result.status, json, stdout: result.stdout, stderr: result.stderr }
}

test('ManagerAuth 支持 Authorization: Bearer <launchToken> 且拒绝错误凭据', () => {
  const auth = new ManagerAuth(Buffer.alloc(32, 11))
  const host = '127.0.0.1:3780'
  assert.equal(auth.isAuthenticated({ headers: { host, authorization: `Bearer ${auth.launchToken}` } }), true)
  assert.equal(auth.isAuthenticated({ headers: { host, authorization: `bearer ${auth.launchToken}` } }), true)
  assert.equal(auth.isAuthenticated({ headers: { host, authorization: 'Bearer wrong-token' } }), false)
  assert.equal(auth.isAuthenticated({ headers: { host, authorization: 'Basic abc' } }), false)
  assert.equal(auth.isAuthenticated({ headers: { authorization: `Bearer ${auth.launchToken}` } }), false, '缺少 Host 仍应拒绝')
})

test('instance plugin update --all：保留实例升级跳过的插件', async () => {
  const { flags } = parseArgv(['--instance', 'demo', '--all'])
  const client = {
    get: async () => ({ environments: [{ id: 'demo', name: 'demo' }] }),
    post: async () => ({ skipped: ['@acme/dsh-bar'] }),
  }
  const result = await runInstance(client, 'plugin', ['update'], flags)
  assert.deepEqual(result.skipped, ['@acme/dsh-bar'])
})

test('dshx 裸命令与 schema 自发现：紧凑单行 JSON、零 ANSI、错误退出码 2', () => {
  const bare = runDshx([])
  assert.equal(bare.status, EXIT_CODES.OK)
  assert.equal(bare.json.ok, true)
  assert.equal(bare.json.data.tool, 'dshx')
  assert.equal(bare.json.data.schemaVersion, 1)
  assert.ok(bare.json.data.mentalModel.formula.includes('launch'))
  assert.ok(bare.json.data.groups.launch)
  assert.ok(bare.json.data.groups.instance)
  assert.ok(bare.json.data.groups.api)

  const launchSchema = runDshx(['schema', 'launch'])
  assert.equal(launchSchema.status, EXIT_CODES.OK)
  assert.equal(launchSchema.json.data.group, 'launch')
  assert.ok(launchSchema.json.data.commands.start)

  const describeSub = runDshx(['instance', 'plugin', '--describe'])
  assert.equal(describeSub.status, EXIT_CODES.OK)
  assert.ok(describeSub.json.data.commands['plugin add'])

  const ver = runDshx(['--version'])
  assert.equal(ver.status, EXIT_CODES.OK)
  assert.equal(ver.json.data.tool, 'dshx')
  assert.ok(ver.json.data.version)

  const unknown = runDshx(['nonexistent-group'])
  assert.equal(unknown.status, EXIT_CODES.USAGE)
  assert.equal(unknown.json.ok, false)
  assert.equal(unknown.json.code, 'USAGE_ERROR')
  assert.ok(Array.isArray(unknown.json.candidates) && unknown.json.candidates.length > 0)
})

test('redactText 与 redactValue 深度脱敏敏感凭据，同时按需保留配对载荷', () => {
  const text = redactText('Authorization: Bearer secret123456 url=http://127.0.0.1:3780/?token=abc999 key=sk-1234567890abcd')
  assert.doesNotMatch(text, /secret123456/)
  assert.doesNotMatch(text, /abc999/)
  assert.doesNotMatch(text, /1234567890abcd/)

  const obj = redactValue({
    password: 'pw1',
    s3: { secretAccessKey: 's3sec', bucket: 'my-bucket' },
    launchToken: 'tok-xyz',
    token: 'tok-abc',
    nested: { authorization: 'Bearer hidden999', safe: 'visible' },
  })
  assert.equal(obj.password, '[REDACTED]')
  assert.equal(obj.s3.secretAccessKey, '[REDACTED]')
  assert.equal(obj.s3.bucket, 'my-bucket')
  assert.equal(obj.launchToken, '[REDACTED]')
  assert.equal(obj.token, '[REDACTED]')
  assert.equal(obj.nested.authorization, '[REDACTED]')
  assert.equal(obj.nested.safe, 'visible')

  const pairing = redactValue({
    pairingUrl: 'http://192.168.1.5:3890/mobile/?pair=ok',
    code: '123456',
    password: 'must-hide',
  }, { preservePairing: true })
  assert.equal(pairing.pairingUrl, 'http://192.168.1.5:3890/mobile/?pair=ok')
  assert.equal(pairing.code, '123456')
  assert.equal(pairing.password, '[REDACTED]')
})

test('runtime-env writeDshxShims 与 dshEnv：自动生成带 ELECTRON_RUN_AS_NODE=1 的 dshx shim 并暴露 DSH_X_CLI', () => {
  const root = mkdtempSync(join(tmpdir(), 'dshx-shim-unit-'))
  try {
    const fakeBin = join(root, 'fake-dsh.js')
    const fakeCli = join(root, 'cli.js')
    writeFileSync(fakeBin, '// fake dsh\n')
    writeFileSync(fakeCli, '// fake cli\n')
    const dataDir = join(root, 'data')
    const runtimeSvc = createRuntimeEnvService({
      root,
      appDir: join(root, 'app'),
      isWindows: process.platform === 'win32',
      inElectron: true,
      runtimeNode: '/fake/electron',
      runtimeNodeEnv: { ELECTRON_RUN_AS_NODE: '1' },
      getDataDir: () => dataDir,
      getPort: () => 4567,
      getProfileName: () => 'web',
      getHost: () => ({}),
      homeDir: () => join(root, 'home'),
      binPath: () => fakeBin,
      loadSettingsSync: () => ({ pluginMarketSources: [] }),
      currentRegistry: () => 'https://registry.npmjs.org',
      proxyEnv: () => ({}),
    })

    const shimDir = runtimeSvc.writeDshxShims()
    assert.equal(shimDir, join(dataDir, '.bin'))
    assert.equal(existsSync(join(shimDir, 'dshx.cmd')), true)
    assert.equal(existsSync(join(shimDir, 'dshx')), true)
    assert.match(readFileSync(join(shimDir, 'dshx.cmd'), 'utf8'), /ELECTRON_RUN_AS_NODE=1/)
    assert.match(readFileSync(join(shimDir, 'dshx'), 'utf8'), /ELECTRON_RUN_AS_NODE=1/)

    const env = runtimeSvc.dshEnv('0.2.1')
    assert.equal(env.DSH_X_CLI, fakeCli)
    assert.equal(env.DSH_X_MANAGER_URL, 'http://127.0.0.1:4567')
    assert.ok(env.PATH.includes(shimDir))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('copyAppFiles 扁平化核心包布局下可直接运行 cli.js schema', async () => {
  const out = mkdtempSync(join(tmpdir(), 'dshx-flat-core-'))
  try {
    await copyAppFiles(out)
    assert.equal(existsSync(join(out, 'cli.js')), true, 'cli.js 应拷贝到核心根')
    assert.equal(existsSync(join(out, 'cli', 'runner.js')), true, 'cli/ 子目录应完整拷贝')
    const res = runDshx(['schema', 'daemon'], {}, join(out, 'cli.js'))
    assert.equal(res.status, EXIT_CODES.OK)
    assert.equal(res.json.ok, true)
    assert.equal(res.json.data.group, 'daemon')
  } finally {
    rmSync(out, { recursive: true, force: true })
  }
})

test('端到端：无头自动拉起守护进程、全量控制面操作、双键消歧、shim 直调与优雅停机', { timeout: 60_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dshx-e2e-'))
  const appDir = isolateUserHome(root)
  const dataDir = join(root, 'data')
  const homeDir = join(root, 'dsh-home')
  const port = await freePort()
  const mobilePort = await freePort()

  mkdirSync(appDir, { recursive: true })
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(join(homeDir, 'profiles', 'web'), { recursive: true })
  writeFileSync(join(homeDir, 'profiles', 'web', 'package.json'), JSON.stringify({
    name: 'dsh-profile-web',
    private: true,
    dependencies: {},
    dsh: { profile: { bundles: [] } },
  }, null, 2))
  writeFileSync(join(appDir, 'settings.json'), JSON.stringify({
    port,
    dataDir,
    dshHome: homeDir,
    profile: 'web',
    seedMarket: false,
    systemPath: false,
  }, null, 2))

  const sandboxEnv = {
    HOME: root,
    USERPROFILE: root,
    APPDATA: join(root, 'AppData', 'Roaming'),
    XDG_CONFIG_HOME: join(root, '.config'),
    DSH_APP_DIR: appDir,
    DSH_VERSIONS_DATA: dataDir,
    DSH_HOME: homeDir,
    DSH_AGENTS_HOME: join(root, 'agents'),
    PORT: String(port),
  }

  t.after(() => {
    try { runDshx(['daemon', 'stop', '--port', String(port)], sandboxEnv) } catch { /* ignore */ }
    try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }) } catch { /* ignore */ }
  })

  // 1. 守护进程未运行时：daemon status 返回 running=false 且不自动拉起；--no-auto-start 退出码 3
  const beforeStatus = runDshx(['daemon', 'status', '--port', String(port)], sandboxEnv)
  assert.equal(beforeStatus.status, EXIT_CODES.OK)
  assert.equal(beforeStatus.json.data.running, false)

  const noAuto = runDshx(['status', '--port', String(port), '--no-auto-start'], sandboxEnv)
  assert.equal(noAuto.status, EXIT_CODES.DAEMON_UNREACHABLE)
  assert.equal(noAuto.json.ok, false)
  assert.equal(noAuto.json.code, 'DAEMON_UNREACHABLE')

  // 离线 doctor 不自动拉起守护进程
  const offlineDoc = runDshx(['doctor', '--offline', '--port', String(port)], sandboxEnv)
  assert.equal(offlineDoc.status, EXIT_CODES.OK)
  assert.equal(offlineDoc.json.data.mode, 'offline')

  // 2. 正常执行 `dshx status`：自动无头拉起 dsh-x-core（DSH_NO_OPEN=1）并返回完整拓扑
  const statusRes = runDshx(['status', '--port', String(port), '--timeout', '20000'], sandboxEnv)
  assert.equal(statusRes.status, EXIT_CODES.OK, JSON.stringify(statusRes.json))
  assert.equal(statusRes.json.ok, true)
  assert.equal(statusRes.json.meta.autoStarted, true)
  assert.equal(statusRes.json.data.daemon.port, port)
  assert.equal(statusRes.json.data.daemon.autoStarted, true)

  // 确认 manager 启动时已自动写出开箱即用的 dshx shim，且可直接执行
  const binDir = join(dataDir, '.bin')
  const shimName = process.platform === 'win32' ? 'dshx.cmd' : 'dshx'
  assert.equal(existsSync(join(binDir, shimName)), true, '启动器应自动写出 <dataDir>/.bin/dshx shim')
  const shimExec = process.platform === 'win32'
    ? spawnSync('cmd.exe', ['/d', '/c', 'dshx --version'], {
      cwd: binDir,
      env: { ...process.env, ...sandboxEnv, PATH: `${binDir};${process.env.PATH || ''}` },
      encoding: 'utf8',
      timeout: 15_000,
      windowsHide: true,
    })
    : spawnSync(join(binDir, 'dshx'), ['--version'], {
      env: { ...process.env, ...sandboxEnv },
      encoding: 'utf8',
      timeout: 15_000,
    })
  assert.equal(shimExec.status, 0, shimExec.stderr)
  assert.equal(JSON.parse(shimExec.stdout.trim()).data.tool, 'dshx')

  // 3. 实例 CRUD + 双键名称消歧（退出码 4 + candidates）
  const c1 = runDshx(['instance', 'create', '--name', 'alpha-one', '--dsh-version', 'auto'], sandboxEnv)
  assert.equal(c1.status, EXIT_CODES.OK, JSON.stringify(c1.json))
  const c2 = runDshx(['instance', 'create', '--name', 'alpha-two', '--dsh-version', 'auto'], sandboxEnv)
  assert.equal(c2.status, EXIT_CODES.OK, JSON.stringify(c2.json))

  const ambig = runDshx(['instance', 'get', 'alpha'], sandboxEnv)
  assert.equal(ambig.status, EXIT_CODES.NOT_FOUND)
  assert.equal(ambig.json.code, 'AMBIGUOUS_TARGET')
  assert.equal(ambig.json.candidates.length, 2)
  assert.ok(ambig.json.suggestedCommands.length === 2)

  const exactEnv = runDshx(['instance', 'get', 'alpha-one'], sandboxEnv)
  assert.equal(exactEnv.status, EXIT_CODES.OK)
  assert.equal(exactEnv.json.data.instance.name, 'alpha-one')

  // 4. 启动项 CRUD（含 --port 0 不污染管理器端口）
  const lc = runDshx([
    'launch', 'create',
    '--name', 'dev-box',
    '--version', 'auto',
    '--profile', 'web',
    '--instance', 'alpha-one',
    '--port', '0',
  ], sandboxEnv)
  assert.equal(lc.status, EXIT_CODES.OK, JSON.stringify(lc.json))
  assert.equal(lc.json.data.launch.name, 'dev-box')

  const lu = runDshx(['launch', 'update', 'dev-box', '--name', 'dev-box-renamed'], sandboxEnv)
  assert.equal(lu.status, EXIT_CODES.OK, JSON.stringify(lu.json))
  assert.equal(lu.json.data.launch.name, 'dev-box-renamed')

  const lg = runDshx(['launch', 'get', 'dev-box-renamed'], sandboxEnv)
  assert.equal(lg.status, EXIT_CODES.OK)
  assert.equal(lg.json.data.launch.name, 'dev-box-renamed')

  // 5. MCP CRUD（含静默备份快照）
  const mcpSave = runDshx([
    'instance', 'mcp', 'save',
    '--name', 'demo-mcp',
    '--command', 'node',
    '--arg', '-v',
    '--profile', 'web',
  ], sandboxEnv)
  assert.equal(mcpSave.status, EXIT_CODES.OK, JSON.stringify(mcpSave.json))
  assert.equal(mcpSave.json.data.serverName, 'demo-mcp')

  const mcpList = runDshx(['instance', 'mcp', 'list', '--profile', 'web'], sandboxEnv)
  assert.equal(mcpList.status, EXIT_CODES.OK)
  assert.ok(mcpList.json.data.servers.some((s) => s.serverName === 'demo-mcp'))

  const mcpToggle = runDshx(['instance', 'mcp', 'toggle', 'demo-mcp', '--disable', '--profile', 'web'], sandboxEnv)
  assert.equal(mcpToggle.status, EXIT_CODES.OK)
  assert.equal(mcpToggle.json.data.enabled, false)

  const mcpRm = runDshx(['instance', 'mcp', 'remove', 'demo-mcp', '--profile', 'web'], sandboxEnv)
  assert.equal(mcpRm.status, EXIT_CODES.OK)

  // 6. Skill CRUD
  const skCreate = runDshx([
    'instance', 'skill', 'create',
    '--name', 'cli-demo-skill',
    '--description', 'CLI automated test skill',
    '--content', '# CLI Demo Skill\nBody.',
    '--profile', 'web',
  ], sandboxEnv)
  assert.equal(skCreate.status, EXIT_CODES.OK, JSON.stringify(skCreate.json))

  const skToggle = runDshx(['instance', 'skill', 'toggle', 'cli-demo-skill/SKILL.md', '--disable', '--profile', 'web'], sandboxEnv)
  assert.equal(skToggle.status, EXIT_CODES.OK)

  const skDel = runDshx(['instance', 'skill', 'delete', 'cli-demo-skill/SKILL.md', '--profile', 'web'], sandboxEnv)
  assert.equal(skDel.status, EXIT_CODES.OK)

  // 7. Data homes / stats / sessions
  const homes = runDshx(['data', 'homes'], sandboxEnv)
  assert.equal(homes.status, EXIT_CODES.OK)
  assert.ok(homes.json.data.homes.length >= 1)

  const stats = runDshx(['data', 'stats'], sandboxEnv)
  assert.equal(stats.status, EXIT_CODES.OK)

  // 8. Settings get / set
  const setRes = runDshx(['settings', 'set', 'downloadSource', 'mirror'], sandboxEnv)
  assert.equal(setRes.status, EXIT_CODES.OK)
  const getRes = runDshx(['settings', 'get', 'downloadSource'], sandboxEnv)
  assert.equal(getRes.status, EXIT_CODES.OK)
  assert.equal(getRes.json.data.value, 'mirror')

  // 9. Mobile enable / pair (保留配对码并裁掉巨型 qrSvg) / disable
  const mobEnable = runDshx(['mobile', 'enable', '--port', String(mobilePort), '--no-lan'], sandboxEnv)
  assert.equal(mobEnable.status, EXIT_CODES.OK, JSON.stringify(mobEnable.json))
  assert.equal(mobEnable.json.data.gateway.running, true)

  // 多网卡（VPN / OpenP2P / 虚拟机）时钉住手机能连的那张网卡；空串恢复自动选择
  const mobLanHost = runDshx(['mobile', 'config', '--lan-host', '192.168.1.77'], sandboxEnv)
  assert.equal(mobLanHost.status, EXIT_CODES.OK, JSON.stringify(mobLanHost.json))
  assert.equal(mobLanHost.json.data.config.lanHost, '192.168.1.77')
  const mobLanAuto = runDshx(['mobile', 'config', '--lan-host', ''], sandboxEnv)
  assert.equal(mobLanAuto.status, EXIT_CODES.OK, JSON.stringify(mobLanAuto.json))
  assert.equal(mobLanAuto.json.data.config.lanHost, '')

  const mobPair = runDshx(['mobile', 'pair'], sandboxEnv)
  assert.equal(mobPair.status, EXIT_CODES.OK, JSON.stringify(mobPair.json))
  assert.ok(mobPair.json.data.pairing.code, 'mobile pair 应保留配对码')
  assert.equal(mobPair.json.data.pairing.svg, undefined, '默认应裁剪 svg 以节省 AI 上下文')
  assert.equal(mobPair.json.data.pairing.lanSvg, undefined, '默认应裁剪 lanSvg 以节省 AI 上下文')
  assert.equal(mobPair.json.data.pairing.hasQrSvg, true)

  const mobDisable = runDshx(['mobile', 'disable'], sandboxEnv)
  assert.equal(mobDisable.status, EXIT_CODES.OK)

  // 10. Backup, Doctor, Logs, API escape hatch
  const bkSnap = runDshx(['backup', 'snapshot', '--profile', 'web', '--force'], sandboxEnv)
  assert.equal(bkSnap.status, EXIT_CODES.OK, JSON.stringify(bkSnap.json))
  assert.ok(bkSnap.json.data.backup?.id)

  const docOnline = runDshx(['doctor'], sandboxEnv)
  assert.equal(docOnline.status, EXIT_CODES.OK)
  assert.equal(docOnline.json.data.mode, 'online')

  const logsRes = runDshx(['logs', '--tail', '25'], sandboxEnv)
  assert.equal(logsRes.status, EXIT_CODES.OK)
  assert.ok(Array.isArray(logsRes.json.data.lines))

  const apiPing = runDshx(['api', 'GET', '/api/ping'], sandboxEnv)
  assert.equal(apiPing.status, EXIT_CODES.OK)
  assert.equal(apiPing.json.data.response.app, 'dsh-x')

  // 清理启动项和实例
  assert.equal(runDshx(['launch', 'remove', 'dev-box-renamed'], sandboxEnv).status, EXIT_CODES.OK)
  assert.equal(runDshx(['instance', 'remove', 'alpha-one'], sandboxEnv).status, EXIT_CODES.OK)
  assert.equal(runDshx(['instance', 'remove', 'alpha-two'], sandboxEnv).status, EXIT_CODES.OK)

  // 11. daemon stop 优雅退出
  const stopped = runDshx(['daemon', 'stop', '--port', String(port)], sandboxEnv)
  assert.equal(stopped.status, EXIT_CODES.OK, JSON.stringify(stopped.json))
  assert.equal(stopped.json.data.stopped, true)

  const afterStatus = runDshx(['daemon', 'status', '--port', String(port)], sandboxEnv)
  assert.equal(afterStatus.status, EXIT_CODES.OK)
  assert.equal(afterStatus.json.data.running, false)
})
