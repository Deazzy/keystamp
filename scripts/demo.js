#!/usr/bin/env node
'use strict';
// One-command demo: a complete Keystamp setup on your own PC, with sample data.
//
//   npm run demo
//
// Everything lives in ./demo-data (delete that folder to start over). It never touches your real
// data/ or keys/. Then, in a second terminal, try:
//   npm run demo:app -- <a key printed below>      a pretend app using the JavaScript SDK
//   npm run demo:buy                               simulate a Stripe purchase -> new key
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const DEMO = path.join(ROOT, 'demo-data');
Object.assign(process.env, {
  KEYSTAMP_DB: path.join(DEMO, 'demo.db'),
  KEYSTAMP_KEYS: path.join(DEMO, 'keys'),
  KEYSTAMP_CLIENT_OUT: path.join(DEMO, 'client'),
  KEYSTAMP_ADMIN_API: '1',
  KEYSTAMP_PORTAL: '1',
  KEYSTAMP_STRIPE_WEBHOOK_SECRET: 'whsec_demo_only_not_secret',
  KEYSTAMP_HB_INTERVAL: process.env.KEYSTAMP_HB_INTERVAL || '20', // short heartbeats so you can watch them in the demo
  PORT: process.env.PORT || '8787',
  HOST: '127.0.0.1',
  KEYSTAMP_ADMIN_HOST: '127.0.0.1',
});

const db = require('../src/db');
const kc = require('../src/crypto');
const cfg = require('../src/config');
const fs = require('node:fs');

db.open();
let P = db.getProduct('photoflow');
const fresh = !P;
if (fresh) {
  P = db.createProduct({ id: 'photoflow', name: 'PhotoFlow', keyPrefix: 'PF' });
  db.createPolicy('photoflow', { name: 'trial', kind: 'trial', days: 14, maxMachines: 1, features: ['basic'] });
  db.createPolicy('photoflow', { name: 'pro-yearly', kind: 'subscription', days: 365, maxMachines: 2, features: ['basic', 'export', 'cloud-sync'], offlineDays: 30 });
  db.createPolicy('photoflow', { name: 'team', kind: 'subscription', days: 365, maxMachines: 0, maxConcurrent: 5, features: ['basic', 'export', 'cloud-sync', 'team-library'] });
  db.createPolicy('photoflow', { name: 'lifetime', kind: 'perpetual', maxMachines: 3, features: ['basic', 'export'] });
  const samples = {
    'pro-yearly': db.mintKey({ product: 'photoflow', policy: 'pro-yearly', email: 'alex@example.com', note: 'demo customer' }),
    team: db.mintKey({ product: 'photoflow', policy: 'team', email: 'it@studio.example', note: 'demo team' }),
    lifetime: db.mintKey({ product: 'photoflow', policy: 'lifetime', email: 'sam@example.com' }),
  };
  db.evaluateKey(P, samples['pro-yearly'].key, 'ALEX-LAPTOP-7F3A');
  const banned = db.mintKey({ product: 'photoflow', policy: 'pro-yearly', note: 'chargeback (demo)' });
  db.setBanned(banned.key, true);
  fs.writeFileSync(path.join(DEMO, 'sample-keys.json'), JSON.stringify(Object.fromEntries(
    Object.entries(samples).map(([k, v]) => [k, v.key]).concat([['banned', banned.key]])), null, 2));
}
const samples = JSON.parse(fs.readFileSync(path.join(DEMO, 'sample-keys.json'), 'utf8'));
fs.writeFileSync(path.join(DEMO, 'app-config.json'), JSON.stringify({
  server: `http://localhost:${process.env.PORT}`, product: 'photoflow', publicKey: kc.loadPublicRaw(P).toString('base64'),
}, null, 2));

const { server } = require('../src/server');
server.listen(cfg.port, cfg.host, () => {
  const web = spawn(process.execPath, [path.join(ROOT, 'bin', 'webadmin.js')], { env: process.env, stdio: ['ignore', 'pipe', 'inherit'] });
  process.on('exit', () => web.kill());
  process.on('SIGINT', () => process.exit(0));
  // Print the panel's address only once OUR panel listens there: the port may belong to a real one
  // (an SSH tunnel to your server uses the same number).
  let ready = false;
  web.on('exit', () => {
    if (ready) return;
    console.error(`\nThe demo's admin panel could not start. If port ${cfg.adminPort} is in use, set KEYSTAMP_ADMIN_PORT to a free one.`);
    process.exit(1);
  });
  let said = '';
  web.stdout.on('data', (d) => {
    if (ready) return;
    said += d;
    if (said.includes('web admin on http')) { ready = true; banner(); }
  });
});

function banner() {
  const token = require('../src/admin-token').load();
  const b = `http://localhost:${cfg.port}`;
  console.log(`
  ${cfg.BRAND} demo is running ${fresh ? '(created fresh sample data)' : '(reusing ./demo-data)'}

  Product:  PhotoFlow (id "photoflow") with 4 licensing models:
            trial (14 days) · pro-yearly (subscription, 2 PCs, offline 30d)
            team (5 running at once) · lifetime (perpetual, 3 PCs)

  Sample keys:
    pro-yearly  ${samples['pro-yearly']}
    team        ${samples.team}
    lifetime    ${samples.lifetime}
    banned      ${samples.banned}

  Open in your browser:
    Customer portal   ${b}/portal              (paste a key above; needs the Pro add-on)
    Admin panel       http://localhost:${cfg.adminPort}     token: ${token}

  In a second terminal:
    npm run demo:app -- ${samples['pro-yearly']}     pretend app: activate, features, heartbeats
    npm run demo:app -- trial                     start a free trial on this PC
    npm run demo:buy                              simulate a Stripe purchase (needs the Pro add-on)

  Ctrl+C to stop. Delete the demo-data folder to start over.
`);
}
