<div align="center">
  <img src="src/public/mobile/icon.png" alt="DSH-X" width="84" />
  <h1>DSH-X</h1>
  <p>
    <strong>An open-source, local-first cross-platform launcher and control center for DeepSeek Harness with multi-instance isolation, plugin &amp; MCP ecosystem, remote/mobile control, and an AI-native CLI.</strong>
  </p>
  <p>
    English | <a href="README.md">简体中文</a>
  </p>
  <p>
    <a href="https://dsh-x.cn/">Website</a> ·
    <a href="#installation">Installation</a> ·
    <a href="#core-concepts">Core Concepts</a> ·
    <a href="#features">Features</a> ·
    <a href="#dshx-cli">dshx CLI</a> ·
    <a href="docs/releases">Changelog</a> ·
    <a href="CONTRIBUTING.en.md">Contributing</a>
  </p>
  <p>
    <a href="https://github.com/yyh-001/DSH-X/actions/workflows/ci.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/yyh-001/DSH-X/ci.yml?logo=github&label=CI" /></a>
    <a href="https://github.com/yyh-001/DSH-X/releases/latest"><img alt="Release" src="https://img.shields.io/github/v/release/yyh-001/DSH-X?label=release&color=2563EB" /></a>
    <a href="#installation"><img alt="Platforms" src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux%20%7C%20Android-0078D4" /></a>
    <a href="#installation"><img alt="Architecture" src="https://img.shields.io/badge/architecture-x64%20%7C%20ARM64-6F42C1" /></a>
    <br />
    <a href="LICENSE"><img alt="License" src="https://img.shields.io/badge/license-MITNC--1.0-D9383A" /></a>
    <a href="https://github.com/yyh-001/DSH-X/stargazers"><img alt="Stars" src="https://img.shields.io/github/stars/yyh-001/DSH-X?label=stars&color=D4A72C" /></a>
    <a href="https://github.com/yyh-001/DSH-X/releases"><img alt="Downloads" src="https://img.shields.io/github/downloads/yyh-001/DSH-X/total?label=downloads&color=2EA44F" /></a>
    <a href="https://www.npmjs.com/package/dsh-x-core"><img alt="npm dsh-x-core" src="https://img.shields.io/npm/v/dsh-x-core?logo=npm&label=dsh-x-core&color=CB3837" /></a>
    <a href="https://qm.qq.com/q/7AD2g70HqS"><img alt="QQ Group" src="https://img.shields.io/badge/QQ%20Group-993579665-12B7F5" /></a>
  </p>
</div>

> **Project scope:** DSH-X is an independent community open-source project, not an official DeepSeek product. It launches the official [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) web UI untouched without modifying its interface. Bug reports, feature ideas, plugins, and PRs are warmly welcomed via [GitHub Issues](https://github.com/yyh-001/DSH-X/issues) — see [CONTRIBUTING.en.md](CONTRIBUTING.en.md).

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/hero-en-dark.png" />
    <img src="docs/hero-en-light.png" alt="DSH-X — DeepSeek Harness Launcher" width="100%" />
  </picture>
</p>

Built on a zero-build **Node.js 22.18+** core and an **Electron** cross-platform desktop shell (paired with a native **Android app** and browser PWA), DSH-X adds a complete management layer over [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH) without modifying its upstream UI or taking over your conversation data. It brings multi-version and multi-instance isolation, built-in plugin / MCP / skills markets with portable `.dspack` packs, cross-directory session data management, WSL / SSH remote host management, mobile remote control over LAN and Cloudflare Tunnel, and an AI-native control-plane CLI (`dshx`).

## Installation

Download the package for your platform from [GitHub Releases](https://github.com/yyh-001/DSH-X/releases/latest) or the [website](https://dsh-x.cn/):

| Platform | Package | Install |
| --- | --- | --- |
| **Windows** (10+ x64) | `DSH-X-<version>-win-x64.exe` | Run the installer and launch **DSH-X** |
| **macOS** (13+, Apple Silicon / Intel) | `DSH-X-<version>-mac-arm64.dmg` / `x64.dmg` | Open the DMG and drag into Applications |
| **Linux** (x64 / arm64) | `DSH-X-<version>-linux-<arch>.AppImage` / `.deb` | Make the AppImage executable and run, or `sudo apt install ./DSH-X-*.deb` |
| **Android** (7.0+) | `DSH-X-<version>-android.apk` | Install, scan the desktop QR code to pair, and update in-app |

With **Node.js 22.18+** or on a headless server / container, you can run the web manager directly via npm without the desktop shell:

```sh
npx dsh-x-core                 # run directly (or npm i -g dsh-x-core && dsh-x-core)
DSH_NO_OPEN=1 dsh-x-core       # headless server / container mode (set PORT as needed)
```

<details>
<summary>Update model, OS security prompts, and SHA256 verification</summary>

- **Bundled core + incremental updates**: Desktop installers bundle the current core so fresh and offline installs launch immediately. Subsequent core-only releases update incrementally via npm (`dsh-x-core`) without re-downloading full installers. macOS and Linux `.deb` builds prompt on the home page when a newer shell installer is available.
- **Windows SmartScreen**: Not Authenticode-signed yet; verify SHA256 before choosing **More info → Run anyway**, or report false positives to [Microsoft](https://www.microsoft.com/en-us/wdsi/filesubmission).
- **macOS Gatekeeper**: Ad-hoc signed and unnotarized; right-click **Open** or run `xattr -dr com.apple.quarantine /Applications/DSH-X.app`.
- **Linux without FUSE**: Run AppImage with `--appimage-extract-and-run`.
- **Verify SHA256**: `certutil -hashfile <file> SHA256` (Windows) · `shasum -a 256 <file>` (macOS) · `sha256sum <file>` (Linux / Android APK)

</details>

## Core Concepts

DSH-X decouples runtime environments from user data, following Docker's "Image × Volume = Container" model:

| Docker Concept | DSH-X Equivalent | Location & Responsibility |
| --- | --- | --- |
| **Image** | **Instance (Environment)** | Launcher `envs/<id>`: DSH version and plugin manifest only, no user data |
| **Volume** | **User Directory (`DSH_HOME`)** | Any folder (e.g. `~/.dsh`, `D:\dsh-work`): sessions, memory, attachments, credentials |
| **Container** | **Launch Preset** | Each home entry = **pick an Instance + mount a User Directory** |

Creating a launch preset opens the full form directly. The user directory can reuse an existing one or choose **Create automatically** to make a separate home under `homes/<name>` in the data directory; the instance can reuse an existing profile, choose **Create automatically** for a new empty profile, or **Inherit from an existing instance** to copy its plugins and configuration without copying sessions. Name, port, proxy and the other fields stay in the same form.

## Features

### Multi-Instance & Session Data

Install and switch between multiple DSH versions concurrently (with automatic fallback from mirrors to the official registry), pin instance ports, and run standalone windows with reload-free cross-window tab drag-and-drop. The **Data** view indexes sessions across local and remote user directories without running `dsh`, supporting archiving, batch cleanup, and storage breakdown.

### Plugins, MCP & Skills

Built-in **Installed / Curated / Market** views with mirror fallback. Adding plugins resolves npm package names, GitHub URLs / `owner/repo` shorthand, and local `.tgz` tarballs automatically. Manage per-profile toggles, MCP servers (including external patch-layer entries), skills, and portable `.dspack` instance packs. Automatic pre-launch config snapshots, startup profiling, and one-click recovery protect against broken plugins.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/screenshot-plugins-dark-en.jpg" />
    <img src="docs/screenshots/screenshot-plugins-en.jpg" alt="Instance and Plugin Management" width="840" />
  </picture>
</p>

### Remote Hosts & Mobile Control

Manage local, **WSL**, and **SSH** remote hosts uniformly across instances, plugins, MCP, skills, sessions, and cross-device `.dspack` transfers. Pair the **Android native app** or **browser PWA** via QR code with automatic LAN (UDP discovery) and Cloudflare Tunnel failover ([self-hosted Worker guide](docs/cloudflare-worker/README.md)), featuring a native multi-instance switcher, instance config management, colorized logs, floating ball, and native task notifications.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/screenshot-mobile-dark-en.jpg" />
    <img src="docs/screenshots/screenshot-mobile-en.jpg" alt="Mobile Console (Android App / PWA)" width="840" />
  </picture>
</p>

### Desktop Enhancements & Appearance

The Electron desktop shell adds native system notifications, a sidebar browser (Browser Use with host shortcut passthrough), and a local plugin desktop API ([`docs/desktop-api.md`](docs/desktop-api.md)), along with 6 light/dark color themes, 4 typography presets, and 6 mascot styles that switch live.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/screenshot-themes-dark-en.jpg" />
    <img src="docs/screenshots/screenshot-themes-en.jpg" alt="Multiple light/dark color themes, typography presets, and mascot styles" width="840" />
  </picture>
</p>

<details>
<summary>More screenshots (Home, Remote Pairing, Profiles, Settings, Multi-Tab View)</summary>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/screenshot-home-dark-en.jpg" />
    <img src="docs/screenshots/screenshot-home-en.jpg" alt="DSH-X Home" width="840" />
  </picture>
</p>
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

## dshx CLI

`dshx` is an AI-native command-line control plane for DSH-X. Every command emits **single-line compact JSON** (with semantic exit codes and secret redaction) and never prompts interactively:

- **Out of the box**: DSH-X injects `dshx` into every launched `dsh` child process `PATH` (alongside `DSH_X_MANAGER_URL`); it is also available system-wide when "Add to system PATH" is enabled or via `npm i -g dsh-x-core`.
- **Headless auto-start**: If the manager daemon is not running, operational commands spawn `dsh-x-core` headlessly (`DSH_NO_OPEN=1`) and wait until ready (opt out with `--no-auto-start`).
- **Safe automation**: Dual-key (`id` or `name`) target resolution with disambiguation candidates; risky plugin and MCP mutations silently create a backup snapshot and return `backup.rollbackCommand`.

```sh
dshx                              # self-discover full JSON schema & mental model
dshx status                       # single-call topology snapshot (daemon, launches, instances, devices, data)
dshx launch start dev             # start by name and wait until ready or return structured failure logs
dshx instance mcp list            # manage plugins, MCP servers & skills (supports --device / --home)
dshx data sessions --limit 20     # query, archive, pin, or delete sessions across data homes
dshx mobile pair                  # issue a one-time mobile pairing code & URL
dshx api GET /api/state           # universal escape hatch to any /api/* route with Bearer auth
```

See [`skills/dshx-cli/SKILL.md`](skills/dshx-cli/SKILL.md) for the agent control manual (and [`skills/dsh-x-selfcheck/SKILL.md`](skills/dsh-x-selfcheck/SKILL.md) for read-only environment diagnostics).

## Data & Security

- **Local-first storage**: Launcher settings and logs live in your user config directory (`%APPDATA%\DSH` on Windows, `~/Library/Application Support/DSH` on macOS, `$XDG_CONFIG_HOME/DSH` defaulting to `~/.config/DSH` on Linux), while DSH sessions and memory live in their respective `DSH_HOME` (`~/.dsh` by default). Uninstalling DSH-X does not delete your data.
- **No telemetry**: DSH-X does not collect usage telemetry or upload session contents; remote management, sync, and tunneling only connect to endpoints you explicitly configure.
- **Execution boundary & vulnerability reporting**: `dsh` can read/write files and execute local commands—run it only in trusted environments and verify plugin compatibility before upgrading. Report security issues privately per [`SECURITY.md`](SECURITY.md).

## Development & Documentation

Requires **Node.js 22.18+**, with no build step and minimal runtime dependencies (core loads pure-JS `ssh2` on demand for SSH remotes; the Electron shell uses `electron-updater`). Run `npm install` before launching the Electron shell from source or building installers.

| Command | Purpose |
| --- | --- |
| `npm start` | Launch manager server and UI |
| `npm run dshx -- status` | Run `dshx` AI CLI from source |
| `npm test` | Run offline test suite (`node --test`) |
| `npm run electron` | Run Electron desktop shell from source |
| `npm run dist` | Build desktop installer for the current platform |

**Plugin developers:** to get a plugin listed under **Curated**, submit the [curated plugin submission issue template](https://github.com/yyh-001/DSH-X/issues/new?template=curated_plugin.yml). Categories and field definitions are in [`docs/curated-plugins.json`](docs/curated-plugins.json).

**Documentation**

- Contributing guide, commit conventions & repo layout: [`CONTRIBUTING.en.md`](CONTRIBUTING.en.md) (built-in [Recommended](src/packs/dsh-x-recommended/manifest.json) and [Desktop Workbench](src/packs/dsh-x-workbench/README.md) `.dspack` recipes can be packaged via `node scripts/make-pack.mjs`)
- Release notes: [`docs/releases`](docs/releases)
- Plugin desktop API (`/api/desktop`): [`docs/desktop-api.md`](docs/desktop-api.md)
- Android native app shell & build: [`mobile/README.md`](mobile/README.md)
- Self-hosted Cloudflare Tunnel Worker: [`docs/cloudflare-worker/README.md`](docs/cloudflare-worker/README.md)
- Security policy: [`SECURITY.md`](SECURITY.md)

## Community & Ecosystem

- **QQ Groups**: Main [993579665](https://qm.qq.com/q/7AD2g70HqS) · Plugins #2 [Join](https://qm.qq.com/q/hCjdOJOjSw)
- **Related Projects & Acknowledgments**: [deepseek-harness](https://github.com/deepseek-ai/deepseek-harness) (upstream engine) · [DSH-PackForge](https://github.com/DSH-PackForge/DSH-PackForge) (`.dspack` format) · [deepseek-harness-desktop](https://github.com/dsh-tauri/deepseek-harness-desktop) (Tauri desktop app) · [antigravity-mobile](https://github.com/GHSaiMo/antigravity-mobile) (tunnel architecture reference)

<details>
<summary>Companion Wallpaper Engine Project</summary>

Steam Workshop: [DSH-X · 大肥鱼桌面终端](https://steamcommunity.com/sharedfiles/filedetails/?id=3814706575) — interactive HD mascot, clock, audio spectrum, and animated themes. Sources live in [`wallpaper/`](wallpaper/); export with `node scripts/export-wallpaper.mjs`.

<p align="center">
  <img src="wallpaper/preview.jpg" alt="DSH-X Wallpaper" width="840" />
</p>

</details>

## License & Disclaimer

Original portions by yyh and contributions accepted under MITNC-1.0 are released under the [MITNC-1.0](LICENSE) source-available license (MIT + NO CLAUDE, excluding Anthropic, PBC; © 2026 yyh), provided "as is" without warranty of any kind. Prior external contributions without a CLA and prior releases remain under the original MIT License; third-party components and derived files retain their respective MIT / ISC / Apache-2.0 licenses as detailed in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

DSH-X is an independent community project and **not an official DeepSeek product**, with no affiliation, endorsement, or sponsorship from DeepSeek. "DeepSeek" and "DeepSeek Harness" are trademarks of their respective owners and are referenced solely to describe compatibility.
