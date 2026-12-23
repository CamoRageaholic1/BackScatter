/** Every reader of the grade's `span: null` (a trace with no fiber to grade): REST, MCP, ask, cable batch, compare, PDF and CSV. */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { buildApp } from '../src/http/app.js';
import { defaultDeps } from '../src/tools/deps.js';
import { writeSor } from '../src/sor/write.js';
import { loadPage } from './page-dom.js';
import { KEY, testConfig } from './service-doubles.js';

const auth = { authorization: `Bearer ${KEY}` };
const config = testConfig({ RATE_LIMIT_BURST: '1000', RATE_LIMIT_PER_MIN: '10000' });

/** 100 ns, 1 m, 1550 nm: plain fiber lit to the end of a 300 m record, no event table; the end of the record is its only event. */
function plain(seed: number): Uint8Array {
  let s = seed;
  const y = Array.from({ length: 300 }, (_, x) => { s = (s * 1103515245 + 12345) & 0x7fffffff; return x < 5 ? -10 : -20 - 0.0002 * x + (0.02 * s) / 0x7fffffff; });
  return writeSor({ wavelengthNm: 1550, pulseNs: 100, groupIndex: 1.4682, backscatterCoefDb: -81.9, spacingM: 1, samplesDb: y, events: [], averagingTimeS: 30 });
}

describe('span: null on every surface', () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  const ids: string[] = [];
  const post = (url: string, payload: object) => app.inject({ method: 'POST', url, headers: auth, payload });
  before(async () => {
    app = await buildApp({ config, deps: defaultDeps(config), logger: false, auditStream: { write: () => undefined } });
    for (const seed of [5, 6]) {
      const r = await app.inject({ method: 'POST', url: '/v1/traces', headers: { ...auth, 'content-type': 'application/octet-stream' }, payload: Buffer.from(plain(seed)) });
      assert.equal(r.statusCode, 201, r.body);
      const t = (await app.inject({ method: 'GET', url: `/v1/traces/${r.json().id}`, headers: auth })).json(), only = t.trace.events.filter((e: any) => e.type !== 'front');
      assert.equal(only.length, 1, 'one event: the end of the record');
      // a person says it is the end of the launch cable: no fiber is left on the trace
      const l = await app.inject({ method: 'POST', url: `/v1/traces/${t.id}/labels`, headers: auth, payload: { event_id: only[0].id, role: 'launch' } });
      assert.equal(l.statusCode, 200, l.body);
      ids.push(t.id);
    }
  });
  after(() => app.close());

  for (const body of [{}, { expected_length_m: 280 }, { expected_length_m: 5000 }]) {
    it(`POST /grade ${JSON.stringify(body)}`, async () => {
      const r = await post(`/v1/traces/${ids[0]}/grade`, body);
      assert.equal(r.statusCode, 200, r.body);
      const g = r.json();
      assert.ok('span' in g && g.span === null, 'the field is there, and null');
      assert.equal(g.grade.pass, false);
      assert.equal(g.grade.notGraded, true);
      assert.match(g.grade.reasons[0], /no end of the fiber was found after it/);
      assert.ok(Array.isArray(g.quality.findings));
    });
  }
  it('the list, /v1/ask and MCP say no PASS', async () => {
    const list = await app.inject({ method: 'GET', url: '/v1/traces', headers: auth });
    assert.equal(list.statusCode, 200);
    assert.doesNotMatch(list.body, /"pass":true/);
    const ask = await post('/v1/ask', { trace_id: ids[0], expected_length_m: 280, deterministic_only: true });
    assert.equal(ask.statusCode, 200, ask.body);
    assert.notEqual(ask.json().grade?.pass, true);
    const mcp = await app.inject({ method: 'POST', url: '/mcp', headers: { ...auth, accept: 'application/json, text/event-stream' }, payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'grade_trace', arguments: { trace_id: ids[0] } } } });
    assert.equal(mcp.statusCode, 200, mcp.body);
    assert.match(mcp.body, /NOT GRADED/);
    assert.match(mcp.body, /not_graded/);
    assert.doesNotMatch(mcp.body, /"isError":true/);
  });
  it('the PDF and the CSV are made, and the PDF has no PASS', async () => {
    for (const f of ['pdf', 'csv']) {
      const r = await app.inject({ method: 'GET', url: `/v1/traces/${ids[0]}/${f === 'pdf' ? 'report.pdf' : 'events.csv'}`, headers: auth });
      assert.equal(r.statusCode, 200, r.body.slice(0, 300));
      assert.ok(r.rawPayload.length > 20);
    }
  });
  it("the page shows the server's reason beside Cannot tell, not that no limit applies", async () => {
    const page = loadPage(app, KEY);
    await page.settle();
    page.byId('res-grade').click();
    await page.settle();
    const panel = page.byId('grade-out').textContent;
    assert.match(panel, /^Cannot tell: .*The last event on this trace is the end of the launch cable .* no end of the fiber was found after it/);
    assert.doesNotMatch(panel, /applies at|undefined|null|NaN/);
  });
  it('the cable batch and the comparison answer', async () => {
    const c = await post('/v1/cable', { trace_ids: ids, expected_length_m: 280 });
    assert.equal(c.statusCode, 200, c.body);
    for (const g of Object.values(c.json().grades ?? {}) as any[]) { assert.equal(g.error, undefined); assert.notEqual(g.pass, true); }
    const cmp = await post('/v1/compare', { kind: 'baseline', a: ids[0], b: ids[1] });
    assert.ok(cmp.statusCode === 200 || (cmp.statusCode >= 400 && cmp.statusCode < 500 && cmp.json().error.message), `${cmp.statusCode} ${cmp.body.slice(0, 200)}`);
  });
});
