'use strict';
// Point the server at a throwaway folder BEFORE anything loads src/config.js, so tests never
// touch your real database or keys.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keystamp-test-'));
process.env.KEYSTAMP_DB = path.join(dir, 'test.db');
process.env.KEYSTAMP_KEYS = path.join(dir, 'keys');
process.env.KEYSTAMP_CLIENT_OUT = path.join(dir, 'client');
process.env.KEYSTAMP_RATE_MAX = '100000'; // tests make many calls quickly
for (const k of Object.keys(process.env)) if (k.startsWith('UNITY_')) delete process.env[k];
process.on('exit', () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });

let pass = 0, fail = 0;
function check(name, cond) {
  if (cond) { pass++; console.log('  ok   ', name); }
  else { fail++; console.log('  FAIL ', name); }
}
function done() {
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

async function post(base, p, body, headers = {}) {
  const r = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return r.json();
}

module.exports = { dir, check, done, post };
