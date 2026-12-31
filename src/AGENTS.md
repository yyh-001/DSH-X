# src/AGENTS.md

> 何时阅读：修改 `src/` 下任意核心运行时、HTTP 路由、服务模块、CLI 或注入钩子时。

- **硬边界**：严禁 `import` / `require` `electron` 或 `../shell/`（核心层作为 `dsh-x-core` 独立运行）；需桌面能力一律走 `setHost` 契约。
- **分层归位**：
  - `src/routes/`：只做 HTTP 路径分发、入参校验、权限/白名单拦截与响应拼装，不堆重业务逻辑。
  - `src/services/`：承载纯业务逻辑、状态机、协调与持久化，便于脱离 HTTP 离线单测。
  - `src/server.js`：只做装配与存量兼容，**不再往里新增大块路由或业务实现**；新增顶层 `src/*.js` 必须同步登记到 `scripts/pack-common.mjs` 的 `APP_FILES`（优先放 `routes/` / `services/` 自动打包）。
- **高频护栏（`npm run check` 强制检查增量）**：
  - 外网请求统一走 `netFetch`（`src/proxy.js`），禁裸用全局 `fetch(`。
  - 跨平台路径/打开/对话框统一走 `fileManager`（`src/filemanager.js`），不在业务代码散落 `process.platform === 'win32'`。
  - V8 编译缓存走 `DSH_X_COMPILE_CACHE_DIR`，禁直接传递 `NODE_COMPILE_CACHE`；拉子进程用 `RUNTIME_NODE` + `RUNTIME_NODE_ENV`。
- **改动后必跑**：`npm run check` + `npm run test:affected`；修 Bug 补跑 `npm run prove`。
