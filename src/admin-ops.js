'use strict';
// Admin actions on license keys, in one place.
//
// The web panel, the CLI and the HTTP admin API all change keys (ban, extend, free a machine, ...).
// Each of them calls perform() here instead of touching the database itself, so every action is
// checked the same way and written to the audit log the same way, whichever tool you used.
//
//   perform('ban', key, {}, { via: 'web' })            -> the updated key row
//   perform('extend', key, { days: 30 }, { via: 'cli' })
//   mint({ product: 'myapp', policy: 'pro' }, { via: 'api' })
//
// A bad request throws AdminError with an HTTP-style status (400 bad input, 404 no such key), so
// the web panel and API can turn it straight into a reply and the CLI can print the message.
const db = require('./db');
const webhooks = require('./webhooks');

class AdminError extends Error {
  constructor(status, message) { super(message); this.name = 'AdminError'; this.status = status; }
}

function nonZeroDays(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n === 0) throw new AdminError(400, 'days must be a number other than 0');
  return n;
}
function requireArg(args, name) {
  if (args[name] == null || args[name] === '') throw new AdminError(400, `${name} required`);
  return String(args[name]);
}

// Every action: what it changes (run) and how it reads in the audit log (event + detail).
const ACTIONS = {
  ban:          { event: 'admin_ban',        run: (k) => db.setBanned(k, true, 'admin') },
  unban:        { event: 'admin_unban',      run: (k) => db.setBanned(k, false) },
  'reset-hwid': { event: 'admin_reset_hwid', run: (k) => db.resetHwid(k) },
  release:      { event: 'admin_release',    run: (k, a) => db.releaseMachine(k, requireArg(a, 'hwid')), hwid: (a) => String(a.hwid) },
  extend:       { event: 'admin_extend',     run: (k, a) => db.extendExpiry(k, nonZeroDays(a.days)), detail: (a) => `${Number(a.days) > 0 ? '+' : ''}${Number(a.days)}d` },
  lifetime:     { event: 'admin_lifetime',   run: (k) => db.makeLifetime(k) },
  plan:         { event: 'admin_plan',       run: (k, a) => db.setPlan(k, a.plan || 'default'), detail: (a) => `plan=${a.plan || 'default'}` },
  note:         { event: 'admin_note',       run: (k, a) => db.setNote(k, a.note == null || a.note === '' ? null : String(a.note)) },
  features:     { event: 'admin_features',   run: (k, a) => db.setFeatures(k, a.features || ''), detail: (a) => `features=${db.parseFeatures(a.features || '').join(',')}` },
  ips:          { event: 'admin_ips',        run: (k, a) => db.setMaxIps(k, seatCount(a.ips)), detail: (a) => `max_ips=${seatCount(a.ips)}` },
  metadata:     { event: 'admin_metadata',   run: (k, a) => db.setMetadata(k, a.metadata ?? requireArg(a, 'metadata')) },
  seats:        { event: 'admin_seats',      run: (k, a) => db.setMaxMachines(k, seatCount(a.seats)), detail: (a) => `seats=${seatCount(a.seats)}` },
  delete:       { event: 'admin_delete',     run: (k) => db.deleteKey(k) },
};

function seatCount(v) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) throw new AdminError(400, 'seats must be a whole number, 0 or more (0 = unlimited)');
  return n;
}

// Runs one action on one key and logs it, all in one transaction.
// Returns the key row after the change (null after delete).
function perform(action, key, args = {}, { via = 'unknown' } = {}) {
  const spec = ACTIONS[action];
  if (!spec) throw new AdminError(404, `unknown action: ${action}`);
  key = String(key || '');
  return db.transaction(() => {
    const row = db.getKey(key);
    if (!row) throw new AdminError(404, 'no such key');
    try { spec.run(key, args); } catch (e) { throw e instanceof AdminError ? e : new AdminError(400, e.message); }
    const extra = spec.detail ? ' ' + spec.detail(args) : '';
    db.log(spec.event, { key, hwid: spec.hwid ? spec.hwid(args) : null, detail: `via=${via}${extra}`, product: row.product });
    webhooks.emit(action === 'delete' ? 'key.deleted' : 'key.updated', { key, product: row.product, action });
    return action === 'delete' ? null : db.getKey(key);
  });
}

// Mints a key (see db.mintKey for the options) and logs it. Bad options throw AdminError(400).
function mint(opts, { via = 'unknown' } = {}) {
  return db.transaction(() => {
    let row;
    try { row = db.mintKey(opts); } catch (e) { throw new AdminError(400, e.message); }
    db.log('admin_mint', { key: row.key, product: row.product, detail: `via=${via} plan=${row.plan}` });
    webhooks.emit('key.created', { key: row.key, product: row.product, plan: row.plan, expires: row.expires });
    return row;
  });
}

// The abuse limits, first-use expiry and metadata from an API or panel body (snake_case).
// Missing fields are null, so a policy's own values apply.
function limitOpts(b = {}) {
  return { maxIps: b.max_ips ?? null, ipTimeoutDays: b.ip_timeout_days ?? null, machineTimeoutDays: b.machine_timeout_days ?? null,
           expiryStart: b.expiry_start ?? null, metadata: b.metadata ?? null };
}

module.exports = { perform, mint, limitOpts, AdminError };
