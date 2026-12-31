# shell/AGENTS.md

> 何时阅读：修改 `shell/` 下任意 Electron 外壳或桌面集成文件时。

- **硬边界**：严禁 `import` 任何 `src/` 模块（打包后外壳与核心分离，运行时互不存在）；需后端能力一律走 `server-bridge.mjs` / 管理页 HTTP 接口。
- **区分两类外壳文件**：
  - **薄引导壳**（`shell/boot-resolve.mjs` 的 `BOOT_SHELL_FILES`：`boot.mjs`、`env.mjs`、`prefs.mjs`、`updater.mjs`、`core-*.mjs`、`pages.mjs`、`relaunch.mjs`、`shell/package.json`）：改动会触发 `shell_changed=1`，发版需 bump 外壳并重打三平台安装包。
  - **可热更外壳层**（`main.mjs`、`tabs.mjs`、`window-ipc.mjs`、`model.mjs`、`tray.mjs`、`auto-update.mjs`、`preload*.cjs` 等）：随核心包进 `core/shell/`，可热更生效。
- **原生叠层约束**：实例标签页是原生 `WebContentsView`，浮在管理页之上；需要盖在实例页上的菜单优先走 `Menu.buildFromTemplate(...).popup()` 原生弹出，避免频繁 `overlay` 藏视图闪回首页。
- **改动后必跑**：`npm run check` + `node --test test/shell-modules.test.mjs test/shell-prefs.test.mjs test/server-bridge.test.mjs`（涉及标签再加 `test/internal-tabs-drag.test.mjs test/tab-instance-menu.test.mjs`）。
