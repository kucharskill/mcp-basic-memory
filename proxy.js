import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, isAbsolute, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { isDeepStrictEqual } from 'node:util';
import { fieldsTool, findFields } from './fields.js';

const protocolKey = 'io.modelcontextprotocol/protocolVersion';
const legacyVersions = new Set(['2024-10-07', '2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']);
const startupStatusWindowMs = 10 * 60_000;
const startupStatusTimeoutMs = 5_000;
const readinessPhases = new Set(['idle', 'pending', 'never_indexed']);
const startupMethods = new Set(['initialize', 'server/discover', 'tools/list', 'prompts/list', 'resources/list',
  'resources/templates/list', 'ping', 'notifications/initialized', 'notifications/cancelled']);
const encode = value => JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n';
const report = message => process.stderr.write(`mcp-basic-memory: ${message}\n`);
const nativeTool = {
  name: 'bm_native_cli',
  description: 'Run a Basic Memory CLI command with the given arguments and return stdout, stderr, and its exit code. Omit args for help. Commands have the same permissions and effects as the Basic Memory CLI.',
  inputSchema: {
    type: 'object', additionalProperties: false,
    properties: {
      args: { type: 'array', items: { type: 'string' }, description: 'Arguments after basic-memory, one token per element.' },
      cwd: { type: 'string', minLength: 1, description: 'Optional working directory for this invocation.' },
    },
  },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
};
const statusTool = {
  name: 'bm_status',
  description: 'Check the current indexing readiness of a Basic Memory project without waiting.',
  inputSchema: {
    type: 'object', required: ['project'], additionalProperties: false,
    properties: { project: { type: 'string', minLength: 1, description: 'Basic Memory project name or external ID.' } },
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
};

async function addSearchWarnings(result, indexWarning) {
  const page = result?.structuredContent?.result;
  if (result?.isError || (result?.resultType !== undefined && result.resultType !== 'complete') ||
    !Array.isArray(page?.results) || !Number.isInteger(page.current_page) || !Number.isInteger(page.page_size) ||
    typeof page.has_more !== 'boolean' || Object.hasOwn(page, 'warning') ||
    page.results.some(row => !row || typeof row !== 'object' || Array.isArray(row))) {
    return;
  }
  if (!Array.isArray(result.content) || result.content.length !== 1 || result.content[0]?.type !== 'text') return;
  const block = result.content[0];
  let mirror;
  try { mirror = JSON.parse(block.text); }
  catch { return; }
  if (!isDeepStrictEqual(mirror, page)) return;
  const unique = [];
  for (const row of page.results) {
    if (!unique.some(previous => isDeepStrictEqual(previous, row))) unique.push(row);
  }
  const duplicates = page.results.length - unique.length;
  const warnings = [];
  const readinessWarning = await indexWarning;
  if (readinessWarning) warnings.push(readinessWarning);
  if (duplicates > 0) {
    warnings.push(`Basic Memory returned ${duplicates} duplicate ${duplicates === 1 ? 'entry' : 'entries'} on this page. ` +
      'For the affected local project, use bm_native_cli to run doctor --project <project>. ' +
      'If it reports duplicate index rows, run reindex --search --full --project <project> through bm_native_cli.');
  }
  if (warnings.length === 0) return;
  const annotatedPage = { warning: warnings.join('\n'), ...page };
  return {
    ...result,
    structuredContent: { ...result.structuredContent, result: annotatedPage },
    content: [{ ...block, text: JSON.stringify(annotatedPage) }],
  };
}

function nativeLauncher(command, env, baseDirectory) {
  if (isAbsolute(command)) return command;
  const windows = process.platform === 'win32';
  const pathKey = windows ? Object.keys(env).sort().find(key => key.toLowerCase() === 'path') : 'PATH';
  const executable = windows ? `${command}.exe` : command;
  // Resolve from the launcher's PATH before applying a caller-supplied cwd.
  for (const entry of (env[pathKey] ?? '').split(delimiter)) {
    const candidate = resolve(baseDirectory, windows ? entry.replace(/^"(.*)"$/, '$1') : entry, executable);
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      continue;
    }
  }
  throw new Error(`${command} was not found on PATH`);
}

export function killTree(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    killer.on('error', () => child.kill());
    killer.on('exit', code => { if (code && child.exitCode === null) child.kill(); });
  } else {
    try { process.kill(-child.pid, 'SIGKILL'); }
    catch (error) { if (error.code !== 'ESRCH') report(error.message); }
  }
}

export class StdioProxy {
  constructor({ command, args = [], offlineArgs, onOfflineTool, nativeArgs, env = process.env, cwd, shutdownMs = 60_000 }) {
    Object.assign(this, { command, args, offlineArgs, onOfflineTool, nativeArgs, env, cwd, shutdownMs });
    this.localTools = nativeArgs ? [fieldsTool, nativeTool, statusTool] : [fieldsTool];
    this.listRequests = new Map();
    this.upstreamStatus = false;
    this.searchRequests = new Map();
    this.localCalls = new Map();
    this.internalCalls = new Map();
    this.internalPrefix = `bm-fields-${randomUUID()}-`;
    this.refreshRequests = new Set();
    this.child = null;
  }

  connect(input, output) {
    this.output = output;
    this.inputLines = createInterface({ input, crlfDelay: Infinity });
    this.inputLines.on('line', line => this.receive(line));
    this.inputLines.on('close', () => { void this.close(); });
    this.done = new Promise(resolve => { this.finish = resolve; });
    return this.done;
  }

  startBackend(offlineArgs) {
    const offline = Boolean(offlineArgs);
    this.offline = offline;
    this.offlineStartup = offline ? [] : null;
    this.backendStartedAt = performance.now();
    const child = this.child = spawn(this.command, offlineArgs ?? this.args, {
      cwd: this.cwd, env: this.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32',
    });
    child.stdin.on('error', () => {});
    child.stderr.pipe(process.stderr, { end: false });
    child.on('error', error => report(error.message));
    createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', line => this.fromUpstream(line));
    child.once('close', (code, signal) => {
      const startup = this.offlineStartup;
      if (!this.shutdown && code && startup) {
        this.startBackend();
        for (const line of startup) this.child.stdin.write(line + '\n');
        return;
      }
      clearTimeout(this.shutdown);
      this.child = null;
      this.offlineStartup = null;
      for (const operation of this.localCalls.values()) operation.abort(new Error('Basic Memory exited'));
      for (const search of this.searchRequests.values()) search.controller.abort();
      this.finish(code ?? (signal ? 1 : 0));
      this.inputLines.close();
    });
  }

  receive(line) {
    let message;
    try { message = JSON.parse(line); }
    catch { this.output.write(encode({ id: null, error: { code: -32700, message: 'Parse error' } })); return; }
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      this.output.write(encode({ id: null, error: { code: -32600, message: 'Invalid request' } }));
      return;
    }
    if (this.shutdown) return;
    const version = message.params?._meta?.[protocolKey] ??
      (message.method === 'initialize' ? message.params?.protocolVersion : undefined);
    if (typeof version === 'string') this.protocolVersion = version;
    if (message.method === 'ping' && Object.hasOwn(message, 'id') &&
      (!this.protocolVersion || legacyVersions.has(this.protocolVersion))) {
      this.output.write(encode({ id: message.id, result: {} }));
      return;
    }
    if (!this.child) this.startBackend(this.offlineArgs);
    if (this.offlineStartup) {
      if (startupMethods.has(message.method) && this.offlineStartup.length < 32) {
        this.offlineStartup.push(line);
      } else {
        this.offlineStartup = null;
      }
    }
    if (message.method === 'notifications/cancelled') {
      this.refreshRequests.delete(message.params?.requestId);
      this.searchRequests.get(message.params?.requestId)?.controller.abort();
      this.searchRequests.delete(message.params?.requestId);
      const operation = this.localCalls.get(message.params?.requestId);
      if (operation) { operation.abort(); return; }
    }
    if (Object.hasOwn(message, 'id')) {
      if (message.method === 'tools/list') this.listRequests.set(message.id, message.params?.cursor == null);
      if (message.method === 'tools/call' && this.localTools.some(tool => tool.name === message.params?.name) &&
        !(this.upstreamStatus && message.params.name === statusTool.name)) {
        void this.callLocal(message);
        return;
      }
      if (this.offline && message.method === 'tools/call') this.refreshRequests.add(message.id);
      if (message.method === 'tools/call' && message.params?.arguments?.output_format === 'json' &&
        (message.params.name === 'bm_search' || message.params.name === 'bm_find')) {
        const controller = new AbortController();
        const warning = this.checkIndexAtStartup(message.params, controller.signal);
        this.searchRequests.set(message.id, { controller, warning });
      }
    }
    this.child.stdin.write(line + '\n');
  }

  fromUpstream(line) {
    this.offlineStartup = null;
    let message;
    try { message = JSON.parse(line); }
    catch { report('discarded non-JSON upstream output'); return; }
    const usedOfflineTool = !message?.method && this.refreshRequests.delete(message?.id);
    if (!message?.method && typeof message?.id === 'string' && message.id.startsWith(this.internalPrefix)) {
      const call = this.internalCalls.get(message.id);
      if (message.error) call?.reject(new Error('Basic Memory rejected the request'));
      else call?.resolve(message.result);
      return;
    }
    if (!message?.method && this.listRequests.has(message?.id)) {
      const firstPage = this.listRequests.get(message.id);
      this.listRequests.delete(message.id);
      const result = message.result;
      if (Array.isArray(result?.tools) && (result.resultType === undefined || result.resultType === 'complete')) {
        if (result.tools.some(tool => tool.name === statusTool.name)) this.upstreamStatus = true;
        const additions = this.localTools.filter(tool => tool.name === statusTool.name
          ? !this.upstreamStatus && result.nextCursor == null
          : firstPage);
        if (additions.length) {
          const tools = result.tools.filter(tool => !additions.some(local => local.name === tool.name));
          this.output.write(encode({ ...message, result: { ...result, tools: [...tools, ...additions] } }));
          return;
        }
      }
    }
    const search = !message?.method && this.searchRequests.get(message?.id);
    if (search) {
      void this.forwardSearchResult(line, message, search, usedOfflineTool);
      return;
    }
    this.output.write(line + '\n');
    if (usedOfflineTool) this.refreshAfterTool(message.result);
  }

  refreshAfterTool(result) {
    if (this.offline && result && !result.isError && !this.shutdown) {
      this.offline = false;
      this.refreshRequests.clear();
      this.onOfflineTool?.();
    }
  }

  async forwardSearchResult(line, message, search, usedOfflineTool) {
    try {
      const result = await addSearchWarnings(message.result, search.warning).catch(() => undefined);
      if (!search.controller.signal.aborted) {
        this.output.write(result ? encode({ ...message, result }) : line + '\n');
        if (usedOfflineTool) this.refreshAfterTool(message.result);
      }
    } finally {
      search.controller.abort();
      this.searchRequests.delete(message.id);
    }
  }

  async checkIndexAtStartup({ name, arguments: input }, signal) {
    if (!this.nativeArgs || performance.now() - this.backendStartedAt >= startupStatusWindowMs || input.all_projects) return;
    const project = this.env.BASIC_MEMORY_MCP_PROJECT || input.project || (input.projects?.length === 1 ? input.projects[0] : null);
    if (typeof project !== 'string' || !project.trim()) return;

    try {
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(startupStatusTimeoutMs)]);
      const readiness = await this.projectReadiness(project, deadline);
      const phases = Object.fromEntries(readiness.stages.map(stage => [stage.name, stage.phase]));
      const unfinished = phase => phase === 'pending' || phase === 'never_indexed';
      const semantic = name === 'bm_search' && (!input.mode || ['hybrid', 'semantic'].includes(input.mode));
      if (unfinished(phases.files) || (semantic && unfinished(phases.embeddings))) {
        return 'Results may be incomplete because indexing is still pending. Check bm_status for the project before relying on this result.';
      }
    } catch {
      // A status probe is advisory. Forward the search result if it is unavailable.
    }
  }

  async callLocal(message) {
    const { id, params } = message;
    const operation = new AbortController();
    this.localCalls.set(id, operation);
    const { progressToken, ...meta } = params._meta ?? {};
    const version = meta[protocolKey];
    const typed = typeof version === 'string' && !legacyVersions.has(version) ? { resultType: 'complete' } : {};
    try {
      const { signal } = operation;
      let result;
      if (params.name === statusTool.name) {
        const project = params.arguments?.project;
        if (typeof project !== 'string' || !project.trim()) throw new Error('project must be a nonempty string');
        let readiness;
        try { readiness = await this.projectReadiness(project, signal); }
        catch {
          const args = JSON.stringify(['status', '--json', '--project', project]);
          throw new Error(`Could not retrieve bm_status for this project. Check the native CLI with bm_native_cli(args=${args}).`);
        }
        const payload = { readiness };
        result = { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
      } else if (params.name === nativeTool.name) {
        result = await this.callNative(params.arguments, signal);
      } else {
        result = await findFields(params.arguments, {
          listTools: args => this.requestBackend('tools/list', args, meta, signal),
          callTool: (name, args) => this.callBackend(name, args, meta, signal),
        }, signal);
      }
      if (!operation.signal.aborted) {
        this.output.write(encode({ id, result: { ...typed, ...result } }));
        if (params.name === fieldsTool.name) this.refreshAfterTool(result);
      }
    } catch (error) {
      if (!operation.signal.aborted) this.output.write(encode({
        id, result: { ...typed, isError: true, content: [{ type: 'text', text: error.message }] },
      }));
    } finally {
      this.localCalls.delete(id);
    }
  }

  async projectReadiness(project, signal) {
    const status = await this.callNative({ args: ['status', '--json', `--project=${project}`] }, signal);
    const { stdout, stderr } = status.structuredContent;
    if (status.isError) throw new Error(stderr.trim() || 'Basic Memory could not read the project status');
    let readiness;
    try { ({ readiness } = JSON.parse(stdout)); }
    catch { throw new Error('Basic Memory returned invalid status JSON'); }
    if (!readinessPhases.has(readiness?.phase) || !Array.isArray(readiness?.stages) ||
      !['files', 'relations', 'embeddings'].every(name =>
        readiness.stages.some(stage => stage?.name === name && readinessPhases.has(stage.phase)))) {
      throw new Error('Basic Memory did not report index readiness');
    }
    return readiness;
  }

  async callNative(input = {}, signal) {
    if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(key => key !== 'args' && key !== 'cwd')) {
      throw new Error('Expected an object with optional args and cwd');
    }
    const { args = [], cwd } = input;
    if (!Array.isArray(args) || args.some(arg => typeof arg !== 'string')) throw new Error('args must be an array of strings');
    if (cwd !== undefined && (typeof cwd !== 'string' || cwd.length === 0)) throw new Error('cwd must be a nonempty path');
    signal.throwIfAborted();
    const baseDirectory = this.cwd ?? process.cwd();
    const command = nativeLauncher(this.command, this.env, baseDirectory);
    const child = spawn(command, [...this.nativeArgs, ...(args.length ? args : ['--help'])], {
      cwd: resolve(baseDirectory, cwd ?? '.'), env: this.env,
      stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32',
    });
    const stop = () => killTree(child);
    signal.addEventListener('abort', stop, { once: true });
    const captured = { stdout: '', stderr: '' };
    // Drain both streams even after the output limit so a long command can finish.
    const limit = 1024 * 1024;
    for (const stream of ['stdout', 'stderr']) {
      child[stream].setEncoding('utf8').on('data', chunk => {
        const remaining = limit - captured[stream].length;
        if (chunk.length > remaining) captured[`${stream}_truncated`] = true;
        if (remaining) captured[stream] += chunk.slice(0, remaining);
      });
    }
    try {
      const status = await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('close', (exit_code, signal) => resolve({ exit_code, signal }));
      });
      const payload = { ...captured, ...status };
      return {
        content: [{ type: 'text', text: JSON.stringify(payload) }],
        structuredContent: payload,
        ...(status.exit_code !== 0 ? { isError: true } : {}),
      };
    } finally {
      signal.removeEventListener('abort', stop);
    }
  }

  async callBackend(name, args, meta, signal) {
    const result = await this.requestBackend('tools/call', { name, arguments: args }, meta, signal);
    if (result?.isError) throw new Error(`Basic Memory could not complete ${name}`);
    return result?.structuredContent?.result ?? result?.structuredContent ?? JSON.parse(result?.content?.[0]?.text ?? 'null');
  }

  async requestBackend(method, args, meta, signal) {
    signal.throwIfAborted();
    const child = this.child;
    if (!child) throw new Error('Basic Memory is not running');
    const id = this.internalPrefix + randomUUID();
    let onAbort;
    try {
      return await new Promise((resolve, reject) => {
        this.internalCalls.set(id, { resolve, reject });
        onAbort = () => {
          if (this.child === child && !child.stdin.writableEnded) {
            child.stdin.write(encode({ method: 'notifications/cancelled', params: { requestId: id } }));
          }
          reject(signal.reason);
        };
        signal.addEventListener('abort', onAbort, { once: true });
        const params = { ...args, ...(Object.keys(meta).length ? { _meta: meta } : {}) };
        child.stdin.write(encode({ id, method, params }), error => { if (error) reject(error); });
      });
    } finally {
      this.internalCalls.delete(id);
      signal.removeEventListener('abort', onAbort);
    }
  }

  async close() {
    if (!this.child) {
      this.finish(0);
      this.inputLines.close();
    }
    if (this.child && !this.shutdown) {
      const child = this.child;
      this.shutdown = setTimeout(() => killTree(child), this.shutdownMs);
      this.shutdown.unref();
      for (const operation of this.localCalls.values()) operation.abort();
      for (const search of this.searchRequests.values()) search.controller.abort();
      child.stdin.end();
    }
    return this.done;
  }
}
