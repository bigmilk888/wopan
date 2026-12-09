import { verifyRefs } from "../auth/caps";
import { requirePermission } from "../auth/session";
import { unwrap } from "../control/client";
import { auditUser, authed } from "../context";
import { control } from "../env";
import { HttpError, json, readJson } from "../http";
import type { Router } from "../router";
import { str } from "../validate";
import { parseShareLink, resolveShare } from "../wopan/share";

export function registerShareRoutes(router: Router): void {
  router.on("POST", "/api/share", async (ctx) => {
    const a = await authed(ctx);
    requirePermission(a.user, "share");
    const body = await readJson(ctx.request);
    const items = await verifyRefs(a.caps, body.items, 100);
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
    const result = await resolveShare(a.wopan, parsed.shareId, parsed.shareCode);
    auditUser(a, "resolve_share", parsed.shareId);
    return json(result);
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
