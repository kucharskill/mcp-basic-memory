import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rename, utimes, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const dayMs = 24 * 60 * 60 * 1000;
const module = new URL('../refresh.js', import.meta.url).href;
const adapter = `
  import { scheduleRefresh } from ${JSON.stringify(module)};
  Date.now = () => Number(process.argv[1]);
  scheduleRefresh('basic-memory@latest', { ...process.env, NODE_OPTIONS: '--import=' + process.argv[2] });
`;

async function readAttempts(log) {
  try { return (await readFile(log, 'utf8')).trim().split('\n').filter(Boolean); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}

async function waitForAttempt(log, count) {
  for (let tries = 0; tries < 200; tries++) {
    if ((await readAttempts(log)).length >= count) return;
    await sleep(20);
  }
  assert.fail('Detached refresh worker did not start');
}

test('replicas share one refresh attempt per rolling day, including after a worker failure', async () => {
  await mkdir('.tmp', { recursive: true });
  const dir = await mkdtemp(resolve('.tmp', 'refresh-'));
  const state = join(dir, 'basic-memory', 'refresh');
  const log = join(dir, 'attempts');
  const observer = join(dir, 'observer.mjs');
  await writeFile(observer, `import { appendFileSync } from 'node:fs';
    appendFileSync(process.env.REFRESH_TEST_LOG, 'attempt\\n');
    process.exit(1);`);
  const env = { ...process.env, TEMP: dir, TMP: dir, TMPDIR: dir, UV_CACHE_DIR: join(dir, 'uv'), REFRESH_TEST_LOG: log };

  async function launch(now) {
    const child = spawn(process.execPath, ['--input-type=module', '-e', adapter, String(now), pathToFileURL(observer).href], {
      env, stdio: 'ignore', windowsHide: true,
    });
    assert.equal(await new Promise((done, reject) => {
      child.once('error', reject);
      child.once('close', done);
    }), 0);
  }

  const day = Math.floor(Date.now() / dayMs);
  const now = day * dayMs + dayMs / 2;
  await Promise.all(Array.from({ length: 8 }, () => launch(now)));
  await waitForAttempt(log, 1);
  await launch(now);
  assert.deepEqual(await readAttempts(log), ['attempt']);
  const [marker] = await readdir(state);
  const yesterday = join(state, marker.replace(/\d+$/, String(day - 1)));
  await rename(join(state, marker), yesterday);

  const ageMarker = async ms => {
    const time = new Date(now - ms);
    await utimes(yesterday, time, time);
  };
  await ageMarker(dayMs - 1000);
  await launch(now);
  assert.deepEqual(await readdir(state), [marker.replace(/\d+$/, String(day - 1))]);
  assert.deepEqual(await readAttempts(log), ['attempt']);

  await ageMarker(dayMs + 1000);
  await Promise.all([launch(now), launch(now)]);
  await waitForAttempt(log, 2);
  assert.deepEqual(await readAttempts(log), ['attempt', 'attempt']);
});
