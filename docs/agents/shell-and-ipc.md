# Electron 外壳、进程隔离与桌面能力

> 何时阅读：修改 `shell/`、后端进程桥接、系统开关、自动更新、内置浏览器或 `/api/desktop` 插件 API 时。

## 1. 主进程与后端隔离

- Electron 主进程通过 `shell/server-bridge.mjs` + `shell/server-worker.mjs` 默认在独立 `utilityProcess` 中运行 `src/server.js`，窗口/托盘/IPC 不再被后端同步 I/O 阻塞。
- 保留 `DSH_INPROCESS_SERVER=1` 作为回退同进程开关；两边通过 `setHost` 契约对接（`onWake` / `openTab` / `openWindow` / `exit` / `relaunch` / `shellUpdate` / `desktop` / `browser`）。

## 2. 桌面端系统开关（常规 → 系统）

- 键：`hardwareAcceleration` / `autoUpdate` / `taskNotifications` / `notificationSound` / `closeToTray` / `keepAwake` / `reduceMotion` / `browserIgnoreCertificate`。
- **两端一致**：核心写 `settings.json`（`src/settings.js` 的 `DEFAULTS`），外壳直读文件（`shell/prefs.mjs` 的 `PREF_DEFAULTS`），两边默认值**必须完全一致**（`test/system-prefs.test.mjs` 强制校验）。
- `hardwareAcceleration` 与 `browserIgnoreCertificate` 需重启生效；其余由托盘每 1.5s 按 mtime 实时同步。
- **自动更新**：`autoUpdate` 默认开启，**只后台下载，不自动替换/重启**；外壳优先于核心（`resolveSelfUpdate` 协调），下完通过状态胶囊与桌面通知提醒用户重启。

## 3. 内置浏览器与原生菜单

- 侧栏浏览器分区为 `persist:dsh-sidebar-browser-*`；清理缓存/数据由核心转 `host.browser`，同时清理进程与磁盘分区。
- 顶栏 `+` 与标签 `···` 均优先走外壳原生 `Menu.buildFromTemplate(...).popup()`（能力位 `tabMenu: true`、`addTabMenu: true`），原生菜单浮在 `WebContentsView` 之上，不隐藏当前标签页也不跳回首页；旧外壳自动降级。

## 4. 插件桌面 API（`/api/desktop`）

- 完整协议见 [docs/desktop-api.md](../desktop-api.md)。`dshEnv()` 注入 `DSH_X_MANAGER_URL` 与 `DSH_X_DESKTOP=1`（仅外壳存在时）。
- 参数校验放核心 `src/desktop.js`（可离线单测），外壳门控放 `shell/desktop.mjs`（500ms 节流、权限/声音控制）；`reveal` 仅接受真实存在的绝对路径。
- 桌面增强三插件（`dsh-x-desktop-notify` / `dsh-x-context-menu` / `dsh-x-sidebar-browser`）不在安装包内，由设置页按 `desktop-plugins.js` 版本门槛一键安装。
