import { chromium } from "playwright";
import { writeFileSync } from "fs";

const BASE_URL = process.env.BASE_URL || "http://127.0.0.1:8787";
const APP_TOKEN = process.env.APP_TOKEN || "local-test-token";
const SIGN_PARAM = process.env.SIGN_PARAM || "wopan-bed-sign-2026";
import crypto from "crypto";

function md5(input) {
  return crypto.createHash("md5").update(input).digest("hex");
}

async function main() {
  const browser = await chromium.launch();
  const context = await browser.newContext({ acceptDownloads: true });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));

  await page.goto(BASE_URL + "/");
  await page.fill("#token", APP_TOKEN);
  await page.locator("#token").blur();
  await page.waitForSelector("#fileRows tr[data-id]", { timeout: 20000 });

  const ts = Date.now();
  const fileName = "bedfile_" + ts + ".txt";
  const fileContent = "file bed test content " + ts;
  const filePath = "tests/" + fileName;
  writeFileSync(filePath, fileContent);

  // Create a folder, enter it, then upload the file (lands in parent/root), then go back to root
  const dirName = "beddir-" + ts;
  page.once("dialog", (d) => d.accept(dirName));
  await page.click("#mkdirToolbarBtn");
  await page.waitForFunction(
    (name) => Array.from(document.querySelectorAll("#fileRows tr .file-name")).some((e) => e.textContent === name),
    dirName, { timeout: 20000 },
  );
  await page.locator("#fileRows tr", { hasText: dirName }).first().click();
  await page.waitForTimeout(2000);
  await page.setInputFiles("#fileInput", filePath);
  await page.waitForTimeout(4000);
  await page.locator("#pathText").click();
  await page.waitForFunction(
    (name) => Array.from(document.querySelectorAll("#fileRows tr .file-name")).some((e) => e.textContent === name),
    fileName, { timeout: 30000 },
  );
  await page.waitForTimeout(2000);

  // Open share popup for the file
  await page.locator("#fileRows tr", { hasText: fileName }).first().locator('[data-share="1"]').click();
  await page.locator(".share-menu:visible").locator('[data-share-day="7"]').click();
  await page.waitForSelector("#shareResultMask", { state: "visible", timeout: 30000 });

  // Assert layout order: 分享链接 -> 下载直链 -> 文件床链接
  const bodyText = await page.locator("#shareResultBody").innerText();
  const idxShare = bodyText.indexOf("分享链接");
  const idxDirect = bodyText.indexOf("下载直链");
  const idxBed = bodyText.indexOf("文件床链接");
  if (idxShare < 0) throw new Error("Missing 分享链接 title");
  if (idxDirect < 0) throw new Error("Missing 下载直链 title");
  if (idxBed < 0) throw new Error("Missing 文件床链接 title (file bed not implemented)");
  if (!(idxShare < idxDirect && idxDirect < idxBed)) {
    throw new Error("Wrong order: share=" + idxShare + " direct=" + idxDirect + " bed=" + idxBed);
  }
  console.log("LAYOUT: 分享链接 < 下载直链 < 文件床链接 OK");

  // Assert bed url presence and shape
  const bedValue = await page.locator("[data-bed-url]").first().inputValue();
  if (!/\/api\/bed\?fid=[^&]+&sign=[a-f0-9]{32}$/.test(bedValue)) {
    throw new Error("Bed URL shape wrong: " + bedValue);
  }
  console.log("BED URL:", bedValue);

  // Extract fid and sign
  const fid = new URL(bedValue, BASE_URL).searchParams.get("fid");
  const sign = new URL(bedValue, BASE_URL).searchParams.get("sign");
  const expectedSign = md5(decodeURIComponent(fid) + SIGN_PARAM);
  if (sign !== expectedSign) {
    throw new Error("Bed sign mismatch: " + sign + " vs " + expectedSign);
  }

  await page.click("#shareResultClose");

  // 3) Public access (no APP_TOKEN) to bed url, default 302 redirect to download direct link
  const bedResp = await fetch(bedValue, { redirect: "manual" });
  const bedStatus = bedResp.status;
  const loc = bedResp.headers.get("location") || "";
  if (bedStatus !== 302) throw new Error("Bed default mode should be 302, got " + bedStatus);
  if (!/download\.pan\.wo\.cn/.test(loc)) throw new Error("Bed 302 Location should point to download direct link, got: " + loc);
  console.log("BED default (302): status=302 Location->" + loc);

  // 4) mode=proxy returns streamed content (200)
  const proxyUrl = bedValue + "&mode=proxy";
  const proxyResp = await fetch(proxyUrl);
  if (proxyResp.status !== 200) throw new Error("Proxy mode status not 200: " + proxyResp.status);
  const proxyBody = await proxyResp.text();
  if (!proxyBody.includes(fileContent)) throw new Error("Proxy mode body missing file content:\n" + proxyBody.slice(0, 200));
  console.log("BED proxy mode: status=200 content OK");

  // 5) Wrong sign -> 403 (no token required)
  const badUrl = bedValue.replace(/sign=[a-f0-9]{32}/, "sign=" + "0".repeat(32));
  const badResp = await fetch(badUrl);
  if (badResp.status !== 403) throw new Error("Wrong sign should be 403, got " + badResp.status);
  console.log("BED wrong sign: status=403 OK (no APP_TOKEN needed)");

  // 6) Missing sign -> 400
  const noSignUrl = bedValue.replace(/&sign=[a-f0-9]{32}/, "");
  const noSignResp = await fetch(noSignUrl);
  if (noSignResp.status !== 400 && noSignResp.status !== 403) throw new Error("Missing sign status wrong: " + noSignResp.status);

  console.log("PASS: file bed feature working");
  if (errors.length) console.error("Page errors:", errors);
  await browser.close();
}

main().catch((e) => {
  console.error("FAIL:", e);
  process.exit(1);
});
