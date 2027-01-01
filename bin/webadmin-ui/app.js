'use strict';
// Keystamp admin UI. No framework: views are built once, then patched in place on every poll, so
// nothing flickers, scroll and focus survive, and edits update the row you touched.
(() => {
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const esc = (s) => String(s == null ? '' : s).replaceAll(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const plural = (n, w) => n + ' ' + w + (n === 1 ? '' : 's'); // English only; kept for the Pro add-on

  // ---- i18n ------------------------------------------------------------------
  // Dictionaries come from /assets/i18n/<lang>.js. English is the fallback for any missing key.
  const DICTS = window.KS_I18N || {};
  const LANGS = { en: 'English', fi: 'Suomi', es: 'Español', pl: 'Polski', zh: '中文' };
  const LANG = (() => {
    let saved = null; try { saved = localStorage.getItem('ks-lang'); } catch { /* storage blocked */ }
    const guess = String((navigator.languages && navigator.languages[0]) || navigator.language || '').slice(0, 2).toLowerCase();
    return [saved, guess].find((l) => l && LANGS[l] && DICTS[l]) || 'en';
  })();
  const LOCALE = LANG === 'zh' ? 'zh-CN' : LANG;
  document.documentElement.lang = LANG;
  const own = (k) => (DICTS[LANG] || {})[k];
  const word = (k) => own(k) ?? (DICTS.en || {})[k] ?? k;
  const fill = (s, v, enc) => s.replaceAll(/\{(\w+)\}/g, (m, n) => (v && n in v ? enc(v[n]) : m));
  const t = (k, v) => fill(word(k), v, String);        // plain text
  const tx = (k, v) => fill(esc(word(k)), v, esc);      // text and values, safe inside HTML
  const tv = (k, v) => fill(esc(word(k)), v, String);   // text safe; values are HTML the caller already escaped
  const pl = (n, k) => { const c = k + '.' + new Intl.PluralRules(LOCALE).select(n); return t(own(c) == null ? k + '.other' : c, { n }); };
  function setLang(l) { try { localStorage.setItem('ks-lang', l); } catch { /* ignore */ } location.reload(); }
  function applyStatic() {
    $$('[data-i18n]').forEach((el) => { el.textContent = t(el.dataset.i18n); });
    $$('[data-i18n-aria]').forEach((el) => el.setAttribute('aria-label', t(el.dataset.i18nAria)));
    $$('select[data-lang]').forEach((s) => {
      s.innerHTML = Object.entries(LANGS).map(([c, n]) => '<option value="' + c + '"' + (c === LANG ? ' selected' : '') + '>' + n + '</option>').join('');
      s.onchange = () => setLang(s.value);
    });
  }

  const S = {
    csrf: null, view: null, ov: null, now: 0, keys: [], keysLoaded: false, cat: null,
    sort: 'last_seen', dir: -1, q: '', status: 'all', product: '',
    feed: [], lastId: 0, logs: [], logFilter: 'all', logQ: '', logRange: '', logApp: '', logCheckins: false, logMore: false, logNew: 0, logOpen: new Set(), logApps: null,
    openKey: null, drawerData: null, tick: 0, offline: false, idleMinutes: 30, built: {},
    sel: new Set(), rt: null, scroll: {},
  };

  // ---- API -------------------------------------------------------------------
  class ApiError extends Error { constructor(m, status, data) { super(m); this.status = status; this.data = data || {}; } }
  let edits = 0; // goes up with every change sent, so a list asked for before it can be told apart
  async function api(path, { method = 'GET', body, bg = false } = {}) {
    const headers = {}, session = S.csrf;
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (method !== 'GET' && S.csrf) headers['x-csrf-token'] = S.csrf;
    if (bg) headers['x-ks-poll'] = '1';
    let r;
    try { r = await fetch(path, { method, headers, credentials: 'same-origin', body: body === undefined ? undefined : JSON.stringify(body) }); }
    catch { setOffline(true); throw new ApiError(t('err.offline'), 0); }
    setOffline(false);
    let data = {}; try { data = await r.json(); } catch { /* empty */ }
    if (session && S.csrf !== session) throw new ApiError('Signed out', 401, data); // signed out while this was on its way
    if (r.status === 401 && data.error === 'signed out') { signedOut(true); throw new ApiError('Signed out', 401, data); }
    if (method !== 'GET') edits++;
    if (!r.ok) throw new ApiError(data.error || t('err.request', { status: r.status }), r.status, data);
    if (method !== 'GET' && timer) void poll(); // the counts follow at once
    return data;
  }
  const post = (path, body = {}) => api(path, { method: 'POST', body });
  // Reads something the user can change. An answer older than a change is asked for again, or null for a background poll.
  async function latest(path, bg = false) {
    for (;;) {
      const seen = edits, r = await api(path, { bg });
      if (seen === edits) return r;
      if (bg) return null;
    }
  }
  // Fetches a file and hands it to the browser as a download (keeps the CSRF header and cookie).
  async function download(path, { method = 'GET', body } = {}) {
    const headers = {};
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (method !== 'GET') headers['x-csrf-token'] = S.csrf;
    const r = await fetch(path, { method, headers, credentials: 'same-origin', body: body === undefined ? undefined : JSON.stringify(body) });
    if (!r.ok) { let d = {}; try { d = await r.json(); } catch { /* not json */ } if (r.status === 401 && d.error === 'signed out') signedOut(true); throw new ApiError(d.error || t('err.download', { status: r.status }), r.status, d); }
    const name = (/filename="([^"]+)"/.exec(r.headers.get('content-disposition') || '') || [])[1] || 'download';
    const url = URL.createObjectURL(await r.blob());
    const a = document.createElement('a'); a.href = url; a.download = name; document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }
  const money = (cents, cur = 'usd') => { try { return (cents / 100).toLocaleString(LOCALE, { style: 'currency', currency: cur.toUpperCase() }); } catch { return (cents / 100).toFixed(2) + ' ' + cur.toUpperCase(); } };

  // ---- formatting ------------------------------------------------------------
  const unit = (k, n) => t('u.' + k, { n });
  const agoT = (v) => t('time.ago', { t: v });
  function ago(ts, now = S.now) {
    if (ts == null) return t('time.never');
    const s = Math.max(0, now - ts);
    if (s < 45) return t('time.now');
    if (s < 3600) return agoT(unit('m', Math.round(s / 60)));
    if (s < 86_400) return agoT(unit('h', Math.floor(s / 3600)));
    if (s < 86_400 * 30) return agoT(unit('d', Math.floor(s / 86_400)));
    return fmtDate(ts);
  }
  function short(ts, now = S.now) {
    const s = Math.max(0, now - ts);
    if (s < 60) return unit('s', s); if (s < 3600) return unit('m', Math.floor(s / 60)); if (s < 86_400) return unit('h', Math.floor(s / 3600)); return unit('d', Math.floor(s / 86_400));
  }
  // One formatter each: making a new one per cell was most of the time a long key table took.
  const DATE = new Intl.DateTimeFormat(LOCALE, { year: 'numeric', month: 'short', day: 'numeric' });
  const DATE_TIME = new Intl.DateTimeFormat(LOCALE, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  const fmtTs = (f, ts) => { if (ts == null) return ''; const d = new Date(ts * 1000); return Number.isNaN(d.getTime()) ? String(d) : f.format(d); };
  const fmtDate = (ts) => fmtTs(DATE, ts);
  const fmtFull = (ts) => fmtTs(DATE_TIME, ts);
  function expiry(e, now = S.now, pending = null) {
    if (e == null) return pending != null ? { text: tx('exp.pending', { days: pl(pending, 'n.day') }), cls: '' } : { text: tx('common.never'), cls: 'faint' };
    const l = e - now;
    if (l <= 0) return { text: tx('exp.expired', { date: fmtDate(e) }), cls: 'warn' };
    const d = Math.floor(l / 86_400);
    return { text: d >= 1 ? t('exp.inDays', { days: pl(d, 'n.day') }) : t('exp.inHours', { n: Math.max(1, Math.floor(l / 3600)) }), cls: d < 7 ? 'warn' : '' };
  }
  function dur(s) { if (s < 3600) return unit('m', Math.floor(s / 60)); if (s < 86_400) return unit('h', Math.floor(s / 3600)) + ' ' + unit('m', Math.floor((s % 3600) / 60)); return unit('d', Math.floor(s / 86_400)) + ' ' + unit('h', Math.floor((s % 86_400) / 3600)); }
  const num = (n) => Number(n || 0).toLocaleString(LOCALE);

  const STATUS = { active: ['green', t('status.active')], new: ['blue', t('status.new')], expired: ['amber', t('status.expired')], banned: ['red', t('status.banned')] };
  // A "trial" plan of kind "trial" from policy "trial" reads as one word, not three.
  const kindOf = (kind, plan) => { const l = KIND_LABEL[kind] || kind; return kind !== plan && l.toLowerCase() !== String(plan).toLowerCase() && l; };
  const planMeta = (s) => { const x = [kindOf(s.kind, s.plan), s.policy && s.policy !== s.plan && t('plan.policy', { name: s.policy })].filter(Boolean); return x.length ? ' <span class="faint">' + esc(x.join(', ')) + '</span>' : ''; };
  const statusHtml = (st) => { const [c, l] = STATUS[st] || ['', st]; return '<span class="status ' + c + '">' + esc(l) + '</span>'; };
  const ICONS = {
    extend: 'M2.5 4h11v9.5h-11zM2.5 7h11M5.5 2.5V5M10.5 2.5V5M8 8.7v3.2M6.4 10.3h3.2',
    lifetime: 'M8 8C6.8 6.3 5.6 5.5 4.4 5.5a2.5 2.5 0 0 0 0 5C5.6 10.5 6.8 9.7 8 8s2.4-2.5 3.6-2.5a2.5 2.5 0 0 1 0 5C10.4 10.5 9.2 9.7 8 8z',
    reset: 'M3.2 8a5 5 0 1 0 1.6-3.7L3 6M3 2.8V6h3.2',
    'key-ips': 'M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11zM2.5 8h11M8 2.5c-3 3.3-3 7.7 0 11 3-3.3 3-7.7 0-11',
    'key-metadata': 'M6 2.5c-1.5 0-2 .7-2 2v1.7C4 7.4 3.5 8 2.5 8c1 0 1.5.6 1.5 1.8v1.7c0 1.3.5 2 2 2M10 2.5c1.5 0 2 .7 2 2v1.7c0 1.2.5 1.8 1.5 1.8-1 0-1.5.6-1.5 1.8v1.7c0 1.3-.5 2-2 2',
    ban: 'M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11zM4.2 11.8l7.6-7.6',
    unban: 'M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11zM5.4 8.2l1.8 1.8 3.4-3.8',
    delete: 'M3 4.5h10M6 4.5V3h4v1.5M4.5 4.5l.5 9h6l.5-9M6.8 7v4M9.2 7v4',
    copy: 'M5.5 5.5h8v8h-8zM10.5 5.5v-3h-8v8h3',
  };
  const icon = (n) => '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="' + ICONS[n] + '"/></svg>';

  const EVENTS = {
    license_ok: ['green', t('ev.license_ok')], license_fail: ['red', t('ev.license_fail')],
    heartbeat_ok: ['', t('ev.heartbeat_ok')], heartbeat_fail: ['red', t('ev.heartbeat_fail')],
    admin_login: ['accent', t('ev.admin_login')], admin_login_fail: ['red', t('ev.admin_login_fail')], admin_reauth_fail: ['red', t('ev.admin_reauth_fail')],
    admin_mint: ['accent', t('keys.created')], admin_ban: ['accent', t('keys.banned')], admin_unban: ['accent', t('keys.unbanned')],
    admin_reset_hwid: ['accent', t('ev.admin_reset_hwid')], admin_release: ['accent', t('ev.admin_release')], admin_delete: ['accent', t('keys.deleted')],
    admin_extend: ['accent', t('ev.admin_extend')], admin_lifetime: ['accent', t('ev.admin_lifetime')], admin_plan: ['accent', t('ev.admin_plan')],
    admin_note: ['accent', t('ev.admin_note')], admin_features: ['accent', t('ev.admin_features')], admin_lockdown: ['accent', t('ev.admin_lockdown')],
    admin_product_lock: ['accent', t('ev.admin_product_lock')], admin_token_rotate: ['accent', t('ev.admin_token_rotate')],
    admin_password_set: ['accent', t('ev.admin_password_set')], admin_2fa_on: ['accent', t('ev.admin_2fa_on')], admin_2fa_off: ['accent', t('ev.admin_2fa_off')],
    admin_signout_others: ['accent', t('ev.admin_signout_others')],
    ls_activate_ok: ['green', t('ev.ls_activate_ok')], ls_activate_fail: ['red', t('ev.ls_activate_fail')], ls_validate_ok: ['', t('ev.ls_validate_ok')], ls_validate_fail: ['red', t('ev.ls_validate_fail')],
    ls_deactivate_ok: ['', t('ev.ls_deactivate_ok')], ls_deactivate_fail: ['red', t('ev.ls_deactivate_fail')], admin_ls_api: ['accent', t('ev.admin_ls_api')], machine_swapped: ['green', t('ev.machine_swapped')],
  };
  function evLabel(ev) {
    if (EVENTS[ev]) return EVENTS[ev];
    const c = /fail|refus|denied/.test(ev) ? 'red' : /ok$/.test(ev) ? 'green' : ev.startsWith('admin') ? 'accent' : '';
    const t = ev.replace(/^admin_/, 'admin ').replaceAll('_', ' ');
    return [c, t.charAt(0).toUpperCase() + t.slice(1)];
  }
  const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']); // the server won't block these: behind a tunnel they are every visitor
  const REASONS = { ip_limit: t('reason.ip_limit'), hwid_mismatch: t('reason.hwid_mismatch'), seat_limit: t('reason.seat_limit'), blocked: t('reason.blocked'), banned: t('keys.banned'), expired: t('reason.expired'), invalid_key: t('reason.invalid_key'),
    concurrent_limit: t('reason.concurrent_limit'), not_activated: t('reason.not_activated'), locked: t('reason.locked'), bad_request: t('reason.bad_request'), tampered: t('reason.tampered'),
    floating: t('reason.floating'), no_instance: t('reason.no_instance') };
  const reasonText = (r) => REASONS[r] || r || '';
  const detailText = (e) => (/_fail$/.test(e.event) ? reasonText(e.detail) : e.detail || '');
  const evName = (ev) => { const [c, l] = evLabel(ev); return '<span class="dot ' + c + '"></span><span>' + esc(l) + '</span>'; };

  // ---- DOM helpers -----------------------------------------------------------
  function press(b, on) { b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); }
  function setText(el, v) { if (el && el.textContent !== String(v)) el.textContent = v; }
  // Same shape: only the texts and attributes that differ are written, so focus and selected text survive.
  const sameShape = (a, b) => a.nodeName === b.nodeName && a.childNodes.length === b.childNodes.length && [...a.childNodes].every((c, i) => sameShape(c, b.childNodes[i]));
  function patch(a, b) {
    if (a.nodeType !== 1) { if (a.data !== b.data) a.data = b.data; return; }
    for (const { name } of [...a.attributes]) if (!b.hasAttribute(name)) a.removeAttribute(name);
    for (const { name, value } of b.attributes) if (a.getAttribute(name) !== value) a.setAttribute(name, value);
    a.childNodes.forEach((c, i) => patch(c, b.childNodes[i]));
  }
  function setHTML(el, h) {
    if (!el || el._h === h) return;
    el._h = h;
    if (el.firstChild) {
      const next = el.cloneNode(false); next.innerHTML = h;
      if (sameShape(el, next)) { el.childNodes.forEach((c, i) => patch(c, next.childNodes[i])); return; }
    }
    el.innerHTML = h;
  }
  // Keyed list update: reuse nodes by id, touch only rows whose markup changed, keep order.
  function reconcile(box, items, { id, html, tag = 'div', init, cls, flashNew = false }) {
    const have = new Map();
    for (const el of [...box.children]) if (el.dataset.id != null && !have.has(el.dataset.id)) have.set(el.dataset.id, el); else el.remove(); // two equal events share an id
    const first = !box._seeded; box._seeded = true;
    items.forEach((it, i) => {
      const k = String(id(it));
      let el = have.get(k);
      if (el) have.delete(k);
      else { el = document.createElement(tag); el.dataset.id = k; if (init) init(el, it); if (flashNew && !first) el.classList.add(tag === 'tr' ? 'flash' : 'new'); }
      setHTML(el, html(it));
      if (cls) for (const [c, on] of Object.entries(cls(it))) el.classList.toggle(c, !!on);
      if (box.children[i] !== el) box.insertBefore(el, box.children[i] || null);
    });
    for (const el of have.values()) el.remove();
  }
  function flashRow(key) { const tr = $('#keysBody tr[data-id="' + CSS.escape(key) + '"]'); if (tr) { tr.classList.remove('flash'); void tr.offsetWidth; tr.classList.add('flash'); } }
  // Loaders, ported from the loader set kai picked: a ring that ends in a tick on buttons,
  // a thin bar under the top bar while a page loads, bone rows in empty tables, and dots.
  const SPIN = '<span class="ld-spinner" aria-hidden="true"><svg class="ring" viewBox="0 0 24 24"><circle class="track" cx="12" cy="12" r="9"/><circle class="arc" cx="12" cy="12" r="9"/></svg><svg viewBox="0 0 24 24"><path class="tick" pathLength="1" d="m8.25 12.25 2.5 2.5 5-5.5"/></svg></span>';
  const DOTS = '<span class="ld-dots" aria-hidden="true"><i><b></b></i><i><b></b></i><i><b></b></i></span>';
  function loadingLine(label = t('common.loading')) { return '<div class="loading-line" role="status">' + DOTS + '<span class="sr-only">' + esc(label) + '</span></div>'; }
  function skelRows(cols, n = 6) {
    let h = '';
    for (let r = 0; r < n; r++) {
      h += '<tr class="skel" aria-hidden="true">';
      for (let c = 0; c < cols; c++) h += '<td><span class="ld-bone w' + ((r + c * 2) % 6) + '"></span></td>';
      h += '</tr>';
    }
    return h;
  }
  async function busy(btn, fn) {
    if (!btn) return fn();
    if (btn._running === true) return new Promise(() => {}); // the keyboard can press a busy button: the caller just stops here
    if (btn._ldT) { clearTimeout(btn._ldT); btn.classList.remove('finishing'); }
    let sp = $('.ld-spinner', btn);
    if (!sp) { btn.insertAdjacentHTML('beforeend', SPIN); sp = btn.lastElementChild; }
    sp.classList.remove('done');
    btn._running = true;
    btn.classList.add('busy');
    btn.setAttribute('aria-busy', 'true');
    const clear = () => { btn._ldT = null; btn.classList.remove('busy', 'finishing'); btn.removeAttribute('aria-busy'); sp.remove(); };
    try {
      const r = await fn();
      if (btn.isConnected) { sp.classList.add('done'); btn.classList.add('finishing'); btn._ldT = setTimeout(clear, 650); }
      else clear();
      return r;
    } catch (e) { clear(); throw e; } finally { btn._running = false; }
  }
  function routeBar(on) {
    const b = $('#routeBar');
    if (!b) return;
    clearTimeout(b._t);
    if (on) { b.classList.remove('done'); b.classList.add('on'); return; }
    if (!b.classList.contains('on')) return;
    b.classList.add('done');
    b._t = setTimeout(() => b.classList.remove('on', 'done'), 320);
  }

  function toast(msg, kind = '') {
    const t = document.createElement('div');
    t.className = kind === 'error' ? 'toast error' : 'toast';
    t.innerHTML = '<span class="dot ' + (kind === 'error' ? 'red' : 'green') + '"></span><span>' + esc(msg) + '</span>';
    $('#toasts').append(t);
    setTimeout(() => { t.classList.add('out'); setTimeout(() => t.remove(), 220); }, kind === 'error' ? 4200 : 2400);
  }
  const fail = (e) => { if (e && e.status !== 401) toast(e.message || t('err.generic'), 'error'); };

  // ---- modal -----------------------------------------------------------------
  let modalResolve = null, lastFocus = null, drawerReturnFocus = null;
  function openModal(html, onOpen) {
    lastFocus = document.activeElement;
    $('#modalCard').innerHTML = html;
    const h = $('#modalCard h2'); if (h) h.id = 'modalTitle'; // the dialog's accessible name
    $('#modal').classList.remove('hidden');
    if (onOpen) onOpen($('#modalCard'));
    const f = $('#modalCard [autofocus]') || $('#modalCard input, #modalCard select, #modalCard .btn.primary, #modalCard .btn');
    if (f) f.focus();
  }
  let modalShut = 0, downOn = null; // when a dialog last closed, and where the button went down
  document.addEventListener('pointerdown', (ev) => { downOn = ev.target; }, true);
  function closeModal(v = false) {
    if ($('#modal').classList.contains('hidden')) return;
    modalShut = Date.now();
    $('#modal').classList.add('hidden'); $('#modalCard').innerHTML = '';
    if (modalResolve) { const r = modalResolve; modalResolve = null; r(v); }
    if (lastFocus && lastFocus.focus) lastFocus.focus();
  }
  function confirmDialog({ title, text, ok = t('common.confirm'), danger = false }) {
    return new Promise((resolve) => {
      openModal('<h2>' + esc(title) + '</h2><p>' + text + '</p><div class="modal-foot"><button class="btn" data-m="cancel">' + tx('common.cancel') + '</button><button class="btn ' + (danger ? 'danger solid' : 'primary') + '" data-m="ok">' + esc(ok) + '</button></div>',
        (c) => { $('[data-m=cancel]', c).onclick = () => closeModal(false); $('[data-m=ok]', c).onclick = () => closeModal(true); setTimeout(() => $('[data-m=ok]', c).focus()); });
      modalResolve = resolve;
    });
  }
  // Browsers hand over '' for a number they cannot read, which would pass for a field left blank.
  function checkNumbers(form) {
    const i = $$('input[type=number]', form).find((x) => x.validity.badInput || x.validity.valueMissing);
    if (i) throw new ApiError(i.validationMessage, 400, { field: i.name });
  }
  // A modal with a form; submit(values, card) returns true to close or throws to show an error.
  function formDialog({ title, lead = '', fields, ok = t('common.save'), danger = false, submit, onOpen }) {
    openModal('<h2>' + esc(title) + '</h2>' + (lead ? '<p>' + lead + '</p>' : '') + '<form novalidate>' + fields +
      '<div class="form-error" data-err role="alert"></div><div class="modal-foot"><button type="button" class="btn" data-m="cancel">' + tx('common.cancel') + '</button><button type="submit" class="btn ' + (danger ? 'danger solid' : 'primary') + '" data-m="ok">' + esc(ok) + '</button></div></form>',
      (c) => {
        $('[data-m=cancel]', c).onclick = () => closeModal();
        $('form', c).onsubmit = async (ev) => {
          ev.preventDefault();
          const vals = Object.fromEntries(new FormData(ev.target));
          $$('input', c).forEach((i) => i.classList.remove('invalid'));
          setText($('[data-err]', c), '');
          try {
            checkNumbers(ev.target);
            const done = await busy($('[data-m=ok]', c), () => submit(vals, c));
            if (done !== false && ev.target.isConnected) closeModal(true); // dismissed meanwhile: another dialog may be open
          } catch (e) {
            setText($('[data-err]', c), e.message);
            const f = e.data && e.data.field && $('[name="' + e.data.field + '"]', c);
            if (f) { f.classList.add('invalid'); f.focus(); f.select(); }
          }
        };
        if (onOpen) onOpen(c);
      });
  }
  const field = (name, label, { type = 'text', value = '', hint = '', attrs = '' } = {}) =>
    '<div class="field"><label for="f-' + name + '">' + esc(label) + '</label><input id="f-' + name + '" name="' + name + '" type="' + type + '" value="' + esc(value) + '" ' + attrs + '>' + (hint ? '<div class="hint">' + esc(hint) + '</div>' : '') + '</div>';

  async function copy(text) {
    try { await navigator.clipboard.writeText(text); toast(t('common.copied')); }
    catch { toast(t('common.copyManual'), 'error'); }
  }

  // ---- sign-in ---------------------------------------------------------------
  let authMode = 'login', ticket = null;
  function showAuth(mode, note = '') {
    authMode = mode;
    $('#boot').classList.add('hidden'); $('#app').classList.add('hidden'); $('#auth').classList.remove('hidden');
    closeDrawer(true); closeModal();
    const F = $('#authFields');
    if (mode === 'setup') {
      setText($('#authTitle'), t('auth.setupTitle'));
      $('#authLead').innerHTML = tv('auth.setupLead', { path: '<span class="mono">keys/admin_token.txt</span>' });
      F.innerHTML = field('token', t('auth.token'), { type: 'password', attrs: 'autocomplete="off" required autofocus' }) +
        field('password', t('auth.newPassword'), { type: 'password', hint: t('auth.hint12pass'), attrs: 'autocomplete="new-password" required minlength="12"' }) +
        field('confirm', t('auth.confirm'), { type: 'password', attrs: 'autocomplete="new-password" required' });
      setText($('#authSubmit'), t('auth.createSubmit'));
    } else if (mode === 'totp') {
      setText($('#authTitle'), t('auth.totpTitle'));
      setText($('#authLead'), t('auth.totpLead'));
      F.innerHTML = '<div class="field"><input class="code-input" name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" pattern="[0-9]*" placeholder="000000" required autofocus></div>';
      setText($('#authSubmit'), t('auth.verify'));
    } else {
      setText($('#authTitle'), t('auth.signIn'));
      setText($('#authLead'), note || t('auth.enterPassword'));
      F.innerHTML = field('user', t('auth.user'), { attrs: 'autocomplete="username" spellcheck="false"' }) +
        field('password', t('common.password'), { type: 'password', attrs: 'autocomplete="current-password" required' });
      setText($('#authSubmit'), t('auth.signIn'));
    }
    setText($('#authErr'), mode === 'login' ? '' : note);
    const f = $('#authFields input'); if (f) f.focus();
  }
  async function authSubmit(ev) {
    ev.preventDefault();
    const v = Object.fromEntries(new FormData(ev.target));
    const err = $('#authErr'); setText(err, '');
    try {
      await busy($('#authSubmit'), async () => {
        let r;
        if (authMode === 'setup') {
          if (v.password !== v.confirm) throw new Error(t('auth.mismatch'));
          r = await post('/admin/api/auth/setup', { token: v.token.trim(), password: v.password });
        } else if (authMode === 'totp') {
          r = await post('/admin/api/auth/totp', { ticket, code: v.code });
        } else {
          r = await post('/admin/api/auth/login', { user: v.user, password: v.password });
          if (r.step === 'totp') { ticket = r.ticket; showAuth('totp'); return; }
        }
        // Whoever was signed in here before may have had a different role: drop everything they loaded.
        if (Object.keys(S.built).length) return location.reload();
        S.csrf = r.csrf; ticket = null; S.role = r.role || 'owner';
        enterApp();
      });
    } catch (e) {
      if (e.data && e.data.restart) { showAuth('login', e.message); setText($('#authErr'), e.message); return; }
      setText(err, e.message);
      const inp = $('#authFields input:last-of-type') || $('#authFields input');
      if (authMode === 'totp' && inp) { inp.value = ''; inp.focus(); }
      else if (authMode === 'login' && inp) { inp.select(); }
    }
  }
  function signedOut(expired) {
    if (!S.csrf) return;
    S.csrf = null; stopPolling();
    showAuth('login', expired ? t('auth.ended', { n: S.idleMinutes }) : '');
    // Nothing that was loaded stays behind the sign-in form. S.built stays: it makes the next sign-in reload the page.
    $$('.view, #drawer').forEach((el) => { el.innerHTML = ''; });
    Object.assign(S, { ov: null, keys: [], keysLoaded: false, keysSeen: null, shown: [], cat: null, feed: [], lastId: 0, logs: [], logMore: false, logNew: 0, logApps: null, rt: null, wh: null, scene: null });
    S.sel.clear();
  }
  async function logout() {
    try { await post('/admin/api/auth/logout'); } catch (e) { return fail(e); } // still signed in: say so
    S.csrf = null; stopPolling(); location.reload(); // the reload also drops everything that was loaded
  }

  // ---- shell & routing --------------------------------------------------------
  const TITLES = { overview: t('nav.overview'), keys: t('nav.keys'), customers: t('nav.customers'), sales: t('nav.sales'), apps: t('nav.apps'), releases: t('nav.releases'), activity: t('nav.activity'), blocklist: t('nav.blocklist'), logs: t('nav.logs'), settings: t('nav.settings') };
  function enterApp() {
    $('#boot').classList.add('hidden'); $('#auth').classList.add('hidden'); $('#app').classList.remove('hidden');
    // The server refuses these for support anyway; hiding them just avoids dead ends.
    $$('[data-nav=settings], [data-nav=apps], [data-nav=customers], [data-nav=sales], [data-nav=releases], .page-head [data-action=mint]').forEach((a) => a.classList.toggle('hidden', S.role !== 'owner'));
    try { const [v, y] = (sessionStorage.getItem('ks-scroll') || '').split(' '); if (v === parseHash().view) S.restore = Number(y); sessionStorage.removeItem('ks-scroll'); } catch { /* storage blocked */ }
    route(); startPolling();
  }
  function watchFit(wrap) {
    if (!wrap || wrap._fit) return;
    const table = $('table', wrap);
    wrap._fit = new ResizeObserver(() => wrap.classList.toggle('fits', table.offsetWidth <= wrap.clientWidth));
    wrap._fit.observe(wrap); wrap._fit.observe(table);
  }
  function parseHash() {
    const m = /^#\/(\w+)(?:\/(.+))?$/.exec(location.hash || '');
    const view = m && TITLES[m[1]] ? m[1] : 'overview';
    let key = null; try { key = m && m[2] ? decodeURIComponent(m[2]) : null; } catch { /* a broken link opens the page without a key */ }
    return { view, key };
  }
  function route() {
    if (!S.csrf) return;
    const { view, key } = parseHash();
    if (view !== S.view) {
      if (S.view) S.scroll[S.view] = $('#main').scrollTop;
      S.view = view;
      $$('.view').forEach((v) => v.classList.toggle('hidden', v.id !== 'v-' + view));
      $$('[data-nav]').forEach((a) => { const on = a.dataset.nav === view; a.classList.toggle('on', on); if (on) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current'); });
      setText($('#pageTitle'), TITLES[view]);
      document.title = TITLES[view] + ' · ' + document.title.split(' · ').pop();
      build(view);
      if (view === 'keys' || view === 'customers') watchFit($('#v-' + view + ' .table-wrap'));
      $('#main').scrollTop = S.scroll[view] || 0; // every page scrolls the same element
      void load(view); // load() shows its own errors
    }
    if (key && key !== S.openKey) void openKey(key);
    if (!key && S.openKey) closeDrawer(true);
  }
  function go(hash) { if (location.hash !== hash) location.hash = hash; }

  // ---- polling ---------------------------------------------------------------
  let timer = null, polling = 0; // when the poll now running began
  function startPolling() { stopPolling(); polling = 0; void poll(); timer = setInterval(poll, 5000); }
  function stopPolling() { if (timer) clearInterval(timer); timer = null; }
  async function poll() {
    const began = Date.now();
    if (document.hidden || !S.csrf || began - polling < 30_000) return; // one at a time, but a request that hangs does not stop polling for good
    polling = began;
    S.tick++;
    try {
      const [ov, act] = await Promise.all([latest('/admin/api/overview', true), api('/admin/api/activity?since=' + S.lastId, { bg: true })]);
      if (ov) applyOverview(ov);
      if (S.retry) { const v = S.retry; S.retry = null; if (v === S.view) await load(v); } // this page could not load while the server was away
      const events = act.events.filter((e) => e.id > S.lastId);
      if (events.length) {
        S.feed = events.concat(S.feed).slice(0, 60);
        S.lastId = Math.max(...events.map((e) => e.id));
      }
      S.fed = true;
      if (S.view === 'overview') updateOverview();
      if (S.view === 'activity') updateActivity();
      if (S.view === 'settings') renderServerSettings(); // someone else may have switched lockdown
      if (S.view === 'keys' && S.tick % 2 === 0) await loadKeys(true);
      if (S.view === 'logs' && S.tick % 3 === 0) await loadLogs(true);
      const ev = EXT.views[S.view];
      if (ev && ev.poll) await ev.poll(S.tick);
      if (S.openKey && S.tick % 2 === 0) await refreshDrawer(true);
    } catch { /* offline state shown in sidebar */ } finally { if (polling === began) polling = 0; }
  }
  function setOffline(on) {
    if (S.offline === on) return;
    S.offline = on;
    renderSys();
  }
  // Server status: the state in words, a fact under it, and a stamp whose shape changes with the state.
  function renderSys() {
    const ov = S.ov, el = $('#sysState');
    const [cls, mark, label, fact] = S.offline ? ['lost', '', t('sys.reconnecting'), ov ? t('sys.lastReached', { time: new Date(S.now * 1000).toLocaleTimeString(LOCALE, { hour: '2-digit', minute: '2-digit' }) }) : '']
      : !ov ? ['', '', t('sys.connecting'), '']
      : ov.lockdown ? ['locked', '<path d="M.5 10h19"/>', t('reason.locked'), ov.server.lockChanged ? t('sys.lockedSince', { ago: ago(+ov.server.lockChanged) }) : '']
      : ['serving', '<rect class="core" x="6" y="6" width="8" height="8" rx="1"/>', t('sys.serving'), ov.server.lastCheck ? t('sys.lastCheck', { ago: ago(ov.server.lastCheck) }) : t('sys.noChecks')];
    el.className = 'sys ' + cls;
    el.title = fact ? label + '\n' + fact : label; // the narrow sidebar shows only the stamp
    const wide = $('#scState'); if (wide) wide.className = el.className;
    for (const box of [el, wide]) if (box) setHTML(box, '<svg viewBox="0 0 20 20" aria-hidden="true"><rect x="2.5" y="2.5" width="15" height="15" rx="2.5"/>' + mark + '</svg><span><b>' + esc(label) + '</b>' + (fact ? '<span>' + esc(fact) + '</span>' : '') + '</span>');
  }
  function applyOverview(ov) {
    S.ov = ov; S.now = ov.now;
    $('#lockBanner').classList.toggle('hidden', !ov.lockdown);
    renderPro();
    renderSys();
    const n = $('#navOnline'); if (n) setText(n, ov.keys.online || '');
  }
  async function load(view) {
    drawScene();
    routeBar(true);
    try {
      if (!S.ov) applyOverview(await api('/admin/api/overview', { bg: true }));
      if (view === 'overview') updateOverview();
      if (view === 'keys') await loadKeys();
      if (view === 'activity') updateActivity();
      if (EXT.views[view]) await EXT.views[view].load(false);
      if (view === 'apps') await loadApps();
      if (view === 'releases') await loadReleases();
      if (view === 'logs') await loadLogs(S.logs.length > 0); // coming back keeps the place and the opened events
      if (view === 'blocklist') await loadBlocklist();
      if (view === 'settings') await Promise.all([loadSettings(), renderTeam()]);
    } catch (e) { if (e.status === 0) S.retry = view; fail(e); } finally { routeBar(false); }
    if (S.restore && view === S.view && !$('#main').scrollTop) $('#main').scrollTop = S.restore; // after a reload
    S.restore = 0;
  }

  // ---- views: build once -------------------------------------------------------
  function build(view) {
    if (S.built[view]) return;
    S.built[view] = true;
    const el = $('#v-' + view);
    if (view === 'overview') {
      // Overview dashboard. Everything here is fixed markup; numbers arrive later via setText/countTo.
      const kpi = (id, l) => '<div class="kpi"><div class="l">' + esc(l) + '</div><div class="v" id="' + id + '">–</div><div class="d" id="' + id + 'd">&nbsp;</div></div>';
      el.innerHTML =
        '<div class="dash">' +
          '<div class="panel kpis">' +
            '<div class="kpi"><div class="l">' + tx('ov.weekChecks') + '</div><div class="v" id="stWeek">–</div><div class="d"><span id="stWeekDelta" class="delta flat">–</span><span id="stWeekd">' + tx('ov.vsPrev7') + '</span></div>' +
              '</div>' +
            kpi('stTotal', t('ov.totalKeys')) +
            kpi('stActive', t('status.active')) +
            kpi('stOnline', t('ov.onlineNow')) +
            kpi('stAttn', t('ov.expOrBan')) +
          '</div>' +
          '<div class="panel pair span-12"><div class="span-8"><div class="pane-head"><div><h2>' + tx('ov.checksPerDay') + '</h2><div class="sub">' + tx('ov.checks14') + '</div></div><span class="spacer"></span>' +
            '<div class="legend2"><span><i class="prev"></i>' + tx('ov.weekBefore') + '</span><span><i></i>' + tx('ov.thisWeek') + '</span></div></div>' +
            '<div class="barsx" id="bx"><div class="plot" id="bxPlot" role="img" aria-labelledby="bxDesc"><span class="lens" id="bxLens"></span></div><div class="xl" id="bxX"></div><div class="tip" id="bxTip"></div>' +
            '<p class="sr-only" id="bxDesc"></p><p class="empty-note hidden" id="bxEmpty">' + tx('ov.noChecks14') + '</p></div></div>' +
          '<div class="span-4"><div class="pane-head"><div><h2>' + tx('ov.checkSuccess') + '</h2><div class="sub">' + tx('ov.last24') + '</div></div></div>' +
            '<div class="gauge"><div class="dial"><svg viewBox="0 0 220 124" id="gSvg" role="img" aria-labelledby="gDesc"><desc id="gDesc"></desc></svg>' +
            '<div class="read"><b id="gPct">–</b><span>' + tx('ov.ofChecksPassed') + '</span></div></div>' +
            '<div class="split"><span><i class="k-active"></i>' + tv('ov.nPassed', { n: '<b id="ok24">0</b>' }) + '</span><span><i class="k-banned"></i>' + tv('ov.nFailed', { n: '<b id="fail24">0</b>' }) + '</span></div>' +
            '<div class="split faint small"><span>' + tv('ov.lastHour', { ok: '<b id="ok1h">0</b>', fail: '<b id="fail1h">0</b>' }) + '</span></div></div></div></div>' +
          '<div class="panel span-12" id="usersPanel"><div class="users-head">' +
            '<div><div class="big" id="uTotal">–</div><div class="cap">' + tx('ov.users') + ' <span class="faint">· ' + tx('ov.usersSub') + '</span></div></div>' +
            '<div class="side"><div><b id="uNew">–</b><span>' + tx('ov.new30') + '</span></div><div><b id="uToday">–</b><span>' + tx('ov.activeToday') + '</span></div></div>' +
            '<div class="seg" id="uSeg"><button data-useries="total" class="on" aria-pressed="true">' + tx('ov.totalUsers') + '</button><button data-useries="active" aria-pressed="false">' + tx('ov.activeEachDay') + '</button></div>' +
          '</div><div class="uchart" id="uChart"><svg id="uSvg" role="img" aria-labelledby="uDesc"><desc id="uDesc"></desc></svg><div class="tip" id="uTip"></div><p class="empty-note hidden" id="uEmpty">' + tx('ov.noUsers') + '</p></div>' +
          '<table class="sr-only"><caption>' + tx('ov.usersCaption') + '</caption><thead><tr><th>' + tx('ov.day') + '</th><th>' + tx('ov.totalUsers') + '</th><th>' + tx('ov.activeThatDay') + '</th></tr></thead><tbody id="uTable"></tbody></table></div>' +
          '<div class="panel span-12"><div class="pane-head"><div><h2>' + tx('ov.reqPerDay') + '</h2><div class="sub">' + tx('ov.checks30') + '</div></div><span class="spacer"></span>' +
            '<div class="legend2"><span><i class="ok"></i>' + tx('ov.passed') + '</span><span><i class="bad"></i>' + tx('ov.failed') + '</span></div></div>' +
            '<div class="uchart" id="rChart"><svg id="rSvg" role="img" aria-labelledby="rDesc"><desc id="rDesc"></desc></svg><div class="tip" id="rTip"></div><p class="empty-note hidden" id="rEmpty">' + tx('ov.noChecks') + '</p></div>' +
            '<table class="sr-only"><caption>' + tx('ov.reqCaption') + '</caption><thead><tr><th>' + tx('ov.day') + '</th><th>' + tx('ov.passed') + '</th><th>' + tx('ov.failed') + '</th><th>' + tx('common.heartbeats') + '</th></tr></thead><tbody id="rTable"></tbody></table></div>' +
          '<div class="panel flush span-12"><div class="panel-head"><h2>' + tx('ov.failingKeys') + '</h2><span class="sub">' + tx('ov.failingSub') + '</span></div>' +
            '<div class="table-wrap"><table><thead><tr><th>' + tx('common.key') + '</th><th class="num">' + tx('ov.failed') + '</th><th>' + tx('ov.mostCommon') + '</th><th class="num">' + tx('ov.ips') + '</th><th class="num">' + tx('common.machines') + '</th><th>' + tx('ov.lastFailure') + '</th></tr></thead><tbody id="failKeys"></tbody></table></div>' +
            '<div id="failKeysEmpty" class="empty hidden">' + tx('ov.noFailKeys') + '</div></div>' +
          '<div class="panel pair span-12"><div class="span-7"><div class="pane-head"><div><h2>' + tx('ov.whenCheckIn') + '</h2><div class="sub">' + tx('ov.heatSub') + '</div></div></div>' +
            '<div class="heat"><div class="grid" id="hGrid"></div><div class="foot"><span>' + tx('ov.fewer') + '</span><i></i><i class="l1"></i><i class="l2"></i><i class="l3"></i><i class="l4"></i><span>' + tx('ov.more') + '</span><span class="read" id="hRead" aria-live="polite"></span></div></div></div>' +
          '<div class="span-5"><div class="pane-head"><div><h2>' + tx('ov.keysByStatus') + '</h2><div class="sub">' + tx('ov.everyKey') + '</div></div><span class="spacer"></span><a class="btn ghost sm" href="#/keys">' + tx('ov.openKeys') + '</a></div>' +
            '<div class="donut" id="dn"><div class="ring"><svg viewBox="0 0 160 160" aria-hidden="true"><circle class="track" cx="80" cy="80" r="62"/><g id="dnSegs"></g></svg><div class="mid"><b id="dnMid">–</b><span id="dnMidL">' + tx('ov.keysWord') + '</span></div></div><ul id="dnList"></ul></div></div></div>' +
          '<div class="panel flush pair span-12"><div class="span-5"><div class="panel-head"><h2>' + tx('ov.whyFailed') + '</h2><span class="sub">' + tx('ov.last24') + '</span></div><div class="panel-body" id="failReasons"></div></div>' +
          '<div class="span-7"><div class="panel-head"><h2>' + tx('ov.recent') + '</h2><span class="spacer"></span><a class="btn ghost sm" href="#/logs">' + tx('ov.allLogs') + '</a></div><div class="panel-body" id="ovFeed"></div></div></div>' +
        '</div>' +
        // past the last panel: the whole background, with the day's figures on one strip
        '<section class="scene" id="scene" aria-label="' + esc(t('ov.glance')) + '"><div class="scene-pin"><div class="scene-strip"><div class="sys" id="scState"></div><dl>' +
          [['week', 'ov.weekChecks'], ['rate', 'ov.checkSuccess'], ['online', 'ov.onlineNow'], ['active', 'ov.activeKeys'], ['users', 'ov.totalUsers']].map(([id, l]) => '<div><dt>' + tx(l) + '</dt><dd><span aria-hidden="true" data-sc="' + id + '"></span><span class="sr-only" data-sr="' + id + '"></span></dd></div>').join('') +
        '</dl><button type="button" class="btn" data-action="scene-top">' + UP + '<span>' + tx('ov.backTop') + '</span></button></div></div></section>';
      renderSys();
      $('#uSeg').addEventListener('click', (e) => {
        const b = e.target.closest('button[data-useries]'); if (!b) return;
        S.useries = b.dataset.useries;
        $$('#uSeg button').forEach((x) => press(x, x === b));
        drawUsers();
      });
      const svg = $('#uSvg');
      svg.addEventListener('pointermove', (e) => hoverUsers(e));
      svg.addEventListener('pointerleave', () => hoverUsers(null));
      new ResizeObserver(() => drawUsers()).observe($('#uChart'));
      new ResizeObserver(() => drawRequests()).observe($('#rChart'));
      $('#rSvg').addEventListener('pointermove', (e) => hoverRequests(e));
      $('#rSvg').addEventListener('pointerleave', () => hoverRequests(null));
      const plot = $('#bxPlot');
      plot.addEventListener('pointermove', (e) => hoverBars(e));
      plot.addEventListener('pointerleave', () => hoverBars(null));
      const hg = $('#hGrid');
      const hShow = (e) => { const c = e.target.closest('.cell'); if (c) setHTML($('#hRead'), c.dataset.read); };
      hg.addEventListener('pointerover', hShow); hg.addEventListener('focusin', hShow);
      hg.addEventListener('pointerleave', () => setHTML($('#hRead'), S.hPeak || ''));
      const dn = $('#dn');
      const dFocus = (k) => { dn.classList.toggle('focus', !!k); $$('#dn [data-k]').forEach((x) => x.classList.toggle('on', x.dataset.k === k)); };
      dn.addEventListener('pointerover', (e) => { const li = e.target.closest('[data-k]'); dFocus(li ? li.dataset.k : null); });
      dn.addEventListener('pointerleave', () => dFocus(null));
    }
    if (view === 'keys') {
      const bulkBtn = (act, label, cls = '') => '<button class="btn ghost sm' + cls + '" data-action="bulk" data-bulk="' + act + '">' + icon(act) + '<span>' + tx(label) + '</span></button>';
      el.innerHTML =
        '<div class="toolbar">' +
          '<div class="search"><svg viewBox="0 0 16 16"><circle cx="7" cy="7" r="4.5"/><path d="M10.5 10.5L14 14"/></svg><input id="keyQ" placeholder="' + esc(t('keys.search')) + '" autocomplete="off" spellcheck="false"><kbd>/</kbd></div>' +
          '<div class="seg" id="statusSeg"></div>' +
          '<select id="prodSel" class="hidden"></select>' +
          '<span class="spacer"></span><span class="muted small" id="keyCount"></span><button class="btn sm" data-action="export" data-what="keys">' + tx('keys.export') + '</button>' +
        '</div>' +
        '<span class="sr-only" id="bulkSay" role="status"></span>' +
        '<div class="bulk hidden" id="bulkBar" role="region" aria-label="' + esc(t('keys.selectedAria')) + '"><b id="bulkN"></b><button class="btn ghost sm" data-action="bulk-clear">' + tx('common.clear') + '</button><span class="spacer"></span>' +
          bulkBtn('extend', 'keys.extend') + bulkBtn('reset', 'keys.resetMachines') + bulkBtn('unban', 'keys.unban') + '<span class="bulk-sep" aria-hidden="true"></span>' + bulkBtn('ban', 'keys.ban', ' danger') + bulkBtn('delete', 'common.delete', ' danger') + '</div>' +
        '<div class="panel flush"><div class="table-wrap"><table><thead><tr id="keysHead"></tr></thead><tbody id="keysBody">' + skelRows(9) + '</tbody></table></div><div id="keysEmpty" class="empty hidden"></div></div>';
      let typed; $('#keyQ').addEventListener('input', (e) => { S.q = e.target.value; clearTimeout(typed); typed = setTimeout(updateKeys, 120); });
      $('#prodSel').addEventListener('change', (e) => { S.product = e.target.value; updateKeys(); });
      const cols = [[t('common.key'), 'key'], [t('common.status'), 'status'], [t('common.product'), 'product'], [t('common.plan'), 'plan'], [t('keys.machine'), 'bound'], [t('keys.checks'), 'uses', 'num'], [t('common.lastSeen'), 'last_seen'], [t('common.expires'), 'expires']];
      $('#keysHead').innerHTML = '<th class="selcol"><input type="checkbox" id="selAll" aria-label="' + esc(t('keys.selectAll')) + '"></th>' + cols.map(([l, k, c]) => '<th class="sort ' + (c || '') + '" data-sort="' + k + '" tabindex="0">' + esc(l) + ' <span class="arrow"></span></th>').join('');
      drawStatuses();
    }
    if (PRO_VIEWS[view]) {
      // These pages come with the Pro add-on. Without it, the page explains what it is.
      if (EXT.views[view]) EXT.views[view].build(el);
      else { el.innerHTML = proLock(view, ...PRO_VIEWS[view]); setLocked(view, true); renderPro(); }
    }
    if (view === 'apps') {
      el.innerHTML = '<div class="toolbar"><span class="muted">' + tx('apps.intro') + '</span><span class="spacer"></span><button class="btn primary" data-action="app-new">' + tx('apps.new') + '</button></div><div id="appList"></div>';
    }
    if (view === 'releases') {
      el.innerHTML = '<div class="panel"><div class="panel-head"><h2>' + tx('rel.upload') + '</h2><span class="sub" id="relMax"></span></div><div class="panel-body"><form id="relForm" class="grid-form" novalidate>' +
        '<div class="field"><label for="r-product">' + tx('rel.app') + '</label><select id="r-product" name="product"></select></div>' +
        field('version', t('rel.version'), { attrs: 'required spellcheck="false" autocomplete="off" placeholder="1.2.0"', hint: t('rel.versionHint') }) +
        field('branch', t('rel.branch'), { value: 'stable', attrs: 'spellcheck="false" autocomplete="off"', hint: t('rel.branchHint') }) +
        field('feature', t('rel.featureNeeded'), { attrs: 'spellcheck="false" autocomplete="off"', hint: t('rel.featureHint') }) +
        field('notes', t('rel.notes'), { attrs: 'autocomplete="off"' }) +
        '<div class="field"><label for="r-file">' + tx('rel.file') + '</label><input id="r-file" type="file" required></div>' +
        '<div class="form-error" data-err role="alert"></div><div><button class="btn primary" type="submit">' + tx('rel.draft') + '</button></div></form></div></div><div id="relList"></div>';
      $('#relForm').addEventListener('submit', uploadRelease);
    }
    if (view === 'activity') {
      el.innerHTML =
        '<div class="panel flush"><div class="panel-head"><h2>' + tx('ov.onlineNow') + '</h2><span class="sub" id="onlineSub"></span></div><div class="table-wrap"><table><thead><tr><th>' + tx('common.key') + '</th><th>' + tx('common.lastSeen') + '</th><th class="num">' + tx('act.checkins') + '</th></tr></thead><tbody id="onlineBody">' + skelRows(3, 3) + '</tbody></table></div><div id="onlineEmpty" class="empty hidden">' + tx('act.nobody') + '</div></div>' +
        '<div class="panel flush"><div class="panel-head"><h2>' + tx('act.live') + '</h2><span class="sub">' + tx('act.updates') + '</span></div><div class="panel-body" id="actFeed"></div></div>' +
        '<p class="muted small">' + tx('act.shared') + '</p>';
    }
    if (view === 'blocklist') {
      el.innerHTML = '<div class="toolbar"><span class="muted">' + tx('block.intro') + '</span><span class="spacer"></span><button class="btn primary" data-action="block-new">' + tx('block.new') + '</button></div>' +
        '<div class="panel flush"><div class="table-wrap"><table><thead><tr><th>' + tx('block.kind') + '</th><th>' + tx('common.value') + '</th><th>' + tx('common.note') + '</th><th class="num">' + tx('block.hits') + '</th><th>' + tx('block.added') + '</th><th></th></tr></thead><tbody id="blockBody"></tbody></table></div><div id="blockEmpty" class="empty hidden">' + tx('block.empty') + '</div></div>';
    }
    if (view === 'logs') {
      el.innerHTML =
        '<div class="toolbar"><div class="seg" id="logSeg">' +
          [['all', t('common.all')], ['license', t('logs.license')], ['fail', t('logs.failures')], ['admin', t('logs.admin')]].map(([k, l]) => '<button data-logf="' + k + '"' + (k === 'all' ? ' class="on"' : '') + ' aria-pressed="' + (k === 'all') + '">' + esc(l) + '</button>').join('') +
        '</div><div class="search"><svg viewBox="0 0 16 16"><circle cx="7" cy="7" r="4.5"/><path d="M10.5 10.5L14 14"/></svg><input id="logQ" placeholder="' + esc(t('logs.search')) + '" aria-label="' + esc(t('logs.search')) + '" autocomplete="off" spellcheck="false"></div>' +
          '<select id="logRange" aria-label="' + esc(t('logs.range')) + '">' + [['', t('logs.anyTime')], ['3600', t('logs.h1')], ['86400', t('logs.h24')], ['604800', t('logs.d7')], ['2592000', t('logs.d30')]].map(([v, l]) => '<option value="' + v + '">' + esc(l) + '</option>').join('') + '</select>' +
          '<select id="logApp" class="hidden" aria-label="' + esc(t('common.product')) + '"></select>' +
          '<span class="spacer"></span><label class="check"><input type="checkbox" id="logCheckins">' + tx('logs.checkins') + '</label><button class="btn sm" data-action="export" data-what="logs">' + tx('keys.export') + '</button></div>' +
        '<div class="panel flush log-panel"><button class="btn primary sm log-new hidden" id="logNew" data-action="log-new"></button><div class="table-wrap" id="logScroll"><table><thead><tr>' +
          [t('common.time'), t('common.event'), t('common.key'), t('logs.detail'), t('logs.ip')].map((l) => '<th>' + esc(l) + '</th>').join('') + '<th><span class="sr-only">' + tx('logs.details') + '</span></th></tr></thead><tbody id="logsBody">' + skelRows(6) + '</tbody></table>' +
          '<div id="logsEmpty" class="empty hidden"><span>' + tx('logs.none') + '</span><button class="btn sm" data-action="log-clear">' + tx('logs.clear') + '</button></div>' +
          '<div class="log-foot"><button class="btn sm hidden" id="logOlder" data-action="log-older">' + tx('logs.older') + '</button></div></div></div>';
      let typed; $('#logQ').addEventListener('input', (e) => { S.logQ = e.target.value; clearTimeout(typed); typed = setTimeout(reloadLogs, 250); });
      $('#logRange').addEventListener('change', (e) => { S.logRange = e.target.value; void reloadLogs(); });
      $('#logApp').addEventListener('change', (e) => { S.logApp = e.target.value; void reloadLogs(); });
      $('#logCheckins').addEventListener('change', (e) => { S.logCheckins = e.target.checked; void reloadLogs(); });
      // older events load by themselves near the end of the list; the button is for the keyboard and for a retry
      if (window.IntersectionObserver) new window.IntersectionObserver((es) => { if (es.some((x) => x.isIntersecting)) void olderLogs(); }).observe($('#logOlder'));
    }
    if (view === 'settings') {
      // Settings: a section index on wide screens, then one card per area. Every string here
      // is fixed text; the values filled in later go through setText/esc.
      const head = (title, sub, tag, hid) => '<div class="panel-head set-head"><div><h2>' + (hid ? '<span id="' + hid + '">' + esc(title) + '</span>' : esc(title)) + (tag ? ' <span class="pro-tag">Pro</span>' : '') + '</h2><p class="sub">' + esc(sub) + '</p></div></div>';
      const row = (ttl, s, ctl, sid) => '<div class="setting"><div class="set-txt"><div class="t">' + esc(ttl) + '</div><div class="s"' + (sid ? ' id="' + sid + '"' : '') + '>' + (s == null ? '&nbsp;' : esc(s)) + '</div></div>' + ctl + '</div>';
      const PALS = [['mono', t('set.palMono')], ['ocean', t('set.palOcean')], ['sage', t('set.palSage')], ['stamp', t('set.palStamp')]];
      const CHECK = '<svg class="ck" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 8.5l2.5 2.5L12 5.5"/></svg>';
      const SECTIONS = [['appearance', t('set.appearance')], ['security', t('set.security')], ['server', t('set.server')], ['pro', 'Keystamp Pro'], ['limits', t('set.limits')], ['alerts', t('set.alerts')], ['webhooks', t('set.webhooks')]]
        .concat(S.role === 'owner' ? [['users', t('team.logins')], ['apikeys', t('team.apiKeys')]] : [], [['backups', t('set.backups')]]);
      el.innerHTML = '<div class="settings set-layout">' +
        '<nav class="set-index" aria-label="' + esc(t('set.sections')) + '">' + SECTIONS.map(([id, l]) => '<button type="button" data-action="set-jump" data-to="set-' + id + '">' + esc(l) + '</button>').join('') + '</nav>' +
        '<div class="set-cards">' +
        '<section class="panel set-card" id="set-appearance" aria-labelledby="set-appearance-h">' + head(t('set.appearance'), t('set.appliesNow'), false, 'set-appearance-h') +
          row(t('set.theme'), t('set.themeSub'),
            '<div class="seg look-seg" role="group" aria-label="' + esc(t('set.theme')) + '">' +
              '<button type="button" data-action="theme-set" data-theme="light" aria-pressed="false"><svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="3"/><path d="M8 1v1.5M8 13.5V15M1 8h1.5M13.5 8H15M3 3l1 1M12 12l1 1M3 13l1-1M12 4l1-1"/></svg>' + tx('set.light') + '</button>' +
              '<button type="button" data-action="theme-set" data-theme="dark" aria-pressed="false"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M13 9.5A5.5 5.5 0 0 1 6.5 3a5.5 5.5 0 1 0 6.5 6.5z"/></svg>' + tx('set.dark') + '</button>' +
            '</div>') +
          row(t('set.language'), t('set.languageSub'), '<select data-lang aria-label="' + esc(t('set.language')) + '"></select>') +
          '<div class="setting stack"><div class="set-txt"><div class="t" id="palLabel">' + tx('set.colour') + '</div><div class="s">' + tx('set.colourSub') + '</div></div>' +
            '<div class="swatches" role="group" aria-labelledby="palLabel">' + PALS.map(([id, l]) => '<button type="button" class="swatch" data-action="palette" data-palette="' + id + '" aria-pressed="false"><i class="sw-' + id + '"><b></b><b></b><b></b></i><span>' + esc(l) + '</span>' + CHECK + '</button>').join('') + '</div></div>' +
          '<div class="setting stack"><div class="set-txt"><div class="t" id="bgLabel">' + tx('bg.title') + '</div><div class="s" id="bgHint"></div></div>' +
            '<h3 class="bg-group" id="bgImagesLabel">' + tx('bg.images') + '</h3>' +
            '<div class="bg-tiles" id="bgTiles" role="group" aria-labelledby="bgLabel bgImagesLabel" aria-describedby="bgHint"></div>' +
            '<div class="form-error" id="bgErr" role="alert"></div>' +
            '<div class="row hidden" id="bgOwn"><button type="button" class="btn sm" data-action="bg-upload">' + tx('bg.replace') + '</button><button type="button" class="btn sm" data-action="bg-remove">' + tx('bg.remove') + '</button></div>' +
            '<h3 class="bg-group" id="bgAnimatedLabel">' + tx('bg.animated') + '</h3>' +
            '<div class="bg-tiles" id="bgAnimated" role="group" aria-labelledby="bgLabel bgAnimatedLabel"></div>' +
            '<div class="row hidden" id="bgMotion"><button type="button" class="btn sm" data-action="bg-motion"></button></div>' +
            '<p class="s" id="bgPro">' + tx('bg.pro') + '</p><input type="file" id="bgFile" hidden></div>' +
        '</section>' +
        '<section class="panel set-card" id="set-security">' + head(t('set.security'), t('set.securitySub')) +
          row(t('common.password'), t('set.pwUsed'), '<button class="btn" data-action="change-password">' + tx('set.change') + '</button>', 'pwInfo') +
          row(t('set.2fa'), null, '<span id="totpBtn"></span>', 'totpInfo') +
          row(t('set.sessions'), null, '<button class="btn" data-action="signout-others">' + tx('set.signoutOthers') + '</button>', 'sessInfo') +
        '</section>' +
        '<section class="panel set-card" id="set-server">' + head(t('set.server'), t('set.serverSub')) +
          row(t('set.lockdown'), null, '<button class="switch" id="lockSwitch" data-action="lockdown-toggle" aria-label="' + esc(t('set.lockdown')) + '"></button>', 'lockInfo') +
          row(t('auth.token'), t('set.adminTokenSub'), '<button class="btn danger" data-action="rotate-token">' + tx('set.rotate') + '</button>') +
          '<div class="panel-body"><dl class="kv set-tiles" id="serverKv"></dl></div>' +
        '</section>' +
        '<section class="panel set-card set-pro" id="set-pro">' + head('Keystamp Pro', t('set.proSub'), true) +
          '<div class="panel-body"><p id="proState" class="pro-state">&nbsp;</p>' +
          '<form id="proForm" class="hidden" novalidate><div class="field"><label for="f-license">' + tx('set.proLicense') + '</label><textarea id="f-license" name="license" rows="3" spellcheck="false" autocomplete="off" placeholder="KSPRO1.…"></textarea></div>' +
          '<div class="form-error" data-err role="alert"></div><div class="row"><button class="btn primary" type="submit">' + tx('set.proActivate') + '</button><a class="btn ghost pro-link hidden" target="_blank" rel="noopener">' + tx('common.upgrade') + '</a></div></form>' +
          '<button class="btn danger hidden" id="proRemove" data-action="pro-remove">' + tx('set.proRemove') + '</button></div></section>' +
        '<section class="panel set-card" id="set-limits">' + head(t('set.limits'), t('set.limitsSub')) + '<div class="panel-body"><form id="limitsForm" class="grid-form" novalidate>' +
          field('trialsPerIpPerDay', t('set.trials'), { type: 'number', attrs: 'required min="0" max="1000"', hint: t('set.trialsHint') }) +
          field('ipRetentionDays', t('set.ipKeep'), { type: 'number', attrs: 'required min="0" max="3650"', hint: t('set.ipKeepHint') }) +
          field('heartbeatRetentionDays', t('set.hbKeep'), { type: 'number', attrs: 'required min="0" max="3650"', hint: t('set.hbKeepHint') }) +
          field('deleteExpiredAfterDays', t('set.delExpired'), { type: 'number', attrs: 'required min="0" max="3650"', hint: t('set.delExpiredHint') }) +
          '<div class="form-error" data-err role="alert"></div><div><button class="btn primary" type="submit">' + tx('set.saveLimits') + '</button></div></form></div></section>' +
        '<div id="proSettings"></div>' +
        '<section class="panel set-card" id="set-webhooks">' + head(t('set.webhooks'), t('set.webhooksSub')) +
          row(t('wh.endpoints'), t('wh.endpointsSub'), '<button class="btn" data-action="wh-add">' + tx('wh.addEndpoint') + '</button>') +
          '<div class="table-wrap"><table><thead><tr><th>' + tx('common.url') + '</th><th>' + tx('common.events') + '</th><th></th></tr></thead><tbody id="whBody"></tbody></table></div>' +
          '<div class="panel-body"><h3 class="small">' + tx('wh.recent') + '</h3><div class="table-wrap"><table><thead><tr><th>' + tx('common.time') + '</th><th>' + tx('common.event') + '</th><th>' + tx('common.status') + '</th><th>' + tx('wh.tries') + '</th></tr></thead><tbody id="whLog"></tbody></table></div></div></section>' +
        '<div id="teamSettings"></div>' +
        '<section class="panel set-card" id="set-backups">' + head(t('set.backups'), t('set.backupsSub')) +
          row(t('set.backupDl'), null, '<button class="btn" data-action="backup">' + tx('set.backupBtn') + '</button>', 'backupInfo') +
          '<div class="panel-body muted small set-note">' + tv('set.backupNote', { dir: '<span class="mono">keys/</span>' }) + '</div></section>' +
        '<p class="muted small set-foot">' + tv('set.moved', { link: '<a href="#/apps" class="link">' + esc(t('nav.apps')) + '</a>' }) + '</p>' +
      '</div></div>';
      $('#proSettings').innerHTML = EXT.settings.length ? EXT.settings.map((f) => f()).join('')
        : '<section class="panel set-card" id="set-alerts">' + head(t('set.alerts'), t('set.alertsSub'), true) + '<div class="panel-body"><p class="muted">' + tx('set.alertsBody') + '</p><a class="btn pro-link hidden" target="_blank" rel="noopener">' + tx('common.upgrade') + '</a></div></section>';
      // a Pro add-on panel has its own markup; give the index something to scroll to
      const firstExt = $('#proSettings > .panel'); if (firstExt && !firstExt.id) firstExt.id = 'set-alerts';
      $('#bgFile').addEventListener('change', saveBackground);
      renderBackgrounds();
      setLook({});
      applyStatic();
      renderPro();
    }
  }

  // ---- overview ----------------------------------------------------------------
  // Numbers count up from where they were (or from 0 on first show). Reduced motion: jump.
  const REDUCED = matchMedia('(prefers-reduced-motion: reduce)');
  function countTo(el, to, fmt = num) {
    if (!el) return;
    const from = el._v == null ? 0 : el._v;
    el._v = to;
    if (from === to && el._shown) return;
    el._shown = true;
    if (REDUCED.matches || document.hidden) { setText(el, fmt(to)); return; }
    cancelAnimationFrame(el._raf);
    const t0 = performance.now(), dur = from === 0 ? 1100 : 600;
    const step = (t) => {
      const p = Math.min(1, (t - t0) / dur), e = 1 - (1 - p) ** 4; // fast in, long settle
      setText(el, fmt(from + (to - from) * e));
      if (p < 1) el._raf = requestAnimationFrame(step);
    };
    el._raf = requestAnimationFrame(step);
  }
  const fmtInt = (v) => num(Math.round(v));
  const UP = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 13V3M4 7l4-4 4 4"/></svg>';

  function updateOverview() {
    const ov = S.ov; if (!ov || !S.built.overview) return;
    const k = ov.keys, a = ov.activity;
    const d14 = ov.logins14d || ov.logins7d || [];
    const wk = d14.slice(-7).reduce((s, v) => s + v, 0), prev = d14.length >= 14 ? d14.slice(0, 7).reduce((s, v) => s + v, 0) : null;
    countTo($('#stWeek'), wk, fmtInt);
    const dl = $('#stWeekDelta');
    if (prev == null || (prev === 0 && wk === 0)) { dl.className = 'delta flat'; setHTML(dl, tx('ov.new')); }
    else if (prev === 0) { dl.className = 'delta'; setHTML(dl, UP + tx('ov.new')); }
    else {
      const ch = (wk - prev) / prev, pc = Math.round(Math.abs(ch) * 100);
      dl.className = 'delta' + (pc === 0 ? ' flat' : ch < 0 ? ' down' : '');
      setHTML(dl, (pc === 0 ? '' : UP) + pc + '%');
    }
    countTo($('#stTotal'), k.total, fmtInt); setText($('#stTotald'), t('ov.bound', { n: num(k.bound) }));
    countTo($('#stActive'), k.active, fmtInt); setText($('#stActived'), k.unused ? t('ov.unused', { n: num(k.unused) }) : k.total ? t('ov.pctAll', { n: Math.round(k.active / k.total * 100) }) : ' ');
    countTo($('#stOnline'), k.online, fmtInt); setText($('#stOnlined'), t('ov.seen5', { n: num(k.onlineMin) }));
    countTo($('#stAttn'), k.expired + k.banned, fmtInt); setText($('#stAttnd'), t('ov.expBanN', { e: num(k.expired), b: num(k.banned) }));
    drawBars(); drawGauge(); drawHeat(); drawDonut();
    setText($('#ok1h'), num(a.ok1h)); setText($('#fail1h'), num(a.fail1h)); setText($('#ok24'), num(a.ok24)); setText($('#fail24'), num(a.fail24));
    const fr = ov.failReasons, fmx = Math.max(1, ...fr.map((r) => r.c));
    setHTML($('#failReasons'), fr.length
      ? fr.map((r) => '<div class="list-row"><span title="' + esc(r.reason || '') + '">' + esc(reasonText(r.reason) || t('reason.unknown')) + '</span><span class="spacer"></span><span class="meter"><i data-w="' + Math.round(r.c / fmx * 100) + '"></i></span><span class="num">' + num(r.c) + '</span></div>').join('')
      : '<div class="empty">' + tx('ov.noFail24') + '</div>');
    $$('#failReasons .meter i').forEach((i) => { i.style.width = i.dataset.w + '%'; });
    renderFeed($('#ovFeed'), 8);
    const u = ov.users30d || [];
    if (u.length) {
      const last = u.at(-1);
      countTo($('#uTotal'), last.total, fmtInt);
      setText($('#uNew'), num(u.reduce((n, d) => n + (d.added || 0), 0)));
      setText($('#uToday'), num(last.active));
      setHTML($('#uTable'), u.map((d) => '<tr><td>' + esc(dayLabel(d.day, true)) + '</td><td>' + d.total + '</td><td>' + d.active + '</td></tr>').join(''));
    }
    drawUsers(); drawRequests(); drawFailKeys();
    const tot = a.ok24 + a.fail24, whole = (v) => fmtInt(v);
    S.scene = { week: [wk, whole], rate: [tot ? a.ok24 / tot * 100 : null, (v) => (Math.round(v * 10) / 10).toLocaleString(LOCALE) + '%'], online: [k.online, whole], active: [k.active, whole], users: [u.length ? u.at(-1).total : 0, whole] };
    for (const [id, [v, fmt]] of Object.entries(S.scene)) setText($('[data-sr="' + id + '"]'), v == null ? t('ov.noChecks24') : fmt(v));
    drawScene();
  }

  // ---- the open view under the last panel: scrolling moves the menu and header out of the way, then
  // brings up the strip and counts its figures. All of it follows the scroll position, both ways.
  function drawScene() {
    const main = $('#main'), sc = $('#scene'), app = $('#app'); if (!app) return;
    let away = 0, up = 0;
    if (sc && S.view === 'overview') {
      const seen = (main.getBoundingClientRect().bottom - sc.getBoundingClientRect().top) / main.clientHeight; // 1 = fills the screen
      away = clamp01((seen - 0.4) / 0.55); up = clamp01((seen - 0.8) / 0.5);
    }
    app.style.setProperty('--away', away.toFixed(3)); app.style.setProperty('--up', (1 - (1 - up) ** 3).toFixed(3));
    app.classList.toggle('open-view', away === 1);
    if (S.scene) for (const [id, [v, fmt]] of Object.entries(S.scene)) setText($('[data-sc="' + id + '"]'), v == null ? '–' : fmt(REDUCED.matches ? v : v * (1 - (1 - up) ** 3)));
  }
  const clamp01 = (v) => Math.min(1, Math.max(0, v));
  let sceneRaf = 0;
  const sceneSoon = () => { sceneRaf ||= requestAnimationFrame(() => { sceneRaf = 0; drawScene(); }); };

  // ---- bars: 14 days, the week before hatched, a lens that travels to the bar under the pointer ----
  function drawBars() {
    const ov = S.ov, plot = $('#bxPlot'); if (!plot || !ov) return;
    const v = ov.logins14d || ov.logins7d || [], n = v.length, today = Math.floor(ov.now / 86_400);
    const max = niceMax(Math.max(1, ...v));
    S.bars = { v, n, today, max };
    if (plot._n !== n) {
      plot._n = n;
      $$('.col, .gridl', plot).forEach((x) => x.remove());
      for (let g = 0; g <= 3; g++) plot.insertAdjacentHTML('beforeend', '<div class="gridl"><span></span></div>');
      for (let i = 0; i < n; i++) plot.insertAdjacentHTML('beforeend', '<div class="col' + (i === n - 1 ? ' today' : '') + '" data-i="' + i + '"><span class="b' + (n > 7 && i < n - 7 ? ' prev' : '') + '"></span></div>');
      $$('.b', plot).forEach((b, i) => { b.style.animationDelay = (i * 0.03) + 's'; });
      setHTML($('#bxX'), v.map((_, i) => '<span' + (i === n - 1 ? ' class="on"' : '') + '>' + esc(i === n - 1 ? t('time.today') : new Date((today - n + 1 + i) * 86_400_000).toLocaleDateString(LOCALE, { weekday: 'narrow', timeZone: 'UTC' })) + '</span>').join(''));
    }
    $$('.gridl', plot).forEach((g, k) => { g.style.bottom = (k / 3 * 100) + '%'; setText(g.firstChild, num(Math.round(max * k / 3))); });
    $$('.col .b', plot).forEach((b, i) => { b.style.height = (v[i] / max * 100) + '%'; });
    setText($('#bxDesc'), t('ov.barsDesc', { n, list: v.join(', ') }));
    $('#bxEmpty').classList.toggle('hidden', v.some(Boolean));
    if (S.barHover != null) hoverBars(S.barHover);
  }
  function hoverBars(e) {
    const plot = $('#bxPlot'), box = $('#bx'), lens = $('#bxLens'), tip = $('#bxTip'), B = S.bars;
    if (!e || !B || !B.n) { S.barHover = null; box.classList.remove('hovering'); tip.classList.remove('on'); return; }
    let i = e.i;
    if (i == null) {
      const cols = $$('.col', plot), x = e.clientX;
      i = cols.findIndex((c) => { const r = c.getBoundingClientRect(); return x >= r.left - 4 && x <= r.right + 4; });
      if (i < 0) return;
    }
    S.barHover = { i };
    const col = $$('.col', plot)[i], bar = col.firstChild, pr = plot.getBoundingClientRect(), br = bar.getBoundingClientRect();
    lens.style.width = br.width + 'px'; lens.style.height = Math.max(br.height, 6) + 'px';
    lens.style.transform = 'translateX(' + (br.left - pr.left) + 'px)'; lens.style.left = '0';
    box.classList.add('hovering');
    const day = (B.today - B.n + 1 + i) * 86_400, v = B.v[i], wkAgo = i >= 7 ? B.v[i - 7] : null;
    let cmp = '';
    if (wkAgo != null && wkAgo > 0) { const ch = Math.round((v - wkAgo) / wkAgo * 100); cmp = '<br><span class="faint">' + tx('ov.vsWeek', { n: (ch >= 0 ? '+' : '') + ch }) + '</span>'; }
    tip.innerHTML = esc(i === B.n - 1 ? t('time.today') : dayLabel(day, true)) + '<br>' + tv('ov.tipChecks', { n: '<b>' + num(v) + '</b>' }) + cmp;
    tip.style.left = (br.left - box.getBoundingClientRect().left + br.width / 2) + 'px';
    tip.style.top = (br.top - box.getBoundingClientRect().top) + 'px';
    tip.classList.add('on');
  }

  // ---- gauge: 41 ticks over a half circle, lit up to the share of checks that passed ----
  function drawGauge() {
    const svg = $('#gSvg'), a = S.ov && S.ov.activity; if (!svg || !a) return;
    const tot = a.ok24 + a.fail24, rate = tot ? a.ok24 / tot : null, N = 41;
    if (!svg._built) {
      svg._built = true;
      let h = '';
      for (let i = 0; i < N; i++) {
        const ang = Math.PI * (1 - i / (N - 1)), c = Math.cos(ang), s = Math.sin(ang);
        h += '<line class="tick" x1="' + (110 + c * 84).toFixed(1) + '" y1="' + (114 - s * 84).toFixed(1) + '" x2="' + (110 + c * 102).toFixed(1) + '" y2="' + (114 - s * 102).toFixed(1) + '"/>';
      }
      svg.insertAdjacentHTML('beforeend', h);
    }
    const lit = rate == null ? -1 : Math.round(rate * (N - 1));
    $$('.tick', svg).forEach((t, i) => { t.classList.toggle('lit', i <= lit); t.classList.toggle('bad', rate != null && rate < 0.9 && i <= lit); });
    const pctEl = $('#gPct');
    if (rate == null) { pctEl._v = null; setText(pctEl, '–'); }
    else countTo(pctEl, rate * 100, (x) => (Math.round(x * 10) / 10).toLocaleString(LOCALE) + '%');
    setText($('#gDesc'), rate == null ? t('ov.noChecks24') : t('ov.gaugeDesc', { n: Math.round(rate * 1000) / 10 }));
  }

  // ---- heatmap: checks by weekday and time of day, shifted from UTC into this browser's zone ----
  const DAYPARTS = [[t('heat.night'), t('heat.night.r'), 0, 8], [t('heat.morning'), t('heat.morning.r'), 8, 12], [t('heat.afternoon'), t('heat.afternoon.r'), 12, 16], [t('heat.evening'), t('heat.evening.r'), 16, 24]];
  const WEEKDAYS = Array.from({ length: 7 }, (_, i) => new Date(Date.UTC(2024, 0, 1 + i)).toLocaleDateString(LOCALE, { weekday: 'short', timeZone: 'UTC' })); // 2024-01-01 is a Monday
  function drawHeat() {
    const g = $('#hGrid'), h = S.ov && S.ov.heat28d; if (!g || !Array.isArray(h) || h.length !== 168) return;
    const off = Math.round(-new Date().getTimezoneOffset() / 60);
    const local = Array.from({ length: 168 }, () => 0);
    h.forEach((c, i) => { local[((i + off) % 168 + 168) % 168] += c; });
    const cells = DAYPARTS.map(([, , a, b]) => WEEKDAYS.map((_, d) => { let s = 0; for (let x = a; x < b; x++) s += local[d * 24 + x]; return s; }));
    const max = Math.max(0, ...cells.flat());
    const level = (v) => (!v || !max ? 0 : v / max > 0.75 ? 4 : v / max > 0.5 ? 3 : v / max > 0.25 ? 2 : 1);
    let peak = null;
    cells.forEach((row, r) => row.forEach((v, d) => { if (v && (!peak || v > peak.v)) peak = { v, r, d }; }));
    S.hPeak = peak ? tv('ov.busiest', { when: '<b>' + esc(WEEKDAYS[peak.d] + ' ' + DAYPARTS[peak.r][0].toLowerCase()) + '</b>', n: num(peak.v) }) : tx('ov.noChecks4w');
    let html = '<span></span>' + WEEKDAYS.map((w) => '<span class="dh">' + esc(w) + '</span>').join('');
    cells.forEach((row, r) => {
      html += '<span title="' + esc(DAYPARTS[r][1]) + '">' + esc(DAYPARTS[r][0]) + '</span>';
      row.forEach((v, d) => {
        const read = tv('ov.cellRead', { when: '<b>' + esc(WEEKDAYS[d] + ', ' + DAYPARTS[r][1]) + '</b>', n: num(v) });
        html += '<button type="button" class="cell l' + level(v) + '" data-read="' + esc(read) + '" aria-label="' + esc(t('ov.cellRead', { when: WEEKDAYS[d] + ' ' + DAYPARTS[r][1], n: v })) + '"></button>';
      });
    });
    if (g._h !== html) { const on = $('.cell:hover, .cell:focus', g); setHTML(g, html); setHTML($('#hRead'), on && on.isConnected ? on.dataset.read : S.hPeak); }
  }

  // ---- donut: keys by status ----
  function drawDonut() {
    const k = S.ov && S.ov.keys, segs = $('#dnSegs'); if (!k || !segs) return;
    const parts = [['active', t('status.active'), k.active], ['new', t('status.new'), k.unused], ['expired', t('status.expired'), k.expired], ['banned', t('status.banned'), k.banned]];
    const sum = parts.reduce((s, p) => s + p[2], 0);
    if (!segs.children.length) {
      segs.innerHTML = parts.map(([id]) => '<circle class="seg k-' + id + '" data-k="' + id + '" cx="80" cy="80" r="62" pathLength="100"/>').join('');
      setHTML($('#dnList'), parts.map(([id, l]) => '<li data-k="' + id + '"><i class="k-' + id + '"></i>' + esc(l) + '<b data-n></b><span class="p" data-p></span></li>').join(''));
    }
    let acc = 0;
    parts.forEach(([id, , v]) => {
      const c = segs.querySelector('[data-k="' + id + '"]'), share = sum ? v / sum * 100 : 0, gap = share > 1.5 ? 1.2 : 0;
      c.setAttribute('stroke-dasharray', Math.max(0, share - gap).toFixed(2) + ' ' + (100 - Math.max(0, share - gap)).toFixed(2));
      c.setAttribute('stroke-dashoffset', (-acc).toFixed(2));
      acc += share;
      const li = $('#dnList [data-k="' + id + '"]');
      setText(li.querySelector('[data-n]'), num(v)); setText(li.querySelector('[data-p]'), sum ? Math.round(share) + '%' : '');
    });
    countTo($('#dnMid'), k.total, fmtInt);
  }

  // ---- users chart: one series at a time, one y-axis, crosshair + tooltip on hover ------
  const dayLabel = (ts, long) => new Date(ts * 1000).toLocaleDateString(LOCALE, long ? { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' } : { month: 'short', day: 'numeric', timeZone: 'UTC' });
  function niceMax(v) {
    if (v <= 4) return 4;
    const p = 10 ** Math.floor(Math.log10(v)), f = v / p;
    return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * p;
  }
  function drawUsers() {
    const svg = $('#uSvg'); const u = S.ov && S.ov.users30d;
    if (!svg || !u || !u.length) return;
    const key = S.useries || 'total';
    const W = svg.clientWidth || 600, H = 220, L = 36, R = 8, T = 10, B = 26;
    const vals = u.map((d) => d[key]);
    const max = niceMax(Math.max(...vals));
    const x = (i) => L + (i / (u.length - 1)) * (W - L - R);
    const y = (v) => T + (1 - v / max) * (H - T - B);
    svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
    let g = '<g class="grid">';
    for (let k = 0; k <= 4; k++) { const v = max * k / 4; g += '<line x1="' + L + '" x2="' + (W - R) + '" y1="' + y(v) + '" y2="' + y(v) + '"/>'; }
    g += '</g><g class="axis">';
    for (let k = 0; k <= 4; k++) { const v = max * k / 4; g += '<text x="' + (L - 8) + '" y="' + (y(v) + 4) + '" text-anchor="end">' + num(Math.round(v * 10) / 10) + '</text>'; }
    [0, 7, 14, 21, u.length - 1].forEach((i) => { g += '<text x="' + x(i) + '" y="' + (H - 6) + '" text-anchor="' + (i === 0 ? 'start' : i === u.length - 1 ? 'end' : 'middle') + '">' + (i === u.length - 1 ? t('time.today') : esc(dayLabel(u[i].day))) + '</text>'; });
    g += '</g>';
    const pts = vals.map((v, i) => x(i).toFixed(1) + ',' + y(v).toFixed(1));
    const area = 'M' + x(0) + ',' + y(0) + ' L' + pts.join(' L') + ' L' + x(u.length - 1) + ',' + y(0) + ' Z';
    const lastI = u.length - 1;
    setHTML(svg, '<desc id="uDesc">' + tx(key === 'total' ? 'ov.descTotal' : 'ov.descActive', { from: vals[0], to: vals[lastI] }) + '</desc>' + g +
      '<path class="area" d="' + area + '"/><polyline class="line" points="' + pts.join(' ') + '"/>' +
      '<circle class="dotm" r="4" cx="' + x(lastI) + '" cy="' + y(vals[lastI]) + '"/>' +
      '<line class="cross hidden" id="uCross" y1="' + T + '" y2="' + (H - B) + '"/><circle class="dotm hidden" id="uDot" r="4"/>' +
      '<rect class="hit" x="' + L + '" y="0" width="' + (W - L - R) + '" height="' + H + '"/>');
    S.uGeom = { x, y, L, R, W, n: u.length, key };
    $('#uEmpty').classList.toggle('hidden', vals.some(Boolean));
    if (S.uHover) hoverUsers(S.uHover);
  }
  function hoverUsers(e) {
    S.uHover = e;
    const tip = $('#uTip'), cross = $('#uCross'), dot = $('#uDot'), G = S.uGeom, u = S.ov && S.ov.users30d;
    if (!e || !G || !u) { tip.classList.remove('on'); if (cross) cross.classList.add('hidden'); if (dot) dot.classList.add('hidden'); return; }
    const r = $('#uSvg').getBoundingClientRect();
    const px = (e.clientX - r.left) * (G.W / r.width);
    const i = Math.max(0, Math.min(G.n - 1, Math.round((px - G.L) / (G.W - G.L - G.R) * (G.n - 1))));
    const d = u[i], cx = G.x(i), v = d[G.key];
    cross.setAttribute('x1', cx); cross.setAttribute('x2', cx); cross.classList.remove('hidden');
    dot.setAttribute('cx', cx); dot.setAttribute('cy', G.y(v)); dot.classList.remove('hidden');
    tip.innerHTML = esc(i === G.n - 1 ? t('time.today') : dayLabel(d.day, true)) + '<br>' + tv('ov.tipUsers', { total: '<b>' + num(d.total) + '</b>', active: '<b>' + num(d.active) + '</b>' });
    const left = 20 + cx * (r.width / G.W);
    tip.style.left = Math.max(70, Math.min(r.width - 30, left)) + 'px';
    tip.classList.add('on');
  }
  // Stacked bars, one per day: failed checks sit on top of passed ones.
  function drawRequests() {
    const svg = $('#rSvg'), r = S.ov && S.ov.requests30d;
    if (!svg || !r || !r.length) return;
    const W = svg.clientWidth || 600, H = 200, L = 36, R = 8, T = 10, B = 26, n = r.length;
    const max = niceMax(Math.max(1, ...r.map((d) => d.ok + d.fail)));
    const y = (v) => T + (1 - v / max) * (H - T - B), slot = (W - L - R) / n, bw = Math.max(2, slot * 0.62);
    let g = '<g class="grid">', ax = '<g class="axis">';
    for (let k = 0; k <= 4; k++) { const v = max * k / 4; g += '<line x1="' + L + '" x2="' + (W - R) + '" y1="' + y(v) + '" y2="' + y(v) + '"/>'; ax += '<text x="' + (L - 8) + '" y="' + (y(v) + 4) + '" text-anchor="end">' + num(Math.round(v * 10) / 10) + '</text>'; }
    [0, 14, n - 1].forEach((i) => { ax += '<text x="' + (L + (i + 0.5) * slot) + '" y="' + (H - 6) + '" text-anchor="' + (i === 0 ? 'start' : i === n - 1 ? 'end' : 'middle') + '">' + (i === n - 1 ? t('time.today') : esc(dayLabel(r[i].day))) + '</text>'; });
    let bars = '';
    r.forEach((d, i) => {
      const x = L + i * slot + (slot - bw) / 2;
      if (d.ok) bars += '<rect class="bar-ok" x="' + x + '" y="' + y(d.ok) + '" width="' + bw + '" height="' + (y(0) - y(d.ok)) + '"/>';
      if (d.fail) bars += '<rect class="bar-fail" x="' + x + '" y="' + y(d.ok + d.fail) + '" width="' + bw + '" height="' + (y(d.ok) - y(d.ok + d.fail)) + '"/>';
    });
    const tot = r.reduce((a, d) => [a[0] + d.ok, a[1] + d.fail], [0, 0]);
    svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
    setHTML(svg, '<desc id="rDesc">' + tx('ov.reqDesc', { n, ok: num(tot[0]), fail: num(tot[1]) }) + '</desc>' +
      g + '</g>' + ax + '</g>' + bars + '<rect class="hit" x="' + L + '" y="0" width="' + (W - L - R) + '" height="' + H + '"/>');
    S.rGeom = { W, L, slot, n, y };
    setHTML($('#rTable'), r.map((d) => '<tr><td>' + esc(dayLabel(d.day, true)) + '</td><td>' + d.ok + '</td><td>' + d.fail + '</td><td>' + d.heartbeat + '</td></tr>').join(''));
    $('#rEmpty').classList.toggle('hidden', tot[0] + tot[1] > 0);
    if (S.rHover) hoverRequests(S.rHover);
  }
  function hoverRequests(e) {
    S.rHover = e;
    const tip = $('#rTip'), G = S.rGeom, r = S.ov && S.ov.requests30d;
    if (!e || !G || !r) { tip.classList.remove('on'); return; }
    const box = $('#rSvg').getBoundingClientRect(), k = box.width / G.W;
    const i = Math.max(0, Math.min(G.n - 1, Math.floor(((e.clientX - box.left) / k - G.L) / G.slot))), d = r[i];
    tip.innerHTML = esc(i === G.n - 1 ? t('time.today') : dayLabel(d.day, true)) + '<br>' + tv('ov.tipReq', { ok: '<b>' + num(d.ok) + '</b>', fail: '<b>' + num(d.fail) + '</b>' }) + '<br><span class="faint">' + tx('ov.tipHb', { n: num(d.heartbeat) }) + '</span>';
    tip.style.left = Math.max(70, Math.min(box.width - 30, 20 + (G.L + (i + 0.5) * G.slot) * k)) + 'px';
    tip.classList.add('on');
  }
  function drawFailKeys() {
    const f = S.ov && S.ov.failingKeys; if (!f) return;
    setHTML($('#failKeys'), f.map((k) => '<tr><td class="mono"><a href="#/keys/' + encodeURIComponent(k.key) + '">' + esc(k.key) + '</a></td><td class="num">' + num(k.fails) + '</td>' +
      '<td>' + esc(reasonText(k.reason) || t('reason.unknown')) + '</td><td class="num' + (k.ips > 2 ? ' warn' : '') + '">' + num(k.ips) + '</td><td class="num' + (k.machines > 1 ? ' warn' : '') + '">' + num(k.machines) + '</td>' +
      '<td class="muted" title="' + esc(fmtFull(k.last)) + '">' + ago(k.last) + '</td></tr>').join(''));
    $('#failKeysEmpty').classList.toggle('hidden', f.length > 0);
  }
  function feedRow(e, now) {
    return '<span class="t" title="' + esc(fmtFull(e.ts)) + '">' + esc(agoT(short(e.ts, now))) + '</span><span class="e">' + evName(e.event) + '</span>' +
      '<span class="x">' + (e.key ? '<a class="mono" href="#/keys/' + encodeURIComponent(e.key) + '">' + esc(e.key) + '</a>' : '') + esc(detailText(e)) + '</span>';
  }
  function renderFeed(box, n) {
    const items = S.feed.slice(0, n);
    if (!items.length) { setHTML(box, !S.fed ? loadingLine() : '<div class="empty">' + tx('act.empty') + '</div>'); box._seeded = false; return; }
    if (box._h) { box.innerHTML = ''; box._h = null; }
    reconcile(box, items, { id: (e) => e.id, html: (e) => feedRow(e, S.now), init: (el) => { el.className = 'ev'; }, flashNew: true });
  }

  // ---- keys ----------------------------------------------------------------------
  async function loadKeys(bg = false) {
    const r = await latest('/admin/api/keys', bg);
    if (!r) return;
    S.now = r.now;
    // Nothing changed, so nothing to draw. The minute is part of it: the table shows times like "5m ago".
    const seen = Math.floor(r.now / 60) + JSON.stringify(r.keys);
    if (bg && seen === S.keysSeen) return;
    S.keys = r.keys; S.keysSeen = seen; S.keysLoaded = true;
    updateKeys(bg);
  }
  function filteredKeys() {
    const q = S.q.trim().toLowerCase();
    let ks = S.keys;
    if (S.product) ks = ks.filter((k) => k.product === S.product);
    const counts = { all: ks.length, active: 0, new: 0, expired: 0, banned: 0 };
    ks.forEach((k) => { counts[k.status] = (counts[k.status] || 0) + 1; });
    if (S.status !== 'all') ks = ks.filter((k) => k.status === S.status);
    if (q) ks = ks.filter((k) => [k.key, k.product, k.plan, k.note, k.email].some((v) => v && String(v).toLowerCase().includes(q)));
    const key = S.sort, dir = S.dir;
    ks = ks.slice().sort((a, b) => {
      let x = a[key], y = b[key];
      if (typeof x === 'boolean') { x = +x; y = +y; }
      if (x == null) x = key === 'expires' ? Infinity : -Infinity;
      if (y == null) y = key === 'expires' ? Infinity : -Infinity;
      return (x < y ? -1 : x > y ? 1 : 0) * dir || (a.key < b.key ? -1 : 1);
    });
    return { ks, counts };
  }
  function keyRowHtml(k) {
    const ex = expiry(k.expires, S.now, k.pending_days);
    return '<td class="selcol"><input type="checkbox" class="rowsel" data-sel="' + esc(k.key) + '" aria-label="' + esc(t('keys.select', { key: k.key })) + '"></td>' +
      '<td class="mono">' + esc(k.key) + (k.note ? '<span class="note-ico" role="img" title="' + esc(k.note) + '" aria-label="' + esc(t('keys.noteAria', { note: k.note })) + '"><svg viewBox="0 0 16 16"><path d="M3 2.5h7l3 3v8H3z"/><path d="M5.5 7.5h5M5.5 10h3.5"/></svg></span>' : '') + '</td>' +
      '<td>' + statusHtml(k.status) + '</td>' +
      '<td>' + esc(k.product || '') + '</td>' +
      '<td>' + esc(k.plan || '') + '</td>' +
      '<td class="' + (k.bound ? '' : 'faint') + '">' + esc(k.bound ? t('keys.bound') : t('keys.unbound')) + '</td>' +
      '<td class="num">' + num(k.uses) + '</td>' +
      '<td class="' + (k.online ? 'online' : 'muted') + '" title="' + esc(fmtFull(k.last_seen)) + '">' + (k.online ? tx('keys.online') : ago(k.last_seen)) + '</td>' +
      '<td class="' + ex.cls + '">' + esc(ex.text) + '</td>';
  }
  function drawStatuses(counts = {}) {
    setHTML($('#statusSeg'), [['all', t('common.all')], ['active', t('status.active')], ['new', t('status.new')], ['expired', t('status.expired')], ['banned', t('status.banned')]]
      .map(([k, l]) => '<button data-status="' + k + '" class="' + (S.status === k ? 'on' : '') + '" aria-pressed="' + (S.status === k) + '">' + esc(l) + '<span class="n">' + (counts[k] || 0) + '</span></button>').join(''));
  }
  function updateKeys(bg = false) {
    if (!S.built.keys || !S.keysLoaded) return;
    const { ks, counts } = filteredKeys();
    if (bg && $('#keysBody').matches(':hover, :focus-within')) { // someone is about to click: rows keep their places until the next poll
      const at = new Map(S.shown.map((k, i) => [k, i])), pos = (k) => at.get(k.key) ?? Infinity;
      ks.sort((a, b) => (pos(a) === pos(b) ? 0 : pos(a) - pos(b))); S.keysSeen = null;
    }
    drawStatuses(counts);
    const prods = [...new Set(S.keys.map((k) => k.product).filter(Boolean))].sort((a, b) => a.localeCompare(b));
    const sel = $('#prodSel');
    sel.classList.toggle('hidden', prods.length < 2);
    setHTML(sel, '<option value="">' + tx('keys.allProducts') + '</option>' + prods.map((p) => '<option value="' + esc(p) + '"' + (p === S.product ? ' selected' : '') + '>' + esc(p) + '</option>').join(''));
    $$('#keysHead th[data-sort]').forEach((th) => {
      const on = th.dataset.sort === S.sort;
      setText($('.arrow', th), on ? (S.dir > 0 ? '↑' : '↓') : '');
      if (on) th.setAttribute('aria-sort', S.dir > 0 ? 'ascending' : 'descending'); else th.removeAttribute('aria-sort');
    });
    reconcile($('#keysBody'), ks, {
      id: (k) => k.key, html: keyRowHtml, tag: 'tr', flashNew: bg,
      init: (tr, k) => { tr.className = 'click'; tr.tabIndex = 0; tr.dataset.key = k.key; },
      cls: (k) => ({ sel: k.key === S.openKey }),
    });
    $$('#keysBody .rowsel').forEach((c) => { c.checked = S.sel.has(c.dataset.sel); }); // not in the row's HTML, which cannot see a click
    const empty = $('#keysEmpty');
    empty.classList.toggle('hidden', ks.length > 0);
    if (!ks.length) setHTML(empty, S.keys.length ? '<b>' + tx('keys.noMatchT') + '</b><span>' + tx('keys.noMatch') + '</span>' : '<b>' + tx('keys.noneT') + '</b><span>' + tx('keys.noneHint') + '</span>' + (S.role === 'owner' ? '<button class="btn primary sm" data-action="mint">' + tx('keys.createFirst') + '</button>' : ''));
    setText($('#keyCount'), ks.length === S.keys.length ? pl(ks.length, 'n.key') : t('keys.nOfM', { n: ks.length, m: S.keys.length }));
    S.shown = ks.map((k) => k.key);
    updateBulk();
  }
  function updateBulk() {
    const have = new Set(S.keys.map((k) => k.key));
    for (const k of S.sel) if (!have.has(k)) S.sel.delete(k);
    const n = S.sel.size, bar = $('#bulkBar');
    if (!bar) return;
    if (!n && bar.contains(document.activeElement)) $('#selAll').focus(); // the bar is about to hide with the focus in it
    bar.classList.toggle('hidden', !n || S.role !== 'owner'); // the server refuses bulk actions to support
    setText($('#bulkN'), pl(n, 'keys.selected')); setText($('#bulkSay'), n ? pl(n, 'keys.selected') : '');
    const all = $('#selAll'), shown = S.shown || [];
    if (all) { const c = shown.filter((k) => S.sel.has(k)).length; all.checked = !!shown.length && c === shown.length; all.indeterminate = c > 0 && c < shown.length; }
  }
  async function bulkAction(btn, action) {
    const keys = [...S.sel];
    let days;
    if (action === 'extend') {
      const ok = await new Promise((resolve) => formDialog({ title: t('keys.extendTitle', { keys: pl(keys.length, 'n.key') }), lead: tx('keys.extendLead'),
        fields: field('days', t('keys.days'), { type: 'number', value: '30', attrs: 'required autofocus' }), ok: t('keys.extend'),
        submit: async (v) => { days = Number(v.days); if (!Number.isFinite(days) || !days) throw new ApiError(t('keys.daysErr'), 400, { field: 'days' }); resolve(true); } }));
      if (!ok) return;
    } else {
      const w = 'keys.bulk.' + action;
      if (!(await confirmDialog({ title: t(w + '.title', { keys: pl(keys.length, 'n.key') }), text: tx(w + '.text'), ok: t(w + '.ok'), danger: action === 'ban' || action === 'delete' }))) return;
    }
    try {
      const r = await busy(btn, async () => {
        let ok = 0, skipped = 0;
        for (let i = 0; i < keys.length; i += 1000) { // the server takes at most 2000 at once
          try { const b = await post('/admin/api/bulk', { action, keys: keys.slice(i, i + 1000), days }); ok += b.ok; skipped += b.failed.length; }
          catch (e) {
            keys.slice(0, i).forEach((k) => S.sel.delete(k)); updateKeys(); // only the rest stays selected, so trying again does not extend a key twice
            throw i ? new ApiError(t('keys.done', { n: t('keys.nOfM', { n: ok, m: keys.length }) }) + '. ' + e.message, e.status) : e;
          }
        }
        return { ok, skipped };
      });
      toast(t(r.skipped ? 'keys.doneSkipped' : 'keys.done', { n: r.ok, s: r.skipped }));
      if (action === 'delete') S.sel.clear();
      await loadKeys();
    } catch (e) { fail(e); if (S.csrf) loadKeys().catch(() => { /* the reason is already on screen */ }); }
  }
  function patchKey(row) {
    if (!row) return;
    const i = S.keys.findIndex((k) => k.key === row.key);
    if (i >= 0) S.keys[i] = row; else S.keys.unshift(row);
    S.keysSeen = null;
    updateKeys(); flashRow(row.key);
  }

  // ---- key drawer ------------------------------------------------------------------
  async function openKey(key) {
    S.openKey = key;
    const d = $('#drawer');
    if (!d.classList.contains('open')) drawerReturnFocus = document.activeElement;
    d.innerHTML = '<div class="drawer-head"><div class="dh-title"><span class="dh-label">' + tx('drawer.label') + '</span><span class="dh-key"><span class="mono" id="drawerTitle">' + esc(key) + '</span><button class="btn ghost icon" data-action="copy" data-text="' + esc(key) + '" aria-label="' + esc(t('keys.copyKey')) + '" title="' + esc(t('keys.copyKey')) + '">' + icon('copy') + '</button></span><span class="dh-meta" id="dHeadMeta"></span></div>' +
      '<button class="btn ghost icon" data-action="close-drawer" aria-label="' + esc(t('common.close')) + '"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg></button></div><div class="drawer-body">' + loadingLine(t('drawer.loading')) + '</div>';
    d.classList.add('open'); d.setAttribute('aria-hidden', 'false'); d.inert = false; $('#scrim').classList.add('on');
    $('[data-action=close-drawer]', d).focus(); // move keyboard focus into the drawer
    $$('#keysBody tr').forEach((tr) => tr.classList.toggle('sel', tr.dataset.key === key));
    try { await refreshDrawer(false, true); } catch (e) { if (e.status === 404) { toast(t('keys.gone'), 'error'); closeDrawer(); } else fail(e); }
  }
  function closeDrawer(silent) {
    const d = $('#drawer');
    if (!S.openKey && !d.classList.contains('open')) return;
    S.openKey = null; S.drawerData = null;
    d.classList.remove('open'); d.setAttribute('aria-hidden', 'true'); d.inert = true; // closed: off screen and out of the Tab order
    $('#scrim').classList.remove('on');
    $$('#keysBody tr.sel').forEach((tr) => tr.classList.remove('sel'));
    if (!silent) { const { view } = parseHash(); go('#/' + view); }
    // Give focus back to the row (or button) that opened the drawer, if it's still on the page.
    if (drawerReturnFocus && drawerReturnFocus.isConnected) drawerReturnFocus.focus();
    drawerReturnFocus = null;
  }
  async function refreshDrawer(bg = false, fresh = false) {
    const key = S.openKey; if (!key) return;
    const s = await latest('/admin/api/key?key=' + encodeURIComponent(key), bg);
    if (!s || S.openKey !== key) return;
    S.drawerData = s;
    const now = s.now || S.now;
    const st = s.banned ? 'banned' : s.expires != null && s.expires < now ? 'expired' : s.uses === 0 ? 'new' : 'active';
    const body = $('#drawer .drawer-body');
    if (fresh || !$('#dKv', body)) {
      body.innerHTML =
        '<div class="mini-stats" id="dStats"></div>' +
        '<h3>' + tx('drawer.details') + '</h3><dl class="kv" id="dKv"></dl>' +
        '<h3>' + tx('drawer.actions') + '</h3><div class="acts" id="dActions"></div>' +
        '<div id="dMachines"></div>' +
        '<h3>' + tx('common.edit') + '</h3>' +
        '<div class="field"><label for="dPlan">' + tx('common.plan') + '</label><div class="inline-edit"><input id="dPlan" data-edit="plan"><button class="btn" data-action="save-field" data-field="plan">' + tx('common.save') + '</button></div></div>' +
        '<div class="field"><label for="dFeatures">' + tx('common.features') + '</label><div class="inline-edit"><input id="dFeatures" data-edit="features" placeholder="' + esc(t('drawer.featuresPh')) + '"><button class="btn" data-action="save-field" data-field="features">' + tx('common.save') + '</button></div></div>' +
        '<div class="field"><label for="dNote">' + tx('common.note') + '</label><div class="inline-edit"><input id="dNote" data-edit="note" placeholder="' + esc(t('drawer.notePh')) + '"><button class="btn" data-action="save-field" data-field="note">' + tx('common.save') + '</button></div></div>' +
        '<h3>' + tx('drawer.history') + '</h3><div id="dEvents"></div>';
      $('#dPlan').value = s.plan || ''; $('#dFeatures').value = s.features.join(', '); $('#dNote').value = s.note || '';
    }
    setHTML($('#dHeadMeta'), statusHtml(st) + (s.product ? '<span>' + esc(s.product) + '</span>' : '') + (s.plan ? '<span>' + esc(s.plan) + '</span>' : ''));
    setHTML($('#dStats'), '<div><b>' + num(s.okCount) + '</b><span>' + tx('drawer.passedChecks') + '</span></div><div><b>' + num(s.failCount) + '</b><span>' + tx('drawer.failedChecks') + '</span></div><div><b>' + num(s.hbCount) + '</b><span>' + tx('common.heartbeats') + '</span></div>');
    const ex = expiry(s.expires, now, s.pending_days);
    const shared = s.distinctHwids.length > 1 ? ' <span class="warn">' + tx('keys.usedOn', { n: s.distinctHwids.length }) + '</span>' : '';
    const kv = [
      [t('common.status'), statusHtml(st)],
      [t('common.product'), esc(s.product || '')],
      [t('common.plan'), esc(s.plan) + planMeta(s)],
      [t('common.features'), s.features.length ? s.features.map((f) => '<span class="tag">' + esc(f) + '</span>').join(' ') : '<span class="faint">' + tx('common.none') + '</span>'],
      [t('keys.ipLimit'), esc([s.max_ips ? t('keys.ipsUsed', { n: s.distinctIps.length, m: s.max_ips }) : t('common.noLimit'), s.ip_timeout_days && t('keys.freeAfter', { days: pl(s.ip_timeout_days, 'n.idleDay') })].filter(Boolean).join(', '))],
      [t('keys.k.seats'), esc([s.max_machines === 0 ? t('common.unlimited') : t('keys.nOfM', { n: s.machines.length, m: s.max_machines }), s.max_concurrent && t('keys.atOnce', { n: s.max_concurrent })].filter(Boolean).join(', '))],
      [t('keys.k.customer'), s.email ? esc(s.email) : '<span class="faint">' + tx('common.none') + '</span>'],
      [t('common.expires'), esc(ex.text) + (s.expires != null ? ' <span class="faint">' + esc(fmtFull(s.expires)) + '</span>' : '')],
      [t('keys.k.machineTimeout'), s.machine_timeout_days ? esc(t('keys.seatFreed', { days: pl(s.machine_timeout_days, 'n.idleDay') })) : '<span class="faint">' + tx('common.off') + '</span>'],
      [t('keys.k.machinesSeen'), s.distinctHwids.length + shared],
      [t('keys.k.bound'), s.bound_hwid ? '<span class="mono">' + esc(machineName(s.machines[0])) + '</span>' : '<span class="faint">' + tx('keys.notBound') + '</span>'],
      [t('keys.k.ips'), s.distinctIps.length ? s.distinctIps.map((ip) => '<span class="mono">' + esc(ip) + '</span>' + (LOOPBACK.has(ip) ? '' : ' <button class="btn ghost sm" data-action="block" data-kind="ip" data-value="' + esc(ip) + '">' + tx('common.block') + '</button>')).join('<br>') : '<span class="faint">' + tx('common.none') + '</span>'],
      [t('keys.metadata'), Object.keys(s.metadata || {}).length ? '<span class="mono">' + esc(JSON.stringify(s.metadata)) + '</span>' : '<span class="faint">' + tx('common.none') + '</span>'],
      [t('keys.k.created'), esc(fmtFull(s.created))],
      [t('keys.k.lastCheck'), s.last_seen ? esc(ago(s.last_seen, now)) + ' <span class="faint">' + esc(fmtFull(s.last_seen)) + '</span>' : '<span class="faint">' + tx('common.never') + '</span>'],
    ];
    setHTML($('#dKv'), kv.map(([k, v]) => '<dt>' + esc(k) + '</dt><dd>' + v + '</dd>').join(''));
    const K = 'data-key="' + esc(s.key) + '"', box = $('#dActions');
    const act = (a, label, value, { off = false, cls = '' } = {}) => '<button class="act' + cls + '" data-action="' + a + '" ' + K + (off ? ' disabled' : '') + '>' + icon(a) + '<span class="n">' + tx(label) + '</span><span class="v">' + esc(value) + '</span></button>';
    const forever = s.expires == null && s.pending_days == null, meta = Object.keys(s.metadata || {});
    // Same sums as extendExpiry() on the server: from the expiry date, or from today when it has passed.
    const plus30 = s.pending_days == null ? t('drawer.until', { date: fmtDate(Math.max(s.expires || 0, now) + 30 * 86_400) }) : t('exp.pending', { days: pl(s.pending_days + 30, 'n.day') });
    const owner = S.role === 'owner'; // the server refuses these to support
    const had = box.contains(document.activeElement) && document.activeElement.dataset.action;
    setHTML(box, '<div>' +
      (owner ? act('extend', 'keys.add30', forever ? t('drawer.neverExpires') : plus30, { off: forever }) + act('lifetime', 'keys.lifetime', t(forever ? 'drawer.lifetimeOn' : 'drawer.lifetimeHint'), { off: forever }) : '') +
      act('reset', 'keys.resetMachine', s.bound_hwid ? machineName(s.machines[0]) : t('keys.notBound'), { off: !s.bound_hwid }) +
      (owner ? act('key-ips', 'keys.ipLimit', s.max_ips ? t('keys.ipsUsed', { n: s.distinctIps.length, m: s.max_ips }) : t('common.noLimit')) + act('key-metadata', 'keys.editMeta', meta.length ? meta.join(', ') : t('common.none')) : '') +
      '</div><div>' +
      (s.banned ? act('unban', 'keys.unban', t('drawer.unbanHint')) : act('ban', 'keys.ban', t('drawer.banHint'), { cls: ' danger' })) +
      (owner ? act('delete', 'common.delete', t('drawer.deleteHint'), { cls: ' danger' }) : '') + '</div>');
    // The rows are redrawn when a value changes: keep keyboard focus on the same one (ban and unban share a row).
    if (had && !box.contains(document.activeElement)) ($('[data-action$="' + had.replace(/^un/, '') + '"]:enabled', box) || $('.act:enabled', box)).focus();
    setHTML($('#dMachines'), s.machines.length
      ? '<h3>' + tx('drawer.machines') + '</h3><div class="machines">' + s.machines.map((m) => '<div class="machine"><span class="m-ico" aria-hidden="true"><svg viewBox="0 0 16 16"><rect x="2" y="3" width="12" height="8" rx="1.5"/><path d="M5.5 13.5h5"/></svg></span><span class="mono" title="' + esc(m.hwid) + '">' + esc(machineName(m)) + (isLs(m) ? ' <span class="tag">Lemon Squeezy</span>' : '') + '</span><span class="spacer"></span><button class="btn ghost sm" data-action="release" ' + K + ' data-hwid="' + esc(m.hwid) + '">' + tx('drawer.freeSeat') + '</button><button class="btn ghost sm danger" data-action="block" data-kind="hwid" data-value="' + esc(m.hwid) + '">' + tx('common.block') + '</button></div>').join('') + '</div>'
      : '');
    // Only refresh the editable fields when the user is not typing in them.
    if (!fresh) {
      const sync = (el, v) => { if (el && document.activeElement !== el && !el.dataset.dirty) el.value = v; };
      sync($('#dPlan'), s.plan || ''); sync($('#dFeatures'), s.features.join(', ')); sync($('#dNote'), s.note || '');
    }
    const evs = $('#dEvents');
    if (!s.events.length) setHTML(evs, '<div class="faint">' + tx('drawer.noEvents') + '</div>');
    else {
      if (evs._h) { evs.innerHTML = ''; evs._h = null; }
      reconcile(evs, s.events, { id: (e) => e.ts + e.event + (e.detail || '') + (e.ip || ''), init: (el) => { el.className = 'ev'; },
        html: (e) => '<span class="t" title="' + esc(fmtFull(e.ts)) + '">' + esc(agoT(short(e.ts, now))) + '</span><span class="e">' + evName(e.event) + '</span><span class="x">' + esc(detailText(e)) + (e.ip ? ' <span class="mono faint">' + esc(e.ip) + '</span>' : '') + '</span>' });
    }
  }

  async function keyAction(btn, action) {
    const key = btn.dataset.key;
    const doIt = async (path, body, msg) => {
      const r = await busy(btn, () => post(path, Object.assign({ key }, body)));
      patchKey(r.key); toast(msg);
      if (S.openKey === key) await refreshDrawer();
    };
    try {
      if (action === 'ban') {
        if (!(await confirmDialog({ title: t('keys.banTitle'), text: tv('keys.banText', { key: '<span class="mono">' + esc(key) + '</span>' }), ok: t('keys.banOk'), danger: true }))) return;
        await doIt('/admin/api/ban', { banned: true }, t('keys.banned'));
      }
      if (action === 'unban') await doIt('/admin/api/ban', { banned: false }, t('keys.unbanned'));
      if (action === 'reset') {
        if (!(await confirmDialog({ title: t('keys.resetTitle'), text: tx('keys.resetText'), ok: t('keys.reset') }))) return;
        await doIt('/admin/api/reset', {}, t('ev.admin_reset_hwid'));
      }
      if (action === 'extend') await doIt('/admin/api/extend', { days: 30 }, t('keys.added30'));
      if (action === 'lifetime') await doIt('/admin/api/lifetime', {}, t('keys.nowLifetime'));
      if (action === 'release') await doIt('/admin/api/release', { hwid: btn.dataset.hwid }, t('keys.seatFreedToast'));
      if (action === 'delete') {
        if (!(await confirmDialog({ title: t('keys.deleteTitle'), text: tv('keys.deleteText', { key: '<span class="mono">' + esc(key) + '</span>' }), ok: t('keys.deleteOk'), danger: true }))) return;
        await busy(btn, () => post('/admin/api/delete', { key }));
        S.keys = S.keys.filter((k) => k.key !== key); S.keysSeen = null; updateKeys();
        closeDrawer(); toast(t('keys.deleted'));
      }
    } catch (e) { fail(e); }
  }
  function ipsDialog(key) {
    const s = S.drawerData;
    formDialog({ title: t('keys.ipTitle'), lead: tx('keys.ipLead'),
      fields: field('ips', t('keys.limit'), { type: 'number', value: s ? s.max_ips || 0 : 0, attrs: 'min="0" required autofocus' }),
      submit: async (v) => { patchKey((await post('/admin/api/ips', { key, ips: v.ips })).key); toast(t('keys.ipSaved')); await refreshDrawer(); } });
  }
  function metadataDialog(key) {
    const s = S.drawerData, cur = s && s.metadata && Object.keys(s.metadata).length ? JSON.stringify(s.metadata, null, 2) : '';
    formDialog({ title: t('keys.metadata'), lead: tx('keys.metaLead'),
      fields: metaField(cur),
      submit: async (v) => { checkMeta(v.metadata); patchKey((await post('/admin/api/metadata', { key, metadata: v.metadata })).key); toast(t('keys.metaSaved')); await refreshDrawer(); } });
  }
  const metaField = (value) => '<div class="field"><label for="f-metadata">' + tx('keys.metaJson') + '</label><textarea id="f-metadata" name="metadata" rows="5" spellcheck="false" placeholder="{&quot;tier&quot;: &quot;pro&quot;}">' + esc(value) + '</textarea></div>';
  function checkMeta(text) {
    if (!text.trim()) return;
    let v; try { v = JSON.parse(text); } catch { throw new ApiError(t('keys.metaInvalid'), 400, { field: 'metadata' }); }
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new ApiError(t('keys.metaObject'), 400, { field: 'metadata' });
  }
  function blockDialog(kind, value) {
    formDialog({ title: kind === 'hwid' ? t('block.titleMachine') : t('block.titleIp'), ok: t('common.block'), danger: true,
      lead: tv('block.lead', { value: '<span class="mono">' + esc(value) + '</span>' }),
      fields: field('note', t('common.note'), { attrs: 'placeholder="' + esc(t('common.optionalOnlyYou')) + '"' }),
      submit: async (v) => { await post('/admin/api/block', { kind, value, note: v.note || null }); toast(t('block.done')); if (S.view === 'blocklist') await loadBlocklist(); } });
  }
  async function saveField(btn) {
    const f = btn.dataset.field, key = S.openKey;
    const input = $('[data-edit="' + f + '"]');
    try {
      const r = await busy(btn, () => post('/admin/api/' + f, { key, [f]: input.value.trim() }));
      delete input.dataset.dirty;
      patchKey(r.key); toast({ plan: t('keys.planSaved'), features: t('keys.featuresSaved'), note: t('keys.noteSaved') }[f]);
      await refreshDrawer();
    } catch (e) { fail(e); }
  }

  // ---- mint --------------------------------------------------------------------------
  async function mintDialog() {
    let cat;
    try { cat = await api('/admin/api/catalog'); } catch (e) { return fail(e); }
    S.cat = cat;
    if (!cat.products.length) {
      openModal('<h2>' + tx('mint.noProductT') + '</h2><p>' + tx('mint.noProduct') + '</p><div class="secret"><span>npm run admin -- product create myapp</span></div><div class="modal-foot"><button class="btn primary" data-m="ok">' + tx('common.ok') + '</button></div>',
        (c) => { $('[data-m=ok]', c).onclick = () => closeModal(); });
      return;
    }
    const def = (cat.products.find((p) => p.isDefault) || cat.products[0]).id;
    const polOpts = (pid) => {
      const p = S.cat.products.find((x) => x.id === pid);
      return p.policies.map((x) => '<option value="' + esc(x.name) + '">' + esc(x.name + ' (' + [kindOf(x.kind, x.name), x.days && pl(x.days, 'n.day'),
        x.max_machines === 0 ? t('mint.unlimitedMachines') : pl(x.max_machines, 'n.machine')].filter(Boolean).join(', ') + ')') + '</option>').join('') + '<option value="">' + tx('mint.custom') + '</option>';
    };
    openModal('<h2>' + tx('keys.newKey') + '</h2><form novalidate id="mintForm">' +
      '<div class="field"><label for="m-prod">' + tx('common.product') + '</label><select id="m-prod" name="product">' + cat.products.map((p) => '<option value="' + esc(p.id) + '"' + (p.id === def ? ' selected' : '') + '>' + esc(p.name) + '</option>').join('') + '</select></div>' +
      '<div class="field"><label for="m-pol">' + tx('mint.policy') + '</label><select id="m-pol" name="policy">' + polOpts(def) + '</select></div>' +
      '<div id="m-custom">' + field('plan', t('common.plan'), { value: 'premium' }) + field('days', t('mint.duration'), { type: 'number', hint: t('mint.durationHint'), attrs: 'min="1" placeholder="' + esc(t('mint.lifetimePh')) + '"' }) +
        '<div class="field"><label class="check"><input type="checkbox" name="lock" checked> ' + tx('mint.lock') + '</label></div></div>' +
      field('email', t('mint.email'), { type: 'email', attrs: 'placeholder="' + esc(t('common.optional')) + '"' }) + field('note', t('common.note'), { attrs: 'placeholder="' + esc(t('mint.notePh')) + '"' }) +
      '<div class="form-error" data-err role="alert"></div><div class="modal-foot"><button type="button" class="btn" data-m="cancel">' + tx('common.cancel') + '</button><button type="submit" class="btn primary" data-m="ok">' + tx('keys.create') + '</button></div></form>',
    (c) => {
      const custom = () => $('#m-custom', c).classList.toggle('hidden', !!$('#m-pol', c).value);
      $('#m-prod', c).onchange = () => { $('#m-pol', c).innerHTML = polOpts($('#m-prod', c).value); custom(); };
      $('#m-pol', c).onchange = custom; custom();
      $('[data-m=cancel]', c).onclick = () => closeModal();
      $('#mintForm', c).onsubmit = async (ev) => {
        ev.preventDefault();
        const v = Object.fromEntries(new FormData(ev.target));
        const body = { product: v.product, email: (v.email || '').trim() || null, note: (v.note || '').trim() || null };
        if (v.policy) body.policy = v.policy;
        else Object.assign(body, { plan: (v.plan || '').trim() || 'default', days: v.days || null, lock: !!v.lock });
        try {
          if (!v.policy) checkNumbers(ev.target);
          const r = await busy($('[data-m=ok]', c), () => post('/admin/api/mint', body));
          if (r.row) patchKey(r.row);
          openModal('<h2>' + tx('keys.created') + '</h2><p>' + tx('mint.sendKey') + '</p><div class="secret"><span>' + esc(r.key) + '</span><button class="btn sm" data-m="copy">' + tx('common.copy') + '</button></div>' +
            '<div class="modal-foot"><button class="btn" data-m="open">' + tx('mint.open') + '</button><button class="btn primary" data-m="ok">' + tx('common.done') + '</button></div>',
            (c2) => {
              $('[data-m=copy]', c2).onclick = () => copy(r.key);
              $('[data-m=ok]', c2).onclick = () => closeModal();
              $('[data-m=open]', c2).onclick = () => { closeModal(); go('#/keys/' + encodeURIComponent(r.key)); };
            });
        } catch (e) { setText($('[data-err]', c), e.message); }
      };
    });
  }

  // ---- activity ---------------------------------------------------------------------
  function updateActivity() {
    const ov = S.ov; if (!ov || !S.built.activity) return;
    const on = ov.onlineKeys;
    setText($('#onlineSub'), t('act.seen5', { n: num(ov.keys.onlineMin) }));
    reconcile($('#onlineBody'), on, { id: (o) => o.key, tag: 'tr',
      init: (tr, o) => { tr.className = 'click'; tr.tabIndex = 0; tr.dataset.key = o.key; },
      html: (o) => '<td class="mono">' + esc(o.key) + '</td><td class="muted">' + esc(agoT(short(o.last, ov.now))) + '</td><td class="num">' + num(o.beats) + '</td>' });
    $('#onlineEmpty').classList.toggle('hidden', on.length > 0);
    renderFeed($('#actFeed'), 30);
  }

  // ---- blocklist ---------------------------------------------------------------------
  async function loadBlocklist() {
    const r = await api('/admin/api/blocklist');
    const box = $('#blockBody'); if (!box) return;
    setHTML(box, r.blocklist.map((b) => '<tr><td>' + esc(b.kind === 'hwid' ? t('block.machine') : t('block.ip')) + '</td><td class="mono">' + esc(b.value) + '</td><td class="muted">' + esc(b.note || '') + '</td>' +
      '<td class="num">' + num(b.hits) + '</td><td class="muted" title="' + esc(fmtFull(b.created)) + '">' + ago(b.created, r.now) + '</td>' +
      '<td class="num"><button class="btn ghost sm" data-action="unblock" data-kind="' + esc(b.kind) + '" data-value="' + esc(b.value) + '">' + tx('common.remove') + '</button></td></tr>').join(''));
    $('#blockEmpty').classList.toggle('hidden', r.blocklist.length > 0);
  }
  function blockNewDialog() {
    formDialog({ title: t('block.newTitle'), ok: t('common.block'), danger: true,
      fields: '<div class="field"><label for="f-bkind">' + tx('common.type') + '</label><select id="f-bkind" name="kind"><option value="hwid">' + tx('block.machineId') + '</option><option value="ip">' + tx('block.ip') + '</option></select></div>' +
        field('value', t('common.value'), { attrs: 'required autofocus spellcheck="false" autocomplete="off"' }) + field('note', t('common.note'), { attrs: 'placeholder="' + esc(t('common.optionalOnlyYou')) + '"' }),
      submit: async (v) => { await post('/admin/api/block', { kind: v.kind, value: v.value.trim(), note: v.note || null }); toast(t('block.done')); await loadBlocklist(); } });
  }

  // ---- logs --------------------------------------------------------------------------
  // The server filters, so a search covers the whole log and not only the rows on screen.
  let logAsk = 0, logBusy = false; // logAsk goes up when the filters change: answers to an older question are dropped
  let logStale = false; // the rows on screen are still those of the old filters
  const logParams = (more = {}) => new URLSearchParams({ n: 100, type: S.logFilter, q: S.logQ.trim(), product: S.logApp, checkins: S.logCheckins ? '1' : '0',
    since: S.logRange ? Math.floor(S.now - Number(S.logRange)) : 0, ...more }).toString();
  // Someone is reading: they scrolled down or opened an event, so new rows must not push the list.
  const readingLogs = () => S.logOpen.size > 0 || $('#logScroll').scrollTop > 8 || $('#main').scrollTop > 120;
  async function loadLogs(bg = false) {
    if (!S.logApps) {
      S.logApps = (await api('/admin/api/catalog', { bg })).products;
      setHTML($('#logApp'), '<option value="">' + tx('keys.allProducts') + '</option>' + S.logApps.map((p) => '<option value="' + esc(p.id) + '">' + esc(p.name || p.id) + '</option>').join(''));
      $('#logApp').classList.toggle('hidden', S.logApps.length < 2);
      $('#logApp').value = S.logApp;
    }
    const replace = !bg || logStale;
    if (replace) { logAsk++; logStale = true; }
    const ask = logAsk;
    const r = await api('/admin/api/logs?' + logParams(), { bg });
    if (ask !== logAsk) return;
    S.now = r.now; logStale = false;
    if (!replace) {
      const gone = S.logRange ? S.logs.filter((l) => l.ts < S.now - Number(S.logRange)) : [];
      if (gone.length) { // too old for the time range by now, and so is everything after them
        S.logs = S.logs.filter((l) => !gone.includes(l)); S.logMore = false;
        gone.forEach((l) => S.logOpen.delete(l.id));
      }
      const have = new Set(S.logs.map((l) => l.id)), fresh = r.logs.filter((l) => !have.has(l.id));
      if (!fresh.length) return gone.length ? updateLogs() : undefined;
      if (S.logs.length && readingLogs()) { S.logNew = fresh.length; return updateLogs(); }
      // a whole page of new rows may hide a gap behind it, so start again from the top
      if (fresh.length === r.logs.length) { S.logs = r.logs; S.logMore = !!r.more; } else S.logs = fresh.concat(S.logs);
    } else { S.logs = r.logs; S.logMore = !!r.more; S.logOpen.clear(); }
    S.logNew = 0;
    updateLogs(bg);
  }
  const reloadLogs = () => loadLogs().then(() => { $('#logScroll').scrollTop = $('#main').scrollTop = 0; }).catch(fail); // phones scroll the page
  async function olderLogs() {
    if (logBusy || logStale || !S.logMore) return;
    logBusy = true;
    const ask = logAsk, last = S.logs.at(-1);
    try {
      const r = await busy($('#logOlder'), () => api('/admin/api/logs?' + logParams({ before: last.ts + '.' + last.id })));
      if (ask !== logAsk || S.logs.at(-1) !== last) return; // the list was replaced meanwhile
      S.logs = S.logs.concat(r.logs); S.logMore = !!r.more;
      updateLogs();
    } catch (e) { fail(e); } finally { logBusy = false; }
  }
  const CLOCK = new Intl.DateTimeFormat(LOCALE, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const LOG_DAY = new Intl.DateTimeFormat(LOCALE, { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
  // The events with a heading per day, and the details under each opened event.
  function logRows() {
    const rows = [], dayOf = (ts) => new Date(ts * 1000).toDateString(), today = dayOf(S.now);
    let day = null;
    for (const l of S.logs) {
      const d = dayOf(l.ts);
      if (d !== day) rows.push({ id: 'day-' + d, day: (d === today ? t('time.today') + ', ' : '') + fmtTs(LOG_DAY, l.ts) });
      day = d;
      rows.push({ id: l.id, l });
      if (S.logOpen.has(l.id)) rows.push({ id: 'x-' + l.id, x: l });
    }
    return rows;
  }
  const keyLink = (k) => '<a href="#/keys/' + encodeURIComponent(k) + '">' + esc(k) + '</a>';
  function logDetails(l) {
    const only = (v, label) => (v ? '<button class="btn sm" data-action="log-only" data-text="' + esc(v) + '">' + tx(label) + '</button>' : '');
    const facts = [[t('common.time'), fmtTs(LOG_DAY, l.ts) + ', ' + fmtTs(CLOCK, l.ts)], [t('logs.code'), l.event], [t('common.key'), l.key], [t('keys.machine'), l.hwid], [t('logs.ip'), l.ip], [t('common.product'), l.product], [t('logs.detail'), l.detail]];
    return '<div class="log-x"><dl class="kv">' + facts.flatMap(([k, v]) => (v ? ['<dt>' + esc(k) + '</dt><dd>' + (v === l.key || v === l.hwid || v === l.ip ? '<span class="mono">' + (v === l.key ? keyLink(v) : esc(v)) + '</span>' : esc(v)) + '</dd>'] : [])).join('') + '</dl><div class="row wrap">' +
      only(l.key, 'logs.onlyKey') + only(l.hwid, 'logs.onlyMachine') + only(l.ip, 'logs.onlyIp') + '</div></div>';
  }
  function logCells(l) {
    const d = detailText(l);
    return '<td class="muted" title="' + esc(fmtFull(l.ts)) + '">' + esc(fmtTs(CLOCK, l.ts)) + '</td><td><span class="status">' + evName(l.event) + '</span></td>' +
      '<td class="mono">' + (l.key ? keyLink(l.key) : '<span class="faint">–</span>') + '</td>' +
      '<td class="muted">' + esc(d) + '</td><td class="mono faint">' + esc(l.ip || '') + '</td>' +
      '<td class="num"><button class="log-tog" aria-label="' + esc(t('logs.details') + ': ' + evLabel(l.event)[1]) + '"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 6l4 4 4-4"/></svg></button></td>';
  }
  function updateLogs(flashNew = false) {
    if (!S.built.logs) return;
    $$('#logSeg button').forEach((b) => press(b, b.dataset.logf === S.logFilter));
    $('#logCheckins').disabled = S.logFilter === 'fail' || S.logFilter === 'admin'; // neither has routine check-ins
    reconcile($('#logsBody'), logRows(), { id: (r) => r.id, tag: 'tr', flashNew,
      cls: (r) => ({ click: r.l, 'log-day': r.day, 'log-more': r.x, 'log-open': r.l && S.logOpen.has(r.l.id) }),
      html: (r) => (r.day ? '<th colspan="6" scope="colgroup">' + esc(r.day) + '</th>' : r.x ? '<td colspan="6">' + logDetails(r.x) + '</td>' : logCells(r.l)) });
    $$('#logsBody .log-tog').forEach((b) => b.setAttribute('aria-expanded', String(b.closest('tr').classList.contains('log-open')))); // not in the markup: a redrawn button would lose the focus
    $('#logsEmpty').classList.toggle('hidden', S.logs.length > 0);
    $('#logOlder').classList.toggle('hidden', !S.logMore);
    $('#logNew').classList.toggle('hidden', !S.logNew);
    if (S.logNew) setText($('#logNew'), t('logs.new', { n: num(S.logNew) }));
  }
  function toggleLog(id) {
    if (!S.logOpen.delete(id)) S.logOpen.add(id);
    updateLogs();
  }
  // Every event of one key, machine or address, check-ins included.
  function onlyLogs(value) {
    const text = '"' + value + '"'; // in quotes: exactly this, so 192.0.2.1 leaves out 192.0.2.10
    Object.assign(S, { logQ: text, logFilter: 'all', logCheckins: true });
    $('#logQ').value = text; $('#logCheckins').checked = true;
    return reloadLogs();
  }
  function clearLogs() {
    Object.assign(S, { logQ: '', logFilter: 'all', logRange: '', logApp: '' });
    for (const id of ['#logQ', '#logRange', '#logApp']) $(id).value = '';
    return reloadLogs();
  }

  // ---- settings ----------------------------------------------------------------------
  // Reload the settings page after an action. The action already worked, so a failed reload
  // is only reported, never treated as the action failing.
  function refreshSettings() { loadSettings().catch(fail); }
  async function loadSettings() {
    const [sec, rt] = await Promise.all([api('/admin/api/security'), api('/admin/api/settings')]);
    S.rt = rt;
    fillRuntime(rt);
    renderPro();
    S.idleMinutes = sec.idleMinutes;
    setText($('#pwInfo'), sec.passwordChanged ? t('set.pwChanged', { when: ago(Math.floor(sec.passwordChanged / 1000)) }) : t('set.pwUsed'));
    setText($('#totpInfo'), sec.totp ? t('set.totpOn') : t('set.totpOff'));
    setHTML($('#totpBtn'), sec.totp ? '<button class="btn danger" data-action="totp-off">' + tx('common.turnOff') + '</button>' : '<button class="btn primary" data-action="totp-on">' + tx('common.turnOn') + '</button>');
    const others = sec.sessions.filter((x) => !x.current).length;
    setText($('#sessInfo'), (others ? pl(others, 'set.otherSessions') : t('set.onlyThis')) + ' ' + t('set.sessEnd', { n: sec.idleMinutes }));
    renderServerSettings();
    await loadWebhooks();
  }
  // ---- settings: webhooks ----------------------------------------------------------------
  async function loadWebhooks() {
    const r = await api('/admin/api/webhooks');
    S.wh = r;
    setHTML($('#whBody'), r.webhooks.length ? r.webhooks.map((w) => '<tr><td class="mono">' + esc(w.url) + (w.enabled ? '' : ' <span class="muted">' + tx('wh.off') + '</span>') + '</td><td>' + esc(w.events === '*' ? t('wh.all') : w.events.join(', ')) +
      '</td><td class="num"><button class="btn sm" data-action="wh-test" data-id="' + esc(w.id) + '">' + tx('wh.test') + '</button> <button class="btn sm" data-action="wh-reveal" data-id="' + esc(w.id) + '">' + tx('wh.secret') + '</button> <button class="btn sm" data-action="wh-toggle" data-id="' + esc(w.id) + '" data-on="' + (w.enabled ? '' : '1') + '">' + (w.enabled ? t('common.turnOff') : t('common.turnOn')) +
      '</button> <button class="btn sm danger" data-action="wh-remove" data-id="' + esc(w.id) + '">' + tx('common.remove') + '</button></td></tr>').join('') : '<tr><td colspan="3" class="muted">' + tx('wh.none') + '</td></tr>');
    setHTML($('#whLog'), r.deliveries.length ? r.deliveries.map((d) => '<tr><td>' + esc(fmtFull(d.created)) + '</td><td>' + esc(d.event) + '</td><td>' + esc(d.status === 'ok' ? t('wh.delivered', { code: d.last_code }) : d.status === 'failed' ? t('wh.failed', { err: d.last_error || '' }) : t('wh.pending') + (d.last_error ? ': ' + d.last_error : '')) + '</td><td>' + d.attempts + '</td></tr>').join('') : '<tr><td colspan="4" class="muted">' + tx('wh.nothing') + '</td></tr>');
  }
  function showSecret(title, secret) {
    openModal('<h2>' + esc(title) + '</h2><p>' + tx('wh.secretLead') + '</p><div class="secret"><span>' + esc(secret) + '</span><button class="btn sm" data-m="copy">' + tx('common.copy') + '</button></div><div class="modal-foot"><button class="btn primary" data-m="ok">' + tx('common.done') + '</button></div>',
      (c) => { $('[data-m=copy]', c).onclick = () => copy(secret); $('[data-m=ok]', c).onclick = () => closeModal(); });
  }
  function webhookAdd() {
    formDialog({ title: t('wh.addTitle'), fields: field('url', t('common.url'), { type: 'url', attrs: 'placeholder="https://example.com/hooks/keystamp" autofocus' }) +
        field('events', t('common.events'), { hint: t('wh.eventsHint', { list: S.wh.events.join(', ') }) }), ok: t('wh.add'),
      submit: async (v) => {
        const r = await post('/admin/api/webhook-add', { url: v.url, events: v.events });
        setTimeout(() => showSecret(t('wh.secretTitle'), r.webhook.secret));
        refreshSettings();
      } });
  }
  async function webhookAction(a, act) {
    const id = a.dataset.id;
    if (act === 'wh-remove' && !(await confirmDialog({ title: t('wh.removeTitle'), text: tx('wh.removeText'), ok: t('common.remove'), danger: true }))) return;
    if (act === 'wh-reveal') { const r = await busy(a, () => post('/admin/api/webhook-reveal', { id })); return showSecret(t('wh.secretTitle'), r.secret); }
    await busy(a, () => post('/admin/api/webhook-' + act.slice(3), { id, on: !!a.dataset.on }));
    if (act === 'wh-test') toast(t('wh.queued'));
    await loadWebhooks();
  }
  function renderServerSettings() {
    const ov = S.ov; if (!ov || !$('#lockSwitch')) return;
    $('#lockSwitch').classList.toggle('on', ov.lockdown);
    $('#lockSwitch').setAttribute('aria-pressed', String(ov.lockdown));
    setText($('#lockInfo'), (ov.lockdown ? t('set.lockOn') : t('set.lockOff')) +
      (ov.server.lockChanged ? ' ' + t('set.lockChanged', { when: ago(+ov.server.lockChanged, ov.now) }) : ''));
    const sv = ov.server;
    setHTML($('#serverKv'), [[t('set.uptime'), dur(sv.uptime)], [t('set.protocol'), 'v' + sv.proto], [t('set.epoch'), sv.epoch == null ? '–' : sv.epoch], [t('set.eventsLogged'), num(sv.totalEvents)]]
      .map(([k, v]) => '<div><dt>' + esc(k) + '</dt><dd>' + esc(v) + '</dd></div>').join(''));
  }

  async function setLockdown(on, btn) {
    if (on && !(await confirmDialog({ title: t('set.lockConfirmT'), text: tx('set.lockConfirm'), ok: t('set.lockConfirmOk'), danger: true }))) return;
    try {
      await busy(btn, () => post('/admin/api/lockdown', { on }));
      S.ov.lockdown = on; S.ov.server.lockChanged = String(S.ov.now);
      applyOverview(S.ov); renderServerSettings();
      toast(on ? t('set.lockIsOn') : t('set.lockIsOff'));
    } catch (e) { fail(e); }
  }

  function changePassword() {
    formDialog({ title: t('set.pwTitle'), lead: tx('set.pwLead'), ok: t('set.pwTitle'),
      fields: field('password', t('set.pwCurrent'), { type: 'password', attrs: 'autocomplete="current-password" autofocus' }) +
        field('next', t('auth.newPassword'), { type: 'password', hint: t('set.pwHint'), attrs: 'autocomplete="new-password"' }) +
        field('confirm', t('set.pwConfirm'), { type: 'password', attrs: 'autocomplete="new-password"' }),
      submit: async (v) => {
        if (v.next !== v.confirm) throw new ApiError(t('set.pwMismatch'), 400, { field: 'confirm' });
        await post('/admin/api/security/password', { password: v.password, next: v.next });
        toast(t('set.pwDone')); refreshSettings();
      } });
  }
  function totpOn() {
    formDialog({ title: t('set.totpT'), lead: tx('set.totpConfirmPw'), ok: t('common.continue'),
      fields: field('password', t('common.password'), { type: 'password', attrs: 'autocomplete="current-password" autofocus' }),
      submit: async (v) => {
        const r = await post('/admin/api/security/totp/start', { password: v.password });
        const grouped = r.secret.replaceAll(/(.{4})/g, '$1 ').trim();
        setTimeout(() => formDialog({ title: t('set.totpAdd'),
          lead: tx('set.totpAddLead'),
          fields: '<div class="field"><div class="secret"><span>' + esc(grouped) + '</span><button type="button" class="btn sm" data-m="copy">' + tx('common.copy') + '</button></div><div class="hint"><a href="' + esc(r.uri) + '">' + tx('set.totpLink') + '</a></div></div>' +
            field('code', t('set.totpCode'), { attrs: 'inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="' + esc(t('set.digits6')) + '" autofocus' }),
          ok: t('set.totpEnable'),
          submit: async (v2) => { await post('/admin/api/security/totp/enable', { code: v2.code }); toast(t('set.totpIsOn')); refreshSettings(); },
          onOpen: (c) => { $('[data-m=copy]', c).onclick = () => copy(r.secret); },
        }));
      } });
  }
  function totpOff() {
    formDialog({ title: t('set.totpOffT'), lead: tx('set.totpOffLead'), ok: t('common.turnOff'), danger: true,
      fields: field('password', t('common.password'), { type: 'password', attrs: 'autocomplete="current-password" autofocus' }) +
        field('code', t('set.totpCurrent'), { attrs: 'inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="' + esc(t('set.digits6')) + '"' }),
      submit: async (v) => { await post('/admin/api/security/totp/disable', v); toast(t('set.totpIsOff')); refreshSettings(); } });
  }
  // ---- settings: team logins and API keys (owner only; the server enforces it) ---------------
  async function renderTeam() {
    const host = $('#teamSettings'); if (!host || S.role !== 'owner') return;
    const [u, k] = await Promise.all([api('/admin/api/team/users'), api('/admin/api/team/apikeys')]);
    const tbl = (head, rows, empty) => rows.length ? '<div class="table-wrap"><table><thead><tr>' + head.map((h) => '<th>' + esc(h) + '</th>').join('') + '<th></th></tr></thead><tbody>' + rows.join('') + '</tbody></table></div>' : '<div class="empty">' + esc(empty) + '</div>';
    const b = (act, label, data, cls = '') => '<button class="btn sm ' + cls + '" data-action="' + act + '" ' + data + '>' + esc(label) + '</button>';
    host.innerHTML =
      '<section class="panel set-card" id="set-users"><div class="panel-head set-head"><div><h2>' + tx('team.logins') + '</h2><p class="sub">' + tx('team.loginsSub') + '</p></div><span class="spacer"></span>' + b('team-user-add', t('team.addUser'), '', 'primary') + '</div>' +
      tbl([t('common.name'), t('team.role'), t('common.status')], u.users.map((x) => '<tr><td>' + esc(x.name) + '</td><td>' + esc(x.role) + '</td><td>' + esc(x.disabled ? t('team.disabled') : t('status.active')) + '</td><td class="num">' +
        b('team-user-disable', x.disabled ? t('team.enable') : t('team.disable'), 'data-name="' + esc(x.name) + '" data-on="' + !x.disabled + '"') + b('team-user-password', t('team.resetPw'), 'data-name="' + esc(x.name) + '"') +
        b('team-user-remove', t('common.delete'), 'data-name="' + esc(x.name) + '"', 'ghost danger') + '</td></tr>'), t('team.noUsers')) + '</section>' +
      '<section class="panel set-card" id="set-apikeys"><div class="panel-head set-head"><div><h2>' + tx('team.apiKeys') + '</h2><p class="sub">' + tx('team.apiKeysSub') + '</p></div><span class="spacer"></span>' + b('team-key-add', t('keys.create'), '', 'primary') + '</div>' +
      tbl([t('common.name'), t('team.id'), t('team.scope'), t('team.lastUsed')], k.keys.map((x) => '<tr><td>' + esc(x.name) + '</td><td class="mono">' + esc(x.id) + '</td><td>' + esc(x.scope) + '</td><td>' + esc(x.revoked ? t('team.revoked') : x.last_used ? ago(x.last_used) : t('common.never')) + '</td><td class="num">' +
        (x.revoked ? '' : b('team-key-revoke', t('team.revoke'), 'data-id="' + esc(x.id) + '"', 'ghost danger')) + '</td></tr>'), t('team.noKeys')) + '</section>';
  }
  // A secret shown once, with a copy button.
  function showOnce(title, text, secret) {
    openModal('<h2>' + esc(title) + '</h2><p>' + esc(text) + '</p><div class="secret"><span>' + esc(secret) + '</span><button class="btn sm" data-m="copy">' + tx('common.copy') + '</button></div><div class="modal-foot"><button class="btn primary" data-m="ok">' + tx('common.done') + '</button></div>',
      (c) => { $('[data-m=copy]', c).onclick = () => copy(secret); $('[data-m=ok]', c).onclick = () => closeModal(); });
  }
  const pwField = field('password', t('team.yourPw'), { type: 'password', attrs: 'autocomplete="current-password" autofocus' });
  document.addEventListener('click', (ev) => {
    const a = ev.target.closest('[data-action^="team-"]'); if (!a) return;
    const d = a.dataset, act = d.action, done = () => renderTeam().catch(fail);
    const run = async () => {
      if (act === 'team-user-add') {
        return formDialog({ title: t('team.addUserT'), ok: t('team.addUser'), lead: tx('team.newPwLead'),
          fields: field('name', t('common.name'), { attrs: 'required spellcheck="false" autocomplete="off"' }) +
            '<div class="field"><label for="f-role">' + tx('team.role') + '</label><select id="f-role" name="role"><option value="support">' + tx('team.support') + '</option></select></div>' +
            field('newPassword', t('team.pwOptional'), { type: 'password', attrs: 'autocomplete="new-password"', hint: t('set.pwHint') }) + pwField,
          submit: async (v) => { const r = await post('/admin/api/team/user-add', v); void done(); if (r.password) setTimeout(() => showOnce(t('team.pwFor', { name: r.name }), t('team.shownOncePrivate'), r.password)); } });
      }
      if (act === 'team-user-password') {
        return formDialog({ title: t('team.resetFor', { name: d.name }), ok: t('keys.reset'), lead: tx('team.resetLead'),
          fields: field('newPassword', t('team.newPwOptional'), { type: 'password', attrs: 'autocomplete="new-password"' }) + pwField,
          submit: async (v) => { const r = await post('/admin/api/team/user-password', { ...v, name: d.name }); if (r.password) setTimeout(() => showOnce(t('team.newPwFor', { name: d.name }), t('team.shownOnce'), r.password)); } });
      }
      if (act === 'team-user-disable' && d.on !== 'true') {
        return formDialog({ title: t('team.enable') + ': ' + d.name, ok: t('team.enable'), lead: tx('set.totpConfirmPw'), fields: pwField,
          submit: async (v) => { await post('/admin/api/team/user-disable', { name: d.name, on: false, password: v.password }); void done(); } });
      }
      if (act === 'team-user-disable') { await post('/admin/api/team/user-disable', { name: d.name, on: true }); return done(); }
      if (act === 'team-user-remove') {
        if (!(await confirmDialog({ title: t('team.deleteTitle', { name: d.name }), text: tx('team.deleteText'), ok: t('team.deleteUser'), danger: true }))) return;
        await post('/admin/api/team/user-remove', { name: d.name }); return done();
      }
      if (act === 'team-key-add') {
        return formDialog({ title: t('team.createKeyT'), ok: t('keys.create'),
          fields: field('name', t('common.name'), { attrs: 'required spellcheck="false" autocomplete="off" placeholder="deploy-script"' }) +
            '<div class="field"><label for="f-scope">' + tx('team.scope') + '</label><select id="f-scope" name="scope"><option value="read">' + tx('team.readOnly') + '</option><option value="full">' + tx('team.full') + '</option></select></div>' + pwField,
          submit: async (v) => { const r = await post('/admin/api/team/apikey-add', v); void done(); setTimeout(() => showOnce(t('team.apiKeyFor', { name: r.name }), t('team.sendBearer'), r.token)); } });
      }
      if (act === 'team-key-revoke') {
        if (!(await confirmDialog({ title: t('team.revokeT'), text: tx('team.revokeText'), ok: t('team.revoke'), danger: true }))) return;
        await post('/admin/api/team/apikey-revoke', { id: d.id }); return done();
      }
    };
    run().catch(fail);
  });

  function rotateToken() {
    formDialog({ title: t('set.rotateT'), lead: tx('set.rotateLead'), ok: t('set.rotateOk'), danger: true,
      fields: field('password', t('common.password'), { type: 'password', attrs: 'autocomplete="current-password" autofocus' }),
      submit: async (v) => {
        const r = await post('/admin/api/token/rotate', { password: v.password });
        setTimeout(() => openModal('<h2>' + tx('set.newToken') + '</h2><p>' + tv('set.tokenNote', { path: '<span class="mono">keys/admin_token.txt</span>' }) + '</p><div class="secret"><span>' + esc(r.token) + '</span><button class="btn sm" data-m="copy">' + tx('common.copy') + '</button></div><div class="modal-foot"><button class="btn primary" data-m="ok">' + tx('common.done') + '</button></div>',
          (c) => { $('[data-m=copy]', c).onclick = () => copy(r.token); $('[data-m=ok]', c).onclick = () => closeModal(); }));
      } });
  }

  // ---- events --------------------------------------------------------------------------
  document.addEventListener('click', (ev) => { onClick(ev).catch(fail); });
  // ---- settings: limits, alerts, backups -------------------------------------------------
  function fillRuntime(rt) {
    for (const [k, v] of Object.entries(rt.settings)) { const i = $('#f-' + k); if (i && !i.dataset.dirty) i.value = v; }
    setText($('#backupInfo'), rt.lastBackup ? t('set.lastBackup', { when: ago(rt.lastBackup, rt.now), date: fmtFull(rt.lastBackup) }) : t('set.noBackup'));
  }
  async function saveRuntime(form, names) {
    const vals = Object.fromEntries(new FormData(form));
    const settings = Object.fromEntries(names.map((n) => [n, vals[n]]));
    setText($('[data-err]', form), '');
    $$('input', form).forEach((i) => i.classList.remove('invalid'));
    try {
      checkNumbers(form);
      const r = await busy($('button[type=submit]', form), () => post('/admin/api/settings', { settings }));
      $$('input', form).forEach((i) => { delete i.dataset.dirty; });
      fillRuntime({ ...S.rt, settings: r.settings });
      toast(t('common.saved'));
    } catch (e) {
      setText($('[data-err]', form), e.message);
      const f = e.data && e.data.field && $('[name="' + e.data.field + '"]', form);
      if (f) { f.classList.add('invalid'); f.focus(); }
    }
  }
  document.addEventListener('submit', (ev) => {
    if (ev.target.id === 'proForm') { ev.preventDefault(); void installPro(ev.target); }
    if (ev.target.id === 'limitsForm') { ev.preventDefault(); void saveRuntime(ev.target, ['trialsPerIpPerDay', 'ipRetentionDays', 'heartbeatRetentionDays', 'deleteExpiredAfterDays']); }
  });
  function backupDialog() {
    formDialog({ title: t('set.backupDl'), lead: tx('set.backupLead'),
      fields: field('password', t('common.password'), { type: 'password', attrs: 'autocomplete="current-password" required autofocus' }), ok: t('common.download'),
      submit: async (v) => { await download('/admin/api/backup', { method: 'POST', body: { password: v.password } }); toast(t('set.backupDone')); refreshSettings(); } });
  }

  // ---- Keystamp Pro ----------------------------------------------------------------------------
  function proLock(view, title, text) {
    return '<div class="panel pro-lock hidden" id="lock-' + view + '"><div class="pro-lock-body"><span class="pro-tag">Pro</span><h2>' + esc(title) + '</h2><p>' + esc(text) + '</p>' +
      '<div class="row"><a class="btn primary" href="#/settings">' + tx('pro.addLicense') + '</a><a class="btn pro-link hidden" target="_blank" rel="noopener">' + tx('common.upgrade') + '</a></div></div></div>';
  }
  const PRO_VIEWS = {
    customers: [t('pro.v1t'), t('pro.v1')],
    sales: [t('pro.v2t'), t('pro.v2')],
  };
  function setLocked(view, on) {
    const l = $('#lock-' + view), b = $('#body-' + view);
    if (l) l.classList.toggle('hidden', !on);
    if (b) b.classList.toggle('hidden', on);
  }
  function renderPro() {
    const p = S.ov && S.ov.pro; if (!p) return;
    BG.setPro(p.ok);
    renderAnimated();
    $$('[data-nav] .pro-tag').forEach((t) => t.classList.toggle('hidden', p.ok));
    $$('.pro-link').forEach((a) => { if (p.url) a.href = p.url; a.classList.toggle('hidden', !p.url); });
    EXT.proHooks.forEach((f) => { try { f(p); } catch (e) { console.error(e); } }); // before Settings exists too: a saved Pro background comes back on any page
    if (!$('#proState')) return;
    const addonNote = p.ok && !p.addon ? '<br><span class="warn">' + tv('pro.noAddon', { dir: '<span class="mono">pro/</span>' }) + '</span>'
      : p.addon ? '<br><span class="muted small">' + tx('pro.installed', { name: p.addon.name + (p.addon.version ? ' ' + p.addon.version : '') }) + '</span>' : '';
    setHTML($('#proState'), (p.ok
      ? tx(p.name || p.email ? 'pro.onFor' : 'pro.on', { who: p.name || p.email }) + ' ' +
        (p.expires ? (p.inGrace ? '<span class="warn">' + tx('pro.grace', { date: fmtDate(p.expires) }) + '</span>' : tx('pro.renews', { date: fmtDate(p.expires) })) : tx('pro.lifetime'))
      : tx('pro.off') + (p.reason ? ' <span class="warn">' + esc(p.reason) + '</span>' : '')) + addonNote);
    $('#proForm').classList.toggle('hidden', p.ok);
    $('#proRemove').classList.toggle('hidden', !p.ok);
  }
  async function installPro(form) {
    const err = $('[data-err]', form); setText(err, '');
    try {
      const st = await busy($('button[type=submit]', form), () => post('/admin/api/pro', { license: new FormData(form).get('license') }));
      S.ov.pro = st; form.reset(); renderPro(); toast(t('pro.thanks'));
    } catch (e) { setText(err, e.message); }
  }

  // Smooth line through points that never overshoots (monotone cubic), so a quiet day still
  // reads as zero and a peak is never drawn higher than it was.
  function smoothPath(P) {
    if (P.length < 3) return 'M' + P.map((p) => p.join(',')).join(' L');
    const n = P.length, dx = [], m = [], t = [];
    for (let i = 0; i < n - 1; i++) { dx[i] = P[i + 1][0] - P[i][0]; m[i] = (P[i + 1][1] - P[i][1]) / dx[i]; }
    t[0] = m[0]; t[n - 1] = m[n - 2];
    for (let i = 1; i < n - 1; i++) t[i] = m[i - 1] * m[i] <= 0 ? 0 : (3 * (dx[i - 1] + dx[i])) / ((2 * dx[i] + dx[i - 1]) / m[i - 1] + (dx[i] + 2 * dx[i - 1]) / m[i]);
    let d = 'M' + P[0][0].toFixed(1) + ',' + P[0][1].toFixed(1);
    for (let i = 0; i < n - 1; i++) {
      const h = dx[i] / 3;
      d += ' C' + (P[i][0] + h).toFixed(1) + ',' + (P[i][1] + h * t[i]).toFixed(1) + ' ' + (P[i + 1][0] - h).toFixed(1) + ',' + (P[i + 1][1] - h * t[i + 1]).toFixed(1) + ' ' + P[i + 1][0].toFixed(1) + ',' + P[i + 1][1].toFixed(1);
    }
    return d;
  }

  // An activation from Lemon Squeezy has no machine id, only "ls:<its id>" and the name the old app gave it.
  const isLs = (m) => /^ls:[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(m.hwid);
  const machineName = (m) => (isLs(m) ? m.ls_name || m.hwid.slice(3) : m.hwid);

  // ---- apps and plans --------------------------------------------------------------------------
  async function loadApps() {
    S.cat = await api('/admin/api/catalog'); S.logApps = null; // the log page lists the apps too
    const box = $('#appList'); if (!box) return;
    const P = S.cat.products;
    if (!P.length) { setHTML(box, '<div class="panel"><div class="empty">' + tx('apps.none') + ' <button class="btn primary sm" data-action="app-new">' + tx('apps.createFirst') + '</button></div></div>'); return; }
    setHTML(box, P.map((p) => '<div class="panel"><div class="panel-head"><h2>' + esc(p.name) + '</h2><span class="mono faint">' + esc(p.id) + '</span>' +
      (p.isDefault ? '<span class="tag">' + tx('apps.default') + '</span>' : '') + (p.locked ? '<span class="tag red">' + tx('apps.locked') + '</span>' : '') + '<span class="sub">' + pl(p.keys, 'n.key') + '</span><span class="spacer"></span>' +
      '<button class="btn ghost sm" data-action="app-rename" data-product="' + esc(p.id) + '">' + tx('apps.rename') + '</button>' +
      (p.isDefault ? '' : '<button class="btn ghost sm" data-action="app-default" data-product="' + esc(p.id) + '">' + tx('apps.makeDefault') + '</button>') +
      '<button class="btn sm ghost ' + (p.locked ? '' : 'danger') + '" data-action="product-lock" data-product="' + esc(p.id) + '" data-on="' + (!p.locked) + '">' + esc(p.locked ? t('apps.unlock') : t('apps.lock')) + '</button>' +
      '<button class="btn sm primary" data-action="plan-edit" data-product="' + esc(p.id) + '">' + tx('apps.newPlan') + '</button></div>' +
      (p.policies.length ? '<div class="table-wrap"><table><thead><tr><th>' + tx('common.plan') + '</th><th>' + tx('common.type') + '</th><th>' + tx('apps.length') + '</th><th>' + tx('common.machines') + '</th><th>' + tx('apps.concurrent') + '</th><th>' + tx('common.features') + '</th><th>' + tx('apps.offline') + '</th><th></th></tr></thead><tbody>' +
        p.policies.map((x) => '<tr><td><b>' + esc(x.name) + '</b></td><td>' + esc(KIND_LABEL[x.kind] || x.kind) + '</td><td>' + (x.days ? pl(x.days, 'n.day') : '<span class="faint">' + tx('apps.forever') + '</span>') + '</td>' +
          '<td>' + esc(x.max_machines === 0 ? t('common.unlimited') : x.max_machines) + '</td><td>' + (x.max_concurrent ? x.max_concurrent : '<span class="faint">' + tx('common.noLimit') + '</span>') + '</td>' +
          '<td>' + (x.features.length ? x.features.map((f) => '<span class="tag">' + esc(f) + '</span>').join(' ') : '<span class="faint">–</span>') + '</td><td>' + (x.offline_days ? pl(x.offline_days, 'n.day') : '<span class="faint">' + tx('common.off') + '</span>') + '</td>' +
          '<td class="num"><button class="btn ghost sm" data-action="plan-edit" data-product="' + esc(p.id) + '" data-plan="' + esc(x.name) + '">' + tx('common.edit') + '</button><button class="btn ghost sm danger" data-action="plan-delete" data-product="' + esc(p.id) + '" data-plan="' + esc(x.name) + '">' + tx('common.delete') + '</button></td></tr>').join('') +
        '</tbody></table></div>' : '<div class="empty">' + tx('apps.noPlans') + '</div>') + lsHtml(p) + '</div>').join(''));
  }
  // The Lemon Squeezy style addresses of one app, under its plans.
  function lsHtml(p) {
    const sw = (name, label, on) => '<button class="switch' + (on ? ' on' : '') + '" data-action="ls-set" data-product="' + esc(p.id) + '" data-name="' + name + '" aria-pressed="' + on + '" aria-label="' + esc(p.name + ': ' + label) + '"></button>';
    const row = (label, text, ctl) => '<div class="setting"><div class="set-txt"><div class="t">' + esc(label) + '</div>' + text + '</div>' + ctl + '</div>';
    const s = (html) => '<div class="s">' + html + '</div>', path = '/ls/' + p.id;
    return '<div class="ls-api">' + row(t('ls.title'), s(tx('ls.sub')) + s(tx('ls.warning')), sw('on', t('ls.title'), p.ls.on)) + (p.ls.on
      ? row(t('ls.address'), s('<span class="mono">https://&lt;' + tx('ls.yourServer') + '&gt;' + esc(path) + '</span>') + s(tx('ls.lastUsed', { when: ago(p.ls.lastUsed) })),
        '<button class="btn sm" data-action="copy" data-text="' + esc(path) + '">' + tx('ls.copyPath') + '</button>') + row(t('ls.buyer'), s(tx('ls.buyerSub')), sw('buyer', t('ls.buyer'), !p.ls.hideBuyer)) : '') + '</div>';
  }
  async function setLs(btn) {
    const { product, name } = btn.dataset, on = btn.getAttribute('aria-pressed') !== 'true';
    try {
      await busy(btn, () => post('/admin/api/product-ls', { product, ...(name === 'on' ? { on } : { hideBuyer: !on }) }));
      await loadApps();
      const again = $('.switch[data-product="' + product + '"][data-name="' + name + '"]'); // the list was redrawn: keep the keyboard where it was
      if (again) again.focus();
    } catch (e) { fail(e); }
  }
  // ---- releases ----------------------------------------------------------------------------------
  const fmtSize = (n) => n == null ? '' : n >= 1_048_576 ? (n / 1_048_576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB';
  async function loadReleases() {
    const [cat, r] = await Promise.all([api('/admin/api/catalog'), api('/admin/api/versions')]);
    S.cat = cat;
    const sel = $('#r-product');
    if (sel && sel._n !== cat.products.length) { sel.innerHTML = cat.products.map((p) => '<option value="' + esc(p.id) + '">' + esc(p.name) + '</option>').join(''); sel._n = cat.products.length; }
    setText($('#relMax'), t('rel.upTo', { mb: r.maxMb }));
    const btn = (act, v, label, cls = 'ghost') => '<button class="btn ' + cls + ' sm" data-action="' + act + '" data-product="' + esc(v.product) + '" data-branch="' + esc(v.branch) + '" data-version="' + esc(v.version) + '">' + esc(label) + '</button>';
    setHTML($('#relList'), cat.products.map((p) => {
      const rows = r.versions.filter((v) => v.product === p.id);
      return '<div class="panel"><div class="panel-head"><h2>' + esc(p.name) + '</h2><span class="mono faint">' + esc(p.id) + '</span><span class="sub">' + pl(rows.length, 'n.release') + '</span></div>' +
        (rows.length ? '<div class="table-wrap"><table><thead><tr><th>' + tx('rel.version') + '</th><th>' + tx('rel.branch') + '</th><th>' + tx('common.status') + '</th><th>' + tx('rel.size') + '</th><th class="num">' + tx('rel.downloads') + '</th><th>' + tx('rel.feature') + '</th><th></th></tr></thead><tbody>' +
          rows.map((v) => '<tr><td><b>' + esc(v.version) + '</b>' + (v.notes ? '<div class="faint small">' + esc(v.notes) + '</div>' : '') + '</td><td>' + esc(v.branch) + '</td>' +
            '<td><span class="tag">' + esc(v.status === 'published' ? t('rel.published') : t('rel.draftTag')) + '</span></td><td>' + fmtSize(v.file_size) + '</td>' +
            '<td class="num">' + v.downloads + '</td><td>' + (v.feature ? '<span class="tag">' + esc(v.feature) + '</span>' : '<span class="faint">–</span>') + '</td>' +
            '<td class="num">' + (v.status === 'published' ? btn('rel-unpublish', v, t('rel.unpublish')) : btn('rel-publish', v, t('rel.publish'), 'primary')) + btn('rel-delete', v, t('common.delete'), 'ghost danger') + '</td></tr>').join('') +
          '</tbody></table></div>' : '<div class="empty">' + tx('rel.none') + '</div>') + '</div>';
    }).join('') || '<div class="panel"><div class="empty">' + tx('rel.needApp') + '</div></div>');
  }
  async function uploadRelease(ev) {
    ev.preventDefault();
    const f = ev.target, file = $('#r-file').files[0], err = $('[data-err]', f);
    setText(err, '');
    if (!file) return setText(err, t('rel.pick'));
    const qs = new URLSearchParams({ product: f.product.value, version: f.version.value, branch: f.branch.value, feature: f.feature.value, notes: f.notes.value, name: file.name });
    try {
      await busy($('button[type=submit]', f), async () => {
        const r = await fetch('/admin/api/versions/upload?' + qs, { method: 'POST', headers: { 'content-type': 'application/octet-stream', 'x-csrf-token': S.csrf }, credentials: 'same-origin', body: file });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) throw new ApiError(d.error || t('err.upload', { status: r.status }), r.status, d);
      });
      f.reset(); f.branch.value = 'stable'; toast(t('rel.uploaded')); await loadReleases();
    } catch (e) { setText(err, e.message); }
  }
  async function releaseAction(a, act) {
    const d = { product: a.dataset.product, branch: a.dataset.branch, version: a.dataset.version };
    if (act === 'delete' && !(await confirmDialog({ title: t('rel.deleteTitle', { version: d.version }), text: tx('rel.deleteText'), ok: t('rel.deleteOk'), danger: true }))) return;
    try { await busy(a, () => post('/admin/api/versions/' + act, d)); toast(act === 'publish' ? t('rel.published') : act === 'unpublish' ? t('rel.unpublished') : t('rel.deleted')); await loadReleases(); } catch (e) { fail(e); }
  }
  const KIND_LABEL = { perpetual: t('apps.kindPerpetual'), subscription: t('apps.kindSub'), trial: t('apps.kindTrial') };
  function appDialog() {
    formDialog({ title: t('apps.new'), lead: tv('apps.newLead', { path: '<span class="mono">GET /v1/products/&lt;id&gt;/public-key</span>' }),
      fields: field('id', t('apps.id'), { attrs: 'required autofocus spellcheck="false" autocomplete="off" placeholder="photoflow"', hint: t('apps.idHint') }) +
        field('name', t('common.name'), { attrs: 'placeholder="PhotoFlow"' }) + field('prefix', t('apps.prefix'), { attrs: 'placeholder="PHOTOFLOW" spellcheck="false"', hint: t('apps.prefixHint') }),
      ok: t('apps.create'), submit: async (v) => { await post('/admin/api/product-create', v); toast(t('apps.created')); await loadApps(); } });
  }
  function planDialog(product, name) {
    const p = S.cat.products.find((x) => x.id === product);
    const x = name ? p.policies.find((y) => y.name === name) : { kind: 'perpetual', days: '', max_machines: 1, max_concurrent: 0, features: [], offline_days: 0, max_ips: 0, ip_timeout_days: 0, machine_timeout_days: 0, expiry_start: 'created', metadata: {} };
    const sel = '<div class="field"><label for="f-kind">' + tx('common.type') + '</label><select id="f-kind" name="kind">' + Object.entries(KIND_LABEL).map(([k, l]) => '<option value="' + k + '"' + (k === x.kind ? ' selected' : '') + '>' + esc(l) + '</option>').join('') + '</select></div>';
    formDialog({ title: name ? t('plan.editTitle', { name }) : t('plan.newFor', { name: p.name }), lead: name ? t('plan.editLead') : '',
      fields: (name ? '<input type="hidden" name="name" value="' + esc(name) + '">' : field('name', t('plan.name'), { attrs: 'required autofocus spellcheck="false" placeholder="pro-yearly"', hint: t('plan.nameHint') })) + sel +
        field('days', t('plan.days'), { type: 'number', value: x.days || '', attrs: 'min="1"', hint: t('plan.daysHint') }) +
        field('maxMachines', t('plan.machines'), { type: 'number', value: x.max_machines, attrs: 'min="0"', hint: t('plan.machinesHint') }) +
        field('maxConcurrent', t('apps.concurrent'), { type: 'number', value: x.max_concurrent || 0, attrs: 'min="0"', hint: t('plan.concurrentHint') }) +
        field('features', t('common.features'), { value: x.features.join(', '), attrs: 'spellcheck="false" placeholder="export, sync"', hint: t('plan.featuresHint') }) +
        field('offlineDays', t('plan.offline'), { type: 'number', value: x.offline_days || 0, attrs: 'min="0"', hint: t('plan.offlineHint') }) +
        field('max_ips', t('keys.ipTitle'), { type: 'number', value: x.max_ips || 0, attrs: 'min="0"', hint: t('plan.ipHint') }) +
        field('ip_timeout_days', t('plan.ipTimeout'), { type: 'number', value: x.ip_timeout_days || 0, attrs: 'min="0"', hint: t('plan.ipTimeoutHint') }) +
        field('machine_timeout_days', t('plan.machineTimeout'), { type: 'number', value: x.machine_timeout_days || 0, attrs: 'min="0"', hint: t('plan.machineTimeoutHint') }) +
        '<div class="field"><label for="f-expstart">' + tx('plan.expiryStarts') + '</label><select id="f-expstart" name="expiry_start"><option value="created"' + (x.expiry_start === 'first_use' ? '' : ' selected') + '>' + tx('plan.atCreate') + '</option><option value="first_use"' + (x.expiry_start === 'first_use' ? ' selected' : '') + '>' + tx('plan.atFirstUse') + '</option></select></div>' +
        metaField(x.metadata && Object.keys(x.metadata).length ? JSON.stringify(x.metadata, null, 2) : ''),
      ok: name ? t('plan.save') : t('plan.create'),
      submit: async (v) => { checkMeta(v.metadata); await post('/admin/api/policy-save', { ...v, product, features: v.features.split(',').map((f) => f.trim()).filter(Boolean) }); toast(t('keys.planSaved')); await loadApps(); } });
  }

  // ---- look: theme + palette (only cosmetic; saved in this browser, applied early by theme.js) ----
  function setLook({ theme, palette }) {
    const d = document.documentElement;
    // the same allowlist theme.js uses: only known names reach the DOM and localStorage
    if (theme && theme !== 'light' && theme !== 'dark') theme = null;
    if (palette && !['mono', 'ocean', 'sage', 'stamp'].includes(palette)) palette = null;
    if (theme) { d.dataset.theme = theme; try { localStorage.setItem('ks-theme', theme); } catch { /* ignore */ } renderBackgrounds(); }
    if (palette) { d.dataset.palette = palette; try { localStorage.setItem('ks-palette', palette); } catch { /* ignore */ } }
    $$('[data-action="palette"]').forEach((b) => press(b, b.dataset.palette === d.dataset.palette));
    $$('[data-action="theme-set"]').forEach((b) => press(b, b.dataset.theme === d.dataset.theme));
    if (S.view === 'overview') updateOverview();
    if (S.uGeom) drawUsers();
  }

  // ---- background: tiles in Settings; backdrop.js draws and stores the pictures ----
  const BG = window.KSBackdrop;
  BG.onchange = renderBackgrounds;
  $('#main').addEventListener('scroll', sceneSoon, { passive: true });
  window.addEventListener('resize', sceneSoon);
  function renderBackgrounds() {
    if (!$('#bgTiles')) return;
    const had = document.activeElement.dataset.bgId;
    const img = (src) => { const i = new Image(); i.alt = ''; i.src = src; return i; };
    const engraving = () => {
      const s = $('.engraving').cloneNode(true); $('defs', s).remove(); // its <use> marks still find the page's own shapes
      s.setAttribute('class', 'bg-engraving'); s.setAttribute('viewBox', '890 30 560 315'); return s;
    };
    const drawn = (thumb) => { if (typeof thumb === 'string') return img(thumb); const c = document.createElement('canvas'); c.width = 480; c.height = 270; try { thumb(c); } catch (e) { console.error(e); } return c; };
    const pic = (n) => img('/assets/backgrounds/' + n + (document.documentElement.dataset.theme === 'light' ? '-light' : '') + '-thumb.webp');
    const images = [['engraving', t('bg.engraving'), engraving], ['stitched', t('bg.stitched'), () => pic('stitched')], ['custom', t('bg.own'), () => BG.own ? img(BG.own.stillUrl) : null]];
    const animated = BG.extra.map((x) => [x.id, x.name, () => drawn(x.thumb)]);
    const tile = ([id, name, thumb]) => {
      const on = BG.current === id, add = id === 'custom' && !BG.own, b = document.createElement('button');
      b.type = 'button'; b.className = 'bg-tile' + (on ? ' on' : ''); b.dataset.action = add ? 'bg-upload' : 'bg'; b.dataset.bgId = id;
      if (!add) b.setAttribute('aria-pressed', String(on));
      b.innerHTML = '<span class="bg-thumb">' + (add ? '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3v10M3 8h10"/></svg>' : '') + '</span><span class="bg-name"><span>' + esc(name) + '</span><svg class="ck" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 8.5l2.5 2.5L12 5.5"/></svg></span>';
      const p = thumb(); if (p) $('.bg-thumb', b).append(p);
      return b;
    };
    $('#bgTiles').replaceChildren(...images.map(tile));
    $('#bgAnimated').replaceChildren(...animated.map(tile));
    renderAnimated();
    if (had) $('[data-bg-id="' + had + '"]')?.focus();
    $('#bgOwn').classList.toggle('hidden', !BG.own);
    setText($('#bgHint'), t(BG.allowVideo ? 'bg.hintVideo' : 'bg.hint'));
    $('#bgFile').accept = 'image/jpeg,image/png,image/webp,image/avif,image/gif' + (BG.allowVideo ? ',video/mp4,video/webm' : '');
  }
  // tiles with Pro, one line without it, and nothing at all when Pro is on but brings no backgrounds
  function renderAnimated() {
    if (!$('#bgPro')) return;
    const on = !!(S.ov && S.ov.pro && S.ov.pro.ok), any = BG.extra.length > 0;
    $('#bgAnimatedLabel').classList.toggle('hidden', on && !any);
    $('#bgAnimated').classList.toggle('hidden', !on || !any);
    $('#bgPro').classList.toggle('hidden', on);
    $('#bgMotion').classList.toggle('hidden', !on || !(any || (BG.own && BG.own.videoUrl)));
    setText($('#bgMotion button'), t(BG.paused ? 'bg.play' : 'bg.pause'));
  }
  async function saveBackground(ev) {
    const file = ev.target.files[0]; if (!file) return;
    ev.target.value = ''; // so picking the same file again still counts
    setText($('#bgErr'), '');
    const btn = BG.own ? $('#bgOwn [data-action="bg-upload"]') : null, tile = $('[data-bg-id="custom"]');
    tile.setAttribute('aria-busy', 'true');
    try { if (await busy(btn, () => BG.save(file))) toast(t('bg.saved')); } catch (e) { setText($('#bgErr'), t(e.code ? 'bg.' + e.code : 'err.generic')); }
    $('[data-bg-id="custom"]').removeAttribute('aria-busy');
  }

  async function onClick(ev) {
    const tg = ev.target;
    if (ev.detail > 1 && Date.now() - modalShut < 400) return; // the second half of a double click on a dialog's button
    if (tg.closest('.skip')) { ev.preventDefault(); $('#main').focus(); return; } // the part after # names the page, so don't follow the link
    const link = tg.closest('a[href^="#/"]'); if (link) delete S.scroll[link.hash.slice(2).split('/')[0]]; // a link opens a page at the top, Back where it was
    if (tg.closest('#scrim')) return closeDrawer();
    if (tg === $('#modal')) return downOn === tg ? closeModal() : undefined; // not a drag that began inside, like selecting text
    if (tg.closest('tr.click') && !tg.closest('a, button, input') && String(window.getSelection())) return; // selecting text to copy is not a click
    const sortTh = tg.closest('th[data-sort]');
    if (sortTh) { const k = sortTh.dataset.sort; if (S.sort === k) S.dir *= -1; else { S.sort = k; S.dir = k === 'key' || k === 'product' || k === 'plan' ? 1 : -1; } return updateKeys(); }
    const segB = tg.closest('[data-status]');
    if (segB) { S.status = segB.dataset.status; return updateKeys(); }
    for (const h of EXT.clicks) if (await h(tg, ev)) return;
    const logB = tg.closest('[data-logf]');
    if (logB) { S.logFilter = logB.dataset.logf; $$('#logSeg button').forEach((b) => press(b, b === logB)); return reloadLogs(); }
    const logTr = tg.closest('#logsBody tr.click');
    if (logTr && !tg.closest('a')) return toggleLog(Number(logTr.dataset.id));
    const a = tg.closest('[data-action]');
    if (a) {
      const act = a.dataset.action;
      if (act === 'log-new') return reloadLogs();
      if (act === 'log-older') return olderLogs();
      if (act === 'log-only') return onlyLogs(a.dataset.text);
      if (act === 'log-clear') return clearLogs();
      if (act === 'logout') return logout();
      if (act === 'theme') return setLook({ theme: document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark' });
      if (act === 'palette') return setLook({ palette: a.dataset.palette });
      if (act === 'bg') { setText($('#bgErr'), ''); return BG.set(a.dataset.bgId); }
      if (act === 'scene-top') { $('#main').scrollTo({ top: 0, behavior: REDUCED.matches ? 'auto' : 'smooth' }); $('#main').focus({ preventScroll: true }); return; }
      if (act === 'bg-upload') return $('#bgFile').click();
      if (act === 'bg-motion') { BG.paused = !BG.paused; return; }
      if (act === 'bg-remove') {
        try { await busy(a, () => BG.remove()); $('[data-bg-id="custom"]').focus(); } catch (e) { setText($('#bgErr'), t(e.code ? 'bg.' + e.code : 'err.generic')); }
        return;
      }
      if (act === 'theme-set') return setLook({ theme: a.dataset.theme });
      if (act === 'set-jump') { const to = document.getElementById(a.dataset.to); if (to) to.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' }); return; }
      if (act === 'mint') return mintDialog();
      if (act === 'close-drawer') return closeDrawer();
      if (act === 'copy') return copy(a.dataset.text);
      if (act === 'save-field') return saveField(a);
      if (act === 'key-ips') return ipsDialog(a.dataset.key);
      if (act === 'key-metadata') return metadataDialog(a.dataset.key);
      if (act === 'block') return blockDialog(a.dataset.kind, a.dataset.value);
      if (act === 'block-new') return blockNewDialog();
      if (act === 'unblock') {
        try { await busy(a, () => post('/admin/api/block', { kind: a.dataset.kind, value: a.dataset.value, remove: true })); toast(t('block.unblocked')); await loadBlocklist(); } catch (e) { fail(e); }
        return;
      }
      if (['ban', 'unban', 'reset', 'extend', 'lifetime', 'release', 'delete'].includes(act)) return keyAction(a, act);
      if (act === 'bulk') return bulkAction(a, a.dataset.bulk);
      if (act === 'bulk-clear') { S.sel.clear(); return updateKeys(); }
      if (act === 'export') { try { await busy(a, () => download('/admin/api/export?what=' + a.dataset.what + (a.dataset.what === 'logs' ? '&' + logParams() : ''))); } catch (e) { fail(e); } return; }
      if (act === 'backup') return backupDialog();
      if (act === 'wh-add') return webhookAdd();
      if (['wh-test', 'wh-reveal', 'wh-toggle', 'wh-remove'].includes(act)) return webhookAction(a, act);
      if (act === 'pro-remove') {
        if (!(await confirmDialog({ title: t('pro.removeT'), text: tx('pro.removeText'), ok: t('common.remove'), danger: true }))) return;
        try { S.ov.pro = await busy(a, () => post('/admin/api/pro/remove')); renderPro(); } catch (e) { fail(e); }
        return;
      }
      if (act === 'app-new') return appDialog();
      if (act === 'ls-set') return setLs(a);
      if (act.startsWith('rel-')) return releaseAction(a, act.slice(4));
      if (act === 'app-rename') {
        const p = S.cat.products.find((x) => x.id === a.dataset.product);
        return formDialog({ title: t('apps.renameTitle', { name: p.name }), fields: field('name', t('common.name'), { value: p.name, attrs: 'required autofocus' }), ok: t('apps.rename'),
          submit: async (v) => { await post('/admin/api/product-rename', { product: p.id, name: v.name }); await loadApps(); } });
      }
      if (act === 'app-default') {
        if (!(await confirmDialog({ title: t('apps.defaultTitle', { id: a.dataset.product }), text: tx('apps.defaultText'), ok: t('apps.makeDefault') }))) return;
        try { await busy(a, () => post('/admin/api/product-default', { product: a.dataset.product })); await loadApps(); } catch (e) { fail(e); }
        return;
      }
      if (act === 'plan-edit') return planDialog(a.dataset.product, a.dataset.plan || null);
      if (act === 'plan-delete') {
        if (!(await confirmDialog({ title: t('plan.deleteTitle', { name: a.dataset.plan }), text: tx('plan.deleteText'), ok: t('plan.deleteOk'), danger: true }))) return;
        try { await busy(a, () => post('/admin/api/policy-delete', { product: a.dataset.product, name: a.dataset.plan })); toast(t('plan.deleted')); await loadApps(); } catch (e) { fail(e); }
        return;
      }
      if (act === 'lockdown-off') return setLockdown(false, a);
      if (act === 'lockdown-toggle') return setLockdown(!S.ov.lockdown, a);
      if (act === 'change-password') return changePassword();
      if (act === 'totp-on') return totpOn();
      if (act === 'totp-off') return totpOff();
      if (act === 'rotate-token') return rotateToken();
      if (act === 'signout-others') {
        try { await busy(a, () => post('/admin/api/security/signout-others')); toast(t('ev.admin_signout_others')); refreshSettings(); } catch (e) { fail(e); }
        return;
      }
      if (act === 'product-lock') {
        const on = a.dataset.on === 'true', id = a.dataset.product;
        if (on && !(await confirmDialog({ title: t('apps.lockTitle', { id }), text: tx('apps.lockText'), ok: t('apps.lockOk'), danger: true }))) return;
        try { await busy(a, () => post('/admin/api/product-lock', { product: id, on })); toast(on ? t('apps.isLocked') : t('apps.isUnlocked')); if (S.view === 'apps') await loadApps(); else refreshSettings(); } catch (e) { fail(e); }
        return;
      }
    }
    const row = tg.closest('tr[data-key]');
    if (row && !tg.closest('a, input, label, .selcol')) go('#/' + S.view + '/' + encodeURIComponent(row.dataset.key));
  }
  document.addEventListener('input', (ev) => { if (ev.target.dataset && (ev.target.dataset.edit || ev.target.closest('form.grid-form'))) ev.target.dataset.dirty = '1'; });
  document.addEventListener('change', (ev) => {
    const t = ev.target;
    if (t.classList.contains('rowsel')) { if (t.checked) S.sel.add(t.dataset.sel); else S.sel.delete(t.dataset.sel); updateBulk(); }
    if (t.id === 'selAll') { (S.shown || []).forEach((k) => { if (t.checked) S.sel.add(k); else S.sel.delete(k); }); updateKeys(); }
  });
  document.addEventListener('keydown', (ev) => {
    // Keep Tab inside an open dialog (the modal first, else the key drawer).
    if (ev.key === 'Tab') {
      const box = !$('#modal').classList.contains('hidden') ? $('#modal') : S.openKey ? $('#drawer') : null;
      if (box) {
        const f = [...box.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')].filter((x) => !x.disabled && x.offsetParent !== null);
        if (f.length) {
          const first = f[0], last = f.at(-1);
          if (!box.contains(document.activeElement)) { ev.preventDefault(); first.focus(); return; }
          if (ev.shiftKey && document.activeElement === first) { ev.preventDefault(); last.focus(); return; }
          if (!ev.shiftKey && document.activeElement === last) { ev.preventDefault(); first.focus(); return; }
        }
      }
    }
    if (ev.key === 'Enter' && ev.repeat && ev.target.tagName !== 'TEXTAREA') { ev.preventDefault(); return; } // a held key is one press
    const typing = /^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement && document.activeElement.tagName);
    if (ev.key === 'Escape') {
      if (!$('#modal').classList.contains('hidden')) return closeModal();
      if (S.openKey) return closeDrawer();
      if (typing) document.activeElement.blur();
      return;
    }
    const spaced = ev.key === ' ' && ev.target.matches && ev.target.matches('tr[data-key], th[data-sort]');
    if (spaced) ev.preventDefault(); // Space presses, like on a button, and does not scroll
    if (ev.key === 'Enter' || spaced) {
      const edit = ev.target.dataset && ev.target.dataset.edit;
      if (edit) { ev.preventDefault(); return saveField($('[data-action=save-field][data-field="' + edit + '"]')); }
      for (const h of EXT.keys) if (h(ev)) return;
      const tr = ev.target.closest && ev.target.closest('tr[data-key]');
      if (tr) return go('#/' + S.view + '/' + encodeURIComponent(tr.dataset.key));
      const th = ev.target.closest && ev.target.closest('th[data-sort]');
      if (th) return th.click();
    }
    if (typing || ev.metaKey || ev.ctrlKey || ev.altKey || !S.csrf || !$('#modal').classList.contains('hidden')) return;
    if (ev.key === '/') { ev.preventDefault(); if (S.view !== 'keys') go('#/keys'); setTimeout(() => $('#keyQ') && $('#keyQ').focus(), 0); }
    if (ev.key === 'n' && S.role === 'owner') { ev.preventDefault(); void mintDialog(); }
  });
  window.addEventListener('hashchange', route);
  window.addEventListener('pagehide', () => { try { if (S.csrf) sessionStorage.setItem('ks-scroll', S.view + ' ' + $('#main').scrollTop); } catch { /* storage blocked */ } });
  document.addEventListener('visibilitychange', () => { if (!document.hidden && S.csrf) { S.tick = 5; void poll(); } }); // 6 refreshes every list, whatever its pace

  // ---- Pro add-on hooks ----------------------------------------------------------------
  // The Pro add-on's script (/assets/pro.js, empty without the add-on) runs after this file and
  // adds its pages through window.KS.
  const EXT = { views: {}, settings: [], proHooks: [], clicks: [], keys: [] };
  window.KS = Object.freeze({
    S, api, post, download, $, $$, esc, plural, t, pl, money, num, ago, fmtDate, fmtFull, dayLabel, niceMax, smoothPath, statusHtml,
    setText, setHTML, openModal, closeModal, confirmDialog, formDialog, field, fail, busy, toast, skelRows, loadingLine, saveRuntime, proLock, setLocked,
    // view(name, { build(el), load(bg), poll(tick) }) for the Customers and Sales pages
    view: (name, def) => { if (PRO_VIEWS[name]) EXT.views[name] = def; },
    settingsPanel: (fn) => { EXT.settings.push(fn); },
    onPro: (fn) => { EXT.proHooks.push(fn); },
    onClick: (fn) => { EXT.clicks.push(fn); },
    onEnter: (fn) => { EXT.keys.push(fn); },
    // backgrounds: addBackground({ id, name, thumb, mount(host, { reduced }) }); a setter, so it works on this frozen object
    addBackground: (def) => BG.add(def),
    get allowVideoBackground() { return BG.allowVideo; },
    set allowVideoBackground(on) { BG.allowVideo = on; },
  });

  // ---- boot --------------------------------------------------------------------------
  document.addEventListener('DOMContentLoaded', () => { void boot(); });
  async function boot() {
    applyStatic();
    $('#authForm').addEventListener('submit', authSubmit);
    const session = async () => {
      const s = await api('/admin/api/session');
      if (S.csrf) return; // signed in while this was on its way
      S.idleMinutes = s.idleMinutes;
      if (s.authed) { S.csrf = s.csrf; S.role = s.role; enterApp(); }
      else if (s.setup && !$('#auth').classList.contains('hidden')) setText($('#authLead'), t('auth.enterPassword')); // keeps what was typed
      else showAuth(s.setup ? 'login' : 'setup');
    };
    try { await session(); } catch {
      showAuth('login', t('err.offline'));
      const again = setInterval(() => { if (S.csrf) clearInterval(again); else session().then(() => clearInterval(again), () => { /* still away */ }); }, 5000);
    }
  }
})();
