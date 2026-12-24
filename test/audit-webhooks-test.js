'use strict';
// CLI arguments, the webhook send pool, release cleanup and audit lines, signed download refusals.
const { dir, check, done, post } = require('./_tmpenv'); // must load first: throwaway DB + keys
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { Readable } = require('node:stream');
const db = require('../src/db');
const kc = require('../src/crypto');
const ops = require('../src/admin-ops');
const rel = require('../src/releases');
const team = require('../src/team');
const wh = require('../src/webhooks');
const { server } = require('../src/server');

const cli = (...args) => spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'admin.js'), ...args], { encoding: 'utf8', cwd: dir, env: process.env });
const ok = (...args) => cli(...args).status === 0;
const refused = (...args) => cli(...args).status === 1;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

void (async () => {
  db.open();
  db.createProduct({ id: 'alpha' }); db.createProduct({ id: 'beta' });
  const keyCount = () => db.listKeys().length;

  // ---- flags ----
  check('mint --days=30 expires', ok('mint', '--days=30') && db.listKeys()[0].expires > db.now());
  const keys = keyCount();
  for (const f of [['--day', '30'], ['--policy'], ['--policy', ''], ['--policy='], ['--days='], ['--help'], ['--read'], ['--first-use=no'], ['--product', '--days', '3'], ['30'], ['--']]) {
    check('mint refuses ' + JSON.stringify(f), refused('mint', ...f));
  }
  check('...and none of them made a key', keyCount() === keys);
  check('apikey: a mistyped --read makes no key', refused('apikey', 'create', 'bot', '--readonly') && team.listApiKeys().length === 0);
  check('apikey: --read works before the name too', /\(read\)/.test(cli('apikey', 'create', '--read', 'bot').stdout));
  check('a value may start with -- after =', ok('mint', '--note=--x=1') && db.listKeys().some((k) => k.note === '--x=1'));
  check('an empty note is still fine', ok('mint', '--note', ''));
  for (const f of [['--txt=hunter2'], ['--text', 'a', 'hunter2'], ['--force=hunter2'], ['--text', '--hunter2']]) {
    const r = cli('seal', ...f);
    check('seal refuses ' + f[0] + ' without repeating the secret', r.status === 1 && !(r.stdout + r.stderr).includes('hunter2'));
  }

  // ---- the wrong product ----
  const epochs = () => ['alpha', 'beta'].map((id) => db.productEpoch(db.getProduct(id))).join(',');
  const before = epochs();
  check('rotate-secret refuses a stray name and an empty --product', refused('rotate-secret', 'beta') && refused('rotate-secret', '--product') && refused('rotate-secret', '--product', '') && epochs() === before);
  check('rotate-secret --product=beta rotates beta only', ok('rotate-secret', '--product=beta') && epochs().split(',')[0] === before.split(',')[0] && epochs() !== before);
  check('product pubkey with an unknown id does not print another key', refused('product', 'pubkey', 'betta') && ok('product', 'pubkey', 'beta') && ok('product', 'pubkey'));
  const key = db.mintKey({ product: 'alpha', maxMachines: 2 }).key;
  check('delete refuses a second key instead of ignoring it', refused('delete', key, 'OTHER') && !!db.getKey(key));

  // ---- documented commands still parse ----
  fs.writeFileSync(path.join(dir, 'app.zip'), 'x');
  for (const line of ['policy create pro --product alpha --kind subscription --days 365 --seats 2 --features export,sync', 'policy create trial --product alpha --kind trial --days 14',
    'policy create gold --max-ips 3 --ip-timeout 7 --machine-timeout 30 --first-use --days 30 --concurrent 1 --offline-days 5', 'policy list --product alpha', 'policy delete gold --product alpha',
    'mint --product alpha --policy pro --email customer@example.com', 'mint --product alpha --plan pro --days 30 --seats 2', 'mint --no-hwid-lock --key CUSTOM-1 --note n',
    'list --product alpha --plan pro', 'logs --n 100 --product alpha', `machines ${key}`, `seats ${key} 0`, `features ${key} a,b`, `ban ${key}`, `unban ${key}`, `reset-hwid ${key}`,
    `offline ${key} PC-1 --days 30 --out a.lic`, 'product list', 'product default alpha', 'product lock beta', 'product unlock beta', 'block add hwid EVIL --note n', 'block list', 'block remove hwid EVIL',
    'user add sam --role support', 'user list', 'user disable sam', 'user enable sam', 'user password sam', 'user remove sam', 'apikey list',
    'release add 1.4.0 --file ./app.zip --notes Faster --branch beta --feature pro --publish', 'release list', 'release unpublish 1.4.0 --branch beta', 'release publish 1.4.0 --branch beta', 'release delete 1.4.0 --branch beta',
    'seal --product alpha --text s', 'webhook list']) {
    const r = cli(...line.split(' '));
    check(line.replace(key, '<key>') + (r.status ? ': ' + r.stderr.trim() : ''), r.status === 0);
  }

  // ---- offline file for a banned key ----
  db.setBanned(key, true);
  check('offline refuses a banned key and writes nothing', refused('offline', key, 'PC-1', '--out', 'banned.lic') && !fs.existsSync(path.join(dir, 'banned.lic')));

  // ---- CLI release changes are logged once ----
  const lines = db.recentLogs(500).filter((l) => l.event.startsWith('admin_release_')).map((l) => `${l.event.slice(14)} ${l.product} ${l.detail}`).reverse();
  check('release changes from the CLI are in the audit log', JSON.stringify(lines) === JSON.stringify(['add', 'publish', 'unpublish', 'publish', 'delete'].map((e) => `${e} alpha via=cli beta/1.4.0`)));

  // ---- leftover upload files ----
  const folder = path.join(dir, 'releases', 'alpha'), old = path.join(folder, 'dead.part'), live = path.join(folder, 'live.part');
  fs.writeFileSync(old, 'x'); fs.writeFileSync(live, 'x');
  fs.utimesSync(old, new Date(0), new Date(0));
  await rel.add({ product: 'alpha', version: '1.0.0' }, Readable.from([Buffer.from('payload')]));
  check('an upload removes a dead .part file but not a live one', !fs.existsSync(old) && fs.existsSync(live));

  // ---- webhook pool ----
  let live2 = 0, peak = 0;
  const sent = [];
  let gate = () => sleep(5);
  wh.setSender(async (url, _secret, _event, body) => { peak = Math.max(peak, ++live2); sent.push([url, body]); await gate(url); live2--; return { code: 200 }; });
  wh.add('https://slow.example.com/', 'key.created,key.updated');
  const many = Array.from({ length: 120 }, () => ops.mint({ product: 'alpha' }));
  for (const k of many) ops.perform('ban', k.key);
  await sleep(0);
  await Promise.all([wh.deliverDue(), wh.deliverDue()]);
  check(`240 events: at most 10 sends at once (${peak})`, peak > 1 && peak <= 10);
  check('...and each is sent exactly once', sent.length === 240 && new Set(sent.map((s) => s[1])).size === 240);
  let open;
  const blocked = new Promise((r) => { open = r; });
  gate = (url) => (url.includes('slow') && sent.length <= 9 ? blocked : sleep(1));
  sent.length = 0;
  for (let i = 0; i < 9; i++) wh.emit('key.updated', { i });
  await sleep(20);
  wh.add('https://fast.example.com/', 'key.deleted');
  wh.emit('key.deleted', {});
  await sleep(50);
  check('an event queued during a run does not wait for it', sent.some((s) => s[0].includes('fast')));
  open(); await wh.deliverDue();

  // ---- webhooks and the CLI ----
  const pending = () => db.open().prepare("SELECT COUNT(*) c FROM webhook_deliveries WHERE status = 'pending' AND attempts = 0").get().c;
  const n = pending();
  check('a CLI action queues its event and leaves the sending to the server', ok('mint', '--product', 'alpha') && pending() === n + 1);
  const off = wh.add('https://localhost/', 'key.deleted');
  check('webhook test sends at once and prints the result', /^pending .*private address/.test(cli('webhook', 'test', off.id).stdout) && pending() === n + 1);
  wh.setEnabled(off.id, false);
  check('webhook test refuses a disabled webhook', /is off/.test(cli('webhook', 'test', off.id).stderr) && pending() === n + 1);

  // ---- signed download refusals ----
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  const base = `http://127.0.0.1:${server.address().port}`, alpha = db.getProduct('alpha');
  const url = '/v1/products/alpha/download', res = await fetch(base + url, { method: 'POST', body: JSON.stringify({ key, hwid: 'H', nonce: 'n1' }) });
  const body = await res.json(), data = JSON.parse(body.data);
  check('refusal keeps its status and error field', res.status === 403 && body.error === 'banned');
  check('refusal is signed, typed and echoes the nonce', kc.verify(alpha, body.data, body.sig) && data.t === 'download_refused' && data.reason === 'banned' && data.status === 'fail' && data.product === 'alpha' && data.hwid === 'H' && data.nonce === 'n1');
  check('a changed refusal fails the check', !kc.verify(alpha, body.data.replace('banned', 'locked'), body.sig) && !kc.verify(db.getProduct('beta'), body.data, body.sig));
  check('the nonce is optional', JSON.parse((await post(base, url, { key, hwid: 'H' })).data).nonce === '');

  // ---- measure: the integrity proof cuts off apps that can't send it ----
  const exe = Buffer.alloc(600); // the smallest file with a PE .text section
  exe.writeUInt32LE(64, 0x3c); exe.writeUInt16LE(1, 70); exe.write('.text', 88, 'latin1'); exe.writeUInt32LE(100, 104); exe.writeUInt32LE(500, 108);
  fs.writeFileSync(path.join(dir, 'app.exe'), exe);
  const beta = db.getProduct('beta'), kb = db.mintKey({ product: 'beta' }).key;
  db.evaluateKey(beta, kb, 'M1');
  const beat = async (proof) => { const d = JSON.parse((await post(base, '/v1/products/beta/heartbeat', { key: kb, hwid: 'M1', nonce: 'hb', proof })).data); return d.reason || d.status; };
  const plain = cli('measure', 'app.exe', '--product', 'beta');
  check('measure without --custom-client is refused, says why and how to undo it', plain.status === 1 && /None of the Keystamp SDKs/.test(plain.stderr) && plain.stderr.includes('measure --off --product beta') && await beat() === 'ok');
  check('measure --custom-client turns the proof on', ok('measure', 'app.exe', '--product', 'beta', '--custom-client') && await beat() === 'tampered');
  const proof = kc.sha256(kc.loadSecret(beta), Buffer.from(kc.loadTextHash(beta), 'hex'), Buffer.from('hb')).toString('base64');
  check('...and a client that sends it passes', await beat(proof) === 'ok');
  check('a refused measure leaves a measured product as it was', refused('measure', 'app.exe', '--product', 'beta') && refused('measure', 'app.exe', '--off', '--product', 'beta') && await beat() === 'tampered' && await beat(proof) === 'ok');
  check('measure --off turns it off without a restart, with or without a proof', ok('measure', '--off', '--product', 'beta') && await beat() === 'ok' && await beat(proof) === 'ok');
  server.close();
  done();
})();
