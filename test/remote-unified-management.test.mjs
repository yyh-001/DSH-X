import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createServer as createHttpServer } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'

import { isolateUserHome } from './isolated-home.mjs'

// 必须在导入任何 src/* 模块前完成用户目录隔离，否则 filemanager.js / settings.js 的模块级 APP_DIR 会锁定到真实用户目录！
const TEST_ROOT = mkdtempSync(join(tmpdir(), 'dsh-unified-remote-'))
const TEST_APP = isolateUserHome(TEST_ROOT)
mkdirSync(TEST_APP, { recursive: true })
const TEST_DATA = join(TEST_ROOT, 'data')
const TEST_LOCAL_HOME = join(TEST_ROOT, 'local-home')
// 预置一个假已装 DSH 0.2.1，使本地环境导入/导出无需联网
const FAKE_DSH_BIN = join(TEST_DATA, 'versions', '0.2.1', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
mkdirSync(join(TEST_DATA, 'versions', '0.2.1', 'node_modules', '@deepseek-ai', 'dsh', 'lib'), { recursive: true })
writeFileSync(FAKE_DSH_BIN, '// fake dsh\n')
writeFileSync(join(TEST_DATA, 'config.json'), JSON.stringify({ versions: ['0.2.1'] }))
writeFileSync(join(TEST_APP, 'settings.json'), JSON.stringify({
  dataDir: TEST_DATA,
  dshHome: TEST_LOCAL_HOME,
  profile: 'web',
  seedMarket: false,
}))
test.after(() => rmSync(TEST_ROOT, { recursive: true, force: true }))

const { CORE_VERSION } = await import('../src/app-version.js')
const { environmentEntries, environmentManifest } = await import('../src/environment-pack.js')
const { send: sendHttp } = await import('../src/routes/http.js')
const {
  buildForwardHeaders,
  createRemoteProxyRouter,
  filterResponseHeaders,
  isConnectionProxyRoute,
  normalizeRemoteHomeHeader,
  parseConnectionHeader,
  REMOTE_PROXY_ERROR,
  sanitizeRemoteError,
} = await import('../src/routes/remote-proxy.js')
const { createSessionsRouter, sshHomeKey } = await import('../src/routes/sessions.js')
const { getSshRemoteCore, stopAllSshRemoteCores } = await import('../src/ssh-core.js')
const { getWslRemoteCore, stopAllRemoteCores } = await import('../src/remote-core.js')
const { wslHomeKey } = await import('../src/wsl.js')
const { readZip, writeZip } = await import('../src/zip.js')

function makeMockRes() {
  return {
    statusCode: 0,
    headers: {},
    body: Buffer.alloc(0),
    writeHead(status, headers = {}) {
      this.statusCode = status
      this.headers = { ...headers }
    },
    end(payload = Buffer.alloc(0)) {
      this.body = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload))
    },
    json() {
      return JSON.parse(this.body.toString('utf8'))
    },
  }
}

async function freePort() {
  return new Promise((resolve) => {
    const probe = createNetServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address()
      probe.close(() => resolve(port))
    })
  })
}

function buildSampleDspack({ name = 'Remote Pack', dshVersion = '0.2.1', dependencies = { 'demo-plugin': '1.0.0' }, bundles = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'demo-plugin'] } = {}) {
  const manifest = environmentManifest({
    name,
    version: '1.0.0',
    description: 'offline sync test pack',
    dshVersion,
    list: { dependencies, bundles },
  })
  return writeZip(environmentEntries(manifest, []))
}

test('remote-proxy 纯函数：路由白名单、连接头解析、转发头脱敏、响应头过滤与错误脱敏', () => {
  // 所有设备作用域管理路由都应在白名单内
  const proxied = [
    '/api/environments',
    '/api/environments/create',
    '/api/environments/export-pack',
    '/api/environments/import/upload',
    '/api/versions/check',
    '/api/versions/sizes',
    '/api/install',
    '/api/uninstall',
    '/api/plugins',
    '/api/plugins/add',
    '/api/plugins/check-compatibility',
    '/api/mcp',
    '/api/mcp/save',
    '/api/skills',
    '/api/skills/create',
    '/api/packs',
    '/api/packs/toggle',
    '/api/launch-presets',
    '/api/launch-presets/remove',
    '/api/launch-log',
    '/api/launch-log/export',
    '/api/launch-log/clear',
    '/api/dsh-homes/add',
    '/api/profiles/create',
    '/api/storage/breakdown',
    '/api/plugin-profile',
    '/api/recover',
    '/api/recover/restore',
    '/api/profile-backups',
    '/api/profile-backups/restore',
    '/api/state',
  ]
  for (const path of proxied) {
    assert.equal(isConnectionProxyRoute(path), true, `应纳入代理白名单：${path}`)
  }

  // 全局市场、本机设置、连接管理、总览和桌面宿主能力不得被误代理
  const localOnly = [
    '/api/plugin-market',
    '/api/mcp-market',
    '/api/skill-market',
    '/api/settings',
    '/api/connections',
    '/api/remote/overview',
    '/api/remote/environments/push',
    '/api/remote/environments/pull',
    '/api/sessions',
    '/api/quit',
    '/api/desktop/notify',
  ]
  for (const path of localOnly) {
    assert.equal(isConnectionProxyRoute(path), false, `不应被代理：${path}`)
  }

  // x-dsh-connection 解析：空与 local 为本机，16 位十六进制有效，其余非法
  assert.deepEqual(parseConnectionHeader({}), { scoped: false, valid: true, connectionId: '', raw: '' })
  assert.deepEqual(parseConnectionHeader({ 'x-dsh-connection': 'local' }), { scoped: false, valid: true, connectionId: '', raw: '' })
  assert.deepEqual(parseConnectionHeader({ 'x-dsh-connection': 'LOCAL' }), { scoped: false, valid: true, connectionId: '', raw: '' })
  assert.deepEqual(parseConnectionHeader({ 'x-dsh-connection': '0123456789abcdef' }), {
    scoped: true, valid: true, connectionId: '0123456789abcdef', raw: '0123456789abcdef',
  })
  assert.equal(parseConnectionHeader({ 'x-dsh-connection': '../evil' }).valid, false)
  assert.equal(parseConnectionHeader({ 'x-dsh-connection': 'not-hex' }).valid, false)

  // x-dsh-home 规范化：识别 ssh://、wsl://、~/、POSIX 绝对路径，屏蔽 Windows 路径
  const connId = '0123456789abcdef'
  assert.equal(normalizeRemoteHomeHeader(encodeURIComponent(sshHomeKey(connId, '/srv/dsh')), { connectionId: connId }), '/srv/dsh')
  assert.equal(normalizeRemoteHomeHeader(encodeURIComponent(wslHomeKey('Ubuntu', '~/.dsh')), { identityHome: '/home/dev' }), '/home/dev/.dsh')
  assert.equal(normalizeRemoteHomeHeader(encodeURIComponent('~/.dsh'), { identityHome: '/home/alice' }), '/home/alice/.dsh')
  assert.equal(normalizeRemoteHomeHeader(encodeURIComponent('/opt/dsh-home')), '/opt/dsh-home')
  assert.equal(normalizeRemoteHomeHeader(encodeURIComponent('C:\\Users\\alice\\.dsh')), '')

  // buildForwardHeaders 必须剥离 x-dsh-connection / cookie / origin / host，保留 content-type / x-dsh-profile / x-dsh-home / x-dsh-launch-id
  const forwarded = buildForwardHeaders({
    'x-dsh-connection': connId,
    'x-dsh-launch-id': 'aaaa1111bbbb2222',
    cookie: 'dsh-x-manager-3780=secret',
    authorization: 'Bearer top-secret',
    origin: 'http://127.0.0.1:3780',
    host: '127.0.0.1:3780',
    'content-type': 'application/octet-stream',
    'x-dsh-home': encodeURIComponent('/srv/team-dsh'),
    'x-dsh-profile': 'dev-box',
    'x-dsh-pack-name': 'my-env',
  }, { connectionId: connId, identityHome: '/home/dev' })
  assert.equal('x-dsh-connection' in forwarded, false)
  assert.equal(forwarded['x-dsh-launch-id'], 'aaaa1111bbbb2222')
  assert.equal('cookie' in forwarded, false)
  assert.equal('authorization' in forwarded, false)
  assert.equal('origin' in forwarded, false)
  assert.equal('host' in forwarded, false)
  assert.equal(forwarded['content-type'], 'application/octet-stream')
  assert.equal(forwarded['x-dsh-home'], encodeURIComponent('/srv/team-dsh'))
  assert.equal(forwarded['x-dsh-profile'], 'dev-box')
  assert.equal(forwarded['x-dsh-pack-name'], 'my-env')

  // filterResponseHeaders 剥离 set-cookie，保留安全下载与元数据头
  const respHeaders = filterResponseHeaders({
    'set-cookie': 'dsh-x-session=leak; HttpOnly',
    'content-disposition': 'attachment; filename="env.dspack"',
    'x-dsh-export-meta': '%7B%7D',
    etag: '"abc"',
  })
  assert.equal('set-cookie' in respHeaders, false)
  assert.equal(respHeaders['content-disposition'], 'attachment; filename="env.dspack"')
  assert.equal(respHeaders['x-dsh-export-meta'], '%7B%7D')
  assert.equal(respHeaders.etag, '"abc"')

  // 错误脱敏：不泄露 token / password / sk- 密钥
  const cleanErr = sanitizeRemoteError(new Error('connect http://127.0.0.1:99/?token=abc123 password=mysecret sk-1234567890ab'))
  assert.doesNotMatch(cleanErr, /abc123|mysecret|sk-1234567890ab/)
  assert.match(cleanErr, /token=\*\*\*/)
  assert.match(cleanErr, /password=\*\*\*/)
  assert.match(cleanErr, /sk-\*\*\*/)
})

test('createRemoteProxyRouter 独立单测：二进制上传代理、旧版远端 404 降级与 awaiting-install 引导码', async () => {
  const connId = '0123456789abcdef'
  const conn = { id: connId, kind: 'ssh', name: 'BuildBox', host: '10.0.0.8', port: 22, username: 'ci' }
  const binaryUpload = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0xff, 0xfe, 0x80])
  const receivedBodies = []

  const mockCore = {
    running: true,
    async requestPayload(path, options) {
      if (path.startsWith('/api/environments/import/upload')) {
        receivedBodies.push({ path, body: options.body, headers: options.headers })
        return {
          status: 200,
          ok: true,
          contentType: 'application/json; charset=utf-8',
          headers: {},
          body: Buffer.from(JSON.stringify({ ok: true, token: 'tok-upload' })),
          text: JSON.stringify({ ok: true, token: 'tok-upload' }),
        }
      }
      return {
        status: 404,
        ok: false,
        contentType: 'application/json',
        headers: {},
        body: Buffer.from('{"error":"not found"}'),
        text: '{"error":"not found"}',
      }
    },
  }

  let throwNotPrepared = false
  const router = createRemoteProxyRouter({
    send: sendHttp,
    readJson: async (req) => {
      const chunks = []
      for await (const c of req) chunks.push(Buffer.from(c))
      return JSON.parse(Buffer.concat(chunks).toString('utf8'))
    },
    getConnections: () => [conn],
    getAppVersion: () => CORE_VERSION,
    getConnectionPrepares: () => new Map([[connId, { status: 'awaiting-install' }]]),
    findLiveCore: () => (throwNotPrepared ? null : mockCore),
    ensureRemoteCore: async () => {
      if (throwNotPrepared) {
        const err = new Error('等待确认安装')
        err.remoteProxyCode = REMOTE_PROXY_ERROR.REMOTE_NOT_PREPARED
        err.prepareStatus = 'awaiting-install'
        throw err
      }
      return { core: mockCore, home: '/home/ci/.dsh', identity: { home: '/home/ci', user: 'ci' } }
    },
    exportLocalEnvironment: async () => ({ ok: true, dshVersion: '0.2.1', plugins: 0, warnings: [] }),
    inspectLocalEnvironmentImport: async () => ({ ok: true, token: 't' }),
    importLocalEnvironment: async () => ({ ok: true, environment: { id: 'x', name: 'X', base: { dshVersion: '0.2.1', dependencies: {}, bundles: [] }, delta: { dependencies: {}, removed: [], bundlesAdded: [], bundlesRemoved: [] } } }),
  })

  // 1. 二进制上传通过 x-dsh-connection 透传，Buffer 逐字节不失真且剥离 x-dsh-connection
  const reqUpload = Readable.from([binaryUpload])
  reqUpload.method = 'POST'
  reqUpload.headers = {
    'x-dsh-connection': connId,
    'content-type': 'application/octet-stream',
    'x-dsh-pack-name': encodeURIComponent('demo-pack'),
    origin: 'http://127.0.0.1:3780',
  }
  const resUpload = makeMockRes()
  const handled = await router.handleConnectionScopedRequest({
    req: reqUpload,
    res: resUpload,
    url: new URL('http://127.0.0.1/api/environments/import/upload'),
  })
  assert.equal(handled, true)
  assert.equal(resUpload.statusCode, 200)
  assert.equal(receivedBodies.length, 1)
  assert.equal(Buffer.isBuffer(receivedBodies[0].body), true)
  assert.equal(receivedBodies[0].body.equals(binaryUpload), true)
  assert.equal('x-dsh-connection' in receivedBodies[0].headers, false)
  assert.equal('origin' in receivedBodies[0].headers, false)

  // 2. 旧版远端无 /api/environments/export-pack（返回 404）时 pull 返回 501 + remote-unsupported
  const reqPull = Readable.from([Buffer.from(JSON.stringify({ connectionId: connId, environmentId: 'old-env' }))])
  reqPull.method = 'POST'
  reqPull.headers = { 'content-type': 'application/json' }
  const resPull = makeMockRes()
  await router.handle({
    req: reqPull,
    res: resPull,
    url: new URL('http://127.0.0.1/api/remote/environments/pull'),
  })
  assert.equal(resPull.statusCode, 501)
  assert.equal(resPull.json().code, REMOTE_PROXY_ERROR.REMOTE_UNSUPPORTED)

  // 3. awaiting-install 状态返回 503 + remote-not-prepared + prepareStatus
  throwNotPrepared = true
  const reqWait = Readable.from([])
  reqWait.method = 'GET'
  reqWait.headers = { 'x-dsh-connection': connId }
  const resWait = makeMockRes()
  await router.handleConnectionScopedRequest({
    req: reqWait,
    res: resWait,
    url: new URL('http://127.0.0.1/api/environments'),
  })
  assert.equal(resWait.statusCode, 503)
  assert.equal(resWait.json().code, REMOTE_PROXY_ERROR.REMOTE_NOT_PREPARED)
  assert.equal(resWait.json().prepareStatus, 'awaiting-install')
})

test('createRemoteProxyRouter：多端互通设备作用域无损代理实例状态、启动项编辑与日志', async () => {
  const deviceId = 'fdev_0123456789ab'
  const calls = []
  const fed = {
    id: deviceId,
    name: 'Office PC',
    online: true,
    dshHome: 'C:\\Users\\office\\.dsh',
    requestPayload: async (path, options) => {
      calls.push({ path, options })
      if (path.startsWith('/api/launch-log') && options.method === 'GET') {
        return { ok: true, status: 200, contentType: 'application/json', headers: {}, body: Buffer.from(JSON.stringify({ id: 'abcdefabcdefabcd', text: '[remote] hello' })), text: '{"id":"abcdefabcdefabcd","text":"[remote] hello"}' }
      }
      return { ok: true, status: 200, contentType: 'application/json', headers: {}, body: Buffer.from(JSON.stringify({ ok: true, path })), text: JSON.stringify({ ok: true, path }) }
    },
  }
  const router = createRemoteProxyRouter({
    send: sendHttp,
    readJson: async (req) => {
      const chunks = []
      for await (const chunk of req) chunks.push(Buffer.from(chunk))
      return JSON.parse(Buffer.concat(chunks).toString('utf8'))
    },
    getConnections: () => [],
    getFederationDevice: (id) => (id === deviceId ? fed : null),
    ensureRemoteCore: async () => { throw new Error('互通设备不应走 WSL/SSH 远端 core') },
  })

  const request = async (path, { method = 'GET', body, headers = {} } = {}) => {
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
    req.method = method
    req.headers = { 'x-dsh-connection': deviceId, ...headers }
    const res = makeMockRes()
    const handled = await router.handleConnectionScopedRequest({ req, res, url: new URL(`http://127.0.0.1${path}`) })
    assert.equal(handled, true, `应由设备作用域代理处理：${path}`)
    return res
  }

  const stateRes = await request('/api/state')
  assert.equal(stateRes.statusCode, 200)
  assert.deepEqual(stateRes.json(), { ok: true, path: '/api/state' })
  assert.equal(calls.at(-1).options.method, 'GET')
  assert.equal('x-dsh-connection' in calls.at(-1).options.headers, false, '转发头必须剥离 x-dsh-connection 防自环')

  const saveRes = await request('/api/launch-presets', {
    method: 'POST',
    body: { id: 'abcdefabcdefabcd', name: 'Office DSH', environment: 'env_peer' },
    headers: { 'content-type': 'application/json' },
  })
  assert.equal(saveRes.statusCode, 200)
  const saveCall = calls.at(-1)
  assert.equal(saveCall.path, '/api/launch-presets')
  assert.equal(saveCall.options.method, 'POST')
  assert.equal(saveCall.options.headers['content-type'], 'application/json')
  assert.deepEqual(JSON.parse(saveCall.options.body.toString('utf8')), { id: 'abcdefabcdefabcd', name: 'Office DSH', environment: 'env_peer' })

  const logRes = await request('/api/launch-log?id=abcdefabcdefabcd')
  assert.equal(logRes.statusCode, 200)
  assert.equal(logRes.json().text, '[remote] hello')
  assert.equal(calls.at(-1).path, '/api/launch-log?id=abcdefabcdefabcd')
  assert.equal('x-dsh-connection' in calls.at(-1).options.headers, false)

  const clearRes = await request('/api/launch-log/clear', { method: 'POST', body: { id: 'abcdefabcdefabcd' }, headers: { 'content-type': 'application/json' } })
  assert.equal(clearRes.statusCode, 200)
  assert.equal(calls.at(-1).path, '/api/launch-log/clear')

  const exportReq = Readable.from([])
  exportReq.method = 'GET'
  exportReq.headers = { 'x-dsh-connection': deviceId }
  const exportRes = makeMockRes()
  assert.equal(await router.handleConnectionScopedRequest({ req: exportReq, res: exportRes, url: new URL('http://127.0.0.1/api/launch-log/export?id=abcdefabcdefabcd') }), true)
  assert.equal(calls.at(-1).path, '/api/launch-log/export?id=abcdefabcdefabcd')
})

test('routes/sessions: POST /api/sessions/open 支持 wsl:// 与 ssh:// 远端目录（聚焦运行中实例 / 启动匹配预设 / 校验护栏）', async () => {
  const sshConnId = '1111222233334444'
  const wslConnId = '5555666677778888'
  const sshKey = sshHomeKey(sshConnId, '/srv/dsh')
  const wslKey = wslHomeKey('Ubuntu', '~/.dsh')

  const openedUrls = []
  const startedCalls = []
  let activeInstances = [
    {
      version: '0.2.1',
      profile: 'web',
      home: sshKey,
      status: 'running',
      url: 'http://127.0.0.1:41234/?token=ssh-tok',
      backend: 'ssh',
      connectionId: sshConnId,
    },
  ]

  const presets = [
    {
      id: 'aaaa111122223333',
      name: 'Ubuntu 研发',
      version: 'auto',
      profile: 'dev',
      port: 0,
      backend: 'wsl',
      connectionId: wslConnId,
      wslDistro: 'Ubuntu',
      remoteHome: '~/.dsh',
      wslHome: '~/.dsh',
      environmentId: 'remote-dev-env',
    },
  ]

  let capturedScope = null
  const router = createSessionsRouter({
    send: sendHttp,
    fileManager: { samePath: (a, b) => a === b, pathKey: (p) => String(p), revealPath: async () => {} },
    loadSettings: async () => ({
      dshHomeNames: {},
      launchPresets: presets,
      connections: [
        { id: sshConnId, kind: 'ssh', name: 'Prod', host: '10.0.0.5', port: 22, username: 'dev' },
        { id: wslConnId, kind: 'wsl', name: 'Ubuntu', wslDistro: 'Ubuntu' },
      ],
      remoteDshHomes: [
        { id: 'aaaa000011112222', kind: 'ssh', connectionId: sshConnId, remoteHome: '/srv/dsh', name: 'Prod Data' },
        { id: 'bbbb000011112222', kind: 'wsl', connectionId: wslConnId, wslDistro: 'Ubuntu', remoteHome: '~/.dsh', name: 'Ubuntu Data' },
        { id: 'cccc000011112222', kind: 'ssh', connectionId: sshConnId, remoteHome: '/srv/no-preset', name: 'Unbound' },
      ],
    }),
    loadConfig: async () => ({ versions: [] }),
    knownHomes: () => [],
    defaultHome: () => 'C:\\unused',
    getProfileName: () => 'web',
    getWslSettings: () => ({ defaultDistro: 'Ubuntu', defaultHome: '~/.dsh' }),
    getConnectionRuntime: () => new Map(),
    environmentStore: () => ({ list: () => [] }),
    instanceList: () => activeInstances,
    listProfiles: () => ['web'],
    remoteCoreForSsh: async () => { throw new Error('unused') },
    remoteCoreForTarget: async () => { throw new Error('unused') },
    presetScope: (entry) => ({
      backend: entry.backend,
      home: wslHomeKey(entry.wslDistro, entry.remoteHome),
      wslDistro: entry.wslDistro,
      wslHome: entry.remoteHome,
      connectionId: entry.connectionId,
    }),
    resolvePresetVersion: () => 'auto',
    launchScope: {
      run: async (scope, fn) => {
        capturedScope = scope
        return fn()
      },
    },
    start: async (version, profile) => {
      startedCalls.push({ version, profile })
      const url = 'http://127.0.0.1:45678/?token=wsl-tok'
      activeInstances = [
        ...activeInstances,
        { version: '0.2.1', profile, home: wslKey, status: 'running', url, backend: 'wsl', connectionId: wslConnId },
      ]
      return { url }
    },
    stop: async () => {},
    openLocalUrl: async (url) => { openedUrls.push(url) },
    pushLog: () => {},
  })

  // 1. 已运行的 SSH 远端实例：直接聚焦隧道 URL，不重复拉起
  const focusRes = makeMockRes()
  await router.handle({
    req: { method: 'POST' },
    res: focusRes,
    url: new URL('http://127.0.0.1/api/sessions/open'),
    body: { home: sshKey, sessionId: 'sess-ssh-1' },
  })
  assert.equal(focusRes.statusCode, 200)
  assert.deepEqual(focusRes.json(), {
    ok: true,
    mode: 'focused',
    sessionId: 'sess-ssh-1',
    url: 'http://127.0.0.1:41234/?token=ssh-tok',
    remote: true,
    connectionId: sshConnId,
    home: sshKey,
  })
  assert.deepEqual(openedUrls, ['http://127.0.0.1:41234/?token=ssh-tok'])

  // 2. 未运行的 WSL 远端目录：匹配远端启动项并带上 launchId 拉起，然后打开 URL
  const startRes = makeMockRes()
  await router.handle({
    req: { method: 'POST' },
    res: startRes,
    url: new URL('http://127.0.0.1/api/sessions/open'),
    body: { home: wslKey, sessionId: 'sess-wsl-2' },
  })
  assert.equal(startRes.statusCode, 200)
  assert.deepEqual(startRes.json(), {
    ok: true,
    mode: 'started',
    sessionId: 'sess-wsl-2',
    url: 'http://127.0.0.1:45678/?token=wsl-tok',
    remote: true,
    connectionId: wslConnId,
    home: wslKey,
  })
  assert.equal(capturedScope.launchId, 'aaaa111122223333')
  assert.deepEqual(startedCalls, [{ version: 'auto', profile: 'dev' }])
  assert.equal(openedUrls.at(-1), 'http://127.0.0.1:45678/?token=wsl-tok')

  // 3. remoteHomeEntries 透出远端预设绑定的 environmentId
  const remotes = await router.remoteHomeEntries()
  const wslEntry = remotes.find((r) => r.home === wslKey)
  assert.equal(wslEntry.presets[0].environmentId, 'remote-dev-env')

  // 4. 已归档会话拒绝打开
  const archivedRes = makeMockRes()
  await router.handle({
    req: { method: 'POST' },
    res: archivedRes,
    url: new URL('http://127.0.0.1/api/sessions/open'),
    body: { home: sshKey, sessionId: 'sess-arch', archived: true },
  })
  assert.equal(archivedRes.statusCode, 400)
  assert.match(archivedRes.json().error, /已归档/)

  // 5. 未登记远端目录拒绝打开
  const unknownRes = makeMockRes()
  await router.handle({
    req: { method: 'POST' },
    res: unknownRes,
    url: new URL('http://127.0.0.1/api/sessions/open'),
    body: { home: 'wsl://Missing/~%2F.dsh', sessionId: 'x' },
  })
  assert.equal(unknownRes.statusCode, 400)
  assert.match(unknownRes.json().error, /未登记|已登记/)

  // 6. 已登记但无启动项也无运行实例的远端目录返回清晰提示
  const noPresetRes = makeMockRes()
  await router.handle({
    req: { method: 'POST' },
    res: noPresetRes,
    url: new URL('http://127.0.0.1/api/sessions/open'),
    body: { home: sshHomeKey(sshConnId, '/srv/no-preset'), sessionId: 'x' },
  })
  assert.equal(noPresetRes.statusCode, 400)
  assert.match(noPresetRes.json().error, /启动项/)
})

test('端到端集成（离线模拟远端 HTTP core）：x-dsh-connection 代理、二进制无损透传、overview 零阻塞、push/pull 镜像同步、远端预设 environmentId 与外观设置', async (t) => {
  const app = TEST_APP

  // 模拟一个完整的远端 dsh-x-core HTTP 服务器（同时模拟远端 dsh 实例端口）
  const remoteSeenRequests = []
  const remoteUploadedPacks = []
  const remoteStartBodies = []
  const remoteDshPort = await freePort()
  const remoteDshServer = createHttpServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end('<html>remote dsh</html>')
  })
  await new Promise((resolve) => remoteDshServer.listen(remoteDshPort, '127.0.0.1', resolve))

  const remotePullPackBytes = buildSampleDspack({
    name: 'Cloud GPU Preset',
    dshVersion: '0.2.1',
    dependencies: { 'remote-plugin-a': '2.3.4' },
    bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'remote-plugin-a'],
  })
  const remoteBinaryBlob = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x80, 0xfe, 0xff, 0x11, 0x22])

  const remoteCoreServer = createHttpServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1')
    if (reqUrl.pathname === '/' && reqUrl.searchParams.get('token')) {
      res.writeHead(303, { 'set-cookie': 'dsh-x-remote-sess=ok-cookie; Path=/' })
      res.end()
      return
    }
    const chunks = []
    for await (const c of req) chunks.push(Buffer.from(c))
    const rawBody = Buffer.concat(chunks)
    remoteSeenRequests.push({
      method: req.method,
      path: reqUrl.pathname + reqUrl.search,
      headers: { ...req.headers },
      body: rawBody,
    })

    if (req.method === 'POST' && reqUrl.pathname === '/api/settings') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      return
    }
    if (req.method === 'GET' && reqUrl.pathname === '/api/state') {
      res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'should-not-leak=1' })
      res.end(JSON.stringify({
        installed: ['0.2.1', '0.2.0'],
        profiles: ['web', 'gpu'],
        instances: [{ version: '0.2.1', profile: 'web', status: 'running', url: `http://127.0.0.1:${remoteDshPort}/?token=r-dsh` }],
        dshHome: '/home/dev/.dsh',
      }))
      return
    }
    if (req.method === 'GET' && reqUrl.pathname === '/api/environments') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        environments: [
          { id: 'remote-env-1', name: 'Remote GPU', dshVersion: '0.2.1', updateChannel: 'official', plugins: [], bundles: [], usedBy: [], applied: [] },
          { id: 'remote-env-2', name: 'Remote Bench', dshVersion: '0.2.0', updateChannel: 'official', plugins: [], bundles: [], usedBy: [], applied: [] },
        ],
        limits: { nameMax: 48 },
        defaults: { packVersion: '1.0.0' },
        builtin: [],
      }))
      return
    }
    if (req.method === 'GET' && (reqUrl.pathname === '/api/mcp' || reqUrl.pathname === '/api/skills' || reqUrl.pathname === '/api/plugins' || reqUrl.pathname === '/api/storage/breakdown' || reqUrl.pathname === '/api/plugin-profile' || reqUrl.pathname === '/api/recover' || reqUrl.pathname === '/api/profile-backups')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        ok: true,
        fromRemote: true,
        pathname: reqUrl.pathname,
        query: reqUrl.search,
        homeHeader: req.headers['x-dsh-home'] || '',
        profileHeader: req.headers['x-dsh-profile'] || '',
        hasConnHeader: 'x-dsh-connection' in req.headers,
        hasOriginHeader: 'origin' in req.headers,
      }))
      return
    }
    if (req.method === 'POST' && reqUrl.pathname === '/api/environments/export-pack') {
      const parsed = rawBody.length ? JSON.parse(rawBody.toString('utf8')) : {}
      if (parsed.id === 'binary-probe') {
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-disposition': 'attachment; filename="probe.dspack"',
          'x-dsh-export-meta': encodeURIComponent(JSON.stringify({ dshVersion: '0.2.1', plugins: 0, warnings: [] })),
        })
        res.end(remoteBinaryBlob)
        return
      }
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-disposition': 'attachment; filename="remote-env-1.dspack"',
        'x-dsh-export-meta': encodeURIComponent(JSON.stringify({ dshVersion: '0.2.1', plugins: 1, warnings: ['remote-note'] })),
      })
      res.end(remotePullPackBytes)
      return
    }
    if (req.method === 'POST' && reqUrl.pathname === '/api/environments/import/upload') {
      remoteUploadedPacks.push({
        query: reqUrl.search,
        contentType: req.headers['content-type'] || '',
        body: rawBody,
      })
      // 校验推送过来的确实是合法 .dspack ZIP，含 dspack.json 与 manifest.json
      const { entries: zipEntries } = readZip(rawBody)
      const manifestEntry = zipEntries.find((entry) => entry.name === 'manifest.json')
      const manifest = manifestEntry ? JSON.parse(manifestEntry.data.toString('utf8')) : {}
      const requestedName = reqUrl.searchParams.get('name') || manifest.displayName || 'Imported'
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        ok: true,
        environment: { id: 'remote-created-1', name: requestedName, dshVersion: manifest.dshVersion || '0.2.1' },
        summary: {
          id: 'remote-created-1',
          name: requestedName,
          dshVersion: manifest.dshVersion || '0.2.1',
          pluginCount: Object.keys(manifest.dependencies || {}).length,
        },
        warnings: [],
      }))
      return
    }
    if (req.method === 'POST' && reqUrl.pathname === '/api/start') {
      const parsed = rawBody.length ? JSON.parse(rawBody.toString('utf8')) : {}
      remoteStartBodies.push(parsed)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ url: `http://127.0.0.1:${remoteDshPort}/?token=r-dsh` }))
      return
    }
    if (req.method === 'POST' && (reqUrl.pathname === '/api/stop' || reqUrl.pathname === '/api/quit')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'remote not found' }))
  })
  await new Promise((resolve) => remoteCoreServer.listen(0, '127.0.0.1', resolve))
  const remoteCorePort = remoteCoreServer.address().port

  const serverPort = await freePort()
  const savedPort = process.env.PORT
  process.env.PORT = String(serverPort)
  const server = await import('../src/server.js')
  const origin = await server.startServer()

  t.after(async () => {
    await server.stopAll()
    await stopAllRemoteCores()
    await stopAllSshRemoteCores()
    remoteCoreServer.closeAllConnections?.()
    await new Promise((resolve) => remoteCoreServer.close(resolve))
    remoteDshServer.closeAllConnections?.()
    await new Promise((resolve) => remoteDshServer.close(resolve))
    if (savedPort === undefined) delete process.env.PORT
    else process.env.PORT = savedPort
  })

  const call = async (path, { method = 'GET', body, headers = {}, raw = false } = {}) => {
    const reqHeaders = { origin, ...headers }
    let payload
    if (body !== undefined) {
      if (Buffer.isBuffer(body)) {
        payload = body
      } else {
        reqHeaders['content-type'] = reqHeaders['content-type'] || 'application/json'
        payload = JSON.stringify(body)
      }
    }
    const response = await fetch(origin + path, {
      method,
      headers: reqHeaders,
      ...(payload !== undefined ? { body: payload } : {}),
    })
    if (raw) return { response, buffer: Buffer.from(await response.arrayBuffer()) }
    return { response, data: await response.json() }
  }

  // 1. 保存 3 条连接：在线 SSH、未安装 core 的 SSH、离线不可达 SSH，以及 1 条在线 WSL
  const sshOnline = (await call('/api/connections', {
    method: 'POST',
    body: { kind: 'ssh', name: 'GPU 主机', host: '10.0.0.10', port: 22, username: 'dev', authType: 'password', password: 'super-secret-password' },
  })).data.connection
  const sshUnprepared = (await call('/api/connections', {
    method: 'POST',
    body: { kind: 'ssh', name: '新服务器', host: '10.0.0.11', port: 22, username: 'ops', authType: 'password' },
  })).data.connection
  const sshOffline = (await call('/api/connections', {
    method: 'POST',
    body: { kind: 'ssh', name: '离线主机', host: '10.0.0.12', port: 22, username: 'ops', authType: 'password' },
  })).data.connection
  const wslOnline = (await call('/api/connections', {
    method: 'POST',
    body: { kind: 'wsl', name: 'Ubuntu 开发机', wslDistro: 'Ubuntu', wslUser: 'alice' },
  })).data.connection

  // 预置在线 SSH core 与在线 WSL core 指向本地 mock HTTP server（零真实 SSH/WSL 调用）
  const onlineSshCore = getSshRemoteCore({
    connection: sshOnline,
    version: CORE_VERSION,
    backend: {
      hostKeyFingerprint: '',
      resolveIdentity: async () => ({ user: 'dev', home: '/home/dev' }),
      openTunnel: async (port) => ({ port, close: () => {} }),
      disposeAndWait: async () => {},
    },
  })
  onlineSshCore.child = new EventEmitter()
  onlineSshCore.port = remoteCorePort
  onlineSshCore.baseUrl = `http://127.0.0.1:${remoteCorePort}`
  onlineSshCore.token = 'mock-ssh-tok'
  onlineSshCore._installed = true

  const unpreparedCore = getSshRemoteCore({
    connection: sshUnprepared,
    version: CORE_VERSION,
    backend: {
      resolveIdentity: async () => ({ user: 'ops', home: '/home/ops' }),
      exec: async () => ({ ok: true, stdout: '' }),
      disposeAndWait: async () => {},
    },
  })
  unpreparedCore.inspectInstall = async () => ({ installed: false, root: '/home/ops/.dsh-x/ssh-core', identity: { user: 'ops', home: '/home/ops' } })

  const offlineCore = getSshRemoteCore({
    connection: sshOffline,
    version: CORE_VERSION,
    backend: { disposeAndWait: async () => {} },
  })
  offlineCore.inspectInstall = async () => {
    const err = new Error('SSH failed with password=leak-me-123 token=secret-tok-999')
    err.reasonCode = 'ssh-unreachable'
    throw err
  }

  const onlineWslCore = getWslRemoteCore({
    distro: 'Ubuntu',
    user: 'alice',
    version: CORE_VERSION,
    backend: {
      resolveIdentity: async () => ({ user: 'alice', home: '/home/alice' }),
    },
  })
  onlineWslCore.child = new EventEmitter()
  onlineWslCore.port = remoteCorePort
  onlineWslCore.baseUrl = `http://127.0.0.1:${remoteCorePort}`
  onlineWslCore.token = 'mock-wsl-tok'
  onlineWslCore._installed = true

  // 2. 安全校验：非法 connectionId -> 400；未知连接 -> 404；local -> 走本机
  const badId = await call('/api/environments', { headers: { 'x-dsh-connection': '../bad!' } })
  assert.equal(badId.response.status, 400)
  assert.equal(badId.data.code, REMOTE_PROXY_ERROR.INVALID_CONNECTION_ID)

  const missingConn = await call('/api/environments', { headers: { 'x-dsh-connection': 'deadbeefdeadbeef' } })
  assert.equal(missingConn.response.status, 404)
  assert.equal(missingConn.data.code, REMOTE_PROXY_ERROR.CONNECTION_NOT_FOUND)

  const localScope = await call('/api/environments', { headers: { 'x-dsh-connection': 'local' } })
  assert.equal(localScope.response.status, 200)
  assert.equal(Array.isArray(localScope.data.environments), true)

  // 未准备好的设备 -> 503 remote-not-prepared（不静默自动安装）
  const notPrep = await call('/api/environments', { headers: { 'x-dsh-connection': sshUnprepared.id } })
  assert.equal(notPrep.response.status, 503)
  assert.equal(notPrep.data.code, REMOTE_PROXY_ERROR.REMOTE_NOT_PREPARED)

  // 离线不可达设备 -> 503 remote-offline，且敏感信息必须脱敏
  const offRes = await call('/api/environments', { headers: { 'x-dsh-connection': sshOffline.id } })
  assert.equal(offRes.response.status, 503)
  assert.equal(offRes.data.code, REMOTE_PROXY_ERROR.REMOTE_OFFLINE)
  assert.equal(offRes.data.reasonCode, 'ssh-unreachable')
  assert.doesNotMatch(offRes.data.error, /leak-me-123|secret-tok-999/)

  // 3. 完整管理路由通过 x-dsh-connection 代理到 SSH 与 WSL 远端 core，剥离循环/鉴权头并保留 x-dsh-home / x-dsh-profile / query
  const remEnvs = await call('/api/environments', { headers: { 'x-dsh-connection': sshOnline.id } })
  assert.equal(remEnvs.response.status, 200)
  assert.equal(remEnvs.data.environments.length, 2)
  assert.equal(remEnvs.data.environments[0].id, 'remote-env-1')

  const remState = await call('/api/state', { headers: { 'x-dsh-connection': sshOnline.id } })
  assert.equal(remState.response.status, 200)
  assert.equal(remState.response.headers.get('set-cookie'), null, '不得把远端 set-cookie 泄露给本机浏览器')
  assert.deepEqual(remState.data.installed, ['0.2.1', '0.2.0'])

  for (const path of [
    '/api/mcp?profile=gpu',
    '/api/skills?profile=gpu',
    '/api/plugins?profile=gpu',
    '/api/storage/breakdown?version=0.2.1&profile=gpu',
    '/api/plugin-profile?version=0.2.1&profile=gpu',
    '/api/recover?profile=gpu',
    '/api/profile-backups?profile=gpu',
  ]) {
    const res = await call(path, {
      headers: {
        'x-dsh-connection': wslOnline.id,
        'x-dsh-home': encodeURIComponent('/srv/team-dsh'),
        'x-dsh-profile': 'gpu',
      },
    })
    assert.equal(res.response.status, 200, path)
    assert.equal(res.data.fromRemote, true, path)
    assert.equal(res.data.hasConnHeader, false, `${path} 转发前必须剥离 x-dsh-connection 防止自环`)
    assert.equal(res.data.hasOriginHeader, false, `${path} 转发前必须剥离本机 Origin 避免远端 403`)
    assert.equal(res.data.homeHeader, encodeURIComponent('/srv/team-dsh'), `${path} 保留 POSIX x-dsh-home`)
    assert.equal(res.data.profileHeader, 'gpu', `${path} 保留 x-dsh-profile`)
  }

  // 二进制 .dspack 经 x-dsh-connection 透传下载，字节逐位一致
  const binDownload = await call('/api/environments/export-pack', {
    method: 'POST',
    headers: { 'x-dsh-connection': sshOnline.id },
    body: { id: 'binary-probe' },
    raw: true,
  })
  assert.equal(binDownload.response.status, 200)
  assert.equal(binDownload.buffer.equals(remoteBinaryBlob), true, '二进制 .dspack 下载响应不得被 UTF-8 损坏')
  assert.match(binDownload.response.headers.get('content-disposition') || '', /probe\.dspack/)

  // 4. GET /api/remote/overview：零阻塞（即使包含离线不可达主机），命中已缓存计数，且不泄露凭据
  const t0 = Date.now()
  const overview = await call('/api/remote/overview?probe=0')
  const elapsed = Date.now() - t0
  assert.equal(overview.response.status, 200)
  assert.ok(elapsed < 1000, `overview 不应阻塞等待离线主机（耗时 ${elapsed}ms）`)
  assert.equal(overview.data.ok, true)
  const sshSummary = overview.data.connections.find((c) => c.id === sshOnline.id)
  const offSummary = overview.data.connections.find((c) => c.id === sshOffline.id)
  assert.equal(sshSummary.ready, true)
  assert.equal(sshSummary.runningCore, true)
  assert.equal(sshSummary.counts.environments, 2)
  assert.equal(sshSummary.counts.versions, 2)
  assert.equal(sshSummary.counts.profiles, 2)
  assert.equal(offSummary.ready, false)
  assert.equal(offSummary.runningCore, false)
  assert.doesNotMatch(JSON.stringify(overview.data), /super-secret-password|passwordSecret|mock-ssh-tok/)

  // 5. 跨设备环境镜像推送（本机 -> 远端）与拉取（远端 -> 本机）
  const createdLocal = await call('/api/environments/create', {
    method: 'POST',
    body: { name: '本地主工作区', dshVersion: '0.2.1' },
  })
  assert.equal(createdLocal.response.status, 200)
  const localEnvId = createdLocal.data.environment.id
  await call('/api/environments/plugins/add', {
    method: 'POST',
    body: { id: localEnvId, spec: 'demo-local-plug@1.2.3' },
  })

  const pushed = await call('/api/remote/environments/push', {
    method: 'POST',
    body: { connectionId: sshOnline.id, environmentId: localEnvId, name: '推到云端副本' },
  })
  assert.equal(pushed.response.status, 200, JSON.stringify(pushed.data))
  assert.equal(pushed.data.ok, true)
  assert.equal(pushed.data.direction, 'push')
  assert.equal(pushed.data.environment.id, 'remote-created-1')
  assert.equal(pushed.data.environment.name, '推到云端副本')
  assert.equal(pushed.data.environment.dshVersion, '0.2.1')
  assert.equal(pushed.data.environment.pluginCount, 1)
  assert.equal(remoteUploadedPacks.length, 1)
  const { entries: pushedZipEntries } = readZip(remoteUploadedPacks[0].body)
  const pushedManifest = JSON.parse(pushedZipEntries.find((e) => e.name === 'manifest.json').data.toString('utf8'))
  assert.equal(pushedManifest.dshVersion, '0.2.1')
  assert.equal(pushedManifest.dependencies['demo-local-plug'], '1.2.3')

  const pulled = await call('/api/remote/environments/pull', {
    method: 'POST',
    body: { connectionId: sshOnline.id, environmentId: 'remote-env-1', name: '从云端拉回副本' },
  })
  assert.equal(pulled.response.status, 200, JSON.stringify(pulled.data))
  assert.equal(pulled.data.ok, true)
  assert.equal(pulled.data.direction, 'pull')
  assert.equal(pulled.data.environment.name, '从云端拉回副本')
  assert.equal(pulled.data.environment.dshVersion, '0.2.1')
  assert.equal(pulled.data.environment.pluginCount, 1)
  assert.ok(pulled.data.warnings.includes('remote-note'))
  const localEnvsAfterPull = (await call('/api/environments')).data.environments
  const pulledLocal = localEnvsAfterPull.find((e) => e.id === pulled.data.environment.id)
  assert.ok(pulledLocal, '拉取后的环境应落地到本地 EnvironmentStore')
  assert.ok(pulledLocal.plugins.some((p) => p.name === 'remote-plugin-a' && p.spec === '2.3.4'))

  // 6. 远端启动项保存 environmentId 并在远端启动时透传到远端 /api/start
  const badPreset = await call('/api/launch-presets', {
    method: 'POST',
    body: {
      name: '坏环境ID',
      version: 'auto',
      profile: 'web',
      backend: 'ssh',
      connectionId: sshOnline.id,
      remoteHome: '/srv/dsh',
      environmentId: '../evil',
    },
  })
  assert.equal(badPreset.response.status, 500)
  assert.match(badPreset.data.error, /远端实例 id 不合法/)

  const savedPreset = await call('/api/launch-presets', {
    method: 'POST',
    body: {
      name: 'GPU 远程工作站',
      version: 'auto',
      profile: 'web',
      backend: 'ssh',
      connectionId: sshOnline.id,
      remoteHome: '/srv/dsh',
      environmentId: 'remote-env-1',
    },
  })
  assert.equal(savedPreset.response.status, 200, JSON.stringify(savedPreset.data))
  const presetEntry = savedPreset.data.entry
  assert.equal(presetEntry.environmentId, 'remote-env-1')
  assert.equal('environment' in presetEntry, false, '远端启动项不污染本机 environment 字段')

  // 编辑其它字段时保留 environmentId
  const renamedPreset = await call('/api/launch-presets', {
    method: 'POST',
    body: { ...presetEntry, name: 'GPU 远程工作站 2' },
  })
  assert.equal(renamedPreset.data.entry.environmentId, 'remote-env-1')

  // 启动该 SSH 启动项：应把 environmentId 透传给远端 core 的 /api/start
  const startedRemote = await call('/api/start', {
    method: 'POST',
    headers: { 'x-dsh-launch-id': presetEntry.id },
    body: { version: 'auto', profile: 'web' },
  })
  assert.equal(startedRemote.response.status, 200, JSON.stringify(startedRemote.data))
  assert.equal(remoteStartBodies.length, 1)
  assert.equal(remoteStartBodies[0].environmentId, 'remote-env-1')
  assert.equal(remoteStartBodies[0].version, '0.2.1')

  // 启动后 overview 应准确统计 runningInstances=1
  const overviewRunning = await call('/api/remote/overview?probe=0')
  assert.equal(overviewRunning.data.connections.find((c) => c.id === sshOnline.id).runningInstances, 1)

  // 通过 /api/sessions/open 打开这个运行中的远端 SSH 会话目录（启用内部标签能力 + 注入假 host，避免弹系统浏览器）
  const savedAppWindow = process.env.DSH_APP_WINDOW
  const savedInternalTabs = process.env.DSH_INTERNAL_TABS
  process.env.DSH_APP_WINDOW = '1'
  process.env.DSH_INTERNAL_TABS = '1'
  const openedTabs = []
  server.setHost({
    openTab: (tab) => openedTabs.push(tab),
    openWindow: (url) => openedTabs.push({ url }),
    onWake: async () => {},
    exit: () => {},
    notify: () => {},
  })
  try {
    const openRemoteSess = await call('/api/sessions/open', {
      method: 'POST',
      body: { home: sshHomeKey(sshOnline.id, '/srv/dsh'), sessionId: 'sess-live-1' },
    })
    assert.equal(openRemoteSess.response.status, 200, JSON.stringify(openRemoteSess.data))
    assert.equal(openRemoteSess.data.ok, true)
    assert.equal(openRemoteSess.data.mode, 'focused')
    assert.equal(openRemoteSess.data.remote, true)
    assert.equal(openRemoteSess.data.url, startedRemote.data.url)
    assert.equal(openedTabs.length, 1, '聚焦远端实例应把本地隧道地址交给外壳打开')
    assert.equal(openedTabs[0].url, startedRemote.data.url)
  } finally {
    if (savedAppWindow === undefined) delete process.env.DSH_APP_WINDOW
    else process.env.DSH_APP_WINDOW = savedAppWindow
    if (savedInternalTabs === undefined) delete process.env.DSH_INTERNAL_TABS
    else process.env.DSH_INTERNAL_TABS = savedInternalTabs
  }

  // 7. 新外观设置接线：themePreset / fontPreset / fontScale（默认值、保存持久化、脏值回退、state.appearance 与 HTML 占位符）
  const initialSettings = await call('/api/settings')
  assert.equal(initialSettings.response.status, 200)
  assert.equal(initialSettings.data.themePreset, 'ocean')
  assert.equal(initialSettings.data.fontPreset, 'system')
  assert.equal(initialSettings.data.fontScale, 'default')

  const updatedSettings = await call('/api/settings', {
    method: 'POST',
    body: { themePreset: 'forest', fontPreset: 'editorial', fontScale: 'comfortable' },
  })
  assert.equal(updatedSettings.response.status, 200)
  assert.equal(updatedSettings.data.themePreset, 'forest')
  assert.equal(updatedSettings.data.fontPreset, 'editorial')
  assert.equal(updatedSettings.data.fontScale, 'comfortable')

  const persisted = JSON.parse(readFileSync(join(app, 'settings.json'), 'utf8'))
  assert.equal(persisted.themePreset, 'forest')
  assert.equal(persisted.fontPreset, 'editorial')
  assert.equal(persisted.fontScale, 'comfortable')

  const stateNow = await call('/api/state')
  assert.equal(stateNow.data.appearance.themePreset, 'forest')
  assert.equal(stateNow.data.appearance.fontPreset, 'editorial')
  assert.equal(stateNow.data.appearance.fontScale, 'comfortable')

  // 验证 / 与 /booting HTML 不残留 __APP_THEME_PRESET__ / __APP_FONT_PRESET__ / __APP_FONT_SCALE__ 占位符
  const exchange = await fetch(server.managerUrlWithToken(), { redirect: 'manual' })
  const mgrCookie = String(exchange.headers.get('set-cookie') || '').split(';')[0]
  const indexHtml = await (await fetch(origin, { headers: { cookie: mgrCookie } })).text()
  const bootingHtml = await (await fetch(`${origin}/booting`, { headers: { cookie: mgrCookie } })).text()
  for (const html of [indexHtml, bootingHtml]) {
    assert.doesNotMatch(html, /__APP_THEME_PRESET__|__APP_FONT_PRESET__|__APP_FONT_SCALE__/)
  }

  // 脏值回退默认
  const badAppearance = await call('/api/settings', {
    method: 'POST',
    body: { themePreset: 'neon-invalid', fontPreset: 'comic-sans', fontScale: 'huge' },
  })
  assert.equal(badAppearance.response.status, 200)
  assert.equal(badAppearance.data.themePreset, 'ocean')
  assert.equal(badAppearance.data.fontPreset, 'system')
  assert.equal(badAppearance.data.fontScale, 'default')
})
