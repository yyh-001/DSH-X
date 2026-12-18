/**
 * 远端 core：把同一份 dsh-x-core 装进 WSL 并发在一段 HTTP 上，本地管理器通过
 * `127.0.0.1:<port>`（WSL2 的 localhost 转发）连过去。
 *
 * 这一层只负责“起一个能连的远端 core”：安装、启动、拿 launch token、转发 HTTP。
 * 启动项/页面怎么用远端的 state、哪些请求要代理，放在 server.js 和页面层。
 * SSH（#97）以后复用同样的 install/start/request，只换 transport。
 */
import { spawn } from 'node:child_process'
import { request as httpRequest } from 'node:http'
import { createServer } from 'node:net'
import { allocateWslPort, buildWslArgs, createWslBackend, createWslOutputDecoder, WSL_EXE } from './wsl.js'
import { buildExportsScript, shellQuote } from './remote.js'
import { proxyEnv } from './proxy.js'

const CORE_READY_RE = /http:\/\/127\.0\.0\.1:(\d+)\/\?token=([A-Za-z0-9_-]+)/u
const VERSION_RE = /^[0-9][0-9A-Za-z._+-]*$/u
const DEFAULT_INSTALL_ROOT = '$HOME/.dsh-x/core'
const DEFAULT_CONFIG_ROOT = '$HOME/.dsh-x/core-config'

function localPortAvailable(port) {
  return new Promise((resolve) => {
    const probe = createServer()
    probe.once('error', () => resolve(false))
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)))
  })
}

/**
 * 路径放进 shell：`$HOME/...` 要保留展开，不能整段单引号；其它绝对路径照常单引号。
 * 这样默认安装目录在 WSL 里会落到 `/root/.dsh-x/...`，而不是相对当前目录的 `$HOME/...`。
 */
function shellPath(value) {
  const text = String(value || '')
  const homePrefix = text.startsWith('$HOME/') ? '$HOME/' : text.startsWith('~/') ? '~/' : ''
  if (!homePrefix) return shellQuote(text)
  const rest = text.slice(homePrefix.length)
  return `"${homePrefix === '~/' ? '$HOME/' : homePrefix}${rest.replace(/["\\$`]/g, '\\$&')}"`
}

/** Windows 下的本地 tarball 路径转成 WSL 能读的 /mnt/<盘>/...。 */
function wslPackageSpec(value) {
  const text = String(value || '')
  const match = /^([A-Za-z]):[\\/](.*)$/u.exec(text)
  if (!match) return text
  return `/mnt/${match[1].toLowerCase()}/${match[2].replaceAll('\\', '/').replace(/^\/+/u, '')}`
}

/** 安装脚本：只装 dsh-x-core 本体；数据目录/配置目录由启动参数固定。 */
export function buildRemoteCoreInstallScript(options = {}) {
  const version = String(options.version || '').trim()
  if (!VERSION_RE.test(version)) throw new Error('核心版本号不合法')
  const root = String(options.installRoot || `${DEFAULT_INSTALL_ROOT}/${version}`)
  const spec = wslPackageSpec(String(options.packageSpec || `dsh-x-core@${version}`))
  return [
    'set -eu',
    // WSL 会把 Windows 的 PATH 带进来（/mnt/c/...），里面有 DSH-X 的 Windows dsh shim；
    // 远端 core 只认 Linux 里的 dsh，先过滤掉 /mnt 路径，避免把 Windows 的 dsh 当成系统 dsh。
    'PATH=$(printf "%s" "$PATH" | tr ":" "\\n" | grep -v "^/mnt/" | paste -sd: -)',
    'export PATH',
    `root=${shellPath(root)}`,
    'target="$root/node_modules/dsh-x-core/start.js"',
    'if [ -f "$target" ]; then printf \'__DSHX_CORE_READY__\\n\'; exit 0; fi',
    'mkdir -p "$root"',
    'cd "$root"',
    "printf '%s\\n' '{\"name\":\"dsh-x-remote-core\",\"private\":true}' > package.json",
    `npm install --no-audit --no-fund --loglevel=error ${shellQuote(spec)}`,
    'test -f "$target"',
    'printf \'__DSHX_CORE_INSTALLED__\\n\'',
  ].join('\n')
}

/** 启动脚本：固定 XDG 配置目录 + 端口，前台 exec，stdout 里会有 token 行。 */
export function buildRemoteCoreStartScript(options = {}) {
  const version = String(options.version || '').trim()
  if (!VERSION_RE.test(version)) throw new Error('核心版本号不合法')
  const root = String(options.installRoot || `${DEFAULT_INSTALL_ROOT}/${version}`)
  const configRoot = String(options.configRoot || DEFAULT_CONFIG_ROOT)
  const port = Number(options.port)
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error('核心端口不合法')
  const exports = buildExportsScript(options.env || {})
  return [
    exports,
    // 同上：远端 core 只看 Linux PATH，别让 /mnt/c 里的 Windows npm/dsh 混进来。
    'PATH=$(printf "%s" "$PATH" | tr ":" "\\n" | grep -v "^/mnt/" | paste -sd: -)',
    'export PATH',
    `cd ${shellPath(root)}`,
    `XDG_CONFIG_HOME=${shellPath(configRoot)} PORT=${port} DSH_NO_OPEN=1 exec node node_modules/dsh-x-core/start.js`,
  ].filter(Boolean).join('\n')
}

/** 从 core 的 stdout 里认 ready 行；返回 null 表示还没到。 */
export function parseRemoteCoreReady(text) {
  const match = CORE_READY_RE.exec(String(text || ''))
  if (!match) return null
  return { port: Number(match[1]), token: match[2] }
}

/** 把 `$HOME/...` / `~/...` 的安装目录展开成远端绝对路径，供探测和确认框展示。 */
export function resolveWslInstallRoot(root, home) {
  const value = String(root || '').trim()
  const who = String(home || '').replace(/\/+$/, '')
  if (!who) return value
  if (value === '$HOME' || value === '~') return who
  if (value.startsWith('$HOME/')) return `${who}/${value.slice(6)}`
  if (value.startsWith('~/')) return `${who}/${value.slice(2)}`
  return value
}

/**
 * 一个 WSL 里的 dsh-x-core。安装和启停都走 `wsl.exe`，HTTP 请求走 localhost 转发。
 * 同一台发行版/用户只会有一个实例；多开由 core 自己的启动项管理。
 */
export class WslRemoteCore {
  constructor(options = {}) {
    this.distro = String(options.distro || '').trim()
    this.user = String(options.user || '').trim()
    this.version = String(options.version || '').trim()
    if (!this.distro) throw new Error('先选择一个 WSL 发行版')
    if (!VERSION_RE.test(this.version)) throw new Error('核心版本号不合法')
    this.installRoot = String(options.installRoot || `${DEFAULT_INSTALL_ROOT}/${this.version}`)
    this.configRoot = String(options.configRoot || DEFAULT_CONFIG_ROOT)
    this.packageSpec = String(options.packageSpec || `dsh-x-core@${this.version}`)
    this.proxy = options.proxy || null
    this.port = Number(options.port) || 0
    this.backend = options.backend || createWslBackend({ distro: this.distro, user: this.user, exe: options.exe, run: options.run })
    this.spawnChild = options.spawn || spawn
    this.child = null
    this.token = ''
    this.baseUrl = ''
    this.cookie = ''
    this.starting = null
    this.output = ''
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
  }

  get running() {
    return Boolean(this.child && this.baseUrl)
  }

  async inspectInstall() {
    const identity = await this.backend.resolveIdentity()
    const root = resolveWslInstallRoot(this.installRoot, identity.home)
    const target = `${root}/node_modules/dsh-x-core/start.js`
    const result = await this.backend.exec(`test -f ${shellQuote(target)} && printf yes || printf no`, { timeoutMs: 10000 })
    if (!result.ok) throw new Error(`检查 WSL 里的 dsh-x-core 失败：${(result.stderr || result.stdout || '').slice(0, 400)}`)
    return { installed: String(result.stdout || '').trim() === 'yes', root, identity }
  }

  async install(options = {}) {
    const identity = await this.backend.resolveIdentity()
    const proxy = await this.backend.resolveRuntimeProxy(this.proxy?.url ?? this.proxy ?? '')
    const env = proxy.via === 'unreachable' || proxy.via === 'none'
      ? {}
      : { ...proxyEnv({ url: proxy.url, bypass: [] }), NODE_USE_ENV_PROXY: '1' }
    const script = buildRemoteCoreInstallScript({
      version: this.version,
      installRoot: this.installRoot,
      packageSpec: this.packageSpec,
    })
    options.onProgress?.({ label: '正在安装依赖…' })
    options.onLog?.(`开始安装 dsh-x-core ${this.version}`)
    const heartbeat = setInterval(() => options.onLog?.(`仍在安装 dsh-x-core ${this.version}…`), 10000)
    let result
    try {
      result = await this.backend.exec([buildExportsScript(env), script].filter(Boolean).join('\n'), {
        identity,
        timeoutMs: 15 * 60 * 1000,
      })
    } finally {
      clearInterval(heartbeat)
    }
    if (!result.ok) {
      // wsl.exe 的 localhost 代理警告和 npm 的真实错误可能分别落在 stderr/stdout；
      // 两边都取，过滤掉警告，别让「找不到原因」只显示一行警告。
      const text = [result.stderr, result.stdout]
        .map((value) => String(value || ''))
        .join('\n')
        .split(/\r?\n/)
        .filter((line) => line.trim() && !/localhost.*代理|localhost proxy/i.test(line))
        .slice(-8)
        .join('\n')
      throw new Error(`在 WSL 里安装 dsh-x-core ${this.version} 失败：${text || '没有输出'}`)
    }
    options.onProgress?.({ percent: 100, label: '安装完成' })
    options.onLog?.(`dsh-x-core ${this.version} 安装完成`)
    return { ok: true, installed: String(result.stdout || '').includes('__DSHX_CORE_INSTALLED__') }
  }

  async ensureInstalled() {
    if (this._installed) return
    await this.install()
    this._installed = true
  }

  async start(options = {}) {
    if (this.running) return this
    if (this.starting) return this.starting
    this.stopped = false
    this.starting = (async () => {
      await this.ensureInstalled()
      const port = await allocateWslPort(this.distro, this.port || 0, localPortAvailable)
      this.port = port
      const proxy = await this.backend.resolveRuntimeProxy(options.proxy?.url ?? options.proxy ?? '')
      const env = proxy.via === 'unreachable' || proxy.via === 'none'
        ? {}
        : { ...proxyEnv({ url: proxy.url, bypass: options.proxy?.bypass || [] }), NODE_USE_ENV_PROXY: '1' }
      const script = buildRemoteCoreStartScript({
        version: this.version,
        installRoot: this.installRoot,
        configRoot: this.configRoot,
        port,
        env,
      })
      const child = this.spawnChild(WSL_EXE, buildWslArgs({ distro: this.distro, user: this.user }, ['bash', '-lc', script]), {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        env: { ...process.env, WSL_UTF8: '1' },
      })
      this.child = child
      this.output = ''
      const ready = new Promise((resolve, reject) => {
        let settled = false
        const timer = setTimeout(() => finish(new Error(`等待 WSL 里的 dsh-x-core 就绪超时（端口 ${port}）`)), 45000)
        const onText = (text) => {
          if (!text) return
          this.output += text
          const parsed = parseRemoteCoreReady(this.output)
          if (parsed) {
            this.port = parsed.port
            this.token = parsed.token
            this.baseUrl = `http://127.0.0.1:${parsed.port}`
            finish(null, parsed)
          }
        }
        // wsl.exe 自己的报错（发行版不存在、虚拟机起不来）是 UTF-16LE，按 UTF-8 读就是乱码，
        // 而这段输出正是启动失败时页面上显示的原因；每条流各一个解码器，跨块的半个字符也接得住。
        const handlers = [child.stdout, child.stderr].filter(Boolean).map((stream) => {
          const decoder = createWslOutputDecoder()
          const onData = (chunk) => onText(decoder.write(chunk))
          stream.on('data', onData)
          return { stream, decoder, onData }
        })
        const finish = (error, value) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          // 就绪或失败后摘掉启动期监听并保持排空，避免后续日志把 this.output 无限撑大
          for (const item of handlers) {
            item.stream.off('data', item.onData)
            item.stream.resume()
          }
          if (error) reject(error)
          else resolve(value)
        }
        child.once('error', (error) => finish(error))
        child.once('close', (code) => {
          for (const item of handlers) onText(item.decoder.end())
          this.child = null
          if (!this.baseUrl) {
            finish(new Error(`WSL 里的 dsh-x-core 启动失败（退出码 ${code}）：${this.output.split(/\r?\n/).filter(Boolean).slice(-6).join('\n')}`))
          } else if (!this.stopped) {
            this.emitConnectionStatus('disconnected', { reason: 'core-exited', code })
          }
        })
      })
      try {
        await ready
        this.connectionStatus = 'connected'
        await this.request('/api/state', { timeoutMs: 10000 })
        if (this.hasEventListeners()) this.followCoreLogs()
      } catch (error) {
        this.baseUrl = ''
        try { child.kill() } catch { /* ignore */ }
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

  async ensureCookie() {
    if (this.cookie) return
    const base = this.baseUrl
    if (!base || !this.token) throw new Error('远端 core 还没就绪')
    let lastError = null
    for (let attempt = 0; attempt < 12; attempt += 1) {
      try {
        const response = await fetch(`${base}/?token=${encodeURIComponent(this.token)}`, { redirect: 'manual', signal: AbortSignal.timeout(10000) })
        const setCookie = response.headers.get('set-cookie')
        if (!setCookie) throw new Error(`远端 core 没有返回会话 cookie（HTTP ${response.status}）`)
        this.cookie = String(setCookie).split(';')[0]
        return
      } catch (error) {
        // WSL 的 localhost 转发比 core 自己 bind 晚一拍；刚 ready 的几百毫秒内 fetch 会失败。
        lastError = error
        await new Promise((resolve) => setTimeout(resolve, 300))
      }
    }
    throw lastError || new Error('连不上远端 core')
  }

  /** 带 cookie 的 HTTP 请求；401 时重换一次 cookie。 */
  async request(path, options = {}) {
    await this.ensureCookie()
    const send = async () => fetch(`${this.baseUrl}${path}`, {
      ...options,
      headers: { ...(options.headers || {}), cookie: this.cookie },
      signal: options.signal || AbortSignal.timeout(options.timeoutMs || 30000),
    })
    let response = await send()
    if (response.status === 401) {
      this.cookie = ''
      await this.ensureCookie()
      response = await send()
    }
    return response
  }

  /** 统一响应格式（与 SshRemoteCore.requestPayload 对齐），保留原始 Buffer 避免二进制 .dspack 在 UTF-8 解码中损坏。 */
  async requestPayload(path, options = {}) {
    const response = await this.request(path, options)
    const body = Buffer.from(await response.arrayBuffer())
    return {
      status: response.status,
      ok: response.ok,
      contentType: response.headers.get('content-type') || '',
      headers: Object.fromEntries(response.headers.entries()),
      body,
      text: body.toString('utf8'),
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

  followLogs(listener) {
    if (typeof listener !== 'function') return () => {}
    this.logListeners.add(listener)
    if (this.running) this.followCoreLogs()
    return () => {
      this.logListeners.delete(listener)
      if (!this.hasEventListeners()) this.stopLogFollow()
    }
  }

  followState(listener) {
    if (typeof listener !== 'function') return () => {}
    this.stateListeners.add(listener)
    if (this.running) this.followCoreLogs()
    return () => {
      this.stateListeners.delete(listener)
      if (!this.hasEventListeners()) this.stopLogFollow()
    }
  }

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
            // core 可能刚好在重启/退出，下一轮按指数退避再连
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
          cookie: this.cookie,
          accept: 'text/event-stream',
          'cache-control': 'no-cache',
        },
      }, (res) => {
        if (res.statusCode !== 200) {
          if (res.statusCode === 401) this.cookie = ''
          res.resume()
          done(new Error(`远端 core 事件流 HTTP ${res.statusCode}`))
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
        done(error)
      })
      this.logRequest = req
      req.end()
    })
  }

  async stop() {
    this.stopped = true
    this.stopLogFollow()
    this.logListeners.clear()
    this.stateListeners.clear()
    this.statusListeners.clear()
    try {
      if (this.running) {
        await this.request('/api/quit', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', timeoutMs: 5000 })
      }
    } catch { /* core 可能已经退出 */ }
    const child = this.child
    this.child = null
    this.baseUrl = ''
    this.token = ''
    this.cookie = ''
    if (!child) return
    const closed = new Promise((resolve) => child.once('close', resolve))
    await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 2000))])
    try { child.kill() } catch { /* 已经退出 */ }
  }
}

const cores = new Map()

/** 一个 WSL 发行版/用户只保留一个 core 实例；重复调用拿到同一个。 */
export function getWslRemoteCore(options = {}) {
  const distro = String(options.distro || '').trim()
  const user = String(options.user || '').trim()
  const version = String(options.version || '').trim()
  const key = `${distro}\0${user}\0${version}`
  let core = cores.get(key)
  if (!core) {
    core = new WslRemoteCore({ ...options, distro, user, version })
    cores.set(key, core)
  }
  return core
}

export async function stopAllRemoteCores() {
  const list = [...cores.values()]
  cores.clear()
  await Promise.allSettled(list.map((core) => core.stop()))
}

/** 只读查询内存里已存在的 WSL core，不触发创建或拉起（供总览接口零阻塞探测）。 */
export function findWslRemoteCore({ distro, user = '', version } = {}) {
  const key = `${String(distro || '').trim()}\0${String(user || '').trim()}\0${String(version || '').trim()}`
  return cores.get(key) || null
}

/** 停掉某个 WSL 目标上的 core（设置页断开/停止远端服务用）。 */
export async function stopWslRemoteCore({ distro, user = '', version } = {}) {
  const key = `${String(distro || '').trim()}\0${String(user || '').trim()}\0${String(version || '').trim()}`
  const core = cores.get(key)
  if (!core) return false
  cores.delete(key)
  await core.stop()
  return true
}
