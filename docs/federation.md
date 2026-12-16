# 多端互通（GitHub 一键登录自动互通）

> 状态：已统一为 **GitHub OAuth 一键登录 + 单条双向加密 WebSocket + 本机回环透明代理**。
> 目标：在多台电脑登录同一个 GitHub 账号即刻自动互通——无需 SSH、无需用户码、无需邀请码、无需口令或审批弹窗。

## 1. 一键登录流程

1. 本机点击 **「使用 GitHub 登录」** → 打开系统浏览器走中转 `/auth/github/start`（仅申请 `read:user` 最小公开权限）。
2. 中转完成 OAuth 回调后，用服务端 `RELAY_MASTER_SECRET` 为该 GitHub 账号派生无状态个人中转令牌（强制锁定唯一房间 + 设备数上限 + 频控）与 32 字节通信密钥，立即丢弃 GitHub `access_token`，经 HTTPS 回调写回本机 `127.0.0.1` 并加密落盘（`<APP_DIR>/federation.json`）。
3. 同一 GitHub 账号的多台电脑登录完即自动互联，实时互推启动项与实例状态。

## 2. 传输与本机回环代理

- **直连优先 + 中转兜底（同一套 AES-256-GCM 双向 WS 协议）**：
  - 同局域网（UDP 41982 签名防篡改发现）或 Tailscale / 单边隧道优先走直连 `WS /_dshx/fed/ws`，跨网无端口自动走官方中转 `https://relay.dsh-x.cn` 房间转发。
  - 事件驱动实时推送精简快照，无轮询开销。
- **本机回环代理（`src/services/fed-bridge.js`）**：
  - 打开远端实例时在本机 `127.0.0.1:<localPort>` 开固定透明代理（透传 HTTP + WebSocket，对端自动桥接 `dsh-auth-*` Cookie），无缝进入 Electron 内置标签页。
  - 撤销设备秒级切断连接与本地代理端口。
