/**
 * pythonWorker.js
 *
 * Long-lived Python search workers (embedding/search_documents.py --serve).
 *
 * Every search used to start a fresh Python process, which paid 10-40 s on each start
 * (interpreter, Pinecone and OpenAI clients, index lookups, label maps) before doing any work,
 * and a question runs several searches. The workers start once with the server, keep those
 * connections and caches warm, and take requests over stdin/stdout as JSON lines:
 *
 *   -> {"id": 7, "payload": {"action": "tool_search", ...}}
 *   <- {"id": 7, "response": {"results": [...]}}
 *
 * Each worker runs requests on its own thread pool; requests go to the least busy worker. A
 * worker that dies is restarted, and the requests it held fail fast so the caller can retry.
 * If no worker can start, call() falls back to a one-off process per request (the old way).
 */

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const SCRIPT = path.resolve(__dirname, '../embedding/search_documents.py');
const WORKER_COUNT = Math.max(1, parseInt(process.env.SEARCH_WORKERS || '2', 10));
const DEFAULT_TIMEOUT_MS = 120000;
const READY_TIMEOUT_MS = 60000;
const RESTART_DELAY_MS = 2000;

function pythonExecutable() {
  const candidates = [
    path.resolve(__dirname, '../embedding/venv/bin/python'),
    path.resolve(__dirname, '../embedding/venv/Scripts/python.exe'),
    process.env.PYTHON_PATH,
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  if (process.platform === 'win32') {
    const localPy312 = 'C:\\Users\\hp\\AppData\\Local\\Programs\\Python\\Python312\\python.exe';
    if (fs.existsSync(localPy312)) return localPy312;
  }
  return process.platform === 'win32' ? 'python' : 'python3';
}

class Worker {
  constructor(index) {
    this.index = index;
    this.pending = new Map();
    this.nextId = 1;
    this.ready = null;
    this.child = null;
    this.stopped = false;
    this.start();
  }

  get load() {
    return this.pending.size;
  }

  start() {
    const child = spawn(pythonExecutable(), [SCRIPT, '--serve'], {
      cwd: path.dirname(SCRIPT),
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    let markReady;
    let markFailed;
    this.ready = new Promise((resolve, reject) => { markReady = resolve; markFailed = reject; });
    this.ready.catch(() => {});
    const readyTimer = setTimeout(() => markFailed(new Error('search worker did not start in time')), READY_TIMEOUT_MS);

    readline.createInterface({ input: child.stdout }).on('line', (line) => {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      if (message.id === null && message.response && message.response.ready) {
        clearTimeout(readyTimer);
        markReady(true);
        return;
      }
      const entry = this.pending.get(message.id);
      if (!entry) return;
      this.pending.delete(message.id);
      clearTimeout(entry.timer);
      const response = message.response || {};
      if (response.error) entry.reject(new Error(response.error));
      else entry.resolve(response.results);
    });

    readline.createInterface({ input: child.stderr }).on('line', (line) => {
      if (line.trim()) console.warn(`[Search worker ${this.index}] ${line.slice(0, 600)}`);
    });

    child.on('error', (error) => {
      clearTimeout(readyTimer);
      markFailed(error);
    });
    child.on('exit', (code, signal) => {
      clearTimeout(readyTimer);
      markFailed(new Error(`search worker exited (${code ?? signal})`));
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error(`search worker exited (${code ?? signal})`));
      }
      this.pending.clear();
      if (!this.stopped) {
        console.warn(`[Search worker ${this.index}] exited (${code ?? signal}); restarting.`);
        setTimeout(() => { if (!this.stopped) this.start(); }, RESTART_DELAY_MS);
      }
    });
  }

  async call(payload, timeoutMs) {
    await this.ready;
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`search worker request "${payload.action || 'search'}" timed out after ${Math.round(timeoutMs / 1000)} s`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(`${JSON.stringify({ id, payload })}\n`);
    });
  }

  stop() {
    this.stopped = true;
    try { this.child.kill(); } catch { /* already gone */ }
  }
}

let workers = null;

function pool() {
  if (!workers) {
    workers = Array.from({ length: WORKER_COUNT }, (_, i) => new Worker(i + 1));
  }
  return workers;
}

/** Starts the workers now (at server start) so the first question finds them warm. */
function warmUp() {
  pool();
}

function runOnce(payload, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(pythonExecutable(), [SCRIPT, '--json'], { env: { ...process.env, PYTHONIOENCODING: 'utf-8' } });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Python action "${payload.action || 'search'}" timed out after ${Math.round(timeoutMs / 1000)} s`));
    }, timeoutMs);
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(`Python process exited with code ${code}. ${stderr.slice(-800)}`));
      try {
        const parsed = JSON.parse(stdout);
        if (parsed.error) return reject(new Error(parsed.error));
        resolve(parsed.results);
      } catch (e) {
        reject(new Error(`Failed to parse Python output: ${e.message}`));
      }
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

/**
 * Runs one search_documents.py action and resolves with its "results".
 * @param {Object} payload  e.g. { action: 'tool_search', searches: [...] }; no action = full search
 * @param {Object} [options] { timeoutMs }
 */
async function call(payload, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  if (/^(0|false|off)$/i.test(process.env.SEARCH_WORKERS_ENABLED || '')) return runOnce(payload, timeoutMs);
  const list = pool();
  const worker = list.reduce((best, w) => (w.load < best.load ? w : best), list[0]);
  try {
    return await worker.call(payload, timeoutMs);
  } catch (error) {
    if (/exited|did not start|ENOENT/.test(error.message)) {
      console.warn(`[Search worker] ${error.message}; running this request in a one-off process.`);
      return runOnce(payload, timeoutMs);
    }
    throw error;
  }
}

function shutdown() {
  if (workers) workers.forEach((w) => w.stop());
  workers = null;
}

module.exports = { call, warmUp, shutdown, pythonExecutable };
