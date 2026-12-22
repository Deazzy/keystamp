'use strict';
// Regression checks for the security review of the Lukittu-gap features: each block reproduces
// one finding and checks it is fixed.
const { check, done } = require('./_tmpenv'); // must load first: throwaway DB + keys
const fs = require('node:fs');
const http = require('node:http');
const Database = require('better-sqlite3');
const { Readable } = require('node:stream');
const L = require('../src/licensing');
const db = require('../src/db');
const ops = require('../src/admin-ops');
const offline = require('../src/offline');
const team = require('../src/team');
const webhooks = require('../src/webhooks');
const releases = require('../src/releases');

const T = 1_800_000_000, DAY = 86_400;
let t = T;
L.setClock(() => t);
db.open();
const p = db.createProduct({ id: 'rev' });
const throws = (fn) => { try { fn(); return false; } catch { return true; } };

async function main() {
  // 1. Auto-cleanup must not hand the same machine a second free trial, or drop billing records.
  db.createPolicy('rev', { name: 'trial', kind: 'trial', days: 7 });
  const tr = db.startTrial(p, 'HWID-1');
  const banned = db.mintKey({ product: 'rev', days: 1 }).key; db.setBanned(banned, true, 'dispute');
  const sub = db.mintKey({ product: 'rev', days: 1 }).key; db.setBilling(sub, { subscriptionRef: 'sub_1' });
  const plain = db.mintKey({ product: 'rev', days: 1 }).key;
  t += 30 * DAY;
  db.setRuntime('deleteExpiredAfterDays', 10);
  db.purgeExpiredKeys();
  check('cleanup: the trial machine still gets its old trial back', db.startTrial(p, 'HWID-1').existing === true && !!db.getKey(tr.key));
  check('cleanup: banned and subscription keys are kept', !!db.getKey(banned) && !!db.getKey(sub));
  check('cleanup: an ordinary expired key is removed', !db.getKey(plain));

  // 4. A password reset or remove + re-add from another process ends the old web session.
  await team.addUser('sam', 'support', 'correct horse battery staple 1');
  const sess = { user: 'sam', stamp: team.sessionStamp('sam') };
  check('session: valid before the reset', team.liveRole(sess) === 'support');
  await team.resetPassword('sam', 'correct horse battery staple 2');
  check('session: ends after a password reset', team.liveRole(sess) === null);
  const s2 = { user: 'sam', stamp: team.sessionStamp('sam') };
  team.removeUser('sam');
  await team.addUser('sam', 'support', 'correct horse battery staple 3');
  check('session: does not come back when the name is reused', team.liveRole(s2) === null);

  // 5. Named users can't be owners (they have no 2FA step).
  let refused = false;
  try { await team.addUser('boss', 'owner', 'correct horse battery staple 4'); } catch { refused = true; }
  check('team: named owner accounts are refused', refused);

  // 6. An admin-issued offline file starts a first-use key's clock and can't outlive it.
  db.createPolicy('rev', { name: 'bundle', kind: 'subscription', days: 30, expiryStart: 'first_use' });
  const fu = db.mintKey({ product: 'rev', policy: 'bundle' });
  const { validUntil } = offline.issue(p, fu, 'PC', 365);
  check('offline: the clock starts', db.getKey(fu.key).pending_days === null && db.getKey(fu.key).expires === t + 30 * DAY);
  check('offline: the file ends with the key', validUntil === t + 30 * DAY);

  // 7. IPv6 counts per /64, and IPv4 behind an IPv6 socket matches plain IPv4.
  check('ip: ::ffff:1.2.3.4 is 1.2.3.4', db.ipKey('::ffff:1.2.3.4') === '1.2.3.4');
  check('ip: IPv6 is grouped by /64', db.ipKey('2001:db8:0:1::5') === db.ipKey('2001:db8:0:1:aaaa:bbbb:cccc:dddd'));
  check('ip: another /64 is another address', db.ipKey('2001:db8:0:2::5') !== db.ipKey('2001:db8:0:1::5'));
  const k6 = db.mintKey({ product: 'rev', maxMachines: 0, maxIps: 1 }).key;
  check('ip: rotating privacy addresses use one slot', db.evaluateKey(p, k6, 'A', '2001:db8:0:1::5').ok && db.evaluateKey(p, k6, 'A', '2001:db8:0:1::9').ok);
  db.blockAdd('ip', '9.9.9.9');
  check('block: plain IPv4 entry matches the IPv4-mapped form', db.blocked('X', '::ffff:9.9.9.9') === 'ip');
  db.blockAdd('ip', '2001:db8:dead:beef::1');
  check('block: an IPv6 entry covers its /64', db.blocked('X', '2001:db8:dead:beef::77') === 'ip');
  check('block: removing by the typed address works', db.blockRemove('ip', '2001:db8:dead:beef::1') === 1);

  // Code review: a full reset frees IP slots too; loopback can't be blocked (behind a tunnel it is everyone).
  const kr = db.mintKey({ product: 'rev', maxMachines: 0, maxIps: 1 }).key;
  db.evaluateKey(p, kr, 'A', '5.5.5.5');
  check('reset: a second IP is refused before the reset', db.evaluateKey(p, kr, 'A', '6.6.6.6').reason === 'ip_limit');
  ops.perform('reset-hwid', kr, {}, { via: 'test' });
  check('reset: after "reset machines" the customer\'s new IP works', db.evaluateKey(p, kr, 'A', '6.6.6.6').ok);
  check('block: loopback is refused', throws(() => db.blockAdd('ip', '127.0.0.1')) && throws(() => db.blockAdd('ip', '::ffff:127.0.0.1')));
  db.open().prepare("INSERT INTO blocklist (kind, value, created) VALUES ('ip', '127.0.0.1', 0)").run(); // e.g. from an older version
  check('block: a stored loopback entry never blocks tunnel traffic', db.blocked('X', '127.0.0.1') === null);

  // 8. The remaining private IPv6 forms are refused as webhook targets.
  for (const ip of ['::127.0.0.1', 'fec0::1', '2002:7f00:1::1', '::ffff:7f00:1', '169.254.169.254'])
    check(`ssrf: ${ip} refused`, webhooks.isPrivateIp(ip));
  check('ssrf: a public address is allowed', !webhooks.isPrivateIp('93.184.216.34'));
  check('ssrf: http:// refused', throws(() => webhooks.checkUrl('http://example.com/hook')));

  // 11. Saving a policy without the new fields keeps them; metadata needs a value.
  db.createPolicy('rev', { name: 'gold', maxIps: 3, machineTimeoutDays: 9, metadata: { tier: 'gold' } });
  const g = db.createPolicy('rev', { name: 'gold', kind: 'perpetual' }); // like an older API client
  check('policy: an old-style save keeps the new fields', g.max_ips === 3 && g.machine_timeout_days === 9 && g.metadata.tier === 'gold');
  const km = db.mintKey({ product: 'rev', policy: 'gold' }).key;
  check('metadata: a request without metadata is refused, not a silent wipe',
    throws(() => ops.perform('metadata', km, {}, { via: 'test' })) && db.metaOf(db.getKey(km)).tier === 'gold');

  // 12. One key can't pull the same file over and over.
  await releases.add({ product: 'rev', version: '1.0.0', name: 'app.zip' }, Readable.from([Buffer.from('payload')]));
  releases.setPublished('rev', 'stable', '1.0.0', true);
  const kd = db.mintKey({ product: 'rev', maxMachines: 1 }).key;
  db.evaluateKey(p, kd, 'DL');
  const fake = () => { const r = { code: 0, writeHead(c) { r.code = c; }, end() {}, on() { return r; }, once() { return r; }, emit() {}, write() { return true; }, destroy() {} }; return r; };
  let last = 0;
  for (let i = 0; i < 21; i++) {
    const res = fake();
    await releases.download({ res, ip: '8.8.8.8', product: p }, { body: {}, key: kd, hwid: 'DL' });
    last = res.code;
  }
  check('download: the 21st download in a day is refused', last === 429);

  // 10. Two uploads of the same version: the loser must not delete the winner's file.
  const up = (body) => releases.add({ product: 'rev', version: '2.0.0', name: 'a.zip' }, Readable.from([Buffer.from(body)]));
  const res2 = await Promise.allSettled([up('first'), up('second')]);
  const won = releases.list('rev').find((r) => r.version === '2.0.0');
  check('upload race: one wins, one gets 409', res2.filter((r) => r.status === 'fulfilled').length === 1);
  check('upload race: the winner\'s file is still on disk', !!won && fs.existsSync(releases.filePath(won)));

  await audit();
  done();
}

// ---- December 2026 audit of the license server ----------------------------------------------
async function audit() {
  const other = new Database(process.env.KEYSTAMP_DB, { timeout: 0 }); // stands in for the web admin's process
  const poke = other.prepare("INSERT INTO settings (k, v) VALUES ('poke', '1') ON CONFLICT(k) DO UPDATE SET v = v + 1");

  // The other process tries to write before every single statement of each operation.
  const proto = Object.getPrototypeOf(db.open().prepare('SELECT 1'));
  const ops3 = { get: proto.get, run: proto.run, all: proto.all };
  const k = db.mintKey({ product: 'rev', maxMachines: 5, maxIps: 5 }).key;
  let points = 0, broke = 0, n = 0;
  const operations = {
    login: () => db.evaluateKey(p, k, 'M1', '4.4.4.4'), heartbeat: () => db.heartbeatCheck(p, k, 'M1', '4.4.4.4'),
    trial: () => db.startTrial(p, 'race-' + n, null, '4.4.' + n + '.1'), ban: () => ops.perform('ban', db.mintKey({ product: 'rev' }).key),
    'give a seat back': () => { db.evaluateKey(p, k, 'M2'); db.open().prepare('DELETE FROM releases').run(); return db.deactivate(p, k, 'M2'); },
  };
  for (const fn of Object.values(operations)) {
    for (let at = 1, more = true; more; at++, n++) {
      let i = 0, busy = false;
      for (const m of Object.keys(ops3)) proto[m] = function (...a) {
        if (!busy && this.database !== other && ++i === at) { busy = true; try { ops3.run.call(poke); } catch { /* it has to wait */ } busy = false; }
        return ops3[m].apply(this, a);
      };
      try { fn(); } catch { broke++; } finally { Object.assign(proto, ops3); }
      more = i >= at;
      if (more) points++;
    }
  }
  check(`two processes: no operation fails when the web admin writes at the same moment (${points} points, ${broke} failed)`, points > 30 && broke === 0);

  // The once-a-minute cleanup runs in a timer: an exception there would end the whole server.
  const realInterval = global.setInterval;
  let tick;
  global.setInterval = (fn, ms) => { if (ms === 60_000) tick = fn; return realInterval(fn, ms); };
  const { server, rateLimited, rateHits } = require('../src/server');
  global.setInterval = realInterval;
  db.open().pragma('busy_timeout = 0');
  other.exec('BEGIN IMMEDIATE');
  check('cleanup: a locked database does not crash the server', !throws(tick));
  other.exec('ROLLBACK');
  db.open().pragma('busy_timeout = 5000');

  // One IPv6 home or VPS owns 2^64 addresses.
  let trials = 0;
  for (let i = 1; i <= 20; i++) if (db.startTrial(p, 'v6-' + i, null, `2001:db8:7:7::${i.toString(16)}`, 3).ok) trials++;
  check(`trials: IPv6 rotation inside one /64 stays under the cap (${trials} of 3)`, trials === 3);
  for (let i = 1; i <= 50; i++) rateLimited(`2001:db8:8:8::${i.toString(16)}`);
  check('rate limit: one /64 is one visitor', [...rateHits.keys()].filter((x) => x.startsWith('2001:db8:8:8:')).length === 1);
  rateHits.clear();

  // A download the customer cancels must not leave the file open.
  await releases.add({ product: 'rev', version: '3.0.0', name: 'big.zip' }, Readable.from([Buffer.alloc(8 << 20)]));
  releases.setPublished('rev', 'stable', '3.0.0', true);
  const kd = db.mintKey({ product: 'rev' }).key;
  db.evaluateKey(p, kd, 'DL');
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  const realOpen = fs.createReadStream;
  let file;
  fs.createReadStream = (...a) => (file = realOpen(...a));
  await new Promise((resolve) => {
    const rq = http.request({ port: server.address().port, host: '127.0.0.1', method: 'POST', path: '/v1/products/rev/download' }, (r) => {
      r.once('data', () => { r.destroy(); setTimeout(resolve, 300); });
    });
    rq.on('error', () => {});
    rq.end(JSON.stringify({ key: kd, hwid: 'DL' }));
  });
  fs.createReadStream = realOpen;
  check('download: a cancelled download closes its file', !!file && file.destroyed);

  // A junk key from a stranger is logged, but not all 8 KB of it.
  await fetch(`http://127.0.0.1:${server.address().port}/v1/products/rev/heartbeat`, { method: 'POST', body: JSON.stringify({ key: 'J'.repeat(8000), hwid: 'H', nonce: 'n' }) });
  check('log: an oversized key is shortened', db.recentLogs(1)[0].key.length === 256);
  // The admin API must not turn a blank limit into 0 on its way to those checks.
  const cfg = require('../src/config');
  cfg.adminApi = true;
  const api = async (path, body) => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}/v1/admin/${path}`, { method: 'POST', headers: { authorization: `Bearer ${require('../src/admin-token').load()}` }, body: JSON.stringify(body) });
    return { code: r.status, body: await r.json() };
  };
  for (const bad of ['', [], false, 'two']) {
    const r = [];
    for (const f of ['max_machines', 'max_concurrent']) for (const [path, extra] of [['products/rev/keys', {}], ['products/rev/policies', { name: 'api' }]]) r.push((await api(path, { ...extra, [f]: bad })).code);
    check(`admin API: a limit of ${JSON.stringify(bad)} gets 400 (${r})`, r.every((c) => c === 400));
  }
  const plainKey = await api('products/rev/keys', {});
  check('admin API: a key without limits still gets one machine', plainKey.code === 201 && plainKey.body.max_machines === 1);
  check('admin API: an endless offline file is refused', (await api(`keys/${plainKey.body.key}/offline`, { hwid: 'X', days: 1e11 })).code === 400);
  // Every offline_days a plan can hold gets a signed answer; the file ends by the year 9999.
  const kc = require('../src/crypto');
  const LAST = 253_402_300_799, edge = Math.floor((LAST - db.now()) / DAY); // the last whole day that fits
  for (const offlineDays of [0, 1, 36_500, 36_501, edge, edge + 1, 9_999_999, 999_999_999]) {
    db.createPolicy('rev', { name: 'off', offlineDays });
    const key = db.mintKey({ product: 'rev', policy: 'off' }).key;
    const r = await fetch(`http://127.0.0.1:${server.address().port}/v1/products/rev/offline`, { method: 'POST', body: JSON.stringify({ key, hwid: 'PC', nonce: 'n' }) });
    const env = await r.json();
    const d = env.sig && kc.verify(p, env.data, env.sig) ? JSON.parse(env.data) : {};
    const want = Math.min(db.now() + offlineDays * DAY, LAST);
    check(`offline_days ${offlineDays}: signed answer, file ends in time`, r.status === 200 && (offlineDays ? d.t === 'offline' && d.valid_until === want : d.reason === 'offline_not_allowed'));
    if (offlineDays) check(`offline_days ${offlineDays}: the admin API can issue it too`, (await api(`keys/${key}/offline`, { hwid: 'PC' })).code === 200);
  }
  const typed = db.mintKey({ product: 'rev', offlineDays: 30 });
  check('offline: days typed by an admin are still refused outside the range',
    (await api(`keys/${typed.key}/offline`, { hwid: 'PC', days: 36_501 })).code === 400 && throws(() => offline.issue(p, typed, 'PC', edge + 1)) && !throws(() => offline.issue(p, typed, 'PC', edge)));
  server.close(); server.closeAllConnections();

  // A file issued by an admin (CLI, panel, API) holds the seat like one the app asked for.
  const ko = db.mintKey({ product: 'rev', maxMachines: 1 }).key;
  db.evaluateKey(p, ko, 'PC');
  offline.issue(p, db.getKey(ko), 'PC', 30);
  check('offline: the app cannot give back a seat whose admin-issued file still works', db.deactivate(p, ko, 'PC').reason === 'offline_active');

  // 0 means "no limit", so a value that is not a count must never turn into 0.
  const seen = (f) => { try { return f(); } catch { return 'refused'; } };
  for (const bad of [-1, 0.5, 'two', Number.NaN, Infinity, false, '', ' ', []]) {
    const got = ['maxMachines', 'maxConcurrent', 'maxIps'].flatMap((f) => [seen(() => db.mintKey({ product: 'rev', [f]: bad })), seen(() => db.createPolicy('rev', { name: 'bad', [f]: bad }))]);
    for (const [act, f] of [['ips', 'ips'], ['seats', 'seats']]) got.push(seen(() => ops.perform(act, ko, { [f]: bad })));
    check(`limits: ${typeof bad} ${JSON.stringify(bad)} is refused, not read as unlimited`, got.every((x) => x === 'refused'));
  }
  check('limits: null is refused by the key actions', ['ips', 'seats'].every((f) => seen(() => ops.perform(f, ko, { [f]: null })) === 'refused'));
  db.createPolicy('rev', { name: 'team', maxMachines: 7, maxConcurrent: 2, maxIps: 3 });
  const kept = db.createPolicy('rev', { name: 'team', ...ops.limitOpts({ max_ips: '' }) });
  check('limits: saving a plan without its limits keeps them', kept.max_machines === 7 && kept.max_concurrent === 2 && kept.max_ips === 3);
  check('limits: 0 and number text still work', db.mintKey({ product: 'rev', maxMachines: 0 }).max_machines === 0 && db.mintKey({ product: 'rev', maxMachines: '4' }).max_machines === 4);

  // new Date(expires * 1000).toISOString() throws past year 275760, which broke the CSV export and CLI list.
  const readable = (row) => { const x = row.expires ?? db.now() + (row.pending_days || 0) * DAY; return !throws(() => new Date(x * 1000).toISOString()); };
  for (const days of [1e11, 1e300, -1e11]) for (const start of ['created', 'first_use']) {
    const k1 = db.mintKey({ product: 'rev', days: 30, expiryStart: start }).key;
    seen(() => ops.perform('extend', k1, { days }));
    const minted = seen(() => db.mintKey({ product: 'rev', days, expiryStart: start }));
    seen(() => db.createPolicy('rev', { name: 'far', kind: 'perpetual', days, expiryStart: start }));
    const viaPlan = seen(() => db.mintKey({ product: 'rev', policy: 'far' }));
    check(`expiry: ${days} days (${start}) never stores a date that can't be shown`, readable(db.getKey(k1)) && [minted, viaPlan].every((x) => x === 'refused' || readable(x)));
  }
  const far = db.mintKey({ product: 'rev', days: 36_500 }).key;
  check('expiry: 100 years and a normal extension still work', ops.perform('extend', far, { days: 30 }).expires === db.now() + 36_530 * DAY);

  // The README's copy-paste check runs on whatever a stranger posts to the customer's server.
  const readme = fs.readFileSync(require('node:path').join(__dirname, '..', 'README.md'), 'utf8');
  const code = /function verify\(rawBody[\s\S]*?\n}\n/.exec(readme)[0];
  const verify = new Function('crypto', `${code} return verify;`)(require('node:crypto'));
  const at = Math.floor(Date.now() / 1000), sig = (when) => `t=${when},v1=${webhooks.sign('s', when, '{}')}`;
  check('README verify: a real signature passes', verify('{}', sig(at), 's') === true);
  const forged = [undefined, '', 'x', `t=${at}`, `t=${at},v1=`, `t=${at},v1=${'\u00e9'.repeat(64)}`, `t=${at},v1=${'0'.repeat(64)}`, sig(at - 301), sig('NaN')];
  check('README verify: bad, old or missing signatures return false and never throw', forged.every((h) => { try { return verify('{}', h, 's') === false; } catch { return false; } }));

  for (const ip of ['64:ff9b:1::7f00:1', '2001:0:1::1']) check(`ssrf: ${ip} refused`, webhooks.isPrivateIp(ip));
  other.close();
}
main().catch((e) => { console.error(e); process.exit(1); });
