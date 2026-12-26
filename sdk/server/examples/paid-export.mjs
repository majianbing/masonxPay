import { createServer } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { GatewayNode } from '@gateway/server';

const product = { amount: 375, currency: 'USD', idempotencyKey: 'sales-export:shop-7:2026-11' };

function exportSales() {
  const rows = [['tea', 200], ['coffee', 550], ['tea', 125]];
  const totals = new Map();
  for (const [item, cents] of rows) totals.set(item, (totals.get(item) ?? 0) + cents);
  return 'item,cents\n' + [...totals].sort().map(row => row.join(',')).join('\n') + '\n';
}

// One synthetic account buys a monthly export. The runner supplies its session and TEST credentials.
export function createApp({ baseUrl, secretKey, signingSecret, merchantId, directory, buyer, onVerified, onJob }) {
  const gateway = new GatewayNode(secretKey, { baseUrl });
  const db = new DatabaseSync(join(directory, 'exports.sqlite'));
  db.exec(`CREATE TABLE IF NOT EXISTS exports (
    merchant_id TEXT NOT NULL, mode TEXT NOT NULL CHECK (mode = 'TEST'), order_key TEXT NOT NULL,
    payment_id TEXT NOT NULL, csv TEXT, PRIMARY KEY (merchant_id, mode, order_key)
  )`);
  const scope = [merchantId, product.idempotencyKey];
  const filter = "merchant_id = ? AND mode = 'TEST' AND order_key = ?";
  const find = db.prepare('SELECT payment_id, csv FROM exports WHERE ' + filter);
  const reserve = db.prepare(`INSERT INTO exports (merchant_id, mode, order_key, payment_id)
    VALUES (?, 'TEST', ?, ?) ON CONFLICT (merchant_id, mode, order_key) DO NOTHING`);
  const save = db.prepare('UPDATE exports SET csv = ? WHERE ' + filter + ' AND payment_id = ? AND csv IS NULL');

  async function order() {
    const existing = find.get(...scope);
    if (existing) return existing.payment_id;
    const intent = await gateway.paymentIntents.create(product);
    if (intent.mode !== 'TEST' || intent.merchantId !== merchantId ||
        intent.currency !== product.currency || intent.amount !== product.amount) {
      throw new Error('Unexpected payment terms');
    }
    reserve.run(...scope, intent.id);
    const saved = find.get(...scope);
    if (saved.payment_id !== intent.id) throw new Error('Conflicting payment');
    return saved.payment_id;
  }

  async function fulfill(req) {
    let intent;
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      intent = gateway.webhooks.verifyPaymentIntent(Buffer.concat(chunks),
        req.headers['x-gateway-signature'], signingSecret);
    } catch {
      return 400;
    }
    if (intent.merchantId !== merchantId || intent.mode !== 'TEST' || intent.status !== 'SUCCEEDED' ||
        intent.captureMethod !== 'AUTOMATIC' || intent.amount !== product.amount ||
        intent.currency !== product.currency) return 422;

    db.exec('BEGIN IMMEDIATE');
    try {
      const row = find.get(...scope);
      if (!row || row.payment_id !== intent.id) {
        db.exec('ROLLBACK');
        return 422;
      }
      onVerified();
      if (row.csv === null) {
        onJob();
        save.run(exportSales(), ...scope, intent.id);
      }
      db.exec('COMMIT');
      return 204;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  const server = createServer(async (req, res) => {
    try {
      if (req.method === 'POST' && req.url === '/webhook') return res.writeHead(await fulfill(req)).end();
      if (req.headers.authorization !== 'Bearer ' + buyer) return res.writeHead(403).end();
      if (req.method === 'POST' && req.url === '/order') {
        const paymentId = await order();
        return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ paymentId }));
      }
      if (req.method === 'GET' && req.url === '/report') {
        const csv = find.get(...scope)?.csv;
        if (csv == null) return res.writeHead(402).end();
        return res.writeHead(200, { 'content-type': 'text/csv', 'cache-control': 'no-store' }).end(csv);
      }
      res.writeHead(404).end();
    } catch {
      res.writeHead(503).end();
    }
  });
  server.on('close', () => db.close());
  return {
    server, amount: product.amount, currency: product.currency,
    expectedReport: 'item,cents\ncoffee,550\ntea,325\n',
  };
}
