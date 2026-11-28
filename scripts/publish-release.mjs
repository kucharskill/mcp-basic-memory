import { readFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';

const manifest = JSON.parse(await readFile('.tmp/releases/package-manifest.json', 'utf8'));
assert.match(manifest.version, /^\d+\.\d+\.\d+$/, 'The main branch publishes stable versions');

async function alreadyPublished() {
  const response = await fetch(`https://registry.npmjs.org/${manifest.name}/${manifest.version}?verify=${Date.now()}`, {
    headers: { 'Cache-Control': 'no-cache' },
  });
  if (response.status === 404) return false;
  assert.ok(response.ok, `Registry check failed (${response.status})`);
  const published = await response.json();
  assert.ok(published.dist?.integrity, 'npm is still processing the release. Recheck the registry before retrying.');
  assert.equal(published.dist?.integrity, manifest.integrity, 'Published archive differs; do not replace an immutable version');
  console.log('Identical version already published.');
  return true;
}

if (!(await alreadyPublished())) {
  const result = spawnSync(process.execPath, [
    process.env.npm_execpath, 'publish', `.tmp/releases/${manifest.archive}`,
    '--access', 'public', '--provenance', '--tag', 'latest',
  ], { stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0 && !(await alreadyPublished())) process.exit(result.status || 1);
}
