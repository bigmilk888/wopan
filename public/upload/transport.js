export class ApiError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// Coalesce small files whose fingerprints finish close together. Keep the
// single-file API for large uploads and clients talking to an older Worker.
export function sessionInitializer(api) {
  const batches = new Map();
  const single = (dir, file, signal) => api('POST', '/api/upload/init', { dir, ...file }, { signal });
  async function flush(key) {
    const batch = batches.get(key);
    batches.delete(key);
    const active = batch.filter((item) => {
      if (!item.signal.aborted) return true;
      item.reject(item.signal.reason);
      return false;
    });
    if (!active.length) return;
    const { dir } = active[0];
    function individual() {
      for (const item of active) single(dir, item.file, item.signal).then(item.resolve, item.reject);
    }
    if (active.length === 1) return individual();
    try {
      const { results } = await api('POST', '/api/upload/init-batch', { dir, files: active.map(x => x.file) });
      if (!Array.isArray(results) || results.length !== active.length) throw new Error('上传初始化响应不完整');
      results.forEach((r, i) => {
        if (r?.session) active[i].resolve(r);
        else active[i].reject(new ApiError(r?.status, r?.error || '上传初始化失败', r?.code));
      });
    } catch (e) {
      if (e.status === 404) return individual();
      for (const item of active) item.reject(e);
    }
  }
  function enqueue(dir, file, signal) {
    const info = { fileName: file.name, fileSize: file.size, contentType: file.type || 'application/octet-stream' };
    if (file.size > 8 * 1024 ** 2) return single(dir, info, signal);
    const key = JSON.stringify(dir);
    return new Promise((resolve, reject) => {
      if (!batches.has(key)) {
        const items = [];
        batches.set(key, items);
        items.timer = setTimeout(() => flush(key), 10);
      }
      const items = batches.get(key);
      items.push({ dir, file: info, signal, resolve, reject });
      if (items.length === 16) {
        clearTimeout(items.timer);
        flush(key);
      }
    });
  }
  return async (dir, file, signal, waiting) => {
    for (;;) {
      signal.throwIfAborted();
      if (!navigator.onLine) {
        waiting();
        await new Promise((resolve, reject) => {
          const onOnline = () => { signal.removeEventListener('abort', onAbort); resolve(); };
          const onAbort = () => { window.removeEventListener('online', onOnline); reject(signal.reason); };
          signal.addEventListener('abort', onAbort, { once: true });
          window.addEventListener('online', onOnline, { once: true });
        });
      }
      try {
        return await enqueue(dir, file, signal);
      } catch (e) {
        if (signal.aborted || navigator.onLine || e.code !== 'network') throw e;
      }
    }
  };
}

// XHR gives per-request upload progress. Reset the idle timeout on progress,
// then allow time for the upstream receipt after the browser finishes sending.
export function sendPart(copy, blob, session, relayUrl, partHeader) {
  const { index, controller, ch } = copy;
  const { signal } = controller;
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const xhr = new XMLHttpRequest();
    const fast = ch === 'relay';
    const endpoint = fast ? `${relayUrl}/part` : '/api/upload/part';
    const useHeader = fast && partHeader;
    xhr.open('POST', useHeader ? endpoint : `${endpoint}?part=${index}`);
    if (useHeader) xhr.setRequestHeader('X-Upload-Part', String(index));
    if (!fast) xhr.setRequestHeader('X-Wopan-Request', '1');
    xhr.setRequestHeader('X-Upload-Session', session);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    const abort = () => xhr.abort();
    let idle;
    const touch = () => {
      clearTimeout(idle);
      idle = setTimeout(() => {
        reject(new ApiError(504, '分片传输超时', 'timeout'));
        abort();
      }, fast ? (copy.loaded < blob.size ? 30000 : 90000) : 120000);
    };
    xhr.upload.onprogress = (e) => { copy.loaded = e.loaded; touch(); };
    xhr.onload = () => {
      let data;
      try { data = JSON.parse(xhr.responseText); } catch { /* invalid response */ }
      if (xhr.status >= 200 && xhr.status < 300) {
        if (data?.ok && data.partIndex === index) resolve();
        else reject(new ApiError(502, '未收到有效的分片回执', 'bad_receipt'));
      } else {
        reject(new ApiError(xhr.status, data?.error || `分片 ${index} 上传失败（${xhr.status}）`, data?.code));
      }
    };
    xhr.onerror = () => reject(new ApiError(0, '网络错误', 'network'));
    xhr.onabort = () => reject(signal.reason || new ApiError(0, '已取消', 'aborted'));
    xhr.onloadend = () => {
      clearTimeout(idle);
      signal.removeEventListener('abort', abort);
    };
    signal.addEventListener('abort', abort, { once: true });
    xhr.send(blob);
    touch();
  });
}
