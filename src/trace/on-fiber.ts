/**
 * Whether an event taken as the end of the fiber, or under the OTDR's end marker, is on the fiber: its reflection in the
 * samples, and light past it. An open end has no light after it, so such an event is a connector and is graded
 * (src/span/grade.ts). What falls as fiber and what is a receiver's recovery is decided in one place, end-doubt.ts fallReads.
 */
import { fallReads } from './end-doubt.js';
import { noiseOf, NOISE_SAMPLES, reading, slopeOf, smoothing, type FallSamples } from './last-fall.js';

/** Light past an event is at most this many times as noisy as the light before it, where no slope is shown. */
const QUIET_RATIO = 2.5;
/** The least the samples stand over the level before an event to show its reflection (dB). */
const REFLECTION_SEEN_DB = 1;
/** The least samples of a part of a longer stretch that is judged on its own. */
const PART_SAMPLES = 32;

/** What the stretch after an event is: shown to be light in fiber, not decidable, or no sign of light (null). */
export type Past = 'light' | 'maybe' | null;

/** Samples a to b as fallReads reads them: a receiver's recovery is no light, and what it cannot read is not decided. */
function stretch(s: FallSamples, a: number, b: number): Past {
  const r = fallReads(s, s.x0M + a * s.dx, s.x0M + b * s.dx);
  return r === 'fiber' ? 'light' : r === 'unclear' ? 'maybe' : null;
}

/** A long stretch that can have events in it: light when one part of it is, and what comes before that part is no recovery. */
function partsOf(s: FallSamples, a: number, b: number): Past {
  let maybe = false;
  for (let parts = 1; parts <= 8; parts *= 2) for (let i = 0; i < parts; i++) {
    const p = a + Math.floor(((b - a) * i) / parts), q = a + Math.floor(((b - a) * (i + 1)) / parts);
    if (parts > 1 && q - p < PART_SAMPLES) continue;
    const k = stretch(s, p, q);
    // (the last part of a recovery levels off)
    if (k === 'light' && (i === 0 || stretch(s, a, p) !== null)) return 'light';
    if (k === 'light' || (parts === 1 && k === 'maybe')) maybe = true;
  }
  return maybe ? 'maybe' : null;
}

/** The slope of samples a to b (dB per km) and how well it is known (two standard errors, the noise's correlation counted). */
function slopeAndOff(s: FallSamples, a: number, b: number): { dbKm: number; off: number } | null {
  const v = slopeOf(s, a, b);
  return v && { dbKm: v.dbKm, off: 2 * v.se * smoothing(s, a, b, v.dbKm) };
}

/**
 * Samples a to b fall as fiber does, the same in both halves. A recovery and the floor after it do so only on average: the
 * first half falls faster, and the second is flat or drifts by less than half of what fiber falls. Null when the whole does
 * not read as falling fiber.
 */
function fallsThroughout(s: FallSamples, a: number, b: number): Past {
  const all = slopeAndOff(s, a, b);
  if (!all || !(all.dbKm - all.off > 0) || stretch(s, a, b) !== 'light') return null;
  const mid = (a + b) >> 1, one = slopeAndOff(s, a, mid), two = slopeAndOff(s, mid, b);
  const same = !!one && !!two && Math.abs(one.dbKm - two.dbKm) <= Math.hypot(one.off, two.off) && two.dbKm - two.off > 0 && two.dbKm + two.off >= s.nominalDbKm / 2;
  return same && stretch(s, a, mid) === 'light' && stretch(s, mid, b) === 'light' ? 'light' : 'maybe';
}

/** Samples a to b fall no more from their first half to their second than fiber does. */
function level(s: FallSamples, a: number, b: number): boolean {
  const mid = (a + b) >> 1;
  return Math.abs(reading(s.trace, a, mid).med - reading(s.trace, mid, b).med) < 0.2 + (s.maxDbKm * (b - a) * s.dx) / 2000;
}

/**
 * A stretch too short to show its slope can still be light when it is level, no higher than the fiber before the event and
 * about as quiet, and the record ends in a floor lower and far noisier than it: a floor does not get noisier by falling. It is
 * judged on as much of it as stays quiet: a recovery and fiber look the same over a short stretch.
 */
function quietThenNoisy(s: FallSamples, a: number, b0: number, before: number, noise: number, W: number): Past {
  const y = s.trace, w = Math.max(64, 4 * W);
  if (b0 + w > s.n || b0 - a < PART_SAMPLES) return null;
  const p = reading(y, a, b0).med, own = noiseOf(y, a, b0, W);
  if (p > before + 0.5 || !level(s, a, b0) || !(own > 0)) return null;
  // (light 5 dB lower on the display is 10 times as noisy)
  if (own > 3 * noise * 10 ** (Math.max(0, before - p) / 5)) return null;
  if (p - reading(y, s.n - w, s.n).med < 2 || noiseOf(y, s.n - w, s.n, W) <= 5 * own) return null;
  let b = b0;
  while (b + w <= s.n && p - reading(y, b, b + w).med < 3 && noiseOf(y, b, b + w, W) <= 2 * own) b += w;
  return stretch(s, a, b);
}

/**
 * What the samples show past the event at xM (display m): 'light', so it is on the fiber and not its end; 'maybe', when what
 * follows can be fiber or the receiver's slow recovery after an open end; null with no reflection of its own or no sign of
 * light. provenM (display m) is how far the analysis proves light, null on a record that is lit to its end. Read from more
 * than max(4 pulse widths, 50 m) past the event on: nearer, the marker can just be a little off.
 */
export function pastEvent(s: FallSamples, xM: number, provenM: number | null): Past {
  const y = s.trace, W = Math.max(1, Math.round(s.pulseWidthM / s.dx)), k = Math.round((xM - s.x0M) / s.dx), w = Math.max(16, 4 * W);
  const past = k + Math.max(4 * W, Math.ceil(50 / s.dx));
  if (k - 2 * W - w < 5 || past >= s.n) return null;
  const before = reading(y, k - 2 * W - w, k - 2 * W), noise = noiseOf(y, k - 2 * W - w, k - 2 * W, W);
  let top = -Infinity;
  // (the middle of three: one noisy sample is no reflection)
  for (let i = k - W; i + 2 < Math.min(s.n, k + 2 * W + 3); i++) top = Math.max(top, Math.min(Math.max(y[i], y[i + 1]), Math.max(y[i + 1], y[i + 2]), Math.max(y[i], y[i + 2])));
  if (top - before.med < Math.max(REFLECTION_SEEN_DB, 4 * noise)) return null;
  let maybe = false;
  const light = (p: Past): boolean => { if (p === 'maybe') maybe = true; return p === 'light'; };
  if (provenM !== null && provenM > s.x0M + past * s.dx && light(partsOf(s, past, Math.min(s.n, Math.round((provenM - s.x0M) / s.dx))))) return 'light';
  const after = Math.min(s.n, past + Math.max(w, NOISE_SAMPLES)), own = noiseOf(y, k + 4 * W, after, W);
  // (as quiet as the fiber before the event: a floor less than 3 dB under light is several times as noisy as it)
  const quiet = own <= QUIET_RATIO * noise;
  if (provenM === null) {
    if (quiet && after - k - 4 * W >= W + 8 && before.med - reading(y, k + 4 * W, after).med < 3 && level(s, k + 4 * W, after) && light(stretch(s, k + 4 * W, after))) return 'light';
    // (from the end of the record back: another event on the way can break the straight line)
    for (let end = s.n; end - 16 > past; end = past + ((end - past) >> 1)) if (light(fallsThroughout(s, past, end))) return 'light';
  } else if (quiet && light(fallsThroughout(s, past, s.n))) return 'light';
  if (light(quietThenNoisy(s, k + 4 * W, past + w, before.med, noise, W))) return 'light';
  return maybe ? 'maybe' : null;
}
