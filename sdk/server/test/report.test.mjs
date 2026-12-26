import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { reportServer } from '../sandbox/report.mjs';
import { payment, secret, signature } from './fixtures.mjs';

test('only matching signed TEST callbacks fulfill and the same buyer recovers one job', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'report-test-'));
  const server = reportServer({ purchase: payment, directory, signingSecret: secret, buyer: 'buyer' });
  t.after(() => {
    server.close();
    rmSync(directory, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port;
  const read = buyer => fetch(url + '/report', { headers: { authorization: 'Bearer ' + buyer } });
  function deliver(patch, valid = true) {
    const body = JSON.stringify({ ...payment, ...patch });
    return fetch(url + '/webhook', {
      body, method: 'POST', headers: { 'x-gateway-signature': valid ? signature(body) : '' },
    });
  }
  assert.equal((await deliver({}, false)).status, 400);
  for (const patch of [{ merchantId: 'another' }, { mode: 'LIVE' }, { id: 'other' },
    { currency: 'EUR' }, { amount: 500 }, { status: 'FAILED' }, { captureMethod: 'MANUAL' }]) {
    assert.equal((await deliver(patch)).status, 422);
  }
  assert.equal((await read('buyer')).status, 404);
  const results = await Promise.all([deliver({}), deliver({})]);
  assert.deepEqual(results.map(r => r.status), [204, 204]);
  assert.equal((await read('other')).status, 403);
  assert.equal((await read('buyer')).status, 200);
  assert.equal(readFileSync(join(directory, 'jobs'), 'utf8'), 'started\n');
});
