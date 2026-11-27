import assert from 'node:assert/strict';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { StdioProxy } from '../proxy.js';

const fixture = String.raw`
import { createInterface } from 'node:readline';
const lines = createInterface({ input: process.stdin });
const send = value => console.log(JSON.stringify({ jsonrpc: '2.0', ...value }));
let initialized = false;
lines.on('line', line => {
  const request = JSON.parse(line);
  if (request.method === 'notifications/initialized') { initialized = true; return; }
  if (request.method === 'initialize') {
    send({ id: request.id, result: { protocolVersion: request.params.protocolVersion, capabilities: { tools: {} },
      serverInfo: { name: 'fixture', version: '1' } } });
    return;
  }
  if (request.method === 'crash') process.exit(7);
  if (request.method === 'sampling') {
    send({ id: 'server', method: 'sampling/createMessage', params: { sample: true } });
  }
  if (!request.method) {
    send({ method: 'notifications/fixture', params: request.result });
    return;
  }
  const reply = () => send({ id: request.id, result: { initialized, pid: process.pid, params: request.params } });
  if (request.method === 'slow') setTimeout(reply, 160); else reply();
});
lines.on('close', () => {
  if (process.argv[1] === 'hang') setInterval(() => {}, 1000);
  else setTimeout(() => process.stderr.write('fixture drained\n'), 100);
});
`;

async function until(condition) {
  const expires = Date.now() + 6000;
  while (!condition()) {
    if (Date.now() > expires) throw new Error('Fixture timed out');
    await sleep(10);
  }
}

function setup(t, mode = '') {
  const input = new PassThrough();
  const output = new PassThrough();
  const proxy = new StdioProxy({ command: process.execPath, args: ['--input-type=module', '-e', fixture, mode],
    discoveryMs: 70, idleMs: 250, shutdownMs: 700 });
  const messages = [];
  createInterface({ input: output }).on('line', line => messages.push(JSON.parse(line)));
  proxy.connect(input, output);
  t.after(async () => { input.end(); await proxy.close(); output.end(); });
  const send = message => input.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  const call = async (id, method, params = {}) => {
    send({ id, method, params });
    await until(() => messages.some(m => m.id === id && !m.method));
    return messages.find(m => m.id === id && !m.method);
  };
  const initialize = async () => {
    await call(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {} });
    send({ method: 'notifications/initialized', params: { _meta: { fixture: true } } });
  };
  return { proxy, input, messages, send, call, initialize };
}

test('idle shutdown waits for cleanup and restarts using the original handshake', async t => {
  const s = setup(t);
  await s.initialize();
  const first = await s.call(2, 'tools/list');
  const child = s.proxy.child;
  await until(() => !s.proxy.child);
  assert.equal(child.exitCode, 0);
  const params = { name: 'sample', arguments: { text: 'zażółć' } };
  const restarted = await s.call('new-call', 'tools/call', params);
  assert.equal(restarted.result.initialized, true);
  assert.notEqual(restarted.result.pid, first.result.pid);
  assert.deepEqual(restarted.result.params, params);
  assert.equal(s.messages.length, 3);
});

test('outstanding client and server requests prevent idle shutdown', async t => {
  const s = setup(t);
  await s.initialize();
  const slow = s.call(2, 'slow');
  const discovery = s.call(3, 'tools/list');
  await discovery;
  assert.ok((await slow).result);
  await s.call(4, 'sampling');
  await sleep(300);
  assert.ok(s.proxy.child);
  s.send({ id: 'server', result: { answer: true } });
  await until(() => s.messages.some(m => m.method === 'notifications/fixture'));
  assert.deepEqual(s.messages.find(m => m.method === 'notifications/fixture').params, { answer: true });
  await until(() => !s.proxy.child);
});

test('upstream crash resolves outstanding calls and allows the next request to restart it', async t => {
  const s = setup(t);
  await s.initialize();
  const error = await s.call(2, 'crash');
  assert.equal(error.error.code, -32603);
  assert.ok((await s.call(3, 'tools/list')).result.initialized);
});

test('disconnect terminates an upstream that hangs after stdin closes', async t => {
  const s = setup(t, 'hang');
  await s.initialize();
  const child = s.proxy.child;
  s.input.end();
  await until(() => !s.proxy.child);
  assert.ok(child.signalCode || child.exitCode !== 0);
});
