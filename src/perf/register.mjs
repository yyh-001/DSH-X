import { registerHooks } from 'node:module'
import { installCompileCache } from './compile-cache.mjs'
import { load } from './patch-hooks.mjs'
import { installPluginProfile } from './plugin-profile.mjs'
import { createStartupResolver, installationRoots, STARTUP_RESOLVER } from './startup-resolver.mjs'

// 尽早开启 V8 字节码编译缓存，确保后续加载的 dsh 本体与全部插件模块都能命中/写入缓存。
const compileCache = installCompileCache()
// 兜底定时刷盘：上游改写 runProfile 签名导致未命中结束钩子时，常驻实例被强杀前也能落盘。
if (compileCache.enabled) compileCache.scheduleFlush(15_000)

// 启动 CPU 账本：只在启动器给了输出目录时启用，启动窗口内采一次，结算后停。
installPluginProfile()

const resolver = createStartupResolver({
  roots: installationRoots(process.env.DSH_BIN),
  enabled: process.env.DSH_PERF_RESOLVE_CACHE !== '0',
  onEnd: ({ hits, misses }) => {
    if (process.env.DSH_PERF_DEBUG === '1') {
      console.error(`[perf] 启动相对路径缓存: 命中 ${hits}，未命中 ${misses}`)
    }
    // runProfile 完成后延迟一小段主动刷盘：等收尾异步模块加载完，又不拖慢启动就绪，
    // 且避免 Windows taskkill /F 强杀常驻进程时把编译缓存全丢在内存里。
    if (compileCache.enabled) compileCache.scheduleFlush(1500)
  },
})
globalThis[STARTUP_RESOLVER] = resolver

// 同步补丁留在当前线程，省去异步 loader 的线程与每个模块的消息往返。
registerHooks({ load, resolve: resolver.resolve })
