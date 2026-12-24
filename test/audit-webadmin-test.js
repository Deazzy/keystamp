'use strict';
// Web admin: bulk actions are all or nothing, chart caching, plan errors, upload time, re-enabling a login.
const { check, done } = require('./_tmpenv');
process.env.KEYSTAMP_ADMIN_TOKEN = 'test-admin-token-xyz';

const db = require('../src/db');
const team = require('../src/team');
const webhooks = require('../src/webhooks');
const { server } = require('../bin/webadmin');

const PW = 'correct horse battery staple', SUP = 'support person passphrase';

async function main() {
  db.open();
  db.createProduct({ id: 'app', name: 'App' });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  let cookie = '', csrf = '';
  const req = async (p, body) => {
    const r = await fetch(base + p, { method: body === undefined ? 'GET' : 'POST', headers: { cookie, 'x-csrf-token': csrf, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, data: await r.json(), setCookie: r.headers.get('set-cookie') };
  };
  const setup = await req('/admin/api/auth/setup', { token: 'test-admin-token-xyz', password: PW });
  cookie = setup.setCookie.split(';')[0]; csrf = setup.data.csrf;

  // ---- bulk: all or nothing ---------------------------------------------------------
  const sent = [];
  webhooks.setSender(async (_url, _secret, event) => { sent.push(event); return { code: 200 }; });
  webhooks.add('https://hooks.example.com/x', '*');
  const near = db.mintKey({ product: 'app', days: 30 }).key, far = db.mintKey({ product: 'app', days: 2_900_000 }).key;
  const before = db.getKey(near).expires;
  const count = (sql) => db.q(sql).get().c;
  const extendLogs = () => count("SELECT COUNT(*) c FROM logs WHERE event = 'admin_extend'");
  const queued = () => count('SELECT COUNT(*) c FROM webhook_deliveries');
  const bad = await req('/admin/api/bulk', { action: 'extend', keys: [near, far], days: 36_500 });
  await new Promise((r) => setTimeout(r, 50));
  check('a bulk extend one key cannot take is refused with the reason', bad.status === 400 && /out of range/.test(bad.data.error));
  check('and leaves every key as it was', db.getKey(near).expires === before);
  check('and leaves no log line, and queues or sends no webhook', extendLogs() === 0 && queued() === 0 && sent.length === 0);

  const good = await req('/admin/api/bulk', { action: 'extend', keys: [near, 'NOPE-KEY'], days: 10 });
  await new Promise((r) => setTimeout(r, 50));
  check('a key that is skipped does not undo the others', good.data.ok === 1 && good.data.failed.length === 1 && db.getKey(near).expires === before + 10 * 86_400);
  check('a bulk action that worked is logged and sent once', extendLogs() === 1 && sent.join() === 'key.updated');

  const many = [near, ...Array.from({ length: 2000 }, (_, i) => 'NOPE-' + i)];
  const over = await req('/admin/api/bulk', { action: 'ban', keys: many });
  check('over 2000 keys is refused, says so, and changes nothing', over.status === 400 && /2001 keys.*at most 2000/.test(over.data.error) && db.getKey(near).banned === 0);
  const huge = await req('/admin/api/bulk', { action: 'ban', keys: Array.from({ length: 10_000 }, (_, i) => 'MYAPP-AAAAA-BBBBB-CCCCC-' + i) });
  check('the message also arrives for a very large selection', huge.status === 400 && /at most 2000/.test(huge.data.error));
  check('exactly 2000 keys are accepted', (await req('/admin/api/bulk', { action: 'ban', keys: many.slice(0, 2000) })).data.ok === 1 && db.getKey(near).banned === 1);

  // ---- overview: charts once a minute, the rest live ----------------------------------
  const realNow = Date.now;
  let clock = Math.floor(realNow() / 60_000) * 60_000 + 60_000;
  Date.now = () => clock;
  const today = (o) => o.requests30d.at(-1).ok;
  const a = (await req('/admin/api/overview')).data;
  db.log('license_ok', { key: far, hwid: 'HW', product: 'app' });
  db.setSetting('lockdown', '1');
  const b = (await req('/admin/api/overview')).data;
  check('charts are reused within the minute', today(b) === today(a));
  check('live values are not: lockdown, checks and who is online', a.lockdown === false && b.lockdown === true
    && b.activity.ok1h === a.activity.ok1h + 1 && b.keys.online === a.keys.online + 1);
  clock += 60_000;
  check('charts are worked out again a minute later', today((await req('/admin/api/overview')).data) === today(a) + 1);
  Date.now = realNow;
  db.setSetting('lockdown', '0');

  // ---- plan errors ----------------------------------------------------------------------
  const plan = { product: 'app', name: 'pro', kind: 'perpetual', days: 30 };
  const d = await req('/admin/api/policy-save', { ...plan, days: 99_999_999 });
  check('too many days gives the reason, not a server error', d.status === 400 && /days/.test(d.data.error));
  const m = await req('/admin/api/policy-save', { ...plan, maxMachines: 9_999_999_999 });
  check('too many machines gives the reason, not a server error', m.status === 400 && /limits/.test(m.data.error));
  check('neither plan was saved', db.getPolicy('app', 'pro') === null);

  // ---- uploads and fonts ------------------------------------------------------------------
  check('a request may take an hour, and no longer', server.requestTimeout === 3_600_000);
  check('headers must still arrive within a minute', server.headersTimeout > 0 && server.headersTimeout <= 60_000);
  const css = await (await fetch(base + '/assets/app.css')).text();
  const font = await fetch(base + /\/assets\/fonts\/[\w.-]+\.woff2/.exec(css)[0]);
  await font.arrayBuffer();
  check('fonts may be kept by the browser', font.status === 200 && font.headers.get('cache-control') === 'public, max-age=86400');

  // ---- re-enabling a login ------------------------------------------------------------------
  await team.addUser('sam', 'support', SUP);
  const disabled = () => !!team.getUser('sam').disabled;
  check('disabling a login needs no password', (await req('/admin/api/team/user-disable', { name: 'sam', on: true })).status === 200 && disabled());
  const none = await req('/admin/api/team/user-disable', { name: 'sam', on: false });
  check('enabling it without the owner password is refused', none.status === 401 && none.data.field === 'password' && disabled());
  check('a wrong password is refused, also when "on" is left out', (await req('/admin/api/team/user-disable', { name: 'sam', password: 'nope nope nope nope' })).status === 401 && disabled());
  check('the owner password enables it', (await req('/admin/api/team/user-disable', { name: 'sam', on: false, password: PW })).status === 200 && !disabled());

  server.close();
  done();
}
main().catch((e) => { console.error(e); process.exit(1); });
