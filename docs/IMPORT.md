# Bringing your keys from Lemon Squeezy

Keystamp can take over the license keys your customers already have. Each key keeps its exact text,
its limit on computers, its end date, the customer's email and its activated computers. Nobody needs a new key.

Your old app can keep its license code too: Keystamp answers at addresses that work like Lemon Squeezy's License API,
so only the base URL changes. Your customers need an app update either way, because the version they have asks
Lemon Squeezy, and its license API stops with the rest on March 31, 2027.

Do it in this order:

1. [Import](#1-import-the-keys-and-their-activations) the keys and their activations.
2. [Switch the addresses on](#2-switch-the-addresses-on) and check them with `curl`.
3. [Change the base URL](#3-change-the-base-url-in-your-app), import once more with `--update`, and only then release the update.
4. [Import again regularly](#4-import-again-until-the-shutdown) until the shutdown.

Released too early, the update asks a server that doesn't know the key or the computer yet, and your app may lock.

## 1. Import the keys and their activations

[Back up `keys/` and `data/`](../DEPLOY.md) first. Then create an API key in Lemon Squeezy (Settings, API;
with test mode off, because a test mode key only sees test keys) and run this on your server. `read -rs`
keeps the key off the screen and out of your shell's history.

```bash
npm run admin -- product create myapp --name "My App"               # only if this product isn't in Keystamp yet
read -rs LEMONSQUEEZY_API_KEY && export LEMONSQUEEZY_API_KEY
npm run admin -- import --lemon-squeezy --product myapp --dry-run   # only checks and counts
npm run admin -- import --lemon-squeezy --product myapp             # imports
```

If your store sells several products, the command lists their numbers and stops. Add
`--from-product <number>` and import them one at a time, each into its own Keystamp product. The command counts
the keys it leaves out.

| At Lemon Squeezy | In Keystamp |
|---|---|
| Activation limit | The number of computers. No limit stays no limit. |
| Expiry date | The same date. None means the key never expires. |
| Disabled | Banned |
| Expired | Expired |
| Activated computers | Copied with their `instance_id` and name. Each one takes a seat, even if the key is over its limit. |
| Order, product, variant and customer | Copied for the replies in step 2. The variant is the one that was ordered. |

**Subscriptions:** Lemon Squeezy ends these keys when the subscription ends, and its API may give no expiry date until
then. Such a key would never expire in Keystamp, and a later import won't shorten it. The dry run counts the keys without
an end date. If some belong to subscriptions, import those [from a file](#from-a-file-or-another-service) with the end of
the paid period as `expires_at`, and use the file for renewals in step 4 as well. A CSV file brings no activated computers, so
run the import from Lemon Squeezy with `--update` right after it: that adds them, and keeps your end dates.

To give every imported key features or offline files as well, add `--policy <name>`. The limit and the
end date still come from Lemon Squeezy. A policy only applies to keys that are new here. Two kinds don't suit an old app:

- **A machine timeout** (`--machine-timeout`) frees the seat of a computer Keystamp hasn't seen for that many days. For an
  imported activation the days count from the import, and start again with each `--update` until the computer first
  reaches Keystamp. After that, only checks that send its `instance_id` count. A computer that was dropped gets
  "instance_id not found." and may lock. While Lemon Squeezy still has the activation, `--update` brings it back.
- **A floating policy** (a limit on computers running at once) doesn't work with the addresses in step 2: they answer
  that the key is disabled.

It is all or nothing. If one key can't be read safely, the command says which and why, and imports none.
No emails or webhooks are sent.

## 2. Switch the addresses on

They are off until you switch them on, for each product:

```bash
npm run admin -- ls-api myapp on
```

The web admin has the same switch. The replies carry the buyer's name and email, as at Lemon Squeezy, so anyone who has a
key can read them. If your app doesn't use them, add `--hide-buyer` and both stay empty.

Check it with one of your own keys. Without an `instance_id` this takes no seat:

```bash
curl -X POST https://your-server/ls/myapp/v1/licenses/validate \
  -H "Accept: application/json" \
  -d "license_key=38b1460a-5104-4067-a91d-77b872934d51"
```

- `"valid":true`: it works. If your app checks `store_id`, `product_id` or `variant_id`, compare those under `meta`.
- `{"error":"not found"}`: the addresses are off, or the product id in the address is wrong.
- `"license_key not found."`: this key isn't in this product. Import it first.

**These replies are not signed, just like at Lemon Squeezy, so someone can fake them.** Move your app to a
[Keystamp SDK](#5-move-to-a-keystamp-sdk) when you can.

## 3. Change the base URL in your app

| Before | After |
|---|---|
| `https://api.lemonsqueezy.com` | `https://your-server/ls/myapp` |

The rest stays: `/v1/licenses/activate`, `/validate` and `/deactivate`, the fields you send, and the `instance_id` your
app saved. A computer that was imported keeps working without activating again.

- Check that the full address still has `/ls/myapp` in it. Some URL functions drop it when the next part starts with `/`.
- Send the fields as a normal form (`application/x-www-form-urlencoded`) or JSON. Multipart forms aren't read.
- If you use a library with Lemon Squeezy's address built in, send the three requests yourself.
- Each product has its own address. If you sell several apps, each one needs its own.

Try the new version on a computer that was activated at Lemon Squeezy before the import. Then import with `--update`
(step 4) **right before you release it**.

## 4. Import again until the shutdown

Until a customer has the update, their app still activates at Lemon Squeezy. **A computer activated there after your last
import is unknown here: it gets "instance_id not found." after the update, and your app may lock.** A key sold there
after your last import isn't here either. So run this regularly until the shutdown on March 31, 2027, and again right
before each release:

```bash
npm run admin -- import --lemon-squeezy --product myapp --update
```

What `--update` does with activated computers:

- **Adds** the ones that are new at Lemon Squeezy.
- **Fills in** the order, product, variant and customer details if they are missing here or have changed there.
- **Removes** the ones that are gone at Lemon Squeezy, but only if they never reached Keystamp. A computer that has
  used your server stays, and so does one that was activated here.
- **Never brings back** one that ended here: deactivated by your app, released, or removed when you reset the key's machines. That
  computer has to activate again. The only ones that come back are those dropped by a machine timeout, and those of a key you
  deleted here. (An older Keystamp version doesn't keep this record: if you ever go back to one, a computer freed there can come back.)

`--update` also copies later end dates, higher limits and keys you disabled there. It never lifts a ban you made in
Keystamp, and never shortens a key: if Lemon Squeezy has an earlier end date or a lower limit, the command lists the
key and you decide. If Lemon Squeezy has no end date but Keystamp does, yours is kept and the key is listed. To make
such keys never expire, add `--lifetime`, or change a single key in the panel. A key you unbanned in Keystamp is
listed too, not banned again. A key you deleted in Keystamp comes back with the next import, so ban it instead.
Without `--update`, keys that are already here are left alone and only counted, their activated computers too. When you
are done, delete the API key in Lemon Squeezy.

**Refunds and disputes** at Lemon Squeezy after the import need a look from you:

- **Refunded:** Lemon Squeezy ends the key, but the key still works in Keystamp. `--update` only lists it with the
  keys that have an earlier end date there. Ban it in the panel.
- **Disputed:** Lemon Squeezy disables the key, and `--update` bans it here. If you win, Lemon Squeezy turns the key back
  on but Keystamp doesn't, and the command doesn't list it. Unban it in the panel.

## 5. Move to a Keystamp SDK

A [Keystamp SDK](QUICKSTART.md) checks a signature on every reply, so nobody can fake one, and your app keeps working
offline for 7 days at a time (`offlineGraceDays`). You can do this in a later update, or skip step 3 and do it at once.

The SDK uses its own machine id, so to Keystamp it is a new computer, while the old activation still holds a seat. Pass
the old `instance_id` as `replaces`, and the computer takes over that seat, even on a key that is full. On its first
start, the new version should send what the old version saved, so customers don't have to look for their key:

```js
async function getLicense() {
  try { return await ks.check(); }                    // Keystamp already knows this computer
  catch (e) {
    const old = e.reason === 'no_key' && readOldSaved(); // your own code: { key, instanceId }, or null
    if (!old) throw e;                                // show e.userMessage and ask for a key: ks.activate(typedKey)
    const lic = await ks.activate(old.key, { replaces: old.instanceId });
    if (ks.savedKey) deleteOldSaved();                // only once the new key is on disk: the next start needs one of them
    return lic;
  }
}
```

| SDK | The call |
|---|---|
| JavaScript | `await ks.activate(key, { replaces: instanceId })` |
| Python | `ks.activate(key, replaces=instance_id)` |
| Go | `ks.ActivateReplacing(key, instanceID)` |
| C# | `await ks.ActivateReplacingAsync(key, instanceId)` |
| C++ | `ks.activateReplacing(key, instanceId)` |

- **Keep the old saved data until the call has succeeded and the SDK has saved the key** (`savedKey` isn't empty). If it couldn't,
  for example in a folder it may not write to, the next start needs the old data again. The SDK doesn't save the `instance_id`.
- **A retry is safe.** If the answer got lost on the way, the computer already has its seat, and the same call just succeeds.
- **If the key is refused**, for example because it expired or you blocked the old activation, the old activation stays as it was.
- **If Keystamp doesn't have that activation**, the computer needs a free seat like any new one. Import with `--update`
  (step 4) before you release this version too. An import after that won't add the old activation, so the computer never holds two seats.
- **Update your Keystamp server before you release this version.** An older server ignores `replaces`: a full key is refused,
  and with a free seat the computer holds two.
- **Afterwards the old `instance_id` is gone for good**, and no import brings it back. An older version of your app on the same
  computer gets "instance_id not found."

This works with the addresses from step 2 on or off. The first start needs the internet once. Customers may type their key
in capitals or small letters. Both work.

`ls-api` shows when each product's addresses were last used. Leave them on while older versions still need them.

## Before you switch off the old checkout

- **Old copies of your app** keep asking Lemon Squeezy until the customer updates. Lemon Squeezy shuts down on
  March 31, 2027, its license API included, so ship the update well before that, and find out now what the old version
  does when it gets no answer. Do your last import just before the shutdown: afterwards there is nothing left to import from.
- **Subscriptions** end on the date that was imported, if there was one (see step 1). A renewal at Lemon
  Squeezy doesn't change its key, so there is no new date for `--update` to copy: import your file again with the new
  dates and `--update`, or extend the key in the panel. Once Lemon Squeezy is gone, a customer who subscribes again through Stripe or Polar gets a new key, or you can extend the old one in the panel.

## How the addresses differ from Lemon Squeezy

They follow Lemon Squeezy's public documentation. **They have not been tested with a real Lemon Squeezy account**, so
try your own app against them before you release it. The [protocol page](PROTOCOL.md#lemon-squeezy-style-addresses-unsigned) has every case.

Good to know:

- **Not signed.** Anyone who can redirect your app's traffic can fake a "yes", as at Lemon Squeezy.
- **`validate` without an `instance_id` takes no seat**, as at Lemon Squeezy. An app that only does that can't stop a shared
  key: it has to activate each computer and send its `instance_id`.
- **"This license key is disabled."** is also the answer for a product you locked, a blocked address or activation, and a
  floating key. Lemon Squeezy has no words for these.
- **"This license key's subscription is not active."** is never sent. Keystamp only looks at the key's end date and bans.
- **Numbers it doesn't know are 0**, such as the order of a key you made in Keystamp. Those keys use the store, product
  and variant of your newest imported key. If your app checks those numbers, test it with such a key too.
- **The product name and the variant come from the order.** Lemon Squeezy shows a subscription's current ones, so after a
  plan change they can differ.
- **30 requests a minute** for each internet address, unless you change it. Lemon Squeezy allows 60.
  **If your own website checks the keys, all your customers share its address.** Set `KEYSTAMP_RATE_MAX` well above your
  busiest minute, such as `KEYSTAMP_RATE_MAX=600`, and restart the server. Over the limit, the answer is 429 and no key is checked.

Not clear from Lemon Squeezy's documentation:

- The error text for a missing field. It gives only the code, 422. Keystamp sends "license_key is required.", for example.
- The rest of the reply when a key isn't found. Keystamp sends `license_key` and `meta` as `null`.
- The date format. The API pages show `2021-01-24T14:15:07.000000Z` and the guide shows `2021-03-25 11:10:18`.
  Keystamp sends the first.
- A malformed `instance_id`. Keystamp answers 404 "instance_id not found.", not 422.
- The status after the last computer is deactivated. The API page shows `inactive`, as Keystamp sends, and the guide `active`.
- The limit of an unlimited key. Keystamp sends `null`. Lemon Squeezy's own key list may also say 0.
- Which error wins when several apply, what `instance` holds when `validate` refuses, and the reply to too many requests (Keystamp: 429).

## From a file, or another service

`import <file>` reads the same data as JSON (the replies of Lemon Squeezy's
[license key API](https://docs.lemonsqueezy.com/api/license-keys/list-all-license-keys)) or as a CSV file with a
header line. Two columns for the same thing, such as `expires` and `expires_at`, are refused:

```csv
key,status,activation_limit,expires_at,email
38b1460a-5104-4067-a91d-77b872934d51,active,3,2027-12-31,jo@example.com
```

A CSV file can't hold activated computers. To bring them from a file, save every page of these three lists as JSON and
put all the replies in one list, `[ {...}, {...} ]`:

- [license keys](https://docs.lemonsqueezy.com/api/license-keys/list-all-license-keys)
- [order items](https://docs.lemonsqueezy.com/api/order-items/list-all-order-items), for the variant
- [license key instances](https://docs.lemonsqueezy.com/api/license-key-instances/list-all-license-key-instances), the activated computers

A page that is missing is noticed, and nothing is imported. If the file has no instances at all, Keystamp takes that as
"not known": it adds and removes no computers, even with `--update`. A computer that isn't imported gets
"instance_id not found." from the addresses in step 2.

For a CSV file:

- `key` is required: 12 to 200 characters without spaces, so that it can't be guessed.
- `status` is `active`, `inactive`, `expired` or `disabled`. Without it, keys count as active.
- `disabled` is `true` or `false`, if your file has that column. `true` bans the key.
- `activation_limit` 0 means unlimited. If it's missing or empty, choose a limit with `--seats <N>`.
- `expires_at` is a date such as `2027-12-31`. Empty means never. If the column is missing, add `--lifetime`.
