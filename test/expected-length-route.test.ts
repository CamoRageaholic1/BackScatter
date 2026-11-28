/**
 * PUT /v1/traces/:id/expected-length: the plain write the page uses for each change of its length box when no grade is on
 * screen. It sets or clears the length the server keeps for a trace and nothing else: scope read (as grade), rate cost 1, one
 * `expected_length` audit record per change, no grade and no ask recorded, no model. Another key's trace answers 404. And every
 * reply that used a length says which: grade, ask, the cable batch (per fiber), the trace read and the fiber files (a header).
 * Simulated shots only.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { loadConfig } from '../src/config.js';
import { buildApp } from '../src/http/app.js';
import { defaultDeps } from '../src/tools/deps.js';
import { cutShot } from './page-shots.js';
import { KEY, KEY2, testConfig } from './service-doubles.js';

type App = Awaited<ReturnType<typeof buildApp>>;
const RO = 'read-only-key-0123456789abcdef';
const NOREAD = 'ask-only-key-0123456789abcdef';
const hdr = (k: string) => ({ authorization: `Bearer ${k}` });
const auth = hdr(KEY);
const A = cutShot('A', 21);
const B = cutShot('B', 22);

async function appWith(env: Record<string, string> = {}): Promise<App> {
  const config = loadConfig({ AUTH_MODE: 'apikey', API_KEYS: `${KEY},${KEY2},${RO}:read,${NOREAD}:ask`, LOG_LEVEL: 'silent', RATE_LIMIT_BURST: '1000', RATE_LIMIT_PER_MIN: '10000', ...env });
  return buildApp({ config, deps: defaultDeps(config), logger: false });
}
async function upload(a: App, s: { file: string; bytes: Uint8Array }, key = KEY): Promise<string> {
  const r = await a.inject({ method: 'POST', url: '/v1/traces?name=' + s.file, headers: { ...hdr(key), 'content-type': 'application/octet-stream' }, payload: Buffer.from(s.bytes) });
  assert.equal(r.statusCode, 201, r.body);
  return (r.json() as { id: string }).id;
}
const put = (a: App, id: string, payload: unknown, key = KEY) => a.inject({ method: 'PUT', url: `/v1/traces/${id}/expected-length`, headers: hdr(key), payload: payload as Record<string, unknown> });
const row = async (a: App, id: string) => ((await a.inject({ method: 'GET', url: '/v1/traces', headers: auth })).json() as { traces: Array<{ id: string; graded: unknown; expected_length_m: number | null }> }).traces.find((t) => t.id === id);

describe('PUT /v1/traces/:id/expected-length', () => {
  it('sets and clears the kept length, with one expected_length audit record per change and no grade or ask', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bsx-explen-put-'));
    const a = await appWith({ AUDIT_LOG: join(dir, 'audit.jsonl') });
    let id = '';
    try {
      id = await upload(a, A);
      const g = await a.inject({ method: 'POST', url: `/v1/traces/${id}/grade`, headers: auth, payload: {} });
      assert.equal(g.json().grade.pass, true);
      assert.deepEqual((await row(a, id))?.graded, { pass: true });
      const set = await put(a, id, { expected_length_m: 4000 });
      assert.equal(set.statusCode, 200, set.body);
      assert.deepEqual(set.json(), { trace_id: id, expected_length_m: 4000 });
      assert.equal((await row(a, id))?.expected_length_m, 4000);
      assert.equal((await row(a, id))?.graded, null, 'the grade made at no length no longer stands; no new grade is recorded');
      assert.deepEqual((await put(a, id, { expected_length_m: 4000 })).json(), { trace_id: id, expected_length_m: 4000 }, 'the same length again: no change');
      const clear = await put(a, id, { expected_length_m: null });
      assert.deepEqual(clear.json(), { trace_id: id, expected_length_m: null });
      assert.equal((await row(a, id))?.graded, null);
    } finally {
      await a.close();
    }
    try {
      const lines = readFileSync(join(dir, 'audit.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
      const after = lines.slice(lines.findIndex((l) => l.action === 'expected_length'));
      assert.deepEqual(after.map((l) => [l.action, l.expected_length_m]), [['expected_length', 4000], ['expected_length', null]], 'exactly one record per change, nothing else');
      for (const l of after) {
        assert.equal(l.trace_id, id);
        assert.match(String(l.trace_sha), /^[0-9a-f]{64}$/);
        assert.equal(typeof l.ip, 'string', 'a write carries the address');
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('scope read (as grade): a read-only key may; a key without read may not; another key\'s trace is 404', async () => {
    const a = await appWith();
    try {
      // A read-only key cannot upload (that is locate), so it has no trace of its own: its write on KEY's trace gets past the
      // scope check and answers 404 like every trace route; a key without read is refused at the scope check.
      const id = await upload(a, A);
      assert.equal((await put(a, id, { expected_length_m: 4000 }, KEY2)).json().error.code, 'trace_not_found', 'another key: 404, never 403');
      assert.equal((await put(a, id, { expected_length_m: 4000 }, KEY2)).statusCode, 404);
      assert.equal((await put(a, id, { expected_length_m: 4000 }, RO)).statusCode, 404, 'the read scope passes; the trace is not its own');
      const noRead = await put(a, id, { expected_length_m: 4000 }, NOREAD);
      assert.equal(noRead.statusCode, 403, noRead.body);
      assert.equal((await row(a, id))?.expected_length_m, null, 'none of those changed it');
    } finally {
      await a.close();
    }
  });

  it('validates as the other routes do: 1 to 400000 m or null, nothing else', async () => {
    const a = await appWith();
    try {
      const id = await upload(a, A);
      for (const bad of [{ expected_length_m: 0 }, { expected_length_m: 400001 }, { expected_length_m: '4000' }, {}, { expected_length_m: 4000, units: 'm', extra: 1 }]) {
        const r = await put(a, id, bad);
        assert.equal(r.statusCode, 400, JSON.stringify(bad) + ' ' + r.body);
      }
      assert.equal((await put(a, 'not-an-id', { expected_length_m: 4000 })).statusCode, 400);
      assert.equal((await put(a, 'abcdefabcdefabcd', { expected_length_m: 4000 })).statusCode, 404);
      assert.equal((await row(a, id))?.expected_length_m, null);
    } finally {
      await a.close();
    }
  });

  it('costs one rate token (an ask costs five)', async () => {
    const a = await appWith({ RATE_LIMIT_BURST: '6', RATE_LIMIT_PER_MIN: '1' });
    try {
      const id = await upload(a, A); // 2 of the 6 tokens
      const codes: number[] = [];
      for (let i = 0; i < 5; i++) codes.push((await put(a, id, { expected_length_m: 1000 + i })).statusCode);
      assert.deepEqual(codes, [200, 200, 200, 200, 429], 'four writes in the four tokens left');
    } finally {
      await a.close();
    }
  });

  it('reaches no model: it answers with the AI turned on and pointed nowhere', async () => {
    const a = await appWith({ AI_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'sk-test-not-used', ANTHROPIC_BASE_URL: 'http://127.0.0.1:9', AGENT_ALLOW_NON_AWS: 'true' });
    try {
      const id = await upload(a, A);
      const r = await put(a, id, { expected_length_m: 4000 });
      assert.equal(r.statusCode, 200, r.body);
    } finally {
      await a.close();
    }
  });
});

describe('every reply that used an expected length says which', () => {
  it('grade, ask, the cable batch per fiber, the trace read and the fiber files', async () => {
    const a = await buildApp({ config: testConfig({ RATE_LIMIT_BURST: '1000', RATE_LIMIT_PER_MIN: '10000' }), deps: defaultDeps(testConfig()), logger: false });
    try {
      const idA = await upload(a, A);
      const idB = await upload(a, B);
      await put(a, idA, { expected_length_m: 4000 });
      const g = (await a.inject({ method: 'POST', url: `/v1/traces/${idA}/grade`, headers: auth, payload: {} })).json();
      assert.equal(g.expected_length_m, 4000, 'grade without a length: the kept one, said');
      assert.equal(g.grade.pass, false);
      const gNone = (await a.inject({ method: 'POST', url: `/v1/traces/${idB}/grade`, headers: auth, payload: {} })).json();
      assert.equal(gNone.expected_length_m, null, 'none kept: null');
      const ask = (await a.inject({ method: 'POST', url: '/v1/ask', headers: auth, payload: { trace_id: idA, deterministic_only: true } })).json();
      assert.equal(ask.expected_length_m, 4000);
      const c = (await a.inject({ method: 'POST', url: '/v1/cable', headers: auth, payload: { trace_ids: [idA, idB] } })).json();
      assert.equal(c.grades[idA].expected_length_m, 4000);
      assert.equal(c.grades[idB].expected_length_m, null);
      assert.equal((await a.inject({ method: 'GET', url: `/v1/traces/${idA}`, headers: auth })).json().expected_length_m, 4000);
      for (const f of ['report.pdf', 'events.csv']) {
        assert.equal((await a.inject({ method: 'GET', url: `/v1/traces/${idA}/${f}`, headers: auth })).headers['x-expected-length-m'], '4000', f);
        assert.equal((await a.inject({ method: 'GET', url: `/v1/traces/${idB}/${f}`, headers: auth })).headers['x-expected-length-m'], 'none', f);
        assert.equal((await a.inject({ method: 'GET', url: `/v1/traces/${idB}/${f}?expected_length_m=1990`, headers: auth })).headers['x-expected-length-m'], '1990', `${f}: the query's length`);
      }
    } finally {
      await a.close();
    }
  });
});
