'use strict';
// Tests the example plugin against a real Keystamp server on this computer:
//   cmake -B build -DKEYSTAMP_EXAMPLE_TESTS=ON && cmake --build build --config Release --target KeystampExampleTest
//   node test/run.js build            (add --pictures <folder> to save pictures of the window)
const { dir, check, done } = require('../../../test/_tmpenv'); // must load first: throwaway DB + keys
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { server } = require('../../../src/server');
const db = require('../../../src/db');
const kc = require('../../../src/crypto');
const ops = require('../../../src/admin-ops');
const store = require('../../../src/ls-store');
require('../../../src/config').hbIntervalSec = 1;

const build = path.resolve(process.argv[2] || 'build');
const at = process.argv.indexOf('--pictures'), pictures = at > 0 ? path.resolve(process.argv[at + 1]) : '';
const names = ['', 'Release/', 'Debug/'].flatMap((c) => ['', '.exe'].map((e) => path.join(build, 'KeystampExampleTest_artefacts', c, 'KeystampExampleTest' + e)));
const exe = names.find((f) => fs.existsSync(f) && fs.statSync(f).isFile());
if (!exe) { console.error('KeystampExampleTest is not built yet'); process.exit(1); }

const listen = (s) => new Promise((r) => { s.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${s.address().port}`)); });

async function main() {
  const p = db.createProduct({ id: 'plugin' });
  const key = db.mintKey({ product: 'plugin', maxMachines: 2, features: ['export'] }).key;
  // One seat, held by this computer's old Lemon Squeezy activation.
  const full = db.mintKey({ product: 'plugin', maxMachines: 1, features: ['export'] }).key, oldId = '0b0e8f0c-1111-4222-8333-444455556666';
  db.transaction(() => store.addActivation(full, { id: oldId }));
  const tried = db.createProduct({ id: 'tried' });
  db.createPolicy('tried', { name: 'trial', kind: 'trial', days: 14 });
  const pubkey = kc.loadPublicRaw(p).toString('base64');
  const good = await listen(server);
  const hang = http.createServer((req) => { req.resume(); }), drip = http.createServer((req, res) => { req.resume(); res.write('{'); const t = setInterval(() => res.write(' '), 300); res.on('close', () => clearInterval(t)); });
  const [hangUrl, dripUrl] = [await listen(hang), await listen(drip)];

  const scene = (name, env = {}, onLine = () => {}) => new Promise((resolve) => {
    const ch = spawn(exe, [name], { env: { ...process.env, KS_SERVER: good, KS_PRODUCT: 'plugin', KS_PUBKEY: pubkey, KS_KEY: key, KS_CACHE: path.join(dir, 'main'), KS_PICTURES: pictures, ...env } });
    let out = '';
    ch.stdout.on('data', (d) => { out += d; String(d).split('\n').forEach((l) => onLine(l.trim())); });
    ch.stderr.on('data', (d) => { out += d; });
    ch.on('close', (code) => {
      // A missing public key also stops a debug build at the line that explains it, for the developer.
      const ok = code === 0 && /DONE/.test(out) && !/Leaked objects/.test(out) && (name === 'nosetup' || !/JUCE Assertion/.test(out));
      check(`plugin: ${name}`, ok);
      if (!ok) console.log(code, out);
      resolve(out);
    });
  });
  const seats = () => db.machinesOf(key).length;

  await scene('nokey');
  await scene('activate');
  check('21 copies made one login', db.countEvents('license_ok', 0) === 1 && seats() === 1);
  await scene('saved');
  await scene('offline', { KS_SERVER: 'http://127.0.0.1:9' });
  await scene('session', {}, (l) => { if (l === 'BAN') ops.perform('ban', key, {}, { via: 'test' }); });
  ops.perform('unban', key, {}, { via: 'test' });
  // Each has a folder of its own, so these can run at the same time.
  await Promise.all([
    scene('never-approved', { KS_SERVER: 'http://127.0.0.1:9', KS_CACHE: path.join(dir, 'never') }),
    scene('hang', { KS_SERVER: hangUrl, KS_CACHE: path.join(dir, 'hang'), KS_OLD_KEY: key }),
    scene('drip', { KS_SERVER: dripUrl, KS_CACHE: path.join(dir, 'drip'), KS_OLD_KEY: key }),
    scene('oldkey', { KS_CACHE: path.join(dir, 'old'), KS_OLD_KEY: key }),
    scene('oldkey', { KS_CACHE: path.join(dir, 'moved'), KS_KEY: full, KS_OLD_KEY: full, KS_OLD_ID: oldId }),
    scene('trial', { KS_PRODUCT: 'tried', KS_PUBKEY: kc.loadPublicRaw(tried).toString('base64'), KS_TRIAL: '1', KS_CACHE: path.join(dir, 'trial') },
      (l) => { if (l === 'EXPIRE') db.setExpires(db.listKeys({ product: 'tried' })[0].key, db.now() - 60); }),
    scene('nosetup', { KS_PUBKEY: '', KS_CACHE: path.join(dir, 'nosetup') }),
  ]);
  check('the old Lemon Squeezy seat is now this computer', db.machinesOf(full).map((m) => m.hwid).join() === 'JUCE-TEST');
  await scene('saved');
  await scene('release');
  await scene('released', { KS_OLD_KEY: key });
  check('the seat is free again', seats() === 0);
  for (const s of [server, hang, drip]) { s.closeAllConnections(); s.close(); }
  done();
}
main().catch((e) => { console.error(e); process.exit(1); });
