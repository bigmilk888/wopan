# wopan-worker

基于 `OpenListTeam/wopan-sdk-go` 协议移植的 Cloudflare Workers 版联通云盘（沃盘）文件服务，自带中文 Web 界面。
支持多用户同时浏览、上传、下载，按角色和文件夹控制权限，并带完整的安全测试。

## 架构

```
浏览器 ──HttpOnly Cookie──▶ Worker（无状态，可水平扩展）
                              │  每个文件/文件夹附带 HMAC 访问凭证（cap）
                              │  上传会话、外链、打包链接均为签名令牌
                              ├──▶ ControlPlane Durable Object（SQLite，强一致）
                              │      用户/密码哈希、文件夹权限、云盘令牌（单飞刷新）、限流、审计日志
                              └──▶ 联通云盘（wohome / api-user / upload2C）
```

| 目录 | 说明 |
| --- | --- |
| `src/wopan/` | **wopan 核心**：`protocol.ts`（加密、签名、dispatcher 调用、刷新/短信登录）、`client.ts`（文件操作、分片上传）、`share.ts`（分享链接解析，含 SSRF 防护） |
| `src/auth/` | HKDF 密钥派生、签名令牌、PBKDF2 密码哈希、会话与 CSRF、访问凭证（cap） |
| `src/control/` | `ControlPlane` Durable Object 及 Worker 侧带缓存的访问封装 |
| `src/routes/` | API 路由：认证、文件、传输（上传/下载/外链/打包）、分享、管理 |
| `public/` | 前端（纯 DOM API，无 innerHTML）、`_headers`（CSP 等安全头） |
| `test/` | mock 沃盘上游 + 安全/并发测试 |

## 角色与权限

| 角色 | 权限 |
| --- | --- |
| 只读 `viewer` | 浏览、预览、下载、打包下载、解析分享链接 |
| 编辑 `editor` | 另可上传、新建、重命名、移动、复制、删除、生成分享/文件床/直链 |
| 管理员 `admin` | 全部权限 + 用户管理、文件夹权限、云盘登录、审计日志、吊销外链 |

- **根目录限定**：每个用户可被限定在某个文件夹子树内，看不到也访问不了子树之外的内容。
- **受限文件夹**：管理员可把文件夹设为仅管理员和指定用户可见。其他人在列表中看不到它，也无法通过任何接口访问其中内容。

## 安全设计

- **会话**：HttpOnly + SameSite=Strict Cookie（HTTPS 下加 Secure），HMAC 签名，默认 12 小时。改密码、禁用账号、改根目录、“退出所有设备”都会让旧会话失效。
- **CSRF**：Cookie 会话的写操作必须带 `X-Wopan-Request: 1` 头，并校验 Origin 和 Sec-Fetch-Site。登录接口也做同样校验。不响应 CORS。
- **防越权（IDOR）**：服务端返回的每个 id 都附带 cap = HMAC(用户, 根目录, ACL 版本, id, fid, 类型, 过期时间)，所有操作都必须回传有效的 cap。猜测或复用别人的 id 无效；修改文件夹权限后，所有旧 cap 立即作废。
- **密码**：PBKDF2-SHA256（默认 10 万次）。同一账号连续 5 次失败锁定 15 分钟，单个 IP 30 次失败锁定。登录失败时统一提示，防止用户名枚举。
- **上传**：初始化时由服务端签发上传会话（绑定用户、目标目录、文件名、大小），分片大小严格校验，客户端无法篡改目标目录。
- **预览**：只对白名单类型内联展示；HTML/SVG/脚本一律按纯文本输出，并附加 `CSP: sandbox` 和 `nosniff`；不透传上游的 Set-Cookie 等响应头。
- **文件床链接**：HMAC 签名，可设有效期。创建者被禁用、删除或失去分享权限时自动失效；管理员可一键吊销全部链接。旧版 md5 链接已停用。
- **云盘令牌**：只保存在 Durable Object 中，从不返回给浏览器。过期时多个请求并发也只会刷新一次。沃盘每次刷新都会轮换 refresh token，并发刷新会互相作废，单飞刷新避免了这个问题。
- **SSRF**：分享短链解析只会访问 `https://pan.wo.cn/s/...`。
- **输入**：JSON 请求体上限 64KB，id 和文件名格式严格校验，上游错误不原样回显。
- **审计**：登录、上传、删除、移动、分享、权限变更等操作都会写入审计日志（保留最近 2 万条）。

## 本地开发

```bash
npm install
cp .dev.vars.example .dev.vars   # 填写 APP_SECRET（>=32 字符）和 ADMIN_PASSWORD（>=12 位）
npm run dev                      # http://127.0.0.1:8787，用 ADMIN_USERNAME / ADMIN_PASSWORD 登录
```

登录后可以在“管理 → 云盘账号”中用手机号和短信验证码登录联通云盘，也可以在 `.dev.vars` 中预先填入 `WOPAN_ACCESS_TOKEN` / `WOPAN_REFRESH_TOKEN`。

**离线联调（不连真实云盘）**：

```bash
npm run mock       # 终端 1：mock 沃盘上游 http://127.0.0.1:9931（短信验证码 246810）
npm run dev:mock   # 终端 2：Worker 指向 mock，http://127.0.0.1:8790
```

## 测试

```bash
npm run typecheck
npm test          # 启动真实 workerd + Durable Object + mock 上游，运行 40 项安全/并发测试
```

测试覆盖：未登录访问全部接口、用户名枚举、暴力破解锁定、会话篡改/伪造/过期、会话吊销、CSRF/CORS、角色权限、cap 伪造/跨用户复用/篡改 id 和 fid、受限文件夹与根目录限定、ACL 变更后凭证失效、上传会话篡改/跨用户/分片大小、文件名注入、HTML/SVG 预览 XSS、上游响应头泄露、Range 透传、外链签名/过期/吊销、SSRF、请求体限制、令牌不外泄、手机号打码、审计日志，以及多人并发下令牌只刷新一次、并发上传数据完整、并发下载。

## 部署到 Cloudflare

```bash
npx wrangler login
npx wrangler secret put APP_SECRET        # openssl rand -hex 32
npx wrangler secret put ADMIN_PASSWORD    # >= 12 位
# 可选：npx wrangler secret put WOPAN_ACCESS_TOKEN / WOPAN_REFRESH_TOKEN
npm run deploy                            # 先 typecheck + 测试，再 wrangler deploy（会自动创建 Durable Object）
```

可选变量见 `wrangler.toml`：`WOPAN_SPACE_TYPE`、`WOPAN_FAMILY_ID`、`SESSION_TTL_HOURS`、`BED_LINK_TTL_DAYS`、`MAX_UPLOAD_BYTES`、`PBKDF2_ITERATIONS`。

- **忘记管理员密码**：修改 `ADMIN_PASSWORD` secret 后重新部署，管理员账号的密码会被重置，并强制退出所有会话。
- **轮换 `APP_SECRET`**：所有会话、cap、上传会话、文件床链接都会立即失效。

## 从旧版迁移

- `APP_TOKEN` / `SIGN_PARAM` 已移除，改为账号体系：用 `ADMIN_PASSWORD` 登录后在“管理 → 用户”中创建账号。
- 旧版 `/api/bed?fid=&sign=` 文件床链接返回 410，需要重新生成（新格式为 `/b/<签名令牌>`）。
- 不再使用 `TOKEN_KV`，云盘令牌改存在 Durable Object 中。部署后请重新短信登录一次，或者设置 `WOPAN_*` secret。
- API 改为基于 cap：先 `GET /api/me` 拿到根目录的 cap，再 `GET /api/list?id=&fid=&cap=` 逐级获取子项及其 cap。

## API 概览

除 `/api/auth/login` 和 `/b/<token>` 外均需登录。Cookie 会话的写操作必须带 `X-Wopan-Request: 1`。脚本可以在登录时传 `{"bearer": true}` 获取 Bearer 令牌。item 引用格式为 `{ id, fid, type, cap }`。

| 方法 | 路径 | 权限 | 说明 |
| --- | --- | --- | --- |
| POST | `/api/auth/login` | — | `{ username, password, bearer? }` |
| POST | `/api/auth/logout` | 登录 | 退出 |
| GET | `/api/me` | 登录 | 当前用户 + 根目录 cap |
| POST | `/api/me/password` · `/api/me/logout-all` | 登录 | 修改密码 · 退出所有设备 |
| GET | `/api/list?id&fid&cap&page&pageSize` | read | 列目录（子项带 cap） |
| POST | `/api/mkdir` · `/api/rename` · `/api/delete` · `/api/move` · `/api/copy` | write | 文件管理 |
| POST | `/api/upload/init` → `/api/upload/part?part=N` | write | 分片上传（请求头 `X-Upload-Session`，请求体为分片字节） |
| PUT | `/api/upload?id&fid&cap&name` | write | 流式上传（需要 Content-Length） |
| GET | `/api/file/view` · `/api/file/download[?mode=proxy]` | read | 沙箱预览 · 302 直链/代理下载 |
| POST | `/api/pack` → GET `/api/pack/download?t=` | read | 打包 zip |
| POST | `/api/share` · `/api/links` · `/api/file/direct` | share | 沃盘分享 · 文件床链接 · 临时直链 |
| GET | `/b/<token>[?mode=proxy\|download]` | 签名 | 文件床 |
| POST | `/api/resolve` | read | 解析沃盘分享链接（每人每分钟 20 次） |
| GET | `/api/account` | read | 云盘容量 |
| * | `/api/admin/users[/:id[/revoke]]` · `/api/admin/acl[/:folderId]` · `/api/admin/wopan[/sms\|/login\|/refresh]` · `/api/admin/audit` · `/api/admin/links/revoke-all` | admin | 管理 |

## 已知限制

- Worker 实例内对用户状态缓存最多 30 秒、对 ACL 最多 15 秒。在发起修改的实例上立即生效，其他实例最多延迟这么久。
- 沃盘返回的下载直链本身是无鉴权的临时链接，拿到直链的人在其有效期内都能下载。沃盘“分享链接”是公开分享。
- 免费计划的 Worker 单次请求 CPU 上限为 10ms。密码哈希在 Durable Object 中进行；如果登录时遇到 CPU 超限，可以调低 `PBKDF2_ITERATIONS`（最低 1 万）。
- 单个分片 8MB，受 Workers 请求体上限（免费/专业计划 100MB）约束，与文件总大小无关。
