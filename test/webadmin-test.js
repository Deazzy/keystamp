'use strict';
// Web admin panel: first-run setup, password sign-in, sessions, CSRF, lockout and TOTP 2FA.
const { check, done } = require('./_tmpenv'); // must load first: throwaway DB + keys
process.env.KEYSTAMP_ADMIN_TOKEN = 'test-admin-token-xyz';

const db = require('../src/db');
const auth = require('../src/webadmin-auth');
const { server } = require('../bin/webadmin');

const PW = 'correct horse battery staple';

async function main() {
  db.open();
  db.createProduct({ id: 'app', name: 'App' });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const req = async (p, { method = 'GET', body, cookie, csrf, origin, ip } = {}) => {
    const headers = {};
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (cookie) headers.cookie = cookie;
    if (csrf) headers['x-csrf-token'] = csrf;
    if (origin) headers.origin = origin;
    const r = await fetch(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    let data = {}; try { data = await r.json(); } catch {}
    return { status: r.status, data, setCookie: r.headers.get('set-cookie'), headers: r.headers };
  };
  const cookieOf = (sc) => sc && sc.split(';')[0];

  // page + headers
  const page = await fetch(base + '/');
  check('panel page loads', page.status === 200);
  check('page sends a strict CSP', /script-src 'self'/.test(page.headers.get('content-security-policy') || ''));
  check('page refuses framing', page.headers.get('x-frame-options') === 'DENY');
  // theme.js: a fixed static script, served like app.js with the same headers
  const html = await page.text();
  const th = await fetch(base + '/assets/theme.js');
  const thBody = await th.text();
  check('theme.js is served as JavaScript', th.status === 200 && /^text\/javascript/.test(th.headers.get('content-type') || ''));
  check('theme.js carries nosniff and the CSP', th.headers.get('x-content-type-options') === 'nosniff' && /script-src 'self'/.test(th.headers.get('content-security-policy') || ''));
  check('theme.js only accepts known theme and palette names', /'light' \|\| t === 'dark'/.test(thBody) && /\['mono', 'ocean', 'sage', 'stamp'\]\.includes\(p\)/.test(thBody));
  check('theme.js only accepts a well-formed background name', thBody.includes('/^[a-z][a-z0-9-]{0,79}$/.test(b)'));
  check('the whole content policy, word for word', page.headers.get('content-security-policy') === "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
  for (const n of ['stitched', 'stitched-light', 'stitched-thumb', 'stitched-light-thumb']) {
    const pic = await fetch(base + '/assets/backgrounds/' + n + '.webp'), bytes = Buffer.from(await pic.arrayBuffer());
    check(n + '.webp is served as WebP, cacheable, nosniff', pic.status === 200 && pic.headers.get('content-type') === 'image/webp' && bytes.toString('latin1', 8, 12) === 'WEBP'
      && pic.headers.get('cache-control') === 'public, max-age=86400' && pic.headers.get('x-content-type-options') === 'nosniff');
  }
  check('the page itself is still never cached', page.headers.get('cache-control') === 'no-store');
  check('other background paths are refused', (await fetch(base + '/assets/backgrounds/nope.webp')).status === 404 && (await fetch(base + '/assets/backgrounds/..%2Fapp.js')).status === 404);
  const backdrop = await fetch(base + '/assets/backdrop.js'), bdBody = await backdrop.text();
  check('backdrop.js is served, and has no way to send an upload anywhere', backdrop.status === 200 && /^text\/javascript/.test(backdrop.headers.get('content-type')) && !/fetch|XMLHttpRequest|sendBeacon|WebSocket|FormData|\bapi\(|\bpost\(/.test(bdBody));
  check('assets answer GET only', (await fetch(base + '/assets/theme.js', { method: 'POST' })).status !== 200);
  check('page has no inline script or style attribute (CSP stays strict)', !/<script(?![^>]*\bsrc=)[^>]*>/.test(html) && !/\sstyle=/.test(html) && !/\son[a-z]+=/.test(html));
  const appJs = await (await fetch(base + '/assets/app.js')).text();
  check('the picker keeps still images and animated backgrounds in two labelled groups', /id="bgTiles" role="group" aria-labelledby="bgLabel bgImagesLabel"/.test(appJs) && /id="bgAnimated" role="group" aria-labelledby="bgLabel bgAnimatedLabel"/.test(appJs));
  check('app.js builds no style="" attributes', !/style="/.test(appJs));

  const s = await req('/admin/api/session');
  check('fresh install needs setup', s.data.setup === false && s.data.authed === false);
  check('API is closed without a session', (await req('/admin/api/overview')).status === 401);

  // setup
  check('setup rejects a wrong token', (await req('/admin/api/auth/setup', { method: 'POST', body: { token: 'nope', password: PW } })).status === 401);
  check('setup rejects a short password', (await req('/admin/api/auth/setup', { method: 'POST', body: { token: 'test-admin-token-xyz', password: 'short' } })).status === 400);
  check('setup refuses a cross-origin request', (await req('/admin/api/auth/setup', { method: 'POST', origin: 'https://evil.example', body: { token: 'test-admin-token-xyz', password: PW } })).status === 403);
  const setup = await req('/admin/api/auth/setup', { method: 'POST', body: { token: 'test-admin-token-xyz', password: PW } });
  check('setup with the admin token works', setup.status === 200 && !!setup.data.csrf);
  check('session cookie is HttpOnly + SameSite=Strict', /HttpOnly/.test(setup.setCookie) && /SameSite=Strict/.test(setup.setCookie));
  const stored = JSON.stringify(auth.loadStore());
  check('password is stored hashed (scrypt), never in plain text', !stored.includes(PW) && auth.loadStore().password.alg === 'scrypt');
  check('setup cannot run twice', (await req('/admin/api/auth/setup', { method: 'POST', body: { token: 'test-admin-token-xyz', password: PW } })).status === 409);

  let cookie = cookieOf(setup.setCookie), csrf = setup.data.csrf;
  check('a stray % in another cookie does not break the session', (await req('/admin/api/overview', { cookie: 'other=100%; ' + cookie })).status === 200);
  const ovr = await req('/admin/api/overview', { cookie });
  check('session opens the API', ovr.status === 200);
  check('overview heatmap is 168 whole-number buckets', Array.isArray(ovr.data.heat28d) && ovr.data.heat28d.length === 168 && ovr.data.heat28d.every((n) => Number.isInteger(n) && n >= 0));
  check('overview logins14d has 14 days', Array.isArray(ovr.data.logins14d) && ovr.data.logins14d.length === 14);
  check('the admin token alone no longer opens the API', (await fetch(base + '/admin/api/overview', { headers: { authorization: 'Bearer test-admin-token-xyz' } })).status === 401);

  check('overview has no last check time before the first license check', ovr.data.server.lastCheck === null);

  // CSRF
  const mintNoCsrf = await req('/admin/api/mint', { method: 'POST', cookie, body: { product: 'app' } });
  check('mutation without CSRF token is refused', mintNoCsrf.status === 403);
  const mint = await req('/admin/api/mint', { method: 'POST', cookie, csrf, body: { product: 'app', plan: 'pro' } });
  check('mutation with CSRF token works and returns the row', mint.status === 200 && mint.data.row && mint.data.row.plan === 'pro');
  const ban = await req('/admin/api/ban', { method: 'POST', cookie, csrf, body: { key: mint.data.key, banned: true } });
  check('key actions return the updated key', ban.data.key && ban.data.key.status === 'banned');
  check('wrong Origin on a mutation is refused', (await req('/admin/api/ban', { method: 'POST', cookie, csrf, origin: 'https://evil.example', body: { key: mint.data.key, banned: false } })).status === 403);

  // logout
  await req('/admin/api/auth/logout', { method: 'POST', cookie });
  check('logout ends the session', (await req('/admin/api/overview', { cookie })).status === 401);

  // login + throttling
  const ok = await req('/admin/api/auth/login', { method: 'POST', body: { password: PW } });
  check('password sign-in works', ok.status === 200 && !!ok.data.csrf);
  cookie = cookieOf(ok.setCookie); csrf = ok.data.csrf;
  let last;
  for (let i = 0; i < 5; i++) last = await req('/admin/api/auth/login', { method: 'POST', body: { password: 'wrong password!!' } });
  check('5 wrong passwords lock the address out', last.status === 429);
  const errors = [], realError = console.error;
  console.error = (...a) => errors.push(a.join(' '));
  check('lockout holds even for the right password', (await req('/admin/api/auth/login', { method: 'POST', body: { password: PW } })).status === 429);
  console.error = realError;
  check('a locked-out sign-in gets one reply and logs no server error', errors.length === 0);
  check('failed sign-ins are logged', db.recentLogs(50).some((l) => l.event === 'admin_login_fail'));
  auth.noteSuccess('127.0.0.1'); auth.noteSuccess('::ffff:127.0.0.1');

  // A lockout that starts while the password is being checked stops the sign-in: no session is made.
  const realThrottle = auth.throttleState, sessionsBefore = auth.listSessions().length;
  let looks = 0;
  auth.throttleState = () => ({ locked: ++looks > 2, retryAfter: 60 });
  const mid = await req('/admin/api/auth/login', { method: 'POST', body: { password: PW } });
  auth.throttleState = realThrottle;
  check('a lockout during the password check creates no session', mid.status === 429 && looks === 3 && auth.listSessions().length === sessionsBefore);

  // a second session, opened before 2FA exists
  const pre2fa = await req('/admin/api/auth/login', { method: 'POST', body: { password: PW } });
  const cPre = cookieOf(pre2fa.setCookie);

  // 2FA
  check('2FA start needs the password', (await req('/admin/api/security/totp/start', { method: 'POST', cookie, csrf, body: { password: 'nope nope nope' } })).status === 401);
  auth.noteSuccess('127.0.0.1'); auth.noteSuccess('::ffff:127.0.0.1');
  const start = await req('/admin/api/security/totp/start', { method: 'POST', cookie, csrf, body: { password: PW } });
  check('2FA start returns a secret and otpauth URI', /^[A-Z2-7]{32}$/.test(start.data.secret) && start.data.uri.startsWith('otpauth://totp/'));
  const secret = auth.b32decode(start.data.secret);
  const step = Math.floor(Date.now() / 30_000);
  check('2FA enable rejects a bad code', (await req('/admin/api/security/totp/enable', { method: 'POST', cookie, csrf, body: { code: '000000' === auth.hotp(secret, step) ? '111111' : '000000' } })).status === 400);
  check('2FA enable accepts the current code', (await req('/admin/api/security/totp/enable', { method: 'POST', cookie, csrf, body: { code: auth.hotp(secret, step) } })).status === 200);
  check('turning 2FA on signs out other sessions', (await req('/admin/api/overview', { cookie: cPre })).status === 401);
  check('and keeps the one that turned it on', (await req('/admin/api/overview', { cookie })).status === 200);
  check('a used code cannot be replayed', auth.checkTotp(start.data.secret, auth.hotp(secret, step), auth.loadStore().totp.lastStep) === -1);

  const pw = await req('/admin/api/auth/login', { method: 'POST', body: { password: PW } });
  check('with 2FA on, the password alone gives no session', pw.data.step === 'totp' && !pw.setCookie);
  const bad = await req('/admin/api/auth/totp', { method: 'POST', body: { ticket: pw.data.ticket, code: '12345' } });
  check('a wrong 2FA code is refused', bad.status === 401);
  const good = await req('/admin/api/auth/totp', { method: 'POST', body: { ticket: pw.data.ticket, code: auth.hotp(secret, step + 1) } });
  check('the right 2FA code signs in', good.status === 200 && !!good.data.csrf);
  check('a 2FA ticket cannot be reused', (await req('/admin/api/auth/totp', { method: 'POST', body: { ticket: pw.data.ticket, code: auth.hotp(secret, step + 1) } })).status === 401);
  auth.noteSuccess('127.0.0.1'); auth.noteSuccess('::ffff:127.0.0.1');

  // A ticket wrapped in an array used to be found by lookup but never deleted, so it could be reused.
  const pw2 = await req('/admin/api/auth/login', { method: 'POST', body: { password: PW } });
  const arr = await req('/admin/api/auth/totp', { method: 'POST', body: { ticket: [pw2.data.ticket], code: '000000' } });
  check('a 2FA ticket that is not a plain string is refused', arr.status === 401 && arr.data.restart === true);
  // Once its tries are used up, a ticket is gone even if something kept it around.
  const tk = [...['127.0.0.1', '::ffff:127.0.0.1']].map((ip) => auth.takeTicket(pw2.data.ticket, ip)).find(Boolean);
  check('the string ticket is still usable after the array attempt', !!tk);
  if (tk) { tk.tries = auth.TICKET_TRIES; check('a ticket with no tries left is refused', ['127.0.0.1', '::ffff:127.0.0.1'].every((ip) => !auth.takeTicket(pw2.data.ticket, ip))); }
  auth.noteSuccess('127.0.0.1'); auth.noteSuccess('::ffff:127.0.0.1');

  // 2FA can't be silently replaced while it is on: that needs the current code (turn off first).
  const restart = await req('/admin/api/security/totp/start', { method: 'POST', cookie, csrf, body: { password: PW } });
  check('2FA setup is refused while 2FA is already on', restart.status === 409);
  check('enableTotp will not overwrite an active factor', auth.enableTotp(auth.newTotpSecret(), '000000') === false && auth.loadStore().totp.secret === start.data.secret);

  // The admin token comes from KEYSTAMP_ADMIN_TOKEN here, so rotating the file would change nothing.
  const rot = await req('/admin/api/token/rotate', { method: 'POST', cookie, csrf, body: { password: PW } });
  check('token rotation is refused while the env token overrides the file', rot.status === 409 && /KEYSTAMP_ADMIN_TOKEN/.test(rot.data.error || ''));

  // Wrong codes when turning 2FA off count toward the lockout.
  const before = Math.min(auth.failsLeft('127.0.0.1'), auth.failsLeft('::ffff:127.0.0.1'));
  const wrongOff = await req('/admin/api/security/totp/disable', { method: 'POST', cookie, csrf, body: { password: PW, code: '000000' === auth.hotp(secret, Math.floor(Date.now() / 30_000)) ? '111111' : '000000' } });
  check('a wrong code when turning 2FA off is refused and counted', wrongOff.status === 400 && Math.min(auth.failsLeft('127.0.0.1'), auth.failsLeft('::ffff:127.0.0.1')) === before - 1 && auth.totpEnabled());
  auth.noteSuccess('127.0.0.1'); auth.noteSuccess('::ffff:127.0.0.1');

  // Backups are written into a private temp folder and cleaned up.
  const bk = await fetch(base + '/admin/api/backup', { method: 'POST', headers: { cookie, 'x-csrf-token': csrf, 'content-type': 'application/json' }, body: JSON.stringify({ password: PW }) });
  const bkBody = Buffer.from(await bk.arrayBuffer());
  check('backup still downloads a SQLite file', bk.status === 200 && bkBody.subarray(0, 15).toString() === 'SQLite format 3');
  const leftovers = require('node:fs').readdirSync(require('node:os').tmpdir()).filter((f) => f.startsWith('keystamp-backup-'));
  check('backup leaves no temp copy behind', leftovers.length === 0);

  // Parallel sign-in attempts share the per-address limit while their password checks run.
  let got = 0;
  for (let i = 0; i < 8; i++) if (auth.reserve('203.0.113.9')) got++;
  check('in-flight sign-in attempts are capped per address', got === 5);
  for (let i = 0; i < got; i++) auth.release('203.0.113.9');
  check('finished attempts give their slot back', auth.reserve('203.0.113.9'));
  auth.release('203.0.113.9');

  // One IPv6 visitor owns a whole /64: every address in it shares one limit, the next /64 does not.
  const v6 = (n) => n.toString(16).padStart(32, '0').match(/.{4}/g).join(':');
  const home = BigInt('0x20010db8000000010000000000000001');
  for (let i = 0; i < 5; i++) auth.noteFail(v6(home + BigInt(i)));
  const flips = [...Array.from({ length: 128 }).keys()].filter((b) => auth.throttleState(v6(home ^ (1n << BigInt(b)))).locked);
  check('a lockout covers exactly the visitor\'s IPv6 /64', flips.length === 64 && flips.every((b) => b < 64) && auth.throttleState('2001:DB8:0:1::9').locked);
  got = 0;
  for (let i = 0; i < 8; i++) if (auth.reserve(v6(home + (1n << 64n) + BigInt(i)))) got++;
  check('attempts in flight are capped per /64', got === 5);
  for (let i = 0; i < got; i++) auth.release(v6(home + (1n << 64n) + BigInt(99 + i)));
  check('and are given back from any address in it', auth.reserve(v6(home + (1n << 64n))));
  auth.release(v6(home + (1n << 64n)));
  for (let i = 0; i < 5; i++) auth.noteFail('fd7a:115c:a1e0:ab12::1');
  check('one tailnet device does not lock out another', auth.throttleState('fd7a:115c:a1e0:ab12::1').locked && !auth.throttleState('fd7a:115c:a1e0:ab12::2').locked);
  auth.noteSuccess('fd7a:115c:a1e0:ab12::1');
  check('that lockout leaves loopback alone', !auth.throttleState('::1').locked && !auth.throttleState('127.0.0.1').locked);
  auth.noteSuccess(v6(home + 77n));

  // A password-stage ticket proved the OLD password; after a change it must not finish a sign-in.
  const pw3 = await req('/admin/api/auth/login', { method: 'POST', body: { password: PW } });
  check('a fresh ticket is issued before the change', pw3.data.step === 'totp' && typeof pw3.data.ticket === 'string');

  // password change signs out other sessions
  const c2 = cookieOf(good.setCookie);
  const ch = await req('/admin/api/security/password', { method: 'POST', cookie, csrf, body: { password: PW, next: 'an even longer new passphrase' } });
  check('password change works', ch.status === 200);
  check('a ticket from before the password change is cancelled', ['127.0.0.1', '::ffff:127.0.0.1'].every((ip) => !auth.takeTicket(pw3.data.ticket, ip)));
  check('the 2FA factor survives the password change', auth.totpEnabled());
  check('password change signs out other sessions', (await req('/admin/api/overview', { cookie: c2 })).status === 401);
  check('and keeps the current one', (await req('/admin/api/overview', { cookie })).status === 200);

  // A sign-in file that exists but can't be read must not look like "no password, no 2FA".
  const authFs = require('node:fs'), goodStore = authFs.readFileSync(auth.authFile());
  authFs.writeFileSync(auth.authFile(), '{"password":');
  console.error = () => {};
  const closed = await req('/admin/api/session');
  const reSetup = await req('/admin/api/auth/setup', { method: 'POST', body: { token: 'test-admin-token-xyz', password: PW } });
  console.error = realError;
  check('a damaged sign-in file does not reopen setup', closed.status === 500 && reSetup.status === 500 && !reSetup.setCookie);
  let threw = false; try { auth.totpEnabled(); } catch { threw = true; }
  check('a damaged sign-in file never reads as "2FA off"', threw);
  authFs.writeFileSync(auth.authFile(), goodStore);
  check('the session works again once the file is back', (await req('/admin/api/overview', { cookie })).status === 200);

  // malformed input is a 400, not a server error
  const errs = []; console.error = (...a) => errs.push(a.join(' '));
  const nullBody = await req('/admin/api/auth/login', { method: 'POST', body: null });
  const half = await req('/admin/api/logs?n=1.5', { cookie });
  console.error = realError;
  check('a JSON body that is not an object is a 400', nullBody.status === 400 && errs.length === 0);
  for (let i = 0; i < 510; i++) db.log('filler');
  const counts = []; for (const n of ['-1', '0', '1.5', '7', '9999', 'x']) counts.push((await req('/admin/api/logs?n=' + n, { cookie })).data.logs?.length);
  check('the log page size stays between 1 and 500', half.status === 200 && counts.join() === '1,200,1,7,500,200');

  // idle timeout: background polls don't keep a session alive
  const sess = auth.getSession(decodeURIComponent(cookie.split('=')[1]), { touch: false });
  sess.seen -= auth.IDLE_MS + 1000;
  check('idle sessions expire', (await req('/admin/api/overview', { cookie })).status === 401);

  const live = auth.createSession({ ip: '127.0.0.1' });
  check('CLI reset turns 2FA off', auth.resetTwoFactor() === true && !auth.totpEnabled());
  check('CLI reset ends live web admin sessions', auth.getSession(live.id) === null);
  const live2 = auth.createSession({ ip: '127.0.0.1' });
  check('sessions made after a reset work', !!auth.getSession(live2.id));
  auth.resetPassword();
  check('CLI password reset ends live web admin sessions', auth.getSession(live2.id) === null);

  require('node:fs').writeFileSync(auth.authFile(), 'not json');
  auth.resetPassword();
  check('CLI password reset also recovers a damaged file', auth.isSetUp() === false && !!auth.loadStore().sessionEpoch);

  server.close();
  db.close();
  done();
}

main().catch((e) => { console.error(e); process.exit(1); });
