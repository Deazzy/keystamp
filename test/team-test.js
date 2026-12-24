'use strict';
// Team logins (owner + support roles) and named API keys.
const { check, done } = require('./_tmpenv');
process.env.KEYSTAMP_ADMIN_TOKEN = 'test-admin-token-xyz';
process.env.KEYSTAMP_ADMIN_API = '1';

const db = require('../src/db');
const team = require('../src/team');
const { server: panel } = require('../bin/webadmin');
const { server: api } = require('../src/server');

const PW = 'correct horse battery staple', SUP = 'support person passphrase';

async function main() {
  db.open();
  db.createProduct({ id: 'app', name: 'App' });
  await new Promise((r) => panel.listen(0, '127.0.0.1', r));
  await new Promise((r) => api.listen(0, '127.0.0.1', r));
  const pbase = `http://127.0.0.1:${panel.address().port}`, abase = `http://127.0.0.1:${api.address().port}`;
  const call = async (base, p, { method = 'GET', body, headers = {} } = {}) => {
    if (body !== undefined) headers['content-type'] = 'application/json';
    const r = await fetch(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    let data = {}; try { data = await r.json(); } catch {}
    return { status: r.status, data, setCookie: r.headers.get('set-cookie') };
  };
  const as = (s) => (p, o = {}) => call(pbase, p, { ...o, headers: { cookie: s.cookie, 'x-csrf-token': s.csrf } });
  const login = async (user, password) => {
    const r = await call(pbase, '/admin/api/auth/login', { method: 'POST', body: { user, password } });
    return { ...r, cookie: r.setCookie && r.setCookie.split(';')[0], csrf: r.data.csrf };
  };

  // the owner signs in as before: no user name
  await call(pbase, '/admin/api/auth/setup', { method: 'POST', body: { token: 'test-admin-token-xyz', password: PW } });
  const ownerS = await login('', PW);
  check('owner signs in with a blank user name', ownerS.status === 200 && ownerS.data.role === 'owner');
  const owner = as(ownerS);
  const mint = await owner('/admin/api/mint', { method: 'POST', body: { product: 'app', plan: 'pro' } });
  const key = mint.data.key;
  check('owner can mint', mint.status === 200 && !!key);

  // users
  const bad = await owner('/admin/api/team/user-add', { method: 'POST', body: { name: 'a b!', role: 'support', password: PW } });
  check('user names are validated', bad.status === 400);
  check('"owner" is reserved', (await owner('/admin/api/team/user-add', { method: 'POST', body: { name: 'Owner', password: PW } })).status === 400);
  check('adding a user needs the owner password', (await owner('/admin/api/team/user-add', { method: 'POST', body: { name: 'sam', password: 'nope nope nope nope' } })).status === 401);
  const weak = await owner('/admin/api/team/user-add', { method: 'POST', body: { name: 'sam', password: PW, newPassword: 'short' } });
  check('a weak chosen password is refused', weak.status === 400);
  const add = await owner('/admin/api/team/user-add', { method: 'POST', body: { name: 'Sam', role: 'support', password: PW, newPassword: SUP } });
  check('owner adds a support user', add.status === 200 && add.data.name === 'sam' && add.data.password === undefined);
  const gen = await owner('/admin/api/team/user-add', { method: 'POST', body: { name: 'gen', password: PW } });
  check('a password is generated when none is chosen', gen.status === 200 && gen.data.password.length >= 12);
  check('user list shows no hashes', !JSON.stringify((await owner('/admin/api/team/users')).data).includes('scrypt'));

  const supS = await login('sam', SUP);
  check('support user signs in', supS.status === 200 && supS.data.role === 'support');
  check('wrong password for a user is refused', (await login('sam', 'wrong wrong wrong')).status === 401);
  check('unknown user is refused', (await login('nobody', SUP)).status === 401);
  const wa = require('../src/webadmin-auth');
  const left = () => Math.min(wa.failsLeft('127.0.0.1'), wa.failsLeft('::ffff:127.0.0.1'), wa.failsLeft('::1'));
  const before = left();
  await login('sam', SUP);
  check('a team login does not wipe failed password guesses', before < 10 && left() === before);
  const sup = as(supS);
  check('support can read keys', (await sup('/admin/api/keys')).status === 200);
  check('support can read the logs', (await sup('/admin/api/logs')).status === 200);
  check('support can reset machines', (await sup('/admin/api/reset', { method: 'POST', body: { key } })).status === 200);
  check('support can add notes', (await sup('/admin/api/note', { method: 'POST', body: { key, note: 'hi' } })).status === 200);
  check('support can ban and unban', (await sup('/admin/api/ban', { method: 'POST', body: { key, banned: true } })).status === 200 && (await sup('/admin/api/ban', { method: 'POST', body: { key, banned: false } })).status === 200);
  const ban = (who, banned) => who('/admin/api/ban', { method: 'POST', body: { key, banned } }).then((r) => r.status);
  for (const source of ['refund', 'dispute']) {
    db.setBanned(key, true, source);
    check(`support cannot lift or relabel a ${source} ban`, await ban(sup, false) === 403 && await ban(sup, true) === 403 && db.getKey(key).ban_source === source);
    check(`the owner can lift a ${source} ban`, await ban(owner, false) === 200 && !db.getKey(key).banned);
  }
  await ban(sup, true); db.log('billing_refund', { key, product: 'app' }); // refunded while support had it banned
  check('support cannot ban first and lift it after the refund', await ban(sup, false) === 403 && db.getKey(key).banned === 1);
  check('once the owner lifts it, support can ban and unban again', await ban(owner, false) === 200 && await ban(sup, true) === 200 && await ban(sup, false) === 200);
  for (const [name, p, body] of [
    ['mint', '/admin/api/mint', { product: 'app' }], ['delete', '/admin/api/delete', { key }], ['extend', '/admin/api/extend', { key, days: 5 }],
    ['settings save', '/admin/api/settings', { settings: {} }], ['bulk', '/admin/api/bulk', { action: 'delete', keys: [key] }],
    ['policy save', '/admin/api/policy-save', { product: 'app', name: 'x', kind: 'perpetual', maxMachines: 1 }],
    ['product create', '/admin/api/product-create', { id: 'zz' }], ['block', '/admin/api/block', { kind: 'ip', value: '1.2.3.4' }],
    ['lockdown', '/admin/api/lockdown', { on: true }], ['token rotate', '/admin/api/token/rotate', { password: PW }],
    ['backup', '/admin/api/backup', { password: PW }], ['user add', '/admin/api/team/user-add', { name: 'evil', password: PW, newPassword: SUP }],
    ['api key add', '/admin/api/team/apikey-add', { name: 'evil', password: PW }], ['pro install', '/admin/api/pro', { license: 'x' }]]) {
    check(`support is refused: ${name}`, (await sup(p, { method: 'POST', body })).status === 403);
  }
  for (const p of ['/admin/api/settings', '/admin/api/security', '/admin/api/team/users', '/admin/api/team/apikeys', '/admin/api/pro']) {
    check(`support cannot read ${p}`, (await sup(p)).status === 403);
  }
  check('the key survived', !!db.getKey(key));
  check('audit log names the acting user', db.recentLogs(200).some((l) => l.event === 'admin_reset_hwid' && /by=sam/.test(l.detail)) && db.recentLogs(200).some((l) => l.event === 'admin_mint' && /by=owner/.test(l.detail)));

  // A password reset that lands while the old password is still being checked wins.
  const realVerify = wa.verifyPassword;
  wa.verifyPassword = async (...a) => { const ok = await realVerify(...a); wa.verifyPassword = realVerify; await team.resetPassword('gen', 'a brand new passphrase'); return ok; };
  const raced = await login('gen', gen.data.password);
  check('a sign-in with the old password gives no access after a reset', (await as(raced)('/admin/api/keys')).status === 401);
  gen.data.password = 'a brand new passphrase';

  // Every route in the source, as nobody, as support and as the owner without a CSRF token.
  const fs = require('node:fs'), path = require('node:path');
  const src = ['bin/webadmin.js', 'src/team.js'].map((f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8')).join('\n');
  const routes = [...new Set([...src.matchAll(/'(?:GET |POST )?(\/admin\/api\/[a-z0-9/-]*[a-z0-9])'/g)].map((m) => m[1]))].filter((p) => !p.startsWith('/admin/api/auth/') && p !== '/admin/api/session')
    .concat('/admin/api/versions', ...['upload', 'publish', 'unpublish', 'delete'].map((a) => '/admin/api/versions/' + a), '/admin/api/no-such-route');
  const SUPPORT = new Set(['GET overview', 'GET keys', 'GET catalog', 'GET key', 'GET export', 'GET blocklist', 'GET logs', 'GET activity', 'POST ban', 'POST reset', 'POST release', 'POST note']);
  const wrong = [];
  for (const p of routes) for (const method of ['GET', 'POST', 'PUT', 'DELETE']) {
    const body = method === 'GET' ? undefined : {}, may = SUPPORT.has(method + ' ' + p.slice(11));
    const anon = (await call(pbase, p, { method, body })).status, s = (await sup(p, { method, body })).status;
    if (anon !== 401) wrong.push(`nobody ${method} ${p} ${anon}`);
    if ((s === 403) === may) wrong.push(`support ${method} ${p} ${s}`);
    if (method === 'POST' && (await call(pbase, p, { method, body, headers: { cookie: ownerS.cookie } })).status !== 403) wrong.push(`no CSRF ${p}`);
  }
  check(`role matrix over ${routes.length} routes x 4 methods` + (wrong.length ? ': ' + wrong.join('; ') : ''), routes.length > 50 && wrong.length === 0);

  // disable / delete end sessions
  await owner('/admin/api/team/user-disable', { method: 'POST', body: { name: 'sam', on: true } });
  check('disabling a user ends their session', (await sup('/admin/api/keys')).status === 401);
  check('a disabled user cannot sign in', (await login('sam', SUP)).status === 401);
  await owner('/admin/api/team/user-disable', { method: 'POST', body: { name: 'sam', on: false, password: PW } });
  const again = as(await login('sam', SUP));
  check('enabling lets them back in', (await again('/admin/api/keys')).status === 200);
  team.setDisabled('sam', true); // as the CLI would, from another process: no in-memory help
  check('a user disabled elsewhere is refused on the next request', (await again('/admin/api/keys')).status === 401);
  const pwr = await owner('/admin/api/team/user-password', { method: 'POST', body: { name: 'sam', password: PW } });
  check('owner resets a password (generated)', pwr.status === 200 && pwr.data.password.length >= 12);
  check('delete removes the user', (await owner('/admin/api/team/user-remove', { method: 'POST', body: { name: 'sam' } })).status === 200 && !team.getUser('sam'));
  check('owner keeps working', (await owner('/admin/api/keys')).status === 200);

  // API keys
  const mk = async (name, scope) => (await owner('/admin/api/team/apikey-add', { method: 'POST', body: { name, scope, password: PW } })).data;
  const full = await mk('ci', 'full'), read = await mk('dash', 'read');
  check('token has the ksk_<id>_<secret> shape', /^ksk_[0-9a-f]{12}_[A-Za-z0-9_-]{32}$/.test(full.token));
  check('only a hash of the secret is stored', !JSON.stringify(db.open().prepare('SELECT * FROM api_keys').all()).includes(full.token.slice(-32)));
  const bearer = (t) => ({ authorization: 'Bearer ' + t });
  const post = (t, p, body) => call(abase, p, { method: 'POST', body, headers: bearer(t) });
  const fm = await post(full.token, '/v1/admin/products/app/keys', { plan: 'pro' });
  check('a full key can mint', fm.status === 201);
  check('a full key can GET', (await call(abase, '/v1/admin/products', { headers: bearer(full.token) })).status === 200);
  check('a read key can GET', (await call(abase, '/v1/admin/products', { headers: bearer(read.token) })).status === 200);
  check('a read key gets 403 on POST', (await post(read.token, '/v1/admin/products/app/keys', { plan: 'pro' })).status === 403);
  check('a read key gets 403 on DELETE', (await call(abase, '/v1/admin/keys/' + fm.data.key, { method: 'DELETE', headers: bearer(read.token) })).status === 403);
  check('a wrong secret is 401', (await call(abase, '/v1/admin/products', { headers: bearer(`ksk_${full.id}_${'A'.repeat(32)}`) })).status === 401);
  check('an unknown id is 401', (await call(abase, '/v1/admin/products', { headers: bearer(`ksk_${'0'.repeat(12)}_${'A'.repeat(32)}`) })).status === 401);
  check('the old admin token still works', (await call(abase, '/v1/admin/products', { headers: bearer('test-admin-token-xyz') })).status === 200);
  const lu = team.listApiKeys().find((k) => k.id === full.id);
  check('last_used is recorded', lu.last_used > 0 && team.listApiKeys().find((k) => k.id === read.id).last_used > 0);
  check('the audit log says which key', db.recentLogs(50).some((l) => l.event === 'admin_mint' && /via=api:ci/.test(l.detail)));
  check('support cannot revoke', (await as(await login('gen', gen.data.password))('/admin/api/team/apikey-revoke', { method: 'POST', body: { id: full.id } })).status === 403);
  check('revoking works', (await owner('/admin/api/team/apikey-revoke', { method: 'POST', body: { id: full.id } })).status === 200);
  check('a revoked key is 401', (await call(abase, '/v1/admin/products', { headers: bearer(full.token) })).status === 401);
  check('the other key is unaffected', (await call(abase, '/v1/admin/products', { headers: bearer(read.token) })).status === 200);
  check('tokens and secrets are never logged', !JSON.stringify(db.recentLogs(500)).includes(full.token.slice(-32)) && !JSON.stringify(db.recentLogs(500)).includes(read.token.slice(-32)));

  done();
}
main().catch((e) => { console.error(e); process.exit(1); });
