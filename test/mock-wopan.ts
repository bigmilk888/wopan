/**
 * In-memory mock of the wopan upstream protocol, for security / concurrency tests and
 * offline UI development. Implements the encrypted wohome + api-user dispatchers,
 * chunked upload2C, ranged downloads and refresh-token rotation (old refresh tokens die).
 *
 *   node test/mock-wopan.ts --port 9911      # standalone
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const CLIENT_SECRET = "XFmi9GS2hzk98jGX";
const LOGIN_CLIENT_ID = "1001000035";
const LOGIN_CLIENT_SECRET = "iELf0UL07o6I8eRK";
const IV = "wNSOYIB1k1DjY5lA";
export const MOCK_SMS_CODE = "246810";

function enc(key: string, data: unknown): string {
  const c = createCipheriv("aes-128-cbc", Buffer.from(key, "utf8"), Buffer.from(IV, "utf8"));
  return Buffer.concat([c.update(JSON.stringify(data), "utf8"), c.final()]).toString("base64");
}
function dec(key: string, data: string): any {
  const d = createDecipheriv("aes-128-cbc", Buffer.from(key, "utf8"), Buffer.from(IV, "utf8"));
  return JSON.parse(Buffer.concat([d.update(Buffer.from(data, "base64")), d.final()]).toString("utf8"));
}
const newToken = (p: string) => `${p}${randomBytes(16).toString("hex")}`;

interface Node {
  id: string;
  fid: string;
  name: string;
  type: 0 | 1;
  parent: string;
  content: Buffer;
  createTime: string;
}

export interface MockState {
  accessToken: string | null; // currently valid access token (null => every call gets 9999)
  refreshToken: string;
  calls: Record<string, number>;
  refreshCalls: number;
  failedRefreshCalls: number;
  uploadedParts: { uniqueId: string; partIndex: number; size: number; directoryId: string }[];
  lastDownloadHeaders: Record<string, string | string[] | undefined>;
}

export class MockWopan {
  server: Server;
  port = 0;
  nodes = new Map<string, Node>();
  uploads = new Map<string, { parts: Map<number, Buffer>; info: any; total: number; name: string }>();
  state: MockState;
  refreshDelayMs = 80;
  zoneDelayMs = 0;
  /** Simulated upstream speed (bytes/s) for parts sent by the Worker (boundary ----WopanWorker); 0 = instant. */
  workerUploadRate = 0;
  /** 接下来这么多次云盘调用即使令牌有效也返回 9999（真实沃盘繁忙时也会偶发 9999）。 */
  spurious9999 = 0;
  /** 刷新令牌接口一律拒绝（真实环境见过 8005「登录失败！」）。 */
  refreshRejects = false;
  /** shareId -> top-level node ids of that share */
  shares = new Map<string, string[]>();
  private seq = 1000;

  /** Registers a share of the given nodes and returns its shareId (share code is always ab12). */
  addShare(ids: string[]): string {
    const shareId = `mockshare${this.seq++}`;
    this.shares.set(shareId, ids);
    return shareId;
  }

  /** Adds a node directly (test setup). */
  addNode(parent: string, name: string, content: Buffer | null): string {
    const id = `${content ? "f" : "d"}${this.seq++}`;
    this.nodes.set(id, { id, fid: content ? `F${id}` : id, name, type: content ? 1 : 0, parent, content: content ?? Buffer.alloc(0), createTime: "2026-12-08 12:00:00" });
    return id;
  }

  private inShare(shareId: string, nodeId: string): boolean {
    const top = this.shares.get(shareId);
    if (!top) return false;
    for (let n = this.nodes.get(nodeId), i = 0; n && i < 50; n = this.nodes.get(n.parent), i++) if (top.includes(n.id)) return true;
    return false;
  }

  constructor(initialAccess = newToken("acc"), initialRefresh = newToken("ref")) {
    this.state = {
      accessToken: initialAccess, refreshToken: initialRefresh, calls: {}, refreshCalls: 0, failedRefreshCalls: 0,
      uploadedParts: [], lastDownloadHeaders: {},
    };
    this.seed();
    this.server = createServer((req, res) => {
      this.handle(req, res).catch((e) => {
        if (req.aborted && e.code === "ECONNRESET") return; // 传输中暂停或取消
        console.error("mock error", e);
        res.writeHead(500).end(String(e));
      });
    });
  }

  private seed() {
    const add = (id: string, name: string, type: 0 | 1, parent: string, content = "") =>
      this.nodes.set(id, { id, fid: type === 1 ? `F${id}` : id, name, type, parent, content: Buffer.from(content), createTime: "2026-12-01 10:00:00" });
    add("d_public", "公开资料", 0, "0");
    add("d_secret", "财务机密", 0, "0");
    add("d_team", "团队空间", 0, "0");
    add("f_hello", "hello.txt", 1, "0", "hello wopan\n");
    add("f_evil", "evil.html", 1, "0", "<script>alert(document.cookie)</script>");
    add("f_svg", "logo.svg", 1, "0", '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>');
    add("f_pub", "readme.md", 1, "d_public", "# public\n");
    add("f_salary", "salary.xlsx", 1, "d_secret", "top secret numbers");
    add("d_secret_sub", "子目录", 0, "d_secret");
    add("f_deep", "deep.txt", 1, "d_secret_sub", "deep secret");
    add("f_team", "plan.txt", 1, "d_team", "team plan");
  }

  async start(port = 0): Promise<number> {
    await new Promise<void>((r) => this.server.listen(port, "127.0.0.1", () => r()));
    this.port = (this.server.address() as { port: number }).port;
    return this.port;
  }

  stop(): Promise<void> {
    return new Promise((r) => this.server.close(() => r()));
  }

  get base(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  /** Invalidates the current access token server-side (refresh token stays valid). */
  expireAccessToken() {
    this.state.accessToken = null;
  }

  private count(key: string) {
    this.state.calls[key] = (this.state.calls[key] || 0) + 1;
  }

  private async body(req: IncomingMessage): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    return Buffer.concat(chunks);
  }

  private send(res: ServerResponse, obj: unknown) {
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(obj));
  }

  private ok(res: ServerResponse, data: unknown, key: string | null) {
    this.send(res, { STATUS: "200", RSP: { RSP_CODE: "0000", RSP_DESC: "ok", DATA: key && data !== null ? enc(key, data) : data } });
  }

  private rspFail(res: ServerResponse, code: string, desc: string) {
    this.send(res, { STATUS: "200", RSP: { RSP_CODE: code, RSP_DESC: desc } });
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url || "/", this.base);
    const path = url.pathname;

    if (path === "/__state") return this.send(res, { ...this.state, files: [...this.nodes.values()].map(({ content, ...n }) => ({ ...n, size: content.length })) });

    if (path === "/wohome/dispatcher") {
      const { header, body } = JSON.parse((await this.body(req)).toString());
      const key = header.key as string;
      this.count(key);
      const token = String(req.headers["accesstoken"] || "");
      if (!this.state.accessToken || token !== this.state.accessToken) return this.rspFail(res, "9999", "token expired");
      if (this.spurious9999 > 0) { this.spurious9999--; return this.rspFail(res, "9999", "系统繁忙"); }
      const aes = body.secretType === "clientSecret" ? CLIENT_SECRET : token.slice(0, 16);
      const p = dec(aes, body.param);
      return this.woHome(res, key, p, aes);
    }

    if (path === "/api-user/dispatcher") {
      const { header, body } = JSON.parse((await this.body(req)).toString());
      const key = header.key as string;
      this.count(key);
      const isLogin = body.clientId === LOGIN_CLIENT_ID;
      const p = dec(isLogin ? LOGIN_CLIENT_SECRET : CLIENT_SECRET, body.param);
      if (key === "AppRefreshToken") {
        await new Promise((r) => setTimeout(r, this.refreshDelayMs));
        if (this.refreshRejects) { this.state.failedRefreshCalls++; return this.rspFail(res, "8005", "登录失败！"); }
        if (p.refreshToken !== this.state.refreshToken) {
          this.state.failedRefreshCalls++;
          return this.rspFail(res, "1001", "invalid refresh token");
        }
        this.state.refreshCalls++;
        this.state.accessToken = newToken("acc");
        this.state.refreshToken = newToken("ref");
        return this.ok(res, { access_token: this.state.accessToken, refresh_token: this.state.refreshToken }, CLIENT_SECRET);
      }
      if (key === "AppQueryUser") {
        if (p.accessToken !== this.state.accessToken) return this.rspFail(res, "9999", "token expired");
        return this.ok(res, { userId: "13800001234" }, CLIENT_SECRET);
      }
      if (key === "LoginByMobileV2") {
        if (p.smsCode !== MOCK_SMS_CODE) return this.rspFail(res, "2001", "验证码错误");
        this.state.accessToken = newToken("acc");
        this.state.refreshToken = newToken("ref");
        return this.ok(res, { access_token: this.state.accessToken, refresh_token: this.state.refreshToken }, null);
      }
      return this.rspFail(res, "404", "unknown key");
    }

    if (path === "/api-user/sendMessageCodeBase") {
      this.count("sendMessageCodeBase");
      await this.body(req);
      return this.send(res, { STATUS: "200", RSP: { RSP_CODE: "0000" } });
    }

    if (path === "/openapi/client/upload2C") {
      this.count("upload2C");
      // Be as strict as a real upstream may be: a fixed-length body is required.
      if (!req.headers["content-length"] || req.headers["transfer-encoding"]) return this.send(res, { code: "1411", msg: "content-length required" });
      const raw = await this.body(req);
      if (this.workerUploadRate && String(req.headers["content-type"]).includes("----WopanWorker")) {
        await new Promise((r) => setTimeout(r, (raw.length / this.workerUploadRate) * 1000));
      }
      if (raw.length !== Number(req.headers["content-length"])) return this.send(res, { code: "1400", msg: "length mismatch" });
      const form = await new Request("http://x/", { method: "POST", headers: { "content-type": String(req.headers["content-type"]) }, body: raw }).formData();
      const token = String(form.get("accessToken"));
      if (token !== this.state.accessToken) return this.send(res, { code: "1004", msg: "token invalid" });
      const info = dec(token.slice(0, 16), String(form.get("fileInfo")));
      const uniqueId = String(form.get("uniqueId"));
      const partIndex = Number(form.get("partIndex"));
      const total = Number(form.get("totalPart"));
      const file = form.get("file") as File;
      if (file.name !== String(form.get("fileName"))) return this.send(res, { code: "1003", msg: "filename mismatch" });
      const buf = Buffer.from(await file.arrayBuffer());
      if (Number(form.get("partSize")) !== buf.length) return this.send(res, { code: "1002", msg: "partSize mismatch" });
      if (!this.nodes.has(info.directoryId) && info.directoryId !== "0") return this.send(res, { code: "1003", msg: "no such dir" });
      const up = this.uploads.get(uniqueId) || { parts: new Map(), info, total, name: String(form.get("fileName")) };
      up.parts.set(partIndex, buf);
      this.uploads.set(uniqueId, up);
      this.state.uploadedParts.push({ uniqueId, partIndex, size: buf.length, directoryId: info.directoryId });
      if (up.parts.size === total) {
        const content = Buffer.concat([...up.parts.entries()].sort((a, b) => a[0] - b[0]).map(([, b]) => b));
        if (content.length !== Number(info.fileSize)) return this.send(res, { code: "1005", msg: "size mismatch" });
        const id = `u${this.seq++}`;
        this.nodes.set(id, { id, fid: `F${id}`, name: up.name, type: 1, parent: info.directoryId, content, createTime: "2026-12-08 12:00:00" });
        this.uploads.delete(uniqueId);
        return this.send(res, { code: "0000", data: { fid: `F${id}` } });
      }
      return this.send(res, { code: "0000", data: {} });
    }

    if (path.startsWith("/dl/")) {
      this.state.lastDownloadHeaders = req.headers;
      const fid = decodeURIComponent(path.slice(4));
      const node = [...this.nodes.values()].find((n) => n.fid === fid);
      if (!node) return res.writeHead(404).end("missing");
      const type = node.name.endsWith(".html") ? "text/html" : node.name.endsWith(".svg") ? "image/svg+xml" : "application/octet-stream";
      const range = String(req.headers["range"] || "").match(/^bytes=(\d+)-(\d*)$/);
      if (range) {
        const start = Number(range[1]);
        const end = Math.min(range[2] ? Number(range[2]) : node.content.length - 1, node.content.length - 1);
        return res
          .writeHead(206, { "Content-Type": type, "Content-Range": `bytes ${start}-${end}/${node.content.length}`, "Content-Length": end - start + 1, "Set-Cookie": "upstream=leak", "X-Upstream-Secret": "leak" })
          .end(node.content.subarray(start, end + 1));
      }
      return res.writeHead(200, { "Content-Type": type, "Content-Length": node.content.length, "Accept-Ranges": "bytes", "Set-Cookie": "upstream=leak", "X-Upstream-Secret": "leak" }).end(node.content);
    }

    res.writeHead(404).end("not found");
  }

  private async woHome(res: ServerResponse, key: string, p: any, aes: string) {
    const children = (parent: string) => [...this.nodes.values()].filter((n) => n.parent === parent);
    switch (key) {
      case "QueryAllFiles": {
        const all = children(String(p.parentDirectoryId));
        const page = all.slice(p.pageNum * p.pageSize, (p.pageNum + 1) * p.pageSize);
        return this.ok(res, { files: page.map((n) => ({ id: n.id, fid: n.fid, name: n.name, type: n.type, size: n.content.length, createTime: n.createTime })) }, aes);
      }
      case "FamilyUserCurrentEncode":
        return this.ok(res, { defaultHomeId: 4242 }, aes);
      case "GetZoneInfo":
        if (this.zoneDelayMs) await new Promise((r) => setTimeout(r, this.zoneDelayMs));
        return this.ok(res, { url: this.base }, aes);
      case "CreateDirectory": {
        const id = `d${this.seq++}`;
        this.nodes.set(id, { id, fid: id, name: p.directoryName, type: 0, parent: p.parentDirectoryId, content: Buffer.alloc(0), createTime: "2026-12-08 12:00:00" });
        return this.ok(res, { id }, aes);
      }
      case "RenameFileOrDirectory": {
        const n = this.nodes.get(p.id);
        if (!n) return this.rspFail(res, "404", "not found");
        n.name = p.name;
        return this.ok(res, null, aes);
      }
      case "DeleteFile": {
        for (const id of [...p.dirList, ...p.fileList]) this.nodes.delete(id);
        return this.ok(res, null, aes);
      }
      case "MoveFile":
      case "CopyFile": {
        for (const id of [...p.dirList, ...p.fileList]) {
          const n = this.nodes.get(id);
          if (!n) continue;
          if (key === "MoveFile") n.parent = p.targetDirId;
          else {
            const cid = `c${this.seq++}`;
            this.nodes.set(cid, { ...n, id: cid, fid: n.type === 1 ? `F${cid}` : cid, parent: p.targetDirId });
          }
        }
        return this.ok(res, null, aes);
      }
      case "ShareFile":
        return this.ok(res, { shareUrl: "https://pan.wo.cn/s/mockShare", shareCode: "ab12" }, aes);
      case "ShareFileDetail": {
        const top = this.shares.get(p.shareId);
        if (!top) return this.ok(res, { files: [{ fid: "Ff_hello", name: "hello.txt", type: 1 }] }, aes);
        if (p.shareCode !== "ab12") return this.rspFail(res, "130023", "提取码错误");
        // 真实接口返回数组，字段是 fileName / fileSize
        return this.ok(res, top.map((id) => this.nodes.get(id)!).map((n) => ({ id: n.id, fid: n.fid, fileName: n.name, fileSize: n.content.length, type: n.type })), aes);
      }
      case "QueryShareFiles": {
        if (!this.inShare(p.id, String(p.directoryId)) || this.nodes.get(String(p.directoryId))?.type !== 0) return this.rspFail(res, "130013", "分享文件不存在");
        return this.ok(res, { files: children(String(p.directoryId)).map((n) => ({ id: n.id, fid: n.fid, name: n.name, type: n.type, size: n.content.length })) }, aes);
      }
      case "GetDownloadUrlV2":
        return this.ok(res, { list: p.fidList.filter((fid: string) => [...this.nodes.values()].some((n) => n.fid === fid)).map((fid: string) => ({ fid, downloadUrl: `${this.base}/dl/${encodeURIComponent(fid)}?sign=a b|c` })) }, aes);
      case "QueryCloudUsageInfo":
        return this.ok(res, { usageInfo: { byteTotalSize: 1099511627776, byteUsedSize: 12345678 }, vipLevel: "0" }, aes);
      default:
        return this.rspFail(res, "404", `unknown key ${key}`);
    }
  }
}

// Standalone mode
if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const portArg = process.argv.indexOf("--port");
  const mock = new MockWopan("acc_dev_access_token_0000000000", "ref_dev_refresh_token_000000000");
  const port = await mock.start(portArg > 0 ? Number(process.argv[portArg + 1]) : 9931);
  console.log(`mock wopan listening on http://127.0.0.1:${port}`);
  console.log(`seed WOPAN_ACCESS_TOKEN=${mock.state.accessToken}`);
  console.log(`seed WOPAN_REFRESH_TOKEN=${mock.state.refreshToken}`);
  console.log(`sms code for login: ${MOCK_SMS_CODE}`);
}
