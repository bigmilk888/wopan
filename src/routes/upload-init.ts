import { openCap } from "../auth/access";
import { deriveKey, nowSeconds, signToken } from "../auth/keys";
import { requirePermission } from "../auth/session";
import { authed, type AuthedCtx, type Ctx } from "../context";
import { appSecret, maxUploadBytes, relayConfig } from "../env";
import { HttpError, json, readJson } from "../http";
import type { Router } from "../router";
import { str, validName } from "../validate";
import { WopanClient } from "../wopan/client";
import { PART_SIZE } from "../wopan/protocol";

export interface UploadToken {
  u: string; dir: string; n: string; s: number; ct: string;
  uid: string; tp: number; bn: string; exp: number;
}

// The whole batch shares one authenticated directory. Every file still has
// distinct upload IDs, size checks and a separately signed session.
async function issue(ctx: AuthedCtx, dir: string, key: CryptoKey, raw: unknown) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new HttpError(400, "文件信息无效", "bad_request");
  const body = raw as Record<string, unknown>;
  const fileName = validName(body.fileName, "文件名");
  const fileSize = Number(body.fileSize);
  if (!Number.isSafeInteger(fileSize) || fileSize < 0) throw new HttpError(400, "文件大小无效", "bad_request");
  if (fileSize === 0) throw new HttpError(400, "不支持上传 0 字节文件", "empty_file");
  if (fileSize > maxUploadBytes(ctx.env)) throw new HttpError(413, "文件超过允许的最大大小", "payload_too_large");
  const contentType = (str(body, "contentType", 128) || "application/octet-stream").replace(/[^\w.+/-]/g, "");
  const ids = WopanClient.newUploadIds(fileSize);
  const session = await signToken(key, {
    u: ctx.user.id, dir, n: fileName, s: fileSize, ct: contentType,
    uid: ids.uniqueId, tp: ids.totalPart, bn: ids.batchNo, exp: nowSeconds() + 24 * 3600,
  } satisfies UploadToken);
  const relay = relayConfig(ctx.env);
  return { session, partSize: PART_SIZE, totalPart: ids.totalPart, ...(relay ? { relay: relay.url } : {}) };
}

async function init(ctx: Ctx, batch: boolean) {
  const a = await authed(ctx);
  requirePermission(a.user, "write");
  const body = await readJson(ctx.request);
  const dir = await openCap(a, body.dir, 0);
  const key = await deriveKey(appSecret(ctx.env), "upload");
  if (!batch) return json(await issue(a, dir.id, key, body));
  if (!Array.isArray(body.files) || !body.files.length || body.files.length > 16) {
    throw new HttpError(400, "每次可初始化 1–16 个文件", "bad_request");
  }
  const results = await Promise.all(body.files.map(async (file) => {
    try {
      return await issue(a, dir.id, key, file);
    } catch (e) {
      if (!(e instanceof HttpError) || e.status >= 500) throw e;
      return { status: e.status, code: e.code, error: e.message };
    }
  }));
  return json({ results });
}

export function registerUploadInit(router: Router): void {
  router.on("POST", "/api/upload/init", (ctx) => init(ctx, false));
  router.on("POST", "/api/upload/init-batch", (ctx) => init(ctx, true));
}
