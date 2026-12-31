'use strict';
// Web panel features: apps and plans, bulk key actions, the Pro gate, CSV export, runtime
// settings and backups. Customers, Sales and Alerts live in the Pro add-on and are tested there.
const { check, done } = require('./_tmpenv'); // must load first: throwaway DB + keys
process.env.KEYSTAMP_PRO_DIR = require('node:path').join(__dirname, 'no-such-addon'); // free build only
process.env.KEYSTAMP_ADMIN_TOKEN = 'test-admin-token-xyz';

const crypto = require('node:crypto');
const db = require('../src/db');
const pro = require('../src/pro');
const team = require('../src/team');
const { server, csv, cleanup } = require('../bin/webadmin');

const PW = 'correct horse battery staple';

async function main() {
  db.open();
  db.createProduct({ id: 'app', name: 'App' });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  let cookie = '', csrf = '';
  const req = async (p, { method = 'GET', body } = {}) => {
    const headers = { cookie };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (method === 'POST') { headers['x-csrf-token'] = csrf; headers.origin = base; }
    const r = await fetch(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    let data = {}; try { data = JSON.parse(text); } catch {}
    return { status: r.status, data, text, headers: r.headers };
  };
  const setup = await fetch(base + '/admin/api/auth/setup', { method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify({ token: 'test-admin-token-xyz', password: PW }) });
  cookie = setup.headers.get('set-cookie').split(';')[0];
  csrf = (await setup.json()).csrf;

  // ---- apps and plans ---------------------------------------------------------------
  check('create an app', (await req('/admin/api/product-create', { method: 'POST', body: { id: 'photoflow', name: 'PhotoFlow' } })).status === 200 && !!db.getProduct('photoflow'));
  check('a bad app id is refused with a message', (await req('/admin/api/product-create', { method: 'POST', body: { id: '9 bad' } })).status === 400);
  check('rename an app', (await req('/admin/api/product-rename', { method: 'POST', body: { product: 'photoflow', name: 'Photo Flow' } })).status === 200 && db.getProduct('photoflow').name === 'Photo Flow');
  check('make it the default app', (await req('/admin/api/product-default', { method: 'POST', body: { product: 'photoflow' } })).status === 200 && db.defaultProduct().id === 'photoflow');
  const pol = await req('/admin/api/policy-save', { method: 'POST', body: { product: 'photoflow', name: 'pro', kind: 'subscription', days: 365, maxMachines: 2, features: ['export'] } });
  check('create a plan', pol.status === 200 && db.getPolicy('photoflow', 'pro').max_machines === 2);
  check('a subscription plan without days is refused', (await req('/admin/api/policy-save', { method: 'POST', body: { product: 'photoflow', name: 'bad', kind: 'subscription' } })).status === 400);
  await req('/admin/api/policy-save', { method: 'POST', body: { product: 'photoflow', name: 'pro', kind: 'subscription', days: 30, maxMachines: 3 } });
  check('edit a plan', db.getPolicy('photoflow', 'pro').days === 30 && db.getPolicy('photoflow', 'pro').max_machines === 3);
  await req('/admin/api/policy-save', { method: 'POST', body: { product: 'photoflow', name: 'old', kind: 'perpetual', maxMachines: 1 } });
  check('delete a plan', (await req('/admin/api/policy-delete', { method: 'POST', body: { product: 'photoflow', name: 'old' } })).status === 200 && !db.getPolicy('photoflow', 'old'));

  // ---- Lemon Squeezy style addresses --------------------------------------------------
  const ls = (body) => req('/admin/api/product-ls', { method: 'POST', body });
  const inCatalog = async (id) => (await req('/admin/api/catalog')).data.products.find((p) => p.id === id).ls;
  check('the addresses start off', JSON.stringify(await inCatalog('photoflow')) === '{"on":false,"hideBuyer":false,"lastUsed":null}');
  const lsOn = await ls({ product: 'photoflow', on: true });
  check('turn them on for one app only', lsOn.status === 200 && lsOn.data.ok && lsOn.data.ls.on === true && (await inCatalog('photoflow')).on && !(await inCatalog('app')).on);
  const lsHide = await ls({ product: 'photoflow', hideBuyer: true });
  check('hiding the buyer leaves them on', lsHide.data.ls.on === true && lsHide.data.ls.hideBuyer === true);
  check('the change is logged', db.recentLogs(5).some((l) => l.event === 'admin_ls_api' && l.product === 'photoflow' && /^on, buyer details hidden/.test(l.detail)));
  const lsBad = [];
  for (const b of [{}, { on: 'false' }, { on: 1 }, { on: null }, { on: false, hideBuyer: 'yes' }]) if ((await ls({ product: 'photoflow', ...b })).status !== 400) lsBad.push(JSON.stringify(b));
  for (const product of ['nope', undefined, ['photoflow'], '']) if ((await ls({ product, on: false })).status !== 404) lsBad.push(String(product));
  check('only true or false, and only an app that exists' + (lsBad.length ? ': ' + lsBad.join(' ') : ''), lsBad.length === 0 && (await inCatalog('photoflow')).on);
  const noCsrf = await fetch(base + '/admin/api/product-ls', { method: 'POST', headers: { cookie, 'content-type': 'application/json', origin: base }, body: '{"product":"photoflow","on":false}' });
  const crossSite = await fetch(base + '/admin/api/product-ls', { method: 'POST', headers: { cookie, 'x-csrf-token': csrf, 'content-type': 'application/json', origin: 'https://evil.example' }, body: '{"product":"photoflow","on":false}' });
  check('it needs the CSRF token and our own page', noCsrf.status === 403 && crossSite.status === 403 && (await inCatalog('photoflow')).on);
  // sign support in for real: the route must be closed to a signed-in support user
  await team.addUser('helper', 'support', PW + ' too');
  const helper = await fetch(base + '/admin/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify({ user: 'helper', password: PW + ' too' }) });
  const asHelper = await fetch(base + '/admin/api/product-ls', { method: 'POST', headers: { cookie: helper.headers.get('set-cookie').split(';')[0], 'x-csrf-token': (await helper.json()).csrf, 'content-type': 'application/json', origin: base }, body: '{"product":"photoflow","on":false}' });
  check('support cannot change it', helper.status === 200 && asHelper.status === 403 && (await inCatalog('photoflow')).on);

  // ---- new keys -------------------------------------------------------------------
  const custom = await req('/admin/api/mint', { method: 'POST', body: { product: 'photoflow', plan: 'vip', email: 'buyer@example.com' } });
  check('a custom key keeps the customer email', custom.status === 200 && db.getKey(custom.data.key).email === 'buyer@example.com');
  const nKeys = db.listKeys().length;
  check('a key with a mistyped length is refused', (await req('/admin/api/mint', { method: 'POST', body: { product: 'photoflow', days: '3O' } })).status === 400 && db.listKeys().length === nKeys);
  check('a plan with a mistyped length is refused', (await req('/admin/api/policy-save', { method: 'POST', body: { product: 'photoflow', name: 'typo', kind: 'perpetual', days: '3O' } })).status === 400 && !db.getPolicy('photoflow', 'typo'));
  check('the panel never says "ago" twice', !/ago\([^)]*\) \+ ' ago/.test((await req('/assets/app.js')).text));

  const zero = await req('/admin/api/mint', { method: 'POST', body: { product: 'photoflow', days: 0 } });
  check('days: 0 never makes a lifetime key', zero.status === 400 || db.getKey(zero.data.key).expires != null);
  const seatsOf = async (extra) => { const r = await req('/admin/api/policy-save', { method: 'POST', body: { product: 'photoflow', name: 'seats', kind: 'perpetual', ...extra } }); return r.status === 200 ? r.data.policy.max_machines : r.status; };
  check('only an explicit 0 makes a plan unlimited', (await seatsOf({ maxMachines: 0 })) === 0 && (await seatsOf({})) === 1 && (await seatsOf({ maxMachines: '' })) === 1 && (await seatsOf({ maxMachines: '2' })) === 2);
  for (const f of ['maxMachines', 'maxConcurrent', 'offlineDays', 'max_ips', 'ip_timeout_days', 'machine_timeout_days']) {
    for (const v of ['1O', -1, 2.5, [], {}, true]) if ((await seatsOf({ [f]: v })) !== 400) check(`a plan with ${f} = ${JSON.stringify(v)} is refused`, false);
  }

  // ---- bulk actions ---------------------------------------------------------------
  const ks = [1, 2, 3].map(() => db.mintKey({ product: 'photoflow', policy: 'pro', email: 'Ann@Example.com' }).key);
  const b1 = await req('/admin/api/bulk', { method: 'POST', body: { action: 'ban', keys: [...ks, 'NOPE-KEY'] } });
  check('bulk ban bans every key and reports the unknown one', b1.data.ok === 3 && b1.data.failed.length === 1 && ks.every((k) => db.getKey(k).banned === 1));
  const before = db.getKey(ks[0]).expires;
  await req('/admin/api/bulk', { method: 'POST', body: { action: 'extend', keys: ks, days: 10 } });
  check('bulk extend adds days to each key', db.getKey(ks[0]).expires === before + 10 * 86_400);
  check('bulk extend with bad days is refused', (await req('/admin/api/bulk', { method: 'POST', body: { action: 'extend', keys: ks, days: 0 } })).status === 400);
  const forever = db.mintKey({ product: 'photoflow' }).key, soon = db.getKey(ks[1]).expires;
  const one = await req('/admin/api/extend', { method: 'POST', body: { key: forever, days: 30 } });
  check('adding days to a lifetime key is refused and it stays lifetime', one.status === 409 && db.getKey(forever).expires === null);
  const mixed = await req('/admin/api/bulk', { method: 'POST', body: { action: 'extend', keys: [forever, ks[1]], days: 10 } });
  check('bulk extend skips lifetime keys and extends the rest', mixed.data.ok === 1 && mixed.data.failed[0].key === forever && db.getKey(forever).expires === null && db.getKey(ks[1]).expires === soon + 10 * 86_400);
  await req('/admin/api/lifetime', { method: 'POST', body: { key: ks[2] } });
  check('a key the owner makes lifetime is marked, so billing leaves it alone', db.getKey(ks[2]).lifetime === 1 && db.getKey(ks[2]).expires === null && !db.getKey(forever).lifetime);
  check('an unknown bulk action is refused', (await req('/admin/api/bulk', { method: 'POST', body: { action: 'constructor', keys: ks } })).status === 400);
  check('bulk actions need the CSRF token', (await fetch(base + '/admin/api/bulk', { method: 'POST', headers: { cookie, 'content-type': 'application/json', origin: base }, body: JSON.stringify({ action: 'delete', keys: ks }) })).status === 403);
  await req('/admin/api/bulk', { method: 'POST', body: { action: 'unban', keys: ks } });

  // ---- Keystamp Pro gate ---------------------------------------------------------------
  // A throwaway signing key stands in for the real one, which only the seller holds.
  const kp = crypto.generateKeyPairSync('ed25519');
  pro.useTestKey(kp.publicKey.export({ format: 'jwk' }).x);
  const lic = (payload, key = kp.privateKey) => {
    const body = 'KSPRO1.' + Buffer.from(JSON.stringify(payload)).toString('base64url');
    return body + '.' + crypto.sign(null, Buffer.from(body), key).toString('base64url');
  };
  const t0 = Math.floor(Date.now() / 1000);
  const s402 = await req('/admin/api/sales');
  check('without the Pro add-on, the sales page answers 402 and says so', s402.status === 402 && s402.data.addon === false);
  check('without the Pro add-on, customers and the customers CSV answer 402', (await req('/admin/api/customers')).status === 402 && (await req('/admin/api/export-customers')).status === 402);
  check('the keys CSV is free', (await req('/admin/api/export?what=keys')).status === 200);
  check('the free build has no alert settings', (await req('/admin/api/settings', { method: 'POST', body: { settings: { alertFailsPerHour: 5 } } })).status === 400);
  check('the free build serves an empty Pro script', (await req('/assets/pro.js')).text.includes('not installed'));
  check('free settings save', (await req('/admin/api/settings', { method: 'POST', body: { settings: { ipRetentionDays: 30 } } })).status === 200);
  check('a license signed by someone else is refused', (await req('/admin/api/pro', { method: 'POST', body: { license: lic({ v: 1, features: ['pro'], expires: null }, crypto.generateKeyPairSync('ed25519').privateKey) } })).status === 400);
  const good = lic({ v: 1, id: 'pro_t', name: 'Kai', email: 'kai@example.com', issued: t0, expires: t0 + 365 * 86_400, features: ['pro'] });
  check('an edited license is refused', (await req('/admin/api/pro', { method: 'POST', body: { license: good.replace(/\.[^.]+\./, '.' + Buffer.from(JSON.stringify({ v: 1, features: ['pro'], expires: null })).toString('base64url') + '.') } })).status === 400);
  check('a license expired past the grace period is refused', !pro.check(lic({ v: 1, features: ['pro'], expires: t0 - 15 * 86_400 })).ok);
  check('a license in its 14-day grace period still works', pro.check(lic({ v: 1, features: ['pro'], expires: t0 - 3 * 86_400 })).ok);
  const inst = await req('/admin/api/pro', { method: 'POST', body: { license: good.match(/.{1,60}/g).join('\n') } });
  check('a valid license (even pasted with line breaks) unlocks Pro', inst.status === 200 && inst.data.ok && inst.data.email === 'kai@example.com');
  const ov = (await req('/admin/api/overview')).data.pro;
  check('the overview reports Pro, and that the add-on is missing', ov.ok === true && ov.addon === null);
  check('a license alone does not unlock the Pro pages (their code is not in this build)', (await req('/admin/api/sales')).status === 402);

  // ---- CSV export -------------------------------------------------------------------
  db.setNote(ks[0], '=HYPERLINK("http://evil","x")');
  const ex = await req('/admin/api/export?what=keys');
  check('export is a CSV download', /text\/csv/.test(ex.headers.get('content-type')) && /attachment/.test(ex.headers.get('content-disposition')));
  check('export blocks spreadsheet formulas', ex.text.includes(`"'=HYPERLINK(""http://evil"",""x"")"`) && !/,=HYPERLINK/.test(ex.text));
  // Every short value, read back by spreadsheets that split on a comma, a semicolon or a tab.
  const cells = (text, d) => {
    const out = []; let cur = '', q = false, start = true;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (q) { if (c !== '"') cur += c; else if (text[i + 1] === '"') { cur += c; i++; } else q = false; }
      else if (c === '"' && start) { q = true; start = false; }
      else if (c === d || c === '\n' || c === '\r') { out.push(cur); cur = ''; start = true; }
      else { cur += c; start = false; }
    }
    return out.concat(cur);
  };
  let vals = [''], tried = 0; const live = [], bare = (s) => s.replaceAll("'", '');
  for (let len = 1; len <= 5; len++) {
    vals = vals.flatMap((v) => ['a', '=', ';', ',', '"', '\n', '\t', ' '].map((c) => v + c));
    for (const v of vals) {
      tried++;
      const row = csv([[v]], [['k', () => 'K'], ['v', (r) => r[0]]]).split('\r\n').slice(1).join('\r\n').slice(0, -2);
      if ([',', ';', '\t'].some((d) => cells(row, d).some((c) => /^\s*[=+\-@]/.test(c))) || bare(cells(row, ',')[1]) !== v) live.push(JSON.stringify(v));
    }
  }
  check(`no exported value becomes a formula (${tried} values x 3 separators)` + (live.length ? `: ${live.length} do, like ${live[0]}` : ''), live.length === 0);
  check('export needs a signed-in session', (await fetch(base + '/admin/api/export?what=keys')).status === 401);

  // ---- settings -------------------------------------------------------------------------
  const st = await req('/admin/api/settings', { method: 'POST', body: { settings: { trialsPerIpPerDay: 7, ipRetentionDays: 14 } } });
  check('save settings', st.status === 200 && db.runtime('trialsPerIpPerDay') === 7 && db.runtime('ipRetentionDays') === 14);
  check('a bad number is refused', (await req('/admin/api/settings', { method: 'POST', body: { settings: { trialsPerIpPerDay: -1 } } })).status === 400);
  const logged = db.recentLogs(500).filter((l) => l.event === 'admin_settings').length;
  await req('/admin/api/settings', { method: 'POST', body: { settings: { trialsPerIpPerDay: 999, ipRetentionDays: 'x' } } });
  check('a refused save changes nothing', db.runtime('trialsPerIpPerDay') === 7 && db.recentLogs(500).filter((l) => l.event === 'admin_settings').length === logged);
  check('an unknown setting is refused', (await req('/admin/api/settings', { method: 'POST', body: { settings: { rateMax: 1 } } })).status === 400);
  db.createPolicy('photoflow', { name: 'trial', kind: 'trial', days: 7 });
  const fx = db.getProduct('photoflow');
  const got = [1, 2, 3, 4, 5, 6, 7, 8].map((i) => db.startTrial(fx, 'T' + i, null, '203.0.113.5'));
  check('the trial limit from the panel is what startTrial uses', got.slice(0, 7).every((r) => r.ok) && got[7].reason === 'trial_limit');

  await req('/admin/api/pro/remove', { method: 'POST', body: {} });
  check('removing the license turns Pro off', (await req('/admin/api/overview')).data.pro.ok === false);

  // ---- backup ---------------------------------------------------------------------------
  check('backup needs the password', (await req('/admin/api/backup', { method: 'POST', body: { password: 'wrong' } })).status === 401);
  const bk = await fetch(base + '/admin/api/backup', { method: 'POST', headers: { cookie, 'x-csrf-token': csrf, origin: base, 'content-type': 'application/json' }, body: JSON.stringify({ password: PW }) });
  const buf = Buffer.from(await bk.arrayBuffer());
  check('backup downloads a SQLite database', bk.status === 200 && buf.subarray(0, 15).toString() === 'SQLite format 3');
  check('the last backup time is remembered', !!(await req('/admin/api/settings')).data.lastBackup);

  // ---- the 30-second timer ------------------------------------------------------------------
  // An exception in a timer ends the whole process.
  const other = new (require('better-sqlite3'))(process.env.KEYSTAMP_DB);
  db.open().pragma('busy_timeout = 0');
  other.exec('BEGIN IMMEDIATE');
  const realError = console.error; let crashed = null, said = '';
  console.error = (...a) => { said += a.join(' '); };
  try { cleanup(); } catch (e) { crashed = e; }
  console.error = realError;
  other.exec('ROLLBACK'); other.close();
  db.open().pragma('busy_timeout = 5000');
  check('a locked database does not end the panel process' + (crashed ? ': ' + crashed.message : ''), !crashed && /locked/.test(said));

  // ---- the command line tool --------------------------------------------------------------
  const { spawnSync } = require('node:child_process');
  const admin = (...args) => spawnSync(process.execPath, [require('node:path').join(__dirname, '..', 'bin', 'admin.js'), ...args], { encoding: 'utf8', env: process.env });
  const kCli = db.mintKey({ product: 'photoflow', maxMachines: 2 }).key, nBefore = db.listKeys().length;
  const loose = [];
  for (const flag of ['--seats', '--concurrent', '--max-ips', '--ip-timeout', '--machine-timeout', '--offline-days']) {
    for (const v of [[], [''], ['1O'], ['-1'], ['2.5']]) {
      for (const cmd of [['mint'], ['policy', 'create', 'loose']]) if (admin(...cmd, flag, ...v).status !== 1) loose.push([cmd[0], flag, ...v].join(' '));
    }
  }
  check('the CLI refuses a mistyped limit instead of dropping it' + (loose.length ? ': ' + loose.join('; ') : ''), loose.length === 0 && db.listKeys().length === nBefore && !db.getPolicy('photoflow', 'loose'));
  check('seats with an empty number is refused', admin('seats', kCli, '').status === 1 && db.getKey(kCli).max_machines === 2);
  check('explicit limits still work', admin('seats', kCli, '0').status === 0 && db.getKey(kCli).max_machines === 0 && admin('policy', 'create', 'fine', '--seats', '3', '--max-ips', '0').status === 0 && db.getPolicy('photoflow', 'fine').max_machines === 3);
  db.blockAdd('hwid', 'EVIL\u001B[2J\nfake line', 'note\u001B[2J');
  const bl = admin('block', 'list').stdout;
  check('block list prints no raw control characters', bl.trim().split('\n').length === 1 && !bl.includes('\u001B'));

  server.close();
  done();
}
main().catch((e) => { console.error(e); process.exit(1); });
