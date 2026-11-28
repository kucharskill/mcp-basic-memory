import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
const checkWrite = args[0] === '--write';
if (checkWrite) args.shift();
let command = args.shift();
if (!command) throw new Error('Usage: node scripts/smoke.mjs [--write] <command> [args...]');
if (process.platform === 'win32' && command === 'npx') {
  const npmRoot = process.env.npm_execpath ? dirname(process.env.npm_execpath) : join(dirname(process.execPath), 'node_modules', 'npm', 'bin');
  args.unshift(join(npmRoot, 'npx-cli.js'));
  command = process.execPath;
}

const scratch = resolve('.tmp');
await mkdir(scratch, { recursive: true });
const cwd = await mkdtemp(join(scratch, 'packed-mcp-'));
const notes = join(cwd, 'notes');
const config = join(cwd, 'config');
await mkdir(notes);
await mkdir(config);
await writeFile(join(config, 'config.json'), JSON.stringify({ projects: { fixture: { path: notes, mode: 'local' } }, default_project: 'fixture' }));

const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^BASIC_MEMORY_/i.test(name)));
Object.assign(env, {
  BASIC_MEMORY_CONFIG_DIR: config, BASIC_MEMORY_INDEX_CHANGES: 'false', BASIC_MEMORY_AUTO_UPDATE: 'false',
  BASIC_MEMORY_SEMANTIC_EMBEDDING_CACHE_DIR: join(cwd, 'models'), DO_NOT_TRACK: '1',
});
const child = spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
const pending = new Map();
const results = createInterface({ input: child.stdout, crlfDelay: Infinity });
let nextId = 0;
let stderr = '';
let failure;
child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-5000); });
child.stdin.on('error', error => { failure ??= error; });
child.on('error', error => { failure ??= error; });
const exited = new Promise(resolveExit => child.once('close', (code, signal) => {
  for (const { reject } of pending.values()) reject(failure ?? new Error(`MCP exited (${signal ?? code})`));
  resolveExit(code);
}));
results.on('line', line => {
  let message;
  try { message = JSON.parse(line); }
  catch (error) { failure = error; child.stdin.end(); return; }
  if (message.method || !pending.has(message.id)) return;
  const { resolve, reject } = pending.get(message.id);
  pending.delete(message.id);
  if (message.error) reject(new Error(message.error.message)); else resolve(message.result);
});
const send = message => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const call = (method, params = {}) => new Promise((resolveCall, reject) => {
  const id = ++nextId;
  pending.set(id, { resolve: resolveCall, reject });
  send({ id, method, params });
});
const timeout = setTimeout(() => {
  failure = new Error('Basic Memory smoke test timed out');
  child.stdin.end();
  for (const { reject } of pending.values()) reject(failure);
}, 180_000);

try {
  const init = await call('initialize', { protocolVersion: '2024-11-05', capabilities: {},
    clientInfo: { name: 'distribution-smoke-test', version: '1' } });
  assert.equal(init.serverInfo.name, 'Basic Memory');
  send({ method: 'notifications/initialized' });
  const { tools } = await call('tools/list');
  assert.ok(tools.some(tool => tool.name === 'bm_project'));
  assert.ok(tools.some(tool => tool.name === 'bm_fields'));
  const projects = await call('tools/call', { name: 'bm_project', arguments: { command: 'list', output_format: 'json' } });
  assert.ok(!projects.isError, JSON.stringify(projects));
  assert.match(JSON.stringify(projects), /fixture/);
  if (checkWrite) {
    const response = await call('tools/call', { name: 'bm_write', arguments: {
      project: 'fixture', identifier: 'shutdown-test.md',
      content: '---\ntags: [two words]\n---\n# Shutdown test\n\nSynthetic note.',
    } });
    assert.ok(!response.isError, JSON.stringify(response));
    const inventory = await call('tools/call', { name: 'bm_fields', arguments: {
      project: 'fixture', fields: ['tags'], output_format: 'json',
    } });
    assert.ok(!inventory.isError, JSON.stringify(inventory));
    assert.deepEqual(inventory.structuredContent.result.fields, [
      { name: 'tags', distinct: 1, values: [{ value: 'two words', count: 1 }] },
    ]);
  }
  console.log(JSON.stringify({ server: init.serverInfo.name, tools: tools.length, fixtureProject: true }));
} catch (error) {
  throw new Error(`${error.message}\n${stderr}`, { cause: error });
} finally {
  child.stdin.end();
  const code = await exited;
  clearTimeout(timeout);
  assert.equal(code, 0, stderr);
}
if (checkWrite) {
  assert.match(await readFile(join(notes, 'shutdown-test.md'), 'utf8'), /Synthetic note/);
  console.log('The test note survived shutdown.');
}
