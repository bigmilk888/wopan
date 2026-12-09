/**
 * Capabilities: every item id the server hands to a user comes with an HMAC "cap" that binds
 * (user, user's root, ACL version, item id, fid, type, parent directory, expiry). Any operation
 * on an item must present a valid cap, which proves the user reached the item by listing a
 * folder they are allowed to see. Guessing or reusing ids from elsewhere therefore cannot
 * bypass folder rules.
 *
 * Changing folder rules, or moving an item into a stricter restriction, bumps the ACL version,
 * which invalidates every outstanding cap. Callers also re-check the parent chain on use
 * (see auth/access.ts) so a cap cannot be used to read content that now sits under a
 * restricted folder the user cannot enter.
 */
import type { UserRecord } from "../control/types";
import { appSecret, type Env } from "../env";
import { HttpError } from "../http";
import { deriveKey, nowSeconds, shortMac, verifyShortMac } from "./keys";

const CAP_TTL = 24 * 3600;
// 沃盘 file fid is base64 (`/`, `+`, `=`). Directory fid is often "" or "0".
const ID_RE = /^[A-Za-z0-9_.+/=-]{1,512}$/;
const FID_RE = /^[A-Za-z0-9_.+/=-]{0,512}$/;

export interface ItemRef {
  id: string;
  fid: string;
  type: 0 | 1;
  /** Directory this item was listed from. "0" is the cloud root; "-" is an assigned user-root anchor. */
  parentId: string;
}

export interface CapContext {
  key: CryptoKey;
  user: UserRecord;
  aclVersion: number;
}

export async function capContext(env: Env, user: UserRecord, aclVersion: number): Promise<CapContext> {
  return { key: await deriveKey(appSecret(env), "cap"), user, aclVersion };
}

function capData(ctx: CapContext, item: ItemRef, exp: number): string {
  return ["v2", ctx.user.id, ctx.user.rootId, ctx.aclVersion, item.type, item.id, item.fid, item.parentId, exp].join("|");
}

/** Expiry rounded up to the hour so repeated listings return identical caps. */
function capExpiry(): number {
  return Math.ceil((nowSeconds() + CAP_TTL) / 3600) * 3600;
}

export async function issueCap(ctx: CapContext, item: ItemRef): Promise<string> {
  const exp = capExpiry();
  return `${exp.toString(36)}.${await shortMac(ctx.key, capData(ctx, item, exp))}`;
}

export function parseItemRef(raw: unknown, expectType?: 0 | 1): ItemRef & { cap: string } {
  if (!raw || typeof raw !== "object") throw new HttpError(400, "缺少项目引用", "bad_request");
  const r = raw as Record<string, unknown>;
  const id = String(r.id ?? "");
  const fid = String(r.fid ?? r.id ?? "");
  const type = Number(r.type) === 0 ? 0 : 1;
  const parentId = String(r.parent ?? r.parentId ?? "");
  const cap = typeof r.cap === "string" ? r.cap : "";
  if (!ID_RE.test(id) || !FID_RE.test(fid)) throw new HttpError(400, "项目 ID 格式错误", "bad_request");
  if (!ID_RE.test(parentId) || !cap || cap.length > 64) throw new HttpError(403, "访问凭证无效或已失效，请刷新列表", "bad_cap");
  if (expectType !== undefined && type !== expectType) throw new HttpError(400, expectType === 0 ? "目标必须是文件夹" : "目标必须是文件", "bad_request");
  return { id, fid, type, parentId, cap };
}

export async function verifyCap(ctx: CapContext, ref: ItemRef & { cap: string }): Promise<ItemRef> {
  const dot = ref.cap.indexOf(".");
  const exp = dot > 0 ? parseInt(ref.cap.slice(0, dot), 36) : NaN;
  if (!Number.isFinite(exp)) throw new HttpError(403, "访问凭证无效", "bad_cap");
  if (exp < nowSeconds()) throw new HttpError(403, "访问凭证已过期，请刷新列表", "cap_expired");
  const valid = await verifyShortMac(ctx.key, capData(ctx, ref, exp), ref.cap.slice(dot + 1));
  if (!valid) throw new HttpError(403, "访问凭证无效或已失效，请刷新列表", "bad_cap");
  // Directory listings sign fid "" when 沃盘 sends no file id. Callers still need a non-empty fid.
  return { id: ref.id, fid: ref.fid || ref.id, type: ref.type, parentId: ref.parentId };
}

export async function verifyRefs(ctx: CapContext, raw: unknown, max = 500): Promise<ItemRef[]> {
  if (!Array.isArray(raw) || raw.length === 0) throw new HttpError(400, "缺少项目列表", "bad_request");
  if (raw.length > max) throw new HttpError(400, `一次最多操作 ${max} 个项目`, "bad_request");
  return Promise.all(raw.map((r) => verifyCap(ctx, parseItemRef(r))));
}
