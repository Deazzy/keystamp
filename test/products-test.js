'use strict';
// Multi-product test: a fresh install licensing two different apps from one server, using the
// JavaScript SDK the way another developer would, plus seats and the HTTP admin API.
const { check, done, post } = require('./_tmpenv'); // must load first: throwaway DB + keys
process.env.KEYSTAMP_ADMIN_API = '1';
process.env.KEYSTAMP_ADMIN_TOKEN = 'test-admin-token-123';

const { server } = require('../src/server');
const db = require('../src/db');
const kc = require('../src/crypto');
const { LicenseClient, LicenseError, unseal } = require('../sdk/js');

async function refused(promise) {
  try { await promise; return 'ok'; } catch (e) { return e instanceof LicenseError ? e.reason : 'error:' + e.message; }
}

async function main() {
  db.open();
  check('fresh install starts with no products', db.listProducts().length === 0);

  const app = db.createProduct({ id: 'photoapp', name: 'Photo App', keyPrefix: 'PHOTO' });
  const game = db.createProduct({ id: 'notes', name: 'Notes Pro' });
  check('each product gets its own signing key',
        !kc.loadPublicRaw(app).equals(kc.loadPublicRaw(game)));
  check('each product gets its own secret K', !kc.loadSecret(app).equals(kc.loadSecret(game)));
  check('keys use the product prefix', db.mintKey({ product: 'photoapp' }).key.startsWith('PHOTO-'));

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const client = (p) => new LicenseClient({ server: base, product: p.id, publicKey: kc.loadPublicRaw(p).toString('base64') });
  const photo = client(app), notes = client(game);

  // ---- happy path through the SDK ------------------------------------------
  const k1 = db.mintKey({ product: 'photoapp', plan: 'pro', days: 30, maxMachines: 2 }).key;
  const lic = await photo.activate(k1, 'PC-1');
  check('SDK activate succeeds', lic.plan === 'pro' && lic.expires instanceof Date);
  check('activate returns the product secret K', lic.secret.equals(kc.loadSecret(app)));
  check('activate reports seats', lic.seats === 2 && lic.seatsUsed === 1);

  const sealed = kc.seal(app, Buffer.from('premium-feature-config'));
  const opened = unseal({ nonce: sealed.nonce, data: sealed.ciphertext, tag: sealed.tag }, lic.secret);
  check('SDK unseal recovers the sealed blob with K', opened && opened.toString() === 'premium-feature-config');
  check('unseal with the wrong K fails', unseal({ nonce: sealed.nonce, data: sealed.ciphertext, tag: sealed.tag }, kc.loadSecret(game)) === null);

  // ---- products are isolated ------------------------------------------------
  check("a photoapp key is invalid for notes", (await refused(notes.activate(k1, 'PC-1'))) === 'invalid_key');
  const wrongKeyClient = new LicenseClient({ server: base, product: 'photoapp', publicKey: kc.loadPublicRaw(game).toString('base64') });
  check("replies don't verify with another product's public key", (await refused(wrongKeyClient.activate(k1, 'PC-1'))) === 'bad_signature');

  // ---- seats ----------------------------------------------------------------
  check('second machine fits in a 2-seat key', (await refused(photo.activate(k1, 'PC-2'))) === 'ok');
  check('third machine is refused (seat_limit)', (await refused(photo.activate(k1, 'PC-3'))) === 'seat_limit');
  check('a known machine can log in again', (await refused(photo.activate(k1, 'PC-1'))) === 'ok');
  db.releaseMachine(k1, 'PC-2');
  check('after releasing a seat the third machine fits', (await refused(photo.activate(k1, 'PC-3'))) === 'ok');
  check('heartbeat from a released machine is refused', (await refused(photo.heartbeat(k1, 'PC-2'))) === 'seat_limit');
  const k1seat = db.mintKey({ product: 'notes', maxMachines: 1 }).key;
  await notes.activate(k1seat, 'A');
  check('1-seat keys keep the original hwid_mismatch reason', (await refused(notes.activate(k1seat, 'B'))) === 'hwid_mismatch');
  const kUnl = db.mintKey({ product: 'notes', maxMachines: 0 }).key;
  let allOk = true;
  for (let i = 0; i < 5; i++) allOk = allOk && (await refused(notes.activate(kUnl, 'M' + i))) === 'ok';
  check('unlimited-seat key works on many machines', allOk);

  // ---- heartbeat + revocation ----------------------------------------------
  check('heartbeat ok', (await refused(photo.heartbeat(k1, 'PC-1'))) === 'ok');
  db.setBanned(k1, true);
  check('heartbeat refused once banned', (await refused(photo.heartbeat(k1, 'PC-1'))) === 'banned');
  db.setBanned(k1, false);
  db.setProductLocked('photoapp', true);
  check('per-product lock refuses that product', (await refused(photo.activate(k1, 'PC-1'))) === 'locked');
  check('...but not the other product', (await refused(notes.activate(kUnl, 'M0'))) === 'ok');
  db.setProductLocked('photoapp', false);
  const kExp = db.mintKey({ product: 'photoapp', days: -1 }).key;
  check('expired key refused', (await refused(photo.activate(kExp, 'PC-1'))) === 'expired');

  // ---- replay protection on v1 ---------------------------------------------
  const init = await post(base, '/v1/products/photoapp/init', { nonce: 'n1' });
  const initObj = JSON.parse(init.data);
  check('v1 replies name the product', initObj.product === 'photoapp');
  const body = { key: k1, hwid: 'PC-1', sessionid: initObj.sessionid, challenge: initObj.challenge };
  await post(base, '/v1/products/photoapp/license', body);
  const again = JSON.parse((await post(base, '/v1/products/photoapp/license', body)).data);
  check('a used session cannot be replayed', again.reason === 'bad_session');
  const i2 = JSON.parse((await post(base, '/v1/products/photoapp/init', {})).data);
  const cross = JSON.parse((await post(base, '/v1/products/notes/license',
    { key: kUnl, hwid: 'M0', sessionid: i2.sessionid, challenge: i2.challenge })).data);
  check("one product's session cannot be used for another", cross.reason === 'bad_session');

  // ---- admin API -----------------------------------------------------------
  const auth = { authorization: 'Bearer test-admin-token-123' };
  const r401 = await fetch(base + '/v1/admin/products', { headers: { authorization: 'Bearer wrong' } });
  check('admin API rejects a wrong token', r401.status === 401);
  const prods = await (await fetch(base + '/v1/admin/products', { headers: auth })).json();
  check('admin API lists products', prods.products.length === 2);
  const minted = await post(base, '/v1/admin/products/notes/keys', { plan: 'team', days: 365, max_machines: 5, note: 'order #1001' }, auth);
  check('admin API mints a key', typeof minted.key === 'string' && minted.key.startsWith('NOTES-') && minted.max_machines === 5);
  check('minted key works in the app', (await refused(notes.activate(minted.key, 'X'))) === 'ok');
  const banned = await post(base, `/v1/admin/keys/${minted.key}/ban`, {}, auth);
  check('admin API bans a key', banned.banned === true);
  const del = await (await fetch(base + `/v1/admin/keys/${minted.key}`, { method: 'DELETE', headers: auth })).json();
  check('admin API deletes a key', del.deleted === true && !db.getKey(minted.key));

  // ---- legacy routes on a fresh install --------------------------------------
  const legacyInit = await post(base, '/api/init', { nonce: 'z' });
  check('old /api/* routes serve the default (first) product', kc.verify(app, legacyInit.data, legacyInit.sig));

  server.close();
  done();
}

main().catch((e) => { console.error(e); process.exit(1); });
