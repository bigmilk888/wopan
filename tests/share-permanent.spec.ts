import { test, expect } from "@playwright/test";

const BASE_URL = process.env.BASE_URL || "http://127.0.0.1:8787";
const APP_TOKEN = process.env.APP_TOKEN || "local-test-token";

test("permanent share (永久) succeeds", async ({ page }) => {
  // Login with the app token
  await page.goto(BASE_URL + "/");
  await page.fill("#token", APP_TOKEN);
  await page.click("#saveToken");

  // Wait for the file list to render
  await page.waitForSelector("#fileRows tr[data-id]", { timeout: 20000 });

  const folderName = "playwright-share-test-" + Date.now();

  // Create a new folder via the toolbar
  page.once("dialog", (dialog) => dialog.accept(folderName));
  await page.click("#mkdirToolbarBtn");

  // Wait until the new folder appears in the list
  await page.waitForFunction(
    (name) => Array.from(document.querySelectorAll("#fileRows tr .file-name")).some((e) => e.textContent === name),
    folderName,
    { timeout: 20000 },
  );

  // Find the row for the new folder and open its share menu
  const row = page.locator("#fileRows tr", { hasText: folderName }).first();
  await row.locator('[data-share="1"]').click();
  const shareMenu = row.locator(".share-menu");
  await expect(shareMenu).toBeVisible();

  // Click the "永久" (permanent) option
  await shareMenu.locator('[data-share-day="0"]').click();

  // Wait for the status area to show success with a share URL
  await page.waitForFunction(
    () => {
      const el = document.getElementById("status");
      return el && el.classList.contains("ok") && el.textContent && el.textContent.includes("shareUrl");
    },
    undefined,
    { timeout: 20000 },
  );

  const statusText = await page.locator("#status").textContent();
  expect(statusText).toContain("https://pan.wo.cn/s/");
});
