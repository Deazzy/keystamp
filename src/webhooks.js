'use strict';
// Outgoing webhooks: tell your own systems when something happens (a key is minted, a trial
// starts, ...). emit() only writes a pending delivery row, so it is safe inside a transaction
// and never touches the network. deliverDue() sends what is due, with retries; the license
// server and the web admin both call it, and claim() makes sure a row is sent only once.
const crypto = require('node:crypto');
const dns = require('node:dns');
const https = require('node:https');
const net = require('node:net');
const db = require('./db');

const EVENTS = ['key.created', 'key.updated', 'key.deleted', 'trial.started', 'product.created', 'release.published'];
const BACKOFF = [60, 300, 1800, 7200, 43_200]; // seconds to wait after attempt 1..5; attempt 6 is the last
const KEEP_DAYS = 30;
const TIMEOUT_MS = 10_000; // idle limit; a send is also cut off after DEADLINE_MS in total
const DEADLINE_MS = 30_000;
const LEASE_SEC = 300;     // well past DEADLINE_MS, so a slow send is never picked up twice
const WORKERS = 10;        // sends at once per process

const sql = (s) => db.open().prepare(s);
const now = () => Math.floor(Date.now() / 1000);

// ---- SSRF guard -------------------------------------------------------------------------
// A webhook URL is typed by an admin, but it still must not reach this machine's own services,
// the LAN or a cloud metadata endpoint. Checked on the address actually connected to, so a DNS
// name that later resolves to a private address (rebinding) is refused too.
const PRIVATE = new net.BlockList();
for (const [a, n] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4]]) PRIVATE.addSubnet(a, n, 'ipv4');
// ::/96 also covers the old IPv4-compatible form (::127.0.0.1); 2002::/16 (6to4), 2001::/32 (Teredo)
// and 64:ff9b:1::/48 (local NAT64) can embed any IPv4.
for (const [a, n] of [['::', 96], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['2001::', 32], ['2002::', 16]]) PRIVATE.addSubnet(a, n, 'ipv6');

const allowPrivate = () => process.env.KEYSTAMP_WEBHOOKS_ALLOW_PRIVATE === '1';

// IPv4-mapped forms (::ffff:127.0.0.1 and ::ffff:7f00:1) are reduced to the IPv4 address first.
function isPrivateIp(ip) {
  ip = String(ip).replaceAll(/^\[|\]$/g, '').toLowerCase();
  const m = /^(?:0:0:0:0:0:|::)ffff:(.+)$/.exec(ip);
  if (m) {
    if (net.isIPv4(m[1])) ip = m[1];
    else { const h = m[1].split(':').map((x) => Number.parseInt(x, 16)); ip = `${h[0] >> 8}.${h[0] & 255}.${h[1] >> 8}.${h[1] & 255}`; }
  }
  const v = net.isIP(ip);
  return v === 0 || PRIVATE.check(ip, v === 4 ? 'ipv4' : 'ipv6');
}

// Throws on a URL we will not send to. Names are checked again at connect time (lookup below).
function checkUrl(raw) {
  let u;
  try { u = new URL(String(raw)); } catch { throw new Error('webhook url is not a valid URL'); }
  if (u.protocol !== 'https:') throw new Error('webhook url must start with https://');
  if (u.username || u.password) throw new Error('webhook url must not contain a username or password');
  const host = u.hostname.replaceAll(/^\[|\]$/g, '');
  if (!allowPrivate() && net.isIP(host) && isPrivateIp(host)) throw new Error('webhook url points at a private address');
  return u;
}

function guardedLookup(host, opts, cb) {
  dns.lookup(host, { ...opts, all: true }, (err, addrs) => {
    if (err) return cb(err);
    if (!allowPrivate() && addrs.some((a) => isPrivateIp(a.address))) return cb(new Error('webhook host resolves to a private address'));
    return opts.all ? cb(null, addrs) : cb(null, addrs[0].address, addrs[0].family);
  });
}

// ---- signing + sending ------------------------------------------------------------------
const sign = (secret, t, body) => crypto.createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');

// Resolves { code } or { error }; never rejects.
function httpsSend(url, secret, event, body) {
  return new Promise((resolve) => {
    let u;
    try { u = checkUrl(url); } catch (e) { return resolve({ error: e.message }); }
    const t = now();
    const req = https.request(u, {
      method: 'POST', lookup: guardedLookup, timeout: TIMEOUT_MS,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), 'user-agent': 'Keystamp-Webhooks',
        'keystamp-event': event, 'keystamp-signature': `t=${t},v1=${sign(secret, t, body)}` },
    }, (res) => { res.resume(); resolve({ code: res.statusCode }); });
    req.on('timeout', () => req.destroy(new Error('timed out')));
    const cut = setTimeout(() => req.destroy(new Error('took too long')), DEADLINE_MS);
    req.on('close', () => clearTimeout(cut));
    req.on('error', (e) => resolve({ error: e.message }));
    req.end(body);
  });
}
let sender = httpsSend;
const setSender = (fn) => { sender = fn || httpsSend; }; // tests only

// ---- queue ------------------------------------------------------------------------------
const wanted = (w, event) => w.events === '*' || JSON.parse(w.events).includes(event);

function queue(w, payload, t) {
  return sql(`INSERT INTO webhook_deliveries (webhook, event, payload, attempts, next_at, status, created) VALUES (?,?,?,0,?,'pending',?)`)
    .run(w.id, payload.type, JSON.stringify(payload), t, t).lastInsertRowid;
}

// The CLI only queues: a slow endpoint must not hold up a command, and the server and panel timers send.
let autoSend = true;
const queueOnly = () => { autoSend = false; };

// Records the event for every enabled webhook that subscribed to it. Database only.
function emit(event, data = {}) {
  const t = now();
  const hooks = sql('SELECT * FROM webhooks WHERE enabled = 1').all().filter((w) => wanted(w, event));
  if (!hooks.length) return;
  const payload = { id: 'evt_' + crypto.randomBytes(12).toString('hex'), type: event, created: t, data };
  for (const w of hooks) queue(w, payload, t);
  if (autoSend) setImmediate(() => deliverDue().catch(() => {})); // after the caller's transaction has committed
}

// Takes a delivery for this process only: next_at moves out as a lease, so a second process
// (or the next sweep) skips it while it is being sent. changes === 1 means it is ours.
function claim(id, t) {
  return sql(`UPDATE webhook_deliveries SET next_at = ?, attempts = attempts + 1 WHERE id = ? AND status = 'pending' AND next_at <= ?`)
    .run(t + LEASE_SEC, id, t).changes === 1;
}

function settle(row, res) {
  const t = now(), attempts = row.attempts + 1; // row was read before claim() counted this try
  const ok = res.code >= 200 && res.code < 300;
  const next = BACKOFF[attempts - 1];
  const status = ok ? 'ok' : next == null ? 'failed' : 'pending';
  sql('UPDATE webhook_deliveries SET status = ?, last_code = ?, last_error = ?, next_at = ?, done_at = ? WHERE id = ?')
    .run(status, res.code ?? null, ok ? null : String(res.error || `HTTP ${res.code}`).slice(0, 200), next == null ? t : t + next, status === 'pending' ? null : t, row.id);
}

const DUE = `SELECT d.*, w.url, w.secret FROM webhook_deliveries d JOIN webhooks w ON w.id = d.webhook
             WHERE d.status = 'pending' AND d.next_at <= ? AND w.enabled = 1`;

async function send(row) {
  let res;
  try { res = await sender(row.url, row.secret, row.event, row.payload); } catch (e) { res = { error: e.message }; }
  settle(row, res);
}

const sending = new Map(); // webhook id -> sends in progress
// Claims the next due delivery, or null. The webhook with the fewest sends in progress goes first,
// so one dead endpoint with a long queue can't keep the others waiting.
function take() {
  const busy = (w) => sending.get(w.id) || 0;
  for (const w of sql('SELECT id FROM webhooks WHERE enabled = 1').all().sort((a, b) => busy(a) - busy(b))) {
    for (let row, t; (row = sql(`${DUE} AND d.webhook = ? ORDER BY d.next_at, d.id LIMIT 1`).get(t = now(), w.id));) if (claim(row.id, t)) return row;
  }
  return null;
}

async function work(row) {
  for (; row; row = take()) {
    sending.set(row.webhook, (sending.get(row.webhook) || 0) + 1);
    try { await send(row); } finally {
      const left = sending.get(row.webhook) - 1;
      if (left) sending.set(row.webhook, left); else sending.delete(row.webhook);
    }
  }
}

// Sends everything that is due, at most WORKERS at a time. A call during a run joins that run.
const workers = new Set();
async function deliverDue() {
  for (let row; workers.size < WORKERS && (row = take());) {
    // A database error stops one worker; its delivery comes back when the lease ends.
    const w = work(row).catch(() => {}).finally(() => workers.delete(w));
    workers.add(w);
  }
  await Promise.all(workers);
}

// Sends one delivery now and waits for the answer (`webhook test` on the command line).
async function deliverOne(id) {
  const t = now(), row = sql(`${DUE} AND d.id = ?`).get(t, id);
  if (row && claim(row.id, t)) await send(row);
}

function prune() {
  sql('DELETE FROM webhook_deliveries WHERE created < ?').run(now() - KEEP_DAYS * 86_400);
}

// ---- managing webhooks (CLI, panel) -----------------------------------------------------
function parseEvents(events) {
  if (events == null || events === '' || events === '*') return '*';
  const list = (Array.isArray(events) ? events : String(events).split(',')).map((e) => String(e).trim()).filter(Boolean);
  const bad = list.find((e) => !EVENTS.includes(e));
  if (bad) throw new Error(`unknown webhook event: ${bad} (known: ${EVENTS.join(', ')})`);
  return list.length ? JSON.stringify([...new Set(list)]) : '*';
}

// The secret is returned here and by reveal() only; list() never carries it.
function add(url, events, via = 'unknown') {
  url = checkUrl(url).href;
  const w = { id: 'wh_' + crypto.randomBytes(6).toString('hex'), url, secret: 'whsec_' + crypto.randomBytes(32).toString('hex'), events: parseEvents(events) };
  sql('INSERT INTO webhooks (id, url, secret, events, enabled, created) VALUES (?,?,?,?,1,?)').run(w.id, w.url, w.secret, w.events, now());
  db.log('admin_webhook_add', { detail: `via=${via} ${w.id}` });
  return w;
}

const view = (w) => ({ id: w.id, url: w.url, events: w.events === '*' ? '*' : JSON.parse(w.events), enabled: !!w.enabled, created: w.created });
const list = () => sql('SELECT * FROM webhooks ORDER BY created, id').all().map(view);
const need = (id) => sql('SELECT * FROM webhooks WHERE id = ?').get(String(id)) || (() => { throw new Error('no such webhook'); })();
const reveal = (id) => need(id).secret;

function remove(id, via = 'unknown') {
  need(id);
  db.transaction(() => {
    sql('DELETE FROM webhook_deliveries WHERE webhook = ?').run(String(id));
    sql('DELETE FROM webhooks WHERE id = ?').run(String(id));
    db.log('admin_webhook_remove', { detail: `via=${via} ${id}` });
  });
}

function setEnabled(id, on, via = 'unknown') {
  need(id);
  sql('UPDATE webhooks SET enabled = ? WHERE id = ?').run(on ? 1 : 0, String(id));
  db.log('admin_webhook_toggle', { detail: `via=${via} ${id} enabled=${on ? 1 : 0}` });
}

// Queues a webhook.test delivery for this one webhook, whatever it subscribed to. Returns the delivery id.
function test(id) {
  const w = need(id), t = now();
  if (!w.enabled) throw new Error('this webhook is off - turn it on to test it');
  const delivery = queue(w, { id: 'evt_' + crypto.randomBytes(12).toString('hex'), type: 'webhook.test', created: t, data: { message: 'Test event from Keystamp' } }, t);
  if (autoSend) setImmediate(() => deliverDue().catch(() => {}));
  return delivery;
}

function deliveries(id = null, limit = 50) {
  const rows = id ? sql('SELECT * FROM webhook_deliveries WHERE webhook = ? ORDER BY id DESC LIMIT ?').all(String(id), limit)
                  : sql('SELECT * FROM webhook_deliveries ORDER BY id DESC LIMIT ?').all(limit);
  return rows.map(({ payload, ...r }) => r);
}

module.exports = { EVENTS, emit, queueOnly, deliverDue, deliverOne, prune, add, list, remove, setEnabled, reveal, test, deliveries, checkUrl, isPrivateIp, sign, httpsSend, setSender, claim, BACKOFF };
