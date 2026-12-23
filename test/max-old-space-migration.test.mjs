import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { isolateUserHome } from './isolated-home.mjs'

const folder = mkdtempSync(join(tmpdir(), 'dsh-max-old-space-'))
const appDir = isolateUserHome(folder)
mkdirSync(appDir, { recursive: true })
const settingsFile = join(appDir, 'settings.json')
process.env.DSH_VERSIONS_DATA = join(folder, 'data')

const { DEFAULTS, loadSettings, loadSettingsSync, saveSettings } = await import('../src/settings.js')
const { dshArgs, resolveMaxOldSpaceSize } = await import('../src/server.js')

test.after(() => {
  rmSync(folder, { recursive: true, force: true })
})

const writeStored = (value) => writeFileSync(settingsFile, JSON.stringify(value, null, 2))
const readStored = () => JSON.parse(readFileSync(settingsFile, 'utf8'))

test('item29：旧 settings.json 里持久化的默认 1024 按旧默认迁为 0，实例默认不再传 --max-old-space-size', async () => {
  assert.equal(DEFAULTS.maxOldSpaceSize, 0)

  writeStored({ maxOldSpaceSize: 1024, theme: 'dark' })
  const loaded = await loadSettings()
  assert.equal(loaded.maxOldSpaceSize, 0)
  assert.equal(loaded.maxOldSpaceSizeMigrated, true)
  assert.equal(loadSettingsSync().maxOldSpaceSize, 0)
  assert.equal(resolveMaxOldSpaceSize({ env: {} }), 0)
  const args = dshArgs('1.0.0', ['web'], 'web', { env: {}, settings: loaded })
  assert.equal(args.some((a) => a.startsWith('--max-old-space-size')), false)

  // 下一次保存把迁移后的 0 与标记写回磁盘，后续读取不再反复按旧默认处理
  await saveSettings({ theme: 'light' })
  const persisted = readStored()
  assert.equal(persisted.maxOldSpaceSize, 0)
  assert.equal(persisted.maxOldSpaceSizeMigrated, true)
  assert.equal(persisted.theme, 'light')
  assert.equal((await loadSettings()).maxOldSpaceSize, 0)
})

test('item29：旧文件里显式设置的其他值保留，升级后显式设置 1024 也保留', async () => {
  writeStored({ maxOldSpaceSize: 2048 })
  const custom = await loadSettings()
  assert.equal(custom.maxOldSpaceSize, 2048)
  assert.ok(dshArgs('1.0.0', ['web'], 'web', { env: {}, settings: custom }).includes('--max-old-space-size=2048'))

  writeStored({ maxOldSpaceSize: 0 })
  assert.equal((await loadSettings()).maxOldSpaceSize, 0)

  // 升级后通过设置接口显式设回 1024：带显式标记，不能再被当成旧默认迁掉
  await saveSettings({ maxOldSpaceSize: 1024 })
  assert.equal(readStored().maxOldSpaceSizeMigrated, true)
  assert.equal((await loadSettings()).maxOldSpaceSize, 1024)
  assert.ok(dshArgs('1.0.0', ['web'], 'web', { env: {}, settings: await loadSettings() }).includes('--max-old-space-size=1024'))

  // 之后保存别的设置不能顺手把显式 1024 改掉
  await saveSettings({ theme: 'dark' })
  assert.equal((await loadSettings()).maxOldSpaceSize, 1024)
  assert.equal(readStored().maxOldSpaceSize, 1024)

  // 脏值（如 128 小于下限）回默认 0，不会变成限制
  writeStored({ maxOldSpaceSize: 128 })
  assert.equal((await loadSettings()).maxOldSpaceSize, 0)
})
