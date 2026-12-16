/**
 * Cost bounds on crafted uploads: parse + analyze + pick must stay under about 2 s each, however
 * the file is built (many key events, a pulse thousands of samples wide, the most samples the
 * reader accepts, dense events, noise), and oversized counts fail fast with SorParseError.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSor, SorParseError, MAX_KEY_EVENTS, MAX_SAMPLES } from '../src/sor/parse.js';
import { writeSor } from '../src/sor/write.js';
import { analyzeTrace, lastAnalysisWork, pickFaultEvent } from '../src/trace/analyze.js';
import { continuityOf } from '../src/trace/continuity.js';
import { defaultDeps } from '../src/tools/deps.js';
import { findFault } from '../src/tools/finding.js';
import { analyzeBytes } from '../src/tools/service.js';
import { testConfig, testCtx } from './service-doubles.js';
import type { SorWriteInput } from '../src/contract.js';

const BUDGET_MS = 2000;
function rng(seed: number) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) | 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const base = (samplesDb: Float32Array, spacingM: number, pulseNs: number, events: SorWriteInput['events'] = []): SorWriteInput =>
  ({ wavelengthNm: 1550, pulseNs, groupIndex: 1.4682, backscatterCoefDb: -81.7, spacingM, samplesDb, events });
function timed(name: string, bytes: Uint8Array): number {
  const t0 = Date.now();
  const t = analyzeTrace(parseSor(bytes));
  pickFaultEvent(t);
  const ms = Date.now() - t0;
  console.log(`${name}: ${(bytes.length / 1e6).toFixed(2)} MB, parse + analyze + pick ${ms} ms`);
  assert.ok(ms < BUDGET_MS, `${name} took ${ms} ms`);
  return ms;
}

test(`${MAX_KEY_EVENTS} distinct low-loss reflective key events on a 1 M-sample trace`, () => {
  const r = rng(1), n = MAX_SAMPLES, dx = 0.5, y = new Float32Array(n);
  for (let i = 0; i < n; i++) y[i] = -20 - 0.00001 * i + 0.01 * r();
  const gap = (n * dx) / (MAX_KEY_EVENTS + 1);
  const evs = Array.from({ length: MAX_KEY_EVENTS }, (_, j) => ({ distanceM: (j + 0.5) * gap, spliceLossDb: 0.01, reflectanceDb: -30 - 10 * r(), slopeDbPerKm: 0.2, isEnd: false, kind: 'reflective' as const }));
  timed('max key events', writeSor(base(y, dx, 100, evs)));
});

test('more key events than any OTDR stores fail fast with SorParseError', () => {
  const y = new Float32Array(20000).map((_, i) => -20 - 0.0002 * i);
  const evs = Array.from({ length: MAX_KEY_EVENTS + 1 }, (_, j) => ({ distanceM: j * 10, spliceLossDb: 0.01, reflectanceDb: -40, slopeDbPerKm: 0.2, isEnd: false }));
  const b = writeSor(base(y, 1, 100, evs));
  const t0 = Date.now();
  assert.throws(() => parseSor(b), (e: unknown) => e instanceof SorParseError && /too many key events/.test(e.message));
  assert.ok(Date.now() - t0 < 200);
  // a header that claims 65,535 events (the most the u16 count can say)
  const ok = writeSor(base(y, 1, 100, evs.slice(0, 5)));
  const ke = parseSor(ok).blocks.find((x) => x.name === 'KeyEvents')!;
  const m = ok.slice();
  const at = ke.offset + 'KeyEvents\0'.length;
  m[at] = 0xff; m[at + 1] = 0xff;
  const t1 = Date.now();
  assert.throws(() => parseSor(m), (e: unknown) => e instanceof SorParseError && /too many key events/.test(e.message));
  assert.ok(Date.now() - t1 < 200);
});

test('huge pulse / spacing ratio (20 us pulse at 5 cm: 40,000 samples per pulse)', () => {
  const r = rng(2), n = MAX_SAMPLES, y = new Float32Array(n);
  for (let i = 0; i < n; i++) y[i] = -20 - 0.00001 * i + 0.01 * r();
  const evs = Array.from({ length: 80 }, (_, j) => ({ distanceM: j * 600, spliceLossDb: 0.1, reflectanceDb: -40, slopeDbPerKm: 0.2, isEnd: false, kind: 'reflective' as const }));
  timed('wide pulse', writeSor(base(y, 0.05, 20000, evs)));
});

test('the most samples accepted, event-dense clean backscatter (engine worst case)', () => {
  const r = rng(3);
  for (const [n, dx, every] of [[MAX_SAMPLES, 0.25, 30], [MAX_SAMPLES, 0.1, 5], [262144, 0.25, 10], [65536, 0.25, 10]] as const) {
    const y = new Float32Array(n);
    let lvl = -20;
    for (let i = 0; i < n; i++) {
      const x = i * dx;
      if (i > 0 && Math.floor(x / every) !== Math.floor((x - dx) / every)) lvl -= 0.08;
      let v = lvl - 0.0002 * x + 0.003 * (r() - 0.5);
      if (Math.floor(x / every) % 5 === 0 && x % every < 1) v += 3;
      y[i] = Math.max(v, -60);
    }
    timed(`dense events n=${n} every ${every} m`, writeSor(base(y, dx, 10)));
  }
  assert.throws(() => parseSor(writeSor(base(new Float32Array(MAX_SAMPLES + 1).fill(-20), 0.1, 10))), (e: unknown) => e instanceof SorParseError && /too many samples/.test(e.message));
});

test('worst-case noise: white noise, noise over a slope, and a clipped floor', () => {
  const r = rng(4);
  for (const [n, pulse, dx] of [[65536, 10, 0.25], [MAX_SAMPLES, 10, 0.25], [262144, 100, 0.5]] as const) {
    const w = new Float32Array(n).map(() => -20 - 40 * r());
    timed(`white noise n=${n}`, writeSor(base(w, dx, pulse)));
    const s = new Float32Array(n).map((_, i) => Math.max(-65, -20 - 0.0002 * i * dx + 5 * (r() - 0.5)));
    timed(`noisy slope n=${n}`, writeSor(base(s, dx, pulse)));
  }
});

// The parse review's H2 (round fifteen): the walk-back over the reflections before the end, the echo searches and the
// reflection proof cost what the file's author chose (6.3 s for 87 KB). A comb of "saturated" -20 dB events, each a
// reflection in the samples when bumpDb is set, before a reflective end halfway along the record.
function reflectionComb(o: { n: number; dx: number; pulseNs: number; events: number; bumpDb: number }): Uint8Array {
  const r = rng(5), W = (o.pulseNs * 0.299792458) / (2 * 1.4682), endM = (o.n * o.dx) / 2, iEnd = Math.round(endM / o.dx);
  const bs = (i: number) => -15 - 0.0015 * i * o.dx;
  const y = new Float32Array(o.n);
  for (let i = 0; i < o.n; i++) y[i] = i < iEnd ? bs(i) + 0.02 * (r() - 0.5) : i < iEnd + Math.round((1.1 * W) / o.dx) ? -8 : -60 + 0.5 * (r() - 0.5);
  const gap = (endM - 500 - 5 * W) / Math.max(1, o.events - 1);
  const evs: SorWriteInput['events'] = [];
  for (let j = 0; j < o.events; j++) {
    const x = 500 + j * gap;
    if (x >= endM - W) break;
    evs.push({ distanceM: x, spliceLossDb: 0.01, reflectanceDb: -20, slopeDbPerKm: 0.2, isEnd: false, kind: 'saturated' });
    if (!o.bumpDb) continue;
    const c = Math.round(x / o.dx);
    for (let i = c; i < Math.min(iEnd, c + Math.round((4 * W) / o.dx)); i++) {
      const u = (i - c) * o.dx;
      y[i] = Math.max(y[i], bs(i) + (u < W ? o.bumpDb : o.bumpDb * Math.exp(-(u - W) / (0.3 * W))));
    }
  }
  evs.push({ distanceM: endM, spliceLossDb: 0, reflectanceDb: -14.7, slopeDbPerKm: 0.2, isEnd: true, kind: 'reflective' });
  return writeSor(base(y, o.dx, o.pulseNs, evs));
}

/**
 * The review's crafted file, case for case (K = 165 is its 87 KB file): backscatter falling 1.5 dB/km, faster than fiber,
 * so no backscatter proof, and K saturated -20 dB table events within 200 pulse widths of the end, each read for a tail
 * that covers it; no reflection in the samples.
 */
function reviewH2(K: number): Uint8Array {
  const r = rng(7), n = 40000, endI = 20000, y = new Float32Array(n);
  for (let i = 0; i < n; i++) y[i] = i < endI ? -15 - 0.0015 * i + 0.005 * (r() - 0.5) : i < endI + 1100 ? -8 : -60 + 3 * (r() - 0.5);
  y[0] = -5; y[1] = -5; y[2] = -6;
  const evs: SorWriteInput['events'] = Array.from({ length: K }, (_, j) => ({ distanceM: 500 + (j * (endI - 5500)) / K, spliceLossDb: 0.01, reflectanceDb: -20, slopeDbPerKm: 0.2, isEnd: false, kind: 'saturated' as const }));
  evs.push({ distanceM: endI, spliceLossDb: 0, reflectanceDb: -14, slopeDbPerKm: 0.2, isEnd: true, kind: 'reflective' });
  return writeSor(base(y, 1, 10000, evs));
}

test('the review\'s crafted file: 165 and 999 table events before a reflective end, 10 us: the work grows little with them (6.6 s and 237 s before)', () => {
  // (measured in the analysis' work units (analyze.ts lastAnalysisWork), not on the clock, so a loaded machine does not
  // fail it: 3.2 M units at 165 events and 34 M at 999 on this commit, about 37,000 for each added event, the echo searches'
  // pairs mostly; a wall-clock ceiling stays only as a backstop)
  const b165 = reviewH2(165);
  assert.equal(b165.length, 87511);
  const at = (bytes: Uint8Array): { work: number; ms: number } => { const t0 = Date.now(); analyzeTrace(parseSor(bytes)); return { work: lastAnalysisWork(), ms: Date.now() - t0 }; };
  const a = at(b165), b = at(reviewH2(MAX_KEY_EVENTS - 1));
  console.log(`the review's file: 165 events ${a.work} units (${a.ms} ms), 999 events ${b.work} units (${b.ms} ms)`);
  // (a full reading at 999 events, well inside the bound, and each of the 834 added events under 50,000 units)
  assert.ok(b.work < 50_000_000, `999 events spend ${b.work} units`);
  assert.ok((b.work - a.work) / 834 < 50_000, `each added event spends ${((b.work - a.work) / 834).toFixed(0)} units`);
  assert.ok(a.ms < 10 * BUDGET_MS && b.ms < 10 * BUDGET_MS, `${a.ms} ms and ${b.ms} ms`);
});

test('999 reflections in the samples before the end, 10 us at 0.5 m (the echo searches were cubic in them: 282 s)', () => {
  timed('999 reflections, 10 us', reflectionComb({ n: 200000, dx: 0.5, pulseNs: 10000, events: 999, bumpDb: 10 }));
});

test('past the analysis\' work bound the reading stops, says so, and proves no light: cannot tell, at low confidence', async () => {
  const bytes = reflectionComb({ n: 400000, dx: 0.1, pulseNs: 20000, events: 999, bumpDb: 20 });
  timed('999 reflections, 20 us at 0.1 m', bytes);
  const t = analyzeTrace(parseSor(bytes));
  assert.ok(t.warnings.some((w) => /more reflections than the analysis can read/.test(w)), t.warnings.join(' | '));
  assert.equal(t.lightReflectedAtM, undefined);
  const end = (t.events ?? []).find((e) => e.type === 'end' && e.flags.includes('end-unconfirmed'));
  assert.ok(end, 'the end is not confirmed');
  assert.notEqual(continuityOf(t, (400000 * 0.1) / 2), 'reaches');
  // (and the answer never gains confidence from the reading it did not finish)
  const ctx = testCtx({}, defaultDeps(testConfig({})));
  const st = (await analyzeBytes(ctx, bytes, 'bound.sor')).stored;
  const f = await findFault(ctx, { traceId: st.id, expectedLengthM: (400000 * 0.1) / 2 });
  assert.equal(f.confidence, 'low');
  assert.notEqual(f.grade?.pass, true);
  // (the review's case: at 100 ns over 1 M samples the bound is hit and the pick, the first reflection read as a launch
  // cable's end, read medium)
  const b2 = reflectionComb({ n: 1_000_000, dx: 0.25, pulseNs: 100, events: 999, bumpDb: 15 });
  const st2 = (await analyzeBytes(ctx, b2, 'bound2.sor')).stored;
  assert.ok(st2.trace.warnings.some((w) => /more reflections than the analysis can read/.test(w)), 'the bound is hit');
  for (const exp of [(1_000_000 * 0.25) / 2, 600, 40]) {
    const f2 = await findFault(ctx, { traceId: st2.id, expectedLengthM: exp });
    assert.equal(f2.confidence, 'low', `expected ${exp} m`);
    assert.notEqual(f2.grade?.pass, true);
  }
});
