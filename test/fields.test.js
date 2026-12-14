import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { findFields } from '../fields.js';

await mkdir('.tmp', { recursive: true });
const temporary = () => mkdtemp(resolve('.tmp', 'fields-'));
const legacy = callTool => ({ callTool, listTools: async () => ({ tools: [{ name: 'bm_project' }] }) });

test('aggregates indexed files, keeping multi-word tags and compact issues', async () => {
  const root = await temporary();
  await mkdir(join(root, 'notes'));
  const notes = {
    'one.md': '\ufeff---\r\ntags: [prawo karne, prawo karne, test]\r\nact: kk\r\nreview: { approved: false }\r\ndata orzeczenia: today\r\n---\r\nbody\r\n',
    'two.md': '---\ntags: prawo karne, test\nact: kpk\nreview: { approved: true }\n...',
    'plain.md': '---ish\nplain text',
    'broken.md': '---\nact: [\n---\n',
    'duplicate.md': '---\nact: kk\nact: kpk\n---\n',
    'unindexed.md': '---\nact: extra\n---\n',
  };
  await Promise.all(Object.entries(notes).map(([name, contents]) => writeFile(join(root, 'notes', name), contents)));
  const files = ['one.md', 'two.md', 'plain.md', 'broken.md', 'absent.md', 'duplicate.md'];
  const calls = [];
  const call = async (name, args) => {
    calls.push({ name, args });
    if (name === 'bm_project_list') {
      assert.deepEqual(args, { output_format: 'json' });
      return { projects: [{ name: 'fixture', external_id: 'fixture-id', local_path: root, source: 'local' }] };
    }
    assert.equal(name, 'bm_find');
    assert.equal(args.project, 'fixture-id');
    assert.equal(args.path, 'notes');
    return {
      nodes: files.slice((args.page - 1) * 3, args.page * 3).map(file => ({ type: 'file', file_path: `notes/${file}` })),
      has_more: args.page === 1,
    };
  };
  const upstream = { callTool: call, listTools: async ({ cursor }) => cursor === 'next'
    ? { tools: [{ name: 'bm_project_list' }] }
    : { tools: [{ name: 'bm_project' }], nextCursor: 'next' } };
  const response = await findFields({ project: 'fixture', path: 'notes', output_format: 'json' }, upstream, new AbortController().signal);
  const result = response.structuredContent.result;
  assert.equal(result.indexed_files, 6);
  assert.equal(result.read_files, 2);
  assert.deepEqual(result.fields, [
    { name: 'act', distinct: 2, values: [{ value: 'kk', count: 1 }, { value: 'kpk', count: 1 }] },
    { name: 'review.approved', distinct: 2, values: [{ value: false, count: 1 }, { value: true, count: 1 }] },
    { name: 'tags', distinct: 2, values: [{ value: 'prawo karne', count: 2 }, { value: 'test', count: 2 }] },
  ]);
  assert.deepEqual(result.issues, [
    { code: 'unreadable_file', count: 1, examples: ['notes/absent.md'] },
    { code: 'invalid_yaml', count: 2, examples: ['notes/broken.md', 'notes/duplicate.md'] },
    { code: 'unsupported_field_name', count: 1, examples: ['notes/one.md'] },
    { code: 'missing_frontmatter', count: 1, examples: ['notes/plain.md'] },
  ]);
  assert.deepEqual(calls.filter(x => x.name === 'bm_find').map(x => x.args.page), [1, 2]);
  const text = await findFields({ project: 'fixture', path: 'notes', value_limit: 1, fields: ['act'] }, upstream, new AbortController().signal);
  assert.match(text.content[0].text, /act: "kk" \(1\) \(\+1 more\)/);
  assert.doesNotMatch(text.content[0].text, /prawo karne/);
  const detail = await findFields({ project: 'fixture', path: 'notes', fields: ['act'], value_limit: 1, value_page: 2,
    issue_code: 'invalid_yaml', output_format: 'json' }, upstream, new AbortController().signal);
  assert.equal(detail.structuredContent.result.fields[0].values[0].value, 'kpk');
  assert.deepEqual(detail.structuredContent.result.issues[1].paths, ['notes/broken.md', 'notes/duplicate.md']);
});

test('continues beyond the upstream directory depth and keeps reads inside the local root', async () => {
  const root = await temporary();
  const deep = 'a/b/c/d/e/f/g/h/i/j';
  await mkdir(join(root, deep), { recursive: true });
  await writeFile(join(root, deep, 'deep.md'), '---\nstatus: deep\n---\n');
  const paths = [];
  const call = async (name, args) => {
    if (name === 'bm_project') return args.page === 1
      ? { projects: [{ name: 'other' }], has_more: true }
      : { projects: [{ name: 'fixture', external_id: 'fixture-id', path: root, source: 'local' }] };
    paths.push(args.path);
    return args.path === '/' ? { nodes: [{ type: 'directory', directory_path: '/' + deep }] } :
      { nodes: [{ type: 'file', file_path: deep + '/deep.md' }] };
  };
  const signal = new AbortController().signal;
  const response = await findFields({ project: 'fixture-id', output_format: 'json' }, legacy(call), signal);
  assert.deepEqual(paths, ['/', deep]);
  assert.equal(response.structuredContent.result.fields[0].values[0].value, 'deep');
  await assert.rejects(findFields({ project: 'fixture', path: '../other' }, legacy(call), signal), /within the project/);
  await assert.rejects(findFields({ project: 'fixture' }, legacy(async () => [
    { name: 'fixture', external_id: 'fixture-id', path: root, source: 'cloud' },
  ]), signal), /local project/);
});

test('startup diagnostics retain original environment only when opted in', async () => {
  const root = await temporary();
  const directory = join(root, 'basic-memory', 'discovery');
  const log = join(directory, 'env-startup.jsonl');
  const script = `import { captureStartupEnvironment } from ${JSON.stringify(new URL('../startup-diagnostics.js', import.meta.url).href)}; captureStartupEnvironment();`;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const start = async () => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      env: { SystemRoot: process.env.SystemRoot, TMP: root, TEMP: root, TMPDIR: root, CODEX_TOOL_CALL_ID: 'fixture' },
      stdio: 'ignore', windowsHide: true,
    });
    assert.deepEqual(await once(child, 'exit'), [0, null]);
    return child.pid;
  };
  await start();
  await assert.rejects(stat(log), { code: 'ENOENT' });
  await writeFile(join(directory, 'capture-env'), '');
  const pid = await start();
  const record = JSON.parse(await readFile(log, 'utf8'));
  assert.equal(record.pid, pid);
  assert.equal(record.env.CODEX_TOOL_CALL_ID, 'fixture');
});
