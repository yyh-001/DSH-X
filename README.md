<p align="center">
  <b>简体中文</b> · <a href="README.en.md">English</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/hero-zh-dark.png" />
    <img src="docs/hero-zh-light.png" alt="DSH-X — DeepSeek Harness 启动器" width="100%" />
  </picture>
</p>

<p align="center">
  <a href="https://github.com/deepseek-ai/deepseek-harness">DeepSeek Harness</a> 启动器：一键安装切换版本、隔离插件与会话环境，并在手机端随时遥控。<br />
  <sub>DSH-X 启动的是 DeepSeek Harness 官方原版 Web 页面，不修改原版界面；本项目为社区开源，非 DeepSeek 官方产品。</sub>
</p>

<p align="center">
  <a href="https://github.com/yyh-001/DSH-X/releases/latest"><img alt="Release" src="https://img.shields.io/github/v/release/yyh-001/DSH-X?style=flat-square&label=Release&color=4D6BFE&labelColor=2B3245" /></a>
  <a href="https://github.com/yyh-001/DSH-X/releases"><img alt="Downloads" src="https://img.shields.io/github/downloads/yyh-001/DSH-X/total?style=flat-square&label=Downloads&color=4D6BFE&labelColor=2B3245" /></a>
  <a href="https://github.com/yyh-001/DSH-X/stargazers"><img alt="Stars" src="https://img.shields.io/github/stars/yyh-001/DSH-X?style=flat-square&label=Stars&color=4D6BFE&labelColor=2B3245" /></a>
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/badge/License-MIT-4D6BFE?style=flat-square&labelColor=2B3245" /></a>
  <a href="https://qm.qq.com/q/7AD2g70HqS"><img alt="QQ 群" src="https://img.shields.io/badge/QQ%20%E7%BE%A4-993579665-4D6BFE?style=flat-square&labelColor=2B3245" /></a>
</p>

<p align="center">
  <a href="https://github.com/yyh-001/DSH-X/releases/latest"><img alt="从 GitHub Releases 下载" src="https://img.shields.io/badge/GitHub%20Releases-%E4%B8%8B%E8%BD%BD%E5%AE%89%E8%A3%85%E5%8C%85-4D6BFE?style=for-the-badge&logo=github&logoColor=white&labelColor=2B3245" /></a>&emsp;<a href="https://yyh-001.github.io/DSH-X/"><img alt="访问主页" src="https://img.shields.io/badge/DSH--X-%E5%AE%98%E7%BD%91%E4%B8%8B%E8%BD%BD-4D6BFE?style=for-the-badge&labelColor=2B3245" /></a>
</p>

<p align="center">
  <samp><a href="#安装">快速安装</a> · <a href="#界面预览">界面预览</a> · <a href="#dshx-ai-cli">AI CLI</a> · <a href="docs/releases">更新日志</a> · <a href="CONTRIBUTING.md">参与贡献</a></samp>
</p>

## 核心特性

- **多实例与会话数据管理** — 自由组合 DSH 版本、用户目录、插件配置与固定端口，支持并行多开、独立窗口与无刷新跨窗拖放；数据页支持跨目录会话索引、归档、批量清理与空间分析。
- **插件、MCP 与技能市场** — 内置「已安装 / 精选 / 市场」三签视图与多镜像回退，支持一键安装、按配置开关及 `.dspack` 实例镜像导入导出。
- **全端协同：本机 · WSL · SSH · 手机** — 统一管理 WSL 与 SSH 远端主机；提供 **Android 原生 App + PWA**，支持扫码配对、局域网/Cloudflare 自动选路、系统悬浮球与原生任务通知。
- **桌面增强** — 内置原生系统通知、侧栏浏览器（Browser Use）与 Computer Use（电脑操作）。
- **AI 原生控制面 CLI（`dshx`）** — 面向 AI 代理的纯单行 JSON 控制面，支持未运行时无头自动拉起、一步自发现 Schema、`dsh` 子进程开箱即用 PATH 注入及写操作前静默快照回滚。
- **启动诊断与安全回退** — 原始日志与启动耗时分析；每次启动自动备份配置层，插件异常时一键恢复或回退。

## 界面预览

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/screenshot-launches.png" />
    <img src="docs/screenshots/screenshot-home.jpg" alt="DSH-X 主页" width="840" />
  </picture>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/screenshot-plugins-dark.jpg" />
    <img src="docs/screenshots/screenshot-plugins.jpg" alt="实例与插件管理" width="840" />
  </picture>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/screenshot-mobile-dark.jpg" />
    <img src="docs/screenshots/screenshot-mobile.jpg" alt="手机端控制台（Android App / PWA）" width="840" />
  </picture>
</p>

<details>
<summary>更多界面截图（远程与手机访问、配置管理、设置、多标签页）</summary>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/screenshot-remote-dark.jpg" />
    <img src="docs/screenshots/screenshot-remote.jpg" alt="远程与手机访问" width="840" />
  </picture>
</p>
<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/screenshot-profiles-dark.jpg" />
    <img src="docs/screenshots/screenshot-profiles.jpg" alt="实例与配置列表" width="840" />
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

## 安装

从 [Releases](https://github.com/yyh-001/DSH-X/releases/latest) 或[主页](https://yyh-001.github.io/DSH-X/)下载对应平台安装包：

| 平台 | 下载文件 | 安装方式 |
| --- | --- | --- |
| **Windows** (10+ x64) | `DSH-X-<版本>-win-x64.exe` | 运行安装程序，安装后从桌面启动 **DSH-X** |
| **macOS** (13+, Apple Silicon / Intel) | `DSH-X-<版本>-mac-arm64.dmg` / `x64.dmg` | 打开 DMG，拖入「应用程序」文件夹 |
| **Linux** (x64 / arm64) | `DSH-X-<版本>-linux-<架构>.AppImage` / `.deb` | 赋予 AppImage 执行权限直接运行，或 `sudo apt install ./DSH-X-*.deb` |
| **Android** (7.0+) | `DSH-X-<版本>-android.apk` | 安装 APK 后扫码配对电脑端，支持 App 内校验更新 |

已有 **Node.js 22.18+** 或在无桌面服务器 / 容器中运行，也可跳过安装包直接通过 npm 启动 Web 管理页：

```sh
npx dsh-x-core                 # 直接运行（或 npm i -g dsh-x-core && dsh-x-core）
DSH_NO_OPEN=1 dsh-x-core       # 服务器 / 容器模式：只起服务不打开浏览器（可用 PORT 指定端口）
```

<details>
<summary>首次启动说明、系统安全拦截处理与 SHA256 校验</summary>

- **内置核心 + 在线轻更新**：安装包内置当前版本核心，装完即可离线直接启动；已安装用户的后续非外壳更新仍只通过 npm（`dsh-x-core`）增量更新核心，无需重新下载完整安装包。macOS 与 Linux `.deb` 暂不提供外壳静默自更新，有新外壳时首页会提示下载。
- **Windows SmartScreen**：暂未购买 Authenticode 证书，如提示未知发布者可核对 SHA256 后放行，或向[微软](https://www.microsoft.com/en-us/wdsi/filesubmission)反馈误报。
- **macOS 门禁提示**：安装包采用 ad-hoc 签名未公证，如提示已损坏或无法打开，请右键打开或执行：`xattr -dr com.apple.quarantine /Applications/DSH-X.app`。
- **Linux 无 FUSE 环境**：AppImage 可加 `--appimage-extract-and-run` 参数运行；数据默认保存在 `~/.config/DSH`。
- **校验 SHA256**：`certutil -hashfile <文件> SHA256`（Windows）· `shasum -a 256 <文件>`（macOS）· `sha256sum <文件>`（Linux / Android APK）

</details>

## 实例、数据与隔离

DSH-X 把「运行环境」和「用户数据」解耦，心智上对应 Docker 的「镜像 × 数据卷 = 容器」：

| Docker 概念 | DSH-X 对应对象 | 存在哪 / 管什么 |
| --- | --- | --- |
| **镜像（Image）** | **实例（Environment）** | 启动器目录 `envs/<id>`：只存 DSH 版本 + 插件清单，不含用户数据 |
| **数据卷（Volume）** | **用户目录（`DSH_HOME`）** | 任意磁盘目录（如 `~/.dsh`、`D:\dsh-work`）：存会话、记忆、附件、凭据 |
| **容器（Container）** | **启动项（Launch Preset）** | 首页每条启动项 = **选一个实例 + 挂载一个用户目录** |

新建启动项时可按需选择隔离粒度（同时防止将用户目录或版本目录误设在启动器安装目录内）：

| 隔离方式 | 存储位置 | 数据与扩展范围 |
| --- | --- | --- |
| **插件隔离（默认）** | 全局 `dsh` 目录下的独立配置 | 共享会话、记忆与技能；插件与配置独立 |
| **会话隔离** | 数据目录 `homes/<名称>` 独立目录 | 会话、记忆、技能、插件全部隔离 |
| **自定义** | 自定义目录、配置与端口 | 支持导入本地目录、WSL / SSH 远端或一键设为 `DSH_HOME` |

## dshx AI CLI

`dshx` 是专为 AI 代理打造的 DSH-X 命令行控制面，所有输出固定为**单行紧凑 JSON**（含语义化退出码与自动脱敏），零交互提示：

- **开箱即用**：DSH-X 启动的所有 `dsh` 子进程均自动将 `dshx` 注入 `PATH`（并带 `DSH_X_MANAGER_URL`）；开启「添加到系统 PATH」或通过 `npm i -g dsh-x-core` 安装后也可在任意终端直接调用。
- **无头自动拉起**：管理服务未运行时，操作类命令自动以 `DSH_NO_OPEN=1` 无头后台拉起核心并等待就绪（传 `--no-auto-start` 可禁止）。
- **安全自动化**：支持 ID / 名称双键解析与歧义候选提示；高风险插件与 MCP 变更前自动静默拍配置快照，并在 JSON 中返回 `backup.rollbackCommand`。

```sh
dshx                              # 一步自发现完整 JSON Schema 与心智模型
dshx status                       # 单次调用获取守护进程、实例、启动项、设备与数据全拓扑
dshx launch start dev             # 按名称启动并等待就绪，返回访问地址或结构化排障日志
dshx instance mcp list            # 管理实例的插件 / MCP / 技能（支持 --device / --home 作用域）
dshx data sessions --limit 20     # 跨目录检索、归档与清理会话
dshx mobile pair                  # 签发手机端一次性配对码与链接
dshx api GET /api/state           # 任意 /api/* 路由通用逃生舱（自动 Bearer 鉴权）
```

配套 AI 代理技能手册见 [`skills/dshx-cli/SKILL.md`](skills/dshx-cli/SKILL.md)。

## 开发与构建

需要 **Node.js 22.18+**。服务端与管理页**零第三方运行时依赖**；运行 Electron 外壳或打包前请先执行 `npm install`。

| 命令 | 说明 |
| --- | --- |
| `npm start` | 启动管理页服务（开发调试） |
| `npm run dshx -- status` | 从源码运行 `dshx` AI CLI |
| `npm test` | 运行全量离线测试套件（`node --test`） |
| `npm run electron` | 从源码启动 Electron 桌面外壳 |
| `npm run dist` | 构建当前平台安装包 |

提交规范与目录结构见 [CONTRIBUTING.md](CONTRIBUTING.md)；内置 [推荐实例](src/packs/dsh-x-recommended/manifest.json) 与 [桌面工作台](src/packs/dsh-x-workbench/README.md) 配方，执行 `node scripts/make-pack.mjs` 可本地打包 `.dspack`。

## 社区与生态

- **交流群**：QQ 群 [993579665](https://qm.qq.com/q/7AD2g70HqS) · 插件 2 群 [加入群聊](https://qm.qq.com/q/hCjdOJOjSw)
- **版本与安全**：[更新日志](docs/releases) · [漏洞反馈（SECURITY.md）](SECURITY.md)
- **相关项目**：[deepseek-harness](https://github.com/deepseek-ai/deepseek-harness)（上游引擎）· [DSH-PackForge](https://github.com/DSH-PackForge/DSH-PackForge)（`.dspack` 整合包规范）· [deepseek-harness-desktop](https://github.com/dsh-tauri/deepseek-harness-desktop)（Tauri 桌面端）

<details>
<summary>配套动态壁纸（Wallpaper Engine）</summary>

创意工坊：[《DSH-X · 大肥鱼桌面终端》](https://steamcommunity.com/sharedfiles/filedetails/?id=3814706575)（含看板娘互动、时间与音频频谱，随时间切换深浅主题；源码位于 [`wallpaper/`](wallpaper/)，执行 `node scripts/export-wallpaper.mjs` 导出）。

<p align="center">
  <img src="wallpaper/preview.jpg" alt="DSH-X 动态壁纸" width="840" />
</p>

</details>

> [!NOTE]
> 上游 `dsh` 内核与插件生态迭代较快，升级前建议确认插件兼容性；`dsh` 具备本地代码执行能力，请仅在可信环境中使用。

<p align="center">
  <a href="LICENSE">MIT License</a> © 2026 yyh
</p>
