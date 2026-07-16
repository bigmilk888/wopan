import { chromium } from "playwright";
import { writeFileSync } from "fs";
const BASE_URL = "http://127.0.0.1:8787";
const APP_TOKEN = "local-test-token";
const b = await chromium.launch();
const page = await b.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
await page.goto(BASE_URL + "/");
await page.fill("#token", APP_TOKEN);
await page.locator("#token").blur();
await page.waitForSelector("#fileRows tr[data-id]", { timeout: 20000 });

const ts = Date.now();
const names = ["bulkshareopt-a-" + ts, "bulkshareopt-b-" + ts];
for (const n of names) {
  page.once("dialog", (d) => d.accept(n));
  await page.click("#mkdirToolbarBtn");
  await page.waitForFunction((name) => Array.from(document.querySelectorAll("#fileRows tr .file-name")).some((e) => e.textContent === name), n, { timeout: 20000 });
}
// also upload a file so there is a file (type 1) among selection
const fileName = "bulkshareopt-file-" + ts + ".txt";
writeFileSync("tests/" + fileName, "bulk content");
await page.setInputFiles("#fileInput", "tests/" + fileName);
await page.waitForFunction((name) => Array.from(document.querySelectorAll("#fileRows tr .file-name")).some((e) => e.textContent === name), fileName, { timeout: 30000 });
await page.waitForTimeout(1500);

for (const n of names.concat([fileName])) {
  await page.locator("#fileRows tr", { hasText: n }).first().locator(".rowcheck").check();
}
await page.waitForSelector("#bulkBar", { state: "visible", timeout: 10000 });
await page.click("#bulkShare");
await page.waitForSelector("#bulkShareMenu", { state: "visible", timeout: 10000 });
await page.click('[data-bulk-share-day="0"]');
await page.waitForSelector("#shareResultMask", { state: "visible", timeout: 30000 });

const bodyText = await page.locator("#shareResultBody").innerText();
// share link present
if (!bodyText.includes("分享链接")) throw new Error("Missing 分享链接 in bulk share");
// pack link present (folders / multiple items)
if (!bodyText.includes("压缩包直链")) throw new Error("Missing 压缩包直链 in bulk share:\n" + bodyText);
// direct / bed sections must NOT be present
if (bodyText.includes("下载直链")) throw new Error("Bulk share should NOT show 下载直链:\n" + bodyText);
if (bodyText.includes("文件床链接")) throw new Error("Bulk share should NOT show 文件床链接:\n" + bodyText);
// no per-file bed url inputs
if (await page.locator("[data-bed-url]").count() !== 0) throw new Error("Bulk share should not contain bed url inputs");
console.log("BULK SHARE OPTIMIZED OK (share link + pack link only)");

await page.click("#shareResultClose");
if (errors.length) console.error("Page errors:", errors);
console.log("PASS: bulk share shows only share link + pack link");
await b.close();
