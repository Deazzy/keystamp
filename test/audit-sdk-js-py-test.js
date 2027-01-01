'use strict';
// JavaScript SDK sessions: sign-out, late replies, lost beats and cache writes, against a live test
// server. The Python SDK's half is in sdk/python/selftest.py (run by sdks-test.js).
const { check, done } = require('./_tmpenv'); // must load first: throwaway DB + keys
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { server } = require('../src/server');
const db = require('../src/db');
const kc = require('../src/crypto');
const { Keystamp, LicenseClient, LicenseError, explain } = require('../sdk/js');

const reasonOf = (p) => p.then(() => 'ok', (e) => (e instanceof LicenseError ? e.reason : String(e)));

async function main() {
  db.open();
  const P = db.createProduct({ id: 'sdkapp' });
  db.createPolicy('sdkapp', { name: 'node', kind: 'subscription', days: 30, maxMachines: 1, features: ['export'] });
  db.createPolicy('sdkapp', { name: 'float', kind: 'subscription', days: 30, maxMachines: 0, maxConcurrent: 1 });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const publicKey = kc.loadPublicRaw(P).toString('base64');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-audit-'));
  const mint = (policy = 'node') => db.mintKey({ product: 'sdkapp', policy }).key;
  let n = 0;
  // An app whose requests pass through `net`: down, calls (what was sent), and hold(path), which
  // keeps the next reply to that path back until the returned go() is called.
  const app = (o = {}) => {
    const net = { down: false, dup: false, calls: [], gate: null };
    net.hold = (p) => { const g = { p }; g.reached = new Promise((r) => { g.hit = r; }); g.open = new Promise((r) => { g.go = r; }); net.gate = g; return g; };
    const fetchImpl = async (u, init) => {
      const p = u.split('/').pop();
      net.calls.push(p);
      if (net.down) throw new Error('down');
      if (net.dup && p === 'license') await fetch(u, init);
      const r = await fetch(u, init);
      const g = net.gate;
      if (g && g.p === p) { net.gate = null; g.hit(); await g.open; }
      return r;
    };
    const ks = new Keystamp({ server: base, product: 'sdkapp', publicKey, cacheDir: path.join(tmp, String(++n)), machineId: 'M1', heartbeat: false, fetchImpl, ...o });
    return { ks, net };
  };
  const elsewhere = (key) => reasonOf(new LicenseClient({ server: base, product: 'sdkapp', publicKey }).activate(key, 'M2'));

  { // the server trims keys, so a pasted space must not turn the heartbeat into a "replay"
    const { ks } = app(), key = mint();
    await ks.client.activate(`${key} `, 'M1');
    check('heartbeat accepts a key with a trailing space', await reasonOf(ks.client.heartbeat(`${key} `, 'M1')) === 'ok');
  }

  { // sign-out
    const { ks, net } = app(), key = mint();
    await ks.activate(key);
    net.down = true;
    check('sign-out offline throws, ends the license and keeps the key', await reasonOf(ks.deactivate()) === 'offline' && ks.license === null && ks.savedKey === key);
    net.down = false;
    check('a second sign-out frees the seat and forgets the key', await reasonOf(ks.deactivate()) === 'ok' && ks.savedKey === null && await elsewhere(key) === 'ok');
    const b = app(), k2 = mint();
    await b.ks.activate(k2);
    for (const reason of ['release_limit', 'offline_active', 'bad_signature', 'banned']) {
      b.ks.client.deactivate = async () => { throw new LicenseError(reason); };
      await b.ks.deactivate().catch(() => {});
      check(`sign-out refused with ${reason} ${reason === 'banned' ? 'forgets' : 'keeps'} the key`, b.ks.savedKey === (reason === 'banned' ? null : k2));
    }
  }

  { // replies that arrive too late
    const { ks, net } = app(), key = mint();
    let g = net.hold('license');
    let p = reasonOf(ks.activate(key));
    await g.reached; await ks.deactivate(); g.go();
    check('an activation that answers after sign-out is dropped and its seat freed', await p === 'not_activated' && !ks.savedKey && !ks.license && await elsewhere(key) === 'ok');

    const f = app(), slow = mint('float'), next = mint();
    g = f.net.hold('license');
    p = reasonOf(f.ks.activate(slow));
    await g.reached; await f.ks.activate(next); g.go();
    check('a newer key wins over an older login that answers later', await p === 'not_activated' && f.ks.savedKey === next && f.ks.license.key === next);
    check('the floating slot of the dropped login is free again', await elsewhere(slow) === 'ok');

    const s = app(), locked = mint();
    await s.ks.activate(locked);
    g = s.net.hold('license');
    p = reasonOf(s.ks.check());
    await g.reached; s.ks.stop(); g.go();
    check('stop() drops a waiting check() but keeps the seat, the key and the license', await p === 'not_activated' && s.ks.license && s.ks.savedKey === locked && !s.net.calls.includes('deactivate'));
    s.net.down = true;
    p = reasonOf(s.ks.check()); s.ks.stop();
    check('a dropped check() does not fall back to the offline cache', await p === 'not_activated');

    const two = app(), same = mint();
    const both = await Promise.all([two.ks.activate(same), two.ks.check(same)].map(reasonOf));
    check('two logins with the same key at once both work', both.join() === 'ok,ok');
  }

  { // no offline cache
    const { ks, net } = app({ offlineGraceDays: 0 }), key = mint();
    const ended = []; ks.on('revoked', (e) => ended.push(e.reason));
    const beat = async (times) => { for (let i = 0; i < times; i++) await ks._tick(ks._gen); };
    await ks.activate(key);
    net.calls.length = 0; await beat(2);
    check('grace 0: a beat is one request', net.calls.join() === 'heartbeat,heartbeat');
    net.down = true; await beat(3); net.down = false; await beat(1); net.down = true; await beat(3);
    check('grace 0: 3 lost beats in a row are survived, and a good one resets the count', !ended.length && ks.license);
    await beat(1);
    check('grace 0: the 4th lost beat in a row ends the session', ended.join() === 'offline' && ks.license === null);
    check('grace 0: a start still needs the server', await reasonOf(ks.check()) === 'offline');
    net.down = false; await ks.check(); ended.length = 0;
    db.setBanned(key, true); await beat(1); ks.stop();
    check('grace 0: a refusal ends the session at once', ended.join() === 'banned');

    fs.writeFileSync(path.join(tmp, 'file'), '');
    const u = app({ cacheDir: path.join(tmp, 'file', 'sub') });
    let gone = null; u.ks.on('revoked', (e) => { gone = e.reason; });
    await u.ks.activate(mint());
    u.net.calls.length = 0; await u.ks._tick(u.ks._gen);
    u.net.down = true; for (let i = 0; i < 3; i++) await u.ks._tick(u.ks._gen);
    check('an unwritable cache folder behaves the same', u.net.calls[0] === 'heartbeat' && !gone && u.ks.license);
    await u.ks._tick(u.ks._gen);
    check('... and ends on the 4th lost beat', gone === 'offline');
  }

  { // renewed while running: the approval on disk must not keep the old expiry date
    const renewed = async (blip) => {
      const { ks, net } = app(), key = mint(), ended = [];
      ks.on('revoked', (e) => ended.push(e.reason));
      await ks.activate(key);
      const beat = () => ks._tick(ks._gen);
      const old = ks.license.expires;
      db.extendExpiry(key, 30);
      net.calls.length = 0;
      if (blip) ks.client.activate = async () => { throw new LicenseError('offline'); };
      await beat();
      delete ks.client.activate;
      const now = Date.now;
      Date.now = () => old.getTime() + 60_000; // past the old expiry date, before the new one
      try {
        if (!blip) { ks._lastFull = Math.floor(Date.now() / 1000); await beat(); }
        const calls = net.calls.join();
        net.down = true; await beat();
        return { ks, ended, calls };
      } finally { Date.now = now; ks.stop(); }
    };
    const a = await renewed(false);
    check('a renewal is saved with one extra login', a.calls === 'heartbeat,init,license,heartbeat');
    const b = await renewed(true);
    check('... and if that login fails, one lost beat does not end the session', !b.ended.length && b.ks.license && b.ks.license.has('export'));
  }

  { // changed while running, and the login that would save it can't get through
    const { ks, net } = app(), key = mint();
    await ks.activate(key);
    db.setFeatures(key, ['export', 'sync']);
    ks.client.activate = async () => { throw new LicenseError('offline'); };
    await ks._tick(ks._gen);
    delete ks.client.activate;
    net.down = true;
    for (let i = 0; i < 3; i++) await ks._tick(ks._gen);
    check('a brief outage does not bring the old features back', ks.license.has('sync') && !ks.license.offline);
    await ks._tick(ks._gen);
    check('a longer one falls back to the approval on disk', ks.license.offline && !ks.license.has('sync'));
    net.down = false; await ks._tick(ks._gen);
    net.calls.length = 0; await ks._tick(ks._gen);
    check('back online the new features are saved, and beats are single requests again', ks.license.has('sync')
      && JSON.parse(ks._load().envelope.data).features.includes('sync') && net.calls.join() === 'heartbeat');

    db.setFeatures(key, []);
    ks.client.activate = async () => { throw new LicenseError('banned'); };
    let ended = null; ks.on('revoked', (e) => { ended = e.reason; });
    await ks._tick(ks._gen); ks.stop();
    check('a refusal of that login ends the session', ended === 'banned' && !ks.license && !ks._load().envelope);

    db.createPolicy('sdkapp', { name: 'first', kind: 'subscription', days: 30, maxMachines: 1, expiryStart: 'first_use' });
    const f = app();
    await f.ks.activate(mint('first'));
    f.net.calls.length = 0;
    await f.ks._tick(f.ks._gen); await f.ks._tick(f.ks._gen); f.ks.stop();
    check('a key whose clock starts at first use causes no extra logins', f.ks.license.expires && f.net.calls.join() === 'heartbeat,heartbeat');
  }

  { // bad_session
    const { ks, net } = app(), key = mint();
    await ks.activate(key);
    net.dup = true; net.calls.length = 0;
    const lic = await ks.check();
    check('bad_session: one fresh login, then the offline grace', lic.offline && net.calls.join() === 'init,license,init,license' && ks._load().envelope);
    const first = app();
    first.net.dup = true;
    check('bad_session never grants a first activation', await reasonOf(first.ks.activate(mint())) === 'bad_session' && !first.ks.license);
    // Unsigned, it is only a broken reply; signed with another key, it is a forgery.
    const forged = (body) => new LicenseClient({ server: base, product: 'sdkapp', publicKey, fetchImpl: async (u, o) => (u.endsWith('/init') ? fetch(u, o) : new Response(body)) });
    const data = JSON.stringify({ t: 'license', product: 'sdkapp', status: 'fail', reason: 'bad_session' });
    check('an unsigned or forged bad_session is not believed', await reasonOf(forged(data).activate(key, 'M1')) === 'bad_response'
      && await reasonOf(forged(JSON.stringify({ data, sig: Buffer.alloc(64).toString('base64') })).activate(key, 'M1')) === 'bad_signature');
    for (const reason of ['bad_session', 'bad_request', 'tampered']) {
      check(`${reason} has a message in every language`, new Set(['en', 'fi', 'es', 'pl', 'zh'].map((l) => explain(reason, l))).size === 5 && !explain(reason).includes(reason));
    }
  }

  { // cache file
    const { ks } = app(), key = mint();
    await ks.activate(key);
    const real = { openSync: fs.openSync, renameSync: fs.renameSync };
    const err = (code) => Object.assign(new Error(code), { code });
    fs.openSync = (f, flags, m) => { if (flags === 'wx') throw err('ENOSPC'); return real.openSync(f, flags, m); };
    try {
      await ks.check();
      check('a full disk keeps the saved key and approval', ks.savedKey === key && ks._load().envelope);
      db.setBanned(key, true); await ks.check().catch(() => {});
      check('a full disk cannot keep the approval of a refused key', ks.savedKey === key && !ks._load().envelope);
    } finally { Object.assign(fs, real); }
    const next = mint();
    fs.renameSync = () => { throw err('EPERM'); };
    try { await ks.activate(next); } finally { Object.assign(fs, real); }
    check('a cache file that cannot be replaced is overwritten in place', ks.savedKey === next && ks._load().envelope);
    check('no temporary files stay behind, and the cache is owner-only', fs.readdirSync(ks.cacheDir).length === 1
      && (process.platform === 'win32' || (fs.statSync(ks.cacheFile).mode & 0o777) === 0o600));
  }

  { // two copies of the app share the saved key, and the other one switches keys or signs out
    for (const next of [mint(), null]) {
      const what = next ? 'switched keys' : 'signed out';
      const { ks, net } = app({ cacheDir: path.join(tmp, `two-${what}`) }), other = app({ cacheDir: ks.cacheDir }).ks, key = mint('float');
      const away = async () => { await ks.activate(key); if (next) await other.activate(next); else await other.deactivate(); };
      await away();
      ks._lastFull = 0; await ks._tick(ks._gen);
      check(`a background login leaves the saved key alone after another copy ${what}`, ks.savedKey === next && ks.license.key === key);
      await ks.activate(key);
      const g = net.hold('license'), p = reasonOf(ks.check());
      await g.reached; if (next) await other.activate(next); else await other.deactivate(); g.go();
      check(`... and so does a check() that was waiting`, await p === 'ok' && ks.savedKey === next);
      await away();
      db.setBanned(key, true); await ks._tick(ks._gen);
      check(`... and a refusal`, ks.savedKey === next && !ks.license);
    }
  }

  { // another copy of the app holds the lock and switches to a new key while this one saves K
    const dir = path.join(tmp, 'lock'), opts = { server: 'http://127.0.0.1:1', product: 'app', publicKey: Buffer.alloc(32).toString('base64'), cacheDir: dir };
    const ks = new Keystamp(opts), lock = `${ks.cacheFile}.lock`;
    ks._save({ key: 'K' });
    fs.writeFileSync(lock, '');
    const other = require('node:child_process').spawn(process.execPath, ['-e', `const { Keystamp } = require(${JSON.stringify(path.join(__dirname, '..', 'sdk', 'js'))});
      const ks = new Keystamp(${JSON.stringify(opts)}); process.stdout.write('go'); ks._save({ key: 'K', envelope: {} }, 'K')`], { stdio: ['ignore', 'pipe', 'inherit'] });
    const over = new Promise((r) => { other.on('close', r); });
    await new Promise((r) => { other.stdout.once('data', r); });
    await new Promise((r) => { setTimeout(r, 300); });
    const waited = other.exitCode === null && !ks._load().envelope;
    fs.writeFileSync(ks.cacheFile, '{"key":"K2"}');
    fs.unlinkSync(lock);
    const code = await over;
    check('a save waits for another copy of the app and leaves its new key alone', code === 0 && waited && ks.savedKey === 'K2');
    fs.writeFileSync(lock, ''); fs.utimesSync(lock, 1, 1);
    check('a lock left by a crash is removed', ks._save({ key: 'K3' }, 'K2') && ks.savedKey === 'K3' && !fs.existsSync(lock));
  }

  { // two copies of the app share the saved key
    const dir = path.join(tmp, 'shared'), opts = { server: 'http://127.0.0.1:1', product: 'app', publicKey: Buffer.alloc(32).toString('base64'), cacheDir: dir };
    const ks = new Keystamp(opts), over = path.join(tmp, 'over');
    ks._save({ key: 'K' });
    require('node:child_process').spawn(process.execPath, ['-e', `const { Keystamp } = require(${JSON.stringify(path.join(__dirname, '..', 'sdk', 'js'))});
      const ks = new Keystamp(${JSON.stringify(opts)}); for (let i = 0; i < 200; i++) ks._save({ key: 'K' }); require('node:fs').writeFileSync(${JSON.stringify(over)}, '')`], { stdio: 'inherit' });
    let missing = 0, reads = 0;
    for (const end = Date.now() + 20_000; !fs.existsSync(over) && Date.now() < end; reads++) if (ks.savedKey !== 'K') missing++;
    check('another copy of the app never sees the saved key missing during a save', reads > 0 && missing === 0 && fs.existsSync(over));
  }

  fs.rmSync(tmp, { recursive: true, force: true });
  server.close();
  done();
}

main().catch((e) => { console.error(e); process.exit(1); });
