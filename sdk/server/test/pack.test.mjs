import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

test('a separate consumer can pack and import the SDK offline without Docker', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'mx consumer '));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL('../../../masonxpay', import.meta.url));
  const options = {
    cwd, encoding: 'utf8',
    env: { ...process.env, TMPDIR: cwd, npm_config_cache: join(cwd, 'package.json'), npm_config_offline: 'true' },
  };
  const { sdk } = JSON.parse(execFileSync(cli, ['capabilities', '--json'], options));
  assert.equal(sdk.command, './masonxpay sdk pack --json');
  const packed = JSON.parse(execFileSync(cli, ['sdk', 'pack', '--json'], options));
  assert.equal(packed.package, '@gateway/server');
  assert.equal(existsSync(join(cwd, 'node_modules')), false);
  writeFileSync(join(cwd, 'package.json'), '{"private":true}');
  execFileSync('npm', ['install', '--offline', '--cache', join(cwd, '.npm'), '--no-save', '--ignore-scripts', '--no-fund',
    '--no-audit', packed.tarball], options);
  const installed = join(cwd, 'node_modules', '@gateway', 'server');
  assert.equal(existsSync(join(installed, 'dist/index.d.ts')), true);
  for (const dir of ['sandbox', 'src', 'examples', 'test']) {
    assert.equal(existsSync(join(installed, dir)), false);
  }
  writeFileSync(join(cwd, 'app.mjs'), `
    import { GatewayNode } from '@gateway/server';
    const gateway = new GatewayNode('');
    console.log(typeof gateway.webhooks.verifyPaymentIntent);
  `);
  assert.equal(execFileSync(process.execPath, ['app.mjs'], options).trim(), 'function');
});
