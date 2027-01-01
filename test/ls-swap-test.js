'use strict';
// Moving a computer from an old Lemon Squeezy activation to a signed login without using a second seat:
// POST /v1/products/<id>/license with `replaces`, and the JavaScript SDK's option for it.
const { dir, check, done } = require('./_tmpenv'); // must load first: throwaway DB + keys
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { server } = require('../src/server');
const cfg = require('../src/config');
const db = require('../src/db');
const kc = require('../src/crypto');
const store = require('../src/ls-store');
const { LicenseClient, Keystamp } = require('../sdk/js');

cfg.trustProxy = true; // so a test can pick its own visitor address
const IP = '203.0.113.1', DAY = 86_400;
const uuid = () => crypto.randomUUID();

let base;
async function signed(action, body, { ip = IP, prefix = '/v1/products/app/' } = {}) {
  const r = await fetch(base + prefix + action, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': ip }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
  const e = await r.json();
  return typeof e.data === 'string' && kc.verify(db.getProduct('app'), e.data, e.sig) ? { code: r.status, fields: Object.keys(JSON.parse(e.data)).join(), ...JSON.parse(e.data) } : { code: r.status, error: e.error };
}
async function login(key, hwid, replaces, o) {
  const s = await signed('init', { nonce: 'n' }, o);
  return signed('license', { key, hwid, sessionid: s.sessionid, challenge: s.challenge, ...(replaces !== undefined && { replaces }) }, o);
}
const mint = (o = {}) => db.mintKey({ product: 'app', maxMachines: 1, ...o }).key;
const add = (key) => { const id = uuid(); store.addActivation(key, { id, name: 'Old PC', created: 1_700_000_000 }); return id; };
const oldKey = (o) => { const key = mint(o); return { key, id: add(key) }; };
const hwids = (key) => db.machinesOf(key).map((m) => m.hwid).sort().join();
const isOld = (key, ...ids) => hwids(key) === ids.map((id) => 'ls:' + id).sort().join();
const count = (table, key) => db.q(`SELECT COUNT(*) c FROM ${table} WHERE key = ?`).get(key).c;
const swaps = (key) => db.q("SELECT hwid, detail, product FROM logs WHERE key = ? AND event = 'machine_swapped' ORDER BY id").all(key);

const parts = [];
const part = (name, fn) => parts.push([name, fn]);

part('the problem, and the swap', async () => {
  const { key, id } = oldKey();
  const without = await login(key, 'PC');
  check('a 1-seat key with its old activation refuses the same computer without `replaces`', without.status === 'fail' && without.reason === 'hwid_mismatch' && isOld(key, id));
  const r = await login(key, 'PC', id);
  check('with `replaces` it is let in, and the seats in use stay the same', r.status === 'ok' && r.seats === 1 && r.seats_used === 1);
  check('the old activation is gone, the computer is in its place', hwids(key) === 'PC');
  check('the end is remembered, so an import can not bring it back', store.isGone(key, id));
  check('it is logged once', JSON.stringify(swaps(key)) === JSON.stringify([{ hwid: 'PC', detail: 'ls:' + id, product: 'app' }]));
  check('it is no self-service release', count('releases', key) === 0);
  check('the reply has no new field', r.fields === 'v,t,product,status,challenge,nonce,hwid,plan,expires,secret,epoch,kind,features,meta,seats,seats_used,concurrent,hb_interval,ts');
  check('heartbeats go on', (await signed('heartbeat', { key, hwid: 'PC', nonce: 'n' })).status === 'ok');
  check('this works with the unsigned addresses off', db.getProduct('app').ls_on === 0);
  store.setProduct('app', { on: true });
  const old = await fetch(`${base}/ls/app/v1/licenses/validate`, { method: 'POST', body: new URLSearchParams({ license_key: key, instance_id: id }) });
  check('the old app is told its instance is gone', old.status === 404 && (await old.json()).error === 'instance_id not found.');
  const on = oldKey();
  check('and with them on', (await login(on.key, 'PC', on.id)).seats_used === 1);
  store.setProduct('app', { on: false });
  const up = oldKey();
  check('an id in capitals is the same id', (await login(up.key, 'PC', up.id.toUpperCase())).status === 'ok' && hwids(up.key) === 'PC');
});

part('trying again', async () => {
  const { key, id } = oldKey({ maxMachines: 3 }), other = add(key);
  await login(key, 'PC', id);
  const again = await login(key, 'PC', id);
  check('the same request again is fine and changes nothing', again.status === 'ok' && again.seats_used === 2 && swaps(key).length === 1);
  const second = await login(key, 'PC', other);
  check('a computer already on the key replaces nothing', second.status === 'ok' && second.seats_used === 2 && hwids(key) === ['PC', 'ls:' + other].sort().join() && !store.isGone(key, other));
  const next = await login(key, 'PC-2', id);
  check('the same id for another computer is a normal login, on a free seat', next.status === 'ok' && next.seats_used === 3);
  check('and without a free seat it is refused', (await login(key, 'PC-3', id)).reason === 'seat_limit' && swaps(key).length === 1);
});

part('refusals leave the old activation alone', async () => {
  const cases = [
    { name: 'banned', reason: 'banned', on: (k) => db.setBanned(k, true), off: (k) => db.setBanned(k, false) },
    { name: 'expired', reason: 'expired', on: (k) => db.setExpires(k, db.now() - DAY), off: (k) => db.setExpires(k, null) },
    { name: 'blocked computer', reason: 'blocked', on: () => db.blockAdd('hwid', 'PC'), off: () => db.blockRemove('hwid', 'PC') },
    { name: 'blocked address', reason: 'blocked', on: () => db.blockAdd('ip', IP), off: () => db.blockRemove('ip', IP) },
    { name: 'blocked activation', reason: 'blocked', on: (k, id) => db.blockAdd('hwid', 'ls:' + id), off: (k, id) => db.blockRemove('hwid', 'ls:' + id) },
    { name: 'kill switch for all', reason: 'locked', on: () => db.setSetting('lockdown', '1'), off: () => db.setSetting('lockdown', '0') },
    { name: 'kill switch for the product', reason: 'locked', on: () => db.setProductLocked('app', true), off: () => db.setProductLocked('app', false) },
    { name: 'IP limit', reason: 'ip_limit', off: (k) => db.setMaxIps(k, 0),
      on: (k) => { db.setMaxIps(k, 1); db.q('INSERT INTO key_ips (key, ip, first_seen, last_seen) VALUES (?,?,?,?)').run(k, '198.51.100.9', db.now(), db.now()); } },
    { name: 'too many running', reason: 'concurrent_limit', off: (k) => db.q("DELETE FROM machines WHERE key = ? AND hwid = 'BUSY'").run(k),
      on: (k) => { db.q('UPDATE keys SET max_concurrent = 1 WHERE key = ?').run(k); db.q("INSERT INTO machines (key, hwid, first_seen, last_seen) VALUES (?, 'BUSY', ?, ?)").run(k, db.now(), db.now()); } },
  ];
  for (const c of cases) {
    const { key, id } = oldKey();
    c.on(key, id);
    const r = await login(key, 'PC', id);
    c.off(key, id);
    check(`${c.name}: refused as ever`, r.status === 'fail' && r.reason === c.reason && r.fields === 'v,t,product,status,reason,challenge,ts');
    check(`${c.name}: the activation is still there`, isOld(key, id) && !store.isGone(key, id) && swaps(key).length === 0);
    check(`${c.name}: and can be swapped afterwards`, (await login(key, 'PC', id)).status === 'ok' && hwids(key) === 'PC');
  }
  const { key, id } = oldKey(), s = await signed('init', { nonce: 'n' });
  const lost = await signed('license', { key, hwid: 'PC', sessionid: s.sessionid, challenge: 'wrong', replaces: id });
  check('bad session: refused, still there', lost.reason === 'bad_session' && isOld(key, id));
  const theirs = db.mintKey({ product: 'other' }).key, their = add(theirs);
  check("another product's key: refused, still there", (await login(theirs, 'PC', their)).reason === 'invalid_key' && isOld(theirs, their));

  db.q("CREATE TRIGGER boom BEFORE INSERT ON machines BEGIN SELECT RAISE(ABORT, 'boom'); END").run();
  let broken;
  try { broken = await login(key, 'PC', id); } finally { db.q('DROP TRIGGER boom').run(); }
  check('a fault halfway: 500, and both steps are undone', broken.code === 500 && isOld(key, id) && !store.isGone(key, id) && swaps(key).length === 0);
});

part('ids that mean nothing here', async () => {
  const { key, id } = oldKey(), other = oldKey();
  const signedKey = mint(), pc = uuid();
  await login(signedKey, pc);
  const wrong = [['unknown', uuid()], ["another key's", other.id], ['malformed', 'abc'], ['with "ls:"', 'ls:' + id], ['without dashes', id.replaceAll('-', '')], ['cut short', id.slice(0, -1)], ['with SQL', `${id}' OR '1'='1`], ['empty', ''], ['null', null], ['a number', 123], ['true', true], ['an object', { id }], ['a list', []]];
  for (const [name, replaces] of wrong) {
    const full = await login(key, 'PC', replaces);
    check(`${name}: ignored, so a full key refuses`, full.status === 'fail' && full.reason === 'hwid_mismatch' && isOld(key, id));
    const free = oldKey({ maxMachines: 2 }), r = await login(free.key, 'PC', replaces);
    check(`${name}: ignored, so a free seat is used as ever`, r.status === 'ok' && r.seats_used === 2 && db.machinesOf(free.key).some((m) => m.hwid === 'ls:' + free.id));
  }
  check("another key's activation stays on that key", isOld(other.key, other.id) && !store.isGone(other.key, other.id));
  check('a signed computer whose id is a uuid can not be replaced', (await login(signedKey, 'PC', pc)).reason === 'hwid_mismatch' && hwids(signedKey) === pc);
  check('nothing was logged as a swap', swaps(key).length === 0 && swaps(signedKey).length === 0);
});

part('one id, one swap', async () => {
  const { key, id } = oldKey();
  const all = await Promise.all(Array.from({ length: 6 }, (_, i) => login(key, 'PC-' + i, id)));
  check('six computers at once: one gets in, the others are refused', all.filter((r) => r.status === 'ok').length === 1 && all.filter((r) => r.reason === 'hwid_mismatch').length === 5);
  check('one seat, one swap', db.machinesOf(key).length === 1 && swaps(key).length === 1);
  const twin = oldKey();
  const both = await Promise.all([login(twin.key, 'PC', twin.id), login(twin.key, 'PC', twin.id)]);
  check('the same computer twice at once: both are fine, one swap', both.every((r) => r.status === 'ok') && hwids(twin.key) === 'PC' && swaps(twin.key).length === 1);
});

part('a key over its limit', async () => {
  const key = mint({ maxMachines: 2 }), ids = [add(key), add(key), add(key), add(key)];
  check('a new computer is refused', (await login(key, 'PC')).reason === 'seat_limit');
  const used = [];
  for (const [i, id] of ids.entries()) used.push((await login(key, 'PC-' + i, id)).seats_used);
  check('every old computer can still move, and the count never grows', used.join() === '4,4,4,4' && hwids(key) === 'PC-0,PC-1,PC-2,PC-3');
  check('then nobody else', (await login(key, 'PC-4', ids[0])).reason === 'seat_limit');
});

part('other limits', async () => {
  const { key, id } = oldKey({ maxMachines: 2 });
  for (let i = 0; i < 3; i++) { await login(key, 'T-' + i); await signed('deactivate', { key, hwid: 'T-' + i, nonce: 'n' }); }
  check('a swap works when the 3 releases a month are used up', (await login(key, 'PC', id)).status === 'ok' && count('releases', key) === 3 && hwids(key) === 'PC');
  const first = oldKey({ days: 30, expiryStart: 'first_use' }), r = await login(first.key, 'PC', first.id);
  check('a first-use key starts its clock', r.expires > db.now() + 29 * DAY && db.getKey(first.key).pending_days === null);
  const many = oldKey({ maxMachines: 0 });
  check('an unlimited key swaps too', (await login(many.key, 'PC', many.id)).seats_used === 1 && hwids(many.key) === 'PC');
});

part('the original addresses, and the other signed ones, ignore it', async () => {
  const legacy = { prefix: '/api/' };
  const { key, id } = oldKey(), r = await login(key, 'PC', id, legacy);
  check('/api/license: a full key refuses as before', r.reason === 'hwid_mismatch' && isOld(key, id));
  const free = oldKey({ maxMachines: 2 }), ok = await login(free.key, 'PC', free.id, legacy);
  check('/api/license: a free seat is used as before, with the original fields', ok.status === 'ok' && db.machinesOf(free.key).length === 2 && swaps(free.key).length === 0 && ok.fields === 'v,t,status,challenge,nonce,hwid,plan,expires,secret,epoch,ts');
  const off = oldKey({ offlineDays: 7 });
  const file = await signed('offline', { key: off.key, hwid: 'PC', nonce: 'n', replaces: off.id });
  check('/offline refuses as before', file.reason === 'hwid_mismatch' && isOld(off.key, off.id));
});

part('the JavaScript SDK', async () => {
  const sent = [];
  let lose = 0; // how many license requests get lost: the server then answers bad_session
  const fetchImpl = (url, o) => {
    let { body } = o;
    if (url.endsWith('/license')) {
      sent.push(body);
      if (lose-- > 0) body = JSON.stringify({ ...JSON.parse(body), sessionid: 'lost' });
    }
    return fetch(url, { ...o, body });
  };
  const opts = { server: base, product: 'app', publicKey: kc.loadPublicRaw(db.getProduct('app')).toString('base64'), fetchImpl };
  const failure = (p) => p.then(() => '', (e) => e.reason || e.message);
  const asked = () => sent.splice(0).map((b) => JSON.parse(b));

  const client = new LicenseClient(opts);
  const a = oldKey();
  check('client: without it, the problem', await failure(client.activate(a.key, 'PC')) === 'hwid_mismatch');
  check('client: without it the request is what it always was', Object.keys(asked()[0]).join() === 'key,hwid,sessionid,challenge');
  const lic = await client.activate(a.key, 'PC', { replaces: a.id });
  check('client: with it, activated on the same seat', lic.seatsUsed === 1 && lic.seats === 1 && hwids(a.key) === 'PC' && asked()[0].replaces === a.id);
  const b = oldKey();
  lose = 1;
  const retried = await client.activate(b.key, 'PC', { replaces: b.id }), tries = asked();
  check('client: a lost login is tried again, with it both times', retried.seatsUsed === 1 && tries.length === 2 && tries.every((t) => t.replaces === b.id));
  const c = oldKey({ maxMachines: 0 });
  for (const o of [undefined, {}, { replaces: undefined }, { replaces: null }, { replaces: '' }, { replaces: 5 }, { replaces: { id: c.id } }, { replaces: [c.id] }]) await client.activate(c.key, 'PC', o);
  check('client: only text that is not empty is sent', asked().every((t) => !('replaces' in t)) && db.machinesOf(c.key).length === 2);

  const cacheDir = path.join(dir, 'sdk'), d = oldKey();
  const app = () => new Keystamp({ ...opts, cacheDir, machineId: 'KS-PC', heartbeat: false });
  const ks = app();
  check('Keystamp: without it, the problem', await failure(ks.activate(d.key)) === 'hwid_mismatch');
  asked();
  lose = 1;
  await ks.activate(d.key, { replaces: d.id });
  const both = asked();
  check('Keystamp: with it, activated on the same seat, also when the first try is lost', hwids(d.key) === 'KS-PC' && both.length === 2 && both.every((t) => t.replaces === d.id));
  check('Keystamp: the key is saved, the old id is not', ks.savedKey === d.key && fs.readdirSync(cacheDir).every((f) => !fs.readFileSync(path.join(cacheDir, f), 'utf8').includes(d.id)));
  await ks.check();
  const next = app();
  await next.check(); await next.activate(d.key);
  const later = asked();
  check('Keystamp: later logins do not send it', later.length === 3 && later.every((t) => !('replaces' in t)) && db.machinesOf(d.key).length === 1);
  await ks.close(); await next.close();
});

void (async () => {
  db.createProduct({ id: 'app', name: 'My App' }); db.createProduct({ id: 'other' }); // the first one is the default product, which /api/* serves
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  for (const [name, fn] of parts) {
    console.log(name);
    // One part that stops must not hide the others.
    try { await fn(); } catch (e) { console.log(e); check(`${name}: ran to its end`, false); }
  }
  server.close();
  done();
})();
