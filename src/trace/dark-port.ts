/**
 * No light past the OTDR port: from just past the port to the end of the record the trace is flat and as noisy as a floor. Fiber
 * always falls. It shows that no light is seen, not why: an unmated or bad patch cord, a break right at the port, and a pulse
 * too weak for this fiber look the same, so it is never proof of a break.
 */
import { slopeOf, smoothing, type FallSamples } from './last-fall.js';

/** Light over the noise scatters about 0.5 dB; noise itself about 2.4 dB, and over 1 dB when the unit smooths it. */
const FLOOR_SCATTER_DB = 1;

export function darkFromPort(s: FallSamples, portM: number): boolean {
  const a = Math.max(0, Math.round((portM + Math.max(20 * s.pulseWidthM, 50) - s.x0M) / s.dx));
  if (s.n - a < 256) return false;
  const v = slopeOf(s, a, s.n);
  if (!v) return false;
  let same = true;
  for (let i = a + 1; same && i < s.n; i++) same = s.trace[i] === s.trace[a];
  // (a floor the unit writes as one value is as flat as can be)
  if (same) return true;
  const off = 2 * v.se * smoothing(s, a, s.n, v.dbKm);
  return v.sd >= FLOOR_SCATTER_DB && Math.abs(v.dbKm) + off < s.nominalDbKm / 2;
}
