import { chromium } from "playwright";

const BASE_URL = process.env.BASE_URL || "http://127.0.0.1:8787";
const APP_TOKEN = process.env.APP_TOKEN || "local-test-token";

async function main() {
  const browser = await chromium.launch();
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));

  const ts = Date.now();
  const A = "move-src-" + ts;
  const B = "move-dst-" + ts;
  const names = [A, B];
  page.on("dialog", (d) => d.accept(names.shift()));

  await page.goto(BASE_URL + "/");
  await page.fill("#token", APP_TOKEN);
  await page.locator("#token").blur();
  await page.waitForSelector("#fileRows tr[data-id]", { timeout: 20000 });

  // Create source folder A and target folder B at root
  await page.click("#mkdirToolbarBtn");
  await page.waitForFunction(
    (name) => Array.from(document.querySelectorAll("#fileRows tr .file-name")).some((e) => e.textContent === name),
    A, { timeout: 20000 },
  );
  await page.click("#mkdirToolbarBtn");
  await page.waitForFunction(
    (name) => Array.from(document.querySelectorAll("#fileRows tr .file-name")).some((e) => e.textContent === name),
    B, { timeout: 20000 },
  );

  // Open the "more" menu for A and click move
  const rowA = page.locator("#fileRows tr", { hasText: A }).first();
  await rowA.locator('[data-more]').click();
  await rowA.locator('[data-act="move"]').click();

  // Folder picker should appear
  await page.waitForSelector("#pickerMask", { state: "visible", timeout: 10000 });
  await page.waitForSelector("#pickerList .picker-row", { timeout: 20000 });

  // Navigate into target folder B, then select current directory
  await page.locator("#pickerList .picker-row", { hasText: B }).first().click();
  await page.click("#pickerSelectHere");

  // The picker hides and the list reloads. Verify A is gone from root.
  await page.waitForFunction(
    (name) => !Array.from(document.querySelectorAll("#fileRows tr .file-name")).some((e) => e.textContent === name),
    A, { timeout: 20000 },
  );

  // Verify A is now inside B
  const rowB = page.locator("#fileRows tr", { hasText: B }).first();
  await rowB.click();
  await page.waitForFunction(
    (name) => Array.from(document.querySelectorAll("#fileRows tr .file-name")).some((e) => e.textContent === name),
    A, { timeout: 20000 },
  );

  console.log("PASS: folder-picker move succeeded (A moved into B)");
  if (errors.length) console.error("Page errors:", errors);
  await browser.close();
}

main().catch((e) => {
  console.error("FAIL:", e);
  process.exit(1);
});
