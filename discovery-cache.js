import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const legacyVersions = new Set(['2024-10-07', '2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']);
export const protocolKey = 'io.modelcontextprotocol/protocolVersion';
const serverInfoKey = 'io.modelcontextprotocol/serverInfo';
const defaultTtl = 600_000;
const maxBytes = 4 * 1024 * 1024;
const cacheDirectory = join(tmpdir(), 'basic-memory', 'discovery');
const isPrivate = entry => !process.getuid || (entry.uid === process.getuid() && !(entry.mode & 0o077));
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const ordered = value => Array.isArray(value) ? value.map(ordered) : object(value)
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, ordered(value[key])])) : value;
const discoveryLists = new Map([
  ['tools/list', 'tools'],
  ['prompts/list', 'prompts'],
  ['resources/list', 'resources'],
  ['resources/templates/list', 'resourceTemplates'],
]);
export const discoveryMethods = new Set(['initialize', 'server/discover', ...discoveryLists.keys()]);

export function captureStartupEnvironment() {
  try {
    if (!lstatSync(join(cacheDirectory, 'capture-env'), { throwIfNoEntry: false })?.isFile()) return;
    const directory = lstatSync(cacheDirectory);
    if (!directory.isDirectory() || !isPrivate(directory)) return;
    const file = join(cacheDirectory, 'env-startup.jsonl');
    const existing = lstatSync(file, { throwIfNoEntry: false });
    if (existing && (!existing.isFile() || !isPrivate(existing))) return;
    const record = { pid: process.pid, startedAt: new Date().toISOString(), env: process.env };
    appendFileSync(file, JSON.stringify(record) + '\n', { mode: 0o600 });
  } catch { /* startup capture is optional */ }
}

export function launchKey({ command, args, env, excludeEnv = [], platform = process.platform }) {
  const name = key => platform === 'win32' ? key.toUpperCase() : key;
  const excluded = new Set(excludeEnv.map(name));
  const variables = new Map();
  for (const key of Object.keys(env).sort()) {
    const upper = key.toUpperCase();
    if (upper === 'PATH' || upper === 'CODEX_TOOL_CALL_ID' || upper.startsWith('INIT_') || upper.startsWith('NPM_')) continue;
    const normalized = name(key);
    if (!excluded.has(normalized) && !variables.has(normalized) && env[key] !== undefined) {
      variables.set(normalized, String(env[key]));
    }
  }
  return digest([command, args, [...variables.keys()].sort().map(key => [key, variables.get(key)])]);
}

export function discoveryKey(message, legacy) {
  const { method, params = {} } = message;
  if (!object(params) || params.cursor != null || params.inputResponses != null || transientMetadata(params)) return null;
  if (method === 'initialize' && legacyVersions.has(params.protocolVersion)) return digest([method, ordered(params)]);
  if ((discoveryLists.has(method) || method === 'server/discover') && typeof params._meta?.[protocolKey] === 'string') {
    return digest([method, ordered(params)]);
  }
  if (discoveryLists.has(method) && legacy) return digest([method, legacy, ordered(params)]);
  return null;
}

export const legacyContext = (request, result) => digest([ordered(request.params), result.protocolVersion, ordered(result.capabilities)]);

function implementation(info) {
  return object(info) && typeof info.name === 'string' && info.name.length > 0 &&
    typeof info.version === 'string' && info.version.length > 0;
}

export function backendIdentity(result, initializing) {
  const info = initializing ? result?.serverInfo : result?._meta?.[serverInfoKey];
  return implementation(info) ? digest([info.name, info.version]) : null;
}

export function legacyHandshake(result) {
  return object(result) && typeof result.protocolVersion === 'string' && object(result.capabilities) && implementation(result.serverInfo);
}

function transientMetadata(value) {
  return Array.isArray(value) ? value.some(transientMetadata) : object(value) &&
    Object.entries(value).some(([key, item]) => {
      if (item == null) return false;
      return /(?:session|progress)[_-]?(?:id|token)$|request[_-]?state$/i.test(key) || transientMetadata(item);
    });
}

function cacheable(method, payload, modern) {
  if (Object.keys(payload).length !== 1) return false;
  if (payload.error) {
    return method === 'server/discover' && payload.error.code === -32601 && typeof payload.error.message === 'string' &&
      Object.keys(payload.error).every(key => key === 'code' || key === 'message');
  }
  const result = payload.result;
  if (!object(result)) return false;
  if ((modern || result.resultType !== undefined) && result.resultType !== 'complete') return false;
  if (method === 'initialize') {
    return !modern && legacyHandshake(result) && legacyVersions.has(result.protocolVersion) && !transientMetadata(result);
  }
  if (method === 'server/discover') {
    return modern && object(result.capabilities) && Array.isArray(result.supportedVersions) && result.supportedVersions.length > 0 &&
      result.supportedVersions.every(version => typeof version === 'string') && !transientMetadata(result);
  }
  const listField = discoveryLists.get(method);
  if (!listField || result.nextCursor != null) return false;
  const { [listField]: items, ...metadata } = result;
  if (!Array.isArray(items) || transientMetadata(metadata)) return false;
  if (method !== 'tools/list') return items.every(item => object(item) && !transientMetadata(item));
  return items.every(tool => {
    if (!object(tool)) return false;
    // Tool schemas describe caller input and output, including fields that may name session IDs.
    const { inputSchema, outputSchema, ...descriptor } = tool;
    return typeof tool.name === 'string' && tool.name.length > 0 && object(inputSchema) &&
      inputSchema.type === 'object' && !transientMetadata(descriptor);
  });
}

export class DiscoveryCache {
  constructor(launch, { directory = cacheDirectory, ttlMs = defaultTtl,
    excludeEnv = [] } = {}) {
    this.directory = directory;
    this.ttlMs = Number.isSafeInteger(ttlMs) && ttlMs >= 0 ? ttlMs : defaultTtl;
    const key = launchKey({ ...launch, excludeEnv });
    this.file = join(directory, `${key}.json`);
    this.generationFile = join(directory, `${key}.generation`);
  }

  generation() {
    if (!this.ttlMs) return null;
    try {
      // TEMP may be shared between OS users. Only trust a private directory.
      mkdirSync(this.directory, { recursive: true, mode: 0o700 });
      const directory = lstatSync(this.directory);
      if (!directory.isDirectory() || !isPrivate(directory)) return null;
      const marker = statSync(this.generationFile, { throwIfNoEntry: false });
      if (!marker) return '';
      if (!marker.isFile() || marker.size !== 36) return 'invalid';
      const generation = readFileSync(this.generationFile, 'utf8');
      return /^[a-f0-9-]{36}$/.test(generation) ? generation : 'invalid';
    } catch { return null; }
  }

  replace(file, content) {
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, content, { mode: 0o600, flag: 'wx' });
      renameSync(temporary, file);
      return true;
    } catch { return false; }
    finally { try { rmSync(temporary, { force: true }); } catch { /* cache is optional */ } }
  }

  read(generation) {
    try {
      if (generation === null || statSync(this.file).size > maxBytes) return null;
      const data = JSON.parse(readFileSync(this.file, 'utf8'));
      return data.schema === 1 && data.generation === generation && object(data.entries) &&
        (data.identity === null || /^[a-f0-9]{64}$/.test(data.identity)) ? data : null;
    } catch { return null; }
  }

  invalidate() {
    if (this.generation() === null) return null;
    // Readers reject old writes even if a replica was writing when invalidation arrived.
    const generation = randomUUID();
    if (this.replace(this.generationFile, generation)) return generation;
    try { rmSync(this.file, { force: true }); } catch { /* cache is optional */ }
    return null;
  }

  get(key, method) {
    const generation = this.generation();
    const entry = this.read(generation)?.entries[key];
    const now = Date.now();
    if (!object(entry) || entry.method !== method || typeof entry.modern !== 'boolean' || !object(entry.payload) ||
        !Number.isSafeInteger(entry.createdAt) || entry.createdAt > now || !Number.isSafeInteger(entry.expiresAt) ||
        now >= Math.min(entry.expiresAt, entry.createdAt + this.ttlMs) ||
        !cacheable(method, entry.payload, entry.modern) || this.generation() !== generation) return null;
    return entry.payload;
  }

  save({ key, method, modern, generation }, payload, identity = null) {
    if (!this.ttlMs || generation === null || this.generation() !== generation || !cacheable(method, payload, modern)) return;
    const data = this.read(generation) ?? { schema: 1, generation, identity: null, entries: {} };
    if (identity && data.identity && identity !== data.identity) return;
    if (identity) data.identity = identity;
    const createdAt = Date.now();
    const expiresAt = createdAt + this.ttlMs;
    const entries = Object.entries(data.entries).filter(([id, value]) => id !== key && value?.expiresAt > createdAt).slice(-15);
    data.entries = Object.fromEntries([...entries, [key, { method, modern, createdAt, expiresAt, payload }]]);
    const content = JSON.stringify(data);
    if (Buffer.byteLength(content) <= maxBytes && this.generation() === generation) this.replace(this.file, content);
  }
}
