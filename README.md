<picture>
  <source media="(prefers-color-scheme: light)" srcset=".github/media/banner-light.webp">
  <img src=".github/media/banner-dark.webp" alt="Keystamp. Sell your app. Keep the keys." width="100%">
</picture>

<div align="center">
<br>

[![License: FCL-1.0-MIT](https://img.shields.io/badge/license-FCL--1.0--MIT-b8341a?style=flat&labelColor=1b1b1b)](LICENSE.md)
[![Node 20 or newer](https://img.shields.io/badge/node-20%2B-b8341a?style=flat&labelColor=1b1b1b)](package.json)
[![SQLite database](https://img.shields.io/badge/database-SQLite-b8341a?style=flat&labelColor=1b1b1b)](DEPLOY.md)
[![Runs on a Raspberry Pi](https://img.shields.io/badge/runs%20on-Raspberry%20Pi-b8341a?style=flat&labelColor=1b1b1b)](DEPLOY.md)

[Website](https://keystamp.dev) &nbsp;|&nbsp; [Try the demo](#try-the-demo) &nbsp;|&nbsp; [Quickstart](docs/QUICKSTART.md) &nbsp;|&nbsp; [Docs](https://keystamp.dev/docs) &nbsp;|&nbsp; [Keystamp Pro](#keystamp-pro)

</div>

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

You need Node 20 or newer.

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

The same setup, recorded start to finish:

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
- Taking over your keys and activated computers from Lemon Squeezy: an old app only needs a new base URL
  ([how](docs/IMPORT.md))

Keys can be managed from the web admin, the command line or an HTTP API (off by default). The commands and
endpoints are in [docs/ADMIN.md](docs/ADMIN.md).

![The web admin overview page](.github/media/admin-overview-dark.png)

Scroll past the last panel on the Overview and the menu slides away, leaving the background you chose and
a few key figures. The panel comes with two backgrounds, and you can use your own picture. The animated scene below is part of
Keystamp Pro.

![The open background view at the end of the overview](.github/media/admin-open-view-dark.png)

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

## Outgoing webhooks

Keystamp can POST a signed JSON event to your own HTTPS endpoint. Add one with
`npm run admin -- webhook add https://example.com/hook [--events key.created,trial.started]`
(or in the panel under Settings). The command line shows the signing secret (`whsec_...`) once; the panel can show it again.

Events: `key.created`, `key.updated`, `key.deleted`, `trial.started`, `product.created`, `release.published`.
The body is `{ id, type, created, data }`. A 2xx reply counts as delivered; anything else is retried after
1 minute, 5 minutes, 30 minutes, 2 hours and 12 hours, then marked failed. Deliveries are kept for 30 days.
Delivery is at least once: a reply lost in transit means the same event arrives again, so ignore an `id`
you have already handled.
URLs that resolve to loopback, private, link-local or cloud-metadata addresses are refused; set
`KEYSTAMP_WEBHOOKS_ALLOW_PRIVATE=1` to deliver inside your own network.

Check the `Keystamp-Signature: t=<unix>,v1=<hex>` header (HMAC-SHA256 of `t.body`) on the raw body:

```js
const crypto = require('node:crypto');
function verify(rawBody, header, secret, toleranceSec = 300) {
  const [, t, v1] = /^t=(\d+),v1=([0-9a-f]{64})(?:,|$)/.exec(header || '') || [];
  if (!t) return false;
  if (Math.abs(Date.now() / 1000 - Number(t)) > toleranceSec) return false;
  const want = crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  return crypto.timingSafeEqual(Buffer.from(v1), Buffer.from(want));
}
```

## Releases and update checks

Upload your app's builds and Keystamp tells running apps when a newer one exists, then hands the file only to keys that may have it.

```
npm run admin -- release add 1.4.0 --file ./app-1.4.0.zip --notes "Faster sync" [--branch beta] [--feature pro] --publish
npm run admin -- release list | publish|unpublish|delete <version> [--branch b]
```

The web panel has a Releases page with the same actions. Files are stored next to the database (0600), up to 512 MB each (`KEYSTAMP_RELEASE_MAX_MB`). A release stays hidden until you publish it. `--feature` limits it to keys with that feature flag.

- Update check: pass your app's `version` (and optional `branch`, default `stable`) to the client. When a newer published release exists, the signed license and heartbeat replies carry `update: { version, sha256, size, notes }`; the JS SDK exposes it as `license.update`. Versions look like `1.2.3` or `1.2.3-beta.1`.
- Download: `POST /v1/products/<id>/download` with `{ key, hwid, version?, branch? }` (latest on the branch if no version). The key must be valid and this machine activated on it. Compare the file's SHA-256 with `update.sha256` from the signed license or heartbeat reply, not with the download's own `x-sha256` header, which isn't signed.
- Publishing fires the `release.published` webhook.

## Team logins and API keys

The panel has one owner account. In Settings (or `npm run admin -- user add <name> --role support`) the owner can add more logins. A `support` user signs in with their name and can look up and export keys, reset or release machines, add notes, ban or unban, and view the logs and blocklist. Only the owner can lift a ban that came from a refund or chargeback. Everything else (minting, deleting, plans, settings, users, API keys, changing the blocklist) is refused by the server, and a disabled or deleted user is signed out at once. The owner leaves the user box blank. Every audit line says who did it (`by=<name>`).

The HTTP admin API takes the admin token or a named key: `npm run admin -- apikey create ci` (add `--read` for GET-only), `apikey list`, `apikey revoke <id>`. Use it as `Authorization: Bearer ksk_<id>_<secret>`. The key is shown once and only a hash is kept.

## Keystamp Pro

[Keystamp Pro](https://keystamp.dev/pricing) is a paid add-on, bought once, for selling keys:
Stripe and Polar payments, license emails, a customer portal, and customer, sales and alert pages
in the web admin. Apart from the animated background, the features
described above are in this repo and don't need it.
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
