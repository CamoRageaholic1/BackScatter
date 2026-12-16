/**
 * Least-squares (LSA) primitives for the cursor tools in measure.ts, on sample indices of a trace in
 * display dB. No randomness. The only state is the work meter below: every primitive charges what it
 * is about to do, so the cursor tools' cost is bounded by counting, not by listing the slow paths.
 *
 * A fit over samples a..b (inclusive) is y = mean + slope (k - kc), kc = (a + b) / 2. The noise
 * behind its standard errors is the residual rms, raised by sqrt((1 + rho) / (1 - rho)) for the lag-1
 * autocorrelation rho of the residuals: real OTDR noise is band-limited, so neighbouring samples are
 * correlated, and that factor is the variance factor for means and slopes of an AR(1) series (the
 * same correction src/trace/levels.ts applies for the engine).
 */
import { median } from '../trace/levels.js';

// ───────────────────────────── the work meter

/**
 * Work counted in "units", about one nanosecond of main-thread time on a laptop of 2024 (measured on
 * the reviewer's inputs: 520 M units took 0.5 s; the weights below are a little high on windows over
 * 4,096 samples, never low). Every
 * primitive here, and every loop in measure.ts that scales with a window or a search length, charges
 * its cost to this one counter BEFORE it runs. A search walk stops (with a warning in the result) as
 * soon as `units` passes `limit`; a measurement that starts past the limit is refused. The limit is
 * set per request in measure.ts (`withWorkBudget`); outside a scope it is infinite.
 */
export const meter = { units: 0, limit: Infinity, stops: 0 };
export function charge(units: number): void { meter.units += units; }
export function overBudget(): boolean { return meter.units > meter.limit; }
/** Cost of sorting m numbers (the `median` / `quantile` helpers sort a copy): measured at about 12 ns per m log2 m. */
export function sortCost(m: number): number { return 12 * m * Math.log2(m + 2); }
/** The median helpers read at most 4096 values (they stride over longer ranges). */
export const medianCost = (m: number): number => sortCost(Math.min(m, 4096)) + 2 * m;
export const COST_FIT = 4, COST_STEP = 45, COST_SPIKE_PASS = 10;
export const robustCost = (n: number): number => COST_FIT * n + 12 * n + 2 * medianCost(n);
export const stepCost = (n: number): number => COST_STEP * n;
export function spikeCost(n: number, block: number): number {
  const B = Math.max(16, Math.min(n, Math.ceil(block)));
  return COST_SPIKE_PASS * n + Math.ceil(n / B) * (2 * sortCost(Math.min(3 * B, 4096)) + 30 * B);
}

export interface Fit {
  /** first and last sample (inclusive) */
  a: number; b: number;
  n: number;
  /** centre sample index */
  kc: number;
  /** fitted level at kc (= mean of the samples), display dB */
  mean: number;
  /** display dB per sample (negative = the trace falls away from the OTDR) */
  slope: number;
  /** sum of (k - kc)^2 */
  sxx: number;
  /** residual rms, sqrt(SSE / (n - 2)) */
  rms: number;
  /** lag-1 autocorrelation of the residuals, clamped to [0, 0.95] */
  rho: number;
  /** sqrt((1 + rho) / (1 - rho)) */
  infl: number;
}

/** LSA line over samples a..b (inclusive, clipped to the array). Null with fewer than 2 samples. */
export function fitLine(y: ArrayLike<number>, a0: number, b0: number): Fit | null {
  const a = Math.max(0, Math.ceil(a0)), b = Math.min(y.length - 1, Math.floor(b0));
  const n = b - a + 1;
  if (n < 2) return null;
  charge(COST_FIT * n);
  const kc = (a + b) / 2;
  let sy = 0;
  for (let k = a; k <= b; k++) sy += y[k];
  const mean = sy / n;
  const sxx = (n * (n * n - 1)) / 12;
  let sxy = 0;
  for (let k = a; k <= b; k++) sxy += (k - kc) * (y[k] - mean);
  const slope = sxy / sxx;
  let sse = 0, c1 = 0, prev = 0;
  for (let k = a; k <= b; k++) {
    const r = y[k] - (mean + slope * (k - kc));
    sse += r * r;
    if (k > a) c1 += prev * r;
    prev = r;
  }
  const rms = n > 2 ? Math.sqrt(sse / (n - 2)) : 0;
  const rho = sse > 0 && n > 3 ? Math.max(0, Math.min(0.95, c1 / sse)) : 0;
  return { a, b, n, kc, mean, slope, sxx, rms, rho, infl: Math.sqrt((1 + rho) / (1 - rho)) };
}

/**
 * LSA line over a..b after one trimming pass: fit, drop the samples more than 3 robust sigmas
 * (1.4826 x MAD of the residuals) from the median residual, fit the rest. An event inside the window
 * (a reflection, the rising edge of the next one) no longer tilts the line it is measured against.
 * Standard errors and n are those of the kept samples; a and b stay the window's.
 */
export function fitLineRobust(y: ArrayLike<number>, a0: number, b0: number): Fit | null {
  const f = fitLine(y, a0, b0);
  if (!f || f.n < 8) return f;
  charge(robustCost(f.n) - COST_FIT * f.n);
  const r = new Float64Array(f.n);
  for (let k = f.a; k <= f.b; k++) r[k - f.a] = y[k] - fitValue(f, k);
  const med = median(r);
  const dev = new Float64Array(f.n);
  for (let i = 0; i < f.n; i++) dev[i] = Math.abs(r[i] - med);
  const lim = 3 * 1.4826 * median(dev);
  if (!(lim > 0)) return f;
  let n = 0, sk = 0, sy = 0;
  for (let k = f.a; k <= f.b; k++) if (Math.abs(r[k - f.a] - med) <= lim) { n++; sk += k; sy += y[k]; }
  if (n < Math.max(6, f.n / 2) || n === f.n) return f;
  const kc = sk / n, mean = sy / n;
  let sxx = 0, sxy = 0;
  for (let k = f.a; k <= f.b; k++) if (Math.abs(r[k - f.a] - med) <= lim) { sxx += (k - kc) ** 2; sxy += (k - kc) * (y[k] - mean); }
  const slope = sxy / sxx;
  let sse = 0;
  for (let k = f.a; k <= f.b; k++) if (Math.abs(r[k - f.a] - med) <= lim) sse += (y[k] - mean - slope * (k - kc)) ** 2;
  return { a: f.a, b: f.b, n, kc, mean, slope, sxx, rms: Math.sqrt(sse / Math.max(1, n - 2)), rho: f.rho, infl: f.infl };
}

export function fitValue(f: Fit, k: number): number {
  return f.mean + f.slope * (k - f.kc);
}
/** Standard error (dB) of the fitted value at sample k (extrapolated when k is outside the window). */
export function fitValueSe(f: Fit, k: number): number {
  return f.rms * f.infl * Math.sqrt(1 / f.n + (k - f.kc) ** 2 / f.sxx);
}
/** Standard error of the slope, dB per sample. */
export function fitSlopeSe(f: Fit): number {
  return (f.rms * f.infl) / Math.sqrt(f.sxx);
}

export interface Spike { k: number; heightDb: number; start: number; end: number }

/**
 * Largest short positive excursion (a reflective spike) in a..b over the LSA line f: a run of at least
 * two consecutive samples whose residual, less the local median residual, exceeds
 * max(kSigma x local sigma, minDb). "Local" is per block of `block` samples, because the noise in dB
 * grows along the fiber as the backscatter falls: the median residual over the block and its two
 * neighbours (so a step elsewhere in the window does not count) and sigma = 1.4826 x the median
 * absolute deviation from it (robust to a spike that fills less than half of the three blocks, and the
 * marginal noise even when neighbouring samples are correlated, as on real units). Runs longer than maxRun samples are a step or a bend, not a spike
 * (findStep looks for those). `isSat(k)` marks clipped samples, which always count.
 */
export function findSpike(y: ArrayLike<number>, a: number, b: number, f: Fit, kSigma: number, minDb: number, maxRun: number, isSat: (k: number) => boolean, block = 64): Spike | null {
  const n = b - a + 1;
  if (n < 4) return null;
  charge(spikeCost(n, block));
  const r = new Float64Array(n);
  for (let k = a; k <= b; k++) r[k - a] = y[k] - fitValue(f, k);
  const B = Math.max(16, Math.min(n, Math.ceil(block)));
  const nb = Math.ceil(n / B);
  const med = new Float64Array(nb), thr = new Float64Array(nb);
  for (let j = 0; j < nb; j++) {
    // statistics over the block and its two neighbours: a reflection with its recovery tail can fill
    // most of one block, never most of three
    const p0 = Math.max(0, (j - 1) * B), q = Math.min(n, (j + 2) * B);
    med[j] = median(r, p0, q);
    const d: number[] = [];
    for (let i = p0; i < q; i++) d.push(Math.abs(r[i] - med[j]));
    const sigma = d.length ? 1.4826 * median(d) : 0;
    thr[j] = Math.max(kSigma * sigma, minDb);
  }
  const over = (i: number) => r[i] - med[Math.floor(i / B)] > thr[Math.floor(i / B)];
  // a spike comes back down: the levels just before and just after the run agree to within half its
  // height (a step, e.g. a splice, leaves them apart by the whole step)
  const m = Math.max(4, Math.ceil(maxRun / 6));
  const lvl = (p: number, q: number) => (q > p ? median(r, Math.max(0, p), Math.min(n, q)) : Number.NaN);
  let best: Spike | null = null;
  let i = 0;
  while (i < n) {
    if (over(i) || isSat(a + i)) {
      let j = i, top = i, sat = false;
      while (j < n && (over(j) || isSat(a + j))) { if (r[j] > r[top]) top = j; if (isSat(a + j)) sat = true; j++; }
      const len = j - i;
      if ((len >= 2 || sat) && (len <= maxRun || sat)) {
        if (meter.units > meter.limit) { meter.stops++; break; } // out of work budget: the best candidate so far
        charge(2 * medianCost(m)); // the two levels around a candidate run
        const pre = i - 1 >= 0 ? lvl(i - m, i) : Number.NaN, post = j + 2 < n ? lvl(j + 2, j + 2 + m) : Number.NaN;
        const base = Number.isFinite(pre) && Number.isFinite(post) ? Math.max(pre, post) : Number.isFinite(pre) ? pre : Number.isFinite(post) ? post : med[Math.floor(top / B)];
        const lowest = Number.isFinite(pre) && Number.isFinite(post) ? Math.min(pre, post) : base;
        const h = r[top] - base;
        const comesBack = !(Number.isFinite(pre) && Number.isFinite(post)) || Math.abs(post - pre) < 0.5 * (r[top] - lowest);
        const hs = sat ? r[top] - med[Math.floor(top / B)] : h;
        if ((sat ? hs > minDb : comesBack && h > thr[Math.floor(top / B)]) && (!best || hs > best.heightDb)) best = { k: a + top, heightDb: hs, start: a + i, end: a + j - 1 };
      }
      i = j;
    } else i++;
  }
  return best;
}

export interface Step { k: number; stepDb: number; t: number; seDb: number }

/**
 * Best step in a..b: for every split point, one LSA line on each side (each with its own slope, so a
 * change of slope is not a step), both evaluated at the split; the split with the largest
 * (difference)^2 / variance factor wins. Returns the difference (left minus right: positive = a loss),
 * its standard error from the two-line residuals (with the correlation factor) and t = step / se.
 * Each side keeps at least minSeg samples. Prefix sums: linear in the window length.
 */
export function findStep(y: ArrayLike<number>, a0: number, b0: number, minSeg: number): Step | null {
  const a = Math.max(0, Math.ceil(a0)), b = Math.min(y.length - 1, Math.floor(b0));
  const N = b - a + 1;
  const m = Math.max(3, Math.ceil(minSeg));
  if (N < 2 * m + 1) return null;
  charge(stepCost(N));
  const ref = y[a];
  const S = new Float64Array(N + 1), St = new Float64Array(N + 1), Stt = new Float64Array(N + 1), Sv = new Float64Array(N + 1), Stv = new Float64Array(N + 1), Svv = new Float64Array(N + 1);
  for (let i = 0; i < N; i++) {
    const v = y[a + i] - ref;
    S[i + 1] = S[i] + 1; St[i + 1] = St[i] + i; Stt[i + 1] = Stt[i] + i * i;
    Sv[i + 1] = Sv[i] + v; Stv[i + 1] = Stv[i] + i * v; Svv[i + 1] = Svv[i] + v * v;
  }
  const seg = (p: number, q: number) => { // samples p..q-1 (local)
    const n = q - p, sx = St[q] - St[p], sy = Sv[q] - Sv[p];
    const sxx = Stt[q] - Stt[p] - (sx * sx) / n, sxy = Stv[q] - Stv[p] - (sx * sy) / n, syy = Svv[q] - Svv[p] - (sy * sy) / n;
    const s = sxy / sxx;
    return { n, tb: sx / n, yb: sy / n, sxx, s, sse: Math.max(0, syy - s * sxy) };
  };
  let best: { j: number; d: number; v: number; sse: number } | null = null;
  let bestScore = -1;
  for (let j = m; j <= N - m; j++) {
    const L = seg(0, j), R = seg(j, N);
    const ts = j - 0.5;
    const d = (L.yb + L.s * (ts - L.tb)) - (R.yb + R.s * (ts - R.tb));
    const v = 1 / L.n + (ts - L.tb) ** 2 / L.sxx + 1 / R.n + (ts - R.tb) ** 2 / R.sxx;
    const score = (d * d) / v;
    if (score > bestScore) { bestScore = score; best = { j, d, v, sse: L.sse + R.sse }; }
  }
  if (!best) return null;
  // residual correlation of the two-line model at the chosen split
  const L = seg(0, best.j), R = seg(best.j, N);
  let c1 = 0, sse = 0, prev = 0;
  for (let i = 0; i < N; i++) {
    const g = i < best.j ? L : R;
    const r = y[a + i] - ref - (g.yb + g.s * (i - g.tb));
    sse += r * r;
    if (i > 0) c1 += prev * r;
    prev = r;
  }
  const rho = sse > 0 ? Math.max(0, Math.min(0.95, c1 / sse)) : 0;
  const sigma = Math.sqrt(best.sse / Math.max(1, N - 4)) * Math.sqrt((1 + rho) / (1 - rho));
  const se = sigma * Math.sqrt(best.v);
  return { k: a + best.j - 0.5, stepDb: best.d, t: se > 0 ? best.d / se : (best.d !== 0 ? Infinity : 0), seDb: se };
}
