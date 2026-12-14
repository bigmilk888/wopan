#!/usr/bin/env node
/**
 * wopan upload relay — receives upload parts from browsers and streams them to 沃盘 (upload2C).
 *
 * - Browsers authenticate with the signed upload session issued by the Worker (/api/upload/init).
 *   The relay exchanges it for the 沃盘 upload parameters via the Worker (/api/relay/prepare,
 *   authenticated with RELAY_SECRET). The relay never sees user passwords or login sessions.
 * - All transfers share one token bucket (RELAY_RATE_MBPS), so the server's bandwidth is never
 *   saturated: reading from the browser is backpressured by writing upstream at the capped rate.
 * - Limited concurrency (global + per user) with a short wait queue; when full it answers 503
 *   relay_busy and the browser sends that part through the Worker instead.
 *
 * No dependencies. Node >= 18.  Configuration (environment variables):
 *   WORKER_URL           https://wopan-worker.example.workers.dev   (required)
 *   RELAY_SECRET         same value as the Worker secret RELAY_SECRET (required, >= 32 chars)
 *   ALLOWED_ORIGINS      comma-separated site origins allowed to upload (required)
 *   RELAY_RATE_MBPS      total bandwidth cap in Mbit/s (default 400)
 *   RELAY_MAX_ACTIVE     parts transferred at once, all users (default 12)
 *   RELAY_MAX_PER_USER   parts transferred at once per user (default 6)
 *   RELAY_MAX_QUEUE      parts allowed to wait for a slot (default 12)
 *   RELAY_QUEUE_WAIT_MS  max wait for a slot before 503 (default 15000)
 *   RELAY_IDLE_MS        abort a transfer when no bytes move for this long (default 60000)
 *   RELAY_MONTHLY_GB     monthly traffic cap in GB (in + out); 0 = unlimited. When reached, /part answers
 *                        503 relay_quota and browsers send everything through the Worker (default 0)
 *   RELAY_QUOTA_RESET_DAY day of month (UTC) the provider resets the traffic counter, 1–28 (default 1)
 *   RELAY_USAGE_SOURCE   nic (default on Linux): count every byte in + out of the server's network interfaces
 *                        (/proc/net/dev, loopback excluded) — the same thing the hosting provider bills, including
 *                        TLS/TCP overhead and non-relay traffic. app: count only relayed upload bytes × 2.
 *   RELAY_PANEL_API_URL  optional: the VPS control panel's client API (SolusVM-compatible, …/api/client/command.php).
 *                        Its key/hash are never read from the environment: they are systemd encrypted credentials
 *                        (panel-api-key / panel-api-hash, see set-panel-key.sh), decrypted by systemd at start into
 *                        $CREDENTIALS_DIRECTORY. Only action=info&bw=1 is ever sent. When configured, the provider's
 *                        own figures drive the meter every RELAY_PANEL_INTERVAL_MIN minutes (default 10): used = the
 *                        provider's "bandwidth used", quota = the provider's total minus RELAY_PANEL_RESERVE_GB
 *                        (GiB, default 50) kept as a safety margin. The local counter fills in between two syncs.
 *   RELAY_USAGE_FILE     where the monthly counter is kept (default $STATE_DIRECTORY/usage.json)
 *   HOST / PORT          listen address (default 127.0.0.1:8790; put a TLS proxy such as Caddy in front)
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { Transform } from "node:stream";
import { pathToFileURL } from "node:url";

const env = process.env;
const num = (v, d, min, max) => {
  const n = Number(v);
  return v !== undefined && v !== "" && Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d;
};

/** A systemd credential (LoadCredentialEncrypted=…), decrypted by systemd into $CREDENTIALS_DIRECTORY; "" if absent. */
function readCredential(e, name) {
  if (!e.CREDENTIALS_DIRECTORY) return "";
  try { return readFileSync(`${e.CREDENTIALS_DIRECTORY}/${name}`, "utf8").trim(); } catch { return ""; }
}

export function loadConfig(e = env) {
  const cfg = {
    workerUrl: (e.WORKER_URL || "").replace(/\/+$/, ""),
    secret: (e.RELAY_SECRET || "").trim(),
    origins: new Set((e.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim().replace(/\/+$/, "")).filter(Boolean)),
    rateBytes: num(e.RELAY_RATE_MBPS, 400, 0.1, 100000) * 125000,
    maxActive: num(e.RELAY_MAX_ACTIVE, 12, 1, 256),
    maxPerUser: num(e.RELAY_MAX_PER_USER, 6, 1, 256),
    maxQueue: num(e.RELAY_MAX_QUEUE, 12, 0, 10000),
    queueWaitMs: num(e.RELAY_QUEUE_WAIT_MS, 15000, 0, 600000),
    idleMs: num(e.RELAY_IDLE_MS, 60000, 1000, 3600000),
    monthlyBytes: num(e.RELAY_MONTHLY_GB, 0, 0, 1e6) * 1e9,
    resetDay: num(e.RELAY_QUOTA_RESET_DAY, 1, 1, 28),
    usageFile: e.RELAY_USAGE_FILE || (e.STATE_DIRECTORY ? `${e.STATE_DIRECTORY.split(":")[0]}/usage.json` : ""),
    usageSource: e.RELAY_USAGE_SOURCE === "app" || (e.RELAY_USAGE_SOURCE !== "nic" && !existsSync("/proc/net/dev")) ? "app" : "nic",
    panelUrl: /^https:\/\//.test(e.RELAY_PANEL_API_URL || "") ? e.RELAY_PANEL_API_URL.trim() : "",
    panelKey: readCredential(e, "panel-api-key"),
    panelHash: readCredential(e, "panel-api-hash"),
    panelIntervalMs: num(e.RELAY_PANEL_INTERVAL_MIN, 10, 2, 1440) * 60000,
    panelReserveBytes: num(e.RELAY_PANEL_RESERVE_GB, 50, 0, 1e6) * 1024 ** 3,
    host: e.HOST || "127.0.0.1",
    port: num(e.PORT, 8790, 0, 65535),
  };
  const problems = [];
  if (!/^https?:\/\//.test(cfg.workerUrl)) problems.push("WORKER_URL");
  if (cfg.secret.length < 32) problems.push("RELAY_SECRET (>= 32 chars)");
  if (!cfg.origins.size) problems.push("ALLOWED_ORIGINS");
  if (problems.length) throw new Error(`missing/invalid config: ${problems.join(", ")}`);
  return cfg;
}

// ---------------------------------------------------------------- bandwidth

/** Shared token bucket; waiters are served FIFO so concurrent transfers split the rate fairly. */
export class TokenBucket {
  constructor(rateBytesPerSec) {
    this.rate = rateBytesPerSec;
    this.capacity = Math.max(64 * 1024, rateBytesPerSec / 4); // <= 250 ms burst
    this.tokens = this.capacity;
    this.last = Date.now();
    this.waiters = [];
    this.timer = null;
  }
  refill() {
    const now = Date.now();
    this.tokens = Math.min(this.capacity, this.tokens + ((now - this.last) / 1000) * this.rate);
    this.last = now;
  }
  take(n) {
    return new Promise((resolve) => {
      this.waiters.push({ n: Math.min(n, this.capacity), resolve });
      this.drain();
    });
  }
  drain() {
    this.refill();
    while (this.waiters.length && this.tokens >= this.waiters[0].n) {
      const w = this.waiters.shift();
      this.tokens -= w.n;
      w.resolve();
    }
    if (this.waiters.length && !this.timer) {
      const wait = Math.max(5, ((this.waiters[0].n - this.tokens) / this.rate) * 1000);
      this.timer = setTimeout(() => { this.timer = null; this.drain(); }, wait);
    }
  }
}

const SLICE = 64 * 1024;

/** Passes exactly `expected` bytes through at the bucket's pace; errors on any other length. */
function meter(bucket, expected, onProgress) {
  let seen = 0;
  return new Transform({
    async transform(chunk, _enc, done) {
      seen += chunk.length;
      if (seen > expected) return done(Object.assign(new Error("part too large"), { status: 400 }));
      try {
        for (let off = 0; off < chunk.length; off += SLICE) {
          const piece = chunk.subarray(off, Math.min(off + SLICE, chunk.length));
          await bucket.take(piece.length);
          if (this.destroyed) return done();
          this.push(piece);
          onProgress(piece.length);
        }
        done();
      } catch (e) {
        done(e);
      }
    },
    flush(done) {
      if (seen !== expected) return done(Object.assign(new Error("part too short"), { status: 400 }));
      done();
    },
  });
}

// ---------------------------------------------------------------- monthly traffic

/** Sum of received + transmitted bytes over all non-loopback interfaces in a /proc/net/dev style file. */
export function readNicBytes(file = "/proc/net/dev") {
  let total = 0;
  for (const line of readFileSync(file, "utf8").split("\n").slice(2)) {
    const m = line.match(/^\s*([^:\s]+):\s*(.*)$/);
    if (!m || m[1] === "lo") continue;
    const f = m[2].trim().split(/\s+/).map(Number);
    if (f.length >= 9) total += (f[0] || 0) + (f[8] || 0); // rx bytes + tx bytes
  }
  return total;
}

/** Parse the control panel's info response (JSON or XML); bw is "total,used,free,percent". */
export function parsePanelBw(text) {
  let status = "", msg = "", bw = "";
  const t = String(text || "").trim();
  if (t.startsWith("{")) {
    const j = JSON.parse(t);
    status = String(j.status || ""); msg = String(j.statusmsg || ""); bw = String(j.bw || "");
  } else {
    const tag = (n) => (t.match(new RegExp(`<${n}>([^<]*)</${n}>`)) || [])[1] || "";
    status = tag("status"); msg = tag("statusmsg"); bw = tag("bw");
  }
  if (status !== "success") throw new Error(`panel api: ${msg || status || "bad response"}`);
  const [total, used] = bw.split(",").map(Number);
  if (!Number.isFinite(total) || !Number.isFinite(used) || total <= 0 || used < 0) throw new Error("panel api: no bandwidth data");
  return { total, used };
}

/**
 * Ask the control panel how much traffic the provider has counted this month. Read-only by construction: the action is
 * fixed to "info" with only the bandwidth flag — no other panel action (boot/reboot/shutdown…) exists in this code.
 */
export async function fetchPanelUsage(cfg, fetchImpl = fetch) {
  const body = new URLSearchParams({ key: cfg.panelKey, hash: cfg.panelHash, action: "info", bw: "1", rdtype: "json" });
  const res = await fetchImpl(cfg.panelUrl, { method: "POST", body, signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`panel api: HTTP ${res.status}`);
  return parsePanelBw(await res.text());
}

/**
 * Counts the server's traffic (bytes in + bytes out) per billing month and persists it across restarts.
 *  - source "nic": every byte through the network interfaces, sampled from the kernel counters — matches what the
 *    provider bills. Traffic while the relay was stopped is included (the last counter value is saved); after a
 *    reboot (new boot id) the counters restart from 0 and everything since boot is added.
 *  - source "app": only what the relay itself moves (add(n) from the upload path).
 */
export class Usage {
  constructor(cfg) {
    this.limit = cfg.monthlyBytes || 0;
    this.resetDay = cfg.resetDay || 1;
    this.file = cfg.usageFile || "";
    this.source = cfg.usageSource === "nic" ? "nic" : "app";
    this.nicFile = cfg.nicFile || "/proc/net/dev";
    this.bootFile = cfg.bootFile || "/proc/sys/kernel/random/boot_id";
    this.period = this.periodOf(new Date());
    this.bytes = 0;
    this.nic = null;   // last kernel counter value seen
    this.boot = "";
    this.sampledAt = 0;
    this.dirty = false;
    this.panel = null; // { total, used, at } from the provider's API
    this.reserve = cfg.panelReserveBytes || 0;
    this.panelOn = !!cfg.panelEnabled;
    let saved = null;
    if (this.file) {
      try { saved = JSON.parse(readFileSync(this.file, "utf8")); } catch { /* first run */ }
    }
    if (saved && saved.period === this.period && Number.isFinite(saved.bytes)) this.bytes = saved.bytes;
    // quota from the provider's last known total, until the first sync after a restart
    if (this.panelOn && saved && Number.isFinite(saved.panelTotal) && saved.panelTotal > 0) this.limit = Math.max(0, saved.panelTotal - this.reserve);
    if (this.source === "nic") {
      if (saved && Number.isFinite(saved.nic)) { this.nic = saved.nic; this.boot = saved.boot || ""; }
      this.sample(true);
    }
  }
  periodOf(d) {
    let y = d.getUTCFullYear();
    let m = d.getUTCMonth();
    if (d.getUTCDate() < this.resetDay) { m -= 1; if (m < 0) { m = 11; y -= 1; } }
    return `${y}-${String(m + 1).padStart(2, "0")}`;
  }
  /** Start (UTC midnight) of the next billing period. */
  nextReset(d = new Date()) {
    const [y, m] = this.periodOf(d).split("-").map(Number);
    return new Date(Date.UTC(y, m, this.resetDay));
  }
  readBoot() {
    try { return readFileSync(this.bootFile, "utf8").trim(); } catch { return ""; }
  }
  /** nic mode: add the kernel counters' growth since the last sample (at most every 2 s unless forced). */
  sample(force = false) {
    if (this.source !== "nic" || (!force && Date.now() - this.sampledAt < 2000)) return;
    let cur;
    try { cur = readNicBytes(this.nicFile); } catch (e) { console.error("usage: cannot read", this.nicFile, e.message); return; }
    const boot = this.readBoot();
    this.sampledAt = Date.now();
    if (this.nic === null) {
      // first run: start counting from now (the existing bytes value is the baseline)
    } else if ((boot && this.boot && boot !== this.boot) || cur < this.nic) {
      this.bytes += cur;           // rebooted: counters restarted from 0
    } else {
      this.bytes += cur - this.nic;
    }
    if (cur !== this.nic || boot !== this.boot) this.dirty = true;
    this.nic = cur;
    this.boot = boot;
  }
  roll() {
    this.sample();
    const p = this.periodOf(new Date());
    if (p !== this.period) { this.period = p; this.bytes = 0; this.dirty = true; }
  }
  /** The provider's own figure is authoritative: replace the counter; local sampling continues from here. */
  syncPanel({ total, used }) {
    this.sample(true);
    this.roll();
    this.bytes = used;
    this.limit = Math.max(0, total - this.reserve);
    this.panel = { total, used, at: Date.now() };
    this.dirty = true;
  }
  /** app mode only; in nic mode the kernel counters already include these bytes. */
  add(n) { if (this.source !== "app") return; this.roll(); this.bytes += n; this.dirty = true; }
  exceeded() { this.roll(); return this.limit > 0 && this.bytes >= this.limit; }
  save() {
    this.sample(true);
    if (!this.file || !this.dirty) return;
    try {
      const data = { period: this.period, bytes: this.bytes, ...(this.source === "nic" ? { nic: this.nic, boot: this.boot } : {}), ...(this.panel ? { panelTotal: this.panel.total } : {}) };
      writeFileSync(`${this.file}.tmp`, JSON.stringify(data));
      renameSync(`${this.file}.tmp`, this.file);
      this.dirty = false;
    } catch (e) {
      console.error("usage save failed:", e.message);
    }
  }
  toJSON() {
    this.roll();
    return {
      period: this.period, usedBytes: this.bytes, usedGB: +(this.bytes / 1e9).toFixed(2),
      quotaBytes: this.limit, quotaGB: this.limit ? this.limit / 1e9 : 0, resetDay: this.resetDay,
      resetsAt: this.nextReset().toISOString(), exceeded: this.exceeded(), source: this.panel ? `panel+${this.source}` : this.source,
      panelSyncedAt: this.panel ? new Date(this.panel.at).toISOString() : null,
    };
  }
}

function quotaError() {
  return Object.assign(new Error("中转本月流量已用完"), { status: 503, code: "relay_quota" });
}

// ---------------------------------------------------------------- admission

export class Slots {
  constructor(cfg) {
    this.cfg = cfg;
    this.active = 0;
    this.perUser = new Map();
    this.queue = [];
  }
  canRun(user) {
    return this.active < this.cfg.maxActive && (this.perUser.get(user) || 0) < this.cfg.maxPerUser;
  }
  grant(user) {
    this.active++;
    this.perUser.set(user, (this.perUser.get(user) || 0) + 1);
  }
  /** Resolves with a release function, or rejects with status 503 when busy. */
  acquire(user, signal) {
    if (signal?.aborted) return Promise.reject(signal.reason);
    // release() always grants the oldest eligible waiter. If capacity is still
    // available, everyone already waiting is at their individual limit.
    if (this.canRun(user)) {
      this.grant(user);
      return Promise.resolve(() => this.release(user));
    }
    if (this.queue.length >= this.cfg.maxQueue) return Promise.reject(busy());
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(entry.timer);
        signal?.removeEventListener("abort", abort);
      };
      const cancel = (error) => {
        cleanup();
        this.queue = this.queue.filter((q) => q !== entry);
        reject(error);
      };
      const abort = () => cancel(signal.reason);
      const entry = { user, resolve, cleanup, timer: setTimeout(() => cancel(busy()), this.cfg.queueWaitMs) };
      signal?.addEventListener("abort", abort, { once: true });
      this.queue.push(entry);
    });
  }
  release(user) {
    this.active--;
    const n = (this.perUser.get(user) || 1) - 1;
    if (n) this.perUser.set(user, n); else this.perUser.delete(user);
    for (let i = 0; i < this.queue.length; i++) {
      const q = this.queue[i];
      if (this.canRun(q.user)) {
        this.queue.splice(i, 1);
        q.cleanup();
        this.grant(q.user);
        q.resolve(() => this.release(q.user));
        return;
      }
    }
  }
}

function busy() {
  return Object.assign(new Error("中转服务器繁忙"), { status: 503, code: "relay_busy" });
}

// ---------------------------------------------------------------- prepare cache

/** session digest -> { value, exp } ; in-flight lookups are shared (fine in Node). */
function preparer(cfg) {
  const cache = new Map();
  const inflight = new Map();
  const key = (session) => createHash("sha256").update(session).digest("hex");
  async function fetchPrepared(session) {
    const res = await fetch(`${cfg.workerUrl}/api/relay/prepare`, {
      method: "POST",
      headers: { Authorization: `Bearer ${cfg.secret}`, "Content-Type": "application/json" },
      body: JSON.stringify({ session }),
      signal: AbortSignal.timeout(20000),
    });
    let data = null;
    try { data = await res.json(); } catch { /* ignore */ }
    if (!res.ok) {
      const status = res.status === 403 ? 403 : res.status === 404 || res.status === 401 ? 500 : 502;
      throw Object.assign(new Error((data && data.error) || `prepare failed (${res.status})`), { status, code: (data && data.code) || "relay_prepare" });
    }
    return data;
  }
  // 防滥用：伪造的会话不会每次都去问 Worker。
  const rejected = new Map();   // 会话哈希 → 过期时间（被 Worker 拒绝过的会话，10 分钟内直接拒绝）
  const badIps = new Map();     // IP → { n, since, until }（10 分钟内 20 次无效会话 → 封 10 分钟）
  const WINDOW = 10 * 60e3;
  const badSession = () => Object.assign(new Error("上传会话无效"), { status: 403, code: "bad_upload_session" });
  const blockedError = () => Object.assign(new Error("无效请求过多，请稍后再试"), { status: 429, code: "rate_limited" });
  function strike(ip) {
    const now = Date.now();
    let b = badIps.get(ip);
    if (!b || now - b.since > WINDOW) b = { n: 0, since: now, until: 0 };
    b.n++;
    if (b.n >= 20) b.until = now + WINDOW;
    badIps.set(ip, b);
    if (badIps.size > 10000) badIps.delete(badIps.keys().next().value);
  }
  return {
    checkIp(ip) {
      const b = badIps.get(ip);
      if (b && b.until > Date.now()) throw blockedError();
    },
    async get(session, ip = "") {
      this.checkIp(ip);
      // Worker 签发的会话格式：base64url 正文 + "." + base64url 签名；格式不对的不必问 Worker。
      if (!/^[A-Za-z0-9_-]{16,4000}\.[A-Za-z0-9_-]{20,100}$/.test(session)) { strike(ip); throw badSession(); }
      const k = key(session);
      const hit = cache.get(k);
      if (hit && hit.exp * 1000 > Date.now() + 5000) return hit;
      const no = rejected.get(k);
      if (no && no > Date.now()) { strike(ip); throw badSession(); }
      let p = inflight.get(k);
      if (!p) {
        if (inflight.size >= 32) throw Object.assign(new Error("中转繁忙"), { status: 503, code: "relay_busy" });
        p = fetchPrepared(session).finally(() => inflight.delete(k));
        inflight.set(k, p);
      }
      let value;
      try {
        value = await p;
      } catch (e) {
        if (e.status === 403) {
          rejected.set(k, Date.now() + WINDOW);
          if (rejected.size > 5000) rejected.delete(rejected.keys().next().value);
          strike(ip);
        }
        throw e;
      }
      cache.set(k, value);
      if (cache.size > 2000) cache.delete(cache.keys().next().value);
      return value;
    },
    forget(session) {
      cache.delete(key(session));
    },
  };
}

// ---------------------------------------------------------------- multipart

const headerParam = (v) => String(v).replace(/\r/g, "%0D").replace(/\n/g, "%0A").replace(/"/g, "%22");

function multipart(fields, fileName, contentType) {
  const boundary = `----WopanRelay${randomBytes(12).toString("hex")}`;
  let head = "";
  for (const [name, value] of fields) {
    head += `--${boundary}\r\nContent-Disposition: form-data; name="${headerParam(name)}"\r\n\r\n${value}\r\n`;
  }
  head += `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${headerParam(fileName)}"\r\nContent-Type: ${String(contentType).replace(/[\r\n]/g, "")}\r\n\r\n`;
  return { boundary, head: Buffer.from(head, "utf8"), tail: Buffer.from(`\r\n--${boundary}--\r\n`, "utf8") };
}

// ---------------------------------------------------------------- server

export function createRelay(cfg) {
  // 到云盘的长连接复用：抵消偶发的秒级 TCP/TLS 建连耗时。
  const agents = {
    "https:": new https.Agent({ keepAlive: true, keepAliveMsecs: 15000, maxSockets: 64, maxFreeSockets: 16 }),
    "http:": new http.Agent({ keepAlive: true, maxSockets: 64, maxFreeSockets: 16 }),
  };
  const bucket = new TokenBucket(cfg.rateBytes);
  const slots = new Slots(cfg);
  const prep = preparer(cfg);
  const panelEnabled = !!(cfg.panelUrl && cfg.panelKey && cfg.panelHash);
  const usage = new Usage({ ...cfg, panelEnabled });
  const saver = setInterval(() => usage.save(), 15000);
  saver.unref?.();
  let panelTimer = null;
  if (panelEnabled) {
    let lastErr = "init";
    const syncPanel = async () => {
      try {
        const p = await fetchPanelUsage(cfg, cfg.fetch || fetch);
        usage.syncPanel(p);
        if (lastErr) console.log(`panel api: synced used=${(p.used / 1024 ** 3).toFixed(2)}GiB total=${(p.total / 1024 ** 3).toFixed(0)}GiB quota=${(usage.limit / 1024 ** 3).toFixed(0)}GiB`);
        lastErr = "";
      } catch (e) {
        if (e.message !== lastErr) console.error(e.message); // never log the credentials
        lastErr = e.message;
      }
    };
    syncPanel();
    panelTimer = setInterval(syncPanel, cfg.panelIntervalMs);
    panelTimer.unref?.();
  }
  const stats = { ok: 0, failed: 0, busy: 0, bytes: 0 };

  // 只有 Cloudflare 能连到 443（防火墙限制），所以 CF-Connecting-IP 可信。
  const clientIp = (req) => String(req.headers["cf-connecting-ip"] || req.socket.remoteAddress || "").slice(0, 64);
  const secretBuf = Buffer.from(cfg.secret);
  // 管理接口（测速、详细状态）需要 Authorization: Bearer <RELAY_SECRET>
  function isAdmin(req) {
    const m = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization || ""));
    if (!m) return false;
    const got = Buffer.from(m[1].trim());
    return got.length === secretBuf.length && timingSafeEqual(got, secretBuf);
  }
  const adminOnly = () => Object.assign(new Error("not found"), { status: 404, code: "not_found" });

  function cors(req, res) {
    const origin = (req.headers.origin || "").replace(/\/+$/, "");
    if (origin && cfg.origins.has(origin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
      return true;
    }
    return !origin; // non-browser clients (no Origin) are allowed; they still need a valid session
  }

  function send(res, status, body) {
    if (res.headersSent) return res.destroy();
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
    res.end(JSON.stringify(body));
  }

  function fail(req, res, error) {
    const status = error.status || 502;
    if (status === 503) stats.busy++;
    else if (new URL(req.url || "/", "http://relay.local").pathname === "/part") stats.failed++; // 扫描器等的 404/403 不计入
    if (status >= 500 && status !== 503) console.error(new Date().toISOString(), "part failed:", error.message);
    send(res, status, { error: error.status ? error.message : "中转失败，请重试", code: error.code || (status === 400 ? "bad_part_size" : "relay_error") });
    // Stop reading a body we will not use. Over quota: close instead of draining, so no more traffic is spent.
    // 伪造会话 / 被封 IP / 未知路径：回完错误就断开，不读请求体，不浪费流量。
    // 其他错误（含流量用完）读完请求体再回，保证浏览器拿到错误码（否则只看到连接被重置）。
    if (!req.complete) {
      if (status === 403 || status === 404 || status === 429) res.once("finish", () => req.destroy());
      else req.once("end", () => {}).resume();
    }
  }

  async function handlePart(req, res, url) {
    if (usage.exceeded()) throw quotaError();
    const session = String(req.headers["x-upload-session"] || "");
    if (!session || session.length > 4096) throw Object.assign(new Error("缺少上传会话"), { status: 403, code: "bad_upload_session" });
    const declared = req.headers["content-length"];
    if (declared === undefined || req.headers["transfer-encoding"]) throw Object.assign(new Error("需要 Content-Length"), { status: 411, code: "length_required" });
    const info = await prep.get(session, clientIp(req));
    // A stable /part URL lets browsers reuse the CORS preflight across all
    // parts. Keep the query parameter for older clients.
    const param = url.searchParams.get("part");
    const header = req.headers["x-upload-part"];
    if (param !== null && header !== undefined && param !== header) {
      throw Object.assign(new Error("分片序号不一致"), { status: 400, code: "bad_request" });
    }
    const part = Number(header ?? param);
    if (!Number.isInteger(part) || part < 1 || part > info.totalPart) throw Object.assign(new Error("分片序号无效"), { status: 400, code: "bad_request" });
    const expected = part < info.totalPart ? info.partSize : info.fileSize - info.partSize * (info.totalPart - 1);
    if (Number(declared) !== expected) throw Object.assign(new Error(`分片大小应为 ${expected} 字节`), { status: 400, code: "bad_part_size" });

    const controller = new AbortController();
    const disconnect = () => controller.abort(Object.assign(new Error("client went away"), { status: 499 }));
    if (res.destroyed || req.aborted) disconnect();
    res.once("close", disconnect);
    let release;
    try {
      release = await slots.acquire(info.user, controller.signal);
      controller.signal.throwIfAborted();
      if (usage.exceeded()) throw quotaError();
      const result = await forward(req, info, part, expected, controller.signal);
      if (result.code !== "0000") {
        prep.forget(session); // token may have rotated; next part re-prepares
        throw Object.assign(new Error(`云盘拒绝分片 ${part}：${result.code ?? "未知错误"}`), { status: 502, code: "upstream_rejected" });
      }
      stats.ok++;
      stats.bytes += expected;
      send(res, 200, { ok: true, partIndex: part, done: part === info.totalPart, via: "relay" });
    } finally {
      res.off("close", disconnect);
      release?.();
    }
  }

  function forward(req, info, part, size, signal) {
    return new Promise((resolve, reject) => {
      const mp = multipart([...info.fields, ["partSize", String(size)], ["partIndex", String(part)]], info.fileName, info.contentType || "application/octet-stream");
      const target = new URL(info.url);
      const lib = target.protocol === "https:" ? https : http;
      let idle = null;
      let settled = false;
      const touch = () => {
        if (settled) return;
        clearTimeout(idle);
        idle = setTimeout(() => fail2(Object.assign(new Error("传输超时"), { status: 504, code: "relay_timeout" })), cfg.idleMs);
      };
      const fail2 = (e) => {
        if (settled) return;
        settled = true;
        clearTimeout(idle);
        upstream.destroy();
        req.unpipe(m);
        m.destroy();
        reject(e);
      };
      // Count both directions. A cancelled request must not rearm the timer
      // when a pending token-bucket wait resolves.
      const m = meter(bucket, size, (n) => { touch(); usage.add(2 * n); });
      const upstream = lib.request(target, {
        agent: agents[target.protocol],
        method: "POST",
        headers: {
          ...info.headers,
          "Content-Type": `multipart/form-data; boundary=${mp.boundary}`,
          "Content-Length": mp.head.length + size + mp.tail.length,
        },
        timeout: cfg.idleMs,
      }, (up) => {
        const chunks = [];
        up.on("error", () => fail2(Object.assign(new Error("云盘响应中断"), { status: 502, code: "upstream" })));
        up.on("data", (c) => { if (chunks.length < 64) chunks.push(c); });
        up.on("end", () => {
          if (settled) return;
          settled = true;
          clearTimeout(idle);
          const text = Buffer.concat(chunks).toString("utf8");
          if (up.statusCode < 200 || up.statusCode >= 300) return reject(Object.assign(new Error(`云盘返回 HTTP ${up.statusCode}`), { status: 502, code: "upstream" }));
          try { resolve(JSON.parse(text)); } catch { reject(Object.assign(new Error("云盘响应格式错误"), { status: 502, code: "upstream" })); }
        });
      });
      upstream.on("error", (e) => fail2(Object.assign(new Error(`连接云盘失败：${e.message}`), { status: 502, code: "upstream" })));
      upstream.on("timeout", () => fail2(Object.assign(new Error("云盘响应超时"), { status: 504, code: "relay_timeout" })));
      signal.addEventListener("abort", () => fail2(signal.reason), { once: true });
      touch();
      upstream.write(mp.head);
      m.on("error", (e) => fail2(e));
      m.on("end", () => { if (!settled) upstream.end(mp.tail); });
      req.pipe(m).pipe(upstream, { end: false });
    });
  }

  // 测「客户端 → 中转」这一段的上传速度：读取并丢弃请求体（≤ 8 MiB），不转发、不占上传名额。
  let speedtests = 0;
  function speedtest(req, res) {
    if (!isAdmin(req)) throw adminOnly();
    const declared = Number(req.headers["content-length"]);
    if (!Number.isFinite(declared) || declared <= 0 || declared > 8 * 1024 * 1024) {
      throw Object.assign(new Error("测速数据需为 1 字节到 8 MiB，并带 Content-Length"), { status: 400, code: "bad_request" });
    }
    if (usage.exceeded()) throw quotaError();
    if (speedtests >= 8) throw Object.assign(new Error("测速并发过多"), { status: 503, code: "relay_busy" });
    speedtests++;
    const t0 = process.hrtime.bigint();
    let bytes = 0;
    return new Promise((resolve) => {
      const done = () => { speedtests--; resolve(); };
      req.on("data", (c) => { bytes += c.length; usage.add(c.length); });
      req.on("end", () => {
        const ms = Number(process.hrtime.bigint() - t0) / 1e6;
        send(res, 200, { ok: true, bytes, serverMs: Math.round(ms) });
        done();
      });
      req.on("error", done);
      req.on("aborted", done);
    });
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://relay.local");
    const allowed = cors(req, res);
    try {
      if (req.method === "OPTIONS") {
        if (!allowed) return send(res, 403, { error: "来源不被允许", code: "forbidden_origin" });
        res.writeHead(204, {
          "Access-Control-Allow-Methods": "POST, GET",
          "Access-Control-Allow-Headers": "Content-Type, X-Upload-Session, X-Upload-Part",
          "Access-Control-Max-Age": "600",
        });
        return res.end();
      }
      if (!allowed) throw Object.assign(new Error("来源不被允许"), { status: 403, code: "forbidden_origin" });
      if (req.method === "GET" && url.pathname === "/health") {
        if (!isAdmin(req)) return send(res, 200, { ok: true }); // 公开只告诉「活着」，详细状态需要密钥
        return send(res, 200, { ok: true, partHeader: true, active: slots.active, queued: slots.queue.length, rateMbps: cfg.rateBytes / 125000, parts: stats.ok, failed: stats.failed, busy: stats.busy, bytes: stats.bytes, usage });
      }
      if (req.method === "POST" && url.pathname === "/part") return await handlePart(req, res, url);
      if (req.method === "POST" && url.pathname === "/speedtest") return await speedtest(req, res);
      throw Object.assign(new Error("not found"), { status: 404, code: "not_found" });
    } catch (error) {
      if (error.status === 499) return res.destroy();
      fail(req, res, error);
    }
  });
  server.requestTimeout = 0; // long uploads; idle handled per transfer
  server.headersTimeout = 30000;
  server.on("close", () => { clearInterval(saver); clearInterval(panelTimer); usage.save(); });
  return { server, bucket, slots, stats, usage };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const cfg = loadConfig();
  const { server } = createRelay(cfg);
  server.listen(cfg.port, cfg.host, () => {
    console.log(`wopan relay on http://${cfg.host}:${server.address().port}  rate=${cfg.rateBytes / 125000}Mbps active<=${cfg.maxActive} perUser<=${cfg.maxPerUser} queue<=${cfg.maxQueue}  quota=${cfg.monthlyBytes ? cfg.monthlyBytes / 1e9 + "GB/month in+out (reset day " + cfg.resetDay + ", source " + (cfg.panelUrl && cfg.panelKey && cfg.panelHash ? "panel(-" + cfg.panelReserveBytes / 1024 ** 3 + "GiB)+" : "") + cfg.usageSource + ")" : "unlimited"}  origins=${[...cfg.origins].join(",")}`);
  });
  const stop = () => server.close(() => process.exit(0));
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
