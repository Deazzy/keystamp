'use strict';
// Planted-bug check ("mutation testing"): how do we know the model checker works? Plant a bug on
// purpose, run the checker, and make sure it fails. A planted bug the checker does not notice
// ("survived") means a rule the checker isn't really checking.
//
//   node test/model/mutate.js <mutants.js> [--root <repo>] [--only <id>]
//
// <mutants.js> exports { command: ['node', 'test/x.js'], env: {...}, mutants: [...] } where each
// mutant is { id, file, from, to, why }: in <root>/<file>, replace the exact text `from` (which must
// appear exactly once) with `to`. Each mutant runs in a fresh copy of the repo, so the real files
// are never touched. Exits 1 if any mutant survives, or if a `from` no longer matches the code.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i === -1 ? null : args[i + 1]; };
const listFile = path.resolve(args[0] || '');
if (!args[0] || !fs.existsSync(listFile)) { console.error('usage: node test/model/mutate.js <mutants.js> [--root <repo>] [--only <id>]'); process.exit(2); }
const root = path.resolve(opt('--root') || path.join(__dirname, '..', '..'));
const only = opt('--only');
const spec = require(listFile);
const mutants = spec.mutants.filter((m) => !only || m.id === only);

// Copy the repo without .git and node_modules (node_modules is linked, not copied), and never the
// signing keys, customer data or settings of a real install.
const SKIP = /^(\.git|node_modules|keys|data|demo-data|backups|pro|\.env[^/\\]*|\.ks-transfer)(\/|\\|$)|\.(pem|key)$/;
function copyRepo(dest) {
  fs.cpSync(root, dest, { recursive: true, filter: (src) => {
    const rel = path.relative(root, src);
    return !SKIP.test(rel);
  } });
  const nm = path.join(root, 'node_modules');
  if (fs.existsSync(nm)) fs.symlinkSync(nm, path.join(dest, 'node_modules'), 'junction');
}

function runIn(dir) {
  const [cmd, ...rest] = spec.command;
  // spec.env(dir) may add variables, e.g. KEYSTAMP_CORE for the Pro add-on's tests.
  const env = { ...process.env, KEYSTAMP_MODEL_QUICK: '1' };
  if (spec.env) Object.assign(env, spec.env(dir));
  return spawnSync(cmd, rest, { cwd: dir, encoding: 'utf8', timeout: 300_000, env });
}

let killed = 0, survived = 0, stale = 0;
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'keystamp-mutants-'));
try {
  // First the unchanged code must pass, or every mutant would look "killed".
  const clean = path.join(work, 'clean');
  copyRepo(clean);
  const base = runIn(clean);
  if (base.status !== 0) {
    console.log('The checker fails on the unchanged code, so planted bugs prove nothing:\n' + (base.stdout + base.stderr).split('\n').slice(-30).join('\n'));
    fs.rmSync(work, { recursive: true, force: true }); // process.exit skips the finally below
    process.exit(1);
  }
  console.log(`planted-bug check: ${mutants.length} mutants, each must make \`${spec.command.join(' ')}\` fail\n`);
  for (const m of mutants) {
    const dir = path.join(work, m.id);
    copyRepo(dir);
    const file = path.join(dir, m.file);
    const src = fs.readFileSync(file, 'utf8');
    const hits = src.split(m.from).length - 1;
    if (hits !== 1) {
      stale++;
      console.log(`  STALE     ${m.id}: the text to replace appears ${hits} times in ${m.file} (update the mutant)`);
      continue;
    }
    fs.writeFileSync(file, src.replace(m.from, () => m.to));
    const r = runIn(dir);
    const out = (r.stdout || '') + (r.stderr || '');
    if (r.status === 0) {
      survived++;
      console.log(`  SURVIVED  ${m.id}: ${m.why}`);
    } else {
      killed++;
      const first = out.split('\n').find((l) => /FAIL|Error/.test(l)) || '(non-zero exit)';
      const why = out.split('\n').find((l) => /property broken|differs/.test(l));
      console.log(`  caught    ${m.id}: ${m.why}\n            ${first.trim()}${why ? ' / ' + why.trim() : ''}`);
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
console.log(`\n${killed} caught, ${survived} survived, ${stale} stale`);
process.exit(survived || stale ? 1 : 0);
