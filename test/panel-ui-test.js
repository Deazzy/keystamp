'use strict';
// The panel's browser script (bin/webadmin-ui/app.js), run against a stand-in page.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { check, done } = require('./_tmpenv');

const UI = path.join(__dirname, '..', 'bin', 'webadmin-ui');

// Stands in for any element: every property is another one, and every call returns one.
const blank = () => new Proxy(function el() {}, {
  get: (t, k) => (k === Symbol.toPrimitive ? () => '' : k === Symbol.iterator ? [][Symbol.iterator] : k === 'then' ? undefined : (t[k] ??= blank())),
  set: (t, k, v) => { t[k] = v; return true; },
  apply: () => blank(),
});
function page(replies) {
  const on = {}, lists = [];
  let reloads = 0;
  const document = { documentElement: blank(), hidden: false, title: '', activeElement: null, querySelector: () => blank(), querySelectorAll: (s) => { lists.push(s); return []; },
    addEventListener: (e, f) => (on[e] ||= []).push(f), createElement: () => blank(), getElementById: () => blank(), body: blank() };
  const form = {}; let submit;
  document.querySelector = (s) => (s === '#authForm' ? { addEventListener: (_e, f) => { submit = f; } } : blank());
  const window = { addEventListener() {} };
  const errors = [];
  const box = { window, document, location: { hash: '', reload: () => { reloads++; } }, navigator: { language: 'en' }, localStorage: { getItem: () => null, setItem() {} },
    matchMedia: () => ({ matches: true }), Intl, setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {}, requestAnimationFrame() {}, cancelAnimationFrame() {}, performance, CSS: { escape: String }, URL, URLSearchParams,
    FormData: class { *[Symbol.iterator]() { yield* Object.entries(form); } },
    fetch: async (p) => { const r = replies[p.split('?')[0]]; return { ok: !!r, status: r ? 200 : 404, json: async () => r || { error: 'none' } }; } };
  vm.createContext(box);
  for (const f of ['i18n/en.js', 'app.js']) vm.runInContext(fs.readFileSync(path.join(UI, f), 'utf8'), box);
  const settle = () => new Promise((r) => { setImmediate(() => setImmediate(r)); });
  return { KS: window.KS, lists, errors, reloads: () => reloads, form,
    boot: async () => { on.DOMContentLoaded.forEach((f) => f()); await settle(); },
    signIn: async () => { submit({ preventDefault() {}, target: {} }); await settle(); },
    click: async (target) => { on.click.forEach((f) => f({ target })); await settle(); } };
}
const button = (action) => ({ closest: (s) => (s === '[data-action]' ? { dataset: { action } } : null) });

async function main() {
  const p = page({ '/admin/api/session': { setup: true, authed: false }, '/admin/api/auth/login': { ok: true, csrf: 'c', role: 'support', user: 'sam' }, '/admin/api/catalog': { products: [] } });
  await p.boot();

  // The add-on's click handlers get the clicked element (they call .closest on it).
  const target = button('none');
  let got;
  p.KS.onClick((el) => { got = el; return false; });
  await p.click(target);
  check('an add-on click handler gets the clicked element', got === target);

  await p.click(button('mint'));
  check('the New key dialog leaves the app list usable by the plan editor', Array.isArray(p.KS.S.cat && p.KS.S.cat.products));

  p.lists.length = 0;
  await p.signIn();
  check('support does not see pages it cannot open', p.lists.some((s) => ['settings', 'apps', 'customers', 'sales', 'releases'].every((v) => s.includes(`[data-nav=${v}]`))));
  check('a first sign-in does not reload', p.reloads() === 0);
  p.KS.S.built.settings = true; // someone was signed in on this page before
  await p.signIn();
  check('a sign-in after another session starts from a clean page', p.reloads() === 1);
  done();
}
main().catch((e) => { console.error(e); process.exit(1); });
