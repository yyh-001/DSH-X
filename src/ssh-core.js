/**
 * SSH 版远端 core：和 WSL 一样，在远端跑 dsh-x-core，本地页面通过隧道访问。
 *
 * 和 WSL 实现的两个差别：
 * - 安装不走 npm：把本地 core tarball 上传后直接 tar 解压，远端不需要 npm；
 * - 远端 core 监听一个远端回环端口，本地用 ssh2 的 direct-tcpip 隧道接到 127.0.0.1。
 */
import { existsSync, readFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { join, posix } from 'node:path'
import { tmpdir } from 'node:os'
import {
  CORE_REGISTRIES,
  coreRegistries,
  downloadCoreTarball,
  fallbackCoreTarballUrl,
  fetchCoreMetadata,
} from './core-npm.js'
import { buildExportsScript, remoteError, REMOTE_REASON, shellQuote } from './remote.js'
import { parseRemoteCoreReady } from './remote-core.js'
import { proxyEnv } from './proxy.js'
import { createSshBackend } from './ssh.js'
import { VERSION_RE } from './settings.js'

const DEFAULT_INSTALL_ROOT = '~/.dsh-x/ssh-core'
const DEFAULT_CONFIG_ROOT = '~/.dsh-x/core-config'
const REMOTE_NODE_VERSION = '24.22.3'
/**
 * 远端 core 自己把「这次监听的端口 + launch token」写到这个文件（600 权限，和 core 自己的
 * manager-token.json 同级别）。管理器断线重连 / 重启后靠它接回原来那份 core，而不是另起一份。
 */
const ENDPOINT_FILE = 'endpoint.json'

/**
 * 这些错误说明「本地这条路走不通」：隧道随 SSH 断开被关掉后，本地端口就没人监听了。
 * 连接都没建立起来，请求肯定没到过远端 core，所以重建隧道后重试一次是安全的。
 */
const CONNECTION_LOST_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT'])
function isConnectionLostError(error) {
  if (!error) return false
  if (CONNECTION_LOST_CODES.has(String(error.code || ''))) return true
  return /Not connected|socket hang up|连接在建立隧道期间已断开/.test(String(error.message || ''))
}

function resolveRemoteHomePath(value, home) {
  const text = String(value || '').trim() || '~/.dsh'
  if (text === '~') return home
  if (text.startsWith('~/')) return `${home}/${text.slice(2)}`.replace(/\/+/g, '/')
  return text
}

/** 远端架构名映射到 nodejs.org 的发行包命名。 */
function nodeArch(unameArch) {
  const value = String(unameArch || '').toLowerCase()
  if (/^(x86_64|amd64)$/.test(value)) return 'x64'
  if (/^(aarch64|arm64)$/.test(value)) return 'arm64'
  return ''
}

/** 本地 core tarball：优先 DSH_CORE_TARBALL / release 目录，否则从 npm 下载（镜像缺版本或 tarball 404 时自动回退官方源）。 */
async function resolveLocalCoreTarball(version, { cacheDir = tmpdir(), source = 'official', fetchImpl } = {}) {
  const direct = String(process.env.DSH_CORE_TARBALL || '').trim()
  if (direct && existsSync(direct)) return direct
  const candidates = [
    join(cacheDir, `dsh-x-core-${version}.tgz`),
    join(process.cwd(), 'release', `dsh-x-core-${version}.tgz`),
    join(tmpdir(), `dsh-x-core-${version}.tgz`),
  ]
  for (const file of candidates) if (existsSync(file)) return file
  let metadata = await fetchCoreMetadata({ source, fetchImpl })
  let info = metadata?.versions?.[version] || null
  // 镜像元数据返回 200 但还没同步到刚发布的 core 版本时，再查一次官方源，避免误报「找不到安装包」
  if (!info?.dist?.tarball) {
    const registries = coreRegistries(source)
    if (registries.length > 1 && registries.includes(CORE_REGISTRIES.official)) {
      try {
        metadata = await fetchCoreMetadata({ registry: CORE_REGISTRIES.official, fetchImpl })
        info = metadata?.versions?.[version] || null
      } catch {
        // 官方源也不可达时沿用下方统一缺失报错
      }
    }
  }
  if (!info?.dist?.tarball) throw remoteError(REMOTE_REASON.sshCoreInstallFailed, `找不到 core ${version} 的安装包`)
  const downloadOpts = { integrity: info.dist.integrity, shasum: info.dist.shasum, fetchImpl }
  try {
    await downloadCoreTarball(info.dist.tarball, candidates[0], downloadOpts)
  } catch (error) {
    const officialUrl = fallbackCoreTarballUrl(info.dist.tarball, version, { source })
    if (!officialUrl) throw error
    await downloadCoreTarball(officialUrl, candidates[0], downloadOpts)
  }
  return candidates[0]
}

/** 远端 node 满足 dsh 的 engines（>=24.9）就用系统 node；否则下载固定版本到 ~/.dsh-x/node。 */
async function ensureRemoteNode(backend) {
  const probe = await backend.exec('command -v node >/dev/null 2>&1 && node -p "process.versions.node" || true', { timeoutMs: 10000 })
  const version = String(probe.stdout || '').trim()
  if (version) {
    const [major, minor] = version.split('.').map((part) => Number(part) || 0)
    if (major > 24 || (major === 24 && minor >= 9)) return { node: 'node', version, downloaded: false }
  }
  const identity = await backend.resolveIdentity()
  const home = identity.home
  if (!home) throw remoteError(REMOTE_REASON.sshNodeMissing, '读不到远端 HOME，无法安装 Node')
  const system = await backend.detect()
  const arch = nodeArch(system.arch)
  if (!arch) throw remoteError(REMOTE_REASON.sshNodeDownloadFailed, `远端架构 ${system.arch || '未知'} 暂不支持自动下载 Node`)
  const baseDir = `${home.replace(/\/+$/, '')}/.dsh-x`
  const dir = `${baseDir}/node/node-v${REMOTE_NODE_VERSION}-linux-${arch}`
  const nodeBin = `${dir}/bin/node`
  const check = await backend.exec(`test -x ${shellQuote(nodeBin)} && ${shellQuote(nodeBin)} -v || true`, { timeoutMs: 10000 })
  if (String(check.stdout || '').trim().startsWith('v')) return { node: nodeBin, version: String(check.stdout).trim().slice(1), downloaded: true }
  const tools = await backend.exec('command -v curl || command -v wget; command -v tar; command -v sha256sum || command -v shasum', { timeoutMs: 10000 })
  const toolText = String(tools.stdout || '')
  if (!/(curl|wget)/.test(toolText) || !/tar/.test(toolText) || !/(sha256sum|shasum)/.test(toolText)) {
    throw remoteError(REMOTE_REASON.sshNodeMissing, '远端缺少 curl/wget、tar 或 sha256sum，无法安全地自动安装 Node')
  }
  const file = `node-v${REMOTE_NODE_VERSION}-linux-${arch}.tar.xz`
  const base = `https://nodejs.org/dist/v${REMOTE_NODE_VERSION}`
  const cache = `${baseDir}/cache`
  const script = [
    'set -eu',
    `mkdir -p ${shellQuote(cache)} ${shellQuote(`${baseDir}/node`)}`,
    `cd ${shellQuote(cache)}`,
    `if ! [ -f ${shellQuote(file)} ]; then`,
    `  if command -v curl >/dev/null 2>&1; then curl -fsSL -o ${shellQuote(file)} ${shellQuote(`${base}/${file}`)};`,
    `  else wget -qO ${shellQuote(file)} ${shellQuote(`${base}/${file}`)}; fi`,
    'fi',
    `if command -v sha256sum >/dev/null 2>&1 || command -v shasum >/dev/null 2>&1; then`,
    `  if command -v curl >/dev/null 2>&1; then curl -fsSL -o SHASUMS256.txt ${shellQuote(`${base}/SHASUMS256.txt`)}; else wget -qO SHASUMS256.txt ${shellQuote(`${base}/SHASUMS256.txt`)}; fi`,
    `  grep ${shellQuote(` ${file}$`)} SHASUMS256.txt > node.sha256`,
    `  if command -v sha256sum >/dev/null 2>&1; then sha256sum -c node.sha256; else shasum -a 256 -c node.sha256; fi`,
    'fi',
    `tar -xJf ${shellQuote(file)} -C ${shellQuote(`${baseDir}/node`)}`,
    `test -x ${shellQuote(nodeBin)}`,
    `${shellQuote(nodeBin)} -v`,
  ].join('\n')
  const result = await backend.exec(script, { timeoutMs: 10 * 60 * 1000 })
  if (!result.ok) {
    throw remoteError(REMOTE_REASON.sshNodeDownloadFailed, `远端 Node ${REMOTE_NODE_VERSION} 安装失败：${(result.stderr || result.stdout || '').split(/\r?\n/).filter(Boolean).slice(-4).join('\n')}`)
  }
  return { node: nodeBin, version: REMOTE_NODE_VERSION, downloaded: true }
}

/**
 * 拼远端启动 `dsh-x-core` 的 shell 脚本。
 * 自动下载到 `~/.dsh-x/node/.../bin/node` 时把该 `bin` 目录插到 `PATH` 最前，
 * 让 core 里的 `node/node` shim 在 `DSH_*` 被剥掉时仍能找到它，而不是找不到 node 或命中老版本。
 */
export function buildSshCoreStartScript({ root, configRoot, port, node, env = {} }) {
  const nodeBinDir = node?.downloaded && String(node.node || '').includes('/') ? posix.dirname(node.node) : ''
  return [
    buildExportsScript(env),
    nodeBinDir ? `export PATH=${shellQuote(nodeBinDir)}:"$PATH"` : '',
    `cd ${shellQuote(root)}`,
    `XDG_CONFIG_HOME=${shellQuote(configRoot)} PORT=${port} DSH_NO_OPEN=1 exec ${shellQuote(node.node)} start.js`,
  ].filter(Boolean).join('\n')
}

export class SshRemoteCore {
  constructor(options = {}) {
    this.connection = options.connection
    if (!this.connection?.id) throw new Error('SSH 连接不合法')
    this.version = String(options.version || '').trim()
    if (!VERSION_RE.test(this.version)) throw new Error('核心版本号不合法')
    this.backend = options.backend || createSshBackend(this.connection, options.secrets || {})
    this.installRoot = String(options.installRoot || `${DEFAULT_INSTALL_ROOT}/${this.version}`)
    this.configRoot = String(options.configRoot || DEFAULT_CONFIG_ROOT)
    this.source = options.source || 'official'
    this.cacheDir = options.cacheDir || tmpdir()
    this.child = null
    this.tunnel = null
    this.attached = false
    this.port = 0
    this.token = ''
    this.baseUrl = ''
    this.cookie = ''
    this.lastOkAt = 0
    this.output = ''
    this.starting = null
    this._installed = false
    this.logListeners = new Set()
    this.stateListeners = new Set()
    this.statusListeners = new Set()
    this.stopped = false
    this.connectionStatus = 'connected'
    this.logFollowing = false
    this.logFollowToken = null
    this.logRequest = null
    this.logRetryTimer = null
    this.logRetryWake = null
    this.logRetryBaseMs = Number.isFinite(options.logRetryBaseMs) && options.logRetryBaseMs > 0 ? options.logRetryBaseMs : 1500
    this.logRetryMaxMs = Number.isFinite(options.logRetryMaxMs) && options.logRetryMaxMs > 0 ? options.logRetryMaxMs : 30000
    this._backendStatusUnsub = typeof this.backend?.onStatus === 'function'
      ? this.backend.onStatus((event) => {
          if (this.stopped) return
          if (event?.type === 'disconnected') {
            this.emitConnectionStatus('disconnected', { reason: event.reason || 'ssh-disconnected', error: event.error })
          } else if (event?.type === 'connected') {
            this.emitConnectionStatus('connected', { reason: 'ssh-connected' })
          }
        })
      : null
  }

  get running() {
    // attached：这份 core 是上个进程 / 断线前的自己起的，本进程没有它的运行通道，
    // 但仍然能用隧道正常说话——判断「在跑」不能只看 child。
    return Boolean(this.baseUrl && (this.child || this.attached))
  }

  async inspectInstall() {
    const identity = await this.backend.resolveIdentity()
    const root = resolveRemoteHomePath(this.installRoot, identity.home)
    this.root = root
    const probe = await this.backend.exec(`test -f ${shellQuote(`${root}/start.js`)} && printf installed || true`, { timeoutMs: 10000 })
    return { installed: String(probe.stdout || '').includes('installed'), root, identity }
  }

  async install(options = {}) {
    const identity = await this.backend.resolveIdentity()
    const root = resolveRemoteHomePath(this.installRoot, identity.home)
    this.root = root
    const probe = await this.backend.exec(`test -f ${shellQuote(`${root}/start.js`)} && printf installed || true`, { timeoutMs: 10000 })
    if (String(probe.stdout || '').includes('installed')) return { ok: true, installed: false }
    options.onProgress?.({ label: '正在准备安装包…' })
    options.onLog?.(`开始上传 dsh-x-core ${this.version}`)
    const tarball = await resolveLocalCoreTarball(this.version, { cacheDir: this.cacheDir, source: this.source })
    const data = readFileSync(tarball)
    options.onProgress?.({ percent: 20, label: '正在上传安装包' })
    await this.backend.exec(`mkdir -p ${shellQuote(root)}`, { timeoutMs: 10000 })
    await this.backend.upload(data, `${root}/core.tgz`, { timeoutMs: 10 * 60 * 1000 })
    options.onProgress?.({ percent: 75, label: '正在解压安装包' })
    const script = [
      'set -eu',
      `cd ${shellQuote(root)}`,
      'tar -xzf core.tgz --strip-components=1',
      'test -f start.js',
      'rm -f core.tgz',
      // 瘦身版 dsh-x-core 不再每次重复上传 33 MB 的 npm/pnpm：若同级旧版本目录已有，直接复用
      'if [ -d node ] && [ ! -f node/node_modules/pnpm/package.json ]; then',
      '  for prev in ../../*/node/node_modules ../*/node/node_modules; do',
      '    if [ -f "$prev/pnpm/package.json" ]; then mkdir -p node/node_modules && cp -a "$prev/." node/node_modules/ && break; fi',
      '  done',
      'fi',
      "printf '__DSHX_CORE_INSTALLED__\\n'",
    ].join('\n')
    const result = await this.backend.exec(script, { timeoutMs: 10 * 60 * 1000 })
    if (!result.ok) {
      throw remoteError(REMOTE_REASON.sshCoreInstallFailed, `在 SSH 主机上安装 dsh-x-core 失败：${(result.stderr || result.stdout || '').split(/\r?\n/).filter(Boolean).slice(-6).join('\n')}`)
    }
    options.onProgress?.({ percent: 100, label: '安装完成' })
    options.onLog?.(`dsh-x-core ${this.version} 安装完成`)
    return { ok: true, installed: true }
  }

  async ensureInstalled() {
    if (this._installed) return
    await this.install()
    this._installed = true
  }

  endpointPath() {
    return this.root ? posix.join(this.root, ENDPOINT_FILE) : ''
  }

  /** 把本次的端口和 token 留在远端，供断线重连 / 下一个进程接回这份 core。 */
  async writeEndpoint() {
    const file = this.endpointPath()
    if (!file || !this.port || !this.token) return
    const payload = JSON.stringify({ port: this.port, token: this.token, at: Date.now() })
    try {
      await this.backend.exec(`umask 077; printf '%s' ${shellQuote(payload)} > ${shellQuote(file)}`, { timeoutMs: 10000 })
    } catch { /* 只是重连用的路标，写不了不影响启动 */ }
  }

  async readEndpoint() {
    const file = this.endpointPath()
    if (!file) return null
    try {
      const probe = await this.backend.exec(`cat ${shellQuote(file)} 2>/dev/null || true`, { timeoutMs: 10000 })
      const text = String(probe.stdout || '').trim()
      if (!text) return null
      const parsed = JSON.parse(text)
      const port = Number(parsed?.port)
      const token = String(parsed?.token || '')
      return port > 0 && token ? { port, token } : null
    } catch {
      return null
    }
  }

  async clearEndpoint() {
    const file = this.endpointPath()
    if (!file) return
    try { await this.backend.exec(`rm -f ${shellQuote(file)}`, { timeoutMs: 8000 }) } catch { /* 无所谓 */ }
  }

  /** 隧道死了但远端 core 还活着时用它：重建本地隧道（会拿到新的本地端口）。 */
  async reconnect({ timeoutMs = 15000 } = {}) {
    if (!this.port) return false
    try { this.tunnel?.close() } catch { /* 已关闭 */ }
    this.tunnel = null
    this.baseUrl = ''
    this.cookie = ''
    let timer = null
    try {
      const pending = this.backend.openTunnel(this.port)
      // 整个网络都不通时 dial 要等 readyTimeout（30 秒），界面不能陪着干等：
      // 超过 15 秒就当这次重连失败，隧道真建好后关掉，别留一条没人用的监听。
      const tunnel = await Promise.race([
        pending,
        new Promise((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs) }),
      ])
      if (!tunnel) {
        pending.then((late) => { try { late?.close() } catch { /* 已关闭 */ } }).catch(() => {})
        return false
      }
      this.tunnel = tunnel
      this.baseUrl = `http://127.0.0.1:${tunnel.port}`
      return true
    } catch {
      this.tunnel = null
      return false
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  /** 重连后仍然够不着：当成远端 core 已经不在了，下一次 start() 会重新拉起一份。 */
  markDead() {
    try { this.tunnel?.close() } catch { /* 已关闭 */ }
    this.tunnel = null
    this.baseUrl = ''
    this.cookie = ''
    this.attached = false
    this.lastOkAt = 0
  }

  async healthCheck() {
    try {
      return (await this.request('/api/state', { timeoutMs: 8000 })).ok
    } catch {
      return false
    }
  }

  /**
   * 接回远端已经在跑的那份 core：读 endpoint.json → 按它记的端口开隧道 → 用 token 换 cookie。
   * 断线重连、管理器重启都走这条路，避免「重连一次就多一份 core、旧的成孤儿」。
   */
  async attachSaved() {
    const identity = await this.backend.resolveIdentity().catch(() => null)
    if (!identity) return false
    const root = this.root || resolveRemoteHomePath(this.installRoot, identity.home)
    this.root = root
    const saved = await this.readEndpoint()
    if (!saved) return false
    this.port = saved.port
    this.token = saved.token
    this.cookie = ''
    this.attached = true
    if (!(await this.reconnect())) {
      this.markDead()
      return false
    }
    if (!(await this.healthCheck())) {
      this.markDead()
      return false
    }
    if (this.hasEventListeners()) this.followCoreLogs()
    return true
  }

  async start(options = {}) {
    if (this.starting) return this.starting
    this.stopped = false
    if (this.running) {
      // 我们亲手拉起的 core，channel 活着就说明连接和隧道都活着；attach 来的不是，
      // 得先确认它还活着（断线后第一次进来就走这里，重建隧道而不是再起一份 core）。
      // 最近 5 秒内刚有过成功响应就不再探活：attach 之后每个代理请求都多打一次 /api/state
      // 会白白翻倍管理页的轮询量。
      if (!this.attached || Date.now() - this.lastOkAt < 5000 || await this.healthCheck()) return this
      this.markDead()
    }
    this.starting = (async () => {
      if (await this.attachSaved()) {
        this.emitConnectionStatus('connected', { reason: 'attach-saved' })
        return this
      }
      await this.ensureInstalled()
      const identity = await this.backend.resolveIdentity()
      const root = this.root || resolveRemoteHomePath(this.installRoot, identity.home)
      this.root = root
      const configRoot = resolveRemoteHomePath(this.configRoot, identity.home)
      const node = await ensureRemoteNode(this.backend)
      const pick = await this.backend.exec(`${shellQuote(node.node)} -e ${shellQuote("const net=require('net');const s=net.createServer();s.listen(0,'127.0.0.1',()=>{process.stdout.write(String(s.address().port));s.close()})")}`, { timeoutMs: 10000 })
      const port = Number(String(pick.stdout || '').trim())
      if (!port) throw remoteError(REMOTE_REASON.sshFailed, '远端没有分配到可用端口')
      this.port = port
      const proxy = await this.backend.resolveRuntimeProxy(options.proxy?.url ?? options.proxy ?? '')
      const env = proxy.via === 'unreachable' || proxy.via === 'none'
        ? {}
        : { ...proxyEnv({ url: proxy.url, bypass: [] }), NODE_USE_ENV_PROXY: '1' }
      const script = buildSshCoreStartScript({ root, configRoot, port, node, env })
      const child = await this.backend.stream(script)
      this.child = child
      this.output = ''
      const ready = new Promise((resolve, reject) => {
        let settled = false
        const timer = setTimeout(() => finish(new Error(`等待 SSH 远端 dsh-x-core 就绪超时（端口 ${port}）`)), 60000)
        const onData = (chunk) => {
          this.output += Buffer.from(chunk).toString('utf8')
          const parsed = parseRemoteCoreReady(this.output)
          if (parsed) {
            this.port = parsed.port
            this.token = parsed.token
            finish(null, parsed)
          }
        }
        const finish = (error, value) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          // 就绪或失败后摘掉启动监听，避免长期把远端 stdout 堆进 this.output 造成内存泄漏
          child.stdout?.off?.('data', onData)
          child.stderr?.off?.('data', onData)
          child.stdout?.resume?.()
          child.stderr?.resume?.()
          if (error) reject(error)
          else resolve(value)
        }
        child.stdout?.on('data', onData)
        child.stderr?.on('data', onData)
        child.once?.('close', (code) => {
          this.child = null
          if (!this.token) {
            finish(new Error(`SSH 远端 dsh-x-core 启动失败（退出码 ${code}）：${this.output.split(/\r?\n/).filter(Boolean).slice(-6).join('\n')}`))
          } else if (!this.stopped && !this.attached) {
            this.emitConnectionStatus('disconnected', { reason: 'core-exited', code })
          }
        })
      })
      try {
        await ready
        this.tunnel = await this.backend.openTunnel(this.port)
        this.baseUrl = `http://127.0.0.1:${this.tunnel.port}`
        this.attached = false
        this.connectionStatus = 'connected'
        await this.request('/api/state', { timeoutMs: 10000 })
        await this.writeEndpoint()
        // 启动前就已登记日志或状态订阅者的情况：就绪后立刻拉起 SSE 订阅循环
        if (this.hasEventListeners()) this.followCoreLogs()
      } catch (error) {
        try { this.tunnel?.close() } catch { /* ignore */ }
        this.tunnel = null
        this.baseUrl = ''
        try { child.close?.() } catch { /* ignore */ }
        try { child.kill?.() } catch { /* ignore */ }
        if (this.child === child) this.child = null
        throw error
      }
      return this
    })()
    try {
      return await this.starting
    } finally {
      this.starting = null
    }
  }

  /**
   * 隧道会把本地端口换成临时端口；Host 必须保持「远端 core 自己的 127.0.0.1:port」，
   * 否则 manager-auth 的 Host 校验会 403、cookie 也会绑到错的 authority。
   */
  rawRequest(path, options = {}) {
    const headers = {
      ...(options.headers || {}),
      host: `127.0.0.1:${this.port}`,
      ...(this.cookie ? { cookie: this.cookie } : {}),
    }
    const payload = options.body === undefined
      ? undefined
      : (Buffer.isBuffer(options.body) || options.body instanceof Uint8Array ? Buffer.from(options.body) : Buffer.from(String(options.body), 'utf8'))
    if (payload !== undefined && !Object.keys(headers).some((key) => key.toLowerCase() === 'content-length')) {
      headers['content-length'] = String(payload.length)
    }
    return new Promise((resolve, reject) => {
      const req = httpRequest(`${this.baseUrl}${path}`, {
        method: options.method || 'GET',
        headers,
        timeout: options.timeoutMs || 30000,
      }, (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
        res.on('end', () => {
          const body = Buffer.concat(chunks)
          resolve({
            status: res.statusCode || 0,
            ok: Boolean(res.statusCode && res.statusCode >= 200 && res.statusCode < 300),
            headers: res.headers,
            body,
            text: body.toString('utf8'),
          })
        })
      })
      req.on('timeout', () => req.destroy(new Error(`请求远端 core 超时（${path}）`)))
      req.on('error', reject)
      if (payload !== undefined) req.write(payload)
      req.end()
    })
  }

  async ensureCookie() {
    if (this.cookie) return
    if (!this.baseUrl || !this.token) throw new Error('远端 core 还没就绪')
    let lastError = null
    for (let attempt = 0; attempt < 12; attempt += 1) {
      try {
        const response = await this.rawRequest(`/?token=${encodeURIComponent(this.token)}`, { timeoutMs: 10000 })
        const setCookie = response.headers['set-cookie']
        const value = Array.isArray(setCookie) ? setCookie[0] : setCookie
        if (!value) throw new Error(`远端 core 没有返回会话 cookie（HTTP ${response.status}）`)
        this.cookie = String(value).split(';')[0]
        return
      } catch (error) {
        lastError = error
        await new Promise((resolve) => setTimeout(resolve, 300))
      }
    }
    throw lastError || new Error('连不上远端 core')
  }

  async request(path, options = {}) {
    const send = async () => {
      await this.ensureCookie()
      return this.rawRequest(path, options)
    }
    let response
    try {
      response = await send()
    } catch (error) {
      // 断线后本地隧道端口已经关了：按当前远端端口重建隧道再试一次。管理接口（停止/启动/
      // 读状态/改设置）都是重复执行也无害的，所以被半路掐断的请求重试一次也安全。
      // 这一步让「睡醒后点停止」对用户完全无感，而不是报一句 ECONNREFUSED。
      if (!isConnectionLostError(error) || !(await this.reconnect())) throw error
      try {
        response = await send()
      } catch (retryError) {
        // 隧道重建成功但仍够不着：远端 core 已经没了，交给下一次 start() 重新拉起
        this.markDead()
        throw retryError
      }
    }
    if (response.status === 401) {
      this.cookie = ''
      response = await send()
    }
    this.lastOkAt = Date.now()
    return response
  }

  /** 统一响应格式（与 WslRemoteCore.requestPayload 对齐），保留原始 Buffer 以无损透传二进制 .dspack。 */
  async requestPayload(path, options = {}) {
    const response = await this.request(path, options)
    const rawContentType = response.headers?.['content-type']
    const body = Buffer.isBuffer(response.body) ? response.body : Buffer.from(String(response.text || ''), 'utf8')
    return {
      status: response.status,
      ok: response.ok,
      contentType: Array.isArray(rawContentType) ? (rawContentType[0] || '') : String(rawContentType || ''),
      headers: response.headers || {},
      body,
      text: typeof response.text === 'string' ? response.text : body.toString('utf8'),
    }
  }

  async json(path, options = {}) {
    const response = await this.requestPayload(path, options)
    if (!response.ok) throw new Error(`远端 core ${path} 返回 ${response.status}：${response.text.slice(0, 400)}`)
    return response.text ? JSON.parse(response.text) : {}
  }

  hasEventListeners() {
    return this.logListeners.size > 0 || this.stateListeners.size > 0
  }

  emitConnectionStatus(status, extra = {}) {
    if (this.stopped || this.connectionStatus === status) return
    this.connectionStatus = status
    const payload = { status, ...extra }
    for (const listener of [...this.statusListeners]) {
      try { listener(payload) } catch { /* 单个订阅者出错不影响其它 */ }
    }
  }

  /**
   * 订阅远端 core 的日志流（SSE）。dsh 的 stdout/stderr 只落在远端 core 的
   * manager.log 里，本机启动项日志要看到它就得从这条流抄回来。
   * 返回取消订阅函数；core 退出时内部会自己收尾。
   */
  followLogs(listener) {
    if (typeof listener !== 'function') return () => {}
    this.logListeners.add(listener)
    if (this.running) this.followCoreLogs()
    return () => {
      this.logListeners.delete(listener)
      // 最后一个订阅者退订后立即停掉重连循环并断开 SSE，避免空转后台轮询
      if (!this.hasEventListeners()) this.stopLogFollow()
    }
  }

  /** 订阅远端 core 的状态推送（SSE `event: state`），保持本机影子实例与远端一致。 */
  followState(listener) {
    if (typeof listener !== 'function') return () => {}
    this.stateListeners.add(listener)
    if (this.running) this.followCoreLogs()
    return () => {
      this.stateListeners.delete(listener)
      if (!this.hasEventListeners()) this.stopLogFollow()
    }
  }

  /** 订阅远端连接/隧道健康状态变更（connected / disconnected）。 */
  onStatus(listener) {
    if (typeof listener !== 'function') return () => {}
    this.statusListeners.add(listener)
    return () => {
      this.statusListeners.delete(listener)
    }
  }

  stopLogFollow() {
    this.logFollowing = false
    this.logFollowToken = null
    if (this.logRetryWake) this.logRetryWake()
    try { this.logRequest?.destroy() } catch { /* 已经断开 */ }
    this.logRequest = null
  }

  waitLogRetry(ms) {
    return new Promise((resolve) => {
      let timer = null
      const finish = () => {
        if (this.logRetryTimer === timer) this.logRetryTimer = null
        if (this.logRetryWake === finish) this.logRetryWake = null
        if (timer) clearTimeout(timer)
        resolve()
      }
      timer = setTimeout(finish, ms)
      // 退避定时器不阻止进程正常退出
      timer.unref?.()
      this.logRetryTimer = timer
      this.logRetryWake = finish
    })
  }

  async followCoreLogs() {
    if (this.logFollowing || !this.running || !this.hasEventListeners()) return
    const token = {}
    this.logFollowing = true
    this.logFollowToken = token
    const loop = async () => {
      let backoffMs = this.logRetryBaseMs
      try {
        while (this.logFollowToken === token && this.logFollowing && this.running && this.hasEventListeners()) {
          const startedAt = Date.now()
          try {
            await this.streamLogs()
          } catch {
            // core 可能刚好在重启/退出，下一轮按指数退避再连；真退了 running 会变 false。
          }
          if (this.logFollowToken !== token || !this.logFollowing || !this.running || !this.hasEventListeners()) break
          if (Date.now() - startedAt >= 5000) backoffMs = this.logRetryBaseMs
          await this.waitLogRetry(backoffMs)
          backoffMs = Math.min(backoffMs * 2, this.logRetryMaxMs)
        }
      } finally {
        if (this.logFollowToken === token) {
          this.logFollowToken = null
          this.logFollowing = false
        }
      }
    }
    void loop()
  }

  async streamLogs() {
    await this.ensureCookie()
    if (!this.logFollowing || !this.running || !this.hasEventListeners()) return
    await new Promise((resolve, reject) => {
      let settled = false
      const done = (error) => {
        if (settled) return
        settled = true
        if (this.logRequest === req) this.logRequest = null
        if (error) reject(error)
        else resolve()
      }
      const req = httpRequest(`${this.baseUrl}/api/events`, {
        method: 'GET',
        headers: {
          host: `127.0.0.1:${this.port}`,
          cookie: this.cookie,
          accept: 'text/event-stream',
          'cache-control': 'no-cache',
        },
      }, (res) => {
        if (res.statusCode !== 200) {
          if (res.statusCode === 401) this.cookie = ''
          res.resume()
          done(new Error(`远端 core 日志流 HTTP ${res.statusCode}`))
          return
        }
        this.emitConnectionStatus('connected', { reason: 'stream-open' })
        res.setEncoding('utf8')
        let buffer = ''
        let firstLogBatch = true
        res.on('data', (chunk) => {
          buffer += chunk.replace(/\r\n/g, '\n')
          let index
          while ((index = buffer.indexOf('\n\n')) >= 0) {
            const frame = buffer.slice(0, index)
            buffer = buffer.slice(index + 2)
            const event = /^event:\s*(.+)$/m.exec(frame)?.[1]?.trim()
            if (event === 'state') {
              const data = frame.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim()).join('\n')
              if (!data) continue
              let parsed
              try { parsed = JSON.parse(data) } catch { continue }
              for (const listener of [...this.stateListeners]) {
                try { listener(parsed) } catch { /* 单个订阅者出错不影响其它 */ }
              }
              continue
            }
            if (event !== 'log') continue
            // 连上时的第一批是最近 120 行历史；启动前发生的行没必要再灌进启动项日志。
            if (firstLogBatch) { firstLogBatch = false; continue }
            const data = frame.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim()).join('\n')
            if (!data) continue
            let parsed
            try { parsed = JSON.parse(data) } catch { continue }
            for (const line of Array.isArray(parsed?.lines) ? parsed.lines : []) {
              for (const listener of [...this.logListeners]) {
                try { listener(String(line)) } catch { /* 单个订阅者出错不影响其它 */ }
              }
            }
          }
        })
        res.on('end', () => {
          if (!this.stopped && this.running) {
            this.emitConnectionStatus('disconnected', { reason: 'stream-ended' })
          }
          done(null)
        })
        res.on('error', (error) => {
          if (!this.stopped && this.running) {
            this.emitConnectionStatus('disconnected', { reason: 'stream-error', error })
          }
          done(error)
        })
      })
      req.on('error', (error) => {
        if (!this.stopped && this.running) {
          this.emitConnectionStatus('disconnected', { reason: 'stream-lost', error })
        }
        // 隧道随连接断开被关掉时，这条流只会一直失败；重建隧道，让退避后的下一轮连上新端口。
        if (isConnectionLostError(error)) void this.reconnect()
        done(error)
      })
      this.logRequest = req
      req.end()
    })
  }

  async stop() {
    const wasRunning = this.running
    this.stopped = true
    this._backendStatusUnsub?.()
    this._backendStatusUnsub = null
    this.stopLogFollow()
    this.logListeners.clear()
    this.stateListeners.clear()
    this.statusListeners.clear()
    try {
      if (wasRunning) {
        await this.request('/api/quit', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', timeoutMs: 5000 })
      }
    } catch { /* core 可能已经退出 */ }
    this.tunnel?.close()
    this.tunnel = null
    this.child?.kill?.()
    this.child = null
    this.baseUrl = ''
    this.token = ''
    this.cookie = ''
    this.attached = false
    if (wasRunning) await this.clearEndpoint()
    await this.backend.disposeAndWait?.()
  }
}

const sshCores = new Map()

export function getSshRemoteCore(options = {}) {
  const id = String(options.connection?.id || '').trim()
  const version = String(options.version || '').trim()
  const key = `${id}\0${version}`
  let core = sshCores.get(key)
  if (!core) {
    core = new SshRemoteCore({ ...options, connection: options.connection, version })
    sshCores.set(key, core)
  }
  return core
}

export async function stopAllSshRemoteCores() {
  const list = [...sshCores.values()]
  sshCores.clear()
  await Promise.allSettled(list.map((core) => core.stop()))
}

/** 只读查询内存里已存在的 SSH core，不触发建链或启动（供总览接口零阻塞探测）。 */
export function findSshRemoteCore(connectionId, version = '') {
  const id = String(connectionId || '').trim()
  if (!id) return null
  if (version) return sshCores.get(`${id}\0${String(version).trim()}`) || null
  const prefix = `${id}\0`
  for (const [key, core] of sshCores) {
    if (key.startsWith(prefix)) return core
  }
  return null
}

/** 连接被编辑/删除时，丢掉它名下的远端 core，别拿旧主机/旧凭据继续跑。 */
export async function stopSshRemoteCore(connectionId) {
  const prefix = `${String(connectionId || '').trim()}\0`
  const targets = [...sshCores.entries()].filter(([key]) => key.startsWith(prefix))
  for (const [key] of targets) sshCores.delete(key)
  await Promise.allSettled(targets.map(([, core]) => core.stop()))
}

export { resolveRemoteHomePath, ensureRemoteNode, resolveLocalCoreTarball }
