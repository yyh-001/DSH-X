/**
 * 新用户引导 API：一个内置 dshx CLI 技能的一键安装与「以后再说」。
 *
 * 技能按 profile 独立存放，这里只装进当前默认 profile（首次安装是 web），不碰别的实例。
 * 技能文件本身随核心包分发，所以不联网也能装；安装与关闭记录写进 settings.onboarding。
 */
import { dispatchRoutes } from './http.js'

const DSHX_SKILL_ID = 'dshx-cli'

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

export function createOnboardingRouter({
  send,
  getProfileName = () => 'web',
  homeDir,
  skillRoots,
  hasSkillNamed,
  rootDirOf,
  resolveBuiltinSkillDir,
  prepareBuiltinSkillImport,
  installSkillPackages,
  syncActiveProfileSkills = () => {},
  rootDir,
  loadSettings,
  saveSettings,
  pushLog = () => {},
  emitState = async () => {},
} = {}) {
  const currentProfile = () => String(getProfileName?.() || '').trim() || 'web'
  const markDismissed = () => ({
    onboarding: { dshxSkillDismissed: true },
  })
  let installPromise = null

  async function status() {
    const stored = await loadSettings()
    const profile = currentProfile()
    const installed = hasSkillNamed(skillRoots(homeDir(), profile, { create: false }), DSHX_SKILL_ID)
    return {
      skillId: DSHX_SKILL_ID,
      profile,
      installed,
      dismissed: stored?.onboarding?.dshxSkillDismissed === true,
      available: Boolean(resolveBuiltinSkillDir(DSHX_SKILL_ID, rootDir)),
    }
  }

  /** 状态广播失败不该把已经成功的安装或关闭说成失败；真正的状态有 GET /api/onboarding 兜底。 */
  async function broadcast() {
    try {
      await emitState()
    } catch (error) {
      pushLog(`新用户引导：状态广播失败：${errorMessage(error)}`)
    }
  }

  async function dismiss() {
    await saveSettings(markDismissed)
    await broadcast()
    return await status()
  }

  async function install() {
    if (installPromise) return installPromise
    installPromise = (async () => {
      const profile = currentProfile()
      const roots = skillRoots(homeDir(), profile)
      const alreadyInstalled = hasSkillNamed(roots, DSHX_SKILL_ID)
      if (!alreadyInstalled) {
        const packages = prepareBuiltinSkillImport(DSHX_SKILL_ID, rootDir)
        const target = packages.find((item) => (
          item.name === DSHX_SKILL_ID
          || item.id === `${DSHX_SKILL_ID}/SKILL.md`
          || String(item.id || '').endsWith(`/${DSHX_SKILL_ID}/SKILL.md`)
        )) || packages[0]
        if (!target) throw new Error('未找到内置技能 dshx-cli')
        const result = installSkillPackages(rootDirOf(roots, 'dsh'), packages, [target.id])
        syncActiveProfileSkills(profile)
        pushLog(`新用户引导：已把内置技能 ${DSHX_SKILL_ID} 装进配置 ${profile}（${result.installed.join('、')}）`)
      }
      // 安装成功已经让快照不再提示；这里只是把「已完成」也落盘，落盘失败仍按安装成功返回。
      try {
        await saveSettings(markDismissed)
      } catch (error) {
        pushLog(`新用户引导：技能已安装，但引导状态未保存：${errorMessage(error)}`)
      }
      await broadcast()
      return { ...(await status()), alreadyInstalled }
    })()
    try {
      return await installPromise
    } finally {
      installPromise = null
    }
  }

  const routes = [
    {
      method: 'GET',
      path: '/api/onboarding',
      async handle({ res }) {
        try {
          send(res, 200, { dshxSkill: await status() })
        } catch (error) {
          send(res, 400, { error: errorMessage(error) })
        }
      },
    },
    {
      method: 'POST',
      path: '/api/onboarding/dshx-skill/install',
      async handle({ res }) {
        try {
          send(res, 200, { ok: true, dshxSkill: await install() })
        } catch (error) {
          send(res, 400, { error: errorMessage(error) })
        }
      },
    },
    {
      method: 'POST',
      path: '/api/onboarding/dshx-skill/dismiss',
      async handle({ res }) {
        try {
          send(res, 200, { ok: true, dshxSkill: await dismiss() })
        } catch (error) {
          send(res, 400, { error: errorMessage(error) })
        }
      },
    },
  ]

  return {
    routes,
    handle(context) {
      return dispatchRoutes(routes, context)
    },
  }
}
