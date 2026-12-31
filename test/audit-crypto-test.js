'use strict';
// Key files, the admin token file and the add-on folder: nothing may lose a signing key or hand out
// half a secret.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { dir, check, done } = require('./_tmpenv');
const kc = require('../src/crypto');
const db = require('../src/db');
const cfg = require('../src/config');
const adminToken = require('../src/admin-token');

const thrown = (fn) => { try { fn(); return null; } catch (e) { return e.message; } };
const mode = (f) => fs.statSync(f).mode & 0o777;
const posix = process.platform !== 'win32';

// ---- genKeys refuses to replace what is left of a key pair
for (const gone of ['secret', 'priv']) {
  const p = { id: 'half_' + gone, keys_dir: 'half_' + gone }, f = kc.paths(p), kept = gone === 'secret' ? f.priv : f.secret;
  kc.genKeys(p);
  const before = fs.readFileSync(kept);
  fs.unlinkSync(f[gone]);
  const msg = thrown(() => kc.genKeys(p));
  check(`genKeys refuses when only ${path.basename(f[gone])} is missing, and says to restore it`, /[Rr]estore the missing file/.test(msg) && msg.includes(path.basename(f[gone])));
  check('  and the surviving file is untouched', fs.readFileSync(kept).equals(before));
}

// ---- a product whose creation failed can be created again
const realOpen = fs.openSync;
fs.openSync = (file, ...rest) => { if (String(file).endsWith('server_ed25519.pem')) throw new Error('disk full'); return realOpen(file, ...rest); };
const failed = thrown(() => db.createProduct({ id: 'retry' }));
fs.openSync = realOpen;
check('a failed creation leaves no key files or product', failed === 'disk full' && !fs.existsSync(kc.paths({ keys_dir: 'retry' }).secret) && !db.getProduct('retry'));
const again = db.createProduct({ id: 'retry' });
check('and creating it again works', kc.verify(again, 'x', kc.sign(again, 'x').toString('base64')));

// ---- two processes creating the same product: one wins, with a complete and matching set
const race = { id: 'race', keys_dir: 'race' };
const realWrite = fs.writeFileSync;
let second = null;
fs.writeFileSync = (...a) => { if (second === null) { second = ''; second = thrown(() => kc.genKeys(race)); } return realWrite(...a); };
kc.genKeys(race);
fs.writeFileSync = realWrite;
check('a second creation at the same moment is refused', !!second);
check('and the first keeps a matching key pair and its secret', kc.verify(race, 'x', kc.sign(race, 'x').toString('base64')) && kc.loadSecret(race).length === 32);

// ---- a running server follows genkeys --force from another process
const p = { id: 'app', keys_dir: 'app' }, f = kc.paths(p);
kc.genKeys(p);
const signsWith = (raw) => crypto.verify(null, Buffer.from('m'), kc.publicKeyFromRaw(raw), kc.sign(p, 'm'));
const oldPub = kc.loadPublicRaw(p);
check('signs with its key', signsWith(oldPub));
const child = spawnSync(process.execPath, ['-e', `require(${JSON.stringify(path.join(__dirname, '../src/crypto'))}).genKeys({ id: 'app', keys_dir: 'app' }, true)`], { env: process.env });
const newPub = kc.loadPublicRaw(p);
check('after a forced regeneration elsewhere it signs with the new key', child.status === 0 && !newPub.equals(oldPub) && signsWith(newPub));

const stranger = crypto.generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' });
const goodPem = fs.readFileSync(f.priv);
kc.writePrivate(f.priv, stranger);
check('a private key that does not match the public key is not used', signsWith(newPub));
kc.writePrivate(f.priv, goodPem.subarray(0, 40));
check('nor is a half-written one', signsWith(newPub));
fs.unlinkSync(f.priv);
check('a missing file does not stop a running server', signsWith(newPub));
kc.writePrivate(f.priv, goodPem);

// ---- replacing a secret is one step
const realRename = fs.renameSync;
const K = kc.loadSecret(p);
fs.renameSync = () => { throw new Error('power cut'); };
const cut = thrown(() => kc.rotateSecret(p));
fs.renameSync = realRename;
check('a rotation that fails keeps the old secret and leaves no temp file', cut === 'power cut' && kc.loadSecret(p).equals(K) && !fs.readdirSync(f.dir).some((n) => n.endsWith('.tmp')));
if (posix) fs.chmodSync(f.secret, 0o644);
check('a rotation changes the secret', kc.rotateSecret(p).equals(kc.loadSecret(p)) && !kc.loadSecret(p).equals(K));
if (posix) check('and makes a loose file owner-only', mode(f.secret) === 0o600);

// ---- admin token
const keysDir = cfg.keysDir;
cfg.keysDir = path.join(dir, 'fresh-keys');
const token = adminToken.load();
if (posix) {
  check('a first run makes keys/ and the token owner-only', mode(cfg.keysDir) === 0o700 && mode(adminToken.tokenFile()) === 0o600);
  fs.chmodSync(adminToken.tokenFile(), 0o644);
}
const rotated = adminToken.rotate();
check('rotating replaces the token', rotated !== token && adminToken.load() === rotated);
if (posix) check('and makes a loose token file owner-only', mode(adminToken.tokenFile()) === 0o600);
cfg.keysDir = keysDir;

// ---- add-on folder given relative to the working folder
fs.mkdirSync(path.join(dir, 'addon'));
fs.writeFileSync(path.join(dir, 'addon', 'index.js'), "module.exports = { apiVersion: 1, name: 'x', version: '1', register() {} };");
const cwd = process.cwd();
process.chdir(dir);
process.env.KEYSTAMP_PRO_DIR = './addon';
check('a relative KEYSTAMP_PRO_DIR loads', require('../src/addon').load()?.name === 'x');
process.chdir(cwd);

done();
