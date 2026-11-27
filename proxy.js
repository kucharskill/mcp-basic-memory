import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createInterface } from 'node:readline';

const discoveryMethods = new Set(['initialize', 'tools/list']);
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
    idleMs = 1_800_000, startupMs = 120_000, shutdownMs = 60_000 }) {
    Object.assign(this, { command, args, env, cwd, discoveryMs, idleMs, startupMs, shutdownMs });
    this.pending = new Set();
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
    if (!this.closed) this.output.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\n');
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
    if (request) {
      clearTimeout(this.timer);
      this.timer = null;
      this.delay = discoveryMethods.has(message.method) ? this.discoveryMs : this.idleMs;
      if (message.method === 'initialize') this.initialize = message;
    }
    if (message.method === 'notifications/initialized') this.initialized = line;
    if (!request && (!this.child || this.stopping)) return;
    try {
      await this.ensureStarted(message.method === 'initialize');
      if (this.closed) return;
      if (!this.child) throw new Error('Basic Memory exited before accepting the request');
      if (request) this.pending.add(message.id);
      else if (hasId) this.serverPending.delete(message.id);
      this.child.stdin.write(line + '\n');
    } catch (error) {
      if (request) {
        this.pending.delete(message.id);
        this.sendError(message.id, -32603, error.message);
      } else throw error;
    }
  }

  async ensureStarted(initializing) {
    if (this.stopping) await this.stopping;
    if (this.closed || this.child) return;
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

    if (initializing || !this.initialize) return;
    if (this.closed || this.child !== child) throw new Error('Basic Memory exited during startup');
    const id = `proxy-initialize-${randomUUID()}`;
    this.bootstrapId = id;
    let timer;
    try {
      await new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Basic Memory initialization timed out')), this.startupMs);
        this.bootstrap = { id, resolve, reject };
        child.stdin.write(JSON.stringify({ ...this.initialize, id }) + '\n');
      });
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
    if (!message.method && message.id === this.bootstrapId && this.bootstrapId) {
      if (message.error) this.bootstrap?.reject(new Error(message.error.message));
      else this.bootstrap?.resolve();
      return;
    }
    if (Object.hasOwn(message, 'id')) {
      if (message.method) this.serverPending.add(message.id);
      else this.pending.delete(message.id);
    }
    if (!this.closed) this.output.write(line + '\n');
    this.arm();
  }

  disconnected(child, reason) {
    if (child !== this.child) return;
    this.child = null;
    clearTimeout(this.timer);
    this.timer = null;
    this.bootstrap?.reject(new Error(reason));
    this.bootstrapId = null;
    for (const id of this.pending) this.sendError(id, -32603, reason);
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
