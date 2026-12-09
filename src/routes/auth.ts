import { issueCap } from "../auth/caps";
import { clearSessionCookie, issueSession, publicUser, sessionCookie, assertSameOrigin } from "../auth/session";
import { invalidateUser, revokeSession, unwrap } from "../control/client";
import { audit, auditUser, authed, type Ctx } from "../context";
import { control } from "../env";
import { HttpError, json, readJson } from "../http";
import type { Router } from "../router";
import { str } from "../validate";

export function registerAuthRoutes(router: Router): void {
  router.on("POST", "/api/auth/login", async (ctx: Ctx) => {
    // Login always comes from the page itself; reject cross-site login CSRF.
    assertSameOrigin(ctx.request);
    const body = await readJson(ctx.request);
    const username = str(body, "username", 64);
    const password = str(body, "password", 256);
    if (!username || !password) throw new HttpError(400, "请输入用户名和密码", "bad_request");
    const user = unwrap(await control(ctx.env).authenticate(username, password, ctx.ip));
    invalidateUser(user.id);
    const { token, maxAge } = await issueSession(ctx.env, user);
    const headers = { "Set-Cookie": sessionCookie(ctx.request, token, maxAge) };
    // API clients may ask for the bearer token explicitly; the browser UI never does.
    const payload: Record<string, unknown> = { user: publicUser(user), expiresIn: maxAge };
    if (body.bearer === true) payload.token = token;
    return json(payload, 200, headers);
  });

  router.on("POST", "/api/auth/logout", async (ctx) => {
    let a;
    try {
      a = await authed(ctx);
    } catch {
      // Logging out without a valid session is still fine.
    }
    if (a) {
      // Revoke before clearing the cookie so a stolen copy of this token dies with the logout.
      await revokeSession(ctx.env, a.auth.sid, a.auth.exp);
      auditUser(a, "logout", a.user.username);
    }
    return json({ ok: true }, 200, { "Set-Cookie": clearSessionCookie(ctx.request) });
  });

  router.on("GET", "/api/me", async (ctx) => {
    const a = await authed(ctx);
    // "-" means the parent above an assigned subtree root is not part of the cap; "0" is the cloud root.
    const parentId = a.user.rootId === "0" ? "0" : "-";
    const root = { id: a.user.rootId, fid: a.user.rootId, type: 0 as const, parentId };
    const wopan = await control(ctx.env).wopanStatus();
    return json({
      user: publicUser(a.user),
      root: { id: root.id, fid: root.fid, type: root.type, parent: parentId, name: a.user.rootName, cap: await issueCap(a.caps, root) },
      wopan: { configured: wopan.configured },
    });
  });

  router.on("POST", "/api/me/password", async (ctx) => {
    const a = await authed(ctx);
    const body = await readJson(ctx.request);
    const user = unwrap(await control(ctx.env).changePassword(a.user.id, str(body, "oldPassword", 256), str(body, "newPassword", 256), ctx.ip));
    invalidateUser(user.id);
    const { token, maxAge } = await issueSession(ctx.env, user);
    return json({ ok: true }, 200, { "Set-Cookie": sessionCookie(ctx.request, token, maxAge) });
  });

  router.on("POST", "/api/me/logout-all", async (ctx) => {
    const a = await authed(ctx);
    unwrap(await control(ctx.env).revokeSessions(a.user.id));
    invalidateUser(a.user.id);
    audit(ctx, { uid: a.user.id, username: a.user.username, action: "logout_all", target: a.user.username, ok: true });
    return json({ ok: true }, 200, { "Set-Cookie": clearSessionCookie(ctx.request) });
  });
}
