import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { reportServer } from './report.mjs';

process.once('message', async config => {
  const { supplied, directory, evidenceDir, ...options } = config;
  let server;
  let fixture;
  if (supplied) {
    const { createApp } = await import('../integration/app.mjs');
    const app = await createApp({
      ...options, directory,
      onVerified: () => appendFileSync(join(evidenceDir, 'callbacks'), 'verified\n'),
      onJob: () => appendFileSync(join(evidenceDir, 'jobs'), 'started\n'),
    });
    server = app.server;
    fixture = { amount: app.amount, currency: app.currency, expectedReport: app.expectedReport };
  } else {
    server = reportServer(config);
  }
  server.listen(8787, '0.0.0.0', () => process.send({ ready: true, fixture }));
  process.once('disconnect', () => server.close());
});
