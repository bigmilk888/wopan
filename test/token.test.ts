/**
 * 沃盘的 RSP_CODE 9999 既表示「令牌过期」，繁忙时也会偶发返回。偶发的 9999 不应触发刷新，
 * 刷新失败（如 8005）也不应让一个仍然有效的令牌下的请求报「请重新登录」。
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { ADMIN, Client, body, qs, startHarness, type Harness } from "./harness.ts";

let h: Harness;
let admin: Client;
let root: any;

before(async () => {
  h = await startHarness();
  admin = new Client(h.base);
  assert.equal((await admin.login(ADMIN.username, ADMIN.password)).status, 200);
  root = (await body(await admin.get("/api/me"))).root;
});

after(async () => {
  await h?.stop();
});

describe("云盘令牌：偶发 9999 与刷新失败", () => {
  it("偶发一次 9999：用同一个令牌重试成功，不去刷新令牌", async () => {
    const before = h.mock.state.refreshCalls + h.mock.state.failedRefreshCalls;
    h.mock.spurious9999 = 1;
    const r = await admin.get(`/api/list?${qs(root)}`);
    assert.equal(r.status, 200);
    assert.equal(h.mock.state.refreshCalls + h.mock.state.failedRefreshCalls, before, "没有调用刷新接口");
  });

  it("连续 9999 触发刷新、刷新被拒（8005），但原令牌其实有效：请求照常成功", async () => {
    h.mock.refreshRejects = true;
    h.mock.spurious9999 = 2;
    const r = await admin.get(`/api/list?${qs(root)}`);
    assert.equal(r.status, 200, "原令牌仍有效，不应报「请管理员重新登录」");
    assert.equal(h.mock.state.failedRefreshCalls, 1);
  });

  it("令牌真的失效且刷新被拒：报错提示管理员重新登录", async () => {
    h.mock.refreshRejects = true;
    h.mock.expireAccessToken();
    const r = await admin.get(`/api/list?${qs(root)}`);
    assert.equal(r.status, 502);
    assert.match((await body(r)).error, /重新登录云盘/);
  });
});
