'use strict';
// A real swap with every SDK whose toolchain is here: the key has one seat, an old Lemon Squeezy
// activation holds it, and a small program activates with that activation's id.
const { dir, check, done } = require('./_tmpenv'); // must load first: throwaway DB + keys
const { randomUUID } = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { server } = require('../src/server');
const db = require('../src/db');
const store = require('../src/ls-store');
const kc = require('../src/crypto');

const sdk = (...p) => path.join(__dirname, '..', 'sdk', ...p);
const has = (cmd, args) => spawnSync(cmd, args, { encoding: 'utf8' }).status === 0;
function write(name, files) {
  const at = path.join(dir, 'swap-' + name);
  fs.mkdirSync(at);
  for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(at, f), text);
  return at;
}

// Each program gets <server> <public key> <license key> <cache folder> <old id> and prints "plan=<plan>" or the refusal.
const LANGS = {
  JavaScript() {
    const at = write('js', { 'app.js': `
const { Keystamp } = require(${JSON.stringify(sdk('js'))});
const [server, publicKey, key, cacheDir, replaces] = process.argv.slice(2);
new Keystamp({ server, product: 'swapapp', publicKey, cacheDir, heartbeat: false, machineId: 'NEW' }).activate(key, { replaces })
  .then((l) => console.log('plan=' + l.plan), (e) => console.log(e.reason));` });
    return [process.execPath, [path.join(at, 'app.js')]];
  },
  Python() {
    const python = ['python3', 'python', 'py'].find((p) => has(p, ['-c', 'import cryptography']));
    const at = python && write('py', { 'app.py': `
import sys
sys.path.insert(0, ${JSON.stringify(sdk('python'))})
from keystamp import Keystamp, LicenseError
server, pub, key, cache, old = sys.argv[1:]
try:
    print("plan=" + Keystamp(server, "swapapp", pub, cache_dir=cache, heartbeat=False, machine_id="NEW").activate(key, replaces=old).plan)
except LicenseError as e:
    print(e.reason)
` });
    return at && [python, [path.join(at, 'app.py')]];
  },
  Go() {
    if (!has('go', ['version'])) return null;
    const at = write('go', { 'go.mod': `module swap\n\ngo 1.21\n\nrequire github.com/keystamp/keystamp-go v0.0.0\n\nreplace github.com/keystamp/keystamp-go => ${JSON.stringify(sdk('go'))}\n`, 'main.go': `package main

import (
	"fmt"
	"os"

	keystamp "github.com/keystamp/keystamp-go"
)

func main() {
	a := os.Args
	ks, err := keystamp.NewKeystamp(keystamp.Options{Server: a[1], Product: "swapapp", PublicKey: a[2], CacheDir: a[4], MachineID: "NEW", NoHeartbeat: true})
	if err != nil {
		panic(err)
	}
	lic, err := ks.ActivateReplacing(a[3], a[5])
	if err != nil {
		fmt.Println(err.(*keystamp.LicenseError).Reason)
		return
	}
	fmt.Println("plan=" + lic.Plan)
}
` });
    return ['go', ['run', '.'], at];
  },
  'C#'() {
    if (!has('dotnet', ['--version'])) return null;
    const at = write('cs', { 'swap.csproj': `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup><OutputType>Exe</OutputType><TargetFramework>net8.0</TargetFramework><LangVersion>9.0</LangVersion><RollForward>Major</RollForward></PropertyGroup>
  <ItemGroup><Compile Include="${sdk('csharp', 'Keystamp.cs')}" /></ItemGroup>
</Project>`, 'Program.cs': `using System;
using System.Threading.Tasks;
using Keystamp;

static class Program
{
    static async Task Main(string[] a)
    {
        var ks = new KeystampClient(new Options { Server = a[0], Product = "swapapp", PublicKey = a[1], CacheDir = a[3], MachineId = "NEW", Heartbeat = false });
        try { Console.WriteLine("plan=" + (await ks.ActivateReplacingAsync(a[2], a[4])).Plan); }
        catch (LicenseException e) { Console.WriteLine(e.Reason); }
    }
}
` });
    return ['dotnet', ['run', '--project', at, '--']];
  },
  'C++'() {
    if (process.env.SDK_CPP_SELFTEST) return null; // built elsewhere with CMake: only the self-check is
    const at = write('cpp', { 'app.cpp': `#include ${JSON.stringify(sdk('cpp', 'keystamp.hpp'))}
#include <iostream>
int main(int, char** a) {
    keystamp::Options o;
    o.server = a[1]; o.product = "swapapp"; o.publicKey = a[2]; o.cacheDir = a[4]; o.machineId = "NEW"; o.heartbeat = false;
    keystamp::Keystamp ks(o);
    try { std::cout << "plan=" << ks.activateReplacing(a[3], a[5]).plan << std::endl; }
    catch (const keystamp::LicenseError& e) { std::cout << e.reason() << std::endl; }
}
` });
    const exe = require('./_cpp')(at, path.join(at, 'app.cpp'));
    return exe && [exe, []];
  },
};

const run = ([cmd, args, cwd], more) => new Promise((resolve) => {
  const ch = spawn(cmd, [...args, ...more], { cwd, env: { ...process.env, GOFLAGS: '-mod=mod' }, timeout: 180_000, killSignal: 'SIGKILL' });
  let out = '';
  ch.stdout.on('data', (d) => { out += d; });
  ch.stderr.on('data', (d) => { out += d; });
  ch.on('error', (e) => resolve(String(e)));
  ch.on('close', () => resolve(out.trim()));
});

(async () => {
  db.open();
  const P = db.createProduct({ id: 'swapapp' });
  const pub = kc.loadPublicRaw(P).toString('base64');
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  const base = `http://127.0.0.1:${server.address().port}`;
  // All built before the first one runs: a build blocks this process, and with it the server they talk to.
  const built = Object.entries(LANGS).map(([lang, build]) => [lang, build()]);
  await Promise.all(built.map(async ([lang, cmd]) => {
    if (!cmd) return console.log(`  skip  ${lang} SDK (toolchain not installed)`);
    const { key } = db.mintKey({ product: 'swapapp', plan: 'pro', maxMachines: 1 });
    const old = randomUUID();
    db.transaction(() => store.addActivation(key, { id: old }));
    const cache = path.join(dir, 'cache-' + encodeURIComponent(lang));
    const ids = () => db.machinesOf(key).map((m) => m.hwid).join();
    const test = (name, ok, out) => { if (!ok) console.log(out); check(`${lang}: ${name}`, ok); };
    const plain = await run(cmd, [base, pub, key, cache, '']);
    test('without the old id a full key is refused', plain.endsWith('hwid_mismatch') && ids() === 'ls:' + old, plain);
    const swapped = await run(cmd, [base, pub, key, cache, old]);
    test('with it, this computer takes over the seat', swapped.endsWith('plan=pro') && ids() === 'NEW', swapped);
    const again = await run(cmd, [base, pub, key, cache, old]);
    test('the same call again just works', again.endsWith('plan=pro') && ids() === 'NEW', again);
  }));
  server.close();
  server.closeAllConnections?.();
  done();
})().catch((e) => { console.error(e); process.exit(1); });
