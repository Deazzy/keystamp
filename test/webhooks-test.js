'use strict';
// Outgoing webhooks: queueing, signing, retries, the claim, the SSRF guard. The sender is stubbed.
const { check, done } = require('./_tmpenv'); // must load first: throwaway DB + keys
const crypto = require('node:crypto');
const db = require('../src/db');
const ops = require('../src/admin-ops');
const wh = require('../src/webhooks');

void (async () => {
  db.open();
  const sent = [];
  let reply = { code: 200 };
  wh.setSender(async (url, secret, event, body) => { sent.push({ url, secret, event, body }); return reply; });
  const rows = (id) => db.open().prepare('SELECT * FROM webhook_deliveries WHERE webhook = ? ORDER BY id').all(id);
  const throws = (fn) => { try { fn(); return false; } catch { return true; } };

  // ---- SSRF guard ----
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0',
    '::1', '::', 'fc00::1', 'fd12::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:169.254.169.254', '::ffff:10.0.0.1']) {
    check('guard refuses ' + ip, wh.isPrivateIp(ip));
  }
  check('guard allows 8.8.8.8', !wh.isPrivateIp('8.8.8.8'));
  check('guard allows ::ffff:8.8.8.8', !wh.isPrivateIp('::ffff:8.8.8.8'));
  check('guard allows 2606:4700::1111', !wh.isPrivateIp('2606:4700::1111'));
  check('http:// refused', throws(() => wh.checkUrl('http://example.com/h')));
  check('credentials refused', throws(() => wh.checkUrl('https://u:p@example.com/h')));
  check('literal private ip refused', throws(() => wh.checkUrl('https://169.254.169.254/latest')) && throws(() => wh.checkUrl('https://[::ffff:127.0.0.1]/')));
  check('https url accepted', !throws(() => wh.checkUrl('https://example.com/h')));
  const refused = await wh.httpsSend('https://localhost/', 'whsec_x', 'key.created', '{}');
  check('real sender refuses a name that resolves to loopback', /private/.test(refused.error || ''));

  // ---- add / list / secret ----
  const a = wh.add('https://a.example.com/hook', 'key.created,trial.started');
  const b = wh.add('https://b.example.com/hook', null);
  check('secret has whsec_ prefix and 32 bytes', /^whsec_[0-9a-f]{64}$/.test(a.secret));
  check('list hides secrets', wh.list().every((w) => !('secret' in w)) && wh.list().length === 2);
  check('reveal returns the secret', wh.reveal(a.id) === a.secret);
  check('unknown event refused', throws(() => wh.add('https://c.example.com/', 'nope.event')));

  // ---- emit routes only to subscribers ----
  const m = ops.mint({ product: db.createProduct({ id: 'whp' }).id }, { via: 'test' });
  check('mint emits key.created', rows(a.id).some((r) => r.event === 'key.created') && rows(b.id).some((r) => r.event === 'key.created'));
  check('product.created reaches only the all-events hook', rows(a.id).every((r) => r.event !== 'product.created') && rows(b.id).some((r) => r.event === 'product.created'));
  ops.perform('ban', m.key, {}, { via: 'test' });
  check('perform emits key.updated for b only', rows(b.id).some((r) => r.event === 'key.updated') && rows(a.id).every((r) => r.event !== 'key.updated'));
  ops.perform('delete', m.key, {}, { via: 'test' });
  check('delete emits key.deleted', rows(b.id).some((r) => r.event === 'key.deleted'));
  const p = db.getProduct('whp');
  db.createPolicy('whp', { name: 'trial', kind: 'trial', days: 7 });
  const tr = db.startTrial(p, 'hw1');
  check('trial emits trial.started', tr.ok && rows(a.id).some((r) => r.event === 'trial.started'));
  check('a rolled-back transaction leaves no delivery', (() => {
    const before = rows(b.id).length;
    try { db.transaction(() => { wh.emit('key.created', { key: 'x' }); throw new Error('x'); }); } catch { /* expected */ }
    return rows(b.id).length === before;
  })());
  wh.setEnabled(b.id, false);
  const n = rows(b.id).length;
  wh.emit('key.created', {});
  check('disabled hook gets nothing', rows(b.id).length === n);
  wh.setEnabled(b.id, true);

  // ---- delivery + signature ----
  sent.length = 0;
  await new Promise((r) => setImmediate(r)); // emit()'s own delivery pass
  await wh.deliverDue();
  const first = sent.find((s) => s.url.startsWith('https://a.'));
  const body = JSON.parse(first.body);
  check('body has id, type, created, data', body.id.startsWith('evt_') && body.type && body.created && body.data);
  const sig = crypto.createHmac('sha256', a.secret).update(`1.${first.body}`).digest('hex');
  check('signature = HMAC-SHA256 of "t.body"', wh.sign(a.secret, 1, first.body) === sig);
  check('2xx marks ok', rows(a.id).every((r) => r.status === 'ok' && r.last_code === 200));
  check('each delivery sent once', sent.length === rows(a.id).length + rows(b.id).length);

  // ---- retries ----
  reply = { code: 500 };
  wh.emit('key.created', { key: 'r' });
  const d = rows(a.id).at(-1);
  const t0 = db.now();
  await wh.deliverDue();
  let r = rows(a.id).at(-1);
  check('failure keeps it pending with 1m backoff', r.status === 'pending' && r.attempts === 1 && r.next_at >= t0 + 60 && r.next_at <= t0 + 62);
  await wh.deliverDue();
  check('not retried before it is due', rows(a.id).at(-1).attempts === 1);
  const want = [300, 1800, 7200, 43_200];
  for (const w of want) {
    db.open().prepare('UPDATE webhook_deliveries SET next_at = 0 WHERE id = ?').run(d.id);
    const t = db.now();
    await wh.deliverDue();
    r = rows(a.id).at(-1);
    check(`attempt ${r.attempts} waits ${w}s`, r.status === 'pending' && r.next_at >= t + w && r.next_at <= t + w + 2);
  }
  db.open().prepare('UPDATE webhook_deliveries SET next_at = 0 WHERE id = ?').run(d.id);
  await wh.deliverDue();
  r = rows(a.id).at(-1);
  check('fails for good after 6 attempts', r.status === 'failed' && r.attempts === 6 && r.last_error === 'HTTP 500');

  // ---- claim ----
  reply = { code: 200 };
  wh.emit('key.created', { key: 'c' });
  const c = rows(a.id).at(-1), t = db.now();
  check('claim wins once, then loses', wh.claim(c.id, t) === true && wh.claim(c.id, t) === false);

  // ---- test event, prune, remove ----
  wh.test(a.id);
  check('test event queued even if not subscribed', rows(a.id).at(-1).event === 'webhook.test');
  db.open().prepare('UPDATE webhook_deliveries SET created = 1').run();
  wh.prune();
  check('old deliveries pruned', rows(a.id).length === 0);
  wh.emit('key.created', {});
  wh.remove(a.id);
  check('remove drops hook and its deliveries', rows(a.id).length === 0 && wh.list().length === 1);
  done();
})();
