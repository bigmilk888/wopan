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
