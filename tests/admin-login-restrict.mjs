import { chromium } from "playwright";
const BASE_URL = "http://127.0.0.1:8787";
const ADMIN_TOKEN = "local-test-token";
const GUEST_TOKEN = "guest-token";
const b = await chromium.launch();
const page = await b.newPage();
page.on("pageerror", (e) => console.log("PAGEERR", String(e)));

// Backend: guest can list but cannot access cloud-login endpoints; admin can
const guestList = await fetch(BASE_URL + "/api/list?page=0&pageSize=1", { headers: { Authorization: "Bearer " + GUEST_TOKEN } });
if (guestList.status !== 200) throw new Error("guest should be able to list, got " + guestList.status);
const guestSend = await fetch(BASE_URL + "/api/login/send-code", { method: "POST", headers: { Authorization: "Bearer " + GUEST_TOKEN, "Content-Type": "application/json" }, body: JSON.stringify({ phone: "15577323892" }) });
if (guestSend.status !== 403) throw new Error("guest send-code should be 403, got " + guestSend.status);
const guestVerify = await fetch(BASE_URL + "/api/login/verify", { method: "POST", headers: { Authorization: "Bearer " + GUEST_TOKEN, "Content-Type": "application/json" }, body: JSON.stringify({ phone: "15577323892", code: "000000" }) });
if (guestVerify.status !== 403) throw new Error("guest verify should be 403, got " + guestVerify.status);
console.log("BACKEND GUEST DENIED CLOUD LOGIN OK");

// admin verify with a bad code -> must NOT leak wopan tokens or raw upstream data in the response
const adminVerify = await fetch(BASE_URL + "/api/login/verify", { method: "POST", headers: { Authorization: "Bearer " + ADMIN_TOKEN, "Content-Type": "application/json" }, body: JSON.stringify({ phone: "15577323892", code: "000000" }) });
const adminVerifyText = await adminVerify.text();
if (/accessToken|refreshToken|access_token|refresh_token/i.test(adminVerifyText)) throw new Error("verify response leaks tokens: " + adminVerifyText);
console.log("BACKEND VERIFY NO TOKEN LEAK OK (" + adminVerify.status + ")");

const guestStatus = await (await fetch(BASE_URL + "/api/login/status", { headers: { Authorization: "Bearer " + GUEST_TOKEN } })).json();
if (guestStatus.admin !== false) throw new Error("guest status admin should be false");
const adminStatus = await (await fetch(BASE_URL + "/api/login/status", { headers: { Authorization: "Bearer " + ADMIN_TOKEN } })).json();
if (adminStatus.admin !== true) throw new Error("admin status admin should be true");
console.log("BACKEND STATUS ADMIN FLAG OK");

// Frontend: guest token -> 云盘登录 button hidden
await page.goto(BASE_URL + "/");
await page.fill("#token", GUEST_TOKEN);
await page.locator("#token").blur();
await page.waitForSelector("#fileRows tr[data-id]", { timeout: 20000 });
await page.waitForTimeout(800);
if (await page.locator("#loginCloudBtn").isVisible()) throw new Error("云盘登录 button should be hidden for guest");
console.log("GUEST: LOGIN BUTTON HIDDEN OK");

// Frontend: admin token -> 云盘登录 button visible
await page.fill("#token", ADMIN_TOKEN);
await page.locator("#token").blur();
await page.waitForTimeout(1200);
await page.waitForFunction(() => {
  const el = document.getElementById("loginCloudBtn");
  return el && el.style.display !== "none";
}, { timeout: 10000 });
if (!(await page.locator("#loginCloudBtn").isVisible())) throw new Error("云盘登录 button should be visible for admin");
console.log("ADMIN: LOGIN BUTTON VISIBLE OK");

console.log("PASS: admin-only cloud login restriction");
await b.close();
