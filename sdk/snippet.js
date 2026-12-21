#!/usr/bin/env node
'use strict';
// Prints a ready-to-run integration for your app, with the server URL, product id and public key
// already filled in.
//
//   npm run snippet -- --lang js|python|go|csharp|cpp|unity [--product myapp] [--server https://...] [--out file]
const fs = require('node:fs');
const path = require('node:path');

const FILES = {
  js: 'js/quickstart.js',
  python: 'python/quickstart.py',
  go: 'go/quickstart/main.go',
  csharp: 'csharp/quickstart/Program.cs',
  cpp: 'cpp/quickstart.cpp',
  unity: '../examples/unity/LicenseGate.cs',
};
const NEEDS = {
  js: 'sdk/js/index.js (or `npm install <path-to>/sdk/js`)',
  python: 'sdk/python/keystamp.py next to it, and `pip install cryptography`',
  go: 'sdk/go (module github.com/keystamp/keystamp-go: copy it in or use a replace directive)',
  csharp: 'sdk/csharp/Keystamp.cs in your project',
  cpp: 'sdk/cpp/keystamp.hpp, plus libcurl and OpenSSL (see sdk/cpp/README.md)',
  unity: 'sdk/csharp/Keystamp.cs in Assets/Scripts/',
};

function args(argv) {
  const a = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) a[argv[i].slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
  }
  return a;
}

function main() {
  const a = args(process.argv.slice(2));
  const lang = String(a.lang || '').toLowerCase().replace(/^(node|javascript)$/, 'js').replace(/^(py)$/, 'python')
    .replace(/^(c#|cs|dotnet)$/, 'csharp').replace(/^(c\+\+|cxx|unreal)$/, 'cpp');
  if (!FILES[lang]) {
    console.error('usage: npm run snippet -- --lang js|python|go|csharp|cpp|unity [--product id] [--server URL] [--out file]');
    process.exit(1);
  }
  const db = require('../src/db');
  const kc = require('../src/crypto');
  const cfg = require('../src/config');
  db.open();
  const product = a.product ? db.getProduct(String(a.product)) : db.defaultProduct();
  if (!product) {
    console.error(a.product ? `No product "${a.product}". See: npm run admin -- product list`
      : 'No products yet. Create one first: npm run admin -- product create myapp --name "My App"');
    process.exit(1);
  }
  const server = String(a.server || process.env.KEYSTAMP_PUBLIC_URL || `http://localhost:${cfg.port}`).replace(/\/+$/, '');
  const pub = kc.loadPublicRaw(product).toString('base64');
  const name = product.name || product.id;

  const code = fs.readFileSync(path.join(__dirname, FILES[lang]), 'utf8')
    .split('https://licenses.example.com').join(server)
    .split('PASTE-YOUR-PUBLIC-KEY').join(pub)
    .split('"My App"').join(JSON.stringify(name))
    .split("'My App'").join(`'${name.replaceAll('\'', String.raw`\'`)}'`)
    .replaceAll(/(["'])myapp\1/g, (m, q) => q + product.id + q);

  if (a.out) {
    fs.writeFileSync(String(a.out), code);
    console.error(`Wrote ${a.out}`);
  } else process.stdout.write(code);
  console.error(`\nNeeds: ${NEEDS[lang]}`);
  if (!a.server && !process.env.KEYSTAMP_PUBLIC_URL) {
    console.error(`Server set to ${server}. Pass --server https://your-public-address before you ship.`);
  }
}

main();
