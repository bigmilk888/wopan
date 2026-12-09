/**
 * Low-level wopan (联通云盘) protocol, ported from OpenListTeam/wopan-sdk-go.
 * Pure functions only: no knowledge of users, sessions or storage.
 */
import { HttpError } from "../http";
import { base64ToBytes, bytesToBase64, fromUtf8, utf8 } from "../util/encoding";
import { md5 } from "../util/md5";

export const CHANNEL_WOHOME = "wohome";
export const CHANNEL_WOCLOUD = "wocloud";
export const CHANNEL_API_USER = "api-user";
export const CLIENT_ID = "1001000021";
export const CLIENT_SECRET = "XFmi9GS2hzk98jGX";
/** H5 web login (phone + SMS) uses a separate client id/secret pair. */
export const LOGIN_CLIENT_ID = "1001000035";
export const LOGIN_CLIENT_SECRET = "iELf0UL07o6I8eRK";
export const APP_ID = "10000001";
export const IV = "wNSOYIB1k1DjY5lA";
export const PART_SIZE = 8 * 1024 * 1024;
/** Upstream response code meaning "access token expired". */
export const RSP_TOKEN_EXPIRED = "9999";

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

export class WopanTokenExpired extends Error {
  constructor() {
    super("wopan access token expired");
  }
}

export function commonHeaders(): Record<string, string> {
  return {
    Origin: "https://pan.wo.cn",
    Referer: "https://pan.wo.cn/",
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/114 Safari/537.36",
  };
}

export function calHeader(channel: string, key: string): JsonObject {
  const resTime = Date.now();
  const reqSeq = Math.floor(Math.random() * 8999) + 100000;
  const version = "";
  return { key, resTime, reqSeq, channel, sign: md5(`${key}${resTime}${reqSeq}${channel}${version}`), version };
}

// Resolved keys only; never share a pending Promise across requests.
const aesKeyCache = new Map<string, CryptoKey>();
async function aesKey(rawKey: string): Promise<CryptoKey> {
  const cached = aesKeyCache.get(rawKey);
  if (cached) return cached;
  const key = await crypto.subtle.importKey("raw", utf8(rawKey), "AES-CBC", false, ["encrypt", "decrypt"]);
  aesKeyCache.set(rawKey, key);
  if (aesKeyCache.size > 32) aesKeyCache.delete(aesKeyCache.keys().next().value as string);
  return key;
}

export async function encryptWithKey(rawKey: string, param: JsonValue): Promise<string> {
  const encrypted = await crypto.subtle.encrypt({ name: "AES-CBC", iv: utf8(IV) }, await aesKey(rawKey), utf8(JSON.stringify(param)));
  return bytesToBase64(new Uint8Array(encrypted));
}

export async function decryptWithKey(rawKey: string, content: string): Promise<string> {
  const decrypted = await crypto.subtle.decrypt({ name: "AES-CBC", iv: utf8(IV) }, await aesKey(rawKey), base64ToBytes(content));
  return fromUtf8(decrypted);
}

/** Business params are AES-encrypted with the first 16 chars of the access token. */
export const tokenKey = (accessToken: string): string => accessToken.slice(0, 16);

async function readUpstreamJson(res: Response, what: string): Promise<JsonObject> {
  const text = await res.text();
  if (!res.ok) {
    console.error(`${what}: upstream HTTP ${res.status}`, text.slice(0, 500));
    throw new HttpError(502, `${what}失败（上游 HTTP ${res.status}）`, "upstream");
  }
  try {
    const parsed = JSON.parse(text) as JsonValue;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch {
    // fallthrough
  }
  console.error(`${what}: upstream returned non-JSON`, text.slice(0, 500));
  throw new HttpError(502, `${what}失败（上游响应格式错误）`, "upstream");
}

function upstreamFailure(what: string, code: unknown, desc: unknown): HttpError {
  const safeDesc = typeof desc === "string" ? desc.slice(0, 200) : "";
  return new HttpError(502, `${what}失败：${String(code ?? "")}${safeDesc ? ` ${safeDesc}` : ""}`, "upstream");
}

export interface WoHomeOptions {
  baseUrl: string;
  accessToken: string;
  key: string;
  param: JsonObject;
  /** Extra body fields; `secretType: "clientSecret"` switches the AES key to CLIENT_SECRET. */
  bodyExtra?: JsonObject;
}

/** Calls wohome/dispatcher. Throws WopanTokenExpired on RSP_CODE 9999. */
export async function callWoHome(opts: WoHomeOptions): Promise<JsonValue> {
  const bodyExtra = opts.bodyExtra ?? { secret: true };
  const useClientSecret = bodyExtra.secretType === "clientSecret";
  const aes = useClientSecret ? CLIENT_SECRET : tokenKey(opts.accessToken);
  const body = { ...bodyExtra, param: await encryptWithKey(aes, opts.param) };
  const res = await fetch(`${opts.baseUrl}/${CHANNEL_WOHOME}/dispatcher`, {
    method: "POST",
    headers: { ...commonHeaders(), Accesstoken: opts.accessToken, "Content-Type": "application/json" },
    body: JSON.stringify({ header: calHeader(CHANNEL_WOHOME, opts.key), body }),
  });
  const payload = await readUpstreamJson(res, `云盘接口 ${opts.key} `);
  if (payload.STATUS !== "200") throw upstreamFailure(`云盘接口 ${opts.key} `, payload.STATUS, payload.MSG);
  const rsp = payload.RSP as JsonObject | undefined;
  if (!rsp) throw new HttpError(502, `云盘接口 ${opts.key} 响应缺少 RSP`, "upstream");
  if (rsp.RSP_CODE === RSP_TOKEN_EXPIRED) throw new WopanTokenExpired();
  if (rsp.RSP_CODE !== "0000") throw upstreamFailure(`云盘接口 ${opts.key} `, rsp.RSP_CODE, rsp.RSP_DESC);
  const data = rsp.DATA;
  if (typeof data === "string") {
    if (!data) return null;
    return JSON.parse(await decryptWithKey(aes, data)) as JsonValue;
  }
  return data ?? null;
}

/** Calls api-user/dispatcher (account APIs, token refresh). */
export async function callApiUser(baseUrl: string, key: string, param: JsonObject): Promise<JsonValue> {
  const res = await fetch(`${baseUrl}/${CHANNEL_API_USER}/dispatcher`, {
    method: "POST",
    headers: { ...commonHeaders(), "Content-Type": "application/json" },
    body: JSON.stringify({
      header: calHeader(CHANNEL_API_USER, key),
      body: { clientId: CLIENT_ID, secret: true, param: await encryptWithKey(CLIENT_SECRET, param) },
    }),
  });
  const payload = await readUpstreamJson(res, `账号接口 ${key} `);
  if (payload.STATUS !== "200") throw upstreamFailure(`账号接口 ${key} `, payload.STATUS, payload.MSG);
  const rsp = payload.RSP as JsonObject | undefined;
  if (!rsp) throw new HttpError(502, `账号接口 ${key} 响应缺少 RSP`, "upstream");
  if (rsp.RSP_CODE !== "0000") throw upstreamFailure(`账号接口 ${key} `, rsp.RSP_CODE, rsp.RSP_DESC);
  const data = rsp.DATA;
  if (typeof data === "string") return JSON.parse(await decryptWithKey(CLIENT_SECRET, data)) as JsonValue;
  return data ?? null;
}

export interface WopanTokens {
  accessToken: string;
  refreshToken: string;
}

/** Port of wopan-sdk-go AppRefreshToken. */
export async function refreshTokens(baseUrl: string, refreshToken: string): Promise<WopanTokens> {
  const data = await callApiUser(baseUrl, "AppRefreshToken", { refreshToken, clientSecret: CLIENT_SECRET });
  const accessToken = pickString(data, ["access_token"]);
  const newRefresh = pickString(data, ["refresh_token"]);
  if (!accessToken || !newRefresh) throw new HttpError(502, "刷新令牌响应缺少 token", "upstream");
  return { accessToken, refreshToken: newRefresh };
}

/** H5 SMS login, step 1. */
export async function sendSmsCode(baseUrl: string, phone: string): Promise<void> {
  const param = await encryptWithKey(LOGIN_CLIENT_SECRET, { operateType: "1", phone });
  const res = await fetch(`${baseUrl}/${CHANNEL_API_USER}/sendMessageCodeBase`, {
    method: "POST",
    headers: { ...commonHeaders(), "Content-Type": "application/json" },
    body: JSON.stringify({ func: "app_send", clientId: LOGIN_CLIENT_ID, param }),
  });
  const payload = await readUpstreamJson(res, "发送验证码");
  if (payload.STATUS !== "200") throw upstreamFailure("发送验证码", payload.STATUS, payload.MSG);
  const rsp = payload.RSP as JsonObject | undefined;
  if (rsp && rsp.RSP_CODE && rsp.RSP_CODE !== "0000") throw upstreamFailure("发送验证码", rsp.RSP_CODE, rsp.RSP_DESC);
}

/** H5 SMS login, step 2. */
export async function loginBySms(baseUrl: string, phone: string, smsCode: string): Promise<WopanTokens> {
  const param = await encryptWithKey(LOGIN_CLIENT_SECRET, { clientSecret: LOGIN_CLIENT_SECRET, phone, smsCode });
  const res = await fetch(`${baseUrl}/${CHANNEL_API_USER}/dispatcher`, {
    method: "POST",
    headers: { ...commonHeaders(), "Content-Type": "application/json" },
    body: JSON.stringify({ header: calHeader(CHANNEL_API_USER, "LoginByMobileV2"), body: { clientId: LOGIN_CLIENT_ID, param } }),
  });
  const payload = await readUpstreamJson(res, "短信登录");
  if (payload.STATUS !== "200") throw upstreamFailure("短信登录", payload.STATUS, payload.MSG);
  const rsp = payload.RSP as JsonObject | undefined;
  if (!rsp) throw new HttpError(502, "短信登录响应缺少 RSP", "upstream");
  if (rsp.RSP_CODE !== "0000") throw upstreamFailure("短信登录", rsp.RSP_CODE, rsp.RSP_DESC);
  const data = rsp.DATA ?? null;
  const accessToken = pickString(data, ["accessToken", "access_token", "token", "Token"]);
  const refreshToken = pickString(data, ["refreshToken", "refresh_token"]) || "";
  if (!accessToken) throw new HttpError(502, "登录响应缺少 accessToken", "upstream");
  return { accessToken, refreshToken };
}

export function pickString(value: JsonValue, paths: string[]): string | undefined {
  for (const path of paths) {
    const found = path.split(".").reduce<JsonValue | undefined>((current, part) => {
      if (current === undefined || current === null) return undefined;
      if (Array.isArray(current)) return current[Number(part)];
      if (typeof current === "object") return current[part];
      return undefined;
    }, value);
    if (typeof found === "string" && found) return found;
  }
  return undefined;
}

export function fileType(name: string): string {
  const ext = name.split(".").pop()?.toLowerCase() || "";
  if (["jpg", "jpeg", "png", "gif", "webp", "bmp", "tiff", "tif", "psd", "raw", "tga", "livp", "heic", "ico"].includes(ext)) return "1";
  if (["asf", "avi", "dv", "flv", "mkv", "mov", "mp4", "rm", "swf", "ts", "vob", "wmv", "rmvb", "mpg", "webm", "ogv", "m4v", "f4v", "3gp", "m3u8", "dat", "m3us"].includes(ext)) return "2";
  if (["ac3", "flac", "m4a", "mp2", "mp3", "wav", "wma", "ape", "mpc", "tta", "ogg", "amr", "aac", "aiff", "au", "mka", "wv"].includes(ext)) return "3";
  if (["txt", "rtf", "doc", "docx", "ppt", "pptx", "xls", "xlsx", "md", "pdf", "hlp", "csv"].includes(ext)) return "4";
  return "5";
}

export function formatBatchNo(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

/** Upstream download URLs sometimes contain unescaped query characters. */
export function normalizeRedirectUrl(value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new HttpError(502, "上游返回了无效的下载地址", "upstream");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new HttpError(502, "上游返回了无效的下载地址", "upstream");
  const hashIndex = value.indexOf("#");
  const beforeHash = hashIndex >= 0 ? value.slice(0, hashIndex) : value;
  const hash = hashIndex >= 0 ? value.slice(hashIndex) : "";
  const queryIndex = beforeHash.indexOf("?");
  if (queryIndex < 0) return value;
  const encodePart = (v: string) => v.replace(/%[0-9a-fA-F]{2}|[^A-Za-z0-9_.~-]/g, (c) => (c.startsWith("%") ? c.toUpperCase() : encodeURIComponent(c)));
  const query = beforeHash
    .slice(queryIndex + 1)
    .split("&")
    .map((part) => {
      const eq = part.indexOf("=");
      return eq < 0 ? encodePart(part) : `${encodePart(part.slice(0, eq))}=${encodePart(part.slice(eq + 1))}`;
    })
    .join("&");
  return `${beforeHash.slice(0, queryIndex)}?${query}${hash}`;
}
