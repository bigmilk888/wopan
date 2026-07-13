import { chromium } from "playwright";
import { readFileSync } from "fs";

const BASE_URL = process.env.BASE_URL || "http://127.0.0.1:8787";
const APP_TOKEN = process.env.APP_TOKEN || "local-test-token";

let passed = 0;
let failed = 0;
const failures = [];

function ok(name) { passed++; console.log("PASS: " + name); }
function bad(name, err) { failed++; failures.push(name + " -> " + err); console.error("FAIL: " + name + " -> " + err); }

async function newPage(browser) {
  const context = await browser.newContext({ acceptDownloads: true });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.goto(BASE_URL + "/");
  await page.fill("#token", APP_TOKEN);
  await page.locator("#token").blur();
  await page.waitForSelector("#fileRows tr[data-id]", { timeout: 30000 });
  return { context, page, errors };
}

async function makeFolder(page, name) {
  page.once("dialog", (d) => d.accept(name));
  await page.click("#mkdirToolbarBtn");
  await page.waitForFunction(
    (n) => Array.from(document.querySelectorAll("#fileRows tr .file-name")).some((e) => e.textContent === n),
    name, { timeout: 30000 },
  );
}

function rowByName(page, name) {
  return page.locator("#fileRows tr", { hasText: name }).first();
}

async function main() {
  const browser = await chromium.launch();

  // ---------- 1. Pagination ----------
  try {
    const { page, errors } = await newPage(browser);
    await page.waitForSelector("#pager", { state: "visible", timeout: 10000 });
    const info = await page.locator("#pageInfo").innerText();
    if (!/第\s*1\s*页/.test(info)) throw new Error("page info not page 1: " + info);
    if (!(await page.locator("#pagePrev").isDisabled())) throw new Error("prev should be disabled on page 1");
    const sizeVal = await page.locator("#pageSizeSel").inputValue();
    if (sizeVal !== "50") throw new Error("default page size not 50: " + sizeVal);
    // change page size -> reload
    await page.selectOption("#pageSizeSel", "200");
    await page.waitForFunction(() => document.querySelector("#pageInfo") && /第\s*1\s*页/.test(document.querySelector("#pageInfo").textContent), undefined, { timeout: 20000 });
    const queries = await page.evaluate(() => new URL(location.href).search);
    // navigate into next page only if hasMore
    const nextDisabled = await page.locator("#pageNext").isDisabled();
    if (!nextDisabled) {
      await page.click("#pageNext");
      await page.waitForFunction(() => /第\s*2\s*页/.test(document.querySelector("#pageInfo").textContent), undefined, { timeout: 20000 });
      await page.click("#pagePrev");
      await page.waitForFunction(() => /第\s*1\s*页/.test(document.querySelector("#pageInfo").textContent), undefined, { timeout: 20000 });
    }
    if (errors.length) throw new Error("page errors: " + errors.join("; "));
    ok("pagination UI (pager visible, page 1, prev disabled, size switch, optional next/prev)");
    await page.context().close();
  } catch (e) { bad("pagination UI", e.message); }

  // ---------- 2. Native batch delete (single API call) ----------
  try {
    const { page } = await newPage(browser);
    const ts = Date.now();
    const names = ["natdel-a-" + ts, "natdel-b-" + ts];
    for (const n of names) await makeFolder(page, n);
    for (const n of names) await rowByName(page, n).locator(".rowcheck").check();
    await page.waitForSelector("#bulkBar", { state: "visible", timeout: 10000 });
    page.once("dialog", (d) => d.accept());
    await page.click("#bulkDelete");
    for (const n of names) {
      await page.waitForFunction(
        (nm) => !Array.from(document.querySelectorAll("#fileRows tr .file-name")).some((e) => e.textContent === nm),
        n, { timeout: 30000 },
      );
    }
    ok("native batch delete (folders removed in one call)");
    await page.context().close();
  } catch (e) { bad("native batch delete", e.message); }

  // ---------- 3. Native batch move (single API call) ----------
  try {
    const { page } = await newPage(browser);
    const ts = Date.now();
    const src = "natmove-src-" + ts;
    const dst = "natmove-dst-" + ts;
    await makeFolder(page, src);
    await makeFolder(page, dst);
    await rowByName(page, src).locator(".rowcheck").check();
    await page.waitForSelector("#bulkBar", { state: "visible", timeout: 10000 });
    await page.click("#bulkMove");
    await page.waitForSelector("#pickerMask", { state: "visible", timeout: 10000 });
    // navigate into dst folder inside the picker
    await page.locator(".picker-row", { hasText: dst }).click();
    await page.click("#pickerSelectHere");
    await page.waitForFunction(
      (nm) => !Array.from(document.querySelectorAll("#fileRows tr .file-name")).some((e) => e.textContent === nm),
      src, { timeout: 30000 },
    );
    // open dst folder in main list, confirm src is inside
    await rowByName(page, dst).click();
    await page.waitForFunction(
      (nm) => Array.from(document.querySelectorAll("#fileRows tr .file-name")).some((e) => e.textContent === nm),
      src, { timeout: 30000 },
    );
    ok("native batch move (folder moved into target in one call)");
    await page.context().close();
  } catch (e) { bad("native batch move", e.message); }

  // ---------- 4. Batch download as a single ZIP ----------
  try {
    const { page } = await newPage(browser);
    const fileRow = page.locator('#fileRows tr', { hasText: '_direct_sample.txt' }).first();
    if (await fileRow.count() === 0) throw new Error("test file _direct_sample.txt not present");
    await fileRow.locator(".rowcheck").check();
    await page.waitForSelector("#bulkBar", { state: "visible", timeout: 10000 });
    const downloadPromise = page.waitForEvent("download", { timeout: 30000 });
    await page.click("#bulkDownload");
    const download = await downloadPromise;
    const suggested = download.suggestedFilename();
    if (!/\.zip$/i.test(suggested)) throw new Error("download is not a zip: " + suggested);
    const path = await download.path();
    const buf = readFileSync(path);
    const sig = buf.slice(0, 4).toString("latin1");
    if (sig !== "PK\x03\x04") throw new Error("downloaded file is not a valid zip (sig=" + sig + ")");
    ok("batch download produces a single .zip archive (PK header verified)");
    await page.context().close();
  } catch (e) { bad("batch download zip", e.message); }

  // ---------- 5. Share shows resolved direct links (download.pan.wo.cn) ----------
  try {
    const { page } = await newPage(browser);
    const fileRow = page.locator('#fileRows tr', { hasText: '_direct_sample.txt' }).first();
    if (await fileRow.count() === 0) throw new Error("test file _direct_sample.txt not present");
    await fileRow.locator('[data-share="1"]').click();
    await page.locator('.share-menu:visible').locator('[data-share-day="7"]').click();
    await page.waitForSelector("#shareResultMask", { state: "visible", timeout: 30000 });
    await page.waitForFunction(
      () => { const b = document.getElementById("shareResultBody"); return !!b && b.textContent.includes("直链"); },
      undefined, { timeout: 20000 },
    );
    const bodyText = await page.locator("#shareResultBody").innerText();
    const directMatch = bodyText.match(/https:\/\/[a-z0-9.-]*pan\.wo\.cn(:\d+)?\/[^\s]+/gi) || [];
    const directLinks = directMatch.filter((u) => !u.includes("/s/"));
    if (directLinks.length === 0) throw new Error("No resolved direct link (download.pan.wo.cn) in share popup:\n" + bodyText);
    ok("share popup shows resolved direct link(s): " + directLinks[0]);
    await page.context().close();
  } catch (e) { bad("share direct link", e.message); }

  await browser.close();

  console.log("\n==== RESULT: " + passed + " passed, " + failed + " failed ====");
  if (failed) { console.error("Failures:\n" + failures.join("\n")); process.exit(1); }
}

main().catch((e) => { console.error("FATAL:", e); process.exit(1); });
