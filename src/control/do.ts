/**
 * ControlPlane: a single, strongly consistent Durable Object (SQLite) that owns
 *  - user accounts and password hashes
 *  - folder access rules (restricted folders)
 *  - the wopan access/refresh token pair, with single-flight refresh
 *  - login / SMS rate limiting
 *  - the audit log
 * Hot paths (file listing, downloads, uploads) never need it beyond short-lived isolate caches.
 */
import { DurableObject } from "cloudflare:workers";
import { deriveKey, hmac } from "../auth/keys";
import { generatePassword, hashPassword, MIN_REPLACEMENT_PASSWORD_LENGTH, validatePasswordStrength, verifyPassword } from "../auth/password";
import { DEFAULT_BASE_URL, pbkdf2Iterations, type Env } from "../env";
import { b64urlEncode, randomHex } from "../util/encoding";
import { refreshTokens, type WopanTokens } from "../wopan/protocol";
import type { AclSnapshot, AuditEntry, AuditRow, NewUser, Result, Role, UploadReport, UserPatch, UserRecord } from "./types";
import { ROLES } from "./types";

const USERNAME_RE = /^[A-Za-z0-9_.-]{2,32}$/;
const LOGIN_FREEZE_AFTER = 5;
const LOGIN_WINDOW = 15 * 60;
const AUDIT_KEEP = 20_000;
const REFRESH_FAILURE_COOLDOWN_MS = 30_000;
/** A browser reports every 5 s; drop it if nothing arrived for this long (tab closed, network gone). */
const UPLOAD_REPORT_TTL_MS = 20_000;

type Row = Record<string, SqlStorageValue>;

function fail(status: number, error: string, code: string, retryAfter?: number): Result<never> {
  return { ok: false, status, error, code, retryAfter };
}

function ok<T>(value: T): Result<T> {
  return { ok: true, value };
}

export class ControlPlane extends DurableObject<Env> {
  private sql: SqlStorage;
  private refreshing: Promise<Result<string>> | null = null;
  private lastRefreshFailure = 0;
  /** Live upload reports keyed by `${uid}:${client}`; memory only, dropped after UPLOAD_REPORT_TTL_MS. */
  private uploadReports = new Map<string, UploadReport>();
  private bootstrapChecked = "";
  private dummyHash: Promise<{ hash: string; salt: string; iterations: number }> | null = null;
  private auditInserts = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    ctx.blockConcurrencyWhile(async () => {
      this.sql.exec(`
        CREATE TABLE IF NOT EXISTS users (
          id TEXT PRIMARY KEY,
          username TEXT NOT NULL UNIQUE COLLATE NOCASE,
          role TEXT NOT NULL,
          root_id TEXT NOT NULL DEFAULT '0',
          root_name TEXT NOT NULL DEFAULT '全部文件',
          pw_hash TEXT NOT NULL,
          pw_salt TEXT NOT NULL,
          pw_iter INTEGER NOT NULL,
          token_ver INTEGER NOT NULL DEFAULT 1,
          disabled INTEGER NOT NULL DEFAULT 0,
          failed_logins INTEGER NOT NULL DEFAULT 0,
          frozen INTEGER NOT NULL DEFAULT 0,
          must_change_password INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          last_login_at INTEGER
        );
        CREATE TABLE IF NOT EXISTS folder_acl (
          folder_id TEXT PRIMARY KEY,
          name TEXT NOT NULL DEFAULT '',
          allowed TEXT NOT NULL DEFAULT '[]',
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS rate (key TEXT PRIMARY KEY, count INTEGER NOT NULL, reset_at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS audit (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          ts INTEGER NOT NULL,
          uid TEXT, username TEXT, action TEXT NOT NULL, target TEXT, ip TEXT, ok INTEGER NOT NULL, detail TEXT
        );
        CREATE INDEX IF NOT EXISTS audit_ts ON audit(ts);
        CREATE TABLE IF NOT EXISTS revoked_session (
          sid TEXT PRIMARY KEY,
          exp INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS folder_parent (
          folder_id TEXT PRIMARY KEY,
          parent_id TEXT NOT NULL
        );
      `);
      const cols = new Set(this.sql.exec("PRAGMA table_info(users)").toArray().map((r) => String(r.name)));
      const add = (name: string, ddl: string) => {
        if (!cols.has(name)) this.sql.exec(ddl);
      };
      add("failed_logins", "ALTER TABLE users ADD COLUMN failed_logins INTEGER NOT NULL DEFAULT 0");
      add("frozen", "ALTER TABLE users ADD COLUMN frozen INTEGER NOT NULL DEFAULT 0");
      add("must_change_password", "ALTER TABLE users ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0");
    });
  }

  // ---------------------------------------------------------------- helpers

  private meta(key: string): string | null {
    const row = this.sql.exec("SELECT value FROM meta WHERE key = ?", key).toArray()[0];
    return row ? String(row.value) : null;
  }

  private setMeta(key: string, value: string): void {
    this.sql.exec("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, value);
  }

  private bumpCounter(key: string): number {
    const next = Number(this.meta(key) || "0") + 1;
    this.setMeta(key, String(next));
    return next;
  }

  private toUser(row: Row): UserRecord {
    return {
      id: String(row.id),
      username: String(row.username),
      role: String(row.role) as Role,
      rootId: String(row.root_id),
      rootName: String(row.root_name),
      tokenVer: Number(row.token_ver),
      disabled: Number(row.disabled) === 1,
      frozen: Number(row.frozen) === 1,
      mustChangePassword: Number(row.must_change_password) === 1,
      createdAt: Number(row.created_at),
      lastLoginAt: row.last_login_at === null ? null : Number(row.last_login_at),
    };
  }

  private userRow(where: string, value: string): Row | undefined {
    return this.sql.exec(`SELECT * FROM users WHERE ${where} = ?`, value).toArray()[0];
  }

  private enabledAdminCount(excludeId?: string): number {
    const row = this.sql
      .exec("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND disabled = 0 AND id != ?", excludeId ?? "")
      .toArray()[0];
    return Number(row?.n ?? 0);
  }

  /** Creates the bootstrap admin, or resets it when ADMIN_PASSWORD changed. */
  private async ensureBootstrap(): Promise<Result<true>> {
    const password = this.env.ADMIN_PASSWORD || "";
    const username = (this.env.ADMIN_USERNAME || "admin").trim();
    const secret = this.env.APP_SECRET || "";
    if (secret.length < 32) return fail(503, "服务未配置：APP_SECRET 必须至少 32 个字符", "not_configured");
    if (!password) {
      const any = this.sql.exec("SELECT COUNT(*) AS n FROM users").toArray()[0];
      return Number(any?.n ?? 0) > 0 ? ok(true) : fail(503, "服务未配置：请设置 ADMIN_PASSWORD", "not_configured");
    }
    if (password.length < 12) return fail(503, "服务未配置：ADMIN_PASSWORD 至少 12 位", "not_configured");
    if (!USERNAME_RE.test(username)) return fail(503, "ADMIN_USERNAME 格式不正确", "not_configured");

    const fp = b64urlEncode(await hmac(await deriveKey(secret, "bootstrap"), `${username}\n${password}`));
    this.thawAdminIfSecretChanged(fp, username);
    if (this.bootstrapChecked === fp) return ok(true);
    if (this.meta("bootstrap_fp") !== fp) {
      const now = Date.now();
      const pw = await hashPassword(password, pbkdf2Iterations(this.env));
      const existing = this.userRow("username", username);
      if (existing) {
        this.sql.exec(
          "UPDATE users SET role = 'admin', root_id = '0', root_name = '全部文件', pw_hash = ?, pw_salt = ?, pw_iter = ?, token_ver = token_ver + 1, disabled = 0, failed_logins = 0, frozen = 0, must_change_password = 0, updated_at = ? WHERE id = ?",
          pw.hash, pw.salt, pw.iterations, now, String(existing.id),
        );
      } else {
        this.sql.exec(
          "INSERT INTO users (id, username, role, pw_hash, pw_salt, pw_iter, created_at, updated_at) VALUES (?, ?, 'admin', ?, ?, ?, ?, ?)",
          randomHex(8), username, pw.hash, pw.salt, pw.iterations, now, now,
        );
      }
      this.setMeta("bootstrap_fp", fp);
      this.writeAudit({ uid: null, username, action: "bootstrap_admin", target: username, ip: "system", ok: true });
    }
    this.bootstrapChecked = fp;
    return ok(true);
  }

  /**
   * The bootstrap admin's freeze is tied to the ADMIN_PASSWORD fingerprint that was current
   * when the freeze happened. A different secret unfreezes that account.
   */
  private thawAdminIfSecretChanged(fp: string, username: string): void {
    const stored = this.meta("admin_freeze_fp");
    const uid = this.meta("admin_freeze_uid");
    if (!stored || !uid || stored === fp) return;
    this.sql.exec("UPDATE users SET failed_logins = 0, frozen = 0, updated_at = ? WHERE id = ?", Date.now(), uid);
    this.sql.exec("DELETE FROM meta WHERE key IN ('admin_freeze_fp', 'admin_freeze_uid')");
    this.writeAudit({ uid, username, action: "user_unfreeze", target: username, ip: "system", ok: true, detail: "admin_password_changed" });
  }

  private rememberAdminFreeze(row: Row): void {
    const adminName = (this.env.ADMIN_USERNAME || "admin").trim();
    if (String(row.username).toLowerCase() !== adminName.toLowerCase()) return;
    const fp = this.meta("bootstrap_fp");
    if (!fp) return;
    this.setMeta("admin_freeze_fp", fp);
    this.setMeta("admin_freeze_uid", String(row.id));
  }

  private rateCheck(key: string, limit: number): number {
    const now = Math.floor(Date.now() / 1000);
    const row = this.sql.exec("SELECT count, reset_at FROM rate WHERE key = ?", key).toArray()[0];
    if (!row || Number(row.reset_at) <= now) return 0;
    return Number(row.count) >= limit ? Number(row.reset_at) - now : 0;
  }

  private rateIncrement(key: string, windowSec: number): void {
    const now = Math.floor(Date.now() / 1000);
    this.sql.exec(
      `INSERT INTO rate (key, count, reset_at) VALUES (?, 1, ?)
       ON CONFLICT(key) DO UPDATE SET
         count = CASE WHEN reset_at <= ? THEN 1 ELSE count + 1 END,
         reset_at = CASE WHEN reset_at <= ? THEN excluded.reset_at ELSE reset_at END`,
      key, now + windowSec, now, now,
    );
    if (Math.random() < 0.02) this.sql.exec("DELETE FROM rate WHERE reset_at <= ?", now);
  }

  private writeAudit(entry: AuditEntry): void {
    this.sql.exec(
      "INSERT INTO audit (ts, uid, username, action, target, ip, ok, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      Date.now(), entry.uid, entry.username, entry.action.slice(0, 64), (entry.target ?? "").slice(0, 512), (entry.ip ?? "").slice(0, 64), entry.ok ? 1 : 0, (entry.detail ?? "").slice(0, 1024),
    );
    if (++this.auditInserts % 200 === 0) {
      this.sql.exec("DELETE FROM audit WHERE id <= (SELECT MAX(id) FROM audit) - ?", AUDIT_KEEP);
    }
  }

  // ---------------------------------------------------------------- auth

  async authenticate(usernameRaw: string, password: string, ip: string): Promise<Result<UserRecord>> {
    const boot = await this.ensureBootstrap();
    if (!boot.ok) return boot;
    const username = String(usernameRaw || "").trim().slice(0, 64);
    const row = USERNAME_RE.test(username) ? this.userRow("username", username) : undefined;
    const attempt = String(password ?? "").slice(0, 256);
    let valid = false;
    if (row) {
      valid = await verifyPassword(attempt, {
        hash: String(row.pw_hash), salt: String(row.pw_salt), iterations: Number(row.pw_iter),
      });
    } else {
      // Equalise timing so usernames cannot be enumerated. Unknown names never create rows.
      this.dummyHash ??= hashPassword("dummy-password", pbkdf2Iterations(this.env));
      await verifyPassword(attempt, await this.dummyHash);
    }
    if (!row || !valid) {
      if (row && Number(row.frozen) !== 1) {
        const next = Number(row.failed_logins ?? 0) + 1;
        const frozen = next >= LOGIN_FREEZE_AFTER ? 1 : 0;
        this.sql.exec(
          "UPDATE users SET failed_logins = ?, frozen = ?, updated_at = ? WHERE id = ?",
          next, frozen, Date.now(), String(row.id),
        );
        if (frozen) this.rememberAdminFreeze(row);
      }
      // Same message for unknown users, wrong passwords, and wrong passwords on a frozen account.
      this.writeAudit({ uid: row ? String(row.id) : null, username, action: "login", target: username, ip, ok: false, detail: "bad_credentials" });
      return fail(401, "用户名或密码错误", "bad_credentials");
    }
    if (Number(row.frozen) === 1) {
      this.writeAudit({ uid: String(row.id), username, action: "login", target: username, ip, ok: false, detail: "frozen" });
      return fail(403, "账号已冻结，请联系管理员解冻", "account_frozen");
    }
    if (Number(row.disabled) === 1) {
      this.writeAudit({ uid: String(row.id), username, action: "login", target: username, ip, ok: false, detail: "disabled" });
      return fail(403, "账号已被禁用", "account_disabled");
    }
    this.sql.exec("UPDATE users SET failed_logins = 0, last_login_at = ? WHERE id = ?", Date.now(), String(row.id));
    this.writeAudit({ uid: String(row.id), username: String(row.username), action: "login", target: String(row.username), ip, ok: true });
    return ok(this.toUser({ ...row, failed_logins: 0, last_login_at: Date.now() }));
  }

  async getUser(id: string): Promise<UserRecord | null> {
    const row = this.userRow("id", String(id));
    return row ? this.toUser(row) : null;
  }

  async listUsers(): Promise<UserRecord[]> {
    return this.sql.exec("SELECT * FROM users ORDER BY created_at").toArray().map((r) => this.toUser(r));
  }

  async createUser(input: NewUser): Promise<Result<{ user: UserRecord; password: string }>> {
    const username = String(input.username || "").trim();
    if (!USERNAME_RE.test(username)) return fail(400, "用户名只能包含字母、数字、._-，长度 2-32", "bad_request");
    if (!ROLES.includes(input.role)) return fail(400, "角色无效", "bad_request");
    if (this.userRow("username", username)) return fail(409, "用户名已存在", "conflict");
    const password = generatePassword();
    const pw = await hashPassword(password, pbkdf2Iterations(this.env));
    const now = Date.now();
    const id = randomHex(8);
    this.sql.exec(
      "INSERT INTO users (id, username, role, root_id, root_name, pw_hash, pw_salt, pw_iter, must_change_password, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)",
      id, username, input.role, input.rootId || "0", (input.rootName || "全部文件").slice(0, 255), pw.hash, pw.salt, pw.iterations, now, now,
    );
    return ok({ user: this.toUser(this.userRow("id", id)!), password });
  }

  async updateUser(id: string, patch: UserPatch): Promise<Result<UserRecord>> {
    const row = this.userRow("id", String(id));
    if (!row) return fail(404, "用户不存在", "not_found");
    const current = this.toUser(row);
    const role = patch.role ?? current.role;
    const disabled = patch.disabled ?? current.disabled;
    if (!ROLES.includes(role)) return fail(400, "角色无效", "bad_request");
    if (current.role === "admin" && !current.disabled && (role !== "admin" || disabled) && this.enabledAdminCount(current.id) === 0) {
      return fail(409, "至少需要保留一个启用的管理员", "last_admin");
    }
    let bump = disabled !== current.disabled || role !== current.role;
    const now = Date.now();
    if (patch.password !== undefined) {
      try {
        validatePasswordStrength(patch.password);
      } catch (e) {
        return fail(400, (e as Error).message, "weak_password");
      }
      const pw = await hashPassword(patch.password, pbkdf2Iterations(this.env));
      this.sql.exec(
        "UPDATE users SET pw_hash = ?, pw_salt = ?, pw_iter = ?, must_change_password = 0 WHERE id = ?",
        pw.hash, pw.salt, pw.iterations, current.id,
      );
      bump = true;
    }
    const rootId = patch.rootId ?? current.rootId;
    const rootName = (patch.rootName ?? current.rootName).slice(0, 255);
    if (rootId !== current.rootId) bump = true;
    this.sql.exec(
      "UPDATE users SET role = ?, disabled = ?, root_id = ?, root_name = ?, token_ver = token_ver + ?, updated_at = ? WHERE id = ?",
      role, disabled ? 1 : 0, rootId, rootName, bump ? 1 : 0, now, current.id,
    );
    return ok(this.toUser(this.userRow("id", current.id)!));
  }

  async deleteUser(id: string): Promise<Result<true>> {
    const row = this.userRow("id", String(id));
    if (!row) return fail(404, "用户不存在", "not_found");
    if (String(row.role) === "admin" && Number(row.disabled) === 0 && this.enabledAdminCount(String(row.id)) === 0) {
      return fail(409, "至少需要保留一个启用的管理员", "last_admin");
    }
    this.sql.exec("DELETE FROM users WHERE id = ?", String(row.id));
    return ok(true);
  }

  async changePassword(id: string, oldPassword: string, newPassword: string, ip: string): Promise<Result<UserRecord>> {
    const row = this.userRow("id", String(id));
    if (!row) return fail(404, "用户不存在", "not_found");
    const key = `pwchange:${row.id}`;
    const locked = this.rateCheck(key, LOGIN_FREEZE_AFTER);
    if (locked > 0) return fail(429, "尝试次数过多，请稍后再试", "rate_limited", locked);
    const stored = { hash: String(row.pw_hash), salt: String(row.pw_salt), iterations: Number(row.pw_iter) };
    const valid = await verifyPassword(String(oldPassword ?? "").slice(0, 256), stored);
    if (!valid) {
      this.rateIncrement(key, LOGIN_WINDOW);
      this.writeAudit({ uid: String(row.id), username: String(row.username), action: "change_password", ip, ok: false });
      return fail(403, "原密码错误", "bad_credentials");
    }
    const next = String(newPassword ?? "");
    if (Number(row.must_change_password) === 1) {
      if (next.length < MIN_REPLACEMENT_PASSWORD_LENGTH) return fail(400, `新密码至少 ${MIN_REPLACEMENT_PASSWORD_LENGTH} 位`, "weak_password");
      if (await verifyPassword(next, stored)) return fail(400, "新密码不能与当前密码相同", "same_password");
    }
    const result = await this.updateUser(String(row.id), { password: next });
    if (result.ok) this.writeAudit({ uid: String(row.id), username: String(row.username), action: "change_password", ip, ok: true });
    return result;
  }

  async unfreezeUser(id: string): Promise<Result<UserRecord>> {
    const row = this.userRow("id", String(id));
    if (!row) return fail(404, "用户不存在", "not_found");
    this.sql.exec("UPDATE users SET failed_logins = 0, frozen = 0, updated_at = ? WHERE id = ?", Date.now(), String(row.id));
    if (this.meta("admin_freeze_uid") === String(row.id)) {
      this.sql.exec("DELETE FROM meta WHERE key IN ('admin_freeze_fp', 'admin_freeze_uid')");
    }
    return ok(this.toUser(this.userRow("id", String(row.id))!));
  }

  /** Generates a one-time password and forces the user to replace it. The plaintext is not stored. */
  async resetPassword(id: string): Promise<Result<{ user: UserRecord; password: string }>> {
    const row = this.userRow("id", String(id));
    if (!row) return fail(404, "用户不存在", "not_found");
    const password = generatePassword();
    const pw = await hashPassword(password, pbkdf2Iterations(this.env));
    this.sql.exec(
      "UPDATE users SET pw_hash = ?, pw_salt = ?, pw_iter = ?, must_change_password = 1, token_ver = token_ver + 1, updated_at = ? WHERE id = ?",
      pw.hash, pw.salt, pw.iterations, Date.now(), String(row.id),
    );
    return ok({ user: this.toUser(this.userRow("id", String(row.id))!), password });
  }

  /** Revokes a single session id until its token expiry. Other devices stay signed in. */
  async revokeSession(sid: string, exp: number): Promise<void> {
    const id = String(sid || "");
    const until = Math.floor(Number(exp));
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(id) || !Number.isFinite(until)) return;
    const now = Math.floor(Date.now() / 1000);
    if (until < now) return;
    this.sql.exec(
      "INSERT INTO revoked_session (sid, exp) VALUES (?, ?) ON CONFLICT(sid) DO UPDATE SET exp = excluded.exp",
      id, until,
    );
    if (Math.random() < 0.05) this.sql.exec("DELETE FROM revoked_session WHERE exp < ?", now);
  }

  async isSessionRevoked(sid: string): Promise<boolean> {
    const id = String(sid || "");
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(id)) return false;
    const row = this.sql.exec("SELECT exp FROM revoked_session WHERE sid = ?", id).toArray()[0];
    if (!row) return false;
    return Number(row.exp) >= Math.floor(Date.now() / 1000);
  }

  /** Invalidates every session of the user. */
  async revokeSessions(id: string): Promise<Result<UserRecord>> {
    const row = this.userRow("id", String(id));
    if (!row) return fail(404, "用户不存在", "not_found");
    this.sql.exec("UPDATE users SET token_ver = token_ver + 1, updated_at = ? WHERE id = ?", Date.now(), String(row.id));
    return ok(this.toUser(this.userRow("id", String(row.id))!));
  }

  // ---------------------------------------------------------------- folder ACL

  async getAcl(): Promise<AclSnapshot> {
    const entries = this.sql.exec("SELECT folder_id, name, allowed FROM folder_acl").toArray().map((r) => ({
      folderId: String(r.folder_id),
      name: String(r.name),
      allowed: JSON.parse(String(r.allowed)) as string[],
    }));
    return { version: Number(this.meta("acl_version") || "0"), entries };
  }

  async setFolderAcl(folderId: string, name: string, allowed: string[] | null): Promise<AclSnapshot> {
    if (allowed === null) {
      this.sql.exec("DELETE FROM folder_acl WHERE folder_id = ?", folderId);
    } else {
      const unique = [...new Set(allowed.map(String))].slice(0, 500);
      this.sql.exec(
        "INSERT INTO folder_acl (folder_id, name, allowed, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(folder_id) DO UPDATE SET name = excluded.name, allowed = excluded.allowed, updated_at = excluded.updated_at",
        folderId, name.slice(0, 255), JSON.stringify(unique), Date.now(),
      );
    }
    this.bumpCounter("acl_version");
    return this.getAcl();
  }

  /** Invalidates every outstanding cap. Used when an item moves into a stricter folder rule. */
  async bumpAclVersion(): Promise<AclSnapshot> {
    this.bumpCounter("acl_version");
    return this.getAcl();
  }

  // ---------------------------------------------------------------- folder parent index
  // Built from listings this service has seen. Copy/move uses it to tell whether an item
  // sits inside a restricted folder. Unknown chains fail closed for those operations.

  private validFolderId(id: string): boolean {
    return /^[A-Za-z0-9_.-]{1,128}$/.test(id);
  }

  private writeFolderParents(pairs: { id: string; parentId: string }[], overwrite: boolean): void {
    const sql = overwrite
      ? "INSERT INTO folder_parent (folder_id, parent_id) VALUES (?, ?) ON CONFLICT(folder_id) DO UPDATE SET parent_id = excluded.parent_id"
      : "INSERT INTO folder_parent (folder_id, parent_id) VALUES (?, ?) ON CONFLICT(folder_id) DO NOTHING";
    let n = 0;
    for (const pair of pairs) {
      if (n++ >= 1000) break;
      const id = String(pair?.id ?? "");
      const parentId = String(pair?.parentId ?? "");
      if (!this.validFolderId(id) || !this.validFolderId(parentId) || id === parentId || id === "0" || parentId === "-") continue;
      this.sql.exec(sql, id, parentId);
    }
  }

  /** Records parent links without replacing a parent learned from a later move. */
  async rememberFolderParents(pairs: { id: string; parentId: string }[]): Promise<void> {
    this.writeFolderParents(Array.isArray(pairs) ? pairs : [], false);
  }

  /** Sets parent links after a move this service performed. */
  async setFolderParents(pairs: { id: string; parentId: string }[]): Promise<void> {
    this.writeFolderParents(Array.isArray(pairs) ? pairs : [], true);
  }

  private chainOf(id: string): { chain: string[]; complete: boolean } {
    const chain: string[] = [];
    const seen = new Set<string>();
    let cur = id;
    while (cur && cur !== "0") {
      if (seen.has(cur)) return { chain, complete: false };
      seen.add(cur);
      chain.push(cur);
      const row = this.sql.exec("SELECT parent_id FROM folder_parent WHERE folder_id = ?", cur).toArray()[0];
      if (!row) return { chain, complete: false };
      const parent = String(row.parent_id);
      if (parent === "0") return { chain, complete: true };
      cur = parent;
    }
    return { chain, complete: true };
  }

  /** Ancestor chain from `id` upward, not including the cloud root "0". `complete` means the walk reached "0". */
  async resolveChains(ids: string[]): Promise<{ id: string; chain: string[]; complete: boolean }[]> {
    const unique = [...new Set((Array.isArray(ids) ? ids : []).map((id) => String(id)))].slice(0, 1000);
    return unique.filter((id) => this.validFolderId(id)).map((id) => ({ id, ...this.chainOf(id) }));
  }

  // ---------------------------------------------------------------- link revocation

  async getLinkVersion(): Promise<number> {
    return Number(this.meta("bed_version") || "1");
  }

  async revokeAllLinks(): Promise<number> {
    const next = Number(this.meta("bed_version") || "1") + 1;
    this.setMeta("bed_version", String(next));
    return next;
  }

  // ---------------------------------------------------------------- wopan tokens

  private storedTokens(): (WopanTokens & { updatedAt: number; source: string }) | null {
    const envAccess = (this.env.WOPAN_ACCESS_TOKEN || "").trim();
    const envRefresh = (this.env.WOPAN_REFRESH_TOKEN || "").trim();
    // Re-seed from env whenever the operator changes the secret.
    if (envAccess.length >= 16) {
      const seedFp = `${envAccess.slice(0, 8)}:${envAccess.length}:${envRefresh.slice(0, 8)}`;
      if (this.meta("wopan_seed_fp") !== seedFp) {
        this.setMeta("wopan_seed_fp", seedFp);
        this.saveTokens({ accessToken: envAccess, refreshToken: envRefresh }, "env");
      }
    }
    const raw = this.meta("wopan_tokens");
    if (!raw) return null;
    const parsed = JSON.parse(raw) as WopanTokens & { updatedAt: number; source: string };
    return parsed.accessToken ? parsed : null;
  }

  private saveTokens(tokens: WopanTokens, source: string): void {
    this.setMeta("wopan_tokens", JSON.stringify({ ...tokens, updatedAt: Date.now(), source }));
  }

  async getWopanAccessToken(): Promise<Result<string>> {
    const t = this.storedTokens();
    if (!t || t.accessToken.length < 16) return fail(503, "云盘尚未登录，请管理员先登录云盘", "wopan_not_configured");
    return ok(t.accessToken);
  }

  async wopanStatus(): Promise<{ configured: boolean; updatedAt: number | null; source: string | null; canRefresh: boolean }> {
    const t = this.storedTokens();
    return { configured: !!t, updatedAt: t?.updatedAt ?? null, source: t?.source ?? null, canRefresh: !!t?.refreshToken };
  }

  async setWopanTokens(tokens: WopanTokens, actor: { uid: string; username: string; ip: string }): Promise<void> {
    this.saveTokens(tokens, "sms_login");
    this.lastRefreshFailure = 0;
    this.writeAudit({ uid: actor.uid, username: actor.username, action: "wopan_login", ip: actor.ip, ok: true });
  }

  /**
   * Single-flight refresh. `stale` is the token the caller saw rejected: if another request
   * already rotated it, the new token is returned without hitting upstream again.
   * This matters because wopan rotates the refresh token on every refresh; two concurrent
   * refreshes would otherwise invalidate each other.
   */
  async refreshWopanToken(stale: string | null): Promise<Result<string>> {
    const current = this.storedTokens();
    if (!current) return fail(503, "云盘尚未登录，请管理员先登录云盘", "wopan_not_configured");
    if (stale !== null && current.accessToken !== stale) return ok(current.accessToken);
    if (this.refreshing) return this.refreshing;
    if (!current.refreshToken) return fail(502, "云盘令牌已过期且未配置 refresh token，请管理员重新登录云盘", "wopan_token_invalid");
    if (Date.now() - this.lastRefreshFailure < REFRESH_FAILURE_COOLDOWN_MS) {
      return fail(502, "云盘令牌刷新失败，请稍后重试或由管理员重新登录云盘", "wopan_token_invalid");
    }
    this.refreshing = (async (): Promise<Result<string>> => {
      try {
        const fresh = await refreshTokens((this.env.WOPAN_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, ""), current.refreshToken);
        this.saveTokens(fresh, "refresh");
        this.writeAudit({ uid: null, username: "system", action: "wopan_refresh", ip: "system", ok: true });
        return ok(fresh.accessToken);
      } catch (error) {
        this.lastRefreshFailure = Date.now();
        console.error("wopan refresh failed", error);
        this.writeAudit({ uid: null, username: "system", action: "wopan_refresh", ip: "system", ok: false, detail: (error as Error).message });
        return fail(502, "云盘令牌刷新失败，请管理员重新登录云盘", "wopan_token_invalid");
      } finally {
        this.refreshing = null;
      }
    })();
    return this.refreshing;
  }

  // ---------------------------------------------------------------- live upload status

  async reportUploads(r: UploadReport): Promise<void> {
    const key = `${r.uid}:${r.client}`;
    if (!r.tasks.length && !r.groups.length && !r.moreWaiting) this.uploadReports.delete(key);
    else this.uploadReports.set(key, r);
    if (this.uploadReports.size > 500) this.pruneUploadReports();
  }

  async listUploads(): Promise<UploadReport[]> {
    this.pruneUploadReports();
    return [...this.uploadReports.values()].sort((a, b) => a.username.localeCompare(b.username) || a.at - b.at);
  }

  private pruneUploadReports(): void {
    const cutoff = Date.now() - UPLOAD_REPORT_TTL_MS;
    for (const [k, r] of this.uploadReports) if (r.at < cutoff) this.uploadReports.delete(k);
  }

  // ---------------------------------------------------------------- rate limit + audit

  /** Fixed-window limiter. Returns retry-after seconds when the limit is exceeded. */
  async rateLimit(key: string, limit: number, windowSec: number): Promise<Result<true>> {
    const locked = this.rateCheck(key, limit);
    if (locked > 0) return fail(429, "操作过于频繁，请稍后再试", "rate_limited", locked);
    this.rateIncrement(key, windowSec);
    return ok(true);
  }

  async audit(entry: AuditEntry): Promise<void> {
    this.writeAudit(entry);
  }

  async listAudit(limit: number, beforeId?: number): Promise<AuditRow[]> {
    const n = Math.min(500, Math.max(1, Math.floor(limit) || 100));
    const rows = beforeId
      ? this.sql.exec("SELECT * FROM audit WHERE id < ? ORDER BY id DESC LIMIT ?", beforeId, n).toArray()
      : this.sql.exec("SELECT * FROM audit ORDER BY id DESC LIMIT ?", n).toArray();
    return rows.map((r) => ({
      id: Number(r.id),
      ts: Number(r.ts),
      uid: r.uid === null ? null : String(r.uid),
      username: r.username === null ? null : String(r.username),
      action: String(r.action),
      target: String(r.target ?? ""),
      ip: String(r.ip ?? ""),
      ok: Number(r.ok) === 1,
      detail: String(r.detail ?? ""),
    }));
  }
}
