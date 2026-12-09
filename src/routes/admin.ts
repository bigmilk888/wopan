import { openCap } from "../auth/access";
import { publicUser, requirePermission } from "../auth/session";
import { invalidateUser, rememberFolderParents, resetTokenCache, setAclCache, setLinkVersionCache, unwrap } from "../control/client";
import { ROLES, type Role, type UserPatch } from "../control/types";
import { auditUser, authed, type AuthedCtx, type Ctx } from "../context";
import { control, DEFAULT_BASE_URL } from "../env";
import { HttpError, json, readJson } from "../http";
import type { Router } from "../router";
import { intQuery, str, validName } from "../validate";
import { loginBySms, sendSmsCode } from "../wopan/protocol";

async function admin(ctx: Ctx): Promise<AuthedCtx> {
  const a = await authed(ctx);
  requirePermission(a.user, "admin");
  return a;
}

function parseRole(raw: unknown): Role {
  if (typeof raw !== "string" || !(ROLES as readonly string[]).includes(raw)) throw new HttpError(400, "角色无效", "bad_request");
  return raw as Role;
}

/** Root folder from a folder reference the admin obtained by listing (cap-checked). */
async function parseRoot(a: AuthedCtx, raw: unknown): Promise<{ rootId: string; rootName: string } | undefined> {
  if (raw === undefined) return undefined;
  if (raw === null || raw === "all") return { rootId: "0", rootName: "全部文件" };
  const folder = await openCap(a, raw, 0);
  const name = validName((raw as { name?: unknown }).name ?? folder.id, "文件夹名称");
  return { rootId: folder.id, rootName: name };
}

function baseUrl(ctx: Ctx): string {
  return (ctx.env.WOPAN_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, "");
}

export function registerAdminRoutes(router: Router): void {
  // ---- users
  router.on("GET", "/api/admin/users", async (ctx) => {
    await admin(ctx);
    return json({ users: (await control(ctx.env).listUsers()).map(publicUser) });
  });

  router.on("POST", "/api/admin/users", async (ctx) => {
    const a = await admin(ctx);
    const body = await readJson(ctx.request);
    const root = await parseRoot(a, body.root);
    const created = unwrap(
      await control(ctx.env).createUser({
        username: str(body, "username", 64),
        role: parseRole(body.role),
        ...root,
      }),
    );
    auditUser(a, "user_create", created.user.username, true, `role=${created.user.role} root=${created.user.rootId}`);
    return json({ user: publicUser(created.user), password: created.password }, 201);
  });

  router.on("PATCH", "/api/admin/users/:id", async (ctx) => {
    const a = await admin(ctx);
    const body = await readJson(ctx.request);
    const patch: UserPatch = {};
    if (body.role !== undefined) patch.role = parseRole(body.role);
    if (body.disabled !== undefined) {
      if (typeof body.disabled !== "boolean") throw new HttpError(400, "disabled 必须是布尔值", "bad_request");
      patch.disabled = body.disabled;
    }
    if (body.password !== undefined) patch.password = str(body, "password", 256);
    Object.assign(patch, await parseRoot(a, body.root));
    if (ctx.params.id === a.user.id && (patch.disabled || (patch.role && patch.role !== "admin"))) {
      throw new HttpError(400, "不能禁用自己或取消自己的管理员身份", "bad_request");
    }
    const user = unwrap(await control(ctx.env).updateUser(ctx.params.id, patch));
    invalidateUser(user.id);
    auditUser(a, "user_update", user.username, true, Object.keys(patch).join(","));
    return json({ user: publicUser(user) });
  });

  router.on("DELETE", "/api/admin/users/:id", async (ctx) => {
    const a = await admin(ctx);
    if (ctx.params.id === a.user.id) throw new HttpError(400, "不能删除自己", "bad_request");
    unwrap(await control(ctx.env).deleteUser(ctx.params.id));
    invalidateUser(ctx.params.id);
    auditUser(a, "user_delete", ctx.params.id);
    return json({ ok: true });
  });

  router.on("POST", "/api/admin/users/:id/revoke", async (ctx) => {
    const a = await admin(ctx);
    const user = unwrap(await control(ctx.env).revokeSessions(ctx.params.id));
    invalidateUser(user.id);
    auditUser(a, "user_revoke_sessions", user.username);
    return json({ ok: true });
  });

  router.on("POST", "/api/admin/users/:id/unfreeze", async (ctx) => {
    const a = await admin(ctx);
    const user = unwrap(await control(ctx.env).unfreezeUser(ctx.params.id));
    invalidateUser(user.id);
    auditUser(a, "user_unfreeze", user.username);
    return json({ user: publicUser(user) });
  });

  router.on("POST", "/api/admin/users/:id/reset-password", async (ctx) => {
    const a = await admin(ctx);
    const reset = unwrap(await control(ctx.env).resetPassword(ctx.params.id));
    invalidateUser(reset.user.id);
    auditUser(a, "user_reset_password", reset.user.username);
    return json({ user: publicUser(reset.user), password: reset.password });
  });

  // ---- folder rules
  router.on("GET", "/api/admin/acl", async (ctx) => {
    await admin(ctx);
    return json(await control(ctx.env).getAcl());
  });

  router.on("PUT", "/api/admin/acl", async (ctx) => {
    const a = await admin(ctx);
    const body = await readJson(ctx.request);
    const folder = await openCap(a, body.folder, 0);
    if (folder.id === "0") throw new HttpError(400, "不能限制根目录", "bad_request");
    if (folder.parentId !== "-" && folder.parentId !== folder.id) {
      await rememberFolderParents(ctx.env, [{ id: folder.id, parentId: folder.parentId }]);
    }
    const name = validName(body.name ?? folder.id, "文件夹名称");
    if (!Array.isArray(body.allowed) || body.allowed.some((u) => typeof u !== "string" || !/^[0-9a-f]{16}$/.test(u))) {
      throw new HttpError(400, "allowed 必须是用户 ID 列表", "bad_request");
    }
    const snapshot = await control(ctx.env).setFolderAcl(folder.id, name, body.allowed as string[]);
    setAclCache(snapshot);
    auditUser(a, "acl_set", `${folder.id} (${name})`, true, `allowed=${(body.allowed as string[]).length}`);
    return json(snapshot);
  });

  router.on("DELETE", "/api/admin/acl/:folderId", async (ctx) => {
    const a = await admin(ctx);
    const snapshot = await control(ctx.env).setFolderAcl(ctx.params.folderId, "", null);
    setAclCache(snapshot);
    auditUser(a, "acl_remove", ctx.params.folderId);
    return json(snapshot);
  });

  // ---- wopan account
  router.on("GET", "/api/admin/wopan", async (ctx) => {
    await admin(ctx);
    return json(await control(ctx.env).wopanStatus());
  });

  router.on("POST", "/api/admin/wopan/sms", async (ctx) => {
    const a = await admin(ctx);
    const body = await readJson(ctx.request);
    const phone = str(body, "phone", 20).trim();
    if (!/^1\d{10}$/.test(phone)) throw new HttpError(400, "手机号格式不正确", "bad_request");
    unwrap(await control(ctx.env).rateLimit("sms:minute", 1, 60));
    unwrap(await control(ctx.env).rateLimit("sms:day", 10, 86400));
    await sendSmsCode(baseUrl(ctx), phone);
    auditUser(a, "wopan_sms", phone.replace(/^(\d{3})\d+(\d{4})$/, "$1****$2"));
    return json({ ok: true });
  });

  router.on("POST", "/api/admin/wopan/login", async (ctx) => {
    const a = await admin(ctx);
    const body = await readJson(ctx.request);
    const phone = str(body, "phone", 20).trim();
    const code = str(body, "code", 12).trim();
    if (!/^1\d{10}$/.test(phone)) throw new HttpError(400, "手机号格式不正确", "bad_request");
    if (!/^\d{4,8}$/.test(code)) throw new HttpError(400, "验证码格式不正确", "bad_request");
    unwrap(await control(ctx.env).rateLimit("sms:verify", 10, 600));
    const tokens = await loginBySms(baseUrl(ctx), phone, code);
    await control(ctx.env).setWopanTokens(tokens, { uid: a.user.id, username: a.user.username, ip: ctx.ip });
    resetTokenCache();
    return json({ ok: true });
  });

  router.on("POST", "/api/admin/wopan/refresh", async (ctx) => {
    const a = await admin(ctx);
    unwrap(await control(ctx.env).refreshWopanToken(null));
    resetTokenCache();
    auditUser(a, "wopan_manual_refresh", "");
    return json({ ok: true });
  });

  // ---- links & audit
  router.on("POST", "/api/admin/links/revoke-all", async (ctx) => {
    const a = await admin(ctx);
    setLinkVersionCache(await control(ctx.env).revokeAllLinks());
    auditUser(a, "links_revoke_all", "");
    return json({ ok: true });
  });

  router.on("GET", "/api/admin/audit", async (ctx) => {
    await admin(ctx);
    const limit = intQuery(ctx.url, "limit", 100, 1, 500);
    const before = intQuery(ctx.url, "before", 0, 0, Number.MAX_SAFE_INTEGER);
    return json({ entries: await control(ctx.env).listAudit(limit, before || undefined) });
  });
}
