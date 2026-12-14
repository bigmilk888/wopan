import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { UploadScheduler } from "../public/upload/scheduler.js";
import { Slots } from "../relay/server.mjs";

function simulation(fast = true) {
  const calls: any[] = [];
  const completed: number[] = [];
  const controller = new AbortController();
  let online = true;
  const scheduler = new UploadScheduler({
    rates: () => ({ relay: 2 ** 20, worker: 2 ** 18, calibrated: true }),
    relayReady: (url: string) => !!url && fast,
    online: () => online,
    relayFailed: () => { fast = false; },
  });
  const start = (total: number, done: number[] = []) => scheduler.upload({
    total, done: new Set(done), bytes: () => 8 * 2 ** 20,
    relay: "local", signal: controller.signal,
    send(c: any) {
      return new Promise<void>((resolve, reject) => {
        calls.push({ ...c, resolve, reject });
        c.controller.signal.addEventListener("abort", () => reject(c.controller.signal.reason));
      });
    },
    commit(index: number) { completed.push(index); },
    notify() {},
  });
  return {
    calls, start, controller, completed, scheduler,
    online(value: boolean) { online = value; scheduler.wake(); },
    fast(value: boolean) { fast = value; scheduler.wake(); },
  };
}

describe("浏览器分片调度", () => {
  it("续传跳过已确认分片，完成即补位，末片无需等待定时器", async () => {
    const s = simulation();
    const upload = s.start(9, [2, 3]);
    await tick();
    assert.deepEqual(s.calls.map(c => c.index), [1, 4, 5, 6, 7, 8]);
    s.calls[3].resolve();
    await tick();
    assert.equal(s.calls[6].index, 9);
    s.calls.forEach(c => c.resolve());
    await tick();
    assert.equal(s.scheduler.jobs.size, 0);
    assert.equal(s.completed.length, 7);
    await upload;
  });

  it("多文件共享 6+8 个名额，关闭高速后标准通道补到 12 个", async () => {
    const s = simulation();
    const both = Promise.all([s.start(60), s.start(60)]);
    await tick();
    assert.deepEqual(s.scheduler.active, { relay: 6, worker: 8 });
    assert.deepEqual(s.calls.slice(0, 6).map(c => c.index), [1, 1, 2, 2, 3, 3]);
    s.fast(false);
    await tick();
    assert.deepEqual(s.scheduler.active, { relay: 6, worker: 12 });
    s.controller.abort();
    await assert.rejects(both, { name: "AbortError" });
    await tick();
    assert.equal(s.scheduler.running.size, 0);
    assert.equal(s.scheduler.jobs.size, 0);
  });

  it("高速失败立即回退，断网时不消耗重试次数，联网继续", async () => {
    const s = simulation();
    const upload = s.start(1);
    await tick();
    s.calls[0].reject({ status: 503, code: "relay_busy" });
    await tick();
    assert.equal(s.calls[1].ch, "worker");
    s.online(false);
    s.calls[1].reject({ status: 0 });
    await tick();
    assert.equal(s.calls.length, 2);
    s.online(true);
    await tick();
    s.calls[2].resolve();
    await upload;
    assert.deepEqual(s.completed, [1]);
  });

  it("空闲高速通道补传落后的标准分片，仅记录先到达的回执", async () => {
    const s = simulation(false);
    const upload = s.start(1);
    await tick();
    const [worker] = [...s.scheduler.running];
    worker.sentAt -= 5000;
    s.fast(true);
    await tick();
    assert.deepEqual(s.calls.map(c => c.ch), ["worker", "relay"]);
    s.calls[1].resolve();
    await upload;
    assert.equal(worker.controller.signal.aborted, true);
    assert.deepEqual(s.completed, [1]);
    await tick();
    assert.equal(s.scheduler.running.size, 0);
  });

  it("中转停滞自动释放，标准通道补传同一分片", async () => {
    const s = simulation();
    const upload = s.start(1);
    await tick();
    const [relay] = [...s.scheduler.running];
    relay.sentAt -= 21000;
    s.scheduler.wake();
    await tick();
    assert.ok(relay.controller.signal.aborted);
    assert.equal(s.calls[1].ch, "worker");
    s.calls[1].resolve();
    await upload;
    assert.deepEqual(s.completed, [1]);
  });

  it("重试退避不占名额，取消会清理重试定时器", async () => {
    const s = simulation(false);
    const upload = s.start(1);
    await tick();
    const [job] = [...s.scheduler.jobs];
    s.calls[0].reject({ status: 503 });
    await tick();
    assert.equal(job.retries.size, 1);
    assert.equal(s.scheduler.active.worker, 0);
    s.controller.abort();
    await assert.rejects(upload, { name: "AbortError" });
    assert.equal(s.scheduler.jobs.size, 0);
  });

  it("会话错误停止整个文件，释放其他请求", async () => {
    const s = simulation(false);
    const upload = s.start(4);
    await tick();
    s.calls[0].reject({ status: 403 });
    await assert.rejects(upload, { status: 403 });
    await tick();
    assert.equal(s.scheduler.active.worker, 0);
    assert.equal(s.calls.length, 4);
    assert.deepEqual(s.completed, []);
  });
});

describe("中转排队", () => {
  it("单用户达到上限不会堵住其他用户，断开的排队请求立即释放", async () => {
    const slots = new Slots({ maxActive: 2, maxPerUser: 1, maxQueue: 1, queueWaitMs: 2000 });
    const endA = await slots.acquire("a");
    const controller = new AbortController();
    const queued = slots.acquire("a", controller.signal);
    const endB = await slots.acquire("b");
    assert.equal(slots.active, 2);
    controller.abort();
    await assert.rejects(queued, { name: "AbortError" });
    assert.equal(slots.queue.length, 0);
    endB();
    endA();
    assert.equal(slots.active, 0);
  });
});
