// The VETRO webhook receiver: POST /v1/vetro/webhook/<secret>. No API key (VETRO cannot send one);
// the path secret is the credential, compared in constant time, never logged or echoed.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildApp, safePath } from '../src/http/app.js';
import { ConfigError } from '../src/config.js';
import type { PlantProvider } from '../src/contract.js';
import type { Deps } from '../src/tools/types.js';
import { fakeDeps, KEY, testConfig } from './service-doubles.js';

const SECRET = 'whsec_0123456789abcdef0123456789abcdef';

function spyDeps(): { deps: Deps; calls: () => number } {
  const base = fakeDeps();
  let n = 0;
  const spy: PlantProvider = {
    name: 'vetro', ready: true, status: 'spy',
    listRoutes: async () => [], getRoute: async () => { throw new Error('no'); }, findRoutes: async () => [],
    invalidate: () => { n++; },
  };
  return { deps: { ...base, providers: () => [...base.providers().filter((p) => p.name !== 'vetro'), spy] }, calls: () => n };
}

const events = [
  { meta: { eventType: 'feature.updated' }, data: { vetro_id: '0000fake-0000-4000-8000-000000000001' } },
  { meta: { eventType: 'feature.created' }, data: { vetro_id: '0000fake-0000-4000-8000-000000000002' } },
];

describe('VETRO webhook receiver', () => {
  it('off unless VETRO_WEBHOOK_SECRET is set; then a delivery drops the cached VETRO features', async () => {
    const off = spyDeps();
    const a = await buildApp({ config: testConfig(), deps: off.deps, logger: false });
    try {
      const r = await a.inject({ method: 'POST', url: `/v1/vetro/webhook/${SECRET}`, payload: events });
      assert.equal(r.statusCode, 404);
      assert.equal(off.calls(), 0);
      assert.ok(!r.body.includes(SECRET), 'the secret is not echoed');
      const spec = await a.inject({ method: 'GET', url: '/openapi.json', headers: { authorization: `Bearer ${KEY}` } });
      assert.ok(!('/v1/vetro/webhook/{secret}' in spec.json().paths), 'not listed when off');
    } finally {
      await a.close();
    }
    const on = spyDeps();
    const b = await buildApp({ config: testConfig({ VETRO_WEBHOOK_SECRET: SECRET }), deps: on.deps, logger: false });
    try {
      const r = await b.inject({ method: 'POST', url: `/v1/vetro/webhook/${SECRET}`, payload: events });
      assert.equal(r.statusCode, 200, r.body);
      assert.deepEqual(r.json(), { ok: true, received: 2, events: { 'feature.updated': 1, 'feature.created': 1 }, invalidated: 1 });
      assert.equal(on.calls(), 1);
      // task events do not touch the plant
      const t = await b.inject({ method: 'POST', url: `/v1/vetro/webhook/${SECRET}`, payload: [{ meta: { eventType: 'task.updated' }, data: { status: 'done' } }] });
      assert.equal(t.json().invalidated, 0);
      assert.equal(on.calls(), 1);
      // change sets do; so does an event this receiver does not recognize
      await b.inject({ method: 'POST', url: `/v1/vetro/webhook/${SECRET}`, payload: [{ meta: { eventType: 'changeSet.updated' } }] });
      await b.inject({ method: 'POST', url: `/v1/vetro/webhook/${SECRET}`, payload: [{ something: 'else' }] });
      assert.equal(on.calls(), 3);
      const spec = await b.inject({ method: 'GET', url: '/openapi.json', headers: { authorization: `Bearer ${KEY}` } });
      assert.ok('/v1/vetro/webhook/{secret}' in spec.json().paths);
      assert.ok(!spec.body.includes(SECRET));
      const st = await b.inject({ method: 'GET', url: '/v1/status', headers: { authorization: `Bearer ${KEY}` } });
      assert.equal(st.json().config.vetroWebhook, 'on');
      assert.ok(!st.body.includes(SECRET));
    } finally {
      await b.close();
    }
  });

  it('a wrong secret, a wrong method or an API key instead of the secret is a plain 404, and repeated guesses are throttled', async () => {
    const on = spyDeps();
    const app = await buildApp({ config: testConfig({ VETRO_WEBHOOK_SECRET: SECRET }), deps: on.deps, logger: false });
    try {
      const wrong = await app.inject({ method: 'POST', url: `/v1/vetro/webhook/${SECRET.slice(0, -1)}x`, payload: events });
      assert.equal(wrong.statusCode, 404);
      assert.match(wrong.json().error.message, /\/v1\/vetro\/webhook\/\[redacted\]/);
      assert.equal((await app.inject({ method: 'GET', url: `/v1/vetro/webhook/${SECRET}` })).statusCode, 404);
      assert.equal((await app.inject({ method: 'POST', url: '/v1/vetro/webhook', payload: events, headers: { authorization: `Bearer ${KEY}` } })).statusCode, 404);
      assert.equal(on.calls(), 0);
      let last = 0;
      for (let i = 0; i < 25; i++) last = (await app.inject({ method: 'POST', url: `/v1/vetro/webhook/guess-${i}-0123456789abcdef0123456789`, payload: events })).statusCode;
      assert.equal(last, 429);
    } finally {
      await app.close();
    }
  });

  it('rejects bodies that are not events, and the secret never reaches the log', async () => {
    const lines: string[] = [];
    const on = spyDeps();
    const app = await buildApp({ config: testConfig({ VETRO_WEBHOOK_SECRET: SECRET, LOG_LEVEL: 'info' }), deps: on.deps, logStream: { write: (s) => void lines.push(s) } });
    try {
      assert.equal((await app.inject({ method: 'POST', url: `/v1/vetro/webhook/${SECRET}`, payload: 'null', headers: { 'content-type': 'application/json' } })).statusCode, 400);
      assert.equal((await app.inject({ method: 'POST', url: `/v1/vetro/webhook/${SECRET}`, payload: '{nope', headers: { 'content-type': 'application/json' } })).statusCode, 400);
      const big = Array.from({ length: 10_001 }, () => ({ meta: { eventType: 'feature.updated' } }));
      assert.equal((await app.inject({ method: 'POST', url: `/v1/vetro/webhook/${SECRET}`, payload: big })).statusCode, 413);
      assert.equal((await app.inject({ method: 'POST', url: `/v1/vetro/webhook/${SECRET}`, payload: events })).statusCode, 200);
    } finally {
      await app.close();
    }
    const log = lines.join('');
    assert.ok(log.includes('vetro_webhook'), 'the delivery is audited');
    assert.match(log, /"action":"vetro_webhook"[^\n]*"events":\{"feature\.updated":1,"feature\.created":1\},"invalidated":1/, 'with the event counts');
    assert.ok(log.includes('/v1/vetro/webhook/[redacted]'));
    assert.ok(!log.includes(SECRET), 'the secret is never logged');
  });

  it('config: the secret must be long and URL safe; safePath hides it', () => {
    assert.throws(() => testConfig({ VETRO_WEBHOOK_SECRET: 'short' }), ConfigError);
    assert.throws(() => testConfig({ VETRO_WEBHOOK_SECRET: 'has spaces and is long enough to pass the length' }), /URL safe/);
    assert.equal(safePath(`/v1/vetro/webhook/${SECRET}?x=1`), '/v1/vetro/webhook/[redacted]');
    assert.equal(safePath('/v1/status?q=1'), '/v1/status');
  });
});
