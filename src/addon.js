'use strict';
// Add-on loader. Keystamp Pro (Stripe billing, the customer portal, Customers, Sales, Alerts) is
// not part of this download: buyers get it as a separate add-on folder. Put that folder at `pro/` next to this project's package.json,
// or point KEYSTAMP_PRO_DIR at it. Without it, Keystamp runs the free features only.
//
// The add-on's index.js exports { apiVersion: 1, name, version, register, server, admin }:
//   register(core)  once per process: settings and listeners (core.on) for events
//   server(core)    once in the license server: public routes (core.publicRoute), such as the
//                   Stripe webhook and the customer portal. The core answers 402 for them
//                   without a valid Pro license.
//   admin(core)     once in the web admin: admin API routes (core.route) and the panel script
// Events from the core: 'sweep' { n } once a minute from the license server. The add-on can
// emit its own with core.emit.
const fs = require('node:fs');
const path = require('node:path');

const API_VERSION = 1;
const listeners = new Map();
const routes = new Map(); // 'GET /admin/api/x' -> handler(ctx)
const publicRoutes = new Map(); // 'POST /v1/webhooks/stripe' -> handler(ctx)
let loaded = null; // { name, version, dir, ui }
let mod = null;
let tried = false;
let adminDone = false;
let serverDone = false;
let ui = null;

// Absolute, because require() would look up a relative folder as a package name.
function dir() { return path.resolve(process.env.KEYSTAMP_PRO_DIR || path.join(__dirname, '..', 'pro')); }

function on(event, fn) {
  if (!listeners.has(event)) listeners.set(event, []);
  listeners.get(event).push(fn);
}
// Never throws: a broken add-on must not take a webhook or the server down.
function emit(event, data = {}) {
  for (const fn of listeners.get(event) || []) {
    try {
      const r = fn(data);
      if (r && typeof r.catch === 'function') r.catch((e) => console.error(`[pro] ${event}:`, e && e.message));
    } catch (e) { console.error(`[pro] ${event}:`, e && e.message); }
  }
}
function route(method, pathname, handler) {
  if (!/^\/admin\/api\/[a-z0-9/_-]+$/.test(pathname)) throw new Error('add-on routes live under /admin/api/');
  routes.set(method + ' ' + pathname, handler);
}
function findRoute(method, pathname) { return routes.get(method + ' ' + pathname) || null; }
// Public routes on the license server. They can't take over the license, admin or health routes.
function publicRoute(method, pathname, handler) {
  if (!/^\/(portal(\/[a-z0-9_-]*)?|v1\/(portal|webhooks|pro)\/[a-z0-9/_-]+)$/.test(pathname)) throw new Error('add-on public routes live under /portal, /v1/portal, /v1/webhooks or /v1/pro');
  publicRoutes.set(method + ' ' + pathname, handler);
}
function findPublicRoute(method, pathname) { return publicRoutes.get(method + ' ' + pathname) || null; }

function base() { return { db: require('./db'), cfg: require('./config'), pro: require('./pro'), on, emit, route, publicRoute, ui: (js) => { ui = String(js); } }; }

// Loads the add-on once per process. Returns { name, version, dir, ui() } or null.
function load() {
  if (tried) return loaded;
  tried = true;
  const d = dir();
  const main = path.join(d, 'index.js');
  if (!fs.existsSync(main)) return null;
  try {
    mod = require(main);
    if (mod.apiVersion !== API_VERSION) {
      console.error(`[pro] The add-on in ${d} is for a different Keystamp version (needs ${mod.apiVersion}, this is ${API_VERSION}). Download the matching add-on.`);
      return null;
    }
    mod.register(base());
    loaded = { name: String(mod.name || 'Keystamp Pro'), version: String(mod.version || ''), dir: d, ui: () => ui };
    return loaded;
  } catch (e) {
    listeners.clear(); routes.clear(); publicRoutes.clear();
    console.error(`[pro] Could not load the add-on in ${d}:`, e && e.message);
    return null;
  }
}
// The web admin calls this with its HTTP helpers ({ http, admin }) to add the add-on's pages.
function loadAdmin(helpers) {
  if (!load()) return null;
  if (!adminDone) {
    adminDone = true;
    try { if (typeof mod.admin === 'function') mod.admin({ ...base(), ...helpers }); }
    catch (e) { routes.clear(); ui = null; console.error('[pro] Could not add the Pro pages:', e && e.message); }
  }
  return loaded;
}
// The license server calls this with its HTTP helpers to add the add-on's public routes.
function loadServer(helpers) {
  if (!load()) return null;
  if (!serverDone) {
    serverDone = true;
    try { if (typeof mod.server === 'function') mod.server({ ...base(), ...helpers }); }
    catch (e) { publicRoutes.clear(); console.error('[pro] Could not add the Pro routes:', e && e.message); }
  }
  return loaded;
}
function info() { return loaded; }

module.exports = { load, loadAdmin, loadServer, info, on, emit, route, findRoute, publicRoute, findPublicRoute, dir, API_VERSION };
