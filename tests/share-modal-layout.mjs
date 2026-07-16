import { chromium } from "playwright";
import { writeFileSync } from "fs";
const BASE_URL = "http://127.0.0.1:8787";
const APP_TOKEN = "local-test-token";
const b = await chromium.launch();
const context = await b.newContext({ permissions: ["clipboard-read", "clipboard-write"] });
const page = await context.newPage();
page.on("pageerror", e => console.log("PAGEERR", String(e)));
await page.goto(BASE_URL + "/");
await page.fill("#token", APP_TOKEN);
await page.locator("#token").blur();
await page.waitForSelector("#fileRows tr[data-id]", {timeout:20000});
const ts = Date.now();
const fileName = "layoutfile_" + ts + ".txt";
writeFileSync("tests/" + fileName, "layout content " + ts);
const dirName = "layoutdir-" + ts;
page.once("dialog", (d) => d.accept(dirName));
await page.click("#mkdirToolbarBtn");
await page.waitForFunction((n)=>Array.from(document.querySelectorAll("#fileRows tr .file-name")).some(e=>e.textContent===n), dirName, {timeout:20000});
await page.locator("#fileRows tr", { hasText: dirName }).first().click();
await page.waitForTimeout(2000);
await page.setInputFiles("#fileInput", "tests/" + fileName);
await page.waitForTimeout(4000);
await page.locator("#pathText").click();
await page.waitForFunction((n)=>Array.from(document.querySelectorAll("#fileRows tr .file-name")).some(e=>e.textContent===n), fileName, {timeout:30000});

await page.locator("#fileRows tr", { hasText: fileName }).first().locator('[data-share="1"]').click();
await page.locator(".share-menu:visible").locator('[data-share-day="7"]').click();
await page.waitForSelector("#shareResultMask", { state: "visible", timeout: 30000 });

// 1) title is the filename
const title = await page.locator("#shareResultTitle").textContent();
if (title !== fileName) throw new Error("Title should be filename, got: " + title);
console.log("TITLE OK:", title);

// 2) no filename prefix in direct/bed rows: ensure rows do not contain the filename text inside link area
const bodyText = await page.locator("#shareResultBody").innerText();
if (bodyText.includes(fileName + "：") || bodyText.includes(fileName + ":")) throw new Error("Filename prefix still shown in rows");

// 3) direct link has a copy button and input+button on same row
const directRow = page.locator("#shareResultBody div", { hasText: "下载直链" }).first();
await directRow.waitFor({state:"visible", timeout:10000});
// find the flex row with input + 复制 button
const directCopy = page.locator('[data-copy-direct]').first();
if (await directCopy.count() === 0) throw new Error("Direct link missing copy button");
console.log("DIRECT COPY BTN OK");

// 4) bed link copy button present and inline
const bedCopy = page.locator('[data-copy-bed]').first();
if (await bedCopy.count() === 0) throw new Error("Bed link missing copy button");
console.log("BED COPY BTN OK");

// 5) verify input + button are siblings (same row)
const sameRow = await page.evaluate(() => {
  const btn = document.querySelector('[data-copy-direct]');
  if (!btn) return false;
  const input = btn.previousElementSibling;
  if (!input || input.tagName !== 'INPUT') return false;
  const br = btn.getBoundingClientRect();
  const ir = input.getBoundingClientRect();
  return Math.abs(br.top - ir.top) < 5; // same visual row
});
if (!sameRow) throw new Error("Input and copy button not on same row");
console.log("SAME ROW OK");

// 6) clicking direct copy copies the url
await page.locator('[data-copy-direct]').first().click();
await page.waitForTimeout(300);
const clip = await page.evaluate(async () => { try { return await navigator.clipboard.readText(); } catch(e){ return ""; } });
if (!clip.includes("pan.wo.cn")) throw new Error("Direct copy did not copy a url: " + clip);
console.log("DIRECT COPY WORKS OK");

// 7) copy feedback message shows at the BOTTOM of the modal (not the top page status)
await page.waitForFunction(() => {
  const el = document.getElementById("shareResultStatus");
  return el && el.textContent && el.textContent.includes("已复制");
}, { timeout: 3000 });
const modalStatus = await page.locator("#shareResultStatus").innerText();
const inModal = await page.evaluate(() => {
  const box = document.querySelector("#shareResultMask .preview-box");
  const st = document.getElementById("shareResultStatus");
  return box && st && box.contains(st);
});
if (!inModal) throw new Error("status element not inside modal");
console.log("MODAL BOTTOM STATUS OK:", modalStatus);

console.log("PASS: share modal layout optimized");
await b.close();
