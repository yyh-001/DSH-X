---
name: dshx-cli
description: 使用 DSH-X 内置的 AI 原生 JSON 控制面 CLI（`dshx`）直接管理启动项、多实例、插件、MCP、技能、数据目录与会话、DSH 版本、WSL/SSH 远程设备、移动端远程访问网关以及诊断修复。当用户要求启停 DSH、配置插件/MCP/技能、清理或归档会话、管理远程主机或操作 DSH-X 任意功能时使用。
whenToUse: 需要通过命令行以结构化 JSON 操作或查询 DSH-X（启动器/守护进程、启动项、实例、插件、MCP、技能、会话数据、远程设备、移动端访问、备份回滚、日志与诊断）时。
---

# `dshx` — DSH-X AI-Native Control Plane CLI

`dshx` 是专为 AI 代理设计的 DSH-X 全功能命令行控制面。

- **永远输出单行紧凑 JSON** 到 stdout（零 ANSI 转义符、零交互提问、零表格）：
  - 成功：`{"ok":true,"data":...,"meta":{"command":"...","elapsedMs":12,"managerUrl":"...","device":"local","autoStarted":false}}`
  - 失败：`{"ok":false,"code":"...","message":"...","hint":"...","candidates":[...],"suggestedCommands":[...],"meta":{...}}`
- **开箱即用**：所有由 DSH-X 启动的 `dsh` 子进程都已自动将 `dshx` 注入 `PATH`（并带 `DSH_X_MANAGER_URL` / `DSH_X_CLI`）；全局安装 `dsh-x-core` 或启用「添加到系统 PATH」后同样可直接执行 `dshx`。
- **无头自动拉起**：管理进程未运行时，操作类命令会自动以 `DSH_NO_OPEN=1` 无头后台拉起 `dsh-x-core` 并等待就绪（传 `--no-auto-start` 可禁止；`schema`、`daemon status`、`doctor --offline` 永不自动拉起）。

## 心智模型（先理解再动手）

DSH-X 管理的对象由三个正交维度拼成：

```text
launch（启动项/容器）= instance（实例：DSH 版本 + 插件 + MCP + 技能）
                     × data（用户目录 DSH_HOME：会话 + 工作区 + 存储）
                     × device（运行设备：local | wsl | ssh）
```

**严禁直接手改 `~/.dsh/profiles/*/package.json`、`cordis.patch.yml` 或 `settings.json`！**
这些文件由 DSH-X 写队列、版本双写和防冲突锁保护；所有读写一律走 `dshx`。

## 黄金工作流（2 步零猜测）

1. **先读全局快照**（1 次调用拿到完整拓扑）：
   ```bash
   dshx status
   ```
2. **不确定子命令或参数时，查询机器可读 Schema**（不要猜参数名）：
   ```bash
   dshx schema                  # 总目录
   dshx schema launch           # 某个命令组的全部子命令与标志
   dshx instance plugin --describe
   ```

## 语义化退出码

| 退出码 | 含义 | 处理方式 |
|---|---|---|
| `0` | 成功 | 直接解析 `data` |
| `2` | 参数/校验错误 | 查 `dshx schema <group>` 修正参数 |
| `3` | 守护进程不可达或拉起超时 | 运行 `dshx doctor --offline` 或 `dshx logs --offline --tail 80` |
| `4` | 目标不存在或名称歧义 | 从错误响应的 `candidates` 选精确 `id` 重试 |
| `5` | 操作/启动失败或状态冲突 | 查 `details.failure` / `details.logTail`，或跑 `dshx doctor` |
| `6` | 远端设备/网络异常 | 跑 `dshx remote test <device>` 或 `dshx remote prepare <device>` |

## 常用高频命令速查

### 守护进程与总览
```bash
dshx status
dshx daemon status
dshx daemon start
dshx daemon stop
```

### 启动项（容器）启停与日志
所有目标均支持传 `id` 或 `name`（歧义时返回 `candidates`）：
```bash
dshx launch list
dshx launch create --name dev --version auto --profile web --ensure-profile
dshx launch start dev                  # 默认 --wait 直到就绪并返回 url
dshx launch stop dev
dshx launch restart dev
dshx launch log dev --tail 80
```

### 实例、插件、MCP 与技能
风险写操作（profile 插件 / MCP 修改）会自动静默拍一份配置快照，并在 JSON 中返回 `backup.rollbackCommand`：
```bash
dshx instance list
dshx instance create --name research --dsh-version auto
dshx instance plugin list --profile web
dshx instance plugin add <pkg-or-github> --profile web
dshx instance plugin toggle <name> --disable --profile web
dshx instance mcp list --profile web
dshx instance mcp save --name github --command npx --arg -y --arg @modelcontextprotocol/server-github --env GITHUB_TOKEN=...
dshx instance mcp probe github
dshx instance skill list --profile web
dshx instance skill toggle my-skill/SKILL.md --enable --profile web
```

### 数据目录、会话归档与清理
```bash
dshx data homes
dshx data stats
dshx data sessions --active --limit 30
dshx data archive <sessionId>
dshx data delete-preview <sessionId> --include-children
dshx data delete <sessionId> --include-children
```

### 跨设备（WSL / SSH）与镜像同步
通过全局 `--device <id|name>` 可将 `instance` / `version` / `backup` / `api` 无损作用域化到远端设备：
```bash
dshx remote overview
dshx remote test <device>
dshx remote prepare <device>
dshx instance list --device <device>
dshx remote push --device <device> --instance <localEnv>
dshx remote pull --device <device> --instance <remoteEnv>
```

### 移动端网关与隧道
```bash
dshx mobile status
dshx mobile enable --lan
dshx mobile config --lan-host 192.168.1.10   # 多网卡时钉住手机能连的那张；传空串恢复自动选择
dshx mobile pair                       # 返回一次性配对码与配对链接
dshx mobile devices
dshx mobile tunnel-start
```

### 诊断、回滚、日志、设置与通用 API 逃生舱
```bash
dshx doctor                            # 在线综合诊断（离线加 --offline，测网加 --net）
dshx backup list --profile web
dshx backup restore <backupId> --profile web
dshx logs --tail 100 --search error
dshx settings get
dshx settings set downloadSource mirror
dshx api GET /api/state                # 任意未封装的 /api/* 路由逃生舱（自动鉴权 + 作用域头）
```
