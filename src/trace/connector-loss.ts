/**
 * The loss of an event the samples show light past, where the event table and the analysis give none (an event taken as the
 * far end, or under the OTDR's end marker): the step between the fiber before it and the fiber after it, both brought to the
 * event along the fiber's nominal fall. Null when either side is too short, too noisy, or not shown to be fiber.
 */
import { fallReads } from './end-doubt.js';
import { reading, type FallSamples } from './last-fall.js';

/** A loss known no better than this (dB, one standard error) says nothing against a limit of 0.75 dB. */
const WORST_SE_DB = 0.15;

export function lossAcross(s: FallSamples, xM: number, beforeM: number, afterM: number): { lossDb: number; seDb: number } | null {
  const at = (m: number) => Math.round((m - s.x0M) / s.dx), W = Math.max(1, Math.round(s.pulseWidthM / s.dx)), k = at(xM);
  const most = Math.max(256, 16 * W), b = k - 2 * W, a = Math.max(5 + 2 * W, at(beforeM) + 4 * W, b - most), end = Math.min(s.n, at(afterM) - 2 * W);
  if (b - a < 16) return null;
  const perSample = (s.nominalDbKm / 1000) * s.dx, before = reading(s.trace, a, b);
  // (nearest first: the receiver's recovery from the reflection is no fiber, so each start further on leaves more of it out)
  for (const gap of [4, 8, 16, 32]) {
    const p = k + gap * W + 4, q = Math.min(end, p + most);
    if (q - p < 32) return null;
    // (the slope is read over as much as there is; the level over the nearest part of it)
    let fiber = false;
    for (let to = end; !fiber && to - p >= 32; to = p + ((to - p) >> 1)) fiber = fallReads(s, s.x0M + p * s.dx, s.x0M + to * s.dx) === 'fiber';
    if (!fiber) continue;
    const after = reading(s.trace, p, q), seDb = Math.hypot(before.se, after.se);
    if (seDb > WORST_SE_DB) return null;
    return { lossDb: before.med - after.med - perSample * ((p + q) / 2 - (a + b) / 2), seDb };
  }
  return null;
}
