'use strict';
// Database layer: settings that must not read blank as 0, seats held by offline files, releases of
// unknown machines, backups under load, and both servers starting at once on an old database.
const { dir, check, done } = require('./_tmpenv'); // must load first: throwaway DB + keys
const path = require('node:path');
const { spawn } = require('node:child_process');
const Database = require('better-sqlite3');
const cfg = require('../src/config');
const db = require('../src/db');
const ops = require('../src/admin-ops');

const DB_JS = path.join(__dirname, '..', 'src', 'db.js');
const node = (code, env = {}) => spawn(process.execPath, ['-e', code], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'inherit'] });
const caught = (fn) => { try { fn(); return null; } catch (e) { return e; } };
const plan = (sql) => db.q('EXPLAIN QUERY PLAN ' + sql).all().map((r) => r.detail).join(' | ');

async function main() {
  const p = db.createProduct({ id: 'app' });

  // ---- number settings ----
  db.setRuntime('ipRetentionDays', 30);
  for (const v of ['', '  ', null, undefined, [], [5], false, true, {}]) check(`setting refused: ${JSON.stringify(v)}`, /whole number/.test(caught(() => db.setRuntime('ipRetentionDays', v))?.message));
  check('a refused setting keeps its value', db.runtime('ipRetentionDays') === 30);
  check('numbers and typed numbers are saved, 0 included', db.setRuntime('ipRetentionDays', '14') === 14 && db.setRuntime('ipRetentionDays', 0) === 0 && db.setRuntime('ipRetentionDays', '0') === 0);
  db.setRuntime('ipRetentionDays', 30);

  // ---- offline files hold a seat ----
  const one = db.mintKey({ product: 'app', maxMachines: 1 }).key, until = db.now() + 30 * 86_400;
  db.noteOfflineIssue(one, 'AIRGAP', until);
  const m = db.machinesOf(one);
  check('a file for a new machine adds it, not running', m.length === 1 && m[0].hwid === 'AIRGAP' && m[0].last_seen === null);
  check('no second machine fits a 1-seat key', db.evaluateKey(p, one, 'OTHER').reason === 'hwid_mismatch');
  check('the machine itself can still sign in', db.evaluateKey(p, one, 'AIRGAP').ok);
  const seen = db.machinesOf(one)[0].last_seen;
  db.noteOfflineIssue(one, 'AIRGAP', until - 86_400);
  const row = db.q('SELECT * FROM machines WHERE key = ?').all(one);
  check('a shorter second file changes neither the end date nor last_seen', row.length === 1 && row[0].offline_until === until && row[0].last_seen === seen);
  check('the app cannot give the seat back while the file is valid', db.deactivate(p, one, 'AIRGAP').reason === 'offline_active');

  // ---- releasing a machine ----
  const audit = () => db.countEvents('admin_release', 0);
  const e = caught(() => ops.perform('release', one, { hwid: 'airgap' }, { via: 'test' }));
  check('releasing a machine the key never had is a 404', e instanceof ops.AdminError && e.status === 404);
  check('and leaves no audit line and no change', audit() === 0 && db.machinesOf(one).length === 1);
  ops.perform('release', one, { hwid: 'AIRGAP' }, { via: 'test' });
  check('releasing a real one works and is logged', audit() === 1 && db.evaluateKey(p, one, 'OTHER').ok);

  // ---- who is online, and the indexes behind it ----
  db.q("INSERT INTO logs (ts, event, key) VALUES (?, 'heartbeat_ok', ?)").run(db.now() - 400, one);
  const hb = cfg.hbIntervalSec;
  check('unseen for 400 s is offline at the normal heartbeat', hb === 180 && db.onlineKeys().length === 0);
  cfg.hbIntervalSec = 600;
  check('but online when clients check in every 600 s', db.onlineKeys().length === 1 && db.onlineWindowSec() === 720);
  cfg.hbIntervalSec = hb;
  check('the IP sweep only reads rows that have an IP', plan('UPDATE logs SET ip = NULL WHERE ip IS NOT NULL AND ts < 5').includes('idx_logs_with_ip'));
  check('recent events are found by event and time', /idx_logs_event_ts \(event=\? AND ts>\?\)/.test(plan("SELECT key FROM logs WHERE event IN ('heartbeat_ok', 'license_ok') AND ts >= 5")));

  // ---- IPs are still erased ----
  db.q("INSERT INTO logs (ts, event, ip) VALUES (?, 'x', '9.9.9.9')").run(db.now() - 31 * 86_400);
  db.log('x', { ip: '8.8.8.8' });
  check('the sweep erases old IPs and keeps new ones', db.forgetOldIps(30) === 1 && db.q('SELECT ip FROM logs WHERE ip IS NOT NULL').all().map((r) => r.ip).join(',') === '8.8.8.8');

  // ---- a backup finishes, and is consistent, while another process keeps writing ----
  db.q('CREATE TABLE filler (x)').run();
  db.transaction(() => { for (let i = 0; i < 600; i++) db.q('INSERT INTO filler VALUES (randomblob(100000))').run(); });
  db.q('CREATE TABLE pair (a INTEGER, b INTEGER)').run(); db.q('INSERT INTO pair VALUES (0, 0)').run();
  const writer = node(`const d = new (require(${JSON.stringify(require.resolve('better-sqlite3'))}))(process.env.KEYSTAMP_DB);
    const w = d.transaction(() => { d.exec('UPDATE pair SET a = a + 1'); d.exec('UPDATE pair SET b = b + 1'); });
    setInterval(() => w.immediate(), 5); console.log('up');`);
  await new Promise((r) => { writer.stdout.once('data', r); });
  const copy = path.join(dir, 'copy.db');
  let timer;
  const finished = await Promise.race([db.backupTo(copy).then(() => true), new Promise((r) => { timer = setTimeout(r, 20_000, false); })]);
  clearTimeout(timer); writer.kill();
  check('a backup finishes under constant writes', finished);
  if (finished) {
    const c = new Database(copy, { readonly: true }), pair = c.prepare('SELECT * FROM pair').get();
    check('and the copy is one consistent snapshot', c.pragma('integrity_check', { simple: true }) === 'ok' && pair.a === pair.b && c.prepare('SELECT COUNT(*) c FROM filler').get().c === 600);
    c.close();
  }

  // ---- server and panel starting together on a database from before products ----
  let ok = true;
  for (let i = 0; i < 5; i++) {
    const F = path.join(dir, `old${i}.db`), old = new Database(F);
    old.exec("CREATE TABLE keys (key TEXT PRIMARY KEY, plan TEXT NOT NULL DEFAULT 'default', created INTEGER NOT NULL, expires INTEGER, hwid TEXT, hwid_locked INTEGER NOT NULL DEFAULT 1, banned INTEGER NOT NULL DEFAULT 0, note TEXT, uses INTEGER NOT NULL DEFAULT 0, last_seen INTEGER)");
    old.exec("CREATE TABLE logs (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, event TEXT NOT NULL, key TEXT, hwid TEXT, ip TEXT, detail TEXT)");
    old.prepare("INSERT INTO keys (key, created, hwid) VALUES ('OLD', 1, 'pc')").run();
    old.prepare("INSERT INTO logs (ts, event, key) VALUES (?, 'machine_released', 'OLD')").run(db.now() - 60);
    old.close();
    const at = Date.now() + 700, start = `const db = require(${JSON.stringify(DB_JS)}); while (Date.now() < ${at}); db.open();`;
    const codes = await Promise.all([0, 1].map(() => new Promise((r) => { node(start, { KEYSTAMP_DB: F }).on('close', r); })));
    const d = new Database(F), n = (sql) => d.prepare(sql).get().c;
    ok &&= codes.every((c) => c === 0) && n('SELECT COUNT(*) c FROM products') === 1 && n('SELECT COUNT(*) c FROM machines') === 1 && n('SELECT COUNT(*) c FROM releases') === 1;
    d.close();
  }
  check('both start, and the old install is adopted once', ok);
  done();
}
main().catch((e) => { console.error(e); process.exit(1); });
