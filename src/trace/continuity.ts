/**
 * Continuity: does this trace show the fiber reaching its expected far end? The one place that decides
 * "cannot tell", for every surface that gives a verdict: the fault finding (/v1/ask, MCP, the agent),
 * the grade (/v1/traces/:id/grade with an expected length), the fiber PDF and CSV, and the cable batch.
 *
 *   reaches      the light is seen to the expected far end (or the trace runs past the range)
 *   break        the light ends short of it, cleanly: no continuity (FAIL)
 *   cannot_tell  the light is seen only short of it, at an end that is not proof of a break: the trace
 *                fades into the noise there, or the OTDR's end is not seen on the trace, or the far end
 *                could be past what the shot can see. Never a PASS, never a break.
 *
 * The analysis (src/trace/analyze.ts) sets the flags read here; see test/end-grid.test.ts.
 */
import type { AnalyzedTrace, TraceEvent } from '../contract.js';

export type Continuity = 'reaches' | 'break' | 'cannot_tell';

/** An OTDR end the trace does not show light reaching: the fiber is seen only to the engine's end. */
export const notSeenOnTrace = (e: TraceEvent): boolean => e.flags.includes('end-not-seen-on-trace');

/** An end that is not proof of a break: a fade into the noise, an OTDR end not seen on the trace, or an end the analysis could not confirm. */
export const endUnconfirmed = (e: TraceEvent): boolean =>
  e.flags.includes('in-noise') || e.flags.includes('near-noise') || e.flags.includes('end-unconfirmed') || notSeenOnTrace(e);

/** The end of the light the analysis found, as an event on the labeled view (the end pickFaultEvent uses). */
export function lightEndOf(t: AnalyzedTrace): TraceEvent | null {
  const ends = (t.events ?? []).filter((e) => e.type === 'end' && !e.flags.includes('beyond-end') && !e.flags.includes('ignored') && e.role !== 'ghost');
  return ends.find((e) => e.source === 'sor') ?? ends[0] ?? null;
}

/** How far this trace shows light, for an end event (display m): the engine's end when the OTDR's end is not seen on the trace. */
export function seenToM(t: AnalyzedTrace, e: TraceEvent): number {
  return notSeenOnTrace(e) ? (t.engineEvents ?? []).find((x) => x.type === 'end')?.xM ?? e.xM : e.xM;
}

/** Continuity against an expected far end (display m) with its tolerance; null without one. */
export function continuityOf(t: AnalyzedTrace, expectedEndM: number | null, tolM: number): Continuity | null {
  if (expectedEndM === null) return null;
  const end = lightEndOf(t);
  if (!end || seenToM(t, end) >= expectedEndM - tolM) return 'reaches';
  return endUnconfirmed(end) ? 'cannot_tell' : 'break';
}
