'use strict';
// Sign-in for the web admin panel (bin/webadmin.js).
//
//   - One admin account: a password (scrypt, per-install salt) and optional TOTP 2FA.
//   - First run: the panel asks for the admin token (keys/admin_token.txt) once, to prove you own
//     the server, then you choose a password. After that the token no longer opens the panel.
//   - Sessions live in memory: random 256-bit id in an HttpOnly, SameSite=Strict cookie, stored
//     server-side only as a SHA-256 hash. 30 min idle timeout, 12 h absolute limit.
//   - Every state-changing request needs the session's CSRF token in X-CSRF-Token and, when the
//     browser sends one, an Origin that matches the Host.
//   - Failed sign-ins are throttled per address (IPv6: per /64; 5 tries, then a lockout that doubles each time)
//     and globally (40 failures in 15 min pauses all sign-ins for 15 min).
//
// Credentials are kept in keys/webadmin_auth.json (mode 0600). Locked out or lost your 2FA device?
//   node bin/webadmin.js --reset-2fa        turn 2FA off
//   node bin/webadmin.js --reset-password   forget the password; the next visit runs setup again

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const cfg = require('./config');
const { ipKey } = require('./db');

const IDLE_MS = 30 * 60 * 1000;
const ABSOLUTE_MS = 12 * 60 * 60 * 1000;
const MIN_PASSWORD = 12;
const SCRYPT = { N: 1 << 15, r: 8, p: 1, keylen: 64 };

function authFile() { return path.join(cfg.keysDir, 'webadmin_auth.json'); }

// ---- credential store ------------------------------------------------------
function loadStore() {
  let text;
  // Only a missing file means "not set up yet". Any other error is thrown, so a file that can't be
  // read never looks like "no password and no 2FA".
  try { text = fs.readFileSync(authFile(), 'utf8'); } catch (e) { if (e.code === 'ENOENT') return {}; throw e; }
  return JSON.parse(text);
}
function saveStore(s) {
  fs.mkdirSync(cfg.keysDir, { recursive: true });
  const tmp = authFile() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(s, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, authFile());
}
function isSetUp() { return !!(loadStore().password); }
function totpEnabled() { return !!(loadStore().totp && loadStore().totp.secret); }

function scrypt(password, salt, p = SCRYPT) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(String(password).normalize('NFKC'), salt, p.keylen, { N: p.N, r: p.r, p: p.p, maxmem: 128 * p.N * p.r * 2 },
      (err, key) => (err ? reject(err) : resolve(key)));
  });
}
async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = await scrypt(password, salt);
  return { alg: 'scrypt', N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, keylen: SCRYPT.keylen,
           salt: salt.toString('base64'), hash: hash.toString('base64') };
}
// Runs a full scrypt even when no password is set, so timing says nothing about the account.
const DUMMY = { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, keylen: SCRYPT.keylen, salt: crypto.randomBytes(16).toString('base64'), hash: crypto.randomBytes(64).toString('base64') };
async function verifyPassword(password, stored = loadStore().password) { // stored: another user's record
  const rec = stored || DUMMY;
  const got = await scrypt(password, Buffer.from(rec.salt, 'base64'), rec);
  const want = Buffer.from(rec.hash, 'base64');
  return rec !== DUMMY && got.length === want.length && crypto.timingSafeEqual(got, want);
}
function passwordProblem(pw) {
  pw = String(pw || '');
  if (pw.length < MIN_PASSWORD) return `Use at least ${MIN_PASSWORD} characters.`;
  if (pw.length > 256) return 'That password is too long.';
  if (/^(.)\1+$/.test(pw)) return 'Pick something less repetitive.';
  return null;
}
// Hash first, then read the latest store and save it with no await in between, so a 2FA change
// made while scrypt was running is kept. Any half-finished sign-in (password done, 2FA pending)
// was proved with the old password, so it is cancelled.
async function setPassword(pw) {
  const rec = await hashPassword(pw);
  const s = loadStore();
  s.password = rec;
  s.passwordChanged = Date.now();
  saveStore(s);
  tickets.clear();
}
// Identifies the current password record. A sign-in ticket remembers the value from before the
// password was checked and is refused if the password has changed since.
function credentialGen() { const p = loadStore().password; return p ? p.hash : null; }

// ---- TOTP (RFC 6238: SHA-1, 6 digits, 30 s) ---------------------------------
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function b32encode(buf) {
  let bits = 0, val = 0, out = '';
  for (const b of buf) { val = (val << 8) | b; bits += 8; while (bits >= 5) { out += B32[(val >>> (bits - 5)) & 31]; bits -= 5; } }
  if (bits > 0) out += B32[(val << (5 - bits)) & 31];
  return out;
}
function b32decode(s) {
  s = String(s).toUpperCase().replaceAll(/[^A-Z2-7]/g, '');
  let bits = 0, val = 0; const out = [];
  for (const c of s) { val = (val << 5) | B32.indexOf(c); bits += 5; if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; } }
  return Buffer.from(out);
}
function hotp(secret, counter) {
  const msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac('sha1', secret).update(msg).digest();
  const o = h.at(-1) & 15;
  return String((h.readUInt32BE(o) & 0x7f_ff_ff_ff) % 1e6).padStart(6, '0');
}
// Returns the matching time step (so it can't be replayed), or -1.
function checkTotp(secretB32, code, lastStep = -1, nowMs = Date.now()) {
  code = String(code || '').replaceAll(/\s/g, '');
  if (!/^\d{6}$/.test(code)) return -1;
  const secret = b32decode(secretB32), step = Math.floor(nowMs / 30_000);
  for (const d of [0, -1, 1]) {
    const s = step + d;
    if (s <= lastStep) continue;
    const want = Buffer.from(hotp(secret, s));
    if (crypto.timingSafeEqual(want, Buffer.from(code))) return s;
  }
  return -1;
}
function newTotpSecret() { return b32encode(crypto.randomBytes(20)); }
function otpauthUri(secret) {
  const label = encodeURIComponent(`${cfg.BRAND}:admin`);
  return `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(cfg.BRAND)}&algorithm=SHA1&digits=6&period=30`;
}
// Verifies a code against the saved secret and records the step so the same code can't be reused.
function useTotp(code) {
  const s = loadStore();
  if (!s.totp || !s.totp.secret) return false;
  const step = checkTotp(s.totp.secret, code, s.totp.lastStep ?? -1);
  if (step < 0) return false;
  s.totp.lastStep = step; saveStore(s);
  return true;
}
function enableTotp(secret, code) {
  const step = checkTotp(secret, code);
  if (step < 0) return false;
  const s = loadStore();
  // Replacing a working factor must go through "turn 2FA off" (password + current code) first.
  if (s.totp && s.totp.secret) return false;
  s.totp = { secret, lastStep: step, enabled: Date.now() };
  saveStore(s);
  return true;
}
function disableTotp() { const s = loadStore(); delete s.totp; saveStore(s); }

// ---- sessions --------------------------------------------------------------
const sessions = new Map(); // sha256(id) -> session
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

// The store's session epoch. The CLI recovery commands change it, so sessions held by a running
// panel (a different process) end at their next request after a password or 2FA reset.
function sessionEpoch() { return loadStore().sessionEpoch || null; }

function createSession(meta = {}) {
  const id = crypto.randomBytes(32).toString('base64url');
  const t = Date.now();
  const sess = { idHash: sha(id), created: t, seen: t, csrf: crypto.randomBytes(24).toString('base64url'),
                 ip: meta.ip || '', ua: String(meta.ua || '').slice(0, 160), epoch: sessionEpoch(),
                 user: meta.user || 'owner' }; // 'owner' = the built-in account; others are rows in admin_users
  sessions.set(sess.idHash, sess);
  return { id, sess };
}
function sweep() {
  const t = Date.now();
  for (const [k, s] of sessions) if (t - s.seen > IDLE_MS || t - s.created > ABSOLUTE_MS) sessions.delete(k);
  // Also forget expired 2FA tickets, and sign-in records for addresses that have been quiet for a
  // day (kept that long so repeat lockouts still get longer), so these maps can't grow forever.
  for (const [id, tk] of tickets) if (tk.exp < t) tickets.delete(id);
  for (const [ip, st] of ipState) if (!st.fails.some((x) => t - x < WINDOW_MS) && st.lockedUntil < t - 24 * 60 * 60 * 1000) ipState.delete(ip);
}
function getSession(id, { touch = true } = {}) {
  if (!id) return null;
  sweep();
  const key = sha(id);
  const s = sessions.get(key);
  if (!s) return null;
  if (s.epoch !== sessionEpoch()) { sessions.delete(key); return null; }
  if (touch) s.seen = Date.now();
  return s;
}
function destroySession(id) { if (id) sessions.delete(sha(id)); }
function destroyAllSessions(exceptHash = null) {
  for (const k of [...sessions.keys()]) if (k !== exceptHash) sessions.delete(k);
}
function destroyUserSessions(name) {
  for (const [k, s] of sessions) if (s.user === name) sessions.delete(k);
}
function listSessions() { sweep(); return [...sessions.values()]; }

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}
const COOKIE = 'ks_admin';
function isHttps(req) {
  return cfg.env('ADMIN_SECURE_COOKIE', '0') === '1' || String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
}
function sessionCookie(req, id) {
  return `${COOKIE}=${id}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${ABSOLUTE_MS / 1000}${isHttps(req) ? '; Secure' : ''}`;
}
function clearCookie(req) {
  return `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${isHttps(req) ? '; Secure' : ''}`;
}
function sessionIdFrom(req) { return parseCookies(req.headers.cookie)[COOKIE] || null; }

function csrfOk(req, sess) {
  const got = Buffer.from(String(req.headers['x-csrf-token'] || ''));
  const want = Buffer.from(sess.csrf);
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}
// Browsers always send Origin on cross-site POSTs; refuse any that don't match where we're served.
function originOk(req) {
  const origin = req.headers.origin;
  if (!origin || origin === 'null') return !origin; // no header = same-origin fetch or a CLI tool
  try { return new URL(origin).host === req.headers.host; } catch { return false; }
}

// ---- sign-in throttling ----------------------------------------------------
const WINDOW_MS = 15 * 60 * 1000;
const PER_IP = 5;
const GLOBAL = 40;
// One IPv6 visitor owns a whole /64, so counting full addresses would hand out a fresh limit for
// each one. Tailscale is the exception: it gives each device one fixed address, and many devices
// share a /64, so those are counted one by one. Loopback stays one address for everybody behind it.
const visitor = (ip) => (/^fd7a:115c:a1e0:/i.test(ip) ? ip : ipKey(ip));
const ipState = new Map(); // visitor -> { fails: [ts], lockedUntil, lockouts }
let globalFails = [];
let globalLockedUntil = 0;

function throttleState(ip) {
  ip = visitor(ip);
  const t = Date.now();
  const st = ipState.get(ip) || { fails: [], lockedUntil: 0, lockouts: 0 };
  st.fails = st.fails.filter((x) => t - x < WINDOW_MS);
  ipState.set(ip, st);
  globalFails = globalFails.filter((x) => t - x < WINDOW_MS);
  const until = Math.max(st.lockedUntil, globalLockedUntil);
  return { locked: until > t, retryAfter: Math.max(0, Math.ceil((until - t) / 1000)) };
}
// Password checks still running count against the limits too, so a burst of parallel requests
// can't each test a password before the first failures are recorded. Every reserve() must be
// paired with release() (use try/finally).
const pending = new Map(); // visitor -> number of checks in flight
let pendingAll = 0;
function reserve(ip) {
  ip = visitor(ip);
  const st = ipState.get(ip) || { fails: [] };
  const mine = pending.get(ip) || 0;
  if (st.fails.length + mine >= PER_IP || globalFails.length + pendingAll >= GLOBAL) return false;
  pending.set(ip, mine + 1); pendingAll += 1;
  return true;
}
function release(ip) {
  ip = visitor(ip);
  const mine = pending.get(ip) || 0;
  if (mine <= 1) pending.delete(ip); else pending.set(ip, mine - 1);
  if (mine > 0) pendingAll -= 1;
}
// Returns true when this failure just triggered a lockout.
function noteFail(ip) {
  ip = visitor(ip);
  const t = Date.now();
  const st = ipState.get(ip) || { fails: [], lockedUntil: 0, lockouts: 0 };
  st.fails.push(t); globalFails.push(t);
  let locked = false;
  if (st.fails.length >= PER_IP) {
    st.lockouts += 1;
    st.lockedUntil = t + Math.min(60 * 1000 * Math.pow(2, st.lockouts + 1), 4 * 60 * 60 * 1000); // 4m, 8m, 16m … 4h
    st.fails = [];
    locked = true;
  }
  if (globalFails.length >= GLOBAL) { globalLockedUntil = t + WINDOW_MS; globalFails = []; locked = true; }
  ipState.set(ip, st);
  return locked;
}
function noteSuccess(ip) { ipState.delete(visitor(ip)); }
function failsLeft(ip) { const st = ipState.get(visitor(ip)); return PER_IP - (st ? st.fails.length : 0); }

// Two-step sign-in: password first, then a short-lived ticket for the 2FA code.
const tickets = new Map();
const TICKET_TRIES = 3;
// `gen` is credentialGen() read BEFORE the password was verified, so a check of the old password
// that finishes after a password change can't produce a ticket that is still valid.
function issueTicket(ip, gen) {
  if (gen == null || gen !== credentialGen()) return null;
  const id = crypto.randomBytes(24).toString('base64url');
  tickets.set(id, { id, ip, gen, exp: Date.now() + 5 * 60 * 1000, tries: 0 });
  return id;
}
// Only a plain string is accepted, and the record carries its own id, so lookup and deletion
// always use the same key.
function takeTicket(id, ip) {
  if (typeof id !== 'string' || !id) return null;
  const t = tickets.get(id);
  if (!t) return null;
  if (t.exp < Date.now() || t.ip !== ip || t.tries >= TICKET_TRIES || t.gen !== credentialGen()) { tickets.delete(id); return null; }
  return t;
}
function dropTicket(t) { if (t && typeof t.id === 'string') tickets.delete(t.id); }

// ---- CLI recovery ----------------------------------------------------------
// Both also change the session epoch, which signs out every web admin session, including those
// held by a panel that is still running.
const newEpoch = () => crypto.randomBytes(12).toString('base64url');
function resetTwoFactor() { const s = loadStore(); const had = !!s.totp; delete s.totp; s.sessionEpoch = newEpoch(); saveStore(s); return had; }
// Starts over from an empty record if the file is damaged: this is the way back in.
function resetPassword() { let s = {}; try { s = loadStore(); } catch { /* damaged */ } delete s.password; delete s.totp; s.sessionEpoch = newEpoch(); saveStore(s); tickets.clear(); }

module.exports = {
  IDLE_MS, ABSOLUTE_MS, MIN_PASSWORD, authFile,
  isSetUp, totpEnabled, verifyPassword, passwordProblem, setPassword,
  newTotpSecret, otpauthUri, checkTotp, useTotp, enableTotp, disableTotp, hotp, b32decode,
  hashPassword, createSession, getSession, destroySession, destroyAllSessions, destroyUserSessions, listSessions,
  sessionCookie, clearCookie, sessionIdFrom, csrfOk, originOk,
  throttleState, noteFail, noteSuccess, failsLeft, reserve, release, credentialGen,
  issueTicket, takeTicket, dropTicket, TICKET_TRIES,
  resetTwoFactor, resetPassword, loadStore,
};
