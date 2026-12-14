# wopan-worker

基于 `OpenListTeam/wopan-sdk-go` 协议移植的 Cloudflare Workers 版联通云盘（沃盘）文件服务，自带中文 Web 界面「猪云」（首页、文件管理、双通道上传、管理后台）。
支持多用户同时浏览、上传、下载，按角色和文件夹控制权限，并带完整的安全测试。

## 架构

```
浏览器 ──签名上传会话──▶ 高速中转（可选）──▶ 联通云盘
   │                        │
   │                        └──▶ Worker /api/relay/prepare（换取上传参数）
   └──HttpOnly Cookie──▶ Worker（无状态，可水平扩展）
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
| `public/upload/` | 浏览器端分片调度、同目录会话合并、分片发送和回执校验 |
| `relay/` | 高速通道的独立 Node.js 中转服务，负责并发、限速和流量核算 |
| `test/` | 模拟沃盘上游、集成测试、调度单测和浏览器回归测试 |

## 角色与权限

| 角色 | 权限 |
| --- | --- |
| 只读 `viewer` | 浏览、预览、下载、打包下载、解析分享链接 |
| 编辑 `editor` | 另可上传、新建、重命名、移动、复制、删除、生成分享/文件床/直链 |
| 管理员 `admin` | 全部权限 + 用户管理、文件夹权限、云盘登录、审计日志、吊销外链 |

- **根目录限定**：每个用户可被限定在某个文件夹子树内，看不到也访问不了子树之外的内容。
- **受限文件夹**：管理员可把文件夹设为仅管理员和指定用户可见。其他人在列表中看不到它，也无法通过任何接口访问其中内容。有权限进入的用户也不能把受限内容复制或移动到限制范围之外（复制会得到新的 id，规则不会跟着走）。把内容移入更严格的受限目录会作废已发出的访问凭证。

## 安全设计

- **会话**：HttpOnly + SameSite=Strict Cookie（HTTPS 下加 Secure），HMAC 签名，默认 12 小时。退出登录会在服务端吊销当前这张会话，其他设备不受影响。改密码、禁用账号、改根目录、“退出所有设备”都会让该用户的全部旧会话失效。
- **CSRF**：Cookie 会话的写操作必须带 `X-Wopan-Request: 1` 头，并校验 Origin 和 Sec-Fetch-Site。登录接口也做同样校验。不响应 CORS。
- **防越权（IDOR）**：服务端返回的每个 id 都附带 cap = HMAC(用户, 根目录, ACL 版本, id, fid, 类型, 父目录, 过期时间)，所有操作都必须回传有效的 cap。猜测或复用别人的 id 无效。修改文件夹权限，或把内容移入更严格的受限目录后，所有旧 cap 立即作废。使用 cap 时还会按当前目录层级复查受限规则。
- **密码**：PBKDF2-SHA256（默认 10 万次）。同一账号连续 5 次密码错误后冻结，不会自动解冻；密码正确时提示「账号已冻结，请联系管理员解冻」。密码错误与用户不存在的提示相同，不会为不存在的用户名记账。管理员可在「管理 → 用户」中解冻。引导管理员（`ADMIN_USERNAME`）被冻结时，修改 `ADMIN_PASSWORD` secret 并重新部署会重置其密码并自动解冻。新建用户和「重置密码」由服务器生成一次性初始密码（只显示一次，不落明文），用户登录后必须先改成至少 12 位且与初始密码不同的新密码，才能使用其他功能。
- **上传**：初始化时由服务端签发上传会话（绑定用户、目标目录、文件名、大小），分片大小严格校验，客户端无法篡改目标目录。
- **预览**：只对白名单类型内联展示；HTML/SVG/脚本一律按纯文本输出，并附加 `CSP: sandbox` 和 `nosniff`；不透传上游的 Set-Cookie 等响应头。
- **文件床链接**：HMAC 签名。未指定有效期时默认 30 天（`BED_LINK_TTL_DAYS`，设为 `0` 表示永不过期）；创建时也可以传 `ttlDays`。创建者被禁用、删除或失去分享权限时自动失效；管理员可一键吊销全部链接。旧版 md5 链接已停用。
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
npm test          # 启动真实 workerd + Durable Object + mock 上游，测试 API、中转和分片调度
npm run test:browser   # 需已安装 Chrome。使用本地模拟服务，截图保存在 test-results/
```

测试覆盖：未登录访问全部接口、用户名枚举、按账号冻结（不按 IP）、管理员解冻、修改 `ADMIN_PASSWORD` 解冻引导管理员、初始密码只显示一次且登录后必须修改、会话篡改/伪造/过期、退出登录吊销当前会话、退出所有设备、CSRF/CORS、角色权限、cap 伪造/跨用户复用/篡改 id 和 fid、受限文件夹与根目录限定、复制/移动不能把受限内容带出、移入受限目录后旧凭证失效、ACL 变更后凭证失效、上传会话篡改/跨用户/分片大小、文件名注入、HTML/SVG 预览 XSS、上游响应头泄露、Range 透传、外链签名/默认 30 天有效期/过期/吊销、SSRF、请求体限制、令牌不外泄、手机号打码、审计日志，以及多人并发下令牌只刷新一次、并发上传数据完整、并发下载。

## 双通道上传

标准通道由 Cloudflare Worker 流式转发。配置高速中转后，浏览器根据未发送的字节量和两条线路的历史速度分配任务。上传进度和剩余时间包含估算值，只有全部分片收到有效回执后才显示完成。首页高速通道开关只影响当前浏览器。

- `src/routes/upload-init.ts` 统一签发单个和批量上传会话。同一批次只检查一次目标目录，每个文件分别校验、签名，按输入顺序返回结果。
- `public/upload/transport.js` 在 10 毫秒内合并同目录的小文件初始化请求。大于 8 MiB 的文件直接申请单独会话。文件内容始终按各自的会话发送。
- `public/upload/scheduler.js` 在同一标签页内轮流调度各文件，分片完成即释放名额。高速通道最多同时传 6 片，标准通道最多 8 片。仅使用标准通道时上限为 12 片。中转忙、超时或流量耗尽时自动切换到标准通道。
- 暂停会取消在途请求，已确认的分片保留。刷新页面后须重新选择原文件或文件夹才能续传。浏览器记录保留 23 小时，签名会话有效期为 24 小时。
- `npm run test:browser` 使用内存云盘，默认模拟中转总带宽 40 Mbit/s 和标准通道每连接 1 MiB/s。它验证批量小文件、32 MiB 和 96 MiB 上传、内容一致性、暂停续传、文件夹、断网和中转离线回退。耗时用于比较本地版本，实际速率取决于客户端上行、中转带宽和云盘线路。

高速服务器部署和协议兼容性见 [中转说明](relay/README.md)。

## 部署到 Cloudflare

```bash
npx wrangler login
npx wrangler secret put APP_SECRET        # openssl rand -hex 32
npx wrangler secret put ADMIN_PASSWORD    # >= 12 位
# 可选：npx wrangler secret put WOPAN_ACCESS_TOKEN / WOPAN_REFRESH_TOKEN
npm run deploy                            # 先 typecheck + 测试，再 wrangler deploy（会自动创建 Durable Object）
```

可选变量见 `wrangler.toml`：`WOPAN_SPACE_TYPE`、`WOPAN_FAMILY_ID`、`SESSION_TTL_HOURS`、`BED_LINK_TTL_DAYS`（文件床链接默认天数，`30`；`0` 为永不过期）、`MAX_UPLOAD_BYTES`、`PBKDF2_ITERATIONS`。

- **忘记管理员密码或引导管理员被冻结**：修改 `ADMIN_PASSWORD` secret 后重新部署。该引导账号（`ADMIN_USERNAME`，默认 `admin`）的密码会被重置，已有会话失效，冻结状态一并清除。其他被冻结的账号仍需由未冻结的管理员在界面里解冻。
- **轮换 `APP_SECRET`**：所有会话、cap、上传会话、文件床链接都会立即失效。

## 从旧版迁移

- `APP_TOKEN` / `SIGN_PARAM` 已移除，改为账号体系：用 `ADMIN_PASSWORD` 登录后在“管理 → 用户”中创建账号。
- 旧版 `/api/bed?fid=&sign=` 文件床链接返回 410，需要重新生成（新格式为 `/b/<签名令牌>`）。
- 不再使用 `TOKEN_KV`，云盘令牌改存在 Durable Object 中。部署后请重新短信登录一次，或者设置 `WOPAN_*` secret。
- API 改为基于 cap：先 `GET /api/me` 拿到根目录的 cap，再 `GET /api/list?id=&fid=&parent=&cap=` 逐级获取子项及其 cap。升级后旧的 cap（没有 `parent`）会失效，刷新页面即可。

## API 概览

除 `/api/auth/login` 和 `/b/<token>` 外均需登录。Cookie 会话的写操作必须带 `X-Wopan-Request: 1`。脚本可以在登录时传 `{"bearer": true}` 获取 Bearer 令牌。item 引用格式为 `{ id, fid, type, parent, cap }`，`parent` 是列出该项时的父目录 id。

| 方法 | 路径 | 权限 | 说明 |
| --- | --- | --- | --- |
| POST | `/api/auth/login` | — | `{ username, password, bearer? }` |
| POST | `/api/auth/logout` | 登录 | 退出当前会话（服务端吊销，其他设备保留） |
| GET | `/api/me` | 登录 | 当前用户 + 根目录 cap |
| POST | `/api/me/password` · `/api/me/logout-all` | 登录 | 修改密码 · 退出所有设备 |
| GET | `/api/list?id&fid&cap&page&pageSize` | read | 列目录（子项带 cap） |
| POST | `/api/mkdir` · `/api/rename` · `/api/delete` · `/api/move` · `/api/copy` | write | 文件管理 |
| POST | `/api/mkdir` + `ensure: true` | write | 上传文件夹用：已有同名文件夹就复用，没有才新建，返回文件夹引用（含 cap） |
| POST | `/api/upload/init` → `/api/upload/part?part=N` | write | 分片上传（请求头 `X-Upload-Session`，请求体为分片字节） |
| POST | `/api/upload/init-batch` | write | `{ dir, files: [{ fileName, fileSize, contentType? }] }`，每次 1–16 个。返回 `results`，每项为单文件初始化结果或 `{status, code, error}` |
| POST | `/api/upload/done` | write | 上传完成后记录审计，参数为 `{ session, relayParts }` |
| PUT | `/api/upload?id&fid&cap&name` | write | 流式上传（需要 Content-Length） |
| GET | `/api/file/view` · `/api/file/download[?mode=proxy]` | read | 沙箱预览 · 302 直链/代理下载 |
| POST | `/api/pack` → GET `/api/pack/download?t=` | read | 打包 zip |
| POST | `/api/share` · `/api/links` · `/api/file/direct` | share | 沃盘分享 · 文件床链接 · 临时直链 |
| GET | `/b/<token>[?mode=proxy\|download]` | 签名 | 文件床 |
| POST | `/api/resolve` | read | 解析沃盘分享链接（每人每分钟 20 次） |
| GET | `/api/account` | read | 云盘容量 |
| GET | `/api/traffic` | read | 高速通道当月余量（上传中转的月流量额度与已用量；未配置中转时 `configured: false`） |
| * | `/api/admin/users[/:id[/revoke]]` · `/api/admin/acl[/:folderId]` · `/api/admin/wopan[/sms\|/login\|/refresh]` · `/api/admin/audit` · `/api/admin/links/revoke-all` | admin | 管理 |

## 已知限制

- Worker 实例内对用户状态缓存最多 30 秒、对 ACL 最多 15 秒。在发起修改的实例上立即生效，其他实例最多延迟这么久。
- 沃盘返回的下载直链本身是无鉴权的临时链接，拿到直链的人在其有效期内都能下载。沃盘“分享链接”是公开分享。
- 复制或移动是否跨越受限目录，取决于本服务在列目录时记下的父子关系。部署后请从根目录打开每个受限文件夹一次；在层级尚未被记录时，复制文件夹会被拒绝。在联通云盘官方客户端里直接移动文件不会经过本服务，对应的 cap 不会因此失效。
- 免费计划的 Worker 单次请求 CPU 上限为 10ms。密码哈希在 Durable Object 中进行；如果登录时遇到 CPU 超限，可以调低 `PBKDF2_ITERATIONS`（最低 1 万）。
- 单个分片 8MB，受 Workers 请求体上限（免费/专业计划 100MB）约束，与文件总大小无关。
- 文件页的名称筛选和排序只作用于当前页。首页最多展示根目录第一页中的 12 个文件夹和 6 个文件。
