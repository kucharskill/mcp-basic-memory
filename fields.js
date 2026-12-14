import { open, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { isMap, parseDocument } from 'yaml';

const maxHeader = 256 * 1024;
const pageSize = 100;
const listDepth = 10;
const fieldName = /^[A-Za-z0-9_-]+$/;
const scalar = value => typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value);

export const fieldsTool = {
  name: 'bm_fields',
  description: 'List observed YAML frontmatter fields and values in indexed Markdown files of a local Basic Memory project. Reads current files. Returns counts and a compact report of unreadable files or invalid frontmatter.',
  inputSchema: {
    type: 'object', required: ['project'], additionalProperties: false,
    properties: {
      project: { type: 'string', description: 'Local project name, workspace/project, or project external ID.' },
      path: { type: 'string', default: '/', description: 'Folder relative to the project, including its descendants.' },
      fields: { type: 'array', items: { type: 'string' }, description: 'Optional field names (dot paths for nested fields).' },
      value_limit: { type: 'integer', minimum: 1, maximum: 100, default: 20, description: 'Most common values to return per field.' },
      value_page: { type: 'integer', minimum: 1, default: 1, description: 'Page of values to return for each field.' },
      issue_code: { type: 'string', description: 'Include the full list of files for this issue code.' },
      output_format: { type: 'string', enum: ['text', 'json'], default: 'text' },
    },
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
};

function relativePath(path) {
  if (typeof path !== 'string') throw new Error('path must be a project-relative folder');
  if (path === '/') return '';
  if (/^(?:[\\/]|[a-z]:)|\0/i.test(path)) throw new Error('path must be a project-relative folder');
  const parts = path.replaceAll('\\', '/').split('/');
  if (parts.includes('..')) throw new Error('path must stay within the project');
  return parts.filter(part => part && part !== '.').join('/');
}

function inside(parent, child) {
  const path = relative(parent, child);
  return path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

async function* pages(fetchPage, key) {
  for (let page = 1; ; page++) {
    const data = await fetchPage(page);
    const rows = Array.isArray(data) ? data : data?.[key];
    if (!Array.isArray(rows) || (data.has_more && !rows.length)) throw new Error('Basic Memory returned an invalid page');
    yield* rows;
    if (!data.has_more) return;
  }
}

async function* projectInventory(call, listTools) {
  let cursor;
  let legacy = false;
  const seen = new Set();
  do {
    const catalog = await listTools(cursor === undefined ? {} : { cursor });
    if (!Array.isArray(catalog?.tools)) throw new Error('Basic Memory returned an invalid tool catalog');
    if (catalog.tools.some(tool => tool.name === 'bm_project_list')) {
      const data = await call('bm_project_list', {});
      if (!Array.isArray(data?.projects)) throw new Error('Basic Memory returned an invalid project list');
      yield* data.projects;
      return;
    }
    legacy ||= catalog.tools.some(tool => tool.name === 'bm_project');
    cursor = catalog.nextCursor ?? undefined;
    if (cursor !== undefined && (typeof cursor !== 'string' || seen.has(cursor))) {
      throw new Error('Basic Memory returned an invalid tool catalog cursor');
    }
    seen.add(cursor);
  } while (cursor !== undefined);
  if (!legacy) throw new Error('Basic Memory does not advertise a project list tool');
  yield* pages(page => call('bm_project', { command: 'list', page, page_size: pageSize }), 'projects');
}

async function projectRoot(project, call, listTools) {
  const matches = [];
  for await (const entry of projectInventory(call, listTools)) {
    if ([entry.name, entry.qualified_name, entry.external_id].includes(project)) matches.push(entry);
  }
  const [entry] = matches;
  if (!entry || matches.length > 1) throw new Error('Use the name or external ID of a single Basic Memory project');
  const path = entry.local_path ?? entry.path;
  if (entry.source !== 'local' || typeof path !== 'string' || !isAbsolute(path) || !entry.external_id) {
    throw new Error('bm_fields requires a local project with a folder on this computer');
  }
  return { projectId: entry.external_id, root: await realpath(path) };
}

async function indexedFiles(project, scope, call) {
  const folders = [scope];
  const seen = new Set(folders);
  const files = new Set();
  for (const folder of folders) {
    const prefix = folder ? `${folder}/` : '';
    const listing = pages(page => call('bm_find', { project, path: folder || '/', depth: listDepth, page, page_size: pageSize }), 'nodes');
    for await (const node of listing) {
      const raw = node.type === 'directory' ? node.directory_path?.replace(/^\//, '') : node.file_path;
      if (typeof raw !== 'string' || !raw.startsWith(prefix)) continue;
      const path = relativePath(raw);
      if (node.type === 'file' && /\.md$/i.test(path)) files.add(path);
      if (node.type === 'directory' && path.startsWith(prefix) &&
          path.slice(prefix.length).split('/').length === listDepth && !seen.has(path)) {
        seen.add(path);
        folders.push(path);
      }
    }
  }
  return [...files].sort();
}

async function readHeader(file) {
  const handle = await open(file, 'r');
  try {
    if (!(await handle.stat()).isFile()) throw new Error('Not a regular file');
    const buffer = Buffer.allocUnsafe(maxHeader);
    let length = 0;
    while (length < maxHeader) {
      const { bytesRead } = await handle.read(buffer, length, Math.min(8192, maxHeader - length), length);
      length += bytesRead;
      const text = buffer.toString('latin1', 0, length);
      if (!text.includes('\n') && bytesRead && length < maxHeader) continue;
      const opening = /^(?:\xef\xbb\xbf)?---[ \t]*\r?\n/.exec(text);
      if (!opening) return { issue: 'missing_frontmatter' };
      const ending = /^(?:---|\.\.\.)[ \t]*\r?\n/m.exec(text.slice(opening[0].length)) ??
        (!bytesRead && /^(?:---|\.\.\.)[ \t]*\r?$/m.exec(text.slice(opening[0].length)));
      if (ending) {
        const yaml = new TextDecoder('utf-8', { fatal: true })
          .decode(buffer.subarray(opening[0].length, opening[0].length + ending.index));
        const doc = parseDocument(yaml);
        if (doc.errors.length || (doc.contents && !isMap(doc.contents))) return { issue: 'invalid_yaml' };
        return { fields: doc.contents ? doc.toJS({ mapAsMap: true }) : new Map() };
      }
      if (!bytesRead) break;
    }
    return { issue: 'invalid_yaml' };
  } finally {
    await handle.close();
  }
}

function collect(fields, visit, invalid, prefix = '', ancestors = new Set()) {
  if (ancestors.has(fields)) return;
  ancestors.add(fields);
  for (const [key, value] of fields) {
    if (typeof key !== 'string' || !fieldName.test(key)) { invalid(); continue; }
    const name = prefix ? `${prefix}.${key}` : key;
    if (value instanceof Map) collect(value, visit, invalid, name, ancestors);
    else {
      let values = Array.isArray(value) ? value.filter(scalar) : scalar(value) ? [value] : [];
      if (name === 'tags') {
        values = values.flatMap(tag => String(tag).split(',').map(part => part.trim().replace(/^#+/, '')).filter(Boolean));
      }
      visit(name, new Set(values));
    }
  }
  ancestors.delete(fields);
}

async function scanFile(root, scope, path) {
  try {
    const file = await realpath(resolve(root, path));
    if (!inside(root, file) || !inside(scope, file)) return { issue: 'unreadable_file' };
    return await readHeader(file);
  } catch (error) {
    return { issue: error.code && error.code !== 'ERR_ENCODING_INVALID_ENCODED_DATA' ? 'unreadable_file' : 'invalid_yaml' };
  }
}

export async function findFields(args, { callTool, listTools }, signal) {
  const { project, path = '/', fields, value_limit: limit = 20, value_page: page = 1,
    issue_code: issueCode, output_format: format = 'text' } = args ?? {};
  if (typeof project !== 'string' || !project.trim()) throw new Error('project is required');
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('value_limit must be between 1 and 100');
  if (!Number.isSafeInteger(page) || page < 1) throw new Error('value_page must be a positive integer');
  if (issueCode !== undefined && typeof issueCode !== 'string') throw new Error('issue_code must be a string');
  if (fields !== undefined && (!Array.isArray(fields) || fields.some(field => typeof field !== 'string'))) {
    throw new Error('fields must be a list of field names');
  }
  if (format !== 'text' && format !== 'json') throw new Error('output_format must be text or json');
  const scope = relativePath(path);
  const call = (tool, parameters) => callTool(tool, { ...parameters, output_format: 'json' });
  const { projectId, root } = await projectRoot(project, call, listTools);
  const localScope = scope ? await realpath(resolve(root, scope)) : root;
  if (!inside(root, localScope)) throw new Error('path must stay within the project');
  const files = await indexedFiles(projectId, scope, call);
  const counts = new Map();
  const issues = new Map();
  let read = 0;
  const wanted = fields && new Set(fields);
  const addIssue = (code, file) => {
    if (!issues.has(code)) issues.set(code, { code, count: 0, examples: [], ...(code === issueCode ? { paths: [] } : {}) });
    const issue = issues.get(code);
    issue.count++;
    if (issue.examples.length < 2) issue.examples.push(file);
    issue.paths?.push(file);
  };
  for (let i = 0; i < files.length; i += 8) {
    signal.throwIfAborted();
    const chunk = files.slice(i, i + 8);
    const results = await Promise.all(chunk.map(file => scanFile(root, localScope, file)));
    for (const [index, note] of results.entries()) {
      if (note.issue) { addIssue(note.issue, chunk[index]); continue; }
      read++;
      let invalidField = false;
      collect(note.fields, (name, values) => {
        if (!values.size || (wanted && !wanted.has(name))) return;
        if (!counts.has(name)) counts.set(name, new Map());
        const field = counts.get(name);
        for (const value of values) field.set(value, (field.get(value) ?? 0) + 1);
      }, () => { invalidField = true; });
      if (invalidField) addIssue('unsupported_field_name', chunk[index]);
    }
  }
  const result = {
    project, path: scope || '/', indexed_files: files.length, read_files: read, value_page: page,
    fields: [...counts].sort(([a], [b]) => a.localeCompare(b)).map(([name, values]) => ({
      name, distinct: values.size,
      values: [...values].sort(([a, x], [b, y]) => y - x || String(a).localeCompare(String(b)))
        .slice((page - 1) * limit, page * limit).map(([value, count]) => ({ value, count })),
    })),
    issues: [...issues.values()],
  };
  const lines = [`Read ${read}/${files.length} indexed Markdown files in ${project}/${scope}.`,
    ...result.fields.map(field => `${field.name}: ${field.values.map(({ value, count }) => `${JSON.stringify(value)} (${count})`).join(', ')}` +
      (field.distinct > page * limit ? ` (+${field.distinct - page * limit} more)` : '')),
    ...result.issues.map(issue => `${issue.code}: ${issue.count} (${(issue.paths ?? issue.examples).join(', ')})`)];
  return {
    content: [{ type: 'text', text: format === 'json' ? JSON.stringify(result) : lines.join('\n') }],
    ...(format === 'json' ? { structuredContent: { result } } : {}),
  };
}
