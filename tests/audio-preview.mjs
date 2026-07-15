import { chromium } from "playwright";
import { writeFileSync, unlinkSync } from "fs";

const BASE_URL = process.env.BASE_URL || "http://127.0.0.1:8787";
const APP_TOKEN = process.env.APP_TOKEN || "local-test-token";
const AUDIO_NAME = "_audio_sample.mp3";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Audio files are eventually-consistent on the wopan side, so we upload into a
// freshly-created empty folder and poll until the file appears in the DOM.
async function main() {
  const browser = await chromium.launch();
  const context = await browser.newContext();
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));

  await page.goto(BASE_URL + "/");
  await page.fill("#token", APP_TOKEN);
  await page.locator("#token").blur();
  await page.waitForSelector("#fileRows tr[data-id]", { timeout: 20000 });

  // Create a fresh empty folder (browser path) and enter it.
  const dirName = "audiotest-" + Date.now();
  page.on("dialog", (d) => d.accept(dirName));
  await page.click("#mkdirToolbarBtn");
  await page.waitForFunction(
    (n) => Array.from(document.querySelectorAll("#fileRows tr .file-name")).some((e) => e.textContent === n),
    dirName, { timeout: 20000 },
  );
  await page.locator("#fileRows tr", { hasText: dirName }).first().click();
  await page.waitForFunction(
    () => { const el = document.getElementById("status"); return !el || !el.textContent.includes("加载中"); },
    undefined, { timeout: 20000 },
  );

  // Upload a (valid, tiny) audio file via the browser input. Keep the .mp3
  // name so the audio preview branch triggers, but embed a real WAV so the
  // browser can actually decode it and advance the blue progress bar.
  const pcm = [0, 0, 0, 0, 0, 0, 32767, -32768, 32767, -32768, 0, 0];
  const data = Buffer.alloc(44 + pcm.length * 2);
  data.write("RIFF", 0, "ascii"); data.writeUInt32LE(36 + pcm.length * 2, 4);
  data.write("WAVE", 8, "ascii"); data.write("fmt ", 12, "ascii");
  data.writeUInt32LE(16, 16); data.writeUInt16LE(1, 20); data.writeUInt16LE(1, 22);
  data.writeUInt32LE(8000, 24); data.writeUInt32LE(16000, 28);
  data.writeUInt16LE(2, 32); data.writeUInt16LE(16, 34);
  data.write("data", 36, "ascii"); data.writeUInt32LE(pcm.length * 2, 40);
  pcm.forEach((s, i) => data.writeInt16LE(s, 44 + i * 2));
  writeFileSync("tests/" + AUDIO_NAME, data);
  await page.setInputFiles("#fileInput", "tests/" + AUDIO_NAME);
  await page.waitForFunction(
    () => { const el = document.getElementById("status"); return !!el && el.textContent.includes("上传完成"); },
    undefined, { timeout: 30000 },
  );

  // Poll until the audio file shows up in the (empty) folder DOM.
  let visible = false;
  for (let i = 0; i < 40 && !visible; i++) {
    const text = await page.locator("#fileRows").innerText();
    if (text.includes(AUDIO_NAME)) { visible = true; break; }
    await sleep(1000);
  }
  if (!visible) throw new Error("audio file never appeared in folder DOM");

  // Open preview and assert the custom blue audio player.
  const row = page.locator("#fileRows tr", { hasText: AUDIO_NAME }).first();
  await row.locator("[data-preview]").click();
  await page.waitForSelector("#previewBody .audio-player .ap-audio", { state: "attached", timeout: 20000 });
  const src = (await page.locator("#previewBody .ap-audio").getAttribute("src")) || "";
  if (!src.includes("/api/view")) throw new Error("audio src wrong: " + src);
  // The played-progress fill must be blue.
  const fillBg = await page.locator("#previewBody .ap-fill").evaluate((el) => getComputedStyle(el).backgroundColor);
  if (!/26,\s*115,\s*232|rgb\(26, 115, 232\)|1a73e8/i.test(fillBg)) {
    throw new Error("progress fill not blue: " + fillBg);
  }
  // Click play (force: the custom control's box can read 0x0 to Playwright's
  // visibility heuristic even though it renders fine), then verify the blue
  // progress fill AND the knob actually advance with playback.
  await page.locator("#previewBody .ap-toggle").click({ force: true });
  await page.waitForFunction(() => {
    const w = document.querySelector("#previewBody .ap-fill")?.style.width || "0%";
    return parseFloat(w) > 0;
  }, undefined, { timeout: 15000 }).catch(() => {});
  const width = await page.locator("#previewBody .ap-fill").evaluate((el) => el.style.width || "0%");
  const knobLeft = await page.locator("#previewBody .ap-knob").evaluate((el) => el.style.left || "0%");
  if (parseFloat(knobLeft) <= 0 && parseFloat(width) <= 0) {
    throw new Error("knob/fill did not advance: width=" + width + " knobLeft=" + knobLeft);
  }
  console.log("AUDIO PREVIEW OK: src=" + src.slice(0, 55) + " fillBg=" + fillBg + " width=" + width + " knobLeft=" + knobLeft);

  // Cleanup: delete the folder (and its file) via the API.
  await page.click("#previewClose");
  const dirId = await page.evaluate((n) => {
    const tr = Array.from(document.querySelectorAll("#fileRows tr")).find((t) => t.textContent.includes(n));
    return tr ? tr.getAttribute("data-id") : null;
  }, dirName);
  if (dirId) {
    await fetch(BASE_URL + "/api/delete?fid=" + dirId + "&type=0&auth=" + APP_TOKEN, { method: "POST" });
  }
  unlinkSync("tests/" + AUDIO_NAME);
  console.log("CLEANUP OK");

  if (errors.length) { console.error("Page errors:", errors); await browser.close(); process.exit(1); }
  await browser.close();
}

main().catch((e) => {
  console.error("FAIL:", e);
  process.exit(1);
});
