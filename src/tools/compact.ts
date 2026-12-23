/**
 * Compact, model-sized views of traces and fault findings.
 * Budget: every tool output stays well under ~1,500 tokens so a 20B model keeps its context for reasoning.
 */
import type { FaultPick, TraceEvent } from '../contract.js';
import type { StoredTrace } from '../store.js';
import { farRangeWords, noEventText, pointRange, recordShortOf, type FaultFinding } from './finding.js';
import { fmtDist, reunitText } from '../units.js';
import { cleanList, cleanText, round, untrustedBlock } from './sanitize.js';
import { endDoubtOf, lastSampleOf, noEndShortfall, hiddenShortfall, lightEndOf, markedPastLightM, notSeenOnTrace, proofShortfall, recordEndOf, recordEndsLit, seenToM, shortfallData, unresolvedShortfall, reachesPastBackscatter, reachRestsOn } from '../trace/continuity.js';

export const MAX_EVENTS = 24;

export function compactEvent(e: TraceEvent): Record<string, unknown> {
  const o: Record<string, unknown> = { id: e.id, src: e.source, type: e.type, x_m: round(e.xM, 1) };
  if (e.lossDb !== null && e.lossDb !== undefined) o.loss_db = round(e.lossDb, 2);
  if (e.reflDb !== null && e.reflDb !== undefined) o.refl_db = round(e.reflDb, 1);
  if (e.saturated) o.saturated = true;
  if (e.role) o.marked_by_hand_as = e.role;
  const flags = cleanList(e.flags, 4, 40);
  if (flags.length) o.flags = flags;
  return o;
}

export function compactTrace(s: StoredTrace, fault: FaultPick | null): { summary: string; data: Record<string, unknown> } {
  const t = s.trace;
  const m = t.meta;
  const events = t.events ?? [];
  const shown = events.slice(0, MAX_EVENTS).map(compactEvent);
  const data: Record<string, unknown> = {
    trace_id: t.id,
    file: {
      wavelength_nm: m.wavelengthNm,
      pulse_ns: m.pulseNs,
      ior_in_file: round(m.ior, 5),
      range_m: round(m.rangeM, 0),
      spacing_m: round(m.spacingM, 3),
      averages: m.averages,
    },
    untrusted_file_text: untrustedBlock(
      { cable_id: m.cableId, fiber_id: m.fiberId, location_a: m.locationA, location_b: m.locationB, operator: m.operator, comment: m.comment, supplier: m.supplier, date: m.dateIso },
      100,
    ),
    end_m: round(t.endM, 1),
    total_loss_db: round(t.totalLossDb, 2),
    launch: { detected: !!t.launch?.detected, x_m: round(t.launch?.xM ?? null, 1) },
    events: shown,
  };
  if (events.length > shown.length) data.events_omitted = events.length - shown.length;
  if (t.labels?.length) {
    data.marked_by_hand = {
      note: 'A person labeled these events; the analysis uses the labels (loss limits, launch, far end, fault). Do not second-guess them.',
      events: t.labels.map((l) => ({ event_id: l.eventId, as: l.role, engine_type: l.engineType, x_m: round(l.xM, 1) })),
    };
  }
  if (fault) {
    data.preliminary_fault_pick = {
      note: 'Picked from the trace alone, without an expected length. find_fault refines it (far-end equipment, bad launch connector, fade into the noise) and adds the verdict and next steps.',
      event_id: fault.event.id,
      type: fault.event.type,
      x_m: round(fault.event.xM, 1),
      why: cleanText(fault.why, 200),
    };
    const alts = (fault.alternatives ?? []).slice(0, 3).map((a) => ({ event_id: a.event.id, x_m: round(a.event.xM, 1), why: cleanText(a.why, 120) }));
    if (alts.length) data.fault_alternatives = alts;
  }
  const warnings = cleanList((t.warnings ?? []).map(reunitText), 6, 160);
  if (warnings.length) data.warnings = warnings;
  const le = lightEndOf(t), markedTo = le ? markedPastLightM(t, le) : null;
  const parts = [
    `Trace ${t.id}: ${m.wavelengthNm} nm, ${m.pulseNs} ns pulse, IOR ${round(m.ior, 4)} set on the unit, ${events.length} events.`,
    markedTo !== null ? `The OTDR marks the end at ${fmtDist(le!.xM, true)} display distance, but this trace shows light only to ${fmtDist(markedTo, true)}.`
      : t.endM !== null ? `Fiber end or break at ${fmtDist(t.endM, true)} display distance.`
      : recordEndOf(t) ? `No fiber end found: the record ends at ${fmtDist(recordEndOf(t)!.xM, true)} display distance before the trace reaches the noise floor.` : 'No fiber end found.',
    t.launch?.detected && t.launch.xM !== null ? `Launch cable detected, ends at ${fmtDist(t.launch.xM, true)}.` : 'No launch cable detected.',
    fault ? `Preliminary fault pick (trace only): ${fault.event.type} event ${fault.event.id} at ${fmtDist(fault.event.xM, true)} on the OTDR.` : 'No fault event suggested.',
    'Next: call find_fault with this trace_id.',
  ];
  return { summary: parts.join(' '), data };
}

/** The exact arguments report_finding expects, so a small model can copy instead of compute. */
export function reportFindingArgs(f: FaultFinding): { trace_id: string; event_id: string } {
  return { trace_id: f.stored.id, event_id: f.point.event.id };
}

/** The finding as numbers, for the tool result and the /v1/ask `fault` field. */
export function findingNumbers(f: FaultFinding): Record<string, unknown> {
  const e = f.point.event, litTo = markedPastLightM(f.stored.trace, e);
  const o: Record<string, unknown> = {
    event_id: e.id,
    type: e.type,
    display_m: round(f.point.displayM, 1),
    past_launch_m: round(f.point.pastLaunchM, 1),
    launch_m: round(f.point.launchM, 1),
    plus_minus_m: round(f.point.plusMinusM, 1),
    // a one-sided stretch the break can be in, with the shot's +/- at each side (absent when it is the plain +/-)
    ...(pointRange(f.point) ? {
      range_from_m: round(pointRange(f.point)!.fromM, 1),
      range_to_m: round(pointRange(f.point)!.toM, 1),
      range_near_past_launch_m: round((f.point.rangeNearM ?? f.point.displayM) - f.point.launchM, 1),
      range_far_past_launch_m: round((f.point.rangeFarM ?? f.point.displayM) - f.point.launchM, 1),
      // (when the far side is where the samples first stand at the noise floor, less the +/-: that place)
      ...(f.point.rangeFloorM !== undefined ? { range_floor_past_launch_m: round(f.point.rangeFloorM - f.point.launchM, 1) } : {}),
    } : {}),
    // (the OTDR marked the end here and the trace does not show it: how far it does show light, and the words say both)
    ...(litTo !== null ? { light_seen_to_past_launch_m: round(litTo - f.point.launchM, 3) } : {}),
    loss_db: round(e.lossDb, 2),
    refl_db: round(e.reflDb, 1),
  };
  if (e.role) o.marked_by_hand_as = e.role;
  return o;
}

/** One line per outcome for the model: what the outcome says and what it does not. */
/** reaches_expected where reaching rests on the last light only (light_shown_to_past_launch_m) */
const SEEMS_TO_REACH_MEANS = 'The fiber seems to reach its expected length: confirm it from the far end. No break found.';
export const OUTCOME_MEANS: Record<FaultFinding['outcome'], string> = {
  break: 'The light ends short of the expected length: a break.',
  end_of_fiber: 'Where the light ends. Not proof of a break: no expected length was given, or the trace fades into the noise.',
  reaches_expected: 'The fiber reaches its expected length. No break found; the event is under its limits.',
  event_of_concern: 'A loss or reflectance over or near its limit. Not a break.',
  marked_fault: 'A person marked this event as the fault.',
  no_event: 'No event past the OTDR port was found: there is no fault position to report, and this is no proof that the fiber is good. Do not name the port or any distance as the fault.',
  no_clear_fault: 'No end of the light and nothing near a limit: no clear fault.',
};

/** No event past the port: no event id, no distance and nothing to report with report_finding. */
function compactNoEvent(f: FaultFinding): { summary: string; data: Record<string, unknown> } {
  const t = f.stored.trace, warnings = cleanList(f.warnings, 8, 600);
  const data: Record<string, unknown> = {
    trace_id: t.id, outcome: f.outcome, outcome_means: OUTCOME_MEANS.no_event, finding: null, continuity: f.continuity === 'reaches' ? 'reaches' : 'cannot_tell',
    no_event_text: noEventText(t, f.continuity === 'reaches' ? f.expectedLengthM : null),
    ...(t.darkFromPort ? { no_light_past_port: true } : {}),
    ...(f.expectedLengthM !== null ? { expected_length_m: round(f.expectedLengthM, 1) } : {}),
    ...(f.reachesExpected !== null ? { reaches_expected_length: f.reachesExpected } : {}),
    confidence: f.confidence, grade: f.grade, worst_quality_finding: f.quality, next_steps: f.nextSteps, ...(warnings.length ? { warnings } : {}),
  };
  return { summary: `Outcome no_event: ${t.darkFromPort ? 'no light is seen past the OTDR port' : 'no event found past the OTDR port'}. There is no finding to report.`, data };
}

export function compactFinding(f: FaultFinding): { summary: string; data: Record<string, unknown> } {
  const t = f.stored.trace;
  if (f.outcome === 'no_event') return compactNoEvent(f);
  const e = f.point.event;
  const data: Record<string, unknown> = {
    trace_id: t.id,
    outcome: f.outcome,
    outcome_means: OUTCOME_MEANS[f.outcome],
    finding: findingNumbers(f),
    // a cannot-tell answer also says the far side of its range, in the words the fiber PDF and the cable use (one source)
    why_this_event: cleanText(f.continuity === 'cannot_tell' ? `${f.fault.why} ${farRangeWords(f.point)}` : f.fault.why, 420),
    confidence: f.confidence,
    grade: f.grade,
    worst_quality_finding: f.quality,
    next_steps: f.nextSteps,
  };
  if (f.concern) data.concern = { check: f.concern.check, value: round(f.concern.value, 2), limit: round(f.concern.limit, 2), over: f.concern.over, marginal: f.concern.marginal, ...(f.concern.notHeld ? { not_held: f.concern.notHeld } : {}) };
  if (f.fiberEndPastLaunchM !== null) data.fiber_end_past_launch_m = round(f.fiberEndPastLaunchM, 1);
  if (f.expectedLengthM !== null) data.expected_length_m = round(f.expectedLengthM, 1);
  if (f.reachesExpected !== null) data.reaches_expected_length = f.reachesExpected;
  // reaches, break, or cannot_tell: the trace does not show the far end, and it is not a break either (never PASS)
  if (f.continuity !== null) data.continuity = f.continuity;
  const le = lightEndOf(t);
  // cannot tell because the shortfall is inside what the pulse cannot resolve: the numbers for the words
  const band = f.continuity === 'cannot_tell' && f.expectedLengthM !== null ? unresolvedShortfall(t, f.point.launchM + f.expectedLengthM) : null;
  const hidden = f.continuity === 'cannot_tell' && f.expectedLengthM !== null ? hiddenShortfall(t, f.point.launchM + f.expectedLengthM) : null;
  // cannot tell because the samples prove light only short of an end that is itself at the expected length
  const proofShort = f.continuity === 'cannot_tell' && f.expectedLengthM !== null ? proofShortfall(t, f.point.launchM + f.expectedLengthM) : null;
  if (proofShort) {
    data.proven_only_to_past_launch_m = round(proofShort.provenToM - f.point.launchM, 1);
    data.proof_end_reflective = proofShort.reflective;
  }
  if (hidden) {
    data.hidden_from_past_launch_m = round(hidden.fromM - f.point.launchM, 1);
    data.hidden_length_m = round(hidden.toM - hidden.fromM, 1);
    data.pulse_ns = t.meta.pulseNs;
  }
  if (band) {
    data.unresolved_shortfall_m = round(band.shortM, 1);
    data.unresolved_last_m = round(band.pulseM, 1);
    data.pulse_ns = t.meta.pulseNs;
  }
  // with an expected length: where the trace shows the light ending (the end a shortfall is measured from),
  // and, for a fiber that reaches only by the allowance for records that are a little off, that allowance
  if (f.expectedLengthM !== null && le) {
    const expEnd = f.point.launchM + f.expectedLengthM, seen = seenToM(t, le);
    data.light_ends_past_launch_m = round(seen - f.point.launchM, 1);
    // the event table's own end of fiber, for the sentence that names it beside where the light ends (review 10:
    // the named event is not always the table's end)
    const tableEnd = t.events.find((e) => e.source === 'sor' && (e.type === 'end' || e.flags.includes('otdr-end-marker')));
    if (tableEnd) data.table_end_past_launch_m = round(tableEnd.xM - f.point.launchM, 1);
    // reaching shown past where the backscatter is lost: by a reflection at the far end, or by the last light the trace shows
    // (and the allowance is measured from the reflection, not from where the trace's end is placed)
    const rests = reachRestsOn(t, expEnd, f.point.launchM);
    if (rests?.by === 'last-light') {
      if (f.outcome === 'reaches_expected') data.outcome_means = SEEMS_TO_REACH_MEANS;
      data.why_this_event = String(data.why_this_event).replace(/^The fiber reaches its expected end (\([^)]*\)), so the fault is a loss, not a break\. /, 'The fiber seems to reach its expected end $1: confirm it from the far end. ');
    }
    if (rests) data[rests.by === 'reflection' ? 'reached_by_reflection_past_launch_m' : 'light_shown_to_past_launch_m'] = round(rests.atM - f.point.launchM, 1);
    if (reachesPastBackscatter(t, expEnd) && t.lightProvenToM !== undefined) data.backscatter_seen_to_past_launch_m = round(t.lightProvenToM - f.point.launchM, 1);
    const short = f.continuity === 'reaches' ? shortfallData(t, expEnd, f.point.launchM) : null;
    if (short) {
      data.short_of_expected_m = round(short.shortM, 1);
      data.records_allowance_m = round(short.allowedM, 1);
    }
  }
  if (f.continuity === 'cannot_tell' && le && (notSeenOnTrace(le) || le.flags.includes('end-unconfirmed') || endDoubtOf(t, le, f.expectedLengthM !== null ? f.point.launchM + f.expectedLengthM : null) !== null)) data.far_end_not_confirmed = true;
  // a break on a record that stops before the expected length: the answer says the range may be too short
  if (f.outcome === 'break' && f.expectedLengthM !== null && recordShortOf(t, f.point.launchM + f.expectedLengthM)) data.record_ends_past_launch_m = round(lastSampleOf(t) - f.point.launchM, 1);
  // (the light is seen to the end of the record, which ends before the trace reaches the noise floor, so the end of the
  // fiber is not seen, with or without an expected length: the words say so)
  if (recordEndsLit(t)) data.end_of_record = true;
  // cannot tell because no end is seen inside the record and the light is not shown as far as the expected end: where the
  // record ends, and the OTDR's marker when it sits past that
  const noEnd = f.expectedLengthM !== null ? noEndShortfall(t, f.point.launchM + f.expectedLengthM) : null;
  if (noEnd) {
    if (noEnd.edgeM !== null) data.end_at_record_end = true;
    else if (noEnd.markerM === null) data.no_end_found = true;
    else data.end_marker_past_record_m = round(noEnd.markerM - f.point.launchM, 1);
    data.record_end_past_launch_m = round(noEnd.lastM - f.point.launchM, 1);
  }
  if (f.alternatives.length) {
    data.alternatives = f.alternatives.map((a) => ({ event_id: a.event.id, type: a.event.type, display_m: round(a.event.xM, 1), past_launch_m: round(a.pastLaunchM, 1), why: cleanText(a.why, 160) }));
  }
  if (f.labeled) data.marked_by_hand = cleanText(f.labeled, 400);
  const warnings = cleanList(f.warnings, 8, 600);
  if (warnings.length) data.warnings = warnings;
  data.report_finding_args = reportFindingArgs(f);
  const lit = markedPastLightM(t, e);
  const summary = [
    `${f.how === 'find_fault' ? `Outcome ${f.outcome}` : `Event (outcome ${f.outcome})`}: ${e.type} event ${e.id} at ${f.point.launchM > 0 ? `${fmtDist(f.point.displayM, true)} on the OTDR, ${fmtDist(f.point.pastLaunchM, true)} past the launch cable` : fmtDist(f.point.displayM, true)} (${lit !== null ? `only marked by the OTDR: the trace shows light to ${fmtDist(lit - f.point.launchM, true)}` : `+/- ${fmtDist(f.point.plusMinusM)}`}).`,
    `${t.meta.wavelengthNm} nm, IOR ${round(t.meta.ior, 4)} set on the unit.`,
    f.grade ? `Verdict: ${f.grade.pass ? 'PASS' : 'FAIL'}.` : '',
    warnings.length ? `${warnings.length} warning(s).` : '',
    'Next: call report_finding with report_finding_args.',
  ]
    .filter(Boolean)
    .join(' ');
  return { summary, data };
}
