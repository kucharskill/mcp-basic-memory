import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { backendIdentity, discoveryKey, legacyContext, legacyHandshake, legacyVersions, protocolKey } from './discovery-cache.js';

const discoveryMethods = new Set(['initialize', 'server/discover', 'tools/list']);
const listChanged = /^notifications\/(tools|resources|prompts)\/list_changed$/;
const report = message => process.stderr.write(`mcp-basic-memory: ${message}\n`);

function killTree(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform !== 'win32') {
    try { process.kill(-child.pid, 'SIGKILL'); }
    catch (error) { if (error.code !== 'ESRCH') report(error.message); }
    return;
  }
  const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
    windowsHide: true, stdio: 'ignore',
  });
  killer.on('error', error => {
    report(error.message);
    child.kill();
  });
  killer.on('exit', code => {
    if (code && child.exitCode === null && child.signalCode === null) {
      report(`taskkill exited with code ${code}`);
      child.kill();
    }
  });
}

export class StdioProxy {
  constructor({ command, args = [], env = process.env, cwd, discoveryMs = 60_000,
    idleMs = 1_800_000, startupMs = 120_000, shutdownMs = 60_000, cache }) {
    Object.assign(this, { command, args, env, cwd, discoveryMs, idleMs, startupMs, shutdownMs, cache });
    this.pending = new Map();
    this.serverPending = new Set();
    this.delay = discoveryMs;
    this.queued = 0;
    this.queue = Promise.resolve();
    this.closed = false;
  }

  connect(input, output) {
    this.output = output;
    const lines = createInterface({ input, crlfDelay: Infinity });
    lines.on('line', line => {
      this.queued++;
      this.queue = this.queue.then(() => this.receive(line)).catch(error => report(error.message))
        .finally(() => { this.queued--; this.arm(); });
    });
    lines.on('close', () => { void this.close(); });
  }

  sendError(id, code, message) {
    this.reply(id, { error: { code, message } });
  }

  reply(id, payload) {
    if (!this.closed) this.output.write(JSON.stringify({ jsonrpc: '2.0', id, ...payload }) + '\n');
  }

  async receive(line) {
    let message;
    try { message = JSON.parse(line); }
    catch { this.sendError(null, -32700, 'Parse error'); return; }
    if (this.closed) return;
    if (message === null || typeof message !== 'object' || Array.isArray(message)) {
      this.sendError(null, -32600, 'Invalid request');
      return;
    }
    const hasId = Object.hasOwn(message, 'id');
    const request = message.method && hasId;
    const version = message.params?._meta?.[protocolKey];
    const modern = typeof version === 'string' && !legacyVersions.has(version);
    if (message.method === 'ping' && request) {
      if (modern || (!version && this.modern)) this.sendError(message.id, -32601, 'Method not found');
      else this.reply(message.id, { result: {} });
      return;
    }
    const key = request && this.cache ? discoveryKey(message, this.legacyContext) : null;
    if (request) {
      if (message.method === 'initialize') {
        this.initialize = message;
        this.initialized = null;
        this.modern = false;
        this.legacyResult = null;
        this.legacyContext = null;
      } else if (modern && message.method !== 'server/discover') this.modern = true;
      const cached = key && this.cache.get(key, message.method);
      if (cached) {
        this.acceptDiscovery(message, cached);
        this.reply(message.id, cached);
        return;
      }
      clearTimeout(this.timer);
      this.timer = null;
      this.delay = discoveryMethods.has(message.method) ? this.discoveryMs : this.idleMs;
    }
    if (message.method === 'notifications/initialized') {
      this.initialized = line;
      if (!this.upstreamInitialized) return;
    }
    if (!request && (!this.child || this.stopping)) return;
    try {
      await this.ensureStarted(modern || message.method === 'initialize' || message.method === 'server/discover');
      if (this.closed) return;
      if (!this.child) throw new Error('Basic Memory exited before accepting the request');
      if (request) this.pending.set(message.id, { message, key, modern, generation: this.childGeneration });
      else if (hasId) this.serverPending.delete(message.id);
      this.child.stdin.write(line + '\n');
      if (!hasId && message.method === 'notifications/cancelled') {
        const id = message.params?.requestId;
        const cancelled = this.pending.get(id);
        if (cancelled && cancelled.message.method !== 'initialize') this.pending.delete(id);
      }
    } catch (error) {
      if (request) {
        this.pending.delete(message.id);
        this.sendError(message.id, -32603, error.message);
      } else throw error;
    }
  }

  async ensureStarted(initializing) {
    if (this.stopping) await this.stopping;
    if (this.closed) return;
    if (!this.child) {
      this.childGeneration = this.cache?.generation();
      const child = spawn(this.command, this.args, {
        cwd: this.cwd, env: this.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
        detached: process.platform !== 'win32',
      });
      this.child = child;
      child.stdin.on('error', () => {});
      child.stderr.pipe(process.stderr, { end: false });
      let failure;
      child.on('error', error => { failure = error.message; });
      child.once('close', (code, signal) => this.disconnected(child, failure || `Basic Memory exited (${signal ?? code})`));
      const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
      lines.on('line', line => this.fromUpstream(line));
      await once(child, 'spawn');
    }

    if (initializing || !this.legacyResult || this.upstreamInitialized) return;
    const child = this.child;
    if (this.closed || !child) throw new Error('Basic Memory exited during startup');
    const id = `proxy-initialize-${randomUUID()}`;
    this.bootstrapId = id;
    let timer;
    try {
      const result = await new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Basic Memory initialization timed out')), this.startupMs);
        this.bootstrap = { id, resolve, reject };
        child.stdin.write(JSON.stringify({ ...this.initialize, id }) + '\n');
      });
      if (!legacyHandshake(result) || legacyContext(this.initialize, result) !== this.legacyContext) {
        this.invalidateDiscovery();
        throw new Error('Basic Memory protocol or capabilities changed. Reconnect the MCP client.');
      }
      this.upstreamInitialized = true;
      const key = this.cache && discoveryKey(this.initialize);
      if (key) this.cache.save({ key, method: 'initialize', modern: false, generation: this.childGeneration }, { result }, this.childIdentity);
      if (this.initialized) child.stdin.write(this.initialized + '\n');
    } catch (error) {
      void this.stop();
      throw error;
    } finally {
      clearTimeout(timer);
      this.bootstrap = null;
    }
  }

  fromUpstream(line) {
    let message;
    try { message = JSON.parse(line); }
    catch { report('discarded non-JSON upstream output'); return; }
    if (!message || typeof message !== 'object' || Array.isArray(message)) return;
    if (listChanged.test(message.method)) this.invalidateDiscovery();
    if (message.method === 'notifications/cancelled') this.serverPending.delete(message.params?.requestId);
    const response = !message.method && Object.hasOwn(message, 'id');
    const bootstrap = response && this.bootstrapId && message.id === this.bootstrapId;
    const entry = response && this.pending.get(message.id);
    const previousGeneration = this.childGeneration;
    if (bootstrap || entry) this.observeIdentity(backendIdentity(message.result, bootstrap || entry.message.method === 'initialize'));
    if (bootstrap) {
      if (message.error) {
        if ([-32601, -32602].includes(message.error.code)) this.invalidateDiscovery();
        this.bootstrap?.reject(new Error(message.error.message));
      } else this.bootstrap?.resolve(message.result);
      return;
    }
    if (Object.hasOwn(message, 'id')) {
      if (message.method) this.serverPending.add(message.id);
      else {
        this.pending.delete(message.id);
        if (entry) {
          const payload = message.error ? { error: message.error } : { result: message.result };
          this.acceptDiscovery(entry.message, payload);
          if (entry.message.method === 'initialize' && legacyHandshake(message.result)) this.upstreamInitialized = true;
          if (entry.key && entry.generation === previousGeneration) {
            this.cache.save({ ...entry, method: entry.message.method, generation: this.childGeneration }, payload, this.childIdentity);
          }
        }
      }
    }
    if (!this.closed) this.output.write(line + '\n');
    this.arm();
  }

  acceptDiscovery(request, { result }) {
    if (request.method === 'initialize' && legacyHandshake(result)) {
      this.legacyResult = result;
      this.legacyContext = legacyContext(request, result);
    } else if (request.method === 'server/discover' && Array.isArray(result?.supportedVersions)) this.modern = true;
  }

  observeIdentity(identity) {
    if (!identity || identity === this.childIdentity) return;
    const previous = this.childIdentity ?? this.cache?.read(this.childGeneration)?.identity;
    this.childIdentity = identity;
    if (previous && previous !== identity && this.cache?.generation() === this.childGeneration) this.invalidateDiscovery();
  }

  invalidateDiscovery() {
    if (this.cache) this.childGeneration = this.cache.invalidate();
  }

  disconnected(child, reason) {
    if (child !== this.child) return;
    this.child = null;
    this.childIdentity = null;
    this.upstreamInitialized = false;
    clearTimeout(this.timer);
    this.timer = null;
    this.bootstrap?.reject(new Error(reason));
    this.bootstrapId = null;
    for (const id of this.pending.keys()) this.sendError(id, -32603, reason);
    this.pending.clear();
    this.serverPending.clear();
  }

  arm() {
    if (this.timer || this.closed || this.stopping || !this.child || this.queued ||
      this.pending.size || this.serverPending.size || this.bootstrap) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.queued || this.pending.size || this.serverPending.size) this.arm();
      else void this.stop();
    }, this.delay);
    this.timer.unref();
  }

  async stop() {
    if (this.stopping) return this.stopping;
    const child = this.child;
    if (!child) return;
    clearTimeout(this.timer);
    this.timer = null;
    this.stopping = new Promise(resolve => {
      const timer = setTimeout(() => killTree(child), this.shutdownMs);
      child.once('exit', () => clearTimeout(timer));
      child.once('close', () => { clearTimeout(timer); resolve(); });
      child.stdin.end();
    });
    try { await this.stopping; }
    finally { this.stopping = null; }
  }

  async close() {
    this.closed = true;
    await this.stop();
  }
}
