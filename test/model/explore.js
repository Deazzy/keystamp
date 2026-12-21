'use strict';
// A small model checker for Keystamp.
//
// Normal tests check the few orderings someone thought of. This tries EVERY ordering of a set of
// actions, up to a depth, against the real code and the real SQLite database, and after each step
// compares what the code did with what a written-down rulebook (the "spec") says should happen.
//
// A model is:
//   name        shown in the report
//   actions     [{ name, run(ctx) }]   run calls the real code and returns its answer
//   spec        { init(), step(state, actionName) -> { state, expect } }
//               a plain JS description of the rules: no database, no shared code with src/
//   observe     (ctx) -> value   what the real database holds, in the same shape as spec.view
//   view        (state) -> value what the spec says the database should hold
//   answer      (actualResult) -> value   the part of a result that must match `expect`
//   properties  [{ name, holds(state, prev, actionName, actual) -> bool }]
//               things that must stay true whatever happens (checked on the spec AND the code)
//   setup(ctx)  runs once before exploring (create the product, the key, ...)
//   key(state)  a string that identifies a state, so states already explored are skipped
//   depth       how many actions deep to look
//
// Each step runs inside a SQLite savepoint that is rolled back afterwards, so every branch starts
// from exactly the database the previous step left behind. Depths are tried shortest first, so a
// failure is reported with the shortest sequence of actions that causes it.
//
// Runs every model in a file and exits 1 on the first failure:
//   const { runModels } = require('./explore'); runModels([modelA, modelB]);

const util = require('node:util');

const same = (a, b) => util.isDeepStrictEqual(a, b);
const show = (v) => util.inspect(v, { depth: 6, breakLength: Infinity });

function explore(model, sqlite, setClock = null) {
  const ctx = { t: model.startTime || 1_800_000_000, db: sqlite };
  if (setClock) setClock(() => ctx.t);
  try { return exploreFrom(model, sqlite, ctx); } finally { if (setClock) setClock(null); }
}

function exploreFrom(model, sqlite, ctx) {
  if (model.setup) model.setup(ctx);
  const base = { t: ctx.t, spec: model.spec.init(ctx) };
  let states = 0;
  let steps = 0;
  let sp = 0;

  // Returns a failure description, or null.
  function dfs(specState, trace, left, seen) {
    if (left === 0) return null;
    for (const a of model.actions) {
      const name = `sp${++sp}`;
      sqlite.exec(`SAVEPOINT ${name}`);
      const savedT = ctx.t;
      try {
        steps++;
        let actual;
        try { actual = a.run(ctx, specState); } catch (e) { actual = { threw: String(e && e.message || e) }; }
        const { state: next, expect } = model.spec.step(structuredClone(specState), a.name, ctx);
        const path = [...trace, a.name];
        const got = model.answer ? model.answer(actual) : actual;
        if (!same(got, expect)) {
          return { path, why: `answer differs from the spec`, got, expect };
        }
        const real = model.observe(ctx);
        const want = model.view(next, ctx);
        if (!same(real, want)) {
          return { path, why: 'database differs from the spec', got: real, expect: want };
        }
        for (const p of model.properties || []) {
          if (!p.holds(next, specState, a.name, got, ctx)) return { path, why: `property broken: ${p.name}`, got, expect: '(property)' };
        }
        const k = model.key ? model.key(next, ctx) : show(next);
        if ((seen.get(k) ?? -1) < left - 1) {
          seen.set(k, left - 1);
          states++;
          const f = dfs(next, path, left - 1, seen);
          if (f) return f;
        }
      } finally {
        ctx.t = savedT;
        sqlite.exec(`ROLLBACK TO ${name}; RELEASE ${name}`);
      }
    }
    return null;
  }

  const started = Date.now();
  let failure = null;
  sqlite.exec('SAVEPOINT model_root');
  try {
    for (let d = 1; d <= model.depth && !failure; d++) {
      ctx.t = base.t;
      failure = dfs(base.spec, [], d, new Map());
    }
  } finally {
    sqlite.exec('ROLLBACK TO model_root; RELEASE model_root');
  }
  return { name: model.name, failure, states, steps, ms: Date.now() - started };
}

// Runs each model and prints one line per model. Sets process.exitCode = 1 if any model fails.
//   open      returns the better-sqlite3 handle (db.open from src/db.js)
//   setClock  licensing.setClock: the real code reads the time through it, so it follows ctx.t
// KEYSTAMP_MODEL_QUICK=1 (set by the mutant runner) uses each model's quickDepth when it has one.
function runModels(models, { open, setClock }) {
  const sqlite = open();
  let bad = 0;
  for (const m of models) {
    const model = process.env.KEYSTAMP_MODEL_QUICK && m.quickDepth ? { ...m, depth: m.quickDepth } : m;
    const r = explore(model, sqlite, setClock);
    if (r.failure) {
      bad++;
      console.log(`  FAIL  ${r.name}`);
      console.log(`        ${r.failure.why}`);
      console.log(`        steps: ${r.failure.path.join('  ->  ')}`);
      console.log(`        code:  ${show(r.failure.got)}`);
      console.log(`        spec:  ${show(r.failure.expect)}`);
    } else {
      console.log(`  ok    ${r.name}  (depth ${model.depth}, ${r.states} states, ${r.steps} steps, ${r.ms} ms)`);
    }
  }
  console.log(`\n${models.length - bad} models passed, ${bad} failed`);
  if (bad) process.exitCode = 1;
  return bad === 0;
}

module.exports = { explore, runModels, same, show };
