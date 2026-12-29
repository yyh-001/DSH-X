import assert from 'node:assert/strict'
import { createServer as createHttpServer } from 'node:http'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { isolateUserHome } from './isolated-home.mjs'

const root = mkdtempSync(join(tmpdir(), 'dsh-backend-fixes-'))
const appDir = isolateUserHome(root)
const initialDataDir = join(root, 'data-initial')
mkdirSync(initialDataDir, { recursive: true })
process.env.DSH_VERSIONS_DATA = initialDataDir
process.env.PORT = String(42000 + Math.floor(Math.random() * 15000))

const { writeFileAtomic, writeFileAtomicSync, writeJsonAtomicSync } = await import('../src/fs-utils.js')
const { loadSettingsSync, saveSettings } = await import('../src/settings.js')
const { LocalDir, scanLocal, scanLocalAsync, scopeTargets, walkFiles, walkFilesAsync } = await import('../src/sync.js')
const { withStorageLock } = await import('../src/sessions.js')
const deviceAuth = await import('../src/device-auth.js')
const remoteGateway = await import('../src/remote-gateway.js')
const { SshRemoteCore } = await import('../src/ssh-core.js')
const serverMod = await import('../src/server.js')

test.after(async () => {
  await serverMod.stopAll().catch(() => {})
  rmSync(root, { recursive: true, force: true })
})

test('sync: walkFilesAsync / scanLocalAsync 与同步扫描一致且 LocalDir.list 走异步遍历', async () => {
  const dir = join(root, 'sync-walk')
  const home = join(dir, 'home')
  mkdirSync(join(home, 'sessions', 'proj', 's1'), { recursive: true })
  writeFileSync(join(home, 'sessions', 'proj', 's1', 'session.jsonl.zstd'), 'hello')
  writeFileSync(join(home, 'sessions', 'proj', 's1', 'session.jsonl.zstd.sync-bak'), 'skip')
  writeFileSync(join(home, 'sessions', 'proj', 's1', 'session.jsonl.zstd.remote-20261204-1200'), 'skip')
  writeFileSync(join(home, 'sessions', 'top.txt'), 'top')

  const syncWalk = walkFiles(join(home, 'sessions')).map((f) => `${f.rel}:${f.size}`).sort()
  const asyncWalk = (await walkFilesAsync(join(home, 'sessions'))).map((f) => `${f.rel}:${f.size}`).sort()
  assert.deepEqual(asyncWalk, syncWalk)
  assert.deepEqual(asyncWalk, ['proj/s1/session.jsonl.zstd:5', 'top.txt:3'])

  const targets = scopeTargets('sessions', { home })
  const syncMap = scanLocal(targets)
  const asyncMap = await scanLocalAsync(targets)
  assert.deepEqual([...asyncMap.keys()].sort(), [...syncMap.keys()].sort())

  const storeRoot = join(dir, 'store')
  mkdirSync(join(storeRoot, 'dsh-x', 'v1', 'sessions'), { recursive: true })
  writeFileSync(join(storeRoot, 'dsh-x', 'v1', 'sessions', 'a.txt'), 'abc')
  const localDir = new LocalDir({ path: storeRoot })
  const listed = await localDir.list('dsh-x/v1/sessions')
  assert.equal(listed.get('dsh-x/v1/sessions/a.txt')?.size, 3)
})

test('settings: loadSettingsSync 基于 stat 缓存、返回深拷贝并在保存或外部覆盖后失效', async () => {
  await saveSettings({ theme: 'dark', dshHomes: [] })
  const first = loadSettingsSync()
  assert.equal(first.theme, 'dark')

  // 修改返回值（含嵌套数组）绝不能污染缓存
  first.theme = 'light'
  first.dshHomes.push('C:\\poisoned')
  const second = loadSettingsSync()
  assert.equal(second.theme, 'dark')
  assert.deepEqual(second.dshHomes, [])

  // saveSettings 写入后立即失效缓存
  await saveSettings({ theme: 'light' })
  assert.equal(loadSettingsSync().theme, 'light')

  // 外部直接覆盖 settings.json（改变内容/大小/mtime）也能失效缓存
  const settingsFile = join(appDir, 'settings.json')
  const external = JSON.parse(readFileSync(settingsFile, 'utf8'))
  external.theme = 'dark'
  external.args = '--external-overwrite-cache-bust'
  writeFileSync(settingsFile, `${JSON.stringify(external, null, 2)}\n`, 'utf8')
  const reloaded = loadSettingsSync()
  assert.equal(reloaded.theme, 'dark')
  assert.equal(reloaded.args, '--external-overwrite-cache-bust')
})

test('fs-utils: 去掉 Date.now 忙等并支持异步 writeFileAtomic 原子写入与临时文件清理', async () => {
  const source = readFileSync(new URL('../src/fs-utils.js', import.meta.url), 'utf8')
  assert.ok(!source.includes('while (Date.now()'), '不得保留烧 CPU 的 while (Date.now()) 忙等循环')
  assert.ok(source.includes('Atomics.wait'), '同步退避应使用 Atomics.wait 非忙等休眠')

  const dir = join(root, 'atomic-test')
  const asyncFile = join(dir, 'nested', 'async.txt')
  await writeFileAtomic(asyncFile, 'hello-async', { encoding: 'utf8', mode: 0o600 })
  assert.equal(readFileSync(asyncFile, 'utf8'), 'hello-async')

  const syncFile = join(dir, 'nested', 'sync.json')
  writeJsonAtomicSync(syncFile, { ok: true, count: 2 }, { mode: 0o600 })
  assert.deepEqual(JSON.parse(readFileSync(syncFile, 'utf8')), { ok: true, count: 2 })

  const binFile = join(dir, 'nested', 'bin.dat')
  writeFileAtomicSync(binFile, Buffer.from([1, 2, 3, 4]))
  assert.deepEqual([...readFileSync(binFile)], [1, 2, 3, 4])

  const leftovers = readdirSync(join(dir, 'nested')).filter((name) => name.endsWith('.tmp'))
  assert.deepEqual(leftovers, [], '原子写完成后不能残留 .tmp 文件')
})

test('sessions: withStorageLock 对空锁或非法 PID 锁按活跃处理（不抢删），仅清理确认死亡的僵死锁', async () => {
  const home = join(root, 'lock-home')
  const storagesDir = join(home, 'storages')
  mkdirSync(storagesDir, { recursive: true })
  const lockPath = join(storagesDir, '.dsh-x-workspace.lock')

  for (const content of ['', '   \n', 'not-a-pid', '0', '-42']) {
    writeFileSync(lockPath, content, 'utf8')
    let ran = false
    await assert.rejects(
      () => withStorageLock(home, async () => { ran = true }, () => false),
      /另一个会话维护操作正在进行/,
      `锁内容 ${JSON.stringify(content)} 必须按活跃拒绝，防止 TOCTOU 抢锁`,
    )
    assert.equal(ran, false)
    assert.equal(existsSync(lockPath), true, `锁内容 ${JSON.stringify(content)} 不得被误删`)
    rmSync(lockPath, { force: true })
  }

  // 有效正整数 PID 且 probe 确认进程已死 -> 清理僵死锁并执行操作
  writeFileSync(lockPath, '999999', 'utf8')
  let ranStale = false
  await withStorageLock(home, async () => { ranStale = true }, () => false)
  assert.equal(ranStale, true)
  assert.equal(existsSync(lockPath), false, '操作完成后应释放锁文件')
})

test('device-auth 与 remote-gateway: 共用 isLoopbackAddress 且 extractClientIP 统一做 net.isIP 与回环校验', () => {
  assert.equal(remoteGateway.isLoopbackAddress, deviceAuth.isLoopbackAddress)
  for (const addr of ['127.0.0.1', '::1', '0:0:0:0:0:0:0:1', '[::1]', '::ffff:127.0.0.1', '::ffff:7f00:1']) {
    assert.equal(remoteGateway.isLoopbackAddress(addr), true, `${addr} 应判定为回环`)
  }
  assert.equal(remoteGateway.isLoopbackAddress('localhost'), false)
  assert.equal(remoteGateway.isLoopbackAddress('192.168.1.50'), false)

  // 非法伪造转发头一律丢弃并回退到真实 peer IP（兼容旧布尔签名与对象签名）
  const badHeadersReq = {
    socket: { remoteAddress: '127.0.0.1' },
    headers: { 'cf-connecting-ip': 'not-an-ip', 'x-forwarded-for': 'garbage, also-bad' },
  }
  assert.equal(remoteGateway.extractClientIP(badHeadersReq, true), '127.0.0.1')
  assert.equal(remoteGateway.extractClientIP(badHeadersReq, { trustProxy: true }), '127.0.0.1')

  // 非回环直连即使误传 true 也不信任伪造转发头
  const spoofReq = {
    socket: { remoteAddress: '::ffff:192.168.1.50' },
    headers: { 'cf-connecting-ip': '127.0.0.1', 'x-forwarded-for': '10.0.0.1' },
  }
  assert.equal(remoteGateway.extractClientIP(spoofReq, true), '192.168.1.50')

  // 回环对端 + 合法 IP 转发头正常提取
  const validProxyReq = {
    socket: { remoteAddress: '0:0:0:0:0:0:0:1' },
    headers: { 'cf-connecting-ip': '198.51.100.23' },
  }
  assert.equal(remoteGateway.extractClientIP(validProxyReq, true), '198.51.100.23')
})

test('ssh-core: 退订最后一个日志监听器时退出 SSE 重连循环，异常重连按上限指数退避', async () => {
  let eventHits = 0
  let emitFail = true
  const hitTimes = []
  const fakeCoreServer = createHttpServer((req, res) => {
    if (req.url?.startsWith('/?token=')) {
      res.writeHead(303, { 'set-cookie': 'dsh-x-session=ok; Path=/' })
      res.end()
      return
    }
    if (req.url === '/api/events') {
      eventHits += 1
      hitTimes.push(Date.now())
      if (emitFail) {
        res.writeHead(503)
        res.end('unavailable')
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('event: log\ndata: {"lines":["history-ignored"]}\n\n')
      res.write('event: log\ndata: {"lines":["live-line-1"]}\n\n')
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{}')
  })

  await new Promise((resolve) => fakeCoreServer.listen(0, '127.0.0.1', resolve))
  const port = fakeCoreServer.address().port
  const fakeBackend = { disposeAndWait: async () => {} }
  const core = new SshRemoteCore({
    connection: { id: 'conn-log-test', kind: 'ssh', host: '127.0.0.1', username: 'u' },
    version: '0.2.1',
    backend: fakeBackend,
    logRetryBaseMs: 25,
    logRetryMaxMs: 80,
  })
  core.child = new EventEmitter()
  core.port = port
  core.token = 'tok'
  core.baseUrl = `http://127.0.0.1:${port}`

  try {
    const received = []
    const unsub = core.followLogs((line) => received.push(line))
    // 等待至少 3 次失败重连以验证退避递增（25ms -> 50ms -> 80ms）
    const deadline = Date.now() + 2000
    while (eventHits < 3 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15))
    }
    assert.ok(eventHits >= 3, `应触发多次退避重试，实际 ${eventHits}`)
    // 切换为成功流并收到实时日志
    emitFail = false
    const lineDeadline = Date.now() + 2000
    while (received.length === 0 && Date.now() < lineDeadline) {
      await new Promise((r) => setTimeout(r, 15))
    }
    assert.deepEqual(received, ['live-line-1'])

    // 取消最后一个订阅后必须立即停止循环，不再发起新连接
    unsub()
    assert.equal(core.logFollowing, false)
    const hitsAfterUnsub = eventHits
    await new Promise((r) => setTimeout(r, 180))
    assert.equal(eventHits, hitsAfterUnsub, '退订最后一个监听器后不应再重连 /api/events')
  } finally {
    await core.stop()
    fakeCoreServer.closeAllConnections?.()
    await new Promise((resolve) => fakeCoreServer.close(resolve))
  }
})

test('server: 混合本机与多远端 home 的会话批量操作按目标拆分路由并合并结果', async () => {
  const localHome = join(root, 'local-dsh')
  const sshHome = 'ssh://0123456789abcdef/~%2F.dsh'
  const wslHome = 'wsl://Ubuntu/~%2F.dsh'
  const mixedItems = [
    { home: localHome, sessionId: 's-local-1' },
    { home: sshHome, sessionId: 's-ssh-1', remoteRawHome: '/home/u/.dsh' },
    { home: wslHome, sessionId: 's-wsl-1', remoteRawHome: '/home/w/.dsh' },
    { home: localHome, sessionId: 's-local-2' },
  ]

  const parts = serverMod.partitionSessionItemsByTarget(mixedItems)
  assert.equal(parts.localItems.length, 2)
  assert.deepEqual([...parts.remoteGroups.keys()], [sshHome, wslHome])

  const calls = []
  const deleteResult = await serverMod.executeSessionBatch({
    kind: 'delete',
    items: mixedItems,
    runLocal: async (items) => {
      calls.push(['local', items.map((i) => i.sessionId)])
      return {
        succeeded: [{ home: localHome, sessionId: 's-local-1', bytes: 100 }],
        skipped: [{ home: localHome, sessionId: 's-local-2', reason: 'not_found', message: 'gone' }],
        failed: [],
        reasons: { not_found: 1 },
        freedBytes: 100,
      }
    },
    runRemote: async (homeKey, items) => {
      calls.push([homeKey, items.map((i) => i.sessionId)])
      if (homeKey === sshHome) {
        return {
          entry: { home: sshHome, label: 'SSH A' },
          data: {
            succeeded: [{ home: '/home/u/.dsh', sessionId: 's-ssh-1', bytes: 250 }],
            skipped: [],
            failed: [],
            reasons: {},
            freedBytes: 250,
          },
        }
      }
      return {
        entry: { home: wslHome, label: 'WSL Ubuntu' },
        data: {
          succeeded: [],
          skipped: [],
          failed: [{ home: '/home/w/.dsh', sessionId: 's-wsl-1', reason: 'running_home', message: 'running' }],
          reasons: { running_home: 1 },
          freedBytes: 0,
        },
      }
    },
  })

  assert.deepEqual(calls, [
    ['local', ['s-local-1', 's-local-2']],
    [sshHome, ['s-ssh-1']],
    [wslHome, ['s-wsl-1']],
  ])
  assert.equal(deleteResult.freedBytes, 350)
  assert.deepEqual(deleteResult.succeeded.map((s) => `${s.home}#${s.sessionId}`), [
    `${localHome}#s-local-1`,
    `${sshHome}#s-ssh-1`,
  ])
  assert.deepEqual(deleteResult.failed.map((f) => `${f.home}#${f.sessionId}:${f.reason}`), [
    `${wslHome}#s-wsl-1:running_home`,
  ])
  assert.deepEqual(deleteResult.reasons, { not_found: 1, running_home: 1 })

  // delete-preview 合并 targets / children / runningHomes / estimatedFreedBytes
  const preview = await serverMod.executeSessionBatch({
    kind: 'delete-preview',
    items: mixedItems,
    includeChildren: true,
    runLocal: async () => ({
      targets: [{ home: localHome, homeLabel: 'Local', sessionId: 's-local-1', bytes: 120 }],
      children: [{ home: localHome, homeLabel: 'Local', sessionId: 'c-1', bytes: 30 }],
      blocked: [],
      runningHomes: [],
      reasons: {},
      shares: [],
      targetBytes: 120,
      childrenBytes: 30,
    }),
    runRemote: async (homeKey) => ({
      entry: { home: homeKey, label: homeKey === sshHome ? 'SSH A' : 'WSL Ubuntu' },
      data: homeKey === sshHome
        ? {
          targets: [{ home: '/home/u/.dsh', homeLabel: '.dsh', sessionId: 's-ssh-1', bytes: 400 }],
          children: [],
          blocked: [],
          runningHomes: [],
          reasons: {},
          shares: [],
          targetBytes: 400,
          childrenBytes: 0,
        }
        : {
          targets: [],
          children: [],
          blocked: [{ home: '/home/w/.dsh', homeLabel: '.dsh', sessionId: 's-wsl-1', reason: 'running_home', message: 'busy' }],
          runningHomes: [{ home: '/home/w/.dsh', label: '.dsh' }],
          reasons: { running_home: 1 },
          shares: [],
          targetBytes: 0,
          childrenBytes: 0,
        },
    }),
  })
  assert.equal(preview.totalDeleteCount, 3)
  assert.equal(preview.targetBytes, 520)
  assert.equal(preview.childrenBytes, 30)
  assert.equal(preview.estimatedFreedBytes, 550)
  assert.deepEqual(preview.runningHomes, [{ home: wslHome, label: 'WSL Ubuntu' }])
  assert.equal(preview.targets[1].home, sshHome)
  assert.equal(preview.targets[1].homeLabel, 'SSH A')
})

test('server: SSH 标签身份不随 auto 版本漂移，且 pnpmStoreCache 不永久缓存空探测', async () => {
  const origin = 'http://127.0.0.1:3780'
  const sshHome = 'ssh://conn-1/~%2F.dsh'
  const waitingUrl = `${origin}/booting?home=${encodeURIComponent(sshHome)}&profile=web&version=auto&name=Prod`
  const fromBooting = serverMod.instanceTargetFromUrl(waitingUrl, origin, [])
  const running = serverMod.internalTabTarget({
    home: sshHome,
    profile: 'web',
    version: '0.2.1-rc.5',
    backend: 'ssh',
    status: 'running',
    url: 'http://127.0.0.1:45555/?token=abc',
  }, 'Prod')
  assert.ok(fromBooting)
  assert.equal(fromBooting.id, running.id, 'SSH 等待页与运行实例必须命中同一标签身份')

  // pnpmStoreCache 驱逐测试：先放一个报错退出的 pnpm.cjs（探测返回 ''），再替换成正常返回 v10 的版本必须重新探测命中
  const pnpmDir = join(root, 'pnpm-evict')
  const fakeCli = join(pnpmDir, 'node_modules', 'pnpm', 'bin', 'pnpm.cjs')
  mkdirSync(join(pnpmDir, 'node_modules', 'pnpm', 'bin'), { recursive: true })
  writeFileSync(fakeCli, 'process.exit(1)\n', 'utf8')
  assert.equal(await serverMod.pickPnpmDir([pnpmDir], 'v10'), '')
  writeFileSync(fakeCli, 'process.stdout.write("/fake/store/v10\\n")\n', 'utf8')
  assert.equal(await serverMod.pickPnpmDir([pnpmDir], 'v10'), pnpmDir)
})

test('server: startServer 复位 shuttingDown、keep-alive、dshHome 写入前校验、启动日志拼接与动态 connectionSecrets', async () => {
  const url1 = await serverMod.startServer()
  const ok1 = await fetch(`${url1}/api/state`)
  assert.equal(ok1.status, 200)
  assert.notEqual(ok1.headers.get('connection'), 'close', '正常 200 回环响应应允许 keep-alive')

  // 停服后再次 startServer 必须复位 shuttingDown 并正常工作
  await serverMod.stopAll()
  const url2 = await serverMod.startServer()
  const ok2 = await fetch(`${url2}/api/state`)
  assert.equal(ok2.status, 200)
  assert.notEqual(ok2.headers.get('connection'), 'close', '重启后 shuttingDown 应复位，不得残留 connection: close')

  // 跨站未认证 GET 仍显式返回 401 + connection: close
  const unauth = await fetch(`${url2}/api/state`, { headers: { origin: 'https://evil.example' } })
  assert.equal(unauth.status, 401)
  assert.equal(unauth.headers.get('connection'), 'close')

  // dshHome 指向已有普通文件时，saveManagerSettings 必须在写 settings.json 之前失败
  const beforeHome = loadSettingsSync().dshHome
  const notADir = join(root, 'not-a-directory-file')
  writeFileSync(notADir, 'block', 'utf8')
  const badRes = await fetch(`${url2}/api/settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ dshHome: notADir }),
  })
  assert.equal(badRes.ok, false)
  assert.equal(loadSettingsSync().dshHome, beforeHome, '不可写 dshHome 绝不能先写入 settings.json')

  // /api/launch-log 与 /api/launch-log/export 拼接 .log.1 + .log
  const launchLogsDir = join(appDir, 'launch-logs')
  mkdirSync(launchLogsDir, { recursive: true })
  writeFileSync(join(launchLogsDir, 'launch-demo1.log.1'), 'part1\n', 'utf8')
  writeFileSync(join(launchLogsDir, 'launch-demo1.log'), 'part2\n', 'utf8')
  const logJson = await (await fetch(`${url2}/api/launch-log?id=demo1`)).json()
  assert.equal(logJson.text, 'part1\npart2\n')
  const logExport = await (await fetch(`${url2}/api/launch-log/export?id=demo1`)).text()
  assert.equal(logExport, 'part1\npart2\n')

  // 切换 dataDir 后，connectionSecrets 动态跟踪新 DATA 目录下的 connection-key
  const storeBefore = serverMod.connectionSecretsStore()
  assert.equal(storeBefore.keyFile, join(initialDataDir, 'connection-key'))
  assert.equal(serverMod.connectionSecretsStore(), storeBefore, 'DATA 未变化时应复用同一 store 实例')

  const switchedDataDir = join(root, 'data-switched')
  const switchRes = await fetch(`${url2}/api/settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ dataDir: switchedDataDir }),
  })
  assert.equal(switchRes.status, 200)
  const storeAfter = serverMod.connectionSecretsStore()
  assert.notEqual(storeAfter, storeBefore, 'DATA 切换后必须重建 store，不得复用旧 keyFile')
  assert.equal(storeAfter.keyFile, join(switchedDataDir, 'connection-key'))

  const connRes = await fetch(`${url2}/api/connections`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      kind: 'ssh',
      name: 'Dynamic Key Host',
      host: '10.0.0.5',
      port: 22,
      username: 'alice',
      authType: 'password',
      password: 'top-secret-password',
    }),
  })
  assert.equal(connRes.status, 200)
  if (storeAfter.backend === 'aes-gcm') {
    assert.equal(existsSync(join(switchedDataDir, 'connection-key')), true, '切目录后密钥文件应落在新 DATA 下')
    assert.equal(existsSync(join(initialDataDir, 'connection-key')), false, '旧 DATA 下不应生成过期 connection-key')
  }

  // 静态回归检查：bootOnce 端口认领外层 try/finally 与 bootWslOnce token 脱敏
  const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8')
  const bootOnceIdx = serverSource.indexOf('async function bootOnce(')
  const bootOnceEnd = serverSource.indexOf('async function reapWslLeftovers(', bootOnceIdx)
  const bootOnceBody = serverSource.slice(bootOnceIdx, bootOnceEnd)
  assert.match(bootOnceBody, /const reused = remembered\.port[\s\S]{0,120}try \{/)
  assert.match(bootOnceBody, /finally \{\s*if \(reused\) claimedAutoPorts\.delete\(reused\)/)

  const bootWslIdx = serverSource.indexOf('async function bootWslOnce(')
  const bootWslEnd = serverSource.indexOf('async function bootSshOnce(', bootWslIdx)
  const bootWslBody = serverSource.slice(bootWslIdx, bootWslEnd)
  assert.ok(!bootWslBody.includes('这次落在 ${result.url}'), 'bootWslOnce 日志不得原样打印带 token 的 result.url')
  assert.ok(bootWslBody.includes("replace(/([?&]token=)[^\\s&]+/g, '$1***')"))
})

test('启动前的技能同步失败只记一行警告，不把整次启动顶掉', () => {
  // 回归测试：技能镜像里的只读 git pack 文件曾让 syncProfileSkills 抛出 EPERM（#172 之后
  // 改成写 profile 补丁层，但写不进去同样可能抛错）。bootOnce 中该调用原先没有捕获，
  // 异常传播到 startWithRepair 的 catch，启动在 spawn dsh 之前失败。
  const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8')
  const bootOnceIdx = serverSource.indexOf('async function bootOnce(')
  const bootOnceBody = serverSource.slice(bootOnceIdx, serverSource.indexOf('async function reapWslLeftovers(', bootOnceIdx))
  assert.match(
    bootOnceBody,
    /try \{\s*syncProfileSkills\(homeDir\(\), prof\)[\s\S]{0,300}?\} catch \(error\) \{[\s\S]{0,300}?pushLog\([`'][^`']*技能同步失败[^`']*[`']\)/,
    'bootOnce 里的 syncProfileSkills 必须在 try/catch 里，失败只记日志',
  )

  // 切换开关或删除技能后的重建同样不应因镜像无法删除而使整个操作报错
  const activeIdx = serverSource.indexOf('function syncActiveProfileSkills(')
  const activeBody = serverSource.slice(activeIdx, serverSource.indexOf('function skillsPayload(', activeIdx))
  assert.match(activeBody, /try \{\s*syncProfileSkills\(homeDir\(\), profile\)[\s\S]{0,300}?\} catch \(error\)/)
})
