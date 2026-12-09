import { getUser, isSessionRevoked } from "../control/client";
import { ROLE_PERMISSIONS, type Permission, type UserRecord } from "../control/types";
import { appSecret, sessionTtlSeconds, type Env } from "../env";
import { HttpError, parseCookies } from "../http";
import { randomToken } from "../util/encoding";
import { deriveKey, nowSeconds, signToken, verifyToken } from "./keys";

export const SESSION_COOKIE = "wopan_sid";
export const CSRF_HEADER = "X-Wopan-Request";

interface SessionPayload {
  uid: string;
  ver: number;
  iat: number;
  exp: number;
  sid: string;
}

export interface AuthContext {
  user: UserRecord;
  via: "cookie" | "bearer";
  sid: string;
  /** Absolute expiry (unix seconds) of this session token. */
  exp: number;
}

export async function issueSession(env: Env, user: UserRecord): Promise<{ token: string; maxAge: number }> {
  const maxAge = sessionTtlSeconds(env);
  const now = nowSeconds();
  const token = await signToken(await deriveKey(appSecret(env), "session"), {
    uid: user.id,
    ver: user.tokenVer,
    iat: now,
    exp: now + maxAge,
    sid: randomToken(12),
  } satisfies SessionPayload);
  return { token, maxAge };
}

export function sessionCookie(request: Request, token: string, maxAge: number): string {
  const secure = new URL(request.url).protocol === "https:" ? "; Secure" : "";
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure}`;
}

export function clearSessionCookie(request: Request): string {
  return sessionCookie(request, "", 0);
}

function extractToken(request: Request): { token: string; via: "cookie" | "bearer" } | null {
  const auth = request.headers.get("Authorization");
  if (auth) {
    const m = auth.match(/^Bearer\s+(\S+)$/i);
    return m ? { token: m[1], via: "bearer" } : null;
  }
  const cookie = parseCookies(request.headers.get("Cookie")).get(SESSION_COOKIE);
  return cookie ? { token: cookie, via: "cookie" } : null;
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * CSRF defence for cookie sessions on state-changing requests: require a custom header
 * (forces a CORS preflight that we never approve) and reject cross-site Origin / Fetch metadata.
 * SameSite=Strict on the cookie is the first line of defence; this is the second.
 */
export function assertSameOrigin(request: Request): void {
  if (SAFE_METHODS.has(request.method)) return;
  const url = new URL(request.url);
  if (request.headers.get(CSRF_HEADER) !== "1") throw new HttpError(403, "缺少 CSRF 校验头", "csrf");
  const origin = request.headers.get("Origin");
  if (origin && origin !== url.origin) throw new HttpError(403, "跨站请求被拒绝", "csrf");
  const site = request.headers.get("Sec-Fetch-Site");
  if (site && site !== "same-origin" && site !== "none") throw new HttpError(403, "跨站请求被拒绝", "csrf");
}

export async function authenticate(env: Env, request: Request): Promise<AuthContext> {
  const found = extractToken(request);
  if (!found) throw new HttpError(401, "请先登录", "unauthenticated");
  const result = await verifyToken<SessionPayload>(await deriveKey(appSecret(env), "session"), found.token);
  if (!result.ok) throw new HttpError(401, result.reason === "expired" ? "登录已过期，请重新登录" : "登录状态无效，请重新登录", "unauthenticated");
  const { uid, ver, sid, exp } = result.payload;
  if (typeof uid !== "string" || typeof ver !== "number" || typeof sid !== "string" || typeof exp !== "number") {
    throw new HttpError(401, "登录状态无效，请重新登录", "unauthenticated");
  }
  const user = await getUser(env, uid);
  if (!user || user.disabled || user.tokenVer !== ver) throw new HttpError(401, "登录状态已失效，请重新登录", "unauthenticated");
  if (await isSessionRevoked(env, sid)) throw new HttpError(401, "登录状态已失效，请重新登录", "unauthenticated");
  if (found.via === "cookie") assertSameOrigin(request);
  if (user.mustChangePassword) {
    const path = new URL(request.url).pathname;
    const allowed =
      (request.method === "GET" && path === "/api/me") ||
      (request.method === "POST" && (path === "/api/me/password" || path === "/api/auth/logout" || path === "/api/me/logout-all"));
    if (!allowed) throw new HttpError(403, "请先设置新密码后再继续使用", "must_change_password");
  }
  return { user, via: found.via, sid, exp };
}

export function hasPermission(user: UserRecord, perm: Permission): boolean {
  return ROLE_PERMISSIONS[user.role]?.includes(perm) ?? false;
}

export function requirePermission(user: UserRecord, perm: Permission): void {
  if (!hasPermission(user, perm)) throw new HttpError(403, "没有权限执行此操作", "forbidden");
}

export function publicUser(user: UserRecord) {
  return {
    id: user.id,
    username: user.username,
    role: user.role,
    rootId: user.rootId,
    rootName: user.rootName,
    disabled: user.disabled,
    frozen: user.frozen,
    mustChangePassword: user.mustChangePassword,
    createdAt: user.createdAt,
    lastLoginAt: user.lastLoginAt,
    permissions: ROLE_PERMISSIONS[user.role],
  };
}
