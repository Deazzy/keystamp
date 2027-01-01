'use strict';
// The log page: filters, search and paging over the whole log, its CSV, and who may read it.
const { check, done } = require('./_tmpenv'); // must load first: throwaway DB + keys
process.env.KEYSTAMP_ADMIN_TOKEN = 'test-admin-token-xyz';
const db = require('../src/db');
const { server } = require('../bin/webadmin');

db.open();
const T = db.now() - 10_000;
const add = (ts, event, x = {}) => db.q('INSERT INTO logs (ts, event, key, hwid, ip, detail, product) VALUES (?,?,?,?,?,?,?)')
  .run(ts, event, x.key ?? null, x.hwid ?? null, x.ip ?? null, x.detail ?? null, x.product ?? 'a').lastInsertRowid;
const ids = (r) => r.logs.map((l) => l.id).join();

const bad = add(T, 'license_fail', { key: 'K-OLD', hwid: 'PC_1', ip: '203.0.113.9', detail: 'expired' });
db.transaction(() => { for (let i = 0; i < 700; i++) add(T + 1 + i, 'heartbeat_ok', { key: 'K-1', hwid: 'PCX1' }); });
const ok = add(T + 800, 'license_ok', { key: 'K-1', detail: '100%', product: 'b' });
const ban = add(T + 800, 'admin_ban', { key: 'K-1', detail: 'by=owner' });

check('check-ins are hidden unless asked for', ids(db.searchLogs()) === [ban, ok, bad].join());
check('a failure behind 700 check-ins is found', ids(db.searchLogs({ type: 'fail', checkins: true })) === String(bad));
check('the other filters', ids(db.searchLogs({ type: 'admin' })) === String(ban) && ids(db.searchLogs({ type: 'license' })) === [ok, bad].join());
const old = add(T - 1, 'ls_validate_ok', { key: 'K-LS' });
check('an old Lemon Squeezy app counts as a license check', ids(db.searchLogs({ type: 'license', text: 'K-LS' })) === String(old));
db.q('DELETE FROM logs WHERE id = ?').run(old);
check('an unknown filter shows everything', ids(db.searchLogs({ type: 'constructor' })) === [ban, ok, bad].join());
check('search finds a key, machine, address, detail or event in any case', ['k-old', 'pc_1', '113.9', 'EXPIRED', 'license_f'].every((text) => ids(db.searchLogs({ text })) === String(bad)));
check('quotes find the whole value only', ids(db.searchLogs({ text: '"203.0.113.9"' })) === String(bad) && ids(db.searchLogs({ text: '"203.0.113."' })) === '' && ids(db.searchLogs({ text: '"pc_1"', checkins: true })) === String(bad));
const lines = add(T, 'license_ok', { hwid: 'PC\n1' });
check('also over two lines', ids(db.searchLogs({ text: '"PC\n1"' })) === String(lines));
db.q('DELETE FROM logs WHERE id = ?').run(lines);
check('% and _ are ordinary characters in a search', ids(db.searchLogs({ text: '%', checkins: true })) === String(ok) && ids(db.searchLogs({ text: 'pc_', checkins: true })) === String(bad));
check('by app and by time', ids(db.searchLogs({ product: 'b' })) === String(ok) && ids(db.searchLogs({ since: T + 800 })) === [ban, ok].join());
const seen = []; let before = null, pages = 0, r;
do { r = db.searchLogs({ checkins: true, before, limit: 100 }); seen.push(...r.logs.map((l) => l.id)); const last = r.logs.at(-1); before = [last.ts, last.id]; pages++; } while (r.more && pages < 20);
check('paging shows every event once, newest first', pages === 8 && seen.length === 703 && new Set(seen).size === 703 && seen[0] === ban && seen[1] === ok && seen.at(-1) === bad);

server.listen(0, '127.0.0.1', async () => {
  const base = `http://127.0.0.1:${server.address().port}`;
  check('the log needs a signed-in session', (await fetch(base + '/admin/api/logs')).status === 401 && (await fetch(base + '/admin/api/export?what=logs')).status === 401);
  const setup = await fetch(base + '/admin/api/auth/setup', { method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify({ token: 'test-admin-token-xyz', password: 'correct horse battery staple' }) });
  const cookie = (setup.headers.get('set-cookie') || '').split(';')[0];
  const get = (p) => fetch(base + p, { headers: { cookie } });
  const page = await (await get('/admin/api/logs?type=fail')).json();
  check('the page gets its filtered events', page.logs.some((l) => l.id === bad && l.hwid === 'PC_1') && page.more === false && page.now > 0);
  const odd = await get('/admin/api/logs?n=-5&since=x&before=1;DROP&type=__proto__&product=%27&q=%27%20OR%201=1');
  check('odd values are refused or ignored, not run', odd.status === 200 && (await odd.json()).logs.length === 0);
  const long = 'M'.repeat(256), longId = add(db.now(), 'license_ok', { hwid: long });
  check('the longest machine ID fits in quotes', (await (await get('/admin/api/logs?q=%22' + long + '%22')).json()).logs.map((l) => l.id).join() === String(longId));
  check('one page has at most 500 events', (await (await get('/admin/api/logs?n=99999&checkins=1')).json()).logs.length === 500);
  db.log('license_fail', { key: '=cmd()', product: 'a' });
  const file = await get('/admin/api/export?what=logs&type=fail&product=a'), text = await file.text();
  check('the CSV has the filtered events only', /keystamp-logs-.*\.csv/.test(file.headers.get('content-disposition')) && text.includes('K-OLD') && !text.includes('heartbeat_ok') && !text.includes('admin_ban'));
  check('the CSV blocks spreadsheet formulas', text.includes("'=cmd()"));
  check('the download is logged', db.recentLogs(3).some((l) => l.event === 'admin_export' && l.detail.startsWith('logs')));
  server.close(); done();
});
