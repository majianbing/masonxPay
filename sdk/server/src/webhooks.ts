import { createHmac, timingSafeEqual } from 'crypto';
import { GatewayError } from './http';
import { PaymentIntentStatus, PaymentIntentWebhook } from './types';

const intentStatuses: readonly PaymentIntentStatus[] = [
  'REQUIRES_PAYMENT_METHOD', 'REQUIRES_CONFIRMATION', 'REQUIRES_ACTION', 'PROCESSING',
  'REQUIRES_CAPTURE', 'SUCCEEDED', 'CANCELED', 'FAILED',
];

function isPaymentIntent(value: unknown): value is PaymentIntentWebhook {
  if (!value || typeof value !== 'object') return false;
  const item = value as Partial<PaymentIntentWebhook>;
  return typeof item.id === 'string' && item.id.trim() !== ''
    && typeof item.merchantId === 'string' && item.merchantId.trim() !== ''
    && (item.mode === 'TEST' || item.mode === 'LIVE')
    && typeof item.amount === 'number' && Number.isSafeInteger(item.amount) && item.amount > 0
    && typeof item.currency === 'string' && item.currency.trim() !== ''
    && (item.captureMethod === 'AUTOMATIC' || item.captureMethod === 'MANUAL')
    && item.status !== undefined && intentStatuses.includes(item.status);
}

/**
 * Tolerance window for timestamp validation — 5 minutes.
 */
const TIMESTAMP_TOLERANCE_SECONDS = 5 * 60;

export class WebhooksResource {
  /** Returns the signed payment fields. Match id to the creation response's UUID, not externalId. */
  verifyPaymentIntent(
    payload: string | Buffer,
    signatureHeader: string,
    signingSecret: string,
  ): PaymentIntentWebhook {
    const payment = this.verify(payload, signatureHeader, signingSecret);
    if (!isPaymentIntent(payment)) {
      throw new GatewayError(400, 'Expected a payment intent webhook');
    }
    const { id, merchantId, mode, amount, currency, captureMethod, status } = payment;
    return { id, merchantId, mode, amount, currency, captureMethod, status };
  }

  /**
   * Verifies the `X-Gateway-Signature` header and returns the parsed event payload.
   *
   * Signature format:  t=<unix_timestamp>,v1=<hex(HMAC-SHA256(secret, "t=<ts>.<body>"))>
   *
   * @param payload       Raw request body (do NOT parse before passing)
   * @param signatureHeader  Value of the `X-Gateway-Signature` header
   * @param signingSecret    The endpoint's signing secret (e.g. "whsec_...")
   * @throws GatewayError if the signature is invalid or the timestamp is stale
   */
  verify(
    payload: string | Buffer,
    signatureHeader: string,
    signingSecret: string,
  ): unknown {
    if (!signingSecret?.trim()) {
      throw new GatewayError(400, 'Missing webhook signing secret');
    }
    const parts = this.parseHeader(signatureHeader);

    const nowSeconds = Math.floor(Date.now() / 1000);
    if (Math.abs(nowSeconds - parts.timestamp) > TIMESTAMP_TOLERANCE_SECONDS) {
      throw new GatewayError(400, 'Webhook timestamp too old or in the future');
    }

    const expected = createHmac('sha256', signingSecret)
      .update(`t=${parts.timestamp}.`)
      .update(payload)
      .digest();

    const receivedBuf = Buffer.from(parts.v1, 'hex');

    if (
      expected.length !== receivedBuf.length ||
      !timingSafeEqual(expected, receivedBuf)
    ) {
      throw new GatewayError(400, 'Webhook signature verification failed');
    }

    try {
      return JSON.parse(payload.toString());
    } catch {
      throw new GatewayError(400, 'Invalid webhook JSON');
    }
  }

  private parseHeader(header: string): { timestamp: number; v1: string } {
    const map = new Map<string, string>();
    if (typeof header !== 'string') throw new GatewayError(400, 'Missing webhook signature');
    for (const part of header.split(',')) {
      const idx = part.indexOf('=');
      if (idx === -1) continue;
      const key = part.slice(0, idx).trim();
      if (map.has(key)) throw new GatewayError(400, 'Duplicate webhook signature field');
      map.set(key, part.slice(idx + 1));
    }

    const t = map.get('t');
    const v1 = map.get('v1');

    if (!t || !/^[1-9]\d*$/.test(t) || !v1 || !/^[0-9a-f]{64}$/i.test(v1)) {
      throw new GatewayError(400, 'Invalid webhook signature header format');
    }

    return { timestamp: Number(t), v1 };
  }
}
