import { chromium } from "playwright";
import { writeFileSync } from "fs";

const BASE_URL = process.env.BASE_URL || "http://127.0.0.1:8787";
const APP_TOKEN = process.env.APP_TOKEN || "local-test-token";

async function waitLoaded(page) {
  await page.waitForFunction(
    () => { const el = document.getElementById("status"); return !el || !el.textContent || !el.textContent.includes("加载中"); },
    undefined, { timeout: 20000 },
  );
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
  const dirName = "packtest-" + ts;

  // Create a folder at root, enter it, upload a file, then go back to root.
  page.once("dialog", (d) => d.accept(dirName));
  await page.click("#mkdirToolbarBtn");
  await page.waitForFunction(
    (name) => Array.from(document.querySelectorAll("#fileRows tr .file-name")).some((e) => e.textContent === name),
    dirName, { timeout: 20000 },
  );
  await page.locator("#fileRows tr", { hasText: dirName }).first().click();
  await waitLoaded(page);

  const filePath = "tests/_pack_sample.txt";
  writeFileSync(filePath, "pack download test " + ts);
  await page.setInputFiles("#fileInput", filePath);
  const fileName = "_pack_sample.txt";
  await page.waitForFunction(
    () => { const el = document.getElementById("status"); return !!el && el.textContent.includes("上传完成"); },
    undefined, { timeout: 30000 },
  );

  await page.click("#backBtn");
  await waitLoaded(page);
  await page.waitForFunction(
    (name) => Array.from(document.querySelectorAll("#fileRows tr .file-name")).some((e) => e.textContent === name),
    dirName, { timeout: 20000 },
  );

  const folderRow = page.locator("#fileRows tr", { hasText: dirName }).first();

  // 1) Folder action button order: 打开, 下载, 分享, 更多
  const actionTexts = await folderRow.locator(".actions > button").allInnerTexts();
  const expected = ["打开", "下载", "分享", "更多"];
  if (JSON.stringify(actionTexts) !== JSON.stringify(expected)) {
    throw new Error("Folder action order wrong: " + JSON.stringify(actionTexts));
  }
  console.log("FOLDER ACTIONS ORDER OK:", JSON.stringify(actionTexts));

  // 2) Folder download button triggers a zip download
  {
    const downloadPromise = page.waitForEvent("download", { timeout: 30000 });
    await folderRow.locator("[data-folder-download]").click();
    const dl = await downloadPromise;
    const suggested = dl.suggestedFilename();
    if (!suggested.endsWith(".zip")) throw new Error("Folder download not a zip: " + suggested);
    console.log("FOLDER DOWNLOAD OK:", suggested);
  }

  // 3) Folder share -> 压缩包直链 (packdown zip link)
  await folderRow.locator('[data-share="1"]').click();
  await page.locator(".share-menu:visible").locator('[data-share-day="7"]').click();
  await page.waitForSelector("#shareResultMask", { state: "visible", timeout: 30000 });
  await page.waitForFunction(
    () => { const b = document.getElementById("shareResultBody"); return !!b && b.textContent.includes("压缩包直链"); },
    undefined, { timeout: 30000 },
  );
  const shareText = await page.locator("#shareResultBody").innerText();
  const packMatch = shareText.match(/https:\/\/[^\s]*packdown[^\s]+/i);
  if (!packMatch) throw new Error("No packdown 压缩包直链 in folder share:\n" + shareText);
  console.log("FOLDER SHARE 压缩包直链 OK:", packMatch[0].slice(0, 60) + "...");
  await page.click("#shareResultClose");

  // 4) Batch share of the folder -> 压缩包直链
  let selected = false;
  for (let attempt = 0; attempt < 10 && !selected; attempt++) {
    await folderRow.locator(".rowcheck").check();
    try { await page.waitForSelector("#bulkBar", { state: "visible", timeout: 2000 }); selected = true; } catch (_) {}
  }
  if (!selected) throw new Error("bulk bar did not appear after selecting folder");

  await page.click("#bulkShare");
  await page.locator("#bulkShareMenu:visible").locator('[data-bulk-share-day="7"]').click();
  await page.waitForSelector("#shareResultMask", { state: "visible", timeout: 30000 });
  await page.waitForFunction(
    () => { const b = document.getElementById("shareResultBody"); return !!b && b.textContent.includes("压缩包直链"); },
    undefined, { timeout: 30000 },
  );
  console.log("BATCH SHARE 压缩包直链 OK");
  await page.click("#shareResultClose");

  // 5) Batch download of the folder -> zip download
  {
    const downloadPromise = page.waitForEvent("download", { timeout: 30000 });
    await page.click("#bulkDownload");
    const dl = await downloadPromise;
    if (!dl.suggestedFilename().endsWith(".zip")) throw new Error("Batch download not a zip");
    console.log("BATCH DOWNLOAD OK:", dl.suggestedFilename());
  }
  await page.click("#bulkClear");

  // 6) Pagination controls present and functional
  await page.waitForSelector("#pager", { timeout: 5000 });
  const pageInfo = await page.locator("#pageInfo").innerText();
  if (!pageInfo.includes("第")) throw new Error("Pager info missing: " + pageInfo);
  const nextDisabled = await page.locator("#pageNext").isDisabled();
  if (!nextDisabled) {
    await page.click("#pageNext");
    await page.waitForFunction(
      () => { const el = document.getElementById("pageInfo"); return !!el && el.textContent.replace(/\s/g, "").includes("第2页"); },
      undefined, { timeout: 20000 },
    );
    await page.click("#pagePrev");
    await page.waitForFunction(
      () => { const el = document.getElementById("pageInfo"); return !!el && el.textContent.replace(/\s/g, "").includes("第1页"); },
      undefined, { timeout: 20000 },
    );
    console.log("PAGINATION OK: next/prev navigation works");
  } else {
    console.log("PAGINATION OK: single page (next disabled)");
  }

  // Cleanup: delete the test folder
  await folderRow.locator('[data-more="1"]').click();
  page.once("dialog", (d) => d.accept());
  await folderRow.locator('.more-menu [data-act="delete"]').click();
  await waitLoaded(page);

  console.log("PASS: folder download, folder/batch share pack link, batch download, pagination");
  if (errors.length) { console.error("Page errors:", errors); process.exit(1); }
  await browser.close();
}

main().catch((e) => {
  console.error("FAIL:", e);
  process.exit(1);
});
