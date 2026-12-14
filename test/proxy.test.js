import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { StdioProxy } from '../proxy.js';

const fixture = String.raw`
import { createInterface } from 'node:readline';
const cacheMiss = () => {
  console.error('basic-memory was not found in the cache and network was disabled');
  process.exitCode = 1;
};
if (process.argv[1] === 'cache-miss') {
  await new Promise(done => setTimeout(done, 100));
  cacheMiss();
  process.exit();
}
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
  if (request.method === 'tools/call' && process.argv[1] === 'crash-after-tool') {
    cacheMiss();
    process.exit();
  }
  if (request.method === 'tools/list') {
    if (process.argv[1] === 'upstream-status') {
      const result = request.params.cursor
        ? { tools: [{ name: 'bm_status', description: 'Native Basic Memory status' }] }
        : { tools: [{ name: 'bm_project_list' }], nextCursor: 'status-page' };
      send({ id: request.id, result });
      return;
    }
    send({ id: request.id, result: { tools: [{ name: 'bm_project_list' }, { name: 'bm_find' }], extra: 'retained' } });
    return;
  }
  if (request.method === 'tools/call') {
    const { name } = request.params;
    if (process.argv[1] === 'upstream-status' && name === 'bm_status') {
      send({ id: request.id, result: { structuredContent: { upstream: true } } });
      return;
    }
    if (process.argv[1] === 'search-pages') {
      send({ id: request.id, result: request.params.arguments.fixtureResult, extra: 'envelope' });
      return;
    }
    const payload = name === 'bm_project_list'
      ? { projects: [{ name: 'fixture', path: process.argv[2], external_id: 'project-1', source: 'local' }] }
      : name === 'bm_find' ? { nodes: [{ type: 'file', file_path: 'sample.md' }] } : null;
    if (payload) {
      send({ id: request.id, result: { structuredContent: { result: payload } } });
      return;
    }
  }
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

const nativeFixture = String.raw`
import { appendFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(1);
if (args[0] === 'wait') {
  writeFileSync(args[1], String(process.pid));
  setInterval(() => {}, 1000);
} else if (args[0] === 'status' && process.env.BM_STATUS_FIXTURE) {
  appendFileSync(process.env.BM_STATUS_CALLS, args.join(' ') + '\n');
  if (args.includes('--project=failed')) {
    console.error('Status unavailable');
    process.exitCode = 1;
  } else if (args.includes('--project=unknown-schema')) {
    console.log('{"readiness":{"stages":[]}}');
  } else {
    const status = JSON.parse(process.env.BM_STATUS_FIXTURE);
    if (args.includes('--project=files')) status.readiness.stages[0].phase = 'pending';
    console.log(JSON.stringify(status));
  }
} else {
  console.log(JSON.stringify({ args, cwd: process.cwd(), environment: process.env.BM_NATIVE_FIXTURE }));
  console.error('fixture stderr');
  if (args[0] === 'fail') process.exitCode = 12;
}
`;

async function until(condition) {
  const expires = Date.now() + 6000;
  while (!condition()) {
    if (Date.now() > expires) throw new Error('Fixture timed out');
    await sleep(10);
  }
}

function setup(t, mode = '', root = '', options = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const proxy = new StdioProxy({
    command: process.execPath, args: ['--input-type=module', '-e', fixture, mode, root], shutdownMs: 700, ...options,
  });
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

test('the standalone launcher forwards real operations for the current session', async t => {
  const s = setup(t);
  await s.initialize();
  const child = s.proxy.child;
  await sleep(300);
  const params = { name: 'sample', arguments: { text: 'zażółć' } };
  const reply = await s.call(2, 'tools/call', params);
  assert.equal(reply.result.initialized, true);
  assert.equal(reply.result.pid, child.pid);
  assert.deepEqual(reply.result.params, params);
});

const backendArgs = mode => ['--input-type=module', '-e', fixture, mode];

test('a uv cache miss falls back to online and replays pending discovery', async t => {
  let refreshes = 0;
  const s = setup(t, '', '', { offlineArgs: backendArgs('cache-miss'), onOfflineTool: () => { refreshes++; } });
  const pending = s.call(1, 'server/discover');
  await until(() => s.proxy.child !== null);
  const offline = s.proxy.child;
  const [discovery, tools] = await Promise.all([pending, s.call(2, 'tools/list')]);
  assert.notEqual(s.proxy.child.pid, offline.pid);
  assert.equal(discovery.result.pid, s.proxy.child.pid);
  assert.ok(tools.result.tools.some(tool => tool.name === 'bm_fields'));
  await s.call(3, 'tools/call', { name: 'sample', arguments: {} });
  assert.equal(refreshes, 0);
});

test('discovery alone does not schedule a refresh', async t => {
  let refreshes = 0;
  const s = setup(t, '', '', { offlineArgs: backendArgs(''), onOfflineTool: () => { refreshes++; } });
  await s.initialize();
  await s.call(2, 'tools/list');
  s.input.end();
  assert.equal(await s.proxy.done, 0);
  assert.equal(refreshes, 0);
});

test('the first completed offline tool call schedules one refresh while the backend is alive', async t => {
  let refreshes = 0;
  const s = setup(t, '', '', { offlineArgs: backendArgs(''), onOfflineTool: () => {
    assert.ok(s.proxy.child);
    refreshes++;
  } });
  await s.initialize();
  assert.equal(refreshes, 0);
  const tool = { name: 'sample', arguments: {} };
  await s.call(2, 'tools/call', tool);
  await s.call(3, 'tools/call', tool);
  assert.equal(refreshes, 1);
});

test('legacy ping works without starting the backend', async t => {
  const s = setup(t, '', '', { offlineArgs: backendArgs('cache-miss') });
  assert.deepEqual((await s.call(1, 'ping')).result, {});
  assert.equal(s.proxy.child, null);
  s.input.end();
  assert.equal(await s.proxy.done, 0);
});

test('a cache-like failure after forwarding an operation closes the session without retry', async t => {
  const s = setup(t, '', '', { offlineArgs: backendArgs('crash-after-tool') });
  s.send({ id: 1, method: 'tools/call', params: { name: 'write', arguments: {} } });
  assert.equal(await s.proxy.done, 1);
  assert.equal(s.proxy.child, null);
  assert.deepEqual(s.messages, []);
});

test('warns about identical hits while preserving the entire Basic Memory page', async t => {
  const s = setup(t, 'search-pages');
  await s.initialize();
  const hit = { external_id: 'note-1', file_path: 'sample.md', score: 3 };
  const differentScore = { ...hit, score: 2 };
  const page = { results: [hit, { score: 3, file_path: 'sample.md', external_id: 'note-1' }, differentScore],
    current_page: 2, page_size: 3, total: 17, total_is_exact: true, has_more: true, extra: ['retained', 'retained'] };
  const result = {
    resultType: 'complete',
    structuredContent: { result: page, extra: true },
    content: [{ type: 'text', text: JSON.stringify(page), annotations: { priority: 1 } }],
    _meta: { retained: true },
  };
  const warning = 'Basic Memory returned 1 duplicate entry on this page. ' +
    'For the affected local project, use bm_native_cli to run doctor --project <project>. ' +
    'If it reports duplicate index rows, run reindex --search --full --project <project> through bm_native_cli.';
  const annotated = { warning, ...page };
  for (const [index, name] of ['bm_search', 'bm_find'].entries()) {
    const response = await s.call(2 + index, 'tools/call', {
      name, arguments: { output_format: 'json', fixtureResult: result },
    });
    assert.equal(response.extra, 'envelope');
    assert.deepEqual(response.result, {
      ...result,
      structuredContent: { ...result.structuredContent, result: annotated },
      content: [{ ...result.content[0], text: JSON.stringify(annotated) }],
    });
  }

  const changedFormat = { ...result, content: [{ type: 'text', text: 'Unrecognized representation' }] };
  const cases = [
    ['bm_search', 'json', changedFormat],
    ['bm_search', 'text', result],
    ['other_search', 'json', result],
    ['bm_search', 'json', { ...result, isError: true }],
  ];
  for (const [index, [name, output_format, fixtureResult]] of cases.entries()) {
    const response = await s.call(4 + index, 'tools/call', { name, arguments: { output_format, fixtureResult } });
    assert.deepEqual(response.result, fixtureResult);
  }

  const upstreamWarning = { ...page, warning: 'Original warning' };
  const upstreamComment = { ...page, comment: 'Original comment' };
  const noDuplicates = { ...page, results: [hit, differentScore] };
  for (const [index, [original, expected]] of [
    [upstreamWarning, upstreamWarning],
    [upstreamComment, { ...upstreamComment, warning }],
    [noDuplicates, noDuplicates],
  ].entries()) {
    const fixtureResult = {
      ...result,
      structuredContent: { ...result.structuredContent, result: original },
      content: [{ ...result.content[0], text: JSON.stringify(original) }],
    };
    const response = await s.call(8 + index, 'tools/call', {
      name: 'bm_search', arguments: { output_format: 'json', fixtureResult },
    });
    assert.deepEqual(response.result.structuredContent.result, expected);
    assert.deepEqual(JSON.parse(response.result.content[0].text), expected);
  }
});

test('native CLI passes argv and cwd and reports help, output, and errors', async t => {
  await mkdir('.tmp', { recursive: true });
  const cwd = await mkdtemp(resolve('.tmp', 'native cli-'));
  const s = setup(t, '', '', {
    nativeArgs: ['--input-type=module', '-e', nativeFixture, '--'],
    env: { ...process.env, BM_NATIVE_FIXTURE: 'inherited' },
  });
  await s.initialize();
  const discovery = (await s.call(2, 'tools/list')).result;
  const tool = discovery.tools.find(entry => entry.name === 'bm_native_cli');
  assert.equal(tool.annotations.destructiveHint, true);
  const method = 'tools/call';
  const call = (id, args) => s.call(id, method, { name: tool.name, arguments: args });
  const empty = (await call(3)).result;
  assert.deepEqual(JSON.parse(empty.structuredContent.stdout).args, ['--help']);
  const args = ['fail', '--project', 'Project with spaces', '&', 'x|y', ''];
  const failure = (await call(4, { args, cwd })).result;
  assert.equal(failure.isError, true);
  assert.equal(failure.structuredContent.exit_code, 12);
  assert.equal(failure.structuredContent.stderr.trim(), 'fixture stderr');
  assert.deepEqual(JSON.parse(failure.structuredContent.stdout), { args, cwd, environment: 'inherited' });
  assert.deepEqual(JSON.parse(failure.content[0].text), failure.structuredContent);
  const invalid = (await call(5, { args: 'doctor' })).result;
  assert.equal(invalid.isError, true);
  assert.match(invalid.content[0].text, /array of strings/);
});

test('index status warns only for relevant pending stages while the backend is fresh', async t => {
  await mkdir('.tmp', { recursive: true });
  const cwd = await mkdtemp(resolve('.tmp', 'index-status-'));
  const calls = join(cwd, 'status-calls');
  const readiness = {
    phase: 'pending',
    stages: [
      { name: 'files', phase: 'idle' },
      { name: 'relations', phase: 'idle' },
      { name: 'embeddings', phase: 'pending' },
    ],
  };
  const s = setup(t, 'search-pages', '', {
    nativeArgs: ['--input-type=module', '-e', nativeFixture, '--'],
    env: { ...process.env, BM_STATUS_CALLS: calls, BM_STATUS_FIXTURE: JSON.stringify({ readiness }) },
  });
  await s.initialize();
  const catalog = (await s.call(2, 'tools/list')).result;
  assert.ok(catalog.tools.some(tool => tool.name === 'bm_status' && tool.annotations.readOnlyHint));
  const page = { results: [{ external_id: 'note-1' }], current_page: 1, page_size: 10, total: 1, has_more: false };
  const fixtureResult = {
    structuredContent: { result: page },
    content: [{ type: 'text', text: JSON.stringify(page) }],
  };
  const search = async (id, scope) => (await s.call(id, 'tools/call', {
    name: 'bm_search', arguments: { output_format: 'json', fixtureResult, ...scope },
  })).result;
  const warned = await search(3, { project: 'fixture', mode: 'hybrid' });
  const annotated = warned.structuredContent.result;
  assert.match(annotated.warning, /incomplete.*bm_status/);
  assert.equal(Object.keys(annotated)[0], 'warning');
  assert.deepEqual(JSON.parse(warned.content[0].text), annotated);
  assert.deepEqual(annotated.results, page.results);
  assert.deepEqual(await search(4, { project: 'fixture', mode: 'text' }), fixtureResult);
  assert.deepEqual(await search(5, { project: 'failed' }), fixtureResult);
  assert.deepEqual(await search(6, { all_projects: true }), fixtureResult);
  const pendingFiles = await search(7, { project: 'files', mode: 'text' });
  assert.match(pendingFiles.structuredContent.result.warning, /incomplete.*bm_status/);
  assert.deepEqual(await search(8, { project: 'unknown-schema' }), fixtureResult);
  s.proxy.backendStartedAt -= 10 * 60_000;
  assert.deepEqual(await search(9, { project: 'fixture', mode: 'hybrid' }), fixtureResult);
  const status = await s.call(10, 'tools/call', { name: 'bm_status', arguments: { project: 'fixture' } });
  assert.deepEqual(status.result.structuredContent, { readiness });
  for (const [index, project] of ['failed', 'unknown-schema'].entries()) {
    const unavailable = await s.call(11 + index, 'tools/call', { name: 'bm_status', arguments: { project } });
    assert.equal(unavailable.result.isError, true);
    assert.match(unavailable.result.content[0].text, /Could not retrieve bm_status.*bm_native_cli/);
  }
  assert.deepEqual((await readFile(calls, 'utf8')).trim().split(/\r?\n/), [
    'status --json --project=fixture',
    'status --json --project=fixture',
    'status --json --project=failed',
    'status --json --project=files',
    'status --json --project=unknown-schema',
    'status --json --project=fixture',
    'status --json --project=failed',
    'status --json --project=unknown-schema',
  ]);
});

test('passes through a native bm_status discovered on a later catalog page', async t => {
  const s = setup(t, 'upstream-status', '', { nativeArgs: ['--input-type=module', '-e', nativeFixture, '--'] });
  await s.initialize();
  const first = (await s.call(2, 'tools/list')).result;
  assert.ok(!first.tools.some(tool => tool.name === 'bm_status'));
  const second = (await s.call(3, 'tools/list', { cursor: first.nextCursor })).result;
  assert.deepEqual(second.tools, [{ name: 'bm_status', description: 'Native Basic Memory status' }]);
  const status = await s.call(4, 'tools/call', { name: 'bm_status', arguments: { project: 'fixture' } });
  assert.deepEqual(status.result.structuredContent, { upstream: true });
});

test('cancelling or disconnecting stops a running native CLI command', async t => {
  await mkdir('.tmp', { recursive: true });
  const cwd = await mkdtemp(resolve('.tmp', 'native-cancel-'));
  const s = setup(t, '', '', { nativeArgs: ['--input-type=module', '-e', nativeFixture, '--'] });
  await s.initialize();
  for (const id of [2, 3]) {
    const pidFile = join(cwd, `${id}.pid`);
    s.send({ id, method: 'tools/call', params: { name: 'bm_native_cli', arguments: { args: ['wait', pidFile] } } });
    const deadline = Date.now() + 6000;
    while (!(await stat(pidFile).catch(() => null))?.size) {
      assert.ok(Date.now() < deadline, 'Native CLI fixture did not start');
      await sleep(10);
    }
    const pid = Number(await readFile(pidFile, 'utf8'));
    assert.ok(Number.isInteger(pid) && pid > 0);
    if (id === 2) s.send({ method: 'notifications/cancelled', params: { requestId: id } });
    else s.input.end();
    await until(() => {
      try { process.kill(pid, 0); return false; }
      catch (error) {
        if (error.code !== 'ESRCH') throw error;
        return true;
      }
    });
    assert.equal(s.messages.some(message => message.id === id), false);
  }
});

test('client and server requests can overlap on the standalone transport', async t => {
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
});

test('upstream crash ends the wrapper session', async t => {
  const s = setup(t);
  await s.initialize();
  s.send({ id: 2, method: 'crash' });
  assert.equal(await s.proxy.done, 7);
  assert.equal(s.proxy.child, null);
});

test('tools/list exposes bm_fields and tools/call returns its inventory without leaking internal replies', async t => {
  await mkdir('.tmp', { recursive: true });
  const root = await mkdtemp(resolve('.tmp', 'fields-rpc-'));
  await writeFile(join(root, 'sample.md'), '---\ntags: [prawo karne]\n---\n');
  const s = setup(t, '', root);
  await s.initialize();
  const catalog = (await s.call(2, 'tools/list')).result;
  assert.equal(catalog.extra, 'retained');
  assert.deepEqual(catalog.tools.map(tool => tool.name), ['bm_project_list', 'bm_find', 'bm_fields']);
  const response = await s.call(3, 'tools/call', { name: 'bm_fields', arguments: { project: 'fixture', output_format: 'json' } });
  assert.deepEqual(response.result.structuredContent.result.fields, [
    { name: 'tags', distinct: 1, values: [{ value: 'prawo karne', count: 1 }] },
  ]);
  assert.deepEqual(s.messages.map(m => m.id), [1, 2, 3]);
});

test('disconnect terminates an upstream that hangs after stdin closes', async t => {
  const s = setup(t, 'hang');
  await s.initialize();
  const child = s.proxy.child;
  s.input.end();
  await until(() => !s.proxy.child);
  assert.ok(child.signalCode || child.exitCode !== 0);
});
