'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const cfg = require('./config');

// Every product (app being licensed) has its own key material:
//   server_ed25519.pem  private signing key - never leaves the server
//   client_public.bin   32-byte public key  - baked into that app
//   app_secret.bin      32-byte secret K    - handed out only on a valid license
// Separate keys per product means a leak in one app can never forge replies for another.
//
// A product object only needs { id, keys_dir, seal_magic, text_hash? }. The original product
// from a single-app install has keys_dir '' (its files sit directly in keys/).

const DEFAULT_SEAL_MAGIC = 'KEYSTAMP-SEAL-v1';
const LEGACY_SEAL_MAGIC = 'UNITY-SEAL-v1';

function keysDirFor(product) {
  return product && product.keys_dir ? path.join(cfg.keysDir, product.keys_dir) : cfg.keysDir;
}

function paths(product) {
  const dir = keysDirFor(product);
  return {
    dir,
    priv:     path.join(dir, 'server_ed25519.pem'),
    pubRaw:   path.join(dir, 'client_public.bin'),
    secret:   path.join(dir, 'app_secret.bin'),
    textHash: path.join(dir, 'text_hash.txt'),
  };
}

function sha256(...bufs) {
  const h = crypto.createHash('sha256');
  for (const b of bufs) h.update(b);
  return h.digest();
}

// ---- key material ----------------------------------------------------------

function keysExist(product) {
  const p = paths(product);
  return fs.existsSync(p.priv) && fs.existsSync(p.secret);
}

function genKeys(product, force = false) {
  const p = paths(product);
  fs.mkdirSync(p.dir, { recursive: true, mode: 0o700 });
  privateDir(cfg.keysDir);
  privateDir(p.dir);
  if (!force && keysExist(product)) {
    throw new Error('keys already exist - refusing to overwrite (pass --force to replace them; this invalidates every client build of this product)');
  }
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  // An Ed25519 SPKI DER ends with the 32-byte raw public key.
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const rawPub = spki.subarray(spki.length - 32);
  const secret = crypto.randomBytes(32);

  fs.writeFileSync(p.priv, privPem, { mode: 0o600 });
  fs.writeFileSync(p.pubRaw, rawPub);
  fs.writeFileSync(p.secret, secret, { mode: 0o600 });
  _cache.delete(p.priv);
  emitPublicHeader(product, rawPub);
  return { rawPub, secret };
}

// keys/ holds signing keys, secrets and the admin token: owner-only. No-op on Windows.
function privateDir(dir) {
  try { fs.chmodSync(dir, 0o700); } catch { /* unsupported FS */ }
}

const _cache = new Map(); // private key file -> KeyObject
function privateKey(product) {
  const file = paths(product).priv;
  if (!_cache.has(file)) _cache.set(file, crypto.createPrivateKey(fs.readFileSync(file)));
  return _cache.get(file);
}

function loadSecret(product) {
  return fs.readFileSync(paths(product).secret);
}

function rotateSecret(product) {
  const K = crypto.randomBytes(32);
  fs.writeFileSync(paths(product).secret, K, { mode: 0o600 });
  return K;
}

function loadPublicRaw(product) {
  return fs.readFileSync(paths(product).pubRaw);
}

// Optional, Windows-only extra: the expected SHA-256 of the client's .text section, used by the
// heartbeat self-integrity proof. Recorded with `measure`. If absent, the check is skipped.
function loadTextHash(product) {
  if (product && !product.keys_dir) {
    const e = cfg.env('TEXT_HASH', null); // legacy env override for the original product
    if (e) return String(e).trim().toLowerCase();
  }
  try { return fs.readFileSync(paths(product).textHash, 'utf8').trim().toLowerCase() || null; } catch { return null; }
}

function saveTextHash(product, hex) {
  fs.writeFileSync(paths(product).textHash, hex);
  return paths(product).textHash;
}

// ---- signing (live responses) ----------------------------------------------

// Signs the exact UTF-8 bytes of `dataStr`. The client verifies over the same
// bytes, so there is no canonicalization to disagree about.
function sign(product, dataStr) {
  return crypto.sign(null, Buffer.from(dataStr, 'utf8'), privateKey(product));
}

const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex'); // Ed25519 SPKI header
function publicKeyFromRaw(raw) {
  return crypto.createPublicKey({ key: Buffer.concat([SPKI_PREFIX, raw]), format: 'der', type: 'spki' });
}

function verify(product, dataStr, sigB64) {
  return crypto.verify(null, Buffer.from(dataStr, 'utf8'), publicKeyFromRaw(loadPublicRaw(product)), Buffer.from(sigB64, 'base64'));
}

// ---- the server-gated secret: seal a blob under K --------------------------
// Keystream block i  = SHA256( K || nonce || LE32(i) )
// C                  = P XOR keystream
// tag                = SHA256( MAGIC || K || nonce || P )
// Only SHA-256 + XOR, so a C client can reproduce it with nothing but a SHA-256 function.
function keystream(K, nonce, len) {
  const ks = Buffer.alloc(Math.ceil(len / 32) * 32 || 32);
  for (let i = 0; i * 32 < len; i++) {
    const ctr = Buffer.alloc(4);
    ctr.writeUInt32LE(i, 0);
    sha256(K, nonce, ctr).copy(ks, i * 32);
  }
  return ks;
}

function sealWith(K, magic, plaintext) {
  const nonce = crypto.randomBytes(16);
  const ks = keystream(K, nonce, plaintext.length);
  const C = Buffer.alloc(plaintext.length);
  for (let i = 0; i < plaintext.length; i++) C[i] = plaintext[i] ^ ks[i];
  const tag = sha256(Buffer.from(magic), K, nonce, plaintext);
  return { nonce, ciphertext: C, tag };
}

// sealWith always makes a 16-byte nonce. Anything else is refused before any work is done: the
// tag covers nonce||plaintext with no length marker, so a longer nonce could swallow plaintext
// bytes and still pass. (The seal format itself is frozen until the /v1 rebuild.)
const SEAL_NONCE_LEN = 16;
function unsealWith(K, magic, nonce, C, tag) {
  if (!Buffer.isBuffer(nonce) || nonce.length !== SEAL_NONCE_LEN) return null;
  const ks = keystream(K, nonce, C.length);
  const P = Buffer.alloc(C.length);
  for (let i = 0; i < C.length; i++) P[i] = C[i] ^ ks[i];
  const expect = sha256(Buffer.from(magic), K, nonce, P);
  if (expect.length !== tag.length || !crypto.timingSafeEqual(expect, tag)) return null;
  return P;
}

function seal(product, plaintext) {
  return sealWith(loadSecret(product), product.seal_magic || DEFAULT_SEAL_MAGIC, plaintext);
}
function unseal(product, nonce, C, tag) {
  return unsealWith(loadSecret(product), product.seal_magic || DEFAULT_SEAL_MAGIC, nonce, C, tag);
}

// ---- C header emitters -----------------------------------------------------
// File and symbol names come from the product id: product "myapp" -> myapp_pubkey.h with
// MYAPP_SERVER_PUBKEY. (An upgraded single-app install keeps the names it was built with.)

function cName(product) { return String(product.id).replaceAll(/[^a-zA-Z0-9_]/g, '_'); }

function cArray(name, buf) {
  const bytes = [...buf].map((b) => '0x' + b.toString(16).padStart(2, '0'));
  const lines = [];
  for (let i = 0; i < bytes.length; i += 12) lines.push('    ' + bytes.slice(i, i + 12).join(', '));
  return `static const unsigned char ${name}[${buf.length}] = {\n${lines.join(',\n')}\n};`;
}

function emitPublicHeader(product, rawPub = loadPublicRaw(product)) {
  fs.mkdirSync(cfg.clientOutDir, { recursive: true });
  const n = cName(product);
  const out = path.join(cfg.clientOutDir, `${n.toLowerCase()}_pubkey.h`);
  const body =
`// GENERATED by ${cfg.BRAND} for product "${product.id}". Do not edit.
// The server's Ed25519 public key. The client verifies every signed response
// against this; the matching private key never leaves the server.
#pragma once
${cArray(`${n.toUpperCase()}_SERVER_PUBKEY`, rawPub)}
`;
  fs.writeFileSync(out, body);
  return out;
}

function emitSealedHeader(product, plaintext) {
  const { nonce, ciphertext, tag } = seal(product, plaintext);
  fs.mkdirSync(cfg.clientOutDir, { recursive: true });
  const N = cName(product).toUpperCase();
  const out = path.join(cfg.clientOutDir, `${cName(product).toLowerCase()}_sealed.h`);
  const body =
`// GENERATED by ${cfg.BRAND} for product "${product.id}". Do not edit.
// A blob sealed under the server-gated secret K. The client can only recover
// the plaintext after a valid license check hands it K. Without K it stays
// locked, so patching out the license check is not enough to run.
// Seal tag magic: "${product.seal_magic || DEFAULT_SEAL_MAGIC}"
#pragma once
#define ${N}_SEALED_LEN ${plaintext.length}
${cArray(`${N}_SEALED_NONCE`, nonce)}
${cArray(`${N}_SEALED_DATA`, ciphertext)}
${cArray(`${N}_SEALED_TAG`, tag)}
`;
  fs.writeFileSync(out, body);
  return out;
}

module.exports = {
  DEFAULT_SEAL_MAGIC, LEGACY_SEAL_MAGIC,
  paths, keysDirFor, keysExist, genKeys, privateKey, loadSecret, rotateSecret, loadPublicRaw,
  loadTextHash, saveTextHash,
  sign, verify, publicKeyFromRaw, seal, unseal, sealWith, unsealWith, sha256,
  emitPublicHeader, emitSealedHeader,
};
