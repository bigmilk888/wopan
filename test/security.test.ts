/**
 * Security test suite: authentication, sessions, CSRF, RBAC, capability (IDOR) checks,
 * folder ACLs, upload integrity, safe content serving, signed links, SSRF and input limits.
 * Runs against real workerd + Durable Objects (wrangler dev) and a mock wopan upstream.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { decodePayload, forgeCap, sign, tamper } from "./forge.ts";
import { ADMIN, APP_SECRET, Client, body, qs, startHarness, type Harness } from "./harness.ts";

let h: Harness;
let admin: Client;
let editor: Client;
let viewer: Client;
let team: Client; // viewer whose root is the "团队空间" folder
let users: Record<string, any> = {};
const PW = "Str0ng-Test-Password";

async function rootOf(c: Client) {
  return (await body(await c.get("/api/me"))).root;
}
async function list(c: Client, dir: any) {
  const r = await c.get(`/api/list?${qs(dir)}`);
  return { status: r.status, data: await body(r) };
}
async function find(c: Client, dir: any, name: string) {
  const { data } = await list(c, dir);
  const it = data.items.find((i: any) => i.name === name);
  assert.ok(it, `${name} should be visible`);
  return it;
}
const ref = (it: any) => ({ id: it.id, fid: it.fid, type: it.type, parent: it.parent, cap: it.cap });

before(async () => {
  h = await startHarness();
  admin = new Client(h.base);
  assert.equal((await admin.login(ADMIN.username, ADMIN.password)).status, 200);
  for (const [name, role] of [["editor1", "editor"], ["viewer1", "viewer"], ["victim", "viewer"], ["team1", "viewer"]] as const) {
    const r = await admin.post("/api/admin/users", { username: name, role });
    assert.equal(r.status, 201, `create ${name}`);
    const created = await body(r);
    users[name] = created.user;
    const tmp = new Client(h.base);
    assert.equal((await tmp.login(name, created.password)).status, 200, name);
    assert.equal((await tmp.post("/api/me/password", { oldPassword: created.password, newPassword: PW })).status, 200, name);
  }
  editor = new Client(h.base);
  viewer = new Client(h.base);
  team = new Client(h.base);
  assert.equal((await editor.login("editor1", PW)).status, 200);
  assert.equal((await viewer.login("viewer1", PW)).status, 200);
});

after(async () => {
  await h?.stop();
});

describe("认证与会话", () => {
  it("未登录访问所有受保护接口均返回 401", async () => {
    const anon = new Client(h.base);
    const endpoints: [string, string][] = [
      ["GET", "/api/me"], ["GET", "/api/list?id=0&fid=0&cap=x"], ["POST", "/api/mkdir"], ["POST", "/api/rename"],
      ["POST", "/api/delete"], ["POST", "/api/move"], ["POST", "/api/copy"], ["POST", "/api/share"], ["POST", "/api/resolve"],
      ["GET", "/api/account"], ["GET", "/api/file/view?id=a&fid=a&cap=x"], ["GET", "/api/file/download?id=a&fid=a&cap=x"],
      ["POST", "/api/file/direct"], ["POST", "/api/links"], ["GET", "/api/resolve/dir?s=x&id=x"], ["GET", "/api/resolve/file?t=x"], ["POST", "/api/resolve/links"], ["POST", "/api/uploads/report"], ["GET", "/api/admin/uploads"], ["POST", "/api/upload/done"],
      ["POST", "/api/upload/init"], ["POST", "/api/upload/part?part=1"], ["PUT", "/api/upload?id=0&fid=0&cap=x&name=a"],
      ["POST", "/api/me/password"], ["POST", "/api/me/logout-all"], ["GET", "/api/admin/users"], ["POST", "/api/admin/users"],
      ["PATCH", "/api/admin/users/0123456789abcdef"], ["DELETE", "/api/admin/users/0123456789abcdef"],
      ["POST", "/api/admin/users/0123456789abcdef/unfreeze"], ["POST", "/api/admin/users/0123456789abcdef/reset-password"],
      ["GET", "/api/admin/acl"],
      ["PUT", "/api/admin/acl"], ["GET", "/api/admin/wopan"], ["POST", "/api/admin/wopan/sms"], ["POST", "/api/admin/wopan/login"],
      ["POST", "/api/admin/wopan/refresh"], ["GET", "/api/admin/audit"], ["POST", "/api/admin/links/revoke-all"],
    ];
    for (const [method, path] of endpoints) {
      const r = await anon.req(method, path, method === "GET" ? {} : { json: {} });
      assert.equal(r.status, 401, `${method} ${path} → ${r.status}`);
    }
  });

  it("错误密码与不存在的用户返回相同的 401 提示（防用户名枚举）", async () => {
    const c = new Client(h.base);
    const a = await body(await c.login("viewer1", "wrong-password"));
    const b = await body(await c.login("no-such-user", "wrong-password"));
    assert.equal(a.error, b.error);
    assert.equal(a.code, "bad_credentials");
  });

  it("同一账号连续 5 次密码错误后冻结，正确密码也被拒绝，解冻后恢复", async () => {
    const c = new Client(h.base);
    for (let i = 0; i < 5; i++) {
      const r = await c.login("victim", `bad-${i}`);
      assert.equal(r.status, 401);
      assert.equal((await body(r)).code, "bad_credentials");
    }
    const wrongAfter = await c.login("victim", "still-wrong");
    assert.equal(wrongAfter.status, 401, "冻结后错误密码仍与未知用户相同，避免枚举");
    assert.equal((await body(wrongAfter)).code, "bad_credentials");
    const frozen = await c.login("victim", PW);
    const frozenBody = await body(frozen);
    assert.equal(frozen.status, 403);
    assert.equal(frozenBody.error, "账号已冻结，请联系管理员解冻");
    assert.equal(frozenBody.code, "account_frozen");
    const listed = (await body(await admin.get("/api/admin/users"))).users.find((u: any) => u.username === "victim");
    assert.equal(listed.frozen, true);
    assert.equal((await admin.post(`/api/admin/users/${users.victim.id}/unfreeze`, {})).status, 200);
    assert.equal((await c.login("victim", PW)).status, 200, "解冻后正确密码可以登录");
    for (let i = 0; i < 4; i++) assert.equal((await c.login("victim", `again-${i}`)).status, 401);
    assert.equal((await c.login("victim", PW)).status, 200, "未满 5 次的成功登录会清零计数");
  });

  it("不存在的用户名不会被冻结，多次错误仍是同一条提示", async () => {
    const c = new Client(h.base);
    for (let i = 0; i < 6; i++) {
      const r = await c.login("no-such-user-freeze", `bad-${i}`);
      assert.equal(r.status, 401);
      assert.equal((await body(r)).code, "bad_credentials");
    }
  });

  it("新建账号的初始密码只返回一次，登录后必须修改才能访问其他接口", async () => {
    const r = await admin.post("/api/admin/users", { username: "fresh1", role: "viewer" });
    assert.equal(r.status, 201);
    const { user, password } = await body(r);
    assert.equal(user.mustChangePassword, true);
    assert.equal(user.frozen, false);
    assert.ok(password.length >= 16);
    assert.match(password, /[A-Z]/);
    assert.match(password, /[a-z]/);
    assert.match(password, /[2-9]/);
    assert.match(password, /[!@#$%^*_+=-]/);
    const auditText = JSON.stringify(await body(await admin.get("/api/admin/audit?limit=30")));
    assert.equal(auditText.includes(password), false);
    const c = new Client(h.base);
    assert.equal((await c.login("fresh1", password)).status, 200);
    assert.equal((await body(await c.get("/api/me"))).user.mustChangePassword, true);
    assert.equal((await c.post("/api/auth/logout", {})).status, 200);
    await c.login("fresh1", password);
    const blocked = await c.get("/api/account");
    assert.equal(blocked.status, 403);
    assert.equal((await body(blocked)).code, "must_change_password");
    assert.equal((await c.post("/api/me/password", { oldPassword: password, newPassword: "short-pass" })).status, 400);
    assert.equal((await c.post("/api/me/password", { oldPassword: password, newPassword: password })).status, 400);
    assert.equal((await c.post("/api/me/password", { oldPassword: password, newPassword: "Fresh-User-Passw0rd" })).status, 200);
    const me = await body(await c.get("/api/me"));
    assert.equal(me.user.mustChangePassword, false);
    assert.equal((await c.get(`/api/list?${qs(me.root)}`)).status, 200);
  });

  it("管理员重置密码会生成新初始密码并要求用户修改", async () => {
    const resetRes = await admin.post(`/api/admin/users/${users.team1.id}/reset-password`, {});
    assert.equal(resetRes.status, 200);
    const { password } = await body(resetRes);
    assert.ok(password.length >= 16);
    const c = new Client(h.base);
    assert.equal((await c.login("team1", PW)).status, 401);
    assert.equal((await c.login("team1", password)).status, 200);
    const blocked = await c.get("/api/account");
    assert.equal(blocked.status, 403);
    assert.equal((await body(blocked)).code, "must_change_password");
    assert.equal((await c.post("/api/me/password", { oldPassword: password, newPassword: PW })).status, 200);
    assert.equal((await c.get("/api/account")).status, 200);
  });

  it("修改 ADMIN_PASSWORD 会解冻引导管理员", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wopan-freeze-"));
    const pw1 = "Admin-Passw0rd-One1";
    const pw2 = "Admin-Passw0rd-Two2";
    const h1 = await startHarness({ ADMIN_PASSWORD: pw1 }, { dir, keep: true });
    try {
      const c = new Client(h1.base);
      for (let i = 0; i < 5; i++) assert.equal((await c.login("admin", `bad-${i}`)).status, 401);
      const frozen = await c.login("admin", pw1);
      const frozenBody = await body(frozen);
      assert.equal(frozen.status, 403);
      assert.equal(frozenBody.code, "account_frozen");
    } finally {
      await h1.stop();
    }
    const h2 = await startHarness({ ADMIN_PASSWORD: pw2 }, { dir, keep: true });
    try {
      const c = new Client(h2.base);
      const okLogin = await c.login("admin", pw2);
      assert.equal(okLogin.status, 200, await okLogin.clone().text());
      const old = await new Client(h2.base).login("admin", pw1);
      assert.equal(old.status, 401);
      assert.equal((await body(old)).code, "bad_credentials");
    } finally {
      await h2.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("会话 Cookie 带 HttpOnly / SameSite=Strict，且登录响应不回传令牌", async () => {
    const r = await fetch(`${h.base}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Wopan-Request": "1" },
      body: JSON.stringify({ username: "editor1", password: PW }),
    });
    const cookie = r.headers.get("set-cookie") || "";
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=Strict/);
    assert.equal((await body(r)).token, undefined);
  });

  it("篡改、伪造、过期的会话令牌一律 401；正确密钥签发的才有效", async () => {
    const tokenOf = (c: Client) => c.cookie.replace("wopan_sid=", "");
    const good = tokenOf(viewer);
    const p = decodePayload(good);
    const probe = async (token: string) => (await fetch(`${h.base}/api/me`, { headers: { Cookie: `wopan_sid=${token}` } })).status;
    assert.equal(await probe(good), 200);
    assert.equal(await probe(tamper(good, { uid: users.editor1.id })), 401, "篡改 uid");
    assert.equal(await probe(sign("another-secret-another-secret-another!!", "session", p)), 401, "错误密钥");
    assert.equal(await probe(sign(APP_SECRET, "cap", p)), 401, "其他用途的密钥");
    assert.equal(await probe(sign(APP_SECRET, "session", { ...p, exp: Math.floor(Date.now() / 1000) - 10 })), 401, "已过期");
    assert.equal(await probe(sign(APP_SECRET, "session", { ...p, ver: p.ver + 5 })), 401, "错误的 token 版本");
    assert.equal(await probe(sign(APP_SECRET, "session", p)), 200, "对照组：正确签名有效");
    assert.equal(await probe("garbage"), 401);
  });

  it("Bearer 令牌需显式申请，可用于 API 客户端", async () => {
    const r = await new Client(h.base).post("/api/auth/login", { username: "editor1", password: PW, bearer: true });
    const { token } = await body(r);
    assert.ok(token);
    const api = new Client(h.base);
    api.bearer = token;
    assert.equal((await api.get("/api/me")).status, 200);
    // Bearer requests are not CSRF-able, so no custom header is required.
    assert.equal((await api.post("/api/mkdir", {}, { csrf: false })).status, 400);
  });

  it("退出登录会吊销当前会话，其他设备的会话仍然有效", async () => {
    const a = new Client(h.base);
    const b = new Client(h.base);
    assert.equal((await a.login("editor1", PW)).status, 200);
    assert.equal((await b.login("editor1", PW)).status, 200);
    const stolen = a.cookie;
    assert.equal((await a.post("/api/auth/logout")).status, 200);
    a.cookie = stolen;
    assert.equal((await a.get("/api/me")).status, 401, "已退出的令牌");
    assert.equal((await b.get("/api/me")).status, 200, "另一台设备");
    assert.equal((await a.post("/api/auth/logout")).status, 200, "无效令牌退出仍然成功");
  });

  it("退出所有设备、修改密码、禁用账号后旧会话立即失效", async () => {
    const c = new Client(h.base);
    await c.login("team1", PW);
    const old = c.cookie;
    assert.equal((await c.post("/api/me/logout-all")).status, 200);
    c.cookie = old;
    assert.equal((await c.get("/api/me")).status, 401, "logout-all");

    await c.login("team1", PW);
    const beforePw = c.cookie;
    assert.equal((await c.post("/api/me/password", { oldPassword: "wrong", newPassword: "New-Passw0rd-1" })).status, 403);
    assert.equal((await c.post("/api/me/password", { oldPassword: PW, newPassword: "New-Passw0rd-1" })).status, 200);
    const other = new Client(h.base);
    other.cookie = beforePw;
    assert.equal((await other.get("/api/me")).status, 401, "改密后旧会话");
    assert.equal((await c.get("/api/me")).status, 200, "改密后当前会话续签");
    await admin.req("PATCH", `/api/admin/users/${users.team1.id}`, { json: { password: PW } });

    await c.login("team1", PW);
    await admin.req("PATCH", `/api/admin/users/${users.team1.id}`, { json: { disabled: true } });
    assert.equal((await c.get("/api/me")).status, 401, "禁用后");
    assert.equal((await c.login("team1", PW)).status, 403, "禁用后不能登录");
    await admin.req("PATCH", `/api/admin/users/${users.team1.id}`, { json: { disabled: false } });
  });
});

describe("CSRF 防护", () => {
  it("Cookie 会话的写操作缺少自定义头 → 403", async () => {
    const r = await editor.post("/api/mkdir", {}, { csrf: false });
    assert.equal(r.status, 403);
    assert.equal((await body(r)).code, "csrf");
  });
  it("跨站 Origin / Sec-Fetch-Site → 403", async () => {
    assert.equal((await editor.post("/api/mkdir", {}, { headers: { Origin: "https://evil.example" } })).status, 403);
    assert.equal((await editor.post("/api/mkdir", {}, { headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403);
  });
  it("登录接口同样拒绝跨站提交（防登录 CSRF）", async () => {
    const r = await new Client(h.base).post("/api/auth/login", { username: "editor1", password: PW }, { csrf: false });
    assert.equal(r.status, 403);
  });
  it("不响应 CORS 预检，也不返回 Access-Control-* 头", async () => {
    const r = await fetch(`${h.base}/api/me`, { method: "OPTIONS", headers: { Origin: "https://evil.example", "Access-Control-Request-Method": "POST" } });
    assert.equal(r.status, 405);
    assert.equal(r.headers.get("access-control-allow-origin"), null);
  });
});

describe("角色权限 (RBAC)", () => {
  it("只读用户不能执行任何写/分享/管理操作", async () => {
    const root = await rootOf(viewer);
    const file = await find(viewer, root, "hello.txt");
    const cases: [string, string, unknown][] = [
      ["POST", "/api/mkdir", { parent: ref(root), name: "x" }],
      ["POST", "/api/rename", { item: ref(file), name: "y.txt" }],
      ["POST", "/api/delete", { items: [ref(file)] }],
      ["POST", "/api/move", { items: [ref(file)], target: ref(root) }],
      ["POST", "/api/copy", { items: [ref(file)], target: ref(root) }],
      ["POST", "/api/upload/init", { dir: ref(root), fileName: "a.txt", fileSize: 1 }],
      ["POST", "/api/share", { items: [ref(file)], days: 1 }],
      ["POST", "/api/links", { items: [ref(file)] }],
      ["POST", "/api/file/direct", { items: [ref(file)] }],
      ["GET", "/api/admin/users", undefined],
      ["POST", "/api/admin/users", { username: "evil", password: PW, role: "admin" }],
      ["GET", "/api/admin/audit", undefined],
      ["POST", "/api/admin/wopan/refresh", {}],
    ];
    for (const [method, path, json] of cases) {
      const r = await viewer.req(method, path, json === undefined ? {} : { json });
      assert.equal(r.status, 403, `${method} ${path} → ${r.status}`);
    }
    // Reading is allowed.
    assert.equal((await viewer.get(`/api/file/view?${qs(file, { name: file.name })}`)).status, 200);
  });

  it("编辑者可以写，但不能访问管理接口或提升自己权限", async () => {
    const root = await rootOf(editor);
    assert.equal((await editor.post("/api/mkdir", { parent: ref(root), name: "编辑者的文件夹" })).status, 200);
    assert.equal((await editor.get("/api/admin/users")).status, 403);
    assert.equal((await editor.req("PATCH", `/api/admin/users/${users.editor1.id}`, { json: { role: "admin" } })).status, 403);
  });

  it("管理员不能禁用/降级自己，系统至少保留一个管理员", async () => {
    const me = (await body(await admin.get("/api/me"))).user;
    assert.equal((await admin.req("PATCH", `/api/admin/users/${me.id}`, { json: { role: "viewer" } })).status, 400);
    assert.equal((await admin.req("DELETE", `/api/admin/users/${me.id}`)).status, 400);
  });
});

describe("访问凭证 (cap) 防越权", () => {
  it("缺失、伪造、篡改的 cap 都被拒绝", async () => {
    const root = await rootOf(viewer);
    const file = await find(viewer, root, "hello.txt");
    const view = (it: any) => viewer.get(`/api/file/view?${qs(it)}`);
    assert.equal((await view({ ...file, cap: "" })).status, 403);
    assert.equal((await view({ ...file, cap: "abc.def" })).status, 403);
    assert.equal((await view({ ...file, cap: forgeCap("wrong-secret-wrong-secret-wrong-secret", { uid: users.viewer1.id, rootId: "0", aclVersion: 0, type: 1, id: file.id, fid: file.fid }) })).status, 403);
    assert.equal((await view({ ...file, fid: "Ff_salary" })).status, 403, "换 fid");
    assert.equal((await view({ ...file, id: "f_salary", fid: "Ff_salary" })).status, 403, "换 id");
    const [exp, mac] = file.cap.split(".");
    assert.equal((await view({ ...file, cap: `${(parseInt(exp, 36) + 3600).toString(36)}.${mac}` })).status, 403, "延长有效期");
    // A file cap cannot be used as a directory cap.
    assert.equal((await viewer.get(`/api/list?${qs(file)}`)).status, 403);
  });

  it("A 用户拿到的 cap 给 B 用户用无效（cap 绑定用户）", async () => {
    const adminRoot = await rootOf(admin);
    const file = await find(admin, adminRoot, "hello.txt");
    assert.equal((await viewer.get(`/api/file/view?${qs(file)}`)).status, 403);
    assert.equal((await viewer.get(`/api/list?${qs(adminRoot)}`)).status, 403);
  });

  it("不能删除、移动、重命名根目录", async () => {
    const root = await rootOf(editor);
    assert.equal((await editor.post("/api/delete", { items: [ref(root)] })).status, 400);
    assert.equal((await editor.post("/api/rename", { item: ref(root), name: "x" })).status, 400);
  });
});

describe("文件夹访问控制 (ACL)", () => {
  let secret: any;
  let salaryCapForAdmin: any;

  it("受限文件夹对未授权用户隐藏，且无法通过任何途径访问", async () => {
    const adminRoot = await rootOf(admin);
    secret = await find(admin, adminRoot, "财务机密");
    const r = await admin.req("PUT", "/api/admin/acl", { json: { folder: ref(secret), name: secret.name, allowed: [users.team1.id] } });
    assert.equal(r.status, 200);

    // Fresh caps after the ACL version bump.
    const adminRoot2 = await rootOf(admin);
    const secret2 = await find(admin, adminRoot2, "财务机密");
    assert.equal(secret2.restricted, true);
    salaryCapForAdmin = await find(admin, secret2, "salary.xlsx");

    const vRoot = await rootOf(viewer);
    const { data } = await list(viewer, vRoot);
    assert.ok(!data.items.some((i: any) => i.id === "d_secret"), "viewer 不应看到受限文件夹");

    // Even with a structurally valid cap forged for the admin, the viewer is rejected.
    assert.equal((await viewer.get(`/api/list?${qs(secret2)}`)).status, 403);
    assert.equal((await viewer.get(`/api/file/download?${qs(salaryCapForAdmin)}`)).status, 403);
  });

  it("授权用户可以看到并进入受限文件夹", async () => {
    await team.login("team1", PW);
    const root = await rootOf(team);
    const s = await find(team, root, "财务机密");
    assert.equal(s.restricted, true);
    assert.equal(s.allowed, undefined, "非管理员看不到授权名单");
    const inner = await list(team, s);
    assert.equal(inner.status, 200);
    assert.ok(inner.data.items.some((i: any) => i.name === "salary.xlsx"));
  });

  it("修改 ACL 后，所有旧 cap 立即失效", async () => {
    const root = await rootOf(viewer);
    const file = await find(viewer, root, "hello.txt");
    await admin.req("PUT", "/api/admin/acl", { json: { folder: ref((await find(admin, await rootOf(admin), "财务机密"))), name: "财务机密", allowed: [] } });
    const r = await viewer.get(`/api/file/view?${qs(file)}`);
    assert.equal(r.status, 403);
    assert.equal((await body(r)).code, "bad_cap");
    // team1 lost access too.
    const tRoot = await rootOf(team);
    assert.ok(!(await list(team, tRoot)).data.items.some((i: any) => i.id === "d_secret"));
  });

  it("用户根目录限定：只能看到自己的子树", async () => {
    const adminRoot = await rootOf(admin);
    const teamDir = await find(admin, adminRoot, "团队空间");
    const r = await admin.req("PATCH", `/api/admin/users/${users.viewer1.id}`, { json: { root: { ...ref(teamDir), name: teamDir.name } } });
    assert.equal(r.status, 200);
    // Root change revokes sessions; log in again.
    assert.equal((await viewer.get("/api/me")).status, 401);
    await viewer.login("viewer1", PW);
    const root = await rootOf(viewer);
    assert.equal(root.id, "d_team");
    const { data } = await list(viewer, root);
    assert.deepEqual(data.items.map((i: any) => i.name), ["plan.txt"]);
    // A forged cap for "0" without APP_SECRET is impossible; with a cap from the old root it fails.
    const wrongRoot = { id: "0", fid: "0", type: 0, cap: root.cap };
    assert.equal((await viewer.get(`/api/list?${qs(wrongRoot)}`)).status, 403);
    await admin.req("PATCH", `/api/admin/users/${users.viewer1.id}`, { json: { root: "all" } });
    await viewer.login("viewer1", PW);
  });
});

describe("上传完整性", () => {
  const SIZE = 9 * 1024 * 1024 + 123;
  const data = Buffer.alloc(SIZE);
  for (let i = 0; i < SIZE; i++) data[i] = (i * 31 + 7) & 0xff;

  it("分片上传：数据按 8MB 分片完整到达上游", async () => {
    const root = await rootOf(editor);
    const init = await body(await editor.post("/api/upload/init", { dir: ref(root), fileName: "分片测试.bin", fileSize: SIZE }));
    assert.equal(init.totalPart, 2);
    for (let i = 1; i <= init.totalPart; i++) {
      const chunk = data.subarray((i - 1) * init.partSize, Math.min(i * init.partSize, SIZE));
      const r = await editor.req("POST", `/api/upload/part?part=${i}`, { body: chunk, headers: { "X-Upload-Session": init.session, "Content-Type": "application/octet-stream" } });
      assert.equal(r.status, 200, await r.clone().text());
    }
    const node = [...h.mock.nodes.values()].find((n) => n.name === "分片测试.bin");
    assert.ok(node);
    assert.ok(node.content.equals(data), "内容逐字节一致");
  });

  it("上传会话被篡改、跨用户使用、分片大小/序号不对 → 拒绝", async () => {
    const root = await rootOf(editor);
    const init = await body(await editor.post("/api/upload/init", { dir: ref(root), fileName: "t.bin", fileSize: 10 }));
    const send = (c: Client, session: string, part: number, buf: Buffer) =>
      c.req("POST", `/api/upload/part?part=${part}`, { body: buf, headers: { "X-Upload-Session": session, "Content-Type": "application/octet-stream" } });
    assert.equal((await send(editor, tamper(init.session, { dir: "d_secret" }), 1, Buffer.alloc(10))).status, 403, "篡改目标目录");
    assert.equal((await send(editor, sign(APP_SECRET, "upload", { ...decodePayload(init.session), u: users.viewer1.id }), 1, Buffer.alloc(10))).status, 403, "会话属于他人");
    assert.equal((await send(viewer, init.session, 1, Buffer.alloc(10))).status, 403, "只读用户拿到会话也不能传");
    assert.equal((await send(editor, init.session, 1, Buffer.alloc(9))).status, 400, "分片过短");
    assert.equal((await send(editor, init.session, 1, Buffer.alloc(11))).status, 400, "分片过长");
    assert.equal((await send(editor, init.session, 2, Buffer.alloc(10))).status, 400, "序号越界");
    assert.equal((await send(editor, "x.y", 1, Buffer.alloc(10))).status, 403);
  });

  it("0 字节文件：init 和流式 PUT 都直接拒绝，不调用上游", async () => {
    const root = await rootOf(editor);
    const before = h.mock.state.uploadedParts.length;
    const r1 = await editor.post("/api/upload/init", { dir: ref(root), fileName: "empty.txt", fileSize: 0 });
    assert.equal(r1.status, 400);
    assert.equal((await body(r1)).code, "empty_file");
    const r2 = await editor.req("PUT", `/api/upload?${qs(root, { name: "empty.txt" })}`, { body: Buffer.alloc(0) });
    assert.equal(r2.status, 400);
    assert.equal((await body(r2)).code, "empty_file");
    assert.equal(h.mock.state.uploadedParts.length, before);
  });

  it("流式 PUT 上传（API 客户端）", async () => {
    const root = await rootOf(editor);
    const r = await editor.req("PUT", `/api/upload?${qs(root, { name: "stream.bin" })}`, { body: data, headers: { "Content-Type": "application/octet-stream" } });
    assert.equal(r.status, 200, await r.clone().text());
    assert.equal((await body(r)).parts, 2);
    const node = [...h.mock.nodes.values()].find((n) => n.name === "stream.bin");
    assert.ok(node?.content.equals(data));
  });

  it("非法文件名被拒绝", async () => {
    const root = await rootOf(editor);
    for (const name of ["../x", "a/b", "a\\b", "..", "", "x\u0000y", "a".repeat(256)]) {
      const r = await editor.post("/api/upload/init", { dir: ref(root), fileName: name, fileSize: 1 });
      assert.equal(r.status, 400, JSON.stringify(name));
    }
  });
});

describe("安全的内容输出", () => {
  it("HTML/SVG 以纯文本 + 沙箱 CSP 输出，不透传上游 Cookie 等头", async () => {
    const root = await rootOf(viewer);
    for (const name of ["evil.html", "logo.svg"]) {
      const f = await find(viewer, root, name);
      const r = await viewer.get(`/api/file/view?${qs(f, { name })}`);
      assert.equal(r.status, 200);
      assert.equal(r.headers.get("content-type"), "text/plain; charset=utf-8");
      assert.match(r.headers.get("content-security-policy") || "", /sandbox/);
      assert.equal(r.headers.get("x-content-type-options"), "nosniff");
      assert.equal(r.headers.get("set-cookie"), null);
      assert.equal(r.headers.get("x-upstream-secret"), null);
    }
  });

  it("预览时篡改 name 参数也不能让文件以 HTML 渲染", async () => {
    const root = await rootOf(viewer);
    const f = await find(viewer, root, "evil.html");
    const r = await viewer.get(`/api/file/view?${qs(f, { name: "x.html" })}`);
    assert.notEqual(r.headers.get("content-type"), "text/html");
    const r2 = await viewer.get(`/api/file/view?${qs(f, { name: "x.exe" })}`);
    assert.match(r2.headers.get("content-disposition") || "", /^attachment/);
  });

  it("Range 请求透传（视频拖动）", async () => {
    const root = await rootOf(viewer);
    const f = await find(viewer, root, "hello.txt");
    const r = await viewer.get(`/api/file/view?${qs(f, { name: f.name })}`, { headers: { Range: "bytes=0-4" } });
    assert.equal(r.status, 206);
    assert.equal(await r.text(), "hello");
  });

  it("下载 302 跳转的 Location 已规范化编码", async () => {
    const root = await rootOf(viewer);
    const f = await find(viewer, root, "hello.txt");
    const r = await viewer.get(`/api/file/download?${qs(f, { name: f.name })}`);
    assert.equal(r.status, 302);
    assert.doesNotMatch(r.headers.get("location") || "", /[ |]/);
  });

  it("静态页面带严格 CSP 等安全头", async () => {
    const r = await fetch(`${h.base}/`);
    assert.match(r.headers.get("content-security-policy") || "", /script-src 'self'/);
    assert.equal(r.headers.get("x-frame-options"), "DENY");
    assert.equal((await fetch(`${h.base}/_headers`)).status, 404);
  });
});

describe("媒体直链（/api/file/link）", () => {
  it("有读权限可拿到直链；伪造凭证、受限文件、未登录都拒绝", async () => {
    const root = await rootOf(viewer);
    const f = await find(viewer, root, "hello.txt");
    const r = await viewer.get(`/api/file/link?${qs(f)}`);
    assert.equal(r.status, 200);
    const { url } = await body(r);
    assert.match(url, /^https?:\/\//);
    assert.equal(r.headers.get("cache-control"), "no-store");
    const forged = { ...f, cap: forgeCap("wrong-secret-wrong-secret-wrong-secret", { uid: users.viewer1.id, rootId: "0", aclVersion: 0, type: 1, id: f.id, fid: f.fid }) };
    assert.equal((await viewer.get(`/api/file/link?${qs(forged)}`)).status, 403);
    assert.equal((await viewer.get(`/api/file/link?${qs({ ...f, fid: "Ff_salary" })}`)).status, 403, "换 fid 越权");
    assert.equal((await fetch(`${h.base}/api/file/link?${qs(f)}`)).status, 401);
  });

  it("页面 CSP 只为联通域名放开图片/媒体/下载框，fetch/XHR 只允许本站和上传中转", async () => {
    const csp = (await fetch(`${h.base}/`)).headers.get("content-security-policy") || "";
    assert.match(csp, /img-src 'self' data: blob: https:\/\/\*\.pan\.wo\.cn:\*;/);
    assert.match(csp, /media-src 'self' blob: https:\/\/\*\.pan\.wo\.cn:\*;/);
    // 多文件直链下载用隐藏 iframe 打开联通直链；不能放开到任意站点
    assert.match(csp, /frame-src 'self' https:\/\/\*\.pan\.wo\.cn:\*;/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.match(csp, /script-src 'self';/);
    assert.match(csp, /connect-src 'self';/, "未配置中转时只允许本站");
  });
});

describe("文件床签名链接", () => {
  let link = "";
  it("编辑者可生成，匿名可访问；篡改/过期/旧版链接被拒", async () => {
    const root = await rootOf(editor);
    const f = await find(editor, root, "hello.txt");
    const r = await editor.post("/api/links", { items: [{ ...ref(f), name: f.name }] });
    assert.equal(r.status, 200);
    const created = await body(r);
    link = created.links[0].url;
    const token = link.split("/b/")[1];
    const ttl = decodePayload(token).exp - Math.floor(Date.now() / 1000);
    assert.ok(ttl > 29 * 86400 && ttl < 31 * 86400, `默认有效期应约为 30 天，实际 ${ttl}s`);
    const forever = await body(await editor.post("/api/links", { items: [{ ...ref(f), name: f.name }], ttlDays: 0 }));
    assert.equal(forever.links[0].expiresAt, null, "显式 ttlDays=0 仍可永不过期");
    assert.equal((await fetch(link, { redirect: "manual" })).status, 302);
    const proxied = await fetch(`${link}?mode=proxy`);
    assert.equal(proxied.status, 200);
    assert.equal(proxied.headers.get("cross-origin-resource-policy"), "cross-origin");
    assert.equal((await fetch(`${h.base}/b/${tamper(token, { fid: "Ff_salary" })}`, { redirect: "manual" })).status, 403);
    const expired = sign(APP_SECRET, "bed", { ...decodePayload(token), exp: Math.floor(Date.now() / 1000) - 1 });
    assert.equal((await fetch(`${h.base}/b/${expired}`, { redirect: "manual" })).status, 410);
    assert.equal((await fetch(`${h.base}/api/bed?fid=Ff_hello&sign=0123`, { redirect: "manual" })).status, 410);
  });

  it("文件床链接可被浏览器缓存（省请求额度）；登录态下载仍禁止缓存", async () => {
    const redirect = await fetch(link, { redirect: "manual" });
    assert.equal(redirect.status, 302);
    assert.equal(redirect.headers.get("cache-control"), "public, max-age=600");
    const proxied = await fetch(`${link}?mode=proxy`);
    assert.equal(proxied.headers.get("cache-control"), "public, max-age=3600");
    await proxied.body?.cancel();
    const root = await rootOf(editor);
    const f = await find(editor, root, "hello.txt");
    const dl = await editor.req("GET", `/api/file/download?${qs(f)}`, { redirect: "manual" });
    assert.equal(dl.status, 302);
    assert.equal(dl.headers.get("cache-control"), "no-store");
    const view = await editor.get(`/api/file/view?${qs(f)}`);
    assert.equal(view.headers.get("cache-control"), "private, no-store");
    await view.body?.cancel();
  });

  it("创建者被禁用后其链接失效；管理员可一键吊销全部链接", async () => {
    await admin.req("PATCH", `/api/admin/users/${users.editor1.id}`, { json: { disabled: true } });
    assert.equal((await fetch(link, { redirect: "manual" })).status, 410);
    await admin.req("PATCH", `/api/admin/users/${users.editor1.id}`, { json: { disabled: false } });
    assert.equal((await fetch(link, { redirect: "manual" })).status, 302);
    assert.equal((await admin.post("/api/admin/links/revoke-all")).status, 200);
    assert.equal((await fetch(link, { redirect: "manual" })).status, 410);
    await editor.login("editor1", PW);
  });
});

describe("SSRF / 输入限制 / 信息泄露", () => {
  it("分享链接解析只访问 https://pan.wo.cn", async () => {
    const before = JSON.stringify(h.mock.state.calls);
    for (const url of [
      `${h.mock.base}/s/abc`, "http://127.0.0.1/s/abc", "https://evil.example/s/abc", "https://pan.wo.cn.evil.example/s/abc",
      "https://user:pw@pan.wo.cn/s/abc", "https://pan.wo.cn:8443/s/abc", "file:///etc/passwd",
    ]) {
      const r = await viewer.post("/api/resolve", { url, code: "ab12" });
      assert.equal(r.status, 400, url);
    }
    assert.equal(JSON.stringify(h.mock.state.calls), before, "没有任何请求打到上游");
    const ok = await viewer.post("/api/resolve", { url: "https://pan.wo.cn/share?shareId=abcdef1234567890&shareCode=ab12" });
    assert.equal(ok.status, 200);
  });

  it("请求体过大 / 非 JSON / 格式错误", async () => {
    const big = { name: "x".repeat(70 * 1024) };
    assert.equal((await editor.post("/api/mkdir", big)).status, 413);
    assert.equal((await editor.req("POST", "/api/mkdir", { body: "a=b", headers: { "Content-Type": "application/x-www-form-urlencoded" } })).status, 415);
    assert.equal((await editor.req("POST", "/api/mkdir", { body: "{bad", headers: { "Content-Type": "application/json" } })).status, 400);
    assert.equal((await editor.get("/api/no-such-endpoint")).status, 404);
  });

  it("云盘令牌从不返回给前端", async () => {
    const token = h.mock.state.accessToken!;
    for (const path of ["/api/me", "/api/admin/wopan", "/api/admin/audit"]) {
      const text = await (await admin.get(path)).text();
      assert.ok(!text.includes(token.slice(0, 16)), path);
    }
  });

  it("账号手机号对非管理员打码", async () => {
    assert.match((await body(await viewer.get("/api/account"))).phone, /^\d{3}\*{4}\d{4}$/);
    assert.equal((await body(await admin.get("/api/account"))).phone, "13800001234");
  });

  it("审计日志记录了登录失败、上传、ACL 变更", async () => {
    const { entries } = await body(await admin.get("/api/admin/audit?limit=500"));
    const actions = new Set(entries.map((e: any) => `${e.action}:${e.ok}`));
    for (const a of ["login:false", "login:true", "upload:true", "acl_set:true", "user_create:true", "links_revoke_all:true"]) {
      assert.ok(actions.has(a), a);
    }
  });
});

describe("受限目录不能经由复制或移动带出", () => {
  async function deny(path: string, json: unknown) {
    const r = await editor.post(path, json);
    const data = await body(r);
    assert.equal(r.status, 403, `${path} → ${r.status} ${JSON.stringify(data)}`);
    assert.equal(data.code, "restricted");
  }

  it("授权编辑者也不能把受限文件夹、其中的文件或包含它的目录复制/移动到限制之外", async () => {
    const adminRoot = await rootOf(admin);
    const secret = await find(admin, adminRoot, "财务机密");
    const set = await admin.req("PUT", "/api/admin/acl", { json: { folder: ref(secret), name: secret.name, allowed: [users.editor1.id] } });
    assert.equal(set.status, 200);

    const eRoot = await rootOf(editor);
    const secret2 = await find(editor, eRoot, "财务机密");
    const pub = await find(editor, eRoot, "公开资料");
    const hello = await find(editor, eRoot, "hello.txt");
    const inside = await list(editor, secret2);
    const salary = inside.data.items.find((i: any) => i.name === "salary.xlsx");
    const sub = inside.data.items.find((i: any) => i.name === "子目录");
    assert.ok(salary && sub);
    const deep = await find(editor, sub, "deep.txt");

    await deny("/api/copy", { items: [ref(secret2)], target: ref(eRoot) });
    await deny("/api/copy", { items: [ref(salary)], target: ref(eRoot) });
    await deny("/api/copy", { items: [ref(deep)], target: ref(pub) });
    await deny("/api/move", { items: [ref(salary)], target: ref(eRoot) });
    await deny("/api/copy", { items: [ref(sub)], target: ref(pub) });
    // Still inside the same restriction.
    assert.equal((await editor.post("/api/copy", { items: [ref(salary)], target: ref(sub) })).status, 200);
    // Unrestricted files can still be copied.
    assert.equal((await editor.post("/api/copy", { items: [ref(hello)], target: ref(pub) })).status, 200);

    const freshRoot = await rootOf(admin);
    const freshSecret = await find(admin, freshRoot, "财务机密");
    const freshPub = await find(admin, freshRoot, "公开资料");
    assert.equal((await admin.post("/api/move", { items: [ref(freshSecret)], target: ref(freshPub) })).status, 200);
    const eRoot2 = await rootOf(editor);
    const pubWithSecret = await find(editor, eRoot2, "公开资料");
    await deny("/api/copy", { items: [ref(pubWithSecret)], target: ref(eRoot2) });
  });

  it("文件被移入受限目录后，移动前签发的 cap 不能再读取它", async () => {
    const vRoot = await rootOf(viewer);
    const hello = await find(viewer, vRoot, "hello.txt");
    const adminRoot = await rootOf(admin);
    const pub = await find(admin, adminRoot, "公开资料");
    const secret = await find(admin, pub, "财务机密");
    const helloAdmin = await find(admin, adminRoot, "hello.txt");
    const moved = await admin.post("/api/move", { items: [ref(helloAdmin)], target: ref(secret) });
    assert.equal(moved.status, 200, await moved.clone().text());
    const stale = await viewer.get(`/api/file/view?${qs(hello, { name: hello.name })}`);
    assert.equal(stale.status, 403);
    assert.equal((await body(stale)).code, "bad_cap");
    const again = await list(viewer, await rootOf(viewer));
    assert.ok(!again.data.items.some((i: any) => i.id === hello.id));
  });
});
