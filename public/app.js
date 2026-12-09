'use strict';
/*
 * 盼云前端。安全约定：
 *  - 所有用户/文件数据只通过 textContent / 属性写入 DOM，绝不使用 innerHTML。
 *  - 会话放在 HttpOnly Cookie 中，前端拿不到；写操作统一带 X-Wopan-Request 头（CSRF 防护）。
 *  - 每个文件/文件夹都带服务端签发的 cap（访问凭证），操作时原样回传。
 */
(() => {
  const $ = (id) => document.getElementById(id);

  // ------------------------------------------------------------------ DOM helper
  function h(tag, props, ...children) {
    const el = document.createElement(tag);
    if (props) {
      for (const [k, v] of Object.entries(props)) {
        if (v === undefined || v === null || v === false) continue;
        if (k === 'class') el.className = v;
        else if (k === 'text') el.textContent = v;
        else if (k === 'dataset') Object.assign(el.dataset, v);
        else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
        else if (k === 'value') el.value = v;
        else if (k === 'checked' || k === 'disabled' || k === 'hidden' || k === 'selected') el[k] = !!v;
        else el.setAttribute(k, v === true ? '' : String(v));
      }
    }
    for (const c of children.flat()) {
      if (c === null || c === undefined || c === false) continue;
      el.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return el;
  }

  // ------------------------------------------------------------------ state
  const state = {
    user: null,
    root: null,
    stack: [],
    items: [],
    page: 0,
    pageSize: 50,
    hasMore: false,
    selected: new Map(),
    loading: false,
    loadSeq: 0,
  };
  const can = (perm) => !!state.user && state.user.permissions.includes(perm);
  const currentDir = () => state.stack[state.stack.length - 1];
  const refOf = (it) => ({ id: it.id, fid: it.fid, type: it.type, parent: it.parent, cap: it.cap });

  // ------------------------------------------------------------------ API
  class ApiError extends Error {
    constructor(status, message, code) {
      super(message);
      this.status = status;
      this.code = code;
    }
  }

  // 文件列表本地缓存：返回上级、重进文件夹时 60 秒内直接用缓存（不发请求）；1–10 分钟内先显示缓存、后台刷新。
  // 任何写操作（上传、删除、重命名、移动、新建等）都会清空缓存；「刷新」按钮总是重新拉取。
  const LIST_FRESH_MS = 60 * 1000;
  const LIST_STALE_MS = 10 * 60 * 1000;
  const listCache = new Map();
  const listKey = (dir, page) => `${state.user ? state.user.id : ''}|${dir.id}|${page}|${state.pageSize}`;

  async function api(method, path, body, opts = {}) {
    if (method !== 'GET') listCache.clear();
    const headers = { 'X-Wopan-Request': '1' };
    let payload;
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    let res;
    try {
      res = await fetch(path, { method, headers, body: payload, credentials: 'same-origin', signal: opts.signal });
    } catch (e) {
      throw new ApiError(0, '网络错误，请检查连接', 'network');
    }
    const isJson = (res.headers.get('Content-Type') || '').includes('application/json');
    const data = isJson ? await res.json().catch(() => null) : null;
    if (!res.ok) {
      const err = new ApiError(res.status, (data && data.error) || `请求失败（${res.status}）`, data && data.code);
      if (res.status === 401 && !opts.allow401) showLogin(err.message);
      if (data && data.code === 'must_change_password') showForcePassword();
      if ((err.code === 'bad_cap' || err.code === 'cap_expired') && !opts.noCapRecovery) {
        toast('访问凭证已更新，正在刷新列表…', 'error');
        setTimeout(() => load(state.page), 0);
      }
      throw err;
    }
    return data;
  }
  const qs = (it, extra = {}) => new URLSearchParams({ id: it.id, fid: it.fid, parent: it.parent ?? "", cap: it.cap, ...extra }).toString();

  // ------------------------------------------------------------------ toast / modal / menu
  function toast(message, kind = 'ok', ms = 3200) {
    const el = h('div', { class: `toast ${kind}`, text: message });
    $('toasts').append(el);
    setTimeout(() => el.remove(), ms);
  }
  const fail = (e) => toast(e && e.message ? e.message : String(e), 'error', 5000);

  const modalStack = [];
  function modal({ title, body, foot, cls = '' }) {
    const close = () => {
      mask.remove();
      const i = modalStack.indexOf(api_);
      if (i >= 0) modalStack.splice(i, 1);
      onClose.forEach((f) => f());
    };
    const onClose = [];
    const bodyEl = h('div', { class: 'modal-body' }, body);
    const box = h(
      'div',
      { class: `modal ${cls}`, role: 'dialog', 'aria-modal': 'true' },
      h('div', { class: 'modal-head' }, h('h3', { text: title }), h('button', { class: 'small ghost', text: '关闭', onclick: close })),
      bodyEl,
      foot && foot.length ? h('div', { class: 'modal-foot' }, foot) : null,
    );
    const mask = h('div', { class: 'mask', onmousedown: (e) => { if (e.target === mask) close(); } }, box);
    document.body.append(mask);
    const api_ = { el: box, body: bodyEl, close, onClose: (f) => onClose.push(f) };
    modalStack.push(api_);
    const first = box.querySelector('input, select, textarea');
    if (first) setTimeout(() => first.focus(), 0);
    return api_;
  }

  function promptText({ title, label, value = '', placeholder = '', type = 'text' }) {
    return new Promise((resolve) => {
      const input = h('input', { value, placeholder, type, maxlength: 255 });
      let done = false;
      const submit = () => { done = true; m.close(); resolve(input.value); };
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
      const m = modal({
        title,
        body: [h('label', { class: 'field', text: label }), input],
        foot: [h('button', { text: '取消', onclick: () => m.close() }), h('button', { class: 'primary', text: '确定', onclick: submit })],
      });
      m.onClose(() => { if (!done) resolve(null); });
      setTimeout(() => input.select(), 0);
    });
  }

  function confirmBox(message, { danger = false, ok = '确定' } = {}) {
    return new Promise((resolve) => {
      let done = false;
      const m = modal({
        title: '请确认',
        body: h('div', { text: message }),
        foot: [
          h('button', { text: '取消', onclick: () => m.close() }),
          h('button', { class: danger ? 'danger' : 'primary', text: ok, onclick: () => { done = true; m.close(); resolve(true); } }),
        ],
      });
      m.onClose(() => { if (!done) resolve(false); });
    });
  }

  let openMenuEl = null;
  function closeMenu() {
    if (openMenuEl) { openMenuEl.remove(); openMenuEl = null; }
  }
  function openMenu(anchor, entries) {
    closeMenu();
    const menu = h('div', { class: 'menu', role: 'menu' });
    for (const e of entries) {
      if (!e) continue;
      if (e === '-') { menu.append(h('hr')); continue; }
      menu.append(h('button', { class: e.danger ? 'danger' : '', text: e.label, onclick: () => { closeMenu(); e.onClick(); } }));
    }
    document.body.append(menu);
    const r = anchor.getBoundingClientRect();
    const mw = menu.offsetWidth;
    const mh = menu.offsetHeight;
    menu.style.left = `${Math.max(8, Math.min(window.innerWidth - mw - 8, r.right - mw))}px`;
    menu.style.top = `${r.bottom + mh + 8 > window.innerHeight ? Math.max(8, r.top - mh - 4) : r.bottom + 4}px`;
    openMenuEl = menu;
  }
  document.addEventListener('mousedown', (e) => { if (openMenuEl && !openMenuEl.contains(e.target)) closeMenu(); });
  window.addEventListener('scroll', closeMenu, true);
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (openMenuEl) return closeMenu();
    const top = modalStack[modalStack.length - 1];
    if (top) top.close();
  });

  function showOneTimePassword(username, password) {
    modal({
      title: `${username} 的初始密码`,
      body: h('div', null,
        h('p', { class: 'muted', text: '此密码只显示这一次，请立即复制并交给用户。关闭后无法再查看。用户登录后必须设置新密码。' }),
        copyRow(password),
      ),
    });
  }

  function copyRow(value, label = '复制') {
    const input = h('input', { value, readonly: true });
    return h('div', { class: 'copy-row' }, input, h('button', {
      class: 'small primary',
      text: label,
      onclick: async () => {
        try {
          await navigator.clipboard.writeText(value);
          toast('已复制');
        } catch (_) {
          input.select();
          toast('请手动复制', 'error');
        }
      },
    }));
  }

  // ------------------------------------------------------------------ formatting
  function formatSize(n) {
    if (!Number.isFinite(n) || n <= 0) return n === 0 ? '0 B' : '-';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
    return `${n.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
  }
  function formatTime(v) {
    const s = String(v || '');
    if (/^\d{13}$/.test(s)) return new Date(Number(s)).toLocaleString('zh-CN', { hour12: false });
    const m = s.match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/);
    if (m) return `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}:${m[6]}`;
    return s;
  }
  const extOf = (name) => (String(name).includes('.') ? String(name).split('.').pop().toLowerCase() : '');
  const IMAGE_EXT = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'ico', 'avif'];
  const VIDEO_EXT = ['mp4', 'm4v', 'webm', 'ogv', 'mov'];
  const AUDIO_EXT = ['mp3', 'm4a', 'aac', 'wav', 'flac', 'ogg', 'opus'];
  const TEXT_EXT = ['txt', 'md', 'log', 'csv', 'tsv', 'json', 'xml', 'yaml', 'yml', 'ini', 'conf', 'toml', 'js', 'mjs', 'ts', 'tsx', 'jsx', 'py', 'go', 'rs', 'java', 'kt', 'c', 'h', 'cpp', 'hpp', 'cs', 'sh', 'bat', 'ps1', 'css', 'scss', 'html', 'htm', 'svg', 'sql', 'srt', 'vtt'];
  function iconFor(it) {
    if (it.type === 0) return '/icons/folder.png';
    const ext = extOf(it.name);
    if (IMAGE_EXT.includes(ext) || ['svg', 'heic'].includes(ext)) return '/icons/image.png';
    if (VIDEO_EXT.includes(ext) || ['mkv', 'avi', 'flv', 'wmv', 'mpg', 'mpeg'].includes(ext)) return '/icons/video.png';
    if (AUDIO_EXT.includes(ext) || ['wma', 'ape'].includes(ext)) return '/icons/music.png';
    if (['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz', 'iso', 'tgz'].includes(ext)) return '/icons/archive.png';
    return '/icons/file.png';
  }

  // ------------------------------------------------------------------ auth views
  function showLogin(message) {
    state.user = null;
    $('appView').hidden = true;
    $('passwordView').hidden = true;
    $('topActions').hidden = true;
    $('uploadPanel').hidden = true;
    while (modalStack.length) modalStack[modalStack.length - 1].close();
    $('loginView').hidden = false;
    $('loginError').textContent = message && message !== '请先登录' ? message : '';
    setTimeout(() => $('loginUser').focus(), 0);
  }

  function showForcePassword() {
    $('loginView').hidden = true;
    $('appView').hidden = true;
    $('topActions').hidden = true;
    $('uploadPanel').hidden = true;
    $('passwordView').hidden = false;
    $('passwordError').textContent = '';
    setTimeout(() => $('oldPass').focus(), 0);
  }

  $('passwordLogout').onclick = async () => {
    try { await api('POST', '/api/auth/logout', {}, { allow401: true }); } catch (_) { /* still leave */ }
    showLogin();
  };
  $('passwordForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('passwordError').textContent = '';
    const oldPassword = $('oldPass').value;
    const newPassword = $('newPass').value;
    if (newPassword.length < 12) { $('passwordError').textContent = '新密码至少 12 位'; return; }
    if (newPassword !== $('newPass2').value) { $('passwordError').textContent = '两次输入的新密码不一致'; return; }
    if (newPassword === oldPassword) { $('passwordError').textContent = '新密码不能与当前密码相同'; return; }
    $('passwordSubmit').disabled = true;
    try {
      await api('POST', '/api/me/password', { oldPassword, newPassword });
      $('oldPass').value = '';
      $('newPass').value = '';
      $('newPass2').value = '';
      await boot();
    } catch (err) {
      $('passwordError').textContent = err.message;
    } finally {
      $('passwordSubmit').disabled = false;
    }
  });

  $('loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('loginError').textContent = '';
    $('loginSubmit').disabled = true;
    try {
      await api('POST', '/api/auth/login', { username: $('loginUser').value.trim(), password: $('loginPass').value }, { allow401: true });
      $('loginPass').value = '';
      await boot();
    } catch (err) {
      $('loginError').textContent = err.message;
    } finally {
      $('loginSubmit').disabled = false;
    }
  });

  async function boot() {
    let me;
    try {
      me = await api('GET', '/api/me', undefined, { allow401: true });
    } catch (err) {
      if (err.status === 401) return showLogin();
      $('loginView').hidden = false;
      $('loginError').textContent = err.message;
      return;
    }
    state.user = me.user;
    state.root = me.root;
    state.stack = [me.root];
    state.page = 0;
    if (me.user.mustChangePassword) return showForcePassword();
    $('loginView').hidden = true;
    $('passwordView').hidden = true;
    $('appView').hidden = false;
    $('topActions').hidden = false;
    $('userName').textContent = me.user.username;
    const roleLabel = { admin: '管理员', editor: '编辑', viewer: '只读' }[me.user.role] || me.user.role;
    $('userRole').textContent = roleLabel;
    $('userRole').className = `role-badge ${me.user.role}`;
    $('adminBtn').hidden = !can('admin');
    document.querySelectorAll('[data-perm]').forEach((el) => { el.hidden = !can(el.dataset.perm); });
    if (!me.wopan.configured) {
      toast(can('admin') ? '云盘尚未登录：请在「管理 → 云盘账号」中用短信登录' : '云盘尚未登录，请联系管理员', 'error', 8000);
    }
    renderPendingUploads();
    await load(0);
  }

  // ------------------------------------------------------------------ listing
  /**
   * Caps are invalidated when folder rules change, content moves into a restricted folder, or after 24h. Re-derive fresh caps for the
   * current path by walking it again from the root; stop where a folder is no longer visible.
   */
  async function recoverPath() {
    const me = await api('GET', '/api/me');
    state.root = me.root;
    const fresh = [me.root];
    for (const old of state.stack.slice(1)) {
      const parent = fresh[fresh.length - 1];
      let found = null;
      for (let page = 0; page < 20 && !found; page++) {
        const data = await api('GET', `/api/list?${qs(parent, { page: String(page), pageSize: '200' })}`, undefined, { noCapRecovery: true });
        found = data.items.find((i) => i.id === old.id && i.type === 0) || null;
        if (!data.hasMore) break;
      }
      if (!found) {
        toast(`「${old.name}」已不可访问，已返回上级`, 'error');
        break;
      }
      fresh.push({ ...refOf(found), name: found.name });
    }
    state.stack = fresh;
  }

  // cached = true：导航（进入、返回、面包屑、翻页）时可用本地缓存；默认（刷新、写操作后）总是重新拉取。
  async function load(page = state.page, recovered = false, cached = false) {
    const dir = currentDir();
    if (!dir) return;
    const seq = ++state.loadSeq;
    const key = listKey(dir, page);
    const hit = cached ? listCache.get(key) : null;
    const age = hit ? Date.now() - hit.at : Infinity;
    if (!cached) listCache.delete(key);
    if (hit && age < LIST_STALE_MS) {
      state.items = hit.data.items;
      state.page = hit.data.page;
      state.hasMore = hit.data.hasMore;
      state.selected.clear();
      render();
      if (age < LIST_FRESH_MS) return;
    } else {
      $('rows').replaceChildren(h('tr', null, h('td', { colspan: 5, class: 'empty', text: '加载中…' })));
    }
    state.loading = true;
    try {
      let data;
      try {
        data = await api('GET', `/api/list?${qs(dir, { page: String(page), pageSize: String(state.pageSize) })}`, undefined, { noCapRecovery: true });
      } catch (err) {
        if (recovered || (err.code !== 'bad_cap' && err.code !== 'cap_expired')) throw err;
        await recoverPath();
        if (seq === state.loadSeq) { state.loading = false; return load(page, true); }
        return;
      }
      listCache.set(key, { data, at: Date.now() });
      if (listCache.size > 200) listCache.delete(listCache.keys().next().value);
      if (seq !== state.loadSeq) return;
      state.items = data.items;
      state.page = data.page;
      state.hasMore = data.hasMore;
      // 后台刷新时保留用户已勾选的项目（仍存在的）
      if (hit) { for (const id of [...state.selected.keys()]) if (!data.items.some((x) => x.id === id)) state.selected.delete(id); } else state.selected.clear();
      render();
    } catch (err) {
      if (seq !== state.loadSeq) return;
      $('rows').replaceChildren(h('tr', null, h('td', { colspan: 5, class: 'empty error-text', text: err.message })));
    } finally {
      if (seq === state.loadSeq) state.loading = false;
      renderPager();
    }
  }

  function enter(item) {
    state.stack.push({ ...refOf(item), name: item.name });
    load(0, false, true);
  }

  function renderCrumbs() {
    const nav = $('crumbs');
    nav.replaceChildren();
    state.stack.forEach((d, i) => {
      if (i > 0) nav.append(h('span', { class: 'sep', text: '/' }));
      const last = i === state.stack.length - 1;
      nav.append(h('button', {
        class: last ? 'current' : '',
        text: d.name,
        onclick: () => { if (last) return; state.stack = state.stack.slice(0, i + 1); load(0, false, true); },
      }));
    });
    $('backBtn').disabled = state.stack.length <= 1;
  }

  function renderPager() {
    $('pageInfo').textContent = `第 ${state.page + 1} 页`;
    $('pagePrev').disabled = state.page <= 0 || state.loading;
    $('pageNext').disabled = !state.hasMore || state.loading;
  }

  function renderBulk() {
    const n = state.selected.size;
    $('bulkBar').hidden = n === 0;
    $('bulkCount').textContent = `已选 ${n} 项`;
    $('checkAll').checked = n > 0 && n === state.items.length;
    $('checkAll').indeterminate = n > 0 && n < state.items.length;
  }

  function render() {
    renderCrumbs();
    const tbody = $('rows');
    tbody.replaceChildren();
    if (!state.items.length) {
      tbody.append(h('tr', null, h('td', { colspan: 5, class: 'empty', text: '空文件夹' })));
    }
    for (const it of state.items) {
      const isDir = it.type === 0;
      const check = h('input', {
        type: 'checkbox',
        'aria-label': `选择 ${it.name}`,
        checked: state.selected.has(it.id),
        onchange: (e) => { if (e.target.checked) state.selected.set(it.id, it); else state.selected.delete(it.id); renderBulk(); },
      });
      const nameBtn = h('button', { class: 'name-btn', text: it.name, title: it.name, onclick: () => (isDir ? enter(it) : preview(it)) });
      const ops = h('div', { class: 'ops' });
      if (isDir) {
        ops.append(h('button', { class: 'small', text: '打开', onclick: () => enter(it) }));
      } else {
        ops.append(h('button', { class: 'small opt', text: '预览', onclick: () => preview(it) }));
        ops.append(h('button', { class: 'small opt-m', text: '下载', onclick: () => download(it) }));
      }
      const more = h('button', { class: 'small more-btn', text: '更多', 'aria-label': `更多操作：${it.name}`, 'aria-haspopup': 'menu', onclick: () => openMenu(more, itemMenu(it)) });
      ops.append(more);
      tbody.append(h('tr', { class: isDir ? 'dir' : 'file' },
        h('td', { class: 'col-check' }, check),
        h('td', { class: 'col-name' }, h('div', { class: 'name-cell' }, h('img', { src: iconFor(it), alt: '' }),
          h('div', { class: 'name-col' }, nameBtn, h('div', { class: 'meta show-mobile', text: isDir ? formatTime(it.createTime) : `${formatSize(it.size)} · ${formatTime(it.createTime)}` })),
          it.restricted ? h('span', { class: 'lock', text: '受限' }) : null)),
        h('td', { class: 'col-size hide-mobile', text: isDir ? '-' : formatSize(it.size) }),
        h('td', { class: 'col-time hide-mobile', text: formatTime(it.createTime) }),
        h('td', { class: 'col-ops' }, ops),
      ));
    }
    renderBulk();
    renderPager();
  }

  function itemMenu(it) {
    const isDir = it.type === 0;
    return [
      isDir ? { label: '打包下载', onClick: () => packDownload([it]) } : { label: '预览', onClick: () => preview(it) },
      !isDir && { label: '下载', onClick: () => download(it) },
      !isDir && { label: '通过服务器下载', onClick: () => download(it, true) },
      can('share') && { label: '分享 / 链接', onClick: () => shareDialog([it]) },
      can('write') && '-',
      can('write') && { label: '重命名', onClick: () => renameItem(it) },
      can('write') && { label: '移动到…', onClick: () => moveCopy([it], 'move') },
      can('write') && { label: '复制到…', onClick: () => moveCopy([it], 'copy') },
      can('admin') && isDir && { label: '访问权限…', onClick: () => aclDialog(it) },
      can('write') && '-',
      can('write') && { label: '删除', danger: true, onClick: () => deleteItems([it]) },
    ];
  }

  // ------------------------------------------------------------------ toolbar
  $('reloadBtn').onclick = () => load(state.page);
  $('backBtn').onclick = () => { if (state.stack.length > 1) { state.stack.pop(); load(0, false, true); } };
  $('pagePrev').onclick = () => { if (state.page > 0) load(state.page - 1, false, true); };
  $('pageNext').onclick = () => { if (state.hasMore) load(state.page + 1, false, true); };
  $('pageSize').onchange = () => { state.pageSize = Number($('pageSize').value) || 50; load(0); };
  $('checkAll').onchange = (e) => {
    state.selected.clear();
    if (e.target.checked) for (const it of state.items) state.selected.set(it.id, it);
    render();
  };
  $('bulkClear').onclick = () => { state.selected.clear(); render(); };
  $('bulkDownload').onclick = () => packDownload([...state.selected.values()]);
  $('bulkShare').onclick = () => shareDialog([...state.selected.values()]);
  $('bulkMove').onclick = () => moveCopy([...state.selected.values()], 'move');
  $('bulkCopy').onclick = () => moveCopy([...state.selected.values()], 'copy');
  $('bulkDelete').onclick = () => deleteItems([...state.selected.values()]);

  $('mkdirBtn').onclick = async () => {
    const name = await promptText({ title: '新建文件夹', label: '文件夹名称' });
    if (!name) return;
    try {
      await api('POST', '/api/mkdir', { parent: refOf(currentDir()), name });
      toast('已创建');
      load(state.page);
    } catch (e) { fail(e); }
  };

  async function renameItem(it) {
    const name = await promptText({ title: '重命名', label: '新名称', value: it.name });
    if (!name || name === it.name) return;
    try {
      await api('POST', '/api/rename', { item: refOf(it), name });
      toast('已重命名');
      load(state.page);
    } catch (e) { fail(e); }
  }

  async function deleteItems(items) {
    if (!items.length) return;
    const label = items.length === 1 ? `「${items[0].name}」` : `${items.length} 个项目`;
    if (!(await confirmBox(`确定删除 ${label}？`, { danger: true, ok: '删除' }))) return;
    try {
      await api('POST', '/api/delete', { items: items.map(refOf) });
      toast('已删除');
      load(state.page);
    } catch (e) { fail(e); }
  }

  function download(it, viaServer = false) {
    const url = `/api/file/download?${qs(it, { name: it.name, ...(viaServer ? { mode: 'proxy' } : {}) })}`;
    const a = h('a', { href: url, rel: 'noreferrer' });
    if (viaServer) a.setAttribute('download', it.name);
    document.body.append(a);
    a.click();
    a.remove();
  }

  async function packDownload(items) {
    if (!items.length) return;
    if (items.length === 1 && items[0].type === 1) return download(items[0]);
    try {
      const name = items.length === 1 ? items[0].name : `${items[0].name} 等 ${items.length} 项`;
      const data = await api('POST', '/api/pack', { items: items.map(refOf), name });
      const a = h('a', { href: data.download, rel: 'noreferrer', download: `${name}.zip` });
      document.body.append(a);
      a.click();
      a.remove();
    } catch (e) { fail(e); }
  }

  // ------------------------------------------------------------------ preview
  function preview(it) {
    const ext = extOf(it.name);
    const viewUrl = `/api/file/view?${qs(it, { name: it.name })}`;
    const body = h('div', { class: 'preview-body' });
    const m = modal({
      title: it.name,
      body,
      cls: 'preview',
      foot: [
        h('button', { text: '在新标签打开', onclick: () => window.open(viewUrl, '_blank', 'noopener,noreferrer') }),
        h('button', { class: 'primary', text: '下载', onclick: () => download(it) }),
      ],
    });
    const media = IMAGE_EXT.includes(ext) ? ['img', { alt: it.name }]
      : VIDEO_EXT.includes(ext) ? ['video', { controls: true, preload: 'metadata', playsinline: true }]
      : AUDIO_EXT.includes(ext) ? ['audio', { controls: true, preload: 'metadata' }] : null;
    if (media) {
      // 图片/音视频直接从联通直链加载：拖动进度条的分段请求不再经过 Worker（节省每日请求额度）。
      // 直链拿不到或加载失败时，回退到经 Worker 代理的地址。
      const [tag, attrs] = media;
      body.append(h('div', { class: 'muted', text: '加载中…' }));
      const show = (src) => {
        const el = h(tag, { ...attrs, src });
        if (src !== viewUrl) el.addEventListener('error', () => { el.src = viewUrl; }, { once: true });
        body.replaceChildren(el);
      };
      api('GET', `/api/file/link?${qs(it)}`).then((d) => show(d && d.url ? d.url : viewUrl), () => show(viewUrl));
    } else if (ext === 'pdf') {
      body.append(h('div', { class: 'muted', text: 'PDF 请点击「在新标签打开」查看，或直接下载。' }));
    } else if (TEXT_EXT.includes(ext) || it.size < 256 * 1024 && ext === '') {
      body.append(h('div', { class: 'muted', text: '加载中…' }));
      const ctrl = new AbortController();
      m.onClose(() => ctrl.abort());
      fetch(viewUrl, { headers: { Range: 'bytes=0-1048575' }, credentials: 'same-origin', signal: ctrl.signal })
        .then(async (r) => {
          if (!r.ok && r.status !== 206) throw new Error((await r.json().catch(() => ({}))).error || `预览失败（${r.status}）`);
          const text = await r.text();
          body.replaceChildren(h('pre', { text: r.status === 206 && it.size > 1048576 ? `${text}\n\n…（仅显示前 1 MB）` : text }));
        })
        .catch((e) => { if (e.name !== 'AbortError') body.replaceChildren(h('div', { class: 'error-text', text: e.message })); });
    } else {
      body.append(h('div', { class: 'muted', text: `暂不支持在线预览该类型（${ext || '未知'}），请下载后查看。` }));
    }
  }

  // ------------------------------------------------------------------ share
  function shareDialog(items) {
    if (!items.length) return;
    const files = items.filter((i) => i.type === 1);
    const single = items.length === 1 && files.length === 1;
    const out = h('div');
    const days = h('select', null,
      h('option', { value: '1', text: '1 天' }), h('option', { value: '7', text: '7 天', selected: true }),
      h('option', { value: '30', text: '30 天' }), h('option', { value: '0', text: '永久' }));
    const bedTtl = h('select', null,
      h('option', { value: '30', text: '30 天', selected: true }), h('option', { value: '1', text: '1 天' }),
      h('option', { value: '7', text: '7 天' }), h('option', { value: '0', text: '永久有效' }));
    const run = (btn, fn) => async () => {
      btn.disabled = true;
      try { await fn(); } catch (e) { fail(e); } finally { btn.disabled = false; }
    };

    const shareBtn = h('button', { class: 'primary', text: '生成沃盘分享链接' });
    shareBtn.onclick = run(shareBtn, async () => {
      const data = await api('POST', '/api/share', { items: items.map(refOf), days: Number(days.value) });
      out.append(h('div', { class: 'section-title', text: `沃盘分享${data.shareCode ? `（提取码 ${data.shareCode}）` : ''}` }));
      if (data.shareUrl) out.append(copyRow(data.shareCode ? `${data.shareUrl} 提取码：${data.shareCode}` : data.shareUrl));
      else out.append(h('div', { class: 'error-text', text: '上游未返回分享链接' }));
    });

    const blocks = [
      h('div', { class: 'section-title', text: '沃盘分享链接' }),
      h('div', { class: 'form-grid' }, h('div', null, h('label', { class: 'field', text: '有效期' }), days), shareBtn),
    ];

    if (files.length && files.length === items.length) {
      const bedBtn = h('button', { text: '生成文件床链接' });
      bedBtn.onclick = run(bedBtn, async () => {
        const data = await api('POST', '/api/links', { items: files.map((f) => ({ ...refOf(f), name: f.name })), ttlDays: Number(bedTtl.value) });
        out.append(h('div', { class: 'section-title', text: '文件床链接（302 跳转直链；加 ?mode=proxy 走服务器，适合图片外链）' }));
        data.links.forEach((l) => out.append(copyRow(l.url)));
      });
      const directBtn = h('button', { text: '获取临时直链' });
      directBtn.onclick = run(directBtn, async () => {
        const data = await api('POST', '/api/file/direct', { items: files.map(refOf) });
        out.append(h('div', { class: 'section-title', text: '沃盘临时直链（有时效，过期需重新获取）' }));
        data.urls.forEach((u) => out.append(u.url ? copyRow(u.url) : h('div', { class: 'error-text', text: `${u.fid} 获取失败` })));
      });
      blocks.push(
        h('div', { class: 'section-title', text: '文件床 / 直链' }),
        h('div', { class: 'form-grid' }, h('div', null, h('label', { class: 'field', text: '文件床链接有效期' }), bedTtl), bedBtn, directBtn),
      );
    }
    if (!single) {
      const packBtn = h('button', { text: '获取打包直链' });
      packBtn.onclick = run(packBtn, async () => {
        const data = await api('POST', '/api/pack', { items: items.map(refOf) });
        out.append(h('div', { class: 'section-title', text: `打包直链（${items.length} 项 zip）` }));
        if (data.url) out.append(copyRow(data.url));
      });
      blocks.push(h('div', { class: 'section-title', text: '打包' }), packBtn);
    }
    blocks.push(out);
    modal({ title: single ? `分享：${items[0].name}` : `分享 ${items.length} 个项目`, body: blocks });
  }

  // ------------------------------------------------------------------ folder picker / move / copy
  function pickFolder({ title, okText = '选择此文件夹', exclude = new Set() }) {
    return new Promise((resolve) => {
      const stack = [state.root];
      const crumbs = h('div', { class: 'crumbs' });
      const list = h('div', { class: 'picker-list' });
      let done = false;
      const refresh = async () => {
        crumbs.replaceChildren();
        stack.forEach((d, i) => {
          if (i) crumbs.append(h('span', { class: 'sep', text: '/' }));
          crumbs.append(h('button', { class: i === stack.length - 1 ? 'current' : '', text: d.name, onclick: () => { stack.splice(i + 1); refresh(); } }));
        });
        list.replaceChildren(h('div', { class: 'empty', text: '加载中…' }));
        try {
          const top = stack[stack.length - 1];
          const data = await api('GET', `/api/list?${qs(top, { page: '0', pageSize: '200' })}`);
          const dirs = data.items.filter((i) => i.type === 0 && !exclude.has(i.id));
          list.replaceChildren(...(dirs.length ? dirs.map((d) => h('button', { onclick: () => { stack.push({ ...refOf(d), name: d.name }); refresh(); } }, h('img', { src: '/icons/folder.png', alt: '' }), d.name)) : [h('div', { class: 'empty', text: '没有子文件夹' })]));
        } catch (e) {
          list.replaceChildren(h('div', { class: 'empty error-text', text: e.message }));
        }
      };
      const m = modal({
        title,
        body: [crumbs, list],
        foot: [h('button', { text: '取消', onclick: () => m.close() }), h('button', { class: 'primary', text: okText, onclick: () => { done = true; m.close(); resolve(stack[stack.length - 1]); } })],
      });
      m.onClose(() => { if (!done) resolve(null); });
      refresh();
    });
  }

  async function moveCopy(items, op) {
    if (!items.length) return;
    const target = await pickFolder({ title: op === 'move' ? '移动到' : '复制到', okText: op === 'move' ? '移动到这里' : '复制到这里', exclude: new Set(items.map((i) => i.id)) });
    if (!target) return;
    try {
      await api('POST', `/api/${op}`, { items: items.map(refOf), target: refOf(target) });
      toast(op === 'move' ? '已移动' : '已复制');
      load(state.page);
    } catch (e) { fail(e); }
  }

  // ------------------------------------------------------------------ uploads
  // connRate：实测的「Worker → 云盘」单连接上传速度（字节/秒），初始保守按 0.2 MB/s，之后用本机保存的实测值。
  const savedRate = Number((() => { try { return localStorage.getItem('wopan.connRate'); } catch (_) { return 0; } })());
  const uploads = { queue: [], active: 0, max: 3, reloadTimer: null, running: new Set(), connRate: savedRate > 16 * 1024 && savedRate < 64 * 1024 * 1024 ? savedRate : 0.2 * 1024 * 1024 };
  // 单个文件同时上传的分片数，以及所有文件合计同时在传的分片上限。
  // 实测：每个分片单连接约 0.3 MB/s，9 路并发时单片耗时不变，云盘也接受乱序分片。
  // Worker 并发：有中转时 8 片；中转不可用（未配置、暂停、流量用完）时全走 Worker，提高到 12 片。
  const PART_CONCURRENCY = 12;
  const WORKER_SLOTS_WITH_RELAY = 8;
  const WORKER_SLOTS_ALONE = 12;
  // 上传中转（可选）：服务器到云盘快得多。每个浏览器最多同时 RELAY_SLOTS 个分片走中转。
  // relay.rate 为实测的中转单连接速度（字节/秒）。暂停状态记在本机，刷新页面后仍然有效。
  const RELAY_SLOTS = 6;
  const RELAY_DOWN_KEY = 'wopan.relayDown';
  const savedRelayRate = Number((() => { try { return localStorage.getItem('wopan.relayRate'); } catch (_) { return 0; } })());
  const savedRelayDown = (() => { try { return JSON.parse(localStorage.getItem(RELAY_DOWN_KEY) || 'null') || {}; } catch (_) { return {}; } })();
  const relay = {
    active: 0,
    configured: false,
    downUntil: Number(savedRelayDown.until) || 0,
    level: Number(savedRelayDown.level) || 0,   // 连续连不上的次数，暂停时间逐级延长
    reason: savedRelayDown.reason || '',
    samples: 0,
    rate: savedRelayRate > 64 * 1024 && savedRelayRate < 512 * 1024 * 1024 ? savedRelayRate : 1.5 * 1024 * 1024,
  };
  const relayUp = (url) => !!url && Date.now() >= relay.downUntil;
  const saveRelayDown = () => {
    try { localStorage.setItem(RELAY_DOWN_KEY, JSON.stringify({ until: relay.downUntil, level: relay.level, reason: relay.reason })); } catch (_) { /* ignore */ }
  };
  // 暂停中转 ms 毫秒（不缩短已有的更长暂停）。
  const pauseRelay = (ms, reason) => {
    const until = Date.now() + ms;
    if (until > relay.downUntil) { relay.downUntil = until; relay.reason = reason; }
    saveRelayDown();
  };
  // 连不上：60 秒 → 5 分钟 → 30 分钟 → 2 小时，逐级延长；成功一次就清零。
  const RELAY_BACKOFF_MS = [60e3, 5 * 60e3, 30 * 60e3, 2 * 3600e3];
  const relayUnreachable = (reason) => {
    pauseRelay(RELAY_BACKOFF_MS[Math.min(relay.level, RELAY_BACKOFF_MS.length - 1)], reason);
    relay.level++;
    saveRelayDown();
  };
  const relayOk = () => {
    if (relay.level || relay.reason) { relay.level = 0; relay.reason = ''; saveRelayDown(); }
  };
  const workerSlotLimit = () => (relay.configured && Date.now() >= relay.downUntil ? WORKER_SLOTS_WITH_RELAY : WORKER_SLOTS_ALONE);
  const MAX_PARTS_IN_FLIGHT = WORKER_SLOTS_WITH_RELAY; // 用于估算 Worker 合计速度
  const partSlots = { active: 0, waiters: [] };
  const acquirePartSlot = () => {
    if (partSlots.active < workerSlotLimit()) { partSlots.active++; return Promise.resolve(); }
    return new Promise((resolve) => partSlots.waiters.push(resolve));
  };
  const releasePartSlot = () => {
    // 上限可能变化（中转恢复后降到 8）：超过上限时不把名额交给排队者。
    if (partSlots.waiters.length && partSlots.active <= workerSlotLimit()) partSlots.waiters.shift()();
    else partSlots.active--;
  };
  // 中转暂停期间上限升到 12：定时唤醒排队者。
  setInterval(() => {
    while (partSlots.waiters.length && partSlots.active < workerSlotLimit()) { partSlots.active++; partSlots.waiters.shift()(); }
  }, 1000);

  // ---- 断点续传：每个文件的上传会话和已完成分片记在本机，刷新/断网后可从断点继续。
  // 上传会话由服务端签发、绑定当前用户和目标目录，24 小时有效；这里按 23 小时过期。
  const RESUME_KEY = 'wopan.resume.v1';
  const RESUME_TTL_MS = 23 * 3600 * 1000;
  const resumeStore = {
    all() {
      let m = {};
      try { m = JSON.parse(localStorage.getItem(RESUME_KEY) || '{}') || {}; } catch (_) { m = {}; }
      const now = Date.now();
      for (const k of Object.keys(m)) if (!m[k] || !(now - m[k].created < RESUME_TTL_MS)) delete m[k];
      return m;
    },
    save(m) { try { localStorage.setItem(RESUME_KEY, JSON.stringify(m)); } catch (_) { /* 存储不可用时只是不能续传 */ } },
    get(fp) { return this.all()[fp] || null; },
    put(fp, rec) { const m = this.all(); m[fp] = rec; this.save(m); },
    del(fp) { const m = this.all(); delete m[fp]; this.save(m); },
    forUser(uid) { return Object.entries(this.all()).filter(([, r]) => r.uid === uid); },
  };
  // 文件指纹：用户 + 目标目录 + 名称 + 大小 + 修改时间 + 首尾各 64KB 的哈希，防止把不同内容续到旧会话上。
  async function fileFingerprint(file, dirId) {
    const sample = await new Blob([file.slice(0, 65536), file.slice(Math.max(0, file.size - 65536))]).arrayBuffer();
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', sample));
    const hex = Array.from(digest.slice(0, 12), (b) => b.toString(16).padStart(2, '0')).join('');
    return [state.user.id, dirId, file.name, file.size, file.lastModified, hex].join('|');
  }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  window.addEventListener('beforeunload', (e) => {
    if (uploads.active > 0 || uploads.queue.length) { e.preventDefault(); e.returnValue = ''; }
  });

  function enqueueUploads(fileList, opts = {}) {
    if (!can('write')) return toast('没有上传权限', 'error');
    const files = Array.from(fileList || []).filter((f) => f && f.size >= 0);
    if (!files.length) return;
    const dir = opts.dir ? { ...opts.dir } : { ...currentDir() };
    $('uploadPanel').hidden = false;
    for (const file of files) {
      const bar = h('div', { class: 'bar' });
      const status = h('span', { class: 'status', text: '等待中' });
      const cancel = h('button', { class: 'small ghost', text: '取消' });
      const actions = h('span', { class: 'actions' }, cancel);
      const el = h('div', { class: 'upload-item' },
        h('div', { class: 'row' }, h('span', { class: 'fname', text: file.name, title: file.name }), actions),
        h('div', { class: 'row muted' }, status, h('span', { text: `${formatSize(file.size)} → ${dir.name}` })),
        h('div', { class: 'track' }, bar));
      const task = { file, dir, el, bar, status, actions, fp: opts.fp || null, xhrs: new Set(), cancelled: false, failed: false, done: false };
      cancel.onclick = () => {
        task.cancelled = true;
        for (const x of task.xhrs) x.abort();
        if (task.fp) resumeStore.del(task.fp); // 主动取消 = 放弃已上传的进度
        if (!task.done) setTask(task, '已取消', 'error');
        actions.replaceChildren();
      };
      $('uploadList').prepend(el);
      uploads.queue.push(task);
    }
    pumpUploads();
  }

  // 上传中断（非主动取消）：保留进度，给出「继续」按钮。
  function interruptTask(task, err) {
    const rec = task.fp ? resumeStore.get(task.fp) : null;
    const progress = rec ? `，已完成 ${rec.done.length}/${rec.totalPart} 片` : '';
    task.el.classList.remove('done');
    setTask(task, `已中断：${(err && err.message) || '上传失败'}${progress}`, 'error');
    if (!rec) return;
    const resume = h('button', { class: 'small primary', text: '继续' });
    resume.onclick = () => {
      Object.assign(task, { cancelled: false, failed: false, done: false, xhrs: new Set() });
      task.el.classList.remove('error');
      setTask(task, '等待中');
      resume.remove();
      uploads.queue.push(task);
      pumpUploads();
    };
    task.actions.prepend(resume);
  }

  // 刷新页面后：列出本机记录的未完成上传，重新选择同一文件即可从断点继续。
  function renderPendingUploads() {
    document.querySelectorAll('.upload-item.pending').forEach((el) => el.remove());
    const active = new Set();
    for (const t of uploads.queue) if (t.fp) active.add(t.fp);
    const pending = resumeStore.forUser(state.user.id).filter(([fp]) => !active.has(fp) && !uploads.running.has(fp));
    if (!pending.length) return;
    $('uploadPanel').hidden = false;
    for (const [fp, rec] of pending) {
      const pick = h('button', { class: 'small primary', text: '选择文件继续' });
      const drop = h('button', { class: 'small ghost', text: '放弃' });
      const bar = h('div', { class: 'bar' });
      bar.style.width = `${Math.round((rec.done.length / rec.totalPart) * 100)}%`;
      const el = h('div', { class: 'upload-item pending', 'data-fp': fp },
        h('div', { class: 'row' }, h('span', { class: 'fname', text: rec.name, title: rec.name }), h('span', { class: 'actions' }, pick, drop)),
        h('div', { class: 'row muted' },
          h('span', { text: `未完成：已上传 ${rec.done.length}/${rec.totalPart} 片` }),
          h('span', { text: `${formatSize(rec.size)} → ${rec.dirName}` })),
        h('div', { class: 'track' }, bar));
      drop.onclick = () => { resumeStore.del(fp); el.remove(); updateSummary(); };
      pick.onclick = () => {
        const input = h('input', { type: 'file', hidden: true });
        input.onchange = async () => {
          const f = input.files && input.files[0];
          input.remove();
          if (!f) return;
          if (f.name !== rec.name || f.size !== rec.size) return toast(`请选择同一个文件：${rec.name}（${formatSize(rec.size)}）`, 'error', 5000);
          if (await fileFingerprint(f, rec.dirId) !== fp) return toast('文件内容或修改时间与未完成的上传不一致，请重新上传', 'error', 5000);
          el.remove();
          enqueueUploads([f], { dir: { id: rec.dirId, name: rec.dirName }, fp });
        };
        document.body.append(input);
        input.click();
      };
      $('uploadList').append(el);
    }
    updateSummary();
  }

  function setTask(task, text, cls) {
    task.status.textContent = text;
    if (cls) task.el.classList.add(cls);
  }

  function updateSummary() {
    const items = $('uploadList').children.length;
    $('uploadSummary').textContent = `上传任务（进行中 ${uploads.active}，排队 ${uploads.queue.length}，共 ${items}）`;
  }

  function pumpUploads() {
    updateSummary();
    while (uploads.active < uploads.max && uploads.queue.length) {
      const task = uploads.queue.shift();
      if (task.cancelled) continue;
      uploads.active++;
      runUpload(task)
        .catch((e) => { if (!task.cancelled) interruptTask(task, e); })
        .finally(() => { uploads.active--; if (task.fp) uploads.running.delete(task.fp); pumpUploads(); });
    }
  }

  function sendPart(task, session, index, blob, onProgress, relayUrl) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      task.xhrs.add(xhr);
      xhr.onloadend = () => task.xhrs.delete(xhr);
      if (relayUrl) {
        // 中转只认签名的上传会话，不带 Cookie。
        xhr.open('POST', `${relayUrl}/part?part=${index}`);
      } else {
        xhr.open('POST', `/api/upload/part?part=${index}`);
        xhr.setRequestHeader('X-Wopan-Request', '1');
      }
      xhr.setRequestHeader('X-Upload-Session', session);
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      xhr.upload.onprogress = (e) => onProgress(e.loaded);
      xhr.onload = () => {
        let data = null;
        try { data = JSON.parse(xhr.responseText); } catch (_) { /* ignore */ }
        if (xhr.status >= 200 && xhr.status < 300) resolve(data);
        else {
          const err = new ApiError(xhr.status, (data && data.error) || `分片 ${index} 上传失败（${xhr.status}）`, data && data.code);
          if (xhr.status === 401 && !relayUrl) showLogin(err.message);
          reject(err);
        }
      };
      xhr.onerror = () => reject(new ApiError(0, '网络错误', 'network'));
      xhr.onabort = () => reject(new ApiError(0, '已取消', 'aborted'));
      xhr.send(blob);
    });
  }

  async function runUpload(task) {
    const { file, dir } = task;
    // 联通云盘拒收空文件；直接失败，不发请求也不重试。
    if (file.size === 0) throw new Error('不支持上传 0 字节文件');
    setTask(task, '准备中');
    task.fp = task.fp || await fileFingerprint(file, dir.id);
    uploads.running.add(task.fp);
    // 直接重新拖入同一文件也算续传：移除对应的「未完成」条目
    document.querySelectorAll('.upload-item.pending').forEach((el) => { if (el.dataset.fp === task.fp) el.remove(); });
    let rec = resumeStore.get(task.fp);
    if (!rec) {
      const created = await api('POST', '/api/upload/init', { dir: refOf(dir), fileName: file.name, fileSize: file.size, contentType: file.type || 'application/octet-stream' });
      rec = { uid: state.user.id, session: created.session, partSize: created.partSize, totalPart: created.totalPart, relay: created.relay || null, done: [], name: file.name, size: file.size, dirId: dir.id, dirName: dir.name, created: Date.now() };
      resumeStore.put(task.fp, rec);
    }
    const init = rec;
    const total = init.totalPart;
    const doneSet = new Set(rec.done);
    const markDone = (i) => {
      doneSet.add(i);
      const cur = resumeStore.get(task.fp);
      if (cur) { cur.done = Array.from(doneSet); resumeStore.put(task.fp, cur); }
    };
    // 每个分片最多两份同时在传（掉队时由空闲通道再传一份），以先完成的为准，另一份立即取消。
    // copies[i] = [{ ch: 'relay' | 'worker', sentAt, loaded, size, xhr }]
    const MAX_COPIES = 2;
    const copies = Array.from({ length: total + 1 }, () => []);
    const relayUrl = init.relay || null;
    relay.configured = !!relayUrl;
    const started = Date.now();
    const partBytes = (i) => Math.min(i * init.partSize, file.size) - (i - 1) * init.partSize;
    let doneParts = doneSet.size;
    let doneBytes = 0;
    for (const i of doneSet) doneBytes += partBytes(i);
    const resumedBytes = doneBytes; // 续传前已完成的量不计入本次速度
    const chan = { relay: { parts: 0, bytes: 0 }, worker: { parts: 0, bytes: 0 } };
    let note = doneSet.size ? `续传：已完成 ${doneSet.size}/${total} 片` : '';
    if (note) setTimeout(() => { if (note.startsWith('续传')) note = ''; }, 2500);
    const rateOf = (ch) => (ch === 'relay' ? relay.rate : uploads.connRate);
    const expectedSecs = (ch, size) => Math.max(ch === 'relay' ? 1 : 3, size / rateOf(ch));
    const inFlight = () => copies.some((c) => c.length);
    // 浏览器的上传进度只代表数据到了 Cloudflare 边缘，真正转给云盘要慢得多，且分片要整片完成才有回执。
    // 进行中的分片按「已用时间 / 预计耗时」估算：预计耗时内线性走到 80%，超时后缓慢逼近 99%，
    // 线路比预期慢时也不会卡住；不超过浏览器已发出的量。单连接速度按完成的分片校准并保存在本机。
    const partFraction = (t, expected) => {
      if (t <= expected * 0.8) return t / expected;
      return 0.8 + 0.19 * (1 - Math.exp(-(t - expected * 0.8) / (expected * 0.6)));
    };
    const copyEstimate = (c, now) => Math.min(c.loaded, c.size * partFraction((now - c.sentAt) / 1000, expectedSecs(c.ch, c.size)));
    // 各通道已完成 + 进行中的估算字节；同一片多份在传时只算估算最多的那一份，总数不重复计算。
    const estimate = () => {
      const now = Date.now();
      const by = { relay: chan.relay.bytes, worker: chan.worker.bytes };
      for (let i = 1; i <= total; i++) {
        let best = null;
        let bestBytes = -1;
        for (const c of copies[i]) { const b = copyEstimate(c, now); if (b > bestBytes) { best = c; bestBytes = b; } }
        if (best) by[best.ch] += bestBytes;
      }
      return { relay: by.relay, worker: by.worker, total: resumedBytes + by.relay + by.worker };
    };
    const showProgress = () => {
      if (task.cancelled || task.failed || task.done) return;
      const est = estimate();
      const pct = Math.min(99, (est.total / file.size) * 100); // 收到全部回执前不显示 100%
      const secs = (Date.now() - started) / 1000;
      task.bar.style.width = `${pct.toFixed(1)}%`;
      if (note) return setTask(task, note);
      const rate = (b) => `${formatSize(b / secs)}/s`;
      let text = `上传中 ${pct.toFixed(0)}% · 已完成 ${doneParts}/${total} 片`;
      if (secs >= 2) text += ` · ${rate(est.relay + est.worker)}`;
      if (relayUrl && secs >= 2) {
        if (relayUp(relayUrl)) text += `\n中转 ${chan.relay.parts} 片 ${rate(est.relay)} ＋ Worker ${chan.worker.parts} 片 ${rate(est.worker)}`;
        else text += `\n${relay.reason || '中转暂停'}，全走 Worker（${chan.worker.parts} 片 ${rate(est.worker)}${chan.relay.parts ? `，此前中转 ${chan.relay.parts} 片` : ''}）`;
      }
      setTask(task, text);
    };
    const ticker = setInterval(showProgress, 1000);
    const stopped = () => task.cancelled || task.failed;
    const calibrate = (c) => {
      // 只用接近整片大小的分片校准（末尾小分片耗时主要是固定开销）。
      if (c.size < init.partSize / 2) return;
      const secs = Math.max(c.ch === 'relay' ? 0.5 : 1, (Date.now() - c.sentAt) / 1000);
      if (c.ch === 'relay') {
        relay.rate = relay.rate * 0.5 + (c.size / secs) * 0.5;
        relay.samples++;
        try { localStorage.setItem('wopan.relayRate', String(Math.round(relay.rate))); } catch (_) { /* ignore */ }
        // 中转被限速（如流量用完后服务商限速）：单连接比 Worker 还慢就暂停 10 分钟，全走 Worker。
        if (relay.samples >= 2 && relay.rate < uploads.connRate) {
          pauseRelay(10 * 60e3, '中转限速（比 Worker 还慢）');
          relay.rate = Math.max(relay.rate, uploads.connRate * 2); // 恢复后重新试用
        }
      } else {
        uploads.connRate = uploads.connRate * 0.5 + (c.size / secs) * 0.5;
        try { localStorage.setItem('wopan.connRate', String(Math.round(uploads.connRate))); } catch (_) { /* ignore */ }
      }
    };
    // 某一份先完成：记入进度，并取消同一片的其它份。
    const finishPart = (i, mine) => {
      calibrate(mine);
      const others = copies[i].filter((c) => c !== mine);
      copies[i] = [];
      for (const o of others) if (o.xhr) o.xhr.abort();
      markDone(i);
      doneBytes += mine.size;
      doneParts++;
      chan[mine.ch].parts++;
      chan[mine.ch].bytes += mine.size;
      showProgress();
    };
    const blobOf = (i) => file.slice((i - 1) * init.partSize, Math.min(i * init.partSize, file.size));
    // 续传时跳过已完成的分片；云盘在收齐全部分片后合并，与顺序无关。中转从队首取，Worker 从队尾取。
    const queue = Array.from({ length: total }, (_, k) => k + 1).filter((i) => !doneSet.has(i));
    const startCopy = (i, ch) => {
      const blob = blobOf(i);
      const copy = { ch, sentAt: Date.now(), loaded: 0, size: blob.size, xhr: null };
      copies[i].push(copy);
      const sending = sendPart(task, init.session, i, blob, (n) => { copy.loaded = n; }, ch === 'relay' ? relayUrl : null);
      copy.xhr = [...task.xhrs].pop();
      return { copy, sending };
    };
    const dropCopy = (i, copy) => { copies[i] = copies[i].filter((c) => c !== copy); };
    // 失败的一份：同一片还有别的份在传就交给它，否则放回队列（不重复入队）。
    const requeue = (i) => { if (!copies[i].length && !doneSet.has(i) && !queue.includes(i)) queue.unshift(i); };

    // 挑一片掉队的分片给 ch 通道再传一份：只有一份在传，且已明显超时，或预计 ch 通道能更早传完。
    const pickHedge = (ch) => {
      const now = Date.now();
      let best = 0;
      let bestScore = 0;
      for (let i = 1; i <= total; i++) {
        if (doneSet.has(i) || copies[i].length !== 1) continue;
        const c = copies[i][0];
        const el = (now - c.sentAt) / 1000;
        const exp = expectedSecs(c.ch, c.size);
        const mine = expectedSecs(ch, c.size);
        const straggling = el > exp * 1.5 + 3;          // 明显超时（如中转到联通的某个连接特别慢）
        const faster = exp - el > mine + 2;              // 剩余时间比新开一份还长（如中转兜底 Worker）
        if (!straggling && !faster) continue;
        // Worker 慢，只兜底明显超时、且超出时间已比 Worker 一片还长的分片。
        if (ch === 'worker' && !(straggling && el - exp > mine)) continue;
        const score = straggling ? el - exp + 1000 : exp - el;
        if (score > bestScore) { best = i; bestScore = score; }
      }
      return best;
    };

    // 走 Worker：断网等待、指数退避重试；同一片已由别的份完成或还有别的份在传时安静退出。
    const workerPart = async (i, hedge) => {
      await acquirePartSlot();
      try {
        for (let attempt = 0; ; attempt++) {
          if (doneSet.has(i)) return;
          if (stopped()) throw new ApiError(0, '已取消', 'aborted');
          if (!navigator.onLine) {
            // 断网：不消耗重试次数，恢复联网后自动继续。
            note = '网络已断开，恢复后自动继续…';
            showProgress();
            while (!navigator.onLine && !stopped()) await sleep(1000);
            note = '';
            attempt = 0;
            if (stopped()) throw new ApiError(0, '已取消', 'aborted');
          }
          if (hedge && copies[i].length >= MAX_COPIES) return;
          const { copy, sending } = startCopy(i, 'worker');
          try {
            await sending;
            if (!doneSet.has(i)) finishPart(i, copy);
            return;
          } catch (e) {
            dropCopy(i, copy);
            if (doneSet.has(i)) return;
            if (copies[i].length && !stopped()) return; // 别的份还在传，交给它
            const retryable = (e.status === 0 && e.code !== 'aborted') || e.status === 429 || e.status >= 500;
            if (stopped() || !retryable || attempt >= 5) throw e;
            const wait = Math.min(30, 2 ** attempt);
            note = navigator.onLine ? `分片 ${i} 失败，${wait} 秒后重试…` : '网络已断开，恢复后自动继续…';
            showProgress();
            for (let t = 0; t < wait * 2 && !stopped() && navigator.onLine && !doneSet.has(i); t++) await sleep(500);
            note = '';
          }
        }
      } finally {
        releasePartSlot();
      }
    };

    // 走中转。连不上、繁忙或连续失败 → 暂停中转（60 秒；比 Worker 还慢 → 5 分钟），交给 Worker。
    // 会话无效等 4xx → 整个文件失败（走 Worker 也会失败）。
    const relayPart = async (i) => {
      relay.active++;
      let slow = false;
      const { copy, sending } = startCopy(i, 'relay');
      // 看门狗：20 秒后浏览器→中转的发送速度仍低于 Worker（例如走了很慢的代理），放弃这一份。
      const watchdog = setInterval(() => {
        const secs = (Date.now() - copy.sentAt) / 1000;
        if (secs >= 20 && copy.loaded < copy.size && copy.loaded / secs < Math.max(uploads.connRate, 128 * 1024)) {
          slow = true;
          if (copy.xhr) copy.xhr.abort();
        }
      }, 2000);
      try {
        await sending.finally(() => clearInterval(watchdog));
        relay.fails = 0;
        relayOk();
        if (!doneSet.has(i)) finishPart(i, copy);
      } catch (e) {
        dropCopy(i, copy);
        if (doneSet.has(i)) return;            // 别的份先完成，这份被取消
        if (slow && !stopped()) {
          requeue(i);
          pauseRelay(5 * 60e3, '浏览器到中转太慢');
          return;
        }
        if (stopped() || e.code === 'aborted') throw e;
        if (e.status && e.status < 500 && e.status !== 429) throw e;
        requeue(i);
        if (e.code === 'relay_quota') { pauseRelay(6 * 3600e3, '中转本月流量已用完'); return; }
        if (e.code === 'relay_busy' || e.status === 429) { pauseRelay(60e3, '中转繁忙'); return; }
        relay.fails = (relay.fails || 0) + 1;
        if (e.status === 0 || e.status === 503 || e.status >= 520 || relay.fails >= 2) {
          relay.fails = 0;
          relayUnreachable(e.status === 0 || e.status >= 520 ? '中转连不上' : '中转出错');
          return;
        }
        await sleep(1000);
      } finally {
        relay.active--;
      }
    };

    const relayLoop = async () => {
      // 中转暂停期间不退出：等暂停结束后，同一个文件剩下的分片会重新分给中转。
      while (!stopped() && (queue.length || workerFirst.length || inFlight())) {
        if (!relayUp(relayUrl) || !navigator.onLine || relay.active >= RELAY_SLOTS) { await sleep(300); continue; }
        if (queue.length) { await relayPart(queue.shift()); continue; }
        const h = pickHedge('relay');
        if (h) await relayPart(h); else await sleep(300);
      }
    };
    // Worker：开局先按速度比例分到一份（2 片以上的文件至少 1 片），之后一直用满并发从队尾取；
    // 队列取完后只兜底明显掉队的分片。中转不可用时全部接手。
    const workerFirst = [];
    if (relayUrl && relayUp(relayUrl) && queue.length >= 2) {
      const wTotal = MAX_PARTS_IN_FLIGHT * uploads.connRate;
      const rTotal = RELAY_SLOTS * relay.rate;
      const share = Math.min(MAX_PARTS_IN_FLIGHT, queue.length - 1, Math.max(1, Math.round(queue.length * wTotal / (wTotal + rTotal))));
      for (let k = 0; k < share; k++) workerFirst.push(queue.pop());
    }
    const workerLoop = async () => {
      while (!stopped()) {
        if (workerFirst.length) { await workerPart(workerFirst.shift(), false); continue; }
        if (queue.length) { await workerPart(relayUrl ? queue.pop() : queue.shift(), false); continue; }
        if (!inFlight()) return;
        const h = relayUrl ? pickHedge('worker') : 0;
        if (h) await workerPart(h, true); else await sleep(500);
      }
    };

    try {
      while (!stopped() && (queue.length || workerFirst.length || inFlight())) {
        const pools = [];
        if (relayUrl) for (let k = 0; k < RELAY_SLOTS; k++) pools.push(relayLoop());
        for (let k = 0; k < PART_CONCURRENCY; k++) pools.push(workerLoop());
        await Promise.all(pools);
        // 兜底：没有在传、也不在队列里的未完成分片重新入队，保证不会漏片。
        if (!stopped()) {
          for (let i = 1; i <= total; i++) {
            if (!doneSet.has(i) && !queue.includes(i) && !workerFirst.includes(i) && !copies[i].length) queue.push(i);
          }
        }
      }
      if (task.cancelled) return;
    } catch (e) {
      task.failed = true;
      for (const x of task.xhrs) x.abort();
      // 续用的会话已失效（过期、密钥轮换、权限变化）：丢弃记录，从头重传一次。
      if (e.code === 'bad_upload_session' && doneSet.size && !task.restarted) {
        clearInterval(ticker);
        resumeStore.del(task.fp);
        Object.assign(task, { restarted: true, failed: false, xhrs: new Set() });
        return runUpload(task);
      }
      throw e;
    } finally {
      clearInterval(ticker);
    }
    resumeStore.del(task.fp);
    listCache.clear(); // 上传不经过 api()，单独清缓存
    task.done = true;
    task.bar.style.width = '100%';
    setTask(task, '已完成', 'done');
    task.actions.replaceChildren();
    if (currentDir() && currentDir().id === dir.id) {
      clearTimeout(uploads.reloadTimer);
      uploads.reloadTimer = setTimeout(() => load(state.page), 600);
    }
  }

  $('uploadBtn').onclick = () => $('fileInput').click();
  $('fileInput').onchange = () => { const files = $('fileInput').files; enqueueUploads(files); $('fileInput').value = ''; };
  $('uploadClose').onclick = () => { $('uploadPanel').hidden = true; };
  let dragDepth = 0;
  const hasFiles = (e) => e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files');
  window.addEventListener('dragenter', (e) => { if (!state.user || !can('write') || !hasFiles(e)) return; dragDepth++; $('dropHint').hidden = false; });
  window.addEventListener('dragleave', () => { if (dragDepth > 0 && --dragDepth === 0) $('dropHint').hidden = true; });
  window.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
  window.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth = 0;
    $('dropHint').hidden = true;
    if (state.user && !modalStack.length) enqueueUploads(e.dataTransfer.files);
  });
  document.addEventListener('paste', (e) => {
    if (!state.user || modalStack.length || !e.clipboardData) return;
    const files = Array.from(e.clipboardData.files || []);
    if (files.length) { e.preventDefault(); enqueueUploads(files); }
  });

  // ------------------------------------------------------------------ user menu / account / resolve
  $('userBtn').onclick = () => openMenu($('userBtn'), [
    { label: '修改密码', onClick: changePassword },
    { label: '退出所有设备', onClick: logoutAll },
    '-',
    { label: '退出登录', onClick: logout },
  ]);

  async function logout() {
    try { await api('POST', '/api/auth/logout', {}, { allow401: true }); } catch (_) { /* ignore */ }
    showLogin();
  }
  async function logoutAll() {
    if (!(await confirmBox('将使你在所有设备上的登录全部失效，确定吗？'))) return;
    try { await api('POST', '/api/me/logout-all', {}); } catch (e) { return fail(e); }
    showLogin('已退出所有设备');
  }
  function changePassword() {
    const oldPw = h('input', { type: 'password', autocomplete: 'current-password' });
    const newPw = h('input', { type: 'password', autocomplete: 'new-password', minlength: 8 });
    const again = h('input', { type: 'password', autocomplete: 'new-password' });
    const err = h('div', { class: 'error-text' });
    const m = modal({
      title: '修改密码',
      body: [h('label', { class: 'field', text: '原密码' }), oldPw, h('label', { class: 'field', text: '新密码（至少 8 位）' }), newPw, h('label', { class: 'field', text: '确认新密码' }), again, err],
      foot: [h('button', { text: '取消', onclick: () => m.close() }), h('button', {
        class: 'primary', text: '保存', onclick: async () => {
          if (newPw.value !== again.value) { err.textContent = '两次输入的新密码不一致'; return; }
          try {
            await api('POST', '/api/me/password', { oldPassword: oldPw.value, newPassword: newPw.value });
            m.close();
            toast('密码已修改，其他设备的登录已失效');
          } catch (e) { err.textContent = e.message; }
        },
      })],
    });
  }

  $('accountBtn').onclick = async () => {
    const body = h('div', { class: 'muted', text: '加载中…' });
    modal({ title: '云盘容量', body });
    try {
      const d = await api('GET', '/api/account');
      const pct = d.totalSize ? Math.min(100, (d.usedSize / d.totalSize) * 100) : 0;
      const bar = h('div', { class: 'bar' });
      bar.style.width = `${pct.toFixed(1)}%`;
      body.replaceWith(h('div', null,
        h('div', { text: `账号：${d.phone || '-'}` }),
        h('div', { text: `已用 ${formatSize(d.usedSize)} / 共 ${formatSize(d.totalSize)}（${pct.toFixed(1)}%）` }),
        h('div', { class: 'track' }, bar),
        d.vipLevel ? h('div', { class: 'muted', text: `会员等级：${d.vipLevel}${d.expireTime ? `，到期：${d.expireTime}` : ''}` }) : null));
    } catch (e) { body.textContent = e.message; body.className = 'error-text'; }
  };

  $('resolveBtn').onclick = () => {
    const url = h('textarea', { placeholder: '粘贴沃盘分享链接，例如 https://pan.wo.cn/s/XXXX 提取码：ab12', maxlength: 2048 });
    const code = h('input', { placeholder: '提取码（链接中已包含可不填）', maxlength: 16 });
    const out = h('div');
    const btn = h('button', { class: 'primary', text: '解析' });
    btn.onclick = async () => {
      btn.disabled = true;
      out.replaceChildren();
      try {
        const d = await api('POST', '/api/resolve', { url: url.value, code: code.value });
        out.append(h('div', { class: 'section-title', text: `${d.name}${d.packed ? '（打包下载）' : ''}` }), copyRow(d.url));
      } catch (e) {
        out.append(h('div', { class: 'error-text', text: e.message }));
      } finally { btn.disabled = false; }
    };
    modal({ title: '沃盘直链解析', body: [url, h('label', { class: 'field', text: '提取码' }), code, out], foot: [btn] });
  };

  // ------------------------------------------------------------------ folder ACL
  async function aclDialog(folder) {
    const body = h('div', { class: 'muted', text: '加载中…' });
    const m = modal({ title: `访问权限：${folder.name}`, body });
    let users;
    try { users = (await api('GET', '/api/admin/users')).users; } catch (e) { body.textContent = e.message; return; }
    const allowed = new Set(folder.allowed || []);
    const restrict = h('input', { type: 'checkbox', checked: !!folder.restricted });
    const list = h('div', { class: 'check-list' });
    for (const u of users.filter((x) => x.role !== 'admin')) {
      const cb = h('input', { type: 'checkbox', checked: allowed.has(u.id), onchange: (e) => { if (e.target.checked) allowed.add(u.id); else allowed.delete(u.id); } });
      list.append(h('label', null, cb, `${u.username}（${u.role === 'editor' ? '编辑' : '只读'}）`));
    }
    const sync = () => { list.hidden = !restrict.checked; };
    restrict.onchange = sync;
    sync();
    body.replaceWith(h('div', null,
      h('label', { class: 'check-list' }, h('span', null, restrict, ' 限制访问（仅管理员和下列用户可见、可进入）')),
      h('div', { class: 'section-title', text: '允许访问的用户' }),
      list,
      h('div', { class: 'muted', text: '限制后，其他用户在列表中看不到该文件夹，也无法通过任何接口访问其中内容。修改会使所有用户已拿到的访问凭证失效。' })));
    const foot = h('div', { class: 'modal-foot' }, h('button', { text: '取消', onclick: () => m.close() }), h('button', {
      class: 'primary', text: '保存', onclick: async () => {
        try {
          if (restrict.checked) await api('PUT', '/api/admin/acl', { folder: refOf(folder), name: folder.name, allowed: [...allowed] });
          else await api('DELETE', `/api/admin/acl/${encodeURIComponent(folder.id)}`);
          m.close();
          toast('已保存');
          load(state.page);
        } catch (e) { fail(e); }
      },
    }));
    m.el.append(foot);
  }

  // ------------------------------------------------------------------ admin panel
  $('adminBtn').onclick = () => {
    const tabs = h('div', { class: 'tabs' });
    const panel = h('div');
    const m = modal({ title: '管理', body: [tabs, panel], cls: 'wide' });
    const defs = [
      ['用户', usersTab],
      ['文件夹权限', aclTab],
      ['云盘账号', wopanTab],
      ['外链', linksTab],
      ['审计日志', auditTab],
    ];
    const show = (i) => {
      tabs.querySelectorAll('button').forEach((b, j) => b.classList.toggle('active', i === j));
      panel.replaceChildren(h('div', { class: 'muted', text: '加载中…' }));
      defs[i][1](panel, m).catch((e) => panel.replaceChildren(h('div', { class: 'error-text', text: e.message })));
    };
    defs.forEach(([label], i) => tabs.append(h('button', { class: 'small', text: label, onclick: () => show(i) })));
    show(0);
  };

  const roleSelect = (value) => h('select', null, ...[['viewer', '只读'], ['editor', '编辑'], ['admin', '管理员']].map(([v, t]) => h('option', { value: v, text: t, selected: v === value })));

  async function usersTab(panel) {
    const { users } = await api('GET', '/api/admin/users');
    const rerender = () => usersTab(panel).catch(fail);
    const table = h('table', { class: 'grid' }, h('thead', null, h('tr', null, ...['用户名', '角色', '根目录', '状态', '最近登录', '操作'].map((t) => h('th', { text: t })))));
    const tbody = h('tbody');
    for (const u of users) {
      const self = u.id === state.user.id;
      const role = roleSelect(u.role);
      role.disabled = self;
      role.onchange = async () => {
        try { await api('PATCH', `/api/admin/users/${u.id}`, { role: role.value }); toast('角色已更新'); } catch (e) { fail(e); role.value = u.role; }
      };
      const rootBtn = h('button', {
        class: 'small', text: '更改', onclick: async () => {
          const f = await pickFolder({ title: `设置 ${u.username} 的根目录`, okText: '设为根目录' });
          if (!f) return;
          try {
            await api('PATCH', `/api/admin/users/${u.id}`, { root: f.id === '0' ? 'all' : { ...refOf(f), name: f.name } });
            toast('根目录已更新');
            rerender();
          } catch (e) { fail(e); }
        },
      });
      const ops = h('div', { class: 'ops' },
        h('button', {
          class: 'small', text: '重置密码', onclick: async () => {
            if (!(await confirmBox(`将为「${u.username}」生成新的初始密码。此密码只显示一次，对方下次登录必须修改。`, { ok: '生成' }))) return;
            try {
              const { password } = await api('POST', `/api/admin/users/${u.id}/reset-password`, {});
              showOneTimePassword(u.username, password);
              rerender();
            } catch (e) { fail(e); }
          },
        }),
        u.frozen ? h('button', { class: 'small', text: '解冻', onclick: async () => { try { await api('POST', `/api/admin/users/${u.id}/unfreeze`, {}); toast('已解冻'); rerender(); } catch (e) { fail(e); } } }) : null,
        h('button', { class: 'small', text: '踢下线', onclick: async () => { try { await api('POST', `/api/admin/users/${u.id}/revoke`, {}); toast('已使该用户所有会话失效'); } catch (e) { fail(e); } } }),
        self ? null : h('button', { class: 'small', text: u.disabled ? '启用' : '禁用', onclick: async () => { try { await api('PATCH', `/api/admin/users/${u.id}`, { disabled: !u.disabled }); rerender(); } catch (e) { fail(e); } } }),
        self ? null : h('button', {
          class: 'small danger', text: '删除', onclick: async () => {
            if (!(await confirmBox(`确定删除用户「${u.username}」？`, { danger: true, ok: '删除' }))) return;
            try { await api('DELETE', `/api/admin/users/${u.id}`); rerender(); } catch (e) { fail(e); }
          },
        }));
      tbody.append(h('tr', null,
        h('td', { text: u.username + (self ? '（我）' : '') }),
        h('td', null, role),
        h('td', null, h('span', { text: `${u.rootName} ` }), rootBtn),
        h('td', null,
          u.frozen ? h('span', { class: 'status-pill bad', text: '已冻结' }) : null,
          u.disabled ? h('span', { class: 'status-pill bad', text: '已禁用' }) : null,
          !u.frozen && !u.disabled ? h('span', { class: 'status-pill ok', text: '正常' }) : null,
        ),
        h('td', { class: 'muted', text: u.lastLoginAt ? new Date(u.lastLoginAt).toLocaleString('zh-CN', { hour12: false }) : '从未' }),
        h('td', null, ops)));
    }
    table.append(tbody);

    const name = h('input', { placeholder: '字母/数字/._-', maxlength: 32 });
    const role = roleSelect('viewer');
    let root = null;
    const rootLabel = h('span', { class: 'muted', text: '全部文件' });
    const create = h('button', { class: 'primary', text: '创建用户' });
    create.onclick = async () => {
      create.disabled = true;
      try {
        const created = await api('POST', '/api/admin/users', { username: name.value.trim(), role: role.value, ...(root ? { root } : {}) });
        name.value = '';
        showOneTimePassword(created.user.username, created.password);
        rerender();
      } catch (e) { fail(e); } finally { create.disabled = false; }
    };
    panel.replaceChildren(
      table,
      h('div', { class: 'section-title', text: '新建用户' }),
      h('div', { class: 'form-grid' },
        h('div', null, h('label', { class: 'field', text: '用户名' }), name),
        h('div', null, h('label', { class: 'field', text: '角色' }), role),
        h('div', null, h('label', { class: 'field', text: '根目录' }), h('div', null, rootLabel, ' ', h('button', {
          class: 'small', text: '选择', onclick: async () => {
            const f = await pickFolder({ title: '选择根目录', okText: '设为根目录' });
            if (!f) return;
            root = f.id === '0' ? null : { ...refOf(f), name: f.name };
            rootLabel.textContent = f.name;
          },
        }))),
        create),
      h('div', { class: 'muted', text: '创建后由服务器生成初始密码，只显示一次。用户首次登录必须改成自己的密码（至少 12 位）。只读：浏览/预览/下载；编辑：另可上传、新建、重命名、移动、复制、删除、分享；管理员：全部权限。用户只能看到其根目录及以下内容。' }));
  }

  async function aclTab(panel) {
    const [{ entries }, { users }] = await Promise.all([api('GET', '/api/admin/acl'), api('GET', '/api/admin/users')]);
    const nameOf = new Map(users.map((u) => [u.id, u.username]));
    const table = h('table', { class: 'grid' }, h('thead', null, h('tr', null, ...['文件夹', 'ID', '允许的用户', '操作'].map((t) => h('th', { text: t })))));
    const tbody = h('tbody');
    for (const e of entries) {
      tbody.append(h('tr', null,
        h('td', { text: e.name || '-' }),
        h('td', { class: 'muted', text: e.folderId }),
        h('td', { text: e.allowed.length ? e.allowed.map((id) => nameOf.get(id) || id).join('、') : '仅管理员' }),
        h('td', null, h('button', {
          class: 'small', text: '解除限制', onclick: async () => {
            try { await api('DELETE', `/api/admin/acl/${encodeURIComponent(e.folderId)}`); aclTab(panel).catch(fail); load(state.page); } catch (err) { fail(err); }
          },
        }))));
    }
    if (!entries.length) tbody.append(h('tr', null, h('td', { colspan: 4, class: 'empty', text: '没有受限文件夹' })));
    table.append(tbody);
    panel.replaceChildren(table, h('div', { class: 'muted', text: '在文件列表中对文件夹点「更多 → 访问权限…」即可设置限制。' }));
  }

  async function wopanTab(panel) {
    const s = await api('GET', '/api/admin/wopan');
    const phone = h('input', { placeholder: '11 位手机号', maxlength: 11, inputmode: 'numeric' });
    const code = h('input', { placeholder: '短信验证码', maxlength: 8, inputmode: 'numeric' });
    const send = h('button', { text: '发送验证码' });
    send.onclick = async () => {
      send.disabled = true;
      try {
        await api('POST', '/api/admin/wopan/sms', { phone: phone.value.trim() });
        toast('验证码已发送');
        let left = 60;
        const t = setInterval(() => { send.textContent = `${--left}s`; if (left <= 0) { clearInterval(t); send.textContent = '发送验证码'; send.disabled = false; } }, 1000);
      } catch (e) { fail(e); send.disabled = false; }
    };
    const login = h('button', { class: 'primary', text: '登录云盘' });
    login.onclick = async () => {
      login.disabled = true;
      try {
        await api('POST', '/api/admin/wopan/login', { phone: phone.value.trim(), code: code.value.trim() });
        toast('云盘登录成功');
        wopanTab(panel).catch(fail);
        load(0);
      } catch (e) { fail(e); } finally { login.disabled = false; }
    };
    const refresh = h('button', { text: '手动刷新令牌', disabled: !s.canRefresh });
    refresh.onclick = async () => {
      refresh.disabled = true;
      try { await api('POST', '/api/admin/wopan/refresh', {}); toast('令牌已刷新'); wopanTab(panel).catch(fail); } catch (e) { fail(e); refresh.disabled = false; }
    };
    const src = { env: '环境变量', sms_login: '短信登录', refresh: '自动刷新' }[s.source] || s.source || '-';
    panel.replaceChildren(
      h('div', null, '状态：', h('span', { class: `status-pill ${s.configured ? 'ok' : 'bad'}`, text: s.configured ? '已登录' : '未登录' })),
      s.configured ? h('div', { class: 'muted', text: `令牌来源：${src}，更新时间：${s.updatedAt ? new Date(s.updatedAt).toLocaleString('zh-CN', { hour12: false }) : '-'}` }) : null,
      h('div', { class: 'section-title', text: '短信登录（令牌只保存在服务端，不会返回到浏览器）' }),
      h('div', { class: 'form-grid' }, h('div', null, h('label', { class: 'field', text: '手机号' }), phone), send, h('div', null, h('label', { class: 'field', text: '验证码' }), code), login),
      h('div', { class: 'section-title', text: '令牌维护' }),
      refresh,
      h('div', { class: 'muted', text: '令牌过期时系统会自动刷新；多人同时访问也只会刷新一次。' }));
  }

  async function linksTab(panel) {
    const btn = h('button', { class: 'danger', text: '吊销全部文件床链接' });
    btn.onclick = async () => {
      if (!(await confirmBox('所有已生成的文件床链接将立即失效（新生成的不受影响），确定吗？', { danger: true, ok: '吊销' }))) return;
      try { await api('POST', '/api/admin/links/revoke-all', {}); toast('已吊销全部文件床链接'); } catch (e) { fail(e); }
    };
    panel.replaceChildren(
      h('div', { class: 'muted', text: '文件床链接经过签名，可设置有效期；创建者被禁用、删除或失去分享权限时，其链接自动失效。' }),
      h('div', { class: 'section-title', text: '紧急处置' }),
      btn);
  }

  async function auditTab(panel) {
    const table = h('table', { class: 'grid' }, h('thead', null, h('tr', null, ...['时间', '用户', '操作', '对象', 'IP', '结果'].map((t) => h('th', { text: t })))));
    const tbody = h('tbody');
    table.append(tbody);
    let before = 0;
    const more = h('button', { class: 'small', text: '加载更多' });
    const loadMore = async () => {
      more.disabled = true;
      try {
        const { entries } = await api('GET', `/api/admin/audit?limit=100${before ? `&before=${before}` : ''}`);
        for (const e of entries) {
          tbody.append(h('tr', null,
            h('td', { class: 'muted', text: new Date(e.ts).toLocaleString('zh-CN', { hour12: false }) }),
            h('td', { text: e.username || '-' }),
            h('td', { text: e.action }),
            h('td', { text: e.target + (e.detail ? ` (${e.detail})` : ''), title: e.target }),
            h('td', { class: 'muted', text: e.ip }),
            h('td', null, h('span', { class: `status-pill ${e.ok ? 'ok' : 'bad'}`, text: e.ok ? '成功' : '失败' }))));
          before = e.id;
        }
        more.hidden = entries.length < 100;
      } catch (e) { fail(e); } finally { more.disabled = false; }
    };
    more.onclick = loadMore;
    panel.replaceChildren(table, more);
    await loadMore();
  }

  // ------------------------------------------------------------------ start
  boot();
})();
