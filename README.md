# Keystamp

Keystamp is a license server for desktop apps, plugins and anything else you sell with a license
key. You host it yourself. Your app asks it "can this key run on this machine?" and gets back a
signed yes or no.

It's one Node process with a SQLite database, it can serve several apps at once, and it runs fine
on a Raspberry Pi. There are client SDKs for [JavaScript](sdk/js), [Python](sdk/python),
[Go](sdk/go), [C#](sdk/csharp) (including [Unity](examples/unity)) and [C++](sdk/cpp).

![Banning a key in the web admin. The running app closes at its next check.](.github/media/license-flow.gif)

*Banning a key while the app is running. The app closes at its next check.*

## Try the demo

You need Node 18 or newer.

```bash
git clone https://github.com/Deazzy/keystamp.git && cd keystamp
npm install
npm run demo
```

This starts a server and the web admin with a made-up app and some sample keys, and prints what to
open. `npm run demo:app` runs a small client against it. Everything is stored in `demo-data/`, so
it won't touch a real install.

## Setup

Create a product (your app), a policy (a plan you sell), and a key:

```bash
npm run admin -- product create myapp --name "My App"
npm run admin -- policy create pro --product myapp --kind subscription --days 365 --seats 2 --features export,sync
npm run admin -- mint --product myapp --policy pro --email customer@example.com
```

Start the server and the web admin, each in its own terminal:

```bash
npm start        # license server, http://localhost:8787
npm run web      # web admin, http://127.0.0.1:8788
```

The first time you open the web admin it asks for the token in `keys/admin_token.txt`, then has
you set a password.

Generate client code with your server address and public key filled in:

```bash
npm run snippet -- --lang js --product myapp --out sdk/js/myapp.js   # or python, go, csharp, cpp, unity
```

The part that goes in your app is short:

```js
const ks = new Keystamp({ server: 'https://licenses.example.com', product: 'myapp', publicKey: '<base64>', appName: 'My App' });

let lic;
try { lic = await ks.check(); }                         // uses the saved key
catch (e) { lic = await ks.activate(askUserForKey()); } // first run
if (lic.has('export')) enableExport();
ks.on('revoked', (e) => { showMessage(e.userMessage); quit(); });
```

The same setup, recorded start to finish ([MP4](.github/media/setup-walkthrough.mp4)):

![Terminal recording of the setup, from git clone to the first license check](.github/media/setup-walkthrough.gif)

[docs/QUICKSTART.md](docs/QUICKSTART.md) covers each SDK, the error messages and what to check
before you ship. [DEPLOY.md](DEPLOY.md) covers putting the server online with Tailscale Funnel or
Cloudflare Tunnel, running it as a service, and backups.

**Back up `keys/` and `data/`.** If you lose an app's signing key, every copy of that app you've
shipped stops trusting your server. If you lose the database, you lose the licenses.

## What it supports

- Perpetual, subscription and trial keys
- A limit on how many machines a key works on, or on how many can run at the same time
- Feature flags per key
- Free trials without a sign-up, one per machine
- Offline use: 7 days by default after a successful check, or a signed license file for machines
  that never go online
- Banning a key, locking one app, or locking the whole server

Keys can be managed from the web admin, the command line or an HTTP API. The commands and
endpoints are in [docs/ADMIN.md](docs/ADMIN.md).

![The web admin overview page](.github/media/admin-overview-dark.png)

![The keys page in the web admin](.github/media/admin-keys-dark.png)

## How the check works

The app sends a random nonce and gets back a signed one-time challenge. It then sends the key, a
machine id and the challenge. The server checks the key and signs its answer with that app's
Ed25519 private key, and the app verifies it with the public key it was built with. A fake server
can't produce a valid signature, and an old recorded answer won't match the new nonce.

While the app is open it repeats a smaller check every few minutes, which is how a ban reaches an
app that's already running.

This won't stop someone determined enough to patch the check out of your binary. It does stop
fake servers and replayed answers, and it limits how far a shared key gets.

The wire format is in [docs/PROTOCOL.md](docs/PROTOCOL.md) if you want to write your own client.

## Keystamp Pro

[Keystamp Pro](https://keystamp.dev/pricing) is a paid add-on, bought once, for selling keys:
Stripe and Polar payments, license emails, a customer portal, and customer, sales and alert pages
in the web admin. Everything described above is in this repo and doesn't need it.
[How to install it](DEPLOY.md#keystamp-pro).

## Tests

```bash
npm test
```

The tests use a temporary database and temporary keys. The Python, Go, C# and C++ SDK tests are
skipped if you don't have those toolchains installed.

## Security

Please email hello@keystamp.dev about security problems instead of opening an issue.

## License

[FCL-1.0-MIT](LICENSE.md). You can use, host and modify it, but you can't offer it as a competing
commercial product or service. Each release becomes MIT two years after it's published.
