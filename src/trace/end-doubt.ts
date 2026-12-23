/**
 * Why the end the analysis placed is not proof of a break, read on the samples alone. A break is a fall to the noise floor
 * after which nothing follows; each check below is one way the samples say otherwise. They matter only where the answer would
 * be a break (continuity.ts): a doubted end is then cannot tell. They never make a fiber reach.
 */
import { lastFallM, slopeOf, type FallSamples } from './last-fall.js';
import { shownFlat } from './last-run-floor.js';

export type EndDoubt = 'record-stops-at-end' | 'no-fall-at-end' | 'falls-again-past-end' | 'fiber-goes-on-past-end';

/** The least fall (dB) that shows light ending at an end with no reflection. */
const FALL_SHOWN_DB = 1;

function medianOf(y: ArrayLike<number>, a: number, b: number): number {
  const v = Float64Array.from({ length: b - a }, (_, i) => y[a + i]).sort(), h = v.length >> 1;
  return v.length % 2 ? v[h] : (v[h - 1] + v[h]) / 2;
}
const pulseSamples = (s: FallSamples) => Math.max(1, Math.ceil(s.pulseWidthM / s.dx));
const indexOf = (s: FallSamples, xM: number) => Math.round((xM - s.x0M) / s.dx);

/** The record stops within a pulse width (or 4 samples) of the end: it cannot show what follows. */
function recordStopsAtEnd(s: FallSamples, endM: number): boolean {
  return s.x0M + (s.n - 1) * s.dx - endM < Math.max(s.pulseWidthM, 4 * s.dx);
}

/** The trace two pulse widths past the end is as high as before it, what fiber falls in between taken off: nothing ended there. */
function noFallAtEnd(s: FallSamples, endM: number): boolean {
  const W = pulseSamples(s), w = Math.max(32, 2 * W), k = indexOf(s, endM);
  const a = Math.max(0, k - W - w), b = k - W, c = Math.min(k + 2 * W, s.n), d = Math.min(s.n, c + w);
  if (b - a < 8 || d - c < 8) return false;
  const fiber = ((s.nominalDbKm / 1000) * s.dx * (c + d - a - b)) / 2;
  return medianOf(s.trace, a, b) - medianOf(s.trace, c, d) - fiber < FALL_SHOWN_DB;
}

/** Light 3 dB over the noise scatters about 0.5 dB; noise itself about 2.4 dB, and over 1 dB when the unit smooths it. */
const LIGHT_SCATTER_DB = 1;

/**
 * The OTDR's marker sits a little past the place the light is seen to end, in the noise: the fall is at that place, and the
 * trace is noise on both sides of the marker. Light past the marker does not scatter so.
 */
function markerInNoise(s: FallSamples, endM: number, seenToM: number): boolean {
  if (!(seenToM < endM)) return false;
  const W = pulseSamples(s), a = indexOf(s, endM) + 2 * W, past = slopeOf(s, a, Math.min(s.n, a + Math.max(64, 4 * W)));
  return past !== null && past.sd >= LIGHT_SCATTER_DB && !noFallAtEnd(s, seenToM);
}

/**
 * The trace falls again, for good, well past the end: the light ends there and not here. Not when the stretch between is
 * shown flat: that is a noise floor that changes level, and the end stands.
 */
function fallsAgainPastEnd(s: FallSamples, endM: number): boolean {
  const last = lastFallM(s);
  if (last === null || last <= endM + Math.max(4 * s.pulseWidthM, 50)) return false;
  return !shownFlat(s.trace, indexOf(s, endM) + 2 * pulseSamples(s), indexOf(s, last), s.dx);
}

/** The samples of the largest drop's two readings, and the least samples of one half of a stretch read as fiber. */
const DROP_SAMPLES = 8;

/** Where the trace past sample a makes its largest drop, if that is the end of some light (3 dB or more); else the end of the record. */
function largestDropPast(s: FallSamples, a: number): number {
  const W = pulseSamples(s);
  let most = 3, at = s.n;
  for (let i = a + DROP_SAMPLES; i + W + DROP_SAMPLES <= s.n; i += Math.max(1, W >> 2)) {
    const d = medianOf(s.trace, i - DROP_SAMPLES, i) - medianOf(s.trace, i + W, i + W + DROP_SAMPLES);
    if (d > most) { most = d; at = i; }
  }
  return at;
}

/**
 * A stretch past the end, clear of its reflection's tail, falls as fiber does in both its halves: it is fiber, whatever
 * level the end was read against. The stretch runs to the largest drop after it (the fiber's own end), or three quarters or
 * half of the way there, since a connector or the far end's reflection can sit in the last part; four pulse widths at least.
 * With no such drop only the whole stretch counts: a noise floor that drifts can fall like fiber over a part of it.
 */
function fiberGoesOnPastEnd(s: FallSamples, endM: number, clearFromM: number): boolean {
  const a = Math.max(indexOf(s, endM) + 2 * pulseSamples(s), indexOf(s, clearFromM)), drop = largestDropPast(s, a), all = drop - a;
  const asFiber = (p: number, q: number) => {
    const v = slopeOf(s, p, q, DROP_SAMPLES);
    if (!v) return false;
    // (few samples say less of their own scatter)
    const least = v.dbKm - (q - p < 32 ? 4 : 3) * v.se;
    return least >= s.nominalDbKm / 2 && least <= s.maxDbKm && v.dbKm <= 1.5 * s.maxDbKm;
  };
  return (drop < s.n ? [1, 0.75, 0.5] : [1]).some((part) => {
    const n = Math.floor(all * part), h = a + (n >> 1);
    return n * s.dx >= 4 * s.pulseWidthM && asFiber(a, h) && asFiber(h, a + n);
  });
}

/**
 * The first reason the end at endM is no proof of a break, or null. dark: the end has no reflection of its own.
 * markedOverConstant: only constant samples follow, and the OTDR marks its end there. A noise floor the unit clips to one
 * value and padding are the same samples; the OTDR's own mark makes them its floor, so the end stands. clearFromM: where the
 * tail of the end's reflection is over. seenToM: where the light is seen to end, when the OTDR's marker sits a little past it
 * (the fall is there: at the marker the trace is noise on both sides).
 */
export function endDoubtAt(s: FallSamples, endM: number, dark: boolean, markedOverConstant = false, clearFromM = endM, seenToM = endM): EndDoubt | null {
  if (recordStopsAtEnd(s, endM)) return markedOverConstant ? null : 'record-stops-at-end';
  // (a reflection's tail stands over the trace past it, and its echoes fall later: these two read ends without one)
  if (dark && noFallAtEnd(s, endM) && !markerInNoise(s, endM, seenToM)) return 'no-fall-at-end';
  if (dark && fallsAgainPastEnd(s, endM)) return 'falls-again-past-end';
  return fiberGoesOnPastEnd(s, endM, clearFromM) ? 'fiber-goes-on-past-end' : null;
}

/** How far a pulse-wide stretch must stand over the median past the end, and over any other such stretch there (dB). */
const SPIKE_DB = 5, SPIKE_ALONE_DB = 2;

/**
 * A lone reflection past an end that has none (display m), or null: the far end of a fiber whose light past a splitter is
 * under the noise shows as a spike out of it. A broken fiber has nothing at its expected length to reflect.
 */
export function loneSpikePast(s: FallSamples, endM: number): number | null {
  const W = Math.max(1, Math.round(s.pulseWidthM / s.dx)), from = indexOf(s, endM) + 2 * pulseSamples(s), at: number[] = [], v: number[] = [];
  for (let i = from; i + W <= s.n; i += Math.max(1, W >> 1)) {
    let p = 0;
    for (let k = i; k < i + W; k++) p += 10 ** (s.trace[k] / 5);
    at.push(s.x0M + (i + W / 2) * s.dx); v.push(5 * Math.log10(p / W));
  }
  if (v.length < 8) return null;
  let top = 0;
  for (let i = 1; i < v.length; i++) if (v[i] > v[top]) top = i;
  let next = -Infinity;
  for (let i = 0; i < v.length; i++) if (Math.abs(at[i] - at[top]) > 4 * s.pulseWidthM && v[i] > next) next = v[i];
  return v[top] - medianOf(v, 0, v.length) > SPIKE_DB && v[top] - next > SPIKE_ALONE_DB ? at[top] : null;
}
