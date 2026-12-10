'use strict';
/*
 * 猪云前端。安全约定：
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

  // ------------------------------------------------------------------ SVG / icons
  // 图标用 createElementNS 生成（同样不使用 innerHTML）。以 F: 开头的是填充图标，其余是描边图标。
  const SVG_NS = 'http://www.w3.org/2000/svg';
  function svg(tag, attrs, ...children) {
    const el = document.createElementNS(SVG_NS, tag);
    if (attrs) for (const [k, v] of Object.entries(attrs)) if (v !== undefined && v !== null && v !== false) el.setAttribute(k, String(v));
    for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
    return el;
  }
  const ICONS = {
    home: 'M3.5 10.2 12 3.5l8.5 6.7V19a1.5 1.5 0 0 1-1.5 1.5h-4.5v-6h-5v6H5A1.5 1.5 0 0 1 3.5 19z',
    folder: 'M3 7.5A2.5 2.5 0 0 1 5.5 5h3.8l2.2 2.2h7A2.5 2.5 0 0 1 21 9.7v7.8a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5z',
    folderUp: 'M3 7.5A2.5 2.5 0 0 1 5.5 5h3.8l2.2 2.2h7A2.5 2.5 0 0 1 21 9.7v7.8a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5zM12 17v-6.5M9.2 13.2 12 10.4l2.8 2.8',
    folderPlus: 'M3 7.5A2.5 2.5 0 0 1 5.5 5h3.8l2.2 2.2h7A2.5 2.5 0 0 1 21 9.7v7.8a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5zM12 10.5v6M9 13.5h6',
    link: 'M10 13.5a4 4 0 0 0 5.7.3l3-3a4 4 0 0 0-5.7-5.6l-1.2 1.2M14 10.5a4 4 0 0 0-5.7-.3l-3 3a4 4 0 0 0 5.7 5.6l1.2-1.2',
    shield: 'M12 3.2 19.5 6v5.6c0 4.4-3.1 8.1-7.5 9.2-4.4-1.1-7.5-4.8-7.5-9.2V6zM9 12l2.2 2.2L15.5 10',
    upload: 'M12 15.5V4.5M7.5 9 12 4.5 16.5 9M4.5 15v3.5A1.5 1.5 0 0 0 6 20h12a1.5 1.5 0 0 0 1.5-1.5V15',
    download: 'M12 4.5v11M7.5 11l4.5 4.5 4.5-4.5M4.5 19.5h15',
    refresh: 'M19.5 12a7.5 7.5 0 0 1-13.3 4.7M4.5 12a7.5 7.5 0 0 1 13.3-4.7M18 3.8v3.7h-3.7M6 20.2v-3.7h3.7',
    back: 'M14.5 6 8.5 12l6 6',
    chevronRight: 'M9.5 6l6 6-6 6',
    chevronDown: 'M6 9.5l6 6 6-6',
    grid: 'M4.5 4.5h6v6h-6zM13.5 4.5h6v6h-6zM4.5 13.5h6v6h-6zM13.5 13.5h6v6h-6z',
    list: 'M9 6.5h11M9 12h11M9 17.5h11M4.5 6.5h.01M4.5 12h.01M4.5 17.5h.01',
    more: 'F:M5.5 10.3a1.7 1.7 0 1 1 0 3.4 1.7 1.7 0 0 1 0-3.4zm6.5 0a1.7 1.7 0 1 1 0 3.4 1.7 1.7 0 0 1 0-3.4zm6.5 0a1.7 1.7 0 1 1 0 3.4 1.7 1.7 0 0 1 0-3.4z',
    share: 'M8.5 12.5l7-4M8.5 11.5l7 4M18 8a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5zM6 14.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5zM18 21a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5z',
    trash: 'M4.5 7h15M10 11v6M14 11v6M6.5 7l.8 12a1.5 1.5 0 0 0 1.5 1.4h6.4a1.5 1.5 0 0 0 1.5-1.4l.8-12M9.5 7V4.5h5V7',
    x: 'M6.5 6.5l11 11M17.5 6.5l-11 11',
    check: 'M5 12.5l4.5 4.5L19 7.5',
    bolt: 'F:M13.6 2.5 4.8 13.6h6l-1.4 7.9 8.8-11.1h-6z',
    cloud: 'M7 18.5a4.5 4.5 0 0 1-.7-8.95A6 6 0 0 1 17.8 8.6 5 5 0 0 1 17 18.5z',
    lock: 'M6.5 10.5h11a1 1 0 0 1 1 1v7.5a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1v-7.5a1 1 0 0 1 1-1zM8.5 10.5V8a3.5 3.5 0 0 1 7 0v2.5',
    logout: 'M14.5 4.5h3.5a1.5 1.5 0 0 1 1.5 1.5v12a1.5 1.5 0 0 1-1.5 1.5h-3.5M10 16.5l4.5-4.5L10 7.5M14.5 12h-10',
    devices: 'M3.5 6a1.5 1.5 0 0 1 1.5-1.5h11A1.5 1.5 0 0 1 17.5 6v1M2.5 17.5h9M13.5 9.5h6a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1h-6a1 1 0 0 1-1-1v-8a1 1 0 0 1 1-1zM4.5 7.5v7',
    transfer: 'M7.5 19.5v-15M4 8l3.5-3.5L11 8M16.5 4.5v15M13 16l3.5 3.5L20 16',
    eye: 'M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12zM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z',
    edit: 'M4.5 19.5h4l10-10-4-4-10 10zM13.5 6.5l4 4',
    move: 'M3 7.5A2.5 2.5 0 0 1 5.5 5h3.8l2.2 2.2h7A2.5 2.5 0 0 1 21 9.7v7.8a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5zM8.5 13.5h7M12.5 10.5l3 3-3 3',
    copy: 'M9 9h10.5v10.5H9zM15 9V4.5H4.5V15H9',
    database: 'M4.5 6.5c0-1.7 3.4-3 7.5-3s7.5 1.3 7.5 3-3.4 3-7.5 3-7.5-1.3-7.5-3zM4.5 6.5v11c0 1.7 3.4 3 7.5 3s7.5-1.3 7.5-3v-11M4.5 12c0 1.7 3.4 3 7.5 3s7.5-1.3 7.5-3',
    users: 'M9 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7zM2.5 20a6.5 6.5 0 0 1 13 0M15.5 4.3a3.5 3.5 0 0 1 0 6.4M17.5 13.8a6.5 6.5 0 0 1 4 6.2',
    user: 'M12 11.5a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4.5 20.5a7.5 7.5 0 0 1 15 0',
    phone: 'M7.5 3h9a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1zM11 18h2',
    globe: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM3 12h18M12 3c2.5 2.6 3.8 5.6 3.8 9s-1.3 6.4-3.8 9M12 3C9.5 5.6 8.2 8.6 8.2 12s1.3 6.4 3.8 9',
    activity: 'M5.5 3.5h13a1 1 0 0 1 1 1v15a1 1 0 0 1-1 1h-13a1 1 0 0 1-1-1v-15a1 1 0 0 1 1-1zM8 8.5h8M8 12h8M8 15.5h5',
    clock: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 7.5V12l3 2',
    plus: 'M12 5v14M5 12h14',
    warn: 'M12 3.8 21 19.5H3zM12 10v4.5M12 17h.01',
    info: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 11v5.5M12 7.8h.01',
    server: 'M4.5 4h15a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1h-15a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1zM4.5 13h15a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1h-15a1 1 0 0 1-1-1v-5a1 1 0 0 1 1-1zM7.5 7.5h.01M7.5 16.5h.01',
    play: 'M8 5.5v13l10.5-6.5z',
    pause: 'M8.5 5.5v13M15.5 5.5v13',
  };
  function iconSvg(name) {
    const def = ICONS[name] || ICONS.info;
    const filled = def.startsWith('F:');
    return svg('svg', {
      viewBox: '0 0 24 24', fill: filled ? 'currentColor' : 'none', stroke: filled ? 'none' : 'currentColor',
      'stroke-width': 1.8, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', focusable: 'false',
    }, svg('path', { d: filled ? def.slice(2) : def }));
  }
  const icon = (name, cls) => h('span', { class: `ico${cls ? ` ${cls}` : ''}` }, iconSvg(name));
  function hydrateIcons(root = document) {
    root.querySelectorAll('i[data-icon]:not([data-done])').forEach((el) => { el.dataset.done = '1'; el.append(iconSvg(el.dataset.icon)); });
  }
  const iconBtn = (name, label, onclick, cls = '') => h('button', { class: `icon-btn ${cls}`.trim(), type: 'button', title: label, 'aria-label': label, onclick }, icon(name));

  // 环形进度：返回 { el, set(0..1) }。gradient 为 true 时用蓝紫渐变描边，bolt 为 true 时中间放闪电。
  let svgUid = 0;
  function makeRing({ size = 40, stroke = 4, gradient = true, bolt = false, track = '#e9ecf2' } = {}) {
    const id = `rg${++svgUid}`;
    const r = (size - stroke) / 2;
    const c = 2 * Math.PI * r;
    const val = svg('circle', { cx: size / 2, cy: size / 2, r, fill: 'none', stroke: gradient ? `url(#${id})` : 'currentColor', 'stroke-width': stroke, 'stroke-linecap': 'round', 'stroke-dasharray': c.toFixed(2), 'stroke-dashoffset': c.toFixed(2), class: 'ring-val', transform: `rotate(-90 ${size / 2} ${size / 2})` });
    const kids = [
      svg('defs', null, svg('linearGradient', { id, x1: 0, y1: 0, x2: 1, y2: 1 }, svg('stop', { offset: 0, 'stop-color': '#2f6bff' }), svg('stop', { offset: 1, 'stop-color': '#7b5cff' }))),
      svg('circle', { cx: size / 2, cy: size / 2, r, fill: 'none', stroke: track, 'stroke-width': stroke }),
      val,
    ];
    let boltEl = null;
    if (bolt) {
      const s = size / 24 * 0.62;
      const o = (size - 24 * s) / 2;
      boltEl = svg('g', { class: 'ring-mini-bolt' }, svg('path', { d: ICONS.bolt.slice(2), fill: '#ffb21a', transform: `translate(${o} ${o}) scale(${s})` }));
      kids.push(boltEl);
    }
    const el = svg('svg', { viewBox: `0 0 ${size} ${size}`, 'aria-hidden': 'true' }, kids);
    return {
      el,
      set(p) { val.setAttribute('stroke-dashoffset', (c * (1 - Math.max(0, Math.min(1, p)))).toFixed(2)); },
      active(on) { if (boltEl) boltEl.classList.toggle('ring-mini-bolt', !!on); },
    };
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
    viewMode: (() => { try { return localStorage.getItem('wopan.viewMode') === 'grid' ? 'grid' : 'list'; } catch (_) { return 'list'; } })(),
    homeFolders: null,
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
    const el = h('div', { class: `toast ${kind}` }, icon(kind === 'error' ? 'warn' : 'check'), h('span', { text: message }));
    $('toasts').append(el);
    setTimeout(() => el.remove(), ms);
    return el;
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
      { class: `modal ${cls}`, role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
      h('div', { class: 'modal-head' }, h('h3', { text: title }), iconBtn('x', '关闭', close, 'small')),
      bodyEl,
      foot && foot.length ? h('div', { class: 'modal-foot' }, foot) : null,
    );
    const mask = h('div', { class: 'mask', onmousedown: (e) => { if (e.target === mask) close(); } }, box);
    document.body.append(mask);
    const api_ = { el: box, body: bodyEl, close, onClose: (f) => onClose.push(f) };
    modalStack.push(api_);
    const first = box.querySelector('.modal-body input:not([type=checkbox]), .modal-body select, .modal-body textarea');
    if (first && !window.matchMedia('(max-width: 760px)').matches) setTimeout(() => first.focus(), 0);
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
      setTimeout(() => { input.focus(); input.select(); }, 30);
    });
  }

  function confirmBox(message, { danger = false, ok = '确定', title = '请确认' } = {}) {
    return new Promise((resolve) => {
      let done = false;
      const m = modal({
        title,
        body: h('div', { text: message }),
        foot: [
          h('button', { text: '取消', onclick: () => m.close() }),
          h('button', { class: danger ? 'danger solid' : 'primary', text: ok, onclick: () => { done = true; m.close(); resolve(true); } }),
        ],
      });
      m.onClose(() => { if (!done) resolve(false); });
    });
  }

  let openMenuEl = null;
  function closeMenu() {
    if (openMenuEl) { openMenuEl.remove(); openMenuEl = null; }
  }
  // anchor：元素（菜单贴着它弹出）或 { x, y }（右键位置）。entries：{ label, icon, onClick, danger } / '-' / { head }。
  function openMenu(anchor, entries) {
    closeMenu();
    const menu = h('div', { class: 'menu', role: 'menu' });
    for (const e of entries) {
      if (!e) continue;
      if (e === '-') { menu.append(h('hr')); continue; }
      if (e.head) { menu.append(h('div', { class: 'menu-head' }, h('b', { text: e.head }), e.sub ? h('div', { class: 'muted', text: e.sub }) : null)); continue; }
      menu.append(h('button', { class: e.danger ? 'danger' : '', role: 'menuitem', onclick: () => { closeMenu(); e.onClick(); } }, e.icon ? icon(e.icon) : null, h('span', { text: e.label })));
    }
    document.body.append(menu);
    const r = anchor instanceof Element ? anchor.getBoundingClientRect() : { left: anchor.x, right: anchor.x, top: anchor.y, bottom: anchor.y };
    const mw = menu.offsetWidth;
    const mh = menu.offsetHeight;
    const left = anchor instanceof Element ? r.right - mw : r.left;
    menu.style.left = `${Math.max(8, Math.min(window.innerWidth - mw - 8, left))}px`;
    menu.style.top = `${r.bottom + mh + 8 > window.innerHeight ? Math.max(8, r.top - mh - 4) : r.bottom + 4}px`;
    openMenuEl = menu;
  }
  document.addEventListener('mousedown', (e) => { if (openMenuEl && !openMenuEl.contains(e.target)) closeMenu(); });
  window.addEventListener('scroll', closeMenu, true);
  window.addEventListener('resize', closeMenu);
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
      onclick: async () => {
        try {
          await navigator.clipboard.writeText(value);
          toast('已复制');
        } catch (_) {
          input.select();
          toast('请手动复制', 'error');
        }
      },
    }, icon('copy'), label));
  }

  // ------------------------------------------------------------------ formatting
  // floor: 余量类数字往下取，避免 1.896 TB 显示成 1.9 TB
  function formatSize(n, floor = false) {
    if (!Number.isFinite(n) || n <= 0) return n === 0 ? '0 B' : '-';
    const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
    let i = 0;
    while (n >= 1000 && i < units.length - 1) { n /= 1024; i++; }
    const d = i === 0 ? 0 : n >= 100 ? 0 : n >= 10 ? 1 : 2;
    const num = (floor ? Math.floor(n * 10 ** d) / 10 ** d : n).toFixed(d);
    return `${num.includes('.') ? num.replace(/\.?0+$/, '') : num} ${units[i]}`;
  }
  const formatRate = (bps) => `${formatSize(Math.max(0, bps))}/s`;
  function formatDuration(secs) {
    if (!Number.isFinite(secs) || secs < 0) return '—';
    secs = Math.round(secs);
    if (secs < 60) return `${Math.max(1, secs)} 秒`;
    if (secs < 3600) return `${Math.floor(secs / 60)} 分 ${secs % 60} 秒`;
    return `${Math.floor(secs / 3600)} 小时 ${Math.round((secs % 3600) / 60)} 分`;
  }
  function formatTime(v) {
    const s = String(v || '');
    if (/^\d{13}$/.test(s)) return new Date(Number(s)).toLocaleString('zh-CN', { hour12: false });
    const m = s.match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/);
    if (m) return `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}`;
    return s;
  }
  const formatDate = (v) => formatTime(v).slice(0, 10);
  const extOf = (name) => (String(name).includes('.') ? String(name).split('.').pop().toLowerCase() : '');
  const IMAGE_EXT = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'ico', 'avif'];
  const VIDEO_EXT = ['mp4', 'm4v', 'webm', 'ogv', 'mov'];
  const AUDIO_EXT = ['mp3', 'm4a', 'aac', 'wav', 'flac', 'ogg', 'opus'];
  const TEXT_EXT = ['txt', 'md', 'log', 'csv', 'tsv', 'json', 'xml', 'yaml', 'yml', 'ini', 'conf', 'toml', 'js', 'mjs', 'ts', 'tsx', 'jsx', 'py', 'go', 'rs', 'java', 'kt', 'c', 'h', 'cpp', 'hpp', 'cs', 'sh', 'bat', 'ps1', 'css', 'scss', 'html', 'htm', 'svg', 'sql', 'srt', 'vtt'];
  const CODE_EXT = ['js', 'mjs', 'ts', 'tsx', 'jsx', 'py', 'go', 'rs', 'java', 'kt', 'c', 'h', 'cpp', 'hpp', 'cs', 'sh', 'bat', 'ps1', 'css', 'scss', 'html', 'htm', 'sql', 'json', 'xml', 'yaml', 'yml', 'toml'];
  function iconFor(it) {
    if (it.type === 0) return '/icons/folder.svg';
    const ext = extOf(it.name);
    if (IMAGE_EXT.includes(ext) || ['svg', 'heic', 'heif', 'tif', 'tiff', 'raw'].includes(ext)) return '/icons/image.svg';
    if (VIDEO_EXT.includes(ext) || ['mkv', 'avi', 'flv', 'wmv', 'mpg', 'mpeg', 'rmvb', '3gp'].includes(ext)) return '/icons/video.svg';
    if (AUDIO_EXT.includes(ext) || ['wma', 'ape', 'mid'].includes(ext)) return '/icons/audio.svg';
    if (['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz', 'iso', 'tgz', 'zst', 'dmg'].includes(ext)) return '/icons/archive.svg';
    if (ext === 'pdf') return '/icons/pdf.svg';
    if (['doc', 'docx', 'pages', 'rtf', 'odt', 'wps'].includes(ext)) return '/icons/doc.svg';
    if (['xls', 'xlsx', 'csv', 'numbers', 'ods', 'et'].includes(ext)) return '/icons/sheet.svg';
    if (['ppt', 'pptx', 'key', 'odp', 'dps'].includes(ext)) return '/icons/slide.svg';
    if (['apk', 'exe', 'msi', 'ipa', 'deb', 'rpm', 'appimage', 'pkg'].includes(ext)) return '/icons/app.svg';
    if (CODE_EXT.includes(ext)) return '/icons/code.svg';
    if (['txt', 'md', 'log', 'ini', 'conf', 'srt', 'vtt', 'tsv'].includes(ext)) return '/icons/text.svg';
    return '/icons/file.svg';
  }

  // ------------------------------------------------------------------ auth views
  function hideApp() {
    $('appView').hidden = true;
    $('uploadPanel').hidden = true;
    $('xferPill').hidden = true;
    closeMenu();
    while (modalStack.length) modalStack[modalStack.length - 1].close();
  }
  function showLogin(message) {
    state.user = null;
    hideApp();
    $('passwordView').hidden = true;
    $('loginView').hidden = false;
    document.title = '登录 · 猪云';
    $('loginError').textContent = message && message !== '请先登录' ? message : '';
    setTimeout(() => $('loginUser').focus(), 0);
  }

  function showForcePassword() {
    hideApp();
    $('loginView').hidden = true;
    $('passwordView').hidden = false;
    document.title = '设置新密码 · 猪云';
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
    state.homeFolders = null;
    if (me.user.mustChangePassword) return showForcePassword();
    $('loginView').hidden = true;
    $('passwordView').hidden = true;
    $('appView').hidden = false;
    $('userName').textContent = me.user.username;
    $('userAvatar').textContent = (me.user.username || '?').slice(0, 1);
    $('userRole').textContent = ROLE_LABEL[me.user.role] || me.user.role;
    $('userRole').className = `role-badge ${me.user.role}`;
    $('navAdmin').hidden = !can('admin');
    $('tabAdmin').hidden = !can('admin');
    document.querySelectorAll('[data-perm]').forEach((el) => { el.hidden = !can(el.dataset.perm); });
    if (!me.wopan.configured) {
      toast(can('admin') ? '云盘尚未登录：请在「管理后台 → 云盘账号」中用短信登录' : '云盘尚未登录，请联系管理员', 'error', 8000);
    }
    renderPendingUploads();
    showView(currentRoute());
    loadStats();
  }
  const ROLE_LABEL = { admin: '管理员', editor: '编辑', viewer: '只读' };

  // ------------------------------------------------------------------ views / routing
  // 地址栏只记录当前页面（#/home、#/files、#/admin），文件夹路径保存在内存中。
  const VIEWS = { home: '首页', files: '全部文件', admin: '管理后台' };
  let view = '';
  function currentRoute() {
    const m = location.hash.match(/^#\/(\w+)/);
    const v = m && VIEWS[m[1]] ? m[1] : 'home';
    return v === 'admin' && !can('admin') ? 'home' : v;
  }
  function go(v) {
    if (location.hash !== `#/${v}`) location.hash = `#/${v}`;
    else showView(v);
  }
  window.addEventListener('hashchange', () => { if (state.user && !$('appView').hidden) showView(currentRoute()); });
  function showView(v) {
    const changed = v !== view;
    view = v;
    for (const k of Object.keys(VIEWS)) $(`${k}View`).hidden = k !== v;
    document.querySelectorAll('[data-view]').forEach((el) => el.classList.toggle('active', el.dataset.view === v));
    $('pageTitle').textContent = VIEWS[v];
    document.title = `${VIEWS[v]} · 猪云`;
    closeMenu();
    if (v === 'home') renderHome();
    if (v === 'files') load(state.page, false, true);
    if (v === 'admin') openAdmin();
    if (changed) window.scrollTo(0, 0);
  }
  // 上传目标：在文件页上传到当前文件夹，其它页面上传到根目录。
  const uploadDir = () => (view === 'files' && currentDir() ? currentDir() : state.root);

  // ------------------------------------------------------------------ home
  const stats = { account: null, accountAt: 0, accountErr: '', traffic: null, trafficAt: 0 };
  function loadStats(force = false) {
    loadAccount(force);
    loadTraffic(force);
  }
  async function loadAccount(force = false) {
    if (!force && stats.account && Date.now() - stats.accountAt < 5 * 60e3) return renderStorage();
    try {
      stats.account = await api('GET', '/api/account');
      stats.accountAt = Date.now();
      stats.accountErr = '';
    } catch (e) {
      stats.accountErr = e.message;
    }
    renderStorage();
  }
  async function loadTraffic(force = false) {
    if (!force && stats.traffic && Date.now() - stats.trafficAt < 60e3) return renderTraffic();
    try {
      stats.traffic = await api('GET', '/api/traffic');
      stats.trafficAt = Date.now();
    } catch (_) { /* 保留上次的数据 */ }
    renderTraffic();
  }

  const storageRing = makeRing({ size: 112, stroke: 10 });
  const ringLabel = h('div', { class: 'ring-label' });
  $('storageRing').append(storageRing.el, ringLabel);
  const trafficRing = makeRing({ size: 112, stroke: 10 });
  const trafficLabel = h('div', { class: 'ring-label' });
  $('trafficRing').append(trafficRing.el, trafficLabel);
  const pctText = (p) => (p > 0 && p < 1 ? '<1' : p >= 99.5 && p < 100 ? (Math.floor(p * 10) / 10).toFixed(1) : p < 10 ? p.toFixed(1) : p.toFixed(0));

  function renderStorage() {
    const d = stats.account;
    if (!d) {
      $('storageUsed').textContent = '—';
      $('storageFree').textContent = stats.accountErr || '加载中…';
      $('sideStorageText').textContent = '—';
      return;
    }
    const pct = d.totalSize ? Math.min(100, (d.usedSize / d.totalSize) * 100) : 0;
    storageRing.set(pct / 100);
    ringLabel.replaceChildren(h('div', null, `${pctText(pct)}%`, h('small', { text: '已使用' })));
    $('storageUsed').textContent = formatSize(d.usedSize);
    $('storageTotal').textContent = `/ ${formatSize(d.totalSize)}`;
    $('storageFree').textContent = `剩余 ${formatSize(Math.max(0, d.totalSize - d.usedSize))}${d.vipLevel && d.vipLevel !== '0' ? ` · 会员等级 ${d.vipLevel}` : ''}`;
    const parts = [['video', '视频', d.videoSize], ['image', '图片', d.imageSize], ['audio', '音频', d.audioSize], ['other', '其他', d.otherSize]];
    const known = parts.reduce((s, p) => s + (p[2] || 0), 0);
    // 沃盘的分类大小以 KB 为单位（总用量是字节）：哪种换算更接近总用量就按哪种
    if (known && Math.abs(known * 1024 - d.usedSize) < Math.abs(known - d.usedSize)) for (const p of parts) p[2] = (p[2] || 0) * 1024;
    if (!known && d.usedSize) parts[3][2] = d.usedSize;
    const base = d.totalSize || 1;
    $('storageSeg').replaceChildren(...parts.filter((p) => p[2] > 0).map(([k, , v]) => {
      const s = h('span', { class: `c-${k}`, title: formatSize(v) });
      s.style.width = `${Math.max(0.6, (v / base) * 100)}%`;
      return s;
    }));
    $('storageLegend').replaceChildren(...parts.filter((p) => p[2] > 0).map(([k, label, v]) => h('span', { class: `c-${k}`, text: `${label} ${formatSize(v)}` })));
    $('sideStorageText').textContent = `${pctText(pct)}%`;
    $('sideStorageFoot').textContent = `${formatSize(d.usedSize)} / ${formatSize(d.totalSize)}`;
    const bar = $('sideStorageBar');
    bar.style.width = `${pct.toFixed(1)}%`;
    bar.classList.toggle('warn', pct >= 85 && pct < 95);
    bar.classList.toggle('bad', pct >= 95);
  }

  // 高速流量（上传中转的月流量）的状态文字：考虑服务端数据和本机记录的暂停状态。
  function trafficState() {
    const t = stats.traffic;
    if (!t) return { key: 'loading' };
    if (!t.configured) return { key: 'off', chip: '未启用', cls: 'warn', note: '管理员未开启高速通道，上传全部走标准通道（速度较慢），功能不受影响。' };
    if (relay.off) return { key: 'manual', chip: '已关闭', cls: 'warn', note: '已关闭，上传全走标准通道（较慢）。开关只对本浏览器生效' };
    if (!t.available) return { key: 'down', chip: '连接中断', cls: 'bad', note: '高速通道暂时连不上，上传自动改走标准通道，可以照常上传，只是速度变慢。' };
    if (t.exceeded || (t.quotaBytes && t.remainingBytes <= 0)) return { key: 'empty', chip: '已用完', cls: 'bad', note: `本月高速流量已用完。上传仍可正常使用，只是速度变慢；${resetText(t)}恢复高速。` };
    if (Date.now() < relay.downUntil) return { key: 'paused', chip: '暂停中', cls: 'warn', note: `${relay.reason || '高速通道暂停'}，本机暂时只走标准通道（速度变慢），稍后自动恢复。` };
    if (t.quotaBytes && t.remainingBytes < t.quotaBytes * 0.1) return { key: 'low', chip: '即将用完', cls: 'warn', note: '快用完了，用完后仍可上传，只是速度变慢' };
    return { key: 'ok', chip: '可用', cls: 'ok', note: '用完后仍可上传，只是速度变慢' };
  }
  function resetText(t) {
    const d = t && t.resetsAt ? new Date(t.resetsAt) : null;
    return d ? `${d.getUTCMonth() + 1} 月 ${d.getUTCDate()} 日` : `每月 ${(t && t.resetDay) || 1} 日`;
  }
  function trafficHelp() {
    const t = stats.traffic || {};
    const quota = t.quotaBytes ? formatSize(t.quotaBytes) : '';
    const item = (ico, color, title, text) => h('li', null, h('span', { class: `q-ico ${color}` }, icon(ico)), h('div', null, h('b', { text: title }), h('p', { text })));
    modal({
      title: '什么是高速流量？',
      body: h('ul', { class: 'help-list' },
        item('bolt', 'violet', '加速上传', '上传时，文件会同时通过「高速通道」和「标准通道」并行传输。高速通道经过专用服务器，速度快得多。'),
        item('transfer', 'blue', '怎么计算', `高速流量是这台服务器每月的流量额度${quota ? `（${quota}）` : ''}，按服务器进出双向的全部流量统计：经高速通道上传 1 GB 文件，大约消耗 2 GB 多一点。`),
        item('check', 'teal', '用完了也能用', '高速流量用完后，上传照常可用，只是自动改走标准通道，速度会变慢。下载、预览、分享本来就不走高速通道，不消耗高速流量，也不受影响。'),
        item('clock', 'amber', '每月重置', `${resetText(t)}自动重置，恢复高速上传。`)),
      foot: [h('button', { class: 'primary', text: '知道了', onclick: () => modalStack[modalStack.length - 1].close() })],
    });
  }
  $('trafficHelp').onclick = trafficHelp;
  $('relayToggle').onchange = (e) => setRelayOff(!e.target.checked);
  function renderTraffic() {
    const t = stats.traffic;
    const st = trafficState();
    const chip = $('trafficChip');
    $('relaySwitch').hidden = !t || !t.configured;
    $('relayToggle').checked = !relay.off;
    $('trafficCard').classList.toggle('relay-off', relay.off);
    chip.textContent = st.chip || '';
    chip.className = `chip ${st.cls || ''}`;
    $('trafficNote').textContent = st.note || '用完后仍可上传，只是速度变慢';
    $('trafficTip').className = `fast-tip ${st.cls === 'ok' ? '' : st.cls || ''}`;
    $('trafficTip').querySelector('i[data-icon]').replaceChildren(iconSvg(st.cls === 'ok' || !st.cls ? 'check' : 'info'));
    $('sideTraffic').hidden = !t || !t.configured;
    if (!t || !t.configured || !t.available) {
      $('trafficLeft').textContent = st.key === 'loading' ? '—' : st.key === 'off' ? '未启用' : '—';
      $('trafficQuota').textContent = '';
      $('trafficBar').style.width = '0%';
      $('trafficUsed').textContent = st.key === 'loading' ? '加载中…' : '上传全部走标准通道';
      trafficRing.set(0);
      trafficLabel.replaceChildren(h('div', null, '—', h('small', { text: '剩余' })));
      $('sideTrafficText').textContent = st.chip || '—';
      $('sideTrafficFoot').textContent = '';
      $('sideTrafficBar').style.width = '0%';
      return;
    }
    const unlimited = !t.quotaBytes;
    const left = unlimited ? 0 : t.remainingBytes;
    const pct = unlimited ? 100 : Math.max(0, Math.min(100, (left / t.quotaBytes) * 100));
    $('trafficLeft').textContent = unlimited ? '不限量' : formatSize(left, true);
    $('trafficQuota').textContent = unlimited ? '' : `/ ${formatSize(t.quotaBytes)}`;
    const fill = $('trafficBar');
    fill.style.width = `${pct.toFixed(2)}%`;
    fill.classList.toggle('warn', !unlimited && pct < 10 && pct > 0);
    fill.classList.toggle('bad', !unlimited && pct <= 0);
    trafficRing.set(pct / 100);
    trafficLabel.replaceChildren(h('div', null, unlimited ? '∞' : `${pctText(pct)}%`, h('small', { text: '剩余' })));
    $('trafficUsed').textContent = `已用 ${formatSize(t.usedBytes)} · ${resetText(t)}重置`;
    $('trafficUsed').title = '按服务器进出双向流量统计';
    $('sideTrafficText').textContent = unlimited ? '不限量' : formatSize(left, true);
    $('sideTrafficFoot').textContent = unlimited ? `本月已用 ${formatSize(t.usedBytes)}` : `剩余 · 共 ${formatSize(t.quotaBytes)}`;
    const bar = $('sideTrafficBar');
    bar.style.width = `${pct.toFixed(1)}%`;
    bar.classList.toggle('warn', !unlimited && pct < 10 && pct > 0);
    bar.classList.toggle('bad', !unlimited && pct <= 0);
  }

  function greeting() {
    const hr = new Date().getHours();
    return hr < 5 ? '夜深了' : hr < 11 ? '早上好' : hr < 13 ? '中午好' : hr < 18 ? '下午好' : '晚上好';
  }
  async function renderHome(force = false) {
    $('helloText').textContent = `${greeting()}，${state.user.username}`;
    $('helloSub').textContent = new Date().toLocaleDateString('zh-CN', { year: 'numeric', month: 'long', day: 'numeric', weekday: 'long' });
    renderStorage();
    renderTraffic();
    loadStats(force);
    const box = $('homeFolders');
    const root = state.root;
    const key = listKey(root, 0);
    const hit = !force && listCache.get(key);
    let data = hit && Date.now() - hit.at < LIST_STALE_MS ? hit.data : null;
    if (!data) {
      if (!state.homeFolders) box.replaceChildren(...Array.from({ length: 6 }, () => h('div', { class: 'skeleton' })));
      try {
        data = await api('GET', `/api/list?${qs(root, { page: '0', pageSize: String(state.pageSize) })}`);
        listCache.set(key, { data, at: Date.now() });
      } catch (e) {
        box.replaceChildren(h('div', { class: 'folder-empty error-text', text: e.message }));
        return;
      }
    }
    state.homeFolders = data.items.filter((i) => i.type === 0).slice(0, 12);
    if (view !== 'home') return;
    if (!state.homeFolders.length) {
      box.replaceChildren(h('div', { class: 'folder-empty' }, '还没有文件夹', can('write') ? h('div', null, h('button', { class: 'small', onclick: () => mkdirIn(state.root) }, icon('folderPlus'), '新建文件夹')) : null));
      return;
    }
    box.replaceChildren(...state.homeFolders.map((f) => h('button', {
      class: 'folder-tile',
      title: f.name,
      onclick: () => { state.stack = [state.root, { ...refOf(f), name: f.name }]; state.page = 0; go('files'); },
    }, h('img', { src: '/icons/folder.svg', alt: '' }), h('span', null, h('b', { text: f.name }), h('small', { text: formatDate(f.createTime) })))));
  }

  async function mkdirIn(dir) {
    const name = await promptText({ title: '新建文件夹', label: '文件夹名称' });
    if (!name) return;
    try {
      await api('POST', '/api/mkdir', { parent: refOf(dir), name });
      toast('已创建');
      if (view === 'files') load(state.page); else renderHome(true);
    } catch (e) { fail(e); }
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
      renderLoading();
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
      renderError(err.message);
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
      if (i > 0) nav.append(h('span', { class: 'sep' }, icon('chevronRight')));
      const last = i === state.stack.length - 1;
      nav.append(h('button', {
        class: last ? 'current' : '',
        text: d.name,
        title: d.name,
        onclick: () => { if (last) return; state.stack = state.stack.slice(0, i + 1); load(0, false, true); },
      }));
    });
    // 路径太长时只显示根目录、省略号和最后两级
    const crumbs = nav.querySelectorAll('button');
    if (crumbs.length > 4) {
      for (let i = 1; i < crumbs.length - 2; i++) { crumbs[i].hidden = true; crumbs[i].previousSibling.hidden = true; }
      crumbs[0].after(h('span', { class: 'sep' }, icon('chevronRight')), h('span', { class: 'sep', text: '…' }));
    }
    $('backBtn').disabled = state.stack.length <= 1;
  }

  function renderPager() {
    $('pageInfo').textContent = state.items.length ? `第 ${state.page + 1} 页 · ${state.items.length} 项` : `第 ${state.page + 1} 页`;
    $('pagePrev').disabled = state.page <= 0 || state.loading;
    $('pageNext').disabled = !state.hasMore || state.loading;
    $('pagePrev').hidden = $('pageNext').hidden = state.page === 0 && !state.hasMore;
  }

  function renderBulk() {
    const n = state.selected.size;
    $('bulkBar').hidden = n === 0;
    $('toolbar').hidden = n > 0;
    $('bulkCount').textContent = `已选 ${n} 项`;
    $('checkAll').checked = n > 0 && n === state.items.length;
    $('checkAll').indeterminate = n > 0 && n < state.items.length;
  }

  const isTouch = () => window.matchMedia('(max-width: 760px)').matches;
  function toggleSel(it, on, el) {
    if (on) state.selected.set(it.id, it); else state.selected.delete(it.id);
    if (el) {
      el.classList.toggle('selected', on);
      const cb = el.querySelector('input[type=checkbox]');
      if (cb) cb.checked = on;
    }
    renderBulk();
  }
  const openItem = (it) => (it.type === 0 ? enter(it) : preview(it));
  const lockBadge = () => h('span', { class: 'lock', title: '受限文件夹' }, icon('lock'), '受限');

  function emptyState() {
    const art = svg('svg', { viewBox: '0 0 140 110', 'aria-hidden': 'true' },
      svg('ellipse', { cx: 70, cy: 98, rx: 50, ry: 6, fill: '#eef0f4' }),
      svg('path', { d: 'M26 30a6 6 0 0 1 6-6h24l8 8h44a6 6 0 0 1 6 6v50a6 6 0 0 1-6 6H32a6 6 0 0 1-6-6z', fill: '#ffd36b' }),
      svg('path', { d: 'M26 44a6 6 0 0 1 6-6h76a6 6 0 0 1 6 6v44a6 6 0 0 1-6 6H32a6 6 0 0 1-6-6z', fill: '#ffe39a' }),
      svg('path', { d: 'M70 54v22M61 63l9-9 9 9', fill: 'none', stroke: '#2f6bff', 'stroke-width': 4, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }),
      svg('circle', { cx: 116, cy: 22, r: 5, fill: '#c9d6ff' }), svg('circle', { cx: 20, cy: 18, r: 3, fill: '#e3dcff' }));
    return h('div', { class: 'empty-state' }, art, h('b', { text: '这里还没有文件' }),
      h('span', { text: can('write') ? '把文件拖到这里，或点击下方按钮上传' : '空文件夹' }),
      can('write') ? h('button', { class: 'primary', onclick: () => $('fileInput').click() }, icon('upload'), '上传文件') : null);
  }

  function rowItem(it) {
    const isDir = it.type === 0;
    const sel = state.selected.has(it.id);
    const row = h('div', { class: `row-item${sel ? ' selected' : ''}`, dataset: { id: it.id } });
    const check = h('input', { type: 'checkbox', 'aria-label': `选择 ${it.name}`, checked: sel, onchange: (e) => toggleSel(it, e.target.checked, row) });
    const ops = h('div', { class: 'ops' });
    if (!isDir) ops.append(iconBtn('download', '下载', () => download(it), 'hov'));
    if (can('share')) ops.append(iconBtn('share', '分享', () => shareDialog([it]), 'hov'));
    const more = iconBtn('more', `更多操作：${it.name}`, () => openMenu(more, itemMenu(it)));
    more.setAttribute('aria-haspopup', 'menu');
    ops.append(more);
    row.append(
      h('label', { class: 'col-check' }, check),
      h('div', { class: 'name-cell' },
        h('img', { src: iconFor(it), alt: '' }),
        h('div', { class: 'name-col' },
          h('button', { class: 'name-btn', text: it.name, title: it.name, onclick: () => openItem(it) }),
          h('div', { class: 'meta', text: isDir ? formatTime(it.createTime) : `${formatSize(it.size)} · ${formatTime(it.createTime)}` })),
        it.restricted ? lockBadge() : null),
      h('div', { class: 'cell-size', text: isDir ? '—' : formatSize(it.size) }),
      h('div', { class: 'cell-time', text: formatTime(it.createTime) }),
      ops);
    // 点击行的空白处：手机上直接打开，电脑上切换选中；双击打开；右键弹出菜单。
    row.addEventListener('click', (e) => {
      if (e.target.closest('button, input, label, a')) return;
      if (isTouch()) openItem(it); else toggleSel(it, !state.selected.has(it.id), row);
    });
    row.addEventListener('dblclick', (e) => { if (!e.target.closest('button, input, label')) openItem(it); });
    row.addEventListener('contextmenu', (e) => { e.preventDefault(); openMenu({ x: e.clientX, y: e.clientY }, itemMenu(it)); });
    return row;
  }

  function gridItem(it) {
    const isDir = it.type === 0;
    const sel = state.selected.has(it.id);
    const el = h('div', { class: `grid-item${sel ? ' selected' : ''}`, title: it.name, tabindex: 0, role: 'button', dataset: { id: it.id } });
    const check = h('input', { type: 'checkbox', class: 'g-check', 'aria-label': `选择 ${it.name}`, checked: sel, onchange: (e) => toggleSel(it, e.target.checked, el) });
    const more = iconBtn('more', `更多操作：${it.name}`, () => openMenu(more, itemMenu(it)), 'g-more');
    el.append(check, more, h('img', { src: iconFor(it), alt: '' }), h('div', { class: 'g-name', text: it.name }),
      h('div', { class: 'g-meta', text: isDir ? formatDate(it.createTime) : formatSize(it.size) }));
    if (it.restricted) el.append(lockBadge());
    el.addEventListener('click', (e) => { if (!e.target.closest('button, input')) openItem(it); });
    el.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target === el) openItem(it); });
    el.addEventListener('contextmenu', (e) => { e.preventDefault(); openMenu({ x: e.clientX, y: e.clientY }, itemMenu(it)); });
    return el;
  }

  function renderLoading() {
    $('rows').className = 'rows';
    $('rows').replaceChildren(h('div', { class: 'loading-rows' }, ...Array.from({ length: 6 }, () => h('div', { class: 'skeleton' }))));
  }
  function renderError(message) {
    $('rows').className = 'rows';
    $('rows').replaceChildren(h('div', { class: 'empty-state' }, icon('warn'), h('b', { text: '加载失败' }), h('span', { class: 'error-text', text: message }),
      h('button', { onclick: () => load(state.page) }, icon('refresh'), '重试')));
  }

  function render() {
    renderCrumbs();
    const grid = state.viewMode === 'grid' && !isTouch(); // 手机上固定用列表
    const box = $('rows');
    box.className = `rows${grid ? ' grid' : ''}`;
    $('listHead').hidden = grid || !state.items.length;
    $('viewList').classList.toggle('active', !grid);
    $('viewGrid').classList.toggle('active', grid);
    box.replaceChildren(...(state.items.length ? state.items.map((it) => (grid ? gridItem(it) : rowItem(it))) : [emptyState()]));
    renderBulk();
    renderPager();
  }

  function itemMenu(it) {
    const isDir = it.type === 0;
    return [
      isDir ? { label: '打开', icon: 'folder', onClick: () => enter(it) } : { label: '预览', icon: 'eye', onClick: () => preview(it) },
      isDir ? { label: '下载文件夹', icon: 'download', onClick: () => packDownload([it]) } : { label: '下载', icon: 'download', onClick: () => download(it) },
      !isDir && { label: '通过服务器下载', icon: 'server', onClick: () => download(it, true) },
      can('share') && { label: '分享 / 链接', icon: 'share', onClick: () => shareDialog([it]) },
      can('write') && '-',
      can('write') && { label: '重命名', icon: 'edit', onClick: () => renameItem(it) },
      can('write') && { label: '移动到…', icon: 'move', onClick: () => moveCopy([it], 'move') },
      can('write') && { label: '复制到…', icon: 'copy', onClick: () => moveCopy([it], 'copy') },
      can('admin') && isDir && { label: '访问权限…', icon: 'lock', onClick: () => aclDialog(it) },
      can('write') && '-',
      can('write') && { label: '删除', icon: 'trash', danger: true, onClick: () => deleteItems([it]) },
    ];
  }

  // ------------------------------------------------------------------ toolbar
  $('reloadBtn').onclick = () => load(state.page);
  $('backBtn').onclick = () => { if (state.stack.length > 1) { state.stack.pop(); load(0, false, true); } };
  $('pagePrev').onclick = () => { if (state.page > 0) load(state.page - 1, false, true); };
  $('pageNext').onclick = () => { if (state.hasMore) load(state.page + 1, false, true); };
  $('pageSize').onchange = () => { state.pageSize = Number($('pageSize').value) || 50; load(0); };
  const setViewMode = (mode) => {
    state.viewMode = mode;
    try { localStorage.setItem('wopan.viewMode', mode); } catch (_) { /* ignore */ }
    render();
  };
  $('viewList').onclick = () => setViewMode('list');
  $('viewGrid').onclick = () => setViewMode('grid');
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
  $('mkdirBtn').onclick = () => mkdirIn(currentDir());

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

  // ---- 下载
  // 电脑版 Chrome / Edge：可以把下载直接写进本地文件夹（File System Access），也用 iframe 触发直链下载。
  const canPickDir = typeof window.showDirectoryPicker === 'function';
  function linkDownload(url, name) {
    const a = h('a', { href: url, rel: 'noreferrer' });
    if (name) a.setAttribute('download', name);
    document.body.append(a);
    a.click();
    a.remove();
  }
  // 直链下载放进一个隐藏的沙箱 iframe（/api/file/download 302 到联通直链），由浏览器存进它的下载文件夹。
  // 不在当前页跳转：连续触发时，后一次跳转会取消前一个还没拿到响应的下载（多选下载只剩最后一个）。
  // 变成下载的 iframe 不会触发 load；触发了 load 说明没有下载成（直链域名被 CSP 拦截或打开的是出错页），改用 fallback。
  function frameDownload(url, fallback) {
    const frame = h('iframe', { hidden: true, sandbox: 'allow-downloads', 'aria-hidden': 'true', tabindex: '-1' });
    frame.addEventListener('load', () => { frame.remove(); fallback(); }, { once: true });
    frame.src = url;
    document.body.append(frame);
    setTimeout(() => frame.remove(), 10 * 60e3);
  }
  function download(it, viaServer = false) {
    if (viaServer) return linkDownload(`/api/file/download?${qs(it, { name: it.name, mode: 'proxy' })}`, it.name);
    const url = `/api/file/download?${qs(it, { name: it.name })}`;
    if (canPickDir) frameDownload(url, () => linkDownload(url));
    else linkDownload(url);
  }

  // 下载位置：可记住一个本地文件夹（句柄存在 IndexedDB，只对这个浏览器有效）。
  const kvStore = (() => {
    let dbp = null;
    const open = () => dbp || (dbp = new Promise((resolve, reject) => {
      const r = indexedDB.open('wopan', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('kv');
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => { dbp = null; reject(r.error); };
    }));
    const run = async (mode, fn) => {
      const db = await open();
      return new Promise((resolve, reject) => {
        const tx = db.transaction('kv', mode);
        const req = fn(tx.objectStore('kv'));
        tx.oncomplete = () => resolve(req.result);
        tx.onerror = tx.onabort = () => reject(tx.error);
      });
    };
    return { get: (k) => run('readonly', (s) => s.get(k)), set: (k, v) => run('readwrite', (s) => s.put(v, k)), del: (k) => run('readwrite', (s) => s.delete(k)) };
  })();
  const dlDir = {
    cache: undefined,
    async get() {
      if (!canPickDir) return null;
      if (this.cache === undefined) {
        try { this.cache = (await kvStore.get('downloadDir')) || null; } catch (_) { this.cache = null; }
      }
      return this.cache;
    },
    async set(handle) {
      this.cache = handle;
      try { await kvStore.set('downloadDir', handle); } catch (_) { /* 存不下时只是下次要重新选 */ }
    },
    async clear() {
      this.cache = null;
      try { await kvStore.del('downloadDir'); } catch (_) { /* ignore */ }
    },
  };
  if (canPickDir) dlDir.get(); // 预读，点击下载时不用再等 IndexedDB
  // requestPermission 需要用户手势：要在点击后立即调用；手势已失效时返回 'prompt'，由调用方再让用户点一次。
  async function dirPermission(handle, ask = true) {
    const opts = { mode: 'readwrite' };
    try {
      const state = await handle.queryPermission(opts);
      if (state === 'granted' || !ask) return state;
      return await handle.requestPermission(opts);
    } catch (e) {
      return e && e.name === 'SecurityError' ? 'prompt' : 'denied';
    }
  }
  const PICK_TIP = '浏览器不允许直接选「下载」「桌面」「文稿」这几个文件夹本身（会提示包含系统文件）。可以在里面点「新建文件夹」建一个，比如「下载 › 猪云」，再选它。';
  let picking = false;
  async function pickDir() {
    if (picking) return null; // 选择框已经开着：连点时不再开第二个
    picking = true;
    try { return await pickDirOnce(); } finally { picking = false; }
  }
  async function pickDirOnce() {
    const saved = await dlDir.get();
    try {
      return await window.showDirectoryPicker({ id: 'wopan-download', mode: 'readwrite', startIn: saved || 'downloads' });
    } catch (e) {
      if (e && e.name === 'AbortError') return null;
      // 记住的文件夹已被删除等情况：startIn 无效，换成从「下载」开始
      if (saved) {
        try { return await window.showDirectoryPicker({ id: 'wopan-download', mode: 'readwrite', startIn: 'downloads' }); } catch (e2) { if (e2 && e2.name === 'AbortError') return null; e = e2; }
      }
      toast(`无法打开文件夹选择：${e.message || e}`, 'error', 6000);
      return null;
    }
  }

  function downloadSettings() {
    if (!canPickDir) {
      const m = modal({
        title: '下载位置',
        body: h('div', { class: 'dl-set' },
          h('p', { text: '文件会保存到浏览器自己的下载文件夹，可以在浏览器的设置里修改这个位置。' }),
          h('p', { class: 'muted', text: '用电脑版 Chrome 或 Edge 打开猪云，可以指定一个文件夹，多选和文件夹下载会直接存进去并保留目录结构。' })),
        foot: [h('button', { class: 'primary', text: '知道了', onclick: () => m.close() })],
      });
      return;
    }
    const where = h('div', { class: 'dl-where' });
    const resetBtn = h('button', { text: '恢复默认' });
    const pickBtn = h('button', { class: 'primary' }, icon('folder'), '选择文件夹…');
    const show = async () => {
      const saved = await dlDir.get();
      where.replaceChildren(
        h('div', { class: 'dl-where-ico' }, icon(saved ? 'folder' : 'download')),
        h('div', { class: 'dl-where-text' },
          h('b', { text: saved ? `文件夹「${saved.name}」` : '浏览器的下载文件夹（默认）' }),
          h('small', { text: saved
            ? '多选下载和文件夹下载会直接存进这里，保留目录结构，已下载过的同名同大小文件会自动跳过。经服务器中转，速度可能比直连慢。单个文件仍按浏览器设置保存。'
            : '单个和多个文件直接从联通下载，保存到浏览器的下载文件夹（位置可在浏览器设置里改）。下载文件夹时会询问保存位置。' })));
      resetBtn.hidden = !saved;
    };
    resetBtn.onclick = async () => { await dlDir.clear(); await show(); toast('已恢复为浏览器的下载文件夹'); };
    pickBtn.onclick = async () => {
      const handle = await pickDir();
      if (!handle) return;
      await dlDir.set(handle);
      await show();
      toast(`以后多选和文件夹下载会存到「${handle.name}」`);
    };
    const m = modal({
      title: '下载位置',
      body: h('div', { class: 'dl-set' }, where, h('p', { class: 'dl-tip muted' }, icon('info'), h('span', { text: PICK_TIP }))),
      foot: [resetBtn, pickBtn, h('button', { text: '完成', onclick: () => m.close() })],
    });
    show();
  }

  // ---- 文件夹 / 多选下载
  // 联通的打包下载（packdown）现在只返回一个空壳 zip（只有文件名、内容 0 字节），所以改在浏览器里逐个下载：
  //  - 电脑版 Chrome / Edge：选一个本地文件夹，按原目录结构逐个写进去（不限大小，同名同大小的文件会跳过，可断点续下）；
  //  - 其他浏览器：在内存里打成 zip（不压缩），限 1 GB 以内。
  const ZIP_MAX_BYTES = 1024 ** 3;
  const safeName = (n) => {
    const v = String(n).replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/[. ]+$/, '');
    return !v || v === '.' || v === '..' ? '_' : v;
  };
  async function collectDownload(items, onProgress) {
    const files = [];
    const dirs = [];
    const walk = async (dir, prefix) => {
      dirs.push(prefix);
      for (let page = 0; page < 1000; page++) {
        const data = await api('GET', `/api/list?${qs(dir, { page: String(page), pageSize: '200' })}`, undefined, { noCapRecovery: true });
        for (const it of data.items || []) {
          if (it.type === 0) await walk(it, `${prefix}${safeName(it.name)}/`);
          else { files.push({ item: it, path: prefix + safeName(it.name) }); onProgress(files.length); }
        }
        if (!data.hasMore) break;
      }
    };
    for (const it of items) {
      if (it.type === 0) await walk(it, `${safeName(it.name)}/`);
      else files.push({ item: it, path: safeName(it.name) });
    }
    return { files, dirs };
  }
  async function fetchFile(url, signal) {
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await fetch(url, { signal, credentials: 'same-origin' });
        if (!res.ok || !res.body) {
          let msg = `HTTP ${res.status}`;
          try { msg = (await res.json()).error || msg; } catch (_) { /* ignore */ }
          throw new Error(msg);
        }
        return res;
      } catch (e) {
        if (signal.aborted || attempt >= 2) throw e;
        await sleep(1500 * (attempt + 1));
      }
    }
  }
  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
    return t;
  })();
  const crc32 = (crc, buf) => { let c = crc ^ 0xffffffff; for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  // 不压缩（store）的 zip；条目 { path, dir?, crc, size, blob }
  function buildZip(entries) {
    const enc = new TextEncoder();
    const d = new Date();
    const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
    const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
    const parts = [];
    const central = [];
    let offset = 0;
    for (const e of entries) {
      const name = enc.encode(e.path);
      const lh = new DataView(new ArrayBuffer(30));
      lh.setUint32(0, 0x04034b50, true); lh.setUint16(4, 20, true); lh.setUint16(6, 0x0800, true); lh.setUint16(8, 0, true);
      lh.setUint16(10, time, true); lh.setUint16(12, date, true); lh.setUint32(14, e.crc || 0, true);
      lh.setUint32(18, e.size || 0, true); lh.setUint32(22, e.size || 0, true); lh.setUint16(26, name.length, true); lh.setUint16(28, 0, true);
      parts.push(lh.buffer, name);
      if (e.blob) parts.push(e.blob);
      const ch = new DataView(new ArrayBuffer(46));
      ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true); ch.setUint16(8, 0x0800, true); ch.setUint16(10, 0, true);
      ch.setUint16(12, time, true); ch.setUint16(14, date, true); ch.setUint32(16, e.crc || 0, true);
      ch.setUint32(20, e.size || 0, true); ch.setUint32(24, e.size || 0, true); ch.setUint16(28, name.length, true);
      ch.setUint32(38, e.dir ? 0x10 : 0, true); ch.setUint32(42, offset, true);
      central.push(ch.buffer, name);
      offset += 30 + name.length + (e.size || 0);
    }
    const cdSize = central.reduce((n, x) => n + x.byteLength, 0);
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true); end.setUint16(8, entries.length, true); end.setUint16(10, entries.length, true);
    end.setUint32(12, cdSize, true); end.setUint32(16, offset, true);
    return new Blob([...parts, ...central, end.buffer], { type: 'application/zip' });
  }

  async function packDownload(items) {
    if (!items.length) return;
    if (items.length === 1 && items[0].type === 1) return download(items[0]);
    const title = items.length === 1 ? items[0].name : `${items[0].name} 等 ${items.length} 项`;
    const flat = items.every((it) => it.type === 1)
      ? items.map((it) => ({ name: it.name, url: `/api/file/download?${qs(it, { name: it.name })}`, proxy: `/api/file/download?${qs(it, { name: it.name, mode: 'proxy' })}` }))
      : null;
    return bulkDownload({
      title,
      flat,
      collect: async (onProgress) => {
        const { files, dirs } = await collectDownload(items, onProgress);
        return { dirs, files: files.map((f) => ({ path: f.path, size: Number(f.item.size) || 0, url: `/api/file/download?${qs(f.item, { name: f.item.name, mode: 'proxy' })}` })) };
      },
    });
  }

  // 通用批量下载：collect(onProgress) 返回 { files: [{ path, size, url }], dirs: ['a/', 'a/b/'] }，url 必须同源（经服务器转发）。
  // flat：选中的只是若干文件（没有目录结构）时给出 [{ name, url（直链跳转）, proxy（经服务器） }]，可直接交给浏览器下载。
  // 保存位置：
  //  - 设置了下载文件夹（电脑版 Chrome / Edge）：写进那个文件夹，保留目录结构；
  //  - 没设置、只有文件：逐个交给浏览器，存进浏览器的下载文件夹（直连联通，最快）；
  //  - 没设置、含文件夹：询问保存位置（可记住），或打包成 zip；其他浏览器只能打包 zip。
  async function bulkDownload({ title, collect, flat = null }) {
    let target = null;
    if (canPickDir) {
      const saved = await dlDir.get();
      if (saved) {
        // 必须紧跟着点击调用（requestPermission 要求用户手势），所以先确认权限再列目录
        target = (await dirPermission(saved)) === 'granted' ? saved : await askDirAccess(saved);
        if (!target) return;
      } else if (flat) {
        return browserDownloads(title, flat);
      } else {
        target = await askSaveDir(title);
        if (!target) return;
        if (target === 'zip') target = null;
      }
    }
    return saveFiles({ title, collect, target });
  }

  // 记住的文件夹没有写入权限（浏览器重启后通常要再允许一次）：让用户点一下按钮授权（用户手势），或换一个文件夹。
  function askDirAccess(saved) {
    return new Promise((resolve) => {
      let done = false;
      const finish = (v) => { done = true; m.close(); resolve(v); };
      const err = h('div', { class: 'error-text' });
      const m = modal({
        title: '允许访问下载文件夹',
        body: h('div', { class: 'dl-set' },
          h('p', { text: `猪云会把文件存进你设置的下载文件夹「${saved.name}」，浏览器需要你再允许一次写入。` }),
          h('p', { class: 'muted', text: '浏览器弹出询问时，选「每次访问时都允许」以后就不用再问了。' }), err),
        foot: [
          h('button', { text: '换个文件夹…', onclick: async () => {
            const handle = await pickDir();
            if (!handle) return;
            await dlDir.set(handle);
            finish(handle);
          } }),
          h('button', { class: 'primary', text: '允许访问', onclick: async () => {
            const state = await dirPermission(saved);
            if (state === 'granted') return finish(saved);
            err.textContent = state === 'denied' ? '浏览器没有允许访问。可以换个文件夹，或在「下载位置」里恢复默认。' : '请再点一次「允许访问」。';
          } }),
        ],
      });
      m.onClose(() => { if (!done) resolve(null); });
    });
  }

  // 下载含文件夹的内容、又没设置下载文件夹时：选一个保存位置（默认记住），或打包成 zip 存进浏览器的下载文件夹。
  function askSaveDir(title) {
    return new Promise((resolve) => {
      let done = false;
      const finish = (v) => { done = true; m.close(); resolve(v); };
      const remember = h('input', { type: 'checkbox', checked: true });
      const m = modal({
        title: `下载：${title}`,
        body: h('div', { class: 'dl-set' },
          h('p', { text: '下载文件夹需要选一个保存位置，会按原来的目录结构逐个存进去（不限大小，中断后再下会跳过已下好的文件）。' }),
          h('p', { class: 'dl-tip muted' }, icon('info'), h('span', { text: PICK_TIP })),
          h('label', { class: 'check-line' }, remember, h('span', { text: '记住这个位置，以后直接下载到这里（可在头像菜单 › 下载位置里修改）' }))),
        foot: [
          h('button', { text: '打包成 zip', title: '存进浏览器的下载文件夹，限 1 GB 以内', onclick: () => finish('zip') }),
          h('button', { class: 'primary' }, icon('folder'), '选择保存位置…'),
        ],
      });
      m.el.querySelector('.modal-foot .primary').onclick = async () => {
        const handle = await pickDir();
        if (!handle) return;
        if (remember.checked) await dlDir.set(handle);
        finish(handle);
      };
      m.onClose(() => { if (!done) resolve(null); });
    });
  }

  // 多个文件交给浏览器逐个下载（每个文件一个 iframe，互不取消）。没能直连下载的文件改为经服务器下载。
  async function browserDownloads(title, files) {
    const fill = h('div', { class: 'up-bar-fill' });
    const line1 = h('div', { class: 'dl-line', text: `正在开始下载 0/${files.length}` });
    const line2 = h('div', { class: 'dl-sub muted', text: '文件会存进浏览器的下载文件夹。浏览器询问「下载多个文件」时，请选「允许」。' });
    const doneBtn = h('button', { text: '取消', onclick: () => m.close() });
    const foot = [doneBtn];
    if (canPickDir) foot.unshift(h('button', { class: 'ghost', text: '下载位置…', onclick: () => { m.close(); downloadSettings(); } }));
    const m = modal({ title: `下载：${title}`, cls: 'dl-modal', body: h('div', null, line1, h('div', { class: 'up-bar' }, fill), line2), foot });
    let closed = false;
    m.onClose(() => { closed = true; });
    let viaServer = 0;
    let started = 0;
    for (const f of files) {
      if (closed) break;
      frameDownload(f.url, () => { viaServer++; linkDownload(f.proxy, f.name.split('/').pop()); });
      started++;
      fill.style.width = `${(started / files.length) * 100}%`;
      line1.textContent = `正在开始下载 ${started}/${files.length}`;
      if (started < files.length) await sleep(300); // 别一下子打出几十个请求
    }
    if (closed) return;
    line1.textContent = `已开始下载 ${started} 个文件`;
    line2.textContent = '可在浏览器的下载列表里查看进度，文件存在浏览器的下载文件夹。没有全部出现时，检查浏览器是否拦截了「下载多个文件」。';
    doneBtn.textContent = '完成';
    doneBtn.className = 'primary';
    setTimeout(() => { if (viaServer && !closed) line2.textContent += ` 其中 ${viaServer} 个改为经服务器下载。`; }, 3000);
  }

  // 本地文件系统错误（英文 DOMException）转成中文说明
  function fsError(e, dirName = '') {
    const dir = dirName ? `「${dirName}」` : '';
    switch (e && e.name) {
      case 'NotFoundError': return `找不到下载文件夹${dir}，可能已被移动、改名或删除。请在「下载位置」里重新选择。`;
      case 'NotAllowedError': case 'SecurityError': return `没有写入下载文件夹${dir}的权限，请重新下载并允许访问，或在「下载位置」里换个文件夹。`;
      case 'QuotaExceededError': return '磁盘空间不足';
      case 'NoModificationAllowedError': case 'InvalidModificationError': case 'InvalidStateError': return '文件被其他程序占用或是只读的';
      case 'TypeMismatchError': return '已有同名的文件或文件夹';
      case 'TypeError':
        if (/fetch|network/i.test(e.message)) return '网络错误';
        if (/name/i.test(e.message)) return '文件名不被系统允许';
        return e.message;
      default: return (e && e.message) || String(e);
    }
  }

  async function saveFiles({ title, collect, target }) {
    const usePicker = !!target;
    const ctl = new AbortController();
    let finished = false;
    const fill = h('div', { class: 'up-bar-fill' });
    const line1 = h('div', { class: 'dl-line', text: '正在读取文件列表…' });
    const where = usePicker && target.name ? `「${target.name}」` : '你选的文件夹';
    const line2 = h('div', { class: 'dl-sub muted', text: usePicker ? `保存到${where}` : '下载完成后打包成 zip 保存' });
    const fails = h('div', { class: 'up-fails', hidden: true });
    const cancelBtn = h('button', { text: '取消', onclick: () => m.close() });
    const m = modal({ title: `下载：${title}`, cls: 'dl-modal', body: h('div', null, line1, h('div', { class: 'up-bar' }, fill), line2, fails), foot: [cancelBtn] });
    m.onClose(() => { if (!finished) ctl.abort(); });
    try {
      const { files, dirs } = await collect((n) => { line1.textContent = `正在读取文件列表…已找到 ${n} 个文件`; });
      if (ctl.signal.aborted) return;
      const total = files.reduce((n, f) => n + (Number(f.size) || 0), 0);
      if (!files.length) throw new Error('文件夹是空的，没有可下载的文件');
      if (!usePicker && total > ZIP_MAX_BYTES) {
        throw new Error(canPickDir
          ? `共 ${formatSize(total)}，超过了 zip 打包的 1 GB 上限。请重新下载并点「选择保存位置」，可直接存成文件夹，不限大小。`
          : `共 ${formatSize(total)}，超过了这个浏览器能打包的 1 GB。请用电脑版 Chrome 或 Edge 下载（可直接存成文件夹，不限大小），或进入文件夹逐个下载。`);
      }
      if (usePicker) {
        // 记住的文件夹可能已被移动或删除
        for await (const _ of target.keys()) break; // 不存在时抛 NotFoundError，下面的 catch 会转成中文说明
      }
      let bytes = 0;
      let done = 0;
      let skipped = 0;
      const failed = [];
      const t0 = Date.now();
      const show = () => {
        const secs = (Date.now() - t0) / 1000;
        const rate = secs > 1 ? bytes / secs : 0;
        fill.style.width = `${total ? Math.min(100, (bytes / total) * 100) : 0}%`;
        line1.textContent = `${done}/${files.length} 个文件 · ${formatSize(bytes)} / ${formatSize(total)}${rate ? ` · ${formatRate(rate)}` : ''}`;
      };
      const ticker = setInterval(show, 500);
      const dirHandles = new Map();
      const dirOf = async (path) => {
        const parts = path.split('/').filter(Boolean);
        let cur = target;
        let key = '';
        for (const p of parts) {
          key += `${p}/`;
          if (!dirHandles.has(key)) dirHandles.set(key, cur.getDirectoryHandle(p, { create: true }));
          cur = await dirHandles.get(key);
        }
        return cur;
      };
      const zipEntries = [];
      if (usePicker) for (const d of dirs) await dirOf(d);
      else for (const d of dirs) zipEntries.push({ path: d, dir: true, size: 0 });
      let next = 0;
      const one = async (f) => {
        const size = Number(f.size) || 0;
        const slash = f.path.lastIndexOf('/');
        const base = f.path.slice(slash + 1);
        if (usePicker) {
          const dir = await dirOf(f.path.slice(0, slash + 1));
          try {
            const old = await (await dir.getFileHandle(base)).getFile();
            if (old.size === size) { bytes += size; skipped++; return; } // 已下过（断点续下）
          } catch (_) { /* 不存在 */ }
          const res = await fetchFile(f.url, ctl.signal);
          const out = await (await dir.getFileHandle(base, { create: true })).createWritable();
          let got = 0;
          try {
            const reader = res.body.getReader();
            for (;;) {
              const { done: end, value } = await reader.read();
              if (end) break;
              await out.write(value);
              got += value.length;
              bytes += value.length;
            }
            await out.close();
          } catch (e) {
            bytes -= got;
            await out.abort().catch(() => {});
            throw e;
          }
        } else {
          const res = await fetchFile(f.url, ctl.signal);
          const reader = res.body.getReader();
          const chunks = [];
          let crc = 0;
          let got = 0;
          try {
            for (;;) {
              const { done: end, value } = await reader.read();
              if (end) break;
              crc = crc32(crc, value);
              chunks.push(value);
              got += value.length;
              bytes += value.length;
            }
          } catch (e) { bytes -= got; throw e; }
          zipEntries.push({ path: f.path, crc, size: got, blob: new Blob(chunks) });
        }
      };
      const worker = async () => {
        while (next < files.length && !ctl.signal.aborted) {
          const f = files[next++];
          try { await one(f); done++; } catch (e) {
            if (ctl.signal.aborted) return;
            failed.push(`${f.path}：${fsError(e)}`);
          }
        }
      };
      try {
        await Promise.all(Array.from({ length: Math.min(3, files.length) }, worker));
      } finally {
        clearInterval(ticker);
      }
      if (ctl.signal.aborted) return;
      show();
      if (!usePicker && done) {
        line2.textContent = '正在打包…';
        const blob = buildZip(zipEntries);
        const url = URL.createObjectURL(blob);
        const a = h('a', { href: url, download: `${safeName(title)}.zip` });
        document.body.append(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 60e3);
      }
      finished = true;
      fill.style.width = '100%';
      const took = formatDuration((Date.now() - t0) / 1000);
      line2.textContent = failed.length
        ? `完成 ${done} 个，${failed.length} 个失败（可再点一次下载${usePicker ? '，已下好的会自动跳过' : ''}）`
        : `全部完成 · 用时 ${took}${skipped ? ` · ${skipped} 个已存在，已跳过` : ''}${usePicker ? ` · 已保存到${where}` : ''}`;
      if (failed.length) {
        fails.hidden = false;
        fails.replaceChildren(...failed.slice(0, 20).map((t) => h('div', { text: t })), failed.length > 20 ? h('div', { text: `…还有 ${failed.length - 20} 个` }) : null);
      }
      cancelBtn.textContent = '完成';
      cancelBtn.className = 'primary';
    } catch (e) {
      if (ctl.signal.aborted) return;
      finished = true;
      line1.textContent = '下载失败';
      line2.textContent = fsError(e, usePicker ? target.name : '');
      if (usePicker && canPickDir && e && /^(NotFoundError|NotAllowedError|SecurityError)$/.test(e.name)) m.el.querySelector('.modal-foot').prepend(h('button', { text: '下载位置…', onclick: () => { m.close(); downloadSettings(); } }));
      fill.style.width = '0%';
      cancelBtn.textContent = '关闭';
    }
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
          if (i) crumbs.append(h('span', { class: 'sep' }, icon('chevronRight')));
          crumbs.append(h('button', { class: i === stack.length - 1 ? 'current' : '', text: d.name, onclick: () => { stack.splice(i + 1); refresh(); } }));
        });
        list.replaceChildren(h('div', { class: 'empty', text: '加载中…' }));
        try {
          const top = stack[stack.length - 1];
          const data = await api('GET', `/api/list?${qs(top, { page: '0', pageSize: '200' })}`);
          const dirs = data.items.filter((i) => i.type === 0 && !exclude.has(i.id));
          list.replaceChildren(...(dirs.length ? dirs.map((d) => h('button', { onclick: () => { stack.push({ ...refOf(d), name: d.name }); refresh(); } }, h('img', { src: '/icons/folder.svg', alt: '' }), d.name)) : [h('div', { class: 'empty', text: '没有子文件夹' })]));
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
  const uploads = { singles: new Set(), groups: new Set(), queue: [], active: 0, max: 3, reloadTimer: null, running: new Set(), activeTasks: new Set(), connRate: savedRate > 16 * 1024 && savedRate < 64 * 1024 * 1024 ? savedRate : 0.2 * 1024 * 1024 };
  // 单个文件同时上传的分片数，以及所有文件合计同时在传的分片上限。
  // 实测：每个分片单连接约 0.3 MB/s，9 路并发时单片耗时不变，云盘也接受乱序分片。
  // Worker 并发：有中转时 8 片；中转不可用（未配置、暂停、流量用完）时全走 Worker，提高到 12 片。
  const PART_CONCURRENCY = 12;
  const WORKER_SLOTS_WITH_RELAY = 8;
  const WORKER_SLOTS_ALONE = 12;
  // 上传中转（可选）：服务器到云盘快得多。每个浏览器最多同时 RELAY_SLOTS 个分片走中转。
  // relay.rate 为实测的中转单连接速度（字节/秒）。暂停状态记在本机，刷新页面后仍然有效。
  const RELAY_SLOTS = 6;
  const RELAY_DOWN_KEY = 'wopan.relayDown.v2'; // v2：旧规则（按单连接速度判「太慢/限速」）留下的暂停全部作废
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
  const RELAY_OFF_KEY = 'wopan.relayOff';
  relay.off = (() => { try { return localStorage.getItem(RELAY_OFF_KEY) === '1'; } catch (_) { return false; } })();
  const relayUp = (url) => !!url && !relay.off && Date.now() >= relay.downUntil;
  // 用户手动开关高速通道（只对本浏览器生效）。关掉时正在传的中转分片传完为止，之后的分片全走标准通道。
  function setRelayOff(off) {
    relay.off = off;
    try { if (off) localStorage.setItem(RELAY_OFF_KEY, '1'); else localStorage.removeItem(RELAY_OFF_KEY); } catch (_) { /* ignore */ }
    $('relayToggle').checked = !off;
    renderTraffic();
    if (!off) relayWake();
    toast(off ? '已关闭高速通道，上传全部走标准通道' : '已开启高速通道');
  }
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
  // 中转名额空出来时立即唤醒等待的分片（不用干等轮询间隔，小文件多时差别明显）
  const relayWaiters = new Set();
  const relayWait = (ms = 300) => new Promise((resolve) => {
    const done = () => { clearTimeout(t); relayWaiters.delete(done); resolve(); };
    const t = setTimeout(done, ms);
    relayWaiters.add(done);
  });
  const relayWake = () => { for (const f of [...relayWaiters]) f(); };
  // 所有文件正在走中转的分片：判断「中转线路慢」要看合计速度，而不是单个连接——
  // 多个文件同时传时，本机上行带宽被很多连接分摊，单个连接慢不代表中转有问题。
  const liveCopies = new Set(); // 所有文件正在传的分片（两个通道）
  const copyRate = (c, now = Date.now()) => c.loaded / Math.max(1, (now - c.sentAt) / 1000);
  // 所有正在上传的文件里还没开始传的分片：用来估算「排队等中转」要多久
  const pendingParts = new Set();
  const relayBacklogBytes = () => {
    let n = 0;
    for (const p of pendingParts) for (const i of p.queue) n += p.partBytes(i);
    return n;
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

  // ------------------------------------------------------------------ 传输列表 UI
  // 双通道动画：上方是高速通道（中转），下方是标准通道（Worker），两条通道里流动的光点速度跟随实时速度。
  const flows = new Set();
  let flowRaf = 0;
  let flowLast = 0;
  function flowTick(t) {
    const dt = flowLast ? Math.min(0.1, (t - flowLast) / 1000) : 0;
    flowLast = t;
    for (const f of flows) f.step(dt);
    flowRaf = flows.size && !$('uploadPanel').hidden && !document.hidden ? requestAnimationFrame(flowTick) : 0;
    if (!flowRaf) flowLast = 0;
  }
  const kickFlows = () => { if (!flowRaf && flows.size && !$('uploadPanel').hidden && !document.hidden) flowRaf = requestAnimationFrame(flowTick); };
  document.addEventListener('visibilitychange', kickFlows);
  // 光点速度（路径单位/秒，整条通道约 300）：对数映射，慢速也看得出在动，快速时明显更快。
  const laneSpeed = (bps) => (bps > 0 ? 34 + 58 * Math.log2(1 + bps / 1048576) : 0);

  function makeFlow() {
    const id = `fl${++svgUid}`;
    const FAST = 'M41 42C78 42 86 18 124 18H236C274 18 282 42 319 42';
    const STD = 'M41 42C78 42 86 66 124 66H236C274 66 282 42 319 42';
    const lane = (d, cls, extra = {}) => svg('path', { d, class: cls, pathLength: 300, ...extra });
    const grad = `url(#${id})`;
    const fastFlow = lane(FAST, 'lane-flow lane-fast', { stroke: grad });
    const stdFlow = lane(STD, 'lane-flow lane-std');
    const comet = lane(FAST, 'comet');
    const fastLabel = svg('text', { x: 128, y: 37, class: 'lane-label fast' }, '高速通道');
    const fastRate = svg('text', { x: 176, y: 37, class: 'lane-rate' });
    const stdLabel = svg('text', { x: 128, y: 54, class: 'lane-label std' }, '标准通道');
    const stdRate = svg('text', { x: 176, y: 54, class: 'lane-rate' });
    const sparks = [[-10, -6], [10, -7], [1, -12]].map(([dx, dy]) => {
      const c = svg('circle', { cx: 180, cy: 18, r: 1.7, class: 'spark' });
      c.style.setProperty('--dx', `${dx}px`);
      c.style.setProperty('--dy', `${dy}px`);
      return c;
    });
    const el = svg('svg', { viewBox: '0 0 360 84', 'aria-hidden': 'true' },
      svg('defs', null, svg('linearGradient', { id, gradientUnits: 'userSpaceOnUse', x1: 41, y1: 0, x2: 319, y2: 0 },
        svg('stop', { offset: 0, 'stop-color': '#2f6bff' }), svg('stop', { offset: 0.5, 'stop-color': '#7b5cff' }), svg('stop', { offset: 1, 'stop-color': '#2f6bff' }))),
      lane(FAST, 'lane-track'), lane(STD, 'lane-track'),
      lane(FAST, 'lane-glow lane-glow-fast', { stroke: grad }),
      fastFlow, comet, stdFlow,
      fastLabel, fastRate, stdLabel, stdRate,
      svg('circle', { cx: 26, cy: 42, r: 15, class: 'node' }),
      svg('path', { d: 'M26 48V36.5M21.5 41 26 36.5 30.5 41', class: 'node-glyph' }),
      svg('circle', { cx: 334, cy: 42, r: 15, class: 'dest-ring' }),
      svg('circle', { cx: 334, cy: 42, r: 15, class: 'node' }),
      svg('path', { d: 'M327.6 47h12.2a4 4 0 0 0 .4-7.98 5.6 5.6 0 0 0-10.8-1.2A4.6 4.6 0 0 0 327.6 47z', class: 'node-glyph' }),
      svg('g', { class: 'badge-fast' }, svg('circle', { cx: 180, cy: 18, r: 10, fill: grad }),
        svg('path', { d: 'M181.6 11.2 175.4 19.2h4.3l-1 6.1 6.2-8.1h-4.4z', class: 'bolt', fill: '#ffb21a' })),
      ...sparks,
      svg('g', { class: 'badge-std' }, svg('circle', { cx: 180, cy: 66, r: 8 }),
        svg('path', { d: 'M176 66h8M180 62c1.6 1.2 1.6 6.8 0 8M180 62c-1.6 1.2-1.6 6.8 0 8', fill: 'none', stroke: '#fff', 'stroke-width': 1.2, 'stroke-linecap': 'round' }),
        svg('circle', { cx: 180, cy: 66, r: 4, fill: 'none', stroke: '#fff', 'stroke-width': 1.2 })));
    const box = h('div', { class: 'flow fast-off std-idle' }, el);
    const sp = { fast: 0, std: 0, tf: 0, ts: 0, of: 0, os: 0, oc: 0 };
    const f = {
      el: box,
      step(dt) {
        const k = Math.min(1, dt * 2.5);
        sp.fast += (sp.tf - sp.fast) * k;
        sp.std += (sp.ts - sp.std) * k;
        sp.of = (sp.of - sp.fast * dt) % 22;
        sp.os = (sp.os - sp.std * dt) % 11.1;
        if (sp.fast > 1) sp.oc = (sp.oc - sp.fast * 2.4 * dt) % 518;
        fastFlow.setAttribute('stroke-dashoffset', sp.of.toFixed(2));
        stdFlow.setAttribute('stroke-dashoffset', sp.os.toFixed(2));
        comet.setAttribute('stroke-dashoffset', sp.oc.toFixed(2));
      },
      update({ fastOn, fastLabelText, fastBps, fastText, stdBps, stdText }) {
        sp.tf = fastOn ? Math.max(laneSpeed(fastBps), 24) : 0;
        sp.ts = laneSpeed(stdBps) || 12;
        box.classList.toggle('fast-on', !!fastOn && fastBps > 0);
        box.classList.toggle('fast-off', !fastOn);
        box.classList.toggle('std-idle', !(stdBps > 0));
        fastLabel.textContent = fastLabelText;
        fastRate.textContent = fastText || '';
        stdRate.textContent = stdText || '';
      },
      pulse() { box.classList.remove('pulse'); void box.getBoundingClientRect(); box.classList.add('pulse'); },
      start() { flows.add(f); kickFlows(); },
      stop() { flows.delete(f); },
    };
    return f;
  }

  const headRing = makeRing({ size: 40, stroke: 4, bolt: true });
  const pillRing = makeRing({ size: 34, stroke: 3.5, bolt: true });
  $('xferRing').append(headRing.el);
  $('pillRing').append(pillRing.el);
  const tabBadge = h('span', { class: 'dot-badge', hidden: true });
  $('tabTransfer').append(tabBadge);
  let panelOpen = false;
  function openPanel() {
    panelOpen = true;
    $('uploadPanel').hidden = false;
    $('xferPill').hidden = true;
    kickFlows();
    updateSummary();
  }
  function closePanel() {
    panelOpen = false;
    $('uploadPanel').hidden = true;
    updateSummary();
  }
  const togglePanel = () => (panelOpen ? closePanel() : openPanel());

  function doneCheck() {
    return svg('svg', { viewBox: '0 0 24 24', class: 'up-done-ico', fill: 'none', stroke: 'currentColor', 'stroke-width': 2.6, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-label': '已完成' },
      svg('path', { d: 'M5 12.5l4.5 4.5L19 7.5' }));
  }
  const dismissBtn = (el) => iconBtn('x', '移除', () => { el.remove(); updateSummary(); }, 'small');

  function buildTaskUi(task) {
    const { file, dir } = task;
    task.pct = h('span', { class: 'up-pct' });
    task.sub = h('div', { class: 'up-sub', text: `${formatSize(file.size)} → ${dir.name}` });
    task.status = h('div', { class: 'up-status', text: '等待中' });
    task.actions = h('div', { class: 'up-actions' });
    task.bar = h('div', { class: 'up-bar-fill' });
    task.flow = makeFlow();
    task.legend = h('div', { class: 'up-legend' });
    task.el = h('div', { class: 'up-item waiting' },
      h('div', { class: 'up-top' },
        h('img', { src: iconFor({ type: 1, name: file.name }), alt: '' }),
        h('div', { class: 'up-info' }, h('div', { class: 'up-name', text: file.name, title: file.name }), task.sub),
        task.pct, task.actions),
      task.flow.el, task.legend,
      h('div', { class: 'up-bar' }, task.bar),
      task.status);
  }

  // 文件夹里的单个文件不单独显示卡片：界面元素不挂到页面上，进度汇总到文件夹卡片。
  function buildMemberUi(task) {
    const div = () => h('div');
    Object.assign(task, { pct: div(), sub: div(), status: div(), actions: div(), bar: div(), legend: div(), el: div() });
    task.flow = {
      el: div(), state: null,
      start() {}, stop() {},
      update(o) { this.state = o; },
      pulse() { task.group.flow.pulse(); },
    };
  }

  // ---- 暂停 / 继续：正在传的立即中止（已完成的分片保留，继续时从断点接着传），排队的移出队列。
  function pauseTask(task) {
    if (task.done || task.cancelled || task.paused) return false;
    task.paused = true;
    uploads.queue = uploads.queue.filter((t) => t !== task);
    for (const x of task.xhrs) x.abort();
    task.live = null;
    return true;
  }
  function resumeTask(task, front = false) {
    if (!task.paused) return false;
    Object.assign(task, { paused: false, failed: false, xhrs: new Set() });
    if (front) uploads.queue.unshift(task); else uploads.queue.push(task);
    return true;
  }
  const setBtnIcon = (btn, name, label) => { btn.replaceChildren(icon(name)); btn.title = label; btn.setAttribute('aria-label', label); };
  function pausedText(task) {
    const rec = task.fp ? resumeStore.get(task.fp) : null;
    return `已暂停${rec && rec.done.length ? `，已完成 ${rec.done.length}/${rec.totalPart} 片` : ''}，继续后从断点接着传`;
  }
  function toggleSingle(task) {
    if (task.paused) {
      resumeTask(task, true);
      setTask(task, '等待中', 'waiting');
      setBtnIcon(task.pauseBtn, 'pause', '暂停');
      pumpUploads();
    } else if (pauseTask(task)) {
      setTask(task, pausedText(task), 'paused');
      task.pct.textContent = '';
      setBtnIcon(task.pauseBtn, 'play', '继续');
      updateSummary();
    }
  }

  function enqueueUploads(fileList, opts = {}) {
    if (!can('write')) return toast('没有上传权限', 'error');
    const files = Array.from(fileList || []).filter((f) => f && f.size >= 0);
    if (!files.length) return;
    const dir = opts.dir ? { ...opts.dir } : { ...uploadDir() };
    for (const file of files) {
      const task = { file, dir, fp: opts.fp || null, xhrs: new Set(), cancelled: false, failed: false, done: false, live: null };
      buildTaskUi(task);
      const cancel = iconBtn('x', '取消', () => {
        task.cancelled = true;
        task.paused = false;
        uploads.queue = uploads.queue.filter((t) => t !== task);
        for (const x of task.xhrs) x.abort();
        // 主动取消 = 放弃已上传的进度；但同一文件正在别的标签页传时，那条记录归那边用，不能删
        if (task.fp && !heldElsewhere().has(task.fp)) resumeStore.del(task.fp);
        if (!task.done) { setTask(task, '已取消', 'error'); task.el.classList.add('cancelled'); task.pct.textContent = ''; }
        task.actions.replaceChildren(dismissBtn(task.el));
        updateSummary();
      }, 'small');
      task.pauseBtn = iconBtn('pause', '暂停', () => toggleSingle(task), 'small');
      task.actions.append(task.pauseBtn, cancel);
      $('uploadList').prepend(task.el);
      uploads.singles.add(task);
      uploads.queue.push(task);
    }
    openPanel();
    pumpUploads();
  }

  // ------------------------------------------------------------------ folder upload
  // 系统自动生成的文件，上传没有意义
  const JUNK = /^(\.DS_Store|Thumbs\.db|desktop\.ini|\._.*)$/i;

  // 拖放：必须在 drop 事件里同步取出 entry，之后再异步遍历。
  function entriesOf(dt) {
    const items = Array.from((dt && dt.items) || []).filter((it) => it.kind === 'file');
    const entries = items.map((it) => (it.webkitGetAsEntry ? it.webkitGetAsEntry() : null));
    if (!entries.length || entries.some((e) => !e)) return null; // 不支持 entry 的浏览器：退回普通文件列表
    return entries;
  }
  async function walkEntries(entries, onProgress) {
    const out = [];
    const fileOf = (entry) => new Promise((resolve) => entry.file(resolve, () => resolve(null)));
    const readAll = async (dirEntry) => {
      const reader = dirEntry.createReader();
      const all = [];
      for (;;) { // readEntries 每次最多返回约 100 个，要读到空为止
        const batch = await new Promise((resolve) => reader.readEntries(resolve, () => resolve([])));
        if (!batch.length) return all;
        all.push(...batch);
      }
    };
    const visit = async (entry, prefix) => {
      if (entry.isFile) {
        const f = await fileOf(entry);
        if (f) { out.push({ file: f, path: prefix + entry.name }); if (out.length % 200 === 0) onProgress(out.length); }
      } else if (entry.isDirectory) {
        const kids = await readAll(entry);
        if (!kids.length) out.push({ file: null, path: `${prefix}${entry.name}/` }); // 空文件夹也建出来
        for (const k of kids) await visit(k, `${prefix}${entry.name}/`);
      }
    };
    for (const e of entries) await visit(e, '');
    return out;
  }

  // 拖进来的东西：散文件走原来的流程，每个顶层文件夹合成一个文件夹任务。
  async function enqueueDropped(entries) {
    if (!can('write')) return toast('没有上传权限', 'error');
    const target = { ...uploadDir() };
    let t = null;
    const scanning = setTimeout(() => { t = toast('正在读取文件夹…', 'info', 60000); }, 400);
    let list;
    try {
      list = await walkEntries(entries, (n) => { const sp = t && t.querySelector('span'); if (sp) sp.textContent = `正在读取文件夹… 已找到 ${n} 个文件`; });
    } finally {
      clearTimeout(scanning);
      if (t) t.remove();
    }
    enqueueTree(list, target);
  }
  function enqueueTree(list, target) {
    const loose = [];
    const groups = new Map();
    for (const it of list) {
      const i = it.path.indexOf('/');
      if (i < 0) { if (it.file) loose.push(it.file); continue; }
      const top = it.path.slice(0, i);
      if (!groups.has(top)) groups.set(top, []);
      groups.get(top).push(it);
    }
    if (loose.length) enqueueUploads(loose, { dir: target });
    for (const [name, items] of groups) startFolderUpload(name, items, target);
  }

  function startFolderUpload(name, items, target) {
    const files = [];
    let skippedEmpty = 0;
    let skippedJunk = 0;
    const dirPaths = new Set([name]);
    for (const it of items) {
      const parts = it.path.split('/').filter(Boolean);
      const isDir = !it.file;
      for (let k = 1; k < (isDir ? parts.length + 1 : parts.length); k++) dirPaths.add(parts.slice(0, k).join('/'));
      if (isDir) continue;
      if (JUNK.test(it.file.name)) { skippedJunk++; continue; }
      if (it.file.size === 0) { skippedEmpty++; continue; } // 联通云盘拒收空文件
      files.push({ file: it.file, dirPath: parts.slice(0, -1).join('/') });
    }
    const totalBytes = files.reduce((a, f) => a + f.file.size, 0);
    const g = {
      name, target, files, totalBytes, tasks: [], dirs: new Map(), dirPaths, dirTotal: dirPaths.size, dirDone: 0,
      doneFiles: 0, doneBytes: 0, startBytes: 0, failed: new Set(), cancelled: false, finished: false, started: Date.now(),
      skipped: { empty: skippedEmpty, junk: skippedJunk }, hist: [],
      order: FOLDER_ORDERS.some((o) => o[0] === savedOrder()) ? savedOrder() : 'default', paused: false,
    };
    uploads.groups.add(g);
    // 卡片
    g.pct = h('span', { class: 'up-pct' });
    g.sub = h('div', { class: 'up-sub', text: `${files.length} 个文件 · ${formatSize(totalBytes)} → ${target.name}` });
    g.status = h('div', { class: 'up-status', text: '正在创建文件夹…' });
    g.actions = h('div', { class: 'up-actions' });
    g.bar = h('div', { class: 'up-bar-fill' });
    g.flow = makeFlow();
    g.legend = h('div', { class: 'up-legend' });
    g.failBox = h('div', { class: 'up-fails', hidden: true });
    g.orderBox = h('div', { class: 'order-seg', role: 'group', 'aria-label': '上传顺序' });
    g.el = h('div', { class: 'up-item group waiting' },
      h('div', { class: 'up-top' },
        h('img', { src: '/icons/folder.svg', alt: '' }),
        h('div', { class: 'up-info' }, h('div', { class: 'up-name', text: name, title: name }), g.sub),
        g.pct, g.actions),
      files.length > 1 ? h('div', { class: 'order-row' }, h('span', { class: 'muted', text: '上传顺序' }), g.orderBox) : null,
      g.flow.el, g.legend,
      h('div', { class: 'up-bar' }, g.bar),
      g.status, g.failBox);
    renderOrder(g);
    g.pauseBtn = iconBtn('pause', '暂停', () => (g.paused ? resumeGroup(g) : pauseGroup(g)), 'small');
    g.actions.append(g.pauseBtn, iconBtn('x', '全部取消', () => cancelGroup(g), 'small'));
    $('uploadList').prepend(g.el);
    openPanel();
    g.ticker = setInterval(() => renderGroup(g), 1000);
    prepareGroup(g).catch((e) => {
      if (g.cancelled) return;
      finishGroup(g, `创建文件夹失败：${e.message || e}`);
    });
  }

  // 按层级逐级建目录（同一层并行几个），建好后把文件放进上传队列。
  async function prepareGroup(g) {
    const byDepth = new Map();
    for (const p of g.dirPaths) {
      const d = p.split('/').length;
      if (!byDepth.has(d)) byDepth.set(d, []);
      byDepth.get(d).push(p);
    }
    g.dirTotal = [...byDepth.values()].reduce((a, v) => a + v.length, 0);
    g.el.className = 'up-item group uploading';
    for (const d of [...byDepth.keys()].sort((a, b) => a - b)) {
      const paths = byDepth.get(d);
      for (let k = 0; k < paths.length; k += 4) {
        await Promise.all(paths.slice(k, k + 4).map(async (p) => {
          if (g.cancelled) return;
          const i = p.lastIndexOf('/');
          const parent = i < 0 ? g.target : g.dirs.get(p.slice(0, i));
          const res = await api('POST', '/api/mkdir', { parent: refOf(parent), name: p.slice(i + 1), ensure: true });
          g.dirs.set(p, { ...refOf(res.folder), name: res.folder.name });
          g.dirDone++;
          renderGroup(g);
        }));
        if (g.cancelled) return;
      }
      if (d === 1 && view === 'files' && currentDir() && currentDir().id === g.target.id) load(state.page); // 顶层文件夹出现在列表里
    }
    if (!g.files.length) return finishGroup(g);
    g.files.forEach((f, idx) => {
      const task = { file: f.file, dir: g.dirs.get(f.dirPath), group: g, idx, fp: null, xhrs: new Set(), cancelled: false, failed: false, done: false, live: null, paused: g.paused };
      buildMemberUi(task);
      g.tasks.push(task);
    });
    if (!g.paused) uploads.queue.push(...sortMembers(g, g.tasks));
    renderGroup(g);
    pumpUploads();
  }

  function groupNumbers(g) {
    let bytes = g.doneBytes;
    let rate = 0;
    let fast = 0;
    let std = 0;
    let fastOn = false;
    let relayKnown = false;
    const now = [];
    for (const t of g.tasks) {
      if (t.done || t.cancelled || !uploads.activeTasks.has(t)) continue;
      if (t.live) { bytes += t.live.bytes; rate += t.live.rate; }
      const st = t.flow.state;
      if (st) { fast += st.fastBps || 0; std += st.stdBps || 0; fastOn = fastOn || st.fastOn; relayKnown = relayKnown || !/未启用/.test(st.fastLabelText || ''); }
      now.push(t.file.name);
    }
    return { bytes, rate, fast, std, fastOn, relayKnown, now };
  }

  function renderGroup(g) {
    if (g.finished) return;
    if (g.paused) {
      const doneBytes = g.doneBytes + g.tasks.filter((t) => !t.done && t.fp).reduce((a, t) => {
        const rec = resumeStore.get(t.fp);
        return a + (rec ? Math.min(t.file.size, rec.done.length * rec.partSize) : 0);
      }, 0);
      g.flow.stop();
      g.sub.textContent = `${g.doneFiles}/${g.files.length} 个文件 · ${formatSize(doneBytes)} / ${formatSize(g.totalBytes)}`;
      g.pct.textContent = '';
      g.legend.replaceChildren();
      g.status.textContent = '已暂停，继续后从断点接着传';
      renderFails(g);
      return;
    }
    if (g.dirDone < g.dirTotal && !g.tasks.length) {
      g.status.textContent = `正在创建文件夹 ${g.dirDone}/${g.dirTotal}…`;
      return;
    }
    const n = groupNumbers(g);
    const pct = g.totalBytes ? Math.min(99, (n.bytes / g.totalBytes) * 100) : 0;
    const secs = (Date.now() - g.started) / 1000;
    g.bar.style.width = `${pct.toFixed(1)}%`;
    g.pct.textContent = `${pct.toFixed(0)}%`;
    g.sub.textContent = `${g.doneFiles}/${g.files.length} 个文件 · ${formatSize(n.bytes)} / ${formatSize(g.totalBytes)}${n.rate > 0 ? ` · ${formatRate(n.rate)} · 剩余 ${formatDuration((g.totalBytes - n.bytes) / n.rate)}` : ''}`;
    if (n.now.length) {
      g.flow.start();
      g.flow.update({
        fastOn: n.fastOn,
        fastLabelText: !relay.configured ? '高速通道 · 未启用' : n.fastOn ? '高速通道' : '高速通道 · 暂停',
        fastBps: n.fast, fastText: n.fastOn && secs >= 1 ? formatRate(n.fast) : '',
        stdBps: n.std, stdText: secs >= 1 ? formatRate(n.std) : '',
      });
    } else g.flow.stop();
    g.legend.replaceChildren(n.now.length
      ? h('span', { class: 'muted up-now', text: `正在传 ${n.now.length} 个：${n.now.slice(0, 3).join('、')}${n.now.length > 3 ? ' 等' : ''}` })
      : h('span', { class: 'muted', text: g.failed.size ? '' : '排队中…' }));
    g.status.textContent = '';
    renderFails(g);
  }

  function renderFails(g) {
    if (!g.failed.size) { g.failBox.hidden = true; return; }
    const names = [...g.failed].map((t) => `${t.file.name}：${t.err || '上传失败'}`);
    const retry = h('button', { class: 'small primary' }, icon('refresh'), '全部重试');
    retry.onclick = () => retryGroup(g);
    g.failBox.hidden = false;
    g.failBox.replaceChildren(
      h('div', { class: 'fail-head' }, h('span', { text: `${g.failed.size} 个文件没传上` }), retry),
      h('ul', null, ...names.slice(0, 50).map((t) => h('li', { text: t, title: t }))));
  }

  function groupTaskSettled(task) {
    const g = task.group;
    if (g.finished) return;
    if (task.done) { g.doneFiles++; g.doneBytes += task.file.size; g.failed.delete(task); }
    const pending = g.tasks.some((t) => !t.done && !t.cancelled && !g.failed.has(t));
    if (!pending) finishGroup(g); else renderGroup(g);
  }

  function finishGroup(g, error) {
    clearInterval(g.ticker);
    g.flow.stop();
    g.finished = true;
    const took = (Date.now() - g.started) / 1000;
    const skipped = [g.skipped.empty ? `跳过 ${g.skipped.empty} 个空文件` : '', g.skipped.junk ? `忽略 ${g.skipped.junk} 个系统文件` : ''].filter(Boolean).join('，');
    g.legend.replaceChildren();
    g.pct.textContent = '';
    if (error || g.failed.size) {
      g.el.className = 'up-item group error';
      g.status.textContent = error || `已完成 ${g.doneFiles}/${g.files.length} 个文件${skipped ? `；${skipped}` : ''}`;
      g.sub.textContent = `${g.files.length} 个文件 · ${formatSize(g.totalBytes)} → ${g.target.name}`;
      renderFails(g);
    } else if (g.cancelled) {
      g.el.className = 'up-item group error cancelled';
      if (g.orderBox.parentNode) g.orderBox.parentNode.remove();
      g.status.textContent = `已取消（已完成 ${g.doneFiles}/${g.files.length} 个文件）`;
    } else {
      g.el.className = 'up-item group done';
      g.bar.style.width = '100%';
      g.sub.textContent = `${g.files.length} 个文件 · ${formatSize(g.totalBytes)} → ${g.target.name}`;
      const sent = g.totalBytes - g.startBytes;
      if (g.orderBox.parentNode) g.orderBox.parentNode.remove();
      g.status.textContent = `已完成 · 用时 ${formatDuration(took)}${sent ? ` · 平均 ${formatRate(sent / Math.max(1, took))}` : ''}${skipped ? ` · ${skipped}` : ''}`;
      g.failBox.hidden = true;
    }
    g.actions.replaceChildren(dismissBtn(g.el));
    if (view === 'files' && currentDir() && [g.target.id, ...[...g.dirs.values()].map((d) => d.id)].includes(currentDir().id)) load(state.page);
    updateSummary();
  }

  function retryGroup(g) {
    const again = [...g.failed];
    g.failed.clear();
    g.finished = false;
    g.started = Date.now();
    g.doneBytes = g.tasks.filter((t) => t.done).reduce((a, t) => a + t.file.size, 0);
    g.startBytes = g.doneBytes;
    g.el.className = 'up-item group uploading';
    g.paused = false;
    setBtnIcon(g.pauseBtn, 'pause', '暂停');
    g.actions.replaceChildren(g.pauseBtn, iconBtn('x', '全部取消', () => cancelGroup(g), 'small'));
    clearInterval(g.ticker);
    g.ticker = setInterval(() => renderGroup(g), 1000);
    for (const t of again) {
      Object.assign(t, { cancelled: false, failed: false, done: false, xhrs: new Set(), err: '' });
      uploads.queue.push(t);
    }
    renderGroup(g);
    pumpUploads();
  }

  // ---- 文件夹：暂停 / 继续 / 上传顺序
  const FOLDER_ORDERS = [['default', '默认'], ['small', '小的优先'], ['large', '大的优先']];
  const savedOrder = () => { try { return localStorage.getItem('wopan.folderOrder') || 'default'; } catch (_) { return 'default'; } };
  function sortMembers(g, tasks) {
    const list = [...tasks];
    if (g.order === 'small') list.sort((a, b) => a.file.size - b.file.size || a.idx - b.idx);
    else if (g.order === 'large') list.sort((a, b) => b.file.size - a.file.size || a.idx - b.idx);
    else list.sort((a, b) => a.idx - b.idx);
    return list;
  }
  function renderOrder(g) {
    g.orderBox.replaceChildren(...FOLDER_ORDERS.map(([key, label]) => h('button', {
      type: 'button', class: `seg${g.order === key ? ' on' : ''}`, text: label, 'aria-pressed': String(g.order === key),
      onclick: () => setGroupOrder(g, key),
    })));
  }
  // 换顺序：只重排还没开始的文件（正在传的不打断），在队列里原来的位置插回去，不影响其他任务。
  function setGroupOrder(g, key) {
    if (g.order === key) return;
    g.order = key;
    try { localStorage.setItem('wopan.folderOrder', key); } catch (_) { /* ignore */ }
    renderOrder(g);
    const at = uploads.queue.findIndex((t) => t.group === g);
    if (at < 0) return;
    const mine = uploads.queue.filter((t) => t.group === g);
    const rest = uploads.queue.filter((t) => t.group !== g);
    rest.splice(at, 0, ...sortMembers(g, mine));
    uploads.queue = rest;
    renderGroup(g);
    pumpUploads();
  }
  function pauseGroup(g) {
    if (g.finished || g.paused) return;
    g.paused = true;
    for (const t of g.tasks) if (!t.done && !g.failed.has(t)) pauseTask(t);
    g.el.className = 'up-item group paused';
    setBtnIcon(g.pauseBtn, 'play', '继续');
    renderGroup(g);
    updateSummary();
  }
  function resumeGroup(g) {
    if (!g.paused) return;
    g.paused = false;
    const again = sortMembers(g, g.tasks.filter((t) => t.paused));
    for (const t of again) resumeTask(t);
    g.el.className = 'up-item group uploading';
    setBtnIcon(g.pauseBtn, 'pause', '暂停');
    renderGroup(g);
    pumpUploads();
  }

  function cancelGroup(g) {
    g.cancelled = true;
    g.paused = false;
    for (const t of g.tasks) {
      if (t.done) continue;
      t.cancelled = true;
      for (const x of t.xhrs) x.abort();
      if (t.fp) resumeStore.del(t.fp);
    }
    uploads.queue = uploads.queue.filter((t) => t.group !== g);
    finishGroup(g);
  }

  // 「上传文件夹」按钮：webkitRelativePath 形如「相册/2024/a.jpg」
  function enqueueFolderInput(fileList) {
    const list = Array.from(fileList || []).map((f) => ({ file: f, path: f.webkitRelativePath || f.name }));
    if (list.length) enqueueTree(list, { ...uploadDir() });
  }

  // 上传中断（非主动取消）：保留进度，给出「继续」按钮。
  function interruptTask(task, err) {
    if (task.group) { // 文件夹里的文件：记到文件夹卡片的失败列表，可一键重试
      task.err = (err && err.message) || '上传失败';
      task.live = null;
      if (task.fp && !(err && err.elsewhere)) resumeStore.del(task.fp); // 别的标签页还在用这条记录，不能删
      task.group.failed.add(task);
      groupTaskSettled(task);
      return;
    }
    if (task.pauseBtn) task.pauseBtn.remove();
    const rec = task.fp ? resumeStore.get(task.fp) : null;
    const progress = rec ? `，已完成 ${rec.done.length}/${rec.totalPart} 片` : '';
    setTask(task, `已中断：${(err && err.message) || '上传失败'}${progress}`, 'error');
    task.live = null;
    if (!rec) { task.actions.replaceChildren(dismissBtn(task.el)); return; }
    const resume = h('button', { class: 'small primary' }, icon('refresh'), '继续');
    resume.onclick = () => {
      Object.assign(task, { cancelled: false, failed: false, done: false, xhrs: new Set() });
      setTask(task, '等待中', 'waiting');
      resume.remove();
      uploads.queue.push(task);
      pumpUploads();
    };
    task.actions.prepend(resume);
  }

  // ---- 多标签页：断点记录在同一浏览器的所有标签页间共享。每个标签页把自己手上的文件（传输中 / 排队 / 暂停）
  // 定时登记到 LIVE_KEY，别的标签页据此把它们显示成「正在另一个标签页上传」，而不是「未完成」；
  // 记录被改动（传完删除、分片进度）时通过 storage 事件刷新列表。
  const LIVE_KEY = 'wopan.resume.live.v1';
  const LIVE_TTL_MS = 12_000;
  const TAB_ID = Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => b.toString(16).padStart(2, '0')).join('');
  let livePublished = false;
  function readLive() {
    try { return JSON.parse(localStorage.getItem(LIVE_KEY) || '{}') || {}; } catch (_) { return {}; }
  }
  function heldFps() {
    const s = new Set(uploads.running);
    for (const t of uploads.queue) if (t.fp && !t.cancelled) s.add(t.fp);
    for (const t of uploads.singles) if (t.fp && t.paused && !t.cancelled && !t.done) s.add(t.fp);
    for (const g of uploads.groups) if (!g.finished && !g.cancelled) for (const t of g.tasks || []) if (t.fp && t.paused && !t.done) s.add(t.fp);
    return s;
  }
  function publishLive(leaving = false) {
    const held = leaving ? new Set() : heldFps();
    if (!held.size && !livePublished) return; // 空闲的标签页不写存储
    const m = readLive();
    const now = Date.now();
    for (const k of Object.keys(m)) if (!m[k] || !(now - m[k].at < LIVE_TTL_MS)) delete m[k];
    if (held.size) m[TAB_ID] = { at: now, fps: [...held] }; else delete m[TAB_ID];
    livePublished = held.size > 0;
    try { localStorage.setItem(LIVE_KEY, JSON.stringify(m)); } catch (_) { /* 存储不可用：只是不能跨标签页提示 */ }
  }
  function heldElsewhere() {
    const s = new Set();
    const now = Date.now();
    for (const [tab, v] of Object.entries(readLive())) {
      if (tab === TAB_ID || !v || !(now - v.at < LIVE_TTL_MS) || !Array.isArray(v.fps)) continue;
      for (const fp of v.fps) s.add(fp);
    }
    return s;
  }
  let pendingRefresh = 0;
  function refreshPendingSoon() {
    clearTimeout(pendingRefresh);
    pendingRefresh = setTimeout(() => { if (state.user) renderPendingUploads(false); }, 300);
  }
  window.addEventListener('storage', (e) => { if (e.key === RESUME_KEY || e.key === LIVE_KEY || e.key === null) refreshPendingSoon(); });
  setInterval(() => {
    publishLive();
    // 另一个标签页被关掉或崩溃时不会再发 storage 事件：靠登记过期把它的文件改回「未完成」
    if (state.user && document.querySelector('.up-item.pending.elsewhere')) renderPendingUploads(false);
  }, 4000);
  window.addEventListener('pagehide', () => publishLive(true));

  // 刷新页面后：列出本机记录的未完成上传，重新选择同一文件即可从断点继续。
  // open=false：后台刷新（别的标签页改了记录），不弹出面板；内容没变时不重建。
  let pendingSig = '';
  function renderPendingUploads(open = true) {
    const active = new Set();
    for (const t of uploads.queue) if (t.fp) active.add(t.fp);
    // 本页还显示着的文件（暂停、中断待继续等）自己有卡片和按钮，不再重复列出
    for (const t of uploads.singles) if (t.fp && !t.cancelled && !t.done && t.el && t.el.isConnected) active.add(t.fp);
    const elsewhere = heldElsewhere();
    // 文件夹里的文件不逐个列出：重新拖入同一个文件夹会自动复用目录并从断点继续
    const pending = resumeStore.forUser(state.user.id).filter(([fp, r]) => !r.group && !active.has(fp) && !uploads.running.has(fp));
    const sig = JSON.stringify(pending.map(([fp, r]) => [fp, r.done.length, elsewhere.has(fp)]));
    if (!open && sig === pendingSig && document.querySelectorAll('.up-item.pending').length === pending.length) return;
    pendingSig = sig;
    document.querySelectorAll('.up-item.pending').forEach((el) => el.remove());
    if (!pending.length) return updateSummary();
    for (const [fp, rec] of pending) {
      const bar = h('div', { class: 'up-bar-fill' });
      const pct = Math.round((rec.done.length / rec.totalPart) * 100);
      bar.style.width = `${pct}%`;
      const info = h('div', { class: 'up-top' },
        h('img', { src: iconFor({ type: 1, name: rec.name }), alt: '' }),
        h('div', { class: 'up-info' }, h('div', { class: 'up-name', text: rec.name, title: rec.name }), h('div', { class: 'up-sub', text: `${formatSize(rec.size)} → ${rec.dirName}` })),
        h('span', { class: 'up-pct', text: `${pct}%` }));
      if (elsewhere.has(fp)) { // 正在别的标签页里传：只显示进度，不提供续传 / 放弃，避免两边同时传同一个文件
        $('uploadList').append(h('div', { class: 'up-item pending elsewhere', 'data-fp': fp }, info,
          h('div', { class: 'up-bar' }, bar),
          h('div', { class: 'up-status', text: `正在另一个标签页上传：已完成 ${rec.done.length}/${rec.totalPart} 片` })));
        continue;
      }
      const pick = h('button', { class: 'small primary' }, icon('upload'), '选择文件继续');
      const el = h('div', { class: 'up-item pending', 'data-fp': fp }, info,
        h('div', { class: 'up-bar' }, bar),
        h('div', { class: 'up-status', text: `未完成：已上传 ${rec.done.length}/${rec.totalPart} 片。重新选择同一个文件即可从断点继续。` }),
        h('div', { class: 'pending-actions' }, pick));
      info.append(h('div', { class: 'up-actions' }, iconBtn('trash', '放弃', () => { resumeStore.del(fp); el.remove(); updateSummary(); }, 'small')));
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
    if (open && pending.some(([fp]) => !elsewhere.has(fp))) openPanel(); else updateSummary();
  }

  function setTask(task, text, phase) {
    task.status.textContent = text;
    if (task.group) {
      if (phase === 'done') { task.done = true; groupTaskSettled(task); }
      return;
    }
    if (phase) {
      task.el.className = `up-item ${phase}`;
      if (phase === 'uploading') task.flow.start(); else task.flow.stop();
    }
  }

  // 汇总所有任务：标题、实时总速度、剩余时间、环形总进度、角标和收起后的胶囊。
  function updateSummary() {
    const items = $('uploadList').children.length;
    const tasks = [...uploads.activeTasks, ...uploads.queue.filter((t) => !t.cancelled)];
    const n = tasks.length;
    let bytes = 0;
    let size = 0;
    let rate = 0;
    for (const t of tasks) {
      size += t.file.size;
      if (t.live) { bytes += t.live.bytes; rate += t.live.rate; }
    }
    const pct = size ? bytes / size : 0;
    const errors = $('uploadList').querySelectorAll('.up-item.error:not(.cancelled), .up-item.pending:not(.elsewhere)').length;
    const elsewhere = $('uploadList').querySelectorAll('.up-item.pending.elsewhere').length;
    const paused = pausedFiles();
    const finished = $('uploadList').querySelectorAll('.up-item.done').length;
    let title = '传输列表';
    let sub = items ? `共 ${items} 项` : '暂无上传任务';
    if (n) {
      title = `正在上传 ${n} 个文件`;
      sub = (rate > 0 ? `${formatRate(rate)} · 剩余 ${formatDuration((size - bytes) / rate)}` : '准备中…') + (paused ? ` · ${paused} 个已暂停` : '');
    } else if (paused) {
      title = `已暂停 ${paused} 个文件`;
      sub = '点右上角 ▶ 全部继续';
    } else if (errors) {
      title = `${errors} 项未完成`;
    } else if (elsewhere) {
      title = `${elsewhere} 个文件在其他标签页上传中`;
    } else if (finished) {
      title = '全部上传完成';
    }
    $('uploadSummary').textContent = title;
    $('uploadSub').textContent = sub;
    headRing.set(n ? pct : finished && !errors ? 1 : 0);
    headRing.active(n > 0);
    pillRing.set(pct);
    $('pillText').textContent = `${Math.min(99, Math.floor(pct * 100))}%${rate > 0 ? ` · ${formatRate(rate)}` : ''}`;
    $('xferPill').hidden = panelOpen || !n || !state.user;
    for (const b of [$('transferBadge'), tabBadge]) { b.hidden = !n; b.textContent = String(n); }
    $('qTransferSub').textContent = n ? `${n} 项上传中${rate > 0 ? ` · ${formatRate(rate)}` : ''}` : items ? `${items} 项记录` : '暂无上传任务';
    $('uploadClear').hidden = !$('uploadList').querySelector('.up-item.done, .up-item.cancelled');
    // 全部成功后 6 秒自动收起（有失败或未完成的保持展开）
    clearTimeout(uploads.closeTimer);
    const pa = $('uploadPauseAll');
    pa.hidden = !n && !paused;
    if (n) setBtnIcon(pa, 'pause', '全部暂停'); else if (paused) setBtnIcon(pa, 'play', '全部继续');
    if (!n && finished && !errors && !paused && panelOpen) uploads.closeTimer = setTimeout(() => { if (!uploads.active && !uploads.queue.length) closePanel(); }, 6000);
  }

  // 已暂停的文件数（单个文件 + 文件夹里的）
  function pausedFiles() {
    let n = 0;
    for (const t of uploads.singles) {
      if (t.done || t.cancelled) uploads.singles.delete(t);
      else if (t.paused) n++;
    }
    for (const g of uploads.groups) {
      if (g.finished) { uploads.groups.delete(g); continue; }
      if (g.paused) n += g.tasks.length ? g.tasks.filter((t) => t.paused).length : g.files.length;
    }
    return n;
  }
  // 全部暂停 / 全部继续：有在传或排队的就全部暂停，否则全部继续
  function togglePauseAll() {
    const busy = uploads.activeTasks.size > 0 || uploads.queue.some((t) => !t.cancelled && !t.paused);
    for (const g of uploads.groups) if (!g.finished) (busy ? pauseGroup : resumeGroup)(g);
    for (const t of uploads.singles) if (!t.done && !t.cancelled && !!t.paused === !busy) toggleSingle(t);
    updateSummary();
  }

  function pumpUploads() {
    updateSummary();
    // 小文件主要耗在每个文件的固定开销上（建会话、合并），多开几个并行；中转分片总数另有上限
    const limitFor = (t) => (!t ? uploads.max : t.file.size <= 1024 * 1024 ? 8 : t.file.size <= 8 * 1024 * 1024 ? 6 : uploads.max);
    while (uploads.queue.length && uploads.active < limitFor(uploads.queue[0])) {
      const task = uploads.queue.shift();
      if (task.cancelled || task.paused) continue;
      uploads.active++;
      uploads.activeTasks.add(task);
      runUpload(task)
        .catch((e) => { if (!task.cancelled && !task.paused) interruptTask(task, e); })
        .finally(() => {
          uploads.active--;
          uploads.activeTasks.delete(task);
          task.live = null;
          task.flow.stop();
          if (task.fp) uploads.running.delete(task.fp);
          pumpUploads();
          publishLive();
        });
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
    if (task.paused || task.cancelled) return;
    if (heldElsewhere().has(task.fp)) { // 两个标签页同时续传同一个会话会互相覆盖进度
      const err = new Error('这个文件正在另一个标签页上传，请在那边查看进度');
      err.elsewhere = true;
      throw err;
    }
    uploads.running.add(task.fp);
    publishLive();
    // 直接重新拖入同一文件也算续传：移除对应的「未完成」条目
    document.querySelectorAll('.up-item.pending').forEach((el) => { if (el.dataset.fp === task.fp) el.remove(); });
    let rec = resumeStore.get(task.fp);
    if (!rec) {
      const created = await api('POST', '/api/upload/init', { dir: refOf(dir), fileName: file.name, fileSize: file.size, contentType: file.type || 'application/octet-stream' });
      rec = { uid: state.user.id, session: created.session, partSize: created.partSize, totalPart: created.totalPart, relay: created.relay || null, done: [], name: file.name, size: file.size, dirId: dir.id, dirName: dir.name, created: Date.now(), ...(task.group ? { group: task.group.name } : {}) };
      resumeStore.put(task.fp, rec);
    }
    if (task.paused || task.cancelled) return; // 暂停：会话已建好，继续时直接用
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
    // 实时速度：最近约 4 秒内的增量（刚开始时用平均速度），用于显示速度、剩余时间和通道动画。
    const hist = [];
    const showProgress = () => {
      if (task.cancelled || task.failed || task.done || task.paused) return;
      const est = estimate();
      const now = Date.now();
      const pct = Math.min(99, (est.total / file.size) * 100); // 收到全部回执前不显示 100%
      const secs = (now - started) / 1000;
      hist.push({ t: now, r: est.relay, w: est.worker });
      while (hist.length > 2 && now - hist[1].t >= 4000) hist.shift();
      const h0 = hist[0];
      const span = (now - h0.t) / 1000;
      const rRate = span >= 1 ? Math.max(0, (est.relay - h0.r) / span) : est.relay / Math.max(1, secs);
      const wRate = span >= 1 ? Math.max(0, (est.worker - h0.w) / span) : est.worker / Math.max(1, secs);
      const rate = rRate + wRate;
      task.live = { bytes: est.total, size: file.size, rate };
      task.bar.style.width = `${pct.toFixed(1)}%`;
      task.pct.textContent = `${pct.toFixed(0)}%`;
      task.sub.textContent = `${formatSize(est.total)} / ${formatSize(file.size)}${secs >= 2 && rate > 0 ? ` · ${formatRate(rate)} · 剩余 ${formatDuration((file.size - est.total) / rate)}` : ''}`;
      const fastOn = !!relayUrl && relayUp(relayUrl);
      task.flow.update({
        fastOn,
        fastLabelText: !relayUrl ? '高速通道 · 未启用' : fastOn ? '高速通道' : '高速通道 · 暂停',
        fastBps: rRate,
        fastText: fastOn && secs >= 1 ? `${formatRate(rRate)} · ${chan.relay.parts} 片` : '',
        stdBps: wRate,
        stdText: secs >= 1 ? `${formatRate(wRate)} · ${chan.worker.parts} 片` : '',
      });
      const legend = [h('span', { class: 'muted', text: `已完成 ${doneParts}/${total} 片` })];
      if (relayUrl && !fastOn) legend.unshift(h('span', { class: 'lg-off' }, icon('bolt'), `${relay.reason || '高速通道暂停'}，改走标准通道继续上传，速度会慢一些${chan.relay.parts ? `（此前高速 ${chan.relay.parts} 片）` : ''}`));
      task.legend.replaceChildren(...legend);
      task.status.textContent = note;
      updateSummary();
    };
    setTask(task, '', 'uploading');
    showProgress();
    const ticker = setInterval(showProgress, 1000);
    const stopped = () => task.cancelled || task.failed || task.paused;
    const calibrate = (c) => {
      // 只用接近整片大小的分片校准（末尾小分片耗时主要是固定开销）。
      if (c.size < init.partSize / 2) return;
      const secs = Math.max(c.ch === 'relay' ? 0.5 : 1, (Date.now() - c.sentAt) / 1000);
      if (c.ch === 'relay') {
        relay.rate = relay.rate * 0.5 + (c.size / secs) * 0.5;
        relay.samples++;
        try { localStorage.setItem('wopan.relayRate', String(Math.round(relay.rate))); } catch (_) { /* ignore */ }
        // 不再因为「中转单连接比 Worker 慢」就暂停中转：那常常只是本机上行带宽被分摊。
        // 中转真的变慢（如服务商限速）时 relay.rate 随之下降，Worker 会按排队时间自动多分担。
      } else {
        uploads.connRate = uploads.connCalibrated ? uploads.connRate * 0.5 + (c.size / secs) * 0.5 : c.size / secs;
        uploads.connCalibrated = true;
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
      task.flow.pulse();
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
      liveCopies.add(copy);
      sending.then(() => liveCopies.delete(copy), () => liveCopies.delete(copy));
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
    const workerPart = async (i, hedge, held = false) => {
      if (!held) await acquirePartSlot();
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
      // 看门狗：只在两种情况放弃这一份并暂停中转——
      //  1. 卡住：20 秒了几乎没发出数据（< 32 KB/s），说明到中转的线路不通或极差；
      //  2. 有对照：同时有 Worker 分片在传，且中转明显比它们慢（单份不到一半、合计也更慢），说明是到中转这条路的问题。
      // 只是本机上行带宽不够（大家都慢）不算：这时暂停中转改走 Worker 只会更慢。
      let stalled = false;
      const watchdog = setInterval(() => {
        const now = Date.now();
        const secs = (now - copy.sentAt) / 1000;
        if (secs < 20 || copy.loaded >= copy.size) return;
        const mine = copyRate(copy, now);
        const live = [...liveCopies].filter((c) => now - c.sentAt >= 5000);
        const workers = live.filter((c) => c.ch === 'worker').map((c) => copyRate(c, now)).sort((x, y) => x - y);
        const relayTotal = live.filter((c) => c.ch === 'relay').reduce((n, c) => n + copyRate(c, now), 0);
        const workerTotal = workers.reduce((n, r) => n + r, 0);
        stalled = mine < 32 * 1024;
        const worse = workers.length >= 2 && mine < workers[workers.length >> 1] * 0.5 && relayTotal < workerTotal;
        if (stalled || worse) {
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
          pauseRelay(stalled ? 2 * 60e3 : 5 * 60e3, stalled ? '到高速通道的网络卡住了' : '到高速通道的网络比标准通道慢');
          return;
        }
        if (stopped() || e.code === 'aborted') throw e;
        if (e.status && e.status < 500 && e.status !== 429) throw e;
        requeue(i);
        if (e.code === 'relay_quota') {
          pauseRelay(6 * 3600e3, '本月高速流量已用完');
          if (!relay.quotaToast) { relay.quotaToast = true; toast('本月高速流量已用完，上传会继续进行，只是速度变慢', 'error', 7000); }
          return;
        }
        if (e.code === 'relay_busy' || e.status === 429) { pauseRelay(60e3, '高速通道繁忙'); return; }
        relay.fails = (relay.fails || 0) + 1;
        if (e.status === 0 || e.status === 503 || e.status >= 520 || relay.fails >= 2) {
          relay.fails = 0;
          relayUnreachable(e.status === 0 || e.status >= 520 ? '高速通道连不上' : '高速通道出错');
          return;
        }
        await sleep(1000);
      } finally {
        relay.active--;
        relayWake();
      }
    };

    const relayLoop = async () => {
      // 中转暂停期间不退出：等暂停结束后，同一个文件剩下的分片会重新分给中转。
      while (!stopped() && (queue.length || workerFirst.length || inFlight())) {
        if (!relayUp(relayUrl) || !navigator.onLine) { await sleep(300); continue; }
        if (relay.active >= RELAY_SLOTS) { await relayWait(); continue; }
        if (queue.length) { await relayPart(queue.shift()); continue; }
        const h = pickHedge('relay');
        if (h) await relayPart(h); else await sleep(300);
      }
    };
    // Worker（标准通道）：中转可用时，只接「比排队等中转更早传完」的分片（从队尾取），其余留给中转——
    // 多个文件同时传、或接近传完时，中转很快就能消化掉剩下的，交给慢的 Worker 反而拖后腿。
    // 先占到 Worker 名额再取分片：排队等名额时不占着分片，中转仍能取走。中转不可用时全部接手。
    const workerFirst = [];
    const workerWants = () => {
      if (!queue.length) return false;
      if (!relayUrl || !relayUp(relayUrl)) return true;
      const size = partBytes(queue[queue.length - 1]);
      // 本次还没测过 Worker 速度：先试传一片校准（太慢的话中转会补传这一片，不拖后腿）
      if (!uploads.connCalibrated && !uploads.connProbing && Date.now() - (uploads.connProbeAt || 0) > 5 * 60e3 && queue.length >= 3 && size >= init.partSize / 2) return true;
      const relaySecs = relayBacklogBytes() / (RELAY_SLOTS * relay.rate) + expectedSecs('relay', size);
      return expectedSecs('worker', size) < relaySecs;
    };
    const workerLoop = async () => {
      while (!stopped()) {
        if (queue.length) {
          if (!workerWants()) { await sleep(400); continue; }
          await acquirePartSlot();
          if (stopped() || !workerWants()) { releasePartSlot(); continue; }
          const probe = !uploads.connCalibrated && !uploads.connProbing;
          if (probe) { uploads.connProbing = true; uploads.connProbeAt = Date.now(); }
          try {
            await workerPart(relayUrl && relayUp(relayUrl) ? queue.pop() : queue.shift(), false, true);
          } finally {
            if (probe) uploads.connProbing = false;
          }
          continue;
        }
        if (!inFlight()) return;
        const h = relayUrl ? pickHedge('worker') : 0;
        if (h) await workerPart(h, true); else await sleep(500);
      }
    };
    const myPending = { queue, partBytes };
    pendingParts.add(myPending);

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
      if (task.cancelled || task.paused) return;
    } catch (e) {
      if (task.paused) return; // 暂停时中止的请求不算失败，已完成的分片留着续传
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
      pendingParts.delete(myPending);
    }
    resumeStore.del(task.fp);
    // 记一条「上传完成」审计（最后一片可能经中转，服务器自己看不到）；失败不影响上传结果
    fetch('/api/upload/done', { method: 'POST', credentials: 'same-origin', keepalive: true, headers: { 'Content-Type': 'application/json', 'X-Wopan-Request': '1' }, body: JSON.stringify({ session: init.session, relayParts: chan.relay.parts }) }).catch(() => {});
    listCache.clear(); // 上传不经过 api()，单独清缓存
    task.done = true;
    task.live = null;
    task.bar.style.width = '100%';
    const took = Math.max(0.5, (Date.now() - started) / 1000);
    task.sub.textContent = `${formatSize(file.size)} → ${dir.name}`;
    task.pct.replaceChildren(doneCheck());
    setTask(task, `已完成 · 用时 ${formatDuration(took)} · 平均 ${formatRate((file.size - resumedBytes) / took)}${chan.relay.parts ? ` · 高速 ${chan.relay.parts} 片 + 标准 ${chan.worker.parts} 片` : ''}`, 'done');
    task.actions.replaceChildren(dismissBtn(task.el));
    if (view === 'files' && currentDir() && currentDir().id === dir.id) {
      clearTimeout(uploads.reloadTimer);
      uploads.reloadTimer = setTimeout(() => load(state.page), 600);
    }
    if (chan.relay.parts) { clearTimeout(uploads.trafficTimer); uploads.trafficTimer = setTimeout(() => loadTraffic(true), 2000); }
  }

  const pickFiles = () => $('fileInput').click();
  for (const id of ['uploadBtn', 'homeUploadBtn', 'qUpload', 'tabUpload']) $(id).onclick = pickFiles;
  $('fileInput').onchange = () => { const files = $('fileInput').files; enqueueUploads(files); $('fileInput').value = ''; };
  $('folderInput').onchange = () => { enqueueFolderInput($('folderInput').files); $('folderInput').value = ''; };
  for (const id of ['folderUploadBtn', 'homeFolderBtn']) $(id).onclick = () => $('folderInput').click();
  if (!('webkitdirectory' in document.createElement('input')) || matchMedia('(pointer: coarse)').matches) document.documentElement.classList.add('no-dir-upload');
  $('homeMkdirBtn').onclick = () => mkdirIn(state.root);
  for (const id of ['transferBtn', 'qTransfer', 'tabTransfer']) $(id).onclick = togglePanel;
  $('uploadClose').onclick = closePanel;
  $('uploadPauseAll').onclick = togglePauseAll;

  // ---- 上报上传进度（管理员后台「上传状态」用）：有上传时每 5 秒一次，只放服务器内存里 20 秒
  const UPLOAD_CLIENT = (() => {
    const make = () => Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('');
    try {
      let v = sessionStorage.getItem('wopan.client');
      if (!v || !/^[0-9a-z]{8,32}$/.test(v)) { v = make(); sessionStorage.setItem('wopan.client', v); }
      return v;
    } catch (_) { return make(); }
  })();
  let reportedBusy = false;
  function uploadSnapshot() {
    const tasks = [];
    let moreWaiting = 0;
    let rate = 0;
    const singles = [...uploads.singles].filter((t) => !t.done && !t.cancelled && !t.el.classList.contains('error'));
    const rank = (t) => (uploads.activeTasks.has(t) ? 0 : t.paused ? 2 : 1);
    singles.sort((x, y) => rank(x) - rank(y));
    for (const t of singles) {
      const active = uploads.activeTasks.has(t);
      if (active && t.live) rate += t.live.rate;
      if (tasks.length >= 30) { moreWaiting++; continue; }
      tasks.push({ name: t.file.name, size: t.file.size, bytes: active && t.live ? t.live.bytes : 0, rate: active && t.live ? t.live.rate : 0, state: active ? 'uploading' : t.paused ? 'paused' : 'waiting' });
    }
    const groups = [];
    for (const g of uploads.groups) {
      if (g.finished || g.cancelled) continue;
      const live = (g.tasks || []).filter((t) => uploads.activeTasks.has(t));
      const r = live.reduce((n, t) => n + (t.live ? t.live.rate : 0), 0);
      rate += r;
      groups.push({
        name: g.name || (g.target && g.target.name) || '文件夹', files: g.files.length, doneFiles: g.doneFiles || 0, failedFiles: g.failed ? g.failed.size : 0,
        size: g.totalBytes || 0, bytes: (g.doneBytes || 0) + live.reduce((n, t) => n + (t.live ? t.live.bytes : 0), 0), rate: r,
        paused: !!g.paused, now: live.slice(0, 5).map((t) => t.file.name),
      });
    }
    return { client: UPLOAD_CLIENT, tasks: tasks.slice(0, 30), groups: groups.slice(0, 20), moreWaiting, rate, relayOff: !!relay.off, relayPaused: Date.now() < relay.downUntil ? (relay.reason || '暂停中') : '' };
  }
  function reportUploads(final = false) {
    if (!state.user || !can('write')) return;
    const snap = final ? { client: UPLOAD_CLIENT, tasks: [], groups: [], moreWaiting: 0 } : uploadSnapshot();
    const busy = snap.tasks.length || snap.groups.length || snap.moreWaiting;
    if (!busy && !reportedBusy) return; // 没在传也没报过：不发请求
    reportedBusy = !!busy;
    fetch('/api/uploads/report', { method: 'POST', credentials: 'same-origin', keepalive: true, headers: { 'Content-Type': 'application/json', 'X-Wopan-Request': '1' }, body: JSON.stringify(snap) }).catch(() => {});
  }
  setInterval(reportUploads, 5000);
  window.addEventListener('pagehide', () => { if (reportedBusy) reportUploads(true); });
  $('xferPill').onclick = openPanel;
  $('uploadClear').onclick = () => {
    $('uploadList').querySelectorAll('.up-item.done, .up-item.cancelled').forEach((el) => el.remove());
    updateSummary();
  };
  $('qFiles').onclick = () => go('files');
  let dragDepth = 0;
  const hasFiles = (e) => e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files');
  window.addEventListener('dragenter', (e) => {
    if (!state.user || !can('write') || !hasFiles(e) || $('appView').hidden) return;
    dragDepth++;
    $('dropTarget').textContent = `上传到「${uploadDir().name}」`;
    $('dropHint').hidden = false;
  });
  window.addEventListener('dragleave', () => { if (dragDepth > 0 && --dragDepth === 0) $('dropHint').hidden = true; });
  window.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
  window.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth = 0;
    $('dropHint').hidden = true;
    if (!state.user || $('appView').hidden || modalStack.length) return;
    const entries = entriesOf(e.dataTransfer);
    if (entries && entries.some((en) => en.isDirectory)) enqueueDropped(entries);
    else enqueueUploads(e.dataTransfer.files);
  });
  document.addEventListener('paste', (e) => {
    if (!state.user || $('appView').hidden || modalStack.length || !e.clipboardData) return;
    const files = Array.from(e.clipboardData.files || []);
    if (files.length) { e.preventDefault(); enqueueUploads(files); }
  });

  // ------------------------------------------------------------------ user menu / resolve
  $('userBtn').onclick = () => openMenu($('userBtn'), [
    { head: state.user.username, sub: ROLE_LABEL[state.user.role] || state.user.role },
    { label: '下载位置', icon: 'download', onClick: downloadSettings },
    { label: '修改密码', icon: 'lock', onClick: changePassword },
    { label: '退出所有设备', icon: 'devices', onClick: logoutAll },
    '-',
    { label: '退出登录', icon: 'logout', danger: true, onClick: logout },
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

  $('storageReload').onclick = () => { loadStats(true); toast('已刷新'); };

  // 复制文本；剪贴板不可用（如异步取完链接后失去用户手势）时弹出文本框让用户手动复制
  async function copyText(text, title = '复制') {
    try {
      await navigator.clipboard.writeText(text);
      toast('已复制');
    } catch (_) {
      const ta = h('textarea', { class: 'copy-area', readonly: true, value: text });
      modal({ title, body: [h('p', { class: 'muted', text: '浏览器不允许自动复制，请全选后手动复制：' }), ta], foot: [h('button', { class: 'primary', text: '关闭', onclick: () => modalStack[modalStack.length - 1].close() })] });
      setTimeout(() => { ta.focus(); ta.select(); }, 0);
    }
  }

  const SHARE_LIST_MAX = 5000;
  // 分享里是文件夹或多个文件：逐级列出全部文件，每个文件可复制直链 / 下载，也可全部下载。
  async function renderShareList(d, out) {
    const status = h('div', { class: 'muted', text: '正在读取分享里的文件…' });
    out.append(h('div', { class: 'section-title', text: d.name }), status);
    const files = [];
    const dirs = [];
    let truncated = false;
    const walk = async (items, prefix) => {
      for (const it of items) {
        if (files.length >= SHARE_LIST_MAX) { truncated = true; return; }
        if (it.type === 0) {
          const path = `${prefix}${safeName(it.name)}/`;
          dirs.push(path);
          const r = await api('GET', `/api/resolve/dir?s=${encodeURIComponent(d.share)}&id=${encodeURIComponent(it.id)}`);
          await walk(r.items || [], path);
        } else {
          files.push({ path: prefix + safeName(it.name), size: Number(it.size) || 0, t: it.t });
          if (files.length % 50 === 0) status.textContent = `正在读取分享里的文件…已找到 ${files.length} 个`;
        }
      }
    };
    try { await walk(d.items, ''); } catch (e) {
      status.className = 'error-text';
      status.textContent = `读取文件列表失败：${e.message}`;
      return;
    }
    const total = files.reduce((n, f) => n + f.size, 0);
    status.textContent = `共 ${files.length} 个文件 · ${formatSize(total)}${truncated ? `（只列出了前 ${SHARE_LIST_MAX} 个）` : ''} · 链接 2 小时内有效，过期请重新解析`;
    if (!files.length) return;
    const fileUrl = (f, mode) => `/api/resolve/file?t=${encodeURIComponent(f.t)}${mode ? `&mode=${mode}` : ''}`;
    const copyOne = async (f) => {
      try { await copyText((await api('GET', fileUrl(f, 'link'))).url, `直链：${f.path}`); } catch (e) { fail(e); }
    };
    const copyAll = async (btn) => {
      btn.disabled = true;
      try {
        const lines = [];
        for (let i = 0; i < files.length; i += 100) {
          const part = files.slice(i, i + 100);
          const r = await api('POST', '/api/resolve/links', { ts: part.map((f) => f.t) });
          part.forEach((f, k) => { if (r.links[k]) lines.push(`${f.path}\t${r.links[k]}`); });
          btn.textContent = `正在获取 ${Math.min(i + 100, files.length)}/${files.length}…`;
        }
        await copyText(lines.join('\n'), `全部直链（${lines.length} 个）`);
      } catch (e) { fail(e); } finally {
        btn.disabled = false;
        btn.replaceChildren(icon('copy'), '复制全部直链');
      }
    };
    const list = h('div', { class: 'share-list' });
    const row = (f) => h('div', { class: 'share-row' },
      h('div', { class: 'share-name' }, h('span', { text: f.path, title: f.path }), h('small', { class: 'muted', text: formatSize(f.size) })),
      iconBtn('copy', '复制直链', () => copyOne(f), 'small'),
      h('a', { class: 'icon-btn small', href: fileUrl(f), rel: 'noreferrer', title: '下载', 'aria-label': '下载' }, icon('download')));
    const SHOW = 200;
    list.append(...files.slice(0, SHOW).map(row));
    if (files.length > SHOW) {
      const more = h('button', { class: 'small', text: `显示全部 ${files.length} 个`, onclick: () => { more.remove(); list.append(...files.slice(SHOW).map(row)); } });
      list.append(more);
    }
    const allBtn = h('button', { class: 'small primary', onclick: () => bulkDownload({
      title: d.name,
      flat: dirs.length ? null : files.map((f) => ({ name: f.path, url: fileUrl(f), proxy: fileUrl(f, 'proxy') })),
      collect: async () => ({ dirs, files: files.map((f) => ({ path: f.path, size: f.size, url: fileUrl(f, 'proxy') })) }),
    }) }, icon('download'), '全部下载');
    const copyBtn = h('button', { class: 'small' }, icon('copy'), '复制全部直链');
    copyBtn.onclick = () => copyAll(copyBtn);
    out.append(h('div', { class: 'share-actions' }, allBtn, copyBtn), list);
  }

  function openResolve() {
    const url = h('textarea', { placeholder: '粘贴沃盘分享链接，例如 https://pan.wo.cn/s/XXXX 提取码：ab12', maxlength: 2048 });
    const code = h('input', { placeholder: '提取码（链接中已包含可不填）', maxlength: 16 });
    const out = h('div');
    const btn = h('button', { class: 'primary' }, icon('link'), '解析');
    btn.onclick = async () => {
      btn.disabled = true;
      out.replaceChildren();
      try {
        const d = await api('POST', '/api/resolve', { url: url.value, code: code.value });
        if (d.multi) await renderShareList(d, out);
        else out.append(h('div', { class: 'section-title', text: d.name }), copyRow(d.url));
      } catch (e) {
        out.append(h('div', { class: 'error-text', text: e.message }));
      } finally { btn.disabled = false; }
    };
    modal({ title: '沃盘直链解析', body: [h('label', { class: 'field', text: '分享链接' }), url, h('label', { class: 'field', text: '提取码' }), code, out], foot: [btn] });
  }
  for (const id of ['resolveBtn', 'qResolve', 'tabResolve']) $(id).onclick = openResolve;

  // ------------------------------------------------------------------ folder ACL
  async function aclDialog(folder) {
    const body = h('div', { class: 'muted', text: '加载中…' });
    const m = modal({ title: `访问权限：${folder.name}`, body });
    let users;
    try { users = (await api('GET', '/api/admin/users')).users; } catch (e) { body.textContent = e.message; return; }
    const allowed = new Set(folder.allowed || []);
    const restrict = h('input', { type: 'checkbox', checked: !!folder.restricted });
    const list = h('div', { class: 'check-list' });
    const others = users.filter((x) => x.role !== 'admin');
    for (const u of others) {
      const cb = h('input', { type: 'checkbox', checked: allowed.has(u.id), onchange: (e) => { if (e.target.checked) allowed.add(u.id); else allowed.delete(u.id); } });
      list.append(h('label', null, cb, h('span', { class: 'user-cell' }, h('span', { class: `avatar ${avatarClass(u.username)}`, text: u.username.slice(0, 1) }), u.username), h('span', { class: 'muted', text: ROLE_LABEL[u.role] })));
    }
    if (!others.length) list.append(h('div', { class: 'muted', text: '还没有非管理员用户' }));
    const usersBlock = h('div', null, h('div', { class: 'section-title', text: '允许访问的用户' }), list);
    const sync = () => { usersBlock.hidden = !restrict.checked; };
    restrict.onchange = sync;
    sync();
    body.replaceWith(h('div', null,
      h('label', { class: 'switch-row' }, h('span', null, h('b', { text: '限制访问' }), h('small', { text: '仅管理员和下列用户可见、可进入' })), restrict),
      usersBlock,
      h('p', { class: 'muted', text: '限制后，其他用户在列表中看不到该文件夹，也无法通过任何接口访问其中内容。修改会使所有用户已拿到的访问凭证失效。' })));
    m.el.append(h('div', { class: 'modal-foot' }, h('button', { text: '取消', onclick: () => m.close() }), h('button', {
      class: 'primary', text: '保存', onclick: async () => {
        try {
          if (restrict.checked) await api('PUT', '/api/admin/acl', { folder: refOf(folder), name: folder.name, allowed: [...allowed] });
          else await api('DELETE', `/api/admin/acl/${encodeURIComponent(folder.id)}`);
          m.close();
          toast('已保存');
          load(state.page);
        } catch (e) { fail(e); }
      },
    })));
  }

  // ------------------------------------------------------------------ admin view
  const avatarClass = (name) => `c${[...String(name)].reduce((s, c) => s + c.charCodeAt(0), 0) % 4}`;
  const fmtTs = (ts) => (ts ? new Date(ts).toLocaleString('zh-CN', { hour12: false }) : '—');
  const panelCard = (title, sub, actions, ...body) => h('section', { class: 'panel-card' },
    h('div', { class: 'panel-head' }, h('h3', { text: title }), sub ? h('span', { class: 'muted', text: sub }) : null, h('span', { class: 'spacer' }), ...(actions || [])),
    ...body);
  const td = (label, ...kids) => h('td', { 'data-label': label }, ...kids);

  const ADMIN_TABS = [
    ['users', '用户', 'users', usersTab],
    ['uploads', '上传状态', 'upload', uploadsTab],
    ['acl', '文件夹权限', 'lock', aclTab],
    ['wopan', '云盘账号', 'phone', wopanTab],
    ['fast', '高速通道', 'bolt', fastTab],
    ['links', '外链', 'globe', linksTab],
    ['audit', '审计日志', 'activity', auditTab],
  ];
  let adminTab = 'users';
  function openAdmin() {
    if (!can('admin')) return go('home');
    const tabs = $('adminTabs');
    tabs.replaceChildren(...ADMIN_TABS.map(([key, label, ico]) => h('button', {
      class: key === adminTab ? 'active' : '', type: 'button',
      onclick: () => { adminTab = key; openAdmin(); },
    }, icon(ico), label)));
    const panel = $('adminPanel');
    const def = ADMIN_TABS.find((t) => t[0] === adminTab) || ADMIN_TABS[0];
    panel.replaceChildren(h('div', { class: 'panel-card' }, h('div', { class: 'loading-rows' }, h('div', { class: 'skeleton' }), h('div', { class: 'skeleton' }), h('div', { class: 'skeleton' }))));
    def[3](panel).catch((e) => panel.replaceChildren(panelCard('加载失败', '', null, h('div', { class: 'panel-body error-text', text: e.message }))));
  }

  const roleSelect = (value) => h('select', { 'aria-label': '角色' }, ...[['viewer', '只读'], ['editor', '编辑'], ['admin', '管理员']].map(([v, t]) => h('option', { value: v, text: t, selected: v === value })));

  function createUserDialog(rerender) {
    const name = h('input', { placeholder: '字母、数字或 ._-', maxlength: 32 });
    const role = roleSelect('viewer');
    let root = null;
    const rootLabel = h('span', { text: '全部文件' });
    const err = h('div', { class: 'error-text' });
    const create = h('button', { class: 'primary', text: '创建用户' });
    const m = modal({
      title: '新建用户',
      body: [
        h('label', { class: 'field', text: '用户名' }), name,
        h('label', { class: 'field', text: '角色' }), role,
        h('label', { class: 'field', text: '根目录（用户只能看到此目录及以下内容）' }),
        h('div', { class: 'copy-row' }, h('div', { class: 'root-cell' }, icon('folder'), rootLabel), h('span', { class: 'spacer' }), h('button', {
          class: 'small', text: '选择', onclick: async () => {
            const f = await pickFolder({ title: '选择根目录', okText: '设为根目录' });
            if (!f) return;
            root = f.id === '0' ? null : { ...refOf(f), name: f.name };
            rootLabel.textContent = f.name;
          },
        })),
        err,
        h('p', { class: 'muted', text: '创建后由服务器生成初始密码，只显示一次。用户首次登录必须改成自己的密码（至少 12 位）。只读：浏览、预览、下载；编辑：另可上传、新建、重命名、移动、复制、删除、分享；管理员：全部权限。' }),
      ],
      foot: [h('button', { text: '取消', onclick: () => m.close() }), create],
    });
    create.onclick = async () => {
      create.disabled = true;
      err.textContent = '';
      try {
        const created = await api('POST', '/api/admin/users', { username: name.value.trim(), role: role.value, ...(root ? { root } : {}) });
        m.close();
        showOneTimePassword(created.user.username, created.password);
        rerender();
      } catch (e) { err.textContent = e.message; } finally { create.disabled = false; }
    };
  }

  async function usersTab(panel) {
    const { users } = await api('GET', '/api/admin/users');
    const rerender = () => usersTab(panel).catch(fail);
    const tbody = h('tbody');
    for (const u of users) {
      const self = u.id === state.user.id;
      const role = roleSelect(u.role);
      role.disabled = self;
      role.onchange = async () => {
        try { await api('PATCH', `/api/admin/users/${u.id}`, { role: role.value }); toast('角色已更新'); } catch (e) { fail(e); role.value = u.role; }
      };
      const changeRoot = async () => {
        const f = await pickFolder({ title: `设置 ${u.username} 的根目录`, okText: '设为根目录' });
        if (!f) return;
        try {
          await api('PATCH', `/api/admin/users/${u.id}`, { root: f.id === '0' ? 'all' : { ...refOf(f), name: f.name } });
          toast('根目录已更新');
          rerender();
        } catch (e) { fail(e); }
      };
      const resetPw = async () => {
        if (!(await confirmBox(`将为「${u.username}」生成新的初始密码。此密码只显示一次，对方下次登录必须修改。`, { ok: '生成' }))) return;
        try {
          const { password } = await api('POST', `/api/admin/users/${u.id}/reset-password`, {});
          showOneTimePassword(u.username, password);
          rerender();
        } catch (e) { fail(e); }
      };
      const more = iconBtn('more', `更多操作：${u.username}`, () => openMenu(more, [
        { label: '更改根目录', icon: 'folder', onClick: changeRoot },
        { label: '重置密码', icon: 'lock', onClick: resetPw },
        u.frozen && { label: '解冻', icon: 'refresh', onClick: async () => { try { await api('POST', `/api/admin/users/${u.id}/unfreeze`, {}); toast('已解冻'); rerender(); } catch (e) { fail(e); } } },
        { label: '踢下线', icon: 'logout', onClick: async () => { try { await api('POST', `/api/admin/users/${u.id}/revoke`, {}); toast('已使该用户所有会话失效'); } catch (e) { fail(e); } } },
        !self && { label: u.disabled ? '启用' : '禁用', icon: u.disabled ? 'check' : 'x', onClick: async () => { try { await api('PATCH', `/api/admin/users/${u.id}`, { disabled: !u.disabled }); rerender(); } catch (e) { fail(e); } } },
        !self && '-',
        !self && {
          label: '删除用户', icon: 'trash', danger: true, onClick: async () => {
            if (!(await confirmBox(`确定删除用户「${u.username}」？`, { danger: true, ok: '删除' }))) return;
            try { await api('DELETE', `/api/admin/users/${u.id}`); rerender(); } catch (e) { fail(e); }
          },
        },
      ]));
      const pills = [
        u.frozen ? h('span', { class: 'status-pill warn', text: '已冻结' }) : null,
        u.disabled ? h('span', { class: 'status-pill bad', text: '已禁用' }) : null,
        !u.frozen && !u.disabled ? h('span', { class: 'status-pill ok', text: '正常' }) : null,
      ];
      tbody.append(h('tr', null,
        h('td', { class: 'td-main' }, h('div', { class: 'user-cell' }, h('span', { class: `avatar ${avatarClass(u.username)}`, text: u.username.slice(0, 1) }),
          h('span', { text: u.username }), self ? h('span', { class: 'role-badge', text: '我' }) : null)),
        td('角色', role),
        td('根目录', h('span', { class: 'root-cell' }, icon('folder'), u.rootName)),
        td('状态', h('span', null, ...pills)),
        td('最近登录', h('span', { class: 'muted', text: u.lastLoginAt ? fmtTs(u.lastLoginAt) : '从未' })),
        h('td', null, h('div', { class: 'ops' }, h('button', { class: 'small', text: '重置密码', onclick: resetPw }), more))));
    }
    const table = h('table', { class: 'grid cards' },
      h('thead', null, h('tr', null, ...['用户', '角色', '根目录', '状态', '最近登录', ''].map((t) => h('th', { text: t })))), tbody);
    panel.replaceChildren(panelCard('用户', `共 ${users.length} 人`, [h('button', { class: 'primary small', onclick: () => createUserDialog(rerender) }, icon('plus'), '新建用户')],
      h('div', { class: 'table-scroll' }, table),
      h('div', { class: 'panel-note', text: '只读：浏览、预览、下载；编辑：另可上传、新建、重命名、移动、复制、删除、分享；管理员：全部权限。' })));
  }

  async function aclTab(panel) {
    const [{ entries }, { users }] = await Promise.all([api('GET', '/api/admin/acl'), api('GET', '/api/admin/users')]);
    const nameOf = new Map(users.map((u) => [u.id, u.username]));
    const tbody = h('tbody');
    for (const e of entries) {
      tbody.append(h('tr', null,
        h('td', { class: 'td-main' }, h('span', { class: 'root-cell' }, icon('folder'), h('b', { text: e.name || '-' }))),
        td('ID', h('span', { class: 'muted', text: e.folderId })),
        td('允许的用户', h('span', { text: e.allowed.length ? e.allowed.map((id) => nameOf.get(id) || id).join('、') : '仅管理员' })),
        h('td', null, h('div', { class: 'ops' }, h('button', {
          class: 'small', text: '解除限制', onclick: async () => {
            try { await api('DELETE', `/api/admin/acl/${encodeURIComponent(e.folderId)}`); aclTab(panel).catch(fail); listCache.clear(); } catch (err) { fail(err); }
          },
        })))));
    }
    if (!entries.length) tbody.append(h('tr', null, h('td', { colspan: 4, class: 'empty', text: '没有受限文件夹' })));
    panel.replaceChildren(panelCard('受限文件夹', `${entries.length} 个`, null,
      h('div', { class: 'table-scroll' }, h('table', { class: 'grid cards' }, h('thead', null, h('tr', null, ...['文件夹', 'ID', '允许的用户', ''].map((t) => h('th', { text: t })))), tbody)),
      h('div', { class: 'panel-note', text: '在「全部文件」中对文件夹点「更多 → 访问权限…」即可设置限制。' })));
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
        listCache.clear();
        loadStats(true);
      } catch (e) { fail(e); } finally { login.disabled = false; }
    };
    const refresh = h('button', { disabled: !s.canRefresh }, icon('refresh'), '手动刷新令牌');
    refresh.onclick = async () => {
      refresh.disabled = true;
      try { await api('POST', '/api/admin/wopan/refresh', {}); toast('令牌已刷新'); wopanTab(panel).catch(fail); } catch (e) { fail(e); refresh.disabled = false; }
    };
    const src = { env: '环境变量', sms_login: '短信登录', refresh: '自动刷新' }[s.source] || s.source || '—';
    panel.replaceChildren(
      panelCard('云盘账号', '', [h('span', { class: `status-pill ${s.configured ? 'ok' : 'bad'}`, text: s.configured ? '已登录' : '未登录' })],
        h('div', { class: 'panel-body' }, h('dl', { class: 'kv' },
          h('dt', { text: '令牌来源' }), h('dd', { text: s.configured ? src : '—' }),
          h('dt', { text: '更新时间' }), h('dd', { text: s.configured ? fmtTs(s.updatedAt) : '—' }))),
        h('div', { class: 'panel-note', text: '令牌过期时系统会自动刷新；多人同时访问也只会刷新一次。' })),
      panelCard('短信登录', '令牌只保存在服务端，不会返回到浏览器', null,
        h('div', { class: 'panel-body' }, h('div', { class: 'form-grid' },
          h('div', null, h('label', { class: 'field', text: '手机号' }), phone), send,
          h('div', null, h('label', { class: 'field', text: '验证码' }), code), login))),
      panelCard('令牌维护', '', null, h('div', { class: 'panel-body' }, refresh)));
  }

  async function fastTab(panel) {
    await loadTraffic(true);
    const t = stats.traffic || {};
    const st = trafficState();
    const reset = t.resetsAt ? new Date(t.resetsAt) : null;
    const pills = { ok: 'ok', paused: 'warn', off: 'warn', down: 'bad', empty: 'bad', loading: 'warn' };
    const rows = [
      ['状态', h('span', { class: `status-pill ${pills[st.key] || 'warn'}`, text: st.chip || '—' })],
      ['本月额度', t.quotaBytes ? formatSize(t.quotaBytes) : t.configured && t.available ? '不限量' : '—'],
      ['本月已用（进出双向）', t.available ? formatSize(t.usedBytes) : '—'],
      ['当月余量', t.available && t.quotaBytes ? formatSize(t.remainingBytes, true) : '—'],
      ['重置时间', reset ? `${reset.getUTCFullYear()} 年 ${reset.getUTCMonth() + 1} 月 ${reset.getUTCDate()} 日（每月 ${t.resetDay} 日）` : '—'],
      ['本机状态', Date.now() < relay.downUntil ? `${relay.reason || '暂停'}，${formatDuration((relay.downUntil - Date.now()) / 1000)}后重试` : '正常'],
    ];
    const resume = h('button', { class: 'small', disabled: Date.now() >= relay.downUntil }, icon('refresh'), '立即恢复本机高速通道');
    resume.onclick = () => { relay.downUntil = 0; relay.level = 0; relay.reason = ''; saveRelayDown(); toast('本机将重新尝试高速通道'); fastTab(panel).catch(fail); renderTraffic(); };
    panel.replaceChildren(
      panelCard('高速通道', '上传中转服务器的月流量', [iconBtn('refresh', '刷新', () => fastTab(panel).catch(fail), 'small')],
        h('div', { class: 'panel-body' }, h('dl', { class: 'kv' }, ...rows.flatMap(([k, v]) => [h('dt', { text: k }), h('dd', null, v)]))),
        h('div', { class: 'panel-note', text: '高速流量按中转服务器网卡的进出双向流量统计（与服务商计费口径一致，含协议开销和服务器自身流量）。用完、连不上或被限速时，上传自动改走标准通道（Worker），用户照常可以上传，只是变慢；到重置日自动恢复。' })),
      panelCard('本机', '仅影响当前浏览器', null, h('div', { class: 'panel-body' }, h('div', { class: 'danger-zone' },
        h('div', null, h('b', { text: '高速通道暂停状态' }), h('small', { text: '高速通道出错后，本机会暂停使用一段时间（逐级延长）。可在这里立即恢复。' })), resume))));
  }

  // 全局上传状态：每 3 秒刷新，离开这个标签就停
  let uploadsTimer = null;
  async function uploadsTab(panel) {
    clearInterval(uploadsTimer);
    const body = h('div');
    const stamp = h('span', { class: 'muted' });
    panel.replaceChildren(panelCard('上传状态', '所有用户正在进行的上传', [stamp, iconBtn('refresh', '刷新', () => refresh(), 'small')], body),
      h('div', { class: 'panel-note', text: '正在上传的浏览器每 5 秒上报一次进度（高速通道的分片不经过服务器，只有浏览器知道真实进度）。关掉页面或停止上传后约 20 秒从这里消失。' }));
    const bar = (done, total, paused) => h('div', { class: `up-bar${paused ? ' paused' : ''}` }, h('div', { class: 'up-bar-fill', style: `width:${total ? Math.min(100, (done / total) * 100).toFixed(1) : 0}%` }));
    const pill = (cls, text) => h('span', { class: `status-pill ${cls}`, text });
    const render = (d) => {
      const reports = d.reports || [];
      let files = 0; let active = 0; let paused = 0; let rate = 0;
      const users = new Set();
      for (const r of reports) {
        users.add(r.uid);
        rate += r.rate || 0;
        for (const t of r.tasks) { files++; if (t.state === 'uploading') active++; if (t.state === 'paused') paused++; }
        files += r.moreWaiting || 0;
        for (const g of r.groups) { const left = g.files - g.doneFiles; files += left; active += g.now.length; if (g.paused) paused += left; }
      }
      const rl = d.relay;
      const kv = [
        ['正在上传的用户', `${users.size} 人（${reports.length} 个浏览器）`],
        ['未完成的文件', files ? `${files} 个（传输中 ${active}${paused ? `，暂停 ${paused}` : ''}）` : '0'],
        ['总速度', rate ? formatRate(rate) : '—'],
        ['高速通道服务器', !rl ? '未启用' : rl.ok ? `正在处理 ${rl.active} 片${rl.queued ? `，排队 ${rl.queued}` : ''}${rl.rateMbps ? ` · 限速 ${rl.rateMbps} Mbps` : ''}` : h('span', { class: 'status-pill bad', text: '连不上' })],
      ];
      const parts = [h('dl', { class: 'kv' }, ...kv.flatMap(([k, v]) => [h('dt', { text: k }), h('dd', null, v)]))];
      if (!reports.length) parts.push(h('div', { class: 'empty-note muted', text: '现在没有人在上传' }));
      for (const r of reports) {
        const flags = [];
        if (r.relayOff) flags.push(pill('warn', '已关闭高速通道'));
        else if (r.relayPaused) flags.push(pill('warn', `高速通道暂停：${r.relayPaused}`));
        const rows = [];
        for (const g of r.groups) {
          const left = g.files - g.doneFiles;
          rows.push(h('div', { class: 'us-row' },
            h('div', { class: 'us-top' }, h('img', { src: '/icons/folder.svg', alt: '' }), h('b', { class: 'us-name', text: g.name, title: g.name }),
              g.paused ? pill('warn', '已暂停') : null, g.failedFiles ? pill('bad', `${g.failedFiles} 个失败`) : null,
              h('span', { class: 'us-rate', text: g.rate ? formatRate(g.rate) : '' })),
            bar(g.bytes, g.size, g.paused),
            h('div', { class: 'us-sub muted', text: `${g.doneFiles}/${g.files} 个文件 · ${formatSize(g.bytes)} / ${formatSize(g.size)}${g.rate && left ? ` · 剩余约 ${formatDuration((g.size - g.bytes) / g.rate)}` : ''}${g.now.length ? ` · 正在传：${g.now.join('、')}` : ''}` })));
        }
        for (const t of r.tasks) {
          rows.push(h('div', { class: 'us-row' },
            h('div', { class: 'us-top' }, h('img', { src: iconFor({ name: t.name, type: 1 }), alt: '' }), h('span', { class: 'us-name', text: t.name, title: t.name }),
              t.state === 'paused' ? pill('warn', '已暂停') : t.state === 'waiting' ? pill('', '排队中') : null,
              h('span', { class: 'us-rate', text: t.rate ? formatRate(t.rate) : '' })),
            t.state === 'uploading' ? bar(t.bytes, t.size, false) : null,
            h('div', { class: 'us-sub muted', text: `${t.state === 'uploading' ? `${formatSize(t.bytes)} / ` : ''}${formatSize(t.size)}${t.state === 'uploading' && t.rate ? ` · 剩余约 ${formatDuration((t.size - t.bytes) / t.rate)}` : ''}` })));
        }
        if (r.moreWaiting) rows.push(h('div', { class: 'us-sub muted', text: `还有 ${r.moreWaiting} 个文件排队或暂停` }));
        parts.push(h('div', { class: 'us-card' },
          h('div', { class: 'us-head' }, h('span', { class: `avatar ${avatarClass(r.username)}`, text: r.username.slice(0, 1) }),
            h('b', { text: r.username }), h('span', { class: 'muted', text: `${r.agent} · ${r.ip}` }), ...flags, h('span', { class: 'spacer' }),
            h('b', { class: 'us-total', text: r.rate ? formatRate(r.rate) : '' })),
          ...rows));
      }
      body.replaceChildren(h('div', { class: 'panel-body' }, ...parts));
      stamp.textContent = `更新于 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`;
    };
    const refresh = async () => {
      if (adminTab !== 'uploads' || !document.body.contains(body)) { clearInterval(uploadsTimer); return; }
      try { render(await api('GET', '/api/admin/uploads')); } catch (e) { body.replaceChildren(h('div', { class: 'panel-body error-text', text: e.message })); }
    };
    await refresh();
    uploadsTimer = setInterval(refresh, 3000);
  }

  async function linksTab(panel) {
    const btn = h('button', { class: 'danger' }, icon('trash'), '吊销全部文件床链接');
    btn.onclick = async () => {
      if (!(await confirmBox('所有已生成的文件床链接将立即失效（新生成的不受影响），确定吗？', { danger: true, ok: '吊销' }))) return;
      try { await api('POST', '/api/admin/links/revoke-all', {}); toast('已吊销全部文件床链接'); } catch (e) { fail(e); }
    };
    panel.replaceChildren(panelCard('外链', '', null,
      h('div', { class: 'panel-body' }, h('div', { class: 'danger-zone' },
        h('div', null, h('b', { text: '紧急处置' }), h('small', { text: '文件床链接经过签名，可设置有效期；创建者被禁用、删除或失去分享权限时，其链接自动失效。' })), btn))));
  }

  async function auditTab(panel) {
    const tbody = h('tbody');
    let before = 0;
    const more = h('button', { class: 'small', text: '加载更多' });
    const loadMore = async () => {
      more.disabled = true;
      try {
        const { entries } = await api('GET', `/api/admin/audit?limit=100${before ? `&before=${before}` : ''}`);
        for (const e of entries) {
          tbody.append(h('tr', null,
            h('td', { class: 'td-main' }, h('b', { text: e.action }), h('span', { class: `status-pill ${e.ok ? 'ok' : 'bad'}`, text: e.ok ? '成功' : '失败' })),
            td('时间', h('span', { class: 'muted', text: fmtTs(e.ts) })),
            td('用户', h('span', { text: e.username || '-' })),
            td('对象', h('span', { text: e.target + (e.detail ? ` (${e.detail})` : ''), title: e.target })),
            td('IP', h('span', { class: 'muted', text: e.ip }))));
          before = e.id;
        }
        if (!tbody.children.length) tbody.append(h('tr', null, h('td', { colspan: 5, class: 'empty', text: '暂无记录' })));
        more.hidden = entries.length < 100;
      } catch (e) { fail(e); } finally { more.disabled = false; }
    };
    more.onclick = loadMore;
    const table = h('table', { class: 'grid cards audit' }, h('thead', null, h('tr', null, ...['操作', '时间', '用户', '对象', 'IP'].map((t) => h('th', { text: t })))), tbody);
    panel.replaceChildren(panelCard('审计日志', '最近的登录、上传、分享和管理操作', null, h('div', { class: 'table-scroll' }, table), h('div', { class: 'panel-body' }, more)));
    await loadMore();
  }

  // ------------------------------------------------------------------ start
  hydrateIcons();
  boot();
})();
