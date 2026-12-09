# 上传中转部署计划书：RackNerd（1 Gbps）+ Cloudflare 代理

## 1. 目标

- 上传速度从目前只走 Worker 的约 0.3 MB/s，提升到 **4–8 MB/s**（1 GB 约 2–4 分钟）。
- 下载、预览、登录、权限等功能**全部仍走 Cloudflare Worker**，不做任何改动。
- 中转服务器出问题时，前端自动改走 Worker，**上传不会中断**。
- 云盘令牌不暴露给浏览器，中转服务器不保存用户密码和登录状态。

## 2. 架构

```
浏览器 ──(上传会话)──▶ Cloudflare 边缘(橙色云) ──▶ RackNerd 中转(Caddy + Node) ──▶ 联通 tjupload
   │                                                        │
   └──── 其余请求、下载、少量分片 ──▶ Worker ◀──(中转密钥换上传参数)┘
```

- 前端对每个文件**同时走两条通道**：中转和 Worker。按各自实测速度分配分片，避免文件最后卡在慢的 Worker 分片上。
- 中转用 `RELAY_SECRET` 调 Worker 的 `/api/relay/prepare`，换取云盘上传参数。Worker 每次都会重新检查账号是否被禁用、是否有写权限、目录是否可访问。参数在中转内存里最多缓存 2 分钟。

## 3. 服务器实测

| 项目 | 结果 |
|---|---|
| 配置 | 1 核 / 961 MB 内存 / 1 GB swap / Ubuntu 24.04 / 支持 AES 硬件加速 / 1 Gbps |
| 连接到 tjupload | 0.2–0.5 秒（偶尔会到 2.2 秒） |
| 单连接上传 | 0.2–2.6 MB/s，波动大，有丢包 |
| 8 路并发合计 | 约 3–4 MB/s |
| 对比 Worker | 单连接约 0.27 MB/s |

**结论**：速度主要靠多路并发叠上去，慢连接要靠超时和改走 Worker 来兜底。

## 4. 资源预算（1 核 1 GB）

| 组件 | 内存 | CPU |
|---|---|---|
| 系统 | 约 200 MB | — |
| Node 中转（流式转发，不整片缓存） | 50–80 MB | 低 |
| Caddy（TLS） | 30–50 MB | 约 8 MB/s 双向加解密，占用在 10% 以下 |
| **合计** | **约 300 MB** | 余量充足 |

不使用 Docker，省掉守护进程的开销。

## 5. 参数配置

| 参数 | 值 | 说明 |
|---|---|---|
| `RELAY_RATE_MBPS` | 400 | 总带宽上限；1 Gbps 下基本不会触发，只防止异常情况 |
| `RELAY_MAX_ACTIVE` | 12 | 全局同时转发的分片数 |
| `RELAY_MAX_PER_USER` | 6 | 每个用户同时转发的分片数 |
| `RELAY_MAX_QUEUE` | 12 | 超出后返回 503，前端改走 Worker |
| `RELAY_IDLE_MS` | 60000 | 60 秒没有数据流动就中断 |
| 前端 `RELAY_SLOTS` | 6 | 每个浏览器同时走中转的分片数 |
| 到联通的连接 | 长连接复用 | 抵消偶发的 2 秒级连接耗时 |

上线后根据 `/health` 和 `top` 的数据再调整。

## 6. 安全措施

1. **改掉已经出现在聊天记录里的 root 密码**；改用 SSH 密钥登录，并关闭密码登录。
2. Cloudflare 的 SSL 模式设为 **完全（严格）**，源服务器用 Cloudflare Origin CA 证书。
3. 防火墙（ufw）：80/443 端口只放行 Cloudflare 的 IP 段，22 端口保持开放。
4. 中转只接受 `ALLOWED_ORIGINS` 里的网站发起的上传，并严格校验分片序号和大小。
5. 中转进程用低权限用户运行，配合 systemd 的沙箱选项。
6. 云盘令牌只存在内存里，不写日志、不落盘。

## 7. 实施步骤

| # | 负责 | 内容 |
|---|---|---|
| 1 | 用户 | 改 root 密码，配置 SSH 密钥（`ssh-copy-id root@107.173.83.216`） |
| 2 | 用户 | 安装 Node 22 和 Caddy（命令见聊天记录） |
| 3 | 用户 | Cloudflare：新建子域名（橙色云）、SSL 设为完全（严格）、创建 Origin 证书并放到 `/etc/caddy/origin.{pem,key}` |
| 4 | Claude | 代码：长连接复用、默认参数调整、前端 6 路中转、Caddyfile（Origin 证书版）、一键安装脚本 |
| 5 | Claude/用户 | 部署 `server.mjs`、`.env`、systemd 服务、Caddyfile；配置 ufw 只放行 Cloudflare |
| 6 | Claude | Worker：`RELAY_SECRET` 密钥、`RELAY_URL` 变量、CSP `connect-src` 加上中转域名 |
| 7 | 等另一个会话 | 合并 `feat/upload-relay` 和另一个会话对 `app.js` 的改动 |
| 8 | Claude | 部署 Worker，先用小文件、再用 1 GB 文件实测；检查完整性和两条通道的分片比例 |

## 8. 验收标准

- 上传 1 GB 文件耗时 ≤ 5 分钟，下载核对内容一致。
- 上传途中关掉中转，文件仍能完整上传（全部改走 Worker）。
- `/health` 中失败次数为 0，中转进程内存 < 150 MB。
- 绕过 Cloudflare 直接访问服务器 IP 的 443 端口时被防火墙拒绝。

## 9. 回滚

删除 Worker 的 `RELAY_URL` 变量并重新部署，前端就只走 Worker。中转服务器可以直接 `systemctl stop wopan-relay`，不影响任何其他功能。

## 10. 后续可选

- 把 CN2 服务器作为第二个中转，前端按测速自动选择、互为备份。
- 中转加简单的监控告警，比如 `/health` 连续失败时推送通知。
