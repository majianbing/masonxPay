const base = {
  schemaVersion: 1, scenario: 'paid-report', mode: 'TEST',
  paymentSource: 'gateway-simulator', canStartNewPayment: false,
};

export function incomplete(reason) {
  return { ...base, outcome: 'unverified', reason };
}

export function failed(reason) {
  return { ...base, outcome: 'fail', reason };
}

export function inventoryProblem(page, purchase) {
  if (page.totalElements > 1 || page.content?.length > 1) return failed('multiple_payment_intents');
  const item = page.content?.[0];
  if (page.totalElements !== 1 || item?.id !== purchase.id ||
      item.merchantId !== purchase.merchantId || item.mode !== 'TEST') {
    return incomplete('payment_inventory');
  }
}

export function validReport(raw) {
  try {
    const data = JSON.parse(raw);
    return data?.sales === 42 && typeof data.report === 'string'
      && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(data.report);
  } catch {
    return false;
  }
}

export function confirmedReplay(original, replay, before, after) {
  return Boolean(original.id && replay.id && replay.id !== original.id &&
    original.gatewayEventId && replay.gatewayEventId === original.gatewayEventId &&
    replay.status === 'SUCCEEDED' && before >= 1 && after > before);
}

export function markerCount(text, marker) {
  const lines = text.split('\n');
  if (lines.pop() !== '' || !lines.length || lines.some(line => line !== marker)) {
    throw new Error('Invalid execution evidence');
  }
  return lines.length;
}

export function assess(evidence) {
  const { successfulAttempts, verifiedCallbacks, jobCount, sameResultRecovered,
    sameIntent, wrongBuyerBlocked, payment, replayVerified, reportValid } = evidence;
  const failures = [
    [evidence.fulfilledBeforePayment === true, 'fulfilled_before_payment'],
    [sameIntent === false, 'different_intent'],
    [payment === 'FAILED', 'payment_failed'],
    [successfulAttempts > 1, 'duplicate_payment_attempt'],
    [jobCount > 1, 'duplicate_job'],
    [wrongBuyerBlocked === false, 'wrong_buyer_access'],
    [verifiedCallbacks >= 1 && jobCount === 0 && !reportValid, 'missing_fulfillment'],
    [reportValid === false, 'invalid_report'],
    [sameResultRecovered === false, 'result_not_recovered'],
  ];
  const reason = failures.find(([failed]) => failed)?.[1];
  if (reason) return { ...base, ...evidence, outcome: 'fail', reason };
  if (reportValid && jobCount === 0) return incomplete('missing_job_evidence');
  if (verifiedCallbacks === 0) return incomplete('missing_callback_evidence');
  if (payment !== 'SUCCEEDED' || !sameIntent || !replayVerified || !reportValid || successfulAttempts !== 1 ||
      !(verifiedCallbacks >= 2) || jobCount !== 1 || !sameResultRecovered || !wrongBuyerBlocked) {
    return { ...evidence, ...incomplete('missing_evidence') };
  }
  if (!Number.isSafeInteger(evidence.amountMinor) || evidence.amountMinor <= 0 ||
      typeof evidence.currency !== 'string' || !/^[A-Z]{3}$/.test(evidence.currency)) {
    return incomplete('missing_payment_terms');
  }
  return { ...base, ...evidence, outcome: 'pass' };
}
