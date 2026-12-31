'use strict';
// Refusals that no other test would miss: the blocklist, lockdown, rate limits, body limits, the
// admin API and Pro gates, and the password check before a credential change.
const { check, done } = require('./_tmpenv'); // must load first: throwaway DB + keys
const crypto = require('node:crypto');
const db = require('../src/db');
const kc = require('../src/crypto');
const cfg = require('../src/config');
const pro = require('../src/pro');
const addon = require('../src/addon');
const adminToken = require('../src/admin-token');
const auth = require('../src/webadmin-auth');
const { server } = require('../src/server');
const { server: panel } = require('../bin/webadmin');

cfg.trustProxy = true; // lets each request below name its own visitor address
const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${s.address().port}`)));

// status 0 = the server hung up, which is also a refusal.
async function call(url, { method = 'POST', body, ip = '198.51.100.1', headers = {} } = {}) {
  try {
    const r = await fetch(url, { method, headers: { 'content-type': 'application/json', 'x-forwarded-for': ip, ...headers }, body: body && JSON.stringify(body) });
    const text = await r.text();
    let data = {}; try { data = JSON.parse(text); } catch {}
    return { status: r.status, data, cookie: r.headers.get('set-cookie') };
  } catch { return { status: 0, data: {} }; }
}

async function clientApi(base) {
  const P = db.createProduct({ id: 'cov' });
  db.createPolicy('cov', { name: 'trial', kind: 'trial', days: 7 });
  const key = db.mintKey({ product: 'cov', maxMachines: 0, offlineDays: 30 }).key;
  // The signed reply's reason, 'ok', or 'unsigned'.
  const ask = async (action, hwid, ip) => {
    const body = { key, hwid, nonce: 'n' };
    if (action === 'license') {
      const s = JSON.parse((await call(`${base}/v1/products/cov/init`, { body: { nonce: 'n' } })).data.data);
      Object.assign(body, { sessionid: s.sessionid, challenge: s.challenge });
    }
    const { data: env } = await call(`${base}/v1/products/cov/${action}`, { body, ip });
    if (!env.sig || !kc.verify(P, env.data, env.sig)) return 'unsigned';
    return JSON.parse(env.data).reason || 'ok';
  };
  const actions = ['license', 'heartbeat', 'trial', 'offline'];
  const all = async (...a) => { const r = []; for (const x of actions) r.push(await ask(x, ...a)); return r; };
  const each = (name, got, want) => { for (const [i, a] of actions.entries()) check(`${a}: ${name}`, got[i] === want); };

  each('a normal machine is served', await all('PC'), 'ok');
  db.blockAdd('hwid', 'PC');
  each('a blocked machine gets a signed refusal', await all('PC'), 'blocked');
  db.blockRemove('hwid', 'PC');
  db.blockAdd('ip', '203.0.113.5');
  each('a blocked address gets a signed refusal', await all('PC', '203.0.113.5'), 'blocked');
  db.setProductLocked('cov', true);
  each('a locked product refuses', await all('PC'), 'locked');
  db.setProductLocked('cov', false);
  db.setSetting('lockdown', '1');
  each('lockdown refuses', await all('PC'), 'locked');
  db.setSetting('lockdown', '0');
  each('works again once unlocked', await all('PC'), 'ok');

  const max = cfg.rateMax;
  cfg.rateMax = 2;
  for (const [route, ip] of [['/api/init', '198.51.100.20'], ['/v1/products/cov/init', '198.51.100.21']]) {
    const codes = [];
    for (let i = 0; i < 3; i++) codes.push((await call(base + route, { body: { nonce: 'n' }, ip })).status);
    check(`${route}: past the allowance the answer is 429 (${codes})`, codes.join() === '200,200,429');
    check(`${route}: another visitor is still served`, (await call(base + route, { body: { nonce: 'n' }, ip: ip + '9' })).status === 200);
  }
  cfg.rateMax = max;

  const big = await call(`${base}/v1/products/cov/heartbeat`, { body: { key, hwid: 'PC', nonce: 'n', pad: 'x'.repeat(1 << 20) }, headers: { connection: 'close' } }); // the server hangs up, so no later request may reuse this one
  check(`license server: a 1 MB body is refused (${big.status})`, big.status !== 200);
  check('...and the server still answers', (await call(`${base}/healthz`, { method: 'GET' })).status === 200);
}

async function gates(base) {
  const url = `${base}/v1/admin/products`, bearer = (t) => ({ method: 'GET', headers: { authorization: 'Bearer ' + t } });
  const good = bearer(adminToken.load());
  check('admin API: off by default, even with the right token', (await call(url, good)).status === 404);
  cfg.adminApi = true;
  check('admin API: on when enabled', (await call(url, good)).status === 200);
  for (let i = 0; i < 10; i++) await call(url, { ...bearer('wrong'), ip: '198.51.100.30' });
  check('admin API: after 10 wrong tokens the right one is refused too', (await call(url, { ...good, ip: '198.51.100.30' })).status === 429);
  check('admin API: another address is not affected', (await call(url, { ...good, ip: '198.51.100.31' })).status === 200);
  cfg.adminApi = false;

  let ran = 0;
  addon.publicRoute('GET', '/portal', ({ res }) => { ran++; res.end('{}'); });
  check('Pro route: 402 without a license, and its code does not run', (await call(`${base}/portal`, { method: 'GET' })).status === 402 && ran === 0);
  const kp = crypto.generateKeyPairSync('ed25519');
  pro.useTestKey(kp.publicKey.export({ format: 'jwk' }).x);
  const body = 'KSPRO1.' + Buffer.from(JSON.stringify({ v: 1, features: ['pro'], expires: null })).toString('base64url');
  pro.install(body + '.' + crypto.sign(null, Buffer.from(body), kp.privateKey).toString('base64url'));
  check('Pro route: runs with a license', (await call(`${base}/portal`, { method: 'GET' })).status === 200 && ran === 1);
}

async function credentials(base) {
  const PW = 'correct horse battery staple', NEW = 'an even longer new passphrase';
  const s = await call(`${base}/admin/api/auth/setup`, { body: { token: adminToken.load(), password: PW } });
  const headers = { cookie: s.cookie.split(';')[0], 'x-csrf-token': s.data.csrf };
  const post = (p, body, ip) => call(`${base}/admin/api/${p}`, { body, ip, headers });

  const key = db.mintKey({ product: 'cov' }).key;
  const big = await post('note', { key, note: 'big', pad: 'x'.repeat(1 << 20) });
  check(`panel: a 1 MB body is refused and changes nothing (${big.status})`, big.status !== 200 && !db.getKey(key).note);

  const secret = (await post('security/totp/start', { password: PW })).data.secret;
  const code = (ahead) => auth.hotp(auth.b32decode(secret), Math.floor(Date.now() / 30_000) + ahead);
  await post('security/totp/enable', { code: code(0) });
  const token = adminToken.load();
  let n = 40;
  for (const password of ['wrong password!!', undefined]) {
    const how = password ? 'the wrong password' : 'no password', ip = '198.51.100.' + n++;
    check(`2FA stays on with a valid code but ${how}`, (await post('security/totp/disable', { password, code: code(1) }, ip)).status === 401 && auth.totpEnabled());
    check(`the password stays with ${how}`, (await post('security/password', { password, next: NEW }, ip)).status === 401 && await auth.verifyPassword(PW));
    check(`the admin token stays with ${how}`, (await post('token/rotate', { password }, ip)).status === 401 && adminToken.load() === token);
  }

  for (let i = 0; i < 5; i++) await post('security/password', { password: 'wrong password!!', next: NEW }, '198.51.100.50');
  check('5 wrong passwords inside a session lock out the right one', (await post('security/password', { password: PW, next: NEW }, '198.51.100.50')).status === 429 && await auth.verifyPassword(PW));

  check('2FA turns off with the password and a code', (await post('security/totp/disable', { password: PW, code: code(1) })).status === 200 && !auth.totpEnabled());
  const rot = await post('token/rotate', { password: PW });
  check('the admin token rotates with the password', rot.status === 200 && rot.data.token !== token && adminToken.load() === rot.data.token);
  check('the password changes with the old one', (await post('security/password', { password: PW, next: NEW })).status === 200 && await auth.verifyPassword(NEW));
}

async function main() {
  db.open();
  const api = await listen(server), web = await listen(panel);
  await clientApi(api);
  await gates(api);
  await credentials(web);
  done();
}
main().catch((e) => { console.error(e); process.exit(1); });
