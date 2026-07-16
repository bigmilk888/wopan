import { chromium } from "playwright";
const BASE_URL = "http://127.0.0.1:8787";
const APP_TOKEN = "local-test-token";
const b = await chromium.launch();
const context = await b.newContext({ permissions: ["clipboard-read", "clipboard-write"] });
const page = await context.newPage();
page.on("pageerror", e => console.log("PAGEERR", String(e)));
await page.goto(BASE_URL + "/");
await page.fill("#token", APP_TOKEN);
await page.locator("#token").blur();
await page.waitForSelector("#fileRows tr[data-id]", { timeout: 20000 });

// open login modal
await page.click("#loginCloudBtn");
await page.waitForSelector("#loginMask", { state: "visible", timeout: 10000 });

// elements present
for (const id of ["loginPhone", "loginCode", "loginSendCode", "loginVerify", "loginStatus"]) {
  if (await page.locator("#" + id).count() === 0) throw new Error("Missing login element: " + id);
}
console.log("LOGIN MODAL ELEMENTS OK");

// 1) modal width is ~half of the default 960px preview-box (480px)
const boxW = await page.locator("#loginMask .preview-box").evaluate((el) => el.getBoundingClientRect().width);
if (boxW > 600) throw new Error("Login modal too wide: " + boxW);
console.log("MODAL WIDTH OK:", Math.round(boxW));

// invalid phone -> client-side error shown at MODAL BOTTOM, no request sent, send button NOT disabled
await page.fill("#loginPhone", "123");
await page.click("#loginSendCode");
await page.waitForFunction(() => { const s = document.getElementById("loginStatusBar"); return !!s && s.classList.contains("error"); }, undefined, { timeout: 5000 });
const errText = await page.locator("#loginStatusBar").textContent();
if (!/手机号/.test(errText)) throw new Error("Expected phone-number error, got: " + errText);
const errInModal = await page.evaluate(() => {
  const box = document.querySelector("#loginMask .preview-box");
  const st = document.getElementById("loginStatusBar");
  return box && st && box.contains(st);
});
if (!errInModal) throw new Error("login status not inside modal");
if (await page.locator("#loginSendCode").isDisabled()) throw new Error("Send button should NOT be disabled on invalid-phone guard");
console.log("INVALID PHONE GUARD (MODAL BOTTOM) OK:", errText);

// status text reflects configured state
const statusText = await page.locator("#loginStatus").textContent();
console.log("LOGIN STATUS TEXT:", statusText);

// 2) valid-format phone -> send-code disables button + starts countdown (waits for countdown text)
await page.fill("#loginPhone", "15577323892");
await page.click("#loginSendCode");
await page.waitForFunction(() => {
  const el = document.getElementById("loginSendCode");
  return el && el.disabled === true && /秒后重发/.test(el.textContent);
}, undefined, { timeout: 15000 });
const cdText = await page.locator("#loginSendCode").textContent();
console.log("SEND CODE DISABLED + COUNTDOWN OK:", cdText);

// 3) verify button disables while a (failing) request is in flight, re-enables after response
await page.fill("#loginCode", "000000");
await page.click("#loginVerify");
// button must become disabled almost immediately (request in flight)
await page.waitForFunction(() => document.getElementById("loginVerify").disabled === true, undefined, { timeout: 3000 });
console.log("VERIFY DISABLED IN FLIGHT OK");
// after the response (cloud returns wrong-code error), it must re-enable
await page.waitForFunction(() => document.getElementById("loginVerify").disabled === false, undefined, { timeout: 15000 });
console.log("VERIFY RE-ENABLED AFTER RESPONSE OK");

// close modal
await page.click("#loginClose");
await page.waitForFunction(() => document.getElementById("loginMask").style.display === "none", undefined, { timeout: 5000 });
console.log("MODAL CLOSE OK");

console.log("PASS: cloud login UI wired + optimizations");
await b.close();
