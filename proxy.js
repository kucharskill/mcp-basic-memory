import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { isDeepStrictEqual } from 'node:util';
import { fieldsTool, findFields } from './fields.js';

const protocolKey = 'io.modelcontextprotocol/protocolVersion';
const legacyVersions = new Set(['2024-10-07', '2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']);
const encode = value => JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n';
const report = message => process.stderr.write(`mcp-basic-memory: ${message}\n`);

function deduplicateSearchPage(result) {
  const page = result?.structuredContent?.result;
  if (result?.isError || (result?.resultType !== undefined && result.resultType !== 'complete') ||
    !Array.isArray(page?.results) || !Number.isInteger(page.current_page) || !Number.isInteger(page.page_size) ||
    typeof page.has_more !== 'boolean' || page.results.some(row => !row || typeof row !== 'object' || Array.isArray(row))) {
    return;
  }
  if (!Array.isArray(result.content) || result.content.length !== 1 || result.content[0]?.type !== 'text') return;
  const results = [];
  for (const row of page.results) {
    if (!results.some(previous => isDeepStrictEqual(previous, row))) results.push(row);
  }
  const removed = page.results.length - results.length;
  if (removed === 0) return;
  const block = result.content[0];
  let mirror;
  try { mirror = JSON.parse(block.text); }
  catch { return; }
  if (!isDeepStrictEqual(mirror, page)) return;
  const filteredPage = { ...page, results };
  if (!Object.hasOwn(filteredPage, 'comment')) {
    filteredPage.comment = `Removed ${removed} duplicate ${removed === 1 ? 'entry' : 'entries'} from this page. The total and pagination are unchanged.`;
  }
  return {
    ...result,
    structuredContent: { ...result.structuredContent, result: filteredPage },
    content: [{ ...block, text: JSON.stringify(filteredPage) }],
  };
}

function killTree(child) {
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
  constructor({ command, args = [], env = process.env, cwd, shutdownMs = 60_000 }) {
    Object.assign(this, { command, args, env, cwd, shutdownMs });
    this.listRequests = new Set();
    this.searchRequests = new Set();
    this.fieldCalls = new Map();
    this.internalCalls = new Map();
    this.internalPrefix = `bm-fields-${randomUUID()}-`;
  }

  connect(input, output) {
    this.output = output;
    const child = this.child = spawn(this.command, this.args, {
      cwd: this.cwd, env: this.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32',
    });
    child.stdin.on('error', () => {});
    child.stderr.pipe(process.stderr, { end: false });
    child.on('error', error => report(error.message));
    const lines = createInterface({ input, crlfDelay: Infinity });
    lines.on('line', line => this.receive(line));
    lines.on('close', () => { void this.close(); });
    createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', line => this.fromUpstream(line));
    this.done = new Promise(resolve => child.once('close', (code, signal) => {
      clearTimeout(this.shutdown);
      this.child = null;
      for (const operation of this.fieldCalls.values()) operation.abort(new Error('Basic Memory exited'));
      lines.close();
      resolve(code ?? (signal ? 1 : 0));
    }));
    return this.done;
  }

  receive(line) {
    let message;
    try { message = JSON.parse(line); }
    catch { this.output.write(encode({ id: null, error: { code: -32700, message: 'Parse error' } })); return; }
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      this.output.write(encode({ id: null, error: { code: -32600, message: 'Invalid request' } }));
      return;
    }
    if (!this.child || this.shutdown) return;
    if (message.method === 'notifications/cancelled') {
      this.searchRequests.delete(message.params?.requestId);
      const operation = this.fieldCalls.get(message.params?.requestId);
      if (operation) { operation.abort(); return; }
    }
    if (Object.hasOwn(message, 'id')) {
      if (message.method === 'tools/list' && message.params?.cursor == null) this.listRequests.add(message.id);
      if (message.method === 'tools/call' && message.params?.name === fieldsTool.name) {
        void this.callFields(message);
        return;
      }
      if (message.method === 'tools/call' && message.params?.arguments?.output_format === 'json' &&
        (message.params.name === 'bm_search' || message.params.name === 'bm_find')) {
        this.searchRequests.add(message.id);
      }
    }
    this.child.stdin.write(line + '\n');
  }

  fromUpstream(line) {
    let message;
    try { message = JSON.parse(line); }
    catch { report('discarded non-JSON upstream output'); return; }
    if (!message?.method && typeof message?.id === 'string' && message.id.startsWith(this.internalPrefix)) {
      const call = this.internalCalls.get(message.id);
      if (message.error) call?.reject(new Error('Basic Memory rejected the request'));
      else call?.resolve(message.result);
      return;
    }
    if (!message?.method && this.listRequests.delete(message?.id)) {
      const result = message.result;
      if (Array.isArray(result?.tools) && (result.resultType === undefined || result.resultType === 'complete')) {
        const tools = result.tools.filter(tool => tool.name !== fieldsTool.name);
        this.output.write(encode({ id: message.id, result: { ...result, tools: [...tools, fieldsTool] } }));
        return;
      }
    }
    if (!message?.method && this.searchRequests.delete(message?.id)) {
      const result = deduplicateSearchPage(message.result);
      if (result) {
        this.output.write(encode({ ...message, result }));
        return;
      }
    }
    this.output.write(line + '\n');
  }

  async callFields(message) {
    const { id, params } = message;
    const operation = new AbortController();
    this.fieldCalls.set(id, operation);
    const { progressToken, ...meta } = params._meta ?? {};
    const version = meta[protocolKey];
    const typed = typeof version === 'string' && !legacyVersions.has(version) ? { resultType: 'complete' } : {};
    try {
      const result = await findFields(params.arguments, (name, args) => this.callBackend(name, args, meta, operation.signal), operation.signal);
      if (!operation.signal.aborted) this.output.write(encode({ id, result: { ...typed, ...result } }));
    } catch (error) {
      if (!operation.signal.aborted) this.output.write(encode({
        id, result: { ...typed, isError: true, content: [{ type: 'text', text: error.message }] },
      }));
    } finally {
      this.fieldCalls.delete(id);
    }
  }

  async callBackend(name, args, meta, signal) {
    signal.throwIfAborted();
    const child = this.child;
    if (!child) throw new Error('Basic Memory is not running');
    const id = this.internalPrefix + randomUUID();
    let onAbort;
    try {
      const result = await new Promise((resolve, reject) => {
        this.internalCalls.set(id, { resolve, reject });
        onAbort = () => {
          if (this.child === child && !child.stdin.writableEnded) {
            child.stdin.write(encode({ method: 'notifications/cancelled', params: { requestId: id } }));
          }
          reject(signal.reason);
        };
        signal.addEventListener('abort', onAbort, { once: true });
        const params = { name, arguments: args, ...(Object.keys(meta).length ? { _meta: meta } : {}) };
        child.stdin.write(encode({ id, method: 'tools/call', params }), error => { if (error) reject(error); });
      });
      if (result?.isError) throw new Error(`Basic Memory could not complete ${name}`);
      return result?.structuredContent?.result ?? JSON.parse(result?.content?.[0]?.text ?? 'null');
    } finally {
      this.internalCalls.delete(id);
      signal.removeEventListener('abort', onAbort);
    }
  }

  async close() {
    if (this.child && !this.shutdown) {
      const child = this.child;
      this.shutdown = setTimeout(() => killTree(child), this.shutdownMs);
      this.shutdown.unref();
      for (const operation of this.fieldCalls.values()) operation.abort();
      child.stdin.end();
    }
    return this.done;
  }
}
