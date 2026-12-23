'use strict';
// Model check of the Pro renewal rule (src/pro-sign.js) and the --renew path of
// scripts/pro-issue.js. Every payment time from 60 days before to 60 days after the end of a
// year of updates, every hour, is checked against the terms; then planted bugs must each fail.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');

const FILE = path.join(__dirname, '..', 'src', 'pro-sign.js');
const DAY = 86_400, YEAR = 365 * DAY, WINDOW = 30 * DAY;
const END = Date.parse('2027-12-15T09:30:00Z') / 1000;
const OLD = { v: 1, id: 'pro_0123456789ab', buyer: 'buyer_A', expires: null, features: ['pro'], updatesUntil: END };

function rules({ renewal }) {
  const broken = new Map();
  const check = (rule, ok, ex) => { if (!ok && !broken.has(rule)) broken.set(rule, ex); };
  for (let now = END - 60 * DAY; now <= END + 60 * DAY; now += 3600) {
    for (const fullPrice of [false, true]) {
      const r = renewal(OLD, now, { fullPrice });
      const inWindow = now >= END - WINDOW && now <= END + WINDOW;
      const ex = { paidDaysFromEnd: (now - END) / DAY, fullPrice, got: r };
      if (inWindow) check('inside the 30-day window it is a $49 renewal, a year on from the OLD end date', r.ok && r.price === 'renewal' && r.updatesUntil === END + YEAR, ex);
      else if (now < END - WINDOW) check('before the window opens it is refused', !r.ok, ex);
      else check('after the window it is refused unless full price, which buys a year from today', fullPrice ? r.ok && r.price === 'full' && r.updatesUntil === now + YEAR : !r.ok, ex);
      if (r.ok) {
        check('a renewal never shortens the year the buyer has', r.updatesUntil > END, ex);
        check('a renewal keeps the buyer ID', r.buyer === 'buyer_A', ex);
      }
    }
  }
  for (const odd of [{ ...OLD, updatesUntil: null }, { ...OLD, updatesUntil: undefined }, { ...OLD, updatesUntil: String(END) }, null]) {
    check('a license with no year of updates is never renewed', !renewal(odd, END).ok, { old: odd });
  }
  check('an old license with no buyer field keeps its id as the buyer', renewal({ ...OLD, buyer: undefined }, END).buyer === OLD.id, {});
  return broken;
}

function mutant(from, to) {
  const src = fs.readFileSync(FILE, 'utf8');
  assert.equal(src.split(from).length - 1, 1, 'stale mutant: ' + from);
  const m = new Module(FILE, module);
  m._compile(src.replace(from, to), FILE);
  return m.exports;
}
const MUTANTS = [
  ['a year from the payment date', 'updatesUntil: end + YEAR }', 'updatesUntil: now + YEAR }'],
  ['a 31-day window', 'now <= end + WINDOW', 'now <= end + WINDOW + DAY'],
  ['the window closes at the end date', 'now <= end + WINDOW', 'now <= end'],
  ['late payers get the $49 price', "if (!fullPrice) return", 'if (false) return'],
  ['full price restarts from the old end', "price: 'full', buyer, updatesUntil: now + YEAR", "price: 'full', buyer, updatesUntil: end + YEAR"],
  ['a new buyer ID', "const buyer = old.buyer != null ? String(old.buyer) : String(old.id || '');", "const buyer = String(old.id || '');"],
  ['a string end date is read as a number', "typeof old.updatesUntil === 'number' && Number.isFinite(old.updatesUntil) ? old.updatesUntil", 'Number.isFinite(Number(old.updatesUntil)) ? Number(old.updatesUntil)'],
];

let failed = 0;
const real = rules(require(FILE));
for (const [rule, ex] of real) { failed++; console.log(`FAIL ${rule}\n  ${JSON.stringify(ex)}`); }
for (const [name, from, to] of MUTANTS) {
  if (rules(mutant(from, to)).size === 0) { failed++; console.log('FAIL planted bug not caught: ' + name); }
}

// The script end to end: renew a license signed by a throwaway key.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pro-renew-'));
try {
  const kp = crypto.generateKeyPairSync('ed25519');
  fs.writeFileSync(path.join(dir, 'k'), kp.privateKey.export({ format: 'pem', type: 'pkcs8' }));
  const body = 'KSPRO1.' + Buffer.from(JSON.stringify({ ...OLD, updatesUntil: Math.floor(Date.now() / 1000) + 10 * DAY })).toString('base64url');
  fs.writeFileSync(path.join(dir, 'old.lic'), body + '.' + crypto.sign(null, Buffer.from(body), kp.privateKey).toString('base64url'));
  const run = (...a) => execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'pro-issue.js'), '--key', path.join(dir, 'k'), '--email', 'a@example.com', ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const out = JSON.parse(Buffer.from(run('--renew', path.join(dir, 'old.lic')).trim().split('.')[1], 'base64url'));
  const oldEnd = JSON.parse(Buffer.from(body.split('.')[1], 'base64url')).updatesUntil;
  if (out.updatesUntil !== oldEnd + YEAR || out.buyer !== 'buyer_A' || out.expires !== null) { failed++; console.log('FAIL pro-issue --renew: ' + JSON.stringify(out)); }
  const other = crypto.generateKeyPairSync('ed25519');
  fs.writeFileSync(path.join(dir, 'k2'), other.privateKey.export({ format: 'pem', type: 'pkcs8' }));
  for (const flag of ['--updates', '--days', '--renew']) {
    let made = true;
    try { run(flag); } catch { made = false; }
    if (made) { failed++; console.log(`FAIL pro-issue made a license from ${flag} with no value`); }
  }
  let refused = false;
  try { execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'pro-issue.js'), '--key', path.join(dir, 'k2'), '--email', 'a@example.com', '--renew', path.join(dir, 'old.lic')], { stdio: 'ignore' }); } catch { refused = true; }
  if (!refused) { failed++; console.log('FAIL pro-issue --renew accepted a license signed by another key'); }
} finally { fs.rmSync(dir, { recursive: true, force: true }); }

console.log(failed ? `${failed} failed` : `pro renewal model: all rules hold, ${MUTANTS.length} planted bugs caught`);
process.exit(failed ? 1 : 0);
