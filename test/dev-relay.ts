/**
 * Local playground for the upload relay: Worker (wrangler dev) + mock 沃盘 + relay, with the
 * Worker path slowed to 1 MB/s and the relay capped at 40 Mbps, so the browser's dual-channel
 * scheduling can be watched.   node test/dev-relay.ts   (log in with the test admin from harness.ts)
 */
import { cpSync, mkdtempSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
// @ts-ignore
import { createRelay } from "../relay/server.mjs";
import { startHarness } from "./harness.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SECRET = "relay-secret-0123456789abcdef0123456789";
const cfg: any = { workerUrl: "", secret: SECRET, origins: new Set<string>(), rateBytes: Number(process.env.DEV_RELAY_MBPS || 40) * 125000, maxActive: 12, maxPerUser: 6, maxQueue: 8, queueWaitMs: 15000, idleMs: 60000, monthlyBytes: 2089e9, resetDay: 9 };
const relay = createRelay(cfg);
relay.usage.add(6.62e9); // 首页「剩余高速流量」演示用
await new Promise<void>((r) => relay.server.listen(0, "127.0.0.1", () => r()));
const relayUrl = `http://127.0.0.1:${(relay.server.address() as AddressInfo).port}`;

const assets = mkdtempSync(join(tmpdir(), "wopan-assets-"));
cpSync(join(ROOT, "public"), assets, { recursive: true });

const h = await startHarness({ RELAY_URL: relayUrl, RELAY_SECRET: SECRET, WOPAN_ZONE_URL: "" }, { assets });
cfg.workerUrl = h.base;
cfg.origins.add(h.base.replace("localhost", "127.0.0.1"));
cfg.origins.add(h.base.replace("127.0.0.1", "localhost"));
h.mock.workerUploadRate = Number(process.env.DEV_WORKER_KBPS || 1024) * 1024; // 线上实测每连接约 300 KB/s
// kill -USR1 <pid> toggles the relay off/on to exercise the browser's fallback to the Worker.
const port = (relay.server.address() as AddressInfo).port;
let up = true;
process.on("SIGUSR1", () => {
  if (up) { relay.server.close(); relay.server.closeAllConnections?.(); up = false; console.log("relay DOWN"); }
  else { relay.server.listen(port, "127.0.0.1", () => console.log("relay UP")); up = true; }
});
// 一个别人的分享（文件夹 + 文件），用于试「直链解析」
{
  const m = h.mock;
  const top = m.addNode("other-root", "旅行照片", null);
  for (let i = 1; i <= 3; i++) m.addNode(top, `IMG_00${i}.jpg`, Buffer.alloc(200_000 * i, i));
  const sub = m.addNode(top, "第二天", null);
  m.addNode(sub, "视频.mp4", Buffer.alloc(1_500_000, 9));
  m.addNode(top, "空文件夹", null);
  const note = m.addNode("other-root", "说明.txt", Buffer.from("hello share"));
  console.log(`SHARE https://pan.wo.cn/share?shareId=${m.addShare([top, note])}&shareCode=ab12`);
}
console.log(`READY worker=${h.base} relay=${relayUrl} pid=${process.pid}`);
setInterval(() => {}, 1 << 30);
