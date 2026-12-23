/**
 * The noise floor read back from the end of the record. The usual estimate (levels.ts) takes a low percentile over the last
 * fifth of the record: when the floor covers less than about a quarter of that, the percentile lands on fiber, the floor is
 * put too high, and the light "ends" where it sinks to that level, in the middle of a healthy fiber. Here the floor is the
 * flat, noisy last run of samples, when the trace falls to it from light.
 */
import type { FloorEstimate } from './levels.js';

/** The least samples in the last run: fewer are no reading of a level. */
const RUN_MIN_SAMPLES = 24;
/** The run grows back in steps of this many samples. */
const RUN_STEP = 8;
/** A step this far over the run so far (dB) is no longer the same floor. */
const RUN_TOLERANCE_DB = 1.5;
/** The least fall from the trace before the run to the run (dB): the end-of-fiber step. */
const RUN_FALL_DB = 3;
/** The least sample-to-sample spread of a noise floor (dB): a smooth run is light, or a tail. Light before the run spreads less. */
const RUN_NOISE_DB = 1;
/** Or this share of its samples clipped to the unit's lowest value. */
const RUN_CLIPPED = 0.2;
/** The run must be this far under the usual estimate (dB) to replace it: closer, the two agree and the usual one stands. */
const RUN_GAIN_DB = 1;
/** Half of the least any fiber falls (dB per km, 0.17 at 1550 nm): a stretch shown flatter than this is no fiber. */
const NOT_FIBER_DB_KM = 0.085;

const lin = (db: number) => 10 ** (db / 5);
const db = (p: number) => 5 * Math.log10(p);

function medianOf(y: Float32Array, a: number, b: number): number {
  const v = Float32Array.from(y.subarray(a, b)).sort(), h = v.length >> 1;
  return v.length % 2 ? v[h] : (v[h - 1] + v[h]) / 2;
}

/**
 * The samples a to b are shown flatter than half of what any fiber falls (by three standard errors): a noise floor, not
 * light. Too few or too noisy to say is false. dx in meters per sample.
 */
export function shownFlat(y: ArrayLike<number>, a: number, b: number, dx: number): boolean {
  const n = b - a;
  if (n < 32) return false;
  let sy = 0, sxy = 0, rr = 0;
  const mx = (n - 1) / 2, sxx = (n * (n * n - 1)) / 12;
  for (let i = 0; i < n; i++) sy += y[a + i];
  const m = sy / n;
  for (let i = 0; i < n; i++) sxy += (i - mx) * y[a + i];
  const k = sxy / sxx;
  for (let i = 0; i < n; i++) rr += (y[a + i] - m - k * (i - mx)) ** 2;
  return ((-k + 3 * Math.sqrt(rr / (n - 2) / sxx)) * 1000) / dx < NOT_FIBER_DB_KM;
}

/**
 * The floor of the last run, or null when the usual estimate stands: no flat last run, no fall to it, too smooth to be
 * noise, not clearly lower than the usual estimate, or a fall from one noise floor to a lower one (the trace before it is
 * shown flat), which is no end of the light. clipDb is the unit's lowest value when many samples sit on it, wS the pulse
 * width in samples, pad the constant samples at the end of the file, which are no measurement.
 */
export function lastRunFloor(y: Float32Array, wS: number, pad: number, dx: number, clipDb: number | null, usualDb: number): FloorEstimate | null {
  const n = y.length - pad;
  if (n < 4 * RUN_MIN_SAMPLES) return null;
  const clipped = (v: number) => clipDb !== null && v <= clipDb + 0.0015;
  const power = (a: number, b: number) => { let p = 0; for (let i = a; i < b; i++) p += lin(y[i]); return p; };
  let start = n - RUN_MIN_SAMPLES, sum = power(start, n);
  // (on a coarse record the last 24 samples can hold the fall itself: that is no one level, and the run starts after it)
  while (n - start > RUN_STEP && db(power(start, start + RUN_STEP) / RUN_STEP) - db(power(start + RUN_STEP, n) / (n - start - RUN_STEP)) > RUN_FALL_DB) { start += RUN_STEP; sum = power(start, n); }
  while (start >= RUN_STEP) {
    const p = power(start - RUN_STEP, start);
    if (db(p / RUN_STEP) > db(sum / (n - start)) + RUN_TOLERANCE_DB) break;
    sum += p; start -= RUN_STEP;
  }
  if (start < RUN_MIN_SAMPLES) return null;
  let clips = 0, dd = 0, dn = 0;
  for (let i = start; i < n; i++) {
    if (clipped(y[i])) clips++;
    // (sample to sample, so a steep fall is not read as noise)
    else if (i > start && !clipped(y[i - 1])) { dd += (y[i] - y[i - 1]) ** 2; dn++; }
  }
  const noiseDb = dn > 7 ? Math.sqrt(dd / dn / 2) : 0;
  if (noiseDb < RUN_NOISE_DB && clips / (n - start) < RUN_CLIPPED) return null;
  const b = Math.max(0, start - Math.ceil(3 * wS) - 32), e = Math.max(b + 8, start - Math.ceil(wS));
  if (medianOf(y, b, e) - medianOf(y, start, n) < RUN_FALL_DB) return null;
  // (light 3 dB over the floor scatters about 0.5 dB: a stretch as noisy as a floor is one, and the run is a dip in it)
  let before = 0;
  for (let i = b + 1; i < e; i++) before += (y[i] - y[i - 1]) ** 2;
  if (Math.sqrt(before / (e - b - 1) / 2) >= RUN_NOISE_DB) return null;
  const floorDb = db(sum / (n - start));
  if (!(floorDb < usualDb - RUN_GAIN_DB)) return null;
  const to = Math.max(0, start - Math.ceil(1.5 * wS) - 8), from = Math.max(0, to - Math.max(64, Math.min(1024, to >> 2)));
  if (shownFlat(y, from, to, dx)) return null;
  return { floorDb, tailIsNoise: true, from: start, to: n, note: null, lastRun: true };
}
