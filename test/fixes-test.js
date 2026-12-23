'use strict';
// Regression tests for the code quality review fixes (Dec 2026): request handlers that throw
// must answer 500 instead of crashing the server. (Stripe billing is tested in the Pro add-on.)
const { check, done } = require('./_tmpenv'); // must load first: throwaway DB + keys

const crypto = require('node:crypto');
const { server } = require('../src/server');
const db = require('../src/db');

async function main() {
  db.open();
  db.createProduct({ id: 'fixapp' });
  db.createPolicy('fixapp', { name: 'trial', kind: 'trial', days: 7 });
  db.createPolicy('fixapp', { name: 'pro', kind: 'subscription', days: 30 });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  // ---- a handler that throws answers 500 and the server keeps running -------------
  let unhandled = 0;
  const onUnhandled = () => { unhandled++; };
  process.on('unhandledRejection', onUnhandled);
  const realStartTrial = db.startTrial;
  db.startTrial = () => { throw new Error('simulated database failure'); };
  const r1 = await fetch(base + '/v1/products/fixapp/trial', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ hwid: 'PC-1' }) });
  db.startTrial = realStartTrial;
  await new Promise((r) => setTimeout(r, 50));
  check('a handler that throws gets a 500 reply', r1.status === 500);
  check('...and causes no unhandled promise rejection', unhandled === 0);
  const r2 = await fetch(base + '/healthz');
  check('...and the server still answers afterwards', r2.status === 200);
  process.off('unhandledRejection', onUnhandled);

  // ---- trial start is all-or-nothing -----------------------------------------------
  const keysBefore = db.listKeys({ product: 'fixapp' }).length;
  let threw = false;
  try {
    db.transaction(() => { db.startTrial(db.getProduct('fixapp'), 'PC-2'); throw new Error('fail after mint'); });
  } catch { threw = true; }
  check('a failure inside a transaction rolls back the minted trial key', threw && db.listKeys({ product: 'fixapp' }).length === keysBefore);
  const t = db.startTrial(db.getProduct('fixapp'), 'PC-2');
  check('a normal trial start still works', t.ok && !t.existing);

  // ---- one address can only start a few new trials a day -----------------------------
  const fx = db.getProduct('fixapp');
  const got = [1, 2, 3, 4].map((i) => db.startTrial(fx, 'CAP-' + i, null, '203.0.113.9', 3));
  check('the 4th new trial from one address in a day is refused', got.slice(0, 3).every((r) => r.ok) && got[3].reason === 'trial_limit');
  check('...a machine that already has a trial still gets it back', db.startTrial(fx, 'CAP-1', null, '203.0.113.9', 3).ok);
  check('...another address is not affected', db.startTrial(fx, 'CAP-5', null, '198.51.100.7', 3).ok);
  check('...loopback (tunnel without TRUST_PROXY) is never capped', [6, 7, 8, 9].every((i) => db.startTrial(fx, 'CAP-' + i, null, '127.0.0.1', 3).ok));

  // ---- admin actions share one module: same checks and audit log everywhere ----------
  const ops = require('../src/admin-ops');
  const k = ops.mint({ product: 'fixapp', policy: 'pro' }, { via: 'test' });
  ops.perform('ban', k.key, {}, { via: 'cli' });
  const last = db.recentLogs(1)[0];
  check('an admin action is logged with the tool that made it', last.event === 'admin_ban' && last.detail === 'via=cli' && last.key === k.key);
  let code = 0; try { ops.perform('extend', k.key, { days: 0 }, { via: 'cli' }); } catch (e) { code = e.status; }
  check('extend by 0 days is refused with a 400', code === 400);
  code = 0; try { ops.perform('ban', 'NO-SUCH-KEY', {}, { via: 'cli' }); } catch (e) { code = e.status; }
  check('an action on a missing key is refused with a 404', code === 404);
  const before = db.getKey(k.key).expires;
  code = 0; try { ops.perform('extend', k.key, { days: 'abc' }, { via: 'cli' }); } catch (e) { code = e.status; }
  check('a refused action changes nothing', code === 400 && db.getKey(k.key).expires === before);

  // ---- shared body reader: broken JSON gets a 400, not a crash ---------------------
  const bad = await fetch(base + '/v1/products/fixapp/license', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{not json' });
  check('a request with broken JSON gets a 400 reply', bad.status === 400);

  // ---- one key status everywhere ---------------------------------------------------
  const fresh = db.mintKey({ product: 'fixapp', policy: 'pro' });
  check('a key nobody has used yet is "new"', db.keyStatus(fresh) === 'new');
  db.setBanned(fresh.key, true);
  check('a banned key is "banned" everywhere', db.keyStatus(db.getKey(fresh.key)) === 'banned');

  // ---- every /v1 client reply is signed, refusals included ---------------------------
  const kc = require('../src/crypto');
  const { LicenseClient } = require('../sdk/js');
  const P = db.getProduct('fixapp');
  const pubKey = crypto.createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), kc.loadPublicRaw(P)]), format: 'der', type: 'spki' });
  const signed = async (path, body) => {
    const r = await fetch(base + '/v1/products/fixapp/' + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const env = await r.json();
    const ok = typeof env.data === 'string' && crypto.verify(null, Buffer.from(env.data), pubKey, Buffer.from(env.sig, 'base64'));
    return ok ? JSON.parse(env.data) : null;
  };
  const tr = await signed('trial', { hwid: 'PC-SIG', nonce: 'n1' });
  check('a trial reply is signed and echoes the nonce', tr && tr.t === 'trial' && tr.status === 'ok' && tr.nonce === 'n1' && tr.hwid === 'PC-SIG');
  const trBad = await signed('trial', { nonce: 'n2' });
  check('a refused trial is signed too', trBad && trBad.status === 'fail' && trBad.reason === 'bad_request');
  const a = db.mintKey({ product: 'fixapp', policy: 'pro' });
  const off = await signed('offline', { key: a.key, hwid: 'PC-SIG', nonce: 'n3' });
  check('a refused offline request is signed, as type offline_refused', off && off.t === 'offline_refused' && off.reason === 'offline_not_allowed' && off.nonce === 'n3');
  const c = new LicenseClient({ server: base, product: 'fixapp', publicKey: kc.loadPublicRaw(P).toString('base64') });
  let reason = null;
  const realRefusal = await (await fetch(base + '/v1/products/fixapp/offline', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: a.key, hwid: 'PC-SIG' }) })).text();
  try { c.verifyLicenseFile(realRefusal, 'PC-SIG'); } catch (e) { reason = e.reason; }
  check('...and a genuinely signed refusal is still rejected as a license file', reason === 'bad_file');
  reason = null;
  try { await c.requestOfflineLicense(a.key, 'PC-SIG'); } catch (e) { reason = e.reason; }
  check('the JS SDK reports the signed offline refusal reason', reason === 'offline_not_allowed');

  // ---- the server and the panel start together after an upgrade ------------------------------
  {
    const path = require('node:path'), { spawn } = require('node:child_process'), Database = require('better-sqlite3');
    const old = path.join(path.dirname(process.env.KEYSTAMP_DB), 'old.db'), run = () => new Promise((r) => {
      const c = spawn(process.execPath, ['-e', "require('./src/db').open()"], { cwd: path.join(__dirname, '..'), env: { ...process.env, KEYSTAMP_DB: old }, stdio: 'ignore' }); c.on('exit', r);
    });
    await run();
    const d = new Database(old); for (const c of ['lifetime', 'pending_days', 'metadata']) d.exec(`ALTER TABLE keys DROP COLUMN ${c}`); d.close();
    const codes = await Promise.all(Array.from({ length: 8 }, run));
    check('eight processes upgrade the same old database at once and none crashes', codes.every((c) => c === 0));
  }

  server.close();
  done();
}

main().catch((e) => { console.error(e); process.exit(1); });
