'use strict';
// More than one admin, and named API keys.
//
//   Users     the original single account stays the owner (keys/webadmin_auth.json, no migration).
//             Extra users live in admin_users with a role: owner (everything) or support (see
//             SUPPORT_ALLOWED: look things up, reset/release machines, notes, ban/unban
//             except a refund or chargeback ban, see admin-ops.js).
//   API keys  /v1/admin accepts the admin token or `ksk_<id>_<secret>`. Only SHA-256 of the secret
//             is stored; the key is shown once. scope `read` may only GET.
const crypto = require('node:crypto');
const db = require('./db');
const auth = require('./webadmin-auth');

const DDL = `
  CREATE TABLE IF NOT EXISTS admin_users (
    name TEXT PRIMARY KEY, role TEXT NOT NULL, pw_hash TEXT NOT NULL, totp_secret TEXT,
    created INTEGER NOT NULL, disabled INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS api_keys (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, hash TEXT NOT NULL, scope TEXT NOT NULL,
    created INTEGER NOT NULL, last_used INTEGER, revoked INTEGER NOT NULL DEFAULT 0
  );`;
let ready = null;
function h() { // the open database, with our tables made once per connection
  const c = db.open();
  if (ready !== c) { c.exec(DDL); ready = c; }
  return c;
}

class TeamError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

// Named users can only be support for now: they have no 2FA step, so a named owner would be a way
// around the owner's 2FA. The built-in owner account is the one full admin.
const ROLES = new Set(['support']);
const SCOPES = new Set(['full', 'read']);
// 'owner' is the built-in account (blank user name at sign-in), so nobody else can take it.
function cleanName(n) {
  n = String(n == null ? '' : n).trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9._-]{0,31}$/.test(n) || n === 'owner') throw new TeamError(400, 'Names use letters, digits, dot, dash and underscore (1-32 characters), and cannot be "owner".');
  return n;
}
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

// ---- users -----------------------------------------------------------------
const getUser = (name) => h().prepare('SELECT * FROM admin_users WHERE name = ?').get(String(name));
function listUsers() {
  return h().prepare('SELECT name, role, created, disabled FROM admin_users ORDER BY name').all().map((u) => ({ ...u, disabled: !!u.disabled }));
}
async function addUser(name, role, password) {
  name = cleanName(name);
  if (!ROLES.has(role)) throw new TeamError(400, 'Named users can only have the support role.');
  const generated = password == null || password === '';
  const pw = generated ? crypto.randomBytes(15).toString('base64url') : String(password);
  const problem = auth.passwordProblem(pw);
  if (problem) throw new TeamError(400, problem);
  const rec = JSON.stringify(await auth.hashPassword(pw));
  try { h().prepare('INSERT INTO admin_users (name, role, pw_hash, created) VALUES (?,?,?,?)').run(name, role, rec, db.now()); }
  catch (e) { if (/UNIQUE|PRIMARY/.test(e.message)) throw new TeamError(409, 'That user already exists.'); throw e; }
  db.log('admin_user_add', { detail: `${name} role=${role}` });
  return { name, role, password: generated ? pw : undefined };
}
function mustExist(name) { const u = getUser(String(name || '').trim().toLowerCase()); if (!u) throw new TeamError(404, 'No such user.'); return u; }
function setDisabled(name, on) {
  const u = mustExist(name);
  h().prepare('UPDATE admin_users SET disabled = ? WHERE name = ?').run(on ? 1 : 0, u.name);
  if (on) auth.destroyUserSessions(u.name);
  db.log(on ? 'admin_user_disable' : 'admin_user_enable', { detail: u.name });
}
function removeUser(name) {
  const u = mustExist(name);
  h().prepare('DELETE FROM admin_users WHERE name = ?').run(u.name);
  auth.destroyUserSessions(u.name);
  db.log('admin_user_remove', { detail: u.name });
}
async function resetPassword(name, password) {
  const u = mustExist(name);
  const generated = password == null || password === '';
  const pw = generated ? crypto.randomBytes(15).toString('base64url') : String(password);
  const problem = auth.passwordProblem(pw);
  if (problem) throw new TeamError(400, problem);
  h().prepare('UPDATE admin_users SET pw_hash = ? WHERE name = ?').run(JSON.stringify(await auth.hashPassword(pw)), u.name);
  auth.destroyUserSessions(u.name);
  db.log('admin_user_password', { detail: u.name });
  return generated ? pw : undefined;
}
// Sign-in check for a named user. Always runs a full scrypt, so timing doesn't reveal which
// names exist. Returns { role, stamp } or null. The stamp is of the record that was checked, so a
// password reset during the check ends the new session at once.
async function verifyUser(name, password) {
  let u = null;
  try { u = getUser(cleanName(name)); } catch { /* bad name: treated like an unknown one */ }
  const usable = u && !u.disabled && u.pw_hash;
  const ok = await auth.verifyPassword(password, usable ? JSON.parse(u.pw_hash) : null);
  return ok && usable ? { role: u.role, stamp: stampOf(u) } : null;
}
// The role a live session has right now. A user disabled or deleted (even by the CLI, in another
// process) loses access on the next request.
function liveRole(sess) {
  if (!sess.user || sess.user === 'owner') return 'owner';
  const u = getUser(sess.user);
  return u && !u.disabled && stampOf(u) === sess.stamp ? u.role : null;
}
// Changes when the password is reset or the user is removed and re-added (also from the CLI, in
// another process), so sessions from before that end on their next request.
const stampOf = (u) => sha(`${u.created}\0${u.pw_hash}`);
const sessionStamp = (name) => { const u = getUser(name); return u ? stampOf(u) : null; };

// ---- what support may do ---------------------------------------------------
// Deny by default: a route that is not listed here is closed to support (new routes included).
const SUPPORT_ALLOWED = new Set([
  'GET /admin/api/overview', 'GET /admin/api/keys', 'GET /admin/api/catalog', 'GET /admin/api/key',
  'GET /admin/api/export', 'GET /admin/api/blocklist', 'GET /admin/api/logs', 'GET /admin/api/activity',
  'POST /admin/api/ban', 'POST /admin/api/reset', 'POST /admin/api/release', 'POST /admin/api/note',
]);
const allowedFor = (role, method, pathname) => role === 'owner' || SUPPORT_ALLOWED.has(`${method} ${pathname}`);

// ---- API keys --------------------------------------------------------------
function createApiKey(name, scope) {
  name = cleanName(name);
  if (!SCOPES.has(scope)) throw new TeamError(400, 'Scope must be full or read.');
  const id = crypto.randomBytes(6).toString('hex'), secret = crypto.randomBytes(24).toString('base64url');
  h().prepare('INSERT INTO api_keys (id, name, hash, scope, created) VALUES (?,?,?,?,?)').run(id, name, sha(secret), scope, db.now());
  db.log('admin_apikey_create', { detail: `${id} ${name} ${scope}` });
  return { id, name, scope, token: `ksk_${id}_${secret}` };
}
function listApiKeys() {
  return h().prepare('SELECT id, name, scope, created, last_used, revoked FROM api_keys ORDER BY created DESC, id').all().map((k) => ({ ...k, revoked: !!k.revoked }));
}
function revokeApiKey(id) {
  const r = h().prepare('UPDATE api_keys SET revoked = 1 WHERE id = ? AND revoked = 0').run(String(id));
  if (!r.changes) throw new TeamError(404, 'No such active API key.');
  db.log('admin_apikey_revoke', { detail: String(id) });
}
const DUMMY_HASH = Buffer.alloc(32);
// { name, scope } for a valid, unrevoked key; otherwise null. Compares in constant time and
// does the same work for unknown ids.
function apiKeyAuth(token) {
  const m = /^ksk_([0-9a-f]{12})_([A-Za-z0-9_-]{32})$/.exec(String(token || ''));
  if (!m) return null;
  const row = h().prepare('SELECT * FROM api_keys WHERE id = ?').get(m[1]);
  const want = row ? Buffer.from(row.hash, 'hex') : DUMMY_HASH;
  const ok = crypto.timingSafeEqual(Buffer.from(sha(m[2]), 'hex'), want) && !!row && !row.revoked;
  if (!ok) return null;
  h().prepare('UPDATE api_keys SET last_used = ? WHERE id = ?').run(db.now(), row.id);
  return { name: row.name, scope: row.scope };
}

// ---- panel routes (owner only: the allow-list keeps support out) ------------
// Returns [status, body], or false when ctx.recheck() already answered (wrong password).
async function webRoute(method, pathname, body, ctx) {
  try {
    if (method === 'GET' && pathname === '/admin/api/team/users') return [200, { users: listUsers() }];
    if (method === 'GET' && pathname === '/admin/api/team/apikeys') return [200, { keys: listApiKeys() }];
    if (method !== 'POST') return [404, { error: 'not found' }];
    // Anything that hands out access or credentials needs the owner's password again.
    const gated = ['/admin/api/team/user-add', '/admin/api/team/user-password', '/admin/api/team/apikey-add'];
    const enabling = pathname === '/admin/api/team/user-disable' && !body.on;
    if ((gated.includes(pathname) || enabling) && !(await ctx.recheck())) return false;
    switch (pathname) {
      case '/admin/api/team/user-add': return [200, await addUser(body.name, body.role || 'support', body.newPassword)];
      case '/admin/api/team/user-password': return [200, { password: await resetPassword(body.name, body.newPassword) }];
      case '/admin/api/team/user-disable': setDisabled(body.name, !!body.on); return [200, { ok: true }];
      case '/admin/api/team/user-remove': removeUser(body.name); return [200, { ok: true }];
      case '/admin/api/team/apikey-add': return [200, createApiKey(body.name, body.scope || 'full')];
      case '/admin/api/team/apikey-revoke': revokeApiKey(body.id); return [200, { ok: true }];
    }
    return [404, { error: 'not found' }];
  } catch (e) {
    if (e instanceof TeamError) return [e.status, { error: e.message }];
    throw e;
  }
}

module.exports = { TeamError, ROLES, cleanName, addUser, listUsers, getUser, setDisabled, removeUser, resetPassword, verifyUser,
  liveRole, sessionStamp, allowedFor, createApiKey, listApiKeys, revokeApiKey, apiKeyAuth, webRoute };
