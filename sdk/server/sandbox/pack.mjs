import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const sdk = fileURLToPath(new URL('../', import.meta.url));
const out = mkdtempSync(join(tmpdir(), 'masonxpay-sdk-'));
const stage = join(out, 'build');
const cache = join(stage, '.npm-cache');
let step = 'prepare';

function npm(...args) {
  return execFileSync('npm', [...args, '--ignore-scripts', '--no-audit', '--no-fund'], {
    cwd: stage, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, npm_config_cache: cache },
  });
}

try {
  // Keep stale dist files, consumer dependencies and application code out of the package.
  for (const name of ['src', 'tsconfig.json', 'package.json', 'package-lock.json', 'README.md']) {
    cpSync(join(sdk, name), join(stage, name), { recursive: true });
  }
  step = 'dependencies';
  const compiler = 'node_modules/typescript/bin/tsc';
  if (existsSync(join(sdk, compiler)) && existsSync(join(sdk, 'node_modules/@types/node'))) {
    symlinkSync(join(sdk, 'node_modules'), join(stage, 'node_modules'), 'dir');
  } else {
    npm('ci', '--include=dev');
  }
  step = 'compile';
  execFileSync(process.execPath, [compiler, '--noEmitOnError', '--sourceMap', 'false', '--declarationMap', 'false'],
    { cwd: stage, stdio: 'pipe' });
  step = 'pack';
  const [artifact] = JSON.parse(npm('pack', '--offline', '--json', '--pack-destination', out));
  const files = new Set(artifact.files.map(file => file.path));
  if (!files.has('dist/index.js') || !files.has('dist/index.d.ts')) throw new Error('Missing entry point');
  console.log(JSON.stringify({
    schemaVersion: 1, package: artifact.name, version: artifact.version, tarball: join(out, artifact.filename),
  }));
} catch {
  console.log(JSON.stringify({ error: 'sdk_pack_failed', step }));
  process.exitCode = 2;
} finally {
  rmSync(stage, { recursive: true, force: true });
}
