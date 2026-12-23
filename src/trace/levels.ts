/**
 * Level estimates a real trace needs before the Backscatter engine can analyse it. All in display
 * dB (5 log10 of detected power) in the trace's own, arbitrary zero:
 *  - noise floor: RMS noise of the record after the fiber (the engine's floorDb)
 *  - detection noise: effective per-sample noise on the backscatter itself (the engine's noiseRmsDb)
 *  - clip level and the receiver's recovery tail after an overloading reflection (res.satLevelDb,
 *    rx.tauRecM, rx.kTail)
 *  - backscatter level after the front (res.bsLevelDb)
 */
import { lastRunFloor } from './last-run-floor.js';

const K = Math.LN10 / 5; // display dB -> ln(linear)
/** The engine's tolerated fit misfit (engine.js MISFIT_DB), added in quadrature to its dB noise. */
const MISFIT_DB = 0.006;
const lin = (db: number) => Math.exp(K * db);

function quantile(arr: number[], f: number): number {
  if (!arr.length) return Number.NaN;
  const k = Math.min(arr.length - 1, Math.max(0, Math.round(f * (arr.length - 1))));
  // (one order statistic: selected, the value a sort puts at k; sorted when a value is NaN)
  if (arr.some(Number.isNaN)) return arr.slice().sort((u, v) => u - v)[k];
  return kthSmallest(Float64Array.from(arr), k);
}

/**
 * The k-th smallest of a (0-based), reordering a: the value an ascending sort puts at k, for values that are not NaN.
 * Hoare's selection, linear on average; past 2 log2 n + 8 rounds (an input built against the pivot) the part still
 * open is sorted, so it is never quadratic.
 */
export function kthSmallest(a: Float32Array | Float64Array, k: number): number {
  let lo = 0, hi = a.length - 1, rounds = 0;
  const limit = 2 * Math.ceil(Math.log2(a.length + 1)) + 8;
  while (lo < hi) {
    if (++rounds > limit) return a.subarray(lo, hi + 1).sort()[k - lo];
    const pivot = a[(lo + hi) >> 1];
    let i = lo, j = hi;
    while (i <= j) {
      while (a[i] < pivot) i++;
      while (a[j] > pivot) j--;
      if (i <= j) { const t = a[i]; a[i] = a[j]; a[j] = t; i++; j--; }
    }
    if (k <= j) hi = j;
    else if (k >= i) lo = i;
    else return a[k];
  }
  return a[k];
}
/** Median of a[lo, hi); windows longer than 4096 samples are sampled at an even stride (bounded work). */
export function median(a: ArrayLike<number>, lo = 0, hi = a.length): number {
  const s: number[] = [];
  const i0 = Math.max(0, lo), i1 = Math.min(a.length, hi);
  const st = Math.max(1, Math.ceil((i1 - i0) / 4096));
  for (let i = i0; i < i1; i += st) s.push(a[i]);
  return quantile(s, 0.5);
}
function movingAvg(y: ArrayLike<number>, h: number): Float64Array {
  const n = y.length, S = new Float64Array(n + 1), out = new Float64Array(n);
  for (let k = 0; k < n; k++) S[k + 1] = S[k] + y[k];
  for (let k = 0; k < n; k++) { const a = Math.max(0, k - h), b = Math.min(n, k + h + 1); out[k] = (S[b] - S[a]) / (b - a); }
  return out;
}

/** Constant samples at the end of the record (padding by the unit or a re-save). */
export function paddingAtEnd(y: Float32Array): number {
  const n = y.length;
  let e = n;
  while (e > 1 && Math.abs(y[e - 1] - y[n - 1]) < 1e-6) e--;
  return n - e >= 16 ? n - e : 0;
}

/** The unit's display floor (a clipped zero), when many samples sit exactly on the minimum. */
export function floorClip(y: Float32Array): number | null {
  let vmin = Infinity;
  for (let i = 0; i < y.length; i++) if (y[i] < vmin) vmin = y[i];
  let c = 0;
  for (let i = 0; i < y.length; i++) if (y[i] <= vmin + 0.0015) c++;
  return c >= Math.max(5, 0.002 * y.length) ? vmin : null;
}

/** lastRun: read back from the end of the record (last-run-floor.ts), not by the percentile below. */
export interface FloorEstimate { floorDb: number; tailIsNoise: boolean; from: number; to: number; note: string | null; lastRun?: true }

/**
 * Noise floor: RMS (linear) of sub-windows of the record after the fiber, 25th percentile across
 * them. The low quantile skips a receiver recovery tail and ghost spikes in the noise; sub-windows
 * that are all at the display floor (receiver undershoot after a big reflection) are skipped.
 * On a record with too little floor for that (its range hardly longer than the fiber) the floor is read back from the end
 * of the record instead (last-run-floor.ts). dx: meters per sample. Padding is no measurement: neither a floor nor a clip level.
 */
export function estimateFloor(y: Float32Array, from: number, wS: number, pad: number, dx: number): FloorEstimate {
  const clipDb = floorClip(y.subarray(0, y.length - pad));
  const usual = floorByPercentile(y, from, wS, pad, clipDb);
  return lastRunFloor(y, wS, pad, dx, clipDb, usual.floorDb) ?? usual;
}

function floorByPercentile(y: Float32Array, from: number, wS: number, pad: number, clipDb: number | null): FloorEstimate {
  const n = y.length - pad;
  let a = Math.max(0, Math.min(from, n - 64));
  if (n - a < 64) a = Math.max(0, n - 64);
  const full = Math.max(32, Math.min(256, Math.ceil(4 * wS)));
  // (less left after the fiber than one window, some of it at the unit's clip level: measured in the shortest windows, so
  // the low quantile still skips an end reflection in the first of them. The clip level itself is no floor while the noise
  // stands over it: 7 dB too low, and noise reads as light. Nor is this floor under it: the trace never shows less)
  const short = n - a < full && clipDb !== null, L = short ? 32 : full;
  const rms: number[] = [];
  const sds: number[] = [];
  for (let s = a; s + L <= n; s += L) {
    let p2 = 0, cnt = 0, clip = 0, sy = 0, syy = 0;
    for (let i = s; i < s + L; i++) {
      const v = y[i];
      if (clipDb !== null && v <= clipDb + 0.0015) clip++;
      else p2 += lin(2 * v);
      sy += v; syy += v * v; cnt++;
    }
    if (clip === cnt) continue;
    rms.push(0.5 * Math.log(p2 / cnt) / K);
    sds.push(Math.sqrt(Math.max(0, syy / cnt - (sy / cnt) ** 2)));
  }
  if (!rms.length) {
    const v = clipDb ?? median(y, a, n);
    return { floorDb: v, tailIsNoise: false, from: a, to: n, note: 'no usable noise region after the fiber' };
  }
  const floorDb = short ? Math.max(quantile(rms, 0.25), clipDb!) : quantile(rms, 0.25);
  // noise looks like noise: a wide dB spread (a smooth line is still backscatter)
  const tailIsNoise = quantile(sds, 0.5) > 0.5 || clipDb !== null;
  return { floorDb, tailIsNoise, from: a, to: n, note: tailIsNoise ? null : 'the trace does not reach the noise floor before the end of the record' };
}

export interface DetectionNoise { noiseRmsDb: number; misfitDb: number; decim: number; windows: number; rho: number; spreadDb: number }

/**
 * Effective noise for the engine's detection statistics, measured on the backscatter at the engine's
 * own analysis resolution (it block-averages oversampled traces by D = floor(W / 8 dx) when
 * W > 12 dx). The engine models the dB spread of a sample at level L as
 *     sd(L)^2 = dbSpread(r)^2 + misfit^2,   r = 10^((L - N) / 5)
 * (N: RMS additive noise, 5 log10 linear; misfit: level-independent spread, 0.006 dB by default).
 * Real units show both terms (detector noise; fading, ripple, quantization), so both are fitted.
 *
 * Real OTDR noise is band-limited by the receiver, so neighbouring samples are correlated while the
 * engine's statistics assume independent samples: each window's residual spread is raised by
 * sqrt((1 + rho) / (1 - rho)) (lag-1 autocorrelation rho; the variance factor for means and slopes
 * of an AR(1) series), so the engine's standard errors come out right. The fit is a 70th-percentile
 * (quantile) fit over the windows in log spread: windows holding events sit above it, and a model
 * that runs below the real spread would make false events.
 */
export function estimateDetectionNoise(y: Float32Array, wS: number, floorDb: number, end: number, dbSpread: (r: number) => number, avoid: number[] = []): DetectionNoise | null {
  const nAll = Math.min(y.length, Math.max(0, Math.floor(end)));
  const D = wS > 12 ? Math.floor(wS / 8) : 1;
  const n2 = Math.floor(nAll / D);
  if (n2 < 48) return null;
  const yd = new Float64Array(n2);
  for (let i = 0; i < n2; i++) {
    let acc = 0;
    for (let j = i * D; j < i * D + D; j++) acc += lin(y[j]);
    yd[i] = Math.log(acc / D) / K;
  }
  const w2 = wS / D;
  const Lw = Math.max(24, Math.ceil(4 * w2));
  const lv: number[] = [], lsd: number[] = [], rhos: number[] = [];
  const res = new Float64Array(Lw);
  // windows over known events (the OTDR's own table) measure the event, not the noise; with a long
  // pulse on a short record that is most windows, so they are skipped (unless too few are left)
  // (sorted: one binary search per window)
  const av = avoid.filter((k) => Number.isFinite(k)).map((k) => k / D).sort((p, q) => p - q);
  const hit = (a: number) => {
    let lo = 0, hi = av.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (av[mid] + 3 * w2 + 8 <= a) lo = mid + 1; else hi = mid; }
    return lo < av.length && a + Lw > av[lo] - 2 * w2 - 4;
  };
  let nFree = 0;
  for (let a = Math.ceil(3 * w2) + 8; a + Lw <= n2; a += Lw >> 1) if (!hit(a)) nFree++;
  const useAvoid = nFree >= 8;
  for (let a = Math.ceil(3 * w2) + 8; a + Lw <= n2; a += Lw >> 1) {
    if (useAvoid && hit(a)) continue;
    let sx = 0, sy = 0, sxx = 0, sxy = 0;
    for (let i = 0; i < Lw; i++) { const v = yd[a + i]; sx += i; sy += v; sxx += i * i; sxy += i * v; }
    const b = (Lw * sxy - sx * sy) / (Lw * sxx - sx * sx), c = (sy - b * sx) / Lw;
    const level = sy / Lw;
    if (!(level >= floorDb + 1)) continue;
    let v2 = 0, c1 = 0;
    for (let i = 0; i < Lw; i++) { res[i] = yd[a + i] - (c + b * i); v2 += res[i] * res[i]; }
    for (let i = 0; i + 1 < Lw; i++) c1 += res[i] * res[i + 1];
    const v = v2 / (Lw - 2);
    if (!(v > 0)) continue;
    const rho = Math.max(0, Math.min(0.95, c1 / (Lw - 1) / (v2 / Lw)));
    const sdE = Math.sqrt(v) * Math.sqrt((1 + rho) / (1 - rho));
    if (!(sdE < 1.5)) continue; // noise-like: says nothing about either term
    lv.push(level); lsd.push(Math.log(Math.max(sdE, 1e-4))); rhos.push(rho);
  }
  if (lv.length < 8) return null;
  // the fit costs grid x windows: an even subsample of at most 2000 windows is as good
  if (lv.length > 2000) {
    const st = lv.length / 2000, l2: number[] = [], s2: number[] = [];
    for (let i = 0; i < 2000; i++) { const j = Math.floor(i * st); l2.push(lv[j]); s2.push(lsd[j]); }
    lv.length = 0; lsd.length = 0; lv.push(...l2); lsd.push(...s2);
  }
  const W = lv.length;
  // dbSpread over (L - N) on a 0.05 dB grid
  const T0 = -12, TS = 0.05, TN = Math.ceil((80 - T0) / TS) + 1;
  const tab = new Float64Array(TN);
  for (let i = 0; i < TN; i++) tab[i] = dbSpread(Math.exp(K * (T0 + i * TS)));
  const sdAt = (d: number) => { const u = (d - T0) / TS; if (u <= 0) return tab[0]; if (u >= TN - 1) return 2.1715 * Math.exp(-K * d); const i = Math.trunc(u) || 0; return tab[i] + (u - i) * (tab[i + 1] - tab[i]); };
  let lmin = Infinity, lmax = -Infinity;
  for (const l of lv) { if (l < lmin) lmin = l; if (l > lmax) lmax = l; }
  const ms: number[] = [];
  for (let t = 0; t <= 24; t++) ms.push(MISFIT_DB * Math.pow(0.1 / MISFIT_DB, t / 24));
  const TAU = 0.7;
  let best = { loss: Infinity, N: floorDb, m: MISFIT_DB };
  const scan = (N0: number, N1: number, step: number, mList: number[]) => {
    for (let N = N0; N <= N1 + 1e-9; N += step) {
      for (const m of mList) {
        const m2 = m * m;
        let loss = 0;
        for (let i = 0; i < W; i++) {
          const s0 = sdAt(lv[i] - N);
          const u = lsd[i] - 0.5 * Math.log(s0 * s0 + m2);
          loss += u >= 0 ? TAU * u : (TAU - 1) * u;
        }
        if (loss < best.loss) best = { loss, N, m };
      }
    }
  };
  // additive noise only (the engine's default misfit) ...
  scan(Math.min(floorDb, lmin) - 40, lmax, 0.5, [MISFIT_DB]);
  scan(best.N - 0.75, best.N + 0.75, 0.05, [MISFIT_DB]);
  // ... and the level-independent term only where the levels can tell the two apart (the engine
  // uses the misfit in its fit-quality tests, not in its step errors, so it must not soak up noise)
  const span = quantile(lv, 0.95) - quantile(lv, 0.05);
  if (span >= 8) {
    const one = best;
    best = { loss: Infinity, N: one.N, m: MISFIT_DB };
    scan(Math.min(floorDb, lmin) - 40, lmax, 0.5, ms);
    const mFine: number[] = [];
    for (let t = -3; t <= 3; t++) mFine.push(Math.max(MISFIT_DB, best.m * Math.pow(0.1 / MISFIT_DB, t / 96)));
    scan(best.N - 0.75, best.N + 0.75, 0.05, mFine);
    if (!(best.loss < 0.85 * one.loss)) best = one;
  }
  const q = (arr: number[], f: number) => quantile(arr, f);
  const resid = lsd.map((l, i) => l - 0.5 * Math.log(sdAt(lv[i] - best.N) ** 2 + best.m ** 2));
  // the floor is the same additive noise, measured independently: correlation raises the effective
  // noise by up to 4 dB (rho 0.95) and a half-wave display lowers the floor's RMS by 1.5 dB
  best.N = Math.max(floorDb - 2 - 2.5 * Math.log10(D), Math.min(floorDb + 8 - 2.5 * Math.log10(D), best.N));
  return { noiseRmsDb: best.N + 2.5 * Math.log10(D), misfitDb: best.m, decim: D, windows: W, rho: q(rhos, 0.5), spreadDb: (q(resid, 0.75) - q(resid, 0.25)) * 4.343 };
}

export interface SatEstimate { satLevelDb: number; clipped: boolean; plateau: number }

/**
 * Clip level from the data: a flat top at the global maximum wider than the pulse (a rect pulse
 * on a fast receiver draws a flat top about one pulse width wide on its own).
 */
export function estimateSaturation(y: Float32Array, wS: number): SatEstimate {
  let vmax = -Infinity;
  for (let i = 0; i < y.length; i++) if (y[i] > vmax) vmax = y[i];
  let run = 0, best = 0;
  for (let i = 0; i < y.length; i++) {
    if (y[i] >= vmax - 0.003) { run++; if (run > best) best = run; } else run = 0;
  }
  if (best >= Math.max(3, Math.ceil(1.5 * wS))) return { satLevelDb: vmax, clipped: true, plateau: best };
  return { satLevelDb: vmax + 1.0, clipped: false, plateau: best };
}

export interface TailEstimate { peakIdx: number; peakDb: number; heightDb: number; tauM: number; ampDb: number; lenM: number }

/**
 * Receiver recovery tail after a strong reflection with no backscatter behind it (the end, or the
 * last reflector before the noise): an overloaded receiver decays slowly toward the noise instead of
 * dropping into it once the pulse has passed. Fits exp(-x / tau) (a straight line in dB) to the slow
 * part of the decay, 10 dB to 2 dB over the floor, which sets how long the tail lasts; the fast part
 * right after the peak is inside the reflection's own dead zone anyway. Returns null when the trace
 * drops into the noise within a few pulse widths (no tail), or when there is no real reflection.
 */
export function estimateEndTail(y: Float32Array, dx: number, wS: number, tauS: number, kEv: number, floorDb: number): TailEstimate | null {
  const n = y.length;
  const k0 = Math.max(0, Math.floor(kEv) - 3), k1 = Math.min(n - 1, Math.ceil(kEv + 2 * wS + 6));
  if (k1 <= k0) return null;
  let p = k0;
  for (let k = k0; k <= k1; k++) if (y[k] > y[p]) p = k;
  // a real reflection: well above the level just before it
  const m = Math.max(8, Math.ceil(2 * wS));
  const before = median(y, Math.max(0, k0 - 2 - m), Math.max(0, k0 - 2));
  const heightDb = Number.isFinite(before) ? y[p] - before : y[p] - floorDb;
  if (!(heightDb >= 6)) return null;
  const ys = movingAvg(y, Math.max(2, Math.round(wS / 4)));
  const start = Math.min(n - 1, p + Math.ceil(1.5 * wS + 3 * tauS) + 4);
  if (!(ys[start] > floorDb + 4)) return null;
  let kEnd = -1, kHi = -1, kLo = -1;
  for (let k = start; k < n; k++) {
    if (kHi < 0 && ys[k] < floorDb + 10) kHi = k;
    if (kLo < 0 && ys[k] < floorDb + 2) kLo = k;
    if (ys[k] < floorDb + 3 && kEnd < 0) kEnd = k;
    if (kLo >= 0 && kEnd >= 0) break;
  }
  if (kEnd < 0) kEnd = n - 1;
  if (kLo < 0) kLo = kEnd;
  if (kHi < 0 || kHi < start) kHi = start;
  const lenS = kEnd - p;
  if (lenS * dx < Math.max(10 * wS * dx, 30) || kLo - kHi < 8) return null;
  let sx = 0, sy = 0, sxx = 0, sxy = 0, N = 0;
  for (let k = kHi; k < kLo; k++) { const t = k - p; sx += t; sy += ys[k]; sxx += t * t; sxy += t * ys[k]; N++; }
  const b = (N * sxy - sx * sy) / (N * sxx - sx * sx);
  const a = (sy - b * sx) / N;
  // a tail decays much faster than any fiber (> 3 dB/km) and falls at least 6 dB to the noise;
  // backscatter after a mid-fiber reflection is neither
  if (!(b < 0) || (-b / dx) * 1000 < 3 || ys[start] - ys[kLo] < 6) return null;
  const tauM = (2.1715 / -b) * dx;
  if (!(a <= y[p]) || !Number.isFinite(tauM)) return null;
  return { peakIdx: p, peakDb: y[p], heightDb, tauM, ampDb: a, lenM: lenS * dx };
}

/** Backscatter level just past the front reflection (median of a window after its dead zone). */
export function estimateBackscatterStart(y: Float32Array, wS: number, tauS: number): number {
  const n = y.length;
  let p0 = 0;
  const lim = Math.min(n, Math.ceil(3 * wS) + 10);
  for (let k = 0; k < lim; k++) if (y[k] > y[p0]) p0 = k;
  const s = Math.min(n - 8, p0 + Math.ceil(1.5 * wS + 3 * tauS + 3));
  const m = median(y, s, s + Math.max(16, Math.ceil(4 * wS)));
  return Number.isFinite(m) ? m : y[Math.min(n - 1, s)];
}
