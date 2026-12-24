'use strict';
// Checks for the server review: seats held by admin-made offline files, bad and oversized input,
// and the audit entry for policies changed through the admin API.
const { check, done } = require('./_tmpenv');
process.env.KEYSTAMP_ADMIN_API = '1';
process.env.KEYSTAMP_ADMIN_TOKEN = 'throwaway';
const net = require('node:net');
const cfg = require('../src/config');
const db = require('../src/db');
const kc = require('../src/crypto');
const offline = require('../src/offline');
const { server, rateHits } = require('../src/server');

// Sends raw text, so bad paths and unfinished bodies reach the server as written.
function raw(text) {
  return new Promise((resolve) => {
    let out = '';
    const c = net.connect(server.address().port, '127.0.0.1', () => c.write(text));
    const timer = setTimeout(() => c.destroy(), 3000);
    c.on('data', (d) => { out += d; setTimeout(() => c.destroy(), 50); });
    c.on('error', () => {});
    c.on('close', () => { clearTimeout(timer); resolve(out); });
  });
}
async function call(method, url, body = '') {
  const out = await raw(`${method} ${url} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer throwaway\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  let json = {};
  try { json = JSON.parse(/\{.*\}/s.exec(out)[0]); } catch { /* no JSON in the reply */ }
  return { code: Number((/^HTTP\/1\.1 (\d+)/.exec(out) || [])[1] || 0), json };
}
// Keeps sending a body that never ends. Resolves true if the server hangs up within 3 seconds.
function endlessBody() {
  return new Promise((resolve) => {
    const c = net.connect(server.address().port, '127.0.0.1');
    c.write('POST /v1/products/app/license HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n');
    const feed = setInterval(() => c.write(`4000\r\n${'a'.repeat(16_384)}\r\n`), 5);
    const end = (cut) => { clearInterval(feed); clearTimeout(timer); c.destroy(); resolve(cut); };
    const timer = setTimeout(() => end(false), 3000);
    c.resume();
    c.on('error', () => {});
    c.on('close', () => end(true));
  });
}

async function main() {
  db.open();
  const p = db.createProduct({ id: 'app' });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  const file = async (key, hwid) => (await call('POST', `/v1/admin/keys/${key}/offline`, JSON.stringify({ hwid, days: 30 }))).code;

  // ---- offline files and seats ---------------------------------------------------------------
  const one = db.mintKey({ product: 'app', maxMachines: 1 }).key;
  check('offline: an admin file for a new machine is issued', await file(one, 'pc1') === 200);
  check('offline: it takes the seat', db.evaluateKey(p, one, 'pc2').reason === 'hwid_mismatch');
  check('offline: a second machine is refused with 409', await file(one, 'pc2') === 409);
  check('offline: the same machine gets its file again', await file(one, 'pc1') === 200 && db.machinesOf(one).length === 1);
  check('offline: that machine can still log in', db.evaluateKey(p, one, 'pc1').ok);
  const unlimited = db.mintKey({ product: 'app', maxMachines: 0 }).key;
  check('offline: an unlimited key serves any number of machines', await file(unlimited, 'a') === 200 && await file(unlimited, 'b') === 200);
  const floating = db.mintKey({ product: 'app', maxMachines: 0, maxConcurrent: 1 }).key;
  check('offline: a floating key gets an admin file without using a running slot',
    await file(floating, 'a') === 200 && db.evaluateKey(p, floating, 'b').ok);
  const timed = db.mintKey({ product: 'app', maxMachines: 1, machineTimeoutDays: 1 }).key;
  db.evaluateKey(p, timed, 'old');
  db.q('UPDATE machines SET last_seen = ? WHERE key = ?').run(db.now() - 2 * 86_400, timed);
  check('offline: a machine that timed out frees its seat for the file', await file(timed, 'new') === 200);
  const banned = db.mintKey({ product: 'app', maxMachines: 1 }).key;
  db.evaluateKey(p, banned, 'pc1');
  const stale = db.getKey(banned); // read before the ban
  db.setBanned(banned, true);
  check('offline: no file for a banned key', await file(banned, 'pc1') === 409);
  let reason = '';
  try { offline.issue(p, stale, 'pc1', 30); } catch (e) { reason = e.message; }
  check('offline: issue() itself refuses it, even with a row read before the ban', reason === 'This key is banned.');

  // ---- oversized bodies ----------------------------------------------------------------------
  const big = JSON.stringify({ nonce: 'n', key: 'a'.repeat(9000), hwid: 'h' });
  const sessions = () => db.q('SELECT COUNT(*) c FROM sessions').get().c;
  const before = sessions();
  for (const url of ['/v1/products/app/license', '/v1/products/app/init', '/api/init', '/v1/admin/products/app/keys']) {
    const r = await call('POST', url, big);
    check(`a body over 8 KB is a 400: ${url}`, r.code === 400 && r.json.error === 'bad request');
  }
  check('a body over 8 KB creates no session', sessions() === before);
  check('an endless body is cut off', await endlessBody());

  // ---- bad input -----------------------------------------------------------------------------
  const errors = [], realError = console.error;
  console.error = (...a) => errors.push(a.join(' '));
  for (const f of ['key', 'hwid', 'sessionid', 'challenge', 'version']) {
    check(`an object that can't be text as ${f} is a 400`, (await call('POST', '/v1/products/app/license', `{"${f}":{"toString":1}}`)).code === 400);
  }
  check('a broken %-escape in an admin path is a 400', (await call('GET', '/v1/admin/keys/%E0')).code === 400);
  check('the path // is a 400', (await call('GET', '//')).code === 400);
  const max = cfg.rateMax;
  cfg.rateMax = 0; rateHits.clear();
  check('the path // counts towards the rate limit', (await call('GET', '//')).code === 429);
  cfg.rateMax = max; rateHits.clear();
  console.error = realError;
  check('none of these write to the error log', errors.length === 0);
  const bad = (await call('POST', '/v1/products/app/init', '{bad')).json;
  check('init still answers unreadable JSON with a signed reply', kc.verify(p, bad.data, bad.sig));

  // ---- audit log -----------------------------------------------------------------------------
  const saves = () => db.recentLogs(50).filter((l) => l.event === 'admin_policy_save');
  await call('POST', '/v1/admin/products/app/policies', '{"name":"bad name!"}');
  check('a refused policy is not logged', saves().length === 0);
  await call('POST', '/v1/admin/products/app/policies', '{"name":"team","max_machines":0}');
  check('a policy saved through the admin API is in the audit log',
    saves().length === 1 && saves()[0].detail === 'via=admin_api team' && saves()[0].product === 'app');

  server.close(); server.closeAllConnections();
  done();
}

main().catch((e) => { console.error(e); process.exit(1); });
