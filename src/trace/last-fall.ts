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
const FALL_SIGMA = 6;
/** The least samples past the fall: fewer are no reading of a floor. */
const FALL_MIN_SAMPLES = 24;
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

function stats(y: ArrayLike<number>, a: number, b: number): { med: number; se: number } {
  const v = Float64Array.from({ length: b - a }, (_, i) => y[a + i]).sort(), m = v.length;
  const q = (f: number) => v[Math.min(m - 1, Math.floor(f * m))];
  return { med: q(0.5), se: (1.2533 * Math.max(0.003, (q(0.75) - q(0.25)) / 1.349)) / Math.sqrt(m) };
}

/**
 * The last fall (display m), a pulse width before where the trace is half way down it, or before the rise of the reflection
 * it falls from; null when there is none. A reflection and the receiver's recovery after it can fill a good part of either
 * reading, so each place is also tried with the readings further apart.
 */
export function lastFallM(s: FallSamples): number | null {
  const { trace: y, n, dx, x0M } = s, W = Math.max(1, Math.round(s.pulseWidthM / dx));
  const w = Math.max(64, 4 * W), first = 5 + 2 * W, h = Math.max(4, W >> 2);
  // from the end of the record back: the first place the trace before stands over everything after it
  const step = Math.max(1, Math.floor(Math.max(8, W) / 2));
  const cache = new Map<number, { med: number; se: number }>();
  for (let i = n - FALL_MIN_SAMPLES; i - W - 16 >= first; i -= step) {
    const after = reading(y, i, Math.min(n, i + w));
    for (const apart of [0, w >> 1, w, 2 * w]) {
      const to = i - W - Math.ceil(apart / step) * step;
      if (to - 16 < first) break;
      const from = Math.max(first, to - w);
      let before = cache.get(to);
      if (!before) cache.set(to, (before = reading(y, from, to)));
      const fiber = (s.maxDbKm / 1000) * dx * (Math.min(n, i + w) - from) / 2;
      const fall = before.med - after.med;
      if (fall < FALL_MIN_DB + fiber || fall < FALL_SIGMA * Math.hypot(before.se, after.se)) continue;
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
      while (r > from + h && y[r] < over && k - r < w) r--;
      if (y[r] >= over) { while (r > from + h && at(r) >= over) r--; k = r; }
      return x0M + (k - W) * dx;
    }
  }
  return null;
}

/** The most the last real samples may scatter (dB) to be read as light over a constant floor. */
const QUIET_DB = 0.5;
/** The least drop (dB) from the last real samples to the constant ones after them. */
const TO_CONSTANT_DB = 3;

/** The fall per kilometre over samples a to b (least squares) and its error, or null when they are too few. */
export function slopeOf(s: FallSamples, a: number, b: number, least = 32): { dbKm: number; se: number } | null {
  const n = b - a;
  if (n < least) return null;
  let sy = 0, sxy = 0, syy = 0;
  const mx = (n - 1) / 2, sxx = (n * (n * n - 1)) / 12;
  for (let i = 0; i < n; i++) { const y = s.trace[a + i]; sy += y; sxy += (i - mx) * y; }
  const k = sxy / sxx, m = sy / n;
  for (let i = 0; i < n; i++) syy += (s.trace[a + i] - m - k * (i - mx)) ** 2;
  return { dbKm: (-k * 1000) / s.dx, se: (Math.sqrt(syy / (n - 2) / sxx) * 1000) / s.dx };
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
  const half = slopeOf(s, s.n >> 1, s.n), eighth = slopeOf(s, s.n - (s.n >> 3), s.n);
  if (!half || !eighth) return null;
  const falls = (v: { dbKm: number; se: number }) => v.dbKm - 3 * v.se >= s.nominalDbKm / 2;
  return falls(half) && falls(eighth) && eighth.dbKm - 3 * eighth.se <= s.maxDbKm ? s.x0M + (s.n - 1) * s.dx : null;
}
