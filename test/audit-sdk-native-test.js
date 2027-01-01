'use strict';
// Go, C++ and C#: how a running app behaves when a license is renewed, the server is away, or a login
// or sign-out goes wrong. Each SDK's selftest plays the app; this file plays a scripted license server.
// Skips a language whose toolchain isn't installed. The rules are the same as for JS and Python.
const { check, done } = require('./_tmpenv');
const buildCpp = require('./_cpp');
const { spawn, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const sdk = path.join(__dirname, '..', 'sdk');
const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const pub = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64');
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 32);
const now = () => Math.floor(Date.now() / 1000);
const LATER = 30 * 86_400;

// What the server does differently from "say yes". `n` counts this kind of request from 1, `s.t0` is
// the first login. Returns fields to change in the reply, or null for no connection.
const SCRIPT = {
  // Ends 3 s after the login, and is renewed meanwhile. No connection once the old date has passed.
  renew: (t, n, s) => (now() > s.t0 + 3 ? null : { expires: t === 'license' && n === 1 ? s.t0 + 3 : s.t0 + LATER }),
  // Heartbeats always describe the license a little differently than logins do.
  differs: (t) => ({ plan: t === 'heartbeat' ? 'pro (monthly)' : 'pro' }),
  // The first beat brings a new plan, but the login that should save it is lost, and so are the next
  // four beats (each starts a full login). Then the server is back.
  upgrade: (t, n) => (t === 'init' && n > 1 && n < 7 ? null : { plan: t === 'license' && n === 1 ? 'pro' : 'max' }),
  // Beats 1-3 are lost, 4 gets through, then nothing does.
  grace0: (t, n) => (t === 'heartbeat' && n !== 4 ? null : {}),
  signout: (t, n) => (t !== 'deactivate' ? {} : [null, { status: 'fail', reason: 'release_limit' }, { status: 'fail', reason: 'banned' }][n - 1]),
  late: () => ({ concurrent: 2 }),
  // Logins: lost once, fine, then lost for two checks (two tries each), banned, no connection.
  badsession: (t, n) => {
    if (t !== 'license') return {};
    if (n === 1 || (n > 2 && n < 7)) return { status: 'fail', reason: 'bad_session' };
    if (n === 7) return { status: 'fail', reason: 'banned' };
    return n === 2 ? {} : null;
  },
  // Go only (the other SDKs check it in their own selftest). Lost once, then fine; the first beat brings a new plan.
  replacing: (t, n) => (t === 'license' && n === 1 ? { status: 'fail', reason: 'bad_session' } : { plan: t === 'license' && n === 2 ? 'pro' : 'max' }),
  callback: (t) => (t === 'heartbeat' ? { status: 'fail', reason: 'banned' } : {}), // C++ only: the second login is slow
  // Odd beats bring a new plan, which causes a full login; even beats are refused.
  shared: (t, n) => (t === 'heartbeat' && n % 2 === 0 ? { status: 'fail', reason: 'banned' } : { plan: t === 'heartbeat' || (t === 'license' && (n === 3 || n === 5)) ? 'max' : 'pro' }),
  folder: () => ({}), // C++ only: the other SDKs' languages have Unicode paths built in
  kid: (t, n) => ({ kid: sha(n === 1 ? 'K' : 'OTHER') }),
  atomic: () => ({}),
  lock: () => ({}),
};
const states = {};
const server = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (d) => { raw += d; });
  req.on('end', async () => {
    const [, run] = req.url.split('/');
    const t = req.url.split('/').pop();
    const s = (states[run] ||= { t0: now(), count: {}, nonce: {} });
    const n = (s.count[t] = (s.count[t] || 0) + 1);
    const b = JSON.parse(raw);
    if ('replaces' in b) (s.replaces ||= []).push(`${t} ${n} ${b.replaces}`);
    if (t === 'init') s.nonce[`c${n}`] = b.nonce;
    const name = run.split('-')[1];
    const edit = SCRIPT[name](t, n, s);
    if (!edit) { s.lost = (s.lost || 0) + 1; return req.socket.destroy(); }
    if (t === 'license' && (name === 'late' || (name === 'callback' && n === 2))) await new Promise((r) => { setTimeout(r, 1200); });
    const data = JSON.stringify({ v: 1, t, product: 'p', status: 'ok', success: true, sessionid: `s${n}`,
      challenge: t === 'init' ? `c${n}` : b.challenge, nonce: t === 'license' ? s.nonce[b.challenge] : b.nonce, hwid: b.hwid,
      plan: 'pro', kind: 'subscription', features: ['export'], expires: 0, epoch: 1, seats: 1, seats_used: 1, concurrent: 0, hb_interval: 1, ts: now(), ...edit });
    res.end(JSON.stringify({ data, sig: crypto.sign(null, Buffer.from(data), privateKey).toString('base64') }));
  });
});

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-native-'));
const works = (cmd, args, opts) => spawnSync(cmd, args, { encoding: 'utf8', timeout: 180_000, killSignal: 'SIGKILL', ...opts });
const run = (cmd, args, env) => new Promise((resolve) => {
  const ch = spawn(cmd, args, { env: { ...process.env, ...env }, timeout: 60_000, killSignal: 'SIGKILL' });
  let out = '';
  ch.stdout.on('data', (d) => { out += d; });
  ch.stderr.on('data', (d) => { out += d; });
  ch.on('error', (e) => { out += e; });
  ch.on('close', (code, signal) => resolve({ code, out: signal ? `${out}\nstopped by ${signal} (the limit is 60 seconds)` : out }));
});

// Each returns [command, first arguments], or null without the toolchain. A selftest that doesn't build fails.
const BUILD = {
  Go() {
    if (works('go', ['version']).status !== 0) return null;
    const exe = path.join(tmp, process.platform === 'win32' ? 'go.exe' : 'go');
    const b = works('go', ['build', '-o', exe, './selftest'], { cwd: path.join(sdk, 'go'), env: { ...process.env, GOFLAGS: '-mod=mod' } });
    if (b.status !== 0) console.log(b.stderr);
    return [exe, []];
  },
  'C++'() {
    const exe = buildCpp(tmp);
    return exe && [exe, []];
  },
  'C#'() {
    if (works('dotnet', ['--version']).status !== 0) return null;
    const b = works('dotnet', ['build', path.join(sdk, 'csharp', 'selftest'), '-v', 'q', '-o', path.join(tmp, 'cs')]);
    if (b.status !== 0) console.log(b.stdout, b.stderr);
    return ['dotnet', [path.join(tmp, 'cs', 'selftest.dll')]];
  },
};

const TITLES = {
  renew: 'a renewed license outlives its old end date when the server is away',
  differs: 'a heartbeat that only words the license differently causes one login, not one per beat',
  upgrade: 'a new plan survives 3 lost beats, the 4th uses the older saved approval, and it is saved once back online',
  grace0: 'without offline grace, 3 lost beats are survived and the 4th in a row ends the session',
  signout: 'a sign-out that leaves the seat taken keeps the key; a refused key is forgotten',
  late: 'a login still waiting at stop() is dropped, and its floating seat given back',
  badsession: "bad_session is tried again and keeps the offline cache; a ban doesn't",
  replacing: 'an old activation id goes out with its own activate call only, on both tries',
  callback: 'quitting while onRevoked waits on a new login does not crash the app',
  shared: 'a running copy leaves the saved key alone after another copy switched keys or signed out',
  folder: 'the key is saved in the right folder when the user and app names are not in the local alphabet',
  kid: "a heartbeat matches a key with stray spaces, and not another license's reply",
  atomic: 'another copy of the app never sees the saved key missing during a save',
  lock: 'a save waits for another copy of the app and leaves its new key alone; a lock left by a crash is removed',
};

(async () => {
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  const base = `http://127.0.0.1:${server.address().port}`;
  for (const [lang, build] of Object.entries(BUILD)) {
    const cmd = build();
    if (!cmd) { console.log(`  skip  ${lang} SDK sessions (toolchain not installed)`); continue; }
    await Promise.all(Object.keys(TITLES).filter((name) => !['callback', 'folder', 'replacing'].includes(name) || lang === (name === 'replacing' ? 'Go' : 'C++')).map(async (name) => {
      const id = `${encodeURIComponent(lang)}-${name}`;
      const cache = path.join(tmp, id);
      const home = path.join(tmp, 'Имя 名');
      const r = await run(cmd[0], [...cmd[1], 'session', name, `${base}/${id}`, pub, cache],
        name === 'folder' ? { HOME: home, XDG_CONFIG_HOME: home, LOCALAPPDATA: home } : {});
      const c = states[id]?.count || {};
      let ok = r.code === 0 && r.out.includes('ALL OK');
      if (name === 'renew') ok &&= c.license >= 2 && states[id].lost > 0;
      if (name === 'differs') ok &&= c.license === 2 && c.heartbeat >= 4;
      if (name === 'upgrade') ok &&= fs.readFileSync(path.join(cache, 'keystamp-p.json'), 'utf8').includes('max');
      if (name === 'grace0') ok &&= c.license === 1 && c.heartbeat === 8;
      if (name === 'replacing') ok &&= /^license 1 (OLD|f90ec370-fd83-46a5-8bbd-44a241e78665),license 2 \1$/.test(states[id].replaces?.join()) && c.license === 6;
      if (name === 'folder') ok &&= fs.existsSync(path.join(home, process.platform === 'darwin' ? 'Library/Application Support' : '', 'Ключ', 'keystamp-p.json'));
      if (name === 'late') ok &&= c.deactivate === 1;
      if (name === 'atomic') ok &&= fs.readdirSync(cache).join() === 'keystamp-p.json' && (process.platform === 'win32' || (fs.statSync(path.join(cache, 'keystamp-p.json')).mode & 0o777) === 0o600);
      if (!ok) console.log(r.out, c);
      check(`${lang}: ${TITLES[name]}`, ok);
    }));
  }
  server.close();
  server.closeAllConnections?.();
  fs.rmSync(tmp, { recursive: true, force: true });
  done();
})().catch((e) => { console.error(e); process.exit(1); });
