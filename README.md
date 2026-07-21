# wopan-worker

参考 `OpenListTeam/OpenList` 与 `OpenListTeam/wopan-sdk-go` 移植的 Cloudflare Workers 版联通云盘（沃盘）文件服务，自带一个中文 Web 管理页面。

## 功能

- **文件管理**：列目录、分页、新建目录、重命名、移动、复制、删除
- **上传**：浏览器端分片上传（`/api/upload/init` + `/api/upload/part`），以及服务端 multipart / 流式上传
- **下载**：
  - `/api/download`：302 跳转联通云盘直链（不经 Worker 转发）
  - `/api/view`：Worker 流式预览（图片/音视频/文本等）
  - `/api/proxy-download`：Worker 流式下载（附件）
  - `/api/direct`：返回原始直链及签名后的「文件床」链接
- **文件床（file bed）**：`/api/bed` 用 `md5(fid + SIGN_PARAM)` 签名，生成可分享的稳定下载/预览链接
- **分享**：
  - 单文件分享（生成分享链接 + 提取码）
  - 批量分享（多文件/文件夹，返回分享链接 + zip 打包直链）
  - zip 打包直链 `/api/pack-url`、打包下载 `/api/download-zip`
- **沃盘直链解析**：粘贴沃盘分享短链（形如 `https://pan.wo.cn/s/XXXX`）即可自动解析出下载直链，无需手动输入提取码；多文件分享返回打包直链
- **云盘登录**：手机号 + 短信验证码在线登录并刷新云盘令牌（**仅管理员可用**，见「访问控制」）

## 安装与运行

```bash
npm install
npm run dev        # 本地开发（wrangler dev，默认 http://127.0.0.1:8787）
npm run deploy     # 部署到 Cloudflare Workers
npm run typecheck  # 类型检查
```

## 配置

生产环境用 `wrangler secret`，本地开发用 `.dev.vars`（已在 `.gitignore` 中，请勿提交）。

### 必需

| 变量 | 说明                                                                             |
| --- |--------------------------------------------------------------------------------|
| `APP_TOKEN` | Worker 访问密码，**逗号分隔的数组**，第一个为管理员（见「访问控制」）                                       |
| `SIGN_PARAM` | 文件床签名密钥。**未配置时 `/api/bed` 会直接返回 500**，不允许空值                                    |
| `WOPAN_ACCESS_TOKEN` | 联通云盘 access token，参考 https://doc.oplist.org/guide/drivers/wopan 获取             |
| `WOPAN_REFRESH_TOKEN` | 联通云盘 refresh token（用于自动/手动刷新），参考 https://doc.oplist.org/guide/drivers/wopan 获取 |
WOPAN_ACCESS_TOKEN 和 WOPAN_REFRESH_TOKEN 也可在界面上登录自动获取

### 可选

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `WOPAN_BASE_URL` | `https://panservice.mail.wo.cn` | 云盘接口域名 |
| `WOPAN_ZONE_URL` | `https://tjupload.pan.wo.cn` | 上传域名（等于默认值时仍会动态发现） |
| `WOPAN_SPACE_TYPE` | `0` | `0`=个人空间，`1`=家庭空间 |
| `WOPAN_FAMILY_ID` | 空 | 家庭空间 ID（`WOPAN_SPACE_TYPE=1` 时必填） |
| `TOKEN_KV` | — | KV 绑定，用于持久化在线登录/刷新得到的云盘令牌 |

配置示例：

```bash
wrangler secret put APP_TOKEN            # 例如：admin-pass,guest-pass
wrangler secret put SIGN_PARAM
wrangler secret put WOPAN_ACCESS_TOKEN
wrangler secret put WOPAN_REFRESH_TOKEN
```

本地 `.dev.vars` 示例：

```
APP_TOKEN=admin-pass,guest-pass
SIGN_PARAM=your-bed-sign
WOPAN_ACCESS_TOKEN=xxxxxxxx
WOPAN_REFRESH_TOKEN=xxxxxxxx
```

> 修改 `.dev.vars` 后需要重启 `wrangler dev` 才会生效。

## 访问控制

- `APP_TOKEN` 是逗号分隔的令牌数组，例如 `admin-pass,guest-pass,...`。
- **数组第一个元素为管理员**，其余为普通用户。
- 所有 `/api/*` 业务接口只要令牌在数组内即可访问（`Authorization: Bearer <token>`，或部分接口用 `?auth=<token>`）。
- **云盘登录相关接口（`/api/login/send-code`、`/api/login/verify`）仅管理员可用**，非管理员返回 403。
- 前端页面：只有当填写的访问密码等于管理员密码时，才显示「云盘登录」按钮。
- 清空或填写错误密码时，前端会提示 401 未授权并清空文件列表。

## 接口一览

除特别说明外，均需 `Authorization: Bearer <APP_TOKEN>`。

### 公开 / 特殊鉴权

| 方法 | 路径 | 鉴权 | 说明 |
| --- | --- | --- | --- |
| GET | `/` | 无 | Web 管理页面 |
| GET | `/api/bed?fid=&sign=[&name=&mode=proxy]` | 签名 | 文件床，`sign=md5(fid+SIGN_PARAM)`；`mode=proxy` 走 Worker 流式，否则 302 直链 |
| GET | `/api/login/status` | Bearer | 返回 `{ configured, admin }` |
| POST | `/api/login/send-code` | **管理员** | 发送短信验证码，body `{ phone }` |
| POST | `/api/login/verify` | **管理员** | 校验验证码并保存云盘令牌，body `{ phone, code }`，仅返回 `{ ok: true }` |

### 文件管理

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/list?parentId=0&page=0&pageSize=50` | 列目录（根目录 `parentId=0`） |
| POST | `/api/mkdir?parentId=&name=` | 新建目录 |
| POST | `/api/rename?fid=&name=&type=` | 重命名（`type` 1=文件 0=目录） |
| POST | `/api/delete` | 删除，body `{ dirList, fileList }` |
| POST | `/api/move` | 移动，body `{ targetDirId, dirList, fileList }` |
| POST | `/api/copy` | 复制，body `{ targetDirId, dirList, fileList }` |

### 上传

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/upload/init` | 创建分片上传会话，body `{ directoryId, fileName, fileSize }` |
| POST | `/api/upload/part` | 上传单个分片（multipart form） |
| PUT | `/api/upload?directoryId=&name=` | 流式上传（请求体为文件内容） |
| POST | `/api/upload?directoryId=` | multipart 表单上传（`files` 字段，可多文件） |

### 下载 / 预览

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/download?fid=&name=` | 302 跳转联通云盘直链 |
| GET | `/api/view?fid=&name=` | Worker 流式预览 |
| GET | `/api/proxy-download?fid=&name=` | Worker 流式下载（附件） |
| GET | `/api/direct?fid=` | 返回单个直链 |
| POST | `/api/direct` | body `{ fids: [] }`，返回直链 + 文件床链接 |

### 分享 / 打包

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/share` | 分享，body `{ items:[{id,type}], days }` 或 query `fid,type,days` |
| POST | `/api/pack-url` | 返回 zip 打包直链 |
| POST | `/api/download-zip` | Worker 流式下载 zip 打包 |
| POST | `/api/resolve` | 解析沃盘分享链接，body `{ url[, code] }`，返回 `{ url, name, packed }` |

### 账号 / 令牌

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/detail` | 账号信息（手机号、容量、VIP 等） |
| POST | `/api/refresh` | 手动刷新云盘 access token |

## 令牌刷新

移植自 wopan-sdk-go 的 `AppRefreshToken`：当 wohome 接口返回 `RSP_CODE=9999` 时会自动用 refresh token 换取新 access token 并重试一次；也可 `POST /api/refresh` 手动刷新。

- 若绑定了 `TOKEN_KV`，新令牌会写入 KV 持久化。
- 未绑定 KV 时，刷新只在本次进程内存生效，需要手动更新 Cloudflare secret 或本地 `.dev.vars`。

## 安全说明

- `SIGN_PARAM` 未配置时 `/api/bed` 拒绝服务（返回 500），避免以空密钥被枚举下载。
- `/api/login/verify` 不再向前端返回云盘 access/refresh token，令牌只写入 KV。
- Worker 流式转发（`/api/view`、`/api/proxy-download`、`/api/download-zip`、`/api/bed?mode=proxy`）对上游响应头做白名单，仅透传 `Content-Type/Length/Range/Accept-Ranges/Last-Modified/ETag`。
- 页面统一使用 `no-referrer`，直链跳转不携带 Referer。

## 说明与限制

联通云盘接口按 `fid` 和 `directoryId` 操作，而非 `/a/b.txt` 路径，因此没有路径解析：先 `/api/list` 拿到 ID，再进行上传/下载/分享等操作。上传按 8MB 分片，超大文件建议使用浏览器端分片接口。

