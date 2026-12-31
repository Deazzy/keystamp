'use strict';
// Brings license keys from another service into one product. Every key keeps its exact text, so
// customers go on using the key they already have.
//
//   const found = await fetchLemonSqueezy(apiKey)   or   readFile(text)     -> records, nothing saved
//   importKeys(product, found, { dryRun: true })                            -> what would happen
//
// It is all or nothing: one bad row means no key is imported. A key that is already here is left
// alone unless `update` is set, and even then nothing is taken from the customer except by a ban, and
// neither a ban nor an unban made here is undone.
const db = require('./db');

const API = 'https://api.lemonsqueezy.com/v1/license-keys';
const MAX_PAGES = 5000;
const WAITS = [1, 5, 15, 30, 60]; // seconds before trying again after "too many requests"
const STATUSES = new Set(['active', 'inactive', 'expired', 'disabled']);

class ImportError extends Error {
  constructor(problems) {
    super(problems.length === 1 ? problems[0] : `${problems.length} problems, so nothing was imported:\n  ${problems.slice(0, 20).join('\n  ')}${problems.length > 20 ? '\n  ...' : ''}`);
    this.name = 'ImportError';
    this.problems = problems;
  }
}

// ---- reading ---------------------------------------------------------------

// Every key in a Lemon Squeezy account, straight from its API (its dashboard has no key export).
// Pages are asked for by number: the links in a reply are never followed, so the API key can only
// go to Lemon Squeezy. New keys arriving meanwhile move others to the next page, hence the Map.
async function fetchLemonSqueezy(apiKey, { send = fetch, sleep = (s) => new Promise((r) => { setTimeout(r, s * 1000); }), onPage = () => {} } = {}) {
  // A character no header can carry would otherwise look like a lost connection.
  if (!/^[!-~]+$/.test(apiKey)) throw new Error('That Lemon Squeezy API key has a space or a character that keys never have. Copy it again.');
  const seen = new Map();
  let total = null; // from the first page: a sale while reading adds one we needn't have, a removal can hide one we must
  for (let page = 1, last = 1; page <= last; page++) {
    const body = await lemonPage(apiKey, page, send, sleep);
    last = body?.meta?.page?.lastPage;
    if (!Array.isArray(body?.data) || !Number.isInteger(last) || last > MAX_PAGES) throw new Error('Lemon Squeezy sent an answer this importer does not understand.');
    total ??= Number(body.meta.page.total) || 0;
    for (const item of body.data) seen.set(String(item.id), item);
    onPage(page, last);
  }
  if (seen.size < total) throw new Error(`Lemon Squeezy has ${total} keys but sent ${seen.size}. Nothing was imported. Try again.`);
  return [...seen.values()].map(fromItem);
}
async function lemonPage(apiKey, page, send, sleep) {
  for (let tries = 0; ; tries++) {
    let r, body, cutOff = false;
    try {
      r = await send(`${API}?page[number]=${page}&page[size]=100`, {
        headers: { accept: 'application/vnd.api+json', 'content-type': 'application/vnd.api+json', authorization: `Bearer ${apiKey}` }, redirect: 'error', signal: AbortSignal.timeout(30_000),
      });
      if (r.ok) body = await r.json();
    } catch { cutOff = !!r; r = null; } // no connection, too slow, or an answer that was cut off
    if (r?.ok) return body;
    if (r?.status === 401 || r?.status === 403) throw new Error('Lemon Squeezy refused the API key.');
    if ((r && r.status !== 429 && r.status < 500) || tries === WAITS.length) throw new Error(r ? `Lemon Squeezy answered with an error (${r.status}). Nothing was imported.` : `Lemon Squeezy ${cutOff ? 'sent an answer that could not be read' : 'could not be reached'}. Nothing was imported.`);
    await sleep(WAITS[tries]);
  }
}

// One entry of the Lemon Squeezy API, or a plain object with the same names.
function fromItem(item) {
  const a = item?.attributes || item || {};
  return { key: a.key, status: a.status, disabled: a.disabled, limit: a.activation_limit, expires: a.expires_at, email: a.user_email,
           from: a.product_id, order: a.order_id, used: a.instances_count };
}

const COLUMNS = { key: ['key', 'license_key', 'licensekey', 'license'], status: ['status'], disabled: ['disabled'], limit: ['activation_limit', 'max_activations', 'limit'],
  expires: ['expires_at', 'expires', 'expiry', 'expiry_date', 'expiration_date'], email: ['user_email', 'email', 'customer_email'],
  from: ['product_id'], order: ['order_id'], used: ['instances_count'] };

// A saved file: the API's own JSON (one reply, a list of replies, or a list of keys) or a CSV with a header line.
function readFile(text) {
  text = String(text).replace(/^\uFEFF/, '');
  if (/^\s*[[{]/.test(text)) {
    let v;
    try { v = JSON.parse(text); } catch { throw new Error('This file is not valid JSON.'); }
    const replies = [v].flat(), items = replies.flatMap((x) => (Array.isArray(x?.data) ? x.data : [x]));
    const total = Math.max(0, ...replies.map((x) => Number(x?.meta?.page?.total) || 0));
    if (items.length < total) throw new Error(`This file has ${items.length} of ${total} keys. Save every page, and put the replies in one list.`);
    return items.map(fromItem);
  }
  const [head, ...rows] = parseCsv(text);
  const names = (head || []).map((h) => h.trim().toLowerCase().replaceAll(/[\s-]+/g, '_'));
  const at = Object.fromEntries(Object.entries(COLUMNS).map(([field, known]) => [field, names.findIndex((n) => known.includes(n))]));
  for (const known of Object.values(COLUMNS)) {
    const same = names.filter((n) => known.includes(n)); // guessing which one counts could lose an end date or a ban
    if (same.length > 1) throw new Error(`This file has more than one column for the same thing (${same.join(', ')}). Keep the right one.`);
  }
  if (at.key < 0) throw new Error('This file needs a header line with a "key" or "license_key" column.');
  return rows.map((cells) => {
    if (cells.length !== names.length) return { broken: true };
    // A column that isn't there stays undefined. An empty expiry means "never", as it does at Lemon Squeezy.
    const cell = (f) => (at[f] < 0 ? undefined : cells[at[f]].trim());
    return { key: cell('key'), status: cell('status') || undefined, disabled: cell('disabled'), limit: cell('limit') || undefined, expires: cell('expires') === '' ? null : cell('expires'),
             email: cell('email'), from: cell('from') || undefined, order: cell('order') || undefined, used: cell('used') };
  });
}

// CSV with quoted cells. The separator is whichever of , ; or tab the header line uses most.
function parseCsv(text) {
  const head = text.split(/\r?\n/, 1)[0], count = (c) => head.split(c).length;
  const sep = [',', ';', '\t'].reduce((a, b) => (count(b) > count(a) ? b : a));
  const rows = [];
  let row = [], cell = '', quoted = false;
  const endRow = () => { row.push(cell); if (row.length > 1 || cell.trim()) rows.push(row); row = []; cell = ''; };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') cell += c;
      else if (text[i + 1] === '"') { cell += '"'; i++; }
      else quoted = false;
    } else if (c === '"' && !cell.trim()) { quoted = true; cell = ''; }
    else if (c === sep) { row.push(cell); cell = ''; }
    else if (c === '\n') endRow();
    else if (c !== '\r') cell += c;
  }
  if (quoted) throw new Error('This CSV file ends inside a quoted cell, so it may be cut off.');
  endRow();
  return rows;
}

// ---- checking --------------------------------------------------------------

// Unix seconds, null for "never", or NaN when it isn't a date. A time without a zone is UTC, and a
// day without a time lasts until that day ends.
function toExpiry(v) {
  if (v === null) return null;
  const m = /^(\d{4}-\d\d-\d\d)(?:[T ](\d\d:\d\d(?::\d\d(?:\.\d+)?)?)(Z|[+-]\d\d:?\d\d)?)?$/.exec(String(v));
  if (!m || new Date(`${m[1]}T00:00Z`).getUTCDate() !== Number(m[1].slice(8))) return Number.NaN; // Date would turn February 30 into March 2
  const sec = Math.floor(Date.parse(`${m[1]}T${m[2] || '23:59:59'}${m[3] || 'Z'}`) / 1000);
  return sec >= 0 && sec <= db.MAX_EXPIRY ? sec : Number.NaN;
}

// Checks one record and turns it into what will be stored. Returns a sentence when it can't be used:
// anything unclear is refused, because reading it as "no limit" or "never" would give licenses away.
function clean(r, { seats, lifetime, at }) {
  if (r.broken) return 'has a different number of cells than the header';
  const key = typeof r.key === 'string' ? r.key.trim() : '';
  if (!/^[!-~]{12,200}$/.test(key)) return 'needs a key of 12 to 200 letters, digits or signs, without spaces';
  const status = r.status === undefined ? 'active' : String(r.status).toLowerCase();
  if (!STATUSES.has(status)) return 'has a status other than active, inactive, expired or disabled';
  const disabled = String(r.disabled ?? '').toLowerCase();
  if (!['', '0', 'false', '1', 'true'].includes(disabled)) return 'has a value for disabled other than true or false';
  let limit = r.limit === undefined ? seats : r.limit === null ? 0 : r.limit; // null and 0 both mean unlimited there
  if (limit == null) return 'has no activation limit (choose one for these keys with --seats)';
  try { limit = db.count(limit); } catch { return 'has an activation limit that is not a whole number'; }
  if (r.expires === undefined && !lifetime) return 'has no expiry date (use --lifetime if these keys never expire)';
  let expires = r.expires === undefined ? null : toExpiry(r.expires);
  if (Number.isNaN(expires)) return 'has an expiry date that is not like 2027-03-31';
  if (status === 'expired' && (expires === null || expires >= at)) expires = at - 1;
  const order = /^\w{1,40}$/.test(String(r.order ?? '')) ? ` order ${r.order}` : '';
  return { key, seats: limit, expires, banned: status === 'disabled' || disabled === '1' || disabled === 'true', used: Number(r.used) || 0,
           email: r.email ? String(r.email).slice(0, 254) : null, note: `Imported${order}` };
}

// Only the seller knows which of their products a key is for, so a mix is never imported by accident.
// A broken row can't say which product it is for, so it stays in and is refused.
function pickSource(records, fromProduct) {
  const n = new Map();
  for (const r of records) if (!r.broken) n.set(String(r.from ?? ''), (n.get(String(r.from ?? '')) || 0) + 1);
  if (fromProduct != null) {
    if (!n.has(String(fromProduct))) throw new Error(`No keys for product ${fromProduct} were found.`);
    return records.filter((r) => r.broken || String(r.from ?? '') === String(fromProduct));
  }
  if (n.size > 1) throw new Error('These keys are for more than one product. Import one at a time with --from-product:\n' + [...n].map(([id, c]) => `  ${id || '(none)'}  ${c} keys`).join('\n'));
  return records;
}

// ---- saving ----------------------------------------------------------------

function importKeys(product, records, { policy = null, seats = null, lifetime = false, fromProduct = null, update = false, dryRun = false, via = 'unknown' } = {}) {
  if (!records.length) throw new Error('No keys were found.');
  const all = records.length;
  records = pickSource(records.map((r, i) => ({ ...r, n: i + 1 })), fromProduct);
  if (policy && !db.getPolicy(product.id, policy)) throw new Error(`no policy "${policy}" on product ${product.id}`);
  return db.transaction(() => {
    const at = db.now(), problems = [], rows = [], spelled = new Set();
    records.forEach((r) => {
      // Only the end of the key, as Lemon Squeezy shows it: this text ends up in terminals and tickets.
      const tail = /[!-~]{8}([!-~]{4})$/.exec(r.key ?? '');
      const bad = (why) => problems.push(`key ${r.n}${tail ? ` (ends in ${tail[1]})` : ''} ${why}`);
      const c = clean(r, { seats, lifetime, at });
      if (typeof c === 'string') return bad(c);
      if (spelled.has(c.key.toLowerCase())) return bad('is in the list twice');
      spelled.add(c.key.toLowerCase());
      const here = db.getKey(c.key);
      if (here ? here.product !== product.id : db.keyTaken(c.key)) return bad(here ? 'already belongs to another product here' : 'differs only in capitals from a key that is already here');
      // A subscription that is still running can have no end date there, so "none" removes yours only if you say so.
      const undated = !!here && c.expires === null && here.expires !== null && !lifetime;
      rows.push({ ...c, here, undated, unbanned: !!here && c.banned && !here.banned && db.everUnbanned(c.key) });
    });
    if (problems.length) throw new ImportError(problems);

    const sum = { found: rows.length, added: 0, unchanged: 0, changed: 0, banned: 0, expired: 0, unlimited: 0, dated: 0, endless: 0, active: 0, skipped: all - rows.length, lower: [], unbanned: [], undated: [] };
    for (const r of rows) {
      const diff = r.here && changes(r, at);
      if (!r.here) sum.added++; else if (diff.length) sum.changed++; else sum.unchanged++;
      if (r.here && lower(r, at)) sum.lower.push(r.key.slice(-4));
      if (r.undated && !r.banned && !r.here.banned) sum.undated.push(r.key.slice(-4));
      if (r.unbanned) sum.unbanned.push(r.key.slice(-4));
      else if (r.banned) sum.banned++;
      else if (r.expires != null && r.expires < at) sum.expired++;
      else { if (r.expires != null) sum.dated++; else if (!r.undated) sum.endless++; if (r.used) sum.active++; }
      if (r.seats === 0) sum.unlimited++;
      if (dryRun || (r.here && !(update && diff.length))) continue;
      if (!r.here) db.mintKey({ product: product.id, policy, key: r.key, maxMachines: r.seats, email: r.email, note: r.note, kind: r.expires == null ? 'perpetual' : 'subscription' });
      if (!r.here || diff.includes('expiry')) db.setExpires(r.key, r.expires);
      if (diff && diff.includes('seats')) db.setMaxMachines(r.key, r.seats);
      if (!r.here ? r.banned : diff.includes('ban')) db.setBanned(r.key, true, 'admin');
      // One line per key in the log, but no outgoing webhooks: nobody bought anything just now.
      db.log('admin_import', { key: r.key, product: product.id, detail: `via=${via} ${diff ? 'updated ' + diff.join(',') : 'added'}` });
    }
    return sum;
  });
}

// What the other service gives this customer that this server doesn't yet, and `lower`: whether it gives
// them less. Less is only reported, because you may have extended the key or added computers here. A
// ban here stays, whoever made it, and a key you unbanned here is only reported too. Two dates that are both over mean the same.
const never = (e) => e ?? Infinity, unlimited = (n) => n || Infinity;
const bothOver = ({ here, expires }, at) => never(expires) < at && never(here.expires) < at;

function changes(r, at) {
  const { here, seats, expires, banned, unbanned, undated } = r;
  return [unlimited(seats) > unlimited(db.seatLimit(here)) && 'seats', never(expires) > never(here.expires) && !undated && !bothOver(r, at) && 'expiry',
          banned && !here.banned && !unbanned && 'ban'].filter(Boolean);
}
function lower(r, at) {
  const { here, seats, expires } = r;
  return !here.banned && (unlimited(seats) < unlimited(db.seatLimit(here)) || (!here.lifetime && never(expires) < never(here.expires) && !bothOver(r, at)));
}

module.exports = { fetchLemonSqueezy, readFile, importKeys, ImportError };
