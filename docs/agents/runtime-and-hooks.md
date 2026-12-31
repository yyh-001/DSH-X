# 运行时、文件管理、注入钩子与环境

> 何时阅读：修改版本/实例/端口管理、profile 恢复、插件/整合包、`filemanager`、`compat/`、`perf/`、代理或 pnpm/Node 环境时。

## 1. 版本、实例与端口

- 一个「版本 × profile」对应一个实例，默认传 `--port 0` 动态取端口；也可在 `settings.json` 的 `instancePorts`（`版本@profile`）钉死端口（不能撞管理页端口）。
- `DSH_HOME`（默认 `~/.dsh`）跨版本共享；启动器自身配置/日志在 `%APPDATA%\DSH`（macOS `~/Library/Application Support/DSH`，Linux `$XDG_CONFIG_HOME/DSH`）。
- 恢复档（`src/recovery.js`）：`POST /api/recover` 改名备份 `cordis.patch.yml` 并摘掉非 `@deepseek-ai/*` bundle；写补丁前必须走 `withProfileLock`。

## 2. 插件与整合包分离

- `plugins/<包名>/` 是发往 npm 的插件源码，**不随安装包**；`src/packs/` 是随包整合包配方（不含代码，依赖写 npm 版本号）。两者绝不合并。

## 3. 文件管理三端抽象（`src/filemanager.js`）

- 路径大小写、目录链接、系统文件对话框、打开/定位、登录自启全部走 `fileManager`，业务代码不再散写 `process.platform === 'win32'`。
- `filemanager.js` 顶层动态 `import` 当前平台实现（`filemanager-windows/mac/linux.js`）；实现类只能 `import` `filemanager-base.js`，避免 top-level await 死锁。

## 4. 注入 `dsh` 的钩子（`compat/` 与 `perf/`）

- `NODE_OPTIONS` 路径必须过 `nodeOptionsPath()`（反斜杠转正斜杠、含空白才包引号），禁止退回 `NODE_PATH`。
- 会话事件表 `SESSION_TYPES` 必须在 `compat/session-events.mjs` 与 `compat/worker-events.cjs` **两处同步**。
- V8 编译缓存走内部变量 `DSH_X_COMPILE_CACHE_DIR`（由 `register.mjs` 读取后立即删除），严禁直接传 `NODE_COMPILE_CACHE` 污染子进程。

## 5. 网络、Node 与 pnpm 环境

- 所有外网请求统一走 `netFetch`（`src/proxy.js`），不裸用全局 `fetch`（Node 22 全局 fetch 不认系统代理）。
- 拉子进程一律用 `src/platform.js` 的 `RUNTIME_NODE` + 展开 `RUNTIME_NODE_ENV`（防 Electron 本体被当 GUI 打开）。
- 插件命令按 profile 的 `node_modules/.modules.yaml` store 版本挑选 pnpm，系统 pnpm 优先、便携兜底 `PNPM_VERSION`；保留 profile `desktop` 经 `reserved-profile-boot.mjs` 与 `.dsh-alias-desktop` 目录链接绕过 CLI 拦截。
