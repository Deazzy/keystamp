'use strict';
// A seller's whole move, with made-up data: import from Lemon Squeezy, run the old app on the new
// address, ship the JavaScript SDK, import again. No computer may lose or gain a seat on the way.
const { dir, check, done } = require('./_tmpenv'); // must load first: throwaway DB + keys
const crypto = require('node:crypto');
const path = require('node:path');
const { server } = require('../src/server');
const db = require('../src/db');
const kc = require('../src/crypto');
const store = require('../src/ls-store');
const { fetchLemonSqueezy, importKeys } = require('../src/import-keys');
const { Keystamp } = require('../sdk/js');

// ---- a made-up Lemon Squeezy account, newest first as in its API --------------------------------
const item = (type, id, attributes) => ({ type, id: String(id), attributes });
const lemonKey = (id, activation_limit, instances_count) => item('license-keys', id, {
  store_id: 7, customer_id: 60 + id, order_id: 20 + id, order_item_id: 30 + id, product_id: 40, user_name: 'Jo Doe ' + id, user_email: `jo${id}@example.com`,
  key: crypto.randomUUID(), activation_limit, instances_count, disabled: 0, status: 'active', expires_at: null, created_at: '2024-05-24T14:15:07.000000Z', updated_at: '2024-05-24T14:15:07.000000Z' });
const instance = (id, license_key_id, name) => item('license-key-instances', id, { license_key_id, identifier: crypto.randomUUID(), name, created_at: '2024-06-01T08:00:00.000000Z', updated_at: '2024-06-01T08:00:00.000000Z' });
const [two, one] = [lemonKey(2, 2, 2), lemonKey(1, 1, 1)];
const [laptop, desk, solo] = [instance(3, 2, 'Laptop'), instance(2, 2, 'Desk'), instance(1, 1, 'Solo PC')];
const lists = {
  'license-keys': [two, one],
  'order-items': [2, 1].map((n) => item('order-items', 30 + n, { order_id: 20 + n, product_id: 40, variant_id: 50, product_name: 'Lemonade', variant_name: 'Citrus Blast', price: 999, quantity: 1 })),
  'license-key-instances': [laptop, desk, solo],
};
const asked = [];
// One entry a page, so every list needs paging.
const send = async (address) => {
  const u = new URL(address), list = lists[u.pathname.replace('/v1/', '')], page = Number(u.searchParams.get('page[number]'));
  asked.push(u.origin + u.pathname);
  return { ok: true, status: 200, json: async () => ({ meta: { page: { currentPage: page, lastPage: list.length, perPage: 1, total: list.length } }, data: list.slice(page - 1, page) }) };
};
const read = () => fetchLemonSqueezy('MADE-UP', { send, sleep: async () => {} });

const KEY = one.attributes.key, OLD = solo.attributes.identifier, TWO = two.attributes.key;
const hwids = (key) => db.machinesOf(key).map((m) => m.hwid).sort().join();
const twoSeats = ['ls:' + laptop.attributes.identifier, 'ls:' + desk.attributes.identifier].sort().join();
let base;
async function oldApp(action, fields) { // what an app made for Lemon Squeezy sends; only its base address is new
  const r = await fetch(`${base}/ls/lemonade/v1/licenses/${action}`, { method: 'POST', headers: { accept: 'application/json' }, body: new URLSearchParams(fields), signal: AbortSignal.timeout(15_000) });
  return { ...await r.json(), code: r.status };
}

const steps = [];
const step = (name, fn) => steps.push([name, fn]);

step('1. import', async () => {
  const product = db.getProduct('lemonade'), records = await read();
  check('the three lists are read, from Lemon Squeezy only', [...new Set(asked)].join() === ['license-keys', 'order-items', 'license-key-instances'].map((l) => 'https://api.lemonsqueezy.com/v1/' + l).join());
  const dry = importKeys(product, records, { dryRun: true });
  check('a dry run counts, and writes nothing', dry.added === 2 && dry.activations === 3 && dry.activationsAdded === 3 && db.listKeys().length === 0);
  const sum = importKeys(product, records);
  check('both keys and all three activations came along', sum.added === 2 && sum.activations === 3 && sum.activationsAdded === 3 && hwids(KEY) === 'ls:' + OLD && hwids(TWO) === twoSeats);
  store.setProduct('lemonade', { on: true });
});

step('2. the old app, with only its address changed', async () => {
  const r = await oldApp('validate', { license_key: KEY, instance_id: OLD });
  const { code, ...body } = r;
  check('its old instance id is still valid, and every field is what Lemon Squeezy said', code === 200 && JSON.stringify(body) === JSON.stringify({
    valid: true, error: null,
    license_key: { id: 1, status: 'active', key: KEY, activation_limit: 1, activation_usage: 1, created_at: '2024-05-24T14:15:07.000000Z', expires_at: null },
    instance: { id: OLD, name: 'Solo PC', created_at: '2024-06-01T08:00:00.000000Z' },
    meta: { store_id: 7, order_id: 21, order_item_id: 31, product_id: 40, product_name: 'Lemonade', variant_id: 50, variant_name: 'Citrus Blast', customer_id: 61, customer_name: 'Jo Doe 1', customer_email: 'jo1@example.com' } }));
  const full = await oldApp('activate', { license_key: KEY, instance_name: 'Another PC' });
  check('a second computer is still one too many', full.code === 400 && full.error === 'This license key has reached the activation limit.');
});

step('3. the new app, with the SDK', async () => {
  const opts = { server: base, product: 'lemonade', publicKey: kc.loadPublicRaw(db.getProduct('lemonade')).toString('base64'), cacheDir: path.join(dir, 'app'), machineId: 'SOLO-PC', heartbeat: false };
  const ks = new Keystamp(opts);
  const refused = await ks.activate(KEY).then(() => '', (e) => e.reason);
  check('without the old id the same computer would be refused', refused === 'hwid_mismatch' && hwids(KEY) === 'ls:' + OLD);
  await ks.activate(KEY, { replaces: OLD });
  check('with it, it moves onto its own seat', hwids(KEY) === 'SOLO-PC');
  const now = await oldApp('validate', { license_key: KEY });
  check('the seat count did not change', now.code === 200 && now.license_key.activation_usage === 1 && now.license_key.activation_limit === 1);
  check('the old id has ended', (await oldApp('validate', { license_key: KEY, instance_id: OLD })).error === 'instance_id not found.');
  await ks.close();
  const next = new Keystamp(opts);
  await next.check();
  check('the next start needs no old id', next.savedKey === KEY && hwids(KEY) === 'SOLO-PC');
  await next.close();
});

step('4. import again: Lemon Squeezy still lists the old activation', async () => {
  for (const [name, options] of [['without --update', {}], ['with --update', { update: true }], ['with --update, once more', { update: true }]]) {
    const sum = importKeys(db.getProduct('lemonade'), await read(), options);
    check(`${name}: the old activation stays gone`, hwids(KEY) === 'SOLO-PC' && store.isGone(KEY, OLD));
    check(`${name}: nothing else changed`, sum.added === 0 && sum.changed === 0 && sum.activationsAdded === 0 && sum.activationsRemoved === 0 && hwids(TWO) === twoSeats);
    if (options.update) check(`${name}: it is counted as ended here`, sum.activations === 3 && sum.activationsEnded === 1);
  }
  check('the other customer\'s old app never noticed', (await oldApp('validate', { license_key: TWO, instance_id: laptop.attributes.identifier })).valid === true);
});

step('5. a computer that moves to the SDK before its activation was imported', async () => {
  const late = instance(4, 2, 'New PC'), id = late.attributes.identifier;
  db.setMaxMachines(TWO, 4);
  const ks = new Keystamp({ server: base, product: 'lemonade', publicKey: kc.loadPublicRaw(db.getProduct('lemonade')).toString('base64'), cacheDir: path.join(dir, 'late'), machineId: 'NEW-PC', heartbeat: false });
  await ks.activate(TWO, { replaces: id });
  const before = hwids(TWO);
  lists['license-key-instances'].unshift(late);
  const sum = importKeys(db.getProduct('lemonade'), await read(), { update: true });
  check('the import does not give it a second seat', before.includes('NEW-PC') && hwids(TWO) === before && sum.activationsAdded === 0 && sum.activationsEnded === 2);
});

void (async () => {
  db.createProduct({ id: 'lemonade', name: 'Lemonade Server Edition' });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  for (const [name, fn] of steps) {
    console.log(name);
    // One step that stops must not hide the others.
    try { await fn(); } catch (e) { console.log(e); check(`${name}: ran to its end`, false); }
  }
  server.close();
  done();
})();
