/**
 * Profile（配置环境）的列举、创建/复制、重命名与本地路径依赖重定向服务。
 *
 * 从 `src/server.js` 抽离：
 * - `TEMPLATE_PROFILES`、`initializedProfiles`、`rebaseLocalDeps` 为纯函数/常量直接导出；
 * - 涉及并发锁、设置更新、整合包撤销记录迁移与重装依赖的 `listProfiles` / `renameProfile` / `createProfile`
 *   通过 `createProfilesService(deps)` 工厂注入依赖，便于单元测试隔离。
 */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileManager as defaultFileManager } from '../filemanager.js'
import { readPackState, writePackState } from '../packs.js'
import {
  saveSettings as defaultSaveSettings,
  safeDshHome,
  safeEnvironmentPorts,
  safeInstancePorts,
  safeLaunchPresets,
  safeProfile,
} from '../settings.js'

export const TEMPLATE_PROFILES = ['web', 'headless', 'acp', 'sdk', 'sdk-minimal']

/** 磁盘上真的初始化过（目录里有 package.json）的 profile；不补默认名，环境迁移只认这些。 */
export function initializedProfiles(root) {
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name !== 'node_modules' && !entry.name.startsWith('.') && existsSync(join(root, entry.name, 'package.json')))
      .map((entry) => entry.name)
      .sort()
  } catch {
    return [] // 还没有 profiles 目录
  }
}

/**
 * 清单里的本地依赖（file: / link: / portal:）跟着 Profile 换位置。
 *
 * 相对路径以清单所在目录为基准——复制到另一个 Profile（甚至另一个用户目录）后，
 * 原样的 `link:../../plugins/x` 会指到不存在的目录，插件直接断。
 * 目标在旧目录里面的改成新目录下的对应位置；在旧目录外面的保留绝对路径，
 * 这样跨 home 的工作区仍指回原处，而不是复制完就坏。
 */
export function rebaseLocalDeps(manifest, fromDir, toDir) {
  let changed = false
  for (const key of ['dependencies', 'devDependencies', 'optionalDependencies']) {
    for (const [pkg, spec] of Object.entries(manifest?.[key] || {})) {
      const local = typeof spec === 'string' ? /^(file|link|portal):(.+)$/.exec(spec) : null
      if (!local) continue
      const target = isAbsolute(local[2]) ? local[2] : resolve(fromDir, local[2])
      // 前缀要带分隔符：`dsh-profiles-old` 不算 `dsh-profiles` 下面
      const inside = target.startsWith(`${fromDir}${sep}`)
      // 一律写成 /：pnpm 把 file:/link: 当 URL 解析，`file:C:\x` 会把盘符吃掉
      const nextPath = (inside ? join(toDir, relative(fromDir, target)) : target).replaceAll('\\', '/')
      const value = `${local[1]}:${nextPath}`
      if (value === spec) continue
      manifest[key][pkg] = value
      changed = true
    }
  }
  return changed
}

/**
 * 从主目录的 settings.yaml 里把 llm-pi-ai 那一段原样抠出来，拼成一份可直接落盘的
 * cordis.patch.yml：新建空白配置时种进去，模型路由就不用每个配置重配一遍。
 *
 * 只做文本搬运、不解析成对象再序列化：核心没有 YAML 依赖，块缩进搬运后结构和原文一致，
 * 交给 dsh 自己的 YAML 解析器读。抠不到 providers（没有这一段、或是流式写法）就返回空串，
 * 当作没这回事——种入失败不能挡住建配置。
 */
export function homeModelPatchText(settingsYamlText) {
  const lines = String(settingsYamlText ?? '').split(/\r?\n/)
  const start = lines.findIndex((line) => /^llm-pi-ai:\s*$/.test(line))
  if (start < 0) return ''
  const block = []
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i]
    if (line.trim() === '' || line.startsWith(' ') || line.startsWith('#')) block.push(line)
    else break
  }
  // 段里没有 providers 就没有可种的模型路由（空段、只有别的设置）。
  if (!block.some((line) => /^\s+providers:\s*$/.test(line) || /^\s+providers:\s+\S/.test(line))) return ''
  const body = block
    .map((line) => (line.startsWith('  ') ? line.slice(2) : line))
    .join('\n')
    .replace(/\n+$/, '')
  return [
    '# 从主目录 settings.yaml 种入的模型配置：新建配置时带过来的，之后在本配置的补丁层里单独改，互不影响。',
    '- id: llm-pi-ai',
    '  name: "@deepseek-ai/dsh-llm-pi-ai"',
    '  config:',
    body.split('\n').map((line) => (line.trim() ? `    ${line}` : line)).join('\n'),
    '',
  ].join('\n')
}

/**
 * 构建 Profile 管理服务（列举、创建/复制、原子重命名与失败回滚）。
 */
export function createProfilesService(deps = {}) {
  const fileManager = deps.fileManager || defaultFileManager
  const saveSettings = deps.saveSettings || defaultSaveSettings
  const getProfileName = deps.getProfileName || (() => 'web')
  const setProfileName = deps.setProfileName || (() => {})
  const homeDir = deps.homeDir || (() => '')
  const defaultHome = deps.defaultHome || homeDir
  const profileDirOf = deps.profileDirOf || ((p) => join(homeDir(), 'profiles', safeProfile(p)))
  const profileKey = deps.profileKey || ((p) => `${homeDir()}\0${p}`)
  const packDataDir = deps.packDataDir || (() => '')
  const packsPayload = deps.packsPayload || (() => ({}))
  const startingProfiles = deps.startingProfiles || new Set()
  const maintainingProfiles = deps.maintainingProfiles || new Set()
  const instanceList = deps.instanceList || (() => [])
  const withIdleProfile = deps.withIdleProfile || (async (_profile, fn) => fn())
  const withIdleProfileIn = deps.withIdleProfileIn || (async (_home, _profile, fn) => fn())
  const ensureProfileSkillsDir = deps.ensureProfileSkillsDir || (() => {})
  const profileSkeleton = deps.profileSkeleton || ((name) => ({ name: `dsh-profile-${name}`, private: true, dependencies: {} }))
  const runProfileInstall = deps.runProfileInstall || (async () => {})
  const pluginCommandVersion = deps.pluginCommandVersion || (async () => '')
  const onPortsUpdated = deps.onPortsUpdated || (() => {})
  const onPluginCacheReset = deps.onPluginCacheReset || (() => {})
  const onRenameAutoFix = deps.onRenameAutoFix || (() => {})
  const renameProfileInEnvironments = deps.renameProfileInEnvironments || (async () => {})
  const profileBootsWebIn = deps.profileBootsWebIn || (() => true)
  const snapshot = deps.snapshot || (async () => ({}))
  const emitState = deps.emitState || (async () => {})
  const pushLog = deps.pushLog || (() => {})
  const cliBlockedProfiles = deps.cliBlockedProfiles || new Set()

  /**
   * 可切换的 profile：磁盘上已初始化的 + 当前值。
   * 前导点开头的目录是启动器自己的内部目录（保留名 profile 的别名），不算 profile。
   */
  function listProfiles(root = join(homeDir(), 'profiles')) {
    const names = new Set(initializedProfiles(root))
    const current = getProfileName()
    if (current) names.add(current)
    return [...names].sort()
  }

  /** 改名要搬同一份依赖；Windows junction 常用绝对目标，直接 rename 会把插件链接留在旧目录。 */
  async function renameProfile(profile, nextName) {
    const from = safeProfile(profile)
    const name = safeProfile(nextName)
    if (from.startsWith('.') || from.toLowerCase() === 'node_modules' || cliBlockedProfiles.has(from.toLowerCase())) {
      throw new Error('系统配置不能重命名')
    }
    if (name.startsWith('.') || name.toLowerCase() === 'node_modules' || TEMPLATE_PROFILES.includes(name.toLowerCase()) || cliBlockedProfiles.has(name.toLowerCase())) {
      throw new Error('这个名称是系统保留名称，请换一个配置名称')
    }
    const original = profileDirOf(from)
    const target = profileDirOf(name)
    if (!existsSync(join(original, 'package.json')) || lstatSync(original).isSymbolicLink()) {
      throw new Error('只能重命名已初始化的配置目录')
    }
    if (from === name) return { ok: true, renamedProfile: name, ...packsPayload() }
    const root = dirname(original)
    const home = homeDir()
    const sameHome = (left) => fileManager.samePath(left, home)
    const targetKey = profileKey(name)
    let moved = false
    let targetHeld = false
    try {
      await withIdleProfile(from, async () => {
        if (readdirSync(root).some((entry) => entry.toLowerCase() === name.toLowerCase())) throw new Error(`配置「${name}」已存在`)
        if (startingProfiles.has(targetKey) || maintainingProfiles.has(targetKey) || instanceList().some((proc) => proc.profile === name && sameHome(proc.home))) {
          throw new Error('正在修改这个配置，等操作结束再试')
        }
        maintainingProfiles.add(targetKey)
        targetHeld = true
        const links = []
        const writes = []
        const rebase = (path) => {
          if (!isAbsolute(path)) return path
          const rel = relative(original, path)
          return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) ? join(target, rel) : path
        }
        const scan = (dir) => {
          for (const entry of readdirSync(dir, { withFileTypes: true })) {
            const path = join(dir, entry.name)
            if (entry.isSymbolicLink()) {
              const before = readlinkSync(path)
              const after = rebase(before)
              if (after !== before) {
                let directory = true
                try { directory = statSync(path).isDirectory() } catch {}
                links.push({ path: join(target, relative(original, path)), before, after, type: directory ? fileManager.directoryLinkType : 'file' })
              }
            } else if (entry.isDirectory()) scan(path)
          }
        }
        scan(original)
        const rewrite = (path, content) => {
          const before = existsSync(path) ? readFileSync(path) : null
          writes.push({ path, before })
          mkdirSync(dirname(path), { recursive: true })
          writeFileSync(path, content)
        }
        const changedLinks = []
        const packFile = join(packDataDir(), 'packs', 'installed.json')
        try {
          renameSync(original, target)
          moved = true
          for (const link of links) {
            changedLinks.push(link)
            unlinkSync(link.path)
            symlinkSync(link.after, link.path, link.type)
          }
          const manifestFile = join(target, 'package.json')
          const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'))
          if (manifest.name === `dsh-profile-${from}`) manifest.name = `dsh-profile-${name}`
          for (const key of ['dependencies', 'devDependencies', 'optionalDependencies']) {
            for (const [pkg, spec] of Object.entries(manifest[key] || {})) {
              const local = typeof spec === 'string' ? /^(file|link|portal):(.+)$/.exec(spec) : null
              if (local) manifest[key][pkg] = `${local[1]}:${rebase(local[2])}`
            }
          }
          rewrite(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`)
          const pathText = (text) => {
            for (const [before, after] of [[original, target], [original.replaceAll('\\', '/'), target.replaceAll('\\', '/')], [original.replaceAll('\\', '\\\\'), target.replaceAll('\\', '\\\\')]]) {
              text = text.split(`${before}/`).join(`${after}/`).split(`${before}\\`).join(`${after}\\`).split(`${before}"`).join(`${after}"`).split(`${before}'`).join(`${after}'`)
            }
            return text
          }
          const bin = join(target, 'node_modules', '.bin')
          const metadata = [join(target, 'pnpm-lock.yaml'), join(target, 'node_modules', '.modules.yaml'), ...(existsSync(bin) ? readdirSync(bin).map((entry) => join(bin, entry)) : [])]
          for (const file of metadata) {
            if (!existsSync(file) || !lstatSync(file).isFile()) continue
            const before = readFileSync(file, 'utf8')
            const after = pathText(before)
            if (after !== before) rewrite(file, after)
          }
          const installed = readPackState(packDataDir())
          const prefix = `profiles/${from}/`
          const renamedPacks = installed.packs.map((record) => {
            if (record.profile !== from) return record
            const files = (record.files || []).map((item) => {
              if (!item.rel.startsWith(prefix)) return item
              const rel = `profiles/${name}/${item.rel.slice(prefix.length)}`
              if (item.existed) rewrite(join(record.backupDir, 'files', rel), readFileSync(join(record.backupDir, 'files', item.rel)))
              return { ...item, rel }
            })
            return { ...record, profile: name, files }
          })
          if (installed.packs.some((record) => record.profile === from)) {
            writes.push({ path: packFile, before: existsSync(packFile) ? readFileSync(packFile) : null })
            writePackState(packDataDir(), { packs: renamedPacks })
          }
          const ports = (value) => Object.fromEntries(Object.entries(safeInstancePorts(value)).map(([key, port]) => [key.endsWith(`@${from}`) ? `${key.slice(0, key.indexOf('@'))}@${name}` : key, port]))
          const saved = await saveSettings((current) => ({
            launchPresets: safeLaunchPresets(current.launchPresets).map((entry) => entry.profile === from && sameHome(entry.dshHome || defaultHome()) ? { ...entry, profile: name } : entry),
            ...(sameHome(defaultHome()) ? { profile: current.profile === from ? name : current.profile, instancePorts: ports(current.instancePorts) } : {}),
            environmentPorts: Object.fromEntries(Object.entries(safeEnvironmentPorts(current.environmentPorts)).map(([dir, value]) => [dir, sameHome(dir) ? ports(value) : value])),
            autoPorts: Object.fromEntries(Object.entries(safeEnvironmentPorts(current.autoPorts)).map(([dir, value]) => [dir, sameHome(dir) ? ports(value) : value])),
          }))
          onPortsUpdated(saved)
          if (sameHome(defaultHome())) {
            setProfileName(saved.profile)
          }
        } catch (error) {
          // 配置落盘失败也要回到旧名称，不能留下半改名的环境。
          for (const { path, before } of writes.reverse()) {
            if (before) writeFileSync(path, before)
            else if (existsSync(path)) unlinkSync(path)
          }
          for (const link of changedLinks.reverse()) {
            try { unlinkSync(link.path) } catch (err) { if (err.code !== 'ENOENT') throw err }
            symlinkSync(link.before, link.path, link.type)
          }
          if (moved) { renameSync(target, original); moved = false }
          throw error
        }
      })
    } finally {
      // 原锁文件跟着目录搬走，等 withIdleProfile 关闭句柄后在新位置清理。
      if (moved) { try { unlinkSync(join(target, 'lock')) } catch {} }
      if (targetHeld) maintainingProfiles.delete(targetKey)
    }
    onPluginCacheReset()
    onRenameAutoFix(home, from, name)
    await renameProfileInEnvironments(home, from, name).catch((error) => pushLog(`[实例] 改名后更新实例记录失败：${error instanceof Error ? error.message : error}`))
    pushLog(`已重命名配置「${from}」为「${name}」`)
    await emitState()
    return { ok: true, ...packsPayload(), renamedProfile: name, profile: name, state: await snapshot(), webProfiles: listProfiles().filter((p) => profileBootsWebIn(home, p)) }
  }

  /**
   * 建 Profile：`source` 给了就把那份配置复制过来（插件清单、开关、MCP、补丁层），
   * 复制完在目标环境里重装依赖。`sourceHome` 是来源所在的那个用户目录，空 = 当前环境。
   */
  async function createProfile(profile, source = '', sourceHome = '') {
    const name = safeProfile(profile)
    const from = source ? safeProfile(source) : ''
    if (name.startsWith('.') || name.toLowerCase() === 'node_modules' || TEMPLATE_PROFILES.includes(name.toLowerCase()) || cliBlockedProfiles.has(name.toLowerCase())) {
      throw new Error('这个名称是系统保留名称，请换一个配置名称')
    }
    const home = homeDir()
    const fromHome = from ? safeDshHome(sourceHome) || home : ''
    const root = join(home, 'profiles')
    await mkdir(root, { recursive: true })
    if (readdirSync(root).some((entry) => entry.toLowerCase() === name.toLowerCase())) throw new Error(`配置「${name}」已存在`)
    const original = from ? join(fromHome, 'profiles', from) : ''
    if (from && !existsSync(join(original, 'package.json'))) throw new Error(`配置「${from}」尚未初始化，不能复制`)
    const target = join(home, 'profiles', name)
    const targetKey = `${home}\0${name}`
    if (maintainingProfiles.has(targetKey)) throw new Error(`配置「${name}」正在修改，稍后再试`)
    await withIdleProfileIn(from ? fromHome : home, from || name, async () => {
      if (from) maintainingProfiles.add(targetKey)
      const staging = mkdtempSync(join(root, '.dsh-profile-'))
      let created = false
      try {
        if (from) {
          ensureProfileSkillsDir(fromHome, from)
          await cp(original, staging, {
            recursive: true,
            filter: (path) => !['node_modules', '.git', 'lock'].includes(basename(path)) && !lstatSync(path).isSymbolicLink(),
          })
        }
        const manifest = from ? JSON.parse(await readFile(join(staging, 'package.json'), 'utf8')) : profileSkeleton(name)
        manifest.name = `dsh-profile-${name}`
        manifest.private = true
        if (from) rebaseLocalDeps(manifest, original, target)
        await writeFile(join(staging, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`)
        if (from) await rm(join(staging, 'pnpm-lock.yaml'), { force: true })
        if (!existsSync(join(staging, 'pnpm-workspace.yaml'))) await writeFile(join(staging, 'pnpm-workspace.yaml'), 'packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\n')
        await mkdir(target)
        created = true
        await cp(staging, target, { recursive: true })
        // 新建空白配置时把主目录 settings.yaml 里的模型路由种进来，不然每个新配置都要
        // 重新配一遍模型（复制来源的分支上面已经连补丁层一起拷了，这里只补空白那条路）。
        // dsh 初始化 profile 时只在补丁层不存在才写模板，预置的这份不会被覆盖。
        if (!from) {
          let patch = ''
          try { patch = homeModelPatchText(readFileSync(join(home, 'settings.yaml'), 'utf8')) } catch { patch = '' }
          const patchPath = join(target, 'cordis.patch.yml')
          if (patch && !existsSync(patchPath)) {
            writeFileSync(patchPath, patch)
            pushLog(`已把主目录设置里的模型配置带到「${name}」`)
          }
        }
        if (['dependencies', 'devDependencies', 'optionalDependencies'].some((key) => Object.keys(manifest[key] || {}).length)) {
          await runProfileInstall(await pluginCommandVersion(name), { profile: name })
        }
        pushLog(from
          ? `已复制配置「${from}」为「${name}」${fromHome === home ? '' : `（来源目录 ${fromHome}）`}`
          : `已创建配置「${name}」`)
      } catch (error) {
        if (created) await rm(target, { recursive: true, force: true })
        throw error
      } finally {
        await rm(staging, { recursive: true, force: true })
        if (from) maintainingProfiles.delete(targetKey)
      }
    })
    await emitState()
    return { ok: true, createdProfile: name, ...packsPayload() }
  }

  return {
    listProfiles,
    renameProfile,
    createProfile,
  }
}
