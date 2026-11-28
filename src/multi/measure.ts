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
  /** samples per block when the window was too long to use as it is (DIFFERENCE_LIMITS); absent otherwise */
  blockSamples?: number;
  /** the window in samples of the trace (4 W / spacing) */
  windowSamples?: number;
  /** the window in the elements the work ran on (samples, or blocks when `blockSamples` is set): never more than DIFFERENCE_LIMITS.maxWindowSamples */
  workWindow?: number;
}

/**
 * Rearrange a[lo..hi] in place so that a[k] is the k-th smallest (quickselect, median-of-three pivot,
 * expected linear). An adversarial order can make every partition peel off a few elements, so after
 * 2 log2(n) + 8 partitions the rest is sorted instead (worst case n log n, never quadratic). Returns the
 * number of partitions made (for tests). NaN is not expected: traceDifference only keeps finite samples.
 */
export function selectK(a: Float64Array, k: number, lo: number, hi: number): number {
  let left = 2 * Math.ceil(Math.log2(hi - lo + 2)) + 8, made = 0;
  while (hi > lo) {
    if (left-- <= 0) { a.subarray(lo, hi + 1).sort(); return made; }
    made++;
    const mid = (lo + hi) >> 1;
    if (a[mid] < a[lo]) { const t = a[mid]; a[mid] = a[lo]; a[lo] = t; }
    if (a[hi] < a[lo]) { const t = a[hi]; a[hi] = a[lo]; a[lo] = t; }
    if (a[hi] < a[mid]) { const t = a[hi]; a[hi] = a[mid]; a[mid] = t; }
    const pv = a[mid];
    let i = lo, j = hi;
    while (i <= j) {
      while (a[i] < pv) i++;
      while (a[j] > pv) j--;
      if (i <= j) { const t = a[i]; a[i] = a[j]; a[j] = t; i++; j--; }
    }
    if (k <= j) hi = j;
    else if (k >= i) lo = i;
    else return made;
  }
  return made;
}
/** Median of buf[0..n) (the buffer is reordered). The same value as sorting a copy, in linear time. */
export function medianOf(buf: Float64Array, n: number): number {
  const m = n >> 1;
  selectK(buf, m, 0, n - 1);
  if (n % 2) return buf[m];
  let lo = buf[0];
  for (let i = 1; i < m; i++) if (buf[i] > lo) lo = buf[i];
  return (lo + buf[m]) / 2;
}

/**
 * Work limit of traceDifference, in samples. The step statistic compares the medians of two windows of
 * wS = 4 W / spacing samples at every refinement position, so the work grows with wS squared (about
 * wS^2 / 2 sample reads per median pass, the median being a linear-time selection). A window of at most
 * `maxWindowSamples` (8,192) samples, up to 2,048 samples per pulse width, is used as it is: the result is
 * identical to the sort-based version it replaced (checked on 1,043 pairs). A longer one is first reduced
 * to the median of each block of `ceil(wS / 8,192)` samples, so the work is that of 8,192 blocks whatever
 * the spacing (two 0.5 MB files at 10,000 samples per pulse width took 43 s, now 0.1 s).
 *
 * Where the reduction applies: 20 us at 0.5 m is 4,084 samples per pulse width, so a real long-range
 * shot can reach it (block factor 1 up to 2,048, then 2 up to 4,096, 3 up to 6,144, and so on).
 * What it costs (measured, reviewer and here): the size of the step is identical; the reported
 * position can move, 0.3 to 0.5 m at a block factor of 2 and 18 m at 3 on the test files. The statistic is
 * flat while the step is inside the gap or the outer half of a window (about 3 pulse widths either way),
 * so the position is the highest point of a plateau, which noise decides; the blocks change which point
 * that is. A block median of a few samples is also a little less robust to one outlier sample than the
 * median of the whole window, which still rejects blocks of outliers.
 */
export const DIFFERENCE_LIMITS = Object.freeze({ maxWindowSamples: 8192 });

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
    const di = yc - yb;
    if (!Number.isFinite(di)) continue; // the medians below assume finite values (the file's samples always are)
    d[i] = di;
    ok[i] = 1;
  }
  const win = Math.max(4 * W, 16 * dx), gap = W + 2 * dx;
  // a window of more than DIFFERENCE_LIMITS.maxWindowSamples samples: work on block medians (see the limit)
  const wFull = Math.max(8, Math.round(win / dx));
  const f = Math.max(1, Math.ceil(wFull / DIFFERENCE_LIMITS.maxWindowSamples));
  let nn = n;
  let dv = d, okv = ok;
  if (f > 1) {
    nn = Math.floor(n / f);
    dv = new Float64Array(nn);
    okv = new Uint8Array(nn);
    const bb = new Float64Array(f);
    for (let b = 0; b < nn; b++) {
      let m = 0;
      for (let i = b * f; i < (b + 1) * f; i++) if (ok[i]) bb[m++] = d[i];
      if (m >= (f + 1) >> 1) { dv[b] = medianOf(bb, m); okv[b] = 1; }
    }
  }
  const dxe = dx * f;
  const wS = Math.max(8, Math.round(win / dxe)), gS = Math.max(1, Math.round(gap / dxe));
  const buf = new Float64Array(wS);
  const med = (a: number, b: number): number | null => {
    let m = 0;
    for (let i = Math.max(0, a); i < Math.min(nn, b); i++) if (okv[i]) buf[m++] = dv[i];
    return m >= Math.max(4, wS >> 1) ? medianOf(buf, m) : null;
  };
  const level0 = med(0, wS);
  if (level0 === null) return null;
  addStep(steps, 'Level offset current - baseline at the start', level0, 'dB', `median of current - baseline over the first ${fm(win)} from ${fm(from)} (launch level, port or connector cleanliness); removed before comparing`);
  let best: { i: number; s: number } | null = null;
  let dev: { i: number; v: number } | null = null;
  const stride = Math.max(1, Math.floor(wS / 8));
  const stepAt = (i: number) => {
    const L = med(i - gS - wS, i - gS), R = med(i + gS, i + gS + wS);
    return L !== null && R !== null ? L - R : null;
  };
  for (let i = gS + wS; i + gS + wS <= nn; i += stride) {
    const s = stepAt(i);
    if (s !== null && (!best || s > best.s)) best = { i, s };
    const m = med(i - (wS >> 1), i + (wS >> 1));
    if (m !== null && (!dev || Math.abs(m - level0) > Math.abs(dev.v))) dev = { i, v: m - level0 };
  }
  if (best) {
    // refine at full resolution around the coarse best
    for (let i = Math.max(gS + wS, best.i - stride); i <= Math.min(nn - gS - wS, best.i + stride); i++) {
      const s = stepAt(i);
      if (s !== null && s > best.s) best = { i, s };
    }
  }
  // (a block's position is its middle sample)
  const xOf = (i: number) => rc.x0M + (k0 + i * f + (f - 1) / 2) * dx;
  const largestStep = best ? { xM: xOf(best.i), stepDb: best.s } : null;
  const largestDeviation = dev ? { xM: xOf(dev.i), diffDb: dev.v } : null;
  if (f > 1) addStep(steps, 'Samples per block', f, 'samples', `the window is ${wFull} samples (${f2(W / dx)} samples per pulse width), above ${DIFFERENCE_LIMITS.maxWindowSamples}: the difference is reduced to the median of each ${f} samples (${fm(f * dx)}) before the windows are compared, to bound the work. The size of the step is not affected; its position is found on blocks, within the flat top of the statistic (about 3 pulse widths either way) as before.`);
  if (largestStep) addStep(steps, 'Largest step in the difference', largestStep.stepDb, 'dB', `at ${fm(largestStep.xM)}: median(current - baseline) over ${fm(win)} before it minus the same after it (skipping ${fm(gap)} either side); positive = the current shot loses that much more light there`);
  if (largestDeviation) addStep(steps, 'Largest deviation from the start level', largestDeviation.diffDb, 'dB', `at ${fm(largestDeviation.xM)} (current - baseline - ${f2(level0)} dB)`);
  return { fromM: from, toM: to, windowM: win, gapM: gap, levelOffsetDb: level0, largestStep, largestDeviation, steps, ...(f > 1 ? { blockSamples: f } : {}), windowSamples: wFull, workWindow: wS };
}
