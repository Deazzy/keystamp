'use strict';
// Go, C++ and C#: how a running app behaves when a license is renewed, the server is away, or a login
// or sign-out goes wrong. Each SDK's selftest plays the app; this file plays a scripted license server.
// Skips a language whose toolchain isn't installed. The rules are the same as for JS and Python.
const { check, done } = require('./_tmpenv');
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
  callback: (t) => (t === 'heartbeat' ? { status: 'fail', reason: 'banned' } : {}), // C++ only: the second login is slow
  kid: (t, n) => ({ kid: sha(n === 1 ? 'K' : 'OTHER') }),
  atomic: () => ({}),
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
const works = (cmd, args, opts) => spawnSync(cmd, args, { encoding: 'utf8', ...opts });
const run = (cmd, args) => new Promise((resolve) => {
  const ch = spawn(cmd, args, { env: process.env });
  let out = '';
  ch.stdout.on('data', (d) => { out += d; });
  ch.stderr.on('data', (d) => { out += d; });
  ch.on('close', (code) => resolve({ code, out }));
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
    const cxx = ['c++', 'g++', 'clang++'].find((c) => works(c, ['--version']).status === 0);
    const inc = ['/opt/homebrew/opt/openssl@3', '/usr/local/opt/openssl@3'].flatMap((d) => (fs.existsSync(d) ? [`-I${d}/include`, `-L${d}/lib`] : []));
    const probe = path.join(tmp, 'probe.cpp');
    fs.writeFileSync(probe, '#include <curl/curl.h>\n#include <openssl/evp.h>\nint main() { curl_global_init(0); EVP_MD_CTX_free(EVP_MD_CTX_new()); }\n');
    const cc = (src, exe) => works(cxx, ['-std=c++17', '-O1', ...inc, '-o', exe, src, '-lcurl', '-lcrypto', '-lpthread']);
    if (!cxx || cc(probe, path.join(tmp, 'probe')).status !== 0) return null;
    const exe = path.join(tmp, 'cpp');
    const b = cc(path.join(sdk, 'cpp', 'selftest', 'selftest.cpp'), exe);
    if (b.status !== 0) console.log(b.stderr);
    return [exe, []];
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
  callback: 'quitting while onRevoked waits on a new login does not crash the app',
  kid: "a heartbeat matches a key with stray spaces, and not another license's reply",
  atomic: 'another copy of the app never sees the saved key missing during a save',
};

(async () => {
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  const base = `http://127.0.0.1:${server.address().port}`;
  for (const [lang, build] of Object.entries(BUILD)) {
    const cmd = build();
    if (!cmd) { console.log(`  skip  ${lang} SDK sessions (toolchain not installed)`); continue; }
    await Promise.all(Object.keys(TITLES).filter((name) => name !== 'callback' || lang === 'C++').map(async (name) => {
      const id = `${encodeURIComponent(lang)}-${name}`;
      const cache = path.join(tmp, id);
      const r = await run(cmd[0], [...cmd[1], 'session', name, `${base}/${id}`, pub, cache]);
      const c = states[id]?.count || {};
      let ok = r.code === 0 && r.out.includes('ALL OK');
      if (name === 'renew') ok &&= c.license >= 2 && states[id].lost > 0;
      if (name === 'differs') ok &&= c.license === 2 && c.heartbeat >= 4;
      if (name === 'upgrade') ok &&= fs.readFileSync(path.join(cache, 'keystamp-p.json'), 'utf8').includes('max');
      if (name === 'grace0') ok &&= c.license === 1 && c.heartbeat === 8;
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
