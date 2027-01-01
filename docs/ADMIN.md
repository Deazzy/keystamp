# Admin reference

## CLI

```bash
npm run admin -- help
npm run admin -- product create|list|default|lock|unlock|pubkey
npm run admin -- policy create|list|delete
npm run admin -- mint --policy <name> [--product id] [--email e]
npm run admin -- import --lemon-squeezy [--dry-run] | import <file>   # keys from another service, see IMPORT.md
npm run admin -- ls-api                                   # Lemon Squeezy-style addresses: on or off, buyer details, last used
npm run admin -- ls-api <product> on|off [--hide-buyer | --show-buyer]   # see below
npm run admin -- list | machines <key> | release <key> <hwid> | seats <key> <N> | features <key> a,b
npm run admin -- ban <key> | unban <key> | reset-hwid <key> | delete <key> | logs
npm run admin -- offline <key> <hwid> [--days N]          # signed offline license file
npm run admin -- seal --text "..." | rotate-secret [--product id]
npm run admin -- measure <client.exe> --custom-client | measure --off   # integrity proof, see below
npm run admin -- release add <version> --file <path> [--publish] | release list
npm run admin -- release publish|unpublish|delete <version> [--branch b]
npm run admin -- webhook add <https-url> [--events a,b] | webhook list | webhook remove|test <id>
npm run admin -- user add <name> [--role support] | user list | user remove|disable|enable|password <name>
npm run admin -- apikey create <name> [--read] | apikey list | apikey revoke <id>
npm run admin -- block add hwid|ip <value> [--note "..."] | block remove hwid|ip <value> | block list
npm run admin -- genkeys [--force]   # legacy: --force replaces the default product's keys and breaks its builds
npm run web      # web admin on 127.0.0.1:8788 (localhost only)
```

Flags are `--name value` or `--name=value`. A flag the command doesn't have, a missing value or an extra
argument is an error, and nothing is changed. Webhook events from a command are sent by the running server
or web admin, usually within a minute; only `webhook test` sends at once.

### Lemon Squeezy-style addresses (`ls-api`)

`ls-api <product> on` lets an app written for Lemon Squeezy's License API use your server at `/ls/<product>`: only its
base URL changes. It is off by default. `--hide-buyer` leaves the buyer's name and email out of the replies, and
`--show-buyer` puts them back. The web admin has the same switch, for the owner only. Every change is in the log as `admin_ls_api`.

**These replies are not signed, just like at Lemon Squeezy, so someone can fake them.** Move your app to a Keystamp SDK
when you can. [IMPORT.md](IMPORT.md) has the steps.

### Integrity proof (`measure`)

`measure` makes the server refuse every heartbeat that lacks a correct integrity proof (`tampered`). **None of
the Keystamp SDKs can send one**, so measuring an app built with them cuts off all its customers at their next
heartbeat. Use it only if your own client code sends the proof (see `PROTOCOL.md`), and say so with `--custom-client`.

To turn it off again, run `npm run admin -- measure --off --product <id>`. Heartbeats pass again at once, without
a restart. If `KEYSTAMP_TEXT_HASH` (or the old `UNITY_TEXT_HASH`) is set for a single-app install, it overrides this:
unset it and restart the server.

## HTTP admin API

Off by default.

Start the server with `KEYSTAMP_ADMIN_API=1` to let your own backend manage keys (for example,
mint a key when a payment succeeds). Every call needs `Authorization: Bearer <token>`: the
admin token (from `keys/admin_token.txt`) or a named key from `apikey create` (`--read` keys can only GET).
Only enable it behind HTTPS.

```
GET    /v1/admin/products
GET    /v1/admin/products/<id>/policies
POST   /v1/admin/products/<id>/policies    {"name":"pro","kind":"subscription","days":365,"max_machines":2,"features":["export"]}
GET    /v1/admin/products/<id>/keys
POST   /v1/admin/products/<id>/keys        {"policy":"pro","email":"a@example.com"}   (or plan/days/max_machines/...)
POST   /v1/admin/keys/<key>/offline        {"hwid":"...","days":30}   -> signed offline license file
GET    /v1/admin/keys/<key>
POST   /v1/admin/keys/<key>/ban | unban | reset-machines | extend {"days":30} | release {"hwid":"..."}
POST   /v1/admin/keys/<key>/ips {"ips":3} | metadata {"metadata":{"tier":"gold"}}
DELETE /v1/admin/keys/<key>
GET    /v1/admin/blocklist
POST   /v1/admin/blocklist                 {"kind":"hwid","value":"...","note":"..."}   (kind: hwid or ip)
DELETE /v1/admin/blocklist/<kind>/<value>
```

`extend` answers 409 for a key that never expires: adding days would give it an end date.

## Project layout

```
src/config.js        settings (KEYSTAMP_* environment variables)
src/db.js            SQLite: products, keys, machines (seats), sessions, logs
src/crypto.js        per-product Ed25519 signing, sealed blobs, C header output
src/server.js        HTTP API: /v1/products/<id>/..., /ls/<id>/..., legacy /api/..., /v1/admin/...
src/licensing.js     the license rules (valid, expired, seats), without touching the database
src/admin-ops.js     key actions shared by the panel, the CLI and the HTTP admin API
src/team.js          extra panel logins, roles and API keys
src/actor.js         who is acting, for the audit log
src/client-ip.js     the real address behind a tunnel or proxy
src/webhooks.js      outgoing webhooks: queue, signing, retries
src/releases.js      release files, update checks, downloads
src/admin-token.js   the admin token for the HTTP admin API (and first-time web admin setup)
src/webadmin-auth.js web admin sign-in: scrypt password, sessions, CSRF, lockout, TOTP 2FA
src/offline.js       signed offline license files
src/import-keys.js   bringing keys from another service
src/ls-api.js        the Lemon Squeezy-style addresses: requests and unsigned replies
src/ls-store.js      their data: old activations, ids and names, the switch per product
src/addon.js         loads the Keystamp Pro add-on when it is installed
src/pro.js           checks the Keystamp Pro license file
bin/                 admin CLI, web admin
sdk/                 client SDKs (js, python, go, csharp, cpp) and `npm run snippet`
examples/unity/      drop-in Unity license screen
examples/juce/       audio plugin with a license screen
scripts/             npm run demo and its helpers
docs/                quickstart, protocol spec, billing, importing keys
test/                npm test (throwaway database and keys)
keys/                SECRET: each app's signing keys (keys/<id>/). Never ship, always back up
data/                the database
```

`keys/` and `data/` are gitignored. **Back them up.** Losing an app's keys invalidates every build
of that app; losing the database loses every license.

## Upgrading from a single-app install

Installs that predate products are upgraded automatically on first start: the existing keys in
`keys/` become the default product, and the original `/api/init`, `/api/license` and
`/api/heartbeat` routes keep answering for it exactly as before.
