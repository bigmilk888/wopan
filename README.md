# wopan-worker

参考 `OpenListTeam/wopan-sdk-go` 移植的 Cloudflare Workers 版联通云盘最小文件服务。

已实现：

- 列目录：`QueryAllFiles`
- 查看/下载：`GetDownloadUrlV2`，默认 302 跳转到联通云盘直链
- 上传：`upload2C` multipart 分片上传
- 建目录：`CreateDirectory`

## 配置

安装依赖：

```bash
npm install
```

设置 Worker 自身访问令牌，或直接修改 `wrangler.toml` 里的 `APP_TOKEN`：

```bash
wrangler secret put APP_TOKEN
```

设置联通云盘 access token：

```bash
wrangler secret put WOPAN_ACCESS_TOKEN
wrangler secret put WOPAN_REFRESH_TOKEN
```

默认是个人空间：

```toml
WOPAN_SPACE_TYPE = "0"
```

如果要用家庭空间：

```toml
WOPAN_SPACE_TYPE = "1"
WOPAN_FAMILY_ID = "你的家庭空间ID"
```

## 接口

所有请求都需要：

```http
Authorization: Bearer <APP_TOKEN>
```

### 列目录

根目录通常使用 `parentId=0`：

```bash
curl "https://<worker>/api/list?parentId=0" \
  -H "Authorization: Bearer <APP_TOKEN>"
```

返回里的文件/目录 `id` 用于后续操作。

### 查看文件

```bash
curl -L "https://<worker>/api/view?fid=<文件fid>&name=a.txt" \
  -H "Authorization: Bearer <APP_TOKEN>"
```

### 下载文件（默认 302 直链）

```bash
curl -L "https://<worker>/api/download?fid=<文件fid>&name=a.txt" \
  -H "Authorization: Bearer <APP_TOKEN>" \
  -o a.txt
```

`/api/download` 只负责获取联通云盘下载地址，然后返回 `302 Location`。文件内容由浏览器或 curl 直接向联通云盘下载，不经过 Worker 转发。

### 兼容的 Worker 转发下载

旧的转发下载接口保留为 `/api/proxy-download`，页面上不展示：

```bash
curl -L "https://<worker>/api/proxy-download?fid=<文件fid>&name=a.txt" \
  -H "Authorization: Bearer <APP_TOKEN>" \
  -o a.txt
```

### 上传文件

`directoryId` 是目标目录 ID，上传到根目录通常用 `0`：

```bash
curl -X PUT "https://<worker>/api/upload?directoryId=0&name=a.txt" \
  -H "Authorization: Bearer <APP_TOKEN>" \
  -H "Content-Type: text/plain" \
  --data-binary @a.txt
```

### 创建目录

```bash
curl -X POST "https://<worker>/api/mkdir?parentId=0&name=docs" \
  -H "Authorization: Bearer <APP_TOKEN>"
```

## 说明

联通云盘接口本身按 `fid` 和 `directoryId` 操作，不是按 `/a/b.txt` 路径操作。因此这个 Worker 第一版没有实现路径解析。使用流程是先 `/api/list` 拿到目录或文件 ID，再上传、下载或查看。

上传为了适配 Workers 简化为先读取请求体再按 8MB 分片上传，因此不适合超大文件。更大的文件需要改成浏览器端分片或 Durable Object 协调上传状态。

## 前端页面

启动后访问根路径 /，输入 APP_TOKEN 后可浏览目录、创建目录、上传、查看和下载文件。页面上的下载默认使用 `/api/download` 的 302 直链下载。

## refresh token

wopan-sdk-go 有 AppRefreshToken 和自动刷新逻辑：当 wohome 接口返回 RSP_CODE=9999 时，SDK 会调用 refresh token 获取新的 access token 后重试。当前 Workers 版也实现了同样的单次自动重试，并提供 POST /api/refresh 手动刷新接口。注意 Workers 不能自动写回 Wrangler secret，接口返回新 access_token 和 refresh_token 后，需要你更新 Cloudflare secret 或本地 .dev.vars。
