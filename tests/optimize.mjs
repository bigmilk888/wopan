import { chromium } from "playwright";
import { writeFileSync } from "fs";

const BASE_URL = process.env.BASE_URL || "http://127.0.0.1:8787";
const APP_TOKEN = process.env.APP_TOKEN || "local-test-token";

async function main() {
  const browser = await chromium.launch();
  const context = await browser.newContext({ acceptDownloads: true });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));

  await page.goto(BASE_URL + "/");
  const ts = Date.now();

  // ---- Item 2: logo + 盼云 name ----
  const title = await page.title();
  if (title !== "盼云") throw new Error("Page title wrong: " + title);
  const logoSrc = await page.locator(".brand-logo").getAttribute("src");
  if (logoSrc !== "https://nos.netease.com/ysf/1d06b67d87ce6a7b5c9e501bf9d84054.png") {
    throw new Error("Brand logo src wrong: " + logoSrc);
  }
  const brandName = await page.locator(".brand-name").innerText();
  if (brandName !== "盼云") throw new Error("Brand name wrong: " + brandName);
  // old heading text is gone
  if (await page.locator("h1").count() !== 0) throw new Error("h1 heading still present");

  // ---- Item 1: page size dropdown only 10/50/100 ----
  const options = await page.locator("#pageSizeSel option").allInnerTexts();
  if (JSON.stringify(options) !== JSON.stringify(["10", "50", "100"])) {
    throw new Error("Page size options wrong: " + JSON.stringify(options));
  }
  const selected = await page.locator("#pageSizeSel").inputValue();
  if (selected !== "50") throw new Error("Default page size should be 50, got " + selected);

  // login
  await page.fill("#token", APP_TOKEN);
  await page.locator("#token").blur();
  await page.waitForSelector("#fileRows tr[data-id]", { timeout: 20000 });

  // upload two files into root for bulk share (type 1)
  const names = ["opt-a-" + ts + ".txt", "opt-b-" + ts + ".txt"];
  for (const n of names) {
    writeFileSync("tests/_opt_" + n, "optimize test " + n);
    await page.setInputFiles("#fileInput", "tests/_opt_" + n);
    await page.waitForFunction(
      (name) => Array.from(document.querySelectorAll("#fileRows tr .file-name")).some((e) => e.textContent === name),
      n, { timeout: 30000 },
    );
  }

  // select both files
  for (const n of names) {
    await page.locator("#fileRows tr", { hasText: n }).first().locator(".rowcheck").check();
  }
  await page.waitForSelector("#bulkBar", { state: "visible", timeout: 10000 });

  // bulk share -> 永久
  await page.click("#bulkShare");
  await page.waitForSelector("#bulkShareMenu", { state: "visible", timeout: 10000 });
  await page.click('[data-bulk-share-day="0"]');
  await page.waitForSelector("#shareResultMask", { state: "visible", timeout: 30000 });

  // only ONE share url
  const shareUrl = await page.locator("#shareResultUrl").inputValue();
  if (!/^https:\/\/pan\.wo\.cn\/s\/\S+$/.test(shareUrl)) throw new Error("Bulk share missing share url:\n" + shareUrl);

  // ---- Item 3: single 直链 for batch ----
  if (!/直链/.test(await page.locator("#shareResultBody").innerText())) {
    throw new Error("直链 section missing in batch share popup");
  }
  const directLinks = await page.locator("#shareResultBody a[href*='/api/download-zip']").count();
  if (directLinks !== 1) throw new Error("Expected exactly ONE combined direct link for batch share, got " + directLinks);

  await page.click("#shareResultClose");

  console.log("PASS: brand logo+盼云, page size 10/50/100, batch share single direct link");
  if (errors.length) {
    console.error("Page errors:", errors);
    await browser.close();
    process.exit(1);
  }
  await browser.close();
}

main().catch((e) => {
  console.error("FAIL:", e);
  process.exit(1);
});
