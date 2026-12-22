'use strict';
// Issue a Keystamp Pro license file by hand. It needs the private signing key from
// scripts/pro-keygen.js. Keep that key private: never on a public
// license server and never in git. The signing itself is src/pro-sign.js.
//
//   node scripts/pro-issue.js --key <path to pro-signing.key> --email buyer@example.com \
//        [--name "Buyer name"] [--updates 365 | --days 365 | --lifetime | --renew old.lic [--full-price]] [--buyer <id>] [--out buyer.lic]
//
//   --updates N  the normal Pro sale: Pro never turns off (expires: null), and add-on versions
//                released in the next N days unlock (updatesUntil). Later versions need a renewal;
//                to renew, issue a new license with the same --buyer and a later --updates.
//   --days N     the older model: Pro turns off N days from now (after a 14-day grace).
//   --lifetime   Pro and every update, for good.
//   --renew FILE a renewal of the license in FILE: same buyer, and the new year runs on from the old
//                end date (not from today), as the terms promise. Refused outside the 30-day window
//                around that date unless --full-price (then a year from today).
//   --buyer ID   the buyer ID stamped into their downloads (letters, digits, _ and -, 4 to 64).
//                Defaults to the new license id (pro_ + 12 hex); pass the old one when renewing.
//
// Prints the license line (KSPRO1....). The buyer pastes it into Settings > Keystamp Pro.
const fs = require('node:fs');
const sign = require('../src/pro-sign');

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : null; };
const keyPath = opt('key');
const email = opt('email');
const fail = (msg) => { console.error(msg); process.exit(1); };
if (!keyPath || !email) fail('usage: node scripts/pro-issue.js --key <pro-signing.key> --email <buyer email> [--name <name>] [--updates 365 | --days 365 | --lifetime] [--buyer <id>] [--out <file>]');
const now = Math.floor(Date.now() / 1000);
const modes = ['updates', 'days', 'lifetime', 'renew'].filter((m) => args.includes('--' + m));
if (modes.length > 1) fail('pick one of --updates, --days, --lifetime and --renew');
const bare = ['updates', 'days', 'renew'].find((m) => args.includes('--' + m) && (!opt(m) || opt(m).startsWith('--')));
if (bare) fail(`--${bare} needs a value`);
let key;
try { key = sign.loadSigningKey(keyPath); } catch (e) { fail(e.message); }
const term = {};
if (opt('renew')) {
  // Only renew a license this key really signed, so a typo'd or edited file can't extend anything.
  const old = sign.verifyLine(fs.readFileSync(opt('renew'), 'utf8'), key);
  if (!old) fail('--renew: that file is not a Pro license signed with this key');
  const renewed = sign.renewal(old, now, { fullPrice: args.includes('--full-price') });
  if (!renewed.ok) fail('--renew: ' + renewed.reason);
  if (opt('buyer') && opt('buyer') !== renewed.buyer) fail('--renew keeps the old buyer ID (' + renewed.buyer + '); drop --buyer');
  term.buyer = renewed.buyer;
  term.updatesUntil = renewed.updatesUntil;
  term.price = renewed.price;
} else if (opt('updates') != null) term.updatesDays = Number(opt('updates'));
else if (args.includes('--lifetime')) term.lifetime = true;
else term.days = Number(opt('days') || 365);
let out;
try {
  out = sign.issue(key, { email, name: opt('name') || '', buyer: term.buyer || opt('buyer') || undefined, now, updatesUntil: term.updatesUntil, updatesDays: term.updatesDays, days: term.days, lifetime: term.lifetime });
} catch (e) { fail(e instanceof sign.SignError ? e.message : 'could not issue the license'); }
const file = opt('out');
if (file) { fs.writeFileSync(file, out.line + '\n', { flag: 'wx' }); console.error('wrote ' + file); }
const day = (t) => new Date(t * 1000).toISOString().slice(0, 10);
const p = out.payload;
const desc = term.price ? `${term.price === 'full' ? 'full-price' : 'renewal'}, updates until ${day(p.updatesUntil)}` : p.updatesUntil != null ? 'updates until ' + day(p.updatesUntil) : p.expires == null ? 'lifetime' : 'expires ' + day(p.expires);
console.error(`Pro license ${p.id} (buyer ${p.buyer}) for ${p.email}, ${desc}`);
console.log(out.line);
