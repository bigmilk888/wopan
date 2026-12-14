// Run against an isolated Worker + local relay + in-memory cloud drive. No production data.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { ADMIN } from "./harness.ts";
import { relayHarness } from "./relay-harness.ts";

const { h, relay } = await relayHarness();
const folder = await mkdtemp(join(tmpdir(), "wopan-browser-"));
const MB = 1024 ** 2;
const node = (name) => [...h.mock.nodes.values()].find(n => n.name === name);
// A five-second gap between status reports can coincide with the local
// Wrangler proxy closing an idle connection. Check the local Worker separately
// so a proxy exit is reported as such, instead of a misleading UI timeout.
let browser;
let workerError;
const heartbeat = setInterval(async () => {
  try {
    const r = await fetch(h.base + "/", { method: "HEAD", signal: AbortSignal.timeout(4000) });
    assert.equal(r.status, 200);
  } catch (e) {
    workerError ??= new Error("Local Worker unavailable during browser checks", { cause: e });
  }
}, 2000);
try {
  browser = await chromium.launch({ channel: "chrome", headless: true });
  const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1360, height: 850 } });
  const errors = [];
  const requests = [];
  page.on("pageerror", e => { console.error(e.message); errors.push(e.message); });
  page.on("request", req => requests.push(new URL(req.url()).pathname));
  const capture = async name => {
    await page.waitForTimeout(350);
    await page.screenshot({ path: `test-results/${name}.png` });
  };
  await page.goto(h.base);
  await page.waitForSelector("#loginForm");
  await capture("login");
  await page.fill("#loginUser", ADMIN.username);
  await page.fill("#loginPass", ADMIN.password);
  await page.click("#loginSubmit");
  await page.waitForSelector(".folder-tile");
  await page.waitForSelector("#trafficChip.ok");
  await page.waitForSelector("#storageLegend span");
  for (const path of ["/api/account", "/api/traffic"]) assert.equal(requests.filter(p => p === path).length, 1);
  await page.waitForTimeout(900);
  await capture("home");
  await page.click("#openRoot");
  await page.fill("#fileFilter", "HELLO");
  assert.equal(await page.locator(".row-item").count(), 1);
  await page.check("#checkAll");
  assert.equal(await page.innerText("#bulkCount"), "已选 1 项");
  await page.click("#bulkClear");
  await page.fill("#fileFilter", "");
  await page.selectOption("#sortFiles", "size");
  await page.click("#viewGrid");
  assert.equal(await page.locator(".grid-item").count(), 6);
  await page.click("#viewList");
  await capture("files");
  for (const width of [320, 390, 768, 1024]) {
    await page.setViewportSize({ width, height: 844 });
    for (const view of ["files", "admin", "home"]) {
      await page.goto(h.base + "/#/" + view);
      await page.waitForSelector(`#${view}View`);
      if (width === 390) await capture(view + "-mobile");
      assert.ok(await page.evaluate(() => document.body.scrollWidth <= innerWidth), `${view} overflows at ${width}px`);
    }
  }
  await page.setViewportSize({ width: 1360, height: 850 });
  const clear = async () => {
    await page.click("#uploadClear");
    await page.click("#uploadClose");
  };
  const batch = async (prefix, count, bytes) => {
    requests.length = 0;
    const elapsed = await page.evaluate(({prefix, count, bytes}) => {
      const dt = new DataTransfer();
      for (let i = 0; i < count; i++) {
        dt.items.add(new File([new Uint8Array(bytes).fill(i + 1)], prefix + i + ".bin"));
      }
      const input = document.getElementById("fileInput");
      input.files = dt.files;
      return new Promise((resolve, reject) => {
        const start = performance.now();
        const observer = new MutationObserver(() => {
          const error = document.querySelector("#uploadList .error");
          const done = document.querySelectorAll("#uploadList .done").length;
          if (!error && (done !== count || !document.getElementById("transferBadge").hidden)) return;
          observer.disconnect();
          clearTimeout(timer);
          if (error) reject(new Error(error.textContent));
          else resolve(Math.round(performance.now() - start));
        });
        const timer = setTimeout(() => reject(new Error("upload timeout")), 45000);
        observer.observe(document.getElementById("uploadPanel"), { attributes: true, subtree: true, childList: true });
        input.dispatchEvent(new Event("change"));
      });
    }, {prefix, count, bytes});
    for (let i = 0; i < count; i++) assert.ok(node(prefix + i + ".bin")?.content.equals(Buffer.alloc(bytes, i + 1)));
    const inits = requests.filter(p => p.startsWith("/api/upload/init")).length;
    const fast = requests.filter(p => p === "/part").length;
    const standard = requests.filter(p => p === "/api/upload/part").length;
    console.log({ prefix, count, bytes, elapsedMs: elapsed, inits, fast, standard });
    if (count > 1) assert.ok(inits < count);
    await clear();
    return {fast, standard};
  };
  assert.equal((await batch("fast", 32, 16384)).fast, 32);
  await page.click("#relaySwitch");
  assert.equal((await batch("standard", 32, 16384)).standard, 32);
  await page.click("#relaySwitch");
  let preflights = 0;
  relay.server.on("request", req => { if (req.method === "OPTIONS") preflights++; });
  assert.equal((await batch("large", 1, 32 * MB)).fast, 4);
  const mixed = await batch("mixed", 1, 96 * MB);
  assert.ok(mixed.fast && mixed.standard);
  console.log("Additional preflights after warmup:", preflights);
  assert.ok(preflights < mixed.fast + 4);

  // A small last part arrives before the full one. Pause and immediately resume.
  const file = { name: "resume.bin", mimeType: "application/octet-stream", buffer: Buffer.alloc(9 * MB, 7) };
  await page.setInputFiles("#fileInput", file);
  // Either channel can deliver the first receipt. The UI advances only after commit.
  await page.waitForSelector(".up-legend:has-text('1/2')");
  await capture("transfer");
  await page.click('#uploadList [title="暂停"]');
  await page.click('#uploadList [title="继续"]');
  await page.waitForSelector("#uploadList .done");
  assert.ok(node(file.name)?.content.equals(file.buffer));
  assert.equal(h.mock.state.uploadedParts.filter(p => p.size === MB).length, 1);
  await clear();

  await mkdir(join(folder, "sub"));
  await writeFile(join(folder, "example.txt"), "first");
  await writeFile(join(folder, "sub", "nested.txt"), "second");
  await page.setInputFiles("#folderInput", folder);
  await page.waitForSelector("#uploadList .group.done");
  assert.equal(node("nested.txt")?.content.toString(), "second");
  assert.equal(node("nested.txt")?.parent, node("sub")?.id);
  await clear();

  await page.context().setOffline(true);
  await page.setInputFiles("#fileInput", { ...file, name: "offline.txt", buffer: Buffer.from("resume on reconnect") });
  await page.waitForSelector("#uploadList .up-status:has-text('网络已断开')");
  await page.context().setOffline(false);
  await page.waitForSelector("#uploadList .done");
  assert.equal(node("offline.txt").content.toString(), "resume on reconnect");
  await clear();

  // Isolate the outage scenario from any earlier per-browser relay backoff.
  await page.evaluate(() => localStorage.removeItem("wopan.relayDown.v2"));
  await page.reload();
  await page.waitForSelector("#trafficChip.ok");
  relay.server.close();
  relay.server.closeAllConnections();
  const fallback = await batch("fallback", 1, 32768);
  assert.equal(fallback.fast, 1);
  assert.equal(fallback.standard, 1);
  assert.deepEqual(errors, []);
  if (workerError) throw workerError;
  console.log("Browser checks passed");
} catch (e) {
  throw workerError ?? e;
} finally {
  clearInterval(heartbeat);
  await browser?.close();
  relay.server.close();
  relay.server.closeAllConnections();
  await h.stop();
  await rm(folder, { recursive: true, force: true });
}
