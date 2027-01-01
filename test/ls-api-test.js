'use strict';
// The Lemon Squeezy-style addresses (/ls/<product>/v1/licenses/...), tested over real HTTP from their
// written rules and Lemon Squeezy's own documentation, and the signed addresses beside them.
const { check, done } = require('./_tmpenv'); // must load first: throwaway DB + keys
const crypto = require('node:crypto');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { Readable } = require('node:stream');
const { server } = require('../src/server');
const cfg = require('../src/config');
const db = require('../src/db');
const kc = require('../src/crypto');
const store = require('../src/ls-store');
const offline = require('../src/offline');
const releases = require('../src/releases');
const adminToken = require('../src/admin-token');
const { AdminError } = require('../src/admin-ops');
const { setClock } = require('../src/licensing');

cfg.trustProxy = true; // so a test can pick its own visitor address
const IP = '203.0.113.1', DAY = 86_400;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const FLAG = { activate: 'activated', validate: 'valid', deactivate: 'deactivated' };
const FIELD = { // the reply's fields, in the documentation's order
  activate: 'activated,error,license_key,instance,meta', refused: 'activated,error,license_key,meta',
  validate: 'valid,error,license_key,instance,meta', deactivate: 'deactivated,error,license_key,meta',
};
const T = {
  disabled: 'This license key is disabled.', expired: 'This license key is expired.', full: 'This license key has reached the activation limit.',
  noKey: 'license_key not found.', noInstance: 'instance_id not found.',
};
const date = (s) => new Date(s * 1000).toISOString().replace('.000Z', '.000000Z');
const at = (iso) => Date.parse(iso) / 1000;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const uuid = () => crypto.randomUUID();

let base;
const replies = []; // every Lemon Squeezy-style answer, searched for secrets at the end
async function http(p, { method = 'POST', body, type, ip = IP } = {}) {
  const headers = { accept: 'application/json', 'x-forwarded-for': ip };
  if (type) headers['content-type'] = type;
  // As bytes: fetch adds a content type of its own to text.
  const r = await fetch(base + p, { method, headers, body: body === undefined ? undefined : Buffer.from(body), signal: AbortSignal.timeout(15_000) });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: r.status, headers: r.headers, text, body: json };
}
const url = (action, product = 'app') => `/ls/${product}/v1/licenses/${action}`;
const FORM = 'application/x-www-form-urlencoded';
async function ls(action, fields, { product, ip } = {}) {
  const r = await http(url(action, product), { ip, type: FORM, body: String(new URLSearchParams(fields)) });
  replies.push(r.text);
  return { ...r.body, code: r.status, body: r.body, cors: r.headers.get('access-control-allow-origin'), type: r.headers.get('content-type') };
}
// The signed side: the answer's payload, or null when the signature is wrong.
async function signed(action, body, { ip, prefix = '/v1/products/app/' } = {}) {
  const r = await http(prefix + action, { ip, type: 'application/json', body: JSON.stringify(body) });
  const e = r.body || {};
  const product = prefix === '/api/' ? db.defaultProduct() : db.getProduct('app');
  return typeof e.data === 'string' && kc.verify(product, e.data, e.sig) ? { code: r.status, fields: Object.keys(JSON.parse(e.data)).join(), ...JSON.parse(e.data) } : { code: r.status };
}
async function login(key, hwid, o = {}) {
  const s = await signed('init', { nonce: 'n' }, o);
  return signed('license', { key, hwid, sessionid: s.sessionid, challenge: s.challenge }, o);
}

const mint = (o = {}) => db.mintKey({ product: 'app', maxMachines: 5, email: 'jo@example.com', ...o }).key;
const add = (key, o = {}) => { const id = uuid(); store.addActivation(key, { id, name: 'Old PC', created: at('2024-05-24T14:15:07Z'), ...o }); return id; };
const hwids = (key) => db.machinesOf(key).map((m) => m.hwid).sort().join();
const machine = (key, id) => db.q('SELECT * FROM machines WHERE key = ? AND hwid = ?').get(key, 'ls:' + id);
const gone = (key) => db.q('SELECT COUNT(*) c FROM ls_gone WHERE key = ?').get(key).c;
const releasesOf = (key) => db.q('SELECT COUNT(*) c FROM releases WHERE key = ?').get(key).c;
const lastLog = () => db.recentLogs(1)[0] || {};
// The license_key part, worked out here and not by the code under test.
const keyPart = (key, status, usage) => {
  const row = db.getKey(key);
  return { id: row.ls_id, status, key, activation_limit: row.max_machines || null, activation_usage: usage,
           created_at: date(store.metaOf(row).created || row.created), expires_at: row.expires == null ? null : date(row.expires) };
};
// One refusal, whole: code, text, fields, license_key, CORS and the log line. status null = no license_key.
function refused(name, r, action, { code, error, key = null, status = null, usage = 1, reason, id }) {
  check(`${name}: ${code} "${error}"`, r.code === code && r.error === error && r[FLAG[action]] === false);
  check(`${name}: the documented fields, as JSON, with CORS`, Object.keys(r.body || {}).join() === FIELD[action === 'activate' ? 'refused' : action] && r.cors === '*' && /^application\/json/.test(r.type || ''));
  check(`${name}: license_key and meta`, status ? same(r.license_key, keyPart(key, status, usage)) && Object.keys(r.meta || {}).length === 10 : r.license_key === null && r.meta === null);
  const l = lastLog();
  check(`${name}: logged as ${reason}`, l.event === `ls_${action}_fail` && l.detail === reason && l.ip === IP && l.product === 'app' && (id === undefined || l.hwid === (id && 'ls:' + id)));
}

const parts = [];
const part = (name, fn) => parts.push([name, fn]);

part("Lemon Squeezy's own examples", async () => {
  const KEY = '38b1460a-5104-4067-a91d-77b872934d51', ID = 'f90ec370-fd83-46a5-8bbd-44a241e78665';
  mint({ key: KEY, email: 'john@example.com' });
  const meta = { store_id: 1, order_id: 2, order_item_id: 3, product_id: 4, product_name: 'Lemonade', variant_id: 5, variant_name: 'Citrus Blast', customer_id: 6, customer_name: 'John Doe' };
  store.saveKey(KEY, { id: 1, meta: { ...meta, created: at('2021-01-24T14:15:07Z') } });
  const license_key = { id: 1, status: 'active', key: KEY, activation_limit: 5, activation_usage: 1, created_at: '2021-01-24T14:15:07.000000Z', expires_at: null };
  const outMeta = { ...meta, customer_email: 'john@example.com' };
  setClock(() => at('2021-04-06T14:15:07Z'));
  const a = await ls('activate', { license_key: KEY, instance_name: 'Test' });
  check('activate gives the documented reply', a.code === 200 && UUID.test(a.instance?.id) && same(a.body, { activated: true, error: null, license_key,
    instance: { id: a.instance.id, name: 'Test', created_at: '2021-04-06T14:15:07.000000Z' }, meta: outMeta }));
  const d = await ls('deactivate', { license_key: KEY, instance_id: a.instance?.id });
  check('deactivate gives the documented reply', d.code === 200 && same(d.body, { deactivated: true, error: null, license_key: { ...license_key, status: 'inactive', activation_usage: 0 }, meta: outMeta }));
  store.addActivation(KEY, { id: ID, name: 'Test', created: at('2021-02-24T14:15:07Z') });
  db.setExpires(KEY, at('2022-01-24T14:15:07Z'));
  const v = await ls('validate', { license_key: KEY, instance_id: ID });
  check('validate gives the documented reply, with the old activation date', v.code === 200 && same(v.body, { valid: true, error: null, license_key: { ...license_key, expires_at: '2022-01-24T14:15:07.000000Z' },
    instance: { id: ID, name: 'Test', created_at: '2021-02-24T14:15:07.000000Z' }, meta: outMeta }));
  db.setExpires(KEY, null);
  for (let i = 0; i < 4; i++) add(KEY);
  const full = await ls('activate', { license_key: KEY, instance_name: 'Test' });
  check('activation limit gives the documented error reply', full.code === 400 && same(full.body, { activated: false, error: T.full, license_key: { ...license_key, activation_usage: 5 }, meta: outMeta }));
});

part('success', async () => {
  const key = mint({ maxMachines: 0 });
  const v0 = await ls('validate', { license_key: key });
  check('validate without instance_id: 200, instance null, takes no seat', v0.code === 200 && v0.valid === true && v0.error === null && v0.instance === null && same(v0.license_key, keyPart(key, 'inactive', 0)) && hwids(key) === '');
  check('unlimited is null, not 0', v0.license_key?.activation_limit === null);
  check('validate sets last_seen but is no new use', db.getKey(key).last_seen != null && db.getKey(key).uses === 0);
  check('validate is logged with no computer', lastLog().event === 'ls_validate_ok' && lastLog().hwid === null && lastLog().key === key);
  const a = await ls('activate', { license_key: key, instance_name: 'My PC' }), id = a.instance?.id;
  check('activate: 200 and a new instance', a.code === 200 && a.activated === true && a.error === null && Object.keys(a.body).join() === FIELD.activate && UUID.test(id) && a.instance.name === 'My PC' && Object.keys(a.instance).join() === 'id,name,created_at');
  check('activate counts itself, and is active', same(a.license_key, keyPart(key, 'active', 1)));
  const m = machine(key, id);
  check('it is stored as a computer that was seen now', !!m && m.last_seen >= m.first_seen && m.ls_name === 'My PC' && a.instance.created_at === date(m.first_seen));
  check('activate counts one use and is logged', db.getKey(key).uses === 1 && lastLog().event === 'ls_activate_ok' && lastLog().hwid === 'ls:' + id && lastLog().product === 'app');
  const e = await ls('validate', { license_key: key, instance_id: '' });
  check('an empty instance_id counts as absent', e.code === 200 && e.valid === true && e.instance === null);
  const old = add(key, { name: null, created: null });
  check('an old activation starts as never used', machine(key, old).last_seen === null);
  const v = await ls('validate', { license_key: key, instance_id: old });
  check('validate with an id: its instance, name "" and a date when none are stored', v.code === 200 && same(v.instance, { id: old, name: '', created_at: date(machine(key, old).first_seen) }));
  check('and it is now seen', machine(key, old).last_seen != null);
  const up = await ls('validate', { license_key: key, instance_id: ` ${old.toUpperCase()} ` });
  check('an id in capitals is the same id', up.code === 200 && up.instance?.id === old);
  const d = await ls('deactivate', { license_key: key, instance_id: old });
  check('deactivate: 200, no instance field, one fewer in use', d.code === 200 && d.deactivated === true && d.error === null && Object.keys(d.body).join() === FIELD.deactivate && same(d.license_key, keyPart(key, 'active', 1)));
  check('the end is remembered, and logged', gone(key) === 1 && lastLog().event === 'ls_deactivate_ok' && lastLog().hwid === 'ls:' + old);
  const ids = [a.license_key?.id, d.license_key?.id, (await ls('validate', { license_key: mint() })).license_key?.id];
  check('a key made here gets one lasting number, above 2,000,000,000 and inside 32 bits', Number.isInteger(ids[0]) && ids[0] === ids[1] && ids[2] !== ids[0] && ids.every((n) => n >= 2_000_000_000 && n < 2 ** 31));
});

part('every refusal, on every action', async () => {
  const send = (action, key, id, o) => ls(action, { ...(key != null && { license_key: key }), ...(action === 'activate' ? { instance_name: 'PC' } : id != null && { instance_id: id }) }, o);
  const past = () => db.now() - DAY;
  const DISABLED = { code: 400, error: T.disabled, status: 'disabled' }, EXPIRED = { code: 400, error: T.expired, status: 'expired', reason: 'expired' };
  const floating = (k) => db.q('UPDATE keys SET max_concurrent = 2 WHERE key = ?').run(k), unblock = () => db.blockRemove('ip', IP);
  const cases = [
    { name: 'banned', want: { ...DISABLED, reason: 'banned' }, setUp: (k) => db.setBanned(k, true) },
    { name: 'expired', want: EXPIRED, setUp: (k) => db.setExpires(k, past()) },
    { name: 'banned before expired', want: { ...DISABLED, reason: 'banned' }, setUp: (k) => { db.setBanned(k, true); db.setExpires(k, past()); } },
    { name: 'kill switch for all', want: { ...DISABLED, reason: 'locked' }, setUp: () => db.setSetting('lockdown', '1'), undo: () => db.setSetting('lockdown', '0') },
    { name: 'kill switch for the product, before expired', want: { ...DISABLED, reason: 'locked' }, setUp: (k) => { db.setExpires(k, past()); db.setProductLocked('app', true); }, undo: () => db.setProductLocked('app', false) },
    { name: 'blocked address', want: { ...DISABLED, reason: 'blocked' }, setUp: () => db.blockAdd('ip', IP), undo: unblock },
    { name: 'blocked before expired', want: { ...DISABLED, reason: 'blocked' }, setUp: (k) => { db.setExpires(k, past()); db.blockAdd('ip', IP); }, undo: unblock },
    { name: 'floating key', want: { ...DISABLED, reason: 'floating' }, setUp: floating },
    { name: 'expired before floating', want: EXPIRED, setUp: (k) => { db.setExpires(k, past()); floating(k); } },
  ];
  for (const { name, want, setUp, undo = () => {} } of cases) for (const action of Object.keys(FLAG)) {
    const key = mint(), id = add(key);
    setUp(key);
    try {
      const r = await send(action, key, id);
      refused(`${name}, ${action}`, r, action, { ...want, key, id: action === 'activate' ? null : id });
      check(`${name}, ${action}: nothing was changed`, r.code === want.code && hwids(key) === 'ls:' + id && machine(key, id).last_seen === null && gone(key) === 0 && db.getKey(key).uses === 0);
      if (action === 'validate') check(`${name}: instance is this activation or null`, r.instance === null || r.instance?.id === id);
      if (action !== 'activate') { // the key's own trouble comes first
        const x = await send(action, key, uuid());
        check(`${name}, ${action}: comes before an unknown instance`, x.code === want.code && x.error === want.error);
      }
    } finally { undo(); }
  }
  for (const action of ['validate', 'deactivate']) {
    const key = mint(), id = add(key);
    db.blockAdd('hwid', 'ls:' + id);
    refused(`blocked activation, ${action}`, await send(action, key, id.toUpperCase()), action, { code: 400, error: T.disabled, status: 'disabled', reason: 'blocked', key, id });
    check(`blocked activation, ${action}: the key's other activations go on`, (await send(action, key, add(key))).code === 200);
  }

  for (const action of Object.keys(FLAG)) {
    const theirs = db.mintKey({ product: 'other' }).key;
    const other = add(theirs);
    refused(`unknown key, ${action}`, await send(action, 'NO-SUCH-KEY-AT-ALL', uuid()), action, { code: 404, error: T.noKey, reason: 'invalid_key' });
    refused(`another product's key, ${action}`, await send(action, theirs, other), action, { code: 404, error: T.noKey, reason: 'invalid_key' });
    check(`another product's key, ${action}: untouched there`, hwids(theirs) === 'ls:' + other && machine(theirs, other).last_seen === null);
    refused(`no license_key, ${action}`, await send(action, null, uuid()), action, { code: 422, error: 'license_key is required.', reason: 'bad_request' });
    check(`a blank license_key, ${action}: the same`, (await send(action, '  ', uuid())).error === 'license_key is required.');
    check(`nothing at all, ${action}: license_key is asked for first`, (await ls(action, {})).error === 'license_key is required.');
    db.setSetting('lockdown', '1');
    const locked = await send(action, 'NO-SUCH-KEY-AT-ALL', uuid());
    db.setSetting('lockdown', '0');
    check(`unknown key, ${action}: comes before the kill switch`, locked.code === 404 && locked.error === T.noKey);
  }
  for (const [action, field] of [['activate', 'instance_name'], ['deactivate', 'instance_id']]) for (const key of [mint(), 'NO-SUCH-KEY-AT-ALL']) for (const extra of [{}, { [field]: '' }]) {
    refused(`no ${field} (${Object.keys(extra).length ? 'empty' : 'absent'}, ${key[0] === 'N' ? 'unknown' : 'good'} key)`, await ls(action, { license_key: key, ...extra }), action, { code: 422, error: `${field} is required.`, reason: 'bad_request' });
  }

  const key = mint(), mine = add(key), theirs = add(mint());
  const pcUuid = uuid();
  await login(key, 'SIGNED-PC'); await login(key, pcUuid);
  const before = hwids(key);
  for (const action of ['validate', 'deactivate']) {
    for (const [name, id] of [['unknown', uuid()], ["another key's", theirs], ['malformed', 'abc'], ['with "ls:"', 'ls:' + mine], ["a signed computer's", 'SIGNED-PC'], ["a signed computer's that is a uuid", pcUuid]]) {
      const r = await send(action, key, id);
      refused(`${name} instance_id, ${action}`, r, action, { code: 404, error: T.noInstance, status: 'active', usage: 3, key, reason: 'no_instance' });
      if (action === 'validate') check(`${name} instance_id: instance is null`, r.instance === null);
    }
  }
  check('no computer was removed, signed or old', hwids(key) === before && before.split(',').length === 3);
  await send('deactivate', key, mine);
  check('an instance that ended is not found again', (await send('deactivate', key, mine)).error === T.noInstance && (await send('validate', key, mine)).error === T.noInstance);

  const full = mint({ maxMachines: 1 }), only = add(full);
  refused('no free seat, activate', await send('activate', full), 'activate', { code: 400, error: T.full, status: 'active', key: full, reason: 'seat_limit', id: null });
  check('no free seat: no computer was added', hwids(full) === 'ls:' + only);
  check('no free seat: validate still works, with and without an id', (await send('validate', full, only)).code === 200 && (await send('validate', full)).code === 200);
  add(full);
  const over = await send('validate', full, only);
  check('a key over its limit: old computers go on, the real use is shown', over.code === 200 && over.license_key?.activation_usage === 2 && over.license_key.activation_limit === 1);
});

part('IP limit', async () => {
  const key = mint({ maxIps: 1 }), other = '198.51.100.9';
  const a = await ls('activate', { license_key: key, instance_name: 'PC' }, { ip: other }), id = a.instance?.id;
  check('the first address is remembered', a.code === 200 && db.q('SELECT ip FROM key_ips WHERE key = ?').get(key)?.ip === other);
  refused('second address, activate', await ls('activate', { license_key: key, instance_name: 'PC' }), 'activate', { code: 400, error: T.full, status: 'active', key, reason: 'ip_limit', id: null });
  check('second address, activate: no computer was added', hwids(key) === 'ls:' + id);
  refused('second address, validate', await ls('validate', { license_key: key, instance_id: id }), 'validate', { code: 400, error: T.disabled, status: 'disabled', key, reason: 'ip_limit', id });
  refused('second address, validate without an id', await ls('validate', { license_key: key }), 'validate', { code: 400, error: T.disabled, status: 'disabled', key, reason: 'ip_limit', id: null });
  check('an unknown instance comes before the IP limit', (await ls('validate', { license_key: key, instance_id: uuid() })).error === T.noInstance);
  const d = await ls('deactivate', { license_key: key, instance_id: id });
  check('deactivate works from any address', d.code === 200 && d.deactivated === true);
  const fresh = mint({ maxIps: 1 });
  check('validate alone also remembers the address', (await ls('validate', { license_key: fresh }, { ip: other })).code === 200 && (await login(fresh, 'PC')).reason === 'ip_limit');
});

part('time: first use, timeouts, clean-up', async () => {
  for (const action of ['activate', 'validate']) {
    const key = mint({ days: 30, expiryStart: 'first_use' });
    db.setBanned(key, true);
    await ls(action, { license_key: key, instance_name: 'PC' });
    check(`first-use key, ${action}: a refusal does not start its clock`, db.getKey(key).pending_days === 30);
    db.setBanned(key, false);
    const t = db.now(), r = await ls(action, { license_key: key, instance_name: 'PC' }), row = db.getKey(key);
    check(`first-use key, ${action}: starts its clock and shows the end`, r.code === 200 && row.pending_days === null && Math.abs(row.expires - t - 30 * DAY) < 10 && r.license_key?.expires_at === date(row.expires));
  }
  const key = mint({ maxMachines: 1, machineTimeoutDays: 2 }), id = add(key);
  const t0 = db.now();
  setClock(() => t0 + DAY);
  check('machine timeout: seen in time', (await ls('validate', { license_key: key, instance_id: id })).code === 200);
  setClock(() => t0 + 4 * DAY);
  const v = await ls('validate', { license_key: key, instance_id: id });
  check('machine timeout: unseen too long, so its seat is free', v.code === 404 && v.error === T.noInstance && same(v.license_key, keyPart(key, 'inactive', 0)));
  check('machine timeout: an import may bring it back', gone(key) === 0);
  check('machine timeout: the seat can be used again', (await ls('activate', { license_key: key, instance_name: 'New' })).code === 200);
  setClock(null);
  const left = (event) => db.q('SELECT COUNT(*) c FROM logs WHERE key = ? AND event = ?').get('OLD-LINES', event).c;
  for (const event of ['ls_validate_ok', 'ls_activate_ok', 'ls_validate_fail', 'heartbeat_ok']) db.q('INSERT INTO logs (ts, event, key) VALUES (?,?,?)').run(db.now() - 100 * DAY, event, 'OLD-LINES');
  db.forgetOldHeartbeats(90);
  check('old ls_validate_ok lines go with the old heartbeats, others stay', left('ls_validate_ok') === 0 && left('heartbeat_ok') === 0 && left('ls_activate_ok') === 1 && left('ls_validate_fail') === 1);
});

part('request bodies', async () => {
  const key = mint({ maxMachines: 0, key: 'MiXed-CASE-key-0001' });
  const send = (type, body, action = 'validate') => http(url(action), { type, body });
  const good = (r) => r.status === 200 && r.body?.valid === true && r.body.license_key.key === key;
  const form = `license_key=${key}`, json = JSON.stringify({ license_key: key });
  for (const [name, type, body] of [['form', FORM, form], ['form with a charset', `${FORM}; charset=UTF-8`, form], ['JSON', 'application/json', json], ['JSON with a charset', 'application/json; charset=utf-8', json],
    ['no type, JSON', undefined, json], ['no type, form', undefined, form], ['another type, JSON', 'text/plain', json], ['another type, form', 'text/plain', form],
    ['spaces around the key', FORM, `license_key=+${key}%20`], ['spaces around the key, JSON', 'application/json', JSON.stringify({ license_key: ` ${key} ` })],
    ['the key in other capitals, answered as stored', FORM, `license_key=${key.toLowerCase()}`]]) check(name, good(await send(type, body)));
  const named = async (body, type = FORM) => (await send(type, body, 'activate')).body?.instance?.name;
  check('a name in a form is decoded', await named(`${form}&instance_name=J%C3%B8rgen%27s+PC+%26+co`) === "J\u00F8rgen's PC & co");
  check('a name in JSON', await named(JSON.stringify({ license_key: key, instance_name: "J\u00F8rgen's PC & co" }), 'application/json') === "J\u00F8rgen's PC & co");
  check('control characters are taken out of a name', await named(JSON.stringify({ license_key: key, instance_name: 'My\u0000 \u001B[31mPC\r\n\u007F' }), 'application/json') === 'My [31mPC');
  check('a name is cut at 255 characters', await named(`${form}&instance_name=${'x'.repeat(300)}`) === 'x'.repeat(255));
  for (const [name, type, body] of [['broken JSON', 'application/json', '{"license_key":'], ['broken JSON without a type', undefined, '{"license_key":'], ['a body over 8 KB', FORM, `${form}&x=${'x'.repeat(9000)}`]]) {
    for (const action of Object.keys(FLAG)) {
      const r = await send(type, body, action);
      check(`${name}, ${action}: 400 with CORS`, r.status === 400 && r.headers.get('access-control-allow-origin') === '*');
    }
  }
  for (const body of ['null', '[]', '"x"', '7', '{"license_key":{"toString":1}}', '{"license_key":null}', '{"license_key":{"a":1}}']) {
    const r = await send('application/json', body);
    check(`JSON ${body}: the sender's mistake, not a fault here`, r.status >= 400 && r.status < 500 && r.headers.get('access-control-allow-origin') === '*');
  }
});

part('off, methods, CORS, rate limit', async () => {
  const plain = (r) => { const h = Object.fromEntries(r.headers); delete h.date; return JSON.stringify([r.status, r.text, h]); };
  const key = db.mintKey({ product: 'off' }).key, body = `license_key=${key}`;
  for (const method of ['POST', 'OPTIONS', 'GET']) {
    const sent = method === 'GET' ? { method } : { method, type: FORM, body };
    const nowhere = await http('/no/such/route', sent);
    check(`${method}: an unknown route is a plain 404 without CORS`, nowhere.status === 404 && nowhere.text === '{"error":"not found"}' && !nowhere.headers.has('access-control-allow-origin'));
    for (const [name, p] of [['switched off', url('validate', 'off')], ['no such product', url('validate', 'nope')], ['no such action', url('renew')]]) check(`${method}, ${name}: exactly like an unknown route`, plain(await http(p, sent)) === plain(nowhere));
  }
  store.setProduct('off', { on: true });
  check('switched on: it answers at once', (await http(url('validate', 'off'), { type: FORM, body })).status === 200);
  store.setProduct('off', { on: false });
  check('and off again', (await http(url('validate', 'off'), { type: FORM, body })).status === 404);

  for (const action of Object.keys(FLAG)) {
    const o = await http(url(action), { method: 'OPTIONS' }), h = (n) => o.headers.get('access-control-' + n);
    check(`OPTIONS ${action}: 204 with the CORS headers`, o.status === 204 && o.text === '' && h('allow-origin') === '*' && h('allow-methods') === 'POST, OPTIONS' && h('allow-headers') === 'accept, content-type' && h('max-age') === '86400' && h('allow-credentials') === null);
    for (const method of ['GET', 'PUT', 'DELETE']) {
      const r = await http(url(action), { method });
      check(`${method} ${action}: 405 with CORS`, r.status === 405 && r.headers.get('access-control-allow-origin') === '*');
    }
  }
  const ok = await ls('validate', { license_key: mint() });
  check('success has CORS and is JSON', ok.code === 200 && ok.cors === '*' && /^application\/json/.test(ok.type));
  check('the signed addresses have no CORS header', !(await http('/v1/products/app/init', { type: 'application/json', body: '{}' })).headers.has('access-control-allow-origin'));

  const max = cfg.rateMax, good = { license_key: mint() };
  cfg.rateMax = 2;
  try {
    const ip = '198.51.100.77';
    for (let i = 0; i < 4; i++) await http(url('validate'), { method: 'OPTIONS', ip });
    const codes = [(await ls('validate', good, { ip })).code, (await ls('activate', { ...good, instance_name: 'PC' }, { ip })).code];
    const slow = await ls('validate', good, { ip });
    check('OPTIONS is not counted', codes.join() === '200,200');
    check('too many requests: 429 with CORS', slow.code === 429 && same(slow.body, { error: 'slow down' }) && slow.cors === '*');
    check('OPTIONS still answers then', (await http(url('validate'), { method: 'OPTIONS', ip })).status === 204);
    check('the limit is shared with the signed addresses, and per visitor', (await http('/v1/products/app/init', { ip, type: 'application/json', body: '{}' })).status === 429 && (await ls('validate', good, { ip: '198.51.100.78' })).code === 200);
  } finally { cfg.rateMax = max; }
});

part('a fault here is never the customer\'s fault', async () => {
  const key = mint(), id = add(key);
  const sent = { activate: { license_key: key, instance_name: 'PC' }, validate: { license_key: key, instance_id: id }, deactivate: { license_key: key, instance_id: id } };
  const broken = async (name, on, off) => {
    for (const action of Object.keys(FLAG)) {
      db.q(on[action] || on).run();
      let r;
      try { r = await ls(action, sent[action]); } finally { db.q(off).run(); }
      check(`${name}, ${action}: 500 with CORS and no details`, r.code === 500 && r.cors === '*' && same(r.body, { error: 'server error' }));
    }
  };
  // The database itself fails, so it doesn't matter how the code is put together.
  const trigger = (when) => `CREATE TRIGGER boom BEFORE ${when} BEGIN SELECT RAISE(ABORT, 'secret detail'); END`;
  await broken('a write fails', { activate: trigger('INSERT ON machines'), validate: trigger('UPDATE ON machines'), deactivate: trigger('DELETE ON machines') }, 'DROP TRIGGER boom');
  check('nothing was half done', hwids(key) === 'ls:' + id && db.getKey(key).uses === 0 && gone(key) === 0 && machine(key, id).last_seen === null);
  const fresh = mint(); // it has no number yet: giving it one is the last write of an activate
  db.q("CREATE TRIGGER boom BEFORE UPDATE OF ls_id ON keys BEGIN SELECT RAISE(ABORT, 'secret detail'); END").run();
  const late = await ls('activate', { license_key: fresh, instance_name: 'PC' });
  db.q('DROP TRIGGER boom').run();
  check('an activate that fails at the end takes no seat', late.code === 500 && hwids(fresh) === '');
  db.q(trigger('INSERT ON logs')).run();
  const unlogged = await ls('activate', { license_key: fresh, instance_name: 'PC' });
  db.q('DROP TRIGGER boom').run();
  check('nor does one that cannot be logged, and a retry works', unlogged.code === 500 && hwids(fresh) === '' && (await ls('activate', { license_key: fresh, instance_name: 'PC' })).code === 200);
  await broken('the keys cannot be read', 'ALTER TABLE keys RENAME TO keys_away', 'ALTER TABLE keys_away RENAME TO keys');
  check('afterwards it works again', (await ls('validate', sent.validate)).code === 200);
});

part('seats shared with signed computers', async () => {
  const key = mint({ maxMachines: 2 });
  check('a signed computer takes one', (await login(key, 'PC-A')).status === 'ok');
  const a = await ls('activate', { license_key: key, instance_name: 'B' });
  check('an activation takes the other, and counts both', a.code === 200 && a.license_key?.activation_usage === 2);
  check('both sides are full', (await ls('activate', { license_key: key, instance_name: 'C' })).error === T.full && (await login(key, 'PC-C')).reason === 'seat_limit');
  await ls('deactivate', { license_key: key, instance_id: a.instance?.id });
  const c = await login(key, 'PC-C');
  check('a seat given back here is free there', c.status === 'ok' && c.seats_used === 2);
  await signed('deactivate', { key, hwid: 'PC-C', nonce: 'n' });
  check('and the other way round', (await ls('activate', { license_key: key, instance_name: 'D' })).code === 200 && hwids(key).startsWith('PC-A,ls:'));

  const race = mint({ maxMachines: 2 });
  const many = await Promise.all(Array.from({ length: 6 }, (_, i) => ls('activate', { license_key: race, instance_name: 'PC ' + i })));
  check('six at once on two seats: exactly two get one', many.filter((r) => r.code === 200).length === 2 && many.filter((r) => r.error === T.full).length === 4 && db.machinesOf(race).length === 2);

  const hop = mint({ maxMachines: 1 });
  let rounds = 0;
  for (let i = 0; i < 5; i++) {
    const r = await ls('activate', { license_key: hop, instance_name: 'PC' });
    if (r.code === 200 && (await ls('deactivate', { license_key: hop, instance_id: r.instance.id })).code === 200) rounds++;
  }
  check('more than 3 deactivations in 30 days work', rounds === 5);
  let given = 0;
  for (let i = 0; i < 4; i++) { await login(hop, 'PC-' + i); if ((await signed('deactivate', { key: hop, hwid: 'PC-' + i, nonce: 'n' })).status === 'ok') given++; }
  check('they do not use up the signed side\'s 3', given === 3 && releasesOf(hop) === 3);
  db.resetHwid(hop);
  const late = await ls('activate', { license_key: hop, instance_name: 'PC' });
  check('and are not stopped by it', (await ls('deactivate', { license_key: hop, instance_id: late.instance?.id })).code === 200 && releasesOf(hop) === 3);
});

part('meta, and the buyer\'s privacy', async () => {
  const ORDER = 'store_id,order_id,order_item_id,product_id,product_name,variant_id,variant_name,customer_id,customer_name,customer_email';
  const metaFor = async (key) => (await ls('validate', { license_key: key })).meta;
  const own = mint();
  const m = await metaFor(own);
  check('a key made here: numbers 0, the product\'s name, the rest empty', Object.keys(m || {}).join() === ORDER && same(Object.values(m), [0, 0, 0, 0, 'My App', 0, 'Default', 0, '', 'jo@example.com']));
  check('a key without an email: ""', (await metaFor(mint({ email: null })))?.customer_email === '');
  store.saveProductMeta('app', { store_id: 11, product_id: 14, product_name: 'Shop App', variant_id: 15, variant_name: 'Pro' });
  check('then the product\'s store, product and variant', same(Object.values(await metaFor(own) || {}), [11, 0, 0, 14, 'Shop App', 15, 'Pro', 0, '', 'jo@example.com']));
  store.saveKey(own, { id: 900, meta: { order_id: 22, variant_id: 25, customer_id: 26, customer_name: 'Jo Doe' } });
  check('the key\'s own come first, each on its own', same(Object.values(await metaFor(own) || {}), [11, 22, 0, 14, 'Shop App', 25, 'Pro', 26, 'Jo Doe', 'jo@example.com']));

  const id = add(own), again = add(own), sent = { license_key: own, instance_name: 'PC', instance_id: id };
  store.setProduct('app', { hideBuyer: true });
  const hidden = [await ls('validate', sent), await ls('activate', sent), await ls('deactivate', sent), await ls('deactivate', sent)];
  db.setBanned(own, true);
  for (const action of Object.keys(FLAG)) hidden.push(await ls(action, { ...sent, instance_id: again }));
  db.setBanned(own, false);
  check('hidden: no name or email in any reply, refusals too', hidden.map((r) => r.code).join() === '200,200,200,404,400,400,400' && hidden.every((r) => Object.keys(r.meta || {}).join() === ORDER && r.meta.customer_name === '' && r.meta.customer_email === '' && r.meta.customer_id === 26 && !/Jo Doe|jo@example/.test(JSON.stringify(r.body))));
  store.setProduct('app', { hideBuyer: false });
  check('shown again when switched back', (await metaFor(own))?.customer_name === 'Jo Doe');

  const used = () => db.getProduct('app').ls_last_used, clear = () => db.q('UPDATE products SET ls_last_used = NULL').run();
  clear(); await ls('validate', { license_key: 'NO-SUCH-KEY-AT-ALL' });
  check('"last used" ignores unknown keys', used() === null);
  db.setBanned(own, true); const r = await ls('validate', { license_key: own }); db.setBanned(own, false);
  check('and counts a real key, refused or not', r.code === 400 && used() != null && db.getProduct('other').ls_last_used === null);
});

part('old activations on the signed addresses', async () => {
  db.createPolicy('app', { name: 'trial', kind: 'trial', days: 7 });
  const key = mint({ offlineDays: 7 }), id = add(key), minted = db.listKeys().length;
  await releases.add({ product: 'app', version: '1.0.0' }, Readable.from([Buffer.from('file')]));
  releases.setPublished('app', 'stable', '1.0.0', true);
  for (const [name, hwid] of [['as stored', 'ls:' + id], ['in capitals', 'LS:' + id.toUpperCase()], ['with spaces', ` ls:${id} `], ['of no key', 'ls:' + uuid()]]) {
    const lic = await login(key, hwid);
    check(`license, ${name}: signed bad_request`, lic.code === 200 && lic.status === 'fail' && lic.reason === 'bad_request' && lic.fields === 'v,t,product,status,reason,challenge,ts');
    for (const [action, code, t] of [['heartbeat', 200, 'heartbeat'], ['deactivate', 200, 'deactivate'], ['trial', 200, 'trial'], ['offline', 200, 'offline_refused'], ['download', 403, 'download_refused']]) {
      const r = await signed(action, { key, hwid, nonce: 'n1' });
      check(`${action}, ${name}: signed bad_request`, r.code === code && r.t === t && r.status === 'fail' && r.reason === 'bad_request' && r.nonce === 'n1');
    }
    const old = [await login(key, hwid, { prefix: '/api/' }), await signed('heartbeat', { key, hwid, nonce: 'n' }, { prefix: '/api/' })];
    check(`/api/license and /api/heartbeat, ${name}: the same`, old.every((r) => r.code === 200 && r.status === 'fail' && r.reason === 'bad_request'));
    const err = (() => { try { offline.issue(db.getProduct('app'), db.getKey(key), hwid, 7); return null; } catch (e) { return e; } })();
    check(`offline.issue, ${name}: refused with 400`, err instanceof AdminError && err.status === 400);
  }
  cfg.adminApi = true;
  const api = await fetch(`${base}/v1/admin/keys/${key}/offline`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${adminToken.load()}` }, body: JSON.stringify({ hwid: 'ls:' + id, days: 7 }) });
  cfg.adminApi = false;
  cfg.adminApi = true;
  const shown = await (await fetch(`${base}/v1/admin/keys/${key}`, { headers: { authorization: `Bearer ${adminToken.load()}` } })).json();
  cfg.adminApi = false;
  check('the admin API lists machines with the same fields as before', JSON.stringify(Object.keys((shown.key?.machines || shown.machines)[0])) === '["hwid","first_seen","last_seen"]');
  check('the admin API makes no offline file for one', api.status === 400 && !(await api.text()).includes('sig'));
  const cli = spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'admin.js'), 'offline', key, 'ls:' + id, '--days', '7'], { encoding: 'utf8', cwd: require('./_tmpenv').dir });
  check('nor does the command line', cli.status !== 0 && !/"sig"/.test(cli.stdout));
  const m = machine(key, id);
  check('none of that touched the activation or made a key', hwids(key) === 'ls:' + id && m.last_seen === null && m.offline_until === null && gone(key) === 0 && db.listKeys().length === minted);
  db.blockAdd('hwid', 'LS:' + id.toUpperCase());
  const blocked = await ls('validate', { license_key: key, instance_id: id });
  db.blockRemove('hwid', 'LS:' + id.toUpperCase());
  check('one blocked by hand in capitals is blocked, and can be unblocked', blocked.code === 400 && !db.blocked('ls:' + id, null));
  const odd = 'ls:ABCDEF-' + '0'.repeat(29); // 36 signs, but not an instance id
  db.blockAdd('hwid', odd);
  check('another name that starts with "ls:" is blocked as it was typed', db.blocked(odd, null) && (await login(key, odd)).reason === 'blocked');
  db.blockRemove('hwid', odd);
  db.q('INSERT INTO machines (key, hwid, first_seen) VALUES (?, ?, ?)').run(key, 'ls:null', db.now());
  check('a computer that calls itself "ls:null" is no old activation', store.activations(key).map((a) => a.id).join() === id);
  db.releaseMachine(key, 'ls:null');
  check('other names that start with "ls:" work as before', (await login(key, 'ls:my-pc')).status === 'ok' && (await signed('heartbeat', { key, hwid: 'ls:my-pc', nonce: 'n' })).status === 'ok');
});

part('signed replies keep their exact fields', async () => {
  const key = mint({ offlineDays: 7 }), full = mint({ maxMachines: 1 });
  add(full); add(key);
  const OK = 'plan,expires,secret,epoch,kind,features,meta';
  const is = (name, r, fields) => check(name, r.fields === fields);
  is('init', await signed('init', { nonce: 'n' }), 'v,t,product,success,sessionid,challenge,nonce,ts');
  const lic = await login(key, 'PC-1');
  is('license', lic, `v,t,product,status,challenge,nonce,hwid,${OK},seats,seats_used,concurrent,hb_interval,ts`);
  is('license, refused', await login(full, 'PC-1'), 'v,t,product,status,reason,challenge,ts');
  is('heartbeat', await signed('heartbeat', { key, hwid: 'PC-1', nonce: 'n' }), `v,t,product,status,nonce,hwid,kid,${OK},ts`);
  is('heartbeat, refused', await signed('heartbeat', { key: full, hwid: 'PC-1', nonce: 'n' }), 'v,t,product,status,reason,nonce,ts');
  is('trial', await signed('trial', { hwid: 'PC-T', nonce: 'n' }), 'v,t,product,hwid,nonce,status,key,expires,existing,ts');
  is('trial, refused', await signed('trial', { hwid: '', nonce: 'n' }), 'v,t,product,hwid,nonce,status,reason,ts');
  is('offline', await signed('offline', { key, hwid: 'PC-2', nonce: 'n' }), 'v,t,product,key,hwid,plan,kind,features,meta,expires,issued,valid_until');
  is('offline, refused', await signed('offline', { key: full, hwid: 'PC-2', nonce: 'n' }), 'v,t,product,status,reason,hwid,nonce,ts');
  is('download, refused', await signed('download', { key: full, hwid: 'PC-2', nonce: 'n' }), 'v,t,product,status,reason,hwid,nonce,ts');
  is('deactivate', await signed('deactivate', { key, hwid: 'PC-1', nonce: 'n' }), 'v,t,product,status,nonce,ts');
  is('deactivate, refused', await signed('deactivate', { key, hwid: 'PC-1', nonce: 'n' }), 'v,t,product,status,reason,nonce,ts');
  const legacy = { prefix: '/api/' };
  is('/api/license', await login(key, 'PC-3', legacy), 'v,t,status,challenge,nonce,hwid,plan,expires,secret,epoch,ts');
  is('/api/heartbeat', await signed('heartbeat', { key, hwid: 'PC-3', nonce: 'n' }, legacy), 'v,t,status,nonce,plan,expires,secret,epoch,ts');
  is('/api/license, refused', await login(full, 'PC-3', legacy), 'v,t,status,reason,challenge,ts');
});

void (async () => {
  db.createProduct({ id: 'app', name: 'My App' }); db.createProduct({ id: 'other' }); db.createProduct({ id: 'off' });
  store.setProduct('app', { on: true }); store.setProduct('other', { on: true });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  for (const [name, fn] of parts) {
    console.log(name);
    // One part that stops must not hide the others.
    try { await fn(); } catch (e) { console.log(e); check(`${name}: ran to its end`, false); }
    setClock(null);
  }
  console.log('secrets');
  const K = kc.loadSecret(db.getProduct('app')), text = replies.join('\n');
  check('there were answers to search', /"license_key":\{/.test(text));
  check('no reply has a signature, the secret K, an offline file or a real computer\'s id', !/"(sig|data|secret|challenge|valid_until|hwid|machines)"/.test(text) && ![K.toString('base64'), K.toString('hex'), 'SIGNED-PC', 'PC-A', 'secret detail'].some((s) => text.includes(s)));
  server.close();
  done();
})();
