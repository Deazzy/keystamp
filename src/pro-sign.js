'use strict';
// Signing Keystamp Pro licenses. The private key never belongs in git, in a log or on a public
// license server. Nothing here prints, returns or logs key material.
//
// Line format (checked by src/pro.js and the add-on):
//   KSPRO1.<base64url JSON payload>.<base64url Ed25519 signature of "KSPRO1.<payload part>">
// Payload: { v: 1, id, buyer, name, email, issued, expires, features: ["pro"], updatesUntil? }
//
// Self-contained (node:crypto and node:fs only) so it can be reused elsewhere.
const crypto = require('node:crypto');
const fs = require('node:fs');

const PREFIX = 'KSPRO1';
const DAY = 86_400;
const YEAR = 365 * DAY;
const WINDOW = 30 * DAY;
const MAX_TIME = 253_402_300_799; // end of year 9999
const BUYER_RE = /^[A-Za-z0-9_-]{4,64}$/;

class SignError extends Error {}

// Reads a PKCS8 PEM Ed25519 private key. With { strict: true } the file must
// be a regular file, not group/other readable, and owned by the running user. Fails closed.
function loadSigningKey(file, { strict = false } = {}) {
  if (!file) throw new SignError('no signing key path given');
  let st;
  try { st = fs.statSync(file); } catch { throw new SignError('signing key file not found'); }
  if (strict) {
    if (!st.isFile()) throw new SignError('signing key path is not a regular file');
    if (process.platform !== 'win32') {
      if ((st.mode & 0o077) !== 0) throw new SignError('signing key file must be mode 0600 (it is readable by other users)');
      if (typeof process.getuid === 'function' && st.uid !== process.getuid()) throw new SignError('signing key file must be owned by the service user');
    }
  }
  let key;
  try { key = crypto.createPrivateKey(fs.readFileSync(file)); } catch { throw new SignError('signing key file could not be read as a private key'); }
  if (key.asymmetricKeyType !== 'ed25519') throw new SignError('signing key is not an Ed25519 key');
  return key;
}

// The public key (base64url x) for a private key, so callers can compare with src/pro.js.
function publicKeyX(privateKey) { return crypto.createPublicKey(privateKey).export({ format: 'jwk' }).x; }

// Splits and decodes a license line. Returns { payload, body, sig } or null. Never throws.
function parseLine(text) {
  const t = String(text == null ? '' : text).trim().replaceAll(/\s+/g, '');
  if (t.length > 4096) return null;
  const parts = t.split('.');
  if (parts.length !== 3 || parts[0] !== PREFIX || !parts[1] || !parts[2]) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
    return { payload, body: PREFIX + '.' + parts[1], sig: Buffer.from(parts[2], 'base64url'), line: t };
  } catch { return null; }
}

// Returns the payload if the line was signed by this key (private or public KeyObject), else null.
function verifyLine(text, key) {
  const p = parseLine(text);
  if (!p) return null;
  const pub = key.type === 'private' ? crypto.createPublicKey(key) : key;
  let ok;
  try { ok = crypto.verify(null, Buffer.from(p.body), pub, p.sig); } catch { ok = false; }
  if (!ok || p.payload.v !== 1 || !Array.isArray(p.payload.features) || !p.payload.features.includes('pro')) return null;
  return p.payload;
}

// The Pro renewal rule, as the terms state it:
//   - the $49 renewal is open from 30 days before the year of updates ends until 30 days after;
//   - a renewal adds a year from the day the current year ENDS, not from the day of payment,
//     also when paying late inside the window;
//   - after the window it's the full Pro price, and that buys a year from the day of payment.
// Pure (the clock is passed in) so test/pro-renewal-test.js can model-check it.
// old: the payload of the buyer's current license. now: unix seconds of the payment.
// Returns { ok, updatesUntil, buyer, price: 'renewal' | 'full', reason }.
function renewal(old, now, { fullPrice = false } = {}) {
  const end = old && typeof old.updatesUntil === 'number' && Number.isFinite(old.updatesUntil) ? old.updatesUntil : null;
  if (end == null) return { ok: false, reason: 'That license has no year of updates to renew (lifetime or an old subscription license).' };
  const buyer = old.buyer != null ? String(old.buyer) : String(old.id || '');
  if (now >= end - WINDOW && now <= end + WINDOW) return { ok: true, price: 'renewal', buyer, updatesUntil: end + YEAR };
  if (now < end - WINDOW) return { ok: false, reason: `Too early: the renewal opens ${new Date((end - WINDOW) * 1000).toISOString().slice(0, 10)}.` };
  if (!fullPrice) return { ok: false, reason: 'The 30-day renewal window has passed: this is a full-price purchase. Pass --full-price if they paid it.' };
  return { ok: true, price: 'full', buyer, updatesUntil: now + YEAR };
}

// Signs a new license. now is passed in (unix seconds). Exactly one term:
//   updatesUntil (unix sec) | updatesDays | days (Pro turns off) | lifetime: true
// Returns { id, buyer, payload, line }. Throws SignError on bad input.
function issue(key, { email, name = '', buyer, now, updatesUntil, updatesDays, days, lifetime = false, id } = {}) {
  if (!key || key.type !== 'private') throw new SignError('issue needs the private signing key');
  if (!Number.isInteger(now) || now <= 0) throw new SignError('issue needs now (unix seconds)');
  const em = String(email == null ? '' : email).trim();
  if (!em || em.length > 254 || /[\s<>]/.test(em) || !em.includes('@')) throw new SignError('a valid buyer email is required');
  const nm = String(name == null ? '' : name).slice(0, 200);
  const terms = [updatesUntil != null, updatesDays != null, days != null, lifetime === true].filter(Boolean).length;
  if (terms > 1) throw new SignError('pick one of updatesUntil, updatesDays, days and lifetime');
  const lid = id || 'pro_' + crypto.randomBytes(6).toString('hex');
  if (!/^pro_[0-9a-f]{12}$/.test(lid)) throw new SignError('bad license id');
  const by = buyer || lid;
  if (!BUYER_RE.test(by)) throw new SignError('buyer must be 4 to 64 letters, digits, _ or -');
  let until = null;
  let expires = null;
  if (updatesUntil != null) {
    if (!Number.isInteger(updatesUntil) || updatesUntil <= now) throw new SignError('updatesUntil must be a whole unix time after now');
    until = updatesUntil;
  } else if (updatesDays != null) {
    if (!(Number(updatesDays) > 0)) throw new SignError('updatesDays must be a positive number of days');
    until = now + Math.round(Number(updatesDays) * DAY);
    if (until > MAX_TIME) throw new SignError('updatesDays is too large');
  } else if (!lifetime) {
    const d = days == null ? 365 : Number(days);
    if (!(d > 0)) throw new SignError('days must be a positive number');
    expires = now + Math.round(d * DAY);
    if (expires > MAX_TIME) throw new SignError('days is too large'); // Infinity would become null: a lifetime license
  }
  const payload = { v: 1, id: lid, buyer: by, name: nm, email: em, issued: now, expires, features: ['pro'] };
  // The add-on refuses versions released after updatesUntil (pro/lib/license.js). Without it,
  // the add-on falls back to expires.
  if (until != null) payload.updatesUntil = until;
  const body = PREFIX + '.' + Buffer.from(JSON.stringify(payload)).toString('base64url');
  const line = body + '.' + crypto.sign(null, Buffer.from(body), key).toString('base64url');
  return { id: lid, buyer: by, payload, line };
}

module.exports = { loadSigningKey, publicKeyX, parseLine, verifyLine, renewal, issue, SignError, PREFIX, DAY, YEAR, WINDOW };
