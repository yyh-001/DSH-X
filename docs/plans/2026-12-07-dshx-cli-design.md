# `dshx` AI-Native CLI Design Specification

Date: 2026-12-07  
Target Repository: `dsh-dist` (`dsh-x` / `dsh-x-core`)

## 1. Goals & Positioning

`dshx` is a **pure AI-agent control plane CLI** for DSH-X (DeepSeek Harness launcher/manager). It is designed strictly for programmatic consumption by AI agents rather than human terminal display:

1. **Always compact JSON on stdout**: Every command—success or error—prints a single-line JSON envelope to stdout with zero ANSI escape sequences, zero ASCII tables, zero spinners, and zero interactive prompts (`--pretty` available for debugging).
2. **Self-discoverable in one call**: Bare `dshx` or `dshx schema [group]` returns the authoritative machine-readable command catalog, mental model, global flags, and exit code table. `dshx status` returns the entire runtime topology in a single call.
3. **Headless daemon auto-start**: When DSH-X manager is not running, operational commands automatically spawn `dsh-x-core` headlessly (`DSH_NO_OPEN=1`, detached) and wait until `/api/ping` and `manager-token.json` are ready (`--no-auto-start` disables auto-spawn; `schema`, `daemon status`, and `doctor --offline` never auto-start).
4. **Out-of-the-box availability inside DSH**: `dshx` ships with zero new npm dependencies (pure Node >= 22.18 built-ins), is exposed as `bin.dshx` in both root `package.json` and `dsh-x-core`, and is automatically written as `dshx` / `dshx.cmd` shims (handling `ELECTRON_RUN_AS_NODE=1`) into both `<DATA>/.bin` (already on every launched `dsh` child process `PATH`) and `<APP_DIR>/bin` (system PATH bin dir), alongside `skills/dshx-cli/SKILL.md`.
5. **Full automation with silent rollback safety**: Write and delete operations execute directly without `--yes` confirmation prompts. Before risky profile/plugin/MCP mutations, `dshx` silently attempts a `profile-backups` snapshot and includes `backup: { id, rollbackCommand }` in the response when available. Secrets and credentials are deeply redacted from CLI output.

## 2. Mental Model Exposed to AI

DSH-X manages containers composed from three orthogonal dimensions:

```text
launch (container) = instance (environment: DSH version + plugins + MCP + skills)
                   × data     (DSH_HOME: sessions + workspaces + storages)
                   × device   (local | wsl | ssh via x-dsh-connection)
```

Global scope flags map directly onto DSH-X's existing HTTP scoping headers:

- `--device <id|name|local>` -> `x-dsh-connection: <connectionId>` (for connection-proxyable routes)
- `--launch <id|name>` -> `x-dsh-launch-id: <launchId>`
- `--home <path|name|key>` -> `x-dsh-home: encodeURIComponent(<home>)`

## 3. Output Envelope & Semantic Exit Codes

### Success Envelope

```json
{
  "ok": true,
  "data": {},
  "meta": {
    "command": "status",
    "elapsedMs": 14,
    "managerUrl": "http://127.0.0.1:3780",
    "device": "local",
    "autoStarted": false
  }
}
```

### Error Envelope

```json
{
  "ok": false,
  "code": "AMBIGUOUS_TARGET",
  "message": "Multiple launches match \"dev\"",
  "hint": "Pass the exact launch id or name.",
  "candidates": [
    { "id": "a1b2c3d4e5f60708", "name": "dev-local" },
    { "id": "1122334455667788", "name": "dev-wsl" }
  ],
  "suggestedCommands": [
    "dshx launch start a1b2c3d4e5f60708"
  ],
  "meta": {
    "command": "launch start",
    "elapsedMs": 9
  }
}
```

### Exit Codes

| Code | Meaning | Typical Error Codes |
|---|---|---|
| `0` | Success | — |
| `2` | Usage / argument / validation error | `USAGE_ERROR`, `INVALID_ARGUMENT`, `BAD_REQUEST` |
| `3` | Manager daemon unreachable or auto-start failed | `DAEMON_UNREACHABLE`, `DAEMON_START_TIMEOUT` |
| `4` | Target not found or ambiguous | `NOT_FOUND`, `AMBIGUOUS_TARGET` |
| `5` | Operation / runtime / conflict failure | `OPERATION_FAILED`, `LAUNCH_FAILED`, `CONFLICT`, `UNAUTHORIZED` |
| `6` | Remote device / network / upstream failure | `REMOTE_ERROR`, `NETWORK_ERROR` |

## 4. Core Architecture & Module Layout

All CLI modules live inside `src/` so `scripts/pack-common.mjs` flattens `src/cli.js` -> `cli.js` and `src/cli/**` -> `cli/**` identically in dev and packaged builds:

- `src/manager-auth.js`: Extend `ManagerAuth.isAuthenticated(req)` to accept `Authorization: Bearer <launchToken>` via timing-safe `sameSecret()`, matching `src/device-auth.js`.
- `src/services/runtime-env.js`: Add `writeDshxShims(options)` to generate `dshx.cmd` + `dshx` (`0o755`) pointing at `join(root, 'cli.js')` using `runtimeNode` + `ELECTRON_RUN_AS_NODE=1`, invoke it alongside `writeDshShims()`, and expose `DSH_X_CLI` in `dshEnv()`.
- `src/server.js`: Call `writeDshxShims()` for `<DATA>/.bin` on startup and `<APP_DIR>/bin` when `SYSTEM_PATH` is enabled so `dshx` is immediately usable even before any DSH version is installed.
- `src/cli.js`: Executable entry (`#!/usr/bin/env node`), pure-Node flag parser, command dispatcher, fatal error guard guaranteeing valid JSON output.
- `src/cli/errors.js`: `CliError`, exit code mapping, structured error payload builder.
- `src/cli/redact.js`: Deep secret redaction (tokens, passwords, S3/WebDAV/SSH secrets, Bearer/Cookie headers, log query tokens).
- `src/cli/client.js`: Manager URL/token discovery, headless daemon spawning (`DSH_NO_OPEN=1`), Bearer-authenticated HTTP client, scoped header injection, readiness polling (`waitForLaunchReady`).
- `src/cli/resolvers.js`: Dual-key (`id` or name) resolvers for launches, instances (environments), remote devices, and data homes with structured `NOT_FOUND` / `AMBIGUOUS_TARGET` candidate lists.
- `src/cli/schema.js`: Single source of truth for the command catalog (`dshx` / `dshx schema` / `--describe`).
- `src/cli/commands/`:
  - `status.js`: `status`, `daemon`
  - `launch.js`: `launch` lifecycle + log inspection
  - `instance.js`: `instance`, `instance plugin`, `instance mcp`, `instance skill`
  - `data.js`: `data` homes, stats, sessions, batch archive/pin/delete, workspaces
  - `version.js`: `version` list/check/install/uninstall/sizes
  - `remote.js`: `remote` devices, test, prepare, inspect, control, push/pull
  - `mobile.js`: `mobile` remote-access gateway, pairing, devices, Cloudflare tunnel
  - `ops.js`: `doctor`, `repair`, `backup`, `logs`, `settings`, `api` escape hatch

## 5. Command Surface Summary

| Group | Subcommands |
|---|---|
| `schema` | `[group]` (default on bare `dshx`; also `<group> [cmd] --describe`) |
| `status` | Compact topology snapshot (daemon, versions, devices, instances, launches, running procs, recent failure/health) |
| `daemon` | `status`, `start`, `stop`, `wake` |
| `launch` | `list`, `get`, `create`, `update`, `remove`, `start`, `stop`, `restart`, `log` |
| `instance` | `list`, `get`, `create`, `update`, `remove`, `export`, `import`, `plugin <list\|add\|remove\|toggle\|update\|updates\|check-compat>`, `mcp <list\|save\|toggle\|remove\|probe>`, `skill <list\|detail\|create\|toggle\|install\|delete\|local>` |
| `data` | `homes`, `home-add`, `home-remove`, `home-rename`, `stats`, `sessions`, `archive`, `unarchive`, `pin`, `unpin`, `delete-preview`, `delete`, `workspaces`, `workspace-remove` |
| `version` | `list`, `check`, `install`, `uninstall`, `sizes` |
| `remote` | `list`, `overview`, `test`, `add`, `remove`, `prepare`, `prepare-confirm`, `prepare-cancel`, `inspect`, `control`, `push`, `pull` |
| `mobile` | `status`, `enable`, `disable`, `config`, `pair`, `devices`, `rename-device`, `revoke`, `tunnel-start`, `tunnel-stop`, `tunnel-probe` |
| `doctor` | Combined online/offline health diagnostic report (wraps live state + `dsh-x-selfcheck` logic / checks) |
| `repair` | `preview`, `execute`, `rollback` |
| `backup` | `list`, `snapshot`, `restore`, `delete` |
| `logs` | Manager log export with `--tail <n>` and `--search <text>` |
| `settings` | `get`, `set` |
| `api` | `<GET\|POST\|PATCH\|DELETE> <path> [--body '<json>'] [--query 'k=v']` universal escape hatch |

## 6. Verification Plan

Add `test/cli.test.mjs` validating:
1. `ManagerAuth` Bearer token authentication (valid token passes, wrong/empty token fails, cookie auth unchanged).
2. `dshx` bare and `dshx schema` compact single-line JSON contract (0 ANSI, valid schema).
3. Headless auto-start (`DSH_NO_OPEN=1`) against an isolated temp `APP_DIR` + `--no-auto-start` exit code `3`.
4. End-to-end command coverage (`status`, `daemon`, `launch`, `instance`, `instance plugin/mcp/skill`, `data`, `remote`, `mobile`, `backup`, `settings`, `logs`, `doctor`, `api`) with dual-key name resolution, `AMBIGUOUS_TARGET` candidates, and semantic exit codes (`0/2/3/4/5`).
5. Deep secret redaction on sensitive fields and log tokens.
6. `writeDshxShims()` and `dshEnv()` verifying `dshx` / `dshx.cmd` generation (including `ELECTRON_RUN_AS_NODE=1`) and execution from `PATH`.
7. Full `npm test` regression pass including `test/pack-completeness.test.mjs` and `test/exports-surface.test.mjs`.
