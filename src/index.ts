export interface Env {
  APP_TOKEN: string;
  SIGN_PARAM?: string;
  WOPAN_ACCESS_TOKEN?: string;
  WOPAN_REFRESH_TOKEN?: string;
  WOPAN_BASE_URL?: string;
  WOPAN_ZONE_URL?: string;
  WOPAN_SPACE_TYPE?: string;
  WOPAN_FAMILY_ID?: string;
  TOKEN_KV?: KVNamespace;
  ASSETS: Fetcher;
}

const KV_TOKENS_KEY = "wopan_auth_tokens";
const KV_ADMIN_FOLDERS_KEY = "wopan_admin_folders";

async function loadAdminFolders(env: Env): Promise<Set<string>> {
  if (!env.TOKEN_KV) return new Set();
  try {
    const raw = await env.TOKEN_KV.get(KV_ADMIN_FOLDERS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as string[];
      return new Set(parsed);
    }
  } catch {}
  return new Set();
}

async function saveAdminFolders(env: Env, folders: Set<string>): Promise<void> {
  if (!env.TOKEN_KV) return;
  try {
    await env.TOKEN_KV.put(KV_ADMIN_FOLDERS_KEY, JSON.stringify([...folders]));
  } catch {}
}

async function loadWopanTokens(env: Env): Promise<{ accessToken: string; refreshToken?: string }> {
  const fromEnv: { accessToken: string; refreshToken?: string } = {
    accessToken: env.WOPAN_ACCESS_TOKEN || "",
    refreshToken: env.WOPAN_REFRESH_TOKEN,
  };
  if (env.TOKEN_KV) {
    try {
      const raw = await env.TOKEN_KV.get(KV_TOKENS_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as JsonObject;
        const accessToken = typeof parsed.accessToken === "string" ? parsed.accessToken : "";
        const refreshToken = typeof parsed.refreshToken === "string" ? parsed.refreshToken : undefined;
        if (accessToken) return { accessToken, refreshToken };
      }
    } catch {
      // fall back to env values
    }
  }
  return fromEnv;
}

async function saveWopanTokens(env: Env, accessToken: string, refreshToken?: string): Promise<void> {
  if (!env.TOKEN_KV || !accessToken) return;
  try {
    await env.TOKEN_KV.put(KV_TOKENS_KEY, JSON.stringify({ accessToken, refreshToken: refreshToken ?? "" }));
  } catch {
    // best-effort persistence
  }
}

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
type JsonObject = { [key: string]: JsonValue };

const CHANNEL_WOHOME = "wohome";
const CHANNEL_WOCLOUD = "wocloud";
const CHANNEL_API_USER = "api-user";
const CLIENT_ID = "1001000021";
const CLIENT_SECRET = "XFmi9GS2hzk98jGX";
// H5 web login (phone + SMS) uses a separate client id/secret pair.
const LOGIN_CLIENT_ID = "1001000035";
const LOGIN_CLIENT_SECRET = "iELf0UL07o6I8eRK";
const APP_ID = "10000001";
const BASE_URL = "https://panservice.mail.wo.cn";
const ZONE_URL = "https://tjupload.pan.wo.cn";
const IV = "wNSOYIB1k1DjY5lA";
const PART_SIZE = 8 * 1024 * 1024;
const UPLOAD_RETRY_TIMES = 2;

class HttpError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
  }
}

class WopanClient {
  private readonly baseUrl: string;
  private readonly configuredZoneUrl?: string;
  private discoveredZoneUrl?: string;
  private accessToken: string;
  private refreshToken?: string;
  private readonly spaceType: string;
  private readonly familyId: string;
  private defaultFamilyId?: string;

  private constructor(private readonly env: Env, accessToken: string, refreshToken?: string) {
    this.baseUrl = (env.WOPAN_BASE_URL || BASE_URL).replace(/\/+$/, "");
    const zoneOverride = env.WOPAN_ZONE_URL?.replace(/\/+$/, "");
    this.configuredZoneUrl = zoneOverride && zoneOverride !== ZONE_URL ? zoneOverride : undefined;
    this.accessToken = accessToken;
    this.refreshToken = refreshToken;
    this.spaceType = env.WOPAN_SPACE_TYPE || "0";
    this.familyId = env.WOPAN_FAMILY_ID || "";
    if (!this.accessToken || this.accessToken.length < 16) {
      throw new HttpError(500, "WOPAN_ACCESS_TOKEN must be at least 16 characters");
    }
  }

  static async create(env: Env): Promise<WopanClient> {
    const { accessToken, refreshToken } = await loadWopanTokens(env);
    if (env.TOKEN_KV && accessToken) {
      try {
        const existing = await env.TOKEN_KV.get(KV_TOKENS_KEY);
        if (!existing) await saveWopanTokens(env, accessToken, refreshToken);
      } catch {
        // seeding is best-effort
      }
    }
    return new WopanClient(env, accessToken, refreshToken);
  }

  async list(parentDirectoryId: string, pageNum = 0, pageSize = 50, sortRule = 0): Promise<JsonValue> {
    const param: JsonObject = {
      spaceType: this.spaceType,
      parentDirectoryId,
      pageNum,
      pageSize,
      sortRule,
      clientId: CLIENT_ID,
    };
    if (this.spaceType === "1") param.familyId = this.familyId;
    return this.requestWoHome("QueryAllFiles", param);
  }

  async mkdir(parentDirectoryId: string, directoryName: string): Promise<JsonValue> {
    const param: JsonObject = {
      spaceType: this.spaceType,
      familyId: await this.resolveFamilyId(),
      parentDirectoryId,
      directoryName,
      clientId: CLIENT_ID,
    };
    return this.requestWoHome("CreateDirectory", param);
  }

  async renameFileOrDirectory(id: string, name: string, type: number): Promise<JsonValue> {
    const fileTypeVal = type === 0 ? "0" : fileType(name);
    const param: JsonObject = {
      spaceType: this.spaceType,
      type,
      fileType: fileTypeVal,
      id,
      name,
      clientId: CLIENT_ID,
      familyId: await this.resolveFamilyId(),
    };
    return this.requestWoHome("RenameFileOrDirectory", param);
  }

  async deleteFile(dirList: string[], fileList: string[]): Promise<JsonValue> {
    const param: JsonObject = {
      spaceType: this.spaceType,
      vipLevel: "0",
      dirList,
      fileList,
      clientId: CLIENT_ID,
      familyId: await this.resolveFamilyId(),
    };
    return this.requestWoHome("DeleteFile", param);
  }

  async moveFile(targetDirId: string, dirList: string[], fileList: string[]): Promise<JsonValue> {
    return this.moveOrCopy("MoveFile", targetDirId, dirList, fileList);
  }

  async copyFile(targetDirId: string, dirList: string[], fileList: string[]): Promise<JsonValue> {
    return this.moveOrCopy("CopyFile", targetDirId, dirList, fileList);
  }

  private async moveOrCopy(key: string, targetDirId: string, dirList: string[], fileList: string[]): Promise<JsonValue> {
    const familyId = await this.resolveFamilyId();
    const param: JsonObject = {
      targetDirId,
      sourceType: this.spaceType,
      targetType: this.spaceType,
      dirList,
      fileList,
      secret: false,
      clientId: CLIENT_ID,
      fromFamilyId: familyId,
      familyId,
    };
    return this.requestWoHome(key, param);
  }

  async shareFile(fileIds: string[], fileFolderIds: string[], days: number): Promise<JsonValue> {
    const permanent = days <= 0;
    const param: JsonObject = {
      fileIds: fileIds.length ? fileIds.join(",") : "",
      fileFolderIds: fileFolderIds.length ? fileFolderIds.join(",") : "",
      days: permanent ? 36500 : days,
      shareType: permanent ? "1" : "0",
      clientId: CLIENT_ID,
      familyId: await this.resolveFamilyId(),
    };
    return this.requestWoHome("ShareFile", param);
  }

  async shareFileDetail(shareId: string, shareCode: string): Promise<JsonObject> {
    return (await this.requestWoHomeWithBody(
      "ShareFileDetail",
      { shareId, shareCode },
      { secret: true, secretType: "clientSecret", clientId: CLIENT_ID },
    )) as JsonObject;
  }

  async resolveShareDownloadUrl(shareId: string, shareCode: string): Promise<{ url: string; name?: string; packed?: boolean }> {
    const detail = await this.shareFileDetail(shareId, shareCode);
    const list = collectShareFiles(detail);
    const isDir = (it: ShareFileEntry): boolean => String(it.type ?? it.fileType ?? "1") === "0";
    const entryName = (it: ShareFileEntry): string | undefined =>
      typeof it.name === "string" ? it.name : (typeof it.fileName === "string" ? it.fileName : undefined);

    const files = list.filter((it) => !isDir(it) && (it.fid || it.id));
    const dirs = list.filter((it) => isDir(it) && (it.fid || it.id));

    if (files.length === 1 && dirs.length === 0) {
      const file = files[0];
      const fid = String(file.fid || file.id);
      const urls = await this.getDownloadUrls([fid]);
      const url = urls.find((u) => u.fid === fid)?.url || urls[0]?.url;
      if (!url) throw new HttpError(502, "downloadUrl not found for shared file");
      return { url, name: entryName(file), packed: false };
    }

    if (files.length + dirs.length === 0) throw new HttpError(502, "no downloadable file found in share");

    const fileFids = files.map((it) => String(it.fid || it.id));
    const dirIds = dirs.map((it) => String(it.fid || it.id));
    const url = await this.getPackDownloadUrl(fileFids, dirIds);
    const first = files[0] || dirs[0];
    const baseName = entryName(first);
    const name = baseName ? `${baseName} 等 ${files.length + dirs.length} 项.zip` : `分享打包_${shareId}.zip`;
    return { url, name, packed: true };
  }

  async appQueryUser(): Promise<JsonValue> {
    return this.requestApiUser("AppQueryUser", { accessToken: this.accessToken });
  }

  async queryCloudUsageInfo(phone: string): Promise<JsonValue> {
    return this.requestWoHome("QueryCloudUsageInfo", { phoneNum: phone, clientId: CLIENT_ID });
  }

  async getDownloadUrl(fid: string): Promise<string> {
    const urls = await this.getDownloadUrls([fid]);
    const found = urls.find((u) => u.fid === fid)?.url || urls[0]?.url;
    if (!found) throw new HttpError(502, "downloadUrl not found in wopan response");
    return found;
  }

  async getPackDownloadUrl(fileFids: string[], dirIds: string[]): Promise<string> {
    if (!fileFids.length && !dirIds.length) throw new HttpError(400, "no items to pack");
    const param: JsonObject = {
      spaceType: this.spaceType,
      fidList: fileFids,
      dirList: dirIds,
      clientId: CLIENT_ID,
    };
    if (this.spaceType === "1") param.familyId = this.familyId;
    const data = (await this.requestWoHome("GetDownloadUrlV3", param)) as JsonObject;
    const url = pickString(data, ["downloadUrl"]);
    if (!url) throw new HttpError(502, "packdown url not found in wopan response");
    return url;
  }

  async getDownloadUrls(fids: string[]): Promise<{ fid: string; url: string }[]> {
    if (!fids.length) return [];
    const data = (await this.requestWoHome("GetDownloadUrlV2", {
      type: "1",
      fidList: fids,
      clientId: CLIENT_ID,
    })) as JsonObject;
    const list = (data.list as JsonObject[] | undefined) || [];
    return list
      .filter((it) => typeof it.fid === "string" && typeof it.downloadUrl === "string")
      .map((it) => ({ fid: it.fid as string, url: it.downloadUrl as string }));
  }

  async upload(directoryId: string, fileName: string, body: ReadableStream<Uint8Array> | null, contentType: string, sizeHeader: string | null): Promise<JsonValue> {
    if (!body) throw new HttpError(400, "missing request body");
    const bytes = new Uint8Array(await new Response(body).arrayBuffer());
    const fileSize = sizeHeader ? Number(sizeHeader) : bytes.byteLength;
    if (!Number.isFinite(fileSize) || fileSize !== bytes.byteLength) {
      throw new HttpError(400, "invalid Content-Length");
    }

    const fileInfo: JsonObject = {
      spaceType: this.spaceType,
      directoryId,
      batchNo: formatBatchNo(new Date()),
      fileName,
      fileSize,
      fileType: fileType(fileName),
    };
    if (this.spaceType === "1") fileInfo.familyId = this.familyId;

    const fileInfoEncrypted = await encryptParam(this.accessToken, fileInfo);
    const totalPart = Math.max(1, Math.ceil(fileSize / PART_SIZE));
    const uniqueId = `${Date.now()}_${randomChars(6)}`;
    const url = `${await this.getUploadBaseUrl()}/openapi/client/upload2C`;
    let last: JsonValue = null;

    for (let partIndex = 1; partIndex <= totalPart; partIndex++) {
      const start = (partIndex - 1) * PART_SIZE;
      const end = Math.min(start + PART_SIZE, bytes.byteLength);
      const part = bytes.slice(start, end);
      const form = new FormData();
      form.set("uniqueId", uniqueId);
      form.set("accessToken", this.accessToken);
      form.set("fileName", fileName);
      form.set("psToken", "undefined");
      form.set("fileSize", String(fileSize));
      form.set("totalPart", String(totalPart));
      form.set("channel", CHANNEL_WOCLOUD);
      form.set("directoryId", directoryId);
      form.set("fileInfo", fileInfoEncrypted);
      form.set("partSize", String(part.byteLength));
      form.set("partIndex", String(partIndex));
      form.set("file", new Blob([part], { type: contentType || "application/octet-stream" }), fileName);

      last = await this.uploadPart(url, form, partIndex);
      const code = pickString(last, ["code"]);
      if (code !== "0000") throw new HttpError(502, `upload part ${partIndex} failed: ${JSON.stringify(last)}`);
    }

    return last;
  }

  async createUploadSession(directoryId: string, fileName: string, fileSize: number): Promise<JsonValue> {
    if (!Number.isSafeInteger(fileSize) || fileSize < 0) throw new HttpError(400, "invalid fileSize");

    const fileInfo: JsonObject = {
      spaceType: this.spaceType,
      directoryId,
      batchNo: formatBatchNo(new Date()),
      fileName,
      fileSize,
      fileType: fileType(fileName),
    };
    if (this.spaceType === "1") fileInfo.familyId = this.familyId;

    const totalPart = Math.max(1, Math.ceil(fileSize / PART_SIZE));
    return {
      uploadUrl: "/api/upload/part",
      partSize: PART_SIZE,
      totalPart,
      fields: {
        uniqueId: `${Date.now()}_${randomChars(6)}`,
        fileName,
        psToken: "undefined",
        fileSize: String(fileSize),
        totalPart: String(totalPart),
        channel: CHANNEL_WOCLOUD,
        directoryId,
        fileInfo: await encryptParam(this.accessToken, fileInfo),
      },
    };
  }
  async uploadBrowserPart(form: FormData): Promise<JsonValue> {
    const fileName = requiredFormString(form, "fileName");
    const partIndex = Number(requiredFormString(form, "partIndex"));
    if (!Number.isInteger(partIndex) || partIndex < 1) throw new HttpError(400, "invalid partIndex");

    const file = form.get("file");
    if (file === null || typeof file === "string") throw new HttpError(400, "missing file part");

    const upstream = new FormData();
    for (const key of ["uniqueId", "fileName", "psToken", "fileSize", "totalPart", "channel", "directoryId", "fileInfo", "partSize", "partIndex"]) {
      upstream.set(key, requiredFormString(form, key));
    }
    upstream.set("accessToken", this.accessToken);
    upstream.set("file", file, fileName);

    const result = await this.uploadPart(`${await this.getUploadBaseUrl()}/openapi/client/upload2C`, upstream, partIndex);
    const code = pickString(result, ["code"]);
    if (code !== "0000") throw new HttpError(502, `upload part ${partIndex} failed: ${JSON.stringify(result)}`);
    return result;
  }
  private async getUploadBaseUrl(): Promise<string> {
    if (this.configuredZoneUrl) return this.configuredZoneUrl;
    if (this.discoveredZoneUrl) return this.discoveredZoneUrl;

    try {
      const data = await this.requestWoHomeWithBody("GetZoneInfo", { appId: APP_ID }, { key: true });
      const url = pickString(data, ["url"]);
      if (url) {
        this.discoveredZoneUrl = url.replace(/\/+$/, "");
        return this.discoveredZoneUrl;
      }
    } catch {
      // Keep the SDK's behavior: fall back to the default upload host if zone discovery fails.
    }

    this.discoveredZoneUrl = ZONE_URL;
    return this.discoveredZoneUrl;
  }

  private async uploadPart(url: string, form: FormData, partIndex: number): Promise<JsonValue> {
    let lastError: unknown;
    for (let attempt = 0; attempt <= UPLOAD_RETRY_TIMES; attempt++) {
      try {
        const res = await fetch(url, {
          method: "POST",
          headers: commonHeaders(),
          body: form,
        });
        return await parseJson(res, `upload part ${partIndex} failed`);
      } catch (error) {
        lastError = error;
        if (error instanceof HttpError && error.status < 500) throw error;
        if (attempt < UPLOAD_RETRY_TIMES) await delay(300 * (attempt + 1));
      }
    }
    throw lastError;
  }

  async refreshAccessToken(): Promise<JsonValue> {
    if (!this.refreshToken) throw new HttpError(400, "WOPAN_REFRESH_TOKEN is not configured");
    const data = await this.requestApiUser("AppRefreshToken", {
      refreshToken: this.refreshToken,
      clientSecret: CLIENT_SECRET,
    });
    const accessToken = pickString(data, ["access_token"]);
    const refreshToken = pickString(data, ["refresh_token"]);
    if (!accessToken || !refreshToken) throw new HttpError(502, "refresh token response missing tokens");
    this.accessToken = accessToken;
    this.refreshToken = refreshToken;
    await saveWopanTokens(this.env, accessToken, refreshToken);
    return data;
  }

  private async requestWoHome(key: string, param: JsonObject, retry = true): Promise<JsonValue> {
    return this.requestWoHomeWithBody(key, param, { secret: true }, retry);
  }

  private async requestWoHomeWithBody(key: string, param: JsonObject, bodyExtra: JsonObject, retry = true): Promise<JsonValue> {
    const header = calHeader(CHANNEL_WOHOME, key);
    const useClientSecret = bodyExtra.secretType === "clientSecret";
    const encryptedParam = useClientSecret
      ? await encryptParamWithKey(CLIENT_SECRET, param)
      : await encryptParam(this.accessToken, param);
    const body = { ...bodyExtra, param: encryptedParam };
    const res = await fetch(`${this.baseUrl}/${CHANNEL_WOHOME}/dispatcher`, {
      method: "POST",
      headers: {
        ...commonHeaders(),
        Accesstoken: this.accessToken,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ header, body }),
    });
    const payload = (await parseJson(res, "wopan request failed")) as JsonObject;

    if (payload.STATUS !== "200") throw new HttpError(502, `wopan status ${payload.STATUS}: ${payload.MSG || ""}`);
    const rsp = payload.RSP as JsonObject | undefined;
    if (!rsp) throw new HttpError(502, "missing RSP in wopan response");
    if (rsp.RSP_CODE !== "0000") {
      if (retry && rsp.RSP_CODE === "9999" && this.refreshToken) {
        await this.refreshAccessToken();
        return this.requestWoHomeWithBody(key, param, bodyExtra, false);
      }
      throw new HttpError(502, `wopan rsp ${rsp.RSP_CODE}: ${rsp.RSP_DESC || ""}`);
    }

    const data = rsp.DATA;
    if (typeof data === "string") {
      if (data.length === 0) return null;
      const decrypted = useClientSecret
        ? await decryptParamWithKey(CLIENT_SECRET, data)
        : await decryptParam(this.accessToken, data);
      return JSON.parse(decrypted) as JsonValue;
    }
    return data ?? null;
  }

  private async resolveFamilyId(): Promise<string> {
    if (this.spaceType === "1") return this.familyId;
    if (this.defaultFamilyId === undefined) {
      const data = (await this.requestWoHome("FamilyUserCurrentEncode", { clientId: CLIENT_ID })) as JsonObject;
      const homeId = (data.defaultHomeId as number) ?? (data.defaultHomeId as string) ?? "";
      this.defaultFamilyId = String(homeId);
    }
    return this.defaultFamilyId;
  }

  private async requestApiUser(key: string, param: JsonObject): Promise<JsonValue> {
    const header = calHeader(CHANNEL_API_USER, key);
    const body = {
      clientId: CLIENT_ID,
      secret: true,
      param: await encryptParamWithKey(CLIENT_SECRET, param),
    };
    const res = await fetch(`${this.baseUrl}/${CHANNEL_API_USER}/dispatcher`, {
      method: "POST",
      headers: {
        ...commonHeaders(),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ header, body }),
    });
    const payload = (await parseJson(res, "wopan api-user request failed")) as JsonObject;

    if (payload.STATUS !== "200") throw new HttpError(502, `wopan status ${payload.STATUS}: ${payload.MSG || ""}`);
    const rsp = payload.RSP as JsonObject | undefined;
    if (!rsp) throw new HttpError(502, "missing RSP in wopan api-user response");
    if (rsp.RSP_CODE !== "0000") throw new HttpError(502, `wopan rsp ${rsp.RSP_CODE}: ${rsp.RSP_DESC || ""}`);

    const data = rsp.DATA;
    if (typeof data === "string") return JSON.parse(await decryptParamWithKey(CLIENT_SECRET, data)) as JsonValue;
    return data ?? null;
  }
}

/**
 * H5 web login (phone + SMS) against panservice.mail.wo.cn.
 * Step 1: send SMS code via the dedicated sendMessageCodeBase endpoint.
 * Step 2: verify via api-user/dispatcher with LoginByMobileV2.
 * Both use the H5 client id/secret (1001000035 / iELf0UL07o6I8eRK) and the shared IV.
 */
async function wopanSendSmsCode(env: Env, phone: string): Promise<void> {
  const param = await encryptParamWithKey(LOGIN_CLIENT_SECRET, { operateType: "1", phone });
  const res = await fetch(`${BASE_URL}/${CHANNEL_API_USER}/sendMessageCodeBase`, {
    method: "POST",
    headers: {
      ...commonHeaders(),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ func: "app_send", clientId: LOGIN_CLIENT_ID, param }),
  });
  const payload = (await parseJson(res, "wopan send sms code failed")) as JsonObject;
  if (payload.STATUS !== "200") throw new HttpError(502, `wopan status ${payload.STATUS}: ${payload.MSG || ""}`);
  const rsp = payload.RSP as JsonObject | undefined;
  if (rsp && rsp.RSP_CODE && rsp.RSP_CODE !== "0000") throw new HttpError(502, `wopan rsp ${rsp.RSP_CODE}: ${rsp.RSP_DESC || ""}`);
}

async function wopanLoginVerify(env: Env, phone: string, smsCode: string): Promise<JsonValue> {
  const param = await encryptParamWithKey(LOGIN_CLIENT_SECRET, {
    clientSecret: LOGIN_CLIENT_SECRET,
    phone,
    smsCode,
  });
  const header = calHeader(CHANNEL_API_USER, "LoginByMobileV2");
  const body = {
    clientId: LOGIN_CLIENT_ID,
    param,
  };
  const res = await fetch(`${BASE_URL}/${CHANNEL_API_USER}/dispatcher`, {
    method: "POST",
    headers: {
      ...commonHeaders(),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ header, body }),
  });
  const payload = (await parseJson(res, "wopan login verify failed")) as JsonObject;
  if (payload.STATUS !== "200") throw new HttpError(502, `wopan status ${payload.STATUS}: ${payload.MSG || ""}`);
  const rsp = payload.RSP as JsonObject | undefined;
  if (!rsp) throw new HttpError(502, "missing RSP in wopan login response");
  if (rsp.RSP_CODE !== "0000") throw new HttpError(502, `wopan rsp ${rsp.RSP_CODE}: ${rsp.RSP_DESC || ""}`);
  return rsp.DATA ?? null;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      const url = new URL(request.url);

            // 非 API 请求（首页/静态资源）交给 Workers Assets 直接服务，不进入 Worker 计费
      if (!url.pathname.startsWith("/api/")) {
        return env.ASSETS.fetch(request);
      }

      if (request.method === "GET" && url.pathname === "/api/bed") {
        const fid = url.searchParams.get("fid");
        const sign = url.searchParams.get("sign");
        if (!fid || !sign) throw new HttpError(400, "missing fid or sign");
        const expected = md5(fid + bedSignParam(env));
        if (sign !== expected) throw new HttpError(403, "invalid sign");
        const name = url.searchParams.get("name") || "file";
        const client = await WopanClient.create(env);
        if (url.searchParams.get("mode") === "proxy") {
          const client = await WopanClient.create(env);
          return proxyStream(await client.getDownloadUrl(fid), false, name, request);
        }
        return redirectNoReferrer(normalizeRedirectUrl(await client.getDownloadUrl(fid)));
      }

      if (request.method === "GET" && url.pathname === "/api/login/status") {
        const { accessToken } = await loadWopanTokens(env);
        const admin = isAdminToken(extractToken(request), env);
        return json({ configured: !!accessToken, phone: "", admin });
      }

      if (request.method === "POST" && url.pathname === "/api/login/send-code") {
        requireAdmin(request, env);
        const body = (await safeJson(request)) as JsonObject | null;
        const phone = (body && typeof body.phone === "string" && body.phone.trim()) || "";
        if (!/^1\d{10}$/.test(phone)) throw new HttpError(400, "invalid phone number");
        await wopanSendSmsCode(env, phone);
        return json({ ok: true });
      }

      if (request.method === "POST" && url.pathname === "/api/login/verify") {
        requireAdmin(request, env);
        const body = (await safeJson(request)) as JsonObject | null;
        const phone = (body && typeof body.phone === "string" && body.phone.trim()) || "";
        const code = (body && typeof body.code === "string" && body.code.trim()) || "";
        if (!/^1\d{10}$/.test(phone)) throw new HttpError(400, "invalid phone number");
        if (!code) throw new HttpError(400, "missing code");
        const data = (await wopanLoginVerify(env, phone, code)) as JsonObject;
        const accessToken = pickString(data, ["accessToken", "access_token", "token", "Token"]) || "";
        const refreshToken = pickString(data, ["refreshToken", "refresh_token"]) || "";
        if (!accessToken) throw new HttpError(502, "login response missing accessToken");
        await saveWopanTokens(env, accessToken, refreshToken);
        return json({ ok: true });
      }

      if (request.method === "GET" && url.pathname === "/api/admin-folders") {
        requireAdmin(request, env);
        const adminFolders = await loadAdminFolders(env);
        return json({ adminFolders: [...adminFolders] });
      }

      if (request.method === "POST" && url.pathname === "/api/admin-folder") {
        requireAdmin(request, env);
        const body = (await safeJson(request)) as JsonObject | null;
        const folderId = body && typeof body.folderId === "string" ? body.folderId : "";
        const adminOnly = body && typeof body.adminOnly === "boolean" ? body.adminOnly : false;
        if (!folderId) throw new HttpError(400, "missing folderId");
        const adminFolders = await loadAdminFolders(env);
        if (adminOnly) {
          adminFolders.add(folderId);
        } else {
          adminFolders.delete(folderId);
        }
        await saveAdminFolders(env, adminFolders);
        return json({ ok: true, adminOnly });
      }

      requireAuth(request, env);
      const client = await WopanClient.create(env);

      if (request.method === "GET" && url.pathname === "/api/list") {
        const pageNum = intParam(url, "page", 0);
        const pageSize = intParam(url, "pageSize", 50);
        const data = (await client.list(url.searchParams.get("parentId") || "0", pageNum, pageSize)) as JsonObject;
        const files = (data.files as JsonObject[] | undefined) || [];
        const admin = isAdminToken(extractToken(request), env);
        const adminFolders = admin ? [...await loadAdminFolders(env)] : [];
        let filteredFiles = files;
        if (!admin) {
          const adminFolderSet = await loadAdminFolders(env);
          filteredFiles = files.filter((f) => {
            if (Number(f.type) === 0) {
              const id = String(f.id || "");
              return !adminFolderSet.has(id);
            }
            return true;
          });
        } else {
          filteredFiles = files.map((f) => {
            if (Number(f.type) === 0) {
              const id = String(f.id || "");
              return { ...f, adminOnly: adminFolders.includes(id) };
            }
            return f;
          });
        }
        return json({ files: filteredFiles, pageNum, pageSize, hasMore: files.length >= pageSize });
      }

      if (request.method === "POST" && url.pathname === "/api/download-zip") {
        const body = (await safeJson(request)) as JsonObject | null;
        const { fileFids, dirIds } = packItemsFromBody(body);
        const packUrl = await client.getPackDownloadUrl(fileFids, dirIds);
        const zipName = body && typeof body.name === "string" && body.name ? body.name : "wopan-download";
        const upstream = await fetch(normalizeRedirectUrl(packUrl), { redirect: "follow", headers: commonHeaders() });
        if (!upstream.ok || !upstream.body) throw new HttpError(502, "failed to fetch pack download");
        const headers = safeUpstreamHeaders(upstream, {
          "Content-Type": "application/zip",
          "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(zipName)}.zip`,
          "Cache-Control": "no-store",
        });
        headers.delete("Content-Length");
        return new Response(upstream.body, { status: upstream.status, headers });
      }

      if (request.method === "POST" && url.pathname === "/api/pack-url") {
        const body = (await safeJson(request)) as JsonObject | null;
        const { fileFids, dirIds } = packItemsFromBody(body);
        return json({ url: await client.getPackDownloadUrl(fileFids, dirIds) });
      }

      if (request.method === "GET" && url.pathname === "/api/view") {
        return proxyStream(await client.getDownloadUrl(required(url, "fid")), false, url.searchParams.get("name") || "file", request);
      }

      if (request.method === "GET" && url.pathname === "/api/download") {
        return redirectNoReferrer(normalizeRedirectUrl(await client.getDownloadUrl(required(url, "fid"))));
      }

      if (request.method === "GET" && url.pathname === "/api/direct") {
        return json({ url: await client.getDownloadUrl(required(url, "fid")) });
      }

      if (request.method === "POST" && url.pathname === "/api/direct") {
        const body = (await safeJson(request)) as JsonObject | null;
        const fids: string[] = [];
        if (body && Array.isArray(body.fids)) {
          for (const f of body.fids as JsonValue[]) {
            const s = String(f);
            if (s) fids.push(s);
          }
        }
        if (!fids.length) throw new HttpError(400, "missing fids");
        const urls = await client.getDownloadUrls(fids);
        const signParam = bedSignParam(env);
        const origin = url.origin;
        return json({
          urls: urls.map((u) => {
            const bedSign = md5(u.fid + signParam);
            return {
              fid: u.fid,
              url: u.url,
              bedUrl: `${origin}/api/bed?fid=${encodeURIComponent(u.fid)}&sign=${bedSign}`,
            };
          }),
        });
      }

      if (request.method === "POST" && url.pathname === "/api/resolve") {
        const body = (await safeJson(request)) as JsonObject | null;
        const raw = body && typeof body.url === "string" ? body.url : "";
        const codeOverride = body && typeof body.code === "string" ? body.code.trim() : "";
        const parsed = await parseShareLink(raw);
        const shareCode = codeOverride || parsed.shareCode;
        if (!shareCode) throw new HttpError(400, "缺少提取码，请在链接中附带或单独提供提取码");
        const result = await client.resolveShareDownloadUrl(parsed.shareId, shareCode);
        return json(result);
      }

      if (request.method === "GET" && url.pathname === "/api/proxy-download") {
        const name = url.searchParams.get("name") || "download";
        return proxyStream(await client.getDownloadUrl(required(url, "fid")), true, name, request);
      }

      if (request.method === "POST" && url.pathname === "/api/upload/init") {
        const body = (await request.json()) as JsonObject;
        const directoryId = typeof body.directoryId === "string" ? body.directoryId : required(url, "directoryId");
        const fileName = typeof body.fileName === "string" ? body.fileName : "";
        const fileSize = typeof body.fileSize === "number" ? body.fileSize : Number(body.fileSize);
        if (!fileName) throw new HttpError(400, "missing fileName");
        return json(await client.createUploadSession(directoryId, fileName, fileSize));
      }

      if (request.method === "POST" && url.pathname === "/api/upload/part") {
        return json(await client.uploadBrowserPart(await request.formData()));
      }
      if (request.method === "PUT" && url.pathname === "/api/upload") {
        const result = await client.upload(
          required(url, "directoryId"),
          required(url, "name"),
          request.body,
          request.headers.get("Content-Type") || "application/octet-stream",
          request.headers.get("Content-Length"),
        );
        return json({ ok: true, result });
      }

      if (request.method === "POST" && url.pathname === "/api/upload") {
        const directoryId = required(url, "directoryId");
        const form = await request.formData();
        const files = (form.getAll("files") as unknown[]).filter(isMultipartFile);
        if (!files.length) throw new HttpError(400, "missing files");
        const results = [];
        for (const file of files) {
          results.push({
            name: file.name,
            result: await client.upload(directoryId, file.name, file.stream(), file.type || "application/octet-stream", String(file.size)),
          });
        }
        return json({ ok: true, results });
      }

      if (request.method === "POST" && url.pathname === "/api/mkdir") {
        return json(await client.mkdir(required(url, "parentId"), required(url, "name")));
      }

      if (request.method === "POST" && url.pathname === "/api/rename") {
        const type = intParam(url, "type", 1);
        return json(await client.renameFileOrDirectory(required(url, "fid"), required(url, "name"), type));
      }

      if (request.method === "POST" && url.pathname === "/api/delete") {
        const body = await safeJson(request);
        const { dirList, fileList } = idListsFromBody(body, url);
        return json(await client.deleteFile(dirList, fileList));
      }

      if (request.method === "POST" && url.pathname === "/api/move") {
        const body = await safeJson(request);
        const targetDirId = (body && typeof body.targetDirId === "string" && body.targetDirId) || required(url, "targetDirId");
        const { dirList, fileList } = idListsFromBody(body, url);
        return json(await client.moveFile(targetDirId, dirList, fileList));
      }

      if (request.method === "POST" && url.pathname === "/api/copy") {
        const body = await safeJson(request);
        const targetDirId = (body && typeof body.targetDirId === "string" && body.targetDirId) || required(url, "targetDirId");
        const { dirList, fileList } = idListsFromBody(body, url);
        return json(await client.copyFile(targetDirId, dirList, fileList));
      }

      if (request.method === "POST" && url.pathname === "/api/share") {
        const body = await safeJson(request);
        let fileIds: string[] = [];
        let fileFolderIds: string[] = [];
        let days = 99999;
        if (body && Array.isArray(body.items)) {
          days = typeof body.days === "number" ? body.days : 99999;
          for (const it of body.items as JsonObject[]) {
            const id = String(it.id ?? "");
            if (!id) continue;
            if (Number(it.type) === 0) fileFolderIds.push(id);
            else fileIds.push(id);
          }
        } else {
          const type = intParam(url, "type", 1);
          days = intParam(url, "days", 99999);
          const ids = required(url, "fid").split(",").filter(Boolean);
          fileIds = type === 1 ? ids : [];
          fileFolderIds = type === 0 ? ids : [];
        }
        if (!fileIds.length && !fileFolderIds.length) throw new HttpError(400, "missing fid");
        return json(await client.shareFile(fileIds, fileFolderIds, days));
      }

      if (request.method === "GET" && url.pathname === "/api/detail") {
        const user = (await client.appQueryUser()) as JsonObject;
        const phone = pickString(user, ["userId"]) || "";
        const usage = (await client.queryCloudUsageInfo(phone)) as JsonObject;
        const usageInfo = (usage.usageInfo as JsonObject) || ({} as JsonObject);
        return json({
          phone,
          totalSize: Number(usageInfo.byteTotalSize || 0),
          usedSize: Number(usageInfo.byteUsedSize || 0),
          imageSize: Number(usageInfo.imageSize || 0),
          videoSize: Number(usageInfo.videoSize || 0),
          audioSize: Number(usageInfo.audioSize || 0),
          otherSize: Number(usageInfo.otherSize || 0),
          vipLevel: pickString(usage, ["vipLevel"]) || "",
          expireTime: pickString(usage, ["expireTime"]) || "",
        });
      }

      if (request.method === "POST" && url.pathname === "/api/refresh") {
        return json(await client.refreshAccessToken());
      }

      return json({ error: "not found" }, 404);
    } catch (error) {
      if (error instanceof HttpError) return json({ error: error.message }, error.status);
      return json({ error: error instanceof Error ? error.message : "internal error" }, 500);
    }
  },
};

type MultipartFile = {
  name: string;
  size: number;
  type?: string;
  stream(): ReadableStream<Uint8Array>;
};

function isMultipartFile(value: unknown): value is MultipartFile {
  if (!value || typeof value !== "object") return false;
  const file = value as Partial<MultipartFile>;
  return typeof file.name === "string" && typeof file.size === "number" && typeof file.stream === "function";
}

function requiredFormString(form: FormData, key: string): string {
  const value = form.get(key);
  if (typeof value !== "string" || !value) throw new HttpError(400, `missing form field ${key}`);
  return value;
}
function bedSignParam(env: Env): string {
  const value = (env.SIGN_PARAM || "").trim();
  if (!value) throw new HttpError(500, "SIGN_PARAM is not configured");
  return value;
}

function appTokens(env: Env): string[] {
  if (!env.APP_TOKEN || env.APP_TOKEN === "change-me") throw new HttpError(500, "APP_TOKEN is not configured");
  const list = env.APP_TOKEN.split(",").map((t) => t.trim()).filter(Boolean);
  if (!list.length) throw new HttpError(500, "APP_TOKEN is not configured");
  return list;
}

function extractToken(request: Request): string {
  const url = new URL(request.url);
  return request.headers.get("Authorization")?.replace(/^Bearer\s+/i, "") || url.searchParams.get("auth") || "";
}

function isAdminToken(token: string, env: Env): boolean {
  const tokens = appTokens(env);
  return token === tokens[0];
}

function requireAuth(request: Request, env: Env): void {
  const tokens = appTokens(env);
  const token = extractToken(request);
  if (!tokens.includes(token)) throw new HttpError(401, "unauthorized");
}

function requireAdmin(request: Request, env: Env): void {
  const token = extractToken(request);
  if (!isAdminToken(token, env)) throw new HttpError(403, "仅管理员可执行云盘登录操作");
}

function required(url: URL, key: string): string {
  const value = url.searchParams.get(key);
  if (!value) throw new HttpError(400, `missing query parameter ${key}`);
  return value;
}
function intParam(url: URL, key: string, fallback: number): number {
  const raw = url.searchParams.get(key);
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) throw new HttpError(400, `invalid query parameter ${key}`);
  return value;
}

function splitIds(fidParam: string, type: number): { dirList: string[]; fileList: string[] } {
  const ids = fidParam.split(",").map((s) => s.trim()).filter(Boolean);
  if (!ids.length) throw new HttpError(400, "missing fid");
  return type === 0 ? { dirList: ids, fileList: [] } : { dirList: [], fileList: ids };
}

async function parseIdLists(request: Request, url: URL): Promise<{ dirList: string[]; fileList: string[] }> {
  const body = await safeJson(request);
  return idListsFromBody(body, url);
}

function packItemsFromBody(body: JsonObject | null): { fileFids: string[]; dirIds: string[] } {
  if (!body || !Array.isArray(body.items)) throw new HttpError(400, "missing items");
  const fileFids: string[] = [];
  const dirIds: string[] = [];
  for (const raw of body.items as JsonObject[]) {
    const id = String(raw.id ?? "");
    const fid = String(raw.fid ?? id ?? "");
    const type = Number(raw.type ?? 1);
    if (type === 0) {
      if (id) dirIds.push(id);
    } else if (fid) {
      fileFids.push(fid);
    }
  }
  if (!fileFids.length && !dirIds.length) throw new HttpError(400, "missing items");
  return { fileFids, dirIds };
}

function idListsFromBody(body: JsonObject | null, url: URL): { dirList: string[]; fileList: string[] } {
  if (body && (Array.isArray(body.dirList) || Array.isArray(body.fileList))) {
    const dirList: string[] = [];
    const fileList: string[] = [];
    if (Array.isArray(body.dirList)) for (const d of body.dirList as JsonValue[]) { const s = String(d); if (s) dirList.push(s); }
    if (Array.isArray(body.fileList)) for (const f of body.fileList as JsonValue[]) { const s = String(f); if (s) fileList.push(s); }
    if (!dirList.length && !fileList.length) throw new HttpError(400, "missing fid");
    return { dirList, fileList };
  }
  const { dirList, fileList } = splitIds(required(url, "fid"), intParam(url, "type", 1));
  return { dirList, fileList };
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}



async function parseJson(res: Response, fallback: string): Promise<JsonValue> {
  const text = await res.text();
  let data: JsonValue = text;
  try {
    data = JSON.parse(text) as JsonValue;
  } catch {}
  if (!res.ok) throw new HttpError(res.status, `${fallback}: ${typeof data === "string" ? data : JSON.stringify(data)}`);
  return data;
}

async function safeJson(request: Request): Promise<JsonObject | null> {
  try {
    const value = await request.json() as JsonObject;
    return value ?? null;
  } catch {
    return null;
  }
}

function redirectNoReferrer(location: string): Response {
  return new Response(null, {
    status: 302,
    headers: {
      Location: location,
      "Referrer-Policy": "no-referrer",
      "Cache-Control": "no-store",
    },
  });
}
function normalizeRedirectUrl(value: string): string {
  const hashIndex = value.indexOf("#");
  const beforeHash = hashIndex >= 0 ? value.slice(0, hashIndex) : value;
  const hash = hashIndex >= 0 ? value.slice(hashIndex) : "";
  const queryIndex = beforeHash.indexOf("?");
  if (queryIndex < 0) return value;

  const base = beforeHash.slice(0, queryIndex);
  const query = beforeHash.slice(queryIndex + 1);
  const encodedQuery = query
    .split("&")
    .map((part) => {
      const eq = part.indexOf("=");
      if (eq < 0) return encodeQueryPart(part);
      return `${encodeQueryPart(part.slice(0, eq))}=${encodeQueryPart(part.slice(eq + 1))}`;
    })
    .join("&");
  return `${base}?${encodedQuery}${hash}`;
}

function encodeQueryPart(value: string): string {
  return value.replace(/%[0-9a-fA-F]{2}|[^A-Za-z0-9_.~-]/g, (char) => {
    if (char.startsWith("%")) return char.toUpperCase();
    return encodeURIComponent(char);
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function safeUpstreamHeaders(upstream: Response, extra: Record<string, string> = {}): Headers {
  const headers = new Headers();
  for (const key of ["Content-Type", "Content-Length", "Content-Range", "Accept-Ranges", "Last-Modified", "ETag"]) {
    const value = upstream.headers.get(key);
    if (value) headers.set(key, value);
  }
  for (const [key, value] of Object.entries(extra)) headers.set(key, value);
  return headers;
}

function streamResponse(upstream: Response, attachment: boolean, name: string): Response {
  const headers = safeUpstreamHeaders(upstream, { "Cache-Control": "private, max-age=0, no-store" });
  if (attachment) headers.set("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(name)}`);
  return new Response(upstream.body, { status: upstream.status, headers });
}

async function proxyStream(upstreamUrl: string, attachment: boolean, name: string, request: Request): Promise<Response> {
  const forwardHeaders = new Headers(commonHeaders());
  const range = request.headers.get("Range");
  if (range) forwardHeaders.set("Range", range);
  const ifRange = request.headers.get("If-Range");
  if (ifRange) forwardHeaders.set("If-Range", ifRange);
  const upstream = await fetch(upstreamUrl, { redirect: "follow", headers: forwardHeaders });
  return streamResponse(upstream, attachment, name);
}

function commonHeaders(): Record<string, string> {
  return {
    Origin: "https://pan.wo.cn",
    Referer: "https://pan.wo.cn/",
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/114 Safari/537.36",
  };
}

function calHeader(channel: string, key: string): JsonObject {
  const resTime = Date.now();
  const reqSeq = Math.floor(Math.random() * 8999) + 100000;
  const version = "";
  return { key, resTime, reqSeq, channel, sign: md5(`${key}${resTime}${reqSeq}${channel}${version}`), version };
}

async function encryptParam(token: string, param: JsonObject): Promise<string> {
  return encryptParamWithKey(token.slice(0, 16), param);
}

async function decryptParam(token: string, content: string): Promise<string> {
  return decryptParamWithKey(token.slice(0, 16), content);
}

async function encryptParamWithKey(rawKey: string, param: JsonObject): Promise<string> {
  const key = await crypto.subtle.importKey("raw", utf8(rawKey), "AES-CBC", false, ["encrypt"]);
  const encrypted = await crypto.subtle.encrypt({ name: "AES-CBC", iv: utf8(IV) }, key, utf8(JSON.stringify(param)));
  return btoa(String.fromCharCode(...new Uint8Array(encrypted)));
}

async function decryptParamWithKey(rawKey: string, content: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", utf8(rawKey), "AES-CBC", false, ["decrypt"]);
  const bytes = Uint8Array.from(atob(content), (c) => c.charCodeAt(0));
  const decrypted = await crypto.subtle.decrypt({ name: "AES-CBC", iv: utf8(IV) }, key, bytes);
  return new TextDecoder().decode(decrypted);
}

function utf8(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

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
      for (const item of v) visit(item as JsonValue, depth + 1);
      return;
    }
    const obj = v as JsonObject;
    if (typeof obj.fid === "string" || typeof obj.id === "string") {
      out.push(obj as ShareFileEntry);
    }
    for (const key of ["files", "list", "fileList", "data", "fileVOList", "content", "records", "items"]) {
      if (key in obj) visit(obj[key] as JsonValue, depth + 1);
    }
  };
  visit(data, 0);
  return out;
}

function extractShareParams(target: string): { shareId: string; shareCode: string } {
  let shareId = "";
  let shareCode = "";
  try {
    const u = new URL(target);
    shareId = u.searchParams.get("shareId") || "";
    shareCode = u.searchParams.get("shareCode") || "";
  } catch {
    const m = target.match(/shareId=([0-9a-fA-F]{16,40})/);
    if (m) shareId = m[1];
    const c = target.match(/shareCode=([0-9a-zA-Z]{2,16})/);
    if (c) shareCode = c[1];
  }
  return { shareId, shareCode };
}

function isShortShareLink(target: string): boolean {
  try {
    const u = new URL(target);
    return /\/s\/[0-9a-zA-Z]+/.test(u.pathname) && !u.searchParams.get("shareId");
  } catch {
    return false;
  }
}

async function parseShareLink(raw: string): Promise<{ shareId: string; shareCode: string }> {
  const input = raw.trim();
  if (!input) throw new HttpError(400, "missing share link");

  let shareCode = "";
  let urlPart = input;
  const codeMatch = input.match(/(?:提取码|提取碼|password|pwd|code)\s*[:：]?\s*([0-9a-zA-Z]{2,16})/);
  if (codeMatch) {
    shareCode = codeMatch[1];
    urlPart = input.slice(0, codeMatch.index).trim() || input;
  }
  const urlMatch = urlPart.match(/https?:\/\/[^\s]+/);
  const target = urlMatch ? urlMatch[0] : urlPart;

  let parsed = extractShareParams(target);
  if (parsed.shareId) {
    return { shareId: parsed.shareId, shareCode: parsed.shareCode || shareCode };
  }

  // Short link (e.g. https://pan.wo.cn/s/XXXX) -> follow redirect to /share_code?shareId=...&shareCode=...
  if (isShortShareLink(target)) {
    let location = "";
    try {
      const res = await fetch(target, { method: "GET", redirect: "manual", headers: commonHeaders() });
      location = res.headers.get("location") || "";
    } catch {
      throw new HttpError(502, "短链解析失败，无法访问分享链接");
    }
    if (location) {
      parsed = extractShareParams(location);
      if (parsed.shareId) {
        return { shareId: parsed.shareId, shareCode: parsed.shareCode || shareCode };
      }
    }
    throw new HttpError(400, "短链未能解析出 shareId，可能已失效或被取消");
  }

  throw new HttpError(400, "无法从链接中解析出 shareId，请粘贴有效的沃盘分享链接");
}

function pickString(value: JsonValue, paths: string[]): string | undefined {
  for (const path of paths) {
    const found = path.split(".").reduce<JsonValue | undefined>((current, part) => {
      if (current === undefined || current === null) return undefined;
      if (Array.isArray(current)) return current[Number(part)];
      if (typeof current === "object") return current[part];
      return undefined;
    }, value);
    if (typeof found === "string" && found) return found;
  }
  return undefined;
}

function fileType(name: string): string {
  const ext = name.split(".").pop()?.toLowerCase() || "";
  if (["jpg", "jpeg", "png", "gif", "webp", "bmp", "tiff", "tif", "psd", "raw", "tga", "livp", "heic", "ico"].includes(ext)) return "1";
  if (["asf", "avi", "dv", "flv", "mkv", "mov", "mp4", "rm", "swf", "ts", "vob", "wmv", "rmvb", "mpg", "webm", "ogv", "m4v", "f4v", "3gp", "m3u8", "dat", "m3us"].includes(ext)) return "2";
  if (["ac3", "flac", "m4a", "mp2", "mp3", "wav", "wma", "ape", "mpc", "tta", "ogg", "amr", "aac", "aiff", "au", "mka", "wv"].includes(ext)) return "3";
  if (["txt", "rtf", "doc", "docx", "ppt", "pptx", "xls", "xlsx", "md", "pdf", "hlp", "csv"].includes(ext)) return "4";
  return "5";
}

function formatBatchNo(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function randomChars(length: number): string {
  const chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
  return Array.from({ length }, () => chars[Math.floor(Math.random() * chars.length)]).join("");
}

function md5(input: string): string {
  function cmn(q: number, a: number, b: number, x: number, s: number, t: number): number {
    a = add32(add32(a, q), add32(x, t));
    return add32((a << s) | (a >>> (32 - s)), b);
  }
  function ff(a: number, b: number, c: number, d: number, x: number, s: number, t: number): number { return cmn((b & c) | (~b & d), a, b, x, s, t); }
  function gg(a: number, b: number, c: number, d: number, x: number, s: number, t: number): number { return cmn((b & d) | (c & ~d), a, b, x, s, t); }
  function hh(a: number, b: number, c: number, d: number, x: number, s: number, t: number): number { return cmn(b ^ c ^ d, a, b, x, s, t); }
  function ii(a: number, b: number, c: number, d: number, x: number, s: number, t: number): number { return cmn(c ^ (b | ~d), a, b, x, s, t); }

  const bytes = Array.from(utf8(input));
  const bitLen = bytes.length * 8;
  bytes.push(0x80);
  while (bytes.length % 64 !== 56) bytes.push(0);
  for (let i = 0; i < 4; i++) bytes.push((bitLen >>> (8 * i)) & 0xff);
  for (let i = 0; i < 4; i++) bytes.push(0);

  let a = 1732584193;
  let b = -271733879;
  let c = -1732584194;
  let d = 271733878;

  for (let i = 0; i < bytes.length; i += 64) {
    const x = Array.from({ length: 16 }, (_, j) =>
      bytes[i + j * 4] | (bytes[i + j * 4 + 1] << 8) | (bytes[i + j * 4 + 2] << 16) | (bytes[i + j * 4 + 3] << 24),
    );
    const oa = a, ob = b, oc = c, od = d;
    a = ff(a, b, c, d, x[0], 7, -680876936); d = ff(d, a, b, c, x[1], 12, -389564586); c = ff(c, d, a, b, x[2], 17, 606105819); b = ff(b, c, d, a, x[3], 22, -1044525330);
    a = ff(a, b, c, d, x[4], 7, -176418897); d = ff(d, a, b, c, x[5], 12, 1200080426); c = ff(c, d, a, b, x[6], 17, -1473231341); b = ff(b, c, d, a, x[7], 22, -45705983);
    a = ff(a, b, c, d, x[8], 7, 1770035416); d = ff(d, a, b, c, x[9], 12, -1958414417); c = ff(c, d, a, b, x[10], 17, -42063); b = ff(b, c, d, a, x[11], 22, -1990404162);
    a = ff(a, b, c, d, x[12], 7, 1804603682); d = ff(d, a, b, c, x[13], 12, -40341101); c = ff(c, d, a, b, x[14], 17, -1502002290); b = ff(b, c, d, a, x[15], 22, 1236535329);
    a = gg(a, b, c, d, x[1], 5, -165796510); d = gg(d, a, b, c, x[6], 9, -1069501632); c = gg(c, d, a, b, x[11], 14, 643717713); b = gg(b, c, d, a, x[0], 20, -373897302);
    a = gg(a, b, c, d, x[5], 5, -701558691); d = gg(d, a, b, c, x[10], 9, 38016083); c = gg(c, d, a, b, x[15], 14, -660478335); b = gg(b, c, d, a, x[4], 20, -405537848);
    a = gg(a, b, c, d, x[9], 5, 568446438); d = gg(d, a, b, c, x[14], 9, -1019803690); c = gg(c, d, a, b, x[3], 14, -187363961); b = gg(b, c, d, a, x[8], 20, 1163531501);
    a = gg(a, b, c, d, x[13], 5, -1444681467); d = gg(d, a, b, c, x[2], 9, -51403784); c = gg(c, d, a, b, x[7], 14, 1735328473); b = gg(b, c, d, a, x[12], 20, -1926607734);
    a = hh(a, b, c, d, x[5], 4, -378558); d = hh(d, a, b, c, x[8], 11, -2022574463); c = hh(c, d, a, b, x[11], 16, 1839030562); b = hh(b, c, d, a, x[14], 23, -35309556);
    a = hh(a, b, c, d, x[1], 4, -1530992060); d = hh(d, a, b, c, x[4], 11, 1272893353); c = hh(c, d, a, b, x[7], 16, -155497632); b = hh(b, c, d, a, x[10], 23, -1094730640);
    a = hh(a, b, c, d, x[13], 4, 681279174); d = hh(d, a, b, c, x[0], 11, -358537222); c = hh(c, d, a, b, x[3], 16, -722521979); b = hh(b, c, d, a, x[6], 23, 76029189);
    a = hh(a, b, c, d, x[9], 4, -640364487); d = hh(d, a, b, c, x[12], 11, -421815835); c = hh(c, d, a, b, x[15], 16, 530742520); b = hh(b, c, d, a, x[2], 23, -995338651);
    a = ii(a, b, c, d, x[0], 6, -198630844); d = ii(d, a, b, c, x[7], 10, 1126891415); c = ii(c, d, a, b, x[14], 15, -1416354905); b = ii(b, c, d, a, x[5], 21, -57434055);
    a = ii(a, b, c, d, x[12], 6, 1700485571); d = ii(d, a, b, c, x[3], 10, -1894986606); c = ii(c, d, a, b, x[10], 15, -1051523); b = ii(b, c, d, a, x[1], 21, -2054922799);
    a = ii(a, b, c, d, x[8], 6, 1873313359); d = ii(d, a, b, c, x[15], 10, -30611744); c = ii(c, d, a, b, x[6], 15, -1560198380); b = ii(b, c, d, a, x[13], 21, 1309151649);
    a = ii(a, b, c, d, x[4], 6, -145523070); d = ii(d, a, b, c, x[11], 10, -1120210379); c = ii(c, d, a, b, x[2], 15, 718787259); b = ii(b, c, d, a, x[9], 21, -343485551);
    a = add32(a, oa); b = add32(b, ob); c = add32(c, oc); d = add32(d, od);
  }
  return [a, b, c, d].map(rhex).join("");
}

function add32(a: number, b: number): number { return (a + b) | 0; }
function rhex(n: number): string {
  let s = "";
  for (let j = 0; j < 4; j++) s += ((n >> (j * 8 + 4)) & 0x0f).toString(16) + ((n >> (j * 8)) & 0x0f).toString(16);
  return s;
}














