import type { AddressInfo } from "node:net";
// @ts-ignore
import { createRelay } from "../relay/server.mjs";
import { startHarness } from "./harness.ts";

export async function relayHarness() {
  const SECRET = "relay-secret-0123456789abcdef0123456789";
  const cfg = { workerUrl: "", secret: SECRET, origins: new Set<string>(),
    rateBytes: Number(process.env.DEV_RELAY_MBPS || 40) * 125000, maxActive: 12, maxPerUser: 6,
    maxQueue: 8, queueWaitMs: 15000, idleMs: 60000, monthlyBytes: 2089e9, resetDay: 9 };
  const relay = createRelay(cfg);
  relay.usage.add(6.62e9); // 首页「剩余高速流量」演示用
  await new Promise<void>((r) => relay.server.listen(0, "127.0.0.1", () => r()));
  const relayUrl = `http://127.0.0.1:${(relay.server.address() as AddressInfo).port}`;

  const h = await startHarness({ RELAY_URL: relayUrl, RELAY_SECRET: SECRET, WOPAN_ZONE_URL: "" });
  cfg.workerUrl = h.base;
  cfg.origins.add(h.base.replace("localhost", "127.0.0.1"));
  cfg.origins.add(h.base.replace("127.0.0.1", "localhost"));
  h.mock.workerUploadRate = Number(process.env.DEV_WORKER_KBPS || 1024) * 1024; // 线上实测每连接约 300 KB/s
  return { h, relay, relayUrl };
}
