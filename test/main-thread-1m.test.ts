/**
 * The main thread at the full file size the criteria name (ISC-47, ISC-67): 1,048,576 samples, the parser's MAX_SAMPLES.
 *
 *   ISC-47  one POST /v1/ask with deterministic_only on such a file with 400 gain events, and every other caller of
 *           findFault on it (GET plot.png, the report.pdf export, MCP find_fault), each hold the event loop under 250 ms;
 *   ISC-67  a hand-added event (POST /v1/traces/:id/events) and the AI second opinion's own measurements (POST
 *           /v1/traces/:id/review against the scripted Anthropic reviewer) each hold it under 250 ms on such a file.
 *
 * The 400-gain file is the performance reviewer's probe (2026-11-28 13:46 UTC; the gainer readings then held the main
 * thread 137 to 141 s): 6.6 mm spacing, a 1 ns pulse, a 5 dB/km fall, 400 key events of -0.2 dB that the analysis reads
 * as gains, a 2 dB step past them and the end. On that fall every 5-point reading spends its whole splice budget, so the
 * gainers job (a measure worker) reads what fits under its ceiling and the answer says how many it read. The ISC-67 file
 * is the same fall with no events between the front and the end, so all eight of the reviewer's spots are 5-point
 * readings, each spending its whole budget, as is the hand-added event.
 *
 * Wall-clock checks: this file is in the TIMING list of scripts/test-split.sh (one process at a time). Each check says
 * its measured delay in a diagnostic line. On a loaded machine rerun it alone before chasing a failure.
 */
import { after, before, describe, it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import type { SorWriteInput } from '../src/contract.js';
import { startAnthropicMockServer } from '../src/agent/anthropicMockServer.js';
import type { MockServer } from '../src/agent/mockServer.js';
import { loadConfig } from '../src/config.js';
import { buildApp } from '../src/http/app.js';
import { checkPng } from '../src/report/png.js';
import { MAX_KEY_EVENTS, MAX_SAMPLES, parseSor } from '../src/sor/parse.js';
import { writeSor } from '../src/sor/write.js';
import { defaultDeps } from '../src/tools/deps.js';
import { analyzeBytes } from '../src/tools/service.js';
import { gradeStored } from '../src/tools/workbench.js';
import { analyzeTrace, pickFaultEvent } from '../src/trace/analyze.js';
import { withUnits } from '../src/units.js';
import { testCtx } from './service-doubles.js';

const BAR_MS = 250;
const N = 1 << 20;
const DX = 0.0066;
const ATT = 5;
const END_M = 0.9 * N * DX;
const GAINS = 400;

function rng(seed: number) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) | 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const gauss = (r: () => number) => Math.sqrt(-2 * Math.log(Math.max(1e-12, r()))) * Math.cos(2 * Math.PI * r());

/** A 1,048,576-sample shot on the steep fall: `gains` key events of -0.2 dB (in the table only, as the reviewer's probe) and a 2 dB step past them, or none. */
function shot1m(gains: number): { bytes: Uint8Array; stepAtM: number | null } {
  const r = rng(7), y = new Float32Array(N);
  const stepAtM = gains ? 0.93 * END_M : null;
  for (let i = 0; i < N; i++) {
    const x = i * DX;
    y[i] = x <= END_M ? -5 - (ATT * x) / 1000 - (stepAtM !== null && x > stepAtM ? 2 : 0) + 0.001 * gauss(r) : -45 + gauss(r);
  }
  for (let i = 0; i < 5; i++) y[i] = 0;
  const events: SorWriteInput['events'] = [
    { distanceM: 0, spliceLossDb: 0, reflectanceDb: -40, slopeDbPerKm: 0, isEnd: false, kind: 'reflective' },
    ...Array.from({ length: gains }, (_, i) => ({ distanceM: (0.05 + (0.85 * i) / gains) * END_M, spliceLossDb: -0.2, reflectanceDb: null, slopeDbPerKm: ATT, isEnd: false, kind: 'nonreflective' as const })),
    ...(stepAtM !== null ? [{ distanceM: stepAtM, spliceLossDb: 2, reflectanceDb: null, slopeDbPerKm: ATT, isEnd: false, kind: 'nonreflective' as const }] : []),
    { distanceM: END_M, spliceLossDb: 0, reflectanceDb: -30, slopeDbPerKm: ATT, isEnd: true, kind: 'reflective' },
  ];
  const bytes = writeSor({
    wavelengthNm: 1550, pulseNs: 1, groupIndex: 1.4682, backscatterCoefDb: -81.9, spacingM: DX, samplesDb: y, events,
    general: { cableId: 'C', fiberId: '1', comment: 'main thread' }, averagingTimeS: 30, timestamp: 1700000000,
    eventSummary: { totalLossDb: 0, fiberStartM: 0, fiberLengthM: END_M },
  });
  return { bytes, stepAtM };
}

const KEY = 'main-thread-key-0123456789abcdef';
const ANTHROPIC_KEY = 'sk-ant-mock-main-thread-0123456789';
const auth = { authorization: `Bearer ${KEY}` };
const mcpHeaders = { ...auth, 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
type Reply = { statusCode: number; body: string; headers: Record<string, unknown>; rawPayload: Buffer; json: () => any };

let mock: MockServer;
let app: Awaited<ReturnType<typeof buildApp>>;
let deps: ReturnType<typeof defaultDeps>;
before(async () => {
  mock = await startAnthropicMockServer({ apiKey: ANTHROPIC_KEY });
  // review-flood: 20 observations at 10 spots, merged and capped to the first 8 (src/agent/review.ts checkObservations)
  const config = loadConfig({
    AUTH_MODE: 'apikey', API_KEYS: KEY, LOG_LEVEL: 'silent', RATE_LIMIT_BURST: '1000', RATE_LIMIT_PER_MIN: '10000',
    AI_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: ANTHROPIC_KEY, ANTHROPIC_BASE_URL: mock.url, AGENT_ALLOW_NON_AWS: 'true', AGENT_RETRIES: '1',
    REVIEW_ENABLED: 'true', ANTHROPIC_REVIEW_MODEL: 'review-flood',
  });
  deps = defaultDeps(config);
  app = await buildApp({ config, deps, logger: false });
});
after(async () => {
  await app?.close();
  await deps?.close?.();
  await mock?.close();
});

/**
 * Run one request with the event-loop delay monitored around it, and assert the bar. The monitor samples on a timer: a
 * block is recorded when the loop runs that timer again, so it stays on 50 ms past the answer (a request that held the
 * loop to its end would otherwise go unseen).
 */
async function held(t: TestContext, what: string, run: () => Promise<Reply>): Promise<Reply> {
  const delay = monitorEventLoopDelay({ resolution: 10 });
  delay.enable();
  await new Promise((res) => setTimeout(res, 50));
  const t0 = Date.now();
  const r = await run();
  const ms = Date.now() - t0;
  await new Promise((res) => setTimeout(res, 50));
  delay.disable();
  const maxMs = Math.round(delay.max / 1e6);
  t.diagnostic(`${what}: event loop held at most ${maxMs} ms (p99 ${Math.round(delay.percentile(99) / 1e6)} ms) during a ${ms} ms request, status ${r.statusCode}`);
  assert.ok(r.statusCode < 500, `${what}: ${r.statusCode} ${r.body.slice(0, 300)}`);
  assert.ok(maxMs < BAR_MS, `${what}: the event loop was held ${maxMs} ms (p99 ${Math.round(delay.percentile(99) / 1e6)} ms) during a ${ms} ms request`);
  return r;
}

async function upload(bytes: Uint8Array): Promise<{ id: string; events: Array<{ id: string; type: string; xM: number }> }> {
  const up = await app.inject({ method: 'POST', url: '/v1/traces?name=main-thread.sor', headers: { ...auth, 'content-type': 'application/octet-stream' }, payload: Buffer.from(bytes) });
  assert.equal(up.statusCode, 201, up.body.slice(0, 300));
  const j = up.json();
  return { id: j.id, events: j.trace.events };
}

function mcpAnswer(r: Reply): { warnings: string[]; confidence: string } {
  const line = r.body.split('\n').find((l) => l.startsWith('data: ')) ?? r.body;
  const msg = JSON.parse(line.startsWith('data: ') ? line.slice(6) : line) as { result: { isError?: boolean; structuredContent?: unknown; content: Array<{ text: string }> } };
  assert.ok(!msg.result.isError, msg.result.content[0]?.text.slice(0, 300));
  return (msg.result.structuredContent ?? JSON.parse(msg.result.content[0].text)) as { warnings: string[]; confidence: string };
}

const READ_SOME = new RegExp(`^The possible-gainer check read \\d+ of the ${GAINS} events that read as a gain`);

describe('ISC-47: every caller of findFault on a 1,048,576-sample file with 400 gain events', () => {
  let id = '';
  const L = Math.round(END_M);
  before(async () => {
    const { bytes } = shot1m(GAINS);
    const up = await upload(bytes);
    id = up.id;
    assert.equal(up.events.filter((e) => e.type === 'gain').length, GAINS, 'the analysis reads every key event as a gain');
  });

  it('POST /v1/ask with deterministic_only', async (t) => {
    assert.equal(MAX_SAMPLES, N, 'the file is the largest the parser takes');
    const r = await held(t, 'POST /v1/ask', () => app.inject({ method: 'POST', url: '/v1/ask', headers: auth, payload: { trace_id: id, deterministic_only: true, expected_length_m: L } }));
    assert.equal(r.statusCode, 200, r.body.slice(0, 300));
    const j = r.json();
    // every reading spends its whole budget on this fall: the job reads what fits and the answer says the rest was not read
    assert.ok(j.warnings.some((w: string) => READ_SOME.test(w)), j.warnings.join(' | '));
    assert.equal(j.finding.confidence, 'low');
  });

  it('MCP find_fault', async (t) => {
    const r = await held(t, 'MCP find_fault', () => app.inject({ method: 'POST', url: '/mcp', headers: mcpHeaders, payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'find_fault', arguments: { trace_id: id, expected_length_m: L } } } }));
    const a = mcpAnswer(r);
    assert.ok(a.warnings.some((w) => READ_SOME.test(w)), a.warnings.join(' | '));
    assert.equal(a.confidence, 'low');
  });

  it('GET /v1/traces/:id/plot.png (overview and ends)', async (t) => {
    for (const view of ['overview', 'ends']) {
      const r = await held(t, `GET plot.png?view=${view}`, () => app.inject({ method: 'GET', url: `/v1/traces/${id}/plot.png?view=${view}&expected_length_m=${L}`, headers: auth }));
      assert.equal(r.statusCode, 200, r.body.slice(0, 300));
      assert.ok(checkPng(new Uint8Array(r.rawPayload)).ok, `${view}: a valid PNG`);
    }
  });

  it('GET /v1/traces/:id/report.pdf with the expected length', async (t) => {
    const r = await held(t, 'GET report.pdf', () => app.inject({ method: 'GET', url: `/v1/traces/${id}/report.pdf?expected_length_m=${L}`, headers: auth }));
    assert.equal(r.statusCode, 200, r.body.slice(0, 300));
    assert.equal(r.rawPayload.subarray(0, 5).toString('latin1'), '%PDF-');
  });
});

describe('the grade every findFault runs on the main thread, at the parser\'s most key events (1,000)', () => {
  it('costs a few milliseconds per call (src/units.ts: one formatter per number of decimals)', async (t) => {
    // The grade writes several thousand distances on such a trace. When each one built a new Intl.NumberFormat
    // (toLocaleString with options), one grade took 134 to 177 ms here, the largest part of every find_fault's main-thread
    // time on a many-event file (and of the report export, which grades twice); with the formatters kept, 12 to 53 ms
    // (the first call compiles). The bar is the median of five calls after one warm-up.
    const real = { parseSor, analyzeTrace, pickFaultEvent };
    const ctx = testCtx({}, real);
    const { bytes } = shot1m(MAX_KEY_EVENTS - 3);
    const { stored } = await analyzeBytes(ctx, bytes, 'events.sor');
    assert.equal(stored.trace.events.length, MAX_KEY_EVENTS, 'front, 997 gains, the step and the end');
    const once = async () => {
      const t0 = performance.now();
      const g = await withUnits('ft', () => gradeStored(stored, { expected_length_m: Math.round(END_M) }));
      return { ms: performance.now() - t0, g };
    };
    await once();
    const runs = [await once(), await once(), await once(), await once(), await once()];
    const ms = runs.map((r) => Math.round(r.ms)).sort((a, b) => a - b);
    t.diagnostic(`grade of a ${MAX_KEY_EVENTS}-event trace: ${ms.join(', ')} ms`);
    assert.ok(ms[2] < 50, `median ${ms[2]} ms (${ms.join(', ')})`);
    assert.ok(runs[0].g.grade.events.length >= MAX_KEY_EVENTS - 2, `every event but the front and the end is graded: ${runs[0].g.grade.events.length}`);
  });
});

describe('ISC-67: a hand-added event and the second opinion\'s own measurements on a 1,048,576-sample file', () => {
  let id = '';
  before(async () => {
    const { bytes } = shot1m(0);
    id = (await upload(bytes)).id;
  });

  it('POST /v1/traces/:id/review: eight 5-point readings, each spending its whole budget, in a measure worker', async (t) => {
    const r = await held(t, 'POST review', () => app.inject({ method: 'POST', url: `/v1/traces/${id}/review`, headers: auth, payload: {} }));
    assert.equal(r.statusCode, 200, r.body.slice(0, 300));
    const j = r.json() as { status: string; observations: Array<{ near_event_id: string | null; measured?: { method: string } }>; warnings?: string[] };
    assert.equal(j.status, 'ok');
    assert.equal(j.observations.length, 8, 'the cap');
    assert.ok(j.observations.every((o) => o.near_event_id === null), 'no spot is at an event: every one is a 5-point reading');
    // each reading runs in a worker; one that waited past the review's short wait is left unmeasured and said so
    const measured = j.observations.filter((o) => o.measured?.method === '5-point LSA').length;
    t.diagnostic(`review: ${measured} of 8 spots measured${j.warnings?.length ? `; warnings: ${j.warnings.join(' | ')}` : ''}`);
    assert.ok(measured >= 1, `at least one spot was measured: ${JSON.stringify(j).slice(0, 400)}`);
  });

  it('POST /v1/traces/:id/events, three times', async (t) => {
    for (const [i, x] of [END_M * 0.2, END_M * 0.4, END_M * 0.6].entries()) {
      const r = await held(t, `POST events #${i + 1}`, () => app.inject({ method: 'POST', url: `/v1/traces/${id}/events`, headers: auth, payload: { x_m: x } }));
      assert.equal(r.statusCode, 201, r.body.slice(0, 300));
      assert.equal(r.json().event.id, `man-${i + 1}`);
    }
  });
});
