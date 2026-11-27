// Scope and rate cost follow the route the router matched, not the raw URL. The router decodes the path
// (`/v1/%74races` is `/v1/traces`), so a read-only key that spelled a path with percent escapes used to get
// the scope and the cost of a route that does not exist and still reached the real handler.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { loadConfig } from '../src/config.js';
import { buildApp, scopeFor } from '../src/http/app.js';
import { defaultDeps } from '../src/tools/deps.js';

const READ = 'scope-read-0123456789abcdef';
const LOCATE = 'scope-locate-0123456789abcdef';
const FULL = 'scope-full-0123456789abcdef';
const bearer = (k: string) => ({ authorization: `Bearer ${k}` });
const ID = '0123456789abcdef';
const JSON_H = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
const OCT = { 'content-type': 'application/octet-stream' };
const RPC = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });

type App = Awaited<ReturnType<typeof buildApp>>;
let app: App;
let close: () => Promise<void>;

before(async () => {
  const config = loadConfig({ AUTH_MODE: 'apikey', API_KEYS: `${READ}:read,${LOCATE}:read+locate,${FULL}`, LOG_LEVEL: 'silent', RATE_LIMIT_BURST: '1000', RATE_LIMIT_PER_MIN: '10000' });
  const deps = defaultDeps(config);
  app = await buildApp({ config, deps, logger: false });
  close = async () => {
    await app.close();
    await deps.close?.();
  };
});
after(async () => close());

interface Case {
  label: string;
  method: 'POST' | 'DELETE';
  plain: string;
  encoded: string[];
  headers: Record<string, string>;
  payload?: string;
}
// Every route that needs more than `read`, each with encoded spellings of the one segment that makes it so.
const SCOPED: Case[] = [
  { label: 'upload (locate)', method: 'POST', plain: '/v1/traces?name=a.sor', encoded: ['/v1/%74races?name=a.sor', '/%76%31/%74%72%61%63%65%73?name=a.sor'], headers: OCT, payload: 'x' },
  { label: 'labels (locate)', method: 'POST', plain: `/v1/traces/${ID}/labels`, encoded: [`/v1/traces/${ID}/label%73`, `/v1/traces/${ID}/%6Cabels`, `/v1/%74races/${ID}/labels`], headers: JSON_H, payload: '{}' },
  { label: 'events (locate)', method: 'POST', plain: `/v1/traces/${ID}/events`, encoded: [`/v1/traces/${ID}/event%73`, `/v1/traces/${ID}/%65vents`], headers: JSON_H, payload: '{}' },
  { label: 'delete a trace (locate)', method: 'DELETE', plain: `/v1/traces/${ID}`, encoded: [`/v1/%74races/${ID}`, `/v1/traces/%30123456789abcdef`], headers: {} },
  { label: 'MCP (locate)', method: 'POST', plain: '/mcp', encoded: ['/mc%70', '/%6dcp', '/%6Dc%70'], headers: JSON_H, payload: RPC },
  { label: 'ask (ask)', method: 'POST', plain: '/v1/ask', encoded: ['/v1/as%6B', '/v1/as%6b', '/v1/%61sk'], headers: JSON_H, payload: JSON.stringify({ trace_id: ID }) },
  { label: 'review (ask)', method: 'POST', plain: `/v1/traces/${ID}/review`, encoded: [`/v1/traces/${ID}/revie%77`, `/v1/traces/${ID}/%72eview`], headers: JSON_H, payload: '{}' },
];

const send = (key: string | null, c: Case, url: string) =>
  app.inject({ method: c.method, url, headers: { ...(key ? bearer(key) : {}), ...c.headers }, ...(c.payload !== undefined ? { payload: c.payload } : {}) });

describe('scope is decided from the matched route, not the raw URL', () => {
  for (const c of SCOPED) {
    it(`${c.label}: a read-only key gets 403 forbidden for every spelling`, async () => {
      for (const url of [c.plain, ...c.encoded]) {
        const r = await send(READ, c, url);
        assert.equal(r.statusCode, 403, `${c.method} ${url} -> ${r.statusCode} ${r.body.slice(0, 120)}`);
        assert.equal(r.json().error.code, 'forbidden', url);
      }
    });
  }

  for (const c of SCOPED.filter((x) => x.label.includes('(ask)'))) {
    it(`${c.label}: a key with read+locate but no ask gets 403 for every spelling`, async () => {
      for (const url of [c.plain, ...c.encoded]) {
        const r = await send(LOCATE, c, url);
        assert.equal(r.statusCode, 403, `${c.method} ${url} -> ${r.statusCode}`);
        assert.equal(r.json().error.code, 'forbidden', url);
      }
    });
  }

  it('a key with the scope gets the same answer from every spelling as from the plain path', async () => {
    for (const c of SCOPED) {
      const base = await send(FULL, c, c.plain);
      assert.notEqual(base.statusCode, 403, `${c.plain} must be allowed for the full key`);
      for (const url of c.encoded) {
        const r = await send(FULL, c, url);
        // The id-in-path variants (%30 for 0) name the same trace, so the answers match too.
        assert.equal(r.statusCode, base.statusCode, `${c.method} ${url}: ${r.statusCode} vs ${base.statusCode} for ${c.plain}`);
      }
    }
  });

  it('a request that matches no route keeps its 401 and 404', async () => {
    const none = await app.inject({ method: 'GET', url: '/v1/nope' });
    assert.equal(none.statusCode, 401);
    const noneEnc = await app.inject({ method: 'GET', url: '/v1/n%6Fpe' });
    assert.equal(noneEnc.statusCode, 401);
    const read = await app.inject({ method: 'GET', url: '/v1/n%6Fpe', headers: bearer(READ) });
    assert.equal(read.statusCode, 404);
    assert.equal(read.json().error.code, 'not_found');
    const post = await app.inject({ method: 'POST', url: '/v1/n%6Fpe', headers: { ...bearer(READ), ...JSON_H }, payload: '{}' });
    assert.equal(post.statusCode, 404);
  });

  it('no path becomes public: an encoded spelling of a public path still needs a credential', async () => {
    for (const url of ['/healt%68z', '/%68ealthz', '/favicon%2Esvg', '/.well-known/secur%69ty.txt']) {
      const r = await app.inject({ method: 'GET', url });
      assert.equal(r.statusCode, 401, url);
    }
    assert.equal((await app.inject({ method: 'GET', url: '/healthz' })).statusCode, 200);
  });

  it('scopeFor takes the route pattern', () => {
    assert.equal(scopeFor('POST', '/v1/traces'), 'locate');
    assert.equal(scopeFor('POST', '/v1/traces/:id/labels'), 'locate');
    assert.equal(scopeFor('POST', '/v1/traces/:id/events'), 'locate');
    assert.equal(scopeFor('DELETE', '/v1/traces/:id/events/:eventId'), 'locate');
    assert.equal(scopeFor('POST', '/v1/traces/:id/review'), 'ask');
    assert.equal(scopeFor('POST', '/v1/ask'), 'ask');
    assert.equal(scopeFor('POST', '/mcp'), 'locate');
    assert.equal(scopeFor('GET', '/v1/traces'), 'read');
    assert.equal(scopeFor('POST', '/v1/traces/:id/measure'), 'read');
  });
});

describe('rate cost is decided from the matched route, not the raw URL', () => {
  // Burst 10 and a refill of 1 token a minute: a cost-2 route lets 5 requests through, a cost-5 route lets 2.
  const K = ['rate-a-0123456789abcdef', 'rate-b-0123456789abcdef', 'rate-c-0123456789abcdef', 'rate-d-0123456789abcdef', 'rate-e-0123456789abcdef', 'rate-f-0123456789abcdef'];
  let rapp: App;
  let rclose: () => Promise<void>;
  before(async () => {
    const config = loadConfig({ AUTH_MODE: 'apikey', API_KEYS: K.join(','), LOG_LEVEL: 'silent', RATE_LIMIT_BURST: '10', RATE_LIMIT_PER_MIN: '1' });
    const deps = defaultDeps(config);
    rapp = await buildApp({ config, deps, logger: false });
    rclose = async () => {
      await rapp.close();
      await deps.close?.();
    };
  });
  after(async () => rclose());

  /** How many requests one key gets through before its first 429. */
  async function allowed(key: string, c: Case, url: string): Promise<number> {
    for (let n = 0; n < 12; n++) {
      const r = await rapp.inject({ method: c.method, url, headers: { ...bearer(key), ...c.headers }, ...(c.payload !== undefined ? { payload: c.payload } : {}) });
      if (r.statusCode === 429) return n;
    }
    return 12;
  }

  const upload = SCOPED[0];
  const ask = SCOPED[5];

  it('upload (heavy, 2 tokens): the plain and the encoded spelling are cut off at the same request', async () => {
    assert.equal(await allowed(K[0], upload, upload.plain), 5);
    assert.equal(await allowed(K[1], upload, upload.encoded[0]), 5);
  });

  it('ask (5 tokens): the plain and the encoded spelling are cut off at the same request', async () => {
    assert.equal(await allowed(K[2], ask, ask.plain), 2);
    assert.equal(await allowed(K[3], ask, ask.encoded[0]), 2);
  });

  it('a GET picture route (heavy) is charged under an encoded spelling too', async () => {
    const get = async (key: string, url: string) => {
      for (let n = 0; n < 12; n++) {
        const r = await rapp.inject({ method: 'GET', url, headers: bearer(key) });
        if (r.statusCode === 429) return n;
      }
      return 12;
    };
    assert.equal(await get(K[4], `/v1/traces/${ID}/plot.png`), 5);
    assert.equal(await get(K[5], `/v1/traces/${ID}/plot%2Epng`), 5);
  });
});
