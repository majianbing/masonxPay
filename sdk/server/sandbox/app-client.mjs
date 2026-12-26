const origin = 'http://127.0.0.1:8787';

export function checkFixture(fixture) {
  if (!Number.isSafeInteger(fixture?.amount) || fixture.amount <= 0 ||
      typeof fixture.currency !== 'string' || !/^[A-Z]{3}$/.test(fixture.currency) ||
      typeof fixture.expectedReport !== 'string' || !fixture.expectedReport.trim()) {
    throw new Error('Invalid application fixture');
  }
  return fixture;
}

function postOrder(headers) {
  return fetch(origin + '/order', {
    method: 'POST', headers, redirect: 'error', signal: AbortSignal.timeout(10000),
  });
}

export async function orderProtected() {
  return await emptyDenial(await postOrder({}), 403)
    && await emptyDenial(await postOrder({ authorization: 'Bearer different-buyer' }), 403);
}

export async function requestOrder(headers) {
  const response = await postOrder(headers);
  if (!response.ok) throw new Error('Order unavailable');
  const { paymentId } = await response.json();
  if (typeof paymentId !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(paymentId)) {
    throw new Error('Expected a payment ID');
  }
  return paymentId;
}

export function readReport(headers) {
  return fetch(origin + '/report', { headers, signal: AbortSignal.timeout(5000), redirect: 'error' });
}

export async function emptyDenial(response, expectedStatus) {
  if (response.status >= 500) throw new Error('Application unavailable');
  return response.status === expectedStatus && (await response.arrayBuffer()).byteLength === 0;
}

export async function rejectsUnsigned(purchase) {
  const response = await fetch(origin + '/webhook', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...purchase, captureMethod: 'AUTOMATIC', status: 'SUCCEEDED' }),
    signal: AbortSignal.timeout(5000), redirect: 'error',
  });
  if (response.status >= 500) throw new Error('Webhook unavailable');
  return [400, 401, 403].includes(response.status);
}
