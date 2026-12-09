/**
 * Worker-side access to the ControlPlane with short isolate-local caches,
 * so hot paths do at most one Durable Object round trip per cache window.
 */
import { control, type Env } from "../env";
import { HttpError } from "../http";
import type { TokenSource } from "../wopan/client";
import type { AclSnapshot, Result, UserRecord } from "./types";

const USER_TTL_MS = 30_000;
const ACL_TTL_MS = 15_000;
const LINK_VER_TTL_MS = 30_000;
const TOKEN_TTL_MS = 10 * 60_000;

interface Cached<T> {
  value: T;
  at: number;
}

const userCache = new Map<string, Cached<UserRecord | null>>();
let aclCache: Cached<AclSnapshot> | null = null;
let linkVerCache: Cached<number> | null = null;
let tokenCache: Cached<string> | null = null;
let tokenInflight: Promise<string> | null = null;

export function unwrap<T>(result: Result<T>): T {
  if (result.ok) return result.value;
  throw new HttpError(result.status, result.error, result.code, result.retryAfter);
}

export async function getUser(env: Env, id: string): Promise<UserRecord | null> {
  const hit = userCache.get(id);
  if (hit && Date.now() - hit.at < USER_TTL_MS) return hit.value;
  const value = await control(env).getUser(id);
  userCache.set(id, { value, at: Date.now() });
  if (userCache.size > 1000) userCache.delete(userCache.keys().next().value as string);
  return value;
}

export function invalidateUser(id: string): void {
  userCache.delete(id);
}

export async function getAcl(env: Env): Promise<AclSnapshot> {
  if (aclCache && Date.now() - aclCache.at < ACL_TTL_MS) return aclCache.value;
  const value = await control(env).getAcl();
  aclCache = { value, at: Date.now() };
  return value;
}

export function setAclCache(value: AclSnapshot): void {
  aclCache = { value, at: Date.now() };
}

export async function getLinkVersion(env: Env): Promise<number> {
  if (linkVerCache && Date.now() - linkVerCache.at < LINK_VER_TTL_MS) return linkVerCache.value;
  const value = await control(env).getLinkVersion();
  linkVerCache = { value, at: Date.now() };
  return value;
}

export function setLinkVersionCache(value: number): void {
  linkVerCache = { value, at: Date.now() };
}

/** TokenSource backed by the ControlPlane; refreshes are single-flighted inside the DO. */
export class ControlTokenSource implements TokenSource {
  constructor(private readonly env: Env) {}

  async get(): Promise<string> {
    if (tokenCache && Date.now() - tokenCache.at < TOKEN_TTL_MS) return tokenCache.value;
    tokenInflight ??= control(this.env)
      .getWopanAccessToken()
      .then((r) => {
        const token = unwrap(r);
        tokenCache = { value: token, at: Date.now() };
        return token;
      })
      .finally(() => {
        tokenInflight = null;
      });
    return tokenInflight;
  }

  async refresh(stale: string): Promise<string> {
    const token = unwrap(await control(this.env).refreshWopanToken(stale));
    tokenCache = { value: token, at: Date.now() };
    return token;
  }
}

export function resetTokenCache(): void {
  tokenCache = null;
}
