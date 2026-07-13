import { chromium } from "playwright";

const BASE_URL = process.env.BASE_URL || "http://127.0.0.1:8787";
const APP_TOKEN = process.env.APP_TOKEN || "local-test-token";

async function main() {
  const browser = await chromium.launch();
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));

  await page.goto(BASE_URL + "/");

  // 1) No refresh-token button in nav; token width is ~2/3 of original (220 -> ~147)
  if (await page.locator("#refreshToken").count() !== 0) throw new Error("refreshToken button still present in nav");
  const tokenWidth = await page.locator("#token").evaluate((el) => parseFloat(getComputedStyle(el).width));
  if (tokenWidth < 130 || tokenWidth > 165) throw new Error("Token width not 2/3 of 220px: " + tokenWidth);

  await page.fill("#token", APP_TOKEN);
  await page.locator("#token").blur();
  await page.waitForSelector("#fileRows tr[data-id]", { timeout: 20000 });

  // Create two folders to select
  const ts = Date.now();
  const names = ["bulkshare-a-" + ts, "bulkshare-b-" + ts];
  for (const n of names) {
    page.once("dialog", (d) => d.accept(n));
    await page.click("#mkdirToolbarBtn");
    await page.waitForFunction(
      (name) => Array.from(document.querySelectorAll("#fileRows tr .file-name")).some((e) => e.textContent === name),
      n, { timeout: 20000 },
    );
  }

  // Select both checkboxes
  for (const n of names) {
    await page.locator("#fileRows tr", { hasText: n }).first().locator(".rowcheck").check();
  }

  // 2) Bulk bar order: 批量分享, 批量移动, 批量删除, 取消选择 ; no 批量复制
  await page.waitForSelector("#bulkBar", { state: "visible", timeout: 10000 });
  const bulkBtns = await page.locator("#bulkBar > button, #bulkBar .actions > button").allInnerTexts();
  const expected = ["批量下载", "批量分享", "批量移动", "批量删除", "取消选择"];
  if (JSON.stringify(bulkBtns) !== JSON.stringify(expected)) {
    throw new Error("Bulk bar order wrong: " + JSON.stringify(bulkBtns));
  }

  // 3) Bulk share -> pick 永久 -> single link popup
  await page.click("#bulkShare");
  await page.waitForSelector("#bulkShareMenu", { state: "visible", timeout: 10000 });
  await page.click('[data-bulk-share-day="0"]');

  await page.waitForSelector("#shareResultMask", { state: "visible", timeout: 30000 });
  const shareUrl = await page.locator("#shareResultUrl").inputValue();
  if (!/^https:\/\/pan\.wo\.cn\/s\/\S+$/.test(shareUrl)) throw new Error("Bulk share missing share url:\n" + shareUrl);
  const urlCount = (shareUrl.match(/https:\/\/pan\.wo\.cn\/s\//g) || []).length;
  if (urlCount !== 1) throw new Error("Expected a single batch share link, got " + urlCount);
  await page.click("#shareResultClose");

  console.log("PASS: removed refresh button, token width 2/3, bulk share added (single-link popup)");
  if (errors.length) console.error("Page errors:", errors);
  await browser.close();
}

main().catch((e) => {
  console.error("FAIL:", e);
  process.exit(1);
});
