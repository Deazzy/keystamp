'use strict';
// Answers the way Lemon Squeezy's License API does, so an old app only needs a new address.
// These replies are NOT signed (theirs aren't either), so nothing secret may ever go into one: no
// seal secret, no offline file, and no hwid of a computer that uses the signed addresses.
const db = require('./db');
const store = require('./ls-store');

const FLAG = { activate: 'activated', validate: 'valid', deactivate: 'deactivated' };
const NEEDS = { activate: ['license_key', 'instance_name'], validate: ['license_key'], deactivate: ['license_key', 'instance_id'] };

const DISABLED = 'This license key is disabled.';
const LIMIT = 'This license key has reached the activation limit.';
// Our reason -> what an old app is told. A reason that isn't here is a fault (500), not a refusal.
const REFUSALS = {
  invalid_key: [404, 'license_key not found.'],
  no_instance: [404, 'instance_id not found.'],
  expired: [400, 'This license key is expired.'],
  seat_limit: [400, LIMIT],
  banned: [400, DISABLED], locked: [400, DISABLED], blocked: [400, DISABLED], floating: [400, DISABLED],
};
function refusal(reason, action) {
  if (reason === 'ip_limit') return [400, action === 'activate' ? LIMIT : DISABLED];
  if (!Object.hasOwn(REFUSALS, reason)) throw new Error('unknown refusal: ' + reason);
  return REFUSALS[reason];
}

function send(res, code, obj) {
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify(obj));
}

// ---- the request ---------------------------------------------------------------

// The fields as sent, or null when JSON was promised and can't be read. The last of a repeated field counts.
function parseBody(type, raw) {
  const s = raw.trim();
  const known = /^\s*application\/(json|x-www-form-urlencoded)\s*(;|$)/i.exec(type || '');
  const isJson = known ? known[1].toLowerCase() === 'json' : s.startsWith('{');
  if (!isJson) return Object.fromEntries(new URLSearchParams(s));
  if (!s) return {};
  try { return JSON.parse(s) ?? {}; } catch { return null; }
}
// Text, or a number an app sent as one. Anything else (a list, an object, true) is no value at all.
const text = (v) => (typeof v === 'string' || typeof v === 'number' ? String(v).trim() : '');

// ---- the reply -----------------------------------------------------------------

const iso = (sec) => new Date(sec * 1000).toISOString().replace('Z', '000Z'); // they send microseconds

function licenseKey(row, error) {
  const usage = db.machinesOf(row.key).length;
  const { created } = store.metaOf(row);
  let status = usage > 0 ? 'active' : 'inactive';
  if (row.banned || error === DISABLED) status = 'disabled';
  else if (db.keyStatus(row) === 'expired') status = 'expired';
  return {
    id: store.keyNumber(row.key), status, key: row.key,
    activation_limit: db.seatLimit(row) || null, activation_usage: usage,
    created_at: iso(Number.isInteger(created) && created >= 0 && created <= db.MAX_EXPIRY ? created : row.created),
    expires_at: row.expires == null ? null : iso(row.expires),
  };
}

const instanceOf = ({ id, name, created }) => ({ id, name: name ?? '', created_at: iso(created) });
// Only ever an "ls:" row: `id` must come from store.instanceId().
function findInstance(key, id) {
  const m = id && db.q('SELECT ls_name AS name, COALESCE(ls_created, first_seen) AS created FROM machines WHERE key = ? AND hwid = ?').get(key, 'ls:' + id);
  return m ? instanceOf({ id, ...m }) : null;
}

function metaFor(product, row) {
  const k = store.metaOf(row), p = store.metaOf(product);
  const hide = !!product.ls_hide_buyer;
  return {
    store_id: k.store_id ?? p.store_id ?? 0,
    order_id: k.order_id ?? 0, // an order or a buyer is never taken from the product
    order_item_id: k.order_item_id ?? 0,
    product_id: k.product_id ?? p.product_id ?? 0,
    product_name: k.product_name ?? p.product_name ?? product.name,
    variant_id: k.variant_id ?? p.variant_id ?? 0,
    variant_name: k.variant_name ?? p.variant_name ?? 'Default',
    customer_id: k.customer_id ?? 0,
    customer_name: hide ? '' : k.customer_name ?? '',
    customer_email: hide ? '' : row.email ?? '',
  };
}

// ---- the three addresses -------------------------------------------------------

function run(action, product, key, fields, id, ip) {
  if (db.getKey(key)?.product !== product.id) return { ok: false, reason: 'invalid_key' };
  store.touch(product);
  if (db.isLockedDown(product)) return { ok: false, reason: 'locked' };
  if (db.blocked(id && 'ls:' + id, ip)) return { ok: false, reason: 'blocked' };
  if (action === 'activate') return store.activate(product, key, fields.instance_name, ip);
  const asked = id ?? (fields.instance_id || null); // a malformed id goes along as it is: it matches nothing
  if (action === 'validate') return store.validate(product, key, asked, ip);
  return store.deactivate(product, key, asked);
}

async function handle({ req, res, ip, product, action, readBody, rateLimited }) {
  // Set first, so the server's own 400 and 500 carry it too: a web page can only read a reply that has it.
  res.setHeader('access-control-allow-origin', '*');
  if (req.method === 'OPTIONS') {
    res.writeHead(204, { 'access-control-allow-methods': 'POST, OPTIONS', 'access-control-allow-headers': 'accept, content-type', 'access-control-max-age': '86400' });
    return res.end();
  }
  if (rateLimited(ip)) return send(res, 429, { error: 'slow down' });
  if (req.method !== 'POST') return send(res, 405, { error: 'method not allowed' });

  const body = parseBody(req.headers['content-type'], await readBody(req));
  if (!body) return send(res, 400, { error: 'bad request' });
  const fields = { license_key: text(body.license_key), instance_name: text(body.instance_name), instance_id: text(body.instance_id) };
  // An id of an odd type is a wrong id, not a missing one: validate must not skip it and say "valid".
  if (body.instance_id != null && !['string', 'number'].includes(typeof body.instance_id)) fields.instance_id = 'invalid';

  const key = db.storedKey(product.id, fields.license_key);
  let id = action === 'activate' ? null : store.instanceId(fields.instance_id);
  const log = (ok, detail) => db.log(`ls_${action}_${ok ? 'ok' : 'fail'}`, { key: key || null, hwid: id && 'ls:' + id, ip, detail, product: product.id });
  const answer = (code, error, row, instance) => send(res, code, {
    [FLAG[action]]: !error, error,
    license_key: row ? licenseKey(row, error) : null,
    instance, // undefined = left out
    meta: row ? metaFor(product, row) : null,
  });
  const none = action === 'validate' ? null : undefined;

  const missing = NEEDS[action].find((f) => !fields[f]);
  if (missing) { log(false, 'bad_request'); return answer(422, `${missing} is required.`, null, none); }

  // With its log line in one transaction: an activate that ends in a 500 must not keep a seat.
  const r = db.transaction(() => {
    const done = run(action, product, key, fields, id, ip);
    if (done.ok && action === 'activate') id = done.instance.id;
    log(done.ok, done.ok ? null : done.reason);
    return done;
  });
  const [code, error] = r.ok ? [200, null] : refusal(r.reason, action);

  // Read again: the reply tells how things are after the action.
  const row = r.reason === 'invalid_key' ? null : db.getKey(key);
  let instance = none;
  if (action === 'activate' && r.ok) instance = instanceOf(r.instance);
  if (action === 'validate' && row) instance = findInstance(key, id);
  answer(code, error, row, instance);
}

module.exports = { handle };
