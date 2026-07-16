import { chromium } from "playwright";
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

// Floating button visible
await page.waitForSelector("#resolveFab", { state: "visible", timeout: 10000 });
await page.click("#resolveFab");
await page.waitForSelector("#resolveMask", { state: "visible", timeout: 10000 });

// Layout: line 1 input + 提取 button
if (!(await page.locator("#resolveInput").isVisible())) throw new Error("resolveInput missing");
const ph = await page.locator("#resolveInput").getAttribute("placeholder");
if (ph !== "请输入分享链接") throw new Error("wrong placeholder: " + ph);
if ((await page.locator("#resolveExtract").innerText()).trim() !== "提取") throw new Error("提取 button missing");
// Line 2: result box + 复制 button
if (!(await page.locator("#resolveResult").isVisible())) throw new Error("resolveResult missing");
if ((await page.locator("#resolveCopy").innerText()).trim() !== "复制") throw new Error("复制 button missing");
if (!(await page.locator("#resolveResult").getAttribute("readonly") !== null)) throw new Error("result should be readonly");
console.log("RESOLVE WIDGET LAYOUT OK");

// Empty input -> error, no crash
await page.click("#resolveExtract");
await page.waitForTimeout(300);

// Bad link -> backend returns 400, UI shows error, result stays empty
await page.fill("#resolveInput", "not-a-valid-link");
await page.click("#resolveExtract");
await page.waitForTimeout(1500);
if ((await page.locator("#resolveResult").inputValue()) !== "") throw new Error("result should be empty for bad link");
console.log("RESOLVE BAD LINK HANDLED OK");

// Real short link -> auto-resolves shareId+shareCode, returns direct link (no manual code)
await page.fill("#resolveInput", "https://pan.wo.cn/s/1A1s6U07285");
await page.click("#resolveExtract");
await page.waitForFunction(() => document.getElementById("resolveResult").value.startsWith("http"), { timeout: 30000 });
const resolved = await page.locator("#resolveResult").inputValue();
if (!/^https?:\/\/.*download/i.test(resolved)) throw new Error("unexpected resolved url: " + resolved);
console.log("RESOLVE SHORT LINK OK ->", resolved.slice(0, 60) + "...");

// Multi-file share -> packed download link + "打包下载" hint
await page.evaluate(() => { document.getElementById("resolveResult").value = ""; });
await page.fill("#resolveInput", "https://pan.wo.cn/s/1s1L6c07302");
await page.click("#resolveExtract");
await page.waitForFunction(() => document.getElementById("resolveResult").value.startsWith("http"), { timeout: 30000 });
const packed = await page.locator("#resolveResult").inputValue();
if (!/packdown/i.test(packed)) throw new Error("expected packdown url, got: " + packed);
const hint = await page.locator("#resolveHint").innerText();
if (!hint.includes("打包下载")) throw new Error("expected 打包下载 hint, got: " + hint);
console.log("RESOLVE MULTI-FILE PACK OK ->", packed.slice(0, 60) + "...");

// Copy -> feedback shows at MODAL BOTTOM (#resolveStatus inside modal), not top page status
await page.click("#resolveCopy");
await page.waitForFunction(() => {
  const el = document.getElementById("resolveStatus");
  return el && el.textContent && el.textContent.includes("已复制");
}, { timeout: 3000 });
const rStatusInModal = await page.evaluate(() => {
  const box = document.querySelector("#resolveMask .preview-box");
  const st = document.getElementById("resolveStatus");
  return box && st && box.contains(st);
});
if (!rStatusInModal) throw new Error("resolve status not inside modal");
console.log("RESOLVE MODAL BOTTOM STATUS OK:", await page.locator("#resolveStatus").innerText());

// Close via mask
await page.click("#resolveClose");
await page.waitForSelector("#resolveMask", { state: "hidden", timeout: 5000 });

if (errors.length) { console.error("Page errors:", errors); throw new Error("page errors"); }
console.log("PASS: resolve widget UI + error handling");
await b.close();
