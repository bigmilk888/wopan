import { authorizeItems, openCap, openCaps } from "../auth/access";
import type { ItemRef } from "../auth/caps";
import { deriveKey, nowSeconds, signToken, verifyToken } from "../auth/keys";
import { authenticate, hasPermission, requirePermission } from "../auth/session";
import { timingSafeEqual, utf8 } from "../util/encoding";
import { getAcl, getLinkVersion, getUser } from "../control/client";
import { audit, auditUser, authed, wopanClient, type AuthedCtx, type Ctx } from "../context";
import { appSecret, bedLinkTtlDays, maxUploadBytes, relayConfig } from "../env";
import { API_SECURITY_HEADERS, HttpError, contentDisposition, json, readJson } from "../http";
import type { Router } from "../router";
import { displayName, queryRef, str, validName } from "../validate";
import { WopanClient } from "../wopan/client";
import { PART_SIZE, commonHeaders, normalizeRedirectUrl } from "../wopan/protocol";

// ------------------------------------------------------------------ safe streaming

/** Only these types are ever rendered inline on our origin; everything else is an attachment. */
const INLINE_TYPES: Record<string, string> = {
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp",
  bmp: "image/bmp", ico: "image/x-icon", avif: "image/avif",
  mp4: "video/mp4", m4v: "video/mp4", webm: "video/webm", ogv: "video/ogg", mov: "video/quicktime",
  mp3: "audio/mpeg", m4a: "audio/mp4", aac: "audio/aac", wav: "audio/wav", flac: "audio/flac", ogg: "audio/ogg", opus: "audio/ogg",
  pdf: "application/pdf",
};
/** Text-like files (including html/svg) are shown as plain text, never executed. */
const TEXT_EXT = new Set([
  "txt", "md", "log", "csv", "tsv", "json", "xml", "yaml", "yml", "ini", "conf", "toml", "js", "mjs", "ts", "tsx", "jsx",
  "py", "go", "rs", "java", "kt", "c", "h", "cpp", "hpp", "cs", "sh", "bat", "ps1", "css", "scss", "html", "htm", "svg", "sql", "srt", "vtt",
]);

const SANDBOX_CSP = "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; sandbox";

function inlineType(name: string): string | null {
  const ext = name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
  if (INLINE_TYPES[ext]) return INLINE_TYPES[ext];
  if (TEXT_EXT.has(ext)) return "text/plain; charset=utf-8";
  return null;
}

async function proxyFile(
  request: Request,
  upstreamUrl: string,
  name: string,
  mode: "inline" | "attachment",
  opts: { crossOrigin?: boolean; cacheSeconds?: number } = {},
): Promise<Response> {
  const forward = new Headers(commonHeaders());
  // Ask for the raw bytes so Content-Length / Content-Range stay byte-accurate.
  forward.set("Accept-Encoding", "identity");
  for (const h of ["Range", "If-Range", "If-None-Match", "If-Modified-Since"]) {
    const v = request.headers.get(h);
    if (v) forward.set(h, v);
  }
  const upstream = await fetch(normalizeRedirectUrl(upstreamUrl), { headers: forward, redirect: "follow" });
  if (!upstream.ok && upstream.status !== 304 && upstream.status !== 206) {
    await upstream.body?.cancel();
    throw new HttpError(502, `下载失败（上游 HTTP ${upstream.status}）`, "upstream");
  }
  const headers = new Headers();
  const encoded = (upstream.headers.get("Content-Encoding") || "identity").toLowerCase() !== "identity";
  for (const h of ["Content-Length", "Content-Range", "Accept-Ranges", "Last-Modified", "ETag"]) {
    if (encoded && h === "Content-Length") continue;
    const v = upstream.headers.get(h);
    if (v) headers.set(h, v);
  }
  const inline = mode === "inline" ? inlineType(name) : null;
  headers.set("Content-Type", inline ?? "application/octet-stream");
  headers.set("Content-Disposition", contentDisposition(inline ? "inline" : "attachment", name));
  headers.set("Content-Security-Policy", SANDBOX_CSP);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("Cache-Control", opts.cacheSeconds ? `public, max-age=${opts.cacheSeconds}` : "private, no-store");
  headers.set("Cross-Origin-Resource-Policy", opts.crossOrigin ? "cross-origin" : "same-origin");
  return new Response(request.method === "HEAD" ? null : upstream.body, { status: upstream.status, headers });
}

function redirect(location: string, cacheSeconds = 0): Response {
  const headers: Record<string, string> = { Location: normalizeRedirectUrl(location), ...API_SECURITY_HEADERS };
  // Public file-bed links may be cached by the viewer's browser so repeat views don't hit the
  // worker (each hit counts against the daily request quota). Authenticated routes stay no-store.
  if (cacheSeconds) headers["Cache-Control"] = `public, max-age=${cacheSeconds}`;
  return new Response(null, { status: 302, headers });
}

/** Browser cache lifetimes for public file-bed links (also bounds how long a revoked link keeps working in a browser that already opened it). */
const BED_REDIRECT_CACHE_S = 600;
const BED_PROXY_CACHE_S = 3600;

// ------------------------------------------------------------------ signed tokens

interface BedToken { fid: string; n: string; u: string; v: number; exp: number }
interface PackToken { u: string; f: string[]; d: string[]; n: string; exp: number }
interface UploadToken {
  u: string; dir: string; n: string; s: number; ct: string;
  uid: string; tp: number; bn: string; exp: number;
}

// ------------------------------------------------------------------ routes

export function registerTransferRoutes(router: Router): void {
  // Inline preview through the worker (sandboxed, safe content types only).
  router.on("GET", "/api/file/view", async (ctx) => {
    const a = await authed(ctx);
    requirePermission(a.user, "read");
    const file = await openCap(a, queryRef(ctx.url, 1), 1);
    const name = displayName(ctx.url.searchParams.get("name"), "file");
    return proxyFile(ctx.request, await a.wopan.getDownloadUrl(file.fid), name, "inline");
  });

  // Direct upstream link for <img>/<video>/<audio> playback: one worker request per preview
  // instead of one per Range request while streaming/seeking. Same exposure as the 302 that
  // /api/file/download already gives read users; active content (HTML/SVG/text) still goes
  // through the sandboxed /api/file/view proxy.
  router.on("GET", "/api/file/link", async (ctx) => {
    const a = await authed(ctx);
    requirePermission(a.user, "read");
    const file = await openCap(a, queryRef(ctx.url, 1), 1);
    const url = normalizeRedirectUrl(await a.wopan.getDownloadUrl(file.fid));
    auditUser(a, "preview", file.fid);
    return json({ url });
  });

  // Download: 302 to the upstream direct link (default) or stream through the worker.
  router.on("GET", "/api/file/download", async (ctx) => {
    const a = await authed(ctx);
    requirePermission(a.user, "read");
    const file = await openCap(a, queryRef(ctx.url, 1), 1);
    const name = displayName(ctx.url.searchParams.get("name"), "download");
    const url = await a.wopan.getDownloadUrl(file.fid);
    auditUser(a, "download", file.fid);
    if (ctx.url.searchParams.get("mode") === "proxy") return proxyFile(ctx.request, url, name, "attachment");
    return redirect(url);
  });

  // Raw upstream direct links (time-limited by wopan).
  router.on("POST", "/api/file/direct", async (ctx) => {
    const a = await authed(ctx);
    requirePermission(a.user, "share");
    const body = await readJson(ctx.request);
    const files = (await openCaps(a, body.items, 100)).filter((i) => i.type === 1);
    if (!files.length) throw new HttpError(400, "请选择文件", "bad_request");
    const urls = await a.wopan.getDownloadUrls(files.map((f) => f.fid));
    auditUser(a, "direct_link", files.map((f) => f.fid).join(","));
    return json({ urls: files.map((f) => ({ id: f.id, fid: f.fid, url: urls.get(f.fid) ?? null })) });
  });

  // File-bed links: signed, optionally expiring, revocable (per creator and globally).
  router.on("POST", "/api/links", async (ctx) => {
    const a = await authed(ctx);
    requirePermission(a.user, "share");
    const body = await readJson(ctx.request);
    const raw = Array.isArray(body.items) ? body.items : [];
    const files = await openCaps(a, raw, 100);
    if (files.some((f) => f.type !== 1)) throw new HttpError(400, "文件床链接只支持文件", "bad_request");
    const names = raw.map((r) => displayName(typeof (r as { name?: unknown }).name === "string" ? (r as { name: string }).name : null, "file"));
    const ttlDaysRaw = body.ttlDays === undefined ? bedLinkTtlDays(ctx.env) : Number(body.ttlDays);
    if (!Number.isInteger(ttlDaysRaw) || ttlDaysRaw < 0 || ttlDaysRaw > 36500) throw new HttpError(400, "有效期无效", "bad_request");
    const exp = ttlDaysRaw === 0 ? 0 : nowSeconds() + ttlDaysRaw * 86400;
    const key = await deriveKey(appSecret(ctx.env), "bed");
    const v = await getLinkVersion(ctx.env);
    const links = await Promise.all(
      files.map(async (f, i) => {
        const token = await signToken(key, { fid: f.fid, n: names[i], u: a.user.id, v, exp } satisfies BedToken);
        return { id: f.id, fid: f.fid, url: `${ctx.url.origin}/b/${token}`, expiresAt: exp ? exp * 1000 : null };
      }),
    );
    auditUser(a, "create_link", files.map((f) => f.fid).join(","), true, `ttlDays=${ttlDaysRaw}`);
    return json({ links });
  });

  // Public file-bed endpoint. No session; the signed token is the credential.
  router.on("GET", "/b/:token", async (ctx) => {
    const result = await verifyToken<BedToken>(await deriveKey(appSecret(ctx.env), "bed"), ctx.params.token);
    if (!result.ok) {
      throw result.reason === "expired" ? new HttpError(410, "链接已过期", "link_expired") : new HttpError(403, "链接无效", "bad_link");
    }
    const t = result.payload;
    if (t.v !== (await getLinkVersion(ctx.env))) throw new HttpError(410, "链接已被管理员吊销", "link_revoked");
    const creator = await getUser(ctx.env, t.u);
    if (!creator || creator.disabled || !hasPermission(creator, "share")) throw new HttpError(410, "链接已失效", "link_revoked");
    const url = await wopanClient(ctx.env).getDownloadUrl(t.fid);
    const name = displayName(t.n, "file");
    const cache = { crossOrigin: true, cacheSeconds: BED_PROXY_CACHE_S };
    if (ctx.url.searchParams.get("mode") === "proxy") return proxyFile(ctx.request, url, name, "inline", cache);
    if (ctx.url.searchParams.get("mode") === "download") return proxyFile(ctx.request, url, name, "attachment", cache);
    return redirect(url, BED_REDIRECT_CACHE_S);
  });

  // Old md5-signed links are intentionally no longer accepted.
  router.on("GET", "/api/bed", async () => {
    throw new HttpError(410, "旧版文件床链接已停用，请重新生成链接", "legacy_link");
  });

  // Zip packaging: returns upstream pack URL plus a short-lived worker download link.
  router.on("POST", "/api/pack", async (ctx) => {
    const a = await authed(ctx);
    requirePermission(a.user, "read");
    const body = await readJson(ctx.request);
    const items = await openCaps(a, body.items);
    const files = items.filter((i) => i.type === 1).map((i) => i.fid);
    const dirs = items.filter((i) => i.type === 0).map((i) => i.id);
    const name = displayName(str(body, "name", 255).replace(/\.zip$/i, ""), "wopan-download");
    const token = await signToken(await deriveKey(appSecret(ctx.env), "pack"), {
      u: a.user.id, f: files, d: dirs, n: name, exp: nowSeconds() + 600,
    } satisfies PackToken);
    const out: Record<string, unknown> = { download: `/api/pack/download?t=${encodeURIComponent(token)}` };
    if (hasPermission(a.user, "share")) out.url = await a.wopan.getPackUrl(files, dirs);
    auditUser(a, "pack", items.map((i) => i.id).join(","));
    return json(out);
  });

  router.on("GET", "/api/pack/download", async (ctx) => {
    const auth = await authenticate(ctx.env, ctx.request);
    requirePermission(auth.user, "read");
    const result = await verifyToken<PackToken>(await deriveKey(appSecret(ctx.env), "pack"), ctx.url.searchParams.get("t") || "");
    if (!result.ok || result.payload.u !== auth.user.id) throw new HttpError(403, "下载链接无效或已过期", "bad_link");
    const t = result.payload;
    const url = await wopanClient(ctx.env).getPackUrl(t.f, t.d);
    const res = await proxyFile(ctx.request, url, `${t.n}.zip`, "attachment");
    const headers = new Headers(res.headers);
    headers.set("Content-Type", "application/zip");
    return new Response(res.body, { status: res.status, headers });
  });

  // ---- uploads ---------------------------------------------------------------

  router.on("POST", "/api/upload/init", async (ctx) => {
    const a = await authed(ctx);
    requirePermission(a.user, "write");
    const body = await readJson(ctx.request);
    const dir = await openCap(a, body.dir, 0);
    const fileName = validName(body.fileName, "文件名");
    const fileSize = Number(body.fileSize);
    if (!Number.isSafeInteger(fileSize) || fileSize < 0) throw new HttpError(400, "文件大小无效", "bad_request");
    if (fileSize === 0) throw new HttpError(400, "不支持上传 0 字节文件", "empty_file");
    if (fileSize > maxUploadBytes(ctx.env)) throw new HttpError(413, "文件超过允许的最大大小", "payload_too_large");
    const contentType = (str(body, "contentType", 128) || "application/octet-stream").replace(/[^\w.+/-]/g, "");
    const ids = WopanClient.newUploadIds(fileSize);
    const session = await signToken(await deriveKey(appSecret(ctx.env), "upload"), {
      u: a.user.id, dir: dir.id, n: fileName, s: fileSize, ct: contentType,
      uid: ids.uniqueId, tp: ids.totalPart, bn: ids.batchNo, exp: nowSeconds() + 24 * 3600,
    } satisfies UploadToken);
    const relay = relayConfig(ctx.env);
    return json({ session, partSize: PART_SIZE, totalPart: ids.totalPart, ...(relay ? { relay: relay.url } : {}) });
  });

  router.on("POST", "/api/upload/part", async (ctx) => {
    const a = await authed(ctx);
    requirePermission(a.user, "write");
    const result = await verifyToken<UploadToken>(await deriveKey(appSecret(ctx.env), "upload"), ctx.request.headers.get("X-Upload-Session") || "");
    if (!result.ok) throw new HttpError(403, "上传会话无效或已过期", "bad_upload_session");
    const t = result.payload;
    if (t.u !== a.user.id) throw new HttpError(403, "上传会话不属于当前用户", "bad_upload_session");
    await authorizeItems(a, [{ id: t.dir, fid: t.dir, type: 0, parentId: "0" } satisfies ItemRef]);
    const partIndex = Number(ctx.url.searchParams.get("part"));
    if (!Number.isInteger(partIndex) || partIndex < 1 || partIndex > t.tp) throw new HttpError(400, "分片序号无效", "bad_request");
    const expected = partIndex < t.tp ? PART_SIZE : t.s - PART_SIZE * (t.tp - 1);
    // With an exact Content-Length the body is streamed to 沃盘 untouched (HTTP framing and
    // FixedLengthStream both enforce the length). Without one, buffer and check it here.
    const declared = ctx.request.headers.get("Content-Length");
    if (declared !== null && Number(declared) !== expected) throw new HttpError(400, `分片大小应为 ${expected} 字节`, "bad_part_size");
    const data = declared !== null && ctx.request.body ? ctx.request.body : await readExact(ctx.request, expected);
    await a.wopan.uploadPart({
      directoryId: t.dir, fileName: t.n, fileSize: t.s, uniqueId: t.uid, totalPart: t.tp, batchNo: t.bn,
      partIndex, data, size: expected, contentType: t.ct,
    });
    const done = partIndex === t.tp;
    if (done) auditUser(a, "upload", `${t.dir}/${t.n}`, true, `size=${t.s}`);
    return json({ ok: true, partIndex, done });
  });

  // Server-to-server: the upload relay exchanges a browser's signed upload session for the 沃盘
  // upload parameters (including the access token). Authenticated with RELAY_SECRET; the session
  // is re-checked against the user's current state and folder permissions on every call.
  router.on("POST", "/api/relay/prepare", async (ctx) => {
    const relay = relayConfig(ctx.env);
    if (!relay) throw new HttpError(404, "未启用上传中转", "not_found");
    const presented = (ctx.request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
    if (!presented || !timingSafeEqual(utf8(presented), utf8(relay.secret))) throw new HttpError(401, "中转凭证无效", "bad_relay_secret");
    const body = await readJson(ctx.request);
    const result = await verifyToken<UploadToken>(await deriveKey(appSecret(ctx.env), "upload"), typeof body.session === "string" ? body.session : "");
    if (!result.ok) throw new HttpError(403, "上传会话无效或已过期", "bad_upload_session");
    const t = result.payload;
    const user = await getUser(ctx.env, t.u);
    if (!user || user.disabled || user.mustChangePassword || !hasPermission(user, "write")) {
      throw new HttpError(403, "上传会话所属账号已无上传权限", "bad_upload_session");
    }
    const a = { ...ctx, user, acl: await getAcl(ctx.env), wopan: wopanClient(ctx.env) } as AuthedCtx;
    await authorizeItems(a, [{ id: t.dir, fid: t.dir, type: 0, parentId: "0" } satisfies ItemRef]);
    const prepared = await a.wopan.prepareUpload({
      directoryId: t.dir, fileName: t.n, fileSize: t.s, uniqueId: t.uid, totalPart: t.tp, batchNo: t.bn,
    });
    audit(ctx, { uid: user.id, username: user.username, action: "upload", target: `${t.dir}/${t.n}`, ok: true, detail: `size=${t.s} via=relay` });
    return json({
      ...prepared,
      fileName: t.n,
      contentType: t.ct,
      fileSize: t.s,
      totalPart: t.tp,
      partSize: PART_SIZE,
      user: user.id,
      // The relay must re-prepare after this (permission changes, token rotation).
      exp: Math.min(t.exp, nowSeconds() + 120),
    });
  });

  // Streaming upload for API clients: PUT body = file content. Memory use stays at one part.
  router.on("PUT", "/api/upload", async (ctx) => {
    const a = await authed(ctx);
    requirePermission(a.user, "write");
    const dir = await openCap(a, queryRef(ctx.url, 0), 0);
    const fileName = validName(ctx.url.searchParams.get("name"), "文件名");
    const fileSize = Number(ctx.request.headers.get("Content-Length"));
    if (!ctx.request.headers.get("Content-Length") || !Number.isSafeInteger(fileSize) || fileSize < 0) {
      throw new HttpError(411, "需要 Content-Length", "length_required");
    }
    if (fileSize === 0) throw new HttpError(400, "不支持上传 0 字节文件", "empty_file");
    if (fileSize > maxUploadBytes(ctx.env)) throw new HttpError(413, "文件超过允许的最大大小", "payload_too_large");
    const ids = WopanClient.newUploadIds(fileSize);
    const contentType = (ctx.request.headers.get("Content-Type") || "application/octet-stream").slice(0, 128);
    let partIndex = 0;
    for await (const chunk of chunks(ctx.request.body, fileSize)) {
      partIndex++;
      await a.wopan.uploadPart({
        directoryId: dir.id, fileName, fileSize, uniqueId: ids.uniqueId, totalPart: ids.totalPart, batchNo: ids.batchNo,
        partIndex, data: chunk, size: chunk.byteLength, contentType,
      });
    }
    if (partIndex !== ids.totalPart) throw new HttpError(400, "上传数据不完整", "bad_request");
    auditUser(a, "upload", `${dir.id}/${fileName}`, true, `size=${fileSize}`);
    return json({ ok: true, parts: partIndex });
  });
}

/** Reads exactly `expected` bytes from the body, rejecting short or long bodies. */
async function readExact(request: Request, expected: number): Promise<Uint8Array> {
  const declared = request.headers.get("Content-Length");
  if (declared !== null && Number(declared) !== expected) throw new HttpError(400, `分片大小应为 ${expected} 字节`, "bad_part_size");
  const buf = new Uint8Array(expected);
  let offset = 0;
  if (request.body) {
    const reader = request.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (offset + value.byteLength > expected) {
        await reader.cancel().catch(() => {});
        throw new HttpError(400, `分片大小应为 ${expected} 字节`, "bad_part_size");
      }
      buf.set(value, offset);
      offset += value.byteLength;
    }
  }
  if (offset !== expected) throw new HttpError(400, `分片大小应为 ${expected} 字节`, "bad_part_size");
  return buf;
}

/** Splits a body stream into PART_SIZE chunks (last one may be shorter). */
async function* chunks(body: ReadableStream<Uint8Array> | null, total: number): AsyncGenerator<Uint8Array> {
  if (total === 0) {
    yield new Uint8Array(0);
    return;
  }
  if (!body) throw new HttpError(400, "缺少请求体", "bad_request");
  const reader = body.getReader();
  let remaining = total;
  let buf = new Uint8Array(Math.min(PART_SIZE, remaining));
  let offset = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    let pos = 0;
    while (pos < value.byteLength) {
      if (remaining === 0) throw new HttpError(400, "请求体超过 Content-Length", "bad_request");
      const n = Math.min(buf.byteLength - offset, value.byteLength - pos);
      buf.set(value.subarray(pos, pos + n), offset);
      offset += n;
      pos += n;
      if (offset === buf.byteLength) {
        remaining -= buf.byteLength;
        yield buf;
        buf = new Uint8Array(Math.min(PART_SIZE, remaining));
        offset = 0;
      }
    }
  }
  if (remaining !== 0) throw new HttpError(400, "请求体短于 Content-Length", "bad_request");
}
