'use strict';
// Importing keys from another service (src/import-keys.js, `admin import`), and keys typed in other
// capitals than they are stored in.
const { dir, check, done, post } = require('./_tmpenv'); // must load first: throwaway DB + keys
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { server } = require('../src/server');
const cfg = require('../src/config');
const db = require('../src/db');
const { setClock } = require('../src/licensing');
const kc = require('../src/crypto');
const ops = require('../src/admin-ops');
const webhooks = require('../src/webhooks');
const { fetchLemonSqueezy, readFile, importKeys } = require('../src/import-keys');
const store = require('../src/ls-store');
const { Keystamp } = require('../sdk/js');

const KEYS = 'SELECT COUNT(*) c FROM keys', count = () => db.q(KEYS).get().c;
const problem = (fn) => { try { fn(); return ''; } catch (e) { return e.message; } };
const failure = (promise) => promise.then(() => '', (e) => e.message);
let nextId = 1;
// A license key as the Lemon Squeezy API returns it.
const lemon = (attributes = {}) => ({ type: 'license-keys', id: String(nextId++), attributes: {
  store_id: 1, customer_id: 2, order_id: 77, order_item_id: 3, product_id: 10, user_name: 'Jo Doe', user_email: 'jo@example.com', key: crypto.randomUUID(),
  key_short: 'XXXX-0', activation_limit: 5, instances_count: 0, disabled: 0, status: 'inactive', status_formatted: 'Inactive', expires_at: null,
  created_at: '2026-05-24T14:15:07.000000Z', updated_at: '2026-05-24T14:15:07.000000Z', ...attributes } });
const reply = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
// An activation of `key`, and the order item every lemon() was bought as.
const instance = (key, attributes = {}) => ({ type: 'license-key-instances', id: String(nextId++), attributes: { license_key_id: Number(key.id), identifier: crypto.randomUUID(), name: 'Jo-PC', created_at: '2026-05-25T00:00:00.000000Z', ...attributes } });
const orderItem = (id = 3, attributes = {}) => ({ type: 'order-items', id: String(id), attributes: { order_id: 77, product_id: 10, variant_id: 20, product_name: 'Lemonade', variant_name: 'Citrus', ...attributes } });
// The importer reads three lists. only() answers the two others with an empty page.
const only = (send) => async (url, o) => (url.includes('/license-keys?') ? send(url, o) : reply({ meta: { page: { lastPage: 1, total: 0 } }, data: [] }));
const json = (...items) => JSON.stringify({ meta: {}, data: items });

async function reading() {
  console.log('reading from the API');
  const all = Array.from({ length: 5 }, () => lemon()), asked = [], slept = [];
  let busy = 2;
  const send = async (url, o) => {
    asked.push([url, o.headers.authorization, o.redirect, o.headers['content-type']]);
    const page = Number(/number\]=(\d+)/.exec(url)[1]);
    if (page === 2 && busy-- > 0) return reply({}, 429);
    // Page 2 repeats a key, as happens when a sale moves the list while it is read. `next` is a trap.
    return reply({ meta: { page: { lastPage: 3 } }, links: { next: 'https://evil.example/' }, data: [all.slice(0, 2), all.slice(1, 4), all.slice(4)][page - 1] });
  };
  const got = await fetchLemonSqueezy('SECRET', { send: only(send), sleep: async (s) => { slept.push(s); } });
  check('every page is read, and a key seen twice counts once', got.length === 5 && got.every((r, i) => r.key === all[i].attributes.key));
  check('too many requests: it waits and tries again', slept.join() === '1,5' && asked.length === 5);
  check('the API key only ever goes to Lemon Squeezy', asked.every(([u, auth, redirect]) => u.startsWith('https://api.lemonsqueezy.com/v1/license-keys?') && auth === 'Bearer SECRET' && redirect === 'error'));
  check('it sends the content type Lemon Squeezy asks for', asked.every((a) => a[3] === 'application/vnd.api+json'));
  const refused = await failure(fetchLemonSqueezy('SECRET', { send: async () => reply({}, 401) }));
  check('a refused API key is explained, without repeating it', /refused the API key/.test(refused) && !refused.includes('SECRET'));
  check('it gives up after a while', /\(500\)/.test(await failure(fetchLemonSqueezy('x', { send: async () => reply({}, 500), sleep: async () => {} }))));
  check('no connection, or a reply that is cut off: it tries again, then says so', /could not be reached/.test(await failure(fetchLemonSqueezy('x', { send: async () => { throw new TypeError('fetch failed'); }, sleep: async () => {} })))
    && (await fetchLemonSqueezy('x', { sleep: async () => {}, send: only(((n) => async () => (n++ ? reply({ meta: { page: { lastPage: 1, total: 1 } }, data: [all[0]] }) : { ok: true, status: 200, json: async () => JSON.parse('{"data":[') }))(0)) })).length === 1);
  check('a list that is shorter than its total is refused', /has 6 keys but sent 5/.test(await failure(fetchLemonSqueezy('x', { send: async () => reply({ meta: { page: { lastPage: 1, total: 6 } }, data: all }) }))));
  // The list changes after page 1 is read: `then` is what page 2 sees.
  const moving = (then) => { const lists = [all, then]; return failure(fetchLemonSqueezy('x', { send: only(async (url) => {
    const n = Number(/number\]=(\d+)/.exec(url)[1]), list = lists[n - 1];
    return reply({ meta: { page: { lastPage: 2, total: list.length } }, data: list.slice((n - 1) * 3, n * 3) });
  }) })); };
  check('a sale while reading does not stop the import', await moving([lemon(), ...all]) === '');
  check('a key removed while reading hides another one, so the list is refused', /has 5 keys but sent 4/.test(await moving(all.slice(1))));
  let sent = 0;
  const odd = await failure(fetchLemonSqueezy('SECRET\u2026KEY', { send: async () => { sent++; return reply({}); } }));
  check('an API key with an impossible character is refused before anything is sent, without repeating it', /Copy it again/.test(odd) && !odd.includes('SECRET') && sent === 0);
  check('an answer that is never readable is not called a lost connection', /could not be read/.test(await failure(fetchLemonSqueezy('x', { send: async () => ({ ok: true, status: 200, json: async () => JSON.parse('<html>') }), sleep: async () => {} }))));
  for (const [name, body] of [['no page count', { data: [] }], ['no list', { meta: { page: { lastPage: 1 } } }], ['null', null]]) {
    check(`an unknown answer is refused: ${name}`, /does not understand/.test(await failure(fetchLemonSqueezy('x', { send: async () => reply(body) }))));
  }

  console.log('reading files');
  const [a, b] = [lemon(), lemon()];
  for (const [name, text] of [['one reply', json(a, b)], ['a list of replies', JSON.stringify([{ data: [a] }, { data: [b] }])], ['a list of keys', JSON.stringify([a, b])], ['plain objects', JSON.stringify([a.attributes, b.attributes])]]) {
    const r = readFile(text);
    check(`JSON: ${name}`, r.length === 2 && r[1].key === b.attributes.key && r[1].limit === 5 && r[1].expires === null && r[1].email === 'jo@example.com');
  }
  const k = crypto.randomUUID();
  const csv = readFile(`\uFEFFLicense Key;Status;Activation Limit;Expires At;Customer Email\r\n${k};active;3;2027-03-31;"Doe; ""Jo"" <jo@example.com>"\r\n\r\n`);
  check('CSV: byte mark, semicolons, quotes, Windows lines and an empty line', csv.length === 1 && csv[0].key === k && csv[0].limit === '3' && csv[0].expires === '2027-03-31' && csv[0].email === 'Doe; "Jo" <jo@example.com>');
  check('CSV: a space before a quote is not part of the key', readFile(`email, key\nx, "${k}"`)[0].key === k);
  check('CSV: a disabled column counts', readFile(`key,disabled\n${k},true`)[0].disabled === 'true');
  check('a file with one page of several is refused', /has 1 of 250 keys/.test(problem(() => readFile(JSON.stringify({ meta: { page: { total: 250 } }, data: [a] })))));
  check('two columns that could both be the end date or the key are refused, not guessed', ['key,limit,expires,expires_at\nx,1,,2026-01-01', 'license,license_key\nBasic,x', 'key,Key\nx,y'].every((t) => /more than one column/.test(problem(() => readFile(t)))));
  check('CSV without a key column is refused', /header line/.test(problem(() => readFile('a,b\n1,2'))));
  check('a CSV cut off inside a quote is refused', /cut off/.test(problem(() => readFile('key,email\nx,"abc'))));
  check('broken JSON is refused', /not valid JSON/.test(problem(() => readFile('{"data":['))));
}

async function threeLists() {
  console.log('reading order items and activations');
  const keys = Array.from({ length: 3 }, () => lemon()), [a, b, c] = keys;
  const pcs = [instance(a), instance(a, { name: 'x'.repeat(300) + '\u{1F600}', created_at: 'odd' }), instance(b, { name: '\u0007Jo\n\u001b[31m\u009fPC' }), instance({ id: 999_999 })];
  const asked = [], pages = [];
  // `then` is what each page after the first sees of that list.
  const shop = (lists, then = {}) => async (url, o) => {
    asked.push([url, o]);
    const [, type, n] = /^https:\/\/api\.lemonsqueezy\.com\/v1\/([a-z-]+)\?page\[number\]=(\d+)&page\[size\]=100$/.exec(url);
    const list = (n > 1 && then[type]) || lists[type];
    return reply({ meta: { page: { lastPage: Math.max(1, Math.ceil(list.length / 2)), total: list.length } }, links: { next: 'https://evil.example/' }, data: list.slice((n - 1) * 2, n * 2) });
  };
  const lists = { 'license-keys': keys, 'order-items': [orderItem(9), orderItem(8), orderItem()], 'license-key-instances': pcs };
  const got = await fetchLemonSqueezy('SECRET', { send: shop(lists), onPage: (n, of, what) => pages.push(`${what} ${n}/${of}`) });
  check('keys, then order items, then activations, every page', pages.join() === 'keys 1/2,keys 2/2,order items 1/2,order items 2/2,activations 1/2,activations 2/2');
  check('the API key goes to Lemon Squeezy only, for all three', asked.length === 6 && asked.every(([u, o]) => u.startsWith('https://api.lemonsqueezy.com/v1/') && !u.includes('SECRET') && o.redirect === 'error' && o.headers.authorization === 'Bearer SECRET') && !JSON.stringify(got).includes('SECRET'));
  check('a key carries its number and what was bought', got[0].id === Number(a.id) && JSON.stringify(got[0].meta) === JSON.stringify({ store_id: 1, order_id: 77, order_item_id: 3, product_id: 10,
    product_name: 'Lemonade', variant_id: 20, variant_name: 'Citrus', customer_id: 2, customer_name: 'Jo Doe', created: Date.parse('2026-05-24T14:15:07Z') / 1000 }));
  check('each activation is with its key, and one of an unknown key is left out', got.map((r) => r.activations.length).join() === '2,1,0' && got[0].activations[0].id === pcs[0].attributes.identifier && got[0].activations[0].created === Date.parse('2026-05-25T00:00:00Z') / 1000);
  check('names lose control characters and end at 255; an odd date is left out', got[1].activations[0].name === 'Jo[31mPC' && got[0].activations[1].name === 'x'.repeat(255) && got[0].activations[1].created === null);
  const without = await fetchLemonSqueezy('x', { send: shop({ ...lists, 'order-items': [] }) });
  check('an order item that is not in its list: the rest is still known', !('product_name' in without[0].meta) && !('variant_id' in without[0].meta) && without[0].meta.product_id === 10);
  for (const [type, what] of [['license-keys', 'keys'], ['order-items', 'order items'], ['license-key-instances', 'activations']]) {
    const list = lists[type], fresh = type === 'license-keys' ? lemon() : type === 'order-items' ? orderItem(10) : instance(c);
    const run = (then) => failure(fetchLemonSqueezy('SECRET', { send: shop(lists, { [type]: then }) }));
    check(`${what}: one added while reading is fine`, await run([fresh, ...list]) === '');
    const m = await run(list.slice(1));
    check(`${what}: one removed while reading is refused`, m.includes(`has ${list.length} ${what} but sent ${list.length - 1}`) && !m.includes('SECRET'));
  }
  check('an activation without a key number is refused', /which key/.test(await failure(fetchLemonSqueezy('x', { send: shop({ ...lists, 'license-key-instances': [instance(a, { license_key_id: null })] }) }))));

  const page = (total, ...data) => ({ meta: { page: { total } }, data });
  for (const [name, v] of [['one list', [...keys, orderItem(), ...pcs]], ['a list of replies', [page(3, ...keys), page(1, orderItem()), page(4, ...pcs.slice(0, 2)), page(4, ...pcs.slice(2))]]]) {
    const r = readFile(JSON.stringify(v));
    check(`a file with all three: ${name}`, r.map((x) => x.activations.length).join() === '2,1,0' && r[2].meta.variant_name === 'Citrus');
  }
  check('a file with some of the activations or order items is refused', /has 2 of 4 activations/.test(problem(() => readFile(JSON.stringify([page(3, ...keys), page(4, ...pcs.slice(0, 2))]))))
    && /has 1 of 2 order items/.test(problem(() => readFile(JSON.stringify([page(3, ...keys), page(2, orderItem())])))));
  check('one page saved twice does not hide another that is missing', /has 2 of 4 activations/.test(problem(() => readFile(JSON.stringify([page(3, ...keys), page(4, ...pcs.slice(0, 2)), page(4, ...pcs.slice(0, 2))]))))
    && /has 1 of 2 order items/.test(problem(() => { const o = orderItem(); readFile(JSON.stringify([page(3, ...keys), page(2, o), page(2, o)])); })));
  check('without activations in the file, or a key number, nothing is known about them', readFile(json(a))[0].activations === null && readFile(JSON.stringify([a.attributes, pcs[2]]))[0].activations === null && readFile('key\nx')[0].activations === null);
}

function activations() {
  console.log('activations');
  const p = db.createProduct({ id: 'moved' });
  db.createPolicy('moved', { name: 'idle', machineTimeoutDays: 30 });
  const load = (items, o) => importKeys(db.getProduct('moved'), readFile(json(...items)), { via: 'test', ...o });
  const hwids = (k) => db.machinesOf(k.attributes.key).map((m) => m.hwid).sort().join(), ls = (...pcs) => pcs.map((x) => 'ls:' + x.attributes.identifier).sort().join();
  const writes = () => db.q('SELECT total_changes() n').get().n;
  const still = (r) => r.changed + r.added + r.activationsAdded + r.activationsRemoved === 0;
  const now = db.now(), k = lemon({ activation_limit: 1, instances_count: 3, status: 'active' }), other = lemon();
  const [a, b, c, d] = Array.from({ length: 4 }, () => instance(k)), item = orderItem(), far = instance(other);
  a.attributes.identifier = a.attributes.identifier.toUpperCase();
  const lower = a.attributes.identifier.toLowerCase(), all = [k, other, item, a, b, c, far];

  let n = writes();
  const dry = load(all, { dryRun: true });
  check('a dry run counts the activations and writes nothing', dry.activations === 4 && dry.activationsAdded === 4 && dry.active === 0 && writes() === n);
  check('the real run gives the same numbers', JSON.stringify(load(all)) === JSON.stringify(dry));
  a.attributes.identifier = lower;
  const row = db.getKey(k.attributes.key), pc = db.q('SELECT * FROM machines WHERE key = ?').get(row.key);
  check('a key over its limit keeps every activation', hwids(k) === ls(a, b, c) && db.seatLimit(row) === 1);
  check('they are new here, but keep their name and date', pc.first_seen >= now && pc.last_seen === null && pc.ls_name === 'Jo-PC' && pc.ls_created === Date.parse('2026-05-25T00:00:00Z') / 1000);
  check('the key keeps its number and details, and the product gets its own', row.ls_id === Number(k.id) && store.metaOf(row).customer_name === 'Jo Doe'
    && db.getProduct(p.id).ls_meta === JSON.stringify({ store_id: 1, product_id: 10, product_name: 'Lemonade', variant_id: 20, variant_name: 'Citrus' }));
  db.q('UPDATE keys SET email = NULL WHERE key = ?').run(row.key); // first imported from a file without it
  check('update fills in a missing email', still(load(all)) === false && load(all, { update: true }).changed === 1 && db.getKey(row.key).email === 'jo@example.com');
  n = writes();
  check('a second run changes nothing, with and without update', still(load(all)) && still(load(all, { update: true })) && writes() === n);
  check('a list without activations or order items changes nothing: they are unknown, not gone', still(load([k, other], { update: true })) && still(importKeys(db.getProduct('moved'), readFile(`key,limit,expires\n${row.key},1,`), { update: true })) && writes() === n);

  db.q('UPDATE machines SET last_seen = ? WHERE hwid = ?').run(now, ls(b)); // this one has reached Keystamp
  db.releaseMachine(row.key, ls(a));
  const later = [k, other, item, a, d]; // b, c and far are gone there, d is new
  let r = load(later);
  check('without update they are reported and left alone', r.changed === 2 && r.activationsAdded + r.activationsRemoved === 0 && r.activationsEnded === 1 && hwids(k) === ls(b, c));
  n = writes();
  const plan = load(later, { update: true, dryRun: true });
  check('a dry run with update writes nothing', writes() === n && hwids(k) === ls(b, c));
  r = load(later, { update: true });
  check('update adds a new one and removes one never seen here; not one that reached Keystamp', JSON.stringify(r) === JSON.stringify(plan) && r.activationsAdded === 1 && r.activationsRemoved === 2 && hwids(k) === ls(b, d) && hwids(other) === '');
  check('one that ended here never comes back', r.activationsEnded === 1 && still(load(later, { update: true })) && !hwids(k).includes(lower));
  check('one that was removed may come back', load([...later, c], { update: true }).activationsAdded === 1 && hwids(k) === ls(b, c, d));
  db.resetHwid(row.key);
  check('nor does any after a full reset', load([...later, c], { update: true }).activationsEnded === 3 && hwids(k) === '');

  const early = lemon(), e = instance(early);
  importKeys(db.getProduct('moved'), readFile(`key,limit,expires\n${early.attributes.key},5,`), {}); // as an older Keystamp imported it
  check('keys imported before this are filled in by update only', load([early, item, e]).changed === 1 && db.getKey(early.attributes.key).ls_id === null
    && load([early, item, e], { update: true }).changed === 1 && db.getKey(early.attributes.key).ls_id === Number(early.id) && hwids(early) === ls(e) && still(load([early, item, e], { update: true })));

  const idle = lemon(), i = instance(idle), used = instance(idle);
  load([idle, i, used], { policy: 'idle' });
  db.q('UPDATE machines SET first_seen = ?, last_seen = CASE hwid WHEN ? THEN ? END WHERE key = ?').run(now - 99, ls(used), now - 99, idle.attributes.key);
  r = load([idle, i, used], { update: true });
  const seen = Object.fromEntries(db.machinesOf(idle.attributes.key).map((m) => [m.hwid, m.first_seen]));
  check('with a machine timeout, one still active there counts from now, and that is no change', still(r) && seen[ls(i)] >= now && seen[ls(used)] === now - 99);

  const left = count(), good = lemon(), fine = instance(good), bad = lemon();
  const refused = (name, re, ...pcs) => { n = writes(); const m = problem(() => load([good, bad, fine, ...pcs])); check(`refused, with nothing imported: ${name}`, re.test(m) && /^key 2/.test(m) && count() === left && writes() === n); };
  refused('an activation id that is not a UUID', /not a UUID/, instance(bad, { identifier: 'PC-1' }));
  refused('the same activation twice', /twice/, instance(bad, { identifier: fine.attributes.identifier.toUpperCase() }));
  refused('an activation of another key here', /another key/, instance(bad, { identifier: e.attributes.identifier }));
}

async function importing() {
  const p = db.createProduct({ id: 'app' });
  db.createProduct({ id: 'other' });
  db.createPolicy('app', { name: 'pro', kind: 'subscription', days: 30, maxMachines: 1, features: ['export'], offlineDays: 14, expiryStart: 'first_use' });
  webhooks.add('https://example.com/hook', null);
  const load = (items, o) => importKeys(p, readFile(json(...items)), { via: 'test', ...o });
  const now = db.now(), next = new Date((now + 40 * 86_400) * 1000).toISOString();

  console.log('importing');
  const forever = lemon({ activation_limit: null, instances_count: 2, status: 'active' }), dated = lemon({ expires_at: next }), off = lemon({ disabled: 1, status: 'disabled' });
  const past = lemon({ expires_at: '2026-01-01T00:00:00.000000Z', status: 'expired' }), ended = lemon({ status: 'expired' }), items = [forever, dated, off, past, ended];
  const [kForever, kDated, kOff, kPast, kEnded] = items.map((i) => i.attributes.key);
  const dry = load(items, { dryRun: true });
  check('a dry run counts everything and saves nothing', dry.added === 5 && dry.banned === 1 && dry.expired === 2 && dry.unlimited === 1 && dry.dated === 1 && dry.active === 1 && count() === 0);
  check('the real run gives the same numbers', JSON.stringify(load(items)) === JSON.stringify(dry) && count() === 5);
  const row = db.getKey(kDated);
  check('key, email, limit, end date and order are kept', row.email === 'jo@example.com' && db.seatLimit(row) === 5 && row.expires === Math.floor(Date.parse(next) / 1000) && row.note === 'Imported order 77' && db.keyKind(row) === 'subscription');
  check('no limit and no end date stay that way', db.seatLimit(db.getKey(kForever)) === 0 && db.getKey(kForever).expires === null && db.keyKind(db.getKey(kForever)) === 'perpetual');
  const why = (k) => db.evaluateKey(p, k, 'PC').reason;
  check('a disabled key is banned, an expired one refused', why(kOff) === 'banned' && why(kPast) === 'expired' && why(kEnded) === 'expired');
  check('one log line per key', db.countEvents('admin_import', 0) === 5 && !db.countEvents('admin_mint', 0));
  check('no webhooks go out: nobody bought anything', db.q('SELECT COUNT(*) c FROM webhook_deliveries').get().c === 0);

  const fromPolicy = lemon({ activation_limit: 2 });
  load([fromPolicy], { policy: 'pro' });
  const pol = db.getKey(fromPolicy.attributes.key);
  check('a policy adds features and offline days, but not its own limit, length or clock', pol.features === '["export"]' && pol.offline_days === 14 && db.seatLimit(pol) === 2 && pol.expires === null && pol.pending_days === null && pol.plan === 'pro');

  console.log('importing again');
  setClock(() => now + 3600);
  let r = load(items);
  setClock(null);
  check('a second run an hour later changes nothing', r.unchanged === 5 && r.added === 0 && count() === 6);
  dated.attributes.expires_at = '2030-01-01T00:00:00.000000Z'; dated.attributes.activation_limit = 7; forever.attributes.disabled = 1; forever.attributes.status = 'disabled';
  r = load(items);
  check('newer changes are reported but left alone', r.changed === 2 && db.seatLimit(db.getKey(kDated)) === 5 && !db.getKey(kForever).banned);
  r = load(items, { update: true, dryRun: true });
  check('a dry run with update saves nothing either', r.changed === 2 && db.seatLimit(db.getKey(kDated)) === 5);
  r = load(items, { update: true });
  check('update copies a renewal, a new limit and a ban', r.changed === 2 && db.getKey(kDated).expires === 1_893_456_000 && db.seatLimit(db.getKey(kDated)) === 7 && why(kForever) === 'banned');
  ops.perform('ban', kDated, {}, { via: 'test' });
  check('update never lifts a ban made here', load(items, { update: true }).changed === 0 && why(kDated) === 'banned');
  ops.perform('lifetime', kDated, {}, { via: 'test' });
  check('nor puts an end date on a key made lifetime here', load(items, { update: true }).changed === 0 && db.getKey(kDated).expires === null);

  const forgiven = lemon({ disabled: 1, status: 'disabled' }), kForgiven = forgiven.attributes.key;
  load([forgiven]);
  ops.perform('unban', kForgiven, {}, { via: 'test' });
  r = load([forgiven], { update: true });
  check('nor bans a key again that you unbanned here, but names it', r.changed === 0 && r.banned === 0 && r.unbanned.join() === kForgiven.slice(-4) && why(kForgiven) !== 'banned');

  const sold = lemon({ expires_at: next, activation_limit: 2 }), kSold = sold.attributes.key;
  load([sold]);
  ops.perform('extend', kSold, { days: 365 }, { via: 'test' });
  db.setMaxMachines(kSold, 4);
  const longer = db.getKey(kSold).expires;
  r = load([sold], { update: true });
  check('update never shortens a key you extended here, but names it', r.changed === 0 && r.lower.join() === kSold.slice(-4) && db.getKey(kSold).expires === longer && db.seatLimit(db.getKey(kSold)) === 4);
  sold.attributes.status = 'expired'; sold.attributes.expires_at = '2026-01-01T00:00:00Z';
  check('not even when it has ended there', load([sold], { update: true }).lower.length === 1 && why(kSold) !== 'expired');
  sold.attributes.activation_limit = 0; sold.attributes.expires_at = null; sold.attributes.status = 'active';
  r = load([sold], { update: true });
  check('no limit counts as more, but a missing end date does not remove yours: the key is named', r.changed === 1 && r.undated.join() === kSold.slice(-4) && !r.lower.length
    && db.seatLimit(db.getKey(kSold)) === 0 && db.getKey(kSold).expires === longer);
  check('... until you say so with --lifetime', load([sold], { update: true, lifetime: true }).undated.length === 0 && db.getKey(kSold).expires === null);

  console.log('refusing');
  const before = count(), good = lemon();
  const refused = (name, re, bad, o) => { const m = problem(() => load([good, bad], o)); check(`refused, with nothing imported: ${name}`, re.test(m) && /^key 2/.test(m) && !m.includes(bad.attributes.key || '?') && count() === before); };
  refused('no key', /needs a key/, lemon({ key: null }));
  refused('a key that is easy to guess', /needs a key/, lemon({ key: 'ABC-123' }));
  refused('a key with a line break', /needs a key/, lemon({ key: 'AAAAAAAA\nBBBBBBBB' }));
  refused('an unknown status', /status other than/, lemon({ status: 'paused' }));
  refused('a limit that is not a number', /activation limit/, lemon({ activation_limit: 'many' }));
  refused('a negative limit', /activation limit/, lemon({ activation_limit: -1 }));
  refused('no limit given at all', /--seats/, lemon({ activation_limit: undefined }));
  refused('an unreadable date', /expiry date/, lemon({ expires_at: 'soon' }));
  refused('a date that does not exist', /expiry date/, lemon({ expires_at: '2027-13-45T00:00:00Z' }));
  refused('February 30', /expiry date/, lemon({ expires_at: '2027-02-30' }));
  refused('an unclear value for disabled', /disabled/, lemon({ disabled: 'maybe' }));
  refused('no expiry given at all', /--lifetime/, lemon({ expires_at: undefined }));
  refused('the same key twice', /twice/, lemon({ key: good.attributes.key.toUpperCase() }));
  const theirs = db.mintKey({ product: 'other', key: crypto.randomUUID() }).key;
  const m2 = problem(() => load([lemon({ key: theirs })]));
  check('refused: a key of another product', /another product/.test(m2));
  check('refused: a key that differs only in capitals from one here', /only in capitals/.test(problem(() => load([lemon({ key: kDated.toUpperCase() })]))));
  check('refused: an unknown policy, an empty list', /no policy/.test(problem(() => load([good], { policy: 'nope' }))) && /No keys/.test(problem(() => load([]))));
  const mix = [lemon(), lemon({ product_id: 11 }), lemon({ product_id: 11 })];
  check('keys for several products are listed, not mixed', /10 {2}1 keys\n {2}11 {2}2 keys/.test(problem(() => load(mix))));
  check('--from-product picks one', load(mix, { fromProduct: '11', dryRun: true }).added === 2 && /No keys for product 99/.test(problem(() => load(mix, { fromProduct: '99' }))));
  const rowsOf = (...rows) => readFile(['key,limit,expires,product_id', ...rows].join('\n')), left = count();
  const cut = rowsOf(`${crypto.randomUUID()},1,,10`, `${crypto.randomUUID()},1,,11`, `${crypto.randomUUID()},1,10`);
  check('a broken row is refused, with its own number, when --from-product picks too', /^key 3 has a different number of cells/.test(problem(() => importKeys(p, cut, { fromProduct: '10' }))) && count() === left);
  check('a broken row does not look like a second product', /^key 2 has a different number of cells/.test(problem(() => importKeys(p, [cut[0], cut[2]]))));
  const some = importKeys(p, rowsOf(`${crypto.randomUUID()},1,,10`, `${crypto.randomUUID()},1,,11`, `${crypto.randomUUID()},1,,`), { fromProduct: '10', dryRun: true });
  check('keys that --from-product leaves out are counted', some.added === 1 && some.skipped === 2);
  check('keys that will never expire are counted', some.endless === 1);
  const day = importKeys(p, readFile(`key,status,activation_limit,expires\n${crypto.randomUUID()},active,,2027-03-31`), { seats: 4, dryRun: true });
  check('--seats fills an empty limit', day.unlimited === 0 && day.dated === 1);
  const dayKey = crypto.randomUUID();
  importKeys(p, readFile(`key,limit,expires\n${dayKey},1,2027-03-31`));
  check('a day without a time lasts until it ends', db.getKey(dayKey).expires === Date.parse('2027-03-31T23:59:59Z') / 1000);
  check('--lifetime allows a file without dates', importKeys(p, readFile(`key,limit\n${crypto.randomUUID()},1`), { lifetime: true }).added === 1);

  const many = Array.from({ length: 5000 }, () => lemon()), t = Date.now();
  check('5000 keys at once, well within the time an app waits for the server', load(many).added === 5000 && Date.now() - t < 5000);
  const planOf = db.q('EXPLAIN QUERY PLAN SELECT key FROM keys WHERE key = ? COLLATE NOCASE AND product = ? LIMIT 2').all('x', 'y').map((x) => x.detail).join();
  check('looking a key up without its capitals uses an index', planOf.includes('idx_keys_nocase'));
}

async function capitals() {
  console.log('typed in capitals');
  const p = db.getProduct('app'), k = crypto.randomUUID(), typed = ` ${k.toUpperCase()} `;
  importKeys(p, readFile(json(lemon({ key: k, activation_limit: 1 }))), { policy: 'pro' });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const opts = { server: base, product: 'app', publicKey: kc.loadPublicRaw(p).toString('base64'), heartbeat: false };
  const ks = new Keystamp({ ...opts, cacheDir: path.join(dir, 'a'), machineId: 'PC1' });
  check('the app activates', (await ks.activate(typed)).has('export') && db.machinesOf(k).length === 1);
  check('its heartbeat and saved key work', (await ks.client.heartbeat(typed.trim(), 'PC1')).plan === 'pro' && !(await new Keystamp({ ...opts, cacheDir: path.join(dir, 'a'), machineId: 'PC1' }).check()).offline);
  const second = await new Keystamp({ ...opts, cacheDir: path.join(dir, 'b'), machineId: 'PC2' }).activate(k).catch((e) => e);
  check('both spellings share one seat', second.reason === 'hwid_mismatch');
  check('the log names the stored key', db.recentLogs(20).filter((l) => /^(license|heartbeat)_/.test(l.event)).every((l) => l.key === k));
  const wrong = await new Keystamp({ ...opts, cacheDir: path.join(dir, 'c'), machineId: 'PC1' }).activate(k.slice(0, -1)).catch((e) => e);
  const elsewhere = await new Keystamp({ ...opts, product: 'other', publicKey: kc.loadPublicRaw(db.getProduct('other')).toString('base64'), cacheDir: path.join(dir, 'd'), machineId: 'PC1' }).activate(typed).catch((e) => e);
  check('a wrong key and another product still refuse', wrong.reason === 'invalid_key' && elsewhere.reason === 'invalid_key');
  const [lower, upper] = ['case-test-aaaa', 'CASE-TEST-AAAA'].map((key) => db.mintKey({ product: 'app', key }).key);
  check('two keys that differ only in capitals stay apart', db.storedKey('app', lower) === lower && db.storedKey('app', upper) === upper && db.storedKey('app', 'Case-Test-Aaaa') === 'Case-Test-Aaaa');
  ops.perform('ban', k, {}, { via: 'test' });
  const k2 = crypto.randomUUID(), raw = { key: k2.toUpperCase(), hwid: 'PC1', nonce: 'n0' };
  importKeys(p, readFile(json(lemon({ key: k2 }))), { policy: 'pro' });
  const signed = async (action) => JSON.parse((await post(base, `/v1/products/app/${action}`, raw)).data);
  check('an offline file and downloads find it too', (await signed('offline')).t === 'offline' && (await signed('download')).reason === 'no_release');
  const nonce = 'n1', hb = await post(base, '/v1/products/app/heartbeat', { key: typed, hwid: 'PC1', nonce });
  check('a ban reaches it in any capitals', JSON.parse(hb.data).reason === 'banned');
  ops.perform('unban', k, {}, { via: 'test' });
  await ks.deactivate();
  check('and it can give its seat back', db.machinesOf(k).length === 0);
  server.close();
}

function commandLine() {
  console.log('the command');
  const file = path.join(dir, 'keys.json'), k = lemon();
  fs.writeFileSync(file, json(k));
  const run = (args, env = {}) => { const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'admin.js'), ...args], { encoding: 'utf8', env: { ...process.env, ...env } }); return { code: r.status, out: r.stdout + r.stderr }; };
  let r = run(['import', file, '--product', 'app', '--dry-run']);
  check('a dry run says so and saves nothing', r.code === 0 && /1 {2}new/.test(r.out) && /nothing was changed/.test(r.out) && !db.getKey(k.attributes.key));
  r = run(['import', file, '--product', 'app']);
  check('the real run imports', r.code === 0 && /Done\./.test(r.out) && !!db.getKey(k.attributes.key));
  const pc = lemon();
  fs.writeFileSync(file, json(pc, orderItem(), instance(pc)));
  check('activated computers are named in the result', /1 {2}activated computers, carried over/.test(run(['import', file, '--product', 'app']).out));
  r = run(['ls-api', 'app', 'on', '--hide-buyer']);
  check('ls-api turns the addresses on, with the address and the warning', r.code === 0 && r.out.includes('https://<your license server>/ls/app') && /not signed/.test(r.out) && db.countEvents('admin_ls_api', 0) === 1);
  check('... and lists every product', /app +on +\/ls\/app .*hidden.*never/.test(run(['ls-api']).out) && /other +off/.test(run(['ls-api']).out));
  r = run(['ls-api', 'app', 'off']);
  check('... and off again, leaving the buyer setting', r.code === 0 && JSON.stringify(store.settings(db.getProduct('app'))) === JSON.stringify({ on: false, hideBuyer: true, lastUsed: null }));
  check('... and refuses anything unclear', [['app'], ['nope', 'on'], ['app', 'yes'], ['--hide-buyer'], ['app', 'on', '--hide-buyer', '--show-buyer']].every((x) => run(['ls-api', ...x]).code === 1));
  r = run(['import', '--lemon-squeezy', '--product', 'app'], { LEMONSQUEEZY_API_KEY: '' });
  check('it asks for the API key by name', r.code === 1 && /LEMONSQUEEZY_API_KEY/.test(r.out));
  check('a mistyped flag stops it', run(['import', file, '--dryrun']).code === 1 && run(['import', '--product', 'app']).code === 1 && run(['import', file, '--lemon-squeezy']).code === 1);
}

(async () => {
  check('the test uses a throwaway database', cfg.dbPath.startsWith(dir));
  await reading();
  await threeLists();
  await importing();
  activations();
  await capitals();
  commandLine();
  done();
})().catch((e) => { console.error(e); process.exit(1); });
