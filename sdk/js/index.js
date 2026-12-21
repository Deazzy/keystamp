'use strict';
// Keystamp JavaScript client SDK (Node 18+). Zero dependencies.
//
//   const { LicenseClient } = require('./sdk/js');
//   const client = new LicenseClient({
//     server: 'https://licenses.example.com',
//     product: 'myapp',
//     publicKey: 'BASE64-PUBLIC-KEY-FROM-`admin product create`',
//   });
//   const lic = await client.activate(userKey, machineId);   // throws LicenseError if refused
//   console.log(lic.plan, lic.expires);
//   client.startHeartbeat(userKey, machineId, { onRevoked: (err) => process.exit(1) });
//   if (lic.features.includes('export')) enableExport();
//   await client.deactivate(userKey, machineId);              // on exit: frees a floating seat
//
//   const { key } = await client.startTrial(machineId);         // free trial for this machine
//   const file = await client.requestOfflineLicense(key, id);   // save it; then, with no network:
//   const offline = client.verifyLicenseFile(file, machineId);  // throws if forged/expired/other PC
//
// What it checks for you, on every reply:
//   1. the Ed25519 signature is valid for YOUR product's public key (a fake server can't forge it)
//   2. the reply names your product and the right message type
//   3. the reply echoes the random nonce this call just generated (a recorded old reply is refused)
//   4. the login reply echoes the one-time challenge from this login

const crypto = require('node:crypto');

const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const DEFAULT_SEAL_MAGIC = 'KEYSTAMP-SEAL-v1';

// Plain-English text for every reason code, safe to show to your customers.
const MESSAGES = {
  no_key: 'No license key has been entered yet.',
  invalid_key: "That license key wasn't recognised. Check it for typos.",
  banned: 'This license key has been disabled. Please contact support.',
  expired: 'This license has expired. Renew it to keep using the app.',
  hwid_mismatch: 'This license key is already activated on another computer.',
  seat_limit: 'This license key is already activated on the maximum number of computers. Free one up in the customer portal, or contact support.',
  concurrent_limit: 'Too many computers are using this license key right now. Close the app on another computer and try again.',
  not_activated: "This computer's activation has ended. Restart the app to activate again.",
  offline_active: "This computer has an offline license file that is still valid, so its seat can't be released until the file expires.",
  release_limit: 'This license has been moved between computers too often recently. Please try again later or contact support.',
  locked: 'Licensing for this app is paused for the moment. Please try again later.',
  no_trial: "Free trials aren't available for this app.",
  trial_limit: "Too many free trials were started from your network today. Try again tomorrow or buy a license.",
  offline_not_allowed: "This license doesn't allow offline use.",
  offline: "Can't reach the license server. Check your internet connection and try again.",
  grace_expired: 'The app has been offline for too long. Connect to the internet to keep using it.',
  rate_limited: 'Too many attempts. Wait a minute and try again.',
  clock: "Your computer's date and time look wrong. Correct them and try again.",
  bad_signature: "The license server's reply could not be verified. Something may be intercepting the connection.",
  bad_file: "That isn't a valid license file for this app.",
};
function explain(reason) { return MESSAGES[reason] || `The license check failed (${reason}). Please try again or contact support.`; }

class LicenseError extends Error {
  constructor(reason, message) {
    super(message || explain(reason));
    this.name = 'LicenseError';
    this.reason = reason;            // machine-readable code, e.g. invalid_key, banned, expired, seat_limit, offline
    this.userMessage = explain(reason); // a sentence you can show your customer as-is
  }
  // True when the server definitely said no (as opposed to "couldn't reach it").
  get isRefusal() { return !NETWORK_REASONS.has(this.reason); }
}
const NETWORK_REASONS = new Set(['offline', 'bad_response', 'rate_limited']);
// Short fingerprint of a license key, as the server puts it in signed heartbeat replies.
const keyId = (key) => crypto.createHash('sha256').update(String(key), 'utf8').digest('hex').slice(0, 32);

class LicenseClient {
  constructor({ server, product, publicKey, fetchImpl = globalThis.fetch, timeoutMs = 10_000, version, branch } = {}) {
    if (!server || !product || !publicKey) throw new Error('LicenseClient needs { server, product, publicKey }');
    const raw = Buffer.from(publicKey, 'base64');
    if (raw.length !== 32) throw new Error('publicKey must be the 32-byte Ed25519 key, base64');
    this.base = String(server).replace(/\/+$/, '') + `/v1/products/${encodeURIComponent(product)}`;
    this.product = product;
    this.pub = crypto.createPublicKey({ key: Buffer.concat([SPKI_PREFIX, raw]), format: 'der', type: 'spki' });
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.appVersion = version ? { version: String(version), branch: String(branch || 'stable') } : null; // lets the server announce updates
    this._hb = null;
  }

  // POST to the server, verify the signature, and return the parsed signed payload.
  async _post(path, body) {
    try {
      return await this.fetch(this.base + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(this.appVersion ? { ...body, ...this.appVersion } : body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      throw new LicenseError('offline', `license server unreachable: ${e.cause ? e.cause.code || e.cause.message : e.message}`);
    }
  }

  // The one way every reply is read: check the signature, then that it answers this product and
  // one of the expected request types. Returns the signed payload; `_env` is the signed original
  // (for the offline cache) and `_text` the reply exactly as received (for license files).
  async _call(path, body, expectTypes) {
    const r = await this._post(path, body);
    const text = await r.text();
    let env; try { env = JSON.parse(text); } catch { env = null; }
    if (!env || typeof env.data !== 'string' || typeof env.sig !== 'string') {
      throw new LicenseError(r.status === 429 ? 'rate_limited' : 'bad_response', env && env.error ? String(env.error) : `HTTP ${r.status}`);
    }
    const ok = crypto.verify(null, Buffer.from(env.data, 'utf8'), this.pub, Buffer.from(env.sig, 'base64'));
    if (!ok) throw new LicenseError('bad_signature', 'reply was not signed by the license server');
    const msg = JSON.parse(env.data);
    if (![].concat(expectTypes).includes(msg.t) || msg.product !== this.product) throw new LicenseError('bad_response', 'reply is for a different request');
    Object.defineProperty(msg, '_env', { value: env });
    Object.defineProperty(msg, '_text', { value: text });
    return msg;
  }

  // Calls that carry a nonce (everything except a license login) all end the same way: the reply
  // must echo our nonce, and a refusal becomes a LicenseError with the server's reason.
  async _callWithNonce(path, body, expectTypes) {
    const nonce = crypto.randomBytes(16).toString('base64');
    const msg = await this._call(path, { ...body, nonce }, expectTypes);
    if (msg.nonce !== nonce) throw new LicenseError('replay', `${path.slice(1)} reply does not carry our nonce`);
    if (msg.status !== 'ok') throw new LicenseError(msg.reason || 'refused');
    return msg;
  }

  // Full login: init (get a one-time challenge) then license (check the key on this machine).
  // Resolves { plan, kind, features[], expires (Date|null), secret (Buffer K), epoch, seats,
  //            seatsUsed, concurrent, heartbeatSec }.
  async activate(key, machineId) {
    const nonce = crypto.randomBytes(32).toString('base64');
    const init = await this._call('/init', { nonce }, 'init');
    if (init.nonce !== nonce) throw new LicenseError('replay', 'init reply does not carry our nonce');

    const lic = await this._call('/license', {
      key, hwid: machineId, sessionid: init.sessionid, challenge: init.challenge,
    }, 'license');
    // A refusal only echoes the challenge; an approval must echo both the challenge and our nonce.
    if (lic.challenge !== init.challenge || (lic.status === 'ok' && lic.nonce !== nonce)) {
      throw new LicenseError('replay', 'license reply does not match this login');
    }
    if (lic.status !== 'ok') throw new LicenseError(lic.reason || 'refused');
    if (lic.hwid !== machineId) throw new LicenseError('replay', 'license reply is for another machine');
    const out = licenseFromSigned(lic);
    Object.defineProperty(out, '_env', { value: lic._env });
    return out;
  }

  // One re-check while the app runs. Resolves { plan, expires, secret } or throws LicenseError.
  async heartbeat(key, machineId, proof = undefined) {
    const hb = await this._callWithNonce('/heartbeat', { key, hwid: machineId, proof }, 'heartbeat');
    // The signed reply names the machine and key it approved; it must be ours. (Servers from before
    // this check don't send the fields, so their absence is allowed.)
    if ('hwid' in hb && hb.hwid !== machineId) throw new LicenseError('replay', 'heartbeat reply is for another machine');
    if ('kid' in hb && hb.kid !== keyId(key)) throw new LicenseError('replay', 'heartbeat reply is for another license');
    return { plan: hb.plan, kind: hb.kind, features: hb.features || [], expires: hb.expires ? new Date(hb.expires * 1000) : null, secret: Buffer.from(hb.secret, 'base64'), update: hb.update || null };
  }

  // Give this machine's seat back (call when the app exits, for floating licenses, or when the
  // user wants to move the license to another PC).
  async deactivate(key, machineId) {
    this.stopHeartbeat();
    await this._callWithNonce('/deactivate', { key, hwid: machineId }, 'deactivate');
    return true;
  }

  // Start (or resume) the free trial for this machine. Resolves { key, expires (Date|null) }.
  // Then call activate(key, machineId) like any other key.
  async startTrial(machineId) {
    const r = await this._callWithNonce('/trial', { hwid: machineId }, 'trial');
    if (r.hwid !== machineId) throw new LicenseError('replay', 'trial reply is for another machine');
    return { key: r.key, expires: r.expires ? new Date(r.expires * 1000) : null, existing: r.existing };
  }

  // Activate this machine and get a signed license file (a string) to store on disk.
  async requestOfflineLicense(key, machineId) {
    // Success is the license file itself (type 'offline', no nonce: it's meant to be stored);
    // a refusal is a signed 'offline_refused' reply that echoes our nonce.
    const nonce = crypto.randomBytes(16).toString('base64');
    const msg = await this._call('/offline', { key, hwid: machineId, nonce }, ['offline', 'offline_refused']);
    if (msg.t === 'offline_refused') {
      if (msg.nonce !== nonce) throw new LicenseError('replay', 'offline reply does not carry our nonce');
      throw new LicenseError(msg.reason || 'refused');
    }
    this.verifyLicenseFile(msg._text, machineId); // never store something we can't verify
    return msg._text;
  }

  // Check a license file with NO network: signature, product, machine and dates.
  // Returns { key, plan, kind, features, expires, validUntil } or throws LicenseError.
  verifyLicenseFile(fileText, machineId, now = new Date()) {
    let env;
    try { env = JSON.parse(fileText); } catch { throw new LicenseError('bad_file', 'not a license file'); }
    if (!env || typeof env.data !== 'string' || typeof env.sig !== 'string') throw new LicenseError('bad_file', 'not a license file');
    if (!crypto.verify(null, Buffer.from(env.data, 'utf8'), this.pub, Buffer.from(env.sig, 'base64'))) {
      throw new LicenseError('bad_signature', 'license file was not signed by the license server');
    }
    const d = JSON.parse(env.data);
    if (d.t !== 'offline' || d.product !== this.product) throw new LicenseError('bad_file', 'license file is for another product');
    if (d.hwid !== machineId) throw new LicenseError('hwid_mismatch', 'license file is for another machine');
    const t = Math.floor(now.getTime() / 1000);
    if (d.issued > t + 86_400) throw new LicenseError('clock', 'system clock is behind the license issue date');
    if (d.valid_until < t) throw new LicenseError('expired', 'license file has expired; reconnect to renew it');
    return { key: d.key, plan: d.plan, kind: d.kind, features: d.features || [], expires: d.expires ? new Date(d.expires * 1000) : null,
             validUntil: new Date(d.valid_until * 1000) };
  }

  // Re-check every `intervalSec`. A definite refusal (banned/expired/...) calls onRevoked.
  // Network errors are tolerated up to `maxMissed` times in a row (so a Wi-Fi blip doesn't
  // kill the app), then onRevoked is called with reason 'offline'.
  startHeartbeat(key, machineId, { intervalSec = 180, maxMissed = 3, onRevoked = () => {}, onOk = () => {} } = {}) {
    this.stopHeartbeat();
    let missed = 0;
    const tick = async () => {
      try {
        const r = await this.heartbeat(key, machineId);
        missed = 0;
        onOk(r);
      } catch (e) {
        const definite = e instanceof LicenseError && e.isRefusal;
        if (definite) { this.stopHeartbeat(); return onRevoked(e); }
        if (++missed >= maxMissed) { this.stopHeartbeat(); return onRevoked(new LicenseError('offline', 'license server unreachable')); }
      }
    };
    this._hb = setInterval(tick, intervalSec * 1000);
    if (this._hb.unref) this._hb.unref();
    return this._hb;
  }

  stopHeartbeat() { if (this._hb) clearInterval(this._hb); this._hb = null; }
}

function licenseFromSigned(lic) {
  return {
    plan: lic.plan,
    kind: lic.kind,
    features: lic.features || [],
    expires: lic.expires ? new Date(lic.expires * 1000) : null,
    secret: Buffer.from(lic.secret, 'base64'),
    epoch: lic.epoch,
    seats: lic.seats,
    seatsUsed: lic.seats_used,
    concurrent: lic.concurrent,
    heartbeatSec: lic.hb_interval || 180,
    update: lic.update || null, // { version, sha256, size, notes } when a newer release is available
  };
}

// Unlock a blob sealed with `admin seal` using the secret K from a successful activate().
// Returns the plaintext Buffer, or null if K is wrong or the blob was tampered with.
function unseal({ nonce, data, tag }, K, magic = DEFAULT_SEAL_MAGIC) {
  // `admin seal` always makes a 16-byte nonce. Refuse anything else before doing any work: the tag
  // has no length marker between nonce and plaintext, so a longer nonce could hide a swap.
  if (!nonce || nonce.length !== 16 || !data || !tag) return null;
  const sha = (...b) => { const h = crypto.createHash('sha256'); for (const x of b) h.update(x); return h.digest(); };
  const out = Buffer.alloc(data.length);
  for (let i = 0; i * 32 < data.length; i++) {
    const ctr = Buffer.alloc(4); ctr.writeUInt32LE(i, 0);
    const block = sha(K, nonce, ctr);
    for (let j = 0; j < 32 && i * 32 + j < data.length; j++) out[i * 32 + j] = data[i * 32 + j] ^ block[j];
  }
  const expect = sha(Buffer.from(magic), K, nonce, out);
  return expect.length === tag.length && crypto.timingSafeEqual(expect, tag) ? out : null;
}

// ---------------------------------------------------------------------------------------------
// Machine id and cache folder helpers (also used by the high-level Keystamp class below).
// ---------------------------------------------------------------------------------------------
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// The OS's own install id: Windows MachineGuid, macOS IOPlatformUUID, Linux /etc/machine-id.
// Returns null if none could be read.
function rawMachineId() {
  const { execFileSync } = require('node:child_process');
  const run = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000, windowsHide: true });
  try {
    if (process.platform === 'win32') {
      const m = /MachineGuid\s+REG_SZ\s+(\S+)/i.exec(run('reg', ['query', String.raw`HKLM\SOFTWARE\Microsoft\Cryptography`, '/v', 'MachineGuid', '/reg:64']));
      if (m) return m[1];
    } else if (process.platform === 'darwin') {
      const m = /"IOPlatformUUID"\s*=\s*"([^"]+)"/.exec(run('ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice']));
      if (m) return m[1];
    } else {
      for (const f of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
        try { const v = fs.readFileSync(f, 'utf8').trim(); if (v) return v; } catch {}
      }
    }
  } catch {}
  return null;
}

// Where an app should keep its license cache: %LOCALAPPDATA%\<app>, ~/Library/Application Support/<app>,
// or $XDG_CONFIG_HOME/<app> (~/.config/<app>).
function defaultCacheDir(appName) {
  const home = os.homedir();
  let base;
  if (process.platform === 'win32') base = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  else if (process.platform === 'darwin') base = path.join(home, 'Library', 'Application Support');
  else base = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
  return path.join(base, appName);
}

// A stable id for this computer, scoped to one product: hex(SHA-256("keystamp:" + product + ":" + raw))[0:32].
// Every Keystamp SDK computes it the same way. If the OS id can't be read, a random id is created
// once and kept in `fallbackDir`.
function machineId(product, fallbackDir) {
  let raw = rawMachineId();
  if (!raw) {
    const dir = fallbackDir || defaultCacheDir(product);
    const f = path.join(dir, 'machine-id');
    try { raw = fs.readFileSync(f, 'utf8').trim(); } catch {}
    if (!raw) {
      raw = crypto.randomBytes(16).toString('hex');
      try { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(f, raw, { mode: 0o600 }); } catch {}
    }
  }
  return crypto.createHash('sha256').update(`keystamp:${product}:${raw}`).digest('hex').slice(0, 32);
}

// ---------------------------------------------------------------------------------------------
// Keystamp: the easy way. One object that remembers the key, works offline for a grace period,
// re-checks in the background and tells you when the license goes away.
//
//   const ks = new Keystamp({ server, product, publicKey, appName: 'My App' });
//   let lic;
//   try { lic = await ks.check(); }                      // the key saved last time (works offline too)
//   catch { lic = await ks.activate(askUserForKey()); }  // first run: activate and save the key
//   if (lic.has('export')) enableExport();
//   ks.on('revoked', (err) => { showMessage(err.userMessage); quit(); });
//   process.on('exit') -> await ks.close()               // frees a floating seat
// ---------------------------------------------------------------------------------------------
const DAY = 86_400;

class Keystamp extends require('node:events').EventEmitter {
  constructor({ server, product, publicKey, appName, offlineGraceDays = 7, cacheDir, machineId: mid,
                heartbeat = true, fetchImpl, timeoutMs, version, branch } = {}) {
    super();
    this.client = new LicenseClient({ server, product, publicKey, fetchImpl, timeoutMs, version, branch });
    this.product = product;
    this.graceSec = Math.max(0, offlineGraceDays) * DAY;
    this.cacheDir = cacheDir || defaultCacheDir(appName || product);
    this.cacheFile = path.join(this.cacheDir, `keystamp-${product.replaceAll(/[^\w.-]/g, '_')}.json`);
    this.machineId = mid || machineId(product, this.cacheDir);
    this.autoHeartbeat = heartbeat;
    this.license = null;
    this._timer = null;
    this._gen = 0;
  }

  // The key saved by the last successful activate(), or null.
  get savedKey() { return this._load().key || null; }

  // First run, or the user typed a new key: check it online and remember it.
  async activate(key) {
    key = String(key || '').trim();
    if (!key) throw new LicenseError('no_key');
    let lic;
    try { lic = await this.client.activate(key, this.machineId); } catch (e) {
      if (e instanceof LicenseError && e.isRefusal && this._load().key === key) this._save({ key });
      throw e;
    }
    this._save({ key, envelope: lic._env });
    return this._use(this._wrap(key, lic, false));
  }

  // Every later start: re-check the saved key. If the server can't be reached, the last signed
  // reply on disk is accepted for up to `offlineGraceDays` after it was issued.
  async check(key = this.savedKey) {
    if (!key) throw new LicenseError('no_key');
    try {
      return await this.activate(key);
    } catch (e) {
      if (!(e instanceof LicenseError) || e.isRefusal) throw e;
      const cached = this._fromCache(key); // throws grace_expired / clock / ... if unusable
      return this._use(cached);
    }
  }

  // Start (or resume) this machine's free trial, then activate it like a normal key.
  async startTrial() {
    const t = await this.client.startTrial(this.machineId);
    return this.activate(t.key);
  }

  // Sign out: hand this machine's seat back to the key and forget the key.
  async deactivate() {
    const key = this.savedKey;
    this.stop();
    try { if (key) await this.client.deactivate(key, this.machineId); }
    finally { this._save({}); this.license = null; }
  }

  // Call when the app quits. Floating licenses give their "running now" slot back.
  async close() {
    this.stop();
    const lic = this.license;
    if (lic && lic.concurrent > 0 && !lic.offline) {
      try { await this.client.deactivate(lic.key, this.machineId); } catch {}
    }
  }

  // Bumping _gen makes any check still waiting on the server drop its result instead of saving it,
  // reinstating the license or rescheduling after a sign-out.
  stop() { this._gen += 1; if (this._timer) clearTimeout(this._timer); this._timer = null; }

  // ---- internals ----------------------------------------------------------------------------
  _wrap(key, lic, offline, offlineUntil = null) {
    return Object.assign(lic, {
      key, offline, offlineUntil,
      // A feature only counts while the license itself is still in date.
      has: (f) => (!lic.expires || lic.expires.getTime() > Date.now()) && lic.features.includes(f),
    });
  }

  _use(lic) {
    this.license = lic;
    if (this.autoHeartbeat) this._schedule();
    return lic;
  }

  _schedule() {
    this.stop();
    const sec = this.license.offline ? Math.min(this.license.heartbeatSec, 60) : this.license.heartbeatSec;
    // _tick handles its own errors; if something unexpected still escapes, keep checking rather
    // than leaving the current license in place with no further checks.
    const gen = this._gen;
    this._timer = setTimeout(() => this._tick(gen).catch(() => { if (this.license && gen === this._gen) this._schedule(); }), sec * 1000);
    if (this._timer.unref) this._timer.unref();
  }

  async _tick(gen) {
    const cur = this.license;
    if (!cur || gen !== this._gen) return;
    const cachedTs = this._cachedTs();
    const now = Math.floor(Date.now() / 1000);
    try {
      let next;
      if (cur.offline || now - cachedTs > DAY) {
        // Offline start, or the cached reply is a day old: do a full check so the cache stays fresh.
        const lic = await this.client.activate(cur.key, this.machineId);
        if (gen !== this._gen) return;
        this._save({ key: cur.key, envelope: lic._env });
        next = this._wrap(cur.key, lic, false);
      } else {
        const hb = await this.client.heartbeat(cur.key, this.machineId);
        if (gen !== this._gen) return;
        next = this._wrap(cur.key, Object.assign({}, cur, hb), false);
      }
      const changed = cur.offline || next.plan !== cur.plan || String(next.features) !== String(cur.features);
      this.license = next;
      if (changed) this.emit('change', next);
    } catch (e) {
      if (gen !== this._gen) return; // signed out or restarted while we were waiting
      if (e instanceof LicenseError && e.isRefusal) {
        this._save({ key: cur.key }); // no offline grace for a refused key
        this.license = null;
        return this.emit('revoked', e);
      }
      // Can't reach the server: keep running while the offline grace lasts.
      try {
        const cached = this._fromCache(cur.key);
        if (!cur.offline) { this.license = cached; this.emit('offline', cached); }
      } catch (ge) {
        this.license = null;
        return this.emit('revoked', ge);
      }
    }
    this._schedule();
  }

  // Age of the cached signed reply. The cache file is the user's to edit, so anything odd counts
  // as "no usable cache", which makes the next check a full online one.
  _cachedTs() {
    try {
      const env = this._load().envelope;
      if (!env || typeof env.data !== 'string') return 0;
      const ts = JSON.parse(env.data).ts;
      return Number.isFinite(ts) ? ts : 0;
    } catch { return 0; }
  }

  _fromCache(key) {
    const c = this._load();
    if (!c.envelope || c.key !== key || this.graceSec === 0) throw new LicenseError('offline');
    const env = c.envelope;
    const pub = this.client.pub;
    if (typeof env.data !== 'string' || !crypto.verify(null, Buffer.from(env.data, 'utf8'), pub, Buffer.from(String(env.sig), 'base64'))) {
      throw new LicenseError('offline');
    }
    const d = JSON.parse(env.data);
    if (d.t !== 'license' || d.product !== this.product || d.status !== 'ok' || d.hwid !== this.machineId) throw new LicenseError('offline');
    const now = Math.floor(Date.now() / 1000);
    if (d.ts > now + DAY) throw new LicenseError('clock');
    if (d.expires && d.expires < now) throw new LicenseError('expired');
    let until = d.ts + this.graceSec;
    if (d.expires && d.expires < until) until = d.expires;
    if (until < now) throw new LicenseError('grace_expired');
    return this._wrap(key, licenseFromSigned(d), true, new Date(until * 1000));
  }

  _load() {
    try { const j = JSON.parse(fs.readFileSync(this.cacheFile, 'utf8')); return j && typeof j === 'object' ? j : {}; } catch { return {}; }
  }

  _save(obj) {
    if (this.graceSec === 0) delete obj.envelope; // offline grace off: never store signed replies
    try {
      fs.mkdirSync(this.cacheDir, { recursive: true, mode: 0o700 });
      // Owner-only even if an older cache file with wider permissions is already there.
      const fd = fs.openSync(this.cacheFile, 'w', 0o600);
      try { if (process.platform !== 'win32') fs.fchmodSync(fd, 0o600); fs.writeFileSync(fd, JSON.stringify(obj)); } finally { fs.closeSync(fd); }
    } catch {}
  }
}

module.exports = { Keystamp, LicenseClient, LicenseError, unseal, machineId, defaultCacheDir, explain };

