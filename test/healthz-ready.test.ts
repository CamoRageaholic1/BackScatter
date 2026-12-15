// GET /healthz: liveness (no query) and readiness (?ready=1) on one public path. Liveness keeps its old answer in every
// state; readiness answers 503 while the service is starting (not listening yet) and from the moment shutdown begins, with a
// fixed body, the reason going to the log only. The database state is tested with the database suite
// (test/suites/http-db.ts, run by test/pg-trace-repo.test.ts).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/http/app.js';
import { shutdownService } from '../src/http/shutdown.js';
import { makeAnalyzer } from '../src/tools/service.js';
import type { Deps } from '../src/tools/types.js';
import { fakeDeps, fakeSor, KEY, testConfig } from './service-doubles.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Deps whose analysis takes `delayMs`: an upload that is still running when shutdown begins. */
function slowDeps(delayMs: number): Deps {
  const base = fakeDeps();
  const analyze = makeAnalyzer(base);
  return {
    ...base,
    analyzeAsync: async (bytes: Uint8Array, info: Parameters<typeof analyze>[1]) => {
      await sleep(delayMs);
      return analyze(bytes, info);
    },
    close: async () => undefined,
  } as Deps;
}

async function build(o: { deps?: Deps; env?: Record<string, string> } = {}): Promise<{ app: FastifyInstance; logs: () => string }> {
  let logs = '';
  const app = await buildApp({ config: testConfig({ LOG_LEVEL: 'info', ...o.env }), deps: o.deps ?? fakeDeps(), logStream: { write: (s) => void (logs += s) }, auditStream: null });
  return { app, logs: () => logs };
}

const portOf = (app: FastifyInstance) => (app.server.address() as { port: number }).port;

describe('GET /healthz: liveness and readiness', () => {
  it('starting: before the server listens, ?ready=1 answers 503 { ready: false } and the log says why; once it listens, 200 { ready: true }', async () => {
    const { app, logs } = await build();
    try {
      const early = await app.inject({ method: 'GET', url: '/healthz?ready=1' });
      assert.equal(early.statusCode, 503);
      assert.equal(early.body, '{"ready":false}', 'a fixed body: no reason, no internals');
      assert.equal(early.headers['retry-after'], '5');
      assert.equal(early.headers['cache-control'], 'no-store');
      assert.equal(early.headers['x-content-type-options'], 'nosniff');
      assert.match(logs(), /readiness: not ready: still starting/);
      // liveness is unchanged while starting
      const live = await app.inject({ method: 'GET', url: '/healthz' });
      assert.equal(live.statusCode, 200);
      assert.deepEqual(live.json(), { ok: true });

      await app.listen({ port: 0, host: '127.0.0.1' });
      const ready = await fetch(`http://127.0.0.1:${portOf(app)}/healthz?ready=1`);
      assert.equal(ready.status, 200);
      assert.equal(await ready.text(), '{"ready":true}');
      assert.equal(ready.headers.get('cache-control'), 'no-store');
      const head = await fetch(`http://127.0.0.1:${portOf(app)}/healthz?ready=1`, { method: 'HEAD' });
      assert.equal(head.status, 200);
      assert.match(logs(), /readiness: ready/);
    } finally {
      await app.close();
    }
  });

  it('no credential is needed for either check, as before (the set of public paths is unchanged)', async () => {
    const { app } = await build({ env: { AUTH_MODE: 'apikey' } });
    try {
      await app.listen({ port: 0, host: '127.0.0.1' });
      for (const url of ['/healthz', '/healthz?ready=1']) {
        const r = await fetch(`http://127.0.0.1:${portOf(app)}${url}`);
        assert.equal(r.status, 200, url);
      }
      // the same path with a credential-only neighbour still needs one
      assert.equal((await fetch(`http://127.0.0.1:${portOf(app)}/v1/status`)).status, 401);
    } finally {
      await app.close();
    }
  });

  it('a ready value other than 1 is refused with 400, so a mistyped probe never passes as the liveness check; other query keys leave liveness as it was', async () => {
    const { app } = await build();
    try {
      await app.listen({ port: 0, host: '127.0.0.1' });
      for (const q of ['ready=true', 'ready=0', 'ready=', 'ready=1&ready=1']) {
        const r = await app.inject({ method: 'GET', url: `/healthz?${q}` });
        assert.equal(r.statusCode, 400, q);
        assert.equal(r.json().error.code, 'invalid_request', q);
      }
      const other = await app.inject({ method: 'GET', url: '/healthz?probe=lb' });
      assert.equal(other.statusCode, 200);
      assert.deepEqual(other.json(), { ok: true });
    } finally {
      await app.close();
    }
  });

  it('draining: readiness answers 503 at once while liveness stays 200; an upload in flight finishes within the shutdown deadline', async () => {
    const { app, logs } = await build({ deps: slowDeps(800), env: { RATE_LIMIT_BURST: '1000', RATE_LIMIT_PER_MIN: '10000' } });
    await app.listen({ port: 0, host: '127.0.0.1' });
    const base = `http://127.0.0.1:${portOf(app)}`;
    const before = await app.inject({ method: 'GET', url: '/healthz?ready=1' });
    assert.equal(before.statusCode, 200);
    const inFlight = fetch(`${base}/v1/traces`, { method: 'POST', headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/octet-stream' }, body: Buffer.from(fakeSor()) });
    await sleep(250); // the upload is in its analysis
    // Shutdown begins (the first thing SIGTERM does). inject skips the socket and cannot be used once close() has started,
    // so the answers on a connection that is still open are checked here, through the same hooks.
    app.lifecycle.beginDrain();
    const ready = await app.inject({ method: 'GET', url: '/healthz?ready=1' });
    assert.equal(ready.statusCode, 503);
    assert.equal(ready.body, '{"ready":false}');
    assert.equal(ready.headers.connection, 'close');
    const live = await app.inject({ method: 'GET', url: '/healthz' });
    assert.equal(live.statusCode, 200);
    assert.deepEqual(live.json(), { ok: true });
    const head = await app.inject({ method: 'HEAD', url: '/healthz' });
    assert.equal(head.statusCode, 200);
    // new work is refused as before
    const status = await app.inject({ method: 'GET', url: '/v1/status', headers: { authorization: `Bearer ${KEY}` } });
    assert.equal(status.statusCode, 503);
    assert.equal(status.json().error.code, 'shutting_down');
    assert.match(logs(), /readiness: not ready: shutting down/);
    assert.doesNotMatch(ready.body, /shutting|drain/, 'the reason is in the log, not the answer');
    const stopping = shutdownService(app, { close: async () => undefined }, { deadlineMs: 10_000 });
    const r = await inFlight;
    assert.equal(r.status, 201, await r.text());
    const result = await stopping;
    assert.equal(result.clean, true);
    assert.equal(result.deadlineReached, false);
  });
});
