'use strict';
// Release management: version order, update field in signed replies, download rules, file safety.
const { check, done, post } = require('./_tmpenv'); // must load first: throwaway DB + keys
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');
const db = require('../src/db');
const rel = require('../src/releases');
const { server } = require('../src/server');

const rejects = async (p) => { try { await p; return false; } catch { return true; } };
const buf = (s) => Readable.from([Buffer.from(s)]);

void (async () => {
  // ---- version compare ----
  const c = rel.compare;
  check('compare: 1.10 > 1.9', c('1.10', '1.9') === 1);
  check('compare: 1.2 == 1.2.0.0', c('1.2', '1.2.0.0') === 0);
  check('compare: prerelease < release', c('1.0.0-rc.1', '1.0.0') === -1);
  check('compare: rc.2 < rc.10', c('1.0.0-rc.2', '1.0.0-rc.10') === -1);
  check('compare: number id < word id', c('1.0.0-1', '1.0.0-beta') === -1);
  check('compare: alpha < beta', c('1.0.0-alpha', '1.0.0-beta') === -1);
  check('compare: shorter prerelease first', c('1.0.0-beta', '1.0.0-beta.1') === -1);

  db.open();
  db.createProduct({ id: 'app' }); db.createProduct({ id: 'other' });
  check('add: bad version refused', await rejects(rel.add({ product: 'app', version: '../1' }, buf('x'))));
  check('add: bad branch refused', await rejects(rel.add({ product: 'app', version: '1.0', branch: 'A/b' }, buf('x'))));
  check('add: empty file refused', await rejects(rel.add({ product: 'app', version: '1.0' }, buf(''))));
  const body1 = 'binary-one', body2 = 'binary-two';
  const r1 = await rel.add({ product: 'app', version: '1.1.0', name: '../../etc/passwd', notes: 'first' }, buf(body1));
  check('add: size and sha256 recorded', r1.file_size === body1.length && r1.file_sha256 === crypto.createHash('sha256').update(body1).digest('hex'));
  check('add: display name is sanitized', r1.file_name === 'passwd');
  const dir = path.join(path.dirname(require('../src/config').dbPath), 'releases', 'app');
  check('add: file stays inside the release folder', fs.readdirSync(dir).length === 1 && path.dirname(rel.filePath(r1)) === dir && !path.basename(rel.filePath(r1)).includes('passwd'));
  check('add: file mode 0600', process.platform === 'win32' || (fs.statSync(rel.filePath(r1)).mode & 0o777) === 0o600);
  check('add: duplicate refused', await rejects(rel.add({ product: 'app', version: '1.1.0' }, buf('x'))));
  await rel.add({ product: 'app', version: '1.2.0', feature: 'pro' }, buf(body2));
  check('latest: drafts are hidden', rel.latest('app', 'stable') === null);

  // ---- over the wire ----
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const url = (p, x) => `${base}/v1/products/${p}/${x}`;
  const login = async (p, key, hwid, extra = {}) => {
    const init = JSON.parse((await post(base, `/v1/products/${p}/init`, { nonce: 'n' })).data);
    return JSON.parse((await post(base, `/v1/products/${p}/license`, { key, hwid, sessionid: init.sessionid, challenge: init.challenge, ...extra })).data);
  };
  const dl = (p, body) => fetch(url(p, 'download'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const plain = db.mintKey({ product: 'app', maxMachines: 2 }).key;
  const pro = db.mintKey({ product: 'app', maxMachines: 2, features: ['pro'] }).key;

  check('update: none while only drafts exist', !('update' in await login('app', plain, 'H1', { version: '1.0.0' })));
  rel.setPublished('app', 'stable', '1.1.0', true);
  const l = await login('app', plain, 'H1', { version: '1.0.0' });
  check('update: newer published release is announced', l.update && l.update.version === '1.1.0' && l.update.sha256 === r1.file_sha256 && l.update.size === body1.length && l.update.notes === 'first');
  check('update: not when client is current', !('update' in await login('app', plain, 'H1', { version: '1.1.0' })));
  check('update: not without a client version', !('update' in await login('app', plain, 'H1')));
  check('update: not on another branch', !('update' in await login('app', plain, 'H1', { version: '1.0.0', branch: 'beta' })));
  check('update: junk version ignored', !('update' in await login('app', plain, 'H1', { version: '1.0.0; drop' })));
  rel.setPublished('app', 'stable', '1.2.0', true);
  check('update: feature-gated release hidden from plain key (older one offered)', (await login('app', plain, 'H1', { version: '1.0.0' })).update.version === '1.1.0');
  check('update: feature-gated release shown to key with the feature', (await login('app', pro, 'H2', { version: '1.0.0' })).update.version === '1.2.0');
  const hb = JSON.parse((await post(base, '/v1/products/app/heartbeat', { key: pro, hwid: 'H2', nonce: 'z', version: '1.0.0' })).data);
  check('update: heartbeat carries it too', hb.status === 'ok' && hb.update.version === '1.2.0');

  // ---- download ----
  let r = await dl('app', { key: plain, hwid: 'H1' });
  check('download: latest allowed release streams', r.status === 200 && (await r.text()) === body1 && r.headers.get('x-sha256') === r1.file_sha256);
  check('download: named version', (await (await dl('app', { key: plain, hwid: 'H1', version: '1.1.0' })).text()) === body1);
  r = await dl('app', { key: plain, hwid: 'H1', version: '1.2.0' });
  check('download: feature required', r.status === 403);
  check('download: feature holder gets it', (await (await dl('app', { key: pro, hwid: 'H2', version: '1.2.0' })).text()) === body2);
  check('download: unactivated machine refused', (await dl('app', { key: plain, hwid: 'NEW' })).status === 403);
  check('download: other product\'s key refused', (await dl('other', { key: plain, hwid: 'H1' })).status === 403);
  check('download: traversal in version is just not found', (await dl('app', { key: plain, hwid: 'H1', version: '../../x' })).status === 404);
  check('download: traversal in branch is just not found', (await dl('app', { key: plain, hwid: 'H1', branch: '../x' })).status === 404);
  rel.setPublished('app', 'stable', '1.1.0', false);
  check('download: unpublished release refused', (await dl('app', { key: plain, hwid: 'H1', version: '1.1.0' })).status === 404);
  rel.setPublished('app', 'stable', '1.1.0', true);
  db.blockAdd('hwid', 'H1');
  check('download: blocked machine refused', (await dl('app', { key: plain, hwid: 'H1' })).status === 403);
  db.blockRemove('hwid', 'H1');
  db.setBanned(plain, true);
  check('download: banned key refused', (await dl('app', { key: plain, hwid: 'H1' })).status === 403);
  db.setBanned(plain, false);
  db.setExpires(plain, db.now() - 10);
  check('download: expired key refused', (await dl('app', { key: plain, hwid: 'H1' })).status === 403);
  check('download: counted in the list', rel.list('app').find((v) => v.version === '1.1.0').downloads === 2);

  // ---- legacy routes ----
  const leg = db.mintKey({ product: 'app', maxMachines: 1 }).key;
  const init = JSON.parse((await post(base, '/api/init', { nonce: 'n' })).data);
  const lr = JSON.parse((await post(base, '/api/license', { key: leg, hwid: 'L1', sessionid: init.sessionid, challenge: init.challenge, version: '1.0.0' })).data);
  check('legacy: /api/license reply has no update field', lr.status === 'ok' && !('update' in lr));

  rel.remove('app', 'stable', '1.2.0');
  check('remove: row and file gone', !fs.existsSync(rel.filePath({ product: 'app', branch: 'stable', version: '1.2.0' })) && rel.list('app').length === 1);
  server.close();
  done();
})();
