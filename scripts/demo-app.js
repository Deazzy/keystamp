#!/usr/bin/env node
'use strict';
// A pretend desktop app that uses the JavaScript SDK, to show what a developer writes.
//   npm run demo:app -- <license key>      or      npm run demo:app -- trial
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { LicenseClient, LicenseError } = require('../sdk/js');

const conf = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'demo-data', 'app-config.json'), 'utf8'));
// A real app would use a stable hardware id; this demo hashes the computer name.
const machineId = 'PC-' + crypto.createHash('sha256').update(os.hostname()).digest('hex').slice(0, 12).toUpperCase();
const client = new LicenseClient(conf);

(async () => {
  let key = process.argv[2];
  if (!key) { console.log('usage: npm run demo:app -- <license key | trial>'); process.exit(1); }
  if (key === 'trial') {
    const t = await client.startTrial(machineId);
    key = t.key;
    console.log(`Trial ${t.existing ? 'resumed' : 'started'}: ${key} (ends ${t.expires.toDateString()})`);
  }
  try {
    const lic = await client.activate(key, machineId);
    console.log(`\n  PhotoFlow unlocked on ${machineId}`);
    console.log(`  plan:     ${lic.plan} (${lic.kind})`);
    console.log(`  expires:  ${lic.expires ? lic.expires.toDateString() : 'never'}`);
    console.log(`  features: ${lic.features.join(', ') || 'none'}`);
    console.log(`  seats:    ${lic.seats === 0 ? 'unlimited' : `${lic.seatsUsed} of ${lic.seats}`} machines`);
    console.log(`  export button ${lic.features.includes('export') ? 'ENABLED' : 'disabled (upgrade to Pro)'}\n`);
    console.log(`Checking in every ${lic.heartbeatSec}s. Ban the key in the admin panel to watch the app shut down.`);
    const floating = lic.concurrent > 0;
    console.log(floating ? 'Ctrl+C to quit (frees one of the "running at once" slots).' : 'Ctrl+C to quit.');
    client.startHeartbeat(key, machineId, {
      intervalSec: lic.heartbeatSec,
      onOk: (r) => console.log(`  [${new Date().toLocaleTimeString()}] heartbeat ok · features: ${r.features.join(', ')}`),
      onRevoked: (e) => { console.log(`\n  License revoked (${e.reason}). Closing PhotoFlow.`); process.exit(2); },
    });
    process.on('SIGINT', async () => {
      // Floating licenses hand their slot back on exit. Node-locked ones keep this PC activated.
      if (floating) { try { await client.deactivate(key, machineId); console.log('\nSlot released. Bye!'); } catch {} }
      process.exit(0);
    });
    setInterval(() => {}, 1 << 30);
  } catch (e) {
    if (e instanceof LicenseError) { console.log(`\n  Not licensed: ${e.reason}\n`); process.exit(1); }
    throw e;
  }
})().catch((e) => { console.error(e.message); process.exit(1); });
