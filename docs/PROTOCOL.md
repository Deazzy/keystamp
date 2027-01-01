# Client protocol (v1)

Everything a client in any language needs to talk to the license server. The JavaScript SDK in
`sdk/js` is a working reference implementation of this page. There are ready-made SDKs for
JavaScript, Python, Go, C# and C++ ([docs/QUICKSTART.md](QUICKSTART.md)); you only need this page
for another language, or to check what an SDK does.

## What the client needs to ship with

- The server URL, e.g. `https://licenses.example.com`
- The product id, e.g. `myapp`
- The product's **32-byte Ed25519 public key** (from `admin product create` or `admin product pubkey`).
  Build it into the app. Do **not** download it at runtime: a fake server would just send its own.

## Signed envelopes

Every reply the client trusts looks like:

```json
{ "data": "<a JSON string>", "sig": "<base64 Ed25519 signature over the exact bytes of data>" }
```

1. Verify `sig` over the UTF-8 bytes of `data` with the product public key. If it fails, stop.
2. Only then `JSON.parse(data)`.
3. Check `t` (message type) and `product` match what you asked for.

Every answer from a client endpoint (init, license, heartbeat, deactivate, trial, offline) is
signed, refusals included; for `download`, see [Downloads](#downloads). Only transport-level errors
(bad JSON, a body over 8 KB, rate limit, unknown product) come back as `{ "error": "..." }` with an
HTTP error code and are **never** a reason to grant access. (`init` is the exception for bad JSON: it
answers as if no nonce was sent, so the nonce check fails.)

**Reserved machine ids.** `ls:` followed by a UUID (in any capitals) belongs to an activation made at the
[Lemon Squeezy-style addresses](#lemon-squeezy-style-addresses-unsigned) or imported from there. No signed endpoint accepts one as
`hwid`: the answer is a signed `bad_request`.

**Limits.** The server trims spaces around `key` and `hwid`, and keeps the first 256 characters of
`hwid` and the first 128 of `nonce`. Replies echo the shortened value, so stay within these or your
own checks will fail.

## Login: init, then license

### 1. `POST /v1/products/<id>/init`

Request: `{ "nonce": "<fresh random string, e.g. 32 random bytes base64>" }`

Signed data: `{ v:1, t:"init", product, success:true, sessionid, challenge, nonce, ts }`

Check: `nonce` equals the one you just generated.

### 2. `POST /v1/products/<id>/license`

Request: `{ "key": "...", "hwid": "<stable machine id>", "sessionid": "...", "challenge": "..." }`
(sessionid and challenge from step 1; a session works once and expires after 60 s)

Signed data on success:

```
{ v:1, t:"license", product, status:"ok", challenge, nonce, hwid, plan,
  expires,      // unix seconds, 0 = lifetime
  secret,       // base64 of the product's 32-byte secret K
  epoch,        // bumps every time K is rotated
  kind,         // perpetual | subscription | trial
  features,     // array of feature flags, e.g. ["export","sync"]
  seats, seats_used,   // machines allowed (0 = unlimited) / activated
  concurrent,   // floating limit: machines running at once (0 = no limit)
  hb_interval,
  meta,         // object with the seller's custom fields, {} if none
  update,       // only when a newer release exists, see Downloads
  ts }
```

On refusal: `{ v:1, t:"license", product, status:"fail", reason, challenge, ts }`

Check: `challenge` equals the one from init, `nonce` equals yours, `hwid` equals yours.

**Taking over an old activation (`replaces`).** The request may also carry `"replaces": "<uuid>"`, the `instance_id` of an
activation that was imported from Lemon Squeezy or made at the [Lemon Squeezy-style
addresses](#lemon-squeezy-style-addresses-unsigned). If that activation is on this key, this machine takes over its seat:

- It needs no free seat, even on a key over its limit. Every other check still applies, and a refusal leaves the old activation as it was.
- On success the old activation ends for good, in the same step. It doesn't count towards the 3 releases per 30 days.
- It is ignored when it isn't a UUID, when that activation isn't on this key, and when this machine is already on the
  key. So a retry with the same value is safe.
- When a new machine gets a normal seat although that activation isn't on the key, the id still counts as ended, so a later
  import doesn't add it as a second computer.
- It is refused (`blocked`) when the seller blocked that activation.
- The reply is the same with or without it. It works whether the unsigned addresses are on or off. `/api/license` ignores it.

Send it only with the first login that moves the machine, and keep the old id until that login has succeeded.

**Reasons:** `invalid_key`, `banned`, `expired`, `hwid_mismatch` (1-machine key already used on
another machine), `seat_limit` (multi-machine key is full), `concurrent_limit` (floating key: too
many machines running right now), `ip_limit` (used from too many addresses), `blocked` (this machine
or address is on the seller's blocklist), `bad_session`, `bad_request`, `locked`.

`bad_session` says nothing about the key: the session expired, was already used, or the server no
longer has it. Start again from init, and never delete a cached license because of it.

## Heartbeat: `POST /v1/products/<id>/heartbeat`

Every `hb_interval` seconds (default 180) while the app runs.

Request: `{ "key": "...", "hwid": "...", "nonce": "<fresh random>", "proof": "<optional>" }`

Signed data: `{ v:1, t:"heartbeat", product, status:"ok"|"fail", nonce, hwid, kid, plan, expires, secret, epoch, kind, features, meta, update, reason, ts }`

On success the reply names what it approved: `hwid` is the machine id that was checked and `kid` is
the first 32 hex characters of `SHA-256(license key)`, with the key spelled as the client sent it and the spaces
around it trimmed. (Capitals don't matter to the server, which finds the key either way.) A client must refuse the reply (`replay`) if
either is present and differs from what it sent, so nobody can swap in another machine's approval
while keeping the nonce. Servers before 2026-12 don't send them; their absence is allowed.

Feature flags can change between heartbeats (an upgrade, a downgrade), so apply the latest list.
Floating keys also fail with `not_activated` (this machine deactivated: log in again) or
`concurrent_limit` (its slot was taken after it stopped checking in). With the
[integrity proof](#integrity-proof-optional-windows-pe-only) on, a wrong proof fails with `tampered`.

Check `nonce`. On `status:"fail"` shut the licensed features down. On network errors, allow a few
missed beats before giving up so a brief outage doesn't kill the app.

## Deactivate: `POST /v1/products/<id>/deactivate`

Request: `{ "key", "hwid", "nonce" }`. Signed data: `{ v:1, t:"deactivate", product, status, reason, nonce, ts }`.

Floating keys: frees this machine's "running" slot (call it when the app exits). Node-locked keys:
removes the machine so the seat can be used elsewhere; limited to 3 per key per 30 days
(`release_limit`) so a shared key can't hop between endless machines. A machine that holds a
still-valid offline license file can't give its seat back until the file expires (`offline_active`).

## Trial: `POST /v1/products/<id>/trial`

Request: `{ "hwid", "nonce" }`. Signed reply
`data` = `{ v, t:"trial", product, hwid, nonce, status, reason?, key, expires, existing, ts }`.
Check `nonce` and `hwid` match what you sent, and `status == "ok"`; then activate that key
normally. One trial per machine per product: asking again returns the same key, so reinstalling
doesn't restart the clock. Needs a policy of kind `trial` on the product (`no_trial` otherwise).
`trial_limit` means this address started too many trials in the last 24 hours.

## Offline license files

`POST /v1/products/<id>/offline` with `{ "key", "hwid", "nonce" }` activates the machine and returns a
file (or the admin makes one with `admin offline <key> <hwid>`):

```json
{ "format": "keystamp-license-v1", "data": "<JSON string>", "sig": "<base64 Ed25519>" }
```

`data` = `{ v:1, t:"offline", product, key, hwid, plan, kind, features, meta, expires, issued, valid_until }`.

To check it with no network: verify `sig` over `data` with the product public key, then check
`t == "offline"`, `product`, `hwid == this machine`, and `valid_until > now`. Only keys whose policy
sets `offline_days` can request one, and floating keys (`max_concurrent > 0`) never can
(`offline_not_allowed` otherwise). `valid_until` never goes past the key's own expiry. Reconnect before `valid_until` to get a fresh file.

A refusal is a signed envelope too, with `data` =
`{ v, t:"offline_refused", product, hwid, nonce, status:"fail", reason, ts }`. Its own type means
it can never be mistaken for a license file; check the `nonce` before showing the `reason`.

## Downloads

To ask for updates, add `version` (your app's version, like `1.2.3` or `1.2.3-beta.1`) and optionally
`branch` (default `stable`) to the license and heartbeat requests. When a newer published release
exists that this key may have, the signed reply carries `update: { version, sha256, size, notes }`.

`POST /v1/products/<id>/download` with `{ "key", "hwid", "nonce", "version", "branch" }` (the last two
optional; without `version` you get the newest on the branch) returns the file itself. The machine
must be activated on the key. The file and its `x-sha256` header are **not** signed: compare the
file's SHA-256 with `update.sha256` from the signed reply before you use it.

A refusal has HTTP status 403, 404 or 429 and the body `{ "error": "<reason>", "data": "...", "sig": "..." }`,
where `data` = `{ v, t:"download_refused", product, status:"fail", reason, hwid, nonce, ts }`. `error` is
unsigned and only there for older clients; verify `sig`, `nonce` and `hwid`, then use `reason`. Besides
the reasons above it can be `not_activated`, `no_release`, `feature_required` (the key lacks the
release's feature flag) or `download_limit` (20 files per key per day). Older servers send `error` only.

## Sealed blobs (optional)

`admin seal --product <id> --text "..."` encrypts a small blob under the product secret K. The
app ships the blob and can only open it after a successful license reply hands it K:

```
keystream block i = SHA256( K || nonce || LE32(i) )      (32 bytes per block)
plaintext         = ciphertext XOR keystream
valid if            SHA256( MAGIC || K || nonce || plaintext ) == tag
MAGIC             = "KEYSTAMP-SEAL-v1"   (products upgraded from a pre-products install keep their original constant)
```

## Integrity proof (optional, Windows PE only)

If `admin measure <client.exe> --custom-client` was run for the product, heartbeats must include
`proof = base64( SHA256( K || SHA256(.text section bytes) || nonce ) )`.

The client computes this about itself, and K is released to every licensed client, so the proof is
self-reporting: a modified client that knows the original hash can still produce it. It catches
casual patching, not a determined attacker with a valid key.

**Only measure an app whose own client code sends the proof.** None of the Keystamp SDKs can send a
correct one. Once a product is measured, every heartbeat without a correct proof is refused with `tampered`,
which ends the session. `admin measure --off [--product id]` turns the check off again from the next
heartbeat, without a restart.

## Recommended client behaviour

What the SDKs' high-level `Keystamp` type does. Not required by the server, but a new client should
behave the same way so that a key works the same across a vendor's apps.

**Machine id.** `hex(SHA-256("keystamp:" + product_id + ":" + raw))`, first 32 characters, where
`raw` is the OS install id: Windows `HKLM\SOFTWARE\Microsoft\Cryptography\MachineGuid` (64-bit
view), macOS `IOPlatformUUID` (`ioreg -rd1 -c IOPlatformExpertDevice`), Linux `/etc/machine-id`
(or `/var/lib/dbus/machine-id`). If none can be read, generate 16 random bytes once and keep them in
the cache folder as `machine-id`.

**Cache file.** `<cache dir>/keystamp-<product_id>.json` holding `{ "key": "...", "envelope":
{ "data": "...", "sig": "..." } }`, where `envelope` is the last successful `/license` reply exactly
as received. Default cache dir: `%LOCALAPPDATA%\<app>` on Windows,
`~/Library/Application Support/<app>` on macOS, `$XDG_CONFIG_HOME/<app>` (else `~/.config/<app>`)
elsewhere.

**Starting up.** Call init + license with the saved key. If that fails because the server can't be
reached (network error, a reply that isn't a signed envelope, or HTTP 429), fall back to the
cached envelope: verify its signature, check `t == "license"`, `product`, `status == "ok"` and
`hwid == this machine`, refuse if `ts` is more than a day in the future (`clock`) or `expires` has
passed, and accept it until `ts + grace` (default 7 days; `grace_expired` after that). On `bad_session`
do one fresh init + license at once; if that also gives `bad_session`, treat it like a server that
can't be reached. A definite
refusal (any signed `status: "fail"` except `bad_session`, or `bad_signature`) deletes the cached envelope, so a banned
key never gets offline grace.

**While running.** Heartbeat every `hb_interval` seconds. If the last full login (init + license) was
more than a day ago, or the app is running from its cache, do a full login instead and save the new
envelope, so the offline grace always counts from recently. When a heartbeat's `expires`, `plan` or
`features` differ from the last full login (a renewal, an upgrade), do a full login right away, so the
cached copy is current. A refusal ends the session. A network failure is tolerated while the cached
envelope is within its grace. If the approval could not be cached (grace 0, a folder that can't be
written), 3 lost beats in a row are tolerated and the 4th ends the session.

**Errors.** Report the server's `reason` code as-is, plus `no_key`, `offline`, `grace_expired`,
`clock`, `bad_signature`, `bad_response` and `replay` from the client side.

## Legacy routes

`POST /api/init`, `/api/license`, `/api/heartbeat` serve the **default product** and reply
without the `product`, `kind`, `features`, `seats`, `seats_used`, `concurrent`, `hb_interval`, `meta` and
`update` fields (nor `hwid` and `kid` on a heartbeat), exactly like the original single-app protocol.
New clients should use the `/v1/products/<id>/...` routes.

## Lemon Squeezy-style addresses (unsigned)

**Not part of the signed protocol above.** These replies have no signature, no nonce and no secret K, so someone can fake
them, just like at Lemon Squeezy. They exist so that an app written for Lemon Squeezy's License API only needs a new base
URL ([IMPORT.md](IMPORT.md)). Don't use them for a new client.

They are off until the seller switches them on for a product (`admin ls-api <product> on`). Until then, and for an unknown
product, the answer is a plain 404 `{ "error": "not found" }`.

| `POST /ls/<product>/v1/licenses/...` | Fields | Result field |
|---|---|---|
| `activate` | `license_key`, `instance_name` | `activated` |
| `validate` | `license_key`, optional `instance_id` | `valid` |
| `deactivate` | `license_key`, `instance_id` | `deactivated` |

The body is a form (`application/x-www-form-urlencoded`) or JSON, up to 8 KB. Browsers may call the addresses from any site (CORS).

```
{ "activated": true, "error": null,
  "license_key": { id, status, key, activation_limit, activation_usage, created_at, expires_at },
  "instance":    { id, name, created_at },
  "meta":        { store_id, order_id, order_item_id, product_id, product_name, variant_id, variant_name,
                   customer_id, customer_name, customer_email } }
```

- `status` is `inactive`, `active` (one or more activations), `expired` or `disabled`.
- `activation_limit` is `null` for no limit. `activation_usage` counts every computer on the key, those using the signed protocol too.
- `instance`: `activate` sends it only on success. `validate` always sends it, `null` without an `instance_id` or when it isn't found.
  `deactivate` never sends it.
- `meta`: an id that isn't known is 0. `customer_name` and `customer_email` are empty if the seller hides them.
- Dates look like `2021-01-24T14:15:07.000000Z`. `expires_at` is `null` for a key that never expires.

| Case | HTTP | `error` |
|---|---|---|
| Success | 200 | `null` |
| A required field is missing | 422 | `license_key is required.`, `instance_name is required.` or `instance_id is required.` |
| No such key in this product | 404 | `license_key not found.` |
| That activation isn't on this key | 404 | `instance_id not found.` |
| Banned key, locked product or server, blocked address or activation, floating key | 400 | `This license key is disabled.` |
| Expired key | 400 | `This license key is expired.` |
| No free seat (`activate`) | 400 | `This license key has reached the activation limit.` |
| Used from too many addresses | 400 | `activate`: the activation limit text. `validate`: the disabled text. `deactivate` doesn't check this. |

When a field is missing or the key isn't found, `license_key` and `meta` are `null`. Transport-level errors have only an
`error` field: 400 for JSON that can't be read, 405 for another method, 429 `slow down` for too many requests.

Each `activate` makes a new activation with its own id and takes a seat, on the same limit as the signed protocol. `validate`
without an `instance_id` takes none. `deactivate` ends the activation for good, and isn't limited to 3 per 30 days.
