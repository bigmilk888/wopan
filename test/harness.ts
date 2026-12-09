/**
 * Boots the mock wopan upstream plus a real `wrangler dev` (workerd + Durable Objects)
 * pointed at it, using an isolated temp config/.dev.vars/persistence directory.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { MockWopan } from "./mock-wopan.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const ADMIN = { username: "admin", password: "Admin-Passw0rd-For-Tests" };
export const APP_SECRET = "test-secret-0123456789abcdef0123456789abcdef";

async function freePort(): Promise<number> {
  return new Promise((r, j) => {
    const s = createServer();
    s.once("error", j);
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => r(port));
    });
  });
}

export interface Harness {
  mock: MockWopan;
  base: string;
  dir: string;
  stop(): Promise<void>;
}

export async function startHarness(extraVars: Record<string, string> = {}, opts: { dir?: string; keep?: boolean; assets?: string } = {}): Promise<Harness> {
  const mock = new MockWopan();
  await mock.start();
  const dir = opts.dir ?? mkdtempSync(join(tmpdir(), "wopan-test-"));
  const keep = opts.keep === true;
  const port = await freePort();
  writeFileSync(
    join(dir, "wrangler.toml"),
    `name = "wopan-worker-test"
main = ${JSON.stringify(join(ROOT, "src/index.ts"))}
compatibility_date = "2026-07-07"
[assets]
directory = ${JSON.stringify(opts.assets ?? join(ROOT, "public"))}
binding = "ASSETS"
not_found_handling = "none"
run_worker_first = ["/", "/index.html"]
[[durable_objects.bindings]]
name = "CONTROL"
class_name = "ControlPlane"
[[migrations]]
tag = "v1"
new_sqlite_classes = ["ControlPlane"]
`,
  );
  const vars: Record<string, string> = {
    APP_SECRET,
    ADMIN_USERNAME: ADMIN.username,
    ADMIN_PASSWORD: ADMIN.password,
    WOPAN_BASE_URL: mock.base,
    WOPAN_ZONE_URL: mock.base,
    WOPAN_ACCESS_TOKEN: mock.state.accessToken!,
    WOPAN_REFRESH_TOKEN: mock.state.refreshToken,
    // Keep tests fast; production default is 100k.
    PBKDF2_ITERATIONS: "10000",
    ...extraVars,
  };
  writeFileSync(join(dir, ".dev.vars"), Object.entries(vars).map(([k, v]) => `${k}=${v}`).join("\n"));

  const child: ChildProcess = spawn(
    join(ROOT, "node_modules/.bin/wrangler"),
    ["dev", "--config", join(dir, "wrangler.toml"), "--ip", "127.0.0.1", "--port", String(port), "--persist-to", join(dir, "state"), "--inspector-port", String(await freePort()), "--show-interactive-dev-session=false"],
    { cwd: dir, env: { ...process.env, WRANGLER_SEND_METRICS: "false", NO_COLOR: "1", CI: "1" }, stdio: ["ignore", "pipe", "pipe"] },
  );
  let log = "";
  child.stdout!.on("data", (d) => (log += d));
  child.stderr!.on("data", (d) => (log += d));

  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 60_000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`wrangler exited early:\n${log}`);
    try {
      const r = await fetch(`${base}/api/me`);
      if (r.status === 401) break;
    } catch {
      // not ready yet
    }
    if (Date.now() > deadline) {
      child.kill("SIGKILL");
      throw new Error(`wrangler did not become ready:\n${log}`);
    }
    await new Promise((r) => setTimeout(r, 250));
  }

  return {
    mock,
    base,
    dir,
    async stop() {
      if (child.exitCode === null) {
        child.kill("SIGTERM");
        await new Promise<void>((resolve) => {
          const done = () => resolve();
          child.once("exit", done);
          setTimeout(() => {
            if (child.exitCode === null) child.kill("SIGKILL");
          }, 1500);
        });
      }
      await mock.stop();
      if (!keep) rmSync(dir, { recursive: true, force: true });
      if (process.env.DEBUG_WRANGLER) console.log(log);
    },
  };
}

/** Minimal cookie-jar HTTP client for one browser-like user. */
export class Client {
  cookie = "";
  bearer = "";
  base: string;
  constructor(base: string) {
    this.base = base;
  }

  async req(method: string, path: string, opts: { json?: unknown; body?: BodyInit; headers?: Record<string, string>; csrf?: boolean; redirect?: RequestRedirect } = {}): Promise<Response> {
    const headers: Record<string, string> = { ...(opts.headers || {}) };
    if (this.bearer) headers.Authorization = `Bearer ${this.bearer}`;
    else if (this.cookie) headers.Cookie = this.cookie;
    if (opts.csrf !== false && method !== "GET") headers["X-Wopan-Request"] = "1";
    let body = opts.body;
    if (opts.json !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(opts.json);
    }
    const res = await fetch(this.base + path, { method, headers, body, redirect: opts.redirect ?? "manual" });
    const set = res.headers.get("set-cookie");
    if (set) {
      const m = set.match(/wopan_sid=([^;]*)/);
      if (m) this.cookie = m[1] ? `wopan_sid=${m[1]}` : "";
    }
    return res;
  }

  get(path: string, opts = {}) {
    return this.req("GET", path, opts);
  }
  post(path: string, json?: unknown, opts = {}) {
    return this.req("POST", path, { json: json ?? {}, ...opts });
  }

  async login(username: string, password: string, headers?: Record<string, string>): Promise<Response> {
    return this.post("/api/auth/login", { username, password }, { headers });
  }
}

export async function body(res: Response): Promise<any> {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export function qs(ref: { id: string; fid: string; cap: string; parent?: string }, extra: Record<string, string> = {}): string {
  const params: Record<string, string> = { id: ref.id, fid: ref.fid, cap: ref.cap, ...extra };
  if (ref.parent !== undefined) params.parent = ref.parent;
  return new URLSearchParams(params).toString();
}
