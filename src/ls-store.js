'use strict';
// Lemon Squeezy data on this server: old activations, the ids their replies need, and the
// per-product switch. An activation is a row in `machines` with hwid "ls:<instance id>", so it counts
// against the same seat limit as every other computer.
const crypto = require('node:crypto');
const db = require('./db');
const rules = require('./licensing');
const { q } = db;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// An instance id in its one stored form, or null.
function instanceId(v) {
  const id = String(v ?? '').trim().toLowerCase();
  return UUID_RE.test(id) ? id : null;
}
const HWID_RE = new RegExp(UUID_RE.source.replace('^', '^ls:'), 'i');
// Does this machine id name an old activation? The signed side refuses these: a computer has its own id.
const isActivation = (hwid) => HWID_RE.test(String(hwid).trim());
const parse = (text) => { try { return JSON.parse(text) || {}; } catch { return {}; } };
const metaOf = (row) => parse(row?.ls_meta);

// ---- the per-product switch --------------------------------------------------

function settings(p) { return { on: !!p.ls_on, hideBuyer: !!p.ls_hide_buyer, lastUsed: p.ls_last_used ?? null }; }
// Leave a field out to keep it. Returns the new settings.
function setProduct(id, { on, hideBuyer } = {}) {
  const bit = (v) => (v == null ? null : v ? 1 : 0);
  q('UPDATE products SET ls_on = COALESCE(?, ls_on), ls_hide_buyer = COALESCE(?, ls_hide_buyer) WHERE id = ?').run(bit(on), bit(hideBuyer), id);
  return settings(db.getProduct(id));
}
// When the addresses were last used with a key that exists. At most one write a minute.
function touch(product) {
  q('UPDATE products SET ls_last_used = @t WHERE id = @id AND COALESCE(ls_last_used, 0) <= @t - 60').run({ t: db.now(), id: product.id });
}
function saveProductMeta(id, meta) { q('UPDATE products SET ls_meta = ? WHERE id = ?').run(JSON.stringify(meta), id); }

// ---- keys ----------------------------------------------------------------------

function saveKey(key, { id, meta }) { q('UPDATE keys SET ls_id = ?, ls_meta = ? WHERE key = ?').run(id, JSON.stringify(meta), key); }

// Every key needs a number that never changes. Keys made here count from 2,000,000,000: above Lemon
// Squeezy's own ids, and still inside the 32-bit integer an old app may read it into.
const FIRST_OWN_ID = 2_000_000_000;
function keyNumber(key) {
  return db.transaction(() => {
    const had = db.getKey(key).ls_id;
    if (had != null) return had;
    const id = Number(db.getSetting('ls_next_id', FIRST_OWN_ID));
    db.setSetting('ls_next_id', id + 1);
    q('UPDATE keys SET ls_id = ? WHERE key = ?').run(id, key);
    return id;
  });
}

// ---- activations: what the importer needs ----------------------------------------
// Call these inside db.transaction().

// [{ id, name, created, used }]. used = this computer has reached Keystamp itself.
// A signed computer may call itself "ls:something", so only real instance ids count.
function activations(key) {
  return q("SELECT hwid, ls_name, ls_created, last_seen FROM machines WHERE key = ? AND hwid LIKE 'ls:%' ORDER BY first_seen, hwid").all(key)
    .filter((m) => m.hwid === 'ls:' + instanceId(m.hwid.slice(3)))
    .map((m) => ({ id: m.hwid.slice(3), name: m.ls_name, created: m.ls_created, used: m.last_seen != null }));
}
const isGone = (key, id) => !!q('SELECT 1 FROM ls_gone WHERE key = ? AND id = ?').get(key, id);
// first_seen is now, not the original date: a machine timeout would drop an old activation at once.
function addActivation(key, { id, name = null, created = null }) {
  q('INSERT INTO machines (key, hwid, first_seen, ls_name, ls_created) VALUES (?,?,?,?,?)').run(key, 'ls:' + id, db.now(), name, created);
}
// Gone at Lemon Squeezy. Only one that never reached Keystamp goes, and it may come back.
function dropUnused(key, id) { return q('DELETE FROM machines WHERE key = ? AND hwid = ? AND last_seen IS NULL').run(key, 'ls:' + id).changes; }
// Still active at Lemon Squeezy, so the machine timeout counts from now.
function keepAlive(key, id) { q('UPDATE machines SET first_seen = ? WHERE key = ? AND hwid = ? AND last_seen IS NULL').run(db.now(), key, 'ls:' + id); }

// ---- activations: what the addresses need ------------------------------------------

// Gathers the facts, lets licensing.js decide, then runs `write(activation, time)`. One transaction.
function decide(action, product, key, id, ip, write) {
  return db.transaction(() => {
    const at = db.now();
    const row = db.getKey(key);
    if (row) db.dropTimedOut(row, at);
    // Only a real instance id is looked up, so an app can never name a signed computer.
    const real = instanceId(id);
    const m = real && q('SELECT hwid, ls_name, ls_created, first_seen FROM machines WHERE key = ? AND hwid = ?').get(key, 'ls:' + real);
    const d = rules.decideLs({ action, row, productId: product.id, found: id == null ? null : !!m,
                               seatsUsed: row ? db.machinesOf(key).length : 0, at });
    if (!d.ok) return d;
    if (action !== 'deactivate') {
      const ipFail = db.trackIp(row, ip, at);
      if (ipFail) return ipFail;
      db.startKeyClock(row);
      q('UPDATE keys SET last_seen = ? WHERE key = ?').run(at, key);
    }
    return { ok: true, ...write(m, at) };
  });
}
const cleanName = (name) => Array.from(String(name ?? '').replaceAll(/\p{Cc}/gu, '')).slice(0, 255).join('');
const markUsed = (key, hwid, at) => q('UPDATE machines SET last_seen = ? WHERE key = ? AND hwid = ?').run(at, key, hwid);

function activate(product, key, name, ip) {
  return decide('activate', product, key, null, ip, (_, at) => {
    const instance = { id: crypto.randomUUID(), name: cleanName(name), created: at };
    addActivation(key, instance);
    markUsed(key, 'ls:' + instance.id, at);
    q('UPDATE keys SET uses = uses + 1 WHERE key = ?').run(key);
    keyNumber(key); // the reply needs it: if it fails, no seat may be taken
    return { instance };
  });
}
// id = null asks about the key alone and takes no seat.
function validate(product, key, id, ip) {
  return decide('validate', product, key, id, ip, (m, at) => {
    if (!m) return { instance: null };
    markUsed(key, m.hwid, at);
    return { instance: { id: m.hwid.slice(3), name: m.ls_name ?? '', created: m.ls_created ?? m.first_seen } };
  });
}
// As at Lemon Squeezy, this has no monthly limit: it can only end old activations, never a signed computer.
function deactivate(product, key, id) {
  return decide('deactivate', product, key, id ?? '', null, (m) => { db.releaseMachine(key, m.hwid); });
}

module.exports = {
  instanceId, isActivation, metaOf, settings, setProduct, touch, saveProductMeta, saveKey, keyNumber,
  activations, isGone, addActivation, dropUnused, keepAlive,
  activate, validate, deactivate,
};
