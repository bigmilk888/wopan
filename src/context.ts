import { capContext, type CapContext } from "./auth/caps";
import { authenticate, type AuthContext } from "./auth/session";
import { ControlTokenSource, getAcl } from "./control/client";
import type { AclSnapshot, AuditEntry, UserRecord } from "./control/types";
import { control, DEFAULT_BASE_URL, DEFAULT_ZONE_URL, type Env } from "./env";
import { clientIp } from "./http";
import { WopanClient } from "./wopan/client";

export interface Ctx {
  env: Env;
  request: Request;
  url: URL;
  exec: ExecutionContext;
  ip: string;
  params: Record<string, string>;
}

export interface AuthedCtx extends Ctx {
  auth: AuthContext;
  user: UserRecord;
  acl: AclSnapshot;
  caps: CapContext;
  wopan: WopanClient;
}

export function createCtx(env: Env, request: Request, exec: ExecutionContext): Ctx {
  return { env, request, url: new URL(request.url), exec, ip: clientIp(request, env.TEST_IP_HEADER === "1"), params: {} };
}

export function wopanClient(env: Env): WopanClient {
  const zone = env.WOPAN_ZONE_URL?.replace(/\/+$/, "");
  return new WopanClient(
    {
      baseUrl: (env.WOPAN_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, ""),
      // Keep the SDK behaviour: the default zone still triggers dynamic discovery.
      zoneUrl: zone && zone !== DEFAULT_ZONE_URL ? zone : undefined,
      defaultZoneUrl: DEFAULT_ZONE_URL,
      spaceType: env.WOPAN_SPACE_TYPE === "1" ? "1" : "0",
      familyId: env.WOPAN_FAMILY_ID || "",
    },
    new ControlTokenSource(env),
  );
}

export async function authed(ctx: Ctx): Promise<AuthedCtx> {
  const auth = await authenticate(ctx.env, ctx.request);
  const acl = await getAcl(ctx.env);
  return {
    ...ctx,
    auth,
    user: auth.user,
    acl,
    caps: await capContext(ctx.env, auth.user, acl.version),
    wopan: wopanClient(ctx.env),
  };
}

/** Fire-and-forget audit record. */
export function audit(ctx: Ctx, entry: Omit<AuditEntry, "ip"> & { ip?: string }): void {
  ctx.exec.waitUntil(
    control(ctx.env)
      .audit({ ...entry, ip: entry.ip ?? ctx.ip })
      .catch((e) => console.error("audit failed", e)),
  );
}

export function auditUser(ctx: AuthedCtx, action: string, target: string, ok = true, detail?: string): void {
  audit(ctx, { uid: ctx.user.id, username: ctx.user.username, action, target, ok, detail });
}
