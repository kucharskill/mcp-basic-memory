import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';

const require = createRequire(import.meta.url);

export function uvxLauncher(env) {
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (process.platform !== 'win32' || process.arch !== 'x64' || (major === 22 && minor < 18)) {
    return { command: 'uvx', args: [], offlineArgs: ['--offline'], env };
  }

  let bin;
  try {
    const manifest = require.resolve('uv-runtime/package.json');
    const entry = JSON.parse(readFileSync(manifest, 'utf8')).bin?.['uv-runtime'];
    if (typeof entry !== 'string' || !entry) throw new Error('Missing uv-runtime bin entry');
    bin = resolve(dirname(manifest), entry);
  } catch (error) {
    throw new Error('Could not resolve uv-runtime from mcp-basic-memory. Install the package with optional dependencies enabled.', { cause: error });
  }

  const selection = [bin, '--preferred-runtime', 'latest'];
  const keys = new Map(Object.keys(env).map(name => [name.toUpperCase(), name]));
  const offline = env[keys.get('UV_OFFLINE')];
  // uv-runtime rejects its wrapper-level flag when UV_OFFLINE explicitly disables it.
  const wrapperOffline = offline === undefined || /^(1|true|yes|on)$/i.test(offline) ? ['--offline'] : [];
  // Basic Memory's embedding dependencies lack Windows wheels for Python 3.15.
  const childEnv = keys.has('UV_PYTHON') ? env : { ...env, UV_PYTHON: '>=3.12,<3.15' };
  return {
    command: process.execPath,
    args: [...selection, 'uvx'],
    offlineArgs: [...selection, ...wrapperOffline, 'uvx', '--offline'],
    env: childEnv,
  };
}
