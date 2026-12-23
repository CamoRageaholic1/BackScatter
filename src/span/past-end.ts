/**
 * Events of the OTDR's own table past the end the span stops at: when one reads over a limit, the light got further than that
 * end, or the table is wrong there, so the end is not settled and the fiber is no PASS. What our own analysis finds out there
 * can be the receiver recovering after the open end, and is not asked. Splitters are left out (src/trace/continuity.ts).
 */
import type { AnalyzedTrace, TraceEvent } from '../contract.js';
import { isSplitter, pulseWidthOf } from '../trace/continuity.js';
import { fmtDist as fm } from '../units.js';

export function listedPastEnd(t: AnalyzedTrace, endM: number): TraceEvent[] {
  if (t.endM === null) return [];
  return t.events.filter((e) => e.source === 'sor' && e.xM > endM + 2 * pulseWidthOf(t) && e.type !== 'end' && !e.role && !isSplitter(e)
    && !e.flags.includes('beyond-end') && !e.flags.includes('otdr-end-marker'));
}

/** Why the fiber is not graded; overLoss: it is the event's loss that reads over a limit. */
export const pastEndDoubt = (e: TraceEvent, endM: number, overLoss: boolean): string =>
  `The OTDR lists an event at ${fm(e.xM)} (${e.id}) that reads over a limit, past the end of the fiber found on this trace (${fm(endM)}): the trace does not show which of the two is right. The fiber is not graded.${overLoss ? ' If it is a splitter (a 1:2 reads about 3.5 dB), label it as one.' : ''} Look at the trace there, and shoot again with more averaging or from the far end.`;
