import test from 'node:test';
import assert from 'node:assert/strict';
import { GatewayNode, GatewayError } from '../dist/index.js';
import { payment, secret, signature } from './fixtures.mjs';

const { webhooks, paymentIntents } = new GatewayNode('');
const raw = Buffer.from(JSON.stringify({ ...payment, description: 'Résumé' }));

test('payment callbacks retain the original UUID, currency and minor units alongside a public reference', () => {
  const id = 'e187a408-2673-4139-8076-57470446ea9f';
  const body = Buffer.from(JSON.stringify({ ...payment, id, externalId: 'pi_example', amount: 425 }));
  const result = webhooks.verifyPaymentIntent(body, signature(body), secret);
  assert.deepEqual(result, { ...payment, id, amount: 425, currency: 'USD' });
});

test('the verifier preserves the signed currency casing of payment-link intents', () => {
  const body = JSON.stringify({ ...payment, currency: 'usd' });
  assert.equal(webhooks.verifyPaymentIntent(body, signature(body), secret).currency, 'usd');
});

test('a signed intent reaches the success handler without an event envelope', () => {
  const signed = signature(raw);
  const intent = webhooks.verifyPaymentIntent(raw, signed, secret);
  assert.deepEqual(intent, payment);
  assert.equal(webhooks.verify(raw.toString(), signed, secret).description, 'Résumé');
});

test('rejects stale, future, changed or malformed requests before fulfillment', () => {
  const signed = signature(raw);
  for (const header of [undefined, '', signed + 'xx', signed + ',t=1', signature(raw, -310),
    signature(raw, 310), signature('different')]) {
    assert.throws(() => webhooks.verifyPaymentIntent(raw, header, secret), GatewayError);
  }
  assert.throws(() => webhooks.verify(raw, signed, ''), GatewayError);
  assert.throws(() => webhooks.verify('{', signature('{'), secret), GatewayError);
});

test('signed non-payment resources and malformed payment fields cannot trigger the handler', () => {
  for (const data of [null, { eventType: 'payment_intent.succeeded', payload: payment },
    { ...payment, amount: 0 }, { ...payment, currency: '' }, { ...payment, status: 'NOT_PAID' },
    { ...payment, merchantId: undefined }, { ...payment, mode: 'UNSET' },
    { ...payment, captureMethod: undefined, paymentIntentId: payment.id }]) {
    const body = JSON.stringify(data);
    assert.throws(() => webhooks.verifyPaymentIntent(body, signature(body), secret), GatewayError);
  }
});

test('missing and blank idempotency keys fail before sending a request', async t => {
  const network = t.mock.method(globalThis, 'fetch', () => { throw new Error('unexpected request'); });
  for (const idempotencyKey of [undefined, '  ']) {
    await assert.rejects(paymentIntents.create({ amount: 1, currency: 'USD', idempotencyKey }),
      /stable idempotencyKey/);
  }
  assert.equal(network.mock.callCount(), 0);
});
