/**
 * Multi-user concurrency: simultaneous reads, uploads and downloads, and the wopan token
 * refresh race (refresh tokens rotate, so concurrent refreshes must collapse into one).
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { ADMIN, Client, body, qs, startHarness, type Harness } from "./harness.ts";

let h: Harness;
const clients: Client[] = [];
const PW = "Str0ng-Test-Password";
const ref = (it: any) => ({ id: it.id, fid: it.fid, type: it.type, parent: it.parent, cap: it.cap });

before(async () => {
  h = await startHarness();
  const admin = new Client(h.base);
  await admin.login(ADMIN.username, ADMIN.password);
  clients.push(admin);
  for (let i = 0; i < 5; i++) {
    const created = await body(await admin.post("/api/admin/users", { username: `user${i}`, role: "editor" }));
    const c = new Client(h.base);
    assert.equal((await c.login(`user${i}`, created.password)).status, 200);
    assert.equal((await c.post("/api/me/password", { oldPassword: created.password, newPassword: PW })).status, 200);
    clients.push(c);
  }
});

after(async () => {
  await h?.stop();
});

describe("并发", () => {
  it("令牌过期时，多人并发请求只触发一次上游刷新，且全部成功", async () => {
    const roots = await Promise.all(clients.map(async (c) => (await body(await c.get("/api/me"))).root));
    h.mock.expireAccessToken();
    const results = await Promise.all(
      Array.from({ length: 30 }, (_, i) => clients[i % clients.length].get(`/api/list?${qs(roots[i % clients.length])}`)),
    );
    assert.deepEqual(results.map((r) => r.status), Array(30).fill(200));
    assert.equal(h.mock.state.refreshCalls, 1, "只刷新一次");
    assert.equal(h.mock.state.failedRefreshCalls, 0, "没有因 refresh token 被轮换而失败的刷新");

    // Second expiry cycle also works.
    h.mock.expireAccessToken();
    const again = await Promise.all(clients.map((c, i) => c.get(`/api/list?${qs(roots[i])}`)));
    assert.deepEqual(again.map((r) => r.status), Array(clients.length).fill(200));
    assert.equal(h.mock.state.refreshCalls, 2);
  });

  it("多人同时分片上传到同一目录，互不干扰、数据完整", async () => {
    const files = await Promise.all(
      clients.map(async (c, idx) => {
        const root = (await body(await c.get("/api/me"))).root;
        const size = 8 * 1024 * 1024 + 1000 * (idx + 1);
        const data = Buffer.alloc(size, idx + 65);
        const name = `concurrent-${idx}.bin`;
        const init = await body(await c.post("/api/upload/init", { dir: ref(root), fileName: name, fileSize: size }));
        for (let p = 1; p <= init.totalPart; p++) {
          const chunk = data.subarray((p - 1) * init.partSize, Math.min(p * init.partSize, size));
          const r = await c.req("POST", `/api/upload/part?part=${p}`, { body: chunk, headers: { "X-Upload-Session": init.session, "Content-Type": "application/octet-stream" } });
          assert.equal(r.status, 200);
        }
        return { name, data };
      }),
    );
    for (const f of files) {
      const node = [...h.mock.nodes.values()].find((n) => n.name === f.name);
      assert.ok(node?.content.equals(f.data), f.name);
    }
  });

  it("多人同时下载/预览", async () => {
    const reqs = await Promise.all(
      clients.map(async (c) => {
        const root = (await body(await c.get("/api/me"))).root;
        const list = await body(await c.get(`/api/list?${qs(root)}`));
        const f = list.items.find((i: any) => i.name === "hello.txt");
        return Promise.all(Array.from({ length: 4 }, () => c.get(`/api/file/view?${qs(f, { name: f.name })}`).then((r) => r.text())));
      }),
    );
    for (const texts of reqs) for (const t of texts) assert.equal(t, "hello wopan\n");
  });
});
