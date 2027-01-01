#!/usr/bin/env node
'use strict';
// Web admin panel.
//
// SECURITY: this binds to localhost ONLY and must never be put on `tailscale funnel` (the public
// internet). Reach it over your tailnet (`tailscale serve`) or an SSH tunnel.
//
// Sign-in (see src/webadmin-auth.js): on first visit you prove ownership with the admin token
// (keys/admin_token.txt or KEYSTAMP_ADMIN_TOKEN) and choose a password; after that you sign in with
// the password, plus a 2FA code if you turn 2FA on in Settings. The license API on 8787 is unaffected.
//
//   npm run web                          # then open the printed URL
//   node bin/webadmin.js --reset-2fa      # turn 2FA off (lost authenticator)
//   node bin/webadmin.js --reset-password # forget the password; next visit runs setup again

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const db = require('../src/db');
const cfg = require('../src/config');
const adminToken = require('../src/admin-token');
const auth = require('../src/webadmin-auth');
const team = require('../src/team');
const actor = require('../src/actor');
const ops = require('../src/admin-ops');
const { clientIp } = require('../src/client-ip');
const addon = require('../src/addon');
const pro = require('../src/pro');
const webhooks = require('../src/webhooks');
const os = require('node:os');
const releases = require('../src/releases');
const lsStore = require('../src/ls-store');

// ---- CLI recovery flags ----------------------------------------------------
const argv = new Set(process.argv.slice(2));
if (argv.has('--reset-2fa')) {
  console.log(auth.resetTwoFactor() ? '2FA turned off for the web admin.' : '2FA was not on.');
  process.exit(0);
}
if (argv.has('--reset-password')) {
  auth.resetPassword();
  console.log('Web admin password (and 2FA) cleared. The next visit will ask for the admin token and a new password.');
  process.exit(0);
}

let TOKEN = adminToken.load();
const STARTED = Math.floor(Date.now() / 1000);

// ---- static UI -------------------------------------------------------------
const UI = path.join(__dirname, 'webadmin-ui');
const esc = (s) => String(s).replaceAll(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const ASSETS = {
  '/': { type: 'text/html; charset=utf-8', body: fs.readFileSync(path.join(UI, 'index.html'), 'utf8').replaceAll('{{BRAND}}', esc(cfg.BRAND)) },
  '/assets/app.css': { type: 'text/css; charset=utf-8', body: fs.readFileSync(path.join(UI, 'app.css'), 'utf8') },
  '/assets/app.js': { type: 'text/javascript; charset=utf-8', body: fs.readFileSync(path.join(UI, 'app.js'), 'utf8') },
  '/assets/theme.js': { type: 'text/javascript; charset=utf-8', body: fs.readFileSync(path.join(UI, 'theme.js'), 'utf8') },
  '/assets/backdrop.js': { type: 'text/javascript; charset=utf-8', body: fs.readFileSync(path.join(UI, 'backdrop.js'), 'utf8') },
};
// IBM Plex, the same type as the product site (SIL Open Font License, see fonts/LICENSE-OFL.txt).
for (const f of fs.readdirSync(path.join(UI, 'fonts')).filter((n) => n.endsWith('.woff2'))) {
  ASSETS['/assets/fonts/' + f] = { type: 'font/woff2', body: fs.readFileSync(path.join(UI, 'fonts', f)), headers: { 'cache-control': 'public, max-age=86400' } };
}

// Background pictures. With the fonts, the only assets a browser may keep: they are large, public and rarely change.
for (const f of fs.readdirSync(path.join(UI, 'backgrounds')).filter((n) => n.endsWith('.webp'))) {
  ASSETS['/assets/backgrounds/' + f] = { type: 'image/webp', body: fs.readFileSync(path.join(UI, 'backgrounds', f)), headers: { 'cache-control': 'public, max-age=86400' } };
}

// Translations: one script per language; English is the fallback for any missing key.
for (const f of fs.readdirSync(path.join(UI, 'i18n')).filter((n) => /^[a-z]{2}\.js$/.test(n))) {
  ASSETS['/assets/i18n/' + f] = { type: 'text/javascript; charset=utf-8', body: fs.readFileSync(path.join(UI, 'i18n', f), 'utf8') };
}

const SECURITY_HEADERS = {
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'x-frame-options': 'DENY',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
  'cache-control': 'no-store',
};

// ---- helpers ---------------------------------------------------------------
function readBody(req, limit = 16_384) {
  return new Promise((resolve, reject) => {
    let n = 0; const c = [];
    req.on('data', (d) => { n += d.length; if (n > limit) { reject(new Error('too large')); req.destroy(); } else c.push(d); });
    req.on('end', () => {
      let body;
      try { body = c.length ? JSON.parse(Buffer.concat(c).toString('utf8')) : {}; } catch (e) { return reject(e); }
      if (!body || typeof body !== 'object' || Array.isArray(body)) return reject(new Error('not an object'));
      resolve(body);
    });
    req.on('error', reject);
  });
}
function send(res, code, type, body, extra = {}) {
  res.writeHead(code, Object.assign({ 'content-type': type }, SECURITY_HEADERS, extra));
  res.end(body);
}
function json(res, code, obj, extra) { send(res, code, 'application/json', JSON.stringify(obj), extra); }

function keyRow(k, now, onlineSet) {
  return {
    key: k.key, product: k.product, kind: db.keyKind(k), features: db.parseFeatures(k.features),
    plan: k.plan, status: db.keyStatus(k, now), banned: !!k.banned,
    bound: (k.machines_used != null ? k.machines_used : db.machinesOf(k.key).length) > 0, uses: k.uses, last_seen: k.last_seen, expires: k.expires, created: k.created,
    hwid_locked: !!k.hwid_locked, pending_days: k.pending_days, note: k.note, email: k.email || null, online: onlineSet.has(k.key),
  };
}
function onlineSet() { return new Set(db.onlineKeys().map((o) => o.key)); }
function oneKey(key) { const k = db.getKey(key); return k ? keyRow(k, db.now(), onlineSet()) : null; }

// The log page's filters from the address. Anything odd falls back to the default.
function logFilters(query, max) {
  const whole = (v) => (/^\d{1,15}$/.test(v) ? Number(v) : 0);
  const at = /^(\d{1,15})\.(\d{1,15})$/.exec(query.before || '');
  return { type: query.type, checkins: query.checkins === '1', text: String(query.q || '').trim().slice(0, 200), product: String(query.product || '').slice(0, 64),
    since: whole(query.since), before: at && [Number(at[1]), Number(at[2])], limit: Math.min(max, Math.max(1, Math.floor(Number(query.n)) || 200)) };
}

// CSV with spreadsheet formula injection blocked: a ' goes before any = + - @ that starts a cell, so
// Excel and Sheets show it as text. Where the list separator is a semicolon (most of Europe), Excel
// also splits cells at ; so what follows a separator or line break counts as a start too.
function csv(rows, cols) {
  const cell = (v) => {
    const t = (v == null ? '' : String(v)).replaceAll(/(^|[;\t\r\n])(["\s]*)(?=[=+\-@])/g, "$1$2'");
    return /[",\n\r]/.test(t) ? '"' + t.replaceAll('"', '""') + '"' : t;
  };
  return [cols.map((c) => cell(c[0])).join(','), ...rows.map((r) => cols.map((c) => cell(c[1](r))).join(','))].join('\r\n') + '\r\n';
}
const isoDate = (ts) => (ts ? new Date(ts * 1000).toISOString().replace('.000Z', 'Z') : '');
const money = (cents) => (cents == null ? '' : (cents / 100).toFixed(2));

const PRO_MSG = 'This is part of Keystamp Pro. Add your Pro license in Settings to unlock it.';
const ADDON_MSG = 'This is part of Keystamp Pro, which is a separate download. Install the Pro add-on to use it.';
// Pages the Pro add-on provides. Without the add-on they answer 402 so the panel shows the Pro card.
const PRO_PATHS = new Set(['/admin/api/customers', '/admin/api/customer', '/admin/api/sales', '/admin/api/export-customers', '/admin/api/alerts/test']);
function needPro(res) { if (pro.isPro()) return false; json(res, 402, { error: PRO_MSG, pro: true, addon: !!addon.info() }); return true; }
function proStatus() {
  const st = pro.status();
  const ext = addon.info();
  return { ok: st.ok, reason: st.reason || null, name: st.info ? st.info.name : null, email: st.info ? st.info.email : null,
    expires: st.info ? st.info.expires : null, inGrace: !!(st.info && st.info.inGrace), url: /^https:\/\//.test(cfg.proUrl) ? cfg.proUrl : null,
    addon: ext ? { name: ext.name, version: ext.version } : null };
}
// The Pro add-on (if installed) gets these helpers for its admin routes.
const ext = addon.loadAdmin({ http: { json, send, csv, isoDate, money }, admin: { keyRow, onlineSet } });
ASSETS['/assets/pro.js'] = { type: 'text/javascript; charset=utf-8', body: (ext && ext.ui()) || '// Keystamp Pro add-on not installed.\n' };

// The multi-day charts scan weeks of log rows, and every open tab asks every 5 seconds: worked out once a minute.
let charts = null, chartsMinute = null;
function chartData(now) {
  const minute = Math.floor(now / 60);
  if (minute !== chartsMinute) {
    charts = {
      logins7d: db.loginsPerDay(7),
      logins14d: db.loginsPerDay(14),
      heat28d: db.checksByHourOfWeek(28),
      users30d: db.usersPerDay(30),
      requests30d: db.requestsPerDay(30),
      failingKeys: db.topFailingKeys(30, 8),
    };
    chartsMinute = minute;
  }
  return charts;
}

function overview() {
  const now = db.now();
  const keys = db.listKeys();
  const online = db.onlineKeys();
  return {
    lockdown: db.isLockedDown(),
    pro: proStatus(),
    now,
    keys: {
      total: keys.length,
      // Same buckets as the Keys page filters, so the two never disagree.
      active: keys.filter((k) => db.keyStatus(k, now) === 'active').length,
      unused: keys.filter((k) => db.keyStatus(k, now) === 'new').length,
      banned: keys.filter((k) => k.banned).length,
      expired: keys.filter((k) => k.expires != null && k.expires < now).length,
      bound: keys.filter((k) => k.machines_used > 0).length,
      online: online.length,
      onlineMin: Math.ceil(db.onlineWindowSec() / 60), // how recently a key was seen to count as online
    },
    activity: {
      ok1h: db.countEvents('license_ok', now - 3600),
      fail1h: db.countEvents('license_fail', now - 3600),
      ok24: db.countEvents('license_ok', now - 86_400),
      fail24: db.countEvents('license_fail', now - 86_400),
    },
    failReasons: db.topFailReasons(now - 86_400),
    ...chartData(now),
    server: {
      uptime: now - STARTED,
      lastCheck: keys.reduce((m, k) => Math.max(m, k.last_seen || 0), 0) || null,
      epoch: db.defaultProduct() ? db.productEpoch(db.defaultProduct()) : null,
      products: db.listProducts().map((p) => ({ id: p.id, name: p.name, locked: !!p.locked })),
      proto: cfg.proto,
      totalEvents: db.totalEvents(),
      lockChanged: db.getSetting('lockdown_changed', null),
    },
    onlineKeys: online,
  };
}

// ---- sign-in endpoints (no session needed) ---------------------------------
function startSession(req, res, ip, how, user = 'owner', role = 'owner', stamp = null) {
  const { id, sess } = auth.createSession({ ip, ua: req.headers['user-agent'], user });
  sess.stamp = stamp;
  if (user === 'owner') auth.noteSuccess(ip); // a team login must not wipe failed guesses at the owner password
  db.log('admin_login', { ip, detail: `web ${how} by=${user}` });
  return json(res, 200, { ok: true, csrf: sess.csrf, totp: auth.totpEnabled(), user, role }, { 'set-cookie': auth.sessionCookie(req, id) });
}
function tooMany(res, st) {
  return json(res, 429, { error: `Too many attempts. Try again in ${Math.ceil(st.retryAfter / 60)} min.`, retryAfter: st.retryAfter });
}
function refuse(res, ip, msg) {
  const locked = auth.noteFail(ip);
  db.log('admin_login_fail', { ip, detail: locked ? 'web, locked out' : 'web' });
  const st = auth.throttleState(ip);
  if (st.locked) return tooMany(res, st);
  const left = auth.failsLeft(ip);
  return json(res, 401, { error: msg + (left <= 2 ? ` ${left} attempt${left === 1 ? '' : 's'} left before a lockout.` : '') });
}

async function authRoutes(req, res, pathname, ip) {
  if (req.method === 'GET' && pathname === '/admin/api/session') {
    const sess = auth.getSession(auth.sessionIdFrom(req));
    return json(res, 200, { brand: cfg.BRAND, setup: auth.isSetUp(), authed: !!sess, csrf: sess ? sess.csrf : null,
      user: sess ? sess.user : null, role: sess ? team.liveRole(sess) : null,
      totp: auth.totpEnabled(), idleMinutes: auth.IDLE_MS / 60_000, minPassword: auth.MIN_PASSWORD });
  }
  if (req.method !== 'POST') return false;
  if (!['/admin/api/auth/setup', '/admin/api/auth/login', '/admin/api/auth/totp', '/admin/api/auth/logout'].includes(pathname)) return false;
  if (!auth.originOk(req)) return json(res, 403, { error: 'cross-origin request refused' });

  if (pathname === '/admin/api/auth/logout') {
    auth.destroySession(auth.sessionIdFrom(req));
    return json(res, 200, { ok: true }, { 'set-cookie': auth.clearCookie(req) });
  }

  const lockedOut = () => {
    const st = auth.throttleState(ip);
    if (st.locked) tooMany(res, st);
    return st.locked;
  };
  if (lockedOut()) return;
  let body; try { body = await readBody(req); } catch { return json(res, 400, { error: 'bad request' }); }
  // Check again after the body arrived: other requests may have caused a lockout meanwhile.
  if (lockedOut()) return;
  // Count this attempt as in flight until it finishes, so parallel guesses share the limit.
  if (!auth.reserve(ip)) return json(res, 429, { error: 'Too many attempts at once. Wait a moment and try again.', retryAfter: 5 });
  try { return await signIn(req, res, pathname, ip, body, lockedOut); } finally { auth.release(ip); }
}

async function signIn(req, res, pathname, ip, body, lockedOut) {
  if (pathname === '/admin/api/auth/setup') {
    if (auth.isSetUp()) return json(res, 409, { error: 'Already set up. Sign in with your password.' });
    if (!adminToken.matches(body.token, TOKEN)) return refuse(res, ip, 'That admin token is not right.');
    const problem = auth.passwordProblem(body.password);
    if (problem) return json(res, 400, { error: problem });
    await auth.setPassword(body.password);
    db.log('admin_password_set', { ip, detail: 'web setup' });
    return startSession(req, res, ip, 'setup');
  }
  if (pathname === '/admin/api/auth/login' && typeof body.user === 'string' && body.user.trim() && body.user.trim().toLowerCase() !== 'owner') {
    // A named team user (see src/team.js). Same throttling as the owner; no 2FA step.
    const ok = await team.verifyUser(body.user, body.password);
    if (!ok) return refuse(res, ip, 'Wrong user name or password.');
    if (lockedOut()) return;
    return startSession(req, res, ip, 'password', body.user.trim().toLowerCase(), ok.role, ok.stamp);
  }
  if (pathname === '/admin/api/auth/login') {
    if (!auth.isSetUp()) return json(res, 409, { error: 'Not set up yet.', setup: false });
    const gen = auth.credentialGen(); // the password record this check is against
    if (!(await auth.verifyPassword(body.password))) return refuse(res, ip, 'Wrong password.');
    if (lockedOut()) return; // a lockout that started while scrypt ran still applies
    if (gen !== auth.credentialGen()) return json(res, 401, { error: 'The password just changed. Sign in again.' });
    if (auth.totpEnabled()) {
      const ticket = auth.issueTicket(ip, gen);
      if (!ticket) return json(res, 401, { error: 'The password just changed. Sign in again.' });
      return json(res, 200, { step: 'totp', ticket });
    }
    return startSession(req, res, ip, 'password');
  }
  if (pathname === '/admin/api/auth/totp') {
    const t = auth.takeTicket(body.ticket, ip);
    if (!t) return json(res, 401, { error: 'That sign-in expired. Enter your password again.', restart: true });
    if (!auth.useTotp(body.code)) {
      t.tries += 1;
      if (t.tries >= auth.TICKET_TRIES) auth.dropTicket(t);
      return refuse(res, ip, 'That code is not right.');
    }
    auth.dropTicket(t); // used up before the session exists, so it can't be replayed
    if (lockedOut()) return;
    return startSession(req, res, ip, 'password+2fa');
  }
  return false;
}

// ---- API (session required) ------------------------------------------------
async function api(req, res, pathname, query, ip) {
  if ((await authRoutes(req, res, pathname, ip)) !== false) return;

  const sid = auth.sessionIdFrom(req);
  // Background polls don't count as activity, so an unattended tab still times out.
  const sess = auth.getSession(sid, { touch: req.headers['x-ks-poll'] !== '1' });
  if (!sess) return json(res, 401, { error: 'signed out' });
  const role = team.liveRole(sess);
  if (!role) { auth.destroySession(sid); return json(res, 401, { error: 'signed out' }); }
  // ONE role check for every route: support gets only what team.js lists, everything else is 403.
  if (!team.allowedFor(role, req.method, pathname)) return json(res, 403, { error: 'Your account does not have access to this.' });
  actor.enterWith(sess.user); // from here db.log adds by=<user> to every audit line
  if (req.method === 'POST' && (!auth.originOk(req) || !auth.csrfOk(req, sess))) return json(res, 403, { error: 'CSRF check failed. Reload the page.' });

  // Release files arrive as a raw body, so these routes read their own (after the session and CSRF checks above).
  if (pathname.startsWith('/admin/api/versions') && (await releases.panel(req, res, pathname, query, ip, json)) !== false) return;

  const now = db.now();
  const extRoute = addon.findRoute(req.method, pathname);
  if (extRoute || PRO_PATHS.has(pathname)) {
    if (!extRoute) return json(res, 402, { error: ADDON_MSG, pro: true, addon: false });
    if (needPro(res)) return;
    let body = {};
    if (req.method === 'POST') { try { body = await readBody(req); } catch { return json(res, 400, { error: 'bad body' }); } }
    return await extRoute({ req, res, query, body, ip, now });
  }
  if (pathname.startsWith('/admin/api/team/') && req.method === 'GET') {
    const r = await team.webRoute('GET', pathname, {}, {});
    return json(res, r[0], r[1]);
  }
  if (req.method === 'GET') {
    if (pathname === '/admin/api/overview') return json(res, 200, overview());
    if (pathname === '/admin/api/keys') {
      const on = onlineSet();
      return json(res, 200, { keys: db.listKeys().map((k) => keyRow(k, now, on)), now });
    }
    if (pathname === '/admin/api/catalog') {
      const def = db.defaultProduct();
      return json(res, 200, { products: db.listProducts().map((p) => ({ id: p.id, name: p.name, locked: !!p.locked,
        isDefault: !!def && def.id === p.id, keys: db.listKeys({ product: p.id }).length, policies: db.listPolicies(p.id), ls: lsStore.settings(p) })) });
    }
    if (pathname === '/admin/api/key') {
      const s = db.keyStats(String(query.key || ''));
      return s ? json(res, 200, Object.assign(s, { now })) : json(res, 404, { error: 'no such key' });
    }
    if (pathname === '/admin/api/pro') return json(res, 200, proStatus());
    if (pathname === '/admin/api/settings') return json(res, 200, { settings: db.runtimeAll(), lastBackup: Number(db.getSetting('last_backup', 0)) || null, now });
    if (pathname === '/admin/api/export') {
      const day = new Date().toISOString().slice(0, 10);
      if (query.what === 'logs') {
        const rows = db.searchLogs(logFilters({ ...query, n: 10_000 }, 10_000)).logs;
        const out = csv(rows, [['time', (l) => new Date(l.ts * 1000).toISOString()], ...['event', 'key', 'machine', 'ip', 'product', 'detail'].map((c) => [c, (l) => l[c === 'machine' ? 'hwid' : c]])]);
        db.log('admin_export', { ip, detail: 'logs' });
        return send(res, 200, 'text/csv; charset=utf-8', '\ufeff' + out, { 'content-disposition': `attachment; filename="keystamp-logs-${day}.csv"` });
      }
      const body = csv(db.listKeys(), [['key', (k) => k.key], ['product', (k) => k.product], ['plan', (k) => k.plan], ['kind', (k) => k.kind], ['status', (k) => db.keyStatus(k, now)],
            ['email', (k) => k.email], ['machines', (k) => k.machines_used], ['checks', (k) => k.uses], ['created', (k) => isoDate(k.created)],
            ['expires', (k) => (k.expires == null ? 'never' : isoDate(k.expires))], ['last_seen', (k) => isoDate(k.last_seen)], ['banned', (k) => (k.banned ? 'yes' : '')], ['note', (k) => k.note]]);
      db.log('admin_export', { ip, detail: 'keys' });
      return send(res, 200, 'text/csv; charset=utf-8', '﻿' + body, { 'content-disposition': `attachment; filename="keystamp-keys-${day}.csv"` });
    }
    if (pathname === '/admin/api/webhooks') return json(res, 200, { webhooks: webhooks.list(), events: webhooks.EVENTS, deliveries: webhooks.deliveries(null, 30), now });
    if (pathname === '/admin/api/blocklist') return json(res, 200, { blocklist: db.listBlocks(), now });
    if (pathname === '/admin/api/logs') return json(res, 200, { ...db.searchLogs(logFilters(query, 500)), now });
    if (pathname === '/admin/api/activity') {
      return json(res, 200, { events: db.eventsSince(Number(query.since) || 0), now });
    }
    if (pathname === '/admin/api/security') {
      return json(res, 200, {
        totp: auth.totpEnabled(),
        passwordChanged: auth.loadStore().passwordChanged || null,
        sessions: auth.listSessions().map((s) => ({ current: s.idHash === sess.idHash, created: s.created, seen: s.seen, ip: s.ip, ua: s.ua })),
        idleMinutes: auth.IDLE_MS / 60_000,
      });
    }
    return json(res, 404, { error: 'not found' });
  }
  if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' });

  let body = {}; try { body = await readBody(req, pathname === '/admin/api/bulk' ? 1_048_576 : 16_384); } catch { return json(res, 400, { error: 'bad body' }); }
  // Key actions all go through src/admin-ops.js, which checks, changes and logs them.
  const KEY_ACTIONS = {
    '/admin/api/ban': () => [body.banned ? 'ban' : 'unban'],
    '/admin/api/reset': () => ['reset-hwid'],
    '/admin/api/release': () => ['release', { hwid: body.hwid }],
    '/admin/api/extend': () => ['extend', { days: body.days }],
    '/admin/api/lifetime': () => ['lifetime'],
    '/admin/api/plan': () => ['plan', { plan: body.plan }],
    '/admin/api/note': () => ['note', { note: body.note }],
    '/admin/api/features': () => ['features', { features: body.features }],
    '/admin/api/delete': () => ['delete'],
    '/admin/api/ips': () => ['ips', { ips: body.ips }],
    '/admin/api/metadata': () => ['metadata', { metadata: body.metadata }],
  };
  try {
    if (pathname === '/admin/api/mint') {
      const row = body.policy
        ? ops.mint({ product: body.product || null, policy: String(body.policy), note: body.note || null, email: body.email || null }, { via: 'web' })
        : ops.mint({ product: body.product || null, plan: body.plan || 'default', days: body.days === '' || body.days == null ? null : Number(body.days),
            hwidLocked: body.lock !== false, note: body.note || null, email: body.email || null, ...ops.limitOpts(body) }, { via: 'web' });
      return json(res, 200, { key: row.key, row: oneKey(row.key) });
    }
    if (Object.hasOwn(KEY_ACTIONS, pathname)) {
      const [action, args] = KEY_ACTIONS[pathname]();
      const key = String(body.key || '');
      ops.perform(action, key, args, { via: 'web', role });
      return action === 'delete' ? json(res, 200, { ok: true }) : json(res, 200, { ok: true, key: oneKey(key) });
    }
  } catch (e) {
    if (e instanceof ops.AdminError) return json(res, e.status, { error: e.message });
    throw e;
  }

  // Many keys at once. Each one goes through the same checks and log line as a single action. All in one
  // transaction: an error answer means no key changed, and its log lines and webhooks are undone too.
  if (pathname === '/admin/api/bulk') {
    const BULK = { ban: 'ban', unban: 'unban', extend: 'extend', delete: 'delete', reset: 'reset-hwid' };
    const action = Object.hasOwn(BULK, body.action) ? BULK[body.action] : null;
    const keys = Array.isArray(body.keys) ? [...new Set(body.keys.map(String))] : [];
    if (!action || !keys.length) return json(res, 400, { error: 'Pick an action and at least one key.' });
    if (keys.length > 2000) return json(res, 400, { error: `That is ${keys.length} keys. One bulk action takes at most 2000, so nothing was changed.` });
    const args = action === 'extend' ? { days: body.days } : {};
    let ok = 0; const failed = [];
    try {
      db.transaction(() => {
        for (const key of keys) {
          try { ops.perform(action, key, args, { via: 'web bulk', role }); ok++; }
          catch (e) {
            if (!(e instanceof ops.AdminError) || e.status === 400) throw e;
            failed.push({ key, error: e.message });
          }
        }
      });
    } catch (e) {
      if (e instanceof ops.AdminError) return json(res, 400, { error: e.message, field: 'days' });
      throw e;
    }
    return json(res, 200, { ok, failed });
  }

  try {
    switch (pathname) {
      case '/admin/api/product-create': {
        const p = db.createProduct({ id: body.id, name: body.name || null, keyPrefix: body.prefix || null });
        db.log('admin_product_create', { product: p.id, ip, detail: 'web' });
        return json(res, 200, { ok: true, product: p.id });
      }
      case '/admin/api/product-rename':
        if (!db.getProduct(String(body.product))) return json(res, 404, { error: 'No such app.' });
        db.renameProduct(String(body.product), body.name);
        db.log('admin_product_rename', { product: String(body.product), ip, detail: String(body.name).slice(0, 80) });
        return json(res, 200, { ok: true });
      // The unsigned Lemon Squeezy style addresses of one app. A field that is left out keeps its value.
      case '/admin/api/product-ls': {
        const { product, on, hideBuyer } = body, given = [on, hideBuyer].filter((v) => v !== undefined);
        if (typeof product !== 'string' || !db.getProduct(product)) return json(res, 404, { error: 'No such app.' });
        if (!given.length || given.some((v) => typeof v !== 'boolean')) return json(res, 400, { error: 'on and hideBuyer must be true or false.' });
        const ls = lsStore.setProduct(product, { on, hideBuyer });
        db.log('admin_ls_api', { product, ip, detail: (ls.on ? 'on' : 'off') + ', buyer details ' + (ls.hideBuyer ? 'hidden' : 'shown') });
        return json(res, 200, { ok: true, ls });
      }
      case '/admin/api/product-default':
        db.setDefaultProduct(String(body.product));
        db.log('admin_product_default', { product: String(body.product), ip, detail: 'web' });
        return json(res, 200, { ok: true });
      case '/admin/api/policy-save': {
        const product = String(body.product || '');
        // 0 means unlimited, so a mistyped limit is refused instead of being read as 0.
        const whole = (name, blank) => {
          const v = body[name];
          if (v == null || v === '') return blank;
          if (!['number', 'string'].includes(typeof v) || !/^\d+$/.test(String(v).trim())) throw new Error(`policy ${name} must be a whole number, 0 or more`);
          return Number(v);
        };
        for (const f of ['max_ips', 'ip_timeout_days', 'machine_timeout_days']) whole(f);
        const pol = db.createPolicy(product, {
          name: body.name, kind: body.kind, days: body.days === '' || body.days == null ? null : Number(body.days),
          maxMachines: whole('maxMachines', 1), maxConcurrent: whole('maxConcurrent', 0),
          features: body.features || [], offlineDays: whole('offlineDays', 0), ...ops.limitOpts(body),
        });
        db.log('admin_policy_save', { product, ip, detail: pol.name });
        return json(res, 200, { ok: true, policy: pol });
      }
      case '/admin/api/block': {
        if (body.remove) {
          if (!db.blockRemove(String(body.kind), String(body.value))) return json(res, 404, { error: 'Not on the blocklist.' });
        } else db.blockAdd(String(body.kind || ''), body.value, body.note || null);
        db.log(body.remove ? 'admin_unblock' : 'admin_block', { ip, detail: `web ${body.kind}` });
        return json(res, 200, { ok: true, blocklist: db.listBlocks() });
      }
      case '/admin/api/webhook-add': case '/admin/api/webhook-remove': case '/admin/api/webhook-toggle':
      case '/admin/api/webhook-test': case '/admin/api/webhook-reveal': {
        const id = String(body.id || '');
        try {
          switch (pathname) {
            case '/admin/api/webhook-add': return json(res, 200, { ok: true, webhook: webhooks.add(body.url, body.events, 'web') }); // shows the secret once
            case '/admin/api/webhook-remove': webhooks.remove(id, 'web'); break;
            case '/admin/api/webhook-toggle': webhooks.setEnabled(id, !!body.on, 'web'); break;
            case '/admin/api/webhook-test': webhooks.test(id); break;
            default: return json(res, 200, { secret: webhooks.reveal(id) });
          }
        } catch (e) { return json(res, 400, { error: e.message, field: pathname.endsWith('add') ? 'url' : undefined }); }
        return json(res, 200, { ok: true });
      }
      case '/admin/api/policy-delete': {
        const n = db.deletePolicy(String(body.product), String(body.name));
        if (!n) return json(res, 404, { error: 'No such plan.' });
        db.log('admin_policy_delete', { product: String(body.product), ip, detail: String(body.name) });
        return json(res, 200, { ok: true });
      }
      case '/admin/api/pro': {
        const r = pro.install(body.license);
        if (!r.ok) return json(res, 400, { error: r.reason, field: 'license' });
        db.log('admin_pro_installed', { ip, detail: `${r.info.id} ${r.info.email}`.slice(0, 120) });
        return json(res, 200, proStatus());
      }
      case '/admin/api/pro/remove':
        pro.remove();
        db.log('admin_pro_removed', { ip, detail: 'web' });
        return json(res, 200, proStatus());
      case '/admin/api/settings': {
        if (Object.keys(body.settings || {}).some((k) => db.runtimeSpec(k)?.pro) && needPro(res)) return;
        const wanted = Object.entries(body.settings || {});
        let field;
        // All or nothing: a refused value must not leave earlier ones saved with no log line.
        try { db.transaction(() => { for (const [k, v] of wanted) { field = k; db.setRuntime(k, v); } }); }
        catch (e) { return json(res, 400, { error: e.message, field }); }
        db.log('admin_settings', { ip, detail: wanted.map(([k]) => k).join(', ').slice(0, 200) });
        return json(res, 200, { ok: true, settings: db.runtimeAll() });
      }
    }
  } catch (e) {
    if (e instanceof Error && /^(product|policy|no such|a (trial|subscription)|kind must|name required|metadata|expiry|block kind|value required|days|limits)/i.test(e.message)) return json(res, 400, { error: e.message });
    throw e;
  }

  switch (pathname) {
    case '/admin/api/product-lock':
      db.setProductLocked(String(body.product), !!body.on);
      db.log('admin_product_lock', { product: String(body.product), ip, detail: body.on ? 'LOCKED' : 'unlocked' });
      return json(res, 200, { ok: true });
    case '/admin/api/lockdown': {
      const on = !!body.on;
      db.setSetting('lockdown', on ? '1' : '0');
      db.setSetting('lockdown_changed', String(db.now()));
      db.log('admin_lockdown', { ip, detail: on ? 'ENABLED - all logins refused' : 'disabled' });
      return json(res, 200, { lockdown: on });
    }
  }

  // Credential changes: re-check the password even inside a session.
  // The attempt is reserved before scrypt runs, so parallel requests share the attempt limit.
  const recheck = async () => {
    if (!auth.reserve(ip)) { json(res, 429, { error: 'Too many attempts at once. Wait a moment and try again.', retryAfter: 5 }); return false; }
    let ok;
    try { ok = await auth.verifyPassword(body.password); } finally { auth.release(ip); }
    if (ok) return true;
    const locked = auth.noteFail(ip);
    db.log('admin_reauth_fail', { ip, detail: locked ? 'web, locked out' : 'web' });
    json(res, 401, { error: 'Wrong password.', field: 'password' });
    return false;
  };
  if (auth.throttleState(ip).locked) return json(res, 429, { error: 'Too many wrong passwords. Wait a few minutes.' });
  if (pathname.startsWith('/admin/api/team/')) {
    const r = await team.webRoute('POST', pathname, body, { recheck });
    return r && json(res, r[0], r[1]);
  }

  switch (pathname) {
    case '/admin/api/security/password': {
      if (!(await recheck())) return;
      const problem = auth.passwordProblem(body.next);
      if (problem) return json(res, 400, { error: problem, field: 'next' });
      await auth.setPassword(body.next);
      auth.destroyAllSessions(sess.idHash);
      db.log('admin_password_set', { ip, detail: 'web change; other sessions signed out' });
      return json(res, 200, { ok: true });
    }
    case '/admin/api/security/totp/start': {
      if (auth.totpEnabled()) return json(res, 409, { error: '2FA is already on. Turn it off first (that needs a current code), then set it up again.' });
      if (!(await recheck())) return;
      sess.pendingTotp = auth.newTotpSecret();
      return json(res, 200, { secret: sess.pendingTotp, uri: auth.otpauthUri(sess.pendingTotp) });
    }
    case '/admin/api/security/totp/enable': {
      if (!sess.pendingTotp) return json(res, 400, { error: 'Start 2FA setup again.' });
      if (auth.totpEnabled()) { delete sess.pendingTotp; return json(res, 409, { error: '2FA is already on. Turn it off first, then set it up again.' }); }
      if (!auth.enableTotp(sess.pendingTotp, body.code)) return json(res, 400, { error: 'That code is not right. Check the time on your phone and try the next code.', field: 'code' });
      delete sess.pendingTotp;
      // A session opened without the new factor must not outlive its arrival.
      auth.destroyAllSessions(sess.idHash);
      db.log('admin_2fa_on', { ip, detail: 'web; other sessions signed out' });
      return json(res, 200, { ok: true });
    }
    case '/admin/api/security/totp/disable': {
      if (!(await recheck())) return;
      if (!auth.useTotp(body.code)) {
        // Wrong codes count toward the same lockout as wrong passwords, so the code can't be guessed.
        const locked = auth.noteFail(ip);
        db.log('admin_reauth_fail', { ip, detail: locked ? 'web 2FA code, locked out' : 'web 2FA code' });
        return json(res, 400, { error: 'That code is not right.', field: 'code' });
      }
      auth.disableTotp();
      db.log('admin_2fa_off', { ip, detail: 'web' });
      return json(res, 200, { ok: true });
    }
    case '/admin/api/backup': {
      if (!(await recheck())) return;
      // A private (0700) directory made before anything is written, so no other local account can
      // open the copy while it exists.
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keystamp-backup-'));
      const tmp = path.join(dir, 'backup.db');
      try {
        await db.backupTo(tmp);
        const buf = fs.readFileSync(tmp);
        db.setSetting('last_backup', db.now());
        db.log('admin_backup', { ip, detail: `web, ${buf.length} bytes` });
        return send(res, 200, 'application/vnd.sqlite3', buf, { 'content-disposition': `attachment; filename="keystamp-backup-${new Date().toISOString().slice(0, 10)}.db"` });
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    }
    case '/admin/api/security/signout-others':
      auth.destroyAllSessions(sess.idHash);
      db.log('admin_signout_others', { ip, detail: 'web' });
      return json(res, 200, { ok: true });
    case '/admin/api/token/rotate': {
      if (adminToken.fromEnv()) return json(res, 409, { error: 'The admin token comes from the KEYSTAMP_ADMIN_TOKEN setting, which overrides the token file. Change that setting (everywhere the server runs) and restart instead.' });
      if (!(await recheck())) return;
      TOKEN = adminToken.rotate();
      db.log('admin_token_rotate', { ip, detail: 'web' });
      return json(res, 200, { token: TOKEN });
    }
  }
  return json(res, 404, { error: 'not found' });
}

// ---- server ----------------------------------------------------------------
const server = http.createServer(async (req, res) => {
  // Behind `tailscale serve`, everyone arrives from 127.0.0.1; the tunnel's header says who it really is,
  // so one person's wrong passwords don't lock everyone else out.
  const ip = clientIp(req, cfg.trustProxy);
  let u; try { u = new URL(req.url, 'http://localhost'); } catch { return send(res, 400, 'text/plain', 'bad request'); }
  try {
    const asset = req.method === 'GET' && Object.hasOwn(ASSETS, u.pathname) && ASSETS[u.pathname];
    if (asset) return send(res, 200, asset.type, asset.body, asset.headers);
    if (u.pathname.startsWith('/admin/api/')) return await api(req, res, u.pathname, Object.fromEntries(u.searchParams), ip);
    send(res, 404, 'text/plain', 'not found');
  } catch (e) {
    console.error('[webadmin]', e && e.message);
    if (!res.headersSent) json(res, 500, { error: 'server error' });
  }
});
// Node's default stops any request after 5 minutes: too short for a large release over a slow link.
server.requestTimeout = 60 * 60 * 1000;

function cleanup() {
  webhooks.deliverDue().catch(() => {});
  // An exception in a timer ends the process. A busy or full database gets another try next time.
  try { webhooks.prune(); } catch (e) { console.error('[cleanup]', e && e.message); }
}

if (require.main === module) {
  db.open();
  setInterval(cleanup, 30_000).unref();
  server.listen(cfg.adminPort, cfg.adminHost, () => {
    console.log(`${cfg.BRAND} web admin on http://${cfg.adminHost}:${cfg.adminPort}  (localhost only - reach via tailnet or ssh -L)`);
    if (!auth.isSetUp()) console.log(`First visit: paste the admin token (${cfg.env('ADMIN_TOKEN', null) ? 'KEYSTAMP_ADMIN_TOKEN' : adminToken.tokenFile()}) and choose a password.`);
    console.log('Keep this port OFF `tailscale funnel`. Use `tailscale serve` or an SSH tunnel.');
  });
}

module.exports = { server, csv, cleanup };
