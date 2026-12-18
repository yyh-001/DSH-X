/**
 * 版本保留 / 保护规则的唯一实现。
 *
 * 页面上的「为什么还留着」、自动清理（pruneVersions）、手动清理和卸载拦截必须得到同一份结论：
 * 规则原先只藏在 pruneVersions 里的一段 pinned 数组，界面只能自己猜，多一个调用方各写一遍迟早漂移。
 *
 * 语义沿用原来的 versionsToKeep：
 * - versions[0] 是刚装的（或配置里排最前的），永远占一个保留名额；其余按 semver 从高到低补满 limit - 1 个；
 * - 正在跑的实例、启动项钉住的版本、启动项当前 / 上一次用的版本、环境固定的版本，不论名额都额外保留。
 *
 * 除 keep 集合外还给出每个版本的原因与引用（usage）。「保留名额」只是自动清理保留它的理由，
 * 不是禁止显式卸载的理由——调用方按 code 区分；只有 keep-quota 不阻止手动卸载。
 */

import { cmpVer, parseVer } from '../version.js'

/**
 * 本地版本只认本地实例：SSH / WSL 远端实例和远端 core 实例跑的是远端版本，不是本机版本占用，
 * 不能拿它们的 version 来保护或阻止同名本地版本。
 */
export function isLocalVersionInstance(proc) {
  return Boolean(proc) && proc.backend !== 'ssh' && proc.backend !== 'wsl' && !proc.remoteCore
}

/**
 * 本地版本只认本机启动项：backend 为 ssh / wsl 的远端启动项记录的是远端版本（version / usedVersion / prevVersion），
 * 只供远端启动与回退使用，不能锁住本地同名版本。
 */
export function isLocalVersionLaunchPreset(preset) {
  return Boolean(preset) && preset.backend !== 'ssh' && preset.backend !== 'wsl'
}

/** 比较 semver 排序用；与 server.js 里原 versionsToKeep 的写法保持一致（认不出的版本按 0 排）。 */
function compareVersionsDesc(a, b) {
  return cmpVer(parseVer(b) ?? parseVer('0'), parseVer(a) ?? parseVer('0'))
}

function normalizeList(value) {
  return Array.isArray(value) ? value : value == null ? [] : [value]
}

/**
 * 计算保留集合、保护原因与引用关系。
 *
 * @param {string[]} versions 已装版本（顺序有意义：versions[0] 是刚装的 / 排最前的，与旧 versionsToKeep 一致）
 * @param {object} [signals]
 * @param {string|string[]|Array<{version:string,name?:string,id?:string,status?:string}>} [signals.running]
 *   兼容旧调用的版本号字符串，或带实例信息的对象；只传版本号时原因文案是通用「正在运行」。
 * @param {Array<{id?:string,name?:string,version?:string,usedVersion?:string,prevVersion?:string}>} [signals.launchPresets]
 * @param {Array<{id?:string,name?:string,version?:string}>} [signals.environments] version 传生效的 dshVersion
 * @param {string[]} [signals.pinned] 兼容旧调用的扁平钉住列表（只有版本号，没有名字）
 * @param {number} [signals.limit] 保留名额（含刚装的那个）
 * @param {boolean} [signals.quota] false 时只看运行 / 钉住 / 环境保护，不算保留名额（系统安装不占名额，但引用仍要拦）
 * @returns {{ keep: Set<string>, reasons: Map<string, Array<{code:string,label:string,refId?:string,name?:string}>>, usage: Map<string, Array<object>>, quota: Set<string> }}
 */
export function explainVersionsToKeep(versions, {
  running = [],
  launchPresets = [],
  environments = [],
  pinned = [],
  limit = 2,
  quota = true,
} = {}) {
  const keep = new Set()
  const reasons = new Map()
  const usage = new Map()
  const quotaVersions = new Set()
  const list = Array.isArray(versions) ? versions : []

  const addReason = (version, reason) => {
    if (typeof version !== 'string' || !version || version === 'auto') return
    const current = reasons.get(version) || []
    // 同一来源（同 code、同 refId）对同一版本只留一条：例如同一启动项既钉住又在历史里，只显示「钉住」。
    if (current.some((item) => item.code === reason.code && item.refId === reason.refId)) return
    current.push(reason)
    reasons.set(version, current)
  }
  const addUsage = (version, entry) => {
    if (typeof version !== 'string' || !version) return
    const current = usage.get(version) || []
    // 同一来源只记一次（多开同 profile 不会重复；重复的保存结果也不会叠行）。
    if (current.some((item) => item.kind === entry.kind && item.id === entry.id && item.name === entry.name)) return
    current.push(entry)
    usage.set(version, current)
  }

  // 空列表保持原来的行为：返回空集合（调用方还没装任何版本时不需要保留谁）。
  if (!list.length) return { keep, reasons, usage, quota: quotaVersions }

  if (quota) {
    const [installed, ...rest] = list
    const ranked = [...rest].sort(compareVersionsDesc)
    for (const version of [installed, ...ranked.slice(0, Math.max(0, limit - 1))]) {
      keep.add(version)
      quotaVersions.add(version)
      addReason(version, version === installed
        ? { code: 'keep-quota', label: '保留名额（刚安装的版本）' }
        : { code: 'keep-quota', label: `保留名额（保留最近 ${limit} 个版本）` })
    }
  }

  // 兼容旧的扁平 running 参数：字符串/数组；对象项是实例信息。
  for (const item of normalizeList(running).flat()) {
    if (typeof item === 'string') {
      if (!item) continue
      keep.add(item)
      addReason(item, { code: 'running', label: '正在运行' })
      addUsage(item, { kind: 'instance', id: item, running: true })
      continue
    }
    if (!item || typeof item !== 'object' || typeof item.version !== 'string' || !item.version) continue
    const version = item.version
    keep.add(version)
    const profile = typeof item.profile === 'string' ? item.profile : ''
    const status = typeof item.status === 'string' ? item.status : 'running'
    const action = status === 'starting' ? '正在启动' : status === 'stopping' ? '正在停止' : '正在运行'
    const label = profile ? `${action}（实例「${profile}」）` : action
    const refId = typeof item.id === 'string' && item.id ? item.id : undefined
    addReason(version, { code: 'running', label, ...(refId ? { refId } : {}), ...(profile ? { name: profile } : {}) })
    addUsage(version, {
      kind: 'instance',
      ...(refId ? { id: refId } : {}),
      ...(profile ? { name: profile } : {}),
      running: status === 'running' || status === 'starting',
    })
  }

  for (const preset of Array.isArray(launchPresets) ? launchPresets : []) {
    if (!preset || typeof preset !== 'object') continue
    const name = String(preset.name ?? '').trim() || '未命名启动项'
    const refId = typeof preset.id === 'string' && preset.id ? preset.id : undefined
    // 同一个启动项对同一个版本只认最强的那个关系（钉住 > 最近使用 > 上一次使用），
    // 否则「启动项钉住 0.2.0 且刚用它启动过」会在界面上显示两遍同一个启动项。
    const claimed = new Set()
    const claim = (version, reason, usageEntry) => {
      // 'auto' / 空串不是具体版本：旧记录里的 auto 不是钉住了某个版本。
      if (typeof version !== 'string' || !version || version === 'auto') return
      keep.add(version)
      if (claimed.has(version)) return
      claimed.add(version)
      addUsage(version, usageEntry)
      addReason(version, { ...reason, ...(refId ? { refId } : {}), name })
    }
    claim(preset.version, { code: 'launch-pinned', label: `被启动项「${name}」钉住` },
      { kind: 'launch-preset', ...(refId ? { id: refId } : {}), name })
    claim(preset.usedVersion, { code: 'launch-used', label: `启动项「${name}」最近使用的版本（回退保留）` },
      { kind: 'rollback', ...(refId ? { id: refId } : {}), name })
    claim(preset.prevVersion, { code: 'launch-prev', label: `启动项「${name}」上一次使用的版本（回退保留）` },
      { kind: 'rollback', ...(refId ? { id: refId } : {}), name })
  }

  for (const env of Array.isArray(environments) ? environments : []) {
    if (!env || typeof env !== 'object') continue
    const version = typeof env.version === 'string' ? env.version : ''
    if (!version || version === 'auto') continue
    keep.add(version)
    const name = String(env.name ?? '').trim() || '未命名环境'
    const refId = typeof env.id === 'string' && env.id ? env.id : undefined
    addReason(version, { code: 'environment', label: `被环境「${name}」固定`, ...(refId ? { refId } : {}), name })
    addUsage(version, { kind: 'environment', ...(refId ? { id: refId } : {}), name })
  }

  // 旧式调用只给一串版本号。已经由结构化信号给出原因的版本不重复加一条泛泛的「被保留」。
  for (const item of normalizeList(pinned).flat()) {
    if (typeof item !== 'string' || !item) continue
    keep.add(item)
    if (item === 'auto') continue
    const current = reasons.get(item) || []
    if (current.some((reason) => reason.code !== 'keep-quota')) continue
    addReason(item, { code: 'pinned', label: '被启动项或环境保留' })
  }

  return { keep, reasons, usage, quota: quotaVersions }
}
