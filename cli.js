#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { StdioProxy } from './proxy.js';
import { captureStartupEnvironment, DiscoveryCache } from './discovery-cache.js';

const args = process.argv.slice(2);
if (args.length === 1 && ['--version', '-v'].includes(args[0])) {
  const metadata = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8'));
  console.log(metadata.version);
} else if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
  console.log('Usage: mcp-basic-memory [--help | --version]\n\nStart the Basic Memory stdio proxy. Requires Node.js 22+ and uvx on PATH.');
} else if (args.length) {
  console.error('Unknown argument. Run mcp-basic-memory --help.');
  process.exitCode = 2;
} else {
  captureStartupEnvironment();
  const env = { ...process.env };
  if (!env.FASTEMBED_CACHE_PATH) {
    let cache;
    if (process.platform === 'win32') cache = env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
    else if (process.platform === 'darwin') cache = join(homedir(), 'Library', 'Caches');
    else cache = env.XDG_CACHE_HOME && isAbsolute(env.XDG_CACHE_HOME) ? env.XDG_CACHE_HOME : join(homedir(), '.cache');
    env.FASTEMBED_CACHE_PATH = join(cache, 'basic-memory', 'fastembed');
  }

  const launch = { command: 'uvx', args: ['basic-memory@latest', 'mcp'], env };
  const settings = process.platform === 'win32' ? process.env : env;
  const excludeEnv = (settings.MCP_BASIC_MEMORY_CACHE_IGNORE_ENV ?? '').split(',').map(name => name.trim()).filter(Boolean);
  const ttl = settings.MCP_BASIC_MEMORY_DISCOVERY_TTL_MS;
  const ttlMs = ttl && /^\d+$/.test(ttl) ? Number(ttl) : undefined;
  const proxy = new StdioProxy({ ...launch, cache: new DiscoveryCache(launch, { excludeEnv, ttlMs }) });
  proxy.connect(process.stdin, process.stdout);
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => { process.stdin.destroy(); void proxy.close(); });
  }
}
