#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { StdioProxy } from './proxy.js';
import { scheduleRefresh } from './refresh.js';
import { captureStartupEnvironment } from './startup-diagnostics.js';
import { uvxLauncher } from './uvx-launcher.js';

const args = process.argv.slice(2);
if (args.length === 1 && ['--version', '-v'].includes(args[0])) {
  const metadata = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8'));
  console.log(metadata.version);
} else if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
  console.log('Usage: mcp-basic-memory [--help | --version]\n\nStart the Basic Memory stdio server. Requires Node.js 22+. Windows x64 with Node.js 22.18+ prefers uv on PATH, can run tools without uvx.exe and downloads uv if needed. Other setups require uvx on PATH.');
} else if (args.length) {
  console.error('Unknown argument. Run mcp-basic-memory --help.');
  process.exitCode = 2;
} else try {
  captureStartupEnvironment();
  const env = { ...process.env };
  if (!env.FASTEMBED_CACHE_PATH) {
    let cache;
    if (process.platform === 'win32') cache = env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
    else if (process.platform === 'darwin') cache = join(homedir(), 'Library', 'Caches');
    else cache = env.XDG_CACHE_HOME && isAbsolute(env.XDG_CACHE_HOME) ? env.XDG_CACHE_HOME : join(homedir(), '.cache');
    env.FASTEMBED_CACHE_PATH = join(cache, 'basic-memory', 'fastembed');
  }

  const basicMemory = 'basic-memory@latest';
  const upstreamArgs = [basicMemory, 'mcp'];
  const launcher = uvxLauncher(env);
  const proxy = new StdioProxy({
    command: launcher.command, args: [...launcher.args, ...upstreamArgs],
    offlineArgs: [...launcher.offlineArgs, ...upstreamArgs],
    nativeArgs: [...launcher.args, '--', basicMemory], env: launcher.env,
    onOfflineTool: () => scheduleRefresh(basicMemory, env),
  });
  const done = proxy.connect(process.stdin, process.stdout);
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => { process.stdin.destroy(); void proxy.close(); });
  }
  process.exitCode = await done;
  process.stdin.destroy();
} catch (error) {
  console.error(`mcp-basic-memory: ${error.message}`);
  process.exitCode = 1;
  process.stdin.destroy();
}
