/**
 * Work limits for the two paths that used to cost more than linear in the number of
 * samples per pulse width (security sweep 2, findings 2 and 3):
 *  - the cursor tools (src/measure/measure.ts, MEASURE_LIMITS, the meter in src/measure/lsa.ts): a
 *    1 M-sample file at 0.05 mm spacing and a 1 ns pulse took about 38 s per cursor on the main thread,
 *    and a steep straight fall (5 dB/km) at 6.6 mm took 49 s per cursor and 389 s for one 8-measurement request;
 *  - the baseline comparison (src/multi/measure.ts, DIFFERENCE_LIMITS): two 262,144-sample files with a
 *    65,535 ns pulse at 0.67 m spacing took about 43 s.
 * The bounds are asserted directly (window size, counted walk work, block size); the clock checks are
 * generous (5 s: they only tell a bounded run from the 40 s one) because a loaded machine is slow. The HTTP measure
 * route runs in a measure worker (src/tools/measure-pool.ts): its event-loop delay is checked here too.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import type { SorFile, SorWriteInput } from '../src/contract.js';
import { loadConfig } from '../src/config.js';
import { buildApp } from '../src/http/app.js';
import { principalFor } from '../src/principal.js';
import { TraceStore } from '../src/store.js';
import { MemoryTraceRepo } from '../src/trace-repo.js';
import { defaultDeps } from '../src/tools/deps.js';
import { MeasurePool } from '../src/tools/measure-pool.js';
import { analyzeBytes, makeAnalyzer } from '../src/tools/service.js';
import type { ServiceCtx } from '../src/tools/types.js';
import { measure } from '../src/tools/workbench.js';
import { MAX_SAMPLES, parseSor } from '../src/sor/parse.js';
import { writeSor } from '../src/sor/write.js';
import { analyzeTrace, pickFaultEvent } from '../src/trace/analyze.js';
import { MEASURE_LIMITS, levelAt, measureEventAt, measureWork, orl, reflectance, sectionAttenuation, spliceLoss, twoPointLoss, type MeasureToolName } from '../src/measure/measure.js';
import { compareBaseline } from '../src/multi/baseline.js';
import { DIFFERENCE_LIMITS, medianOf, selectK, traceDifference } from '../src/multi/measure.js';

const CLOCK_MS = 5000;

function rng(seed: number) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) | 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const gauss = (r: () => number) => Math.sqrt(-2 * Math.log(Math.max(1e-12, r()))) * Math.cos(2 * Math.PI * r());

interface Shot { n: number; dxM: number; pulseNs: number; endM: number; attDbKm?: number; curve?: number; noiseDb?: number; stepAtM?: number; stepDb?: number; seed?: number }
/** A simulated single-span shot: a falling line (0.2 dB/km), an optional curve and one optional step, then the noise floor after the end. */
function shot(o: Shot): Uint8Array {
  const r = rng(o.seed ?? 7), y = new Float32Array(o.n);
  const nz = o.noiseDb ?? 0.001;
  for (let i = 0; i < o.n; i++) {
    const x = i * o.dxM;
    if (x <= o.endM) {
      let v = -5 - ((o.attDbKm ?? 0.2) * x) / 1000 + nz * gauss(r);
      if (o.curve) v += o.curve * Math.sin((Math.PI * x) / o.endM);
      if (o.stepAtM !== undefined && x > o.stepAtM) v -= o.stepDb ?? 1;
      y[i] = v;
    } else y[i] = -45 + gauss(r);
  }
  for (let i = 0; i < Math.min(o.n, 5); i++) y[i] = 0;
  const events: SorWriteInput['events'] = [
    { distanceM: 0, spliceLossDb: 0, reflectanceDb: -40, slopeDbPerKm: 0, isEnd: false, kind: 'reflective' },
    { distanceM: o.endM, spliceLossDb: 0, reflectanceDb: -30, slopeDbPerKm: 0.2, isEnd: true, kind: 'reflective' },
  ];
  return writeSor({
    wavelengthNm: 1550, pulseNs: o.pulseNs, groupIndex: 1.4682, backscatterCoefDb: -81.9, spacingM: o.dxM, samplesDb: y, events,
    general: { cableId: 'C', fiberId: '1', comment: 'limits' }, averagingTimeS: 30, timestamp: 1700000000,
    eventSummary: { totalLossDb: 0, fiberStartM: 0, fiberLengthM: o.endM },
  });
}
const W_OF = (pulseNs: number) => (299.792458 * 1e-3 * pulseNs) / (2 * 1.4682);

// ───────────────────────────── cursor tools

/** The most one measurement of a tool may count: its budget (a walk checks the cost of a position before it starts one; 1.15 covers the estimate being a little low). */
const maxUnits = (tool: string): number => MEASURE_LIMITS.toolBudget[(tool === 'reflectance' || tool === 'event' || tool === 'splice' || tool === 'orl' || tool === 'section' || tool === 'two_point' ? tool : 'level') as MeasureToolName] * 1.15;
const CURSORS = {
  level: (s: SorFile, endM: number) => levelAt(s, endM * 0.2),
  two_point: (s: SorFile, endM: number) => twoPointLoss(s, endM * 0.2, endM * 0.4),
  section: (s: SorFile, endM: number) => sectionAttenuation(s, 0.05 * endM, 0.85 * endM),
  splice: (s: SorFile, endM: number) => spliceLoss(s, endM * 0.2, { neighbors: [] }),
  reflectance: (s: SorFile, endM: number) => reflectance(s, endM * 0.2, { neighbors: [] }),
  event: (s: SorFile, endM: number) => measureEventAt(s, endM * 0.2, { neighbors: [] }),
  orl: (s: SorFile, endM: number) => orl(s, 0.05 * endM, 0.85 * endM),
} as const;
type Counted = { warnings: string[]; flags?: string[] };

// the reviewer's inputs and a few of ours: each must stay inside the request budget on every tool
const HARD: Array<[string, Shot]> = [
  ['0.05 mm, 1 ns, curved (38 s before)', { n: MAX_SAMPLES, dxM: 5e-5, pulseNs: 1, curve: 0.05, endM: 0.9 * MAX_SAMPLES * 5e-5 }],
  ['6.6 mm, 1 ns, 5 dB/km straight fall (49 s before)', { n: MAX_SAMPLES, dxM: 0.0066, pulseNs: 1, attDbKm: 5, endM: 0.9 * MAX_SAMPLES * 0.0066 }],
  ['1.5 mm, 1 ns, 5 dB/km straight fall (52 s before)', { n: MAX_SAMPLES, dxM: 0.0015, pulseNs: 1, attDbKm: 5, endM: 0.9 * MAX_SAMPLES * 0.0015 }],
  ['4 cm, 3 ns, 3 dB/km (2.8 s before)', { n: 200000, dxM: 0.04, pulseNs: 3, attDbKm: 3, endM: 0.9 * 200000 * 0.04 }],
  ['2 cm, 3 ns, 3 dB/km (6 s before)', { n: 200000, dxM: 0.02, pulseNs: 3, attDbKm: 3, endM: 0.9 * 200000 * 0.02 }],
  // ours: a pulse 400,000 samples wide on a steep fall, and a slow fall that never settles on a coarse trace
  ['5 cm, 20 us, 5 dB/km (a pulse 40,000 samples wide)', { n: MAX_SAMPLES, dxM: 0.05, pulseNs: 20000, attDbKm: 5, endM: 0.9 * MAX_SAMPLES * 0.05 }],
  ['0.5 m, 100 ns, 8 dB/km', { n: 200000, dxM: 0.5, pulseNs: 100, attDbKm: 8, endM: 0.9 * 200000 * 0.5 }],
];
const parsed = new Map<string, SorFile>();
const fileOf = (name: string, o: Shot): SorFile => { let f = parsed.get(name); if (!f) { f = parseSor(shot(o)); parsed.set(name, f); } return f; };

// (the heavy tools spend up to their whole budget, about 1.4 s, on these: four of the shapes keep the suite short)
for (const [name, o] of [HARD[0], HARD[1], HARD[3], HARD[5], HARD[6]]) {
  for (const [tool, call] of Object.entries(CURSORS)) {
    test(`cursor tools: ${tool} on ${name} stays inside the work budget`, () => {
      const s = fileOf(name, o);
      const t0 = Date.now();
      const r = call(s, o.endM) as Counted;
      const ms = Date.now() - t0;
      // the counted work is the bound; the clock is only a generous check that the count means something
      assert.ok(measureWork.units <= maxUnits(tool), `${tool}: counted ${measureWork.units} units`);
      assert.ok(ms < CLOCK_MS, `${tool} took ${ms} ms`);
      if (measureWork.stops > 0) assert.ok(r.warnings.some((w) => /work limit/.test(w)), `a search that was stopped says so: ${r.warnings.join(' | ')}`);
    });
  }
}

test('cursor tools: one POST /measure with 8 tools runs in a measure worker (event-loop delay under 250 ms), and one POST /events, on the steep file stay under the request ceiling', async () => {
  const KEY = 'limits-key-0123456789abcdef0123';
  const config = loadConfig({ AUTH_MODE: 'apikey', API_KEYS: KEY, LOG_LEVEL: 'silent', RATE_LIMIT_BURST: '1000', RATE_LIMIT_PER_MIN: '10000' });
  const deps = defaultDeps(config);
  const app = await buildApp({ config, deps, logger: false });
  const auth = { authorization: `Bearer ${KEY}` };
  try {
    const n = 1 << 18, dx = 0.0066, endM = 0.9 * n * dx; // the reviewer's 0.5 MB file (389 s before)
    const up = (await app.inject({ method: 'POST', url: '/v1/traces', headers: { ...auth, 'content-type': 'application/octet-stream' }, payload: Buffer.from(shot({ n, dxM: dx, pulseNs: 1, endM, attDbKm: 5 })) })).json();
    assert.ok(up.id, JSON.stringify(up));
    const tools = Array.from({ length: 8 }, (_, i) => ({ tool: i % 2 ? 'orl' : 'splice', x_m: endM * (0.1 + 0.05 * i), a_m: endM * 0.05 * i, b_m: endM * 0.9 }));
    // The 8 measurements spend about 11 s in the worker (each its whole budget). The main thread must stay free meanwhile:
    // 11.7 s of event-loop delay when they ran on it, about 20 ms in the worker; the bar is 250 ms.
    // (The monitor samples on a timer: a block is recorded when the loop runs that timer again, so it stays on 50 ms past
    // the answer; a request that held the loop to its end would otherwise go unseen.)
    const delay = monitorEventLoopDelay({ resolution: 10 });
    delay.enable();
    await new Promise((res) => setTimeout(res, 50));
    const t0 = Date.now();
    const r = await app.inject({ method: 'POST', url: `/v1/traces/${up.id}/measure`, headers: auth, payload: { tools } });
    const ms = Date.now() - t0;
    await new Promise((res) => setTimeout(res, 50));
    delay.disable();
    assert.equal(r.statusCode, 200, r.body);
    assert.ok(delay.max / 1e6 < 250, `the event loop was held ${Math.round(delay.max / 1e6)} ms (p99 ${Math.round(delay.percentile(99) / 1e6)} ms) during a ${ms} ms request`);
    // the ceiling is 8 x the heavy budget (11.2 G units, about 11 s here); the old code took 389 s. The clock check is twice the ceiling.
    // (The counted work of each tool on this shape is asserted in process above: the meter of a worker is its own.)
    assert.ok(ms < 2 * 8 * MEASURE_LIMITS.toolBudget.splice / 1e6, `POST /measure x8 took ${ms} ms`);
    assert.equal(r.json().results.length, 8);
    assert.ok(r.json().results.every((x: { error?: unknown }) => !x.error), 'no measurement failed');
    const t1 = Date.now();
    const e = await app.inject({ method: 'POST', url: `/v1/traces/${up.id}/events`, headers: auth, payload: { x_m: endM * 0.2 } });
    assert.ok(Date.now() - t1 < CLOCK_MS, `POST /events took ${Date.now() - t1} ms`);
    assert.ok(e.statusCode < 500, e.body.slice(0, 200));
    assert.ok(measureWork.units <= maxUnits('event'), `counted ${measureWork.units} units`);
  } finally {
    await app.close();
    await deps.close?.();
  }
});

/**
 * The reviewer's gainer file (whole-branch audit, tools finding 1): 262,144 samples at 6.6 mm, a 1 ns pulse and a 5 dB/km
 * fall, `k` key events of -0.2 dB (each reads as a gain) and one 3 dB step past them. The possible-gainer check of a fault
 * answer reads the 5-point loss at every gain event, and on this fall each reading spends its whole splice budget (about
 * 1.4 s): 28.7 s of main thread for one describe_event at k = 20 before the readings moved to the measure pool.
 */
function gainerFile(k: number): { bytes: Uint8Array; stepAtM: number; endM: number } {
  const n = 1 << 18, dx = 0.0066, endM = 0.9 * n * dx, stepAtM = 0.8 * endM;
  const r = rng(7), y = new Float32Array(n);
  const xs = Array.from({ length: k }, (_, i) => endM * (0.05 + (0.7 * i) / k));
  for (let i = 0; i < n; i++) {
    const x = i * dx;
    if (x <= endM) {
      let v = -5 - (5 * x) / 1000 + 0.001 * gauss(r);
      for (const p of xs) if (x > p) v += 0.2;
      if (x > stepAtM) v -= 3;
      y[i] = v;
    } else y[i] = -45 + gauss(r);
  }
  for (let i = 0; i < 5; i++) y[i] = 0;
  const events: SorWriteInput['events'] = [
    { distanceM: 0, spliceLossDb: 0, reflectanceDb: -40, slopeDbPerKm: 0, isEnd: false, kind: 'reflective' },
    ...xs.map((p) => ({ distanceM: p, spliceLossDb: -0.2, reflectanceDb: 0, slopeDbPerKm: 5, isEnd: false, kind: 'nonreflective' as const })),
    { distanceM: stepAtM, spliceLossDb: 3, reflectanceDb: 0, slopeDbPerKm: 5, isEnd: false, kind: 'nonreflective' },
    { distanceM: endM, spliceLossDb: 0, reflectanceDb: -30, slopeDbPerKm: 5, isEnd: true, kind: 'reflective' },
  ];
  const bytes = writeSor({
    wavelengthNm: 1550, pulseNs: 1, groupIndex: 1.4682, backscatterCoefDb: -81.9, spacingM: dx, samplesDb: y, events,
    general: { cableId: 'C', fiberId: '1', comment: 'gainers' }, averagingTimeS: 30, timestamp: 1700000000,
    eventSummary: { totalLossDb: 0, fiberStartM: 0, fiberLengthM: endM },
  });
  return { bytes, stepAtM, endM };
}

test('possible gainers: on a file with 20 gain events, find_fault, describe_event and POST /events run their readings in a measure worker (event-loop delay under 250 ms), and the answer says what was not read', async () => {
  const KEY = 'limits-key-0123456789abcdef0123';
  const config = loadConfig({ AUTH_MODE: 'apikey', API_KEYS: KEY, LOG_LEVEL: 'silent', RATE_LIMIT_BURST: '1000', RATE_LIMIT_PER_MIN: '10000' });
  const deps = defaultDeps(config);
  const app = await buildApp({ config, deps, logger: false });
  const auth = { authorization: `Bearer ${KEY}` };
  const mcpHeaders = { ...auth, 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  try {
    const { bytes, stepAtM, endM } = gainerFile(20);
    const up = (await app.inject({ method: 'POST', url: '/v1/traces', headers: { ...auth, 'content-type': 'application/octet-stream' }, payload: Buffer.from(bytes) })).json();
    assert.ok(up.id, JSON.stringify(up).slice(0, 300));
    const events = (up.trace?.events ?? []) as Array<{ id: string; type: string }>;
    const gains = events.filter((e) => e.type === 'gain');
    assert.equal(gains.length, 20, 'the analysis reads every key event as a gain');
    // (the monitor samples on a timer: it stays on 50 ms past each answer, so a request that held the loop to its end is seen)
    const held = async (what: string, run: () => Promise<{ statusCode: number; body: string }>) => {
      const delay = monitorEventLoopDelay({ resolution: 10 });
      delay.enable();
      await new Promise((res) => setTimeout(res, 50));
      const t0 = Date.now();
      const r = await run();
      const ms = Date.now() - t0;
      await new Promise((res) => setTimeout(res, 50));
      delay.disable();
      assert.ok(r.statusCode < 500, `${what}: ${r.statusCode} ${r.body.slice(0, 300)}`);
      assert.ok(delay.max / 1e6 < 250, `${what}: the event loop was held ${Math.round(delay.max / 1e6)} ms (p99 ${Math.round(delay.percentile(99) / 1e6)} ms) during a ${ms} ms request`);
      return r;
    };
    const tool = (id: number, name: string, args: Record<string, unknown>) => () => app.inject({ method: 'POST', url: '/mcp', headers: mcpHeaders, payload: { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } } });
    const answerOf = (r: { body: string }): { warnings: string[]; confidence: string; event_id?: string } => {
      const line = r.body.split('\n').find((l) => l.startsWith('data: ')) ?? r.body;
      const msg = JSON.parse(line.startsWith('data: ') ? line.slice(6) : line) as { result: { isError?: boolean; structuredContent?: unknown; content: Array<{ text: string }> } };
      assert.ok(!msg.result.isError, msg.result.content[0]?.text.slice(0, 300));
      return (msg.result.structuredContent ?? JSON.parse(msg.result.content[0].text)) as { warnings: string[]; confidence: string };
    };
    // (at the expected length the fiber reaches its end, so the pick is the loss: the step)
    const ff = answerOf(await held('find_fault', tool(1, 'find_fault', { trace_id: up.id, expected_length_m: Math.round(endM) })));
    const step = events.find((e) => e.type !== 'gain' && e.type !== 'front' && e.type !== 'end' && e.type !== 'launch');
    assert.ok(step, `the 3 dB step at ${stepAtM.toFixed(0)} m is an event`);
    const de = answerOf(await held('describe_event', tool(2, 'describe_event', { trace_id: up.id, event_id: step.id })));
    for (const [name, a] of [['find_fault', ff], ['describe_event', de]] as const) {
      // every reading on this fall spends its whole budget: the job reads what fits under its ceiling and says the rest was not read
      assert.ok(a.warnings.some((w) => /The possible-gainer check read \d+ of the 20 events that read as a gain/.test(w)), `${name}: ${a.warnings.join(' | ')}`);
      assert.equal(a.confidence, 'low', name);
    }
    const e = await held('POST /events', () => app.inject({ method: 'POST', url: `/v1/traces/${up.id}/events`, headers: auth, payload: { x_m: stepAtM * 0.5 } }));
    assert.equal(e.statusCode, 201, e.body.slice(0, 300));
  } finally {
    await app.close();
    await deps.close?.();
  }
});

test('possible gainers: a job with a time stops starting readings that would not fit in it, so it ends before the pool timeout (tools recheck F-D)', async () => {
  const { runSampleJob } = await import('../src/tools/measure-job.js');
  const { bytes } = gainerFile(6);
  const sor = parseSor(bytes);
  const t = analyzeTrace(sor, {});
  const xs = t.events.filter((e) => e.type === 'gain').map((e) => e.xM);
  assert.equal(xs.length, 6);
  const neighbors = t.events.filter((e) => e.type !== 'front').map((e) => e.xM);
  // The time is set from this machine's own reading, not a fixed 2 s: a reading's work is fixed (its whole splice
  // budget), but how long that takes depends on the machine and on the analysis code (about 1.4 s once, about 0.3 s since
  // the quantiles are selected, not sorted). One warm-up reading, then the median of two more; 1.5 times it fits one
  // reading for certain and never three, so the job must stop starting readings after one or two.
  const one = () => {
    const s0 = Date.now();
    runSampleJob(sor, { op: 'gainers', neighbors, xs: [xs[0]] });
    return Date.now() - s0;
  };
  one();
  const [ra, rb] = [one(), one()];
  const readingMs = (ra + rb) / 2;
  const timeMs = Math.round(1.5 * readingMs);
  const t0 = Date.now();
  const out = runSampleJob(sor, { op: 'gainers', neighbors, xs, timeMs });
  const ms = Date.now() - t0;
  const read = out.readings.filter((r) => r.ok || !r.unread).length;
  // each reading on this fall spends its whole splice budget: one or two fit in timeMs, the rest are unread
  assert.ok(read >= 1 && read <= 2, `read ${read} (one reading ${readingMs} ms, time ${timeMs} ms)`);
  assert.equal(out.readings.filter((r) => !r.ok && r.unread).length, 6 - read);
  assert.ok(ms < timeMs + readingMs, `the job took ${ms} ms against a time of ${timeMs} ms (one reading ${readingMs} ms)`);
});

test('hand-added events: POST /events on a 1,048,576-sample trace keeps the main thread free (longest gap between ticks under 100 ms)', async () => {
  // The parse reviewer measured 0.95 to 1.19 s of main thread per add on such a trace, when the event was measured
  // inside repo.mutate. It is measured in a measure worker now; the main thread only reads, checks and writes.
  const KEY = 'limits-key-0123456789abcdef0123';
  const config = loadConfig({ AUTH_MODE: 'apikey', API_KEYS: KEY, LOG_LEVEL: 'silent', RATE_LIMIT_BURST: '1000', RATE_LIMIT_PER_MIN: '10000' });
  const deps = defaultDeps(config);
  const app = await buildApp({ config, deps, logger: false });
  const auth = { authorization: `Bearer ${KEY}` };
  try {
    const [, o] = HARD[0];
    const up = (await app.inject({ method: 'POST', url: '/v1/traces', headers: { ...auth, 'content-type': 'application/octet-stream' }, payload: Buffer.from(shot(o)) })).json();
    assert.ok(up.id, JSON.stringify(up).slice(0, 300));
    // the worker is started and holds the samples (a page's first click), so the gaps measured are the add's own
    assert.equal((await app.inject({ method: 'POST', url: `/v1/traces/${up.id}/measure`, headers: auth, payload: { tool: 'level', x_m: 1 } })).statusCode, 200);
    for (const [i, x] of [o.endM * 0.2, o.endM * 0.4, o.endM * 0.6].entries()) {
      let last = Date.now(), worst = 0;
      const tick = setInterval(() => { const t = Date.now(); worst = Math.max(worst, t - last); last = t; }, 5);
      const t0 = Date.now();
      const r = await app.inject({ method: 'POST', url: `/v1/traces/${up.id}/events`, headers: auth, payload: { x_m: x } });
      const ms = Date.now() - t0;
      await new Promise((res) => setTimeout(res, 20));
      clearInterval(tick);
      worst = Math.max(worst, Date.now() - last);
      assert.equal(r.statusCode, 201, r.body.slice(0, 300));
      assert.equal(r.json().event.id, `man-${i + 1}`);
      assert.ok(worst < 100, `add ${i + 1}: the longest gap between 5 ms ticks was ${worst} ms during a ${ms} ms request`);
    }
  } finally {
    await app.close();
    await deps.close?.();
  }
});

test('cursor tools: one measure call on 1,048,576 samples at 0.05 mm finishes in under 2 s through the pool, and counts no more than its budget', async () => {
  // The single-call cost (the 38 s case): it passes the clock only because the budget stops the search (about 0.9 s here),
  // so the counted work is asserted too, on the same call in process: on a slow machine the clock may fail, the count not.
  const real = { parseSor, analyzeTrace, pickFaultEvent };
  const config = loadConfig({ AUTH_MODE: 'apikey', API_KEYS: 'limits-key-0123456789abcdef0123', LOG_LEVEL: 'silent' });
  const pool = new MeasurePool({ size: config.measure.workers, timeoutMs: config.measure.timeoutMs, queue: config.measure.queue, perOwner: config.measure.perKey ?? undefined });
  try {
    const [name, o] = HARD[0];
    assert.match(name, /0\.05 mm/);
    const store = new TraceStore({ ttlMs: 60_000, maxEntries: 4, maxBytes: 1 << 28, analyze: makeAnalyzer(real), sweepIntervalMs: 0 });
    const local: ServiceCtx = { config, repo: new MemoryTraceRepo(store), deps: real, principal: principalFor('limits') };
    const pooled: ServiceCtx = { ...local, deps: { ...real, sampleJob: (sor, sha, job, info) => pool.run(sor, sha, job, info) } };
    const { stored } = await analyzeBytes(local, shot(o), 'fine.sor');
    assert.equal(stored.sor.data.n, MAX_SAMPLES);
    const call = { tool: 'splice' as const, x_m: o.endM * 0.2 };
    await measure(pooled, stored.id, { tool: 'level', x_m: 1 }); // the worker is started and holds the samples (a page's first click)
    const t0 = Date.now();
    const viaPool = await measure(pooled, stored.id, call);
    const ms = Date.now() - t0;
    assert.ok(ms < 2000, `one splice measurement took ${ms} ms through the pool`);
    const inProcess = await measure(local, stored.id, call);
    assert.ok(measureWork.units <= maxUnits('splice'), `counted ${measureWork.units} units (budget ${MEASURE_LIMITS.toolBudget.splice})`);
    assert.ok(measureWork.units > MEASURE_LIMITS.toolBudget.splice / 2, 'this is the case the budget stops: it spends most of it');
    assert.equal(JSON.stringify(viaPool), JSON.stringify(inProcess), 'the same answer in the worker and in process');
    store.close();
  } finally {
    await pool.close();
  }
});

test('cursor tools: a caller cycling 40 distinct traces of the largest size (each a cache miss) holds the main thread under 250 ms', async () => {
  // Every miss sends one trace's samples (samplesOf: 1,048,576 samples, 4 MiB, and nothing else) to the worker: the main
  // thread's cost of the measurement path is that clone. 40 distinct sha256s cycle a 32 MiB cache that holds 7 of them, so
  // every request is a miss. (That no file text crosses is checked in test/measure-pool.test.ts.)
  const config = loadConfig({ AUTH_MODE: 'apikey', API_KEYS: 'limits-key-0123456789abcdef0123', LOG_LEVEL: 'silent' });
  const pool = new MeasurePool({ size: config.measure.workers, timeoutMs: config.measure.timeoutMs, queue: config.measure.queue, perOwner: 64, runningPerOwner: 2 });
  try {
    const [, o] = HARD[0];
    const sor = parseSor(shot(o));
    assert.equal(sor.data.n, MAX_SAMPLES);
    const job = { op: 'measure' as const, neighbors: [], calls: [{ tool: 'level' as const, x_m: o.endM * 0.5 }] };
    await pool.run(sor, 'warm'.padEnd(64, '0'), job, { units: 'm', owner: 'cycler' }); // both workers started
    const delay = monitorEventLoopDelay({ resolution: 10 });
    delay.enable();
    await new Promise((res) => setTimeout(res, 50));
    const t0 = Date.now();
    // four at a time, as a page and a script of one key could have them in flight
    for (let k = 0; k < 40; k += 4) await Promise.all([0, 1, 2, 3].map((j) => pool.run(sor, String(k + j).padStart(64, '0'), job, { units: 'm', owner: 'cycler' })));
    const ms = Date.now() - t0;
    await new Promise((res) => setTimeout(res, 50));
    delay.disable();
    assert.ok(delay.max / 1e6 < 250, `the event loop was held ${Math.round(delay.max / 1e6)} ms (p99 ${Math.round(delay.percentile(99) / 1e6)} ms) over 40 misses in ${ms} ms`);
  } finally {
    await pool.close();
  }
});

test('cursor tools: a plausible high-resolution shot that settles at once is not cut, stopped or warned', () => {
  for (const [dxM, pulseNs] of [[0.02, 3], [0.04, 1], [0.01, 5], [0.04, 3]] as const) {
    const n = 200000, endM = 0.9 * n * dxM;
    const s = parseSor(shot({ n, dxM, pulseNs, endM, noiseDb: 0.002 }));
    for (const [tool, call] of Object.entries(CURSORS)) {
      const r = call(s, endM) as Counted;
      assert.equal(measureWork.stops, 0, `${tool} at ${dxM} m, ${pulseNs} ns: a search was stopped`);
      assert.ok(!r.warnings.some((w) => /work limit|limited to|bound the work/.test(w)), `${tool} at ${dxM} m, ${pulseNs} ns: ${r.warnings.join(' | ')}`);
    }
  }
});

test('cursor tools: an ordinary trace spends a few milliseconds of work, far under the budgets, and is not cut', () => {
  const s = parseSor(shot({ n: 60000, dxM: 0.5, pulseNs: 100, endM: 27000, curve: 0.01, noiseDb: 0.005 }));
  for (const [tool, call] of Object.entries(CURSORS)) {
    const r = call(s, 27000) as Counted;
    assert.equal(measureWork.stops, 0, tool);
    assert.ok(measureWork.units < 50e6, `${tool}: counted ${measureWork.units} units`);
    assert.ok(!r.warnings.some((w) => /work limit|limited to/.test(w)), r.warnings.join(' | '));
  }
  const r = spliceLoss(s, 9000, { neighbors: [] });
  assert.ok(r.steps.find((x) => x.step === 'LSA window length')!.value >= 50, 'the 50 m default window is kept');
});

test('cursor tools: a window cut at the cap is said so, default or given, and only then', () => {
  const tiny = parseSor(shot({ n: 1 << 18, dxM: 1e-4, pulseNs: 5, endM: 0.9 * (1 << 18) * 1e-4, noiseDb: 0.001 }));
  const given = spliceLoss(tiny, 5, { neighbors: [], lengthM: 20 });
  assert.ok(given.steps.find((x) => x.step === 'LSA window length')!.value <= MEASURE_LIMITS.maxWindowSamples * 1e-4 * 1.001);
  assert.ok(given.warnings.some((w) => /asked for/.test(w) && /limited to/.test(w)), given.warnings.join(' | '));
  const dflt = spliceLoss(tiny, 5, { neighbors: [] });
  assert.ok(dflt.warnings.some((w) => /by default/.test(w) && /limited to/.test(w)), dflt.warnings.join(' | '));
  const coarse = parseSor(shot({ n: 20000, dxM: 0.5, pulseNs: 100, endM: 9000 }));
  assert.ok(!spliceLoss(coarse, 3000, { neighbors: [] }).warnings.some((w) => /limited to/.test(w)));
});

// ───────────────────────────── baseline comparison

// two files of 262,144 samples, a 65,535 ns pulse (6,691 m) at 0.67 m: 10,000 samples per pulse width
const RATIO = 10000, NB = 1 << 18, PULSE = 65535;
const DXB = W_OF(PULSE) / RATIO, ENDB = 0.85 * NB * DXB;
const STEP_AT = 0.6 * ENDB;

test('baseline comparison: 10,000 samples per pulse width runs on blocks and finds the step', () => {
  const sb = parseSor(shot({ n: NB, dxM: DXB, pulseNs: PULSE, endM: ENDB, noiseDb: 0.01, seed: 1 }));
  const sc = parseSor(shot({ n: NB, dxM: DXB, pulseNs: PULSE, endM: ENDB, noiseDb: 0.01, seed: 2, stepAtM: STEP_AT, stepDb: 1 }));
  const tb = analyzeTrace(sb, { sha256: 'aa'.repeat(32) }), tc = analyzeTrace(sc, { sha256: 'bb'.repeat(32) });
  const t0 = Date.now();
  const r = compareBaseline(tb, tc, { sor: { baseline: sb, current: sc } });
  const ms = Date.now() - t0;
  const d = r.difference!;
  assert.ok(d, 'the samples were compared');
  assert.ok(d.workWindow! <= DIFFERENCE_LIMITS.maxWindowSamples, `work window ${d.workWindow}`);
  assert.ok(d.windowSamples! > DIFFERENCE_LIMITS.maxWindowSamples, `window ${d.windowSamples} samples of the trace`);
  assert.ok(d.blockSamples! > 1, 'the window was reduced to blocks');
  // the step is as big as it was put, and where it was put to the method's own resolution: the statistic is flat
  // while the step is inside the gap or the outer half of a window (about 3 W either way), so a block of 2 W / 10,000 is far below it
  assert.ok(Math.abs(d.largestStep!.xM - STEP_AT) <= 3.5 * W_OF(PULSE), `step at ${d.largestStep!.xM} m, put at ${STEP_AT} m`);
  assert.ok(Math.abs(d.largestStep!.stepDb - 1) < 0.05, `step ${d.largestStep!.stepDb} dB`);
  assert.ok(d.steps.some((x) => x.step === 'Samples per block'));
  assert.ok(ms < CLOCK_MS, `compareBaseline took ${ms} ms`);
});

test('baseline comparison: up to 2,048 samples per pulse width is not reduced (exact), above it the block size follows the window', () => {
  const run = (ratio: number, n: number) => {
    const dx = W_OF(20000) / ratio, endM = 0.85 * n * dx;
    const sb = parseSor(shot({ n, dxM: dx, pulseNs: 20000, endM, noiseDb: 0.02, seed: 3 }));
    const sc = parseSor(shot({ n, dxM: dx, pulseNs: 20000, endM, noiseDb: 0.02, seed: 4, stepAtM: 0.5 * endM, stepDb: 0.7 }));
    return { d: traceDifference(sb, sc, { k: 1, c: 0 }, { fromM: 0, toM: endM })!, at: 0.5 * endM, dx };
  };
  const exact = run(2000, 80000);
  assert.equal(exact.d.blockSamples, undefined);
  assert.equal(exact.d.windowSamples, 8000, 'the window is 4 W / spacing samples');
  assert.equal(exact.d.workWindow, 8000);
  assert.ok(Math.abs(exact.d.largestStep!.stepDb - 0.7) < 0.05);
  const blocks = run(4000, 60000);
  assert.equal(blocks.d.blockSamples, 2);
  assert.ok(blocks.d.workWindow! <= DIFFERENCE_LIMITS.maxWindowSamples);
  assert.ok(Math.abs(blocks.d.largestStep!.stepDb - 0.7) < 0.05);
  assert.ok(Math.abs(blocks.d.largestStep!.xM - blocks.at) <= 3.5 * W_OF(20000), 'located to the same resolution as the exact path');
});

// ───────────────────────────── the selection behind the medians

const sortMedian = (arr: ArrayLike<number>): number => { const v = Array.from(arr).sort((p, q) => p - q); const m = v.length >> 1; return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2; };

test('medianOf equals the median of a sorted copy (random, duplicates, sorted, reversed, organ pipe, signed zero)', () => {
  const r = rng(11);
  for (let t = 0; t < 3000; t++) {
    const n = 1 + Math.floor(r() * 80), kind = t % 6;
    const arr = Float64Array.from({ length: n }, (_, i) => kind === 0 ? r() : kind === 1 ? Math.floor(r() * 3) : kind === 2 ? i : kind === 3 ? n - i : kind === 4 ? (i < n / 2 ? i : n - i) : Math.round(r() * 4) / 4 - 0.5);
    assert.ok(Object.is(medianOf(Float64Array.from(arr), n), sortMedian(arr)), `case ${t}`);
  }
  assert.ok(Object.is(medianOf(Float64Array.from([0, -0, 0, -0]), 4), sortMedian([0, -0, 0, -0])));
});

/** An input that makes the median-of-three quickselect peel a few elements per partition (McIlroy's adversary, against the same comparisons). */
function killer(n: number): Float64Array {
  const val = new Float64Array(n).fill(Infinity);
  let solid = 0, cand = -1;
  const a = Float64Array.from({ length: n }, (_, i) => i);
  const freeze = (i: number) => { val[i] = solid++; };
  const lt = (x: number, y: number) => {
    if (val[x] === Infinity && val[y] === Infinity) { if (x === cand) freeze(x); else freeze(y); }
    if (val[x] === Infinity) cand = x; else if (val[y] === Infinity) cand = y;
    return val[x] < val[y];
  };
  let lo = 0, hi = n - 1;
  const k = n >> 1;
  while (hi > lo) {
    const mid = (lo + hi) >> 1;
    if (lt(a[mid], a[lo])) { const t = a[mid]; a[mid] = a[lo]; a[lo] = t; }
    if (lt(a[hi], a[lo])) { const t = a[hi]; a[hi] = a[lo]; a[lo] = t; }
    if (lt(a[hi], a[mid])) { const t = a[hi]; a[hi] = a[mid]; a[mid] = t; }
    const pv = a[mid];
    let i = lo, j = hi;
    while (i <= j) { while (lt(a[i], pv)) i++; while (lt(pv, a[j])) j--; if (i <= j) { const t = a[i]; a[i] = a[j]; a[j] = t; i++; j--; } }
    if (k <= j) hi = j; else if (k >= i) lo = i; else break;
  }
  for (let i = 0; i < n; i++) if (val[i] === Infinity) val[i] = solid++;
  return val;
}

test('selectK stays at about 2 log2(n) partitions on an adversarial order, and still returns the median', () => {
  for (const n of [1024, 8192]) {
    const v = killer(n);
    const parts = selectK(Float64Array.from(v), n >> 1, 0, n - 1);
    assert.ok(parts <= 2 * Math.ceil(Math.log2(n + 1)) + 8, `${parts} partitions at n = ${n}`);
    assert.ok(Object.is(medianOf(Float64Array.from(v), n), sortMedian(v)));
  }
});
