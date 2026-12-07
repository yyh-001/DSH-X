import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createSelfUpdateService } from '../src/services/self-update.js'

/**
 * 核心更新的替换助手起不来（runtime node 不存在）时：
 * 必须把错误抛给调用方，且不能退出启动器；否则 spawn 的 error 事件没人接，
 * 主进程直接 uncaughtException，更新半途丢失。
 */
test('applyAppUpdate：替换助手 spawn 失败时报错并保留启动器，不触发 shutdown', async () => {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), 'dsh-apply-spawn-'))
  try {
    writeFileSync(join(root, 'apply-update.mjs'), '// helper\n')
    let shutdownCalls = 0
    const svc = createSelfUpdateService({
      root,
      appDir: join(root, 'app'),
      appVersion: '0.9.0',
      shellVersion: '0.9.0',
      packaged: true,
      isSplitCore: () => true,
      runtimeNode: join(root, 'no-such-node'),
      isActiveCoreDir: () => true,
      stagingExists: () => true,
      stagingStats: () => ({ files: 200 }),
      shutdown: async () => { shutdownCalls += 1 },
      checkCoreUpdate: async () => ({
        available: true,
        latest: '0.9.1',
        release: { version: '0.9.1', tarball: 'x', integrity: '', shasum: '', registry: '' },
      }),
      downloadCoreTarball: async () => ({ bytes: 1 }),
      extractCoreTarball: () => ({ version: '0.9.1' }),
    })
    await svc.downloadAppUpdate()
    await assert.rejects(() => svc.applyAppUpdate(), /ENOENT/)
    await new Promise((resolve) => setTimeout(resolve, 400))
    assert.equal(shutdownCalls, 0, '替换助手没起来，不应退出启动器')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
