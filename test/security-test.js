'use strict';
// Security regressions: things an attacker could try against the public API.
const { check, done } = require('./_tmpenv'); // must load first: throwaway DB + keys

const fs = require('node:fs');
const { server } = require('../src/server');
const db = require('../src/db');
const kc = require('../src/crypto');
const cfg = require('../src/config');
const { LicenseClient, LicenseError } = require('../sdk/js');

async function refused(promise) {
  try { await promise; return 'ok'; } catch (e) { return e instanceof LicenseError ? e.reason : 'error:' + e.message; }
}

async function main() {
  db.open();
  const app = db.createProduct({ id: 'secapp', name: 'Sec App' });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const c = new LicenseClient({ server: base, product: app.id, publicKey: kc.loadPublicRaw(app).toString('base64') });

  // ---- a heartbeat must never stand in for activation -----------------------
  // Before the fix, a 1-seat key that had never been activated answered 'ok' (with the secret K)
  // to heartbeats from ANY number of machines, so one key could run everywhere at once.
  const k1 = db.mintKey({ product: app.id, maxMachines: 1 }).key;
  check('heartbeat on a never-activated key is refused', (await refused(c.heartbeat(k1, 'PC-A'))) === 'not_activated');
  check('...from any machine', (await refused(c.heartbeat(k1, 'PC-B'))) === 'not_activated');
  check('activation still works afterwards', (await refused(c.activate(k1, 'PC-A'))) === 'ok');
  check('heartbeat from the activated machine is ok', (await refused(c.heartbeat(k1, 'PC-A'))) === 'ok');
  check('heartbeat from a second machine is refused', (await refused(c.heartbeat(k1, 'PC-B'))) === 'hwid_mismatch');

  const k3 = db.mintKey({ product: app.id, maxMachines: 3 }).key;
  check('multi-seat key: un-activated heartbeat refused', (await refused(c.heartbeat(k3, 'PC-X'))) === 'not_activated');

  const kU = db.mintKey({ product: app.id, maxMachines: 0 }).key;
  check('unlimited-seat key: heartbeat still fine without activation', (await refused(c.heartbeat(kU, 'ANY'))) === 'ok');

  // ---- forwarded-for: only the hop our proxy added counts --------------------
  // A real proxy APPENDS the peer address, so the left-most entry is whatever the client typed.
  const { clientIp } = require('../src/server');
  const fake = (xff) => ({ headers: { 'x-forwarded-for': xff }, socket: { remoteAddress: '127.0.0.1' } });
  check('without TRUST_PROXY the socket address is used', clientIp(fake('6.6.6.6')) === '127.0.0.1');
  cfg.trustProxy = true;
  check('with TRUST_PROXY a spoofed left-most entry is ignored', clientIp(fake('6.6.6.6, 203.0.113.9')) === '203.0.113.9');
  check('with TRUST_PROXY a single entry is used', clientIp(fake('203.0.113.9')) === '203.0.113.9');
  const direct = { headers: { 'x-forwarded-for': '203.0.113.9' }, socket: { remoteAddress: '192.168.1.50' } };
  check('with TRUST_PROXY a direct (non-tunnel) connection cannot claim another address', clientIp(direct) === '192.168.1.50');
  cfg.trustProxy = false;

  // ---- a heartbeat approval names the machine and key it was for -------------
  // Someone in the middle keeps our fresh nonce but swaps in another machine that holds a seat.
  const k2 = db.mintKey({ product: app.id, maxMachines: 2 }).key;
  await c.activate(k2, 'PC-A'); await c.activate(k2, 'PC-B');
  const swapping = (from, to) => (url, opts) => fetch(url, { ...opts, body: String(opts.body).replace(JSON.stringify(from), JSON.stringify(to)) });
  const mitm = new LicenseClient({ server: base, product: app.id, publicKey: kc.loadPublicRaw(app).toString('base64'), fetchImpl: swapping('PC-A', 'PC-B') });
  check('a heartbeat approval for another machine is rejected', (await refused(mitm.heartbeat(k2, 'PC-A'))) === 'replay');
  const kOther = db.mintKey({ product: app.id, maxMachines: 0 }).key;
  const mitmKey = new LicenseClient({ server: base, product: app.id, publicKey: kc.loadPublicRaw(app).toString('base64'), fetchImpl: swapping(k2, kOther) });
  check('a heartbeat approval for another license is rejected', (await refused(mitmKey.heartbeat(k2, 'PC-A'))) === 'replay');
  check('an honest heartbeat still passes', (await refused(c.heartbeat(k2, 'PC-A'))) === 'ok');

  // ---- a recorded login played back to the app is rejected -------------------
  const tape = new Map(); // '/init' or '/license' -> the captured reply
  const recorder = new LicenseClient({ server: base, product: app.id, publicKey: kc.loadPublicRaw(app).toString('base64'), fetchImpl: async (url, opts) => {
    const text = await (await fetch(url, opts)).text();
    tape.set(url.slice(url.lastIndexOf('/')), text);
    return new Response(text);
  } });
  check('a login can be recorded', (await refused(recorder.activate(k2, 'PC-A'))) === 'ok' && tape.size === 2);
  const player = (...paths) => new LicenseClient({ server: base, product: app.id, publicKey: kc.loadPublicRaw(app).toString('base64'), fetchImpl: async (url, opts) => {
    const p = url.slice(url.lastIndexOf('/'));
    return paths.includes(p) ? new Response(tape.get(p)) : fetch(url, opts);
  } });
  check('playing back the whole login is rejected', (await refused(player('/init', '/license').activate(k2, 'PC-A'))) === 'replay');
  check('playing back only the approval is rejected', (await refused(player('/license').activate(k2, 'PC-A'))) === 'replay');

  // ---- sealed blobs: the nonce must be exactly 16 bytes ----------------------
  {
    const { unseal } = require('../sdk/js');
    const plain = Buffer.from('known plaintext');
    const sealed = kc.seal(app, plain);
    const K = kc.loadSecret(app);
    const magic = app.seal_magic || undefined;
    // Move the known plaintext into the nonce and empty the ciphertext: the tag still matches
    // SHA256(magic||K||nonce||plaintext) byte for byte, so without a length check this "verifies".
    const forgedNonce = Buffer.concat([sealed.nonce, plain]);
    check('server unseal refuses a nonce that is not 16 bytes', kc.unseal(app, forgedNonce, Buffer.alloc(0), sealed.tag) === null);
    check('JS SDK unseal refuses a nonce that is not 16 bytes', unseal({ nonce: forgedNonce, data: Buffer.alloc(0), tag: sealed.tag }, K, magic) === null);
    check('a real sealed blob still opens', kc.unseal(app, sealed.nonce, sealed.ciphertext, sealed.tag)?.equals(plain));
  }

  // ---- the rate limiter's memory stays bounded while it refuses -------------
  {
    const { rateLimited, rateHits } = require('../src/server');
    const saved = cfg.rateMax;
    cfg.rateMax = 5;
    let refusedN = 0;
    for (let i = 0; i < 1000; i++) if (rateLimited('198.51.100.7')) refusedN++;
    check('the rate limiter refuses past the allowance', refusedN === 995);
    check('refused requests do not grow the per-address history', rateHits.get('198.51.100.7').length === 5);
    rateHits.delete('198.51.100.7');
    cfg.rateMax = saved;
  }

  // ---- the CLI prints client-chosen values on one line ----------------------
  {
    const { spawnSync } = require('node:child_process');
    const kCli = db.mintKey({ product: app.id, maxMachines: 0 }).key;
    await c.activate(kCli, 'EVIL\n2026-01-01 00:00:00  secapp     admin_login      fake');
    const out = spawnSync(process.execPath, [require('node:path').join(__dirname, '..', 'bin', 'admin.js'), 'machines', kCli], { encoding: 'utf8', env: process.env });
    check('admin machines escapes newlines in a hardware ID', out.status === 0 && out.stdout.includes(String.raw`EVIL\n2026`) && out.stdout.trim().split('\n').length === 2);
  }

  // ---- a mistyped --days must never make a key that lasts forever -----------
  {
    const { spawnSync } = require('node:child_process');
    const admin = (...args) => spawnSync(process.execPath, [require('node:path').join(__dirname, '..', 'bin', 'admin.js'), ...args], { encoding: 'utf8', env: process.env });
    const before = db.listKeys().length;
    check('admin mint refuses --days 3O and --days with no value', admin('mint', '--days', '3O').status === 1 && admin('mint', '--days').status === 1 && db.listKeys().length === before);
    check('admin policy create refuses them too', admin('policy', 'create', 'typo', '--days', '3O').status === 1 && admin('policy', 'create', 'typo', '--days').status === 1 && !db.getPolicy(app.id, 'typo'));
    check('...while a real length and a lifetime key still work', admin('mint', '--days', '30').status === 0 && admin('mint').status === 0 && db.listKeys().length === before + 2);
  }

  // ---- offline license files written by the CLI are owner-only -------------
  if (process.platform !== 'win32') {
    const { spawnSync } = require('node:child_process');
    const pth = require('node:path');
    const kOff = db.mintKey({ product: app.id, maxMachines: 0 }).key;
    const out = pth.join(pth.dirname(cfg.dbPath), 'pre-existing.lic');
    fs.writeFileSync(out, 'old'); fs.chmodSync(out, 0o644); // an older, world-readable file
    const r = spawnSync(process.execPath, [pth.join(__dirname, '..', 'bin', 'admin.js'), 'offline', kOff, 'PC-OFF', '--out', out], { encoding: 'utf8', env: process.env });
    check('admin offline writes the license file owner-only, even over an older file', r.status === 0 && (fs.statSync(out).mode & 0o777) === 0o600);
  }

  // ---- secrets on disk are private to the server's user ---------------------
  if (process.platform !== 'win32') {
    const mode = (p) => fs.statSync(p).mode & 0o777;
    check('database file is owner-only (0600)', mode(cfg.dbPath) === 0o600);
    check('keys folder is owner-only (0700)', mode(cfg.keysDir) === 0o700);
    check('product key folder is owner-only (0700)', mode(kc.keysDirFor(app)) === 0o700);
  }

  server.close();
  done();
}

main().catch((e) => { console.error(e); process.exit(1); });
