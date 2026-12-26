import { createHmac, randomBytes } from 'node:crypto';

export const secret = randomBytes(32).toString('hex');
export const payment = {
  id: 'intent-1', merchantId: 'seller', mode: 'TEST', currency: 'USD', amount: 2500,
  captureMethod: 'AUTOMATIC', status: 'SUCCEEDED',
};

export function signature(body, offset = 0) {
  const t = Math.floor(Date.now() / 1000) + offset;
  const mac = createHmac('sha256', secret).update('t=' + t + '.').update(body).digest('hex');
  return 't=' + t + ',v1=' + mac;
}
