import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { killTree } from './proxy.js';

const timeoutMs = 120_000;
const dir = join(tmpdir(), 'basic-memory', 'refresh');
const cache = resolve(process.env.UV_CACHE_DIR || process.env.XDG_CACHE_HOME || process.env.LOCALAPPDATA || homedir());
const key = createHash('sha256').update(process.platform === 'win32' ? cache.toLowerCase() : cache).digest('hex');
const lock = join(dir, `${key}.lock`);

function alive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== 'ESRCH'; }
}

async function acquire() {
  const claim = () => writeFile(lock, String(process.pid), { flag: 'wx', mode: 0o600 });
  try {
    await claim();
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const record = await stat(lock);
    const pid = Number(await readFile(lock, 'utf8'));
    if (Number.isSafeInteger(pid) && pid > 0 ? alive(pid) : Date.now() - record.mtimeMs < timeoutMs) return false;
    await unlink(lock);
    await claim();
  }
  return true;
}

async function refresh(tool) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (!await acquire()) return;
  try {
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^BASIC_MEMORY_/i.test(name)));
    env.BASIC_MEMORY_CONFIG_DIR = join(dir, 'config');
    const child = spawn('uvx', [tool, '--version'], {
      env, detached: process.platform !== 'win32', stdio: 'ignore', windowsHide: true,
    });
    const timer = setTimeout(() => killTree(child), timeoutMs);
    try {
      await new Promise((done, reject) => {
        child.once('error', reject);
        child.once('close', done);
      });
    } finally { clearTimeout(timer); }
  } finally { await unlink(lock); }
}

await refresh(process.argv[2]).catch(() => {});
