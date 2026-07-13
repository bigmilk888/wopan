import { chromium } from "playwright";

const BASE_URL = process.env.BASE_URL || "http://127.0.0.1:8787";
const APP_TOKEN = process.env.APP_TOKEN || "local-test-token";

async function expectVisible(locator) {
  await locator.waitFor({ state: "visible", timeout: 10000 });
}

async function main() {
  const browser = await chromium.launch();
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));

  await page.goto(BASE_URL + "/");
  await page.fill("#token", APP_TOKEN);
  await page.locator("#token").blur();

  await page.waitForSelector("#fileRows tr[data-id]", { timeout: 20000 });

  const folderName = "playwright-share-test-" + Date.now();

  page.once("dialog", (dialog) => dialog.accept(folderName));
  await page.click("#mkdirToolbarBtn");

  await page.waitForFunction(
    (name) => Array.from(document.querySelectorAll("#fileRows tr .file-name")).some((e) => e.textContent === name),
    folderName,
    { timeout: 20000 },
  );

  const row = page.locator("#fileRows tr", { hasText: folderName }).first();
  await row.locator('[data-share="1"]').click();
  const shareMenu = row.locator(".share-menu");
  await expectVisible(shareMenu);

  await shareMenu.locator('[data-share-day="0"]').click();

  await page.waitForFunction(
    () => {
      const el = document.getElementById("status");
      return !!el && el.classList.contains("ok") && !!el.textContent && el.textContent.includes("shareUrl");
    },
    undefined,
    { timeout: 20000 },
  );

  const statusText = (await page.locator("#status").textContent()) || "";
  if (!statusText.includes("https://pan.wo.cn/s/")) {
    throw new Error("Permanent share did not return a share URL. Status:\n" + statusText);
  }

  console.log("PASS: permanent share succeeded");
  console.log(statusText);
  if (errors.length) {
    console.error("Page errors:", errors);
  }
  await browser.close();
}

main().catch((e) => {
  console.error("FAIL:", e);
  process.exit(1);
});
