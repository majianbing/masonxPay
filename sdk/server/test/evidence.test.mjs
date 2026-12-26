import test from 'node:test';
import assert from 'node:assert/strict';
import { assess, confirmedReplay, inventoryProblem, markerCount, validReport } from '../sandbox/evidence.mjs';

const complete = {
  amountMinor: 425, currency: 'USD',
  payment: 'SUCCEEDED', successfulAttempts: 1, sameIntent: true, jobCount: 1,
  verifiedCallbacks: 2, sameResultRecovered: true, wrongBuyerBlocked: true,
  replayVerified: true, reportValid: true,
};

test('a pass includes the verified price in minor units and uppercase currency', () => {
  const result = assess(complete);
  assert.equal(result.amountMinor, 425);
  assert.equal(result.currency, 'USD');
  for (const terms of [{ amountMinor: 0 }, { amountMinor: 4.25 }, { amountMinor: '425' },
    { amountMinor: Number.MAX_SAFE_INTEGER + 1 }, { currency: 'usd' }, { currency: 'US' }]) {
    const invalid = assess({ ...complete, ...terms });
    assert.equal(invalid.outcome, 'unverified');
    assert.equal(invalid.reason, 'missing_payment_terms');
    assert.equal('amountMinor' in invalid, false);
  }
});

test('missing instrumentation cannot be misreported as missing payment terms', () => {
  const result = assess({ jobCount: 1, verifiedCallbacks: 0, reportValid: true });
  assert.equal(result.outcome, 'unverified');
  assert.equal(result.reason, 'missing_callback_evidence');
  const missingJob = assess({ jobCount: 0, verifiedCallbacks: 1, reportValid: true });
  assert.equal(missingJob.outcome, 'unverified');
  assert.equal(missingJob.reason, 'missing_job_evidence');
});

test('empty, partial or unrelated markers cannot count as executions', () => {
  for (const text of ['', '\n', 'started', 'verified\n', 'started\n\n']) {
    assert.throws(() => markerCount(text, 'started'), /Invalid execution evidence/);
  }
  assert.equal(markerCount('verified\nverified\n', 'verified'), 2);
});

test('a duplicate before restart cannot stand in for a successful replay after restart', () => {
  const first = { id: 'a', gatewayEventId: 'event', status: 'SUCCEEDED' };
  const second = { ...first, id: 'b' };
  assert.equal(confirmedReplay(first, second, 1, 2), true);
  assert.equal(confirmedReplay(first, second, 2, 2), false);
  assert.equal(confirmedReplay(first, first, 1, 2), false);
  assert.equal(confirmedReplay(first, { ...second, gatewayEventId: 'other' }, 1, 2), false);
});

test('identical empty or corrupt reports are insufficient evidence', () => {
  const data = { report: 'dc149768-f0ec-4f48-97d3-34bd4ae6b0f7', sales: 42 };
  assert.equal(validReport(JSON.stringify(data)), true);
  for (const raw of ['', '{}', JSON.stringify({ ...data, sales: 0 }), '{"report":"bad","sales":42}']) {
    assert.equal(validReport(raw), false);
  }
  assert.equal(assess({ ...complete, reportValid: false }).outcome, 'fail');
});

test('a second TEST intent cannot hide behind a reused payment ID', () => {
  const purchase = { id: 'a', merchantId: 'shop', mode: 'TEST' };
  const page = { totalElements: 1, content: [purchase] };
  assert.equal(inventoryProblem(page, purchase), undefined);
  assert.equal(inventoryProblem({ ...page, totalElements: 2 }, purchase).reason, 'multiple_payment_intents');
  assert.equal(inventoryProblem({ ...page, content: [] }, purchase).outcome, 'unverified');
  assert.equal(inventoryProblem(page, { ...purchase, merchantId: 'other' }).outcome, 'unverified');
});

test('only complete positive evidence can pass', () => {
  assert.equal(assess(complete).outcome, 'pass');
  for (const field of Object.keys(complete)) {
    const result = assess({ ...complete, [field]: undefined });
    assert.equal(result.outcome, 'unverified', field);
    assert.equal(result.canStartNewPayment, false);
  }
  for (const patch of [{ payment: 'PROCESSING' }, { verifiedCallbacks: 1 }]) {
    assert.equal(assess({ ...complete, ...patch }).outcome, 'unverified');
  }
});

test('duplicate work, acknowledged but missing fulfillment and lost results fail', () => {
  for (const [patch, reason] of [
    [{ jobCount: 2 }, 'duplicate_job'],
    [{ jobCount: 0, reportValid: false }, 'missing_fulfillment'],
    [{ successfulAttempts: 2 }, 'duplicate_payment_attempt'],
    [{ sameIntent: false }, 'different_intent'],
    [{ wrongBuyerBlocked: false }, 'wrong_buyer_access'],
    [{ sameResultRecovered: false }, 'result_not_recovered'],
  ]) {
    const result = assess({ ...complete, ...patch });
    assert.equal(result.outcome, 'fail');
    assert.equal(result.reason, reason);
    assert.equal(result.canStartNewPayment, false);
  }
});
