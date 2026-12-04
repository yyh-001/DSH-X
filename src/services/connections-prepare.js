/**
 * 远端连接（WSL / SSH）的 CRUD、凭据解析与远端 core 准备状态机。
 *
 * 从 server.js 拆出：独立承载连接的保存、删除、测试与「建链 → 识别 → 安装确认 → 启动握手」
 * 全流程，方便单测并在异步路由上走非阻塞的 protectAsync / revealAsync（避免 Windows DPAPI
 * 同步拉起 PowerShell 阻塞事件循环）。
 */
import { randomBytes } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  SSH_AUTH_TYPES,
  safeConnection,
  safeConnectionId,
  safeConnectionName,
  safeConnections,
  safeHostKeyFingerprint,
  safeLaunchPresets,
  safeSshHost,
  safeSshKeyPath,
  safeSshPort,
  safeSshPorts,
  safeSshUsername,
  safeWslDistro,
  safeWslUser,
} from '../settings.js'
import { REMOTE_REASON, remoteError } from '../remote.js'

export const PREPARE_LOG_LIMIT = 120
export const CONNECTION_LOG_LIMIT = 120

export class PrepareCancelledError extends Error {
  constructor() {
    super('连接已取消')
    this.name = 'PrepareCancelledError'
  }
}

export function sameConnectionTarget(left, right) {
  if (!left || !right || left.kind !== right.kind) return false
  return left.kind === 'wsl'
    ? left.wslDistro === right.wslDistro && (left.wslUser || '') === (right.wslUser || '')
    : left.host === right.host && left.port === right.port && left.username === right.username
}

export function connectionPrepareTarget(connection) {
  if (connection.kind === 'wsl') {
    return {
      kind: 'wsl',
      label: ['WSL', connection.wslDistro, connection.wslUser].filter(Boolean).join(' · '),
      distro: connection.wslDistro,
      ...(connection.wslUser ? { user: connection.wslUser } : {}),
    }
  }
  return {
    kind: 'ssh',
    label: `${connection.username}@${connection.host}:${connection.port || 22}`,
    host: connection.host,
    port: connection.port || 22,
    username: connection.username,
  }
}

export function newConnectionPrepare(connection) {
  const target = connectionPrepareTarget(connection)
  const channelTitle = connection.kind === 'wsl' ? '正在启动并连接发行版' : '连接远端主机'
  return {
    connectionId: connection.id,
    requestId: `cp-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`,
    kind: connection.kind,
    name: connection.name,
    target,
    status: 'running',
    steps: [
      { id: 'channel', title: channelTitle, status: 'pending', detail: '', startedAt: 0, endedAt: 0, progress: null },
      { id: 'identify', title: '识别设备', status: 'pending', detail: '', startedAt: 0, endedAt: 0, progress: null },
      { id: 'deploy', title: '安装 dsh-x-core', status: 'pending', detail: '', startedAt: 0, endedAt: 0, progress: null },
      { id: 'handshake', title: '启动并检查兼容性', status: 'pending', detail: '', startedAt: 0, endedAt: 0, progress: null },
    ],
    install: null,
    logs: [],
    error: '',
    errorCode: '',
    hostname: '',
    osUser: '',
    remoteHome: '',
    cancelled: false,
    confirmInstall: null,
    startedAt: Date.now(),
    endedAt: 0,
  }
}

export function publicPrepare(session) {
  return {
    connectionId: session.connectionId,
    requestId: session.requestId,
    kind: session.kind,
    name: session.name,
    target: session.target,
    status: session.status,
    steps: session.steps.map((step) => ({ ...step })),
    install: session.install,
    logs: session.logs.slice(-PREPARE_LOG_LIMIT),
    error: session.error,
    errorCode: session.errorCode,
    hostname: session.hostname,
    osUser: session.osUser,
    remoteHome: session.remoteHome,
    startedAt: session.startedAt,
    endedAt: session.endedAt,
  }
}

export function createConnectionsPrepareService(deps) {
  const {
    getDataDir,
    getAppVersion,
    getConnections,
    setConnections,
    setSshPorts,
    getWslSettings,
    connectionTests,
    connectionRuntime,
    connectionPrepares,
    connectionLogs,
    connectionSecretsStore,
    connectionSecretsForAsync,
    loadSettings,
    loadSettingsSync,
    saveSettings,
    dropRemoteShadowInstances,
    stopSshRemoteCore,
    liveInstanceList,
    resolveProxy,
    getWslRemoteCore,
    getSshRemoteCore,
    rememberSshHostKey,
    listWslDistros,
    pickDistro,
    createWslBackend,
    testSshConnection,
    resolveRemoteHome,
    emit,
    emitState,
  } = deps

  async function protectSecret(plain) {
    const store = connectionSecretsStore()
    return typeof store.protectAsync === 'function' ? store.protectAsync(plain) : store.protect(plain)
  }

  function publicConnectionRuntime() {
    return Object.fromEntries([...connectionRuntime].map(([id, value]) => [id, {
      status: value.status || 'offline',
      hostname: value.hostname || '',
      osUser: value.osUser || '',
      remoteHome: value.remoteHome || '',
      installPath: value.installPath || '',
      version: value.version || '',
      error: value.error || '',
      at: value.at || 0,
      lastOnlineAt: value.lastOnlineAt || 0,
    }]))
  }

  function setConnectionRuntime(id, patch) {
    const previous = connectionRuntime.get(id) || {}
    const next = { ...previous, ...patch, at: Date.now() }
    if (patch.status === 'online') next.lastOnlineAt = Date.now()
    connectionRuntime.set(id, next)
  }

  function emitPrepare(session) {
    emit('connection', publicPrepare(session))
  }

  function prepareStep(session, id, patch) {
    const step = session.steps.find((item) => item.id === id)
    if (!step) return
    Object.assign(step, patch)
    const now = Date.now()
    if (patch.status === 'running' && !step.startedAt) step.startedAt = now
    if (['done', 'error', 'waiting', 'cancelled'].includes(patch.status)) step.endedAt = now
    emitPrepare(session)
  }

  function appendConnectionLog(connectionId, level, message) {
    const id = safeConnectionId(connectionId)
    const text = String(message || '').trim()
    if (!id || !text) return
    const logs = connectionLogs.get(id) || []
    logs.push({ at: Date.now(), level: level === 'error' || level === 'warn' ? level : 'info', message: text.slice(0, 2000) })
    if (logs.length > CONNECTION_LOG_LIMIT) logs.splice(0, logs.length - CONNECTION_LOG_LIMIT)
    connectionLogs.set(id, logs)
  }

  function prepareLog(session, message, level = 'info') {
    const text = String(message || '')
      .replace(/([?&]token=)[^\s&]+/gu, '$1***')
      .replace(/(password|passphrase)\s*[:=]\s*\S+/giu, '$1=***')
      .slice(0, 2000)
    if (!text) return
    appendConnectionLog(session.connectionId, level, text)
    session.logs.push({ at: Date.now(), level, message: text })
    if (session.logs.length > PREPARE_LOG_LIMIT * 2) session.logs.splice(0, session.logs.length - PREPARE_LOG_LIMIT)
    emitPrepare(session)
  }

  function localCoreTarballBytes(version) {
    const candidates = [
      String(process.env.DSH_CORE_TARBALL || '').trim(),
      join(getDataDir(), `dsh-x-core-${version}.tgz`),
      join(process.cwd(), 'release', `dsh-x-core-${version}.tgz`),
      join(tmpdir(), `dsh-x-core-${version}.tgz`),
    ].filter(Boolean)
    for (const candidate of candidates) {
      try {
        if (existsSync(candidate)) {
          const info = statSync(candidate)
          if (info.isFile()) return info.size
        }
      } catch { /* 读不到大小不影响安装 */ }
    }
    return null
  }

  /**
   * 保存连接：没给 id 就新建；给了 id 就更新。密码/口令只在页面显式传新值时重新加密，
   * 空字符串表示保持不变，clearPassword/clearPassphrase 才真正删掉。
   */
  async function saveConnectionFromBody(body) {
    const stored = await loadSettings()
    const list = safeConnections(stored.connections)
    const id = safeConnectionId(body.id)
    const existing = id ? list.find((item) => item.id === id) || null : null
    if (id && !existing) throw new Error('这个连接已不存在，请刷新后重试')
    const kind = body.kind === 'ssh' ? 'ssh' : 'wsl'
    if (existing && existing.kind !== kind) throw new Error('连接类型不能修改，请新建一个连接')
    const name = safeConnectionName(body.name) || existing?.name || ''
    let draft
    if (kind === 'wsl') {
      draft = {
        id: existing?.id || randomBytes(8).toString('hex'),
        name,
        kind,
        wslDistro: safeWslDistro(body.wslDistro),
        wslUser: safeWslUser(body.wslUser),
      }
    } else {
      const passwordSecret = body.clearPassword === true
        ? ''
        : (typeof body.password === 'string' && body.password ? await protectSecret(body.password) : existing?.passwordSecret || '')
      const passphraseSecret = body.clearPassphrase === true
        ? ''
        : (typeof body.passphrase === 'string' && body.passphrase ? await protectSecret(body.passphrase) : existing?.passphraseSecret || '')
      draft = {
        id: existing?.id || randomBytes(8).toString('hex'),
        name,
        kind,
        host: safeSshHost(body.host),
        port: safeSshPort(body.port),
        username: safeSshUsername(body.username),
        authType: body.authType,
        privateKeyPath: safeSshKeyPath(body.privateKeyPath),
        sshConfigAlias: body.sshConfigAlias,
        hostKeyFingerprint: safeHostKeyFingerprint(body.hostKeyFingerprint ?? existing?.hostKeyFingerprint),
        passwordSecret,
        passphraseSecret,
      }
    }
    const connection = safeConnection(draft)
    if (!connection) throw new Error(kind === 'wsl' ? '请选择一个 WSL 发行版' : 'SSH 主机、用户名和私钥路径要填完整')
    if (list.some((item) => item.id !== connection.id && sameConnectionTarget(item, connection))) {
      throw new Error('已经有一个相同目标的连接')
    }
    const next = existing
      ? list.map((item) => item.id === connection.id ? connection : item)
      : [...list, connection]
    await saveSettings({ connections: next })
    setConnections(safeConnections(next))
    // SSH 连接的主机/凭据/指纹变了：旧 core 和旧隧道不能继续用。
    const sshChanged = connection.kind === 'ssh' && existing && ['host', 'port', 'username', 'authType', 'privateKeyPath', 'passwordSecret', 'passphraseSecret', 'hostKeyFingerprint']
      .some((field) => (existing[field] || '') !== (connection[field] || ''))
    if (sshChanged) {
      dropRemoteShadowInstances(connection)
      await stopSshRemoteCore(connection.id)
    }
    await emitState()
    return connection
  }

  async function removeConnectionById(id) {
    const clean = safeConnectionId(id)
    if (!clean) throw new Error('连接 id 不合法')
    const stored = await loadSettings()
    const list = safeConnections(stored.connections)
    if (!list.some((item) => item.id === clean)) throw new Error('这个连接已不存在')
    const used = safeLaunchPresets(stored.launchPresets).filter((item) => item.connectionId === clean)
    if (used.length) throw new Error(`还有 ${used.length} 个启动项在用这个连接，先把它们改到别的连接或删掉`)
    const live = liveInstanceList().filter((proc) => proc.connectionId === clean)
    if (live.length) throw new Error('这个连接还有实例在跑，先停止再删除')
    const ports = { ...safeSshPorts(stored.sshPorts) }
    delete ports[clean]
    await saveSettings({ connections: list.filter((item) => item.id !== clean), sshPorts: ports })
    setConnections(safeConnections(list.filter((item) => item.id !== clean)))
    setSshPorts(ports)
    connectionTests.delete(clean)
    connectionRuntime.delete(clean)
    connectionPrepares.delete(clean)
    connectionLogs.delete(clean)
    await stopSshRemoteCore(clean)
    await emitState()
  }

  async function runConnectionPrepare(session, connection) {
    try {
      const appVersion = getAppVersion()
      const proxy = resolveProxy()
      const stored = loadSettingsSync()
      let core = null
      let identity = null
      let backend = null

      // 1. 建链
      prepareStep(session, 'channel', { status: 'running', detail: `正在连接 ${session.target.label}` })
      prepareLog(session, `正在连接 ${session.target.label}`)
      if (connection.kind === 'wsl') {
        core = getWslRemoteCore({
          distro: connection.wslDistro,
          user: connection.wslUser || '',
          version: appVersion,
          packageSpec: String(process.env.DSH_CORE_TARBALL || '').trim() || undefined,
          proxy,
        })
        backend = core.backend
      } else {
        core = getSshRemoteCore({
          connection,
          version: appVersion,
          secrets: await connectionSecretsForAsync(connection),
          source: stored.downloadSource || 'official',
          cacheDir: getDataDir(),
        })
        backend = core.backend
      }
      identity = await backend.resolveIdentity()
      if (session.cancelled) throw new PrepareCancelledError()
      if (connection.kind === 'ssh') {
        await rememberSshHostKey(connection, backend.hostKeyFingerprint)
      }
      session.osUser = identity.user || ''
      session.remoteHome = resolveRemoteHome('~/.dsh', identity.home)
      const hostProbe = await backend.exec('hostname', { timeoutMs: 10000 }).catch(() => null)
      session.hostname = String(hostProbe?.stdout || '').trim() || (connection.kind === 'wsl' ? connection.wslDistro : connection.host)
      prepareStep(session, 'channel', {
        status: 'done',
        detail: ['已连接', session.hostname, session.osUser].filter(Boolean).join(' · '),
      })
      prepareLog(session, `已连接 ${session.hostname}${session.osUser ? `（${session.osUser}）` : ''}`)

      // 2. 识别设备 / 已安装状态
      prepareStep(session, 'identify', { status: 'running', detail: '读取远端设备和安装状态' })
      const inspected = await core.inspectInstall()
      if (session.cancelled) throw new PrepareCancelledError()
      core._installed = Boolean(inspected.installed)
      session.install = {
        needed: !inspected.installed,
        version: appVersion,
        path: inspected.root,
        sizeBytes: localCoreTarballBytes(appVersion),
        targetLabel: connection.kind === 'wsl'
          ? [session.target.label, session.osUser].filter(Boolean).join(' · ')
          : session.target.label,
      }
      prepareStep(session, 'identify', {
        status: 'done',
        detail: [session.hostname, session.osUser, inspected.installed ? `已安装 ${appVersion}` : '尚未安装']
          .filter(Boolean).join(' · '),
      })
      prepareLog(session, inspected.installed
        ? `远端已安装 dsh-x-core ${appVersion}，跳过安装`
        : `远端尚未安装 dsh-x-core ${appVersion}`)

      // 3. 安装（首次需要用户确认）
      if (!inspected.installed) {
        prepareStep(session, 'deploy', { status: 'waiting', detail: '等待确认安装…' })
        session.status = 'awaiting-install'
        emitPrepare(session)
        prepareLog(session, '需要安装 dsh-x-core，等待用户确认')
        const approved = await new Promise((resolve) => { session.confirmInstall = resolve })
        session.confirmInstall = null
        if (!approved || session.cancelled) throw new PrepareCancelledError()
        session.status = 'running'
        prepareStep(session, 'deploy', { status: 'running', detail: `正在安装 dsh-x-core ${appVersion}` })
        prepareLog(session, `开始安装 dsh-x-core ${appVersion} 到 ${inspected.root}`)
        await core.install({
          onProgress: (progress) => {
            const step = session.steps.find((item) => item.id === 'deploy')
            if (!step) return
            step.progress = progress
            if (progress?.label) step.detail = progress.label
            emitPrepare(session)
          },
          onLog: (line) => prepareLog(session, line),
        })
        core._installed = true
        prepareStep(session, 'deploy', { status: 'done', detail: `dsh-x-core ${appVersion} 安装完成`, progress: { percent: 100, label: '安装完成' } })
        prepareLog(session, `dsh-x-core ${appVersion} 安装完成`)
      } else {
        prepareStep(session, 'deploy', { status: 'done', detail: `已安装 dsh-x-core ${appVersion}` })
      }
      if (session.cancelled) throw new PrepareCancelledError()

      // 4. 启动并检查
      prepareStep(session, 'handshake', { status: 'running', detail: '启动 dsh-x-core 并检查兼容性' })
      prepareLog(session, '正在启动 dsh-x-core…')
      await core.start(connection.kind === 'wsl' ? { proxy } : {})
      if (session.cancelled) {
        await core.stop().catch(() => {})
        throw new PrepareCancelledError()
      }
      await core.json('/api/state', { timeoutMs: 15000 })
      const targetHome = session.remoteHome
      if (targetHome && core.appliedHome !== targetHome) {
        await core.json('/api/settings', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ dshHome: targetHome }),
        })
        core.appliedHome = targetHome
      }
      prepareStep(session, 'handshake', { status: 'done', detail: `已就绪 · ${targetHome || '~/.dsh'}` })
      prepareLog(session, 'dsh-x-core 已就绪，兼容性检查通过')

      setConnectionRuntime(connection.id, {
        status: 'online',
        hostname: session.hostname,
        osUser: session.osUser,
        remoteHome: targetHome,
        installPath: inspected.root,
        version: appVersion,
        error: '',
      })
      connectionTests.set(connection.id, {
        ok: true,
        at: Date.now(),
        detail: {
          kind: connection.kind,
          user: session.osUser,
          host: session.hostname,
          home: targetHome,
        },
      })
      session.status = 'ready'
      session.endedAt = Date.now()
      emitPrepare(session)
      await emitState()
    } catch (error) {
      if (error instanceof PrepareCancelledError || session.cancelled) {
        session.status = 'cancelled'
        session.endedAt = Date.now()
        for (const step of session.steps) {
          if (step.status === 'running' || step.status === 'waiting') {
            step.status = 'cancelled'
            step.endedAt = Date.now()
          }
        }
        prepareLog(session, '连接已取消', 'warn')
        if (!connectionRuntime.get(connection.id)?.status || connectionRuntime.get(connection.id)?.status !== 'online') {
          setConnectionRuntime(connection.id, { status: 'offline' })
        }
        emitPrepare(session)
        await emitState().catch(() => {})
        return
      }
      const message = error instanceof Error ? error.message : String(error)
      session.status = 'error'
      session.error = message
      session.errorCode = error?.reasonCode || ''
      session.endedAt = Date.now()
      const active = session.steps.find((step) => step.status === 'running' || step.status === 'waiting')
      if (active) {
        active.status = 'error'
        active.detail = message
        active.endedAt = Date.now()
      }
      prepareLog(session, message, 'error')
      setConnectionRuntime(connection.id, { status: 'error', error: message })
      emitPrepare(session)
      await emitState().catch(() => {})
    }
  }

  function startConnectionPrepare(connection) {
    const existing = connectionPrepares.get(connection.id)
    if (existing && (existing.status === 'running' || existing.status === 'awaiting-install')) return existing
    const cutoff = Date.now() - 15 * 60 * 1000
    for (const [id, session] of connectionPrepares) {
      if (['ready', 'error', 'cancelled'].includes(session.status) && (session.endedAt || 0) < cutoff) connectionPrepares.delete(id)
    }
    const session = newConnectionPrepare(connection)
    connectionPrepares.set(connection.id, session)
    setConnectionRuntime(connection.id, { status: 'preparing', error: '' })
    emitPrepare(session)
    void emitState().catch(() => {})
    void runConnectionPrepare(session, connection)
    return session
  }

  function confirmConnectionPrepare(id) {
    const session = connectionPrepares.get(id)
    if (!session || session.status !== 'awaiting-install' || !session.confirmInstall) {
      throw new Error('这个连接现在不在等待安装确认')
    }
    const confirm = session.confirmInstall
    session.confirmInstall = null
    session.status = 'running'
    emitPrepare(session)
    confirm(true)
    return session
  }

  function cancelConnectionPrepare(id) {
    const session = connectionPrepares.get(id)
    if (!session) throw new Error('这个连接没有正在进行的准备流程')
    if (session.status === 'ready' || session.status === 'error' || session.status === 'cancelled') return session
    session.cancelled = true
    session.status = 'cancelled'
    session.endedAt = Date.now()
    for (const step of session.steps) {
      if (step.status === 'running' || step.status === 'waiting') {
        step.status = 'cancelled'
        step.endedAt = Date.now()
      }
    }
    const confirm = session.confirmInstall
    session.confirmInstall = null
    confirm?.(false)
    prepareLog(session, '连接已取消', 'warn')
    emitPrepare(session)
    return session
  }

  async function testConnectionConfig(connection, secrets, { remember = false } = {}) {
    if (connection.kind === 'wsl') {
      const listed = await listWslDistros({ force: true })
      if (!listed.available) throw remoteError(REMOTE_REASON.wslUnavailable, listed.error || '当前没有可用的 WSL 环境')
      const picked = pickDistro(connection.wslDistro, listed.distros)
      if (picked.missing) throw remoteError(REMOTE_REASON.distroMissing, `未找到名为 ${connection.wslDistro} 的 WSL 发行版`)
      const backend = createWslBackend({ distro: picked.name || connection.wslDistro, user: connection.wslUser || '' })
      const identity = await backend.resolveIdentity()
      return { kind: 'wsl', distro: picked.name || connection.wslDistro, user: identity.user, home: identity.home }
    }
    const detail = await testSshConnection(connection, secrets)
    if (remember && connection.id) await rememberSshHostKey(connection, detail.hostKeyFingerprint)
    return detail
  }

  /** 未保存的表单也能测试：合并已有连接的字段和密码，只有显式输入的新密码才覆盖。 */
  function connectionDraftFromBody(body) {
    const connections = getConnections()
    const existing = body.id ? connections.find((item) => item.id === safeConnectionId(body.id)) || null : null
    const kind = body.kind === 'ssh' ? 'ssh' : body.kind === 'wsl' ? 'wsl' : existing?.kind || ''
    if (kind === 'wsl') {
      const distro = safeWslDistro(body.wslDistro ?? existing?.wslDistro) || getWslSettings().defaultDistro
      if (!distro) throw new Error('请选择一个 WSL 发行版')
      const user = safeWslUser(body.wslUser ?? existing?.wslUser)
      return { id: existing?.id || '', kind: 'wsl', wslDistro: distro, wslUser: user }
    }
    if (kind !== 'ssh') throw new Error('请选择连接类型')
    const base = existing || {}
    const host = safeSshHost(body.host ?? base.host)
    const port = safeSshPort(body.port ?? base.port)
    const username = safeSshUsername(body.username ?? base.username)
    const authType = SSH_AUTH_TYPES.includes(body.authType) ? body.authType : base.authType || 'password'
    const privateKeyPath = safeSshKeyPath(body.privateKeyPath ?? base.privateKeyPath)
    if (!host || !username) throw new Error('SSH 主机和用户名要填完整')
    if (authType === 'key' && !privateKeyPath) throw new Error('私钥路径不能为空')
    return {
      id: existing?.id || '',
      kind: 'ssh',
      host,
      port,
      username,
      authType,
      ...(privateKeyPath ? { privateKeyPath } : {}),
      hostKeyFingerprint: safeHostKeyFingerprint(body.hostKeyFingerprint ?? base.hostKeyFingerprint),
    }
  }

  async function connectionSecretsFromBody(body, connection) {
    const connections = getConnections()
    const existing = connection?.id ? connections.find((item) => item.id === connection.id) || null : null
    const stored = existing ? await connectionSecretsForAsync(existing) : { password: '', passphrase: '' }
    return {
      password: typeof body.password === 'string' && body.password ? body.password : stored.password,
      passphrase: typeof body.passphrase === 'string' && body.passphrase ? body.passphrase : stored.passphrase,
    }
  }

  async function markConnectionTest(id, result) {
    connectionTests.set(id, result)
    await emitState()
  }

  return {
    sameConnectionTarget,
    saveConnectionFromBody,
    removeConnectionById,
    PrepareCancelledError,
    connectionPrepareTarget,
    newConnectionPrepare,
    publicPrepare,
    publicConnectionRuntime,
    setConnectionRuntime,
    emitPrepare,
    prepareStep,
    appendConnectionLog,
    prepareLog,
    localCoreTarballBytes,
    runConnectionPrepare,
    startConnectionPrepare,
    confirmConnectionPrepare,
    cancelConnectionPrepare,
    testConnectionConfig,
    connectionDraftFromBody,
    connectionSecretsFromBody,
    markConnectionTest,
  }
}
