/**
 * Whether an event reflects: the one place that decides it, for the grade, the limits, the loss budget, the cable list, the bend
 * check, the baseline and the two-way average.
 *
 * An OTDR says it twice, with the event's code and with a reflectance number, and the two can disagree: many units write a number for
 * every event, also for one they coded non-reflective (-64.8, -80 or -81 dB: a placeholder, or the least they can read). Taken for a
 * reflection it put a splice under the connector limit, and 0.46 dB passed. So for an event coded non-reflective:
 *  - a number of PLACEHOLDER_DB or lower is no reflection: a splice;
 *  - above it the samples decide (peakInSamples): a reflection of that strength either stands there or it does not;
 *  - where they cannot tell, it is `unclear`: over the splice limit and within the connector's nothing is graded (span/grade.ts).
 * A person's label wins over all of it (countsAsConnector).
 */
import type { TraceEvent } from '../contract.js';
import type { FallSamples } from './last-fall.js';
import { median } from './levels.js';

/** Of an event coded non-reflective: a number this low (dB) is a placeholder. The weakest reflections of a good angled connector lie there too. */
export const PLACEHOLDER_DB = -60;
/** flags the analysis sets on an event coded non-reflective that carries a number */
export const NO_REFLECTION = 'coded-non-reflective', REFLECTION_UNCLEAR = 'reflection-unclear';

/** yes, no, or unclear: the OTDR's code and its number disagree and the samples do not tell. */
export function reflectionOf(e: TraceEvent): 'yes' | 'no' | 'unclear' {
  if (e.type === 'front' || e.saturated) return 'yes';
  if (e.flags.includes(NO_REFLECTION)) return 'no';
  if (e.flags.includes(REFLECTION_UNCLEAR)) return 'unclear';
  if (e.type === 'reflective') return 'yes';
  if (e.reflDb === null) return 'no';
  return e.type === 'nonreflective' && e.reflDb <= PLACEHOLDER_DB ? 'no' : 'yes';
}
export const isReflective = (e: TraceEvent): boolean => reflectionOf(e) !== 'no';

/** Held to the connector limit: by a person's label, else by its reflection. */
export const countsAsConnector = (e: TraceEvent): boolean =>
  e.role === 'patch' || e.role === 'launch' ? true : e.role === 'splice' || e.role === 'bend' ? false : e.type === 'launch' || isReflective(e);

/** The height (dB on the display) a reflection of reflDb stands over the backscatter, as the analysis reads it the other way round. */
export const heightOfReflection = (reflDb: number, bscDb: number, pulseNs: number): number => 5 * Math.log10(1 + 10 ** ((reflDb - bscDb - 10 * Math.log10(pulseNs)) / 10));

/** A height must stand this many times the scatter of the fiber before it, and this much (dB), to be told from the noise. */
const CLEAR_SD = 5, LEAST_DB = 0.1;

/**
 * Whether the samples show the reflection of heightDb the number claims at xM: true, false (a peak of that height would stand clear of
 * the noise, and there is none), or null where it cannot be told: too low for the noise, too little fiber before it, or another
 * reflection so close that its peak or tail is in the way, or an event whose own loss (lossDb) hides so small a peak.
 */
export function peakInSamples(s: FallSamples, xM: number, heightDb: number, lossDb: number, reflectionsM: readonly number[]): boolean | null {
  const W = s.pulseWidthM, at = (m: number) => Math.round((m - s.x0M) / s.dx), w = Math.max(2, Math.round(W / s.dx));
  // (one within a pulse width is this very reflection, as the other list has it)
  if (reflectionsM.some((r) => { const d = Math.abs(r - xM); return d > W + 2 * s.dx && d < 4 * W + 4 * s.dx; })) return null;
  const from = Math.max(0, at(xM) - 2 * w - Math.max(12, 3 * w)), to = at(xM) - 2 * w, end = Math.min(s.n - 2, at(xM) + 2 * w + 2);
  if (to - from < 8 || end <= at(xM) + w) return null;
  const y = s.trace, before = Array.from({ length: to - from }, (_, i) => y[from + i]), base = median(before), sd = 1.4826 * median(before.map((v) => Math.abs(v - base)));
  if (!Number.isFinite(base) || !Number.isFinite(sd)) return null;
  // (two samples in a row: one can be the noise)
  let top = to;
  for (let i = to; i <= end; i++) if (Math.min(y[i], y[i + 1]) > Math.min(y[top], y[top + 1])) top = i;
  const height = Math.min(y[top], y[top + 1]) - base, clear = Math.max(LEAST_DB, CLEAR_SD * sd);
  // (half of what the number claims is enough to believe it, and what is clear of the noise must come down again: a gain stays up)
  if (height >= clear && height >= heightDb / 2) {
    for (let j = top; j <= Math.min(s.n - 1, top + 4 * w + 8); j++) if (y[j] < base + height / 2) return true;
    return null;
  }
  // (the light behind the event is lower by its loss, and that takes as much off the peak: what is left has to be clear, or nothing is proven)
  // (and a clear peak lower than the number claims is one all the same: cut off at the top of the scale, say)
  return height < clear && (heightDb - Math.max(0, lossDb)) / 2 >= clear ? false : null;
}
