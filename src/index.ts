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
}

const KV_TOKENS_KEY = "wopan_auth_tokens";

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

      if (request.method === "GET" && url.pathname === "/") {
        return html(indexHtml());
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

      requireAuth(request, env);
      const client = await WopanClient.create(env);

      if (request.method === "GET" && url.pathname === "/api/list") {
        const pageNum = intParam(url, "page", 0);
        const pageSize = intParam(url, "pageSize", 50);
        const data = (await client.list(url.searchParams.get("parentId") || "0", pageNum, pageSize)) as JsonObject;
        const files = (data.files as JsonObject[] | undefined) || [];
        return json({ files, pageNum, pageSize, hasMore: files.length >= pageSize });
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


function html(markup: string): Response {
  return new Response(markup, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
    },
  });
}

function indexHtml(): string {
  return String.raw`<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="referrer" content="no-referrer">
  <link rel="icon" type="image/png" href="https://p0.meituan.net/content/87328b02a98f26db5aa4adba8d937d60735354.png">
  <title>盼云</title>
  <style>
    :root {
      color-scheme: light;
      --gh-sage: #7cb9a8;
      --gh-sage-deep: #4f8c78;
      --gh-cream: #f4e4bc;
      --gh-cream-soft: #faf5eb;
      --gh-sky: #d8ecec;
      --gh-ink: #3a3226;
      --gh-ink-soft: #6f6555;
      --gh-danger: #b5564b;
      --gh-shadow-sm: 0 2px 8px rgba(124,185,168,.15);
      --gh-shadow-md: 0 4px 16px rgba(124,185,168,.2);
      --gh-shadow-lg: 0 8px 32px rgba(124,185,168,.25);
      font-family: "Noto Sans SC", "PingFang SC", "Microsoft YaHei", "Hiragino Sans GB", sans-serif;
      background: linear-gradient(180deg, #e3f0ea 0%, #f4e4bc 100%);
      color: var(--gh-ink);
    }
    * { box-sizing: border-box; }
    html, body { margin: 0; padding: 0; min-height: 100vh; overflow-x: clip; width: 100%; }
    html {
      background:
        radial-gradient(120% 60% at 80% -10%, rgba(162,209,193,.55), transparent 60%),
        radial-gradient(90% 50% at 10% 0%, rgba(244,228,188,.6), transparent 55%),
        linear-gradient(180deg, #e3f0ea 0%, #f4e4bc 100%);
      background-attachment: fixed;
    }
    body {
      min-height: 100vh;
      color: var(--gh-ink);
    }
    body::before, body::after {
      content: ""; position: fixed; border-radius: 50%; z-index: -1; pointer-events: none;
      background: radial-gradient(closest-side, rgba(255,255,255,.7), rgba(255,255,255,0));
      filter: blur(2px);
    }
    body::before { width: 280px; height: 120px; top: 8%; left: -60px; box-shadow: 220px 40px 0 -10px rgba(255,255,255,.5), 120px 70px 0 -20px rgba(255,255,255,.45); }
    body::after { width: 240px; height: 100px; bottom: 12%; right: -40px; box-shadow: -200px -30px 0 -20px rgba(255,255,255,.45); }
    header {
      position: sticky; top: 0; z-index: 50;
      display: flex; align-items: center; justify-content: space-between;
      padding: 0 16px; min-height: 64px;
      background: rgba(250,245,235,.85); backdrop-filter: blur(8px);
      border-bottom: 1px solid rgba(124,185,168,.4);
      box-shadow: var(--gh-shadow-sm);
    }
    h1 { margin: 0; font-size: 18px; font-weight: 700; letter-spacing: .02em; color: var(--gh-ink); }
    .brand { display: flex; align-items: center; gap: 10px; }
    .brand .logo { height: 34px; width: auto; display: block; border-radius: 12px; }
    .nav-token { display: flex; align-items: center; gap: 8px; }
    .nav-token input { width: 150px; height: 38px; border: 1px solid rgba(124,185,168,.4); border-radius: 14px; padding: 0 12px; background: var(--gh-cream-soft); color: var(--gh-ink); font-size: 13px; }
    .nav-token input:focus { outline: none; box-shadow: 0 4px 16px rgba(124,185,168,.25); }
    main { position: relative; display: block; max-width: 1080px; margin: 18px auto; padding: 0 16px; min-height: calc(100vh - 100px); }
    section { padding: 8px 4px; }
    label { display: block; font-size: 12px; color: var(--gh-ink-soft); margin: 12px 0 6px; }
    input, select {
      width: 100%; height: 38px; border: 1px solid rgba(124,185,168,.4);
      border-radius: 14px; padding: 0 12px; background: var(--gh-cream-soft);
      color: var(--gh-ink); font-size: 14px;
    }
    input:focus, select:focus { outline: none; box-shadow: 0 4px 16px rgba(124,185,168,.25); }
    .page-size-label select { width: auto; }
    button {
      height: 38px; border: 1px solid rgba(124,185,168,.5); border-radius: 14px;
      background: #ffffff; color: var(--gh-ink); padding: 0 14px; cursor: pointer;
      font-size: 13px; font-weight: 600; box-shadow: var(--gh-shadow-sm);
      transition: all .3s ease-out; white-space: nowrap;
    }
    button:hover { box-shadow: 0 8px 24px rgba(124,185,168,.3); transform: translateY(-1px); }
    button:active { transform: scale(.98); }
    button.primary { background: var(--gh-sage); border-color: var(--gh-sage); color: #fff; }
    button.primary:hover { background: var(--gh-sage-deep); }
    button.danger { border-color: rgba(181,86,75,.5); color: var(--gh-danger); background: #fff; }
    button.danger:hover { background: #fbf0ee; }
    button:disabled { opacity: .55; cursor: wait; transform: none; box-shadow: var(--gh-shadow-sm); }
    .toolbar { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-bottom: 10px; }
    .list-head {
      position: sticky; top: 64px; z-index: 30; background: rgba(250,245,235,.92);
      backdrop-filter: blur(8px); padding: 12px; border-radius: 18px;
      border: 1px solid rgba(124,185,168,.4); box-shadow: var(--gh-shadow-md);
    }
    .toolbar-actions { display: flex; gap: 8px; align-items: center; margin-left: auto; flex-wrap: wrap; }
    .path { font-size: 13px; color: var(--gh-ink-soft); display: flex; align-items: center; flex-wrap: wrap; min-width: 0; }
    .crumb { color: var(--gh-sage-deep); cursor: pointer; text-decoration: none; white-space: nowrap; font-weight: 600; }
    .crumb:hover { text-decoration: underline; }
    .crumb.current { color: var(--gh-ink); cursor: default; font-weight: 700; }
    .crumb.current:hover { text-decoration: none; }
    .sep { color: #b9c2bb; margin: 0 4px; }
    .col-check { width: 40px; text-align: center; }
    td.col-check, th.col-check { text-align: center; vertical-align: middle; }
    .bulk-bar {
      display: flex; gap: 8px; align-items: center; margin-bottom: 12px; padding: 10px 14px;
      background: var(--gh-cream); border: 1px solid rgba(124,185,168,.4); border-radius: 16px;
      flex-wrap: wrap; box-shadow: var(--gh-shadow-sm);
    }
    .actions { position: relative; }
    .more-menu, .share-menu, .ops-menu {
      position: absolute; right: 0; top: 42px; background: #fff;
      border: 1px solid rgba(124,185,168,.4); border-radius: 14px; overflow: hidden;
      box-shadow: var(--gh-shadow-lg); z-index: 60; min-width: 120px;
    }
    .more-menu.open-up, .share-menu.open-up, .ops-menu.open-up { top: auto; bottom: 42px; }
    .more-menu button, .share-menu button, .ops-menu button {
      display: block; width: 100%; height: 38px; border: 0; border-radius: 0;
      text-align: left; background: #fff; padding: 0 14px; font-size: 13px; font-weight: 500;
      box-shadow: none; transform: none; white-space: nowrap;
    }
    .more-menu button:hover, .share-menu button:hover, .ops-menu button:hover { background: var(--gh-cream-soft); }
    .more-menu button.danger, .ops-menu button.danger { color: var(--gh-danger); }
    .ops-menu a.abtn {
      display: block; width: 100%; height: 38px; border: 0; border-radius: 0;
      text-align: left; background: #fff; padding: 0 14px; font-size: 13px; font-weight: 500;
      box-shadow: none; transform: none; color: var(--gh-ink); text-decoration: none;
      line-height: 38px; white-space: nowrap;
    }
    .ops-menu a.abtn:hover { background: var(--gh-cream-soft); }
    .ops-menu .share-menu {
      position: absolute; inset: 0; min-width: 0; border: 0; box-shadow: none;
      border-radius: 14px; background: #fff;
    }
    .share-menu button.active { background: var(--gh-sage); color: #fff; font-weight: 700; }
    /* ops dropdown groups */
    .ops-menu .ops-group { padding: 4px 0; border-bottom: 1px solid rgba(124,185,168,.18); }
    .ops-menu .ops-group:last-child { border-bottom: 0; }
    .ops-menu .ops-label { padding: 4px 14px 2px; font-size: 11px; color: var(--gh-ink-soft); }
    .ops-wrap { display: none; }
    .inline-actions { display: inline-flex; gap: 6px; align-items: center; flex-wrap: nowrap; justify-content: flex-end; white-space: nowrap; }
    .inline-actions > button, .inline-actions > a { flex: 0 0 auto; }
    .picker-mask { position: fixed; inset: 0; background: rgba(58,50,38,.45); display: flex; align-items: center; justify-content: center; z-index: 200; padding: 24px; }
    .picker-box { background: var(--gh-cream-soft); border: 1px solid rgba(124,185,168,.4); border-radius: 22px; box-shadow: var(--gh-shadow-lg); width: min(560px, 100%); max-height: 80vh; display: flex; flex-direction: column; overflow: hidden; }
    .picker-head { display: flex; align-items: center; justify-content: space-between; padding: 14px 18px; border-bottom: 1px solid rgba(124,185,168,.3); font-weight: 700; color: var(--gh-ink); }
    .picker-path { padding: 10px 18px; font-size: 12px; color: var(--gh-ink-soft); display: flex; flex-wrap: wrap; gap: 2px; align-items: center; }
    .picker-path .crumb { color: var(--gh-sage-deep); cursor: pointer; text-decoration: none; font-weight: 600; }
    .picker-path .crumb:hover { text-decoration: underline; }
    .picker-path .crumb.current { color: var(--gh-ink); cursor: default; font-weight: 700; }
    .picker-path .crumb.current:hover { text-decoration: none; }
    .picker-path .sep { color: #b9c2bb; margin: 0 4px; }
    .picker-actions { padding: 10px 18px; border-bottom: 1px solid rgba(124,185,168,.3); display: flex; gap: 8px; }
    .picker-list { padding: 10px 18px; overflow: auto; flex: 1; min-height: 120px; }
    .picker-row { display: flex; align-items: center; gap: 10px; padding: 10px; border-radius: 14px; cursor: pointer; transition: all .2s ease-out; }
    .picker-row:hover { background: var(--gh-cream); }
    .picker-row .name { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .picker-empty { color: var(--gh-ink-soft); font-size: 13px; padding: 12px 0; }
    a.abtn { display: inline-flex; align-items: center; height: 38px; padding: 0 14px; border: 1px solid rgba(124,185,168,.5); border-radius: 14px; background: #fff; color: var(--gh-ink); text-decoration: none; cursor: pointer; font-size: 13px; font-weight: 600; box-shadow: var(--gh-shadow-sm); transition: all .3s ease-out; }
    a.abtn:hover { background: var(--gh-cream-soft); box-shadow: 0 8px 24px rgba(124,185,168,.3); transform: translateY(-1px); }
    tr.row-file { cursor: pointer; }
    tr.row-dir { cursor: pointer; }
    .preview-mask { position: fixed; inset: 0; background: rgba(58,50,38,.45); display: flex; align-items: center; justify-content: center; z-index: 100; padding: 24px; }
    .preview-box { background: var(--gh-cream-soft); border: 1px solid rgba(124,185,168,.4); border-radius: 22px; box-shadow: var(--gh-shadow-lg); width: min(960px, 100%); max-height: 90vh; display: flex; flex-direction: column; overflow: hidden; }
#loginMask .preview-box { width: min(480px, 100%); }
    .preview-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 14px 18px; border-bottom: 1px solid rgba(124,185,168,.3); }
    .preview-head .file-name { flex: 1 1 auto; min-width: 0; }
    .preview-head .row { flex: 0 0 auto; white-space: nowrap; }
    .preview-body { padding: 18px; overflow: auto; flex: 1; }
    .preview-body img, .preview-body video { max-width: 100%; max-height: 70vh; display: block; margin: 0 auto; border-radius: 16px; box-shadow: var(--gh-shadow-md); -webkit-user-drag: none; user-select: none; }
    .preview-body .audio-player { display: flex; align-items: center; gap: 12px; width: 100%; margin: 4px 0; padding: 10px 14px; background: var(--gh-sky); border: 1px solid rgba(124,185,168,.4); border-radius: 16px; box-sizing: border-box; }
    .preview-body .ap-toggle { flex: 0 0 auto; width: 38px; height: 38px; border: 0; border-radius: 50%; background: var(--gh-sage); color: #fff; font-size: 14px; cursor: pointer; line-height: 1; box-shadow: var(--gh-shadow-sm); }
    .preview-body .ap-track { position: relative; flex: 1 1 auto; height: 8px; background: #cfe3dc; border-radius: 6px; cursor: pointer; }
    .preview-body .ap-fill { position: absolute; left: 0; top: 0; bottom: 0; width: 0%; background: var(--gh-sage); border-radius: 6px; }
    .preview-body .ap-knob { position: absolute; top: 50%; left: 0%; width: 14px; height: 14px; border-radius: 50%; background: var(--gh-sage-deep); border: 2px solid #fff; transform: translate(-50%, -50%); box-shadow: 0 1px 3px rgba(79,140,120,.5); pointer-events: none; }
    .preview-body .ap-time { flex: 0 0 auto; font-size: 12px; color: var(--gh-sage-deep); font-variant-numeric: tabular-nums; }
    .preview-body pre { white-space: pre-wrap; word-break: break-all; font-size: 13px; line-height: 1.7; margin: 0; background: var(--gh-cream); padding: 14px; border-radius: 14px; }
    .card-surface {
      background: var(--gh-cream);
      border: 1px solid rgba(124,185,168,.4);
      border-radius: 18px;
      box-shadow: var(--gh-shadow-md);
      overflow: visible;
    }
    table { width: 100%; border-collapse: separate; border-spacing: 0; background: transparent; border-radius: 18px; table-layout: fixed; }
    thead th { background: rgba(244,228,188,.95); color: var(--gh-ink-soft); font-weight: 700; font-size: 13px; padding: 12px 14px; border-bottom: 1px solid rgba(124,185,168,.3); text-align: center; vertical-align: middle; }
    tbody td { text-align: center; padding: 12px 14px; border-bottom: 1px solid rgba(124,185,168,.18); font-size: 14px; background: transparent; }
    tbody tr { transition: background .2s ease-out; }
    tbody tr:hover td { background: rgba(216,236,236,.5); }
    tbody tr:last-child td { border-bottom: 0; }
    .col-name { width: auto; }
    td.col-name { text-align: left; }
    .col-check { width: 40px; text-align: center; }
    td.col-check, th.col-check { text-align: center; vertical-align: middle; }
    .col-ops { width: 340px; text-align: center; vertical-align: middle; }
    td.col-ops { text-align: right; }
    .name { display: inline-flex; align-items: center; gap: 10px; min-width: 0; max-width: 100%; }
    .file-icon { width: 30px; height: 30px; flex: 0 0 30px; object-fit: contain; }
    .file-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
    .muted { color: var(--gh-ink-soft); font-size: 12px; }
    .actions { display: flex; gap: 6px; justify-content: flex-end; }
    .status { min-height: 20px; font-size: 13px; color: var(--gh-ink-soft); margin-top: 12px; white-space: pre-wrap; }
    .message-toasts {
      position: fixed; top: 76px; left: 50%; z-index: 350; display: grid; gap: 10px;
      transform: translateX(-50%);
      width: min(390px, calc(100vw - 36px)); pointer-events: none;
    }
    .message-toast {
      display: flex; align-items: flex-start; gap: 12px; padding: 13px 14px;
      border: 1px solid rgba(124,185,168,.55); border-radius: 16px;
      background: rgba(250,245,235,.97); color: var(--gh-ink); box-shadow: var(--gh-shadow-lg);
      font-size: 13px; line-height: 1.55; white-space: pre-wrap; animation: message-toast-in .18s ease-out;
    }
    .message-toast[hidden] { display: none; }
    .message-toast.ok { border-color: rgba(79,140,120,.6); }
    .message-toast.error { border-color: rgba(181,86,75,.65); background: rgba(251,240,238,.98); }
    .message-toast-text { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; }
    @keyframes message-toast-in { from { opacity: 0; transform: translateY(-8px); } to { opacity: 1; transform: translateY(0); } }
    .drop-overlay {
      position: fixed; inset: 0; z-index: 300; display: flex; align-items: center; justify-content: center;
      padding: 24px; background: rgba(58,50,38,.35); backdrop-filter: blur(3px);
      opacity: 0; visibility: hidden; pointer-events: none; transition: opacity .18s ease-out, visibility .18s ease-out;
    }
    .drop-overlay.active { opacity: 1; visibility: visible; }
    .drop-overlay-card {
      width: min(520px, 100%); padding: 36px 24px; border: 2px dashed var(--gh-sage-deep);
      border-radius: 24px; background: rgba(250,245,235,.96); box-shadow: var(--gh-shadow-lg);
      color: var(--gh-ink); text-align: center; font-size: 18px; font-weight: 700;
    }
    .drop-overlay-card .muted { display: block; margin-top: 8px; font-weight: 500; }
    .pager { display: flex; gap: 10px; align-items: center; justify-content: center; padding: 16px 0 4px; flex-wrap: wrap; }
    .pager .muted { min-width: 96px; text-align: center; }
    .page-size-label { font-size: 12px; color: var(--gh-ink-soft); display: inline-flex; align-items: center; gap: 4px; }
    .error { color: var(--gh-danger); }
    .ok { color: var(--gh-sage-deep); }
    .row { display: flex; gap: 8px; align-items: center; }
    .resolve-fab {
      position: fixed; right: 22px; bottom: 22px; width: 56px; height: 56px; border-radius: 50%;
      border: none; background: var(--gh-sage); color: #fff;
      box-shadow: 0 8px 24px rgba(124,185,168,.45); cursor: pointer; z-index: 60;
      display: flex; align-items: center; justify-content: center; padding: 0;
      transition: all .3s ease-out;
    }
    .resolve-fab:hover { background: var(--gh-sage-deep); transform: translateY(-2px); box-shadow: 0 12px 30px rgba(124,185,168,.55); }
    .resolve-fab:active { transform: scale(.96); }
    .detail-table { width: 100%; border-collapse: separate; border-spacing: 0; }
    .detail-table th { width: 120px; background: var(--gh-sky); color: var(--gh-ink-soft); font-weight: 700; text-align: left; padding: 10px 14px; border-bottom: 1px solid rgba(124,185,168,.25); }
    .detail-table td { padding: 10px 14px; border-bottom: 1px solid rgba(124,185,168,.18); }
    .detail-table tr:last-child th, .detail-table tr:last-child td { border-bottom: 0; }
    .share-link-row { display: flex; gap: 8px; align-items: center; margin-bottom: 6px; }
    .share-link-row input { flex: 1; min-width: 0; }
    .share-link-row button { flex: 0 0 auto; white-space: nowrap; }
    .gh-input { width: 100%; height: 38px; border: 1px solid rgba(124,185,168,.4); border-radius: 14px; padding: 0 12px; background: var(--gh-cream-soft); color: var(--gh-ink); font-size: 13px; }
    .gh-input + button.primary, .gh-input + button { flex: 0 0 auto; white-space: nowrap; }
    .gh-input:focus { outline: none; box-shadow: 0 4px 16px rgba(124,185,168,.25); }
    .login-fields input { width: 100%; height: 38px; padding: 0 12px; border: 1px solid rgba(124,185,168,.4); border-radius: 14px; background: var(--gh-cream-soft); color: var(--gh-ink); min-width: 0; font-size: 14px; }
    .login-fields input:focus { outline: none; box-shadow: 0 4px 16px rgba(124,185,168,.25); }
    @media (max-width: 760px) {
      main { margin: 12px auto; padding: 0 12px; }
      .message-toasts { top: 70px; width: calc(100vw - 24px); }
      .toolbar-actions { width: 100%; margin-left: 0; }
      .path { width: 100%; }
      .list-head { top: 60px; }
      header { padding: 0 12px; }
      .nav-token input { width: 120px; }
      /* collapse action buttons into a single 操作 dropdown */
      .inline-actions { display: none; }
      .ops-wrap { display: inline-flex; }
      .col-hide-mobile { display: none; }
      td.col-ops, th.col-ops { width: 64px; }
      td.col-ops { text-align: right; }
    }
    @media (prefers-reduced-motion: reduce) {
      * { transition: none !important; animation: none !important; }
    }
  </style>
</head>
<body>
<header>
  <div class="brand">
    <img class="logo" src="https://p0.meituan.net/content/87328b02a98f26db5aa4adba8d937d60735354.png" alt="盼云">
    <h1>盼云</h1>
  </div>
  <div class="nav-token">
    <input id="token" type="password" autocomplete="off" placeholder="请输入访问密码">
    <button id="loginCloudBtn" class="primary" style="display:none">云盘登录</button>
  </div>
</header>
<main>
  <section>
    <div class="list-head">
      <div class="toolbar">
        <span id="pathText" class="path"></span>
        <span class="toolbar-actions">
          <button id="mkdirToolbarBtn">新建文件夹</button>
          <button id="reloadBtn">刷新</button>
          <button id="uploadBtn" class="primary" title="点击选择文件；也可拖动文件到页面或按 Ctrl+V 粘贴上传，文件将上传到当前目录" aria-label="上传文件，支持拖放和 Ctrl+V 粘贴上传">上传</button>
          <button id="backBtn">返回</button>
        </span>
      </div>
      <div id="bulkBar" class="bulk-bar" style="display:none">
        <span id="bulkCount" class="muted"></span>
        <div class="actions" style="position:relative">
          <button id="bulkDownload">批量下载</button>
        </div>
        <div class="actions" style="position:relative">
          <button id="bulkShare">批量分享</button>
          <div class="share-menu" id="bulkShareMenu" style="display:none">
            <button data-bulk-share-day="1">1 天</button>
            <button data-bulk-share-day="7">7 天</button>
            <button data-bulk-share-day="30">30 天</button>
            <button data-bulk-share-day="0">永久</button>
          </div>
        </div>
        <button id="bulkMove">批量移动</button>
        <button id="bulkDelete" class="danger">批量删除</button>
        <button id="bulkClear">取消选择</button>
      </div>
    </div>
    <div class="card-surface">
    <table>
      <thead><tr><th class="col-check"><input type="checkbox" id="selectAll"></th><th class="col-name">名称</th><th class="col-hide-mobile">大小</th><th class="col-hide-mobile">时间</th><th class="col-ops">操作</th></tr></thead>
      <tbody id="fileRows"><tr><td colspan="5" class="muted">加载中</td></tr></tbody>
    </table>
    </div>
    <div id="pager" class="pager">
      <button id="pagePrev">上一页</button>
      <span id="pageInfo" class="muted"></span>
      <button id="pageNext">下一页</button>
      <label class="page-size-label">每页
        <select id="pageSizeSel">
          <option value="20" selected>20</option>
          <option value="50">50</option>
          <option value="100">100</option>
        </select>
      </label>
    </div>
    <input id="fileInput" type="file" multiple hidden>
  </section>
</main>
<div id="messageToasts" class="message-toasts" aria-live="polite" aria-atomic="false">
  <div id="status" class="message-toast" role="status" hidden></div>
  <div id="uploadStatus" class="message-toast" role="status" hidden></div>
</div>
<div id="dropOverlay" class="drop-overlay" aria-hidden="true">
  <div class="drop-overlay-card">
    松开鼠标上传文件
    <span id="dropTargetText" class="muted"></span>
  </div>
</div>
<div id="previewMask" class="preview-mask" style="display:none">
  <div class="preview-box">
    <div class="preview-head">
      <span id="previewName" class="file-name"></span>
      <div class="row">
        <a id="previewDownload" class="abtn" rel="noreferrer" target="_blank">下载</a>
        <button id="previewClose" class="abtn">关闭</button>
      </div>
    </div>
    <div id="previewBody" class="preview-body"></div>
  </div>
</div>
<div id="pickerMask" class="picker-mask" style="display:none">
  <div class="picker-box">
    <div class="picker-head">
      <span id="pickerTitle">选择目标文件夹</span>
      <button id="pickerClose" class="abtn">关闭</button>
    </div>
    <div class="picker-path" id="pickerPath"></div>
    <div class="picker-actions">
      <button id="pickerSelectHere" class="primary">选择当前目录</button>
    </div>
    <div class="picker-list" id="pickerList"></div>
  </div>
</div>
<div id="detailMask" class="preview-mask" style="display:none">
  <div class="preview-box">
    <div class="preview-head">
      <span id="detailTitle" class="file-name"></span>
      <button id="detailClose" class="abtn">关闭</button>
    </div>
    <div id="detailBody" class="preview-body"></div>
  </div>
</div>
<div id="shareResultMask" class="preview-mask" style="display:none">
  <div class="preview-box">
    <div class="preview-head">
      <span id="shareResultTitle" class="file-name">分享</span>
      <button id="shareResultClose" class="abtn">关闭</button>
    </div>
    <div id="shareResultBody" class="preview-body"></div>
    <div id="shareResultStatus" class="status" style="margin:0;padding:10px 16px;border-top:1px solid #eef1f5;min-height:18px"></div>
  </div>
</div>
<div id="loginMask" class="preview-mask" style="display:none">
  <div class="preview-box">
    <div class="preview-head">
      <span class="file-name">联通云盘登录</span>
      <button id="loginClose" class="abtn">关闭</button>
    </div>
    <div class="preview-body">
      <div id="loginStatus" class="muted" style="margin-bottom:12px"></div>
      <div class="row" style="margin-bottom:10px">
        <input id="loginPhone" type="tel" inputmode="numeric" autocomplete="off" placeholder="手机号" class="gh-input">
        <button id="loginSendCode" class="primary">发送验证码</button>
      </div>
      <div class="row" style="margin-bottom:12px">
        <input id="loginCode" type="text" inputmode="numeric" autocomplete="off" placeholder="短信验证码" class="gh-input">
        <button id="loginVerify" class="primary">登录</button>
      </div>
      <div id="loginHint" class="muted">输入手机号，点击发送验证码，验证码会通过短信发送到该手机号。</div>
    </div>
    <div id="loginStatusBar" class="status" style="margin:0;padding:10px 16px;border-top:1px solid #eef1f5;min-height:18px"></div>
  </div>
</div>
<button id="resolveFab" class="resolve-fab" title="沃盘直链解析" aria-label="沃盘直链解析">
  <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
</button>
<div id="resolveMask" class="preview-mask" style="display:none">
  <div class="preview-box">
    <div class="preview-head">
      <span class="file-name">沃盘直链解析</span>
      <button id="resolveClose" class="abtn">关闭</button>
    </div>
    <div class="preview-body">
      <div class="row" style="margin-bottom:12px">
        <input id="resolveInput" type="text" autocomplete="off" placeholder="请输入分享链接" class="gh-input">
        <button id="resolveExtract" class="primary">提取</button>
      </div>
      <div class="row" style="margin-bottom:12px">
        <input id="resolveResult" type="text" readonly placeholder="解析后的下载直链" class="gh-input">
        <button id="resolveCopy" class="primary">复制</button>
      </div>
      <div id="resolveHint" class="muted">粘贴沃盘分享短链（形如 https://pan.wo.cn/s/XXXX），点击提取即可获取下载直链，无需手动输入提取码。</div>
    </div>
    <div id="resolveStatus" class="status" style="margin:0;padding:10px 16px;border-top:1px solid #eef1f5;min-height:18px"></div>
  </div>
</div>
<script>
const state = { stack: [{ id: '0', name: '根目录' }], files: [], page: 0, pageSize: 20, hasMore: false, loading: false, uploading: false };
const $ = (id) => document.getElementById(id);
const FILE_ICONS = {
  image: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAgAAAAIACAYAAAD0eNT6AABsfUlEQVR4Ae3AA6AkWZbG8f937o3IzKdyS2Oubdu2bdu2bdu2bWmMnpZKr54yMyLu+Xa3anqmhztr1a9y1VVXXXXVVVf9f0Plqquuuuqqq676/4bKVVddddVVV131/w2Vq6666qqrrrrq/xsqV1111VVXXXXV/zdUrrrqqquuuuqq/2+oXHXVVVddddVV/99Queqqq6666qqr/r+hctVVV1111VVX/X9D5aqrrrrqqquu+v+GylVXXXXVVVdd9f8Nlauuuuqqq6666v8bKlddddVVV1111f83VK666qqrrrrqqv9vqFx11VVXXXXVVf/fULnqqquuuuqqq/6/oXLVVVddddVVV/1/Q+Wqq6666qqrrvr/hspVV1111VVXXfX/DZWrrrrqqquuuur/GypXXXXVVVddddX/N1Suuuqqq6666qr/b6hcddVVV1111VX/31C56qqrrrrqqqv+v6Fy1VVXXXXVVVf9f0Plqquuuuqqq676/4bKVVddddVVV131/w2Vq6666qqrrrrq/xsqV1111VVXXXXV/zdUrrrqqquuuuqq/2+oXHXVVVddddVV/99Queqqq6666qqr/r+hctVVV1111VVX/X9D5aqrrrrqqquu+v+GylVXXXXVVVdd9f8Nlauuuuqqq6666v8bKlddddVVV1111f83VK666qqrrrrqqv9vqFx11VVXXXXVVf/fULnqqquuuuqqq/6/oXLVVVddddVVV/1/Q+Wqq6666qqrrvr/hspVV1111VVXXfX/DZWrrrrqqquuuur/GypXXXXVVVddddX/N1Suuuqqq6666qr/b6hcddVVV1111VX/31D5f+DVXu3VtifpkY54lOxH234Y0jHDpmAbOA5sAjOuuuqqq676v2wNHACXDPuCQ+xLkp5q6QnKfOKi1if+9m//9gH/tyH+D3q5V33Vh5VSXgf7dZBeA7iZq6666qqrrnrR3Yb9+0T8pjN/689+//efxv8tiP8b4pVf/dVfM6V3A94AeBBXXXXVVVdd9R/nVsGvJfzAn/3e7/0uYP53Q/wv9qqv+qoPmiLeGekDgYdy1VVXXXXVVf/57kD6ATK/809///efxP9OiP+FXuE1XuP1BJ8KvC5XXXXVVVdd9d/nN5C+8E9/93d/k/9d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iP+FXvnVX/21LX2a4fW56qqrrrrqqv8u9m9Z+oI/+73f+w3+d0H8L/Zyr/7qtxR4F6T3Bx7OVVddddVVV/3nuwPpB8j8zj/9/d9/Ev87If5v0Cu+1mu9OpnvCrwB8DCuuuqqq6666j/O07B/zRE/+Ge/+7u/B5j/3RD/B73qq77qg1rE6yK9ruE1gAdx1VVXXXXVVS+6ZwC/L/s3Vetv/vFv//at/N+C+H/gJd/wDTf71eqRxX6UpUdjPxxph8wtpB3gGLAFzLjqqquuuur/sjVwAFzC3iPiAHsP6SmynyB40tFi8cS//dVfPeT/NsRVV1111VVXXfX/DZWrrrrqqquuuur/GypXXXXVVVddddX/N1Suuuqqq6666qr/b6hcddVVV1111VX/31C56qqrrrrqqqv+v6Fy1VVXXXXVVVf9f0Plqquuuuqqq676/4bKVVddddVVV131/w2Vq6666qqrrrrq/xsqV1111VVXXXXV/zdUrrrqqquuuuqq/2+oXHXVVVddddVV/99Queqqq6666qqr/r+hctVVV1111VVX/X9D5aqrrrrqqquu+v+GylVXXXXVVVdd9f8Nlauuuuqqq6666v8bKlddddVVV1111f83VK666qqrrrrqqv9vqFx11VVXXXXVVf/fULnqqquuuuqqq/6/oXLVVVddddVVV/1/Q+Wqq6666qqrrvr/hspVV1111VVXXfX/DZWrrrrqqquuuur/GypXXXXVVVddddX/N1Suuuqqq6666qr/b6hcddVVV1111VX/31C56qqrrrrqqqv+v6Fy1VVXXXXVVVf9f0Plqquuuuqqq676/4bKVVddddVVV131/w2Vq6666qqrrrrq/xsqV1111VVXXXXV/zdUrrrqqquuuuqq/2+oXHXVVVddddVV/99Queqqq6666qqr/r+hctVVV1111VVX/X9D5aqrrrrqqquu+v+GylVXXXXVVVdd9f8Nlauuuuqqq6666v8bKlddddVVV1111f83VK666qqrrrrqqv9vqFx11VVXXXXVVf/fULnqqquuuuqqq/6/oXLVVVddddVVV/1/wz8Cbucv7VgOi1oAAAAASUVORK5CYII=',
  folder: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAgAAAAIACAYAAAD0eNT6AABA2klEQVR4Ae3AA6AkWZbG8f937o3IzKdyS2Oubdu2bdu2bdu2bWmMnpZKr54yMyLu+Xa3anqmhztr1a9y1VVXXXXVVVf9f0Plqquuuuqqq676/4bKVVddddVVV131/w2Vq6666qqrrrrq/xsqV1111VVXXXXV/zdUrrrqqquuuuqq/2+oXHXVVVddddVV/99Queqqq6666qqr/r+hctVVV1111VVX/X9D5aqrrrrqqquu+v+GylVXXXXVVVdd9f8Nlauuuuqqq6666v8bKlddddVVV1111f83VK666qqrrrrqqv9vqFx11VVXXXXVVf/fULnqqquuuuqqq/6/oXLVVVddddVVV/1/Q+Wqq6666qqrrvr/hspVV1111VVXXfX/DZWrrrrqqquuuur/GypXXXXVVVddddX/N1Suuuqqq6666qr/b6hcddVVV1111VX/31C56qqrrrrqqqv+v6Fy1VVXXXXVVVf9f0Plqquuuuqqq676/4bKVVddddVVV131/w2Vq6666qqrrrrq/xsqV1111VVXXXXV/zdUrrrqqquuuuqq/2+oXHXVVVddddVV/99Queqqq6666qqr/r+hctVVV1111VVX/X9D5aqrrrrqqquu+v+GylVXXXXVVVdd9f8Nlauuuuqqq6666v8bKlddddVVV1111f83VK666qqrrrrqqv9vqFx11VVXXXXVVf/fULnqqquuuuqqq/6/oXLVVVddddVVV/1/Q+Wqq6666qqrrvr/hspVV1111VVXXfX/DZWrrrrqqquuuur/GypXXXXVVVddddX/N1Suuuqqq6666qr/b6hcddVVV1111VX/31C56qqrrrrqqqv+v6Hy3+gd3uEdzvR9/zKZ+aiIeLTtRwLXApvACWAT6LnqqhdsJWkXuGh7F7gL+Hvbfyfpbx/5yEc+9bM/+7OTq6666qqrHgjxX+gd3uEdFrXW1wdeV9LrAi8BiKuu+s9zCPwO8KuttV/9kR/5kcdz1VVXXXUV4j+f3vVd3/U1gPcE3gHY4aqr/vvcDvws8L0/+IM/+KdcddVVV/3/hPhP8iZv8iaz48ePv7ekTwAexlVX/c/zBEnf21r7/h/+4R++nauuuuqq/z8Q/8He4R3eYdF13Qfb/jhJN3LVVf/zNeDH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b73ne77njbxoCK666qr/d07tLHjLV3sEX/rBr8vnvd9r8Uav+FBOH9vg/4IXe/Bp3vX1X4yrrvp/6EHTNP3Se7/3ex/nX0blqquu+n/toTcc56E3HOc93+gluPv8AX/71Pv4u6ed5fHPOMdqmPjfIkK8wcs/hHd9/RejluCqq/6feolhGH76Az/wA9/gW7/1W0deMCpXXXXVVc90/aktrj+1xRu94kOx4b7dQ55xzyXuOLvP7fftsXuw4nA1crgcOVwNjFPy32neV04fW/ASD72G136ZW7jpzA5XXXUVr3VwcPDFwMfxglG56qqrrno+JLj2xCbXntjkFR/DVVf9n/MDn/FW/GeaWrIeG3uHa87uHnHX+QOefPsFHveMc+wdrvlP9jHv8i7v8ns/9EM/9NM8f1Suuuqqq6666qr/cLUEtQSb847rT23xkg+7hjd+xYdim6fetcvv/+3t/NE/3MnBcuA/gSR957u/+7v/yfd///ffzfOictVVV1111VVX/ZeRxMNvPMHDbzzBO7/eY/nNv7yVX/ijp7J7sOI/2InM/BrgHXleBFddddVVV1111X+LeV9501d+OF/1Ea/P277mo6gl+A/2Du/6ru/6Vjwvgquuuuqqq6666r9VXwtv91qP5rPf5zW49uQm/8G+8gM/8AM7nhPBVVddddVVV131P8JDrj/O57/fa/Gyj7yO/0APPTw8fD+eE8FVV1111VVXXfU/xsa842Pe4RV5nZd5EP9RbH/mB37gB27wbARXXXXVVVddddX/KBHi/d7spXitl76F/yDXHx4evifPRnDVVVddddVVV/2PI4n3e7OX4mUecS3/ETLzw3g2gquuuuqqq6666n+kEsGHv+3Lc/2pLf69JL34u7zLu7wWVxBcddVVV1111VX/Y837yoe+9ctRIvj3kvR+XEFw1VVXXXXVVVf9j/bQG47zhq/wEP4DvMU7vMM79ADBVVddddVVV131P97bv/ajOb4159/peN/3rw0QXHXVVVddddVV/+PN+8qbvNJD+Q/wVgDBVVddddVVV131v8Lrv/xD2Jx3/HvYfg2A4Kqrrrrqqquu+l9h3lde5cVv4t/pxd7hHd7hWHDVVVddddVVV/2v8RoveTP/TtH3/SsFV1111VVXXXXV/xoPu+E4xzZn/HvYfrHgqquuuuqqq676X0MSj3nwaf6dHhpcddVVV1111VX/qzz8xhP8Oz2sctVVV1111VVX/a9y/akt/p1uqVx11VVXXXXVVf+rXHdyk3+nncpVV1111VVXXfW/yua8599ps3LVVVddddVVV/2vMu8L/05blauuuuqqq6666n+Vrhb+nfrKVVddddVVV131/w2Vq6666qqrrrrq/xsqV1111VVXXXXV/zdUrrrqqquuuuqq/2+oXHXVVVddddVV/99Queqqq6666qqr/r+hctVVV1111VVX/X9D5aqrrrrqqquu+v+GylVXXXXVVVdd9f8Nlauuuuqqq6666v8bKlddddVVV1111f83VK666qqrrrrqqv9vqFx11VVXXXXVVf/fULnqqquuuuqqq/6/oXLVVVddddVVV/1/Q+Wqq6666qqrrvr/hspVV1111VVXXfX/DZWrrrrqqquuuur/GypXXXXVVVddddX/N1Suuuqqq6666qr/b6hcddVVV1111VX/31C56qqrrrrqqqv+v6Fy1VVXXXXVVVf9f0Plqquuuuqqq676/4bKVVddddVVV131/w2Vq6666qqrrrrq/xsqV1111VVXXXXV/zdUrrrqqquuuuqq/2+oXHXVVVddddVV/99Queqqq6666qqr/r+hctVVV1111VVX/X9D5aqrrrrqqquu+v+GylVXXXXVVVdd9f8Nlauuuuqqq6666v8bKlddddVVV1111f83VK666qqrrrrqqv9vqFx11VVXXXXVVf/fULnqqquuuuqqq/6/oXLVVVddddVVV/1/Q+Wqq6666qqrrvr/hspVV1111VVXXfX/DZWrrrrqqquuuur/GypXXXXVVVddddX/N1Suuuqqq6666qr/b6hcddVVV1111VX/31C56qqrrrrqqqv+v6Fy1VVXXXXVVVf9f0Plqquuuuqqq676/4bKVVddddVVV131/w2Vq6666qqrrrrq/xsqV1111VVXXXXV/zdUrrrqqquuuuqq/2+oXHXVVVddddVV/99Queqqq6666qqr/r+hctVVV1111VVX/X9D5aqrrrrqqquu+v+GylVXXXXVVVdd9f8Nlauuuuqqq6666v8bKlddddVVV1111f83VK666qqrrrrqqv9vqFx11VVXXXXVVf/fULnqqquuuuqqq/6/oXLVVVddddVVV/1/Q+Wqq6666qqrrvr/hspVV1111VVXXfX/DZWrrrrqqquuuur/GypXXXXVVVddddX/N1Suuuqqq6666qr/b6hcddVVV1111VX/31C56qqrrrrqqqv+v6Fy1VVXXXXVVVf9f0Plqquuuuqqq676/4bKVVddddVVV131/w2Vq6666qqrrrrq/xsqV1111VVXXXXV/zdUrrrqqquuuuqq/2+oXHXVVVddddVV/99Queqqq6666qqr/r+hctVVV1111VVX/X9D5aqrrrrqqquu+v+GylVXXXXVVVdd9f8Nlauuuuqqq6666v8bKlddddVVV1111f83VK666qqrrrrqqv9vqFx11VVXXXXVVf/fULnqqquuuuqqq/6/oXLVVVddddVVV/1/Q+Wqq6666qqrrvr/hspVV1111VVXXfX/DZWrrrrqqquuuur/GypXXXXVVVddddX/N1Suuuqqq6666qr/b6hcddVVV1111VX/31C56qqrrrrqqqv+v6Fy1VVXXXXVVVf9f0Plqquuuuqqq676/4bKVVddddVVV131/w2Vq6666qqrrrrq/xsqV1111VVXXXXV/zdUrrrqqquuuuqq/2+oXHXVVVddddVV/99Queqqq6666qqr/r+hctVVV1111VVX/X9D5aqrrrrqqquu+v+GylVXXXXVVVdd9f8Nlauuuuqqq/7faDb3jY37xgbANV3h2q4S4qr/X6hcddVVV131f95BS37+4iG/femI/ZY80E4JXvf4Bm92fJONElz1/wKVq6666qqr/s+y4ff3l/zg2T32WvL87LXkp88f8Ou7R7zNyS3e6MQm4qr/46hcddVVV131f9Ktq5HvObvHk5YDL4qDlnzf2T3+YH/J+1xzjIfOO676P4vKVVddddVV/6ccpfnxc/v82qVD0vyrPW018pm3nePVdha8x5kdtkpw1f85VK666qqrrvo/wYbf31/yg2f32GvJv4eB399b8teHa97m5BZvdGITcdX/IVSuuuqqq676X+8Z65Hvvm+PJy0H/iMdtOT7zu7xB/tL3ueaYzx03nHV/wlUrrrqqquu+l/rKM2Pn9vn1y4dkuY/zdNWI5952zlebWfBe5zZYasEV/2vRuWqq6666qr/dWz4/f0lP3h2j72W/Fcw8Pt7S/76cM3bnNzijU5sIq76X4rKVVddddVV/6s8Yz3y3fft8aTlwH+Hg5Z839k9/mB/yftcc4yHzjuu+l+HylVXXXXVVf8rHKX58XP7/NqlQ9L8t3vaauQzbzvHq+0seI8zO2yV4Kr/NahcddVVV131P5oNv7+/5AfP7rHXkv9JDPz+3pK/PlzzNie3eKMTm4ir/hegctVVV1111f9Yz1iPfPd9ezxpOfA/2UFLvu/sHn+wv+R9rjnGQ+cdV/2PRuWqq6666qr/cY7S/Pi5fX7t0iFp/td42mrkM287x6vtLHiPMztsleCq/5GoXHXVVVf9P9XVYJySf6ujNBsh/iPZ8Pv7S37w7B57LfnfyMDv7y3568M1b3Nyizc6sYn4j3XYkn+Pvhb+n6Ny1VVXXfX/1Oa8Z/dgxb/VfePEg2cd/1GesR757vv2eNJy4P+Cg5Z839k9/mB/yftcc4yHzjv+o9w7Nv49Nhcd/88RXHXVVVf9P7U57/j3eNzRwH+Ew5Z8932X+PTbzvGk5cD/NU9bjXz27ef53rN7HKX5j/D45cC/x+a84/85gquuuuqq/6dO7sz59/j13UPMv50Nv3PpiI+/9Sy/tntEmv+zms2vXDzk42+9j9/bW2Lzb2bg13cP+fc4dWyD/+cIrrrqqqv+n3roDSf497h3bPzSxUP+LZ6xHvncO87zrfdeYq8l/5WuPbHJJ7zLK/Op7/Fq3Hhmm/9Kl6bkm+/Z5TNvP8fTViP/Fj9/4YD7xsa/x0OvP87/c1Suuuqqq/6fesj1x/n3+uFzezxo1vFiGz0viqM0P3puj9+4dESa/1J9Lbz1azySN33lh9HVAsAXvP9r8/N/9GR+9g+ezDA2/qs8bTXy2bef5/WPb/D2p7bZCPGi+NvDNT92/oB/rwdff4z/56hcddVVV/0/9YibTiCBzb9ZM3zJned559M7vMnxTSSeLwO/e+mIHz63z15L/qu9/KOu5z3e6MU5fWyDB+pq8Dav8She/SVu5vt/9e/58yfezX+VZvMrFw/54/0l73J6h1ffWSCePxt+/uIBP3b+gGbz7xEhHnnTSf6fo3LVVVdd9f/U8a05j3nQaR536zn+PZrhB87u8RuXjnidYxs8dtFzsgaBuHeceOJq5Nd3Dzk7Nv6rXXdyi/d8oxfnpR5+LS/MmeMbfMw7viJ/85T7+J5f/lvuvXjIf5VLU/LN9+zyk+f3ef3jmzxq0XNtV2g2F6bkH47W/NalI+4dG/8RHnPLKXY2Z/w/R+Wqq6666v+xV37sjTzu1nP8R7hnmPihs3v8T9B3hTd/lYfzlq/2SLoavKhe6uHX8GUf+nr82p89jR/77SewGib+q9w3Nn7w7B7/2V71JW7iKgiuuuqqq/4fe6XH3sC8r/xf8vKPup4v+5DX5e1e69F0NfjXKiHe+JUexhd/0Ovw8o+6nv9LNuYdr/iYG7gKKlddddVV/49tLXre8BUews/+wZP53+7aE5u85xu/BC/98Gv5j3Dm+AYf846vyD/ceo7v+eW/5c6z+/xv94av8BA2Zh1XQXDVVVdd9f/cm73Kw5n3lf+t+q7wtq/5KL7kg1+Xl374tfxHe7EHn+aLPvB1eI83fHHmfeV/q3lfeeNXfBhXXUZw1VVXXfX/3Nai521f81H8b/Tyj7qeL/uQ1+XtXuvRdDX4z1JCvPErPYwv+eDX4eUfdT3/G73daz2K7Y2eqy6jctVVV111FW/6yg/nL554N0+8/QL/G1x7cpP3fKOX4KUffi3/lU4f2+Bj3vEV+Yenn+V7fuXvuPPsPv8bPPLmk7zxKz6Mq56F4KqrrrrqKiT4gLd4GeZ95X+yvhbe4bUfzZd80Ovw0g+/lv8uL/aQM3zB+78W7/Daj6Gvhf/JFrPKB7/lyxIhrnoWgquuuuqqqy67/tQWH/uOr0gtwf9EL/OIa/nSD3ld3vo1HkVXC//dulp469d4JF/54a/Pq7/EzfxPVEJ81Nu/Itee3OSq50Bw1VVXXXXVs7zYQ87wgW/xMkjif4prT27yCe/yynz8O78yZ45v8D/Nie05H/LWL8unvvurcuOZbf6nkMT7v/lL8xIPPcNVz4PKVVddddVVz+HVXuImxtb4zl/4G1qa/y59LbzVqz+CN3uVh9PVwv90L/aQM3zB+78Wv/BHT+Fnfv/JDFPjv0sJ8X5v9tK85kvdwlXPF5Wrrrrqqquex2u/9IM4c3yTr/6xP+VoNfJf7WUecS3v9cYvyZnjG/xv0tXCW7/Go3itl34QP/wbj+P3/+52/qvN+8pHvt0r8FIPv4arXiAqV1111VVXPV8v9uDTfO77vibf+nN/xZNuv8B/hetObvGeb/QSvNTDr+F/sxPbcz7krV+WV33xG/neX/l77rlwwH+FR91yig98i5fmupNbXPVCUbnqqquuuuoFuv7UFp/5Xq/Br/zpU/mx334Cq2HiP8PGvOPNX+XhvOkrP4yuFv6veKmHX8sXP/g0v/jHT+Xn/+gpHK1G/jPM+8o7vs5jeMNXeCgSV/3LqFx11VVXXfVCSfDGr/QwXv0lb+ZX/vRp/OqfPZ2D5cB/hHlfeYOXfwhv8WqPYHPe8X9RVwtv9eqP5I1e8aH82p8/nZ/9gydztBr5jzDvK6/10rfwlq/2CI5vzbnqRUblqquuuuqqF8nWouftXuvRvNmrPJw/ftyd/Nnj7+bvn36WqSX/GiXESzz0Gl7lxW7k5R99PfO+8v/BvK+8xas+gtd7uQfzp4+/iz/4uzt4/DPOYfOvEiEe86DTvNJjbuBVXuxGNuYdV/2rUbnqqquuuupfZd5XXvulH8Rrv/SDOFqNPPmOi9x23yVuu3eP+y4eshomVkNjnBrbGz1bi57jW3MecsNxHnLdMR5y/XE25h3/X23MOl77pR/Ea7/0g7h0uObJd1zg6Xdf4ql3XuDi/orD1cjhasQ2m/OezXnH6eMbPPi6Yzz4umM8+pZT7GzOuOrfhcpVV1111VX/Zhvzjpd6+DW81MOv4ap/vWObM17+Udfz8o+6nqv+S1G56qqrrrrqqqv+v6Fy1VVXXXXVVVf9f0Plqquuuuqqq676/4bKVVddddVVV131/w2Vq6666qqrrrrq/xsqV1111VVXXXXV/zdUrrrqqquuuuqq/2+oXHXVVVddddVV/99Queqqq6666qqr/r+hctVVV1111VVX/X9D5aqrrrrqqquu+v+GylVXXXXVVVdd9f8Nlauuuuqqq6666v8bKlddddVVV1111f83VK666qqrrrrqqv9vqFx11VVXXXXVVf/fULnqqquuuuqqq/6/oXLVVVddddVVV/1/Q+Wqq6666qqrrvr/hspVV1111VVXXfX/DZWrrrrqqquuuur/GypXXXXVVVddddX/N1Suuuqqq6666qr/b6hcddVVV1111VX/31C56qqrrrrqqqv+v6Fy1VVXXXXVVVf9f0Plqquuuuqqq676/4bKVVddddVVV131/w2Vq6666qqrrrrq/xsqV1111VVXXXXV/zdUrrrqqquuuuqq/2+oXHXVVVddddVV/99Queqqq6666qqr/r+hctVVV1111VVX/X9D5aqrrrrqqquu+v+GylVXXXXVVVdd9f8Nlauuuuqqq6666v8bKlddddVVV1111f83VK666qqrrrrqqv9vqFx11VVXXfWf5tLhmsfdeo6n3HmRu87tc3b3iL3DNeuxMbXk/7NagllX2Nmcceb4Bjec2uIRN5/ksQ86zc7mjKv+U1G56qqrrrrqP9TBcuAP//4Ofv/v7uCpd17kqudvasnUksPVyN3nD/jbp97HL//p05DEw244zqu/5M28yovdyNai56r/cFSuuuqqq676D3Fxf8Uv/NFT+M2/vJX12Ljq38Y2T7nzIk+58yI//BuP43Vf9sG82as8jONbc676D0Plqquuuuqqf5eWya/92dP5sd9+Aqth4qr/OKth4hf/+Cn8+p8/nTd/1YfzVq/+SGoJrvp3o3LVVVddddW/2T0XDvi6n/hzbr3nElf95xmmxk/+7hP5qyffy0e87ctz7clNrvp3Ibjqqquuuurf5C+eeA+f/u2/w633XOKq/xpPv3uXT/+O3+Evn3QPV/27EFx11VVXXfWv9nt/eztf8+N/xnI9cdV/raPVyFf92J/yW3/1DK76N6Ny1VVXXXXVv8pv/dUz+I5f+Btsc9V/j0zzHb/wN4TEa730LVz1r0Zw1VVXXXXVi+wvnngP3/mLf4NtrvrvZZvv+IW/4a+efC9X/asRXHXVVVdd9SK59+Ih3/Qzf0Gmuep/hpbJ1//kn3P3+QOu+lchuOqqq6666l/U0nztj/8Zy/XEVf+zrIaJb/zpv6BlctWLjOCqq6666qp/0S/9yVO59Z5LXPU/09Pu2uVX/+zpXPUiI7jqqquuuuqFuri/4id/5wlc9T/bj//2E9g9WHHVi4TgqquuuuqqF+oX/ugprMfGVf+zrYaJX/qTp3HVi4TgqquuuuqqF+hgOfCbf3krV/3v8Ot//nQOVyNX/YsIrrrqqquueoH+8O/vYD02rvrfYTVM/NHf38FV/yIqV1111VVXvUC/97e38x/l+uuv59Vf/dV59KMfzalTp+j7nv/PhmHg/PnzPOEJT+D3f//3ufvuu/mP8Ht/ezuv//IP4aoXispVV1111VXP16XDNU+/+xL/XrVW3u7t3o7XfM3XRBJXXdH3Pddffz3XX389r/Var8Xv/u7v8pM/+ZNM08S/x1Pv2mXvcM3O5oyrXiCCq6666qqrnq/H3XoO2/x71Fr5sA/7MF7rtV4LSVz1/EUEr/3ar82HfdiHUWvl38M2j7v1HFe9UARXXXXVVVc9X0+58yL/Xm/3dm/Hox71KK560TzqUY/ibd7mbfj3esqdF7nqhSK46qqrrrrq+br7/AH/Htdffz2v8RqvwVX/Oq/1Wq/F9ddfz7/H3ecPuOqFIrjqqquuuur5uufCAf8er/7qr05EcNW/TkTwaq/2avx73HPhkKteKCpXXXXVVVc9X4fLkX+PRz/60Vz1b/OYxzyGf4/D1cBVLxSVq6666qqrnq/VMPHvcfLkSa76tzl58iT/HquhcdULReWqq6666qrna2rJv8dsNuOqf5vZbMa/xzg1rnqhqFx11VVXXXXVVf/fULnqqquuuuqqq/6/oXLVVVddddVVV/1/Q+Wqq6666qqrrvr/hspVV1111VVXXfX/DZWrrrrqqquuuur/GypXXXXVVVddddX/N1Suuuqqq6666qr/b6hcddVVV1111VX/31C56qqrrrrqqqv+v6Fy1VVXXXXVVVf9f0Plqquuuuqqq676/4bKVVddddVVV131/w2Vq6666qqrrrrq/xsqV1111VVXXXXV/zdUrrrqqquuuuqq/2+oXHXVVVddddVV/99Queqqq6666qqr/r+hctVVV1111VVX/X9D5aqrrrrqqquu+v+GylVXXXXVVVdd9f8Nlauuuuqqq6666v8bKlddddVVV1111f83VK666qqrrrrqqv9vqFx11VVXXXXVVf/fULnqqquuuuqqq/6/oXLVVVddddVVV/1/Q+Wqq6666qqrrvr/hspVV1111VVXXfX/DZWrrrrqqquuuur/GypXXXXVVVddddX/NwRXXXXVVVc9X7UE/x7r9Zqr/m1WqxX/Hl0tXPVCEVx11VVXXfV8zfvKv8eFCxe46t/m4sWL/HvM+8JVLxTBVVddddVVz9fmvOPf4wlPeAJX/ds8/vGP599jc95z1QtFcNVVV1111fN13akt/j1+//d/n8zkqn+dzOQP/uAP+Pe47uQmV71QBFddddVVVz1f15/a4t/j7rvv5nd/93e56l/nd37nd7j77rv597j+1BZXvVAEV1111VVXPV+PuOkE/14/+ZM/yROf+ESuetE84QlP4Cd/8if593rETSe56oUiuOqqq6666vl67INOI4l/j2ma+IZv+AZ+67d+i8zkqucvM/mt3/otvuEbvoHWGv8eEjz2wae56oWictVVV1111fO1sznjYTcc5yl3XuTfY5omfuzHfozf//3f59Ve7dV4zGMew8mTJ5nNZvx/tl6vuXDhAo973OP4wz/8Q+6++27+IzzippNsb/Rc9UJRueqqq6666gV69Ze8mafceZH/CHfffTc//uM/zlX/uV79JW7mqn8RwVVXXXXVVS/Qq7zYjcy6wlX/O8z7yiu/2I1c9S8iuOqqq6666gXaWvS83ss9hKv+d3iDl38Im/OOq/5FBFddddVVV71Qb/YqD2PeV676n20xq7zpKz+Mq14kBFddddVVV71Qx7fmvO1rPoqr/md7+9d6NDubM656kRBcddVVV131L3rjV3oYD7n+OFf9z/SwG0/wBq/wEK56kRFcddVVV131LyohPuJtX56NecdV/7NszDo+4m1fnhLBVS8ygquuuuqqq14k157c5EPe6mUpEVz1P0OJ4MPe9uU4c3yDq/5VCK666qqrrnqRvewjr+P93uylkMRV/70k8QFv8dK89MOv5ap/NSpXXXXVVVf9q7zWS99ChPi2n/srWpqr/utFiPd905fiNV7yZq76N6Fy1VVXXXXVv9prvOTNbC16vvGn/4Kj1chV/3U2Zh0f9rYvx0s//Fqu+jcjuOqqq6666t/kZR5xLV/w/q/FQ284zlX/NR524wm+8ANfm5d++LVc9e9C5aqrrrrqqn+za05s8tnv8xr82p89nR//nSewXE9c9R9v1hXe5jUfxZu+8sMoEVz170blqquuuuqqf5cSwRu/0sN4lRe/iV/4o6fwG39xK6th4qp/v3lfef2XezBv9ioPZ2dzxlX/YahcddVVV131H+LY5ox3ff0X461e/ZH84d/fwe//7e089a5dbHPVi04Sj7jpBK/+Ejfzyi92I5vzjqv+w1G56qqrrrrqP9TmvOMNXv4hvMHLP4S9wzWPu/UcT7nzIned3+e+i0fsHw2shompJf+f1RLM+8r2Rs81Jza48fQOD7/xBI998Gm2N3qu+k9F5aqrrrrqqv80O5szXvnFbuSVX+xGrrrqfxAqV1111VVXXXXV/zdUrrrqqquuuuqq/2+oXHXVVVddddVV/99Queqqq6666qqr/r+hctVVV1111VVX/X9D5aqrrrrqqquu+v+GylVXXXXVVVdd9f8Nlauuuuqqq6666v8bKlddddVVV1111f83VK666qqrrrrqqv9vqFx11VVXXXXVVf/fULnqqquuuuqqq/6/oXLVVVddddVVV/1/Q+Wqq6666qqrrvr/hspVV1111VVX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I21fK2kbOA5sAT1XXXXVVVdd9b/PABwAu7b3Jd0r6YmZ+QRJT6q1/tX3fu/3nue/B+Kqq6666qqrrvr/hspVV1111VVXXfX/DZWrrrrqqquuuur/GypXXXXVVVddddX/N1Suuuqqq6666qr/b6hcddVVV1111VX/31C56qqrrrrqqqv+v6Fy1VVXXXXVVVf9f0Plqquuuuqqq676/4bKVVddddVVV131/w2Vq6666qqrrrrq/xsqV1111VVXXXXV/zdUrrrqqquuuuqq/2+oXHXVVVddddVV/99Queqqq6666qqr/r+hctVVV1111VVX/X9D5aqrrrrqqquu+v+GylVXXXXVVVdd9f8Nlauuuuqqq6666v8bKlddddVVV1111f83VK666qqrrrrqqv9vqFx11VVXXXXVVf/fULnqqquuuuqqq/6/oXLVVVddddVVV/1/Q+Wqq6666qqrrvr/hspVV1111VVXXfX/DZWrrrrqqquuuur/GypXXXXVVVddddX/N1Suuuqqq6666qr/b6hcddVVV1111VX/31C56qqrrrrqqqv+v6Fy1VVXXXXVVVf9f8M/AtsvOsJyZbK2AAAAAElFTkSuQmCC',
  video: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAgAAAAIACAYAAAD0eNT6AABC6klEQVR4Ae3AA6AkWZbG8f937o3IzKdyS2Oubdu2bdu2bdu2bWmMnpZKr54yMyLu+Xa3anqmhztr1a9y1VVXXXXVVVf9f0Plqquuuuqqq676/4bKVVddddVVV131/w2Vq6666qqrrrrq/xsqV1111VVXXXXV/zdUrrrqqquuuuqq/2+oXHXVVVddddVV/99Queqqq6666qqr/r+hctVVV1111VVX/X9D5aqrrrrqqquu+v+GylVXXXXVVVdd9f8Nlauuuuqqq6666v8bKlddddVVV1111f83VK666qqrrrrqqv9vqFx11VVXXXXVVf/fULnqqquuuuqqq/6/oXLVVVddddVVV/1/Q+Wqq6666qqrrvr/hspVV1111VVXXfX/DZWrrrrqqquuuur/GypXXXXVVVddddX/N1Suuuqqq6666qr/b6hcddVVV1111VX/31C56qqrrrrqqqv+v6Fy1VVXXXXVVVf9f0Plqquuuuqqq676/4bKVVddddVVV131/w2Vq6666qqrrrrq/xsqV1111VVXXXXV/zdUrrrqqquuuuqq/2+oXHXVVVddddVV/99Queqqq6666qqr/r+hctVVV1111VVX/X9D5aqrrrrqqquu+v+GylVXXXXVVVdd9f8Nlauuuuqqq6666v8bKlddddVVV1111f83VK666qqrrrrqqv9vqFx11VVXXXXVVf/fULnqqquuuuqqq/6/oXLVVVddddVVV/1/Q+Wqq6666qqrrvr/hspVV1111VVXXfX/DZWrrrrqqquuuur/GypXXXXVVVddddX/N1Suuuqqq6666qr/b6hcddVVV1111VX/31C56qqrrrrqqqv+v6Fy1VVXXXXVVVf9f0Plqquuuuqqq676/4bKVVddddVVV131/w2Vq6666qqrrrrq/xsqV1111VVXXXXV/zdUrrrqqquuuuqq/2+oXHXVVVddddVV/99Queqqq6666qqr/r+hctVVV1111VVX/X9D5aqrrrrqqquu+v+GylVXXXXVVVdd9f8Nlauuuuqqq6666v8bKlddddVVV1111f83VK666qqrrrrqqv9vqFx11VVXXXXVVf/fULnqqquuuuqqq/6/oXLVVVddddVVV/1/Q+Wqq6666qqrrvr/hspVV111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+R3n+O/wDq/0KK666qqrrvqv8ZYv8zD6WvivJvQyN3z2z23wH4Pgqv8QafP391zkv9rxjRkv9+Brueqqq6666r/G1rznlR52Pf8NOsXypfiPQXDVf4hbLx5wOEz8V3vtx9xMCXHVVVddddV/ndd9sZv575DKl+Q/BsFV/yEef98l/ju81mNu5qqrrrrqqv9aL/Oga9lZzPivJvQS/McguOo/xFPP7fFfbXve89BrjnHVVVddddV/rRLiJW85zX89P4r/GARX/Ye4/dIh/9Ve8pYzhMRVV1111VX/9V7y5jP8N3gI/zEIrvoPcfvuIf/VXvLm01x11VVXXfXf4yVvPsN/g1v40R8t/PsRXPUf4p79Jf/VHnzmGFddddVVV/33uP7EJn0t/Bfrbn5cu5Z/P4Kr/kOcP1rzX+3Gk1tcddVVV1313yMkbji+xX81dz7Nvx/BVf9uaXNpOfBfaWvWc2wx46qrrrrqqv8+N57c4r+ap3KKfz8qV/27HQ4Tzea/0qntOVddddVVV/33Or294L9aljzOvx+Vq/7d1lPjv9pG33HVVVddddV/r0Vf+a+m1Ix/PypX/btNaf6rLfrCVVddddVV/702+sp/NYVm/PtRuerfbWzJf7V5V7nqqquuuuq/17yv/FdL0/PvR+WqfzfzX08SV1111VVX/fcS/w1s8e9H5aqrrrrqqquu+v+GylVXXXXVVVdd9f8Nlauuuuqqq6666v8bKlddddVVV1111f83VK666qqrrrrqqv9vqFx11VVXXXXVVf/fULnqqquuuuqqq/6/oXLVVVddddVVV/1/Q+Wqq6666qqrrvr/hspVV1111VVXXfX/DZWrrrrqqquuuur/GypXXXXVVVddddX/N1Suuuqqq6666qr/b6hcddVVV1111VX/31C56qqrrrrqqqv+v6Fy1VVXXXXVVVf9f0Plqquuuuqqq676/4bKVVddddWL6O6Lhzz53ovceu4Sd1085MLBit3litXQGKekFjHvKzuLGSc3Zlx3YpMHndrhYdce50GndwiJq6666n8EKlddddVVL8B6bPzFrffyJ0+5m796xn1cPFzxLzpac8/uIc9tc9bxEjef5pUfdj2v+PDr2Z73XHXVVf9tqFx11VVXPZen3bfLL/3NrfzuE+/gaD3yH+FwPfLHT7mbP37K3dRfD17pYdfzxi/xYF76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T3qrfa56USGuuuqqq6666qr/b6hcddVVV1111VX/31C56qqrrrrqqqv+v6Fy1VVXXXXVVVf9f0Plqquuuuqqq676/4bKVVddddVVV131/w2Vq6666qqrrrrq/xsqV1111VVXXXXV/zdUrrrqqquuuuqq/2+oXHXVVVddddVV/99Queqqq6666qqr/r+hctVVV1111VVX/X9D5aqrrrrqqquu+v+GylVXXXXVVVdd9f8Nlauuuuqqq6666v8bKlddddVVV1111f83VK666qqrrrrqqv9vqFx11VVXXXXVVf/fULnqqquuuuqqq/6/oXLVVVddddVVV/1/Q+Wqq6666qqrrvr/hspVV1111VVXXfX/DZWrrrrqqquuuur/GypXXXXVVVddddX/N1Suuuqqq6666qr/b6hcddVVV1111VX/31C56qqrrrrqqqv+v6Fy1VVXXXXVVVf9f0Plqquuuuqqq676/4bKVVddddVVV131/w2Vq6666qqrrrrq/xsqV1111VVXXXXV/zdUrrrqqquuuuqq/2+oXHXVVVddddVV/99Queqqq6666qqr/r+hctVVV1111VVX/X9D5aqrrrrqqquu+v+GylVXXXXVVVdd9f8Nlauuuuqqq6666v8bKlddddVVV1111f83VK666qqrrrrqqv9vqFx11VVXXXXVVf/fULnqqquuuuqqq/6/oXLVVVddddVVV/1/Q+Wqq6666qqrrvr/hspVV1111VVXXfX/DZWrrrrqqquuuur/GypXXXXVVVddddX/N1Suuuqqq6666qr/b6hcddVVV1111VX/31C56qqrrrrqqqv+v6Fy1VVXXXXVVVf9f0Plqquuuuqqq676/4bKVVddddVVV131/w2Vq6666qqrrrrq/xsqV1111VVXXXXV/zdUrrrqqquuuuqq/2+oXHXVVVddddVV/99Queqqq6666qqr/r+hctVVV1111VVX/X9D5aqrrrrqqquu+v+GylVXXXXVVVdd9f8Nlauuuuqqq6666v8bKlddddVVV1111f83VK666qqrrrrqqv9vqFx11VVXXXXVVf/fULnqqquuuuqqq/6/oXLVVVddddVVV/1/Q+Wqq6666qqrrvr/hspVV1111VVXXfX/DZWrrrrqqquuuur/GypXXXXVVVddddX/N1Suuuqqq6666qr/b6hcddVVV1111VX/31C56qqrrrrqqqv+v6Fy1VVXXXXVVVf9f0Plqquuuuqqq676/4bKVVddddVVV131/w2Vq6666qqrrrrq/xv+EVKrckbJ2VHKAAAAAElFTkSuQmCC',
  music: 'data:image/png;base64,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HDqzN/z1M4U1f211wTqX5YiI0hYLgAzz6D2ffFdFfgrg6wz/7q/dqbk+J9eet3rr8N+7LEdElNZYAGSgufc2DbXVLIdiWrJjGP5dmscV+tza6sLlgLgtR0SU9lgAZLDZJY2zoPoTAAM69zP845oGwGs5geDTq6uGHndZiogoY7AAyHCzi5tGQOxXALkfYPjHN6UKIn8d3hGqd1mGiCjjsADIErPuiU4W4CUFxsQNZGf41xnIP/JFfkSUzVgAZBWVmcVNM0T0RQDDsi38FagRxaI1kYL1/D0/EWU7FgBZqPSO5n79+rfNgsr3FRgdP5px4a9QVKqli8I7ira5TCUiyhosALLcrJLGCWr0bwHcB0jcz0Oah/+nAFZKmyx9vabgoMs0IqKswwKAAAAzS6KjxchCBWYAyEvT8G8BUKGQZZ9ZoQ1VVdLmMoWIKGuxAKA45eVqHYo0jbdtlArwbQB5ncd9GP4nAGwFsN7ktq0LV4445bAFIiJqxwKAkiovV+tAdfOdMLgXwF0KvR1A/y4Hpjb8z4hirwI1BtYGDMmPhMNiO5yaiIgSYAFA3bZgbG3wy8HXjQsYTFDIBAC3QFEEIKeXwt9WwYcwukdh7dGA/c5nKNrHS/tERFePBQBdlQVja4OnBg8ZJqbtRstYNwnMSLXkehgMgmCgAteIykAVHQiFhdg7750CYAQ4aWL5fwLAEQgaAYkCdtQ20vi108cPL6kb1+rlvx8REREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREVE2+3/4E+gDhYA9NgAAAABJRU5ErkJggg==',
  archive: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAgAAAAIACAYAAAD0eNT6AAA3KElEQVR4Ae3AA6AkWZbG8f937o3IzKdyS2Oubdu2bdu2bdu2bWmMnpZKr54yMyLu+Xa3anqmhztr1a9y1VVXXXXVVVf9f0Plqquuuuqqq676/4bKVVddddVVV131/w2Vq6666qqrrrrq/xsqV1111VVXXXXV/zdUrrrqqquuuuqq/2+oXHXVVVddddVV/99Queqqq6666qqr/r+hctVVV1111VVX/X9D5aqrrrrqqquu+v+GylVXXXXVVVdd9f8Nlauuuuqqq6666v8bKlddddVVV1111f83VK666qqrrrrqqv9vqFx11VVXXXXVVf/fULnqqquuuuqqq/6/oXLVVVddddVVV/1/Q+Wqq6666qqrrvr/hspVV1111VVXXfX/DZWrrrrqqquuuur/GypXXXXVVVddddX/N1Suuuqqq6666qr/b6hcddVVV1111VX/31C56qqrrrrqqqv+v6Fy1VVXXXXVVVf9f0Plqquuuuqqq676/4bKVVddddVVV131/w2Vq6666qqrrrrq/xsqV1111VVXXXXV/zdUrrrqqquuuuqq/2+oXHXVVVddddVV/99Queqqq6666qqr/r+h8j/Vj7qceSoPCbXHpPRY4ccADwFtg48Bx4BtoOeq/ysm4BJwSdJF40uY20H/YOXfdVkfd9cn6zauuuqqq67690L8D3L9l/gxE/kG4DcQvDawxVVXPadLFr+L9euV+LW7P0mP56qrrrrqqn8txH+za794/RKpeF9Z74C4kauu+tcwd1r8cqR/8N51/W0+W8lVV1111VX/EsR/gxNf7GOd8t2E38fw8lx11X+MO8A/ROT33/cJs7/lqquuuuqqFwTxX+jk13qnLPNDhD8ZOM5VV/0nkfQXTn/tfSfKD/FBGrnqqquuuuqBEP8FbvxCnxrK9DGyPgKxw1VX/de5w9Y3zPr41js+Vhe46qqrrroKAPGfydY1X9LeA/EVwGmuuuq/z4HwN6yyfsmlT9FFrrrqqqv+f0P8J7n2i9cvYZVvBl6Vq676n2Nf+BvXff3i3Y/RLlddddVV/z8h/qN9tuuZ+fRZkj4J6Ljqqv+ZzmF95n0PjW/lHdW46qqrrvr/BfEf6Nov8zVu7QcQr89VV/0vIPkJCR9z9hO7X+aqq6666v8PxH+Qa79kfD2jHwCu5aqr/vf58aR81LlP0l1cddVVV/3fh/gPcO2XtI82/nKgcNVV/3tdwvqU+1bxLXy2kquuuuqq/7sQ/x62rv3S6QuMPoWrrvq/4/ezlfc796l6ElddddVV/zch/q1+1OWap7dvBD6Qq676v+cs0V7/vk+Y/S1XXXXVVf/3IP4tftTl2qe3HzK8A1dd9X/XWbm93r2fPPs7rrrqqqv+byH417J15untmw3vwFVX/d92xiq/cc2XrV+Sq6666qr/Wwj+la790ukLBO/PVVf9/3CGLL9+zZetX5Krrrrqqv87EP8K135p+yjbX81VV/3/c1Zur3fvJ8/+jquuuuqq//0QL6LrvmR8nUS/BhSuuur/p7NEe/37PmH2t1x11VVX/e+GeBFc8wW+ltr+Crieq676/+0s0V7/vk+Y/S1XXXXVVf97EfxLftSF2n4AuJ6rrrrqDFl+/ZovW78kV1111VX/exH8C848bfps4PW46qqr7neGLL9+7RevX4Krrrrqqv+dEC/EtV+2fnFn+Uug46qrrnpuZ4n2+vd9wuxvueqqq67634XgBflsh7N8M9Bx1VVXPT9nyPLr13zZ+iW56qqrrvrfheAFuHYj3x94Na666qoX5gxZfv2aL1u/JFddddVV/3sgno8bv9CnptKebDjBVVdd9aI4K7fXu/eTZ3/HVVddddX/fATPxxDTxxpOcNVVV72ozljlN675svVLctVVV131Px/iuRz/Kh/vh/Z04DhXXXXVv9ZZor3+fZ8w+1uuuuqqq/7nIngu3Xr6OOA4V1111b/FGbL8+jVftn5Jrrrqqqv+50I8wPGv8vF+aLcCx7jqqqv+Pc7K7fXu/eTZ33HVVVdd9T8PwQP0Q74rcIyrrrrq3+uMVX7jmi9bvyRXXXXVVf/zEDyA8Ptw1VVX/Uc5Q5Zfv+bL1i/JVVddddX/LIhnuubL1i9Jlr/hfyjBn6f9q5L+LEp50nLk7ksPY493VOOq/xNu+kovhjY8Qq5vbvtDgJv4v+Gs3F7v3k+e/R1XXXXVVf8zIJ7pzJeMXyX00fzPcmT8rWT9hrOfoqdw1f8bL/bZ7s/O2zsjfTz4Jfjf76zcXu/eT579HVddddVV//0Qz3TNl0y3AzfxP4X5qUnlIy98ku7gqv+/bJ35kvbGEh8BvB7Q87/XWbm93r2fPPs7rrrqqqv+eyGA67/Ej2m0x/E/QzP66LOfVL6eq656gJu+0othGB+JyveCX5L/nc7K7fXu/eTZ33HVVVdd9d+HAJjIN+B/hmbxLmc/qXw9V131XO74WC3v++T+b2qJ1wP9Lf87nbHKb1z7xeuX4Kqrrrrqvw8BAH4D/gcw+uizn1h/jKuueiHu+nidqyVeD/S3/O90xiq/ce0Xr1+Cq6666qr/HgQ/6iJ4Lf67mZ86+0nl67nqqhfBXR+vc7XE64H+lv+dzljlN6794vVLcNVVV131X48481QeAmzz32tZKR/NVVf9K9z18Tq3znhtSX/B/05nrPIb13zZ+iW56qqrrvqvRUS0x/Lfzf7muz5Zt3HVVf9Klz5FF1ct3kDSX/C/0xmy/Po1X7Z+Sa666qqr/usQiR7Dfy8T9Ru46qp/o0ufoosl4o1Bf8v/TmfI8uvXfvH6Jbjqqquu+q9BCD+G/0aCv7jvE/VUrrrq3+Guj9e5WuL1QH/L/05nrPIb137x+iW46qqrrvrPRwAP4b9R2r/KVVf9B7jr43Wulng90N/yv9MZq/zGtV+8fgmuuuqqq/5zEaBj/DcK9KdcddV/kLs+XudqidcD/S3/O52xym9c+8Xrl+Cqq6666j8PAd7hv5FqeTJXXfUf6K6P17l1xmtL+gv+dzpjld+45svWL8lVV1111X8OAtjmv9GqcBdXXfUf7NKn6GKJeGPQ3/K/0xmy/Pq1X7x+Ca666qqr/uMRwA7/jXY3OOSqq/4T3PXxOrfOeG1Jf8H/Tmes8hvXfNn6Jbnqqquu+o9FAD3/nT5II1dd9Z/k0qfo4qrFG0j6C/53OkOWX7/my9YvyVVXXXXVfxyCq676P+7Sp+jiqsUbSPoL/nc6Q5Zfv+bL1i/JVVddddV/DIKrrvp/4NKn6OKqxRtI+gv+dzpDll+/5svWL8lVV1111b8fwVVX/T9x6VN0cdXiDST9Bf87nSHLr1/zZeuX5Kqrrrrq34fgqqv+H7n0Kbq4avEGkv6C/53OkOXXr/my9Uty1VVXXfVvR3DVVf/PXPoUXVy1eANJf8H/TmfI8uvXfNn6Jbnqqquu+rchuOqq/4cufYourlq8gaS/4H+nM2T59Wu+bP2SXHXVVVf96xFcddX/U5c+RRdXLd5A0l/wv9MZsvz6NV+2fkmuuuqqq/51CK666v+xS5+ii6sWbyDpL/jf6QxZfv2aL1u/JFddddVVLzqCq676f+7Sp+hiiXhj0N/yv9MZsvz6NV+2fkmuuuqqq140BFdddRV3fbzOrTNeW9Jf8L/TGWX57eu+aHgFrrrqqqv+ZQRXXXXVZZc+RRdLxBuD/pb/hQwnHPEr133R8ApcddVVV71wBFddddWz3PXxOrfOeG1Jf8H/QoYTGfGb137x9BZcddVVV71gBFddddVzuPQpurhq8QaS/oL/nbYsfurMl7RP4qqrrrrq+SO46qqrnselT9HFEvHGoL/lf6ci/MVnvmT64eu+0Ge46qqrrnpO6Jovmcx/o/s+qYqrrvof6oYv9+mp5W+AX5L/vfaFv7Glf2w+6x53x8dqyVVXXfX/HbrmSybz3+i+T6riqqv+B7vhy316avkb4Jfkqv9pmmDP6C7wk43+1Nl+9dyn9H/B/yGnv2R4+aLyhrZfAfuRkq437ACFq/47DcA+cAl0CbyPeRro8cKPd5TH3fdgbuUd1fifB13zJZP5b3TfJ1Vx1VX/w93w5T49tfwN8Ety1f8GTzH6ulkX33bHx2rJ/0I3fLY32iI/0PjDgIdz1f9W+xa/Dfq1nOLXzn+qnsD/DOiaL5nMf6P7PqmKq676X+CGL/fpqeVvgF+Sq/63uE3mI+/95Poz/C9yzZdNb0PytcBNXPV/zR3YP6aS33nvJ8z+nv8+6Jovmcx/o/s+qYqrrvpf4oYv9+mp5W+AX5Kr/tew/TVnH1o/jndU43+yH3W59untqw0fzlX/51n8mVLfNRI/ePGTdYn/WgRXXXXVi+yuj9e5WuL1QH/LVf9rSPqoa5/efpAfdeF/qh91ufbp7YcMH85V/y/IvALyN3Zqz7jmi8fPOfZFPsF/HYKrrrrqX+Wuj9e5WuL1QH/LVf9rGN7xzNOmr+B/qGuf3r7a8A5c9f/RMaTPnKndeuaLx8+76St9kv98BFddddW/2l0fr3O1xOuB/par/teQ9FHXfsn0lvwPc82XTW9j+HCu+v9N7Ej69GFsT772S6f3xxb/eQiuuuqqf5O7Pl7n1hmvLekvuOp/DcM33PDZ3uB/iJu+0guSr+aqq57tpM23XfOl7feu/bL1i/Ofg+Cqq676N7v0Kbq4avEGkv6Cq/63uGncyPfjf4hxzA8CbuGqq57XqznLX17zxePn8KMu/MciuOqqq/5dLn2KLpaINwb9LVf9ryDnh/M/gS3jD+eqq16wDukzz9zafv3Ml/o6/uMQXHXVVf9ud328ztUSrwf6W676X0CPPPNFw8vw3+z0l44vBzyMq676F8i8ttz+6rovGV+H/xgEV1111X+Iuz5e59YZry3pL7jqf74ob8h/s6Lyhlx11YvuukS/duZL20fw70dw1VVX/Ye59Cm6WCLeGPS3XPU/muxX4r+Z8Sty1VX/OkX21575kvHz+fchuOqqq/5D3fXxOrfOeG1Jf8FV/3NJD+e/W/oRXHXVv4HQp13zxdN38dmu/NsQXHXVVf/hLn2KLpaINwb9LVf9jyR8E//dpBu46qp/K/He1y7aD/CjLvzrEVx11VX/Ke76eJ1bZ7y2pL/gqv9xDJv899vkqqv+HQzveM3T2ndii38dgquuuuo/zaVP0cVVizeQ9Bdc9T9Nz1VX/V8g3vPMl0yfy78OwVVXXfWf6tKn6OKqxRtI+guuuuo5HXLVVf8BJH36mS9tH8GLjuCqq676T3fpU3Rx1eINJP0FV111P/surrrqP4jsr772y8bX50VDcNVVV/2XuPQpulgi3hj4Y666CkB6Eldd9R8nnPq+M1/q6/iXEVx11VX/Ze76eJ3bWJbXEfwYV/2/Z/SnXHXVf6zroP0QP+rCC0dw1VVX/Ze69bO1uvch5V2Ev5ar/l9ztl/lqqv+g8m89jVPnz6DF47gqquu+q/3jmr3flL3UTJvDZznqv+Xzn1K/xfAU7jqqv9w+pTrvnj9YrxgBFddddV/m3s/uf5M68pLGX6Lq/5fMvo6rrrqP16fKt+ELZ4/gquuuuq/1fmP1Z1nP7G8nsU7Gm7nqv9XZl18G/AMrrrqP95rnPmy9j48fwRXXXXVfz/JZz+x/lhEeQz4c4A1V/2/cMfHainzUVx11X8CmS899kU+wfMiuOqqq/7HuPcTdHjfJ3WfjcqLGb4dGLjq/7x7P7n+jPDXctVV//FOzTR9NM+L4Kqrrvof575P1FPPflL9AKZyi/CXAEdc9X/avQ+pHyv4Ua666j+a9FHHv8rHeU4EV1111f9Y932a7r33k7pPHl1uwLwX5te56v+md1S79yHlXW1/DVdd9R/rWD9MH81zQtd8yWT+G933SVVcddVVL7LrvtyPzZzeS/CWth7NVf9m931SFf8DXfsl01savhZ4EFdd9R9jd1qUB134SO1xBcFVV131v8o9H6/H3feJ3Sfd+4ndY0opD5b5QMxPAOe56v+Eez+p/mzflccYfQT4SVx11b/f8XqU78KzoWu+ZDL/je77pCquuuqq/xCnv8Q3hKYXx/ESsh9ruEWhE7aPA8eA40Dlqsvu+6Qq/hc480XDy0jlDcCvjPQI8A3ADlC56qoXlfmT+z65vjJXoGu+ZDL/je77pCquuuqq/5eu+ZLJ/De675OquOqqf6sfdTn2VHYWGm5IlUcIvyKKN7T9cvwPFaW82D0fr8cBVK666qqrrrrqqn+9d1S7BBcvwUXgH4CfBj71zBf54RHTRxh9ALDgf5DM6X2ATwAIrrrqqquuuuqq/zBnP0VPufeTuo+qLo9G/Az/k1jvwBUEV1111VVXXXXVf7i7Plm33feJ9a0lfTTQ+J/hQae/0I8ECK666qqrrrrqqv80935i+RqbdwUa/wMo8g0Agquuuuqqq6666j/V2U+uPyrp4/gfQOE3AAiuuuqqq6666qr/dPd+Yvka4Gf575a8Dp/tCK666qqrrrrqqv8SE+XDgCP+O4mdazd5UHDVVVddddVVV/2XuPBJukPmO/hv1lp7bHDVVVddddVVV/2XaVm+nv9mIT02uOqqq6666qqr/suc+1Q9CfRX/DcSfkxw1VVXXXXVVVf911L+Gv+NUjwkuOqqq6666qqr/mtJf8x/I1nHgquuuuqqq6666r+UWnsK/628HVx11VVXXXXVVf+lVu7v4L/XseCqq6666qqrrvovddOaQ/577QRXXXXVVVddddV/qX/4bA3895pVrrrqqquuuuqq/2+oXHXVVVddddVV/99Queqqq6666qqr/r+hctVVV1111VVX/X9D5aqrrrrqqquu+v+GylVXXXXVVVdd9f8Nlauuuuqqq6666v8bKlddddVVV1111f83VK666qqrrrrqqv9vqFx11VVXXXXVVf/fULnqqquuuuqqq/6/oXLVVVddddVVV/1/Q+Wqq6666qqrrvr/hspVV1111VVXXfX/DZWrrrrqqquuuur/GypXXXXVVf+C137nd355R7wh9isYHglcD+wAhX+Pv34P/js9+l3exfz7NGBPcBfw5IQ/tfSrv/+DP/gXXHXV/2zomi+ZzH+j+z6piquuuup/nJd7i7fY2Nja+kDZH4b0cK560dlPEXzd0Nq3/dGP/diSq656Pq75ksn89yG46qqrrnour/XO7/w2m1tbTxR8FdLDuepfR3q4pa/puu4Jr/Gu7/pWXHXV/zxUrrrqqque6R3e4R3KvaV8taUP56p/P/sWwU+/5ru8y9dcO00f92M/9mONq676n4Hgqquuugp4h3d4h3JvrT+E9OFc9R/to+6t9Qff4R3eoXDVVf8zEFx11VVXAfeW8tXAO3DVf5Z3vLfWr+Cqq/5nILjqqqv+33utd37nt0H6cK76z/ZRr/nO7/yWXHXVfz+Cq6666v+1V3mHd1g44qu56r+G9A0v9xZvscFVV/33Irjqqqv+X6ulfDD2LVz1X+Wmja2t9+Oqq/57EVx11VX/nwnpw7jqv5Tgw7nqqv9eBFddddX/W6/9zu/8coKHcdV/tUe+5ju/88tw1VX/fQiuuuqq/7dSeiOu+u8R8YZcddV/H4Krrrrq/y/7Fbjqv4f9Slx11X8fKlddddX/X9IjuOq/y8O56qr/PlSuuuqq/89u4Kr/Ljdx1VX/fahcddVV/59tctV/l02uuuq/D5Wrrrrqqquuuur/G4Krrrrq/7NDrvrvcsBVV/33Ibjqqqv+P7uLq/673MlVV/33Ibjqqqv+3xI8iav+e9hP5qqr/vsQXHXVVf9vJfwpV/23sPTHXHXVfx+Cq6666v8tS7/KVf8tivRrXHXVfx+Cq6666v+t3//BH/wL7Kdw1X+1J/32D/7gX3PVVf99CK666qr/1wRfx1X/teyv5aqr/nsRXHXVVf+vDa19m+EZXPVfw356zOffwVVX/fciuOqqq/5f+6Mf+7El0kdx1X8FZykf+dvf/d0rrrrqvxfBVVdd9f/e7/3gD/4M0tdy1X8qSV/9+z/wAz/PVVf99yO46qqrrgKuHcePBX6Uq/5TCH74dx75yI/nqqv+ZyC46qqrrgJ+7Md+rF07Te8KfA1X/UeypK/6nUc96t347M9OrrrqfwYqV1111VXP9GM/9mMN+OjXfOd3/k1LXyt4EFf9e9yaER/x+z/wAz/PVVf9z0Jw1VVXXfVcfveHf/hnp2l6jKWPAJ7EVf9aT8L+8JjNHvP7P/ADP89VV/3Pg675ksn8N7rvk6q46qqr/kd7zXd+55eR9AaGVwYeAdwA7ACV/98mYA+4C/tJkv5E0q/+9g/+4F9z1VX/gmu+ZDL/fahcddVVV/0LfveHf/ivgL/iP9g1XzKZ/0b3fVIVV131/xOVq6666qqrrrrq/xsqV1111VVXXXXV/zdUrrrqqquuuuqq/2+oXHXVVVddddVV/99Queqqq6666qqr/r+hctVVV1111VVX/X9D5aqrrrrqqquu+v+GylVXXXXVVVdd9f8Nlauuuuqqq6666v8bKlddddVVV1111f83VK666qqrrrrqqv9vqFx11VVXXXXVVf/fULnqqquuuuqqq/6/oXLVVVddddVVV/1/Q+Wqq6666qqrrvr/hspVV1111VVXXfX/DZWrrrrqqquuuur/GypXXXXVVVddddX/N1Suuuqqq6666qr/b6hcddVVV1111VX/31C56qqrrrrqqqv+v6Fy1VVXXXXVVVf9f0Plqquuuuqqq676/4bKVVddddVVV131/w2Vq6666qqrrrrq/xsqV1111VVXXXXV/zdUrrrqqquuuuqq/2+oXHXVVVddddVV/99Queqqq6666qqr/r+hctVVV1111VVX/X9D5aqrrrrqqquu+v+GylVXXXXVv+C13/mdX94Rb4j9CoZHAtcDO0Dh3+Ov34P/To9+l3cx/z4N2BPcBTw54U8t/erv/+AP/gVXXfU/G7rmSybz3+i+T6riqquu+h/n5d7iLTY2trY+UPaHIT2cq1509lMEXze09m1/9GM/tuSqq56Pa75kMv99CK666qqrnstrvfM7v83m1tYTBV+F9HCu+teRHm7pa7que8JrvOu7vhVXXfU/D5Wrrrrqqmd6h3d4h3JvKV9t6cO56t/PvkXw06/5Lu/yNddO08f92I/9WOOqq/5nILjqqquuAt7hHd6h3FvrDyF9OFf9R/uoe2v9wXd4h3coXHXV/wwEV1111VXAvaV8NfAOXPWf5R3vrfUruOqq/xkIrrrqqv/3Xuud3/ltkD6cq/6zfdRrvvM7vyVXXfXfj+Cqq676f+1V3uEdFo74aq76ryF9w8u9xVtscNVV/70Irrrqqv/XaikfjH0LV/1XuWlja+v9uOqq/14EV1111f9nQvowrvovJfhwrrrqvxfBVVdd9f/Wa7/zO7+c4GFc9V/tka/5zu/8Mlx11X8fgquuuur/rZTeiKv+e0S8IVdd9d+H4Kqrrvr/y34FrvrvYb8SV13134fKVVdd9f+X9Aiu+u/ycK666r8Plauuuur/sxu46r/LTVx11X8fKlddddX/Z5tc9d9lk6uu+u9D5aqrrrrqqquu+v+G4Kqrrvr/7JCr/rsccNVV/30Irrrqqv/P7uKq/y53ctVV/30Irrrqqv+3BE/iqv8e9pO56qr/PgRXXXXV/1sJf8pV/y0s/TFXXfXfh+Cqq676f8vSr3LVf4si/RpXXfXfh+Cqq676f+v3f/AH/wL7KVz1X+1Jv/2DP/jXXHXVfx+Cq6666v81wddx1X8t+2u56qr/XgRXXXXV/2tDa99meAZX/dewnx7z+Xdw1VX/vQiuuuqq/9f+6Md+bIn0UVz1X8FZykf+9nd/94qrrvrvRXDVVVf9v/d7P/iDP4P0tVz1n0rSV//+D/zAz3PVVf/9CK666qqrgGvH8WOBH+Wq/xSCH/6dRz7y47nqqv8ZCK666qqrgB/7sR9r107TuwJfw1X/kSzpq37nUY96Nz77s5OrrvqfgcpVV1111TP92I/9WAM++jXf+Z1/09LXCh7EVf8et2bER/z+D/zAz3PVVf+zEFx11VVXPZff/eEf/tlpmh5j6SOAJ3HVv9aTsD88ZrPH/P4P/MDPc9VV//Oga75kMv+N7vukKq666qr/0V7znd/5ZSS9geGVgUcANwA7QOX/twnYA+7CfpKkP5H0q7/9gz/411x11b/gmi+ZzH8fKlddddVV/4Lf/eEf/ivgr/gPds2XTOa/0X2fVMVVV/3/ROWqq6666qqrrvr/hspVV1111VVXXfX/DZWrrrrqqquuuur/GypXXXXVVVddddX/N1Suuuqqq6666qr/b6hcddVVV1111VX/31C56qqrrrrqqqv+v6Fy1VVXXXXVVVf9f0Plqquuuuqqq676/4bKVVddddVVV131/w2Vq6666qqrrrrq/xsqV1111VVXXXXV/zdUrrrqqquuuuqq/2+oXHXVVVddddVV/99Queqqq6666qqr/r+hctVVV1111VVX/X9D5aqrrrrqqquu+v+GylVXXXXVVVdd9f8Nlauuuuqqq6666v8bKlddddVVV1111f83VK666qqrrrrqqv9vqFx11VVXXXXVVf/fULnqqquuuuqqq/6/oXLVVVddddVVV/1/Q+Wqq6666qqrrvr/hspVV1111VVXXfX/DZWrrrrqqquuuur/GypXXXXVVVddddX/N1Suuuqqq6666qr/b6hcddVVV1111VX/31C56qqrrrrqqqv+v6Fy1VVXXfUveO13fueXd8QbYr+C4ZHA9cAOUPj3+Ov34L/To9/lXcy/TwP2BHcBT074U0u/+vs/+IN/wVVX/c+GrvmSyfw3uu+Tqrjqqqv+x3m5t3iLjY2trQ+U/WFID+eqF539FMHXDa192x/92I8tueqq5+OaL5nMfx+Cq6666qrn8lrv/M5vs7m19UTBVyE9nKv+daSHW/qaruue8Brv+q5vxVVX/c9D5aqrrrrqmd7hHd6h3FvKV1v6cK7697NvEfz0a77Lu3zNtdP0cT/2Yz/WuOqq/xkIrrrqqquAd3iHdyj31vpDSB/OVf/RPureWn/wHd7hHQpXXfU/A8FVV111FXBvKV8NvANX/Wd5x3tr/Qquuup/BoKrrrrq/73Xeud3fhukD+eq/2wf9Zrv/M5vyVVX/fcjuOqqq/5fe5V3eIeFI76aq/5rSN/wcm/xFhtcddV/L4Krrrrq/7Vaygdj38JV/1Vu2tjaej+uuuq/F8FVV131/5mQPoyr/ksJPpyrrvrvRXDVVVf9v/Xa7/zOLyd4GFf9V3vka77zO78MV13134fgqquu+n8rpTfiqv8eEW/IVVf99yG46qqr/v+yX4Gr/nvYr8RVV/33oXLVVVf9/yU9gqv+uzycq67670Plqquu+v/sBq7673ITV13134fKVVdd9f/ZJlf9d9nkqqv++1C56qqrrrrqqqv+vyG46qqr/j875Kr/LgdcddV/H4Krrrrq/7O7uOq/y51cddV/H4Krrrrq/y3Bk7jqv4f9ZK666r8PwVVXXfX/VsKfctV/C0t/zFVX/fchuOqqq/7fsvSrXPXfoki/xlVX/fchuOqqq/7f+v0f/MG/wH4KV/1Xe9Jv/+AP/jVXXfXfh+Cqq676f03wdVz1X8v+Wq666r8XwVVXXfX/2tDatxmewVX/Neynx3z+HVx11X8vgquuuur/tT/6sR9bIn0UV/1XcJbykb/93d+94qqr/nsRXHXVVf/v/d4P/uDPIH0tV/2nkvTVv/8DP/DzXHXVfz+Cq6666irg2nH8WOBHueo/heCHf+eRj/x4rrrqfwaCq6666irgx37sx9q10/SuwNdw1X8kS/qq33nUo96Nz/7s5Kqr/megctVVV131TD/2Yz/WgI9+zXd+59+09LWCB3HVv8etGfERv/8DP/DzXHXV/ywEV1111VXP5Xd/+Id/dpqmx1j6COBJXPWv9STsD4/Z7DG//wM/8PNcddX/POiaL5nMf6P7PqmKq6666n+013znd34ZSW9geGXgEcANwA5Q+f9tAvaAu7CfJOlPJP3qb//gD/41V131L7jmSybz34fKVVddddW/4Hd/+If/Cvgr/oNd8yWT+W903ydVcdVV/z9Rueqqq6666qqr/r+hctVVV1111VVX/X9D5aqrrrrqqquu+v+GylVXXXXVVVdd9f8Nlauuuuqqq6666v8bKlddddVVV1111f83VK666qqrrrrqqv9vqFx11VVXXXXVVf/fULnqqquuuuqqq/6/oXLVVVddddVVV/1/Q+Wqq6666qqrrvr/hspVV1111VVXXfX/DZWrrrrqqquuuur/GypXXXXVVVddddX/N1Suuuqqq6666qr/b6hcddVVV1111VX/31C56qqrrrrqqqv+v6Fy1VVXXXXVVVf9f0Plqquuuuqqq676/4bKVVddddVVV131/w2Vq6666qqrrrrq/xsqV1111VVXXXXV/zdUrrrqqquuuuqq/2+oXHXVVVddddVV/99Queqqq6666qqr/r+hctVVV1111VVX/X9D5aqrrrrqqquu+v+GylVXXXXVVVdd9f8Nlauuuuqqq6666v8bKlddddVVV1111f83VK666qqrrrrqqv9vqFx11VVX/Qte+53f+eUd8YbYr2B4JHA9sAMU/j3++j347/Tod3kX8+/TgD3BXcCTE/7U0q/+/g/+4F9w1VX/s6FrvmQy/43u+6Qqrrrqqv9xXu4t3mJjY2vrA2V/GNLDuepFZz9F8HVDa9/2Rz/2Y0uuuur5uOZLJvPfh+Cqq6666rm81ju/89tsbm09UfBVSA/nqn8d6eGWvqbruie8xru+61tx1VX/81C56qqrrnqmd3iHdyj3lvLVlj6cq/797FsEP/2a7/IuX3PtNH3cj/3YjzWuuup/BoKrrrrqKuAd3uEdyr21/hDSh3PVf7SPurfWH3yHd3iHwlVX/c9AcNVVV10F3FvKVwPvwFX/Wd7x3lq/gquu+p+B4Kqrrvp/77Xe+Z3fBunDueo/20e95ju/81ty1VX//Qiuuuqq/9de5R3eYeGIr+aq/xrSN7zcW7zFBldd9d+L4Kqrrvp/rZbywdi3cNV/lZs2trbej6uu+u9FcNVVV/1/JqQP46r/UoIP56qr/nsRXHXVVf9vvfY7v/PLCR7GVf/VHvma7/zOL8NVV/33Ibjqqqv+30rpjbjqv0fEG3LVVf99CK666qr/v+xX4Kr/HvYrcdVV/32oXHXVVf9/SY/gqv8uD+eqq/77ULnqqqv+P7uBq/673MRVV/33oXLVVVf9f7bJVf9dNrnqqv8+BDDw3+lb3HHVVVf9d+m46r9Lz1X/b73YZ7vnv9c6gD3+Gx0/YpOrrrrqqquu+n/k0g5b/PfaC2CP/0bzxg1cddVVV1111f8j4zDcyH+vSwHa479RtvZIrrrqqquuuur/Eas8gv9W2g/wHv+NhF+Rq6666qqrrvr/RH4l/htZvhSYp/HfSfGGXHXVVVddddX/J4435L9RJE8L0OP5b2T75c58kR/OVVddddVVV/0/cPoL/UjwS/PfyOjxIfx4/ptFTB/BVVddddVVV/0/ELV9JP/NEj8+0uXx/Dcz+oDrv9wP4qqrrrrqqqv+D7v2y/wQzPvx36yU8rg4+zCeDuzz32vRsn0NV1111VVXXfV/la3M9rXAnP9el+495BnBO6pZ/Db/3cxbXful7aO46qqrrrrqqv+Drv2y/GjBm/Pf77f4bGUAgH6N/wFsf8WZL57ekauuuuqqq676P+TaL57e2faX8z+Cfg0gAHKKX+N/hiLxg9d+afsorrrqqquuuup/O1vXfmn7GIsfAIL/Aaz4NYAAOP+peoLhdv5nKLa/+povmX7m+i/3g7jqqquuuuqq/4Wu+yI/+MyXtp+1/ZVA8D/DrWc/UU8GCJ5J9o/zP8tbttYef+2XTF93+gv9SK666qqrrrrqf4HTX+hHXvOl09dntMcL3pz/UfxjXEHlmVTyO53lY/ifZWH48Cjtw6/5kvZXKH8N6Y9Fe3JX+rvu2GOPz9bEVVddddVVV/1X+2zXm3bYGdtwg7M8EvmVcLwhtJfG/I9UqN/FFYgHOPOl05/KvAJXXXXV/wuP/uv34L/T7/7QD4n/Rq/5Lu9i/hs94aW/j6uu+i/0x/d9Un0VriB4AKW+i6uuuuqqq6666v8cSd/FsxE8wEj8IHCJq6666qqrrrrq/5LdcR4/zLMRPMDFT9Yl8Ndy1VVXXXXVVVf9H6KvvvCR2uPZCJ7L0NevBHa56qqrrrrqqqv+L7i0zvhanhPBc9n9GO3a/nquuuqqq6666qr/A/RVlz5FF3lOBM/HrK9fBVzgqquuuuqqq6763+zc0MfX8LwIno87PlYXJD6Jq6666qqrrrrqfy2LT9j9GO3yvAhegHs/oXyHxW9z1VVXXXXVVVf9b/R7Zz+hfA/PH8ELIrlk+3Bg5Kqrrrrqqquu+t9kiFI+GMk8fwQvxD2fPPsH7C/iqquuuuqqq67630P6gns+Xo/jBSP4F9y3qp+D+XWuuuqqq6666qr/8Qy/dd+D4wt44Qj+JZ+tpJV3B+7mqquuuuqqq676n+xeT+XdeEc1XjiCF8F9n6Z7I/2uQOOqq6666qqrrvqfqAm/27lP0938ywheRPd8Svfblj6Gq6666qqrrrrqfyB95L2f1P0GLxqCf4Wzn1i+zvbnc9VVV1111VVX/Q/iz7nvk8o38qIj+Fc6+8ndZ8h8HVddddVVV1111X8/8S33fVL32fzrEPwb3PvQ8jGCH+Wqq6666qqrrvpvY/iR+x5cPox/PYJ/i3dUu/ch5V0R38JVV1111VVXXfVfz3z32WV5d95RjX89Kv9W76h2H3zwmS9pTxf+Yq666qqrrrrqqv8Swl9y7yd3n8y/HcG/09lPKl9i6SOBxlVXXXXVVVdd9Z9pAn3YvZ/UfTL/PgT/Ac5+Yvk6268L3M1VV1111VVXXfWf4T6F3+S+TyrfyL8fwX+Qs5/c/W608lLAr3HVVVddddVVV/2HsfjtnMpL3/sJ3a/zH4PgP9A9n6qz9z2kvAn4c4CRq6666qqrrrrq32NA+qyzDy6vf+7TdDf/cQj+o72j2n2f1H22VV4M+A2uuuqqq6666qp/i98Lt5e97xPL5/KOavzHovKf5Own6snYb3DNl7T3QHw5cIarrrrqqquuuuqFElxE+uR7PyG+DVXzn4PgP5Pk+z65fm9SHmb0yYKLXHXVVVddddVVz8++8Jessjzs3k8s34pk/vNQ+S9w7pO0D3zJ6S/xN4r80MCfZDjBVVddddVVV121L/yNq6xfculTdJH/GlT+C537JO0DX3Lii/3NHfnO4PdBvBJXXXXVVVdd9f/PH0v6rnEeP3zhI7XHfy0q/w0ufrIuAd8CfMt1X+7HZpveF/T2wIO46qqrrrrqqv+7bgX/WKF+192fpMfz34fKf7N7Pl6PAz4e+Phrv8gPpeTrY7++4Q2A41x11VVXXXXV/16HmD+y9OvO9uvnPqX/C/5noPI/yL2foqcB3wp8K5/tuHbGg5vaY0J6rOxHZ/BQWTvg48AOsA3MuOqqq6666qr/emtgH9iTdDHxfiRPs/QEy/8QrTzh3jW38tlK/ueh8j/VZyvvhacBTwN+gauuuuo/3KPf5V3MVf9t7vukKq666r8Hlauuuuqqq6666v8bKlddddVVV1111f83VK666qqrrrrqqv9vqFx11VVXXXXVVf/fULnqqquuuuqqq/6/oXLVVVddddVVV/1/Q+Wqq6666qqrrvr/hspVV1111VVXXfX/DZWrrrrqqquuuur/GypXXXXVVVddddX/N1Suuuqqq6666qr/b6hcddVVV1111VX/31C56qqrrrrqqqv+v6Fy1VVXXXXVVVf9f0Plqquuuuqqq676/4bgqquu+v9s4L/Ry33gB3b8N3mxd3iHnv9ea6666r8PwVVXXfX/2R7/jbaHYZP/JjuwxX+vPa666r8PwVVXXfX/2R7/jdo43sB/k67vb+S/k32Jq67670Nw1VVX/X+2x3+nzEfy38V+BP+dpH2uuuq/D8FVV131/9ke/40CXpH/JrZfif9GhktcddV/H4Krrrrq/y3ZT+O/1xvy30Twhvw3EjyNq67670Nw1VVX/f8lPZ7/RoaXe+13f/eH81/s1d/pnR4JvDT/nezHc9VV/30Irrrqqv/PHs9/s8z8CP6LRSkfyX8zw+O56qr/PgRXXXXV/1sq5fH8d7M/4HXf9V0fxH+R13yP93gI9vvx30xd9ziuuuq/D8FVV131/9aZ9frpwD7/vRZT5tfwX0Max68F5vz3uvS7D3vYM7jqqv8+BFddddX/Wz/2Yz/WgN/mv5v0Vq/5ru/6Ufwne413fuePtvTm/DcT/Baf/dnJVVf99yG46qqr/l8z/Br/E9hf8Zrv8i7vyH+S13jXd31nSV/O/wy/xlVX/fciuOqqq/5fK/Br/M9QgB98zXd914/iP5Ze453f+WNk/wAQ/A9g6de46qr/Xoirrrrq/73XfJd3uQ24mf85frZKH/mbP/iDz+Df4bXf+Z0fbPg6S2/O/xy3/u4P/dBDuOqq/14EV1111f97kn6c/1necrIf/5rv/M5f9+rv9E6P5F/p1d/pnR75mu/6rl+f0uMtvTn/gwh+jKuu+u+HuOqqq/7fe+13eqcXz4i/43+uvzL8Wth/LPvJ68y7ZmfP7gGsz5zZmUXckKU80vYrCd4QeGn+p8p87O/+yI88nquu+u+FuOqqq64CXvOd3/lPkV6Bq/7z2H/8uz/8w6/CVVf99yO46qqrrgIU8V1c9Z9KEd/FVVf9z0Bw1VVXXQV04/iDwCWu+s+yu5J+mKuu+p+B4KqrrroK+PUf+7FLsr+Wq/5z2F/9Jz/wA3tcddX/DARXXXXVVc+k+fwrgV2u+o92KSO+lquu+p+D4KqrrrrqmX77u797F+nrueo/lv1Vv/+DP3iRq676n4PgqquuuuoBxnH8KuACV/1HORfz+ddw1VX/s1C46qqrrnqAOx73uOUtL/ESFwRvyVX/bpY+7He/7/v+mKuu+p8FcdVVV131vPQa7/Iuvyl4ba769/i93/2hH3otwFx11f8sBFddddVVz8sJHw6MXPVvNTjigwFz1VX/81C46qqrrno+bv/7vz97y0u8RBW8Flf9qwk+93d/8Ad/nKuu+p+J4KqrrrrqBfi9Rz3qcwy/zlX/Wr91zTR9AVdd9T8X4qqrrrrqhXi9d3mXa0f4K+B6rnpR3OtSXub3vv/77+aqq/7nIrjqqquueiF+44d+6N6w3xVoXPUvabbf7fe+//vv5qqr/mejcNVVV131L7j17//+1lte4iUuCt6Eq14gwUf87g//8I9y1VX/81G46qqrrnoR3Pb3f/+nD3rJl6zAa3LV85I+53d/6Ie+jKuu+t+BwlVXXXXVi+gZf/d3v3XLS7zEKcErcdUDfcvv/tAPfTxXXfW/B8FVV1111b/CddP0McCPctUV0o9cO00fxlVX/e9C4aqrrrrqX+Fxj3ucX/Exj/mpw4hrgZfn/zHZ3x133/0+v/iLv9i46qr/XRBXXXXVVf9Gr/mu7/pJ2F/M/0f2l/zuD//wJ3PVVf87Ubjqqquu+jd6xt/93R/c8hIvcUHwhkDw/8Mk+Ijf/eEf/iKuuup/L8RVV1111b/Ta77ru74m9g8D1/N/230hvdtv/+AP/jpXXfW/G+Kqq6666j/Aa7zDO5xRrT8AvAH/Bxl+m1Le9fe+//vv5qqr/vejcNVVV131H+C2xz3u6BUf85gfPCzFwKsBhf8bBsHnXjtNH/BLP/zDe1x11f8NiKuuuuqq/2Cv+a7v+gjgm7Bfj//dfq/Bh/zBD/3QP3DVVf+3IK666qqr/nPoNd/1Xd8D+8uBM/zvclHSJ//OD/7gtwHmqqv+76Fw1VVXXfWf5Bl/93d/c9MrvuI3R2uXgJcDFvzPto/91Rnxjr/3gz/4B1x11f9diKuuuuqq/wKv9r7vu11Wqw/F/iTgBP+z7GN/Y0Z8ye//4A9e5Kqr/u9DXHXVVVf9F3r9d3iHY0Ot7wy8D/BK/Hey/1gR37WSfvhPfuAH9rjqqv8/EFddddVV/01e493e7bHKfF/D2wsexH+NWwU/5szv+t0f+ZHHc9VV/z8hrrrqqqv+B3j1d33XhxZ4fduvD7wBcJz/GIeGP5L06wm//vs/+IN/wVVXXYW46qqrrvqf5rM/O179SU96sDIfg/RYwaMND5W0g30c2AG2uWIf2BNcTNgXPM3wBEn/kPCE33/kI2/lsz87ueqqqx4IcdVVV1111VVX/X9D5aqrrrrqqquu+v+GylVXXXXVVVdd9f8Nlauuuuqqq6666v8bKlddddVVV1111f83VK666qqrrrrqqv9vqFx11VVXXXXVVf/fULnqqquuuuqqq/6/oXLVVVddddVVV/1/Q+Wqq6666qqrrvr/hspVV1111VVXXfX/DZWrrrrqqquuuur/GypXXXXVVVddddX/N1Suuuqqq6666qr/b6hcddVVV1111VX/31C56qqrrrrqqqv+v6Fy1VVXXXXVVVf9f0Plqquuuuqqq676/4bKVVddddVVV131/w2Vq6666qqrrrrq/xsqV1111VVXXXXV/zdUrrrqqquuuuqq/2+oXHXVVVddddVV/99Queqqq6666qqr/r+hctVVV1111VVX/X9D5aqrrrrqqquu+v+GylVXXXXVVVdd9f8Nlauuuuqqq6666v8bKlddddVVV1111f83VK666qqrrrrqqv9vqFx11VVXXXXVVf/fULnqqquuuuqqq/6/4R8BhAXAEjgyBoQAAAAASUVORK5CYII=',
  file: 'data:image/png;base64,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KlddddVVV1111f83VK666qqrrrrqqv9vqFx11VVXXXXVVf/fULnqqquuuuqqq/6/oXLVVVddddVVV/1/Q+Wqq6666qqrrvr/hspVV1111VVXXfX/DZWrrrrqqquuuur/GypXXXXVVVddddX/N1Suuuqqq6666qr/b6hcddVVV1111VX/31C56qoXzc3AO3DVVVddddX/BVSuuupF88rAj3LVVVddddX/BVSuuuqqq6666qr/b6hcddVVV1111VX/31C56qqrrrrqqqv+v6Fy1VVXXXXVVVf9f0Plqquuuuqqq676/4bKVVddddVVV131/w2Vq6666qqrrrrq/xsqV1111VVXXXXV/zdUrrrqqquuuuqq/2+oXPV/0chVV1111f9PA1e9KKhc9X/R3Vx11VVX/f90F1e9KKhc9X/R07nqqquu+v/HwK1c9aIguOr/ol/gqquuuur/nz8FznLVi4Lgqv+LbgX+lKuuuuqq/19+lKteVIir/q96HeA3ueqqq676/+FO4JHAEVe9KChc9X/VrcCjgJfgqquuuur/NgPvCfw9V72oCK76v+z9gD/nqquuuur/ts8Gfoar/jUIrvq/bAm8LvAzXHXVVVf939OATwY+l6v+tShc9X/dAPwYcC/wCsAmV1111VX/+/0h8M7Aj3DVvwXiqv9PtoC3At4KeHHgZmCLq6666qr/+e4F7gJ+B/hp4He46t8DcdVVV1111VVX/X9D5aqrrrrqqquu+v+GylVXXXXVVVdd9f8Nlauuuuqqq6666v8bKlddddVVV1111f83VK666qqrrrrqqv9vqFx11VVXXXXVVf/fULnqqquuuuqqq/6/oXLVVVddddVVV/1/Q+Wqq6666qqrrvr/hspVV1111VVXXfX/DZWrrrrqqquuuur/GypXXXXVVVddddX/N1Suuuqqq6666qr/b6hcddVVV1111VX/31C56qqrrrrqqqv+v6Fy1VVXXXXVVVf9f0Plqquuuuqqq676/4bKVVddddVVV131/w2Vq6666qqrrrrq/xsqV1111VVXXXXV/zdUrrrqqquuuuqq/2+oXHXVVVddddVV/99Queqqq6666qqr/r+hctVVV1111VVX/X9D5aqrrrrqqquu+v+GylVXXXXVVVdd9f8Nlauuuuqqq6666v8bKlddddVVV1111f83VK666qqrrrrqqv9vqFx11VVXXXXVVf/fULnqqquuuuqqq/6/4R8BWf/P95BPRYIAAAAASUVORK5CYII='
};
$('token').value = localStorage.getItem('appToken') || '';
$('reloadBtn').onclick = () => load();
$('backBtn').onclick = () => { if (state.loading) return; if (state.stack.length > 1) { state.stack.pop(); state.page = 0; load(); } };
$('mkdirToolbarBtn').onclick = async () => { const name = prompt('请输入文件夹名称'); if (!name) return; try { await api('/api/mkdir?parentId=' + currentId() + '&name=' + encodeURIComponent(name), { method: 'POST' }); setStatus('创建成功', 'ok'); } catch (e) { setStatus(e.message, 'error'); } await load(); };

// 面包屑跳转
$('pathText').addEventListener('click', (e) => {
  const crumb = e.target.closest('.crumb');
  if (!crumb || crumb.classList.contains('current')) return;
  const idx = Number(crumb.dataset.idx);
   if (idx >= 0 && idx < state.stack.length - 1) {
    if (state.loading) return;
    state.stack = state.stack.slice(0, idx + 1);
    state.page = 0;
    load();
  }
});
// 点击空白关闭“更多”/“分享”/“操作”菜单
document.addEventListener('click', () => {
  document.querySelectorAll('.more-menu').forEach(m => m.style.display = 'none');
  document.querySelectorAll('.share-menu').forEach(m => m.style.display = 'none');
  document.querySelectorAll('.ops-menu').forEach(m => m.style.display = 'none');
});
// 全选
$('selectAll').onclick = () => {
  const checked = $('selectAll').checked;
  document.querySelectorAll('.rowcheck').forEach(cb => cb.checked = checked);
  updateBulkBar();
};
function selectedItems() {
  return Array.from(document.querySelectorAll('.rowcheck:checked')).map(cb => ({
    id: cb.dataset.id, fid: cb.dataset.fid, type: Number(cb.dataset.type), name: cb.dataset.name,
  }));
}
function updateBulkBar() {
  const sel = selectedItems();
  const bar = $('bulkBar');
  if (sel.length === 0) { bar.style.display = 'none'; return; }
  bar.style.display = 'flex';
  $('bulkCount').textContent = '已选择 ' + sel.length + ' 项';
}
function positionMenu(menu, btn) {
  if (!menu || !btn) return;
  menu.classList.remove('open-up');
  const rect = menu.getBoundingClientRect();
  const vh = window.innerHeight || document.documentElement.clientHeight;
  const belowSpace = vh - rect.top - 8;
  if (rect.bottom > vh - 8 && belowSpace < rect.height) {
    menu.classList.add('open-up');
  }
}
$('bulkClear').onclick = () => {
  document.querySelectorAll('.rowcheck').forEach(cb => cb.checked = false);
  $('selectAll').checked = false;
  updateBulkBar();
};
$('bulkDelete').onclick = async () => {
  const sel = selectedItems();
  if (!sel.length) return;
  if (!confirm('确定删除选中的 ' + sel.length + ' 项？')) { updateBulkBar(); return; }
  setBusy(true);
  try {
    const dirList = sel.filter((it) => Number(it.type) === 0).map((it) => it.id);
    const fileList = sel.filter((it) => Number(it.type) === 1).map((it) => it.id);
    await api('/api/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dirList, fileList }),
    });
    setStatus('删除成功', 'ok');
  } catch (err) { setStatus(err.message, 'error'); }
  finally { setBusy(false); }
  await load();
};
$('bulkMove').onclick = () => { const sel = selectedItems(); if (sel.length) openFolderPicker('move', sel); };
$('bulkShare').onclick = (e) => {
  e.stopPropagation();
  const menu = $('bulkShareMenu');
  const willOpen = menu.style.display !== 'block';
  document.querySelectorAll('.share-menu').forEach((m) => { m.style.display = 'none'; m.classList.remove('open-up'); });
  menu.style.display = willOpen ? 'block' : 'none';
  if (willOpen) positionMenu(menu, $('bulkShare'));
};
$('bulkShareMenu').querySelectorAll('[data-bulk-share-day]').forEach((btn) => {
  btn.onclick = async (e) => {
    e.stopPropagation();
    const days = Number(btn.dataset.bulkShareDay);
    $('bulkShareMenu').style.display = 'none';
    await doBulkShare(days);
  };
});
$('bulkDownload').onclick = () => doBulkDownload();
async function doBulkDownload() {
  const sel = selectedItems();
  if (!sel.length) return;
  const items = sel.map((it) => ({ id: it.id, fid: it.fid, type: it.type, name: it.name }));
  const zipName = sel.length === 1 ? (sel[0].name || 'download') : ('wopan-' + new Date().toISOString().slice(0, 10));
  await packDownload(items, zipName);
}
async function packDownload(items, zipName) {
  if (!items || !items.length) return;
  setBusy(true);
  try {
    const res = await fetch('/api/download-zip?auth=' + encodeURIComponent(token()), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items, name: zipName }),
    });
    if (!res.ok) {
      let msg = await res.text();
      try { msg = JSON.parse(msg).error || msg; } catch (_) {}
      throw new Error(msg);
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.rel = 'noreferrer';
    a.download = zipName + '.zip';
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    setStatus('已生成压缩包（' + zipName + '.zip），共 ' + items.length + ' 个项目', 'ok');
  } catch (err) { setStatus(err.message, 'error'); }
  finally { setBusy(false); }
}
async function doBulkShare(days) {
  const sel = selectedItems();
  if (!sel.length) return;
  setBusy(true);
  let data = null;
  let shareError = "";
  try {
    data = await api('/api/share', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: sel.map((it) => ({ id: it.id, type: it.type })), days }),
    });
  } catch (err) { shareError = err.message; }
  showShareResult(data, sel, shareError, true);
  setBusy(false);
}
$('previewClose').onclick = closePreview;
$('previewMask').addEventListener('click', (e) => { if (e.target === $('previewMask')) closePreview(); });
$('previewMask').addEventListener('dragstart', (e) => { e.preventDefault(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closePreview(); });
$('uploadBtn').onclick = () => $('fileInput').click();
$('fileInput').onchange = () => {
  const files = Array.from($('fileInput').files || []);
  $('fileInput').value = '';
  void uploadFiles(files, '选择');
};
async function uploadFiles(files, source) {
  const pending = Array.from(files || []).filter((file) => file && typeof file.slice === 'function');
  if (!pending.length) return setStatus('没有可上传的文件', 'error');
  if (state.uploading) return setStatus('已有文件正在上传，请稍候', 'error');
  const directoryId = currentId();
  const directoryName = currentDirectoryName();
  state.uploading = true;
  setUploadStatus('准备上传 ' + pending.length + ' 个文件，目录：' + directoryName);
  try {
    for (let i = 0; i < pending.length; i++) {
      await uploadFileInParts(pending[i], directoryId, i + 1, pending.length);
    }
    if (currentId() === directoryId && !state.loading) await load();
    setUploadStatus((source || '文件') + '上传完成：' + pending.length + ' 个文件，目录：' + directoryName, 'ok');
  } catch (e) {
    setUploadStatus('上传失败：' + e.message, 'error');
  } finally {
    state.uploading = false;
  }
}
let dragDepth = 0;
function hasDraggedFiles(event) {
  return Array.from(event.dataTransfer?.types || []).includes('Files');
}
function showDropOverlay() {
  $('dropTargetText').textContent = '上传到：' + currentDirectoryName();
  $('dropOverlay').classList.add('active');
  $('dropOverlay').setAttribute('aria-hidden', 'false');
}
function hideDropOverlay() {
  dragDepth = 0;
  $('dropOverlay').classList.remove('active');
  $('dropOverlay').setAttribute('aria-hidden', 'true');
}
document.addEventListener('dragenter', (event) => {
  if (!hasDraggedFiles(event)) return;
  event.preventDefault();
  dragDepth++;
  showDropOverlay();
});
document.addEventListener('dragover', (event) => {
  if (!hasDraggedFiles(event)) return;
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
});
document.addEventListener('dragleave', (event) => {
  if (!dragDepth) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (!event.relatedTarget || !dragDepth) hideDropOverlay();
});
document.addEventListener('drop', (event) => {
  if (!hasDraggedFiles(event)) return;
  event.preventDefault();
  const files = Array.from(event.dataTransfer?.files || []);
  hideDropOverlay();
  void uploadFiles(files, '拖放');
});
document.addEventListener('dragend', hideDropOverlay);
document.addEventListener('paste', (event) => {
  const files = Array.from(event.clipboardData?.files || []);
  if (!files.length) return;
  event.preventDefault();
  void uploadFiles(files, '粘贴');
});
async function uploadFileInParts(file, directoryId, fileNo, fileCount) {
  const session = await api('/api/upload/init', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ directoryId, fileName: file.name, fileSize: file.size })
  });
  const partSize = Number(session.partSize);
  const totalPart = Number(session.totalPart);
  if (!Number.isFinite(partSize) || partSize <= 0 || !Number.isInteger(totalPart) || totalPart < 1) throw new Error('Invalid upload session');
  for (let partIndex = 1; partIndex <= totalPart; partIndex++) {
    const start = (partIndex - 1) * partSize;
    const chunk = file.slice(start, Math.min(start + partSize, file.size), file.type || 'application/octet-stream');
    const form = new FormData();
    Object.entries(session.fields || {}).forEach(([key, value]) => form.set(key, String(value)));
    form.set('partSize', String(chunk.size));
    form.set('partIndex', String(partIndex));
    form.set('file', chunk, file.name);
    setUploadStatus('正在后台上传 ' + fileNo + '/' + fileCount + '：' + file.name + '，分片 ' + partIndex + '/' + totalPart);
    await uploadPartWithRetry(session.uploadUrl, form, partIndex);
  }
}
async function uploadPartWithRetry(uploadUrl, form, partIndex) {
  let lastError;
  for (let attempt = 0; attempt <= 2; attempt++) {
    try {
      const result = await api(uploadUrl, { method: 'POST', body: form });
      if (result.code && result.code !== '0000') throw new Error('Upload part ' + partIndex + ' failed: ' + JSON.stringify(result));
      return result;
    } catch (e) {
      lastError = e;
      if (attempt < 2) await sleep(300 * (attempt + 1));
    }
  }
  throw lastError;
}
function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
function currentId() { return state.stack[state.stack.length - 1].id; }
function currentDirectoryName() { return state.stack[state.stack.length - 1].name; }
function token() { return $('token').value.trim(); }
async function api(path, init = {}) { const headers = new Headers(init.headers || {}); headers.set('Authorization', 'Bearer ' + token()); const res = await fetch(path, { ...init, headers }); if (!res.ok) { let msg = await res.text(); try { msg = JSON.parse(msg).error || msg; } catch (_) {} throw new Error(msg); } const ct = res.headers.get('Content-Type') || ''; return ct.includes('application/json') ? res.json() : res; }
async function load(page) {
  if (state.loading) return;
  if (typeof page === 'number') state.page = page;
  state.loading = true;
  setBusy(true);
  try {
    const data = await api('/api/list?parentId=' + currentId() + '&page=' + state.page + '&pageSize=' + state.pageSize);
    state.files = data.files || [];
    state.hasMore = !!data.hasMore;
    const v = $('token').value.trim();
    if (v) { try { localStorage.setItem('appToken', v); } catch (_) {} }
    render();
  } catch (e) {
    setStatus(e.message, 'error');
    if (/unauthorized|401|未授权|访问密码|认证/i.test(e.message)) {
      state.stack = [{ id: '0', name: '根目录' }];
      state.files = [];
      $('loginCloudBtn').style.display = 'none';
      render();
    }
  } finally { setBusy(false); state.loading = false; renderPager(); }
}
function renderPager() {
  $('pageInfo').textContent = '第 ' + (state.page + 1) + ' 页';
  $('pagePrev').disabled = state.page <= 0;
  $('pageNext').disabled = !state.hasMore;
}
$('pagePrev').onclick = () => { if (state.loading) return; if (state.page > 0) load(state.page - 1); };
$('pageNext').onclick = () => { if (state.loading) return; if (state.hasMore) load(state.page + 1); };
$('pageSizeSel').onchange = () => { state.pageSize = Number($('pageSizeSel').value) || 50; state.page = 0; load(); };
function render() {
  $('pathText').innerHTML = state.stack.map((x, i) =>
    (i > 0 ? '<span class="sep">/</span>' : '') +
    '<a class="crumb' + (i === state.stack.length - 1 ? ' current' : '') + '" data-idx="' + i + '">' + escapeHtml(x.name) + '</a>'
  ).join('');
  $('backBtn').disabled = state.stack.length <= 1;
  const rows = state.files.map(f => {
    const isDir = Number(f.type) === 0;
    const id = f.id || f.fid;
    const fid = f.fid || id;
    const name = f.name || id;
    const size = isDir ? '-' : formatSize(Number(f.size || 0));
    const time = formatTime(f.createTime || f.updateTime || f.uploadTime || f.modifyTime || '');
    const icon = iconForFile(f, isDir);
    const iconHtml = '<img class="file-icon" src="' + icon + '" alt="">';
    const nameHtml = '<span class="name">' + iconHtml + '<span class="file-name">' + escapeHtml(name) + '</span></span>';
    const check = '<input type="checkbox" class="rowcheck" data-id="' + escapeHtml(id) + '" data-fid="' + escapeHtml(fid) + '" data-type="' + (isDir ? 0 : 1) + '" data-name="' + escapeHtml(name) + '">';
    let inlineHtml, opsHtml;
    if (isDir) {
      inlineHtml =
        '<button data-open="' + escapeHtml(id) + '">打开</button>' +
        '<button class="abtn" data-folder-download data-id="' + escapeHtml(id) + '" data-name="' + escapeHtml(name) + '">下载</button>' +
        shareMenu(id, fid, 0) +
        moreMenu(id, 0);
    } else {
      inlineHtml =
        '<button class="abtn" data-preview data-fid="' + escapeHtml(fid) + '" data-name="' + escapeHtml(name) + '" data-type="1">预览</button>' +
        '<a class="abtn" rel="noreferrer" href="/api/download?fid=' + encodeURIComponent(fid) + '&name=' + encodeURIComponent(name) + '" data-link>下载</a>' +
        shareMenu(id, fid, 1) +
        moreMenu(id, 1);
    }
    opsHtml = opsMenu(id, fid, isDir ? 0 : 1, isDir, name);
    const actionsHtml = '<span class="inline-actions">' + inlineHtml + '</span><span class="ops-wrap">' + opsHtml + '</span>';
    return '<tr class="' + (isDir ? 'row-dir' : 'row-file') + '" data-id="' + escapeHtml(id) + '" data-type="' + (isDir ? 0 : 1) + '"><td class="col-check">' + check + '</td><td class="col-name">' + nameHtml + '</td><td class="col-hide-mobile">' + size + '</td><td class="col-hide-mobile">' + escapeHtml(time) + '</td><td class="col-ops"><div class="actions">' + actionsHtml + '</div></td></tr>';
  }).join('');
  $('fileRows').innerHTML = rows || '<tr><td colspan="5" class="muted">空目录</td></tr>';

  document.querySelectorAll('[data-open]').forEach(btn => btn.onclick = () => {
    if (state.loading) return;
    const file = state.files.find(f => (f.id || f.fid) === btn.dataset.open);
    state.stack.push({ id: btn.dataset.open, name: file?.name || btn.dataset.open });
    state.page = 0;
    load();
  });
  document.querySelectorAll('[data-link]').forEach(a => a.onclick = (event) => {
    event.preventDefault();
    window.open(a.href + '&auth=' + encodeURIComponent(token()), '_blank', 'noreferrer');
  });
  document.querySelectorAll('[data-more]').forEach(btn => btn.onclick = (e) => {
    e.stopPropagation();
    const menu = btn.parentElement.querySelector('.more-menu');
    const willOpen = menu.style.display !== 'block';
    document.querySelectorAll('.more-menu').forEach(m => { m.style.display = 'none'; m.classList.remove('open-up'); });
    menu.style.display = willOpen ? 'block' : 'none';
    if (willOpen) positionMenu(menu, btn);
  });
  document.querySelectorAll('[data-ops]').forEach(btn => btn.onclick = (e) => {
    e.stopPropagation();
    const menu = btn.parentElement.querySelector('.ops-menu');
    const willOpen = menu.style.display !== 'block';
    document.querySelectorAll('.ops-menu, .more-menu, .share-menu').forEach(m => { m.style.display = 'none'; m.classList.remove('open-up'); });
    menu.style.display = willOpen ? 'block' : 'none';
    if (willOpen) positionMenu(menu, btn);
  });
  document.querySelectorAll('[data-share]').forEach(btn => btn.onclick = (e) => {
    e.stopPropagation();
    const menu = btn.parentElement.querySelector('.share-menu');
    const willOpen = menu.style.display !== 'block';
    document.querySelectorAll('.share-menu').forEach(m => { m.style.display = 'none'; m.classList.remove('open-up'); });
    menu.style.display = willOpen ? 'block' : 'none';
    if (willOpen) positionMenu(menu, btn);
  });
  document.querySelectorAll('[data-share-day]').forEach(btn => btn.onclick = async (e) => {
    e.stopPropagation();
    const days = Number(btn.dataset.shareDay);
    const wrap = btn.closest('.share-menu');
    const shareBtn = wrap.parentElement.querySelector('[data-share]');
    const id = shareBtn.dataset.id;
    const fid = shareBtn.dataset.fid || id;
    const type = Number(shareBtn.dataset.type);
    const name = shareBtn.dataset.name || state.files.find(f => (f.id || f.fid) === id)?.name || id;
    document.querySelectorAll('.share-menu').forEach(m => m.style.display = 'none');
    let data = null;
    let shareError = "";
    try {
      data = await api('/api/share?fid=' + encodeURIComponent(id) + '&type=' + type + '&days=' + days, { method: 'POST' });
    } catch (err) { shareError = err.message; }
    showShareResult(data, [{ id, fid, type, name }], shareError);
  });
  document.querySelectorAll('[data-act]').forEach(btn => btn.onclick = async (e) => {
    e.stopPropagation();
    const act = btn.dataset.act;
    const id = btn.dataset.id;
    const type = Number(btn.dataset.type);
    try {
      if (act === 'rename') {
        const name = prompt('请输入新名称', state.files.find(f => (f.id || f.fid) === id)?.name || '');
        if (!name) return;
        await api('/api/rename?fid=' + encodeURIComponent(id) + '&type=' + type + '&name=' + encodeURIComponent(name), { method: 'POST' });
        setStatus('重命名成功', 'ok');
      } else if (act === 'delete') {
        if (!confirm('确定删除？')) return;
        await api('/api/delete?fid=' + encodeURIComponent(id) + '&type=' + type, { method: 'POST' });
        setStatus('删除成功', 'ok');
      } else if (act === 'move' || act === 'copy') {
        openFolderPicker(act, [{ id, type }]);
      } else if (act === 'detail') {
        const f = state.files.find((x) => (x.id || x.fid) === id);
        if (f) showFileDetail(f);
        return;
      }
      await load();
    } catch (err) {
      setStatus(err.message, 'error');
    }
  });
  document.querySelectorAll('[data-folder-download]').forEach(btn => btn.onclick = async (e) => {
    e.stopPropagation();
    const id = btn.dataset.id;
    const name = btn.dataset.name || id;
    await packDownload([{ id: id, fid: id, type: 0, name: name }], name);
  });
  document.querySelectorAll('[data-preview]').forEach(btn => btn.onclick = (e) => {
    e.stopPropagation();
    openPreview(btn.dataset.fid, btn.dataset.name, Number(btn.dataset.type));
  });
  document.querySelectorAll('#fileRows tr').forEach(tr => tr.onclick = (e) => {
    if (e.target.closest('.col-check') || e.target.closest('.actions')) return;
    if (state.loading) return;
    const id = tr.dataset.id;
    const type = Number(tr.dataset.type);
    const f = state.files.find(x => (x.id || x.fid) === id);
    if (!f) return;
    if (type === 0) {
      state.stack.push({ id, name: f.name || id });
      state.page = 0;
      load();
    } else {
      openPreview(f.fid || id, f.name || id, type);
    }
  });
  document.querySelectorAll('.rowcheck').forEach(cb => cb.onchange = updateBulkBar);
  $('selectAll').checked = false;
  updateBulkBar();
}
function moreMenu(id, type) {
  return '<button data-more="1" data-id="' + escapeHtml(id) + '" data-type="' + type + '">更多</button>' +
    '<div class="more-menu" style="display:none">' +
    '<button data-act="rename" data-id="' + escapeHtml(id) + '" data-type="' + type + '">重命名</button>' +
    '<button data-act="move" data-id="' + escapeHtml(id) + '" data-type="' + type + '">移动</button>' +
    '<button data-act="copy" data-id="' + escapeHtml(id) + '" data-type="' + type + '">复制</button>' +
    '<button data-act="detail" data-id="' + escapeHtml(id) + '" data-type="' + type + '">详情</button>' +
    '<button class="danger" data-act="delete" data-id="' + escapeHtml(id) + '" data-type="' + type + '">删除</button>' +
    '</div>';
}
function shareMenu(id, fid, type) {
  return '<button data-share="1" data-id="' + escapeHtml(id) + '" data-fid="' + escapeHtml(fid) + '" data-type="' + type + '">分享</button>' +
    '<div class="share-menu" style="display:none">' +
    '<button class="active" data-share-day="1">1 天</button>' +
    '<button data-share-day="7">7 天</button>' +
    '<button data-share-day="30">30 天</button>' +
    '<button data-share-day="0">永久</button>' +
    '</div>';
}
function opsMenu(id, fid, type, isDir, name) {
  const openBtn = isDir
    ? '<button data-open="' + escapeHtml(id) + '">打开</button>'
    : '<button class="abtn" data-preview data-fid="' + escapeHtml(fid) + '" data-name="' + escapeHtml(name) + '" data-type="1">预览</button>';
  const dlBtn = isDir
    ? '<button class="abtn" data-folder-download data-id="' + escapeHtml(id) + '" data-name="' + escapeHtml(name) + '">下载</button>'
    : '<a class="abtn" rel="noreferrer" href="/api/download?fid=' + encodeURIComponent(fid) + '&name=' + encodeURIComponent(name) + '" data-link>下载</a>';
  return '<button data-ops="1" data-id="' + escapeHtml(id) + '" data-fid="' + escapeHtml(fid) + '" data-type="' + type + '" data-name="' + escapeHtml(name) + '">操作</button>' +
    '<div class="ops-menu" style="display:none">' +
      '<div class="ops-group">' + openBtn + dlBtn + '</div>' +
      '<div class="ops-group">' + shareMenu(id, fid, type) + '</div>' +
      '<div class="ops-group">' +
        '<button data-act="rename" data-id="' + escapeHtml(id) + '" data-type="' + type + '">重命名</button>' +
        '<button data-act="move" data-id="' + escapeHtml(id) + '" data-type="' + type + '">移动</button>' +
        '<button data-act="copy" data-id="' + escapeHtml(id) + '" data-type="' + type + '">复制</button>' +
        '<button data-act="detail" data-id="' + escapeHtml(id) + '" data-type="' + type + '">详情</button>' +
        '<button class="danger" data-act="delete" data-id="' + escapeHtml(id) + '" data-type="' + type + '">删除</button>' +
      '</div>' +
    '</div>';
}
const IMG_EXT = ['jpg','jpeg','png','gif','webp','bmp','svg','heic','avif','tiff','tif','ico'];
const VID_EXT = ['mp4','mkv','mov','avi','flv','webm','m4v','wmv','mpeg','mpg','ogv','m3u8','ts','rmvb','rm','3gp'];
const AUD_EXT = ['mp3','flac','wav','aac','ogg','m4a','ape','wma','opus','amr','mid','midi','aiff','alac','tta','wv','caf'];
const TXT_EXT = ['txt','md','csv','log','json','xml','html','htm','text','yml','yaml','ini','conf','bat','sh'];
function openPreview(fid, name, type) {
  if (Number(type) === 0) return;
  const ext = (name.split('.').pop() || '').toLowerCase();
  const safeName = escapeHtml(name);
  const viewUrl = '/api/view?fid=' + encodeURIComponent(fid) + '&name=' + encodeURIComponent(name) + '&auth=' + encodeURIComponent(token());
  const downloadUrl = '/api/download?fid=' + encodeURIComponent(fid) + '&name=' + encodeURIComponent(name) + '&auth=' + encodeURIComponent(token());
  $('previewName').textContent = name;
  $('previewDownload').href = downloadUrl;
  const body = $('previewBody');
  if (IMG_EXT.includes(ext)) {
    body.innerHTML = '<img draggable="false" src="' + viewUrl + '" alt="' + safeName + '">';
  } else if (VID_EXT.includes(ext)) {
    body.innerHTML = '<video src="' + downloadUrl + '" controls preload="auto" playsinline></video>';
  } else if (AUD_EXT.includes(ext)) {
    body.innerHTML =
      '<div class="audio-player">' +
        '<audio class="ap-audio" src="' + downloadUrl + '" preload="auto" style="display:none"></audio>' +
        '<button class="ap-toggle" type="button" aria-label="播放">▶</button>' +
        '<div class="ap-track" role="progressbar"><div class="ap-fill"></div><div class="ap-knob"></div></div>' +
        '<span class="ap-time">00:00 / 00:00</span>' +
      '</div>';
    setupAudioPlayer(body.querySelector('.audio-player'));
  } else if (TXT_EXT.includes(ext)) {
    body.innerHTML = '<div class="muted">加载中…</div>';
    fetch(viewUrl).then(r => r.text()).then(t => { body.innerHTML = '<pre>' + escapeHtml(t) + '</pre>'; })
      .catch(e => { body.innerHTML = '<div class="error">预览失败：' + escapeHtml(e.message) + '</div>'; });
  } else {
    body.innerHTML = '<div class="muted">暂不支持预览该文件类型（' + (ext ? escapeHtml(ext) : '未知') + '），请点击右上角“下载”保存到本地查看。</div>';
  }
  $('previewMask').style.display = 'flex';
}
function closePreview() { $('previewMask').style.display = 'none'; $('previewBody').innerHTML = ''; }
function setupAudioPlayer(root) {
  if (!root) return;
  const audio = root.querySelector('.ap-audio');
  const toggle = root.querySelector('.ap-toggle');
  const track = root.querySelector('.ap-track');
  const fill = root.querySelector('.ap-fill');
  const knob = root.querySelector('.ap-knob');
  const time = root.querySelector('.ap-time');
  const fmt = (s) => {
    if (!isFinite(s) || s < 0) s = 0;
    const m = Math.floor(s / 60), sec = Math.floor(s % 60);
    return String(m).padStart(2, '0') + ':' + String(sec).padStart(2, '0');
  };
  const render = () => {
    const dur = audio.duration || 0, cur = audio.currentTime || 0;
    const pct = dur > 0 ? Math.min(100, (cur / dur) * 100) : 0;
    fill.style.width = pct + '%';
    knob.style.left = pct + '%';
    time.textContent = fmt(cur) + ' / ' + fmt(dur);
  };
  toggle.addEventListener('click', () => {
    if (audio.paused) audio.play(); else audio.pause();
  });
  audio.addEventListener('play', () => { toggle.textContent = '⏸'; });
  audio.addEventListener('pause', () => { toggle.textContent = '▶'; });
  audio.addEventListener('timeupdate', render);
  audio.addEventListener('loadedmetadata', render);
  audio.addEventListener('ended', () => { toggle.textContent = '▶'; render(); });
  const seek = (e) => {
    const rect = track.getBoundingClientRect();
    const x = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    if (audio.duration) audio.currentTime = x * audio.duration;
  };
  track.addEventListener('click', seek);
  render();
}
function showFileDetail(file) {
  const isDir = Number(file.type) === 0;
  $('detailTitle').textContent = file.name || file.id || file.fid || '详情';
  const rows = [
    ['名称', file.name || '-'],
    ['ID', file.id || '-'],
    ['FID', file.fid || '-'],
    ['类型', isDir ? '文件夹' : '文件'],
    ['大小', isDir ? '-' : formatSize(Number(file.size || 0))],
    ['创建时间', formatTime(file.createTime || file.updateTime || file.uploadTime || file.shootingTime || '')],
    ['父目录 ID', file.parentDirectoryId || '-'],
  ];
  $('detailBody').innerHTML = '<table class="detail-table"><tbody>' +
    rows.map((r) => '<tr><th>' + escapeHtml(r[0]) + '</th><td>' + escapeHtml(String(r[1])) + '</td></tr>').join('') +
    '</tbody></table>';
  $('detailMask').style.display = 'flex';
}
$('detailClose').onclick = () => { $('detailMask').style.display = 'none'; };
$('detailMask').addEventListener('click', (e) => { if (e.target === $('detailMask')) $('detailMask').style.display = 'none'; });
async function showShareResult(data, items, shareError, bulk = false) {
  const url = (data && data.shareUrl) || '';
  const code = (data && data.shareCode) || '';
  const all = items || [];
  const files = all.filter((it) => Number(it.type) === 1);
  const folders = all.filter((it) => Number(it.type) === 0);
  let directHtml = '';
  let bedHtml = '';
  if (!bulk && files.length) {
    try {
      const res = await api('/api/direct', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fids: files.map((f) => f.fid || f.id) }),
      });
      const byFid = new Map((res.urls || []).map((u) => [u.fid, u.url]));
      const bedByFid = new Map((res.urls || []).map((u) => [u.fid, u.bedUrl]));
      const links = files
        .map((f, i) => {
          const fid = f.fid || f.id;
          const u = byFid.get(fid);
          if (!u) return null;
          return '<div style="display:flex;gap:8px;align-items:center;margin-bottom:6px"><input readonly value="' + escapeHtml(u) + '" data-direct-url class="gh-input">' +
            '<button class="primary" data-copy-direct>复制</button></div>';
        })
        .filter(Boolean);
      const bedLinks = files
        .map((f) => {
          const fid = f.fid || f.id;
          const b = bedByFid.get(fid);
          if (!b) return null;
          return '<div style="display:flex;gap:8px;align-items:center;margin-bottom:6px"><input readonly value="' + escapeHtml(b) + '" data-bed-url class="gh-input">' +
            '<button class="primary" data-copy-bed>复制</button></div>';
        })
        .filter(Boolean);
      if (links.length) {
        directHtml = '<div class="muted" style="margin-top:14px">下载直链：</div>' +
          '<div style="margin-top:6px">' + links.join('') + '</div>';
      }
      if (bedLinks.length) {
        bedHtml = '<div class="muted" style="margin-top:14px">文件床链接：</div>' +
          '<div style="margin-top:6px;display:flex;flex-direction:column;gap:8px">' + bedLinks.join('') + '</div>';
      }
    } catch (e) { /* ignore individual failures */ }
  }
  const titleNames = all.map((it) => it.name || it.fid || it.id).filter(Boolean);
  const titleText = titleNames.length === 1 ? titleNames[0] : (titleNames.length > 1 ? '已选 ' + titleNames.length + ' 个项目' : '分享');
  const titleEl = $('shareResultTitle');
  if (titleEl) titleEl.textContent = titleText;
  const needPack = folders.length > 0 || all.length > 1;
  if (needPack) {
    try {
      const res = await api('/api/pack-url', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items: all.map((it) => ({ id: it.id, fid: it.fid || it.id, type: it.type })) }),
      });
      if (res && res.url) {
        directHtml += '<div class="muted" style="margin-top:14px">压缩包直链（包含所选 ' + all.length + ' 个项目的 zip 打包下载）：</div>' +
          '<div style="margin-top:6px;display:flex;gap:8px;align-items:center"><input readonly value="' + escapeHtml(res.url) + '" class="gh-input">' +
          '<button class="primary" data-copy-pack>复制</button></div>';
      }
    } catch (e) { /* ignore pack failures */ }
  }
  let headHtml;
  if (url) {
    headHtml =
      '<div class="muted" style="margin-bottom:8px">分享链接' + (code ? '（提取码：' + escapeHtml(code) + '）' : '') + '：</div>' +
      '<div style="display:flex;gap:8px;align-items:center"><input id="shareResultUrl" readonly value="' + escapeHtml(url) + '" class="gh-input">' +
      '<button id="shareResultCopy" class="primary">复制</button></div>';
  } else {
    headHtml = '<div class="error" style="margin-bottom:8px">分享页生成失败' + (shareError ? '（' + escapeHtml(shareError) + '）' : '') + '，但以下为已解析的直链：</div>';
  }
  $('shareResultBody').innerHTML = headHtml + directHtml + bedHtml;
  $('shareResultMask').style.display = 'flex';
  setShareStatus('');
  const copyBtn = $('shareResultCopy');
  if (copyBtn) copyBtn.onclick = () => {
    const text = $('shareResultUrl').value;
    if (navigator.clipboard) navigator.clipboard.writeText(text).catch(() => {});
    setShareStatus('已复制分享链接', 'ok');
  };
  const copyBedBtn = $('shareResultCopyBed');
  if (copyBedBtn) copyBedBtn.onclick = () => {
    const urls = Array.from(document.querySelectorAll('[data-bed-url]')).map((el) => el.value).join('\n');
    if (navigator.clipboard) navigator.clipboard.writeText(urls).catch(() => {});
    setShareStatus('已复制文件床链接', 'ok');
  };
  document.querySelectorAll('[data-copy-bed]').forEach((btn) => {
    btn.onclick = () => {
      const input = btn.previousElementSibling;
      if (input && navigator.clipboard) navigator.clipboard.writeText(input.value).catch(() => {});
      setShareStatus('已复制文件床链接', 'ok');
    };
  });
  document.querySelectorAll('[data-copy-direct]').forEach((btn) => {
    btn.onclick = () => {
      const input = btn.previousElementSibling;
      if (input && navigator.clipboard) navigator.clipboard.writeText(input.value).catch(() => {});
      setShareStatus('已复制下载直链', 'ok');
    };
  });
  document.querySelectorAll('[data-copy-pack]').forEach((btn) => {
    btn.onclick = () => {
      const input = btn.previousElementSibling;
      if (input && navigator.clipboard) navigator.clipboard.writeText(input.value).catch(() => {});
      setShareStatus('已复制压缩包直链', 'ok');
    };
  });
}
$('shareResultClose').onclick = () => { $('shareResultMask').style.display = 'none'; setShareStatus(''); };
$('shareResultMask').addEventListener('click', (e) => { if (e.target === $('shareResultMask')) { $('shareResultMask').style.display = 'none'; setShareStatus(''); } });

// ---- Cloud login (phone + SMS) ----
async function refreshLoginStatus() {
  try {
    const data = await fetch('/api/login/status', { headers: { 'Authorization': 'Bearer ' + token() } }).then((r) => r.json());
    $('loginCloudBtn').style.display = data.admin ? '' : 'none';
    $('loginStatus').textContent = data.configured ? '当前已配置云盘令牌，重新登录将覆盖。' : '尚未配置云盘令牌。';
    return !!data.admin;
  } catch (_) {
    $('loginCloudBtn').style.display = 'none';
    $('loginStatus').textContent = '';
    return false;
  }
}
$('loginCloudBtn').onclick = () => { refreshLoginStatus(); $('loginMask').style.display = 'flex'; };
$('loginClose').onclick = () => { $('loginMask').style.display = 'none'; setModalStatus('loginStatusBar', ''); };
$('loginMask').addEventListener('click', (e) => { if (e.target === $('loginMask')) { $('loginMask').style.display = 'none'; setModalStatus('loginStatusBar', ''); } });
$('loginSendCode').onclick = async () => {
  const phone = $('loginPhone').value.trim();
  if (!/^1\d{10}$/.test(phone)) { setModalStatus('loginStatusBar', '请输入正确的手机号', 'error'); return; }
  const btn = $('loginSendCode');
  btn.disabled = true;
  try {
    setModalStatus('loginStatusBar', '正在发送验证码…', 'ok', false);
    const res = await fetch('/api/login/send-code', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token() },
      body: JSON.stringify({ phone }),
    });
    if (!res.ok) { let m = await res.text(); try { m = JSON.parse(m).error || m; } catch (_) {} throw new Error(m); }
    setModalStatus('loginStatusBar', '验证码已发送，请查收短信', 'ok');
    $('loginHint').textContent = '验证码已发送至 ' + phone + '，请填入后点击登录。';
    let left = 60;
    btn.textContent = left + ' 秒后重发';
    const timer = setInterval(() => {
      left -= 1;
      if (left <= 0) { clearInterval(timer); btn.disabled = false; btn.textContent = '发送验证码'; }
      else btn.textContent = left + ' 秒后重发';
    }, 1000);
  } catch (e) {
    setModalStatus('loginStatusBar', e.message, 'error');
    btn.disabled = false;
    btn.textContent = '发送验证码';
  }
};
$('loginVerify').onclick = async () => {
  const phone = $('loginPhone').value.trim();
  const code = $('loginCode').value.trim();
  if (!/^1\d{10}$/.test(phone)) { setModalStatus('loginStatusBar', '请输入正确的手机号', 'error'); return; }
  if (!code) { setModalStatus('loginStatusBar', '请输入验证码', 'error'); return; }
  const btn = $('loginVerify');
  btn.disabled = true;
  try {
    setModalStatus('loginStatusBar', '正在登录…', 'ok', false);
    const res = await fetch('/api/login/verify', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token() },
      body: JSON.stringify({ phone, code }),
    });
    if (!res.ok) { let m = await res.text(); try { m = JSON.parse(m).error || m; } catch (_) {} throw new Error(m); }
    setStatus('云盘登录成功', 'ok');
    $('loginMask').style.display = 'none';
    await load();
  } catch (e) { setModalStatus('loginStatusBar', e.message, 'error'); }
  finally { btn.disabled = false; }
};
$('resolveFab').onclick = () => { $('resolveMask').style.display = 'flex'; setTimeout(() => $('resolveInput').focus(), 0); };
$('resolveClose').onclick = () => { $('resolveMask').style.display = 'none'; setModalStatus('resolveStatus', ''); };
$('resolveMask').addEventListener('click', (e) => { if (e.target === $('resolveMask')) { $('resolveMask').style.display = 'none'; setModalStatus('resolveStatus', ''); } });
$('resolveInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('resolveExtract').click(); });
$('resolveExtract').onclick = async () => {
  const url = $('resolveInput').value.trim();
  if (!url) { setModalStatus('resolveStatus', '请输入分享链接', 'error'); return; }
  const btn = $('resolveExtract');
  btn.disabled = true;
  const prev = btn.textContent;
  btn.textContent = '解析中…';
  try {
    setModalStatus('resolveStatus', '正在解析分享链接…', 'ok', false);
    const res = await api('/api/resolve', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url }),
    });
    if (!res || !res.url) throw new Error('未能解析出下载直链');
    $('resolveResult').value = res.url;
    const label = res.packed ? '打包下载' : '文件';
    $('resolveHint').textContent = res.name ? (label + '：' + res.name) : '解析成功。';
    setModalStatus('resolveStatus', res.packed ? '多文件分享，已生成打包直链' : '解析成功', 'ok');
  } catch (e) {
    $('resolveResult').value = '';
    setModalStatus('resolveStatus', e.message, 'error');
  } finally { btn.disabled = false; btn.textContent = prev; }
};
$('resolveCopy').onclick = () => {
  const v = $('resolveResult').value;
  if (!v) { setModalStatus('resolveStatus', '暂无可复制的直链', 'error'); return; }
  if (navigator.clipboard) navigator.clipboard.writeText(v).catch(() => {});
  setModalStatus('resolveStatus', '已复制下载直链', 'ok');
};
const picker = { stack: [], items: [], action: 'move', ids: [], busy: false };
function pickerCurrent() { return picker.stack[picker.stack.length - 1]; }
function openFolderPicker(action, items) {
  picker.stack = [{ id: '0', name: '根目录' }];
  picker.action = action;
  picker.ids = items;
  picker.busy = false;
  $('pickerTitle').textContent = (action === 'move' ? '移动到' : '复制到') + ' - 选择目标文件夹';
  $('pickerMask').style.display = 'flex';
  pickerLoad();
}
function renderPickerPath() {
  $('pickerPath').innerHTML = picker.stack.map((x, i) =>
    (i > 0 ? '<span class="sep">/</span>' : '') +
    '<a class="crumb' + (i === picker.stack.length - 1 ? ' current' : '') + '" data-idx="' + i + '">' + escapeHtml(x.name) + '</a>'
  ).join('');
  $('pickerPath').querySelectorAll('.crumb').forEach((c) => {
    c.onclick = () => {
      const idx = Number(c.dataset.idx);
      if (idx < picker.stack.length - 1) { picker.stack = picker.stack.slice(0, idx + 1); pickerLoad(); }
    };
  });
}
function renderPicker() {
  const rows = picker.items.map((f) => {
    const id = f.id || f.fid;
    const name = f.name || id;
    return '<div class="picker-row" data-id="' + escapeHtml(id) + '"><img class="file-icon" src="' + FILE_ICONS.folder + '" alt=""><span class="name">' + escapeHtml(name) + '</span><span class="muted">进入 ›</span></div>';
  }).join('');
  $('pickerList').innerHTML = rows || '<div class="picker-empty">此目录没有子文件夹</div>';
  $('pickerList').querySelectorAll('.picker-row').forEach((r) => {
    r.onclick = () => {
      picker.stack.push({ id: r.dataset.id, name: r.querySelector('.name').textContent });
      pickerLoad();
    };
  });
}
async function pickerLoad() {
  const id = pickerCurrent().id;
  $('pickerList').innerHTML = '<div class="picker-empty">加载中…</div>';
  renderPickerPath();
  try {
    const data = await api('/api/list?parentId=' + id);
    picker.items = (data.files || []).filter((f) => Number(f.type) === 0);
    renderPicker();
  } catch (e) {
    $('pickerList').innerHTML = '<div class="picker-empty error">' + escapeHtml(e.message) + '</div>';
  }
}
async function pickerConfirm() {
  if (picker.busy) return;
  const target = pickerCurrent();
  picker.busy = true;
  $('pickerMask').style.display = 'none';
  await doMoveCopy(picker.action, picker.ids, target.id, target.name);
}
async function doMoveCopy(action, items, targetId, targetName) {
  setBusy(true);
  try {
    const dirList = items.filter((it) => Number(it.type) === 0).map((it) => it.id);
    const fileList = items.filter((it) => Number(it.type) === 1).map((it) => it.id);
    const path = action === 'move' ? '/api/move' : '/api/copy';
    await api(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetDirId: targetId, dirList, fileList }),
    });
    setStatus((action === 'move' ? '移动' : '复制') + '成功，目标：' + targetName, 'ok');
  } catch (err) { setStatus(err.message, 'error'); }
  finally { setBusy(false); }
  await load();
}
$('pickerClose').onclick = () => { $('pickerMask').style.display = 'none'; };
$('pickerSelectHere').onclick = pickerConfirm;
$('pickerMask').addEventListener('click', (e) => { if (e.target === $('pickerMask')) $('pickerMask').style.display = 'none'; });
function iconForFile(file, isDir) {
  if (isDir) return FILE_ICONS.folder;
  const name = String(file.name || '').toLowerCase();
  const ext = name.includes('.') ? name.split('.').pop() : '';
  const type = String(file.fileType || file.type || '');
  if (['jpg','jpeg','png','gif','webp','bmp','svg','heic','avif'].includes(ext)) return FILE_ICONS.image;
  if (['mp4','mkv','mov','avi','flv','webm','m4v','wmv','mpeg','mpg'].includes(ext)) return FILE_ICONS.video;
  if (['mp3','flac','wav','aac','ogg','wma','m4a','ape','alac','opus','mid','midi','aiff'].includes(ext)) return FILE_ICONS.music;
  if (['zip','rar','7z','tar','gz','bz2','xz','iso','tgz'].includes(ext)) return FILE_ICONS.archive;
  return FILE_ICONS.file;
}
function setBusy(value) { document.querySelectorAll('button').forEach(b => b.disabled = value); $('backBtn').disabled = value || state.stack.length <= 1; }
const messageToastTimers = {};
function hideMessageToast(id) {
  if (messageToastTimers[id]) { clearTimeout(messageToastTimers[id]); messageToastTimers[id] = null; }
  const el = $(id);
  if (!el) return;
  el.hidden = true;
  el.replaceChildren();
}
function setMessageToast(id, text, type) {
  hideMessageToast(id);
  if (!text) return;
  const el = $(id);
  const message = document.createElement('span');
  message.className = 'message-toast-text';
  message.textContent = text;
  el.className = 'message-toast ' + (type || '');
  el.setAttribute('role', type === 'error' ? 'alert' : 'status');
  el.replaceChildren(message);
  el.hidden = false;
  messageToastTimers[id] = setTimeout(() => hideMessageToast(id), 5000);
}
function setStatus(text, type) { setMessageToast('status', text, type); }
function setUploadStatus(text, type) { setMessageToast('uploadStatus', text, type); }
const modalStatusTimers = {};
function setModalStatus(id, text, type, autoClear) {
  const el = $(id);
  if (!el) return;
  el.textContent = text || '';
  el.className = 'status ' + (type || '');
  if (modalStatusTimers[id]) { clearTimeout(modalStatusTimers[id]); modalStatusTimers[id] = null; }
  if (text && autoClear !== false) modalStatusTimers[id] = setTimeout(() => { el.textContent = ''; el.className = 'status'; }, 4000);
}
function setShareStatus(text, type) { setModalStatus('shareResultStatus', text, type); }
function formatSize(n) { if (!n) return '0 B'; const units = ['B','KB','MB','GB']; let i = 0; while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; } return n.toFixed(i ? 1 : 0) + ' ' + units[i]; }
function formatTime(value) {
  const raw = String(value || '');
  if (!raw) return '-';
  if (/^\d{14}$/.test(raw)) return raw.slice(0, 4) + '-' + raw.slice(4, 6) + '-' + raw.slice(6, 8) + ' ' + raw.slice(8, 10) + ':' + raw.slice(10, 12) + ':' + raw.slice(12, 14);
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return raw;
  const pad = n => String(n).padStart(2, '0');
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes()) + ':' + pad(date.getSeconds());
}
function escapeHtml(v) { return String(v).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
function saveTokenFromNav() {
  const v = $('token').value.trim();
  if (!v) { try { localStorage.removeItem('appToken'); } catch (_) {} }
  load();
  refreshLoginStatus();
}
$('token').addEventListener('blur', saveTokenFromNav);
$('token').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('token').blur(); });
if ($('token').value.trim()) { load(); refreshLoginStatus(); }
</script>
</body>
</html>`;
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














