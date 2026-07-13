import { chromium } from "playwright";
import { writeFileSync } from "fs";

const BASE_URL = process.env.BASE_URL || "http://127.0.0.1:8787";
const APP_TOKEN = process.env.APP_TOKEN || "local-test-token";

async function main() {
  const browser = await chromium.launch();
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));

  await page.goto(BASE_URL + "/");

  // 1) Token input moved to top nav, placeholder "请输入访问密码", no "Cloudflare Workers"
  const headerText = await page.locator("header").innerText();
  if (headerText.includes("Cloudflare Workers")) throw new Error("Header still shows 'Cloudflare Workers'");
  const tokenPlaceholder = await page.locator("#token").getAttribute("placeholder");
  if (tokenPlaceholder !== "请输入访问密码") throw new Error("Token placeholder wrong: " + tokenPlaceholder);
  if (await page.locator("aside").count() !== 0) throw new Error("Left aside still present");

  // Save token (blur) -> list loads
  await page.fill("#token", APP_TOKEN);
  await page.locator("#token").blur();
  await page.waitForSelector("#fileRows tr[data-id]", { timeout: 20000 });

  // 5) Toolbar order: 新建文件夹, 刷新, 上传, 返回 ; no 详情 in toolbar
  const toolbarBtns = await page.locator(".toolbar-actions button").allInnerTexts();
  const expected = ["新建文件夹", "刷新", "上传", "返回"];
  if (JSON.stringify(toolbarBtns) !== JSON.stringify(expected)) {
    throw new Error("Toolbar order wrong: " + JSON.stringify(toolbarBtns));
  }

  // 2) Upload button present in toolbar (not in sidebar)
  await page.locator("#uploadBtn").waitFor({ state: "visible" });

  // 3) mkdir no longer in sidebar ; already covered by aside absence
  // Create a folder to test detail + upload target
  const ts = Date.now();
  const folder = "layout-test-" + ts;
  page.once("dialog", (d) => d.accept(folder));
  await page.click("#mkdirToolbarBtn");
  await page.waitForFunction(
    (name) => Array.from(document.querySelectorAll("#fileRows tr .file-name")).some((e) => e.textContent === name),
    folder, { timeout: 20000 },
  );

  // 4) Per-row 详情 button in more-menu
  const row = page.locator("#fileRows tr", { hasText: folder }).first();
  await row.locator('[data-more]').click();
  if (await row.locator('[data-act="detail"]').count() === 0) throw new Error("No per-row detail button");
  await row.locator('[data-act="detail"]').click();
  await page.waitForSelector("#detailMask", { state: "visible", timeout: 10000 });
  const detailText = await page.locator("#detailBody").innerText();
  if (!detailText.includes(folder)) throw new Error("Detail modal missing folder name:\n" + detailText);
  await page.click("#detailClose");

  // 2) Upload a file via the new toolbar upload button
  const filePath = "tests/_upload_sample.txt";
  writeFileSync(filePath, "hello wopan " + ts);
  await page.setInputFiles("#fileInput", filePath);
  await page.waitForFunction(
    () => { const el = document.getElementById("status"); return !!el && el.classList.contains("ok") && !!el.textContent && el.textContent.includes("上传完成"); },
    undefined, { timeout: 30000 },
  );
  const uploaded = await page.$$eval("#fileRows tr .file-name", (els) => els.map((e) => e.textContent));
  if (!uploaded.includes("_upload_sample.txt")) throw new Error("Uploaded file not found in list: " + JSON.stringify(uploaded));

  console.log("PASS: layout optimized (nav token, toolbar order, upload, per-row detail)");
  if (errors.length) console.error("Page errors:", errors);
  await browser.close();
}

main().catch((e) => {
  console.error("FAIL:", e);
  process.exit(1);
});
