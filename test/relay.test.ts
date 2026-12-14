/**
 * Upload relay (relay/server.mjs) against the real Worker (wrangler dev) and the mock 沃盘:
 * auth of the prepare endpoint, session/size/origin checks, mixed Worker+relay uploads,
 * bandwidth cap and busy handling.
 */
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
// @ts-ignore -- plain ESM module without types
import { Usage, createRelay, fetchPanelUsage, loadConfig, parsePanelBw, readNicBytes } from "../relay/server.mjs";
import { ADMIN, Client, body, startHarness, type Harness } from "./harness.ts";

const SECRET = "relay-secret-0123456789abcdef0123456789";
const ORIGIN = "https://pan.example.test";
const PART = 8 * 1024 * 1024;
const PW = "Str0ng-Test-Password";

let h: Harness;
let admin: Client;
const relays: { server: any; url: string; cfg: any; stats: any }[] = [];
const ref = (it: any) => ({ id: it.id, fid: it.fid, type: it.type, parent: it.parent, cap: it.cap });

async function startRelay(overrides: Record<string, unknown> = {}) {
  const cfg = {
    workerUrl: "", secret: SECRET, origins: new Set([ORIGIN]),
    rateBytes: 1000 * 125000, maxActive: 8, maxPerUser: 8, maxQueue: 16, queueWaitMs: 15000, idleMs: 30000,
    host: "127.0.0.1", port: 0, ...overrides,
  };
  const r = createRelay(cfg);
  await new Promise<void>((res) => r.server.listen(0, "127.0.0.1", () => res()));
  const entry = { server: r.server, url: `http://127.0.0.1:${(r.server.address() as AddressInfo).port}`, cfg, stats: r.stats };
  relays.push(entry);
  return entry;
}

let main: Awaited<ReturnType<typeof startRelay>>;

before(async () => {
  main = await startRelay();
  h = await startHarness({ RELAY_URL: main.url, RELAY_SECRET: SECRET, WOPAN_ZONE_URL: "" });
  for (const r of relays) r.cfg.workerUrl = h.base;
  admin = new Client(h.base);
  await admin.login(ADMIN.username, ADMIN.password);
});

after(async () => {
  for (const r of relays) r.server.close();
  await h?.stop();
});

const make = (size: number, seed: number) => {
  const b = Buffer.alloc(size);
  for (let i = 0; i < size; i++) b[i] = (i * 37 + seed) & 0xff;
  return b;
};

async function init(c: Client, name: string, size: number) {
  const root = (await body(await c.get("/api/me"))).root;
  const r = await c.post("/api/upload/init", { dir: ref(root), fileName: name, fileSize: size });
  assert.equal(r.status, 200, await r.clone().text());
  return body(r);
}

const viaRelay = (relayUrl: string, session: string, part: number, data: BodyInit, headers: Record<string, string> = {}, extra: RequestInit = {}) =>
  fetch(`${relayUrl}/part?part=${part}`, { method: "POST", body: data, headers: { Origin: ORIGIN, "X-Upload-Session": session, "Content-Type": "application/octet-stream", ...headers }, ...extra });

const viaWorker = (c: Client, session: string, part: number, data: Buffer) =>
  c.req("POST", `/api/upload/part?part=${part}`, { body: data, headers: { "X-Upload-Session": session, "Content-Type": "application/octet-stream" } });

const node = (name: string) => [...h.mock.nodes.values()].find((n) => n.name === name);

describe("上传中转", () => {
  it("配置中转后首页 CSP 自动放行中转地址（地址不写在 _headers 里）", async () => {
    for (const path of ["/", "/index.html"]) {
      const csp = (await fetch(`${h.base}${path}`)).headers.get("content-security-policy") || "";
      assert.ok(csp.includes(`connect-src 'self' ${new URL(main.url).origin};`), csp);
    }
    const other = (await fetch(`${h.base}/app.js`)).headers.get("content-security-policy") || "";
    assert.ok(other.includes("connect-src 'self';"));
  });

  it("首页高速流量：/api/traffic 需要登录，经 Worker 读取中转用量，不泄露中转密钥", async () => {
    assert.equal((await new Client(h.base).get("/api/traffic")).status, 401);
    const res = await admin.get("/api/traffic");
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.ok(!text.includes(SECRET));
    const t = JSON.parse(text);
    assert.equal(t.configured, true);
    assert.equal(t.available, true);
    assert.equal(t.partHeader, true);
    assert.equal(t.quotaBytes, 0); // 测试中转未设上限
    assert.equal(typeof t.usedBytes, "number");
    assert.match(t.resetsAt, /^\d{4}-\d{2}-01T00:00:00\.000Z$/);
  });

  it("upload/init 返回中转地址", async () => {
    const s = await init(admin, "probe.bin", 10);
    assert.equal(s.relay, main.url);
  });

  it("同目录批量初始化按顺序返回独立会话，单个错误不影响其余文件", async () => {
    const dir = ref((await body(await admin.get("/api/me"))).root);
    const files = [
      { fileName: "batch-a.txt", fileSize: 3 },
      { fileName: "empty", fileSize: 0 },
      { fileName: "batch-b.txt", fileSize: 5 },
    ];
    const path = "/api/upload/init-batch";
    for (const invalid of [[], Array(17).fill(files[0])]) {
      assert.equal((await admin.post(path, { dir, files: invalid })).status, 400);
    }
    const response = await admin.post(path, { dir, files });
    assert.equal(response.status, 200);
    const { results: [a, error, b] } = await body(response);
    assert.equal(error.code, "empty_file");
    assert.equal(a.relay, main.url);
    assert.notEqual(a.session, b.session);
    assert.equal((await viaWorker(admin, a.session, 1, Buffer.from("abc"))).status, 200);
    assert.equal((await viaRelay(main.url, b.session, 1, Buffer.from("12345"))).status, 200);
    assert.equal(node("batch-a.txt")?.content.toString(), "abc");
    assert.equal(node("batch-b.txt")?.content.toString(), "12345");
  });

  it("固定中转 URL 支持分片序号头，并拒绝与旧参数冲突的请求", async () => {
    const s = await init(admin, "header-part.bin", 4);
    const headers = { Origin: ORIGIN, "X-Upload-Session": s.session, "X-Upload-Part": "1" };
    const options = await fetch(main.url + "/part", { method: "OPTIONS", headers: { Origin: ORIGIN } });
    assert.match(options.headers.get("access-control-allow-headers") || "", /X-Upload-Part/i);
    const request = { method: "POST", headers, body: Buffer.from("data") };
    assert.equal((await fetch(main.url + "/part?part=2", request)).status, 400);
    assert.equal((await fetch(main.url + "/part", request)).status, 200);
    assert.equal(node("header-part.bin")?.content.toString(), "data");
  });

  it("全部分片走中转（并发、乱序），内容完整，且不消耗 Worker 分片请求", async () => {
    const size = 2 * PART + 4321;
    const data = make(size, 1);
    const s = await init(admin, "relay-all.bin", size);
    const before = h.mock.state.uploadedParts.length;
    const slice = (i: number) => data.subarray((i - 1) * PART, Math.min(i * PART, size));
    const rs = await Promise.all([3, 1, 2].map((i) => viaRelay(main.url, s.session, i, slice(i))));
    for (const r of rs) assert.equal(r.status, 200, await r.clone().text());
    assert.equal(rs[0].headers.get("access-control-allow-origin"), ORIGIN);
    assert.ok(node("relay-all.bin")?.content.equals(data), "内容逐字节一致");
    assert.equal(h.mock.state.uploadedParts.length - before, 3);
  });

  it("同一文件一部分走 Worker、一部分走中转，内容完整", async () => {
    const size = 2 * PART + 99;
    const data = make(size, 7);
    const s = await init(admin, "mixed.bin", size);
    const slice = (i: number) => data.subarray((i - 1) * PART, Math.min(i * PART, size));
    const [a, b, c] = await Promise.all([viaWorker(admin, s.session, 1, slice(1)), viaRelay(main.url, s.session, 2, slice(2)), viaRelay(main.url, s.session, 3, slice(3))]);
    for (const r of [a, b, c]) assert.equal(r.status, 200, await r.clone().text());
    assert.ok(node("mixed.bin")?.content.equals(data));
  });

  it("prepare 接口：没有或错误的中转密钥 → 401，不返回云盘令牌", async () => {
    const s = await init(admin, "secret.bin", 10);
    for (const auth of [undefined, "Bearer wrong-secret-0123456789abcdef0123456789", `Bearer ${SECRET}x`]) {
      const r = await fetch(`${h.base}/api/relay/prepare`, { method: "POST", headers: { "Content-Type": "application/json", ...(auth ? { Authorization: auth } : {}) }, body: JSON.stringify({ session: s.session }) });
      assert.equal(r.status, 401);
      assert.ok(!(await r.text()).includes(h.mock.state.accessToken!));
    }
    const ok = await fetch(`${h.base}/api/relay/prepare`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${SECRET}` }, body: JSON.stringify({ session: s.session }) });
    assert.equal(ok.status, 200);
    const tampered = s.session.slice(0, -2) + (s.session.endsWith("A") ? "BB" : "AA");
    const bad = await fetch(`${h.base}/api/relay/prepare`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${SECRET}` }, body: JSON.stringify({ session: tampered }) });
    assert.equal(bad.status, 403);
  });

  it("中转校验：会话无效 403、大小不符 400、没有 Content-Length 411、序号越界 400", async () => {
    const s = await init(admin, "checks.bin", 1000);
    assert.equal((await viaRelay(main.url, "x.y", 1, Buffer.alloc(1000))).status, 403);
    assert.equal((await viaRelay(main.url, s.session, 1, Buffer.alloc(999))).status, 400);
    assert.equal((await viaRelay(main.url, s.session, 1, Buffer.alloc(1001))).status, 400);
    assert.equal((await viaRelay(main.url, s.session, 2, Buffer.alloc(1000))).status, 400);
    const stream = new ReadableStream({ start(c) { c.enqueue(new Uint8Array(1000)); c.close(); } });
    assert.equal((await viaRelay(main.url, s.session, 1, stream as any, {}, { duplex: "half" } as any)).status, 411);
    assert.equal(node("checks.bin"), undefined, "没有任何内容到达上游");
  });

  it("跨域：只允许配置的站点", async () => {
    const pre = await fetch(`${main.url}/part?part=1`, { method: "OPTIONS", headers: { Origin: ORIGIN, "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "x-upload-session,content-type" } });
    assert.equal(pre.status, 204);
    assert.equal(pre.headers.get("access-control-allow-origin"), ORIGIN);
    const evil = await fetch(`${main.url}/part?part=1`, { method: "OPTIONS", headers: { Origin: "https://evil.example", "Access-Control-Request-Method": "POST" } });
    assert.equal(evil.status, 403);
    assert.equal(evil.headers.get("access-control-allow-origin"), null);
    const s = await init(admin, "evil.bin", 10);
    const r = await viaRelay(main.url, s.session, 1, Buffer.alloc(10), { Origin: "https://evil.example" });
    assert.equal(r.status, 403);
  });

  it("账号被禁用后，它的上传会话不能再通过中转上传", async () => {
    const created = await body(await admin.post("/api/admin/users", { username: "relayuser", role: "editor" }));
    const u = new Client(h.base);
    await u.login("relayuser", created.password);
    assert.equal((await u.post("/api/me/password", { oldPassword: created.password, newPassword: PW })).status, 200);
    const s = await init(u, "disabled.bin", 10);
    assert.equal((await admin.req("PATCH", `/api/admin/users/${created.user?.id ?? created.id}`, { json: { disabled: true } })).status, 200);
    await new Promise((r) => setTimeout(r, 200));
    const r = await viaRelay(main.url, s.session, 1, Buffer.alloc(10));
    assert.equal(r.status, 403, await r.clone().text());
  });
});

describe("中转限速与繁忙", () => {
  it("总带宽不超过上限（8 Mbps ≈ 1 MB/s）", async () => {
    const slow = await startRelay({ rateBytes: 8 * 125000 });
    slow.cfg.workerUrl = h.base;
    const size = 3 * 1024 * 1024;
    const s = await init(admin, "throttled.bin", size);
    const t = Date.now();
    const r = await viaRelay(slow.url, s.session, 1, make(size, 3));
    const secs = (Date.now() - t) / 1000;
    assert.equal(r.status, 200, await r.clone().text());
    assert.ok(secs >= 2.5, `3 MB 用了 ${secs.toFixed(2)}s，应受 1 MB/s 限制`);
    assert.ok(node("throttled.bin")?.content.equals(make(size, 3)));
  });

  it("并发占满且不排队时返回 503 relay_busy（前端据此改走 Worker）", async () => {
    const tight = await startRelay({ rateBytes: 4 * 125000, maxActive: 1, maxQueue: 0 });
    tight.cfg.workerUrl = h.base;
    const size = 1024 * 1024;
    const s1 = await init(admin, "busy-1.bin", size);
    const s2 = await init(admin, "busy-2.bin", size);
    const first = viaRelay(tight.url, s1.session, 1, make(size, 1));
    await new Promise((r) => setTimeout(r, 300));
    const second = await viaRelay(tight.url, s2.session, 1, make(size, 2));
    assert.equal(second.status, 503);
    assert.equal((await second.json()).code, "relay_busy");
    assert.equal((await first).status, 200);
  });

  it("月流量：按进+出统计并写盘，达到上限后返回 503 relay_quota，重启后仍保留", async () => {
    const usageFile = join(mkdtempSync(join(tmpdir(), "relay-usage-")), "usage.json");
    const size = 1024 * 1024;
    // 上限 3 MB：一片 1 MB 记 2 MB（进+出），第二片前已用 2 MB < 3 MB 仍可传，之后 4 MB ≥ 3 MB 拒收
    const q = await startRelay({ monthlyBytes: 3e6, resetDay: 1, usageFile });
    q.cfg.workerUrl = h.base;
    const files = await Promise.all([1, 2, 3].map((k) => init(admin, `quota-${k}.bin`, size)));
    assert.equal((await viaRelay(q.url, files[0].session, 1, make(size, 1))).status, 200);
    assert.equal((await viaRelay(q.url, files[1].session, 1, make(size, 2))).status, 200);
    const third = await viaRelay(q.url, files[2].session, 1, make(size, 3));
    assert.equal(third.status, 503);
    assert.equal((await third.json()).code, "relay_quota");
    const health = await (await fetch(`${q.url}/health`, { headers: { Authorization: `Bearer ${SECRET}` } })).json();
    assert.equal(health.usage.exceeded, true);
    assert.equal(health.usage.usedBytes, 4 * size, "两片各 1 MB，进+出共 4 MB；被拒的第三片不计");
    await new Promise<void>((r) => q.server.close(() => r()));
    const saved = JSON.parse(readFileSync(usageFile, "utf8"));
    assert.equal(saved.bytes, 4 * size);
    const again = new Usage({ monthlyBytes: 3e6, resetDay: 1, usageFile });
    assert.equal(again.bytes, 4 * size, "重启后读回本月用量");
    assert.ok(again.exceeded());
  });

  it("鉴权：测速和详细状态需要中转密钥，公开 /health 只返回 ok", async () => {
    const data = Buffer.alloc(64 * 1024);
    const noAuth = await fetch(`${main.url}/speedtest`, { method: "POST", body: data });
    assert.equal(noAuth.status, 404);
    const wrong = await fetch(`${main.url}/speedtest`, { method: "POST", body: data, headers: { Authorization: `Bearer ${SECRET.slice(0, -1)}x` } });
    assert.equal(wrong.status, 404);
    const ok = await fetch(`${main.url}/speedtest`, { method: "POST", body: data, headers: { Authorization: `Bearer ${SECRET}` } });
    assert.equal(ok.status, 200);
    assert.deepEqual(await (await fetch(`${main.url}/health`)).json(), { ok: true });
    const full = await (await fetch(`${main.url}/health`, { headers: { Authorization: `Bearer ${SECRET}` } })).json();
    assert.ok("usage" in full && "active" in full);
  });

  it("防滥用：格式不对的会话不问 Worker 直接 403；同一 IP 无效会话过多被封 429，其他 IP 不受影响", async () => {
    const r = await startRelay({});
    r.cfg.workerUrl = "http://127.0.0.1:9"; // 若去问 Worker 会得到 502，而不是 403
    const ip = { "CF-Connecting-IP": "203.0.113.7" };
    for (let k = 0; k < 20; k++) {
      const res = await viaRelay(r.url, `garbage-${k}`, 1, Buffer.alloc(10), ip);
      assert.equal(res.status, 403);
    }
    const blocked = await viaRelay(r.url, "x".repeat(40) + "." + "y".repeat(43), 1, Buffer.alloc(10), ip);
    assert.equal(blocked.status, 429);
    const other = await viaRelay(r.url, "bad", 1, Buffer.alloc(10), { "CF-Connecting-IP": "203.0.113.8" });
    assert.equal(other.status, 403);
  });

  it("防滥用：Worker 拒绝过的会话 10 分钟内不再重复询问 Worker", async () => {
    const s = await init(admin, "neg.bin", 1000);
    const forged = s.session.slice(0, -2) + (s.session.endsWith("A") ? "BB" : "AA");
    const r = await startRelay({});
    r.cfg.workerUrl = h.base;
    assert.equal((await viaRelay(r.url, forged, 1, Buffer.alloc(1000))).status, 403);
    r.cfg.workerUrl = "http://127.0.0.1:9";
    assert.equal((await viaRelay(r.url, forged, 1, Buffer.alloc(1000))).status, 403, "第二次没有再问 Worker（否则是 502）");
  });

  it("月流量：到重置日换新周期", () => {
    const u = new Usage({ monthlyBytes: 1e9, resetDay: 15, usageFile: "" });
    assert.equal(u.periodOf(new Date(Date.UTC(2026, 11, 14))), "2026-11");
    assert.equal(u.periodOf(new Date(Date.UTC(2026, 11, 15))), "2026-12");
    assert.equal(u.periodOf(new Date(Date.UTC(2026, 0, 3))), "2025-12");
  });

  it("月流量（网卡口径）：按服务器网卡进+出统计，含中转停止期间的流量；重启后不丢；上传字节不重复计算", () => {
    const dir = mkdtempSync(join(tmpdir(), "wopan-nic-"));
    const nicFile = join(dir, "dev");
    const bootFile = join(dir, "boot");
    const usageFile = join(dir, "usage.json");
    const dev = (rx: number, tx: number, loRx = 999) => writeFileSync(nicFile,
      "Inter-|   Receive |  Transmit\n face |bytes packets errs drop fifo frame compressed multicast|bytes packets\n" +
      `    lo: ${loRx} 1 0 0 0 0 0 0 ${loRx} 1 0 0 0 0 0 0\n` +
      `  eth0: ${rx} 10 0 0 0 0 0 0 ${tx} 10 0 0 0 0 0 0\n`);
    const cfg = { monthlyBytes: 10_000, resetDay: 1, usageFile, usageSource: "nic", nicFile, bootFile };
    dev(1000, 500);
    writeFileSync(bootFile, "boot-a");
    assert.equal(readNicBytes(nicFile), 1500); // 不含 lo
    let u = new Usage(cfg);
    assert.equal(u.toJSON().usedBytes, 0); // 首次运行从现在开始计
    dev(3000, 1500, 5e9); // 进 2000 + 出 1000；lo 再多也不算
    u.add(123_456); // 网卡口径下上传路径的计数被忽略，避免重复
    u.sample(true);
    assert.equal(u.toJSON().usedBytes, 3000);
    u.save();
    dev(4000, 2000); // 中转停止期间又走了 1500
    u = new Usage(cfg);
    assert.equal(u.toJSON().usedBytes, 4500);
    u.save();
    writeFileSync(bootFile, "boot-b"); // 服务器重启：计数器从 0 开始
    dev(700, 300);
    u = new Usage(cfg);
    assert.equal(u.toJSON().usedBytes, 5500);
    dev(5200, 4800); // 超过额度
    u.sample(true);
    assert.equal(u.exceeded(), true);
  });

  it("月流量（服务商 API 校准）：解析 JSON/XML，以服务商已用量为准，之后网卡增量接着累加；请求不带出密钥以外的东西", async () => {
    assert.deepEqual(parsePanelBw('{"status":"success","bw":"2147483648000,7000000000,2140483648000,0"}'), { total: 2147483648000, used: 7e9 });
    assert.deepEqual(parsePanelBw("<ctrl><status>success</status><bw>100,40,60,40</bw></ctrl>"), { total: 100, used: 40 });
    assert.throws(() => parsePanelBw('<?xml version="1.0"?><ctrl><status>error</status><statusmsg>Invalid key or hash</statusmsg></ctrl>'), /Invalid key or hash/);
    assert.throws(() => parsePanelBw('{"status":"success"}'), /no bandwidth/);

    let sent: URLSearchParams | null = null;
    const fakeFetch = async (_url: string, init: { body: URLSearchParams }) => {
      sent = init.body;
      return new Response('{"status":"success","bw":"2147483648000,8000,2147483640000,0"}');
    };
    const panel = await fetchPanelUsage({ panelUrl: "https://panel.example.com/api/client/command.php", panelKey: "k", panelHash: "h" }, fakeFetch as never);
    assert.equal(panel.used, 8000);
    assert.equal(sent!.get("action"), "info");
    assert.equal(sent!.get("bw"), "1");

    const dir = mkdtempSync(join(tmpdir(), "wopan-panel-"));
    const nicFile = join(dir, "dev");
    const dev = (rx: number, tx: number) => writeFileSync(nicFile, `h\nh\n  eth0: ${rx} 1 0 0 0 0 0 0 ${tx} 1 0 0 0 0 0 0\n`);
    dev(100, 100);
    writeFileSync(join(dir, "boot"), "b");
    const u = new Usage({ monthlyBytes: 1e6, resetDay: 1, usageFile: join(dir, "u.json"), usageSource: "nic", nicFile, bootFile: join(dir, "boot") });
    dev(600, 600); // 本地数到 1000
    u.syncPanel(panel); // 服务商说 8000 → 以它为准
    assert.equal(u.toJSON().usedBytes, 8000);
    dev(700, 800); // 之后又走了 300
    u.sample(true);
    const j = u.toJSON();
    assert.equal(j.usedBytes, 8300);
    assert.equal(j.source, "panel+nic");
    assert.ok(j.panelSyncedAt);
  });

  it("服务商 API：额度 = 服务商总量 − 50 GiB 余量，重启后沿用；key/hash 只从 systemd 加密凭据读取，环境变量里的不认", () => {
    const GiB = 1024 ** 3;
    const dir = mkdtempSync(join(tmpdir(), "wopan-reserve-"));
    const cfg = { monthlyBytes: 2089e9, resetDay: 1, usageFile: join(dir, "u.json"), usageSource: "app", panelEnabled: true, panelReserveBytes: 50 * GiB };
    let u = new Usage(cfg);
    u.syncPanel({ total: 2000 * GiB, used: 10 * GiB });
    let j = u.toJSON();
    assert.equal(j.quotaBytes, 1950 * GiB); // 1.95 TB 的套餐显示为 1.9 TB
    assert.equal(j.quotaBytes - j.usedBytes, 1940 * GiB);
    u.save();
    u = new Usage(cfg); // 重启后、首次同步前也用服务商总量算额度
    assert.equal(u.toJSON().quotaBytes, 1950 * GiB);
    u.syncPanel({ total: 2000 * GiB, used: 1951 * GiB });
    assert.equal(u.exceeded(), true); // 进入 50 GiB 余量就算用完

    const creds = mkdtempSync(join(tmpdir(), "wopan-creds-"));
    writeFileSync(join(creds, "panel-api-key"), "cred-key\n");
    writeFileSync(join(creds, "panel-api-hash"), "cred-hash");
    const base = { WORKER_URL: "https://w.example.com", RELAY_SECRET: "x".repeat(40), ALLOWED_ORIGINS: "https://w.example.com", RELAY_PANEL_API_URL: "https://panel.example.com/api/client/command.php" };
    const c1 = loadConfig({ ...base, CREDENTIALS_DIRECTORY: creds, RELAY_PANEL_API_KEY: "env-key" });
    assert.equal(c1.panelKey, "cred-key");
    assert.equal(c1.panelHash, "cred-hash");
    assert.equal(c1.panelReserveBytes, 50 * GiB);
    const c2 = loadConfig({ ...base, RELAY_PANEL_API_KEY: "env-key", RELAY_PANEL_API_HASH: "env-hash" });
    assert.equal(c2.panelKey, "");
    assert.equal(c2.panelHash, "");
  });
});
