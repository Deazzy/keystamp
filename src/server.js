'use strict';
const crypto = require('node:crypto');
const http = require('node:http');
const cfg = require('./config');
const { clientIp: clientIpOf } = require('./client-ip');
const db = require('./db');
const kc = require('./crypto');
const adminToken = require('./admin-token');
const team = require('./team');
const offline = require('./offline');
const ops = require('./admin-ops');
const pro = require('./pro');
const addon = require('./addon');
const releases = require('./releases');
const webhooks = require('./webhooks');
const lsApi = require('./ls-api');
const { isActivation, instanceId } = require('./ls-store');

// Routes
//   GET  /healthz                              liveness
//   POST /v1/products/<id>/init                start a login: returns a one-time challenge
//   POST /v1/products/<id>/license             check a key (+ activate this machine)
//   POST /v1/products/<id>/heartbeat           periodic re-check while the app runs
//   POST /v1/products/<id>/deactivate          give a seat back (app closing / moving PC)
//   POST /v1/products/<id>/trial               start (or resume) this machine's free trial -> a key
//   POST /v1/products/<id>/offline             activate + get a signed offline license file
//   POST /v1/products/<id>/download            the product's latest (or named) release file, for activated keys
//   GET  /v1/products/<id>/public-key          the product's public key (for setup only; ship it pinned)
//   Pro add-on only (src/addon.js), 402 without a Pro license:
//   GET  /portal, POST /v1/portal/lookup|release   customer self-service page (KEYSTAMP_PORTAL=0 to turn off)
//   GET  /portal/checkout?session_id=...       "here is your key" page after a Stripe checkout
//   POST /v1/webhooks/stripe                   Stripe payments -> keys (needs KEYSTAMP_STRIPE_WEBHOOK_SECRET)
//   POST /v1/webhooks/polar                    Polar orders -> keys (needs KEYSTAMP_POLAR_WEBHOOK_SECRET)
//   POST /api/init | /api/license | /api/heartbeat
//                                              the original routes; they serve the default product
//                                              byte-for-byte as before, so already-shipped clients work
//   POST /ls/<id>/v1/licenses/activate | /validate | /deactivate
//                                              Lemon Squeezy-style, UNSIGNED (src/ls-api.js); off unless switched on per product
//   /v1/admin/...                              key management for a developer's backend (off by default)

// ---- helpers ---------------------------------------------------------------

function clientIp(req) { return clientIpOf(req, cfg.trustProxy); }

// Bad input. The router answers it with 400 "bad request".
class BadRequest extends Error {}

function readBody(req, limit = 8192) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new BadRequest('body too large'));
        if (size > limit + 65_536) req.destroy(); // cutting off sooner would lose the error reply
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function readJson(req, limit) {
  const s = await readBody(req, limit);
  if (!s) return {};
  const v = JSON.parse(s);
  return v && typeof v === 'object' ? v : {};
}

// Reads a client request's JSON body and cleans the fields every client endpoint uses.
// `key` is the key as stored here. `typed` is what the client sent, for replies it compares with that.
async function readClientBody({ req, product }) {
  let body;
  try {
    body = await readJson(req);
    for (const v of Object.values(body)) String(v); // throws on a value that can't be text, like {"toString":1}
  } catch { throw new BadRequest('bad request'); }
  const typed = String(body.key || '').trim();
  return {
    body,
    typed,
    key: db.storedKey(product.id, typed),
    hwid: String(body.hwid || '').trim().slice(0, 256),
    nonce: String(body.nonce || '').slice(0, 128),
  };
}

// Short fingerprint of a license key for signed heartbeat replies (the SDKs compute the same).
const keyId = (key) => crypto.createHash('sha256').update(String(key), 'utf8').digest('hex').slice(0, 32);

// Every response the client trusts is { data: <json string>, sig: <base64> },
// signed with THIS product's private key over the exact bytes of `data`.
function signedResponse(res, product, obj) {
  const data = JSON.stringify(obj);
  const sig = kc.sign(product, data).toString('base64');
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ data, sig }));
}

function json(res, code, obj) {
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify(obj));
}
function plainError(res, code, msg) { json(res, code, { error: msg }); }

// ---- rate limiting (per IP, in-memory) -------------------------------------

// Each address keeps at most rateMax timestamps (oldest first). A refused request is not recorded,
// so a client hammering the server can't grow the list that every later request has to scan.
const hits = new Map(); // ip -> [timestamps]
function rateLimited(ip) {
  ip = db.ipKey(ip); // IPv6 by /64: one visitor owns every address in it
  const t = Date.now();
  const win = cfg.rateWindowSec * 1000;
  let arr = hits.get(ip);
  if (!arr) { arr = []; hits.set(ip, arr); }
  while (arr.length && t - arr[0] >= win) arr.shift();
  if (arr.length >= cfg.rateMax) return true;
  arr.push(t);
  return false;
}
addon.loadServer({ http: { json, plainError, readBody, readJson, rateLimited } });
let sweeps = 0;
setInterval(() => {
  const t = Date.now(), win = cfg.rateWindowSec * 1000;
  for (const [ip, arr] of hits) {
    const keep = arr.filter((x) => t - x < win);
    if (keep.length) hits.set(ip, keep); else hits.delete(ip);
  }
  for (const [ip, arr] of adminFails) if (!arr.some((x) => t - x < 60_000)) adminFails.delete(ip);
  webhooks.deliverDue().catch(() => {});
  // An exception in a timer ends the process. A busy or full database gets another try in a minute.
  for (const job of [db.sweepSessions, webhooks.prune]) {
    try { job(); } catch (e) { console.error('[cleanup]', e && e.message); }
  }
  addon.emit('sweep', { n: ++sweeps });
}, 60 * 1000).unref();

// ---- client endpoints ------------------------------------------------------
// Every handler gets one `ctx` = { req, res, ip, product, legacy } and builds the full /v1 reply.
// The old /api/* routes (legacy = true) go through reply(), which removes the fields that the
// original client never had, so its replies keep their exact original shape. This is the only
// place that knows the two shapes differ.
const LEGACY_DROPS = ['product', 'kind', 'features', 'seats', 'seats_used', 'concurrent', 'hb_interval', 'meta', 'update'];
function reply(ctx, obj) {
  if (ctx.legacy) for (const f of LEGACY_DROPS) delete obj[f];
  signedResponse(ctx.res, ctx.product, obj);
}

async function handleInit(ctx) {
  const { req, product } = ctx;
  // The client sends a fresh random nonce; we bind it into the signed reply so a replayed
  // (captured) response - which carries a stale nonce - is rejected by the client.
  let nonce;
  try { nonce = String((await readJson(req)).nonce || '').slice(0, 128); }
  catch (e) { if (e instanceof BadRequest) throw e; nonce = ''; }
  const { id, challenge } = db.createSession(product, nonce);
  reply(ctx, {
    v: cfg.proto,
    t: 'init',
    product: product.id,
    success: true,
    sessionid: id,
    challenge,
    nonce,
    ts: db.now(),
  });
}

async function handleLicense(ctx) {
  const { ip, product } = ctx;
  const { body, key, hwid } = await readClientBody(ctx);
  const sessionid = String(body.sessionid || '');
  const challenge = String(body.challenge || '');

  const fail = (reason) => {
    db.log('license_fail', { key, hwid, ip, detail: reason, product: product.id });
    reply(ctx, { v: cfg.proto, t: 'license', product: product.id, status: 'fail', reason, challenge, ts: db.now() });
  };

  if (db.isLockedDown(product)) return fail('locked'); // kill switch: no one signs in
  if (!key || !hwid || isActivation(hwid) || !sessionid || !challenge) return fail('bad_request');
  if (db.blocked(hwid, ip)) return fail('blocked');
  // The challenge must match the session we just issued, and is single-use. We also recover
  // the client nonce stored at init, to echo it (signed) so a replayed reply is caught.
  const sess = db.consumeSession(product, sessionid, challenge);
  if (!sess) return fail('bad_session');

  // An app that moved here from Lemon Squeezy names its old activation, and this machine takes over its seat.
  const r = db.evaluateKey(product, key, hwid, ip, ctx.legacy ? null : instanceId(body.replaces));
  if (!r.ok) return fail(r.reason);

  db.log('license_ok', { key, hwid, ip, detail: r.plan, product: product.id });
  reply(ctx, {
    v: cfg.proto,
    t: 'license',
    product: product.id,
    status: 'ok',
    challenge,
    nonce: sess.nonce,
    hwid,
    plan: r.plan,
    expires: r.expires == null ? 0 : r.expires, // 0 = lifetime
    secret: kc.loadSecret(product).toString('base64'), // the server-gated secret K
    epoch: db.productEpoch(product),
    kind: r.kind, features: r.features, meta: r.meta, seats: r.seats, seats_used: r.seats_used, concurrent: r.concurrent, hb_interval: cfg.hbIntervalSec,
    ...releases.updateField(product.id, db.getKey(key), body),
    ts: db.now(),
  });
}

// Periodic liveness: the running client re-validates every few minutes. A banned/expired key
// stops getting 'ok' here, so the client tears down mid-session. Replay-safe via the client
// nonce echoed in the signed reply.
async function handleHeartbeat(ctx) {
  const { ip, product } = ctx;
  const { body, key, typed, hwid, nonce } = await readClientBody(ctx);

  const fail = (reason) => {
    db.log('heartbeat_fail', { key, hwid, ip, detail: reason, product: product.id });
    reply(ctx, { v: cfg.proto, t: 'heartbeat', product: product.id, status: 'fail', reason, nonce, ts: db.now() });
  };

  if (db.isLockedDown(product)) return fail('locked'); // kill switch also kicks everyone running
  if (!key || !hwid || isActivation(hwid) || !nonce) return fail('bad_request');
  if (db.blocked(hwid, ip)) return fail('blocked');
  const r = db.heartbeatCheck(product, key, hwid, ip);
  if (!r.ok) return fail(r.reason);

  // Optional integrity proof = base64( SHA256( K || expected .text hash || nonce ) ). This is client
  // self-reporting (K is released to licensed clients), so it stops casual patching only. Only
  // enforced once a hash was recorded with `admin measure` (Windows PE clients).
  const expected = kc.loadTextHash(product);
  if (expected) {
    const want = kc.sha256(kc.loadSecret(product), Buffer.from(expected, 'hex'), Buffer.from(nonce, 'utf8')).toString('base64');
    const got = Buffer.from(String(body.proof || ''));
    const exp = Buffer.from(want);
    if (got.length !== exp.length || !crypto.timingSafeEqual(got, exp)) return fail('tampered');
  }

  db.log('heartbeat_ok', { key, hwid, ip, detail: r.plan, product: product.id });
  // Name the machine and license this approval is for, so a client can tell that nobody swapped
  // them in transit. /v1 only: the legacy reply keeps its original shape.
  const bound = {};
  if (!ctx.legacy) { bound.hwid = hwid; bound.kid = keyId(typed); }
  reply(ctx, {
    v: cfg.proto,
    t: 'heartbeat',
    product: product.id,
    status: 'ok',
    nonce,
    ...bound,
    plan: r.plan,
    expires: r.expires == null ? 0 : r.expires,
    secret: kc.loadSecret(product).toString('base64'),
    epoch: db.productEpoch(product),
    kind: r.kind, features: r.features, meta: r.meta,
    ...releases.updateField(product.id, db.getKey(key), body),
    ts: db.now(),
  });
}

// The app is closing or moving to another PC: give the seat back. Signed, nonce-echoed reply.
async function handleDeactivate(ctx) {
  const { ip, product } = ctx;
  const { key, hwid, nonce } = await readClientBody(ctx);
  const r = key && hwid && !isActivation(hwid) ? db.deactivate(product, key, hwid, 'app') : { ok: false, reason: 'bad_request' };
  db.log(r.ok ? 'deactivate_ok' : 'deactivate_fail', { key, hwid, ip, detail: r.ok ? r.released : r.reason, product: product.id });
  reply(ctx, { v: cfg.proto, t: 'deactivate', product: product.id, status: r.ok ? 'ok' : 'fail',
    reason: r.reason, nonce, ts: db.now() });
}

// Self-serve trial: one per machine. Returns a normal key that the app then activates as usual.
// Like every other /v1 reply it is signed and echoes the client's nonce, so a forged or replayed
// reply can't hand the app a key the server never issued.
async function handleTrial(ctx) {
  const { ip, product } = ctx;
  const { body, hwid, nonce } = await readClientBody(ctx);
  const base = { v: cfg.proto, t: 'trial', product: product.id, hwid, nonce };
  const fail = (reason) => reply(ctx, { ...base, status: 'fail', reason, ts: db.now() });
  if (db.isLockedDown(product)) return fail('locked');
  if (!hwid || isActivation(hwid)) return fail('bad_request');
  if (db.blocked(hwid, ip)) return fail('blocked');
  const r = db.startTrial(product, hwid, body.policy ? String(body.policy) : null, ip);
  if (!r.ok) return fail(r.reason);
  const row = db.getKey(r.key);
  reply(ctx, { ...base, status: 'ok', key: r.key, expires: row.expires || 0, existing: r.existing, ts: db.now() });
}

// Activate this machine, then hand back a signed license file it can use without the network.
// A refusal is signed too, with its own type ('offline_refused') so it can never pass as a file.
async function handleOffline(ctx) {
  const { res, ip, product } = ctx;
  const { key, hwid, nonce } = await readClientBody(ctx);
  const fail = (reason) => reply(ctx, { v: cfg.proto, t: 'offline_refused', product: product.id, status: 'fail',
                                         reason, hwid, nonce, ts: db.now() });
  if (db.isLockedDown(product)) return fail('locked');
  if (!key || !hwid || isActivation(hwid)) return fail('bad_request');
  if (db.blocked(hwid, ip)) return fail('blocked');
  const row = db.getKey(key);
  if (row && row.product === product.id && !(row.offline_days > 0)) return fail('offline_not_allowed');
  // Floating seats are freed when an app logs out, but an offline file keeps working until it
  // expires. Handing files to a floating key would let it run on more machines than it paid for.
  if (row && row.product === product.id && row.max_concurrent > 0) return fail('offline_not_allowed');
  const r = db.evaluateKey(product, key, hwid, ip);
  if (!r.ok) return fail(r.reason);
  const { file, validUntil } = offline.issue(product, db.getKey(key), hwid, row.offline_days);
  db.log('offline_issue', { key, hwid, ip, detail: `until ${validUntil}`, product: product.id });
  res.writeHead(200, { 'content-type': 'application/json', 'content-disposition': `attachment; filename="${product.id}.lic"` });
  res.end(file);
}

// The client endpoints by name, for both URL styles.
const CLIENT_ACTIONS = {
  init: handleInit, license: handleLicense, heartbeat: handleHeartbeat,
  deactivate: handleDeactivate, trial: handleTrial, offline: handleOffline,
  download: async (ctx) => releases.download(ctx, await readClientBody(ctx)),
};

// ---- admin API (for a developer's own shop/backend) -------------------------
// Off unless KEYSTAMP_ADMIN_API=1. Every call needs:  Authorization: Bearer <admin token>
//   GET    /v1/admin/products
//   GET    /v1/admin/products/<id>/keys
//   GET    /v1/admin/products/<id>/policies
//   POST   /v1/admin/products/<id>/policies      { name, kind, days, max_machines, max_concurrent, features, offline_days,
//                                                  max_ips, ip_timeout_days, machine_timeout_days, expiry_start, metadata }
//   POST   /v1/admin/products/<id>/keys          { policy } or { plan, days, max_machines, max_concurrent, features, note, email, key }
//                                                  (+ the same limit fields as policies, to override them)
//   POST   /v1/admin/keys/<key>/offline           { hwid, days } -> signed offline license file
//   GET    /v1/admin/keys/<key>
//   POST   /v1/admin/keys/<key>/ban | /unban | /reset-machines | /extend {days}
//   POST   /v1/admin/keys/<key>/release           { hwid }
//   POST   /v1/admin/keys/<key>/ips {ips} | /metadata {metadata}
//   GET    /v1/admin/blocklist   POST /v1/admin/blocklist { kind: hwid|ip, value, note }   DELETE /v1/admin/blocklist/<kind>/<value>
//   DELETE /v1/admin/keys/<key>

const adminFails = new Map();
function adminThrottled(ip) {
  const t = Date.now(), arr = (adminFails.get(ip) || []).filter((x) => t - x < 60_000);
  adminFails.set(ip, arr);
  return arr.length >= 10;
}

function publicKeyRow(k) {
  return { key: k.key, product: k.product, plan: k.plan, policy: k.policy, kind: db.keyKind(k),
           created: k.created, expires: k.expires, banned: !!k.banned,
           max_machines: db.seatLimit(k), max_concurrent: k.max_concurrent || 0, features: db.parseFeatures(k.features),
           offline_days: k.offline_days || 0, machines: db.machinesOf(k.key).map(({ ls_name, ...m }) => m), // ls_name is for the panel
           max_ips: k.max_ips, ip_timeout_days: k.ip_timeout_days, machine_timeout_days: k.machine_timeout_days,
           pending_days: k.pending_days, metadata: db.metaOf(k),
           uses: k.uses, last_seen: k.last_seen, note: k.note, email: k.email };
}

async function handleAdmin(req, res, ip, parts) {
  if (!cfg.adminApi) return plainError(res, 404, 'not found');
  const visitor = db.ipKey(ip);
  if (adminThrottled(visitor)) return plainError(res, 429, 'slow down');
  // The admin token, or a named API key (src/team.js). Failures of either feed the same throttle.
  const bearer = adminToken.fromRequest(req);
  let by = 'admin_api';
  if (!adminToken.matches(bearer, adminToken.load())) {
    const k = team.apiKeyAuth(bearer);
    if (!k) { adminFails.get(visitor).push(Date.now()); return plainError(res, 401, 'unauthorized'); }
    if (k.scope === 'read' && req.method !== 'GET') return plainError(res, 403, 'this API key is read-only');
    by = `api:${k.name}`;
  }
  let body = {};
  if (req.method === 'POST') {
    try { body = await readJson(req); } catch { return plainError(res, 400, 'bad request'); }
  }
  const [a, b, c, d] = parts; // segments after /v1/admin/

  if (a === 'products' && !b && req.method === 'GET') {
    return json(res, 200, { products: db.listProducts().map((p) => ({ id: p.id, name: p.name, key_prefix: p.key_prefix, epoch: db.productEpoch(p), locked: !!p.locked })) });
  }
  if (a === 'products' && b && c === 'policies' && !d) {
    const p = db.getProduct(b);
    if (!p) return plainError(res, 404, 'no such product');
    if (req.method === 'GET') return json(res, 200, { policies: db.listPolicies(p.id) });
    if (req.method === 'POST') {
      try {
        const pol = db.createPolicy(p.id, { name: body.name, kind: body.kind || 'perpetual', days: body.days,
          maxMachines: body.max_machines, maxConcurrent: body.max_concurrent,
          features: body.features || [], offlineDays: body.offline_days || 0, ...ops.limitOpts(body) });
        db.log('admin_policy_save', { product: p.id, ip, detail: `via=${by} ${pol.name}` });
        return json(res, 201, pol);
      } catch (e) { return plainError(res, 400, e.message); }
    }
  }
  if (a === 'products' && b && c === 'keys' && !d) {
    const p = db.getProduct(b);
    if (!p) return plainError(res, 404, 'no such product');
    if (req.method === 'GET') return json(res, 200, { keys: db.listKeys({ product: p.id }).map(publicKeyRow) });
    if (req.method === 'POST') {
      const days = body.days == null ? null : Number(body.days);
      if (days != null && !(days > 0)) return plainError(res, 400, 'days must be a positive number');
      const fromPolicy = !!body.policy;
      const row = ops.mint({
        product: p.id, policy: fromPolicy ? String(body.policy) : null,
        plan: body.plan ? String(body.plan) : null, days: days == null ? undefined : days,
        maxMachines: body.max_machines ?? (fromPolicy ? null : 1),
        maxConcurrent: body.max_concurrent,
        features: body.features != null ? body.features : null,
        offlineDays: body.offline_days != null ? Number(body.offline_days) : null,
        key: body.key ? String(body.key) : null, note: body.note == null ? null : String(body.note),
        email: body.email ? String(body.email) : null,
        ...ops.limitOpts(body),
      }, { via: by });
      return json(res, 201, publicKeyRow(row));
    }
  }
  if (a === 'keys' && b) {
    const key = decodeURIComponent(b);
    const row = db.getKey(key);
    if (!row) return plainError(res, 404, 'no such key');
    if (!c && req.method === 'GET') return json(res, 200, publicKeyRow(row));
    if (!c && req.method === 'DELETE') { ops.perform('delete', key, {}, { via: by }); return json(res, 200, { deleted: true }); }
    if (req.method === 'POST' && c === 'offline') {
      if (!body.hwid) return plainError(res, 400, 'hwid required');
      const days = body.days == null ? (row.offline_days || 30) : Number(body.days);
      if (!(days > 0 && (body.days == null || days <= 36_500))) return plainError(res, 400, 'days must be a positive number, up to 36500');
      const { file } = offline.issue(db.getProduct(row.product), row, String(body.hwid), days);
      db.log('offline_issue', { key, hwid: String(body.hwid), detail: by, product: row.product });
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(file);
    }
    // The other key actions go through src/admin-ops.js (same checks and audit log as the web panel).
    const API_ACTIONS = { ban: 'ban', unban: 'unban', 'reset-machines': 'reset-hwid', release: 'release', extend: 'extend', ips: 'ips', metadata: 'metadata' };
    if (req.method === 'POST' && API_ACTIONS[c]) {
      if (c === 'extend' && !(Number(body.days) > 0)) return plainError(res, 400, 'days must be a positive number');
      ops.perform(API_ACTIONS[c], key, body, { via: by });
      return json(res, 200, publicKeyRow(db.getKey(key)));
    }
  }
  if (a === 'blocklist') {
    if (!b && req.method === 'GET') return json(res, 200, { blocklist: db.listBlocks() });
    if (!b && req.method === 'POST') {
      try { db.blockAdd(String(body.kind || ''), body.value, body.note); } catch (e) { return plainError(res, 400, e.message); }
      db.log('admin_block', { ip, detail: `via=${by} ${body.kind}` });
      return json(res, 201, { ok: true });
    }
    if (b && c && req.method === 'DELETE') {
      if (!db.blockRemove(b, decodeURIComponent(c))) return plainError(res, 404, 'not on the blocklist');
      db.log('admin_unblock', { ip, detail: `via=${by} ${b}` });
      return json(res, 200, { ok: true });
    }
  }
  return plainError(res, 404, 'not found');
}

// ---- router ----------------------------------------------------------------

const server = http.createServer(async (req, res) => {
  const ip = clientIp(req);
  try {
    let url;
    try { url = new URL(req.url, 'http://x'); }
    catch { return rateLimited(ip) ? plainError(res, 429, 'slow down') : plainError(res, 400, 'bad request'); }
    const p = url.pathname;

    if (req.method === 'GET' && p === '/healthz') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      return res.end('ok');
    }

    // original single-app routes -> the default product, with the original reply shape
    const legacy = /^\/api\/(init|license|heartbeat)$/.exec(p);
    if (legacy && req.method === 'POST') {
      if (rateLimited(ip)) return plainError(res, 429, 'slow down');
      const product = db.defaultProduct();
      if (!product) return plainError(res, 404, 'no default product');
      return await CLIENT_ACTIONS[legacy[1]]({ req, res, ip, product, legacy: true });
    }

    // Stripe billing and the customer portal come with the Pro add-on (src/addon.js).
    const extRoute = addon.findPublicRoute(req.method, p);
    if (extRoute) {
      if (!pro.isPro()) return plainError(res, 402, 'This is part of Keystamp Pro.');
      return await extRoute({ req, res, ip, url });
    }

    const v1 = /^\/v1\/products\/([a-z][a-z0-9_]{1,31})\/(init|license|heartbeat|deactivate|trial|offline|download|public-key)$/.exec(p);
    if (v1) {
      if (rateLimited(ip)) return plainError(res, 429, 'slow down');
      const product = db.getProduct(v1[1]);
      if (!product) return plainError(res, 404, 'no such product');
      if (v1[2] === 'public-key' && req.method === 'GET') {
        return json(res, 200, { product: product.id, alg: 'ed25519', public_key: kc.loadPublicRaw(product).toString('base64') });
      }
      if (req.method !== 'POST' || !CLIENT_ACTIONS[v1[2]]) return plainError(res, 405, 'method not allowed');
      return await CLIENT_ACTIONS[v1[2]]({ req, res, ip, product, legacy: false });
    }

    const ls = /^\/ls\/([a-z][a-z0-9_]{1,31})\/v1\/licenses\/(activate|validate|deactivate)$/.exec(p);
    if (ls) {
      const product = db.getProduct(ls[1]);
      if (product && product.ls_on) return await lsApi.handle({ req, res, ip, product, action: ls[2], readBody, rateLimited });
    }

    if (p.startsWith('/v1/admin/')) {
      return await handleAdmin(req, res, ip, p.slice('/v1/admin/'.length).split('/').filter(Boolean));
    }

    plainError(res, 404, 'not found');
  } catch (e) {
    if (e instanceof BadRequest || e instanceof URIError) { if (!res.headersSent) plainError(res, 400, 'bad request'); return; }
    if (e instanceof ops.AdminError) { if (!res.headersSent) plainError(res, e.status, e.message); return; }
    if (!res.headersSent) plainError(res, 500, 'server error');
    console.error('[err]', e && e.message);
  }
});

if (require.main === module) {
  db.open();
  const products = db.listProducts().filter((p) => kc.keysExist(p));
  if (!products.length) {
    console.error('No products yet. Create one with:  npm run admin -- product create <id> --name "My App"');
    process.exit(1);
  }
  server.listen(cfg.port, cfg.host, () => {
    const def = db.defaultProduct();
    console.log(`${cfg.BRAND} listening on http://${cfg.host}:${cfg.port}  (proto v${cfg.proto})`);
    console.log(`  products: ${products.map((p) => p.id).join(', ')}${def ? `   (legacy /api/* -> ${def.id})` : ''}`);
    if (cfg.adminApi) console.log('  admin API ENABLED at /v1/admin/ (token-protected)');
    if (cfg.portal) console.log(`  customer portal: http://localhost:${cfg.port}/portal`);
    if (cfg.env('STRIPE_WEBHOOK_SECRET', null)) console.log('  Stripe webhook: /v1/webhooks/stripe');
  });
}

module.exports = { server, clientIp, rateLimited, rateHits: hits };
