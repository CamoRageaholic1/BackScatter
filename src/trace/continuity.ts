/**
 * Continuity: does this trace show the fiber reaching its expected far end? The one place that decides
 * "cannot tell", for every surface that gives a verdict: the fault finding (/v1/ask, MCP, the agent),
 * the grade (/v1/traces/:id/grade with an expected length), the fiber PDF and CSV, and the cable batch.
 *
 *   reaches      the light is seen to the expected far end, within the allowance for records that are a
 *                little off (2 % of the expected length past the launch cable, at least 50 m) or within the shot's own +/- (one
 *                pulse width, or the sample spacing), and the samples prove light that far (proofOfLightM), with
 *                or without an end found: the OTDR's marker is not light. Never when the expected end is past the
 *                last real sample by more than the shot's +/-, unless the light is seen to end inside the record,
 *                with a fall to the floor after it, within that allowance (pastRecord)
 *   break        the light ends short of it by more than the end tolerance, cleanly: no continuity (FAIL)
 *   cannot_tell  not a break and not reaching, never a PASS: the light is seen short of the far end at an
 *                end that is not proof of a break (a fade, an OTDR end not seen on the trace, an end the
 *                analysis could not confirm), or the shortfall is past the allowance and the shot's +/-
 *                but inside what the pulse cannot resolve (4 pulse widths); or the record ends before the
 *                trace comes down to the noise floor (the range set shorter than the fiber): the light is seen
 *                to the end of the record (an end flagged end-of-record), which proves no break, and with no
 *                floor on the record nothing proves the light reaching either, wherever the record ends; or the
 *                expected end is past the last real sample and no fall is seen before it (no end was found, the
 *                OTDR's marker sits out there, or the record stops where the light does)
 *
 * The end tolerance is the same number the fault pick has always used: max(2 % of the expected length
 * past the launch cable, 50 m, 4 pulse widths, 2 sample spacings). The analysis (src/trace/analyze.ts) sets the flags read here;
 * see test/end-grid.test.ts.
 */
import type { EndDoubt } from './end-doubt.js';
import type { AnalyzedTrace, TraceEvent } from '../contract.js';

export type Continuity = 'reaches' | 'break' | 'cannot_tell';

/** An OTDR end the trace does not show light reaching: the fiber is seen only to the engine's end. */
export const notSeenOnTrace = (e: TraceEvent): boolean => e.flags.includes('end-not-seen-on-trace');

/** An end that is not proof of a break: a fade into the noise, an OTDR end not seen on the trace, or an end the analysis could not confirm. */
export const endUnconfirmed = (e: TraceEvent): boolean =>
  e.flags.includes('in-noise') || e.flags.includes('near-noise') || e.flags.includes('end-unconfirmed') || notSeenOnTrace(e);

/** The samples speak against this end as a break (src/trace/end-doubt.ts): why, or null. */
export function endDoubtOf(t: AnalyzedTrace, end: TraceEvent | null, expectedEndM: number | null): EndDoubt | 'reflection-at-expected-end' | 'otdr-end-at-expected-end' | null {
  if (!end) return null;
  if (t.endDoubt && Math.abs(t.endDoubt.endM - end.xM) < 1) return t.endDoubt.why;
  // (the OTDR's end is at the expected end, and the analysis lost the light just before it: the break would be named at a
  // place that is no shortfall)
  if (end.source === 'sor' && expectedEndM !== null && end.xM - seenToM(t, end) > 1) {
    const a = endAllowance(t, expectedEndM);
    if (Math.abs(expectedEndM - end.xM) <= Math.max(a.recordsM, a.plusMinusM)) return 'otdr-end-at-expected-end';
  }
  const s = t.spikePastEnd;
  return s && expectedEndM !== null && Math.abs(s.endM - end.xM) < 1
    && Math.abs(s.xM - expectedEndM) < Math.max(endAllowance(t, expectedEndM).recordsM, 2 * pulseWidthOf(t)) ? 'reflection-at-expected-end' : null;
}

/** An end short of the expected length that does not prove a break: unconfirmed, or the samples speak against it. */
const breakNotProven = (t: AnalyzedTrace, end: TraceEvent, expectedEndM: number): boolean =>
  endUnconfirmed(end) || endDoubtOf(t, end, expectedEndM) !== null;

/**
 * An end at the end of the record: the trace never comes down to the noise floor, so the light is seen to the last
 * sample and no further (src/trace/analyze.ts, "The end of the record"). The analysis flags it end-unconfirmed too.
 */
export const atEndOfRecord = (e: TraceEvent): boolean => e.flags.includes('end-of-record');

/**
 * The record ends before the trace comes down to the noise floor, and the light is last seen at its end: the floor the
 * analysis has is the trace's own last samples, so nothing on the trace proves light against one (no reaching without
 * a reflection that proves it) and no end at the edge of the record proves a break.
 */
export function recordEndsLit(t: AnalyzedTrace): boolean {
  return recordEndOf(t) !== null;
}

/** The end at the end of a record that ends before the trace reaches the noise floor (where the light is last seen), or null. */
export function recordEndOf(t: AnalyzedTrace): TraceEvent | null {
  return (t.events ?? []).find((e) => e.type === 'end' && atEndOfRecord(e)) ?? null;
}

/**
 * The analysis ran out of its work bound and stopped reading (src/trace/analyze.ts ANALYSIS_WORK): it proves no light
 * past the front panel and confirms no end, and an answer on it is never more than low confidence.
 */
export const analysisStopped = (t: AnalyzedTrace): boolean => (t.events ?? []).some((e) => e.flags.includes('analysis-stopped'));

/** The end of the light the analysis found, as an event on the labeled view (the end pickFaultEvent uses). */
export function lightEndOf(t: AnalyzedTrace): TraceEvent | null {
  // (light reaches a splitter a person labeled: an end the analysis had before it is not the end of the light)
  const splitterM = Math.max(-Infinity, ...(t.events ?? []).filter((e) => e.role === 'splitter').map((e) => e.xM));
  const ends = (t.events ?? []).filter((e) => e.type === 'end' && !e.flags.includes('beyond-end') && !e.flags.includes('ignored') && e.role !== 'ghost' && (e.role === 'end' || e.xM > splitterM));
  return ends.find((e) => e.source === 'sor') ?? ends[0] ?? null;
}

/** The pulse width in display metres. */
export function pulseWidthOf(t: AnalyzedTrace): number {
  const { pulseNs, ior } = t.meta;
  return pulseNs > 0 && ior > 1 ? (pulseNs * 0.299792458) / (2 * ior) : 10;
}

/** Where this trace shows the light ending (display m): the independent analysis' end, when it found one. */
export function traceEndOf(t: AnalyzedTrace): number | null {
  const e = (t.engineEvents ?? []).find((x) => x.type === 'end' && !x.flags.includes('beyond-end'));
  return e ? e.xM : null;
}

/**
 * How far this trace shows light, for an end event (display m): the engine's end when the OTDR's end is
 * not seen on the trace, or when the OTDR's end is the same end (within the 4 W end tolerance) but a
 * little further on than where the light stops.
 */
export function seenToM(t: AnalyzedTrace, e: TraceEvent): number {
  const engine = traceEndOf(t);
  if (notSeenOnTrace(e)) return engine ?? e.xM;
  if (engine !== null && e.source !== 'engine' && engine < e.xM && e.xM - engine <= Math.max(4 * pulseWidthOf(t), 50)) return engine;
  return e.xM;
}

/** For an end the OTDR marked and this trace does not show (display m): how far it shows light instead; null for any other event. */
export function markedPastLightM(t: AnalyzedTrace, e: TraceEvent): number | null {
  if (e.type !== 'end' || e.source !== 'sor' || !notSeenOnTrace(e)) return null;
  const seen = seenToM(t, e);
  return e.xM - seen > 1 ? seen : null;
}

/**
 * The records allowance: records a little off, RECORDS_FRACTION of the expected length past the launch cable and at least
 * RECORDS_FLOOR_M. An owner's decision (review 8 item 4a: the table of broken and healthy cells under 50 m,
 * 10 m and two pulse widths for the floor); change it here only.
 */
export const RECORDS_FRACTION = 0.02;
export const RECORDS_FLOOR_M = 50;

/**
 * The records allowance on an expected fiber length (m past the launch cable, whose own length is no record that can be off).
 * The one place it is computed: the verdict, the fault pick, the shot quality and the cable batch all take it from here.
 */
export const recordsAllowanceM = (lengthM: number): number => Math.max(RECORDS_FRACTION * lengthM, RECORDS_FLOOR_M);

/** The allowances on the expected far end (display m). */
export interface EndAllowance {
  /** records a little off: 2 % of the expected length past the launch cable, at least 50 m */
  recordsM: number;
  /** the shot's own +/- on an end: one pulse width, or the sample spacing (at least 1 m) */
  plusMinusM: number;
  /** what the pulse cannot resolve: 4 pulse widths (or 2 sample spacings) */
  pulseM: number;
  /** the end tolerance: the larger of the records allowance and the pulse's */
  toleranceM: number;
}

export function endAllowance(t: AnalyzedTrace, expectedEndM: number): EndAllowance {
  const W = pulseWidthOf(t), dx = t.meta.spacingM || 0;
  const launchM = t.launch?.detected && t.launch.xM !== null ? Math.max(0, t.launch.xM) : 0, recordsM = recordsAllowanceM(expectedEndM - launchM);
  const pulseM = Math.max(4 * W, 2 * dx);
  return { recordsM, plusMinusM: Math.max(W, dx, 1), pulseM, toleranceM: Math.max(recordsM, pulseM) };
}

/** The shortfall of the light against the expected far end when it is inside what the pulse cannot resolve (cannot tell), else null. */
export function unresolvedShortfall(t: AnalyzedTrace, expectedEndM: number | null): { shortM: number; pulseM: number } | null {
  if (expectedEndM === null) return null;
  const end = lightEndOf(t);
  if (!end || hiddenAfter(t, end)) return null;
  const a = endAllowance(t, expectedEndM);
  const short = expectedEndM - seenToM(t, end);
  // (where the trace cannot place the end closer than back to a reflection's rise, the shortfall can be as
  // large as from that rise)
  const most = expectedEndM - earliestEndM(t, end);
  // (a light seen past the expected end is not short of it, whatever the earliest the end can be; and the shortfall
  // is judged from the latest the end can be, where the samples come down to the floor: latestEndM)
  return short > 0 && most > Math.max(a.recordsM, a.plusMinusM) && expectedEndM - latestEndM(t, end) <= a.toleranceM ? { shortM: short, pulseM: a.toleranceM } : null;
}

/** A drop this large (dB) is more than a good splice or connector loses; a 1:4 splitter is about 7 dB. */
export const SPLITTER_STEP_DB = 5;

/**
 * A splitter on the trace: a person labeled it as one (the owner, 2026-12-23). Nothing is taken for a splitter by its size: a
 * .sor has no splitter type, and a break, a bad splice or a connector drops as much.
 */
export function isSplitter(e: TraceEvent): boolean {
  return e.role === 'splitter';
}

/** A drop of a splitter's size with no reflection that nobody named: held to the splice limit, and the words say what it can be. */
export const unnamedDrop = (e: TraceEvent): boolean => !e.role && e.type === 'nonreflective' && (e.lossDb ?? 0) >= SPLITTER_STEP_DB;

/** The first splitter before the end of the light, or null. */
export function splitterBeforeEnd(t: AnalyzedTrace): TraceEvent | null {
  const end = lightEndOf(t);
  if (!end) return null;
  return t.events.find((e) => e !== end && e.xM < end.xM && isSplitter(e)) ?? null;
}

/** A reflection weaker than this (dB) at an end counts as none (the echo sources' bound). */
const END_REFLECTION_DB = -50;
/** Splitters are specified at 40 dB return loss or better: a reflection stronger than this, 2 dB of reading error over it, is no splitter's. */
const SPLITTER_REFLECTION_DB = -38;

/** The end has no reflection of its own: none measured, and not placed at one (an end at the foot of a tail is past it, and has none). */
export const endIsDark = (e: TraceEvent): boolean => !e.saturated && !((e.reflDb ?? -Infinity) >= END_REFLECTION_DB)
  && !e.flags.some((f) => f === 'end-at-reflection' || f === 'end-at-reflection-top');

/** A proof of light runs past this end, and the noise hides whether that is fiber or a receiver recovering (AnalyzedTrace.unclearPastEnd). */
export const unclearBreak = (t: AnalyzedTrace, end: TraceEvent): boolean => t.unclearPastEnd !== undefined && Math.abs(t.unclearPastEnd.endM - end.xM) < 1;

/**
 * A break read at an end with no reflection, or one a splitter can have: the light drops into the noise and nothing shows
 * past it. A fiber broken there
 * and a splitter whose branches are too weak to see give the same trace, so the answer stays a break but is never more than
 * low confidence, and says so (the lead's choice for 2.5.0, 2026-12-22, for the owner to confirm: calling them all cannot
 * tell loses the ordinary breaks, which look like this too).
 */
export function darkBreak(t: AnalyzedTrace, end: TraceEvent, expectedEndM: number | null): boolean {
  const splitterCan = !end.saturated && end.reflDb !== null && end.reflDb < SPLITTER_REFLECTION_DB;
  return end.type === 'end' && (endIsDark(end) || splitterCan) && expectedEndM !== null && continuityOfEnd(t, end, expectedEndM) === 'break';
}

/**
 * The length of one level window of the backscatter proof (src/trace/analyze.ts lightProvenTo, display m): half
 * a pulse width, at least six samples.
 */
export function proofWindowM(pulseWidthM: number, spacingM: number): number {
  return Math.max(0.5 * pulseWidthM, 6 * spacingM);
}

/**
 * Where the backscatter proof shows light (display m): at the start of the fall that ends it (lightProvenAtM, review
 * 13: at long pulses the last window rides down the fall), and never past the start of its last level window
 * (lightProvenToM is that window's end; review 12: reaching read at the window's end let broken fibers read reaches
 * just past the allowance). Reaching and the earliest the end can be both read the proof here.
 */
export function backscatterProofAtM(t: AnalyzedTrace): number {
  return Math.min((t.lightProvenToM ?? -Infinity) - proofWindowM(pulseWidthOf(t), t.meta.spacingM || 0), t.lightProvenAtM ?? Infinity);
}

/**
 * The furthest place at or before display x where the samples prove light: the end of the backscatter proof
 * (lightProvenToM, less its last window), or a reflection the proof reads (lightRisesM). Null when there is none.
 */
export function lastProofAtOrBefore(t: AnalyzedTrace, x: number): number | null {
  // (the backscatter proof ends with a level read over one window: it shows light at that window's start, not
  // to its end, which on a long pulse can sit on the trailing edge past a break)
  // (where it shows light, read at the fall's start, can be before x while its windows run past x: that is the
  // furthest the backscatter proves at or before x)
  let p = t.lightProvenToM !== undefined && backscatterProofAtM(t) <= x ? backscatterProofAtM(t) : null;
  for (const r of t.lightRisesM ?? []) if (r <= x && (p === null || r > p)) p = r;
  return p;
}

/**
 * The earliest the end can be: where the trace shows it, or back to the rise of a reflection merged into it
 * (AnalyzedTrace.endFrom), or back to the last place the samples prove light when that is inside what the pulse
 * cannot resolve before it (4 pulse widths: the end is then the foot of that reflection or its tail, and the
 * break can be anywhere from the proof on), or at any distance when the end was read off a reflection's tail.
 */
export function earliestEndM(t: AnalyzedTrace, end: TraceEvent): number {
  const seen = seenToM(t, end);
  let from = t.endFrom && Math.abs(t.endFrom.endM - seen) < 1 ? Math.min(seen, t.endFrom.fromM) : seen;
  const proof = lastProofAtOrBefore(t, seen);
  // (an end the analysis placed by reading a reflection's tail, at the tail's foot or the reflection's top, can
  // be anywhere from the last proof on, however far back that is)
  const readOffTail = end.flags.includes('end-after-tail') || end.flags.includes('end-at-reflection-top');
  if (proof !== null && (readOffTail || seen - proof <= Math.max(4 * pulseWidthOf(t), 2 * (t.meta.spacingM || 0)))) from = Math.min(from, proof);
  return from;
}

/**
 * The stretch a strong reflection's receiver tail hides when the end of the light is that reflection
 * (AnalyzedTrace.endTail, read by slope in src/trace/analyze.ts): from the reflection to where its tail
 * returns to the noise floor. Null when the end is not that reflection.
 */
export function hiddenAfter(t: AnalyzedTrace, end: TraceEvent | null): { fromM: number; toM: number } | null {
  const h = t.endTail;
  if (!h || !end || Math.abs(end.xM - h.reflectionM) > Math.max(4 * pulseWidthOf(t), 50)) return null;
  return { fromM: h.reflectionM, toM: h.tailEndM };
}

/**
 * With an expected far end: cannot tell because the reflection at the end hides the fiber the answer turns on. Not when
 * the end itself reaches and only the proof stops short of it (proofShortfall says why then, review 13).
 */
export function hiddenShortfall(t: AnalyzedTrace, expectedEndM: number | null): { fromM: number; toM: number } | null {
  if (expectedEndM === null) return null;
  const end = lightEndOf(t);
  const h = hiddenAfter(t, end);
  return h && end && continuityOfEnd0(t, end, expectedEndM) === 'cannot_tell' && !endUnconfirmed(end) ? h : null;
}

/**
 * With an expected far end: cannot tell because the samples prove light only short of an end that is itself at the
 * expected length (within the allowance): the end (a reflection, or where the trace shows the light ending) is no
 * proof that the fiber under it is whole. Either reaching's proof of light stops short (proofOfLightM), or the end can
 * be as early as the last proof before it (earliestEndM). Not for a hidden stretch, a shortfall the pulse cannot
 * resolve or an end that is no proof of a break, which say their own reason. provenToM is how far the light is proven,
 * endM where the trace shows the end (seenToM).
 */
export function proofShortfall(t: AnalyzedTrace, expectedEndM: number | null): { provenToM: number; endM: number; reflective: boolean } | null {
  if (expectedEndM === null) return null;
  const end = lightEndOf(t);
  if (!end || endUnconfirmed(end) || hiddenShortfall(t, expectedEndM) || unresolvedShortfall(t, expectedEndM) || pastRecord(t, expectedEndM)) return null;
  if (continuityOfEnd(t, end, expectedEndM) !== 'cannot_tell') return null;
  const a = endAllowance(t, expectedEndM), seen = seenToM(t, end);
  if (expectedEndM - seen > Math.max(a.recordsM, a.plusMinusM)) return null;
  // (a reflection: saturated or -50 dB or stronger, the echo sources' bound; a -60 dB far end is no reflection to the words)
  return { provenToM: Math.min(earliestEndM(t, end), proofOfLightM(t)), endM: seen, reflective: end.saturated || (end.reflDb !== null && end.reflDb >= -50) };
}

/** Continuity of one end event against an expected far end (display m). */
export function continuityOfEnd(t: AnalyzedTrace, end: TraceEvent | null, expectedEndM: number): Continuity {
  if (t.scaleUnknown) return 'cannot_tell';
  const c = continuityOfEnd0(t, end, expectedEndM);
  if (c === 'reaches' && pastRecord(t, expectedEndM)) return 'cannot_tell';
  // (a floor read off the last samples, on a record that stops before the expected end: a drop just before the end of the
  // record, at a splitter, looks the same, so the fall is no proof of the far end)
  if (c === 'reaches' && t.floorFromLastRun && expectedEndM > lastSampleOf(t)) return 'cannot_tell';
  // "Reaches" is a positive proof: fiber-like backscatter seen without a gap to within the allowance of the
  // expected end (AnalyzedTrace.lightProvenToM). Without it the answer is never reaches, only cannot tell.
  // (a real analysis leaves lightProvenToM out when it found no proof, and always gives lastSampleM: with it, the absence
  // counts as no proof. Without either the trace is hand-built, as in the tests, and was not checked.)
  if (c === 'reaches' && (t.lightProvenToM !== undefined || t.lastSampleM !== undefined || recordEndsLit(t))) {
    const a = endAllowance(t, expectedEndM);
    if (expectedEndM - proofOfLightM(t) > Math.max(a.recordsM, a.plusMinusM)) return 'cannot_tell';
  }
  return c;
}

/** How far the samples prove light: fiber-like backscatter without a gap, or a reflection standing out of the floor (AnalyzedTrace). */
export function proofOfLightM(t: AnalyzedTrace): number {
  // (the backscatter proof shows light at its last window's start, as lastProofAtOrBefore reads it: reaching is judged
  // at the earliest the end can be, review 12)
  return Math.max(t.lightProvenToM !== undefined ? backscatterProofAtM(t) : -Infinity, t.lightReflectedAtM ?? -Infinity, t.lastLightM ?? -Infinity);
}

/** Reaching without the backscatter proof, which (where it shows light) stops more than the allowance short of the expected end, on a trace with a reflection that proves light. */
export function reachesPastBackscatter(t: AnalyzedTrace, expectedEndM: number | null): boolean {
  if (expectedEndM === null || t.lightReflectedAtM === undefined) return false;
  const a = endAllowance(t, expectedEndM);
  return expectedEndM - (t.lightProvenToM !== undefined ? backscatterProofAtM(t) : -Infinity) > Math.max(a.recordsM, a.plusMinusM) && continuityOf(t, expectedEndM) === 'reaches';
}

/**
 * What reaching past the backscatter proof rests on, for the words (display m): the reflection only when it is the proof itself, inside the
 * allowance and more than the shot's +/- past the launch end; else the last light the trace shows (lastLightM), and the reflection is
 * a connector on the way. Null when the backscatter proves it, or nothing reaches.
 */
export function reachRestsOn(t: AnalyzedTrace, expectedEndM: number | null, launchM: number): { by: 'reflection' | 'last-light'; atM: number } | null {
  if (expectedEndM === null || !reachesPastBackscatter(t, expectedEndM)) return null;
  const a = endAllowance(t, expectedEndM), r = t.lightReflectedAtM!;
  if (expectedEndM - r <= Math.max(a.recordsM, a.plusMinusM) && r > launchM + a.plusMinusM) return { by: 'reflection', atM: r };
  return t.lastLightM !== undefined ? { by: 'last-light', atM: t.lastLightM } : null;
}

/** The last real sample of the trace (display m): constant samples at the end of the file are padding, not light. */
export function lastSampleOf(t: AnalyzedTrace): number {
  return t.lastSampleM ?? t.meta.rangeM;
}

/**
 * The expected end is past the last real sample (two samples of slack for the rounding of a length): never reaches, whatever
 * the trace shows before it. A fiber that goes on, one broken just past the record, and a splitter or a loss near the end of
 * the record give the same trace, so the allowance for records a little off does not apply out there.
 */
export function pastRecord(t: AnalyzedTrace, expectedEndM: number): boolean {
  return expectedEndM > lastSampleOf(t) + Math.max(2 * (t.meta.spacingM || 0), 1);
}

/**
 * With an expected far end: why a fiber whose record shows no end of the light is not shown reaching it (cannot tell), or
 * null (the end is seen, or the light is shown that far). lastM is the last real sample, past whether the expected end is
 * beyond it, markerM the OTDR's end marker beyond the last sample, edgeM an end where the record stops with no fall after
 * it (both null: no end was found at all).
 */
export function noEndShortfall(t: AnalyzedTrace, expectedEndM: number | null): { lastM: number; past: boolean; markerM: number | null; edgeM: number | null } | null {
  // (a record still lit at its end says so in its own words: the end-of-record event, recordEndsLit)
  if (expectedEndM === null || recordEndsLit(t)) return null;
  const end = lightEndOf(t), past = pastRecord(t, expectedEndM), last = lastSampleOf(t);
  if ((end && !past) || continuityOfEnd(t, end, expectedEndM) !== 'cannot_tell') return null;
  const out = end !== null && end.xM > last + Math.max(pulseWidthOf(t), t.meta.spacingM || 0, 1);
  // (the light seen to end well short of the expected length: that is the answer, not where the record stops)
  if (end && !out && continuityOfEnd0(t, end, expectedEndM) !== 'reaches') return null;
  return { lastM: last, past, markerM: end && out ? end.xM : null, edgeM: end && !out ? end.xM : null };
}

function continuityOfEnd0(t: AnalyzedTrace, end: TraceEvent | null, expectedEndM: number): Continuity {
  // (no end found: continuityOfEnd asks for the proof of light, and never lets an expected end past the record reach)
  if (!end) return 'reaches';
  const a = endAllowance(t, expectedEndM);
  // The end is a strong reflection whose tail hides the fiber after it: reaching needs the expected end at
  // the reflection (inside the allowance); a break needs it past the tail's end by more than the tolerance
  // (the trace is at the noise floor there, with no fiber-like stretch); in between, one trace cannot tell.
  const hidden = hiddenAfter(t, end);
  if (hidden) {
    if (expectedEndM - hidden.fromM <= Math.max(a.recordsM, a.plusMinusM)) return 'reaches';
    // (and at the floor from there: a trace that comes down only further on is still lit past the tail, latestEndM; not where
    // the stretch is not shown to be fiber: a receiver still recovering looks so)
    if (expectedEndM > (t.endFloor?.recovering ? hidden.toM : Math.max(hidden.toM, latestEndM(t, end))) + a.toleranceM) return breakNotProven(t, end, expectedEndM) ? 'cannot_tell' : 'break';
    return 'cannot_tell';
  }
  // (an end the trace cannot place closer than back to a reflection's rise reaches only from that rise)
  if (expectedEndM - earliestEndM(t, end) <= Math.max(a.recordsM, a.plusMinusM)) return 'reaches';
  // (a break is judged at the latest the end can be: a pulse width before the samples first stand at the floor)
  if (expectedEndM - latestEndM(t, end) <= a.toleranceM) return 'cannot_tell';
  return breakNotProven(t, end, expectedEndM) ? 'cannot_tell' : 'break';
}

/**
 * The latest the end of the light can be, on the samples (display m): where the trace shows it, or a pulse width
 * (the shot's +/-) before the first place after it where the samples stand at the noise floor
 * (AnalyzedTrace.endFloor). Light from fiber at a place shows on the trace for a pulse width past it, so a trace
 * still over the floor further on is still lit by fiber up to there: a fall to the floor is judged here (design
 * point 3), and a break answer's range, this plus the +/-, reaches the floor.
 */
export function latestEndM(t: AnalyzedTrace, end: TraceEvent): number {
  const seen = seenToM(t, end), f = t.endFloor;
  if (!f || Math.abs(f.endM - seen) >= 1) return seen;
  return Math.max(seen, f.floorM - Math.max(pulseWidthOf(t), t.meta.spacingM || 0, 1));
}

/**
 * The end of the light as an interval (display m): fromM the earliest it can be (where the trace shows it, or
 * back to the rise of a reflection merged just before), toM the latest (the end of a reflection's tail that
 * hides the fiber after it, or a stronger reflection merged just after).
 */
export function endInterval(t: AnalyzedTrace, end: TraceEvent): { fromM: number; toM: number } {
  const seen = seenToM(t, end);
  const h = hiddenAfter(t, end);
  const merged = t.endTail && Math.abs(t.endTail.reflectionM - end.xM) < Math.max(4 * pulseWidthOf(t), 50) ? t.endTail.lastReflectionM : undefined;
  return { fromM: Math.min(earliestEndM(t, end), seen), toM: Math.max(seen, h ? h.toM : -Infinity, merged ?? -Infinity) };
}

/** Continuity against an expected far end (display m); null without one. */
export function continuityOf(t: AnalyzedTrace, expectedEndM: number | null): Continuity | null {
  return expectedEndM === null ? null : continuityOfEnd(t, lightEndOf(t), expectedEndM);
}

/** Whether reaching the expected end rests on the last light only: that can be the instrument recovering, so every sentence says "seems to". */
export function reachesByLastLight(t: AnalyzedTrace, expectedEndM: number | null, launchM: number): boolean {
  return reachRestsOn(t, expectedEndM, launchM)?.by === 'last-light';
}

/**
 * The shortfall and the allowance as data: given wherever the end shown (or a reflection past the backscatter) lies more than the shot's +/- short of the
 * expected end. Measured from the last light where reaching rests on that; null where it could only be measured from a reflection that is
 * not the end.
 */
export function shortfallData(t: AnalyzedTrace, expectedEndM: number, launchM: number): { shortM: number; allowedM: number } | null {
  const end = lightEndOf(t);
  if (!end) return null;
  const past = reachesPastBackscatter(t, expectedEndM), a = endAllowance(t, expectedEndM), shown = past ? t.lightReflectedAtM! : seenToM(t, end);
  if (expectedEndM - shown <= a.plusMinusM) return null;
  const from = past ? reachRestsOn(t, expectedEndM, launchM)?.atM ?? null : shown, shortM = from === null ? null : expectedEndM - from;
  return shortM !== null && shortM > a.plusMinusM ? { shortM, allowedM: a.recordsM } : null;
}

/**
 * How far short of the expected end a fiber that reaches it is seen to end, when that is more than the shot's +/-: it reaches
 * by the allowance for records that are a little off, and every surface that says so gives the number. Null otherwise.
 */
export function shortWithinRecords(t: AnalyzedTrace, expectedEndM: number, launchM: number): { shortM: number; endM: number; allowedM: number } | null {
  const end = lightEndOf(t);
  if (!end) return null;
  const endM = reachRestsOn(t, expectedEndM, launchM)?.atM ?? seenToM(t, end);
  const a = endAllowance(t, expectedEndM), shortM = expectedEndM - endM;
  // (never "inside the allowance" for a shortfall that is larger than it)
  return shortM > a.plusMinusM && shortM <= a.recordsM ? { shortM, endM, allowedM: a.recordsM } : null;
}

/**
 * The OTDR's own end marker further past the end of the light than the end tolerance: its table and this trace contradict
 * each other on where the fiber ends (display m). Null where a person labeled the end, or the marker is the end stated.
 */
export function markerPastEnd(t: AnalyzedTrace): number | null {
  const end = lightEndOf(t);
  if (!end || end.role === 'end') return null;
  const m = [...(t.sorEvents ?? []), ...t.events.filter((e) => e.source === 'sor')].filter((e) => e.type === 'end' || e.flags.includes('otdr-end-marker'));
  const at = Math.max(-Infinity, ...m.map((e) => e.xM));
  return at - seenToM(t, end) > endAllowance(t, at).toleranceM ? at : null;
}

/**
 * With no expected length: the trace itself does not show where the fiber ends, by the same rules that judge an end against
 * an expected one. No end was found, the samples speak against it, or they do not prove light as far as it. Never said of a trace with a splitter
 * a person labeled (isSplitter).
 */
export function endNotShown(t: AnalyzedTrace): boolean {
  if (t.events.some(isSplitter)) return false;
  const end = lightEndOf(t);
  if (t.endM === null || !end || t.reflectionPastEndM !== undefined || markerPastEnd(t) !== null) return true;
  return endDoubtOf(t, end, null) !== null || continuityOf(t, seenToM(t, end)) !== 'reaches';
}
