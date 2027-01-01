'use strict';
// Release management and update checks: versions of a product's download, kept on disk next to
// the database, announced in signed license replies and handed out to keys that may have them.
// (The older `releases` table is something else: seat releases.)
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const { Transform } = require('node:stream');
const cfg = require('./config');
const db = require('./db');
const kc = require('./crypto');
const { parseFeatures, checkKey, now } = require('./licensing');
const { isActivation } = require('./ls-store');

const VERSION_RE = /^\d+(\.\d+){0,3}(-[0-9A-Za-z.]+)?$/;
const BRANCH_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const FEATURE_RE = /^[\w.-]{1,64}$/;
const DOWNLOADS_PER_DAY = 20;
const maxBytes = () => Math.max(1, Number(process.env.KEYSTAMP_RELEASE_MAX_MB) || 512) * 1024 * 1024;

class ReleaseError extends Error { constructor(msg, status = 400) { super(msg); this.status = status; } }

// ---- versions ------------------------------------------------------------------------------
// 1.2 == 1.2.0; a -prerelease sorts before its release; prerelease parts compare one by one
// (numbers as numbers, and a number before a word).
function compare(a, b) {
  const [na, pa] = String(a).split(/-(.*)/s), [nb, pb] = String(b).split(/-(.*)/s);
  const x = na.split('.').map(Number), y = nb.split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] || 0) - (y[i] || 0);
    if (d) return Math.sign(d);
  }
  if (pa === undefined || pb === undefined) return pa === pb ? 0 : pa === undefined ? 1 : -1;
  const s = pa.split('.'), t = pb.split('.');
  for (let i = 0; i < Math.max(s.length, t.length); i++) {
    if (s[i] === undefined) return -1;
    if (t[i] === undefined) return 1;
    const ns = /^\d+$/.test(s[i]), nt = /^\d+$/.test(t[i]);
    if (ns && nt) { const d = Number(s[i]) - Number(t[i]); if (d) return Math.sign(d); }
    else if (ns !== nt) return ns ? -1 : 1;
    else if (s[i] !== t[i]) return s[i] < t[i] ? -1 : 1;
  }
  return 0;
}

function cleanVersion(v) {
  v = String(v || '').trim();
  if (!VERSION_RE.test(v)) throw new ReleaseError('Version must look like 1.2.3 or 1.2.3-beta.1.');
  return v;
}
function cleanBranch(b) {
  b = String(b || 'stable').trim();
  if (!BRANCH_RE.test(b)) throw new ReleaseError('Branch: lowercase letters, numbers, - and _ (up to 32).');
  return b;
}

// ---- storage -------------------------------------------------------------------------------
// The file on disk is named from a hash of its identity, never from anything the uploader typed.
function fileDir(product) { return path.join(path.dirname(cfg.dbPath), 'releases', product); }
function filePath(r) {
  return path.join(fileDir(r.product), crypto.createHash('sha256').update(`${r.product}\0${r.branch}\0${r.version}`).digest('hex') + '.bin');
}
// What the browser is told the file is called: plain characters only, so the header can't be broken.
function displayName(n, fallback) {
  const s = String(n || '').split(/[\\/]/).pop().replaceAll(/[^\w. -]/g, '_').replace(/^\.+/, '').slice(0, 100).trim();
  return s || fallback;
}

const row = (product, branch, version) => db.q('SELECT * FROM versions WHERE product = ? AND branch = ? AND version = ?').get(product, branch, version);

function list(product = null) {
  const rows = product ? db.q('SELECT * FROM versions WHERE product = ?').all(product) : db.q('SELECT * FROM versions').all();
  const counts = new Map(db.q("SELECT product, detail, COUNT(*) c FROM logs WHERE event = 'release_download' GROUP BY product, detail").all()
    .map((r) => [`${r.product}/${r.detail}`, r.c]));
  return rows.sort((a, b) => a.product.localeCompare(b.product) || a.branch.localeCompare(b.branch) || compare(b.version, a.version))
    .map((r) => ({ ...r, downloads: counts.get(`${r.product}/${r.branch}/${r.version}`) || 0 }));
}

// Newest published release on a branch. With `features`, releases gated on a flag the key lacks are skipped.
function latest(product, branch = 'stable', features = null) {
  let best = null;
  for (const r of db.q("SELECT * FROM versions WHERE product = ? AND branch = ? AND status = 'published'").all(product, branch)) {
    if (r.feature && features && !features.includes(r.feature)) continue;
    if (!best || compare(r.version, best.version) > 0) best = r;
  }
  return best;
}

// A process killed during an upload leaves its .part file. A live upload keeps its file's time fresh.
function dropStaleParts(dir) {
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.part')) continue;
    const st = fs.statSync(path.join(dir, f), { throwIfNoEntry: false });
    if (st && st.mtimeMs < Date.now() - 86_400_000) fs.rmSync(path.join(dir, f), { force: true });
  }
}

// Streams `input` to a temp file (counting bytes, hashing as it goes), then moves it into place and
// records a draft. Nothing is left behind on any failure.
async function add({ product, version, branch, notes, feature, name }, input, declaredSize = null) {
  if (!db.getProduct(product)) throw new ReleaseError('No such app.', 404);
  version = cleanVersion(version); branch = cleanBranch(branch);
  feature = feature ? String(feature).trim() : null;
  if (feature && !FEATURE_RE.test(feature)) throw new ReleaseError('Feature flag: letters, numbers, . _ - only.');
  if (row(product, branch, version)) throw new ReleaseError('That version already exists on this branch. Delete it first.', 409);
  const cap = maxBytes();
  if (declaredSize != null && declaredSize > cap) throw new ReleaseError(`File is over the ${cap / 1_048_576} MB limit.`, 413);

  const dir = fileDir(product);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  dropStaleParts(dir);
  const rec = { product, version, branch };
  const dest = filePath(rec), tmp = dest + '.' + crypto.randomBytes(6).toString('hex') + '.part';
  const hash = crypto.createHash('sha256');
  let size = 0;
  const counter = new Transform({ transform(chunk, _e, cb) {
    size += chunk.length;
    if (size > cap) return cb(new ReleaseError(`File is over the ${cap / 1_048_576} MB limit.`, 413));
    hash.update(chunk); cb(null, chunk);
  } });
  try {
    await pipeline(input, counter, fs.createWriteStream(tmp, { flags: 'wx', mode: 0o600 }));
    if (!size) throw new ReleaseError('The file is empty.');
    // Row first: its primary key decides which of two racing uploads wins, before either file moves.
    try {
      db.q(`INSERT INTO versions (product, version, branch, status, notes, file_name, file_size, file_sha256, feature, created)
            VALUES (?,?,?,'draft',?,?,?,?,?,?)`)
        .run(product, version, branch, notes ? String(notes).slice(0, 2000) : null, displayName(name, `${product}-${version}`), size, hash.digest('hex'), feature, now());
    } catch (e) {
      if (/UNIQUE|PRIMARY/.test(e.message)) throw new ReleaseError('That version already exists on this branch. Delete it first.', 409);
      throw e;
    }
    try { fs.renameSync(tmp, dest); }
    catch (e) { db.q('DELETE FROM versions WHERE product = ? AND branch = ? AND version = ?').run(product, branch, version); throw e; }
  } finally { fs.rmSync(tmp, { force: true }); }
  return row(product, branch, version);
}

function setPublished(product, branch, version, on) {
  const r = row(product, cleanBranch(branch), cleanVersion(version));
  if (!r) throw new ReleaseError('No such release.', 404);
  db.q('UPDATE versions SET status = ?, published = ? WHERE product = ? AND branch = ? AND version = ?')
    .run(on ? 'published' : 'draft', on ? now() : null, product, r.branch, r.version);
  if (on && r.status !== 'published') {
    try { require('./webhooks').emit('release.published', { product, version: r.version, branch: r.branch }); } catch { /* webhooks are optional */ }
  }
  return row(product, r.branch, r.version);
}

function remove(product, branch, version) {
  const r = row(product, cleanBranch(branch), cleanVersion(version));
  if (!r) throw new ReleaseError('No such release.', 404);
  db.q('DELETE FROM versions WHERE product = ? AND branch = ? AND version = ?').run(product, r.branch, r.version);
  fs.rmSync(filePath(r), { force: true });
}

// ---- signed replies ------------------------------------------------------------------------
// For handleLicense / handleHeartbeat: { update } when a newer release this key may download exists.
function updateField(productId, keyRow, body) {
  if (!body || !VERSION_RE.test(String(body.version || ''))) return {};
  const branch = body.branch == null || body.branch === '' ? 'stable' : String(body.branch);
  if (!BRANCH_RE.test(branch)) return {};
  const r = latest(productId, branch, parseFeatures(keyRow && keyRow.features));
  if (!r || compare(r.version, body.version) <= 0) return {};
  return { update: { version: r.version, sha256: r.file_sha256, size: r.file_size, notes: r.notes || '' } };
}

// ---- download (client route) ---------------------------------------------------------------
// `error` is for older clients. { data, sig } is the signed reply, with its own type ('download_refused')
// so it can never pass as the answer to another request.
function refuse(res, code, error, product, hwid, nonce = '') {
  const data = JSON.stringify({ v: cfg.proto, t: 'download_refused', product: product.id, status: 'fail', reason: error, hwid, nonce, ts: now() });
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error, data, sig: kc.sign(product, data).toString('base64') }));
}

// POST /v1/products/<id>/download  { key, hwid, version?, branch?, nonce? }
async function download({ res, ip, product }, { body, key, hwid, nonce }) {
  const fail = (code, why) => { db.log('release_download_fail', { key, hwid, ip, detail: why, product: product.id }); return refuse(res, code, why, product, hwid, nonce); };
  if (db.isLockedDown(product)) return fail(403, 'locked');
  if (!key || !hwid || isActivation(hwid)) return fail(403, 'bad_request');
  if (db.blocked(hwid, ip)) return fail(403, 'blocked');
  const k = db.getKey(key);
  const bad = checkKey(k, product.id, now());
  if (bad) return fail(403, bad.reason);
  if (!db.machinesOf(key).some((m) => m.hwid === hwid)) return fail(403, 'not_activated');
  let branch;
  try { branch = cleanBranch(body.branch); } catch { return fail(404, 'no_release'); }
  const features = parseFeatures(k.features);
  let r;
  if (body.version) {
    r = VERSION_RE.test(String(body.version)) ? row(product.id, branch, String(body.version)) : null;
    if (r && r.status !== 'published') r = null;
  } else r = latest(product.id, branch, features);
  if (!r) return fail(404, 'no_release');
  if (r.feature && !features.includes(r.feature)) return fail(403, 'feature_required');
  // A Pi's upload is small: one key may fetch at most DOWNLOADS_PER_DAY files a day.
  const today = db.q("SELECT COUNT(*) c FROM logs WHERE event = 'release_download' AND key = ? AND ts >= ?").get(key, now() - 86_400).c;
  if (today >= DOWNLOADS_PER_DAY) return fail(429, 'download_limit');
  let st;
  try { st = fs.statSync(filePath(r)); } catch { return fail(404, 'no_release'); }
  db.log('release_download', { key, hwid, ip, detail: `${r.branch}/${r.version}`, product: product.id });
  res.writeHead(200, {
    'content-type': 'application/octet-stream', 'content-length': st.size, 'x-content-type-options': 'nosniff',
    'content-disposition': `attachment; filename="${displayName(r.file_name, 'download')}"`, 'x-sha256': r.file_sha256,
  });
  const file = fs.createReadStream(filePath(r)).on('error', () => res.destroy());
  res.on('close', () => file.destroy()); // pipe() leaves the file open when the customer cancels
  file.pipe(res);
}

// ---- web panel -----------------------------------------------------------------------------
// Called by bin/webadmin.js after its session and CSRF checks. Returns false for paths that aren't ours.
//   GET  /admin/api/versions
//   POST /admin/api/versions/upload?product&version&branch&notes&feature&name   raw file body
//   POST /admin/api/versions/publish|unpublish|delete   { product, branch, version }
async function panel(req, res, pathname, query, ip, json) {
  const [, , , , action] = pathname.split('/');
  if (req.method === 'GET' && !action) return json(res, 200, { versions: list(), maxMb: maxBytes() / 1_048_576 });
  if (req.method !== 'POST' || !['upload', 'publish', 'unpublish', 'delete'].includes(action)) return false;
  try {
    if (action === 'upload') {
      const len = req.headers['content-length'] == null ? null : Number(req.headers['content-length']);
      const r = await add({ product: String(query.product || ''), version: query.version, branch: query.branch, notes: query.notes, feature: query.feature, name: query.name }, req, len);
      db.log('admin_release_add', { product: r.product, ip, detail: `${r.branch}/${r.version}` });
      return json(res, 200, { ok: true, release: r });
    }
    let b = {};
    try { const chunks = []; let n = 0; for await (const c of req) { n += c.length; if (n > 4096) throw new Error('big'); chunks.push(c); } b = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); }
    catch { return json(res, 400, { error: 'bad body' }); }
    const p = String(b.product || '');
    if (action === 'delete') remove(p, b.branch || 'stable', b.version);
    else setPublished(p, b.branch || 'stable', b.version, action === 'publish');
    db.log('admin_release_' + action, { product: p, ip, detail: `${b.branch || 'stable'}/${b.version}` });
    return json(res, 200, { ok: true });
  } catch (e) {
    if (e instanceof ReleaseError) { req.resume(); return json(res, e.status, { error: e.message }); }
    throw e;
  }
}

module.exports = { compare, add, list, latest, setPublished, remove, updateField, download, panel, ReleaseError, filePath, VERSION_RE, BRANCH_RE };
