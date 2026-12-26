# @gateway/server

Official Node.js / TypeScript SDK for the MasonXPay Gateway API.

**Server-side only** — requires your `sk_xxx` secret key. Never use this in a browser.
For browser-side card collection, see [`@gateway/browser`](../browser/README.md).

## Local installation

For a fast import and unit-test loop outside this checkout, use Node.js 22+ and npm. Run these commands from the repository root. They install a local tarball in a new temporary consumer directory and leave your application dependencies untouched.

```bash
(
  set -eu
  packed=$(./masonxpay sdk pack --json)
  tarball=$(node -p 'JSON.parse(process.argv[1]).tarball' "$packed")
  consumer=$(mktemp -d)
  cd "$consumer"
  printf '%s\n' '{"private":true}' > package.json
  npm install --offline --cache "$consumer/.npm" --ignore-scripts --no-audit --no-fund --no-save "$tarball"
  node --input-type=module -e "import { GatewayNode } from '@gateway/server'; console.log(typeof GatewayNode)"
  echo "$consumer"
)
```

The smoke check prints `function` and the consumer directory. It uses a writable npm cache in that directory. Copy your trusted app there to run its local tests. For an existing project, run `./masonxpay sdk pack --json` from the checkout and install the reported tarball in the project. The pack command builds the current source in temporary storage. When the SDK's development dependencies are missing it runs a locked npm install there, which may need network access. No npm publication, registry lookup for `@gateway/server` or Docker service is required.

## Quick start

To try an end-to-end checkout from this repository with Docker, run `./masonxpay verify paid-report --app sdk/server/examples/paid-export.mjs --json` from the repository root. The [example](examples/paid-export.mjs) uses the public SDK and disposable TEST credentials. See the [app adapter guide](sandbox/README.md#bring-your-own-app) for the interface.

```typescript
import { GatewayNode } from '@gateway/server';

const gateway = new GatewayNode('sk_test_YOUR_SECRET_KEY', {
  merchantId: 'YOUR_MERCHANT_ID',
  baseUrl: 'https://api.yourgateway.com', // default: http://localhost:8080
});
```

---

## Payment Intents

### Create

```typescript
const intent = await gateway.paymentIntents.create({
  amount: 4200,        // in cents
  currency: 'USD',
  idempotencyKey: 'order-abc-123',        // prevents duplicate charges on retry
  metadata: { orderId: 'order-abc-123' },
  successUrl: 'https://yourshop.com/thank-you',
  cancelUrl:  'https://yourshop.com/cancel',
});
// intent.status === 'REQUIRES_PAYMENT_METHOD'
// Use intent.externalId for merchant-facing URLs, logs, and follow-up calls when present.
```

### ID compatibility

Store `intent.id` (the UUID) with the merchant, mode and order for signed webhook matching. Use `intent.externalId ?? intent.id` for merchant-facing URLs and follow-up API calls. The public `pi_…` reference and the UUID identify the same payment.

### Confirm — with a raw provider token

For server-to-server flows where you already have a Stripe `pm_xxx` or Square nonce:

```typescript
const paymentId = intent.externalId ?? intent.id;

const result = await gateway.paymentIntents.confirm(paymentId, {
  paymentMethodId: 'pm_card_visa', // Stripe test token, real pm_xxx, or Square nonce
  paymentMethodType: 'card',       // optional, defaults to 'card'
});
// result.status === 'SUCCEEDED' | 'FAILED'
```

### Confirm — with a gateway token from the browser SDK

When [`@gateway/browser`](../browser/README.md) collects the card in your customer's browser,
it returns a short-lived `gw_tok_xxx`. Pass it directly — the gateway resolves routing
automatically using the connector that was already selected during tokenization:

```typescript
app.post('/pay', async (req) => {
  const { gatewayToken, amount, currency } = req.body;

  const intent = await gateway.paymentIntents.create({
    amount,
    currency,
    idempotencyKey: `order-${req.body.orderId}`,
  });

  const paymentId = intent.externalId ?? intent.id;

  const result = await gateway.paymentIntents.confirm(paymentId, {
    paymentMethodId: gatewayToken, // 'gw_tok_xxx' from the browser
  });

  res.json({ success: result.status === 'SUCCEEDED', intentId: result.externalId ?? result.id });
});
```

### Retrieve

```typescript
const intent = await gateway.paymentIntents.retrieve('pi_123456789');
```

### Cancel

```typescript
await gateway.paymentIntents.cancel(intent.externalId ?? intent.id);
```

---

## Refunds

```typescript
// Full refund
await gateway.paymentIntents.createRefund(intent.externalId ?? intent.id);

// Partial refund
await gateway.paymentIntents.createRefund(intent.externalId ?? intent.id, {
  amount: 1000,                  // cents
  reason: 'CUSTOMER_REQUEST',    // CUSTOMER_REQUEST | DUPLICATE | FRAUDULENT
});

// List refunds for an intent
const refunds = await gateway.paymentIntents.listRefunds(intent.externalId ?? intent.id);
```

---

## API Keys

```typescript
const pair = await gateway.apiKeys.create({ name: 'Production keys', mode: 'LIVE' });
// pair.secretKey.plaintext is returned only once — store it securely immediately
// pair.publishableKey is safe to embed in your frontend

const keys = await gateway.apiKeys.list();
await gateway.apiKeys.revoke(pair.secretKey.id);
```

---

## Webhook Endpoints

```typescript
// This merchant management endpoint requires a portal session with WEBHOOK permission.
const portal = new GatewayNode(merchantAccessToken, { merchantId, baseUrl });
const endpoint = await portal.webhookEndpoints.create({
  url: 'https://yourshop.com/webhooks/gateway',
  subscribedEvents: ['payment_intent.succeeded'],
});
// Store endpoint.signingSecret — you will need it to verify incoming requests
const endpointId = endpoint.externalId ?? endpoint.id;

await portal.webhookEndpoints.update(endpointId, {
  subscribedEvents: [
    'payment_intent.succeeded',
    'payment_intent.failed',
    'refund.succeeded',
  ],
});

await portal.webhookEndpoints.rotateSecret(endpointId);
await portal.webhookEndpoints.delete(endpointId);
```

---

## Webhook Verification

Payment-intent endpoints receive the signed **payment intent** as the body. Use the endpoint's signing secret, keep the raw bytes and register the raw middleware before any JSON parser. This example assumes an endpoint subscribed only to `payment_intent.succeeded`.

For a USD 4.25 order, `verifyPaymentIntent` returns the following fields after signature verification. The sample identifiers are synthetic.

```json
{
  "id": "e187a408-2673-4139-8076-57470446ea9f",
  "merchantId": "3567c91d-8254-466e-ba07-6056329077b6",
  "mode": "TEST",
  "amount": 425,
  "currency": "USD",
  "captureMethod": "AUTOMATIC",
  "status": "SUCCEEDED"
}
```

`payment.id` equals the UUID from `intent.id`. The typed verifier omits `externalId`. Amounts use integer minor units. For `paymentIntents.create`, a request with `usd` yields `USD` on the intent and callback. Payment links can retain lowercase currency codes. The SDK preserves the signed value. After verification, compare currency codes in the same case and match the stored order terms within the expected merchant and mode.

```typescript
import express from 'express';
import type { PaymentIntentWebhook } from '@gateway/server';

const app = express();
const signingSecret = process.env.GATEWAY_WEBHOOK_SECRET;
if (!signingSecret) throw new Error('Missing webhook configuration');

app.post('/webhooks/gateway', express.raw({ type: 'application/json' }), async (req, res) => {
  let payment: PaymentIntentWebhook;
  try {
    payment = gateway.webhooks.verifyPaymentIntent(
      req.body, req.get('x-gateway-signature') ?? '', signingSecret,
    );
  } catch {
    return res.sendStatus(400);
  }

  try {
    // Look up the pre-bound order in the expected merchant and mode.
    const order = await findOrderByPaymentId(expectedMerchantId, expectedMode, payment.id);
    if (!order || payment.merchantId !== order.merchantId || payment.mode !== order.mode ||
        payment.amount !== order.amount || payment.currency.toUpperCase() !== order.currency.toUpperCase() ||
        payment.status !== 'SUCCEEDED') {
      return res.sendStatus(422);
    }
    await fulfillOrderOnce(order); // durable, idempotent per order
    return res.sendStatus(204);
  } catch {
    return res.sendStatus(503);
  }
});
```

Supply your own scoped order lookup and fulfillment logic. The [local TEST example](sandbox/README.md) exercises signed delivery and replay.

### Migrating existing handlers

The gateway wire format is unchanged. The generic `webhooks.verify` still returns the parsed signed resource. Its TypeScript return type is now `unknown` because HTTP delivery omits the stored event envelope. Replace uses of `event.eventType` and `event.resourceId` for payment intents with `verifyPaymentIntent`, `payment.status` and `payment.id`. Other resource types need their own validation. A payment ID identifies a resource, not an individual delivery.

Payment intent creation now requires a nonblank `idempotencyKey` in both TypeScript and JavaScript. Derive it from the original order and reuse it on retries.

---

## Routing Rules

```typescript
const rule = await gateway.routingRules.create({
  targetProvider: 'STRIPE',
  priority: 1,
  weight: 80,               // receives 80% of matched traffic
  currencies: ['USD', 'CAD'],
  amountMax: 100000,        // only apply to amounts ≤ $1,000
});

await gateway.routingRules.update(rule.id, { weight: 60, enabled: false });
await gateway.routingRules.delete(rule.id);
```

---

## Logs

```typescript
const page = await gateway.logs.list({ page: 0, size: 20 });
// page.content, page.totalElements, page.totalPages
```

---

## Error handling

All methods throw `GatewayError` on non-2xx responses:

```typescript
import { GatewayError } from '@gateway/server';

try {
  await gateway.paymentIntents.confirm(id, { paymentMethodId: 'pm_card_chargeDeclined' });
} catch (err) {
  if (err instanceof GatewayError) {
    console.log(err.status); // HTTP status, e.g. 402
    console.log(err.detail); // human-readable message from the API
  }
}
```

---

## Building from source

```bash
cd sdk/server
npm install
npm run build   # TypeScript → dist/
npm run dev     # watch mode
```
