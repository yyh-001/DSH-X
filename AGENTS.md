# AGENTS.md

DSH-X（`dsh-x`）AI 协作根指南。**动手前必读「硬规矩」与「按需阅读」。**

## 架构速览（零构建、极简依赖）

- `shell/`：Electron `44.11.5` 桌面外壳（窗口、多标签、托盘、自动更新、原生菜单）；默认通过 `utilityProcess` 运行独立后端（`DSH_INPROCESS_SERVER=1` 回退同进程）。
- `src/`：核心运行时（`server.js` + `routes/` + `services/` + `cli/`），打成跨平台 npm 包 `dsh-x-core`；唯一生产依赖 `ssh2`。
- `src/public/`：原生 HTML/CSS/JS 管理界面与远程统一入口（`/_dshx/app/`），无框架无构建。
- `src/compat/`、`src/perf/`：注入 `dsh` 子进程的兼容与加速钩子。
- `mobile/`：Capacitor 手机端外壳与离线单测（不依赖 Android SDK）；`relay/`：远程中继服务（Cloudflare Worker / Node）。
- `plugins/`（发 npm 的插件源码，**不随安装包**）与 `src/packs/`（随包整合包配方，**别合并**）。

## 常用命令

| 命令 | 用途 |
|---|---|
| `npm run check` | **提交前 3 秒快速门禁**（语法、分层边界、敏感文件、增量反模式、核心契约）；CI 用 `npm run check -- --all` 扫全树 |
| `npm run test:affected` | **按改动目录与模块词干自动挑必跑测试**（含 `mobile/` 联动；`--list` 预览） |
| `npm run prove` | **修 Bug 红→绿自证**（验证去掉修复时复现测试失败，加回修复后通过） |
| `npm test` | 全量测试（`node --test`，319 文件 / 2,800+ 用例，约 1.5~2 分钟） |
| `npm run dev:core` / `dev:shell` / `dev:app` | 本地不打包验收（安装版壳+核心 / 源码壳 / 伪安装） |
| `npm run icons` | 从 `scripts/icons/lucide-1.69.0/` 重新生成 `src/public/icons.svg`（严禁手改生成文件） |
| `npm run stage:core` / `npm run dist` | 组装核心层 / 打全量安装包（仅用户明确指令时执行） |

> 首次克隆建议执行 `git config core.hooksPath .githooks` 启用提交前自动门禁；切勿用 `--no-verify` 跳过。

## 硬规矩

1. **不自动 commit、不自动 `npm run dist`、不自动发版**：改动留在工作区，等用户指令再按功能拆 commit。
2. **中文 commit 前缀**：仅用 `feat:` / `perf:` / `fix:` / `chore:`（与发版说明四块对应）。
3. **验证必须附真实证据**：跑测试**严禁接管道**（`| head` / `| tail` 会吞掉输出，留证请重定向文件）；每次汇报附实际执行的命令与真实通过/失败数。
4. **修 Bug 先证实红测**：写完复现测试后跑 `npm run prove`（或人工回滚对比），确认**去掉修复时会失败（红）**，再确认加回修复后全绿。
5. **严格分层与增量棘轮（零半成品）**：
   - `src/` 严禁 import `electron` 或 `shell/`；`shell/` 严禁 import `src/`。
   - 新增后端放 `src/services/` + `src/routes/`，不再往 `server.js` 堆新大块；新增前端拆独立 JS 模块，不再往 `index.html` 堆大段内联脚本。
   - 状态优先用单一枚举（如 `phase`），少堆散落布尔开关；废弃旧分支/过期兼容层确认后直接删干净，不留半成品。
6. **反 AI 味与双语成对**：有背景填充的区域不加冗余 `1px` 边框；新增 CSS 颜色/圆角/间距走 `launcher.css` 变量（不新增硬编码色值）；界面文案与 README 必须中英成对（`src/public/i18n-en.js`、`README.md` + `README.en.md`）。
7. **安全红线**：`release/release-key.pem`、`electron-bin`、真实 token/密钥严禁入库或打印到日志；注释用中文写**为什么**，不逐行翻译代码。
8. **先机器拦截再写规则**：AI 反复犯的错优先写进 `scripts/check.mjs` 或 `scripts/hooks/`（报错里写清修法），不引入 ESLint / Prettier / Husky 重型工具链。

## 按需阅读（渐进式披露）

| 文档 | 何时阅读 |
|---|---|
| [REVIEW.md](REVIEW.md) | 提交前自查、代码审查或评估 PR 风险时 |
| [src/AGENTS.md](src/AGENTS.md) | 直接修改 `src/` 核心后端、路由、服务或运行时模块时 |
| [shell/AGENTS.md](shell/AGENTS.md) | 直接修改 `shell/` Electron 外壳或桌面集成文件时 |
| [src/public/AGENTS.md](src/public/AGENTS.md) | 直接修改 `src/public/` 页面、样式、图标或前端脚本时 |
| [docs/agents/release-and-packaging.md](docs/agents/release-and-packaging.md) | 准备发版、改版本/打包配置、增删 `src/` 顶层文件或碰 `BOOT_SHELL_FILES` 时 |
| [docs/agents/shell-and-ipc.md](docs/agents/shell-and-ipc.md) | 改 `shell/`、窗口/多标签、托盘、自动更新、系统开关、内置浏览器或 `/api/desktop` 时 |
| [docs/agents/runtime-and-hooks.md](docs/agents/runtime-and-hooks.md) | 改版本/实例/端口、profile 恢复、`filemanager`、`compat/`、`perf/`、代理或 pnpm 环境时 |
| [docs/agents/ui-and-design.md](docs/agents/ui-and-design.md) | 改 `src/public/` 页面、样式变量、Lucide 图标、多语言文案或弹窗/标签栏交互时 |
| [docs/agents/pitfalls.md](docs/agents/pitfalls.md) | 遇到 Node 22.19 `error.stack`、Windows junction、端口顺延、Cookie 431 等怪问题时 |
