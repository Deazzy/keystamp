'use strict';
// IP limits, the blocklist, machine timeouts, expiry from first use, reply metadata and the
// expired-key cleanup. Database-level, with the clock set by hand.
const { check, done } = require('./_tmpenv'); // must load first: throwaway DB + keys
const L = require('../src/licensing');
const db = require('../src/db');
const ops = require('../src/admin-ops');

const T = 1_800_000_000;
const DAY = 86_400;
let t = T;
L.setClock(() => t);
db.open();
const p = db.createProduct({ id: 'lim' });
const mint = (o = {}) => db.mintKey({ product: 'lim', maxMachines: 0, ...o }).key;
const throws = (fn) => { try { fn(); return false; } catch { return true; } };

// ---- IP limit ---------------------------------------------------------------------
const k1 = mint({ maxIps: 2, ipTimeoutDays: 7 });
check('ip: first address allowed', db.evaluateKey(p, k1, 'A', '1.1.1.1').ok);
check('ip: second address allowed', db.evaluateKey(p, k1, 'B', '2.2.2.2').ok);
check('ip: third address refused', db.evaluateKey(p, k1, 'C', '3.3.3.3').reason === 'ip_limit');
check('ip: a refused login adds no machine', db.machinesOf(k1).length === 2);
check('ip: a known address still works', db.evaluateKey(p, k1, 'C', '1.1.1.1').ok);
check('ip: heartbeat from a new address refused', db.heartbeatCheck(p, k1, 'A', '4.4.4.4').reason === 'ip_limit');
check('ip: loopback is never counted', db.evaluateKey(p, k1, 'A', '127.0.0.1').ok);
db.evaluateKey(p, k1, 'A', '1.1.1.1');
t += 8 * DAY;
db.evaluateKey(p, k1, 'A', '1.1.1.1'); // 2.2.2.2 has now been unseen for 8 days
check('ip: an address unseen past the timeout frees up', db.evaluateKey(p, k1, 'A', '5.5.5.5').ok);
check('ip: the policy limit is copied to keys', (() => {
  db.createPolicy('lim', { name: 'ipcap', maxIps: 3, ipTimeoutDays: 2 });
  const r = db.getKey(db.mintKey({ product: 'lim', policy: 'ipcap' }).key);
  return r.max_ips === 3 && r.ip_timeout_days === 2;
})());
check('ip: admin can change a key\'s limit', ops.perform('ips', k1, { ips: 5 }, { via: 'test' }).max_ips === 5);
check('ip: negative limit refused', throws(() => ops.perform('ips', k1, { ips: -1 }, { via: 'test' })));

db.evaluateKey(p, k1, 'A', '7.7.7.7');
t += 31 * DAY;
db.forgetOldIps(30);
check('ip: remembered addresses are erased with the IP retention sweep', !db.open().prepare("SELECT 1 FROM key_ips WHERE ip = '7.7.7.7'").get());

// ---- blocklist ----------------------------------------------------------------------
db.blockAdd('hwid', 'PIRATE-PC', 'leaked');
db.blockAdd('ip', '6.6.6.6');
check('block: blocked machine is found', db.blocked('PIRATE-PC', '9.9.9.9') === 'hwid');
check('block: blocked address is found', db.blocked('OK-PC', '6.6.6.6') === 'ip');
check('block: others pass', db.blocked('OK-PC', '9.9.9.9') === null);
check('block: hits are counted', db.listBlocks().find((b) => b.value === 'PIRATE-PC').hits === 1);
check('block: bad kind refused', throws(() => db.blockAdd('country', 'XX')));
check('block: empty value refused', throws(() => db.blockAdd('ip', '  ')));
check('block: remove works', db.blockRemove('ip', '6.6.6.6') === 1 && db.blocked(null, '6.6.6.6') === null);

// ---- machine timeout ----------------------------------------------------------------------
const k2 = mint({ maxMachines: 1, machineTimeoutDays: 30 });
check('timeout: first machine activates', db.evaluateKey(p, k2, 'OLD').ok);
check('timeout: second machine refused while the first is fresh', db.evaluateKey(p, k2, 'NEW').reason === 'hwid_mismatch');
t += 31 * DAY;
check('timeout: idle machine frees its seat', db.evaluateKey(p, k2, 'NEW').ok && db.machinesOf(k2).length === 1);
const k3 = mint({ maxMachines: 1, machineTimeoutDays: 30, offlineDays: 90 });
db.evaluateKey(p, k3, 'OFF');
db.noteOfflineIssue(k3, 'OFF', t + 90 * DAY);
t += 31 * DAY;
check('timeout: a machine with a live offline file keeps its seat', db.evaluateKey(p, k3, 'OTHER').reason === 'hwid_mismatch');
const k3b = mint({ maxMachines: 1 });
db.evaluateKey(p, k3b, 'X');
t += 400 * DAY;
check('timeout: off by default', db.evaluateKey(p, k3b, 'Y').reason === 'hwid_mismatch');

// ---- expiry from first use ------------------------------------------------------------------
db.createPolicy('lim', { name: 'bundle', kind: 'subscription', days: 30, expiryStart: 'first_use' });
const k4 = db.mintKey({ product: 'lim', policy: 'bundle' }).key;
check('first use: no expiry before activation', db.getKey(k4).expires === null && db.getKey(k4).pending_days === 30);
t += 100 * DAY;
const g4 = db.evaluateKey(p, k4, 'M');
check('first use: clock starts at activation', g4.ok && g4.expires === t + 30 * DAY && db.getKey(k4).pending_days === null);
t += 31 * DAY;
check('first use: then it expires like any key', db.evaluateKey(p, k4, 'M').reason === 'expired');
const k5 = db.mintKey({ product: 'lim', policy: 'bundle' }).key;
ops.perform('extend', k5, { days: 10 }, { via: 'test' });
check('first use: extend before use lengthens the pending days', db.getKey(k5).pending_days === 40 && db.getKey(k5).expires === null);
ops.perform('lifetime', k5, {}, { via: 'test' });
check('first use: make lifetime clears the pending clock', db.getKey(k5).pending_days === null);
check('first use: needs days', throws(() => db.createPolicy('lim', { name: 'bad', expiryStart: 'first_use' })));
check('first use: unknown start refused', throws(() => db.createPolicy('lim', { name: 'bad', days: 5, expiryStart: 'whenever' })));

// ---- metadata in the reply -------------------------------------------------------------------
db.createPolicy('lim', { name: 'gold', metadata: { tier: 'gold', seats: 5 } });
const k6 = db.mintKey({ product: 'lim', policy: 'gold' }).key;
const g6 = db.evaluateKey(p, k6, 'M');
check('meta: policy metadata reaches the grant', g6.meta.tier === 'gold' && g6.meta.seats === 5);
check('meta: heartbeat carries it too', db.heartbeatCheck(p, k6, 'M').meta.tier === 'gold');
check('meta: arrays refused', throws(() => db.createPolicy('lim', { name: 'm2', metadata: '[1]' })));
check('meta: bad JSON refused', throws(() => db.createPolicy('lim', { name: 'm2', metadata: '{x' })));
check('meta: over 2 KB refused', throws(() => db.createPolicy('lim', { name: 'm2', metadata: { a: 'x'.repeat(3000) } })));
check('meta: admin can replace a key\'s metadata', db.metaOf(ops.perform('metadata', k6, { metadata: '{"tier":"silver"}' }, { via: 'test' })).tier === 'silver');

// ---- deleting old expired keys -------------------------------------------------------------
const old = mint({ days: 1 });
const fresh = mint({ days: 1000 });
check('cleanup: off by default', db.purgeExpiredKeys() === 0);
t += 20 * DAY;
db.setRuntime('deleteExpiredAfterDays', 10);
check('cleanup: removes keys expired longer than the setting', db.purgeExpiredKeys() >= 1 && !db.getKey(old) && !!db.getKey(fresh));
check('cleanup: lifetime keys are never removed', !!db.getKey(k6));


// ---- deleting old check-ins ------------------------------------------------------------------
const hb = (e) => db.q('SELECT COUNT(*) c FROM logs WHERE event = ?').get(e).c;
db.setRuntime('heartbeatRetentionDays', 0);
db.q("DELETE FROM logs WHERE event = 'heartbeat_ok'").run();
const others = db.totalEvents();
for (let i = 0; i < 3; i++) db.log('heartbeat_ok', { key: k6, product: 'lim' });
db.log('license_ok', { key: k6, product: 'lim' });
t += 89 * DAY;
db.log('heartbeat_ok', { key: k6, product: 'lim' });
check('check-ins: 0 keeps them forever', db.forgetOldHeartbeats() === 0);
db.q("DELETE FROM settings WHERE k = 'rt:heartbeatRetentionDays'").run();
check('check-ins: kept for 90 days by default', db.runtime('heartbeatRetentionDays') === 90 && db.forgetOldHeartbeats() === 0);
t += 2 * DAY;
check('check-ins: a big clean-up goes in steps', db.forgetOldHeartbeats(90, 2) === 2 && hb('heartbeat_ok') === 2);
db.sweepSessions();
check('check-ins: the sweep deletes the old ones and keeps the recent one', hb('heartbeat_ok') === 1);
check('check-ins: every other event stays', db.totalEvents() >= others + 2 && hb('license_ok') >= 1);

done();
