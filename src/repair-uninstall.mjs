// 调用方持有 profile/lock 和官方 package.json.lock；此处仅调用官方操作体，避免重复取锁。
import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

const [anchor, home, profile, name] = process.argv.slice(2)
const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/
if (!anchor || !home || !/^[\w.-]+$/.test(profile || '') || !PACKAGE_NAME.test(name || '') || process.env.DSH_HOME !== home) {
  throw new Error('卸载目标无效。')
}

/**
 * 锚点是版本目录里的 `lib/bin.js`，会穿过 pnpm 的 `node_modules/@deepseek-ai/dsh` 链接；CJS 解析
 * 顺着锚点路径字面向上找 node_modules，走链接路径在 hoisted 链接缺失的版本目录里什么也解析不到（#169）。
 * 先 realpath 落到 `.pnpm` 实体目录，解析不到再退回原路径。
 */
const realAnchor = (path) => {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

const require = createRequire(realAnchor(anchor))
const { runProfilePnpm } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-plugin-manager/operations')))
const dir = join(home, 'profiles', profile)
const result = await runProfilePnpm({ profile, dir, installAnchor: join(dirname(dirname(anchor)), 'package.json'), cwd: dir }, ['remove', name], {
  execution: 'cli',
  outputBytes: 65536,
  onOutput(text, stream) {
    process[stream].write(text)
  },
})
process.exitCode = result.exitCode
