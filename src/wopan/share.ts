import { HttpError } from "../http";
import type { WopanClient } from "./client";
import { commonHeaders, type JsonObject, type JsonValue } from "./protocol";

/** Only this host is ever fetched when resolving short links (SSRF guard). */
const SHORT_LINK_HOST = "pan.wo.cn";
const SHARE_ID_RE = /^[0-9a-zA-Z]{8,64}$/;
const SHARE_CODE_RE = /^[0-9a-zA-Z]{2,16}$/;

interface ShareFileEntry {
  fid?: string;
  id?: string;
  name?: string;
  fileName?: string;
  type?: string | number;
  fileType?: string | number;
}

function collectShareFiles(data: JsonValue): ShareFileEntry[] {
  const out: ShareFileEntry[] = [];
  const seen = new Set<unknown>();
  const visit = (v: JsonValue, depth: number): void => {
    if (!v || typeof v !== "object" || depth > 6 || seen.has(v)) return;
    seen.add(v);
    if (Array.isArray(v)) {
      for (const item of v) visit(item, depth + 1);
      return;
    }
    const obj = v as JsonObject;
    if (typeof obj.fid === "string" || typeof obj.id === "string") out.push(obj as ShareFileEntry);
    for (const key of ["files", "list", "fileList", "data", "fileVOList", "content", "records", "items"]) {
      if (key in obj) visit(obj[key], depth + 1);
    }
  };
  visit(data, 0);
  return out;
}

function extractParams(target: string): { shareId: string; shareCode: string } {
  let shareId = "";
  let shareCode = "";
  try {
    const u = new URL(target);
    shareId = u.searchParams.get("shareId") || "";
    shareCode = u.searchParams.get("shareCode") || "";
  } catch {
    shareId = target.match(/shareId=([0-9a-zA-Z]{8,64})/)?.[1] || "";
    shareCode = target.match(/shareCode=([0-9a-zA-Z]{2,16})/)?.[1] || "";
  }
  return { shareId: SHARE_ID_RE.test(shareId) ? shareId : "", shareCode: SHARE_CODE_RE.test(shareCode) ? shareCode : "" };
}

/** Returns the short link URL only if it is https://pan.wo.cn/s/<code>. */
export function safeShortLink(target: string): URL | null {
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.hostname !== SHORT_LINK_HOST || u.port !== "" || u.username || u.password) return null;
  if (!/^\/s\/[0-9a-zA-Z_-]{1,64}\/?$/.test(u.pathname)) return null;
  return new URL(`https://${SHORT_LINK_HOST}${u.pathname}`);
}

export async function parseShareLink(raw: string, codeOverride = ""): Promise<{ shareId: string; shareCode: string }> {
  const input = raw.trim().slice(0, 2048);
  if (!input) throw new HttpError(400, "请粘贴沃盘分享链接", "bad_request");

  let shareCode = SHARE_CODE_RE.test(codeOverride) ? codeOverride : "";
  let urlPart = input;
  const codeMatch = input.match(/(?:提取码|提取碼|password|pwd|code)\s*[:：]?\s*([0-9a-zA-Z]{2,16})/);
  if (codeMatch) {
    shareCode ||= codeMatch[1];
    urlPart = input.slice(0, codeMatch.index).trim() || input;
  }
  const target = urlPart.match(/https?:\/\/[^\s]+/)?.[0] || urlPart;

  const direct = extractParams(target);
  if (direct.shareId) return { shareId: direct.shareId, shareCode: shareCode || direct.shareCode };

  const shortLink = safeShortLink(target);
  if (!shortLink) throw new HttpError(400, "只支持 https://pan.wo.cn/s/... 形式的沃盘分享链接", "bad_share_link");

  let location = "";
  try {
    const res = await fetch(shortLink.toString(), { method: "GET", redirect: "manual", headers: commonHeaders() });
    location = res.headers.get("location") || "";
  } catch {
    throw new HttpError(502, "短链解析失败，无法访问分享链接", "upstream");
  }
  const resolved = extractParams(location);
  if (!resolved.shareId) throw new HttpError(400, "短链未能解析出 shareId，可能已失效或被取消", "bad_share_link");
  return { shareId: resolved.shareId, shareCode: shareCode || resolved.shareCode };
}

export interface ShareEntry {
  name: string;
  type: 0 | 1;
  size: number;
  /** File id used for download links (files only). */
  fid: string;
  /** Folder id used to list its contents (folders only). */
  id: string;
}

const str = (v: unknown): string => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");

function toEntries(list: ShareFileEntry[]): ShareEntry[] {
  const out: ShareEntry[] = [];
  for (const it of list as (ShareFileEntry & Record<string, unknown>)[]) {
    const isDir = String(it.type ?? it.fileType ?? "1") === "0";
    const name = str(it.name) || str(it.fileName) || str(it.directoryName);
    const size = Number(it.size ?? it.fileSize ?? 0) || 0;
    if (isDir) {
      const id = str(it.id) || str(it.fid);
      if (id) out.push({ name: name || "文件夹", type: 0, size: 0, fid: "", id });
    } else {
      const fid = str(it.fid) || str(it.id);
      if (fid) out.push({ name: name || "file", type: 1, size, fid, id: str(it.id) });
    }
  }
  return out;
}

/** Top-level entries of a share. */
export async function shareTop(client: WopanClient, shareId: string, shareCode: string): Promise<ShareEntry[]> {
  return toEntries(collectShareFiles(await client.shareDetail(shareId, shareCode)));
}

/** Contents of one folder inside a share. */
export async function shareDir(client: WopanClient, shareId: string, dirId: string): Promise<ShareEntry[]> {
  const data = await client.queryShareFiles(shareId, dirId);
  const files = data && typeof data === "object" && !Array.isArray(data) ? (data as JsonObject).files : data;
  return toEntries(Array.isArray(files) ? (files as ShareFileEntry[]) : collectShareFiles(data));
}
