/**
 * Where reaching the expected length rests only on what looks like the last light, no surface says it flatly: the page's headline,
 * its Length line and its warnings, /v1/ask, and the PDF's note say "seems to" and "confirm it from the far end". Chosen by what the
 * reaching rests on, never by the confidence: every other answer keeps its words. The real page against the real server.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { inflateSync } from 'node:zlib';
import { buildApp } from '../src/http/app.js';
import { simShot } from '../src/multi/sim.js';
import { defaultDeps } from '../src/tools/deps.js';
import { CONNECTOR, L, shot } from './last-light-shot.js';
import { loadPage } from './page-dom.js';
import { KEY, testConfig } from './service-doubles.js';

const auth = { authorization: `Bearer ${KEY}` };
const config = testConfig({ RATE_LIMIT_BURST: '1000', RATE_LIMIT_PER_MIN: '10000', DEFAULT_UNITS: 'm' });
const last = (seed: number) => shot({ nm: 850, pulseNs: 100, refl: -50, tailDbKm: 5, tailM: 400, connector: -30, seed }, L);
const whole = () => simShot({ elements: [{ t: 'fiber', len: 1000 }, { t: 'connector', loss: 0.2, refl: -55 }, { t: 'fiber', len: 3000 }, { t: 'splice', loss: 0.05 }, { t: 'fiber', len: 2000 }, { t: 'end', refl: -30 }] } as never, { lambda: 1550, seed: 3 }).bytes;
const FLAT = /(?<!no event in )the fiber reaches|the light reaches|^reaches the expected|clean end|The light ends at|is not where the light ends/im;
const SEEMS = 'The fiber seems to reach its expected length: confirm it from the far end';

/** The text of a PDF, its spaces taken out: a wrapped line reads like one that is not. */
function pdfText(b: Buffer): string {
  const s = b.toString('latin1');
  let out = '';
  for (const m of s.matchAll(/stream\r?\n/g)) {
    const from = m.index + m[0].length;
    let body = '';
    try { body = inflateSync(b.subarray(from, s.indexOf('endstream', from))).toString('latin1'); } catch { continue; }
    for (const tj of body.matchAll(/\[([^\]]*)\]\s*TJ/g)) for (const h of tj[1].matchAll(/<([0-9a-f]*)>/g)) out += Buffer.from(h[1], 'hex').toString('latin1');
  }
  return out.replace(/\s+/g, '');
}

describe('reaching by the last light only', () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  before(async () => { app = await buildApp({ config, deps: defaultDeps(config), logger: false, auditStream: { write: () => undefined } }); });
  after(() => app.close());
  const answer = async (bytes: Uint8Array, len: number) => {
    const up = await app.inject({ method: 'POST', url: '/v1/traces', headers: { ...auth, 'content-type': 'application/octet-stream' }, payload: Buffer.from(bytes) });
    assert.equal(up.statusCode, 201, up.body);
    const id = up.json().id as string, r = await app.inject({ method: 'POST', url: '/v1/ask', headers: auth, payload: { trace_id: id, expected_length_m: len, deterministic_only: true } });
    assert.equal(r.statusCode, 200, r.body);
    return { id, a: r.json() };
  };
  /** The page: it opens the newest trace, with the length kept on the server. */
  const card = async () => {
    const page = loadPage(app, KEY), text = (x: string) => page.byId(x).textContent;
    await page.settle();
    if (!page.byId('res-find').hidden) { page.byId('res-find').click(); await page.settle(); }
    return { panel: text('ai-out'), head: text('result-h'), facts: text('res-facts'), all: ['result-h', 'res-sub', 'res-facts', 'res-warn', 'res-step', 'ai-out'].map(text).join('\n') };
  };

  it('/v1/ask says so in the headline and in every warning, in both units; the values stay', async () => {
    const { id, a } = await answer(last(1), L - CONNECTOR);
    assert.equal(a.outcome, 'reaches_expected');
    assert.equal(a.finding.reaches_expected, true);
    assert.equal(a.finding.continuity, 'reaches');
    assert.equal(a.finding.confidence, 'low');
    assert.ok(Math.abs(a.finding.light_shown_to_past_launch_m - 978) < 25, String(a.finding.light_shown_to_past_launch_m));
    assert.match(a.headline, /^No break found: the fiber seems to reach its expected length \(1,005\.0 m\)\./);
    const ft = (await app.inject({ method: 'POST', url: '/v1/ask?units=ft', headers: auth, payload: { trace_id: id, expected_length_m: L - CONNECTOR, deterministic_only: true } })).json();
    for (const [j, u] of [[a, 'm'], [ft, 'ft']] as const) {
      for (const t of [j.headline, j.answer, ...j.warnings]) assert.doesNotMatch(t, FLAT);
      assert.match(j.warnings.join('\n'), new RegExp(`The trace goes on past the OTDR's end-of-fiber marker at [\\d,.]+ ${u}, [\\d,.]+ ${u} further, to [\\d,.]+ ${u}\\. That can be fiber, or the instrument recovering`));
      assert.match(j.warnings.join('\n'), /The fiber seems to reach the far end \(confirm it from there\) and no event/);
    }
  });
  it('MCP: outcome_means says so too, and only there', async () => {
    const means = async (id: string, len: number) => {
      const r = await app.inject({ method: 'POST', url: '/mcp', headers: { ...auth, accept: 'application/json, text/event-stream' }, payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'find_fault', arguments: { trace_id: id, expected_length_m: len } } } });
      assert.equal(r.statusCode, 200, r.body);
      const d = r.json().result.structuredContent;
      assert.equal(d.outcome, 'reaches_expected');
      return { rests: 'light_shown_to_past_launch_m' in d, says: d.outcome_means };
    };
    assert.deepEqual(await means((await answer(last(1), L - CONNECTOR)).id, L - CONNECTOR), { rests: true, says: 'The fiber seems to reach its expected length: confirm it from the far end. No break found.' });
    assert.deepEqual(await means((await answer(whole(), 5000)).id, 5000), { rests: false, says: 'The fiber reaches its expected length. No break found; the event is under its limits.' });
  });
  it('MCP: the reason for a real loss does not say flatly that the fiber reaches its end', async () => {
    const { id } = await answer(shot({ nm: 1300, pulseNs: 100, refl: -50, tailDbKm: 3, tailM: 400, connector: -30, seed: 2, step: 1.2 }, L), L - CONNECTOR);
    const r = await app.inject({ method: 'POST', url: '/mcp', headers: { ...auth, accept: 'application/json, text/event-stream' }, payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'find_fault', arguments: { trace_id: id, expected_length_m: L - CONNECTOR } } } });
    const d = r.json().result.structuredContent;
    assert.equal(d.outcome, 'event_of_concern');
    assert.ok('light_shown_to_past_launch_m' in d);
    assert.match(d.why_this_event, /^The fiber seems to reach its expected end \([^)]*\): confirm it from the far end\. Largest loss: 1\.20 dB/);
    assert.doesNotMatch(JSON.stringify(d), /[Tt]he fiber reaches its expected/);
  });
  it('the PDF note says it whole, in feet too', async () => {
    const { id } = await answer(last(1), L - CONNECTOR);
    for (const u of ['m', 'ft']) {
      const pdf = pdfText((await app.inject({ method: 'GET', url: `/v1/traces/${id}/report.pdf?units=${u}`, headers: auth })).rawPayload);
      assert.match(pdf, /Whatlookslikethelastlightisat[\d,.]+(m|ft)pasttheendofthelaunchcable,butitcanalsobetheinstrumentrecoveringfromareflection:confirmitfromthefarendbeforeyourelyonit\.Thatis.*allowedforrecordsthatarealittleoff\./);
      assert.doesNotMatch(pdf, /Thelightendsat|cleanend/);
    }
  });
  it('the page: headline, Length line and warnings', async () => {
    await answer(last(1), L - CONNECTOR);
    const c = await card();
    assert.notEqual(c.facts, '', 'the answer is on the page');
    assert.equal(c.head, `${SEEMS}. This is its largest event`);
    assert.match(c.facts, /seems to reach the expected length, to be confirmed from the far end/);
    assert.doesNotMatch(c.all, FLAT);
    assert.match(c.panel, /^Seems to reach the expected length, largest event: 0\.0 m past the launch cable/);
  });
  it('a fiber shown reaching keeps its words everywhere', async () => {
    const { a } = await answer(whole(), 5000), c = await card();
    assert.equal('light_shown_to_past_launch_m' in a.finding, false);
    assert.match(a.headline, /^No break found: the fiber reaches its expected length/);
    assert.match(a.warnings.join(' '), /^The fiber reaches the far end and no event reaches 0\.15 dB: no clear fault/);
    assert.equal(c.head, 'No fault found on this trace');
    assert.match(c.facts, /reaches the expected length/);
    assert.doesNotMatch(c.all, /seems to/i);
    assert.match(c.panel, /^No break found: 5,000\.0 m past the launch cable/);
  });
});
