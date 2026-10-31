/**
 * The fault finding along the fiber: which event is the fault, where it is on the trace (display distance
 * and distance past the launch cable, with the +/- of the shot), what it is (loss, reflectance), the
 * pass / fail verdict, the worst shot-quality finding, and templated next steps.
 *
 *   findFault      the one-shot answer: the deterministic pick (refinePick with the expected length)
 *   describeEvent  the same view of one event the caller names (event id or "end")
 *
 * Deterministic: every number here is code. The agent's report_finding must copy report_finding_args from
 * one of these results; the answer text is built from them, never from model text.
 */
import type { AnalyzedTrace, FaultPick, TraceEvent } from '../contract.js';
import type { StoredTrace } from '../store.js';
import { labelsNote } from '../trace/labels.js';
import { cleanList, cleanText, round } from './sanitize.js';
import { allEvents, findEvent, fmtM, getStored, launchOf, refinePick, resolutionM, ServiceError, undetectedLaunchCandidate } from './service.js';
import type { ServiceCtx } from './types.js';
import { gradeTrace, traceQuality } from './workbench.js';

export interface FindingPoint {
  event: TraceEvent;
  /** OTDR display distance (file IOR), m */
  displayM: number;
  /** display m of the launch cable end used (0 when there is none) */
  launchM: number;
  /** displayM - launchM: how far into the fiber under test */
  pastLaunchM: number;
  /** +/- of the distance: the pulse width in meters or the sample spacing, whichever is larger */
  plusMinusM: number;
}

export interface FaultFinding {
  stored: StoredTrace;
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
}

const SEV = { fail: 2, warn: 1, info: 0 } as Record<string, number>;

function pointOf(stored: StoredTrace, e: TraceEvent): FindingPoint {
  const t = stored.trace;
  const launchM = launchOf(t);
  const plusMinusM = Math.max(resolutionM(t) ?? 0, t.meta.spacingM || 0, 1);
  return { event: e, displayM: e.xM, launchM, pastLaunchM: e.xM - launchM, plusMinusM };
}

function checkExpected(v: number | undefined): number | null {
  if (v === undefined) return null;
  if (!(Number.isFinite(v) && v >= 1 && v <= 400000)) throw new ServiceError(400, 'invalid_request', 'expected_length_m must be 1 to 400000 meters.');
  return v;
}

/** The verdict, the worst quality finding and the warnings both views share. */
async function around(ctx: ServiceCtx, stored: StoredTrace, expectedEndM: number | null) {
  let grade: FaultFinding['grade'] = null;
  try {
    const g = await gradeTrace(ctx, stored.id, {});
    grade = { pass: g.grade.pass, profile: g.grade.profile.name, summary: cleanText(g.grade.summary, 300) };
  } catch {
    grade = null;
  }
  let quality: FaultFinding['quality'] = null;
  try {
    const q = await traceQuality(ctx, stored.id, expectedEndM !== null ? { expected_length_m: expectedEndM } : {});
    const worst = [...q.findings].sort((a, b) => (SEV[b.severity] ?? 0) - (SEV[a.severity] ?? 0))[0];
    if (worst && worst.severity !== 'info') quality = { code: worst.code, severity: worst.severity, message: cleanText(worst.message, 300), suggestion: cleanText(worst.suggestion, 300) };
  } catch {
    quality = null;
  }
  return { grade, quality };
}

/** FAIL when the fiber ends short of its expected far end: no continuity, whatever its events grade as. */
function continuityGrade(t: AnalyzedTrace, e: TraceEvent, expectedEndM: number | null, grade: FaultFinding['grade']): FaultFinding['grade'] {
  if (expectedEndM === null || e.type !== 'end' || e.role === 'fault') return grade;
  const W = resolutionM(t) ?? 10;
  const tolEnd = Math.max(0.02 * expectedEndM, 50, 4 * W, 2 * (t.meta.spacingM || 0));
  if (e.xM >= expectedEndM - tolEnd) return grade;
  return { pass: false, profile: grade?.profile ?? 'continuity', summary: `FAIL: the fiber ends at ${fmtM(e.xM)}, short of the expected far end (about ${fmtM(expectedEndM)}): no continuity (break).` };
}

function launchWarning(stored: StoredTrace): string | null {
  const t = stored.trace;
  if (t.launch?.detected) return null;
  const c = undetectedLaunchCandidate(t);
  if (!c) return null;
  return `No launch cable was detected. If the reflective event at ${fmtM(c.xM)} is the end of a launch cable, load the trace again with launch_m ${round(c.xM, 1)} so distances are measured past it; if there was no launch cable, ignore this.`;
}

/** Plain next steps for the tech, from the event type and the checks. No model text. */
export function nextStepsFor(f: Pick<FaultFinding, 'point' | 'fault' | 'quality' | 'expectedLengthM' | 'confidence'>, lowSignal = false): string[] {
  const e = f.point.event;
  const past = fmtM(f.point.pastLaunchM);
  const pm = fmtM(f.point.plusMinusM);
  const from = f.point.launchM > 0 ? 'past the end of the launch cable' : 'from the OTDR port';
  const steps: string[] = [];
  if (e.role === 'fault') steps.push('A person marked this event as the fault; the answer uses that label.');
  if (e.type === 'end') {
    steps.push(`Look for a break about ${past} ${from} (the OTDR reads ${fmtM(f.point.displayM)}), within +/- ${pm}.`);
    steps.push('Shoot the fiber from the far end too: the two distances should add up to the fiber length, which confirms the spot before anyone digs.');
    if (f.expectedLengthM === null) steps.push('If this is the known length of the fiber, give the expected length so the loss events are checked instead.');
  } else if (e.type === 'launch' || (f.point.launchM > 0 && Math.abs(e.xM - f.point.launchM) < 1)) {
    steps.push('Clean and scope the FDP port and the jumper at the launch end first, then shoot again.');
  } else if (e.type === 'reflective') {
    steps.push(`Check the connector or mechanical splice about ${past} ${from} (+/- ${pm}): clean and scope it, then shoot again.`);
  } else if (e.type === 'gain') {
    steps.push('This reads as a gain: shoot from the other end and average the two before calling it a good or bad splice.');
  } else {
    steps.push(`Check the splice case or the cable about ${past} ${from} (+/- ${pm}) for a bad splice, a bend or a crush.`);
    steps.push('Shoot 1550 and 1625 nm too: a bend loses more at the longer wavelength, a splice does not.');
    steps.push('A one-way splice loss reads high or low where two fiber types meet: average it with a shot from the other end (compare_traces bidirectional) before re-splicing.');
  }
  if (lowSignal || f.confidence === 'low') steps.push('Low confidence: confirm from the other end or at another wavelength.');
  if (f.quality && f.quality.suggestion) steps.push(`Shot quality (${f.quality.code}): ${f.quality.suggestion}`);
  return cleanList(steps, 5, 300);
}

/** The one-shot answer: the deterministic fault pick, along the fiber. */
export async function findFault(ctx: ServiceCtx, a: FindFaultArgs): Promise<FaultFinding> {
  const stored = getStored(ctx, a.traceId);
  const t = stored.trace;
  const expectedLengthM = checkExpected(a.expectedLengthM);
  const launchM = launchOf(t);
  const expectedEndM = expectedLengthM !== null ? launchM + expectedLengthM : null;
  const pick = refinePick(ctx.deps, t, expectedEndM);
  if (!pick) throw new ServiceError(422, 'no_fault', 'No fault event could be picked from this trace (no events and no fiber end).');
  const fault = pick.fault;
  const point = pointOf(stored, fault.event);
  const around0 = await around(ctx, stored, expectedEndM);
  const quality = around0.quality;
  const grade = continuityGrade(t, fault.event, expectedEndM, around0.grade);
  const lw = launchWarning(stored);
  const warnings = cleanList([...pick.notes, ...(lw ? [lw] : [])], 8, 600);
  let confidence: FaultFinding['confidence'] = 'high';
  if (warnings.length || (expectedLengthM === null && fault.event.type === 'end' && fault.event.role !== 'fault')) confidence = 'medium';
  if (pick.lowSignal || quality?.severity === 'fail') confidence = 'low';
  const alternatives = (fault.alternatives ?? []).slice(0, 3).map((x) => ({ event: x.event, why: cleanText(x.why, 200), pastLaunchM: x.event.xM - launchM }));
  const base = { point, fault, quality, expectedLengthM, confidence };
  return { stored, how: 'find_fault', fault, point, alternatives, grade, quality, nextSteps: nextStepsFor(base, pick.lowSignal), warnings, confidence, expectedLengthM, labeled: labelsNote(t) };
}

/** The same view of one event the caller names: an event id from analyze_trace, or "end". */
export async function describeEvent(ctx: ServiceCtx, a: { traceId: string; eventId: string; expectedLengthM?: number }): Promise<FaultFinding> {
  const stored = getStored(ctx, a.traceId);
  const t = stored.trace;
  const expectedLengthM = checkExpected(a.expectedLengthM);
  let event: TraceEvent | null;
  if (a.eventId.trim().toLowerCase() === 'end') {
    if (t.endM === null || !Number.isFinite(t.endM)) throw new ServiceError(422, 'no_end', 'The trace has no fiber end or break estimate.');
    event = allEvents(t).find((e) => e.type === 'end' && Math.abs(e.xM - t.endM!) < 1) ?? null;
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
  const point = pointOf(stored, event);
  const around0 = await around(ctx, stored, expectedEndM);
  const quality = around0.quality;
  const grade = continuityGrade(t, event, expectedEndM, around0.grade);
  const lw = launchWarning(stored);
  const warnings = cleanList(lw ? [lw] : [], 8, 600);
  const confidence: FaultFinding['confidence'] = 'medium';
  const base = { point, fault, quality, expectedLengthM, confidence };
  return { stored, how: 'describe_event', fault, point, alternatives: [], grade, quality, nextSteps: nextStepsFor(base), warnings, confidence, expectedLengthM, labeled: labelsNote(t) };
}
