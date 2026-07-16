import { chromium } from "playwright";
const BASE_URL = "http://127.0.0.1:8787";
const ADMIN_TOKEN = "local-test-token";
const b = await chromium.launch();
const page = await b.newPage();
page.on("pageerror", (e) => console.log("PAGEERR", String(e)));
await page.goto(BASE_URL + "/");

// 1) valid password -> list loads, admin login button visible
await page.fill("#token", ADMIN_TOKEN);
await page.locator("#token").blur();
await page.waitForSelector("#fileRows tr[data-id]", { timeout: 20000 });
await page.waitForFunction(() => { const el = document.getElementById("loginCloudBtn"); return el && el.style.display !== "none"; }, { timeout: 10000 });
console.log("VALID PASSWORD: LIST + LOGIN BTN OK");

// 2) clear password -> list cleared, 401 shown, login button hidden
await page.fill("#token", "");
await page.locator("#token").blur();
await page.waitForFunction(() => document.querySelectorAll("#fileRows tr[data-id]").length === 0, { timeout: 10000 });
const status1 = await page.locator("#status").innerText();
if (!/unauthorized|401|未授权|授权/i.test(status1)) throw new Error("empty password should show unauthorized, got: " + status1);
if (await page.locator("#loginCloudBtn").isVisible()) throw new Error("login button should be hidden after clearing password");
console.log("EMPTY PASSWORD: LIST CLEARED + 401 OK:", status1);

// 3) wrong password -> list stays cleared, 401 shown
await page.fill("#token", "totally-wrong");
await page.locator("#token").blur();
await page.waitForTimeout(1500);
if ((await page.locator("#fileRows tr[data-id]").count()) !== 0) throw new Error("wrong password should not show files");
const status2 = await page.locator("#status").innerText();
if (!/unauthorized|401|未授权|授权/i.test(status2)) throw new Error("wrong password should show unauthorized, got: " + status2);
console.log("WRONG PASSWORD: 401 OK:", status2);

console.log("PASS: auth clear/invalid handling");
await b.close();
