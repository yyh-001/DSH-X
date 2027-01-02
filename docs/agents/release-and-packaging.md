# 发版、双层更新与打包布局

> 何时阅读：准备发版、修改版本/打包脚本、增删 `src/` 顶层文件，或改动 `BOOT_SHELL_FILES` / Electron 依赖时。

## 1. 发版前先定范围

1. `git fetch origin` 后检查 `git log --oneline <上个tag>..<候选提交>` 与 `git diff --name-only <上个tag>..<候选提交>`，确认用户要发「纯核心」还是「连外壳一起升」。
2. **版本号策略（参考 Alma 单调递增模式，不再区分 rc / 正式版）**：
   - 三段式 `0.4.<N>`，前两位仅架构级改动才升，第三位每次发版单调 `+1`（`0.4.2` → `0.4.3` → `0.4.4`…），**一律直接发正式版**，不再发 `-rc.N` 预发布。
   - 仅当动到桌面外壳（`BOOT_SHELL_FILES` / Electron 升级等）或需要把历史 `-rc` 外壳转正时，才同步递增 `shell/package.json` 出新安装包；纯核心改动只升根 `package.json`。
3. **双版本机制**：
   - 根 `package.json` = 核心版本（发 npm `dsh-x-core`，打包时同步内置到 `resources/core`）。
   - `shell/package.json` = 外壳版本（electron-builder 安装包、`latest*.yml`、`dshX.shell` 门槛）。
4. **触发 `shell_changed=1` 的文件路径**（见 `.github/workflows/publish.yml`）：
   - `shell/boot-resolve.mjs` 的 `BOOT_SHELL_FILES`（`boot.mjs`、`boot-resolve.mjs`、`env.mjs`、`prefs.mjs`、`relaunch.mjs`、`pages.mjs`、`core-*.mjs`、`updater.mjs`、`shell/package.json`）；
   - 安装包图标（`src/assets/icon.png`、`tray.*`、`dsh.ico`）、`electron-builder.config.mjs`、`scripts/pack*.mjs`、`scripts/electron-prune.mjs`、根 `package.json` 的 `electron`/`electron-updater` 版本。
   - **只发核心时严禁动上述文件**；若分支已含引导壳改动而用户只要核心，先停下来确认，不要绕过 `dshX.shell` 门槛。

## 2. 发版顺序与产物

- 确认范围 → 按范围 bump → 写 `docs/releases/v<版本>.md`（按 `TEMPLATE.md`，中英同篇、四块固定、一行一条，不写根因与安装说明）→ `chore: 发布 <版本>（...）` → 打 `git tag v<版本>` → 推送分支与 tag → 盯 CI 变绿并核对 Release 与 npm `dist-tags`。
- QQ 群公告压到 400 字内（只留落地页一条链接），存 `release/群公告-<版本>.txt`。
- 纯核心预发布不抄旧外壳安装包；预发布客户端 `shell/updater.mjs` 会自动跳过纯核心 tag，找最近带清单的外壳 tag。

## 3. 打包与安装布局

- **`APP_FILES` 对齐**：`scripts/pack-common.mjs` 将 `src/` 顶层文件摊平拷进 `release/core-stage`（`routes/`、`services/`、`public/`、`compat/`、`perf/`、`packs/` 整目录自动复制）。新增 `src/` 顶层文件必须同步加入 `APP_FILES`（`test/pack-completeness.test.mjs` 会拦截）。
- **`asar: false`**：`dsh` 子进程需按真实路径读取 `compat/` 与 `perf/`。
- **Electron 锁定 `44.11.5`**（内置 Node `24.22.3`）：`dsh` 的原生预编译白名单有限，升级前必须核对支持列表并通过 `test/electron-native-compat.test.mjs`。
- **本地核心切换**：安装包内置 `resources/core`，首启由 `shell/core-seed.mjs` 离线播种到用户目录 `core/current`；后续增量核心由 `apply-update.mjs` 替换并在 45 秒内校验启动标记，失败自动回滚 `core/previous` 并拉黑坏版本。
- **本地验收更新流**：`npm run stage:core && npm run dist && node scripts/update-flow-demo.mjs`（外壳更新可用 `DSH_UPDATE_FEED` 指到本地目录）。
