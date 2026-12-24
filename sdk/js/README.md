# Keystamp JavaScript SDK

Node 18+ (and Electron's main process), no dependencies. Copy `index.js` (and `index.d.ts` for
TypeScript) into your project, or `npm install ./sdk/js`.

```js
const { Keystamp, LicenseError } = require('./index.js');
const ks = new Keystamp({ server: 'https://licenses.example.com', product: 'myapp', publicKey: 'BASE64...', appName: 'My App' });

async function main() {
  let lic;
  try { lic = await ks.check(); }                     // the key saved last time; works offline for 7 days
  catch (e) { lic = await ks.activate(userTypedKey); } // first run. Throws LicenseError: show e.userMessage
  if (lic.has('export')) enableExport();
  ks.on('revoked', (e) => { showMessage(e.userMessage); quit(); }); // banned / expired / offline too long
  ks.on('change', (lic) => applyFeatures(lic.features));            // upgrade or downgrade mid-session
}
main();
// before quitting (SIGINT, Electron's before-quit; process.on('exit') is too late): await ks.close();
```

Options: `offlineGraceDays` (default 7, 0 = off), `heartbeat` (default true), `cacheDir`,
`machineId`, `timeoutMs`. Other calls: `ks.startTrial()`, `ks.deactivate()` (sign out / move to
another computer), `ks.savedKey`, `ks.license` (null once revoked).

If `ks.deactivate()` can't reach the server it throws and keeps the key: call it again later to free
the seat. With `offlineGraceDays: 0` a start always needs the server; a running session survives 3
lost checks in a row.

[quickstart.js](quickstart.js) is a complete program; `npm run snippet -- --lang js` prints it
with your details filled in. The low-level `LicenseClient` (one method per server call, offline
license files, `unseal`) is documented at the top of `index.js`.
