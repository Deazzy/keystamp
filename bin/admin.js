#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const crypto = require('node:crypto');
const db = require('../src/db');
const kc = require('../src/crypto');
const cfg = require('../src/config');
const offline = require('../src/offline');
const ops = require('../src/admin-ops');
const releases = require('../src/releases');
const webhooks = require('../src/webhooks');
const team = require('../src/team');
const importer = require('../src/import-keys');
const ls = require('../src/ls-store');

webhooks.queueOnly();

// What each command takes: [plain arguments after the command, flags]. Anything else is refused:
// an ignored typo could mint a lifetime key or change the wrong product.
const LIMITS = 'max-ips ip-timeout machine-timeout first-use meta';
const ACCEPTS = {
  'product create': [1, 'name prefix'], 'product list': [0], 'product default': [1], 'product lock': [1], 'product unlock': [1], 'product pubkey': [1, 'product'],
  'policy create': [1, `product kind days seats concurrent features offline-days ${LIMITS}`], 'policy list': [0, 'product'], 'policy delete': [1, 'product'],
  'block add': [2, 'note'], 'block remove': [2], 'block list': [0],
  'webhook add': [1, 'events'], 'webhook list': [0], 'webhook remove': [1], 'webhook test': [1],
  'user add': [1, 'role'], 'user list': [0], 'user remove': [1], 'user disable': [1], 'user enable': [1], 'user password': [1],
  'apikey create': [1, 'read'], 'apikey list': [0], 'apikey revoke': [1],
  'release add': [1, 'product file branch notes feature publish'], 'release list': [0, 'product'],
  'release publish': [1, 'product branch'], 'release unpublish': [1, 'product branch'], 'release delete': [1, 'product branch'], release: [2],
  mint: [0, `product policy plan days key seats concurrent features offline-days note email no-hwid-lock ${LIMITS}`],
  import: [1, 'product lemon-squeezy from-product policy seats lifetime update dry-run'],
  'ls-api': [2, 'hide-buyer show-buyer'],
  list: [0, 'product plan'], logs: [0, 'n product'], offline: [2, 'days out'], features: [2], seats: [2],
  ban: [1], unban: [1], 'reset-hwid': [1], machines: [1], delete: [1],
  genkeys: [0, 'id name force'], seal: [0, 'product text in'], measure: [1, 'product file custom-client off'], 'rotate-secret': [0, 'product'],
};
const SWITCHES = new Set(['first-use', 'no-hwid-lock', 'publish', 'read', 'force', 'custom-client', 'off', 'lemon-squeezy', 'lifetime', 'update', 'dry-run', 'hide-buyer', 'show-buyer']); // flags without a value
const MAY_BE_EMPTY = new Set(['features', 'note', 'notes', 'email', 'meta', 'name']); // elsewhere an empty value is an unset shell variable

// --flag value / --flag=value / --switch / plain arguments. Messages never repeat a value: it may be a secret.
function parse(cmd, argv) {
  const out = { _: [] }, flags = [];
  for (let i = 0; i < argv.length; i++) {
    const [, name, eq] = /^--([^=]*)(?:=(.*))?$/s.exec(argv[i]) || [];
    if (name === undefined) { out._.push(argv[i]); continue; }
    let value = eq;
    if (!SWITCHES.has(name) && eq === undefined && argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) value = argv[++i];
    flags.push([name, value]);
  }
  const sub = `${cmd} ${out._[0]}`, hasSub = Object.hasOwn(ACCEPTS, sub);
  if (!hasSub && !Object.hasOwn(ACCEPTS, cmd)) return out; // missing or unknown subcommand: the command prints its usage
  const [max, names = ''] = ACCEPTS[hasSub ? sub : cmd], title = hasSub ? sub : cmd;
  for (const [name, value] of flags) {
    if (!names.split(' ').includes(name) || !name) throw new Error(`${title} has no flag --${safe(name)}   (see help)`);
    if (SWITCHES.has(name)) {
      if (value !== undefined) throw new Error(`--${name} takes no value`);
    } else if (value === undefined || (!value.trim() && !MAY_BE_EMPTY.has(name))) throw new Error(`--${name} needs a value   (write --${name}=<value> if it starts with --)`);
    out[name] = value ?? true;
  }
  if (out._.length - (hasSub ? 1 : 0) > max) throw new Error(`too many arguments for ${title}   (put quotes around a value with spaces; see help)`);
  return out;
}
const str = (v) => (v == null ? null : String(v));
const daysOf = (a) => (a.days == null ? null : Number(a.days));
// A limit, or `none` when the flag is absent. 0 means unlimited, so a missing or mistyped number is
// refused instead of being read as 0.
function whole(v, what, none = null) {
  if (v == null) return none;
  if (!/^\d+$/.test(String(v))) throw new Error(`${what} needs a whole number, 0 or more`);
  return Number(v);
}
const num = (a, flag, none) => whole(a[flag], '--' + flag, none);
// The abuse limits, first-use expiry and metadata flags shared by `policy create` and `mint`.
const limitFlags = (a) => ({ maxIps: num(a, 'max-ips'), ipTimeoutDays: num(a, 'ip-timeout'), machineTimeoutDays: num(a, 'machine-timeout'),
                             expiryStart: a['first-use'] ? 'first_use' : null, metadata: str(a.meta) });

function fmtExpiry(e) {
  if (e == null) return 'lifetime';
  const left = e - db.now();
  if (left <= 0) return 'EXPIRED';
  const d = Math.floor(left / 86_400), h = Math.floor((left % 86_400) / 3600);
  return `${new Date(e * 1000).toISOString().slice(0, 10)} (${d}d ${h}h left)`;
}
// Values clients can choose (hardware IDs, keys sent with failed requests) may hold newlines or
// terminal escape codes. Show those as \n, \u001b ... so each record stays on one line.
const ESCAPES = { '\\': String.raw`\\`, '\n': String.raw`\n`, '\r': String.raw`\r`, '\t': String.raw`\t` };
// eslint-disable-next-line no-control-regex
const safe = (v) => String(v ?? '').replaceAll(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\\]/g,
  (c) => ESCAPES[c] || String.raw`\u` + c.charCodeAt(0).toString(16).padStart(4, '0'));

// Write a file only its owner can read, even if a file with wider permissions is already there.
function writePrivate(file, data) {
  const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | (fs.constants.O_NOFOLLOW || 0), 0o600);
  try {
    if (process.platform !== 'win32') fs.fchmodSync(fd, 0o600);
    fs.writeFileSync(fd, data);
  } finally { fs.closeSync(fd); }
}

const fmtSeats = (n) => (n === 0 ? 'unlimited machines' : n === 1 ? '1 machine' : `${n} machines`);

// --product <id>, or the default product.
function pickProduct(a) {
  const id = str(a.product);
  const p = id ? db.getProduct(id) : db.defaultProduct();
  if (!p) throw new Error(id ? `no such product: ${id}` : 'no product yet - run:  npm run admin -- product create <id> --name "My App"');
  return p;
}

const product = {
  create(a) {
    const id = a._[0];
    if (!id) throw new Error('usage: product create <id> [--name "My App"] [--prefix MYAPP]');
    const p = db.createProduct({ id, name: str(a.name), keyPrefix: str(a.prefix) });
    console.log(`Created product "${p.id}" (${p.name})`);
    console.log(`  keys:        ${kc.keysDirFor(p)}   <- SECRET, back up, never ship`);
    console.log(`  key format:  ${p.key_prefix}-XXXXX-XXXXX-XXXXX-XXXXX`);
    console.log(`  public key:  ${kc.loadPublicRaw(p).toString('base64')}   <- put this in your app`);
    console.log(`  C header:    ${kc.emitPublicHeader(p)}`);
    console.log(`  API:         POST /v1/products/${p.id}/init | /license | /heartbeat`);
  },
  list() {
    const def = db.defaultProduct();
    const rows = db.listProducts();
    if (!rows.length) return console.log('(no products)');
    for (const p of rows) {
      const n = db.listKeys({ product: p.id }).length;
      console.log(`${p.id.padEnd(16)} ${p.name.padEnd(20)} prefix=${p.key_prefix}  epoch=${db.productEpoch(p)}  keys=${n}` +
        `${p.locked ? '  LOCKED' : ''}${def && def.id === p.id ? '  (default)' : ''}`);
    }
  },
  default(a) {
    const id = a._[0];
    if (!id) throw new Error('usage: product default <id>');
    db.setDefaultProduct(id);
    console.log(`Default product is now "${id}" (the old /api/* routes and commands without --product use it)`);
  },
  lock(a) { const id = a._[0]; console.log(db.setProductLocked(id, true) ? `Locked ${id}: every login and heartbeat is refused` : 'no such product'); },
  unlock(a) { const id = a._[0]; console.log(db.setProductLocked(id, false) ? `Unlocked ${id}` : 'no such product'); },
  pubkey(a) {
    const p = pickProduct(a._[0] ? { product: a._[0] } : a);
    console.log(kc.loadPublicRaw(p).toString('base64'));
    console.log('C header:', kc.emitPublicHeader(p));
  },
};

const policy = {
  create(a) {
    const name = a._[0];
    const p = pickProduct(a);
    if (!name) throw new Error('usage: policy create <name> [--product id] --kind perpetual|subscription|trial [--days N] [--seats N] [--concurrent N] [--features a,b] [--offline-days N]');
    const pol = db.createPolicy(p.id, {
      name, kind: str(a.kind) || 'perpetual', days: daysOf(a),
      maxMachines: num(a, 'seats', 1), maxConcurrent: num(a, 'concurrent', 0),
      features: str(a.features) || [], offlineDays: num(a, 'offline-days', 0),
      ...limitFlags(a),
    });
    console.log(`Policy "${pol.name}" on ${p.id}: ${describePolicy(pol)}`);
  },
  list(a) {
    const rows = db.listPolicies(str(a.product) || undefined);
    if (!rows.length) return console.log('(no policies)');
    for (const pol of rows) console.log(`${pol.product.padEnd(12)} ${pol.name.padEnd(16)} ${describePolicy(pol)}`);
  },
  delete(a) {
    const p = pickProduct(a);
    console.log(db.deletePolicy(p.id, a._[0]) ? `Deleted policy ${a._[0]} (existing keys are unchanged)` : 'no such policy');
  },
};

function describePolicy(pol) {
  return [pol.kind, pol.days ? `${pol.days} days` : 'no expiry', fmtSeats(pol.max_machines),
          pol.max_concurrent ? `${pol.max_concurrent} running at once` : '',
          pol.offline_days ? `offline ${pol.offline_days}d` : '',
          pol.max_ips ? `${pol.max_ips} IPs` + (pol.ip_timeout_days ? ` (freed after ${pol.ip_timeout_days}d)` : '') : '',
          pol.machine_timeout_days ? `machines freed after ${pol.machine_timeout_days}d idle` : '',
          pol.expiry_start === 'first_use' ? 'clock starts at first use' : '',
          Object.keys(pol.metadata).length ? `meta: ${JSON.stringify(pol.metadata)}` : '',
          pol.features.length ? `features: ${pol.features.join(', ')}` : ''].filter(Boolean).join(' · ');
}

// release add <version> --file <path> | list | publish|unpublish|delete <version>
async function releaseVersions(a) {
  const [sub, version] = a._;
  const p = pickProduct(a), branch = str(a.branch) || 'stable';
  const audit = (action, v) => db.log('admin_release_' + action, { product: p.id, detail: `via=cli ${branch}/${v}` }); // the panel logs its own
  if (sub === 'add') {
    const file = str(a.file);
    if (!version || !file) throw new Error('usage: release add <version> --file <path> [--branch b] [--notes ".."] [--feature f] [--publish]');
    const size = fs.statSync(file).size;
    let r = await releases.add({ product: p.id, version, branch, notes: str(a.notes), feature: str(a.feature), name: file }, fs.createReadStream(file), size);
    audit('add', r.version);
    if (a.publish) { r = releases.setPublished(p.id, branch, version, true); audit('publish', r.version); }
    console.log(`${r.status === 'published' ? 'Published' : 'Added (draft)'} ${p.id} ${r.branch}/${r.version}  ${r.file_size} bytes  sha256 ${r.file_sha256}`);
  } else if (sub === 'list') {
    for (const r of releases.list(p.id)) console.log(`${r.branch}/${r.version}  ${r.status}  ${r.file_size} bytes  ${r.downloads} downloads${r.feature ? '  needs ' + safe(r.feature) : ''}`);
  } else if (['publish', 'unpublish'].includes(sub) && version) {
    releases.setPublished(p.id, branch, version, sub === 'publish');
    audit(sub, version);
    console.log(`${sub === 'publish' ? 'Published' : 'Unpublished'} ${p.id} ${branch}/${version}`);
  } else if (sub === 'delete' && version) {
    releases.remove(p.id, branch, version);
    audit('delete', version);
    console.log(`Deleted ${p.id} ${branch}/${version}`);
  } else throw new Error('usage: release add|list|publish|unpublish|delete ...  (see help)');
}

const commands = {
  policy(a) {
    const sub = a._.shift();
    if (!sub || !Object.hasOwn(policy, sub)) throw new Error('usage: policy create|list|delete ...');
    policy[sub](a);
  },

  // Machines and addresses refused on every key.
  block(a) {
    const [sub, kind, value] = a._;
    if (sub === 'list') {
      const rows = db.listBlocks();
      if (!rows.length) return console.log('(blocklist is empty)');
      for (const r of rows) console.log(`${r.kind.padEnd(5)} ${safe(r.value).padEnd(40)} ${String(r.hits).padStart(6)} hits  ${safe(r.note)}`);
      return;
    }
    if (!['add', 'remove'].includes(sub) || !kind || !value) throw new Error('usage: block add|remove hwid|ip <value> [--note "..."]   block list');
    if (sub === 'add') { db.blockAdd(kind, value, str(a.note)); db.log('admin_block', { hwid: kind === 'hwid' ? value : null, ip: kind === 'ip' ? value : null, detail: 'via=cli' }); }
    else if (!db.blockRemove(kind, value)) throw new Error('not on the blocklist');
    else db.log('admin_unblock', { detail: `via=cli ${kind}` });
    console.log(`${sub === 'add' ? 'Blocked' : 'Unblocked'} ${kind} ${value}`);
  },

  // Outgoing webhooks. The secret is printed once, when you add one.
  async webhook(a) {
    const [sub, arg] = a._;
    if (sub === 'list') {
      const rows = webhooks.list();
      if (!rows.length) return console.log('(no webhooks)');
      for (const w of rows) console.log(`${w.id}  ${w.enabled ? 'on ' : 'off'}  ${w.url}  [${w.events === '*' ? 'all events' : w.events.join(',')}]`);
      return;
    }
    if (sub === 'add' && arg) {
      const w = webhooks.add(arg, str(a.events), 'cli');
      return console.log(`Added ${w.id}\nSigning secret (shown once, keep it): ${w.secret}`);
    }
    if (sub === 'remove' && arg) { webhooks.remove(arg, 'cli'); return console.log('Removed ' + arg); }
    if (sub === 'test' && arg) {
      const id = webhooks.test(arg);
      await webhooks.deliverOne(id);
      const d = webhooks.deliveries(arg).find((x) => x.id === id);
      return console.log(`${d.status} ${safe(d.last_code ?? d.last_error)}`);
    }
    throw new Error(`usage: webhook add <https-url> [--events ${webhooks.EVENTS.slice(0, 2).join(',')}]   webhook list|remove <id>|test <id>`);
  },

  // Extra panel logins (the built-in owner is not listed). Passwords are generated and shown once.
  async user(a) {
    const [sub, name] = a._;
    if (sub === 'list') {
      const rows = team.listUsers();
      if (!rows.length) return console.log('(no extra users)');
      for (const u of rows) console.log(`${safe(u.name).padEnd(20)} ${u.role.padEnd(8)} ${u.disabled ? 'disabled' : 'active'}`);
      return;
    }
    if (!name || !['add', 'remove', 'disable', 'enable', 'password'].includes(sub)) throw new Error('usage: user add <name> [--role support]   user list|remove|disable|enable|password <name>');
    if (sub === 'add') { const u = await team.addUser(name, str(a.role) || 'support', null); return console.log(`Added ${u.name} (${u.role}). Password (shown once): ${u.password}`); }
    if (sub === 'password') return console.log(`New password for ${name} (shown once): ${await team.resetPassword(name, null)}`);
    if (sub === 'remove') team.removeUser(name); else team.setDisabled(name, sub === 'disable');
    console.log(`${sub === 'remove' ? 'Removed' : sub === 'disable' ? 'Disabled' : 'Enabled'} ${name}`);
  },

  // Named keys for the HTTP admin API. The token is shown once; only a hash is kept.
  apikey(a) {
    const [sub, arg] = a._;
    if (sub === 'list') {
      const rows = team.listApiKeys();
      if (!rows.length) return console.log('(no API keys)');
      for (const k of rows) console.log(`${k.id}  ${safe(k.name).padEnd(20)} ${k.scope.padEnd(5)} ${k.revoked ? 'revoked' : 'active '}  last used ${k.last_used ? new Date(k.last_used * 1000).toISOString() : 'never'}`);
      return;
    }
    if (sub === 'create' && arg) { const k = team.createApiKey(arg, a.read ? 'read' : 'full'); return console.log(`Created ${k.name} (${k.scope}), id ${k.id}\nToken (shown once, keep it): ${k.token}`); }
    if (sub === 'revoke' && arg) { team.revokeApiKey(arg); return console.log('Revoked ' + arg); }
    throw new Error('usage: apikey create <name> [--read]   apikey list   apikey revoke <id>');
  },

  product(a) {
    const sub = a._.shift();
    if (!sub || !Object.hasOwn(product, sub)) throw new Error('usage: product create|list|default|lock|unlock|pubkey ...');
    product[sub](a);
  },

  // Original single-app command, kept for existing setups: (re)generates the default product's keys.
  genkeys(a) {
    let p = db.defaultProduct();
    if (!p) {
      p = db.createProduct({ id: str(a.id) || 'app', name: str(a.name) });
      console.log(`Created product "${p.id}" with fresh keys in ${kc.keysDirFor(p)}`);
    } else {
      kc.genKeys(p, !!a.force);
      console.log(`Regenerated keys for product "${p.id}" in ${kc.keysDirFor(p)}`);
    }
    console.log('Wrote client header:', kc.emitPublicHeader(p));
  },

  seal(a) {
    const p = pickProduct(a);
    let plaintext;
    if (str(a.text) != null) plaintext = Buffer.from(String(a.text), 'utf8');
    else if (str(a.in)) plaintext = fs.readFileSync(a.in);
    else throw new Error('seal needs --text "<string>" or --in <file>');
    if (plaintext.length === 0) throw new Error('nothing to seal');
    if (plaintext.length > 4096) throw new Error('v1 seal blob capped at 4096 bytes');
    const out = kc.emitSealedHeader(p, plaintext);
    console.log(`Sealed ${plaintext.length} bytes under ${p.id}'s secret K -> ${out}`);
  },

  mint(a) {
    const p = pickProduct(a);
    const pol = str(a.policy);
    const row = ops.mint({
      product: p.id,
      policy: pol,
      plan: str(a.plan),
      days: daysOf(a),
      key: str(a.key),
      maxMachines: num(a, 'seats', pol ? null : (a['no-hwid-lock'] ? 0 : 1)),
      maxConcurrent: num(a, 'concurrent'),
      features: str(a.features),
      offlineDays: num(a, 'offline-days'),
      note: str(a.note),
      email: str(a.email),
      ...limitFlags(a),
    }, { via: 'cli' });
    const feats = db.parseFeatures(row.features);
    console.log('Minted key:');
    console.log('  ' + row.key);
    console.log('  product ', p.id);
    console.log('  plan    ', row.plan + (row.policy ? ` (policy ${row.policy})` : ''));
    console.log('  kind    ', db.keyKind(row));
    console.log('  expires ', row.pending_days != null ? `${row.pending_days} days from first use` : fmtExpiry(row.expires));
    console.log('  seats   ', fmtSeats(db.seatLimit(row)) + (row.max_concurrent ? `, ${row.max_concurrent} running at once` : ''));
    if (feats.length) console.log('  features', feats.join(', '));
  },

  // Keys from another service, kept exactly as customers have them (src/import-keys.js, docs/IMPORT.md).
  async import(a) {
    const p = pickProduct(a), file = a._[0], lemon = !!a['lemon-squeezy'];
    if (lemon === !!file) throw new Error('usage: import <file.json|file.csv> [--product id]   or   import --lemon-squeezy [--product id]');
    let records;
    if (lemon) {
      const apiKey = (process.env.LEMONSQUEEZY_API_KEY || '').trim(); // never a flag: those are kept in the shell's history
      if (!apiKey) throw new Error('put your Lemon Squeezy API key in LEMONSQUEEZY_API_KEY first (see docs/IMPORT.md)');
      records = await importer.fetchLemonSqueezy(apiKey, { onPage: (n, of, what) => console.error(`Reading ${what}: page ${n} of ${of} ...`) });
    } else records = importer.readFile(fs.readFileSync(file, 'utf8'));
    const r = importer.importKeys(p, records, { policy: str(a.policy), seats: num(a, 'seats'), lifetime: !!a.lifetime, fromProduct: str(a['from-product']),
                                                update: !!a.update, dryRun: !!a['dry-run'], via: 'cli' });
    const line = (n, what) => { if (n) console.log(`  ${String(n).padStart(6)}  ${what}`); };
    const ends = (tails) => `${tails.slice(0, 20).map((k) => '...' + k).join(' ')}${tails.length > 20 ? ' ...' : ''}`;
    console.log(`${r.found} keys for "${p.id}"`);
    line(r.added, 'new');
    line(r.unchanged, 'already here, nothing to change');
    line(r.changed, a.update ? 'already here, updated' : 'already here but different now, left alone (add --update to copy the changes)');
    line(r.lower.length, `with fewer computers or an earlier end date there. Left as they are here: ${ends(r.lower)}`);
    line(r.unbanned.length, `disabled there, but you unbanned them here. Left as they are here: ${ends(r.unbanned)}`);
    line(r.undated.length, `without an end date there. Yours is kept: ${ends(r.undated)}. If these keys never expire, add --lifetime`);
    line(r.activationsAdded, 'activated computers, carried over. Each one holds a seat. Your old app can go on using them through this server (see: ls-api)');
    line(r.activationsRemoved, 'activated computers removed: no longer active there, and never seen by this server');
    line(r.activationsEnded, 'activated computers left out: still active there, but they were freed here');
    line(r.skipped, 'left out: for another product, or without a product number');
    if (r.banned + r.expired + r.dated + r.endless + r.unlimited + r.active) console.log('Of all of them:');
    line(r.banned, 'disabled, so banned here');
    line(r.expired, 'expired');
    line(r.dated, 'with an end date ahead. A renewal somewhere else does not move it: see docs/IMPORT.md');
    line(r.endless, 'without an end date, so they never expire. Were they sold as subscriptions? See docs/IMPORT.md first');
    line(r.unlimited, 'without a limit on computers');
    line(r.active, 'in use now, but the list does not say on which computers. They activate again by themselves once your updated app sends the key');
    console.log(a['dry-run'] ? 'Only a check: nothing was changed. Run it again without --dry-run to import.' : 'Done.');
  },

  // Lemon Squeezy-style addresses for apps that still speak its license API (src/ls-api.js).
  'ls-api'(a) {
    const [id, state] = a._, hide = a['hide-buyer'], show = a['show-buyer'];
    const print = (p, s) => console.log(`${p.id.padEnd(16)} ${s.on ? 'on ' : 'off'}  /ls/${p.id}  buyer's name and email ${s.hideBuyer ? 'hidden' : 'shown'}  last used ${s.lastUsed ? new Date(s.lastUsed * 1000).toISOString() : 'never'}`);
    if (id === undefined && !hide && !show) {
      const rows = db.listProducts();
      if (!rows.length) return console.log('(no products)');
      for (const p of rows) print(p, ls.settings(p));
    } else {
      if (!['on', 'off'].includes(state) || (hide && show)) throw new Error('usage: ls-api   or   ls-api <product> on|off [--hide-buyer | --show-buyer]');
      const p = pickProduct({ product: id }), s = ls.setProduct(p.id, { on: state === 'on', hideBuyer: hide ? true : show ? false : null });
      db.log('admin_ls_api', { product: p.id, detail: `via=cli ${state}, buyer ${s.hideBuyer ? 'hidden' : 'shown'}` });
      print(p, s);
      if (!s.on) return;
      console.log(`In your old app, replace https://api.lemonsqueezy.com with https://<your license server>/ls/${p.id}`);
    }
    console.log('These replies are not signed, just like at Lemon Squeezy, so someone can fake them. Move your app to a Keystamp SDK when you can.');
  },

  features(a) {
    const [k, list] = a._;
    if (!k || list == null) throw new Error('usage: features <key> a,b,c   (empty string clears)');
    ops.perform('features', k, { features: list }, { via: 'cli' });
    console.log(`${k} features: ${db.parseFeatures(list).join(', ') || '(none)'}`);
  },

  // Write a signed offline license file for a machine that can't reach the server.
  offline(a) {
    const [k, hwid] = a._;
    if (!k || !hwid) throw new Error('usage: offline <key> <hwid> [--days 30] [--out file.lic]');
    const row = db.getKey(k);
    if (!row) throw new Error('no such key');
    if (row.banned) throw new Error('this key is banned - unban it before making an offline file');
    const p = db.getProduct(row.product);
    const days = str(a.days) != null ? Number(a.days) : (row.offline_days || 30);
    const { file, validUntil } = offline.issue(p, row, hwid, days);
    const out = str(a.out) || `${p.id}-${hwid.replaceAll(/[^A-Za-z0-9_-]/g, '_')}.lic`;
    writePrivate(out, file);
    db.log('offline_issue', { key: k, hwid, detail: 'cli', product: p.id });
    console.log(`Wrote ${out} (valid until ${new Date(validUntil * 1000).toISOString().slice(0, 10)}). Give it to the customer.`);
  },

  ban(a) { const k = a._[0]; if (!k) throw new Error('usage: ban <key>'); ops.perform('ban', k, {}, { via: 'cli' }); console.log(`Banned ${k}`); },
  unban(a) { const k = a._[0]; if (!k) throw new Error('usage: unban <key>'); ops.perform('unban', k, {}, { via: 'cli' }); console.log(`Unbanned ${k}`); },
  'reset-hwid'(a) {
    const k = a._[0];
    if (!k) throw new Error('usage: reset-hwid <key>');
    ops.perform('reset-hwid', k, {}, { via: 'cli' });
    console.log(`Freed every machine on ${k}`);
  },
  release(a) {
    if (['add', 'list', 'publish', 'unpublish', 'delete'].includes(a._[0])) return releaseVersions(a); // release management
    const [k, hwid] = a._;
    if (!k || !hwid) throw new Error('usage: release <key> <hwid>');
    if (!db.machinesOf(k).some((m) => m.hwid === hwid)) return console.log('that machine is not on that key');
    ops.perform('release', k, { hwid }, { via: 'cli' });
    console.log(`Freed machine ${hwid} on ${k}`);
  },
  seats(a) {
    const [k, n] = a._;
    if (!k || n == null) throw new Error('usage: seats <key> <N>   (0 = unlimited)');
    ops.perform('seats', k, { seats: whole(n, 'seats') }, { via: 'cli' });
    console.log(`${k} may now run on ${fmtSeats(Number(n))}`);
  },
  machines(a) {
    const k = a._[0];
    if (!k) throw new Error('usage: machines <key>');
    const row = db.getKey(k);
    if (!row) return console.log('no such key');
    const m = db.machinesOf(k);
    console.log(`${k}: ${m.length} of ${db.seatLimit(row) || 'unlimited'} seats used`);
    for (const x of m) console.log(`  ${safe(x.hwid)}   first ${new Date(x.first_seen * 1000).toISOString().slice(0, 10)}`);
  },
  delete(a) { const k = a._[0]; if (!k) throw new Error('usage: delete <key>'); ops.perform('delete', k, {}, { via: 'cli' }); console.log(`Deleted ${k}`); },

  list(a) {
    const rows = db.listKeys({ plan: str(a.plan) || undefined, product: str(a.product) || undefined });
    if (!rows.length) return console.log('(no keys)');
    for (const r of rows) {
      const used = db.machinesOf(r.key).length, lim = db.seatLimit(r);
      const flags = [r.banned ? 'BANNED' : '', `${used}/${lim || '∞'} machines`].filter(Boolean).join(', ');
      console.log(`${r.key}  ${r.product}  [${r.plan}/${db.keyKind(r)}]  ${fmtExpiry(r.expires)}  uses=${r.uses}  ${flags}`);
    }
  },

  logs(a) {
    const n = str(a.n) ? Number(a.n) : 50;
    for (const l of db.recentLogs(n, str(a.product)).reverse()) {
      const when = new Date(l.ts * 1000).toISOString().slice(0, 19).replace('T', ' ');
      console.log(`${when}  ${safe(l.product || '-').padEnd(10)} ${safe(l.event).padEnd(15)}  ${safe(l.key || '-')}  ${safe(l.detail || '')}`);
    }
  },

  // Optional, Windows-only: record the shipped client's .text hash so the server can enforce the
  // heartbeat integrity proof. Hashes the FILE bytes of the PE .text section.
  measure(a) {
    const p = pickProduct(a);
    const file = a._[0] || str(a.file);
    if (a.off && !file && !a['custom-client']) {
      kc.saveTextHash(p, ''); // the server reads this file at every heartbeat; empty means no proof is asked for
      console.log(`Integrity proof turned off for "${p.id}". It takes effect at the next heartbeat, no restart needed.`);
      if (!p.keys_dir) console.log('Note: if KEYSTAMP_TEXT_HASH/UNITY_TEXT_HASH is set where the server runs, it still wins - unset it and restart the server.');
      return;
    }
    if (!file || a.off) throw new Error('usage: measure <path-to-client.exe-or-.dll> --custom-client [--product id]   measure --off [--product id]');
    if (!a['custom-client']) {
      throw new Error(`nothing was changed. After measuring, the server refuses every heartbeat without a correct integrity proof (tampered).
None of the Keystamp SDKs can send one, so an app built with them would lose all its customers at their next heartbeat.
  Your own client code sends the proof (docs/PROTOCOL.md)?  Add --custom-client.
  Already measured by mistake?  Turn it off:  npm run admin -- measure --off --product ${p.id}`);
    }
    const buf = fs.readFileSync(file);
    const e_lfanew = buf.readUInt32LE(0x3c);
    const numSections = buf.readUInt16LE(e_lfanew + 6);
    const optSize = buf.readUInt16LE(e_lfanew + 20);
    let sec = e_lfanew + 24 + optSize;
    let hash = null;
    for (let i = 0; i < numSections; i++) {
      const name = buf.slice(sec, sec + 8).toString('latin1').replace(/\0+$/, '');
      const rawSize = buf.readUInt32LE(sec + 16);
      const rawPtr = buf.readUInt32LE(sec + 20);
      if (name === '.text') { hash = crypto.createHash('sha256').update(buf.slice(rawPtr, rawPtr + rawSize)).digest('hex'); break; }
      sec += 40;
    }
    if (!hash) throw new Error('no .text section found in ' + file);
    const out = kc.saveTextHash(p, hash);
    console.log('measured .text SHA-256:', hash);
    console.log('wrote', out, `- the server now enforces the heartbeat integrity proof for "${p.id}".`);
  },

  // Rotate a product's gated secret K. Every captured login / extracted K dies after this + a rebuild.
  'rotate-secret'(a) {
    const p = pickProduct(a);
    kc.rotateSecret(p);
    const after = db.bumpEpoch(p.id);
    const out = kc.emitSealedHeader(after, crypto.randomBytes(32));
    console.log(`rotated "${p.id}" secret K, epoch is now ${db.productEpoch(after)}; re-sealed a placeholder -> ${out}`);
    console.log('Next: re-seal your real blob (admin seal), rebuild the client, re-run `measure` if you use it,');
    console.log('      then restart the server.');
    if (!p.keys_dir && cfg.epochOverride != null) console.log('Note: KEYSTAMP_EPOCH/UNITY_EPOCH is set in the environment and overrides the stored epoch - bump it too.');
  },

  help() {
    console.log(`${cfg.BRAND} admin

Products (one per app you license):
  product create <id> [--name "My App"] [--prefix MYAPP]   new product + its own keys
  product list                      all products
  product default <id>              product used by /api/* and commands without --product
  product lock|unlock <id>          kill switch for one product
  product pubkey [<id>]             print the public key to embed in the app

Policies (licensing models: templates for keys):
  policy create <name> --kind perpetual|subscription|trial [--days N] [--seats N]
                [--concurrent N] [--features a,b] [--offline-days N] [--product id]
                [--max-ips N] [--ip-timeout DAYS] [--machine-timeout DAYS]
                [--first-use] (expiry counts from first activation) [--meta '{"tier":"gold"}']
  policy list [--product id]        policy delete <name> [--product id]

Keys (mint and list take --product <id>; mint uses the default product without it):
  mint --policy <name> [--email e]  mint from a policy (recommended)
  mint [--plan p] [--days N] [--seats N] [--concurrent N] [--features a,b] [--key K] [--note "..."]
                                    (--seats 0 = unlimited machines)
  import <file.json|file.csv>       bring keys from another service, unchanged (docs/IMPORT.md)
  import --lemon-squeezy            the same, straight from Lemon Squeezy, with the activated
                                    computers (LEMONSQUEEZY_API_KEY)
         [--dry-run] [--update] [--from-product ID] [--policy p] [--seats N] [--lifetime]
  features <key> a,b,c              change a key's feature flags
  offline <key> <hwid> [--days N]   write a signed offline license file
  list [--product id] [--plan p]    list keys
  ban <key> | unban <key>           toggle a key's ban
  machines <key>                    machines this key is active on
  release <key> <hwid>              free one machine's seat
  reset-hwid <key>                  free every seat
  seats <key> <N>                   change how many machines a key allows
  delete <key>                      remove a key

Lemon Squeezy-style addresses (for apps that still use its license API; replies are not signed):
  ls-api                            each product: on or off, buyer details, last used
  ls-api <product> on|off [--hide-buyer | --show-buyer]   (the buyer's name and email in replies)

Releases (update checks and downloads for activated keys):
  release add <version> --file <path> [--branch b] [--notes "..."] [--feature f] [--publish] [--product id]
  release list [--product id]
  release publish|unpublish|delete <version> [--branch b] [--product id]

Team logins and API keys:
  user add <name> [--role support]   user list   user remove|disable|enable|password <name>
  apikey create <name> [--read]   apikey list   apikey revoke <id>

Blocklist (refused on every key):
  block add hwid|ip <value> [--note "..."]   block remove hwid|ip <value>   block list
  logs [--n N] [--product id]       recent events

Outgoing webhooks:
  webhook add <https-url> [--events a,b]   webhook list   webhook remove <id>   webhook test <id>

Client build helpers (seal, rotate-secret and measure take --product <id>):
  seal --text "<s>" | --in <file>   seal a blob under the product's secret K -> C header
  rotate-secret                     new K + bump epoch (then rebuild the client)
  measure <client.exe|.dll> --custom-client   Windows only: require the heartbeat integrity proof
                                    (the SDKs can't send it: only for your own client code)
  measure --off                     stop requiring the proof
  genkeys [--force]                 legacy: (re)generate the default product's keys
`);
  },
};

const argv = process.argv.slice(2);
const cmd = argv[0];
if (!cmd || cmd === 'help' || !Object.hasOwn(commands, cmd)) { commands.help(); process.exit(cmd && cmd !== 'help' ? 1 : 0); }
Promise.resolve().then(() => commands[cmd](parse(cmd, argv.slice(1)))).catch((e) => { console.error('error:', e && e.message); process.exit(1); });
