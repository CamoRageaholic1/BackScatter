/**
 * "No clear fault" is said only when the grade of the same trace names no fault and no doubt: else /v1/ask, MCP and the page give
 * the grade's first reason and what to do. Words only: the outcome and the confidence stay. Simulated records only.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { buildApp } from '../src/http/app.js';
import { simShot } from '../src/multi/sim.js';
import { writeSor } from '../src/sor/write.js';
import { gradeSays } from '../src/span/grade.js';
import { defaultDeps } from '../src/tools/deps.js';
import { findFault } from '../src/tools/finding.js';
import { analyzeBytes } from '../src/tools/service.js';
import { loadPage } from './page-dom.js';
import { KEY, testConfig, testCtx } from './service-doubles.js';

const auth = { authorization: `Bearer ${KEY}` };
const config = testConfig({ RATE_LIMIT_BURST: '1000', RATE_LIMIT_PER_MIN: '10000', DEFAULT_UNITS: 'm' });
const CLEAR = /no clear fault|If service is still down/i;
const SAYS = /no event in the list reaches 0\.15 dB, but the loss at 15\.000 km was not read, so this trace cannot say there is no fault\./;
const STEP = /No break found, but the loss at 15\.000 km was not read\. Shoot from the other end, or, well before the end of the fiber, put a cursor there on the plot and add the event by hand/;

/** 1 us, 2.5 m, 1550 nm: 25 km of fiber and its open end; `mark` puts a 2 dB drop and the OTDR's end marker, with no loss, at 15 km. */
function shot(mark: boolean): Uint8Array {
  let s = 9;
  const r = () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const g = () => Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r());
  const y = Array.from({ length: 14000 }, (_, i) => {
    const x = i * 2.5, port = -4 - 0.1 * Math.max(0, x - 100), fiber = x < 25000 ? -20 - 0.0002 * x - (mark && x >= 15000 ? 2 : 0) : -14 - 0.3 * (x - 25000);
    return 5 * Math.log10(10 ** (Math.max(port, fiber) / 5) + 10 ** (-34 / 5) * Math.abs(g()) + 1e-12);
  });
  return writeSor({ wavelengthNm: 1550, pulseNs: 1000, groupIndex: 1.4682, backscatterCoefDb: -81.9, spacingM: 2.5, averagingTimeS: 30, samplesDb: y,
    events: mark ? [{ distanceM: 15000, spliceLossDb: null, reflectanceDb: null, slopeDbPerKm: 0.2, isEnd: true, kind: 'nonreflective' }] : [] });
}

describe('a loss nobody read is no "no clear fault"', () => {
  let app: Awaited<ReturnType<typeof buildApp>>, marked = '', clean = '';
  const ask = async (id: string) => {
    const r = await app.inject({ method: 'POST', url: '/v1/ask', headers: auth, payload: { trace_id: id, expected_length_m: 25000, deterministic_only: true } });
    assert.equal(r.statusCode, 200, r.body);
    return r;
  };
  const tool = async (id: string) => {
    const r = await app.inject({ method: 'POST', url: '/mcp', headers: { ...auth, accept: 'application/json, text/event-stream' }, payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'find_fault', arguments: { trace_id: id, expected_length_m: 25000 } } } });
    assert.equal(r.statusCode, 200, r.body);
    assert.doesNotMatch(r.body, /"isError":true/, r.body.slice(0, 400));
    return r.body;
  };
  before(async () => {
    app = await buildApp({ config, deps: defaultDeps(config), logger: false, auditStream: { write: () => undefined } });
    const up = async (b: Uint8Array) => {
      const r = await app.inject({ method: 'POST', url: '/v1/traces', headers: { ...auth, 'content-type': 'application/octet-stream' }, payload: Buffer.from(b) });
      assert.equal(r.statusCode, 201, r.body);
      return r.json().id as string;
    };
    clean = await up(shot(false));
    marked = await up(shot(true));
  });
  after(() => app.close());

  it('/v1/ask names the place and the next step; the outcome stays', async () => {
    const a = await ask(marked), j = a.json();
    assert.match(j.warnings.join(' '), SAYS);
    assert.match(j.nextSteps[0], STEP);
    assert.doesNotMatch(a.body, CLEAR);
    assert.equal(j.outcome ?? j.fault.outcome, 'reaches_expected');
  });
  it('MCP find_fault says the same', async () => {
    const b = await tool(marked);
    assert.match(b, SAYS);
    assert.match(b, STEP);
    assert.doesNotMatch(b, CLEAR);
  });
  it('the healthy fiber still reads "no clear fault"', async () => {
    const a = await ask(clean);
    assert.match(a.json().warnings.join(' '), /no event reaches 0\.15 dB: no clear fault on this trace\./);
    assert.match(a.json().nextSteps[0], /^No break found\. If service is still down/);
    assert.match(await tool(clean), CLEAR);
  });
  it('the page is not calm about it: a caution, with the step', async () => {
    assert.equal((await app.inject({ method: 'DELETE', url: `/v1/traces/${clean}`, headers: auth })).statusCode, 204); // (the page opens the one trace left)
    const page = loadPage(app, KEY);
    await page.settle();
    const find = page.byId('res-find');
    if (!find.hidden) { find.click(); await page.settle(); }
    const card = ['result-h', 'res-warn', 'res-step', 'ai-out'].map((x) => page.byId(x).textContent).join(' ');
    assert.match(card, SAYS);
    assert.match(page.byId('res-step').textContent, STEP);
    assert.equal(page.byId('res-next-h').textContent, 'Next step');
    assert.doesNotMatch(card, CLEAR);
  });
});

describe('the general rule, over what the grade can say', () => {
  const found = async (more: object, wavelength = 1550) => {
    const ctx = testCtx({}, defaultDeps(testConfig({})));
    const st = (await analyzeBytes(ctx, simShot({ elements: [{ t: 'fiber', len: 5000 }, { t: 'end', refl: -45 }] }, { lambda: wavelength, pulseNs: 100, seed: 4 }).bytes, 'r.sor')).stored;
    const extra = typeof more === 'function' ? more(st.trace) : more;
    return findFault(ctx, { traceId: st.id, expectedLengthM: 5000, stored: { ...st, trace: { ...st.trace, ...extra } } });
  };
  const said = (f: Awaited<ReturnType<typeof found>>) => [...f.warnings, ...f.nextSteps, f.fault.why].join(' ');
  it('a loss or a reflection in no list: named, with the outcome and the confidence of the fiber without it', async () => {
    const plain = await found({});
    assert.match(plain.warnings.join(' '), CLEAR);
    for (const [more, what, step] of [
      [{ unlistedLoss: { xM: 3000, lossDb: 2, seDb: 0.05 } }, /but a loss of about 2\.0 dB at 3,000(\.0)? m is not in the event list, so this trace cannot say there is no fault\./, /Look at the trace there and add the event by hand\./],
      [{ unlistedReflection: { xM: 3000, reflDb: -25 } }, /but a reflection of about -25\.0 dB at 3,000(\.0)? m is not in the event list, so this trace cannot say there is no fault\./, /Inspect and clean the connector there, or add the event by hand\./],
    ] as const) {
      const f = await found(more);
      assert.match(f.warnings.join(' '), what);
      assert.match(f.nextSteps[0], step);
      assert.doesNotMatch(said(f), CLEAR);
      assert.deepEqual([f.outcome, f.confidence, f.concern, f.continuity], [plain.outcome, plain.confidence, plain.concern, plain.continuity]);
    }
  });
  it('a FAIL: its first reason and place, never "no event reaches 0.15 dB"', async () => {
    // (a -20 dB connector with no loss read: over the reflectance limit, and no loss to rank)
    const f = await found((t: any) => ({ events: [...t.events, { ...t.events[t.events.length - 1], id: 'sor-9', source: 'sor', xM: 3000, type: 'reflective', lossDb: null, lossSeDb: undefined, reflDb: -20, saturated: false, flags: [] }].sort((a: any, b: any) => a.xM - b.xM) }));
    assert.equal(f.grade?.pass, false);
    assert.equal(f.outcome, 'reaches_expected');
    assert.match(f.warnings.join(' '), /^The fiber reaches the far end\. The grade of this trace is FAIL: sor-9 at 3,000(\.0)? m: reflectance -20\.0 dB is above the -35\.0 dB UPC connector limit\./);
    assert.match(f.nextSteps[0], /^No break found, but the grade is FAIL: sor-9 at 3,000(\.0)? m: .* limit\. A dirty, scratched or unmated end face/);
    assert.doesNotMatch(said(f), /no clear fault|0\.15 dB|If service is still down/i);
  });
  it('no limits for the wavelength: said as that, without alarm, and the usual next step stays', async () => {
    const f = await found({}, 1650);
    assert.equal(f.grade, null);
    assert.match(f.warnings.join(' '), /There are no attenuation limits for 1650 nm, so nothing was graded\./);
    assert.match(f.nextSteps[0], /^No break found\. There are no attenuation limits for 1650 nm, so nothing was graded\. If service is still down, check/);
    assert.doesNotMatch(said(f), /no clear fault|, but /i);
  });
  it('the words of every other reason, and none for a PASS', () => {
    const g = (summary: string, reason: string, more: object = {}) => gradeSays({ pass: false, notGraded: true, summary, reasons: [reason], notes: [], ...more } as any);
    assert.equal(gradeSays({ pass: true, summary: 'PASS', reasons: ['x'], notes: ['The loss at the OTDR\'s end marker, 1 m (a)'] } as any), null);
    assert.deepEqual(g('NOT GRADED: the loss of the connector at 542.4 m (eng-2) could not be measured.', 'The loss of the connector at 542.4 m (eng-2) could not be measured: the trace beside it is too short. The fiber is not graded. Shoot again with a shorter pulse or from the far end.'), {
      says: 'The fiber is not graded: the loss of the connector at 542.4 m (eng-2) could not be measured.',
      step: 'No break found, but the fiber is not graded: the loss of the connector at 542.4 m (eng-2) could not be measured. Shoot again with a shorter pulse or from the far end.' });
    assert.equal(g('NOT GRADED (P): 1 loss reading over the limit, but too noisy.', 'eng-2 at 506.4 m: connector loss 3.54 dB would be over the 0.75 dB limit. The trace past it can be the instrument recovering. Shoot again with a longer range.')!.says,
      'The fiber is not graded: eng-2 at 506.4 m: connector loss 3.54 dB would be over the 0.75 dB limit.');
    assert.equal(g('FAIL: 1 of 2', 'Span loss 1.28 dB (level method, without a (b) c) is over the 0.38 dB budget (0.957 km x 0.40 dB/km + 0 connector(s)): find the events first.', { notGraded: undefined })!.step,
      'No break found, but the grade is FAIL: Span loss 1.28 dB (level method, without a (b) c) is over the 0.38 dB budget. Find the events first.');
  });
});
