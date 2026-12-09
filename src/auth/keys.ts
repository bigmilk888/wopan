import { b64urlDecode, b64urlEncode, fromUtf8, timingSafeEqual, utf8 } from "../util/encoding";

/** Distinct key purposes; a token signed for one purpose never verifies for another. */
export type KeyPurpose = "session" | "cap" | "upload" | "bed" | "share" | "bootstrap";

// Resolved keys only; never share a pending Promise across requests.
const keyCache = new Map<string, CryptoKey>();

export async function deriveKey(secret: string, purpose: string): Promise<CryptoKey> {
  const cacheKey = `${purpose}\u0000${secret}`;
  const cached = keyCache.get(cacheKey);
  if (cached) return cached;
  const base = await crypto.subtle.importKey("raw", utf8(secret), "HKDF", false, ["deriveKey"]);
  const key = await crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: utf8("wopan-worker/v2"), info: utf8(purpose) },
    base,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign", "verify"],
  );
  keyCache.set(cacheKey, key);
  if (keyCache.size > 64) keyCache.delete(keyCache.keys().next().value as string);
  return key;
}

export async function hmac(key: CryptoKey, data: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, utf8(data)));
}

/**
 * Compact signed token: base64url(JSON payload) "." base64url(HMAC-SHA256).
 * Payload must contain `exp` (unix seconds); 0 means no expiry.
 */
export async function signToken(key: CryptoKey, payload: Record<string, unknown>): Promise<string> {
  const body = b64urlEncode(utf8(JSON.stringify(payload)));
  const mac = await hmac(key, body);
  return `${body}.${b64urlEncode(mac)}`;
}

export type VerifyResult<T> = { ok: true; payload: T } | { ok: false; reason: "malformed" | "signature" | "expired" };

export async function verifyToken<T extends { exp: number }>(key: CryptoKey, token: string, now = nowSeconds()): Promise<VerifyResult<T>> {
  if (typeof token !== "string" || token.length > 4096) return { ok: false, reason: "malformed" };
  const dot = token.indexOf(".");
  if (dot <= 0 || dot !== token.lastIndexOf(".")) return { ok: false, reason: "malformed" };
  const body = token.slice(0, dot);
  let sig: Uint8Array;
  try {
    sig = b64urlDecode(token.slice(dot + 1));
  } catch {
    return { ok: false, reason: "malformed" };
  }
  const valid = await crypto.subtle.verify("HMAC", key, sig, utf8(body));
  if (!valid) return { ok: false, reason: "signature" };
  let payload: T;
  try {
    payload = JSON.parse(fromUtf8(b64urlDecode(body))) as T;
  } catch {
    return { ok: false, reason: "malformed" };
  }
  if (!payload || typeof payload !== "object" || typeof payload.exp !== "number") return { ok: false, reason: "malformed" };
  if (payload.exp !== 0 && payload.exp < now) return { ok: false, reason: "expired" };
  return { ok: true, payload };
}

/** Truncated MAC (128 bit) used for per-item capabilities. */
export async function shortMac(key: CryptoKey, data: string): Promise<string> {
  return b64urlEncode((await hmac(key, data)).subarray(0, 16));
}

export async function verifyShortMac(key: CryptoKey, data: string, mac: string): Promise<boolean> {
  let given: Uint8Array;
  try {
    given = b64urlDecode(mac);
  } catch {
    return false;
  }
  const expected = (await hmac(key, data)).subarray(0, 16);
  return timingSafeEqual(given, expected);
}

export function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}
