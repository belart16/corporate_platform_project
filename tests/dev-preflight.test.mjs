import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

test('dev:stop объясняет, как установить PowerShell 7 при отсутствии pwsh в PATH', () => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toLowerCase() !== 'path'));
  env.PATH = fileURLToPath(new URL('./missing-path-for-test/', import.meta.url));
  const launcher = fileURLToPath(new URL('../infra/dev.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [launcher, 'stop'], { encoding: 'utf8', env });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /PowerShell 7.*PATH/);
  assert.match(result.stderr, /winget install --id Microsoft\.PowerShell/);
});
