/**
 * The fault finding along the fiber: which event is the fault, where it is on the trace (display distance
 * and distance past the launch cable, with the +/- of the shot), what it is (loss, reflectance), the
 * pass / fail verdict, the worst shot-quality finding, and templated next steps.
 *
 *   findFault      the one-shot answer: the deterministic pick (refinePick with the expected length), with
 *                  a possible-gainer flag (low confidence, the other-end step) on a loss pick past a gainer
 *   describeEvent  the same view of one event the caller names (event id or "end")
 *
 * Every finding carries an outcome, so no answer calls a healthy fiber or a marginal connector a break:
 *   break             the light ends short of the expected length (not just fading into the noise)
 *   end_of_fiber      the end of the light with no expected length (or one that fades into the noise):
 *                     where the light stops, not proof of a break
 *   reaches_expected  the fiber reaches the expected length and the picked event is under its limits
 *   event_of_concern  a loss or reflectance over its limit, or within a small margin of it ("marginal")
 *   marked_fault      a person marked this event as the fault
 *   no_event          no event past the OTDR port: no distance and no event is named (noEventSeen)
 *   no_clear_fault    no expected length, no end of the light, and nothing near a limit
 *
 * Deterministic: every number here is code. The agent's report_finding must copy report_finding_args from
 * one of these results; the answer text is built from them, never from model text.
 */
import type { AnalyzedTrace, FaultPick, TraceEvent } from '../contract.js';
import { isGainerReading } from '../measure/measure.js';
import type { StoredTrace } from '../store.js';
import { labelsNote } from '../trace/labels.js';
import { cleanList, cleanText, round } from './sanitize.js';
import { allEvents, findEvent, getStored, launchOf, NO_CLEAR_FAULT, refinePick, resolutionM, ServiceError, undetectedLaunchCandidate } from './service.js';
import type { ServiceCtx } from './types.js';
import { currentUnits, fmtDist, reunitText } from '../units.js';
import { markedPastLightM, darkBreak, unclearBreak, endDoubtOf, lastSampleOf, noEndShortfall, analysisStopped, atEndOfRecord, recordEndsLit, continuityOf, continuityOfEnd, endAllowance, endInterval, latestEndM, reachesByLastLight, reachesPastBackscatter, splitterBeforeEnd, endUnconfirmed, hiddenShortfall, proofShortfall, lightEndOf, notSeenOnTrace, seenToM, traceEndOf, unresolvedShortfall, type Continuity } from '../trace/continuity.js';
import { NO_CLEAR_FAULT_WHY, NO_END_NO_FAULT_WHY } from '../trace/analyze.js';
import { gradeSays, notHeldAgainst, type GradeSays } from '../span/grade.js';
import { gradeStored, qualityOf } from './workbench.js';
import { DIG_SAFE_LINE } from '../report/text.js';
import { runSampleJob, type GainerReading, type GainersJob } from './measure-job.js';

export interface FindingPoint {
  event: TraceEvent;
  /** OTDR display distance (file IOR), m */
  displayM: number;
  /** display m of the launch cable end used (0 when there is none) */
  launchM: number;
  /** displayM - launchM: how far into the fiber under test */
  pastLaunchM: number;
  /**
   * +/- of the distance: the pulse width in meters or the sample spacing, whichever is larger; for an end,
   * widened to cover where the trace shows the light ending when that is further away (traceEndM)
   */
  plusMinusM: number;
  /** for an end: where the independent analysis of the trace shows the light ending, display m */
  traceEndM?: number;
  /** the +/- before it was widened to cover traceEndM (absent when not widened) */
  narrowPlusMinusM?: number;
  /**
   * For an end the trace cannot place closer than a stretch (display m, without the +/-): the earliest the
   * break can be (the rise of a reflection merged just before the end) and the latest (the end of a
   * reflection's tail that hides the fiber after it, or a stronger reflection merged just after). The position
   * stays where the light is seen to end and the +/- stays the shot's own; the stretch is one-sided (review 10).
   * Absent when the range is the plain +/-.
   */
  rangeNearM?: number;
  rangeFarM?: number;
  /** when rangeFarM is set by where the samples first stand at the noise floor past the end: that place (display m) */
  rangeFloorM?: number;
}

/** A side of the range closer to the position than this (m) is the plain +/- (display rounding). */
const RANGE_SLACK_M = 1;

export type FindingOutcome = 'break' | 'end_of_fiber' | 'reaches_expected' | 'event_of_concern' | 'marked_fault' | 'no_clear_fault' | 'no_event';
export const FINDING_OUTCOMES: readonly FindingOutcome[] = ['break', 'end_of_fiber', 'reaches_expected', 'event_of_concern', 'marked_fault', 'no_clear_fault', 'no_event'];

/** How the picked event reads against its limit (the default grade's check, else the pick's own loss limit). */
export interface Concern {
  check: 'event loss' | 'reflectance';
  value: number;
  limit: number;
  /** over the limit */
  over: boolean;
  /** within the margin of the limit, on either side (loss: 0.05 dB or 10 %; reflectance: 1 dB) */
  marginal: boolean;
  /** over the limit, but the grade does not hold it against the fiber: why, in a few words (the answer says this instead of the limit) */
  notHeld?: string;
}

export interface FaultFinding {
  stored: StoredTrace;
  /** what kind of answer this is (see the file comment) */
  outcome: FindingOutcome;
  /** how the picked event reads against its limit, when it is over or near it */
  concern: Concern | null;
  /** where the light ends, m past the launch cable (null when no end was found) */
  fiberEndPastLaunchM: number | null;
  /** with an expected length: does the light reach it (null without one) */
  reachesExpected: boolean | null;
  /** with an expected length: reaches, break, or cannot_tell (src/trace/continuity.ts); null without one */
  continuity: Continuity | null;
  /** find_fault: the deterministic pick; describe_event: the event the caller named */
  how: 'find_fault' | 'describe_event';
  fault: FaultPick;
  point: FindingPoint;
  alternatives: Array<{ event: TraceEvent; why: string; pastLaunchM: number }>;
  grade: { pass: boolean; profile: string; summary: string } | null;
  quality: { code: string; severity: string; message: string; suggestion: string } | null;
  nextSteps: string[];
  warnings: string[];
  confidence: 'high' | 'medium' | 'low';
  /** the expected fiber length past the launch cable, m, when the caller gave one */
  expectedLengthM: number | null;
  /** the events a person labeled, in one line (null when none) */
  labeled: string | null;
}

export interface FindFaultArgs {
  traceId: string;
  /** expected length of the fiber under test past the launch cable, display m (from records) */
  expectedLengthM?: number;
  /** The caller's own read of this trace (getStored), so the answer rests on the entry it already holds; else read here. */
  stored?: StoredTrace;
}

const SEV = { fail: 2, warn: 1, info: 0 } as Record<string, number>;

/**
 * The owner's warning (2026-11-28) on every answer that reaches its expected length with the far end past a
 * splitter, whether the proof is the far end's reflection or the backscatter: one wording, kept here only. A
 * warning, not a change to the verdict, the grade or the confidence.
 */
export const PAST_SPLITTER_WARNING = 'Past the splitter the shot sees every branch together, so it shows that a branch of this length is whole, not which one.';

/** PAST_SPLITTER_WARNING where it applies (a reaching answer with a splitter before the end of the light), else null. */
function pastSplitterWarning(t: AnalyzedTrace, expectedEndM: number | null): string | null {
  return continuityOf(t, expectedEndM) === 'reaches' && splitterBeforeEnd(t) ? PAST_SPLITTER_WARNING : null;
}

/**
 * The answer's position and its +/-. For an end, when the place named (the OTDR's end, or the event at it)
 * and the place the trace shows the light ending differ by more than the shot's +/-, the +/- widens to
 * cover both: the distance between them plus the shot's own +/-. A crew digging inside the stated range
 * then finds the break, whichever of the two is right.
 */
function pointOf(stored: StoredTrace, e: TraceEvent, expectedEndM: number | null = null): FindingPoint {
  const t = stored.trace;
  const launchM = launchOf(t);
  const narrow = Math.max(resolutionM(t) ?? 0, t.meta.spacingM || 0, 1);
  // The +/- is always the shot's own. Where the trace cannot place the end closer than a stretch, the stretch
  // is one-sided and given apart (rangeNearM, rangeFarM), never as a wider symmetric figure (review 10).
  const p: FindingPoint = { event: e, displayM: e.xM, launchM, pastLaunchM: e.xM - launchM, plusMinusM: narrow };
  // (a marker the samples show light reaching is where the trace shows the light, too)
  if (e.type !== 'end' || e.flags.includes('light-reaches-marker')) return p;
  // The end's interval (src/trace/continuity.ts endInterval): back to the rise of a reflection merged just
  // before; forward to a stronger reflection merged just after, or to the end of a reflection's tail that hides
  // the fiber after it when the expected far end lies past that tail.
  const iv = endInterval(t, e);
  const hid = t.endTail && Math.abs(t.endTail.reflectionM - e.xM) < 1 ? t.endTail : null;
  const farOk = !hid || (hid.lastReflectionM !== undefined && iv.toM <= hid.lastReflectionM + 1) || (expectedEndM !== null && expectedEndM > hid.tailEndM);
  // (an end the analysis read off a reflection's tail or off where the proof of fiber stops is placed where the
  // level falls, which lags the fiber's end by up to the pulse's own fall: its earliest is kept however close, as
  // the stated range is that less the +/-, and a near side inside the +/- would cut it short)
  const readOff = e.flags.includes('end-after-tail') || e.flags.includes('end-at-reflection-top');
  let near = iv.fromM < e.xM - (readOff ? RANGE_SLACK_M : narrow) ? iv.fromM : undefined;
  let far = farOk && iv.toM > e.xM + narrow ? iv.toM : undefined;
  // (an end that is not shown reaching is judged at the latest it can be, a pulse width before the samples first
  // stand at the noise floor: the stated range reaches the floor, src/trace/continuity.ts latestEndM)
  if (farOk && expectedEndM !== null && t.endFloor && continuityOfEnd(t, e, expectedEndM) !== 'reaches') {
    const late = latestEndM(t, e);
    if (late > Math.max(far ?? -Infinity, e.xM) + RANGE_SLACK_M) { far = late; p.rangeFloorM = t.endFloor.floorM; }
  }
  // (and where the analysis' own end of the light and the named event disagree by more than half the shot's
  // +/-, the end can be anywhere between them: on that side)
  const traceEnd = traceEndOf(t);
  if (traceEnd !== null && Math.abs(traceEnd - e.xM) > 0.5 * narrow) {
    p.traceEndM = traceEnd;
    p.narrowPlusMinusM = narrow;
    if (traceEnd < e.xM) near = Math.min(near ?? Infinity, traceEnd);
    else far = Math.max(far ?? -Infinity, traceEnd);
  }
  if (near !== undefined) p.rangeNearM = near;
  if (far !== undefined) p.rangeFarM = far;
  return p;
}

/** The warning when the named place and the trace's end of the light disagree: the two places, and how far apart. */
function widenedWarning(t: AnalyzedTrace, p: FindingPoint): string | null {
  if (p.narrowPlusMinusM === undefined || p.traceEndM === undefined) return null;
  const lm = p.launchM, basis = lm > 0 ? ' past the end of the launch cable' : '';
  return `The answer's position (${fmtDist(p.displayM - lm, true)}${basis}) and where this trace shows the light ending (${fmtDist(p.traceEndM - lm, true)}) are ${fmtDist(Math.abs(p.traceEndM - p.displayM))} apart, against this shot's +/- ${fmtDist(p.narrowPlusMinusM)}: the end can be anywhere between them. Shoot a shorter pulse, or from the far end, to place it.`;
}

/** Confidence one step lower. */
const lower = (c: FaultFinding['confidence']): FaultFinding['confidence'] => (c === 'high' ? 'medium' : 'low');

function checkExpected(v: number | undefined): number | null {
  if (v === undefined) return null;
  if (!(Number.isFinite(v) && v >= 1 && v <= 400000)) throw new ServiceError(400, 'invalid_request', 'expected_length_m must be 1 to 400000 meters.');
  return v;
}

/**
 * The verdict, the worst quality finding and the warnings both views share. Graded on the entry the answer was picked
 * from (`stored`), at the answer's own length (the caller's, else the kept one): never a second read, and never the kept
 * length when the caller gave another.
 */
async function around(stored: StoredTrace, expectedLengthM: number | null, expectedEndM: number | null) {
  let grade: FaultFinding['grade'] = null;
  let checks: GradeCheck[] = [];
  let says: GradeSays | null = null;
  let graded: Awaited<ReturnType<typeof gradeStored>> | null = null;
  try {
    const g = await gradeStored(stored, expectedLengthM !== null ? { expected_length_m: expectedLengthM } : {});
    // nothing graded: no verdict (null), as when the trace cannot be graded at all; the ends-short check still applies
    grade = g.grade.notGraded ? null : { pass: g.grade.pass, profile: g.grade.profile.name, summary: cleanText(g.grade.summary, 300) };
    graded = g;
    says = gradeSays(g.grade);
    checks = g.grade.events.flatMap((e) => e.checks.map((c) => ({ ...c, eventId: c.eventId ?? e.eventId })));
  } catch {
    grade = null;
  }
  let quality: FaultFinding['quality'] = null;
  try {
    const q = qualityOf(stored, expectedEndM !== null ? { expected_length_m: expectedEndM } : {});
    const worst = [...q.findings].sort((a, b) => (SEV[b.severity] ?? 0) - (SEV[a.severity] ?? 0))[0];
    if (worst && worst.severity !== 'info') quality = { code: worst.code, severity: worst.severity, message: cleanText(worst.message, 300), suggestion: cleanText(worst.suggestion, 300) };
  } catch {
    quality = null;
  }
  // the event against its limits, in the words of this grade
  const concernFor = (e: TraceEvent): Concern | null => {
    const c = concernOf(e, checks), why = c?.over && graded ? notHeldAgainst(graded.grade, graded.span, e, c.check === 'reflectance' ? 'reflectance' : 'loss') : null;
    return c && why ? { ...c, notHeld: why } : c;
  };
  return { grade, quality, checks, says, concernFor };
}

type GradeCheck = { name: string; value: number | null; limit: number | null; pass: boolean | null; eventId?: string };

/** Loss limits when the grade has no check for the event (TIA-568 maxima, as the pick uses them). */
const CONNECTOR_MAX_DB = 0.75;
const SPLICE_MAX_DB = 0.3;
const LOSS_MARGIN = (limit: number) => Math.max(0.05, 0.1 * limit);
const REFL_MARGIN_DB = 1;

/**
 * The picked event against its limits: the default grade's event loss and reflectance checks (the worst
 * of them), else its loss against the connector or splice maximum. Null when it is well under them.
 */
export function concernOf(e: TraceEvent, checks: GradeCheck[]): Concern | null {
  if (e.type === 'end' || e.type === 'front') return null;
  const mine = checks.filter((c) => c.eventId === e.id && (c.name === 'event loss' || c.name === 'reflectance') && typeof c.value === 'number' && typeof c.limit === 'number');
  const all: Concern[] = mine.map((c) => {
    const value = c.value as number;
    const limit = c.limit as number;
    const margin = c.name === 'reflectance' ? REFL_MARGIN_DB : LOSS_MARGIN(limit);
    return { check: c.name as Concern['check'], value, limit, over: c.pass === false || value > limit, marginal: Math.abs(value - limit) <= margin };
  });
  if (!mine.some((c) => c.name === 'event loss') && e.lossDb !== null && e.lossDb > 0) {
    const limit = e.type === 'launch' || e.type === 'reflective' || e.reflDb !== null || e.role === 'patch' || e.role === 'launch' ? CONNECTOR_MAX_DB : SPLICE_MAX_DB;
    all.push({ check: 'event loss', value: e.lossDb, limit, over: e.lossDb > limit, marginal: Math.abs(e.lossDb - limit) <= LOSS_MARGIN(limit) });
  }
  const flagged = all.filter((c) => c.over || c.marginal);
  if (!flagged.length) return null;
  // over and clearly over first, then over but marginal, then near (under) the limit
  const rank = (c: Concern) => (c.over && !c.marginal ? 0 : c.over ? 1 : 2);
  return flagged.sort((a, b) => rank(a) - rank(b))[0];
}

const lightEnd = lightEndOf;
const seenTo = seenToM;
const notSeen = (e: TraceEvent) => notSeenOnTrace(e) || e.flags.includes('end-unconfirmed');

/** Continuity at the caller's expected far end (src/trace/continuity.ts: the one place "cannot tell" is decided). */
export function continuityAt(t: AnalyzedTrace, expectedEndM: number | null): Continuity | null {
  return continuityOf(t, expectedEndM);
}

/**
 * The analysis' own warnings about where the fiber ends (the OTDR's end marker against the end the trace
 * shows), when the answer rests on that end: the analysis moved the end off the OTDR's marker, the answer
 * is the end itself, or the two ends fall on different sides of the expected far end (one reads as a
 * break, the other as reaching it). A loss pick on a fiber whose two ends agree on that is not touched.
 * Stored in meters at upload and written in the reader's unit here.
 */
// (and the end of the light at the end of the record, or at a fall too close to it to confirm: src/trace/analyze.ts)
const END_WARNING = /^The OTDR marked the end at |^The OTDR's end-of-fiber marker at |^No light is seen past |^The record ends before the trace reaches the noise floor|^The trace falls at |^The trace drops at /;
/** The analysis' warning on a marker the trace goes on past (src/trace/analyze.ts): the marker, the end taken and the distance between. */
const PAST_MARKER = /^The OTDR's end-of-fiber marker at (.+?) is not where the light ends: the backscatter goes on past it to a clean end at (.+?), ([\d.,]+ k?m) further on\. .*$/;
/** With an expected far end: the record stops before it, so a break read on it can also be a range set too short. */
export function recordShortOf(t: AnalyzedTrace, expectedEndM: number | null): boolean {
  return expectedEndM !== null && t.lastSampleM !== undefined && lastSampleOf(t) < expectedEndM;
}
const SHORT_RECORD_STEP = 'The record stops before the expected length: the range may simply be too short. Shoot again with a longer range (1.5 to 2 times the fiber length) before anyone digs.';
/** What to do when no end was found and the light is not shown as far as the expected end (noEndShortfall). */
const NO_END_STEP = 'This trace does not confirm the end of the fiber: shoot again with a longer range (1.5 to 2 times the fiber length) before calling it a break or calling the fiber good.';

/**
 * Why a fiber with no end seen inside its record is not shown reaching its expected length, in one sentence with the advice,
 * for the grade, the reports and the cable batch; null when an end was found or the light is shown that far.
 */
export function noEndSentence(t: AnalyzedTrace, expectedEndM: number | null): string | null {
  const n = noEndShortfall(t, expectedEndM);
  if (!n || expectedEndM === null) return null;
  const launchM = launchOf(t), basis = launchM > 0 ? ' past the end of the launch cable' : '';
  const length = `its expected length (${fmtDist(expectedEndM - launchM)}${basis})`;
  const what = n.edgeM !== null ? `the light is last seen at ${fmtDist(n.edgeM - launchM)}${basis}, near the end of the record`
    : n.markerM === null ? 'no end of the light was found' : `the OTDR's end marker (${fmtDist(n.markerM - launchM)}${basis}) is past the last sample, and a marker is not light`;
  const why = n.past
    ? `the record ends at ${fmtDist(n.lastM - launchM)}${basis}, before ${length}, so this trace cannot show whether the fiber goes on or breaks past there`
    : `the trace does not prove light as far as ${length}, and that is not proof of a break either`;
  return `The far end is not confirmed: ${what}, and ${why}. Shoot again with a longer range (1.5 to 2 times the fiber length).`;
}

/**
 * The light is seen to the end of the record, which ends before the trace reaches the noise floor (src/trace/analyze.ts):
 * cannot tell on either side of an expected far end, and no end of the fiber seen without one: low confidence, as an
 * unconfirmed end.
 */
function litRecord(t: AnalyzedTrace, expectedEndM: number | null): boolean {
  return recordEndsLit(t) && (expectedEndM === null || continuityOf(t, expectedEndM) === 'cannot_tell');
}
/** With an expected far end: the light is seen short of it, at an end the trace does not confirm. */
function unconfirmedShort(t: AnalyzedTrace, expectedEndM: number | null): boolean {
  const end = lightEnd(t);
  return expectedEndM !== null && !!end && notSeen(end) && seenTo(t, end) < expectedEndM - endTolerance(t, expectedEndM);
}
/** With an expected far end: the light seems to end short of it, and the samples speak against a break there (src/trace/end-doubt.ts). */
function doubtedShort(t: AnalyzedTrace, expectedEndM: number | null): ReturnType<typeof endDoubtOf> {
  const end = lightEnd(t);
  return expectedEndM !== null && end && seenTo(t, end) < expectedEndM - endTolerance(t, expectedEndM) && continuityOf(t, expectedEndM) === 'cannot_tell' ? endDoubtOf(t, end, expectedEndM) : null;
}
const DOUBT_WORDS: Record<NonNullable<ReturnType<typeof endDoubtOf>>, string> = {
  'record-stops-at-end': 'the record stops there, so it cannot show whether light goes on',
  'no-fall-at-end': 'the trace does not fall there',
  'falls-again-past-end': 'the trace falls again further on, so light goes on past it',
  'fiber-goes-on-past-end': 'the trace past it still falls as fiber does',
  'record-ends-in-tail': 'the instrument is still recovering from the reflection there when the record ends, so fiber past it would not show',
  'otdr-end-at-expected-end': 'the OTDR marks the end of the fiber at the expected length',
  'reflection-at-expected-end': 'there is a reflection at the expected length, past it',
};
function doubtWarning(t: AnalyzedTrace, expectedEndM: number | null): string[] {
  const why = doubtedShort(t, expectedEndM), end = lightEnd(t);
  if (!why || !end) return [];
  return [`The light seems to end at ${fmtDist(seenTo(t, end) - launchOf(t), true)}${launchOf(t) > 0 ? ' past the end of the launch cable' : ''}, but ${DOUBT_WORDS[why]}: this trace is not proof of a break there.`];
}
/** On every break read at an end with no reflection (continuity.ts darkBreak): one wording, kept here only. */
export const DARK_BREAK_WARNING = 'The light drops into the noise here: that is a break, or a splitter whose branches are too weak to see. If a splitter is at this spot, label it, or shoot with a longer pulse or from the other end.';
function endWarnings(t: AnalyzedTrace, pick: TraceEvent, expectedEndM: number | null): string[] {
  const ws = (t.warnings ?? []).filter((w) => END_WARNING.test(w));
  if (!ws.length) return [];
  const moved = unconfirmedShort(t, expectedEndM) || (t.events ?? []).some((e) => e.flags.includes('past-light-end') || e.flags.includes('light-continues'));
  let bears = moved || pick.type === 'end';
  if (!bears && expectedEndM !== null) {
    const marker = (t.sorEvents ?? []).find((e) => e.type === 'end' || e.flags.includes('otdr-end-marker'));
    const traced = (t.engineEvents ?? []).find((e) => e.type === 'end');
    const line = expectedEndM - endTolerance(t, expectedEndM);
    bears = !!marker && !!traced && (marker.xM < line) !== (traced.xM < line);
  }
  // the analysis writes these on the OTDR's scale; the rest of the finding is past the launch cable
  const scale = launchOf(t) > 0 ? ' (These distances are the OTDR\'s readings, not past the launch cable.)' : '';
  // (where reaching rests on the last light, what goes on past the marker can be the receiver: no "clean end" is claimed)
  const seems = reachesByLastLight(t, expectedEndM, launchOf(t));
  return bears ? ws.map((w) => reunitText(seems ? w.replace(PAST_MARKER, (_, marker: string, end: string, on: string) => `The trace goes on past the OTDR's end-of-fiber marker at ${marker}, ${on} further, to ${end}. That can be fiber, or the instrument recovering from a reflection: confirm the end from the far end before you rely on it.`) : w) + scale) : [];
}

/** Heuristic ghosts (not a person's ghost label) as plain events, to see what the pick would be without the heuristic. */
function withoutGhostHeuristic(t: AnalyzedTrace): AnalyzedTrace {
  const strip = (e: TraceEvent) => (e.flags.includes('possible-ghost') && !e.flags.includes('ignored') && e.role !== 'ghost' ? { ...e, flags: e.flags.filter((f) => f !== 'possible-ghost') } : e);
  return { ...t, events: (t.events ?? []).map(strip) };
}

/**
 * An event the ghost heuristic left out of the pick, when it bears on the answer: without the heuristic
 * it would have been the pick (find_fault), or it is the event the caller named (describe_event). An echo
 * leaves the level the same on both sides, so the tech can check it on the trace or move it with the range.
 */
function ghostWarning(t: AnalyzedTrace, e: TraceEvent, picked: boolean): string {
  const how = e.flags.find((f) => f.startsWith('ghost-at '));
  const scale = launchOf(t) > 0 ? ' on the OTDR\'s scale' : '';
  const at = `${e.id} at ${fmtDist(e.xM)}${scale}${how ? ` (${reunitText(how.slice(9))})` : ''}`;
  const what = picked ? `Left out of the fault pick as a possible ghost (an echo between strong reflections), and it would be the pick otherwise: ${at}.` : `This event reads as a possible ghost (an echo between strong reflections): ${at}.`;
  return `${what} An echo leaves the trace at the same level on both sides; if the trace steps down there, it is a real event. Shoot again with another range: a ghost moves, a real event stays.`;
}

/** The ghost-heuristic event that would be the pick without the heuristic, if any. */
function ghostThatWouldBePicked(ctx: ServiceCtx, t: AnalyzedTrace, expectedEndM: number | null, picked: TraceEvent): TraceEvent | null {
  if (picked.role === 'fault' || !(t.events ?? []).some((e) => e.flags.includes('possible-ghost') && !e.flags.includes('ignored') && e.role !== 'ghost')) return null;
  const alt = refinePick(ctx.deps, withoutGhostHeuristic(t), expectedEndM);
  if (!alt || alt.fault.event.id === picked.id) return null;
  const ev = (t.events ?? []).find((e) => e.id === alt.fault.event.id);
  return ev && ev.flags.includes('possible-ghost') ? ev : null;
}

/** The tolerance on the expected far end (the same as refinePick and continuityGrade). */
export function endTolerance(t: AnalyzedTrace, expectedEndM: number): number {
  return endAllowance(t, expectedEndM).toleranceM;
}

/** An end that is not proof of a break (src/trace/continuity.ts). */
const fades = endUnconfirmed;

/**
 * Continuity at a picked end, never at odds with the trace's own (continuityAt): the pick can be another end than the end of
 * the light (an engine end before an OTDR end the trace does not confirm). Where the trace as a whole cannot tell, neither can
 * the pick: one answer never says break, or reaches, and cannot tell. Of 90 such simulated picks 3 were at a real break.
 */
function pickContinuity(t: AnalyzedTrace, e: TraceEvent, expectedEndM: number): Continuity {
  return continuityAt(t, expectedEndM) === 'cannot_tell' ? 'cannot_tell' : continuityOfEnd(t, e, expectedEndM);
}

/** Which kind of answer the picked event is. A verdict never comes from this: only from the grade or the ends-short check. */
/** The trace holds no event past the OTDR port. The port is where the shot starts: it is never the fault, and no distance is given. */
export function noEventSeen(t: AnalyzedTrace): boolean {
  return t.events.every((e) => e.type === 'front');
}

/** What to do about a trace with no event: the shot and the connection at the OTDR, never a place along the fiber. */
export function noEventSteps(t: AnalyzedTrace, reachesM: number | null = null): string[] {
  if (t.scaleUnknown) return ['Save the trace again from the OTDR, or shoot the fiber again with another OTDR: this file does not show the scale of its distances.'];
  const port = 'Check the connection at the OTDR: clean and scope the port and the patch cord, and try another patch cord.';
  // (a fiber shown to reach its expected length, on a record that already runs well past it: the range is not what is missing)
  const covered = reachesM !== null && lastSampleOf(t) >= 1.5 * (launchOf(t) + reachesM);
  const shot = covered ? 'Shoot again with more averaging, or from the other end.' : 'Shoot again with the range set to 1.5 to 2 times the fiber length, and with a longer pulse or more averaging.';
  return t.darkFromPort ? [port, shot, 'Shoot the fiber from the far end too: light from there shows whether the fiber is whole up to this port.']
    : ['If the plot shows an event or the end of the fiber, add an event there by hand; if the fiber ends there, enter the expected length first (if it is not given yet), then label it as the far end of the fiber too. The answer and the grade then use it.', shot, port];
}

/** The answer on a trace with no event, in one or two sentences: the one wording every output uses. */
export function noEventText(t: AnalyzedTrace, reachesM: number | null): string {
  if (t.scaleUnknown) return 'The scale of this trace is not known: its distances can be ten times off, so no event, break or end of the fiber is placed on it, and it cannot tell whether the fiber is good.';
  if (reachesM !== null) return `No event found: the light reaches the expected length (${fmtDist(reachesM, true)}), but the analysis placed no event on this trace, so no splice or connector was checked. Look at the plot.`;
  return t.darkFromPort
    ? 'No event found, and no light is seen past the OTDR port. A bad or unmated patch cord, a break right at the port, or a pulse too weak for this fiber look the same on this trace, so it cannot tell which.'
    : 'No event found: the analysis placed no splice, connector, break or end of the fiber on this trace, so it cannot tell whether the fiber is good. If the recording stops just after the end of the fiber, set the range to 1.5 to 2 times the length.';
}

const PORT_ONLY: TraceEvent = { id: 'port', source: 'engine', type: 'front', xM: 0, lossDb: null, reflDb: null, saturated: false, attBeforeDbPerKm: null, flags: [], index: 0 };

export function outcomeOf(t: AnalyzedTrace, e: TraceEvent, expectedEndM: number | null, concern: Concern | null): FindingOutcome {
  if (noEventSeen(t)) return 'no_event';
  if (e.role === 'fault') return 'marked_fault';
  if (e.type === 'end') {
    if (expectedEndM === null) return 'end_of_fiber';
    const c = pickContinuity(t, e, expectedEndM);
    return c === 'break' ? 'break' : c === 'cannot_tell' ? 'end_of_fiber' : 'reaches_expected';
  }
  if (concern) return 'event_of_concern';
  if (reaches(t, expectedEndM)) return 'reaches_expected';
  return 'no_clear_fault';
}

/** With an expected far end: the light is seen to it. Null without one. */
function reaches(t: AnalyzedTrace, expectedEndM: number | null): boolean | null {
  if (expectedEndM === null) return null;
  return continuityAt(t, expectedEndM) === 'reaches';
}

/**
 * No PASS for a fiber the trace does not show reaching its expected far end, unless it is a break (FAIL):
 * a fade or an unconfirmed end short of it cannot tell, so the verdict is left out (null). A failing
 * grade stays: its checks fail whatever the end.
 */
function noPassWithoutReaching(t: AnalyzedTrace, expectedEndM: number | null, outcome: FindingOutcome, grade: FaultFinding['grade']): FaultFinding['grade'] {
  if (!grade || !grade.pass || outcome === 'break' || outcome === 'marked_fault') return grade;
  return continuityAt(t, expectedEndM) === 'cannot_tell' ? null : grade;
}

/**
 * FAIL when the fiber ends short of its expected far end: no continuity, whatever its events grade as. An
 * end that only fades into the noise is the end of the dynamic range, not proof of a break: no FAIL from it.
 */
/**
 * The stretch an answer's end can be in, display m, the shot's +/- at each side: the one source of range_from_m
 * and range_to_m (compact, the fiber CSV, the cable batch). Null when the range is the plain +/-.
 */
export function pointRange(p: FindingPoint): { fromM: number; toM: number } | null {
  if (p.rangeNearM === undefined && p.rangeFarM === undefined) return null;
  return { fromM: (p.rangeNearM ?? p.displayM) - p.plusMinusM, toM: (p.rangeFarM ?? p.displayM) + p.plusMinusM };
}

/**
 * pointRange for the end of the light of a stored trace against an expected far end (display m), with the same
 * stretch in the round-eleven words (rangeWords); null when the range is the plain +/-.
 */
export function endRange(stored: StoredTrace, expectedEndM: number | null, farOnly = false): { fromM: number; toM: number; words: string } | null {
  const end = lightEnd(stored.trace);
  if (!end) return null;
  const p = pointOf(stored, end, expectedEndM), r = pointRange(p);
  return r ? { ...r, words: farOnly ? farRangeWords(p) : rangeWords(p, p.launchM > 0 ? ' past the end of the launch cable' : '').trim() } : null;
}

/**
 * The far side of a point's range in the same words as a break's, without the near side: for a cannot-tell answer,
 * where the light is not shown to end and there is no break to place "as near as". Empty when the range has no far side.
 */
export function farRangeWords(p: FindingPoint): string {
  return rangeWords({ ...p, rangeNearM: undefined }, p.launchM > 0 ? ' past the end of the launch cable' : '').trim();
}

/**
 * The one-sided stretch of a break answer (FindingPoint rangeNearM / rangeFarM) in the round-eleven words, for the
 * grade's summary: the PDF's verdict, the CSV and every text surface read the range from there. Empty when the
 * range is the plain +/-.
 */
function rangeWords(p: FindingPoint, basis: string): string {
  const pos = p.displayM;
  const near = p.rangeNearM !== undefined && p.rangeNearM < pos - 1e-6 ? ` The break may be as near as ${fmtDist(p.rangeNearM - p.launchM)}${basis}.` : '';
  const far = p.rangeFarM !== undefined && p.rangeFarM > pos + 1e-6 ? ` The fiber may run on as far as ${fmtDist(p.rangeFarM - p.launchM)}${basis}.` : '';
  return near + far;
}

function continuityGrade(t: AnalyzedTrace, e: TraceEvent, expectedEndM: number | null, grade: FaultFinding['grade'], point?: FindingPoint): FaultFinding['grade'] {
  if (expectedEndM === null || e.type !== 'end' || e.role === 'fault' || fades(e)) return grade;
  if (pickContinuity(t, e, expectedEndM) !== 'break') return grade;
  // Both distances on the same basis as the headline: past the launch cable (the OTDR's own reading is labeled).
  // With no detected launch cable the OTDR's number is the only number: no basis label, no repeat.
  const launchM = launchOf(t);
  const basis = launchM > 0 ? ' past the end of the launch cable' : '';
  const reads = launchM > 0 ? ` (the OTDR reads ${fmtDist(e.xM)})` : '';
  return { pass: false, profile: grade?.profile ?? 'continuity', summary: `FAIL: the fiber ends at ${fmtDist(e.xM - launchM)}${basis}${reads}, short of the expected length (${fmtDist(expectedEndM - launchM)}${basis}): no continuity (break).${point ? rangeWords(point, basis) : ''}` };
}

/** The exact next step for a possible gainer (the page's Compare panel, "The other end"). */
export const GAINER_STEP = 'Shoot from the other end and use the two-way average (Compare: The other end) to confirm.';

/**
 * Possible gainers before (or at) a picked loss event on this one-way shot: an event the analysis reads as
 * a gain, confirmed by the 5-point loss at it being negative beyond its own noise (isGainerReading, the
 * rule the cursor splice loss uses). From one end a splice onto fiber that backscatters more reads as a
 * gain and the splices past such a change read low or high, so the pick may be the wrong splice. Only
 * loss picks are flagged: a break or the far end is found by where the light stops, not by a loss
 * reading. A pick a person marked as the fault is never second-guessed.
 *
 * The readings run as one gainers job on the stored samples (measure-job.ts): in a measure worker when the service has
 * the pool (deps.sampleJob: the hard timeout, the key's work budget, nothing heavy on the main thread), else in process.
 * `unread` counts the candidates the job did not read (its ceiling was reached, it was stopped in its worker, or the pool
 * did not run it: busy, the key's caps or work budget, or no worker within GAINERS_QUEUE_MS): the answer then says the
 * check is incomplete, at low confidence. A fault answer never fails because the pool is busy.
 */
export interface GainerCheck {
  gainers: Array<{ event: TraceEvent; lossDb: number }>;
  /** candidates not read */
  unread: number;
  /** candidates in all */
  of: number;
}

export async function possibleGainers(ctx: ServiceCtx, stored: StoredTrace, pick: TraceEvent): Promise<GainerCheck> {
  const t = stored.trace;
  const none: GainerCheck = { gainers: [], unread: 0, of: 0 };
  if (pick.role === 'fault' || pick.type === 'end' || pick.type === 'front') return none;
  const W = resolutionM(t) ?? 10;
  const tolX = Math.max(2 * W, 5, 2 * (t.meta.spacingM || 0));
  // the merged event list (the OTDR's events, engine-only ones flagged): one entry per position
  const candidates = (t.events ?? []).filter(
    (e) =>
      (e.type === 'gain' || (e.lossDb !== null && e.lossDb < 0)) &&
      e.type !== 'front' &&
      e.type !== 'end' &&
      e.role !== 'ghost' &&
      !e.flags.includes('possible-ghost') &&
      !e.flags.includes('ignored') &&
      !e.flags.includes('beyond-end') &&
      e.xM > 0 &&
      e.xM <= pick.xM + tolX,
  );
  if (!candidates.length) return none;
  const neighbors = t.events.filter((e) => e.type !== 'front').map((e) => e.xM);
  // (in a measure worker the job ends with what it read a second before the pool's timeout would stop it)
  const job: GainersJob = { op: 'gainers', neighbors, xs: candidates.map((e) => e.xM), ...(ctx.deps.sampleJob ? { timeMs: Math.max(1000, ctx.config.measure.timeoutMs - 1000) } : {}) };
  let readings: GainerReading[];
  try {
    const out = ctx.deps.sampleJob ? await ctx.deps.sampleJob(stored.sor, stored.sha256, job, { owner: ctx.principal.ownerKey, units: currentUnits(), signal: ctx.signal, deadlineMs: GAINERS_QUEUE_MS }) : runSampleJob(stored.sor, job);
    readings = out.op === 'gainers' ? out.readings : [];
  } catch (e) {
    // stopped in its worker (the timeout, or the worker died), or not run (the pool busy, the key's share used, the wait
    // past GAINERS_QUEUE_MS): no reading is known, and the answer says the check was not read, at low confidence
    if (e instanceof ServiceError && (e.code === 'measure_timeout' || e.code === 'measure_failed' || e.status === 429 || e.status === 503)) return { gainers: [], unread: candidates.length, of: candidates.length };
    throw e;
  }
  if (readings.length !== candidates.length) throw new Error('gainers: the job returned a different number of readings');
  const gainers: Array<{ event: TraceEvent; lossDb: number }> = [];
  let unread = 0;
  readings.forEach((m, i) => {
    // not measurable here (dead zone, edge of the record): not flagged; not read: counted
    if (!m.ok) unread += m.unread ? 1 : 0;
    else if (isGainerReading(m.lossDb, m.lossSeDb)) gainers.push({ event: candidates[i], lossDb: m.lossDb as number });
  });
  return { gainers, unread, of: candidates.length };
}

/** How long the gainers job may wait for a measure worker: past it the check is not read (the answer says so). */
export const GAINERS_QUEUE_MS = 5000;

/** Said when the gainer check did not read every candidate: the answer must not look safer than what was checked. */
function unreadGainerWarning(g: GainerCheck): string {
  return `The possible-gainer check read ${g.of - g.unread} of the ${g.of} events that read as a gain up to this pick and stopped there (the measuring work limit for this trace, or the measuring service was busy): a gainer among the others would make this pick the wrong splice. Low confidence until the two-way average (Compare: The other end) confirms it.`;
}

function gainerWarning(t: AnalyzedTrace, g: Array<{ event: TraceEvent; lossDb: number }>): string {
  const lm = launchOf(t);
  const basis = lm > 0 ? ' past the end of the launch cable' : '';
  const at = g.slice(0, 2).map((x) => `${fmtDist(x.event.xM - lm, true)} (${x.lossDb.toFixed(2)} dB)`).join(' and ');
  return `Possible gainer at ${at}${basis}: this one-way shot reads a gain there, where two fiber types may meet. Past such a change the splice losses read too low or too high from one end, so this pick may be the wrong splice. Low confidence until the two-way average confirms it.`;
}

function launchWarning(stored: StoredTrace): string | null {
  const t = stored.trace;
  if (t.launch?.detected) return null;
  const c = undetectedLaunchCandidate(t);
  if (!c) return null;
  return `No launch cable was detected. If the reflective event at ${fmtDist(c.xM)} is the end of a launch cable, load the trace again with launch_m ${round(c.xM, 1)} so distances are measured past it; if there was no launch cable, ignore this.`;
}

/**
 * Plain next steps for the tech, from the outcome, the event type and the checks. No model text. The last step is always the
 * 811 line (fixed text, after the cap, so no step pushes it out): every answer gives a place along the fiber, and the duty to
 * call before digging is the excavator's, so it travels with the answer to /v1/ask, the MCP tools, the CLI and the page.
 */
export function nextStepsFor(f: Pick<FaultFinding, 'stored' | 'point' | 'fault' | 'quality' | 'expectedLengthM' | 'confidence' | 'outcome'>, lowSignal = false, gainer = false, unresolved = false, noEnd = false, shortRecord = false, doubted = false, says: GradeSays | null = null): string[] {
  const e = f.point.event;
  if (f.outcome === 'no_event') {
    const t = f.stored.trace, len = f.expectedLengthM;
    return noEventSteps(t, len !== null && continuityAt(t, launchOf(t) + len) === 'reaches' ? len : null);
  }
  const past = fmtDist(f.point.pastLaunchM, true);
  const pm = fmtDist(f.point.plusMinusM);
  // With no launch cable there is one plain number: no basis label.
  const from = f.point.launchM > 0 ? ' past the end of the launch cable' : '';
  const readsAt = (m: number) => (f.point.launchM > 0 ? ` (the OTDR reads ${fmtDist(m, true)})` : '');
  const reads = readsAt(f.point.displayM);
  const steps: string[] = [];
  if (e.role === 'fault') steps.push('A person marked this event as the fault; the answer uses that label.');
  // (no end found and the light not shown to the expected end: the far end comes before the event picked)
  if (noEnd) steps.push(NO_END_STEP);
  if (e.type === 'end' && (f.outcome === 'break' || f.outcome === 'marked_fault')) {
    // (a one-sided stretch: start at its near end, and go on to its far end only if the fiber is whole there)
    const nearM = f.point.rangeNearM, farM = f.point.rangeFarM, lm = f.point.launchM;
    if (nearM !== undefined || farM !== undefined) {
      const start = nearM ?? f.point.displayM;
      steps.push(`Look for the break at ${fmtDist(start - lm, true)}${from}${readsAt(start)}; if the fiber is whole there, on to ${fmtDist((farM ?? f.point.displayM) - lm, true)}${from}.`);
    } else steps.push(`Look for a break about ${past}${from}${reads}, within +/- ${pm}.`);
    if (shortRecord) steps.push(SHORT_RECORD_STEP);
    steps.push('Shoot the fiber from the far end too: the two distances should add up to the fiber length, which confirms the spot before anyone digs.');
  } else if (e.type === 'end' && f.outcome === 'end_of_fiber') {
    // (the record ends before the trace reaches the noise floor: the range was set too short, src/trace/analyze.ts; with or
    // without an expected length, the end of the fiber is not seen)
    if (atEndOfRecord(e)) steps.push('The record ends before the trace reaches the noise floor: shoot again with a longer range (1.5 to 2 times the fiber length) before calling it a break or calling the fiber good.');
    // (the trace drops here and no floor is seen after it, src/trace/analyze.ts: the drop is the place to look, a longer range shows
    // whether light goes on past it)
    else if (e.flags.includes('quiet-after-drop') || (e.flags.includes('end-near-record-end') && e.flags.includes('end-unconfirmed'))) steps.push(`The trace drops at ${past}${from}${reads}, and the record ends before it shows the noise floor. Shoot again with a longer range (1.5 to 2 times the fiber length): if no light shows past the drop, look for the break there.`);
    else if (f.expectedLengthM === null && markedPastLightM(f.stored.trace, e) !== null) steps.push(`Enter the expected fiber length from the records: the OTDR marks the end at ${past}${from}, and this trace shows light only to ${fmtDist(markedPastLightM(f.stored.trace, e)! - f.point.launchM, true)}${from}.`);
    else if (f.expectedLengthM === null) steps.push(`Enter the expected fiber length from the records: if the light should go further than ${past}${from}, that is a break; if not, the loss events are checked instead.`);
    else if (unresolved) steps.push('Shoot again with a shorter pulse (or from the far end): this pulse cannot tell an end this close to the expected length from the far end itself.');
    else if (doubted) steps.push('This trace does not prove a break: shoot again with a longer range (1.5 to 2 times the fiber length) and more averaging before anyone digs.');
    else if (notSeen(e)) steps.push('This trace does not show the far end: shoot from the far end, or with a wider pulse, before calling it a break or calling the fiber good.');
    else steps.push('The trace fades into the noise before the expected far end: shoot again with a longer pulse or more averaging before calling it a break.');
    steps.push('Shoot the fiber from the far end too: the two distances should add up to the fiber length.');
  } else if (e.type === 'end') {
    // (the grade names a fault or a doubt: this trace cannot send the tech to the far end as if the fiber were good)
    if (says) steps.push(says.step);
    else steps.push('No break found. If service is still down, check the far-end equipment and connection, the other wavelength, and the connectors at both ends.');
  } else if (e.type === 'launch' || (f.point.launchM > 0 && Math.abs(e.xM - f.point.launchM) < 1)) {
    steps.push('Clean and scope the FDP port and the jumper at the launch end first, then shoot again.');
  } else if (e.type === 'reflective') {
    steps.push(`Check the connector or mechanical splice about ${past}${from} (+/- ${pm}): clean and scope it, then shoot again.`);
  } else if (e.type === 'gain') {
    steps.push('This reads as a gain: shoot from the other end and average the two before calling it a good or bad splice.');
  } else {
    steps.push(`Check the splice case or the cable about ${past}${from} (+/- ${pm}) for a bad splice, a bend or a crush.`);
    if (gainer) steps.push(GAINER_STEP);
    steps.push('Shoot 1550 and 1625 nm too: a bend loses more at the longer wavelength, a splice does not.');
    if (!gainer) steps.push('A one-way splice loss reads high or low where two fiber types meet: average it with a shot from the other end (compare_traces bidirectional) before re-splicing.');
  }
  if (gainer && !steps.includes(GAINER_STEP)) steps.splice(e.role === 'fault' ? 1 : 0, 0, GAINER_STEP);
  else if (!gainer && (lowSignal || f.confidence === 'low')) steps.push('Low confidence: confirm from the other end or at another wavelength.');
  if (f.quality && f.quality.suggestion) steps.push(`Shot quality (${f.quality.code}): ${f.quality.suggestion}`);
  return [...cleanList(steps, 5, 300), DIG_SAFE_LINE];
}

/** The note on the largest event of a fiber that reaches (refinePick in service.ts). */
const LARGEST_LOSS = / and no event reaches 0\.5 dB; this is the largest loss \((\d+\.\d+ dB)\)\./;

/** The one-shot answer: the deterministic fault pick, along the fiber. */
export async function findFault(ctx: ServiceCtx, a: FindFaultArgs): Promise<FaultFinding> {
  const stored = a.stored ?? (await getStored(ctx, a.traceId));
  const t = stored.trace;
  // The caller's length, else the one a person last gave for this trace (src/store.ts expectedM).
  const expectedLengthM = checkExpected(a.expectedLengthM ?? stored.expectedM);
  const launchM = launchOf(t);
  const expectedEndM = expectedLengthM !== null ? launchM + expectedLengthM : null;
  const pick = refinePick(ctx.deps, t, expectedEndM) ?? (noEventSeen(t) ? { fault: { event: t.events[0] ?? PORT_ONLY, why: '', alternatives: [] }, notes: [], lowSignal: true } : null);
  if (!pick) throw new ServiceError(422, 'no_fault', 'No fault event could be picked from this trace (no events and no fiber end).');
  const fault = { ...pick.fault };
  const point = pointOf(stored, fault.event, expectedEndM);
  const around0 = await around(stored, expectedLengthM, expectedEndM);
  const quality = around0.quality, says = around0.says;
  const concern = around0.concernFor(fault.event);
  const outcome = outcomeOf(t, fault.event, expectedEndM, concern);
  // (words only: "no clear fault" is no answer where the grade of the same trace names a fault or a doubt)
  if (says) {
    const inList = (x: string) => (says.unread ? `${x}, but ${says.unread}, so this trace cannot say there is no fault.` : null);
    pick.notes = pick.notes.map((n) => n.replace(` ${NO_CLEAR_FAULT}`, () => (inList(' and no event in the list reaches 0.15 dB') ?? `. ${says.says}`))
      // ("reaches the far end" beside "the far end is not confirmed": the grade's sentence stands alone)
      .replace(/^The fiber reaches the far end\. (?=The fiber is not graded: the far end is not confirmed)/, ''));
    // (the largest loss under 0.5 dB, itself under its limit: the page reads that note as "no fault found")
    if (!concern) pick.notes = pick.notes.map((n) => n.replace(LARGEST_LOSS, (_, db: string) => `. ${says.says} The event named here reads ${db}.`));
    fault.why = fault.why.replace(NO_CLEAR_FAULT_WHY, () => inList('No event in the list before the far end comes near the connector / splice limits') ?? says.says)
      .replace(NO_END_NO_FAULT_WHY, () => `No end of the fiber was found. ${says.says}`);
  }
  const grade = noPassWithoutReaching(t, expectedEndM, outcome, continuityGrade(t, fault.event, expectedEndM, around0.grade, point));
  const gc = await possibleGainers(ctx, stored, fault.event);
  const gainers = gc.gainers;
  const lw = launchWarning(stored);
  const ghost = ghostThatWouldBePicked(ctx, t, expectedEndM, fault.event);
  const ww = widenedWarning(t, point);
  const ps = pastSplitterWarning(t, expectedEndM);
  const dark = outcome === 'break' && darkBreak(t, fault.event, expectedEndM);
  const warnings = cleanList([...(ps ? [ps] : []), ...(dark ? [DARK_BREAK_WARNING] : []), ...(gainers.length ? [gainerWarning(t, gainers)] : []), ...(gc.unread ? [unreadGainerWarning(gc)] : []), ...doubtWarning(t, expectedEndM), ...endWarnings(t, fault.event, expectedEndM), ...(ww ? [ww] : []), ...(ghost ? [ghostWarning(t, ghost, true)] : []), ...pick.notes, ...(lw ? [lw] : [])], 8, 600);
  let confidence: FaultFinding['confidence'] = 'high';
  // (the past-splitter warning leaves the confidence as it was)
  if (warnings.length - (ww ? 1 : 0) - (ps ? 1 : 0) > 0 || (expectedLengthM === null && fault.event.type === 'end' && fault.event.role !== 'fault')) confidence = 'medium';
  if (dark || (outcome === 'break' && unclearBreak(t, fault.event)) || pick.lowSignal || quality?.severity === 'fail' || gainers.length || analysisStopped(t) || gc.unread || doubtedShort(t, expectedEndM) || unconfirmedShort(t, expectedEndM) || litRecord(t, expectedEndM) || noEndShortfall(t, expectedEndM) || unresolvedShortfall(t, expectedEndM) || hiddenShortfall(t, expectedEndM) || proofShortfall(t, expectedEndM)) confidence = 'low';
  // the named place and the trace's end disagree by more than the shot's +/-: one step less sure
  if (ww) confidence = lower(confidence);
  // reaching shown by a reflection alone, past where the backscatter is lost: low, as a864fd0 gave such traces
  if (reachesPastBackscatter(t, expectedEndM)) confidence = 'low';
  const alts = (fault.alternatives ?? []).filter((x) => x.event.id !== fault.event.id).slice(0, 3);
  // The gainer itself is a candidate: the splice where the fiber type changes may be the bad one.
  const g0 = gainers.find((g) => g.event.id !== fault.event.id && !alts.some((x) => x.event.id === g.event.id));
  if (g0) alts.push({ event: g0.event, why: `possible gainer (reads ${g0.lossDb.toFixed(2)} dB from this end): a splice between two fiber types; its true loss needs the two-way average` });
  const alternatives = alts.map((x) => ({ event: x.event, why: cleanText(x.why, 200), pastLaunchM: x.event.xM - launchM }));
  if (outcome === 'no_event') confidence = 'low';
  const base = { stored, point, fault, quality, expectedLengthM, confidence, outcome };
  const end = lightEnd(t);
  return {
    stored, outcome, concern, fiberEndPastLaunchM: end ? (continuityAt(t, expectedEndM) === 'cannot_tell' ? seenTo(t, end) : end.xM) - launchM : null, reachesExpected: reaches(t, expectedEndM), continuity: continuityAt(t, expectedEndM), how: 'find_fault', fault, point, alternatives, grade, quality,
    nextSteps: nextStepsFor(base, pick.lowSignal, gainers.length > 0, !!(unresolvedShortfall(t, expectedEndM) || hiddenShortfall(t, expectedEndM) || proofShortfall(t, expectedEndM)), !!noEndShortfall(t, expectedEndM), recordShortOf(t, expectedEndM), doubtedShort(t, expectedEndM) !== null, around0.says), warnings, confidence, expectedLengthM, labeled: labelsNote(t),
  };
}

/** The same view of one event the caller names: an event id from analyze_trace, or "end". */
export async function describeEvent(ctx: ServiceCtx, a: { traceId: string; eventId: string; expectedLengthM?: number }): Promise<FaultFinding> {
  const stored = await getStored(ctx, a.traceId);
  const t = stored.trace;
  const expectedLengthM = checkExpected(a.expectedLengthM ?? stored.expectedM);
  let event: TraceEvent | null;
  if (a.eventId.trim().toLowerCase() === 'end') {
    // (a record that ends before the trace reaches the noise floor has no fiber end, src/trace/analyze.ts: its end is the
    // event at the end of the record, where the light is last seen)
    const recordEnd = t.endM === null ? allEvents(t).find((e) => e.type === 'end' && atEndOfRecord(e)) ?? null : null;
    if (!recordEnd && (t.endM === null || !Number.isFinite(t.endM))) throw new ServiceError(422, 'no_end', 'The trace has no fiber end or break estimate.');
    event = recordEnd ?? allEvents(t).find((e) => e.type === 'end' && Math.abs(e.xM - t.endM!) < 1) ?? null;
    if (!event) throw new ServiceError(422, 'no_end', 'The trace has no end-of-fiber event.');
  } else {
    event = findEvent(t, a.eventId);
    if (!event) {
      const ids = allEvents(t).slice(0, 12).map((e) => e.id).join(', ');
      throw new ServiceError(404, 'event_not_found', `No event ${cleanText(a.eventId, 20)} on trace ${t.id}. Event ids: ${ids}.`);
    }
  }
  const launchM = launchOf(t);
  const expectedEndM = expectedLengthM !== null ? launchM + expectedLengthM : null;
  const fault: FaultPick = { event, why: 'The event the caller asked about.', alternatives: [] };
  const point = pointOf(stored, event, expectedEndM);
  const around0 = await around(stored, expectedLengthM, expectedEndM);
  const quality = around0.quality;
  const concern = around0.concernFor(event);
  const outcome = outcomeOf(t, event, expectedEndM, concern);
  const grade = noPassWithoutReaching(t, expectedEndM, outcome, continuityGrade(t, event, expectedEndM, around0.grade, point));
  const lw = launchWarning(stored);
  // The same gainer rule as find_fault (possibleGainers: loss picks only, the 5-point loss window): an event
  // the caller names, such as the model's alternative after a disagreement, must not look safer than it is.
  const gc = await possibleGainers(ctx, stored, event);
  const gainers = gc.gainers;
  const ghostNamed = event.flags.includes('possible-ghost') && !event.flags.includes('ignored') && event.role !== 'ghost';
  const ww = widenedWarning(t, point);
  const ps = pastSplitterWarning(t, expectedEndM);
  const dark = outcome === 'break' && darkBreak(t, event, expectedEndM);
  const warnings = cleanList([...(ps ? [ps] : []), ...(dark ? [DARK_BREAK_WARNING] : []), ...(gainers.length ? [gainerWarning(t, gainers)] : []), ...(gc.unread ? [unreadGainerWarning(gc)] : []), ...doubtWarning(t, expectedEndM), ...endWarnings(t, event, expectedEndM), ...(ww ? [ww] : []), ...(ghostNamed ? [ghostWarning(t, event, false)] : []), ...(lw ? [lw] : [])], 8, 600);
  let confidence: FaultFinding['confidence'] = dark || (outcome === 'break' && unclearBreak(t, event)) || gainers.length || analysisStopped(t) || gc.unread || doubtedShort(t, expectedEndM) || unconfirmedShort(t, expectedEndM) || litRecord(t, expectedEndM) || noEndShortfall(t, expectedEndM) || unresolvedShortfall(t, expectedEndM) || hiddenShortfall(t, expectedEndM) || proofShortfall(t, expectedEndM) ? 'low' : 'medium';
  if (ww) confidence = lower(confidence);
  const g0 = gainers.find((g) => g.event.id !== event.id);
  const alternatives = g0
    ? [{ event: g0.event, why: cleanText(`possible gainer (reads ${g0.lossDb.toFixed(2)} dB from this end): a splice between two fiber types; its true loss needs the two-way average`, 200), pastLaunchM: g0.event.xM - launchM }]
    : [];
  if (outcome === 'no_event') confidence = 'low';
  const base = { stored, point, fault, quality, expectedLengthM, confidence, outcome };
  const end = lightEnd(t);
  return {
    stored, outcome, concern, fiberEndPastLaunchM: end ? (continuityAt(t, expectedEndM) === 'cannot_tell' ? seenTo(t, end) : end.xM) - launchM : null, reachesExpected: reaches(t, expectedEndM), continuity: continuityAt(t, expectedEndM), how: 'describe_event', fault, point, alternatives, grade, quality,
    nextSteps: nextStepsFor(base, false, gainers.length > 0, !!(unresolvedShortfall(t, expectedEndM) || hiddenShortfall(t, expectedEndM) || proofShortfall(t, expectedEndM)), !!noEndShortfall(t, expectedEndM), recordShortOf(t, expectedEndM), doubtedShort(t, expectedEndM) !== null, around0.says), warnings, confidence, expectedLengthM, labeled: labelsNote(t),
  };
}
