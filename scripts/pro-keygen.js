'use strict';
// Make the Keystamp Pro signing key pair. You only do this once, ever: every Pro license is
// signed with the private key, and every Keystamp server trusts the public key in src/pro.js.
//
//   node scripts/pro-keygen.js <folder outside this repo>
//
// Writes <folder>/pro-signing.key (private, keep it safe and backed up)
// and <folder>/pro-public-key.txt, then prints the public key to put in src/pro.js.
// Making a new pair later breaks every Pro license already sold, so don't lose the private key.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const dir = process.argv[2];
if (!dir) { console.error('usage: node scripts/pro-keygen.js <folder outside this repo>'); process.exit(1); }
const made = fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); // the first folder it had to create, if any
// Real paths, so a symlink or different letter case can't hide a folder inside the repo.
const rel = path.relative(fs.realpathSync.native(path.join(__dirname, '..')), fs.realpathSync.native(dir));
if (rel.split(path.sep)[0] !== '..' && !path.isAbsolute(rel)) {
  if (made) fs.rmSync(made, { recursive: true });
  console.error('Pick a folder outside the repo, so the private key can never be committed.');
  process.exit(1);
}
const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
fs.writeFileSync(path.join(dir, 'pro-signing.key'), privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600, flag: 'wx' });
const pub = publicKey.export({ format: 'jwk' }).x;
fs.writeFileSync(path.join(dir, 'pro-public-key.txt'), pub + '\n', { flag: 'wx' });
console.log(pub);
