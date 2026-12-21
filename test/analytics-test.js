'use strict';
// Analytics read-outs (requests per day, keys failing most) and the panel endpoints for the
// limits, metadata and blocklist screens.
const { check, done } = require('./_tmpenv'); // must load first: throwaway DB + keys
process.env.KEYSTAMP_ADMIN_TOKEN = 'test-admin-token-xyz';
const db = require('../src/db');
const { server } = require('../bin/webadmin');

async function main() {
  db.open();
  db.createProduct({ id: 'app', name: 'App' });
  const k1 = db.mintKey({ product: 'app', maxMachines: 0 }).key;
  const k2 = db.mintKey({ product: 'app', maxMachines: 0 }).key;
  const log = (event, key, o = {}) => db.log(event, { key, product: 'app', ...o });
  log('license_ok', k1, { hwid: 'A', ip: '1.1.1.1' }); log('license_ok', k1, { hwid: 'A', ip: '1.1.1.1' });
  log('heartbeat_ok', k1, { hwid: 'A', ip: '1.1.1.1' });
  for (const [i, ip] of ['1.1.1.1', '2.2.2.2', '3.3.3.3'].entries()) log('license_fail', k1, { hwid: 'H' + i, ip, detail: 'ip_limit' });
  log('heartbeat_fail', k1, { hwid: 'H0', ip: '1.1.1.1', detail: 'expired' });
  log('license_fail', k2, { hwid: 'B', ip: '9.9.9.9', detail: 'banned' });
  log('license_fail', 'NOT-A-KEY', { hwid: 'C', ip: '8.8.8.8', detail: 'invalid_key' });

  const days = db.requestsPerDay(30);
  const today = days.at(-1);
  check('requestsPerDay gives one entry per day, oldest first', days.length === 30 && days[0].day < today.day);
  check('requestsPerDay counts ok, fail and heartbeat', today.ok === 2 && today.fail === 5 && today.heartbeat === 1);
  check('older days are zero', days.slice(0, 29).every((d) => !d.ok && !d.fail && !d.heartbeat));

  const top = db.topFailingKeys(30);
  check('topFailingKeys ranks by failures and skips unknown keys', top.length === 2 && top[0].key === k1 && top[0].fails === 4 && top[1].key === k2);
  check('topFailingKeys reports most common reason', top[0].reason === 'ip_limit' && top[1].reason === 'banned');
  check('topFailingKeys counts distinct IPs and machines', top[0].ips === 3 && top[0].machines === 3);

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const setup = await fetch(base + '/admin/api/auth/setup', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: 'test-admin-token-xyz', password: 'correct horse battery staple' }) });
  const csrf = (await setup.json()).csrf, cookie = setup.headers.get('set-cookie').split(';')[0];
  const call = async (p, body) => {
    const r = await fetch(base + p, { method: body ? 'POST' : 'GET', headers: { cookie, 'x-csrf-token': csrf, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    return { status: r.status, data: await r.json() };
  };

  const ov = (await call('/admin/api/overview')).data;
  check('overview carries requests30d and failingKeys', ov.requests30d.length === 30 && ov.failingKeys.length === 2);

  check('ips endpoint sets the limit', (await call('/admin/api/ips', { key: k1, ips: 4 })).data.key.key === k1 && db.getKey(k1).max_ips === 4);
  check('ips endpoint refuses a bad number', (await call('/admin/api/ips', { key: k1, ips: -2 })).status === 400);
  check('metadata endpoint saves an object', (await call('/admin/api/metadata', { key: k1, metadata: '{"tier":"pro"}' })).status === 200 && db.keyStats(k1).metadata.tier === 'pro');
  check('metadata endpoint refuses an array', (await call('/admin/api/metadata', { key: k1, metadata: '[1]' })).status === 400);
  const stats = (await call('/admin/api/key?key=' + k1)).data;
  check('key drawer data has the new fields', stats.max_ips === 4 && 'pending_days' in stats && 'machine_timeout_days' in stats);

  const pol = await call('/admin/api/policy-save', { product: 'app', name: 'trialish', kind: 'trial', days: 7, maxMachines: 1, max_ips: 2, ip_timeout_days: 3, machine_timeout_days: 5, expiry_start: 'first_use', metadata: '{"a":1}' });
  check('policy save takes limits, first-use expiry and metadata', pol.status === 200 && pol.data.policy.max_ips === 2 && pol.data.policy.expiry_start === 'first_use' && pol.data.policy.machine_timeout_days === 5);
  const pk = (await call('/admin/api/mint', { product: 'app', policy: 'trialish' })).data;
  check('a first-use key shows pending_days in the keys list', pk.row.pending_days === 7 && pk.row.expires == null);
  check('policy save refuses bad metadata', (await call('/admin/api/policy-save', { product: 'app', name: 'bad', kind: 'perpetual', maxMachines: 1, metadata: 'nope' })).status === 400);

  check('block adds a machine', (await call('/admin/api/block', { kind: 'hwid', value: 'PIRATE', note: 'leaked' })).data.blocklist.length === 1);
  check('blocklist lists it', (await call('/admin/api/blocklist')).data.blocklist[0].value === 'PIRATE');
  check('block refuses an unknown kind', (await call('/admin/api/block', { kind: 'email', value: 'x' })).status === 400);
  check('unblock removes it', (await call('/admin/api/block', { kind: 'hwid', value: 'PIRATE', remove: true })).data.blocklist.length === 0);
  check('unblock of something absent is 404', (await call('/admin/api/block', { kind: 'ip', value: '1.2.3.4', remove: true })).status === 404);
  server.close(); done();
}
main().catch((e) => { console.error(e); process.exit(1); });
