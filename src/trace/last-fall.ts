/**
 * Where the light is last seen on a trace the analysis finds no end on: the last fall in the samples after which the
 * trace stays down to the end of the record. A healthy fiber's fall is at its far end, a broken fiber's at the break, and
 * a record lit to its last sample has none. It is a proof of light up to the fall and of nothing past it, and it is read
 * on medians, so a reflection, a noise peak or constant padding is neither light nor a fall.
 */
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
function reading(y: ArrayLike<number>, a: number, b: number): { med: number; se: number } {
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
 * reading, so each place is also tried with the readings further apart.
 */
export function lastFallM(s: FallSamples): number | null {
  const { trace: y, n, dx, x0M } = s, W = Math.max(1, Math.round(s.pulseWidthM / dx));
  const w = Math.max(64, 4 * W), first = 5 + 2 * W, h = Math.max(4, W >> 2);
  // from the end of the record back: the first place the trace before stands over everything after it
  const step = Math.max(1, Math.floor(Math.max(8, W) / 2));
  const cache = new Map<number, { med: number; se: number }>();
  let judged = 0;
  for (let i = n - SHORT_MIN_SAMPLES; i - W - 16 >= first; i -= step) {
    const after = reading(y, i, Math.min(n, i + w));
    for (const apart of [0, w >> 1, w, 2 * w]) {
      const to = i - W - Math.ceil(apart / step) * step;
      if (to - 16 < first) break;
      const from = Math.max(first, to - w);
      let before = cache.get(to);
      if (!before) cache.set(to, (before = reading(y, from, to)));
      const fiber = (s.maxDbKm / 1000) * dx * (Math.min(n, i + w) - from) / 2;
      const fall = before.med - after.med;
      if (fall < (n - i < FALL_MIN_SAMPLES ? SHORT_FALL_DB : FALL_MIN_DB) + fiber || fall < FALL_SIGMA * Math.hypot(before.se, after.se)) continue;
      // where the trace goes from the one level to the other, on every sample between (each held to the two levels): the
      // split with the most over half way down before it and under it after. One short window would follow a noise crest.
      const half = (before.med + after.med) / 2, at = (k: number) => stats(y, k - h, k + h + 1).med;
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
      const seen = leavesLine(s, first, Math.min(k, to + W), k);
      if (fallsAsFiber(s, first, k - W)) return x0M + Math.min(seen, k - W) * dx;
      // (a reflection at the end can fill the stretch right before the fall: judged before it, and light only up to there)
      if (to < k - W && fallsAsFiber(s, first, to)) return x0M + Math.min(seen, to) * dx;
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
  const mx = (n - 1) / 2, sxx = (n * (n * n - 1)) / 12;
  for (let i = 0; i < n; i++) { const y = s.trace[a + i]; sy += y; sxy += (i - mx) * y; }
  const k = sxy / sxx, m = sy / n;
  for (let i = 0; i < n; i++) syy += (s.trace[a + i] - m - k * (i - mx)) ** 2;
  const sd = Math.sqrt(syy / (n - 2));
  return { dbKm: (-k * 1000) / s.dx, se: (sd / Math.sqrt(sxx) * 1000) / s.dx, sd };
}

/** The most (pulse widths) a weak reflection at a break holds the trace up before it is half way down. */
const HELD_UP_W = 2.7;

/**
 * The sample the light is shown to before a fall half way down at k. Nothing after a break shows before it, so that is where
 * the trace first leaves its own straight line, up (a reflection at the break, which can hold the level up for more than two
 * pulse widths) or down, less half a pulse width for the receiver's delay. Read from four pulse widths before `from` on; where
 * the noise hides a step of 1 dB, HELD_UP_W before the half way point.
 */
function leavesLine(s: FallSamples, first: number, from: number, k: number): number {
  const W = Math.max(1, Math.round(s.pulseWidthM / s.dx)), h = Math.max(4, W >> 2), start = from - 4 * W - h, w = Math.max(64, 4 * W);
  const a = Math.max(first, start - w), hidden = k - HELD_UP_W * W;
  if (start - a < 16) return hidden;
  // (a window's error from the noise of the line before it: a few samples of smoothed noise say little about their own)
  const line = reading(s.trace, a, start), mid = (a + start) / 2, perSample = (s.nominalDbKm / 1000) * s.dx;
  const off = 4 * line.se * Math.sqrt(1 + (start - a) / h);
  if (off > 1) return hidden;
  for (let u = start; u <= k; u++) {
    if (Math.abs(stats(s.trace, u, Math.min(s.n, u + h)).med - (line.med - perSample * (u + h / 2 - mid))) > Math.max(0.3, off)) return u - W / 2;
  }
  return hidden;
}

/**
 * Light falls as fiber does and a noise floor does not, so a level that steps down is light only when the stretch before the
 * step is shown to fall. The shortest stretch ending there that shows either decides (flat at three standard errors, falling at three and a half); with none, no
 * proof. Nor with a step inside that stretch: a break and the floor after it fall too, on average. (The noise of a unit that
 * smooths is correlated: its slope error is that much larger.)
 */
function fallsAsFiber(s: FallSamples, first: number, end: number): boolean {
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

/**
 * How far back from toM (display m) the trace is shown to be flat, a floor and not fiber: toM itself when it is not. The
 * backscatter proof (lightProvenTo in analyze.ts) reads two pulse widths at a time, too short to tell the two apart.
 */
export function beforeFlatM(s: FallSamples, toM: number): number {
  const W = Math.max(1, Math.round(s.pulseWidthM / s.dx)), first = 5 + 2 * W;
  let end = Math.min(s.n, Math.round((toM - s.x0M) / s.dx));
  for (let moved = false; ; moved = true) {
    let flat = 0;
    for (let len = 32; !flat; len *= 2) {
      const a = Math.max(first, end - len), v = slopeOf(s, a, end);
      if (v) {
        const se = v.se * smoothing(s, a, end, v.dbKm);
        if (3 * se <= s.nominalDbKm / 2) {
          if (v.dbKm + 3 * se >= s.nominalDbKm / 2 || stepInside(s, a, end, v.dbKm)) return moved ? s.x0M + end * s.dx : toM;
          flat = end - a;
        }
      }
      if (!flat && a === first) return moved ? s.x0M + end * s.dx : toM;
    }
    end -= flat;
  }
}

/** The least step (dB) inside a stretch that keeps its slope from being read as fiber's. */
const STEP_INSIDE_DB = 0.5;

/** The trace steps down or up inside samples a to b: at the places where it leaves its own straight line the most. */
function stepInside(s: FallSamples, a: number, b: number, dbKm: number): boolean {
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
    if (p - a < 16 || b - q < 16) continue;
    const u = reading(y, Math.max(a, p - w), p), v = reading(y, q, Math.min(b, q + w));
    const fiber = (s.nominalDbKm / 1000) * s.dx * ((Math.min(b, q + w) + q - p - Math.max(a, p - w)) / 2);
    if (Math.abs(u.med - v.med - fiber) > Math.max(STEP_INSIDE_DB, 3 * Math.hypot(u.se, v.se))) return true;
  }
  return false;
}

/** How much larger than for independent samples the error of a slope over a to b is: from the residuals' correlation. */
export function smoothing(s: FallSamples, a: number, b: number, dbKm: number): number {
  const n = b - a, k = (-dbKm * s.dx) / 1000;
  let m = 0;
  for (let i = 0; i < n; i++) m += s.trace[a + i] - k * i;
  m /= n;
  const e = Float64Array.from({ length: n }, (_, i) => s.trace[a + i] - k * i - m);
  let c0 = 0, corr = 1;
  for (const v of e) c0 += v * v;
  for (let lag = 1; c0 > 0 && lag <= Math.min(64, n >> 2); lag++) {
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
 * quiet too, but flat, and padding after it is no proof of light.
 */
export function lastLightM(s: FallSamples, total: number): number | null {
  const fall = lastFallM(s);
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
