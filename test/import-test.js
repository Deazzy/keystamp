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
  const got = await fetchLemonSqueezy('SECRET', { send, sleep: async (s) => { slept.push(s); } });
  check('every page is read, and a key seen twice counts once', got.length === 5 && got.every((r, i) => r.key === all[i].attributes.key));
  check('too many requests: it waits and tries again', slept.join() === '1,5' && asked.length === 5);
  check('the API key only ever goes to Lemon Squeezy', asked.every(([u, auth, redirect]) => u.startsWith('https://api.lemonsqueezy.com/v1/license-keys?') && auth === 'Bearer SECRET' && redirect === 'error'));
  check('it sends the content type Lemon Squeezy asks for', asked.every((a) => a[3] === 'application/vnd.api+json'));
  const refused = await failure(fetchLemonSqueezy('SECRET', { send: async () => reply({}, 401) }));
  check('a refused API key is explained, without repeating it', /refused the API key/.test(refused) && !refused.includes('SECRET'));
  check('it gives up after a while', /\(500\)/.test(await failure(fetchLemonSqueezy('x', { send: async () => reply({}, 500), sleep: async () => {} }))));
  check('no connection, or a reply that is cut off: it tries again, then says so', /could not be reached/.test(await failure(fetchLemonSqueezy('x', { send: async () => { throw new TypeError('fetch failed'); }, sleep: async () => {} })))
    && (await fetchLemonSqueezy('x', { sleep: async () => {}, send: ((n) => async () => (n++ ? reply({ meta: { page: { lastPage: 1, total: 1 } }, data: [all[0]] }) : { ok: true, status: 200, json: async () => JSON.parse('{"data":[') }))(0) })).length === 1);
  check('a list that is shorter than its total is refused', /has 6 keys but sent 5/.test(await failure(fetchLemonSqueezy('x', { send: async () => reply({ meta: { page: { lastPage: 1, total: 6 } }, data: all }) }))));
  // The list changes after page 1 is read: `then` is what page 2 sees.
  const moving = (then) => { const lists = [all, then]; return failure(fetchLemonSqueezy('x', { send: async (url) => {
    const n = Number(/number\]=(\d+)/.exec(url)[1]), list = lists[n - 1];
    return reply({ meta: { page: { lastPage: 2, total: list.length } }, data: list.slice((n - 1) * 3, n * 3) });
  } })); };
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
  r = run(['import', '--lemon-squeezy', '--product', 'app'], { LEMONSQUEEZY_API_KEY: '' });
  check('it asks for the API key by name', r.code === 1 && /LEMONSQUEEZY_API_KEY/.test(r.out));
  check('a mistyped flag stops it', run(['import', file, '--dryrun']).code === 1 && run(['import', '--product', 'app']).code === 1 && run(['import', file, '--lemon-squeezy']).code === 1);
}

(async () => {
  check('the test uses a throwaway database', cfg.dbPath.startsWith(dir));
  await reading();
  await importing();
  await capitals();
  commandLine();
  done();
})().catch((e) => { console.error(e); process.exit(1); });
