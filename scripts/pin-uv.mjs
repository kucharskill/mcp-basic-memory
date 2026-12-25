import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// Run only for a new release in its detached worktree. Retries reuse the tagged files.
export function pinUvRuntime(directory, env = process.env) {
  const read = file => JSON.parse(readFileSync(join(directory, file), 'utf8'));
  if (read('package.json').optionalDependencies?.['uv-runtime'] !== 'latest') return;
  execFileSync(process.execPath, [env.npm_execpath, 'install', 'uv-runtime@latest',
    '--prefer-online', '--save-optional', '--save-exact', '--package-lock-only',
    '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: directory, env, stdio: 'inherit' });
  const version = read('package.json').optionalDependencies['uv-runtime'];
  assert.match(version, /^\d+\.\d+\.\d+$/);
  const { packages } = read('package-lock.json');
  assert.equal(packages[''].optionalDependencies['uv-runtime'], version);
  assert.equal(packages['node_modules/uv-runtime'].version, version);
}
