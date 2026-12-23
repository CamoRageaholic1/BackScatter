/**
 * Where the light is last seen on a trace the analysis finds no end on: the last fall in the samples after which the
 * trace stays down to the end of the record. A healthy fiber's fall is at its far end, a broken fiber's at the break, and
 * a record lit to its last sample has none. It is a proof of light up to the fall and of nothing past it, and it is read
 * on medians, so a reflection, a noise peak or constant padding is neither light nor a fall.
 */
import { slidingWindow } from './sliding-window.js';

export interface FallSamples {
  /** the level samples (dB), padding included */
  trace: ArrayLike<number>;
  /** how many of them are real: the padding at the end of the file left out */
  n: number;
  dx: number;
  x0M: number;
  pulseWidthM: number;
  /** the most this fiber falls (dB per km) at the wavelength and fiber type */
  maxDbKm: number;
  /** what this fiber nominally falls (dB per km) */
  nominalDbKm: number;
}

/** The least fall (dB, one way) read as the light ending, past what fiber itself falls between the two readings. */
export const FALL_MIN_DB = 1;
/** How many standard errors the fall must stand over the noise of the two readings. */
const FALL_SIGMA = 5;
/** The least samples past the fall for a small one; from SHORT_MIN_SAMPLES on, a fall of SHORT_FALL_DB or more is read too. */
const FALL_MIN_SAMPLES = 24, SHORT_MIN_SAMPLES = 8, SHORT_FALL_DB = 3;
/**
 * Median and its standard error, the noise's correlation between neighbouring samples (a unit that smooths) counted. The
 * correlation is read on residuals held to three times the spread: a reflection in the window is not noise, and counted as
 * noise it would hide the fall right after the brightest ends.
 */
export function reading(y: ArrayLike<number>, a: number, b: number): { med: number; se: number } {
  const s = stats(y, a, b), top = (3 * s.se * Math.sqrt(b - a)) / 1.2533;
  const e = Float64Array.from({ length: b - a }, (_, i) => Math.max(-top, Math.min(top, y[a + i] - s.med)));
  let c0 = 0, corr = 1;
  for (const v of e) c0 += v * v;
  for (let lag = 1; c0 > 0 && lag <= Math.min(16, e.length >> 2); lag++) {
    let c = 0;
    for (let i = 0; i + lag < e.length; i++) c += e[i] * e[i + lag];
    if (c <= 0) break;
    corr += (2 * c) / c0;
  }
  return { med: s.med, se: s.se * Math.sqrt(corr) };
}

/** How many falls are judged, from the end of the record back, before the answer is none: each reads long stretches. */
const FALLS_JUDGED = 12;

function stats(y: ArrayLike<number>, a: number, b: number): { med: number; se: number } {
  const v = Float64Array.from({ length: b - a }, (_, i) => y[a + i]).sort(), m = v.length;
  const q = (f: number) => v[Math.min(m - 1, Math.floor(f * m))];
  return { med: q(0.5), se: (1.2533 * Math.max(0.003, (q(0.75) - q(0.25)) / 1.349)) / Math.sqrt(m) };
}

/**
 * The last fall (display m), a pulse width before where the trace is half way down it (a weak reflection at a break holds it up that long), or before the rise of the reflection
 * it falls from; null when there is none. A reflection and the receiver's recovery after it can fill a good part of either
 * reading, so each place is also tried with the readings further apart. asProof false: the fall alone, whatever comes before
 * it. That proves no light, but it is reason enough to doubt an earlier end (end-doubt.ts).
 */
export function lastFallM(s: FallSamples, asProof = true, late?: { byM: number }): number | null {
  const { trace: y, n, dx, x0M } = s, W = Math.max(1, Math.round(s.pulseWidthM / dx));
  const w = Math.max(64, 4 * W), first = 5 + 2 * W, h = Math.max(4, W >> 2);
  // from the end of the record back: the first place the trace before stands over everything after it
  const step = Math.max(1, Math.floor(Math.max(8, W) / 2));
  // (the highest and the lowest sample first, then the medians, then their errors: each takes several times as long as the
  // one before, and few places fall far enough to ask for the next)
  const highest = (a: number, b: number) => { let v = -Infinity; for (let q = a; q < b; q++) if (y[q] > v) v = y[q]; return v; };
  const lowest = (a: number, b: number) => { let v = Infinity; for (let q = a; q < b; q++) if (y[q] < v) v = y[q]; return v; };
  const tops = new Map<number, number>();
  const cache = new Map<number, number>(), befores = new Map<number, { med: number; se: number }>();
  let judged = 0;
  for (let i = n - SHORT_MIN_SAMPLES; i - W - 16 >= first; i -= step) {
    const least = lowest(i, Math.min(n, i + w));
    let afterMed: number | null = null;
    let after: { med: number; se: number } | null = null;
    for (const apart of [0, w >> 1, w, 2 * w]) {
      const to = i - W - Math.ceil(apart / step) * step;
      if (to - 16 < first) break;
      const from = Math.max(first, to - w);
      const fiber = (s.maxDbKm / 1000) * dx * (Math.min(n, i + w) - from) / 2, enough = (n - i < FALL_MIN_SAMPLES ? SHORT_FALL_DB : FALL_MIN_DB) + fiber;
      let most = tops.get(to);
      if (most === undefined) tops.set(to, (most = highest(from, to)));
      if (most - least < enough) continue;
      let beforeMed = cache.get(to);
      if (beforeMed === undefined) cache.set(to, (beforeMed = stats(y, from, to).med));
      afterMed ??= stats(y, i, Math.min(n, i + w)).med;
      const fall = beforeMed - afterMed;
      if (fall < enough) continue;
      let before = befores.get(to);
      if (!before) befores.set(to, (before = reading(y, from, to)));
      after ??= reading(y, i, Math.min(n, i + w));
      if (fall < FALL_SIGMA * Math.hypot(before.se, after.se)) continue;
      // where the trace goes from the one level to the other, on every sample between (each held to the two levels): the
      // split with the most over half way down before it and under it after. One short window would follow a noise crest.
      const half = (before.med + after.med) / 2, win = slidingWindow(y, n), at = (k: number) => win.kth(k - h, k + h + 1, h);
      let k = from + h, sum = 0, best = -Infinity;
      for (let q = from; q < Math.min(n - h, i + w); q++) {
        sum += Math.max(after.med, Math.min(before.med, y[q])) - half;
        if (sum > best) { best = sum; k = Math.max(from + h, q); }
      }
      // (a reflection's top and tail are not light from further on: back to its rise)
      const over = before.med + Math.max(FALL_MIN_DB, FALL_SIGMA * before.se);
      let r = k;
      while (r > from + h && y[r] < over && k - r < 2 * w) r--;
      if (y[r] >= over) { while (r > from + h && at(r) >= over) r--; k = r; }
      if (!asProof) return x0M + (k - W) * dx;
      const seen = leavesLine(s, first, Math.min(k, to + W), k);
      // (how much later than the light this can be on a pulse longer than declared: that share of the pulse widths from the
      // half way point back to the answer, up to those a reflection holds the trace up)
      const placed = (i: number) => { if (late) late.byM = (PULSE_MARGIN - 1) * Math.min(HELD_UP_W * W, Math.max(0, k - i)) * dx; return x0M + i * dx; };
      if (fallsAsFiber(s, first, k - W)) return placed(Math.min(seen, k - W));
      // (a reflection at the end can fill the stretch right before the fall: judged before it, and light only up to there)
      if (to < k - W && fallsAsFiber(s, first, to)) return placed(Math.min(seen, to));
      if (++judged >= FALLS_JUDGED) return null;
    }
  }
  return null;
}

/** The most the last real samples may scatter (dB) to be read as light over a constant floor. */
const QUIET_DB = 0.5;
/** The least drop (dB) from the last real samples to the constant ones after them. */
const TO_CONSTANT_DB = 3;

/** The fall per kilometre over samples a to b (least squares), its error and the scatter about it (dB), or null when they are too few. */
export function slopeOf(s: FallSamples, a: number, b: number, least = 32): { dbKm: number; se: number; sd: number } | null {
  const n = b - a;
  if (n < least) return null;
  let sy = 0, sxy = 0, syy = 0;
  const t = s.trace, mx = (n - 1) / 2, sxx = (n * (n * n - 1)) / 12;
  for (let i = 0; i < n; i++) { const y = t[a + i]; sy += y; sxy += (i - mx) * y; }
  const k = sxy / sxx, m = sy / n;
  for (let i = 0; i < n; i++) syy += (t[a + i] - m - k * (i - mx)) ** 2;
  const sd = Math.sqrt(syy / (n - 2));
  return { dbKm: (-k * 1000) / s.dx, se: (sd / Math.sqrt(sxx) * 1000) / s.dx, sd };
}

/**
 * How much longer than the file declares the real pulse can be. Real reflections in the example files last 1.08 to 1.16 of
 * the declared pulse, so where a proof of light steps back by pulse widths, it steps back by this many times as much, on
 * every trace: a longer pulse cannot be told from the samples. The margin moves an answer back at the very end, never the
 * place a rule tests.
 */
export const PULSE_MARGIN = 1.25;
/** The most (pulse widths) a weak reflection at a break holds the trace up before it is half way down. */
const HELD_UP_W = 2.7;
/** The part of it that is the pulse and a receiver as slow as the pulse is long; what is left is the receiver's decay, which a slow one makes longer. */
const PULSE_AND_RECEIVER_W = 2;
/** How far back (pulse widths) the receiver's decay is looked for: far more than any takes, so that a long even fall costs no time. */
const DECAY_MOST_W = 8;

/**
 * How many samples before k, half way down a fall, the trace already falls at the receiver's own rate: after a reflection the
 * receiver comes down in a straight line (dB), the longer the slower it is and the higher it starts. Read from the trace: back
 * from k as long as it falls at least half as fast as at k.
 */
function decayBefore(s: FallSamples, first: number, k: number): number {
  const W = Math.max(1, Math.round(s.pulseWidthM / s.dx)), h = Math.max(2, W >> 3), at = (i: number) => stats(s.trace, i - h, i + h + 1).med;
  if (k + 3 * h + 1 > s.n || k - 3 * h < first) return 0;
  const rate = (at(k - 2 * h) - at(k + 2 * h)) / 2;
  if (rate <= 0) return 0;
  let q = k;
  while (k - q < DECAY_MOST_W * W && q - 3 * h >= first && at(q - 2 * h) - at(q) >= rate / 2) q -= h;
  return k - q;
}

/**
 * The sample the light is shown to before a fall half way down at k. Nothing after a break shows before it, so that is where
 * the trace first leaves its own straight line, up (a reflection at the break, which can hold the level up for more than two
 * pulse widths) or down, less half a pulse width for the receiver's delay. Read from four pulse widths before `from` on; where
 * the noise hides a step of 1 dB, HELD_UP_W before the half way point.
 */
function leavesLine(s: FallSamples, first: number, from: number, k: number): number {
  const W = Math.max(1, Math.round(s.pulseWidthM / s.dx)), h = Math.max(4, W >> 2), start = from - 4 * W - h, w = Math.max(64, 4 * W);
  const a = Math.max(first, start - w), hidden = k - Math.max(HELD_UP_W * W, PULSE_AND_RECEIVER_W * W + decayBefore(s, first, k));
  if (start - a < 16) return hidden;
  // (a window's error from the noise of the line before it: a few samples of smoothed noise say little about their own)
  const line = reading(s.trace, a, start), mid = (a + start) / 2, perSample = (s.nominalDbKm / 1000) * s.dx;
  const off = 4 * line.se * Math.sqrt(1 + (start - a) / h);
  if (off > 1) return hidden;
  const win = slidingWindow(s.trace, s.n);
  for (let u = start; u <= k; u++) {
    const to = Math.min(s.n, u + h);
    if (Math.abs(win.kth(u, to, (to - u) >> 1) - (line.med - perSample * (u + h / 2 - mid))) > Math.max(0.3, off)) return u - W / 2;
  }
  return hidden;
}

/**
 * Light falls as fiber does and a noise floor does not, so a level that steps down is light only when the stretch before the
 * step is shown to fall. The shortest stretch ending there that shows either decides (flat at three standard errors, falling at three and a half); with none, no
 * proof. Nor with a step inside that stretch: a break and the floor after it fall too, on average. (The noise of a unit that
 * smooths is correlated: its slope error is that much larger.)
 */
export function fallsAsFiber(s: FallSamples, first: number, end: number): boolean {
  const over = (len: number) => {
    const a = Math.max(first, end - len), v = slopeOf(s, a, end);
    return v && { a, dbKm: v.dbKm, se: v.se * smoothing(s, a, end, v.dbKm) };
  };
  const flat = (v: { dbKm: number; se: number }) => v.dbKm + 3 * v.se < s.nominalDbKm / 2;
  for (let len = 32; end - len / 2 > first; len *= 2) {
    const v = over(len);
    if (!v) continue;
    if (flat(v)) return false;
    // (read no better than the most fiber falls, a slope can be the noise's own)
    if (v.dbKm - 3.5 * v.se <= 0 || 3 * v.se > s.maxDbKm) continue;
    // (a short stretch of a noisy floor falls by chance: the one twice as long must not be flat)
    const twice = over(2 * len);
    return v.dbKm - 3 * v.se <= s.maxDbKm && !stepInside(s, v.a, end, v.dbKm) && !(twice && flat(twice));
  }
  return false;
}

/** The noise grows less than this many times over a fall: both sides of it are a floor. */
const FLOOR_NOISE_RATIO = 1.5;
export const NOISE_SAMPLES = 256;

/**
 * Where a floor that ends at sample `end` starts, when the noise shows it is one, or null. Light near the floor gets noisier
 * (in dB) as it falls: 2 dB down is 2.5 times the noise. A floor that falls to a lower floor keeps its noise. No answer where
 * the trace past the fall is constant (it has no noise to compare).
 */
function floorBefore(s: FallSamples, end: number, W: number, first: number): number | null {
  const w = Math.max(32, 4 * W), y = s.trace;
  if (end - w < first) return null;
  const at = reading(y, end - w, end).med;
  let a = end - w;
  while (a - w >= first && Math.abs(reading(y, a - w, a).med - at) < 1) a -= w;
  // (measured over as much of both sides as there is, up to NOISE_SAMPLES: a short stretch gives the noise too roughly)
  const own = noiseOf(y, Math.max(a, end - NOISE_SAMPLES), end, W);
  if (!(own > 0)) return null;
  for (const gap of [1, 2, 4, 8, 16]) {
    const q = end + gap * W;
    if (q + w > s.n) return null;
    if (at - reading(y, q, q + w).med < 2) continue;
    const past = noiseOf(y, q, Math.min(s.n, q + Math.max(w, NOISE_SAMPLES)), W);
    if (past < own / 3 || past > FLOOR_NOISE_RATIO * own) return null;
    // (a bump on the floor: the floor before it is lower, and no light either)
    while (a - w >= first && reading(y, a - w, a).med < at + 1) a -= w;
    return a;
  }
  return null;
}

/** The noise of samples a to b: the median change over a pulse width, which the slope of the fiber hardly moves. */
export function noiseOf(y: ArrayLike<number>, a: number, b: number, W: number): number {
  const d: number[] = [];
  for (let i = a; i + W < b; i++) d.push(Math.abs(y[i + W] - y[i]));
  return d.length ? d.sort((p, q) => p - q)[d.length >> 1] : 0;
}

/**
 * How far back from toM (display m) the light can still be: where the trace is shown to be flat, a floor and not fiber,
 * starts, or toM itself when it is flat nowhere before it. Nothing past a floor is light, whatever its level: a bump on the
 * floor stands over it like fiber does. The backscatter proof (lightProvenTo in analyze.ts) reads two pulse widths at a time,
 * too short to tell a floor from fiber.
 */
export function beforeFlatM(s: FallSamples, toM: number): number {
  const W = Math.max(1, Math.round(s.pulseWidthM / s.dx)), first = 5 + 2 * W;
  let end = Math.min(s.n, Math.round((toM - s.x0M) / s.dx)), light = toM;
  const quiet = floorBefore(s, end, W, first);
  if (quiet !== null) { end = quiet; light = Math.min(light, s.x0M + quiet * s.dx); }
  // (each turn takes the shortest stretch before `end` that can be judged; past a step inside it, the stretch before the step)
  for (let turns = 0; turns < FALLS_JUDGED && end - first >= 32; turns++) {
    let next: number | null = null;
    for (let len = 32; next === null; len *= 2) {
      const a = Math.max(first, end - len), v = slopeOf(s, a, end);
      if (v) {
        const se = v.se * smoothing(s, a, end, v.dbKm), step = stepAt(s, a, end, v.dbKm);
        if (step !== null) next = Math.min(step - W, end - 16);
        else if (v.dbKm + 3 * se < s.nominalDbKm / 2) { next = a; light = Math.min(light, s.x0M + a * s.dx); }
        else if (v.dbKm - 3.5 * se > 0) return light;
      }
      if (a === first && next === null) return light;
    }
    end = next!;
  }
  return light;
}

/** The least step (dB) inside a stretch that keeps its slope from being read as fiber's. */
const STEP_INSIDE_DB = 0.5;

/** The least samples a step inside a stretch needs on both sides to be seen. */
export const STEP_SIDE_SAMPLES = 16;

const stepInside = (s: FallSamples, a: number, b: number, dbKm: number): boolean => stepAt(s, a, b, dbKm) !== null;

/** Where the trace steps down or up inside samples a to b, one of the places where it leaves its own straight line the most; null when it does not. */
function stepAt(s: FallSamples, a: number, b: number, dbKm: number): number | null {
  const y = s.trace, k = (-dbKm * s.dx) / 1000, W = Math.max(1, Math.round(s.pulseWidthM / s.dx)), w = Math.max(64, 4 * W);
  let m = 0;
  for (let i = a; i < b; i++) m += y[i] - k * (i - a);
  m /= b - a;
  let down = a, up = a, sum = 0, most = 0, least = 0;
  for (let i = a; i < b; i++) {
    sum += y[i] - k * (i - a) - m;
    if (sum > most) { most = sum; down = i; }
    if (sum < least) { least = sum; up = i; }
  }
  for (const at of [down, up]) for (const gap of [W, 4 * W]) {
    const p = at - gap, q = at + gap;
    if (p - a < STEP_SIDE_SAMPLES || b - q < STEP_SIDE_SAMPLES) continue;
    const u = reading(y, Math.max(a, p - w), p), v = reading(y, q, Math.min(b, q + w));
    const fiber = (s.nominalDbKm / 1000) * s.dx * ((Math.min(b, q + w) + q - p - Math.max(a, p - w)) / 2);
    if (Math.abs(u.med - v.med - fiber) > Math.max(STEP_INSIDE_DB, 3 * Math.hypot(u.se, v.se))) return at;
  }
  return null;
}

/** The most neighbours whose correlation is read, and with it the most smoothing() can be: no correlation is over 1 (and a little for rounding). */
const SMOOTHING_LAGS = 64;
export const SMOOTHING_MOST = Math.sqrt(1 + 2 * SMOOTHING_LAGS) * 1.01;

/** How much larger than for independent samples the error of a slope over a to b is, 1 to SMOOTHING_MOST: from the residuals' correlation.
 * settled: told, after each neighbour, the least and the most the answer can still be; once it says that is enough, the least is returned. */
export function smoothing(s: FallSamples, a: number, b: number, dbKm: number, settled?: (least: number, most: number) => boolean): number {
  const n = b - a, k = (-dbKm * s.dx) / 1000;
  let m = 0;
  for (let i = 0; i < n; i++) m += s.trace[a + i] - k * i;
  m /= n;
  const e = Float64Array.from({ length: n }, (_, i) => s.trace[a + i] - k * i - m);
  let c0 = 0, corr = 1;
  for (const v of e) c0 += v * v;
  const lags = Math.min(SMOOTHING_LAGS, n >> 2);
  for (let lag = 1; c0 > 0 && lag <= lags; lag++) {
    if (settled?.(Math.sqrt(corr), Math.sqrt(corr + 2 * (lags - lag + 1)) * 1.01)) break;
    let c = 0;
    for (let i = 0; i + lag < n; i++) c += e[i] * e[i + lag];
    if (c <= 0) break;
    corr += (2 * c) / c0;
  }
  return Math.sqrt(corr);
}

/**
 * How far the samples show light: the last fall; or, with none, the last real sample when the samples after it are one
 * constant level 3 dB or more under it (a unit that writes its noise floor as one number) and what comes before is light: it
 * is quiet, and it falls as fiber does over the last half of the record and over the last eighth. A smooth noise floor is
 * quiet too, but flat, and padding after it is no proof of light. late.byM: how much later than the light the answer can be,
 * on a pulse longer than declared.
 */
export function lastLightM(s: FallSamples, total: number, late?: { byM: number }): number | null {
  const fall = lastFallM(s, true, late);
  if (fall !== null || total - s.n < FALL_MIN_SAMPLES) return fall;
  const W = Math.max(1, Math.round(s.pulseWidthM / s.dx)), a = Math.max(0, s.n - Math.max(FALL_MIN_SAMPLES, 4 * W));
  const r = stats(s.trace, a, s.n), sd = (r.se / 1.2533) * Math.sqrt(s.n - a);
  if (sd > QUIET_DB || r.med - s.trace[s.n] < TO_CONSTANT_DB) return null;
  // (the receiver comes down to the constant level over a few samples: the light is read up to where it starts to)
  let n = s.n;
  while (n > s.n - 2 * W - 8 && s.trace[n - 1] < r.med - FALL_MIN_DB) n--;
  const half = slopeOf(s, n >> 1, n), eighth = slopeOf(s, n - (n >> 3), n);
  if (!half || !eighth) return null;
  const falls = (v: { dbKm: number; se: number }) => v.dbKm - 3 * v.se >= s.nominalDbKm / 2;
  return falls(half) && falls(eighth) && eighth.dbKm - 3 * eighth.se <= s.maxDbKm ? s.x0M + (n - 1) * s.dx : null;
}
