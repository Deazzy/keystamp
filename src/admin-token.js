'use strict';
// The admin token: one shared secret that unlocks the web admin panel and the HTTP admin API.
// It lives in keys/admin_token.txt (created on first use) or the KEYSTAMP_ADMIN_TOKEN env var.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const cfg = require('./config');
const { writePrivate } = require('./crypto');

function tokenFile() { return path.join(cfg.keysDir, 'admin_token.txt'); }

function load() {
  const fromEnv = cfg.env('ADMIN_TOKEN', null);
  if (fromEnv) return String(fromEnv);
  try { return fs.readFileSync(tokenFile(), 'utf8').trim(); }
  catch (e) {
    // Only a missing file means "first run". Any other error (like a permissions problem) is
    // reported, instead of silently replacing your token with a new one.
    if (e.code !== 'ENOENT') throw e;
    return rotate();
  }
}

// True when KEYSTAMP_ADMIN_TOKEN (or its legacy name) is set: that value wins over the file, so
// rotating the file would not change the token that actually opens the admin API.
function fromEnv() { return !!cfg.env('ADMIN_TOKEN', null); }

function rotate() {
  const t = crypto.randomBytes(24).toString('base64url');
  fs.mkdirSync(cfg.keysDir, { recursive: true, mode: 0o700 });
  writePrivate(tokenFile(), t);
  return t;
}

// Constant-time compare, so an attacker can't learn the token one character at a time.
function matches(presented, token) {
  const a = Buffer.from(String(presented || ''));
  const b = Buffer.from(String(token || ''));
  return b.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
}

function fromRequest(req) {
  const m = /^Bearer (.+)$/.exec(req.headers['authorization'] || '');
  return m ? m[1] : null;
}

module.exports = { load, rotate, matches, fromRequest, tokenFile, fromEnv };
