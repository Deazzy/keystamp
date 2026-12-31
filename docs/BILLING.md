# Selling with Stripe

Keystamp can create, renew and revoke license keys automatically from Stripe payments. No code
needed on your side: you connect a Stripe webhook and put two labels on what you sell.

This is part of **Keystamp Pro**: install the Pro add-on and your Pro license first (see
DEPLOY.md, "Keystamp Pro"). Without them the webhook address answers 404 or 402.

## 1. Decide what you sell (policies)

```bash
npm run admin -- policy create pro-yearly --product myapp --kind subscription --days 365 --seats 2 --features export,sync
npm run admin -- policy create lifetime   --product myapp --kind perpetual --seats 3 --features export
```

## 2. Label the thing the customer buys

On the Stripe **Payment Link** (or the Checkout Session your site creates), add metadata:

| key                | value        |
|--------------------|--------------|
| `keystamp_product` | `myapp`      |
| `keystamp_policy`  | `pro-yearly` |

Set the **success URL** (after payment) to:

```
https://<your server>/portal/checkout?session_id={CHECKOUT_SESSION_ID}
```

Stripe fills in `{CHECKOUT_SESSION_ID}`; the page shows the buyer their new key.

## 3. Connect the webhook

Stripe Dashboard → Developers → Webhooks → **Add endpoint**:

- URL: `https://<your server>/v1/webhooks/stripe`
- Events: `checkout.session.completed`, `checkout.session.async_payment_succeeded`,
  `invoice.paid`, `invoice_payment.paid`, `customer.subscription.deleted`, `charge.refunded`,
  `charge.dispute.created`

Copy the endpoint's **signing secret** (`whsec_...`) and start the server with:

```bash
KEYSTAMP_STRIPE_WEBHOOK_SECRET=whsec_... npm start
```

## What happens

| Stripe event | Keystamp does |
|---|---|
| `checkout.session.completed` (paid) | mints a key from the policy, stores the buyer's email |
| `invoice.paid` | moves the key's expiry to the end of the paid period + 3 days grace |
| `invoice_payment.paid` | ties a subscription payment to its invoice, so a refund or chargeback of that payment finds the key (newer Stripe API versions only send this link here) |
| `customer.subscription.deleted` | the key expires now |
| `charge.refunded` (full refund) | the key is banned, for one-time and subscription payments alike; partial refunds do nothing |
| `charge.dispute.created` (chargeback) | the key is banned at once; a renewal does not lift it, so unban it yourself if you win |

**Safety:** every webhook is checked with Stripe's signature (HMAC-SHA256 with your secret) and
rejected if it's more than 5 minutes old, so nobody can fake a purchase. Stripe retries are
recognised by event id, so a retried event never creates a second key.

## Try it without a Stripe account

`npm run demo`, then in another terminal `npm run demo:buy`. It sends a correctly signed fake
`checkout.session.completed` to the demo server and prints the link to the "thanks for buying" page.

## Selling with Polar instead (Keystamp Pro)

Polar works the same way. On each Polar product add the metadata `keystamp_product` and
`keystamp_policy`, and set the checkout's success URL to
`https://<your server>/portal/checkout?checkout_id={CHECKOUT_ID}`.

In Polar, go to Settings > Webhooks and add the endpoint `https://<your server>/v1/webhooks/polar`
(format: Raw) with the events `order.paid`, `order.refunded`, `subscription.updated` and
`subscription.revoked`. Put its secret in `KEYSTAMP_POLAR_WEBHOOK_SECRET` and restart Keystamp.

A purchase mints a key, a renewal extends it, a full refund bans it and a revoked subscription
ends it, exactly as with Stripe.

## Emailing buyers their key (Keystamp Pro)

With key emails on, every buyer from Stripe or Polar also gets their key by email, so a buyer
who closes the thank-you page still has it. You need a free Resend or Postmark account with your
sending domain verified there. Then set:

```bash
KEYSTAMP_EMAIL_PROVIDER=resend          # or postmark
KEYSTAMP_EMAIL_API_KEY=re_...           # Resend API key, or Postmark server token
KEYSTAMP_EMAIL_FROM="PhotoFlow <licenses@yourdomain.com>"
KEYSTAMP_PUBLIC_URL=https://licenses.yourdomain.com   # optional: adds a portal link
```

Restart Keystamp, then use Settings > Key emails > Send a test in the admin panel.
