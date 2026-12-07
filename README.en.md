<p align="center">
  <a href="README.md">简体中文</a> · <b>English</b>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/hero-en-dark.png" />
    <img src="docs/hero-en-light.png" alt="DSH-X — DeepSeek Harness Launcher" width="100%" />
  </picture>
</p>

<p align="center">
  <a href="https://github.com/deepseek-ai/deepseek-harness">DeepSeek Harness</a> launcher: install and switch versions, isolate plugin and session environments, and control your instances from mobile.<br />
  <sub>DSH-X launches DeepSeek Harness's official web UI untouched. It is a community open-source project, not an official DeepSeek product.</sub>
</p>

<p align="center">
  <a href="https://github.com/yyh-001/DSH-X/releases/latest"><img alt="Release" src="https://img.shields.io/github/v/release/yyh-001/DSH-X?style=flat-square&label=Release&color=4D6BFE&labelColor=2B3245" /></a>
  <a href="https://github.com/yyh-001/DSH-X/releases"><img alt="Downloads" src="https://img.shields.io/github/downloads/yyh-001/DSH-X/total?style=flat-square&label=Downloads&color=4D6BFE&labelColor=2B3245" /></a>
  <a href="https://github.com/yyh-001/DSH-X/stargazers"><img alt="Stars" src="https://img.shields.io/github/stars/yyh-001/DSH-X?style=flat-square&label=Stars&color=4D6BFE&labelColor=2B3245" /></a>
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/badge/License-MIT-4D6BFE?style=flat-square&labelColor=2B3245" /></a>
  <a href="https://qm.qq.com/q/7AD2g70HqS"><img alt="QQ Group" src="https://img.shields.io/badge/QQ%20Group-993579665-4D6BFE?style=flat-square&labelColor=2B3245" /></a>
</p>

<p align="center">
  <a href="https://github.com/yyh-001/DSH-X/releases/latest"><img alt="Download from GitHub Releases" src="https://img.shields.io/badge/GitHub%20Releases-Download-4D6BFE?style=for-the-badge&logo=github&logoColor=white&labelColor=2B3245" /></a>&emsp;<a href="https://yyh-001.github.io/DSH-X/"><img alt="Visit Website" src="https://img.shields.io/badge/DSH--X-Website-4D6BFE?style=for-the-badge&labelColor=2B3245" /></a>
</p>

<p align="center">
  <samp><a href="#installation">Installation</a> · <a href="#screenshots">Screenshots</a> · <a href="#dshx-ai-cli">AI CLI</a> · <a href="docs/releases">Changelog</a> · <a href="CONTRIBUTING.en.md">Contributing</a></samp>
</p>

## Highlights

- **Multi-instance & session data** — Pair DSH versions, user directories, plugin profiles, and pinned ports with concurrent standalone windows and reload-free tab drag-and-drop; the Data view adds cross-directory session indexing, archiving, batch cleanup, and storage analysis.
- **Plugin, MCP & Skills markets** — Installed / Curated / Market views with mirror fallback, one-click installs, per-profile toggles, and `.dspack` instance import/export.
- **Local, WSL, SSH & Mobile access** — Manage WSL and SSH remote hosts; includes **Android native app + PWA** with QR pairing, LAN/Cloudflare auto-routing, system floating ball, and native task notifications.
- **Desktop enhancements** — Built-in native notifications, sidebar browser (Browser Use), and Computer Use.
- **AI-native CLI (`dshx`)** — Compact single-line JSON control plane built for AI agents, with headless daemon auto-start, self-discoverable schema, out-of-the-box `PATH` injection inside `dsh`, and silent pre-mutation config snapshots.
- **Diagnostics & safe recovery** — Raw logs and startup profiling; automatic pre-launch config snapshots with one-click recovery and rollback.

## Screenshots

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/screenshot-home-dark-en.jpg" />
    <img src="docs/screenshots/screenshot-home-en.jpg" alt="DSH-X Home" width="840" />
  </picture>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/screenshot-plugins-dark-en.jpg" />
    <img src="docs/screenshots/screenshot-plugins-en.jpg" alt="Instance and Plugin Management" width="840" />
  </picture>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/screenshot-mobile-dark-en.jpg" />
    <img src="docs/screenshots/screenshot-mobile-en.jpg" alt="Mobile Console (Android App / PWA)" width="840" />
  </picture>
</p>

<details>
<summary>More screenshots (Remote & Mobile Access, Profiles, Settings, Multi-Tab View)</summary>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/screenshot-remote-dark-en.jpg" />
    <img src="docs/screenshots/screenshot-remote-en.jpg" alt="Remote and Mobile Access" width="840" />
  </picture>
</p>
<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/screenshot-profiles-dark-en.jpg" />
    <img src="docs/screenshots/screenshot-profiles-en.jpg" alt="Profiles" width="840" />
  </picture>
</p>
<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/screenshot-settings-dark-en.jpg" />
    <img src="docs/screenshots/screenshot-settings-en.jpg" alt="General Settings" width="840" />
  </picture>
</p>
<p align="center">
  <img src="docs/screenshots/screenshot-tabs-en.png" alt="Multi-Tab Workspace" width="840" />
</p>

</details>

## Installation

Download the installer for your OS from [Releases](https://github.com/yyh-001/DSH-X/releases/latest) or the [website](https://yyh-001.github.io/DSH-X/):

| Platform | Package | Install |
| --- | --- | --- |
| **Windows** (10+ x64) | `DSH-X-<version>-win-x64.exe` | Run the installer and launch **DSH-X** |
| **macOS** (13+, Apple Silicon / Intel) | `DSH-X-<version>-mac-arm64.dmg` / `x64.dmg` | Open the DMG and drag into Applications |
| **Linux** (x64 / arm64) | `DSH-X-<version>-linux-<arch>.AppImage` / `.deb` | Make the AppImage executable and run, or `sudo apt install ./DSH-X-*.deb` |
| **Android** (7.0+) | `DSH-X-<version>-android.apk` | Install the APK and scan the desktop QR code; supports verified in-app updates |

With **Node.js 22.18+** or on a headless server / container, you can also run the web manager directly via npm without installing the desktop shell:

```sh
npx dsh-x-core                 # run directly (or npm i -g dsh-x-core && dsh-x-core)
DSH_NO_OPEN=1 dsh-x-core       # server / container mode: start without opening a browser (set PORT as needed)
```

<details>
<summary>First launch, OS security prompts, and SHA256 verification</summary>

- **Bundled core & lightweight updates**: Installers bundle the current runtime core so fresh installs launch directly even offline. Subsequent non-shell updates still deliver only `dsh-x-core` via npm without re-downloading full installers. macOS and Linux `.deb` builds prompt on the home page when a new shell installer is available.
- **Windows SmartScreen**: Not Authenticode-signed yet; verify SHA256 before proceeding or report false positives to [Microsoft](https://www.microsoft.com/en-us/wdsi/filesubmission).
- **macOS Gatekeeper**: Ad-hoc signed and unnotarized; right-click Open or run `xattr -dr com.apple.quarantine /Applications/DSH-X.app`.
- **Linux without FUSE**: Run AppImage with `--appimage-extract-and-run`. Config is stored in `~/.config/DSH`.
- **Verify SHA256**: `certutil -hashfile <file> SHA256` (Windows) · `shasum -a 256 <file>` (macOS) · `sha256sum <file>` (Linux / Android APK)

</details>

## Instances, Data & Isolation

DSH-X separates runtime environments from user data, mirroring Docker's "Image × Volume = Container" model:

| Docker Concept | DSH-X Equivalent | Location & Scope |
| --- | --- | --- |
| **Image** | **Instance (Environment)** | Launcher `envs/<id>`: DSH version + plugin manifest only, no user data |
| **Volume** | **User Directory (`DSH_HOME`)** | Any folder (e.g. `~/.dsh`, `D:\dsh-work`): sessions, memory, attachments, credentials |
| **Container** | **Launch Preset** | Each home entry = **pick an Instance + mount a User Directory** |

Pick the isolation level when creating a launch entry (user and version directories are prevented from being placed inside the launcher install folder):

| Mode | Created In | Scope |
| --- | --- | --- |
| **Plugin isolation (default)** | New profile in the global `dsh` directory | Shares sessions, memories & skills; plugins and config isolated |
| **Session isolation** | Isolated home under `homes/<name>` in data dir | Everything isolated: sessions, memories, skills & plugins |
| **Custom** | Custom user directory, profile & port | Pick local folders, WSL / SSH remotes, or set `DSH_HOME` env var |

## dshx AI CLI

`dshx` is an AI-native command-line control plane for DSH-X. Every command emits **single-line compact JSON** (with semantic exit codes and secret redaction) and never prompts interactively:

- **Out of the box**: DSH-X injects `dshx` into every launched `dsh` child process `PATH` (alongside `DSH_X_MANAGER_URL`); it is also available system-wide when "Add to system PATH" is enabled or after `npm i -g dsh-x-core`.
- **Headless auto-start**: If the manager daemon is not running, operational commands automatically spawn `dsh-x-core` headlessly (`DSH_NO_OPEN=1`) and wait until ready (opt out with `--no-auto-start`).
- **Safe full automation**: Dual-key (`id` or `name`) target resolution with structured disambiguation candidates; risky profile plugin/MCP mutations silently create a backup snapshot and return `backup.rollbackCommand`.

```sh
dshx                              # self-discover full JSON schema & mental model
dshx status                       # single-call topology snapshot (daemon, launches, instances, devices, data)
dshx launch start dev             # start by name and wait until ready or return structured failure logs
dshx instance mcp list            # manage plugins, MCP servers & skills (supports --device / --home)
dshx data sessions --limit 20     # query, archive, pin, or delete sessions across data homes
dshx mobile pair                  # issue a one-time mobile pairing code & URL
dshx api GET /api/state           # universal escape hatch to any /api/* route with Bearer auth
```

See the companion AI agent skill at [`skills/dshx-cli/SKILL.md`](skills/dshx-cli/SKILL.md).

## Development

Requires **Node.js 22.18+**. The backend and web UI have **zero third-party runtime dependencies**; run `npm install` before launching the Electron shell or packaging installers.

| Command | Purpose |
| --- | --- |
| `npm start` | Launch manager server and UI |
| `npm run dshx -- status` | Run `dshx` AI CLI from source |
| `npm test` | Run offline test suite (`node --test`) |
| `npm run electron` | Run Electron desktop shell from source |
| `npm run dist` | Build installer for the current platform |

See [CONTRIBUTING.en.md](CONTRIBUTING.en.md) for conventions and repo layout. Built-in [Recommended](src/packs/dsh-x-recommended/manifest.json) and [Desktop Workbench](src/packs/dsh-x-workbench/README.md) `.dspack` recipes can be packaged via `node scripts/make-pack.mjs`.

## Community & Ecosystem

- **QQ Groups**: Main [993579665](https://qm.qq.com/q/7AD2g70HqS) · Plugins #2 [Join](https://qm.qq.com/q/hCjdOJOjSw)
- **Changelog & Security**: [Release Notes](docs/releases) · [Security Policy](SECURITY.md)
- **Related Projects**: [deepseek-harness](https://github.com/deepseek-ai/deepseek-harness) (upstream platform) · [DSH-PackForge](https://github.com/DSH-PackForge/DSH-PackForge) (`.dspack` format) · [deepseek-harness-desktop](https://github.com/dsh-tauri/deepseek-harness-desktop) (Tauri desktop app)

<details>
<summary>Companion Wallpaper Engine Project</summary>

Steam Workshop: [DSH-X · 大肥鱼桌面终端](https://steamcommunity.com/sharedfiles/filedetails/?id=3814706575) — interactive mascot, clock, and audio spectrum with automatic light/dark switching. Sources live in [`wallpaper/`](wallpaper/); export with `node scripts/export-wallpaper.mjs`.

<p align="center">
  <img src="wallpaper/preview.jpg" alt="DSH-X Wallpaper" width="840" />
</p>

</details>

> [!NOTE]
> Upstream `dsh` and its plugin ecosystem iterate rapidly; check plugin compatibility before upgrading, and run `dsh` only in trusted environments since it can execute local code.

<p align="center">
  <a href="LICENSE">MIT License</a> © 2026 yyh
</p>
