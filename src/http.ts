export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfter?: number;
  constructor(status: number, message: string, code = "error", retryAfter?: number) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

/** Headers applied to every API response. */
export const API_SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Cache-Control": "no-store",
};

export function json(data: unknown, status = 200, extra: HeadersInit = {}): Response {
  const headers = new Headers(extra);
  headers.set("Content-Type", "application/json; charset=utf-8");
  for (const [k, v] of Object.entries(API_SECURITY_HEADERS)) if (!headers.has(k)) headers.set(k, v);
  return new Response(JSON.stringify(data), { status, headers });
}

/** Full error text for server logs (name, message, stack); never sent to clients. */
export function describeError(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}${error.stack ? `\n${error.stack}` : ""}`;
  return String(error);
}

export function errorResponse(error: unknown): Response {
  if (error instanceof HttpError) {
    const headers: Record<string, string> = {};
    if (error.retryAfter) headers["Retry-After"] = String(Math.ceil(error.retryAfter));
    return json({ error: error.message, code: error.code }, error.status, headers);
  }
  // Never leak internal error details to the client.
  console.error("unhandled error", describeError(error));
  return json({ error: "服务器内部错误", code: "internal" }, 500);
}

const MAX_JSON_BYTES = 64 * 1024;

/** Reads a JSON object body with a hard size limit. */
export async function readJson(request: Request, maxBytes = MAX_JSON_BYTES): Promise<Record<string, unknown>> {
  const declared = Number(request.headers.get("Content-Length") || "0");
  if (declared > maxBytes) throw new HttpError(413, "请求体过大", "payload_too_large");
  const contentType = request.headers.get("Content-Type") || "";
  if (!contentType.toLowerCase().startsWith("application/json")) {
    throw new HttpError(415, "请求必须为 application/json", "unsupported_media_type");
  }
  if (!request.body) throw new HttpError(400, "缺少请求体", "bad_request");
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new HttpError(413, "请求体过大", "payload_too_large");
    }
    chunks.push(value);
  }
  const buf = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) { buf.set(c, offset); offset += c.byteLength; }
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(buf));
  } catch {
    throw new HttpError(400, "JSON 格式错误", "bad_json");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new HttpError(400, "JSON 必须是对象", "bad_json");
  return parsed as Record<string, unknown>;
}

export function parseCookies(header: string | null): Map<string, string> {
  const out = new Map<string, string>();
  if (!header) return out;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (name && !out.has(name)) out.set(name, value);
  }
  return out;
}

export function contentDisposition(type: "inline" | "attachment", filename: string): string {
  const cleaned = filename.replace(/[\u0000-\u001f\u007f"\\]/g, "_").slice(0, 255) || "download";
  const ascii = cleaned.replace(/[^\x20-\x7e]/g, "_");
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(cleaned)}`;
}

export function clientIp(request: Request): string {
  return (request.headers.get("CF-Connecting-IP") || "unknown").slice(0, 64);
}
