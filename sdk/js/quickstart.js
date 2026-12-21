// Keystamp quickstart (Node 18+). Run:  node quickstart.js
// First run asks for the license key (or reads KEYSTAMP_LICENSE_KEY). It is never taken from the
// command line, where other users of the computer could see it in the process list.
// `npm run snippet -- --lang js` prints this file with your server and public key filled in.
const { Keystamp, LicenseError } = require('./index.js'); // or require('keystamp-client')

const ks = new Keystamp({
  server: 'https://licenses.example.com',
  product: 'myapp',
  publicKey: 'PASTE-YOUR-PUBLIC-KEY',
  appName: 'My App', // names the folder the license is remembered in
});

function ask(question) {
  const rl = require('node:readline').createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => rl.question(question, (a) => { rl.close(); resolve(a.trim()); }));
}

async function main() {
  let lic;
  try {
    const typed = process.env.KEYSTAMP_LICENSE_KEY || (ks.savedKey ? '' : await ask('License key: '));
    lic = typed ? await ks.activate(typed) // a key was entered: check it and remember it
                : await ks.check();        // later starts: the saved key, works offline too
  } catch (e) {
    if (!(e instanceof LicenseError)) throw e;
    console.log(e.userMessage);  // e.g. "That license key wasn't recognised. Check it for typos."
    process.exit(1);
  }

  console.log(`Licensed: ${lic.plan} (${lic.kind})${lic.offline ? ', offline mode' : ''}`);
  if (lic.has('export')) console.log('Export is unlocked.');

  ks.on('revoked', (e) => { console.log(e.userMessage); process.exit(2); }); // banned, expired, offline too long
  process.on('SIGINT', async () => { await ks.close(); process.exit(0); });  // frees a floating seat
  if (process.env.KEYSTAMP_QUICKSTART_ONCE) await ks.close(); else setInterval(() => {}, 1 << 30); // your app runs here
}

main().catch((e) => { console.error(e); process.exit(1); });
