import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { GatewayNode } from '../dist/index.js';

export function matchesPurchase(payment, purchase) {
  return payment.id === purchase.id && payment.merchantId === purchase.merchantId
    && payment.mode === 'TEST' && payment.amount === purchase.amount
    && payment.currency === purchase.currency && payment.captureMethod === 'AUTOMATIC'
    && payment.status === 'SUCCEEDED';
}

// This disposable fixture serves exactly one pre-bound TEST purchase per directory.
// A synchronous handler serializes deliveries within the one report process.
export function reportServer({ purchase, directory, signingSecret, buyer }) {
  const { webhooks } = new GatewayNode('');
  const result = join(directory, 'result');
  return createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/report') {
      if (req.headers.authorization !== 'Bearer ' + buyer) return res.writeHead(403).end();
      if (!existsSync(result)) return res.writeHead(404).end();
      return res.writeHead(200).end(readFileSync(result));
    }
    if (req.method !== 'POST' || req.url !== '/webhook') return res.writeHead(404).end();

    let payment;
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      payment = webhooks.verifyPaymentIntent(Buffer.concat(chunks),
        req.headers['x-gateway-signature'], signingSecret);
    } catch {
      return res.writeHead(400).end();
    }
    if (!matchesPurchase(payment, purchase)) return res.writeHead(422).end();
    appendFileSync(join(directory, 'callbacks'), 'verified\n');
    if (!existsSync(result)) {
      // Count executions separately from the final result so overwrites cannot hide a second job.
      appendFileSync(join(directory, 'jobs'), 'started\n');
      writeFileSync(result, JSON.stringify({ report: randomUUID(), sales: 42 }), { flag: 'wx' });
    }
    res.writeHead(204).end();
  });
}
