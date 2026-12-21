'use strict';
// The licensing rules on their own (src/licensing.js): plain facts in, a decision out.
// No server, and the clock is set by hand, so time-based rules are checked without waiting.
const { check, done } = require('./_tmpenv'); // must load first: throwaway DB + keys
const L = require('../src/licensing');
const db = require('../src/db');

const T = 1_800_000_000;           // a fixed "now"
const DAY = 86_400;
const key = (over = {}) => ({ product: 'app', banned: 0, expires: null, max_machines: 2, max_concurrent: 0, uses: 1, plan: 'pro', ...over });
const login = (over) => L.decideLogin({ productId: 'app', known: false, seatsUsed: 0, running: 0, at: T, ...over });
const beat = (over) => L.decideHeartbeat({ productId: 'app', machine: null, seatsUsed: 0, running: 0, at: T, ...over });

// ---- the basic checks -------------------------------------------------------
check('a missing key is invalid', login({ row: undefined }).reason === 'invalid_key');
check("another product's key is invalid", login({ row: key({ product: 'other' }) }).reason === 'invalid_key');
check('a banned key is refused', login({ row: key({ banned: 1 }) }).reason === 'banned');
check('a key past its end date is expired', login({ row: key({ expires: T - 1 }) }).reason === 'expired');
check('a key ending exactly now still works', login({ row: key({ expires: T }) }).ok);

// ---- seats ----------------------------------------------------------------------
check('a new machine with a free seat is activated', login({ row: key(), seatsUsed: 1 }).activate === true);
check('a new machine with no free seat is refused', login({ row: key(), seatsUsed: 2 }).reason === 'seat_limit');
check('a 1-seat key keeps the old hwid_mismatch reason', login({ row: key({ max_machines: 1 }), seatsUsed: 1 }).reason === 'hwid_mismatch');
check('a known machine logs in even when seats are full', login({ row: key(), known: true, seatsUsed: 2 }).ok);
check('0 seats means unlimited', login({ row: key({ max_machines: 0 }), seatsUsed: 500 }).ok);
check('old keys: hwid_locked means 1 seat', L.seatLimit({ max_machines: null, hwid_locked: 1 }) === 1);

// ---- floating seats -------------------------------------------------------------
check('floating: refused when N others are running', login({ row: key({ max_concurrent: 2 }), running: 2 }).reason === 'concurrent_limit');
check('floating: allowed when one slot is free', login({ row: key({ max_concurrent: 2 }), running: 1 }).ok);

// ---- heartbeats -----------------------------------------------------------------
check('heartbeat from a never-activated key says not_activated', beat({ row: key() }).reason === 'not_activated');
check('heartbeat from a stranger machine says seat_limit', beat({ row: key(), seatsUsed: 1 }).reason === 'seat_limit');
check('heartbeat from a known machine is fine', beat({ row: key(), machine: { last_seen: T - 10 }, seatsUsed: 1 }).ok);
const win = L.activeWindowSec();
check('floating heartbeat: stale machine refused when slots are full',
  beat({ row: key({ max_concurrent: 1 }), machine: { last_seen: T - win - 1 }, running: 1 }).reason === 'concurrent_limit');
check('floating heartbeat: fresh machine keeps its slot',
  beat({ row: key({ max_concurrent: 1 }), machine: { last_seen: T - 5 }, running: 1 }).ok);

// ---- giving a seat back ---------------------------------------------------------
const deact = (over) => L.decideDeactivate({ row: key(), productId: 'app', known: true, releasesLast30d: 0, ...over });
check('release: frees the seat', deact().released === 'seat');
check('release: floating keys only free the running slot', deact({ row: key({ max_concurrent: 1 }) }).released === 'running_slot');
check('release: capped at 3 a month', deact({ releasesLast30d: 3 }).reason === 'release_limit');
check('release: an unknown machine is not_activated', deact({ known: false }).reason === 'not_activated');

// ---- status shown in the admin panel and portal ---------------------------------
check('status: never used is "new"', L.keyStatus(key({ uses: 0 }), T) === 'new');
check('status: banned wins over expired', L.keyStatus(key({ banned: 1, expires: T - 1 }), T) === 'banned');

// ---- the test clock drives the real database code too ---------------------------
db.open();
db.createProduct({ id: 'clockapp' });
db.createPolicy('clockapp', { name: 'month', kind: 'subscription', days: 30 });
L.setClock(() => T);
const p = db.getProduct('clockapp');
const k = db.mintKey({ product: 'clockapp', policy: 'month' }).key;
check('clock: a 30-day key works on day 0', db.evaluateKey(p, k, 'PC-1').ok);
L.setClock(() => T + 29 * DAY);
check('clock: ...and on day 29', db.heartbeatCheck(p, k, 'PC-1').ok);
L.setClock(() => T + 31 * DAY);
check('clock: ...and is expired on day 31', db.heartbeatCheck(p, k, 'PC-1').reason === 'expired');
L.setClock(null);

// ---- machines are the only seat record; the release limit has its own table -------------
db.createPolicy('clockapp', { name: 'two', kind: 'perpetual', maxMachines: 2 });
const k2 = db.mintKey({ product: 'clockapp', policy: 'two' }).key;
db.evaluateKey(p, k2, 'A');
check('seats: an activation is recorded in machines only', db.machinesOf(k2).length === 1 && db.getKey(k2).hwid == null);
check('seats: the web panel sees the key as bound', db.listKeys({ product: 'clockapp' }).find((r) => r.key === k2).machines_used === 1);
for (let i = 0; i < 3; i++) { db.evaluateKey(p, k2, 'M' + i); db.deactivate(p, k2, 'M' + i); }
db.evaluateKey(p, k2, 'M9');
const raw = require('better-sqlite3')(require('../src/config').dbPath);
raw.prepare("DELETE FROM logs WHERE event = 'machine_released'").run();
raw.close();
check('release limit still holds after the logs are cleared', db.deactivate(p, k2, 'M9').reason === 'release_limit');
db.resetHwid(k2);
db.close(); db.open();
check('a reset key stays reset after a restart', db.machinesOf(k2).length === 0);

// ---- IP addresses are erased from the log after 30 days ---------------------------------
L.setClock(() => T);
db.log('license_ok', { key: k2, ip: '203.0.113.7', product: 'clockapp' });
L.setClock(() => T + 29 * DAY);
db.forgetOldIps();
check('privacy: a 29-day-old IP is kept', db.keyStats(k2).distinctIps.includes('203.0.113.7'));
L.setClock(() => T + 31 * DAY);
db.forgetOldIps();
check('privacy: a 31-day-old IP is erased, the event stays',
  !db.keyStats(k2).distinctIps.includes('203.0.113.7') && db.keyStats(k2).okCount >= 1);
L.setClock(null);

done();
