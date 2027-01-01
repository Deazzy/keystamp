'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const net = require('node:net');
const Database = require('better-sqlite3');
const cfg = require('./config');
const kc = require('./crypto');
const rules = require('./licensing');
const { now, parseFeatures, keyKind, keyStatus, seatLimit, activeWindowSec } = rules;

let db = null;

function open() {
  if (db) return db;
  fs.mkdirSync(path.dirname(cfg.dbPath), { recursive: true, mode: 0o700 });
  precreatePrivate(cfg.dbPath);
  db = new Database(cfg.dbPath);
  // The first start after an upgrade may build indexes over a big log. The server and the panel often
  // start together: the second one waits for that instead of giving up after the usual 5 seconds.
  db.pragma('busy_timeout = 600000');
  // Switching a file to WAL ignores that wait: it fails at once while the other process does the same.
  for (let tries = 100; ; tries--) {
    try { db.pragma('journal_mode = WAL'); break; } catch (e) { if (e.code !== 'SQLITE_BUSY' || !tries) throw e; }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100); // sleep 100 ms
  }
  db.transaction(migrate).immediate(); // one at a time, so both can't adopt the same old install
  db.pragma('busy_timeout = 5000');
  lockDown(cfg.dbPath);
  return db;
}

// Create the database file owner-only BEFORE SQLite opens it, so there is no moment where another
// local account could open it and keep reading after the later chmod. SQLite gives the -wal and
// -shm files the same mode as the main file. Fails startup if the mode can't be set.
function precreatePrivate(file) {
  if (process.platform === 'win32' || file === ':memory:' || String(file).startsWith('file:')) return;
  const fd = fs.openSync(file, fs.constants.O_RDWR | fs.constants.O_CREAT, 0o600);
  try { fs.fchmodSync(fd, 0o600); } finally { fs.closeSync(fd); }
}

// The database holds every license key, customer email, machine ID and IP address. Make it (and
// SQLite's -wal/-shm side files) readable by the server's own user only. No-op on Windows.
function lockDown(file) {
  for (const f of [file, file + '-wal', file + '-shm']) {
    try { fs.chmodSync(f, 0o600); } catch { /* missing side file or unsupported FS */ }
  }
  // Same for keys/ (signing keys, secret K, admin token) on installs made before this was added.
  try { fs.chmodSync(cfg.keysDir, 0o700); } catch { /* not created yet */ }
}

function close() { if (db) { db.close(); db = null; stmts.clear(); } }

// Every query goes through q(sql): it opens the database the first time it's needed, and keeps
// each prepared statement so the same SQL is only compiled once.
const stmts = new Map();
function q(sql) {
  let st = stmts.get(sql);
  if (!st) { st = open().prepare(sql); stmts.set(sql, st); }
  return st;
}

// ---- schema ----------------------------------------------------------------
// products  one row per app being licensed (its own signing key, secret K, key prefix)
// keys      license keys; each belongs to exactly one product
// machines  which machines (HWIDs) a key has been activated on - the "seats" it uses
// sessions  one-time login challenges
// logs      every license/heartbeat event
// settings  small key/value store (global lockdown, default product)

function migrate() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS products (
      id          TEXT PRIMARY KEY,                -- short slug used in URLs: /v1/products/<id>/...
      name        TEXT    NOT NULL,
      key_prefix  TEXT    NOT NULL,                -- keys look like PREFIX-XXXXX-XXXXX-XXXXX-XXXXX
      keys_dir    TEXT    NOT NULL DEFAULT '',     -- folder under keys/ ('' = keys/ itself, legacy)
      seal_magic  TEXT    NOT NULL,                -- tag constant for the sealed-blob format
      epoch       INTEGER NOT NULL DEFAULT 1,      -- bumped on every secret rotation
      locked      INTEGER NOT NULL DEFAULT 0,      -- per-product kill switch
      created     INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS keys (
      key         TEXT PRIMARY KEY,
      plan        TEXT    NOT NULL DEFAULT 'default',
      created     INTEGER NOT NULL,
      expires     INTEGER,                       -- unix sec; NULL = lifetime
      hwid        TEXT,                          -- first machine bound (kept for the dashboards)
      hwid_locked INTEGER NOT NULL DEFAULT 1,    -- legacy flag; max_machines supersedes it
      banned      INTEGER NOT NULL DEFAULT 0,
      note        TEXT,
      uses        INTEGER NOT NULL DEFAULT 0,
      last_seen   INTEGER
    );
    CREATE TABLE IF NOT EXISTS machines (
      key        TEXT NOT NULL,
      hwid       TEXT NOT NULL,
      first_seen INTEGER NOT NULL,
      last_seen  INTEGER,
      PRIMARY KEY (key, hwid)
    );
    CREATE TABLE IF NOT EXISTS sessions (
      id        TEXT PRIMARY KEY,
      challenge TEXT    NOT NULL,
      nonce     TEXT,                          -- client-chosen freshness, echoed signed (anti-replay)
      created   INTEGER NOT NULL,
      expires   INTEGER NOT NULL,
      used      INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS logs (
      id     INTEGER PRIMARY KEY AUTOINCREMENT,
      ts     INTEGER NOT NULL,
      event  TEXT    NOT NULL,
      key    TEXT,
      hwid   TEXT,
      ip     TEXT,
      detail TEXT
    );
    CREATE TABLE IF NOT EXISTS settings (
      k TEXT PRIMARY KEY,
      v TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_logs_ts ON logs(ts);
    CREATE INDEX IF NOT EXISTS idx_logs_key ON logs(key);
    CREATE INDEX IF NOT EXISTS idx_logs_event_ip ON logs(event, ip, ts);
  `);
  // additive migrations for databases created before a column existed
  addColumnIfMissing('sessions', 'nonce', 'TEXT');
  addColumnIfMissing('sessions', 'product', 'TEXT');
  addColumnIfMissing('keys', 'product', 'TEXT');
  addColumnIfMissing('keys', 'max_machines', 'INTEGER'); // NULL = derive from hwid_locked; 0 = unlimited
  addColumnIfMissing('logs', 'product', 'TEXT');
  // Phase 2: licensing models, floating seats, billing
  addColumnIfMissing('keys', 'policy', 'TEXT');            // name of the policy it was minted from
  addColumnIfMissing('keys', 'kind', 'TEXT');              // perpetual | subscription | trial
  addColumnIfMissing('keys', 'features', 'TEXT');          // JSON array of feature flags
  addColumnIfMissing('keys', 'max_concurrent', 'INTEGER'); // floating seats: machines running at once (0 = no limit)
  addColumnIfMissing('keys', 'offline_days', 'INTEGER');   // how long an offline license file may last (0 = not allowed)
  addColumnIfMissing('keys', 'email', 'TEXT');             // customer email (from checkout)
  addColumnIfMissing('keys', 'order_ref', 'TEXT');         // e.g. Stripe checkout session id
  addColumnIfMissing('keys', 'payment_ref', 'TEXT');       // e.g. Stripe payment intent id
  addColumnIfMissing('keys', 'subscription_ref', 'TEXT');  // e.g. Stripe subscription id
  addColumnIfMissing('keys', 'ban_source', 'TEXT');        // who banned it: 'admin', 'refund' or 'dispute' (NULL on old rows = admin)
  addColumnIfMissing('machines', 'offline_until', 'INTEGER'); // latest valid_until of an offline file issued to this machine
  addColumnIfMissing('machines', 'released_at', 'INTEGER');   // when it last gave its floating slot back (last_seen is NULL then)
  db.exec(`
    CREATE TABLE IF NOT EXISTS policies (
      product        TEXT    NOT NULL,
      name           TEXT    NOT NULL,             -- e.g. trial, pro-yearly, team-floating, lifetime
      kind           TEXT    NOT NULL DEFAULT 'perpetual',
      days           INTEGER,                      -- validity length; NULL = never expires
      max_machines   INTEGER NOT NULL DEFAULT 1,   -- 0 = unlimited
      max_concurrent INTEGER NOT NULL DEFAULT 0,   -- 0 = no limit on machines running at once
      features       TEXT    NOT NULL DEFAULT '[]',
      offline_days   INTEGER NOT NULL DEFAULT 0,
      created        INTEGER NOT NULL,
      PRIMARY KEY (product, name)
    );
    CREATE TABLE IF NOT EXISTS trials (
      product TEXT NOT NULL,
      hwid    TEXT NOT NULL,
      key     TEXT NOT NULL,
      created INTEGER NOT NULL,
      PRIMARY KEY (product, hwid)
    );
    CREATE TABLE IF NOT EXISTS webhook_events (
      id       TEXT PRIMARY KEY,
      source   TEXT NOT NULL,
      type     TEXT,
      received INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS webhooks (          -- OUTGOING webhooks (see src/webhooks.js)
      id      TEXT PRIMARY KEY,
      url     TEXT NOT NULL,
      secret  TEXT NOT NULL,
      events  TEXT NOT NULL,                       -- JSON array of event names, or '*'
      enabled INTEGER NOT NULL DEFAULT 1,
      created INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS webhook_deliveries (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      webhook    TEXT NOT NULL,
      event      TEXT NOT NULL,
      payload    TEXT NOT NULL,
      attempts   INTEGER NOT NULL DEFAULT 0,
      next_at    INTEGER NOT NULL,
      status     TEXT NOT NULL DEFAULT 'pending',  -- pending | ok | failed
      last_code  INTEGER,
      last_error TEXT,
      created    INTEGER NOT NULL,
      done_at    INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_wh_due ON webhook_deliveries (status, next_at);
    CREATE TABLE IF NOT EXISTS subscriptions (
      ref        TEXT PRIMARY KEY,
      period_end INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_keys_sub ON keys(subscription_ref);
    CREATE INDEX IF NOT EXISTS idx_keys_order ON keys(order_ref);
    CREATE INDEX IF NOT EXISTS idx_keys_payment ON keys(payment_ref);
  `);
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_keys_product ON keys(product);
    CREATE INDEX IF NOT EXISTS idx_keys_nocase ON keys(key COLLATE NOCASE); -- storedKey()
    CREATE INDEX IF NOT EXISTS idx_trials_key ON trials(key);
    -- The overview asks "these events since then" every few seconds; the IP sweep runs every minute.
    CREATE INDEX IF NOT EXISTS idx_logs_event_ts ON logs(event, ts);
    CREATE INDEX IF NOT EXISTS idx_logs_with_ip ON logs(ts) WHERE ip IS NOT NULL;
  `);
  // Self-service seat releases, for the monthly limit. They used to be counted from the logs,
  // which meant clearing old logs would quietly reset everyone's limit.
  db.exec(`
    CREATE TABLE IF NOT EXISTS releases (key TEXT NOT NULL, ts INTEGER NOT NULL);
    -- Money events from the payment webhooks, for the Sales page. amount is in the currency's
    -- smallest unit (cents) and negative for refunds and chargebacks.
    CREATE TABLE IF NOT EXISTS sales (
      id       INTEGER PRIMARY KEY AUTOINCREMENT,
      ts       INTEGER NOT NULL,
      kind     TEXT    NOT NULL,             -- sale | renewal | refund | dispute
      amount   INTEGER NOT NULL,
      currency TEXT    NOT NULL,
      product  TEXT,
      key      TEXT,
      email    TEXT,
      ref      TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_sales_ts ON sales(ts);
    CREATE INDEX IF NOT EXISTS idx_releases_key ON releases(key, ts);
    -- Addresses a key was used from, for max_ips (one row per key + IP).
    CREATE TABLE IF NOT EXISTS key_ips (
      key        TEXT NOT NULL,
      ip         TEXT NOT NULL,
      first_seen INTEGER NOT NULL,
      last_seen  INTEGER NOT NULL,
      PRIMARY KEY (key, ip)
    );
    -- Machines and addresses refused on every key, whatever key they use.
    CREATE TABLE IF NOT EXISTS blocklist (
      kind    TEXT    NOT NULL,                -- hwid | ip
      value   TEXT    NOT NULL,
      note    TEXT,
      hits    INTEGER NOT NULL DEFAULT 0,
      created INTEGER NOT NULL,
      PRIMARY KEY (kind, value)
    );
    -- Downloadable versions of a product (src/releases.js). Not the seat-release table above.
    CREATE TABLE IF NOT EXISTS versions (
      product     TEXT NOT NULL,
      version     TEXT NOT NULL,
      branch      TEXT NOT NULL DEFAULT 'stable',
      status      TEXT NOT NULL DEFAULT 'draft',   -- draft | published
      notes       TEXT,
      file_name   TEXT,
      file_size   INTEGER,
      file_sha256 TEXT,
      feature     TEXT,                            -- only keys with this feature flag may download it
      created     INTEGER NOT NULL,
      published   INTEGER,
      PRIMARY KEY (product, branch, version)
    );
  `);
  // Lukittu-gap limits. On policies they are templates; minting copies them onto the key.
  for (const t of ['policies', 'keys']) {
    addColumnIfMissing(t, 'max_ips', 'INTEGER NOT NULL DEFAULT 0');              // 0 = no IP limit
    addColumnIfMissing(t, 'ip_timeout_days', 'INTEGER NOT NULL DEFAULT 0');      // unseen this long: the IP stops counting
    addColumnIfMissing(t, 'machine_timeout_days', 'INTEGER NOT NULL DEFAULT 0'); // unseen this long: the machine frees its seat
    addColumnIfMissing(t, 'metadata', "TEXT NOT NULL DEFAULT '{}'");             // JSON object added to the signed reply as meta
  }
  addColumnIfMissing('policies', 'expiry_start', "TEXT NOT NULL DEFAULT 'created'"); // created | first_use
  addColumnIfMissing('keys', 'lifetime', 'INTEGER');     // 1 = the owner made it lifetime: a billing renewal or cancellation leaves its expiry alone
  addColumnIfMissing('keys', 'pending_days', 'INTEGER'); // first_use keys: days to grant at first activation (expires stays NULL until then)
  // Lemon Squeezy: its old activations are machines with hwid "ls:<instance id>" (src/ls-store.js).
  addColumnIfMissing('machines', 'ls_name', 'TEXT');        // the activation's name there
  addColumnIfMissing('machines', 'ls_created', 'INTEGER');  // when it was activated there (first_seen is when it came here)
  addColumnIfMissing('keys', 'ls_id', 'INTEGER');           // the key's number in Lemon Squeezy-style replies
  addColumnIfMissing('keys', 'ls_meta', 'TEXT');            // JSON: the ids and names those replies carry
  addColumnIfMissing('products', 'ls_on', 'INTEGER NOT NULL DEFAULT 0');         // 1 = /ls/<product>/v1/licenses/... answers
  addColumnIfMissing('products', 'ls_hide_buyer', 'INTEGER NOT NULL DEFAULT 0'); // 1 = without the buyer's name and email
  addColumnIfMissing('products', 'ls_last_used', 'INTEGER');
  addColumnIfMissing('products', 'ls_meta', 'TEXT');        // JSON: store, product and variant for keys made here
  // Activations that ended here. An import must never bring one back.
  db.exec('CREATE TABLE IF NOT EXISTS ls_gone (key TEXT NOT NULL, id TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (key, id))');
  if (db.prepare('SELECT COUNT(*) c FROM releases').get().c === 0) {
    db.prepare(`INSERT INTO releases (key, ts) SELECT key, ts FROM logs
                WHERE event = 'machine_released' AND key IS NOT NULL AND ts >= ?`).run(now() - 30 * 86_400);
  }
  adoptLegacyInstall();
  // The machines table is the only record of which machines use a key. keys.hwid is an old copy
  // of the first one; adoptLegacyInstall already moved it into machines, so empty it once.
  if (getSetting('seats_in_machines_only') !== '1') {
    db.prepare('UPDATE keys SET hwid = NULL').run();
    setSetting('seats_in_machines_only', '1');
  }
}

function addColumnIfMissing(table, col, decl) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  if (cols.some((c) => c.name === col)) return;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${decl}`);
}

// Upgrading a single-app install (from before products existed): its keys already live in keys/ and its
// license keys have no product. Wrap all of that into product #1 so nothing changes for the
// client that is already shipped: same signing key, same secret, same seal format, same routes.
function adoptLegacyInstall() {
  if (getSetting('legacy_adopted') === '1') return;
  const hasProducts = db.prepare('SELECT COUNT(*) c FROM products').get().c > 0;
  const orphanKeys = db.prepare('SELECT COUNT(*) c FROM keys WHERE product IS NULL').get().c;
  const legacyKeyFiles = kc.keysExist({ keys_dir: '' });
  if (!hasProducts && (orphanKeys > 0 || legacyKeyFiles)) {
    const id = slug(cfg.legacyAppName) || 'app';
    db.prepare(`INSERT INTO products (id, name, key_prefix, keys_dir, seal_magic, epoch, created)
                VALUES (?,?,?,?,?,?,?)`)
      .run(id, cfg.legacyAppName, id.toUpperCase(), '', kc.LEGACY_SEAL_MAGIC, cfg.epochOverride || 1, now());
    setSetting('default_product', id);
  }
  const def = getSetting('default_product');
  if (def) {
    db.prepare('UPDATE keys SET product = ? WHERE product IS NULL').run(def);
    db.prepare('UPDATE logs SET product = ? WHERE product IS NULL').run(def);
  }
  // Keys bound to a machine before seats existed: record that machine as their first seat.
  db.prepare(`INSERT OR IGNORE INTO machines (key, hwid, first_seen, last_seen)
              SELECT key, hwid, created, last_seen FROM keys WHERE hwid IS NOT NULL`).run();
  setSetting('legacy_adopted', '1');
}

function slug(s) { return String(s || '').toLowerCase().replaceAll(/[^a-z0-9_]+/g, '_').replaceAll(/^_+|_+$/g, '').slice(0, 32); }

// ---- products --------------------------------------------------------------

const PRODUCT_ID_RE = /^[a-z][a-z0-9_]{1,31}$/;

function getProduct(id) {
  return q('SELECT * FROM products WHERE id = ?').get(String(id || '')) || null;
}

function listProducts() {
  return q('SELECT * FROM products ORDER BY created').all();
}

// The product the old /api/* routes serve (the original app). Falls back to the only product.
function defaultProduct() {
  const id = getSetting('default_product');
  if (id) { const p = getProduct(id); if (p) return p; }
  const all = listProducts();
  return all.length === 1 ? all[0] : null;
}

function setDefaultProduct(id) {
  if (!getProduct(id)) throw new Error('no such product: ' + id);
  setSetting('default_product', id);
}

// Creates the product row AND its key material (keys/<id>/), and writes its public-key header.
function createProduct({ id, name = null, keyPrefix = null } = {}) {
  id = String(id || '').trim().toLowerCase();
  if (!PRODUCT_ID_RE.test(id)) throw new Error('product id must be 2-32 chars: a-z, 0-9, _ , starting with a letter');
  if (getProduct(id)) throw new Error('product already exists: ' + id);
  const prefix = String(keyPrefix || id).toUpperCase().replaceAll(/[^A-Z0-9]/g, '').slice(0, 12) || 'KEY';
  const row = { id, name: name || id, key_prefix: prefix, keys_dir: id, seal_magic: kc.DEFAULT_SEAL_MAGIC, epoch: 1 };
  kc.genKeys(row, false);
  q(`INSERT INTO products (id, name, key_prefix, keys_dir, seal_magic, epoch, created)
              VALUES (@id, @name, @key_prefix, @keys_dir, @seal_magic, @epoch, @created)`)
    .run({ ...row, created: now() });
  if (!getSetting('default_product')) setSetting('default_product', id);
  require('./webhooks').emit('product.created', { id, name: row.name }); // lazy: webhooks.js needs this module
  return getProduct(id);
}

// The epoch the client sees. The original product honours the old UNITY_EPOCH / KEYSTAMP_EPOCH
// env var if it is set, so an existing systemd unit keeps working.
function productEpoch(p) {
  if (!p.keys_dir && cfg.epochOverride != null) return cfg.epochOverride;
  return p.epoch;
}

function bumpEpoch(id) {
  q('UPDATE products SET epoch = epoch + 1 WHERE id = ?').run(id);
  return getProduct(id);
}

function setProductLocked(id, locked) {
  return q('UPDATE products SET locked = ? WHERE id = ?').run(locked ? 1 : 0, id).changes;
}

// ---- policies (licensing models) ------------------------------------------
// A policy is a template for keys: "trial = 14 days, 1 machine", "pro-yearly = subscription,
// 365 days, 2 machines, features [export, sync]", "team = floating, 5 running at once".
// Minting from a policy copies its values onto the key, so editing a policy later never
// silently changes licenses you already sold.

const KINDS = ['perpetual', 'subscription', 'trial'];

const EXPIRY_STARTS = new Set(['created', 'first_use']);

// Custom fields a seller adds to every signed reply (tier name, seat count, ...). Kept small
// because it rides along on every heartbeat.
function parseMetadata(m) {
  if (m == null || m === '') return {};
  let v = m;
  if (typeof m === 'string') { try { v = JSON.parse(m); } catch { throw new Error('metadata must be a JSON object'); } }
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('metadata must be a JSON object');
  if (JSON.stringify(v).length > 2048) throw new Error('metadata is limited to 2 KB');
  return v;
}
const metaOf = (row) => { try { return parseMetadata(row.metadata); } catch { return {}; } };
// 0 means "no limit" in all of these, so anything else that isn't a count (blank included) is
// refused, never read as 0. Callers fill in the default for a limit that was left out.
function count(v) {
  v = String(v ?? '').trim();
  if (!/^\d{1,9}$/.test(v)) throw new Error('limits must be whole numbers, 0 or more (0 = no limit)');
  return Number(v);
}

// The end of a period of `days` from `base`. Refuses a result outside 1970..9999: past year 275760
// JavaScript can't format the date, and one such key broke every list and export it appeared in.
const MAX_EXPIRY = 253_402_300_799;
function expiryAt(base, days) {
  const at = base + Math.round(Number(days) * 86_400);
  if (!(at >= 0 && at <= MAX_EXPIRY)) throw new Error('days is out of range');
  return at;
}

function createPolicy(product, { name, kind = 'perpetual', days = null, maxMachines = null, maxConcurrent = null, features = [], offlineDays = 0,
                                 maxIps = null, ipTimeoutDays = null, machineTimeoutDays = null, expiryStart = null, metadata = null } = {}) {
  if (!getProduct(product)) throw new Error('no such product: ' + product);
  name = String(name || '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(name)) throw new Error('policy name: 1-32 chars of a-z 0-9 _ -');
  if (!KINDS.includes(kind)) throw new Error('kind must be one of ' + KINDS.join(', '));
  if (days != null && !Number.isFinite(Number(days))) throw new Error('policy days must be a number'); // NaN would be stored as NULL = lifetime
  if (days != null) expiryAt(now(), days);
  if ((kind === 'trial' || kind === 'subscription') && !(Number(days) > 0)) throw new Error(`a ${kind} policy needs --days`);
  // Fields left out keep the policy's current values, so an older client saving it doesn't reset them.
  const prev = getPolicy(product, name) || {};
  maxMachines ??= prev.max_machines ?? 1; maxConcurrent ??= prev.max_concurrent ?? 0; maxIps ??= prev.max_ips ?? 0;
  ipTimeoutDays ??= prev.ip_timeout_days ?? 0; machineTimeoutDays ??= prev.machine_timeout_days ?? 0;
  metadata ??= prev.metadata;
  expiryStart = expiryStart || prev.expiry_start || 'created';
  if (!EXPIRY_STARTS.has(expiryStart)) throw new Error('expiry start must be one of ' + [...EXPIRY_STARTS].join(', '));
  if (expiryStart === 'first_use' && !(Number(days) > 0)) throw new Error('expiry from first use needs --days');
  q(`INSERT INTO policies (product, name, kind, days, max_machines, max_concurrent, features, offline_days,
                           max_ips, ip_timeout_days, machine_timeout_days, expiry_start, metadata, created)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
              ON CONFLICT(product, name) DO UPDATE SET kind=excluded.kind, days=excluded.days,
                max_machines=excluded.max_machines, max_concurrent=excluded.max_concurrent,
                features=excluded.features, offline_days=excluded.offline_days, max_ips=excluded.max_ips,
                ip_timeout_days=excluded.ip_timeout_days, machine_timeout_days=excluded.machine_timeout_days,
                expiry_start=excluded.expiry_start, metadata=excluded.metadata`)
    .run(product, name, kind, days == null ? null : Number(days), count(maxMachines), count(maxConcurrent),
         JSON.stringify(parseFeatures(features)), count(offlineDays ?? 0), count(maxIps), count(ipTimeoutDays),
         count(machineTimeoutDays), expiryStart, JSON.stringify(parseMetadata(metadata)), now());
  return getPolicy(product, name);
}

function getPolicy(product, name) {
  const r = q('SELECT * FROM policies WHERE product = ? AND name = ?').get(product, String(name || '').toLowerCase());
  return r ? { ...r, features: parseFeatures(r.features), metadata: metaOf(r) } : null;
}

function listPolicies(product = null) {
  const rows = product ? q('SELECT * FROM policies WHERE product = ? ORDER BY created').all(product)
                       : q('SELECT * FROM policies ORDER BY product, created').all();
  return rows.map((r) => ({ ...r, features: parseFeatures(r.features), metadata: metaOf(r) }));
}

function deletePolicy(product, name) {
  return q('DELETE FROM policies WHERE product = ? AND name = ?').run(product, name).changes;
}

// ---- sessions (one-time challenge) ----------------------------------------

function createSession(product, nonce = null) {
  const id = crypto.randomBytes(16).toString('hex');
  const challenge = crypto.randomBytes(32).toString('base64');
  const t = now();
  q('INSERT INTO sessions (id, challenge, nonce, product, created, expires, used) VALUES (?,?,?,?,?,?,0)')
    .run(id, challenge, nonce, product.id, t, t + cfg.sessionTtlSec);
  return { id, challenge };
}

// Atomically verify + consume a session. Returns the session's { nonce }
// exactly once, and only if it belongs to this product, the challenge matches and it has
// not expired; else null.
function consumeSession(product, id, challenge) {
  return transaction(() => {
    const row = q('SELECT * FROM sessions WHERE id = ?').get(id);
    if (!row) return null;
    if (row.used) return null;
    if (row.expires < now()) return null;
    if (row.challenge !== challenge) return null;
    if ((row.product || product.id) !== product.id) return null;
    q('UPDATE sessions SET used = 1 WHERE id = ?').run(id);
    return { nonce: row.nonce };
  });
}

function sweepSessions() {
  q('DELETE FROM sessions WHERE expires < ?').run(now() - 3600);
  q('DELETE FROM releases WHERE ts < ?').run(now() - 31 * 86_400);
  forgetOldIps();
  forgetOldHeartbeats();
  purgeExpiredKeys();
}

// Deletes keys that ran out more than `days` days ago (0 = keep them forever). Keeps the SQLite
// file small on a Pi. Returns how many keys went.
function purgeExpiredKeys(days = runtime('deleteExpiredAfterDays')) {
  if (!(days > 0)) return 0;
  return transaction(() => {
    // Kept: trial keys (their trials row is what stops a second free trial on that machine), banned
    // keys (the ban is the record) and subscription keys (a late payment can still renew them).
    const old = q(`SELECT key, product FROM keys WHERE expires IS NOT NULL AND expires < ? AND banned = 0
                   AND subscription_ref IS NULL AND key NOT IN (SELECT key FROM trials)`).all(now() - days * 86_400);
    for (const r of old) { deleteKey(r.key); log('key_purged', { key: r.key, product: r.product, detail: `expired over ${days}d ago` }); }
    return old.length;
  });
}

// Erases IP addresses older than KEYSTAMP_IP_RETENTION_DAYS from the event log. The stored data
// isn't encrypted, so keeping less is the simplest protection. Returns how many rows changed.
function forgetOldIps(days = runtime('ipRetentionDays')) {
  if (!(days > 0)) return 0;
  // key_ips (for max_ips) follows the same rule, so an IP limit's memory never outlasts retention.
  q('DELETE FROM key_ips WHERE last_seen < ?').run(now() - days * 86_400);
  return q('UPDATE logs SET ip = NULL WHERE ip IS NOT NULL AND ts < ?').run(now() - days * 86_400).changes;
}

// Deletes routine check-ins older than the setting. At most `limit` rows per call, so the first
// clean-up of a big log never holds up customers; the sweep runs every minute until it has caught up.
function forgetOldHeartbeats(days = runtime('heartbeatRetentionDays'), limit = 5000) {
  if (!(days > 0)) return 0;
  let gone = 0; // one kind at a time, so each delete can walk the (event, ts) index
  for (const event of ['heartbeat_ok', 'ls_validate_ok']) {
    gone += q(`DELETE FROM logs WHERE id IN (SELECT id FROM logs WHERE event = ? AND ts < ? ORDER BY ts LIMIT ?)`)
      .run(event, now() - days * 86_400, limit - gone).changes;
  }
  return gone;
}

// ---- keys + seats ----------------------------------------------------------

function getKey(key) {
  return q('SELECT * FROM keys WHERE key = ?').get(key);
}

// A key as this server spells it, from how a customer typed it: capitals don't matter. An exact match
// wins, and a spelling that could mean two keys is not guessed. Anything else comes back unchanged.
function storedKey(product, typed) {
  if (getKey(typed)?.product === product) return typed;
  const rows = q('SELECT key FROM keys WHERE key = ? COLLATE NOCASE AND product = ? LIMIT 2').all(typed, product);
  return rows.length === 1 ? rows[0].key : typed;
}
// Is there a key with this text, whatever its capitals or product?
function keyTaken(key) { return !!q('SELECT 1 FROM keys WHERE key = ? COLLATE NOCASE').get(key); }

function machinesOf(key) {
  return q('SELECT hwid, first_seen, last_seen, ls_name FROM machines WHERE key = ? ORDER BY first_seen').all(key);
}

// Other machines on this key that are running right now.
function runningOthers(key, hwid) {
  return q('SELECT COUNT(*) c FROM machines WHERE key = ? AND hwid <> ? AND last_seen IS NOT NULL AND last_seen >= ?')
    .get(key, hwid, now() - activeWindowSec()).c;
}

function seatsUsed(key) {
  return q('SELECT COUNT(*) c FROM machines WHERE key = ?').get(key).c;
}

// The full license decision for a fresh login: gather the facts, let licensing.js decide,
// then write what it decided. Activates a new machine if a seat is free.
// Returns { ok, reason, plan, expires, kind, features, seats, seats_used, concurrent }.
// replaces = the id of an old Lemon Squeezy activation (src/ls-store.js) whose seat a new machine takes over.
function evaluateKey(product, key, hwid, ip = null, replaces = null) {
  return transaction(() => {
    const t = now();
    let row = getKey(key);
    if (row) dropTimedOut(row, t);
    const known = !!(row && q('SELECT 1 FROM machines WHERE key = ? AND hwid = ?').get(key, hwid));
    const old = 'ls:' + replaces;
    const swap = !!(row && replaces && !known && q('SELECT 1 FROM machines WHERE key = ? AND hwid = ?').get(key, old));
    let used = row ? seatsUsed(key) : 0;
    const d = rules.decideLogin({ row, productId: product.id, known, seatsUsed: used,
                                   running: row ? runningOthers(key, hwid) : 0, at: t, swap });
    if (!d.ok) return d;
    if (swap && blocked(old)) return { ok: false, reason: 'blocked' }; // the seller blocked that activation: no way around it
    const ipFail = trackIp(row, ip, t);
    if (ipFail) return ipFail;
    row = startClock(row, t);
    if (swap) { // only now that nothing can refuse this login any more
      used -= releaseMachine(key, old);
      log('machine_swapped', { key, hwid, detail: old, product: product.id });
    } else if (replaces && d.activate) {
      // Not imported yet: note it, or the next import would give this computer a second seat.
      q('INSERT OR IGNORE INTO ls_gone (key, id, at) VALUES (?,?,?)').run(key, replaces, t);
    }
    if (d.activate) {
      q('INSERT INTO machines (key, hwid, first_seen, last_seen) VALUES (?,?,?,?)').run(key, hwid, t, t);
      used++;
    } else {
      q('UPDATE machines SET last_seen = ? WHERE key = ? AND hwid = ?').run(t, key, hwid);
    }
    q('UPDATE keys SET uses = uses + 1, last_seen = ? WHERE key = ?').run(t, key);
    return rules.grantOf(row, { seats: d.limit, seats_used: used, concurrent: d.conc, meta: metaOf(row) });
  });
}

// Machine and IP timeouts: anything this key hasn't seen for N days stops counting against its
// limits. A machine holding an unexpired offline file is kept, since it may still be running.
function dropTimedOut(row, t) {
  if (row.machine_timeout_days > 0) {
    q('DELETE FROM machines WHERE key = ? AND COALESCE(last_seen, released_at, first_seen) < ? AND COALESCE(offline_until, 0) <= ?')
      .run(row.key, t - row.machine_timeout_days * 86_400, t);
  }
  if (row.ip_timeout_days > 0) q('DELETE FROM key_ips WHERE key = ? AND last_seen < ?').run(row.key, t - row.ip_timeout_days * 86_400);
}

// Records the address a key is used from and enforces max_ips. Returns a failure, or null.
// Loopback (a tunnel we can't see past) is never counted: every visitor would share it.
function trackIp(row, ip, t) {
  if (!ip || UNCOUNTABLE_IPS.has(ip)) return null;
  ip = ipKey(ip);
  const knownIp = !!q('SELECT 1 FROM key_ips WHERE key = ? AND ip = ?').get(row.key, ip);
  const used = q('SELECT COUNT(*) c FROM key_ips WHERE key = ?').get(row.key).c;
  const d = rules.decideIp({ row, knownIp, ipsUsed: used });
  if (!d.ok) return d;
  q(`INSERT INTO key_ips (key, ip, first_seen, last_seen) VALUES (?,?,?,?)
     ON CONFLICT(key, ip) DO UPDATE SET last_seen = excluded.last_seen`).run(row.key, ip, t, t);
  return null;
}

// The form an address is counted and blocked in: IPv4 as is (also when it arrives as
// ::ffff:a.b.c.d), IPv6 by its /64, since one home or phone rotates through many addresses in it.
function ipKey(ip) {
  ip = String(ip || '').toLowerCase().replace(/%.*$/, '');
  const v4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip);
  if (v4) return v4[1];
  if (!net.isIPv6(ip)) return ip;
  const [head, tail = ''] = ip.split('::');
  const h = head ? head.split(':') : [], tl = tail ? tail.split(':') : [];
  const full = [...h, ...Array.from({ length: Math.max(0, 8 - h.length - tl.length) }, () => '0'), ...tl];
  return full.slice(0, 4).map((x) => Number.parseInt(x, 16).toString(16)).join(':') + '::/64';
}

// Keys sold to start on first use: the clock starts at the first successful check.
function startKeyClock(row) { return startClock(row, now()); }
function startClock(row, t) {
  if (row.pending_days == null) return row;
  q('UPDATE keys SET expires = ?, pending_days = NULL WHERE key = ?').run(t + Math.round(row.pending_days * 86_400), row.key);
  return getKey(row.key);
}

// A lightweight re-check for heartbeats. It never activates a new machine and doesn't bump
// the use counter (a heartbeat is not a fresh login).
function heartbeatCheck(product, key, hwid, ip = null) {
  return transaction(() => heartbeatNow(product, key, hwid, ip));
}
function heartbeatNow(product, key, hwid, ip) {
  const t = now();
  let row = getKey(key);
  if (row) dropTimedOut(row, t);
  const machine = row ? q('SELECT last_seen FROM machines WHERE key = ? AND hwid = ?').get(key, hwid) || null : null;
  const d = rules.decideHeartbeat({ row, productId: product.id, machine,
                                    seatsUsed: row ? seatsUsed(key) : 0,
                                    running: row ? runningOthers(key, hwid) : 0, at: t });
  if (!d.ok) return d;
  const ipFail = trackIp(row, ip, t);
  if (ipFail) return ipFail;
  row = startClock(row, t);
  q('UPDATE keys SET last_seen = ? WHERE key = ?').run(t, key);
  q('UPDATE machines SET last_seen = ? WHERE key = ? AND hwid = ?').run(t, key, hwid);
  return rules.grantOf(row, { meta: metaOf(row) });
}

// Remember the latest offline file issued to a machine, so its seat stays taken until it runs out.
// A machine that never connected is added (last_seen NULL = not running). offline.js checks for a free seat first.
function noteOfflineIssue(key, hwid, validUntil) {
  q(`INSERT INTO machines (key, hwid, first_seen, offline_until) VALUES (?,?,?,?)
     ON CONFLICT(key, hwid) DO UPDATE SET offline_until = MAX(COALESCE(offline_until, 0), excluded.offline_until)`).run(key, hwid, now(), validUntil);
}

// The app is closing (or the user moves it to another PC): give the seat back.
function deactivate(product, key, hwid, via = 'app') {
  return transaction(() => deactivateNow(product, key, hwid, via));
}
function deactivateNow(product, key, hwid, via) {
  const row = getKey(key);
  const m = row ? q('SELECT offline_until FROM machines WHERE key = ? AND hwid = ?').get(key, hwid) : null;
  const known = !!m;
  const releasesLast30d = row ? q('SELECT COUNT(*) c FROM releases WHERE key = ? AND ts >= ?').get(key, now() - 30 * 86_400).c : 0;
  // A machine holding an offline file keeps working without the server until the file runs out,
  // so the app can't give its seat back before then. (An admin can still release it.)
  const offlineActive = !!(m && m.offline_until != null && m.offline_until > now());
  const d = rules.decideDeactivate({ row, productId: product.id, known, releasesLast30d, offlineActive });
  if (!d.ok) return d;
  if (d.released === 'running_slot') {
    q('UPDATE machines SET last_seen = NULL, released_at = ? WHERE key = ? AND hwid = ?').run(now(), key, hwid);
  } else {
    releaseMachine(key, hwid);
    q('INSERT INTO releases (key, ts) VALUES (?, ?)').run(key, now());
    log('machine_released', { key, hwid, detail: via, product: product.id });
  }
  return d;
}

// ---- trials ----------------------------------------------------------------
// One free trial per machine per product. Asking again returns the same (possibly expired) key,
// so reinstalling the app doesn't restart the clock.
// Loopback means "came through a tunnel we can't see past" (KEYSTAMP_TRUST_PROXY is off), so
// every visitor shares that address. Capping it would block everyone, so it isn't capped.
const UNCOUNTABLE_IPS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1', '']);

function startTrial(product, hwid, policyName = null, ip = null, maxPerIpPerDay = runtime('trialsPerIpPerDay')) {
  // One transaction, so a failure can never leave a minted trial key with no trials row.
  return transaction(() => {
    const existing = q('SELECT key FROM trials WHERE product = ? AND hwid = ?').get(product.id, hwid);
    if (existing) return { ok: true, key: existing.key, existing: true };
    if (ip && !UNCOUNTABLE_IPS.has(ip)) ip = ipKey(ip); // counted and logged by /64 for IPv6
    // A new machine ID is free to make up, so without this one person could take endless trials.
    if (ip && maxPerIpPerDay > 0 && !UNCOUNTABLE_IPS.has(ip)) {
      const recent = q(`SELECT COUNT(*) AS n FROM logs WHERE event = 'trial_start' AND product = ? AND ip = ? AND ts >= ?`)
        .get(product.id, ip, now() - 86_400).n;
      if (recent >= maxPerIpPerDay) return { ok: false, reason: 'trial_limit' };
    }
    const pol = policyName ? getPolicy(product.id, policyName)
                           : listPolicies(product.id).find((p) => p.kind === 'trial');
    if (!pol || pol.kind !== 'trial') return { ok: false, reason: 'no_trial' };
    const row = mintKey({ product: product.id, policy: pol.name, note: 'self-serve trial' });
    q('INSERT INTO trials (product, hwid, key, created) VALUES (?,?,?,?)').run(product.id, hwid, row.key, now());
    // Logged inside the transaction so the count above always sees every trial handed out.
    log('trial_start', { key: row.key, hwid, ip, product: product.id });
    require('./webhooks').emit('trial.started', { key: row.key, product: product.id });
    return { ok: true, key: row.key, existing: false };
  });
}

// ---- billing helpers (used by the payment webhooks) ------------------------

function findKeyBy(field, value) {
  if (!['order_ref', 'payment_ref', 'subscription_ref'].includes(field) || !value) return [];
  return q(`SELECT * FROM keys WHERE ${field} = ?`).all(String(value));
}

function setBilling(key, { email, orderRef, paymentRef, subscriptionRef } = {}) {
  q(`UPDATE keys SET email = COALESCE(?, email), order_ref = COALESCE(?, order_ref),
              payment_ref = COALESCE(?, payment_ref), subscription_ref = COALESCE(?, subscription_ref) WHERE key = ?`)
    .run(email || null, orderRef || null, paymentRef || null, subscriptionRef || null, key);
}

function setExpires(key, unixSec) {
  return q('UPDATE keys SET expires = ?, pending_days = NULL WHERE key = ?').run(unixSec, key).changes;
}

// Returns true the first time an event id is seen, false for a retry/duplicate.
function firstTimeEvent(source, id, type) {
  return q('INSERT OR IGNORE INTO webhook_events (id, source, type, received) VALUES (?,?,?,?)')
    .run(`${source}:${id}`, source, type || null, now()).changes === 1;
}

function forgetEvent(source, id) {
  q('DELETE FROM webhook_events WHERE id = ?').run(`${source}:${id}`);
}

function rememberPeriodEnd(ref, periodEnd) {
  q('INSERT INTO subscriptions (ref, period_end) VALUES (?, ?) ON CONFLICT(ref) DO UPDATE SET period_end = MAX(period_end, excluded.period_end)')
    .run(ref, periodEnd);
}
function periodEndOf(ref) {
  const r = q('SELECT period_end FROM subscriptions WHERE ref = ?').get(ref);
  return r ? r.period_end : null;
}

// ---- admin operations ------------------------------------------------------

// Mint a key. With `policy`, the policy supplies kind, length, seats, floating limit and
// features (explicit arguments still win). Without one it works like before: maxMachines
// (0 = unlimited), or the old hwidLocked flag (locked = 1 machine, unlocked = unlimited).
function mintKey({ product = null, policy = null, plan = null, days, key = null, hwidLocked = true, maxMachines = null,
                   maxConcurrent = null, features = null, kind = null, offlineDays = null, note = null, email = null,
                   maxIps = null, ipTimeoutDays = null, machineTimeoutDays = null, expiryStart = null, metadata = null } = {}) {
  const p = product ? getProduct(product) : defaultProduct();
  if (!p) throw new Error(product ? 'no such product: ' + product : 'no product yet - create one with: npm run admin -- product create <id>');
  let pol = null;
  if (policy) {
    pol = getPolicy(p.id, policy);
    if (!pol) throw new Error(`no policy "${policy}" on product ${p.id}`);
  }
  const pick = (v, fromPol, def) => (v != null ? v : pol ? fromPol : def);
  const seats = maxMachines != null ? count(maxMachines) : pol ? pol.max_machines : (hwidLocked ? 1 : 0);
  const d = days !== undefined && days !== null ? days : pol ? pol.days : null;
  if (d != null && !Number.isFinite(Number(d))) throw new Error('days must be a number'); // NaN would be stored as NULL = lifetime
  const start = pick(expiryStart, pol && pol.expiry_start, 'created');
  if (!EXPIRY_STARTS.has(start)) throw new Error('expiry start must be one of ' + [...EXPIRY_STARTS].join(', '));
  if (start === 'first_use' && d == null) throw new Error('expiry from first use needs days');
  const firstUse = start === 'first_use';
  const end = d == null ? null : expiryAt(now(), d);
  const expires = firstUse ? null : end;
  const k = key || genKeyString(p.key_prefix);
  q(`INSERT INTO keys (key, product, plan, created, expires, hwid_locked, max_machines, note,
                                policy, kind, features, max_concurrent, offline_days, email,
                                max_ips, ip_timeout_days, machine_timeout_days, metadata, pending_days)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(k, p.id, plan || (pol ? pol.name : 'default'), now(), expires, seats === 0 ? 0 : 1, seats, note,
         pol ? pol.name : null,
         pick(kind, pol && pol.kind, d == null ? 'perpetual' : 'subscription'),
         JSON.stringify(parseFeatures(pick(features, pol && pol.features, []))),
         count(pick(maxConcurrent, pol && pol.max_concurrent, 0)),
         Math.max(0, Number(pick(offlineDays, pol && pol.offline_days, 0)) || 0),
         email,
         count(pick(maxIps, pol && pol.max_ips, 0)), count(pick(ipTimeoutDays, pol && pol.ip_timeout_days, 0)),
         count(pick(machineTimeoutDays, pol && pol.machine_timeout_days, 0)),
         JSON.stringify(parseMetadata(pick(metadata, pol && pol.metadata, {}))),
         firstUse ? Number(d) : null);
  return getKey(k);
}

function setFeatures(key, features) { return q('UPDATE keys SET features = ? WHERE key = ?').run(JSON.stringify(parseFeatures(features)), key).changes; }

// `source` records who banned the key, so billing can lift only the bans billing made:
// 'admin' (the default: CLI, web panel, admin API), 'refund' or 'dispute' (the Stripe webhook).
// Only a 'refund' ban is lifted by a later renewal; a chargeback stays banned until you unban it.
function setBanned(key, banned, source = 'admin') {
  return q('UPDATE keys SET banned = ?, ban_source = ? WHERE key = ?')
    .run(banned ? 1 : 0, banned ? source : null, key).changes;
}

// Is this ban about money? Its source says so, or a refund or chargeback arrived while the key was
// already banned by hand (billing keeps the 'admin' label then). An unban by the owner settles it.
function moneyBan(row) {
  if (!row.banned) return false;
  if (row.ban_source === 'refund' || row.ban_source === 'dispute') return true;
  return !!q(`SELECT 1 FROM logs WHERE key = @key AND event IN ('billing_refund', 'billing_dispute')
    AND id > (SELECT COALESCE(MAX(id), 0) FROM logs WHERE key = @key AND event = 'admin_unban') LIMIT 1`).get({ key: row.key });
}

// Did someone lift a ban on this key here, at any time?
function everUnbanned(key) { return !!q("SELECT 1 FROM logs WHERE key = ? AND event = 'admin_unban' LIMIT 1").get(key); }

// Runs fn inside one database transaction: either every write in it lands, or none do.
// Immediate = take the write lock first. The license server and the web admin share this file, and a
// transaction that reads before it writes fails at once if the other one wrote in between.
function transaction(fn) {
  return open().transaction(fn).immediate();
}

// Frees every seat: the key can be activated on fresh machines again.
function resetHwid(key) {
  return transaction(() => {
    q('DELETE FROM key_ips WHERE key = ?').run(key); // a full reset also frees the key's IP slots
    rememberGone(key);
    return q('DELETE FROM machines WHERE key = ?').run(key).changes;
  });
}
// Notes the Lemon Squeezy activations about to be removed: one, or all of the key's.
function rememberGone(key, hwid = null) {
  q(`INSERT OR IGNORE INTO ls_gone (key, id, at) SELECT key, substr(hwid, 4), ? FROM machines
     WHERE key = ? AND hwid LIKE 'ls:________-____-____-____-____________' AND hwid = COALESCE(?, hwid)`).run(now(), key, hwid);
}

// Frees one seat (a user replaced one of their PCs).
function releaseMachine(key, hwid) {
  return transaction(() => {
    rememberGone(key, hwid);
    return q('DELETE FROM machines WHERE key = ? AND hwid = ?').run(key, hwid).changes;
  });
}

function setMaxMachines(key, n) {
  const seats = count(n);
  return q('UPDATE keys SET max_machines = ?, hwid_locked = ? WHERE key = ?').run(seats, seats === 0 ? 0 : 1, key).changes;
}

// Add days to a key's expiry (from now if lapsed/lifetime-less, else from its current expiry).
function extendExpiry(key, days) {
  const row = getKey(key);
  if (!row) return 0;
  // Clock not started yet: lengthen what it will get at first use instead.
  if (row.pending_days != null) {
    expiryAt(now(), row.pending_days + Number(days));
    return q('UPDATE keys SET pending_days = MAX(1, pending_days + ?) WHERE key = ?').run(days, key).changes;
  }
  const base = (row.expires && row.expires > now()) ? row.expires : now();
  return q('UPDATE keys SET expires = ? WHERE key = ?').run(expiryAt(base, days), key).changes;
}
function makeLifetime(key) { return q('UPDATE keys SET expires = NULL, pending_days = NULL, lifetime = 1 WHERE key = ?').run(key).changes; }
function setMaxIps(key, n) { return q('UPDATE keys SET max_ips = ? WHERE key = ?').run(count(n), key).changes; }
function setMetadata(key, m) { return q('UPDATE keys SET metadata = ? WHERE key = ?').run(JSON.stringify(parseMetadata(m)), key).changes; }
function setPlan(key, plan) { return q('UPDATE keys SET plan = ? WHERE key = ?').run(String(plan), key).changes; }
function setNote(key, note) { return q('UPDATE keys SET note = ? WHERE key = ?').run(note == null ? null : String(note), key).changes; }

// Per-day license_ok counts for the last `days` days, oldest first (for the overview sparkline).
function loginsPerDay(days = 7) {
  const today = Math.floor(now() / 86_400);
  const rows = q(
    "SELECT ts/86400 AS d, COUNT(*) c FROM logs WHERE event='license_ok' AND ts >= ? GROUP BY d"
  ).all((today - days + 1) * 86_400);
  const map = new Map(rows.map((r) => [r.d, r.c]));
  const out = [];
  for (let i = days - 1; i >= 0; i--) out.push(map.get(today - i) || 0);
  return out;
}

// Requests per day for the analytics chart, oldest first: license_ok, license_fail and heartbeat_ok.
function requestsPerDay(days = 30) {
  const today = Math.floor(now() / 86_400);
  const rows = q(`SELECT ts/86400 AS d, event, COUNT(*) c FROM logs
    WHERE event IN ('license_ok', 'license_fail', 'heartbeat_ok') AND ts >= ? GROUP BY d, event`).all((today - days + 1) * 86_400);
  const out = Array.from({ length: days }, (_, i) => ({ day: (today - days + 1 + i) * 86_400, ok: 0, fail: 0, heartbeat: 0 }));
  for (const r of rows) {
    const o = out[r.d - (today - days + 1)];
    if (o) o[{ license_ok: 'ok', license_fail: 'fail', heartbeat_ok: 'heartbeat' }[r.event]] = r.c;
  }
  return out;
}

// Keys with the most failed checks lately. Many IPs or machines on one key is the sharing signal.
function topFailingKeys(days = 30, limit = 10) {
  const since = now() - days * 86_400;
  return q(`SELECT key, COUNT(*) fails, COUNT(DISTINCT ip) ips, COUNT(DISTINCT hwid) machines, MAX(ts) last,
      (SELECT l2.detail FROM logs l2 WHERE l2.key = logs.key AND l2.event IN ('license_fail', 'heartbeat_fail') AND l2.ts >= @since
        GROUP BY l2.detail ORDER BY COUNT(*) DESC LIMIT 1) reason
    FROM logs WHERE event IN ('license_fail', 'heartbeat_fail') AND key IN (SELECT key FROM keys) AND ts >= @since
    GROUP BY key ORDER BY fails DESC, last DESC LIMIT @limit`).all({ since, limit });
}

// Successful checks for the overview heatmap: 168 UTC hour-of-week buckets (Monday 00:00 UTC
// first) over the last `days` days. The panel shifts them into the viewer's time zone.
function checksByHourOfWeek(days = 28) {
  const out = Array.from({ length: 168 }, () => 0);
  const rows = q(`SELECT ((ts/86400 + 3) % 7) * 24 + (ts % 86400) / 3600 AS h, COUNT(*) AS c FROM logs
    WHERE event = 'license_ok' AND ts >= ? GROUP BY h`).all(now() - days * 86_400);
  for (const r of rows) if (r.h >= 0 && r.h < 168) out[r.h] = r.c;
  return out;
}

// Users for the overview chart, one entry per day for the last `days` days, oldest first.
// A user is one machine that has activated a key (a row in machines).
//   total:  users that existed by the end of that day (machines that were released are not counted)
//   active: distinct machines that passed a license check or heartbeat that day
function usersPerDay(days = 30) {
  const today = Math.floor(now() / 86_400);
  const first = today - days + 1;
  const before = q('SELECT COUNT(*) AS n FROM machines WHERE first_seen < ?').get(first * 86_400).n;
  const added = new Map(q('SELECT first_seen/86400 AS d, COUNT(*) AS c FROM machines WHERE first_seen >= ? GROUP BY d')
    .all(first * 86_400).map((r) => [r.d, r.c]));
  const active = new Map(q(`SELECT ts/86400 AS d, COUNT(DISTINCT key || '|' || hwid) AS c FROM logs
    WHERE event IN ('license_ok', 'heartbeat_ok') AND hwid IS NOT NULL AND ts >= ? GROUP BY d`)
    .all(first * 86_400).map((r) => [r.d, r.c]));
  const out = [];
  let total = before;
  for (let d = first; d <= today; d++) {
    const a = added.get(d) || 0;
    total += a;
    out.push({ day: d * 86_400, total, added: a, active: active.get(d) || 0 });
  }
  return out;
}

function deleteKey(key) {
  q('DELETE FROM machines WHERE key = ?').run(key);
  q('DELETE FROM key_ips WHERE key = ?').run(key);
  q('DELETE FROM trials WHERE key = ?').run(key);
  q('DELETE FROM ls_gone WHERE key = ?').run(key);
  return q('DELETE FROM keys WHERE key = ?').run(key).changes;
}

function listKeys(filter = {}) {
  let sql = 'SELECT k.*, (SELECT COUNT(*) FROM machines m WHERE m.key = k.key) AS machines_used FROM keys k';
  const where = [];
  const args = [];
  if (filter.product) { where.push('product = ?'); args.push(filter.product); }
  if (filter.plan) { where.push('plan = ?'); args.push(filter.plan); }
  if (filter.banned != null) { where.push('banned = ?'); args.push(filter.banned ? 1 : 0); }
  if (where.length) sql += ' WHERE ' + where.join(' AND ');
  sql += ' ORDER BY created DESC';
  return q(sql).all(...args);
}

function recentLogs(limit = 50, product = null) {
  if (product) return q('SELECT * FROM logs WHERE product = ? ORDER BY id DESC LIMIT ?').all(product, limit);
  return q('SELECT * FROM logs ORDER BY id DESC LIMIT ?').all(limit);
}

// The web admin's log page: newest first, filtered here so a search covers the whole log.
//   text: part of a key, address, machine, detail or event; in "quotes" the whole of one.
//   before: [ts, id] of the last row already shown. Returns { logs, more }.
const LOG_TYPES = { all: () => true, license: (e) => /^(license|heartbeat|ls_)/.test(e), fail: (e) => /fail|refus/.test(e), admin: (e) => e.startsWith('admin') };
function searchLogs({ type = 'all', checkins = false, text = '', product = '', since = 0, before = null, limit = 100 } = {}) {
  const wanted = Object.hasOwn(LOG_TYPES, type) ? LOG_TYPES[type] : LOG_TYPES.all;
  // Steps through the index from one event name to the next, so it doesn't read every row.
  const names = q(`WITH RECURSIVE n(e) AS (SELECT MIN(event) FROM logs UNION ALL
    SELECT (SELECT MIN(event) FROM logs WHERE event > n.e) FROM n WHERE n.e IS NOT NULL) SELECT e FROM n WHERE e IS NOT NULL`).all().map((r) => r.e);
  // One short index read per event name: a rare failure is found without walking past a million check-ins.
  const read = q(`SELECT id, ts, event, key, hwid, ip, detail, product FROM logs INDEXED BY idx_logs_event_ts
    WHERE event = @event AND ts >= @since AND (ts, id) < (@ts, @id) AND (@product = '' OR product = @product)
      AND (@like = '' OR key LIKE @like ESCAPE '!' OR ip LIKE @like ESCAPE '!' OR hwid LIKE @like ESCAPE '!' OR detail LIKE @like ESCAPE '!' OR event LIKE @like ESCAPE '!')
    ORDER BY ts DESC, id DESC LIMIT @limit`);
  const [ts, id] = before || [Number.MAX_SAFE_INTEGER, 0];
  const exact = /^"([^]+)"$/.exec(text)?.[1], plain = (exact ?? text).replaceAll(/[!%_]/g, '!$&');
  const like = plain && (exact ? plain : `%${plain}%`);
  const found = names.filter((e) => wanted(e) && (checkins || e !== 'heartbeat_ok'))
    .flatMap((event) => read.all({ event, since, ts, id, product, like, limit: limit + 1 }))
    .sort((a, b) => b.ts - a.ts || b.id - a.id);
  return { logs: found.slice(0, limit), more: found.length > limit };
}

function log(event, { key = null, hwid = null, ip = null, detail = null, product = null } = {}) {
  const who = require('./actor').getStore();
  if (who) detail = (detail ? detail + ' ' : '') + `by=${who}`;
  // Anyone can send any text as a key, so only the start of an oversized one is kept.
  q('INSERT INTO logs (ts, event, key, hwid, ip, detail, product) VALUES (?,?,?,?,?,?,?)')
    .run(now(), event, key && String(key).slice(0, 256), hwid, ip, detail, product);
}

// ---- settings you can change from the web panel ------------------------------------------
// Each one starts from its KEYSTAMP_* environment value (src/config.js). A value saved in the
// panel is stored in the settings table and wins, so both servers see it without a restart.
const RUNTIME = {
  trialsPerIpPerDay: { type: 'int', min: 0, max: 1000, def: () => cfg.trialsPerIpPerDay },
  ipRetentionDays: { type: 'int', min: 0, max: 3650, def: () => cfg.ipRetentionDays },
  heartbeatRetentionDays: { type: 'int', min: 0, max: 3650, def: () => cfg.heartbeatRetentionDays },
  deleteExpiredAfterDays: { type: 'int', min: 0, max: 3650, def: () => cfg.deleteExpiredAfterDays },
};
// The Pro add-on adds its own settings here (spec.pro = true: saving one needs a Pro license).
function registerRuntime(name, spec) {
  if (Object.hasOwn(RUNTIME, name)) throw new Error('setting already exists: ' + name);
  if (!['int', 'url'].includes(spec.type) || typeof spec.def !== 'function') throw new Error('bad setting spec: ' + name);
  RUNTIME[name] = spec;
}
function runtimeSpec(name) { return Object.hasOwn(RUNTIME, name) ? RUNTIME[name] : null; }
function runtime(name) {
  const spec = runtimeSpec(name);
  if (!spec) throw new Error('unknown setting: ' + name);
  const v = getSetting('rt:' + name, null);
  if (v == null) return spec.def();
  return spec.type === 'int' ? Number(v) : v;
}
function runtimeAll() {
  return Object.fromEntries(Object.keys(RUNTIME).map((k) => [k, runtime(k)]));
}
// Throws Error with a plain message on a bad value.
function setRuntime(name, value) {
  const spec = runtimeSpec(name);
  if (!spec) throw new Error('unknown setting: ' + name);
  if (spec.type === 'int') {
    // Number() reads '', null, [] and false as 0, which here means "no limit".
    const n = typeof value === 'number' || (typeof value === 'string' && value.trim()) ? Number(value) : Number.NaN;
    if (!Number.isInteger(n) || n < spec.min || n > spec.max) throw new Error(`${name} must be a whole number from ${spec.min} to ${spec.max}`);
    setSetting('rt:' + name, n);
    return n;
  }
  const v = String(value || '').trim();
  if (v) {
    let u; try { u = new URL(v); } catch { throw new Error('That is not a valid web address.'); }
    if (u.protocol !== 'https:') throw new Error('The address must start with https://');
    if (u.username || u.password) throw new Error('Leave the user name and password out of the address.');
  }
  setSetting('rt:' + name, v);
  return v;
}

// ---- blocklist -----------------------------------------------------------------------------
const BLOCK_KINDS = new Set(['hwid', 'ip']);
// The one stored form of a blocked value. An old activation's id is kept in small letters.
function blockValue(kind, value) {
  if (kind === 'ip') return ipKey(value);
  return /^ls:[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value) ? value.toLowerCase() : value;
}
function blockAdd(kind, value, note = null) {
  if (!BLOCK_KINDS.has(kind)) throw new Error('block kind must be hwid or ip');
  value = String(value || '').trim().slice(0, 256);
  if (!value) throw new Error('value required');
  value = blockValue(kind, value);
  // Behind a tunnel every visitor arrives as loopback: blocking it would block every customer.
  if (kind === 'ip' && UNCOUNTABLE_IPS.has(value)) throw new Error('value required: loopback stands for every visitor behind a tunnel and cannot be blocked');
  q('INSERT INTO blocklist (kind, value, note, created) VALUES (?,?,?,?) ON CONFLICT(kind, value) DO UPDATE SET note = excluded.note')
    .run(kind, value, note == null ? null : String(note).slice(0, 200), now());
}
function blockRemove(kind, value) {
  value = String(value);
  return q('DELETE FROM blocklist WHERE kind = ? AND value IN (?, ?)').run(String(kind), value, blockValue(kind, value)).changes;
}
function listBlocks() { return q('SELECT * FROM blocklist ORDER BY created DESC').all(); }
// Is this machine or address blocked? Counts the hit. Returns 'hwid', 'ip' or null.
function blocked(hwid, ip) {
  for (const [kind, value] of [['hwid', hwid], ['ip', ip && !UNCOUNTABLE_IPS.has(ip) && ipKey(ip)]]) {
    if (value && q('UPDATE blocklist SET hits = hits + 1 WHERE kind = ? AND value = ?').run(kind, value).changes) return kind;
  }
  return null;
}

// ---- sales -------------------------------------------------------------------------------------
function recordSale({ kind, amount, currency, product = null, key = null, email = null, ref = null, ts = now() }) {
  if (!Number.isFinite(Number(amount)) || !currency) return;
  q('INSERT INTO sales (ts, kind, amount, currency, product, key, email, ref) VALUES (?,?,?,?,?,?,?,?)')
    .run(ts, kind, Math.round(Number(amount)), String(currency).toLowerCase(), product, key, email, ref);
}
// Stripe reports a charge's refunds as a running total, so a refund row is replaced, not added.
function replaceRefund(ref, sale) {
  transaction(() => {
    q("DELETE FROM sales WHERE kind = 'refund' AND ref = ?").run(ref);
    recordSale({ ...sale, kind: 'refund', ref });
  });
}
// Sales are recorded by the free core (from the Stripe webhook) so that the history is complete
// whenever the Pro add-on is installed; reading them back is the add-on's job.

function renameProduct(id, name) {
  name = String(name || '').trim().slice(0, 80);
  if (!name) throw new Error('name required');
  return q('UPDATE products SET name = ? WHERE id = ?').run(name, id).changes;
}

// A consistent copy of the whole database, safe to take while the servers are running.
// A write by the other process makes SQLite start the copy over, so after one restart the rest is
// copied in a single step: that blocks this process for longer, but it always finishes.
function backupTo(file) {
  let left = Infinity;
  return open().backup(file, { progress({ remainingPages }) {
    const restarted = remainingPages >= left;
    left = restarted ? 0 : remainingPages; // 0: once restarted, stay with the single step
    return restarted ? 2 ** 31 - 1 : 5000;
  } });
}

function getSetting(k, def = null) {
  const r = q('SELECT v FROM settings WHERE k = ?').get(k);
  return r ? r.v : def;
}

function setSetting(k, v) {
  q('INSERT INTO settings (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v')
    .run(k, String(v));
}

// Lockdown: when on, the server refuses every license + heartbeat, so nobody can sign in and every
// running client is torn down at its next beat. Global switch, or per product via products.locked.
function isLockedDown(product = null) {
  if (getSetting('lockdown', '0') === '1') return true;
  return !!(product && product.locked);
}

// ---- reporting (for the web admin: who's logging in) ----------------------

// Keys seen (login or heartbeat) within the last `sec` seconds, with their last-seen time.
// By default 5 minutes, or longer when clients check in less often than that.
function onlineWindowSec() { return Math.max(300, cfg.hbIntervalSec + 120); }
function onlineKeys(sec = onlineWindowSec()) {
  return q(
    `SELECT key, MAX(ts) last, COUNT(*) beats FROM logs
     WHERE event IN ('heartbeat_ok','license_ok') AND ts >= ? AND key IS NOT NULL
     GROUP BY key ORDER BY last DESC`
  ).all(now() - sec);
}

// Everything the admin wants to know about one key's usage.
function keyStats(key) {
  const row = getKey(key);
  if (!row) return null;
  const machines = machinesOf(key);
  const one = (sql) => q(sql).get(key).c;
  const okCount = one("SELECT COUNT(*) c FROM logs WHERE key=? AND event='license_ok'");
  const failCount = one("SELECT COUNT(*) c FROM logs WHERE key=? AND event='license_fail'");
  const hbCount = one("SELECT COUNT(*) c FROM logs WHERE key=? AND event='heartbeat_ok'");
  const hwids = q("SELECT DISTINCT hwid FROM logs WHERE key=? AND hwid IS NOT NULL AND hwid<>''").all(key).map((r) => r.hwid);
  const ips = q("SELECT DISTINCT ip FROM logs WHERE key=? AND ip IS NOT NULL AND ip<>''").all(key).map((r) => r.ip);
  const first = q('SELECT MIN(ts) t FROM logs WHERE key=?').get(key).t;
  // +event: without it SQLite walks every key's heartbeats, newest first, until it meets this key.
  const lastHb = q("SELECT MAX(ts) t FROM logs WHERE key=? AND +event='heartbeat_ok'").get(key).t;
  const events = q('SELECT ts,event,hwid,ip,detail FROM logs WHERE key=? ORDER BY id DESC LIMIT 80').all(key);
  return { key: row.key, product: row.product, plan: row.plan, banned: !!row.banned, hwid_locked: !!row.hwid_locked,
           bound_hwid: machines[0]?.hwid || null, max_machines: seatLimit(row), machines,
           kind: keyKind(row), policy: row.policy, features: parseFeatures(row.features),
           max_concurrent: row.max_concurrent || 0, offline_days: row.offline_days || 0, email: row.email,
           max_ips: row.max_ips, ip_timeout_days: row.ip_timeout_days, machine_timeout_days: row.machine_timeout_days,
           pending_days: row.pending_days, metadata: metaOf(row),
           expires: row.expires, created: row.created, last_seen: row.last_seen,
           uses: row.uses, note: row.note,
           okCount, failCount, hbCount, distinctHwids: hwids, distinctIps: ips,
           firstSeen: first, lastHeartbeat: lastHb, events };
}

// ---- web admin read-outs -------------------------------------------------------------
function countEvents(event, sinceTs) {
  return q('SELECT COUNT(*) c FROM logs WHERE event = ? AND ts >= ?').get(event, sinceTs).c;
}
function totalEvents() { return q('SELECT COUNT(*) c FROM logs').get().c; }
function topFailReasons(sinceTs, limit = 8) {
  return q("SELECT detail reason, COUNT(*) c FROM logs WHERE event='license_fail' AND ts>=? GROUP BY detail ORDER BY c DESC LIMIT ?").all(sinceTs, limit);
}
function eventsSince(id, limit = 60) {
  return q('SELECT id,ts,event,key,ip,detail FROM logs WHERE id > ? ORDER BY id DESC LIMIT ?').all(id, limit);
}

// Crockford base32, grouped: PREFIX-XXXXX-XXXXX-XXXXX-XXXXX
function genKeyString(prefix = 'KEY') {
  const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  const bytes = crypto.randomBytes(20);
  let out = '';
  for (let i = 0; i < 20; i++) {
    out += alphabet[bytes[i] & 31];
    if (i % 5 === 4 && i !== 19) out += '-';
  }
  return prefix + '-' + out;
}

module.exports = {
  q,
  noteOfflineIssue,
  now, open, close,
  getProduct, listProducts, defaultProduct, setDefaultProduct, createProduct, productEpoch, bumpEpoch, setProductLocked,
  createSession, consumeSession, sweepSessions, forgetOldIps, forgetOldHeartbeats,
  getKey, storedKey, keyTaken, seatLimit, machinesOf, setMaxIps, setMetadata, metaOf, parseMetadata, purgeExpiredKeys,
  blockAdd, blockRemove, listBlocks, blocked, ipKey, startKeyClock, dropTimedOut, trackIp, evaluateKey, heartbeatCheck, deactivate, activeWindowSec,
  count, expiryAt, MAX_EXPIRY, createPolicy, getPolicy, listPolicies, deletePolicy, keyKind, keyStatus, parseFeatures, setFeatures,
  usersPerDay, startTrial, findKeyBy, setBilling, setExpires, firstTimeEvent, forgetEvent, rememberPeriodEnd, periodEndOf,
  mintKey, setBanned, moneyBan, everUnbanned, transaction, resetHwid, releaseMachine, setMaxMachines, deleteKey, listKeys, recentLogs, searchLogs, log,
  extendExpiry, makeLifetime, setPlan, setNote, loginsPerDay, requestsPerDay, topFailingKeys, checksByHourOfWeek,
  getSetting, setSetting, runtime, runtimeAll, setRuntime, registerRuntime, runtimeSpec, recordSale, replaceRefund,
  renameProduct, backupTo, isLockedDown, onlineKeys, onlineWindowSec, keyStats,
  countEvents, totalEvents, topFailReasons, eventsSince,
};
