import { issueCap, parseItemRef, verifyCap, verifyRefs, type ItemRef } from "../auth/caps";
import { requirePermission } from "../auth/session";
import type { AclEntry, UserRecord } from "../control/types";
import { auditUser, authed } from "../context";
import { HttpError, json, readJson } from "../http";
import type { Router } from "../router";
import { intQuery, queryRef, validName } from "../validate";

export function canEnterFolder(user: UserRecord, rule: AclEntry | undefined): boolean {
  return !rule || user.role === "admin" || rule.allowed.includes(user.id);
}

function split(items: ItemRef[]): { dirList: string[]; fileList: string[] } {
  return {
    dirList: items.filter((i) => i.type === 0).map((i) => i.id),
    fileList: items.filter((i) => i.type === 1).map((i) => i.id),
  };
}

export function registerFileRoutes(router: Router): void {
  router.on("GET", "/api/list", async (ctx) => {
    const a = await authed(ctx);
    requirePermission(a.user, "read");
    const dir = await verifyCap(a.caps, parseItemRef(queryRef(ctx.url, 0), 0));
    const page = intQuery(ctx.url, "page", 0, 0, 100_000);
    const pageSize = intQuery(ctx.url, "pageSize", 50, 1, 200);
    const items = await a.wopan.list(dir.id, page, pageSize);
    const rules = new Map(a.acl.entries.map((e) => [e.folderId, e]));
    const isAdmin = a.user.role === "admin";

    const visible = items.filter((it) => it.type !== 0 || canEnterFolder(a.user, rules.get(it.id)));
    const out = await Promise.all(
      visible.map(async (it) => {
        const ref: ItemRef = { id: it.id, fid: it.fid, type: it.type === 0 ? 0 : 1 };
        const rule = it.type === 0 ? rules.get(it.id) : undefined;
        return {
          ...it,
          cap: await issueCap(a.caps, ref),
          restricted: !!rule,
          ...(isAdmin && rule ? { allowed: rule.allowed } : {}),
        };
      }),
    );
    return json({ items: out, page, pageSize, hasMore: items.length >= pageSize });
  });

  router.on("POST", "/api/mkdir", async (ctx) => {
    const a = await authed(ctx);
    requirePermission(a.user, "write");
    const body = await readJson(ctx.request);
    const parent = await verifyCap(a.caps, parseItemRef(body.parent, 0));
    const name = validName(body.name, "文件夹名称");
    await a.wopan.mkdir(parent.id, name);
    auditUser(a, "mkdir", `${parent.id}/${name}`);
    return json({ ok: true });
  });

  router.on("POST", "/api/rename", async (ctx) => {
    const a = await authed(ctx);
    requirePermission(a.user, "write");
    const body = await readJson(ctx.request);
    const item = await verifyCap(a.caps, parseItemRef(body.item));
    if (item.id === a.user.rootId) throw new HttpError(400, "不能重命名根目录", "bad_request");
    const name = validName(body.name);
    await a.wopan.rename(item.id, name, item.type);
    auditUser(a, "rename", `${item.id} -> ${name}`);
    return json({ ok: true });
  });

  router.on("POST", "/api/delete", async (ctx) => {
    const a = await authed(ctx);
    requirePermission(a.user, "write");
    const body = await readJson(ctx.request);
    const items = await verifyRefs(a.caps, body.items);
    guardRoot(a.user, items);
    const { dirList, fileList } = split(items);
    await a.wopan.delete(dirList, fileList);
    auditUser(a, "delete", items.map((i) => i.id).join(","));
    return json({ ok: true });
  });

  for (const op of ["move", "copy"] as const) {
    router.on("POST", `/api/${op}`, async (ctx) => {
      const a = await authed(ctx);
      requirePermission(a.user, "write");
      const body = await readJson(ctx.request);
      const items = await verifyRefs(a.caps, body.items);
      const target = await verifyCap(a.caps, parseItemRef(body.target, 0));
      if (op === "move") guardRoot(a.user, items);
      if (items.some((i) => i.type === 0 && i.id === target.id)) {
        throw new HttpError(400, "不能移动或复制到自身", "bad_request");
      }
      const { dirList, fileList } = split(items);
      if (op === "move") await a.wopan.move(target.id, dirList, fileList);
      else await a.wopan.copy(target.id, dirList, fileList);
      auditUser(a, op, `${items.map((i) => i.id).join(",")} -> ${target.id}`);
      return json({ ok: true });
    });
  }
}

function guardRoot(user: UserRecord, items: ItemRef[]): void {
  if (items.some((i) => i.type === 0 && (i.id === user.rootId || i.id === "0"))) {
    throw new HttpError(400, "不能操作根目录", "bad_request");
  }
}
