import { readFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

const manifest = JSON.parse(await readFile('.tmp/releases/package-manifest.json', 'utf8'));
assert.match(manifest.version, /^\d+\.\d+\.\d+$/, 'The main branch publishes stable versions');

async function registryVersion() {
  const endpoint = `https://registry.npmjs.org/${manifest.name}/${manifest.version}`;
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(`${endpoint}?verify=${Date.now()}`, {
        headers: { 'Cache-Control': 'no-cache', Connection: 'close' },
        signal: AbortSignal.timeout(15_000),
      });
      if (response.status !== 429 && response.status < 500) return response;
      if (attempt === 3) return response;
      await response.body?.cancel();
    } catch (error) {
      if (attempt === 3) throw error;
    }
    await delay(attempt * 1_000);
  }
}

async function alreadyPublished() {
  const response = await registryVersion();
  if (response.status === 404) return false;
  assert.ok(response.ok, `Registry check failed (${response.status})`);
  const published = await response.json();
  // A placeholder means publication is in progress. Never publish over it.
  if (!published.dist?.integrity) return 'processing';
  assert.equal(published.dist?.integrity, manifest.integrity, 'Published archive differs; do not replace an immutable version');
  return true;
}

const existing = await alreadyPublished();
if (existing === true) {
  console.log('Identical version already published.');
} else {
  if (existing === false) {
    const result = spawnSync(process.execPath, [
      process.env.npm_execpath, 'publish', `.tmp/releases/${manifest.archive}`,
      '--access', 'public', '--provenance', '--tag', 'latest',
    ], { stdio: 'inherit' });
    if (result.error) throw result.error;
    if (result.status !== 0) console.log('Checking the registry before resuming after the publish error.');
  }
  const deadline = Date.now() + 8 * 60_000;
  let available;
  do {
    available = await alreadyPublished();
    if (available === true) break;
    await delay(10_000);
  } while (Date.now() < deadline);
  assert.equal(available, true, `npm has not confirmed ${manifest.version} after 8 minutes. Check the registry before retrying.`);
}
