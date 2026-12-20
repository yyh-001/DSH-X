/**
 * `dshx task` 多实例任务桥接与元数据透出回归测试（全离线，假 DSH-X 管理器 + 多台假 DSH 0.3.x 实例）：
 * 1. `launch list` / `status` 透出 `sourceAppId` 与 `sourceAppVersion`；
 * 2. `dshx task --describe` / `dshx schema` 自发现完整性；
 * 3. `task sessions`（含 `availablePresets`、`--only-live`、`--limit`）；
 * 4. `task send` 默认拒发已停止实例（`INSTANCE_STOPPED`）、`--auto-start` 自动拉起、异步默认与 `--wait` 同步、
 *    `--prompt-file` 跨平台多行文本、以及 `task cancel` / `task events`；
 * 5. 双实例并发 `send` + `get` 互不串线；
 * 6. `input_required` 暂停回报（不代签审批/提问）；
 * 7. 401/403 自动重刷 `/api/state` 与 `dsh-auth-*` Cookie；
 * 8. `session/writer-held` → `SESSION_WRITER_HELD`、缺方法 → `DSH_API_UNSUPPORTED`、
 *    非本机 backend → `REMOTE_BACKEND_UNSUPPORTED`、非回环 URL SSRF 拦截、
 *    歧义目标 `TARGET_AMBIGUOUS` + `candidates[]`、不可达管理器 `MANAGER_UNREACHABLE`；
 * 9. 输出与报错严格不含 `?token=` 与 `dsh-auth-*` Cookie 明文。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { EXIT_CODES } from '../src/cli/errors.js'
import { executeCli } from '../src/cli/runner.js'
import { parseLoopbackInstanceUrl } from '../src/cli/task-bridge.js'

function readReqBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

async function listenLoopback(server) {
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  return {
    port,
    origin: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  }
}

/** 构造一台仿真 DSH 0.3.x Typert HTTP 实例（支持 token 换 cookie、会话读写、错误注入与 401 轮转）。 */
async function createFakeDshInstance({
  label = 'inst',
  launchToken = `launch-tok-${Math.random().toString(16).slice(2)}`,
  cookieValue = `dsh-auth-mock=${label}-secret-cookie-999`,
  presets = [{ id: 'standard', name: 'Standard', isDefault: true }],
  unsupportedMethods = new Set(),
  initialSessions = [],
  behavior = {},
} = {}) {
  let activeToken = launchToken
  let activeCookie = cookieValue
  let nextSessionIdx = 1
  const sessions = new Map()
  const calls = []

  for (const s of initialSessions) {
    sessions.set(s.sessionId, {
      sessionId: s.sessionId,
      running: Boolean(s.running),
      agentAvailable: s.agentAvailable !== false,
      blank: Boolean(s.blank),
      cwd: s.cwd || 'C:\\work',
      updatedAt: s.updatedAt || Date.now(),
      agentPreset: s.agentPreset || 'standard',
      title: s.title || '',
      pendingInput: Array.isArray(s.pendingInput) ? [...s.pendingInput] : [],
      events: Array.isArray(s.events) ? [...s.events] : [],
      waitReason: s.waitReason || 'idle',
    })
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')

    // 1. 一次性 token 换 cookie
    if (req.method === 'GET' && url.pathname === '/') {
      const tok = url.searchParams.get('token')
      calls.push({ kind: 'auth', tokenMatched: tok === activeToken })
      if (tok !== activeToken) {
        res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('invalid token')
        return
      }
      res.writeHead(303, {
        location: '/',
        'set-cookie': `${activeCookie}; Path=/; HttpOnly; SameSite=Strict`,
      })
      res.end()
      return
    }

    // 2. Typert Remote HTTP RPC
    if (req.method === 'POST' && url.pathname.startsWith('/api/')) {
      const methodName = url.pathname.slice('/api/'.length)
      const cookie = String(req.headers.cookie || '')
      calls.push({ kind: 'rpc', methodName, hasValidCookie: cookie.includes(activeCookie) })

      if (!cookie.includes(activeCookie)) {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: `unauthorized cookie ${activeCookie}` }))
        return
      }

      if (unsupportedMethods.has(methodName)) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'method not found' }))
        return
      }

      const raw = await readReqBody(req)
      const body = JSON.parse(raw || '{}')
      const rpcId = body.rpcId
      const args = body.payload?.args || {}

      const replyOk = (value) => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ type: 'server-response', rpcId, result: { ok: true, value } }))
      }
      const replyErr = (code, message, details = {}) => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ type: 'server-response', rpcId, result: { ok: false, error: { code, message, details } } }))
      }

      if (behavior.failRpc?.[methodName]) {
        const err = behavior.failRpc[methodName]
        replyErr(err.code, err.message, err.details || {})
        return
      }

      if (methodName === 'agentPresets/list') {
        replyOk({ presets })
        return
      }

      if (methodName === 'session/list') {
        const items = [...sessions.values()].map((s) => ({
          sessionId: s.sessionId,
          running: s.running,
          agentAvailable: s.agentAvailable,
          blank: s.blank,
          cwd: s.cwd,
          updatedAt: s.updatedAt,
          projections: {
            kind: 'sequenced',
            asOfSeq: s.events.length - 1,
            values: {
              ...(s.title ? { sessionTitle: s.title } : {}),
              ...(s.agentPreset ? { agentPreset: s.agentPreset } : {}),
            },
          },
        }))
        replyOk({ items })
        return
      }

      if (methodName === 'session/create') {
        const reqObj = args.request || {}
        const sessionId = reqObj.sessionId || `${label}-sess-${nextSessionIdx++}`
        const rec = {
          sessionId,
          running: false,
          agentAvailable: true,
          blank: true,
          cwd: reqObj.cwd || 'C:\\work',
          updatedAt: Date.now(),
          agentPreset: reqObj.agentPreset || 'standard',
          title: '',
          pendingInput: [],
          events: [],
          waitReason: 'idle',
        }
        sessions.set(sessionId, rec)
        replyOk({ sessionId, agentPreset: rec.agentPreset })
        return
      }

      if (methodName === 'session/state') {
        const sid = args.request?.sessionId
        const s = sessions.get(sid)
        if (!s) { replyErr('session/not-found', `session "${sid}" not found`); return }
        replyOk({
          cursor: s.events.length - 1,
          active: s.agentAvailable,
          running: s.running,
          queue: [],
          pendingInput: s.pendingInput,
        })
        return
      }

      if (methodName === 'session/prompt') {
        const reqObj = args.request || {}
        const s = sessions.get(reqObj.sessionId)
        if (!s) { replyErr('session/not-found', `session "${reqObj.sessionId}" not found`); return }
        const text = (reqObj.content || []).map((c) => c.text || '').join('')
        const seqUser = s.events.length
        s.events.push({
          type: 'user/message',
          seq: seqUser,
          time: Date.now(),
          data: { message: { content: [{ type: 'text', text }] }, requestId: reqObj.requestId },
        })
        if (behavior.inputRequiredOnPrompt) {
          s.running = true
          s.pendingInput = [...behavior.inputRequiredOnPrompt]
          s.waitReason = 'input-required'
        } else if (behavior.holdRunning) {
          s.running = true
          s.waitReason = 'timeout'
        } else {
          // 模拟助手完成并生成回复（带实例标识与 prompt 内容以验多实例并发隔离）
          const seqAsst = s.events.length
          s.events.push({
            type: 'assistant/message',
            seq: seqAsst,
            time: Date.now(),
            data: { message: { content: [{ type: 'text', text: `[${label}:${s.agentPreset}] reply to: ${text}` }] } },
          })
          s.events.push({
            type: 'turn/end',
            seq: s.events.length,
            time: Date.now(),
            data: { reason: { kind: 'completed' } },
          })
          s.running = false
          s.waitReason = 'idle'
        }
        replyOk({ accepted: true })
        return
      }

      if (methodName === 'session/wait') {
        const reqObj = args.request || {}
        const s = sessions.get(reqObj.sessionId)
        if (!s) { replyErr('session/not-found', `session "${reqObj.sessionId}" not found`); return }
        const afterSeq = reqObj.afterSeq ?? -1
        const maxMessages = reqObj.maxMessages ?? 20
        // 真实 DSH 的 session/wait 返回 newest-first 的 assistant/message 列表
        const matching = s.events
          .filter((ev) => ev.type === 'assistant/message' && ev.seq > afterSeq)
          .reverse()
        const truncated = matching.length > maxMessages
        const records = matching.slice(0, maxMessages).map((event) => ({ type: 'event', event }))
        replyOk({
          reason: s.waitReason,
          state: {
            cursor: s.events.length - 1,
            active: s.agentAvailable,
            running: s.running,
            queue: [],
            pendingInput: s.pendingInput,
          },
          output: { records, truncated },
        })
        return
      }

      if (methodName === 'session/cancel') {
        const sid = args.request?.sessionId
        const s = sessions.get(sid)
        if (!s) { replyErr('session/not-found', `session "${sid}" not found`); return }
        s.running = false
        s.pendingInput = []
        s.waitReason = 'idle'
        s.events.push({ type: 'turn/end', seq: s.events.length, time: Date.now(), data: { reason: { kind: 'cancelled' } } })
        replyOk({ accepted: true })
        return
      }

      if (methodName === 'session/events') {
        const reqObj = args.request || {}
        const sid = reqObj.address?.sessionId
        const s = sessions.get(sid)
        if (!s) { replyErr('session/not-found', `session "${sid}" not found`); return }
        const through = reqObj.throughSeq ?? (s.events.length - 1)
        const before = reqObj.beforeSeq ?? (through + 1)
        const filtered = s.events.filter((ev) => ev.seq <= through && ev.seq < before)
        const max = reqObj.maxMessages ?? 20
        const sliced = filtered.slice(-max)
        replyOk({
          cursor: through,
          hasMore: filtered.length > sliced.length,
          records: sliced.map((event) => ({ type: 'event', event })),
        })
        return
      }

      replyErr('gateway/method-not-found', `unknown method ${methodName}`)
      return
    }

    res.writeHead(404)
    res.end('not found')
  })

  const bound = await listenLoopback(server)
  return {
    ...bound,
    get url() { return `${bound.origin}/?token=${activeToken}` },
    get token() { return activeToken },
    get cookie() { return activeCookie },
    calls,
    sessions,
    rotateAuth(nextToken, nextCookie) {
      activeToken = nextToken
      activeCookie = nextCookie
    },
  }
}

/** 构造假 DSH-X 管理器 HTTP 服务。 */
async function createFakeManager({
  managerToken = 'mgr-secret-token-xyz',
  state,
  onStart = null,
} = {}) {
  const startCalls = []
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    if (req.method === 'GET' && url.pathname === '/api/ping') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ app: 'dsh-x', version: '0.3.1-rc.8', port: bound.port }))
      return
    }
    const auth = String(req.headers.authorization || '')
    if (auth !== `Bearer ${managerToken}`) {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'unauthorized' }))
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/state') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(typeof state === 'function' ? state() : state))
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/environments') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ environments: [] }))
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/remote/overview') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, connections: [] }))
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/remote-access/status') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ config: { enabled: false }, gateway: { running: false } }))
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/start') {
      const body = JSON.parse((await readReqBody(req)) || '{}')
      const launchId = String(req.headers['x-dsh-launch-id'] || '')
      startCalls.push({ launchId, body })
      const started = onStart ? await onStart({ launchId, body }) : { status: 'running', version: body.version, url: '' }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(started))
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'not found' }))
  })
  const bound = await listenLoopback(server)
  return {
    ...bound,
    managerToken,
    startCalls,
  }
}

test('dshx schema 与 dshx task --describe 包含完整 task 命令组', async () => {
  const full = await executeCli(['schema'])
  assert.equal(full.exitCode, EXIT_CODES.OK)
  assert.ok(full.payload.data.groups.task)
  assert.deepEqual(full.payload.data.groups.task.commands, ['sessions', 'send', 'get', 'cancel', 'events'])

  const desc = await executeCli(['task', '--describe'])
  assert.equal(desc.exitCode, EXIT_CODES.OK)
  assert.equal(desc.payload.data.group, 'task')
  assert.ok(desc.payload.data.commands.send.flags.includes('--prompt-file <path|->'))
  assert.ok(desc.payload.data.commands.send.flags.includes('--auto-start'))
})

test('parseLoopbackInstanceUrl SSRF 防护拒绝非回环主机、非法协议与 URL 凭据', () => {
  assert.throws(
    () => parseLoopbackInstanceUrl('http://192.168.1.55:3080/?token=abc'),
    (err) => err.code === 'OPERATION_FAILED' && err.details?.reason === 'NON_LOOPBACK_HOST',
  )
  assert.throws(
    () => parseLoopbackInstanceUrl('http://evil.example.com:3080/?token=abc'),
    (err) => err.code === 'OPERATION_FAILED' && err.details?.reason === 'NON_LOOPBACK_HOST',
  )
  assert.throws(
    () => parseLoopbackInstanceUrl('http://user:pass@127.0.0.1:3080/?token=abc'),
    (err) => err.code === 'OPERATION_FAILED' && err.details?.reason === 'URL_CREDENTIALS_FORBIDDEN',
  )
  assert.throws(
    () => parseLoopbackInstanceUrl('file:///etc/passwd'),
    (err) => err.code === 'OPERATION_FAILED' && err.details?.reason === 'UNSUPPORTED_PROTOCOL',
  )
  const ok = parseLoopbackInstanceUrl('http://127.0.0.1:41234/?token=secret-1')
  assert.equal(ok.origin, 'http://127.0.0.1:41234')
  assert.equal(ok.port, 41234)
  assert.equal(ok.token, 'secret-1')
})

test('dshx task 全场景：元数据透出、sessions、并发 send/get、auto-start、prompt-file、cancel、events 与零令牌泄露', async (t) => {
  const instCC = await createFakeDshInstance({
    label: 'dsh-cc',
    launchToken: 'tok-cc-never-leak-111',
    cookieValue: 'dsh-auth-cc=cookie-cc-never-leak-222',
    presets: [
      { id: 'standard', name: 'Standard', isDefault: true },
      { id: 'dsh-cc', name: 'Claude Code', isDefault: false },
    ],
    initialSessions: [
      { sessionId: 'cc-existing-1', running: false, agentAvailable: true, title: 'Existing CC', agentPreset: 'dsh-cc' },
      { sessionId: 'cc-cold-2', running: false, agentAvailable: false, title: 'Cold CC' },
    ],
  })
  const instDesign = await createFakeDshInstance({
    label: 'open-design',
    launchToken: 'tok-design-never-leak-333',
    cookieValue: 'dsh-auth-design=cookie-design-never-leak-444',
    presets: [
      { id: 'open-design', name: 'OpenDesign Senior Designer', isDefault: true },
    ],
  })
  const instStopped = await createFakeDshInstance({
    label: 'stopped-app',
    launchToken: 'tok-stopped-never-leak-555',
    cookieValue: 'dsh-auth-stopped=cookie-stopped-never-leak-666',
  })

  let stoppedIsRunning = false
  const home = 'C:\\Users\\test\\.dsh'
  const buildState = () => ({
    dshHome: home,
    profile: 'web',
    installed: ['0.3.0-rc.4'],
    channelPlans: { official: { installed: ['0.3.0-rc.4'] } },
    launchPresets: [
      {
        id: '1111111111111111',
        name: 'dsh-cc',
        version: '0.3.0-rc.4',
        profile: 'app-dsh-cc',
        backend: 'local',
        dshHome: home,
        sourceAppId: 'dsh-cc',
        sourceAppVersion: '1.0.0',
      },
      {
        id: '2222222222222222',
        name: 'OpenDesign',
        version: '0.3.0-rc.4',
        profile: 'app-open-design',
        backend: 'local',
        dshHome: home,
        sourceAppId: 'open-design',
        sourceAppVersion: '1.1.0',
      },
      {
        id: '3333333333333333',
        name: 'Meshy Studio',
        version: '0.3.0-rc.4',
        profile: 'app-meshy',
        backend: 'local',
        dshHome: home,
        sourceAppId: 'meshy',
        sourceAppVersion: '1.0.0',
      },
      {
        id: '4444444444444444',
        name: 'Remote Box',
        version: 'auto',
        profile: 'web',
        backend: 'ssh',
        connectionId: 'abcdef1234567890',
        remoteHome: '~/.dsh',
      },
      {
        id: '5555555555555555',
        name: 'Team Alpha',
        version: '0.3.0-rc.4',
        profile: 'app-alpha-1',
        backend: 'local',
        dshHome: home,
      },
      {
        id: '6666666666666666',
        name: 'Team Alpha',
        version: '0.3.0-rc.4',
        profile: 'app-alpha-2',
        backend: 'local',
        dshHome: home,
      },
    ],
    instances: [
      { version: '0.3.0-rc.4', profile: 'app-dsh-cc', home, backend: 'local', status: 'running', url: instCC.url },
      { version: '0.3.0-rc.4', profile: 'app-open-design', home, backend: 'local', status: 'running', url: instDesign.url },
      ...(stoppedIsRunning
        ? [{ version: '0.3.0-rc.4', profile: 'app-meshy', home, backend: 'local', status: 'running', url: instStopped.url }]
        : []),
    ],
  })

  const mgr = await createFakeManager({
    state: buildState,
    onStart: ({ launchId }) => {
      if (launchId === '3333333333333333') {
        stoppedIsRunning = true
        return { status: 'running', version: '0.3.0-rc.4', url: instStopped.url }
      }
      return { status: 'failed' }
    },
  })

  const tmpDir = mkdtempSync(join(tmpdir(), 'dshx-task-test-'))
  t.after(async () => {
    rmSync(tmpDir, { recursive: true, force: true })
    await Promise.all([mgr.close(), instCC.close(), instDesign.close(), instStopped.close()])
  })

  const baseFlags = ['--url', mgr.origin, '--token', mgr.managerToken]
  const secrets = [
    mgr.managerToken,
    instCC.token, 'cookie-cc-never-leak-222',
    instDesign.token, 'cookie-design-never-leak-444',
    instStopped.token, 'cookie-stopped-never-leak-666',
  ]
  const assertNoSecrets = (stdout) => {
    for (const s of secrets) {
      assert.equal(stdout.includes(s), false, `输出不得泄露敏感值 ${s}: ${stdout}`)
    }
    assert.doesNotMatch(stdout, /dsh-auth-[^=]+=[^\s"']+/i)
  }

  // 1. launch list 与 status 透出 sourceAppId / sourceAppVersion
  const launchList = await executeCli(['launch', 'list', ...baseFlags])
  assert.equal(launchList.exitCode, EXIT_CODES.OK)
  assertNoSecrets(launchList.stdout)
  const ccLaunch = launchList.payload.data.launches.find((l) => l.id === '1111111111111111')
  assert.equal(ccLaunch.sourceAppId, 'dsh-cc')
  assert.equal(ccLaunch.sourceAppVersion, '1.0.0')

  const statusRes = await executeCli(['status', ...baseFlags])
  assert.equal(statusRes.exitCode, EXIT_CODES.OK)
  assertNoSecrets(statusRes.stdout)
  const designLaunch = statusRes.payload.data.launches.find((l) => l.id === '2222222222222222')
  assert.equal(designLaunch.sourceAppId, 'open-design')
  assert.equal(designLaunch.sourceAppVersion, '1.1.0')

  // 2. task sessions（按 sourceAppId 匹配 + availablePresets + --only-live）
  const sessAll = await executeCli(['task', 'sessions', '--launch', 'dsh-cc', ...baseFlags])
  assert.equal(sessAll.exitCode, EXIT_CODES.OK, sessAll.stdout)
  assertNoSecrets(sessAll.stdout)
  assert.equal(sessAll.payload.data.sessions.length, 2)
  assert.equal(sessAll.payload.data.availablePresets.length, 2)
  assert.equal(sessAll.payload.data.availablePresets[1].id, 'dsh-cc')

  const sessLive = await executeCli(['task', 'sessions', 'dsh-cc', '--only-live', ...baseFlags])
  assert.equal(sessLive.exitCode, EXIT_CODES.OK)
  assert.equal(sessLive.payload.data.sessions.length, 1)
  assert.equal(sessLive.payload.data.sessions[0].sessionId, 'cc-existing-1')

  // 3. 默认拒发已停止实例（INSTANCE_STOPPED）
  const stoppedErr = await executeCli(['task', 'send', '--launch', 'meshy', '--prompt', 'build 3d cube', ...baseFlags])
  assert.equal(stoppedErr.exitCode, EXIT_CODES.OPERATION_FAILED)
  assert.equal(stoppedErr.payload.ok, false)
  assert.equal(stoppedErr.payload.code, 'INSTANCE_STOPPED')
  assert.equal(mgr.startCalls.length, 0)
  assertNoSecrets(stoppedErr.stdout)

  // 4. --auto-start + --wait + --prompt-file（多行文本无转义）
  const promptFile = join(tmpDir, 'prompt.txt')
  writeFileSync(promptFile, 'Line 1: build cube\nLine 2: "with quotes" & $vars', 'utf8')
  const autoStarted = await executeCli([
    'task', 'send',
    '--launch', 'meshy',
    '--prompt-file', promptFile,
    '--auto-start',
    '--wait',
    '--wait-ms', '5000',
    ...baseFlags,
  ])
  assert.equal(autoStarted.exitCode, EXIT_CODES.OK, autoStarted.stdout)
  assertNoSecrets(autoStarted.stdout)
  assert.equal(mgr.startCalls.length, 1)
  assert.equal(autoStarted.payload.data.autoStartedInstance, true)
  assert.equal(autoStarted.payload.data.status, 'completed')
  assert.match(autoStarted.payload.data.assistantText, /\[stopped-app:standard\] reply to: Line 1: build cube/)

  // 5. 多实例并行异步 send + 并发 get 互不串线
  const [sendA, sendB] = await Promise.all([
    executeCli(['task', 'send', '--launch', 'dsh-cc', '--preset', 'dsh-cc', '--prompt', 'task-for-cc', ...baseFlags]),
    executeCli(['task', 'send', '--launch', 'open-design', '--preset', 'open-design', '--prompt', 'task-for-design', ...baseFlags]),
  ])
  assert.equal(sendA.exitCode, EXIT_CODES.OK, sendA.stdout)
  assert.equal(sendB.exitCode, EXIT_CODES.OK, sendB.stdout)
  assertNoSecrets(sendA.stdout)
  assertNoSecrets(sendB.stdout)
  assert.equal(sendA.payload.data.status, 'running')
  assert.equal(sendB.payload.data.status, 'running')
  assert.equal(sendA.payload.data.launchId, '1111111111111111')
  assert.equal(sendB.payload.data.launchId, '2222222222222222')

  const [getA, getB] = await Promise.all([
    executeCli([
      'task', 'get',
      '--launch', sendA.payload.data.launchId,
      '--session', sendA.payload.data.sessionId,
      '--after-seq', String(sendA.payload.data.startCursor),
      '--wait-ms', '5000',
      ...baseFlags,
    ]),
    executeCli([
      'task', 'get',
      '--launch', sendB.payload.data.launchId,
      '--session', sendB.payload.data.sessionId,
      '--after-seq', String(sendB.payload.data.startCursor),
      '--wait-ms', '5000',
      ...baseFlags,
    ]),
  ])
  assert.equal(getA.exitCode, EXIT_CODES.OK, getA.stdout)
  assert.equal(getB.exitCode, EXIT_CODES.OK, getB.stdout)
  assertNoSecrets(getA.stdout)
  assertNoSecrets(getB.stdout)
  assert.equal(getA.payload.data.status, 'completed')
  assert.equal(getB.payload.data.status, 'completed')
  assert.match(getA.payload.data.assistantText, /\[dsh-cc:dsh-cc\] reply to: task-for-cc/)
  assert.match(getB.payload.data.assistantText, /\[open-design:open-design\] reply to: task-for-design/)

  // 6. task events 与 task cancel
  const evRes = await executeCli(['task', 'events', '--launch', 'dsh-cc', '--session', sendA.payload.data.sessionId, ...baseFlags])
  assert.equal(evRes.exitCode, EXIT_CODES.OK)
  assert.ok(evRes.payload.data.count >= 2)

  const cancelRes = await executeCli(['task', 'cancel', '--launch', 'dsh-cc', '--session', sendA.payload.data.sessionId, ...baseFlags])
  assert.equal(cancelRes.exitCode, EXIT_CODES.OK)
  assert.equal(cancelRes.payload.data.cancelled, true)

  // 7. 远程 backend → REMOTE_BACKEND_UNSUPPORTED
  const remoteErr = await executeCli(['task', 'sessions', '--launch', 'Remote Box', ...baseFlags])
  assert.equal(remoteErr.exitCode, EXIT_CODES.REMOTE_ERROR)
  assert.equal(remoteErr.payload.code, 'REMOTE_BACKEND_UNSUPPORTED')

  // 8. 重名目标 → TARGET_AMBIGUOUS + candidates[]；不存在 → TARGET_NOT_FOUND
  const ambigErr = await executeCli(['task', 'sessions', '--launch', 'Team Alpha', ...baseFlags])
  assert.equal(ambigErr.exitCode, EXIT_CODES.NOT_FOUND)
  assert.equal(ambigErr.payload.code, 'TARGET_AMBIGUOUS')
  assert.equal(ambigErr.payload.candidates.length, 2)

  const notFoundErr = await executeCli(['task', 'sessions', '--launch', 'nonexistent-app', ...baseFlags])
  assert.equal(notFoundErr.exitCode, EXIT_CODES.NOT_FOUND)
  assert.equal(notFoundErr.payload.code, 'TARGET_NOT_FOUND')
})

test('dshx task 故障与安全护栏：input_required、401 Cookie 刷新、SESSION_WRITER_HELD、DSH_API_UNSUPPORTED、SSRF、MANAGER_UNREACHABLE', async (t) => {
  const instInput = await createFakeDshInstance({
    label: 'approval-app',
    launchToken: 'tok-appr-1',
    cookieValue: 'dsh-auth-appr=secret-appr-1',
    behavior: { inputRequiredOnPrompt: ['approval'] },
  })
  const instRotating = await createFakeDshInstance({
    label: 'rotate-app',
    launchToken: 'tok-rot-v1',
    cookieValue: 'dsh-auth-rot=secret-rot-v1',
  })
  const instWriterHeld = await createFakeDshInstance({
    label: 'held-app',
    launchToken: 'tok-held-1',
    cookieValue: 'dsh-auth-held=secret-held-1',
    behavior: {
      failRpc: {
        'session/prompt': { code: 'session/writer-held', message: 'session writer is held by another instance' },
      },
    },
  })
  const instLegacy = await createFakeDshInstance({
    label: 'legacy-02x',
    launchToken: 'tok-old-1',
    cookieValue: 'dsh-auth-old=secret-old-1',
    unsupportedMethods: new Set(['session/list', 'session/wait']),
  })

  const home = 'C:\\Users\\test\\.dsh'
  let rotateStateReadsRemaining = 0
  const mgr = await createFakeManager({
    state: () => {
      let rotateUrl = instRotating.url
      if (rotateStateReadsRemaining > 0) {
        rotateStateReadsRemaining -= 1
        rotateUrl = `${instRotating.origin}/?token=tok-rot-v1`
      }
      return {
        dshHome: home,
        profile: 'web',
        installed: ['0.3.0-rc.4', '0.2.1'],
        launchPresets: [
          { id: 'aaaa111111111111', name: 'ApprovalApp', version: '0.3.0-rc.4', profile: 'p-appr', backend: 'local', dshHome: home },
          { id: 'bbbb222222222222', name: 'RotateApp', version: '0.3.0-rc.4', profile: 'p-rot', backend: 'local', dshHome: home },
          { id: 'cccc333333333333', name: 'HeldApp', version: '0.3.0-rc.4', profile: 'p-held', backend: 'local', dshHome: home },
          { id: 'dddd444444444444', name: 'LegacyApp', version: '0.2.1', profile: 'p-old', backend: 'local', dshHome: home },
          { id: 'eeee555555555555', name: 'SsrfApp', version: '0.3.0-rc.4', profile: 'p-ssrf', backend: 'local', dshHome: home },
        ],
        instances: [
          { version: '0.3.0-rc.4', profile: 'p-appr', home, backend: 'local', status: 'running', url: instInput.url },
          { version: '0.3.0-rc.4', profile: 'p-rot', home, backend: 'local', status: 'running', url: rotateUrl },
          { version: '0.3.0-rc.4', profile: 'p-held', home, backend: 'local', status: 'running', url: instWriterHeld.url },
          { version: '0.2.1', profile: 'p-old', home, backend: 'local', status: 'running', url: instLegacy.url },
          { version: '0.3.0-rc.4', profile: 'p-ssrf', home, backend: 'local', status: 'running', url: 'http://10.0.0.8:3080/?token=leak-me' },
        ],
      }
    },
  })

  t.after(async () => {
    await Promise.all([mgr.close(), instInput.close(), instRotating.close(), instWriterHeld.close(), instLegacy.close()])
  })

  const baseFlags = ['--url', mgr.origin, '--token', mgr.managerToken]

  // 1. input_required 暂停回报（绝不代签）
  const apprRes = await executeCli(['task', 'send', '--launch', 'ApprovalApp', '--prompt', 'delete file', '--wait', '--wait-ms', '3000', ...baseFlags])
  assert.equal(apprRes.exitCode, EXIT_CODES.OK, apprRes.stdout)
  assert.equal(apprRes.payload.data.status, 'input_required')
  assert.deepEqual(apprRes.payload.data.pendingInput, ['approval'])
  assert.match(apprRes.payload.data.actionHint, /ApprovalApp/)
  assert.equal(apprRes.stdout.includes('secret-appr-1'), false)

  // 2. 401 Cookie 过期自动刷新：先种入旧 cookie 缓存，随后实例轮换密钥，下一次请求先命中缓存旧 cookie 触发 401，
  //    再自动刷新 /api/state 拿到新 token、重换 Cookie 并重试成功。
  const { createClient } = await import('../src/cli/client.js')
  const { createTaskBridge } = await import('../src/cli/task-bridge.js')
  const directClient = await createClient({ url: mgr.origin, token: mgr.managerToken, timeoutMs: 5000 }, { autoStart: false })
  const bridge = createTaskBridge(directClient)
  const firstList = await bridge.listSessions({ target: 'RotateApp' })
  assert.equal(firstList.launchId, 'bbbb222222222222')
  // 实例换新密钥；让本次 sendTask 初始 /api/state 仍返回旧 token（命中旧 cookie 缓存触发 401），401 后重查 /api/state 即拿到新 token
  instRotating.rotateAuth('tok-rot-v2', 'dsh-auth-rot=secret-rot-v2')
  rotateStateReadsRemaining = 1
  const afterRotate = await bridge.sendTask({ target: 'RotateApp', prompt: 'after rotate', wait: true, waitMs: 3000 })
  assert.equal(afterRotate.status, 'completed')
  assert.match(afterRotate.assistantText, /reply to: after rotate/)
  assert.ok(instRotating.calls.some((c) => c.kind === 'rpc' && c.hasValidCookie === false), '应真实经历一次 401 后自动刷新 Cookie')

  // 3. session/writer-held → SESSION_WRITER_HELD
  const heldRes = await executeCli(['task', 'send', '--launch', 'HeldApp', '--prompt', 'hello', ...baseFlags])
  assert.equal(heldRes.exitCode, EXIT_CODES.OPERATION_FAILED)
  assert.equal(heldRes.payload.code, 'SESSION_WRITER_HELD')

  // 4. <0.3.0-rc.2 缺方法 → DSH_API_UNSUPPORTED
  const oldRes = await executeCli(['task', 'sessions', '--launch', 'LegacyApp', ...baseFlags])
  assert.equal(oldRes.exitCode, EXIT_CODES.OPERATION_FAILED)
  assert.equal(oldRes.payload.code, 'DSH_API_UNSUPPORTED')

  // 5. 非回环 URL 被 SSRF 防护拒绝且不泄露 token
  const ssrfRes = await executeCli(['task', 'sessions', '--launch', 'SsrfApp', ...baseFlags])
  assert.equal(ssrfRes.exitCode, EXIT_CODES.OPERATION_FAILED)
  assert.equal(ssrfRes.payload.details?.reason, 'NON_LOOPBACK_HOST')
  assert.equal(ssrfRes.stdout.includes('leak-me'), false)

  // 6. 管理器不可达 → MANAGER_UNREACHABLE（退出码 3）
  const unreachableRes = await executeCli(['task', 'sessions', '--url', 'http://127.0.0.1:1', '--no-auto-start', '--timeout', '1000'])
  assert.equal(unreachableRes.exitCode, EXIT_CODES.DAEMON_UNREACHABLE)
  assert.equal(unreachableRes.payload.code, 'MANAGER_UNREACHABLE')
})
