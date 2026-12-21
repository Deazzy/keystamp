'use strict';
// Keystamp admin UI. No framework: views are built once, then patched in place on every poll, so
// nothing flickers, scroll and focus survive, and edits update the row you touched.
(() => {
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const esc = (s) => String(s == null ? '' : s).replaceAll(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const plural = (n, w) => n + ' ' + w + (n === 1 ? '' : 's');

  const S = {
    csrf: null, view: null, ov: null, now: 0, keys: [], keysLoaded: false, cat: null,
    sort: 'last_seen', dir: -1, q: '', status: 'all', product: '',
    feed: [], lastId: 0, logs: [], logFilter: 'all', logQ: '',
    openKey: null, drawerData: null, tick: 0, offline: false, idleMinutes: 30, built: {},
    sel: new Set(), rt: null,
  };

  // ---- API -------------------------------------------------------------------
  class ApiError extends Error { constructor(m, status, data) { super(m); this.status = status; this.data = data || {}; } }
  async function api(path, { method = 'GET', body, bg = false } = {}) {
    const headers = {};
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (method !== 'GET' && S.csrf) headers['x-csrf-token'] = S.csrf;
    if (bg) headers['x-ks-poll'] = '1';
    let r;
    try { r = await fetch(path, { method, headers, credentials: 'same-origin', body: body === undefined ? undefined : JSON.stringify(body) }); }
    catch { setOffline(true); throw new ApiError('Cannot reach the server.', 0); }
    setOffline(false);
    let data = {}; try { data = await r.json(); } catch { /* empty */ }
    if (r.status === 401 && data.error === 'signed out') { signedOut(true); throw new ApiError('Signed out', 401, data); }
    if (!r.ok) throw new ApiError(data.error || 'Request failed (' + r.status + ')', r.status, data);
    return data;
  }
  const post = (path, body = {}) => api(path, { method: 'POST', body });
  // Fetches a file and hands it to the browser as a download (keeps the CSRF header and cookie).
  async function download(path, { method = 'GET', body } = {}) {
    const headers = {};
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (method !== 'GET') headers['x-csrf-token'] = S.csrf;
    const r = await fetch(path, { method, headers, credentials: 'same-origin', body: body === undefined ? undefined : JSON.stringify(body) });
    if (!r.ok) { let d = {}; try { d = await r.json(); } catch { /* not json */ } if (r.status === 401 && d.error === 'signed out') signedOut(true); throw new ApiError(d.error || 'Download failed (' + r.status + ')', r.status, d); }
    const name = (/filename="([^"]+)"/.exec(r.headers.get('content-disposition') || '') || [])[1] || 'download';
    const url = URL.createObjectURL(await r.blob());
    const a = document.createElement('a'); a.href = url; a.download = name; document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }
  const money = (cents, cur = 'usd') => { try { return (cents / 100).toLocaleString(undefined, { style: 'currency', currency: cur.toUpperCase() }); } catch { return (cents / 100).toFixed(2) + ' ' + cur.toUpperCase(); } };

  // ---- formatting ------------------------------------------------------------
  function ago(ts, now = S.now) {
    if (ts == null) return 'never';
    const s = Math.max(0, now - ts);
    if (s < 45) return 'just now';
    if (s < 3600) return Math.round(s / 60) + 'm ago';
    if (s < 86_400) return Math.floor(s / 3600) + 'h ago';
    if (s < 86_400 * 30) return Math.floor(s / 86_400) + 'd ago';
    return fmtDate(ts);
  }
  function short(ts, now = S.now) {
    const s = Math.max(0, now - ts);
    if (s < 60) return s + 's'; if (s < 3600) return Math.floor(s / 60) + 'm'; if (s < 86_400) return Math.floor(s / 3600) + 'h'; return Math.floor(s / 86_400) + 'd';
  }
  const fmtDate = (ts) => ts == null ? '' : new Date(ts * 1000).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
  const fmtFull = (ts) => ts == null ? '' : new Date(ts * 1000).toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  function expiry(e, now = S.now, pending = null) {
    if (e == null) return pending != null ? { text: plural(pending, 'day') + ' from first use', cls: '' } : { text: 'Never', cls: 'faint' };
    const l = e - now;
    if (l <= 0) return { text: 'Expired ' + fmtDate(e), cls: 'warn' };
    const d = Math.floor(l / 86_400);
    return { text: d >= 1 ? 'in ' + plural(d, 'day') : 'in ' + Math.max(1, Math.floor(l / 3600)) + 'h', cls: d < 7 ? 'warn' : '' };
  }
  function dur(s) { if (s < 3600) return Math.floor(s / 60) + 'm'; if (s < 86_400) return Math.floor(s / 3600) + 'h ' + Math.floor((s % 3600) / 60) + 'm'; return Math.floor(s / 86_400) + 'd ' + Math.floor((s % 86_400) / 3600) + 'h'; }
  const num = (n) => Number(n || 0).toLocaleString();

  const STATUS = { active: ['green', 'Active'], new: ['blue', 'Not used yet'], expired: ['amber', 'Expired'], banned: ['red', 'Banned'] };
  // A "trial" plan of kind "trial" from policy "trial" reads as one word, not three.
  const planMeta = (s) => { const x = [s.kind !== s.plan && s.kind, s.policy && s.policy !== s.plan && 'policy ' + s.policy].filter(Boolean); return x.length ? ' <span class="faint">' + esc(x.join(', ')) + '</span>' : ''; };
  const statusHtml = (st) => { const [c, l] = STATUS[st] || ['', esc(st)]; return '<span class="status pill' + (c ? ' ' + c : '') + '"><span class="dot ' + c + '"></span>' + l + '</span>'; };

  const EVENTS = {
    license_ok: ['green', 'License check passed'], license_fail: ['red', 'License check failed'],
    heartbeat_ok: ['', 'Heartbeat'], heartbeat_fail: ['red', 'Heartbeat refused'],
    admin_login: ['accent', 'Admin signed in'], admin_login_fail: ['red', 'Admin sign-in failed'], admin_reauth_fail: ['red', 'Admin password re-check failed'],
    admin_mint: ['accent', 'Key created'], admin_ban: ['accent', 'Key banned'], admin_unban: ['accent', 'Key unbanned'],
    admin_reset_hwid: ['accent', 'Machine binding reset'], admin_release: ['accent', 'Machine freed'], admin_delete: ['accent', 'Key deleted'],
    admin_extend: ['accent', 'Expiry extended'], admin_lifetime: ['accent', 'Made lifetime'], admin_plan: ['accent', 'Plan changed'],
    admin_note: ['accent', 'Note changed'], admin_features: ['accent', 'Features changed'], admin_lockdown: ['accent', 'Lockdown changed'],
    admin_product_lock: ['accent', 'Product lock changed'], admin_token_rotate: ['accent', 'Admin token rotated'],
    admin_password_set: ['accent', 'Admin password set'], admin_2fa_on: ['accent', '2FA turned on'], admin_2fa_off: ['accent', '2FA turned off'],
    admin_signout_others: ['accent', 'Other sessions signed out'],
  };
  function evLabel(ev) {
    if (EVENTS[ev]) return EVENTS[ev];
    const c = /fail|refus|denied/.test(ev) ? 'red' : /ok$/.test(ev) ? 'green' : ev.startsWith('admin') ? 'accent' : '';
    const t = ev.replace(/^admin_/, 'admin ').replaceAll('_', ' ');
    return [c, t.charAt(0).toUpperCase() + t.slice(1)];
  }
  const REASONS = { ip_limit: 'Too many IP addresses', blocked: 'Blocked machine or IP', banned: 'Key banned', expired: 'Key expired', invalid_key: 'Unknown key',
    concurrent_limit: 'Too many running at once', not_activated: 'Machine not activated', locked: 'Lockdown on', bad_request: 'Bad request', tampered: 'Tampered request' };
  const reasonText = (r) => REASONS[r] || r || '';
  const detailText = (e) => (/_fail$/.test(e.event) ? reasonText(e.detail) : e.detail || '');
  const evName = (ev) => { const [c, l] = evLabel(ev); return '<span class="dot ' + c + '"></span><span>' + esc(l) + '</span>'; };

  // ---- DOM helpers -----------------------------------------------------------
  function setText(el, v) { if (el && el.textContent !== String(v)) el.textContent = v; }
  function setHTML(el, h) { if (el && el._h !== h) { el.innerHTML = h; el._h = h; } }
  // Keyed list update: reuse nodes by id, touch only rows whose markup changed, keep order.
  function reconcile(box, items, { id, html, tag = 'div', init, cls, flashNew = false }) {
    const have = new Map();
    for (const el of [...box.children]) if (el.dataset.id != null) have.set(el.dataset.id, el); else el.remove();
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
  function loadingLine(label = 'Loading') { return '<div class="loading-line" role="status">' + DOTS + '<span class="sr-only">' + esc(label) + '</span></div>'; }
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
    if (btn._ldT) { clearTimeout(btn._ldT); btn.classList.remove('finishing'); }
    let sp = $('.ld-spinner', btn);
    if (!sp) { btn.insertAdjacentHTML('beforeend', SPIN); sp = btn.lastElementChild; }
    sp.classList.remove('done');
    btn.classList.add('busy');
    btn.setAttribute('aria-busy', 'true');
    const clear = () => { btn._ldT = null; btn.classList.remove('busy', 'finishing'); btn.removeAttribute('aria-busy'); sp.remove(); };
    try {
      const r = await fn();
      if (btn.isConnected) { sp.classList.add('done'); btn.classList.add('finishing'); btn._ldT = setTimeout(clear, 650); }
      else clear();
      return r;
    } catch (e) { clear(); throw e; }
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
    t.className = 'toast';
    t.innerHTML = '<span class="dot ' + (kind === 'error' ? 'red' : 'green') + '"></span><span>' + esc(msg) + '</span>';
    $('#toasts').append(t);
    setTimeout(() => { t.classList.add('out'); setTimeout(() => t.remove(), 220); }, kind === 'error' ? 4200 : 2400);
  }
  const fail = (e) => { if (e && e.status !== 401) toast(e.message || 'Something went wrong', 'error'); };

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
  function closeModal(v = false) {
    if ($('#modal').classList.contains('hidden')) return;
    $('#modal').classList.add('hidden'); $('#modalCard').innerHTML = '';
    if (modalResolve) { const r = modalResolve; modalResolve = null; r(v); }
    if (lastFocus && lastFocus.focus) lastFocus.focus();
  }
  function confirmDialog({ title, text, ok = 'Confirm', danger = false }) {
    return new Promise((resolve) => {
      openModal('<h2>' + esc(title) + '</h2><p>' + text + '</p><div class="modal-foot"><button class="btn" data-m="cancel">Cancel</button><button class="btn ' + (danger ? 'danger solid' : 'primary') + '" data-m="ok">' + esc(ok) + '</button></div>',
        (c) => { $('[data-m=cancel]', c).onclick = () => closeModal(false); $('[data-m=ok]', c).onclick = () => closeModal(true); setTimeout(() => $('[data-m=ok]', c).focus()); });
      modalResolve = resolve;
    });
  }
  // A modal with a form; submit(values, card) returns true to close or throws to show an error.
  function formDialog({ title, lead = '', fields, ok = 'Save', danger = false, submit, onOpen }) {
    openModal('<h2>' + esc(title) + '</h2>' + (lead ? '<p>' + lead + '</p>' : '') + '<form novalidate>' + fields +
      '<div class="form-error" data-err></div><div class="modal-foot"><button type="button" class="btn" data-m="cancel">Cancel</button><button type="submit" class="btn ' + (danger ? 'danger solid' : 'primary') + '" data-m="ok">' + esc(ok) + '</button></div></form>',
      (c) => {
        $('[data-m=cancel]', c).onclick = () => closeModal();
        $('form', c).onsubmit = async (ev) => {
          ev.preventDefault();
          const vals = Object.fromEntries(new FormData(ev.target));
          $$('input', c).forEach((i) => i.classList.remove('invalid'));
          setText($('[data-err]', c), '');
          try {
            const done = await busy($('[data-m=ok]', c), () => submit(vals, c));
            if (done !== false) closeModal(true);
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
    '<div class="field"><label for="f-' + name + '">' + esc(label) + '</label><input id="f-' + name + '" name="' + name + '" type="' + type + '" value="' + esc(value) + '" ' + attrs + '>' + (hint ? '<div class="hint">' + hint + '</div>' : '') + '</div>';

  async function copy(text) {
    try { await navigator.clipboard.writeText(text); toast('Copied to clipboard'); }
    catch { toast('Select the text and copy it manually', 'error'); }
  }

  // ---- sign-in ---------------------------------------------------------------
  let authMode = 'login', ticket = null;
  function showAuth(mode, note = '') {
    authMode = mode;
    $('#boot').classList.add('hidden'); $('#app').classList.add('hidden'); $('#auth').classList.remove('hidden');
    closeDrawer(true); closeModal();
    const F = $('#authFields');
    if (mode === 'setup') {
      setText($('#authTitle'), 'Set up admin access');
      $('#authLead').innerHTML = 'Paste the admin token from <span class="mono">keys/admin_token.txt</span> on the server to prove it is yours, then choose a password for this panel.';
      F.innerHTML = field('token', 'Admin token', { type: 'password', attrs: 'autocomplete="off" required autofocus' }) +
        field('password', 'New password', { type: 'password', hint: 'At least 12 characters. A passphrase works well.', attrs: 'autocomplete="new-password" required minlength="12"' }) +
        field('confirm', 'Confirm password', { type: 'password', attrs: 'autocomplete="new-password" required' });
      setText($('#authSubmit'), 'Create password and sign in');
    } else if (mode === 'totp') {
      setText($('#authTitle'), 'Two-factor code');
      setText($('#authLead'), 'Enter the 6-digit code from your authenticator app.');
      F.innerHTML = '<div class="field"><input class="code-input" name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" pattern="[0-9]*" placeholder="000000" required autofocus></div>';
      setText($('#authSubmit'), 'Verify');
    } else {
      setText($('#authTitle'), 'Sign in');
      setText($('#authLead'), note || 'Enter your admin password.');
      F.innerHTML = field('user', 'User (leave blank if you are the owner)', { attrs: 'autocomplete="username" spellcheck="false"' }) +
        field('password', 'Password', { type: 'password', attrs: 'autocomplete="current-password" required' });
      setText($('#authSubmit'), 'Sign in');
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
          if (v.password !== v.confirm) throw new Error('The passwords do not match.');
          r = await post('/admin/api/auth/setup', { token: v.token.trim(), password: v.password });
        } else if (authMode === 'totp') {
          r = await post('/admin/api/auth/totp', { ticket, code: v.code });
        } else {
          r = await post('/admin/api/auth/login', { user: v.user, password: v.password });
          if (r.step === 'totp') { ticket = r.ticket; showAuth('totp'); return; }
        }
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
    showAuth('login', expired ? 'Your session ended (sessions close after ' + S.idleMinutes + ' idle minutes or a server restart). Sign in again.' : '');
  }
  async function logout() {
    try { await post('/admin/api/auth/logout'); } catch { /* ignore */ }
    S.csrf = null; stopPolling(); showAuth('login', 'You are signed out.');
  }

  // ---- shell & routing --------------------------------------------------------
  const TITLES = { overview: 'Overview', keys: 'Keys', customers: 'Customers', sales: 'Sales', apps: 'Apps and plans', releases: 'Releases', activity: 'Activity', blocklist: 'Blocklist', logs: 'Logs', settings: 'Settings' };
  function enterApp() {
    $('#boot').classList.add('hidden'); $('#auth').classList.add('hidden'); $('#app').classList.remove('hidden');
    // The server refuses these for support anyway; hiding them just avoids dead ends.
    $$('[data-nav=settings], [data-nav=apps], [data-nav=customers], [data-nav=sales]').forEach((a) => a.classList.toggle('hidden', S.role !== 'owner'));
    route(); startPolling();
  }
  function parseHash() {
    const m = /^#\/(\w+)(?:\/(.+))?$/.exec(location.hash || '');
    const view = m && TITLES[m[1]] ? m[1] : 'overview';
    return { view, key: m && m[2] ? decodeURIComponent(m[2]) : null };
  }
  function route() {
    if (!S.csrf) return;
    const { view, key } = parseHash();
    if (view !== S.view) {
      S.view = view;
      $$('.view').forEach((v) => v.classList.toggle('hidden', v.id !== 'v-' + view));
      $$('[data-nav]').forEach((a) => a.classList.toggle('on', a.dataset.nav === view));
      setText($('#pageTitle'), TITLES[view]);
      document.title = TITLES[view] + ' · ' + document.title.split(' · ').pop();
      build(view);
      void load(view); // load() shows its own errors
    }
    if (key && key !== S.openKey) void openKey(key);
    if (!key && S.openKey) closeDrawer(true);
  }
  function go(hash) { if (location.hash !== hash) location.hash = hash; }

  // ---- polling ---------------------------------------------------------------
  let timer = null;
  function startPolling() { stopPolling(); void poll(); timer = setInterval(poll, 5000); }
  function stopPolling() { if (timer) clearInterval(timer); timer = null; }
  async function poll() {
    if (document.hidden || !S.csrf) return;
    S.tick++;
    try {
      const [ov, act] = await Promise.all([api('/admin/api/overview', { bg: true }), api('/admin/api/activity?since=' + S.lastId, { bg: true })]);
      applyOverview(ov);
      if (act.events.length) {
        S.feed = act.events.concat(S.feed).slice(0, 60);
        S.lastId = Math.max(S.lastId, ...act.events.map((e) => e.id));
      }
      if (S.view === 'overview') updateOverview();
      if (S.view === 'activity') updateActivity();
      if (S.view === 'keys' && S.tick % 2 === 0) await loadKeys(true);
      if (S.view === 'logs' && S.tick % 3 === 0) await loadLogs(true);
      const ev = EXT.views[S.view];
      if (ev && ev.poll) await ev.poll(S.tick);
      if (S.openKey && S.tick % 2 === 0) await refreshDrawer(true);
    } catch { /* offline state shown in sidebar */ }
  }
  function setOffline(on) {
    if (S.offline === on) return;
    S.offline = on;
    if (S.ov) applyOverview(S.ov);
  }
  function applyOverview(ov) {
    S.ov = ov; S.now = ov.now;
    $('#lockBanner').classList.toggle('hidden', !ov.lockdown);
    renderPro();
    const sys = $('#sysState');
    setHTML(sys, S.offline ? '<span class="dot amber"></span><span>Reconnecting</span>'
      : ov.lockdown ? '<span class="dot red"></span><span>Lockdown on</span>'
      : '<span class="dot green"></span><span>Serving licenses</span>');
    const n = $('#navOnline'); if (n) setText(n, ov.keys.online || '');
  }
  async function load(view) {
    routeBar(true);
    try {
      if (!S.ov) applyOverview(await api('/admin/api/overview', { bg: true }));
      if (view === 'overview') updateOverview();
      if (view === 'keys') await loadKeys();
      if (view === 'activity') updateActivity();
      if (EXT.views[view]) await EXT.views[view].load(false);
      if (view === 'apps') await loadApps();
      if (view === 'releases') await loadReleases();
      if (view === 'logs') await loadLogs();
      if (view === 'blocklist') await loadBlocklist();
      if (view === 'settings') await loadSettings();
    } catch (e) { fail(e); } finally { routeBar(false); }
  }

  // ---- views: build once -------------------------------------------------------
  function build(view) {
    if (S.built[view]) return;
    S.built[view] = true;
    const el = $('#v-' + view);
    if (view === 'overview') {
      // Overview dashboard. Everything here is fixed markup; numbers arrive later via setText/countTo.
      const kpi = (id, l, icon, dot = '') => '<div class="kpi"><div class="l">' + (dot ? '<span class="dot ' + dot + '"></span>' : '') + l + '</div><div class="v" id="' + id + '">–</div><div class="d" id="' + id + 'd">&nbsp;</div></div>';
      el.innerHTML =
        '<div class="dash">' +
          '<div class="kpis">' +
            '<div class="kpi ink"><div class="l">Successful checks this week</div><div class="v" id="stWeek">–</div><div class="d"><span id="stWeekDelta" class="delta flat">–</span><span id="stWeekd">vs the 7 days before</span></div>' +
              '</div>' +
            kpi('stTotal', 'Total keys', '<circle cx="5" cy="8" r="3"/><path d="M8 8h6M12 8v2.5"/>') +
            kpi('stActive', 'Active', '<path d="M2 8h3l2-4 2 8 2-4h3"/>') +
            kpi('stOnline', 'Online now', '', 'green') +
            kpi('stAttn', 'Expired or banned', '<path d="M8 2l6 11H2z"/><path d="M8 6.5v3M8 11.3v.1"/>') +
          '</div>' +
          '<div class="panel span-8"><div class="pane-head"><div><h2>License checks per day</h2><div class="sub">Successful checks, last 14 days</div></div><span class="spacer"></span>' +
            '<div class="legend2"><span><i class="prev"></i>Week before</span><span><i></i>This week</span></div></div>' +
            '<div class="barsx" id="bx"><div class="plot" id="bxPlot" role="img" aria-labelledby="bxDesc"><span class="lens" id="bxLens"></span></div><div class="xl" id="bxX"></div><div class="tip" id="bxTip"></div>' +
            '<p class="sr-only" id="bxDesc"></p><p class="empty-note hidden" id="bxEmpty">No successful checks in the last 14 days.</p></div></div>' +
          '<div class="panel span-4"><div class="pane-head"><div><h2>Check success</h2><div class="sub">Last 24 hours</div></div></div>' +
            '<div class="gauge"><div class="dial"><svg viewBox="0 0 220 124" id="gSvg" role="img" aria-labelledby="gDesc"><desc id="gDesc"></desc></svg>' +
            '<div class="read"><b id="gPct">–</b><span>of checks passed</span></div></div>' +
            '<div class="split"><span><i class="k-active"></i><b id="ok24">0</b> passed</span><span><i class="k-banned"></i><b id="fail24">0</b> failed</span></div>' +
            '<div class="split faint small"><span>Last hour: <b id="ok1h">0</b> passed, <b id="fail1h">0</b> failed</span></div></div></div>' +
          '<div class="panel span-12" id="usersPanel"><div class="users-head">' +
            '<div><div class="big" id="uTotal">–</div><div class="cap">Users <span class="faint">· machines that activated a key</span></div></div>' +
            '<div class="side"><div><b id="uNew">–</b><span>new in 30 days</span></div><div><b id="uToday">–</b><span>active today</span></div></div>' +
            '<div class="seg" id="uSeg"><button data-useries="total" class="on">Total users</button><button data-useries="active">Active each day</button></div>' +
          '</div><div class="uchart" id="uChart"><svg id="uSvg" role="img" aria-labelledby="uDesc"><desc id="uDesc"></desc></svg><div class="tip" id="uTip"></div><p class="empty-note hidden" id="uEmpty">No users yet. They show up here once someone activates a key.</p></div>' +
          '<table class="sr-only"><caption>Users per day, last 30 days</caption><thead><tr><th>Day</th><th>Total users</th><th>Active that day</th></tr></thead><tbody id="uTable"></tbody></table></div>' +
          '<div class="panel span-12"><div class="pane-head"><div><h2>Requests per day</h2><div class="sub">License checks, last 30 days</div></div><span class="spacer"></span>' +
            '<div class="legend2"><span><i class="ok"></i>Passed</span><span><i class="bad"></i>Failed</span></div></div>' +
            '<div class="uchart" id="rChart"><svg id="rSvg" role="img" aria-labelledby="rDesc"><desc id="rDesc"></desc></svg><div class="tip" id="rTip"></div><p class="empty-note hidden" id="rEmpty">No license checks yet.</p></div>' +
            '<table class="sr-only"><caption>License checks per day, last 30 days</caption><thead><tr><th>Day</th><th>Passed</th><th>Failed</th><th>Heartbeats</th></tr></thead><tbody id="rTable"></tbody></table></div>' +
          '<div class="panel flush span-12"><div class="panel-head"><h2>Keys failing most</h2><span class="sub">Last 30 days. Many IPs or machines on one key can mean it is shared.</span></div>' +
            '<div class="table-wrap"><table><thead><tr><th>Key</th><th class="num">Failed</th><th>Most common reason</th><th class="num">IPs</th><th class="num">Machines</th><th>Last failure</th></tr></thead><tbody id="failKeys"></tbody></table></div>' +
            '<div id="failKeysEmpty" class="empty hidden">No failed checks on any key in the last 30 days.</div></div>' +
          '<div class="panel span-7"><div class="pane-head"><div><h2>When your apps check in</h2><div class="sub">Successful checks over the last 4 weeks, in your time zone</div></div></div>' +
            '<div class="heat"><div class="grid" id="hGrid"></div><div class="foot"><span>Fewer</span><i></i><i class="l1"></i><i class="l2"></i><i class="l3"></i><i class="l4"></i><span>More</span><span class="read" id="hRead" aria-live="polite"></span></div></div></div>' +
          '<div class="panel span-5"><div class="pane-head"><div><h2>Keys by status</h2><div class="sub">Every key on this server</div></div><span class="spacer"></span><a class="btn ghost sm" href="#/keys">Open keys</a></div>' +
            '<div class="donut" id="dn"><div class="ring"><svg viewBox="0 0 160 160" aria-hidden="true"><circle class="track" cx="80" cy="80" r="62"/><g id="dnSegs"></g></svg><div class="mid"><b id="dnMid">–</b><span id="dnMidL">keys</span></div></div><ul id="dnList"></ul></div></div>' +
          '<div class="panel flush span-5"><div class="panel-head"><h2>Why checks failed</h2><span class="sub">Last 24 hours</span></div><div class="panel-body" id="failReasons"></div></div>' +
          '<div class="panel flush span-7"><div class="panel-head"><h2>Recent activity</h2><span class="spacer"></span><a class="btn ghost sm" href="#/logs">All logs</a></div><div class="panel-body" id="ovFeed"></div></div>' +
        '</div>';
      $('#uSeg').addEventListener('click', (e) => {
        const b = e.target.closest('button[data-useries]'); if (!b) return;
        S.useries = b.dataset.useries;
        $$('#uSeg button').forEach((x) => x.classList.toggle('on', x === b));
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
      el.innerHTML =
        '<div class="toolbar">' +
          '<div class="search"><svg viewBox="0 0 16 16"><circle cx="7" cy="7" r="4.5"/><path d="M10.5 10.5L14 14"/></svg><input id="keyQ" placeholder="Search keys, emails, notes" autocomplete="off" spellcheck="false"><kbd>/</kbd></div>' +
          '<div class="seg" id="statusSeg"></div>' +
          '<select id="prodSel" class="hidden"></select>' +
          '<span class="spacer"></span><span class="muted small" id="keyCount"></span><button class="btn sm" data-action="export" data-what="keys">Export CSV</button>' +
        '</div>' +
        '<div class="bulk hidden" id="bulkBar" role="region" aria-label="Selected keys"><b id="bulkN"></b><span class="spacer"></span>' +
          '<button class="btn sm" data-action="bulk" data-bulk="extend">Extend</button><button class="btn sm" data-action="bulk" data-bulk="reset">Reset machines</button>' +
          '<button class="btn sm" data-action="bulk" data-bulk="unban">Unban</button><button class="btn sm danger" data-action="bulk" data-bulk="ban">Ban</button>' +
          '<button class="btn sm danger" data-action="bulk" data-bulk="delete">Delete</button><button class="btn ghost sm" data-action="bulk-clear">Clear</button></div>' +
        '<div class="panel flush"><div class="table-wrap"><table><thead><tr id="keysHead"></tr></thead><tbody id="keysBody">' + skelRows(10) + '</tbody></table></div><div id="keysEmpty" class="empty hidden"></div></div>';
      $('#keyQ').addEventListener('input', (e) => { S.q = e.target.value; updateKeys(); });
      $('#prodSel').addEventListener('change', (e) => { S.product = e.target.value; updateKeys(); });
      const cols = [['<span class="sr-only">Online</span>', null], ['Key', 'key'], ['Status', 'status'], ['Product', 'product'], ['Plan', 'plan'], ['Machine', 'bound'], ['Checks', 'uses', 'num'], ['Last seen', 'last_seen'], ['Expires', 'expires']];
      $('#keysHead').innerHTML = '<th class="selcol"><input type="checkbox" id="selAll" aria-label="Select all shown keys"></th>' + cols.map(([l, k, c]) => '<th' + (k ? ' class="sort ' + (c || '') + '" data-sort="' + k + '" tabindex="0"' : ' width="20"') + '>' + l + (k ? ' <span class="arrow"></span>' : '') + '</th>').join('');
    }
    if (PRO_VIEWS[view]) {
      // These pages come with the Pro add-on. Without it, the page explains what it is.
      if (EXT.views[view]) EXT.views[view].build(el);
      else { el.innerHTML = proLock(view, ...PRO_VIEWS[view]); setLocked(view, true); renderPro(); }
    }
    if (view === 'apps') {
      el.innerHTML = '<div class="toolbar"><span class="muted">Each app has its own signing key. Plans are templates for the keys you sell: new keys copy the plan, so editing a plan never changes keys you already sold.</span><span class="spacer"></span><button class="btn primary" data-action="app-new">New app</button></div><div id="appList"></div>';
    }
    if (view === 'releases') {
      el.innerHTML = '<div class="panel"><div class="panel-head"><h2>Upload a release</h2><span class="sub" id="relMax"></span></div><div class="panel-body"><form id="relForm" class="grid-form" novalidate>' +
        '<div class="field"><label for="r-product">App</label><select id="r-product" name="product"></select></div>' +
        field('version', 'Version', { attrs: 'required spellcheck="false" autocomplete="off" placeholder="1.2.0"', hint: 'Like 1.2.3 or 1.2.3-beta.1.' }) +
        field('branch', 'Branch', { value: 'stable', attrs: 'spellcheck="false" autocomplete="off"', hint: 'Clients ask for one branch, stable by default.' }) +
        field('feature', 'Feature needed (optional)', { attrs: 'spellcheck="false" autocomplete="off"', hint: 'Only keys with this feature flag can download it.' }) +
        field('notes', 'Release notes (optional)', { attrs: 'autocomplete="off"' }) +
        '<div class="field"><label for="r-file">File</label><input id="r-file" type="file" required></div>' +
        '<div class="form-error" data-err></div><div><button class="btn primary" type="submit">Upload as draft</button></div></form></div></div><div id="relList"></div>';
      $('#relForm').addEventListener('submit', uploadRelease);
    }
    if (view === 'activity') {
      el.innerHTML =
        '<div class="panel flush"><div class="panel-head"><h2>Online now</h2><span class="sub">Seen in the last 5 minutes</span></div><div class="table-wrap"><table><thead><tr><th>Key</th><th>Last seen</th><th class="num">Check-ins</th></tr></thead><tbody id="onlineBody">' + skelRows(3, 3) + '</tbody></table></div><div id="onlineEmpty" class="empty hidden">Nobody is online right now.</div></div>' +
        '<div class="panel flush"><div class="panel-head"><h2>Live feed</h2><span class="sub">Updates every 5 seconds</span></div><div class="panel-body" id="actFeed"></div></div>' +
        '<p class="muted small">A key marked as used on more than one machine may be shared. Open it to see every machine and IP.</p>';
    }
    if (view === 'blocklist') {
      el.innerHTML = '<div class="toolbar"><span class="muted">Blocked machines and IP addresses are refused on every key and app. You can also block from a key\'s page.</span><span class="spacer"></span><button class="btn primary" data-action="block-new">Block something</button></div>' +
        '<div class="panel flush"><div class="table-wrap"><table><thead><tr><th>Kind</th><th>Value</th><th>Note</th><th class="num">Blocked requests</th><th>Added</th><th></th></tr></thead><tbody id="blockBody"></tbody></table></div><div id="blockEmpty" class="empty hidden">Nothing is blocked.</div></div>';
    }
    if (view === 'logs') {
      el.innerHTML =
        '<div class="toolbar"><div class="seg" id="logSeg">' +
          [['all', 'All'], ['license', 'License checks'], ['fail', 'Failures'], ['admin', 'Admin actions']].map(([k, l]) => '<button data-logf="' + k + '"' + (k === 'all' ? ' class="on"' : '') + '>' + l + '</button>').join('') +
        '</div><div class="search"><svg viewBox="0 0 16 16"><circle cx="7" cy="7" r="4.5"/><path d="M10.5 10.5L14 14"/></svg><input id="logQ" placeholder="Filter by key, IP or detail" autocomplete="off" spellcheck="false"></div><span class="spacer"></span><span class="muted small" id="logCount"></span></div>' +
        '<div class="panel flush"><div class="table-wrap"><table><thead><tr><th>Time</th><th>Event</th><th>Key</th><th>Detail</th><th>IP</th></tr></thead><tbody id="logsBody">' + skelRows(5) + '</tbody></table></div><div id="logsEmpty" class="empty hidden">No matching events.</div></div>';
      $('#logQ').addEventListener('input', (e) => { S.logQ = e.target.value; updateLogs(); });
    }
    if (view === 'settings') {
      // Settings: a section index on wide screens, then one card per area. Every string here
      // is fixed text; the values filled in later go through setText/esc.
      const head = (title, sub, tag) => '<div class="panel-head set-head"><div><h2>' + title + (tag ? ' <span class="pro-tag">Pro</span>' : '') + '</h2><p class="sub">' + sub + '</p></div></div>';
      const row = (t, s, ctl, sid) => '<div class="setting"><div class="set-txt"><div class="t">' + t + '</div><div class="s"' + (sid ? ' id="' + sid + '"' : '') + '>' + s + '</div></div>' + ctl + '</div>';
      const PALS = [['mono', 'Black and white'], ['ocean', 'Ocean'], ['sage', 'Sage'], ['stamp', 'Stamp red']];
      const CHECK = '<svg class="ck" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 8.5l2.5 2.5L12 5.5"/></svg>';
      const SECTIONS = [['appearance', 'Appearance'], ['security', 'Security'], ['server', 'Server'], ['pro', 'Keystamp Pro'], ['limits', 'Limits'], ['alerts', 'Alerts'], ['webhooks', 'Webhooks'], ['backups', 'Backups']];
      el.innerHTML = '<div class="settings set-layout">' +
        '<nav class="set-index" aria-label="Settings sections">' + SECTIONS.map(([id, l]) => '<button type="button" data-action="set-jump" data-to="set-' + id + '">' + l + '</button>').join('') + '</nav>' +
        '<div class="set-cards">' +
        '<section class="panel set-card" id="set-appearance" aria-labelledby="set-appearance-h">' + head('<span id="set-appearance-h">Appearance</span>', 'Applies straight away, in this browser only.') +
          row('Theme', 'Dark is easier on the eyes in the evening.',
            '<div class="seg look-seg" role="group" aria-label="Theme">' +
              '<button type="button" data-action="theme-set" data-theme="light" aria-pressed="false"><svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="3"/><path d="M8 1v1.5M8 13.5V15M1 8h1.5M13.5 8H15M3 3l1 1M12 12l1 1M3 13l1-1M12 4l1-1"/></svg>Light</button>' +
              '<button type="button" data-action="theme-set" data-theme="dark" aria-pressed="false"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M13 9.5A5.5 5.5 0 0 1 6.5 3a5.5 5.5 0 1 0 6.5 6.5z"/></svg>Dark</button>' +
            '</div>') +
          '<div class="setting stack"><div class="set-txt"><div class="t" id="palLabel">Colour</div><div class="s">Black and white by default. Green, amber and red keep their meaning in every palette.</div></div>' +
            '<div class="swatches" role="group" aria-labelledby="palLabel">' + PALS.map(([id, l]) => '<button type="button" class="swatch" data-action="palette" data-palette="' + id + '" aria-pressed="false"><i class="sw-' + id + '"><b></b><b></b><b></b></i><span>' + l + '</span>' + CHECK + '</button>').join('') + '</div></div>' +
        '</section>' +
        '<section class="panel set-card" id="set-security">' + head('Security', 'How you sign in to this panel.') +
          row('Password', 'Used to sign in to this panel.', '<button class="btn" data-action="change-password">Change</button>', 'pwInfo') +
          row('Two-factor authentication', '&nbsp;', '<span id="totpBtn"></span>', 'totpInfo') +
          row('Sessions', '&nbsp;', '<button class="btn" data-action="signout-others">Sign out other sessions</button>', 'sessInfo') +
        '</section>' +
        '<section class="panel set-card" id="set-server">' + head('Server', 'The license server itself.') +
          row('Lockdown', '&nbsp;', '<button class="switch" id="lockSwitch" data-action="lockdown-toggle" aria-label="Lockdown"></button>', 'lockInfo') +
          row('Admin token', 'Used by the HTTP admin API and for first-time setup of this panel. Rotating it breaks scripts that use the old one.', '<button class="btn danger" data-action="rotate-token">Rotate</button>') +
          '<div class="panel-body"><dl class="kv set-tiles" id="serverKv"></dl></div>' +
        '</section>' +
        '<section class="panel set-card set-pro" id="set-pro">' + head('Keystamp Pro', 'Your license and the Pro add-on.', true) +
          '<div class="panel-body"><p id="proState" class="pro-state">&nbsp;</p>' +
          '<form id="proForm" class="hidden" novalidate><div class="field"><label for="f-license">Pro license</label><textarea id="f-license" name="license" rows="3" spellcheck="false" autocomplete="off" placeholder="KSPRO1.…"></textarea></div>' +
          '<div class="form-error" data-err></div><div class="row"><button class="btn primary" type="submit">Activate Pro</button><a class="btn ghost pro-link hidden" target="_blank" rel="noopener">See Pro</a></div></form>' +
          '<button class="btn danger hidden" id="proRemove" data-action="pro-remove">Remove license</button></div></section>' +
        '<section class="panel set-card" id="set-limits">' + head('Limits', 'Abuse limits and how long visitor addresses are kept.') + '<div class="panel-body"><form id="limitsForm" class="grid-form" novalidate>' +
          field('trialsPerIpPerDay', 'Free trials per network per day', { type: 'number', attrs: 'min="0" max="1000"', hint: 'How many new trials one internet address can start per app in 24 hours. 0 means no limit.' }) +
          field('ipRetentionDays', 'Keep IP addresses for (days)', { type: 'number', attrs: 'min="0" max="3650"', hint: 'Older IPs are erased from the logs; the events stay. 0 keeps them forever.' }) +
          field('deleteExpiredAfterDays', 'Delete expired keys after (days)', { type: 'number', attrs: 'min="0" max="3650"', hint: 'Keys that expired this long ago are removed automatically. 0 keeps them forever.' }) +
          '<div class="form-error" data-err></div><div><button class="btn primary" type="submit">Save limits</button></div></form></div></section>' +
        '<div id="proSettings"></div>' +
        '<section class="panel set-card" id="set-webhooks">' + head('Webhooks', 'Send an HTTPS request to your own system when something happens.') +
          row('Endpoints', 'Each request is signed with the endpoint\'s secret (Keystamp-Signature header).', '<button class="btn" data-action="wh-add">Add endpoint</button>') +
          '<div class="table-wrap"><table><thead><tr><th>URL</th><th>Events</th><th></th></tr></thead><tbody id="whBody"></tbody></table></div>' +
          '<div class="panel-body"><h3 class="small">Recent deliveries</h3><div class="table-wrap"><table><thead><tr><th>Time</th><th>Event</th><th>Status</th><th>Tries</th></tr></thead><tbody id="whLog"></tbody></table></div></div></section>' +
        '<div id="teamSettings"></div>' +
        '<section class="panel set-card" id="set-backups">' + head('Backups', 'A copy of the database, for safekeeping.') +
          row('Download a backup', '&nbsp;', '<button class="btn" data-action="backup">Download backup</button>', 'backupInfo') +
          '<div class="panel-body muted small set-note">The backup is a copy of the database: every key, customer email, payment and log. It does not include your signing keys (the <span class="mono">keys/</span> folder), so keep those in your encrypted disk image. Store backups somewhere private.</div></section>' +
        '<p class="muted small set-foot">Apps and plans moved to their own page: <a href="#/apps" class="link">Apps and plans</a>.</p>' +
      '</div></div>';
      $('#proSettings').innerHTML = EXT.settings.length ? EXT.settings.map((f) => f()).join('')
        : '<section class="panel set-card" id="set-alerts">' + head('Alerts', 'Chargebacks, refunds, shared keys and failed-check spikes.', true) + '<div class="panel-body"><p class="muted">Get a Discord or phone alert for chargebacks, refunds, shared keys and spikes in failed checks. Alerts come with Keystamp Pro.</p><a class="btn pro-link hidden" target="_blank" rel="noopener">See Pro</a></div></section>';
      // a Pro add-on panel has its own markup; give the index something to scroll to
      const firstExt = $('#proSettings > .panel'); if (firstExt && !firstExt.id) firstExt.id = 'set-alerts';
      setLook({});
      renderPro();
      renderTeam().catch(fail);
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
    if (prev == null || (prev === 0 && wk === 0)) { dl.className = 'delta flat'; setHTML(dl, 'new'); }
    else if (prev === 0) { dl.className = 'delta'; setHTML(dl, UP + 'new'); }
    else {
      const ch = (wk - prev) / prev, pc = Math.round(Math.abs(ch) * 100);
      dl.className = 'delta' + (pc === 0 ? ' flat' : ch < 0 ? ' down' : '');
      setHTML(dl, (pc === 0 ? '' : UP) + pc + '%');
    }
    countTo($('#stTotal'), k.total, fmtInt); setText($('#stTotald'), num(k.bound) + ' bound to a machine');
    countTo($('#stActive'), k.active, fmtInt); setText($('#stActived'), k.unused ? '+ ' + num(k.unused) + ' not used yet' : k.total ? Math.round(k.active / k.total * 100) + '% of all keys' : ' ');
    countTo($('#stOnline'), k.online, fmtInt); setText($('#stOnlined'), 'seen in the last 5 minutes');
    countTo($('#stAttn'), k.expired + k.banned, fmtInt); setText($('#stAttnd'), num(k.expired) + ' expired · ' + num(k.banned) + ' banned');
    drawBars(); drawGauge(); drawHeat(); drawDonut();
    setText($('#ok1h'), num(a.ok1h)); setText($('#fail1h'), num(a.fail1h)); setText($('#ok24'), num(a.ok24)); setText($('#fail24'), num(a.fail24));
    const fr = ov.failReasons, fmx = Math.max(1, ...fr.map((r) => r.c));
    setHTML($('#failReasons'), fr.length
      ? fr.map((r) => '<div class="list-row"><span title="' + esc(r.reason || '') + '">' + esc(reasonText(r.reason) || 'Unknown') + '</span><span class="spacer"></span><span class="meter"><i data-w="' + Math.round(r.c / fmx * 100) + '"></i></span><span class="num">' + num(r.c) + '</span></div>').join('')
      : '<div class="empty">No failed checks in the last 24 hours.</div>');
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
  }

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
      setHTML($('#bxX'), v.map((_, i) => '<span' + (i === n - 1 ? ' class="on"' : '') + '>' + esc(i === n - 1 ? 'Today' : new Date((today - n + 1 + i) * 86_400_000).toLocaleDateString(undefined, { weekday: 'narrow', timeZone: 'UTC' })) + '</span>').join(''));
    }
    $$('.gridl', plot).forEach((g, k) => { g.style.bottom = (k / 3 * 100) + '%'; setText(g.firstChild, num(Math.round(max * k / 3))); });
    $$('.col .b', plot).forEach((b, i) => { b.style.height = (v[i] / max * 100) + '%'; });
    setText($('#bxDesc'), 'Successful license checks per day, last ' + n + ' days, oldest first: ' + v.join(', ') + '.');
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
    if (wkAgo != null && wkAgo > 0) { const ch = Math.round((v - wkAgo) / wkAgo * 100); cmp = '<br><span class="faint">' + (ch >= 0 ? '+' : '') + ch + '% vs a week before</span>'; }
    tip.innerHTML = esc(i === B.n - 1 ? 'Today' : dayLabel(day, true)) + '<br><b>' + num(v) + '</b> successful checks' + cmp;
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
    else countTo(pctEl, rate * 100, (x) => (Math.round(x * 10) / 10).toLocaleString() + '%');
    setText($('#gDesc'), rate == null ? 'No license checks in the last 24 hours.' : Math.round(rate * 1000) / 10 + ' percent of license checks passed in the last 24 hours.');
  }

  // ---- heatmap: checks by weekday and time of day, shifted from UTC into this browser's zone ----
  const DAYPARTS = [['Night', '12–8 AM', 0, 8], ['Morning', '8 AM–12 PM', 8, 12], ['Afternoon', '12–4 PM', 12, 16], ['Evening', '4 PM–12 AM', 16, 24]];
  const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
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
    S.hPeak = peak ? 'Busiest: <b>' + WEEKDAYS[peak.d] + ' ' + DAYPARTS[peak.r][0].toLowerCase() + '</b>, ' + num(peak.v) + ' checks' : 'No checks in the last 4 weeks';
    let html = '<span></span>' + WEEKDAYS.map((w) => '<span class="dh">' + w + '</span>').join('');
    cells.forEach((row, r) => {
      html += '<span title="' + DAYPARTS[r][1] + '">' + DAYPARTS[r][0] + '</span>';
      row.forEach((v, d) => {
        const read = '<b>' + WEEKDAYS[d] + ', ' + DAYPARTS[r][1] + '</b>: ' + num(v) + ' checks';
        html += '<button type="button" class="cell l' + level(v) + '" data-read="' + esc(read) + '" aria-label="' + WEEKDAYS[d] + ' ' + DAYPARTS[r][1] + ': ' + v + ' checks"></button>';
      });
    });
    if (g._h !== html) { setHTML(g, html); setHTML($('#hRead'), S.hPeak); }
  }

  // ---- donut: keys by status ----
  function drawDonut() {
    const k = S.ov && S.ov.keys, segs = $('#dnSegs'); if (!k || !segs) return;
    const parts = [['active', 'Active', k.active], ['new', 'Not used yet', k.unused], ['expired', 'Expired', k.expired], ['banned', 'Banned', k.banned]];
    const sum = parts.reduce((s, p) => s + p[2], 0);
    if (!segs.children.length) {
      segs.innerHTML = parts.map(([id]) => '<circle class="seg k-' + id + '" data-k="' + id + '" cx="80" cy="80" r="62" pathLength="100"/>').join('');
      setHTML($('#dnList'), parts.map(([id, l]) => '<li data-k="' + id + '"><i class="k-' + id + '"></i>' + l + '<b data-n></b><span class="p" data-p></span></li>').join(''));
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
  const dayLabel = (ts, long) => new Date(ts * 1000).toLocaleDateString(undefined, long ? { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' } : { month: 'short', day: 'numeric', timeZone: 'UTC' });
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
    [0, 7, 14, 21, u.length - 1].forEach((i) => { g += '<text x="' + x(i) + '" y="' + (H - 6) + '" text-anchor="' + (i === 0 ? 'start' : i === u.length - 1 ? 'end' : 'middle') + '">' + (i === u.length - 1 ? 'Today' : esc(dayLabel(u[i].day))) + '</text>'; });
    g += '</g>';
    const pts = vals.map((v, i) => x(i).toFixed(1) + ',' + y(v).toFixed(1));
    const area = 'M' + x(0) + ',' + y(0) + ' L' + pts.join(' L') + ' L' + x(u.length - 1) + ',' + y(0) + ' Z';
    const lastI = u.length - 1;
    svg.innerHTML = '<desc id="uDesc">' + (key === 'total' ? 'Total users' : 'Active users per day') + ' over the last 30 days, from ' + vals[0] + ' to ' + vals[lastI] + '.</desc>' + g +
      '<path class="area" d="' + area + '"/><polyline class="line" points="' + pts.join(' ') + '"/>' +
      '<circle class="dotm" r="4" cx="' + x(lastI) + '" cy="' + y(vals[lastI]) + '"/>' +
      '<line class="cross hidden" id="uCross" y1="' + T + '" y2="' + (H - B) + '"/><circle class="dotm hidden" id="uDot" r="4"/>' +
      '<rect class="hit" x="' + L + '" y="0" width="' + (W - L - R) + '" height="' + H + '"/>';
    S.uGeom = { x, y, L, R, W, n: u.length, key };
    $('#uEmpty').classList.toggle('hidden', vals.some(Boolean));
  }
  function hoverUsers(e) {
    const tip = $('#uTip'), cross = $('#uCross'), dot = $('#uDot'), G = S.uGeom, u = S.ov && S.ov.users30d;
    if (!e || !G || !u) { tip.classList.remove('on'); if (cross) cross.classList.add('hidden'); if (dot) dot.classList.add('hidden'); return; }
    const r = $('#uSvg').getBoundingClientRect();
    const px = (e.clientX - r.left) * (G.W / r.width);
    const i = Math.max(0, Math.min(G.n - 1, Math.round((px - G.L) / (G.W - G.L - G.R) * (G.n - 1))));
    const d = u[i], cx = G.x(i), v = d[G.key];
    cross.setAttribute('x1', cx); cross.setAttribute('x2', cx); cross.classList.remove('hidden');
    dot.setAttribute('cx', cx); dot.setAttribute('cy', G.y(v)); dot.classList.remove('hidden');
    tip.innerHTML = esc(i === G.n - 1 ? 'Today' : dayLabel(d.day, true)) + '<br><b>' + num(d.total) + '</b> total · <b>' + num(d.active) + '</b> active';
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
    [0, 14, n - 1].forEach((i) => { ax += '<text x="' + (L + (i + 0.5) * slot) + '" y="' + (H - 6) + '" text-anchor="' + (i === 0 ? 'start' : i === n - 1 ? 'end' : 'middle') + '">' + (i === n - 1 ? 'Today' : esc(dayLabel(r[i].day))) + '</text>'; });
    let bars = '';
    r.forEach((d, i) => {
      const x = L + i * slot + (slot - bw) / 2;
      if (d.ok) bars += '<rect class="bar-ok" x="' + x + '" y="' + y(d.ok) + '" width="' + bw + '" height="' + (y(0) - y(d.ok)) + '"/>';
      if (d.fail) bars += '<rect class="bar-fail" x="' + x + '" y="' + y(d.ok + d.fail) + '" width="' + bw + '" height="' + (y(d.ok) - y(d.ok + d.fail)) + '"/>';
    });
    const tot = r.reduce((a, d) => [a[0] + d.ok, a[1] + d.fail], [0, 0]);
    svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
    svg.innerHTML = '<desc id="rDesc">License checks per day over the last ' + n + ' days: ' + num(tot[0]) + ' passed and ' + num(tot[1]) + ' failed in total. The table below lists every day.</desc>' +
      g + '</g>' + ax + '</g>' + bars + '<rect class="hit" x="' + L + '" y="0" width="' + (W - L - R) + '" height="' + H + '"/>';
    S.rGeom = { W, L, slot, n, y };
    setHTML($('#rTable'), r.map((d) => '<tr><td>' + esc(dayLabel(d.day, true)) + '</td><td>' + d.ok + '</td><td>' + d.fail + '</td><td>' + d.heartbeat + '</td></tr>').join(''));
    $('#rEmpty').classList.toggle('hidden', tot[0] + tot[1] > 0);
  }
  function hoverRequests(e) {
    const tip = $('#rTip'), G = S.rGeom, r = S.ov && S.ov.requests30d;
    if (!e || !G || !r) { tip.classList.remove('on'); return; }
    const box = $('#rSvg').getBoundingClientRect(), k = box.width / G.W;
    const i = Math.max(0, Math.min(G.n - 1, Math.floor(((e.clientX - box.left) / k - G.L) / G.slot))), d = r[i];
    tip.innerHTML = esc(i === G.n - 1 ? 'Today' : dayLabel(d.day, true)) + '<br><b>' + num(d.ok) + '</b> passed · <b>' + num(d.fail) + '</b> failed<br><span class="faint">' + num(d.heartbeat) + ' heartbeats</span>';
    tip.style.left = Math.max(70, Math.min(box.width - 30, 20 + (G.L + (i + 0.5) * G.slot) * k)) + 'px';
    tip.classList.add('on');
  }
  function drawFailKeys() {
    const f = S.ov && S.ov.failingKeys; if (!f) return;
    setHTML($('#failKeys'), f.map((k) => '<tr><td class="mono"><a href="#/keys/' + encodeURIComponent(k.key) + '">' + esc(k.key) + '</a></td><td class="num">' + num(k.fails) + '</td>' +
      '<td>' + esc(reasonText(k.reason) || 'Unknown') + '</td><td class="num' + (k.ips > 2 ? ' warn' : '') + '">' + num(k.ips) + '</td><td class="num' + (k.machines > 1 ? ' warn' : '') + '">' + num(k.machines) + '</td>' +
      '<td class="muted" title="' + esc(fmtFull(k.last)) + '">' + ago(k.last) + '</td></tr>').join(''));
    $('#failKeysEmpty').classList.toggle('hidden', f.length > 0);
  }
  function feedRow(e, now) {
    return '<span class="t" title="' + esc(fmtFull(e.ts)) + '">' + short(e.ts, now) + ' ago</span><span class="e">' + evName(e.event) + '</span>' +
      '<span class="x">' + (e.key ? '<a class="mono" href="#/keys/' + encodeURIComponent(e.key) + '">' + esc(e.key) + '</a>' : '') + esc(detailText(e)) + '</span>';
  }
  function renderFeed(box, n) {
    const items = S.feed.slice(0, n);
    if (!items.length) { setHTML(box, '<div class="empty">No activity yet. Events show up here as they happen.</div>'); box._seeded = false; return; }
    if (box._h) { box.innerHTML = ''; box._h = null; }
    reconcile(box, items, { id: (e) => e.id, html: (e) => feedRow(e, S.now), init: (el) => { el.className = 'ev'; }, flashNew: true });
  }

  // ---- keys ----------------------------------------------------------------------
  async function loadKeys(bg = false) {
    const r = await api('/admin/api/keys', { bg });
    S.keys = r.keys; S.now = r.now; S.keysLoaded = true;
    updateKeys();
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
    return '<td class="selcol"><input type="checkbox" class="rowsel" data-sel="' + esc(k.key) + '" aria-label="Select ' + esc(k.key) + '"' + (S.sel.has(k.key) ? ' checked' : '') + '></td>' +
      '<td>' + (k.online ? '<span class="dot green" title="Online now"></span>' : '') + '</td>' +
      '<td class="mono">' + esc(k.key) + (k.note ? '<span class="note-ico" role="img" title="' + esc(k.note) + '" aria-label="Note: ' + esc(k.note) + '"><svg viewBox="0 0 16 16"><path d="M3 2.5h7l3 3v8H3z"/><path d="M5.5 7.5h5M5.5 10h3.5"/></svg></span>' : '') + '</td>' +
      '<td>' + statusHtml(k.status) + '</td>' +
      '<td>' + esc(k.product || '') + '</td>' +
      '<td>' + esc(k.plan || '') + '</td>' +
      '<td class="' + (k.bound ? '' : 'faint') + '">' + (k.bound ? 'Bound' : 'Unbound') + '</td>' +
      '<td class="num">' + num(k.uses) + '</td>' +
      '<td class="muted" title="' + esc(fmtFull(k.last_seen)) + '">' + ago(k.last_seen) + '</td>' +
      '<td class="' + ex.cls + '">' + esc(ex.text) + '</td>';
  }
  function updateKeys() {
    if (!S.built.keys || !S.keysLoaded) return;
    const { ks, counts } = filteredKeys();
    setHTML($('#statusSeg'), [['all', 'All'], ['active', 'Active'], ['new', 'Not used yet'], ['expired', 'Expired'], ['banned', 'Banned']]
      .map(([k, l]) => '<button data-status="' + k + '" class="' + (S.status === k ? 'on' : '') + '">' + l + '<span class="n">' + (counts[k] || 0) + '</span></button>').join(''));
    const prods = [...new Set(S.keys.map((k) => k.product).filter(Boolean))].sort((a, b) => a.localeCompare(b));
    const sel = $('#prodSel');
    sel.classList.toggle('hidden', prods.length < 2);
    setHTML(sel, '<option value="">All products</option>' + prods.map((p) => '<option value="' + esc(p) + '"' + (p === S.product ? ' selected' : '') + '>' + esc(p) + '</option>').join(''));
    $$('#keysHead th[data-sort]').forEach((th) => setText($('.arrow', th), th.dataset.sort === S.sort ? (S.dir > 0 ? '↑' : '↓') : ''));
    reconcile($('#keysBody'), ks, {
      id: (k) => k.key, html: keyRowHtml, tag: 'tr', flashNew: true,
      init: (tr, k) => { tr.className = 'click'; tr.tabIndex = 0; tr.dataset.key = k.key; },
      cls: (k) => ({ sel: k.key === S.openKey }),
    });
    const empty = $('#keysEmpty');
    empty.classList.toggle('hidden', ks.length > 0);
    if (!ks.length) setHTML(empty, S.keys.length ? '<b>No keys match</b><span>Try another status or clear the search.</span>' : '<b>No keys yet</b><span>Keys you create show up here.</span><button class="btn primary sm" data-action="mint">Create your first key</button>');
    setText($('#keyCount'), ks.length === S.keys.length ? plural(ks.length, 'key') : ks.length + ' of ' + S.keys.length);
    S.shown = ks.map((k) => k.key);
    updateBulk();
  }
  function updateBulk() {
    const have = new Set(S.keys.map((k) => k.key));
    for (const k of S.sel) if (!have.has(k)) S.sel.delete(k);
    const n = S.sel.size, bar = $('#bulkBar');
    if (!bar) return;
    bar.classList.toggle('hidden', !n);
    setText($('#bulkN'), plural(n, 'key') + ' selected');
    const all = $('#selAll'), shown = S.shown || [];
    if (all) { const c = shown.filter((k) => S.sel.has(k)).length; all.checked = !!shown.length && c === shown.length; all.indeterminate = c > 0 && c < shown.length; }
  }
  async function bulkAction(btn, action) {
    const keys = [...S.sel];
    let days;
    if (action === 'extend') {
      const ok = await new Promise((resolve) => formDialog({ title: 'Extend ' + plural(keys.length, 'key'), lead: 'Adds days to each key\'s expiry. Use a negative number to shorten.',
        fields: field('days', 'Days', { type: 'number', value: '30', attrs: 'required autofocus' }), ok: 'Extend',
        submit: async (v) => { days = Number(v.days); if (!Number.isFinite(days) || !days) throw new ApiError('Enter a number of days other than 0.', 400, { field: 'days' }); resolve(true); } }));
      if (!ok) return;
    } else {
      const words = { ban: ['Ban', 'They stop working at their next check.'], unban: ['Unban', 'They work again at their next check.'], reset: ['Reset machines on', 'Each key can be activated on new machines.'], delete: ['Delete', 'This removes them for good and cannot be undone.'] }[action];
      if (!(await confirmDialog({ title: words[0] + ' ' + plural(keys.length, 'key') + '?', text: words[1], ok: words[0], danger: action === 'ban' || action === 'delete' }))) return;
    }
    try {
      const r = await busy(btn, () => post('/admin/api/bulk', { action, keys, days }));
      toast(r.ok + ' done' + (r.failed.length ? ', ' + r.failed.length + ' skipped' : ''));
      if (action === 'delete') S.sel.clear();
      await loadKeys();
    } catch (e) { fail(e); }
  }
  function patchKey(row) {
    if (!row) return;
    const i = S.keys.findIndex((k) => k.key === row.key);
    if (i >= 0) S.keys[i] = row; else S.keys.unshift(row);
    updateKeys(); flashRow(row.key);
  }

  // ---- key drawer ------------------------------------------------------------------
  async function openKey(key) {
    S.openKey = key;
    const d = $('#drawer');
    if (!d.classList.contains('open')) drawerReturnFocus = document.activeElement;
    d.innerHTML = '<div class="drawer-head"><div class="dh-title"><span class="dh-label">License key</span><span class="mono" id="drawerTitle">' + esc(key) + '</span><span class="dh-meta" id="dHeadMeta"></span></div>' +
      '<button class="btn ghost icon" data-action="close-drawer" aria-label="Close"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg></button></div><div class="drawer-body">' + loadingLine('Loading key') + '</div>';
    d.classList.add('open'); d.setAttribute('aria-hidden', 'false'); d.inert = false; $('#scrim').classList.add('on');
    $('[data-action=close-drawer]', d).focus(); // move keyboard focus into the drawer
    $$('#keysBody tr').forEach((tr) => tr.classList.toggle('sel', tr.dataset.key === key));
    try { await refreshDrawer(false, true); } catch (e) { if (e.status === 404) { toast('That key no longer exists', 'error'); closeDrawer(); } else fail(e); }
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
    const s = await api('/admin/api/key?key=' + encodeURIComponent(key), { bg });
    if (S.openKey !== key) return;
    S.drawerData = s;
    const now = s.now || S.now;
    const st = s.banned ? 'banned' : s.expires != null && s.expires < now ? 'expired' : s.uses === 0 ? 'new' : 'active';
    const body = $('#drawer .drawer-body');
    if (fresh || !$('#dKv', body)) {
      body.innerHTML =
        '<div class="mini-stats" id="dStats"></div>' +
        '<h3>Details</h3><dl class="kv" id="dKv"></dl>' +
        '<h3>Actions</h3><div class="actions" id="dActions"></div>' +
        '<div id="dMachines"></div>' +
        '<h3>Edit</h3>' +
        '<div class="field"><label for="dPlan">Plan</label><div class="inline-edit"><input id="dPlan" data-edit="plan"><button class="btn" data-action="save-field" data-field="plan">Save</button></div></div>' +
        '<div class="field"><label for="dFeatures">Features</label><div class="inline-edit"><input id="dFeatures" data-edit="features" placeholder="Comma separated, e.g. pro, export"><button class="btn" data-action="save-field" data-field="features">Save</button></div></div>' +
        '<div class="field"><label for="dNote">Note</label><div class="inline-edit"><input id="dNote" data-edit="note" placeholder="Visible only to you"><button class="btn" data-action="save-field" data-field="note">Save</button></div></div>' +
        '<h3>History</h3><div id="dEvents"></div>';
      $('#dPlan').value = s.plan || ''; $('#dFeatures').value = s.features.join(', '); $('#dNote').value = s.note || '';
    }
    setHTML($('#dHeadMeta'), statusHtml(st) + (s.product ? '<span>' + esc(s.product) + '</span>' : '') + (s.plan ? '<span>' + esc(s.plan) + '</span>' : ''));
    setHTML($('#dStats'), '<div><b>' + num(s.okCount) + '</b><span>Passed checks</span></div><div><b>' + num(s.failCount) + '</b><span>Failed checks</span></div><div><b>' + num(s.hbCount) + '</b><span>Heartbeats</span></div>');
    const ex = expiry(s.expires, now, s.pending_days);
    const shared = s.distinctHwids.length > 1 ? ' <span class="warn">Used on ' + s.distinctHwids.length + ' machines</span>' : '';
    const kv = [
      ['Status', statusHtml(st)],
      ['Product', esc(s.product || '')],
      ['Plan', esc(s.plan) + planMeta(s)],
      ['Features', s.features.length ? s.features.map((f) => '<span class="tag">' + esc(f) + '</span>').join(' ') : '<span class="faint">None</span>'],
      ['IP limit', (s.max_ips ? s.distinctIps.length + ' of ' + s.max_ips + ' used' : 'No limit') + (s.ip_timeout_days ? ', free after ' + plural(s.ip_timeout_days, 'idle day') : '')],
      ['Seats', (s.max_machines === 0 ? 'Unlimited' : s.machines.length + ' of ' + s.max_machines) + (s.max_concurrent ? ', ' + s.max_concurrent + ' at once' : '')],
      ['Customer', s.email ? esc(s.email) : '<span class="faint">None</span>'],
      ['Expires', esc(ex.text) + (s.expires != null ? ' <span class="faint">' + esc(fmtFull(s.expires)) + '</span>' : '')],
      ['Machine timeout', s.machine_timeout_days ? 'Seat freed after ' + plural(s.machine_timeout_days, 'idle day') : '<span class="faint">Off</span>'],
      ['Machines seen', s.distinctHwids.length + shared],
      ['Bound machine', s.bound_hwid ? '<span class="mono">' + esc(s.bound_hwid) + '</span>' : '<span class="faint">Not bound</span>'],
      ['IP addresses', s.distinctIps.length ? s.distinctIps.map((ip) => '<span class="mono">' + esc(ip) + '</span> <button class="btn ghost sm" data-action="block" data-kind="ip" data-value="' + esc(ip) + '">Block</button>').join('<br>') : '<span class="faint">None</span>'],
      ['Metadata', Object.keys(s.metadata || {}).length ? '<span class="mono">' + esc(JSON.stringify(s.metadata)) + '</span>' : '<span class="faint">None</span>'],
      ['Created', esc(fmtFull(s.created))],
      ['Last check', s.last_seen ? esc(ago(s.last_seen, now)) + ' <span class="faint">' + esc(fmtFull(s.last_seen)) + '</span>' : '<span class="faint">Never</span>'],
    ];
    setHTML($('#dKv'), kv.map(([k, v]) => '<dt>' + k + '</dt><dd>' + v + '</dd>').join(''));
    const K = 'data-key="' + esc(s.key) + '"';
    setHTML($('#dActions'),
      (s.banned ? '<button class="btn" data-action="unban" ' + K + '>Unban</button>' : '<button class="btn danger" data-action="ban" ' + K + '>Ban</button>') +
      '<button class="btn" data-action="reset" ' + K + (s.bound_hwid ? '' : ' disabled') + '>Reset machine</button>' +
      '<button class="btn" data-action="extend" ' + K + '>Add 30 days</button>' +
      '<button class="btn" data-action="lifetime" ' + K + (s.expires == null && s.pending_days == null ? ' disabled' : '') + '>Make lifetime</button>' +
      '<button class="btn" data-action="key-ips" ' + K + '>IP limit</button><button class="btn" data-action="key-metadata" ' + K + '>Edit metadata</button>' +
      '<button class="btn" data-action="copy" data-text="' + esc(s.key) + '">Copy key</button>' +
      '<span class="spacer"></span><button class="btn danger" data-action="delete" ' + K + '>Delete</button>');
    setHTML($('#dMachines'), s.machines.length
      ? '<h3>Activated machines</h3><div class="machines">' + s.machines.map((m) => '<div class="machine"><span class="m-ico" aria-hidden="true"><svg viewBox="0 0 16 16"><rect x="2" y="3" width="12" height="8" rx="1.5"/><path d="M5.5 13.5h5"/></svg></span><span class="mono">' + esc(m.hwid) + '</span><span class="spacer"></span><button class="btn sm" data-action="release" ' + K + ' data-hwid="' + esc(m.hwid) + '">Free seat</button><button class="btn sm danger" data-action="block" data-kind="hwid" data-value="' + esc(m.hwid) + '">Block</button></div>').join('') + '</div>'
      : '');
    // Only refresh the editable fields when the user is not typing in them.
    if (!fresh) {
      const sync = (el, v) => { if (el && document.activeElement !== el && !el.dataset.dirty) el.value = v; };
      sync($('#dPlan'), s.plan || ''); sync($('#dFeatures'), s.features.join(', ')); sync($('#dNote'), s.note || '');
    }
    const box = $('#dEvents');
    if (!s.events.length) setHTML(box, '<div class="faint">No events for this key yet.</div>');
    else {
      if (box._h) { box.innerHTML = ''; box._h = null; }
      reconcile(box, s.events, { id: (e) => e.ts + e.event + (e.detail || '') + (e.ip || ''), init: (el) => { el.className = 'ev'; },
        html: (e) => '<span class="t" title="' + esc(fmtFull(e.ts)) + '">' + short(e.ts, now) + ' ago</span><span class="e">' + evName(e.event) + '</span><span class="x">' + esc(detailText(e)) + (e.ip ? ' <span class="mono faint">' + esc(e.ip) + '</span>' : '') + '</span>' });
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
        if (!(await confirmDialog({ title: 'Ban this key?', text: 'Every license check for <span class="mono">' + esc(key) + '</span> will be refused, and running copies stop at their next heartbeat. You can unban it later.', ok: 'Ban key', danger: true }))) return;
        await doIt('/admin/api/ban', { banned: true }, 'Key banned');
      }
      if (action === 'unban') await doIt('/admin/api/ban', { banned: false }, 'Key unbanned');
      if (action === 'reset') {
        if (!(await confirmDialog({ title: 'Reset machine binding?', text: 'The next machine that checks in with this key will be bound to it.', ok: 'Reset' }))) return;
        await doIt('/admin/api/reset', {}, 'Machine binding reset');
      }
      if (action === 'extend') await doIt('/admin/api/extend', { days: 30 }, 'Added 30 days');
      if (action === 'lifetime') await doIt('/admin/api/lifetime', {}, 'Key is now lifetime');
      if (action === 'release') await doIt('/admin/api/release', { hwid: btn.dataset.hwid }, 'Seat freed');
      if (action === 'delete') {
        if (!(await confirmDialog({ title: 'Delete this key?', text: '<span class="mono">' + esc(key) + '</span> will be removed permanently and anyone using it will be locked out. This cannot be undone.', ok: 'Delete key', danger: true }))) return;
        await busy(btn, () => post('/admin/api/delete', { key }));
        S.keys = S.keys.filter((k) => k.key !== key); updateKeys();
        closeDrawer(); toast('Key deleted');
      }
    } catch (e) { fail(e); }
  }
  function ipsDialog(key) {
    const s = S.drawerData;
    formDialog({ title: 'IP address limit', lead: 'How many different IP addresses may use this key. 0 means no limit.',
      fields: field('ips', 'Limit', { type: 'number', value: s ? s.max_ips || 0 : 0, attrs: 'min="0" required autofocus' }),
      submit: async (v) => { patchKey((await post('/admin/api/ips', { key, ips: v.ips })).key); toast('IP limit saved'); await refreshDrawer(); } });
  }
  function metadataDialog(key) {
    const s = S.drawerData, cur = s && s.metadata && Object.keys(s.metadata).length ? JSON.stringify(s.metadata, null, 2) : '';
    formDialog({ title: 'Metadata', lead: 'A JSON object sent back to your app with every license reply. Up to 2 KB.',
      fields: metaField(cur),
      submit: async (v) => { checkMeta(v.metadata); patchKey((await post('/admin/api/metadata', { key, metadata: v.metadata })).key); toast('Metadata saved'); await refreshDrawer(); } });
  }
  const metaField = (value) => '<div class="field"><label for="f-metadata">Metadata (JSON)</label><textarea id="f-metadata" name="metadata" rows="5" spellcheck="false" placeholder="{&quot;tier&quot;: &quot;pro&quot;}">' + esc(value) + '</textarea></div>';
  function checkMeta(text) {
    if (!text.trim()) return;
    let v; try { v = JSON.parse(text); } catch { throw new ApiError('That is not valid JSON.', 400, { field: 'metadata' }); }
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new ApiError('Metadata must be a JSON object, like {"tier": "pro"}.', 400, { field: 'metadata' });
  }
  function blockDialog(kind, value) {
    formDialog({ title: kind === 'hwid' ? 'Block this machine?' : 'Block this IP address?', ok: 'Block', danger: true,
      lead: '<span class="mono">' + esc(value) + '</span> will be refused on every key and every app, at its next check.',
      fields: field('note', 'Note', { attrs: 'placeholder="Optional, only you see it"' }),
      submit: async (v) => { await post('/admin/api/block', { kind, value, note: v.note || null }); toast('Blocked'); if (S.view === 'blocklist') await loadBlocklist(); } });
  }
  async function saveField(btn) {
    const f = btn.dataset.field, key = S.openKey;
    const input = $('[data-edit="' + f + '"]');
    try {
      const r = await busy(btn, () => post('/admin/api/' + f, { key, [f]: input.value.trim() }));
      delete input.dataset.dirty;
      patchKey(r.key); toast({ plan: 'Plan saved', features: 'Features saved', note: 'Note saved' }[f]);
      await refreshDrawer();
    } catch (e) { fail(e); }
  }

  // ---- mint --------------------------------------------------------------------------
  async function mintDialog() {
    let cat;
    try { cat = await api('/admin/api/catalog'); } catch (e) { return fail(e); }
    S.cat = cat.products;
    if (!cat.products.length) {
      openModal('<h2>Create a product first</h2><p>Keys belong to a product. On the server, run:</p><div class="secret"><span>npm run admin -- product create myapp</span></div><div class="modal-foot"><button class="btn primary" data-m="ok">OK</button></div>',
        (c) => { $('[data-m=ok]', c).onclick = () => closeModal(); });
      return;
    }
    const def = (cat.products.find((p) => p.isDefault) || cat.products[0]).id;
    const polOpts = (pid) => {
      const p = S.cat.find((x) => x.id === pid);
      return p.policies.map((x) => '<option value="' + esc(x.name) + '">' + esc(x.name) + ' (' + esc(x.kind) + (x.days ? ', ' + x.days + ' days' : '') +
        (x.max_machines === 0 ? ', unlimited machines' : ', ' + plural(x.max_machines, 'machine')) + ')</option>').join('') + '<option value="">Custom</option>';
    };
    openModal('<h2>New key</h2><form novalidate id="mintForm">' +
      '<div class="field"><label for="m-prod">Product</label><select id="m-prod" name="product">' + cat.products.map((p) => '<option value="' + esc(p.id) + '"' + (p.id === def ? ' selected' : '') + '>' + esc(p.name) + '</option>').join('') + '</select></div>' +
      '<div class="field"><label for="m-pol">Policy</label><select id="m-pol" name="policy">' + polOpts(def) + '</select></div>' +
      '<div id="m-custom">' + field('plan', 'Plan', { value: 'premium' }) + field('days', 'Duration in days', { type: 'number', hint: 'Leave empty for a lifetime key.', attrs: 'min="1" placeholder="Lifetime"' }) +
        '<div class="field"><label class="check"><input type="checkbox" name="lock" checked> Lock to the first machine that uses it</label></div></div>' +
      field('email', 'Customer email', { type: 'email', attrs: 'placeholder="Optional"' }) + field('note', 'Note', { attrs: 'placeholder="Optional, e.g. order number"' }) +
      '<div class="form-error" data-err></div><div class="modal-foot"><button type="button" class="btn" data-m="cancel">Cancel</button><button type="submit" class="btn primary" data-m="ok">Create key</button></div></form>',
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
          const r = await busy($('[data-m=ok]', c), () => post('/admin/api/mint', body));
          if (r.row) patchKey(r.row);
          openModal('<h2>Key created</h2><p>Send this key to your customer. You can find it again under Keys.</p><div class="secret"><span>' + esc(r.key) + '</span><button class="btn sm" data-m="copy">Copy</button></div>' +
            '<div class="modal-foot"><button class="btn" data-m="open">Open key</button><button class="btn primary" data-m="ok">Done</button></div>',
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
    reconcile($('#onlineBody'), on, { id: (o) => o.key, tag: 'tr',
      init: (tr, o) => { tr.className = 'click'; tr.tabIndex = 0; tr.dataset.key = o.key; },
      html: (o) => '<td class="mono"><span class="dot green"></span> ' + esc(o.key) + '</td><td class="muted">' + short(o.last, ov.now) + ' ago</td><td class="num">' + num(o.beats) + '</td>' });
    $('#onlineEmpty').classList.toggle('hidden', on.length > 0);
    renderFeed($('#actFeed'), 30);
  }

  // ---- blocklist ---------------------------------------------------------------------
  async function loadBlocklist() {
    const r = await api('/admin/api/blocklist');
    const box = $('#blockBody'); if (!box) return;
    setHTML(box, r.blocklist.map((b) => '<tr><td>' + (b.kind === 'hwid' ? 'Machine' : 'IP address') + '</td><td class="mono">' + esc(b.value) + '</td><td class="muted">' + esc(b.note || '') + '</td>' +
      '<td class="num">' + num(b.hits) + '</td><td class="muted" title="' + esc(fmtFull(b.created)) + '">' + ago(b.created, r.now) + '</td>' +
      '<td class="num"><button class="btn ghost sm" data-action="unblock" data-kind="' + esc(b.kind) + '" data-value="' + esc(b.value) + '">Remove</button></td></tr>').join(''));
    $('#blockEmpty').classList.toggle('hidden', r.blocklist.length > 0);
  }
  function blockNewDialog() {
    formDialog({ title: 'Block a machine or IP address', ok: 'Block', danger: true,
      fields: '<div class="field"><label for="f-bkind">Type</label><select id="f-bkind" name="kind"><option value="hwid">Machine id</option><option value="ip">IP address</option></select></div>' +
        field('value', 'Value', { attrs: 'required autofocus spellcheck="false" autocomplete="off"' }) + field('note', 'Note', { attrs: 'placeholder="Optional, only you see it"' }),
      submit: async (v) => { await post('/admin/api/block', { kind: v.kind, value: v.value.trim(), note: v.note || null }); toast('Blocked'); await loadBlocklist(); } });
  }

  // ---- logs --------------------------------------------------------------------------
  async function loadLogs(bg = false) {
    const r = await api('/admin/api/logs?n=500', { bg });
    S.logs = r.logs; S.now = r.now;
    updateLogs();
  }
  function updateLogs() {
    if (!S.built.logs) return;
    const q = S.logQ.trim().toLowerCase();
    let ls = S.logs;
    if (S.logFilter === 'license') ls = ls.filter((l) => /^(license|heartbeat)/.test(l.event));
    if (S.logFilter === 'fail') ls = ls.filter((l) => /fail|refus/.test(l.event));
    if (S.logFilter === 'admin') ls = ls.filter((l) => l.event.startsWith('admin'));
    if (q) ls = ls.filter((l) => [l.key, l.ip, l.detail, l.event].some((v) => v && String(v).toLowerCase().includes(q)));
    $$('#logSeg button').forEach((b) => b.classList.toggle('on', b.dataset.logf === S.logFilter));
    reconcile($('#logsBody'), ls.slice(0, 300), { id: (l) => l.id, tag: 'tr', flashNew: true,
      html: (l) => '<td class="muted" title="' + esc(fmtFull(l.ts)) + '">' + esc(fmtFull(l.ts)) + '</td><td><span class="status">' + evName(l.event) + '</span></td>' +
        '<td class="mono">' + (l.key ? '<a href="#/keys/' + encodeURIComponent(l.key) + '">' + esc(l.key) + '</a>' : '<span class="faint">–</span>') + '</td>' +
        '<td class="muted trunc" title="' + esc(l.detail || '') + '">' + esc(detailText(l)) + '</td><td class="mono faint">' + esc(l.ip || '') + '</td>' });
    $('#logsEmpty').classList.toggle('hidden', ls.length > 0);
    setText($('#logCount'), ls.length > 300 ? 'Showing 300 of ' + ls.length : plural(ls.length, 'event'));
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
    setText($('#pwInfo'), sec.passwordChanged ? 'Last changed ' + ago(Math.floor(sec.passwordChanged / 1000)) + '.' : 'Used to sign in to this panel.');
    setText($('#totpInfo'), sec.totp ? 'On. Sign-in asks for a code from your authenticator app.' : 'Off. Add a second step with an authenticator app such as 1Password, Authy or Google Authenticator.');
    setHTML($('#totpBtn'), sec.totp ? '<button class="btn danger" data-action="totp-off">Turn off</button>' : '<button class="btn primary" data-action="totp-on">Turn on</button>');
    const others = sec.sessions.filter((x) => !x.current).length;
    setText($('#sessInfo'), (others ? plural(others, 'other session') + ' signed in. ' : 'Only this browser is signed in. ') + 'Sessions end after ' + sec.idleMinutes + ' minutes of inactivity.');
    renderServerSettings();
    await loadWebhooks();
  }
  // ---- settings: webhooks ----------------------------------------------------------------
  async function loadWebhooks() {
    const r = await api('/admin/api/webhooks');
    S.wh = r;
    setHTML($('#whBody'), r.webhooks.length ? r.webhooks.map((w) => '<tr><td class="mono">' + esc(w.url) + (w.enabled ? '' : ' <span class="muted">(off)</span>') + '</td><td>' + esc(w.events === '*' ? 'All events' : w.events.join(', ')) +
      '</td><td class="right"><button class="btn sm" data-action="wh-test" data-id="' + esc(w.id) + '">Test</button> <button class="btn sm" data-action="wh-reveal" data-id="' + esc(w.id) + '">Secret</button> <button class="btn sm" data-action="wh-toggle" data-id="' + esc(w.id) + '" data-on="' + (w.enabled ? '' : '1') + '">' + (w.enabled ? 'Turn off' : 'Turn on') +
      '</button> <button class="btn sm danger" data-action="wh-remove" data-id="' + esc(w.id) + '">Remove</button></td></tr>').join('') : '<tr><td colspan="3" class="muted">No webhooks yet.</td></tr>');
    setHTML($('#whLog'), r.deliveries.length ? r.deliveries.map((d) => '<tr><td>' + esc(fmtFull(d.created)) + '</td><td>' + esc(d.event) + '</td><td>' + esc(d.status === 'ok' ? 'Delivered (' + d.last_code + ')' : d.status === 'failed' ? 'Failed: ' + (d.last_error || '') : 'Pending' + (d.last_error ? ': ' + d.last_error : '')) + '</td><td>' + d.attempts + '</td></tr>').join('') : '<tr><td colspan="4" class="muted">Nothing sent yet.</td></tr>');
  }
  function showSecret(title, secret) {
    openModal('<h2>' + esc(title) + '</h2><p>Use it to check the Keystamp-Signature header. You can show it again from the Secret button.</p><div class="secret"><span>' + esc(secret) + '</span><button class="btn sm" data-m="copy">Copy</button></div><div class="modal-foot"><button class="btn primary" data-m="ok">Done</button></div>',
      (c) => { $('[data-m=copy]', c).onclick = () => copy(secret); $('[data-m=ok]', c).onclick = () => closeModal(); });
  }
  function webhookAdd() {
    formDialog({ title: 'Add a webhook', fields: field('url', 'URL', { type: 'url', attrs: 'placeholder="https://example.com/hooks/keystamp" autofocus' }) +
        field('events', 'Events', { hint: 'Comma separated, or leave empty for all: ' + esc(S.wh.events.join(', ')) }), ok: 'Add',
      submit: async (v) => {
        const r = await post('/admin/api/webhook-add', { url: v.url, events: v.events });
        setTimeout(() => showSecret('Webhook secret', r.webhook.secret));
        refreshSettings();
      } });
  }
  async function webhookAction(a, act) {
    const id = a.dataset.id;
    if (act === 'wh-remove' && !(await confirmDialog({ title: 'Remove this webhook?', text: 'Pending deliveries to it are dropped.', ok: 'Remove', danger: true }))) return;
    if (act === 'wh-reveal') { const r = await busy(a, () => post('/admin/api/webhook-reveal', { id })); return showSecret('Webhook secret', r.secret); }
    await busy(a, () => post('/admin/api/webhook-' + act.slice(3), { id, on: !!a.dataset.on }));
    if (act === 'wh-test') toast('Test event queued');
    await loadWebhooks();
  }
  function renderServerSettings() {
    const ov = S.ov; if (!ov || !$('#lockSwitch')) return;
    $('#lockSwitch').classList.toggle('on', ov.lockdown);
    $('#lockSwitch').setAttribute('aria-pressed', String(ov.lockdown));
    setText($('#lockInfo'), (ov.lockdown ? 'On: every license check is refused and running copies stop at their next heartbeat.' : 'Off. Turn on to refuse every license check across all products.') +
      (ov.server.lockChanged ? ' Changed ' + ago(+ov.server.lockChanged, ov.now) + '.' : ''));
    const sv = ov.server;
    setHTML($('#serverKv'), [['Uptime', dur(sv.uptime)], ['Protocol', 'v' + sv.proto], ['Key epoch', sv.epoch == null ? '–' : sv.epoch], ['Events logged', num(sv.totalEvents)]]
      .map(([k, v]) => '<div><dt>' + k + '</dt><dd>' + esc(v) + '</dd></div>').join(''));
  }

  async function setLockdown(on, btn) {
    if (on && !(await confirmDialog({ title: 'Turn on lockdown?', text: 'Every license check for every product will be refused, and running copies stop at their next heartbeat. Use this if keys are being abused.', ok: 'Turn on lockdown', danger: true }))) return;
    try {
      await busy(btn, () => post('/admin/api/lockdown', { on }));
      S.ov.lockdown = on; S.ov.server.lockChanged = String(S.ov.now);
      applyOverview(S.ov); renderServerSettings();
      toast(on ? 'Lockdown is on' : 'Lockdown is off');
    } catch (e) { fail(e); }
  }

  function changePassword() {
    formDialog({ title: 'Change password', lead: 'Other signed-in sessions will be signed out.', ok: 'Change password',
      fields: field('password', 'Current password', { type: 'password', attrs: 'autocomplete="current-password" autofocus' }) +
        field('next', 'New password', { type: 'password', hint: 'At least 12 characters.', attrs: 'autocomplete="new-password"' }) +
        field('confirm', 'Confirm new password', { type: 'password', attrs: 'autocomplete="new-password"' }),
      submit: async (v) => {
        if (v.next !== v.confirm) throw new ApiError('The new passwords do not match.', 400, { field: 'confirm' });
        await post('/admin/api/security/password', { password: v.password, next: v.next });
        toast('Password changed'); refreshSettings();
      } });
  }
  function totpOn() {
    formDialog({ title: 'Turn on two-factor authentication', lead: 'Confirm your password to continue.', ok: 'Continue',
      fields: field('password', 'Password', { type: 'password', attrs: 'autocomplete="current-password" autofocus' }),
      submit: async (v) => {
        const r = await post('/admin/api/security/totp/start', { password: v.password });
        const grouped = r.secret.replaceAll(/(.{4})/g, '$1 ').trim();
        setTimeout(() => formDialog({ title: 'Add to your authenticator',
          lead: 'In your authenticator app, add an account and enter this setup key (time-based). On a phone you can also open the setup link.',
          fields: '<div class="field"><div class="secret"><span>' + esc(grouped) + '</span><button type="button" class="btn sm" data-m="copy">Copy</button></div><div class="hint"><a href="' + esc(r.uri) + '">Open setup link</a></div></div>' +
            field('code', 'Code from the app', { attrs: 'inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="6 digits" autofocus' }),
          ok: 'Turn on 2FA',
          submit: async (v2) => { await post('/admin/api/security/totp/enable', { code: v2.code }); toast('Two-factor authentication is on'); refreshSettings(); },
          onOpen: (c) => { $('[data-m=copy]', c).onclick = () => copy(r.secret); },
        }));
      } });
  }
  function totpOff() {
    formDialog({ title: 'Turn off two-factor authentication', lead: 'Sign-in will only need your password.', ok: 'Turn off', danger: true,
      fields: field('password', 'Password', { type: 'password', attrs: 'autocomplete="current-password" autofocus' }) +
        field('code', 'Current code', { attrs: 'inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="6 digits"' }),
      submit: async (v) => { await post('/admin/api/security/totp/disable', v); toast('Two-factor authentication is off'); refreshSettings(); } });
  }
  // ---- settings: team logins and API keys (owner only; the server enforces it) ---------------
  async function renderTeam() {
    const host = $('#teamSettings'); if (!host || S.role !== 'owner') return;
    const [u, k] = await Promise.all([api('/admin/api/team/users'), api('/admin/api/team/apikeys')]);
    const tbl = (head, rows, empty) => rows.length ? '<div class="table-wrap"><table><thead><tr>' + head.map((h) => '<th>' + h + '</th>').join('') + '<th></th></tr></thead><tbody>' + rows.join('') + '</tbody></table></div>' : '<div class="empty">' + empty + '</div>';
    const b = (act, label, data, cls = '') => '<button class="btn sm ' + cls + '" data-action="' + act + '" ' + data + '>' + label + '</button>';
    host.innerHTML =
      '<section class="panel set-card" id="set-users"><div class="panel-head set-head"><div><h2>Team logins</h2><p class="sub">Support can look up keys, reset machines, add notes and ban. Only you can change anything else.</p></div>' + b('team-user-add', 'Add user', '', 'primary') + '</div>' +
      tbl(['Name', 'Role', 'Status'], u.users.map((x) => '<tr><td>' + esc(x.name) + '</td><td>' + esc(x.role) + '</td><td>' + (x.disabled ? 'Disabled' : 'Active') + '</td><td class="num">' +
        b('team-user-disable', x.disabled ? 'Enable' : 'Disable', 'data-name="' + esc(x.name) + '" data-on="' + !x.disabled + '"') + b('team-user-password', 'Reset password', 'data-name="' + esc(x.name) + '"') +
        b('team-user-remove', 'Delete', 'data-name="' + esc(x.name) + '"', 'ghost danger') + '</td></tr>'), 'No extra users. You sign in as the owner.') + '</section>' +
      '<section class="panel set-card" id="set-apikeys"><div class="panel-head set-head"><div><h2>API keys</h2><p class="sub">Named keys for the HTTP admin API (Bearer ksk_...). A read key can only GET.</p></div>' + b('team-key-add', 'Create key', '', 'primary') + '</div>' +
      tbl(['Name', 'Id', 'Scope', 'Last used'], k.keys.map((x) => '<tr><td>' + esc(x.name) + '</td><td class="mono">' + esc(x.id) + '</td><td>' + esc(x.scope) + '</td><td>' + (x.revoked ? 'Revoked' : x.last_used ? ago(x.last_used) : 'Never') + '</td><td class="num">' +
        (x.revoked ? '' : b('team-key-revoke', 'Revoke', 'data-id="' + esc(x.id) + '"', 'ghost danger')) + '</td></tr>'), 'No API keys. The admin token still works.') + '</section>';
  }
  // A secret shown once, with a copy button.
  function showOnce(title, text, secret) {
    openModal('<h2>' + esc(title) + '</h2><p>' + esc(text) + '</p><div class="secret"><span>' + esc(secret) + '</span><button class="btn sm" data-m="copy">Copy</button></div><div class="modal-foot"><button class="btn primary" data-m="ok">Done</button></div>',
      (c) => { $('[data-m=copy]', c).onclick = () => copy(secret); $('[data-m=ok]', c).onclick = () => closeModal(); });
  }
  const pwField = field('password', 'Your password', { type: 'password', attrs: 'autocomplete="current-password" autofocus' });
  document.addEventListener('click', (ev) => {
    const a = ev.target.closest('[data-action^="team-"]'); if (!a) return;
    const d = a.dataset, act = d.action, done = () => renderTeam().catch(fail);
    const run = async () => {
      if (act === 'team-user-add') {
        return formDialog({ title: 'Add a user', ok: 'Add user', lead: 'Leave the new password empty to generate one.',
          fields: field('name', 'Name', { attrs: 'required spellcheck="false" autocomplete="off"' }) +
            '<div class="field"><label for="f-role">Role</label><select id="f-role" name="role"><option value="support">Support</option><option value="owner">Owner</option></select></div>' +
            field('newPassword', 'Password (optional)', { type: 'password', attrs: 'autocomplete="new-password"', hint: 'At least 12 characters.' }) + pwField,
          submit: async (v) => { const r = await post('/admin/api/team/user-add', v); void done(); if (r.password) setTimeout(() => showOnce('Password for ' + r.name, 'Shown once. Give it to them privately.', r.password)); } });
      }
      if (act === 'team-user-password') {
        return formDialog({ title: 'Reset password for ' + d.name, ok: 'Reset', lead: 'Signs them out. Leave empty to generate one.',
          fields: field('newPassword', 'New password (optional)', { type: 'password', attrs: 'autocomplete="new-password"' }) + pwField,
          submit: async (v) => { const r = await post('/admin/api/team/user-password', { ...v, name: d.name }); if (r.password) setTimeout(() => showOnce('New password for ' + d.name, 'Shown once.', r.password)); } });
      }
      if (act === 'team-user-disable') { await post('/admin/api/team/user-disable', { name: d.name, on: d.on === 'true' }); return done(); }
      if (act === 'team-user-remove') {
        if (!(await confirmDialog({ title: 'Delete ' + d.name + '?', text: 'They are signed out at once.', ok: 'Delete user', danger: true }))) return;
        await post('/admin/api/team/user-remove', { name: d.name }); return done();
      }
      if (act === 'team-key-add') {
        return formDialog({ title: 'Create an API key', ok: 'Create key',
          fields: field('name', 'Name', { attrs: 'required spellcheck="false" autocomplete="off" placeholder="deploy-script"' }) +
            '<div class="field"><label for="f-scope">Scope</label><select id="f-scope" name="scope"><option value="read">Read only</option><option value="full">Full access</option></select></div>' + pwField,
          submit: async (v) => { const r = await post('/admin/api/team/apikey-add', v); void done(); setTimeout(() => showOnce('API key ' + r.name, 'Shown once. Send it as Authorization: Bearer <key>.', r.token)); } });
      }
      if (act === 'team-key-revoke') {
        if (!(await confirmDialog({ title: 'Revoke this key?', text: 'Scripts using it stop working at once.', ok: 'Revoke', danger: true }))) return;
        await post('/admin/api/team/apikey-revoke', { id: d.id }); return done();
      }
    };
    run().catch(fail);
  });

  function rotateToken() {
    formDialog({ title: 'Rotate admin token', lead: 'Scripts and shops that use the HTTP admin API will need the new token. Your panel sign-in is not affected.', ok: 'Rotate token', danger: true,
      fields: field('password', 'Password', { type: 'password', attrs: 'autocomplete="current-password" autofocus' }),
      submit: async (v) => {
        const r = await post('/admin/api/token/rotate', { password: v.password });
        setTimeout(() => openModal('<h2>New admin token</h2><p>Save it now. It is also written to <span class="mono">keys/admin_token.txt</span> on the server.</p><div class="secret"><span>' + esc(r.token) + '</span><button class="btn sm" data-m="copy">Copy</button></div><div class="modal-foot"><button class="btn primary" data-m="ok">Done</button></div>',
          (c) => { $('[data-m=copy]', c).onclick = () => copy(r.token); $('[data-m=ok]', c).onclick = () => closeModal(); }));
      } });
  }

  // ---- events --------------------------------------------------------------------------
  document.addEventListener('click', (ev) => { onClick(ev).catch(fail); });
  // ---- settings: limits, alerts, backups -------------------------------------------------
  function fillRuntime(rt) {
    for (const [k, v] of Object.entries(rt.settings)) { const i = $('#f-' + k); if (i && !i.dataset.dirty) i.value = v; }
    setText($('#backupInfo'), rt.lastBackup ? 'Last downloaded ' + ago(rt.lastBackup, rt.now) + ' (' + fmtFull(rt.lastBackup) + ').' : 'No backup downloaded from this panel yet.');
  }
  async function saveRuntime(form, names) {
    const vals = Object.fromEntries(new FormData(form));
    const settings = Object.fromEntries(names.map((n) => [n, vals[n]]));
    setText($('[data-err]', form), '');
    $$('input', form).forEach((i) => i.classList.remove('invalid'));
    try {
      const r = await busy($('button[type=submit]', form), () => post('/admin/api/settings', { settings }));
      $$('input', form).forEach((i) => { delete i.dataset.dirty; });
      fillRuntime({ ...S.rt, settings: r.settings });
      toast('Saved');
    } catch (e) {
      setText($('[data-err]', form), e.message);
      const f = e.data && e.data.field && $('[name="' + e.data.field + '"]', form);
      if (f) { f.classList.add('invalid'); f.focus(); }
    }
  }
  document.addEventListener('submit', (ev) => {
    if (ev.target.id === 'proForm') { ev.preventDefault(); void installPro(ev.target); }
    if (ev.target.id === 'limitsForm') { ev.preventDefault(); void saveRuntime(ev.target, ['trialsPerIpPerDay', 'ipRetentionDays', 'deleteExpiredAfterDays']); }
  });
  function backupDialog() {
    formDialog({ title: 'Download a backup', lead: 'Enter your password. The file holds every key and customer email, so keep it private.',
      fields: field('password', 'Password', { type: 'password', attrs: 'autocomplete="current-password" required autofocus' }), ok: 'Download',
      submit: async (v) => { await download('/admin/api/backup', { method: 'POST', body: { password: v.password } }); toast('Backup downloaded'); refreshSettings(); } });
  }

  // ---- Keystamp Pro ----------------------------------------------------------------------------
  function proLock(view, title, text) {
    return '<div class="panel pro-lock hidden" id="lock-' + view + '"><div class="pro-lock-body"><span class="pro-tag">Pro</span><h2>' + esc(title) + '</h2><p>' + esc(text) + '</p>' +
      '<div class="row"><a class="btn primary" href="#/settings">Add your Pro license</a><a class="btn pro-link hidden" target="_blank" rel="noopener">See Pro</a></div></div></div>';
  }
  const PRO_VIEWS = {
    customers: ['See every buyer in one place', 'Customers groups keys by email, with each buyer\'s machines and total spent, so support emails take seconds.'],
    sales: ['See what you\'re earning', 'Money in per day, refunds, chargebacks and net, straight from Stripe or Polar. Pro also turns Stripe payments into keys automatically and gives your buyers a self-service portal.'],
  };
  function setLocked(view, on) {
    const l = $('#lock-' + view), b = $('#body-' + view);
    if (l) l.classList.toggle('hidden', !on);
    if (b) b.classList.toggle('hidden', on);
  }
  function renderPro() {
    const p = S.ov && S.ov.pro; if (!p) return;
    $$('[data-nav] .pro-tag').forEach((t) => t.classList.toggle('hidden', p.ok));
    $$('.pro-link').forEach((a) => { if (p.url) a.href = p.url; a.classList.toggle('hidden', !p.url); });
    if (!$('#proState')) return;
    const addonNote = p.ok && !p.addon ? '<br><span class="warn">The Pro add-on is not installed yet. Download it with your license, put the folder at <span class="mono">pro/</span> in your Keystamp folder, and restart Keystamp.</span>'
      : p.addon ? '<br><span class="muted small">' + esc(p.addon.name + (p.addon.version ? ' ' + p.addon.version : '')) + ' installed.</span>' : '';
    setHTML($('#proState'), (p.ok
      ? '<span class="dot green"></span> Pro is on' + (p.name || p.email ? ' for ' + esc(p.name || p.email) : '') + '. ' +
        (p.expires ? (p.inGrace ? '<span class="warn">Expired ' + esc(fmtDate(p.expires)) + '; Pro stays on for 14 days. Renew to keep it.</span>' : 'Renews ' + esc(fmtDate(p.expires)) + '.') : 'Lifetime license.')
      : 'Pro adds Stripe and Polar billing, key emails, the customer portal, Customers, Sales and Alerts. Paste the license from your purchase email.' + (p.reason ? ' <span class="warn">' + esc(p.reason) + '</span>' : '')) + addonNote);
    $('#proForm').classList.toggle('hidden', p.ok);
    $('#proRemove').classList.toggle('hidden', !p.ok);
    EXT.proHooks.forEach((f) => f(p));
  }
  async function installPro(form) {
    const err = $('[data-err]', form); setText(err, '');
    try {
      const st = await busy($('button[type=submit]', form), () => post('/admin/api/pro', { license: new FormData(form).get('license') }));
      S.ov.pro = st; form.reset(); renderPro(); toast('Keystamp Pro is on. Thank you!');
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

  // ---- apps and plans --------------------------------------------------------------------------
  async function loadApps() {
    S.cat = await api('/admin/api/catalog');
    const box = $('#appList'); if (!box) return;
    const P = S.cat.products;
    if (!P.length) { setHTML(box, '<div class="panel"><div class="empty">No apps yet. <button class="btn primary sm" data-action="app-new">Create your first app</button></div></div>'); return; }
    setHTML(box, P.map((p) => '<div class="panel"><div class="panel-head"><h2>' + esc(p.name) + '</h2><span class="mono faint">' + esc(p.id) + '</span>' +
      (p.isDefault ? '<span class="tag">Default</span>' : '') + (p.locked ? '<span class="tag red">Locked</span>' : '') + '<span class="sub">' + plural(p.keys, 'key') + '</span><span class="spacer"></span>' +
      '<button class="btn ghost sm" data-action="app-rename" data-product="' + esc(p.id) + '">Rename</button>' +
      (p.isDefault ? '' : '<button class="btn ghost sm" data-action="app-default" data-product="' + esc(p.id) + '">Make default</button>') +
      '<button class="btn sm ' + (p.locked ? '' : 'danger') + '" data-action="product-lock" data-product="' + esc(p.id) + '" data-on="' + (!p.locked) + '">' + (p.locked ? 'Unlock' : 'Lock') + '</button>' +
      '<button class="btn sm primary" data-action="plan-edit" data-product="' + esc(p.id) + '">New plan</button></div>' +
      (p.policies.length ? '<div class="table-wrap"><table><thead><tr><th>Plan</th><th>Type</th><th>Length</th><th>Machines</th><th>Running at once</th><th>Features</th><th>Offline</th><th></th></tr></thead><tbody>' +
        p.policies.map((x) => '<tr><td><b>' + esc(x.name) + '</b></td><td>' + esc(KIND_LABEL[x.kind] || x.kind) + '</td><td>' + (x.days ? plural(x.days, 'day') : '<span class="faint">Forever</span>') + '</td>' +
          '<td>' + (x.max_machines === 0 ? 'Unlimited' : x.max_machines) + '</td><td>' + (x.max_concurrent ? x.max_concurrent : '<span class="faint">No limit</span>') + '</td>' +
          '<td>' + (x.features.length ? x.features.map((f) => '<span class="tag">' + esc(f) + '</span>').join(' ') : '<span class="faint">–</span>') + '</td><td>' + (x.offline_days ? plural(x.offline_days, 'day') : '<span class="faint">Off</span>') + '</td>' +
          '<td class="num"><button class="btn ghost sm" data-action="plan-edit" data-product="' + esc(p.id) + '" data-plan="' + esc(x.name) + '">Edit</button><button class="btn ghost sm danger" data-action="plan-delete" data-product="' + esc(p.id) + '" data-plan="' + esc(x.name) + '">Delete</button></td></tr>').join('') +
        '</tbody></table></div>' : '<div class="empty">No plans yet. A plan sets how long keys last, how many machines they work on and which features they unlock.</div>') + '</div>').join(''));
  }
  // ---- releases ----------------------------------------------------------------------------------
  const fmtSize = (n) => n == null ? '' : n >= 1_048_576 ? (n / 1_048_576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB';
  async function loadReleases() {
    const [cat, r] = await Promise.all([api('/admin/api/catalog'), api('/admin/api/versions')]);
    S.cat = cat;
    const sel = $('#r-product');
    if (sel && sel._n !== cat.products.length) { sel.innerHTML = cat.products.map((p) => '<option value="' + esc(p.id) + '">' + esc(p.name) + '</option>').join(''); sel._n = cat.products.length; }
    setText($('#relMax'), 'Up to ' + r.maxMb + ' MB');
    const btn = (act, v, label, cls = 'ghost') => '<button class="btn ' + cls + ' sm" data-action="' + act + '" data-product="' + esc(v.product) + '" data-branch="' + esc(v.branch) + '" data-version="' + esc(v.version) + '">' + label + '</button>';
    setHTML($('#relList'), cat.products.map((p) => {
      const rows = r.versions.filter((v) => v.product === p.id);
      return '<div class="panel"><div class="panel-head"><h2>' + esc(p.name) + '</h2><span class="mono faint">' + esc(p.id) + '</span><span class="sub">' + plural(rows.length, 'release') + '</span></div>' +
        (rows.length ? '<div class="table-wrap"><table><thead><tr><th>Version</th><th>Branch</th><th>Status</th><th>Size</th><th class="num">Downloads</th><th>Feature</th><th></th></tr></thead><tbody>' +
          rows.map((v) => '<tr><td><b>' + esc(v.version) + '</b>' + (v.notes ? '<div class="faint small">' + esc(v.notes) + '</div>' : '') + '</td><td>' + esc(v.branch) + '</td>' +
            '<td><span class="tag">' + (v.status === 'published' ? 'Published' : 'Draft') + '</span></td><td>' + fmtSize(v.file_size) + '</td>' +
            '<td class="num">' + v.downloads + '</td><td>' + (v.feature ? '<span class="tag">' + esc(v.feature) + '</span>' : '<span class="faint">–</span>') + '</td>' +
            '<td class="num">' + (v.status === 'published' ? btn('rel-unpublish', v, 'Unpublish') : btn('rel-publish', v, 'Publish', 'primary')) + btn('rel-delete', v, 'Delete', 'ghost danger') + '</td></tr>').join('') +
          '</tbody></table></div>' : '<div class="empty">No releases yet.</div>') + '</div>';
    }).join('') || '<div class="panel"><div class="empty">Create an app first.</div></div>');
  }
  async function uploadRelease(ev) {
    ev.preventDefault();
    const f = ev.target, file = $('#r-file').files[0], err = $('[data-err]', f);
    setText(err, '');
    if (!file) return setText(err, 'Pick a file.');
    const qs = new URLSearchParams({ product: f.product.value, version: f.version.value, branch: f.branch.value, feature: f.feature.value, notes: f.notes.value, name: file.name });
    try {
      await busy($('button[type=submit]', f), async () => {
        const r = await fetch('/admin/api/versions/upload?' + qs, { method: 'POST', headers: { 'content-type': 'application/octet-stream', 'x-csrf-token': S.csrf }, credentials: 'same-origin', body: file });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) throw new ApiError(d.error || 'Upload failed (' + r.status + ')', r.status, d);
      });
      f.reset(); f.branch.value = 'stable'; toast('Uploaded as a draft'); await loadReleases();
    } catch (e) { setText(err, e.message); }
  }
  async function releaseAction(a, act) {
    const d = { product: a.dataset.product, branch: a.dataset.branch, version: a.dataset.version };
    if (act === 'delete' && !(await confirmDialog({ title: 'Delete ' + d.version + '?', text: 'The file is removed from the server. Apps that already downloaded it keep it.', ok: 'Delete release', danger: true }))) return;
    try { await busy(a, () => post('/admin/api/versions/' + act, d)); toast(act === 'publish' ? 'Published' : act === 'unpublish' ? 'Unpublished' : 'Release deleted'); await loadReleases(); } catch (e) { fail(e); }
  }
  const KIND_LABEL = { perpetual: 'Lifetime', subscription: 'Subscription', trial: 'Free trial' };
  function appDialog() {
    formDialog({ title: 'New app', lead: 'Creates the app and its own signing key. Your app\'s code needs the public key from <span class="mono">GET /v1/products/&lt;id&gt;/public-key</span>.',
      fields: field('id', 'App id', { attrs: 'required autofocus spellcheck="false" autocomplete="off" placeholder="photoflow"', hint: 'Lowercase letters, numbers and _. Used in URLs and can\'t be changed.' }) +
        field('name', 'Name', { attrs: 'placeholder="PhotoFlow"' }) + field('prefix', 'Key prefix (optional)', { attrs: 'placeholder="PHOTOFLOW" spellcheck="false"', hint: 'Keys look like PREFIX-XXXXX-XXXXX-…' }),
      ok: 'Create app', submit: async (v) => { await post('/admin/api/product-create', v); toast('App created'); await loadApps(); } });
  }
  function planDialog(product, name) {
    const p = S.cat.products.find((x) => x.id === product);
    const x = name ? p.policies.find((y) => y.name === name) : { kind: 'perpetual', days: '', max_machines: 1, max_concurrent: 0, features: [], offline_days: 0, max_ips: 0, ip_timeout_days: 0, machine_timeout_days: 0, expiry_start: 'created', metadata: {} };
    const sel = '<div class="field"><label for="f-kind">Type</label><select id="f-kind" name="kind">' + Object.entries(KIND_LABEL).map(([k, l]) => '<option value="' + k + '"' + (k === x.kind ? ' selected' : '') + '>' + l + '</option>').join('') + '</select></div>';
    formDialog({ title: name ? 'Edit plan ' + name : 'New plan for ' + p.name, lead: name ? 'Changes apply to keys you create from now on. Keys you already sold keep their old terms.' : '',
      fields: (name ? '<input type="hidden" name="name" value="' + esc(name) + '">' : field('name', 'Plan name', { attrs: 'required autofocus spellcheck="false" placeholder="pro-yearly"', hint: 'Lowercase, used in Stripe metadata as keystamp_policy.' })) + sel +
        field('days', 'Length in days', { type: 'number', value: x.days || '', attrs: 'min="1"', hint: 'Needed for subscriptions and trials. Leave empty for lifetime.' }) +
        field('maxMachines', 'Machines per key', { type: 'number', value: x.max_machines, attrs: 'min="0"', hint: '0 means unlimited.' }) +
        field('maxConcurrent', 'Running at once', { type: 'number', value: x.max_concurrent || 0, attrs: 'min="0"', hint: 'For team plans. 0 means no limit.' }) +
        field('features', 'Features', { value: x.features.join(', '), attrs: 'spellcheck="false" placeholder="export, sync"', hint: 'Comma-separated flags your app checks with has().' }) +
        field('offlineDays', 'Offline license length (days)', { type: 'number', value: x.offline_days || 0, attrs: 'min="0"', hint: '0 means offline license files are not allowed.' }) +
        field('max_ips', 'IP address limit', { type: 'number', value: x.max_ips || 0, attrs: 'min="0"', hint: 'Different IP addresses one key may use. 0 means no limit.' }) +
        field('ip_timeout_days', 'IP timeout (days)', { type: 'number', value: x.ip_timeout_days || 0, attrs: 'min="0"', hint: 'An IP that has been idle this long stops counting. 0 means never.' }) +
        field('machine_timeout_days', 'Machine timeout (days)', { type: 'number', value: x.machine_timeout_days || 0, attrs: 'min="0"', hint: 'A machine that has been idle this long loses its seat. 0 means never.' }) +
        '<div class="field"><label for="f-expstart">Expiry starts</label><select id="f-expstart" name="expiry_start"><option value="created"' + (x.expiry_start === 'first_use' ? '' : ' selected') + '>When the key is created</option><option value="first_use"' + (x.expiry_start === 'first_use' ? ' selected' : '') + '>At first use</option></select></div>' +
        metaField(x.metadata && Object.keys(x.metadata).length ? JSON.stringify(x.metadata, null, 2) : ''),
      ok: name ? 'Save plan' : 'Create plan',
      submit: async (v) => { checkMeta(v.metadata); await post('/admin/api/policy-save', { ...v, product, features: v.features.split(',').map((f) => f.trim()).filter(Boolean) }); toast('Plan saved'); await loadApps(); } });
  }

  // ---- look: theme + palette (only cosmetic; saved in this browser, applied early by theme.js) ----
  function setLook({ theme, palette }) {
    const d = document.documentElement;
    // the same allowlist theme.js uses: only known names reach the DOM and localStorage
    if (theme && theme !== 'light' && theme !== 'dark') theme = null;
    if (palette && !['mono', 'ocean', 'sage', 'stamp'].includes(palette)) palette = null;
    if (theme) { d.dataset.theme = theme; try { localStorage.setItem('ks-theme', theme); } catch { /* ignore */ } }
    if (palette) { d.dataset.palette = palette; try { localStorage.setItem('ks-palette', palette); } catch { /* ignore */ } }
    const mark = (b, on) => { b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); };
    $$('[data-action="palette"]').forEach((b) => mark(b, b.dataset.palette === d.dataset.palette));
    $$('[data-action="theme-set"]').forEach((b) => mark(b, b.dataset.theme === d.dataset.theme));
    if (S.view === 'overview') updateOverview();
    if (S.uGeom) drawUsers();
  }

  async function onClick(ev) {
    const t = ev.target;
    if (t.closest('#scrim')) return closeDrawer();
    if (t === $('#modal')) return closeModal();
    const sortTh = t.closest('th[data-sort]');
    if (sortTh) { const k = sortTh.dataset.sort; if (S.sort === k) S.dir *= -1; else { S.sort = k; S.dir = k === 'key' || k === 'product' || k === 'plan' ? 1 : -1; } return updateKeys(); }
    const segB = t.closest('[data-status]');
    if (segB) { S.status = segB.dataset.status; return updateKeys(); }
    for (const h of EXT.clicks) if (await h(t, ev)) return;
    const logB = t.closest('[data-logf]');
    if (logB) { S.logFilter = logB.dataset.logf; return updateLogs(); }
    const a = t.closest('[data-action]');
    if (a) {
      const act = a.dataset.action;
      if (act === 'logout') return logout();
      if (act === 'theme') return setLook({ theme: document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark' });
      if (act === 'palette') return setLook({ palette: a.dataset.palette });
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
        try { await busy(a, () => post('/admin/api/block', { kind: a.dataset.kind, value: a.dataset.value, remove: true })); toast('Removed from the blocklist'); await loadBlocklist(); } catch (e) { fail(e); }
        return;
      }
      if (['ban', 'unban', 'reset', 'extend', 'lifetime', 'release', 'delete'].includes(act)) return keyAction(a, act);
      if (act === 'bulk') return bulkAction(a, a.dataset.bulk);
      if (act === 'bulk-clear') { S.sel.clear(); return updateKeys(); }
      if (act === 'export') { try { await busy(a, () => download('/admin/api/export?what=' + a.dataset.what)); } catch (e) { fail(e); } return; }
      if (act === 'backup') return backupDialog();
      if (act === 'wh-add') return webhookAdd();
      if (['wh-test', 'wh-reveal', 'wh-toggle', 'wh-remove'].includes(act)) return webhookAction(a, act);
      if (act === 'pro-remove') {
        if (!(await confirmDialog({ title: 'Remove your Pro license?', text: 'Stripe stops turning payments into keys and the Pro pages lock until you add it again. Nothing is deleted.', ok: 'Remove', danger: true }))) return;
        try { S.ov.pro = await busy(a, () => post('/admin/api/pro/remove')); renderPro(); } catch (e) { fail(e); }
        return;
      }
      if (act === 'app-new') return appDialog();
      if (act.startsWith('rel-')) return releaseAction(a, act.slice(4));
      if (act === 'app-rename') {
        const p = S.cat.products.find((x) => x.id === a.dataset.product);
        return formDialog({ title: 'Rename ' + p.name, fields: field('name', 'Name', { value: p.name, attrs: 'required autofocus' }), ok: 'Rename',
          submit: async (v) => { await post('/admin/api/product-rename', { product: p.id, name: v.name }); await loadApps(); } });
      }
      if (act === 'app-default') {
        if (!(await confirmDialog({ title: 'Make ' + a.dataset.product + ' the default?', text: 'The default app answers the old /api/* routes that the first Unity client uses.', ok: 'Make default' }))) return;
        try { await busy(a, () => post('/admin/api/product-default', { product: a.dataset.product })); await loadApps(); } catch (e) { fail(e); }
        return;
      }
      if (act === 'plan-edit') return planDialog(a.dataset.product, a.dataset.plan || null);
      if (act === 'plan-delete') {
        if (!(await confirmDialog({ title: 'Delete plan ' + a.dataset.plan + '?', text: 'Keys already made from it keep working. Stripe checkouts that name this plan will stop issuing keys until you create it again.', ok: 'Delete plan', danger: true }))) return;
        try { await busy(a, () => post('/admin/api/policy-delete', { product: a.dataset.product, name: a.dataset.plan })); toast('Plan deleted'); await loadApps(); } catch (e) { fail(e); }
        return;
      }
      if (act === 'lockdown-off') return setLockdown(false, a);
      if (act === 'lockdown-toggle') return setLockdown(!S.ov.lockdown, a);
      if (act === 'change-password') return changePassword();
      if (act === 'totp-on') return totpOn();
      if (act === 'totp-off') return totpOff();
      if (act === 'rotate-token') return rotateToken();
      if (act === 'signout-others') {
        try { await busy(a, () => post('/admin/api/security/signout-others')); toast('Other sessions signed out'); refreshSettings(); } catch (e) { fail(e); }
        return;
      }
      if (act === 'product-lock') {
        const on = a.dataset.on === 'true', id = a.dataset.product;
        if (on && !(await confirmDialog({ title: 'Lock ' + id + '?', text: 'Every license check and heartbeat for this product will be refused until you unlock it.', ok: 'Lock product', danger: true }))) return;
        try { await busy(a, () => post('/admin/api/product-lock', { product: id, on })); toast(on ? 'App locked' : 'App unlocked'); if (S.view === 'apps') await loadApps(); else refreshSettings(); } catch (e) { fail(e); }
        return;
      }
    }
    const row = t.closest('tr[data-key]');
    if (row && !t.closest('a, input, label, .selcol')) go('#/' + S.view + '/' + encodeURIComponent(row.dataset.key));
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
    const typing = /^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement && document.activeElement.tagName);
    if (ev.key === 'Escape') {
      if (!$('#modal').classList.contains('hidden')) return closeModal();
      if (S.openKey) return closeDrawer();
      if (typing) document.activeElement.blur();
      return;
    }
    if (ev.key === 'Enter') {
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
    if (ev.key === 'n') { ev.preventDefault(); void mintDialog(); }
  });
  window.addEventListener('hashchange', route);
  document.addEventListener('visibilitychange', () => { if (!document.hidden && S.csrf) void poll(); });

  // ---- Pro add-on hooks ----------------------------------------------------------------
  // The Pro add-on's script (/assets/pro.js, empty without the add-on) runs after this file and
  // adds its pages through window.KS.
  const EXT = { views: {}, settings: [], proHooks: [], clicks: [], keys: [] };
  window.KS = Object.freeze({
    S, api, post, download, $, $$, esc, plural, money, num, ago, fmtDate, fmtFull, dayLabel, niceMax, smoothPath, statusHtml,
    setText, setHTML, openModal, closeModal, confirmDialog, formDialog, field, fail, busy, toast, skelRows, loadingLine, saveRuntime, proLock, setLocked,
    // view(name, { build(el), load(bg), poll(tick) }) for the Customers and Sales pages
    view: (name, def) => { if (PRO_VIEWS[name]) EXT.views[name] = def; },
    settingsPanel: (fn) => { EXT.settings.push(fn); },
    onPro: (fn) => { EXT.proHooks.push(fn); },
    onClick: (fn) => { EXT.clicks.push(fn); },
    onEnter: (fn) => { EXT.keys.push(fn); },
  });

  // ---- boot --------------------------------------------------------------------------
  document.addEventListener('DOMContentLoaded', () => { void boot(); });
  async function boot() {
    $('#authForm').addEventListener('submit', authSubmit);
    try {
      const s = await api('/admin/api/session');
      S.idleMinutes = s.idleMinutes;
      if (s.authed) { S.csrf = s.csrf; S.role = s.role; enterApp(); }
      else showAuth(s.setup ? 'login' : 'setup');
    } catch { showAuth('login', 'Cannot reach the server.'); }
  }
})();
