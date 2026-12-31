# 高频踩坑记录

> 何时阅读：遇到诡异报错、Node 钩子异常、Windows 路径/权限问题、Cookie 431 或测试输出异常时。

- **Node 22.19 `error.stack` 只读**：注册过 ESM 钩子后 `error.stack` 变为 `writable: false`，`dsh` 的 `app-boot` 写入会抛 `TypeError` 覆盖真实错误；`compat/session-events.mjs` 已有 `try/catch` 保护，**严禁删除**。
- **插件 import 失败是单点故障**：会导致 `dsh` 启动秒退；改 profile 依赖或补丁层要保守，改完用 `plugin-tool.js list` 或实跑验证。
- **Windows junction 悬空**：pnpm 用 junction 指向 `.pnpm`，目标被删会报 `UNKNOWN ... -4094`；清理逻辑必须扫进 `@scope` 一层。
- **管理页端口顺延**：被占用时自动顺延，旧链接 401 或旧标签页提示加载失败属正常现象。
- **Cookie 体积上限 16 KB**：堆满会触发全站 `HTTP 431`，写 Cookie 前评估大小。
- **跑测试严禁接管道**：`| head` / `| tail` 会导致缓冲吞掉输出；留证请重定向到临时文件再读取。
- **清理产物别删私钥**：`data/`、`release/`、`vendor/` 可随时重建，但 **`release/release-key.pem` 严禁误删或提交**。
