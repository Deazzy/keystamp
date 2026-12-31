'use strict';
// Lemon Squeezy data on this server: old activations, the ids their replies need, and the
// per-product switch. An activation is a row in `machines` with hwid "ls:<instance id>", so it counts
// against the same seat limit as every other computer.
const db = require('./db');
const { q } = db;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// An instance id in its one stored form, or null.
function instanceId(v) {
  const id = String(v ?? '').trim().toLowerCase();
  return UUID_RE.test(id) ? id : null;
}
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
function activations(key) {
  return q("SELECT hwid, ls_name, ls_created, last_seen FROM machines WHERE key = ? AND hwid LIKE 'ls:%' ORDER BY first_seen, hwid").all(key)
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

const notBuilt = () => { throw new Error('not built yet'); };

module.exports = {
  instanceId, metaOf, settings, setProduct, touch, saveProductMeta, saveKey, keyNumber,
  activations, isGone, addActivation, dropUnused, keepAlive,
  activate: notBuilt, validate: notBuilt, deactivate: notBuilt,
};
