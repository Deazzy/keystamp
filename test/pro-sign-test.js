'use strict';
// The shared Pro signer (src/pro-sign.js): what it signs passes src/pro.js, and it refuses
// tampered lines, other keys, loose key files and bad input. Never prints key material.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
require('./_tmpenv');
const sign = require('../src/pro-sign');
const pro = require('../src/pro');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pro-sign-'));
let n = 0;
const t = (name, fn) => { fn(); n++; };
try {
  const kp = crypto.generateKeyPairSync('ed25519');
  const keyFile = path.join(dir, 'k');
  fs.writeFileSync(keyFile, kp.privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 });
  const key = sign.loadSigningKey(keyFile, { strict: true });
  pro.useTestKey(sign.publicKeyX(key));
  const now = 1_800_000_000;

  t('a year-of-updates license passes the core check', () => {
    const r = sign.issue(key, { email: 'a@example.com', name: 'A', now, updatesDays: 365 });
    const c = pro.check(r.line, now);
    assert.equal(c.ok, true);
    assert.equal(r.payload.expires, null);
    assert.equal(r.payload.updatesUntil, now + 365 * 86_400);
    assert.equal(r.buyer, r.id);
    assert.deepEqual(sign.verifyLine(r.line, key), r.payload);
  });
  t('a renewal keeps the buyer and an exact end date', () => {
    const r = sign.issue(key, { email: 'a@example.com', buyer: 'pro_aaaaaaaaaaaa', now, updatesUntil: now + 400 * 86_400 });
    assert.equal(r.payload.buyer, 'pro_aaaaaaaaaaaa');
    assert.equal(r.payload.updatesUntil, now + 400 * 86_400);
  });
  t('a tampered payload is refused', () => {
    const r = sign.issue(key, { email: 'a@example.com', now, updatesDays: 365 });
    const parts = r.line.split('.');
    const forged = parts[0] + '.' + Buffer.from(JSON.stringify({ ...r.payload, updatesUntil: now + 9e8 })).toString('base64url') + '.' + parts[2];
    assert.equal(sign.verifyLine(forged, key), null);
    assert.equal(pro.check(forged, now).ok, false);
  });
  t('a line from another key is refused', () => {
    const other = crypto.generateKeyPairSync('ed25519').privateKey;
    const r = sign.issue(other, { email: 'a@example.com', now, updatesDays: 365 });
    assert.equal(sign.verifyLine(r.line, key), null);
  });
  t('junk never throws', () => {
    for (const j of [null, undefined, '', 'KSPRO1', 'KSPRO1..', 'KSPRO1.e30.', 'KSPRO1.W10.AA', 'x'.repeat(5000), 42, {}]) assert.equal(sign.verifyLine(j, key), null);
  });
  t('bad input is refused', () => {
    const bad = [
      { now, updatesDays: 365 },
      { email: 'no-at-sign', now, updatesDays: 365 },
      { email: 'a@example.com <x@y>', now, updatesDays: 365 },
      { email: 'a@example.com', updatesDays: 365 },
      { email: 'a@example.com', now, updatesDays: 0 },
      { email: 'a@example.com', now, updatesUntil: now - 1 },
      { email: 'a@example.com', now, updatesDays: 365, lifetime: true },
      { email: 'a@example.com', now, buyer: 'x', updatesDays: 365 },
      { email: 'a@example.com', now, buyer: '../../etc', updatesDays: 365 },
    ];
    for (const b of bad) assert.throws(() => sign.issue(key, b), sign.SignError, JSON.stringify(b));
    assert.throws(() => sign.issue(crypto.createPublicKey(key), { email: 'a@example.com', now, updatesDays: 1 }), sign.SignError);
  });
  t('strict mode refuses a key file others can read', () => {
    if (process.platform === 'win32') return;
    const loose = path.join(dir, 'loose');
    fs.writeFileSync(loose, kp.privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o644 });
    fs.chmodSync(loose, 0o644);
    assert.throws(() => sign.loadSigningKey(loose, { strict: true }), /0600/);
    assert.ok(sign.loadSigningKey(loose));
  });
  t('missing, wrong-type and non-key files fail closed without echoing contents', () => {
    assert.throws(() => sign.loadSigningKey(''), sign.SignError);
    assert.throws(() => sign.loadSigningKey(path.join(dir, 'nope')), sign.SignError);
    const junk = path.join(dir, 'junk');
    fs.writeFileSync(junk, 'SECRET-LOOKING-TEXT', { mode: 0o600 });
    assert.throws(() => sign.loadSigningKey(junk), (e) => e instanceof sign.SignError && !e.message.includes('SECRET'));
    const rsa = path.join(dir, 'rsa');
    fs.writeFileSync(rsa, crypto.generateKeyPairSync('rsa', { modulusLength: 1024 }).privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 });
    assert.throws(() => sign.loadSigningKey(rsa), /Ed25519/);
  });
} finally { fs.rmSync(dir, { recursive: true, force: true }); }
console.log(`pro signer: ${n} checks passed`);
