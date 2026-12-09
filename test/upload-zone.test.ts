/**
 * Regression: without WOPAN_ZONE_URL the worker looks the upload zone up via GetZoneInfo.
 * That lookup used to be cached as a Promise shared by every request in the isolate; when the
 * request that started it was cancelled (user aborted an upload), later uploads awaited a
 * Promise bound to a dead request context and failed with 500 in production.
 *
 * Local `wrangler dev` does not propagate client aborts to the worker, so the cancellation
 * itself cannot be reproduced here. Instead this checks the invariant that prevents it:
 * concurrent cache misses each do their own lookup (no shared in-flight Promise), and only
 * the resolved URL is cached.
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { ADMIN, Client, body, startHarness, type Harness } from "./harness.ts";

let h: Harness;
let admin: Client;
const ref = (it: any) => ({ id: it.id, fid: it.fid, type: it.type, parent: it.parent, cap: it.cap });

before(async () => {
  h = await startHarness({ WOPAN_ZONE_URL: "" });
  admin = new Client(h.base);
  await admin.login(ADMIN.username, ADMIN.password);
});

after(async () => {
  await h?.stop();
});

async function uploadOne(c: Client, name: string, data: Buffer, signal?: AbortSignal): Promise<Response> {
  const root = (await body(await c.get("/api/me"))).root;
  const init = await body(await c.post("/api/upload/init", { dir: ref(root), fileName: name, fileSize: data.length }));
  return fetch(`${h.base}/api/upload/part?part=1`, {
    method: "POST",
    body: data,
    signal,
    headers: { Cookie: c.cookie, "X-Upload-Session": init.session, "X-Wopan-Request": "1", "Content-Type": "application/octet-stream" },
  });
}

describe("上传区域查询（GetZoneInfo）", () => {
  it("并发上传各自查询区域，不共享进行中的 Promise；结果缓存后复用", async () => {
    h.mock.zoneDelayMs = 300;
    const N = 4;
    const results = await Promise.all(
      Array.from({ length: N }, (_, i) => uploadOne(admin, `zone-${i}.bin`, Buffer.from(`payload-${i}`))),
    );
    for (const r of results) assert.equal(r.status, 200, await r.clone().text());
    for (let i = 0; i < N; i++) {
      const node = [...h.mock.nodes.values()].find((n) => n.name === `zone-${i}.bin`);
      assert.ok(node, `zone-${i}.bin 已到达上游`);
      assert.equal(node.content.toString(), `payload-${i}`);
    }
    assert.equal(h.mock.state.calls.GetZoneInfo, N, "每个并发请求都自己查询（旧实现只查 1 次，共享 Promise）");

    h.mock.zoneDelayMs = 0;
    const again = await uploadOne(admin, "cached.bin", Buffer.from("cached"));
    assert.equal(again.status, 200, await again.clone().text());
    assert.equal(h.mock.state.calls.GetZoneInfo, N, "解析出的区域地址被缓存复用");
  });
});

describe("分片传输", () => {
  const PART = 8 * 1024 * 1024;
  const make = (size: number, seed: number) => {
    const b = Buffer.alloc(size);
    for (let i = 0; i < size; i++) b[i] = (i * 29 + seed) & 0xff;
    return b;
  };
  async function init(name: string, size: number) {
    const root = (await body(await admin.get("/api/me"))).root;
    return body(await admin.post("/api/upload/init", { dir: ref(root), fileName: name, fileSize: size }));
  }
  const sendPart = (session: string, i: number, payload: BodyInit, extra: Record<string, string> = {}, init: RequestInit = {}) =>
    fetch(`${h.base}/api/upload/part?part=${i}`, {
      method: "POST",
      body: payload,
      headers: { Cookie: admin.cookie, "X-Upload-Session": session, "X-Wopan-Request": "1", "Content-Type": "application/octet-stream", ...extra },
      ...init,
    });

  it("前面的分片乱序并发上传，最后一片单独上传，内容完整", async () => {
    const size = 3 * PART + 12345;
    const data = make(size, 3);
    const s = await init("并发分片.bin", size);
    assert.equal(s.totalPart, 4);
    const slice = (i: number) => data.subarray((i - 1) * PART, Math.min(i * PART, size));
    const rs = await Promise.all([3, 1, 2].map((i) => sendPart(s.session, i, slice(i))));
    for (const r of rs) assert.equal(r.status, 200, await r.clone().text());
    const last = await sendPart(s.session, 4, slice(4));
    assert.equal(last.status, 200, await last.clone().text());
    assert.equal((await body(last)).done, true);
    const node = [...h.mock.nodes.values()].find((n) => n.name === "并发分片.bin");
    assert.ok(node);
    assert.ok(node.content.equals(data), "内容逐字节一致");
  });

  it("断点续传：同一上传会话隔一段时间补传剩余分片，重复补传已完成的分片也无妨", async () => {
    const size = 2 * PART + 777;
    const data = make(size, 21);
    const s = await init("续传.bin", size);
    const slice = (i: number) => data.subarray((i - 1) * PART, Math.min(i * PART, size));
    for (const i of [1, 3]) assert.equal((await sendPart(s.session, i, slice(i))).status, 200);
    assert.ok(![...h.mock.nodes.values()].some((n) => n.name === "续传.bin"), "缺分片时不应生成文件");
    await new Promise((r) => setTimeout(r, 1500)); // 模拟页面刷新后的间隔
    assert.equal((await sendPart(s.session, 1, slice(1))).status, 200, "已完成的分片重传");
    assert.equal((await sendPart(s.session, 2, slice(2))).status, 200);
    const node = [...h.mock.nodes.values()].find((n) => n.name === "续传.bin");
    assert.ok(node, "补齐后生成文件");
    assert.ok(node.content.equals(data), "内容逐字节一致");
  });

  it("没有 Content-Length（分块传输）时回退为缓冲校验，仍然正确", async () => {
    const data = make(5000, 9);
    const s = await init("chunked.bin", data.length);
    const stream = new ReadableStream({ start(c) { c.enqueue(data.subarray(0, 2000)); c.enqueue(data.subarray(2000)); c.close(); } });
    const r = await sendPart(s.session, 1, stream as any, {}, { duplex: "half" } as any);
    assert.equal(r.status, 200, await r.clone().text());
    const node = [...h.mock.nodes.values()].find((n) => n.name === "chunked.bin");
    assert.ok(node?.content.equals(data));

    const s2 = await init("chunked-short.bin", 5000);
    const short = new ReadableStream({ start(c) { c.enqueue(data.subarray(0, 4000)); c.close(); } });
    const r2 = await sendPart(s2.session, 1, short as any, {}, { duplex: "half" } as any);
    assert.equal(r2.status, 400, "分块传输长度不符 → 400");
  });

  it("特殊字符文件名在 multipart 中正确转义", async () => {
    const name = "分号;等号=与%号 名(1).txt";
    const data = Buffer.from("hello multipart");
    const s = await init(name, data.length);
    const r = await sendPart(s.session, 1, data);
    assert.equal(r.status, 200, await r.clone().text());
    const node = [...h.mock.nodes.values()].find((n) => n.content.equals(data));
    assert.ok(node, "内容到达上游");
    assert.equal(node.name, name, "文件名原样到达");
  });
});
