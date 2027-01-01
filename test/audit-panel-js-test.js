'use strict';
// The panel's browser scripts: forms, dialogs, lists, polling and sign-out, run against a small stand-in page.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { check, done } = require('./_tmpenv');

const UI = path.join(__dirname, '..', 'bin', 'webadmin-ui');
const camel = (s) => s.replaceAll(/-(\w)/g, (_, c) => c.toUpperCase());
class El {
  constructor(tag = 'div') { this.tagName = tag.toUpperCase(); this.children = []; this.kids = {}; this.dataset = {}; this.attrs = {}; this.parent = null; this.isConnected = true;
    this._t = ''; this._html = ''; this.value = ''; this.clientWidth = 600; this.clientHeight = 500; this.on = {};
    this.style = { setProperty() {}, removeProperty() {} };
    const set = this.cl = new Set();
    this.classList = { add: (...c) => c.forEach((x) => set.add(x)), remove: (...c) => c.forEach((x) => set.delete(x)), contains: (c) => set.has(c), toggle: (c, f) => { const on = f === undefined ? !set.has(c) : !!f; if (on) set.add(c); else set.delete(c); return on; } }; }
  get textContent() { return this._t; } set textContent(v) { this._t = String(v); }
  get innerHTML() { return this._html; }
  set innerHTML(h) { this._html = String(h); const off = (e) => { e.isConnected = false; Object.values(e.kids).forEach(off); }; Object.values(this.kids).forEach(off); this.children = []; this.kids = {}; this.box = null;
    const m = /class="rowsel" data-sel="([^"]*)"/.exec(h); // a key row's checkbox
    if (m) { this.box = new El('input'); this.box.classList.add('rowsel'); this.box.dataset.sel = m[1]; this.box.checked = / checked>/.test(h); this.kids['.rowsel'] = this.box; } }
  setAttribute(k, v) { this.attrs[k] = String(v); if (k.startsWith('data-')) this.dataset[camel(k.slice(5))] = String(v); }
  getAttribute(k) { return this.attrs[k] ?? null; } removeAttribute(k) { delete this.attrs[k]; }
  querySelector(s) { return this.kids[s] ??= new El(); } querySelectorAll(s) { return s === 'input[type=number]' ? this.numbers || [] : s.includes('rowsel') || s.includes('data-sel') ? this.children.map((c) => c.box).filter(Boolean) : []; }
  get firstChild() { return this.children[0] || (this.kids[':first'] ??= new El()); } get lastElementChild() { return this.children.at(-1) || (this.kids[':last'] ??= new El()); }
  get childNodes() { return []; } cloneNode() { return { childNodes: [0] }; } // never the same shape: the stand-in always takes the new HTML
  matches() { return !!this.hovered; }
  insertAdjacentHTML() {} closest() { return null; } contains(e) { return !!e && (e === this || [...Object.values(this.kids), ...this.children].some((k) => k.contains(e))); } focus() {} select() {} click() {} blur() {} reset() {} scrollTo() {}
  getBoundingClientRect() { return { top: 0, left: 0, right: 0, bottom: 0, width: 600, height: 500 }; }
  addEventListener(e, f) { (this.on[e] ||= []).push(f); } removeEventListener() {}
  insertBefore(el, ref) { el.remove(); const i = ref ? this.children.indexOf(ref) : -1; if (i < 0) this.children.push(el); else this.children.splice(i, 0, el); el.parent = this; el.isConnected = true; }
  append(...els) { els.forEach((e) => this.insertBefore(e, null)); } replaceChildren(...els) { this.children = []; this.append(...els); }
  remove() { if (this.parent) { const i = this.parent.children.indexOf(this); if (i >= 0) this.parent.children.splice(i, 1); this.parent = null; } this.isConnected = false; }
}
const tick = async (n = 6) => { for (let i = 0; i < n; i++) await new Promise((r) => { setImmediate(r); }); };
// handler(method, path, body) returns { status, json } or a promise of it; throwing means the network failed.
function page(handler, { hash = '' } = {}) {
  const on = {}, wOn = {}, calls = [], roots = new Map(), intervals = [], delays = [];
  let reloads = 0;
  const get = (s) => { if (!roots.has(s)) roots.set(s, new El()); return roots.get(s); };
  get('#modal').classList.add('hidden');
  const document = { documentElement: new El('html'), body: new El('body'), hidden: false, title: 'Overview · X', activeElement: new El('button'),
    querySelector: (s) => { const m = /data-sel="([^"]*)"/.exec(s); return m ? get('#keysBody').children.map((c) => c.box).find((b) => b && b.dataset.sel === m[1]) || null : get(s); },
    querySelectorAll: (s) => (s === '.view, #drawer' ? ['#v-keys', '#v-settings', '#drawer'].map(get) : s.includes('rowsel') || s.includes('data-sel') ? get('#keysBody').querySelectorAll(s) : []), getElementById: (i) => get('#' + i), createElement: (t) => new El(t), addEventListener: (e, f) => (on[e] ||= []).push(f) };
  const window = { addEventListener: (e, f) => (wOn[e] ||= []).push(f), KSBackdrop: { setPro() {}, extra: [], own: null, current: 'engraving', allowVideo: false, paused: false } };
  // Short waits are cut to 5 ms. Long ones (a toast going away) never end, or a slow machine would miss the toast.
  const quiet = (f, ms) => { delays.push(ms || 0); const h = setTimeout(f, ms >= 1000 ? 60_000 : Math.min(ms || 0, 5)); h.unref(); return h; };
  const box = { window, document, location: { hash, reload: () => { reloads++; } }, navigator: { language: 'en' }, localStorage: { getItem: () => null, setItem() {} }, console,
    matchMedia: () => ({ matches: true, addEventListener() {} }), setTimeout: quiet, clearTimeout, setInterval: (f, ms) => { intervals.push({ f, ms }); return intervals.length; }, clearInterval() {}, requestAnimationFrame: () => 0, cancelAnimationFrame() {},
    performance, CSS: { escape: String }, URL, URLSearchParams, ResizeObserver: class { observe() {} }, FormData: class { constructor(f) { this.v = f.values || {}; } *[Symbol.iterator]() { yield* Object.entries(this.v); } get(k) { return this.v[k] ?? null; } },
    fetch: async (url, o = {}) => { const m = o.method || 'GET', b = o.body && typeof o.body === 'string' ? JSON.parse(o.body) : undefined; calls.push({ m, url, b }); const r = await handler(m, url, b); return { ok: r.status < 400, status: r.status, headers: { get: () => null }, json: async () => structuredClone(r.json) }; } };
  vm.createContext(box);
  for (const f of ['i18n/en.js', 'app.js']) vm.runInContext(fs.readFileSync(path.join(UI, f), 'utf8'), box);
  return { KS: window.KS, S: window.KS.S, $: get, calls, intervals, delays, box, document, El, reloads: () => reloads,
    boot: async () => { on.DOMContentLoaded.forEach((f) => f()); await tick(); },
    fire: async (e, ev) => { (on[e] || []).forEach((f) => f(ev)); await tick(); },
    click: async (action, data = {}) => { const a = new El('button'); Object.assign(a.dataset, { action }, data); a.closest = (s) => (s === '[data-action]' ? a : null); on.click.forEach((f) => f({ target: a, preventDefault() {} })); await tick(); return a; },
    go: async (h) => { box.location.hash = h; wOn.hashchange.forEach((f) => f()); await tick(); } };
}
const NOW = 1_800_000_000;
const overview = () => ({ now: NOW, lockdown: false, keys: { total: 1, active: 1, online: 0, unused: 0, bound: 0, expired: 0, banned: 0 }, activity: { ok24: 0, fail24: 0, ok1h: 0, fail1h: 0 }, failReasons: [], onlineKeys: [], failingKeys: [], server: { uptime: 1, proto: 1, epoch: 1, totalEvents: 0 }, pro: { ok: false } });
const row = (key, x = {}) => ({ key, product: 'app', plan: 'p', kind: 'perpetual', features: [], status: 'active', banned: false, bound: false, uses: 1, last_seen: NOW - 9000, expires: null, created: NOW - 9999, pending_days: null, note: null, email: null, online: false, ...x });
// Default answers; `over` maps "METHOD /path" to a function(body, url).
const server = (over = {}) => async (m, url, b) => {
  const p = url.split('?')[0], f = over[m + ' ' + p]; if (f) return f(b, url);
  const json = { '/admin/api/session': { authed: true, csrf: 'c', role: 'owner', setup: true, idleMinutes: 30 }, '/admin/api/overview': overview(), '/admin/api/activity': { events: [], now: NOW }, '/admin/api/keys': { keys: [row('K-1'), row('K-2'), row('K-3')], now: NOW },
    '/admin/api/catalog': { products: [{ id: 'app', name: 'App', isDefault: true, policies: [] }] } }[p];
  return { status: 200, json: json || { ok: true } };
};
const ok = (json) => ({ status: 200, json });
const gate = () => { let open; const p = new Promise((r) => { open = r; }); return { p, open }; };
const posts = (p, url) => p.calls.filter((c) => c.m === 'POST' && c.url === url);
const send = async (p, form) => { form.onsubmit({ preventDefault() {}, target: form }); await tick(); };
const poll = (p) => p.intervals.find((i) => i.ms === 5000).f();
const toast = (p) => p.$('#toasts').children.at(-1);

async function forms() {
  let slow = gate();
  let p = page(server({ 'POST /admin/api/ips': async () => { await slow.p; return ok({ ok: true, key: row('K-1') }); } }));
  await p.boot();
  await p.click('key-ips', { key: 'K-1' });
  const ips = p.$('#modalCard').querySelector('form'); ips.values = { ips: '3' };
  await send(p, ips);
  await p.fire('keydown', { key: 'Escape', target: p.document.activeElement });
  await p.click('delete', { key: 'K-1' });
  slow.open(); await tick(20);
  check('a dismissed form does not answer the next question', !posts(p, '/admin/api/delete').length && !p.$('#modal').classList.contains('hidden'));
  p.$('#modalCard').querySelector('[data-m=ok]').onclick(); await tick();
  check('a confirmed delete still goes through', posts(p, '/admin/api/delete').length === 1);

  slow = gate();
  p = page(server({ 'POST /admin/api/mint': async () => { await slow.p; return ok({ key: 'K-9', row: row('K-9') }); } }));
  await p.boot();
  await p.click('mint');
  const mint = p.$('#modalCard').querySelector('#mintForm'); mint.values = { product: 'app', policy: '', plan: 'x', days: '' };
  mint.numbers = [{ name: 'days', validity: { badInput: true }, validationMessage: 'Enter a number.' }];
  await send(p, mint);
  check('a mistyped duration is refused, not made a lifetime key', !posts(p, '/admin/api/mint').length && p.$('#modalCard').querySelector('[data-err]').textContent === 'Enter a number.');
  mint.numbers[0].validity = {};
  await send(p, mint); await send(p, mint); slow.open(); await tick();
  check('Enter pressed twice makes one key, and a blank duration is still a lifetime', posts(p, '/admin/api/mint').length === 1 && posts(p, '/admin/api/mint')[0].b.days === null);
  let stopped = 0;
  const held = (tagName) => p.fire('keydown', { key: 'Enter', repeat: true, target: { tagName }, preventDefault() { stopped++; } });
  await held('BUTTON'); await held('TEXTAREA');
  check('a held Enter presses a button once, and still works in a text box', stopped === 1);

  const limits = new p.El('form'); limits.id = 'limitsForm';
  limits.numbers = [{ name: 'ipRetentionDays', validity: { valueMissing: true }, validationMessage: 'Fill this in.' }];
  await p.fire('submit', { target: limits, preventDefault() {} });
  check('a blank limit is not sent', !posts(p, '/admin/api/settings').length && limits.querySelector('[data-err]').textContent === 'Fill this in.');
}

async function lists() {
  let keys = [row('K-1'), row('K-2'), row('K-3')], slow = null;
  const p = page(server({ 'GET /admin/api/keys': async () => { const now = keys; if (slow) await slow.p; return ok({ keys: now, now: NOW }); },
    'POST /admin/api/ban': () => ok({ ok: true, key: row('K-1', { banned: true, status: 'banned' }) }) }), { hash: '#/keys' });
  await p.boot();
  const boxOf = (k) => p.$('#keysBody').children.map((c) => c.box).find((b) => b.dataset.sel === k);
  const all = async () => { const a = p.$('#selAll'); a.id = 'selAll'; a.checked = true; await p.fire('change', { target: a }); };
  await all();
  boxOf('K-2').checked = false; await p.fire('change', { target: boxOf('K-2') });
  check('one key can be left out', p.S.sel.size === 2 && !p.S.sel.has('K-2'));
  await all();
  check('every selected row looks selected', p.S.sel.size === 3 && ['K-1', 'K-2', 'K-3'].every((k) => boxOf(k).checked));
  await p.click('bulk-clear');
  check('Clear unticks the rows', p.S.sel.size === 0 && !boxOf('K-1').checked);

  let draws = 0; const setAttr = p.$('#selAll');
  Object.defineProperty(setAttr, 'indeterminate', { set() { draws++; } });
  await poll(p); await poll(p); await poll(p); await poll(p);
  check('an unchanged list is not drawn again', draws === 0);
  keys = [...keys, row('K-4')]; await poll(p); await poll(p);
  check('a changed list is', draws === 1 && p.$('#keysBody').children.length === 4);
  p.$('#keyQ').on.input[0]({ target: { value: 'K-2' } });
  check('search waits for a pause in the typing', draws === 1 && p.delays.at(-1) === 120);
  await new Promise((r) => { setTimeout(r, 30); });
  check('then filters', p.$('#keysBody').children.length === 1);

  await poll(p); slow = gate(); keys = keys.slice(1).concat(row('K-1', { note: 'old' }));
  const a = poll(p), b = p.S.tick % 2 ? a.then(() => poll(p)) : a; await tick();
  await p.click('ban', { key: 'K-1' });
  p.$('#modalCard').querySelector('[data-m=ok]').onclick(); await tick();
  slow.open(); await b;
  check('a list asked for before a ban does not undo it', p.S.keys.find((k) => k.key === 'K-1').status === 'banned');
}

async function bulk() {
  const keys = Array.from({ length: 2500 }, (_, i) => row('K-' + i));
  let broken = false;
  const p = page(server({ 'GET /admin/api/keys': () => ok({ keys, now: NOW }), 'POST /admin/api/bulk': (b) => (broken && b.keys[0] === 'K-1000' ? { status: 500, json: { error: 'disk full' } } : ok({ ok: b.keys.length - 1, failed: [{}] })) }), { hash: '#/keys' });
  await p.boot();
  const go = async () => { keys.forEach((k) => p.S.sel.add(k.key)); await p.click('bulk', { bulk: 'ban' }); p.$('#modalCard').querySelector('[data-m=ok]').onclick(); await tick(30); };
  await go();
  const sent = posts(p, '/admin/api/bulk').map((c) => c.b.keys);
  check('2,500 keys go in batches of at most 1,000, each key once', sent.map((s) => s.length).join() === '1000,1000,500' && new Set(sent.flat()).size === 2500);
  check('with one combined result', toast(p).innerHTML.includes('2497 done, 3 skipped') && toast(p).className === 'toast');
  broken = true; await go();
  check('a failed batch stops the rest and says how far it got', posts(p, '/admin/api/bulk').length === 5 && toast(p).innerHTML.includes('999 of 2500 done. disk full') && toast(p).className === 'toast error');
  check('and leaves only the unfinished keys selected', p.S.sel.size === 1500 && !p.S.sel.has('K-999') && p.S.sel.has('K-1000'));
}

async function polling() {
  const e = { ts: NOW, event: 'heartbeat_ok', ip: '192.0.2.1', detail: null };
  const key = { ...row('K-1'), machines: [], distinctHwids: [], distinctIps: [], metadata: {}, max_ips: 0, max_machines: 1, now: NOW, events: [e, e] };
  let slow = null, ov = overview();
  const p = page(server({ 'GET /admin/api/key': () => ok(key), 'GET /admin/api/overview': () => ok(ov),
    'GET /admin/api/activity': async (_b, url) => { if (slow) await slow.p; return ok({ events: slow && Number(url.split('since=')[1]) < 7 ? [{ id: 7, ts: NOW, event: 'license_ok', key: 'K-1' }] : [] }); } }), { hash: '#/keys/K-1' });
  await p.boot();
  for (let i = 0; i < 8; i++) await poll(p);
  check('two equal events stay two rows', p.$('#dEvents').children.length === 2);
  slow = gate();
  const a = poll(p), b = poll(p); await tick(); slow.open(); await a; await b;
  check('two polls at once do not list an event twice', p.S.feed.filter((x) => x.id === 7).length === 1);

  ov = { ...overview(), users30d: Array.from({ length: 30 }, (_, n) => ({ day: NOW - n * 86_400, total: n, active: 1, added: 1 })) };
  await p.go('#/overview'); await poll(p);
  let redrawn = 0, svg = p.$('#uSvg').innerHTML;
  Object.defineProperty(p.$('#uSvg'), 'innerHTML', { get: () => svg, set(v) { svg = v; redrawn++; } });
  await poll(p);
  check('an unchanged chart keeps its crosshair', svg.includes('uCross') && redrawn === 0);

  p.S.built.settings = true; await p.go('#/settings'); // its markup needs a real page
  ov = { ...ov, lockdown: true }; await poll(p);
  check('the lockdown switch follows a change made elsewhere', p.$('#lockSwitch').classList.contains('on'));
}

async function logPage() {
  const ev = (id, x = {}) => ({ id, ts: NOW - 100 + id, event: 'license_ok', key: 'K-1', hwid: 'PC', ip: '192.0.2.1', detail: 'pro', product: 'app', ...x });
  let logs = [ev(3), ev(2)], slow = null, late = null, down = false, now = NOW;
  const asked = [], p = page(server({ 'GET /admin/api/logs': async (_b, url) => {
    const q = new URLSearchParams(url.split('?')[1]); asked.push(q); if (down) throw new TypeError('down');
    const found = q.get('type') === 'fail' ? [ev(1, { event: 'license_fail' })] : logs; if (slow && q.get('type') !== 'fail') await slow.p; if (late && q.get('before')) await late.p;
    return ok(q.get('before') ? { logs: [ev(1)], more: false, now } : { logs: found, more: true, now }); } }), { hash: '#/logs' });
  await p.boot();
  const shown = () => p.S.logs.map((l) => l.id).join(), poll3 = async () => { for (let i = 0; i < 3; i++) await poll(p); };
  check('the log page loads with check-ins hidden', shown() === '3,2' && asked[0].get('checkins') === '0');
  await p.click('log-older');
  check('older events are added under the list', shown() === '3,2,1' && asked.at(-1).get('before') === `${NOW - 98}.2` && !p.S.logMore);
  p.S.logOpen.add(2); logs = [ev(4), ev(3), ev(2)]; await poll3();
  check('new events wait while one is open', shown() === '3,2,1' && p.S.logNew === 1 && !p.$('#logNew').classList.contains('hidden'));
  p.S.logOpen.clear(); await poll3();
  check('and join the list otherwise', shown() === '4,3,2,1' && p.S.logNew === 0);
  slow = gate(); const old = p.click('log-clear'); await tick();
  const b = new p.El('button'); b.dataset.logf = 'fail'; b.closest = (s) => (s === '[data-logf]' ? b : null);
  await p.fire('click', { target: b, preventDefault() {} }); slow.open(); await old; await tick(20);
  check('a slow answer to an older filter is dropped', shown() === '1' && p.S.logs[0].event === 'license_fail');
  down = true; await p.click('log-clear'); const n = asked.length; await p.click('log-older');
  check('older events are not added under rows of the old filter', asked.length === n);
  down = false; await poll3();
  check('a filter that could not load replaces the rows once the server is back', shown() === '4,3,2');
  late = gate(); const older = p.click('log-older'); await tick(); logs = [ev(9), ev(8)]; await poll3(); late.open(); await older; await tick(20);
  check('older events of a list that was replaced meanwhile are dropped', shown() === '9,8' && p.S.logMore);
  logs = [ev(4), ev(3), ev(2)]; await p.click('log-clear'); p.S.logOpen.add(2); p.S.logRange = '98'; now = NOW + 1; logs = [ev(4), ev(3)]; await poll3();
  check('events older than the time range leave the list, open or not', shown() === '4,3' && !p.S.logOpen.size && !p.S.logMore);
}

async function refreshing() {
  let keys = [row('K-1', { last_seen: NOW - 10 }), row('K-2', { last_seen: NOW - 20 })], away = true, blocks = 0;
  const p = page(server({ 'GET /admin/api/keys': () => ok({ keys, now: NOW }), 'GET /admin/api/blocklist': () => { if (away) throw new Error('down'); blocks++; return ok({ blocklist: [], now: NOW }); } }), { hash: '#/keys' });
  await p.boot();
  const body = p.$('#keysBody'), order = () => body.children.map((c) => c.dataset.id).join(), poll2 = async () => { await poll(p); await tick(); await poll(p); await tick(); };
  check('the newest key is first', order() === 'K-1,K-2');
  body.hovered = true; keys = [row('K-1', { last_seen: NOW - 10 }), row('K-2', { last_seen: NOW - 1 }), row('K-3', { last_seen: NOW })]; await poll2();
  check('keys keep their places under the pointer', order() === 'K-1,K-2,K-3');
  body.hovered = false; await poll2();
  check('and are sorted once it has left', order() === 'K-3,K-2,K-1');
  const asked = () => p.calls.filter((c) => c.url === '/admin/api/overview').length, before = asked();
  await p.KS.post('/admin/api/ban', { key: 'K-1' }); await tick();
  check('the counts are fetched right after a change', asked() === before + 1);
  await p.go('#/blocklist'); const none = blocks; away = false; await poll(p); await tick(20);
  check('a page that could not load is loaded once the server is back', none === 0 && blocks === 1);
  await poll(p); await tick(20);
  check('and only once', blocks === 1);
}

async function signOut() {
  let down = true;
  const p = page(server({ 'POST /admin/api/auth/logout': () => { if (down) throw new TypeError('down'); return ok({ ok: true }); } }), { hash: '#/keys/%' });
  await p.boot();
  check('a broken link still opens the panel', !p.$('#app').classList.contains('hidden') && p.S.view === 'keys');
  await p.click('logout');
  check('a failed sign-out is reported, not shown as done', p.S.csrf === 'c' && p.reloads() === 0 && toast(p).className === 'toast error');
  down = false; await p.click('logout');
  check('signing out reloads the page', p.S.csrf === null && p.reloads() === 1);

  let ended = false; const slow = gate();
  const signed = { status: 401, json: { error: 'signed out' } };
  const q = page(server({ 'GET /admin/api/overview': () => (ended ? signed : ok(overview())), 'GET /admin/api/logs': async () => { await slow.p; return ok({ logs: [{ id: 1, ts: NOW, event: 'license_ok', key: 'K-1' }], now: NOW }); } }), { hash: '#/keys' });
  await q.boot();
  q.S.sel.add('K-1'); await q.go('#/logs'); ended = true; await poll(q); slow.open(); await tick();
  check('an expired session leaves no license data in the page', !q.S.keys.length && !q.S.logs.length && !q.S.sel.size && !q.S.ov && q.$('#v-keys').innerHTML === '' && q.$('#drawer').innerHTML === '');
  check('and says why', q.$('#authLead').textContent === q.KS.t('auth.ended', { n: 30 }) && q.reloads() === 0);
}

async function team() {
  const p = page(server());
  await p.boot();
  const press = async (on) => { const a = new p.El('button'); Object.assign(a.dataset, { action: 'team-user-disable', name: 'sam', on }); a.closest = (s) => (s.includes('data-action') ? a : null); await p.fire('click', { target: a }); };
  const sent = () => posts(p, '/admin/api/team/user-disable');
  await press('false');
  check('enabling a login asks for the password first', sent().length === 0 && p.$('#modalCard').innerHTML.includes('name="password"'));
  const f = p.$('#modalCard').querySelector('form'); f.values = { password: 'pw' };
  await send(p, f);
  check('and sends it', sent().length === 1 && sent()[0].b.password === 'pw' && sent()[0].b.on === false);
  await press('true');
  check('disabling one does not ask', sent().length === 2 && sent()[1].b.on === true);
}

async function lemonSqueezy() {
  const ls = { on: false, hideBuyer: false, lastUsed: null }, evil = '<img src=x>', id = '3f1c0f0e-0000-4000-8000-000000000001';
  const machines = [{ hwid: 'ls:' + id, first_seen: NOW, last_seen: null, ls_name: evil }, { hwid: 'ls:' + id, first_seen: NOW, last_seen: null }, { hwid: 'REAL-PC', first_seen: NOW, last_seen: NOW }, { hwid: 'ls:workstation', first_seen: NOW, last_seen: NOW }];
  const p = page(server({ 'GET /admin/api/catalog': () => ok({ products: [{ id: 'app', name: evil, policies: [], ls }] }),
    'POST /admin/api/product-ls': ({ product: _p, ...set }) => ok({ ok: true, ls: Object.assign(ls, set) }),
    'GET /admin/api/key': () => ok({ ...row('K-1'), machines, bound_hwid: machines[0].hwid, max_machines: 3, distinctHwids: [], distinctIps: [], events: [], now: NOW }) }), { hash: '#/apps' });
  await p.boot();
  const html = () => p.$('#appList').innerHTML;
  check('an app with the addresses off shows the warning and no address', /not signed/.test(html()) && !html().includes('/ls/app') && !html().includes('<img'));
  const flip = async (name, pressed) => { const b = new p.El('button'); Object.assign(b.dataset, { action: 'ls-set', product: 'app', name }); b.attrs['aria-pressed'] = pressed; b.closest = (s) => (s === '[data-action]' ? b : null); await p.fire('click', { target: b, preventDefault() {} }); };
  await flip('on', 'false');
  check('turning them on shows the address to copy', posts(p, '/admin/api/product-ls')[0].b.on === true && html().includes('data-text="/ls/app"') && html().includes('Last used: never'));
  await flip('buyer', 'true');
  check('switching the buyer details off hides them', JSON.stringify(posts(p, '/admin/api/product-ls')[1].b) === '{"product":"app","hideBuyer":true}' && /data-name="buyer" aria-pressed="false"/.test(html()));
  await p.go('#/keys/K-1');
  const list = p.$('#dMachines').innerHTML.split('class="machine"').slice(1);
  check('an old activation is listed by its name, with a tag', list.length === 4 && list[0].includes('>&lt;img src=x&gt; <span class="tag">Lemon Squeezy') && list[0].includes(`data-hwid="ls:${id}"`));
  check('without a name it shows its id, and a real computer looks as before', list[1].includes(`>${id} <span class="tag">`) && list[2].includes('>REAL-PC</span>') && !list[2].includes('class="tag"'));
  check('a computer that calls itself "ls:..." keeps its full name, without a tag', list[3].includes('>ls:workstation</span>') && !list[3].includes('class="tag"'));
}

// The glass sampler in backdrop.js: how soon it looks at the picture again.
function sampler({ hidden, opaque }) {
  const delays = []; let next = null;
  const ctx = { clearRect() {}, drawImage() {}, getImageData: () => ({ data: [9, 9, 9, opaque ? 255 : 0] }) };
  const node = () => ({ style: { setProperty() {}, removeProperty() {} }, dataset: {}, append() {}, remove() {}, getContext: () => ctx, querySelector: (s) => (s === 'video' ? null : { tagName: 'CANVAS', width: 9 }) });
  const document = { documentElement: Object.assign(node(), { dataset: { bg: 'engraving' } }), getElementById: node, createElement: node, addEventListener() {}, hidden };
  const window = {};
  vm.runInNewContext(fs.readFileSync(path.join(UI, 'backdrop.js'), 'utf8'), { document, window, localStorage: { getItem: () => null, setItem() {} }, matchMedia: () => ({ matches: false, addEventListener() {} }),
    indexedDB: { open: () => ({}) }, setTimeout: (f, ms) => { delays.push(ms); next = f; return 1; }, clearTimeout() {}, console });
  window.KSBackdrop.add({ id: 'waves', mount() {} }); window.KSBackdrop.set('waves');
  for (let i = 0; i < 40; i++) next();
  return delays;
}

async function main() {
  await forms(); await lists(); await bulk(); await polling(); await logPage(); await refreshing(); await signOut(); await team(); await lemonSqueezy();
  check('a hidden tab is sampled slowly', sampler({ hidden: true, opaque: true }).every((ms) => ms === 2000));
  const blank = sampler({ hidden: false, opaque: false });
  check('a picture that never shows is tried quickly, then slowly', blank[0] === 150 && blank.at(-1) === 2000);
  done();
}
main().catch((e) => { console.error(e); process.exit(1); });
