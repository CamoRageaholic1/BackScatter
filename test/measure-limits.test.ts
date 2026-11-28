/**
 * Work limits in samples for the two paths that used to cost more than linear in the number of
 * samples per pulse width (security sweep 2, findings 2 and 3):
 *  - the cursor tools (src/measure/measure.ts, MEASURE_LIMITS): a 1 M-sample file at 0.05 mm
 *    spacing and a 1 ns pulse took about 38 s per cursor on the main thread;
 *  - the baseline comparison (src/multi/measure.ts, DIFFERENCE_LIMITS): two 262,144-sample files with a
 *    65,535 ns pulse at 0.67 m spacing took about 43 s.
 * The bounds are asserted directly (window size, counted walk work, block size); the clock checks are
 * generous (5 s: they only tell a bounded run from the 40 s one) because a loaded machine is slow.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { SorFile, SorWriteInput } from '../src/contract.js';
import { MAX_SAMPLES, parseSor } from '../src/sor/parse.js';
import { writeSor } from '../src/sor/write.js';
import { analyzeTrace } from '../src/trace/analyze.js';
import { MEASURE_LIMITS, measureEventAt, orl, searchWork, spliceLoss } from '../src/measure/measure.js';
import { compareBaseline } from '../src/multi/baseline.js';
import { DIFFERENCE_LIMITS, traceDifference } from '../src/multi/measure.js';

const CLOCK_MS = 5000;

function rng(seed: number) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) | 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const gauss = (r: () => number) => Math.sqrt(-2 * Math.log(Math.max(1e-12, r()))) * Math.cos(2 * Math.PI * r());

interface Shot { n: number; dxM: number; pulseNs: number; endM: number; curve?: number; noiseDb?: number; stepAtM?: number; stepDb?: number; seed?: number }
/** A simulated single-span shot: a falling line (0.2 dB/km), an optional curve and one optional step, then the noise floor after the end. */
function shot(o: Shot): Uint8Array {
  const r = rng(o.seed ?? 7), y = new Float32Array(o.n);
  const nz = o.noiseDb ?? 0.001;
  for (let i = 0; i < o.n; i++) {
    const x = i * o.dxM;
    if (x <= o.endM) {
      let v = -5 - (0.2 * x) / 1000 + nz * gauss(r);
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

// 1,048,576 samples at 0.05 mm: 47 m of fiber, a 1 ns pulse (0.1 m, 2,000 samples wide), a gentle curve.
const TINY = { n: MAX_SAMPLES, dxM: 5e-5, pulseNs: 1, curve: 0.05, endM: 0.9 * MAX_SAMPLES * 5e-5 };
let tinyFile: SorFile | null = null;
const tiny = () => (tinyFile ??= parseSor(shot(TINY)));

for (const [name, call] of [
  ['spliceLoss', (s: SorFile, x: number) => spliceLoss(s, x, { neighbors: [] })],
  ['measureEventAt', (s: SorFile, x: number) => measureEventAt(s, x, { neighbors: [] })],
  ['orl', (s: SorFile) => orl(s, 0.05 * TINY.endM, 0.85 * TINY.endM)],
] as const) {
  test(`cursor tools: ${name} on 1 M samples at 0.05 mm spacing is bounded in samples`, () => {
    const s = tiny();
    searchWork.units = 0;
    const t0 = Date.now();
    const r = call(s, TINY.endM * 0.2) as { steps: Array<{ step: string; value: number }>; warnings: string[] };
    const ms = Date.now() - t0;
    // the walks stay within a few budgets (a measurement runs a handful of walks), however many samples the file has
    assert.ok(searchWork.units <= 8 * MEASURE_LIMITS.searchBudget, `walk work ${searchWork.units}`);
    // the window is cut to the cap and the result says so
    const win = r.steps.find((x) => x.step === 'LSA window length');
    if (win) assert.ok(win.value <= MEASURE_LIMITS.maxWindowSamples * TINY.dxM * 1.001, `window ${win.value} m`);
    assert.ok(r.warnings.some((w) => /limited to \d+ samples/.test(w) && /coarser steps/.test(w)), r.warnings.join(' | '));
    assert.ok(ms < CLOCK_MS, `${name} took ${ms} ms`);
  });
}

test('cursor tools: an ordinary trace is neither cut nor given a limit warning, and the walk work is far under the budget', () => {
  const s = parseSor(shot({ n: 60000, dxM: 0.5, pulseNs: 100, endM: 27000, curve: 0.01, noiseDb: 0.005 }));
  searchWork.units = 0;
  const r = spliceLoss(s, 9000, { neighbors: [] });
  assert.ok(!r.warnings.some((w) => /limited to|coarser steps/.test(w)), r.warnings.join(' | '));
  assert.ok(searchWork.units < MEASURE_LIMITS.searchBudget / 10, `walk work ${searchWork.units}`);
  const win = r.steps.find((x) => x.step === 'LSA window length')!;
  assert.ok(win.value >= 50, `the 50 m default window is kept (${win.value} m)`);
});

test('cursor tools: a window length given in metres is cut at the cap and says so', () => {
  const s = parseSor(shot({ n: 1 << 18, dxM: 1e-4, pulseNs: 5, endM: 0.9 * (1 << 18) * 1e-4, noiseDb: 0.001 }));
  const r = spliceLoss(s, 5, { neighbors: [], lengthM: 20 });
  const win = r.steps.find((x) => x.step === 'LSA window length')!;
  assert.ok(win.value <= MEASURE_LIMITS.maxWindowSamples * 1e-4 * 1.001, `window ${win.value} m`);
  assert.ok(r.warnings.some((w) => /asked for/.test(w) && /limited to/.test(w)), r.warnings.join(' | '));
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
  assert.ok(d.windowSamples! <= DIFFERENCE_LIMITS.maxWindowSamples, `window ${d.windowSamples} samples`);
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
  assert.ok(Math.abs(exact.d.largestStep!.stepDb - 0.7) < 0.05);
  const blocks = run(4000, 60000);
  assert.equal(blocks.d.blockSamples, 2);
  assert.ok(blocks.d.windowSamples! <= DIFFERENCE_LIMITS.maxWindowSamples);
  assert.ok(Math.abs(blocks.d.largestStep!.stepDb - 0.7) < 0.05);
  assert.ok(Math.abs(blocks.d.largestStep!.xM - blocks.at) <= 3.5 * W_OF(20000), 'located to the same resolution as the exact path');
});
