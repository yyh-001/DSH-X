/**
 * `dshx` AI 自发现 Schema 单一事实源。
 * 裸跑 `dshx`、`dshx schema [group]` 与 `dshx <group> [cmd] --describe` 均直接输出此处定义的紧凑 JSON。
 */
import { CORE_VERSION } from '../app-version.js'
import { EXIT_CODES } from './errors.js'

const GLOBAL_FLAGS = [
  { flag: '--device <id|name|local>', description: 'Scope request to a remote WSL/SSH device via x-dsh-connection' },
  { flag: '--launch <id|name>', description: 'Scope request to a launch preset via x-dsh-launch-id' },
  { flag: '--home <path|name|key>', description: 'Scope request to a DSH_HOME directory via x-dsh-home' },
  { flag: '--url <http://127.0.0.1:port>', description: 'Explicit DSH-X manager URL (skips auto-discovery & auto-start)' },
  { flag: '--manager-port <n>', description: 'Explicit DSH-X manager port (alias --port on daemon/status/doctor/logs/api)' },
  { flag: '--token <launchToken>', description: 'Explicit Bearer token (defaults to APP_DIR/manager-token.json)' },
  { flag: '--timeout <ms>', description: 'Operation / daemon auto-start timeout in ms (default 15000)' },
  { flag: '--no-auto-start', description: 'Do not auto-spawn headless dsh-x-core if manager is stopped' },
  { flag: '--wait / --no-wait', description: 'Wait for start/restart/prepare readiness (default --wait)' },
  { flag: '--full', description: 'Return full untruncated payload where compact summaries are default' },
  { flag: '--pretty', description: 'Pretty-print JSON (default is compact single-line JSON)' },
  { flag: '--limit <n>', description: 'Limit list results (e.g. sessions)' },
  { flag: '--tail <n>', description: 'Tail last N lines (logs / launch log)' },
  { flag: '--describe', description: 'Describe a command group or subcommand without executing it' },
]

export const COMMAND_GROUPS = {
  schema: {
    summary: 'Self-discovery machine-readable CLI schema (also default on bare `dshx`)',
    commands: {
      schema: { args: '[group]', flags: [], description: 'Print full catalog or a specific group schema' },
    },
  },
  status: {
    summary: 'Single-call compact topology snapshot of the entire DSH-X control plane',
    commands: {
      status: { args: '', flags: ['--full'], description: 'Return daemon, versions, devices, instances, launches, running procs, mobile, alerts' },
    },
  },
  daemon: {
    summary: 'Manage the local DSH-X manager daemon (headless start/stop/status/wake)',
    commands: {
      status: { args: '', flags: [], description: 'Check if manager is running (never auto-starts)' },
      start: { args: '', flags: ['--port <n>', '--timeout <ms>'], description: 'Start DSH-X manager headlessly (DSH_NO_OPEN=1) if not running' },
      stop: { args: '', flags: [], description: 'Gracefully stop the running DSH-X manager daemon' },
      wake: { args: '', flags: [], description: 'Notify the running manager window/instance to wake' },
    },
  },
  launch: {
    summary: 'Manage launch presets (containers) and start/stop/restart DSH processes',
    commands: {
      list: { args: '', flags: [], description: 'List all launch presets with live running status' },
      get: { args: '<id|name>', flags: [], description: 'Get full preset config + live process state' },
      create: {
        args: '',
        flags: [
          '--name <n>', '--version <ver|auto>', '--profile <p>', '--instance <id|name>',
          '--home <path>', '--backend <local|wsl|ssh>', '--device <id|name>', '--remote-home <path>',
          '--workdir <path>', '--port <n>', '--channel <official|rc|alpha>',
          '--auto-launch', '--ensure-profile', '--copy-from-profile <p>', '--copy-from-home <path>',
        ],
        description: 'Create a new launch preset',
      },
      update: {
        args: '<id|name>',
        flags: ['--name', '--version', '--profile', '--instance', '--home', '--port', '--channel', '--auto-launch / --no-auto-launch'],
        description: 'Update an existing launch preset (merges unspecified fields)',
      },
      remove: { args: '<id|name>', flags: [], description: 'Remove a launch preset' },
      start: { args: '<id|name>', flags: ['--wait / --no-wait', '--port <n>'], description: 'Start a launch preset and wait until ready or failed' },
      stop: { args: '[id|name]', flags: ['--all'], description: 'Stop a running launch preset (or all with --all)' },
      restart: { args: '[id|name]', flags: ['--wait / --no-wait'], description: 'Restart a launch preset (or restart primary running instance)' },
      log: { args: '<id|name>', flags: ['--tail <n>', '--clear'], description: 'Read or clear launch log for a preset' },
    },
  },
  task: {
    summary: 'Dispatch tasks, poll/wait results, cancel runs, and inspect sessions on running local or remote (--device) DSH 0.3.x instances',
    commands: {
      sessions: {
        args: '[target]',
        flags: ['--device <id|name>', '--launch <id|name|appId>', '--limit <n>', '--only-live'],
        description: 'List sessions (and available agentPresets when supported) on a running local or remote DSH instance',
      },
      send: {
        args: '[target]',
        flags: [
          '--device <id|name>',
          '--launch <id|name|appId>',
          '--prompt <text>', '--prompt-file <path|->',
          '--session <id>', '--cwd <dir>', '--preset <id>',
          '--mode <queue|steer>',
          '--auto-start', '--wait', '--wait-ms <1..25000>', '--max-messages <n>',
        ],
        description: 'Send a prompt to a running local or remote (--device) DSH instance (async by default; --auto-start defaults to false)',
      },
      get: {
        args: '[target]',
        flags: ['--device <id|name>', '--launch <id|name|appId>', '--session <id>', '--after-seq <n>', '--wait-ms <0..25000>', '--max-messages <n>'],
        description: 'Poll or wait for a task session state and incremental assistant output (pauses on input_required)',
      },
      cancel: {
        args: '[target]',
        flags: ['--device <id|name>', '--launch <id|name|appId>', '--session <id>'],
        description: 'Cancel an active turn on a running local or remote DSH session',
      },
      events: {
        args: '[target]',
        flags: ['--launch <id|name|appId>', '--session <id>', '--before-seq <n>', '--through-seq <n>', '--max-messages <n>'],
        description: 'Read cold-safe event history pages for a session on a running local DSH instance',
      },
    },
  },
  instance: {
    summary: 'Manage instances (environments) and their plugins, MCP servers, and skills',
    commands: {
      list: { args: '', flags: [], description: 'List instances/environments (supports --device)' },
      get: { args: '<id|name>', flags: [], description: 'Inspect an instance (plugins, DSH version, history, applied profiles)' },
      create: { args: '', flags: ['--name <n>', '--dsh-version <v|auto>', '--channel <official|rc|alpha>', '--from <id|name>'], description: 'Create or duplicate an instance' },
      update: { args: '<id|name>', flags: ['--name <n>', '--dsh-version <v|auto>', '--channel <official|rc|alpha>'], description: 'Update instance name or DSH version/channel' },
      remove: { args: '<id|name>', flags: ['--remove-profile'], description: 'Delete an instance (optionally deleting its profile directory)' },
      export: { args: '<id|name>', flags: ['--out <path>', '--target <file|dir>', '--name <n>', '--include-skills'], description: 'Export an instance to a .dspack archive or directory' },
      import: { args: '', flags: ['--source <path|owner/repo>', '--builtin <name>', '--name <n>', '--include-skills'], description: 'Inspect and import an instance in one call' },
      'plugin list': { args: '', flags: ['--profile <p>'], description: 'List plugins in a profile (auto-scoped by --launch/--home/--device)' },
      'plugin add': { args: '<spec>', flags: ['--instance <id|name>', '--profile <p>'], description: 'Add a plugin to an instance or profile (auto-snapshots backup)' },
      'plugin remove': { args: '<name>', flags: ['--instance <id|name>', '--profile <p>'], description: 'Remove a plugin from an instance or profile (auto-snapshots backup)' },
      'plugin toggle': { args: '<name>', flags: ['--enable / --disable', '--instance <id|name>', '--profile <p>'], description: 'Enable or disable a plugin (auto-snapshots backup)' },
      'plugin update': { args: '[name]', flags: ['--all', '--version <v>', '--instance <id|name>', '--profile <p>'], description: 'Upgrade one or all plugins' },
      'plugin updates': { args: '', flags: ['--instance <id|name>', '--profile <p>', '--refresh'], description: 'Check plugin updates' },
      'plugin check-compat': { args: '', flags: ['--version <v>', '--profile <p>'], description: 'Check plugin compatibility against a target DSH version' },
      'mcp list': { args: '', flags: ['--profile <p>'], description: 'List configured MCP servers' },
      'mcp save': {
        args: '',
        flags: ['--name <n>', '--transport <stdio|streamable-http>', '--command <cmd>', '--command-line <line>', '--arg <v>', '--url <u>', '--env <K=V>', '--header <K=V>', '--cwd <dir>', '--profile <p>', '--json <obj>'],
        description: 'Create or update an MCP server (auto-snapshots backup)',
      },
      'mcp toggle': { args: '<serverName>', flags: ['--enable / --disable', '--id <id>', '--profile <p>'], description: 'Enable or disable an MCP server' },
      'mcp remove': { args: '<serverName>', flags: ['--id <id>', '--profile <p>'], description: 'Remove an MCP server' },
      'mcp probe': { args: '[serverName...]', flags: ['--timeout-ms <ms>', '--profile <p>'], description: 'Actively probe MCP servers (spawns stdio / connects HTTP)' },
      'skill list': { args: '', flags: ['--profile <p>'], description: 'List skills across DSH/profile/agents roots' },
      'skill detail': { args: '<relPath>', flags: ['--root <dsh|profile|agents>', '--profile <p>'], description: 'Read a skill SKILL.md detail' },
      'skill create': { args: '', flags: ['--name <kebab>', '--description <d>', '--content <md>', '--file <path>', '--root <r>', '--profile <p>'], description: 'Create a new skill' },
      'skill toggle': { args: '<relPath>', flags: ['--enable / --disable', '--root <r>', '--profile <p>'], description: 'Enable or disable a skill' },
      'skill install': { args: '', flags: ['--source <owner/repo|url>', '--skill-id <id>', '--ref <ref>', '--root <r>', '--profile <p>'], description: 'Install a skill from GitHub/market source' },
      'skill delete': { args: '<relPath>', flags: ['--root <r>', '--profile <p>'], description: 'Delete a skill' },
      'skill local': { args: '', flags: ['--enable / --disable', '--profile <p>'], description: 'Toggle local skill discovery override on profile' },
    },
  },
  data: {
    summary: 'Manage DSH_HOME data directories, sessions, archives, and workspaces',
    commands: {
      homes: { args: '', flags: [], description: 'List local and remote registered DSH_HOME data directories' },
      'home-add': { args: '<path>', flags: ['--name <n>', '--device <id|name>'], description: 'Register a local or remote DSH_HOME directory' },
      'home-remove': { args: '<home|name|key>', flags: [], description: 'Unregister a DSH_HOME directory (does not delete files)' },
      'home-rename': { args: '<home|name|key>', flags: ['--name <n>'], description: 'Set display name for a DSH_HOME directory' },
      stats: { args: '[home|name|key]', flags: [], description: 'Analyze storage/session stats for a DSH_HOME directory' },
      sessions: { args: '', flags: ['--home <h>', '--archived', '--active', '--blank', '--orphan', '--search <q>', '--limit <n>'], description: 'List and filter sessions across local or specified remote home' },
      archive: { args: '<sessionId...>', flags: ['--home <h>'], description: 'Archive one or more sessions offline' },
      unarchive: { args: '<sessionId...>', flags: ['--home <h>'], description: 'Unarchive one or more sessions offline' },
      pin: { args: '<sessionId...>', flags: ['--home <h>'], description: 'Pin one or more sessions' },
      unpin: { args: '<sessionId...>', flags: ['--home <h>'], description: 'Unpin one or more sessions' },
      'delete-preview': { args: '<sessionId...>', flags: ['--home <h>', '--include-children', '--require-archived'], description: 'Preview impact and freed bytes before deleting sessions' },
      delete: { args: '<sessionId...>', flags: ['--home <h>', '--include-children', '--require-archived'], description: 'Permanently delete sessions' },
      workspaces: { args: '', flags: ['--home <h>'], description: 'List workspaces across data homes' },
      'workspace-remove': { args: '<workspaceId>', flags: ['--home <h>', '--delete-data'], description: 'Remove a workspace from sidebar (optionally deleting its session data)' },
    },
  },
  version: {
    summary: 'Manage installed DSH versions (supports --device)',
    commands: {
      list: { args: '', flags: [], description: 'List installed DSH versions and channel plans' },
      check: { args: '', flags: ['--refresh'], description: 'Check remote DSH versions and available updates' },
      install: { args: '<version>', flags: [], description: 'Install a specific DSH version' },
      uninstall: { args: '<version>', flags: [], description: 'Uninstall a managed DSH version' },
      sizes: { args: '', flags: [], description: 'Calculate disk usage per installed DSH version' },
      optimize: { args: '<version>', flags: [], description: 'Deduplicate/optimize node_modules for an installed version' },
    },
  },
  remote: {
    summary: 'Manage WSL / SSH remote devices, remote core prepare, and cross-device mirroring',
    commands: {
      list: { args: '', flags: [], description: 'List saved WSL/SSH connections and last test status' },
      overview: { args: '', flags: ['--no-probe'], description: 'Zero-blocking overview of all remote devices' },
      test: { args: '<id|name>', flags: [], description: 'Test SSH/WSL connectivity for a saved connection' },
      add: {
        args: '',
        flags: ['--kind <wsl|ssh>', '--name <n>', '--wsl-distro <d>', '--wsl-user <u>', '--host <h>', '--port <p>', '--username <u>', '--auth-type <key|password|agent|ssh-config>', '--private-key <path>', '--ssh-alias <a>', '--password <pw>', '--passphrase <pp>'],
        description: 'Add a WSL or SSH remote device connection',
      },
      remove: { args: '<id|name>', flags: [], description: 'Remove a saved remote device connection' },
      prepare: { args: '<id|name>', flags: ['--wait / --no-wait'], description: 'Prepare remote device (connect, deploy/handshake dsh-x-core)' },
      'prepare-confirm': { args: '<id|name>', flags: [], description: 'Confirm awaiting remote dsh-x-core installation' },
      'prepare-cancel': { args: '<id|name>', flags: [], description: 'Cancel an active remote prepare session' },
      inspect: { args: '<id|name>', flags: ['--home <remotePath>'], description: 'Inspect installed DSH versions and profiles on remote device' },
      control: { args: '<id|name>', flags: ['--action <disconnect|stop|restart>'], description: 'Disconnect, stop, or restart remote dsh-x-core' },
      push: { args: '', flags: ['--device <id|name>', '--instance <id|name>', '--name <n>', '--include-skills'], description: 'Push a local instance mirror (.dspack) to a remote device' },
      pull: { args: '', flags: ['--device <id|name>', '--instance <remoteEnvId|name>', '--name <n>', '--include-skills'], description: 'Pull a remote instance mirror (.dspack) to local' },
    },
  },
  mobile: {
    summary: 'Manage mobile PWA remote-access gateway, pairing, authorized devices, and Cloudflare tunnel',
    commands: {
      status: { args: '', flags: [], description: 'Get mobile gateway, LAN, pairing, and tunnel status' },
      enable: { args: '', flags: ['--port <n>', '--lan / --no-lan', '--lan-host <ip>'], description: 'Enable and start the mobile remote-access gateway' },
      disable: { args: '', flags: [], description: 'Stop and disable the mobile remote-access gateway' },
      config: { args: '', flags: ['--json <obj>', '--port <n>', '--lan / --no-lan', '--lan-host <ip>', '--tunnel-enabled / --no-tunnel-enabled', '--tunnel-mode <quick|named|worker>', '--public-url <u>'], description: 'Apply mobile/tunnel configuration patch' },
      pair: { args: '', flags: ['--full'], description: 'Generate a one-time mobile pairing session (code + URLs)' },
      devices: { args: '', flags: [], description: 'List authorized mobile devices' },
      'rename-device': { args: '<deviceId>', flags: ['--name <n>'], description: 'Rename an authorized mobile device' },
      revoke: { args: '[deviceId]', flags: ['--all'], description: 'Revoke one mobile device or all with --all' },
      'tunnel-start': { args: '', flags: [], description: 'Start the Cloudflare public tunnel' },
      'tunnel-stop': { args: '', flags: [], description: 'Stop the Cloudflare public tunnel' },
      'tunnel-probe': { args: '', flags: [], description: 'Probe Cloudflare edge reachability' },
    },
  },
  doctor: {
    summary: 'Run online/offline health checks across daemon, files, instances, plugins, and logs',
    commands: {
      doctor: { args: '', flags: ['--offline', '--net'], description: 'Diagnose environment health and return structured checks + verdict' },
    },
  },
  repair: {
    summary: 'Preview, execute, and roll back structured diagnostic repair actions',
    commands: {
      preview: { args: '', flags: ['--binding <json>'], description: 'Preview diagnostic repair actions for current failure or binding' },
      execute: { args: '', flags: ['--id <repairId>', '--action <actionId>'], description: 'Execute a previewed diagnostic repair action' },
      rollback: { args: '', flags: ['--id <repairId>'], description: 'Roll back a previously executed diagnostic repair' },
    },
  },
  backup: {
    summary: 'Manage profile config snapshots and rollbacks (supports --home/--device)',
    commands: {
      list: { args: '', flags: ['--profile <p>'], description: 'List profile config backups' },
      snapshot: { args: '', flags: ['--profile <p>', '--force'], description: 'Create a profile config snapshot' },
      restore: { args: '<backupId>', flags: ['--profile <p>'], description: 'Restore a profile backup and reinstall dependencies' },
      delete: { args: '<backupId>', flags: ['--profile <p>'], description: 'Delete a profile backup' },
    },
  },
  logs: {
    summary: 'Read redacted DSH-X manager logs',
    commands: {
      logs: { args: '', flags: ['--tail <n>', '--search <text>', '--offline'], description: 'Export and filter manager logs' },
    },
  },
  settings: {
    summary: 'Read and update DSH-X manager settings',
    commands: {
      get: { args: '[key]', flags: [], description: 'Read all settings or a single setting key' },
      set: { args: '[key] [value]', flags: ['--json <obj>'], description: 'Update one setting key or apply a JSON settings patch' },
    },
  },
  api: {
    summary: 'Universal escape hatch to any DSH-X HTTP /api/* endpoint with auth & scoping',
    commands: {
      api: { args: '<GET|POST|PATCH|DELETE> <path>', flags: ['--body <json>', '--query <k=v>'], description: 'Call any /api/* route directly with Bearer auth and scope headers' },
    },
  },
}

export function buildSchemaPayload(group = '', sub = '') {
  const base = {
    tool: 'dshx',
    schemaVersion: 1,
    coreVersion: CORE_VERSION,
    outputContract: 'Always single-line JSON on stdout: { ok: true, data, meta } or { ok: false, code, message, hint?, candidates?, suggestedCommands?, meta }.',
    mentalModel: {
      formula: 'launch (container) = instance (environment: DSH version + plugins/MCP/skills) × data (DSH_HOME: sessions/workspaces) × device (local | wsl | ssh)',
      scoping: {
        '--device': 'x-dsh-connection',
        '--launch': 'x-dsh-launch-id',
        '--home': 'x-dsh-home',
      },
      autoStart: 'Operational commands auto-spawn headless dsh-x-core (DSH_NO_OPEN=1) when stopped unless --no-auto-start is passed.',
    },
    exitCodes: EXIT_CODES,
    globalFlags: GLOBAL_FLAGS,
    quickstart: [
      'dshx status',
      'dshx launch list',
      'dshx launch start <id|name>',
      'dshx task send --launch <id|name|appId> --prompt "..."',
      'dshx instance list',
      'dshx data sessions --limit 20',
      'dshx api GET /api/state',
    ],
  }

  if (group) {
    const entry = COMMAND_GROUPS[group]
    if (!entry) return null
    if (sub) {
      const matched = Object.entries(entry.commands).filter(([key]) => key === sub || key.startsWith(`${sub} `))
      if (!matched.length) return null
      return {
        tool: 'dshx',
        schemaVersion: 1,
        group,
        summary: entry.summary,
        commands: Object.fromEntries(matched),
        globalFlags: GLOBAL_FLAGS,
      }
    }
    return {
      tool: 'dshx',
      schemaVersion: 1,
      group,
      summary: entry.summary,
      commands: entry.commands,
      globalFlags: GLOBAL_FLAGS,
    }
  }

  return {
    ...base,
    groups: Object.fromEntries(
      Object.entries(COMMAND_GROUPS).map(([name, info]) => [
        name,
        { summary: info.summary, commands: Object.keys(info.commands) },
      ]),
    ),
  }
}
