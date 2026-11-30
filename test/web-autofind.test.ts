/**
 * The page's automatic find (when a trace opens and the status says the AI is off) is always deterministic: an old tab
 * whose status said "off" must not send a trace to a model the server has turned on since (web recheck of 1dfc106). The
 * Privacy text: data goes to the AI service only when you click Find the fault. The real app.js against the real server
 * (test/page-dom.ts) and the scripted model server; simulated shots only.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { startMockModelServer, type MockServer } from '../src/agent/mockServer.js';
import { buildApp } from '../src/http/app.js';
import { simShot } from '../src/multi/sim.js';
import { defaultDeps } from '../src/tools/deps.js';
import { loadPage } from './page-dom.js';
import { KEY, testConfig } from './service-doubles.js';

let mock: MockServer;
before(async () => { mock = await startMockModelServer({ apiKey: 'mock-key' }); });
after(async () => mock.close());

/* eslint-disable @typescript-eslint/no-explicit-any */
const LINK = { elements: [{ t: 'fiber', len: 500 }, { t: 'connector', loss: 0.3, refl: -50 }, { t: 'fiber', len: 1500 }, { t: 'end', refl: -14.7 }] } as any;

describe('page: the automatic find never reaches a model', () => {
  it('a tab whose status says the AI is off, on a server that has it on: the find it runs by itself is deterministic_only', async () => {
    const config = testConfig({ AI_PROVIDER: 'bedrock_mantle', BEDROCK_API_KEY: 'mock-key', BEDROCK_MANTLE_BASE_URL: mock.url, AGENT_ALLOW_NON_AWS: 'true', BEDROCK_MODEL: 'mock-good', RATE_LIMIT_BURST: '1000', RATE_LIMIT_PER_MIN: '10000' });
    const app = await buildApp({ config, deps: defaultDeps(config), logger: false });
    const auth = { authorization: `Bearer ${KEY}` };
    try {
      const status = (await app.inject({ method: 'GET', url: '/v1/status', headers: auth })).json();
      assert.notEqual(status.ai.provider, 'off', 'the server has the AI on');
      const old = { ...status, ai: { ...status.ai, provider: 'off' } };
      const up = await app.inject({ method: 'POST', url: '/v1/traces?name=a.sor', headers: { ...auth, 'content-type': 'application/octet-stream' }, payload: Buffer.from(simShot(LINK, { lambda: 1550, seed: 11 }).bytes) });
      assert.equal(up.statusCode, 201, up.body);
      const n = mock.requests.length;
      const page = loadPage(app, KEY, { link: (m, url) => (m === 'GET' && url.endsWith('/v1/status') ? { json: old } : undefined) });
      await page.settle();
      const asks = page.requests.filter((r) => r.said === 'POST /v1/ask');
      assert.ok(asks.length >= 1, 'the page ran its automatic find');
      assert.ok(asks.every((r) => (r.body as { deterministic_only?: boolean }).deterministic_only === true), JSON.stringify(asks.map((r) => r.body)));
      assert.equal(mock.requests.length - n, 0, 'no request reached the model');
    } finally {
      await app.close();
    }
  });

  it('the re-ask after the person edits the length while an answer is on its way is deterministic_only too (web recheck of a8005dd)', async () => {
    const config = testConfig({ AI_PROVIDER: 'bedrock_mantle', BEDROCK_API_KEY: 'mock-key', BEDROCK_MANTLE_BASE_URL: mock.url, AGENT_ALLOW_NON_AWS: 'true', BEDROCK_MODEL: 'mock-good', RATE_LIMIT_BURST: '1000', RATE_LIMIT_PER_MIN: '10000' });
    const app = await buildApp({ config, deps: defaultDeps(config), logger: false });
    const auth = { authorization: `Bearer ${KEY}` };
    try {
      const status = (await app.inject({ method: 'GET', url: '/v1/status', headers: auth })).json();
      const old = { ...status, ai: { ...status.ai, provider: 'off' } };
      const up = await app.inject({ method: 'POST', url: '/v1/traces?name=a.sor', headers: { ...auth, 'content-type': 'application/octet-stream' }, payload: Buffer.from(simShot(LINK, { lambda: 1550, seed: 11 }).bytes) });
      assert.equal(up.statusCode, 201, up.body);
      const n = mock.requests.length;
      // the first find is held on the way, so the person's edit lands while it is out
      let asks = 0;
      const page = loadPage(app, KEY, { link: (m, url) => (m === 'GET' && url.endsWith('/v1/status') ? { json: old } : m === 'POST' && url.endsWith('/v1/ask') && ++asks === 1 ? { delayMs: 300 } : undefined) });
      await new Promise((r) => setTimeout(r, 150));
      const ex = page.byId('expected');
      ex.value = '1900';
      ex.dispatch('input');
      ex.dispatch('change');
      await page.settle();
      const bodies = page.requests.filter((r) => r.said === 'POST /v1/ask').map((r) => r.body as { deterministic_only?: boolean });
      assert.ok(bodies.length >= 2, `the find, then the re-ask after the edit (${bodies.length} asks)`);
      assert.ok(bodies.every((b) => b.deterministic_only === true), JSON.stringify(bodies));
      assert.equal(mock.requests.length - n, 0, 'no request reached the model');
    } finally {
      await app.close();
    }
  });
});
