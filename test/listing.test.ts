/**
 * Opening a folder from a root listing. 沃盘 directories commonly come back with fid ""
 * (or "0"); the cap is signed over that exact fid.
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { ADMIN, Client, body, startHarness, type Harness } from "./harness.ts";

let h: Harness;
let admin: Client;

function browserQs(it: { id: string; fid: string; parent?: string; cap: string }, extra: Record<string, string> = {}) {
  return new URLSearchParams({ id: it.id, fid: it.fid, parent: it.parent ?? "", cap: it.cap, ...extra }).toString();
}
const ref = (it: any) => ({ id: it.id, fid: it.fid, type: it.type, parent: it.parent, cap: it.cap });

before(async () => {
  h = await startHarness();
  admin = new Client(h.base);
  assert.equal((await admin.login(ADMIN.username, ADMIN.password)).status, 200);
});

after(async () => {
  await h?.stop();
});

describe("列根目录后打开子文件夹", () => {
  it("目录 fid 为空时，用根目录列表返回的 cap 可以打开、预览、复制和移动", async () => {
    for (const n of h.mock.nodes.values()) if (n.type === 0) n.fid = "";
    const hello = h.mock.nodes.get("f_hello")!;
    hello.fid = "nmG2IzeBFZ5hRo0KwMzfhQvuEVhj5HbeHyDIgu5BndubQ06FNZe3bA/qu/Yrf+iq=";

    const root = (await body(await admin.get("/api/me"))).root;
    const listed = await body(await admin.get(`/api/list?${browserQs(root, { page: "0", pageSize: "50" })}`));
    const folder = listed.items.find((i: any) => i.name === "公开资料");
    const secret = listed.items.find((i: any) => i.name === "财务机密");
    const file = listed.items.find((i: any) => i.name === "hello.txt");
    assert.equal(folder.fid, "");
    assert.ok(folder.cap);

    const opened = await admin.get(`/api/list?${browserQs(folder, { page: "0", pageSize: "50" })}`);
    const inside = await body(opened);
    assert.equal(opened.status, 200, JSON.stringify(inside));
    const readme = inside.items.find((i: any) => i.name === "readme.md");
    assert.ok(readme, "子目录里应有 readme.md");

    const nested = await admin.get(`/api/list?${browserQs(secret, { page: "0", pageSize: "50" })}`);
    const secretItems = await body(nested);
    assert.equal(nested.status, 200, JSON.stringify(secretItems));
    const sub = secretItems.items.find((i: any) => i.name === "子目录");
    assert.equal(sub.fid, "");
    const deeper = await admin.get(`/api/list?${browserQs(sub, { page: "0", pageSize: "50" })}`);
    const deepItems = await body(deeper);
    assert.equal(deeper.status, 200, JSON.stringify(deepItems));
    assert.ok(deepItems.items.some((i: any) => i.name === "deep.txt"));

    const preview = await admin.get(`/api/file/view?${browserQs(file, { name: file.name })}`);
    assert.equal(preview.status, 200, await preview.clone().text());
    assert.equal(await preview.text(), "hello wopan\n");

    const copied = await admin.post("/api/copy", { items: [ref(readme)], target: ref(folder) });
    assert.equal(copied.status, 200, await copied.clone().text());
    const moved = await admin.post("/api/move", { items: [ref(file)], target: ref(folder) });
    assert.equal(moved.status, 200, await moved.clone().text());
    const again = await body(await admin.get(`/api/list?${browserQs(folder, { page: "0", pageSize: "50" })}`));
    assert.ok(again.items.some((i: any) => i.name === "hello.txt"));
  });

  it("目录 fid 为 0 时同样可以打开", async () => {
    for (const n of h.mock.nodes.values()) if (n.type === 0) n.fid = "0";
    const root = (await body(await admin.get("/api/me"))).root;
    const listed = await body(await admin.get(`/api/list?${browserQs(root, { page: "0", pageSize: "50" })}`));
    const folder = listed.items.find((i: any) => i.name === "团队空间");
    assert.equal(folder.fid, "0");
    const opened = await admin.get(`/api/list?${browserQs(folder, { page: "0", pageSize: "50" })}`);
    const data = await body(opened);
    assert.equal(opened.status, 200, JSON.stringify(data));
    assert.ok(data.items.some((i: any) => i.name === "plan.txt"));
  });
});

describe("上传整个文件夹：mkdir ensure", () => {
  it("没有就新建、有就复用同名文件夹，返回可直接使用的 cap；逐级建出多层目录", async () => {
    const root = (await body(await admin.get("/api/me"))).root;
    const r1 = await body(await admin.post("/api/mkdir", { parent: ref(root), name: "拖入的相册", ensure: true }));
    assert.equal(r1.created, true);
    assert.equal(r1.folder.name, "拖入的相册");
    assert.ok(r1.folder.cap);
    const r2 = await body(await admin.post("/api/mkdir", { parent: ref(root), name: "拖入的相册", ensure: true }));
    assert.equal(r2.created, false);
    assert.equal(r2.folder.id, r1.folder.id); // 不会出现两个同名文件夹
    const sub = await body(await admin.post("/api/mkdir", { parent: ref(r2.folder), name: "2026", ensure: true }));
    assert.equal(sub.created, true);
    const inside = await body(await admin.get(`/api/list?${browserQs(r1.folder, { page: "0", pageSize: "50" })}`));
    assert.deepEqual(inside.items.map((i: any) => i.name), ["2026"]);
    const init = await admin.post("/api/upload/init", { dir: ref(sub.folder), fileName: "a.jpg", fileSize: 10, contentType: "image/jpeg" });
    assert.equal(init.status, 200); // 返回的 cap 可直接用来上传
    const plain = await body(await admin.post("/api/mkdir", { parent: ref(root), name: "普通新建" }));
    assert.deepEqual(plain, { ok: true }); // 不带 ensure 时行为不变
  });
});
