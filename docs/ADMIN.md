# Admin reference

## CLI

```bash
npm run admin -- help
npm run admin -- product create|list|default|lock|unlock|pubkey
npm run admin -- policy create|list|delete
npm run admin -- mint --policy <name> [--product id] [--email e]
npm run admin -- list | machines <key> | release <key> <hwid> | seats <key> <N> | features <key> a,b
npm run admin -- ban <key> | unban <key> | reset-hwid <key> | delete <key> | logs
npm run admin -- offline <key> <hwid> [--days N]          # signed offline license file
npm run admin -- seal --text "..." | rotate-secret | measure <client.exe>
npm run web      # web admin on 127.0.0.1:8788 (localhost only)
```

## HTTP admin API

Off by default.

Start the server with `KEYSTAMP_ADMIN_API=1` to let your own backend manage keys (for example,
mint a key when a payment succeeds). Every call needs `Authorization: Bearer <admin token>`
(from `keys/admin_token.txt`). Only enable it behind HTTPS.

```
GET    /v1/admin/products
GET    /v1/admin/products/<id>/policies
POST   /v1/admin/products/<id>/policies    {"name":"pro","kind":"subscription","days":365,"max_machines":2,"features":["export"]}
GET    /v1/admin/products/<id>/keys
POST   /v1/admin/products/<id>/keys        {"policy":"pro","email":"a@example.com"}   (or plan/days/max_machines/...)
POST   /v1/admin/keys/<key>/offline        {"hwid":"...","days":30}   -> signed offline license file
GET    /v1/admin/keys/<key>
POST   /v1/admin/keys/<key>/ban | unban | reset-machines | extend {"days":30} | release {"hwid":"..."}
DELETE /v1/admin/keys/<key>
```

`extend` answers 409 for a key that never expires: adding days would give it an end date.

## Project layout

```
src/config.js        settings (KEYSTAMP_* environment variables)
src/db.js            SQLite: products, keys, machines (seats), sessions, logs
src/crypto.js        per-product Ed25519 signing, sealed blobs, C header output
src/server.js        HTTP API: /v1/products/<id>/..., legacy /api/..., /v1/admin/...
src/admin-token.js   the admin token for the HTTP admin API (and first-time web admin setup)
src/webadmin-auth.js web admin sign-in: scrypt password, sessions, CSRF, lockout, TOTP 2FA
src/offline.js       signed offline license files
src/addon.js         loads the Keystamp Pro add-on when it is installed
bin/                 admin CLI, web admin
sdk/                 client SDKs (js, python, go, csharp, cpp) and `npm run snippet`
examples/unity/      drop-in Unity license screen
scripts/             npm run demo and its helpers
docs/                quickstart, protocol spec, billing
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
