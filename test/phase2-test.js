'use strict';
// Phase 2 features: licensing models (policies), trials, feature flags, floating seats,
// deactivation and offline license files. (The portal and Stripe billing are tested in the Pro add-on.)
const { check, done, post } = require('./_tmpenv'); // must load first: throwaway DB + keys
process.env.KEYSTAMP_PRO_DIR = require('node:path').join(__dirname, 'no-such-addon'); // free build only
process.env.KEYSTAMP_HB_INTERVAL = '60';

const { server } = require('../src/server');
const db = require('../src/db');
const kc = require('../src/crypto');
const { LicenseClient, LicenseError } = require('../sdk/js');

async function refused(promise) {
  try { await promise; return 'ok'; } catch (e) { return e instanceof LicenseError ? e.reason : 'error:' + e.message; }
}

async function main() {
  db.open();
  const P = db.createProduct({ id: 'editor', name: 'Super Editor' });

  // ---- policies ---------------------------------------------------------------
  db.createPolicy('editor', { name: 'trial', kind: 'trial', days: 14, maxMachines: 1, features: ['basic'] });
  db.createPolicy('editor', { name: 'pro-yearly', kind: 'subscription', days: 365, maxMachines: 2, features: ['basic', 'export', 'sync'], offlineDays: 30 });
  db.createPolicy('editor', { name: 'team', kind: 'subscription', days: 365, maxMachines: 0, maxConcurrent: 2, features: ['basic', 'export', 'team'] });
  db.createPolicy('editor', { name: 'lifetime', kind: 'perpetual', maxMachines: 3, features: 'basic,export' });
  check('four policies created', db.listPolicies('editor').length === 4);
  let threw = false; try { db.createPolicy('editor', { name: 'bad', kind: 'trial' }); } catch { threw = true; }
  check('a trial policy without days is rejected', threw);

  const pro = db.mintKey({ product: 'editor', policy: 'pro-yearly' });
  check('minting from a policy copies kind, seats and features',
        pro.kind === 'subscription' && db.seatLimit(pro) === 2 && db.parseFeatures(pro.features).join() === 'basic,export,sync' && pro.expires > db.now() + 364 * 86_400);
  const life = db.mintKey({ product: 'editor', policy: 'lifetime' });
  check('perpetual policy -> key never expires', life.expires == null && life.kind === 'perpetual');

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const c = new LicenseClient({ server: base, product: 'editor', publicKey: kc.loadPublicRaw(P).toString('base64') });

  // ---- feature flags in signed replies ------------------------------------------
  const lic = await c.activate(pro.key, 'PC-1');
  check('signed login reply carries kind + features', lic.kind === 'subscription' && lic.features.includes('export'));
  const hb = await c.heartbeat(pro.key, 'PC-1');
  check('signed heartbeat carries features too', hb.features.includes('sync'));
  db.setFeatures(pro.key, ['basic']);
  check('changing features takes effect at the next heartbeat', (await c.heartbeat(pro.key, 'PC-1')).features.join() === 'basic');

  // ---- trials -------------------------------------------------------------------
  const t1 = await c.startTrial('LAPTOP-9');
  check('self-serve trial returns a key', typeof t1.key === 'string' && t1.expires instanceof Date);
  const tl = await c.activate(t1.key, 'LAPTOP-9');
  check('trial key activates as kind=trial, 14 days', tl.kind === 'trial' && Math.round((tl.expires - Date.now()) / 86_400_000) === 14);
  const t2 = await c.startTrial('LAPTOP-9');
  check('asking again on the same machine returns the SAME trial (no reset)', t2.key === t1.key && t2.existing === true);
  check('another machine gets its own trial', (await c.startTrial('LAPTOP-10')).key !== t1.key);
  db.deletePolicy('editor', 'trial');
  check('no trial policy -> trial refused', (await refused(c.startTrial('NEW-PC'))) === 'no_trial');

  // ---- floating (concurrent) seats -----------------------------------------------
  const team = db.mintKey({ product: 'editor', policy: 'team' });
  check('floating: 1st machine runs', (await refused(c.activate(team.key, 'W1'))) === 'ok');
  check('floating: 2nd machine runs', (await refused(c.activate(team.key, 'W2'))) === 'ok');
  check('floating: 3rd machine refused while 2 are running', (await refused(c.activate(team.key, 'W3'))) === 'concurrent_limit');
  await c.deactivate(team.key, 'W1');
  check('after W1 closes, W3 can run', (await refused(c.activate(team.key, 'W3'))) === 'ok');
  check('W1 heartbeat now refused until it logs in again', (await refused(c.heartbeat(team.key, 'W1'))) === 'concurrent_limit');
  // A machine that crashed (stopped heartbeating) stops counting after the active window.
  db.open().prepare('UPDATE machines SET last_seen = ? WHERE key = ? AND hwid = ?').run(db.now() - db.activeWindowSec() - 5, team.key, 'W2');
  check("a crashed machine's slot frees itself after missed heartbeats", (await refused(c.activate(team.key, 'W4'))) === 'ok');

  // ---- deactivating node-locked seats ---------------------------------------------
  await c.activate(pro.key, 'PC-2');
  check('2-seat key full', (await refused(c.activate(pro.key, 'PC-3'))) === 'seat_limit');
  await c.deactivate(pro.key, 'PC-2');
  check('deactivate frees a node-locked seat', (await refused(c.activate(pro.key, 'PC-3'))) === 'ok');
  for (const h of ['PC-3', 'PC-1']) await c.deactivate(pro.key, h);
  await c.activate(pro.key, 'PC-5');
  check('self-service releases are capped per month', (await refused(c.deactivate(pro.key, 'PC-5'))) === 'release_limit');

  // ---- offline license files --------------------------------------------------------
  const off = db.mintKey({ product: 'editor', policy: 'pro-yearly' });
  const file = await c.requestOfflineLicense(off.key, 'AIRGAP-1');
  const v = c.verifyLicenseFile(file, 'AIRGAP-1');
  check('offline file verifies with no network', v.key === off.key && v.features.includes('export'));
  check('offline file lasts the policy offline_days (30)', Math.round((v.validUntil - Date.now()) / 86_400_000) === 30);
  const tampered = file.replace('AIRGAP-1', 'AIRGAP-2');
  check('edited offline file is rejected', (await refused(Promise.resolve().then(() => c.verifyLicenseFile(tampered, 'AIRGAP-2')))) === 'bad_signature');
  check('offline file on another machine is rejected', (await refused(Promise.resolve().then(() => c.verifyLicenseFile(file, 'OTHER')))) === 'hwid_mismatch');
  check('offline file is rejected after valid_until', (await refused(Promise.resolve().then(() => c.verifyLicenseFile(file, 'AIRGAP-1', new Date(Date.now() + 31 * 86_400_000)))))  === 'expired');
  check('keys without offline_days cannot get a file', (await refused(c.requestOfflineLicense(life.key, 'X'))) === 'offline_not_allowed');
  const floatOff = db.mintKey({ product: 'editor', policy: 'team', offlineDays: 30 });
  check('a machine with a valid offline file cannot give its seat back', (await refused(c.deactivate(off.key, 'AIRGAP-1'))) === 'offline_active');
  check('floating keys cannot get a file, even with offline_days', (await refused(c.requestOfflineLicense(floatOff.key, 'FLOAT-1'))) === 'offline_not_allowed');

  // ---- billing and the portal are in the Pro add-on, not this build -------------------
  check('without the Pro add-on there is no portal page', (await fetch(base + '/portal')).status === 404);
  check('...and no Stripe webhook', (await fetch(base + '/v1/webhooks/stripe', { method: 'POST', body: '{}' })).status === 404);

  // ---- admin API: policies + mint by policy ----------------------------------------------
  process.env.KEYSTAMP_ADMIN_TOKEN = 't0ken';
  require('../src/config').adminApi = true;
  const auth = { authorization: 'Bearer t0ken' };
  const pol = await post(base, '/v1/admin/products/editor/policies', { name: 'starter', kind: 'subscription', days: 30, max_machines: 1, features: ['basic'] }, auth);
  check('admin API creates a policy', pol.name === 'starter' && pol.features.join() === 'basic');
  const mk = await post(base, '/v1/admin/products/editor/keys', { policy: 'starter', email: 'a@b.c' }, auth);
  check('admin API mints from a policy', mk.policy === 'starter' && mk.kind === 'subscription' && mk.max_machines === 1);

  server.close();
  done();
}

main().catch((e) => { console.error(e); process.exit(1); });
