'use strict';
// Runs every test/*-test.js, four at a time, each in its own process with its own temp folder.
// Prints a file's output in one piece when it finishes, and exits 1 if any file failed.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const files = fs.readdirSync(__dirname).filter((f) => f.endsWith('-test.js')).sort();
const queue = [...files], failed = [];

async function worker() {
  for (let f = queue.shift(); f; f = queue.shift()) {
    const out = [];
    const code = await new Promise((resolve) => {
      const c = spawn(process.execPath, [path.join(__dirname, f)], { stdio: ['ignore', 'pipe', 'pipe'] });
      c.stdout.on('data', (d) => out.push(d));
      c.stderr.on('data', (d) => out.push(d));
      c.on('close', resolve); // null when a signal ended it, which counts as a failure
    });
    if (code !== 0) failed.push(f);
    process.stdout.write(`\n=== ${f}${code === 0 ? '' : '  FAILED'}\n${Buffer.concat(out)}`);
  }
}

void Promise.all([worker(), worker(), worker(), worker()]).then(() => {
  console.log(`\n${files.length - failed.length} of ${files.length} test files passed${failed.length ? '. Failed: ' + failed.join(', ') : ''}`);
  process.exitCode = failed.length || !files.length ? 1 : 0;
});
