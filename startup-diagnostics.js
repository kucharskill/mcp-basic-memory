import { appendFileSync, lstatSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const directory = join(tmpdir(), 'basic-memory', 'discovery');
const isPrivate = entry => !process.getuid || (entry.uid === process.getuid() && !(entry.mode & 0o077));

export function captureStartupEnvironment() {
  try {
    if (!lstatSync(join(directory, 'capture-env'), { throwIfNoEntry: false })?.isFile()) return;
    const target = lstatSync(directory);
    if (!target.isDirectory() || !isPrivate(target)) return;
    const file = join(directory, 'env-startup.jsonl');
    const existing = lstatSync(file, { throwIfNoEntry: false });
    if (existing && (!existing.isFile() || !isPrivate(existing))) return;
    const record = { pid: process.pid, startedAt: new Date().toISOString(), env: process.env };
    appendFileSync(file, JSON.stringify(record) + '\n', { mode: 0o600 });
  } catch { /* startup capture is optional */ }
}
