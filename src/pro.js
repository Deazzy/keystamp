'use strict';
// Keystamp Pro: a signed license file that unlocks the Pro parts of the admin panel
// (Stripe billing, the portal, Customers, Sales, Alerts; the code is in the add-on, see addon.js). Nothing phones home: the file is checked here, offline, against
// the public key below. Only the matching private key (kept by the seller, never in this repo)
// can make a file that passes.
//
// File format, one line, pasted into Settings > Keystamp Pro or saved where KEYSTAMP_PRO_LICENSE
// points:   KSPRO1.<base64url JSON payload>.<base64url Ed25519 signature of "KSPRO1.<payload part>">
// Payload:  { v: 1, id, name, email, issued, expires, features: ["pro"] }   (times in unix sec)
//
// When a Pro license expires, Pro turns off after a 14-day grace period: the Stripe webhook and
// portal answer 402 and the Pro pages lock. Nothing is deleted.
//
// Issue files with scripts/pro-issue.js, which signs through src/pro-sign.js. Make the signing key
// with scripts/pro-keygen.js.
const crypto = require('node:crypto');
const fs = require('node:fs');
const db = require('./db');

const PRO_PUBLIC_KEY = 'tbWhz5fDYj30g_wg0kDoyMXy9xfIIzpT7-hsbdKgKio';
const PREFIX = 'KSPRO1';
const GRACE_SEC = 14 * 86_400;

let trusted = keyFrom(PRO_PUBLIC_KEY);
function keyFrom(x) { return crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x }, format: 'jwk' }); }
// Tests sign with a throwaway key. (Anyone who can edit this code can unlock Pro anyway.)
function useTestKey(x) { trusted = keyFrom(x); cache = null; }

// Returns { ok: true, info } or { ok: false, reason } for a license text. Never throws.
function check(text, now = db.now()) {
  const t = String(text || '').trim().replaceAll(/\s+/g, '');
  const parts = t.split('.');
  if (parts.length !== 3 || parts[0] !== PREFIX) return { ok: false, reason: 'That is not a Keystamp Pro license. It should start with KSPRO1.' };
  let sig, info;
  try {
    sig = Buffer.from(parts[2], 'base64url');
    info = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch { return { ok: false, reason: 'The license text is damaged. Copy it again in one piece.' }; }
  if (!crypto.verify(null, Buffer.from(PREFIX + '.' + parts[1]), trusted, sig)) return { ok: false, reason: 'This license was not issued by Keystamp (the signature does not match).' };
  if (!info || info.v !== 1 || !Array.isArray(info.features) || !info.features.includes('pro')) return { ok: false, reason: 'This license does not include Pro.' };
  const expires = info.expires == null ? null : Number(info.expires);
  if (expires != null && now > expires + GRACE_SEC) return { ok: false, reason: 'This Pro license expired on ' + new Date(expires * 1000).toISOString().slice(0, 10) + '. Renew to unlock Pro again.', info };
  return { ok: true, info: { id: String(info.id || ''), name: String(info.name || ''), email: String(info.email || ''), issued: Number(info.issued) || null, expires, inGrace: expires != null && now > expires } };
}

function licenseText() {
  const saved = db.getSetting('pro_license', null);
  if (saved) return saved;
  const file = process.env.KEYSTAMP_PRO_LICENSE;
  if (file) { try { return fs.readFileSync(file, 'utf8'); } catch { return null; } }
  return null;
}

let cache = null; // { text, at, result }
function status() {
  const text = licenseText();
  const now = db.now();
  if (cache && cache.text === text && now - cache.at < 300) return cache.result;
  const result = text ? check(text, now) : { ok: false, reason: null };
  cache = { text, at: now, result };
  return result;
}
function isPro() { return status().ok; }

// Saves a license after checking it. Returns check()'s result.
function install(text) {
  const r = check(text);
  if (r.ok) { db.setSetting('pro_license', String(text).trim().replaceAll(/\s+/g, '')); cache = null; }
  return r;
}
function remove() { db.setSetting('pro_license', ''); cache = null; }

module.exports = { check, status, isPro, install, remove, useTestKey, PREFIX };
