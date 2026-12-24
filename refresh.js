import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { readdir, unlink } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { killTree } from './proxy.js';
import { uvxLauncher } from './uvx-launcher.js';

const timeoutMs = 120_000;
const intervalMs = 24 * 60 * 60 * 1000;
const script = fileURLToPath(import.meta.url);

export function scheduleRefresh(tool, env) {
  const dir = join(tmpdir(), 'basic-memory', 'refresh');
  const cache = resolve(env.UV_CACHE_DIR || env.XDG_CACHE_HOME || env.LOCALAPPDATA || homedir());
  const key = createHash('sha256').update(process.platform === 'win32' ? cache.toLowerCase() : cache).digest('hex');
  const prefix = `${key}.attempt-`;
  const now = Date.now();
  const day = Math.floor(now / intervalMs);
  const marker = join(dir, `${prefix}${day}`);
  const previous = join(dir, `${prefix}${day - 1}`);
  const recent = time => time - (statSync(previous, { throwIfNoEntry: false })?.mtimeMs ?? -Infinity) < intervalMs;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (recent(now)) return;
    writeFileSync(marker, '', { flag: 'wx', mode: 0o600 });
    // At a day boundary, an older contender may have created yesterday's marker just before ours.
    const claimedAt = Date.now();
    if (Math.floor(claimedAt / intervalMs) !== day || recent(claimedAt)) {
      unlinkSync(marker);
      return;
    }
    const child = spawn(process.execPath, [script, tool, dir, prefix, String(day)], {
      env, detached: true, stdio: 'ignore', windowsHide: true,
    });
    child.on('error', () => {});
    child.unref();
  } catch { /* Refresh is best effort, including when another adapter owns today's marker. */ }
}

async function refresh(tool, dir, prefix, day) {
  for (const name of await readdir(dir)) {
    if (name.startsWith(prefix) && Number(name.slice(prefix.length)) < Number(day) - 1) {
      await unlink(join(dir, name)).catch(() => {});
    }
  }
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^BASIC_MEMORY_/i.test(name)));
  env.BASIC_MEMORY_CONFIG_DIR = join(dir, 'config');
  const launcher = uvxLauncher(env);
  const child = spawn(launcher.command, [...launcher.args, tool, '--version'], {
    env: launcher.env, detached: process.platform !== 'win32', stdio: 'ignore', windowsHide: true, shell: false,
  });
  const timer = setTimeout(() => killTree(child), timeoutMs);
  try {
    await new Promise((done, reject) => {
      child.once('error', reject);
      child.once('close', done);
    });
  } finally { clearTimeout(timer); }
}

if (process.argv[1] && resolve(process.argv[1]) === script) {
  await refresh(...process.argv.slice(2)).catch(() => {});
}
