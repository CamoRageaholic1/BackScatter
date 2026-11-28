// Shutdown: a request in flight finishes, a new one is refused, an ask that is still open at the deadline is aborted and
// answered with a clean error, the worker pool is closed, and the process side of it resolves. Scripted model server only.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { startAnthropicMockServer } from '../src/agent/anthropicMockServer.js';
import type { MockServer } from '../src/agent/mockServer.js';
import { buildApp } from '../src/http/app.js';
import { installSignalHandlers, shutdownService } from '../src/http/shutdown.js';
import { makeAnalyzer } from '../src/tools/service.js';
import type { Deps } from '../src/tools/types.js';
import { startupNotices } from '../src/http/startup.js';
import { fakeDeps, fakeSor, KEY, testConfig } from './service-doubles.js';

const ANTHROPIC_KEY = 'sk-ant-mock-shutdown-0123456789';
const auth = { authorization: `Bearer ${KEY}` };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let mock: MockServer;
before(async () => {
  mock = await startAnthropicMockServer({ apiKey: ANTHROPIC_KEY });
});
after(async () => mock.close());

const env = (extra: Record<string, string> = {}) => ({
  AI_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: ANTHROPIC_KEY, ANTHROPIC_BASE_URL: mock.url, AGENT_ALLOW_NON_AWS: 'true', AGENT_RETRIES: '1',
  RATE_LIMIT_BURST: '1000', RATE_LIMIT_PER_MIN: '10000', ...extra,
});

/** Deps whose analysis takes `delayMs` (a request in flight) and that count their close(). */
function slowDeps(delayMs: number): Deps & { closed: number } {
  const base = fakeDeps();
  const analyze = makeAnalyzer(base);
  const deps = {
    ...base,
    closed: 0,
    analyzeAsync: async (bytes: Uint8Array, info: Parameters<typeof analyze>[1]) => {
      await sleep(delayMs);
      return analyze(bytes, info);
    },
    close: async () => {
      deps.closed++;
    },
  };
  return deps as Deps & { closed: number };
}

async function listening(extra: Record<string, string>, deps: Deps, more: Record<string, unknown> = {}) {
  const app = await buildApp({ config: testConfig(env(extra)), deps, logger: false, ...more });
  await app.listen({ port: 0, host: '127.0.0.1' });
  return { app, base: `http://127.0.0.1:${(app.server.address() as { port: number }).port}` };
}
const form = (bytes: Uint8Array) => {
  const f = new FormData();
  f.set('file', new Blob([Buffer.from(bytes)], { type: 'application/octet-stream' }), 'shot.sor');
  return f;
};

describe('shutdown', () => {
  it('a request in flight finishes (and is audited), a new request is refused, /healthz keeps its answer, the pool is closed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bsx-shut-'));
    const deps = slowDeps(800);
    const { app, base } = await listening({ AUDIT_LOG: join(dir, 'audit.log') }, deps);
    try {
      const inFlight = fetch(`${base}/v1/traces`, { method: 'POST', headers: auth, body: form(fakeSor()) });
      await sleep(250); // the upload is in its analysis
      // Shutdown begins: from here new work is refused with a clean error the client can act on. (inject skips the socket,
      // and cannot be used once close() has started, so the refusal is checked first, through the same hook.)
      app.lifecycle.beginDrain();
      const refused = await app.inject({ method: 'GET', url: '/v1/status', headers: auth });
      assert.equal(refused.statusCode, 503);
      assert.equal(refused.json().error.code, 'shutting_down');
      assert.equal(refused.headers['retry-after'], '5');
      assert.equal(refused.headers.connection, 'close');
      const post = await app.inject({ method: 'POST', url: '/v1/traces', headers: { ...auth, 'content-type': 'application/octet-stream' }, payload: Buffer.from(fakeSor()) });
      assert.equal(post.statusCode, 503);
      assert.equal(post.json().error.code, 'shutting_down');
      // The health check is unchanged.
      const health = await app.inject({ method: 'GET', url: '/healthz' });
      assert.equal(health.statusCode, 200);
      assert.deepEqual(health.json(), { ok: true });
      const stopping = shutdownService(app, deps, { deadlineMs: 10_000 });
      // And a new connection is refused at the socket: the server has stopped listening.
      await assert.rejects(fetch(`${base}/healthz`), /fetch failed/);

      // The request that was running finishes with its answer.
      const r = await inFlight;
      assert.equal(r.status, 201, await r.text());
      const result = await stopping;
      assert.deepEqual({ clean: result.clean, aborted: result.aborted, deadlineReached: result.deadlineReached }, { clean: true, aborted: 0, deadlineReached: false });
      assert.ok(deps.closed >= 1, 'the worker pool was closed');
      // Its audit record was written after shutdown began.
      const lines = readFileSync(join(dir, 'audit.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      assert.deepEqual(lines.map((l) => l.action), ['upload']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('an ask held open by a model that does not answer is aborted at the deadline, answered 503 shutting_down, and the shutdown resolves', async () => {
    const deps = slowDeps(0);
    const dir = mkdtempSync(join(tmpdir(), 'bsx-shut-'));
    // mock-slow answers each model call after 3 s: still open when the 400 ms deadline passes.
    const { app, base } = await listening({ ANTHROPIC_MODEL: 'mock-slow', AUDIT_LOG: join(dir, 'audit.log') }, deps);
    try {
      const ask = fetch(`${base}/v1/ask`, { method: 'POST', headers: auth, body: form(fakeSor()) });
      await sleep(500);
      assert.equal(app.lifecycle.running(), 1, 'the ask is open');
      const t0 = Date.now();
      const result = await shutdownService(app, deps, { deadlineMs: 400 });
      const r = await ask;
      const took = Date.now() - t0;
      assert.equal(r.status, 503);
      assert.equal(((await r.json()) as { error: { code: string } }).error.code, 'shutting_down');
      assert.equal(r.headers.get('retry-after'), '5');
      assert.deepEqual({ clean: result.clean, aborted: result.aborted, deadlineReached: result.deadlineReached }, { clean: true, aborted: 1, deadlineReached: true });
      assert.ok(took < 2500, `the model call (3 s) was cut at the deadline, not waited for (${took} ms)`);
      assert.ok(deps.closed >= 1, 'the worker pool was closed');
      assert.equal(app.lifecycle.running(), 0);
      // The model may already have had the trace: the record is written, and says it was ended by shutdown.
      const lines = readFileSync(join(dir, 'audit.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      const rec = lines.find((l) => l.action === 'ask');
      assert.equal(rec.status, 'shutting_down');
      assert.match(rec.trace_id, /^[0-9a-f]{16}$/);
      assert.equal(rec.event_id, undefined, 'no answer is recorded');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a measurement still running in its worker at the deadline is answered 503 shutting_down when the pools close, as an analysis is', async () => {
    const { Worker } = await import('node:worker_threads');
    const { MeasurePool } = await import('../src/tools/measure-pool.js');
    // a measure worker that never answers: the request is still in the pool at the deadline
    const pool = new MeasurePool({ size: 1, timeoutMs: 60_000, queue: 4, workerFactory: () => new Worker("require('node:worker_threads').parentPort.on('message', () => {});", { eval: true }) });
    const deps: Deps = { ...fakeDeps(), sampleJob: (sor, sha, job, info) => pool.run(sor, sha, job, info), close: () => pool.close() };
    const { app, base } = await listening({}, deps);
    const up = await fetch(`${base}/v1/traces`, { method: 'POST', headers: auth, body: form(fakeSor()) });
    const { id } = (await up.json()) as { id: string };
    const measuring = fetch(`${base}/v1/traces/${id}/measure`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ tool: 'level', x_m: 100 }) });
    await sleep(300);
    assert.deepEqual(pool.stats(), { workers: 1, busy: 1, waiting: 0 }, 'the measurement is in its worker');
    const t0 = Date.now();
    const result = await shutdownService(app, deps, { deadlineMs: 400 });
    const r = await measuring;
    assert.equal(r.status, 503);
    assert.equal(((await r.json()) as { error: { code: string } }).error.code, 'shutting_down');
    assert.equal(r.headers.get('retry-after'), '5');
    assert.deepEqual({ clean: result.clean, deadlineReached: result.deadlineReached }, { clean: true, deadlineReached: true });
    assert.ok(Date.now() - t0 < 2500, 'ended at the deadline, not at the 60 s timeout');
    assert.deepEqual(pool.stats(), { workers: 0, busy: 0, waiting: 0 }, 'the measure workers are gone');
  });

  it('a second signal exits at once; SIGTERM exits 0 when the shutdown was clean', async () => {
    const deps = slowDeps(700);
    const { app, base } = await listening({}, deps);
    const proc = new EventEmitter();
    const exits: number[] = [];
    const h = installSignalHandlers(app, deps, { deadlineMs: 10_000, auditFile: false, proc, exit: (c) => void exits.push(c), repeatMs: 50 });
    try {
      const inFlight = fetch(`${base}/v1/traces`, { method: 'POST', headers: auth, body: form(fakeSor()) });
      await sleep(200);
      proc.emit('SIGTERM');
      await sleep(100);
      assert.deepEqual(exits, [], 'still draining');
      proc.emit('SIGINT');
      assert.deepEqual(exits, [1], 'the second signal exits at once, without waiting');
      assert.equal((await inFlight).status, 201);
      await h.done();
      assert.deepEqual(exits, [1, 0], 'the first shutdown still ended cleanly');
    } finally {
      h.dispose();
    }
  });

  it('SIGHUP always has a handler (its default action ends the process); it reopens the audit file only when there is one', () => {
    const proc = new EventEmitter();
    let reopened = 0;
    const app = { lifecycle: { reopenAudit: () => (++reopened, true) }, log: { info: () => undefined, warn: () => undefined, error: () => undefined } } as never;
    const without = installSignalHandlers(app, {}, { deadlineMs: 1000, auditFile: false, proc, tty: false });
    assert.equal(proc.listenerCount('SIGHUP'), 1);
    proc.emit('SIGHUP');
    assert.equal(reopened, 0);
    without.dispose();
    const withFile = installSignalHandlers(app, {}, { deadlineMs: 1000, auditFile: true, proc, tty: false });
    proc.emit('SIGHUP');
    assert.equal(reopened, 1);
    withFile.dispose();
    assert.equal(proc.listenerCount('SIGHUP'), 0);
    assert.equal(proc.listenerCount('SIGTERM'), 0);
  });

  it('SIGHUP in a terminal stops the service like SIGTERM; with standard output not a terminal it reopens the audit file', async () => {
    const deps = slowDeps(0);
    const { app } = await listening({}, deps);
    const proc = new EventEmitter();
    const exits: number[] = [];
    const h = installSignalHandlers(app, deps, { deadlineMs: 10_000, auditFile: false, proc, tty: true, exit: (c) => void exits.push(c) });
    try {
      proc.emit('SIGHUP');
      await h.done();
      assert.deepEqual(exits, [0], 'the terminal closed: shut down');
    } finally {
      h.dispose();
    }
  });

  it('a repeat of the same signal within a second (one Ctrl-C under npm start) does not skip the drain', async () => {
    const deps = slowDeps(600);
    const { app, base } = await listening({}, deps);
    const proc = new EventEmitter();
    const exits: number[] = [];
    const h = installSignalHandlers(app, deps, { deadlineMs: 10_000, auditFile: false, proc, exit: (c) => void exits.push(c) });
    try {
      const inFlight = fetch(`${base}/v1/traces`, { method: 'POST', headers: auth, body: form(fakeSor()) });
      await sleep(150);
      proc.emit('SIGINT');
      proc.emit('SIGINT');
      assert.deepEqual(exits, [], 'the second delivery was ignored');
      assert.equal((await inFlight).status, 201, 'the request in flight finished');
      await h.done();
      assert.deepEqual(exits, [0]);
    } finally {
      h.dispose();
    }
  });

  it('a connection that has sent half a request does not hold the shutdown: it is cut as soon as no request is running', async () => {
    const deps = slowDeps(0);
    const { app, base } = await listening({}, deps);
    const port = Number(new URL(base).port);
    const sock = connect(port, '127.0.0.1');
    sock.on('error', () => undefined);
    try {
      await new Promise((r) => sock.once('connect', r));
      sock.write('GET /healthz HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Slow: '); // headers never finish
      await sleep(100);
      const closed = new Promise((r) => sock.once('close', r));
      const t0 = Date.now();
      const result = await shutdownService(app, deps, { deadlineMs: 30_000 });
      await closed;
      assert.ok(Date.now() - t0 < 2000, `ended at once, not at a timeout (${Date.now() - t0} ms)`);
      assert.deepEqual({ clean: result.clean, deadlineReached: result.deadlineReached }, { clean: true, deadlineReached: false });
    } finally {
      sock.destroy();
    }
  });

  it('SHUTDOWN_DEADLINE_MS defaults to the longest request plus 20 s, follows the settings that make a request longer, and warns when set below it', () => {
    // 90 s AI deadline + 10 s x (16 / 2 + 1) analysis = 180 s, plus 20 s.
    const c = testConfig();
    assert.equal(c.longestRequestMs, 180_000);
    assert.equal(c.shutdownDeadlineMs, 200_000);
    assert.equal(testConfig({ AGENT_DEADLINE_MS: '300000' }).shutdownDeadlineMs, 300_000 + 90_000 + 20_000);
    assert.equal(testConfig({ SHUTDOWN_DEADLINE_MS: '30000' }).shutdownDeadlineMs, 30_000);
    assert.ok(!startupNotices(c).some((n) => /SHUTDOWN_DEADLINE_MS/.test(n.msg)));
    const low = startupNotices(testConfig({ SHUTDOWN_DEADLINE_MS: '30000' })).find((n) => /SHUTDOWN_DEADLINE_MS/.test(n.msg));
    assert.equal(low?.level, 'warn');
    assert.match(low!.msg, /30000 is below the longest request \(180000 ms\)/);
    assert.throws(() => testConfig({ SHUTDOWN_DEADLINE_MS: '10' }), /SHUTDOWN_DEADLINE_MS/);
    assert.throws(() => testConfig({ SHUTDOWN_DEADLINE_MS: 'soon' }), /SHUTDOWN_DEADLINE_MS/);
    // The EKS arithmetic: 270 s grace - 30 s preStop = 240 s after SIGTERM; deadline + about 8 s to answer and cut leaves 30 s or more.
    assert.ok(240 - (200 + 8) >= 30);
  });
});
