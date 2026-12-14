// One scheduler per tab. Only active requests hold slots. A job owns its pending
// indices, backoff timers and in-flight attempts, never a pool of sleeping loops.
export const LIMITS = { relay: 6, worker: 8, workerOnly: 12 };

export function partSeconds(channel, bytes, rates) {
  return Math.max(channel === 'relay' ? 1 : 3, bytes / rates[channel]);
}

export class UploadScheduler {
  constructor({ rates, relayReady, online, relayFailed }) {
    this.rates = rates;
    this.relayReady = relayReady;
    this.online = online;
    this.relayFailed = relayFailed;
    this.jobs = new Set();
    this.active = { relay: 0, worker: 0 };
    this.running = new Set();
  }

  upload({ total, done, bytes, relay, signal, send, commit, notify }) {
    return new Promise((resolve, reject) => {
      signal.throwIfAborted();
      const queue = [];
      let pending = 0;
      for (let i = 1; i <= total; i++) {
        if (!done.has(i)) { queue.push(i); pending += bytes(i); }
      }
      if (!queue.length) return resolve();
      const job = {
        queue, head: 0, pending, bytes, relay, send, commit, notify, resolve, reject, signal,
        parts: new Map(), retries: new Map(), attempts: new Map(),
      };
      job.stop = () => this.finish(job, signal.reason);
      signal.addEventListener('abort', job.stop, { once: true });
      this.jobs.add(job);
      this.wake();
    });
  }

  finish(job, error) {
    if (!this.jobs.delete(job)) return;
    job.signal.removeEventListener('abort', job.stop);
    for (const timer of job.retries.values()) clearTimeout(timer);
    for (const copies of job.parts.values()) for (const c of copies) c.controller.abort();
    if (error) job.reject(error);
    else job.resolve();
    this.wake();
  }

  // Coalesce completions in the same turn. No timers on the completion path.
  wake() {
    if (this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      this.drain();
    });
  }

  drain() {
    clearTimeout(this.timer);
    if (!this.jobs.size || !this.online()) return;
    this.checkStalls();
    const dual = [...this.jobs].some((job) => this.relayReady(job.relay));
    for (const ch of ['relay', 'worker']) {
      const limit = ch === 'relay' ? LIMITS.relay : dual ? LIMITS.worker : LIMITS.workerOnly;
      while (this.active[ch] < limit) {
        const next = this.pick(ch);
        if (!next) break;
        const { job, index } = next;
        // Move the owner to the end so simultaneous files take turns.
        this.jobs.delete(job);
        this.jobs.add(job);
        this.start(job, index, ch);
      }
    }
    // A single timer for the whole tab, only while a delayed tail may need help
    // or the relay could become available again. Online/setting changes wake us directly.
    if (this.active.relay || (this.active.worker && dual)) {
      this.timer = setTimeout(() => this.wake(), 1000);
    }
  }

  // Compare the whole relay against the Worker before attributing low speed
  // to a channel. A slow local uplink can affect every concurrent request.
  checkStalls() {
    const now = Date.now();
    const rate = c => c.loaded * 1000 / Math.max(1000, now - c.sentAt);
    const live = [...this.running].filter(c => now - c.sentAt >= 5000);
    const workers = live.filter(c => c.ch === 'worker').map(rate).sort((a, b) => a - b);
    const fast = live.filter(c => c.ch === 'relay' && c.loaded < c.size);
    const slowRelay = workers.length >= 2 &&
      fast.reduce((n, c) => n + rate(c), 0) < workers.reduce((n, r) => n + r, 0);
    for (const c of fast) {
      if (now - c.sentAt < 20000) continue;
      if (rate(c) < 32768 || (slowRelay && rate(c) < workers[workers.length >> 1] / 2)) {
        c.controller.abort(Object.assign(new Error('高速通道传输停滞'), { status: 504, code: 'timeout' }));
      }
    }
  }

  pick(ch) {
    const rates = this.rates();
    let backlog = 0;
    for (const j of this.jobs) if (this.relayReady(j.relay)) backlog += j.pending;
    for (const job of this.jobs) {
      const fast = this.relayReady(job.relay);
      if (!job.pending || (ch === 'relay' && !fast)) continue;
      const fromTail = ch === 'worker' && fast;
      if (fromTail) {
        const size = job.bytes(job.queue.at(-1));
        const wait = backlog / (LIMITS.relay * rates.relay);
        // Don't leave a short transfer waiting for one slow Worker part.
        const probe = !rates.calibrated && !this.active.worker && job.queue.length - job.head >= 3
          && size >= 4 * 1024 ** 2 && Date.now() - (this.probedAt || 0) > 300000;
        if (!probe && partSeconds('worker', size, rates) >= wait + partSeconds('relay', size, rates)) continue;
        if (probe) this.probedAt = Date.now();
      }
      const index = fromTail ? job.queue.pop() : job.queue[job.head++];
      job.pending -= job.bytes(index);
      return { job, index };
    }
    // Use an idle slot to rescue a straggler only after dispatching useful
    // work. A Worker can rescue a relay part only after an extra transfer window.
    for (const job of this.jobs) {
      if (!this.relayReady(job.relay)) continue;
      for (const [index, copies] of job.parts) {
        if (copies.size !== 1) continue;
        const [c] = copies;
        if (c.ch === ch || c.rescued) continue;
        const age = (Date.now() - c.sentAt) / 1000;
        const expected = partSeconds(c.ch, c.size, rates);
        const other = partSeconds(ch, c.size, rates);
        const overdue = age > expected * 1.5 + 3;
        const rescue = ch === 'relay' ? age >= 3 && (overdue || expected - age > other + 2)
          : overdue && age > Math.max(20, expected + other);
        if (rescue) {
          c.rescued = true;
          return { job, index };
        }
      }
    }
  }

  async start(job, index, ch) {
    const c = { ch, index, size: job.bytes(index), sentAt: Date.now(), loaded: 0, controller: new AbortController() };
    const copies = job.parts.get(index) || new Set();
    job.parts.set(index, copies);
    copies.add(c);
    this.active[ch]++;
    this.running.add(c);
    try {
      await job.send(c);
      if (!this.jobs.has(job) || !job.parts.delete(index)) return;
      for (const other of copies) if (other !== c) other.controller.abort();
      job.commit(index, c);
      if (!job.pending && !job.parts.size && !job.retries.size) this.finish(job);
    } catch (error) {
      if (!this.jobs.has(job)) return;
      if (!job.parts.has(index)) {
        if (!c.controller.signal.aborted) this.finish(job, error); // commit failed
        return;
      }
      copies.delete(c);
      if (ch === 'relay' && this.online()) this.relayFailed(error);
      if (copies.size) return;
      job.parts.delete(index);
      const retryable = !error.status || error.status === 429 || error.status >= 500;
      const attempt = job.attempts.get(index) || 0;
      if (!retryable || attempt >= 5) return this.finish(job, error);
      const retry = () => {
        job.retries.delete(index);
        job.queue.push(index);
        job.pending += c.size;
        this.wake();
      };
      if (ch === 'relay' || !this.online()) {
        retry(); // fallback, or wait for the online event, without spending a Worker retry
      } else {
        const seconds = 2 ** attempt;
        job.attempts.set(index, attempt + 1);
        job.retries.set(index, setTimeout(retry, seconds * 1000));
        job.notify(index, seconds);
      }
    } finally {
      this.running.delete(c);
      this.active[ch]--;
      this.wake();
    }
  }
}
