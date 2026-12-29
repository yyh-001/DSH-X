/**
 * 新用户引导：dshx CLI 技能的一键安装 / 关闭接口。
 * 用临时 DSH_HOME 和 APP_DIR 真起一次管理服务，核对状态快照、离线落盘、幂等和实例隔离。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { isolateUserHome } from './isolated-home.mjs'

const root = mkdtempSync(join(tmpdir(), 'dshx-onboarding-skill-'))
const app = isolateUserHome(root)
const home = join(root, 'home')
const data = join(root, 'data')
const port = await new Promise((resolve) => {
  const probe = createServer()
  probe.listen(0, '127.0.0.1', () => {
    const { port: picked } = probe.address()
    probe.close(() => resolve(picked))
  })
})
mkdirSync(app, { recursive: true })
mkdirSync(join(home, 'profiles', 'web'), { recursive: true })
mkdirSync(join(home, 'profiles', 'work'), { recursive: true })
writeFileSync(join(app, 'settings.json'), JSON.stringify({
  dataDir: data,
  dshHome: home,
  profile: 'web',
  seedMarket: false,
}))
process.env.APPDATA = root
process.env.PORT = String(port)
process.env.DSH_VERSIONS_DATA = data
process.env.DSH_AGENTS_HOME = join(root, 'agents')

const server = await import('../src/server.js')
const base = await server.startServer()
const site = base.replace(/\/$/, '')

async function call(method, path, body) {
  const res = await fetch(site + path, {
    method,
    headers: { origin: site, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  return { status: res.status, data: await res.json() }
}

test.after(async () => {
  await server.stopAll()
  try { rmSync(root, { recursive: true, force: true }) } catch { /* 交给系统临时目录清理 */ }
})

test('新用户引导：初始状态只读、关闭会记住、安装离线落到默认配置且幂等', async () => {
  const before = await call('GET', '/api/onboarding')
  assert.equal(before.status, 200)
  assert.deepEqual(before.data.dshxSkill, {
    skillId: 'dshx-cli',
    profile: 'web',
    installed: false,
    dismissed: false,
    available: true,
  })

  const stateBefore = await call('GET', '/api/state')
  assert.equal(stateBefore.status, 200)
  assert.deepEqual(stateBefore.data.onboarding.dshxSkill, before.data.dshxSkill)
  assert.equal(existsSync(join(home, 'profiles', 'web', 'skills')), false, '只读状态快照不能顺手建出 profile 技能目录')
  assert.equal(existsSync(join(home, 'profiles', 'work', 'skills')), false)

  // 跨站请求不能借新用户引导安装或关闭
  const crossSite = await fetch(`${site}/api/onboarding/dshx-skill/install`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
    body: '{}',
  })
  assert.equal(crossSite.status, 403)

  const dismissed = await call('POST', '/api/onboarding/dshx-skill/dismiss', {})
  assert.equal(dismissed.status, 200)
  assert.equal(dismissed.data.ok, true)
  assert.equal(dismissed.data.dshxSkill.dismissed, true)
  assert.equal(dismissed.data.dshxSkill.installed, false)
  const storedAfterDismiss = JSON.parse(readFileSync(join(app, 'settings.json'), 'utf8'))
  assert.equal(storedAfterDismiss.onboarding.dshxSkillDismissed, true)
  assert.equal((await call('GET', '/api/state')).data.onboarding.dshxSkill.dismissed, true)

  const installed = await call('POST', '/api/onboarding/dshx-skill/install', {})
  assert.equal(installed.status, 200)
  assert.equal(installed.data.ok, true)
  assert.equal(installed.data.dshxSkill.installed, true)
  assert.equal(installed.data.dshxSkill.dismissed, true)
  assert.equal(installed.data.dshxSkill.profile, 'web')
  assert.equal(installed.data.dshxSkill.alreadyInstalled, false)

  const profileSkill = join(home, 'profiles', 'web', 'skills', 'dshx-cli', 'SKILL.md')
  assert.equal(existsSync(profileSkill), true, '技能装进默认 profile')
  assert.match(readFileSync(profileSkill, 'utf8'), /^---\nname: dshx-cli\n/)
  // #172：不再镜像到 ~/.dsh/skills，改为在 profile 补丁层登记 customSkillDirs，运行中的实例能立刻发现
  const patchText = readFileSync(join(home, 'profiles', 'web', 'cordis.patch.yml'), 'utf8')
  assert.match(patchText, /^- id: skill-filesystem$/m)
  assert.match(patchText, /^ {2}disabled: false$/m)
  assert.ok(patchText.includes(join(home, 'profiles', 'web', 'skills')), 'customSkillDirs 要指向实例技能目录')
  assert.equal(existsSync(join(home, 'skills', 'dshx-cli', 'SKILL.md')), false, '不再往全局 ~/.dsh/skills 写副本')
  assert.equal(existsSync(join(home, 'profiles', 'work', 'skills', 'dshx-cli')), false, '不能污染别的实例')
  assert.equal(existsSync(join(home, 'profiles', 'work', 'skills')), false)

  const stateAfter = await call('GET', '/api/state')
  assert.equal(stateAfter.data.onboarding.dshxSkill.installed, true)
  assert.equal(stateAfter.data.onboarding.dshxSkill.dismissed, true)

  const again = await call('POST', '/api/onboarding/dshx-skill/install', {})
  assert.equal(again.status, 200)
  assert.equal(again.data.dshxSkill.alreadyInstalled, true)
  assert.equal(again.data.dshxSkill.installed, true)
  assert.equal(existsSync(profileSkill), true)
})
