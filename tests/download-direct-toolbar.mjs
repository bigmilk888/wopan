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
  await page.fill("#token", APP_TOKEN);
  await page.locator("#token").blur();
  await page.waitForSelector("#fileRows tr[data-id]", { timeout: 20000 });

  const ts = Date.now();

  // Create a fresh subfolder and navigate into it so the uploaded file is on page 0
  const dirName = "uploaddir-" + ts;
  page.once("dialog", (d) => d.accept(dirName));
  await page.click("#mkdirToolbarBtn");
  await page.waitForFunction(
    (name) => Array.from(document.querySelectorAll("#fileRows tr .file-name")).some((e) => e.textContent === name),
    dirName, { timeout: 20000 },
  );
  await page.locator("#fileRows tr", { hasText: dirName }).first().click();
  await page.waitForFunction(
    () => { const el = document.getElementById("status"); return !el || !el.textContent || !el.textContent.includes("加载中"); },
    undefined, { timeout: 20000 },
  );

  // Upload a file into the subfolder
  const filePath = "tests/_direct_sample.txt";
  writeFileSync(filePath, "direct link test " + ts);
  await page.setInputFiles("#fileInput", filePath);
  const fileName = "_direct_sample.txt";
  await page.waitForFunction(
    (name) => Array.from(document.querySelectorAll("#fileRows tr .file-name")).some((e) => e.textContent === name),
    fileName, { timeout: 30000 },
  );
  // Wait until the upload has fully settled (avoids a late re-render clearing the selection)
  await page.waitForFunction(
    () => { const el = document.getElementById("status"); return !!el && el.textContent.includes("上传完成"); },
    undefined, { timeout: 30000 },
  );

  // Select the file (retry: a re-render may transiently clear the checkbox)
  let selected = false;
  for (let attempt = 0; attempt < 10 && !selected; attempt++) {
    await page.locator("#fileRows tr", { hasText: fileName }).first().locator(".rowcheck").check();
    try { await page.waitForSelector("#bulkBar", { state: "visible", timeout: 2000 }); selected = true; } catch (_) {}
  }
  if (!selected) throw new Error("bulk bar did not appear after selecting file");

  // 1) Bulk bar order: 批量下载, 批量分享, 批量移动, 批量删除, 取消选择
  const bulkBtns = await page.locator("#bulkBar > button, #bulkBar .actions > button").allInnerTexts();
  const expected = ["批量下载", "批量分享", "批量移动", "批量删除", "取消选择"];
  if (JSON.stringify(bulkBtns) !== JSON.stringify(expected)) {
    throw new Error("Bulk bar order wrong: " + JSON.stringify(bulkBtns));
  }

  // 1b) Batch download triggers a download
  const downloadPromise = page.waitForEvent("download", { timeout: 20000 });
  await page.click("#bulkDownload");
  await downloadPromise;
  console.log("BATCH DOWNLOAD: download triggered");

  // 2) Share -> direct link (直链) shown in popup, starts with pan.wo.cn (not /s/)
  await page.locator("#fileRows tr", { hasText: fileName }).first().locator('[data-share="1"]').click();
  await page.locator('.share-menu:visible').locator('[data-share-day="7"]').click();
  await page.waitForSelector("#shareResultMask", { state: "visible", timeout: 30000 });
  await page.waitForFunction(
    () => { const b = document.getElementById("shareResultBody"); return !!b && b.textContent.includes("直链"); },
    undefined, { timeout: 20000 },
  );
  const bodyText = await page.locator("#shareResultBody").innerText();
  const directMatch = bodyText.match(/https:\/\/[a-z0-9.-]*pan\.wo\.cn(:\d+)?\/[^\s]+/gi) || [];
  const nonSharePage = directMatch.filter((u) => !u.includes("/s/"));
  if (nonSharePage.length === 0) throw new Error("No direct link (直链) found in share popup:\n" + bodyText);
  console.log("SHARE 直链:", nonSharePage[0]);
  await page.click("#shareResultClose");

  // 3) Toolbar path / 返回 are ~2 characters (2em) from the borders; compact height
  const toolbar = page.locator(".toolbar");
  const listHead = page.locator(".list-head");
  const pathText = page.locator("#pathText");
  const backBtn = page.locator("#backBtn");
  const fontSize = await toolbar.evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
  const expectedOffset = fontSize * 2; // 2 characters
  const lhBox = await listHead.boundingBox();
  const pathBox = await pathText.boundingBox();
  const backBox = await backBtn.boundingBox();
  if (!lhBox || !pathBox || !backBox) throw new Error("Missing bounding boxes");
  const leftGap = pathBox.x - lhBox.x;
  const rightGap = lhBox.x + lhBox.width - (backBox.x + backBox.width);
  if (Math.abs(leftGap - expectedOffset) > 6) throw new Error("Path left gap not ~2em: " + leftGap + " vs " + expectedOffset);
  if (Math.abs(rightGap - expectedOffset) > 6) throw new Error("返回 right gap not ~2em: " + rightGap + " vs " + expectedOffset);
  const toolbarMinH = await toolbar.evaluate((el) => getComputedStyle(el).minHeight);
  console.log("TOOLBAR: leftGap=" + Math.round(leftGap) + " rightGap=" + Math.round(rightGap) + " minHeight=" + toolbarMinH);

  console.log("PASS: bulk download, share direct link, toolbar spacing");
  if (errors.length) console.error("Page errors:", errors);
  await browser.close();
}

main().catch((e) => {
  console.error("FAIL:", e);
  process.exit(1);
});
