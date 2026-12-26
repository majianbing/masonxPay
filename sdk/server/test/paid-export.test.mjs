import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createApp } from '../examples/paid-export.mjs';
import { checkFixture, emptyDenial } from '../sandbox/app-client.mjs';
import { assess } from '../sandbox/evidence.mjs';
import { payment, secret, signature } from './fixtures.mjs';

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}

test('a denial with a response body cannot pass the access check', async () => {
  assert.equal(await emptyDenial(new Response(null, { status: 403 }), 403), true);
  assert.equal(await emptyDenial(new Response('report', { status: 403 }), 403), false);
  assert.equal(await emptyDenial(new Response(null, { status: 200 }), 402), false);
  await assert.rejects(emptyDenial(new Response(null, { status: 503 }), 403), /unavailable/);
});

test('an app must specify a positive price, currency and expected content', () => {
  const fixture = { amount: 375, currency: 'USD', expectedReport: 'sales' };
  assert.equal(checkFixture(fixture), fixture);
  for (const patch of [{ amount: -1 }, { amount: 1.2 }, { currency: 'usd' }, { expectedReport: ' ' }]) {
    assert.throws(() => checkFixture({ ...fixture, ...patch }));
  }
  assert.equal(assess({ fulfilledBeforePayment: true }).outcome, 'fail');
});

test('paid export binds its own SDK order and persists fulfillment across a reopen', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'paid-export-'));
  const calls = [];
  const paid = { ...payment, id: randomUUID(), amount: 375 };
  const api = createServer(async (req, res) => {
    const data = [];
    for await (const chunk of req) data.push(chunk);
    calls.push({ path: req.url, body: JSON.parse(Buffer.concat(data).toString()) });
    res.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify({
      ...paid, status: 'REQUIRES_PAYMENT_METHOD',
    }));
  });
  let app;
  t.after(async () => {
    if (app?.server.listening) await new Promise(resolve => app.server.close(resolve));
    api.close();
    rmSync(directory, { recursive: true, force: true });
  });

  let jobs = 0;
  let callbacks = 0;
  const config = {
    baseUrl: await listen(api), secretKey: 'synthetic', merchantId: paid.merchantId,
    directory, buyer: 'customer', signingSecret: secret,
    onJob: () => jobs++, onVerified: () => callbacks++,
  };
  app = createApp(config);
  let url = await listen(app.server);
  const headers = { authorization: 'Bearer customer' };
  const order = () => fetch(url + '/order', { method: 'POST', headers });
  const report = () => fetch(url + '/report', { headers });
  function callback(change = {}, valid = true) {
    const body = JSON.stringify({ ...paid, ...change });
    return fetch(url + '/webhook', { method: 'POST', body,
      headers: { 'x-gateway-signature': valid ? signature(body) : '' } });
  }

  assert.equal((await fetch(url + '/order', { method: 'POST' })).status, 403);
  const other = await fetch(url + '/order', { method: 'POST', headers: { authorization: 'Bearer other' } });
  assert.equal(await emptyDenial(other, 403), true);
  assert.equal((await callback()).status, 422);
  assert.deepEqual(await (await order()).json(), { paymentId: paid.id });
  assert.equal((await report()).status, 402);
  assert.equal((await callback({}, false)).status, 400);
  for (const patch of [{ merchantId: 'other' }, { id: randomUUID() }, { amount: 2500 },
    { mode: 'LIVE' }, { currency: 'EUR' }, { status: 'PROCESSING' }, { captureMethod: 'MANUAL' }]) {
    assert.equal((await callback(patch)).status, 422);
  }
  assert.equal((await report()).status, 402);
  assert.equal(jobs, 0);
  assert.equal(callbacks, 0);
  const deliveries = await Promise.all([callback(), callback()]);
  assert.deepEqual(deliveries.map(response => response.status), [204, 204]);
  const csv = await (await report()).text();
  assert.equal(csv, 'item,cents\ncoffee,550\ntea,325\n');
  await new Promise(resolve => app.server.close(resolve));
  app = createApp(config);
  url = await listen(app.server);
  assert.equal((await (await order()).json()).paymentId, paid.id);
  assert.equal((await callback()).status, 204);
  assert.equal((await (await report()).text()), csv);
  assert.equal((await fetch(url + '/report')).status, 403);
  assert.equal(callbacks, 3);
  assert.equal(jobs, 1);
  assert.deepEqual(calls, [{ path: '/api/v1/payment-intents',
    body: { amount: 375, currency: 'USD', idempotencyKey: 'sales-export:shop-7:2026-11' } }]);
});
