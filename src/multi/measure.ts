/**
 * Measurements on the samples of a parsed .sor file (optional inputs to the multi-trace functions):
 *  - measureLossAt: the two-window LSA loss at a given display distance (the engine's cursor tool,
 *    the same one the single-trace analysis uses as a second opinion), for an event that one trace
 *    lists and the other does not;
 *  - traceDifference: the aligned difference current - baseline, sample by sample, and where it
 *    steps (the place the current trace loses light the baseline did not).
 */
import type { SorFile } from '../contract.js';
import { BSEngine } from '../engine.js';
import { sorToResult, type SorEngineResult } from '../trace/analyze.js';
import type { LinearMap } from './align.js';
import { addStep, f1, f2, fm, type Step } from './common.js';

const cache = new WeakMap<SorFile, SorEngineResult>();

/** The engine Result for a parsed file (display metres = engine x + x0M), cached per file object. */
export function engineResultOf(sor: SorFile): SorEngineResult {
  let r = cache.get(sor);
  if (!r) {
    r = sorToResult(sor);
    cache.set(sor, r);
  }
  return r;
}

/** Event loss (dB) at display distance x on this file's trace, or null when x is off the trace. */
export function measureLossAt(sor: SorFile, xDisplayM: number): number | null {
  if (!Number.isFinite(xDisplayM)) return null;
  const res = engineResultOf(sor);
  const xe = xDisplayM - res.x0M;
  const W = res.pulseWidthM;
  if (!(xe > 2 * W && xe < res.rangeM - 6 * W)) return null;
  try {
    const v = BSEngine.measure.spliceLoss(res, xe);
    return Number.isFinite(v) ? v : null;
  } catch {
    return null;
  }
}

export interface TraceDifference {
  /** compared span, current trace display metres */
  fromM: number;
  toM: number;
  /** window each side of a candidate step (m) and the gap skipped around it (m) */
  windowM: number;
  gapM: number;
  /** current - baseline level at the start of the span (dB, display), removed before comparing */
  levelOffsetDb: number;
  /** where the difference steps down most: the current shot loses stepDb more light after xM than the baseline */
  largestStep: { xM: number; stepDb: number } | null;
  /** largest |current - baseline| after the level offset, and where */
  largestDeviation: { xM: number; diffDb: number } | null;
  steps: Step[];
}

function medianOf(buf: Float64Array, n: number): number {
  const s = Array.from(buf.subarray(0, n)).sort((p, q) => p - q);
  const m = n >> 1;
  return n % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/**
 * Sample-level difference over two aligned traces of the same fiber, direction and wavelength.
 * `map` takes baseline display metres to current display metres (x_cur = k x_base + c; the alignment
 * with the current trace as a). Samples below a trace's noise floor + 6 dB are clamped (current) or
 * skipped (baseline). The step statistic at x is
 *   median(d over [x - gap - window, x - gap]) - median(d over [x + gap, x + gap + window]),
 * d = current - baseline: positive where the current trace loses light the baseline did not.
 */
export function traceDifference(baseline: SorFile, current: SorFile, map: LinearMap, span: { fromM: number; toM: number }): TraceDifference | null {
  const rb = engineResultOf(baseline), rc = engineResultOf(current);
  const steps: Step[] = [];
  const W = Math.max(rb.pulseWidthM, rc.pulseWidthM);
  const dx = rc.dx;
  const floorB = rb.floorDb + 6, floorC = rc.floorDb;
  const from = Math.max(span.fromM, rc.x0M), to = Math.min(span.toM, rc.x0M + (rc.n - 1) * dx);
  if (!(to - from > 8 * W)) return null;
  const k0 = Math.ceil((from - rc.x0M) / dx), k1 = Math.floor((to - rc.x0M) / dx);
  const n = k1 - k0 + 1;
  const d = new Float64Array(n);
  const ok = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const xa = rc.x0M + (k0 + i) * dx;
    const xb = (xa - map.c) / map.k;
    const u = (xb - rb.x0M) / rb.dx;
    const j = Math.floor(u);
    if (j < 0 || j + 1 >= rb.n) continue;
    const yb = rb.trace[j] + (u - j) * (rb.trace[j + 1] - rb.trace[j]);
    if (!(yb > floorB)) continue;
    const yc = Math.max(rc.trace[k0 + i], floorC);
    d[i] = yc - yb;
    ok[i] = 1;
  }
  const win = Math.max(4 * W, 16 * dx), gap = W + 2 * dx;
  const wS = Math.max(8, Math.round(win / dx)), gS = Math.max(1, Math.round(gap / dx));
  const buf = new Float64Array(wS);
  const med = (a: number, b: number): number | null => {
    let m = 0;
    for (let i = Math.max(0, a); i < Math.min(n, b); i++) if (ok[i]) buf[m++] = d[i];
    return m >= Math.max(4, wS >> 1) ? medianOf(buf, m) : null;
  };
  const level0 = med(0, wS);
  if (level0 === null) return null;
  addStep(steps, 'Level offset current - baseline at the start', level0, 'dB', `median of current - baseline over the first ${f1(win)} m from ${fm(from)} (launch level, port or connector cleanliness); removed before comparing`);
  let best: { i: number; s: number } | null = null;
  let dev: { i: number; v: number } | null = null;
  const stride = Math.max(1, Math.floor(wS / 8));
  const stepAt = (i: number) => {
    const L = med(i - gS - wS, i - gS), R = med(i + gS, i + gS + wS);
    return L !== null && R !== null ? L - R : null;
  };
  for (let i = gS + wS; i + gS + wS <= n; i += stride) {
    const s = stepAt(i);
    if (s !== null && (!best || s > best.s)) best = { i, s };
    const m = med(i - (wS >> 1), i + (wS >> 1));
    if (m !== null && (!dev || Math.abs(m - level0) > Math.abs(dev.v))) dev = { i, v: m - level0 };
  }
  if (best) {
    // refine at full resolution around the coarse best
    for (let i = Math.max(gS + wS, best.i - stride); i <= Math.min(n - gS - wS, best.i + stride); i++) {
      const s = stepAt(i);
      if (s !== null && s > best.s) best = { i, s };
    }
  }
  const xOf = (i: number) => rc.x0M + (k0 + i) * dx;
  const largestStep = best ? { xM: xOf(best.i), stepDb: best.s } : null;
  const largestDeviation = dev ? { xM: xOf(dev.i), diffDb: dev.v } : null;
  if (largestStep) addStep(steps, 'Largest step in the difference', largestStep.stepDb, 'dB', `at ${fm(largestStep.xM)}: median(current - baseline) over ${f1(win)} m before it minus the same after it (skipping ${f1(gap)} m either side); positive = the current shot loses that much more light there`);
  if (largestDeviation) addStep(steps, 'Largest deviation from the start level', largestDeviation.diffDb, 'dB', `at ${fm(largestDeviation.xM)} (current - baseline - ${f2(level0)} dB)`);
  return { fromM: from, toM: to, windowM: win, gapM: gap, levelOffsetDb: level0, largestStep, largestDeviation, steps };
}
