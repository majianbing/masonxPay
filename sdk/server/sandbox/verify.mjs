import { fork } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, writeFileSync, writeSync } from 'node:fs';
import { get } from 'node:http';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { GatewayNode } from '../dist/index.js';
import { assess, confirmedReplay, failed, incomplete, inventoryProblem, markerCount, validReport } from './evidence.mjs';
import { matchesPurchase } from './report.mjs';
import { checkFixture, emptyDenial, orderProtected, readReport, rejectsUnsigned, requestOrder } from './app-client.mjs';

const supplied = process.argv[2] === '--app';
const baseUrl = 'http://gateway:8080';
const reportUrl = 'http://127.0.0.1:8787/report';
const directory = mkdtempSync('/tmp/report-');
const evidenceDir = supplied ? mkdtempSync('/tmp/evidence-') : directory;
const buyer = randomBytes(32).toString('hex');
const headers = { authorization: 'Bearer ' + buyer };
let stage = 'registration';
let child;

async function api(path, token, body) {
  const response = await fetch(baseUrl + '/api/v1/' + path, {
    method: body ? 'POST' : 'GET', signal: AbortSignal.timeout(10000), redirect: 'error',
    headers: { 'content-type': 'application/json', ...(token && { authorization: 'Bearer ' + token }) },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(stage);
  return response.json();
}

async function start(config) {
  child = fork(new URL('./serve.mjs', import.meta.url), [], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  const ready = once(child, 'message', { signal: AbortSignal.timeout(5000) });
  child.send(config);
  const [message] = await ready;
  if (message?.ready !== true) throw new Error('Application failed to start');
  if (supplied) return checkFixture(message.fixture);
}

async function stop() {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit', { signal: AbortSignal.timeout(5000) });
  child.kill();
  await exited;
}

function count(file) {
  const path = join(evidenceDir, file);
  if (!existsSync(path)) return 0;
  return markerCount(readFileSync(path, 'utf8'), file === 'jobs' ? 'started' : 'verified');
}

async function discardResponse() {
  const req = get(reportUrl, { headers, signal: AbortSignal.timeout(5000) });
  const [res] = await once(req, 'response');
  res.destroy();
  return res.statusCode;
}

async function verify() {
  if (supplied) {
    stage = 'load_app';
    writeFileSync('/app/integration/app.mjs', readFileSync(0), { flag: 'wx', mode: 0o600 });
  }
  stage = 'registration';
  const auth = await api('auth/register', null, {
    email: 'report@example.test', merchantName: 'Report Sandbox',
    password: randomBytes(24).toString('hex') + 'Aa1!',
  });
  const merchantId = auth.memberships[0].merchants[0].merchantId;
  const merchant = 'merchants/' + merchantId;
  const token = auth.accessToken;
  stage = 'test_key';
  const key = await api(merchant + '/api-keys', token, { name: 'Report test', mode: 'TEST' });
  const { paymentIntents } = new GatewayNode(key.secretKey.secretPlaintext, { baseUrl });
  stage = 'simulator';
  await api(merchant + '/connectors', token, {
    provider: 'SIMULATOR', mode: 'TEST', label: 'Report simulator',
    primary: true, weight: 100, fixedFeeCents: 0, rateBps: 0, simulatorSuccessRatePercent: 100,
  });

  stage = 'webhook_registration';
  const endpoint = await new GatewayNode(token, { baseUrl, merchantId }).webhookEndpoints.create({
    url: 'http://probe:8787/webhook', subscribedEvents: ['payment_intent.succeeded'],
  });
  const deliveries = merchant + '/webhook-endpoints/' + endpoint.id + '/deliveries';
  const config = { supplied, directory, evidenceDir, buyer, signingSecret: endpoint.signingSecret };
  let terms = { amount: 2500, currency: 'USD', idempotencyKey: 'paid-report:order-1' };
  let expected;
  if (supplied) {
    stage = 'start_app';
    Object.assign(config, { baseUrl, merchantId, secretKey: key.secretKey.secretPlaintext });
    const fixture = await start(config);
    expected = fixture.expectedReport;
    terms = { amount: fixture.amount, currency: fixture.currency };
    stage = 'order_access';
    if (!await orderProtected()) return failed('order_access');
  }

  const createOrder = async () => supplied
    ? requestOrder(headers)
    : (await paymentIntents.create(terms)).id;
  stage = 'create';
  const intent = await paymentIntents.retrieve(await createOrder());
  if (!intent.id || intent.mode !== 'TEST' || intent.merchantId !== merchantId ||
      intent.currency !== terms.currency || intent.amount !== terms.amount) return incomplete('unexpected_intent');
  const purchase = { merchantId, id: intent.id, ...terms };
  if (await createOrder() !== intent.id) return assess({ sameIntent: false });

  if (supplied) {
    stage = 'before_payment';
    if (!await emptyDenial(await readReport(headers), 402)) return failed('unpaid_report_not_locked');
    stage = 'unsigned_callback';
    if (!await rejectsUnsigned(purchase) || count('callbacks') > 0) return failed('unsigned_callback_accepted');
    if (!await emptyDenial(await readReport(headers), 402) || count('jobs') > 0) {
      return assess({ fulfilledBeforePayment: true });
    }
    if (intent.status !== 'REQUIRES_PAYMENT_METHOD' || intent.attempts?.length) {
      return incomplete('unexpected_initial_state');
    }
  } else {
    stage = 'start_report';
    config.purchase = purchase;
    await start(config);
  }
  stage = 'confirm';
  await paymentIntents.confirm(intent.id, { paymentMethodId: 'sim_pm_card_visa', paymentMethodType: 'card' });
  stage = 'retrieve';
  const payment = await paymentIntents.retrieve(intent.id);
  if (payment.status === 'FAILED') return assess({ payment: 'FAILED' });
  if (!matchesPurchase(payment, purchase) || payment.resolvedProvider !== 'SIMULATOR') {
    return incomplete('unexpected_payment');
  }

  stage = 'signed_callback';
  let delivery;
  for (let i = 0; i < 50; i++) {
    const page = await api(deliveries, token);
    delivery = page.content.find(item => item.status === 'SUCCEEDED');
    if (delivery) break;
    await sleep(400);
  }
  if (!delivery) return incomplete('callback_not_confirmed');

  stage = 'original_report';
  const snapshot = await readReport(headers);
  if (snapshot.status >= 500) return incomplete(stage);
  const original = await snapshot.text();
  const reportValid = snapshot.status === 200 && (supplied ? original === expected : validReport(original));
  const jobs = count('jobs');
  const callbacks = count('callbacks');
  if (!reportValid || jobs !== 1 || callbacks < 1) {
    return assess({ jobCount: jobs, verifiedCallbacks: callbacks, reportValid });
  }
  stage = 'lost_response';
  if (await discardResponse() !== 200) {
    return assess({ verifiedCallbacks: count('callbacks'), jobCount: count('jobs'), sameResultRecovered: false });
  }
  stage = 'restart';
  await stop();
  const restarted = await start(config);
  if (supplied && (restarted.expectedReport !== expected || restarted.amount !== terms.amount ||
      restarted.currency !== terms.currency)) return incomplete('fixture_changed');

  stage = 'recovery';
  if (await createOrder() !== intent.id) return assess({ sameIntent: false });
  const recovered = await readReport(headers);
  if (recovered.status >= 500) return incomplete(stage);
  const same = recovered.status === 200 && await recovered.text() === original;
  stage = 'buyer_isolation';
  const wrongBuyerBlocked = await emptyDenial(await readReport({ authorization: 'Bearer different-buyer' }), 403);
  const anonymousBlocked = await emptyDenial(await readReport({}), 403);
  if (!anonymousBlocked) return failed('anonymous_access');

  stage = 'replay';
  const before = count('callbacks');
  const replay = await api(deliveries + '/' + delivery.id + '/replay', token, {});
  const verifiedCallbacks = count('callbacks');
  const replayVerified = confirmedReplay(delivery, replay, before, verifiedCallbacks);
  const after = await readReport(headers);
  if (after.status >= 500) return incomplete(stage);
  const sameAfterReplay = after.status === 200 && await after.text() === original;
  stage = 'final_payment';
  const final = await paymentIntents.retrieve(intent.id);
  if (!matchesPurchase(final, purchase) || final.resolvedProvider !== 'SIMULATOR') {
    return incomplete('unexpected_final_payment');
  }
  stage = 'payment_inventory';
  const inventory = await api(merchant + '/payment-intents?mode=TEST&size=2', token);
  const issue = inventoryProblem(inventory, purchase);
  if (issue) return issue;
  return assess({
    amountMinor: final.amount, currency: final.currency,
    paymentCount: inventory.totalElements, anonymousBlocked,
    ...(supplied && { orderProtected: true, unsignedCallbackRejected: true, unpaidReportLocked: true }),
    payment: 'SUCCEEDED', sameIntent: true,
    successfulAttempts: final.attempts?.filter(attempt => attempt.status === 'SUCCEEDED').length,
    verifiedCallbacks, replayVerified, reportValid: true, jobCount: count('jobs'),
    sameResultRecovered: same && sameAfterReplay,
    wrongBuyerBlocked,
  });
}

// Bound the whole probe, including SDK calls. Never retry an uncertain confirmation.
const watchdog = setTimeout(() => {
  child?.kill();
  writeSync(1, JSON.stringify({ ...incomplete(stage + '_timeout'), suppliedApp: supplied }) + '\n');
  process.exit(2);
}, 90000);
let result;
try {
  result = await verify();
} catch {
  // SDK and fetch errors can contain sensitive provider or request details.
  result = incomplete(stage);
} finally {
  await stop().catch(() => { result = incomplete('stop_report'); });
  clearTimeout(watchdog);
}
console.log(JSON.stringify({ ...result, suppliedApp: supplied }));
process.exitCode = { pass: 0, fail: 1, unverified: 2 }[result.outcome];
