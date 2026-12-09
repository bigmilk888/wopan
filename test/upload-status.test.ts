/** 管理员后台「上传状态」：浏览器上报、管理员查看、权限、清空；以及上传完成审计。 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { ADMIN, Client, body, startHarness, type Harness } from "./harness.ts";

let h: Harness;
let admin: Client;
let editor: Client;
let viewer: Client;
const PW = "Str0ng-Test-Password";

async function newUser(name: string, role: string): Promise<Client> {
  const created = await body(await admin.post("/api/admin/users", { username: name, role }));
  const c = new Client(h.base);
  assert.equal((await c.login(name, created.password)).status, 200);
  assert.equal((await c.post("/api/me/password", { oldPassword: created.password, newPassword: PW })).status, 200);
  return c;
}

before(async () => {
  h = await startHarness();
  admin = new Client(h.base);
  assert.equal((await admin.login(ADMIN.username, ADMIN.password)).status, 200);
  editor = await newUser("editor7", "editor");
  viewer = await newUser("viewer7", "viewer");
});

after(async () => {
  await h?.stop();
});

const snap = {
  client: "abcdef0123456789",
  tasks: [{ name: "a.mp4", size: 1000, bytes: 400, rate: 100, state: "uploading" }, { name: "b.txt", size: 10, state: "paused" }],
  groups: [{ name: "照片", files: 10, doneFiles: 3, failedFiles: 1, size: 5000, bytes: 9999999, rate: 50, paused: false, now: ["x.jpg"] }],
  moreWaiting: 2, rate: 150, relayOff: true, relayPaused: "",
};

describe("上传状态", () => {
  it("编辑上报后，管理员能看到；用户名来自登录身份，数值被校正", async () => {
    assert.equal((await editor.post("/api/uploads/report", { ...snap, username: "冒充的名字" })).status, 200);
    const d = await body(await admin.get("/api/admin/uploads"));
    assert.equal(d.reports.length, 1);
    const r = d.reports[0];
    assert.equal(r.username, "editor7");
    assert.equal(r.tasks.length, 2);
    assert.equal(r.tasks[1].state, "paused");
    assert.equal(r.groups[0].bytes, 5000, "已传字节不超过总大小");
    assert.equal(r.relayOff, true);
    assert.equal(r.moreWaiting, 2);
  });

  it("权限：只读用户不能上报，非管理员不能查看", async () => {
    assert.equal((await viewer.post("/api/uploads/report", snap)).status, 403);
    assert.equal((await editor.get("/api/admin/uploads")).status, 403);
    assert.equal((await editor.post("/api/uploads/report", { ...snap, client: "../bad" })).status, 400);
  });

  it("上报空列表（传完 / 关页面）立即从列表消失", async () => {
    assert.equal((await editor.post("/api/uploads/report", { client: snap.client, tasks: [], groups: [], moreWaiting: 0 })).status, 200);
    assert.equal((await body(await admin.get("/api/admin/uploads"))).reports.length, 0);
  });

  it("上传完成审计：每个文件一条，会话必须属于本人", async () => {
    const root = (await body(await editor.get("/api/me"))).root;
    const ref = { id: root.id, fid: root.fid, type: 0, parent: root.parent, cap: root.cap };
    const init = await body(await editor.post("/api/upload/init", { dir: ref, fileName: "done.bin", fileSize: 5 }));
    const r = await editor.req("POST", "/api/upload/part?part=1", { body: Buffer.from("hello"), headers: { "X-Upload-Session": init.session, "Content-Type": "application/octet-stream" } });
    assert.equal(r.status, 200);
    assert.equal((await admin.post("/api/upload/done", { session: init.session })).status, 403, "别人的会话");
    assert.equal((await editor.post("/api/upload/done", { session: init.session, relayParts: 1 })).status, 200);
    const { entries } = await body(await admin.get("/api/admin/audit?limit=50"));
    const ups = entries.filter((e: any) => e.action === "upload" && e.target.endsWith("/done.bin"));
    assert.equal(ups.length, 1, "分片接口不再单独记，只记 done 这一条");
    assert.match(ups[0].detail, /relay=1\/1/);
  });
});
