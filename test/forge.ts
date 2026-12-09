/** Re-implements the worker's token format in Node so tests can forge / tamper tokens. */
import { createHmac, hkdfSync } from "node:crypto";

const b64url = (b: Buffer) => b.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export function derive(secret: string, purpose: string): Buffer {
  return Buffer.from(hkdfSync("sha256", Buffer.from(secret), Buffer.from("wopan-worker/v2"), Buffer.from(purpose), 32));
}

export function sign(secret: string, purpose: string, payload: Record<string, unknown>): string {
  const body = b64url(Buffer.from(JSON.stringify(payload)));
  const mac = createHmac("sha256", derive(secret, purpose)).update(body).digest();
  return `${body}.${b64url(mac)}`;
}

export function decodePayload(token: string): any {
  return JSON.parse(Buffer.from(token.split(".")[0].replace(/-/g, "+").replace(/_/g, "/"), "base64").toString());
}

/** Re-encodes a token payload without re-signing (signature becomes invalid). */
export function tamper(token: string, patch: Record<string, unknown>): string {
  const payload = { ...decodePayload(token), ...patch };
  return `${b64url(Buffer.from(JSON.stringify(payload)))}.${token.split(".")[1]}`;
}

export function forgeCap(secret: string, d: { uid: string; rootId: string; aclVersion: number; type: 0 | 1; id: string; fid: string; parentId?: string }, exp = Math.ceil((Date.now() / 1000 + 3600) / 3600) * 3600): string {
  const data = ["v2", d.uid, d.rootId, d.aclVersion, d.type, d.id, d.fid, d.parentId ?? "0", exp].join("|");
  const mac = createHmac("sha256", derive(secret, "cap")).update(data).digest().subarray(0, 16);
  return `${exp.toString(36)}.${b64url(mac)}`;
}
