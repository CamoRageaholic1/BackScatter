/**
 * How well the samples can read an event's loss: one standard error (dB), from the scatter of the trace on either side of it.
 * A loss is the step between two straight lines read up to the event, and the noise sets how well each is known there. The
 * grade (src/span/grade.ts) never fails a loss that is over its limit by less than its own noise.
 */
import { slopeOf, smoothing, type FallSamples } from './last-fall.js';

/** The longest stretch read on one side: 8 pulse widths, at least 64 samples and at most 4,096 (bounded work). */
const SIDE_W = 8, SIDE_SAMPLES = 64, SIDE_MOST = 4096;
/** The least samples a side needs to say anything about its noise. */
const LEAST_SAMPLES = 8;

/** One standard error of the loss at xM, or null when a side has too few samples; the sides end at the neighboring events. */
export function lossNoiseDb(s: FallSamples, xM: number, beforeM: number, afterM: number): number | null {
  const W = Math.max(1, Math.ceil(s.pulseWidthM / s.dx)), most = Math.min(SIDE_MOST, Math.max(SIDE_SAMPLES, SIDE_W * W));
  const at = (m: number) => Math.round((m - s.x0M) / s.dx), k = at(xM);
  // (the event itself takes a pulse width before its place at most, and two after it)
  const scatter = (a: number, b: number): number => {
    const v = b - a >= LEAST_SAMPLES ? slopeOf(s, a, b, LEAST_SAMPLES) : null;
    return v ? v.sd * smoothing(s, a, b, v.dbKm) : Infinity;
  };
  // (the quieter half says what the noise is: a reflection's tail, or an event no table lists, sits in one of them. A fitted
  // line is known half as well at its end as in its middle)
  const side = (a: number, b: number): number | null => {
    const h = (a + b) >> 1, sd = h - a >= LEAST_SAMPLES ? Math.min(scatter(a, h), scatter(h, b)) : scatter(a, b);
    return Number.isFinite(sd) ? (2 * sd) / Math.sqrt(b - a) : null;
  };
  const l = side(Math.max(0, at(beforeM) + 2 * W, k - W - most), k - W), r = side(k + 2 * W, Math.min(s.n, at(afterM) - W, k + 2 * W + most));
  return l === null || r === null ? null : Math.hypot(l, r);
}
