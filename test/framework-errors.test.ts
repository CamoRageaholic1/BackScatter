// A URL the router cannot read is answered with the service's error body, a request id and the security headers
// (Fastify's frameworkErrors), as every other answer: a broken percent escape (400) and an over-long path part (414).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildApp } from '../src/http/app.js';
import { fakeDeps, KEY, testConfig } from './service-doubles.js';

describe('framework errors', () => {
  it('GET /v1/traces/%zz and an over-long id carry the error body, the request id and the security headers', async () => {
    const app = await buildApp({ config: testConfig(), deps: fakeDeps(), logger: false });
    try {
      for (const [url, status, code] of [['/v1/traces/%zz', 400, 'bad_url'], [`/v1/traces/${'a'.repeat(200)}`, 414, 'path_too_long']] as const) {
        const r = await app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${KEY}` } });
        assert.equal(r.statusCode, status, `${url}: ${r.body}`);
        const b = r.json() as { error: { code: string; message: string; request_id: string } };
        assert.equal(b.error.code, code);
        assert.match(b.error.request_id, /^[0-9a-f-]{36}$/);
        assert.equal(r.headers['x-request-id'], b.error.request_id);
        assert.equal(r.headers['x-content-type-options'], 'nosniff');
        assert.equal(r.headers['x-frame-options'], 'DENY');
        assert.equal(r.headers['cache-control'], 'no-store');
        assert.match(String(r.headers['content-security-policy']), /default-src 'none'/);
        assert.ok(!r.body.includes('FST_ERR'), 'no framework code in the answer');
      }
    } finally {
      await app.close();
    }
  });
});
