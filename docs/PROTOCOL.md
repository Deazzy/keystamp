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
signed, refusals included. Only transport-level errors (bad JSON, rate limit, unknown product)
come back as `{ "error": "..." }` with an
HTTP error code and are **never** a reason to grant access.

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
  hb_interval, ts }
```

On refusal: `{ v:1, t:"license", product, status:"fail", reason, challenge, ts }`

Check: `challenge` equals the one from init, `nonce` equals yours, `hwid` equals yours.

**Reasons:** `invalid_key`, `banned`, `expired`, `hwid_mismatch` (1-machine key already used on
another machine), `seat_limit` (multi-machine key is full), `concurrent_limit` (floating key: too
many machines running right now), `bad_session`, `bad_request`, `locked`.

## Heartbeat: `POST /v1/products/<id>/heartbeat`

Every `hb_interval` seconds (default 180) while the app runs.

Request: `{ "key": "...", "hwid": "...", "nonce": "<fresh random>", "proof": "<optional>" }`

Signed data: `{ v:1, t:"heartbeat", product, status:"ok"|"fail", nonce, hwid, kid, plan, expires, secret, epoch, kind, features, reason, ts }`

On success the reply names what it approved: `hwid` is the machine id that was checked and `kid` is
the first 32 hex characters of `SHA-256(license key)`. A client must refuse the reply (`replay`) if
either is present and differs from what it sent, so nobody can swap in another machine's approval
while keeping the nonce. Servers before 2026-12 don't send them; their absence is allowed.

Feature flags can change between heartbeats (an upgrade, a downgrade), so apply the latest list.
Floating keys also fail with `not_activated` (this machine deactivated: log in again) or
`concurrent_limit` (its slot was taken after it stopped checking in).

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

## Offline license files

`POST /v1/products/<id>/offline` with `{ "key", "hwid", "nonce" }` activates the machine and returns a
file (or the admin makes one with `admin offline <key> <hwid>`):

```json
{ "format": "keystamp-license-v1", "data": "<JSON string>", "sig": "<base64 Ed25519>" }
```

`data` = `{ v:1, t:"offline", product, key, hwid, plan, kind, features, expires, issued, valid_until }`.

To check it with no network: verify `sig` over `data` with the product public key, then check
`t == "offline"`, `product`, `hwid == this machine`, and `valid_until > now`. Only keys whose policy
sets `offline_days` can request one, and floating keys (`max_concurrent > 0`) never can
(`offline_not_allowed` otherwise). `valid_until` never goes past the key's own expiry. Reconnect before `valid_until` to get a fresh file.

A refusal is a signed envelope too, with `data` =
`{ v, t:"offline_refused", product, hwid, nonce, status:"fail", reason, ts }`. Its own type means
it can never be mistaken for a license file; check the `nonce` before showing the `reason`.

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

If `admin measure <client.exe>` was run for the product, heartbeats must include
`proof = base64( SHA256( K || SHA256(.text section bytes) || nonce ) )`.

The client computes this about itself, and K is released to every licensed client, so the proof is
self-reporting: a modified client that knows the original hash can still produce it. It catches
casual patching, not a determined attacker with a valid key.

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
passed, and accept it until `ts + grace` (default 7 days; `grace_expired` after that). A definite
refusal (any signed `status: "fail"`, or `bad_signature`) deletes the cached envelope, so a banned
key never gets offline grace.

**While running.** Heartbeat every `hb_interval` seconds. If the cached envelope is more than a day
old, do a full init + license instead, and save the new envelope, so the offline grace always counts
from recently. A refusal ends the session; a network failure is tolerated while the cached envelope
is within its grace.

**Errors.** Report the server's `reason` code as-is, plus `no_key`, `offline`, `grace_expired`,
`clock`, `bad_signature`, `bad_response` and `replay` from the client side.

## Legacy routes

`POST /api/init`, `/api/license`, `/api/heartbeat` serve the **default product** and reply
without the `product`, `seats`, `seats_used` and `hb_interval` fields, exactly like the original single-app protocol.
New clients should use the `/v1/products/<id>/...` routes.
