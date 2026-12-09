/**
 * WopanClient: high-level wopan operations on top of the protocol layer.
 * Stateless apart from small per-isolate caches; access tokens come from a TokenSource
 * so that concurrent requests across isolates share one refresh (see control/do.ts).
 */
import { HttpError, describeError } from "../http";
import { randomHex } from "../util/encoding";
import {
  APP_ID,
  CHANNEL_WOCLOUD,
  CLIENT_ID,
  PART_SIZE,
  WopanTokenExpired,
  callApiUser,
  callWoHome,
  commonHeaders,
  encryptWithKey,
  fileType,
  formatBatchNo,
  pickString,
  tokenKey,
  type JsonObject,
  type JsonValue,
} from "./protocol";

export interface TokenSource {
  /** Returns the current access token (may be cached). */
  get(): Promise<string>;
  /** Called with the token that was rejected; returns a fresh one. Implementations must single-flight. */
  refresh(stale: string): Promise<string>;
}

export interface WopanConfig {
  baseUrl: string;
  /** Explicit upload host; when undefined the host is discovered via GetZoneInfo. */
  zoneUrl?: string;
  defaultZoneUrl: string;
  spaceType: string;
  familyId: string;
}

export interface WopanItem {
  id: string;
  fid: string;
  name: string;
  type: number; // 0 = directory, 1 = file
  size: number;
  fileType: string;
  createTime: string;
}

export interface UploadPrepareInput {
  directoryId: string;
  fileName: string;
  fileSize: number;
  uniqueId: string;
  totalPart: number;
  batchNo: string;
}

export interface PreparedUpload {
  url: string;
  headers: Record<string, string>;
  /** Multipart fields in upstream order, without partSize / partIndex / file. */
  fields: [string, string][];
}

export interface UploadPartInput {
  directoryId: string;
  fileName: string;
  fileSize: number;
  uniqueId: string;
  totalPart: number;
  batchNo: string;
  partIndex: number;
  /**
   * Part bytes. A ReadableStream (the client's request body) is piped straight to 沃盘 without
   * entering JS, which keeps CPU time per part at a few ms; it can be sent only once, so the
   * client retries on failure. A Uint8Array is buffered and retried here.
   */
  data: Uint8Array | ReadableStream<Uint8Array>;
  /** Exact byte length of `data`. */
  size: number;
  contentType: string;
}

const UPLOAD_RETRY_TIMES = 2;
/** pan.wo.cn 分享页列子文件夹时写死的 clientId。 */
const SHARE_LIST_CLIENT_ID = "1001000001";
// Isolate-level caches hold only *resolved* values. A Promise created while serving one
// request is tied to that request's I/O context in Workers; awaiting it from another
// request (especially after the first was cancelled) throws or hangs. So every request
// does its own lookup on a miss and only the resulting string is shared.
const zoneCache = new Map<string, string>();
const familyCache = new Map<string, string>();
const MAX_CACHE_ENTRIES = 16;

function remember(cache: Map<string, string>, key: string, value: string): void {
  cache.set(key, value);
  if (cache.size > MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value as string);
}

export class WopanClient {
  constructor(private readonly config: WopanConfig, private readonly tokens: TokenSource) {}

  /**
   * Runs `fn` with an access token, refreshing once on expiry.
   * 沃盘的 9999 既表示令牌过期，繁忙时也会偶发返回：先用同一个令牌稍后重试一次，仍是 9999 才刷新。
   * 刷新失败（如 8005）不等于令牌失效：再用原令牌试一次，能用就照常返回，避免误报「请重新登录」。
   */
  private async withToken<T>(fn: (token: string) => Promise<T>): Promise<T> {
    const token = await this.tokens.get();
    const stillExpired = async (): Promise<{ value: T } | null> => {
      try {
        return { value: await fn(token) };
      } catch (error) {
        if (error instanceof WopanTokenExpired) return null;
        throw error;
      }
    };
    try {
      return await fn(token);
    } catch (error) {
      if (!(error instanceof WopanTokenExpired)) throw error;
      await new Promise((r) => setTimeout(r, 300));
      const second = await stillExpired();
      if (second) return second.value;
      let fresh: string;
      try {
        fresh = await this.tokens.refresh(token);
      } catch (refreshError) {
        const third = await stillExpired();
        if (third) return third.value;
        throw refreshError;
      }
      try {
        return await fn(fresh);
      } catch (retryError) {
        if (retryError instanceof WopanTokenExpired) throw new HttpError(502, "云盘令牌已失效，请管理员重新登录云盘", "wopan_token_invalid");
        throw retryError;
      }
    }
  }

  private woHome(key: string, param: JsonObject | ((token: string) => Promise<JsonObject>), bodyExtra?: JsonObject): Promise<JsonValue> {
    return this.withToken(async (accessToken) => {
      const p = typeof param === "function" ? await param(accessToken) : param;
      return callWoHome({ baseUrl: this.config.baseUrl, accessToken, key, param: p, bodyExtra });
    });
  }

  private async familyId(accessToken: string): Promise<string> {
    if (this.config.spaceType === "1") return this.config.familyId;
    const cacheKey = `${this.config.baseUrl}|${tokenKey(accessToken)}`;
    const cached = familyCache.get(cacheKey);
    if (cached !== undefined) return cached;
    const data = await callWoHome({ baseUrl: this.config.baseUrl, accessToken, key: "FamilyUserCurrentEncode", param: { clientId: CLIENT_ID } });
    const familyId = String(((data || {}) as JsonObject).defaultHomeId ?? "");
    remember(familyCache, cacheKey, familyId);
    return familyId;
  }

  async list(parentDirectoryId: string, pageNum: number, pageSize: number, sortRule = 0): Promise<WopanItem[]> {
    const param: JsonObject = { spaceType: this.config.spaceType, parentDirectoryId, pageNum, pageSize, sortRule, clientId: CLIENT_ID };
    if (this.config.spaceType === "1") param.familyId = this.config.familyId;
    const data = (await this.woHome("QueryAllFiles", param)) as JsonObject | null;
    const files = Array.isArray(data?.files) ? (data!.files as JsonObject[]) : [];
    return files.map(normalizeItem).filter((x): x is WopanItem => x !== null);
  }

  mkdir(parentDirectoryId: string, directoryName: string): Promise<JsonValue> {
    return this.woHome("CreateDirectory", async (t) => ({
      spaceType: this.config.spaceType,
      familyId: await this.familyId(t),
      parentDirectoryId,
      directoryName,
      clientId: CLIENT_ID,
    }));
  }

  rename(id: string, name: string, type: number): Promise<JsonValue> {
    return this.woHome("RenameFileOrDirectory", async (t) => ({
      spaceType: this.config.spaceType,
      type,
      fileType: type === 0 ? "0" : fileType(name),
      id,
      name,
      clientId: CLIENT_ID,
      familyId: await this.familyId(t),
    }));
  }

  delete(dirList: string[], fileList: string[]): Promise<JsonValue> {
    return this.woHome("DeleteFile", async (t) => ({
      spaceType: this.config.spaceType,
      vipLevel: "0",
      dirList,
      fileList,
      clientId: CLIENT_ID,
      familyId: await this.familyId(t),
    }));
  }

  move(targetDirId: string, dirList: string[], fileList: string[]): Promise<JsonValue> {
    return this.moveOrCopy("MoveFile", targetDirId, dirList, fileList);
  }

  copy(targetDirId: string, dirList: string[], fileList: string[]): Promise<JsonValue> {
    return this.moveOrCopy("CopyFile", targetDirId, dirList, fileList);
  }

  private moveOrCopy(key: string, targetDirId: string, dirList: string[], fileList: string[]): Promise<JsonValue> {
    return this.woHome(key, async (t) => {
      const familyId = await this.familyId(t);
      return {
        targetDirId,
        sourceType: this.config.spaceType,
        targetType: this.config.spaceType,
        dirList,
        fileList,
        secret: false,
        clientId: CLIENT_ID,
        fromFamilyId: familyId,
        familyId,
      };
    });
  }

  async share(fileIds: string[], folderIds: string[], days: number): Promise<{ url?: string; code?: string; raw: JsonValue }> {
    const permanent = days <= 0;
    let data: JsonValue;
    try {
      data = await this.woHome("ShareFile", async (t) => ({
        fileIds: fileIds.join(","),
        fileFolderIds: folderIds.join(","),
        days: permanent ? 36500 : days,
        shareType: permanent ? "1" : "0",
        clientId: CLIENT_ID,
        familyId: await this.familyId(t),
      }));
    } catch (error) {
      // 分享文件夹时上游会回 1033「文件或文件信息不符合条件」；官方网页端只发这几个字段，按它的格式再试一次。
      if (!(error instanceof HttpError) || !/\b1033\b/.test(error.message)) throw error;
      data = await this.woHome("ShareFile", {
        fileIds: fileIds.join(","),
        fileFolderIds: folderIds.join(","),
        days: permanent ? 36500 : days,
        autoFill: "2",
        clientId: CLIENT_ID,
      });
    }
    return {
      url: pickString(data, ["shareUrl", "url", "shareLink", "link"]),
      code: pickString(data, ["shareCode", "code", "extractCode", "password"]),
      raw: data,
    };
  }

  shareDetail(shareId: string, shareCode: string): Promise<JsonValue> {
    return this.woHome("ShareFileDetail", { shareId, shareCode }, { secret: true, secretType: "clientSecret", clientId: CLIENT_ID });
  }

  /** Lists one folder inside someone's share (same call the pan.wo.cn share page makes). */
  queryShareFiles(shareId: string, directoryId: string): Promise<JsonValue> {
    return this.woHome("QueryShareFiles", { clientId: SHARE_LIST_CLIENT_ID, directoryId, id: shareId }, { secret: true, clientId: CLIENT_ID });
  }

  async getDownloadUrls(fids: string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    if (!fids.length) return out;
    const data = (await this.woHome("GetDownloadUrlV2", { type: "1", fidList: fids, clientId: CLIENT_ID })) as JsonObject | null;
    const list = Array.isArray(data?.list) ? (data!.list as JsonObject[]) : [];
    for (const it of list) {
      if (typeof it.fid === "string" && typeof it.downloadUrl === "string") out.set(it.fid, it.downloadUrl);
    }
    return out;
  }

  async getDownloadUrl(fid: string): Promise<string> {
    const url = (await this.getDownloadUrls([fid])).get(fid);
    if (!url) throw new HttpError(404, "文件不存在或无法获取下载地址", "not_found");
    return url;
  }

  async accountInfo(): Promise<{ phone: string; usage: JsonObject }> {
    return this.withToken(async (accessToken) => {
      const user = await callApiUser(this.config.baseUrl, "AppQueryUser", { accessToken });
      const phone = pickString(user, ["userId"]) || "";
      const usage = (await callWoHome({
        baseUrl: this.config.baseUrl,
        accessToken,
        key: "QueryCloudUsageInfo",
        param: { phoneNum: phone, clientId: CLIENT_ID },
      })) as JsonObject;
      return { phone, usage: usage || {} };
    });
  }

  private async uploadBaseUrl(accessToken: string): Promise<string> {
    if (this.config.zoneUrl) return this.config.zoneUrl;
    const cached = zoneCache.get(this.config.baseUrl);
    if (cached) return cached;
    try {
      const data = await callWoHome({ baseUrl: this.config.baseUrl, accessToken, key: "GetZoneInfo", param: { appId: APP_ID }, bodyExtra: { key: true } });
      const url = pickString(data, ["url"])?.replace(/\/+$/, "");
      if (url) {
        remember(zoneCache, this.config.baseUrl, url);
        return url;
      }
      console.error("GetZoneInfo returned no url; using default zone");
    } catch (error) {
      console.error("GetZoneInfo failed; using default zone", describeError(error));
    }
    // Do not cache the fallback so a transient failure is retried by the next upload.
    return this.config.defaultZoneUrl;
  }

  static newUploadIds(fileSize: number): { uniqueId: string; totalPart: number; batchNo: string } {
    return {
      uniqueId: `${Date.now()}_${randomHex(6)}`,
      totalPart: Math.max(1, Math.ceil(fileSize / PART_SIZE)),
      batchNo: formatBatchNo(new Date()),
    };
  }

  /** Uploads a single part to upload2C. Returns the upstream JSON of that part. */
  /**
   * Everything 沃盘 needs for the parts of one upload except the bytes: the upload2C URL and the
   * multipart fields (incl. the access token, so this must never reach a browser).
   */
  async prepareUpload(input: UploadPrepareInput): Promise<PreparedUpload> {
    try {
      const accessToken = await this.tokens.get();
      const fileInfo: JsonObject = {
        spaceType: this.config.spaceType,
        directoryId: input.directoryId,
        batchNo: input.batchNo,
        fileName: input.fileName,
        fileSize: input.fileSize,
        fileType: fileType(input.fileName),
      };
      if (this.config.spaceType === "1") fileInfo.familyId = this.config.familyId;
      const url = `${await this.uploadBaseUrl(accessToken)}/openapi/client/upload2C`;
      const encryptedInfo = await encryptWithKey(tokenKey(accessToken), fileInfo);
      return {
        url,
        headers: commonHeaders(),
        fields: [
          ["uniqueId", input.uniqueId],
          ["accessToken", accessToken],
          ["fileName", input.fileName],
          ["psToken", "undefined"],
          ["fileSize", String(input.fileSize)],
          ["totalPart", String(input.totalPart)],
          ["channel", CHANNEL_WOCLOUD],
          ["directoryId", input.directoryId],
          ["fileInfo", encryptedInfo],
        ],
      };
    } catch (error) {
      if (error instanceof HttpError) throw error;
      console.error("upload prepare failed", describeError(error));
      throw new HttpError(502, "上传准备失败，请重试", "upload_prepare");
    }
  }

  async uploadPart(input: UploadPartInput): Promise<JsonObject> {
    const prepared = await this.prepareUpload(input);
    const url = prepared.url;
    const multipart = buildMultipart(
      [...prepared.fields, ["partSize", String(input.size)], ["partIndex", String(input.partIndex)]],
      { field: "file", fileName: input.fileName, contentType: input.contentType || "application/octet-stream" },
    );
    const headers = { ...commonHeaders(), "Content-Type": `multipart/form-data; boundary=${multipart.boundary}` };
    const total = multipart.head.byteLength + input.size + multipart.tail.byteLength;

    if (input.data instanceof ReadableStream) {
      const { readable, writable } = new FixedLengthStream(total);
      const source = input.data;
      const pump = (async () => {
        const w = writable.getWriter();
        await w.write(multipart.head);
        w.releaseLock();
        await source.pipeTo(writable, { preventClose: true });
        const w2 = writable.getWriter();
        await w2.write(multipart.tail);
        await w2.close();
      })();
      pump.catch(() => {}); // surfaced through fetch / the await below
      try {
        const res = await fetch(url, { method: "POST", headers, body: readable });
        await pump;
        return await this.readPartResponse(res, input.partIndex);
      } catch (error) {
        if (error instanceof HttpError) throw error;
        console.error("upload part stream failed", input.partIndex, describeError(error));
        throw new HttpError(502, `分片 ${input.partIndex} 上传失败，请重试`, "upstream");
      }
    }

    const body = new Uint8Array(total);
    body.set(multipart.head, 0);
    body.set(input.data, multipart.head.byteLength);
    body.set(multipart.tail, multipart.head.byteLength + input.size);
    let lastError: unknown;
    for (let attempt = 0; attempt <= UPLOAD_RETRY_TIMES; attempt++) {
      try {
        const res = await fetch(url, { method: "POST", headers, body });
        return await this.readPartResponse(res, input.partIndex);
      } catch (error) {
        lastError = error;
        if (error instanceof HttpError && error.code === "upstream_rejected") throw error;
        if (attempt < UPLOAD_RETRY_TIMES) await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
      }
    }
    throw lastError instanceof HttpError ? lastError : new HttpError(502, `分片 ${input.partIndex} 上传失败`, "upstream");
  }

  private async readPartResponse(res: Response, partIndex: number): Promise<JsonObject> {
    const text = await res.text();
    if (!res.ok) throw new HttpError(502, `分片 ${partIndex} 上传失败（上游 HTTP ${res.status}）`, "upstream");
    let parsed: JsonObject;
    try {
      parsed = JSON.parse(text) as JsonObject;
    } catch {
      throw new HttpError(502, `分片 ${partIndex} 上传失败（上游响应格式错误）`, "upstream");
    }
    const code = pickString(parsed, ["code"]);
    if (code !== "0000") {
      console.error("upload part rejected", partIndex, text.slice(0, 500));
      throw new HttpError(502, `分片 ${partIndex} 上传被拒绝：${code ?? "未知错误"}`, "upstream_rejected");
    }
    return parsed;
  }
}

/** Escapes a multipart header parameter the way browsers' FormData does (HTML spec). */
function headerParam(value: string): string {
  return value.replace(/\r/g, "%0D").replace(/\n/g, "%0A").replace(/"/g, "%22");
}

/** multipart/form-data framing around a single file field that is sent separately. */
function buildMultipart(fields: [string, string][], file: { field: string; fileName: string; contentType: string }): { boundary: string; head: Uint8Array; tail: Uint8Array } {
  const boundary = `----WopanWorker${randomHex(16)}`;
  let head = "";
  for (const [name, value] of fields) {
    head += `--${boundary}\r\nContent-Disposition: form-data; name="${headerParam(name)}"\r\n\r\n${value}\r\n`;
  }
  const ct = file.contentType.replace(/[\r\n]/g, "");
  head += `--${boundary}\r\nContent-Disposition: form-data; name="${headerParam(file.field)}"; filename="${headerParam(file.fileName)}"\r\nContent-Type: ${ct}\r\n\r\n`;
  const enc = new TextEncoder();
  return { boundary, head: enc.encode(head), tail: enc.encode(`\r\n--${boundary}--\r\n`) };
}

function normalizeItem(raw: JsonObject): WopanItem | null {
  const id = raw.id ?? raw.fid;
  if (id === undefined || id === null || id === "") return null;
  const type = Number(raw.type) === 0 ? 0 : 1;
  const time = raw.createTime ?? raw.updateTime ?? raw.uploadTime ?? raw.modifyTime ?? "";
  // Keep "" as "". `fid ?? id` must not run for an empty string: the cap is signed over that
  // exact value, and directories from 沃盘 commonly have no file id.
  const fid = raw.fid === undefined || raw.fid === null ? String(id) : String(raw.fid);
  return {
    id: String(id),
    fid,
    name: typeof raw.name === "string" ? raw.name : String(id),
    type,
    size: Number(raw.size ?? 0) || 0,
    fileType: String(raw.fileType ?? ""),
    createTime: String(time),
  };
}
