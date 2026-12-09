import type { ControlPlane } from "./control/do";
import { HttpError } from "./http";

export interface Env {
  /** Master secret (>= 32 chars). All signing keys are derived from it with HKDF. */
  APP_SECRET?: string;
  /** Bootstrap admin password. Changing it resets the admin account password. */
  ADMIN_PASSWORD?: string;
  ADMIN_USERNAME?: string;

  /** Optional seed tokens; the Durable Object is the source of truth once populated. */
  WOPAN_ACCESS_TOKEN?: string;
  WOPAN_REFRESH_TOKEN?: string;
  WOPAN_BASE_URL?: string;
  WOPAN_ZONE_URL?: string;
  WOPAN_SPACE_TYPE?: string;
  WOPAN_FAMILY_ID?: string;

  SESSION_TTL_HOURS?: string;
  PBKDF2_ITERATIONS?: string;
  MAX_UPLOAD_BYTES?: string;
  /** Default validity of file-bed links in days. Unset = 30. Explicit 0 = never expire. */
  BED_LINK_TTL_DAYS?: string;
  /**
   * Test-only. When "1", login rate limits use the X-Test-IP header.
   * Never set this in production; it lets clients choose their source address.
   */
  TEST_IP_HEADER?: string;

  CONTROL: DurableObjectNamespace<ControlPlane>;
  ASSETS: Fetcher;
}

export const DEFAULT_BASE_URL = "https://panservice.mail.wo.cn";
export const DEFAULT_ZONE_URL = "https://tjupload.pan.wo.cn";

export function appSecret(env: Env): string {
  const secret = (env.APP_SECRET || "").trim();
  if (secret.length < 32) throw new HttpError(503, "服务未配置：APP_SECRET 必须至少 32 个字符", "not_configured");
  return secret;
}

function intVar(value: string | undefined, fallback: number, min: number, max: number): number {
  const n = Number(value);
  if (!value || !Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

export function sessionTtlSeconds(env: Env): number {
  return intVar(env.SESSION_TTL_HOURS, 12, 1, 24 * 30) * 3600;
}

export function pbkdf2Iterations(env: Env): number {
  // workerd caps PBKDF2 at 100k iterations.
  return intVar(env.PBKDF2_ITERATIONS, 100_000, 10_000, 100_000);
}

export function maxUploadBytes(env: Env): number {
  return intVar(env.MAX_UPLOAD_BYTES, 20 * 1024 ** 3, 1, Number.MAX_SAFE_INTEGER);
}

export function bedLinkTtlDays(env: Env): number {
  return intVar(env.BED_LINK_TTL_DAYS, 30, 0, 36500);
}

export function control(env: Env): DurableObjectStub<ControlPlane> {
  return env.CONTROL.get(env.CONTROL.idFromName("control-plane-v1"));
}
