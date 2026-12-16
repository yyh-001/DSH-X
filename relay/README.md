# DSH-X 多端互通盲转发中转（Relay）

支持 **GitHub OAuth 一键登录**（自动签发无状态个人令牌，强制按 GitHub 账号锁死单房间 + 设备数上限 + 频控）与纯端到端加密帧盲转发。

## Cloudflare Workers 部署（免费计划可用）

### 1. 在 GitHub 创建一个 OAuth App

打开 https://github.com/settings/developers → **OAuth Apps** → **New OAuth App**：
- **Application name**：`DSH-X Relay`（任意）
- **Homepage URL**：`https://relay.你的域名.com`
- **Authorization callback URL**：`https://relay.你的域名.com/auth/github/callback`

创建后记下 **Client ID** 并点击 **Generate a new client secret** 记下 **Client Secret**。

### 2. 部署 Worker 并写入 Secret

```bash
npx wrangler deploy --config relay/cf-worker/wrangler.toml --domain relay.你的域名.com
npx wrangler secret put RELAY_MASTER_SECRET --config relay/cf-worker/wrangler.toml
npx wrangler secret put GITHUB_CLIENT_ID --config relay/cf-worker/wrangler.toml
npx wrangler secret put GITHUB_CLIENT_SECRET --config relay/cf-worker/wrangler.toml
```

可选防刷环境变量（在 Cloudflare 控制台 Settings → Variables 设置）：
- `MIN_GITHUB_ACCOUNT_DAYS=7`：拦截注册不满 7 天的新号；
- `MAX_ROOM_PEERS=8`：每个账号最多同时在线设备数；
- `REVOKED_UIDS=gh:12345,badlogin`：秒封指定滥用账号。

## 自有服务器单文件 Node.js 部署（零依赖）

```bash
PORT=8787 TRUST_PROXY=1 RELAY_MASTER_SECRET="32字节随机密钥" node relay/node-relay.mjs
```
