# 上传中转（可选）

浏览器把上传分片同时发给 **Worker** 和这台 **中转服务器**：中转服务器到联通的线路快（实测 CN2 单连接约 2.5 MB/s，
Worker 约 0.3 MB/s），但有总带宽上限；前端按实测速度自动分配，中转不可用或繁忙时全部改走 Worker。
**下载、预览、登录、权限等全部仍在 Worker，不经过中转。**

## 安全模型

- 浏览器只拿到 Worker 签发的**上传会话**（绑定用户、目录、文件名、大小，24 小时有效），不带登录 Cookie。
- 中转用 `RELAY_SECRET` 调 Worker 的 `/api/relay/prepare` 换取云盘上传参数（含云盘令牌）；
  Worker 每次都会重新检查账号是否被禁用、是否仍有上传权限、目标目录是否仍可访问。参数在中转内存里最多缓存 2 分钟。
- 云盘令牌只存在中转服务器内存中，不落盘、不写日志、不返回给浏览器。
- 只接受 `ALLOWED_ORIGINS` 里的网站发起的跨域上传；分片大小、序号严格校验。

## 限速

- `RELAY_RATE_MBPS`：所有用户合计的带宽上限（代码默认 400 Mbit/s，以部署时的环境变量为准）。接收浏览器数据的速度受转发速度反压，所以进、出两个方向都不会超过上限。
- `RELAY_MAX_ACTIVE` / `RELAY_MAX_PER_USER` / `RELAY_MAX_QUEUE`：同时转发的分片数、每用户上限、排队上限。排满时返回 503，浏览器改走 Worker。
- 运行状态：见下方「接口与鉴权」（详细状态需要密钥）

## 部署（VPS + Cloudflare 橙色云）

- 中转域名（如 `upload.example.com`）经 Cloudflare 代理（SSL 模式「完全」），Caddy 通过 HTTP-01 自动申请 Let's Encrypt 证书。
- 服务器上 `/opt/wopan-relay/` 放 `server.mjs`、`.env`（参考 `.env.example`）、`Caddyfile.cloudflare`、`wopan-relay.service`，
  然后 `bash install.sh`：安装 Node 22、Caddy，启用 systemd 服务。
- `.env` 的 `ALLOWED_ORIGINS` 必须包含用户实际打开的网站地址（自定义域名和 workers.dev 地址），否则浏览器跨域被拒、全部改走 Worker。
- 内核开启 BBR（`/etc/sysctl.d/90-bbr.conf`，install.sh 会写入）：实测中转到联通单连接从 cubic 的约 0.1 MB/s 提升到 1.4–2.5 MB/s。
- 防火墙（ufw）：22 端口开放；80/443 只放行 Cloudflare IP 段（https://www.cloudflare.com/ips-v4 、ips-v6）。
- 分配规则：Worker 单片约 30 秒，中转单片约 2–3 秒，前端只在队列长于「Worker 一片时间内中转能传完的片数」时才分片给 Worker，
  所以几百 MB 以内的文件通常全部走中转；中转繁忙/故障时自动改走 Worker，暂停 60 秒后重新接入。

## 流量用完 / 中转不可用

- 可选接入 VPS 控制面板的客户端 API（SolusVM 兼容）：`.env` 里设 `RELAY_PANEL_API_URL`，再在服务器上运行 `sudo bash set-panel-key.sh` 输入 key/hash——用 `systemd-creds` 以本机密钥加密保存，磁盘上只有密文，启动时由 systemd 解密给中转进程。代码里只会调用 `action=info&bw=1`（只读流量），没有开关机等其他操作。接上后每 10 分钟以服务商统计为准：已用 = 服务商已用流量，额度 = 服务商总流量 − 50 GiB 余量（`RELAY_PANEL_RESERVE_GB`），两次校准之间用网卡计数补实时增量。`--remove` 可删除凭据。
- 中转按服务器网卡的「进 + 出」字节统计本月流量（读 `/proc/net/dev`，不含 lo；和服务商计费口径一致，含协议开销、系统更新、SSH 等全部流量；中转停止期间的流量也会补上），存在 `/var/lib/wopan-relay/usage.json`（重启不丢）；`.env` 里设 `RELAY_MONTHLY_GB`（建议设为服务商额度的 90%）
  和 `RELAY_QUOTA_RESET_DAY`。到上限后 `/part` 返回 503 `relay_quota`，带密钥访问 `/health` 的 `usage` 可查看用量。
- `RELAY_MONTHLY_GB` 按 10⁹ 字节计，可写小数。服务商面板常按 1024 进制显示（如「1.95 TB」），想限制在面板上的 1.9 TB 就写 `2089.07`（1.9 × 1024⁴ ÷ 10⁹）。
- 网站首页的「高速通道当月余量」就是这里的额度减已用量：Worker 带密钥读取中转 `/health`（`GET /api/traffic`，登录可见，缓存 30 秒）。
- 前端：收到 `relay_quota` 暂停中转 6 小时；连不上（服务器被停机、Cloudflare 52x）按 60 秒 → 5 分钟 → 30 分钟 → 2 小时逐级暂停；
  浏览器还会比较两条通道的传输进度，检测到停滞时通过标准通道重试。暂停状态存在浏览器本地，刷新页面仍有效。
- 中转暂停期间全部走 Worker，Worker 并发从 8 提高到 12（实测约 2.2–2.9 MB/s），进度显示暂停原因。
- 彻底停用中转：`npx wrangler secret delete RELAY_URL`。

## 协议兼容性

认证后的 `/health` 返回 `partHeader: true` 时，Worker 通过 `/api/traffic` 转告浏览器。新版浏览器使用固定地址 `POST /part` 和 `X-Upload-Part` 请求头传递分片编号，后续分片可复用同一地址的跨域预检。旧客户端仍可使用 `/part?part=N`。新客户端遇到不支持该特性的中转或尚未拿到状态时，也会使用旧地址。

Worker 和中转可分开升级。建议先更新中转，验证后再发布 Worker 和静态资源。无需修改共享密钥、数据库和云盘配置。所有用户共享服务端并发上限，某个用户达到个人上限时，其他用户仍能使用空余名额。取消请求会释放排队或转发名额。

## 接口与鉴权

| 接口 | 鉴权 |
|---|---|
| `POST /part` | 需要 Worker 签发的上传会话（`X-Upload-Session`），中转用 `RELAY_SECRET` 向 Worker 校验；格式不对的直接拒绝，被拒过的会话 10 分钟内不再询问 Worker；同一 IP 10 分钟内 20 次无效会话封 10 分钟（429） |
| `POST /speedtest` | `Authorization: Bearer <RELAY_SECRET>`，否则 404 |
| `GET /health` | 公开只返回 `{"ok":true}`；带密钥返回并发、用量等详情 |
| 其他路径 | 404 |

服务器上查看用量：

```bash
curl -s -H "Authorization: Bearer $(sed -n 's/^RELAY_SECRET=//p' /opt/wopan-relay/.env)" 127.0.0.1:8790/health
```

## 测速

`RELAY_SSH=root@<服务器IP> bash relay/speedtest.sh https://upload.example.com` 测「本机 → 中转」的上传速度（单连接 3 次 + 6 路并发）。中转的 `/speedtest` 只接收并丢弃数据
（每次 ≤ 8 MiB、最多 8 个并发），不转发给联通。

## 部署（Docker）

1. 准备子域名（如 `up.example.com`）A 记录指向服务器。**若域名在 Cloudflare，必须设为灰色云（仅 DNS）**，否则流量又绕回 Cloudflare。
2. 生成共享密钥：`openssl rand -hex 32`
3. 在服务器上：
   ```bash
   mkdir -p /opt/wopan-relay && cd /opt/wopan-relay
   # 复制本目录下的 server.mjs Dockerfile docker-compose.yml Caddyfile .env.example
   cp .env.example .env && vi .env      # 填 RELAY_DOMAIN、RELAY_SECRET 等
   docker compose up -d --build
   curl https://up.example.com/health
   ```
4. Worker 侧（项目根目录）：
   - `npx wrangler secret put RELAY_SECRET`（与 `.env` 相同）
   - `npx wrangler secret put RELAY_URL`（填 `https://up.example.com`；用 secret 而不是 `[vars]`，中转地址不会进仓库）
   - 首页 CSP 的 `connect-src` 由 Worker 按 `RELAY_URL` 自动加上中转地址，`public/_headers` 不用改
   - `npm run deploy`

## 部署（不用 Docker）

需要 Node.js ≥ 18。`server.mjs` 放到 `/opt/wopan-relay/`，`.env` 同目录，安装 `wopan-relay.service`，
前面用已有的 nginx（参考 `nginx.conf.example`，关键是 `proxy_request_buffering off` 和 `client_max_body_size 9m`）或 Caddy 提供 HTTPS。

## 停用

`npx wrangler secret delete RELAY_URL` 即可，前端自动只走 Worker。
