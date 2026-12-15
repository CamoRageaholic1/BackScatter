// POST /v1/ask with a file stores the file, as an upload does: it needs the locate scope as well as ask. A JSON ask on a
// stored trace needs ask alone, as before.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildApp } from '../src/http/app.js';
import { fakeDeps, fakeSor, KEY, testConfig } from './service-doubles.js';

const ASK_ONLY = 'ask-only-key-0123456789abcdef';

function form(data: Uint8Array) {
  const boundary = 'askscope0123456789';
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.sor"\r\nContent-Type: application/octet-stream\r\n\r\n`),
    Buffer.from(data),
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return { body, type: `multipart/form-data; boundary=${boundary}` };
}

describe('/v1/ask with a file needs locate', () => {
  it('an ask-only key is refused with 403 before its file is read, stores nothing, and can still ask about a stored trace', async () => {
    const lines: string[] = [];
    const app = await buildApp({ config: testConfig({ API_KEYS: `${KEY},${ASK_ONLY}:read+ask`, RATE_LIMIT_BURST: '1000', RATE_LIMIT_PER_MIN: '10000' }), deps: fakeDeps(), logger: false, auditStream: { write: (s: string) => void lines.push(s) } });
    try {
      const f = form(fakeSor({ comment: 'not stored' }));
      const r = await app.inject({ method: 'POST', url: '/v1/ask', headers: { authorization: `Bearer ${ASK_ONLY}`, 'content-type': f.type }, payload: f.body });
      assert.equal(r.statusCode, 403, r.body);
      assert.equal(r.json().error.code, 'forbidden');
      assert.match(r.json().error.message, /"locate" scope/);
      assert.equal(r.headers.connection, 'close');
      const list = await app.inject({ method: 'GET', url: '/v1/traces', headers: { authorization: `Bearer ${ASK_ONLY}` } });
      assert.equal(list.json().count, 0, 'nothing was stored');
      assert.ok(!lines.some((l) => /"action":"upload"/.test(l)));
      assert.ok(lines.some((l) => /"action":"refused"/.test(l) && /"http_status":403/.test(l)), 'the refusal is audited');
      // a JSON ask needs ask alone (the trace is not this key's, so 404, not 403)
      const j = await app.inject({ method: 'POST', url: '/v1/ask', headers: { authorization: `Bearer ${ASK_ONLY}`, 'content-type': 'application/json' }, payload: { trace_id: '0123456789abcdef', deterministic_only: true } });
      assert.equal(j.statusCode, 404, j.body);
      // a key with every scope asks with a file as before
      const g = form(fakeSor({ comment: 'stored' }));
      const ok = await app.inject({ method: 'POST', url: '/v1/ask', headers: { authorization: `Bearer ${KEY}`, 'content-type': g.type }, payload: g.body });
      assert.equal(ok.statusCode, 200, ok.body);
    } finally {
      await app.close();
    }
  });
});
