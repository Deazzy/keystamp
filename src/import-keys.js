'use strict';
// Brings license keys from another service into one product. Every key keeps its exact text, so
// customers go on using the key they already have.
//
//   const found = await fetchLemonSqueezy(apiKey)   or   readFile(text)     -> records, nothing saved
//   importKeys(product, found, { dryRun: true })                            -> what would happen
//
// It is all or nothing: one bad row means no key is imported. A key that is already here is left
// alone unless `update` is set, and even then nothing is taken from the customer except by a ban, and
// neither a ban nor an unban made here is undone. Activations move along with their keys: one that ended
// here never comes back, and one that has reached this server is never removed.
const db = require('./db');
const store = require('./ls-store');

const API = 'https://api.lemonsqueezy.com/v1/';
const LISTS = { 'license-keys': 'keys', 'order-items': 'order items', 'license-key-instances': 'activations' }; // type (and address) -> what we call them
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

// Every key in a Lemon Squeezy account, straight from its API (its dashboard has no key export), with
// what was bought and where it is activated. Keys come first: whatever is sold meanwhile is left out.
async function fetchLemonSqueezy(apiKey, { send = fetch, sleep = (s) => new Promise((r) => { setTimeout(r, s * 1000); }), onPage = () => {} } = {}) {
  // A character no header can carry would otherwise look like a lost connection.
  if (!/^[!-~]+$/.test(apiKey)) throw new Error('That Lemon Squeezy API key has a space or a character that keys never have. Copy it again.');
  const lists = [];
  for (const type of Object.keys(LISTS)) lists.push(await lemonList(type, apiKey, send, sleep, onPage));
  return join(...lists);
}
// Pages are asked for by number: the links in a reply are never followed, so the API key can only
// go to Lemon Squeezy. New entries arriving meanwhile move others to the next page, hence the Map.
async function lemonList(type, apiKey, send, sleep, onPage) {
  const seen = new Map();
  let total = null; // from the first page: one added while reading we needn't have, a removal can hide one we must
  for (let page = 1, last = 1; page <= last; page++) {
    const body = await lemonPage(type, apiKey, page, send, sleep);
    last = body?.meta?.page?.lastPage;
    if (!Array.isArray(body?.data) || !Number.isInteger(last) || last > MAX_PAGES) throw new Error('Lemon Squeezy sent an answer this importer does not understand.');
    total ??= Number(body.meta.page.total) || 0;
    for (const item of body.data) seen.set(String(item.id), item);
    onPage(page, last, LISTS[type]);
  }
  if (seen.size < total) throw new Error(`Lemon Squeezy has ${total} ${LISTS[type]} but sent ${seen.size}. Nothing was imported. Try again.`);
  return [...seen.values()];
}
async function lemonPage(type, apiKey, page, send, sleep) {
  for (let tries = 0; ; tries++) {
    let r, body, cutOff = false;
    try {
      r = await send(`${API}${type}?page[number]=${page}&page[size]=100`, {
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

const attrs = (item) => item?.attributes || item || {};
const idOf = (v) => (Number.isSafeInteger(Number(v)) && Number(v) > 0 ? Number(v) : undefined);
const nameOf = (v) => (typeof v === 'string' ? Array.from(v.replaceAll(/\p{Cc}/gu, '')).slice(0, 255).join('') : undefined);
const timeOf = (v) => toExpiry(v ?? null) || undefined; // only shown, so an odd date is left out instead of refused

// Puts the three lists together. Without a list of activations (null) nothing is known about them,
// which is not the same as a key that has none ([]).
function join(keys, orderItems, instances) {
  const items = new Map(orderItems.map((x) => [idOf(x.id), attrs(x)])), active = new Map();
  for (const x of instances || []) {
    const a = attrs(x), of = String(a.license_key_id ?? '');
    if (!of) throw new Error('An activation does not say which key it belongs to. Nothing was imported.');
    if (!active.has(of)) active.set(of, []);
    active.get(of).push({ id: a.identifier, name: nameOf(a.name) ?? null, created: timeOf(a.created_at) ?? null });
  }
  return keys.map((x) => fromItem(x, items, instances && active));
}

// One key of the Lemon Squeezy API, or a plain object with the same names. `meta` keeps only what is known.
function fromItem(item, items, active) {
  const a = attrs(item), id = idOf(item?.id), itemId = idOf(a.order_item_id), bought = (itemId && items.get(itemId)) || {};
  const meta = { store_id: idOf(a.store_id), order_id: idOf(a.order_id), order_item_id: itemId,
                 product_id: idOf(a.product_id), product_name: nameOf(bought.product_name), variant_id: idOf(bought.variant_id), variant_name: nameOf(bought.variant_name),
                 customer_id: idOf(a.customer_id), customer_name: nameOf(a.user_name), created: timeOf(a.created_at) };
  return { key: a.key, status: a.status, disabled: a.disabled, limit: a.activation_limit, expires: a.expires_at, email: a.user_email,
           from: a.product_id, order: a.order_id, used: a.instances_count,
           id: id ?? null, meta: id ? Object.fromEntries(Object.entries(meta).filter(([, v]) => v !== undefined)) : null, activations: id && active ? active.get(String(id)) || [] : null };
}

const COLUMNS = { key: ['key', 'license_key', 'licensekey', 'license'], status: ['status'], disabled: ['disabled'], limit: ['activation_limit', 'max_activations', 'limit'],
  expires: ['expires_at', 'expires', 'expiry', 'expiry_date', 'expiration_date'], email: ['user_email', 'email', 'customer_email'],
  from: ['product_id'], order: ['order_id'], used: ['instances_count'] };

// A saved file: the API's own JSON (one reply, a list of replies, or a list of entries; keys, order items
// and activations may be mixed) or a CSV with a header line.
function readFile(text) {
  text = String(text).replace(/^\uFEFF/, '');
  if (/^\s*[[{]/.test(text)) {
    let v;
    try { v = JSON.parse(text); } catch { throw new Error('This file is not valid JSON.'); }
    const typeOf = (x) => (Object.hasOwn(LISTS, x?.type ?? '') ? x.type : 'license-keys');
    const lists = Object.fromEntries(Object.keys(LISTS).map((type) => [type, []])), totals = {};
    for (const x of [v].flat()) {
      const items = Array.isArray(x?.data) ? x.data : [x], type = typeOf(items[0]);
      for (const item of items) lists[typeOf(item)].push(item);
      totals[type] = Math.max(totals[type] || 0, Number(x?.meta?.page?.total) || 0);
    }
    for (const [type, total] of Object.entries(totals)) {
      const found = new Set(lists[type].map((x) => x?.id ?? x)).size; // a page saved twice must not hide a missing one
      if (found < total) throw new Error(`This file has ${found} of ${total} ${LISTS[type]}. Save every page, and put the replies in one list.`);
    }
    const instances = lists['license-key-instances'];
    return join(lists['license-keys'], lists['order-items'], instances.length ? instances : null);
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
             email: cell('email'), from: cell('from') || undefined, order: cell('order') || undefined, used: cell('used'),
             id: null, meta: null, activations: null };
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
    const at = db.now(), problems = [], rows = [], spelled = new Set(), listed = new Set();
    const holder = new Map(records.some((r) => r.activations?.length) ? db.q("SELECT hwid, key FROM machines WHERE hwid LIKE 'ls:%'").all().map((m) => [m.hwid.slice(3), m.key]) : []);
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
      const activations = r.activations && r.activations.map((x) => ({ ...x, id: store.instanceId(x.id) }));
      for (const { id } of activations || []) {
        if (!id) return bad('has an activation whose id is not a UUID');
        if (listed.has(id)) return bad('has an activation that is in the list twice');
        listed.add(id);
        if ((holder.get(id) ?? c.key) !== c.key) return bad('has an activation that is already on another key here');
      }
      // A subscription that is still running can have no end date there, so "none" removes yours only if you say so.
      const undated = !!here && c.expires === null && here.expires !== null && !lifetime;
      // What is known here stays when the list doesn't have it, such as the product's name.
      const ls = r.id && { id: r.id, meta: { ...store.metaOf(here), ...r.meta } };
      rows.push({ ...c, here, ls, activations, moves: moves(c.key, here, activations), undated, unbanned: !!here && c.banned && !here.banned && db.everUnbanned(c.key) });
    });
    if (problems.length) throw new ImportError(problems);

    const sum = { found: rows.length, added: 0, unchanged: 0, changed: 0, banned: 0, expired: 0, unlimited: 0, dated: 0, endless: 0, active: 0, skipped: all - rows.length, lower: [], unbanned: [], undated: [],
                  activations: 0, activationsAdded: 0, activationsRemoved: 0, activationsEnded: 0 };
    for (const r of rows) {
      const diff = r.here && changes(r, at), { add, drop, keep, ended } = r.moves;
      if (!r.here) sum.added++; else if (diff.length) sum.changed++; else sum.unchanged++;
      if (r.here && lower(r, at)) sum.lower.push(r.key.slice(-4));
      if (r.undated && !r.banned && !r.here.banned) sum.undated.push(r.key.slice(-4));
      if (r.unbanned) sum.unbanned.push(r.key.slice(-4));
      else if (r.banned) sum.banned++;
      else if (r.expires != null && r.expires < at) sum.expired++;
      else { if (r.expires != null) sum.dated++; else if (!r.undated) sum.endless++; if (r.used && !r.activations) sum.active++; } // active: in use, but the list doesn't say where
      if (r.seats === 0) sum.unlimited++;
      sum.activations += r.activations?.length || 0;
      sum.activationsEnded += ended;
      if (r.here && !update) continue;
      sum.activationsAdded += add.length;
      sum.activationsRemoved += drop.length;
      if (dryRun) continue;
      for (const x of r.here?.machine_timeout_days > 0 ? keep : []) store.keepAlive(r.key, x.id);
      if (r.here && !diff.length) continue;
      if (!r.here) db.mintKey({ product: product.id, policy, key: r.key, maxMachines: r.seats, email: r.email, note: r.note, kind: r.expires == null ? 'perpetual' : 'subscription' });
      if (!r.here || diff.includes('expiry')) db.setExpires(r.key, r.expires);
      if (diff && diff.includes('seats')) db.setMaxMachines(r.key, r.seats);
      if (!r.here ? r.banned : diff.includes('ban')) db.setBanned(r.key, true, 'admin');
      if (r.ls && (!r.here || diff.includes('details'))) store.saveKey(r.key, r.ls);
      if (diff && diff.includes('details')) db.setBilling(r.key, { email: r.email });
      for (const x of add) store.addActivation(r.key, x); // over the limit too: they were all allowed there
      for (const x of drop) store.dropUnused(r.key, x.id);
      // One line per key in the log, but no outgoing webhooks: nobody bought anything just now.
      db.log('admin_import', { key: r.key, product: product.id, detail: `via=${via} ${diff ? 'updated ' + diff.join(',') : 'added'}` });
    }
    if (!dryRun) saveProduct(product.id, rows.filter((r) => r.ls && (update || !r.here)), update);
    return sum;
  });
}

// Keys made here later answer with the store, product and variant of the newest key that was imported.
function saveProduct(id, rows, update) {
  const row = db.getProduct(id), had = row.ls_meta;
  if (had && !update) return;
  if (had) rows = rows.filter((r) => r.ls.meta.product_name !== undefined); // a list without names must not wipe them
  if (!rows.length) return;
  const { store_id, product_id, product_name, variant_id, variant_name } = rows.reduce((a, b) => (b.ls.id > a.ls.id ? b : a)).ls.meta;
  const meta = { store_id, product_id, product_name, variant_id, variant_name };
  if (JSON.stringify(meta) !== had) store.saveProductMeta(id, meta);
}

// What happens to a key's activations. add: active there, not here yet. drop: gone there, and never seen
// by this server. keep: active there, not seen here yet. ended: active there, but ended here.
function moves(key, here, activations) {
  if (!activations) return { add: [], drop: [], keep: [], ended: 0 };
  const mine = here ? store.activations(key) : [], unused = mine.filter((x) => !x.used);
  const has = new Set(mine.map((x) => x.id)), there = new Set(activations.map((x) => x.id));
  const missing = activations.filter((x) => !has.has(x.id)), add = missing.filter((x) => !store.isGone(key, x.id));
  return { add, ended: missing.length - add.length, drop: unused.filter((x) => !there.has(x.id)), keep: unused.filter((x) => there.has(x.id)) };
}

// What the other service gives this customer that this server doesn't yet, and `lower`: whether it gives
// them less. Less is only reported, because you may have extended the key or added computers here. A
// ban here stays, whoever made it, and a key you unbanned here is only reported too. Two dates that are both over mean the same.
const never = (e) => e ?? Infinity, unlimited = (n) => n || Infinity;
const bothOver = ({ here, expires }, at) => never(expires) < at && never(here.expires) < at;

function changes(r, at) {
  const { here, ls, email, seats, expires, banned, unbanned, undated } = r;
  return [unlimited(seats) > unlimited(db.seatLimit(here)) && 'seats', never(expires) > never(here.expires) && !undated && !bothOver(r, at) && 'expiry',
          banned && !here.banned && !unbanned && 'ban',
          ls && (here.ls_id !== ls.id || here.ls_meta !== JSON.stringify(ls.meta) || (email && email !== here.email)) && 'details', r.moves.add.length + r.moves.drop.length > 0 && 'activations'].filter(Boolean);
}
function lower(r, at) {
  const { here, seats, expires } = r;
  return !here.banned && (unlimited(seats) < unlimited(db.seatLimit(here)) || (!here.lifetime && never(expires) < never(here.expires) && !bothOver(r, at)));
}

module.exports = { fetchLemonSqueezy, readFile, importKeys, ImportError };
