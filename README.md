<div align="center">
  <img src="src/public/mobile/icon.png" alt="DSH-X" width="84" />
  <h1>DSH-X</h1>
  <p>
    <strong>一款开源、本地优先的 DeepSeek Harness 跨平台启动器与管理台，提供多实例隔离、插件 / MCP 生态、远端与手机遥控及 AI 原生控制面 CLI。</strong>
  </p>
  <p>
    简体中文 | <a href="README.en.md">English</a>
  </p>
  <p>
    <a href="https://dsh-x.cn/">官网下载</a> ·
    <a href="#安装">安装</a> ·
    <a href="#核心概念">核心概念</a> ·
    <a href="#功能概览">功能概览</a> ·
    <a href="#dshx-cli">dshx CLI</a> ·
    <a href="docs/releases">更新日志</a> ·
    <a href="CONTRIBUTING.md">参与贡献</a>
  </p>
  <p>
    <a href="https://github.com/yyh-001/DSH-X/actions/workflows/ci.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/yyh-001/DSH-X/ci.yml?logo=github&label=CI" /></a>
    <a href="https://github.com/yyh-001/DSH-X/releases/latest"><img alt="Release" src="https://img.shields.io/github/v/release/yyh-001/DSH-X?label=release&color=2563EB" /></a>
    <a href="#安装"><img alt="Platforms" src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux%20%7C%20Android-0078D4" /></a>
    <a href="#安装"><img alt="Architecture" src="https://img.shields.io/badge/architecture-x64%20%7C%20ARM64-6F42C1" /></a>
    <br />
    <a href="LICENSE"><img alt="License" src="https://img.shields.io/badge/license-MITNC--1.0-D9383A" /></a>
    <a href="https://github.com/yyh-001/DSH-X/stargazers"><img alt="Stars" src="https://img.shields.io/github/stars/yyh-001/DSH-X?label=stars&color=D4A72C" /></a>
    <a href="https://github.com/yyh-001/DSH-X/releases"><img alt="Downloads" src="https://img.shields.io/github/downloads/yyh-001/DSH-X/total?label=downloads&color=2EA44F" /></a>
    <a href="https://www.npmjs.com/package/dsh-x-core"><img alt="npm dsh-x-core" src="https://img.shields.io/npm/v/dsh-x-core?logo=npm&label=dsh-x-core&color=CB3837" /></a>
    <a href="https://qm.qq.com/q/7AD2g70HqS"><img alt="QQ 群" src="https://img.shields.io/badge/QQ%20%E7%BE%A4-993579665-12B7F5" /></a>
  </p>
</div>

> **项目说明：** DSH-X 是独立的社区开源项目，非 DeepSeek 官方产品。它直接启动 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 官方原版 Web 页面而不修改其前端界面；欢迎通过 [GitHub Issues](https://github.com/yyh-001/DSH-X/issues) 反馈问题、提交插件或参与共建 — 详见 [CONTRIBUTING.md](CONTRIBUTING.md)。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/hero-zh-dark.png" />
    <img src="docs/hero-zh-light.png" alt="DSH-X — DeepSeek Harness 启动器" width="100%" />
  </picture>
</p>

基于 **Node.js 22.18+** 无构建步骤核心与 **Electron** 跨平台桌面壳（并配套 **Android 原生 App** 与浏览器 PWA），DSH-X 在不侵入上游源码、不接管对话数据的前提下，为 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）提供完整的运行管理层。它支持多版本与多实例隔离、插件 / MCP / 技能市场及 `.dspack` 整合包、跨目录会话数据管理、WSL / SSH 远端互联、手机端局域网与公网穿透遥控，以及面向 AI 代理与自动化脚本的控制面 CLI（`dshx`）。

## 安装

从 [GitHub Releases](https://github.com/yyh-001/DSH-X/releases/latest) 或[官网](https://dsh-x.cn/)下载对应平台安装包：

| 平台 | 下载文件 | 安装方式 |
| --- | --- | --- |
| **Windows** (10+ x64) | `DSH-X-<版本>-win-x64.exe` | 运行安装程序，安装后启动 **DSH-X** |
| **macOS** (13+, Apple Silicon / Intel) | `DSH-X-<版本>-mac-arm64.dmg` / `x64.dmg` | 打开 DMG，拖入「应用程序」文件夹 |
| **Linux** (x64 / arm64) | `DSH-X-<版本>-linux-<架构>.AppImage` / `.deb` | 赋予 AppImage 执行权限运行，或 `sudo apt install ./DSH-X-*.deb` |
| **Android** (7.0+) | `DSH-X-<版本>-android.apk` | 安装后扫码配对桌面端，支持应用内更新 |

已有 **Node.js 22.18+** 或运行在无桌面服务器 / 容器中，可直接通过 npm 启动 Web 管理服务：

```sh
npx dsh-x-core                 # 直接运行（或 npm i -g dsh-x-core && dsh-x-core）
DSH_NO_OPEN=1 dsh-x-core       # 服务器 / 容器无头模式（可用 PORT 指定端口）
```

<details>
<summary>更新机制、系统安全提示与 SHA256 校验</summary>

- **内置核心 + 增量更新**：桌面安装包默认内置当前版本核心，安装后可离线直接启动；后续仅核心变更时通过 npm（`dsh-x-core`）在线增量更新，无需重复下载完整安装包。macOS 与 Linux `.deb` 暂不提供外壳静默自更新，有新外壳时首页会提示下载。
- **Windows SmartScreen**：暂未购买代码签名证书；如遇未知发布者拦截，核对 SHA256 后点「更多信息 → 仍要运行」，或向[微软](https://www.microsoft.com/en-us/wdsi/filesubmission)反馈误报。
- **macOS 门禁提示**：安装包采用 ad-hoc 签名未公证；如提示无法打开或已损坏，请右键打开或执行 `xattr -dr com.apple.quarantine /Applications/DSH-X.app`。
- **Linux 无 FUSE 环境**：AppImage 可加 `--appimage-extract-and-run` 运行。
- **校验 SHA256**：`certutil -hashfile <文件> SHA256`（Windows）· `shasum -a 256 <文件>`（macOS）· `sha256sum <文件>`（Linux / Android APK）

</details>

## 核心概念

DSH-X 将「运行环境」与「用户数据」解耦，心智模型对应 Docker 的「镜像 × 数据卷 = 容器」：

| Docker 概念 | DSH-X 对应对象 | 存储位置与职责 |
| --- | --- | --- |
| **镜像（Image）** | **实例（Environment）** | 启动器目录 `envs/<id>`：仅保存 DSH 版本与插件清单，不含用户数据 |
| **数据卷（Volume）** | **用户目录（`DSH_HOME`）** | 任意目录（如 `~/.dsh`、`D:\dsh-work`）：保存会话、记忆、附件与凭据 |
| **容器（Container）** | **启动项（Launch Preset）** | 首页每条启动项 = **选定一个实例 + 挂载一个用户目录** |

新建启动项直接打开完整表单：数据目录可选已有目录，也可选「自动新建」在数据目录的 `homes/<名称>` 下开独立目录；实例可选已有配置，也可选「自动新建」建空配置，或选「继承已有实例」复制它的插件与配置（会话不跟过来）。名称、端口、代理等继续在同一张表单里改。

## 功能概览

### 多实例与会话数据

支持多版本 DSH 并行安装与切换（镜像源未同步时自动回退官方源重试）、固定实例端口、独立窗口与标签无刷新跨窗拖放。内置**数据**页可在不启动 `dsh` 的情况下跨本机与远端用户目录浏览会话、归档、批量清理与分析空间占用。

### 插件、MCP 与技能管理

内置「已安装 / 精选 / 市场」三签视图与多镜像回退，添加插件自动识别 npm 包名、GitHub 链接 / `owner/repo` 与本地 `.tgz` 包；支持按配置开关插件、管理 MCP（含 profile 补丁层中的外来条目）与技能，以及 `.dspack` 实例包的导入、导出与回滚。每次启动自动备份配置层，配合启动日志与插件耗时体检，异常时可一键安全恢复。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/screenshot-plugins-dark.jpg" />
    <img src="docs/screenshots/screenshot-plugins.jpg" alt="实例与插件管理" width="840" />
  </picture>
</p>

### 远端互联与手机控制

支持在实例、数据与启动项视图中统一管理本机、**WSL** 与 **SSH** 远端设备，并在本机与远端之间互传 `.dspack` 实例包。提供 **Android 原生 App** 与**浏览器 PWA** 手机控制台：扫码配对后自动在局域网（UDP 发现）与 Cloudflare 公网穿透（支持[自建 Worker](docs/cloudflare-worker/README.md) 固定域名）之间测速选路，支持原生多实例切换、实例配置管理、彩色日志、系统悬浮球与任务通知。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/screenshot-mobile-dark.jpg" />
    <img src="docs/screenshots/screenshot-mobile.jpg" alt="手机端控制台（Android App / PWA）" width="840" />
  </picture>
</p>

### 桌面增强与外观

Electron 桌面壳提供原生系统通知、侧栏内置浏览器（Browser Use，支持宿主快捷键直通）及面向插件的本机桌面能力接口（见 [`docs/desktop-api.md`](docs/desktop-api.md)）；外观页内置 6 套明暗色彩主题、4 套字体预设与 6 款看板娘，点击即可实时切换。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/screenshot-themes-dark.jpg" />
    <img src="docs/screenshots/screenshot-themes.jpg" alt="多套明暗色彩主题、字体预设与看板娘风格" width="840" />
  </picture>
</p>

<details>
<summary>更多界面截图（主页、远程配对、配置管理、设置、多标签页）</summary>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/screenshot-launches.png" />
    <img src="docs/screenshots/screenshot-home.jpg" alt="DSH-X 主页" width="840" />
  </picture>
</p>
<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/screenshot-remote-dark.jpg" />
    <img src="docs/screenshots/screenshot-remote.jpg" alt="远程与手机访问配对" width="840" />
  </picture>
</p>
<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/screenshot-profiles-dark.jpg" />
    <img src="docs/screenshots/screenshot-profiles.jpg" alt="配置列表" width="840" />
  </picture>
</p>
<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/screenshot-settings-dark.jpg" />
    <img src="docs/screenshots/screenshot-settings.jpg" alt="常规设置" width="840" />
  </picture>
</p>
<p align="center">
  <img src="docs/screenshots/screenshot-tabs.png" alt="多标签页工作台" width="840" />
</p>

</details>

## dshx CLI

`dshx` 是面向 AI 代理与自动化脚本的 DSH-X 控制面 CLI，所有输出为**单行紧凑 JSON**（含语义化退出码与凭据脱敏），无交互提示：

- **开箱即用**：DSH-X 启动的所有 `dsh` 子进程自动将 `dshx` 注入 `PATH`（并附带 `DSH_X_MANAGER_URL`）；也可通过设置项加入系统 `PATH` 或 `npm i -g dsh-x-core` 全局调用。
- **无头自动拉起**：管理服务未运行时，操作命令自动以 `DSH_NO_OPEN=1` 拉起后台守护进程并等待就绪（`--no-auto-start` 可关闭）。
- **变更可回滚**：支持 ID / 名称双键解析与歧义候选提示；高风险插件与 MCP 修改前自动静默备份，并在结果中返回 `backup.rollbackCommand`。

```sh
dshx                              # 自发现完整 JSON Schema 与心智模型
dshx status                       # 单次调用获取守护进程、实例、启动项、设备与数据拓扑
dshx launch start dev             # 按名称启动并等待就绪，返回访问地址或结构化排障日志
dshx instance mcp list            # 管理实例的插件 / MCP / 技能（支持 --device / --home）
dshx data sessions --limit 20     # 跨目录检索、归档与清理会话
dshx mobile pair                  # 签发手机端一次性配对码与链接
dshx api GET /api/state           # 任意 /api/* 路由通用入口（自动 Bearer 鉴权）
```

配套 AI 代理手册见 [`skills/dshx-cli/SKILL.md`](skills/dshx-cli/SKILL.md)（只读环境诊断技能见 [`skills/dsh-x-selfcheck/SKILL.md`](skills/dsh-x-selfcheck/SKILL.md)）。

## 数据与安全

- **数据留在本机**：启动器配置与日志保存在用户目录（Windows `%APPDATA%\DSH`、macOS `~/Library/Application Support/DSH`、Linux `$XDG_CONFIG_HOME/DSH` 默认 `~/.config/DSH`），DSH 会话与记忆存在各自的 `DSH_HOME`（默认 `~/.dsh`）；卸载启动器不会删除用户数据。
- **无遥测采集**：DSH-X 不收集匿名遥测，也不代管或上传用户对话内容；远端管理、同步与穿透仅连接用户自行配置的端点。
- **使用边界与漏洞反馈**：`dsh` 具备本地文件读写与命令执行能力，请仅在可信环境使用，升级内核前建议确认插件兼容性；安全问题请按 [`SECURITY.md`](SECURITY.md) 通过 GitHub 私密通道报告。

## 开发与文档

需要 **Node.js 22.18+**，核心与页面无构建步骤、保持极简运行时依赖（核心仅按需加载纯 JS 的 `ssh2`，外壳使用 `electron-updater`）。运行 Electron 外壳或打包前请先执行 `npm install`。

| 命令 | 说明 |
| --- | --- |
| `npm start` | 启动管理页服务（开发调试） |
| `npm run dshx -- status` | 从源码运行 `dshx` AI CLI |
| `npm test` | 运行全量离线测试套件（`node --test`） |
| `npm run electron` | 从源码启动 Electron 桌面外壳 |
| `npm run dist` | 构建当前平台桌面安装包 |

**插件开发者**：想把插件加入「精选插件」清单，请用[精选插件收录 issue 模板](https://github.com/yyh-001/DSH-X/issues/new?template=curated_plugin.yml)提交，分类与字段见 [`docs/curated-plugins.json`](docs/curated-plugins.json)。

**项目文档**

- 贡献指南、提交规范与目录结构：[`CONTRIBUTING.md`](CONTRIBUTING.md)（内置[推荐实例](src/packs/dsh-x-recommended/manifest.json)与[桌面工作台](src/packs/dsh-x-workbench/README.md)配方，可执行 `node scripts/make-pack.mjs` 打包 `.dspack`）
- 版本更新日志：[`docs/releases`](docs/releases)
- 插件桌面能力 API（`/api/desktop`）：[`docs/desktop-api.md`](docs/desktop-api.md)
- Android 原生壳结构与构建：[`mobile/README.md`](mobile/README.md)
- 自建 Cloudflare Tunnel 固定域名 Worker：[`docs/cloudflare-worker/README.md`](docs/cloudflare-worker/README.md)
- 安全策略：[`SECURITY.md`](SECURITY.md)

## 社区与生态

- **交流群**：QQ 主群 [993579665](https://qm.qq.com/q/7AD2g70HqS) · 插件 2 群 [加入群聊](https://qm.qq.com/q/hCjdOJOjSw)
- **相关项目与致谢**：[deepseek-harness](https://github.com/deepseek-ai/deepseek-harness)（上游引擎）· [DSH-PackForge](https://github.com/DSH-PackForge/DSH-PackForge)（`.dspack` 整合包规范）· [deepseek-harness-desktop](https://github.com/dsh-tauri/deepseek-harness-desktop)（Tauri 桌面端）· [antigravity-mobile](https://github.com/GHSaiMo/antigravity-mobile)（公网穿透方案参考）

<details>
<summary>配套动态壁纸（Wallpaper Engine）</summary>

创意工坊：[《DSH-X · 大肥鱼桌面终端》](https://steamcommunity.com/sharedfiles/filedetails/?id=3814706575)（含高清看板娘互动、时间、音频频谱与多套主题动效；源码位于 [`wallpaper/`](wallpaper/)，执行 `node scripts/export-wallpaper.mjs` 导出）。

<p align="center">
  <img src="wallpaper/preview.jpg" alt="DSH-X 动态壁纸" width="840" />
</p>

</details>

## 许可与声明

本项目由 yyh 原创及按 MITNC-1.0 接受的贡献采用 [MITNC-1.0](LICENSE)（MIT + NO CLAUDE 源码可见许可，排除 Anthropic, PBC；© 2026 yyh），按「原样」提供，不附带任何担保。既有未签 CLA 的外部贡献与历史发布版本仍保留原 MIT 许可；第三方组件与衍生代码保留各自原始 MIT / ISC / Apache-2.0 许可，详见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)。

DSH-X 是独立的社区项目，**非 DeepSeek 官方产品**，与 DeepSeek 无隶属、认可或赞助关系。「DeepSeek」「DeepSeek Harness」等名称归各自权利人所有，此处仅用于说明兼容性。
