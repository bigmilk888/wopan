import { assertRelocation, canEnterFolder, commitRelocation, openCap, openCaps } from "../auth/access";
import { issueCap, type ItemRef } from "../auth/caps";
import { requirePermission } from "../auth/session";
import { rememberFolderParents } from "../control/client";
import type { UserRecord } from "../control/types";
import { auditUser, authed } from "../context";
import { HttpError, json, readJson } from "../http";
import type { Router } from "../router";
import { intQuery, queryRef, validName } from "../validate";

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
    const dir = await openCap(a, queryRef(ctx.url, 0), 0);
    const page = intQuery(ctx.url, "page", 0, 0, 100_000);
    const pageSize = intQuery(ctx.url, "pageSize", 50, 1, 200);
    const items = await a.wopan.list(dir.id, page, pageSize);
    const rules = new Map(a.acl.entries.map((e) => [e.folderId, e]));
    const isAdmin = a.user.role === "admin";
    // Record every child folder, including ones this user is not allowed to see, so later
    // copy/move can tell whether a directory contains a restricted folder.
    const parents = items.filter((it) => it.type === 0).map((it) => ({ id: it.id, parentId: dir.id }));
    if (dir.id !== "0" && dir.parentId !== "-" && dir.parentId !== dir.id) parents.push({ id: dir.id, parentId: dir.parentId });
    await rememberFolderParents(ctx.env, parents);

    const visible = items.filter((it) => it.type !== 0 || canEnterFolder(a.user, rules.get(it.id)));
    const out = await Promise.all(
      visible.map(async (it) => {
        const ref: ItemRef = { id: it.id, fid: it.fid, type: it.type === 0 ? 0 : 1, parentId: dir.id };
        const rule = it.type === 0 ? rules.get(it.id) : undefined;
        return {
          ...it,
          parent: dir.id,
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
    const parent = await openCap(a, body.parent, 0);
    const name = validName(body.name, "文件夹名称");
    if (body.ensure !== true) {
      await a.wopan.mkdir(parent.id, name);
      auditUser(a, "mkdir", `${parent.id}/${name}`);
      return json({ ok: true });
    }
    // ensure：上传整个文件夹时用。已有同名文件夹就复用，没有才新建；返回文件夹引用（含 cap）供后续上传。
    const findChild = async () => {
      for (let page = 0; page < 50; page++) {
        const items = await a.wopan.list(parent.id, page, 200);
        const hit = items.find((it) => it.type === 0 && it.name === name);
        if (hit || items.length < 200) return hit ?? null;
      }
      return null;
    };
    let folder = await findChild();
    let created = false;
    if (!folder) {
      await a.wopan.mkdir(parent.id, name);
      created = true;
      auditUser(a, "mkdir", `${parent.id}/${name}`);
      folder = await findChild();
      if (!folder) { await new Promise((r) => setTimeout(r, 800)); folder = await findChild(); }
      if (!folder) throw new HttpError(502, "文件夹已创建，但云盘暂时查不到，请稍后重试", "mkdir_lookup");
    }
    const rule = a.acl.entries.find((e) => e.folderId === folder.id);
    if (!canEnterFolder(a.user, rule)) throw new HttpError(403, `已有同名文件夹「${name}」且你无权访问`, "forbidden");
    await rememberFolderParents(ctx.env, [{ id: folder.id, parentId: parent.id }]);
    const ref: ItemRef = { id: folder.id, fid: folder.fid, type: 0, parentId: parent.id };
    return json({ ok: true, created, folder: { ...folder, parent: parent.id, cap: await issueCap(a.caps, ref), restricted: !!rule } });
  });

  router.on("POST", "/api/rename", async (ctx) => {
    const a = await authed(ctx);
    requirePermission(a.user, "write");
    const body = await readJson(ctx.request);
    const item = await openCap(a, body.item);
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
    const items = await openCaps(a, body.items);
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
      const items = await openCaps(a, body.items);
      const target = await openCap(a, body.target, 0);
      if (op === "move") guardRoot(a.user, items);
      if (items.some((i) => i.type === 0 && i.id === target.id)) {
        throw new HttpError(400, "不能移动或复制到自身", "bad_request");
      }
      const plan = await assertRelocation(a, items, target, op);
      const { dirList, fileList } = split(items);
      if (op === "move") await a.wopan.move(target.id, dirList, fileList);
      else await a.wopan.copy(target.id, dirList, fileList);
      await commitRelocation(ctx.env, plan);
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
