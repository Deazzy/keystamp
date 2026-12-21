'use strict';
// The admin panel's translations: same keys as English, same {placeholders}, no markup.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { check, done } = require('./_tmpenv');

const UI = path.join(__dirname, '..', 'bin', 'webadmin-ui');
const win = {};
const langs = fs.readdirSync(path.join(UI, 'i18n')).filter((f) => f.endsWith('.js')).map((f) => f.slice(0, -3));
for (const l of langs) vm.runInNewContext(fs.readFileSync(path.join(UI, 'i18n', l + '.js'), 'utf8'), { window: win });
const en = win.KS_I18N.en;
const holes = (s) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort((a, b) => a.localeCompare(b)).join();
// Polish adds few/many plural forms; every other key must match English exactly.
const extra = (k) => /\.(few|many)$/.test(k);

check('the five languages are there', ['en', 'fi', 'es', 'pl', 'zh'].every((l) => langs.includes(l)));
for (const l of langs) {
  const d = win.KS_I18N[l];
  const own = Object.keys(d).filter((k) => !extra(k));
  check(l + ': exactly the English keys', own.length === Object.keys(en).length && Object.keys(en).every((k) => k in d));
  check(l + ': every extra plural form has a base key', Object.keys(d).filter(extra).every((k) => k.replace(/\.(few|many)$/, '.other') in en));
  check(l + ': placeholders match English', Object.keys(d).every((k) => holes(d[k]) === holes(en[k in en ? k : k.replace(/\.(few|many)$/, '.other')])));
  check(l + ': no markup and no empty text', Object.values(d).every((v) => v && !v.includes('<')));
  if (l !== 'en') check(l + ': marked as machine-translated', fs.readFileSync(path.join(UI, 'i18n', l + '.js'), 'utf8').startsWith('// Machine-translated; needs a native speaker review.\n'));
}
const used = new Set([...fs.readFileSync(path.join(UI, 'app.js'), 'utf8').matchAll(/\b(?:t|tx|tv|pl)\(\s*[^,)]*?'([a-z0-9_.]+)'/g)].map((m) => m[1]));
// keys built at run time (w + '.title', 'u.' + k) are covered by the key-parity checks above
const missing = [...used].filter((k) => /^\w+\.[\w.]+$/.test(k) && !(k in en) && !(k + '.other' in en));
check('every key used in app.js exists in English' + (missing.length ? ': ' + missing.join(', ') : ''), missing.length === 0);
done();
