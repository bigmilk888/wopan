/**
 * Live upload status for admins. Each browser with uploads reports a small snapshot every 5 s
 * (the relay path never passes through the Worker, so only the browser knows the real progress);
 * the control DO keeps the latest one per tab in memory for 20 s.
 */
import { requirePermission } from "../auth/session";
import type { UploadReport, UploadReportGroup, UploadReportTask } from "../control/types";
import { authed } from "../context";
import { control, relayConfig } from "../env";
import { HttpError, json, readJson } from "../http";
import type { Router } from "../router";

const CLIENT_RE = /^[0-9a-z]{8,32}$/;
const MAX_TASKS = 30;
const MAX_GROUPS = 20;

const text = (v: unknown, max = 255): string => (typeof v === "string" ? v.replace(/[\u0000-\u001f]/g, " ").slice(0, max) : "");
const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.min(n, Number.MAX_SAFE_INTEGER) : 0;
};
const list = (v: unknown, max: number): unknown[] => (Array.isArray(v) ? v.slice(0, max) : []);
const STATES = new Set(["uploading", "waiting", "paused"]);

function task(v: unknown): UploadReportTask | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const name = text(o.name);
  if (!name) return null;
  const size = num(o.size);
  return { name, size, bytes: Math.min(num(o.bytes), size), rate: num(o.rate), state: STATES.has(String(o.state)) ? (o.state as UploadReportTask["state"]) : "waiting" };
}

function group(v: unknown): UploadReportGroup | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const name = text(o.name);
  if (!name) return null;
  const files = Math.floor(num(o.files));
  const size = num(o.size);
  return {
    name, files, size,
    doneFiles: Math.min(Math.floor(num(o.doneFiles)), files),
    failedFiles: Math.min(Math.floor(num(o.failedFiles)), files),
    bytes: Math.min(num(o.bytes), size),
    rate: num(o.rate),
    paused: o.paused === true,
    now: list(o.now, 5).map((x) => text(x)).filter(Boolean),
  };
}

/** "Chrome · macOS" style label from the User-Agent header. */
function agentLabel(ua: string): string {
  const browser = /Edg\//.test(ua) ? "Edge" : /OPR\//.test(ua) ? "Opera" : /Firefox\//.test(ua) ? "Firefox"
    : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "浏览器";
  const os = /iPhone|iPad|iPod/.test(ua) ? "iOS" : /Android/.test(ua) ? "Android" : /Mac OS X/.test(ua) ? "macOS"
    : /Windows/.test(ua) ? "Windows" : /Linux/.test(ua) ? "Linux" : "";
  return os ? `${browser} · ${os}` : browser;
}

export function registerUploadStatusRoutes(router: Router): void {
  router.on("POST", "/api/uploads/report", async (ctx) => {
    const a = await authed(ctx);
    requirePermission(a.user, "write");
    const body = await readJson(ctx.request);
    const client = typeof body.client === "string" ? body.client : "";
    if (!CLIENT_RE.test(client)) throw new HttpError(400, "参数无效", "bad_request");
    const tasks = list(body.tasks, MAX_TASKS).map(task).filter((x): x is UploadReportTask => !!x);
    const groups = list(body.groups, MAX_GROUPS).map(group).filter((x): x is UploadReportGroup => !!x);
    const report: UploadReport = {
      uid: a.user.id,
      username: a.user.username,
      client,
      ip: ctx.ip,
      agent: agentLabel(ctx.request.headers.get("User-Agent") || ""),
      at: Date.now(),
      tasks,
      groups,
      moreWaiting: Math.min(Math.floor(num(body.moreWaiting)), 1_000_000),
      rate: num(body.rate),
      relayOff: body.relayOff === true,
      relayPaused: text(body.relayPaused, 80),
    };
    await control(ctx.env).reportUploads(report);
    return json({ ok: true });
  });

  router.on("GET", "/api/admin/uploads", async (ctx) => {
    const a = await authed(ctx);
    requirePermission(a.user, "admin");
    const reports = await control(ctx.env).listUploads();
    // Relay load, if configured (its /health shows details only with the shared secret).
    let relay: Record<string, unknown> | null = null;
    const cfg = relayConfig(ctx.env);
    if (cfg) {
      try {
        const res = await fetch(`${cfg.url}/health`, { headers: { Authorization: `Bearer ${cfg.secret}` }, signal: AbortSignal.timeout(3000) });
        const data = (await res.json()) as Record<string, unknown>;
        relay = { ok: res.ok, active: num(data.active), queued: num(data.queued), rateMbps: num(data.rateMbps) };
      } catch {
        relay = { ok: false };
      }
    }
    return json({ now: Date.now(), reports, relay });
  });
}
