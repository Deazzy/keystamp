'use strict';
// The licensing rules, with no database in sight. Every function here takes plain facts
// (a key row, how many machines it has, what time it is) and returns a decision. db.js
// gathers the facts, asks these functions, then writes whatever they decided.
// Because nothing here reads the clock or the database, tests can check every rule directly.

const cfg = require('./config');

// ---- the clock ---------------------------------------------------------------
// Everything asks clock.now() for "the time in seconds". Tests can move time forward with
// setClock(() => someSecond) and put it back with setClock(null).
let fixedClock = null;
function now() { return fixedClock ? fixedClock() : Math.floor(Date.now() / 1000); }
function setClock(fn) { fixedClock = fn; }

// ---- facts about a key -------------------------------------------------------

function parseFeatures(f) {
  if (Array.isArray(f)) return f.map(String).map((x) => x.trim()).filter(Boolean);
  if (f == null || f === '') return [];
  try { const v = JSON.parse(f); if (Array.isArray(v)) return v.map(String); } catch {}
  return String(f).split(',').map((x) => x.trim()).filter(Boolean);
}

// What kind of license a key is, for keys minted before policies existed.
function keyKind(row) {
  if (row.kind) return row.kind;
  return row.expires == null ? 'perpetual' : 'subscription';
}

// A key's status, the same everywhere it is shown (web panel, portal, admin API):
// 'banned', 'expired', 'new' (never used yet) or 'active'.
function keyStatus(row, at = now()) {
  if (row.banned) return 'banned';
  if (row.expires != null && row.expires < at) return 'expired';
  if (!row.uses) return 'new';
  return 'active';
}

// How many machines a key may run on. 0 = unlimited.
// Older keys have no max_machines: "HWID locked" meant 1 machine, unlocked meant unlimited.
function seatLimit(row) {
  if (row.max_machines != null) return row.max_machines;
  return row.hwid_locked ? 1 : 0;
}

// How many machines may be running at the same time. 0 = no limit (node-locked only).
function concurrencyLimit(row) { return row.max_concurrent || 0; }

// A machine counts as "running" if it checked in within this many seconds (3 missed heartbeats
// plus a minute of slack). Used for floating (concurrent) seats.
function activeWindowSec() { return cfg.hbIntervalSec * 3 + 60; }

// Everything a client is told about a valid key (shared by login, heartbeat and offline files).
function grantOf(row, extra = {}) {
  return { ok: true, plan: row.plan, expires: row.expires, kind: keyKind(row), features: parseFeatures(row.features), ...extra };
}

// ---- decisions -----------------------------------------------------------------

function fail(reason) { return { ok: false, reason }; }

// The message for "no free seat". 1-seat keys keep the original reason so existing clients
// show the same text they always did.
function noSeatReason(limit) { return limit === 1 ? 'hwid_mismatch' : 'seat_limit'; }

// The checks every request starts with: does the key exist for this product, is it banned,
// has it run out? Returns a failure, or null when the key may go on.
function checkKey(row, productId, at) {
  // A key from another product is treated exactly like a key that doesn't exist.
  if (!row || row.product !== productId) return fail('invalid_key');
  if (row.banned) return fail('banned');
  if (row.expires != null && row.expires < at) return fail('expired');
  return null;
}

// A fresh login.
//   row        the key
//   known      is this machine already one of the key's machines?
//   seatsUsed  how many machines the key has
//   running    how many OTHER machines are running right now
//   swap       this machine takes over the seat of an old activation that is on the key
// Returns a failure, or { ok: true, activate, limit, conc } where activate means
// "add this machine to the key".
function decideLogin({ row, productId, known, seatsUsed, running, at, swap = false }) {
  const bad = checkKey(row, productId, at);
  if (bad) return bad;
  const conc = concurrencyLimit(row);
  if (conc > 0 && running >= conc) return fail('concurrent_limit');
  const limit = seatLimit(row);
  if (!known && !swap && limit !== 0 && seatsUsed >= limit) return fail(noSeatReason(limit));
  return { ok: true, activate: !known, limit, conc };
}

// A heartbeat: the same ban, expiry and seat rules, but it never adds a machine.
//   machine    this machine's row on the key ({ last_seen }), or null if it isn't on the key
function decideHeartbeat({ row, productId, machine, seatsUsed, running, at }) {
  const bad = checkKey(row, productId, at);
  if (bad) return bad;
  const limit = seatLimit(row);
  if (limit !== 0 && !machine) {
    // A seat-limited key must be activated on THIS machine (via init + license) before heartbeats
    // count. Without this, a never-activated key answered 'ok' to heartbeats from any number of
    // machines, so one key could run everywhere at once without ever using a seat.
    return fail(seatsUsed === 0 ? 'not_activated' : noSeatReason(limit));
  }
  const conc = concurrencyLimit(row);
  if (conc > 0) {
    if (!machine) return fail('not_activated');          // was deactivated: log in again
    const stale = machine.last_seen == null || machine.last_seen < at - activeWindowSec();
    if (stale && running >= conc) return fail('concurrent_limit');
  }
  return { ok: true };
}

// The IP limit: a key may be used from at most max_ips addresses (0 = no limit). An address it
// has already used is always fine; a new one needs room.
function decideIp({ row, knownIp, ipsUsed }) {
  const limit = row.max_ips || 0;
  if (limit > 0 && !knownIp && ipsUsed >= limit) return fail('ip_limit');
  return { ok: true };
}

// Giving a seat back from the app.
// Floating keys: the machine just stops counting as running ('running_slot').
// Node-locked keys: the machine is removed ('seat'), but only SELF_RELEASES_PER_30D times a month,
// so one shared key can't hop between endless machines.
const SELF_RELEASES_PER_30D = 3;
function decideDeactivate({ row, productId, known, releasesLast30d, offlineActive = false }) {
  if (!row || row.product !== productId) return fail('invalid_key');
  if (!known) return fail('not_activated');
  if (concurrencyLimit(row) > 0) return { ok: true, released: 'running_slot' };
  if (offlineActive) return fail('offline_active');
  if (releasesLast30d >= SELF_RELEASES_PER_30D) return fail('release_limit');
  return { ok: true, released: 'seat' };
}

// The Lemon Squeezy-style addresses (src/ls-store.js). An old activation uses a seat like any computer.
//   action     activate, validate or deactivate
//   found      is the activation that was asked about on this key? null = none was asked about
function decideLs({ action, row, productId, found, seatsUsed, at }) {
  const bad = checkKey(row, productId, at);
  if (bad) return bad;
  // Old apps never say that they closed, so a limit on running machines can't work for them.
  if (concurrencyLimit(row) > 0) return fail('floating');
  if (found === false) return fail('no_instance');
  const limit = seatLimit(row);
  if (action === 'activate' && limit !== 0 && seatsUsed >= limit) return fail('seat_limit');
  return { ok: true };
}

module.exports = {
  now, setClock,
  parseFeatures, keyKind, keyStatus, seatLimit, concurrencyLimit, activeWindowSec, grantOf,
  checkKey, decideLogin, decideHeartbeat, decideIp, decideDeactivate, decideLs, SELF_RELEASES_PER_30D,
};
