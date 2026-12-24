#!/usr/bin/env node
'use strict';
// Simulates what Stripe sends after a customer pays, signed exactly like Stripe signs it, so you
// can see a key get issued automatically. (The demo server uses a fake webhook secret.)
//   npm run demo:buy                  -> buys "pro-yearly"
//   npm run demo:buy -- lifetime      -> one-time purchase of "lifetime"
const crypto = require('node:crypto');
const PORT = process.env.PORT || '8787';
const policy = process.argv[2] || 'pro-yearly';
const sub = policy !== 'lifetime';
const id = 'cs_demo_' + crypto.randomBytes(6).toString('hex');
const evt = {
  id: 'evt_demo_' + crypto.randomBytes(6).toString('hex'),
  type: 'checkout.session.completed',
  data: { object: {
    id, object: 'checkout.session', mode: sub ? 'subscription' : 'payment', payment_status: 'paid',
    subscription: sub ? 'sub_demo_' + crypto.randomBytes(4).toString('hex') : null,
    payment_intent: sub ? null : 'pi_demo_' + crypto.randomBytes(4).toString('hex'),
    amount_total: policy === 'lifetime' ? 29_900 : 14_900, currency: 'usd',
    customer_details: { email: process.argv[3] || 'new.customer@example.com' },
    metadata: { keystamp_product: 'photoflow', keystamp_policy: policy },
  } },
};
const raw = JSON.stringify(evt);
const t = Math.floor(Date.now() / 1000);
const sig = crypto.createHmac('sha256', 'whsec_demo_only_not_secret').update(`${t}.${raw}`).digest('hex');
fetch(`http://localhost:${PORT}/v1/webhooks/stripe`, {
  method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': `t=${t},v1=${sig}` }, body: raw,
}).then(async (r) => {
  if (!r.ok) {
    console.error(`The purchase was refused (HTTP ${r.status}): ${await r.text()}`);
    if (r.status === 404 || r.status === 402) console.error('Stripe purchases need the Keystamp Pro add-on and a Pro license.');
    process.exitCode = 1;
    return;
  }
  const j = await r.json();
  console.log('Webhook result:', j.result);
  console.log(`\nThe customer would land on:  http://localhost:${PORT}/portal/checkout?session_id=${id}`);
}).catch((e) => console.error('Is the demo running? (npm run demo)', e.message));
