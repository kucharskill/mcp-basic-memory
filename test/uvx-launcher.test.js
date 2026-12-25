import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { uvxLauncher } from '../uvx-launcher.js';

const [major, minor] = process.versions.node.split('.').map(Number);
const managed = process.platform === 'win32' && process.arch === 'x64' && (major > 22 || major === 22 && minor >= 18);

test('prefer local uv for online, offline and refresh commands', () => {
  const launcher = uvxLauncher({});
  if (!managed) {
    assert.equal(launcher.command, 'uvx');
    assert.deepEqual(launcher.args, []);
    return;
  }
  const bin = fileURLToPath(import.meta.resolve('uv-runtime/cli.js'));
  const selection = [bin, '--preferred-runtime', 'local'];
  assert.equal(launcher.command, process.execPath);
  assert.deepEqual(launcher.args, [...selection, 'uvx']);
  assert.deepEqual(launcher.offlineArgs, [...selection, '--offline', 'uvx', '--offline']);
  const explicit = uvxLauncher({ UV_OFFLINE: 'false', UV_PYTHON: '3.13' });
  assert.deepEqual(explicit.offlineArgs, [...selection, 'uvx', '--offline']);
  assert.equal(explicit.env.UV_PYTHON, '3.13');
});
