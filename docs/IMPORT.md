# Bringing your keys from Lemon Squeezy

Keystamp can take over the license keys your customers already have. Each key keeps its exact text,
its limit on computers, its end date and the customer's email. Nobody needs a new key, but your app
needs an update so that it asks your server instead of Lemon Squeezy.

## 1. Import the keys

[Back up `keys/` and `data/`](../DEPLOY.md) first. Then create an API key in Lemon Squeezy (Settings, API)
and run this on your server. `read -rs` keeps the key off the screen and out of your shell's history.

```bash
read -rs LEMONSQUEEZY_API_KEY && export LEMONSQUEEZY_API_KEY
npm run admin -- import --lemon-squeezy --product myapp --dry-run   # only checks and counts
npm run admin -- import --lemon-squeezy --product myapp             # imports
```

If your store sells several products, the command lists their numbers and stops. Add
`--from-product <number>` and import them one at a time, each into its own Keystamp product.

| At Lemon Squeezy | In Keystamp |
|---|---|
| Activation limit | The number of computers. No limit stays no limit. |
| Expiry date | The same date. None means the key never expires. |
| Disabled | Banned |
| Expired | Expired |
| Activated computers | Not copied: Lemon Squeezy doesn't know Keystamp's machine IDs. Each computer takes a seat again the first time your updated app runs there. |

To give every imported key features or offline files as well, add `--policy <name>`. The limit and the
end date still come from Lemon Squeezy.

It is all or nothing. If one key can't be read safely, the command says which and why, and imports none.
No emails or webhooks are sent.

## 2. Update your app

Replace the Lemon Squeezy check with a [Keystamp SDK](QUICKSTART.md). On its first start, the new version
should send the key the old version saved, so customers don't have to look for it:

```js
async function getLicense() {
  try { return await ks.check(); }                    // Keystamp already knows this computer
  catch (e) {
    const old = e.reason === 'no_key' && readOldSavedKey(); // your own code reads the old key
    if (old) return ks.activate(old);
    throw e;                                          // show e.userMessage and ask for a key: ks.activate(typedKey)
  }
}
```

This start needs the internet once. Afterwards the app works offline for 7 days at a time, or longer if you
change `offlineGraceDays`.

Customers may type their key in capitals or small letters. Both work.

## 3. Repeat until everyone has moved

Keys you sell at Lemon Squeezy after the import aren't in Keystamp yet. Run the import again after new
sales, and once more after your last one:

```bash
npm run admin -- import --lemon-squeezy --product myapp --update
```

`--update` also copies later end dates, higher limits and keys you disabled there. It never lifts a ban you made
in Keystamp, and never shortens a key: if Lemon Squeezy has an earlier end date or a lower limit, the command
lists the key and you decide. Without it, keys that are already here are left alone and only counted. When you are done, delete the
API key in Lemon Squeezy.

## Before you switch off the old checkout

- **Old copies of your app** keep asking Lemon Squeezy until the customer updates. Payments stop there on
  March 31, 2027, so ship the update well before that, and find out now what the old version does when it gets no answer.
- **Subscriptions** end on the date that was imported. While Lemon Squeezy still renews them, `--update` moves
  the date. After that, a customer who subscribes again through Stripe or Polar gets a new key, or you can extend the old one in the panel.

## From a file, or another service

`import <file>` reads the same data as JSON (the replies of Lemon Squeezy's
[license key API](https://docs.lemonsqueezy.com/api/license-keys/list-all-license-keys)) or as a CSV file with a
header line:

```csv
key,status,activation_limit,expires_at,email
38b1460a-5104-4067-a91d-77b872934d51,active,3,2027-12-31,jo@example.com
```

- `key` is required: 12 to 200 characters without spaces, so that it can't be guessed.
- `status` is `active`, `inactive`, `expired` or `disabled`. Without it, keys count as active.
- `disabled` is `true` or `false`, if your file has that column. `true` bans the key.
- `activation_limit` 0 means unlimited. If it's missing or empty, choose a limit with `--seats <N>`.
- `expires_at` is a date such as `2027-12-31`. Empty means never. If the column is missing, add `--lifetime`.
