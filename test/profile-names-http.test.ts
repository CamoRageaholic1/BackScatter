/**
 * A profile name is text from the request: one that names an Object.prototype member is a 400 invalid_profile on every
 * route that takes a profile, never a 500 (whole-branch audit, parse L2).
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildApp } from '../src/http/app.js';
import { fakeDeps, fakeSor, KEY, testConfig } from './service-doubles.js';

describe('profile names on the routes', () => {
  it('grade and the cable batch answer 400 invalid_profile for constructor, __proto__, toString and hasOwnProperty, by name or as extends', async () => {
    const app = await buildApp({ config: testConfig({ RATE_LIMIT_BURST: '1000', RATE_LIMIT_PER_MIN: '10000' }), deps: fakeDeps(), logger: false });
    const auth = { authorization: `Bearer ${KEY}` };
    try {
      const ids: string[] = [];
      for (const c of ['n1', 'n2']) {
        const r = await app.inject({ method: 'POST', url: `/v1/traces?name=${c}.sor`, headers: { ...auth, 'content-type': 'application/octet-stream' }, payload: Buffer.from(fakeSor({ comment: c })) });
        assert.equal(r.statusCode, 201, r.body);
        ids.push(r.json().id);
      }
      for (const name of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
        for (const profile of [name, { extends: name }]) {
          const g = await app.inject({ method: 'POST', url: `/v1/traces/${ids[0]}/grade`, headers: auth, payload: { profile } });
          assert.equal(g.statusCode, 400, `grade ${JSON.stringify(profile)}: ${g.body}`);
          assert.equal(g.json().error.code, 'invalid_profile');
          const c = await app.inject({ method: 'POST', url: '/v1/cable', headers: auth, payload: { trace_ids: ids, profile } });
          assert.equal(c.statusCode, 400, `cable ${JSON.stringify(profile)}: ${c.body}`);
          assert.equal(c.json().error.code, 'invalid_profile');
        }
      }
    } finally {
      await app.close();
    }
  });
});
