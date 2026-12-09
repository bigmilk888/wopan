import { openCaps } from "../auth/access";
import { requirePermission } from "../auth/session";
import { unwrap } from "../control/client";
import { auditUser, authed } from "../context";
import { control } from "../env";
import { HttpError, json, readJson } from "../http";
import type { Router } from "../router";
import { str } from "../validate";
import { deriveKey, nowSeconds, signToken, verifyToken } from "../auth/keys";
import { appSecret } from "../env";
import { displayName } from "../validate";
import { parseShareLink, shareDir, shareTop, type ShareEntry } from "../wopan/share";
import { proxyFile, redirect } from "./transfer";
import type { AuthedCtx } from "../context";

/** Resolved-share tokens: a share token lets its user list folders inside that share, a file token lets them fetch that one file. */
interface ShareToken { u: string; s: string; exp: number }
interface FileToken { u: string; f: string; n: string; exp: number }
const SHARE_TOKEN_TTL_S = 2 * 3600;
const DIR_ID_RE = /^[0-9A-Za-z_-]{1,128}$/;

const shareKey = (ctx: AuthedCtx) => deriveKey(appSecret(ctx.env), "share");

async function presentEntries(ctx: AuthedCtx, entries: ShareEntry[]) {
  const key = await shareKey(ctx);
  const exp = nowSeconds() + SHARE_TOKEN_TTL_S;
  return Promise.all(entries.map(async (e) => e.type === 0
    ? { name: e.name, type: 0, id: e.id }
    : { name: e.name, type: 1, size: e.size, t: await signToken(key, { u: ctx.user.id, f: e.fid, n: e.name, exp } satisfies FileToken) }));
}

async function openFileToken(ctx: AuthedCtx, token: string): Promise<FileToken> {
  const r = await verifyToken<FileToken>(await shareKey(ctx), token);
  if (!r.ok || r.payload.u !== ctx.user.id || typeof r.payload.f !== "string") throw new HttpError(403, "链接无效或已过期，请重新解析分享", "bad_link");
  return r.payload;
}

export function registerShareRoutes(router: Router): void {
  router.on("POST", "/api/share", async (ctx) => {
    const a = await authed(ctx);
    requirePermission(a.user, "share");
    const body = await readJson(ctx.request);
    const items = await openCaps(a, body.items, 100);
    const days = body.days === undefined ? 7 : Number(body.days);
    if (!Number.isInteger(days) || days < 0 || days > 36500) throw new HttpError(400, "分享天数无效", "bad_request");
    const files = items.filter((i) => i.type === 1).map((i) => i.id);
    const dirs = items.filter((i) => i.type === 0).map((i) => i.id);
    const result = await a.wopan.share(files, dirs, days);
    auditUser(a, "share", items.map((i) => i.id).join(","), true, `days=${days}`);
    return json({ shareUrl: result.url ?? null, shareCode: result.code ?? null });
  });

  router.on("POST", "/api/resolve", async (ctx) => {
    const a = await authed(ctx);
    requirePermission(a.user, "read");
    unwrap(await control(ctx.env).rateLimit(`resolve:${a.user.id}`, 20, 60));
    const body = await readJson(ctx.request);
    const parsed = await parseShareLink(str(body, "url", 2048), str(body, "code", 16).trim());
    if (!parsed.shareCode) throw new HttpError(400, "缺少提取码，请在链接中附带或单独提供提取码", "bad_request");
    const top = await shareTop(a.wopan, parsed.shareId, parsed.shareCode);
    auditUser(a, "resolve_share", parsed.shareId);
    if (!top.length) throw new HttpError(404, "分享中没有可下载的文件", "not_found");
    if (top.length === 1 && top[0].type === 1) {
      return json({ url: await a.wopan.getDownloadUrl(top[0].fid), name: top[0].name, packed: false });
    }
    // 文件夹 / 多个文件：联通的打包下载已不可用（只返回空壳 zip），改为列出文件，逐个取链接。
    const share = await signToken(await shareKey(a), { u: a.user.id, s: parsed.shareId, exp: nowSeconds() + SHARE_TOKEN_TTL_S } satisfies ShareToken);
    const first = top[0].name;
    return json({ multi: true, name: top.length === 1 ? first : `${first} 等 ${top.length} 项`, share, items: await presentEntries(a, top) });
  });

  // One folder inside a resolved share.
  router.on("GET", "/api/resolve/dir", async (ctx) => {
    const a = await authed(ctx);
    requirePermission(a.user, "read");
    unwrap(await control(ctx.env).rateLimit(`resolvex:${a.user.id}`, 600, 60));
    const r = await verifyToken<ShareToken>(await shareKey(a), ctx.url.searchParams.get("s") || "");
    if (!r.ok || r.payload.u !== a.user.id) throw new HttpError(403, "解析结果已过期，请重新解析分享", "bad_link");
    const id = ctx.url.searchParams.get("id") || "";
    if (!DIR_ID_RE.test(id)) throw new HttpError(400, "文件夹参数无效", "bad_request");
    return json({ items: await presentEntries(a, await shareDir(a.wopan, r.payload.s, id)) });
  });

  // One file of a resolved share: 302 to the direct link, ?mode=link for JSON, ?mode=proxy to stream through us.
  router.on("GET", "/api/resolve/file", async (ctx) => {
    const a = await authed(ctx);
    requirePermission(a.user, "read");
    unwrap(await control(ctx.env).rateLimit(`resolvex:${a.user.id}`, 600, 60));
    const t = await openFileToken(a, ctx.url.searchParams.get("t") || "");
    const url = await a.wopan.getDownloadUrl(t.f);
    const mode = ctx.url.searchParams.get("mode");
    if (mode === "proxy") return proxyFile(ctx.request, url, displayName(t.n, "download"), "attachment");
    if (mode === "link") return json({ url });
    return redirect(url);
  });

  // Direct links for many files at once (copy-all). Up to 100 per call.
  router.on("POST", "/api/resolve/links", async (ctx) => {
    const a = await authed(ctx);
    requirePermission(a.user, "read");
    unwrap(await control(ctx.env).rateLimit(`resolvex:${a.user.id}`, 600, 60));
    const body = await readJson(ctx.request);
    const ts = Array.isArray(body.ts) ? body.ts : null;
    if (!ts || !ts.length || ts.length > 100 || ts.some((x) => typeof x !== "string")) throw new HttpError(400, "参数无效", "bad_request");
    const tokens = await Promise.all((ts as string[]).map((x) => openFileToken(a, x)));
    const urls = await a.wopan.getDownloadUrls([...new Set(tokens.map((x) => x.f))]);
    return json({ links: tokens.map((x) => urls.get(x.f) ?? null) });
  });

  router.on("GET", "/api/account", async (ctx) => {
    const a = await authed(ctx);
    requirePermission(a.user, "read");
    const { phone, usage } = await a.wopan.accountInfo();
    const info = (usage.usageInfo as Record<string, unknown>) || {};
    const isAdmin = a.user.role === "admin";
    return json({
      phone: isAdmin ? phone : phone.replace(/^(\d{3})\d+(\d{4})$/, "$1****$2"),
      totalSize: Number(info.byteTotalSize || 0),
      usedSize: Number(info.byteUsedSize || 0),
      imageSize: Number(info.imageSize || 0),
      videoSize: Number(info.videoSize || 0),
      audioSize: Number(info.audioSize || 0),
      otherSize: Number(info.otherSize || 0),
      vipLevel: typeof usage.vipLevel === "string" ? usage.vipLevel : "",
      expireTime: typeof usage.expireTime === "string" ? usage.expireTime : "",
    });
  });
}
