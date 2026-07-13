import { chromium } from "playwright";

const BASE_URL = process.env.BASE_URL || "http://127.0.0.1:8787";
const APP_TOKEN = process.env.APP_TOKEN || "local-test-token";

async function main() {
  const browser = await chromium.launch();
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));

  await page.goto(BASE_URL + "/");
  await page.fill("#token", APP_TOKEN);
  await page.locator("#token").blur();
  await page.waitForSelector("#fileRows tr[data-id]", { timeout: 20000 });

  const ts = Date.now();

  // Create two folders for batch share
  const shareNames = ["batchshare-a-" + ts, "batchshare-b-" + ts];
  for (const n of shareNames) {
    page.once("dialog", (d) => d.accept(n));
    await page.click("#mkdirToolbarBtn");
    await page.waitForFunction(
      (name) => Array.from(document.querySelectorAll("#fileRows tr .file-name")).some((e) => e.textContent === name),
      n, { timeout: 20000 },
    );
  }

  // 1) Batch share -> single link in popup
  for (const n of shareNames) {
    await page.locator("#fileRows tr", { hasText: n }).first().locator(".rowcheck").check();
  }
  await page.waitForSelector("#bulkBar", { state: "visible", timeout: 10000 });
  await page.click("#bulkShare");
  await page.waitForSelector("#bulkShareMenu", { state: "visible", timeout: 10000 });
  await page.click('[data-bulk-share-day="0"]');

  await page.waitForSelector("#shareResultMask", { state: "visible", timeout: 30000 });
  const shareUrl = await page.locator("#shareResultUrl").inputValue();
  if (!/^https:\/\/pan\.wo\.cn\/s\/\S+$/.test(shareUrl)) throw new Error("Unexpected share url: " + shareUrl);
  const urlCount = (shareUrl.match(/https:\/\/pan\.wo\.cn\/s\//g) || []).length;
  if (urlCount !== 1) throw new Error("Expected a single share link, got " + urlCount);
  console.log("BATCH SHARE: single link =", shareUrl);
  await page.click("#shareResultClose");

  // Create many folders to force the list to scroll
  const many = 25;
  const queue = [];
  for (let i = 0; i < many; i++) queue.push("sticky-" + ts + "-" + i);
  page.on("dialog", (d) => d.accept(queue.shift()));
  for (let i = 0; i < many; i++) {
    await page.click("#mkdirToolbarBtn");
  }
  await page.waitForFunction(
    (name) => Array.from(document.querySelectorAll("#fileRows tr .file-name")).some((e) => e.textContent === name),
    "sticky-" + ts + "-" + (many - 1), { timeout: 30000 },
  );

  // 2) Sticky header: list-head stays at top after scrolling
  const pos = await page.locator(".list-head").evaluate((el) => getComputedStyle(el).position);
  if (pos !== "sticky") throw new Error("list-head is not sticky: " + pos);

  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await page.waitForTimeout(300);
  const headBox = await page.locator(".list-head").boundingBox();
  if (!headBox || headBox.y > 5) throw new Error("Sticky header not at top after scroll, y=" + (headBox && headBox.y));
  // toolbar buttons still visible/clickable
  await page.locator("#reloadBtn").waitFor({ state: "visible" });

  console.log("PASS: batch share single-link popup + sticky header");
  if (errors.length) console.error("Page errors:", errors);
  await browser.close();
}

main().catch((e) => {
  console.error("FAIL:", e);
  process.exit(1);
});
