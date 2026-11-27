import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { DiscoveryCache, launchKey, protocolKey } from '../discovery-cache.js';
import { StdioProxy } from '../proxy.js';

const legacy = { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'fixture-client', version: '1' } };
const modern = { _meta: { [protocolKey]: '2026-07-28' } };
const launcherEnv = value => ({
  PATH: `path-${value}`, INIT_CWD: `cwd-${value}`,
  npm_config_local_prefix: `prefix-${value}`, npm_package_json: `package-${value}`,
});
const fixture = String.raw`
import { appendFileSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const [starts, versionFile] = process.argv.slice(1);
appendFileSync(starts, 'started\n');
const version = readFileSync(versionFile, 'utf8');
const serverInfo = { name: 'Fixture server', version };
const capabilities = { tools: { listChanged: true } };
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
let initialized = false;
let tool = 'first';
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  const modern = Boolean(params?._meta?.['io.modelcontextprotocol/protocolVersion']);
  const meta = { 'io.modelcontextprotocol/serverInfo': serverInfo, 'fixture/extra': { number: 1 } };
  const modernFields = { _meta: meta, resultType: 'complete', cacheScope: 'private', ttlMs: 0,
    extraResultField: { format: 'fixture' } };
  if (method === 'notifications/initialized') { initialized = true; return; }
  if (method === 'notifications/cancelled') {
    send({ method: 'notifications/message', params: { data: params.requestId } });
    return;
  }
  if (method === 'initialize') return send({ id, result: {
    protocolVersion: params.protocolVersion === '2024-11-05' ? '2024-11-05' : '2025-11-25',
    serverInfo, capabilities, instructions: 'Example instructions', extraInitializationField: { example: true },
  } });
  if (method === 'server/discover' && process.env.FIXTURE_LEGACY_ONLY === '1') {
    return send({ id, error: { code: -32601, message: 'Method not found' } });
  }
  if (method === 'server/discover') return send({ id, result: {
    supportedVersions: ['2026-07-28'], capabilities, ...modernFields,
  } });
  if (method === 'tools/list') return send({ id, result: {
    tools: [{ name: tool, description: 'Example tool',
      inputSchema: { type: 'object', properties: { sessionId: { type: 'string' } } },
      outputSchema: { type: 'object' }, annotations: { readOnlyHint: true }, _meta: { example: true }, extraToolField: 7 }],
    ...(modern ? modernFields : {}),
  } });
  const lists = { 'prompts/list': 'prompts', 'resources/list': 'resources', 'resources/templates/list': 'resourceTemplates' };
  if (Object.hasOwn(lists, method)) return send({ id, result: { [lists[method]]: [], ...(modern ? modernFields : {}) } });
  if (method === 'change') {
    tool = 'changed';
    send({ method: 'notifications/tools/list_changed' });
    return send({ id, result: {} });
  }
  if (method === 'wait-for-cancel') return;
  if (method === 'tools/call') return send({ id, result: {
    initialized, callId: process.env.CODEX_TOOL_CALL_ID, version, args: params.arguments, cwd: process.cwd(),
    launcher: Object.fromEntries(${JSON.stringify(Object.keys(launcherEnv('')))}.map(name => [name, process.env[name]])),
  } });
  send({ id, error: { code: -32601, message: 'Method not found' } });
});
`;
const wrapper = `
  import { StdioProxy } from ${JSON.stringify(new URL('../proxy.js', import.meta.url).href)};
  import { DiscoveryCache } from ${JSON.stringify(new URL('../discovery-cache.js', import.meta.url).href)};
  const [directory, fixture, starts, version] = process.argv.slice(1);
  const launch = { command: process.execPath, args: ['--input-type=module', '-e', fixture, starts, version], env: process.env };
  new StdioProxy({ ...launch, cache: new DiscoveryCache(launch, { directory }), shutdownMs: 700 }).connect(process.stdin, process.stdout);
`;

async function directory() {
  await mkdir('.tmp', { recursive: true });
  const root = await mkdtemp(resolve('.tmp', 'discovery-'));
  const paths = { root, starts: join(root, 'starts'), version: join(root, 'version') };
  await writeFile(paths.version, '1');
  return paths;
}

test('opted-in MCP startups append the original environment to one private JSONL file', async () => {
  const { root } = await directory();
  const cache = join(root, 'basic-memory', 'discovery');
  const log = join(cache, 'env-startup.jsonl');
  const entryPoint = fileURLToPath(new URL('../cli.js', import.meta.url));
  await mkdir(cache, { recursive: true, mode: 0o700 });
  const start = async value => {
    const child = spawn(process.execPath, [entryPoint], {
      env: { ...launcherEnv(value), SystemRoot: process.env.SystemRoot, TEMP: root, TMP: root, TMPDIR: root, CODEX_TOOL_CALL_ID: value },
      stdio: 'ignore', windowsHide: true,
    });
    assert.deepEqual(await once(child, 'exit'), [0, null]);
    return child.pid;
  };
  await start('disabled');
  await assert.rejects(stat(log), { code: 'ENOENT' });

  await writeFile(join(cache, 'capture-env'), '');
  const values = ['first\nfixture', 'second-fixture'];
  const pids = await Promise.all(values.map(start));
  const records = (await readFile(log, 'utf8')).trimEnd().split('\n').map(line => JSON.parse(line));
  assert.equal(records.length, 2);
  for (const [index, pid] of pids.entries()) {
    const record = records.find(item => item.pid === pid);
    assert.equal(record.env.CODEX_TOOL_CALL_ID, values[index]);
    for (const [name, value] of Object.entries(launcherEnv(values[index]))) assert.equal(record.env[name], value);
    assert.ok(Number.isFinite(Date.parse(record.startedAt)));
    assert.equal(Object.hasOwn(record.env, 'FASTEMBED_CACHE_PATH'), false);
  }
  if (process.platform !== 'win32') assert.equal((await stat(log)).mode & 0o777, 0o600);
});

function client(input, output, exit) {
  const pending = new Map();
  const notifications = [];
  let id = 0;
  createInterface({ input: output }).on('line', line => {
    const message = JSON.parse(line);
    if (message.method) notifications.push(message);
    else pending.get(message.id)?.(message);
  });
  const send = message => input.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  const request = (method, params) => new Promise((resolveRequest, reject) => {
    const number = ++id;
    const timer = setTimeout(() => { pending.delete(number); reject(new Error(`Timed out: ${method}`)); }, 6500);
    pending.set(number, value => { clearTimeout(timer); pending.delete(number); resolveRequest(value); });
    send({ id: number, method, params });
  });
  return { request, send, notifications, async close() { input.end(); await exit; } };
}

function subprocess(t, paths, callId, cwd) {
  const overrides = launcherEnv(callId);
  const overrideNames = new Set(Object.keys(overrides).map(name => name.toUpperCase()));
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !overrideNames.has(name.toUpperCase())));
  const child = spawn(process.execPath, ['--input-type=module', '-e', wrapper, paths.root, fixture, paths.starts, paths.version], {
    cwd, env: { ...inherited, ...overrides, CODEX_TOOL_CALL_ID: callId, FIXTURE_LEGACY_ONLY: '1' },
    stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true,
  });
  const exit = once(child, 'exit');
  const connection = client(child.stdin, child.stdout, exit);
  t.after(() => connection.close());
  return connection;
}

async function init(connection, params = legacy) {
  const response = await connection.request('initialize', params);
  assert.ok(response.result, JSON.stringify(response.error));
  connection.send({ method: 'notifications/initialized' });
  return response.result;
}

async function startCount(paths) {
  try { return (await readFile(paths.starts, 'utf8')).trim().split('\n').length; }
  catch (error) { if (error.code === 'ENOENT') return 0; throw error; }
}

function inProcess(t, paths, options = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const launch = { command: process.execPath, args: ['--input-type=module', '-e', fixture, paths.starts, paths.version],
    env: { ...process.env, FIXTURE_LEGACY_ONLY: '0' } };
  const cache = new DiscoveryCache(launch, { directory: paths.root });
  const proxy = new StdioProxy({ ...launch, cache, discoveryMs: 1000, idleMs: 1200, ...options });
  const connection = client(input, output);
  proxy.connect(input, output);
  t.after(async () => { input.end(); await proxy.close(); output.end(); });
  return { ...connection, proxy, cache };
}

test('proxies in different working directories share discovery and the backend keeps the caller working directory', async t => {
  const paths = await directory();
  const cold = subprocess(t, paths, 'first-call-id', paths.root);
  assert.deepEqual((await cold.request('ping')).result, {});
  assert.equal(await startCount(paths), 0);
  assert.equal((await cold.request('server/discover', modern)).error.code, -32601);
  const first = await init(cold);
  const listed = (await cold.request('tools/list')).result;
  assert.equal(listed.tools[0].description, 'Example tool');
  await cold.close();

  const warmCwd = join(paths.root, 'another-working-directory');
  await mkdir(warmCwd);
  const warm = subprocess(t, paths, 'second-call-id', warmCwd);
  assert.equal((await warm.request('server/discover', modern)).error.code, -32601);
  assert.deepEqual(await init(warm), first);
  assert.deepEqual((await warm.request('tools/list')).result, listed);
  assert.equal(await startCount(paths), 1);
  const response = await warm.request('tools/call', { name: 'first', arguments: { example: true } });
  assert.deepEqual(response.result, { initialized: true, callId: 'second-call-id', version: '1', args: { example: true },
    cwd: await realpath(warmCwd), launcher: launcherEnv('second-call-id') });
  assert.equal(await startCount(paths), 2);
});

test('the launch digest includes environment and arguments with platform-specific name handling', () => {
  const original = { command: 'uvx', args: ['basic-memory', 'mcp'], cwd: process.cwd(),
    env: { A: 'one', B: 'two', CODEX_TOOL_CALL_ID: 'first', OPTIONAL: 'abc' }, excludeEnv: ['OPTIONAL'], platform: 'win32' };
  const key = launchKey(original);
  assert.match(key, /^[0-9a-f]{64}$/);
  assert.equal(key, launchKey({ ...original, env: { codex_tool_call_id: 'second', optional: 'xyz', b: 'two', a: 'one' } }));
  assert.notEqual(key, launchKey({ ...original, env: { ...original.env, B: 'different' } }));
  assert.notEqual(key, launchKey({ ...original, command: 'other-uvx' }));
  assert.notEqual(key, launchKey({ ...original, args: ['basic-memory', 'mcp', 'extra'] }));
  assert.equal(key, launchKey({ ...original, cwd: join(process.cwd(), 'other') }));
  assert.notEqual(key, launchKey({ ...original, platform: 'linux', env: { ...original.env, A: undefined, a: 'one' } }));
});

test('the launch digest ignores PATH, INIT_* and NPM_* case-insensitively on each platform', () => {
  const launch = { command: 'uvx', args: ['basic-memory', 'mcp'], cwd: process.cwd() };
  const stable = { BASIC_MEMORY_CONFIG_DIR: '/fixture', PATH_SUFFIX: 'kept' };
  const first = { ...stable, ...launcherEnv('first'), INIT_OTHER: 'one', NPM_OTHER: 'one', CODEX_TOOL_CALL_ID: 'a' };
  const second = {
    ...stable, pAtH: 'new-path', iNiT_cWd: 'new-cwd', Init_Other: 'two',
    NpM_Config_Local_Prefix: 'new-prefix', NPM_PACKAGE_JSON: 'new-package', npm_Other: 'two', codex_tool_call_id: 'b',
  };
  for (const platform of ['win32', 'linux']) {
    const key = launchKey({ ...launch, platform, env: first });
    assert.equal(key, launchKey({ ...launch, platform, env: second }));
    assert.notEqual(key, launchKey({ ...launch, platform, env: { ...second, BASIC_MEMORY_CONFIG_DIR: '/another' } }));
    assert.notEqual(key, launchKey({ ...launch, platform, env: { ...second, PATH_SUFFIX: 'changed' } }));
  }
});

test('malformed and expired entries miss, while hits preserve expiry and stale writes cannot undo invalidation', async () => {
  const paths = await directory();
  const launch = { command: 'fixture', args: [], env: { PASSWORD: 'synthetic-secret' } };
  const cache = new DiscoveryCache(launch, { directory: paths.root, ttlMs: 10000 });
  const request = { key: 'fixture-key', method: 'initialize', modern: false, generation: cache.generation() };
  const payload = { result: { protocolVersion: '2025-11-25', capabilities: {}, serverInfo: { name: 'fixture', version: '1' } } };
  cache.save(request, { result: { ...payload.result, mcpSessionId: 'do-not-store' } });
  assert.equal(cache.get(request.key, request.method), null);
  cache.save(request, payload);
  const before = await readFile(cache.file, 'utf8');
  assert.ok(!before.includes('synthetic-secret'));
  const entry = JSON.parse(before).entries[request.key];
  assert.equal(entry.expiresAt - entry.createdAt, 10000);
  assert.equal(new DiscoveryCache(launch, { directory: paths.root }).ttlMs, 600_000);
  assert.deepEqual(cache.get(request.key, request.method), payload);
  assert.equal(await readFile(cache.file, 'utf8'), before);
  const expired = JSON.parse(before);
  expired.entries[request.key].expiresAt = Date.now() - 1;
  await writeFile(cache.file, JSON.stringify(expired));
  assert.equal(cache.get(request.key, request.method), null);
  await writeFile(cache.file, 'broken json');
  assert.equal(cache.get(request.key, request.method), null);
  cache.save(request, payload);
  cache.invalidate();
  cache.save(request, payload);
  assert.equal(cache.get(request.key, request.method), null);
});

test('ping and cached discovery leave the idle deadline alone and forward list changes', async t => {
  const paths = await directory();
  const s = inProcess(t, paths);
  await init(s);
  const first = await s.request('tools/list');
  const deadline = s.proxy.timer;
  assert.ok(deadline);
  assert.equal(s.proxy.delay, s.proxy.discoveryMs);
  assert.deepEqual((await s.request('ping')).result, {});
  assert.deepEqual((await s.request('tools/list')).result, first.result);
  assert.equal(s.proxy.timer, deadline);
  await s.request('change');
  assert.equal(s.proxy.delay, s.proxy.idleMs);
  assert.ok(s.notifications.some(message => message.method === 'notifications/tools/list_changed'));
  assert.equal((await s.request('tools/list')).result.tools[0].name, 'changed');
});

test('a changed upstream version invalidates the shared catalogue when the next operation wakes it', async t => {
  const paths = await directory();
  const first = inProcess(t, paths);
  await init(first);
  await first.request('tools/list');
  await first.proxy.stop();
  await writeFile(paths.version, '2');
  const next = inProcess(t, paths);
  assert.equal((await init(next)).serverInfo.version, '1');
  assert.equal(await startCount(paths), 1);
  assert.equal((await next.request('tools/call', { name: 'first' })).result.version, '2');
  const later = inProcess(t, paths);
  assert.equal((await init(later)).serverInfo.version, '2');
  assert.equal(await startCount(paths), 2);
  await later.request('tools/list');
  assert.equal(await startCount(paths), 3);
});

test('modern discovery replays complete results for the local TTL even when upstream ttlMs is zero', async t => {
  const paths = await directory();
  const first = inProcess(t, paths);
  assert.equal((await first.request('ping', modern)).error.code, -32601);
  assert.equal(await startCount(paths), 0);
  const methods = ['server/discover', 'tools/list', 'prompts/list', 'resources/list', 'resources/templates/list'];
  const results = new Map();
  for (const method of methods) {
    const response = await first.request(method, modern);
    assert.equal(response.result.ttlMs, 0);
    results.set(method, response.result);
    assert.equal(first.proxy.delay, first.proxy.discoveryMs);
  }
  const disk = JSON.parse(await readFile(first.cache.file, 'utf8'));
  assert.equal(Object.keys(disk.entries).length, methods.length);
  for (const { createdAt, expiresAt } of Object.values(disk.entries)) assert.equal(expiresAt - createdAt, 600_000);
  await first.proxy.stop();
  const warm = inProcess(t, paths);
  assert.equal((await warm.request('ping', modern)).error.code, -32601);
  assert.equal((await warm.request('ping', modern)).error.code, -32601);
  for (const method of methods) assert.deepEqual((await warm.request(method, modern)).result, results.get(method));
  assert.equal(results.get('tools/list').tools[0].extraToolField, 7);
  assert.equal((await warm.request('ping')).error.code, -32601);
  assert.equal(await startCount(paths), 1);
  assert.equal((await warm.request('tools/call', { ...modern, name: 'first' })).result.initialized, false);
  assert.equal(await startCount(paths), 2);
  assert.equal(warm.proxy.delay, warm.proxy.idleMs);
  assert.equal(Object.keys(JSON.parse(await readFile(first.cache.file, 'utf8')).entries).length, methods.length);
});

test('transient metadata and incomplete discovery are forwarded without shared replay', async t => {
  const paths = await directory();
  const s = inProcess(t, paths);
  const progress = { _meta: { ...modern._meta, progressToken: 'fixture-progress' } };
  assert.ok((await s.request('tools/list', progress)).result);
  const response = { resultType: 'complete', tools: [] };
  const key = 'uncacheable';
  const entry = { key, method: 'tools/list', modern: true, generation: s.cache.generation() };
  for (const result of [
    { ...response, _meta: { 'vendor/session-id': 'fixture-session' } },
    { ...response, extra: { progressToken: 12 } },
    { ...response, resultType: 'input_required' },
    { ...response, nextCursor: 'fixture-page' },
  ]) {
    s.cache.save(entry, { result });
    assert.equal(s.cache.get(key, entry.method), null);
  }
  await assert.rejects(stat(s.cache.file), { code: 'ENOENT' });
});

test('cancellation reaches upstream and releases an unanswered cancelled request', async t => {
  const paths = await directory();
  const s = inProcess(t, paths, { idleMs: 150 });
  await init(s);
  s.send({ id: 71, method: 'wait-for-cancel' });
  s.send({ method: 'notifications/cancelled', params: { requestId: 71 } });
  const deadline = Date.now() + 3500;
  while (s.proxy.child && Date.now() < deadline) await sleep(20);
  assert.ok(s.notifications.some(message => message.params?.data === 71));
  assert.equal(s.proxy.child, null);
});
