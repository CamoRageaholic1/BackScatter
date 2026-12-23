/**
 * A trace with no event past the OTDR port says "No event found": no distance, no event and nobody sent to a splice case.
 * 2.4.0 named the port itself, "0.0 ft: check the splice case". With no light past the port it says that too, and that a bad
 * patch cord, a break at the port and a weak pulse look the same. Simulated records only.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { buildApp } from '../src/http/app.js';
import { defaultDeps } from '../src/tools/deps.js';
import { writeSor } from '../src/sor/write.js';
import { loadPage } from './page-dom.js';
import { KEY, testConfig } from './service-doubles.js';

const auth = { authorization: `Bearer ${KEY}` };
const config = testConfig({ RATE_LIMIT_BURST: '1000', RATE_LIMIT_PER_MIN: '10000' });
const STEPS_AWAY = /splice case|crush|locate|dig|0\.0 (ft|m)\b/i;

/** 10 ns, 0.5 m, 1550 nm: the port's reflection, fiber to `len` (m), its open end, then noise to the end of the record. No event table. */
function shot(len: number, rec: number, seed: number): Uint8Array {
  let s = seed;
  const r = () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const g = () => Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r());
  const y = Array.from({ length: rec / 0.5 }, (_, i) => {
    const x = i * 0.5, port = -6 - 8 * Math.max(0, x - 1), fiber = x < len ? -20 - 0.0002 * x : len > 0 ? -8 - 30 * Math.max(0, x - len - 1) : -99;
    return 5 * Math.log10(Math.abs(10 ** (Math.max(port, fiber) / 5) + 10 ** (-29 / 5) * g()) + 1e-12);
  });
  return writeSor({ wavelengthNm: 1550, pulseNs: 10, groupIndex: 1.4682, backscatterCoefDb: -81.9, spacingM: 0.5, samplesDb: y, events: [], averagingTimeS: 30 });
}

describe('no event past the OTDR port', () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  const post = (url: string, payload: object) => app.inject({ method: 'POST', url, headers: auth, payload });
  const upload = async (b: Uint8Array) => {
    const r = await app.inject({ method: 'POST', url: '/v1/traces', headers: { ...auth, 'content-type': 'application/octet-stream' }, payload: Buffer.from(b) });
    assert.equal(r.statusCode, 201, r.body);
    const t = (await app.inject({ method: 'GET', url: `/v1/traces/${r.json().id}`, headers: auth })).json();
    assert.deepEqual([...new Set(t.trace.events.map((e: any) => e.type))], ['front'], 'only the port');
    assert.equal(r.json().fault ?? null, null, 'the upload names no fault');
    assert.equal(t.fault, null, 'the trace names no fault');
    return t.id as string;
  };
  const tool = async (name: string, args: object) => {
    const r = await app.inject({ method: 'POST', url: '/mcp', headers: { ...auth, accept: 'application/json, text/event-stream' }, payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } });
    assert.equal(r.statusCode, 200, r.body);
    assert.doesNotMatch(r.body, /"isError":true/, r.body.slice(0, 400));
    return r.body;
  };
  let lit = '', dark = '';
  before(async () => {
    app = await buildApp({ config, deps: defaultDeps(config), logger: false, auditStream: { write: () => undefined } });
    lit = await upload(shot(4960, 5000, 5));
    dark = await upload(shot(0, 5000, 6));
  });
  after(() => app.close());

  for (const which of ['lit', 'dark'] as const) for (const exp of [undefined, 9000]) {
    it(`/v1/ask, ${which}, ${exp ? `expected ${exp} m` : 'no expected length'}`, async () => {
      const r = await post('/v1/ask', { trace_id: which === 'lit' ? lit : dark, ...(exp ? { expected_length_m: exp } : {}), deterministic_only: true });
      assert.equal(r.statusCode, 200, r.body);
      const a = r.json();
      assert.equal(a.outcome, 'no_event');
      assert.equal(a.continuity, 'cannot_tell');
      assert.equal(a.finding, null);
      assert.equal(a.fault, null);
      assert.notEqual(a.grade?.pass, true);
      assert.match(a.headline, /^No event found/);
      assert.equal(/no light is seen past the OTDR port/.test(a.headline), which === 'dark', a.headline);
      const words = [a.answer, a.headline, ...a.nextSteps, ...a.warnings].join(' ');
      assert.doesNotMatch(words, STEPS_AWAY);
      assert.match(a.nextSteps.join(' '), /longer pulse or more averaging/);
      assert.match(a.nextSteps[which === 'dark' ? 0 : 2], /connection at the OTDR/);
      if (which === 'lit') assert.match(a.headline, /If the recording stops just after the end of the fiber, set the range to 1\.5 to 2 times the length/);
      if (which === 'lit') assert.match(a.nextSteps.join(' '), /add an event there by hand/);
    });
  }
  it('MCP: find_fault has no finding to report, and analyze_trace names no fault', async () => {
    for (const id of [lit, dark]) {
      const f = await tool('find_fault', { trace_id: id, expected_length_m: 9000 });
      assert.match(f, /no_event/);
      assert.doesNotMatch(f, /report_finding_args|splice case/);
      assert.doesNotMatch(await tool('analyze_trace', { trace_id: id }), /Closest thing to a fault|splice case/);
    }
  });
  it('the PDF, the CSV and the picture are made', async () => {
    for (const id of [lit, dark]) for (const p of ['report.pdf', 'events.csv', 'plot.png']) for (const q of ['', '?expected_length_m=9000']) {
      const r = await app.inject({ method: 'GET', url: `/v1/traces/${id}/${p}${q}`, headers: auth });
      assert.equal(r.statusCode, 200, `${p}${q} ${r.body.slice(0, 200)}`);
      if (p === 'events.csv') assert.doesNotMatch(r.body, /\bPASS\b|length past launch/);
    }
  });
  it('the page says it at the top, with no distance, and gives the steps', async () => {
    const page = loadPage(app, KEY);
    await page.settle();
    const ask = page.byId('res-find');
    if (!ask.hidden) { ask.click(); await page.settle(); }
    assert.match(page.byId('result-h').textContent, /^No event found/);
    assert.equal(page.byId('res-word').textContent, 'Cannot tell');
    assert.match(page.byId('res-why').textContent, /^First: (If the plot shows|Check the connection)/);
    assert.match(page.byId('ai-out').textContent, /connection at the OTDR/);
    assert.doesNotMatch(page.byId('result').textContent + page.byId('ai-out').textContent, STEPS_AWAY);
    assert.doesNotMatch(page.byId('ai-out').textContent, /undefined|null|NaN/);
    assert.equal(page.byId('res-find').hidden, true, 'nothing more to find');
  });
  it('an event added by hand is then the answer', async () => {
    const r = await post(`/v1/traces/${lit}/events`, { x_m: 2500 });
    assert.ok(r.statusCode === 200 || r.statusCode === 201, r.body);
    const a = (await post('/v1/ask', { trace_id: lit, deterministic_only: true })).json();
    assert.notEqual(a.outcome, 'no_event');
    assert.ok(Math.abs(a.finding.display_m - 2500) < 50, a.headline);
  });
});
