# 多端互通（同一用户下的设备联邦）

> 状态：P1 已实现（身份、用户码、UDP 发现、HMAC 验签、设备列表、手动地址）；
> P2 已实现：`/_dshx/fed/proxy/*` 代理对端 core 的 `/api/*`，首页启动项列表出现远端行，
> 支持启动/停止/重启/查看日志/打开远端实例页（一次性 open-ticket；编辑/删除不在本机做）。
> P3（隧道链路 UX、实例页设备分组、CLI）待做。
> 目标：同一用户的几台电脑各自跑 DSH-X，任意一台都能像管理本机启动项一样看到、启停、打开另一台的
> 启动项与实例；不依赖 SSH，不依赖中心服务器。

## 1. 背景

现状有两条“远端”路线，各有缺口：

| 路线 | 现在能做什么 | 缺口 |
|---|---|---|
| 远程访问链接（局域网 / Cloudflare 隧道 + 设备配对） | 另一台电脑用浏览器打开 `/_dshx/app/`，拿到完整管理页（启动项、实例、插件、版本、日志） | 是“另一个网页”，本机首页列表里看不到；每台主机单独配对，换地址要重扫 |
| SSH / WSL 远端 core | 远端启动项出现在本机，可启停、看日志、开页面 | Windows 要装 OpenSSH 服务、配密钥、过防火墙，日常用太麻烦 |

多端互通补的是第三条：**同一用户身份 + 自动互信 + 本机聚合**。传输直接复用已有的远程访问网关，
不新开端口、不新起服务；Windows ↔ Windows 不需要任何额外安装。

非目标（本设计不做）：

- 不引入账号体系或中心服务器（要“任意网络免隧道”再另议中转方案）。
- 不做“会话内容实时镜像”：会话跟着实例走，打开对端实例页即继续（数据同步用现有 `dsh-x-sync`）。
- 不替代手机扫码配对；两套鉴权并存，互不影响。

## 2. 术语

- **本机**：当前管理页所在的 DSH-X。
- **对端 / 设备**：同一用户、已互信的另一台 DSH-X。
- **用户密钥**：同一用户所有设备共享的 32 字节秘密，身份的唯一凭据。
- **用户码**：用户密钥的可传输编码，只在设备之间线下传递（复制 / 二维码），不经过网络。
- **fed**：设备间控制面的命名空间（`/_dshx/fed/*`）。

## 3. 身份与凭据

落盘在 `<APP_DIR>/federation.json`（0600，原子写）：

```json
{
  "schema": 1,
  "enabled": true,
  "userId": "5c1f…（16 字节 hex）",
  "deviceId": "fdev_ab12cd34ef56",
  "deviceName": "书房的台式机",
  "secret": "v1:…",
  "createdAt": "2026-12-15T08:00:00.000Z",
  "rotatedAt": "",
  "revoked": [{ "deviceId": "fdev_…", "at": "…" }],
  "peers": [{
    "deviceId": "fdev_…",
    "name": "公司笔记本",
    "version": "0.3.1",
    "urls": { "lan": "http://192.168.1.23:41234", "custom": "", "tunnel": "https://xxx.trycloudflare.com" },
    "lastSeenAt": "…"
  }]
}
```

- `secret` 只存密文：复用 `src/secret-store.js`（Windows DPAPI CurrentUser；其他平台 0600 本地密钥 + AES-GCM）。
- `deviceId` 独立于 `device-auth.js` 的 `dev_*`（那是“谁被这台主机授权”，这里是“这台机器是谁”）。
- 读盘时坏字段按段丢弃并回落默认（和 `settings.js` 的 `safe*` 风格一致），不能因为一条坏设备记录打不开启动器。
- 用户码 = `dshx-fx-` + base32(userId ‖ secret)，一次性展示、可复制/二维码；**不落日志、不进 `/api/state`**。

## 4. 加入：一次，不是每对一次

1. A 机：设置 → 远程 → 多端互通 → 开启 → 显示用户码（二维码 + 复制）。
2. B 机：同一入口粘贴用户码 → 写入同一 `userId` / `secret` → 互信成立。
3. 之后任何新设备只需再粘一次用户码；设备之间不再逐对配对。

为什么用户码走线下、不走网络：局域网是明文 HTTP，走网络传秘密等于在 Wi-Fi 上裸奔。线下传递后，
网络上只剩 HMAC 证明，不泄露秘密。二维码只编码用户码本身，扫完即用，不引入服务端会话。

撤销与轮换：

- 单设备撤销：本机 `revoked` 拉黑该 `deviceId`；对端请求直接 403。对端本地也应把它从设备表移除。
- 密钥轮换：生成新密钥 + `rotatedAt`，所有设备重新粘一次用户码；旧密钥立即失效（撤销列表不足以
  应对“密钥泄露”，必须能轮换）。

## 5. 发现

复用远程访问已有的 UDP 发现通道（`LAN_DISCOVERY_PORT = 41982`，magic `DSHX_DISCOVER_V1`），
新增两种包：

```jsonc
// 查询（每 30s，或在设备页手动刷新时）
{ "magic": "DSHX_DISCOVER_V1", "type": "fed-query", "nonce": "<hex16>" }

// 应答（只发公开元数据 + 同密钥证明）
{
  "magic": "DSHX_DISCOVER_V1", "type": "fed-reply", "nonce": "<原样回显>",
  "deviceId": "fdev_…", "name": "公司笔记本", "version": "0.3.1",
  "port": 41234, "lanUrl": "http://192.168.1.23:41234",
  "proof": "<hex HMAC-SHA256(secret, deviceId + '|' + nonce)>"
}
```

- 请求方用本机 secret 验 `proof`：验过才算同用户设备，否则忽略（不同用户的设备也能收到查询，
  但应答对它没有意义，且应答不含任何秘密）。
- 应答限速沿用现有 `LAN_DISCOVERY_RATE_*`，包体 ≤ 256 字节。
- 发现的 `lanUrl` 自动更新设备表（解决 DHCP 换 IP）；`lastSeenAt` 决定在线态。
- 手动兜底：隧道地址 / 自定义域名 / Tailscale 地址直接填 URL；局域网发现关掉时也能用。

## 6. 对端鉴权（HMAC）

`/_dshx/fed/*` 全部要求签名，不认 Cookie，也不认管理器 token：

```text
x-dshx-fed-device: fdev_ab12…
x-dshx-fed-ts:     1734261234567        // unix ms
x-dshx-fed-nonce:  9f1c2a…              // 16 字节 hex，一次性
x-dshx-fed-sig:    <hex>
```

签名串（换行分隔，body 取 SHA-256 hex；GET 时 body 哈希为空串）：

```text
POST
/_dshx/fed/start
1734261234567
9f1c2a…
fdev_ab12cd34ef56
<sha256(body) hex>
```

校验：

- `|now - ts| ≤ 120s`（容忍时钟漂移；超限提示“对端时间不准”）。
- nonce 按 `deviceId` 记 5 分钟 LRU，重复即拒；上限按设备数封顶。
- `revoked` 命中直接 403；`deviceId` 未知（不是本用户）直接 403，不区分“不存在”和“拒绝”。
- 定长比较；每 IP / 每设备限速（沿用现有 rate window 实践）。
- 只在 `/_dshx/fed/*` 生效；请求体不进日志。

## 7. 对端 API（网关新增）

在 `remote-access.js` 的 `handleControlRequest` 里，位于公开端点之后、Cookie 鉴权之前插入一个
`fed` 分支（和 `PAIR_COMPLETE_PATH` 同一层，但先验签）：

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/_dshx/fed/info` | `{ deviceId, name, version, capabilities, instances: n }` |
| GET | `/_dshx/fed/state` | `{ instances, launches, activeInstanceKey }`（复用现有 `sanitizePublic*`） |
| POST | `/_dshx/fed/start` | `{ launchId }` 或 `{ version, profile }` |
| POST | `/_dshx/fed/stop` | `{ key }` |
| POST | `/_dshx/fed/restart` | `{ key }` |
| GET | `/_dshx/fed/logs?key=&limit=` | 复用 `getLogs` |
| POST | `/_dshx/fed/open-ticket` | `{ key }` → `{ ticket, url, expiresAt }` |

另外提供 core 直通代理（P2 起）：

| 方法 | 路径 | 说明 |
|---|---|---|
| GET/POST | `/_dshx/fed/proxy/<core 路径>` | HMAC 验签后原样转给本机 core 的 `/api/*`，用 `Authorization: Bearer <launchToken>`、Host/Origin 改回 `127.0.0.1:<port>`，并标 `x-dshx-remote-app`。响应（含流式）直接回给对方 |

为什么加这条：启动项、实例、版本、插件、MCP、技能这些语义 core 已经实现，页面也在用；
在 fed 里再写一套 `state/start/stop/logs` 只会让两边漂移。代理过去只差一次 token 与头部改写，
P2 的页面可以直接复用 core 的字段和本机现有的接口封装。

白名单（`isAllowedCoreProxyPath`）：

```text
/api/state /api/start /api/stop /api/restart /api/launch
/api/launch-presets /api/launch-presets/remove /api/launch-log
前缀：/api/versions /api/plugins /api/mcp /api/skills
```

`/api/settings`、安装/卸载、自更新、打开本机文件这类先不开；后面要加得逐条评审。

`open-ticket`：60 秒、一次性、绑定 `deviceId + instanceKey`；兑换走 `/_dshx/fed/open?t=…`，
做法照抄现有 `SESSION_HANDOFF_REDEEM_PATH`（公开路径 + IP 限流 → 种 Cookie → 303 到干净地址），
兑换时复用 `bridgeUpstreamAuth` 桥接 dsh 认证，落一个**作用域受限**的设备记录（名字如
“联动标签页 · <本机名>”，24h 过期，可在设备列表里单独踢掉），再 303 到 `/_dshx/open/<key>/`。
本机内置标签页打开这个 `url` 即可，不需要用户再配对。

实现上用 `deviceStore.addDevice` 直接签发一张设备 Cookie，`deviceKey` 按「对端设备 + 实例」固定，
同一实例反复打开只保留一张有效 Cookie；一天前的联动设备会在下次兑换时清掉。票据是唯一凭据
（192 位随机、60 秒、一次有效），所以这个入口不需要 HMAC，也拿不到除目标实例以外的权限。

约束：对端网关必须先开“远程访问”（`remoteAccess.enabled`）。没开时 `fed` 端点 404，
本机侧显示“对端未开启远程访问”。

## 8. 本机聚合 API

新增 `src/federation.js`（身份、签名、发现、对端客户端、短缓存）+ `src/routes/federation.js`：

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/federation/identity` | 本机 deviceId / deviceName / 用户码（仅本机鉴权，页面展示用） |
| POST | `/api/federation/enable` / `disable` | 开总开关（disable 不删身份，只停发现与鉴权） |
| POST | `/api/federation/join` | `{ code }` 写入身份（已有身份时拒绝，先 leave） |
| POST | `/api/federation/rotate` | 轮换用户密钥 |
| GET | `/api/federation/state` | 聚合：本机 + 各对端 `instances/launches`、在线态、错误码 |
| POST | `/api/federation/devices/:id/refresh` | 立即探测（手动重连） |
| POST | `/api/federation/devices/:id/revoke` | 撤销本机对它的信任 |
| POST | `/api/federation/devices/:id/start` / `stop` / `restart` / `open` | 代理到对端 fed 端点 |
| GET | `/api/federation/devices/:id/logs?key=` | 代理日志 |

- `/api/federation/state` 用 5s 内存缓存合并多对端请求，页面 6s 轮询一次（和手机控制台同节奏），
  不让轮询风暴打到对端。
- 对端请求走 `netFetch`（`src/proxy.js`）：跟随系统代理、2.5s 超时、失败只标记该设备离线。
- 链路选择：`lan` → `custom` → `tunnel` 依次探测 `/_dshx/api/health`（公开、无需鉴权），
  第一个通的就用；全部失败按离线处理，不清空已知地址。

## 9. 界面

设置 → 远程 → 新增“多端互通”卡片：

- 总开关、本机设备名、用户码（显示 / 复制 / 二维码 / 轮换）。
- 已发现设备列表：名称、在线态、链路类型、版本、最后在线、重连、撤销。
- 说明文字：用户码等于全部权限，别截图外发；公网链路依赖隧道，隧道地址变了会自动更新（局域网内）。

首页与实例页：

- 启动项列表上方加设备切换：`本机` / `全部` / 单设备；远端分组行带设备角标。
- 远端行支持：启动、停止、重启、日志、打开；**编辑/删除不开放**（MVP 只读，跳对端控制台）。
- 实例页同样按设备分组，远端实例只给启停与打开。
- 打开：调 `POST /api/federation/devices/:id/open` → 拿 `url` → 内置标签页打开；拿不到 ticket
  时退化为系统浏览器打开对端控制台。

当前实现（P2）：远端行直接接在首页本机启动项后面，用虚线设备标签区分；启动/停止/重启
走 fed 的 `start/stop/restart`（复用对端的 tray 语义，auto 版本与实例作用域都在对端解析），
列表数据走 `GET /api/federation/overview`（对端 core `/api/state` 的只读快照，8 秒缓存）。
日志走 `GET /api/federation/devices/:id/logs`，弹出的只读对话框沿用实例日志的交互习惯；
「打开」先 POST `/api/federation/devices/:id/open` 拿票据，再用 `/api/open` 让外壳开内置标签页
（浏览器模式退化为新窗口）。设备切换与实例页分组还没做。

i18n 走现有 `i18n-en.js` 与页面 `data-i18n`；新字符串集中加，中文为源。

## 10. 隧道与多链路

用户已选“局域网 + 公网隧道”一起支持：

- 开关分两层：`enabled`（总）与 `allowTunnel`（是否允许走隧道链路）；默认允许，纯局域网用户可关。
- quick tunnel 的域名每次重启会变：局域网内靠 UDP 发现自动更新；只在公网时给“更新地址”
  （粘贴新链接）与提示，建议固定域名 / named tunnel。
- 所有对端调用都在本机 Node 侧发起，页面不直连对端 → 不触发浏览器混合内容限制（本机 http →
  对端 https 由服务端处理）。内置标签页对 `url` 是顶层导航，允许 http→https。
- 证书按 Node 默认校验；自签自定义域名给出明确错误，不静默跳过。
- 对端 `/_dshx/api/health` 只用于探测，不承担鉴权；带版本号判断是否支持 fed。

## 11. 安全模型

| 威胁 | 处理 |
|---|---|
| 局域网嗅探 | 签名只证明身份，不加密内容；文档明确“同 Wi-Fi 视为可信网络”，可选只走隧道 |
| 用户码泄露 | 轮换密钥；单设备撤销只能挡住已知设备，挡不住密钥本身 |
| 重放 | ts + nonce + 5 分钟窗口 |
| 伪造设备名/地址 | 设备名只做展示；地址来自签名应答或用户手动填写 |
| 恶意对端 | 互信即等同本机权限（能启停、能调 AI）；只加可信设备，默认关闭 |
| 请求风暴 | 本机聚合缓存 + 对端限速 + 超时降级 |
| 日志泄露 | 用户码、签名、body 一律不进日志；错误信息脱敏 |

默认关闭；开启后只监听既有网关端口，不新开监听。

## 12. 兼容与降级

- `/_dshx/api/health` 增加 `capabilities: { federation: 1 }`（公开信息，不含用户身份）。
- 老版本对端没有 fed：设备列表显示“需升级 DSH-X”，不影响本机功能。
- 老版本设置文件读到 `federation.json` 不认识也没关系（独立文件，不进 `settings.json`）。
- 本机页面老版本：新增 JS 模块按需加载，旧页面不请求 `/api/federation/*` 即可。

## 13. 分期

| 期 | 内容 | 验收 |
|---|---|---|
| P1 | 身份、用户码加入、UDP 发现、HMAC 验签、`/api/federation/identity` / `state`（空实现） | 两台机器加入后互相出现在设备列表，撤销立即失效 |
| P2 | 对端 fed 状态/启停/日志接口、本机代理、首页与实例页设备分组、open-ticket | 远端启动项可启停、看日志、一键打开页面 |
| P3 | 隧道链路选择、地址更新、轮换 UX、CLI `dshx fed`、限速与审计、完整用例 | 不在同一网段也能连；断网恢复自动重连 |

实现落点（P1）：

- `src/services/federation.js`：身份文件、用户码、HMAC、UDP 发现客户端、对端客户端与 fed 接口。
- `src/routes/federation.js`：`/api/federation/*` 本机管理接口。
- `src/remote-access.js`：网关 `/_dshx/fed/*` 分支与 UDP 同用户应答。
- `src/remote-gateway.js`：fed 路径在设备 Cookie 鉴权之前放行（限流在联邦控制器里做）。
- `src/public/federation.js` + 设置页「远程 → 多端互通」：开关、用户码/二维码、加入、手动地址、设备列表、撤销。
- `test/federation.test.mjs`：用户码、签名/重放/撤销、发现证明、身份落盘、两台设备互认、网关接线。
- 二维码由路由层按需 `import('../qrcode.js')` 生成，避免 server.js 冷导入把 qrcode 拉进来
  （`test/server-lazy-perf.test.mjs` 会盯着这条边界）。
- core 代理：`src/services/federation.js` 的 `proxyCoreRequest` + `isAllowedCoreProxyPath`，
  本地接口 `GET/POST /api/federation/devices/:id/core/<core 路径>`；多端互通页的设备行
  「启动项」按钮读 `/api/state` 渲染只读预览（`src/public/federation.js`）。
- 首页远端行：`src/public/federation-launch.js`（`federationLaunchMarkup` + 12 秒轮询 overview），
  `index.html` 在 `paintLaunchHome` 末尾拼接、通过 `globalThis.refreshLaunchHome` 触发重绘；
  `launch-list.js` 的排序行过滤 `data-launch-fed`，避免远端 key 混进 reorder 请求。
- 打开票据：`src/services/federation.js` 的 `issueOpenTicket/consumeOpenTicket` 与
  `/_dshx/fed/open-ticket`；兑换在 `src/remote-access.js` 的 fed 分支里签发设备 Cookie 后 303。

主要文件：

- `src/federation.js`（新增）、`src/routes/federation.js`（新增）
- `src/remote-access.js`（fed 分支 + 发现应答）、`src/remote-gateway.js`（open-ticket 兑换，若需）
- `src/settings.js`（默认值/校验，若放设置而非独立文件）、`src/server.js`（挂载路由）
- `src/public/index.html`、新 `src/public/federation.js`、`src/public/i18n-en.js`、`launcher.css`
- `src/cli/`（P3）、`test/federation-*.test.mjs`

测试计划：

- `federation-identity`：加入/轮换/撤销、坏文件兜底、密文不落明文。
- `federation-auth`：正确签名、时钟偏移、nonce 重放、撤销设备、错误 deviceId。
- `federation-discovery`：假 UDP 对端，只认对得上 proof 的应答；限速。
- `federation-api`：本机聚合 + 假对端网关（本机回环 + 假 health/fed 路由），启停代理、超时降级。
- `federation-ui-scope`：设备分组只读约束（远端行不出编辑/删除按钮）。

## 14. 待定（实现前需要确认）

1. 远端启动项是否要支持在本机**新建/编辑**（跨端写设置），还是 P3 之后再说。
2. open-ticket 兑现有的“联动标签页”设备记录，是 24h 过期还是每次打开一个、退出即回收。
3. 是否把“多端互通”并进现有 `settings.json`（跟 `remoteAccess` 同块）还是坚持独立
   `federation.json`。当前设计选独立文件：密钥类内容与普通设置分开，损坏互不影响。
