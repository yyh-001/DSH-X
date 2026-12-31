# REVIEW.md

本仓库代码审查清单（自查与 PR 审查共用）。

## 审查原则

- **不评**变量命名偏好、个人排版习惯、非功能性写法偏好。
- **只审**会导致线上故障、安全越权、跨平台崩溃、发版事故或维护债务的硬问题。

## 必查 6 项

1. **安全与隔离**
   - 远端/代理/RPC 路由是否做了严格的 host / 路径 / 方法白名单校验（防 SSRF、路径穿越、头注入）？
   - 凭据、实例 `?token=`、`dsh-auth-*` Cookie、`release-key.pem` 是否零外泄到返回值、日志或前端？
   - `src/` 未 import `electron` / `shell/`，`shell/` 未 import `src/`。
2. **并发与生命周期**
   - 定时器、监听、子进程、`utilityProcess` 是否有幂等清理（`stop()` / 退出钩子），不泄漏？
   - 下载、安装、启动、写配置等关键路径是否有防重入/原子写/文件锁保护？
3. **双层更新与打包契约**
   - 新增 `src/` 顶层运行时文件是否同步进了 `scripts/pack-common.mjs` 的 `APP_FILES`？（放 `src/routes/` / `src/services/` 会自动打包）
   - 改动 `BOOT_SHELL_FILES`、图标或打包脚本时，是否知悉这会触发外壳更新（`shell_changed=1`）？
   - 系统开关默认值在 `src/settings.js` 与 `shell/prefs.mjs` 两端是否完全一致？
4. **状态完整性与零半成品**
   - 异步/多阶段流程是否用明确枚举表示状态，失败/取消/超时后是否正确解锁 UI 与释放资源？
   - 是否清理了本次废弃的死代码、临时文件与无用兼容分支？
5. **跨平台与多语言**
   - 文件/路径/打开/对话框是否统一走 `fileManager`，不散落 `process.platform === 'win32'`？
   - 新增用户可见文案是否中英成对补齐（`src/public/i18n-en.js`），长文案在窄屏下不会溢出裁切？
6. **真实运行证据**
   - 是否已跑 `npm run check` 与 `npm run test:affected`（或全量 `npm test`），且附带真实命令与结果？
   - 修 Bug 是否验证过**去掉修复时复现测试会报错（红 → 绿）**？
