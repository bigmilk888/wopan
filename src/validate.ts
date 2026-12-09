import { HttpError } from "./http";

// Control chars, path separators and characters most file systems reject.
const BAD_NAME_CHARS = /[\u0000-\u001f\u007f/\\:*?"<>|]/;

export function validName(raw: unknown, what = "名称"): string {
  if (typeof raw !== "string") throw new HttpError(400, `${what}不能为空`, "bad_request");
  const name = raw.trim();
  if (!name) throw new HttpError(400, `${what}不能为空`, "bad_request");
  if (name.length > 255) throw new HttpError(400, `${what}过长（最多 255 个字符）`, "bad_request");
  if (BAD_NAME_CHARS.test(name)) throw new HttpError(400, `${what}不能包含 / \\ : * ? " < > | 或控制字符`, "bad_request");
  if (name === "." || name === "..") throw new HttpError(400, `${what}无效`, "bad_request");
  return name;
}

export function intQuery(url: URL, key: string, fallback: number, min: number, max: number): number {
  const raw = url.searchParams.get(key);
  if (raw === null || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw new HttpError(400, `参数 ${key} 无效`, "bad_request");
  return n;
}

export function str(body: Record<string, unknown>, key: string, max = 1024): string {
  const v = body[key];
  if (typeof v !== "string") return "";
  if (v.length > max) throw new HttpError(400, `参数 ${key} 过长`, "bad_request");
  return v;
}

/** Query-string item reference used by GET endpoints (browser links can't send JSON). */
export function queryRef(url: URL, type: 0 | 1): { id: string; fid: string; type: 0 | 1; parent: string; cap: string } {
  const id = url.searchParams.get("id") || "";
  // Keep a present-but-empty fid. 沃盘 directories often return fid: "".
  // `|| id` would replace that with the directory id and break the cap, which was signed over "".
  const fidParam = url.searchParams.get("fid");
  return {
    id,
    fid: fidParam === null ? id : fidParam,
    type,
    parent: url.searchParams.get("parent") || "",
    cap: url.searchParams.get("cap") || "",
  };
}

export function displayName(raw: string | null, fallback: string): string {
  const name = (raw || "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 255);
  return name || fallback;
}
