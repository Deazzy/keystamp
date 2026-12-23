'use strict';
// The rules for seats, floating seats, bans, expiry, trials and login challenges, written down
// as small state machines (the "spec"), plus the actions that drive the real code.
// The spec deliberately does not import src/licensing.js: it is a second, independent statement
// of the rules, so a mistake in the real code shows up as a disagreement.
const db = require('../../src/db');
const L = require('../../src/licensing');

const DAY = 86_400;
const W = L.activeWindowSec();          // a machine counts as running if seen this recently
const RELEASES_PER_30D = 3;             // self-service seat releases allowed per 30 days

// ---- seats, floating seats, bans, expiry -------------------------------------------------

// One license key on one product, three machines (A, B, C), and an admin.
//   seats     max machines (0 = unlimited)
//   conc      max machines running at once (0 = no limit)
//   days      key length, or null for a key that never ends
//   timeout   days a machine may go unused before it frees its seat (0 = never)
function seatModel({ id, seats, conc, days = null, timeout = 0, hwids = ['A', 'B', 'C'], waits = ['minute', 'stale', '10days'],
                     admin = ['ban', 'unban', 'reset', 'one-seat', 'sweep'], depth = 6, quickDepth = 5, label = '' }) {
  const product = { id };
  let key = null;

  const spec = {
    init: (ctx) => ({ t: ctx.t, banned: false, expires: days == null ? null : ctx.t + days * DAY,
                      seats, lowered: false, machines: {}, first: {}, used: {}, releases: [] }),
    step(s, action) {
      const [verb, h] = action.split(' ');
      // used = when each machine last did anything, giving its floating slot back included.
      if (timeout > 0 && (verb === 'login' || verb === 'heartbeat')) {
        for (const m of Object.keys(s.machines)) if (s.used[m] < s.t - timeout * DAY) delete s.machines[m];
      }
      const running = (others) => Object.entries(s.machines)
        .filter(([m, seen]) => (others ? m !== h : true) && seen != null && seen >= s.t - W).length;
      const usable = () => {
        if (s.banned) return 'banned';
        if (s.expires != null && s.expires < s.t) return 'expired';
        return null;
      };
      const noSeat = () => (s.seats === 1 ? 'hwid_mismatch' : 'seat_limit');
      const count = Object.keys(s.machines).length;
      const known = Object.hasOwn(s.machines, h);
      let expect = { ok: true };

      if (verb === 'login') {
        const bad = usable();
        if (bad) expect = { ok: false, reason: bad };
        else if (conc > 0 && running(true) >= conc) expect = { ok: false, reason: 'concurrent_limit' };
        else if (!known && s.seats > 0 && count >= s.seats) expect = { ok: false, reason: noSeat() };
        else { if (!known) s.first[h] = s.t; s.machines[h] = s.used[h] = s.t; }
      } else if (verb === 'heartbeat') {
        const bad = usable();
        const stale = !known || s.machines[h] == null || s.machines[h] < s.t - W;
        if (bad) expect = { ok: false, reason: bad };
        else if (s.seats > 0 && !known) expect = { ok: false, reason: count === 0 ? 'not_activated' : noSeat() };
        else if (conc > 0 && !known) expect = { ok: false, reason: 'not_activated' };
        else if (conc > 0 && stale && running(true) >= conc) expect = { ok: false, reason: 'concurrent_limit' };
        else if (known) s.machines[h] = s.used[h] = s.t;
      } else if (verb === 'release') {
        const recent = s.releases.filter((r) => r >= s.t - 30 * DAY).length;
        if (!known) expect = { ok: false, reason: 'not_activated' };
        else if (conc > 0) { s.machines[h] = null; s.used[h] = s.t; } // stops counting as running
        else if (recent >= RELEASES_PER_30D) expect = { ok: false, reason: 'release_limit' };
        else { delete s.machines[h]; s.releases.push(s.t); }
      } else if (verb === 'wait') {
        s.t += { minute: 60, stale: W + 1, '10days': 10 * DAY }[h];
        expect = null;
      } else if (verb === 'admin') {
        expect = null;
        if (h === 'ban') s.banned = true;
        else if (h === 'unban') s.banned = false;
        else if (h === 'reset') s.machines = {};
        else if (h === 'one-seat') { if (s.seats === 0 || s.seats > 1) s.lowered = true; s.seats = 1; }
        else if (h === 'sweep') s.releases = s.releases.filter((r) => r >= s.t - 31 * DAY);
      }
      return { state: s, expect };
    },
  };

  const run = {
    login: (h) => db.evaluateKey(product, key, h),
    heartbeat: (h) => db.heartbeatCheck(product, key, h),
    release: (h) => db.deactivate(product, key, h),
  };
  const actions = [];
  for (const h of hwids) for (const verb of ['login', 'heartbeat', 'release']) {
    actions.push({ name: `${verb} ${h}`, run: () => run[verb](h) });
  }
  for (const w of waits) {
    actions.push({ name: `wait ${w}`, run: (ctx) => { ctx.t += { minute: 60, stale: W + 1, '10days': 10 * DAY }[w]; return null; } });
  }
  const adminRun = {
    ban: () => db.setBanned(key, true),
    unban: () => db.setBanned(key, false),
    reset: () => db.resetHwid(key),
    'one-seat': () => db.setMaxMachines(key, 1),
    sweep: () => db.sweepSessions(),
  };
  for (const a of admin) actions.push({ name: `admin ${a}`, run: () => { adminRun[a](); return null; } });

  // Machine ages are only compared with W, so anything older than W behaves the same.
  const age = (ctx, seen) => (seen == null ? null : Math.min(ctx.t - seen, W + 1));
  const recentReleases = (rs, t) => rs.filter((r) => r >= t - 30 * DAY).map((r) => Math.min(t - r, 31 * DAY)).sort((a, b) => a - b);

  return {
    name: `seats=${seats} floating=${conc}${days == null ? '' : ` ${days}-day key`}${timeout ? ` ${timeout}-day machine timeout` : ''}${label}`,
    depth, quickDepth,
    setup(ctx) {
      db.createProduct({ id });
      key = db.mintKey({ product: id, maxMachines: seats, maxConcurrent: conc, days, machineTimeoutDays: timeout }).key;
      ctx.key = key;
    },
    spec, actions,
    answer: (r) => (r == null ? null : r.ok ? { ok: true } : { ok: false, reason: r.reason }),
    observe(ctx) {
      const row = db.getKey(key);
      const machines = {};
      for (const m of db.machinesOf(key)) machines[m.hwid] = age(ctx, m.last_seen);
      const releases = ctx.db.prepare('SELECT ts FROM releases WHERE key = ?').all(key).map((r) => r.ts);
      return { banned: !!row.banned, expired: row.expires != null && row.expires < ctx.t,
               seats: L.seatLimit(row), machines, releases: recentReleases(releases, ctx.t) };
    },
    view(s, ctx) {
      const machines = {};
      for (const [m, seen] of Object.entries(s.machines)) machines[m] = age(ctx, seen);
      return { banned: s.banned, expired: s.expires != null && s.expires < s.t,
               seats: s.seats, machines, releases: recentReleases(s.releases, s.t) };
    },
    key(s, ctx) {
      const v = this.view(s, ctx);
      const idle = timeout ? Object.keys(s.machines).sort().map((m) => [s.used[m], s.first[m]].map((x) => Math.min(s.t - x, timeout * DAY + 1))) : 0; // first_seen is hidden state
      return JSON.stringify([v, idle, s.lowered, s.expires == null ? null : Math.max(-1, Math.min(s.expires - s.t, 100 * DAY))]);
    },
    properties: [
      { name: 'never more machines than seats (unless the admin lowered the limit)',
        holds: (s) => s.seats === 0 || s.lowered || Object.keys(s.machines).length <= s.seats },
      { name: 'a banned or expired key is never granted',
        holds: (s, _p, action, got) => !(got && got.ok && /^(login|heartbeat)/.test(action)) || (!s.banned && !(s.expires != null && s.expires < s.t)) },
      { name: 'a heartbeat never adds a machine',
        holds: (s, prev, action) => !action.startsWith('heartbeat') || Object.keys(s.machines).length <= Object.keys(prev.machines).length },
      { name: 'never more machines running than the floating limit',
        holds: (s) => conc === 0 || Object.values(s.machines).filter((seen) => seen != null && seen >= s.t - W).length <= conc },
      { name: `at most ${RELEASES_PER_30D} self-service releases in any 30 days`,
        holds: (s) => s.releases.every((r) => s.releases.filter((x) => x >= r && x < r + 30 * DAY).length <= RELEASES_PER_30D) },
    ],
  };
}

// ---- trials ----------------------------------------------------------------------------

// Self-serve trials: one per machine per product, and at most `cap` new trials per visitor IP per
// day. Loopback can't tell visitors apart, so it is never capped.
function trialModel({ id = 'model_trial', cap = 2, depth = 6, quickDepth = 5 } = {}) {
  const product = { id };
  const hwids = ['h1', 'h2', 'h3'];
  const ips = ['203.0.113.7', '198.51.100.9', '127.0.0.1'];
  const LOOPBACK = new Set(['127.0.0.1']);
  const spec = {
    init: (ctx) => ({ t: ctx.t, trials: {}, starts: [] }),
    step(s, action) {
      const [verb, a, b] = action.split(' ');
      let expect = null;
      if (verb === 'trial') {
        const h = a, ip = b;
        if (Object.hasOwn(s.trials, h)) expect = { ok: true, existing: true, same: true };
        else if (!LOOPBACK.has(ip) && s.starts.filter((x) => x.ip === ip && x.t >= s.t - DAY).length >= cap) expect = { ok: false, reason: 'trial_limit' };
        else { s.trials[h] = s.t; s.starts.push({ ip, t: s.t }); expect = { ok: true, existing: false, same: true }; }
      } else if (verb === 'wait') {
        s.t += a === 'hour' ? 3600 : DAY + 1;
      }
      return { state: s, expect };
    },
  };
  const keys = {};
  const actions = [];
  for (const h of hwids) for (const ip of ips) {
    actions.push({ name: `trial ${h} ${ip}`, run: () => {
      const r = db.startTrial(product, h, null, ip, cap);
      if (!r.ok) return { ok: false, reason: r.reason };
      const first = keys[h] == null || !db.getKey(keys[h]);
      if (first) keys[h] = r.key;
      return { ok: true, existing: !!r.existing, same: r.key === keys[h] };
    } });
  }
  actions.push({ name: 'wait hour', run: (ctx) => { ctx.t += 3600; return null; } },
               { name: 'wait day', run: (ctx) => { ctx.t += DAY + 1; return null; } });
  const window = (starts, t) => starts.filter((x) => x.t >= t - DAY).map((x) => `${x.ip}@${t - x.t}`).sort();
  return {
    name: `trials (cap ${cap} per IP per day)`,
    depth, quickDepth, spec, actions,
    setup() {
      db.createProduct({ id });
      db.createPolicy(id, { name: 'trial', kind: 'trial', days: 7, maxMachines: 1 });
    },
    observe(ctx) {
      const trials = ctx.db.prepare('SELECT hwid FROM trials WHERE product = ?').all(id).map((r) => r.hwid).sort();
      const starts = ctx.db.prepare("SELECT ip, ts FROM logs WHERE event = 'trial_start' AND product = ?").all(id).map((r) => ({ ip: r.ip, t: r.ts }));
      return { trials, starts: window(starts, ctx.t) };
    },
    view: (s) => ({ trials: Object.keys(s.trials).sort(), starts: window(s.starts, s.t) }),
    key: (s) => JSON.stringify([Object.keys(s.trials).sort(), window(s.starts, s.t)]),
    properties: [
      { name: `at most ${cap} new trials per real IP in any 24 hours`,
        holds: (s) => s.starts.filter((x) => !LOOPBACK.has(x.ip))
          .every((x) => s.starts.filter((y) => y.ip === x.ip && y.t >= x.t && y.t < x.t + DAY).length <= cap) },
      { name: 'one trial per machine', holds: (s) => new Set(Object.keys(s.trials)).size === Object.keys(s.trials).length },
    ],
  };
}

// ---- one-time login challenges ---------------------------------------------------------

// Each login starts with a challenge that may be used once, only by its own product, only with
// the right answer, and only before it times out.
function sessionModel({ depth = 5, quickDepth = 4 } = {}) {
  const P1 = { id: 'model_s1' }, P2 = { id: 'model_s2' };
  const TTL = require('../../src/config').sessionTtlSec;
  const live = [];   // the real sessions, by spec index
  const spec = {
    init: (ctx) => ({ t: ctx.t, sessions: [] }),
    step(s, action) {
      const [verb, which, how] = action.split(' ');
      let expect = null;
      if (verb === 'start') { s.sessions.push({ at: s.t, used: false }); expect = { started: s.sessions.length - 1 }; }
      else if (verb === 'wait') s.t += TTL + 1;
      else if (verb === 'use') {
        const i = which === 'first' ? 0 : s.sessions.length - 1;
        const x = s.sessions[i];
        const okNow = x && !x.used && x.at + TTL >= s.t && how === 'right';
        if (okNow) x.used = true;
        expect = { ok: !!okNow };
      }
      return { state: s, expect };
    },
  };
  const actions = [
    { name: 'start', run: (ctx, s) => { live[s.sessions.length] = db.createSession(P1); return { started: s.sessions.length }; } },
    { name: 'wait ttl', run: (ctx) => { ctx.t += TTL + 1; return null; } },
  ];
  for (const which of ['first', 'last']) for (const how of ['right', 'wrong-answer', 'wrong-product']) {
    actions.push({ name: `use ${which} ${how}`, run: (ctx, s) => {
      const i = which === 'first' ? 0 : s.sessions.length - 1;
      const x = live[i];
      if (!x || i < 0) return { ok: false };
      const r = db.consumeSession(how === 'wrong-product' ? P2 : P1, x.id, how === 'wrong-answer' ? 'nope' : x.challenge);
      return { ok: !!r };
    } });
  }
  return {
    name: 'login challenges (one use, own product, before timeout)',
    depth, quickDepth, spec, actions,
    setup() { db.createProduct({ id: P1.id }); db.createProduct({ id: P2.id }); },
    observe: () => null,
    view: () => null,
    key: (s) => JSON.stringify(s.sessions.map((x) => [x.used, Math.min(s.t - x.at, TTL + 1)])),
    properties: [
      { name: 'a challenge is accepted at most once',
        holds: (s, prev, action, got) => !(got && got.ok) || !action.startsWith('use') || prev.sessions.filter((x) => x.used).length < s.sessions.filter((x) => x.used).length },
    ],
  };
}

const models = () => [
  seatModel({ id: 'model_two', seats: 2, conc: 0 }),
  // Ends 12 hours before the first "wait 10days" is over, so an expiry check that is off by a
  // day shows up.
  seatModel({ id: 'model_one', seats: 1, conc: 0, days: 9.5, hwids: ['A', 'B'] }),
  // Few actions, deep: enough steps to use up the monthly self-service releases.
  seatModel({ id: 'model_release', seats: 1, conc: 0, hwids: ['A'], waits: ['10days'], admin: ['sweep'],
              depth: 10, quickDepth: 9, label: ' (release limit)' }),
  seatModel({ id: 'model_float', seats: 0, conc: 1, hwids: ['A', 'B'] }),
  seatModel({ id: 'model_both', seats: 2, conc: 1 }),
  // Two short waits fit inside the timeout and three do not.
  seatModel({ id: 'model_idle', seats: 1, conc: 1, timeout: 25, hwids: ['A', 'B'], waits: ['stale', '10days'], admin: ['reset'], depth: 8, quickDepth: 7 }),
  seatModel({ id: 'model_idle2', seats: 2, conc: 0, timeout: 15, waits: ['10days'], admin: [] }),
  trialModel(),
  sessionModel(),
];

module.exports = { models, seatModel, trialModel, sessionModel };
