'use strict';
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

// The product's name in one place. "Keystamp" is a working name: change it here (and in
// package.json) when you pick the final brand.
const BRAND = 'Keystamp';

// Every setting can be overridden by an environment variable. New installs use KEYSTAMP_*.
// The old UNITY_* names are still read as a fallback, so an existing deployment (the Pi's
// systemd units) keeps working without edits.
function env(name, def) {
  const v = process.env['KEYSTAMP_' + name];
  if (v != null && v !== '') return v;
  const legacy = process.env['UNITY_' + name];
  if (legacy != null && legacy !== '') return legacy;
  return def;
}

// A whole-number setting. A typo like KEYSTAMP_RATE_MAX=abc stops the server at startup with a
// clear message, instead of quietly turning the setting off.
function intEnv(name, def) {
  const raw = env(name, String(def));
  const n = Number(raw);
  if (!Number.isInteger(n)) throw new Error(`KEYSTAMP_${name} must be a whole number (got "${raw}")`);
  return n;
}

// Existing installs keep their database file name; new installs get a neutral one.
function defaultDbPath() {
  const legacy = path.join(ROOT, 'data', 'unity.db');
  if (fs.existsSync(legacy)) return legacy;
  return path.join(ROOT, 'data', 'keystamp.db');
}

module.exports = {
  ROOT,
  BRAND,
  env,
  port: Number.parseInt(process.env.PORT || '8787', 10),
  host: process.env.HOST || '0.0.0.0',

  dbPath: env('DB', defaultDbPath()),
  // keys/ holds each product's secrets. The original (legacy) product keeps its files directly
  // in keys/; every product created later gets its own folder, keys/<product-id>/.
  keysDir: env('KEYS', path.join(ROOT, 'keys')),
  clientOutDir: env('CLIENT_OUT', path.join(ROOT, 'client')),

  // A session's challenge is only valid for this long after /init.
  sessionTtlSec: intEnv('SESSION_TTL', 60),

  // Simple per-IP rate limit on the client endpoints.
  rateMax: intEnv('RATE_MAX', 30),
  rateWindowSec: intEnv('RATE_WINDOW', 60),

  // Name used for the product created automatically when an older single-app install is
  // upgraded (its keys already sit in keys/). The default keeps the original install's names.
  legacyAppName: env('APP_NAME', 'Unity'),

  // Trust a tunnel's X-Forwarded-For? Only ever for connections from this machine (see
  // src/client-ip.js). Turn on (KEYSTAMP_TRUST_PROXY=1) behind Tailscale Funnel/Serve or
  // cloudflared; otherwise every visitor looks like 127.0.0.1 and shares one rate limit. Set it only
  // when you run a real reverse proxy in front that overwrites the header.
  trustProxy: env('TRUST_PROXY', '0') === '1',

  // How often the client re-validates during a session (seconds). The client reads this.
  hbIntervalSec: intEnv('HB_INTERVAL', 180),

  // Days to keep IP addresses in the event log. After that the IP is erased; the event itself
  // stays, so counts and history still work. 0 keeps IPs forever.
  ipRetentionDays: intEnv('IP_RETENTION_DAYS', 30),

  // Days to keep routine check-ins (heartbeat_ok) in the event log: nearly all of its rows. Logins,
  // refusals, bans and admin actions always stay. 0 keeps check-ins forever.
  heartbeatRetentionDays: intEnv('HEARTBEAT_RETENTION_DAYS', 90),

  // New free trials one internet address can start per app in 24 hours. Stops someone taking
  // endless trials by faking new machine IDs. 0 turns the cap off.
  trialsPerIpPerDay: intEnv('TRIALS_PER_IP_PER_DAY', 3),

  // Delete keys this many days after they expire, to keep the database small. 0 keeps them.
  deleteExpiredAfterDays: intEnv('DELETE_EXPIRED_AFTER_DAYS', 0),

  // Where the admin panel's "See Pro" buttons go. Change it here (or with KEYSTAMP_PRO_URL)
  // if the site moves.
  proUrl: process.env.KEYSTAMP_PRO_URL || 'https://keystamp.dev/pricing',

  // Legacy secret epoch override for the original product. New products keep their epoch in
  // the database and `product rotate-secret` bumps it for you.
  epochOverride: env('EPOCH', null) == null ? null : intEnv('EPOCH', 1),

  // Web admin panel: bound to localhost ONLY (never the public Funnel). Token lives in
  // keys/admin_token.txt (auto-created) or KEYSTAMP_ADMIN_TOKEN.
  adminHost: env('ADMIN_HOST', '127.0.0.1'),
  adminPort: intEnv('ADMIN_PORT', 8788),

  // The HTTP admin API (/v1/admin/...) lets a developer's own shop or backend mint and manage
  // keys. It is OFF by default because the license server is usually public. Turn it on with
  // KEYSTAMP_ADMIN_API=1 only behind HTTPS, and keep the admin token secret.
  adminApi: env('ADMIN_API', '0') === '1',

  // Customer self-service portal at /portal (look up a key, free a machine). On by default;
  // KEYSTAMP_PORTAL=0 turns it off.
  portal: env('PORTAL', '1') !== '0',

  // The protocol version the server speaks; the client checks this.
  proto: 1,
};
