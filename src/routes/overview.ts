import { requirePermission } from "../auth/session";
import { authed } from "../context";
import { relayConfig, type Env } from "../env";
import { json } from "../http";
import type { Router } from "../router";

/** What the home page shows as 「高速流量」: the upload relay's monthly traffic allowance. */
export interface TrafficInfo {
  configured: boolean;
  /** false when the relay could not be reached (uploads then go through the Worker only). */
  available: boolean;
  partHeader: boolean;
  quotaBytes: number;
  usedBytes: number;
  remainingBytes: number;
  resetDay: number;
  resetsAt: string | null;
  exceeded: boolean;
}

const CACHE_MS = 30_000;
let cached: { at: number; url: string; info: TrafficInfo } | null = null;

async function relayTraffic(env: Env): Promise<TrafficInfo> {
  const relay = relayConfig(env);
  const empty: TrafficInfo = {
    configured: !!relay, available: false, partHeader: false, quotaBytes: 0, usedBytes: 0, remainingBytes: 0, resetDay: 1, resetsAt: null, exceeded: false,
  };
  if (!relay) return empty;
  if (cached && cached.url === relay.url && Date.now() - cached.at < CACHE_MS) return cached.info;
  let info = empty;
  try {
    const res = await fetch(`${relay.url}/health`, {
      headers: { Authorization: `Bearer ${relay.secret}` },
      signal: AbortSignal.timeout(5000),
    });
    const data = res.ok ? ((await res.json()) as { partHeader?: boolean; usage?: Record<string, unknown> }) : null;
    const u = data && data.usage;
    if (u) {
      const quota = Number(u.quotaBytes) || 0;
      const used = Number(u.usedBytes) || 0;
      info = {
        configured: true,
        available: true,
        partHeader: data.partHeader === true,
        quotaBytes: quota,
        usedBytes: used,
        remainingBytes: quota ? Math.max(0, quota - used) : 0,
        resetDay: Number(u.resetDay) || 1,
        resetsAt: typeof u.resetsAt === "string" ? u.resetsAt : null,
        exceeded: !!u.exceeded,
      };
    }
  } catch {
    /* relay unreachable: report unavailable */
  }
  cached = { at: Date.now(), url: relay.url, info };
  return info;
}

export function registerOverviewRoutes(router: Router): void {
  router.on("GET", "/api/traffic", async (ctx) => {
    const a = await authed(ctx);
    requirePermission(a.user, "read");
    return json(await relayTraffic(ctx.env));
  });
}
