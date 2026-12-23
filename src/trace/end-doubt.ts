/**
 * Why the end the analysis placed is not proof of a break, read on the samples alone. A break is a fall to the noise floor
 * after which nothing follows; each check below is one way the samples say otherwise. They matter only where the answer would
 * be a break (continuity.ts): a doubted end is then cannot tell. They never make a fiber reach.
 */
import { fallsAsFiber, lastFallM, reading, slopeOf, smoothing, SMOOTHING_MOST, STEP_SIDE_SAMPLES, type FallSamples } from './last-fall.js';
import { shownFlat } from './last-run-floor.js';
import { slidingWindow } from './sliding-window.js';

export type EndDoubt = 'record-stops-at-end' | 'no-fall-at-end' | 'falls-again-past-end' | 'fiber-goes-on-past-end' | 'record-ends-in-tail';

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
function fallsAgainPastEnd(s: FallSamples, endM: number, clearFromM: number): boolean {
  // (the last fall as it stands: the stricter reading is for proving light, and here the doubt is the safe side)
  const last = lastFallM(s, false);
  if (last === null || last <= endM + Math.max(4 * s.pulseWidthM, 50)) return false;
  if (shownFlat(s.trace, indexOf(s, endM) + 2 * pulseSamples(s), indexOf(s, last), s.dx)) return false;
  // (nor when it is the receiver recovering: with a reflection's tail at the end, the stretch must read as fiber)
  const reads = fallReads(s, Math.max(endM + 2 * s.pulseWidthM, clearFromM), last);
  return clearFromM > endM ? reads === 'fiber' : reads !== 'steeper';
}

/**
 * The most a stretch falls (dB per km) and can still be fiber. The event search's gate is wider for multimode (9 at 850 nm and
 * more), where a receiver's recovery at 6 or 7 would pass for fiber. Single-mode keeps its 1.5.
 */
const steepestFiberDbKm = (s: FallSamples): number => Math.min(s.maxDbKm, 1.5 * s.nominalDbKm + 1.2);

/**
 * How samples from one place to another fall against what fiber can (two standard errors either way). After an open end a real
 * receiver recovers over hundreds of meters, from 40 dB per km and more down to 5 to 10: 'steeper', or 'unclear' where the
 * noise hides the slope. Past a reflection only 'fiber' is light.
 */
export function fallReads(s: FallSamples, fromM: number, toM: number, slopeReads = slopeReadsOf): 'fiber' | 'steeper' | 'unclear' {
  const a = Math.max(0, indexOf(s, fromM)), b = Math.min(s.n, indexOf(s, toM)), mid = (a + b) >> 1, whole = slopeReads(s, a, b);
  if (whole === 'flat') return 'unclear';
  // (a tail and the floor after it fall as fiber does on average: neither half may be a tail)
  return whole === 'fiber' && (slopeReads(s, a, mid) === 'steeper' || slopeReads(s, mid, b) === 'steeper') ? 'unclear' : whole;
}

type SlopeReads = (s: FallSamples, a: number, b: number) => 'fiber' | 'steeper' | 'flat' | 'unclear';
/** slopeReadsOf that reads no stretch twice, for the readings of one trace. */
function slopeReadsOnce(): SlopeReads {
  const read = new Map<string, ReturnType<SlopeReads>>();
  return (s, a, b) => { const k = `${a} ${b}`; let v = read.get(k); if (v === undefined) read.set(k, (v = slopeReadsOf(s, a, b))); return v; };
}

function slopeReadsOf(s: FallSamples, a: number, b: number): ReturnType<SlopeReads> {
  const v = b > a ? slopeOf(s, a, b, 8) : null;
  if (!v) return 'unclear';
  const most = steepestFiberDbKm(s);
  // (flat, shown: a noise floor, or a tail that has run out on it. Fiber falls. A slope read no better than the most fiber
  // falls says nothing)
  const read = (off: number) => (v.dbKm + 1.5 * off < s.nominalDbKm / 2 ? 'flat' : v.dbKm - off > most ? 'steeper' : off <= most && v.dbKm + off <= most ? 'fiber' : 'unclear');
  // (the noise's correlation takes long to read, and a wider error only ever moves a reading on towards 'unclear': where the
  // least and the most it can still be read the same, so does it)
  const settled = (least: number, most: number) => read(2 * v.se * least) === read(2 * v.se * most);
  const is = read(2 * v.se * (settled(1, SMOOTHING_MOST) ? 1 : smoothing(s, a, b, v.dbKm, settled)));
  // (a tail falls all along; a loss on the way is one step, and says nothing about the fiber on either side)
  return is === 'steeper' && !fallsAllAlong(s, a, b) ? 'unclear' : is;
}

/** Every quarter of samples a to b lies lower than the one before by a fair part of the whole fall. */
function fallsAllAlong(s: FallSamples, a: number, b: number): boolean {
  const q = [0, 1, 2, 3].map((i) => Float64Array.from({ length: Math.max(1, (b - a) >> 2) }, (_, j) => s.trace[a + (((b - a) * i) >> 2) + j]).sort()[(b - a) >> 3]);
  const all = q[0] - q[3];
  return all > 0 && [1, 2, 3].every((i) => q[i - 1] - q[i] > 0.12 * all);
}

/** Some stretch from one place to another, whole or a half, quarter or eighth of it, reads as fiber (a splice in it, or the start of a tail, bends the whole). */
function fiberIn(s: FallSamples, fromM: number, toM: number): boolean {
  const most = steepestFiberDbKm(s);
  for (let parts = 1; parts <= 8; parts *= 2) for (let i = 0, d = (toM - fromM) / parts; i < parts; i++) {
    const a = Math.max(0, indexOf(s, fromM + i * d)), b = Math.min(s.n, indexOf(s, fromM + (i + 1) * d)), v = b > a ? slopeOf(s, a, b, 8) : null;
    // (the slope first: the noise's correlation takes long to read and only widens the error)
    if (v && 2 * v.se <= most && v.dbKm + 2 * v.se <= most && fallReads(s, fromM + i * d, fromM + (i + 1) * d) === 'fiber') return true;
  }
  return false;
}

/** The least stretch (pulse widths) past a reflection that can show a tail: nearer, every receiver is still recovering, on a fiber that goes on too. */
const TAIL_SHOWN_W = 16;

/** Keeps the reflections (display m) that are not the echo of another, at twice its distance: an echo starts no receiver tail. */
export const notAnEcho = (pulseWidthM: number) => (x: number, _: number, all: number[]): boolean => !all.some((y) => Math.abs(2 * y - x) < 4 * pulseWidthM);

/**
 * Whether a reflection as strong as the one at xM (within 3 dB at the top) stands further on: light reaches it, so the fiber
 * does not end at xM. (An echo has come back over both ends and is far weaker.)
 */
export function strongReflectionAfter(s: FallSamples, xM: number): boolean {
  const W = pulseSamples(s), a = Math.max(0, indexOf(s, xM)), split = a + 4 * W;
  // (three samples in a row, so that one crest of the noise is no reflection)
  const top = (from: number, to: number) => { let v = -Infinity; for (let i = from; i + 2 < Math.min(s.n, to); i++) v = Math.max(v, Math.min(s.trace[i], s.trace[i + 1], s.trace[i + 2])); return v; };
  return top(split, s.n) >= top(a, split) - 3;
}

/**
 * The middle one of the slopes of the stretch's four quarters, dB per km; null on too few samples. Fiber falls evenly: a slope
 * that one part of the stretch makes alone is light folded back from past the range, or a tail, and not the fiber.
 */
export function middleSlope(s: FallSamples, fromM: number, toM: number): number | null {
  const q = (toM - fromM) / 4, v = [0, 1, 2, 3].map((i) => slopeWithin(s, fromM + i * q, fromM + (i + 1) * q)?.dbKm);
  if (v.some((x) => x === undefined)) return null;
  const [, b, c] = (v as number[]).sort((x, y) => x - y);
  return (b + c) / 2;
}

/** How far (pulse widths) before an event's position its reflection is looked for. */
const RISE_BACK_W = 8;

/**
 * Where the fiber before the event at xM (display m) stops being readable: xM, or half a pulse width before its own reflection
 * starts to rise, when the event is placed inside it. A line fitted over that rise reads a fiber better than it is. Only the
 * rise nearest to the event, and never one at or before afterM (the event before it): a loss there belongs to the span.
 */
export function clearOfRiseM(s: { y: ArrayLike<number>; dx: number; x0: number }, xM: number, pulseWidthM: number, afterM: number): number {
  const at = (m: number) => Math.round((m - s.x0) / s.dx), W = Math.max(1, Math.round(pulseWidthM / s.dx)), w = Math.max(12, 2 * W);
  const b = Math.min(s.y.length - 1, at(xM)), a = Math.max(b - Math.max(8, RISE_BACK_W * W), at(afterM) + 2 * W), from = a - w - 32;
  if (from < 0 || a >= b) return xM;
  // (the scatter from sample to sample, so that a slope or a step does not count as noise)
  const steps = Float64Array.from({ length: a - from }, (_, i) => Math.abs(s.y[from + i + 1] - s.y[from + i])).sort(), over = Math.max(0.3, (6 * 1.4826 * steps[steps.length >> 1]) / Math.SQRT2);
  // (w is even)
  const win = slidingWindow(s.y), h = w >> 1;
  const up = (i: number) => { const ref = (win.kth(i - w, i, h - 1) + win.kth(i - w, i, h)) / 2 + over; return s.y[i] > ref && s.y[i + 1] > ref; };
  // (from half a pulse width past the event: placed at the foot of its own rise, that rise is the nearest)
  let i = Math.min(b + (W >> 1) + 1, s.y.length - 2);
  while (i >= a && !up(i)) i--;
  if (i < a) return xM;
  while (i > a && up(i - 1)) i--;
  return Math.min(xM, s.x0 + i * s.dx - pulseWidthM / 2);
}

/** The slope from fromM to toM (display m), dB per km, and how far off it can be (two standard errors); null on too few samples. */
export function slopeWithin(s: FallSamples, fromM: number, toM: number): { dbKm: number; offDbKm: number } | null {
  const a = Math.max(0, indexOf(s, fromM)), b = Math.min(s.n, indexOf(s, toM)), v = b > a ? slopeOf(s, a, b) : null;
  return v && { dbKm: v.dbKm, offDbKm: 2 * v.se * smoothing(s, a, b, v.dbKm) };
}

/**
 * What the trace shows from a reflection at xM to the end of a record at toM (display m): 'fiber' when the later half falls as
 * fiber does; 'tail' when it is the receiver recovering, steeper than fiber to the end or run out on a flat floor; else 'unclear'.
 */
export function pastReflection(s: FallSamples, xM: number, toM: number): 'fiber' | 'tail' | 'unclear' {
  const slopeReads = slopeReadsOnce(), from = xM + 2 * s.pulseWidthM, a = Math.max(0, indexOf(s, from)), b = Math.min(s.n, indexOf(s, toM)), later = slopeReads(s, (a + b) >> 1, b);
  if (fallReads(s, (from + toM) / 2, toM, slopeReads) === 'fiber') return 'fiber';
  if (toM - xM < TAIL_SHOWN_W * s.pulseWidthM) return 'unclear';
  if (later === 'steeper') return 'tail';
  // (a tail that starts far steeper than it goes on is read over its first part)
  if (later === 'flat' && [2, 4, 8, 16].some((p) => slopeReads(s, a, a + Math.floor((b - a) / p)) === 'steeper')) return 'tail';
  // (the one reading of the whole before the many of its parts)
  return fallReads(s, from, toM, slopeReads) === 'steeper' && !fiberIn(s, from, toM) ? 'tail' : 'unclear';
}

/**
 * A stretch too short or too noisy to read its slope, that has settled and then falls sharply where the proof ends: a
 * recovering receiver only gets flatter, so what falls away again was light. Not for a stretch whose later part is shown
 * steeper than fiber: that is a tail, wherever it stops.
 */
function settledThenFalls(s: FallSamples, fromM: number, toM: number): boolean {
  const W = pulseSamples(s), a = indexOf(s, fromM), b = indexOf(s, toM) - W, later = b - ((b - a) >> 2);
  if (b - a < 4 * W || later + 8 > b || b + 5 * W > s.n) return false;
  if (slopeReadsOf(s, (a + b) >> 1, b) === 'steeper' || slopeReadsOf(s, later, b) === 'steeper') return false;
  const level = (i: number) => {
    const med = medianOf(s.trace, i, i + 2 * W), off = Float64Array.from({ length: 2 * W }, (_, j) => Math.abs(s.trace[i + j] - med)).sort()[W];
    return { med, se: (1.2533 * 1.4826 * off) / Math.sqrt(2 * W) };
  };
  const end = level(b - 2 * W), past = level(b + 3 * W), before = level(b - 4 * W);
  const fall = end.med - past.med, se = Math.hypot(end.se, past.se);
  return fall > Math.max(3, 5 * se) && fall > 4 * Math.max(0, before.med - end.med);
}

/** The least rise (dB) read as a reflection in the samples. */
const RISE_DB = 3;

/** Where the samples before toM (display m) rise as a reflection does, listed as an event or not: a break's own can be in no list. */
export function risesBefore(s: FallSamples, toM: number): number[] {
  const y = s.trace, W = pulseSamples(s), h = Math.max(4, 2 * W), end = Math.min(s.n, indexOf(s, toM)), out: number[] = [];
  for (let a = 2 * W + 5; a + 2 * h <= end; a += h) {
    const level = Float64Array.from({ length: h }, (_, i) => y[a + i]).sort()[h >> 1] + RISE_DB;
    // (two samples in a row: one can be the noise)
    for (let i = a + h; i < a + 2 * h; i++) if (y[i] > level && y[i + 1] > level) { out.push(s.x0M + i * s.dx); break; }
  }
  return out;
}

/**
 * How far a proof of light that runs to toM (display m) holds, given the reflections on the trace. The proof reads two pulse
 * widths at a time, where a receiver recovering at 10 dB per km looks like fiber. Past a reflection the light goes on only
 * where some stretch after it, read whole, falls as fiber does; else the proof ends at that reflection. reflectionsM: the
 * listed ones; those the samples show are added.
 */
export function beforeTailM(s: FallSamples, toM: number, reflectionsM: number[]): number {
  const seen = risesBefore(s, toM), near = 2 * s.pulseWidthM;
  let to = toM, row = false;
  for (const x of [...reflectionsM, ...seen].sort((a, b) => b - a)) {
    const from = x + near;
    // (the same reflection's rise, just before its top: the proof ends at the rise)
    if (from >= to) { if (to < toM) to = Math.min(to, x); continue; }
    if (fiberIn(s, from, to) || settledThenFalls(s, from, to)) return row ? fiberUpToM(s, from, to) : to;
    to = x;
    row = !seen.some((r) => Math.abs(r - x) <= near);
  }
  return row ? fiberUpToM(s, s.x0M, to) : to;
}

/**
 * The first of samples start to end where the trace leaves the line it has from a to start by more than the noise and 0.3 dB (h samples
 * at a time), 'on' when it stays on it, 'hidden' where the noise hides a step of 1 dB. What fiber falls is taken out first: over
 * a long window at 850 nm it would count as noise.
 */
function offLine(s: FallSamples, a: number, start: number, end: number, h: number): number | 'on' | 'hidden' {
  if (start - a < 16) return 'hidden';
  const flat = Float64Array.from({ length: end - a }, (_, i) => s.trace[a + i] + (s.nominalDbKm / 1000) * s.dx * i);
  const line = reading(flat, 0, start - a), off = 4 * line.se * Math.sqrt(1 + (start - a) / h);
  if (off > 1) return 'hidden';
  const win = slidingWindow(flat), m = h >> 1, median = (u: number) => (h % 2 ? win.kth(u, u + h, m) : (win.kth(u, u + h, m - 1) + win.kth(u, u + h, m)) / 2);
  for (let u = start - a; u + h <= end - a; u++) if (Math.abs(median(u) - line.med) > Math.max(0.3, off)) return a + u;
  return 'on';
}

/**
 * A reflection listed where the samples show none is a place in a table, no light: the last place up to it where the trace
 * itself falls as fiber does, looked for from it back in steps that double, or fromM. That check sees no step in the last
 * samples of its stretch (a break just before the row), so those are held against the line before them.
 */
function fiberUpToM(s: FallSamples, fromM: number, toM: number): number {
  const W = pulseSamples(s), first = 5 + 2 * W, own = { ...s, maxDbKm: steepestFiberDbKm(s) }, h = Math.max(4, W >> 2);
  for (let back = 0; toM - back > fromM; back = back ? 2 * back : Math.max(s.pulseWidthM, s.dx)) {
    const end = Math.min(s.n, indexOf(s, toM - back)), blind = end - STEP_SIDE_SAMPLES - W;
    if (!fallsAsFiber(own, first, end)) continue;
    const off = offLine(s, Math.max(first, blind - Math.max(64, 4 * W)), blind, end, h);
    return off === 'on' ? toM - back : Math.max(fromM, s.x0M + (off === 'hidden' ? blind : off - W / 2) * s.dx);
  }
  return fromM;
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
 * (the fall is there: at the marker the trace is noise on both sides). provenToM: how far fiber-like backscatter is shown.
 */
export function endDoubtAt(s: FallSamples, endM: number, dark: boolean, markedOverConstant = false, clearFromM = endM, seenToM = endM, provenToM = -Infinity): EndDoubt | null {
  // (light the samples prove well past the end: it did not end there, unless the proof ran down the end's own tail)
  if (provenToM > endM + Math.max(4 * s.pulseWidthM, 50) && fallReads(s, endM + 2 * s.pulseWidthM, provenToM) === 'fiber') return 'fiber-goes-on-past-end';
  if (recordStopsAtEnd(s, endM)) return markedOverConstant ? null : 'record-stops-at-end';
  // (a reflection's tail stands over the trace past it, and its echoes fall later: these two read ends without one)
  if (dark && noFallAtEnd(s, endM) && !markerInNoise(s, endM, seenToM)) return 'no-fall-at-end';
  if (dark && fallsAgainPastEnd(s, endM, clearFromM)) return 'falls-again-past-end';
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
