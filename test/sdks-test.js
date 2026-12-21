'use strict';
// Runs the Python and Go SDK examples against a live test server, so all three SDKs are checked
// against the same protocol. Skips a language whose toolchain isn't installed.
const { check, done } = require('./_tmpenv'); // must load first: throwaway DB + keys
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { server } = require('../src/server');
const db = require('../src/db');
const kc = require('../src/crypto');

function has(cmd, args) { const r = spawnSync(cmd, args, { encoding: 'utf8' }); return r.status === 0; }

async function main() {
  db.open();
  const P = db.createProduct({ id: 'sdkapp' });
  db.createPolicy('sdkapp', { name: 'pro', kind: 'subscription', days: 30, maxMachines: 3, features: ['export'], offlineDays: 7, metadata: { tier: 'gold' } });
  db.createPolicy('sdkapp', { name: 'trial', kind: 'trial', days: 7 });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const pub = kc.loadPublicRaw(P).toString('base64');

  const run = (cmd, args, cwd) => new Promise((resolve) => {
    const { spawn } = require('node:child_process');
    const ch = spawn(cmd, args, { cwd, env: { ...process.env, GOFLAGS: '-mod=mod' } });
    let out = '';
    ch.stdout.on('data', (d) => { out += d; });
    ch.stderr.on('data', (d) => { out += d; });
    ch.on('close', (code) => resolve({ code, out }));
  });

  // ---- JavaScript high-level API: saved key, offline grace, refusal handling, friendly errors ----
  {
    const { Keystamp, LicenseError, machineId } = require('../sdk/js');
    const os = require('node:os');
    const fs = require('node:fs');
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-js-'));
    const key = db.mintKey({ product: 'sdkapp', policy: 'pro' }).key;
    const opts = { server: base, product: 'sdkapp', publicKey: pub, cacheDir, heartbeat: false };
    const mid = machineId('sdkapp', cacheDir);
    check('JS: machineId is 32 hex chars and stable', /^[0-9a-f]{32}$/.test(mid) && mid === machineId('sdkapp', cacheDir));
    const ks = new Keystamp(opts);
    const lic = await ks.activate(key);
    check('JS: activate() unlocks and saves the key', lic.has('export') && !lic.offline && ks.savedKey === key);
    check('JS: the signed metadata reaches the app', lic.meta && lic.meta.tier === 'gold');
    const again = await new Keystamp(opts).check();
    check('JS: check() uses the saved key on the next start', again.plan === lic.plan && !again.offline);
    const off = await new Keystamp({ ...opts, server: 'http://127.0.0.1:1' }).check();
    check('JS: check() works offline from the signed cache', off.offline && off.has('export') && off.offlineUntil > new Date());
    let e1 = null; try { await new Keystamp({ ...opts, server: 'http://127.0.0.1:1', offlineGraceDays: 0 }).check(); } catch (e) { e1 = e; }
    check('JS: offlineGraceDays: 0 refuses when offline', e1 instanceof LicenseError && e1.reason === 'offline' && /internet/.test(e1.userMessage));
    let e2 = null; try { await new Keystamp(opts).activate('NOPE-NOPE'); } catch (e) { e2 = e; }
    check('JS: a bad key gives reason + a customer-friendly message', e2 && e2.reason === 'invalid_key' && /typos/.test(e2.message) && ks.savedKey === key);
    db.setBanned(key, true);
    let e3 = null; try { await new Keystamp(opts).check(); } catch (e) { e3 = e; }
    let e4 = null; try { await new Keystamp({ ...opts, server: 'http://127.0.0.1:1' }).check(); } catch (e) { e4 = e; }
    check('JS: a banned key is refused and loses its offline grace', e3 && e3.reason === 'banned' && e4 && e4.reason === 'offline');
    db.setBanned(key, false);
    // Heartbeat: a ban mid-session fires 'revoked'.
    const live = new Keystamp({ ...opts, heartbeat: true });
    await live.activate(key);
    live.license.heartbeatSec = 0.05; live._schedule();
    db.setBanned(key, true);
    const revoked = await new Promise((r) => { live.on('revoked', r); setTimeout(() => r(null), 3000); });
    check("JS: a ban mid-session emits 'revoked' with a reason", revoked && revoked.reason === 'banned');
    live.stop();
    const tk = await new Keystamp({ ...opts, cacheDir: cacheDir + '-t' }).startTrial();
    check('JS: startTrial() activates a trial in one call', tk.kind === 'trial');
  }

  const tmpCache = (tag) => require('node:fs').mkdtempSync(path.join(require('node:os').tmpdir(), `ks-${tag}-`));
  // ---- `npm run snippet`: the generated quickstarts run as-is ----
  const runEnv = (cmd, args, env) => new Promise((resolve) => {
    const ch = require('node:child_process').spawn(cmd, args, { env });
    let stdout = '', stderr = '';
    ch.stdout.on('data', (d) => { stdout += d; });
    ch.stderr.on('data', (d) => { stderr += d; });
    ch.on('close', (status) => resolve({ status, stdout, stderr }));
  });
  const quickEnv = (dir) => ({ ...process.env, KEYSTAMP_QUICKSTART_ONCE: '1', HOME: dir, XDG_CONFIG_HOME: dir, LOCALAPPDATA: dir });
  {
    const dir = tmpCache('snip-js');
    require('node:fs').copyFileSync(path.join(__dirname, '..', 'sdk', 'js', 'index.js'), path.join(dir, 'index.js'));
    const g = spawnSync(process.execPath, [path.join(__dirname, '..', 'sdk', 'snippet.js'), '--lang', 'js', '--product', 'sdkapp', '--server', base, '--out', path.join(dir, 'app.js')], { encoding: 'utf8' });
    const key = db.mintKey({ product: 'sdkapp', policy: 'pro' }).key;
    // The key goes in through the environment, never the command line (other users can see argv).
    const r = await runEnv(process.execPath, [path.join(dir, 'app.js')], { ...quickEnv(dir), KEYSTAMP_LICENSE_KEY: key });
    const r2 = await runEnv(process.execPath, [path.join(dir, 'app.js')], quickEnv(dir));
    const r3 = await runEnv(process.execPath, [path.join(dir, 'app.js')], { ...quickEnv(dir), KEYSTAMP_LICENSE_KEY: 'NOPE-NOPE' });
    if (g.status !== 0 || !/Licensed: pro/.test(r.stdout)) console.log(g.stderr, r.stdout, r.stderr);
    check('snippet: generated JS quickstart activates, then re-checks the saved key', g.status === 0 && /Licensed: pro/.test(r.stdout) && /Export is unlocked/.test(r.stdout) && /Licensed: pro/.test(r2.stdout));
    check('snippet: a bad key prints a customer-friendly message', r3.status === 1 && /typos/.test(r3.stdout));
  }

  const python = ['python3', 'python', 'py'].find((p) => has(p, ['-c', 'import cryptography']));
  if (python) {
    const key = db.mintKey({ product: 'sdkapp', policy: 'pro' }).key;
    const key2 = db.mintKey({ product: 'sdkapp', policy: 'pro' }).key;
    const r = await run(python, [path.join(__dirname, '..', 'sdk', 'python', 'selftest.py'), base, 'sdkapp', pub, key, 'PY-MACHINE', key2, tmpCache('py')]);
    if (r.code !== 0) console.log(r.out);
    check('Python SDK: activate, heartbeat, offline, trial, deactivate, forgery checks, easy API', r.code === 0 && r.out.includes('ALL OK'));
    const dir = tmpCache('snip-py');
    require('node:fs').copyFileSync(path.join(__dirname, '..', 'sdk', 'python', 'keystamp.py'), path.join(dir, 'keystamp.py'));
    spawnSync(process.execPath, [path.join(__dirname, '..', 'sdk', 'snippet.js'), '--lang', 'python', '--product', 'sdkapp', '--server', base, '--out', path.join(dir, 'app.py')]);
    const key3 = db.mintKey({ product: 'sdkapp', policy: 'pro' }).key;
    const q = await runEnv(python, [path.join(dir, 'app.py')], { ...quickEnv(dir), KEYSTAMP_LICENSE_KEY: key3 });
    if (!/Licensed: pro/.test(q.stdout)) console.log(q.stdout, q.stderr);
    check('snippet: generated Python quickstart runs', q.status === 0 && /Licensed: pro/.test(q.stdout));
  } else console.log('  skip  Python SDK (python + `pip install cryptography` not found)');

  if (has('go', ['version'])) {
    const key = db.mintKey({ product: 'sdkapp', policy: 'pro' }).key;
    const key2 = db.mintKey({ product: 'sdkapp', policy: 'pro' }).key;
    const r = await run('go', ['run', './selftest', base, 'sdkapp', pub, key, 'GO-MACHINE', key2, tmpCache('go')], path.join(__dirname, '..', 'sdk', 'go'));
    if (r.code !== 0) console.log(r.out);
    check('Go SDK: activate, heartbeat, offline, trial, deactivate, forgery checks, easy API', r.code === 0 && r.out.includes('ALL OK'));
  } else console.log('  skip  Go SDK (go not installed)');

  if (has('dotnet', ['--version'])) {
    const key = db.mintKey({ product: 'sdkapp', policy: 'pro' }).key;
    const key2 = db.mintKey({ product: 'sdkapp', policy: 'pro' }).key;
    const r = await run('dotnet', ['run', '--project', 'selftest', '--', base, 'sdkapp', pub, key, 'CS-MACHINE', key2, tmpCache('cs')], path.join(__dirname, '..', 'sdk', 'csharp'));
    if (r.code !== 0) console.log(r.out);
    check('C# SDK: Ed25519 vectors, activate, heartbeat, trial, deactivate, forgery checks, easy API', r.code === 0 && r.out.includes('ALL OK'));
  } else console.log('  skip  C# SDK (dotnet not installed)');

  {
    // C++: build the header-only SDK's self-check if a compiler, libcurl and OpenSSL are present.
    const exe = path.join(tmpCache('cpp'), 'selftest');
    const src = path.join(__dirname, '..', 'sdk', 'cpp', 'selftest', 'selftest.cpp');
    const cxx = ['c++', 'g++', 'clang++'].find((c) => has(c, ['--version']));
    const built = cxx && spawnSync(cxx, ['-std=c++17', '-O1', '-o', exe, src, '-lcurl', '-lcrypto', '-lpthread'], { encoding: 'utf8' }).status === 0;
    if (built) {
      const key = db.mintKey({ product: 'sdkapp', policy: 'pro' }).key;
      const key2 = db.mintKey({ product: 'sdkapp', policy: 'pro' }).key;
      const r = await run(exe, [base, 'sdkapp', pub, key, 'CPP-MACHINE', key2, tmpCache('cppc')]);
      if (r.code !== 0) console.log(r.out);
      check('C++ SDK: activate, heartbeat, trial, deactivate, forgery checks, easy API', r.code === 0 && r.out.includes('ALL OK'));
    } else console.log('  skip  C++ SDK (needs a C++17 compiler with libcurl and OpenSSL dev headers)');
  }

  server.close();
  done();
}

main().catch((e) => { console.error(e); process.exit(1); });
