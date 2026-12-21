'use strict';
// Backwards-compatibility test: an install upgraded from before products existed.
// Simulates an already-shipped client end-to-end against the original /api/* routes, using the
// same Ed25519 verify and SHA-256/XOR unseal a C client uses. If this passes, upgrading the
// server does not break clients that are already out there.
const { check, done, post } = require('./_tmpenv'); // must load first: uses a throwaway DB + keys
const crypto = require('node:crypto');
const kc = require('../src/crypto');

// Recreate the old layout: keys directly in keys/, original seal format, before the DB opens.
kc.genKeys({ id: 'unity', keys_dir: '', seal_magic: kc.LEGACY_SEAL_MAGIC });

const { server } = require('../src/server');
const db = require('../src/db');

// ---- the client's view of the crypto (mirrors Monocypher + BCrypt SHA-256) --

const SPKI = Buffer.from('302a300506032b6570032100', 'hex');
const PUB = crypto.createPublicKey({ key: Buffer.concat([SPKI, kc.loadPublicRaw({ keys_dir: '' })]), format: 'der', type: 'spki' });
function clientVerify(dataStr, sigB64) {
  return crypto.verify(null, Buffer.from(dataStr, 'utf8'), PUB, Buffer.from(sigB64, 'base64'));
}
function sha256(...b) { const h = crypto.createHash('sha256'); for (const x of b) h.update(x); return h.digest(); }
function clientUnseal(nonce, C, tag, K) {
  const ks = Buffer.alloc(Math.ceil(C.length / 32) * 32 || 32);
  for (let i = 0; i * 32 < C.length; i++) {
    const ctr = Buffer.alloc(4); ctr.writeUInt32LE(i, 0);
    sha256(K, nonce, ctr).copy(ks, i * 32);
  }
  const P = Buffer.alloc(C.length);
  for (let i = 0; i < C.length; i++) P[i] = C[i] ^ ks[i];
  const expect = sha256(Buffer.from('UNITY-SEAL-v1'), K, nonce, P);
  return crypto.timingSafeEqual(expect, tag) ? P : null;
}

async function main() {
  db.open();
  const P = db.defaultProduct();
  check('upgrade adopts the existing keys as product "unity"', !!P && P.id === 'unity' && P.keys_dir === '');
  const proofFor = (nonce) => { const h = kc.loadTextHash(P); return h ? sha256(kc.loadSecret(P), Buffer.from(h, 'hex'), Buffer.from(nonce)).toString('base64') : ''; };

  // A fresh, known key + a sealed blob with a known plaintext.
  const KEYNAME = 'UNITY-TEST-' + crypto.randomBytes(3).toString('hex').toUpperCase();
  db.mintKey({ key: KEYNAME, plan: 'test', days: 30, hwidLocked: true });
  check('new keys get the UNITY- prefix', db.mintKey({}).key.startsWith('UNITY-'));
  const PLAIN = Buffer.from('the-real-offsets-and-gate-token-go-here :: 0xDEADBEEF');
  const sealed = kc.seal(P, PLAIN);

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  console.log('server up at', base);

  // ---- happy path --------------------------------------------------------
  const N1 = crypto.randomBytes(32).toString('base64'); // client freshness nonce
  const init = await post(base, '/api/init', { nonce: N1 });
  check('init signature verifies', clientVerify(init.data, init.sig));
  const initObj = JSON.parse(init.data);
  check('init returns a session + challenge', !!initObj.sessionid && !!initObj.challenge);
  check('init echoes our nonce (bound to our request)', initObj.nonce === N1);

  const lic = await post(base, '/api/license', {
    key: KEYNAME, hwid: 'MACHINE-A', sessionid: initObj.sessionid, challenge: initObj.challenge,
  });
  check('license signature verifies', clientVerify(lic.data, lic.sig));
  const licObj = JSON.parse(lic.data);
  check('license status ok', licObj.status === 'ok');
  check('legacy reply has exactly the original fields, in order',
        Object.keys(licObj).join() === 'v,t,status,challenge,nonce,hwid,plan,expires,secret,epoch,ts');
  check('legacy init reply has exactly the original fields',
        Object.keys(JSON.parse(init.data)).join() === 'v,t,success,sessionid,challenge,nonce,ts');
  check('challenge echoed (bound to our session)', licObj.challenge === initObj.challenge);
  check('license echoes our nonce (client freshness)', licObj.nonce === N1);

  const K = Buffer.from(licObj.secret, 'base64');
  check('secret K matches the server secret', K.equals(kc.loadSecret(P)));
  const recovered = clientUnseal(sealed.nonce, sealed.ciphertext, sealed.tag, K);
  check('unseal with K recovers the blob', !!recovered && recovered.equals(PLAIN));

  // ---- the mitmproxy attack now fails ------------------------------------
  const tampered = lic.data.replace('"status":"ok"', '"status":"ok "'); // any change
  check('forged/tampered reply fails signature', !clientVerify(tampered, lic.sig));
  // A reply with status ok but no valid signature (what a forging proxy produces):
  check('unsigned forged success is rejected', !clientVerify(JSON.stringify({ status: 'ok' }), lic.sig));

  // ---- replay protection -------------------------------------------------
  const replay = await post(base, '/api/license', {
    key: KEYNAME, hwid: 'MACHINE-A', sessionid: initObj.sessionid, challenge: initObj.challenge,
  });
  check('replaying a used session fails', JSON.parse(replay.data).reason === 'bad_session');

  // ---- matched-pair replay now fails the CLIENT nonce check --------------
  // An attacker replays the captured init+license blobs to a client that just generated a
  // fresh nonce N2. The captured license reply still carries the OLD nonce, so the client's
  // "signed nonce must equal mine" check rejects it - the offline replay bypass is closed.
  const N2 = crypto.randomBytes(32).toString('base64');
  const freshInit = await post(base, '/api/init', { nonce: N2 });
  check('replayed login reply carries a stale nonce (client rejects)',
        licObj.nonce !== JSON.parse(freshInit.data).nonce);

  // ---- HWID binding ------------------------------------------------------
  const init2 = await post(base, '/api/init', {});
  const i2 = JSON.parse(init2.data);
  const other = await post(base, '/api/license', {
    key: KEYNAME, hwid: 'MACHINE-B', sessionid: i2.sessionid, challenge: i2.challenge,
  });
  check('second machine is refused (hwid lock)', JSON.parse(other.data).reason === 'hwid_mismatch');

  // ---- bad key -----------------------------------------------------------
  const init3 = await post(base, '/api/init', {});
  const i3 = JSON.parse(init3.data);
  const bad = await post(base, '/api/license', {
    key: 'UNITY-NOPE-NOPE-NOPE-NOPE', hwid: 'MACHINE-A', sessionid: i3.sessionid, challenge: i3.challenge,
  });
  check('invalid key refused', JSON.parse(bad.data).reason === 'invalid_key');

  // ---- heartbeat (periodic re-validation) --------------------------------
  const HN = crypto.randomBytes(16).toString('base64');
  const hb = await post(base, '/api/heartbeat', { key: KEYNAME, hwid: 'MACHINE-A', nonce: HN, proof: proofFor(HN) });
  check('heartbeat signature verifies', clientVerify(hb.data, hb.sig));
  const hbObj = JSON.parse(hb.data);
  check('heartbeat ok, echoes nonce, carries K', hbObj.status === 'ok' && hbObj.nonce === HN && !!hbObj.secret);
  db.setBanned(KEYNAME, true);
  const hb2 = await post(base, '/api/heartbeat', { key: KEYNAME, hwid: 'MACHINE-A', nonce: crypto.randomBytes(16).toString('base64') });
  check('heartbeat fails once banned (client tears down)', JSON.parse(hb2.data).status === 'fail' && JSON.parse(hb2.data).reason === 'banned');
  db.setBanned(KEYNAME, false);

  // ---- heartbeat integrity proof (self-integrity, server-verified) -------
  // With an expected .text hash configured, the server requires proof = SHA256(K || hash || nonce).
  // A correct proof (unpatched client) passes; a wrong one (patched .text) is rejected as tampered.
  const fakeTextHash = crypto.randomBytes(32); // stands in for a measured .text hash
  process.env.KEYSTAMP_TEXT_HASH = fakeTextHash.toString('hex');
  const Kb = kc.loadSecret(P);
  const HN3 = crypto.randomBytes(16).toString('base64');
  const goodProof = sha256(Kb, fakeTextHash, Buffer.from(HN3)).toString('base64');
  const hb3 = await post(base, '/api/heartbeat', { key: KEYNAME, hwid: 'MACHINE-A', nonce: HN3, proof: goodProof });
  check('heartbeat with correct integrity proof passes', JSON.parse(hb3.data).status === 'ok');
  const HN4 = crypto.randomBytes(16).toString('base64');
  const hb4 = await post(base, '/api/heartbeat', { key: KEYNAME, hwid: 'MACHINE-A', nonce: HN4, proof: 'bogus-proof' });
  check('heartbeat with wrong proof is rejected (tampered)', JSON.parse(hb4.data).reason === 'tampered');
  delete process.env.KEYSTAMP_TEXT_HASH;

  // ---- lockdown kill switch ----------------------------------------------
  db.setSetting('lockdown', '1');
  const li = JSON.parse((await post(base, '/api/init', { nonce: 'x' })).data);
  const locked = await post(base, '/api/license', { key: KEYNAME, hwid: 'MACHINE-A', sessionid: li.sessionid, challenge: li.challenge });
  check('lockdown refuses all logins', JSON.parse(locked.data).reason === 'locked');
  const lockedHb = await post(base, '/api/heartbeat', { key: KEYNAME, hwid: 'MACHINE-A', nonce: 'y' });
  check('lockdown kicks running clients (heartbeat)', JSON.parse(lockedHb.data).reason === 'locked');
  db.setSetting('lockdown', '0');

  db.deleteKey(KEYNAME);
  server.close();
  done();
}

main().catch((e) => { console.error(e); process.exit(1); });
