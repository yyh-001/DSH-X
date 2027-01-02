import { registerHooks } from 'node:module'
import { installCompileCache } from './compile-cache.mjs'
import { load } from './patch-hooks.mjs'
import { installPluginProfile } from './plugin-profile.mjs'
import { createStartupResolver, installationRoots, STARTUP_RESOLVER } from './startup-resolver.mjs'

// 尽早开启 V8 字节码编译缓存，确保后续加载的 dsh 本体与全部插件模块都能命中/写入缓存。
const compileCache = installCompileCache()
// 兜底定时刷盘：仅在上游改写 runProfile 签名导致未命中 begin/end 钩子时生效；
// 设在 90s（长于常见冷启耗时），避免同步 flushCompileCache() 在启动中途卡死主线程。
if (compileCache.enabled) compileCache.scheduleFlush(90_000)

// 启动 CPU 账本：只在启动器给了输出目录时启用，启动窗口内采一次，结算后停。
installPluginProfile()

const resolver = createStartupResolver({
  roots: installationRoots(process.env.DSH_BIN),
  enabled: process.env.DSH_PERF_RESOLVE_CACHE !== '0',
  onBegin: () => {
    // 命中 runProfile 生命周期后立刻撤掉兜底定时，确保无论冷启耗时多久都不在启动中途同步刷盘。
    if (compileCache.enabled) compileCache.cancelFlush()
  },
  onEnd: ({ hits, misses }) => {
    if (process.env.DSH_PERF_DEBUG === '1') {
      console.error(`[perf] 启动相对路径缓存: 命中 ${hits}，未命中 ${misses}`)
    }
    // 通知启动账本 runProfile 已结算：即使上游改了 cordis-plugin-loader 锚点也能及时停掉采样器。
    globalThis[Symbol.for('dsh-x/plugin-profile')]?.ready?.()
    // runProfile 完成后延迟 5 秒再同步刷盘：避开刚就绪时的首屏加载与页面自检，
    // 又保证 Windows 强杀兜底（taskkill /F）前把编译缓存落到磁盘。
    if (compileCache.enabled) compileCache.scheduleFlush(5_000)
  },
})
globalThis[STARTUP_RESOLVER] = resolver

// 同步补丁留在当前线程，省去异步 loader 的线程与每个模块的消息往返。
registerHooks({ load, resolve: resolver.resolve })
