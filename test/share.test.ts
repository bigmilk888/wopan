/**
 * 分享解析：单文件直接给直链；文件夹 / 多文件列出文件，子文件夹按需列，每个文件用签名令牌取链接。
 * （联通的打包下载 packdown 已不可用，只返回内容为 0 字节的空壳 zip。）
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { ADMIN, Client, body, startHarness, type Harness } from "./harness.ts";

let h: Harness;
let admin: Client;
let viewer: Client;
let shareId = "";
let singleShare = "";
const content = { a: Buffer.from("root file A"), b: Buffer.alloc(300_000, 7), c: Buffer.from("deep c 文件") };
const shareUrl = (id: string) => `https://pan.wo.cn/share?shareId=${id}&shareCode=ab12`;

before(async () => {
  h = await startHarness();
  admin = new Client(h.base);
  assert.equal((await admin.login(ADMIN.username, ADMIN.password)).status, 200);
  const created = await body(await admin.post("/api/admin/users", { username: "viewer9", role: "viewer" }));
  viewer = new Client(h.base);
  assert.equal((await viewer.login("viewer9", created.password)).status, 200);
  assert.equal((await viewer.post("/api/me/password", { oldPassword: created.password, newPassword: "Str0ng-Test-Password" })).status, 200);

  // 别人的分享：顶层 1 个文件夹 + 1 个文件；文件夹里有文件、子文件夹、空文件夹
  const m = h.mock;
  const top = m.addNode("other-root", "旅行", null);
  m.addNode(top, "b.bin", content.b);
  const sub = m.addNode(top, "第二层", null);
  m.addNode(sub, "c.txt", content.c);
  m.addNode(top, "空的", null);
  const a = m.addNode("other-root", "a.txt", content.a);
  shareId = m.addShare([top, a]);
  singleShare = m.addShare([a]);
});

after(async () => {
  await h?.stop();
});

async function walk(c: Client, share: string, items: any[], prefix = ""): Promise<Record<string, any>> {
  const out: Record<string, any> = {};
  for (const it of items) {
    if (it.type === 0) {
      out[`${prefix}${it.name}/`] = "dir";
      const r = await c.get(`/api/resolve/dir?s=${encodeURIComponent(share)}&id=${encodeURIComponent(it.id)}`);
      assert.equal(r.status, 200);
      Object.assign(out, await walk(c, share, (await body(r)).items, `${prefix}${it.name}/`));
    } else out[prefix + it.name] = it;
  }
  return out;
}

describe("分享解析", () => {
  it("单个文件的分享：直接返回直链", async () => {
    const d = await body(await viewer.post("/api/resolve", { url: shareUrl(singleShare) }));
    assert.equal(d.name, "a.txt");
    assert.equal(d.packed, false);
    assert.match(d.url, /\/dl\//);
  });

  it("文件夹分享：列出顶层，子文件夹逐级列全，不再调用打包接口", async () => {
    const d = await body(await viewer.post("/api/resolve", { url: shareUrl(shareId) }));
    assert.equal(d.multi, true);
    assert.equal(d.name, "旅行 等 2 项");
    const tree = await walk(viewer, d.share, d.items);
    assert.deepEqual(Object.keys(tree).sort(), ["a.txt", "旅行/", "旅行/b.bin", "旅行/空的/", "旅行/第二层/", "旅行/第二层/c.txt"].sort());
    assert.equal(tree["旅行/b.bin"].size, content.b.length);
    assert.ok(!h.mock.state.calls.GetDownloadUrlV3, "不再调用联通打包");
  });

  it("用令牌下载：经服务器转发的内容完整，跳转和取链接也可用", async () => {
    const d = await body(await viewer.post("/api/resolve", { url: shareUrl(shareId) }));
    const tree = await walk(viewer, d.share, d.items);
    for (const [path, buf] of [["a.txt", content.a], ["旅行/b.bin", content.b], ["旅行/第二层/c.txt", content.c]] as const) {
      const r = await viewer.get(`/api/resolve/file?t=${encodeURIComponent(tree[path].t)}&mode=proxy`);
      assert.equal(r.status, 200, path);
      assert.deepEqual(Buffer.from(await r.arrayBuffer()), buf, path);
    }
    const jump = await viewer.req("GET", `/api/resolve/file?t=${encodeURIComponent(tree["a.txt"].t)}`, { redirect: "manual" });
    assert.equal(jump.status, 302);
    const link = await body(await viewer.get(`/api/resolve/file?t=${encodeURIComponent(tree["a.txt"].t)}&mode=link`));
    assert.match(link.url, /\/dl\//);
    const many = await body(await viewer.post("/api/resolve/links", { ts: [tree["a.txt"].t, tree["旅行/第二层/c.txt"].t] }));
    assert.equal(many.links.length, 2);
    assert.ok(many.links.every((u: string) => /\/dl\//.test(u)));
  });

  it("令牌只能本人用，篡改或伪造都被拒绝", async () => {
    const d = await body(await viewer.post("/api/resolve", { url: shareUrl(shareId) }));
    const file = d.items.find((i: any) => i.type === 1);
    const dir = d.items.find((i: any) => i.type === 0);
    // 换个用户用
    assert.equal((await admin.get(`/api/resolve/file?t=${encodeURIComponent(file.t)}`)).status, 403);
    assert.equal((await admin.get(`/api/resolve/dir?s=${encodeURIComponent(d.share)}&id=${dir.id}`)).status, 403);
    // 篡改令牌里的 fid
    const [p, sig] = file.t.split(".");
    const payload = JSON.parse(Buffer.from(p, "base64url").toString());
    payload.f = "Ff_hello";
    const forged = `${Buffer.from(JSON.stringify(payload)).toString("base64url")}.${sig}`;
    assert.equal((await viewer.get(`/api/resolve/file?t=${encodeURIComponent(forged)}`)).status, 403);
    assert.equal((await viewer.post("/api/resolve/links", { ts: [file.t, forged] })).status, 403);
    // 分享外的文件夹 id、非法 id
    assert.notEqual((await viewer.get(`/api/resolve/dir?s=${encodeURIComponent(d.share)}&id=other-root`)).status, 200);
    assert.equal((await viewer.get(`/api/resolve/dir?s=${encodeURIComponent(d.share)}&id=${encodeURIComponent("../x")}`)).status, 400);
  });
});
