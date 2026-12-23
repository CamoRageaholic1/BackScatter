/**
 * The strongest reflection in the samples that no event stands for: a connector in no table that our own analysis passed over,
 * because the record runs hardly past the fiber (the engine then takes the fiber's level for the noise floor and stops) or
 * because its receiver tail does not look like the engine's reflection. Moves no event and adds none; span/grade.ts gives no
 * PASS over one that reads above the connector's reflectance limit.
 */
import type { FallSamples } from './last-fall.js';
import { slidingWindow } from './sliding-window.js';

export interface UnlistedReflection { xM: number; reflDb: number; saturated?: true }

/** The least height (dB): lower ones are not told from the noise and a gain. */
const LEAST_RISE_DB = 3;
/** The top stands this many standard deviations of the fiber before it over that fiber. */
const CLEAR_SD = 8;

/**
 * The strongest echo the other reflections of a trace can give (dB): it has met three of them. A saturated one can be far
 * stronger than it reads (a reflector at the end of a PON fiber gives about -1 dB), so it gives no bound.
 */
export function strongestEchoDb(others: readonly { reflDb: number | null; saturated?: boolean }[]): number {
  if (others.some((o) => o.saturated)) return Infinity;
  return 3 * Math.max(-Infinity, ...others.map((o) => o.reflDb ?? -Infinity));
}

/**
 * events: every listed event (display m); reflOf: the reflectance of a height over the backscatter (dB); isEcho: whether an
 * echo of the listed reflections and the given ones can fall at a place. Read from fromM to toM (display m).
 * pastEnd: read past the end of the light, where a height stands over the noise and not over the fiber, so it says nothing of
 * the strength (the place alone tells an echo), and where a peak has to stand clear of the noise's own peaks: the noise of a
 * unit that cuts off below zero lies flat with single high samples in it.
 */
export function unlistedReflection(s: FallSamples, events: readonly { xM: number; reflDb: number | null; saturated: boolean }[], fromM: number, toM: number, reflOf: (heightDb: number) => number | null, satDb: number, isEcho: (xM: number, others: number[]) => boolean, pastEnd = false): UnlistedReflection | null {
  const W = Math.max(2, Math.round(s.pulseWidthM / s.dx)), n = Math.max(8, 2 * W), at = (m: number) => Math.round((m - s.x0M) / s.dx), y = s.trace;
  const found: UnlistedReflection[] = [], hi = Math.min(s.n - 1, Number.isFinite(toM) ? at(toM) : s.n);
  let noisePeak = -Infinity;
  if (pastEnd) {
    const from = s.n - 1 - Math.floor((s.n - 1 - at(fromM)) / 4);
    if (s.n - 1 - from < 50) return null;
    const pairs = Float64Array.from({ length: s.n - 1 - from }, (_, j) => Math.min(y[from + j], y[from + j + 1])).sort();
    noisePeak = pairs[Math.floor(0.98 * (pairs.length - 1))];
  }
  const win = slidingWindow(y, s.n);
  for (let i = Math.max(n + W, at(fromM)); i < hi; i++) {
    // (a quick look first: two samples in a row well over the one a pulse width before them)
    const low = Math.min(y[i], y[i + 1]);
    if (!(low > y[i - W] + LEAST_RISE_DB) || !(low > noisePeak + LEAST_RISE_DB)) continue;
    // (against the median of the fiber before it, and only then against its scatter)
    const a = i - W - n, b = i - W, base = win.kth(a, b, n >> 1);
    if (!(low > base + LEAST_RISE_DB)) continue;
    const sd = 1.4826 * win.kthDistance(a, b, n >> 1, base);
    if (!(low > base + Math.max(LEAST_RISE_DB, CLEAR_SD * sd))) continue;
    let top = i;
    for (let j = i; j <= Math.min(hi, i + 2 * W); j++) if (Math.min(y[j], y[j + 1]) > Math.min(y[top], y[top + 1])) top = j;
    // (two samples in a row: one can be the noise)
    const height = Math.min(y[top], y[top + 1]) - base;
    // (a reflection comes down again; a gain stays up)
    let fell = false;
    for (let j = top; !fell && j <= Math.min(s.n - 1, top + 4 * W + 8); j++) fell = y[j] < base + height / 2;
    const xM = s.x0M + i * s.dx, reflDb = fell ? reflOf(height) : null;
    if (reflDb !== null && !events.some((e) => Math.abs(e.xM - xM) <= 2 * s.pulseWidthM + 2 * s.dx)) found.push({ xM, reflDb, ...(y[top] >= satDb - 0.05 ? { saturated: true as const } : {}) });
    i = top + 2 * W;
  }
  const real = found.filter((r) => {
    const others = found.filter((o) => o !== r);
    return (!pastEnd && r.reflDb > strongestEchoDb([...events, ...others])) || !isEcho(r.xM, others.map((o) => o.xM));
  });
  return real.length ? real.reduce((a, b) => (b.reflDb > a.reflDb ? b : a)) : null;
}
