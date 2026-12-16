// A refused cable batch or grade changes nothing: every check that can refuse it runs before a kept expected length is
// set (the reviewer's two probes: an unknown id in a cable batch, an unknown profile on a grade).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildApp } from '../src/http/app.js';
import { fakeDeps, fakeSor, KEY, testConfig } from './service-doubles.js';

const auth = { authorization: `Bearer ${KEY}` };

async function setup() {
  const lines: string[] = [];
  const app = await buildApp({ config: testConfig({ RATE_LIMIT_BURST: '1000', RATE_LIMIT_PER_MIN: '10000' }), deps: fakeDeps(), logger: false, auditStream: { write: (s: string) => void lines.push(s) } });
  const ids: string[] = [];
  for (const c of ['fiber 1', 'fiber 2', 'fiber 3']) {
    const r = await app.inject({ method: 'POST', url: '/v1/traces', headers: { ...auth, 'content-type': 'application/octet-stream' }, payload: Buffer.from(fakeSor({ comment: c })) });
    assert.equal(r.statusCode, 201, r.body);
    ids.push(r.json().id);
  }
  for (const id of ids) {
    const r = await app.inject({ method: 'PUT', url: `/v1/traces/${id}/expected-length`, headers: auth, payload: { expected_length_m: 4321 } });
    assert.equal(r.statusCode, 200, r.body);
  }
  const kept = async (id: string) => (await app.inject({ method: 'GET', url: `/v1/traces/${id}`, headers: auth })).json().expected_length_m;
  const lengthAudits = () => lines.map((l) => JSON.parse(l)).filter((r) => r.action === 'expected_length').length;
  return { app, ids, kept, lengthAudits, lines };
}

describe('a refused request leaves the kept expected length as it was', () => {
  it('POST /v1/cable with an id that is not there answers 404 and sets no fiber length', async () => {
    const { app, ids, kept, lengthAudits, lines } = await setup();
    try {
      const audits = lengthAudits();
      const r = await app.inject({ method: 'POST', url: '/v1/cable', headers: auth, payload: { trace_ids: [...ids, '0123456789abcdef'], expected_length_m: 12345 } });
      assert.equal(r.statusCode, 404, r.body);
      assert.equal(r.json().error.code, 'trace_not_found');
      for (const id of ids) assert.equal(await kept(id), 4321, `trace ${id} keeps its length`);
      assert.equal(lengthAudits(), audits, 'no expected_length audit for a refused batch');
      assert.ok(lines.some((l) => /"action":"cable"/.test(l) && /"ok":false/.test(l)), 'the refused batch is audited as before');
      // the unknown id first: the same 404, nothing set
      const first = await app.inject({ method: 'POST', url: '/v1/cable', headers: auth, payload: { trace_ids: ['0123456789abcdef', ...ids], expected_length_m: 12345 } });
      assert.equal(first.statusCode, 404);
      for (const id of ids) assert.equal(await kept(id), 4321);
    } finally {
      await app.close();
    }
  });

  it('POST /v1/cable with an unknown profile or too few traces answers 400 and sets no fiber length', async () => {
    const { app, ids, kept, lengthAudits } = await setup();
    try {
      const audits = lengthAudits();
      const bad = await app.inject({ method: 'POST', url: '/v1/cable', headers: auth, payload: { trace_ids: ids, expected_length_m: 12345, profile: 'no-such-profile' } });
      assert.equal(bad.statusCode, 400, bad.body);
      assert.equal(bad.json().error.code, 'invalid_profile');
      const one = await app.inject({ method: 'POST', url: '/v1/cable', headers: auth, payload: { trace_ids: [ids[0], ids[0]], expected_length_m: 12345 } });
      assert.equal(one.statusCode, 400, one.body);
      for (const id of ids) assert.equal(await kept(id), 4321);
      assert.equal(lengthAudits(), audits);
      // and a batch that passes its checks still keeps the length, as before
      const ok = await app.inject({ method: 'POST', url: '/v1/cable', headers: auth, payload: { trace_ids: ids, expected_length_m: 12345 } });
      assert.equal(ok.statusCode, 200, ok.body);
      for (const id of ids) assert.equal(await kept(id), 12345);
      assert.equal(lengthAudits(), audits + 3);
    } finally {
      await app.close();
    }
  });

  it('POST /v1/traces/:id/grade with an unknown profile answers 400 and keeps the old length', async () => {
    const { app, ids, kept, lengthAudits } = await setup();
    try {
      const audits = lengthAudits();
      const r = await app.inject({ method: 'POST', url: `/v1/traces/${ids[0]}/grade`, headers: auth, payload: { profile: 'no-such-profile', expected_length_m: 999 } });
      assert.equal(r.statusCode, 400, r.body);
      assert.equal(r.json().error.code, 'invalid_profile');
      assert.equal(await kept(ids[0]), 4321);
      // a span that cannot be defined is refused the same way
      const span = await app.inject({ method: 'POST', url: `/v1/traces/${ids[0]}/grade`, headers: auth, payload: { launch_end: 'sor-999', expected_length_m: 999 } });
      assert.equal(span.statusCode, 422, span.body);
      assert.equal(span.json().error.code, 'span_invalid');
      assert.equal(await kept(ids[0]), 4321);
      assert.equal(lengthAudits(), audits);
      const ok = await app.inject({ method: 'POST', url: `/v1/traces/${ids[0]}/grade`, headers: auth, payload: { expected_length_m: 999 } });
      assert.equal(ok.statusCode, 200, ok.body);
      assert.equal(await kept(ids[0]), 999);
    } finally {
      await app.close();
    }
  });
});
